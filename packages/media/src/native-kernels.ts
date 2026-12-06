import type { RenderTimeMapping, visualGeometry } from '@opencut/shared';
import type { AudioRenderClip } from './audio-graph.js';
import type { ImageIcc } from './probe.js';
import type {
  DialogueActivity,
  DialogueInterval,
  DialogueWindow,
} from './dialogue-analysis.js';
import { createRequire } from 'node:module';
import { evaluateVisual } from '@opencut/shared';
import type {
  ColorGrade,
  KeyframeLocator,
  MixGainPoint,
  VisualGroup,
  VisualKeyframes,
  VisualTransform,
  VisualKeyframe,
} from '@opencut/shared';

type Time = { numerator: number; denominator: number };
type ExactPosition = { numerator: bigint; denominator: bigint };
type Interval<T> = { start: T; end: T };

type FrameRange = { startFrame: number; endFrame: number };
type RevisionDependency = FrameRange & {
  id: string;
  key: string;
  kind: string;
  alignmentKey?: string | undefined;
};
type RevisionRanges = {
  frameCount: number;
  pictureSettingsKey: string;
  audioSettingsKey: string;
  picture: RevisionDependency[];
  audio: RevisionDependency[];
};

type PictureClock = Time & { start: number; end: number };
type PicturePlacement = { x: number; y: number; hold: boolean };
type RenderCanvas = {
  width: number;
  height: number;
  frameCount: number;
  frameRate: Time;
};

export interface AudioSampleWindow {
  timelineStart: number;
  timelineEnd: number;
  sourceStart: number;
  sourceEnd: number;
  attack: number;
  release: number;
  gainSamples: readonly number[];
}

interface Kernels {
  inspectImageIcc(path: string): Promise<ImageIcc>;
  findDeliveryReports(
    directories: string[],
    bytes: number,
    sha256: string,
  ): Promise<{ examined: number; matches: string[] }>;
  sampleProcessMemory(
    pids: readonly number[],
    groups: readonly number[],
  ): Promise<number>;
  hostRenderResources(
    installedBytes: number,
    parallelism: number,
    appleSilicon: boolean,
  ): {
    installedBytes: number;
    parallelism: number;
    nativeBudgetBytes: number;
    recipeWorkers: number;
    batchWorkers: number;
  };
  validRenderClocks(
    picture: readonly RenderTimeMapping[],
    audio: readonly Pick<
      AudioRenderClip,
      'frameCount' | 'retiming' | 'fadeIn' | 'fadeOut'
    >[],
    rate: Time,
  ): boolean;
  planAudioSampleWindows(
    clips: readonly Pick<
      AudioRenderClip,
      | 'timelineStartFrame'
      | 'sourceStartFrame'
      | 'frameCount'
      | 'retiming'
      | 'fadeIn'
      | 'fadeOut'
      | 'gainKeys'
    >[],
    rate: Time,
  ): AudioSampleWindow[];
  SourceFileWatch: new (
    path: string,
    changed: () => void,
    observed?: string,
  ) => {
    record(path: string, observed?: string): void;
    retain(paths: string[]): void;
    takeChanges(): string[];
    close(): void;
  };
  validRenderCanvas(canvas: RenderCanvas): boolean;
  planDeliveryGeometry(options: {
    canvas: RenderCanvas;
    resolution: string;
    codec: string;
    singleFrame: boolean;
    outputSize?: Pick<RenderCanvas, 'width' | 'height'> | undefined;
    maxDimension?: number | undefined;
    range?: FrameRange | undefined;
    outputFrameRate?: Time | undefined;
    keyframeInterval?: number | undefined;
    videoBitrateKbps?: number | undefined;
    audioBitrateKbps: number;
    audioSampleRate: number;
    audioChannels: number;
  }): {
    outputWidth: number;
    outputHeight: number;
    startFrame: number;
    endFrame: number;
    outputFrameCount: number;
    durationSeconds: number;
  };
  pictureColorIssue(
    hasHdrMetadata: boolean,
    transfer?: string | null,
    primaries?: string | null,
    matrix?: string | null,
  ): 'hdr' | 'wide-gamut' | null;
  trashReviewedCacheEntry(
    path: string,
    files: { name: string; identity: string; bytes: number }[],
  ): string | null;
  removeReviewedCacheEntry(
    path: string,
    stage: string,
    files: { name: string; identity: string; bytes: number }[],
  ): { removedBytes: number; error?: string; retainedPath?: string };
  trimRecipeCache(root: string, maxBytes: number): number;
  scalePreviewGroup(
    style: VisualGroup,
    projectWidth: number,
    projectHeight: number,
    width: number,
    height: number,
  ): Omit<VisualGroup, 'id' | 'tracks'>;
  layerReadbackBounds(
    width: number,
    height: number,
    layer: ReturnType<typeof visualGeometry>,
    motion?: {
      minX: number;
      maxX: number;
      minY: number;
      maxY: number;
      changingRotation: boolean;
    },
  ): { x: number; y: number; width: number; height: number } | null;
  paintPictureLayer(
    context: object,
    image: object | undefined,
    plan: {
      width: number;
      height: number;
      media?: ReturnType<typeof visualGeometry>;
      text?: {
        x: number;
        y: number;
        offsetX: number;
        offsetY: number;
        angle: number;
        scale: number;
        opacity: number;
      };
      transition?: {
        x: number;
        y: number;
        scale: number;
        alpha: number;
        clip: { left: number; top: number; right: number; bottom: number };
        blur?: string;
        color?: string;
        colorOpacity: number;
        skipMask: boolean;
      };
    },
  ): void;
  pictureDecodeSchedule(window: {
    clock: PictureClock;
    timelineStart: number;
    layerStart: number;
    layerFrames: number;
    sourceStart: number;
    still: boolean;
    canSeek: boolean;
    retiming?:
      | (Time & { sourceOriginNs: number; localSourceOriginNs?: number })
      | undefined;
  }): {
    sequential: string;
    indexed?: string;
    seekSeconds: number;
    sourceFirst: number;
  };
  pictureSampleFrames(
    ticks: number[],
    timeBase: Time,
    window: Parameters<Kernels['pictureDecodeSchedule']>[0],
    frames: { frame: number; previousFrame?: number }[],
  ): { frame: number; index: number; tick: number; held: boolean }[];
  missingPictureRanges(
    ticks: number[],
    timeBase: Time,
    sourceEnd: number,
    composition: PictureClock,
    deliveryRate: Time,
    placements: {
      window: Parameters<Kernels['pictureDecodeSchedule']>[0];
      excluded: FrameRange[];
    }[],
  ): {
    startFrame: number;
    endFrame: number;
    startTick: number;
    endTick: number;
  }[];
  rawPictureDecoder(input: {
    path: string;
    stream: number;
    width: number;
    height: number;
    matrix: string;
    window?:
      { x: number; y: number; width: number; height: number } | undefined;
    windowBeforeRgb?: boolean | undefined;
    filter?: string | undefined;
    seek: string[];
    frames: number;
  }): { args: string[]; width: number; height: number };
  visibleSourceRegion(input: {
    sourceWidth: number;
    sourceHeight: number;
    canvasWidth: number;
    canvasHeight: number;
    pixelFormat: string;
    sourceRotation: number;
    sampleAspectRatio: number;
    placement: ReturnType<typeof visualGeometry>;
  }): { x: number; y: number; width: number; height: number } | null;
  PictureInputIndex: new (
    clips: (FrameRange & { id: string })[],
    transitions: (FrameRange & { members: string[] })[],
  ) => {
    select(range: FrameRange): { clips: number[]; transitions: number[] };
  };
  boundPictureInputs(
    layers: FrameRange[],
    range: FrameRange,
    maxInputs: number,
  ): FrameRange[];
  PictureCacheExecution: new (
    planned: FrameRange[],
    rate: Time,
  ) => {
    nextRange(): number | null;
    complete(index: number, path: string, reused: boolean): void;
    finish(): {
      concat: string;
      ranges: (FrameRange & { status: 'reused' | 'rendered' })[];
    };
  };
  PictureCompositor: new (
    width: number,
    height: number,
    clock: PictureClock,
  ) => {
    canvas: string;
    background(color: string): string;
    finishGroup(): void;
    beginGroup(id: number, style: VisualGroup, track?: string): void;
    endLayer(track?: string): void;
    resumeBackdrop(input: number): void;
    overlay(
      label: string,
      placement: PicturePlacement,
      from: number,
      to: number,
      excluded: FrameRange[],
    ): void;
    blendTransition(label: string, from: number, to: number): void;
    takeFilters(): string[];
  };
  compareLuma(
    expected: Buffer,
    actual: Buffer,
    width: number,
    height: number,
  ): {
    error: number;
    expectedMean: number;
    actualMean: number;
    regions: { expected: number[]; actual: number[] };
  };
  detectDialogue(
    windows: DialogueWindow[],
    pre: number,
    length: number,
    gainAt: (sample: number) => number,
  ): DialogueActivity;
  dialogueCurve(
    windows: DialogueWindow[],
    activity: DialogueActivity,
    settings: {
      target: number;
      intensity: number;
      pre: number;
      length: number;
    },
    gainAt: (sample: number) => number,
  ): MixGainPoint[];
  musicCurve(
    activity: DialogueInterval[],
    settings: {
      depthDb: number;
      attackMs: number;
      holdMs: number;
      releaseMs: number;
    },
    length: number,
  ): MixGainPoint[];
  picturePartitions(
    layers: FrameRange[],
    start: number,
    end: number,
    maxFrames?: number,
  ): (FrameRange & { active: number[] })[];
  pictureRangeBudget(
    width: number,
    height: number,
    numerator: number,
    denominator: number,
    memoryBytes: number,
  ): { maxFrames: number; workers: number };
  compareRevisionRanges(
    before: RevisionRanges,
    after: RevisionRanges,
  ): {
    aligned: boolean;
    ranges: (FrameRange & {
      affects: 'picture' | 'audio' | 'both';
      reasons: string[];
    })[];
  };
  planPictureSplice(
    access: number[],
    changed: FrameRange[],
    end: number,
  ): (FrameRange & { action: 'copy' | 'encode' })[];
  planShiftedPictureSplice(
    access: number[],
    baselineEnd: number,
    revisedEnd: number,
    before: (FrameRange & { key: string })[],
    after: (FrameRange & { key: string })[],
    changed: FrameRange[],
    excluded: FrameRange[],
  ): (FrameRange & { action: 'copy' | 'encode'; sourceStartFrame?: number })[];
  gradeRgba(pixels: Buffer, grade: ColorGrade): void;
  compareTimelineTimes(left: Time, right: Time): -1 | 0 | 1;
  checkSubtitleTiming(
    cues: readonly { start: Time; end: Time }[],
    declaredEnd: Time | undefined,
    wordCues: readonly number[],
  ): {
    cue: number;
    afterCanvas: boolean;
    problem?: 'invalid_range' | 'time_overflow';
    duration?: Time;
  }[];
  framePosition(
    time: Time,
    rate: Time,
  ): {
    floor: number;
    ceil: number;
    aligned: boolean;
    safe: boolean;
  };
  planClipFrames(
    start: Time,
    end: Time,
    sourceIn: Time,
    sourceOut: Time,
    hasSpeed: boolean,
    rate: Time,
  ): {
    start: number;
    sourceStart: number;
    count: number;
    retimed: boolean;
    unsafeEdge?: string;
  };
  mapTimelinePosition(
    time: Time,
    from: Time,
    to: Time,
    rate: Time,
  ): ExactPosition;
  sourceOriginNanoseconds(time: Time, from: Time, to: Time, rate: Time): number;
  KeyframeChannel: new (times: Time[]) => {
    locate(
      time: Time,
      start: Time,
    ): { right: number; progress?: ExactPosition };
  };
  placeSubtitleCues(
    cues: Interval<Time>[],
  ): { cue: number; group: number; lane: number }[];
  planSubtitleDisplayFrames(
    cues: Interval<Time>[],
    rate: Time,
  ): { cue: number; lane: number; startFrame: number; endFrame: number }[];
  TimelineTrack: new (
    clips: Interval<Time>[],
    transitions: Interval<number>[],
  ) => {
    sample(
      time: Time,
      frame?: number,
    ): {
      clip?: number;
      transition?: number;
    };
  };
}

const require = createRequire(import.meta.url);
let kernels: Kernels | undefined;

export function nativeKernels(): Kernels {
  return (kernels ??= require('../dist/opencut-kernels.node') as Kernels);
}

/** Compile each immutable animation channel once for this render or evaluation. */
export function createRenderVisualSampler() {
  const channels = new WeakMap<
    readonly VisualKeyframe[],
    InstanceType<Kernels['KeyframeChannel']>
  >();
  const locate: KeyframeLocator = (keys, time, start) => {
    let channel = channels.get(keys);
    if (!channel) {
      channel = new (nativeKernels().KeyframeChannel)(
        keys.map(({ time }) => time),
      );
      channels.set(keys, channel);
    }
    const { right, progress } = channel.locate(time, start);
    return {
      right,
      progress: progress
        ? Number(progress.numerator) / Number(progress.denominator)
        : 0,
    };
  };
  return function sample<T extends VisualTransform>(
    visual: T,
    keys: VisualKeyframes | undefined,
    time: Time,
    start?: Time,
  ): T {
    return evaluateVisual(visual, keys, time, start, locate);
  };
}
