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
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { Snapshot } from '../../apps/preview-web/src/protocol.js';
import { fixtureDirectory } from '../fixture-paths.js';
import { ffmpeg } from './media-comparison.js';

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
      { stdio: ['ignore', 'pipe', 'pipe'] },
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
      if (current?.timeline.tracks[0]?.items[0]?.hasThumbnails) {
        const response = await fetch(
          `${url}thumbnail/${current.generation}/clip%3Agap-hold/1`,
          { signal },
        );
        assert.equal(response.status, 200, diagnostic);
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
        break;
      }
      await delay(50, undefined, { signal });
    }
  },
);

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
