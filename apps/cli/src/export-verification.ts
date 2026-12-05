import { createOutputScratch } from '@opencut/media';
import { mkdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import {
  addTimes,
  compareTimes,
  frameAtOrAfter,
  frameTime,
} from '@opencut/core';
import type { FrameRate, RationalTime } from '@opencut/core';
import {
  compileCachedVideo,
  contactTimelineSchema,
  deliveryReportPath,
  describeProjectContactTimeline,
  evenlySpacedFrames,
  inspectVideoRevision,
  parseSubtitleTime,
  revisionEvidenceSchema,
} from '@opencut/core/video';
import type { ContactTimeline } from '@opencut/core/video';
import {
  compareAudioPackets,
  compareExportFrames,
  ExportFrameDecodeError,
  findSourceChange,
  readMp4FrameIndex,
} from '@opencut/media';
import type { Mp4FrameIndex } from '@opencut/media';
import type { CommandOptions } from './commands.js';
import {
  findFrameBoundary,
  mp4PresentationTime,
  parseFrameIndex,
  readContactRenderReport,
  statIfPresent,
} from './contact-sheet.js';
import { withCommandCancellation } from './cancellation.js';
import { UsageError } from './usage.js';
import { parseFrameRateOption } from './render-options.js';
import { parseProcessingControls } from './recipe-options.js';
import { readParams } from './json-argument.js';
import { withDefinitionConsole } from './video.js';

const mp4 = (path: string) => extname(path).toLowerCase() === '.mp4';

type BoundaryEvent = {
  reason: string;
  id?: string;
  requestedTimeSeconds?: number;
  projectFrame?: number;
};

type Check = {
  status: 'passed' | 'failed' | 'review-required' | 'not-run' | 'not-requested';
  message?: string;
};

const notRun = { status: 'not-run' } as const;
const notRequested = { status: 'not-requested' } as const;
const verdict = (passed: boolean): Check => ({
  status: passed ? 'passed' : 'failed',
});

function checkFailure(error: unknown, signal: AbortSignal): Check {
  signal.throwIfAborted();
  if (findSourceChange(error)) throw error;
  return {
    status: 'failed',
    message: error instanceof Error ? error.message : String(error),
  };
}

async function checkAudio(
  master: string | undefined,
  delivered: string,
  signal: AbortSignal,
) {
  if (!master)
    return {
      aacPayload: notRequested,
      aacTiming: notRequested,
      audio: undefined,
    };
  try {
    const audio = await compareAudioPackets(
      resolve(master),
      delivered,
      signal,
      {
        includeTiming: true,
      },
    );
    return {
      aacPayload: verdict(audio.content.passed),
      aacTiming: verdict(audio.timing?.passed === true),
      audio,
    };
  } catch (error) {
    return {
      aacPayload: checkFailure(error, signal),
      aacTiming: notRun,
      audio: undefined,
    };
  }
}

async function publishVerification<T extends Record<string, Check>>(
  scratch: string,
  output: string,
  checks: T,
  evidence: Record<string, unknown>,
  jsonOnly: boolean | undefined,
  signal: AbortSignal,
) {
  const failed = Object.keys(checks).filter(
    (name) => checks[name]?.status === 'failed',
  );
  const status = failed.length
    ? 'failed'
    : checks.visual?.status === 'review-required'
      ? 'review-required'
      : 'passed';
  const ok = status === 'passed';
  const path = join(output, 'report.json');
  const report = {
    verificationVersion: 3,
    ok,
    status,
    path,
    checks,
    ...evidence,
  };
  const json = JSON.stringify(report, null, 2) + '\n';
  await writeFile(join(scratch, 'report.json'), json, { flag: 'wx', signal });
  signal.throwIfAborted();
  await mkdir(output);
  try {
    await rename(scratch, output);
  } catch (error) {
    await rmdir(output);
    throw error;
  }
  process.stdout.write(json);
  if (!ok) {
    process.exitCode = 1;
    if (!jsonOnly) {
      const message =
        status === 'review-required'
          ? 'Visual review required. Decode, frame timing, geometry and any requested AAC checks passed. Inspect the flagged frame pairs.'
          : `Verification failed on ${failed.join(', ')}.`;
      process.stderr.write(`${message} Report: ${path}\n`);
    }
  }
}

function lumaTolerance(flag: string, input: string | undefined) {
  if (input === undefined) return 4;
  const value = Number(input);
  if (!input.trim() || !Number.isFinite(value) || value < 0 || value > 255)
    throw new UsageError(`--${flag} requires a number from 0 to 255.`);
  return value;
}

function exportedBoundaries(
  report: Record<string, unknown>,
  length: number,
  at: (frame: number) => RationalTime,
  add: (frame: number, event: BoundaryEvent) => void,
  timeline: ContactTimeline | undefined,
) {
  const rate =
    report.pictureFrameRate ?? timeline?.frameRate ?? report.frameRate;
  if (
    !rate ||
    typeof rate !== 'object' ||
    !('numerator' in rate) ||
    !('denominator' in rate) ||
    typeof rate.numerator !== 'number' ||
    typeof rate.denominator !== 'number' ||
    !Number.isSafeInteger(rate.numerator) ||
    !Number.isSafeInteger(rate.denominator) ||
    rate.numerator <= 0 ||
    rate.denominator <= 0
  )
    throw new UsageError('Render report has no valid picture frame rate.');
  const pictureRate = {
    numerator: rate.numerator,
    denominator: rate.denominator,
  };
  const start = report.pictureStartFrame ?? report.startFrame ?? 0;
  if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0)
    throw new UsageError('Render report has no valid picture start frame.');
  const startFrame = start;
  function addProjectFrame(frame: number, event: BoundaryEvent) {
    if (frame <= startFrame) return;
    const time = frameTime(frame - startFrame, pictureRate);
    const boundary = findFrameBoundary(time, length, at);
    if (boundary > 0 && boundary < length)
      add(boundary, { ...event, projectFrame: frame });
  }
  const addTime = (time: RationalTime, reason: string, id?: string) =>
    addProjectFrame(frameAtOrAfter(time, pictureRate), {
      reason,
      ...(id !== undefined && { id }),
    });
  for (const { id, start, end } of timeline?.clips ?? []) {
    addTime(start, 'clip-start', id);
    addTime(end, 'clip-end', id);
  }
  for (const cut of timeline?.cuts ?? []) addTime(cut, 'shot-cut');
  for (const { id, start, end } of timeline?.captions ?? []) {
    addTime(start, 'caption-start', id);
    addTime(end, 'caption-end', id);
  }
  const ranges = report.pictureRanges ?? [];
  if (!Array.isArray(ranges))
    throw new UsageError('Invalid render-report picture ranges.');
  for (const range of ranges.slice(1)) {
    if (
      !range ||
      !Number.isSafeInteger(range.startFrame) ||
      range.startFrame < 0
    )
      throw new UsageError('Invalid render-report picture boundary.');
    addProjectFrame(range.startFrame, { reason: 'picture-range' });
  }
}

async function recoverTimelineEvidence(
  definition: string,
  report: Record<string, unknown>,
  options: CommandOptions,
  output: string,
  signal: AbortSignal,
) {
  const evidence = revisionEvidenceSchema.safeParse(
    report.revisionEvidence,
  ).data;
  if (!evidence)
    return { status: 'unverified', reason: 'missing-revision-evidence' };
  try {
    const params = await readParams(options.params, signal);
    const video = await withDefinitionConsole(() =>
      compileCachedVideo(definition, {
        params,
        processing: parseProcessingControls(options),
        quality: evidence.settings.quality,
        preview: !evidence.settings.burnSubtitles,
        signal,
      }),
    );
    const { timeline, checkInputs } = await inspectVideoRevision(
      video,
      join(dirname(output), 'verification-plan.mp4'),
      evidence.settings,
      signal,
    );
    if (
      timeline.pictureKey !== evidence.timeline.pictureKey ||
      timeline.pictureSettingsKey !== evidence.timeline.pictureSettingsKey
    )
      return {
        status: 'unverified',
        reason: 'definition-picture-does-not-match-report',
      };
    checkInputs();
    return {
      status: 'verified',
      timeline: describeProjectContactTimeline(
        video.project,
        video.definition.assets,
        video.recipes,
      ),
      checkInputs,
    };
  } catch (error) {
    signal.throwIfAborted();
    return {
      status: 'unverified',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

function frameEvidence(media: Mp4FrameIndex, frame: number, image?: string) {
  const pts = media.frameClock[frame]?.pts;
  const time =
    pts === undefined ? null : mp4PresentationTime(media, Math.abs(pts));
  const presentationTime =
    time && pts! < 0 ? { ...time, numerator: -time.numerator } : time;
  return {
    frame,
    presentationTime,
    presentationTimeSeconds: presentationTime && seconds(presentationTime),
    ...(image && { image }),
  };
}

function specifiedFrameRate(
  report: Record<string, unknown> | undefined,
  requested: string | undefined,
) {
  if (requested !== undefined)
    return parseFrameRateOption('expect-fps', requested);
  const authored = report?.frameRate;
  if (
    authored &&
    typeof authored === 'object' &&
    'numerator' in authored &&
    'denominator' in authored
  )
    return parseFrameRateOption(
      'expect-fps',
      `${authored.numerator}/${authored.denominator}`,
    );
}

function seconds(time: RationalTime) {
  return time.numerator / time.denominator;
}

function tickSeconds(media: Mp4FrameIndex) {
  return seconds(media.timeBase);
}

function checkFrameClock(media: Mp4FrameIndex, rate: FrameRate) {
  const { numerator, denominator } = media.timeBase;
  const ticksPerFrameNumerator = BigInt(rate.denominator) * BigInt(denominator);
  const ticksPerFrameDenominator = BigInt(rate.numerator) * BigInt(numerator);
  const offGrid = (ticks: number, frame: number) => {
    const error =
      BigInt(ticks) * ticksPerFrameDenominator -
      BigInt(frame) * ticksPerFrameNumerator;
    return (
      error * 2n < -ticksPerFrameDenominator ||
      error * 2n > ticksPerFrameDenominator
    );
  };
  const toSeconds = (ticks: number) => (ticks * numerator) / denominator;
  function findMismatch() {
    for (const [frame, { pts, duration }] of media.frameClock.entries()) {
      if (
        pts === undefined ||
        !Number.isSafeInteger(pts) ||
        offGrid(pts - media.firstPts, frame)
      )
        return {
          frame,
          field: 'pts',
          expectedTimeSeconds:
            seconds(frameTime(frame, rate)) + toSeconds(media.firstPts),
          actualTimeSeconds: pts === undefined ? null : toSeconds(pts),
        };
      if (
        duration !== undefined &&
        (!Number.isSafeInteger(duration) ||
          duration <= 0 ||
          offGrid(pts - media.firstPts + duration, frame + 1))
      )
        return {
          frame,
          field: 'frame-end',
          expectedTimeSeconds:
            seconds(frameTime(frame + 1, rate)) + toSeconds(media.firstPts),
          actualTimeSeconds: toSeconds(pts + duration),
        };
    }
    return null;
  }
  const firstMismatch = findMismatch();
  const count = media.ticks.length;
  return {
    rate,
    firstMismatch,
    matches: firstMismatch === null && !offGrid(media.end, count),
  };
}

function inferredFrameClock(media: Mp4FrameIndex) {
  let fallback: ReturnType<typeof checkFrameClock> | undefined;
  for (const candidate of new Set([
    media.frameRateRatio,
    media.nominalFrameRateRatio,
  ])) {
    if (!candidate || candidate === '0/0') continue;
    const clock = checkFrameClock(
      media,
      parseFrameRateOption('expect-fps', candidate),
    );
    if (clock.matches) return clock;
    fallback ??= clock;
  }
  return fallback;
}

function pictureClock(
  media: Mp4FrameIndex,
  clock: ReturnType<typeof checkFrameClock> | undefined,
) {
  // Use the exact grid only after checking the decoded timestamps against it.
  // This removes muxer rounding when two files have different time bases.
  const rate = clock?.matches ? clock.rate : undefined;
  return {
    end: rate
      ? frameTime(media.ticks.length, rate)
      : mp4PresentationTime(media, media.end),
    at: (frame: number) =>
      rate
        ? frameTime(frame, rate)
        : mp4PresentationTime(media, media.ticks[frame]!),
  };
}

function compareFrameClock(
  preview: Mp4FrameIndex,
  delivered: Mp4FrameIndex,
  clock: ReturnType<typeof checkFrameClock>,
  previewEnd: RationalTime,
) {
  const { rate, matches, firstMismatch } = clock;
  const count = delivered.ticks.length;
  const previewStartSeconds = preview.firstPts * tickSeconds(preview);
  const exportStartSeconds = delivered.firstPts * tickSeconds(delivered);
  const startErrorSeconds = Math.abs(previewStartSeconds - exportStartSeconds);
  const toleranceSeconds =
    (tickSeconds(preview) + tickSeconds(delivered)) / 2 + 1e-9;
  const expectedFrames = frameAtOrAfter(previewEnd, rate);
  const expectedDurationSeconds = seconds(frameTime(expectedFrames, rate));
  const exportDurationSeconds = seconds(
    mp4PresentationTime(delivered, delivered.end),
  );
  const durationErrorSeconds = Math.abs(
    expectedDurationSeconds - exportDurationSeconds,
  );
  const firstClockMismatch =
    delivered.firstPts === 0
      ? firstMismatch
      : {
          frame: 0,
          field: 'pts',
          expectedTimeSeconds: 0,
          actualTimeSeconds: exportStartSeconds,
        };
  return {
    previewFrames: preview.ticks.length,
    exportFrames: count,
    expectedFrames,
    expectedFrameRate: rate,
    previewStartSeconds,
    exportStartSeconds,
    startErrorSeconds,
    firstTimingMismatch:
      firstClockMismatch?.frame ??
      (startErrorSeconds > toleranceSeconds ? 0 : null),
    firstClockMismatch,
    expectedDurationSeconds,
    previewDurationSeconds: seconds(previewEnd),
    exportDurationSeconds,
    durationErrorSeconds,
    toleranceSeconds,
    passed:
      firstClockMismatch === null &&
      startErrorSeconds <= toleranceSeconds &&
      matches &&
      count === expectedFrames,
  };
}

export async function runExportVerification(
  file: string,
  values: CommandOptions,
) {
  const { against, output: destination } = values;
  if (!mp4(file) || !against || !mp4(against) || !destination?.trim())
    throw new UsageError(
      'Choose a delivered MP4, --against <approved-preview.mp4> and --output <new-directory>.',
    );
  const output = resolve(destination);
  const size = parseFrameIndex('size', values.size ?? '320');
  if (size < 64 || size > 640)
    throw new UsageError('--size must be between 64 and 640.');
  const tolerance = lumaTolerance('luma-tolerance', values['luma-tolerance']);
  const boundaryTolerance = lumaTolerance(
    'boundary-tolerance',
    values['boundary-tolerance'],
  );
  const indices = (flag: 'frames' | 'boundaries') =>
    values[flag]
      ?.split(',')
      .map((value) => parseFrameIndex(flag, value.trim()));
  const requested = indices('frames');
  const manual = indices('boundaries') ?? [];
  const timestamps = (flag: 'timestamps' | 'boundary-timestamps') =>
    values[flag]?.split(',').map((value) => {
      try {
        return parseSubtitleTime(value.trim());
      } catch {
        throw new UsageError(
          `Invalid --${flag} time '${value}'. Use seconds, a fraction or clock time.`,
        );
      }
    });
  const requestedTimes = timestamps('timestamps');
  const manualTimes = timestamps('boundary-timestamps') ?? [];
  const audioMaster = values['audio-master'];
  await withCommandCancellation(async (signal) => {
    if (await statIfPresent(output))
      throw new UsageError('Verification requires a new report directory.');
    const [previewIndex, exportIndex] = await Promise.allSettled([
      readMp4FrameIndex(against, signal),
      readMp4FrameIndex(file, signal),
    ]);
    const reportPath =
      values['render-report'] ??
      (values.definition ? deliveryReportPath(resolve(file)) : undefined);
    const inputs = {
      preview:
        previewIndex.status === 'fulfilled'
          ? verdict(true)
          : checkFailure(previewIndex.reason, signal),
      export:
        exportIndex.status === 'fulfilled'
          ? verdict(true)
          : checkFailure(exportIndex.reason, signal),
    };
    const paths = {
      preview: resolve(against),
      export: resolve(file),
      ...(reportPath && { renderReport: resolve(reportPath) }),
    };
    if (
      previewIndex.status === 'rejected' ||
      exportIndex.status === 'rejected'
    ) {
      const { audio, ...audioChecks } = await checkAudio(
        audioMaster,
        paths.export,
        signal,
      );
      const scratch = await createOutputScratch(
        dirname(output),
        'opencut-verify-',
      );
      try {
        await publishVerification(
          scratch,
          output,
          {
            decode: { ...verdict(false), inputs },
            frameTiming: notRun,
            geometry: notRun,
            ...audioChecks,
            visual: notRun,
          },
          { ...paths, ...(audio && { audio }) },
          values.json,
          signal,
        );
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
      return;
    }
    const { value: preview } = previewIndex;
    const { value: delivered } = exportIndex;
    const renderReport = await readContactRenderReport(
      reportPath,
      delivered,
      signal,
    );
    const reportedTimeline =
      renderReport?.contactTimeline === undefined
        ? undefined
        : contactTimelineSchema.parse(renderReport.contactTimeline);
    const recovered =
      values.definition && renderReport
        ? await recoverTimelineEvidence(
            values.definition,
            renderReport,
            values,
            output,
            signal,
          )
        : undefined;
    const timeline = recovered?.timeline ?? reportedTimeline;
    const rate = specifiedFrameRate(renderReport, values['expect-fps']);
    const deliveryClock = rate
      ? checkFrameClock(delivered, rate)
      : inferredFrameClock(delivered);
    if (!deliveryClock)
      throw new UsageError(
        'The delivery frame rate is unavailable. Supply --expect-fps.',
      );
    const previewClock = inferredFrameClock(preview);
    const inferredPreviewRate = previewClock?.matches
      ? previewClock.rate
      : undefined;
    const { end: previewEnd, at: previewAt } = pictureClock(
      preview,
      previewClock,
    );
    const { end: deliveredEnd, at: deliveredAt } = pictureClock(
      delivered,
      deliveryClock,
    );
    const length = findFrameBoundary(
      previewEnd,
      delivered.ticks.length,
      deliveredAt,
    );
    const sharedPreviewLength = findFrameBoundary(
      deliveredEnd,
      preview.ticks.length,
      previewAt,
    );
    function sample(time: RationalTime, boundary = false) {
      if (
        compareTimes(time, previewEnd) >= 0 ||
        compareTimes(time, deliveredEnd) >= 0
      )
        throw new UsageError(
          'Requested timestamp is outside the shared picture duration.',
        );
      const frame = findFrameBoundary(time, length, deliveredAt, !boundary);
      return boundary ? frame : frame - 1;
    }
    const defaults = () =>
      sharedPreviewLength < length
        ? evenlySpacedFrames(
            0,
            sharedPreviewLength,
            Math.min(8, sharedPreviewLength),
          ).map((frame) => sample(previewAt(frame)))
        : evenlySpacedFrames(0, length, Math.min(8, length));
    const sampleRequests = new Map<number, number[]>();
    for (const time of requestedTimes ?? []) {
      const frame = sample(time);
      const times = sampleRequests.get(frame) ?? [];
      times.push(seconds(time));
      sampleRequests.set(frame, times);
    }
    const frames = new Set(
      requested || requestedTimes
        ? [...(requested ?? []), ...sampleRequests.keys()]
        : defaults(),
    );
    const boundaryEvents = new Map<number, BoundaryEvent[]>();
    function addBoundary(frame: number, event: BoundaryEvent) {
      if (frame <= 0 || frame >= length)
        throw new UsageError(
          `Boundary frame ${frame} needs both that frame and its predecessor in both MP4s.`,
        );
      const events = boundaryEvents.get(frame) ?? [];
      events.push(event);
      boundaryEvents.set(frame, events);
      frames.add(frame - 1);
      frames.add(frame);
    }
    for (const frame of manual) addBoundary(frame, { reason: 'requested' });
    for (const time of manualTimes)
      addBoundary(sample(time, true), {
        reason: 'requested-timestamp',
        requestedTimeSeconds: seconds(time),
      });
    if (renderReport)
      exportedBoundaries(
        renderReport,
        length,
        deliveredAt,
        addBoundary,
        timeline,
      );
    if ([...frames].some((frame) => frame >= length))
      throw new UsageError(`Choose shared frame indices below ${length}.`);
    const boundaries = [...boundaryEvents.keys()].sort((a, b) => a - b);
    const orderedFrames = [...frames].sort((a, b) => a - b);
    const previewFrames = orderedFrames.map(
      (frame) =>
        findFrameBoundary(
          deliveredAt(frame),
          preview.ticks.length,
          previewAt,
          true,
        ) - 1,
    );
    const timing = compareFrameClock(
      preview,
      delivered,
      deliveryClock,
      previewEnd,
    );
    const aspect = (media: Mp4FrameIndex) =>
      (media.width * media.sar) / media.height;
    const geometry = {
      previewAspectRatio: aspect(preview),
      exportAspectRatio: aspect(delivered),
      passed: Math.abs(aspect(preview) / aspect(delivered) - 1) <= 0.01,
    };
    const pictureStart = Number(
      renderReport?.pictureStartFrame ?? renderReport?.startFrame ?? 0,
    );
    const compositionRate = timeline?.frameRate;
    const trackClockMatches =
      timing.startErrorSeconds <= timing.toleranceSeconds;
    const projectClockMatches =
      compositionRate &&
      compareTimes(compositionRate, deliveryClock.rate) === 0 &&
      deliveryClock.matches;
    const toProject = (time: RationalTime) =>
      addTimes(time, frameTime(pictureStart, compositionRate!));
    const hasSampleTimestamps = (
      frame: number,
      before: number,
      after?: number,
    ) =>
      trackClockMatches &&
      delivered.frameClock[frame]?.pts !== undefined &&
      preview.frameClock[before]?.pts !== undefined &&
      (after === undefined || preview.frameClock[after]?.pts !== undefined);
    const context = orderedFrames.map((frame, index) => {
      const before = previewFrames[index]!;
      const exportTime = deliveredAt(frame);
      const relation = compareTimes(exportTime, previewAt(before));
      const after =
        relation !== 0 && before + 1 < preview.ticks.length
          ? before + 1
          : undefined;
      const hasTimestamps = hasSampleTimestamps(frame, before, after);
      const shot =
        after !== undefined &&
        hasTimestamps &&
        projectClockMatches &&
        timeline?.clips.filter(
          ({ shot, start, end }) =>
            shot &&
            compareTimes(toProject(previewAt(before)), end) < 0 &&
            compareTimes(toProject(previewAt(after)), start) >= 0,
        );
      const selectedShot = shot && shot.length === 1 ? shot[0] : undefined;
      const interpolation =
        selectedShot &&
        after !== undefined &&
        compareTimes(selectedShot.start, toProject(previewAt(before))) <= 0 &&
        compareTimes(toProject(previewAt(after)), selectedShot.end) < 0
          ? selectedShot.interpolated
          : undefined;
      const inInterpolatedShot =
        interpolation &&
        interpolation.recipeFrameRate >= seconds(deliveryClock.rate) &&
        interpolation.sourceFrameRate < interpolation.recipeFrameRate &&
        inferredPreviewRate &&
        Math.abs(interpolation.sourceFrameRate - seconds(inferredPreviewRate)) <
          0.001;
      const relationship =
        hasTimestamps && relation === 0
          ? 'shared-preview-time'
          : inInterpolatedShot
            ? 'between-preview-frames-in-interpolated-shot'
            : 'unverified';
      return {
        before,
        after,
        relationship,
        ...(inInterpolatedShot && shot && { clipId: shot[0]!.id }),
      };
    });
    const scratch = await createOutputScratch(
      dirname(output),
      'opencut-verify-',
    );
    try {
      let visualFailure: Check | undefined;
      const picture = await compareExportFrames(
        preview,
        delivered,
        orderedFrames,
        boundaries,
        scratch,
        {
          size,
          lumaTolerance: tolerance,
          boundaryTolerance,
          signal,
          previewFrames,
          followingPreviewFrames: context.flatMap(({ after }) =>
            after === undefined ? [] : [after],
          ),
        },
      ).catch((error: unknown) => {
        const failure = checkFailure(error, signal);
        if (error instanceof ExportFrameDecodeError)
          inputs[error.input] = failure;
        else visualFailure = failure;
        return undefined;
      });
      const { audio, ...audioChecks } = await checkAudio(
        audioMaster,
        delivered.path,
        signal,
      );
      await Promise.all([preview.checkSource(), delivered.checkSource()]);
      recovered?.checkInputs?.();
      const { previewEvidence, ...pictureChecks } = picture ?? {};
      const evidence = new Map(
        picture?.samples.map(({ frame, image }) => [
          frame,
          frameEvidence(delivered, frame, image),
        ]),
      );
      const reasonsFor = (events: BoundaryEvent[]) =>
        [...new Set(events.map(({ reason }) => reason))].sort();
      const samples =
        picture?.samples.map((sample, index) => {
          const { frame } = sample;
          const requestedTimesSeconds = sampleRequests.get(frame);
          const { before, after, relationship, clipId } = context[index]!;
          const nearbyBoundaries = [frame - 1, frame, frame + 1]
            .filter((boundary) => boundaryEvents.has(boundary))
            .map((boundary) => ({
              frame: boundary,
              reasons: reasonsFor(boundaryEvents.get(boundary)!),
            }));
          const nearShotCut =
            timeline?.cuts === undefined
              ? null
              : nearbyBoundaries.some(({ reasons }) =>
                  reasons.includes('shot-cut'),
                );
          const nearSubtitleChange =
            timeline === undefined
              ? null
              : nearbyBoundaries.some(
                  ({ reasons }) =>
                    reasons.includes('caption-start') ||
                    reasons.includes('caption-end'),
                );
          return {
            ...sample,
            ...(requestedTimesSeconds && { requestedTimesSeconds }),
            presentation: {
              relationship,
              ...(clipId && { clipId }),
              export: evidence.get(frame),
              preview: frameEvidence(preview, before),
              ...(relationship === 'unverified' && {
                reason: !hasSampleTimestamps(frame, before, after)
                  ? 'presentation-clock-unverified'
                  : after === undefined
                    ? 'no-following-preview-frame'
                    : 'interpolated-shot-unverified',
              }),
              ...(after !== undefined && {
                followingPreview: frameEvidence(
                  preview,
                  after,
                  previewEvidence?.get(after),
                ),
              }),
            },
            nearShotCut,
            nearSubtitleChange,
            nearbyBoundaries,
          };
        }) ?? [];
      const imageByFrame = new Map(
        samples.map(({ frame, image }) => [frame, join(output, image)]),
      );
      const boundaryChecks =
        picture?.boundaries.map((check) => {
          const events = boundaryEvents.get(check.frame)!;
          return {
            ...check,
            events,
            reasons: reasonsFor(events),
            nearbyFrames: [
              evidence.get(check.frame - 1),
              evidence.get(check.frame),
            ],
            imagePaths: [
              imageByFrame.get(check.frame - 1)!,
              imageByFrame.get(check.frame)!,
            ],
          };
        }) ?? [];
      const warnings = [
        ...samples
          .filter(({ passed }) => !passed)
          .map((sample) => ({
            frame: sample.frame,
            timeSeconds: sample.timeSeconds,
            metric: 'meanAbsoluteLumaError',
            difference: sample.meanAbsoluteLumaError,
            threshold: tolerance,
            imagePaths: [imageByFrame.get(sample.frame)!],
          })),
        ...boundaryChecks
          .filter(({ passed }) => !passed)
          .map((boundary) => ({
            frame: boundary.frame,
            timeSeconds: boundary.timeSeconds,
            metric: 'maxRegionLumaChangeError',
            difference: boundary.maxRegionLumaChangeError,
            threshold: boundaryTolerance,
            imagePaths: boundary.imagePaths,
            reasons: boundary.reasons,
          })),
      ].sort((a, b) => a.frame - b.frame);
      await publishVerification(
        scratch,
        output,
        {
          decode: {
            ...verdict(
              inputs.preview.status === 'passed' &&
                inputs.export.status === 'passed',
            ),
            inputs,
          },
          frameTiming: verdict(timing.passed),
          geometry: verdict(geometry.passed),
          ...audioChecks,
          visual: visualFailure ?? {
            status: !picture
              ? 'not-run'
              : warnings.length
                ? 'review-required'
                : 'passed',
            warnings,
          },
        },
        {
          ...paths,
          ...(recovered && {
            definitionEvidence: {
              status: recovered.status,
              reason: recovered.reason,
            },
          }),
          columns: ['approved-preview', 'decoded-export'],
          timing,
          geometry,
          ...pictureChecks,
          ...(audio && { audio }),
          samples,
          boundaries: boundaryChecks,
        },
        values.json,
        signal,
      );
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
}
