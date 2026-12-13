import { createEffectChain, type AudioEffect } from './audio-effects.js';
import { denoisePcm } from './denoise.js';
import { measureEnhancement } from './enhancement-analysis.js';
import { correctPitch } from './vocal-pitch.js';
import {
  processClipping,
  writeDeclipPcm,
  type DeclipSettings,
} from './declip.js';

function isMeasuredEffect(effect: AudioEffect) {
  return (
    isRoomEffect(effect) ||
    effect.type === 'pitch' ||
    effect.type === 'denoise' ||
    effect.type === 'declip' ||
    effect.type === 'level'
  );
}
function hasPcmStage(clip: AudioRenderClip) {
  const active = (effect: AudioEffect) =>
    effect.enabled !== false &&
    (effect.type === 'declip' ||
      effect.type === 'tone' ||
      (effect.type === 'level' && effect.maxGainDb !== 0) ||
      ((effect.type === 'pitch' ||
        effect.type === 'denoise' ||
        isRoomEffect(effect)) &&
        effect.strength !== 0));
  return (
    clip.effects?.some(active) ||
    clip.stemRoute?.inputs.some((input) => input.effects.some(active))
  );
}
import {
  inspectRoom,
  isRoomEffect,
  readRoomPcm,
  type RoomControl,
} from './room-restoration.js';
import { activeAudioChainKey, timeDifferenceNumerator } from '@opencut/shared';
import type {
  AudioRole,
  MixGainPoint,
  RenderTimeMapping,
} from '@opencut/shared';
import { audioSourceDuration, audioSourceSeek } from './probe.js';
import type { MediaMetadata } from './probe.js';
import { MediaError, runMediaTool } from './process.js';
import type { VideoTimelineOptions } from './render.js';
import { nativeKernels } from './native-kernels.js';
import type { AudioSampleWindow } from './native-kernels.js';

type Rational = RenderTimeMapping['sourceIn'];

export interface RenderAudioFade {
  duration: Rational;
  from: number;
  to: number;
}

export interface AudioRenderClip {
  deliveryMaster?: import('./master-control.js').MasterTarget;
  vocalMix?: {
    stageId: string;
    routes: ResolvedVocalRoute[];
    buses: { id: string; effects: AudioEffect[] }[];
    headroomDb: number;
    ducking?: import('./vocal-mix.js').VocalDucking | undefined;
  };
  vocalRoute?: ResolvedVocalRoute;
  stemRoute?: {
    manifest: string;
    manifestId: string;
    mode: 'both' | 'voice' | 'accompaniment';
    inputs: {
      id: string;
      role: 'voice' | 'accompaniment';
      path: string;
      sha256: string;
      gainDb: number;
      effects: AudioEffect[];
    }[];
  };
  trackId?: string;
  role?: AudioRole;
  audioBus?: { id: string; effects: AudioEffect[] };
  channelMode?: 'mono-center';
  musicGainDb?: number;
  clipId: string;
  path: string;
  timelineStartFrame: number;
  sourceStartFrame: number;
  frameCount: number;
  retiming?: RenderTimeMapping;
  tempoRunId?: string;
  volume: number;
  muted: boolean;
  fadeIn?: RenderAudioFade;
  fadeOut?: RenderAudioFade;
  gainKeys?: { time: Rational; value: number }[];
  effects?: AudioEffect[];
  /** Audio tracks require an audio stream; video clips may provide silence. */
  required: boolean;
  padAudio?: true;
}

export type AudioSampleLookup = (clip: AudioRenderClip) => AudioSampleWindow;

export function planAudioSamples({
  audioClips = [],
  frameRate,
}: Pick<VideoTimelineOptions, 'audioClips' | 'frameRate'>): AudioSampleLookup {
  const windows = audioClips.length
    ? nativeKernels().planAudioSampleWindows(audioClips, frameRate)
    : [];
  const byClip = new Map(
    audioClips.map((clip, index) => [clip, windows[index]!]),
  );
  return (clip) => byClip.get(clip)!;
}

export function hasAudibleSamples(
  clip: AudioRenderClip,
  samples: AudioSampleLookup,
) {
  const { timelineStart, timelineEnd } = samples(clip);
  return !clip.muted && clip.volume > 0 && timelineEnd > timelineStart;
}

const centeredMono = 'pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0+0.5*c1';

/** Check a bounded source excerpt for sustained loss when summing two channels. */
export async function centeredChannelWarnings(
  options: Pick<
    VideoTimelineOptions,
    'audioClips' | 'signal' | 'snapshotSource'
  >,
  readSource: (clip: AudioRenderClip) => Promise<MediaMetadata>,
  samples: AudioSampleLookup,
) {
  const warnings: string[] = [];
  for (const clip of options.audioClips ?? []) {
    if (clip.channelMode !== 'mono-center' || clip.muted || clip.volume <= 0)
      continue;
    const source = await readSource(clip);
    if (source.audio?.channels !== 2) continue;
    const path = await (options.snapshotSource?.(source.path) ?? source.path);
    const { sourceStart, sourceEnd } = samples(clip);
    const duration = Math.min(6, (sourceEnd - sourceStart) / 48000);
    if (duration <= 0) continue;
    const seek = audioSourceSeek(source, sourceStart / 48000);
    let levels: number[] = [];
    await runMediaTool(
      'ffmpeg',
      [
        '-hide_banner',
        '-v',
        'info',
        '-nostdin',
        '-xerror',
        '-ss',
        String(seek),
        '-i',
        path,
        '-map',
        `0:${source.audio.index}`,
        '-t',
        String(duration),
        '-af',
        'aformat=sample_fmts=fltp:channel_layouts=stereo,pan=3.0|c0=c0|c1=c1|c2=0.5*c0+0.5*c1,astats=metadata=0:measure_perchannel=RMS_level:measure_overall=none',
        '-f',
        'null',
        '-',
      ],
      undefined,
      undefined,
      {
        signal: options.signal,
        stage: `checking mono phase for clip '${clip.clipId}'`,
        onDiagnostics(output) {
          levels = Array.from(
            output.matchAll(/\bRMS level dB: (-inf|-?\d+(?:\.\d+)?)/g),
            ([, level]) => (level === '-inf' ? -Infinity : Number(level)),
          );
        },
      },
    );
    const [left, right, sum] = levels;
    if (
      left !== undefined &&
      right !== undefined &&
      sum !== undefined &&
      Math.max(left, right) > -60 &&
      Math.max(left, right) - sum >= 15
    )
      warnings.push(
        `Clip '${clip.clipId}' loses at least 15 dB when centered in the checked source excerpt. Compare before and after and check the channel polarity.`,
      );
  }
  return warnings;
}

function seconds(time: Rational): number {
  return time.numerator / time.denominator;
}

function gainExpression(keys: { sample: number; value: number }[]) {
  const first = keys[0]!;
  const intervals = [{ end: first.sample, value: String(first.value) }];
  for (let i = 1; i < keys.length; i++) {
    const left = keys[i - 1]!;
    const right = keys[i]!;
    if (right.sample > left.sample)
      intervals.push({
        end: right.sample,
        value: `${left.value}+(${right.value}-${left.value})*(n-${left.sample})/${right.sample - left.sample}`,
      });
  }
  intervals.push({ end: Infinity, value: String(keys.at(-1)!.value) });
  function build(start: number, end: number): string {
    if (end - start === 1) return intervals[start]!.value;
    const middle = Math.floor((start + end) / 2);
    return `if(lt(n,${intervals[middle - 1]!.end}),${build(start, middle)},${build(middle, end)})`;
  }
  return build(0, intervals.length);
}

export function audioSampleAtFrame(
  frame: number,
  rate: VideoTimelineOptions['frameRate'],
) {
  const divisor = BigInt(rate.numerator);
  const n = BigInt(frame) * BigInt(rate.denominator) * 48000n;
  return Number((2n * n + divisor) / (2n * divisor));
}

export interface StagedDialogue {
  path: string;
  pre: number;
  fadeIn: { offset: number; length: number } | undefined;
  fadeOut: { offset: number; length: number } | undefined;
  toneDb: number;
  gain: MixGainPoint[];
}

function mixCurve(keys: MixGainPoint[], offset = 0) {
  const expr = gainExpression(
    keys.map(({ sample, db }) => ({ sample: sample + offset, value: db })),
  );
  return `aeval='val(0)*pow(10,(${expr})/20)|val(1)*pow(10,(${expr})/20)':c=stereo`;
}

// Bus and music sums follow the longest input. The final sum follows
// the leading silence track, which fixes the output to the project length.
function mixInputs(labels: string[], duration: 'longest' | 'first') {
  return `${labels.join('')}amix=inputs=${labels.length}:duration=${duration}:normalize=0,`;
}

import { resolvePitchCurves } from '@opencut/shared';

export function groupAudioRuns(
  clips: AudioRenderClip[],
  accepts: (previous: AudioRenderClip, clip: AudioRenderClip) => boolean,
) {
  const runs: AudioRenderClip[][] = [];
  for (const clip of clips) {
    const run = runs.at(-1);
    const previous = run?.at(-1);
    if (
      run &&
      previous?.retiming &&
      accepts(previous, clip) &&
      clip.retiming &&
      clip.tempoRunId !== undefined &&
      clip.tempoRunId === previous.tempoRunId &&
      clip.path === previous.path &&
      clip.vocalRoute?.id === previous.vocalRoute?.id &&
      JSON.stringify(clip.stemRoute) === JSON.stringify(previous.stemRoute) &&
      clip.required === previous.required &&
      clip.padAudio === previous.padAudio &&
      clip.audioBus?.id === previous.audioBus?.id &&
      clip.channelMode === previous.channelMode &&
      clip.musicGainDb === previous.musicGainDb &&
      !clip.effects?.some(
        (effect) =>
          isRoomEffect(effect) &&
          effect.enabled !== false &&
          effect.strength !== 0,
      ) &&
      !previous.effects?.some(
        (effect) =>
          isRoomEffect(effect) &&
          effect.enabled !== false &&
          effect.strength !== 0,
      ) &&
      !hasPcmStage(clip) &&
      !hasPcmStage(previous) &&
      activeAudioChainKey(
        clip.effects?.filter(
          (effect) =>
            !isRoomEffect(effect) &&
            effect.type !== 'denoise' &&
            effect.type !== 'declip' &&
            effect.type !== 'tone' &&
            effect.type !== 'level',
        ),
      ) ===
        activeAudioChainKey(
          previous.effects?.filter(
            (effect) =>
              !isRoomEffect(effect) &&
              effect.type !== 'denoise' &&
              effect.type !== 'declip' &&
              effect.type !== 'tone' &&
              effect.type !== 'level',
          ),
        ) &&
      timeDifferenceNumerator(
        previous.retiming.timelineEnd,
        clip.retiming.timelineStart,
      ) === 0n &&
      timeDifferenceNumerator(
        previous.retiming.sourceOut,
        clip.retiming.sourceIn,
      ) === 0n &&
      timeDifferenceNumerator(previous.retiming.speed, clip.retiming.speed) ===
        0n
    )
      run.push(clip);
    else runs.push([clip]);
  }
  return runs;
}

export async function buildAudioGraph(
  options: Pick<
    VideoTimelineOptions,
    'frameRate' | 'audioClips' | 'audioComparison'
  >,
  {
    filters,
    readSource,
    inputPathFor,
    openInput,
    windows = planAudioSamples(options),
  }: {
    filters: string[];
    readSource: (clip: AudioRenderClip) => Promise<MediaMetadata>;
    inputPathFor: (path: string) => string | Promise<string>;
    openInput: (clip: AudioRenderClip, path: string) => number;
    windows?: AudioSampleLookup;
  },
  {
    total: totalSamples,
    from,
    to,
  }: { total: number; from: number; to: number },
  mode?:
    | { isolate: { pre: number; post: number } }
    | {
        dialogue?: ReadonlyMap<string, StagedDialogue>;
        music?: MixGainPoint[];
        bypassChannelMode?: boolean;
      },
  roomControl: RoomControl & {
    planningOnly?: boolean;
    appliedEnhancementIds?: Set<string>;
  } = {},
) {
  const { frameRate } = options;
  const roomSignal =
    roomControl.signal ?? (options as { signal?: AbortSignal }).signal;
  const { numerator, denominator } = frameRate;
  const isolate = mode && 'isolate' in mode ? mode.isolate : undefined;
  const mix = mode && !('isolate' in mode) ? mode : undefined;
  const bypassChannelMode = mode
    ? mix?.bypassChannelMode
    : options.audioComparison === 'before';
  const musicKeys = mix?.music;
  const vocalPlan =
    !isolate && options.audioComparison !== 'before'
      ? options.audioClips?.find((clip) =>
          clip.vocalMix?.routes.some((route) => route.enabled !== false),
        )?.vocalMix
      : undefined;
  const measuringMix = vocalPlan && !roomControl.planningOnly;
  const graphStart = filters.length;
  const measurePaths = new Map<number, string>();
  const registerInput = openInput;
  if (measuringMix) {
    if (
      totalSamples > 28800000 ||
      totalSamples * 32 + 8388608 > (roomControl.maxMemoryBytes ?? 1073741824)
    )
      throw new MediaError(
        'BUDGET: Vocal mix requires a full timeline within the PCM memory and 600-second limits.',
      );
    openInput = (clip, path) => {
      const index = registerInput(originals.get(clip) ?? clip, path);
      measurePaths.set(index, path);
      return index;
    };
  }
  const measureGraph = async (parts: string[]) => {
    const args: string[] = [];
    const indices = new Map<number, number>();
    const graph = parts
      .join(';')
      .replace(/\[(\d+):((?:a:)?\d+)\]/g, (_, raw: string, stream: string) => {
        const input = Number(raw);
        if (!indices.has(input)) {
          const path = measurePaths.get(input);
          if (!path) throw new MediaError('Missing vocal measurement input.');
          indices.set(input, indices.size);
          args.push('-protocol_whitelist', 'file', '-threads', '1', '-i', path);
        }
        return `[${indices.get(input)}:${stream}]`;
      });
    return readRoomPcm(args, graph, totalSamples, {
      ...roomControl,
      signal: roomSignal,
    });
  };
  let lastDryEnd = 0;
  const voiceTaps: string[] = [];
  const bedFilters: { position: number; index: number }[] = [];
  const audioLabels = ['[silence]'];
  const musicLabels: string[] = [];
  if (!isolate)
    filters.push(
      `anullsrc=r=48000:cl=stereo,atrim=end_sample=${totalSamples},asettb=1/48000,asetpts=N[silence]`,
    );
  const buses = new Map<
    string,
    { labels: string[]; target: string[]; effects: AudioEffect[] }
  >();
  const route = (clip: AudioRenderClip, label: string) => {
    const target =
      musicKeys?.length && clip.role === 'music' ? musicLabels : audioLabels;
    const bus = clip.audioBus;
    if (!bus) {
      target.push(label);
      return;
    }
    const group = buses.get(bus.id);
    if (!group) {
      buses.set(bus.id, { labels: [label], target, effects: bus.effects });
      return;
    }
    if (
      group.target !== target ||
      JSON.stringify(group.effects) !== JSON.stringify(bus.effects)
    )
      throw new MediaError('Inconsistent audio bus routing.');
    group.labels.push(label);
  };
  const effectChain = createEffectChain();
  const envelope = (clip: AudioRenderClip, pre = 0) => {
    const { timelineStart, timelineEnd, attack, release, gainSamples } =
      windows(clip);
    const length = timelineEnd - timelineStart;
    const filters: string[] = [];
    if (clip.fadeIn && attack > 0)
      filters.push(
        `afade=t=in:ss=${pre}:ns=${attack}:c=tri:silence=${clip.fadeIn.from}:unity=${clip.fadeIn.to}`,
      );
    if (clip.fadeOut && length > release)
      filters.push(
        `afade=t=out:ss=${release + pre}:ns=${length - release}:c=tri:silence=${clip.fadeOut.to}:unity=${clip.fadeOut.from}`,
      );
    filters.push(`volume=${clip.muted ? 0 : clip.volume}`);
    if (clip.gainKeys?.length) {
      const keys = clip.gainKeys.map(({ value }, index) => ({
        sample: gainSamples[index]! + pre,
        value,
      }));
      const expression = gainExpression(keys);
      filters.push(
        `aeval='val(0)*${expression}|val(1)*${expression}':c=stereo`,
      );
    }
    return filters.join(',');
  };
  const originals = new Map<AudioRenderClip, AudioRenderClip>();
  const originalWindows = windows;
  windows = (clip) => originalWindows(originals.get(clip) ?? clip);
  const routed: AudioRenderClip[] = [];
  for (const source of options.audioClips ?? []) {
    const plan =
      !isolate && options.audioComparison !== 'before'
        ? source.vocalMix
        : undefined;
    if (!plan) {
      routed.push(source);
      continue;
    }
    const active = plan.routes.filter((item) => item.enabled !== false);
    const common = active.find(
      (item) =>
        item.input.kind !== 'stem' &&
        item.inputs.some((path) => path.clipId === source.clipId),
    );
    const replacement = source.stemRoute;
    const inputs = replacement?.inputs.filter(
      (input) => replacement.mode === 'both' || input.role === replacement.mode,
    );
    const stemOwner = (id: string) =>
      active.find(
        (item) =>
          item.input.kind === 'stem' &&
          item.inputs.some(
            (path) => path.clipId === source.clipId && path.stemId === id,
          ),
      );
    const split = inputs?.some((input) => stemOwner(input.id) !== undefined);
    if (
      split &&
      inputs &&
      inputs.length > 1 &&
      ((source.retiming && seconds(source.retiming.speed) !== 1) ||
        source.effects?.some((effect) => effect.enabled !== false))
    )
      throw new MediaError(
        'UNSUPPORTED: Independent stem routing requires normal speed and stem-local processing before recombination.',
      );
    const append = (clip: AudioRenderClip, item?: ResolvedVocalRoute) => {
      if (item) {
        clip.vocalRoute = item;
        if (item.busId !== undefined) {
          const bus = plan.buses.find(
            (candidate) => candidate.id === item.busId,
          );
          if (!bus) throw new MediaError('UNKNOWN_ID: Missing vocal bus.');
          clip.audioBus = bus;
        }
      }
      originals.set(clip, source);
      routed.push(clip);
    };
    if (split && replacement && inputs) {
      for (const input of inputs)
        append(
          {
            ...source,
            stemRoute: { ...replacement, mode: input.role, inputs: [input] },
          },
          stemOwner(input.id),
        );
    } else append({ ...source }, common);
  }
  const runs = groupAudioRuns(
    routed,
    (previous, clip) =>
      previous.vocalRoute === clip.vocalRoute &&
      (!mix ||
        (clip.role === previous.role &&
          !mix.dialogue?.has(clip.clipId) &&
          !mix.dialogue?.has(previous.clipId))),
  );
  for (const [index, run] of runs.entries()) {
    const first = run[0]!;
    const last = run.at(-1)!;
    const center = first.channelMode === 'mono-center' && !bypassChannelMode;
    const staged = mix?.dialogue?.get(first.clipId);
    if (staged) {
      const { timelineStart } = windows(first);
      const input = openInput(first, staged.path);
      const chain = [
        ...(center ? [centeredMono] : []),
        ...toneMatchFilters(staged.toneDb),
        envelope(first, staged.pre),
      ];
      if (staged.gain.length) chain.push(mixCurve(staged.gain, staged.pre));
      for (const [edge, fade] of [
        ['in', staged.fadeIn],
        ['out', staged.fadeOut],
      ] as const)
        if (fade?.length)
          chain.push(
            `afade=t=${edge}:ss=${fade.offset}:ns=${fade.length}:c=qsin`,
          );
      chain.push(`adelay=${timelineStart - staged.pre}S:all=1`);
      filters.push(`[${input}:a:0]${chain.join(',')}[a${index}]`);
      route(first, `[a${index}]`);
      continue;
    }
    const source = await readSource(originals.get(first) ?? first);
    const { audio, video } = source;
    if (!audio) {
      if (first.required)
        throw new MediaError(
          `Clip '${first.clipId}' requires an audio stream. Re-import or relink the audio asset.`,
        );
      continue;
    }
    const origin =
      video?.startTimeSeconds ??
      audio.startTimeSeconds ??
      source.startTimeSeconds ??
      0;
    const offset = (audio.startTimeSeconds ?? origin) - origin;
    const duration = audioSourceDuration(source);
    if (
      last.required &&
      !last.padAudio &&
      (duration === null ||
        (last.retiming
          ? seconds(last.retiming.sourceOut)
          : ((last.sourceStartFrame + last.frameCount) * denominator) /
            numerator) >
          duration + 0.000001)
    )
      throw new MediaError(
        `Clip '${last.clipId}' source out exceeds the current audio duration or its duration is unknown. Re-import the media and trim to a known audio range.`,
      );
    if (!run.some((clip) => hasAudibleSamples(clip, windows))) continue;
    const pieces = run
      .map((clip) => {
        const { timelineStart: start, timelineEnd: end } = windows(clip);
        return { clip, start, end };
      })
      .filter(({ start, end }) => end > start);

    const start = pieces[0]!.start;
    const count =
      pieces.at(-1)!.end - start + (isolate?.pre ?? 0) + (isolate?.post ?? 0);
    const sourceStart = windows(first).sourceStart - (isolate?.pre ?? 0);
    const sourceEnd = windows(last).sourceEnd + (isolate?.post ?? 0);
    if (sourceEnd <= sourceStart) continue;
    const replacement = first.stemRoute;
    const branches = replacement?.inputs.filter(
      ({ role }) => replacement.mode === 'both' || role === replacement.mode,
    );
    if (branches && branches.length !== (replacement?.mode === 'both' ? 2 : 1))
      throw new MediaError('STALE_INPUT: Incomplete stem route.');
    const paths: string[] = [];
    for (const path of branches?.map((branch) => branch.path) ?? [source.path])
      paths.push(await inputPathFor(path));
    const argsFor = () =>
      paths.flatMap((path) => [
        '-protocol_whitelist',
        'file',
        '-threads',
        '1',
        '-i',
        path,
      ]);
    const speed = first.retiming ? seconds(first.retiming.speed) : 1;
    // Keep one tempo filter across contiguous pieces. Only the run tail needs
    // padding to drain the tempo window, and each atempo pass stays within 0.5–2.
    const tempo =
      speed === 1
        ? ''
        : 'apad=pad_len=4800,' +
          (speed < 0.5
            ? `atempo=0.5,atempo=${speed * 2},`
            : speed > 2
              ? `atempo=2,atempo=${speed / 2},`
              : `atempo=${speed},`);
    const fitDuration =
      first.retiming || isolate
        ? `apad,atrim=end_sample=${count},asettb=1/48000,asetpts=N,`
        : '';
    const sourceFilter =
      `asetpts=PTS-STARTPTS+(${offset.toFixed(9)})/TB,` +
      'aresample=48000:async=1:min_hard_comp=0:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,' +
      `apad,atrim=start_sample=${sourceStart}:end_sample=${sourceEnd},asettb=1/48000,asetpts=N,` +
      tempo +
      fitDuration;
    // Sum aligned source samples before the shared tempo window. This keeps
    // both stems on one clock even when the clip changes playback speed.
    const sourceGraph = (numbers: number[]) => {
      if (!branches) return `[${numbers[0]}:${audio.index}]` + sourceFilter;
      const labels = branches.map((_, i) => `[stem${index}x${i}]`);
      const prefix = branches
        .map((branch, i) => {
          if (
            !Number.isFinite(branch.gainDb) ||
            branch.gainDb < -96 ||
            branch.gainDb > 24
          )
            throw new MediaError('INVALID_REQUEST: Invalid stem gain.');
          const gain = `volume=${10 ** (branch.gainDb / 20)}`;
          return `[${numbers[i]}:a:0]${gain}${labels[i]}`;
        })
        .join(';');
      return prefix + ';' + mixInputs(labels, 'longest') + sourceFilter;
    };
    const declip = async (
      effect: DeclipSettings & { id?: string | undefined },
      measure: () => Promise<Float32Array>,
      stemId?: string,
    ) => {
      if (speed !== 1)
        throw new MediaError(
          'UNSUPPORTED: Declip requires normal playback speed for sample-accurate source positions.',
        );
      const channels = audio.channels;
      if (channels !== 1 && channels !== 2)
        throw new MediaError(
          'UNSUPPORTED_LAYOUT: Declip requires mono or stereo.',
        );
      if (
        count > 28800000 ||
        count * 32 + 8388608 > (roomControl.maxMemoryBytes ?? 1073741824)
      )
        throw new MediaError(
          'BUDGET: Declip exceeds the PCM memory or duration limit.',
        );
      // Timeline validation has no private render directory. Check the
      // layout, clock and extent above, but leave PCM work to execution.
      if (roomControl.planningOnly) return;
      const budget = roomControl.declipBudget;
      const { output, report } = await processClipping(
        await measure(),
        effect,
        {
          startSample: start - (isolate?.pre ?? 0),
          sourceStartSample: sourceStart,
          channels,
          stride: 2,
          inputScale: channels === 1 ? Math.SQRT1_2 : 1,
          stageId: effect.id,
          clipId: first.clipId,
          stemId,
          signal: roomSignal,
          maxRegions: budget?.remainingRegions,
        },
        'repair',
      );
      if (budget) budget.remainingRegions -= report.regions.length;
      roomControl.declipReports?.push(report);
      if (!report.repairedSamples) return;
      return writeDeclipPcm(output, { ...roomControl, signal: roomSignal });
    };
    const pitchPcm = async (
      effect: Extract<AudioEffect, { type: 'pitch' }>,
      measure: () => Promise<Float32Array>,
      stemId?: string,
    ) => {
      if (effect.enabled === false || effect.strength === 0) return;
      if (speed !== 1 || (audio.channels !== 1 && audio.channels !== 2))
        throw new MediaError(
          'UNSUPPORTED: Pitch requires normal-speed mono or stereo vocals.',
        );
      if (
        count > 28800000 ||
        count * 32 + 8388608 > (roomControl.maxMemoryBytes ?? Infinity)
      )
        throw new MediaError(
          'RESOURCE_LIMIT: Pitch exceeds the working memory or ten-minute limit.',
        );
      const timelineOrigin = start - (isolate?.pre ?? 0);
      if (
        effect.target.mode === 'curves' &&
        effect.curves?.some((curve) => curve.anchor === 'source') &&
        !Number.isSafeInteger(sourceStart)
      ) {
        const path = `settings.curves.${effect.curves.findIndex((curve) => curve.anchor === 'source')}.anchor`;
        throw Object.assign(
          new MediaError(
            `INVALID_ANCHOR at ${path}: missing source sample mapping.`,
          ),
          { code: 'INVALID_ANCHOR', path },
        );
      }
      if (roomControl.planningOnly) return;
      const pcm = await measure();
      const resolved =
        effect.target.mode === 'curves'
          ? resolvePitchCurves(
              effect.curves ?? [],
              timelineOrigin,
              sourceStart,
              pcm.length / 2,
            )
          : undefined;
      const { output, report } = correctPitch(
        pcm,
        timelineOrigin,
        effect,
        roomSignal,
        resolved,
      );
      roomControl.pitchReports?.push({ ...report, stageId: effect.id, stemId });
      return writeDeclipPcm(output, { ...roomControl, signal: roomSignal });
    };
    const level = async (
      effect: Extract<AudioEffect, { type: 'level' }>,
      measure: () => Promise<Float32Array>,
    ) => {
      const bound = effect.maxGainDb ?? 6;
      if (!bound || effect.enabled === false || roomControl.planningOnly)
        return '';
      if (audio.channels !== 1 && audio.channels !== 2)
        throw new MediaError(
          'UNSUPPORTED_LAYOUT: Level requires mono or stereo.',
        );
      const originSample = start - (isolate?.pre ?? 0);
      const { summary } = measureEnhancement(
        await measure(),
        originSample,
        roomSignal,
      );
      if (!summary.activeBlocks || summary.integratedLufs === null) return '';
      const ceiling = Math.min(bound, Math.max(0, -1 - summary.peakDbfs));
      const base = Math.min(
        ceiling,
        Math.max(-bound, (effect.targetLufs ?? -23) - summary.integratedLufs),
      );
      const keys = effect.automation ?? [{ sample: originSample, db: 0 }];
      if (
        keys.every(
          ({ db }) => Math.min(ceiling, Math.max(-bound, base + db)) === 0,
        )
      )
        return '';
      if (effect.id) roomControl.appliedEnhancementIds?.add(effect.id);
      const adjustment = gainExpression(
        keys.map(({ sample, db }) => ({
          sample: sample - originSample,
          value: db,
        })),
      );
      const gain = `pow(10,clip(${base}+(${adjustment}),${-bound},${ceiling})/20)`;
      return `aeval='val(0)*${gain}|val(1)*${gain}':c=stereo,`;
    };
    const recordTone = (effect: AudioEffect) => {
      if (
        effect.type === 'tone' &&
        effect.id &&
        effect.enabled !== false &&
        effect.bands.some((band) => band.enabled !== false && band.db !== 0)
      )
        roomControl.appliedEnhancementIds?.add(effect.id);
    };
    let prepare = sourceGraph;
    if (
      branches?.some(({ effects }) =>
        effects.some(
          (effect) =>
            effect.enabled !== false &&
            (effect.type !== 'denoise' || effect.strength !== 0),
        ),
      )
    ) {
      // Independent atempo passes choose different waveform splice points.
      // Require a shared tempo pass whenever both stems are audible.
      if (speed !== 1 && branches.length > 1)
        throw new MediaError(
          'UNSUPPORTED: Retimed recombination with individual stem effects cannot guarantee phase alignment. Apply effects to the recombined clip or use normal speed.',
        );
      // Stem effects run on the timeline clock before the common envelope.
      const labels = branches.map((_, i) => `[processed${index}x${i}]`);
      const chains: string[] = [];
      for (const [i, branch] of branches.entries()) {
        let processing = sourceFilter;
        const control = { ...roomControl, signal: roomSignal };
        const measure = () =>
          readRoomPcm(
            ['-protocol_whitelist', 'file', '-threads', '1', '-i', paths[i]!],
            `[0:a:0]${processing}apad,atrim=end_sample=${count}[audio]`,
            count,
            control,
          );
        for (const [position, effect] of branch.effects.entries()) {
          recordTone(effect);
          if (effect.type === 'pitch') {
            if (
              effect.enabled !== false &&
              effect.strength !== 0 &&
              branch.role !== 'voice'
            )
              throw new MediaError('UNSUPPORTED: Pitch requires a voice stem.');
            const path = await pitchPcm(effect, measure, branch.id);
            if (path) {
              paths[i] = path;
              processing = 'asettb=1/48000,asetpts=N,';
            }
            continue;
          }
          if (effect.type === 'declip') {
            if (effect.enabled === false) continue;
            const path = await declip(effect, measure, branch.id);
            if (path) {
              paths[i] = path;
              processing = 'asettb=1/48000,asetpts=N,';
            }
            continue;
          }
          if (effect.type === 'denoise') {
            if (effect.enabled === false || effect.strength === 0) continue;
            if (branch.role !== 'voice')
              throw new MediaError(
                'UNSUPPORTED: Denoise requires a voice stem.',
              );
            paths[i] = await denoisePcm(effect, audio, count, measure, control);
            processing = 'asettb=1/48000,asetpts=N,';
            continue;
          }
          if (effect.type === 'level') {
            processing += await level(effect, measure);
            continue;
          }
          if (!isRoomEffect(effect)) {
            processing += effectChain([effect], count);
            continue;
          }
          if (effect.enabled === false || effect.strength === 0) continue;
          const analysis = inspectRoom(
            await measure(),
            effect,
            start - (isolate?.pre ?? 0),
            `sr${index}x${i}x${position}`,
            false,
            roomSignal,
          );
          if (analysis.filter)
            processing += analysis.filter + ',asettb=1/48000,asetpts=N,';
          if (roomControl.reports) {
            analysis.measure(await measure());
            roomControl.reports.push(analysis.report);
          }
        }
        chains.push(
          processing + `volume=${10 ** (branch.gainDb / 20)}` + labels[i],
        );
      }
      const processed = (numbers: number[]) =>
        chains.map((chain, i) => `[${numbers[i]}:a:0]${chain}`).join(';') +
        ';' +
        mixInputs(labels, 'longest');
      prepare = processed;
    }
    let chain = '';
    first.effects?.forEach(recordTone);
    if (!first.effects?.some(isMeasuredEffect))
      chain = effectChain(first.effects, count);
    else {
      const control = { ...roomControl, signal: roomSignal };
      const measure = () =>
        readRoomPcm(
          argsFor(),
          `${prepare(paths.map((_, i) => i))}${chain}apad,atrim=end_sample=${count}[audio]`,
          count,
          control,
        );
      for (const [position, effect] of first.effects.entries()) {
        if (effect.type === 'pitch') {
          const path = await pitchPcm(effect, measure);
          if (path) {
            paths.splice(0, paths.length, path);
            prepare = (numbers) =>
              `[${numbers[0]}:a:0]asettb=1/48000,asetpts=N,`;
            chain = '';
          }
          continue;
        }
        if (effect.type === 'declip') {
          if (effect.enabled === false) continue;
          const path = await declip(effect, measure);
          if (path) {
            paths.splice(0, paths.length, path);
            prepare = (numbers) =>
              `[${numbers[0]}:a:0]asettb=1/48000,asetpts=N,`;
            chain = '';
          }
          continue;
        }
        if (effect.type === 'denoise') {
          if (effect.enabled === false || effect.strength === 0) continue;
          const stagedPath = await denoisePcm(
            effect,
            audio,
            count,
            measure,
            control,
          );
          paths.splice(0, paths.length, stagedPath);
          prepare = (numbers) => `[${numbers[0]}:a:0]asettb=1/48000,asetpts=N,`;
          chain = '';
          continue;
        }
        if (effect.type === 'level') {
          chain += await level(effect, measure);
          continue;
        }
        if (!isRoomEffect(effect)) {
          chain += effectChain([effect], count);
          continue;
        }
        if (effect.enabled === false || effect.strength === 0) continue;
        if (audio.channels !== 1 && audio.channels !== 2)
          throw new MediaError(
            'UNSUPPORTED_LAYOUT: Room restoration requires mono or stereo.',
          );
        const before = await measure();
        const analysis = inspectRoom(
          before,
          effect,
          start - (isolate?.pre ?? 0),
          `rr${index}x${position}`,
          false,
          roomSignal,
        );
        if (analysis.filter)
          chain += analysis.filter + ',asettb=1/48000,asetpts=N,';
        if (roomControl.reports) {
          analysis.measure(analysis.filter ? await measure() : before);
          roomControl.reports.push(analysis.report);
        }
      }
    }
    const prepared = prepare(paths.map((path) => openInput(first, path)));
    const inputFilter =
      prepared +
      chain +
      (first.musicGainDb ? `volume=${first.musicGainDb}dB,` : '') +
      (center ? `${centeredMono},` : '');
    if (isolate) {
      filters.push(inputFilter + 'anull[audio]');
      return;
    }
    const vocal = first.vocalRoute;
    const activeRoute = vocal?.enabled === false ? undefined : vocal;
    if (activeRoute && audio.channels !== 1 && audio.channels !== 2)
      throw new MediaError(
        'UNSUPPORTED_LAYOUT: Vocal routing requires mono or stereo.',
      );
    const shift = activeRoute?.offsetSamples ?? 0;
    if (activeRoute && start + shift >= totalSamples) {
      filters.push(inputFilter + 'anullsink');
      continue;
    }
    lastDryEnd = Math.max(
      lastDryEnd,
      Math.min(totalSamples, pieces.at(-1)!.end + shift),
    );
    const delay = activeRoute
      ? vocalFader(activeRoute, start) +
        ',' +
        effectChain([...(activeRoute.effects ?? [])], count) +
        vocalPlacement(activeRoute.pan ?? 0, audio.channels === 1) +
        ',' +
        vocalAlignment(start, activeRoute.offsetSamples ?? 0) +
        `[a${index}]`
      : `adelay=${start}S:all=1[a${index}]`;
    if (pieces.length === 1) {
      const piece = pieces[0]!;
      filters.push(inputFilter + envelope(piece.clip) + ',' + delay);
    } else {
      // Route each sample to its piece once, apply that piece's envelope, then
      // join on the sample clock before mixing with other tracks.
      const labels = pieces.map((_, i) => `[run${index}p${i}]`);
      const boundaries = pieces.slice(1).map((piece) => piece.start - start);
      filters.push(
        inputFilter +
          `asegment=samples=${boundaries.join('|')}` +
          labels.join(''),
      );
      const adjusted = pieces.map((piece, i) => {
        const label = `[run${index}g${i}]`;
        filters.push(
          labels[i]! +
            'asettb=1/48000,asetpts=N,' +
            envelope(piece.clip) +
            label,
        );
        return label;
      });
      filters.push(
        adjusted.join('') +
          `concat=n=${pieces.length}:v=0:a=1,asettb=1/48000,asetpts=N,` +
          delay,
      );
    }
    let directLabel = `[a${index}]`;
    if (measuringMix && activeRoute?.role === 'vocal') {
      voiceTaps.push(`[voiceTap${index}]`);
      directLabel = `[voiceMain${index}]`;
      filters.push(`[a${index}]asplit=2${directLabel}[voiceTap${index}]`);
    } else if (
      measuringMix &&
      activeRoute?.role === 'accompaniment' &&
      (vocalPlan?.ducking || roomControl.engineeringRoles)
    ) {
      directLabel = `[bedMain${index}]`;
      bedFilters.push({ position: filters.length, index });
      filters.push(`[a${index}]anull${directLabel}`);
    }
    const send = activeRoute?.send;
    if (send) {
      const bus = first.vocalMix?.buses.find((item) => item.id === send.busId);
      if (!bus) throw new MediaError('UNKNOWN_ID: Missing vocal return.');
      if (bus.id === first.audioBus?.id)
        throw new MediaError('ROUTE_CYCLE: Send and direct output coincide.');
      filters.push(
        `${directLabel}asplit=2[direct${index}][tap${index}]`,
        `[tap${index}]volume=${10 ** (send.gainDb / 20)}[send${index}]`,
      );
      route(first, `[direct${index}]`);
      route({ ...first, audioBus: bus }, `[send${index}]`);
    } else route(first, directLabel);
  }
  if (isolate)
    throw new MediaError('Dialogue clip contains no renderable audio.');
  // Only internal ordinals enter the graph. Preserve the full timeline so
  // tails and compressor state are identical for range and full renders.
  let ordinal = 0;
  for (const { labels, target, effects } of buses.values()) {
    const id = ordinal++;
    const output = `[bus${id}]`;
    const sends = labels.filter((label) => /^\[send\d+\]$/.test(label));
    if (sends.length) {
      if (sends.length !== labels.length)
        throw new MediaError(
          'DUPLICATE_ROUTE: Ambience return also receives direct audio.',
        );
      const active = (effects ?? []).filter(
        (effect) => effect.enabled !== false,
      );
      const ambience = active[0];
      if (
        !ambience ||
        (ambience.type !== 'delay' && ambience.type !== 'reverb') ||
        !ambience.mix
      )
        throw new MediaError(
          'INVALID_REQUEST: An ambience return must start with an active delay or reverb.',
        );
      // Both legacy ambience filters include unity dry. Cancel that copy before
      // downstream return processing, retaining the complete delayed signal.
      filters.push(
        mixInputs(labels, 'longest') + `asplit=2[roomIn${id}][roomDry${id}]`,
        `[roomIn${id}]` +
          effectChain([ambience], totalSamples) +
          `anull[roomSum${id}]`,
        `[roomDry${id}]volume=-1[roomInverse${id}]`,
        `[roomSum${id}][roomInverse${id}]amix=inputs=2:normalize=0:duration=longest,` +
          effectChain(active.slice(1), totalSamples) +
          'anull' +
          output,
      );
    } else {
      filters.push(
        mixInputs(labels, 'longest') +
          effectChain(effects, totalSamples) +
          'anull' +
          output,
      );
    }
    target.push(output);
  }
  if (musicLabels.length && musicKeys?.length) {
    filters.push(
      mixInputs(musicLabels, 'longest') + mixCurve(musicKeys) + '[music]',
    );
    audioLabels.push('[music]');
  }
  let trimFilter = '';
  if (measuringMix && vocalPlan) {
    const control = { ...roomControl, signal: roomSignal };
    const voicePcm = voiceTaps.length
      ? await measureGraph([
          ...filters.slice(graphStart),
          ...audioLabels.map((label) => `${label}anullsink`),
          `anullsrc=r=48000:cl=stereo,atrim=end_sample=${totalSamples},asettb=1/48000,asetpts=N[voiceClock]`,
          mixInputs(['[voiceClock]', ...voiceTaps], 'first') + 'anull[audio]',
        ])
      : undefined;
    const evidence = voicePcm
      ? vocalActivity(voicePcm, vocalPlan.ducking)
      : { activity: [], duckingCurve: [] };
    for (const tap of voiceTaps) filters.push(`${tap}anullsink`);
    if (
      bedFilters.length &&
      evidence.duckingCurve.some((point) => point.db < 0)
    ) {
      // Use one bounded linear-gain stream, avoiding a filter expression whose
      // size grows with the number of vocal transitions.
      const gain = applyVocalDucking(
        new Float32Array(totalSamples * 2).fill(1),
        evidence.duckingCurve,
      );
      const gainPath = await writeDeclipPcm(gain, control);
      const gainInput = openInput(routed[0]!, gainPath);
      const outputs = bedFilters
        .map(({ index }) => `[bedGain${index}]`)
        .join('');
      const splitter = `[${gainInput}:a:0]asettb=1/48000,asetpts=N,asplit=${bedFilters.length}${outputs}`;
      for (const [ordinal, { position, index }] of bedFilters.entries()) {
        filters[position] =
          (ordinal ? '' : splitter + ';') +
          `[a${index}][bedGain${index}]amultiply[bedMain${index}]`;
      }
    }
    if (roomControl.engineeringRoles && voicePcm && bedFilters.length) {
      const parts = filters.slice(graphStart);
      const taps = bedFilters.map(({ position, index }) => {
        const tap = `[engineeringBed${index}]`;
        const main = `[bedMain${index}]`;
        const filter = parts[position - graphStart]!;
        if (!filter.endsWith(main))
          throw new MediaError('Missing accompaniment measurement output.');
        parts[position - graphStart] =
          filter.slice(0, -main.length) + `,asplit=2${main}${tap}`;
        return tap;
      });
      const bedPcm = await measureGraph([
        ...parts,
        ...audioLabels.map((label) => `${label}anullsink`),
        `anullsrc=r=48000:cl=stereo,atrim=end_sample=${totalSamples},asettb=1/48000,asetpts=N[bedClock]`,
        mixInputs(['[bedClock]', ...taps], 'first') + 'anull[audio]',
      ]);
      roomControl.engineeringRoles(voicePcm, bedPcm);
    }
    const pcm = await measureGraph([
      ...filters.slice(graphStart),
      mixInputs(audioLabels, 'first') + 'anull[audio]',
    ]);
    const stats = measureVocalHeadroom(pcm, vocalPlan.headroomDb, roomSignal);
    const { appliedTrimDb } = stats;
    if (appliedTrimDb < 0)
      trimFilter = `volume=${10 ** (appliedTrimDb / 20)}:precision=double,`;
    let tailEnd = totalSamples;
    const floor = 1e-6 / 10 ** (appliedTrimDb / 20);
    while (
      tailEnd > lastDryEnd &&
      Math.max(
        Math.abs(pcm[2 * tailEnd - 1]!),
        Math.abs(pcm[2 * tailEnd - 2]!),
      ) <= floor
    )
      tailEnd--;
    roomControl.vocalMixReports?.push({
      stageId: vocalPlan.stageId,
      routes: vocalPlan.routes,
      ...evidence,
      sends: vocalPlan.routes.flatMap((route) =>
        route.enabled !== false && route.send
          ? [{ routeId: route.id, ...route.send }]
          : [],
      ),
      processingOrder: [
        'source-or-stems',
        'clip-processing',
        'authored-envelope',
        'route-gain',
        'route-effects',
        'placement',
        'alignment',
        'ducking',
        'direct-and-wet-buses',
        'headroom',
      ],
      compensationSamples: 0,
      ...stats,
      tailSamples: tailEnd - lastDryEnd,
      tailMethod:
        'Above -120 dBFS after final aligned dry endpoint, within project duration',
      peakMethod: '4x windowed-sinc estimate before delivery limiter',
    });
  }
  // Stable linear gains, independent of the number of active sources. Match the
  // existing composer limiter, including latency compensation for sync markers.
  filters.push(
    mixInputs(audioLabels, 'first') +
      trimFilter +
      (mix ||
      (options.audioComparison !== 'before' &&
        options.audioClips?.some((clip) => clip.deliveryMaster))
        ? ''
        : 'alimiter=limit=0.95:level=0:latency=1,') +
      `atrim=start_sample=${from}:end_sample=${to},asettb=1/48000,asetpts=N[audio]`,
  );
}

import {
  applyVocalDucking,
  vocalActivity,
  vocalAlignment,
  vocalFader,
  vocalPlacement,
  measureVocalHeadroom,
} from './vocal-mix.js';

type ResolvedVocalRoute = {
  id: string;
  enabled: boolean;
  input: { kind: 'clip' | 'stem' | 'track'; id: string };
  inputs: readonly {
    clipId: string;
    stemId?: string | undefined;
    channels: number;
  }[];
  role: 'vocal' | 'accompaniment';
  offsetSamples: number;
  gainDb: number;
  automation: readonly { sample: number; db: number }[];
  pan: number;
  effects: readonly AudioEffect[];
  busId?: string | undefined;
  send?: { busId: string; gainDb: number } | undefined;
};

// Inspect the unprocessed clip or one verified stem, before gain, bus and master.
export async function detectClipDamage(
  source: AudioRenderClip,
  frameRate: VideoTimelineOptions['frameRate'],
  metadata: MediaMetadata,
  stemId: string | undefined,
  settings: DeclipSettings,
  control: RoomControl,
  inspectInput?: (pcm: Float32Array, timelineStart: number) => void,
) {
  const { pcm, timelineStart, sourceStart, channels, clip } =
    await readIsolatedClip(source, frameRate, metadata, stemId, control);
  inspectInput?.(pcm, timelineStart);
  control.signal?.throwIfAborted();
  return (
    await processClipping(
      pcm,
      settings,
      {
        startSample: timelineStart,
        sourceStartSample: sourceStart,
        channels,
        stride: 2,
        inputScale: channels === 1 ? Math.SQRT1_2 : 1,
        clipId: clip.clipId,
        stemId,
        signal: control.signal,
        maxRegions: control.declipBudget?.remainingRegions,
      },
      'detect',
    )
  ).report;
}

export async function readIsolatedClip(
  source: AudioRenderClip,
  frameRate: VideoTimelineOptions['frameRate'],
  metadata: MediaMetadata,
  stemId: string | undefined,
  control: RoomControl,
) {
  const clip: AudioRenderClip = {
    ...source,
    muted: false,
    volume: 1,
    effects: [],
  };
  delete clip.channelMode;
  delete clip.musicGainDb;
  delete clip.audioBus;
  delete clip.vocalMix;
  delete clip.stemRoute;
  if (stemId !== undefined) {
    const route = source.stemRoute;
    const input = route?.inputs.find((item) => item.id === stemId);
    if (!route || !input)
      throw new MediaError('STALE_INPUT: Missing stem route.');
    clip.stemRoute = {
      ...route,
      mode: input.role,
      inputs: [{ ...input, gainDb: 0, effects: [] }],
    };
  }
  if (clip.retiming && seconds(clip.retiming.speed) !== 1)
    throw new MediaError(
      'UNSUPPORTED: Clipping inspection requires normal speed.',
    );
  const channels = metadata.audio?.channels;
  if (!metadata.audio) throw new MediaError('MISSING_ASSET: No audio stream.');
  if (channels !== 1 && channels !== 2)
    throw new MediaError(
      'UNSUPPORTED_LAYOUT: Clipping inspection requires mono or stereo.',
    );
  const options = { frameRate, audioClips: [clip] };
  const windows = planAudioSamples(options);
  const { timelineStart, timelineEnd, sourceStart } = windows(clip);
  const count = timelineEnd - timelineStart;
  if (
    count <= 0 ||
    count > 28800000 ||
    count * 32 + 8388608 > (control.maxMemoryBytes ?? 1073741824)
  )
    throw new MediaError(
      'BUDGET: Clipping inspection exceeds PCM memory or duration limit.',
    );
  const args: string[] = [],
    filters: string[] = [];
  let index = 0;
  await buildAudioGraph(
    options,
    {
      filters,
      windows,
      readSource: async () => metadata,
      inputPathFor: (path) => path,
      openInput(_clip, path) {
        args.push('-protocol_whitelist', 'file', '-threads', '1', '-i', path);
        return index++;
      },
    },
    { total: count, from: 0, to: count },
    { isolate: { pre: 0, post: 0 } },
    control,
  );
  const pcm = await readRoomPcm(args, filters.join(';'), count, control);
  control.signal?.throwIfAborted();
  return { pcm, timelineStart, sourceStart, channels: channels as 1 | 2, clip };
}

export async function renderRoomScope(
  options: Pick<
    VideoTimelineOptions,
    'frameRate' | 'audioClips' | 'audioComparison' | 'signal'
  >,
  readSource: (clip: AudioRenderClip) => Promise<MediaMetadata>,
  total: number,
  from: number,
  to: number,
  control: RoomControl & { appliedEnhancementIds?: Set<string> },
  inputPathFor: (path: string) => string | Promise<string> = (path) => path,
) {
  const args: string[] = [],
    filters: string[] = [];
  let input = 0;
  await buildAudioGraph(
    options,
    {
      filters,
      readSource,
      inputPathFor,
      openInput(_clip, path) {
        args.push('-protocol_whitelist', 'file', '-threads', '1', '-i', path);
        return input++;
      },
    },
    { total, from, to },
    undefined,
    control,
  );
  return readRoomPcm(args, filters.join(';'), to - from, control);
}

function toneMatchFilters(db: number) {
  if (Math.abs(db) < 0.05) return [];
  return [`lowshelf=f=280:g=${-db / 2}`, `highshelf=f=2300:g=${db / 2}`];
}
