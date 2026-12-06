import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { runTool } from '../../scripts/fixture-lib.js';
import { fixtureDirectory } from '../fixture-paths.js';

const entry = fileURLToPath(
  new URL('../../apps/cli/dist/index.js', import.meta.url),
);

test('a caption revision ships a fresh delivery report and carries forward exact audio and timecoded review', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(join(fixtureDirectory, 'delivery-review-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = (name: string) => join(directory, name);
  const definition = path('edit.video.ts');
  const baseline = path('first.mp4');
  const baselineReport = baseline + '.render.json';
  const next = path('next.mp4');
  const marks = path('marks.json');
  const notes = path('notes.json');
  const review = path('review');

  function run(args: string[], status = 0) {
    const result = spawnSync(process.execPath, [entry, ...args], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(
      result.status,
      status,
      result.error?.message ?? result.stderr + result.stdout,
    );
    return result;
  }
  const json = (args: string[]) => JSON.parse(run([...args, '--json']).stdout);
  async function edit(caption: string) {
    await writeFile(
      definition,
      'export default ' +
        JSON.stringify({
          canvas: {
            width: 160,
            height: 96,
            frameRate: 30,
            durationFrames: 120,
          },
          assets: { voice: { kind: 'audio', path: 'voice.wav' } },
          tracks: [
            {
              type: 'audio',
              clips: [{ asset: 'voice', at: 0, sourceOut: 120 }],
            },
          ],
          subtitles: {
            style: { fontSize: 16 },
            cues: [
              {
                id: 'note',
                start: { numerator: 2, denominator: 1 },
                end: { numerator: 5, denominator: 2 },
                text: caption,
              },
            ],
          },
        }),
    );
  }
  function render(output: string, interval: string, ...args: string[]) {
    return run([
      'render',
      definition,
      '-o',
      output,
      '--encoder',
      'software',
      '--quality',
      'fast',
      '--keyframe-interval',
      interval,
      ...args,
    ]);
  }

  runTool('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=f=440:r=48000:d=4',
    path('voice.wav'),
  ]);
  await edit('First subtitle');
  assert.ok(render(baseline, '30').stdout.includes(baselineReport));
  const approved = JSON.parse(await readFile(baselineReport, 'utf8'));
  assert.equal(approved.path, baseline);
  assert.equal(approved.definitionPath, definition);
  assert.equal(approved.deliveryReportVersion, 1);
  assert.equal(approved.revisionEvidence.settings.keyframeInterval, 30);
  assert.match(approved.revisionEvidence.backend.ffmpeg, /^ffmpeg version/);

  const fullBaseline = path('single-gop.mp4');
  render(fullBaseline, '120');
  await writeFile(
    marks,
    JSON.stringify([
      { name: 'Opening', start: '0:00', end: '0:01' },
      { name: 'Caption', start: 2, end: '0:02.500' },
    ]),
  );
  const manifest = json([
    'review',
    'export',
    baseline,
    '--output',
    review,
    '--marks',
    marks,
  ]);
  assert.deepEqual(manifest.exportFingerprint, approved.outputFingerprint);
  assert.equal(manifest.listening, 'pending');
  assert.deepEqual(manifest.checkpoints[1], {
    name: 'Caption',
    start: 2,
    end: 2.5,
  });
  assert.deepEqual(
    await readFile(join(review, 'export.mp4')),
    await readFile(baseline),
  );
  assert.match(
    await readFile(join(review, 'index.html'), 'utf8'),
    /Loop range/,
  );

  await edit('Corrected subtitle');
  const revision = [
    'render',
    definition,
    '--picture-from',
    baseline,
    '-o',
    next,
  ];
  const plan = json([...revision, '--preflight']);
  assert.equal(plan.status, 'eligible');
  assert.equal(plan.audio, 'reuse');
  assert.deepEqual(plan.changedRanges, [{ startFrame: 60, endFrame: 75 }]);
  assert.deepEqual(plan.encodeRanges, [
    { startFrame: 60, endFrame: 90, action: 'encode' },
  ]);
  await assert.rejects(readFile(next + '.render.json'), { code: 'ENOENT' });
  const patched = json(revision);
  assert.deepEqual(
    patched,
    JSON.parse(await readFile(next + '.render.json', 'utf8')),
  );
  assert.deepEqual(
    patched.revisionBaselineFingerprint,
    approved.outputFingerprint,
  );
  assert.equal(patched.frameCount, 120);
  assert.equal(patched.durationSeconds, 4);
  assert.equal(patched.verification.audioIdentity.passed, true);
  assert.equal(patched.verification.audioIdentity.timing.passed, true);

  const baseNote = {
    start: 2,
    end: 2.5,
    checkpoint: 'Caption',
    text: 'Handoff is clear.',
  };
  await writeFile(
    notes,
    JSON.stringify({
      version: 1,
      exportFingerprint: manifest.exportFingerprint,
      notes: [
        { ...baseNote, reviewed: 'viewing' },
        { ...baseNote, reviewed: 'listening' },
        {
          ...baseNote,
          start: 0,
          end: 1,
          checkpoint: 'Opening',
          reviewed: 'both',
        },
      ],
    }),
  );
  const read = ['review', 'notes', baseline, '--notes', notes];
  assert.equal(json(read).notes.length, 3);
  const compared = json([...read, '--against', next]);
  assert.deepEqual(
    compared.notes.map((note: { status: string }) => note.status),
    ['needs-review', 'current', 'current'],
  );
  assert.deepEqual(
    compared.notes.map((note: { picture: string }) => note.picture),
    ['changed', 'changed', 'unchanged'],
  );
  assert.match(
    run(['review', 'notes', next, '--notes', notes], 1).stderr,
    /different export fingerprint/,
  );

  const identical = path('identical.mp4');
  await copyFile(baseline, identical);
  const identicalReport = identical + '.render.json';
  await writeFile(identicalReport, '{malformed sidecar');
  const same = json([...read, '--against', identical]);
  assert.equal(same.comparison.audio, 'unchanged');
  assert.ok(
    same.notes.every((note: { status: string }) => note.status === 'current'),
  );
  assert.match(
    run(
      [...read, '--against', identical, '--candidate-report', identicalReport],
      1,
    ).stderr,
    /invalid JSON/,
  );

  const differentAudio = path('different-audio.mp4');
  runTool('ffmpeg', [
    '-v',
    'error',
    '-i',
    baseline,
    '-f',
    'lavfi',
    '-i',
    'sine=f=550:r=48000:d=4',
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    differentAudio,
  ]);
  await writeFile(differentAudio + '.render.json', JSON.stringify(approved));
  const listenAgain = json([...read, '--against', differentAudio]);
  assert.equal(listenAgain.notes[1].audio, 'needs-listening');
  assert.equal(listenAgain.notes[1].status, 'needs-review');

  const full = path('full.mp4');
  const fallback = json([
    'render',
    definition,
    '--picture-from',
    fullBaseline,
    '-o',
    full,
    '--fallback',
  ]);
  assert.equal(fallback.revisionFallback.audio, 'reused');
  assert.match(fallback.revisionFallback.reasons.join(' '), /entire export/);
  assert.equal(fallback.audioReuse.passed, true);
  assert.equal(fallback.audioReuse.timing.passed, true);
  assert.equal(fallback.durationSeconds, 4);
  const again = json([
    'render',
    definition,
    '--picture-from',
    full,
    '-o',
    path('again.mp4'),
    '--preflight',
  ]);
  assert.equal(again.status, 'eligible');
  assert.equal(again.framesToEncode, 0);

  const legacy = path('legacy.mp4');
  await writeFile(legacy, await readFile(baseline));
  const fresh = json([
    'render',
    definition,
    '--picture-from',
    legacy,
    '-o',
    path('legacy-fresh.mp4'),
  ]);
  assert.equal(fresh.preflight.baselineReport.source, 'fingerprint');
  assert.equal(fresh.preflight.baselineReport.path, baselineReport);
  assert.equal(fresh.verification.audioIdentity.passed, true);
  assert.equal(
    JSON.parse(await readFile(fresh.renderReport, 'utf8')).outputFingerprint
      .sha256,
    fresh.outputFingerprint.sha256,
  );

  const occupied = path('occupied.mp4');
  await writeFile(occupied + '.render.json', 'keep');
  const collision = run(
    ['render', definition, '-o', occupied, '--overwrite'],
    1,
  );
  assert.match(
    collision.stderr,
    /Refusing to overwrite existing render report/,
  );
  assert.equal(await readFile(occupied + '.render.json', 'utf8'), 'keep');
  await assert.rejects(readFile(occupied), { code: 'ENOENT' });

  await edit('Third subtitle');
  const third = json([
    'render',
    definition,
    '--picture-from',
    next,
    '-o',
    path('third.mp4'),
  ]);
  assert.deepEqual(
    third.revisionBaselineFingerprint,
    patched.outputFingerprint,
  );
  assert.equal(third.verification.audioIdentity.timing.passed, true);
  assert.equal(third.durationSeconds, 4);

  render(baseline, '30', '--overwrite');
  assert.deepEqual(
    await readFile(join(review, 'export.mp4')).then(
      (bytes) => bytes.byteLength,
    ),
    approved.outputFingerprint.bytes,
  );
  assert.equal(
    json(
      read.map((part) =>
        part === baseline ? join(review, 'export.mp4') : part,
      ),
    ).notes.length,
    3,
  );
});

test('dialogue review follows a trimmed camera, processed voice and ducked delivery without changing remix picture', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(
    join(fixtureDirectory, 'dialogue-export-review-'),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = (name: string) => join(directory, name);
  const definition = path('dialogue.video.ts');
  const exportPath = path('dialogue.mp4');
  const remixed = path('revised.mp4');
  const review = path('review');
  const camera = path('camera.mp4');
  const reviewCommand = [
    'review',
    'export',
    exportPath,
    '--definition',
    definition,
  ];
  function run(...args: string[]) {
    const result = spawnSync(process.execPath, [entry, ...args, '--json'], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, XDG_CACHE_HOME: path('cache') },
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return JSON.parse(result.stdout);
  }
  const voice =
    "aevalsrc='0.26*sin(2*PI*660*t)*(between(t,2.15,2.60)+between(t,2.95,4.17))':s=48000:d=5";
  runTool('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=96x64:r=30:d=5',
    '-f',
    'lavfi',
    '-i',
    voice,
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    camera,
  ]);
  runTool('ffmpeg', [
    '-v',
    'error',
    '-ss',
    '1',
    '-i',
    camera,
    '-map',
    '0:a:0',
    '-t',
    '4',
    '-af',
    'highpass=f=200,volume=0.8',
    path('clean.wav'),
  ]);
  runTool('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=f=220:r=48000:d=4',
    path('bed.wav'),
  ]);
  const project: import('@opencut/core/video').VideoDefinition = {
    canvas: { width: 96, height: 64, frameRate: 30, durationFrames: 120 },
    assets: {
      camera: { kind: 'video', path: 'camera.mp4' },
      clean: { kind: 'audio', path: 'clean.wav' },
      bed: { kind: 'audio', path: 'bed.wav' },
    },
    tracks: [
      {
        type: 'video',
        id: 'picture',
        muted: true,
        clips: [
          {
            id: 'camera-take',
            asset: 'camera',
            at: 0,
            sourceIn: 30,
            sourceOut: 150,
          },
        ],
      },
      {
        type: 'audio',
        id: 'voice',
        audioRole: 'dialogue',
        clips: [{ id: 'clean-take', asset: 'clean', at: 0, sourceOut: 120 }],
      },
      {
        type: 'audio',
        id: 'music',
        audioRole: 'music',
        volume: 0.5,
        clips: [{ id: 'bed-take', asset: 'bed', at: 0, sourceOut: 120 }],
      },
    ],
    subtitles: {
      style: { fontSize: 12 },
      cues: [
        {
          id: 'question',
          text: 'Does it hurt?',
          start: { numerator: 11, denominator: 10 },
          end: { numerator: 8, denominator: 5 },
        },
        {
          id: 'reply',
          text: 'Only for a moment.',
          start: { numerator: 19, denominator: 10 },
          end: { numerator: 16, denominator: 5 },
        },
      ],
    },
    professionalMix: {
      preset: 'natural-cinematic',
      ducking: { depthDb: 15, attackMs: 80, holdMs: 100, releaseMs: 200 },
    },
  };
  const writeDefinition = () =>
    writeFile(definition, 'export default ' + JSON.stringify(project));
  await writeDefinition();
  const rendered = run(
    'render',
    definition,
    '-o',
    exportPath,
    '--quality',
    'fast',
    '--encoder',
    'software',
  );
  const marks = path('marks.json');
  await writeFile(
    marks,
    JSON.stringify([{ name: 'Question and reply', start: 1, end: 3.85 }]),
  );
  const manifest = run(...reviewCommand, '--marks', marks, '-o', review);
  assert.deepEqual(manifest.exportFingerprint, rendered.outputFingerprint);
  assert.deepEqual(
    await readFile(join(review, 'export.mp4')),
    await readFile(exportPath),
  );
  assert.equal(manifest.dialogue.sourceMapping, 'verified');
  assert.equal(manifest.dialogue.dialogueTimeline, 'verified');
  assert.equal(manifest.dialogue.dialogueMapping, 'unverified');
  assert.deepEqual(manifest.dialogue.spans, [
    {
      clipId: 'camera-take',
      start: 0,
      end: 4,
      path: camera,
      sourceStart: 1,
      speed: 1,
    },
  ]);
  assert.deepEqual(
    manifest.subtitles.map(({ text }: { text: string }) => text),
    ['Does it hurt?', 'Only for a moment.'],
  );

  function tone(file: string, start: number, frequency: number) {
    const pcm = spawnSync('ffmpeg', [
      '-v',
      'error',
      '-ss',
      String(start),
      '-i',
      file,
      '-map',
      '0:a:0',
      '-t',
      '0.08',
      '-ac',
      '1',
      '-ar',
      '48000',
      '-f',
      'f32le',
      'pipe:1',
    ]);
    assert.equal(pcm.status, 0, pcm.stderr.toString());
    let cosine = 0;
    let sine = 0;
    const count = pcm.stdout.length / 4;
    assert.ok(count > 3700);
    for (let i = 0; i < count; i++) {
      const phase = (i * 2 * Math.PI * frequency) / 48000;
      const sample = pcm.stdout.readFloatLE(i * 4);
      cosine += sample * Math.cos(phase);
      sine += sample * Math.sin(phase);
    }
    return Math.hypot(cosine, sine) / count;
  }
  for (const file of ['location.wav', 'dialogue.wav', 'export.mp4']) {
    const output = join(review, file);
    assert.ok(tone(output, 1.35, 660) > 0.01, file);
    assert.ok(tone(output, 1.72, 660) < 0.005, file);
    assert.ok(tone(output, 3.04, 660) > 0.01, file);
    assert.ok(tone(output, 3.68, 660) < 0.005, file);
  }
  assert.ok(tone(exportPath, 3.68, 220) > 2 * tone(exportPath, 2.85, 220));

  const mapping = path('mapping.json');
  await writeFile(
    mapping,
    JSON.stringify({
      clipId: 'camera-take',
      projectStartFrame: 0,
      deliveryStartFrame: 0,
      dialogueClipId: 'clean-take',
    }),
  );
  const explicit = run(
    ...reviewCommand,
    '--source-mapping',
    mapping,
    '-o',
    path('mapped'),
  );
  assert.equal(explicit.dialogue.dialogueMapping, 'editor-supplied');

  const executablePath = process.env.OPENCUT_LIVE_BROWSER_PATH;
  await t.test(
    'switches audio and loops through the reply in Chromium',
    { skip: !executablePath },
    async () => {
      const browser = await chromium.launch(
        executablePath ? { executablePath } : {},
      );
      try {
        const page = await browser.newPage();
        const errors: Error[] = [];
        page.on('pageerror', (error) => errors.push(error));
        const origin = 'http://127.0.0.1:38021';
        const types = new Map([
          ['index.html', 'text/html'],
          ['export.mp4', 'video/mp4'],
          ['location.wav', 'audio/wav'],
          ['dialogue.wav', 'audio/wav'],
        ]);
        await page.route(origin + '/**', async (route) => {
          const name = new URL(route.request().url()).pathname.slice(1);
          const contentType = types.get(name);
          if (!contentType) return route.abort();
          const body = await readFile(join(review, name));
          const range = /^bytes=(\d+)-(\d*)$/.exec(
            route.request().headers().range ?? '',
          );
          if (!range) return route.fulfill({ body, contentType });
          const start = Number(range[1]);
          const end = Math.min(
            range[2] ? Number(range[2]) : body.length - 1,
            body.length - 1,
          );
          await route.fulfill({
            status: 206,
            body: body.subarray(start, end + 1),
            contentType,
            headers: {
              'content-range': `bytes ${start}-${end}/${body.length}`,
              'accept-ranges': 'bytes',
            },
          });
        });
        await page.goto(origin + '/index.html');
        assert.deepEqual(errors, []);
        await page.waitForFunction(
          () => document.querySelector('video')!.readyState >= 1,
        );
        await page.selectOption('#checkpoint', '1');
        await page.check('#loop');
        await page.evaluate(() => document.querySelector('video')!.play());
        await page.waitForFunction(
          () => document.querySelector('video')!.currentTime > 1.22,
        );
        for (const audio of ['location', 'dialogue', 'final']) {
          const before = await page
            .locator('video')
            .evaluate((video) => (video as HTMLVideoElement).currentTime);
          await page.selectOption('#audio-source', audio);
          const after = await page
            .locator('video')
            .evaluate((video) => (video as HTMLVideoElement).currentTime);
          assert.ok(after >= before - 0.015 && after < before + 0.35, audio);
          if (audio !== 'final') {
            await page.waitForFunction((id) => {
              const video = document.querySelector('video')!;
              const audio = document.querySelector<HTMLAudioElement>(
                '#audio-' + id,
              );
              return (
                audio &&
                !audio.paused &&
                !audio.muted &&
                Math.abs(audio.currentTime - video.currentTime) < 0.06
              );
            }, audio);
          }
        }
        await page.waitForFunction(
          () =>
            document.querySelector('#subtitle')!.textContent ===
            'Only for a moment.',
        );
        assert.match(
          await page.locator('#source').innerText(),
          /camera\.mp4 · 00:00:0[234]/,
        );
        await page.waitForFunction(
          () => document.querySelector('video')!.currentTime > 3.7,
        );
        await page.waitForFunction(
          () => document.querySelector('video')!.currentTime < 1.5,
        );
        await page.evaluate(() => document.querySelector('video')!.pause());
        await page.fill(
          '#text',
          'The entire reply and music return were audible.',
        );
        await page.click('button:has-text("Add note")');
        const download = page.waitForEvent('download');
        await page.click('#download');
        const notes = path('listening.json');
        await (await download).saveAs(notes);
        const verified = run('review', 'notes', exportPath, '--notes', notes);
        assert.equal(verified.notes[0].start, 1);
        assert.equal(verified.notes[0].end, 3.85);
        assert.equal(verified.notes[0].audioSource, 'final');
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    },
  );

  project.tracks[1]!.clips[0] = {
    ...project.tracks[1]!.clips[0]!,
    volume: 0.7,
  };
  await writeDefinition();
  run('remix', definition, '--picture-from', exportPath, '-o', remixed);
  function picturePackets(file: string) {
    return runTool('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_packets',
      '-show_data_hash',
      'sha256',
      '-show_entries',
      'packet=pts,dts,duration,data_hash',
      '-of',
      'json',
      file,
    ]);
  }
  assert.equal(picturePackets(remixed), picturePackets(exportPath));
});
