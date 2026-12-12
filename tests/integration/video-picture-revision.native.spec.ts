import { cliEntry as entry } from './cli-entry.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { compileVideo } from '../../packages/core/dist/video-files.js';
import {
  planPictureRevision,
  renderPictureRevision,
} from '../../packages/core/dist/video-picture-revision.js';
import { testDirectory, fixtureDirectory } from '../fixture-paths.js';
import { runTool } from '../../scripts/fixture-lib.js';

const large = process.env.OPENCUT_HAT_FIXTURE_4K === '1';
const width = large ? 2160 : 108;
const height = large ? 3840 : 192;
const span = (startFrame: number, endFrame: number) => ({
  startFrame,
  endFrame,
});

test('source comparison preserves the cut through a trimmed source at fractional speed', async (t) => {
  if (
    !runTool('ffmpeg', ['-hide_banner', '-h', 'full']).includes(
      'filter_buffered_frames',
    )
  ) {
    t.skip(
      'This FFmpeg lacks the filter buffer limit required by software recipes.',
    );
    return;
  }
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await testDirectory(t, 'source-review-clock-');
  const edit = join(directory, 'edit.video.ts');
  const delivery = join(directory, 'delivery.mp4');
  const review = join(directory, 'review');
  const report = join(directory, 'report.json');
  const cache = join(directory, 'cache');
  runTool('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=blue:s=64x48:r=30:d=1.8',
    '-vf',
    "drawbox=w=iw:h=ih:c=red:t=fill:enable='between(n,12,23)',drawbox=w=iw:h=ih:c=lime:t=fill:enable='gte(n,24)'",
    '-c:v',
    'libx264',
    join(directory, 'source.mp4'),
  ]);
  await writeFile(
    edit,
    'export default ' +
      JSON.stringify({
        canvas: { width: 64, height: 48, frameRate: 30, durationFrames: 44 },
        assets: {
          source: {
            kind: 'video',
            path: 'source.mp4',
            recipe: [{ type: 'trim', start: 0.4, end: 1.6 }],
          },
        },
        tracks: [
          {
            type: 'video',
            clips: [
              {
                id: 'shot',
                asset: 'source',
                at: { numerator: 1, denominator: 6 },
                sourceOut: 19,
                speed: { numerator: 1, denominator: 2 },
              },
            ],
          },
        ],
      }),
  );
  const invoke = (args: string[]) => {
    const result = spawnSync(
      process.execPath,
      [entry, ...args, '--recipe-cache', cache, '--json'],
      { encoding: 'utf8', timeout: 30_000 },
    );
    assert.equal(
      result.status,
      0,
      result.error?.message || result.stdout || result.stderr,
    );
    return result.stdout;
  };
  await writeFile(
    report,
    invoke([
      'render',
      edit,
      '--output',
      delivery,
      '--revision-evidence',
      '--quality',
      'fast',
      '--encoder',
      'software',
    ]),
  );
  const result = JSON.parse(
    invoke([
      'review',
      delivery,
      '--source-comparison',
      '--definition',
      edit,
      '--from',
      '5',
      '--to',
      '35',
      '--render-report',
      report,
      '--output',
      review,
    ]),
  );
  assert.equal(result.mapping.status, 'verified');
  assert.deepEqual(result.sourceTime, {
    original: { numerator: 2, denominator: 5 },
    processed: { numerator: 0, denominator: 1 },
  });
  const colors: Record<string, string> = {};
  for (const panel of ['original.mp4', 'processed.mp4', 'delivered.mp4']) {
    const decoded = spawnSync('ffmpeg', [
      '-v',
      'error',
      '-i',
      join(review, panel),
      '-vf',
      'crop=2:2:(iw-2)/2:ih-2',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    ]);
    assert.equal(decoded.status, 0, decoded.stderr.toString());
    const frames = decoded.stdout;
    assert.equal(frames.length, 30 * 12, panel);
    const samples: string[] = [];
    for (let frame = 0; frame < 30; frame++) {
      const [red, green, blue] = frames.subarray(frame * 12, frame * 12 + 3);
      if (red! > 220 && green! < 25 && blue! < 25) samples.push('R');
      else if (red! < 25 && green! > 220 && blue! < 25) samples.push('G');
      else
        assert.fail(`${panel} frame ${frame} was [${red}, ${green}, ${blue}]`);
    }
    colors[panel] = samples.join('');
  }
  const expected = 'R'.repeat(24) + 'G'.repeat(6);
  assert.deepEqual(colors, {
    'original.mp4': expected,
    'processed.mp4': expected,
    'delivered.mp4': expected,
  });
});

test('React prop spans reuse later coded picture and keep audio in sync', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await testDirectory(t, 'react-title-splice-');
  const path = (file: string) => join(directory, file);
  const edit = path('edit.video.ts');
  const baseline = path('baseline.mp4');
  const output = path('revision.mp4');
  const component = (color: string) =>
    writeFile(
      path('title.tsx'),
      `export default function Title({ title }) {
      return <div style={{ background: '${color}', color: 'white', width: '100%', height: '100%' }}>{title}</div>;
    }`,
    );
  const write = (title: string) =>
    writeFile(
      edit,
      'export default ' +
        JSON.stringify({
          canvas: {
            width: 108,
            height: 64,
            frameRate: 30,
            durationFrames: 360,
          },
          assets: {
            title: {
              kind: 'graphic',
              renderer: 'react',
              path: 'title.tsx',
              durationFrames: 360,
              staticRanges: [span(0, 304), span(304, 360)],
              props: { title: 'After the opening' },
            },
            tone: { kind: 'audio', path: 'tone.wav' },
          },
          tracks: [
            {
              type: 'video',
              clips: [
                {
                  id: 'title-placement',
                  asset: 'title',
                  at: 0,
                  sourceOut: 360,
                  propSpans: [{ ...span(0, 304), props: { title } }],
                },
              ],
            },
            {
              type: 'audio',
              clips: [{ asset: 'tone', at: 0, sourceOut: 360 }],
            },
          ],
        }),
    );
  const render = (args: string[], expected = 0) => {
    const result = spawnSync(
      process.execPath,
      [entry, 'render', edit, ...args, '--json'],
      {
        encoding: 'utf8',
        timeout: 90_000,
      },
    );
    assert.equal(
      result.status,
      expected,
      result.error?.message || result.stdout || result.stderr.slice(-4000),
    );
    return JSON.parse(result.stdout);
  };
  runTool('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=12',
    path('tone.wav'),
  ]);
  await component('#222');
  await write('Old opening');
  render([
    '-o',
    baseline,
    '--encoder',
    'software',
    '--keyframe-interval',
    '30',
    '--revision-evidence',
  ]);
  await write('A new opening');
  const args = ['-o', output, '--picture-from', baseline];
  const plan = render([...args, '--preflight']);
  assert.deepEqual(plan.changedRanges, [span(0, 304)]);
  assert.deepEqual(plan.encodeRanges, [{ ...span(0, 330), action: 'encode' }]);
  assert.deepEqual(plan.copyRanges, [{ ...span(330, 360), action: 'copy' }]);
  assert.ok(
    plan.rangeEvidence[1].evidence.includes('matching-picture-dependencies'),
  );
  const result = render(args);
  assert.equal(result.frameCount, 360);
  assert.equal(result.durationSeconds, 12);
  assert.equal(result.verification.packetIdentity, true);
  assert.equal(result.verification.completeDecode, true);
  assert.equal(result.verification.audioIdentity.passed, true);
  assert.deepEqual(result.verification.joins, [330]);
  const hashes = (file: string) =>
    runTool('ffmpeg', [
      '-v',
      'error',
      '-i',
      file,
      '-an',
      '-vf',
      'select=eq(n\\,0)+eq(n\\,340)',
      '-fps_mode',
      'passthrough',
      '-f',
      'framemd5',
      'pipe:1',
    ])
      .split('\n')
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => line.split(',').at(-1));
  const reference = hashes(baseline);
  const revision = hashes(output);
  assert.notEqual(reference[0], revision[0]);
  assert.equal(reference[1], revision[1]);

  await component('#a22');
  const opaqueArgs = ['-o', path('opaque.mp4'), '--picture-from', baseline];
  const opaque = render([...opaqueArgs, '--preflight'], 1);
  assert.deepEqual(
    opaque.changedRanges,
    [span(0, 360)],
    JSON.stringify(opaque),
  );
  assert.deepEqual(opaque.copyRanges, []);
  assert.equal(opaque.fullRenderRequired, true);
  const fallback = render([...opaqueArgs, '--fallback']);
  assert.equal(fallback.revisionFallback.preflight.fullRenderRequired, true);
  assert.equal(fallback.frameCount, 360);
});

test('HEVC revision moves a closed packet range past a 1.8 second insert', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await testDirectory(t, 'ripple-revision-');
  const path = (file: string) => join(directory, file);
  runTool('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=108x192:r=60:d=6',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=6',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    path('source.mp4'),
  ]);
  const run = (...args: string[]) => {
    const result = spawnSync(
      process.execPath,
      [entry, 'render', ...args, '--json'],
      {
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    assert.equal(
      result.status,
      0,
      result.error?.message || result.stderr || result.stdout,
    );
    if (args.includes('--picture-from') && !args.includes('--preflight')) {
      const events = result.stderr
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line))
        .filter((e) => e.event === 'progress');
      assert.equal(events.filter((e) => e.stage === 'ready').length, 1);
      assert.equal(events.at(-1).stage, 'ready');
      assert.equal(events.at(-1).overall.percent, 100);
      assert.equal(
        events.at(-1).overall.completedRanges,
        JSON.parse(result.stdout).pictureRanges.length,
      );
      let prior = 0;
      for (const e of events.slice(0, -1)) {
        const percent = e.overall.percent;
        if (percent === null) continue;
        assert.ok(percent >= prior && percent < 100);
        prior = percent;
      }
    }
    return JSON.parse(result.stdout);
  };
  const edit = path('edit.video.ts');
  const baseline = path('baseline.mp4');
  const output = path('revision.mp4');
  const write = (inserted: number) =>
    writeFile(
      edit,
      'export default ' +
        JSON.stringify({
          canvas: {
            width: 108,
            height: 192,
            frameRate: 60,
            durationFrames: 240 + inserted,
          },
          assets: { camera: { kind: 'video', path: 'source.mp4' } },
          tracks: [
            {
              type: 'video',
              clips: [
                { id: 'opening', asset: 'camera', at: 0, sourceOut: 120 },
                ...(inserted
                  ? [
                      {
                        id: 'reaction',
                        asset: 'camera',
                        at: 120,
                        sourceIn: 240,
                        sourceOut: 240 + inserted,
                      },
                    ]
                  : []),
                {
                  id: 'closing',
                  asset: 'camera',
                  at: 120 + inserted,
                  sourceIn: 120,
                  sourceOut: 240,
                },
              ],
            },
          ],
        }),
    );
  await write(0);
  run(
    edit,
    '-o',
    baseline,
    '--revision-evidence',
    '--codec',
    'hevc',
    '--encoder',
    'software',
    '--quality',
    'fast',
    '--keyframe-interval',
    '15',
  );
  await write(108);
  const args = [edit, '-o', output, '--picture-from', baseline];
  const plan = run(...args, '--preflight');
  assert.deepEqual(plan.copyRanges, [
    { ...span(0, 120), action: 'copy' },
    { ...span(228, 348), sourceStartFrame: 120, action: 'copy' },
  ]);
  assert.deepEqual(plan.encodeRanges, [
    { ...span(120, 228), action: 'encode' },
  ]);
  assert.equal(plan.audio, 'render');
  const result = run(...args);
  assert.equal(result.verification.packetIdentity, true);
  assert.equal(result.frameCount, 348);
  assert.equal(result.revisionEvidence.frameCount, 348);

  await write(0);
  const shortened = run(
    edit,
    '-o',
    path('shortened.mp4'),
    '--picture-from',
    output,
  );
  assert.equal(shortened.frameCount, 240);
  assert.equal(shortened.preflight.framesToEncode, 0);
  assert.deepEqual(shortened.preflight.copyRanges, [
    { ...span(0, 120), action: 'copy' },
    { ...span(120, 240), sourceStartFrame: 228, action: 'copy' },
  ]);
});

test('a changed picture revision stage cannot be published after verification', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(join(fixtureDirectory, 'revision-stage-'));
  const scratchRoot = await mkdtemp(
    join(fixtureDirectory, 'revision-scratch-'),
  );
  const configuredScratch = process.env.OPENCUT_SCRATCH_DIR;
  process.env.OPENCUT_SCRATCH_DIR = scratchRoot;
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(async () => {
    if (configuredScratch === undefined) delete process.env.OPENCUT_SCRATCH_DIR;
    else process.env.OPENCUT_SCRATCH_DIR = configuredScratch;
    await rm(scratchRoot, { recursive: true, force: true });
  });
  const edit = join(directory, 'edit.video.ts');
  const baseline = join(directory, 'approved.mp4');
  const output = join(directory, 'revision.mp4');
  const write = (content: string) =>
    writeFile(
      edit,
      'export default ' +
        JSON.stringify({
          canvas: { width: 96, height: 64, frameRate: 24, durationFrames: 72 },
          tracks: [
            {
              type: 'text',
              clips: [{ at: 0, duration: 12, text: { content } }],
            },
          ],
        }),
    );
  await write('Opening');
  const render = spawnSync(
    process.execPath,
    [
      entry,
      'render',
      edit,
      '-o',
      baseline,
      '--revision-evidence',
      '--quality',
      'fast',
      '--encoder',
      'software',
      '--keyframe-interval',
      '12',
      '--json',
    ],
    { encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(render.status, 0, render.stderr || render.stdout);
  const { revisionEvidence, outputFingerprint } = JSON.parse(render.stdout);
  await write('New opening');
  const video = await compileVideo(edit);
  const preflight = await planPictureRevision(
    video,
    baseline,
    output,
    revisionEvidence,
    outputFingerprint,
  );
  assert.equal(
    preflight.report.status,
    'eligible',
    preflight.report.reasons.join('\n'),
  );
  const stages: string[] = [];
  await assert.rejects(
    renderPictureRevision(video, output, revisionEvidence, preflight, {
      onProgress(event) {
        stages.push(event.stage!);
        assert.notEqual(event.overall?.percent, 100);
      },
      async publishOutput(_result, commit) {
        const scratch = (await readdir(scratchRoot)).find((name) =>
          name.startsWith('opencut-picture-revision-'),
        );
        assert.ok(scratch);
        await writeFile(
          join(scratchRoot, scratch, 'delivery.mp4'),
          'changed revision stage',
        );
        await commit();
      },
    }),
    {
      code: 'SOURCE_CHANGED',
      message: /changed during staged revision verification/,
    },
  );
  assert.ok(stages.includes('encoding'));
  assert.ok(!stages.includes('ready'));
  await assert.rejects(readFile(output), { code: 'ENOENT' });
});

test('local revision reports timestamp failures and produces a reusable fallback', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(
    join(fixtureDirectory, "step cards' revision-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = (file: string) => join(directory, file);
  const baseline = path('approved.mp4');
  const report = path('approved.render.json');
  const output = path('revised.mp4');
  const source = path('source.mp4');
  const draft = path('edit.video.ts');
  const runRender = (args: string[], status = 0, env = process.env) => {
    const result = spawnSync(process.execPath, [entry, 'render', ...args], {
      encoding: 'utf8',
      env,
      timeout: 60_000,
    });
    assert.equal(result.status, status, result.error?.message || result.stderr);
    return result;
  };
  const render = (args: string[], status?: number, env?: NodeJS.ProcessEnv) =>
    JSON.parse(runRender([...args, '--json'], status, env).stdout);
  runTool('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=108x192:r=60:d=0.6',
    '-c:v',
    'libx264',
    source,
  ]);
  const definition = {
    canvas: { width: 108, height: 192, frameRate: 60, durationFrames: 36 },
    assets: { picture: { kind: 'video', path: 'source.mp4' } },
    tracks: [
      { type: 'video', clips: [{ asset: 'picture', at: 0, sourceOut: 36 }] },
    ],
  };
  const stepCard = {
    type: 'text',
    clips: [{ at: 14, duration: 5, text: { content: 'Prep', fontSize: 20 } }],
  };
  const write = (
    tracks: unknown[],
    assets: Record<string, unknown> = definition.assets,
  ) =>
    writeFile(
      draft,
      'export default ' + JSON.stringify({ ...definition, assets, tracks }),
    );
  await write(definition.tracks);
  const approved = render([
    draft,
    '--output',
    baseline,
    '--revision-evidence',
    '--encoder',
    'software',
    '--quality',
    'fast',
    '--keyframe-interval',
    '12',
    '--audio-rate',
    '44100',
    '--no-subtitles',
  ]);
  await writeFile(report, JSON.stringify(approved));
  await write([...definition.tracks, stepCard]);

  const args = [
    draft,
    '--picture-from',
    baseline,
    '--render-report',
    report,
    '--output',
    output,
  ];
  const files = await readdir(directory);
  const preflight = render([...args, '--preflight']);
  assert.deepEqual(await readdir(directory), files);
  assert.equal(preflight.status, 'eligible');
  assert.ok(
    preflight.checks.some(
      ({ check, status }: { check: string; status: string }) =>
        check === 'baseline-packet-grid-and-identity' && status === 'passed',
    ),
  );
  assert.deepEqual(preflight.pendingChecks[0], {
    check: 'encoded-segment-timestamps-codec-and-random-access',
    ranges: [{ ...span(12, 24), action: 'encode' }],
  });

  const bin = path('bin');
  await mkdir(bin);
  const ffprobe = runTool('which', ['ffprobe']).trim();
  // Inject timestamp errors at specific points in the revision pipeline.
  await writeFile(
    join(bin, 'ffprobe'),
    `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
const result = spawnSync(process.env.OPENCUT_TEST_FFPROBE, args, { encoding: 'utf8' });
process.stderr.write(result.stderr);
if (result.status !== 0) process.exit(result.status ?? 1);
const fault = process.env.OPENCUT_TEST_PROBE_FAULT ?? 'segment';
const file = args.at(-1);
const delivery = file.endsWith('/render.mp4');
const metadata = args.includes('-show_format');
const packets = args.includes('-show_packets');
let output = result.stdout;
if (packets && args.includes('compact=p=1:nk=0')) {
  if (fault === 'join' && file.endsWith('/joined.mp4')) {
    output = output.replace('|pts=24|', '|pts=25|');
  } else if (delivery && fault === 'dts') {
    output = output.replace(/\\|dts=(-?\\d+)\\|/g, (_, value) => '|dts=' + (Number(value) - 1) + '|');
  }
} else if (args.includes('json') && metadata) {
  const data = JSON.parse(output);
  if (fault === 'segment' && metadata && file.endsWith('/part-1.mp4')) {
    data.streams.find((stream) => stream.codec_type === 'video').start_time = '0.016667';
  } else if (delivery) {
    const audio = data.streams.find((stream) => stream.codec_type === 'audio');
    const video = data.streams.find((stream) => stream.codec_type === 'video');
    if (fault === 'audio-start') audio.start_time = '0.02';
    if (fault === 'audio-end') audio.duration_ts = 22050;
    if (fault === 'video-end') video.duration_ts = 30;
    if (fault === 'container-duration') data.format.duration = '0.5';
    if (fault === 'frame-rate') video.avg_frame_rate = '30/1';
  }
  output = JSON.stringify(data);
}
process.stdout.write(output);
`,
    { mode: 0o755 },
  );
  const probeEnv = {
    ...process.env,
    PATH: [bin, process.env.PATH].join(delimiter),
    OPENCUT_TEST_FFPROBE: ffprobe,
  };
  const failed = render(args, 1, probeEnv);
  assert.equal(
    failed.event,
    'picture-revision-failed',
    failed.reasons.join('\n'),
  );
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.preflight, preflight);
  assert.deepEqual(failed.timing, {
    stage: 'segment',
    frame: 12,
    segment: { ...span(12, 24), action: 'encode', index: 1 },
    timestamp: {
      field: 'Video stream start time',
      expected: 0,
      actual: 0.016667,
      unit: 'seconds',
    },
  });
  assert.match(
    failed.reasons[0],
    /frames \[12, 24\).*Expected 0 seconds, got 0\.016667 seconds/,
  );
  assert.deepEqual(await readdir(directory), [...files, 'bin'].sort());

  const textFailure = runRender(args, 1, probeEnv);
  assert.ok(textFailure.stderr.includes(failed.reasons[0]));
  assert.equal(
    textFailure.stderr.trimEnd().split('\n').at(-1),
    failed.fallback.replace(/ --json$/, ''),
  );

  const failProbe = (fault: string) =>
    render(args, 1, { ...probeEnv, OPENCUT_TEST_PROBE_FAULT: fault });
  const joined = failProbe('join');
  assert.deepEqual(
    joined.timing,
    {
      stage: 'join',
      frame: 24,
      segment: { ...span(24, 36), action: 'copy', index: 2 },
      timestamp: {
        field: 'Video presentation timestamp (PTS)',
        expected: 24,
        actual: 25,
        unit: 'ticks (1/60 seconds per tick)',
      },
    },
    joined.reasons.join('\n'),
  );

  function runFallback(command: string) {
    const rerender = spawnSync(
      '/bin/sh',
      [
        '-c',
        `opencut() { "$OPENCUT_TEST_NODE" "$OPENCUT_TEST_ENTRY" "$@"; }\n${command}`,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          OPENCUT_TEST_NODE: process.execPath,
          OPENCUT_TEST_ENTRY: entry,
        },
        timeout: 60_000,
      },
    );
    assert.equal(
      rerender.status,
      0,
      rerender.error?.message || rerender.stderr,
    );
    return JSON.parse(rerender.stdout);
  }
  const result = runFallback(failed.fallback);
  assert.equal(result.path, output);
  assert.equal(result.frameCount, 36);
  assert.equal(result.quality, 'fast');
  assert.equal(result.encoder.settings.keyframeInterval, 12);
  assert.equal(result.metadata.audio.sampleRate, 44100);
  const fallbackReport = path('revised.render.json');
  await writeFile(fallbackReport, JSON.stringify(result));
  const next = render([
    draft,
    '--picture-from',
    output,
    '--render-report',
    fallbackReport,
    '--output',
    path('next.mp4'),
    '--preflight',
  ]);
  assert.equal(next.status, 'eligible');
  assert.equal(next.framesToEncode, 0);

  const blocked = render([...args, '--preflight'], 1);
  assert.equal(blocked.status, 'blocked');
  assert.deepEqual(blocked.pendingChecks, []);
  assert.match(blocked.reasons[0], /Refusing to overwrite existing output/);
  assert.match(blocked.fallback, /revised-full-[\da-f-]+\.mp4/);

  await rm(output);
  await rm(output + '.render.json');
  const missingTarget = 'missing.mp4';
  await symlink(missingTarget, output);
  const blockedSymlink = render([...args, '--preflight'], 1);
  assert.match(
    blockedSymlink.reasons[0],
    /Refusing to overwrite existing output/,
  );
  const recovered = runFallback(blockedSymlink.fallback);
  assert.notEqual(recovered.path, output);
  assert.match(recovered.path, /revised-full-[\da-f-]+\.mp4$/);
  assert.equal(await readlink(output), missingTarget);
  await assert.rejects(readFile(path(missingTarget)), { code: 'ENOENT' });
  await rm(output);

  runTool('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=f=440:r=44100:d=0.6',
    path('mix.wav'),
  ]);
  await write(
    [
      ...definition.tracks,
      { type: 'audio', clips: [{ asset: 'mix', at: 0, sourceOut: 36 }] },
    ],
    { ...definition.assets, mix: { kind: 'audio', path: 'mix.wav' } },
  );
  const firstPacket = JSON.parse(
    runTool('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-read_intervals',
      '%+#1',
      '-show_packets',
      '-show_entries',
      'packet=dts',
      '-of',
      'json',
      baseline,
    ]),
  ).packets[0] as { dts: number };
  assert.ok(Number.isSafeInteger(firstPacket.dts));
  for (const [fault, frame, field, expected, actual, unit] of [
    ['audio-start', 0, 'Audio stream start time', 0, 0.02, 'seconds'],
    ['audio-end', 35, 'Audio stream end time', 0.6, 0.5, 'seconds'],
    ['video-end', 35, 'Video stream end time', 0.6, 0.5, 'seconds'],
    ['container-duration', 35, 'Container duration', 0.6, 0.5, 'seconds'],
    ['frame-rate', 0, 'Video frame rate', '60/1', '30/1', 'fps'],
    [
      'dts',
      0,
      'Video decode timestamp (DTS)',
      firstPacket.dts,
      firstPacket.dts - 1,
      'ticks (1/60 seconds per tick)',
    ],
  ] as const) {
    const failure = failProbe(fault);
    assert.equal(failure.event, 'picture-revision-failed');
    assert.equal(failure.preflight.audio, 'render');
    assert.equal(failure.preflight.framesToEncode, 0);
    assert.deepEqual(
      failure.timing,
      {
        stage: 'delivery',
        frame,
        segment: { ...span(0, 36), action: 'copy', index: 0 },
        timestamp: { field, expected, actual, unit },
      },
      failure.reasons.join('\n'),
    );
  }
  await assert.rejects(readFile(output), { code: 'ENOENT' });
});

test(
  'locate, compare, replace and splice the take at 9.2 seconds',
  { timeout: 900_000 },
  async () => {
    await mkdir(fixtureDirectory, { recursive: true });
    const directory = await mkdtemp(join(fixtureDirectory, 'hat-revision-'));
    const path = (file: string) => join(directory, file);
    const cache = path('recipes');
    function opencut(args: string[], status = 0, readOnly = false) {
      const nodeArgs = [entry, ...args, '--json'];
      const result =
        readOnly && process.platform === 'darwin'
          ? spawnSync(
              '/usr/bin/sandbox-exec',
              [
                '-p',
                '(version 1)(allow default)(deny file-write*)',
                process.execPath,
                ...nodeArgs,
              ],
              { encoding: 'utf8', timeout: 600_000 },
            )
          : spawnSync(process.execPath, nodeArgs, {
              encoding: 'utf8',
              timeout: 600_000,
            });
      assert.equal(
        result.status,
        status,
        result.error?.message || result.stderr || result.stdout,
      );
      return JSON.parse(
        result.stdout || result.stderr.trim().split('\n').at(-1)!,
      );
    }
    function ffmpeg(...args: string[]) {
      runTool('ffmpeg', ['-v', 'error', '-nostdin', '-n', ...args]);
    }
    const draft = (name: string, definition: unknown) =>
      writeFile(
        path(name),
        'export default ' + JSON.stringify(definition) + ';\n',
      );
    try {
      const { videoToolbox } = opencut(['system', 'inspect']);
      if (process.platform === 'darwin')
        assert.equal(videoToolbox.status, 'probed', videoToolbox.reason);
      const frameRateRecipe =
        videoToolbox.frameProcessors?.['low-latency-interpolation']?.status ===
        'reported-supported'
          ? { type: 'interpolateFrames', numerator: 60, quality: 'fast' }
          : { type: 'frameRate', numerator: 60 };
      const dimensions = large ? '540x960' : '108x192';
      for (const [name, source] of [
        ['plate', `testsrc2=s=${dimensions}:r=60:d=30`],
        ['soft', `smptebars=s=${dimensions}:r=30:d=4,gblur=sigma=4`],
        ['sharp', `smptebars=s=${dimensions}:r=60:d=4`],
      ])
        ffmpeg(
          '-f',
          'lavfi',
          '-i',
          source!,
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-threads',
          '2',
          path(name + '.mp4'),
        );
      ffmpeg('-f', 'lavfi', '-i', 'sine=f=375:r=48000:d=30', path('music.wav'));
      ffmpeg(
        '-i',
        path('sharp.mp4'),
        '-f',
        'lavfi',
        '-i',
        'sine=f=120:r=48000:d=4',
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        path('sharp-audio.mp4'),
      );

      await writeFile(
        path('Spark.tsx'),
        'export default () => <svg width="108" height="192"><circle cx="30" cy="30" r="10" fill="red" /></svg>;\n',
      );
      const definition = {
        canvas: { width, height, frameRate: 60, durationFrames: 1730 },
        assets: {
          plate: { kind: 'video', path: 'plate.mp4' },
          soft: {
            kind: 'video',
            path: 'soft.mp4',
            recipe: [frameRateRecipe],
          },
          sharp: { kind: 'video', path: 'sharp-audio.mp4' },
          music: { kind: 'audio', path: 'music.wav' },
          sparkle: {
            kind: 'graphic',
            renderer: 'react',
            path: 'Spark.tsx',
            durationFrames: 24,
            width: 108,
            height: 192,
          },
        },
        tracks: [
          {
            id: 'shots',
            type: 'video',
            clips: [
              { id: 'opening', asset: 'plate', at: 0, sourceOut: 552 },
              {
                id: 'hat',
                asset: 'soft',
                at: 552,
                sourceIn: 75,
                sourceOut: 155,
                visual: {
                  fit: 'cover',
                  crop: { left: 0.02, right: 0.02, top: 0, bottom: 0 },
                },
              },
              {
                id: 'closing',
                asset: 'plate',
                at: 632,
                sourceIn: 632,
                sourceOut: 1730,
              },
            ],
          },
          {
            id: 'overlay',
            type: 'video',
            clips: [{ id: 'spark', asset: 'sparkle', at: 90, sourceOut: 24 }],
          },
          {
            id: 'soundtrack',
            type: 'audio',
            audioRole: 'music',
            clips: [{ id: 'bed', asset: 'music', at: 12, sourceOut: 1718 }],
          },
        ],
        subtitles: {
          style: { fontSize: 14 },
          cues: [
            {
              id: 'note',
              start: { numerator: 6, denominator: 1 },
              end: { numerator: 7, denominator: 1 },
              text: 'Original caption',
            },
            {
              id: 'other-caption',
              start: { numerator: 2, denominator: 1 },
              end: { numerator: 3, denominator: 1 },
              text: 'Unedited caption',
            },
          ],
        },
      };
      const baseline = path('baseline.video.ts');
      const revised = path('revised.video.ts');
      const mp4 = path('baseline.mp4');
      const report = path('baseline.render.json');
      await draft('baseline.video.ts', definition);
      const inspect = [
        'timeline',
        'inspect',
        baseline,
        '--timestamp',
        '9.2',
        '--recipe-cache',
        cache,
      ];
      const metadata = opencut([...inspect, '--metadata-only'], 0, true);
      assert.equal(metadata.frame, 552);
      assert.equal(metadata.mode, 'metadata-only');
      assert.equal(metadata.visualClips[0].assetId, 'soft');
      assert.deepEqual(metadata.visualClips[0].sourceTime, {
        numerator: 5,
        denominator: 4,
      });
      assert.deepEqual(
        await readdir(directory),
        [
          'Spark.tsx',
          'baseline.video.ts',
          'music.wav',
          'plate.mp4',
          'sharp-audio.mp4',
          'sharp.mp4',
          'soft.mp4',
        ].sort(),
      );
      if (process.platform === 'darwin') {
        const denied = opencut(inspect, 1, true);
        assert.match(denied.error.message, /--metadata-only/);
        assert.ok(denied.error.message.includes(cache), denied.error.message);
        assert.match(denied.error.message, /soft/);
      }
      const exact = opencut(inspect);
      assert.equal(exact.mode, 'resolved');
      assert.equal(exact.visualClips[0].source.originalPath, path('soft.mp4'));
      assert.equal(
        exact.visualClips[0].source.steps[0].parameters.type,
        frameRateRecipe.type,
      );

      const renderArgs = [
        '--recipe-cache',
        cache,
        '--codec',
        'hevc',
        '--quality',
        'fast',
        '--keyframe-interval',
        '12',
        '--revision-evidence',
      ];
      const started = performance.now();
      const original = opencut([
        'render',
        baseline,
        '--output',
        mp4,
        ...renderArgs,
      ]);
      const baselineSeconds = (performance.now() - started) / 1000;
      assert.equal(original.frameCount, 1730);
      await writeFile(report, JSON.stringify(original));
      const review = opencut([
        'review',
        mp4,
        '--source-comparison',
        '--definition',
        baseline,
        '--timestamp',
        '9.2',
        '--source-clip',
        'hat',
        '--render-report',
        report,
        '--recipe-cache',
        cache,
        '--output',
        path('source-review'),
      ]);
      assert.equal(review.mapping.status, 'verified');
      assert.equal(review.sources.original.video.frameRate, 30);
      assert.equal(review.sources.processed.video.frameRate, 60);
      assert.equal(review.assetId, 'soft');
      assert.match(
        await readFile(path('source-review/index.html'), 'utf8'),
        /Delivered picture/,
      );

      if (!large) {
        const mapping = path('source-mapping.json');
        await writeFile(
          mapping,
          JSON.stringify({
            clipId: 'hat',
            projectStartFrame: 552,
            deliveryStartFrame: 552,
          }),
        );
        const args = [
          'review',
          mp4,
          '--source-comparison',
          '--definition',
          baseline,
          '--timestamp',
          '9.2',
          '--recipe-cache',
          cache,
          '--output',
          path('manual-review'),
        ];
        assert.match(opencut(args, 1).error.message, /--source-mapping/);
        assert.equal(
          opencut([...args, '--source-mapping', mapping]).mapping.status,
          'unverified',
        );
      }

      const patch = async (
        asset: string,
        sourceIn: number,
        output?: string,
        status = 0,
        audio?: 'mute',
      ) => {
        const file = path('take-patch.json');
        await writeFile(
          file,
          JSON.stringify({
            operations: [
              {
                operation: 'replace-source',
                id: 'hat',
                asset,
                sourceIn,
                ...(audio && { audio }),
              },
            ],
          }),
        );
        return opencut(
          [
            'timeline',
            'patch',
            baseline,
            '--edit',
            file,
            ...(output ? ['--output', output] : ['--dry-run']),
          ],
          status,
        );
      };
      assert.match(
        (await patch('missing', 75, undefined, 1)).error.message,
        /declared timed video asset/,
      );
      assert.match(
        (await patch('sharp', 230, undefined, 1, 'mute')).error.message,
        /duration/,
      );
      assert.match(
        (await patch('sharp', 90, undefined, 1)).error.message,
        /embedded audio/,
      );
      const edit = await patch('sharp', 90, revised, 0, 'mute');
      assert.deepEqual(edit.operations[0].after, span(552, 632));
      assert.equal(edit.operations[0].replacement.embeddedAudio, 'mute');
      assert.equal(edit.duration.deltaFrames, 0);
      const revise = (file: string, output: string, renderReport = report) => [
        'render',
        file,
        '--picture-from',
        mp4,
        '--render-report',
        renderReport,
        '--output',
        output,
        '--recipe-cache',
        cache,
      ];
      const delivery = path('revised.mp4');
      const preflight = opencut(
        [...revise(revised, delivery), '--preflight'],
        0,
        true,
      );
      assert.equal(preflight.status, 'eligible');
      assert.deepEqual(preflight.changedRanges, [span(552, 632)]);
      assert.deepEqual(preflight.encodeRanges, [
        { ...span(552, 636), action: 'encode' },
      ]);
      if (!large) {
        const chained = path('replace-then-trim.json');
        await writeFile(
          chained,
          JSON.stringify({
            operations: [
              {
                operation: 'replace-source',
                id: 'hat',
                asset: 'plate',
                sourceIn: 220,
              },
              {
                operation: 'trim',
                id: 'hat',
                sourceOut: 320,
                placement: 'ripple',
              },
            ],
          }),
        );
        const dryRun = opencut([
          'timeline',
          'patch',
          baseline,
          '--edit',
          chained,
          '--dry-run',
        ]);
        assert.deepEqual(dryRun.operations[1].source.after, span(220, 320));
        assert.equal(dryRun.operations[1].source.availableThroughFrame, 1800);
        assert.equal(dryRun.duration.deltaFrames, 20);
      }
      const shotStarted = performance.now();
      const result = opencut(revise(revised, delivery));
      const shotSeconds = (performance.now() - shotStarted) / 1000;
      assert.equal(result.frameCount, 1730);
      assert.equal(result.verification.audioIdentity.passed, true);
      assert.deepEqual(result.verification.joins, [552, 636]);
      assert.deepEqual(
        result.verification.joinSamples.map(
          ({ frame }: { frame: number }) => frame,
        ),
        [551, 552, 635, 636],
      );
      assert.equal(result.verification.completeDecode, true);
      const revisionReport = path('revised.render.json');
      await writeFile(revisionReport, JSON.stringify(result));
      const inventory = opencut([
        'inspect',
        'dependencies',
        revised,
        '--recipe-cache',
        cache,
        '--render-report',
        revisionReport,
      ]);
      assert.ok(
        inventory.files.some(
          (file: { resolvedPath: string; roles: string[] }) =>
            file.resolvedPath === result.path && file.roles.includes('export'),
        ),
      );
      const crop = opencut([
        'preview',
        'contact-sheet',
        delivery,
        '--frames',
        '551,552,592,631,635,636',
        '--output',
        path('joins.png'),
      ]);
      assert.equal(crop.samples.length, 6);
      if (!large) {
        const deliveryReport = path('revised.render.json');
        await writeFile(deliveryReport, JSON.stringify(result));
        const sheet = opencut([
          'preview',
          'contact-sheet',
          delivery,
          '--render-report',
          deliveryReport,
          '--around',
          'cuts,captions,picture',
          '--from',
          '350',
          '--to',
          '645',
          '--output',
          path('report-sheet.png'),
        ]);
        const samples = new Map<number, string[]>(
          sheet.samples.map(
            ({
              frame,
              requests,
            }: {
              frame: number;
              requests: { reason: string }[];
            }) => [frame, requests.map(({ reason }) => reason)],
          ),
        );
        assert.ok(samples.get(360)?.includes('caption-start'));
        assert.ok(samples.get(552)?.includes('cut'));
        assert.ok(samples.get(636)?.includes('picture-boundary'));
      }

      function decoded(file: string, frames: number[]) {
        return runTool('ffmpeg', [
          '-v',
          'error',
          '-i',
          file,
          '-an',
          '-vf',
          'select=' +
            frames.map((frame) => `eq(n\\,${frame})`).join('+') +
            ',scale=108:192',
          '-fps_mode',
          'passthrough',
          '-f',
          'framemd5',
          '-',
        ])
          .split('\n')
          .filter((line) => line && !line.startsWith('#'))
          .map((line) => line.split(',').at(-1)!.trim());
      }
      const changedSamples = [552, 592, 631];
      const previous = decoded(mp4, changedSamples);
      const next = decoded(delivery, changedSamples);
      assert.equal(next.length, 3);
      assert.ok(next.every((hash, i) => hash !== previous[i]));
      assert.deepEqual(decoded(delivery, [551, 636]), decoded(mp4, [551, 636]));

      const caption = path('caption.video.ts');
      const captionEdit = path('caption-patch.json');
      await writeFile(
        captionEdit,
        JSON.stringify({
          operations: [
            { operation: 'caption', id: 'note', text: 'Corrected caption' },
          ],
        }),
      );
      opencut([
        'timeline',
        'patch',
        baseline,
        '--edit',
        captionEdit,
        '--output',
        caption,
      ]);
      const captionStarted = performance.now();
      const captionResult = opencut(revise(caption, path('caption.mp4')));
      const captionSeconds = (performance.now() - captionStarted) / 1000;
      assert.deepEqual(captionResult.preflight.changedRanges, [span(360, 420)]);
      assert.equal(captionResult.verification.audioIdentity.passed, true);
      if (!large) {
        const stale = structuredClone(original);
        const layer = stale.revisionEvidence.timeline.picture.find(
          ({ id }: { id: string }) => id === 'other-caption',
        );
        assert.match(layer.rasterKey, /^[0-9a-f]{64}$/);
        // Simulate a different font fallback for an otherwise unchanged cue.
        layer.rasterKey = (layer.rasterKey[0] === '0' ? '1' : '0').repeat(64);
        const staleReport = path('different-font.render.json');
        await writeFile(staleReport, JSON.stringify(stale));
        const fontPreflight = opencut([
          ...revise(caption, path('font.mp4'), staleReport),
          '--preflight',
        ]);
        assert.deepEqual(fontPreflight.changedRanges, [
          span(120, 180),
          span(360, 420),
        ]);
        assert.ok(
          fontPreflight.encodeRanges.some(
            ({
              startFrame,
              endFrame,
            }: {
              startFrame: number;
              endFrame: number;
            }) => startFrame <= 120 && endFrame >= 180,
          ),
        );

        const mixDefinition = structuredClone(definition);
        const audio = mixDefinition.tracks.find(
          ({ id }) => id === 'soundtrack',
        )!;
        Object.assign(audio.clips[0]!, { volume: 0.5 });
        await draft('audio.video.ts', mixDefinition);
        const changedMix = opencut(
          revise(path('audio.video.ts'), path('audio.mp4')),
        );
        assert.equal(changedMix.preflight.audio, 'render');
        assert.equal(changedMix.preflight.framesToEncode, 0);
        assert.ok(
          changedMix.preflight.pendingChecks.every(
            ({ check }: { check: string }) =>
              !check.startsWith('encoded-segment'),
          ),
        );
        assert.equal(changedMix.verification.completeDecode, true);
      }
      const blockedReport = path('incompatible.render.json');
      await writeFile(
        blockedReport,
        JSON.stringify({
          ...original,
          revisionEvidence: {
            ...original.revisionEvidence,
            settings: {
              ...original.revisionEvidence.settings,
              encoder: 'software',
              keyframeInterval: 240,
            },
          },
        }),
      );
      const rejectedAt = performance.now();
      const blocked = opencut(
        [...revise(revised, path('unsafe.mp4'), blockedReport), '--preflight'],
        1,
      );
      const blockedSeconds = (performance.now() - rejectedAt) / 1000;
      assert.equal(blocked.status, 'blocked');
      assert.match(blocked.reasons.join(' '), /settings|encoder/);
      console.log(
        JSON.stringify({
          dimensions: [width, height],
          baselineSeconds,
          revisions: [result, captionResult].map(
            ({ seconds, preflight }, i) => ({
              seconds: [shotSeconds, captionSeconds][i],
              renderSeconds: seconds,
              encoded: preflight.framesToEncode,
              reusedBytes: preflight.reusedBytes,
            }),
          ),
          blocked: { seconds: blockedSeconds, encoded: 0, reusedBytes: 0 },
        }),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
