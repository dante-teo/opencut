// Mechanical Foley. Render nine seconds of deterministic stereo PCM.
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
const hz = 48000,
  samples = new Float32Array(hz * 9 * 2);
let seed = 934;
const sin = (x) => Math.sin(Math.PI * 2 * x);
const env = (t, d) => (t < 0 ? 0 : Math.exp(-t / d));
const ring = (t, f, d) => (t < 0 ? 0 : env(t, d) * sin(t * f));
const hitTimes = [2.26, 3.13, 3.45, 3.77, 4.28, 5.88, 6.58];
for (let channel = 0; channel < 2; channel++) {
  const hits = hitTimes.map((time, index) => ({
    time,
    pan: (index % 2 === channel ? 1 : 0.65) * (index === 6 ? 1.55 : 1),
  }));
  let air = 0,
    low = 0,
    body = 0;
  for (let i = 0; i < samples.length / 2; i++) {
    const t = i / hz;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const n = seed / 2147483648 - 1;
    air += 0.62 * (n - air);
    body += 0.11 * (n - body);
    low += 0.012 * (n - low);
    const start = t - 6.58;
    const rev = Math.min(1, Math.max(0, (t - 3.7) / 2.62));
    const motor =
      sin(41.2 * t) +
      0.52 * sin(61.8 * t) +
      0.29 * sin(82.4 * t + channel * 0.13);
    const whine = sin(162 * t + 47 * rev ** 3 + sin(6 * t) * 0.12);
    let y = 0.085 * motor + 0.24 * low + 0.022 * whine;
    const tooth = t % 0.272;
    y +=
      (0.46 * body + 0.095 * air) *
      env(tooth, 0.053) *
      Math.min(1, Math.max(0, 2.4 - t) * 3);
    y += 0.09 * ring(tooth, 286, 0.043) * Math.max(0, 1 - 0.41 * t);
    for (const { time, pan } of hits) {
      const a = t - time;
      const snap =
        0.24 * ring(a, 92, 0.12) +
        0.15 * ring(a, 216, 0.089) +
        0.094 * ring(a, 527, 0.124) +
        0.046 * ring(a, 1671, 0.14);
      y +=
        pan *
        (snap +
          env(a, 0.048) * (air * 0.54 + body * 0.87) +
          0.106 * ring(a - 0.044, 371, 0.073));
      y += pan * 0.18 * env(-a, 0.165) * (air - body);
    }
    y +=
      (0.08 * whine + 0.24 * motor + 0.097 * sin(82.4 * t + 26 * rev ** 3)) *
      rev;
    if (start < 0) y *= Math.min(1, -start * 4);
    else {
      y +=
        0.79 *
        sin(34 * start + 6 * (1 - Math.exp(-start * 24))) *
        env(start, 0.67);
      y += env(start, 0.94) * (1.64 * low + 0.44 * body + 0.13 * air);
      y += env(start - 0.26, 0.73) * (0.16 * air + 0.19 * body);
      y += 0.22 * ring(start - 0.23, 55, 0.89);
    }
    samples[i * 2 + channel] =
      Math.tanh(y) * 0.85 * Math.min(1, t * 7, (9 - t) * 1.8);
  }
}
const { status, error } = spawnSync(
  'ffmpeg',
  [
    '-v',
    'error',
    '-y',
    '-f',
    'f32le',
    '-ar',
    String(hz),
    '-ac',
    '2',
    '-i',
    '-',
    '-c:a',
    'pcm_s16le',
    'foundry.wav',
  ],
  { input: Buffer.from(samples.buffer), stdio: ['pipe', 'inherit', 'inherit'] },
);
if (status !== 0) throw error ?? new Error('FFmpeg failed');
