import { writeJson, writeVideo } from './write-fixture.js';
import { lavfi } from './media-args.js';
import { observeChild } from './lifecycle.js';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { writeFile, readFile, copyFile } from 'node:fs/promises';
import { test } from 'node:test';
import { join } from 'node:path';
import { testDirectory } from '../fixture-paths.js';
import { cliEntry, invokeCli } from './cli-entry.js';

test('audit actual deliveries, reference timing, revision evidence and progress', async (t) => {
  const dir = await testDirectory(t, 'audit-');
  const path = (s: string) => join(dir, s);
  function run(args: string[], status = 0) {
    const r = invokeCli([...args, '--json'], { cwd: dir, timeout: 60000 });
    assert.equal(r.status, status, r.stderr + r.stdout);
    return r;
  }
  function ff(...args: string[]) {
    const r = spawnSync('ffmpeg', ['-v', 'error', ...args], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
  }
  const generated = (src: string, file: string) => ff(...lavfi(src), file);
  generated('testsrc2=size=320x180:rate=60:duration=3', 'shot.mp4');
  generated('anoisesrc=r=44100:d=3:a=0.4:seed=123:color=pink', 'fx.wav');
  generated('anoisesrc=r=48000:d=3:a=0.75:seed=12:color=pink', 'voice.wav');
  const definition = (at: number) => ({
    canvas: { width: 320, height: 180, frameRate: 60, durationFrames: 180 },
    assets: {
      shot: { kind: 'video', path: 'shot.mp4' },
      voice: { kind: 'audio', path: 'voice.wav' },
      fx: { kind: 'audio', path: 'fx.wav' },
    },
    tracks: [
      {
        type: 'video',
        clips: [{ id: 'opening', asset: 'shot', at: 0, sourceOut: 180 }],
      },
      {
        type: 'audio',
        clips: [{ id: 'speech', asset: 'voice', at: 0, sourceOut: 180 }],
      },
      {
        type: 'audio',
        clips: [{ id: 'impact', asset: 'fx', at, sourceIn: 10, sourceOut: 40 }],
      },
    ],
  });
  async function render(name: string, project: object, ...args: string[]) {
    const file = name + '.sequence.ts';
    await writeVideo(path(file), project);
    const r = run([
      'render',
      file,
      '-o',
      name + '.mp4',
      '--encoder',
      'software',
      '--picture-cache',
      'cache',
      '--picture-workers',
      '2',
      ...args,
    ]);
    assert.equal(JSON.parse(r.stdout).width, 320);
    const events = r.stderr
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s))
      .filter((e) => e.event === 'progress');
    for (const stage of ['composition', 'encoding', 'verification', 'ready'])
      assert.ok(events.some((e) => e.stage === stage));
    let prior = 0;
    for (const e of events) {
      const p = e.overall.percent;
      if (p === null) {
        assert.ok(e.overall.reason);
        continue;
      }
      assert.ok(prior <= p && p <= 100);
      prior = p;
      assert.equal(p === 100, e.stage === 'ready');
    }
    return events.at(-1).overall;
  }
  const audit = (file: string, status = 0, ...args: string[]) =>
    JSON.parse(run(['review', 'audit', file, ...args], status).stdout);
  const cue = (a: ReturnType<typeof JSON.parse>) =>
    a.findings.find((f: { clipId: string }) => f.clipId === 'impact');
  const edit = ['--definition', 'mix.sequence.ts'];
  assert.equal((await render('mix', definition(45))).reusedRanges, 0);
  const clean = audit('mix.mp4', 0, ...edit, '--strict');
  assert.equal(clean.status, 'pass');
  assert.equal(clean.evidence.definition, 'verified');
  assert.equal(clean.coverage.verifiedCues, 2);
  assert.equal(cue(clean).initialMatch.confidence, 'low');
  assert.equal(cue(clean).secondaryMatch.confidence, 'high');
  assert.equal(cue(clean).offsetSamples, 0);
  for (const [name, at] of [
    ['late', 48],
    ['early', 42],
  ] as const) {
    assert.equal((await render(name, definition(at))).reusedRanges, 1);
    const shifted = audit(name + '.mp4', 1, ...edit);
    assert.equal(shifted.evidence.definition, 'mismatched');
    assert.equal(cue(shifted).secondaryMatch.confidence, 'high');
    assert.equal(cue(shifted).offsetMilliseconds, ((at - 45) * 1000) / 60);
    assert.equal(cue(shifted).reason, name);
  }
  generated('sine=f=1000:r=48000:d=1', 'periodic.wav');
  for (const [source, expected] of [
    ['periodic.wav', 'inconclusive'],
    ['voice.wav', 'fail'],
  ] as const) {
    const project = definition(45);
    project.canvas.durationFrames = 60;
    project.assets.voice.path = source;
    project.tracks = project.tracks.slice(1, 2);
    project.tracks[0]!.clips[0]!.sourceOut = 60;
    await writeVideo(path(source + '.sequence.ts'), project);
    ff(
      '-i',
      'shot.mp4',
      '-i',
      source,
      '-af',
      'adelay=50:all=1,atrim=duration=1',
      '-t',
      '1',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      source + '.mp4',
    );
    const report = audit(
      source + '.mp4',
      expected === 'fail' ? 1 : 0,
      '--definition',
      source + '.sequence.ts',
    );
    const speech = report.findings.find(
      (f: { clipId: string }) => f.clipId === 'speech',
    );
    assert.equal(speech.status, expected);
    assert.equal(speech.offsetSamples, expected === 'fail' ? 2400 : null);
  }
  const excerpt = definition(45);
  Object.assign(excerpt.tracks[1]!, { id: 'alternative', audioRole: 'music' });
  Object.assign(excerpt.tracks[2]!, { id: 'chosen', audioRole: 'music' });
  Object.assign(excerpt, {
    musicComparison: {
      selected: 'chosen',
      candidates: [{ trackId: 'chosen' }, { trackId: 'alternative' }],
    },
  });
  await writeVideo(path('excerpt.sequence.ts'), excerpt);
  ff('-i', 'shot.mp4', '-t', '1', '-an', '-c:v', 'copy', 'silent.mp4');
  await writeJson(path('intent.json'), {
    layout: {},
    audioReview: {
      expectedSpeech: [{ id: 'line', startFrame: 0, endFrame: 30 }],
    },
  });
  const flattened = audit('silent.mp4', 0, '--audit-options', 'intent.json');
  for (const check of ['layout', 'expected-speech']) {
    const finding = flattened.findings.find(
      (f: { check: string }) => f.check === check,
    );
    assert.equal(finding.classification, 'unavailable');
    assert.equal(finding.status, 'inconclusive');
  }
  run(
    flattened.findings.find((f: { check: string }) => f.check === 'layout')
      .previewArgs,
  );
  for (const [projectStartFrame, exit] of [
    [75, 0],
    [60, 1],
  ] as const) {
    await writeJson(path('mapping.json'), {
      clipId: 'opening',
      projectStartFrame,
      deliveryStartFrame: 0,
    });
    const report = audit(
      'silent.mp4',
      exit,
      '--definition',
      'excerpt.sequence.ts',
      '--source-mapping',
      'mapping.json',
    );
    assert.equal(report.evidence.definition, 'unverified');
    assert.equal(report.coverage.audioCues, exit);
    assert.equal(
      report.findings.find((f: { check: string }) => f.check === 'audio-stream')
        .status,
      exit ? 'fail' : 'warning',
    );
  }
  const bus = definition(45);
  Object.assign(bus.tracks[2]!, {
    audioBus: { id: 'pair', effects: [{ type: 'limiter', ceiling: -12 }] },
  });
  await render('bus', bus);
  const unsupported = cue(
    audit('bus.mp4', 0, '--definition', 'bus.sequence.ts'),
  );
  assert.equal(unsupported.status, 'skipped');
  assert.equal(unsupported.reason, 'shared-processing');
  const cut = definition(45);
  cut.tracks[0]!.clips = [
    { id: 'opening', asset: 'shot', at: 0, sourceOut: 90 },
    { id: 'outro', asset: 'shot', at: 90, sourceOut: 90 },
  ];
  Object.assign(cut, { markers: [{ id: 'land', name: 'Landing', frame: 45 }] });
  await render('cut', cut);
  await writeJson(path('marker.json'), {
    visualEvents: [{ clipId: 'impact', markerId: 'land', name: 'hit' }],
  });
  const editorial = audit(
    'cut.mp4',
    0,
    '--definition',
    'cut.sequence.ts',
    '--audit-options',
    'marker.json',
  );
  assert.ok(
    editorial.findings.some(
      (f: { reason: string }) => f.reason === 'editorial-boundary',
    ),
  );
  assert.ok(
    editorial.findings.some(
      (f: { observedInImage: boolean; status: string }) =>
        f.observedInImage === false && f.status === 'pass',
    ),
  );
  ff(
    '-i',
    'mix.mp4',
    '-vf',
    'trim=end_frame=132,tpad=stop_mode=clone:stop=48',
    '-c:a',
    'copy',
    'hold.mp4',
  );
  const hold = audit('hold.mp4', 0, ...edit);
  assert.ok(
    hold.findings.some(
      (f: { reason: string }) => f.reason === 'possible-freeze',
    ),
  );
  const short = definition(45);
  short.canvas.durationFrames = 90;
  for (const track of short.tracks)
    for (const c of track.clips) c.sourceOut = Math.min(c.sourceOut, 90);
  await render('segment', short);
  assert.equal(
    audit(
      'mix.mp4',
      1,
      '--strict',
      '--render-report',
      'segment.mp4.render.json',
    ).evidence.renderReport,
    'mismatched',
  );
  const repeated = definition(45);
  repeated.tracks[2]!.clips = [
    { id: 'impact', asset: 'fx', at: 45, sourceIn: 10, sourceOut: 13 },
    { id: 'echo', asset: 'fx', at: 50, sourceIn: 10, sourceOut: 13 },
  ];
  await render('repeat', repeated);
  assert.equal(
    cue(audit('repeat.mp4', 0, '--definition', 'repeat.sequence.ts')).reason,
    'repeated-reference',
  );
  const music = definition(45);
  Object.assign(music.tracks[1]!, { audioRole: 'music' });
  Object.assign(music.tracks[2]!.clips[0]!, { sourceOut: 15 });
  await render('music', music);
  const transient = audit('music.mp4', 0, '--definition', 'music.sequence.ts');
  assert.equal(cue(transient).status, 'pass');
  assert.equal(transient.coverage.musicCues, 1);
  const quiet = definition(45);
  Object.assign(quiet.tracks[2]!.clips[0]!, { volume: 0.001 });
  await render('quiet', quiet);
  assert.equal(
    cue(audit('quiet.mp4', 0, '--definition', 'quiet.sequence.ts')).status,
    'inconclusive',
  );
  const retry = path('retry.sequence.ts');
  await writeFile(
    retry,
    `import {utimesSync,existsSync,writeFileSync} from 'node:fs';
  if(!existsSync("attempted")){writeFileSync("attempted","");utimesSync(new URL(import.meta.url),1,1)}
  export default ${JSON.stringify(definition(45))}`,
  );
  const retried = run([
    'render',
    'retry.sequence.ts',
    '-o',
    'retry.mp4',
    '--retry-source-change',
  ]);
  assert.match(retried.stderr, /"source-change-retry"/);
  assert.match(retried.stderr, /"stage":"ready".*"attempt":2/);
  const failure = run(['render', 'retry.sequence.ts', '-o', 'retry.mp4'], 1);
  assert.doesNotMatch(failure.stderr, /"stage":"ready"/);
  const missing = definition(45);
  missing.tracks.pop();
  await render('missing', missing);
  assert.equal(cue(audit('missing.mp4', 0, ...edit)).status, 'inconclusive');
  const fractional = {
    ...definition(45),
    canvas: {
      width: 320,
      height: 180,
      durationFrames: 175,
      frameRate: { numerator: 60000, denominator: 1001 },
    },
  };
  fractional.tracks.shift();
  fractional.tracks.shift();
  Object.assign(fractional.tracks[0]!.clips[0]!, {
    speed: { numerator: 2, denominator: 1 },
  });
  await render('speed', fractional);
  assert.equal(
    cue(audit('speed.mp4', 0, '--definition', 'speed.sequence.ts'))
      .offsetSamples,
    0,
  );
  await copyFile(path('mix.mp4'), path('external.mp4'));
  assert.equal(audit('external.mp4').evidence.renderReport, 'unavailable');
  const stale = audit(
    'external.mp4',
    1,
    '--strict',
    '--render-report',
    'late.mp4.render.json',
  );
  assert.equal(stale.evidence.renderReport, 'mismatched');
  await writeJson(path('options.json'), {
    visualEvents: [{ clipId: 'impact', frame: 48, name: 'hit' }],
    intentional: [{ startFrame: 110, endFrame: 116, reason: 'outro' }],
  });
  ff(
    '-i',
    'external.mp4',
    '-vf',
    "drawbox=color=black:t=fill:enable='between(n,90,95)',drawbox=color=white:t=fill:enable='between(n,110,115)'",
    '-c:a',
    'copy',
    'damaged.mp4',
  );
  const damaged = audit(
    'damaged.mp4',
    1,
    ...edit,
    '--audit-options',
    'options.json',
    '--strict',
    '--boundaries',
    '30,90',
    '--output',
    'review',
  );
  assert.ok(
    damaged.findings.some((f: { reason: string }) => f.reason === 'near-black'),
  );
  assert.ok(
    damaged.findings.some(
      (f: { reason: string }) => f.reason === 'declared-intentional',
    ),
  );
  assert.ok(
    damaged.findings.some(
      (f: { reason: string }) => f.reason === 'uniform-at-seam',
    ),
  );
  assert.ok(
    damaged.findings.some(
      (f: { reason: string }) => f.reason === 'schedule-comparison',
    ),
  );
  assert.equal(damaged.coverage.segmentBoundaries, 2);
  assert.ok(
    JSON.parse(await readFile(path('review/marks.json'), 'utf8')).length,
  );
  ff(
    '-i',
    'shot.mp4',
    '-vf',
    "select='not(between(n,40,50))'",
    '-fps_mode',
    'vfr',
    'vfr.mp4',
  );
  assert.ok(
    audit('vfr.mp4').findings.some(
      (f: { reason: string }) => f.reason === 'possible-gap',
    ),
  );
  await writeFile(path('broken.mp4'), 'not a movie');
  assert.equal(run(['review', 'audit', 'broken.mp4'], 1).stdout, '');
  assert.equal(
    run(['review', 'audit', 'external.mp4', '--boundaries', '0'], 2).stdout,
    '',
  );
  await writeFile(
    path('missing.sequence.ts'),
    'export default ' +
      JSON.stringify(definition(45)).replace('fx.wav', 'gone.wav'),
  );
  const unavailable = audit(
    'external.mp4',
    0,
    '--definition',
    'missing.sequence.ts',
  );
  assert.equal(unavailable.evidence.definition, 'unavailable');
  assert.equal(unavailable.summary.inconclusive, 1);
  const child = spawn(
    process.execPath,
    [cliEntry, 'review', 'audit', 'mix.mp4', '--json'],
    { cwd: dir },
  );
  let stdout = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  const observer = observeChild(child);
  const [code] = await observer.interrupt('"event":"audit-progress"', 'SIGINT');
  assert.equal(code, 130, observer.stderr);
  assert.equal(stdout, '');
});

for (const [layout, levels, violation] of [
  ['stereo', [0.79, 0.79], false],
  ['stereo', [1.2, 0], true],
  ['mono', [0.5], false],
  ['5.1', [0.1, 0.2, 0.3, 0, 0.6, 0.1], false],
] as const) {
  test(`delivery meters preserve ${layout} channels (violation=${violation})`, async (t) => {
    const cwd = await testDirectory(t, 'meters-');
    const options = { cwd, encoding: 'utf8', timeout: 60000 } as const;
    const file = 'delivery.mp4';
    const tones = levels.map((level) => `${level}*sin(2*PI*1000*t)`).join('|');
    const generated = spawnSync(
      'ffmpeg',
      [
        '-v',
        'error',
        ...lavfi('testsrc2=s=160x90:d=2'),
        ...lavfi(`aevalsrc=${tones}:c=${layout}:s=48000:d=2`),
        '-c:v',
        'libx264',
        '-c:a',
        'aac',
        '-b:a',
        '320k',
        file,
      ],
      options,
    );
    assert.equal(generated.status, 0, generated.stderr);
    const reference = spawnSync(
      'ffmpeg',
      [
        '-nostats',
        '-i',
        file,
        '-map',
        '0:a:0',
        '-af',
        'ebur128=peak=sample:framelog=verbose',
        '-f',
        'null',
        '-',
      ],
      options,
    );
    assert.equal(reference.status, 0, reference.stderr);
    const peak = Number(/Peak:\s+(\S+) dBFS/.exec(reference.stderr)?.[1]);
    const loudness = Number(/I:\s+(\S+) LUFS/.exec(reference.stderr)?.[1]);
    const result = invokeCli(['review', 'audit', file, '--json'], options);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const { findings } = JSON.parse(result.stdout);
    const audio = findings.find(
      (f: { check: string }) => f.check === 'audio-stream',
    );
    const warning = findings.some(
      (f: { check: string; status: string }) =>
        f.check === 'sample-peak' && f.status === 'warning',
    );
    const detail = JSON.stringify({
      peak,
      loudness,
      actual: audio.samplePeakDbfs,
      lufs: audio.integratedLufs,
      warning,
    });
    t.diagnostic(detail);
    assert.equal(peak > 0, violation, detail);
    assert.ok(Math.abs(audio.samplePeakDbfs - peak) <= 0.11, detail);
    assert.ok(Math.abs(audio.integratedLufs - loudness) <= 0.11, detail);
    assert.equal(warning, violation, detail);
  });
}

test('warns on verified duplicate placements and caption starts relative to matched audio', async (t) => {
  const dir = await testDirectory(t, 'audit-links-');
  for (const [name, seed] of [
    ['voice', 13],
    ['fx', 21],
  ] as const) {
    const generated = spawnSync('ffmpeg', [
      '-v',
      'error',
      ...lavfi('anoisesrc=r=48000:d=3:a=0.15:seed=' + seed),
      join(dir, name + '.wav'),
    ]);
    assert.equal(generated.status, 0);
  }
  await writeVideo(join(dir, 'cut.sequence.ts'), {
    canvas: { width: 320, height: 180, frameRate: 30, durationFrames: 90 },
    assets: {
      voice: { kind: 'audio', path: 'voice.wav' },
      fx: { kind: 'audio', path: 'fx.wav' },
    },
    tracks: [
      {
        type: 'audio',
        clips: [{ id: 'line', asset: 'voice', at: 6, sourceOut: 30 }],
      },
      ...['one', 'two'].map((id) => ({
        type: 'audio',
        clips: [
          {
            id,
            asset: 'fx',
            at: 48,
            sourceOut: 15,
            ...(id === 'two' && { fadeOut: 3 }),
          },
        ],
      })),
    ],
    subtitles: {
      style: { fontSize: 14 },
      cues: [
        {
          id: 'caption',
          text: 'Line',
          start: { numerator: 2, denominator: 5 },
          end: { numerator: 1, denominator: 1 },
        },
      ],
    },
  });
  await writeJson(join(dir, 'checks.json'), {
    captionLinks: [{ cueId: 'caption', clipId: 'line', toleranceMs: 80 }],
  });
  function run(args: string[]) {
    const r = invokeCli([...args, '--json'], { cwd: dir });
    assert.equal(r.status, 0, r.stderr.slice(-600) + r.stdout.slice(0, 500));
    return JSON.parse(r.stdout);
  }
  run(['render', 'cut.sequence.ts', '-o', 'cut.mp4', '--encoder', 'software']);
  const { findings } = run([
    'review',
    'audit',
    'cut.mp4',
    '--definition',
    'cut.sequence.ts',
    '--audit-options',
    'checks.json',
  ]);
  const find = (check: string) =>
    findings.find((f: { check: string }) => f.check === check);
  assert.deepEqual(find('duplicate-audio')?.affectedClips, ['one', 'two']);
  assert.equal(find('caption-audio-start')?.status, 'warning');
  assert.ok(Math.abs(find('caption-audio-start').offsetMilliseconds - 200) < 2);
});
