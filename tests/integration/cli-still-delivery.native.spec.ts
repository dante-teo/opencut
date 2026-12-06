import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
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

function cli(args: string[], status = 0) {
  const result = spawnSync(process.execPath, [entry, ...args, '--json'], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(
    result.status,
    status,
    result.error?.message || result.stdout || result.stderr,
  );
  return JSON.parse(result.stdout);
}

// Generated with Little CMS using the Display P3 primaries, D65 white and sRGB TRC.
const displayP3 = Buffer.from(
  `AAACRGxjbXMEQAAAbW50clJHQiBYWVogB+oADAAGAAwAJgAZYWNzcEFQUEwAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAPbWAAEAAAAA0y1sY21zAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAALZGVzYwAAAQgAAAAwY3BydAAAATgAAABMd3RwdAAAAYQAAAAUY2hh
ZAAAAZgAAAAsclhZWgAAAcQAAAAUYlhZWgAAAdgAAAAUZ1hZWgAAAewAAAAUclRSQwAAAgAAAAAg
Z1RSQwAAAgAAAAAgYlRSQwAAAgAAAAAgY2hybQAAAiAAAAAkbWx1YwAAAAAAAAABAAAADGVuVVMA
AAAUAAAAHABEAGkAcwBwAGwAYQB5ACAAUAAzbWx1YwAAAAAAAAABAAAADGVuVVMAAAAwAAAAHABO
AG8AIABjAG8AcAB5AHIAaQBnAGgAdAAsACAAdQBzAGUAIABmAHIAZQBlAGwAeVhZWiAAAAAAAAD2
1gABAAAAANMtc2YzMgAAAAAAAQxCAAAF3v//8yUAAAeTAAD9kP//+6H///2iAAAD3AAAwG5YWVog
AAAAAAAAg98AAD2/////u1hZWiAAAAAAAAAoOAAAEQsAAMi5WFlaIAAAAAAAAEq/AACxNwAACrlw
YXJhAAAAAAADAAAAAmZmAADypwAADVkAABPQAAAKW2Nocm0AAAAAAAMAAAAArhQAAFHsAABD1wAA
sKQAACZmAAAPXA==`,
  'base64',
);

test('plans a Display P3 still and reviews the original and the selected delivery frame', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(join(fixtureDirectory, 'still-delivery-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = (name: string) => join(directory, name);
  const factor = process.env.OPENCUT_HAT_FIXTURE_4K === '1' ? 20 : 2;
  const width = 108 * factor;
  const height = 192 * factor;
  for (const [name, color] of [
    ['first & photo.jpg', '0xf01860'],
    ['second.jpg', '0x10d840'],
  ] as const)
    runTool('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=${color}:s=${width}x${144 * factor}`,
      '-vf',
      'noise=alls=6:allf=u:all_seed=12',
      '-frames:v',
      '1',
      '-threads',
      '1',
      '-q:v',
      '2',
      '-update',
      '1',
      path(name),
    ]);
  const first = path('first & photo.jpg');
  const plain = await readFile(first);
  assert.equal(plain.readUInt16BE(0), 0xffd8);
  // Store the profile in two APP2 chunks, deliberately written out of order.
  function segment(sequence: number, bytes: Buffer) {
    const tag = Buffer.concat([
      Buffer.from('ICC_PROFILE\0'),
      Buffer.from([sequence, 2]),
      bytes,
    ]);
    const marker = Buffer.alloc(4);
    marker.writeUInt16BE(0xffe2);
    marker.writeUInt16BE(2 + tag.length, 2);
    return Buffer.concat([marker, tag]);
  }
  const tagged = Buffer.concat([
    plain.subarray(0, 2),
    segment(2, displayP3.subarray(200)),
    segment(1, displayP3.subarray(0, 200)),
    plain.subarray(2),
  ]);
  await writeFile(first, tagged);

  const metadata = cli(['probe', first]);
  assert.deepEqual(metadata.imageIcc, {
    status: 'embedded',
    description: 'Display P3',
    bytes: displayP3.length,
  });
  assert.equal(metadata.video.colorSpace, 'bt470bg');
  assert.equal(cli(['probe', path('second.jpg')]).imageIcc.status, 'absent');
  const edit = path('edit.video.ts');
  const output = path('delivery.mp4');
  const window = {
    x: 20 * factor,
    y: 12 * factor,
    width: 67.5 * factor,
    height: 120 * factor,
  };
  await writeFile(
    edit,
    'export default ' +
      JSON.stringify({
        canvas: { width, height, frameRate: 60, durationFrames: 4 },
        assets: {
          first: { kind: 'image', path: 'first & photo.jpg' },
          second: { kind: 'image', path: 'second.jpg' },
        },
        tracks: [
          {
            type: 'video',
            clips: [
              {
                id: 'full',
                asset: 'first',
                at: 0,
                duration: 1,
                visual: { fit: 'contain' },
              },
              {
                id: 'crop',
                asset: 'first',
                at: 1,
                duration: 1,
                visual: { fit: 'cover', sourceWindow: window },
              },
              { id: 'other', asset: 'second', at: 2, duration: 2 },
            ],
          },
        ],
      }),
  );
  const common = [
    '--output',
    output,
    '--quality',
    'fast',
    '--encoder',
    'software',
  ];
  const plan = cli(['render', 'plan', edit, ...common]);
  assert.equal(plan.ok, true);
  assert.deepEqual(
    plan.stills.map(({ clipId }: { clipId: string }) => clipId),
    ['full', 'crop', 'other'],
  );
  const [full, crop] = plan.stills;
  assert.equal(full.color.stillColorHandling, 'assumed-bt709-rgb');
  assert.equal(full.color.imageIcc.description, 'Display P3');
  assert.equal(full.outputColor.colorPrimaries, 'bt709');
  assert.match(full.color.diagnostic, /Convert a working copy.*BT\.709 SDR/);
  assert.deepEqual(full.framing[0].deliveryScale, { x: 1, y: 1 });
  assert.deepEqual(crop.framing[0].sourceWindow, window);
  assert.deepEqual(crop.framing[0].deliveryScale, { x: 1.6, y: 1.6 });
  assert.equal(crop.framing[0].visibleSourceRegion.polygon[0].x, window.x);

  const rendered = cli(['render', edit, ...common, '--revision-evidence']);
  assert.equal(rendered.metadata.video.frameRateRatio, '60/1');
  assert.equal(rendered.frameCount, 4);
  const review = (clip: string, timestamp: string, size = '192') =>
    cli([
      'review',
      output,
      '--source-comparison',
      '--definition',
      edit,
      '--timestamp',
      timestamp,
      '--source-clip',
      clip,
      '--render-report',
      rendered.renderReport,
      '--output',
      path(clip),
      '--size',
      size,
    ]);
  const firstReview = review('crop', '0.017', '3840');
  assert.equal(firstReview.sourceFilename, 'first & photo.jpg');
  assert.equal(firstReview.mapping.deliveryStartFrame, 1);
  assert.equal(firstReview.frameCount, 1);
  assert.deepEqual(firstReview.panels[1].framing.sourceWindow, window);
  assert.deepEqual(await readFile(path('crop/original.jpg')), tagged);
  const frame = await readFile(path('crop/delivered.png'));
  assert.equal(frame.readUInt32BE(16), width);
  assert.equal(frame.readUInt32BE(20), height);
  assert.match(
    await readFile(path('crop/index.html'), 'utf8'),
    /first &amp; photo\.jpg/,
  );

  const secondReview = review('other', '0.034');
  assert.equal(secondReview.sourceFilename, 'second.jpg');
  assert.equal(secondReview.mapping.deliveryStartFrame, 2);
  const pixel = (shot: string) => {
    const decoded = spawnSync('ffmpeg', [
      '-v',
      'error',
      '-i',
      path(shot + '/delivered.png'),
      '-vf',
      'crop=1:1:iw/2:ih/2',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      '-threads',
      '1',
      'pipe:1',
    ]);
    assert.equal(decoded.status, 0, decoded.stderr.toString());
    assert.equal(decoded.stdout.length, 3);
    return decoded.stdout;
  };
  const red = pixel('crop');
  const green = pixel('other');
  assert.ok(red[0]! > red[1]! + 100, red.toString('hex'));
  assert.ok(green[1]! > green[0]! + 100, green.toString('hex'));
});

test('discovers a moved baseline by fingerprint and keeps revision reuse checks', async (t) => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(join(fixtureDirectory, 'moved-delivery-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = (name: string) => join(directory, name);
  await mkdir(path('moved'));
  await mkdir(path('archive'));
  const edit = path('edit.video.ts');
  const baseline = path('baseline.mp4');
  const report = baseline + '.render.json';
  const moved = path('moved/renamed.mp4');
  const changed = path('moved/modified.mp4');
  const output = path('revision.mp4');
  runTool('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=108x192:r=60:d=0.6',
    '-f',
    'lavfi',
    '-i',
    'sine=d=0.6',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    path('source.mp4'),
  ]);
  const tracks = [
    { type: 'video', clips: [{ asset: 'source', at: 0, sourceOut: 36 }] },
    { type: 'audio', clips: [{ asset: 'source', at: 0, sourceOut: 36 }] },
  ];
  const write = (tracks: unknown[]) =>
    writeFile(
      edit,
      'export default ' +
        JSON.stringify({
          canvas: {
            width: 108,
            height: 192,
            frameRate: 60,
            durationFrames: 36,
          },
          assets: { source: { kind: 'video', path: 'source.mp4' } },
          tracks,
        }),
    );
  await write(tracks);
  cli([
    'render',
    edit,
    '--output',
    baseline,
    '--revision-evidence',
    '--quality',
    'fast',
    '--encoder',
    'software',
    '--keyframe-interval',
    '12',
  ]);
  await write([
    ...tracks,
    {
      type: 'text',
      clips: [{ at: 14, duration: 5, text: { content: 'Prep', fontSize: 20 } }],
    },
  ]);
  const args = (file: string) => [
    'render',
    edit,
    '--picture-from',
    file,
    '--output',
    output,
  ];
  const probe = (file: string, options: string[] = [], status = 0) =>
    cli([...args(file), '--preflight', ...options], status);
  const adjacent = probe(baseline);
  assert.equal(adjacent.baselineReport.source, 'adjacent');
  await rename(baseline, moved);
  const discovered = probe(moved);
  assert.equal(discovered.status, 'eligible');
  assert.equal(discovered.baselineReport.source, 'fingerprint');
  assert.equal(discovered.baselineReport.path, report);
  assert.equal(discovered.baselineReport.recordedOutput, baseline);
  assert.deepEqual(discovered.checks, adjacent.checks);
  assert.deepEqual(discovered.copyRanges, adjacent.copyRanges);
  assert.equal(discovered.audio, 'reuse');
  assert.equal(probe(moved, ['--render-report', report]).status, 'eligible');

  const conflicting = path('conflicting.mp4.render.json');
  const differentEvidence = JSON.parse(await readFile(report, 'utf8'));
  differentEvidence.revisionEvidence.settings.keyframeInterval = 24;
  await writeFile(conflicting, JSON.stringify(differentEvidence));
  const ambiguous = probe(moved, [], 1);
  assert.equal(ambiguous.baselineReport.status, 'ambiguous');
  assert.deepEqual(ambiguous.baselineReport.matches, [report, conflicting]);
  assert.equal(ambiguous.fullRenderRequired, true);
  assert.equal(probe(moved, ['--render-report', report]).status, 'eligible');
  await rm(conflicting);

  const modified = await readFile(moved);
  modified[modified.length - 1] = modified[modified.length - 1]! ^ 1;
  await writeFile(changed, modified);
  const blocked = probe(changed, [], 1);
  assert.equal(blocked.baselineReport.status, 'no-match');
  assert.equal(blocked.fullRenderRequired, true);
  assert.doesNotMatch(blocked.fallback, /--picture-from/);
  assert.deepEqual(
    probe(changed, ['--render-report', report], 1).checks.find(
      ({ check }: { check: string }) => check === 'baseline-fingerprint',
    ),
    { check: 'baseline-fingerprint', status: 'failed' },
  );

  const archived = path('archive/baseline.mp4.render.json');
  await rename(report, archived);
  const missing = probe(moved, [], 1);
  assert.equal(missing.baselineReport.status, 'missing');
  assert.equal(missing.fullRenderRequired, true);
  assert.match(missing.fallback, /opencut render/);
  const fallback = cli([
    'render',
    edit,
    '--picture-from',
    moved,
    '--output',
    path('fallback.mp4'),
    '--fallback',
  ]);
  assert.equal(fallback.revisionFallback.baselineReport.status, 'missing');
  assert.equal(fallback.revisionFallback.audio, 'rendered');
  assert.equal(fallback.frameCount, 36);

  const revised = cli([...args(moved), '--render-report-dir', path('archive')]);
  assert.equal(revised.preflight.baselineReport.path, archived);
  assert.equal(revised.verification.completeDecode, true);
  assert.equal(revised.verification.packetIdentity, true);
  assert.equal(revised.verification.audioIdentity.passed, true);
  assert.equal(revised.verification.audioIdentity.content.passed, true);
  assert.equal(revised.verification.audioIdentity.timing.passed, true);
  const published = JSON.parse(await readFile(output + '.render.json', 'utf8'));
  assert.equal(published.preflight.baselineReport.path, archived);
});
