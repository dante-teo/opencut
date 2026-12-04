import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { Snapshot } from '../../apps/preview-web/src/protocol.js';
import { fixtureDirectory } from '../fixture-paths.js';
import { command, ffmpeg } from './media-comparison.js';

async function thumbnailService(
  t: TestContext,
  file: string,
  id: string,
  env = process.env,
) {
  const child = spawn(
    process.execPath,
    [
      resolve('apps/cli/dist/index.js'),
      'preview',
      file,
      '--watch',
      '--ui',
      '--no-open',
      '--json',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], env },
  );
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGTERM');
    await closed;
  });
  let diagnostic = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    diagnostic += chunk;
  });
  const lines = createInterface({ input: child.stdout });
  const signal = AbortSignal.timeout(20_000);
  const [line] = await Promise.race([
    once(lines, 'line', { signal }),
    closed.then(() => {
      throw new Error(diagnostic);
    }),
  ]);
  const { url } = JSON.parse(line);
  for (;;) {
    const snapshot = (await (
      await fetch(url + 'snapshot', { signal })
    ).json()) as Snapshot;
    assert.equal(snapshot.error, null, diagnostic);
    const current = snapshot.candidate ?? snapshot.lastGood;
    if (current?.timeline.tracks[0]?.items[0]?.hasThumbnails)
      return `${url}thumbnail/${current.generation}/${encodeURIComponent(id)}/1`;
    await delay(50, undefined, { signal });
  }
}

test(
  'Live Preview finds the covering thumbnail in a negative-origin VFR gap',
  { timeout: 30_000 },
  async (t) => {
    await mkdir(fixtureDirectory, { recursive: true });
    const directory = await mkdtemp(
      join(fixtureDirectory, 'live-vfr-thumbnail-'),
    );
    t.after(() => rm(directory, { recursive: true, force: true }));
    ffmpeg([
      '-f',
      'lavfi',
      '-i',
      'color=red:s=128x72:r=24:d=4',
      '-copyts',
      '-vf',
      'drawbox=color=blue:t=fill:enable=gte(t\\,2),select=not(between(n\\,8\\,45)),setpts=PTS-2/TB',
      '-fps_mode',
      'passthrough',
      '-threads',
      '1',
      '-g',
      '1',
      '-bf',
      '0',
      '-c:v',
      'libx264',
      '-avoid_negative_ts',
      'disabled',
      '-mpegts_copyts',
      '1',
      join(directory, 'input.ts'),
    ]);
    const file = join(directory, 'edit.video.ts');
    await writeFile(
      file,
      'export default ' +
        JSON.stringify({
          canvas: { width: 128, height: 72, frameRate: 24, durationFrames: 12 },
          assets: {
            gap: {
              kind: 'image',
              path: 'input.ts',
              freezeFrame: { numerator: 3, denominator: 2 },
            },
          },
          tracks: [
            {
              type: 'video',
              clips: [{ id: 'gap-hold', asset: 'gap', at: 0, duration: 12 }],
            },
          ],
        }),
    );
    const url = await thumbnailService(t, file, 'clip:gap-hold');
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 200);
    const rgb = ffmpeg(
      [
        '-i',
        'pipe:0',
        '-vf',
        'scale=1:1',
        '-pix_fmt',
        'rgb24',
        '-f',
        'rawvideo',
        'pipe:1',
      ],
      Buffer.from(await response.arrayBuffer()),
    );
    assert.ok(
      rgb[0]! > 230 && rgb[1]! < 30 && rgb[2]! < 30,
      `Expected red before the gap, got ${[...rgb]}.`,
    );
  },
);

test(
  'Live Preview shares a presentation probe for nearby source thumbnails',
  { timeout: 30_000 },
  async (t) => {
    await mkdir(fixtureDirectory, { recursive: true });
    const directory = await mkdtemp(
      join(fixtureDirectory, 'live-thumbnail-index-'),
    );
    t.after(() => rm(directory, { recursive: true, force: true }));
    ffmpeg([
      '-f',
      'lavfi',
      '-i',
      'color=red:s=128x72:r=24:d=2',
      '-vf',
      "drawbox=c=lime:t=fill:enable='between(n,8,17)',drawbox=c=blue:t=fill:enable='gte(n,18)'",
      '-g',
      '24',
      '-bf',
      '2',
      '-c:v',
      'libx264',
      join(directory, 'input.mp4'),
    ]);
    const file = join(directory, 'edit.video.ts');
    await writeFile(
      file,
      `export default {
    canvas: {width: 128, height: 72, frameRate: 24, durationFrames: 24},
    assets: {video: {kind: 'video', path: 'input.mp4'}},
    tracks: [{type: 'video', clips: [{id: 'shot', asset: 'video', at: 0, sourceOut: 24}]}]
  };`,
    );
    const { stdout } = await promisify(execFile)('which', ['ffprobe']);
    const probes = join(directory, 'probes');
    await writeFile(probes, '');
    await writeFile(
      join(directory, 'ffprobe'),
      `#!/bin/sh
for argument do
  if [ "$argument" = -read_intervals ]; then
    printf 'probe\\n' >> "$OPENCUT_TEST_THUMBNAIL_PROBES"
    break
  fi
done
exec "$OPENCUT_TEST_FFPROBE" "$@"
`,
      { mode: 0o755 },
    );
    const url = await thumbnailService(t, file, 'clip:shot', {
      ...process.env,
      PATH: [directory, process.env.PATH ?? ''].join(delimiter),
      OPENCUT_TEST_THUMBNAIL_PROBES: probes,
      OPENCUT_TEST_FFPROBE: stdout.trim(),
    });
    const expectedChannel = [0, 1, 2];
    await Promise.all(
      [2, 0, 1].map(async (slot) => {
        const response = await fetch(url.replace(/\/1$/, `/${slot}`), {
          signal: AbortSignal.timeout(10_000),
        });
        assert.equal(response.status, 200);
        const rgb = ffmpeg(
          [
            '-i',
            'pipe:0',
            '-vf',
            'scale=1:1',
            '-pix_fmt',
            'rgb24',
            '-f',
            'rawvideo',
            'pipe:1',
          ],
          Buffer.from(await response.arrayBuffer()),
        );
        for (const [channel, value] of rgb.entries())
          assert.ok(
            channel === expectedChannel[slot] ? value > 230 : value < 30,
            `Slot ${slot} was [${[...rgb]}].`,
          );
      }),
    );
    assert.equal(await readFile(probes, 'utf8'), 'probe\n');

    const base = url.slice(0, url.indexOf('thumbnail/'));
    const signal = AbortSignal.timeout(10_000);
    for (;;) {
      const snapshot = (await (
        await fetch(base + 'snapshot', { signal })
      ).json()) as Snapshot;
      assert.equal(snapshot.error, null);
      const full = snapshot.candidate?.full ?? snapshot.lastGood?.full;
      if (!full) {
        await delay(50, undefined, { signal });
        continue;
      }
      const response = await fetch(base + 'media/' + full.resource, { signal });
      assert.equal(response.status, 200);
      const rgb = ffmpeg(
        [
          '-i',
          'pipe:0',
          '-vf',
          'scale=1:1',
          '-pix_fmt',
          'rgb24',
          '-f',
          'rawvideo',
          'pipe:1',
        ],
        Buffer.from(await response.arrayBuffer()),
      );
      assert.equal(rgb.length, 24 * 3);
      assert.ok(rgb[0]! > 230 && rgb[1]! < 30 && rgb[2]! < 30);
      break;
    }
  },
);

test(
  'Live Preview shares a snapshot for hard-linked aliases and pins distinct files separately',
  {
    timeout: 30_000,
  },
  async (t) => {
    await mkdir(fixtureDirectory, { recursive: true });
    const directory = await mkdtemp(
      join(fixtureDirectory, 'live-source-alias-'),
    );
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
      path('plate.mp4'),
    ]);
    await link(path('plate.mp4'), path('alias.mp4'));
    await copyFile(path('plate.mp4'), path('other.mp4'));
    const file = path('edit.video.ts');
    await writeFile(
      file,
      `export default {
    canvas: {width: 128, height: 72, frameRate: 24, durationFrames: 24},
    assets: {
      plate: {kind: 'video', path: 'plate.mp4'},
      alias: {kind: 'video', path: 'alias.mp4'},
      other: {kind: 'video', path: 'other.mp4'}
    },
    tracks: [{type: 'video', clips: [
      {id: 'first', asset: 'plate', at: 0, sourceOut: 8},
      {id: 'linked', asset: 'alias', at: 8, sourceOut: 8},
      {id: 'distinct', asset: 'other', at: 16, sourceOut: 8}
    ]}]
  };`,
    );
    const url = await thumbnailService(t, file, 'clip:linked', {
      ...process.env,
      TMPDIR: directory,
    });
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 200);
    const jpeg = Buffer.from(await response.arrayBuffer());
    assert.deepEqual([...jpeg.subarray(0, 2)], [0xff, 0xd8]);
    const sessions = (await readdir(directory)).filter((name) =>
      name.startsWith('opencut-live-'),
    );
    assert.equal(sessions.length, 1);
    const snapshots = await readdir(
      join(directory, sessions[0]!, 'adapter', 'sources'),
    );
    assert.equal(snapshots.filter((name) => name.endsWith('.mp4')).length, 2);
  },
);

test(
  'a Linux thumbnail codec stops when the preview service is killed',
  {
    skip: process.platform !== 'linux',
    timeout: 30_000,
  },
  async (t) => {
    await mkdir(fixtureDirectory, { recursive: true });
    const directory = await mkdtemp(
      join(fixtureDirectory, 'live-codec-owner-'),
    );
    t.after(() => rm(directory, { recursive: true, force: true }));
    ffmpeg([
      '-f',
      'lavfi',
      '-i',
      'color=red:s=96x64',
      '-frames:v',
      '1',
      '-threads',
      '1',
      join(directory, 'input.png'),
    ]);
    const file = join(directory, 'edit.video.ts');
    await writeFile(
      file,
      `export default {
    canvas: {width: 96, height: 64, frameRate: 24, durationFrames: 4},
    assets: {still: {kind: 'image', path: 'input.png'}},
    tracks: [{type: 'video', clips: [{id: 'first', asset: 'still', at: 0, duration: 4}]}]
  };`,
    );
    const { stdout } = await promisify(execFile)('which', ['ffmpeg']);
    const marker = join(directory, 'decoder');
    await writeFile(
      join(directory, 'ffmpeg'),
      `#!/bin/sh
for argument do
  if [ "$argument" = mjpeg ]; then
    printf '%s %s\\n' "$$" "$PPID" > "$OPENCUT_THUMBNAIL_TEST_PID"
    exec sleep 20
  fi
done
exec "$OPENCUT_THUMBNAIL_TEST_FFMPEG" "$@"
`,
      { mode: 0o755 },
    );
    const url = await thumbnailService(t, file, 'clip:first', {
      ...process.env,
      PATH: [directory, process.env.PATH ?? ''].join(delimiter),
      TMPDIR: directory,
      OPENCUT_THUMBNAIL_TEST_PID: marker,
      OPENCUT_THUMBNAIL_TEST_FFMPEG: stdout.trim(),
    });
    const response = fetch(url, { signal: AbortSignal.timeout(10_000) }).catch(
      () => undefined,
    );
    const stop = AbortSignal.timeout(5_000);
    let ids = '';
    while (!ids.endsWith('\n')) {
      await delay(20, undefined, { signal: stop });
      ids = await readFile(marker, 'utf8').catch(() => '');
    }
    const [codec, owner] = ids.trim().split(' ').map(Number);
    assert.ok(codec && owner && owner !== process.pid);
    const running = async () => {
      const status = await readFile(`/proc/${codec}/stat`, 'utf8').catch(
        () => '',
      );
      const state = status[status.lastIndexOf(') ') + 2];
      return state !== undefined && state !== 'Z';
    };
    try {
      assert.equal(await running(), true);
      process.kill(owner, 'SIGKILL');
      const reaped = AbortSignal.timeout(2_000);
      while (await running()) await delay(30, undefined, { signal: reaped });
      assert.equal(await response, undefined);
    } finally {
      if (await running()) process.kill(codec, 'SIGKILL');
    }
  },
);

function liveAdapter(
  t: TestContext,
  directory: string,
  file: string,
  renderBudget: number,
  sourceBudget: number,
) {
  const cacheDirectory = join(directory, 'recipes');
  const child = spawn(
    process.execPath,
    [
      resolve('apps/cli/dist/live-adapter.js'),
      JSON.stringify({
        file,
        watchFiles: [],
        values: {},
        size: 96,
        quality: 'fast',
        processing: { cacheDirectory },
      }),
      directory,
    ],
    {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: {
        ...process.env,
        TMPDIR: directory,
        OPENCUT_LIVE_SOURCE_BYTES: String(sourceBudget),
        OPENCUT_LIVE_RENDER_BYTES: String(renderBudget),
      },
    },
  );
  const closed = once(child, 'close');
  t.after(async () => {
    child.stdin.end();
    await closed;
  });
  const replies = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  type Reply = {
    requestId: number;
    event: 'input' | 'done' | 'error';
    message?: string;
    result?: { width?: number; height?: number };
  };
  let requestId = 0;
  async function replyTo(op: string, start = 0, end = 0) {
    const id = ++requestId;
    child.stdin.write(
      JSON.stringify({
        protocol: 1,
        requestId: id,
        generation: 1,
        op,
        start,
        end,
      }) + '\n',
    );
    for (;;) {
      const reply = await replies.next();
      assert.ok(!reply.done, 'Live Preview adapter closed before replying');
      const value = JSON.parse(reply.value) as Reply;
      assert.equal(value.requestId, id);
      if (value.event === 'input') continue;
      return value;
    }
  }

  return { cacheDirectory, replyTo };
}

test(
  'Live Preview renders stills, windows, and full playback from the same budgeted source snapshot',
  { timeout: 30_000 },
  async (t) => {
    await mkdir(fixtureDirectory, { recursive: true });
    const directory = await mkdtemp(join(fixtureDirectory, 'live-pinned-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const source = join(directory, 'source.mp4');
    ffmpeg([
      '-f',
      'lavfi',
      '-i',
      'color=red:size=96x64:rate=12:d=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      source,
    ]);
    // Keep the fixture cheap to encode while exceeding the per-render disk limit.
    const renderBudget = 4 * 1024 * 1024;
    await truncate(source, renderBudget * 2);
    const file = join(directory, 'edit.video.ts');
    const definition = {
      canvas: { width: 96, height: 64, frameRate: 12, durationFrames: 24 },
      assets: { input: { kind: 'video', path: 'source.mp4' } },
      tracks: [
        { type: 'video', clips: [{ asset: 'input', at: 0, sourceOut: 24 }] },
      ],
    };
    await writeFile(file, 'export default ' + JSON.stringify(definition));
    const { replyTo } = liveAdapter(
      t,
      directory,
      file,
      renderBudget,
      renderBudget * 4,
    );
    for (const op of ['evaluate', 'resolve']) {
      const reply = await replyTo(op);
      assert.equal(reply.event, 'done', reply.message);
    }
    // Changing the authored path cannot affect the already-resolved revision.
    await rm(source);
    for (const [op, start, end, extension] of [
      ['frame', 9, 10, 'png'],
      ['window', 10, 14, 'mp4'],
      ['full', 0, 24, 'mp4'],
    ] as const) {
      const reply = await replyTo(op, start, end);
      assert.equal(reply.event, 'done', reply.message);
      const output = reply.result;
      assert.deepEqual([output?.width, output?.height], [96, 64]);
      const info = await stat(
        join(directory, 'media-' + reply.requestId + '.' + extension),
      );
      assert.ok(info.size > 0 && info.size < renderBudget);
    }
  },
);

test(
  'Live Preview bounds recipe writes during revision resolution',
  { timeout: 20_000 },
  async (t) => {
    if (
      !command('ffmpeg', ['-hide_banner', '-h', 'full']).includes(
        'filter_buffered_frames',
      )
    ) {
      t.skip(
        'This FFmpeg lacks the filter buffer limit required by software recipes.',
      );
      return;
    }
    await mkdir(fixtureDirectory, { recursive: true });
    const directory = await mkdtemp(
      join(fixtureDirectory, 'live-recipe-budget-'),
    );
    t.after(() => rm(directory, { recursive: true, force: true }));
    ffmpeg([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=128x96:r=12:d=2',
      '-c:v',
      'libx264',
      join(directory, 'source.mp4'),
    ]);
    const file = join(directory, 'edit.video.ts');
    await writeFile(
      file,
      `export default {
    canvas: { width: 96, height: 64, frameRate: 12, durationFrames: 24 },
    assets: { input: { kind: 'video', path: 'source.mp4', recipe: [{ type: 'resize', width: 96, height: 64 }] } },
    tracks: [{ type: 'video', clips: [{ asset: 'input', at: 0, sourceOut: 24 }] }],
  };`,
    );
    const { replyTo, cacheDirectory } = liveAdapter(
      t,
      directory,
      file,
      1024,
      32 * 1024 * 1024,
    );
    const declared = await replyTo('evaluate');
    assert.equal(declared.event, 'done', declared.message);
    const resolved = await replyTo('resolve');
    assert.equal(resolved.event, 'error', JSON.stringify(resolved));
    assert.match(resolved.message ?? '', /temporary disk budget/i);
    assert.deepEqual(
      (await readdir(cacheDirectory)).filter(
        (name) => !name.startsWith('.lock-'),
      ),
      [],
    );
    assert.equal((await replyTo('release')).event, 'done');
    assert.ok(
      !(await readdir(directory, { recursive: true })).some((name) =>
        name.startsWith('adapter/sources/'),
      ),
    );
  },
);
