import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { compileVideo, previewVideo } from '@opencut/sdk';
import type { VideoDefinition } from '@opencut/sdk';
import { fixtureDirectory } from '../fixture-paths.js';
import { ffmpeg, verifyVideoTimestamps } from './media-comparison.js';

const run = promisify(execFile);
const cli = fileURLToPath(
  new URL('../../apps/cli/dist/index.js', import.meta.url),
);
const rate = { numerator: 24000, denominator: 1001 };
const width = 160;
const height = 96;
const duration = 24;

test('cold picture workers can render adjacent ranges of the same React graphic', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(join(fixtureDirectory, 'picture-workers-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = (name: string) => join(directory, name);
  const project = path('edit.video.ts');
  await writeFile(
    path('Widget.tsx'),
    `
    import { useGraphicFrame } from '@opencut/graphics/react';
    export default function Widget() {
      const frame = useGraphicFrame();
      return <svg width="96" height="64"><rect x={frame * 8} width="40" height="64" fill="blue"/></svg>;
    }
  `,
  );
  const definition: VideoDefinition = {
    canvas: { width: 96, height: 64, frameRate: 24, durationFrames: 4 },
    assets: {
      widget: {
        kind: 'graphic',
        renderer: 'react',
        path: 'Widget.tsx',
        width: 96,
        height: 64,
        durationFrames: 4,
      },
    },
    tracks: [
      { type: 'video', clips: [{ asset: 'widget', at: 0, sourceOut: 4 }] },
      {
        type: 'text',
        clips: [
          { at: 0, duration: 2, text: { content: 'First' } },
          { at: 2, duration: 2, text: { content: 'Second' } },
        ],
      },
    ],
  };
  await writeFile(project, 'export default ' + JSON.stringify(definition));
  const args = [
    project,
    '--picture-cache',
    path('parallel-cache'),
    '--picture-workers',
    '2',
    '--quality',
    'fast',
    '--encoder',
    'software',
    '-o',
    path('parallel.mp4'),
    '--json',
  ];
  const { stdout: plan } = await run(process.execPath, [
    cli,
    'render',
    'plan',
    ...args,
  ]);
  if (JSON.parse(plan).pictureScheduling.workers < 2) {
    t.skip('The host render budget allows only one picture worker.');
    return;
  }
  const { stdout } = await run(process.execPath, [cli, 'render', ...args], {
    timeout: 30_000,
  });
  const { pictureRanges } = JSON.parse(stdout);
  assert.deepEqual(pictureRanges, [
    { startFrame: 0, endFrame: 2, status: 'rendered' },
    { startFrame: 2, endFrame: 4, status: 'rendered' },
  ]);
  await run(
    process.execPath,
    [
      cli,
      'render',
      project,
      '--picture-cache',
      path('serial-cache'),
      '--quality',
      'fast',
      '--encoder',
      'software',
      '-o',
      path('serial.mp4'),
    ],
    { timeout: 30_000 },
  );
  const hash = (name: string) =>
    ffmpeg([
      '-i',
      path(name),
      '-map',
      '0:v:0',
      '-f',
      'hash',
      'pipe:1',
    ]).toString();
  assert.equal(hash('parallel.mp4'), hash('serial.mp4'));
});

test('quick clip and frame previews scale group crops and offsets into preview pixels', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(join(fixtureDirectory, 'preview-group-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = (name: string) => join(directory, name);
  const project = path('edit.video.ts');
  const output = path('preview.mp4');
  await writeFile(
    path('Red.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="144" height="256"><rect width="144" height="256" fill="red"/></svg>',
  );
  const definition: VideoDefinition = {
    canvas: {
      width: 144,
      height: 256,
      frameRate: 24,
      durationFrames: 2,
      backgroundColor: '#000000',
    },
    assets: { red: { kind: 'graphic', renderer: 'svg', path: 'Red.svg' } },
    tracks: [
      {
        type: 'video',
        id: 'plate',
        clips: [{ asset: 'red', at: 0, duration: 2 }],
      },
    ],
    visualGroups: [
      {
        id: 'red-group',
        tracks: ['plate'],
        x: 12,
        y: 8,
        clip: { x: 10, y: 12, width: 100, height: 100 },
      },
    ],
  };
  await writeFile(project, 'export default ' + JSON.stringify(definition));
  const { stdout } = await run(
    process.execPath,
    [
      cli,
      'preview',
      'clip',
      project,
      '--quick',
      '--size',
      '128',
      '--from',
      '0',
      '--to',
      '2',
      '-o',
      output,
      '--json',
    ],
    { timeout: 30_000 },
  );
  const preview = JSON.parse(stdout);
  assert.deepEqual([preview.width, preview.height], [72, 128]);
  const decode = (file: string) =>
    ffmpeg([
      '-i',
      file,
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    ]);
  const png = path('frame.png');
  const video = await compileVideo(project, { preview: true, quality: 'fast' });
  const frame = await previewVideo(video).frame(0, png, {
    maxDimension: 128,
    previewAtSize: true,
  });
  assert.deepEqual([frame.width, frame.height], [72, 128]);
  for (const rgb of [decode(output), decode(png)]) {
    const red = (x: number, y: number) => rgb[(y * 72 + x) * 3]!;
    assert.ok(red(14, 14) > 180, 'scaled group covers the expected position');
    assert.ok(
      red(7, 14) < 40 && red(14, 5) < 40,
      'pixels before the crop stay black',
    );
    assert.ok(
      red(64, 30) < 40 && red(30, 64) < 40,
      'pixels after the crop stay black',
    );
  }
});

test('bounded quick preview applies the same clip transforms as a single frame', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(join(fixtureDirectory, 'preview-bounded-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = (name: string) => join(directory, name);
  const project = path('edit.video.ts');
  const frameCount = 34;
  await writeFile(
    path('Red.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="96"><rect width="160" height="96" fill="red"/></svg>',
  );
  const definition: VideoDefinition = {
    canvas: {
      width: 160,
      height: 96,
      frameRate: 24,
      durationFrames: frameCount,
    },
    assets: { red: { kind: 'graphic', renderer: 'svg', path: 'Red.svg' } },
    tracks: [
      {
        type: 'video',
        clips: Array.from({ length: frameCount }, (_, at) => ({
          asset: 'red',
          at,
          duration: 1,
          visual: { x: 48, scale: 0.5 },
        })),
      },
    ],
  };
  await writeFile(project, 'export default ' + JSON.stringify(definition));
  const video = await compileVideo(project, { preview: true, quality: 'fast' });
  const preview = previewVideo(video);
  const output = path('preview.mp4');
  const clip = await preview.clip(
    { startFrame: 0, endFrame: frameCount },
    output,
    { maxDimension: 80, quick: true },
  );
  assert.deepEqual([clip.width, clip.height], [80, 48]);
  assert.ok(clip.pictureRanges && clip.pictureRanges.length > 1);
  const reference = path('frame.png');
  await preview.frame(0, reference, { maxDimension: 80, previewAtSize: true });
  for (const file of [reference, output]) {
    const rgb = ffmpeg([
      '-i',
      file,
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    ]);
    const red = (x: number) => rgb[(24 * clip.width + x) * 3]!;
    assert.ok(red(38) < 40, `position before the transformed layer in ${file}`);
    assert.ok(
      red(77) > 180,
      `position inside the transformed layer in ${file}`,
    );
  }
});

test('bounded readback preserves rotated video pixels and timestamps at canvas edges', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(join(fixtureDirectory, 'rotate-readback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = (name: string) => join(directory, name);
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=128x72:r=24:d=1',
    '-c:v',
    'libx264',
    '-threads',
    '1',
    '-pix_fmt',
    'yuv420p',
    path('moving.mp4'),
  ]);
  const frameRate = { numerator: 24, denominator: 1 };
  const motion = (initial: number, final: number) => [
    {
      time: { numerator: 0, denominator: 1 },
      value: initial,
      easing: 'ease-in-out' as const,
    },
    {
      time: { numerator: 11, denominator: 24 },
      value: final,
      easing: 'linear' as const,
    },
  ];
  const project = path('edit.video.ts');
  const definition: VideoDefinition = {
    canvas: {
      width: 384,
      height: 216,
      frameRate,
      durationFrames: 22,
      backgroundColor: '#203750',
    },
    assets: { moving: { kind: 'video', path: 'moving.mp4' } },
    tracks: [
      {
        type: 'video',
        clips: [
          {
            id: 'left',
            asset: 'moving',
            at: 2,
            sourceIn: 2,
            sourceOut: 18,
            visual: {
              x: -152,
              y: 58,
              scale: 0.42,
              rotation: 29,
              opacity: 0.61,
              crop: { left: 0.03, top: 0.08, right: 0.1, bottom: 0 },
            },
          },
        ],
      },
      {
        type: 'video',
        clips: [
          {
            id: 'right',
            asset: 'moving',
            at: 7,
            sourceIn: 1,
            sourceOut: 12,
            visual: {
              x: 146,
              y: -72,
              scale: 0.46,
              rotation: -18,
              opacity: 0.78,
            },
          },
        ],
      },
      {
        type: 'video',
        clips: [
          {
            id: 'animated',
            asset: 'moving',
            at: 4,
            sourceOut: 16,
            visual: {
              fit: 'cover',
              y: -79.5,
              crop: { left: 0.08, top: 0.07, right: 0, bottom: 0.09 },
            },
            keyframes: {
              x: motion(-244.25, -87.75),
              y: motion(-94.5, -53.75),
              scale: motion(0.18, 0.42),
              rotation: motion(4, -61),
              opacity: motion(0, 0.87),
            },
          },
        ],
      },
    ],
  };
  await writeFile(project, 'export default ' + JSON.stringify(definition));
  const hash = (file: string) =>
    ffmpeg([
      '-i',
      file,
      '-map',
      '0:v:0',
      '-pix_fmt',
      'rgb24',
      '-f',
      'hash',
      'pipe:1',
    ]).toString();
  const controls = [
    project,
    '--encoder',
    'software',
    '--quality',
    'fast',
    '--json',
  ];
  const legacy = path('reference.mp4');
  await run(process.execPath, [cli, 'render', ...controls, '-o', legacy], {
    env: { ...process.env, OPENCUT_PICTURE_BACKEND: 'legacy' },
  });
  const expected = hash(legacy);
  for (const [name, useCache] of [
    ['direct', false],
    ['cached', true],
    ['warm', true],
  ] as const) {
    const output = path(name + '.mp4');
    await run(process.execPath, [
      cli,
      'render',
      ...controls,
      ...(useCache ? ['--picture-cache', path('cache')] : []),
      '-o',
      output,
    ]);
    assert.equal(hash(output), expected, name);
    verifyVideoTimestamps(output, frameRate, 22);
  }
});

test('a held transformed title preserves the reference pixels through preview and export', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(join(fixtureDirectory, 'held-title-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = (name: string) => join(directory, name);
  const project = path('edit.video.ts');
  const definition: VideoDefinition = {
    canvas: {
      width: 320,
      height: 180,
      frameRate: rate,
      durationFrames: 12,
      backgroundColor: '#17604c',
    },
    tracks: [
      {
        type: 'text',
        clips: [
          {
            at: 2,
            duration: 7,
            text: {
              content: 'Translucent title',
              fontSize: 27,
              color: '#c369ee',
            },
            visual: {
              x: 0.25,
              y: -3.5,
              opacity: 0.61,
              rotation: -12,
              scale: 1.06,
            },
          },
        ],
      },
      {
        type: 'text',
        clips: [
          {
            at: 5,
            duration: 7,
            text: { content: 'Overlap', fontSize: 22, color: '#ffc44d' },
            visual: { x: 4.5, y: 18.25, opacity: 0.73, rotation: 17 },
          },
        ],
      },
    ],
  };
  await writeFile(project, 'export default ' + JSON.stringify(definition));
  const bytes = (file: string) =>
    ffmpeg([
      '-i',
      file,
      '-map',
      '0:v:0',
      '-pix_fmt',
      'rgb24',
      '-f',
      'hash',
      'pipe:1',
    ]).toString();
  let frameReference: string | undefined;
  let deliveryReference: string | undefined;
  for (const backend of ['legacy', 'rust'] as const) {
    const env = { ...process.env, OPENCUT_PICTURE_BACKEND: backend };
    const frame = path(`${backend}.png`);
    await run(
      process.execPath,
      [cli, 'preview', 'frame', project, '--frame', '6', '-o', frame],
      { env },
    );
    const result = bytes(frame);
    if (frameReference) assert.equal(result, frameReference);
    else frameReference = result;
    const output = path(`${backend}.mp4`);
    await run(
      process.execPath,
      [
        cli,
        'render',
        project,
        '--quality',
        'fast',
        '--encoder',
        'software',
        '-o',
        output,
      ],
      { env },
    );
    const rendered = bytes(output);
    if (deliveryReference) assert.equal(rendered, deliveryReference);
    else deliveryReference = rendered;
  }
});

test('held still overlays preserve translucent pixels without intermediate video encoding', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(join(fixtureDirectory, 'held-overlay-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = (name: string) => join(directory, name);
  const project = path('edit.video.ts');
  await writeFile(
    path('Panel.svg'),
    `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="96">
    <defs><linearGradient id="fade"><stop stop-color="#27db68" stop-opacity=".23"/><stop offset="1" stop-color="#ec2dab" stop-opacity=".81"/></linearGradient></defs>
    <rect x="6" y="4" width="148" height="84" rx="7" fill="url(#fade)"/>
    <circle cx="66" cy="32" r="27" fill="#ffc334" opacity=".36"/>
  </svg>`,
  );
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'color=0x81beed@0.43:s=96x64,format=rgba',
    '-frames:v',
    '1',
    '-threads',
    '1',
    path('overlay.png'),
  ]);
  const definition: VideoDefinition = {
    canvas: {
      width: 320,
      height: 180,
      frameRate: rate,
      durationFrames: 16,
      backgroundColor: '#385b75',
    },
    assets: {
      panel: { kind: 'graphic', renderer: 'svg', path: 'Panel.svg' },
      image: { kind: 'image', path: 'overlay.png' },
    },
    tracks: [
      {
        type: 'video',
        clips: [
          {
            asset: 'panel',
            at: 1,
            duration: 13,
            visual: { x: -14.75, scale: 0.79, rotation: 7, opacity: 0.83 },
          },
        ],
      },
      {
        type: 'video',
        clips: [
          {
            asset: 'image',
            at: 6,
            duration: 10,
            visual: { x: 35.25, y: 11.75, scale: 0.62, rotation: -12 },
          },
        ],
      },
    ],
  };
  await writeFile(project, 'export default ' + JSON.stringify(definition));
  const trace = path('encoders');
  const real = (await run('which', ['ffmpeg'])).stdout.trim();
  await writeFile(trace, '');
  await writeFile(
    path('ffmpeg'),
    `#!/bin/sh
for arg do
  if [ "$arg" = -encoders ]; then
    "$OPENCUT_TEST_FFMPEG" "$@" | awk '$2 != "ffv1"'
    exit
  fi
  if [ "$arg" = ffv1 ]; then printf 'ffv1\\n' >> "$OPENCUT_TEST_ENCODERS"; fi
done
exec "$OPENCUT_TEST_FFMPEG" "$@"
`,
    { mode: 0o755 },
  );
  const hashes = (file: string) =>
    ffmpeg([
      '-i',
      file,
      '-map',
      '0:v:0',
      '-pix_fmt',
      'rgb24',
      '-f',
      'hash',
      'pipe:1',
    ])
      .toString()
      .trim();
  for (const backend of ['legacy', 'rust']) {
    const env = {
      ...process.env,
      OPENCUT_PICTURE_BACKEND: backend,
      OPENCUT_TEST_ENCODERS: trace,
      OPENCUT_TEST_FFMPEG: real,
      PATH: [directory, process.env.PATH ?? ''].join(delimiter),
    };
    const frame = path(`${backend}.png`);
    const output = path(`${backend}.mp4`);
    await writeFile(trace, '');
    await run(
      process.execPath,
      [cli, 'preview', 'frame', project, '--frame', '9', '-o', frame],
      { env },
    );
    await run(
      process.execPath,
      [
        cli,
        'render',
        project,
        '--quality',
        'fast',
        '--encoder',
        'software',
        '-o',
        output,
      ],
      { env },
    );
    if (backend === 'legacy') {
      assert.ok((await readFile(trace, 'utf8')).includes('ffv1'));
    } else {
      assert.equal(hashes(frame), hashes(path('legacy.png')));
      assert.equal(hashes(output), hashes(path('legacy.mp4')));
      assert.equal(await readFile(trace, 'utf8'), '');
      await run(
        process.execPath,
        [cli, 'render', 'plan', project, '-o', path('planned.mp4'), '--json'],
        { env },
      );
    }
  }
});

test('a fixed crop and zoom preserves visible detail from an oversized source', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(join(fixtureDirectory, 'zoom-detail-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = (name: string) => join(directory, name);
  const width = 1280;
  const height = 720;
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    "nullsrc=s=5120x2880:r=1,geq=lum='if(mod(X,2),235,16)':" +
      "cb='if(lt(Y,600),176,if(gt(Y,820),72,128))':" +
      "cr='if(lt(Y,600),204,if(gt(Y,820),48,128))'",
    '-frames:v',
    '1',
    '-c:v',
    'ffv1',
    '-threads',
    '1',
    '-pix_fmt',
    'yuv420p',
    '-colorspace',
    'bt709',
    '-color_primaries',
    'bt709',
    '-color_trc',
    'bt709',
    '-color_range',
    'tv',
    path('detail.mkv'),
  ]);
  const contrast = async (
    name: string,
    visual: {
      scale?: number;
      fit?: 'stretch';
      crop?: { left: number; right: number; top: number; bottom: number };
      sourceWindow?: { x: number; y: number; width: number; height: number };
    },
  ) => {
    const definition: VideoDefinition = {
      canvas: { width, height, frameRate: 24, durationFrames: 1 },
      assets: { detail: { kind: 'video', path: 'detail.mkv' } },
      tracks: [
        {
          type: 'video',
          clips: [{ asset: 'detail', at: 0, sourceOut: 1, visual }],
        },
      ],
    };
    const project = path(name + '.video.ts');
    const output = path(name + '.png');
    await writeFile(project, 'export default ' + JSON.stringify(definition));
    const video = await compileVideo(project, {
      preview: true,
      quality: 'fast',
    });
    await previewVideo(video).frame(0, output);
    const rgb = ffmpeg([
      '-i',
      output,
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    ]);
    const row = (height / 2) * width + width / 2;
    return {
      contrast:
        Array.from({ length: 32 }, (_, x) =>
          Math.abs(rgb[(row + x) * 3]! - rgb[(row + x + 1) * 3]!),
        ).reduce((sum, delta) => sum + delta, 0) / 32,
      patches: [16, height - 16].flatMap((y) => [
        ...rgb.subarray((y * width + 16) * 3, (y * width + 18) * 3),
      ]),
    };
  };
  const reference = await contrast('source-region', {
    fit: 'stretch',
    sourceWindow: { x: 1920, y: 1080, width, height },
  });
  const zoomed = await contrast('visual-zoom', {
    scale: 4,
    crop: { left: 0, right: 0, top: 0, bottom: 0.01 },
  });
  t.diagnostic(
    `Visible 1-pixel stripe contrast, reference ${reference.contrast}, zoom ${zoomed.contrast}`,
  );
  assert.ok(reference.contrast >= 240);
  assert.ok(zoomed.contrast >= reference.contrast * 0.95);
  assert.ok(
    zoomed.patches.every(
      (value, i) => Math.abs(value - reference.patches[i]!) <= 2,
    ),
  );

  const controls = [
    path('visual-zoom.video.ts'),
    '--encoder',
    'software',
    '--quality',
    'fast',
    '--picture-cache',
    path('cache'),
    '--json',
  ];
  await run(
    process.execPath,
    [cli, 'render', ...controls, '-o', path('legacy.mp4')],
    {
      env: { ...process.env, OPENCUT_PICTURE_BACKEND: 'legacy' },
    },
  );
  const check = async (mode: string, output: string) =>
    JSON.parse(
      (
        await run(process.execPath, [
          cli,
          ...mode.split(' '),
          ...controls,
          '-o',
          path(output),
        ])
      ).stdout,
    ).pictureRanges.map(({ status }: { status: string }) => status);
  assert.deepEqual(await check('render plan', 'fresh.mp4'), ['rebuild']);
  assert.deepEqual(await check('render', 'fresh.mp4'), ['rendered']);
  assert.deepEqual(await check('render plan', 'warm.mp4'), ['reuse']);
});

test(
  'Rust and legacy picture backends match previews, exports and reused cache ranges',
  { timeout: 120_000 },
  async (t) => {
    await mkdir(fixtureDirectory, { recursive: true });
    const directory = await mkdtemp(join(fixtureDirectory, 'picture-backend-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const path = (name: string) => join(directory, name);
    const project = path('edit.video.ts');
    const poster =
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="60"><rect x="2" y="3" width="50" height="40" fill="#69a2fc" opacity=".78"/><text x="5" y="31" font-size="12" fill="white">静态</text></svg>';
    const mask =
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="60"><ellipse cx="52" cy="30" rx="47" ry="24" fill="white" opacity=".85"/></svg>';
    await Promise.all([
      writeFile(path('Mark.svg'), poster),
      writeFile(path('Mask.svg'), mask),
      writeFile(path('label.ts'), "export const label = 'Picture parity';"),
      writeFile(
        path('Widget.tsx'),
        `
      import { useGraphicFrame } from '@opencut/graphics/react';
      export default function Widget() {
        const frame = useGraphicFrame();
        return <svg width="100" height="60"><rect x={frame / 2} y="10" width="65" height="32" fill="#ff5800" fillOpacity=".7"/><circle cx="62" cy="25" r="11" fill="#31ffc4"/></svg>;
      }
    `,
      ),
    ]);
    ffmpeg([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=192x108:r=24000/1001',
      '-frames:v',
      '104',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-g',
      '12',
      path('Video.mp4'),
    ]);
    const definition: VideoDefinition = {
      version: 3,
      canvas: {
        width,
        height,
        frameRate: rate,
        durationFrames: duration,
        backgroundColor: '#203040',
      },
      assets: {
        video: { kind: 'video', path: 'Video.mp4' },
        widget: {
          kind: 'graphic',
          renderer: 'react',
          path: 'Widget.tsx',
          width: 100,
          height: 60,
          durationFrames: duration,
        },
        mark: { kind: 'graphic', renderer: 'svg', path: 'Mark.svg' },
        mask: { kind: 'graphic', renderer: 'svg', path: 'Mask.svg' },
      },
      tracks: [
        {
          type: 'video',
          id: 'video-track',
          clips: [
            { id: 'first', asset: 'video', at: 0, sourceIn: 61, sourceOut: 73 },
            {
              id: 'second',
              asset: 'video',
              at: 12,
              sourceIn: 80,
              sourceOut: 92,
              visual: {
                sourceWindow: { x: 3, y: 5, width: 160, height: 92 },
                fit: 'contain',
                rotation: 7,
              },
              grade: {
                exposure: 0.14,
                saturation: 0.9,
                temperature: 0,
                tint: 0,
                contrast: 1,
                curve: [],
              },
            },
          ],
        },
        {
          type: 'video',
          id: 'graphics',
          clips: [
            {
              asset: 'widget',
              at: 0,
              sourceOut: duration,
              visual: { scale: 0.7, opacity: 0.8 },
              keyframes: {
                x: [
                  {
                    time: { numerator: 0, denominator: 1 },
                    value: -17.25,
                    easing: 'ease-in-out',
                  },
                  {
                    time: { numerator: 3, denominator: 4 },
                    value: 16.25,
                    easing: 'linear',
                  },
                ],
              },
            },
          ],
        },
        {
          type: 'video',
          id: 'matte',
          clips: [{ asset: 'mask', at: 0, duration }],
        },
        {
          type: 'video',
          clips: [
            {
              asset: 'mark',
              at: 3,
              duration: 18,
              visual: { x: 44, y: -20, scale: 0.5 },
            },
          ],
        },
        {
          type: 'text',
          clips: [
            {
              at: 2,
              duration: 18,
              text: { content: 'Picture parity', fontSize: 16 },
              visual: { y: 23, rotation: -5 },
            },
          ],
        },
      ],
      visualGroups: [
        {
          id: 'glass',
          tracks: ['graphics', 'matte'],
          matte: 'matte',
          blend: 'screen',
          blur: 1.25,
          backdropBlur: 2,
          x: 4,
          scale: 0.92,
          rotation: 2,
          opacity: 0.85,
          clip: { x: 8, y: 4, width: 144, height: 84 },
        },
      ],
      transitions: [
        {
          id: 'transition',
          kind: 'cross-dissolve',
          from: 'first',
          to: 'second',
          frames: 6,
          style: { kind: 'blur', radius: 3 },
        },
      ],
    };
    await writeFile(
      project,
      `import { defineVideo } from '@opencut/sdk';\nimport { label } from './label.ts';\nexport default defineVideo({ ...${JSON.stringify(definition)}, name: label });\n`,
    );
    async function cliRun(backend: 'legacy' | 'rust', args: string[]) {
      const { stdout } = await run(process.execPath, [cli, ...args, '--json'], {
        env: { ...process.env, OPENCUT_PICTURE_BACKEND: backend },
        maxBuffer: 4 * 1024 * 1024,
        timeout: 60_000,
      });
      return JSON.parse(stdout);
    }
    const decodedHash = (file: string) =>
      ffmpeg([
        '-i',
        file,
        '-map',
        '0:v:0',
        '-pix_fmt',
        'rgb24',
        '-f',
        'hash',
        '-hash',
        'sha256',
        'pipe:1',
      ]).toString();
    const uncached = new Map<string, string>();
    for (const backend of ['legacy', 'rust'] as const) {
      for (const frame of [0, 11, 12, 18, 23]) {
        const output = path(`${backend}-${frame}.png`);
        await cliRun(backend, [
          'preview',
          'frame',
          project,
          '--frame',
          String(frame),
          '-o',
          output,
        ]);
        const hash = decodedHash(output);
        if (backend === 'legacy') uncached.set(String(frame), hash);
        else
          assert.equal(
            hash,
            uncached.get(String(frame)),
            `preview frame ${frame}`,
          );
      }
      const output = path(`${backend}.mp4`);
      await cliRun(backend, [
        'render',
        project,
        '--quality',
        'fast',
        '--encoder',
        'software',
        '-o',
        output,
      ]);
      verifyVideoTimestamps(output, rate, duration);
      const hash = decodedHash(output);
      if (backend === 'legacy') uncached.set('export', hash);
      else assert.equal(hash, uncached.get('export'), 'decoded export');
    }

    const cache = path("cache with 'quotes'");
    const cold = await cliRun('legacy', [
      'render',
      project,
      '--quality',
      'fast',
      '--encoder',
      'software',
      '--picture-cache',
      cache,
      '-o',
      path('legacy-cold.mp4'),
    ]);
    const warm = await cliRun('rust', [
      'render',
      project,
      '--quality',
      'fast',
      '--encoder',
      'software',
      '--picture-cache',
      cache,
      '-o',
      path('rust-warm.mp4'),
    ]);
    const newCache = await cliRun('rust', [
      'render',
      project,
      '--quality',
      'fast',
      '--encoder',
      'software',
      '--picture-cache',
      path('rust-cache'),
      '-o',
      path('rust-cold.mp4'),
    ]);
    assert.ok(cold.pictureRanges.length >= 4);
    assert.ok(
      cold.pictureRanges.every(
        ({ status }: { status: string }) => status === 'rendered',
      ),
    );
    assert.deepEqual(
      warm.pictureRanges,
      cold.pictureRanges.map((range: object) => ({
        ...range,
        status: 'reused',
      })),
    );
    assert.deepEqual(newCache.pictureRanges, cold.pictureRanges);
    const cached = decodedHash(path('legacy-cold.mp4'));
    assert.equal(decodedHash(path('rust-warm.mp4')), cached);
    assert.equal(decodedHash(path('rust-cold.mp4')), cached);
    verifyVideoTimestamps(path('rust-cold.mp4'), rate, duration);
  },
);
