export function comparisonCopy(
  pcm: Float32Array,
  gainDb: number,
  check: () => void = () => {},
) {
  if (!pcm.length || pcm.length % 2 || !Number.isFinite(gainDb) || gainDb > 0)
    throw new RangeError('Expected stereo PCM and finite downward gain.');
  const gain = 10 ** (gainDb / 20);
  const copy = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    if (!(i % 65536)) check();
    copy[i] = pcm[i]! * gain;
    if (!Number.isFinite(copy[i]))
      throw new RangeError('Non-finite comparison PCM.');
  }
  return copy;
}

// Interleaved 48 kHz stereo. Sum channel powers independently to preserve side energy.
export function comparisonSpectrum(
  pcm: Float32Array,
  gainDb: number,
  check: () => void = () => {},
) {
  if (!pcm.length || pcm.length % 2 || !Number.isFinite(gainDb) || gainDb > 0)
    throw new RangeError('Expected stereo PCM and finite downward gain.');
  const size = 4096;
  const centersHz = [63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  const powers = centersHz.map(() => 0);
  const re = new Float64Array(size),
    im = new Float64Array(size);
  const window = Float64Array.from(
    { length: size },
    (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size),
  );
  let sum = 0,
    peak = 0,
    total = 0,
    active = 0,
    windows = 0;
  const frames = pcm.length / 2;
  const copy = gainDb === 0 ? pcm : comparisonCopy(pcm, gainDb, check);
  for (let i = 0; i < copy.length; i++) {
    if (!(i % 65536)) check();
    const x = copy[i]!;
    if (!Number.isFinite(x)) throw new RangeError('Non-finite comparison PCM.');
    peak = Math.max(peak, Math.abs(x));
    sum += x * x;
  }
  for (let start = -size / 2; start < frames; start += size / 2) {
    check();
    let energy = 0;
    for (let channel = 0; channel < 2; channel++) {
      im.fill(0);
      for (let i = 0, j = 0; i < size; i++) {
        const x = (copy[2 * (start + i) + channel] ?? 0) * window[i]!;
        re[j] = x;
        energy += x * x;
        let bit = size >> 1;
        while (j & bit) {
          j ^= bit;
          bit >>= 1;
        }
        j ^= bit;
      }
      for (let n = 2; n <= size; n *= 2) {
        const step = (-2 * Math.PI) / n,
          c = Math.cos(step),
          s = Math.sin(step);
        for (let base = 0; base < size; base += n) {
          let a = 1,
            b = 0;
          for (let i = base; i < base + n / 2; i++) {
            const j = i + n / 2;
            const r = a * re[j]! - b * im[j]!,
              q = b * re[j]! + a * im[j]!;
            re[j] = re[i]! - r;
            im[j] = im[i]! - q;
            re[i] = re[i]! + r;
            im[i] = im[i]! + q;
            const next = a * c - b * s;
            b = a * s + b * c;
            a = next;
          }
        }
      }
      for (let k = 0; k <= size / 2; k++) {
        const p =
          (re[k]! ** 2 + im[k]! ** 2) * (k === 0 || k === size / 2 ? 1 : 2);
        total += p;
        const band = Math.round(Math.log2((k * 48000) / size / 1000)) + 4;
        if (band >= 0 && band < powers.length) powers[band] = powers[band]! + p;
      }
    }
    windows++;
    if (energy > size * 1e-8) active++;
  }
  const rms = Math.sqrt(sum / copy.length);
  return {
    centersHz,
    frames,
    activeFraction: active / windows,
    octaveDb: powers.map((p) =>
      total && p > total * 1e-10 ? 10 * Math.log10(p / total) : null,
    ),
    crestDb: rms > 0 ? 20 * Math.log10(peak / rms) : null,
    rmsDbfs: rms > 0 ? 20 * Math.log10(rms) : null,
    peakDbfs: peak > 0 ? 20 * Math.log10(peak) : null,
  };
}
