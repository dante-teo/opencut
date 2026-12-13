// Interleaved stereo on the render clock. The two BS.1770 K-weighting
// sections below are specific to 48 kHz. Keep their state across blocks.
function weighting() {
  let x1 = 0,
    x2 = 0,
    y1 = 0,
    y2 = 0,
    z1 = 0,
    z2 = 0;
  return (x: number) => {
    const y =
      1.53512485958697 * x -
      2.69169618940638 * x1 +
      1.19839281085285 * x2 +
      1.69065929318241 * y1 -
      0.73248077421585 * y2;
    const z = y - 2 * y1 + y2 + 1.99004745483398 * z1 - 0.99007225036621 * z2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    z2 = z1;
    z1 = z;
    return z;
  };
}

function percentile(values: number[], fraction: number) {
  return values.length
    ? values[Math.floor((values.length - 1) * fraction)]!
    : -120;
}
const db = (energy: number) => 10 * Math.log10(Math.max(1e-12, energy));

export function measureEnhancement(
  pcm: Float32Array,
  startSample: number,
  signal?: AbortSignal,
) {
  const left = weighting(),
    right = weighting();
  const frames = pcm.length / 2;
  const blocks: {
    sample: number;
    rmsDbfs: number;
    lufs: number;
    peakDbfs: number;
    detail: number;
    low: number;
  }[] = [];
  let prevL = 0,
    prevR = 0,
    lowL = 0,
    lowR = 0,
    peak = 0;
  const alpha = 1 - Math.exp((-2 * Math.PI * 85) / 48000);
  for (let from = 0; from < frames; from += 4800) {
    signal?.throwIfAborted();
    const end = Math.min(frames, from + 4800);
    let power = 0,
      weighted = 0,
      high = 0,
      bass = 0,
      maximum = 0;
    for (let i = from; i < end; i++) {
      const l = pcm[2 * i]!,
        r = pcm[2 * i + 1]!;
      if (!Number.isFinite(l) || !Number.isFinite(r))
        throw new Error('Invalid enhancement PCM sample.');
      maximum = Math.max(maximum, Math.abs(l), Math.abs(r));
      power += l * l + r * r;
      weighted += left(l) ** 2 + right(r) ** 2;
      high += (l - prevL) ** 2 + (r - prevR) ** 2;
      lowL += alpha * (l - lowL);
      lowR += alpha * (r - lowR);
      bass += lowL * lowL + lowR * lowR;
      prevL = l;
      prevR = r;
    }
    peak = Math.max(peak, maximum);
    blocks.push({
      sample: startSample + from,
      rmsDbfs: db(power / (2 * (end - from))),
      lufs: db(weighted / (end - from)) - 0.691,
      peakDbfs: db(maximum ** 2),
      detail: high / Math.max(1e-12, power),
      low: bass / Math.max(1e-12, power),
    });
  }
  const complete = blocks.slice(0, Math.floor(frames / 4800));
  const levels = complete.map((block) => block.rmsDbfs).sort((a, b) => a - b);
  const upper = percentile(levels, 0.9);
  const active = complete.filter(
    (block) => block.rmsDbfs >= Math.max(-55, upper - 22) && block.lufs > -60,
  );
  const quiet = complete.filter(
    (block) => block.rmsDbfs > -75 && block.rmsDbfs < upper - 13,
  );
  const floor = quiet.map((block) => block.rmsDbfs).sort((a, b) => a - b);
  const activeLevels = active.map((block) => block.lufs).sort((a, b) => a - b);
  const powers: number[] = [];
  for (let i = 3; i < complete.length; i++) {
    let sum = 0;
    for (let j = i - 3; j <= i; j++) sum += 10 ** (complete[j]!.lufs / 10);
    if (sum / 4 > 1e-7) powers.push(sum / 4);
  }
  const mean = (values: number[]) =>
    values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
  const gate = mean(powers) / 10;
  const gated = powers.filter((power) => power > gate);
  const summary = {
    startSample,
    endSample: startSample + frames,
    peakDbfs: db(peak ** 2),
    integratedLufs: gated.length ? db(mean(gated)) : null,
    activeBlocks: active.length,
    quietBlocks: quiet.length,
    activeSpreadDb:
      percentile(activeLevels, 0.85) - percentile(activeLevels, 0.15),
    medianActiveLufs: active.length ? percentile(activeLevels, 0.5) : null,
    quietDbfs: quiet.length ? percentile(floor, 0.5) : null,
    quietSpreadDb: percentile(floor, 0.8) - percentile(floor, 0.2),
    quietDetail: mean(quiet.map((block) => block.detail)),
    activeDetail: mean(active.map((block) => block.detail)),
    lowFraction: mean(active.map((block) => block.low)),
    blockSamples: 4800,
  };
  return { summary, blocks };
}

// Smooth changes over groups of at least four 100 ms blocks. Sparse groups
// get no upward correction. Use absolute timeline positions across trims.
export function enhancementLevelKeys(
  measurement: ReturnType<typeof measureEnhancement>,
  strength: number,
) {
  const { summary, blocks } = measurement;
  const keys: { sample: number; db: number }[] = [];
  const median = summary.medianActiveLufs;
  if (median === null || summary.integratedLufs === null || strength === 0)
    return keys;
  const width = Math.max(4, Math.ceil(blocks.length / 128));
  const noiseFloor =
    summary.quietBlocks >= 3 &&
    summary.quietSpreadDb < 5 &&
    summary.quietDetail > Math.max(0.08, summary.activeDetail * 1.5)
      ? (summary.quietDbfs ?? -120) + 6
      : -120;
  const floor = Math.max(-55, median - 20, noiseFloor);
  const bound = Math.min(8, 12 * strength);
  const groups: { sample: number; level: number | null }[] = [];
  for (let i = 0; i < blocks.length; i += width) {
    const group = blocks.slice(i, i + width);
    const voiced = group.filter(
      (block) =>
        block.lufs >= floor && block.sample + 4800 <= summary.endSample,
    );
    const center = group[Math.floor(group.length / 2)]!.sample;
    const levels = voiced.map((block) => block.lufs).sort((a, b) => a - b);
    groups.push({
      sample: center,
      level:
        voiced.length >= Math.max(2, group.length / 2)
          ? percentile(levels, 0.5)
          : null,
    });
  }
  const sustained = groups
    .flatMap(({ level }) => (level === null ? [] : [level]))
    .sort((a, b) => a - b);
  if (sustained.length < 2) return keys;
  const low = percentile(sustained, 0.15);
  const high = sustained[Math.ceil((sustained.length - 1) * 0.85)]!;
  if (high - low < 3) return keys;
  const reference = (low + high) / 2;
  for (const { sample, level } of groups) {
    // Cancel even the largest possible positive base gain at sparse keys.
    const correction =
      level === null
        ? -bound
        : Math.max(-12, Math.min(12, reference - level)) * strength;
    keys.push({
      sample,
      db: level === null ? correction : Math.round(correction * 100) / 100,
    });
  }
  return keys;
}
