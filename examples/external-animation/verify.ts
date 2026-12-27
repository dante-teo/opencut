import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { durationFrames, fps, shots } from './shots.ts';

const path = process.argv[2];
if (!path) throw new Error('Pass the rendered MP4 path.');
type Stream = {
  codec_type: string;
  start_time: string;
  duration: string;
  sample_rate?: string;
};
type Frame = { media_type: string; pts_time: string; nb_samples: number };
const { streams, frames }: { streams: Stream[]; frames: Frame[] } = JSON.parse(
  execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type,start_time,duration,sample_rate:frame=media_type,pts_time,nb_samples',
      '-of',
      'json',
      path,
    ],
    { encoding: 'utf8' },
  ),
);
const sampleRate = 48000;
function checkTime(actual: number, expected: number, label: string) {
  assert.ok(
    Math.abs(actual - expected) < 0.001,
    label + ' expected ' + expected + ' s, got ' + actual + ' s',
  );
}
for (const kind of ['video', 'audio']) {
  const tracks = streams.filter((stream) => stream.codec_type === kind);
  assert.equal(tracks.length, 1, 'Expected one ' + kind + ' stream');
  const stream = tracks[0]!;
  checkTime(Number(stream.start_time), 0, kind + ' start');
  checkTime(Number(stream.duration), durationFrames / fps, kind + ' duration');
  if (kind === 'audio') assert.equal(Number(stream.sample_rate), sampleRate);
}
const pictureTimes = frames
  .filter((f) => f.media_type === 'video')
  .map((f) => Number(f.pts_time));
assert.equal(pictureTimes.length, durationFrames);
pictureTimes.forEach((pts, i) =>
  checkTime(pts, i / fps, 'Video timestamp at frame ' + i),
);
let samples = 0;
const audioFrames = frames
  .filter((f) => f.media_type === 'audio')
  .map((frame) => {
    const start = samples;
    const pts = Number(frame.pts_time);
    checkTime(pts, start / sampleRate, 'Audio timestamp at sample ' + start);
    samples += frame.nb_samples;
    return { start, end: samples, pts };
  });
assert.ok(
  samples >= (durationFrames * sampleRate) / fps,
  'Truncated decoded audio',
);
const decode = (...args: string[]) =>
  execFileSync('ffmpeg', ['-v', 'error', '-i', path, ...args, 'pipe:1']);
const pixels = decode(
  '-vf',
  'crop=iw:ih/3:0:0,scale=8:1:flags=area',
  '-fps_mode',
  'passthrough',
  '-pix_fmt',
  'gray',
  '-f',
  'rawvideo',
);
assert.equal(pixels.length, 8 * durationFrames);
for (let frame = 0; frame < durationFrames; frame++) {
  let id = 0;
  for (let bit = 0; bit < 8; bit++)
    if (pixels[frame * 8 + bit]! > 128) id |= 1 << bit;
  assert.equal(id, frame, 'Unexpected source frame at ' + frame);
}
const pcm = decode('-ac', '1', '-ar', String(sampleRate), '-f', 's16le');
const pulses: number[] = [];
let last = -sampleRate;
for (let i = 0; i < pcm.length / 2; i++) {
  if (Math.abs(pcm.readInt16LE(2 * i)) < 2000) continue;
  if (i - last > 2400) pulses.push(i);
  last = i;
}
assert.equal(pulses.length, shots.length);
shots.forEach(({ start }, i) => {
  const sample = pulses[i]!;
  const block = audioFrames.find(
    (frame) => sample >= frame.start && sample < frame.end,
  );
  assert.ok(block, 'Missing audio timestamp for pulse ' + i);
  const pulseTime = block.pts + (sample - block.start) / sampleRate;
  checkTime(pulseTime, pictureTimes[start]!, 'Audio offset at frame ' + start);
});
console.log({ frames: durationFrames, pulses });
