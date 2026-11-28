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
    '--fallback',
  ]);
  assert.equal(fresh.revisionFallback.audio, 'rendered');
  assert.match(fresh.revisionFallback.reasons[0], /No delivery report/);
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
