import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { durationFrames, fps, shots, sizes } from './shots.ts';

const root = join(import.meta.dirname, 'generated');
const revise = process.argv[2] === 'revise';
for (const [variant, { width, height }] of Object.entries(sizes)) {
  const dir = join(root, variant);
  mkdirSync(dir, { recursive: true });
  for (const { id, start, end } of shots) {
    if (revise && id !== 'middle') continue;
    const frames = Buffer.alloc(width * height * 3 * (end - start));
    for (let frame = start; frame < end; frame++) {
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
          const pixel = ((frame - start) * width * height + y * width + x) * 3;
          const bit = Math.floor((8 * x) / width);
          const bar =
            Math.abs(x / width - (frame - start) / (end - start)) < 0.05;
          const color =
            y < height / 3
              ? frame & (1 << bit)
                ? 0xffffff
                : 0
              : bar
                ? 0xffffff
                : revise
                  ? 0xe86128
                  : 0x185e99;
          frames.writeUIntBE(color, pixel, 3);
        }
    }
    execFileSync(
      'ffmpeg',
      [
        '-v',
        'error',
        revise ? '-y' : '-n',
        '-f',
        'rawvideo',
        '-pixel_format',
        'rgb24',
        '-video_size',
        width + 'x' + height,
        '-framerate',
        String(fps),
        '-i',
        'pipe:0',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        join(dir, id + '.mp4'),
      ],
      { input: frames },
    );
  }
}
if (!revise) {
  const samples = Buffer.alloc(((durationFrames * 48000) / fps) * 2);
  for (const { start } of shots) {
    for (let i = 0; i < 2400; i++)
      samples.writeInt16LE(
        Math.round(12000 * Math.sin((2 * Math.PI * i) / 48)),
        2 * ((start * 48000) / fps + i),
      );
  }
  execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-n',
      '-f',
      's16le',
      '-ar',
      '48000',
      '-i',
      'pipe:0',
      join(root, 'sync.wav'),
    ],
    { input: samples },
  );
}
