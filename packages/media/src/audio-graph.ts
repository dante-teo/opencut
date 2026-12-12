import { roomEchoes, timeDifferenceNumerator } from '@opencut/shared';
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

type AudioEffect =
  | { type: 'eq'; frequency: number; db: number }
  | { type: 'compressor'; threshold: number; ratio: number }
  | { type: 'limiter'; ceiling: number }
  | { type: 'de-esser'; amount: number }
  | { type: 'reverb'; mix: number };

export interface AudioRenderClip {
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
      clip.required === previous.required &&
      clip.padAudio === previous.padAudio &&
      clip.audioBus?.id === previous.audioBus?.id &&
      clip.channelMode === previous.channelMode &&
      clip.musicGainDb === previous.musicGainDb &&
      JSON.stringify(clip.effects ?? []) ===
        JSON.stringify(previous.effects ?? []) &&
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
) {
  const { frameRate } = options;
  const { numerator, denominator } = frameRate;
  const isolate = mode && 'isolate' in mode ? mode.isolate : undefined;
  const mix = mode && !('isolate' in mode) ? mode : undefined;
  const bypassChannelMode = mode
    ? mix?.bypassChannelMode
    : options.audioComparison === 'before';
  const musicKeys = mix?.music;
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
  const effectChain = (effects: AudioRenderClip['effects'], count: number) => {
    const filters: string[] = [];
    const linear = (db: number) => 10 ** (db / 20);
    for (const effect of effects ?? []) {
      switch (effect.type) {
        case 'eq':
          filters.push(
            `equalizer=f=${effect.frequency}:width_type=q:w=1:g=${effect.db}`,
          );
          break;
        case 'compressor':
          filters.push(
            `acompressor=threshold=${linear(effect.threshold)}:ratio=${effect.ratio}:attack=5:release=100`,
          );
          break;
        case 'limiter':
          filters.push(
            `alimiter=limit=${linear(effect.ceiling)}:level=0:latency=1`,
          );
          break;
        case 'de-esser':
          if (effect.amount)
            filters.push(`deesser=i=${effect.amount}:m=0.5:f=0.5`);
          break;
        case 'reverb':
          if (effect.mix)
            filters.push(
              `aecho=1:1:${roomEchoes.map((echo) => echo.seconds * 1000).join('|')}:${roomEchoes.map((echo) => echo.gain * effect.mix).join('|')}`,
              `atrim=end_sample=${count}`,
            );
          break;
      }
    }
    return filters.length ? filters.join(',') + ',' : '';
  };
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
  const runs = groupAudioRuns(
    options.audioClips ?? [],
    (previous, clip) =>
      !mix ||
      (clip.role === previous.role &&
        !mix.dialogue?.has(clip.clipId) &&
        !mix.dialogue?.has(previous.clipId)),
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
    const source = await readSource(first);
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
    const audioInput = openInput(first, await inputPathFor(source.path));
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
    const inputFilter =
      `[${audioInput}:${audio.index}]asetpts=PTS-STARTPTS+(${offset.toFixed(9)})/TB,` +
      'aresample=48000:async=1:min_hard_comp=0:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,' +
      `apad,atrim=start_sample=${sourceStart}:end_sample=${sourceEnd},asettb=1/48000,asetpts=N,` +
      tempo +
      fitDuration +
      effectChain(first.effects, count) +
      (first.musicGainDb ? `volume=${first.musicGainDb}dB,` : '') +
      (center ? `${centeredMono},` : '');
    if (isolate) {
      filters.push(inputFilter + 'anull[audio]');
      return;
    }
    const delay = `adelay=${start}S:all=1[a${index}]`;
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
    route(first, `[a${index}]`);
  }
  if (isolate)
    throw new MediaError('Dialogue clip contains no renderable audio.');
  // Only internal ordinals enter the graph. Preserve the full timeline so
  // tails and compressor state are identical for range and full renders.
  let ordinal = 0;
  for (const { labels, target, effects } of buses.values()) {
    const output = `[bus${ordinal++}]`;
    filters.push(
      mixInputs(labels, 'longest') +
        effectChain(effects, totalSamples) +
        'anull' +
        output,
    );
    target.push(output);
  }
  if (musicLabels.length && musicKeys?.length) {
    filters.push(
      mixInputs(musicLabels, 'longest') + mixCurve(musicKeys) + '[music]',
    );
    audioLabels.push('[music]');
  }
  // Stable linear gains, independent of the number of active sources. Match the
  // existing composer limiter, including latency compensation for sync markers.
  filters.push(
    mixInputs(audioLabels, 'first') +
      (mix ? '' : 'alimiter=limit=0.95:level=0:latency=1,') +
      `atrim=start_sample=${from}:end_sample=${to},asettb=1/48000,asetpts=N[audio]`,
  );
}

function toneMatchFilters(db: number) {
  if (Math.abs(db) < 0.05) return [];
  return [`lowshelf=f=280:g=${-db / 2}`, `highshelf=f=2300:g=${db / 2}`];
}
