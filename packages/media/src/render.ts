import { inspectMixFile } from './mix-inspection.js';
import { estimates } from './export-estimate.js';
import {
  errorMessage,
  opaqueCanvasColor,
  pictureRetiming,
  visualGeometry,
  usesLayerTransform,
  type RenderTimeMapping,
  type ProfessionalMix,
  type TextLayer,
  type VisualAnimation,
  type VisualGroup,
  type TransitionRamp,
  maxRenderedSubtitleCues,
} from '@opencut/shared';
import { ifPresent } from './file-status.js';
import { playbackTiming } from './playback-timing.js';
import { previewLayers } from './preview-layers.js';
import {
  validateRenderOptions,
  indexRenderTransitions,
} from './render-validation.js';
import { visiblePictureRegion } from './picture-decode.js';
import {
  openPictureCompositor,
  runPictureCommand,
  useRustPicture,
} from './picture-backend.js';
import {
  audioPacketMismatch,
  compareAudioPackets,
} from './export-verification.js';
import { verifyStagedDelivery } from './delivery-verification.js';
import { prepareProfessionalMix } from './professional-mix.js';
import type { AudioMixCache } from './professional-mix.js';
import { aacEncoderArguments, type AudioMixReport } from './audio-mastering.js';
import {
  prepareTimelineAudio,
  renderTimelineAudioReference,
} from './timeline-audio.js';
import { audioSampleAtFrame, type AudioRenderClip } from './audio-graph.js';
import { decodeStillFrame } from './frame.js';
import { createOutputScratch } from './output-scratch.js';
import {
  access,
  link,
  lstat,
  mkdtemp,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { constants, type Stats } from 'node:fs';
import sharp from 'sharp';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { probeMedia, isStillImage, videoSourceDuration } from './probe.js';
import type { MediaMetadata } from './probe.js';
import {
  inspectPictureColor,
  pictureColor,
  pictureColorDiagnostic,
  pictureInputMatrix,
} from './picture-color.js';
import { checkRenderSignal, MediaError, runMediaTool } from './process.js';
import {
  copyVerifiedSource,
  findSourceChange,
  assertSourceIdentity,
  fileIdentity,
} from './source-integrity.js';
import {
  accountRenderBytes,
  accountRenderFile,
  checkRenderBudget,
  hasRenderWriteLimit,
  renderNativeResources,
} from './render-budget.js';
import {
  renderCodecs,
  renderQualities,
  renderResolutions,
  type RenderCodec,
  type RenderEncoder,
  type RenderQuality,
  type RenderResolution,
} from './render-options.js';
import {
  renderCompositionProgress,
  renderProgress,
  withExportProgress,
} from './render-progress.js';
import type { RenderProgress } from './render-progress.js';
import {
  EncoderProbeError,
  encoderArguments,
  selectRenderEncoder,
  type RenderEncoderProbe,
  type RenderEncoderReport,
} from './render-encoder.js';
import {
  orientedSource,
  resolveSourceWindow,
  sourceWindowFilter,
} from './source-window.js';
import { fitVisual, indexedSeekArgs } from './video-filter.js';
import { createPictureSampler } from './picture-seek.js';
import {
  stageTransformLayer,
  transformedMediaReadback,
} from './transform-layer.js';
import { providerSurface, type GraphicLayer } from './graphics.js';
import {
  inspectPicturePackets,
  verifyMuxedPictureTiming,
} from './revision-media.js';
import type { describeEncodedPicture } from './revision-media.js';
import type { TransformLayerOptions } from './transform-layer.js';
import { rasterizeTextLayer } from './text.js';
import {
  cachePicture,
  encodedPictureKey,
  planPictureRanges,
  pictureRangeBudget,
  saveEncodedPicture,
} from './picture-cache.js';
import type { PictureCache, PictureRange } from './picture-cache.js';
import { nativeKernels } from './native-kernels.js';
import { prepareMusicComparison } from './music-comparison.js';
import type { MusicLoudnessReport } from './music-comparison.js';

import {
  boundPictureInputs,
  indexPictureInputs,
  maxPictureInputs,
} from './bounded-picture.js';

interface VisualTimelineProperties {
  assetId?: string;
  trackId?: string;
  sourceWindow?: import('@opencut/shared').SourceWindow;
  crop?: NonNullable<import('@opencut/shared').VisualTransform['crop']>;
  grade?: import('@opencut/shared').ColorGrade;
  clipId: string;
  timelineStartFrame: number;
  sourceStartFrame: number;
  frameCount: number;
  retiming?: RenderTimeMapping & {
    sourceOriginNs: number;
    localSourceOriginNs?: number;
  };
  x?: number;
  y?: number;
  scale?: number;
  opacity?: number;
  rotation?: number;
  animation?: VisualAnimation;
  fit?: 'contain' | 'cover' | 'stretch';
}
export type VisualTimelineClip = VisualTimelineProperties &
  (
    | {
        path: string;
        freezeFrame?: Rational;
        graphic?: GraphicLayer;
        text?: never;
        subtitle?: never;
        subtitleCueId?: never;
      }
    | {
        text: TextLayer;
        path?: never;
        graphic?: never;
        subtitle?: true;
        subtitleCueId?: string;
      }
  );

type TransitionLayer = Extract<VisualTimelineClip, { path: string }> & {
  ramp: TransitionRamp;
};
export interface VisualTransition {
  afterClipId: string;
  layers: TransitionLayer[];
}

/** Composition surfaces are full-range RGB. Convert once before caching or delivery. */
const deliveryColorFilter =
  `format=yuv420p,setparams=range=${pictureColor.colorRange}:colorspace=${pictureColor.colorSpace}:` +
  `color_primaries=${pictureColor.colorPrimaries}:color_trc=${pictureColor.colorTransfer}:chroma_location=${pictureColor.chromaLocation}`;
const deliveryColorArgs = [
  '-color_range',
  pictureColor.colorRange,
  '-colorspace',
  pictureColor.colorSpace,
  '-color_primaries',
  pictureColor.colorPrimaries,
  '-color_trc',
  pictureColor.colorTransfer,
  '-chroma_sample_location',
  pictureColor.chromaLocation,
];
export interface RenderControls {
  /** Trim the finished composition on the project grid; end is exclusive. */
  range?: { startFrame: number; endFrame: number } | undefined;
  /** Preview-only downscale of the finished canvas, never individual layers. */
  maxDimension?: number | undefined;
  codec?: RenderCodec | undefined;
  encoder?: RenderEncoder | undefined;
  /** Resample the finished composition; source selection stays on the project grid. */
  outputFrameRate?: { numerator: number; denominator: number } | undefined;
  quality?: RenderQuality | undefined;
  resolution?: RenderResolution | undefined;
  outputSize?: { width: number; height: number } | undefined;
  videoBitrateKbps?: number | undefined;
  keyframeInterval?: number | undefined;
  pictureWorkers?: number | undefined;
  audioBitrateKbps?: number | undefined;
  audioSampleRate?: 44100 | 48000 | undefined;
  audioChannels?: 1 | 2 | undefined;
  audioComparison?: 'before' | 'after' | undefined;
  overwrite?: boolean | undefined;
  signal?: AbortSignal | undefined;
  onProgress?: (progress: RenderProgress) => void;
}

export interface VideoTimelineOptions extends RenderControls {
  /** Preflight-verified picture on the exact output time grid. */
  pictureFrom?:
    | {
        path: string;
        identity: string;
        packetHash: string;
        timingHash: string;
      }
    | undefined;
  /** Baseline whose whole audio stream has been verified against the timeline. */
  audioFrom?: { path: string; identity: string } | undefined;
  /** Optionally coordinate delivery artifacts before committing the verified MP4. */
  publishOutput?:
    | ((
        result: VideoTimelineResult,
        publish: () => Promise<void>,
      ) => Promise<void>)
    | undefined;
  /** Serialize build provenance in a custom MP4 format tag. */
  buildMetadata?: string;
  /** Share an encoder check between planning and execution of the same render. */
  encoderProbe?: RenderEncoderProbe | undefined;
  pictureCache?: PictureCache | undefined;
  /** Pinned 48 kHz stereo float mix, starting at project frame zero. */
  previewPcm?: string | undefined;
  /** Session-owned, already verified preview sections in presentation order. */
  previewPictures?: readonly { path: string; frames: number }[] | undefined;
  previewAtSize?: boolean | undefined;
  /** Reduce playback frames while keeping the exact project range duration. */
  previewFrameRateLimit?: RenderControls['outputFrameRate'];
  /** Check a source's time grid before seeking past its lead-in for playback. */
  indexedPictureSeek?: boolean | undefined;
  reusePreviewPicture?: boolean | undefined;
  pictureVersion?: string | undefined;
  /** Parent for private scratch on the destination filesystem. */
  scratchDirectory?: string;
  /** Record a verified file before publication so a caller can reconcile a crash. */
  onVerifiedOutput?: (
    staged: string,
    encodedPicture?: ReturnType<typeof describeEncodedPicture>,
    inspectPicture?: () => Promise<ReturnType<typeof describeEncodedPicture>>,
  ) => Promise<void>;
  /** Metadata already probed for this render invocation, indexed by resolved source path. */
  sourceMetadata?: ReadonlyMap<string, MediaMetadata>;
  /** Identity associated with the compiled metadata, when the host supplies it. */
  boundSourceIdentity?: (sourcePath: string) => string | undefined;
  /** Stage inputs on first decode. For a ranged preview, omit visual layers outside that range. */
  snapshotSource?: (sourcePath: string, stage?: string) => Promise<string>;
  /** Allow a desktop host to do text shaping off its main thread. */
  rasterizeText?: typeof rasterizeTextLayer;
  renderGraphic?: (
    clip: Extract<VisualTimelineClip, { path: string }> & {
      graphic: GraphicLayer;
    },
    frame: number,
    signal?: AbortSignal,
    onCacheHit?: () => void,
  ) => Promise<Buffer>;
  width: number;
  height: number;
  frameRate: { numerator: number; denominator: number };
  frameCount: number;
  backgroundColor?: string;
  visualClips?: VisualTimelineClip[];
  visualGroups?: readonly VisualGroup[];
  visualTransitions?: VisualTransition[];
  /** Legacy sequential plan; supply either segments or visualClips. */
  segments?: Array<
    | { kind: 'gap'; frameCount: number }
    | {
        kind: 'clip';
        clipId: string;
        path: string;
        sourceStartFrame: number;
        frameCount: number;
      }
  >;
  audioClips?: AudioRenderClip[];
  professionalMix?: ProfessionalMix;
  musicComparison?: {
    candidates: string[];
    selected: string;
    matchLoudness: boolean;
  };
  audioMixCache?: AudioMixCache;
  output: string;
}

export interface VideoTimelineResult {
  codec: RenderCodec;
  encoder: RenderEncoderReport;
  quality: RenderQuality;
  resolution: RenderResolution;
  path: string;
  width: number;
  height: number;
  frameRate: { numerator: number; denominator: number };
  frameCount: number;
  durationSeconds: number;
  metadata: MediaMetadata;
  warnings?: string[];
  pictureRanges?: PictureRange[];
  audioReuse?: Awaited<ReturnType<typeof compareAudioPackets>>;
  pictureFrameRate?: VideoTimelineOptions['frameRate'];
  pictureStartFrame?: number;
  pictureVersion?: { id: string; status: 'saved' | 'reused' };
  pictureReuse?: {
    baseline: string;
    packetHash: string;
    pictureFramesRendered: 0;
  };
  audioMix?: AudioMixReport;
  musicLoudness?: MusicLoudnessReport;
  audioChannelRouting?: {
    centeredTracks: string[];
    comparison: 'before' | 'after';
    outputChannels: 1 | 2;
  };
}

type Rational = RenderTimeMapping['sourceIn'];

function validRational(time: Rational | undefined): time is Rational {
  return (
    !!time &&
    Number.isSafeInteger(time.numerator) &&
    time.numerator >= 0 &&
    Number.isSafeInteger(time.denominator) &&
    time.denominator > 0
  );
}

function seconds(time: Rational): number {
  return time.numerator / time.denominator;
}

interface StagedInput {
  filename: string;
  argumentIndex: number;
  write: (destination: string) => Promise<void>;
}

type HeldFrame = { path: string; width: number; height: number };

export function validateSubtitleBurnIn(
  clips: readonly Pick<
    VisualTimelineClip,
    'subtitle' | 'subtitleCueId' | 'clipId'
  >[],
) {
  const ids = new Set<string>();
  for (const clip of clips) {
    if (clip.subtitle) ids.add(clip.subtitleCueId ?? clip.clipId);
    if (ids.size > maxRenderedSubtitleCues)
      throw new MediaError(
        `Burn-in supports up to ${maxRenderedSubtitleCues} visible subtitle cues per render. Shorten the render range or export a sidecar.`,
      );
  }
}

function checkExternalSource(
  { path, identity }: { path: string; identity: string },
  stage: 'audio reuse' | 'picture reuse',
) {
  assertSourceIdentity(path, identity, stage);
}

async function pinReusedSource(
  source: { path: string; identity: string },
  snapshot: string,
  stage: 'audio reuse' | 'picture reuse',
  signal: AbortSignal | undefined,
) {
  checkExternalSource(source, stage);
  try {
    await accountRenderFile(source.path);
  } catch (error) {
    checkExternalSource(source, stage);
    throw error;
  }
  await copyVerifiedSource(
    source.path,
    source.identity,
    snapshot,
    signal,
    stage,
  );
}

async function protectSourceFiles(
  options: VideoTimelineOptions,
  destination: Stats | undefined,
  ...externalSources: (string | undefined)[]
) {
  if (!options.overwrite || !destination) return;
  const paths = new Set<string>();
  for (const path of externalSources) if (path) paths.add(path);
  for (const clip of options.visualClips ?? options.segments ?? [])
    if ('path' in clip && clip.path) paths.add(clip.path);
  for (const transition of options.visualTransitions ?? [])
    for (const layer of transition.layers) paths.add(layer.path);
  for (const clip of options.audioClips ?? []) {
    paths.add(clip.path);
    if (clip.stemRoute) {
      paths.add(clip.stemRoute.manifest);
      for (const input of clip.stemRoute.inputs) paths.add(input.path);
    }
  }
  for (const path of paths) {
    checkRenderSignal(options.signal);
    const source = await ifPresent(stat(path));
    if (source?.dev === destination.dev && source.ino === destination.ino)
      throw new MediaError(
        `Render output must not replace source media '${path}'.`,
      );
  }
}

export interface TimelinePlan {
  color: {
    working: 'sdr-rgb';
    delivery: typeof pictureColor;
    sources: ReturnType<typeof inspectPictureColor>[];
  };
  ranges: {
    startFrame: number;
    endFrame: number;
    key?: string;
    pending?: string[];
    dependencies?: import('./picture-cache.js').RangeDependencies;
  }[];
  savedKey: string | undefined;
  textRasterKeys: ReadonlyMap<string, string>;
  requiresFfv1: boolean;
  encoder: RenderEncoderReport;
  outputWidth: number;
  outputHeight: number;
  outputFrameCount: number;
  outputFrameRate: VideoTimelineOptions['frameRate'];
  durationSeconds: number;
  warnings: string[];
  pictureRangeLimit: number;
  pictureWorkers: number;
}

interface TimelineInspection {
  cache?: Pick<PictureCache, 'backend' | 'sourceIdentity'> | undefined;
  pendingSources: ReadonlyMap<string, string>;
  unboundedIdentity?: boolean;
  skipEncoderProbe?: boolean | undefined;
}

interface TimelinePreparation {
  samplePicture?: ReturnType<typeof createPictureSampler>;
  inspect?: TimelineInspection;
  onCompositionRange?:
    ((range: NonNullable<RenderProgress['range']>) => void) | undefined;
}

function deliveryGeometry(options: VideoTimelineOptions, singleFrame = false) {
  try {
    return nativeKernels().planDeliveryGeometry({
      canvas: options,
      resolution: options.resolution ?? 'project',
      codec: options.codec ?? 'h264',
      singleFrame,
      outputSize: options.outputSize,
      maxDimension: options.maxDimension,
      range: options.range,
      outputFrameRate: options.outputFrameRate,
      previewFrameRateLimit: options.previewFrameRateLimit,
      keyframeInterval: options.keyframeInterval,
      videoBitrateKbps: options.videoBitrateKbps,
      audioBitrateKbps: options.audioBitrateKbps ?? 192,
      audioSampleRate: options.audioSampleRate ?? 48000,
      audioChannels: options.audioChannels ?? 2,
    });
  } catch (cause) {
    throw new MediaError(errorMessage(cause), { cause });
  }
}

/** Prepare filters and stage unique held frames when executing a render. */
async function prepareTimeline(
  options: VideoTimelineOptions,
  mode: 'mp4' | 'png' | 'picture' = 'mp4',
  scratch?: RenderScratch,
  {
    samplePicture: sharedSampler,
    inspect,
    onCompositionRange,
  }: TimelinePreparation = {},
) {
  const png = mode === 'png';
  checkRenderSignal(options.signal);
  validateRenderOptions(options);
  const codec = options.codec ?? 'h264';
  const quality = options.quality ?? 'quality';
  const resolution = options.resolution ?? 'project';
  if (
    !renderCodecs.includes(codec) ||
    !renderQualities.includes(quality) ||
    !renderResolutions.includes(resolution)
  )
    throw new MediaError('Unknown render codec, quality or resolution preset.');
  const {
    width: projectWidth,
    height: projectHeight,
    frameRate,
    frameCount,
  } = options;
  const {
    outputSize,
    videoBitrateKbps,
    keyframeInterval,
    reusePreviewPicture,
  } = options;
  const geometry = deliveryGeometry(options, png);
  const {
    outputWidth,
    outputHeight,
    startFrame,
    endFrame,
    outputFrameCount,
    outputFrameRate: outputRate,
    durationSeconds,
  } = geometry;
  const { rangeFrameCount, resamplePlayback, playbackStride, resample } =
    playbackTiming(geometry, options.previewFrameRateLimit);
  const {
    width,
    height,
    previewScale,
    authoredVisuals,
    authoredTransitions,
    visualClips,
    transitions,
  } = previewLayers(options, outputWidth, outputHeight);
  const { numerator, denominator } = frameRate;
  const rate = `${numerator}/${denominator}`;
  const path = resolve(options.output);
  if (extname(path).toLowerCase() !== (png ? '.png' : '.mp4'))
    throw new MediaError(
      `Render output must have a ${png ? '.png' : '.mp4'} extension.`,
    );
  const existing = await ifPresent(lstat(path));
  if (existing && (!options.overwrite || !existing.isFile()))
    throw new MediaError(
      `Refusing to overwrite existing output '${path}'. Use --overwrite for a regular file.`,
    );
  await protectSourceFiles(options, existing, options.audioFrom?.path);
  if (options.audioFrom) checkExternalSource(options.audioFrom, 'audio reuse');
  try {
    if (!(await stat(dirname(path))).isDirectory())
      throw new Error('Not a directory');
    await access(
      dirname(path),
      inspect ? constants.X_OK : constants.W_OK | constants.X_OK,
    );
  } catch (cause) {
    throw new MediaError(
      inspect
        ? 'Cannot inspect render output; use an existing directory.'
        : 'Cannot create render output; use an existing writable directory.',
      {
        cause,
      },
    );
  }
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-n',
    '-xerror',
    '-nostats',
    '-stats_period',
    '0.25',
    '-progress',
    'pipe:1',
  ];
  const warnings: string[] = [];
  if (outputSize && (outputWidth > width || outputHeight > height))
    warnings.push(
      `Delivery scales the ${width}×${height} composed picture to ${outputWidth}×${outputHeight} with FFmpeg. AI super-resolution only applies to sources with an explicit recipe.`,
    );
  const stagedInputs: StagedInput[] = [];
  const selectEncoder =
    options.encoderProbe?.select.bind(options.encoderProbe) ??
    selectRenderEncoder;
  const encoder =
    mode === 'mp4'
      ? await selectEncoder(
          options.encoder,
          {
            codec,
            quality,
            width: outputWidth,
            height: outputHeight,
            rate: outputRate,
            bitrate: videoBitrateKbps,
            keyframeInterval,
          },
          options.signal,
          inspect?.skipEncoderProbe,
        )
      : undefined;
  const sections =
    mode === 'mp4' &&
    options.indexedPictureSeek &&
    options.previewPictures?.length
      ? options.previewPictures
      : undefined;
  const external = mode === 'mp4' && options.pictureFrom;
  const copyVideo = external || sections;
  const encoders = new Set(
    encoder
      ? [
          ...(copyVideo ? [] : [encoder.name]),
          ...(options.audioFrom ? [] : ['aac']),
        ]
      : [],
  );
  const prepared = {
    args,
    path,
    quality,
    resolution,
    codec,
    encoder,
    outputWidth,
    outputHeight,
    frameRate: outputRate,
    frameCount: outputFrameCount,
    durationSeconds,
    warnings,
    stagedInputs,
    encoders,
    timelinePlan: undefined as TimelinePlan | undefined,
    pictureRanges: undefined as PictureRange[] | undefined,
    sourcePicture: undefined as
      | (NonNullable<VideoTimelineResult['pictureVersion']> & { path: string })
      | undefined,
    externalPicture: undefined as { path: string; input: number } | undefined,
    externalAudioPath: undefined as string | undefined,
    savePicture: undefined as
      { key: string; cache: NonNullable<PictureCache['encoded']> } | undefined,
    audioMix: undefined as AudioMixReport | undefined,
    musicLoudness: undefined as MusicLoudnessReport | undefined,
  };
  const filters: string[] = [];
  const sources = new Map(options.sourceMetadata);
  const reportedSources = new Set<string>();
  const inputPathFor = (path: string) => options.snapshotSource?.(path) ?? path;
  const inputs = new Map<string, number>();
  const readSource = async (clip: { path: string; clipId: string }) => {
    checkRenderSignal(options.signal);
    let source = sources.get(clip.path);
    if (!source) {
      try {
        source = await probeMedia(clip.path, options.signal);
      } catch (cause) {
        checkRenderSignal(options.signal);
        throw new MediaError(
          `Clip '${clip.clipId}' cannot read/probe media '${clip.path}'. Restore a readable source file. ${errorMessage(cause)}`,
          { cause },
        );
      }
      sources.set(clip.path, source);
    }
    if (source.diagnostic && !reportedSources.has(clip.path)) {
      warnings.push(`Media probe for '${clip.path}': ${source.diagnostic}.`);
      reportedSources.add(clip.path);
    }
    return source;
  };
  const { byOwner, windows } = indexRenderTransitions(
    transitions,
    visualClips,
    frameCount,
    frameRate,
  );
  let input = 0;
  const inputStart = args.length;
  const registerInput = (filename: string, write: StagedInput['write']) => {
    const argumentIndex = args.push('-threads', '1', '-i', filename) - 1;
    stagedInputs.push({ filename, argumentIndex, write });
    return input++;
  };
  const overlapsRange = (clip: VisualTimelineClip) =>
    clip.timelineStartFrame < endFrame &&
    clip.timelineStartFrame + clip.frameCount > startFrame;
  const visibleClips = visualClips.filter(
    (clip) => !clip.subtitle || overlapsRange(clip),
  );
  validateSubtitleBurnIn(visibleClips);
  const pictureSources = new Map<string, string>();
  if (!copyVideo) {
    for (const clip of [
      ...visibleClips,
      ...transitions.flatMap(({ layers }) => layers),
    ]) {
      if (!overlapsRange(clip)) continue;
      if (clip.graphic) {
        for (const { path } of Object.values(clip.graphic.mediaFrames ?? {}))
          pictureSources.set(path, clip.clipId);
      } else if (clip.path) pictureSources.set(clip.path, clip.clipId);
    }
  }
  const sourceColors: TimelinePlan['color']['sources'] = [];
  for (const [path, clipId] of pictureSources) {
    const { video, imageIcc } = await readSource({ path, clipId });
    if (!video) continue;
    const color = inspectPictureColor(path, video, imageIcc);
    sourceColors.push(color);
    if (color.diagnostic) warnings.push(color.diagnostic);
    if (color.issue) {
      const diagnostic = pictureColorDiagnostic(color);
      if (!inspect) throw new MediaError(diagnostic);
      warnings.push(diagnostic);
    }
  }
  const bounded = boundPictureInputs(visibleClips, transitions, {
    startFrame,
    endFrame,
  });
  let scratchBytes = 0;
  let segmentId = 0;
  const pictureScratch = mode === 'mp4' && !copyVideo ? scratch : undefined;
  const temporaryPictureCache: PictureCache | undefined =
    pictureScratch && bounded.length > 1 && !options.pictureCache
      ? {
          backend: 'ffv1-bounded',
          sourceIdentity() {
            throw new MediaError(
              'Temporary picture ranges do not need source hashing.',
            );
          },
          async materialize(_key, encode) {
            const directory = await pictureScratch.open();
            const path = join(directory, `picture-${segmentId++}.mkv`);
            await encode(path);
            scratchBytes += (await stat(path)).size;
            await accountRenderFile(path);
            if (scratchBytes > 8 * 1024 * 1024 * 1024)
              throw new MediaError(
                'Temporary picture ranges exceeded 8 GiB. Render a shorter range.',
              );
            return { path, reused: false };
          },
        }
      : undefined;
  const pictureCache = pictureScratch
    ? (options.pictureCache ?? temporaryPictureCache)
    : undefined;
  const rangeBudget = mode === 'mp4' ? pictureRangeBudget(options) : undefined;
  if (
    mode === 'mp4' &&
    options.pictureWorkers !== undefined &&
    ((!options.pictureCache && !inspect?.cache) ||
      !Number.isSafeInteger(options.pictureWorkers) ||
      options.pictureWorkers < 1 ||
      options.pictureWorkers > 4)
  )
    throw new MediaError(
      'Use a picture cache and request 1–4 picture workers.',
    );
  // Lossless range sizes are unknown until encoding. Only one range can
  // borrow the remaining scratch allowance until its writes are charged.
  const pictureWorkers = hasRenderWriteLimit()
    ? 1
    : Math.min(options.pictureWorkers ?? 1, rangeBudget?.workers ?? 1);
  const pictureVersion = mode === 'mp4' ? options.pictureVersion : undefined;
  const encodedCache = options.pictureCache?.encoded;
  if (external && pictureVersion)
    throw new MediaError('Choose one picture source for a render.');
  if (
    pictureVersion !== undefined &&
    (!(encodedCache || inspect?.cache) ||
      (pictureVersion !== 'save' &&
        !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(pictureVersion)))
  )
    throw new MediaError(
      'Use a picture cache and select `save` or a saved picture version ID.',
    );
  if (options.pictureCache) encoders.add('ffv1');
  const clock = { start: startFrame, end: endFrame, numerator, denominator };
  const compositor = openPictureCompositor(filters, width, height, clock);
  if (!pictureCache && !copyVideo)
    compositor.background(
      opaqueCanvasColor(options.backgroundColor ?? '#000000'),
    );
  const heldFrames = new Map<string, HeldFrame>();
  const { parallelism, nativeBudgetBytes } = renderNativeResources();
  const pictureThreads =
    nativeBudgetBytes >= 1024 ** 3 ? Math.min(4, parallelism) : 1;
  let parallelDecode = true;
  const samplePicture =
    sharedSampler ??
    createPictureSampler(
      options.indexedPictureSeek
        ? 'verify'
        : mode === 'mp4' && scratch && options.indexedPictureSeek === undefined
          ? 'late-cuts'
          : 'sequential',
      options.signal,
    );
  const transformsLayer = (clip: VisualTimelineClip) =>
    !!(clip.grade || clip.crop) ||
    usesLayerTransform(clip.rotation, !!clip.animation);
  const heldLayerPng = (clip: VisualTimelineClip) => {
    if (!useRustPicture() || clip.animation) return false;
    if (clip.text || clip.freezeFrame) return true;
    if (clip.graphic) return clip.graphic.durationFrames === undefined;
    const source = sources.get(clip.path);
    return source !== undefined && isStillImage(source);
  };
  const rasterize = (
    clip: VisualTimelineClip & { text: TextLayer },
    transformed = transformsLayer(clip),
  ) =>
    (options.rasterizeText ?? rasterizeTextLayer)(
      width,
      height,
      clip.text,
      clip,
      options.signal,
      transformed,
    );
  const planCachedPicture = (
    cache: Pick<PictureCache, 'backend' | 'sourceIdentity'>,
    textRasterKeys?: Map<string, string>,
    bounded = true,
  ) =>
    planPictureRanges({
      options,
      cache,
      visualClips: reusePreviewPicture ? visualClips : visibleClips,
      byOwner,
      startFrame: reusePreviewPicture ? 0 : startFrame,
      endFrame: reusePreviewPicture ? frameCount : endFrame,
      outputWidth: reusePreviewPicture ? projectWidth : outputWidth,
      outputHeight: reusePreviewPicture ? projectHeight : outputHeight,
      maxFrames: bounded ? rangeBudget?.maxFrames : undefined,
      warnings,
      ...(textRasterKeys && { textRasterKeys }),
      rasterize,
      ...(inspect && {
        pendingSources: inspect.pendingSources,
        explain: !!textRasterKeys && !inspect.unboundedIdentity,
      }),
    });
  const pictureVersionKey = (
    planned: Awaited<ReturnType<typeof planPictureRanges>>,
  ) =>
    encodedPictureKey(planned, [
      codec,
      encoder!.name,
      encoder!.settings,
      outputRate,
      options.outputFrameRate !== undefined,
      outputFrameCount,
    ]);
  if (inspect) {
    const { cache, unboundedIdentity } = inspect;
    const textRasterKeys = new Map<string, string>();
    const cached = cache
      ? await planCachedPicture(cache, textRasterKeys, !unboundedIdentity)
      : undefined;
    const ranges =
      cached ?? (bounded.length > 1 ? bounded : [{ startFrame, endFrame }]);
    let savedKey: string | undefined;
    if (cache && cached && !cached.some((range) => range.pending)) {
      const identityRanges =
        pictureVersion && !unboundedIdentity
          ? await planCachedPicture(cache, undefined, false)
          : cached;
      savedKey = pictureVersionKey(identityRanges);
    }
    // A configured cache needs FFV1 only for misses, which core resolves.
    // Uncached renders use it for staging layer transforms and bounded stacks.
    let requiresFfv1 = false;
    if (!cached) {
      requiresFfv1 =
        bounded.length > 0 ||
        transitions.some(({ layers }) => overlapsRange(layers[0]!));
      for (const clip of visibleClips) {
        if (requiresFfv1) break;
        if (!overlapsRange(clip)) continue;
        if (heldLayerPng(clip)) continue;
        requiresFfv1 =
          !!clip.graphic ||
          (transformsLayer(clip) &&
            (!clip.text || !!(await rasterize(clip)).png));
      }
    }
    prepared.timelinePlan = {
      color: {
        working: 'sdr-rgb',
        delivery: { ...pictureColor },
        sources: sourceColors,
      },
      ranges,
      savedKey,
      textRasterKeys,
      requiresFfv1,
      encoder: encoder!,
      outputWidth,
      outputHeight,
      outputFrameCount,
      outputFrameRate: outputRate,
      durationSeconds,
      warnings,
      pictureRangeLimit: rangeBudget!.maxFrames,
      pictureWorkers,
    };
    return prepared;
  }
  const layerTiming = (start: number, stride: number) =>
    `settb=1/${numerator},setpts=(${stride > 1 ? `N*${stride}` : 'N'}+${start})*${denominator}`;
  const prepareLayer = async (
    clip: VisualTimelineClip,
    label: string,
    scratchName: string,
    ramp?: TransitionRamp,
  ) => {
    const transformed = !!ramp || transformsLayer(clip);
    const first = Math.max(startFrame, clip.timelineStartFrame);
    const last = Math.min(endFrame, clip.timelineStartFrame + clip.frameCount);
    // Direct callers also validate off-range clips. Keep their full source
    // window for preflight, even though the overlay gate excludes them.
    const inRange = first < last;
    const layerStart = inRange ? first : clip.timelineStartFrame;
    const layerFrames = inRange ? last - first : clip.frameCount;
    const transform = (source: TransformLayerOptions['source']) => {
      if (!inRange) return;
      const hold =
        !ramp &&
        !clip.animation &&
        (source.kind === 'text' ||
          (source.kind === 'media' && !source.sampling) ||
          (source.kind === 'graphic' && source.still));
      // Align graphics and animated titles to the preview grid. Blends require every project tick.
      const stride =
        (source.kind === 'graphic' ||
          (options.indexedPictureSeek && source.kind === 'text')) &&
        !hold &&
        !ramp
          ? playbackStride
          : 1;
      const sampleStart =
        startFrame + Math.ceil((first - startFrame) / stride) * stride;
      if (sampleStart >= last) return;
      const captureFrames = hold ? 1 : Math.ceil((last - sampleStart) / stride);
      const nativePicture = useRustPicture();
      const stillPng = hold && nativePicture;
      if (!stillPng) encoders.add('ffv1');
      const readback =
        nativePicture && !ramp && source.kind === 'media' && source.sampling
          ? transformedMediaReadback(
              width,
              height,
              source.aspect,
              clip,
              clip.animation,
            )
          : undefined;
      const layerInput = registerInput(
        `${scratchName}.${stillPng ? 'png' : 'nut'}`,
        async (destination) => {
          let cacheHits = 0;
          let captured = 0;
          const graphicProgress =
            source.kind === 'graphic' && options.onProgress
              ? renderProgress(
                  captureFrames,
                  options.onProgress,
                  {
                    stage: 'graphics',
                    clipId: clip.clipId,
                    detail: source.still
                      ? 'graphic-rasterization'
                      : 'browser-capture',
                  },
                  () => cacheHits,
                )
              : undefined;
          const intermediateProgress =
            graphicProgress &&
            renderProgress(captureFrames, options.onProgress, {
              stage: 'graphics',
              detail: 'intermediate-writing',
              clipId: clip.clipId,
            });
          const input =
            source.kind === 'graphic' && graphicProgress
              ? {
                  ...source,
                  async rasterize(frame: number, signal: AbortSignal) {
                    const raster = await source.rasterize(
                      frame,
                      signal,
                      () => cacheHits++,
                    );
                    graphicProgress?.update(++captured);
                    return raster;
                  },
                }
              : source;
          graphicProgress?.start();
          intermediateProgress?.start();
          await stageTransformLayer(
            {
              width,
              height,
              rate: frameRate,
              startFrame: sampleStart,
              frameCount: captureFrames,
              stride,
              visual: clip,
              ...(clip.grade && { grade: clip.grade }),
              source: input,
              ...(readback && { readback }),
              ...(intermediateProgress && {
                onIntermediateProgress: intermediateProgress.chunk,
              }),
              ...(clip.animation && { animation: clip.animation }),
              ...(ramp && { ramp }),
              signal: options.signal,
            },
            destination,
            stillPng,
          );
          if (stillPng) intermediateProgress?.update(captureFrames);
          else await accountRenderFile(destination);
        },
      );
      filters.push(
        `[${layerInput}:v]format=rgba,${layerTiming(sampleStart, stride)}[${label}]`,
      );
      return { x: readback?.x ?? 0, y: readback?.y ?? 0, hold };
    };
    if (clip.text) {
      checkRenderSignal(options.signal);
      const { x, y, png, warning } = await rasterize(clip, transformed);
      checkRenderSignal(options.signal);
      if (warning) warnings.push(`Clip '${clip.clipId}': ${warning}`);
      if (!png) return;
      // Let the text raster cache own the bytes between preparation and staging.
      const readRaster = async () => {
        const { png } = await rasterize(clip, transformed);
        if (!png)
          throw new MediaError(
            `Clip '${clip.clipId}' lost its text raster during export.`,
          );
        return png;
      };
      if (transformed)
        return transform({ kind: 'text', rasterize: readRaster, x, y });
      const textInput = registerInput(`${label}.png`, async (destination) => {
        const png = await readRaster();
        accountRenderBytes(png.length);
        await writeFile(destination, png, {
          flag: 'wx',
          signal: options.signal,
        });
      });
      // Hold the static image from time zero and gate it to the clip interval.
      filters.push(
        `[${textInput}:v]format=rgba,settb=1/${numerator},setpts=0[${label}]`,
      );
      return { x, y, hold: true };
    }
    const { graphic } = clip;
    if (graphic) {
      const { width, height, durationFrames } = graphic;
      // Preserve authored CSS geometry and React timing. Reduce only the
      // backing surface of ordinary pinned previews at integral pixel sizes.
      const density = Math.min(
        1,
        Math.max(outputWidth / width, outputHeight / height),
      );
      const scaled =
        options.indexedPictureSeek &&
        options.previewAtSize &&
        !graphic.motionBlur &&
        !graphic.sampling &&
        density < 1 &&
        Number.isInteger(width * density) &&
        Number.isInteger(height * density);
      const sourceClip = {
        ...clip,
        graphic: graphic.provider
          ? providerSurface(
              graphic,
              projectWidth,
              projectHeight,
              outputWidth,
              outputHeight,
            )
          : scaled
            ? { ...graphic, previewDensity: density }
            : graphic,
      };
      return transform({
        kind: 'graphic',
        aspect: width / height,
        still: durationFrames === undefined,
        rasterize(frame, signal, onCacheHit) {
          if (!options.renderGraphic)
            throw new MediaError(
              `Clip '${clip.clipId}' requires an OpenCut graphics renderer.`,
            );
          return options.renderGraphic(sourceClip, frame, signal, onCacheHit);
        },
      });
    }
    const source = await readSource(clip);
    const { video } = source;
    const duration = videoSourceDuration(source);
    const freeze = clip.freezeFrame;
    const still = !!freeze || isStillImage(source);
    if (!video || video.isAttachedPicture || (!still && !video.frameRate))
      throw new MediaError(
        `Clip '${clip.clipId}' requires timed video or a still image on the video track.`,
      );
    if (ramp && !still && !clip.retiming)
      throw new MediaError(
        `Transition clip '${clip.clipId}' requires timed source mapping for video. Re-import the source if a photo has been replaced with a video.`,
      );
    let held: HeldFrame | undefined;
    if (freeze) {
      if (
        isStillImage(source) ||
        !video.frameRate ||
        !validRational(freeze) ||
        (duration !== null && seconds(freeze) >= duration)
      )
        throw new MediaError(
          `Clip '${clip.clipId}' requires a freeze time inside a timed video.`,
        );
      if (first >= last) return;
      const frozenSource = await inputPathFor(source.path);
      const inputStart = source.startTimeSeconds ?? 0;
      const timestamp =
        seconds(freeze) + ((video.startTimeSeconds ?? inputStart) - inputStart);
      const key = JSON.stringify([
        await realpath(frozenSource),
        video.index,
        timestamp,
        !!clip.sourceWindow,
      ]);
      held = heldFrames.get(key);
      if (!held) {
        const bytes = await decodeStillFrame(
          { ...source, path: frozenSource },
          timestamp,
          true,
          options.signal,
          !!clip.sourceWindow,
        );
        // Preflight checks decoding and geometry without creating files.
        const path = scratch
          ? join(await scratch.open(), `freeze-${heldFrames.size}.png`)
          : `freeze-${heldFrames.size}.png`;
        if (scratch) {
          accountRenderBytes(bytes.length);
          await writeFile(path, bytes, { flag: 'wx', signal: options.signal });
        }
        held = {
          path,
          width: bytes.readUInt32BE(16),
          height: bytes.readUInt32BE(20),
        };
        heldFrames.set(key, held);
      }
    }
    const oriented = orientedSource(video);
    const physical = held
      ? { ...held, sar: clip.sourceWindow ? oriented.sar : 1 }
      : {
          width: oriented.width || width,
          height: oriented.height || height,
          sar: oriented.sar,
        };
    const region = resolveSourceWindow(
      physical,
      clip.clipId,
      clip.sourceWindow,
    );
    const displayWidth = region.width * physical.sar;
    const displayHeight = region.height;
    const stream = held ? 0 : video.index;
    // Follow the same RGB conversion as the existing media pipeline.
    const matrix = held
      ? pictureInputMatrix({
          colorSpace: null,
          width: physical.width,
          height: physical.height,
          codec: 'png',
        })
      : pictureInputMatrix(video);
    const sourceEnd = clip.sourceStartFrame + clip.frameCount;
    const sourceOutSeconds = clip.retiming
      ? seconds(clip.retiming.sourceOut)
      : (sourceEnd * denominator) / numerator;
    if (
      !still &&
      (duration === null ||
        duration <= 0 ||
        sourceOutSeconds > duration + 0.000001)
    )
      throw new MediaError(
        `Clip '${clip.clipId}' source out exceeds the current video duration or its duration is unknown. Re-import the media and trim to a known video range.`,
      );
    const { retiming } = clip;
    const inputPath = held?.path ?? (await inputPathFor(source.path));
    const sampling = await samplePicture(
      inputPath,
      stream,
      {
        clock,
        timelineStart: clip.timelineStartFrame,
        layerStart,
        layerFrames,
        sourceStart: clip.sourceStartFrame,
        still,
        canSeek:
          inRange &&
          source.startTimeSeconds === 0 &&
          video.startTimeSeconds === 0 &&
          /\.(mp4|mov)$/i.test(source.path),
        ...(retiming && { retiming: pictureRetiming(retiming) }),
      },
      png || transformed,
    );
    if (transformed) {
      const visibleRegion = ramp
        ? undefined
        : visiblePictureRegion(video, clip, width, height);
      return transform({
        kind: 'media',
        path: inputPath,
        stream,
        width: visibleRegion?.width ?? region.width,
        height: visibleRegion?.height ?? region.height,
        aspect: displayWidth / displayHeight,
        matrix,
        ...(clip.sourceWindow && { window: clip.sourceWindow }),
        ...(visibleRegion && { visibleRegion }),
        ...(!still && { sampling }),
      });
    }
    const geometry = visualGeometry(
      width,
      height,
      displayWidth,
      displayHeight,
      clip,
    );
    if (sampling.seek && !args.includes('-copyts')) args.push('-copyts');
    // Bound additional decoded surfaces across multi-input timelines.
    const largeDecode =
      parallelDecode &&
      inRange &&
      !still &&
      (video.width ?? 0) * (video.height ?? 0) >= 1280 * 720;
    if (largeDecode) parallelDecode = false;
    args.push(
      '-threads',
      largeDecode ? String(pictureThreads) : '1',
      ...(sampling.seek ? indexedSeekArgs(sampling.seek.seconds) : []),
      '-i',
      inputPath,
    );
    // Audio trims are measured from the original stream start.
    if (!held && !sampling.seek) inputs.set(clip.clipId, input);
    // The output samples exact project ticks at an integer stride. For a
    // layer covering the whole window, skip frames before scaling the source.
    const stride =
      !still && first === startFrame && last === endFrame ? playbackStride : 1;
    filters.push(
      `[${input++}:${stream}]${sampling.filter},` +
        (stride > 1 ? `select='not(mod(n,${stride}))',` : '') +
        (clip.sourceWindow
          ? sourceWindowFilter(clip.sourceWindow, matrix) + ','
          : '') +
        `${fitVisual(geometry, matrix)},format=rgba,` +
        ((clip.opacity ?? 1) === 1 ? '' : `lut=a=val*${clip.opacity},`) +
        `${layerTiming(layerStart, stride)}[${label}]`,
    );
    // A fitted still has identical pixels throughout its gated interval.
    return {
      x: geometry.x,
      y: geometry.y,
      hold: still,
    };
  };

  const groups = new Map(
    options.visualGroups?.flatMap((group, id) => {
      const style =
        previewScale === 1
          ? group
          : {
              ...group,
              ...nativeKernels().scalePreviewGroup(
                group,
                projectWidth,
                projectHeight,
                width,
                height,
              ),
            };
      return group.tracks.map((track) => [track, { style, id }] as const);
    }),
  );
  let groupId: number | undefined;
  // Save the fully composited backdrop before bringing in another batch of
  // sources. RGB FFV1 preserves the canvas through subsequent blends and mattes.
  function stageBackdrop() {
    encoders.add('ffv1');
    const pass = {
      args: [
        ...args.slice(0, inputStart),
        ...args.splice(inputStart),
        '-filter_complex_threads',
        '1',
        '-filter_complex',
        [
          ...filters.splice(0),
          `[${compositor.canvas}]format=bgr0[backdrop]`,
        ].join(';'),
        '-map',
        '[backdrop]',
        '-an',
        '-c:v',
        'ffv1',
        '-threads',
        '2',
        '-fps_mode',
        'passthrough',
        '-enc_time_base:v',
        `1/${numerator}`,
        '-f',
        'nut',
      ],
      stagedInputs: stagedInputs.splice(0),
    };
    inputs.clear();
    input = 0;
    const backdrop = registerInput('backdrop.nut', async (destination) => {
      return withRenderScratch(options, '.opencut-stack-', async (staging) => {
        await staging.stage(pass, options.signal);
        await runPictureCommand([...pass.args, destination], {
          signal: options.signal,
          writesFile: true,
        });
        await accountRenderFile(destination);
      });
    });
    compositor.resumeBackdrop(backdrop);
  }
  const inputsFor = (clip: VisualTimelineClip) =>
    Number(!options.snapshotSource || overlapsRange(clip)) +
    (byOwner.get(clip.clipId) ?? []).reduce((count, { layers }) => {
      const { startFrame: from, endFrame: to } = layers[0]!.ramp;
      return from < endFrame && startFrame < to ? count + layers.length : count;
    }, 0);
  const inlineClips = pictureCache || copyVideo ? [] : visibleClips;
  const groupInputs = new Map<number, number>();
  for (const clip of groups.size ? inlineClips : []) {
    const id = groups.get(clip.trackId ?? '')?.id;
    if (id !== undefined)
      groupInputs.set(id, (groupInputs.get(id) ?? 0) + inputsFor(clip));
  }
  for (const [index, clip] of inlineClips.entries()) {
    const requested = groups.get(clip.trackId ?? '');
    if (groupId !== undefined && groupId !== requested?.id) {
      compositor.finishGroup();
      groupId = undefined;
    }
    if (
      groupId === undefined &&
      input > 1 &&
      input + (requested ? groupInputs.get(requested.id)! : inputsFor(clip)) >
        maxPictureInputs
    ) {
      if (scratch) stageBackdrop();
      else encoders.add('ffv1');
    }
    if (requested) {
      groupId = requested.id;
      compositor.beginGroup(requested.id, requested.style, clip.trackId);
    }
    const label = `layer${index}`;
    // A transition can contribute even when its owner's base clip is off-range.
    const placement =
      !options.snapshotSource || overlapsRange(clip)
        ? await prepareLayer(clip, label, `layer-${index}`)
        : undefined;
    if (placement)
      compositor.overlay(
        label,
        placement,
        clip.timelineStartFrame,
        clip.timelineStartFrame + clip.frameCount,
        windows.get(clip.clipId),
      );
    for (const [j, transition] of (byOwner.get(clip.clipId) ?? []).entries()) {
      const group = `transition${index}_${j}`;
      const [first, second] = transition.layers;
      const { startFrame: start, endFrame: end } = first!.ramp;
      if (start >= endFrame || end <= startFrame) continue;
      if (!second) {
        const placement = await prepareLayer(first!, group, group, first!.ramp);
        if (placement) compositor.overlay(group, placement, start, end);
        continue;
      }
      await prepareLayer(first!, group + 'out', group + '-out', first!.ramp);
      await prepareLayer(second, group + 'in', group + '-in', second.ramp);
      compositor.blendTransition(group, start, end);
    }
    compositor.endLayer(clip.trackId);
  }
  compositor.finishGroup();
  const scale = `scale=${outputWidth}:${outputHeight}`;
  // RGB has no chroma grid. Choose the 4:2:0 sample placement explicitly so
  // FFmpeg cannot inherit different placements as the visible layers change.
  const toDeliveryColor =
    `${scale}:in_range=pc:out_range=${pictureColor.colorRange}:out_color_matrix=${pictureColor.colorSpace}` +
    `:out_chroma_loc=${pictureColor.chromaLocation},setsar=1,${deliveryColorFilter}`;
  let picture = `[${compositor.canvas}]settb=1/${numerator},setpts=N*${denominator}`;
  let pictureFormat = png ? `${scale},setsar=1,format=rgb24` : toDeliveryColor;
  const estimate =
    mode === 'mp4' && options.onProgress
      ? estimates.get(options.onProgress)
      : undefined;
  const costPlan = {
    ...options,
    encoder: encoder?.selected ?? options.encoder,
  };
  if (!pictureCache) estimate?.plan(costPlan, [], 1, geometry);
  let videoMap = '[video]';
  if (sections && scratch) {
    // Ignore AAC padding at each join. Copy the video packets on the project
    // clock and run the audio graph once for the requested range.
    const list = sections
      .map(({ path, frames }) => {
        if (/[\r\n]/.test(path))
          throw new MediaError('Invalid preview section path.');
        return (
          "file '" +
          path.replaceAll("'", "'\\''") +
          "'\nduration " +
          ((frames * denominator) / numerator).toFixed(9) +
          '\n'
        );
      })
      .join('');
    args.push(
      '-copyts',
      '-f',
      'concat',
      '-safe',
      '0',
      '-protocol_whitelist',
      'file',
    );
    const index = registerInput('preview.ffconcat', (destination) =>
      writeFile(destination, list, { flag: 'wx', signal: options.signal }),
    );
    videoMap = index + ':v:0';
    prepared.sourcePicture = {
      id: 'preview',
      path: sections[0]!.path,
      status: 'reused',
    };
  } else if (external && scratch) {
    await protectSourceFiles(options, existing, external.path);
    const snapshot = join(await scratch.open(), 'external-picture.mp4');
    await pinReusedSource(external, snapshot, 'picture reuse', options.signal);
    prepared.externalPicture = { path: snapshot, input: input++ };
    prepared.sourcePicture = {
      id: external.packetHash,
      path: external.path,
      status: 'reused',
    };
    prepared.pictureRanges = [{ startFrame, endFrame, status: 'reused' }];
    args.push('-i', snapshot);
    videoMap = `${prepared.externalPicture.input}:v:0`;
  }
  if (pictureCache) {
    const planned = temporaryPictureCache
      ? bounded.map((range, index) => ({ ...range, key: String(index) }))
      : (await planCachedPicture(pictureCache)).filter(
          (range) => range.startFrame < endFrame && startFrame < range.endFrame,
        );
    estimate?.plan(costPlan, planned, pictureWorkers, geometry);
    if (pictureVersion && encodedCache) {
      // Scheduling changes must not invalidate an existing encoded picture ID.
      const key = pictureVersionKey(
        await planCachedPicture(pictureCache, undefined, false),
      );
      if (pictureVersion === 'save')
        prepared.savePicture = { key, cache: encodedCache };
      else {
        if (!pictureVersion.startsWith(`${key}.`))
          throw new MediaError(
            'Picture or video export settings changed. Rebuild the picture with --picture-version save.',
          );
        const cached = await encodedCache.find(pictureVersion);
        if (!cached)
          throw new MediaError(
            'Saved picture is missing or corrupt. Use the original picture cache or rebuild with --picture-version save.',
          );
        await protectSourceFiles(options, existing, cached);
        prepared.sourcePicture = {
          id: pictureVersion,
          path: cached,
          status: 'reused',
        };
        for (const range of planned)
          estimate?.finish(range.startFrame, 'reused');
        prepared.pictureRanges = planned.map(({ startFrame, endFrame }) => ({
          startFrame,
          endFrame,
          status: 'reused',
        }));
        onCompositionRange?.({
          startFrame,
          endFrame,
          processedFrames: endFrame - startFrame,
        });
        args.push('-i', cached);
        videoMap = `${input++}:v:0`;
      }
    }
    if (!prepared.sourcePicture) {
      // Child ranges use authored geometry. Each child applies its own
      // preview scaling or composes at project size for delivery reuse.
      let selectInputs: ReturnType<typeof indexPictureInputs> | undefined;
      const segmentOptions = { ...options };
      delete segmentOptions.segments;
      if (reusePreviewPicture) {
        delete segmentOptions.maxDimension;
        delete segmentOptions.reusePreviewPicture;
      }
      let rangeSampler: ReturnType<typeof createPictureSampler> | undefined;
      const persisted: PictureRange[] = [];
      const { concat, ranges } = await cachePicture(
        planned,
        pictureCache,
        frameRate,
        options.signal,
        async (startFrame, endFrame, destination, signal) => {
          estimate?.activate(startFrame);
          return withRenderScratch(
            options,
            '.opencut-picture-',
            async (staging) => {
              // Initialize once on the first cache miss, using the workers' shared cancellation signal.
              selectInputs ??= indexPictureInputs(
                authoredVisuals,
                authoredTransitions,
              );
              rangeSampler ??= createPictureSampler('verify', signal);
              const range = { startFrame, endFrame };
              const segment = await prepareTimeline(
                {
                  ...segmentOptions,
                  signal,
                  ...selectInputs(range),
                  range,
                  outputFrameRate: undefined,
                  previewFrameRateLimit: undefined,
                },
                'picture',
                staging,
                { samplePicture: rangeSampler },
              );
              await staging.stage(segment, signal);
              const count = endFrame - startFrame;
              const rangeProgress =
                onCompositionRange &&
                renderProgress(count, ({ processedFrames }) =>
                  onCompositionRange({ startFrame, endFrame, processedFrames }),
                );
              rangeProgress?.start();
              await runPictureCommand([...segment.args, destination], {
                signal,
                ...(rangeProgress && { onStdout: rangeProgress.chunk }),
                writesFile: true,
                stage: `compositing picture range [${startFrame}, ${endFrame})`,
              });
            },
          );
        },
        (range) => {
          estimate?.finish(range.startFrame, range.status);
          if (options.pictureCache) persisted.push(range);
          const { startFrame, endFrame } = range;
          onCompositionRange?.({
            startFrame,
            endFrame,
            processedFrames: endFrame - startFrame,
          });
        },
        pictureWorkers,
      ).catch((error: unknown) => {
        const change = findSourceChange(error);
        if (change && persisted.length)
          change.change.completedPictureRanges = persisted.sort(
            (a, b) => a.startFrame - b.startFrame,
          );
        throw error;
      });
      prepared.pictureRanges = ranges;
      args.push('-f', 'concat', '-safe', '0', '-protocol_whitelist', 'file');
      const pictureInput = registerInput('picture.ffconcat', (destination) =>
        writeFile(destination, concat, {
          flag: 'wx',
          signal: options.signal,
        }),
      );
      // Regenerate timestamps and duration on the exact project grid. Matroska
      // rounds each packet duration to milliseconds, including the last frame.
      const offset = startFrame - planned[0]!.startFrame;
      const trim = reusePreviewPicture
        ? `trim=start_frame=${offset}:end_frame=${offset + rangeFrameCount},`
        : '';
      picture =
        `[${pictureInput}:v]${trim}settb=1/${numerator},setpts=N*${denominator},` +
        `fps=${rate}:round=near:eof_action=pass,setsar=1`;
      pictureFormat =
        (reusePreviewPicture ? `${scale},` : '') + deliveryColorFilter;
    }
  }
  if (!prepared.sourcePicture)
    filters.push(
      `${picture},` +
        (resamplePlayback ? `${resample},` : '') +
        pictureFormat +
        (options.outputFrameRate ? `,${resample}` : '') +
        '[video]',
    );
  if (mode !== 'mp4') {
    args.push(
      '-filter_complex_threads',
      png ? String(pictureThreads) : '1',
      '-filter_complex',
      filters.join(';'),
      '-map',
      '[video]',
    );
    if (png)
      args.push(
        '-an',
        '-frames:v',
        '1',
        '-c:v',
        'png',
        ...(options.previewAtSize ? ['-compression_level', '1'] : []),
        '-threads',
        '1',
        '-f',
        'image2',
      );
    else
      args.push(
        '-map_metadata',
        '-1',
        '-an',
        '-c:v',
        'ffv1',
        '-level',
        '3',
        '-threads',
        '2',
        '-fps_mode',
        'passthrough',
        '-enc_time_base:v',
        `1/${numerator}`,
        ...deliveryColorArgs,
        '-f',
        'matroska',
      );
    return prepared;
  }
  const reusedAudio = scratch && options.audioFrom;
  let audioMap = '[audio]';
  try {
    if (options.indexedPictureSeek && options.previewPcm) {
      // Stereo float PCM has eight bytes per sample pair. Byte seeking
      // avoids rounding fractional frame boundaries to milliseconds.
      const from = audioSampleAtFrame(startFrame, frameRate);
      const count = audioSampleAtFrame(endFrame, frameRate) - from;
      args.push(
        '-f',
        'f32le',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-skip_initial_bytes',
        String(from * 8),
        '-i',
        options.previewPcm,
      );
      filters.push(
        `[${input++}:a]atrim=end_sample=${count},asettb=1/48000,asetpts=N[audio]`,
      );
    } else if (reusedAudio) {
      checkExternalSource(reusedAudio, 'audio reuse');
      const suffix = extname(reusedAudio.path);
      if (
        prepared.externalPicture &&
        external &&
        external.identity === reusedAudio.identity &&
        extname(external.path) === suffix
      ) {
        prepared.externalAudioPath = prepared.externalPicture.path;
        audioMap = `${prepared.externalPicture.input}:a:0`;
      } else {
        const snapshot = join(await scratch.open(), 'external-audio' + suffix);
        await pinReusedSource(
          reusedAudio,
          snapshot,
          'audio reuse',
          options.signal,
        );
        prepared.externalAudioPath = snapshot;
        args.push('-i', snapshot);
        audioMap = `${input++}:a:0`;
      }
    } else {
      const audio = await prepareTimelineAudio(options, geometry, {
        scratch: scratch?.open,
        filters,
        warnings,
        readSource,
        openInput(clip, path) {
          // A picture input with this clip ID still contains the original mix.
          const stagedAudio = clip.effects?.some(
            (effect) =>
              effect.enabled !== false &&
              (effect.type === 'declip' ||
                effect.type === 'pitch' ||
                effect.type === 'denoise'),
          );
          const existing =
            clip.vocalMix || clip.stemRoute || stagedAudio
              ? undefined
              : inputs.get(clip.clipId);
          if (existing !== undefined) return existing;
          args.push('-threads', '1', '-i', path);
          return input++;
        },
      });
      prepared.musicLoudness = audio.musicLoudness;
      if (audio.mastered) {
        prepared.audioMix = audio.mastered.report;
        args.push('-i', audio.mastered.path);
        audioMap = `${input++}:a:0`;
      }
    }
  } catch (error) {
    const change = findSourceChange(error);
    if (change && options.pictureCache && prepared.pictureRanges)
      change.change.completedPictureRanges = prepared.pictureRanges;
    throw error;
  }
  checkRenderSignal(options.signal);
  const metadataInput = options.buildMetadata === undefined ? -1 : input;
  if (options.buildMetadata !== undefined) {
    const escaped = options.buildMetadata.replace(/[\\=;#]/g, '\\$&');
    const bytes = Buffer.from(`;FFMETADATA1\nopencut_build=${escaped}\n`);
    const filename = 'build.ffmetadata';
    args.push('-f', 'ffmetadata', '-i', filename);
    stagedInputs.push({
      filename,
      argumentIndex: args.length - 1,
      async write(destination) {
        accountRenderBytes(bytes.length);
        await writeFile(destination, bytes, {
          flag: 'wx',
          signal: options.signal,
        });
      },
    });
  }
  args.push(
    ...(filters.length
      ? [
          '-filter_complex_threads',
          String(pictureThreads),
          '-filter_complex',
          filters.join(';'),
        ]
      : []),
    '-map',
    videoMap,
    '-map',
    audioMap,
    '-map_metadata',
    String(metadataInput),
    ...(prepared.sourcePicture
      ? ['-c:v', 'copy']
      : [
          ...encoderArguments(encoder!),
          ...(codec === 'hevc' ? ['-tag:v', 'hvc1'] : []),
          '-fps_mode',
          'passthrough',
          '-enc_time_base:v',
          `1/${outputRate.numerator}`,
          ...deliveryColorArgs,
          '-bsf:v',
          // VideoToolbox copies the chroma planes with the default location.
          // Software encoders on older FFmpeg can omit the last packet duration.
          encoder!.selected === 'videotoolbox'
            ? `${codec}_metadata=chroma_sample_loc_type=1`
            : `setts=pts=PTS:dts=DTS:duration=${outputRate.denominator}`,
        ]),
    '-video_track_timescale',
    String(outputRate.numerator),
    ...(prepared.audioMix || reusedAudio
      ? ['-c:a', 'copy']
      : aacEncoderArguments(options)),
    '-movflags',
    metadataInput < 0 ? '+faststart' : '+faststart+use_metadata_tags',
    '-f',
    'mp4',
  );
  return prepared;
}

/** Compute the same range keys and encoder settings without staging any media. */
export async function inspectTimelineRender(
  options: VideoTimelineOptions,
  inspection: TimelineInspection,
): Promise<TimelinePlan> {
  const prepared = await prepareTimeline(options, 'mp4', undefined, {
    inspect: inspection,
  });
  return prepared.timelinePlan!;
}

export async function checkRenderEncoders(
  required: Iterable<string>,
  signal?: AbortSignal,
) {
  const listing = await runMediaTool(
    'ffmpeg',
    ['-hide_banner', '-v', 'error', '-encoders'],
    4 * 1024 * 1024,
    60_000,
    { signal },
  ).catch((cause: unknown) => {
    checkRenderSignal(signal);
    const detail = errorMessage(cause);
    throw new EncoderProbeError(
      `Could not query FFmpeg encoders. ${detail}`,
      {
        status: 'failed',
        stage: 'encoder-list',
        detail,
      },
      cause,
    );
  });
  const encoders = new Set(
    [...listing.toString('utf8').matchAll(/^\s*[VAS][A-Z.]{5}\s+(\S+)/gm)].map(
      (match) => match[1],
    ),
  );
  for (const encoder of required) {
    if (!encoders.has(encoder)) {
      const detail = `Required encoder '${encoder}' is unavailable in this FFmpeg installation.`;
      throw new EncoderProbeError(detail, {
        status: 'unsupported',
        stage: 'encoder-list',
        encoder,
        detail,
      });
    }
  }
}

/** Validate the composition and required encoders without populating the picture cache. */
export async function validateVideoTimeline(options: VideoTimelineOptions) {
  const prepared = await prepareTimeline(options);
  await checkRenderEncoders(prepared.encoders, options.signal);
  return {
    width: prepared.outputWidth,
    height: prepared.outputHeight,
    frameRate: prepared.frameRate,
    frameCount: prepared.frameCount,
    durationSeconds: prepared.durationSeconds,
    codec: prepared.codec,
    encoder: prepared.encoder!,
  };
}

interface RenderScratch {
  open(): Promise<string>;
  stage(
    pass: { args: string[]; stagedInputs: StagedInput[] },
    signal?: AbortSignal,
  ): Promise<void>;
}

async function withRenderScratch<T>(
  { output, scratchDirectory: directory }: VideoTimelineOptions,
  prefix: string,
  run: (scratch: RenderScratch) => Promise<T>,
): Promise<T> {
  let temporary: Promise<string> | undefined;
  const open = () =>
    (temporary ??= directory
      ? mkdtemp(join(directory, prefix))
      : createOutputScratch(dirname(resolve(output)), prefix));
  try {
    return await run({
      open,
      async stage({ args, stagedInputs }, signal) {
        for (const { filename, argumentIndex, write } of stagedInputs) {
          checkRenderSignal(signal);
          const destination = join(await open(), filename);
          try {
            await write(destination);
          } catch (error) {
            checkRenderSignal(signal);
            throw error;
          }
          args[argumentIndex] = destination;
        }
        checkRenderSignal(signal);
      },
    });
  } finally {
    const path = await temporary?.catch(() => undefined);
    if (path) await rm(path, { recursive: true, force: true });
  }
}

/** Execute the shared headless pipeline and publish only a verified, complete file. */
export function renderVideoTimeline(options: VideoTimelineOptions) {
  return withExportProgress(
    options.onProgress,
    (onProgress, signal) =>
      executeVideoTimeline(
        onProgress ? { ...options, onProgress, signal } : options,
      ),
    options.signal,
  );
}

async function executeVideoTimeline(
  options: VideoTimelineOptions,
): Promise<VideoTimelineResult> {
  return withRenderScratch(options, '.opencut-render-', async (scratch) => {
    checkRenderSignal(options.signal);
    const startFrame = options.range?.startFrame ?? 0;
    const prepared = await prepareTimeline(options, 'mp4', scratch, {
      onCompositionRange: options.pictureFrom
        ? undefined
        : renderCompositionProgress(
            startFrame,
            options.range?.endFrame ?? options.frameCount,
            options.onProgress,
          ),
    });
    await scratch.stage(prepared, options.signal);
    const {
      args,
      path,
      quality,
      resolution,
      codec,
      outputWidth,
      outputHeight,
      frameRate,
      frameCount,
      durationSeconds,
      warnings,
    } = prepared;
    const { numerator, denominator } = frameRate;
    const centeredTracks = [
      ...new Set(
        (options.audioClips ?? [])
          .filter(
            ({ channelMode, muted, volume }) =>
              channelMode === 'mono-center' && !muted && volume > 0,
          )
          .map(({ trackId, clipId }) => trackId ?? clipId),
      ),
    ];
    const rendered = join(await scratch.open(), 'render.mp4');
    args.push(rendered);
    const progress = renderProgress(frameCount, options.onProgress, {
      stage: prepared.sourcePicture ? 'muxing' : 'encoding',
      ...(prepared.sourcePicture && { indeterminate: true }),
    });
    progress.start();
    checkRenderSignal(options.signal);
    await runPictureCommand(args, {
      signal: options.signal,
      ...(prepared.sourcePicture ? {} : { onStdout: progress.chunk }),
      videoToolboxEncoder: prepared.encoder?.selected === 'videotoolbox',
      writesFile: true,
      stage: `encoding ${outputWidth}×${outputHeight} MP4 '${path}' at ${numerator}/${denominator} fps`,
    }).catch((cause: unknown) => {
      if (
        outputWidth * outputHeight > 3840 * 2160 &&
        cause instanceof MediaError &&
        /allocat|memory|SIGKILL|no space|disk budget/i.test(cause.message)
      )
        throw new MediaError(
          `${cause.message} Free memory or disk space, or reduce the export size.`,
          { cause },
        );
      throw cause;
    });
    await accountRenderFile(rendered);
    checkRenderSignal(options.signal);
    progress.update(frameCount);
    renderProgress(frameCount, options.onProgress, {
      stage: 'encoding-complete',
    }).update(frameCount);
    const verification = renderProgress(frameCount, options.onProgress, {
      stage: 'verification',
      indeterminate: true,
    });
    verification.verifying(false);
    const {
      metadata,
      checkIdentity: checkStagedOutput,
      inspectPicture: inspectOutputPicture,
    } = await verifyStagedDelivery(
      rendered,
      {
        codec,
        width: outputWidth,
        height: outputHeight,
        frameRate,
        frameCount,
        durationSeconds,
        audioSampleRate: options.audioSampleRate ?? 48000,
        audioChannels: options.audioChannels ?? 2,
        copiedPicture: !!prepared.sourcePicture,
        checkStreamTiming: !!(
          options.range ||
          options.pictureFrom ||
          options.audioFrom
        ),
      },
      options.signal,
    );
    let encodedPicture: ReturnType<typeof describeEncodedPicture> | undefined;
    if (options.pictureFrom) {
      const actual = await inspectOutputPicture();
      const timingChanged =
        actual.timingHash !== options.pictureFrom.timingHash;
      if (
        timingChanged ||
        actual.packetHash !== options.pictureFrom.packetHash
      ) {
        if (timingChanged && prepared.externalPicture) {
          const expected = await inspectPicturePackets(
            prepared.externalPicture.path,
            options.signal,
          );
          if (expected.timingHash === options.pictureFrom.timingHash)
            verifyMuxedPictureTiming(
              expected,
              await inspectPicturePackets(rendered, options.signal),
            );
        }
        throw new MediaError(
          'Mux changed the encoded video packets or timing.',
        );
      }
      encodedPicture = actual;
    }
    let picture = prepared.sourcePicture;
    if (prepared.savePicture) {
      const { key, cache } = prepared.savePicture;
      picture = {
        ...(await saveEncodedPicture(
          cache,
          key,
          rendered,
          numerator,
          checkStagedOutput,
          options.signal,
        )),
        status: 'saved',
      };
    }
    let audioReuse: Awaited<ReturnType<typeof compareAudioPackets>> | undefined;
    if (options.audioFrom) {
      if (!prepared.externalAudioPath)
        throw new MediaError('The approved audio snapshot is missing.');
      audioReuse = await compareAudioPackets(
        prepared.externalAudioPath,
        rendered,
        options.signal,
        { includeTiming: true },
      );
      if (!audioReuse.passed)
        throw new MediaError(
          'The approved audio packets did not survive the mux. ' +
            audioPacketMismatch(audioReuse),
        );
      audioReuse.approvedMaster = options.audioFrom.path;
    }
    await options.onVerifiedOutput?.(
      rendered,
      encodedPicture,
      inspectOutputPicture,
    );
    checkStagedOutput();
    if (options.audioFrom)
      checkExternalSource(options.audioFrom, 'audio reuse');
    checkRenderSignal(options.signal);
    const result: VideoTimelineResult = {
      path,
      quality,
      codec,
      encoder: prepared.encoder!,
      resolution,
      width: outputWidth,
      height: outputHeight,
      frameRate,
      frameCount,
      durationSeconds,
      metadata: { ...metadata, path },
      ...(warnings.length ? { warnings } : {}),
      ...(prepared.pictureRanges && {
        pictureRanges: prepared.pictureRanges,
        pictureFrameRate: options.frameRate,
        pictureStartFrame: startFrame,
      }),
      ...(options.pictureFrom && {
        pictureReuse: {
          baseline: options.pictureFrom.path,
          packetHash: options.pictureFrom.packetHash,
          pictureFramesRendered: 0,
        },
      }),
      ...(picture &&
        !options.pictureFrom && {
          pictureVersion: { id: picture.id, status: picture.status },
        }),
      ...(audioReuse && { audioReuse }),
      ...(prepared.audioMix && { audioMix: prepared.audioMix }),
      ...(prepared.musicLoudness && { musicLoudness: prepared.musicLoudness }),
      ...(centeredTracks.length && {
        audioChannelRouting: {
          centeredTracks,
          comparison: options.audioComparison ?? 'after',
          outputChannels: options.audioChannels ?? 2,
        },
      }),
    };
    const publish = async () => {
      checkStagedOutput();
      checkRenderBudget();
      if (options.audioFrom)
        checkExternalSource(options.audioFrom, 'audio reuse');
      try {
        if (options.overwrite) {
          const destination = await ifPresent(lstat(path));
          if (destination && !destination.isFile())
            throw new MediaError(
              `Refusing to overwrite non-regular output '${path}'.`,
            );
          await protectSourceFiles(
            options,
            destination,
            picture?.path,
            options.audioFrom?.path,
          );
          if (options.audioFrom)
            checkExternalSource(options.audioFrom, 'audio reuse');
          checkStagedOutput();
          checkRenderBudget();
          // Same-filesystem rename replaces a complete file atomically.
          await rename(rendered, path);
        } else await link(rendered, path);
      } catch (cause) {
        if (cause instanceof MediaError) throw cause;
        throw new MediaError(
          cause instanceof Error && 'code' in cause && cause.code === 'EEXIST'
            ? `Refusing to overwrite existing output '${path}'.`
            : `Cannot publish render '${path}'; check destination permissions and filesystem support for ${options.overwrite ? 'atomic rename' : 'hard links'}.`,
          { cause },
        );
      }
    };
    verification.verifying();
    if (options.publishOutput) await options.publishOutput(result, publish);
    else await publish();
    renderProgress(frameCount, options.onProgress, {
      stage: 'ready',
    }).update(frameCount);
    return result;
  });
}

/** Reproduce the candidate mix with no picture inputs and compare it on the audio clock. */
export async function preflightTimelineAudio(
  options: VideoTimelineOptions,
  approvedPath: string,
) {
  const path = resolve(approvedPath);
  const info = await ifPresent(stat(path, { bigint: true }));
  const identity = info && fileIdentity(info);
  const stage = 'approved audio preflight';
  if (!info || !identity)
    throw new MediaError('Cannot read approved audio source ' + path + '.');
  const checkSource = () => assertSourceIdentity(path, identity, stage);
  const source = await probeMedia(path, options.signal, { stage });
  checkSource();
  const audio = source.audio;
  if (
    !audio ||
    audio.codec !== 'aac' ||
    source.streams.filter(({ type }) => type === 'audio').length !== 1
  )
    throw new MediaError(
      'The approved source must contain exactly one AAC audio stream.',
    );
  const { sampleRate, channels } = audio;
  if (
    (sampleRate !== 44100 && sampleRate !== 48000) ||
    (channels !== 1 && channels !== 2)
  )
    throw new MediaError(
      'Approved AAC must be mono or stereo at 44.1 or 48 kHz.',
    );
  if (
    (options.audioSampleRate !== undefined &&
      options.audioSampleRate !== sampleRate) ||
    (options.audioChannels !== undefined && options.audioChannels !== channels)
  )
    throw new MediaError(
      'The requested audio sample rate or channel count differs from the approved AAC stream.',
    );

  const audioControls = {
    audioSampleRate: sampleRate,
    audioChannels: channels,
  } as const;
  const candidate = {
    ...options,
    ...audioControls,
    scratchDirectory: tmpdir(),
  };
  const geometry = deliveryGeometry(candidate);
  if (audio.startTimeSeconds !== 0)
    throw new MediaError(
      'The approved audio must start at zero on the audio clock.',
    );
  if (
    audio.durationSeconds === null ||
    Math.abs(audio.durationSeconds - geometry.durationSeconds) > 0.0011
  )
    throw new MediaError(
      'Approved audio duration is ' +
        (audio.durationSeconds ?? 'unavailable') +
        ' seconds. The requested delivery needs ' +
        geometry.durationSeconds +
        ' seconds.',
    );
  await protectSourceFiles(
    candidate,
    await ifPresent(stat(resolve(options.output))),
    path,
  );
  const comparison = await withRenderScratch(
    candidate,
    'opencut-audio-preflight-',
    async ({ open }) => {
      const reference = await renderTimelineAudioReference(
        candidate,
        geometry,
        open,
      );
      const result = await compareAudioPackets(
        path,
        reference,
        candidate.signal,
        { includeTiming: true },
      );
      checkSource();
      return result;
    },
  );
  if (!comparison.passed || comparison.tracks[0]?.expectedPackets === 0)
    throw new MediaError(
      'The timeline mix could not be matched to the approved audio. ' +
        audioPacketMismatch(comparison),
    );
  return {
    audioFrom: { path, identity },
    audioControls,
    comparison,
    approvedBytes: Number(info.size),
  };
}

export async function inspectTimelineAudio(options: VideoTimelineOptions) {
  validateRenderOptions(options);
  return withRenderScratch(options, '.opencut-inspect-', async ({ open }) => {
    const { frameCount, frameRate } = options;
    const path = await renderTimelineAudioReference(
      options,
      {
        startFrame: 0,
        endFrame: frameCount,
        outputFrameCount: frameCount,
        outputFrameRate: frameRate,
      },
      open,
    );
    return inspectMixFile(path, options.signal);
  });
}

/** Analyze and verify a mix without composing or encoding picture. */
export async function analyzeTimelineAudioMix(options: VideoTimelineOptions) {
  validateRenderOptions(options);
  const mix = options.professionalMix;
  if (!mix || mix.enabled === false)
    throw new MediaError('Enable Professional Dialogue Mix before analyzing.');
  return withRenderScratch(options, '.opencut-mix-', async (scratch) => {
    const base = audioSampleAtFrame(options.frameCount, options.frameRate);
    const sources = new Map(options.sourceMetadata);
    const readSource = async ({ path }: AudioRenderClip) => {
      let metadata = sources.get(path);
      if (!metadata) {
        metadata = await probeMedia(path, options.signal, {
          stage: 'probing audio mix source',
        });
        sources.set(path, metadata);
      }
      return metadata;
    };
    const folder = await scratch.open();
    const music = await prepareMusicComparison(options, readSource, folder);
    const result = await prepareProfessionalMix(
      music.options,
      mix,
      folder,
      readSource,
      { base, from: 0, to: base },
    );
    if (music.warnings) result.report.warnings.push(...music.warnings);
    return result.report;
  });
}

/** Lossless frame output from the same RGB compositor used by video exports. */
export async function renderTimelineFrame(options: VideoTimelineOptions) {
  return withRenderScratch(options, '.opencut-frame-', async (scratch) => {
    const prepared = await prepareTimeline(options, 'png', scratch);
    await scratch.stage(prepared, options.signal);
    const rendered = join(await scratch.open(), 'frame.png');
    await runPictureCommand([...prepared.args, '-update', '1', rendered], {
      signal: options.signal,
      writesFile: true,
    });
    const png = sharp(rendered, {
      failOn: 'warning',
      limitInputPixels: prepared.outputWidth * prepared.outputHeight,
    });
    const metadata = await png.metadata();
    if (
      metadata.format !== 'png' ||
      metadata.width !== prepared.outputWidth ||
      metadata.height !== prepared.outputHeight
    )
      throw new MediaError(
        'Frame verification failed: unexpected PNG dimensions or codec.',
      );
    // Metadata reads the header. Decode the pixels before publishing so a
    // truncated write with a valid header cannot pass verification.
    await png
      .raw()
      .toBuffer()
      .catch((cause: unknown) => {
        throw new MediaError('Frame verification failed: cannot decode PNG.', {
          cause,
        });
      });
    checkRenderSignal(options.signal);
    checkRenderBudget();
    await link(rendered, prepared.path).catch((cause: unknown) => {
      throw new MediaError(
        `Cannot publish frame '${prepared.path}'; use a new path in a writable directory.`,
        { cause },
      );
    });
    return {
      path: prepared.path,
      width: prepared.outputWidth,
      height: prepared.outputHeight,
    };
  });
}
