import { cliEntry as cli } from './cli-entry.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  access,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { probeMedia, renderVideo } from '@opencut/sdk';
import { startPictureCodec } from '../../packages/media/src/media-engine.js';
import { testDirectory, fixtureDirectory } from '../fixture-paths.js';
import {
  command,
  decodeFrames,
  ffmpeg,
  verifyVideoTimestamps,
} from './media-comparison.js';

await mkdir(fixtureDirectory, { recursive: true });

const run = (...args: string[]) => runCli(args);
const runCli = (args: string[], environment: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [cli, ...args, '--json'], {
    encoding: 'utf8',
    timeout: 90_000,
    env: {
      ...process.env,
      NODE_NO_WARNINGS: '1',
      XDG_CACHE_HOME: join(
        dirname(
          args.find(
            (value) => value.endsWith('.video.ts') || value.endsWith('.mp4'),
          )!,
        ),
        'test-cache',
      ),
      ...environment,
    },
  });
function json(...args: string[]) {
  const result = run(...args);
  assert.equal(result.status, 0, result.stderr);
  return {
    data: JSON.parse(result.stdout),
    progress: result.stderr
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  };
}

const colors = [
  '0x101010',
  '0x707070',
  '0xeeeeee',
  '0xb04020',
  '0x359354',
  '0x243591',
];
function patches(directory: string, rate = 60, frames = 40) {
  const path = join(directory, 'patches.mov');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    `color=s=192x256:r=${rate},format=rgb24`,
    '-vf',
    colors
      .map(
        (color, i) =>
          `drawbox=x=${(i % 3) * 64}:y=${Math.floor(i / 3) * 128}:w=64:h=128:color=${color}:t=fill`,
      )
      .join(',') +
      ',scale=in_range=pc:out_range=pc:out_color_matrix=bt709,format=yuv444p,setparams=range=pc:colorspace=bt709:color_primaries=bt709:color_trc=bt709',
    '-frames:v',
    String(frames),
    '-c:v',
    'libx264',
    '-crf',
    '0',
    path,
  ]);
  return path;
}
function colorInfo(path: string) {
  return JSON.parse(
    command('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=color_range,color_space,color_primaries,color_transfer,chroma_location,pix_fmt',
      '-of',
      'json',
      path,
    ]).toString(),
  ).streams[0];
}
const expected = {
  pix_fmt: 'yuv420p',
  color_range: 'tv',
  color_space: 'bt709',
  color_transfer: 'bt709',
  color_primaries: 'bt709',
  chroma_location: 'center',
};
const raw = (path: string) =>
  ffmpeg([
    '-i',
    path,
    '-c:v',
    'rawvideo',
    '-threads',
    '1',
    '-pix_fmt',
    'yuv420p',
    '-f',
    'rawvideo',
    'pipe:1',
  ]);
function worst(a: Buffer, b: Buffer) {
  assert.equal(a.length, b.length);
  let max = 0;
  for (let i = 0; i < a.length; i++)
    max = Math.max(max, Math.abs(a[i]! - b[i]!));
  return max;
}

test('layout assertions check subtitle ink and panel placement and stop a failing render', async (t) => {
  const directory = await testDirectory(t, 'layout-assertions-');
  patches(directory, 24, 12);
  const definition = join(directory, 'layout.video.ts');
  const output = join(directory, 'layout.mp4');
  const write = (x: number, rotation = 0) =>
    writeFile(
      definition,
      'export default ' +
        JSON.stringify({
          canvas: {
            width: 192,
            height: 256,
            frameRate: 24,
            durationFrames: 12,
          },
          assets: { shot: { path: 'patches.mov', kind: 'video' } },
          tracks: [
            {
              type: 'video',
              clips: [
                {
                  id: 'shot-clip',
                  asset: 'shot',
                  at: 0,
                  sourceOut: 12,
                  visual: { fit: 'cover', rotation },
                },
              ],
            },
            {
              id: 'panels',
              type: 'text',
              clips: [
                {
                  id: 'panel',
                  at: 0,
                  duration: 12,
                  text: {
                    content: 'Hello',
                    fontSize: 18,
                    wrapWidth: 110,
                    alignment: 'left',
                    background: { color: '#333333', padding: 4 },
                  },
                },
              ],
            },
          ],
          transitions: [
            { id: 'fade-in', kind: 'fade-in', clipId: 'shot-clip', frames: 3 },
          ],
          subtitles: {
            style: {
              x,
              y: 96,
              fontSize: 24,
              stroke: null,
              background: { color: '#000000', padding: 4 },
            },
            cues: [
              {
                id: 'dialogue',
                text: '你好',
                start: { numerator: 0, denominator: 1 },
                end: { numerator: 1, denominator: 2 },
              },
            ],
          },
          layoutAssertions: [
            {
              id: 'dialogue-anchor',
              kind: 'bottom-center',
              target: { subtitles: true },
              bottom: 32,
              tolerance: 0,
            },
            {
              id: 'caption-ink',
              kind: 'glyphs-centered',
              target: { subtitles: true },
              tolerance: 7,
            },
            {
              id: 'panel-ink',
              kind: 'glyphs-centered',
              target: { track: 'panels' },
              tolerance: 3,
              required: false,
            },
            {
              id: 'full-shot',
              kind: 'covers-canvas',
              target: { clip: 'shot-clip' },
            },
          ],
        }),
    );
  await write(0);
  const { layout } = json('validate', definition).data;
  assert.equal(layout.ok, true);
  const [anchor, ink, panel, shot] = layout.checks;
  assert.deepEqual(
    [anchor.objectId, anchor.framesChecked, anchor.deviationPixels],
    ['dialogue', 12, 0],
  );
  assert.ok(ink.referenceBounds.right > ink.actualBounds.right);
  assert.equal(panel.passed, false);
  assert.ok(panel.deviationPixels > 20);
  assert.equal(shot.passed, true);
  assert.equal(shot.framesChecked, 11);
  await write(-20, 12);
  const validate = run('validate', definition);
  assert.equal(validate.status, 1, validate.stderr);
  const failed = JSON.parse(validate.stdout).layout.checks;
  assert.equal(failed[0].deviationPixels, 20);
  assert.equal(failed[3].passed, false, 'rotated corners do not cover canvas');
  const render = run('render', definition, '--output', output);
  assert.equal(render.status, 1);
  assert.equal(JSON.parse(render.stderr).error.code, 'LAYOUT_ASSERTION_FAILED');
  await assert.rejects(readFile(output), { code: 'ENOENT' });
});

test('layout checks count the frames after a static reference disappears', async (t) => {
  const directory = await testDirectory(t, 'relative-layout-');
  const definition = join(directory, 'relative.video.ts');
  const track = (id: string, duration: number) => ({
    type: 'text',
    clips: [{ id, at: 0, duration, text: { content: 'Title' } }],
  });
  await writeFile(
    definition,
    'export default ' +
      JSON.stringify({
        canvas: { width: 320, height: 180, frameRate: 60, durationFrames: 180 },
        tracks: [track('title', 180), track('reference', 90)],
        layoutAssertions: [
          {
            id: 'center',
            kind: 'centered',
            target: { clip: 'title' },
            against: 'reference',
            required: false,
          },
        ],
      }),
  );
  const [check] = json('validate', definition).data.layout.checks;
  assert.equal(check.frame, 90);
  assert.equal(check.framesChecked, 180);
  assert.equal(check.passed, false);
  assert.equal(check.reason, 'reference-not-visible');
});

test('layout assertions measure visible title frames across an opacity fade', async (t) => {
  const directory = await testDirectory(t, 'title-fade-layout-');
  const definition = join(directory, 'title.video.ts');
  const sidecar = join(directory, 'captions.srt');
  const caption = 'Québec · 今夜再见 Taipei';
  const time = (frame: number) => ({ numerator: frame, denominator: 24 });
  const key = (frame: number, value: number) => ({
    time: time(frame),
    value,
    easing: 'linear',
  });
  const author = (positionAtFrameOne: number, finalOpacity: number) =>
    writeFile(
      definition,
      'export default ' +
        JSON.stringify({
          canvas: { width: 360, height: 640, frameRate: 24, durationFrames: 3 },
          tracks: [
            {
              type: 'text',
              clips: [
                {
                  id: 'title',
                  at: 0,
                  duration: 3,
                  text: { content: 'Opening', fontSize: 18 },
                  keyframes: {
                    opacity: [key(0, 0), key(1, finalOpacity)],
                    x: [key(0, 300), key(1, positionAtFrameOne), key(2, 0)],
                  },
                },
              ],
            },
          ],
          subtitles: {
            style: { fontSize: 12 },
            cues: [
              {
                id: 'opening',
                text: caption,
                start: time(1),
                end: time(2),
              },
            ],
          },
          layoutAssertions: [
            {
              id: 'safe-area',
              kind: 'inside',
              target: { clip: 'title' },
              insets: { top: 24, left: 24, right: 24, bottom: 24 },
            },
            {
              id: 'caption-safe-area',
              kind: 'inside',
              target: { subtitles: true },
              insets: { top: 24, left: 24, right: 24, bottom: 24 },
            },
          ],
        }),
    );

  await author(0, 1);
  const { layout } = json('validate', definition).data;
  assert.equal(layout.ok, true);
  assert.equal(layout.checks[0].framesChecked, 2);
  assert.equal(layout.checks[1].passed, true);
  const exportResult = run(
    'subtitles',
    'export',
    definition,
    '--output',
    sidecar,
  );
  assert.equal(exportResult.status, 0, exportResult.stderr);
  assert.match(
    await readFile(sidecar, 'utf8'),
    /00:00:00,042 --> 00:00:00,083\r?\nQuébec · 今夜再见 Taipei\r?\n/u,
  );

  await author(300, 1);
  const misplaced = run('validate', definition);
  assert.equal(misplaced.status, 1);
  assert.equal(JSON.parse(misplaced.stdout).layout.checks[0].frame, 1);

  await author(0, 0);
  const hidden = run('validate', definition);
  assert.equal(hidden.status, 1);
  const [check] = JSON.parse(hidden.stdout).layout.checks;
  assert.equal(check.framesChecked, 0);
  assert.equal(check.reason, 'no-matching-visible-segment');
});

test('coverage assertions report an animated shot off-canvas during a fade', async (t) => {
  const directory = await testDirectory(t, 'fade-coverage-');
  patches(directory, 24, 3);
  const definition = join(directory, 'coverage.video.ts');
  await writeFile(
    definition,
    'export default ' +
      JSON.stringify({
        canvas: { width: 192, height: 256, frameRate: 24, durationFrames: 3 },
        assets: { source: { path: 'patches.mov', kind: 'video' } },
        tracks: [
          {
            type: 'video',
            clips: [
              {
                id: 'shot',
                asset: 'source',
                at: 0,
                sourceOut: 3,
                visual: { fit: 'cover' },
                keyframes: {
                  x: [
                    {
                      time: { numerator: 0, denominator: 1 },
                      value: 500,
                      easing: 'linear',
                    },
                    {
                      time: { numerator: 1, denominator: 12 },
                      value: 0,
                      easing: 'linear',
                    },
                  ],
                },
              },
            ],
          },
        ],
        transitions: [
          { id: 'fade-in', kind: 'fade-in', clipId: 'shot', frames: 3 },
        ],
        layoutAssertions: [
          { id: 'coverage', kind: 'covers-canvas', target: { clip: 'shot' } },
        ],
      }),
  );
  const result = run('validate', definition);
  assert.equal(result.status, 1, result.stderr);
  const { checks } = JSON.parse(result.stdout).layout;
  assert.equal(checks[0].passed, false);
  assert.equal(checks[0].frame, 1);
  assert.equal(checks[0].framesChecked, 2);
});

test('render plan leaves cold caches untouched and predicts exact warm recipe and picture reuse', async (t) => {
  const directory = await testDirectory(t, 'render-plan-qa-');
  patches(directory, 24, 12);
  const definition = join(directory, 'cache.video.ts');
  const output = join(directory, 'planned.mp4');
  await writeFile(
    definition,
    'export default ' +
      JSON.stringify({
        canvas: { width: 192, height: 256, frameRate: 24, durationFrames: 18 },
        assets: {
          derived: {
            path: 'patches.mov',
            kind: 'video',
            recipe: [
              { type: 'crop', x: 0, y: 0, width: 128, height: 192 },
              { type: 'resize', width: 96, height: 128 },
            ],
          },
          original: { path: 'patches.mov', kind: 'video' },
        },
        tracks: [
          {
            type: 'video',
            clips: [
              { id: 'direct', asset: 'original', at: 0, sourceOut: 6 },
              { id: 'derived-clip', asset: 'derived', at: 6, sourceOut: 6 },
              { id: 'repeat', asset: 'original', at: 12, sourceOut: 6 },
            ],
          },
        ],
      }),
  );
  const args = [
    definition,
    '--output',
    output,
    '--recipe-cache',
    join(directory, 'recipes'),
    '--picture-cache',
    join(directory, 'picture'),
  ];
  const before = await readdir(directory);
  const cold = json('render', 'plan', ...args).data;
  assert.deepEqual(await readdir(directory), before);
  assert.deepEqual(
    cold.recipes.map(({ reason }: { reason: string }) => reason),
    ['entry-missing', 'upstream-step-needs-build'],
  );
  assert.deepEqual(
    cold.pictureRanges.map(({ reason }: { reason: string }) => reason),
    [
      'entry-missing',
      'recipe-artifact-needed-for-key',
      'scheduled-earlier-range',
    ],
  );
  const scaled = json(
    'render',
    'plan',
    ...args,
    '--width',
    '288',
    '--height',
    '384',
    '--fps',
    '48',
  ).data;
  assert.deepEqual(scaled.composition, {
    width: 192,
    height: 256,
    frameRate: { numerator: 24, denominator: 1 },
    frameCount: 18,
    durationSeconds: 0.75,
  });
  assert.deepEqual(scaled.delivery, {
    width: 288,
    height: 384,
    frameRate: { numerator: 48, denominator: 1 },
    frameCount: 36,
    durationSeconds: 0.75,
  });
  assert.ok(
    scaled.shots.every(
      ({
        compositionMethod,
        method,
      }: {
        compositionMethod: string;
        method: string;
      }) => compositionMethod === 'native' && method === 'frame-repetition',
    ),
  );
  assert.ok(cold.storage.peakScratchBytes > 0);
  assert.equal(cold.storage.estimateKind, 'conservative-allocation-model');
  assert.equal(
    cold.storage.stages.find(
      ({ stage }: { stage: string }) => stage === 'recipe-outputs',
    ).lifecycle.cancellation,
    'completed-entries-retained',
  );
  assert.ok(cold.storage.filesystems[0].freeBytes > 0);
  const rendered = json('render', ...args, '--picture-version', 'save').data;
  const warm = json('render', 'plan', ...args, '--overwrite').data;
  assert.ok(
    warm.recipes.every(({ status }: { status: string }) => status === 'reuse'),
  );
  assert.ok(
    warm.pictureRanges.every(
      ({ status }: { status: string }) => status === 'reuse',
    ),
  );
  assert.equal(warm.pictureRanges[0].key, cold.pictureRanges[0].key);
  assert.ok(warm.storage.peakScratchBytes < cold.storage.peakScratchBytes);
  assert.ok(warm.storage.observed.verifiedPictureMediaBytes > 0);
  assert.ok(warm.storage.observed.verifiedRecipeMediaBytes > 0);
  assert.equal(
    warm.storage.observed.existingDeliveryBytes,
    rendered.outputFingerprint.bytes,
  );
  assert.equal(
    rendered.storage.observed.deliveryBytes,
    rendered.outputFingerprint.bytes,
  );
  const saved = json(
    'render',
    'plan',
    ...args,
    '--overwrite',
    '--picture-version',
    rendered.pictureVersion.id,
  ).data;
  assert.equal(saved.savedPicture.status, 'reuse');
});

test('render plan rejects overwriting an original used exclusively by a recipe', async (t) => {
  const directory = await testDirectory(t, 'plan-protect-input-');
  const original = join(directory, 'original.mp4');
  const alias = join(directory, 'alias.mp4');
  ffmpeg(['-i', patches(directory, 24, 6), '-c', 'copy', original]);
  await link(original, alias);
  const before = await readFile(original);
  const definition = join(directory, 'protected.video.ts');
  await writeFile(
    definition,
    'export default ' +
      JSON.stringify({
        canvas: { width: 192, height: 256, frameRate: 24, durationFrames: 6 },
        assets: {
          derived: {
            path: 'original.mp4',
            kind: 'video',
            recipe: [{ type: 'resize', width: 96, height: 128 }],
          },
        },
        tracks: [
          { type: 'video', clips: [{ asset: 'derived', at: 0, sourceOut: 6 }] },
        ],
      }),
  );
  const cache = join(directory, 'recipes');
  const args = [definition, '--recipe-cache', cache];
  const rejected = (output: string) => {
    const result = run(
      'render',
      'plan',
      ...args,
      '--output',
      output,
      '--overwrite',
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(
      JSON.parse(result.stderr).error.message,
      /must not replace input .*original\.mp4/,
    );
  };
  rejected(original);
  assert.ok(!(await readdir(directory)).includes('recipes'));
  json('render', ...args, '--output', join(directory, 'delivery.mp4'));
  rejected(alias);
  assert.deepEqual(await readFile(original), before);
});

test('full render copies approved AAC across picture settings and blocks an incompatible mix', async (t) => {
  const directory = await testDirectory(t, 'approved-aac-');
  const path = (name: string) => join(directory, name);
  for (const [name, frequency] of [
    ['voice', 660],
    ['music', 220],
  ] as const)
    ffmpeg([
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=' + frequency + ':sample_rate=48000:duration=1',
      path(name + '.wav'),
    ]);
  const definition = path('edit.video.ts');
  const write = (frameRate: number, frames: number, volume = 0.3) =>
    writeFile(
      definition,
      'export default ' +
        JSON.stringify({
          canvas: {
            width: 1080,
            height: 1920,
            frameRate,
            durationFrames: frames,
          },
          assets: {
            voice: { kind: 'audio', path: 'voice.wav' },
            music: { kind: 'audio', path: 'music.wav' },
          },
          tracks: [
            {
              type: 'audio',
              clips: [
                { id: 'voice-line', asset: 'voice', at: 0, sourceOut: frames },
              ],
            },
            {
              type: 'audio',
              clips: [
                {
                  id: 'music-bed',
                  asset: 'music',
                  at: 0,
                  sourceOut: frames,
                  volume,
                },
              ],
            },
          ],
        }),
    );

  await write(30, 15);
  const review = path('review.mp4');
  json(
    'render',
    definition,
    '-o',
    review,
    '--codec',
    'h264',
    '--encoder',
    'software',
  );
  const approved = path('approved.mp4');
  // A matching render report is not required for the approved MP4.
  await rename(review, approved);

  const master = path('master.mp4');
  const pictureArgs = [
    definition,
    '-o',
    master,
    '--codec',
    'hevc',
    '--encoder',
    'software',
    '--width',
    '2160',
    '--height',
    '3840',
    '--fps',
    '60',
  ];
  const args = [...pictureArgs, '--audio-from', approved];
  const beforePlan = await readdir(directory);
  const plan = json('render', 'plan', ...args).data;
  assert.equal(plan.audioReuse.status, 'eligible');
  assert.equal(plan.audioReuse.comparison.passed, true);
  assert.deepEqual(await readdir(directory), beforePlan);

  const approvedBytes = (await readFile(approved)).length;
  const { components, stages, peakScratchBytes } = plan.storage;
  assert.equal(components.approvedAudioSnapshot, approvedBytes);
  assert.equal(
    stages.find(
      ({ stage }: { stage: string }) => stage === 'approved-audio-snapshot',
    )?.estimatedBytes,
    approvedBytes,
  );
  const { storage: freshStorage } = json('render', 'plan', ...pictureArgs).data;
  assert.equal(peakScratchBytes, freshStorage.peakScratchBytes + approvedBytes);

  // The authored grid can change too when all audio edits keep the same timing.
  await write(60, 30);
  const masterResult = json('render', ...args).data;
  assert.equal(masterResult.codec, 'hevc');
  assert.equal(masterResult.width, 2160);
  assert.equal(masterResult.height, 3840);
  assert.equal(masterResult.frameCount, 30);
  assert.deepEqual(masterResult.frameRate, { numerator: 60, denominator: 1 });

  const { checks } = json(
    'verify',
    'export',
    master,
    '--against',
    approved,
    '--audio-master',
    approved,
    '--expect-fps',
    '60',
    '--output',
    path('verification'),
  ).data;
  assert.equal(checks.aacPayload.status, 'passed');
  assert.equal(checks.aacTiming.status, 'passed');

  const report = JSON.parse(await readFile(master + '.render.json', 'utf8'));
  assert.equal(report.audioReuse.approvedMaster, approved);
  assert.equal(report.audioReuse.passed, true);
  assert.equal(report.audioReuse.content.passed, true);
  assert.equal(report.audioReuse.timing.passed, true);
  const bytes = await readFile(master);
  assert.deepEqual(report.outputFingerprint, {
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });

  for (const [frames, volume, reason] of [
    [30, 0.05, /AAC packet payloads differ/],
    [24, 0.3, /Approved audio duration/],
  ] as const) {
    await write(60, frames, volume);
    const changed = [...args, '--overwrite'];
    const planned = run('render', 'plan', ...changed);
    assert.equal(planned.status, 1, planned.stderr);
    const blocked = JSON.parse(planned.stdout);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.audioReuse.status, 'blocked');
    assert.match(blocked.audioReuse.reason, reason);
    const rendered = run('render', ...changed);
    assert.equal(rendered.status, 1, rendered.stderr);
    const diagnostics = rendered.stderr
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(diagnostics.at(-1).error.code, 'AUDIO_REUSE_PREFLIGHT_FAILED');
    assert.match(diagnostics.at(-1).error.message, reason);
    assert.ok(!diagnostics.some(({ stage }) => stage === 'encoding'));
    assert.deepEqual(await readFile(master), bytes);
    assert.deepEqual(
      JSON.parse(await readFile(master + '.render.json', 'utf8')),
      report,
    );
  }
});

test('approved audio can be reused with an uncached picture recipe on muted footage', async (t) => {
  const directory = await testDirectory(t, 'approved-aac-recipe-');
  const path = (name: string) => join(directory, name);
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=96x128:r=30:d=1',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=220:sample_rate=48000:duration=1',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    path('camera.mp4'),
  ]);
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=660:sample_rate=48000:duration=1',
    path('voice.wav'),
  ]);

  const definition = path('edit.video.ts');
  const write = (recipe: boolean, muted: boolean) =>
    writeFile(
      definition,
      'export default ' +
        JSON.stringify({
          canvas: { width: 96, height: 128, frameRate: 30, durationFrames: 15 },
          assets: {
            camera: {
              kind: 'video',
              path: 'camera.mp4',
              ...(recipe && {
                recipe: [{ type: 'resize', width: 48, height: 64 }],
              }),
            },
            voice: { kind: 'audio', path: 'voice.wav' },
          },
          tracks: [
            {
              type: 'video',
              clips: [
                { id: 'shot', asset: 'camera', at: 0, sourceOut: 15, muted },
              ],
            },
            {
              type: 'audio',
              clips: [{ id: 'dialogue', asset: 'voice', at: 0, sourceOut: 15 }],
            },
          ],
        }),
    );
  const approved = path('review.mp4');
  const args = [
    definition,
    '--encoder',
    'software',
    '--recipe-cache',
    path('recipes'),
  ];
  await write(false, true);
  json('render', ...args, '-o', approved);
  const delivery = [
    ...args,
    '-o',
    path('delivery.mp4'),
    '--audio-from',
    approved,
  ];

  await write(true, false);
  const blocked = run('render', 'plan', ...delivery);
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.match(
    JSON.parse(blocked.stdout).audioReuse.reason,
    /cached media.*camera/,
  );

  await write(true, true);
  const plan = json('render', 'plan', ...delivery).data;
  assert.equal(plan.recipes[0].reason, 'entry-missing');
  assert.equal(plan.audioReuse.status, 'eligible');
  const result = json('render', ...delivery).data;
  assert.equal(result.audioReuse.content.passed, true);
  assert.equal(result.audioReuse.timing.passed, true);
});

test('render plan checks the FFmpeg encoders used by the planned picture and audio', async (t) => {
  const directory = await testDirectory(t, 'plan-encoders-');
  const bin = join(directory, 'bin');
  await mkdir(bin);
  const realFfmpeg = command('which', ['ffmpeg']).toString().trim();
  await writeFile(
    join(bin, 'ffmpeg'),
    `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "-encoders" ]; then
    "$OPENCUT_TEST_REAL_FFMPEG" "$@" | awk '$2 != ENVIRON["OPENCUT_TEST_MISSING_ENCODER"]'
    exit
  fi
done
exec "$OPENCUT_TEST_REAL_FFMPEG" "$@"
`,
    { mode: 0o755 },
  );
  const definition = join(directory, 'encoders.video.ts');
  const write = (rotation: number, animated = false) =>
    writeFile(
      definition,
      'export default ' +
        JSON.stringify({
          canvas: { width: 96, height: 128, frameRate: 24, durationFrames: 3 },
          tracks: [
            {
              type: 'text',
              clips: [
                {
                  at: 0,
                  duration: 3,
                  visual: { rotation },
                  text: { content: 'OpenCut' },
                  ...(animated && {
                    keyframes: {
                      x: [
                        {
                          time: { numerator: 0, denominator: 1 },
                          value: 0,
                          easing: 'linear',
                        },
                        {
                          time: { numerator: 1, denominator: 24 },
                          value: 5,
                          easing: 'linear',
                        },
                      ],
                    },
                  }),
                },
              ],
            },
          ],
        }),
    );
  const plan = (encoder: string, ...extra: string[]) =>
    runCli(
      [
        'render',
        'plan',
        definition,
        '--output',
        join(directory, 'delivery.mp4'),
        ...extra,
      ],
      {
        PATH: [bin, process.env.PATH].join(delimiter),
        OPENCUT_TEST_REAL_FFMPEG: realFfmpeg,
        OPENCUT_TEST_MISSING_ENCODER: encoder,
      },
    );
  const missing = (encoder: string, ...extra: string[]) => {
    const result = plan(encoder, ...extra);
    assert.equal(result.status, 1, result.stderr);
    const { error } = JSON.parse(result.stderr);
    const detail = `Required encoder '${encoder}' is unavailable in this FFmpeg installation.`;
    assert.equal(error.code, 'ENCODER_PROBE_FAILED');
    assert.equal(error.message, detail);
    assert.deepEqual(error.encoderProbe, {
      status: 'unsupported',
      stage: 'encoder-list',
      encoder,
      detail,
    });
  };
  await write(0);
  missing('libx264');
  missing('aac');
  const direct = plan('ffv1');
  assert.equal(direct.status, 0, direct.stderr);
  const cacheArgs = ['--picture-cache', join(directory, 'pictures')];
  missing('ffv1', ...cacheArgs);
  json(
    'render',
    definition,
    '--output',
    join(directory, 'warm.mp4'),
    ...cacheArgs,
  );
  const warm = plan('ffv1', ...cacheArgs);
  assert.equal(warm.status, 0, warm.stderr);
  assert.equal(JSON.parse(warm.stdout).pictureRanges[0].status, 'reuse');
  await write(12);
  const held = plan('ffv1');
  assert.equal(held.status, 0, held.stderr);
  await write(12, true);
  missing('ffv1');
});

test('export verification distinguishes silence, missing passages and one-frame audio shifts', async (t) => {
  const directory = await testDirectory(t, 'decoded-export-audio-');
  const speech = join(directory, 'speech.wav');
  const muxedSpeech = join(directory, 'speech.mka');
  const card = join(directory, 'card.mp4');
  const timeline = join(directory, 'picture.mp4');
  // Use nonperiodic signals so different offsets cannot match a repeated tone.
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'aevalsrc=0.22*sin(2*PI*(220*t+410*t*t))*sin(PI*t/2):s=44100:d=2',
    '-c:a',
    'pcm_s24le',
    speech,
  ]);
  // Matroska rounds PCM packet timestamps to its millisecond time base.
  ffmpeg(['-i', speech, '-c:a', 'copy', muxedSpeech]);
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=c=gray:s=96x128:r=60:d=1.5',
    '-f',
    'lavfi',
    '-i',
    'aevalsrc=0.30*sin(2*PI*(550*t+1200*t*t))*sin(PI*t/1.5):s=48000:d=1.5',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    card,
  ]);
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=c=gray:s=96x128:r=60:d=9.5',
    '-c:v',
    'libx264',
    timeline,
  ]);
  const mix = (name: string, mode?: 'score' | 'leak' | 'shift' | 'missing') => {
    const destination = join(directory, name + '.mp4');
    const score = mode === 'score' ? 0.12 : mode === 'leak' ? 0.004 : 0;
    const delay = mode === 'shift' ? 384800 : 384000;
    const filters = [
      '[1:a]aresample=48000,pan=stereo|c0=c0|c1=c0[speech]',
      '[2:a]atrim=start_sample=12000:end_sample=60000,asetpts=PTS-STARTPTS,' +
        'adelay=' +
        delay +
        'S:all=1,pan=stereo|c0=c0|c1=c0' +
        (mode === 'missing' ? ',volume=0' : '') +
        '[effect]',
      '[3:a]adelay=96000S:all=1[score]',
      '[speech][effect][score]amix=inputs=3:normalize=0:dropout_transition=0,apad[delivery]',
    ];
    ffmpeg([
      '-i',
      timeline,
      '-i',
      speech,
      '-i',
      card,
      '-f',
      'lavfi',
      '-i',
      'aevalsrc=0|' + score + '*sin(2*PI*930*t):s=48000:d=5',
      '-filter_complex',
      filters.join(';'),
      '-map',
      '0:v',
      '-map',
      '[delivery]',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-t',
      '9.5',
      destination,
    ]);
    return destination;
  };
  const scored = mix('review', 'score');
  const delivery = mix('delivery');
  const manifest = join(directory, 'checks.json');
  await writeFile(
    manifest,
    JSON.stringify({
      // Stay inside the silent region to exclude AAC ringing at the dialogue cut.
      silence: [{ start: '00:02.1', end: '00:06.9' }],
      match: [
        { start: 0, end: 2, reference: 'speech.wav' },
        { start: '8/1', end: 9, reference: 'card.mp4', sourceStart: 0.25 },
        { start: 0.25, end: 1.25, reference: 'speech.wav', sourceStart: 0.25 },
        {
          start: 0.25,
          end: 1.25,
          reference: 'speech.mka',
          sourceStart: 0.25,
          minimumCorrelation: 0.9999,
        },
      ],
    }),
  );
  const verify = (file: string, name: string, ...flags: string[]) =>
    run(
      'verify',
      'export',
      file,
      '--against',
      scored,
      '--output',
      join(directory, name),
      '--frames',
      '0,480',
      '--audio-checks',
      manifest,
      ...flags,
    );
  const clean = verify(delivery, 'clean');
  assert.equal(clean.status, 0, clean.stderr || clean.stdout);
  const passed = JSON.parse(clean.stdout);
  assert.equal(passed.checks.decodedAudio.status, 'passed');
  assert.equal(passed.decodedAudio.sampleRate, 48000);
  const [silence, opening, endCard, speechExcerpt, muxedExcerpt] =
    passed.decodedAudio.results;
  assert.equal(silence.startSeconds, 2.1);
  assert.equal(silence.endSeconds, 6.9);
  assert.equal(silence.reason, 'silence-within-threshold');
  assert.deepEqual(
    silence.channelPeaks.map(({ channel }: { channel: number }) => channel),
    [1, 2],
  );
  assert.equal(opening.reason, 'passage-matched');
  assert.equal(opening.offsetSamples, 0);
  assert.equal(endCard.sourceStartSeconds, 0.25);
  assert.equal(endCard.offsetSamples, 0);
  assert.equal(endCard.matchedWithinTolerance, true);
  assert.equal(speechExcerpt.offsetSamples, 0);
  assert.equal(speechExcerpt.matchedWithinTolerance, true);
  assert.equal(muxedExcerpt.offsetSamples, 0);
  assert.equal(muxedExcerpt.matchedWithinTolerance, true);
  assert.deepEqual(JSON.parse(await readFile(passed.path, 'utf8')), passed);

  const exact = verify(delivery, 'exact', '--audio-master', scored);
  assert.equal(exact.status, 1);
  const exactChecks = JSON.parse(exact.stdout).checks;
  assert.equal(exactChecks.aacPayload.status, 'failed');
  assert.equal(exactChecks.decodedAudio.status, 'passed');

  const leak = verify(mix('leaky', 'leak'), 'leak');
  assert.equal(leak.status, 1, leak.stderr);
  const leaky = JSON.parse(leak.stdout).decodedAudio.results[0];
  assert.equal(leaky.reason, 'silence-threshold-exceeded');
  assert.ok(leaky.channelPeaks[0].peak < 0.001);
  assert.ok(leaky.channelPeaks[1].peak > 0.001);

  const shifted = verify(mix('late', 'shift'), 'shifted');
  assert.equal(shifted.status, 1, shifted.stderr);
  const late = JSON.parse(shifted.stdout).decodedAudio.results[2];
  assert.equal(late.reason, 'passage-timing-shift');
  assert.equal(late.signalMatched, true);
  assert.equal(late.matchedWithinTolerance, false);
  assert.equal(late.offsetSamples, 800);
  assert.equal(late.offsetMilliseconds, 1000 / 60);

  // Move the AAC packets on the MP4 presentation clock without changing their samples.
  const offsetTrack = join(directory, 'offset-track.mp4');
  ffmpeg([
    '-i',
    delivery,
    '-itsoffset',
    '0.016667',
    '-i',
    delivery,
    '-map',
    '0:v',
    '-map',
    '1:a',
    '-c',
    'copy',
    '-movie_timescale',
    '48000',
    offsetTrack,
  ]);
  const shiftedTrack = verify(
    offsetTrack,
    'shifted-track',
    '--audio-master',
    delivery,
  );
  assert.equal(shiftedTrack.status, 1, shiftedTrack.stderr);
  const trackReport = JSON.parse(shiftedTrack.stdout);
  assert.equal(trackReport.checks.aacTiming.status, 'failed');
  assert.equal(
    trackReport.decodedAudio.results[1].reason,
    'passage-timing-shift',
  );
  assert.equal(trackReport.decodedAudio.results[1].offsetSamples, 800);
  assert.equal(trackReport.decodedAudio.results[2].offsetSamples, 800);

  const missing = verify(mix('missing', 'missing'), 'absent');
  assert.equal(missing.status, 1, missing.stderr);
  const absent = JSON.parse(missing.stdout).decodedAudio.results[2];
  assert.equal(absent.reason, 'passage-signal-missing');
  assert.equal(absent.offsetSamples, null);
});

test('export verification trims a silence check at the first exact sample boundary', async (t) => {
  const directory = await testDirectory(t, 'audio-trim-sample-');
  const delivery = join(directory, 'impulse.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=c=gray:s=96x128:r=60:d=0.25',
    '-f',
    'lavfi',
    '-i',
    'aevalsrc=if(eq(n\\,0)\\,0.25\\,0):s=48000:d=0.25',
    '-c:v',
    'libx264',
    '-c:a',
    'alac',
    delivery,
  ]);
  const manifest = join(directory, 'checks.json');
  await writeFile(
    manifest,
    JSON.stringify({
      silence: [
        { start: 0, end: '1/48000' },
        { start: '1/48000', end: '2/48000' },
      ],
      match: [
        {
          start: 0,
          end: '1/60',
          reference: 'impulse.mp4',
          minimumCorrelation: 1,
          timingToleranceMs: 0,
          searchMs: 0,
        },
      ],
    }),
  );
  const verify = (file: string, directoryName: string) => {
    const verified = run(
      'verify',
      'export',
      file,
      '--against',
      delivery,
      '--output',
      join(directory, directoryName),
      '--frames',
      '0',
      '--audio-checks',
      manifest,
    );
    assert.equal(verified.status, 1, verified.stderr);
    return JSON.parse(verified.stdout).decodedAudio.results;
  };
  const [impulse, after, identical] = verify(delivery, 'verification');
  assert.equal(impulse.reason, 'silence-threshold-exceeded');
  assert.equal(impulse.channelPeaks[0].peak, 0.25);
  assert.equal(after.reason, 'silence-within-threshold');
  assert.equal(after.channelPeaks[0].peak, 0);
  assert.equal(identical.reason, 'passage-matched');
  assert.equal(identical.correlation, 1);

  const shifted = join(directory, 'shifted-impulse.mp4');
  ffmpeg([
    '-i',
    delivery,
    '-itsoffset',
    '0.000021',
    '-i',
    delivery,
    '-map',
    '0:v',
    '-map',
    '1:a',
    '-c',
    'copy',
    '-movie_timescale',
    '48000',
    shifted,
  ]);
  const [beforeShifted, shiftedImpulse] = verify(
    shifted,
    'shifted-verification',
  );
  assert.equal(beforeShifted.reason, 'silence-within-threshold');
  assert.equal(beforeShifted.channelPeaks[0].peak, 0);
  assert.equal(shiftedImpulse.reason, 'silence-threshold-exceeded');
  assert.equal(shiftedImpulse.channelPeaks[0].peak, 0.25);
});

test('export verification publishes paired samples, checks boundary luma and compares packet payloads', async (t) => {
  const directory = await testDirectory(t, 'export-verification-');
  const preview = join(directory, 'approved.mp4');
  const delivery = join(directory, 'delivery.mp4');
  const broken = join(directory, 'broken.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=c=gray:s=96x128:r=24:d=0.5',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=0.5',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    preview,
  ]);
  ffmpeg([
    '-i',
    preview,
    '-map',
    '0',
    '-c',
    'copy',
    '-metadata',
    'title=Delivery',
    delivery,
  ]);
  const passedPath = join(directory, 'passed');
  const passed = json(
    'verify',
    'export',
    delivery,
    '--against',
    preview,
    '--audio-master',
    preview,
    '--output',
    passedPath,
    '--frames',
    '0,11',
    '--boundaries',
    '6',
  ).data;
  assert.equal(passed.ok, true);
  assert.deepEqual(
    passed.samples.map(({ frame }: { frame: number }) => frame),
    [0, 5, 6, 11],
  );
  assert.equal(passed.audio.tracks[0].firstMismatch, null);
  assert.ok(
    (await readFile(join(passedPath, passed.samples[0].image))).length > 0,
  );
  assert.equal(JSON.parse(await readFile(passed.path, 'utf8')).ok, true);

  ffmpeg([
    '-i',
    preview,
    '-vf',
    "drawbox=c=white:t=fill:enable='gte(n,6)'",
    '-af',
    'volume=0.5',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    broken,
  ]);
  const failed = run(
    'verify',
    'export',
    broken,
    '--against',
    preview,
    '--audio-master',
    preview,
    '--output',
    join(directory, 'failed'),
    '--frames',
    '0',
    '--boundaries',
    '6',
  );
  assert.equal(failed.status, 1, failed.stderr);
  const report = JSON.parse(failed.stdout);
  assert.equal(report.boundaries[0].passed, false);
  assert.ok(report.boundaries[0].maxRegionLumaChangeError > 80);
  assert.equal(report.audio.passed, false);
  assert.equal(JSON.parse(await readFile(report.path, 'utf8')).ok, false);

  await t.test(
    'rejects a video delay with unchanged pictures and audio packets',
    async () => {
      const delayed = join(directory, 'delayed.mp4');
      ffmpeg([
        '-itsoffset',
        '0.5',
        '-i',
        preview,
        '-i',
        preview,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-c',
        'copy',
        delayed,
      ]);
      const result = run(
        'verify',
        'export',
        delayed,
        '--against',
        preview,
        '--audio-master',
        preview,
        '--output',
        join(directory, 'delayed-report'),
        '--frames',
        '0,11',
      );
      assert.equal(result.status, 1, result.stderr);
      const delayedReport = JSON.parse(result.stdout);
      assert.equal(delayedReport.timing.firstTimingMismatch, 0);
      assert.equal(delayedReport.timing.passed, false);
      assert.equal(
        delayedReport.timing.exportStartSeconds -
          delayedReport.timing.previewStartSeconds,
        0.5,
      );
      assert.ok(
        delayedReport.samples.every(
          ({ passed }: { passed: boolean }) => passed,
        ),
      );
      assert.equal(delayedReport.audio.passed, true);
    },
  );
});

test('30-to-60 interpolation exposes actual presentation times and cut and caption evidence', async (t) => {
  const directory = await testDirectory(t, 'interpolated-verification-');
  const file = (name: string) => join(directory, name);
  const cache = file('recipes');
  const moving = file('moving.mp4');
  const cut = file('cut.mp4');
  let interpolationQuality: 'fast' | 'quality' | undefined;
  if (process.platform === 'darwin') {
    const probe = spawnSync(
      process.execPath,
      [cli, 'system', 'inspect', '--json'],
      {
        encoding: 'utf8',
        timeout: 90_000,
        env: { ...process.env, XDG_CACHE_HOME: file('test-cache') },
      },
    );
    assert.equal(probe.status, 0, probe.error?.message ?? probe.stderr);
    const { videoToolbox } = JSON.parse(probe.stdout);
    const processors = videoToolbox?.frameProcessors;
    if (
      processors?.['low-latency-interpolation']?.status === 'reported-supported'
    )
      interpolationQuality = 'fast';
    else if (
      processors?.['frame-rate-conversion-quality']?.status ===
      'reported-supported'
    )
      interpolationQuality = 'quality';
    else
      t.diagnostic(
        'VideoToolbox interpolation unavailable. Using software-interpolated fixture frames.',
      );
  }
  const nativeInterpolation = interpolationQuality !== undefined;
  const width = nativeInterpolation ? 640 : 96;
  const height = nativeInterpolation ? 360 : 128;
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    `testsrc2=s=${width}x${height}:r=30:d=0.7`,
    '-c:v',
    'libx264',
    moving,
  ]);
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    `color=blue:s=${width}x${height}:r=30:d=0.7`,
    '-c:v',
    'libx264',
    cut,
  ]);
  if (!nativeInterpolation) {
    ffmpeg([
      '-i',
      moving,
      '-vf',
      'minterpolate=mi_mode=mci:fps=60',
      '-c:v',
      'libx264',
      file('moving-interpolated.mp4'),
    ]);
  }
  async function render(rate: 30 | 60, size: number, name: string) {
    const definition = file(name + '.video.ts');
    const output = file(name + '.mp4');
    await writeFile(
      definition,
      'export default ' +
        JSON.stringify({
          canvas: {
            width: width * size,
            height: height * size,
            frameRate: rate,
            durationFrames: rate,
          },
          assets: {
            moving: {
              kind: 'video',
              path:
                rate === 60 && !nativeInterpolation
                  ? 'moving-interpolated.mp4'
                  : 'moving.mp4',
              ...(rate === 60 &&
                interpolationQuality && {
                  recipe: [
                    {
                      type: 'interpolateFrames',
                      numerator: 60,
                      quality: interpolationQuality,
                    },
                  ],
                }),
            },
            cut: { kind: 'video', path: 'cut.mp4' },
          },
          tracks: [
            {
              type: 'video',
              clips: [
                { id: 'motion', asset: 'moving', at: 0, sourceOut: rate / 2 },
                {
                  id: 'cut-shot',
                  asset: 'cut',
                  at: rate / 2,
                  sourceOut: rate / 2,
                },
              ],
            },
          ],
          subtitles: {
            style: { fontSize: 12 * size },
            cues: [
              {
                id: 'first',
                start: { numerator: 1, denominator: 4 },
                end: { numerator: 1, denominator: 2 },
                text: 'First shot',
              },
              {
                id: 'second',
                start: { numerator: 1, denominator: 2 },
                end: { numerator: 3, denominator: 4 },
                text: 'Second shot',
              },
            ],
          },
        }),
    );
    return json(
      'render',
      definition,
      '-o',
      output,
      '--recipe-cache',
      cache,
      '--quality',
      'fast',
      '--encoder',
      'software',
    ).data;
  }
  const preview = await render(30, 1, 'preview');
  const delivered = await render(60, 2, 'master');
  let renderReport = delivered.renderReport;
  if (!nativeInterpolation) {
    // The fixture was actually interpolated with FFmpeg. Supply the shot
    // provenance normally recorded by the macOS recipe worker.
    const shot = delivered.contactTimeline.clips.find(
      ({ id }: { id: string }) => id === 'motion',
    );
    shot.interpolated = { sourceFrameRate: 30, recipeFrameRate: 60 };
    renderReport = file('master-fixture.render.json');
    await writeFile(renderReport, JSON.stringify(delivered));
  }
  const args = [
    'verify',
    'export',
    delivered.path,
    '--against',
    preview.path,
    '--frames',
    '12,13,31',
    '--luma-tolerance',
    '0',
  ];
  const result = run(
    ...args,
    '--render-report',
    renderReport,
    '--output',
    file('report'),
  );
  assert.equal(result.status, 1, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  type Sample = {
    frame: number;
    passed: boolean;
    nearShotCut: boolean;
    nearSubtitleChange: boolean;
    presentation: {
      relationship: string;
      clipId?: string;
      export: { presentationTimeSeconds: number };
      preview: { frame: number; presentationTimeSeconds: number };
      followingPreview: {
        frame: number;
        presentationTimeSeconds: number;
        image: string;
      };
    };
  };
  const samples = new Map<number, Sample>(
    report.samples.map((sample: Sample) => [sample.frame, sample]),
  );
  const shared = samples.get(12)!;
  assert.equal(shared.presentation.relationship, 'shared-preview-time');
  assert.equal(shared.presentation.preview.frame, 6);
  assert.equal(shared.presentation.export.presentationTimeSeconds, 0.2);
  assert.equal(shared.presentation.preview.presentationTimeSeconds, 0.2);
  const between = samples.get(13)!;
  assert.equal(
    between.presentation.relationship,
    'between-preview-frames-in-interpolated-shot',
  );
  assert.equal(between.presentation.clipId, 'motion');
  assert.equal(between.presentation.export.presentationTimeSeconds, 13 / 60);
  assert.equal(between.presentation.preview.frame, 6);
  assert.equal(between.presentation.followingPreview.frame, 7);
  assert.equal(
    between.presentation.followingPreview.presentationTimeSeconds,
    7 / 30,
  );
  assert.equal(between.passed, false);
  await access(file('report/' + between.presentation.followingPreview.image));
  assert.equal(samples.get(15)!.nearSubtitleChange, true);
  assert.equal(samples.get(15)!.nearShotCut, false);
  assert.equal(samples.get(29)!.presentation.relationship, 'unverified');
  assert.equal(samples.get(30)!.nearSubtitleChange, true);
  assert.equal(samples.get(30)!.nearShotCut, true);
  assert.equal(samples.get(31)!.presentation.relationship, 'unverified');
  const boundary = report.boundaries.find(
    ({ frame }: { frame: number }) => frame === 30,
  );
  assert.deepEqual(
    boundary.nearbyFrames.map(({ frame }: { frame: number }) => frame),
    [29, 30],
  );
  for (const { image } of boundary.nearbyFrames)
    await access(file('report/' + image));

  const noEvidence = run(...args, '--output', file('without-evidence'));
  assert.equal(noEvidence.status, 1);
  assert.equal(
    JSON.parse(noEvidence.stdout).samples[1].presentation.relationship,
    'unverified',
  );

  const legacyReport = file('legacy.render.json');
  const legacy = JSON.parse(await readFile(delivered.renderReport, 'utf8'));
  delete legacy.contactTimeline.cuts;
  for (const clip of legacy.contactTimeline.clips) {
    delete clip.interpolated;
    delete clip.shot;
  }
  await writeFile(legacyReport, JSON.stringify(legacy));
  const recovered = run(
    ...args,
    '--render-report',
    legacyReport,
    '--definition',
    file('master.video.ts'),
    '--recipe-cache',
    cache,
    '--output',
    file('recovered'),
  );
  assert.equal(recovered.status, 1, recovered.stderr || recovered.stdout);
  const recoveredReport = JSON.parse(recovered.stdout);
  assert.equal(recoveredReport.definitionEvidence.status, 'verified');
  assert.equal(
    recoveredReport.samples.find(({ frame }: { frame: number }) => frame === 30)
      .nearShotCut,
    true,
  );
  assert.equal(
    recoveredReport.samples[1].presentation.relationship,
    nativeInterpolation
      ? 'between-preview-frames-in-interpolated-shot'
      : 'unverified',
  );

  if (!nativeInterpolation) return;
  const closeout = json(
    'inspect',
    'dependencies',
    file('master.video.ts'),
    '--recipe-cache',
    cache,
    '--render-report',
    delivered.renderReport,
    '--cleanup-plan',
    '--closeout',
  ).data.cleanupPlan;
  assert.equal(closeout.eligible.length, 1, JSON.stringify(closeout));
  assert.ok(
    closeout.eligible[0].files.some(({ name }: { name: string }) =>
      name.endsWith('.samples'),
    ),
  );
});

test('export verification matches an MP4 with a pipe in the audio handler name against itself', async (t) => {
  const directory = await testDirectory(t, 'audio-handler-');
  const path = join(directory, 'video.mp4');
  const handler = 'News|index=42';
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=c=gray:s=96x128:r=24:d=0.5',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=0.5',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    '-metadata:s:a:0',
    `handler_name=${handler}`,
    path,
  ]);
  assert.equal(
    command('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'a:0',
      '-show_entries',
      'stream_tags=handler_name',
      '-of',
      'default=nw=1:nk=1',
      path,
    ])
      .toString()
      .trim(),
    handler,
  );

  const report = json(
    'verify',
    'export',
    path,
    '--against',
    path,
    '--audio-master',
    path,
    '--output',
    join(directory, 'report'),
    '--frames',
    '0',
  ).data;
  assert.equal(report.ok, true);
  assert.equal(report.audio.content.passed, true);
  assert.equal(report.audio.timing.passed, true);
  assert.equal(report.audio.tracks.length, 1);
  assert.ok(report.audio.tracks[0].actualPackets > 0);
});

test('export verification pairs 30 and 60 fps by time and detects unsampled clock and audio shifts', async (t) => {
  const directory = await testDirectory(t, 'cross-rate-verification-');
  const preview = join(directory, 'approved.mp4');
  const delivery = join(directory, 'delivery.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=c=gray:s=96x128:r=30:d=1',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=1',
    '-vf',
    "drawbox=c=white:t=fill:enable='gte(n,15)'",
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    preview,
  ]);
  ffmpeg([
    '-i',
    preview,
    '-vf',
    'fps=60,scale=192:256',
    '-c:v',
    'libx264',
    '-c:a',
    'copy',
    delivery,
  ]);
  const verify = (file: string, name: string, ...flags: string[]) =>
    run(
      'verify',
      'export',
      file,
      '--against',
      preview,
      '--audio-master',
      preview,
      '--expect-fps',
      '60',
      '--timestamps',
      '0.1,0.5',
      '--output',
      join(directory, name),
      ...flags,
    );
  const verified = verify(delivery, 'pass', '--boundary-timestamps', '0.5');
  assert.equal(verified.status, 0, verified.stderr || verified.stdout);
  const report = JSON.parse(verified.stdout);
  assert.deepEqual(
    report.samples.map(
      (sample: {
        frame: number;
        previewFrame: number;
        timeSeconds: number;
      }) => [sample.frame, sample.previewFrame, sample.timeSeconds],
    ),
    [
      [6, 3, 0.1],
      [29, 14, 29 / 60],
      [30, 15, 0.5],
    ],
  );
  assert.deepEqual(report.boundaries[0].reasons, ['requested-timestamp']);
  assert.equal(report.timing.exportFrames, 60);
  assert.equal(report.audio.content.passed, true);
  assert.equal(report.audio.timing.passed, true);

  const irregular = join(directory, 'irregular.mp4');
  ffmpeg([
    '-i',
    delivery,
    '-vf',
    "settb=1/6000,setpts='PTS+if(eq(N,17),10,0)'",
    '-fps_mode',
    'passthrough',
    '-enc_time_base:v',
    '1/6000',
    '-c:v',
    'libx264',
    '-c:a',
    'copy',
    irregular,
  ]);
  const badClock = verify(irregular, 'clock-failure');
  assert.equal(badClock.status, 1, badClock.stderr || badClock.stdout);
  const clockReport = JSON.parse(badClock.stdout);
  assert.ok(
    clockReport.samples.every(({ passed }: { passed: boolean }) => passed),
  );
  assert.equal(clockReport.timing.passed, false);
  assert.equal(clockReport.status, 'failed');
  assert.equal(clockReport.checks.frameTiming.status, 'failed');
  assert.equal(clockReport.checks.decode.status, 'passed');
  assert.ok([16, 17].includes(clockReport.timing.firstTimingMismatch));

  const shifted = join(directory, 'shifted-audio.mp4');
  ffmpeg([
    '-itsoffset',
    '0.125',
    '-i',
    delivery,
    '-i',
    delivery,
    '-map',
    '1:v:0',
    '-map',
    '0:a:0',
    '-c',
    'copy',
    shifted,
  ]);
  const badAudio = verify(shifted, 'audio-timing-failure');
  assert.equal(badAudio.status, 1, badAudio.stderr || badAudio.stdout);
  const audioReport = JSON.parse(badAudio.stdout);
  assert.equal(audioReport.timing.passed, true);
  assert.equal(audioReport.audio.content.passed, true);
  assert.equal(audioReport.audio.timing.passed, false);
  assert.equal(audioReport.status, 'failed');
  assert.equal(audioReport.checks.frameTiming.status, 'passed');
  assert.equal(audioReport.checks.aacPayload.status, 'passed');
  assert.equal(audioReport.checks.aacTiming.status, 'failed');
  const mismatch = audioReport.audio.tracks[0].timing.firstMismatch;
  assert.equal(mismatch.packet, 0);
  assert.ok(
    Math.abs(
      mismatch.actualTimeSeconds - mismatch.expectedTimeSeconds - 0.125,
    ) < 0.002,
  );
});

test('export verification retains large sparse requests and overlapping report boundaries', async (t) => {
  const directory = await testDirectory(t, 'verify-many-');
  const media = join(directory, 'media.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=s=64x64:r=60:d=35',
    '-c:v',
    'libx264',
    '-threads',
    '2',
    media,
  ]);
  const rate = { numerator: 60, denominator: 1 };
  const at = (numerator: number) => ({ numerator, denominator: 60 });
  const sidecar = join(directory, 'render.json');
  const bytes = await readFile(media);
  await writeFile(
    sidecar,
    JSON.stringify({
      outputFingerprint: {
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
      frameCount: 2100,
      frameRate: rate,
      contactTimeline: {
        frameRate: rate,
        clips: [
          { id: 'first-shot', start: at(0), end: at(2048) },
          { id: 'last-shot', start: at(2048), end: at(2100) },
        ],
        captions: [{ id: 'cue', start: at(2048), end: at(2060) }],
      },
    }),
  );
  const frames = Array.from({ length: 1040 }, (_, i) => i * 2);
  const output = join(directory, 'report');
  const { data } = json(
    'verify',
    'export',
    media,
    '--against',
    media,
    '--size',
    '64',
    '--render-report',
    sidecar,
    '--timestamps',
    [...frames.map((frame) => `${frame}/60`), '1/120', '0'].join(','),
    '--boundary-timestamps',
    '2048/60,2048/60',
    '--output',
    output,
  );
  assert.equal(data.status, 'passed');
  assert.deepEqual(
    data.samples.map(({ frame }: { frame: number }) => frame),
    [...frames, 2047, 2059].sort((a, b) => a - b),
  );
  assert.deepEqual(data.samples[0].requestedTimesSeconds, [0, 1 / 120, 0]);
  assert.deepEqual(
    data.boundaries.map(({ frame }: { frame: number }) => frame),
    [2048, 2060],
  );
  assert.deepEqual(data.boundaries[0].events, [
    { reason: 'requested-timestamp', requestedTimeSeconds: 2048 / 60 },
    { reason: 'requested-timestamp', requestedTimeSeconds: 2048 / 60 },
    { reason: 'clip-end', id: 'first-shot', projectFrame: 2048 },
    { reason: 'clip-start', id: 'last-shot', projectFrame: 2048 },
    { reason: 'caption-start', id: 'cue', projectFrame: 2048 },
  ]);
  await Promise.all(
    data.boundaries[0].imagePaths.map((image: string) => access(image)),
  );
});

test('export verification flags intermediate motion for review at a correctly timed caption', async (t) => {
  const directory = await testDirectory(t, 'verify-caption-motion-');
  const delivered = join(directory, 'delivery.mp4');
  const box = (x: number, enable: string) =>
    `drawbox=x=${x}:y=2:w=8:h=8:color=white:t=fill:enable='${enable}'`;
  async function render(rate: 30 | 60, motion: string[]) {
    const picture = `motion-${rate}.mp4`;
    const definition = join(directory, `caption-${rate}.video.ts`);
    const output = join(directory, `caption-${rate}.mp4`);
    ffmpeg([
      '-f',
      'lavfi',
      '-i',
      `color=black:s=96x128:r=${rate}:d=1`,
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=1',
      '-vf',
      motion.join(','),
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      join(directory, picture),
    ]);
    await writeFile(
      definition,
      'export default ' +
        JSON.stringify({
          canvas: {
            width: 96,
            height: 128,
            frameRate: rate,
            durationFrames: rate,
          },
          assets: { picture: { kind: 'video', path: picture } },
          tracks: [
            {
              type: 'video',
              clips: [{ at: 0, asset: 'picture', sourceOut: rate }],
            },
          ],
          subtitles: {
            style: { fontSize: 14, y: 40 },
            cues: [
              {
                id: 'caption',
                start: { numerator: 1, denominator: 2 },
                end: { numerator: 1, denominator: 1 },
                text: 'Approved',
              },
            ],
          },
        }),
    );
    json('render', definition, '--output', output, '--encoder', 'software');
    return output;
  }
  const preview = await render(30, [box(0, 'lt(n,15)'), box(24, 'gte(n,15)')]);
  const master = await render(60, [
    box(0, 'lt(n,29)'),
    box(12, 'eq(n,29)'),
    box(24, 'gte(n,30)'),
  ]);
  ffmpeg([
    '-i',
    master,
    '-i',
    preview,
    '-map',
    '0:v',
    '-map',
    '1:a',
    '-c',
    'copy',
    delivered,
  ]);
  const sidecar = join(directory, 'captions.vtt');
  const compareSidecar = (name: string, path = sidecar, ...options: string[]) =>
    run(
      'verify',
      'export',
      master,
      '--against',
      master,
      '--render-report',
      master + '.render.json',
      '--subtitle-file',
      path,
      ...options,
      '--output',
      join(directory, name),
      '--compact',
    );
  await writeFile(sidecar, 'WEBVTT\n\n00:00.500 --> 00:01.000\nApproved\n');
  const current = compareSidecar('current');
  assert.equal(current.status, 0, current.stderr || current.stdout);
  assert.equal(JSON.parse(current.stdout).checks.subtitles.cueCount, 1);
  const srt = join(directory, 'captions.srt');
  await writeFile(srt, '1\n00:00:00,500 --> 00:00:01,000\nApproved\n');
  const flagged = JSON.parse(
    compareSidecar('scanned', srt, '--scan-picture', '30:60').stdout,
  );
  assert.equal(flagged.checks.subtitles.status, 'passed');
  assert.deepEqual(flagged.pictureScan.findings[0].atStart.captionIds, [
    'caption',
  ]);
  for (const [reason, time, text] of [
    ['start', '501', 'Approved'],
    ['text', '500', 'Old'],
  ] as const) {
    await writeFile(
      sidecar,
      `WEBVTT\n\n00:00.${time} --> 00:01.000\n${text}\n`,
    );
    const stale = compareSidecar(reason);
    assert.equal(stale.status, 1, stale.stderr);
    assert.equal(JSON.parse(stale.stdout).checks.subtitles.reason, reason);
  }
  const rendered = decodeFrames(delivered, [29, 30], 96, 128);
  const approved = decodeFrames(preview, [14, 15], 96, 128);
  for (const [frames, before, at] of [
    [approved, 14, 15],
    [rendered, 29, 30],
  ] as const) {
    assert.ok(
      frames
        .get(before)!
        .subarray(98 * 96 * 3)
        .every((value) => value < 16),
    );
    assert.ok(
      frames
        .get(at)!
        .subarray(98 * 96 * 3)
        .some((value) => value > 128),
    );
  }
  const verifyMotion = (name: string, ...options: string[]) =>
    run(
      'verify',
      'export',
      delivered,
      '--against',
      preview,
      '--audio-master',
      preview,
      '--expect-fps',
      '60',
      '--timestamps',
      '0.5',
      '--boundary-timestamps',
      '0.5',
      '--output',
      join(directory, name),
      ...options,
    );
  const result = verifyMotion('report');
  const compact = verifyMotion('compact', '--compact');
  assert.equal(compact.status, 1, compact.stderr);
  const summary = JSON.parse(compact.stdout);
  const saved = JSON.parse(await readFile(summary.path, 'utf8'));
  assert.deepEqual(summary.firstVisualWarning, saved.checks.visual.warnings[0]);
  assert.equal(summary.checks.visual.warnings, undefined);
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'review-required');
  assert.equal(report.ok, false);
  for (const check of [
    'decode',
    'frameTiming',
    'geometry',
    'aacPayload',
    'aacTiming',
  ])
    assert.equal(report.checks[check].status, 'passed');
  assert.equal(report.checks.visual.status, 'review-required');
  const [warning] = report.checks.visual.warnings;
  assert.equal(report.checks.visual.warnings.length, 1);
  assert.equal(warning.metric, 'maxRegionLumaChangeError');
  assert.equal(warning.timeSeconds, 0.5);
  assert.equal(warning.threshold, 4);
  assert.ok(warning.difference > warning.threshold);
  assert.deepEqual(warning.imagePaths, [
    join(directory, 'report', 'frame-000029.png'),
    join(directory, 'report', 'frame-000030.png'),
  ]);
  await Promise.all(warning.imagePaths.map((image: string) => access(image)));
  assert.deepEqual(JSON.parse(await readFile(report.path, 'utf8')), report);
});

test('export verification reports a decode failure independently of review', async (t) => {
  const directory = await testDirectory(t, 'verify-decode-');
  const preview = join(directory, 'preview.mp4');
  const damaged = join(directory, 'damaged.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=s=64x64:r=30:d=0.1',
    '-c:v',
    'libx264',
    preview,
  ]);
  await writeFile(damaged, (await readFile(preview)).subarray(0, 64));
  const result = run(
    'verify',
    'export',
    damaged,
    '--against',
    preview,
    '--output',
    join(directory, 'report'),
  );
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'failed');
  assert.equal(report.checks.decode.status, 'failed');
  assert.equal(report.checks.decode.inputs.preview.status, 'passed');
  assert.equal(report.checks.decode.inputs.export.status, 'failed');
  assert.equal(report.checks.visual.status, 'not-run');
  assert.equal(report.checks.frameTiming.status, 'not-run');
});

test('export verification accepts the renderer’s rounded delivery duration', async (t) => {
  const directory = await testDirectory(t, 'rounded-export-verification-');
  const definition = join(directory, 'rounded.video.ts');
  await writeFile(
    definition,
    'export default ' +
      JSON.stringify({
        canvas: { width: 96, height: 128, frameRate: 24, durationFrames: 37 },
        tracks: [
          {
            type: 'video',
            clips: [{ at: 0, duration: 37, text: { content: '37 frames' } }],
          },
        ],
      }),
  );
  const preview = join(directory, 'approved.mp4');
  const delivery = join(directory, 'delivery.mp4');
  json('render', definition, '--output', preview);
  json('render', definition, '--output', delivery, '--fps', '60');
  const result = json(
    'verify',
    'export',
    delivery,
    '--against',
    preview,
    '--expect-fps',
    '60',
    '--output',
    join(directory, 'report'),
  ).data;
  assert.equal(result.timing.expectedFrames, 93);
  assert.equal(result.timing.exportFrames, 93);
  assert.equal(result.timing.previewDurationSeconds, 37 / 24);
  assert.equal(result.timing.expectedDurationSeconds, 93 / 60);
  assert.equal(result.timing.passed, true);
});

test('export verification validates reported cadence, snaps quantized frames, and rejects a shifted preview', async (t) => {
  const directory = await testDirectory(t, 'quantized-export-verification-');
  const preview = join(directory, 'approved.mp4');
  const quantized = join(directory, 'quantized.mp4');
  const shifted = join(directory, 'shifted-preview.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=c=gray:s=96x128:r=30:d=0.2',
    '-vf',
    "drawbox=c=white:t=fill:enable='gte(n,1)'",
    '-c:v',
    'libx264',
    '-bf',
    '0',
    '-video_track_timescale',
    '30000',
    preview,
  ]);
  ffmpeg([
    '-i',
    preview,
    '-c',
    'copy',
    '-video_track_timescale',
    '1000',
    quantized,
  ]);
  for (const reference of [preview, quantized]) {
    const report = json(
      'verify',
      'export',
      quantized,
      '--against',
      reference,
      '--frames',
      '1',
      '--boundary-timestamps',
      '1/30',
      '--output',
      join(directory, reference === preview ? 'pair' : 'self'),
    ).data;
    assert.deepEqual(report.timing.expectedFrameRate, {
      numerator: 30,
      denominator: 1,
    });
    assert.equal(
      report.samples.find(({ frame }: { frame: number }) => frame === 1)
        .previewFrame,
      1,
    );
    assert.equal(report.boundaries[0].frame, 1);
    assert.equal(report.timing.passed, true);
  }
  ffmpeg([
    '-itsoffset',
    '0.1',
    '-i',
    preview,
    '-map',
    '0:v:0',
    '-c',
    'copy',
    shifted,
  ]);
  const result = run(
    'verify',
    'export',
    preview,
    '--against',
    shifted,
    '--frames',
    '1',
    '--output',
    join(directory, 'shifted-report'),
  );
  assert.equal(result.status, 1, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.samples[0].passed, true);
  assert.equal(report.timing.firstTimingMismatch, 0);
  assert.ok(Math.abs(report.timing.previewStartSeconds - 0.1) < 0.000001);
  assert.equal(report.timing.passed, false);
});

test('picture-clock trim keeps the covering frame and picture duration when audio leads', async (t) => {
  const directory = await testDirectory(t, 'picture-clock-trim-');
  const source = join(directory, 'camera.mov');
  ffmpeg([
    '-itsoffset',
    '0.2',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=96x128:r=24:d=2',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=2.2',
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-c:v',
    'libx264',
    '-c:a',
    'pcm_f32le',
    '-video_track_timescale',
    '24000',
    source,
  ]);
  const original = await probeMedia(source);
  assert.ok(
    (original.video?.startTimeSeconds ?? NaN) -
      (original.audio?.startTimeSeconds ?? NaN) >
      0.15,
  );
  const definition = join(directory, 'trim.video.ts');
  const cache = join(directory, 'cache');
  await writeFile(
    definition,
    'export default ' +
      JSON.stringify({
        canvas: { width: 96, height: 128, frameRate: 30, durationFrames: 29 },
        assets: {
          camera: {
            path: 'camera.mov',
            kind: 'video',
            recipe: [
              { type: 'trim', clock: 'picture', start: 31 / 30, end: 2 },
            ],
          },
        },
        tracks: [
          { type: 'video', clips: [{ at: 0, asset: 'camera', sourceOut: 29 }] },
        ],
      }),
  );
  const { data } = json(
    'render',
    definition,
    '--recipe-cache',
    cache,
    '--output',
    join(directory, 'delivery.mp4'),
  );
  const trim = join(cache, data.recipeProcessing.at(-1).key, 'media.mov');
  const { video, audio } = await probeMedia(trim);
  assert.ok(Math.abs((video?.durationSeconds ?? NaN) - 29 / 30) < 0.000001);
  assert.equal(video?.startTimeSeconds, 0);
  assert.ok(Math.abs(audio?.startTimeSeconds ?? NaN) < 1 / 48000);
  const sourceFrames = decodeFrames(source, [24, 25], 96, 128);
  assert.notDeepEqual(sourceFrames.get(24), sourceFrames.get(25));
  const cutFrames = decodeFrames(trim, [0, 1], 96, 128);
  assert.deepEqual(cutFrames.get(0), sourceFrames.get(24));
  assert.deepEqual(cutFrames.get(1), sourceFrames.get(25));
});

test('4K60 preflight and trim retain MP4 edit-list preroll and the exclusive out-point', async (t) => {
  const directory = await testDirectory(t, '4k60-edit-list-');
  const original = join(directory, 'original.mp4');
  const source = join(directory, 'edited.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=96x128:r=30:d=2',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=2',
    '-c:v',
    'libx264',
    '-threads:v',
    '2',
    '-g',
    '12',
    '-bf',
    '3',
    '-c:a',
    'aac',
    original,
  ]);
  ffmpeg([
    '-ss',
    '0.033333',
    '-i',
    original,
    '-t',
    '0.8',
    '-c',
    'copy',
    '-use_editlist',
    '1',
    source,
  ]);
  assert.ok((await readFile(source)).includes(Buffer.from('elst')));
  const { packets } = JSON.parse(
    command('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'packet=dts_time,flags',
      '-of',
      'json',
      source,
    ]).toString(),
  );
  assert.ok(Number(packets[0].dts_time) < 0);
  assert.ok(packets[0].flags.includes('D'));

  const definition = join(directory, 'delivery.video.ts');
  const portable = join(directory, 'portable.video.ts');
  const preset = `import { create4K60Delivery } from '@opencut/sdk';
const delivery = create4K60Delivery(${JSON.stringify({
    canvas: { width: 72, height: 128, frameRate: 30, durationFrames: 9 },
    assets: { camera: { path: 'edited.mp4', kind: 'video' } },
    tracks: [
      {
        type: 'video',
        clips: [
          { asset: 'camera', id: 'preroll-shot', at: 0, sourceOut: 6 },
          {
            asset: 'camera',
            id: 'next-shot',
            at: 6,
            sourceIn: 6,
            sourceOut: 9,
          },
        ],
      },
    ],
  })}, { interpolateShots: ['preroll-shot'] });\n`;
  await writeFile(definition, preset + 'export default delivery;\n');
  // Run the same trim and 60 fps timeline on Linux using frame repetition.
  await writeFile(
    portable,
    preset +
      `
delivery.canvas.width = 72;
delivery.canvas.height = 128;
delivery.assets['camera-4k60'].recipe.pop();
export default delivery;\n`,
  );
  const output = join(directory, 'master.mp4');
  const cache = join(directory, 'cache');
  const plan = json(
    'render',
    'plan',
    definition,
    '--output',
    output,
    '--recipe-cache',
    cache,
    '--skip-encoder-probe',
  ).data;
  assert.equal(plan.delivery.height, 3840);
  assert.deepEqual(plan.delivery.frameRate, { numerator: 60, denominator: 1 });
  assert.equal(plan.delivery.durationSeconds, 0.3);
  assert.deepEqual(
    plan.shots.map(
      ({
        clipId,
        startFrame,
        frameCount,
      }: {
        clipId: string;
        startFrame: number;
        frameCount: number;
      }) => [clipId, startFrame, frameCount],
    ),
    [
      ['preroll-shot', 0, 12],
      ['next-shot', 12, 6],
    ],
  );
  const preflight = plan.recipes[0].pictureTrim;
  assert.deepEqual(preflight.clipIds, ['preroll-shot']);
  assert.equal(preflight.source, source);
  assert.deepEqual(preflight.requestedRange, {
    startSeconds: 0,
    endSeconds: 0.2,
  });
  assert.equal(preflight.strategy, 'decode-from-start');
  assert.equal(preflight.containerStartSeconds, 0);
  assert.equal(preflight.pictureStartSeconds, 0);
  assert.equal(preflight.firstDisplayedFrameSeconds, 0);
  assert.equal(preflight.firstRetainedFrameSeconds, 0);
  assert.ok(Math.abs(preflight.lastRetainedFrameSeconds - 5 / 30) < 0.000001);
  await assert.rejects(access(cache), { code: 'ENOENT' });

  const { data } = json(
    'render',
    portable,
    '--recipe-cache',
    cache,
    '--output',
    output,
  );
  const trim = join(cache, data.recipeProcessing[0].key, 'media.mov');
  const { video, audio } = await probeMedia(trim);
  assert.equal(video?.frameCount, 6);
  assert.equal(video?.startTimeSeconds, 0);
  assert.equal(video?.durationSeconds, 0.2);
  assert.ok(Math.abs(audio?.startTimeSeconds ?? Infinity) <= 1 / 48000);
  assert.ok(Math.abs((audio?.durationSeconds ?? NaN) - 0.2) <= 1 / 48000);
  const originalFrames = decodeFrames(source, [0, 5, 6], 96, 128);
  const trimmedFrames = decodeFrames(trim, [0, 5], 96, 128);
  assert.deepEqual(trimmedFrames.get(0), originalFrames.get(0));
  assert.deepEqual(trimmedFrames.get(5), originalFrames.get(5));
  assert.notDeepEqual(trimmedFrames.get(5), originalFrames.get(6));
  const delivered = await probeMedia(output);
  assert.equal(delivered.video?.frameRate, 60);
  assert.equal(delivered.video?.frameCount, 18);
  assert.equal(delivered.video?.durationSeconds, 0.3);
  assert.equal(delivered.audio?.durationSeconds, 0.3);

  await t.test('reports an uncovered in-point before processing', async () => {
    const toolDirectory = join(directory, 'tools');
    await mkdir(toolDirectory);
    const ffprobePath = command('sh', ['-c', 'command -v ffprobe'])
      .toString()
      .trim();
    // Model a source whose metadata still advertises zero but whose first
    // displayed frame is absent. All other probes read the real fixture.
    await writeFile(
      join(toolDirectory, 'ffprobe'),
      `#!/bin/sh
for arg do
  if [ "$arg" = "-read_intervals" ]; then
    "$OPENCUT_TEST_FFPROBE" "$@" | sed '1d'
    exit $?
  fi
done
exec "$OPENCUT_TEST_FFPROBE" "$@"
`,
      { mode: 0o700 },
    );
    const blocked = runCli(
      [
        'render',
        'plan',
        definition,
        '--output',
        join(directory, 'blocked.mp4'),
        '--recipe-cache',
        cache,
        '--skip-encoder-probe',
      ],
      {
        OPENCUT_TEST_FFPROBE: ffprobePath,
        PATH: toolDirectory + delimiter + process.env.PATH,
      },
    );
    assert.equal(blocked.status, 1, blocked.stdout || blocked.stderr);
    const { error } = JSON.parse(blocked.stderr);
    assert.equal(error.code, 'PICTURE_TRIM_UNCOVERED');
    assert.match(error.message, /preroll-shot.*Requested \[0, 0\.2\)/);
    assert.deepEqual(error.pictureTrim.clipIds, ['preroll-shot']);
    assert.equal(error.pictureTrim.assetId, 'camera-4k60');
    assert.equal(error.pictureTrim.source, source);
    assert.deepEqual(error.pictureTrim.requestedRange, {
      startSeconds: 0,
      endSeconds: 0.2,
    });
    assert.equal(error.pictureTrim.containerStartSeconds, 0);
    assert.equal(error.pictureTrim.pictureStartSeconds, 0);
    assert.ok(
      Math.abs(error.pictureTrim.firstDisplayedFrameSeconds - 1 / 30) <
        0.000001,
    );
    assert.match(error.pictureTrim.nextAction, /rerun recipes validate/);
  });
});

test('4K60 delivery renders a scaled backdrop blur above 48 pixels', async (t) => {
  const directory = await testDirectory(t, '4k60-blur-');
  patches(directory, 30, 2);
  await writeFile(
    join(directory, 'glass.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="400"><rect width="200" height="400" fill="white" fill-opacity="0.35"/></svg>',
  );
  const variant = join(directory, 'delivery.video.ts');
  await writeFile(
    variant,
    `import { create4K60Delivery } from '@opencut/sdk';
export default create4K60Delivery(${JSON.stringify({
      canvas: { width: 1080, height: 1920, frameRate: 30, durationFrames: 2 },
      assets: {
        picture: { path: 'patches.mov', kind: 'video' },
        glass: {
          path: 'glass.svg',
          kind: 'graphic',
          renderer: 'svg',
          width: 200,
          height: 400,
        },
      },
      tracks: [
        {
          id: 'picture-track',
          type: 'video',
          clips: [{ asset: 'picture', at: 0, sourceOut: 2 }],
        },
        {
          id: 'glass-track',
          type: 'video',
          clips: [{ asset: 'glass', at: 0, duration: 2 }],
        },
      ],
      visualGroups: [
        { id: 'blur-group', tracks: ['glass-track'], backdropBlur: 40 },
      ],
    })});\n`,
  );
  const output = join(directory, 'master.mp4');
  const { data } = json(
    'render',
    variant,
    '--output',
    output,
    '--encoder',
    'software',
    '--quality',
    'fast',
  );
  assert.equal(data.width, 2160);
  assert.equal(data.height, 3840);
  assert.equal(data.frameCount, 4);
  assert.deepEqual(data.frameRate, { numerator: 60, denominator: 1 });
  ffmpeg(['-i', output, '-f', 'null', '-']);
});

test('4K60 delivery plan distinguishes shot interpolation, native frames, and repetition', async (t) => {
  try {
    await access(resolve('packages/media/dist/video-interpolate'));
  } catch {
    return t.skip('Build the macOS VideoToolbox interpolation worker.');
  }
  const directory = await testDirectory(t, '4k60-preset-');
  patches(directory, 30, 18);
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=c=gray:s=96x128:r=60:d=0.5',
    '-c:v',
    'libx264',
    join(directory, 'native.mp4'),
  ]);
  const shots = [0, 150, 300, 450, 600, 750, 900, 1050, 1188].map((at, i) => ({
    at,
    id: `shot-${i + 1}`,
    asset: 'camera',
    sourceIn: 3,
    sourceOut: 9,
  }));
  const approved = join(directory, 'approved.video.ts');
  const variant = join(directory, 'delivery.video.ts');
  await writeFile(
    approved,
    'export default ' +
      JSON.stringify({
        canvas: {
          width: 1080,
          height: 1920,
          frameRate: 30,
          durationFrames: 1623,
        },
        assets: {
          camera: { path: 'patches.mov', kind: 'video' },
          native: { path: 'native.mp4', kind: 'video' },
        },
        tracks: [
          {
            type: 'video',
            clips: [
              ...shots,
              { id: 'native-shot', asset: 'native', at: 1200, sourceOut: 6 },
              { id: 'repeated', asset: 'camera', at: 1210, sourceOut: 6 },
            ],
          },
        ],
      }),
  );
  await writeFile(
    variant,
    `import approved from './approved.video.ts';
import { create4K60Delivery } from '@opencut/sdk';
export default create4K60Delivery(approved, ${JSON.stringify({
      interpolateShots: shots.map(({ id }) => id),
      nativeSources: ['native'],
    })});\n`,
  );
  const plan = json(
    'render',
    'plan',
    variant,
    '--output',
    join(directory, 'master.mp4'),
  ).data;
  assert.deepEqual(plan.composition, {
    width: 2160,
    height: 3840,
    frameRate: { numerator: 60, denominator: 1 },
    frameCount: 3246,
    durationSeconds: 54.1,
  });
  assert.deepEqual(plan.delivery, plan.composition);
  assert.equal(plan.recipes.length, 18);
  const byId = new Map<
    string,
    { method: string; startFrame: number; startSeconds: number }
  >(plan.shots.map((shot: { clipId: string }) => [shot.clipId, shot]));
  assert.equal(byId.get('shot-9')?.method, 'interpolation');
  assert.equal(byId.get('shot-9')?.startFrame, 2376);
  assert.equal(byId.get('shot-9')?.startSeconds, 39.6);
  assert.equal(byId.get('native-shot')?.method, 'native');
  assert.equal(byId.get('repeated')?.method, 'frame-repetition');
});

test('full picture coverage reports an omitted source tail before encoding', async (t) => {
  const directory = await testDirectory(t, 'source-coverage-tail-');
  const source = join(directory, 'behind-the-scenes.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=s=48x64:r=30:d=20',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=48000:cl=stereo:d=20',
    '-vf',
    'trim=end_frame=586,settb=1/30000,setpts=N*1000-max(N-557\\,0)*820/28',
    '-enc_time_base',
    '1/30000',
    '-fps_mode',
    'passthrough',
    '-video_track_timescale',
    '30000',
    '-c:v',
    'libx264',
    '-bf',
    '0',
    '-bsf:v',
    "setts=duration='if(eq(N,585),1000,DURATION)'",
    '-c:a',
    'aac',
    source,
  ]);
  const definition = join(directory, 'edit.video.ts');
  const output = join(directory, 'delivery.mp4');
  await writeFile(
    definition,
    'export default ' +
      JSON.stringify({
        canvas: { width: 48, height: 64, frameRate: 30 },
        assets: {
          bts: {
            path: 'behind-the-scenes.mp4',
            kind: 'video',
            requireFullPicture: true,
          },
        },
        tracks: [
          { type: 'video', clips: [{ asset: 'bts', at: 0, sourceOut: 557 }] },
          { type: 'audio', clips: [{ asset: 'bts', at: 0, sourceOut: 585 }] },
        ],
      }),
  );
  const validation = run('validate', definition);
  assert.equal(validation.status, 1, validation.stderr);
  assert.ok(validation.stdout, validation.stderr);
  const { ok, sourceCoverage } = JSON.parse(validation.stdout);
  assert.equal(ok, false);
  const [check] = sourceCoverage.checks;
  assert.equal(check.assetId, 'bts');
  assert.equal(check.status, 'incomplete');
  assert.equal(check.missingRanges.length, 1);
  const [tail] = check.missingRanges;
  assert.deepEqual([tail.startFrame, tail.endFrame], [557, 586]);
  assert.equal(tail.startSeconds.toFixed(3), '18.567');
  assert.equal(tail.endSeconds.toFixed(3), '19.506');

  const render = run('render', definition, '-o', output);
  assert.equal(render.status, 1, render.stderr);
  const failure = JSON.parse(render.stderr.trim().split('\n').at(-1)!);
  assert.equal(failure.error.code, 'SOURCE_PICTURE_COVERAGE_FAILED');
  assert.deepEqual(failure.sourceCoverage, sourceCoverage);
  await assert.rejects(access(output), { code: 'ENOENT' });
});

test('full picture coverage finds gaps between retained endpoints', async (t) => {
  const directory = await testDirectory(t, 'source-coverage-gap-');
  patches(directory, 30, 12);
  const definition = join(directory, 'edit.video.ts');
  await writeFile(
    definition,
    'export default ' +
      JSON.stringify({
        canvas: { width: 192, height: 256, frameRate: 30 },
        assets: {
          original: {
            path: 'patches.mov',
            kind: 'video',
            requireFullPicture: true,
          },
        },
        tracks: [
          {
            type: 'video',
            clips: [
              { asset: 'original', at: 0, sourceOut: 4 },
              { asset: 'original', at: 4, sourceIn: 7, sourceOut: 12 },
            ],
          },
        ],
      }),
  );
  const result = run(
    'render',
    'plan',
    definition,
    '-o',
    join(directory, 'delivery.mp4'),
    '--source-samples',
  );
  assert.equal(result.status, 1, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.ok, false);
  assert.equal(plan.shots[0].cutSamples.frames[0].sourceFrame, 0);
  assert.equal(plan.shots[1].cutSamples.frames.at(-1).sourceFrame, 11);
  const [check] = plan.sourceCoverage.checks;
  assert.equal(check.status, 'incomplete');
  assert.deepEqual(
    check.missingRanges.map(
      ({ startFrame, endFrame }: { startFrame: number; endFrame: number }) => [
        startFrame,
        endFrame,
      ],
    ),
    [[4, 7]],
  );
});

test('split full source stays complete when delivered with repeated frames', async (t) => {
  const directory = await testDirectory(t, 'source-coverage-complete-');
  patches(directory, 30, 12);
  const definition = join(directory, 'edit.video.ts');
  const output = join(directory, 'delivery.mp4');
  await writeFile(
    definition,
    'export default ' +
      JSON.stringify({
        canvas: { width: 192, height: 256, frameRate: 30 },
        assets: {
          original: {
            path: 'patches.mov',
            kind: 'video',
            requireFullPicture: true,
          },
          alias: { path: 'patches.mov', kind: 'video' },
        },
        tracks: [
          {
            type: 'video',
            clips: [
              { asset: 'original', at: 0, sourceOut: 6 },
              { asset: 'alias', at: 8, sourceIn: 6, sourceOut: 12 },
            ],
          },
        ],
      }),
  );
  const plan = json(
    'render',
    'plan',
    definition,
    '-o',
    output,
    '--fps',
    '60',
    '--source-samples',
  ).data;
  assert.equal(plan.delivery.frameRate.numerator, 60);
  assert.equal(plan.shots[0].cutSamples.frames[1].kind, 'hold');
  const trace = json(
    'render',
    'plan',
    definition,
    '-o',
    output,
    '--fps',
    '60',
    '--source-samples',
    '--frames',
    '7,13,20,7',
  ).data;
  assert.deepEqual(trace.sourceSampleRequest.frames, [7, 13, 20, 7]);
  assert.deepEqual(trace.sourceSampleRequest.withoutVideoLayer, [13]);
  assert.equal(trace.shots[0].cutSamples.frames.length, 1);
  assert.equal(trace.shots[0].cutSamples.frames[0].kind, 'hold');
  assert.equal(trace.shots[0].cutSamples.frames[0].sourceFrame, 3);
  assert.equal(trace.shots[1].cutSamples.frames[0].sourceFrame, 8);
  assert.equal(
    run(
      'render',
      'plan',
      definition,
      '-o',
      output,
      '--fps',
      '60',
      '--source-samples',
      '--frames',
      '28',
    ).status,
    1,
  );
  await assert.rejects(access(output), { code: 'ENOENT' });
  const result = json('render', definition, '-o', output, '--fps', '60').data;
  verifyVideoTimestamps(output, { numerator: 60, denominator: 1 }, 28);
  const report = JSON.parse(await readFile(result.renderReport, 'utf8'));
  assert.deepEqual(report.sourceCoverage, plan.sourceCoverage);
  assert.equal(report.sourceCoverage.basis, 'timeline-sampling-plan');
  assert.equal(report.sourceCoverage.encodedMp4, 'not-checked');
  const [check] = report.sourceCoverage.checks;
  assert.equal(check.status, 'complete');
  assert.equal(check.sourceFrameCount, 12);
  assert.deepEqual(check.missingRanges, []);
});

test('full picture coverage reports unverified recipe frame mapping', async (t) => {
  const directory = await testDirectory(t, 'source-coverage-recipe-');
  patches(directory, 30, 12);
  const definition = join(directory, 'edit.video.ts');
  const output = join(directory, 'delivery.mp4');
  await writeFile(
    definition,
    'export default ' +
      JSON.stringify({
        canvas: { width: 192, height: 256, frameRate: 30 },
        assets: {
          original: {
            path: 'patches.mov',
            kind: 'video',
            requireFullPicture: true,
            recipe: [{ type: 'frameRate', numerator: 15 }],
          },
        },
        tracks: [
          {
            type: 'video',
            clips: [{ asset: 'original', at: 0, sourceOut: 12 }],
          },
        ],
      }),
  );
  const plan = json('render', 'plan', definition, '-o', output).data;
  const { data } = json('render', definition, '-o', output);
  const report = JSON.parse(await readFile(data.renderReport, 'utf8'));
  assert.deepEqual(report.sourceCoverage, plan.sourceCoverage);
  assert.equal(plan.sourceCoverage.checks[0].status, 'unverified');
  assert.equal(
    plan.sourceCoverage.checks[0].reason,
    'recipe-source-mapping-unavailable',
  );
  assert.equal(plan.sourceCoverage.checks[0].missingRanges, undefined);
  assert.equal(plan.sourceCoverage.fullyVerified, false);
  await writeFile(
    definition,
    (await readFile(definition, 'utf8')).replace(
      '"requireFullPicture":true',
      '"requireFullPicture":"strict"',
    ),
  );
  const strict = run('validate', definition);
  assert.equal(strict.status, 1, strict.stderr);
  assert.equal(JSON.parse(strict.stdout).sourceCoverage.ok, false);
  const blocked = join(directory, 'blocked.mp4');
  const render = run('render', definition, '-o', blocked);
  assert.equal(render.status, 1, render.stderr);
  assert.match(render.stderr, /SOURCE_PICTURE_COVERAGE_FAILED/);
  await assert.rejects(access(blocked), { code: 'ENOENT' });
});

test('structural render planning skips an unavailable hardware encoder', async (t) => {
  const directory = await testDirectory(t, 'encoder-probe-');
  patches(directory, 30, 12);
  const definition = join(directory, 'edit.video.ts');
  await writeFile(
    definition,
    'export default ' +
      JSON.stringify({
        canvas: { width: 192, height: 256, frameRate: 30 },
        assets: { original: { path: 'patches.mov', kind: 'video' } },
        tracks: [
          {
            type: 'video',
            clips: [{ asset: 'original', at: 0, sourceOut: 12 }],
          },
        ],
      }),
  );
  const realFfmpeg = command('which', ['ffmpeg']).toString().trim();
  await writeFile(
    join(directory, 'ffmpeg'),
    `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    hevc_videotoolbox)
      printf '%s\\n' 'Error creating compression session: -12908' >&2
      exit 1 ;;
    -encoders)
      printf '%s\\n' 'Unexpected encoder listing' >&2
      exit 1 ;;
  esac
done
exec "$OPENCUT_TEST_REAL_FFMPEG" "$@"
`,
    { mode: 0o755 },
  );
  const plan = (...extra: string[]) =>
    runCli(
      [
        'render',
        'plan',
        definition,
        '-o',
        join(directory, 'delivery.mp4'),
        '--codec',
        'hevc',
        '--encoder',
        'videotoolbox',
        '--width',
        '2880',
        '--height',
        '3840',
        '--fps',
        '60',
        '--source-samples',
        ...extra,
      ],
      {
        PATH: [directory, process.env.PATH].join(delimiter),
        OPENCUT_TEST_REAL_FFMPEG: realFfmpeg,
      },
    );
  const skipped = plan('--skip-encoder-probe');
  assert.equal(skipped.status, 0, skipped.stderr);
  const data = JSON.parse(skipped.stdout);
  assert.equal(data.ok, true);
  assert.equal(data.encoderReadiness, 'not-checked');
  assert.equal(data.sourceCoverage, undefined);
  assert.equal(data.encoder.name, 'hevc_videotoolbox');
  assert.deepEqual(data.delivery, {
    width: 2880,
    height: 3840,
    frameRate: { numerator: 60, denominator: 1 },
    frameCount: 24,
    durationSeconds: 0.4,
  });
  assert.equal(data.composition.frameCount, 12);
  assert.deepEqual(
    data.pictureRanges.map(
      ({ startFrame, endFrame }: { startFrame: number; endFrame: number }) => [
        startFrame,
        endFrame,
      ],
    ),
    [[0, 12]],
  );
  assert.equal(data.shots[0].cutSamples.frames.at(-1).sourceFrame, 11);

  const checked = plan();
  assert.equal(checked.status, 1, checked.stderr);
  const { error } = JSON.parse(checked.stderr);
  assert.equal(error.code, 'ENCODER_PROBE_FAILED');
  assert.equal(error.encoderProbe.status, 'failed');
  assert.equal(error.encoderProbe.stage, 'test-encode');
  assert.equal(error.encoderProbe.encoder, 'hevc_videotoolbox');
  assert.match(error.encoderProbe.detail, /-12908/);
});

test('limited BT.709 picture stays continuous across cache and bounded picture seams', async (t) => {
  const directory = await testDirectory(t, 'cli-weak-seams-');
  patches(directory);
  const definition = join(directory, 'seams.video.ts');
  const recipe = join(directory, 'recipes');
  const cache = join(directory, 'pictures');
  const base = {
    canvas: { width: 192, height: 256, frameRate: 60, durationFrames: 40 },
    assets: { shot: { path: 'patches.mov', kind: 'video' } },
    tracks: [
      {
        type: 'video',
        clips: [{ id: 'full-shot', asset: 'shot', at: 0, sourceOut: 40 }],
      },
    ],
  };
  const write = (count: number) =>
    writeFile(
      definition,
      'export default ' +
        JSON.stringify({
          ...base,
          tracks: [
            ...base.tracks,
            ...(count
              ? [
                  {
                    type: 'text',
                    clips: Array.from({ length: count }, (_, i) => ({
                      at: i + 4,
                      duration: 1,
                      text: { content: 'invisible' },
                      visual: { opacity: 0 },
                    })),
                  },
                ]
              : []),
          ],
        }),
    );
  const render = (name: string, ...extra: string[]) =>
    json(
      'render',
      definition,
      '--output',
      join(directory, name + '.mp4'),
      '--recipe-cache',
      recipe,
      '--codec',
      'hevc',
      ...extra,
    );
  await write(0);
  const baseRender = render('unsegmented');
  assert.ok(!baseRender.data.pictureRanges);
  await write(1);
  const cold = render('segmented', '--picture-cache', cache);
  const warm = render('cache-hit', '--picture-cache', cache);
  assert.deepEqual(
    cold.data.pictureRanges.map(
      ({ startFrame }: { startFrame: number }) => startFrame,
    ),
    [0, 4, 5],
  );
  assert.ok(
    warm.data.pictureRanges.every(
      ({ status }: { status: string }) => status === 'reused',
    ),
  );
  assert.deepEqual(raw(cold.data.path), raw(warm.data.path));
  await write(34);
  const bounded = render('bounded');
  assert.ok(bounded.data.pictureRanges.length > 1);
  const reportPath = join(directory, 'bounded.render.json');
  await writeFile(reportPath, JSON.stringify(bounded.data));
  const verification = json(
    'verify',
    'export',
    bounded.data.path,
    '--against',
    baseRender.data.path,
    '--render-report',
    reportPath,
    '--output',
    join(directory, 'verification'),
  ).data;
  for (const { startFrame } of bounded.data.pictureRanges.slice(1))
    assert.ok(
      verification.boundaries.some(
        ({ frame, reasons }: { frame: number; reasons: string[] }) =>
          frame === startFrame && reasons.includes('picture-range'),
      ),
    );
  const frames = [
    ...new Set([
      3,
      4,
      5,
      ...bounded.data.pictureRanges
        .slice(1)
        .flatMap(({ startFrame }: { startFrame: number }) => [
          startFrame - 1,
          startFrame,
        ]),
    ]),
  ];
  const reference = decodeFrames(baseRender.data.path, frames, 192, 256);
  for (const result of [baseRender, cold, warm, bounded]) {
    assert.deepEqual(colorInfo(result.data.path), expected);
    const decoded = decodeFrames(result.data.path, frames, 192, 256);
    for (const frame of frames)
      assert.ok(
        worst(reference.get(frame)!, decoded.get(frame)!) <= 4,
        `RGB error at frame ${frame}`,
      );
    for (const frame of [
      4,
      ...bounded.data.pictureRanges
        .slice(1)
        .map(({ startFrame }: { startFrame: number }) => startFrame),
    ])
      assert.ok(
        worst(decoded.get(frame - 1)!, decoded.get(frame)!) <= 4,
        `RGB seam at ${frame}`,
      );
  }
  const picture = join(cache, 'picture-v1');
  let losslessFrame: Buffer | undefined;
  let intermediate = '';
  for (const key of (await readdir(picture)).filter((item) =>
    /^[a-f0-9]{64}$/.test(item),
  )) {
    intermediate = join(picture, key, 'media.mkv');
    assert.deepEqual(colorInfo(intermediate), expected);
    const bytes = raw(intermediate);
    const stride = (192 * 256 * 3) / 2;
    for (let i = 0; i < bytes.length; i += stride) {
      const frame = bytes.subarray(i, i + stride);
      losslessFrame ??= frame;
      assert.deepEqual(frame, losslessFrame);
    }
  }
  assert.ok(losslessFrame);
  // Recreate the 0.6.0 transport and compare metadata and the pixel payload.
  const legacy = join(directory, 'legacy.nut');
  ffmpeg(['-i', intermediate, '-c:v', 'copy', legacy]);
  const legacyColor = colorInfo(legacy);
  assert.deepEqual(raw(legacy), raw(intermediate));
  t.diagnostic(
    `Legacy NUT probe returned ${JSON.stringify(legacyColor)}. Lossless stage bytes were exact.`,
  );
  const progressed = new Set(cold.progress.map(({ stage }) => stage));
  for (const stage of ['composition', 'encoding', 'verification'])
    assert.ok(progressed.has(stage));
});

test('hardware delivery exercises limited BT.709 at 2160×3840, 60 fps and separates encoded cache settings', async (t) => {
  if (process.platform !== 'darwin')
    return t.skip('VideoToolbox requires macOS');
  const probe = spawnSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=s=2160x3840:r=60',
    '-frames:v',
    '2',
    '-c:v',
    'hevc_videotoolbox',
    '-allow_sw',
    '0',
    '-f',
    'null',
    '-',
  ]);
  if (probe.status !== 0) return t.skip('HEVC hardware session unavailable');
  const directory = await testDirectory(t, 'hardware-4k60-');
  patches(directory, 60, 8);
  const definition = join(directory, 'hardware.video.ts');
  await writeFile(
    definition,
    'export default ' +
      JSON.stringify({
        canvas: { width: 192, height: 256, frameRate: 60, durationFrames: 8 },
        assets: { shot: { path: 'patches.mov', kind: 'video' } },
        tracks: [
          { type: 'video', clips: [{ asset: 'shot', at: 0, sourceOut: 8 }] },
          {
            type: 'text',
            clips: [
              {
                at: 4,
                duration: 1,
                text: { content: 'hidden' },
                visual: { opacity: 0 },
              },
            ],
          },
        ],
      }),
  );
  const cache = join(directory, 'pictures');
  const output = join(directory, 'hardware.mp4');
  const shared = [
    '--codec',
    'hevc',
    '--width',
    '2160',
    '--height',
    '3840',
    '--fps',
    '60',
    '--picture-cache',
    cache,
    '--recipe-cache',
    join(directory, 'recipes'),
  ];
  const rendered = json(
    'render',
    definition,
    '--output',
    output,
    '--encoder',
    'videotoolbox',
    '--picture-version',
    'save',
    ...shared,
  ).data;
  assert.equal(rendered.encoder.name, 'hevc_videotoolbox');
  assert.equal(rendered.encoder.settings.allowSoftware, false);
  assert.deepEqual([rendered.width, rendered.height], [2160, 3840]);
  assert.deepEqual(colorInfo(output), expected);
  verifyVideoTimestamps(output, { numerator: 60, denominator: 1 }, 8);
  const decoded = ffmpeg([
    '-i',
    output,
    '-vf',
    "select='between(n,3,4)',scale=192:256",
    '-fps_mode',
    'passthrough',
    '-c:v',
    'rawvideo',
    '-pix_fmt',
    'rgb24',
    '-threads',
    '1',
    '-f',
    'rawvideo',
    '-',
  ]);
  const stride = 192 * 256 * 3;
  assert.equal(decoded.length, stride * 2);
  assert.ok(worst(decoded.subarray(0, stride), decoded.subarray(stride)) <= 8);
  const reused = json(
    'render',
    definition,
    '--output',
    join(directory, 'reused.mp4'),
    '--encoder',
    'auto',
    '--picture-version',
    rendered.pictureVersion.id,
    ...shared,
  ).data;
  assert.equal(reused.pictureVersion.status, 'reused');
  const mismatch = run(
    'render',
    definition,
    '--output',
    join(directory, 'mismatch.mp4'),
    '--picture-version',
    rendered.pictureVersion.id,
    ...shared,
  );
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /video export settings changed/);
});

test('source framing resolves left-anchored pixels in preview and export and keeps legacy crop semantics', async (t) => {
  const directory = await testDirectory(t, 'source-framing-');
  const source = join(directory, 'asymmetric.png');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=red:s=120x160,drawbox=x=90:y=0:w=30:h=160:color=blue:t=fill',
    '-frames:v',
    '1',
    '-threads',
    '1',
    source,
  ]);
  const definition = join(directory, 'framing.video.ts');
  const frame = join(directory, 'preview.png');
  const output = join(directory, 'export.mp4');
  const window = { x: 0, y: 0, width: 90, height: 160 };
  const write = (visual: object) =>
    writeFile(
      definition,
      'export default ' +
        JSON.stringify({
          canvas: { width: 90, height: 160, frameRate: 24, durationFrames: 4 },
          assets: { source: { path: 'asymmetric.png', kind: 'image' } },
          tracks: [
            {
              type: 'video',
              clips: [{ asset: 'source', at: 0, duration: 4, visual }],
            },
          ],
        }),
    );
  await write({ fit: 'cover', sourceWindow: window });
  const inspect = () =>
    json('timeline', 'inspect', definition, '--frame', '0').data.visualClips[0];
  const framing = inspect().framing;
  assert.deepEqual(framing.sourceWindow, window);
  assert.deepEqual(framing.destinationBounds, window);
  assert.deepEqual(framing.visibleSourceRegion.polygon, [
    { x: 0, y: 0 },
    { x: 90, y: 0 },
    { x: 90, y: 160 },
    { x: 0, y: 160 },
  ]);
  json('preview', 'frame', definition, '--output', frame, '--frame', '0');
  json(
    'render',
    definition,
    '--output',
    output,
    '--recipe-cache',
    join(directory, 'recipes'),
  );
  for (const image of [frame, output]) {
    const buffer = decodeFrames(image, [0], 90, 160).get(0)!;
    const i = (80 * 90 + 86) * 3;
    assert.ok(buffer[i]! > 220 && buffer[i + 2]! < 30);
  }
  await write({ fit: 'cover', sourceWindow: window, rotation: 30 });
  assert.ok(inspect().framing.visibleSourceRegion.polygon.length > 4);
  await write({
    fit: 'cover',
    crop: { left: 0.1, top: 0, right: 0, bottom: 0 },
  });
  const legacy = inspect().framing;
  assert.equal(legacy.sourceWindow.width, 120);
  assert.equal(legacy.destinationBounds.x, 9);
  assert.ok(legacy.visibleSourceRegion.polygon[0].x > 9);
  const legacyImage = join(directory, 'legacy.png');
  json('preview', 'frame', definition, '--output', legacyImage, '--frame', '0');
  const legacyPixels = decodeFrames(legacyImage, [0], 90, 160).get(0)!;
  assert.ok(legacyPixels[(80 * 90 + 4) * 3]! < 20);
  assert.ok(legacyPixels[(80 * 90 + 86) * 3 + 2]! > 220);
  for (const visual of [
    { fit: 'cover', sourceWindow: { ...window, x: 31 } },
    { sourceWindow: window },
    { fit: 'cover', sourceWindow: { ...window, x: -1 } },
  ]) {
    await write(visual);
    const error = run(
      'validate',
      definition,
      '--recipe-cache',
      join(directory, 'recipes'),
    );
    assert.equal(error.status, 1);
    assert.match(error.stderr, /sourceWindow/);
  }
});

test('contact sheets sample both sides of cuts and read the finished MP4 independently of source files', async (t) => {
  const directory = await testDirectory(t, 'frame-qa-');
  const definition = join(directory, 'qa.video.ts');
  const image = join(directory, 'shot.png');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=red:s=128x128',
    '-frames:v',
    '1',
    '-threads',
    '1',
    image,
  ]);
  await writeFile(
    definition,
    'export default ' +
      JSON.stringify({
        canvas: { width: 128, height: 128, frameRate: 24, durationFrames: 12 },
        assets: { shot: { kind: 'image', path: 'shot.png' } },
        subtitles: {
          style: {},
          cues: [
            {
              id: 'caption-cue',
              text: 'A caption',
              start: { numerator: 1, denominator: 4 },
              end: { numerator: 7, denominator: 24 },
            },
          ],
        },
        tracks: [
          {
            type: 'video',
            clips: [
              { asset: 'shot', id: 'outgoing', at: 0, duration: 6 },
              {
                asset: 'shot',
                id: 'incoming',
                at: 6,
                duration: 6,
                visual: { x: 70 },
              },
            ],
          },
        ],
      }),
  );
  const output = join(directory, 'edit.mp4');
  const report = json(
    'render',
    definition,
    '--output',
    output,
    '--recipe-cache',
    join(directory, 'recipes'),
    '--picture-cache',
    join(directory, 'pictures'),
  ).data;
  const reportPath = join(directory, 'report.json');
  await writeFile(reportPath, JSON.stringify(report));
  const sheet = json(
    'preview',
    'contact-sheet',
    definition,
    '--output',
    join(directory, 'definition.png'),
    '--around',
    'cuts,captions,picture',
    '--render-report',
    reportPath,
    '--from',
    '4',
    '--to',
    '7',
    '--frames',
    '6,6',
  ).data;
  assert.deepEqual(
    sheet.samples.map(({ frame }: { frame: number }) => frame),
    [5, 6],
  );
  assert.deepEqual(sheet.samples[0].clipIds, ['outgoing']);
  assert.deepEqual(sheet.samples[1].clipIds, ['incoming']);
  assert.ok(
    sheet.samples[1].requests.some(
      ({ reason, id }: { reason: string; id: string }) =>
        reason === 'caption-start' && id === 'caption-cue',
    ),
  );
  assert.ok(
    sheet.samples[1].requests.some(
      ({ reason }: { reason: string }) => reason === 'caption-end',
    ),
  );
  assert.equal(
    sheet.samples[1].requests.filter(
      ({ reason }: { reason: string }) => reason === 'frame',
    ).length,
    1,
  );
  assert.deepEqual(
    JSON.parse(await readFile(sheet.manifestPath, 'utf8')),
    sheet,
  );
  await rm(image);
  const reportOnly = json(
    'preview',
    'contact-sheet',
    output,
    '--output',
    join(directory, 'report-only.png'),
    '--around',
    'cuts,picture',
    '--render-report',
    reportPath,
    '--from',
    '4',
    '--to',
    '7',
  ).data;
  assert.deepEqual(reportOnly.samples[1].clipIds, ['incoming']);
  const decoded = json(
    'preview',
    'contact-sheet',
    output,
    '--output',
    join(directory, 'export.png'),
    '--around',
    'cuts,picture',
    '--definition',
    definition,
    '--render-report',
    reportPath,
    '--from',
    '4',
    '--to',
    '7',
    '--timestamps',
    '1/4',
  ).data;
  assert.deepEqual(
    decoded.samples.map(({ frame }: { frame: number }) => frame),
    [5, 6],
  );
  assert.equal(decoded.input.kind, 'mp4');
  assert.deepEqual(decoded.samples[1].time, { numerator: 1, denominator: 4 });
  assert.deepEqual(decoded.samples[1].clipIds, ['incoming']);
  const mp4Pixels = decodeFrames(output, [5, 6], 128, 128);
  const sheetPixels = decodeFrames(
    decoded.path,
    [0],
    decoded.width,
    decoded.height,
  ).get(0)!;
  for (const [i, frame] of [5, 6].entries()) {
    const offset = (64 * decoded.width + i * decoded.cellWidth + 40) * 3;
    assert.ok(
      worst(
        sheetPixels.subarray(offset, offset + 3),
        mp4Pixels
          .get(frame)!
          .subarray((64 * 128 + 40) * 3, (64 * 128 + 40) * 3 + 3),
      ) <= 2,
    );
  }
  const rejected = run(
    'preview',
    'contact-sheet',
    output,
    '--frames',
    '12',
    '--output',
    join(directory, 'out-of-range.png'),
  );
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /outside/);
});

test('MP4 timestamps select by variable-frame-rate presentation time', async (t) => {
  const directory = await testDirectory(t, 'vfr-frame-qa-');
  const media = join(directory, 'vfr.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=128x128:rate=10:duration=1',
    '-vf',
    "select='eq(n,0)+eq(n,1)+eq(n,4)+eq(n,7)'",
    '-fps_mode',
    'passthrough',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    media,
  ]);
  const { data } = json(
    'preview',
    'contact-sheet',
    media,
    '--output',
    join(directory, 'vfr.png'),
    '--timestamps',
    '0.3,0.4,0.5,0.7',
  );
  assert.deepEqual(
    data.samples.map(({ frame, time }: { frame: number; time: unknown }) => [
      frame,
      time,
    ]),
    [
      [1, { numerator: 1, denominator: 10 }],
      [2, { numerator: 2, denominator: 5 }],
      [3, { numerator: 7, denominator: 10 }],
    ],
  );
  assert.equal(data.samples[1].requests.length, 2);
});

test('dependency inspection reads nested graphic resources and known artifacts without tree changes', async (t) => {
  const directory = await testDirectory(t, 'dependencies-');
  const cache = join(directory, 'cache');
  patches(directory, 60, 8);
  const definition = join(directory, 'deps.video.ts');
  await writeFile(
    join(directory, 'badge.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="red"/></svg>',
  );
  const config = {
    canvas: { width: 192, height: 256, frameRate: 60, durationFrames: 8 },
    assets: {
      shot: {
        kind: 'video',
        path: 'patches.mov',
        recipe: [{ type: 'resize', width: 96, height: 128 }],
      },
      same: { kind: 'video', path: 'patches.mov' },
      badge: {
        kind: 'graphic',
        renderer: 'svg',
        path: 'badge.svg',
        width: 16,
        height: 16,
      },
    },
    tracks: [
      { type: 'video', clips: [{ asset: 'shot', at: 0, sourceOut: 8 }] },
      {
        type: 'video',
        clips: [
          { asset: 'badge', at: 0, duration: 8, visual: { scale: 0.25 } },
        ],
      },
    ],
  };
  await writeFile(definition, 'export default ' + JSON.stringify(config));
  const output = join(directory, 'export.mp4');
  const rendered = json(
    'render',
    definition,
    '--output',
    output,
    '--recipe-cache',
    cache,
    '--picture-cache',
    cache,
  );
  assert.ok(
    rendered.progress.some(
      ({ stage, status }) => stage === 'recipe' && status === 'completed',
    ),
  );
  assert.ok(
    rendered.progress.some(
      ({ stage, clipId }) => stage === 'graphics' && clipId,
    ),
  );
  const renderReport = join(directory, 'render.json');
  await writeFile(renderReport, JSON.stringify(rendered.data));
  await writeFile(
    join(directory, 'Card.tsx'),
    "import './card.css'; export default function Card() { return <div>Card</div> }",
  );
  await writeFile(join(directory, 'card.css'), "@import './inner.css';");
  await writeFile(
    join(directory, 'inner.css'),
    "div { background: url('./texture.png'); }",
  );
  const texture = join(directory, 'texture.png');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=green:s=16x16',
    '-frames:v',
    '1',
    '-threads',
    '1',
    texture,
  ]);
  await writeFile(join(directory, 'unknown.mp4'), 'unknown provenance');
  await writeFile(
    definition,
    'export default ' +
      JSON.stringify({
        ...config,
        assets: {
          ...config.assets,
          missing: { kind: 'audio', path: 'missing.wav' },
          card: {
            kind: 'graphic',
            renderer: 'react',
            path: 'Card.tsx',
            durationFrames: 8,
          },
          missingCard: {
            kind: 'graphic',
            renderer: 'react',
            path: 'missing.tsx',
            durationFrames: 8,
          },
        },
      }),
  );
  const tree = async () => {
    const files = (
      await readdir(directory, { recursive: true, withFileTypes: true })
    )
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort();
    return Promise.all(
      files.map(async (path) => [
        path,
        (await readFile(path)).toString('base64'),
      ]),
    );
  };
  const before = await tree();
  const result = json(
    'inspect',
    'dependencies',
    definition,
    '--recipe-cache',
    cache,
    '--artifact-root',
    directory,
    '--render-report',
    renderReport,
  ).data;
  const get = (file: string) =>
    result.files.find(
      ({ relativePath }: { relativePath: string }) => relativePath === file,
    );
  for (const file of ['card.css', 'inner.css', 'texture.png'])
    assert.ok(get(file)?.roles.includes('graphic-dependency'), file);
  assert.deepEqual(get('patches.mov').roles, ['media', 'picture-input']);
  assert.equal(
    get('patches.mov').references.filter(
      ({ role }: { role: string }) => role === 'media',
    ).length,
    2,
  );
  assert.equal(get('missing.wav').status, 'missing');
  assert.equal(get('missing.tsx').status, 'missing');
  assert.deepEqual(result.summary, {
    requiredInputs: { status: 'unavailable', unavailableCount: 2 },
    historicalOutputs: { unavailableOrUnverifiedCount: 0 },
  });
  assert.deepEqual(get('unknown.mp4').roles, ['unclassified']);
  assert.deepEqual(get('export.mp4').roles, ['export']);
  assert.equal(get('unknown.mp4').classification, 'unclassified');
  assert.equal(get('export.mp4').classification, 'delivery');
  assert.ok(result.byteTotals.regenerableCache > 0);
  assert.equal(result.byteTotals.deliveries, (await readFile(output)).length);
  assert.ok(
    result.files.some(({ roles }: { roles: string[] }) =>
      roles.includes('cache-media'),
    ),
  );
  assert.deepEqual(await tree(), before);

  await t.test(
    'rejects same-size replacements and symlinks as cache artifacts',
    async () => {
      const recipe = rendered.progress.find(
        ({ stage, status }) => stage === 'recipe' && status === 'completed',
      );
      const media = join(cache, recipe.key, 'media.' + recipe.format);
      const original = await readFile(media);
      const replacement = Buffer.from(original);
      replacement[0] = replacement[0]! ^ 1;
      const sibling = join(dirname(media), 'media.mp4');
      assert.notEqual(sibling, media);
      await writeFile(sibling, replacement);
      const inspect = (...options: string[]) =>
        json(
          'inspect',
          'dependencies',
          definition,
          '--recipe-cache',
          cache,
          ...options,
        ).data.files;
      const classify = (
        files: { relativePath: string; classification: string }[],
        path: string,
      ) =>
        files.find(
          ({ relativePath }) => relativePath === relative(directory, path),
        )?.classification;
      const scanned = inspect('--artifact-root', cache);
      assert.equal(classify(scanned, media), 'regenerable-cache');
      assert.equal(classify(scanned, sibling), 'unclassified');

      await writeFile(media, replacement);
      assert.equal(classify(inspect(), media), 'unclassified');
      assert.equal(
        classify(inspect('--artifact-root', cache), media),
        'unclassified',
      );

      const unrelated = join(directory, 'unrelated.mov');
      await writeFile(unrelated, original);
      await rm(media);
      await symlink(unrelated, media);
      const alias = inspect().find(
        ({ resolvedPath }: { resolvedPath: string }) =>
          resolvedPath === unrelated,
      );
      assert.equal(alias.classification, 'unclassified');
      assert.equal(alias.regenerable, false);
    },
  );

  const unresolved = join(directory, 'unresolved.video.ts');
  await writeFile(
    unresolved,
    "import './missing-module.ts'; export default {};",
  );
  const partial = json(
    'inspect',
    'dependencies',
    unresolved,
    '--recipe-cache',
    cache,
  ).data;
  assert.equal(partial.definitionEvaluated, false);
  assert.deepEqual(
    partial.files.find(
      ({ relativePath }: { relativePath: string }) =>
        relativePath === 'missing-module.ts',
    ).roles,
    ['definition-module'],
  );
  assert.equal(
    partial.files.find(
      ({ relativePath }: { relativePath: string }) =>
        relativePath === 'missing-module.ts',
    ).status,
    'missing',
  );
});

test('MP4 boundary QA samples rendered cuts and captions on a different delivery frame rate', async (t) => {
  const directory = await testDirectory(t, 'resampled-frame-qa-');
  const definition = join(directory, 'edit.video.ts');
  const exportPath = join(directory, 'edit.mp4');
  const reportPath = join(directory, 'render.json');
  const cut = { numerator: 1, denominator: 20 };
  const start = { numerator: 11, denominator: 100 };
  const end = { numerator: 17, denominator: 100 };
  await writeFile(
    definition,
    'export default ' +
      JSON.stringify({
        canvas: { width: 96, height: 96, frameRate: 24, durationFrames: 6 },
        tracks: [
          {
            type: 'text',
            clips: [
              {
                id: 'outgoing',
                at: 0,
                duration: cut,
                text: { content: '.', canvasFill: '#ff0000' },
              },
              {
                id: 'incoming',
                at: cut,
                duration: { numerator: 1, denominator: 5 },
                text: { content: '.', canvasFill: '#0000ff' },
              },
            ],
          },
        ],
        subtitles: {
          style: {},
          cues: [{ id: 'caption', text: 'CAP', start, end }],
        },
      }),
  );
  const report = json(
    'render',
    definition,
    '--fps',
    '60',
    '--output',
    exportPath,
  ).data;
  await writeFile(reportPath, JSON.stringify(report));
  const sheet = json(
    'preview',
    'contact-sheet',
    exportPath,
    '--render-report',
    reportPath,
    '--around',
    'cuts,captions',
    '--from',
    '2',
    '--to',
    '14',
    '--output',
    join(directory, 'report.png'),
  ).data;
  const frames = [4, 5, 7, 8, 12, 13];
  assert.deepEqual(
    sheet.samples.map(({ frame }: { frame: number }) => frame),
    frames,
  );
  assert.deepEqual(sheet.samples[0].clipIds, ['outgoing']);
  assert.deepEqual(sheet.samples[1].clipIds, ['incoming']);
  assert.deepEqual(sheet.samples[1].requests[0], {
    reason: 'cut',
    side: 'at-or-after',
    requestedTime: cut,
    adjacentClipIds: { before: ['outgoing'], at: ['incoming'] },
  });
  assert.equal(sheet.samples[3].requests[0].reason, 'caption-start');
  assert.deepEqual(sheet.samples[3].requests[0].requestedTime, start);
  assert.equal(sheet.samples[5].requests[0].reason, 'caption-end');
  const pixels = decodeFrames(exportPath, frames, 96, 96);
  assert.ok(pixels.get(4)![0]! > 200 && pixels.get(5)![2]! > 200);
  const countWhite = (frame: number) => {
    const data = pixels.get(frame)!;
    let count = 0;
    for (let i = 0; i < data.length; i += 3)
      if (data[i]! > 210 && data[i + 1]! > 210 && data[i + 2]! > 210) count++;
    return count;
  };
  assert.ok(countWhite(8) > countWhite(7));
  assert.ok(countWhite(12) > countWhite(13));
  const fromDefinition = json(
    'preview',
    'contact-sheet',
    exportPath,
    '--definition',
    definition,
    '--around',
    'cuts,captions',
    '--from',
    '2',
    '--to',
    '14',
    '--output',
    join(directory, 'definition.png'),
  ).data;
  assert.deepEqual(fromDefinition.samples, sheet.samples);
});

test('report fingerprints follow unchanged copies and reject an overwritten export of the same length', async (t) => {
  const directory = await testDirectory(t, 'export-identity-');
  const first = join(directory, 'first.video.ts');
  const second = join(directory, 'second.video.ts');
  const cache = join(directory, 'recipes');
  const exportDirectory = join(directory, 'exports');
  const exportPath = join(exportDirectory, 'delivery.mp4');
  const moved = join(directory, 'moved.mp4');
  const reportPath = join(directory, 'render.json');
  const write = (file: string, backgroundColor: string) =>
    writeFile(
      file,
      'export default ' +
        JSON.stringify({
          canvas: {
            width: 64,
            height: 64,
            frameRate: 24,
            durationFrames: 4,
            backgroundColor,
          },
          tracks: [],
        }),
    );
  await Promise.all([write(first, '#ff0000'), write(second, '#0000ff')]);
  await mkdir(exportDirectory);
  const initial = json(
    'render',
    first,
    '--output',
    exportPath,
    '--recipe-cache',
    cache,
  ).data;
  await writeFile(reportPath, JSON.stringify(initial));
  assert.match(initial.outputFingerprint.sha256, /^[0-9a-f]{64}$/);
  const inventory = (definition: string, ...extra: string[]) =>
    json(
      'inspect',
      'dependencies',
      definition,
      '--recipe-cache',
      cache,
      ...extra,
    ).data.files.find(
      ({ resolvedPath }: { resolvedPath: string }) =>
        resolvedPath === exportPath,
    );
  assert.deepEqual(inventory(first).roles, ['export']);
  await copyFile(exportPath, moved);
  json(
    'preview',
    'contact-sheet',
    moved,
    '--render-report',
    reportPath,
    '--frames',
    '0',
    '--output',
    join(directory, 'moved.png'),
  );
  const replacement = json(
    'render',
    second,
    '--output',
    exportPath,
    '--overwrite',
    '--recipe-cache',
    cache,
  ).data;
  assert.equal(initial.frameCount, replacement.frameCount);
  assert.notEqual(
    initial.outputFingerprint.sha256,
    replacement.outputFingerprint.sha256,
  );
  const sheet = join(directory, 'mismatched.png');
  const rejected = run(
    'preview',
    'contact-sheet',
    exportPath,
    '--render-report',
    reportPath,
    '--frames',
    '0',
    '--output',
    sheet,
  );
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /Render report does not match this MP4/);
  assert.ok(
    !(await readdir(directory)).some((name) =>
      name.startsWith('mismatched.png'),
    ),
  );
  const stale = inventory(first, '--render-report', reportPath);
  assert.deepEqual(stale.roles, ['unverified-export']);
  assert.ok(
    stale.references.some(
      ({ owner }: { owner: string }) => owner === reportPath,
    ),
  );
  assert.deepEqual(inventory(second).roles, ['export']);
  const staleReport = json(
    'inspect',
    'dependencies',
    first,
    '--recipe-cache',
    cache,
    '--render-report',
    reportPath,
  ).data;
  assert.deepEqual(staleReport.summary, {
    requiredInputs: { status: 'available', unavailableCount: 0 },
    historicalOutputs: { unavailableOrUnverifiedCount: 1 },
  });
  assert.ok(
    staleReport.diagnostics.some(
      (item: { code: string; reason: string }) =>
        item.code === 'RENDER_REPORT_OUTPUT_UNVERIFIABLE' &&
        item.reason === 'fingerprint-mismatch',
    ),
  );
  const inspectReport = (file: string) =>
    run(
      'inspect',
      'dependencies',
      file,
      '--recipe-cache',
      cache,
      '--render-report',
      reportPath,
    );
  const mismatch = inspectReport(second);
  assert.equal(mismatch.status, 1);
  assert.equal(
    JSON.parse(mismatch.stderr).error.code,
    'RENDER_REPORT_TIMELINE_MISMATCH',
  );
  const assertUnreachableExport = (status: string) => {
    const rejectedPath = inspectReport(first);
    assert.equal(rejectedPath.status, 0, rejectedPath.stderr);
    const result = JSON.parse(rejectedPath.stdout);
    assert.deepEqual(result.summary, staleReport.summary);
    const exportEntry = result.files.find(
      ({ resolvedPath }: { resolvedPath: string }) =>
        resolvedPath === exportPath,
    );
    assert.equal(exportEntry.status, status);
    assert.deepEqual(exportEntry.roles, ['unverified-export']);
    // Both the historical build and the supplied report should still contribute.
    assert.equal(exportEntry.references.length, 2);
    assert.ok(
      result.diagnostics.some(
        ({ code, reason }: { code: string; reason: string }) =>
          code === 'RENDER_REPORT_OUTPUT_UNVERIFIABLE' &&
          reason === 'missing-or-unreadable-output',
      ),
    );
  };
  await rename(exportDirectory, join(directory, 'archived-exports'));
  await writeFile(exportDirectory, 'A file now occupies the former directory.');
  assertUnreachableExport('missing');
  await rm(exportDirectory);
  await symlink(exportDirectory, exportDirectory);
  assertUnreachableExport('unreadable');

  await writeFile(reportPath, '{invalid JSON');
  const unsupported = inspectReport(first);
  assert.equal(unsupported.status, 1);
  assert.equal(
    JSON.parse(unsupported.stderr).error.code,
    'UNSUPPORTED_RENDER_REPORT',
  );
});

test('cleanup applies a reviewed plan and preserves shared cache, active delivery and inputs', async (t) => {
  const directory = await testDirectory(t, 'cleanup-plan-');
  const cache = join(directory, 'recipes');
  patches(directory, 60, 4);
  const take = join(directory, 'selected-take.wav');
  ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.1', take]);
  const first = join(directory, 'first.video.ts');
  const second = join(directory, 'second.video.ts');
  const output = join(directory, 'delivery.mp4');
  const obsoleteOutput = join(directory, 'obsolete.mp4');
  const resize = (width: number) => ({
    kind: 'video',
    path: 'patches.mov',
    recipe: [{ type: 'resize', width, height: 64 }],
  });
  const write = (
    file: string,
    assets: Record<string, ReturnType<typeof resize>>,
  ) =>
    writeFile(
      file,
      'export default ' +
        JSON.stringify({
          canvas: { width: 64, height: 64, frameRate: 60, durationFrames: 4 },
          assets: {
            ...assets,
            take: { kind: 'audio', path: 'selected-take.wav' },
          },
          tracks: [
            ...Object.keys(assets).map((asset) => ({
              type: 'video',
              clips: [{ asset, at: 0, sourceOut: 4 }],
            })),
            { type: 'audio', clips: [{ asset: 'take', at: 0, sourceOut: 4 }] },
          ],
        }),
    );
  await write(first, { exclusive: resize(48), shared: resize(64) });
  await write(second, { shared: resize(64) });
  const built = json(
    'render',
    first,
    '--recipe-cache',
    cache,
    '--output',
    obsoleteOutput,
  ).data;
  await rm(obsoleteOutput);
  await rm(built.renderReport);
  await write(first, { active: resize(56), shared: resize(64) });
  const active = json(
    'render',
    first,
    '--recipe-cache',
    cache,
    '--output',
    output,
  ).data;
  const other = json(
    'render',
    second,
    '--recipe-cache',
    cache,
    '--output',
    join(directory, 'other.mp4'),
  ).data;
  const shared = other.recipeProcessing[0].key;
  const exclusive = built.recipeProcessing.find(
    ({ key }: { key: string }) => key !== shared,
  );
  const unknown = join(cache, '0'.repeat(64));
  await mkdir(unknown);
  await writeFile(join(unknown, 'unexplained'), 'test');
  const recipeDir = join(cache, exclusive.key);
  const receipt = join(recipeDir, 'result.json');
  const payload = join(recipeDir, `media.${exclusive.format}`);
  const samples = payload + '.samples';
  // Exercise the version 1 interpolation inventory with real cached video.
  // Producing native interpolation samples requires VideoToolbox.
  const originalSamples = Buffer.alloc(4 * 24);
  for (let frame = 0; frame < 4; frame++)
    originalSamples.writeBigInt64LE(BigInt(frame), frame * 24);
  await writeFile(samples, originalSamples);
  await writeFile(
    receipt,
    JSON.stringify({
      ...JSON.parse(await readFile(receipt, 'utf8')),
      interpolationSamples: {
        bytes: originalSamples.length,
        sha256: createHash('sha256').update(originalSamples).digest('hex'),
      },
    }),
  );
  const before = await readFile(receipt);
  const inspectArgs = [
    'inspect',
    'dependencies',
    first,
    '--recipe-cache',
    cache,
    '--cleanup-plan',
  ];
  const inspect = () => json(...inspectArgs).data.cleanupPlan;
  const preload = join(directory, 'count-cache-reads.mjs');
  await writeFile(
    preload,
    `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { isMainThread } from 'node:worker_threads';
// Node preloads this module in the authoring worker too. Only the main
// thread inspects the cache and owns the single measurement on stderr.
if (isMainThread) {
  const { open, readFile } = fs;
  let reads = 0;
  let receiptReads = 0;
  fs.open = (path, ...args) => {
    if (path === ${JSON.stringify(payload)}) reads++;
    return open(path, ...args);
  };
  fs.readFile = async (path, ...args) => {
    const data = await readFile(path, ...args);
    if (process.env.OPENCUT_TEST_CHANGE_RECEIPT !== '1' ||
        path !== ${JSON.stringify(receipt)} || ++receiptReads !== 2) return data;
    return JSON.stringify({ ...JSON.parse(data), sha256: '0'.repeat(64) });
  };
  syncBuiltinESMExports();
  process.on('exit', () => console.error(JSON.stringify({ payloadReads: reads })));
}
`,
  );
  const measured = runCli(inspectArgs, {
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
  });
  assert.equal(measured.status, 0, measured.stderr);
  assert.deepEqual(JSON.parse(measured.stderr), { payloadReads: 1 });
  const measuredInventory = JSON.parse(measured.stdout);
  const plan = measuredInventory.cleanupPlan;
  assert.deepEqual(
    measuredInventory.files.find(
      ({ resolvedPath }: { resolvedPath: string }) => resolvedPath === samples,
    )?.roles,
    ['cache-media'],
  );
  assert.equal(plan.eligible.length, 1);
  assert.deepEqual(
    plan.eligible[0].files.map(({ name }: { name: string }) => name),
    [
      `media.${exclusive.format}`,
      'result.json',
      `media.${exclusive.format}.samples`,
    ],
  );
  assert.equal(plan.eligible[0].path, recipeDir);
  assert.ok(plan.eligible[0].bytes > before.length);
  assert.ok(
    plan.keep.some(
      ({ path, reason }: { path: string; reason: string }) =>
        path === join(cache, shared) &&
        reason === 'referenced-by-another-timeline',
    ),
  );
  assert.ok(plan.keep.some(({ path }: { path: string }) => path === output));
  assert.deepEqual(plan.uncertain, [
    {
      path: unknown,
      bytes: 4,
      reason: 'no-build-ownership-record',
      referencedBy: [],
    },
  ]);
  assert.deepEqual(await readFile(receipt), before);
  const changedReceipt = runCli(inspectArgs, {
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    OPENCUT_TEST_CHANGE_RECEIPT: '1',
  });
  assert.equal(changedReceipt.status, 0, changedReceipt.stderr);
  assert.deepEqual(JSON.parse(changedReceipt.stderr), { payloadReads: 2 });
  assert.equal(
    JSON.parse(changedReceipt.stdout).cleanupPlan.eligible.length,
    0,
  );
  await writeFile(join(recipeDir, 'unexplained'), 'extra');
  assert.equal(inspect().eligible.length, 0);
  assert.ok(
    inspect().uncertain.some(
      ({ path, reason }: { path: string; reason: string }) =>
        path === recipeDir && reason === 'unverified-cache-directory',
    ),
  );
  await rm(join(recipeDir, 'unexplained'));
  const alias = join(directory, 'samples-alias');
  await link(samples, alias);
  assert.equal(inspect().eligible.length, 0);
  await rm(alias);
  await rename(samples, alias);
  await symlink(alias, samples);
  assert.equal(inspect().eligible.length, 0);
  await rm(samples);
  await rename(alias, samples);
  const damagedSamples = Buffer.from(originalSamples);
  damagedSamples[0] = damagedSamples[0]! ^ 1;
  await writeFile(samples, damagedSamples);
  assert.equal(inspect().eligible.length, 0);
  assert.equal(
    run(...inspectArgs.slice(0, -1), '--apply-cleanup', plan.planId).status,
    1,
  );
  await writeFile(samples, originalSamples);
  const corrupt = await readFile(payload);
  corrupt[0] = corrupt[0]! ^ 1;
  await writeFile(payload, corrupt);
  assert.equal(inspect().eligible.length, 0);
  const stale = run(
    ...inspectArgs.slice(0, -1),
    '--apply-cleanup',
    plan.planId,
  );
  assert.equal(stale.status, 1);
  assert.equal(JSON.parse(stale.stdout).status, 'plan-changed');
  corrupt[0] = corrupt[0]! ^ 1;
  await writeFile(payload, corrupt);
  const reviewed = inspect();
  assert.equal(reviewed.eligible.length, 1);
  const applyArgs = [
    ...inspectArgs.slice(0, -1),
    '--apply-cleanup',
    reviewed.planId,
  ];
  const dry = json(...applyArgs, '--dry-run').data;
  assert.equal(dry.status, 'dry-run');
  assert.equal(dry.eligibleBytes, reviewed.eligibleBytes);
  assert.equal(dry.removedBytes, 0);
  await access(payload);
  const lease = new DatabaseSync(join(cache, '.cleanup-v1.sqlite'));
  try {
    lease.exec('BEGIN');
    lease.prepare('SELECT count(*) FROM sqlite_master').get();
    const inUse = run(...applyArgs);
    assert.equal(inUse.status, 1);
    assert.equal(JSON.parse(inUse.stdout).status, 'cache-in-use');
    await access(payload);
  } finally {
    lease.close();
  }
  const applied = json(...applyArgs).data;
  assert.equal(applied.status, 'applied', JSON.stringify(applied));
  assert.equal(applied.removedBytes, reviewed.eligibleBytes);
  await assert.rejects(access(recipeDir), { code: 'ENOENT' });
  for (const recipe of active.recipeProcessing)
    await access(join(cache, recipe.key, `media.${recipe.format}`));
  for (const kept of [
    first,
    second,
    join(directory, 'patches.mov'),
    take,
    output,
    active.renderReport,
    unknown,
  ])
    await access(kept);
  const rerendered = json(
    'render',
    first,
    '--recipe-cache',
    cache,
    '--output',
    join(directory, 'rerendered.mp4'),
  ).data;
  assert.ok(
    rerendered.recipeProcessing.every(
      ({ status }: { status: string }) => status === 'cache-hit',
    ),
  );
  assert.deepEqual(rerendered.outputFingerprint, active.outputFingerprint);

  const closeoutArgs = [
    ...inspectArgs.slice(0, -1),
    '--closeout',
    '--render-report',
    active.renderReport,
  ];
  const closeout = json(...closeoutArgs, '--cleanup-plan').data.cleanupPlan;
  assert.equal(closeout.mode, 'project-closeout');
  assert.equal(closeout.disposition, 'trash');
  const owned = active.recipeProcessing.find(
    ({ key }: { key: string }) => key !== shared,
  );
  const ownedPath = join(cache, owned.key);
  assert.deepEqual(
    closeout.eligible.map(({ path }: { path: string }) => path),
    [ownedPath],
  );
  assert.ok(
    closeout.keep.some(
      ({ path }: { path: string }) => path === join(cache, shared),
    ),
  );
  assert.ok(
    closeout.uncertain.some(({ path }: { path: string }) => path === unknown),
  );
  const applyCloseout = [...closeoutArgs, '--apply-cleanup', closeout.planId];
  const dryCloseout = json(...applyCloseout, '--dry-run').data;
  assert.equal(dryCloseout.status, 'dry-run');
  assert.equal(dryCloseout.wouldMove[0].path, ownedPath);
  assert.equal(dryCloseout.movedBytes, 0);
  assert.equal(dryCloseout.permanentlyReclaimedBytes, 0);
  const legacyDirectory = join(cache, '.builds-v1', '1'.repeat(64));
  await mkdir(legacyDirectory);
  const legacyPath = join(legacyDirectory, 'compile.json');
  const emptyLegacy = {
    version: 1,
    state: 'compiled',
    frameCount: 1,
    inputs: [],
    steps: [],
  };
  await writeFile(legacyPath, JSON.stringify(emptyLegacy));
  const withLegacy = json(...closeoutArgs, '--cleanup-plan').data.cleanupPlan;
  assert.deepEqual(withLegacy.eligible, closeout.eligible);
  assert.deepEqual(withLegacy.incompleteReceipts, []);
  assert.deepEqual(withLegacy.receiptDiagnostics, [
    {
      path: legacyPath,
      shape: 'legacy',
      state: 'compiled',
      status: 'clear',
      reason: 'legacy-terminal-without-cache-references',
    },
  ]);
  await writeFile(
    legacyPath,
    JSON.stringify({
      ...emptyLegacy,
      inputs: [{ path: join(ownedPath, 'result.json') }],
    }),
  );
  const protectedLegacy = json(...closeoutArgs, '--cleanup-plan').data
    .cleanupPlan;
  assert.deepEqual(protectedLegacy.eligible, []);
  assert.deepEqual(protectedLegacy.incompleteReceipts, []);
  assert.equal(
    protectedLegacy.receiptDiagnostics[0].status,
    'protects-entries',
  );
  assert.deepEqual(protectedLegacy.receiptDiagnostics[0].recipeKeys, [
    owned.key,
  ]);
  assert.ok(
    protectedLegacy.keep.some(
      ({ path, reason }: { path: string; reason: string }) =>
        path === ownedPath && reason === 'referenced-by-legacy-build',
    ),
  );
  const missingLegacyInput = join(directory, 'gone', 'scratch', 'input.wav');
  const notDirectoryInput = join(take, 'input.wav');
  await writeFile(
    legacyPath,
    JSON.stringify({
      ...emptyLegacy,
      state: 'failed',
      inputs: [missingLegacyInput, notDirectoryInput].map((path) => ({
        path,
        sha256: '0'.repeat(64),
      })),
    }),
  );
  const staleLegacy = json(...closeoutArgs, '--cleanup-plan').data.cleanupPlan;
  assert.deepEqual(staleLegacy.eligible, closeout.eligible);
  assert.deepEqual(staleLegacy.incompleteReceipts, []);
  assert.deepEqual(staleLegacy.receiptDiagnostics[0].missingExternalInputs, [
    missingLegacyInput,
    notDirectoryInput,
  ]);
  const staleLegacyDryRun = json(
    ...closeoutArgs,
    '--apply-cleanup',
    staleLegacy.planId,
    '--dry-run',
  ).data;
  assert.deepEqual(staleLegacyDryRun.wouldMove, closeout.eligible);
  assert.deepEqual(
    staleLegacyDryRun.receiptDiagnostics,
    staleLegacy.receiptDiagnostics,
  );

  const cacheAlias = join(directory, 'cache-input-alias');
  await symlink(ownedPath, cacheAlias);
  await writeFile(
    legacyPath,
    JSON.stringify({
      ...emptyLegacy,
      inputs: [{ path: join(cacheAlias, 'missing.wav') }],
    }),
  );
  const missingCacheInput = json(...closeoutArgs, '--cleanup-plan').data
    .cleanupPlan;
  assert.deepEqual(missingCacheInput.eligible, []);
  assert.deepEqual(missingCacheInput.incompleteReceipts, []);
  assert.deepEqual(missingCacheInput.receiptDiagnostics[0].recipeKeys, [
    owned.key,
  ]);

  const brokenAlias = join(directory, 'broken-input-alias');
  await symlink(join(directory, 'gone'), brokenAlias);
  const unresolvedLegacyInput = join(brokenAlias, 'input.wav');
  await writeFile(
    legacyPath,
    JSON.stringify({
      ...emptyLegacy,
      state: 'failed',
      inputs: [{ path: unresolvedLegacyInput, sha256: '0'.repeat(64) }],
    }),
  );
  const unreadableDirectory = join(cache, '.builds-v1', '2'.repeat(64));
  await mkdir(unreadableDirectory);
  const unreadablePath = join(unreadableDirectory, 'compile.json');
  await writeFile(unreadablePath, '{ invalid');
  const blockedReceipts = json(...closeoutArgs, '--cleanup-plan').data
    .cleanupPlan;
  assert.deepEqual(blockedReceipts.eligible, []);
  assert.deepEqual(blockedReceipts.incompleteReceipts, [
    legacyPath,
    unreadablePath,
  ]);
  assert.deepEqual(blockedReceipts.receiptDiagnostics, [
    {
      path: legacyPath,
      shape: 'legacy',
      state: 'failed',
      status: 'blocking',
      reason: 'unresolved-legacy-input-references',
      inputs: [unresolvedLegacyInput],
    },
    {
      path: unreadablePath,
      shape: 'unverified',
      status: 'blocking',
      reason: 'invalid-or-unsupported-receipt',
    },
  ]);
  assert.equal(
    blockedReceipts.uncertain.find(
      ({ path }: { path: string }) => path === ownedPath,
    ).reason,
    'incomplete-dependency-or-build-records',
  );
  const blockedDryRun = run(
    ...closeoutArgs,
    '--apply-cleanup',
    blockedReceipts.planId,
    '--dry-run',
  );
  assert.equal(blockedDryRun.status, 1, blockedDryRun.stderr);
  const legacyDryRun = JSON.parse(blockedDryRun.stdout);
  assert.equal(legacyDryRun.status, 'closeout-blocked');
  assert.equal(legacyDryRun.reason, 'incomplete-dependency-or-build-records');
  assert.deepEqual(legacyDryRun.moved, []);
  assert.deepEqual(
    legacyDryRun.receiptDiagnostics,
    blockedReceipts.receiptDiagnostics,
  );
  assert.deepEqual(legacyDryRun.uncertain, blockedReceipts.uncertain);
  await access(legacyPath);
  await access(ownedPath);
  await rm(legacyPath);
  await rm(unreadablePath);
  // Remove the fixture directories so they do not represent missing receipts.
  await rm(legacyDirectory, { recursive: true });
  await rm(unreadableDirectory, { recursive: true });
  await rename(take, take + '.missing');
  try {
    const missing = json(...closeoutArgs, '--cleanup-plan').data.cleanupPlan;
    assert.deepEqual(missing.eligible, []);
    assert.ok(missing.missingInputs.includes(take));
    const stale = run(...applyCloseout);
    assert.equal(stale.status, 1, stale.stderr);
    assert.equal(JSON.parse(stale.stdout).status, 'plan-changed');
    await access(ownedPath);
  } finally {
    await rename(take + '.missing', take);
  }
  const wrongDelivery = run(
    ...closeoutArgs.slice(0, -1),
    other.renderReport,
    '--cleanup-plan',
  );
  assert.equal(wrongDelivery.status, 1);
  assert.match(wrongDelivery.stderr, /belongs to/);
  const staleReport = join(directory, 'stale.render.json');
  await writeFile(
    staleReport,
    JSON.stringify({
      ...active,
      outputFingerprint: {
        ...active.outputFingerprint,
        sha256: '0'.repeat(64),
      },
    }),
  );
  const rejected = json(
    ...closeoutArgs.slice(0, -1),
    staleReport,
    '--cleanup-plan',
  ).data.cleanupPlan;
  assert.equal(rejected.blocked, 'no-verified-delivery-for-this-timeline');
  assert.deepEqual(rejected.eligible, []);
  const linux = process.platform === 'linux';
  const macosTrash =
    process.platform === 'darwin' &&
    process.env.OPENCUT_TEST_MACOS_TRASH === '1';
  if (linux || macosTrash) {
    const trash = join(directory, 'test-trash');
    const receipt = await readFile(join(ownedPath, 'result.json'));
    // Renaming and restoring the source can change its filesystem identity.
    const refreshed = json(...closeoutArgs, '--cleanup-plan').data.cleanupPlan;
    assert.deepEqual(refreshed.eligible, closeout.eligible);
    const result = runCli(
      [...closeoutArgs, '--apply-cleanup', refreshed.planId],
      { XDG_DATA_HOME: trash },
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const applied = JSON.parse(result.stdout);
    assert.equal(applied.status, 'applied');
    assert.deepEqual(applied.moved, [
      { path: ownedPath, bytes: closeout.eligibleBytes },
    ]);
    assert.equal(applied.movedBytes, closeout.eligibleBytes);
    assert.equal(applied.permanentlyReclaimedBytes, 0);
    const movedEntry = linux
      ? join(trash, 'Trash', 'files', owned.key)
      : join(homedir(), '.Trash', owned.key);
    assert.deepEqual(await readFile(join(movedEntry, 'result.json')), receipt);
    if (linux) {
      const trashInfo = await readFile(
        join(trash, 'Trash', 'info', owned.key + '.trashinfo'),
        'utf8',
      );
      assert.ok(trashInfo.includes(owned.key));
    }
    const recoveredEntry = join(directory, 'recovered-entry');
    await rename(movedEntry, recoveredEntry);
    await access(join(recoveredEntry, `media.${owned.format}`));
    await assert.rejects(access(ownedPath), { code: 'ENOENT' });
    for (const kept of [
      first,
      second,
      join(directory, 'patches.mov'),
      take,
      output,
      active.renderReport,
      other.path,
      other.renderReport,
      rerendered.path,
      unknown,
      join(cache, shared),
    ])
      await access(kept);
    const rebuilt = json(
      'render',
      first,
      '--recipe-cache',
      cache,
      '--output',
      join(directory, 'rebuilt.mp4'),
    ).data;
    assert.ok(
      rebuilt.recipeProcessing.some(
        ({ key, status }: { key: string; status: string }) =>
          key === owned.key && status === 'completed',
      ),
    );
    assert.deepEqual(rebuilt.outputFingerprint, active.outputFingerprint);
  }
});

test(
  'a throwing transform observer fails after closing its native worker',
  { timeout: 15_000 },
  async () => {
    const signal = AbortSignal.timeout(10_000);
    const cause = new Error('transform observer');
    const { child, closed } = startPictureCodec(
      [
        '-v',
        'error',
        '-nostdin',
        '-stats_period',
        '0.02',
        '-progress',
        'pipe:1',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=128x72:rate=30',
        '-f',
        'null',
        '-',
      ],
      signal,
      false,
      () => {
        throw cause;
      },
    );
    child.stdin?.end();
    await assert.rejects(closed, (error: Error) => error.cause === cause);
    assert.throws(() => process.kill(-child.pid!, 0), { code: 'ESRCH' });
  },
);

test(
  'scratch budget stops and a throwing encode observer preserve the previous MP4 and report',
  { timeout: 30_000 },
  async (t) => {
    const directory = await testDirectory(t, 'progress-failure-');
    const definition = join(directory, 'edit.video.ts');
    const output = join(directory, 'delivery.mp4');
    await writeFile(
      definition,
      `export default {
    canvas: { width: 128, height: 72, frameRate: 30, durationFrames: 30 },
    tracks: [{ type: 'text', clips: [{ at: 0, duration: 30, text: { content: 'Opening' } }] }],
  };`,
    );
    const { data: saved } = json(
      'render',
      definition,
      '-o',
      output,
      '--encoder',
      'software',
    );
    const picture = await readFile(output);
    const report = await readFile(saved.renderReport);
    // Both failure paths must preserve the same real delivery.
    await t.test(
      'rejects an insufficient scratch budget before encoding',
      async () => {
        const args = [definition, '-o', output, '--encoder', 'software'];
        const plan = json(
          'render',
          'plan',
          ...args,
          '--overwrite',
          '--scratch-budget-bytes',
          '1024',
        ).data;
        assert.equal(plan.storage.budget.limitBytes, 1024);
        const stopped = run(
          'render',
          ...args,
          '--overwrite',
          '--scratch-budget-bytes',
          '1024',
        );
        assert.equal(stopped.status, 1, stopped.stderr);
        const result = JSON.parse(stopped.stderr.trim().split('\n').at(-1)!);
        assert.equal(result.error.code, 'SCRATCH_BUDGET_EXCEEDED');
        assert.equal(result.error.storage.limitBytes, 1024);
        assert.deepEqual(await readFile(output), picture);
        assert.deepEqual(await readFile(saved.renderReport), report);
        assert.ok(
          (await readdir(directory)).every(
            (name) => !name.startsWith('.opencut-'),
          ),
        );
      },
    );
    await t.test('rolls back after encoding starts', async () => {
      const cause = new Error('encode observer');
      await assert.rejects(
        renderVideo(definition, output, {
          encoder: 'software',
          overwrite: true,
          onProgress(event) {
            if (event.stage === 'encoding' && event.processedFrames > 0)
              throw cause;
          },
        }),
        (error: Error) => error.cause === cause,
      );
      assert.deepEqual(await readFile(output), picture);
      assert.deepEqual(await readFile(saved.renderReport), report);
      assert.ok(
        (await readdir(directory)).every(
          (name) => !name.startsWith('.opencut-'),
        ),
      );
    });
  },
);

test(
  'preflight and render agree on unsupported HDR and wide-gamut sources',
  { timeout: 30_000 },
  async (t) => {
    const directory = await testDirectory(t, 'picture-color-');
    const file = join(directory, 'edit.video.ts');
    const output = join(directory, 'delivery.mp4');
    const cache = join(directory, 'cache');
    const compose = async (source: string) =>
      writeFile(
        file,
        'export default ' +
          JSON.stringify({
            canvas: { width: 64, height: 64, frameRate: 24, durationFrames: 6 },
            assets: { source: { kind: 'video', path: source + '.mkv' } },
            tracks: [
              {
                type: 'video',
                clips: [{ asset: 'source', at: 0, sourceOut: 6 }],
              },
            ],
          }),
      );
    const tags = [
      ['sdr', 'bt709', 'bt709', 'bt709'],
      ['pq', 'bt2020', 'smpte2084', 'bt2020nc'],
      ['hlg', 'bt2020', 'arib-std-b67', 'bt2020nc'],
      ['p3', 'smpte432', 'iec61966-2-1', 'bt709'],
    ] as const;
    for (const [label, primaries, transfer, matrix] of tags) {
      ffmpeg([
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=64x64:rate=24',
        '-frames:v',
        '6',
        '-c:v',
        'libx264',
        '-threads',
        '1',
        '-vf',
        `setparams=range=tv:color_primaries=${primaries}:color_trc=${transfer}:colorspace=${matrix}`,
        join(directory, label + '.mkv'),
      ]);
    }
    const options = [
      '--output',
      output,
      '--recipe-cache',
      cache,
      '--encoder',
      'software',
    ];
    const plan = () =>
      run(
        'render',
        'plan',
        file,
        ...options,
        '--skip-encoder-probe',
        '--overwrite',
      );
    await compose('sdr');
    const sdr = plan();
    assert.equal(sdr.status, 0, sdr.stderr);
    const supported = JSON.parse(sdr.stdout).color;
    assert.equal(supported.working, 'sdr-rgb');
    assert.equal(supported.delivery.colorPrimaries, 'bt709');
    assert.equal(supported.sources[0].workingInputMatrix, 'bt709');
    const previous = json('render', file, ...options).data;
    const picture = await readFile(output);
    const report = await readFile(previous.renderReport);
    for (const [label, issue, kind] of [
      ['pq', 'hdr', 'HDR'],
      ['hlg', 'hdr', 'HDR'],
      ['p3', 'wide-gamut', 'wide-gamut'],
    ] as const) {
      await compose(label);
      const check = plan();
      assert.equal(check.status, 1, check.stderr);
      const result = JSON.parse(check.stdout);
      assert.equal(result.ok, false);
      assert.equal(
        result.color.sources[0].issue,
        issue,
        JSON.stringify(result.color),
      );
      assert.ok(
        result.warnings.some((warning: string) => warning.includes(kind)),
      );
      const rendered = run('render', file, ...options, '--overwrite');
      assert.equal(rendered.status, 1);
      assert.match(rendered.stderr, /Convert the source to BT.709 SDR/);
      assert.deepEqual(await readFile(output), picture);
      assert.deepEqual(await readFile(previous.renderReport), report);
    }
  },
);

test('BT.470BG and SMPTE 170M sources agree across direct and transformed SDR rendering', async (t) => {
  const directory = await testDirectory(t, 'sdr-matrix-alias-');
  const path = (name: string) => join(directory, name);
  const decoded = (name: string) =>
    ffmpeg([
      '-i',
      path(name),
      '-map',
      '0:v:0',
      '-pix_fmt',
      'rgb24',
      '-f',
      'hash',
      'pipe:1',
    ]).toString();
  const exports = new Map<number, string>();
  for (const matrix of ['smpte170m', 'bt470bg']) {
    ffmpeg([
      '-f',
      'lavfi',
      '-i',
      'smptebars=size=160x96:rate=24:duration=0.25',
      '-c:v',
      'ffv1',
      '-threads',
      '1',
      '-color_range',
      'tv',
      '-colorspace',
      matrix,
      '-color_primaries',
      'bt470bg',
      '-color_trc',
      'bt709',
      path(`${matrix}.mkv`),
    ]);
    for (const rotation of [0, 9]) {
      const file = path(`${matrix}-${rotation}.video.ts`);
      const output = `${matrix}-${rotation}.mp4`;
      await writeFile(
        file,
        'export default ' +
          JSON.stringify({
            canvas: {
              width: 160,
              height: 96,
              frameRate: 24,
              durationFrames: 6,
            },
            assets: { source: { kind: 'video', path: `${matrix}.mkv` } },
            tracks: [
              {
                type: 'video',
                clips: [
                  {
                    asset: 'source',
                    at: 0,
                    sourceOut: 6,
                    visual: { rotation },
                  },
                ],
              },
            ],
          }),
      );
      const args = [file, '-o', path(output), '--encoder', 'software'];
      const plan = json('render', 'plan', ...args).data;
      assert.equal(plan.color.sources[0].matrix, matrix);
      assert.equal(
        plan.color.sources[0].workingInputMatrix,
        matrix === 'bt470bg' ? 'bt601' : matrix,
      );
      assert.equal(plan.color.delivery.colorSpace, 'bt709');
      json('render', ...args);
      const pixels = decoded(output);
      if (matrix === 'smpte170m') exports.set(rotation, pixels);
      else assert.equal(pixels, exports.get(rotation));
    }
  }
});

test(
  'cancelling during encode removes private scratch and leaves the approved delivery intact',
  { timeout: 30_000 },
  async (t) => {
    const directory = await mkdtemp(join(fixtureDirectory, 'scratch-cancel-'));
    const scratch = await mkdtemp(
      join(fixtureDirectory, 'scratch-cancel-system-'),
    );
    t.after(() => rm(directory, { recursive: true, force: true }));
    t.after(() => rm(scratch, { recursive: true, force: true }));
    const definition = join(directory, 'edit.video.ts');
    const output = join(directory, 'delivery.mp4');
    const cache = join(directory, 'recipes');
    await writeFile(
      definition,
      `export default {
    canvas: { width: 128, height: 72, frameRate: 30, durationFrames: 15 },
    tracks: [{ type: 'text', clips: [{ at: 0, duration: 15, text: { content: 'Opening' } }] }],
  };`,
    );
    const args = [
      'render',
      definition,
      '-o',
      output,
      '--encoder',
      'software',
      '--recipe-cache',
      cache,
    ];
    const saved = json(...args).data;
    const [picture, report] = await Promise.all([
      readFile(output),
      readFile(saved.renderReport),
    ]);
    const executable = command('/bin/sh', ['-c', 'command -v ffmpeg'])
      .toString()
      .trim();
    const fake = join(directory, 'ffmpeg');
    const marker = join(directory, 'encoding');
    await writeFile(
      fake,
      `#!/bin/sh
for arg do last=$arg; done
case "$last" in
  */render.mp4) : > "$OPENCUT_TEST_ENCODING"; exec sleep 60 ;;
esac
exec "$OPENCUT_TEST_FFMPEG" "$@"
`,
      { mode: 0o755 },
    );
    const child = spawn(
      process.execPath,
      [cli, ...args, '--overwrite', '--json'],
      {
        env: {
          ...process.env,
          PATH: directory + delimiter + process.env.PATH,
          OPENCUT_SCRATCH_DIR: scratch,
          OPENCUT_TEST_ENCODING: marker,
          OPENCUT_TEST_FFMPEG: executable,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });
    const closed = once(child, 'close');
    let stderr = '';
    child.stderr.on('data', (bytes: Buffer) => {
      stderr += bytes.toString();
    });
    const deadline = Date.now() + 15_000;
    while (
      !(await access(marker).then(
        () => true,
        () => false,
      ))
    ) {
      assert.ok(Date.now() < deadline && child.exitCode === null, stderr);
      await delay(40);
    }
    assert.ok(
      (await readdir(scratch)).some((name) =>
        name.startsWith('opencut-build-render-'),
      ),
    );
    assert.ok(
      (await readdir(directory)).every((name) => !name.startsWith('.opencut-')),
    );
    child.kill('SIGINT');
    assert.deepEqual(await closed, [130, null], stderr);
    assert.match(stderr, /"status":"cancelled"/);
    assert.deepEqual(await readFile(output), picture);
    assert.deepEqual(await readFile(saved.renderReport), report);
    assert.deepEqual(await readdir(scratch), []);
    assert.ok(
      (await readdir(directory)).every((name) => !name.startsWith('.opencut-')),
    );
  },
);

test('dependency inspection traces nested project modules resolved through package imports', async (t) => {
  const directory = await testDirectory(t, 'alias-dependencies-');
  const definitions = join(directory, 'definitions');
  await mkdir(definitions);
  const definition = join(definitions, 'edit.video.ts');
  await Promise.all([
    writeFile(
      join(directory, 'package.json'),
      JSON.stringify({
        type: 'module',
        imports: { '#timings': './timings.ts' },
      }),
    ),
    writeFile(
      join(directory, 'timings.ts'),
      "export { durationFrames } from './cadence.ts';",
    ),
    writeFile(
      join(directory, 'cadence.ts'),
      'export const durationFrames = 4;',
    ),
    writeFile(
      definition,
      "import { durationFrames } from '#timings'; export default { canvas: { width: 64, height: 64, frameRate: 24, durationFrames }, tracks: [] };",
    ),
  ]);
  const { data } = json(
    'inspect',
    'dependencies',
    definition,
    '--artifact-root',
    directory,
  );
  const refs = (relativePath: string) =>
    data.files.find(
      (file: { relativePath: string }) => file.relativePath === relativePath,
    ).references;
  assert.deepEqual(refs('../timings.ts'), [
    { role: 'definition-module', owner: 'edit.video.ts', direct: true },
  ]);
  assert.deepEqual(refs('../cadence.ts'), [
    { role: 'definition-module', owner: '../timings.ts', direct: false },
  ]);
});

test('picture scan includes exactly half a second at a nonzero start', async (t) => {
  const dir = await testDirectory(t, 'freeze-threshold-');
  const file = join(dir, 'freeze.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=red:s=128x96:r=30:d=1',
    '-vf',
    "drawbox=color=white:t=fill:enable='between(n,6,20)'",
    '-c:v',
    'libx264',
    file,
  ]);
  const scan = (range: string) =>
    run(
      'verify',
      'export',
      file,
      '--against',
      file,
      '--output',
      join(dir, range.replace(':', '-')),
      '--scan-picture',
      range,
      '--frames',
      '0',
    );
  const full = scan('all');
  assert.equal(full.status, 1, full.stderr || full.stdout);
  assert.deepEqual(JSON.parse(full.stdout).pictureScan.findings, [
    {
      code: 'possible-freeze',
      startFrame: 6,
      endFrame: 21,
      startSeconds: 0.2,
      endSeconds: 0.7,
    },
  ]);
  const shorter = scan('6:20');
  assert.equal(shorter.status, 0, shorter.stderr || shorter.stdout);
});

test('picture scan catches shared defects and level assertions catch silent and hot ranges', async (t) => {
  const dir = await testDirectory(t, 'picture-scan-');
  const file = join(dir, 'shared.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=black:s=128x96:r=30:d=1',
    '-f',
    'lavfi',
    '-i',
    'color=red:s=128x96:r=30:d=1',
    '-f',
    'lavfi',
    '-i',
    "sine=frequency=450:sample_rate=48000:duration=2,volume=12,volume=0:enable='lt(t,1)'",
    '-filter_complex',
    '[0:v][1:v]concat=n=2:v=1:a=0[v]',
    '-map',
    '[v]',
    '-map',
    '2:a',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    file,
  ]);
  const verify = (name: string, range: string, ...extra: string[]) =>
    run(
      'verify',
      'export',
      file,
      '--against',
      file,
      '--output',
      join(dir, name),
      '--scan-picture',
      range,
      '--frames',
      '0',
      ...extra,
    );
  const review = verify('all', 'all');
  assert.equal(review.status, 1, review.stderr || review.stdout);
  const report = JSON.parse(review.stdout);
  assert.equal(report.status, 'review-required');
  assert.equal(report.checks.visual.status, 'passed');
  assert.deepEqual(
    report.pictureScan.findings.map(
      ({
        code,
        startFrame,
        endFrame,
      }: {
        code: string;
        startFrame: number;
        endFrame: number;
      }) => [code, startFrame, endFrame],
    ),
    [
      ['near-black', 0, 30],
      ['possible-freeze', 30, 60],
    ],
  );
  const short = verify('short', '32:38');
  assert.equal(short.status, 0, short.stderr || short.stdout);
  const manifest = join(dir, 'limits.json');
  await writeFile(
    manifest,
    JSON.stringify({
      level: [
        { start: 0.1, end: 0.8 },
        { start: 1.2, end: 1.9 },
      ],
    }),
  );
  const failed = verify(
    'limits',
    'all',
    '--compact',
    '--audio-checks',
    manifest,
  );
  assert.equal(failed.status, 1, failed.stderr);
  const summary = JSON.parse(failed.stdout);
  assert.deepEqual(summary.failed, ['decodedAudio']);
  assert.deepEqual(
    summary.audioFailures.map((item: { reason: string }) => item.reason),
    ['signal-below-floor', 'sample-peak-at-or-above-ceiling'],
  );
  assert.equal(
    JSON.parse(await readFile(summary.path, 'utf8')).decodedAudio.results
      .length,
    2,
  );
  const invalid = verify('invalid', '0:61');
  assert.equal(JSON.parse(invalid.stdout).checks.pictureScan.status, 'failed');
  await writeFile(file, (await readFile(file)).subarray(0, 64));
  const broken = JSON.parse(verify('broken', 'all').stdout);
  assert.equal(broken.checks.decode.status, 'failed');
  assert.equal(broken.checks.pictureScan.status, 'not-run');
});
