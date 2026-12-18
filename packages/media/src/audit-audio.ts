import { open, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildAudioGraph,
  planAudioSamples,
  type AudioRenderClip,
} from './audio-graph.js';
import { nativeKernels } from './native-kernels.js';
import {
  probeRecipeMedia,
  recipeInputArguments,
  type MediaMetadata,
} from './probe.js';
import { runMediaTool, quietFfmpeg } from './process.js';
import { sourceIdentity, assertSourceIdentity } from './source-integrity.js';

type Cue = AudioRenderClip & { assetId: string };
type Rate = { numerator: number; denominator: number };
const searchMs = 150;
const minimumCorrelation = 0.72;

// Compare the strongest peak to competitors outside the timing tolerance.
// A periodic waveform can score almost perfectly at several different offsets.
export function auditMatch(
  reference: Float32Array,
  pcm: Float32Array,
  expected: number,
  rate: number,
  toleranceMs: number,
) {
  const kernel = nativeKernels();
  const best = kernel.matchAudioSamples(reference, pcm, expected);
  const peak = best.start;
  // A permissive delivery tolerance must not hide distinct peaks.
  const radius = Math.max(
    1,
    Math.round((Math.min(2, toleranceMs) * rate) / 1000),
  );
  let competitor: number | null = null;
  if (peak != null) {
    const left = peak - radius,
      right = peak + radius + 1;
    for (const window of [
      pcm.subarray(0, Math.max(0, left + reference.length - 1)),
      pcm.subarray(right),
    ]) {
      if (window.length < reference.length) continue;
      const score = kernel.matchAudioSamples(reference, window, 0).correlation;
      if (score != null) competitor = Math.max(competitor ?? -1, score);
    }
  }
  const offsetSamples = peak == null ? null : peak - expected;
  const strong = (best.correlation ?? 0) >= minimumCorrelation;
  // A single possible alignment says nothing about timing, even at r=1.
  const searchable =
    expected > radius && pcm.length - reference.length - expected > radius;
  const unique =
    searchable && strong && best.correlation! - (competitor ?? -1) >= 0.08;
  return {
    ...best,
    correlation: best.correlation ?? null,
    competitor,
    searchable,
    offsetSamples,
    offsetMilliseconds:
      offsetSamples === null ? null : (offsetSamples * 1000) / rate,
    signalMatched: strong,
    confidence: unique ? 'high' : 'low',
  };
}

export async function auditAudio(
  media: MediaMetadata,
  clips: Cue[],
  frameRate: Rate,
  offset: number,
  boundaries: Map<number, number>,
  toleranceMs: number,
  signal: AbortSignal,
  progress: (stage: string, count: number) => void,
  inspectSamples?: (pcm: {
    rate: number;
    count: number;
    read: (start: number, length: number) => Promise<Float32Array>;
  }) => Promise<void>,
) {
  const audio = media.audio!;
  const rate = audio.sampleRate!;
  const origin = media.video?.startTimeSeconds ?? audio.startTimeSeconds ?? 0;
  const scratch = await mkdtemp(join(tmpdir(), 'opencut-audit-'));
  const file = join(scratch, 'delivery.f32');
  try {
    let log = '';
    // One presentation-aligned decode, scratch on disk, bounded random reads.
    const anchor = Math.round(origin * rate);
    await runMediaTool(
      'ffmpeg',
      [
        '-nostdin',
        '-hide_banner',
        '-nostats',
        '-xerror',
        '-copyts',
        ...recipeInputArguments(),
        '-i',
        media.path,
        '-map',
        '0:' + audio.index,
        '-af',
        `aresample=${rate}:async=1:min_hard_comp=0:first_pts=${anchor},asetpts=PTS-STARTPTS,silencedetect=n=-60dB:d=0.3,ebur128=peak=sample:framelog=verbose,aformat=channel_layouts=mono`,
        '-f',
        'f32le',
        file,
      ],
      4 * 1024 * 1024,
      600000,
      { signal, onDiagnostics: (s) => (log = s) },
    );
    const read = await open(file, 'r');
    try {
      const count = Math.floor((await read.stat()).size / 4);
      const samples = async (start: number, length: number) => {
        const data = new Float32Array(length);
        let done = 0;
        while (done < data.byteLength) {
          const { bytesRead } = await read.read(
            data,
            done,
            data.byteLength - done,
            start * 4 + done,
          );
          if (!bytesRead) break;
          done += bytesRead;
        }
        return data.subarray(0, done / 4);
      };
      await inspectSamples?.({ rate, count, read: samples });
      const silences = Array.from(
        log.matchAll(/silence_start: ([-.\d]+)[\s\S]*?silence_end: ([-.\d]+)/g),
        (m) => ({ start: Number(m[1]), end: Number(m[2]) }),
      );
      const measurement = (pattern: RegExp) => {
        const v = Number(log.match(pattern)?.[1]);
        return Number.isFinite(v) ? v : null;
      };
      const samplePeakDbfs = measurement(/Peak:\s+([-\d.]+) dBFS/);
      const integratedLufs = measurement(/I:\s+([-\d.]+) LUFS/);
      const jumps = new Map<number, number>();
      for (const [frame, time] of boundaries) {
        const at = Math.round(time * rate);
        if (at < 2 || at >= count) continue;
        const data = await samples(at - 2, 4);
        jumps.set(frame, Math.abs(data[2]! - data[1]!));
      }
      const windows = planAudioSamples({ audioClips: clips, frameRate });
      const inputs = new Map<string, MediaMetadata>();
      const identities = new Map<string, string | null>();
      async function stem(selected: Cue[], from: number, length: number) {
        const filters: string[] = [],
          args: string[] = [];
        let input = 0;
        const first = Math.round((from / rate + offset) * 48000);
        // A mapped excerpt may have a lead-in before project frame zero.
        const pad = Math.max(0, -first);
        const end = first + Math.ceil((length * 48000) / rate);
        await buildAudioGraph(
          { audioClips: selected, frameRate },
          {
            filters,
            windows,
            inputPathFor: (p) => p,
            readSource: async ({ path }) => {
              if (!inputs.has(path)) {
                identities.set(path, sourceIdentity(path));
                inputs.set(path, await probeRecipeMedia(path, signal));
              }
              return inputs.get(path)!;
            },
            openInput: (_, path) => {
              args.push(...recipeInputArguments(), '-i', path);
              return input++;
            },
          },
          { total: end, from: Math.max(0, first), to: end },
          {},
        );
        if (pad) filters.push('[audio]adelay=' + pad + 'S:all=1[padded]');
        const raw = await runMediaTool(
          'ffmpeg',
          [
            ...quietFfmpeg,
            '-xerror',
            ...args,
            '-filter_complex',
            filters.join(';'),
            '-map',
            pad ? '[padded]' : '[audio]',
            '-ar',
            String(rate),
            '-ac',
            '1',
            '-f',
            'f32le',
            'pipe:1',
          ],
          16 * 1024 * 1024,
          120000,
          { signal },
        );
        return new Float32Array(
          raw.buffer,
          raw.byteOffset,
          Math.min(length, raw.length / 4),
        );
      }
      const span = (clip: Cue) => {
        const w = windows(clip);
        return {
          start: Math.round((w.timelineStart / 48000 - offset) * rate),
          end: Math.round((w.timelineEnd / 48000 - offset) * rate),
        };
      };
      const cues = [];
      for (const clip of clips) {
        signal.throwIfAborted();
        progress('audio-cues', cues.length);
        const { start, end } = span(clip);
        const base = {
          ...clip,
          expectedSeconds: start / rate,
          sourceWindow: windows(clip),
          sampleRate: rate,
          toleranceMs,
          searchMs,
          minimumCorrelation,
        };
        const length = Math.min(end - start, rate * 4, count - start);
        if (
          clip.muted ||
          !clip.volume ||
          start < 0 ||
          length < rate * 0.01 ||
          clip.audioBus?.effects.length ||
          (clip.tempoRunId &&
            clips.some((c) => c !== clip && c.tempoRunId === clip.tempoRunId))
        ) {
          cues.push({
            ...base,
            status: 'skipped',
            reason:
              clip.muted || !clip.volume
                ? 'muted'
                : start < 0 || length < rate * 0.01
                  ? 'outside-or-short-window'
                  : 'shared-processing',
            confidence: 'unknown',
          });
          continue;
        }
        try {
          const search = Math.round((rate * searchMs) / 1000);
          // At a delivery edge, move the reference inward, keeping its
          // original sample offset when converting a match back to cue time.
          const margin = Math.min(
            search,
            Math.floor(length / 4),
            Math.floor((length - Math.ceil(rate * 0.01)) / 2),
          );
          const trimLeft = Math.max(0, margin - start);
          const trimRight = Math.max(0, margin - (count - start - length));
          const referenceStart = start + trimLeft;
          const referenceLength = length - trimLeft - trimRight;
          const from = Math.max(0, referenceStart - search);
          const pcm = await samples(
            from,
            Math.min(count, referenceStart + referenceLength + search) - from,
          );
          const reference = await stem([clip], referenceStart, referenceLength);
          if (reference.length < referenceLength - 1)
            throw new Error('Incomplete reference');
          const initialMatch = auditMatch(
            reference,
            pcm,
            referenceStart - from,
            rate,
            toleranceMs,
          );
          const neighbors = clips.filter(
            (c) =>
              c !== clip &&
              !c.muted &&
              c.volume &&
              span(c).start < from + pcm.length &&
              span(c).end > from,
          );
          const repeated = neighbors.some(
            (c) =>
              c.path === clip.path && Math.abs(span(c).start - start) <= search,
          );
          const safeNeighbors = neighbors.filter(
            (c) => c.clipId !== clip.clipId && c.path !== clip.path,
          );
          let secondaryError: string | undefined;
          let secondaryMatch;
          if (
            !repeated &&
            safeNeighbors.length &&
            initialMatch.confidence === 'low' &&
            initialMatch.referenceRms >= 0.001
          ) {
            try {
              const other = await stem(safeNeighbors, from, pcm.length);
              const residual = pcm.map((v, i) => v - (other[i] ?? 0));
              secondaryMatch = {
                method: 'reference-interference-reduction',
                excludedClipId: clip.clipId,
                subtractedClipIds: safeNeighbors.map((c) => c.clipId),
                ...auditMatch(
                  reference,
                  residual,
                  referenceStart - from,
                  rate,
                  toleranceMs,
                ),
              };
            } catch (e) {
              signal.throwIfAborted();
              secondaryError = String(e);
            }
          }
          const best = secondaryMatch ?? initialMatch;
          const reliable = !repeated && best.confidence === 'high';
          const ms = best.offsetMilliseconds;
          const pass = reliable && ms !== null && Math.abs(ms) <= toleranceMs;
          cues.push({
            ...base,
            referenceOffsetSamples: trimLeft,
            referenceSamples: reference.length,
            initialMatch,
            secondaryMatch,
            secondaryError,
            ...best,
            offsetSamples: reliable ? best.offsetSamples : null,
            offsetMilliseconds: reliable ? best.offsetMilliseconds : null,
            confidence: reliable ? 'high' : 'low',
            observedSeconds: reliable ? start / rate + ms! / 1000 : null,
            status: reliable ? (pass ? 'pass' : 'fail') : 'inconclusive',
            reason: repeated
              ? 'repeated-reference'
              : !best.searchable
                ? 'insufficient-search-margin'
                : !reliable
                  ? best.signalMatched
                    ? 'ambiguous-peak'
                    : 'weak-or-missing-signal'
                  : pass
                    ? secondaryMatch
                      ? 'confirmed-after-interference-reduction'
                      : 'within-tolerance'
                    : ms! > 0
                      ? 'late'
                      : 'early',
          });
        } catch (error) {
          signal.throwIfAborted();
          cues.push({
            ...base,
            status: 'inconclusive',
            reason: 'reference-unavailable',
            confidence: 'unknown',
            diagnostic: String(error),
          });
        }
      }
      for (const [path, id] of identities)
        assertSourceIdentity(path, id, 'auditing references');
      return { count, integratedLufs, samplePeakDbfs, silences, jumps, cues };
    } finally {
      await read.close();
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
