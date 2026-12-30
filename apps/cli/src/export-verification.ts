import { formatJson } from './format-json.js';
import { withOutputScratch, withNewOutputDirectory } from '@opencut/media';
import { lstat, rename, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import {
  addTimes,
  compareTimes,
  frameAtOrAfter,
  frameTime,
} from '@opencut/core';
import type { FrameRate, RationalTime } from '@opencut/core';
import * as Video from '@opencut/core/video';
import type { ContactTimeline } from '@opencut/core/video';
import * as Media from '@opencut/media';
import type { Mp4FrameIndex } from '@opencut/media';
import type { CommandOptions } from './commands.js';
import {
  frameBoundaryLookup,
  mp4PresentationTime,
  readContactRenderReport,
  frameIndices,
  sampleImageSize,
} from './frame-sampling.js';
import { withCommandCancellation } from './cancellation.js';
import { isFrameIndex, UsageError } from './usage.js';
import { parseFrameRateOption } from './render-options.js';
import { parseProcessingControls } from './recipe-options.js';
import { readParams } from './json-argument.js';
import { readAudioChecks } from './export-audio-checks.js';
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
  cue?: number;
  reason?: string;
  cueCount?: number;
  warnings?: readonly unknown[];
};

const notRun = { status: 'not-run' } as const;
const notRequested = { status: 'not-requested' } as const;
const verdict = (passed: boolean): Check => ({
  status: passed ? 'passed' : 'failed',
});

function checkFailure(error: unknown, signal: AbortSignal): Check {
  signal.throwIfAborted();
  if (Media.findSourceChange(error)) throw error;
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
    const audio = await Media.compareAudioPackets(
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

async function checkRebuild(
  reference: string,
  file: string,
  signal: AbortSignal,
  delivered?: Mp4FrameIndex,
  preview?: Mp4FrameIndex,
) {
  try {
    const actual = delivered ?? (await Media.readMp4FrameIndex(file, signal));
    const expected =
      [preview, actual].find((index) => index?.path === resolve(reference)) ??
      (await Media.readMp4FrameIndex(reference, signal));
    const rebuild = await Media.compareRebuild(expected, actual, signal);
    return { check: verdict(rebuild.passed), rebuild };
  } catch (error) {
    return { check: checkFailure(error, signal), rebuild: undefined };
  }
}

type Rebuild = Awaited<ReturnType<typeof Media.compareRebuild>>;

function compactRebuild({
  passed,
  fileBytes,
  picture,
  pictureTiming,
  streamProperties,
  audio,
}: Rebuild) {
  return {
    passed,
    fileBytes: { identical: fileBytes.identical },
    picture,
    pictureTiming,
    streamProperties: {
      passed: streamProperties.passed,
      differences: streamProperties.differences,
      unsupported: streamProperties.unsupported,
    },
    audio: audio && {
      content: audio.content,
      timing: audio.timing,
      passed: audio.passed,
      tracks: audio.tracks.map(
        ({ track, expectedPackets, actualPackets, content, timing }) => ({
          track,
          expectedPackets,
          actualPackets,
          ...(content.firstMismatch && { content }),
          ...(timing?.firstMismatch && { timing }),
        }),
      ),
    },
  };
}

async function publishVerification<T extends Record<string, Check>>(
  scratch: string | undefined,
  output: string | undefined,
  checks: T,
  evidence: Record<string, unknown> & { rebuild?: Rebuild | undefined },
  values: CommandOptions,
  signal: AbortSignal,
) {
  const failed = Object.keys(checks).filter(
    (name) => checks[name]?.status === 'failed',
  );
  const status = failed.length
    ? 'failed'
    : Object.values(checks).some((check) => check.status === 'review-required')
      ? 'review-required'
      : 'passed';
  const ok = status === 'passed';
  const path = output && join(output, 'report.json');
  const report = {
    verificationVersion: 3,
    ok,
    status,
    path,
    checks,
    ...evidence,
  };
  const json = formatJson(report) + '\n';
  if (scratch && output) {
    await writeFile(join(scratch, 'report.json'), json, { flag: 'wx', signal });
    signal.throwIfAborted();
    await withNewOutputDirectory(output, () => rename(scratch, output));
  }
  const summary = values.compact && {
    ok,
    status,
    path,
    failed,
    checks: Object.fromEntries(
      Object.entries(checks).map(
        ([key, { status, message, cue, reason, cueCount }]) => [
          key,
          { status, message, cue, reason, cueCount },
        ],
      ),
    ),
    ...(checks.decode?.status === 'failed' && { decode: checks.decode }),
    pictureScan: evidence.pictureScan,
    rebuild: evidence.rebuild && compactRebuild(evidence.rebuild),
    firstVisualWarning: checks.visual?.warnings?.[0],
    ...(checks.frameTiming?.status === 'failed' && { timing: evidence.timing }),
    audioFailures: evidence.audioFailures,
  };
  process.stdout.write(summary ? formatJson(summary) + '\n' : json);
  if (!ok) {
    process.exitCode = 1;
    if (!values.json) {
      const message =
        status === 'review-required'
          ? 'Visual review required. Decode, frame timing, geometry and requested audio checks passed. Inspect the flagged frames.'
          : `Verification failed on ${failed.join(', ')}.`;
      process.stderr.write(message + (path ? ` Report: ${path}` : '') + '\n');
    }
  }
}

type Cue = ReturnType<typeof Video.parseSubtitles>[number];

function cueMismatch(expected: Cue | undefined, actual: Cue | undefined) {
  if (!expected) return 'extra';
  if (!actual) return 'missing';
  if (compareTimes(expected.start, actual.start) !== 0) return 'start';
  if (compareTimes(expected.end, actual.end) !== 0) return 'end';
  if (expected.text !== actual.text) return 'text';
}

async function checkSubtitleFile(
  file: string,
  timeline: ContactTimeline | undefined,
  pictureStart: number,
  signal: AbortSignal,
): Promise<Check> {
  if (
    !timeline ||
    pictureStart !== 0 ||
    timeline.captions.some((c) => c.text === undefined)
  )
    return {
      status: 'failed',
      message:
        'Supply a matching full-timeline render report with caption text.',
    };
  try {
    const { format, cues } = await Video.readSubtitleFile(file, signal);
    const expected = Video.parseSubtitles(
      Video.serializeSubtitles(
        timeline.captions.map((c) => ({ ...c, text: c.text! })),
        format,
      ),
      format,
    );
    for (let i = 0; i < Math.max(expected.length, cues.length); i++) {
      const reason = cueMismatch(expected[i], cues[i]);
      if (reason)
        return {
          status: 'failed',
          message: `Subtitle cue ${i + 1} mismatch (${reason}). Regenerate the sidecar from the approved definition.`,
          cue: i + 1,
          reason,
        };
    }
    return { status: 'passed', cueCount: cues.length };
  } catch (error) {
    return checkFailure(error, signal);
  }
}

function activeIds(intervals: ContactTimeline['clips'], time: RationalTime) {
  const ids: string[] = [];
  for (const { id, start, end } of intervals) {
    if (compareTimes(start, time) <= 0 && compareTimes(end, time) > 0)
      ids.push(id);
    if (ids.length === 8) break;
  }
  return ids;
}

async function checkPictureScan(
  delivered: Mp4FrameIndex,
  range: string,
  signal: AbortSignal,
  timeline: ContactTimeline | undefined,
  projectTime: (frame: number) => RationalTime,
  reference: NonNullable<Parameters<typeof Media.scanPicture>[4]>,
) {
  const [start = 0, end = delivered.ticks.length] =
    range === 'all' ? [] : range.split(':').map(Number);
  try {
    const result = await Media.scanPicture(
      delivered,
      start,
      end,
      signal,
      reference,
    );
    const check: Check = {
      status: result.total ? 'review-required' : 'passed',
    };
    if (!timeline) return { check, evidence: result };
    const findings = result.findings.map((finding) => {
      const time = projectTime(finding.startFrame);
      return {
        ...finding,
        atStart: {
          clipIds: activeIds(timeline.clips, time),
          captionIds: activeIds(timeline.captions, time),
        },
      };
    });
    return { check, evidence: { ...result, findings } };
  } catch (error) {
    return { check: checkFailure(error, signal) };
  }
}

function lumaTolerance(flag: string, input: string | undefined) {
  if (input === undefined) return 4;
  const value = Number(input);
  if (!input.trim() || !Number.isFinite(value) || value < 0 || value > 255)
    throw new UsageError(`--${flag} requires a number from 0 to 255.`);
  return value;
}

const reportFrameRate = Video.contactTimelineSchema.shape.frameRate.strip();

function exportedBoundaries(
  report: Record<string, unknown>,
  length: number,
  boundaryAt: (time: RationalTime) => number,
  add: (frame: number, event: BoundaryEvent) => void,
  timeline: ContactTimeline | undefined,
) {
  const pictureRate = reportFrameRate.safeParse(
    report.pictureFrameRate ?? timeline?.frameRate ?? report.frameRate,
  ).data;
  if (!pictureRate)
    throw new UsageError('Render report has no valid picture frame rate.');
  const startFrame = report.pictureStartFrame ?? report.startFrame ?? 0;
  if (!isFrameIndex(startFrame))
    throw new UsageError('Render report has no valid picture start frame.');
  const addProjectFrame = (frame: number, event: BoundaryEvent) => {
    if (frame <= startFrame) return;
    const time = frameTime(frame - startFrame, pictureRate);
    const boundary = boundaryAt(time);
    if (boundary > 0 && boundary < length)
      add(boundary, { ...event, projectFrame: frame });
  };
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
    if (!range || !isFrameIndex(range.startFrame))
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
  const evidence = Video.revisionEvidenceSchema.safeParse(
    report.revisionEvidence,
  ).data;
  if (!evidence)
    return { status: 'unverified', reason: 'missing-revision-evidence' };
  try {
    const params = await readParams(options.params, signal);
    const video = await withDefinitionConsole(() =>
      Video.compileCachedVideo(definition, {
        params,
        processing: parseProcessingControls(options),
        quality: evidence.settings.quality,
        preview: !evidence.settings.burnSubtitles,
        signal,
      }),
    );
    const { timeline, checkInputs } = await Video.inspectVideoRevision(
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
      timeline: Video.describeProjectContactTimeline(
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
  const rate = clock?.matches ? clock.rate : undefined;
  const at = (frame: number) =>
    rate
      ? frameTime(frame, rate)
      : mp4PresentationTime(media, media.ticks[frame]!);
  return {
    end: rate
      ? frameTime(media.ticks.length, rate)
      : mp4PresentationTime(media, media.end),
    at,
    boundaryAt: frameBoundaryLookup(media.ticks.length, at, rate),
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
  const reference = values['rebuild-against'];
  if (reference !== undefined) {
    if (
      !mp4(file) ||
      !mp4(reference) ||
      (destination !== undefined && !destination.trim())
    )
      throw new UsageError(
        'Choose two MP4 files for rebuild verification and an optional new output directory.',
      );
    if (against === undefined) {
      if (
        Object.keys(values).some(
          (key) =>
            !['rebuild-against', 'output', 'compact', 'json'].includes(key),
        )
      )
        throw new UsageError(
          'Add --against and --output to combine rebuild verification with other checks.',
        );
      return withCommandCancellation(async (signal) => {
        const output = destination && resolve(destination);
        if (output && (await Media.ifPresent(lstat(output))))
          throw new UsageError('Verification requires a new report directory.');
        const { check, rebuild } = await checkRebuild(reference, file, signal);
        const publish = (scratch?: string) =>
          publishVerification(
            scratch,
            output,
            { rebuild: check },
            { reference: resolve(reference), export: resolve(file), rebuild },
            values,
            signal,
          );
        return output
          ? withOutputScratch(dirname(output), 'opencut-verify-', publish)
          : publish();
      });
    }
  }
  if (!mp4(file) || !against || !mp4(against) || !destination?.trim())
    throw new UsageError(
      'Choose a delivered MP4, --against <approved-preview.mp4> and --output <new-directory>.',
    );
  const output = resolve(destination);
  const exportPath = resolve(file);
  const previewPath = resolve(against);
  const size = sampleImageSize(values.size);
  const tolerance = lumaTolerance('luma-tolerance', values['luma-tolerance']);
  const boundaryTolerance = lumaTolerance(
    'boundary-tolerance',
    values['boundary-tolerance'],
  );
  const requested = frameIndices('frames', values.frames);
  const manual = frameIndices('boundaries', values.boundaries) ?? [];
  const timestamps = (flag: 'timestamps' | 'boundary-timestamps') =>
    values[flag]?.split(',').map((value) => {
      try {
        return Video.parseSubtitleTime(value.trim());
      } catch {
        throw new UsageError(
          `Invalid --${flag} time '${value}'. Use seconds, a fraction or clock time.`,
        );
      }
    });
  const requestedTimes = timestamps('timestamps');
  const manualTimes = timestamps('boundary-timestamps') ?? [];
  const subtitleFile = values['subtitle-file'];
  if (subtitleFile !== undefined && !subtitleFile.trim())
    throw new UsageError('Choose an SRT or VTT file.');
  const scan = values['scan-picture'];
  if (scan !== undefined && scan !== 'all' && !/^\d+:\d+$/.test(scan))
    throw new UsageError(
      'Use --scan-picture all or start:end with zero-based frame numbers.',
    );
  const audioMaster = values['audio-master'];
  await withCommandCancellation(async (signal) => {
    if (await Media.ifPresent(lstat(output)))
      throw new UsageError('Verification requires a new report directory.');
    const audioManifest = values['audio-checks'];
    const decodedChecks =
      audioManifest === undefined
        ? undefined
        : await readAudioChecks(audioManifest, signal);
    async function verifyAudio(delivered?: Mp4FrameIndex) {
      const pictureEnd = delivered
        ? (delivered.firstPts + delivered.end) * tickSeconds(delivered)
        : undefined;
      const [packets, decoded] = await Promise.all([
        checkAudio(audioMaster, exportPath, signal),
        decodedChecks &&
          Media.verifyDecodedAudio(
            exportPath,
            decodedChecks,
            signal,
            pictureEnd,
          ),
      ]);
      const { audio, ...checks } = packets;
      return {
        checks: {
          ...checks,
          decodedAudio: decoded ? verdict(decoded.passed) : notRequested,
        },
        evidence: {
          ...(audio && { audio }),
          ...(decoded && {
            decodedAudio: decoded,
            audioFailures: decoded.results.flatMap(
              ({ passed, type, reason, startSeconds, endSeconds }, index) =>
                passed
                  ? []
                  : [{ index, type, reason, startSeconds, endSeconds }],
            ),
          }),
        },
      };
    }
    const previewRead = Media.readMp4FrameIndex(previewPath, signal);
    const [previewIndex, exportIndex] = await Promise.allSettled([
      previewRead,
      exportPath === previewPath
        ? previewRead
        : Media.readMp4FrameIndex(exportPath, signal),
    ]);
    const reportPath =
      values['render-report'] ??
      (values.definition ? Video.deliveryReportPath(exportPath) : undefined);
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
      ...(subtitleFile && { subtitleFile: resolve(subtitleFile) }),
      preview: previewPath,
      export: exportPath,
      ...(reportPath && { renderReport: resolve(reportPath) }),
    };
    if (
      previewIndex.status === 'rejected' ||
      exportIndex.status === 'rejected'
    ) {
      const { checks: audioChecks, evidence: audioEvidence } =
        await verifyAudio(
          exportIndex.status === 'fulfilled' ? exportIndex.value : undefined,
        );
      return withOutputScratch(
        dirname(output),
        'opencut-verify-',
        async (scratch) => {
          await publishVerification(
            scratch,
            output,
            {
              decode: { ...verdict(false), inputs },
              ...(reference && { rebuild: notRun }),
              frameTiming: notRun,
              geometry: notRun,
              ...audioChecks,
              ...(subtitleFile && { subtitles: notRun }),
              ...(scan && { pictureScan: notRun }),
              visual: notRun,
            },
            { ...paths, ...audioEvidence },
            values,
            signal,
          );
        },
      );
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
        : Video.contactTimelineSchema.parse(renderReport.contactTimeline);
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
    const previewClock =
      preview === delivered && !rate
        ? deliveryClock
        : inferredFrameClock(preview);
    const inferredPreviewRate = previewClock?.matches
      ? previewClock.rate
      : undefined;
    const previewTime = pictureClock(preview, previewClock);
    const deliveryTime = pictureClock(delivered, deliveryClock);
    const length = deliveryTime.boundaryAt(previewTime.end);
    const sharedPreviewLength = previewTime.boundaryAt(deliveryTime.end);
    function sample(time: RationalTime, boundary = false) {
      if (
        compareTimes(time, previewTime.end) >= 0 ||
        compareTimes(time, deliveryTime.end) >= 0
      )
        throw new UsageError(
          'Requested timestamp is outside the shared picture duration.',
        );
      const frame = Math.min(length, deliveryTime.boundaryAt(time, !boundary));
      return boundary ? frame : frame - 1;
    }
    const defaults = () =>
      sharedPreviewLength < length
        ? Video.evenlySpacedFrames(
            0,
            sharedPreviewLength,
            Math.min(8, sharedPreviewLength),
          ).map((frame) => sample(previewTime.at(frame)))
        : Video.evenlySpacedFrames(0, length, Math.min(8, length));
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
        deliveryTime.boundaryAt,
        addBoundary,
        timeline,
      );
    if ([...frames].some((frame) => frame >= length))
      throw new UsageError(`Choose shared frame indices below ${length}.`);
    const boundaries = [...boundaryEvents.keys()].sort((a, b) => a - b);
    const orderedFrames = [...frames].sort((a, b) => a - b);
    const previewFrames = orderedFrames.map(
      (frame) => previewTime.boundaryAt(deliveryTime.at(frame), true) - 1,
    );
    const timing = compareFrameClock(
      preview,
      delivered,
      deliveryClock,
      previewTime.end,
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
      const exportTime = deliveryTime.at(frame);
      const relation = compareTimes(exportTime, previewTime.at(before));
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
            compareTimes(toProject(previewTime.at(before)), end) < 0 &&
            compareTimes(toProject(previewTime.at(after)), start) >= 0,
        );
      const selectedShot = shot && shot.length === 1 ? shot[0] : undefined;
      const interpolation =
        selectedShot &&
        after !== undefined &&
        compareTimes(selectedShot.start, toProject(previewTime.at(before))) <=
          0 &&
        compareTimes(toProject(previewTime.at(after)), selectedShot.end) < 0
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
    return withOutputScratch(
      dirname(output),
      'opencut-verify-',
      async (scratch) => {
        let visualFailure: Check | undefined;
        const picture = await Media.compareExportFrames(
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
          if (error instanceof Media.ExportFrameDecodeError)
            inputs[error.input] = failure;
          else visualFailure = failure;
          return undefined;
        });
        const { checks: audioChecks, evidence: audioEvidence } =
          await verifyAudio(delivered);
        const rebuildCheck = reference
          ? await checkRebuild(reference, file, signal, delivered, preview)
          : undefined;
        const subtitles =
          subtitleFile &&
          (await checkSubtitleFile(
            subtitleFile,
            timeline,
            pictureStart,
            signal,
          ));
        const pictureScan = scan
          ? await checkPictureScan(
              delivered,
              scan,
              signal,
              trackClockMatches ? timeline : undefined,
              (frame) => toProject(deliveryTime.at(frame)),
              {
                media: preview,
                frameAt: (frame, exclusiveEnd) => {
                  if (!trackClockMatches || !geometry.passed || frame > length)
                    return;
                  const time =
                    frame === delivered.ticks.length
                      ? deliveryTime.end
                      : deliveryTime.at(frame);
                  if (exclusiveEnd)
                    return compareTimes(time, previewTime.end) <= 0
                      ? previewTime.boundaryAt(time)
                      : undefined;
                  if (frame < length)
                    return previewTime.boundaryAt(time, true) - 1;
                },
              },
            )
          : undefined;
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
            ...(rebuildCheck && { rebuild: rebuildCheck.check }),
            ...audioChecks,
            ...(subtitles && { subtitles }),
            ...(pictureScan && { pictureScan: pictureScan.check }),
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
            ...(rebuildCheck && { rebuild: rebuildCheck.rebuild }),
            ...(recovered && {
              definitionEvidence: {
                status: recovered.status,
                reason: recovered.reason,
              },
            }),
            fingerprints: {
              preview: preview.fingerprint,
              export: delivered.fingerprint,
            },
            columns: ['approved-preview', 'decoded-export'],
            timing,
            geometry,
            ...(pictureScan?.evidence && { pictureScan: pictureScan.evidence }),
            ...pictureChecks,
            ...audioEvidence,
            samples,
            boundaries: boundaryChecks,
          },
          values,
          signal,
        );
      },
    );
  });
}
