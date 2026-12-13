type Key = { sample: number; db: number };

export type VocalDucking = {
  depthDb?: number | undefined;
  attackMs?: number | undefined;
  holdMs?: number | undefined;
  releaseMs?: number | undefined;
};

/** Measure the aligned, post-fader vocal sum in 10 ms stereo windows. */
export function vocalActivity(pcm: Float32Array, settings?: VocalDucking) {
  if (pcm.length % 2)
    throw new Error('UNSUPPORTED_LAYOUT: Expected interleaved stereo.');
  const depth = settings?.depthDb ?? 6;
  const attack = (settings?.attackMs ?? 80) * 48;
  const hold = (settings?.holdMs ?? 200) * 48;
  const release = (settings?.releaseMs ?? 400) * 48;
  if (
    ![depth, attack, hold, release].every(
      (value) => Number.isFinite(value) && value >= 0,
    )
  )
    throw new Error('Invalid vocal ducking settings.');
  const activity: {
    startSample: number;
    endSample: number;
    rmsDbfs: number;
  }[] = [];
  const duckingCurve: Key[] = [];
  let gain = 0,
    heldUntil = 0,
    target = 0;
  function key(sample: number) {
    const last = duckingCurve.at(-1);
    if (last?.sample === sample) {
      last.db = gain;
      return;
    }
    if (last?.db === gain && duckingCurve.at(-2)?.db === gain)
      last.sample = sample;
    else duckingCurve.push({ sample, db: gain });
  }
  function advance(start: number, end: number, goal: number) {
    if (end <= start) return;
    const duration = goal < gain ? attack : release;
    const distance = Math.abs(goal - gain);
    const step = duration ? (depth * (end - start)) / duration : distance;
    if (step >= distance) {
      gain = goal;
      if (distance && depth)
        key(
          Math.min(
            end,
            start + Math.max(1, Math.round((duration * distance) / depth)),
          ),
        );
    } else gain += Math.sign(goal - gain) * step;
    key(end);
  }
  if (settings) key(0);
  for (let start = 0; start < pcm.length / 2; start += 480) {
    const end = Math.min(start + 480, pcm.length / 2);
    let energy = 0;
    for (let i = start * 2; i < end * 2; i++) energy += pcm[i]! ** 2;
    if (!Number.isFinite(energy)) throw new Error('Invalid vocal PCM.');
    const rmsDbfs =
      10 * Math.log10(Math.max(1e-15, energy / (2 * (end - start))));
    const weight = Math.max(0, Math.min(1, (rmsDbfs + 52) / 24));
    if (weight > 0) {
      const last = activity.at(-1);
      if (last?.endSample === start) {
        const combined =
          (10 ** (last.rmsDbfs / 10) * (start - last.startSample) +
            energy / 2) /
          (end - last.startSample);
        last.rmsDbfs = 10 * Math.log10(combined);
        last.endSample = end;
      } else activity.push({ startSample: start, endSample: end, rmsDbfs });
    }
    if (!settings) continue;
    if (weight > 0) {
      target = -depth * weight;
      heldUntil = end + Math.round(hold);
      advance(start, end, target);
    } else {
      const boundary = Math.max(start, Math.min(end, heldUntil));
      advance(start, boundary, gain);
      advance(boundary, end, 0);
    }
  }
  return { activity, duckingCurve };
}

/** Apply a route's authored gain on the absolute timeline before its effects. */
export function vocalFader(
  route: {
    automation?: readonly Key[] | undefined;
    gainDb?: number | undefined;
    offsetSamples?: number | undefined;
  },
  start: number,
) {
  const expression = vocalGainExpression(
    route.automation ?? [],
    route.gainDb ?? 0,
    start + (route.offsetSamples ?? 0),
  );
  return `aeval='val(0)*${expression}|val(1)*${expression}':c=stereo`;
}

/** A positive offset delays only the audio. Trim negative project time after processing. */
export function vocalAlignment(start: number, offset: number) {
  const aligned = start + offset;
  if (![start, offset, aligned].every(Number.isSafeInteger))
    throw new Error('Invalid audio offset.');
  return aligned < 0
    ? `atrim=start_sample=${-aligned},asettb=1/48000,asetpts=N`
    : `adelay=${aligned}S:all=1`;
}

/** Absolute 48 kHz clock. Balanced branches keep FFmpeg expression depth bounded. */
export function vocalGainExpression(
  keys: readonly Key[],
  gainDb: number,
  origin = 0,
) {
  if (
    !Number.isSafeInteger(origin) ||
    !Number.isFinite(gainDb) ||
    gainDb < -96 ||
    gainDb > 24 ||
    keys.some(
      (key, index) =>
        !Number.isSafeInteger(key.sample) ||
        key.sample < 0 ||
        (index > 0 && key.sample <= keys[index - 1]!.sample) ||
        !Number.isFinite(key.db) ||
        key.db < -96 ||
        key.db > 24,
    )
  )
    throw new Error(
      'INVALID_AUTOMATION: Expected increasing timeline samples and gains in -96..24 dB.',
    );
  const clock = `(n+(${origin}))`;
  function segment(lo: number, hi: number): string {
    if (lo === hi) {
      const a = keys[lo - 1],
        b = keys[lo];
      if (!a) return String(b?.db ?? 0);
      if (!b) return String(a.db);
      return `(${a.db}+(${b.db - a.db})*(${clock}-${a.sample})/${b.sample - a.sample})`;
    }
    const mid = Math.floor((lo + hi) / 2);
    return `if(lt(${clock},${keys[mid]!.sample}),${segment(lo, mid)},${segment(mid + 1, hi)})`;
  }
  return `pow(10,(${gainDb}+${segment(0, keys.length)})/20)`;
}

export function vocalPlacement(pan: number, mono: boolean) {
  // FFmpeg's mono to stereo conversion already applies -3.01 dB per channel.
  if (!Number.isFinite(pan) || Math.abs(pan) > 1)
    throw new Error('Invalid route pan.');
  const angle = ((pan + 1) * Math.PI) / 4;
  const left = mono ? Math.SQRT2 * Math.cos(angle) : Math.min(1, 1 - pan);
  const right = mono ? Math.SQRT2 * Math.sin(angle) : Math.min(1, 1 + pan);
  return `pan=stereo|c0=${pan === 1 ? 0 : left}*c0|c1=${pan === -1 ? 0 : right}*c1`;
}

/** Apply a measured full-timeline curve to a stereo range without resetting its envelope. */
export function applyVocalDucking(
  pcm: Float32Array,
  curve: readonly Key[],
  startSample = 0,
) {
  if (pcm.length % 2)
    throw new Error('UNSUPPORTED_LAYOUT: Expected interleaved stereo.');
  if (
    !Number.isSafeInteger(startSample) ||
    startSample < 0 ||
    !Number.isSafeInteger(startSample + pcm.length / 2)
  )
    throw new Error('INVALID_AUTOMATION: Invalid range origin.');
  let previous = -1;
  for (const key of curve) {
    if (
      !Number.isSafeInteger(key.sample) ||
      key.sample <= previous ||
      !Number.isFinite(key.db) ||
      key.db > 0 ||
      key.db < -96
    )
      throw new Error('INVALID_AUTOMATION: Invalid ducking curve.');
    previous = key.sample;
  }
  const output = new Float32Array(pcm.length);
  let position = 0;
  for (let i = 0; i < pcm.length; i += 2) {
    const sample = startSample + i / 2;
    while (position < curve.length && curve[position]!.sample <= sample)
      position++;
    const left = curve[position - 1],
      right = curve[position];
    const db =
      left && right
        ? left.db +
          ((right.db - left.db) * (sample - left.sample)) /
            (right.sample - left.sample)
        : (left?.db ?? right?.db ?? 0);
    const multiplier = 10 ** (db / 20);
    if (!Number.isFinite(pcm[i]) || !Number.isFinite(pcm[i + 1]))
      throw new Error('Invalid accompaniment PCM.');
    output[i] = pcm[i]! * multiplier;
    output[i + 1] = pcm[i + 1]! * multiplier;
  }
  return output;
}

/** Four phases including the original samples. Zero-pad the project edges. */
export function vocalTruePeak(pcm: Float32Array, signal?: AbortSignal) {
  if (pcm.length % 2)
    throw new Error('UNSUPPORTED_LAYOUT: Expected interleaved stereo.');
  const phases = [0.25, 0.5, 0.75].map((fraction) => {
    const taps = Array.from({ length: 16 }, (_, i) => {
      const x = Math.PI * (i - 7 - fraction);
      return (Math.sin(x) / x) * (0.5 + 0.5 * Math.cos(x / 8));
    });
    const sum = taps.reduce((a, b) => a + b, 0);
    return taps.map((tap) => tap / sum);
  });
  let peak = 0;
  for (let frame = -1; frame < pcm.length / 2; frame++) {
    if ((frame & 16383) === 0) signal?.throwIfAborted();
    const base = frame * 2;
    peak = Math.max(
      peak,
      Math.abs(pcm[base] ?? 0),
      Math.abs(pcm[base + 1] ?? 0),
    );
    for (const taps of phases) {
      let left = 0,
        right = 0;
      for (let i = 0; i < taps.length; i++) {
        const offset = base + 2 * (i - 7);
        left += (pcm[offset] ?? 0) * taps[i]!;
        right += (pcm[offset + 1] ?? 0) * taps[i]!;
      }
      peak = Math.max(peak, Math.abs(left), Math.abs(right));
    }
  }
  if (!Number.isFinite(peak)) throw new Error('Invalid stereo PCM.');
  return peak ? 20 * Math.log10(peak) : null;
}

export function measureVocalHeadroom(
  pcm: Float32Array,
  headroomDb: number,
  signal?: AbortSignal,
) {
  if (!Number.isFinite(headroomDb) || headroomDb < 0 || headroomDb > 12)
    throw new Error('INVALID_REQUEST: headroomDb');
  const stats = vocalStereoStats(pcm);
  const beforeTrimDbtp = vocalTruePeak(pcm, signal);
  const appliedTrimDb =
    beforeTrimDbtp === null ? 0 : Math.min(0, -headroomDb - beforeTrimDbtp);
  return {
    ...stats,
    headroomDb,
    beforeTrimDbtp,
    appliedTrimDb,
    truePeakDbtp:
      beforeTrimDbtp === null ? null : beforeTrimDbtp + appliedTrimDb,
    samplePeakDbfs:
      stats.samplePeakDbfs === null
        ? null
        : stats.samplePeakDbfs + appliedTrimDb,
    warnings:
      appliedTrimDb < 0
        ? [...stats.warnings, 'HEADROOM_LIMIT']
        : stats.warnings,
  };
}

export function vocalStereoStats(pcm: Float32Array) {
  if (pcm.length % 2)
    throw new Error('UNSUPPORTED_LAYOUT: Expected interleaved stereo.');
  let ll = 0,
    rr = 0,
    lr = 0,
    peak = 0;
  for (let i = 0; i < pcm.length; i += 2) {
    const l = pcm[i]!,
      r = pcm[i + 1]!;
    ll += l * l;
    rr += r * r;
    lr += l * r;
    peak = Math.max(peak, Math.abs(l), Math.abs(r));
  }
  if (!Number.isFinite(ll + rr)) throw new Error('Invalid stereo PCM');
  const stereoCorrelation =
    ll && rr ? Math.max(-1, Math.min(1, lr / Math.sqrt(ll * rr))) : null;
  const monoLossDb =
    ll + rr
      ? -10 *
        Math.log10(
          Math.max(1e-15, Math.min(1, (ll + rr + 2 * lr) / (2 * (ll + rr)))),
        )
      : null;
  return {
    stereoCorrelation,
    monoLossDb,
    samplePeakDbfs: peak ? 20 * Math.log10(peak) : null,
    warnings:
      monoLossDb !== null && monoLossDb >= 6 ? ['MONO_CANCELLATION'] : [],
  };
}
