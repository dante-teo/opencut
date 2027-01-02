import { layoutReviewSchema } from './layout-assertion-schema.js';
import { reviewLayout } from './video-layout.js';
import {
  audioReviewSchema,
  reviewSpeech,
  audibleParts,
} from './audio-review.js';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import * as Media from '@opencut/media';
import {
  dialogueReportSchema,
  type ExportSourceMapping,
} from './video-export-dialogue.js';
import { frameRateSchema } from './time.js';
import { deliveryReportPath } from './video-render-report.js';
import {
  ifPresent,
  matchesFingerprint,
  fingerprintFile,
} from './video-integrity.js';
import {
  inspectVideoRevision,
  type RevisionRenderSettings,
} from './video-revision.js';
import { compiledExecutionPlan, type CompiledVideo } from './video-compiler.js';
import { listValidatedTimeline } from './timeline-view.js';
import { publishReview } from './video-review-output.js';

const frame = z.int().nonnegative();
const level = z.number().min(0).max(255);
export const auditOptionsSchema = z
  .strictObject({
    layout: layoutReviewSchema.optional(),
    audioReview: audioReviewSchema.optional(),
    black: level.optional(),
    white: level.optional(),
    deviation: level.optional(),
    duplicate: level.optional(),
    cut: level.optional(),
    freezeSeconds: z.number().positive().optional(),
    toleranceMs: z.number().min(0).max(150).default(2),
    maxSamplePeakDbfs: z.number().min(-120).max(0).default(0),
    captionLinks: z
      .array(
        z.strictObject({
          cueId: z.string().min(1),
          clipId: z.string().min(1),
          toleranceMs: z.number().nonnegative(),
        }),
      )
      .optional(),
    visualEvents: z
      .array(
        z
          .strictObject({
            clipId: z.string().min(1),
            frame: frame.optional(),
            markerId: z.string().min(1).optional(),
            name: z.string().min(1),
          })
          .refine(
            (v) => (v.frame === undefined) !== (v.markerId === undefined),
          ),
      )
      .default([]),
    intentional: z
      .array(
        z
          .strictObject({
            startFrame: frame,
            endFrame: frame,
            reason: z.string().min(1),
          })
          .refine((v) => v.endFrame > v.startFrame),
      )
      .default([]),
  })
  .refine(
    (v) =>
      (v.black ?? Media.pictureDefaults.black) <
      (v.white ?? Media.pictureDefaults.white),
  );
const reportSchema = dialogueReportSchema.extend({
  width: z.int().positive().optional(),
  height: z.int().positive().optional(),
  frameRate: frameRateSchema.optional(),
  pictureFrameRate: frameRateSchema.optional(),
  pictureRanges: z
    .array(z.object({ startFrame: frame, endFrame: frame }))
    .optional(),
});
type Evidence = 'unavailable' | 'verified' | 'mismatched' | 'unverified';
type Status = 'pass' | 'warning' | 'fail' | 'inconclusive' | 'skipped';
type Finding = {
  id: string;
  check: string;
  status: Status;
  reason: string;
  startFrame: number;
  endFrame: number;
  timestamp: number;
  reviewWindow: {
    startFrame: number;
    endFrame: number;
    start: number;
    end: number;
  };
  [key: string]: unknown;
};
const seconds = (t: { numerator: number; denominator: number }) =>
  t.numerator / t.denominator;
type AuditOptions = {
  signal: AbortSignal;
  report?: string | undefined;
  output?: string | undefined;
  mapping?: ExportSourceMapping | undefined;
  boundaries?: number[] | undefined;
  checks?: z.infer<typeof auditOptionsSchema> | undefined;
  load?: (settings?: RevisionRenderSettings) => Promise<CompiledVideo>;
  progress: (stage: string, n: number) => void;
};

function verifiedReport(
  raw: string,
  fingerprint: Media.Mp4FrameIndex['fingerprint'],
  frameCount: number,
) {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const parsed = reportSchema.safeParse(value);
  if (
    !parsed.success ||
    !matchesFingerprint(fingerprint, parsed.data.outputFingerprint) ||
    parsed.data.frameCount !== frameCount
  )
    return undefined;
  return parsed.data;
}

async function resolveEvidence(
  path: string,
  fingerprint: Media.Mp4FrameIndex['fingerprint'],
  n: number,
  options: AuditOptions,
) {
  const { signal, mapping } = options;
  const evidence: Record<
    'renderReport' | 'definition' | 'sourceAssets' | 'timeline',
    Evidence
  > = {
    renderReport: 'unavailable',
    definition: 'unavailable',
    sourceAssets: 'unavailable',
    timeline: 'unavailable',
  };
  const reportPath = options.report ?? deliveryReportPath(path);
  const raw = await ifPresent(
    readFile(reportPath, { encoding: 'utf8', signal }),
  );
  const report =
    raw === undefined ? undefined : verifiedReport(raw, fingerprint, n);
  if (raw !== undefined)
    evidence.renderReport = report ? 'verified' : 'mismatched';
  const revision = report?.revisionEvidence;
  let plan: Awaited<ReturnType<typeof compiledExecutionPlan>> | undefined;
  let definitionError: string | undefined;
  const captions = new Map<string, number>();
  const markers = new Map<string, number>();
  const tracks = new Map<string, string>();
  let recheck: (() => void) | undefined;
  if (options.load) {
    try {
      const compiled = await options.load(revision?.settings);
      plan = await compiledExecutionPlan(compiled);
      for (const cue of compiled.project.subtitles?.cues ?? [])
        captions.set(cue.id, seconds(cue.start));
      for (const marker of compiled.project.markers ?? [])
        markers.set(marker.id, marker.frame);
      for (const track of listValidatedTimeline(compiled.project).tracks)
        for (const clip of track.clips) tracks.set(clip.id, track.id);
      evidence.definition =
        evidence.sourceAssets =
        evidence.timeline =
          'unverified';
      if (revision && !mapping) {
        const current = await inspectVideoRevision(
          compiled,
          path + '.audit.mp4',
          revision.settings,
          signal,
        );
        recheck = current.checkInputs;
        const same = isDeepStrictEqual(current.timeline, revision.timeline);
        evidence.definition = evidence.timeline = same
          ? 'verified'
          : 'mismatched';
        evidence.sourceAssets = same ? 'verified' : 'unverified';
      }
    } catch (e) {
      signal.throwIfAborted();
      if (Media.findSourceChange(e)) throw e;
      definitionError = String(e);
    }
  }
  return {
    report,
    reportPath,
    plan,
    evidence,
    definitionError,
    tracks,
    markers,
    captions,
    recheck,
  };
}

function presentationClock(index: Media.Mp4FrameIndex | undefined) {
  const n = index?.ticks.length ?? 0;
  const at = (i: number) =>
    index ? (index.ticks[i] ?? index.end) * seconds(index.timeBase) : 0;
  const duration = at(n);
  function nearest(t: number) {
    let l = 0,
      h = n;
    while (l < h) {
      const mid = Math.floor((l + h) / 2);
      if (at(mid) < t) l = mid + 1;
      else h = mid;
    }
    return l && t - at(l - 1) < at(l) - t ? l - 1 : l;
  }
  return { n, at, duration, nearest };
}

export function contactSheetArgs(
  path: string,
  n: number,
  a: number,
  start: number,
  end: number,
  b: number,
  index: number,
) {
  const frames = [
    ...new Set(
      [a, start, end - 1, b - 1].map((i) => Math.max(0, Math.min(n - 1, i))),
    ),
  ].sort((x, y) => x - y);
  return [
    'preview',
    'contact-sheet',
    path,
    '--frames',
    frames.join(','),
    '--output',
    `audit-${index}.png`,
  ];
}

function collectFindings(
  clock: ReturnType<typeof presentationClock>,
  path: string,
  active: (frame: number) => { id: string }[],
) {
  const { n, at, nearest } = clock;
  const findings: Finding[] = [];
  const summary = { pass: 0, warning: 0, fail: 0, inconclusive: 0, skipped: 0 };
  const ids = new Map<string, number>();
  function add(
    check: string,
    status: Status,
    reason: string,
    start = 0,
    end = start + 1,
    data: Record<string, unknown> = {},
  ) {
    start = Math.max(0, Math.min(start, n));
    end = Math.min(n, Math.max(start, end));
    const key = check + ':' + String(data.clipId ?? reason + '-' + start);
    const occurrence = (ids.get(key) ?? 0) + 1;
    ids.set(key, occurrence);
    const a = nearest(at(start) - 0.5),
      b = nearest(at(end) + 0.5);
    summary[status]++;
    findings.push({
      confidence:
        status === 'warning'
          ? 'medium'
          : status === 'inconclusive' || status === 'skipped'
            ? 'unknown'
            : 'high',
      provenance: 'decoded-delivery',
      affectedClips: active(start).map((c) => c.id),
      ...data,
      id: key + (occurrence === 1 ? '' : '-' + occurrence),
      check,
      status,
      reason,
      startFrame: start,
      endFrame: end,
      timestamp: at(start),
      endTimestamp: at(end),
      ...(n && status !== 'pass'
        ? {
            previewArgs: contactSheetArgs(
              path,
              n,
              a,
              start,
              end,
              b,
              findings.length + 1,
            ),
          }
        : {}),
      reviewWindow: { startFrame: a, endFrame: b, start: at(a), end: at(b) },
    });
  }
  return { findings, summary, add };
}

const audioStepLimit = 0.5;
function seamReason(
  metrics: {
    kind: string | null;
    difference: number;
    before: number;
    after: number;
  },
  limits: typeof Media.pictureDefaults,
  discontinuous: boolean,
  cut: boolean,
  jump: number | undefined,
) {
  if (discontinuous) return 'timestamp-discontinuity';
  if (metrics.kind) return 'uniform-at-seam';
  if (jump !== undefined && jump > audioStepLimit) return 'audio-step';
  if (cut) return 'editorial-boundary';
  const { difference, before, after } = metrics;
  if (difference > Math.max(limits.cut, 3 * Math.max(before, after)))
    return 'isolated-picture-jump';
  if (difference <= limits.duplicate && Math.min(before, after) > 2)
    return 'possible-duplicate';
  return 'continuous';
}

function duplicatePlacements(
  cues: Awaited<ReturnType<typeof Media.auditAudio>>['cues'],
  duration: number,
) {
  const groups = new Map<string, typeof cues>();
  for (const cue of cues) {
    if (
      cue.muted ||
      !cue.volume ||
      cue.stemRoute ||
      cue.vocalRoute ||
      cue.expectedSeconds < 0 ||
      cue.expectedSeconds >= duration
    )
      continue;
    const { sourceStart, sourceEnd, timelineStart, timelineEnd } =
      cue.sourceWindow;
    const key = JSON.stringify([
      cue.path,
      sourceStart,
      sourceEnd,
      timelineStart,
      timelineEnd,
      cue.retiming,
    ]);
    const group = groups.get(key) ?? [];
    group.push(cue);
    groups.set(key, group);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

export async function auditDelivery(file: string, options: AuditOptions) {
  const { signal, progress, mapping } = options;
  const path = resolve(file);
  const {
    toleranceMs,
    maxSamplePeakDbfs,
    visualEvents,
    captionLinks,
    intentional,
    layout,
    audioReview,
    ...overrides
  } = options.checks ?? auditOptionsSchema.parse({});
  const limits = Object.assign({}, Media.pictureDefaults, overrides);
  progress('index', 0);
  const identity = Media.sourceIdentity(path);
  const media = await Media.probeRecipeMedia(path, signal);
  const { video, audio } = media;
  const index = video
    ? await Media.readMp4FrameIndex(path, signal).catch((error) => {
        if (String(error).includes('ordered presentation timestamps'))
          throw Object.assign(
            new Media.MediaError(
              'Missing or backward presentation clock prevents indexing.',
              { cause: error },
            ),
            { code: 'INVALID_PRESENTATION_CLOCK' },
          );
        throw error;
      })
    : undefined;
  const fingerprint =
    index?.fingerprint ?? (await fingerprintFile(path, signal));
  const fps = video?.frameRate || 30;
  const clock = presentationClock(index);
  const { n, at, duration, nearest } = clock;
  const {
    report,
    reportPath,
    plan,
    evidence,
    definitionError,
    tracks,
    markers,
    captions,
    recheck,
  } = await resolveEvidence(path, fingerprint, n, options);
  const revision = report?.revisionEvidence;
  const timeline = report?.contactTimeline;
  const rate = plan?.frameRate ??
    timeline?.frameRate ??
    report?.pictureFrameRate ?? {
      numerator: Math.round(fps * 1000),
      denominator: 1000,
    };
  if (mapping && mapping.deliveryStartFrame >= n)
    throw new RangeError('Source mapping begins outside the delivery.');
  const offset = mapping
    ? mapping.projectStartFrame / seconds(rate) - at(mapping.deliveryStartFrame)
    : (report?.pictureStartFrame ?? report?.startFrame ?? 0) /
      seconds(report?.pictureFrameRate ?? rate);
  if (mapping && plan && !tracks.has(mapping.clipId))
    throw new RangeError(
      'Source mapping clipId is absent from the definition.',
    );
  const visuals =
    plan?.visualClips.map((c) => ({
      id: c.clipId,
      start: c.timelineStartFrame / seconds(rate) - offset,
      end: (c.timelineStartFrame + c.frameCount) / seconds(rate) - offset,
      moving: !!(
        c.animation ||
        c.graphic?.durationFrames ||
        (c.path &&
          !c.freezeFrame &&
          plan?.sourceMetadata.get(c.path)?.video?.durationSeconds)
      ),
    })) ??
    timeline?.clips.map((c) => ({
      id: c.id,
      start: seconds(c.start) - offset,
      end: seconds(c.end) - offset,
      moving: c.shot,
    })) ??
    [];
  const active = (i: number) =>
    visuals.filter((c) => c.start <= at(i) + 1e-7 && c.end > at(i) + 1e-7);
  const { findings, summary, add } = collectFindings(clock, path, active);
  for (const range of [
    ...(layout?.protectedRegions ?? []),
    ...(layout?.permittedOverlaps ?? []),
    ...(layout?.offscreen ?? []),
    ...(audioReview?.expectedSpeech ?? []),
    ...(audioReview?.intentionalPauses ?? []),
  ]) {
    if (range.endFrame > n)
      throw new RangeError(
        'Audit review interval exceeds delivery frame count.',
      );
  }
  if (layout) {
    const issues = await reviewLayout(
      evidence.definition === 'mismatched' ? undefined : plan,
      layout,
      n,
      (i) => Math.floor((at(i) + offset) * seconds(rate) + 1e-7),
      signal,
      revision?.settings.burnSubtitles,
    );
    for (const issue of issues) {
      const { classification, reason, startFrame, endFrame, clipId } = issue;
      add(
        'layout',
        classification === 'unavailable' ? 'inconclusive' : 'warning',
        reason,
        startFrame,
        endFrame,
        {
          classification,
          clipId,
          affectedClips: [clipId],
          evidence: issue.evidence,
          provenance: 'definition-geometry',
          confidence:
            classification === 'confirmed'
              ? 'high'
              : classification === 'heuristic'
                ? 'medium'
                : 'unknown',
        },
      );
    }
  }
  async function speechChecks(decoded?: Parameters<typeof reviewSpeech>[3]) {
    if (!audioReview) return;
    for (const issue of await reviewSpeech(audioReview, at, signal, decoded)) {
      const { classification, start, end, id } = issue;
      const unavailable = classification === 'unavailable';
      const a = nearest(start),
        b = nearest(end);
      const first = Math.max(0, Math.min(n - 1, at(a) > start ? a - 1 : a));
      const last = at(b) < end ? b + 1 : b;
      add(
        'expected-speech',
        unavailable ? 'inconclusive' : 'warning',
        unavailable ? 'audio-evidence-unavailable' : 'sustained-low-level',
        first,
        Math.max(first + 1, last),
        { classification, clipId: id, evidence: issue },
      );
    }
  }
  if (!audio) await speechChecks();
  if (evidence.renderReport === 'mismatched' || (options.report && !report))
    add(
      'render-report',
      'inconclusive',
      evidence.renderReport === 'unavailable'
        ? 'missing-report'
        : 'report-mismatch',
      0,
      1,
      { reportPath },
    );
  if (options.load && evidence.definition !== 'verified')
    add(
      'revision',
      'inconclusive',
      definitionError
        ? 'definition-unavailable'
        : evidence.definition === 'mismatched'
          ? 'revision-mismatch'
          : 'unverified-definition',
      0,
      1,
      { definitionError },
    );
  if (!video || !index) add('video-stream', 'fail', 'missing-video');
  const audioSources =
    plan?.audioClips.filter(
      (c) => c.required || plan.sourceMetadata.get(c.path)?.hasAudio,
    ) ?? [];
  const selection = plan?.musicComparison;
  const clips = audioSources
    .map((c) => ({
      ...c,
      trackId: c.trackId ?? tracks.get(c.clipId) ?? 'unknown',
    }))
    .filter(
      (c) =>
        !selection ||
        !selection.candidates.includes(c.trackId) ||
        c.trackId === selection.selected,
    );

  const overlaps = (c: (typeof clips)[number], start: number, end: number) =>
    !c.muted &&
    c.volume > 0 &&
    c.timelineStartFrame / seconds(rate) - offset < end &&
    (c.timelineStartFrame + c.frameCount) / seconds(rate) - offset > start;
  if (!audio) {
    const expectedAudio = clips.filter((c) => overlaps(c, 0, duration));
    add(
      'audio-stream',
      expectedAudio.length ? 'fail' : 'warning',
      'missing-audio',
    );
    for (const c of expectedAudio)
      add(
        'audio-cue-timing',
        'skipped',
        'missing-audio',
        nearest(c.timelineStartFrame / seconds(rate) - offset),
        undefined,
        {
          ...c,
          expectedSeconds: c.timelineStartFrame / seconds(rate) - offset,
          provenance: 'definition',
        },
      );
  }
  const boundaries = new Map<number, number>(),
    cuts = new Set<number>();
  function boundary(i: number, cut = false) {
    if (i <= 0 || i >= n) return;
    boundaries.set(i, at(i));
    if (cut) cuts.add(i);
  }
  for (const i of options.boundaries ?? []) {
    if (i <= 0 || i >= n)
      throw new RangeError(
        'Assembly boundaries must have a frame on each side.',
      );
    boundary(i);
  }
  for (const range of report?.pictureRanges ?? [])
    boundary(
      nearest(
        range.startFrame / seconds(report?.pictureFrameRate ?? rate) - offset,
      ),
    );
  for (const c of visuals) {
    boundary(nearest(c.start), true);
    boundary(nearest(c.end), true);
  }
  for (const t of timeline?.cuts ?? [])
    boundary(nearest(seconds(t) - offset), true);
  for (const t of plan?.visualTransitions ?? [])
    for (const c of t.layers) {
      boundary(nearest(c.timelineStartFrame / seconds(rate) - offset), true);
      boundary(
        nearest((c.timelineStartFrame + c.frameCount) / seconds(rate) - offset),
        true,
      );
    }
  const expected = report ?? (!mapping ? plan : undefined);
  if (expected && video) {
    const properties = {
      width: expected.width,
      height: expected.height,
      frameCount: expected.frameCount,
      frameRate: expected.frameRate,
      sampleRate: revision?.settings.audioSampleRate,
      channels: revision?.settings.audioChannels,
      codec: revision?.settings.codec,
    };
    const expectedDuration = properties.frameRate
      ? properties.frameCount / seconds(properties.frameRate)
      : null;
    const mismatch = !!(
      (expectedDuration !== null &&
        Math.abs(duration - expectedDuration) > 1 / fps) ||
      (properties.width && video.width !== properties.width) ||
      (properties.height && video.height !== properties.height) ||
      n !== properties.frameCount ||
      (properties.frameRate &&
        Math.abs(fps - seconds(properties.frameRate)) > 0.001) ||
      (audio &&
        ((properties.sampleRate &&
          audio.sampleRate !== properties.sampleRate) ||
          (properties.channels && audio.channels !== properties.channels))) ||
      (properties.codec && video.codec !== properties.codec)
    );
    add(
      'delivery-properties',
      mismatch ? (report ? 'fail' : 'warning') : 'pass',
      mismatch ? 'different-properties' : 'matches-specification',
      0,
      1,
      {
        expected: { ...properties, durationSeconds: expectedDuration },
        durationTolerance: 1 / fps,
        provenance: report ? 'render-report' : 'definition',
      },
    );
  }
  let seams:
    Awaited<ReturnType<typeof Media.auditPicture>>['seams'] | undefined;
  const discontinuities = new Set<number>();
  let pacingCount = 0;
  let omittedSpans = 0,
    omittedPacing = 0;
  if (index) {
    add('video-stream', 'pass', 'indexed', 0, 1, { decodedFrames: n });
    inspectClock(index, fps, (i, reason, delta) => {
      if (boundaries.has(i)) discontinuities.add(i);
      if (++pacingCount > 4096) {
        if (reason === 'non-monotonic' && summary.fail === 0)
          add('presentation-time', 'fail', reason, i, i + 1, {
            deltaSeconds: delta,
          });
        else omittedPacing++;
        return;
      }
      add(
        'presentation-time',
        reason === 'non-monotonic' ? 'fail' : 'warning',
        reason,
        i,
        i + 1,
        { deltaSeconds: delta, nominalSeconds: 1 / fps },
      );
    });
    const scan = await Media.auditPicture(
      index,
      new Set(boundaries.keys()),
      limits,
      signal,
      progress,
    );
    omittedSpans = scan.omitted;
    if (omittedPacing || omittedSpans)
      add('coverage', 'inconclusive', 'finding-limit', 0, n, {
        omittedPacing,
        omittedSpans,
      });
    for (const { start, end, reason, metrics } of scan.spans) {
      const still = reason === 'possible-freeze' || reason === 'duplicate-run';
      const context = active(start);
      const deliberate = intentional.find(
        (c) => c.startFrame <= start && c.endFrame >= end,
      );
      const staticHold =
        still &&
        plan &&
        context.length &&
        context.every((c) => !c.moving && c.end >= at(end) - 0.00001) &&
        !visuals.some((c) => c.start > at(start) && c.start < at(end));
      add(
        still ? 'repeat-frame' : 'uniform-frame',
        deliberate || staticHold ? 'skipped' : 'warning',
        deliberate
          ? 'declared-intentional'
          : staticHold
            ? 'static-content'
            : reason,
        start,
        end,
        {
          metrics,
          durationFrames: end - start,
          threshold: limits,
          intent: deliberate?.reason,
        },
      );
    }
    seams = scan.seams;
  }
  const matchedStarts = new Map<string, number>();
  let decodedSamples: number | undefined;
  let jumps: Map<number, number> | undefined;
  if (audio) {
    progress('audio', 0);
    const result = await Media.auditAudio(
      media,
      clips,
      rate,
      offset,
      boundaries,
      toleranceMs,
      signal,
      progress,
      speechChecks,
    );
    const { count, samplePeakDbfs, integratedLufs, silences, cues } = result;
    decodedSamples = count;
    const drift = count / audio.sampleRate! - duration;
    const streamEnd =
      audio.durationSeconds === null
        ? null
        : (audio.startTimeSeconds ?? 0) -
          (video?.startTimeSeconds ?? 0) +
          audio.durationSeconds;
    const streamDrift = streamEnd === null ? null : streamEnd - duration;
    const tolerance = Math.max(1 / fps, 1024 / audio.sampleRate! + 0.001);
    add(
      'audio-stream',
      count ? 'pass' : 'fail',
      count ? 'decoded' : 'empty',
      0,
      1,
      { decodedSamples: count, samplePeakDbfs, integratedLufs },
    );
    if (samplePeakDbfs !== null && samplePeakDbfs > maxSamplePeakDbfs)
      add('sample-peak', 'warning', 'above-limit', 0, n, {
        samplePeakDbfs,
        maxSamplePeakDbfs,
      });
    const misaligned =
      Math.max(Math.abs(drift), Math.abs(streamDrift ?? 0)) > tolerance;
    if (video)
      add(
        'av-end',
        misaligned ? 'warning' : 'pass',
        misaligned ? 'end-drift' : 'aligned',
        n - 1,
        n,
        {
          driftSeconds: drift,
          streamDriftSeconds: streamDrift,
          toleranceSeconds: tolerance,
        },
      );
    const exclusions = [
      ...(audioReview?.intentionalPauses ?? []),
      ...(audioReview?.expectedSpeech ?? []),
    ].map((r) => ({ start: at(r.startFrame), end: at(r.endFrame) }));
    for (const { start, end } of silences.flatMap((s) =>
      audibleParts(s, exclusions),
    )) {
      if (exclusions.length && end - start < 0.3 - 1e-9) continue;
      const affected = clips.filter((c) => overlaps(c, start, end));
      if (
        affected.length ||
        !plan ||
        (end - start >= duration - 0.05 && clips.length)
      )
        add(
          'audio-silence',
          'warning',
          affected.length ? 'silence-during-clip' : 'possible-silence',
          nearest(start),
          nearest(end),
          {
            start,
            end,
            affectedClips: affected.map((c) => c.clipId),
            thresholdDbfs: -60,
            minimumSeconds: 0.3,
          },
        );
    }
    for (const cue of cues) {
      const expectedFrame = nearest(cue.expectedSeconds);
      const observed = 'observedSeconds' in cue ? cue.observedSeconds : null;
      if (captionLinks?.length && observed != null)
        matchedStarts.set(cue.clipId, observed);
      add(
        'audio-cue-timing',
        cue.status as Status,
        cue.reason,
        expectedFrame,
        expectedFrame + 1,
        {
          ...cue,
          expectedFrame,
          observedFrame: observed == null ? null : nearest(observed),
          offsetFrames:
            observed == null ? null : (observed - cue.expectedSeconds) * fps,
          affectedClips: [cue.clipId],
          provenance: 'processed-reference',
        },
      );
    }
    if (evidence.definition === 'verified') {
      for (const group of duplicatePlacements(cues, duration)) {
        const first = group[0]!;
        const start = nearest(first.expectedSeconds);
        add(
          'duplicate-audio',
          'warning',
          'same-source-and-placement',
          start,
          nearest(first.expectedSeconds + first.frameCount / seconds(rate)),
          {
            clipId: first.clipId,
            affectedClips: group.map((c) => c.clipId),
            provenance: 'definition-schedule',
          },
        );
      }
    }
    jumps = result.jumps;
  }
  if (captionLinks?.length) {
    for (const { cueId, clipId, toleranceMs } of captionLinks) {
      const cue = captions.get(cueId);
      const start = cue === undefined ? null : cue - offset;
      const observed = matchedStarts.get(clipId);
      const frame = nearest(start ?? 0);
      const delta =
        evidence.definition === 'verified' &&
        revision?.settings.burnSubtitles !== false &&
        start !== null &&
        start >= 0 &&
        start < duration &&
        typeof observed === 'number'
          ? (start - observed) * 1000
          : null;
      add(
        'caption-audio-start',
        delta === null
          ? 'inconclusive'
          : Math.abs(delta) > toleranceMs
            ? 'warning'
            : 'pass',
        delta === null
          ? 'unverified-caption-or-audio'
          : 'caption-vs-matched-audio',
        frame,
        frame + 1,
        {
          clipId,
          cueId,
          offsetMilliseconds: delta,
          toleranceMs,
          provenance: 'declared-caption-and-processed-reference',
          observedInImage: false,
        },
      );
    }
  }
  for (const [i, m] of seams ?? []) {
    const jump = jumps?.get(i);
    const reason = seamReason(
      m,
      limits,
      discontinuities.has(i),
      cuts.has(i),
      jump,
    );
    add(
      'segment-boundary',
      ['continuous', 'editorial-boundary'].includes(reason)
        ? 'pass'
        : 'warning',
      reason,
      i,
      i + 1,
      {
        boundaryFrame: i,
        expectedTransition: cuts.has(i),
        metrics: m,
        audioStep: jump,
        threshold: {
          cut: limits.cut,
          audioStep: audioStepLimit,
          duplicate: limits.duplicate,
        },
      },
    );
  }
  for (const event of visualEvents) {
    const projectFrame = event.markerId
      ? markers.get(event.markerId)
      : undefined;
    const declared =
      projectFrame === undefined
        ? undefined
        : projectFrame / seconds(rate) - offset;
    if (
      event.frame === undefined &&
      (declared === undefined || declared < 0 || declared >= duration)
    ) {
      add('declared-visual-event', 'inconclusive', 'marker-unavailable', 0, 1, {
        ...event,
        provenance: 'declared-marker',
        observedInImage: false,
      });
      continue;
    }
    const marker = { ...event, frame: event.frame ?? nearest(declared!) };
    const cue = findings.find(
      (f) => f.check === 'audio-cue-timing' && f.clipId === marker.clipId,
    );
    const delta =
      cue && typeof cue.expectedSeconds === 'number'
        ? (cue.expectedSeconds - (declared ?? at(marker.frame))) * 1000
        : null;
    add(
      'declared-visual-event',
      delta === null || marker.frame >= n
        ? 'inconclusive'
        : Math.abs(delta) <= toleranceMs
          ? 'pass'
          : 'warning',
      delta === null
        ? 'missing-cue'
        : marker.frame >= n
          ? 'outside-delivery'
          : 'schedule-comparison',
      marker.frame,
      marker.frame + 1,
      {
        ...marker,
        offsetMilliseconds: delta,
        toleranceMs,
        provenance: 'declared-marker',
        observedInImage: false,
      },
    );
  }
  signal.throwIfAborted();
  recheck?.();
  await index?.checkSource();
  if (identity !== Media.sourceIdentity(path))
    throw new Media.MediaError('Delivery changed during audit.');
  const status = summary.fail
    ? 'fail'
    : summary.warning
      ? 'warning'
      : summary.inconclusive || summary.skipped
        ? 'inconclusive'
        : 'pass';
  const cues = findings.filter((f) => f.check === 'audio-cue-timing');
  const manifest = {
    auditVersion: 1,
    file: path,
    status,
    evidence,
    fingerprint,
    reportPath:
      evidence.renderReport === 'unavailable' ? undefined : reportPath,
    mapping,
    timelineOffsetSeconds: offset,
    media: { video, audio, durationSeconds: duration, frameCount: n },
    coverage: {
      decodedFrames: n,
      omittedSpans,
      omittedPacing,
      decodedSamples,
      audioCues: cues.length,
      dialogueCues: cues.filter((c) => c.role === 'dialogue').length,
      musicCues: cues.filter((c) => c.role === 'music').length,
      otherCues: cues.filter((c) => c.role !== 'dialogue' && c.role !== 'music')
        .length,
      eligibleCues: cues.filter((c) => c.status !== 'skipped').length,
      verifiedCues: cues.filter((c) => c.status === 'pass').length,
      secondaryAttempts: cues.filter(
        (c) => c.secondaryMatch || c.secondaryError,
      ).length,
      segmentBoundaries: boundaries.size,
      skippedChecks: summary.skipped,
    },
    summary,
    findings,
  };
  if (!options.output) return manifest;
  return publishReview(
    options.output,
    '.opencut-audit-',
    signal,
    async (stage) => {
      const marks = findings
        .filter(
          (f) =>
            f.status !== 'pass' && f.reviewWindow.end > f.reviewWindow.start,
        )
        .sort(
          (a, b) => Number(b.status === 'fail') - Number(a.status === 'fail'),
        )
        .slice(0, 100)
        .map(({ id, reviewWindow: { start, end } }, i) => ({
          name: (String(i + 1) + ' ' + id).slice(0, 100),
          start,
          end,
        }));
      await writeFile(
        join(stage, 'marks.json'),
        JSON.stringify(marks, null, 2),
        { signal },
      );
      return {
        manifest,
        html: '<title>OpenCut audit</title><a href="index.json">Audit JSON</a> · <a href="marks.json">Review marks</a>',
      };
    },
  );
}

export function inspectClock(
  index: Pick<Media.Mp4FrameIndex, 'ticks' | 'frameClock' | 'timeBase'>,
  fps: number,
  issue: (i: number, reason: string, delta: number) => void,
) {
  const tick = seconds(index.timeBase);
  for (let i = 0; i < index.ticks.length; i++) {
    const delta = i ? (index.ticks[i]! - index.ticks[i - 1]!) * tick : 0;
    const pts = index.frameClock[i]?.pts;
    const previous = index.frameClock[i - 1]?.pts;
    if (pts === undefined) issue(i, 'missing-pts', delta);
    else if (i && (delta <= 0 || (previous !== undefined && pts <= previous)))
      issue(i, 'non-monotonic', delta);
    else if (i && Math.abs(delta - 1 / fps) > Math.max(0.4 / fps, tick * 1.01))
      issue(i, delta > 1 / fps ? 'possible-gap' : 'irregular-pacing', delta);
  }
}
