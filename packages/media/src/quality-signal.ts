// Interleaved stereo, 48 kHz. Never shift or trim a candidate to improve its score.
export function compareQualitySignal(
  a: Float32Array,
  b: Float32Array,
  truth?: Float32Array,
  check = () => {},
) {
  if (
    !a.length ||
    a.length % 2 ||
    b.length !== a.length ||
    (truth && truth.length !== a.length)
  )
    throw new Error('PARTIAL_OUTPUT');
  const frames = a.length / 2;
  const db = (power: number) => 10 * Math.log10(Math.max(1e-15, power));
  const ratio = (xy: number, xx: number, yy: number) =>
    xx > 0 && yy > 0
      ? Math.min(1, Math.max(-1, xy / Math.sqrt(xx * yy)))
      : null;
  const inspect = (x: Float32Array) => {
    const blocks: number[] = [];
    const bands = [0, 0, 0, 0];
    const state = [0, 0, 0, 0, 0, 0];
    const coefficients = [250, 2000, 7000].map(
      (f) => 1 - Math.exp((-2 * Math.PI * f) / 48000),
    );
    let energy = 0,
      block = 0,
      clips = 0,
      flat = 0,
      peak = 0,
      jump = 0,
      left = 0,
      right = 0,
      cross = 0;
    for (let i = 0; i < x.length; i++) {
      if (!(i % 65536)) check();
      const v = x[i]!;
      if (!Number.isFinite(v)) throw new Error('CORRUPT_OUTPUT');
      const p = v * v;
      energy += p;
      block += p;
      if (i % 2) {
        right += p;
        cross += v * x[i - 1]!;
      } else left += p;
      if (Math.abs(v) >= 0.99997) clips++;
      if (i >= 4 && Math.abs(v) > 1e-5 && x[i - 2] === v && x[i - 4] === v)
        flat++;
      peak = Math.max(peak, p);
      if (i >= 2) jump = Math.max(jump, Math.abs(v - x[i - 2]!));
      let previous = 0;
      for (let j = 0; j < 3; j++) {
        const k = j * 2 + (i % 2);
        const filtered = state[k]! + coefficients[j]! * (v - state[k]!);
        state[k] = filtered;
        bands[j] = bands[j]! + (filtered - previous) ** 2;
        previous = filtered;
      }
      bands[3] = bands[3]! + (v - previous) ** 2;
      if ((i + 1) % 1920 === 0 || i + 1 === x.length) {
        blocks.push(block / ((i % 1920) + 1));
        block = 0;
      }
    }
    const sorted = [...blocks].sort((l, r) => l - r);
    const quantile = (q: number) =>
      sorted[Math.floor(q * (sorted.length - 1))]!;
    return {
      energy,
      blocks,
      bands,
      left,
      right,
      clips,
      flat,
      peak,
      jump,
      stereo: ratio(cross, left, right),
      dynamics:
        sorted.length >= 10 && energy
          ? db(quantile(0.95)) - db(quantile(0.1))
          : null,
      quiet: quantile(0.2),
      active: quantile(0.8),
    };
  };
  const x = inspect(a),
    y = inspect(b);
  const scale = y.energy ? Math.sqrt(x.energy / y.energy) : 0;
  let error = 0,
    highError = 0,
    highEnergy = 0,
    worstLoss = 0,
    lost = 0,
    active = 0;
  let quietA = 0,
    quietB = 0,
    quietCount = 0,
    attackA = 0,
    attackB = 0,
    attacks = 0;
  let left = 0,
    right = 0,
    swap = 0,
    truthA = 0,
    truthB = 0,
    truthPower = 0;
  for (let i = 0; i < a.length; i++) {
    if (!(i % 65536)) check();
    const dry = a[i]!,
      wet = b[i]!;
    const difference = dry - wet * scale;
    error += difference ** 2;
    if (i >= 2) {
      highError += (difference - (a[i - 2]! - b[i - 2]! * scale)) ** 2;
      highEnergy += (dry - a[i - 2]!) ** 2;
    }
    if (i % 2) right += dry * wet;
    else left += dry * wet;
    swap += dry * b[i ^ 1]!;
    if (truth) {
      const reference = truth[i]!;
      if (!Number.isFinite(reference)) throw new Error('CORRUPT_OUTPUT');
      truthA += reference * dry;
      truthB += reference * wet;
      truthPower += reference ** 2;
    }
  }
  for (let i = 0; i < x.blocks.length; i++) {
    const p = x.blocks[i]!,
      q = y.blocks[i]! * scale ** 2;
    if (p <= x.quiet && x.quiet < x.active * 0.1 && p > 1e-12) {
      quietA += p;
      quietB += q;
      quietCount++;
    }
    if (p > Math.max(1e-10, (x.energy / a.length) * 0.05)) {
      active++;
      worstLoss = Math.max(worstLoss, db(p) - db(q));
      if (q < p * 0.1) lost++;
      if (i && p > 4 * x.blocks[i - 1]!) {
        attackA += p - x.blocks[i - 1]!;
        attackB += Math.max(0, q - y.blocks[i - 1]! * scale ** 2);
        attacks++;
      }
    }
  }
  // Coarse coverage across the entire window, dense lags near zero. Keep the
  // same sample positions for every lag and require positive correlation.
  const radius = Math.min(1024, Math.floor(frames / 4));
  let offset = 0,
    best = -1,
    zero = -1;
  const stride = Math.max(1, Math.floor((frames - 2 * radius) / 4096));
  for (let lag = -radius; lag <= radius; lag++) {
    if (!(lag % 64)) check();
    let ab = 0,
      aa = 0,
      bb = 0;
    for (let f = radius; f < frames - radius; f += stride) {
      for (let c = 0; c < 2; c++) {
        const u = a[2 * f + c]!,
          v = b[2 * (f + lag) + c]!;
        ab += u * v;
        aa += u * u;
        bb += v * v;
      }
    }
    const score = ratio(ab, aa, bb) ?? -1;
    if (!lag) zero = score;
    if (
      score > best + 1e-10 ||
      (Math.abs(score - best) <= 1e-10 && Math.abs(lag) < Math.abs(offset))
    ) {
      best = score;
      offset = lag;
    }
  }
  const residual = x.energy && y.energy ? Math.sqrt(error / x.energy) : null;
  // Compare active windows independently so a short dropout or burst cannot hide
  // behind a large amount of unchanged audio elsewhere in the render.
  let worstActiveResidual = 0,
    worstTruthRegression = 0,
    truthBlocks = 0;
  for (let first = 0; first < a.length; first += 1920) {
    if (!(first % (1920 * 64))) check();
    const end = Math.min(first + 1920, a.length);
    let power = 0,
      change = 0,
      referencePower = 0,
      before = 0,
      after = 0;
    const referenceScale = truthPower ? Math.sqrt(x.energy / truthPower) : 0;
    for (let i = first; i < end; i++) {
      const dry = a[i]!,
        wet = b[i]! * scale;
      power += dry * dry;
      change += (dry - wet) ** 2;
      if (truth) {
        const clean = truth[i]! * referenceScale;
        referencePower += clean ** 2;
        before += (dry - clean) ** 2;
        after += (wet - clean) ** 2;
      }
    }
    const threshold =
      Math.max(1e-10, (x.energy / a.length) * 0.05) * (end - first);
    if (power > threshold)
      worstActiveResidual = Math.max(
        worstActiveResidual,
        Math.sqrt(change / power),
      );
    if (referencePower > threshold) {
      truthBlocks++;
      worstTruthRegression = Math.max(
        worstTruthRegression,
        (Math.sqrt(after) - Math.sqrt(before)) / Math.sqrt(referencePower),
      );
    }
  }
  const gainOnly = residual !== null && residual < 1e-5;
  const offsetSamples =
    frames < 64 || best < 0.55 ? null : best > zero + 1e-6 ? offset : 0;
  const spectral =
    x.energy && y.energy
      ? Math.max(
          ...x.bands.map((p, i) =>
            p > x.energy * 0.0001
              ? Math.abs(db(p) - db(y.bands[i]! * scale ** 2))
              : 0,
          ),
        )
      : null;
  const channel = [ratio(left, x.left, y.left), ratio(right, x.right, y.right)];
  const channelFailure =
    swap > left + right + Math.sqrt(x.energy * y.energy) * 0.02 ||
    channel.some((v) => v !== null && v < -0.1) ||
    [x.left, x.right].some(
      (v, i) =>
        v > x.energy * 1e-5 !== (i ? y.right : y.left) > y.energy * 1e-5,
    ) ||
    (x.stereo !== null &&
      y.stereo !== null &&
      Math.abs(x.stereo - y.stereo) > 0.4);
  const truthError = (dot: number, energy: number) => {
    const r = ratio(dot, truthPower, energy);
    return r === null ? null : Math.sqrt(Math.max(0, 2 - 2 * r));
  };
  return {
    frames,
    clips: [x.clips, y.clips],
    flat: [x.flat, y.flat],
    dynamics: [x.dynamics, y.dynamics],
    stereo: [x.stereo, y.stereo],
    channel,
    channelFailure,
    offset: offsetSamples,
    gainOnly,
    alignmentCorrelation: best < 0 ? null : best,
    zeroLagCorrelation: ratio(left + right, x.energy, y.energy),
    worstActiveResidual: active ? worstActiveResidual : null,
    worstTruthRegression:
      truthBlocks && x.energy && y.energy ? worstTruthRegression : null,
    residual,
    spectral,
    highResidual:
      highEnergy && y.energy ? Math.sqrt(highError / highEnergy) : null,
    lostFraction: active ? lost / active : null,
    worstLoss: active ? worstLoss : null,
    attackLoss: attacks && y.energy ? db(attackA) - db(attackB) : null,
    quiet:
      quietCount >= 3 && y.energy
        ? [db(quietA / quietCount), db(quietB / quietCount)]
        : [null, null],
    jump: [x.jump, y.jump * scale],
    truthError: [truthError(truthA, x.energy), truthError(truthB, y.energy)],
  };
}
