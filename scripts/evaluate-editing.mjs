import process from 'node:process';
import { Buffer } from 'node:buffer';
import console from 'node:console';
// Run from checkout root after building the packages and CLI. Only synthetic inputs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { buildSpeechEdit } from '@opencut/sdk';

const dir = mkdtempSync(join(tmpdir(), 'opencut-eval-'));
const cli = resolve('apps/cli/dist/index.js');
const run = (command, ...args) =>
  execFileSync(command, args, {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
const oc = (...args) => run(process.execPath, cli, ...args);
const file = (name) => join(dir, name);
const write = (name, data) => writeFileSync(file(name), data);
const elapsed = (start) => Math.round(performance.now() - start);
const stats = {};
try {
  const sources = {};
  for (const [asset, color, hz, line] of [
    ['bad', 'red', 300, 'We ship Tuesday. Wait wrong day.'],
    ['good', 'green', 600, 'Um we ship Friday.'],
    ['proof', 'blue', 900, 'Here is the demo.'],
  ]) {
    const path = asset + '.mp4';
    run(
      'ffmpeg',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=' + color + ':s=320x180:r=25:d=6',
      '-f',
      'lavfi',
      '-i',
      'sine=f=' + hz + ':d=6',
      '-af',
      "volume=0:enable='between(t,0.4,1.1)'",
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      path,
    );
    const bytes = readFileSync(file(path));
    const words = [...line.matchAll(/\w+/g)].map(({ index, 0: word }, i) => {
      const start = asset === 'good' && !i ? 0.1 : 1.2 + i * 0.4;
      return { from: index, to: index + word.length, start, end: start + 0.3 };
    });
    const input = {
      version: 1,
      backend: 'external',
      source: {
        path,
        fingerprint: {
          sha256: createHash('sha256').update(bytes).digest('hex'),
          bytes: bytes.length,
        },
      },
      interval: { start: 0, end: 6 },
      segments: [
        {
          id: 'line',
          text: line,
          language: 'English',
          start: 0,
          end: 6,
          words,
          review: [],
        },
      ],
    };
    sources[asset] = input;
    write(asset + '.json', JSON.stringify(input));
  }
  run(
    'ffmpeg',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=black:s=320x180:r=25:d=1',
    '-f',
    'lavfi',
    '-i',
    'color=white:s=320x180:r=25:d=1',
    '-filter_complex',
    '[0:v][1:v]concat=n=2:v=1:a=0',
    '-c:v',
    'libx264',
    'detail.mp4',
  );
  run('ffmpeg', '-v', 'error', '-i', 'good.mp4', '-vn', 'voice.wav');
  const start = performance.now();
  const before = readdirSync(dir);
  const candidates = [
    'bad.json',
    '--candidate',
    'good.json',
    '--candidate',
    'proof.json',
  ];
  const digest = oc('transcript', 'digest', ...candidates);
  stats.digest = {
    ms: elapsed(start),
    rawBytes: before
      .filter((f) => f.endsWith('.json'))
      .reduce((sum, f) => sum + statSync(file(f)).size, 0),
    digestBytes: Buffer.byteLength(digest),
  };
  assert.match(digest, /line 1-3 .*"we ship Friday\."/);
  assert.match(digest, /wrong day/);
  const detail = JSON.parse(
    oc(
      'transcript',
      'digest',
      'good.json',
      '--start',
      '1.5',
      '--end',
      '2',
      '--words',
      '--json',
    ),
  );
  assert.deepEqual(
    detail[0].rows.map((row) => row.text),
    ['we'],
  );
  const window = (path, a, b, ...extra) =>
    JSON.parse(
      oc(
        'media',
        'window',
        path,
        '--start',
        String(a),
        '--end',
        String(b),
        '--count',
        '8',
        '--json',
        ...extra,
      ),
    );
  const baseline = performance.now();
  for (let i = 0; i < 8; i++)
    oc(
      'extract-frame',
      'detail.mp4',
      '--timestamp',
      String(0.5 + i / 8),
      '--output',
      'sample' + i + '.png',
    );
  const images = readdirSync(dir).filter((f) => f.startsWith('sample'));
  stats.individualFrames = {
    ms: elapsed(baseline),
    calls: 8,
    files: images.length,
    bytes: images.reduce((sum, f) => sum + statSync(file(f)).size, 0),
  };
  for (const image of images) rmSync(file(image));
  const t = performance.now();
  const speech = window('good.mp4', 0, 2);
  assert.ok(speech.bins[2].rmsDbfs === null || speech.bins[2].rmsDbfs < -50);
  assert.ok(speech.bins[6].rmsDbfs > -35);
  const filmstrip = performance.now();
  const detailWindow = window('detail.mp4', 0.5, 1.5, '--output', 'strip.png');
  stats.filmstrip = {
    ms: elapsed(filmstrip),
    calls: 1,
    files: 1,
    bytes: statSync(file('strip.png')).size,
  };
  rmSync(file('strip.png'));
  assert.equal(detailWindow.audio, false);
  assert.ok(
    detailWindow.bins[0].meanRgb < 5 && detailWindow.bins[7].meanRgb > 180,
  );
  assert.deepEqual(readdirSync(dir), before);
  stats.sourceWindows = {
    ms: elapsed(t),
    secondsRequested: 3,
    availableSeconds: 20,
    filesAdded: 0,
  };
  const audioOnly = window('voice.wav', 0.5, 1, '--compact');
  assert.equal(audioOnly.video, false);
  assert.equal(audioOnly.audio, true);
  assert.equal(audioOnly.bins, undefined);
  assert.throws(
    () => window('voice.wav', 0.5, 1, '--min-rms-dbfs=-45', '--compact'),
    (error) => {
      const report = JSON.parse(error.stdout);
      return (
        error.status === 1 &&
        report.status === 'review-required' &&
        report.issues.every((issue) => issue.metric === 'rmsDbfs')
      );
    },
  );
  assert.throws(() => window('detail.mp4', 0, 31));
  assert.deepEqual(readdirSync(dir), before);
  const picks = [
    {
      id: 'date',
      asset: 'good',
      segment: 'line',
      first: 1,
      last: 3,
      quote: 'we ship Friday.',
    },
    {
      id: 'demo',
      asset: 'proof',
      segment: 'line',
      first: 0,
      last: 3,
      quote: 'Here is the demo.',
    },
  ];
  const edit = buildSpeechEdit(sources, picks);
  assert.deepEqual(
    edit.cues.map((c) => c.text),
    picks.map((p) => p.quote),
  );
  assert.deepEqual(edit.cues[1].start, { numerator: 69, denominator: 50 });
  const render = (name, inPoint) => {
    const tick = performance.now();
    write(
      name + '.video.ts',
      `import {buildSpeechEdit,defineVideo} from '@opencut/sdk';
import good from './good.json' with {type:'json'};
import proof from './proof.json' with {type:'json'};
const cut=buildSpeechEdit({good,proof},${JSON.stringify(picks)});
export default defineVideo({
  canvas: { width: 320, height: 180, frameRate: 25 },
  assets: {
    good: { kind: 'video', path: 'good.mp4' },
    proof: { kind: 'video', path: 'proof.mp4' },
    detail: { kind: 'video', path: 'detail.mp4' },
  },
  tracks: [
    { type: 'video', clips: cut.clips },
    { type: 'video', clips: [
      { asset: 'detail', muted: true, at: 40, sourceIn: ${inPoint}, sourceOut: ${inPoint + 15} },
    ] },
  ],
  subtitles: { style: { fontSize: 16 }, cues: cut.cues },
});`,
    );
    oc('render', name + '.video.ts', '--output', name + '.mp4');
    stats[name + 'Ms'] = elapsed(tick);
    try {
      return window(
        name + '.mp4',
        1.65,
        2.15,
        '--min-mean-rgb',
        '170',
        '--min-rms-dbfs=-35',
      );
    } catch (error) {
      assert.equal(error.status, 1);
      return JSON.parse(error.stdout);
    }
  };
  const draft = render('draft', 0);
  // The brief requires a bright detail over uninterrupted sound.
  const failed =
    draft.status === 'review-required' &&
    draft.issues.length === 8 &&
    draft.issues.every((issue) => issue.metric === 'meanRgb');
  assert.ok(failed);
  const replacement = detailWindow.bins.find((bin) => bin.meanRgb > 170);
  assert.ok(replacement);
  const corrected = render('corrected', Math.ceil(replacement.start * 25));
  assert.equal(corrected.status, 'passed');
  assert.ok(corrected.bins.every((b) => b.meanRgb > 170 && b.rmsDbfs > -35));
  const sheet = window('corrected.mp4', 0, 2.8, '--output', 'check.png');
  assert.ok(sheet.bins.every((b) => b.samples > 0));
  assert.throws(() => window('corrected.mp4', 0, 1, '--output', 'check.png'));
  const srt = oc(
    'subtitles',
    'export',
    'corrected.video.ts',
    '--output',
    'final.srt',
  );
  assert.ok(srt.length);
  const text = readFileSync(file('final.srt'), 'utf8');
  assert.match(text, /00:00:01,380/);
  assert.doesNotMatch(text, /Tuesday|Um|wrong/);
  stats.review = {
    draftMean: draft.bins[0].meanRgb,
    correctedMean: corrected.bins[0].meanRgb,
    files: readdirSync(dir).filter((f) => !before.includes(f)),
    elapsedMs: elapsed(start),
  };
  console.log(JSON.stringify(stats, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
