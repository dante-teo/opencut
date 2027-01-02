import { writeVideo } from './write-fixture.js';
import { testCanvas } from '../fixture-values.js';
import { lavfi, singleFrame } from './media-args.js';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { Changes, observeChild } from './lifecycle.js';
import {
  access,
  copyFile,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import {
  compileVideo,
  findSourceChange,
  previewVideo,
  renderCompiledVideo,
  watchVideo,
  type VideoWatchRevision,
  type VideoWatchStatus,
} from '@opencut/sdk';
import {
  compareRgb,
  decodeFrames,
  verifyVideoTimestamps,
} from './media-comparison.js';
import { decodeAudio, sampleOnsets } from './audio-comparison.js';
import {
  testDirectory,
  fixtureDirectory,
  videoExample,
} from '../fixture-paths.js';

const cli = resolve('apps/cli/dist/index.js');
const example = videoExample('review.sequence.ts');

async function watchFixture(t: TestContext, prefix: string) {
  const directory = await mkdtemp(join(fixtureDirectory, prefix));
  let stop: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await stop?.();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  return {
    directory,
    onClose(cleanup: () => Promise<void>) {
      stop = cleanup;
    },
  };
}

function reportsChangedSource(path: string, content?: 'changed' | 'unchanged') {
  return (error: unknown) => {
    const change = findSourceChange(error);
    assert.equal(change?.code, 'SOURCE_CHANGED');
    assert.equal(change.change.path, path);
    if (content) assert.equal(change.change.content, content);
    return true;
  };
}

test('watch falls back to authored music when an auditioned candidate is removed', async (t) => {
  const { directory, onClose } = await watchFixture(t, 'watch-music-');
  const file = join(directory, 'music.sequence.ts');
  const definition = {
    canvas: testCanvas(64, 64, 24, 12),
    assets: { tone: { kind: 'audio', path: '../audio-tone.wav' } },
    tracks: ['first', 'second', 'third'].map((id) => ({
      id,
      type: 'audio',
      audioRole: 'music',
      clips: [{ asset: 'tone', at: 0, sourceOut: 12 }],
    })),
  };
  const withComparison = {
    ...definition,
    musicComparison: {
      selected: 'first',
      candidates: ['first', 'second', 'third'].map((trackId) => ({ trackId })),
    },
  };
  const save = (value: unknown) => writeVideo(file, value, ';\n');
  await save(withComparison);
  const changes = new Changes();
  let latest: VideoWatchStatus | undefined;
  const watcher = await watchVideo(file, {
    onStatus: (event) => {
      latest = event;
      changes.notify();
    },
  });
  onClose(() => watcher.close());
  function ready(after = 0) {
    return changes.until(
      () => {
        if (!latest || latest.generation <= after) return;
        if (latest.status === 'error') assert.fail(latest.error);
        if (latest.status === 'ready') return latest.current ?? undefined;
      },
      () => `ready revision after ${after}, got ${latest?.status}`,
    );
  }
  const initial = await ready();
  watcher.selectMusic({ candidate: 'second', matchLoudness: true });
  const audition = await ready(initial.generation);
  assert.equal(audition.video.project.musicComparison?.selected, 'second');

  await save({
    ...definition,
    musicComparison: {
      selected: 'third',
      candidates: [{ trackId: 'first' }, { trackId: 'third' }],
    },
  });
  const fallback = await ready(audition.generation);
  assert.equal(fallback.video.project.musicComparison?.selected, 'third');
  assert.equal(fallback.video.project.musicComparison?.matchLoudness, true);

  await save(withComparison);
  const restored = await ready(fallback.generation);
  assert.equal(restored.video.project.musicComparison?.selected, 'first');
  await save(definition);
  const removed = await ready(restored.generation);
  assert.equal(removed.video.project.musicComparison, undefined);
  await save(withComparison);
  const reintroduced = await ready(removed.generation);
  assert.equal(reintroduced.video.project.musicComparison?.selected, 'first');
  assert.equal(
    reintroduced.video.project.musicComparison?.matchLoudness,
    undefined,
  );
});

test('TypeScript watch preserves playback through truncation and follows atomic saves', async (t) => {
  const { directory, onClose } = await watchFixture(t, 't46-atomic-');
  const file = join(directory, 'blank.sequence.ts');
  const body = {
    name: 'First revision',
    canvas: testCanvas(64, 64, 24, 4),
    tracks: [],
  };
  await writeVideo(file, body, ';\n');
  const changes = new Changes();
  let latest: VideoWatchStatus | undefined;
  const watcher = await watchVideo(file, {
    onStatus: (event) => {
      latest = event;
      changes.notify();
    },
  });
  onClose(() => watcher.close());
  function waitFor(status: VideoWatchStatus['status']) {
    return changes.until(
      () => (latest?.status === status ? latest : undefined),
      () => `${status}, got ${latest?.status}`,
    );
  }
  const before = (await waitFor('ready')).current!;
  await writeFile(file, '');
  const failed = await waitFor('error');
  assert.equal(failed.current, before);
  const temporary = join(directory, 'editor-save');
  await writeVideo(temporary, { ...body, name: 'Recovered revision' }, ';\n');
  await rename(temporary, file);
  const after = (await waitFor('ready')).current!;
  assert.equal(after.video.project.metadata.name, 'Recovered revision');
  assert.ok(after.generation > failed.generation);
  assert.equal(after.playback.path, before.playback.path);
});

test('watch observes imports, missing files and in-place media changes without mixing revisions', async (t) => {
  const { directory, onClose } = await watchFixture(t, 't46-watch-');
  const file = join(directory, 'live.sequence.ts');
  const helper = join(directory, 'helper.ts');
  const still = join(directory, 'still.png');
  await copyFile(join(fixtureDirectory, 'still.png'), still);
  const mediaAlias = join(directory, 'media.png');
  await symlink(still, mediaAlias);
  const definition = {
    name: 'Original',
    canvas: testCanvas(320, 180, 24, 12),
    assets: { still: { kind: 'image', path: 'media.png' } },
    tracks: [
      { type: 'image', clips: [{ asset: 'still', at: 0, duration: 12 }] },
    ],
  };
  const body = `export default ${JSON.stringify(definition)};`;
  await writeFile(file, body);
  const changes = new Changes();
  const events: VideoWatchStatus[] = [];
  const watcher = await watchVideo(file, {
    onStatus: (event) => {
      events.push(event);
      changes.notify();
    },
  });
  onClose(() => watcher.close());
  async function waitFor(predicate: (status: VideoWatchStatus) => boolean) {
    return changes.until(
      () => events.find(predicate),
      () =>
        `watch revision: ${JSON.stringify(events.map(({ generation, status }) => ({ generation, status })))}`,
    );
  }
  const first = (await waitFor(({ status }) => status === 'ready')).current!;
  const initialBytes = await readFile(first.playback.path);
  const initialFrame = decodeFrames(first.playback.path, [0], 320, 180).get(0);
  const renderPlan = await first.video.resolveRender();
  const snapshotPath = renderPlan.visualClips[0]!.path!;
  const started = performance.now();
  await writeFile(file, `import './helper.ts';\n${body}`);
  const failed = await waitFor(({ status }) => status === 'error');
  assert.match('error' in failed ? failed.error : '', /helper\.ts/);
  assert.equal(failed.current?.generation, first.generation);
  assert.deepEqual(await readFile(first.playback.path), initialBytes);

  await writeFile(helper, 'export const name = "Recovered";');
  const recovered = (
    await waitFor(
      ({ status, generation }) =>
        status === 'ready' && generation > failed.generation,
    )
  ).current!;
  assert.equal(
    (await recovered.video.resolveRender()).visualClips[0]!.path,
    snapshotPath,
  );
  assert.equal(recovered.playback.path, first.playback.path);
  assert.notEqual(recovered.sourceRevision, first.sourceRevision);
  const replacement = join(directory, 'replacement.png');
  await promisify(execFile)('ffmpeg', [
    '-v',
    'error',
    ...lavfi('color=red:s=320x180'),
    ...singleFrame,
    replacement,
  ]);
  const beforeMedia = performance.now();
  const compiled = await compileVideo(file, { preview: true });
  const ordinary = previewVideo(compiled);
  let updated: VideoWatchRevision;
  let releaseExport!: () => void;
  const holdExport = new Promise<void>((release) => {
    releaseExport = release;
  });
  const exportPath = join(directory, 'pinned.mp4');
  const exporting = watcher.withCurrent(recovered.generation, async (video) => {
    await holdExport;
    return renderCompiledVideo(video, exportPath, { quality: 'fast' });
  });
  try {
    await writeFile(still, await readFile(replacement));
    const staleOutput = join(directory, 'stale.png');
    await assert.rejects(
      ordinary.frame(0, staleOutput),
      reportsChangedSource(still, 'changed'),
    );
    await assert.rejects(access(staleOutput), { code: 'ENOENT' });
    const staleExport = join(directory, 'stale.mp4');
    await assert.rejects(
      renderCompiledVideo(compiled, staleExport),
      reportsChangedSource(still, 'changed'),
    );
    await assert.rejects(access(staleExport), { code: 'ENOENT' });
    updated = (
      await waitFor(
        ({ status, generation }) =>
          status === 'ready' && generation > recovered.generation,
      )
    ).current!;
    assert.notEqual(updated.sourceRevision, recovered.sourceRevision);
    assert.notEqual(
      (await updated.video.resolveRender()).visualClips[0]!.path,
      snapshotPath,
    );
    const pixel = decodeFrames(updated.playback.path, [0], 320, 180).get(0)!;
    assert.ok(pixel[0]! > 240 && pixel[1]! < 15 && pixel[2]! < 15);
    await access(snapshotPath);
    await assert.rejects(
      watcher.withCurrent(recovered.generation, async () => {}),
      /preview changed/,
    );
  } finally {
    releaseExport();
    await exporting;
  }
  await assert.rejects(access(snapshotPath), { code: 'ENOENT' });
  assert.deepEqual(
    decodeFrames(exportPath, [0], 320, 180).get(0),
    initialFrame,
  );
  t.diagnostic(
    `Missing-import failure to media recovery ${(performance.now() - started).toFixed(0)} ms; media rewrite to playable revision ${(performance.now() - beforeMedia).toFixed(0)} ms including decode.`,
  );
  const nextAlias = join(directory, 'editor-media.png');
  await symlink(join(fixtureDirectory, 'still.png'), nextAlias);
  await rename(nextAlias, mediaAlias);
  const retargeted = (
    await waitFor(
      ({ status, generation }) =>
        status === 'ready' && generation > updated.generation,
    )
  ).current!;
  assert.notEqual(retargeted.sourceRevision, updated.sourceRevision);
  assert.deepEqual(
    decodeFrames(retargeted.playback.path, [0], 320, 180).get(0),
    initialFrame,
  );
  await watcher.close();
  await assert.rejects(access(retargeted.playback.path), { code: 'ENOENT' });
  await assert.rejects(access(snapshotPath), { code: 'ENOENT' });
});

test('CLI watch streams JSON revisions, cancels a superseded build and cleans up on SIGINT', async (t) => {
  const { directory, onClose } = await watchFixture(t, 't46-cli-');
  const file = join(directory, 'blank.sequence.ts');
  const body = (name: string) =>
    `export default { name: '${name}', canvas: { width: 64, height: 64, frameRate: 24, durationFrames: 4 }, tracks: [] };`;
  await writeFile(file, body('First'));
  const child = spawn(
    process.execPath,
    [cli, '--size', '320', 'preview', file, '--watch', '--json'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const observer = observeChild(child);
  const lines = createInterface({ input: child.stdout! });
  onClose(async () => {
    lines.close();
    await observer.dispose();
  });
  const events: {
    status: string;
    generation: number;
    current: { generation: number; path: string } | null;
  }[] = [];
  let parseError: unknown;
  lines.on('line', (line) => {
    try {
      events.push(JSON.parse(line));
    } catch (error) {
      parseError = error;
    }
    observer.notify();
  });
  function event(status: string, after = 0) {
    return observer.ready(() => {
      if (parseError) throw parseError;
      return events.find(
        (event) => event.status === status && event.generation > after,
      );
    }, `${status} after ${after}`);
  }
  const first = await event('ready');
  await writeFile(
    file,
    `${body('Obsolete')}\nconsole.error('slow-build'); await new Promise(() => setInterval(() => {}, 1000));`,
  );
  const slow = await event('compiling', first.generation);
  await observer.ready(
    () => observer.stderr.includes('slow-build') || undefined,
    'slow-build',
  );
  assert.match(observer.stderr, /slow-build/);
  await writeFile(file, body('Latest'));
  const latest = await event('ready', slow.generation);
  assert.ok(
    !events.some(
      ({ generation, status }) =>
        generation === slow.generation && status === 'ready',
    ),
  );
  assert.equal(latest.current?.generation, latest.generation);
  assert.ok(latest.current?.path);
  child.kill('SIGINT');
  assert.deepEqual(await observer.closed(), [130, null]);
  if (parseError) throw parseError;
  await assert.rejects(access(latest.current.path), { code: 'ENOENT' });
});

test('watch tracks imports made while an async default export resolves', async (t) => {
  const { directory, onClose } = await watchFixture(t, 't46-async-');
  const file = join(directory, 'async.sequence.ts');
  const helper = join(directory, 'helper.ts');
  await writeFile(helper, "export const name = 'First';");
  await writeFile(
    file,
    `
    async function build() {
      await new Promise((done) => setImmediate(done));
      const { name } = await import('./helper.ts');
      return { name, canvas: { width: 64, height: 64, frameRate: 24, durationFrames: 4 }, tracks: [] };
    }
    export default build();
  `,
  );
  const changes = new Changes();
  let latest: VideoWatchStatus | undefined;
  const watcher = await watchVideo(file, {
    onStatus: (event) => {
      latest = event;
      changes.notify();
    },
  });
  onClose(() => watcher.close());
  async function waitForName(name: string) {
    return changes.until(
      () =>
        latest?.status === 'ready' &&
        latest.current?.video.project.metadata.name === name
          ? latest.current
          : undefined,
      () => `${name}, got ${latest?.current?.video.project.metadata.name}`,
    );
  }
  const first = await waitForName('First');
  await writeFile(helper, "export const name = 'Second';");
  const second = await waitForName('Second');
  assert.ok(second.generation > first.generation);
  assert.notEqual(second.sourceRevision, first.sourceRevision);
});

test('definition previews stage media only when decoding it', async (t) => {
  const directory = await testDirectory(t, 't46-staging-');
  const file = join(directory, 'staging.sequence.ts');
  const image = join(directory, 'insert.png');
  const audio = join(directory, 'tone.wav');
  await copyFile(join(fixtureDirectory, 'still.png'), image);
  await copyFile(join(fixtureDirectory, 'audio-tone.wav'), audio);
  await writeVideo(
    file,
    {
      canvas: testCanvas(64, 64, 24, 12),
      assets: {
        insert: { kind: 'image', path: 'insert.png' },
        tone: { kind: 'audio', path: 'tone.wav' },
      },
      tracks: [
        { type: 'image', clips: [{ asset: 'insert', at: 5, duration: 2 }] },
        { type: 'audio', clips: [{ asset: 'tone', at: 0, sourceOut: 12 }] },
      ],
    },
    ';\n',
  );
  const preview = previewVideo(await compileVideo(file, { preview: true }));
  const changedSheet = join(directory, 'touched.png');
  await utimes(image, 1, 1);
  await assert.rejects(
    preview.contactSheet({ startFrame: 5, endFrame: 6 }, changedSheet),
    reportsChangedSource(image, 'unchanged'),
  );
  await assert.rejects(access(changedSheet), { code: 'ENOENT' });
  const freshPreview = previewVideo(
    await compileVideo(file, { preview: true }),
  );
  await freshPreview.contactSheet({ startFrame: 5, endFrame: 6 }, changedSheet);
  await rm(image);
  const clip = await preview.clip(
    { startFrame: 0, endFrame: 4 },
    join(directory, 'before-insert.mp4'),
  );
  assert.equal(clip.frameCount, 4);
  await rm(audio);
  const frame = await preview.frame(0, join(directory, 'opening.png'));
  assert.equal(frame.frame, 0);
  const sheet = await preview.contactSheet(
    {},
    join(directory, 'endpoints.png'),
    { count: 2 },
  );
  assert.deepEqual(
    sheet.samples.map(({ frame }) => frame),
    [0, 11],
  );
  await assert.rejects(
    preview.frame(5, join(directory, 'insert-frame.png')),
    reportsChangedSource(image),
  );
  await assert.rejects(
    preview.clip(
      { startFrame: 0, endFrame: 4 },
      join(directory, 'audio-changed.mp4'),
    ),
    reportsChangedSource(audio),
  );
});

test('definition previews agree with final composited frames and audio timing', async (t) => {
  const directory = await testDirectory(t, 't46-accuracy-');
  async function run(...args: string[]) {
    return JSON.parse(
      (await promisify(execFile)(process.execPath, [cli, ...args, '--json']))
        .stdout,
    );
  }
  const video = await compileVideo(example, { preview: true });
  const preview = previewVideo(video);
  const rendered = await run(
    'render',
    example,
    '--output',
    join(directory, 'final.mp4'),
  );
  const positions = [10, 20, 24, 31, 40];
  const finalFrames = decodeFrames(rendered.path, positions, 320, 180);
  const means = [];
  for (const frame of positions) {
    const result = await preview.frame(
      frame,
      join(directory, `frame-${frame}.png`),
    );
    const rgb = decodeFrames(result.path, [0], 320, 180).get(0)!;
    const comparison = compareRgb(rgb, finalFrames.get(frame)!, {
      mean: 5,
      p95: 25,
      largePixelFraction: 0.025,
    });
    assert.ok(
      comparison.passed,
      `frame ${frame}: ${JSON.stringify(comparison)}`,
    );
    means.push(comparison.metrics.mean);
  }
  const timestamp = await run(
    'preview',
    'frame',
    example,
    '--timestamp',
    '1',
    '--output',
    join(directory, 'at-one.png'),
  );
  assert.deepEqual(
    await readFile(timestamp.path),
    await readFile(join(directory, 'frame-24.png')),
  );
  assert.equal(
    preview.inspectFrame({ numerator: 1, denominator: 1 }).frame,
    24,
  );
  const sheet = await preview.contactSheet(
    { startFrame: 20, endFrame: 32 },
    join(directory, 'sheet.png'),
    { count: 4 },
  );
  assert.deepEqual(
    sheet.samples.map(({ frame }) => frame),
    [20, 23, 27, 31],
  );
  const clip = await run(
    'preview',
    'clip',
    example,
    '--from',
    '6',
    '--to',
    '42',
    '--quality',
    'maximum',
    '--output',
    join(directory, 'clip.mp4'),
  );
  verifyVideoTimestamps(clip.path, { numerator: 24, denominator: 1 }, 36);
  const clipFrames = decodeFrames(
    clip.path,
    positions.map((frame) => frame - 6),
    320,
    180,
  );
  for (const frame of positions) {
    const comparison = compareRgb(
      clipFrames.get(frame - 6)!,
      finalFrames.get(frame)!,
      { mean: 5, p95: 25, largePixelFraction: 0.025 },
    );
    assert.ok(
      comparison.passed,
      `clip frame ${frame}: ${JSON.stringify(comparison)}`,
    );
  }
  const fullOnsets = sampleOnsets(decodeAudio(rendered.path).samples);
  const clipOnsets = sampleOnsets(decodeAudio(clip.path).samples);
  assert.ok(fullOnsets.length && clipOnsets.length);
  const skew = Math.abs(fullOnsets[0]! - 6 / 24 - clipOnsets[0]!);
  assert.ok(skew <= 0.01, `Audio onset error ${skew}s`);

  const showcase = videoExample('showcase.sequence.ts');
  const showcaseBefore = await readFile(showcase);
  const showcaseSheet = await run(
    'preview',
    'contact-sheet',
    showcase,
    '--from',
    '24',
    '--to',
    '31',
    '--count',
    '2',
    '--output',
    join(directory, 'showcase-sheet.png'),
  );
  assert.deepEqual(
    showcaseSheet.samples.map(({ frame }: { frame: number }) => frame),
    [24, 30],
  );
  const showcaseClip = await run(
    'preview',
    'clip',
    showcase,
    '--from',
    '24',
    '--to',
    '36',
    '--output',
    join(directory, 'showcase-clip.mp4'),
  );
  assert.equal(showcaseClip.frameCount, 12);
  assert.deepEqual(await readFile(showcase), showcaseBefore);
  t.diagnostic(
    `Maximum mean RGB error ${Math.max(...means).toFixed(2)}/255 across five frames; shifted audio onset error ${(skew * 1000).toFixed(1)} ms.`,
  );
});

test('project watch follows shot imports and the selected profile, and holds cleanup', async (t) => {
  const {
    initializeProject,
    withDeliveryProfile,
    housekeeping,
    importAsset,
    restoreArchive,
  } = await import('@opencut/sdk');
  const { directory, onClose } = await watchFixture(t, 'channel-');
  const { root, target } = initializeProject(join(directory, 'Studio'));
  const shot = join(root, 'shots/title.shot.ts');
  const profile = join(root, 'profiles/review.json');
  await writeFile(profile, JSON.stringify({ longEdge: 640, frameRate: 30 }));
  const changes = new Changes();
  let latest: VideoWatchStatus | undefined;
  const watcher = await withDeliveryProfile('review', () =>
    watchVideo(join(root, target), {
      maxDimension: 320,
      onStatus: (event) => {
        latest = event;
        changes.notify();
      },
    }),
  );
  onClose(() => watcher.close());
  const ready = (after = 0) =>
    changes.until(
      () => {
        if (!latest || latest.generation <= after) return;
        if (latest.status === 'error') assert.fail(latest.error);
        if (latest.status === 'ready') return latest.current ?? undefined;
      },
      () =>
        `Waiting on project revision after ${after}. Last state ${latest?.status}`,
    );
  const first = await ready();
  assert.equal(first.video.project.settings.width, 640);
  await assert.rejects(housekeeping(root, '0'.repeat(64)), /busy/);
  await assert.rejects(restoreArchive(root, '0'.repeat(64)), /busy/);
  await assert.rejects(
    importAsset(root, 'pending', 'audio', join(root, 'pending.wav')),
    /busy/,
  );
  await writeFile(
    shot,
    (await readFile(shot, 'utf8')).replace('Opening', 'Revision'),
  );
  const changed = await ready(first.generation);
  assert.notEqual(changed.sourceRevision, first.sourceRevision);
  assert.equal(changed.video.project.settings.width, 640);
  await writeFile(profile, JSON.stringify({ longEdge: 960, frameRate: 30 }));
  const resized = await ready(changed.generation);
  assert.equal(resized.video.project.settings.width, 960);
});
