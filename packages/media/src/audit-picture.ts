import { spawn } from 'node:child_process';
import { recipeInputArguments } from './probe.js';
import { MediaError } from './process.js';
import type { Mp4FrameIndex } from './media-frame-index.js';

export const pictureDefaults = {
  black: 5,
  white: 250,
  deviation: 2,
  duplicate: 0.25,
  freezeSeconds: 0.5,
  cut: 35,
};
export type PictureMetrics = {
  mean: number;
  deviation: number;
  difference: number;
  kind: string | null;
};
const pixels = 96 * 54;
export function measurePicture(
  frame: Buffer,
  previous: Buffer | undefined,
  limits = pictureDefaults,
): PictureMetrics {
  let sum = 0,
    squares = 0,
    diff = 0;
  for (let i = 0; i < frame.length; i++) {
    const v = frame[i]!;
    sum += v;
    squares += v * v;
    if (previous) diff += Math.abs(v - previous[i]!);
  }
  const mean = sum / frame.length;
  const deviation = Math.sqrt(
    Math.max(0, squares / frame.length - mean * mean),
  );
  return {
    mean,
    deviation,
    difference: diff / frame.length,
    kind:
      mean <= limits.black
        ? 'near-black'
        : mean >= limits.white
          ? 'near-white'
          : deviation <= limits.deviation
            ? 'near-uniform'
            : null,
  };
}

export function pictureInspector(
  at: (frame: number) => number,
  boundaries: Set<number>,
  limits = pictureDefaults,
) {
  const spans: {
    start: number;
    end: number;
    reason: string;
    metrics: PictureMetrics;
  }[] = [];
  // Bound the report even for pathological alternating white/black video.
  let omitted = 0;
  function record(span: (typeof spans)[number]) {
    if (spans.length < 4096) spans.push(span);
    else omitted++;
  }
  const seams = new Map<
    number,
    PictureMetrics & { before: number; after: number }
  >();
  let previous: PictureMetrics | undefined;
  let uniform: number | undefined, hold: number | undefined;
  function push(i: number, m?: PictureMetrics) {
    if (previous && uniform !== undefined && previous.kind !== m?.kind) {
      record({
        start: uniform,
        end: i,
        reason: previous.kind!,
        metrics: previous,
      });
      uniform = undefined;
    }
    if (m?.kind) uniform ??= i;
    if (previous && m && m.difference <= limits.duplicate) hold ??= i - 1;
    else if (previous && hold !== undefined) {
      const freeze = at(i) - at(hold) >= limits.freezeSeconds;
      if (freeze || i - hold >= 3)
        record({
          start: hold,
          end: i,
          reason: freeze ? 'possible-freeze' : 'duplicate-run',
          metrics: previous,
        });
      hold = undefined;
    }
    const pending = seams.get(i - 1);
    if (pending && m) pending.after = m.difference;
    if (previous && m && boundaries.has(i))
      seams.set(i, { ...m, before: previous.difference, after: 0 });
    previous = m;
  }
  return {
    spans,
    seams,
    push,
    get omitted() {
      return omitted;
    },
  };
}

// Stream one low-resolution raster per presentation, retaining only the
// previous picture and runs of findings. Never collect FFmpeg stdout.
export async function auditPicture(
  index: Mp4FrameIndex,
  boundaries: Set<number>,
  limits: typeof pictureDefaults,
  signal: AbortSignal,
  progress: (stage: string, n: number) => void,
) {
  const at = (i: number) =>
    ((index.ticks[i] ?? index.end) * index.timeBase.numerator) /
    index.timeBase.denominator;
  const inspector = pictureInspector(at, boundaries, limits);
  signal.throwIfAborted();
  const child = spawn(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-xerror',
      '-threads',
      '3',
      ...recipeInputArguments(),
      '-i',
      index.path,
      '-map',
      '0:' + index.stream,
      '-filter_threads',
      '1',
      '-vf',
      'scale=96:54:flags=area,format=gray',
      '-fps_mode',
      'passthrough',
      '-threads',
      '1',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let diagnostic = '';
  child.stderr.on('data', (chunk) => {
    diagnostic = (diagnostic + String(chunk)).slice(-4096);
  });
  const closed = new Promise<number | null>((resolve) => {
    child.on('error', (e) => {
      diagnostic =
        'code' in e && e.code === 'ENOENT'
          ? "Required executable 'ffmpeg' was not found on PATH."
          : e.message;
    });
    child.on('close', resolve);
  });
  const stop = () => {
    child.kill('SIGKILL');
  };
  signal.addEventListener('abort', stop, { once: true });
  const timeout = setTimeout(() => {
    diagnostic = 'No decoded video for 120 seconds';
    stop();
  }, 120000);
  let pending = Buffer.alloc(0),
    last: Buffer | undefined,
    count = 0;
  try {
    for await (const chunk of child.stdout) {
      timeout.refresh();
      const data = Buffer.concat([pending, chunk as Buffer]);
      let pos = 0;
      while (pos + pixels <= data.length) {
        const frame = data.subarray(pos, pos + pixels);
        inspector.push(count++, measurePicture(frame, last, limits));
        last = frame;
        pos += pixels;
        if (count % 60 === 0) progress('picture', count);
      }
      pending = data.subarray(pos);
    }
    const code = await closed;
    signal.throwIfAborted();
    if (
      code !== 0 ||
      diagnostic ||
      pending.length ||
      count !== index.ticks.length
    )
      throw new MediaError(
        'Picture decode failed at frame ' +
          count +
          ': ' +
          (diagnostic || 'inconsistent decoded frame count'),
      );
    inspector.push(count);
    return inspector;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', stop);
    if (child.exitCode === null) stop();
    await closed;
    await index.checkSource();
  }
}
