import { nativeKernels } from './native-kernels.js';
import { probeRecipeMedia, recipeInputArguments } from './probe.js';
import type { MediaStream } from './probe.js';
import {
  quietFfmpeg,
  checkRenderSignal,
  MediaError,
  runMediaTool,
} from './process.js';
import {
  assertSourceIdentity,
  findSourceChange,
  sourceIdentity,
} from './source-integrity.js';

interface AudioTime {
  numerator: number;
  denominator: number;
}

export type DecodedAudioCheck = { start: AudioTime; end: AudioTime } & (
  | { type: 'level'; minPeakDbfs: number; maxPeakDbfs: number }
  | { type: 'silence'; peakDbfs: number }
  | {
      type: 'match';
      reference: string;
      sourceStart: AudioTime;
      minimumCorrelation: number;
      timingToleranceMs: number;
      searchMs: number;
    }
);

const stage = 'decoded export audio verification';
const maxPcmBytes = 64 * 1024 * 1024;
const seconds = ({ numerator, denominator }: AudioTime) =>
  numerator / denominator;
const dbfs = (amplitude: number) =>
  amplitude > 0 ? 20 * Math.log10(amplitude) : null;

function sampleAt(time: AudioTime, rate: number) {
  const scale = BigInt(time.denominator);
  return Number(
    (2n * BigInt(time.numerator) * BigInt(rate) + scale) / (2n * scale),
  );
}

async function openAudio(path: string, signal: AbortSignal) {
  const identity = sourceIdentity(path);
  const checkSource = () => {
    checkRenderSignal(signal);
    assertSourceIdentity(path, identity, stage);
  };
  const media = await probeRecipeMedia(path, signal).finally(checkSource);
  return {
    path,
    audio: media.audio,
    origin:
      media.video?.startTimeSeconds ??
      media.audio?.startTimeSeconds ??
      media.startTimeSeconds ??
      0,
    checkSource,
  };
}

type AudioInput = Awaited<ReturnType<typeof openAudio>> & {
  audio: MediaStream;
};

function audioEnd(input: AudioInput, rate: number) {
  const { startTimeSeconds, durationSeconds } = input.audio;
  return durationSeconds === null
    ? Infinity
    : Math.round(((startTimeSeconds ?? input.origin) + durationSeconds) * rate);
}

async function decodeWindow(
  input: AudioInput,
  start: number,
  count: number,
  rate: number,
  mono: boolean,
  signal: AbortSignal,
) {
  const channels = mono ? 1 : input.audio.channels!;
  const bytes = count * channels * Float32Array.BYTES_PER_ELEMENT;
  // first_pts uses the input rate. A whole-second anchor represents the same
  // presentation time on both grids, including for negative source starts.
  const anchorSeconds = Math.min(0, Math.floor(start / rate));
  const inputRate = input.audio.sampleRate ?? rate;
  const inputAnchor = anchorSeconds * inputRate;
  const [timeNumerator = 0, timeDenominator = 1] =
    input.audio.timeBase?.split('/').map(Number) ?? [];
  const tickSeconds = timeNumerator / timeDenominator;
  // Ignore timestamp rounding in coarser containers without masking a full
  // timestamp tick. A sample-clock stream can report one-sample shifts exactly.
  const timestampTolerance = tickSeconds > 1 / inputRate ? tickSeconds / 2 : 0;
  const firstSample = start - anchorSeconds * rate;
  const endSample = firstSample + count;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(inputAnchor) ||
    !Number.isSafeInteger(endSample)
  )
    throw new MediaError(
      'Audio check time exceeds the addressable sample grid.',
    );
  if (bytes > maxPcmBytes)
    throw new MediaError(
      'Audio check exceeds 64 MiB of decoded samples. Split it into shorter ranges.',
    );
  input.checkSource();
  const pcm = await runMediaTool(
    'ffmpeg',
    [
      ...quietFfmpeg,
      '-xerror',
      '-copyts',
      ...recipeInputArguments(),
      '-i',
      input.path,
      '-map',
      '0:' + input.audio.index,
      // Honor the demuxed timestamps and decoder AAC skip samples. Trim only
      // after aligning and resampling, using sample counts on the output grid.
      '-af',
      'aresample=' +
        rate +
        ':async=1:min_hard_comp=0:min_comp=' +
        timestampTolerance +
        ':first_pts=' +
        inputAnchor +
        (mono ? ':out_chlayout=mono' : '') +
        ',atrim=start_sample=' +
        firstSample +
        ':end_sample=' +
        endSample,
      '-c:a',
      'pcm_f32le',
      '-f',
      'f32le',
      'pipe:1',
    ],
    Math.max(bytes, 1024 * 1024),
    undefined,
    { signal, stage },
  ).finally(input.checkSource);
  if (pcm.length > bytes || pcm.length % (4 * channels))
    throw new MediaError('The decoded audio sample window is malformed.');
  return new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4);
}

export async function decodeComparisonReference(
  path: string,
  start: number,
  end: number | undefined,
  maxBytes: number,
  signal: AbortSignal,
) {
  const identity = sourceIdentity(path);
  const check = () => {
    checkRenderSignal(signal);
    assertSourceIdentity(path, identity, 'comparison reference');
  };
  const media = await probeRecipeMedia(path, signal).finally(check);
  const audio = media.audio;
  if (
    !audio ||
    media.formatName !== 'wav' ||
    !audio.codec?.startsWith('pcm_') ||
    audio.durationSeconds == null
  )
    throw new MediaError(
      'UNSUPPORTED: Reference requires a local PCM WAV with known duration.',
    );
  const count = Math.round(audio.durationSeconds * 48000);
  const stop = end ?? count;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(stop) ||
    start < 0 ||
    start >= stop ||
    stop > count
  )
    throw new MediaError(
      'INVALID_REQUEST: Reference range falls outside the recording.',
    );
  if (count * 8 > Math.min(maxBytes, maxPcmBytes))
    throw new MediaError('BUDGET: Reference exceeds decoded memory allowance.');
  const { pcm } = await decodeQualityAsset(path, count, false, signal).finally(
    check,
  );
  return {
    pcm: pcm.subarray(start * 2, stop * 2),
    startSample: start,
    endSample: stop,
    totalSamples: count,
  };
}

// Quality assets are standalone renders of the exact requested half-open scope.
// Decode the entire stream without timestamp compensation, padding or resampling.
export async function decodeQualityAsset(
  path: string,
  count: number,
  delivery: boolean,
  signal: AbortSignal,
) {
  const bytes = count * 8;
  if (!Number.isSafeInteger(count) || count <= 0 || bytes > maxPcmBytes)
    throw new MediaError(
      'BUDGET: Quality requires a positive scope of at most 64 MiB per decoded stream.',
    );
  const identity = sourceIdentity(path);
  const check = () => {
    checkRenderSignal(signal);
    assertSourceIdentity(path, identity, 'quality decode');
  };
  const media = await probeRecipeMedia(path, signal).finally(check);
  const { audio, video } = media;
  if (
    !audio ||
    media.streams.filter((s) => s.type === 'audio').length !== 1 ||
    media.streams.filter((s) => s.type === 'video').length > 1
  )
    throw new MediaError(
      'CORRUPT_OUTPUT: Expected exactly one unambiguous audio stream.',
    );
  if (
    audio.channels !== 2 ||
    audio.sampleRate !== 48000 ||
    (audio.channelLayout &&
      audio.channelLayout !== 'stereo' &&
      audio.channelLayout !== 'unknown')
  )
    throw new MediaError('LAYOUT_MISMATCH: Expected stereo at 48000 Hz.');
  if (
    !delivery &&
    (!audio.codec?.startsWith('pcm_') || video || media.formatName !== 'wav')
  )
    throw new MediaError('CORRUPT_OUTPUT: Expected an uncompressed PCM WAV.');
  const start =
    audio.startTimeSeconds ?? (media.formatName === 'wav' ? 0 : null);
  if (start === null || Math.round(start * 48000) !== 0)
    throw new MediaError('MISALIGNED: Audio must start at scope origin.');
  if (
    audio.durationSeconds === null ||
    Math.round(audio.durationSeconds * 48000) !== count
  )
    throw new MediaError(
      'PARTIAL_OUTPUT: Declared audio duration differs from the requested sample count.',
    );
  const pictureSyncSamples =
    video?.startTimeSeconds == null
      ? null
      : Math.round((start - video.startTimeSeconds) * 48000);
  if (
    video &&
    (pictureSyncSamples !== 0 ||
      video.durationSeconds === null ||
      Math.round(video.durationSeconds * 48000) !== count)
  )
    throw new MediaError(
      'SYNC_ERROR: Picture and audio presentation bounds must match the requested range.',
    );
  const padding = delivery && audio.codec === 'aac' ? 1023 : 0;
  const raw = await runMediaTool(
    'ffmpeg',
    [
      ...quietFfmpeg,
      '-xerror',
      '-copyts',
      ...recipeInputArguments(),
      '-i',
      path,
      '-map',
      '0:' + audio.index,
      '-c:a',
      'pcm_f32le',
      '-f',
      'f32le',
      'pipe:1',
    ],
    Math.max(bytes + padding * 8, 1024 * 1024),
    undefined,
    { signal, stage: 'quality decode' },
  ).finally(check);
  if (raw.length % 8 || raw.length < bytes || raw.length > bytes + padding * 8)
    throw new MediaError(
      'PARTIAL_OUTPUT: Actual decoded length differs from the requested range.',
    );
  // AAC decoders may return the unused suffix of the final 1024-sample access unit.
  // Only discard that suffix after verifying the exact presentation duration above.
  const pcm = new Float32Array(raw.buffer, raw.byteOffset, count * 2);
  if (!pcm.every(Number.isFinite))
    throw new MediaError('CORRUPT_OUTPUT: Non-finite audio samples.');
  return {
    pcm,
    pictureSyncSamples,
    hasPicture: Boolean(video),
    trailingPaddingSamples: raw.length / 8 - count,
  };
}

function measureChannelPeaks(samples: Float32Array, channels: number) {
  const peaks = Array<number>(channels).fill(0);
  for (let i = 0; i < samples.length; i++) {
    const amplitude = Math.abs(samples[i]!);
    if (!Number.isFinite(amplitude))
      throw new MediaError('The decoded audio contains invalid samples.');
    const channel = i % channels;
    peaks[channel] = Math.max(peaks[channel]!, amplitude);
  }
  return peaks.map((peak, index) => ({
    channel: index + 1,
    peak,
    peakDbfs: dbfs(peak),
  }));
}

export async function verifyDecodedAudio(
  file: string,
  checks: readonly DecodedAudioCheck[],
  signal: AbortSignal,
  pictureEndSeconds?: number,
) {
  const references = new Map<string, ReturnType<typeof openAudio>>();
  function readReference(path: string) {
    let input = references.get(path);
    if (!input) {
      input = openAudio(path, signal);
      references.set(path, input);
    }
    return input;
  }
  const errorMessage = (error: unknown) => {
    checkRenderSignal(signal);
    if (findSourceChange(error)) throw error;
    return error instanceof Error ? error.message : String(error);
  };
  const exported = await openAudio(file, signal).then(
    (input) => ({ input }),
    (error: unknown) => ({ message: errorMessage(error) }),
  );
  const audio = 'input' in exported ? exported.input.audio : null;
  const input =
    audio && 'input' in exported ? { ...exported.input, audio } : undefined;
  const rate = audio?.sampleRate ?? null;
  const channels = audio?.channels ?? null;
  const limit = Math.min(
    input && rate ? audioEnd(input, rate) : Infinity,
    pictureEndSeconds !== undefined && rate
      ? Math.round(pictureEndSeconds * rate)
      : Infinity,
  );

  async function verifyRange(check: DecodedAudioCheck) {
    checkRenderSignal(signal);
    const base = {
      type: check.type,
      startSeconds: seconds(check.start),
      endSeconds: seconds(check.end),
      ...(check.type === 'silence'
        ? { thresholdDbfs: check.peakDbfs }
        : check.type === 'level'
          ? { minPeakDbfs: check.minPeakDbfs, maxPeakDbfs: check.maxPeakDbfs }
          : {
              reference: check.reference,
              sourceStartSeconds: seconds(check.sourceStart),
              minimumCorrelation: check.minimumCorrelation,
              timingToleranceMs: check.timingToleranceMs,
              searchMs: check.searchMs,
            }),
    };
    const fail = (reason: string, message?: string) => ({
      ...base,
      reason,
      passed: false,
      ...(message && { message }),
      ...(check.type === 'match' && {
        offsetSamples: null,
        offsetMilliseconds: null,
        signalMatched: false,
        matchedWithinTolerance: false,
      }),
    });
    if ('message' in exported)
      return fail('export-audio-unreadable', exported.message);
    if (!input || !rate || !channels)
      return fail('export-audio-stream-unavailable');

    const start = sampleAt(check.start, rate);
    const end = sampleAt(check.end, rate);
    const count = end - start;
    if (!Number.isSafeInteger(end) || count <= 0 || end > limit)
      return fail('export-audio-range-unavailable');

    if (check.type !== 'match') {
      try {
        const pcm = await decodeWindow(
          input,
          start,
          count,
          rate,
          false,
          signal,
        );
        if (pcm.length !== count * channels)
          return fail('export-audio-range-unavailable');
        const channelPeaks = measureChannelPeaks(pcm, channels);
        if (check.type === 'level') {
          const peak = Math.max(...channelPeaks.map((channel) => channel.peak));
          const reason =
            peak < 10 ** (check.minPeakDbfs / 20)
              ? 'signal-below-floor'
              : peak >= 10 ** (check.maxPeakDbfs / 20)
                ? 'sample-peak-at-or-above-ceiling'
                : 'level-within-range';
          return {
            ...base,
            passed: reason === 'level-within-range',
            reason,
            channelPeaks,
          };
        }
        const threshold = 10 ** (check.peakDbfs / 20);
        const passed = channelPeaks.every(({ peak }) => peak <= threshold);
        return {
          ...base,
          passed,
          reason: passed
            ? 'silence-within-threshold'
            : 'silence-threshold-exceeded',
          channelPeaks,
        };
      } catch (error) {
        return fail('export-audio-decode-failed', errorMessage(error));
      }
    }

    let reference: Float32Array;
    try {
      const source = await readReference(check.reference);
      if (!source.audio) return fail('reference-audio-stream-unavailable');
      const referenceInput = { ...source, audio: source.audio };
      const from =
        Math.round(source.origin * rate) + sampleAt(check.sourceStart, rate);
      if (from + count > audioEnd(referenceInput, rate))
        return fail('reference-audio-range-unavailable');
      reference = await decodeWindow(
        referenceInput,
        from,
        count,
        rate,
        true,
        signal,
      );
      if (reference.length !== count)
        return fail('reference-audio-range-unavailable');
    } catch (error) {
      return fail('reference-audio-decode-failed', errorMessage(error));
    }

    const search = Math.floor((check.searchMs * rate) / 1000);
    const first = Math.max(0, start - search);
    const last = Math.min(limit, end + search);
    try {
      const pcm = await decodeWindow(
        input,
        first,
        last - first,
        rate,
        true,
        signal,
      );
      if (pcm.length < end - first)
        return fail('export-audio-range-unavailable');
      const match = nativeKernels().matchAudioSamples(
        reference,
        pcm,
        start - first,
      );
      const correlation = match.correlation ?? null;
      const signalMatched =
        correlation !== null && correlation >= check.minimumCorrelation;
      const offsetSamples =
        signalMatched && match.start != null
          ? first + match.start - start
          : null;
      const offsetMilliseconds =
        offsetSamples === null ? null : (offsetSamples * 1000) / rate;
      const passed =
        offsetMilliseconds !== null &&
        Math.abs(offsetMilliseconds) <= check.timingToleranceMs;
      const referenceRmsDbfs = dbfs(match.referenceRms);
      const maxExportRmsDbfs = dbfs(match.maxCandidateRms);
      return {
        ...base,
        passed,
        reason: passed
          ? 'passage-matched'
          : signalMatched
            ? 'passage-timing-shift'
            : (referenceRmsDbfs ?? -Infinity) < -60
              ? 'reference-signal-too-quiet'
              : (maxExportRmsDbfs ?? -Infinity) < -60
                ? 'passage-signal-missing'
                : 'passage-signal-mismatch',
        correlation,
        referenceRmsDbfs,
        maxExportRmsDbfs,
        offsetSamples,
        offsetMilliseconds,
        signalMatched,
        matchedWithinTolerance: passed,
      };
    } catch (error) {
      return fail('export-audio-comparison-failed', errorMessage(error));
    }
  }

  const results = [];
  for (const check of checks) results.push(await verifyRange(check));
  if ('input' in exported) exported.input.checkSource();
  return {
    passed: results.every(({ passed }) => passed),
    sampleRate: rate,
    streamIndex: audio?.index ?? null,
    channels,
    results,
  };
}
