import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  rm,
  stat,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fixtureDirectory } from '../fixture-paths.js';

test(
  'Live Preview renders stills, windows, and full playback from the same budgeted source snapshot',
  {
    timeout: 30_000,
  },
  async (t) => {
    await mkdir(fixtureDirectory, { recursive: true });
    const directory = await mkdtemp(join(fixtureDirectory, 'live-pinned-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const source = join(directory, 'source.mp4');
    await promisify(execFile)(process.env.FFMPEG_PATH ?? 'ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=red:size=96x64:rate=12',
      '-t',
      '2',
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
          processing: {},
        }),
        directory,
      ],
      {
        stdio: ['pipe', 'pipe', 'inherit'],
        env: {
          ...process.env,
          TMPDIR: directory,
          OPENCUT_LIVE_SOURCE_BYTES: String(renderBudget * 4),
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
    async function request(op: string, start = 0, end = 0) {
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
        assert.equal(value.event, 'done', value.message);
        return value.result;
      }
    }

    await request('evaluate');
    await request('resolve');
    // Changing the authored path cannot affect the already-resolved revision.
    await rm(source);
    for (const [op, start, end, extension] of [
      ['frame', 9, 10, 'png'],
      ['window', 10, 14, 'mp4'],
      ['full', 0, 24, 'mp4'],
    ] as const) {
      const output = await request(op, start, end);
      assert.deepEqual([output?.width, output?.height], [96, 64]);
      const info = await stat(
        join(directory, 'media-' + requestId + '.' + extension),
      );
      assert.ok(info.size > 0 && info.size < renderBudget);
    }
  },
);
