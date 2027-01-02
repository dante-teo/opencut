import { writeJson, writeVideo } from './write-fixture.js';
import { fraction, testTrack } from '../fixture-values.js';
import {
  h264Aac,
  lavfi,
  firstAudioInput,
  probeVideo,
  quietInput,
} from './media-args.js';
import { invokeCli, fastSoftware } from './cli-entry.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { runTool } from '../../scripts/fixture-lib.js';
import { testDirectory } from '../fixture-paths.js';

test('a caption revision ships a fresh delivery report and carries forward exact audio and timecoded review', async (t) => {
  const directory = await testDirectory(t, 'delivery-review-');
  const path = (name: string) => join(directory, name);
  const definition = path('edit.sequence.ts');
  const baseline = path('first.mp4');
  const baselineReport = baseline + '.render.json';
  const next = path('next.mp4');
  const marks = path('marks.json');
  const notes = path('notes.json');
  const review = path('review');

  function run(args: string[], status = 0) {
    const result = invokeCli(args, { timeout: 60_000 });
    assert.equal(
      result.status,
      status,
      result.error?.message ?? result.stderr + result.stdout,
    );
    return result;
  }
  const json = (args: string[]) => JSON.parse(run([...args, '--json']).stdout);
  async function edit(caption: string) {
    await writeVideo(definition, {
      canvas: {
        width: 160,
        height: 96,
        frameRate: 30,
        durationFrames: 120,
      },
      assets: { voice: { kind: 'audio', path: 'voice.wav' } },
      tracks: [testTrack('audio', { asset: 'voice', at: 0, sourceOut: 120 })],
      subtitles: {
        style: { fontSize: 16 },
        cues: [
          {
            id: 'note',
            start: fraction(2),
            end: fraction(5, 2),
            text: caption,
          },
        ],
      },
    });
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
    ...lavfi('sine=f=440:r=48000:d=4'),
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
  await writeJson(marks, [
    { name: 'Opening', start: '0:00', end: '0:01' },
    { name: 'Caption', start: 2, end: '0:02.500' },
  ]);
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
  await writeJson(notes, {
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
  });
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
    ...quietInput(baseline),
    ...lavfi('sine=f=550:r=48000:d=4'),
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
  await writeJson(differentAudio + '.render.json', approved);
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
  const directory = await testDirectory(t, 'dialogue-export-review-');
  const path = (name: string) => join(directory, name);
  const definition = path('dialogue.sequence.ts');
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
    const result = invokeCli([...args, '--json'], {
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
    ...lavfi('testsrc2=s=96x64:r=30:d=5'),
    ...lavfi(voice),
    ...h264Aac,
    camera,
  ]);
  runTool('ffmpeg', [
    '-v',
    'error',
    '-ss',
    '1',
    ...firstAudioInput(camera),
    '-t',
    '4',
    '-af',
    'highpass=f=200,volume=0.8',
    path('clean.wav'),
  ]);
  runTool('ffmpeg', [
    '-v',
    'error',
    ...lavfi('sine=f=220:r=48000:d=4'),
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
      testTrack(
        { type: 'audio', id: 'voice', audioRole: 'dialogue' },
        { id: 'clean-take', asset: 'clean', at: 0, sourceOut: 120 },
      ),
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
          start: fraction(11, 10),
          end: fraction(8, 5),
        },
        {
          id: 'reply',
          text: 'Only for a moment.',
          start: fraction(19, 10),
          end: fraction(16, 5),
        },
      ],
    },
    professionalMix: {
      preset: 'natural-cinematic',
      ducking: { depthDb: 15, attackMs: 80, holdMs: 100, releaseMs: 200 },
    },
  };
  const writeDefinition = () => writeVideo(definition, project);
  await writeDefinition();
  const rendered = run('render', definition, '-o', exportPath, ...fastSoftware);
  const marks = path('marks.json');
  await writeJson(marks, [{ name: 'Question and reply', start: 1, end: 3.85 }]);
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
      ...firstAudioInput(file),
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
  await writeJson(mapping, {
    clipId: 'camera-take',
    projectStartFrame: 0,
    deliveryStartFrame: 0,
    dialogueClipId: 'clean-take',
  });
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
        await page.click('summary:has-text("Compare local")');
        await page.setInputFiles('#compare-video', exportPath);
        await page.waitForFunction(
          () =>
            document.querySelector<HTMLSelectElement>('#view')?.value ===
            'both',
        );
        await page.waitForFunction(() => {
          const b = document.querySelector<HTMLVideoElement>('#reference')!;
          return !b.seeking && b.readyState >= 2;
        });
        await page.evaluate(async () => {
          const a = document.querySelector('video')!;
          const b = document.querySelector<HTMLVideoElement>('#reference')!;
          for (const seconds of [2, 3]) {
            if (seconds === 3)
              Object.defineProperty(b, 'seeking', {
                configurable: true,
                value: true,
              });
            await new Promise<void>((resolve) => {
              a.addEventListener('seeked', () => resolve(), { once: true });
              a.currentTime = seconds;
            });
          }
          Reflect.deleteProperty(b, 'seeking');
          if (!b.seeking) b.dispatchEvent(new Event('seeked'));
        });
        await page.waitForFunction(
          () => {
            const b = document.querySelector<HTMLVideoElement>('#reference')!;
            return (
              b.paused && !b.seeking && Math.abs(b.currentTime - 3) < 0.001
            );
          },
          undefined,
          { timeout: 3000 },
        );
        await page.setInputFiles(
          '#compare-audio',
          join(review, 'dialogue.wav'),
        );
        await page.selectOption('#audio-source', 'local-0');
        await page.evaluate(() => document.querySelector('video')!.play());
        await page.waitForFunction(() => {
          const primary = document.querySelector('video')!;
          const local =
            document.querySelector<HTMLAudioElement>('#audio-local-0')!;
          if (
            local.muted ||
            local.paused ||
            Math.abs(local.currentTime - primary.currentTime) > 0.06
          )
            return false;
          const reference =
            document.querySelector<HTMLVideoElement>('#reference')!;
          return (
            !reference.paused &&
            reference.muted &&
            primary.muted &&
            Math.abs(primary.currentTime - reference.currentTime) < 0.08
          );
        });
        await page.selectOption('#view', 'b');
        assert.ok(await page.isDisabled('#note-form button:first-of-type'));
        await page.selectOption('#view', 'a');
        assert.ok(await page.isDisabled('#note-form button:first-of-type'));
        await page.selectOption('#audio-source', 'final');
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
      ...probeVideo,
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
