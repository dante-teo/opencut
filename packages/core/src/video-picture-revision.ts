import { errorMessage } from '@opencut/shared';
import { createOutputScratch } from '@opencut/media';
import { nativeKernels } from '@opencut/media/native-kernels';
import { link, lstat, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  accountRenderBytes,
  accountRenderFile,
  compareAudioPackets,
  inspectPicturePackets,
  MediaError,
  PictureTimestampError,
  probeMedia,
  randomAccessFrames,
  renderVideoTimeline,
  withExportProgress,
  revisionProgress,
  runMediaTool,
  sameFrameRate,
  SourceChangedError,
  verifyDeliveryStreamTiming,
  verifyMuxedPictureTiming,
} from '@opencut/media';
import type { PicturePackets, RenderProgress } from '@opencut/media';
import { withRenderSources } from './render-sources.js';
import { inspectVideoLayout, VideoLayoutError } from './video-layout.js';
import {
  inspectVideoSourceCoverage,
  SourceCoverageError,
} from './video-source-coverage.js';
import { renderCompiledVideo } from './video-render.js';
import type { PublishVideoDelivery } from './video-render-report.js';
import type { CompiledVideo } from './video-compiler.js';
import {
  compareRevisionTimelines,
  inspectVideoRevision,
  matchesRevisionPicture,
} from './video-revision.js';
import type { RevisionEvidence, RevisionTimeline } from './video-revision.js';
import {
  fingerprintFile,
  hashJson,
  matchesFingerprint,
  missing,
} from './video-integrity.js';
import type { FileFingerprint } from './video-integrity.js';
import { copyVideoInput, videoInputIdentity } from './video-input.js';

interface Range {
  startFrame: number;
  endFrame: number;
}
type Segment = Range & { action: 'encode' | 'copy'; sourceStartFrame?: number };
type TimingLocation =
  { stage: 'segment'; index: number } | { stage: 'join' | 'delivery' };

export class PictureRevisionTimingError extends MediaError {
  readonly details;

  constructor(
    stage: TimingLocation['stage'],
    frame: number,
    segment: (Segment & { index: number }) | undefined,
    cause: PictureTimestampError,
  ) {
    const range = segment
      ? `, segment ${segment.index + 1} (${segment.action}), frames [${segment.startFrame}, ${segment.endFrame})`
      : '';
    super(
      `Picture revision ${stage}${range}, frame ${frame}. ${cause.message}`,
      { cause },
    );
    this.details = { stage, frame, segment, timestamp: cause.timestamp };
  }
}

const length = ({ startFrame, endFrame }: Range) => endFrame - startFrame;

function merge(ranges: readonly Range[]) {
  const result: Range[] = [];
  for (const range of ranges.toSorted((a, b) => a.startFrame - b.startFrame)) {
    const last = result.at(-1);
    if (last && range.startFrame <= last.endFrame)
      last.endFrame = Math.max(last.endFrame, range.endFrame);
    else
      result.push({ startFrame: range.startFrame, endFrame: range.endFrame });
  }
  return result;
}

/** Bind text dependencies to the pixels produced with the actual font fallback. */
function withRasterKeys(timeline: RevisionTimeline): RevisionTimeline {
  return {
    ...timeline,
    picture: timeline.picture.map((layer) =>
      layer.rasterKey
        ? { ...layer, key: hashJson([layer.key, layer.rasterKey]) }
        : layer,
    ),
  };
}

function streamSettings(metadata: PicturePackets['metadata']) {
  return [
    metadata.codec,
    metadata.width,
    metadata.height,
    metadata.pixelFormat,
    metadata.timeBase,
    metadata.frameRateRatio,
    metadata.colorSpace,
    metadata.colorPrimaries,
    metadata.colorTransfer,
    metadata.colorRange,
    metadata.rotation ?? 0,
    metadata.sampleAspectRatio ?? 1,
    metadata.hasHdrMetadata ?? false,
    metadata.chromaLocation,
    metadata.fieldOrder,
  ];
}

export async function planPictureRevision(
  video: CompiledVideo,
  baseline: string,
  output: string,
  evidence: RevisionEvidence,
  expected: FileFingerprint,
  signal?: AbortSignal,
  observed?: Awaited<ReturnType<typeof fingerprintFile>>,
) {
  const settings = evidence.settings;
  const candidate = await inspectVideoRevision(video, output, settings, signal);
  const { timeline, inspected } = candidate;
  const before = evidence.timeline;
  const reasons: string[] = [];
  const checks: { check: string; status: 'passed' | 'failed' | 'skipped' }[] =
    [];
  function check(name: string, passed: boolean | undefined, reason?: string) {
    checks.push({
      check: name,
      status: passed === undefined ? 'skipped' : passed ? 'passed' : 'failed',
    });
    if (passed === false && reason) reasons.push(reason);
  }
  // Legacy reports lack raster keys. When the full picture key differs, any
  // text range without matching raster evidence must be encoded again.
  const samePicture = before.pictureKey === timeline.pictureKey;
  const { ranges: differences } = samePicture
    ? compareRevisionTimelines(before, timeline)
    : compareRevisionTimelines(
        withRasterKeys(before),
        withRasterKeys(timeline),
      );
  const audioReuse =
    before.audioSettingsKey === timeline.audioSettingsKey &&
    !differences.some(({ affects }) => affects !== 'picture') &&
    before.frameCount === timeline.frameCount &&
    sameFrameRate(
      before.frameRate.numerator + '/' + before.frameRate.denominator,
      timeline.frameRate.numerator,
      timeline.frameRate.denominator,
    );
  const affectedRanges = differences.filter(
    ({ affects }) => affects !== 'audio',
  );
  const reactive = !audioReuse
    ? [...before.picture, ...timeline.picture].filter(
        ({ kind, audioDriven }) =>
          kind === 'audio-driven graphic' || audioDriven,
      )
    : [];
  const changed = merge([...affectedRanges, ...reactive]);
  const durationChanged = before.frameCount !== timeline.frameCount;
  const compatible = !(
    before.pictureSettingsKey !== timeline.pictureSettingsKey ||
    evidence.width !== inspected.outputWidth ||
    evidence.height !== inspected.outputHeight ||
    evidence.frameCount !== before.frameCount ||
    !sameFrameRate(
      evidence.frameRate.numerator + '/' + evidence.frameRate.denominator,
      timeline.frameRate.numerator,
      timeline.frameRate.denominator,
    ) ||
    settings.outputFrameRate !== undefined
  );
  check(
    'candidate-delivery-settings',
    compatible,
    evidence.backend &&
      (evidence.backend.ffmpeg !== candidate.backend.ffmpeg ||
        evidence.backend.ffprobe !== candidate.backend.ffprobe)
      ? 'The FFmpeg or FFprobe version differs from the baseline. Full picture settings and coded boundaries need fresh verification.'
      : 'The encoder, picture settings or project-to-delivery frame grid differ.',
  );
  check(
    'picture-change-coverage',
    changed.length > 0 || samePicture,
    'Picture dependencies changed outside the ranges described by this report.',
  );

  const baselinePath = resolve(baseline);
  const fingerprint =
    observed ??
    (await fingerprintFile(
      baselinePath,
      signal,
      'checking picture revision baseline',
      true,
    ));
  const baselineMatches = matchesFingerprint(fingerprint, expected);
  check(
    'baseline-fingerprint',
    baselineMatches,
    'The baseline MP4 fingerprint does not match the render report.',
  );
  let picture: PicturePackets | undefined;
  let access: number[] = [];
  let packetGrid: boolean | undefined;
  let randomAccess: boolean | undefined;
  const baselineStable =
    fingerprint.identity === videoInputIdentity(baselinePath);
  if (!reasons.length && baselineStable) {
    packetGrid = false;
    try {
      picture = await inspectPicturePackets(baselinePath, signal, true);
      if (!matchesRevisionPicture(picture, evidence))
        throw new MediaError(
          'The baseline video stream or packet grid does not match the render report.',
        );
      packetGrid = true;
      randomAccess = false;
      access = await randomAccessFrames(baselinePath, picture, signal);
      randomAccess = access[0] === 0;
      if (!randomAccess)
        reasons.push(
          'The baseline lacks a provable initial random-access frame.',
        );
    } catch (error) {
      signal?.throwIfAborted();
      reasons.push(errorMessage(error));
    }
  }
  check('baseline-packet-grid-and-identity', packetGrid);
  check('baseline-random-access', randomAccess);
  const baselineUnchanged =
    baselineStable && fingerprint.identity === videoInputIdentity(baselinePath);
  check(
    'baseline-unchanged',
    baselineUnchanged,
    'The baseline changed during preflight.',
  );
  const segments: Segment[] = reasons.length
    ? []
    : durationChanged
      ? nativeKernels().planShiftedPictureSplice(
          access,
          evidence.frameCount,
          timeline.frameCount,
          before.picturePartitions ?? [],
          timeline.picturePartitions ?? [],
          changed,
          reactive,
        )
      : nativeKernels().planPictureSplice(access, changed, evidence.frameCount);
  const copyRanges = segments.filter(({ action }) => action === 'copy');
  const encodeRanges = segments.filter(({ action }) => action === 'encode');
  check(
    'partial-reuse',
    segments.length ? copyRanges.length > 0 : undefined,
    'The safe coded boundaries cover the entire export. Use a full render.',
  );
  const pendingChecks: { check: string; ranges?: Segment[] }[] = [];
  if (!reasons.length) {
    if (video.layoutAssertions?.length)
      pendingChecks.push({ check: 'layout-assertions' });
    if (encodeRanges.length)
      pendingChecks.push({
        check: 'encoded-segment-timestamps-codec-and-random-access',
        ranges: encodeRanges,
      });
    pendingChecks.push(
      {
        check: 'copied-segment-timestamps-and-packet-identity',
        ranges: copyRanges,
      },
      { check: 'joined-packet-timestamps-and-identity' },
      { check: 'delivery-timestamps-audio-alignment-and-full-decode' },
    );
  }
  let reusedBytes = 0;
  if (picture) {
    const packetSizes = Array<number>(picture.frameCount);
    for (const { pts, size } of picture.packets)
      packetSizes[pts / picture.step] = Number(size);
    for (const segment of copyRanges) {
      const start = segment.sourceStartFrame ?? segment.startFrame;
      for (let frame = start; frame < start + length(segment); frame++)
        reusedBytes += packetSizes[frame]!;
    }
  }
  const copyAudio = audioReuse && baselineUnchanged && baselineMatches;
  const rangeEvidence = reasons.length
    ? [
        {
          startFrame: 0,
          endFrame: timeline.frameCount,
          action: 'encode',
          evidence: ['full-render-required'],
        },
      ]
    : segments.map((segment) => ({
        ...segment,
        evidence:
          segment.action === 'copy'
            ? [
                segment.sourceStartFrame !== undefined
                  ? 'matching-picture-partitions'
                  : 'matching-picture-dependencies',
                'baseline-packet-grid-and-identity',
                'closed-random-access-boundaries',
              ]
            : [
                'changed-picture-dependencies-or-timeline',
                'expanded-to-closed-random-access-boundaries',
              ],
      }));
  return {
    report: {
      event: 'picture-revision-preflight',
      status: reasons.length ? ('blocked' as const) : ('eligible' as const),
      baseline: baselinePath,
      checks,
      pendingChecks,
      reasons,
      changedRanges: changed,
      affectedRanges,
      encodeRanges,
      copyRanges,
      rangeEvidence,
      fullRenderRequired: reasons.length > 0,
      ...(durationChanged && {
        shiftedReuseEvidence: !!before.picturePartitions?.length,
      }),
      audio: copyAudio ? ('reuse' as const) : ('render' as const),
      framesToEncode: encodeRanges.reduce(
        (frames, range) => frames + length(range),
        0,
      ),
      reusedBytes,
    },
    segments,
    picture,
    identity: fingerprint.identity,
    baselineMatches,
    baselineFingerprint: {
      bytes: fingerprint.bytes,
      sha256: fingerprint.sha256,
    },
    checkInputs: candidate.checkInputs,
    timeline,
    backend: candidate.backend,
  };
}

type Preflight = Awaited<ReturnType<typeof planPictureRevision>>;

function orderedHashes(picture: PicturePackets) {
  return [...picture.packets]
    .sort((a, b) => a.pts - b.pts)
    .map(({ data_hash }) => data_hash);
}

type RevisionOptions = {
  signal?: AbortSignal | undefined;
  onProgress?: ((event: RenderProgress) => void) | undefined;
  audioMixCacheDirectory?: string | undefined;
  publishOutput?: PublishVideoDelivery;
};
export async function renderPictureRevision(
  video: CompiledVideo,
  output: string,
  evidence: RevisionEvidence,
  preflight: Preflight,
  options: RevisionOptions = {},
) {
  return withExportProgress(
    options.onProgress,
    async (report, signal) => {
      const progress = revisionProgress(
        report,
        preflight.segments,
        preflight.timeline.frameCount,
      );
      const result = await executePictureRevision(
        video,
        output,
        evidence,
        preflight,
        { ...options, signal, onProgress: progress?.child },
        progress,
      );
      progress?.ready();
      return result;
    },
    options.signal,
  );
}

async function executePictureRevision(
  video: CompiledVideo,
  output: string,
  evidence: RevisionEvidence,
  preflight: Preflight,
  options: RevisionOptions,
  progress: ReturnType<typeof revisionProgress>,
) {
  const { report, picture, identity, segments } = preflight;
  if (report.status === 'blocked' || !picture)
    throw new MediaError(
      'Picture revision preflight blocked encoded packet reuse.',
    );
  const { signal, onProgress } = options;
  const path = resolve(output);
  if (
    await lstat(path).catch((error: unknown) => {
      if (!missing(error)) throw error;
    })
  )
    throw new MediaError(`Choose a new output path. '${path}' already exists.`);
  const { baseline } = report;
  const settings = evidence.settings;
  const sourceCoverage = await inspectVideoSourceCoverage(video, {
    ...settings,
    signal,
  });
  if (sourceCoverage && !sourceCoverage.ok)
    throw new SourceCoverageError(sourceCoverage);
  const { numerator, denominator } = evidence.frameRate;
  const seconds = (frames: number) =>
    ((frames * denominator) / numerator).toFixed(9);
  const count = preflight.timeline.frameCount;
  const videoArgs = [
    '-map',
    '0:v:0',
    '-an',
    '-c:v',
    'copy',
    '-video_track_timescale',
    String(numerator),
  ];
  const clock = performance.now();
  const scratch = await createOutputScratch(
    dirname(path),
    'opencut-picture-revision-',
  );
  const run = async (args: string[], stage: string, writesFile = true) => {
    const result = await runMediaTool(
      'ffmpeg',
      ['-v', 'error', '-nostdin', '-xerror', ...args],
      8 * 1024 * 1024,
      600_000,
      { signal, stage, writesFile },
    );
    if (writesFile) await accountRenderFile(args.at(-1)!);
    return result;
  };
  const checkBaseline = () => {
    signal?.throwIfAborted();
    if (videoInputIdentity(baseline) !== identity)
      throw new MediaError('Baseline MP4 changed during picture revision.');
  };
  let timingLocation: TimingLocation | undefined;
  try {
    const lists: string[] = ['ffconcat version 1.0'];
    const expectedVideo: string[] = [];
    const baselineHashes = orderedHashes(picture);
    preflight.checkInputs();
    checkBaseline();
    const approved = join(scratch, 'approved.mp4');
    accountRenderBytes(preflight.baselineFingerprint.bytes);
    await copyVideoInput(
      baseline,
      identity,
      approved,
      signal,
      'picture revision snapshot',
    );
    const layout = video.layoutAssertions?.length
      ? await inspectVideoLayout(video, {
          burnSubtitles: settings.burnSubtitles,
          signal,
        })
      : undefined;
    if (layout && !layout.ok) throw new VideoLayoutError(layout);
    for (const [i, segment] of segments.entries()) {
      timingLocation = { stage: 'segment', index: i };
      const { startFrame, endFrame, action } = segment;
      progress?.start(startFrame);
      const sourceStart = segment.sourceStartFrame ?? startFrame;
      const name = `part-${i}.mp4`;
      const part = join(scratch, name);
      if (action === 'copy')
        await run(
          [
            '-ss',
            seconds(sourceStart),
            '-i',
            approved,
            ...videoArgs,
            '-frames:v',
            String(length(segment)),
            part,
          ],
          'copying baseline video packets',
        );
      else
        await withRenderSources(
          video,
          signal,
          (plan) =>
            renderVideoTimeline({
              ...plan,
              ...settings,
              // Visuals keep the entire timeline, including reactive analysis.
              visualClips: plan.visualClips.filter(
                ({ subtitle }) => settings.burnSubtitles || !subtitle,
              ),
              output: part,
              range: { startFrame, endFrame },
              signal,
              ...(onProgress && { onProgress }),
            }),
          { ...settings, scratch },
        );
      const encoded = await inspectPicturePackets(part, signal, true);
      if (
        encoded.frameCount !== length(segment) ||
        encoded.extradataHash !== picture.extradataHash ||
        hashJson(streamSettings(encoded.metadata)) !==
          hashJson(streamSettings(picture.metadata)) ||
        (await randomAccessFrames(part, encoded, signal))[0] !== 0
      )
        throw new MediaError(
          `Frames [${startFrame}, ${endFrame}) do not have compatible codec settings or an independent start. Use a full render.`,
        );
      const hashes = orderedHashes(encoded);
      if (
        action === 'copy' &&
        hashJson(hashes) !==
          hashJson(
            baselineHashes.slice(sourceStart, sourceStart + length(segment)),
          )
      )
        throw new MediaError(
          `Packet copying changed frames [${startFrame}, ${endFrame}). Use a full render.`,
        );
      progress?.finish(segment);
      expectedVideo.push(...hashes);
      lists.push(`file '${name}'`, 'duration ' + seconds(length(segment)));
    }
    progress?.mux();
    timingLocation = { stage: 'join' };
    const list = join(scratch, 'parts.ffconcat');
    const concat = lists.join('\n') + '\n';
    accountRenderBytes(Buffer.byteLength(concat));
    await writeFile(list, concat, { signal });
    const joined = join(scratch, 'joined.mp4');
    await run(
      [
        // Keep the demuxer's verified video clock, including negative DTS.
        // AAC priming in an encoded part can otherwise shift the concat output.
        '-copyts',
        '-f',
        'concat',
        '-safe',
        '1',
        '-auto_convert',
        '0',
        '-i',
        list,
        ...videoArgs,
        joined,
      ],
      'joining coded video ranges',
    );
    const joinedPicture = await inspectPicturePackets(joined, signal);
    if (joinedPicture.frameCount !== count)
      throw new MediaError(
        `Joined ranges have ${joinedPicture.frameCount} video packets. Expected ${count}.`,
      );
    const unit = `ticks (${picture.metadata.timeBase} seconds per tick)`;
    if (joinedPicture.step !== picture.step)
      throw new PictureTimestampError({
        field: 'Joined video packet duration',
        expected: picture.step,
        actual: joinedPicture.step,
        unit,
      });
    if (joinedPicture.packets[0]!.dts !== picture.packets[0]!.dts)
      throw new PictureTimestampError({
        field: 'First joined video decode timestamp (DTS)',
        expected: picture.packets[0]!.dts,
        actual: joinedPicture.packets[0]!.dts,
        unit,
      });
    if (
      joinedPicture.extradataHash !== picture.extradataHash ||
      hashJson(orderedHashes(joinedPicture)) !== hashJson(expectedVideo)
    )
      throw new MediaError(
        'Joined video failed packet identity verification. Use a full render.',
      );
    timingLocation = { stage: 'delivery' };
    const staged = join(scratch, 'delivery.mp4');
    if (report.audio === 'reuse')
      await run(
        [
          '-i',
          joined,
          '-i',
          approved,
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c',
          'copy',
          '-video_track_timescale',
          String(numerator),
          '-movflags',
          '+faststart',
          staged,
        ],
        'copying approved audio packets',
      );
    else
      await renderCompiledVideo(video, staged, {
        ...settings,
        signal,
        ...(onProgress && { onProgress }),
        audioMixCacheDirectory: options.audioMixCacheDirectory,
        pictureFrom: {
          path: joined,
          identity: videoInputIdentity(joined)!,
          packetHash: joinedPicture.packetHash,
          timingHash: joinedPicture.timingHash,
        },
      });

    progress?.verifying(false);
    const deliveryIdentity = videoInputIdentity(staged);
    const checkDelivery = () => {
      signal?.throwIfAborted();
      const observed = videoInputIdentity(staged);
      if (!deliveryIdentity || observed !== deliveryIdentity)
        throw new SourceChangedError(
          staged,
          'staged revision verification',
          deliveryIdentity,
          observed,
        );
    };
    checkDelivery();
    const delivery = await inspectPicturePackets(staged, signal);
    verifyMuxedPictureTiming(joinedPicture, delivery);
    const metadata = await probeMedia(staged, signal);
    const durationSeconds = (count * denominator) / numerator;
    verifyDeliveryStreamTiming(metadata, durationSeconds, count);
    if (
      delivery.packetHash !== joinedPicture.packetHash ||
      metadata.audio?.codec !== 'aac' ||
      metadata.audio.sampleRate !== settings.audioSampleRate ||
      metadata.audio.channels !== settings.audioChannels
    )
      throw new MediaError(
        'Final delivery did not preserve packet timing or audio alignment.',
      );
    const audioIdentity =
      report.audio === 'reuse'
        ? await compareAudioPackets(approved, staged, signal, {
            includeTiming: true,
          })
        : undefined;
    if (audioIdentity && !audioIdentity.passed)
      throw new MediaError(
        'The approved audio packets did not survive the mux.',
      );
    if (audioIdentity) audioIdentity.approvedMaster = baseline;
    const joins = segments.slice(1).map(({ startFrame }) => startFrame);
    const joinFrames = [
      ...new Set(joins.flatMap((frame) => [frame - 1, frame])),
    ];
    const samples = await run(
      [
        '-i',
        staged,
        ...(joinFrames.length
          ? [
              '-map',
              '0:v:0',
              '-vf',
              'select=' +
                joinFrames.map((frame) => `eq(n\\,${frame})`).join('+'),
              '-fps_mode',
              'passthrough',
              '-f',
              'framemd5',
              'pipe:1',
              '-map',
              '0:a:0',
              '-f',
              'null',
              '-',
            ]
          : ['-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-']),
      ],
      'decoding the complete picture revision and inspecting its joins',
      false,
    );
    const hashes = samples
      .toString('utf8')
      .split('\n')
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => line.split(',').at(-1)!.trim());
    if (
      hashes.length !== joinFrames.length ||
      hashes.some((hash) => !/^[a-f0-9]{32}$/.test(hash))
    )
      throw new MediaError('Could not decode every frame beside a coded join.');
    const joinSamples = joinFrames.map((frame, i) => ({
      frame,
      decodedMd5: hashes[i],
    }));
    const outputFingerprint = await fingerprintFile(staged, signal);
    checkDelivery();
    const result = {
      path,
      width: evidence.width,
      height: evidence.height,
      frameCount: delivery.frameCount,
      frameRate: evidence.frameRate,
      durationSeconds,
      revisionEvidence: {
        ...evidence,
        frameCount: delivery.frameCount,
        backend: preflight.backend,
        timeline: preflight.timeline,
        packetHash: delivery.packetHash,
        timingHash: delivery.timingHash,
      },
      ...(layout && { layout }),
      ...(sourceCoverage && { sourceCoverage }),
      outputFingerprint: {
        bytes: outputFingerprint.bytes,
        sha256: outputFingerprint.sha256,
      },
      preflight: report,
      revisionBaselineFingerprint: preflight.baselineFingerprint,
      pictureRanges: segments.map(({ startFrame, endFrame, action }) => ({
        startFrame,
        endFrame,
        status: action === 'copy' ? ('reused' as const) : ('rendered' as const),
      })),
      verification: {
        completeDecode: true,
        joins,
        joinSamples,
        packetIdentity: true,
        audioIdentity,
      },
      seconds: (performance.now() - clock) / 1000,
    };
    const publish = async () => {
      preflight.checkInputs();
      checkBaseline();
      checkDelivery();
      await link(staged, path);
    };
    progress?.verifying();
    if (options.publishOutput) await options.publishOutput(result, publish);
    else await publish();
    return result;
  } catch (error) {
    if (!(error instanceof PictureTimestampError) || !timingLocation)
      throw error;
    const { stage } = timingLocation;
    const index =
      stage === 'segment'
        ? timingLocation.index
        : segments.findIndex(
            ({ startFrame, endFrame }) =>
              error.frame >= startFrame && error.frame < endFrame,
          );
    const segment = segments[index];
    const frame =
      error.frame + (stage === 'segment' ? (segment?.startFrame ?? 0) : 0);
    throw new PictureRevisionTimingError(
      stage,
      frame,
      segment && { ...segment, index },
      error,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
