import { roomEchoes } from '@opencut/shared';

export type AudioEffect = { enabled?: boolean | undefined } & (
  | {
      type: 'eq';
      frequency: number;
      db: number;
      q?: number | undefined;
      shape?: 'bell' | 'low-shelf' | 'high-shelf' | undefined;
    }
  | {
      type: 'compressor';
      threshold: number;
      ratio: number;
      attackMs?: number | undefined;
      releaseMs?: number | undefined;
      makeupDb?: number | undefined;
      detection?: 'peak' | 'rms' | undefined;
    }
  | {
      type: 'limiter';
      ceiling: number;
      attackMs?: number | undefined;
      releaseMs?: number | undefined;
    }
  | {
      type: 'de-esser';
      amount: number;
      frequency?: number | undefined;
      maximum?: number | undefined;
    }
  | {
      type: 'noise-reduction';
      reductionDb: number;
      floorDb?: number | undefined;
      adaptive?: boolean | undefined;
    }
  | {
      type: 'delay';
      timeMs: number;
      mix: number;
      repeats?: number | undefined;
      feedback?: number | undefined;
    }
  | { type: 'reverb'; mix: number; decayMs?: number | undefined }
);

const linear = (db: number) => 10 ** (db / 20);
const eqFilters = {
  bell: 'equalizer',
  'low-shelf': 'lowshelf',
  'high-shelf': 'highshelf',
} as const;

function echo(taps: readonly { timeMs: number; gain: number }[]) {
  const delays = taps.map((tap) => tap.timeMs).join('|');
  const gains = taps.map((tap) => tap.gain).join('|');
  return `aecho=1:1:${delays}:${gains}`;
}

// A seeded, damped impulse response keeps offline and range renders repeatable.
function roomReverb(id: string, decayMs: number, mix: number) {
  const samples = decayMs * 48;
  const preDelayMs = 12;
  return [
    `asplit[${id}dry][${id}in]`,
    `anoisesrc=r=48000:seed=173:d=${decayMs / 1000},lowpass=f=6500,afade=t=out:ss=0:ns=${samples}:curve=exp,adelay=${preDelayMs}[${id}ir]`,
    `[${id}in]apad=pad_len=${samples + preDelayMs * 48}[${id}pad]`,
    `[${id}pad][${id}ir]afir=irfmt=mono:irnorm=2:minp=1024:wet=${mix}[${id}wet]`,
    `[${id}dry][${id}wet]amix=inputs=2:normalize=0:duration=longest`,
  ].join(';');
}

// Labels must be unique across all clip runs and buses in one filter graph.
export function createEffectChain() {
  let ordinal = 0;
  return (effects: AudioEffect[] | undefined, count: number) => {
    const filters: string[] = [];
    const trim = `atrim=end_sample=${count}`;
    for (const effect of effects ?? []) {
      if (effect.enabled === false) continue;
      switch (effect.type) {
        case 'eq':
          filters.push(
            `${eqFilters[effect.shape ?? 'bell']}=f=${effect.frequency}:width_type=q:w=${effect.q ?? 1}:g=${effect.db}`,
          );
          break;
        case 'compressor':
          filters.push(
            `acompressor=threshold=${linear(effect.threshold)}:ratio=${effect.ratio}:attack=${effect.attackMs ?? 5}:release=${effect.releaseMs ?? 100}:makeup=${linear(effect.makeupDb ?? 0)}:detection=${effect.detection ?? 'rms'}`,
          );
          break;
        case 'limiter':
          filters.push(
            `alimiter=limit=${linear(effect.ceiling)}:level=0:latency=1:attack=${effect.attackMs ?? 5}:release=${effect.releaseMs ?? 50}`,
          );
          break;
        case 'de-esser':
          if (effect.amount)
            filters.push(
              `deesser=i=${effect.amount}:m=${effect.maximum ?? 0.5}:f=${effect.frequency ?? 0.5}`,
            );
          break;
        case 'noise-reduction':
          // Drain two 600-sample hops at 48 kHz, including partial final blocks.
          filters.push(
            'apad=pad_len=1800',
            `afftdn=nr=${effect.reductionDb}:nf=${effect.floorDb ?? -50}:tn=${effect.adaptive === false ? 0 : 1}:gs=5:nl=average`,
            `atrim=start_sample=1200:end_sample=${count + 1200}`,
            'asettb=1/48000',
            'asetpts=N',
          );
          break;
        case 'delay': {
          const { mix, timeMs, repeats = 1, feedback = 0.5 } = effect;
          if (!mix) break;
          const taps = Array.from({ length: repeats }, (_, i) => ({
            timeMs: (i + 1) * timeMs,
            gain: mix * feedback ** i,
          }));
          // FFmpeg rejects zero-gain taps, including repeats after zero feedback.
          filters.push(echo(taps.filter((tap) => tap.gain > 0)), trim);
          break;
        }
        case 'reverb': {
          const { mix, decayMs } = effect;
          if (!mix) break;
          const room = decayMs
            ? roomReverb('room' + ordinal++, decayMs, mix)
            : echo(
                roomEchoes.map(({ seconds, gain }) => ({
                  timeMs: seconds * 1000,
                  gain: gain * mix,
                })),
              );
          filters.push(room, trim);
          break;
        }
      }
    }
    return filters.length ? filters.join(',') + ',' : '';
  };
}
