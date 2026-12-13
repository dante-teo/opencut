import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import {
  masterCodecDelta,
  sampleStats,
  solveMaster,
  type MasterReading,
  type MasterTarget,
} from './master-control.js';
import { join } from 'node:path';
import {
  deliveryTargets,
  type MixGainPoint,
  type ProfessionalMix,
} from '@opencut/shared';
import { clamp } from './dialogue-analysis.js';
import { quietFfmpeg, MediaError, runMediaTool } from './process.js';
import { accountRenderBytes, accountRenderFile } from './render-budget.js';
import type { RenderControls } from './render.js';

const ffmpeg = [
  '-hide_banner',
  ...quietFfmpeg,
  '-n',
  '-xerror',
  '-filter_threads',
  '1',
];
const timeout = 600_000;
export interface LoudnessMeasurement {
  integratedLufs: number | null;
  loudnessRange: number;
  truePeakDbtp: number | null;
}
export interface AudioMixReport {
  master?: Awaited<ReturnType<typeof renderDeliveryMaster>>['report'];
  masterRange?: {
    startFrame: number;
    endFrame: number;
    pcm: MasterReading;
    decoded: MasterReading;
    codecDelta: ReturnType<typeof masterCodecDelta>;
  };
  automation: {
    dialogue: Record<string, MixGainPoint[]>;
    music: MixGainPoint[];
  };
  input: LoudnessMeasurement;
  output: LoudnessMeasurement;
  target: typeof deliveryTargets.web;
  comparison: 'after' | 'before';
  normalization: 'linear' | 'dynamic' | 'none';
  warnings: string[];
}

export async function renderAudioFile(
  args: string[],
  output: string,
  signal?: AbortSignal,
) {
  await runMediaTool(
    'ffmpeg',
    [...ffmpeg, ...args, output],
    undefined,
    timeout,
    { signal, writesFile: true },
  );
  await accountRenderFile(output);
}

export function aacEncoderArguments(options: RenderControls) {
  return [
    '-c:a',
    'aac',
    '-b:a',
    (options.audioBitrateKbps ?? 192) + 'k',
    '-ar',
    String(options.audioSampleRate ?? 48000),
    '-ac',
    String(options.audioChannels ?? 2),
  ];
}

type Target = AudioMixReport['target'];

function normalizationOptions(target: Target) {
  return `loudnorm=I=${target.integratedLufs}:TP=${target.truePeakDbtp}:LRA=${target.loudnessRange}`;
}

async function measure(
  path: string,
  target: Target,
  signal?: AbortSignal,
  inputArgs: string[] = [],
  frames?: number,
) {
  let result: Record<string, string> = {};
  await runMediaTool(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'info',
      '-nostdin',
      '-xerror',
      '-filter_threads',
      '1',
      ...inputArgs,
      '-i',
      path,
      '-map',
      '0:a:0',
      '-af',
      (frames === undefined ? '' : `atrim=end_sample=${frames},`) +
        normalizationOptions(target) +
        ':print_format=json',
      '-f',
      'null',
      '-',
    ],
    undefined,
    timeout,
    {
      signal,
      onDiagnostics(diagnostics) {
        const block = diagnostics.match(/\{\s*"input_i"[^}]*\}/)?.[0];
        if (!block)
          throw new MediaError('FFmpeg did not return loudness measurements.');
        result = JSON.parse(block) as Record<string, string>;
      },
    },
  );
  const number = (key: string) => {
    const val = Number(result[key]);
    return Number.isFinite(val) ? val : null;
  };
  return {
    loudness: {
      integratedLufs: number('input_i'),
      loudnessRange: number('input_lra') ?? 0,
      truePeakDbtp: number('input_tp'),
    },
    measuredRange: number('input_lra'),
    threshold: number('input_thresh'),
    offset: number('target_offset'),
  };
}

export async function measureAudioLoudness(path: string, signal?: AbortSignal) {
  return (await measure(path, deliveryTargets.web, signal)).loudness;
}

async function readMasterPcm(
  path: string,
  frames: number,
  channels: number,
  padding: number,
  signal?: AbortSignal,
) {
  const size = (await stat(path)).size;
  const length = size / (4 * channels);
  if (
    !Number.isSafeInteger(frames) ||
    frames < 1 ||
    !Number.isInteger(length) ||
    length < frames ||
    length > frames + padding
  )
    throw new MediaError(
      'INVALID_MEASUREMENT: Incomplete or excessive master PCM duration.',
    );
  const bytes = await readFile(path, { signal });
  if (bytes.byteLength !== size)
    throw new MediaError('STALE_INPUT: Master PCM changed while reading.');
  return new Float32Array(bytes.buffer, bytes.byteOffset, frames * channels);
}

function masterFormat(rate: number, channels: number) {
  return ['-f', 'f32le', '-ar', String(rate), '-ac', String(channels)];
}

export async function meterEngineeringPcm(
  samples: Float32Array,
  folder: string,
  signal: AbortSignal,
): Promise<MasterReading> {
  signal.throwIfAborted();
  if (
    !samples.length ||
    samples.length % 2 ||
    samples.length > 2 * 48000 * 600 ||
    !samples.every(Number.isFinite)
  )
    throw new MediaError(
      'INVALID_MEASUREMENT: Expected finite stereo PCM of at most 600 seconds.',
    );
  const path = join(folder, 'analysis-' + randomUUID() + '.f32');
  accountRenderBytes(samples.byteLength);
  await writeFile(
    path,
    new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength),
    { flag: 'wx', signal },
  );
  return meterMasterPcm(path, samples, 48000, 2, signal);
}

async function meterMasterPcm(
  path: string,
  samples: Float32Array,
  rate: number,
  channels: number,
  signal?: AbortSignal,
): Promise<MasterReading> {
  signal?.throwIfAborted();
  const stats = sampleStats(samples);
  const frames = samples.length / channels;
  const { loudness, measuredRange } = await measure(
    path,
    deliveryTargets.web,
    signal,
    masterFormat(rate, channels),
    frames,
  );
  const integratedLufs =
    stats.samplePeakDbfs === null ||
    frames < rate * 0.4 ||
    loudness.integratedLufs === null ||
    loudness.integratedLufs <= -70
      ? null
      : loudness.integratedLufs;
  return {
    ...stats,
    integratedLufs,
    truePeakDbtp:
      stats.samplePeakDbfs === null || loudness.truePeakDbtp === null
        ? null
        : Math.max(stats.samplePeakDbfs, loudness.truePeakDbtp),
    loudnessRangeLu:
      integratedLufs === null || frames < rate * 3 ? null : measuredRange,
  };
}

async function decodeMasterPcm(
  args: string[],
  path: string,
  frames: number,
  padding: number,
  rate: number,
  channels: number,
  signal?: AbortSignal,
) {
  await renderAudioFile(
    [
      ...args,
      '-map',
      '0:a:0',
      '-af',
      `aresample=${rate},atrim=end_sample=${frames + padding + 1}`,
      '-c:a',
      'pcm_f32le',
      ...masterFormat(rate, channels),
    ],
    path,
    signal,
  );
  return readMasterPcm(path, frames, channels, padding, signal);
}

// The input is a complete rendered float mix. All files belong to the caller's
// private render directory. Keep the selected PCM alongside its exact AAC trial
// so a range can be cut after processing without resetting the limiter.
export async function renderDeliveryMaster(
  source: string | Float32Array,
  folder: string,
  target: MasterTarget,
  options: Pick<
    RenderControls,
    'audioSampleRate' | 'audioChannels' | 'audioBitrateKbps' | 'signal'
  >,
  timelineSamples: number,
) {
  const rate = options.audioSampleRate ?? 48000;
  const channels = options.audioChannels ?? 2;
  const bitrate = options.audioBitrateKbps ?? 192;
  const signal = options.signal;
  signal?.throwIfAborted();
  if (
    !Number.isSafeInteger(timelineSamples) ||
    timelineSamples < 1 ||
    timelineSamples > 48000 * 600
  )
    throw new MediaError(
      'BUDGET: Mastering requires a nonempty timeline of at most 600 seconds.',
    );
  if (
    ![44100, 48000].includes(rate) ||
    ![1, 2].includes(channels) ||
    !Number.isInteger(bitrate) ||
    bitrate < 32 ||
    bitrate > 320
  )
    throw new MediaError(
      'INVALID_REQUEST: Unsupported master delivery format.',
    );
  const prefix = join(folder, 'master-' + randomUUID());
  const format = masterFormat(rate, channels);
  const expected = Math.round((timelineSamples * rate) / 48000);
  const save = async (path: string, samples: Float32Array) => {
    signal?.throwIfAborted();
    accountRenderBytes(samples.byteLength);
    await writeFile(
      path,
      new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength),
      { flag: 'wx', signal },
    );
  };
  const decode = (
    args: string[],
    path: string,
    frames: number,
    padding: number,
  ) => decodeMasterPcm(args, path, frames, padding, rate, channels, signal);
  const meter = (path: string, samples: Float32Array) =>
    meterMasterPcm(path, samples, rate, channels, signal);
  let input: Float32Array;
  const premasterPath = prefix + '-input.f32';
  if (typeof source === 'string') {
    input = await decode(['-i', source], premasterPath, expected, 1);
  } else {
    if (source.length !== timelineSamples * 2)
      throw new MediaError(
        'INVALID_MEASUREMENT: Expected full 48 kHz stereo premaster.',
      );
    if (rate === 48000 && channels === 2) {
      input = source;
      await save(premasterPath, input);
    } else {
      const original = prefix + '-stereo.f32';
      await save(original, source);
      input = await decode(
        [...masterFormat(48000, 2), '-i', original],
        premasterPath,
        expected,
        1,
      );
    }
  }
  const digest = createHash('sha256')
    .update(new Uint8Array(input.buffer, input.byteOffset, input.byteLength))
    .digest('hex');
  const premaster = await meter(premasterPath, input);
  const solved = await solveMaster(
    input,
    rate,
    channels,
    target,
    digest,
    premaster,
    async (samples, attempt) => {
      const stem = `${prefix}-${attempt}`;
      const pcmPath = stem + '.f32';
      const path = stem + '.m4a';
      const decodedPath = stem + '-decoded.f32';
      await save(pcmPath, samples);
      const pcm = await meter(pcmPath, samples);
      await renderAudioFile(
        [
          ...format,
          '-i',
          pcmPath,
          '-map',
          '0:a:0',
          ...aacEncoderArguments(options),
          '-threads',
          '1',
          '-f',
          'mp4',
        ],
        path,
        signal,
      );
      const decodedSamples = await decode(
        ['-i', path],
        decodedPath,
        samples.length / channels,
        1023,
      );
      const decoded = await meter(decodedPath, decodedSamples);
      return {
        pcm,
        decoded,
        delivery: {
          path,
          pcmPath,
          frames: samples.length / channels,
          decodedFrames: decodedSamples.length / channels,
        },
      };
    },
    signal,
  );
  return {
    ...solved.delivery,
    report: {
      ...solved.report,
      audioRate: rate,
      audioChannels: channels,
      audioBitrateKbps: bitrate,
      pcmFrames: solved.delivery.frames,
      decodedFrames: solved.delivery.decodedFrames,
      measurement:
        'FFmpeg loudnorm input BS.1770 integrated loudness and oversampled true peak, EBU R128 LRA, float sample statistics',
      processor: 'linked-lookahead-v1',
    },
  };
}

export async function deliverMasterRange(
  source: string | Float32Array,
  folder: string,
  target: MasterTarget,
  options: RenderControls,
  { base, from, to }: { base: number; from: number; to: number },
  warnings: string[],
) {
  if (
    ![base, from, to].every(Number.isSafeInteger) ||
    from < 0 ||
    from >= base ||
    to <= from ||
    to > 48000 * 600
  )
    throw new MediaError('INVALID_REQUEST: Empty or invalid master range.');
  const selected = await renderDeliveryMaster(
    source,
    folder,
    target,
    options,
    base,
  );
  const master = selected.report;
  if (master.outcome !== 'met') {
    const code =
      master.outcome === 'unmeasurable' ? 'UNMEASURABLE' : 'INFEASIBLE_TARGET';
    throw new MediaError(
      `${code}: Full mix failed delivery verification. ${master.compromises.join(' ')}`,
    );
  }
  const rate = master.audioRate;
  const start = Math.round((from * rate) / 48000);
  const end = Math.round((to * rate) / 48000);
  if (start < 0 || start >= selected.frames || end <= start)
    throw new MediaError('INVALID_REQUEST: Empty or invalid master range.');
  let path = selected.path;
  const legacy = (reading: MasterReading): LoudnessMeasurement => ({
    integratedLufs: reading.integratedLufs,
    truePeakDbtp: reading.truePeakDbtp,
    loudnessRange: reading.loudnessRangeLu ?? 0,
  });
  let output = legacy(master.decoded);
  let masterRange: AudioMixReport['masterRange'];
  if (start !== 0 || end !== selected.frames) {
    const prefix = join(folder, `master-range-${randomUUID()}`);
    path = prefix + '.m4a';
    const pcmPath = prefix + '.f32';
    const decodedPath = prefix + '-decoded.f32';
    const channels = master.audioChannels;
    const format = masterFormat(rate, channels);
    const frames = end - start;
    const { signal } = options;
    // Preserve full-mix limiter context and any timeline padding after the mix.
    await renderAudioFile(
      [
        ...format,
        '-i',
        selected.pcmPath,
        '-af',
        `apad,atrim=start_sample=${start}:end_sample=${end},asettb=1/${rate},asetpts=N`,
        '-c:a',
        'pcm_f32le',
        ...format,
      ],
      pcmPath,
      signal,
    );
    const pcm = await meterMasterPcm(
      pcmPath,
      await readMasterPcm(pcmPath, frames, channels, 0, signal),
      rate,
      channels,
      signal,
    );
    await renderAudioFile(
      [
        ...format,
        '-i',
        pcmPath,
        '-map',
        '0:a:0',
        ...aacEncoderArguments(options),
        '-threads',
        '1',
        '-f',
        'mp4',
      ],
      path,
      signal,
    );
    const decodedSamples = await decodeMasterPcm(
      ['-i', path],
      decodedPath,
      frames,
      1023,
      rate,
      channels,
      signal,
    );
    const decoded = await meterMasterPcm(
      decodedPath,
      decodedSamples,
      rate,
      channels,
      signal,
    );
    for (const reading of [pcm, decoded]) {
      if (reading.samplePeakDbfs !== null && reading.truePeakDbtp === null)
        throw new MediaError(
          'UNMEASURABLE: Missing true peak for a non-silent master range.',
        );
      if (
        reading.clippedSamples ||
        (reading.truePeakDbtp !== null &&
          reading.truePeakDbtp > target.truePeakDbtp)
      )
        throw new MediaError(
          'INFEASIBLE_TARGET: Master range clips or exceeds the true-peak ceiling.',
        );
    }
    masterRange = {
      startFrame: start,
      endFrame: end,
      pcm,
      decoded,
      codecDelta: masterCodecDelta(pcm, decoded),
    };
    output = legacy(decoded);
    warnings.push(
      'Master loudness compliance covers the full mix. Range measurements describe the cropped PCM and its separately encoded AAC.',
    );
  }
  const report: Omit<AudioMixReport, 'automation'> = {
    master,
    ...(masterRange && { masterRange }),
    input: legacy(master.premaster),
    output,
    target: {
      integratedLufs: target.integratedLufs,
      truePeakDbtp: target.truePeakDbtp,
      loudnessRange:
        (master.premaster.loudnessRangeLu ?? 0) + target.maxLraLossLu,
    },
    comparison: 'after',
    normalization:
      master.maxReductionDb > 0
        ? 'dynamic'
        : master.gainDb === 0
          ? 'none'
          : 'linear',
    warnings,
  };
  return { path, report };
}

async function normalize(
  source: string,
  destination: string,
  target: Target,
  sampleRate: number,
  signal?: AbortSignal,
) {
  const stats = await measure(source, target, signal);
  const { integratedLufs, truePeakDbtp, loudnessRange } = stats.loudness;
  const { threshold, offset } = stats;
  if (
    integratedLufs === null ||
    truePeakDbtp === null ||
    integratedLufs <= -69.9
  )
    return { path: source, stats, method: 'none' as const };
  const delta = target.integratedLufs - integratedLufs;
  const linear =
    delta + truePeakDbtp <= target.truePeakDbtp &&
    loudnessRange <= target.loudnessRange;
  // FFmpeg switches to dynamic mode for zero LRA, including short clips. A
  // static measured gain preserves those clips if the measured peak permits it.
  const method = linear ? 'linear' : 'dynamic';
  const dynamic =
    normalizationOptions(target) +
    `:measured_I=${clamp(integratedLufs, -99, 0)}:measured_LRA=${loudnessRange}:measured_TP=${clamp(truePeakDbtp, -99, 99)}:measured_thresh=${clamp(threshold ?? -70, -99, 0)}:linear=false`;
  const render = (path: string, filter: string) =>
    renderAudioFile(
      [
        '-i',
        source,
        '-af',
        filter,
        '-ar',
        String(sampleRate),
        '-c:a',
        'pcm_f32le',
      ],
      path,
      signal,
    );
  const boost = clamp(offset ?? 0, -99, 99);
  await render(
    destination,
    linear
      ? `volume=${delta}dB:precision=double`
      : `${dynamic}:offset=${boost}`,
  );
  // Peak-constrained masters can miss the target predicted by the first pass.
  // Correct the pre-limiter gain once and keep the closer measured result.
  if (!linear) {
    const delivered = (await measure(destination, target, signal)).loudness
      .integratedLufs;
    if (
      delivered !== null &&
      Math.abs(target.integratedLufs - delivered) > 0.75
    ) {
      const correction = target.integratedLufs - delivered;
      const candidate = destination.replace(/\.wav$/, '-adjusted.wav');
      await render(
        candidate,
        `${dynamic}:offset=${clamp(boost + correction * 1.6, -99, 99)}`,
      );
      const adjusted = (await measure(candidate, target, signal)).loudness
        .integratedLufs;
      if (
        adjusted !== null &&
        Math.abs(target.integratedLufs - adjusted) < Math.abs(correction)
      ) {
        await rm(destination, { force: true });
        return { path: candidate, stats, method } as const;
      }
      await rm(candidate, { force: true });
    }
  }
  return { path: destination, stats, method } as const;
}

export async function masterAudioMix(
  options: RenderControls,
  settings: ProfessionalMix['delivery'],
  folder: string,
  { base, from, to }: { base: number; from: number; to: number },
  warnings: string[],
  render: (
    path: string,
    kind: 'wet' | 'dry',
    rate: number,
    channels: number,
  ) => Promise<void>,
  explicitMaster?: MasterTarget,
) {
  const { signal } = options;
  const rate = options.audioSampleRate ?? 48000;
  const channels = options.audioChannels ?? 2;
  const delivery = settings ?? { preset: 'web' };
  const defaults = deliveryTargets[delivery.preset];
  const target = {
    integratedLufs: delivery.integratedLufs ?? defaults.integratedLufs,
    truePeakDbtp: delivery.truePeakDbtp ?? defaults.truePeakDbtp,
    loudnessRange: delivery.loudnessRange ?? defaults.loudnessRange,
  };
  const working = {
    ...target,
    truePeakDbtp: Math.max(-9, target.truePeakDbtp - 0.55),
  };
  const wet = join(folder, 'wet.wav');
  await render(wet, 'wet', rate, channels);
  if (explicitMaster && options.audioComparison !== 'before')
    return deliverMasterRange(
      wet,
      folder,
      explicitMaster,
      options,
      { base, from, to },
      warnings,
    );
  const after = await normalize(
    wet,
    join(folder, 'after.wav'),
    working,
    rate,
    signal,
  );
  // Do loudness matching and gain staging for the full composition before trimming.
  const comparison = options.audioComparison ?? 'after';
  let selected = after;
  if (comparison === 'before') {
    const dry = join(folder, 'dry.wav');
    await render(dry, 'dry', rate, channels);
    const measured = (await measure(after.path, working, signal)).loudness
      .integratedLufs;
    selected = await normalize(
      dry,
      join(folder, 'before.wav'),
      {
        ...working,
        integratedLufs:
          measured === null ? working.integratedLufs : clamp(measured, -70, -5),
        loudnessRange: 50,
      },
      rate,
      signal,
    );
    if (measured !== null) {
      const actual = (await measure(selected.path, working, signal)).loudness
        .integratedLufs;
      if (actual === null || Math.abs(actual - measured) > 1)
        warnings.push(
          'The comparison could not fully match loudness within the delivery peak ceiling.',
        );
    }
  }

  let path: string;
  let output: LoudnessMeasurement;
  let trim = 0;
  const start = Math.round((from * rate) / 48000);
  const end = Math.round((to * rate) / 48000);
  for (let attempt = 0; ; attempt++) {
    path = join(folder, `master-${attempt}.m4a`);
    const filter = `volume=${-trim}dB,apad,atrim=start_sample=${start}:end_sample=${end},asettb=1/${rate},asetpts=N`;
    await renderAudioFile(
      [
        '-i',
        selected.path,
        '-af',
        filter,
        '-map_metadata',
        '-1',
        ...aacEncoderArguments(options),
      ],
      path,
      signal,
    );
    output = (await measure(path, target, signal)).loudness;
    const over = (output.truePeakDbtp ?? -Infinity) - target.truePeakDbtp;
    if (over <= 0) break;
    if (attempt >= 3)
      throw new MediaError(
        'AAC audio could not pass the configured true-peak ceiling.',
      );
    trim += over + 0.25;
  }
  if (comparison === 'after' && from === 0 && to >= base) {
    if (
      output.integratedLufs !== null &&
      Math.abs(output.integratedLufs - target.integratedLufs) > 1
    )
      warnings.push(
        'Output loudness differs from the target by more than 1 LU. Check the measured result and delivery settings.',
      );
    if (output.loudnessRange > target.loudnessRange + 1)
      warnings.push(
        'Output loudness range exceeds the target by more than 1 LU.',
      );
  }
  const report: Omit<AudioMixReport, 'automation'> = {
    input: selected.stats.loudness,
    output,
    target,
    comparison,
    normalization: selected.method,
    warnings,
  };
  return { path, report };
}
