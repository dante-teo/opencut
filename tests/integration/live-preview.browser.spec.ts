import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  stat,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium, webkit } from 'playwright-core';
import type { Page } from 'playwright-core';
import type { Snapshot } from '../../apps/preview-web/src/protocol.js';
import { fixtureDirectory } from '../fixture-paths.js';

const run = promisify(execFile);
const cli = resolve(process.env.OPENCUT_LIVE_CLI ?? 'apps/cli/dist/index.js');
const liveFrame = '#picture img[data-generation]';
const liveVideo = '#picture video[data-generation]';

async function usage(pid: number, scratch: string) {
  const [processes, entries] = await Promise.all([
    run('/bin/ps', ['-axo', 'pid=,ppid=,rss=']),
    readdir(scratch, { recursive: true, withFileTypes: true }),
  ]);
  const children = processes.stdout
    .trim()
    .split('\n')
    .map((entry) => entry.trim().split(/\s+/).map(Number));
  const visited = new Set<number>();
  const pending = [pid];
  let rss = 0;
  while (pending.length) {
    const parent = pending.pop()!;
    if (visited.has(parent)) continue;
    visited.add(parent);
    for (const [candidate, owner, memory] of children) {
      if (candidate === parent) rss += memory ?? 0;
      if (owner === parent && candidate) pending.push(candidate);
    }
  }
  const sizes = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map((entry) =>
        stat(join(entry.parentPath, entry.name)).then(
          (file) => file.size,
          () => 0,
        ),
      ),
  );
  return {
    rss: rss * 1024,
    scratch: sizes.reduce((total, bytes) => total + bytes, 0),
  };
}

async function presented(page: Page, generation: number, kind = liveFrame) {
  const item = page.locator(kind + '[data-generation="' + generation + '"]');
  await item.waitFor({ timeout: 30_000 });
  return item;
}

test(
  'packaged Live Preview streams real media, saves and recovers per tab',
  {
    timeout: 240_000,
  },
  async (t) => {
    await mkdir(fixtureDirectory, { recursive: true });
    const directory = await mkdtemp(join(fixtureDirectory, 'live-preview-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = join(directory, 'edit.video.ts');
    const source = join(directory, 'source.mp4');
    const ffmpeg = process.env.FFMPEG_PATH ?? 'ffmpeg';
    const rate = '30000/1001';
    await run(
      ffmpeg,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=1920x1080:rate=' + rate,
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=330:sample_rate=48000',
        '-t',
        '60',
        '-threads',
        '4',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        source,
      ],
      { timeout: 40_000 },
    );
    const caption = join(directory, 'caption.txt');
    const helper = join(directory, 'title.ts');
    const evals = join(directory, 'evaluations.txt');
    await writeFile(helper, 'export const name = "Review project";\n');
    await writeFile(caption, 'First caption');
    await writeFile(
      join(directory, 'mark.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="#6ccb82"/></svg>',
    );
    const definition = {
      canvas: {
        width: 1920,
        height: 1080,
        frameRate: { numerator: 30000, denominator: 1001 },
        durationFrames: 1700,
      },
      assets: {
        movie: { kind: 'video', path: 'source.mp4' },
        mark: { kind: 'graphic', renderer: 'svg', path: 'mark.svg' },
      },
      tracks: [
        {
          id: 'video',
          name: 'Picture',
          type: 'video',
          clips: [{ id: 'picture', asset: 'movie', at: 0, sourceOut: 1700 }],
        },
        {
          id: 'graphics',
          name: 'Graphics',
          type: 'video',
          clips: [
            {
              id: 'logo',
              asset: 'mark',
              at: 5,
              duration: 22,
              visual: { scale: 0.3, x: 200 },
            },
          ],
        },
        { id: 'audio', name: 'Sound', type: 'audio', clips: [] },
      ],
      subtitles: {
        style: { fontSize: 78 },
        cues: [
          {
            id: 'intro',
            start: { numerator: 0, denominator: 1 },
            end: { numerator: 8, denominator: 1 },
            text: 'Placeholder',
          },
        ],
      },
      markers: [{ id: 'note', frame: 60, name: 'Review' }],
    };
    const script = [
      'import { appendFileSync, readFileSync } from "node:fs";',
      'import { name } from "./title.ts";',
      'appendFileSync(new URL("./evaluations.txt", import.meta.url), "evaluated\\n");',
      'const definition = ' + JSON.stringify(definition) + ';',
      'definition.subtitles.cues[0].text = readFileSync(new URL("./caption.txt", import.meta.url), "utf8");',
      'export default { ...definition, name };',
    ].join('\n');
    await writeFile(file, script);
    const scratch = join(directory, 'temporary');
    await mkdir(scratch);
    const child = spawn(
      process.execPath,
      [
        cli,
        'preview',
        file,
        '--watch',
        '--ui',
        '--no-open',
        '--watch-file',
        'caption.txt',
        '--size',
        '640',
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, OPENCUT_LIVE_TIMINGS: '1', TMPDIR: scratch },
      },
    );
    const exited = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    });
    const peak = { rss: 0, scratch: 0 };
    let sampling = false;
    if (process.env.OPENCUT_LIVE_BENCHMARK === '1' && child.pid) {
      const pid = child.pid;
      const interval = setInterval(() => {
        if (sampling) return;
        sampling = true;
        void usage(pid, scratch)
          .then((sample) => {
            peak.rss = Math.max(peak.rss, sample.rss);
            peak.scratch = Math.max(peak.scratch, sample.scratch);
          })
          .catch(() => {})
          .finally(() => {
            sampling = false;
          });
      }, 400);
      t.after(() => clearInterval(interval));
    }
    let diagnostics = '';
    child.stderr.on('data', (chunk: Buffer) => {
      diagnostics += chunk.toString();
    });
    let stdout = '';
    const base = await Promise.race([
      new Promise<string>((done) =>
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString();
          const address = /http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]+\/\n/.exec(
            stdout,
          )?.[0];
          if (address) done(address.trim());
        }),
      ),
      exited.then(() => {
        throw new Error('Live Preview stopped before opening:\n' + diagnostics);
      }),
    ]);
    const origin = new URL(base).origin;
    const snapshot = async () =>
      (await fetch(base + 'snapshot')).json() as Promise<Snapshot>;
    async function until(predicate: (value: Snapshot) => boolean) {
      const expires = Date.now() + 45_000;
      for (;;) {
        const latest = await snapshot();
        if (predicate(latest)) return latest;
        if (Date.now() > expires)
          assert.fail(
            'Expected preview state. Last snapshot:\n' +
              JSON.stringify(latest) +
              '\n' +
              diagnostics,
          );
        await delay(40);
      }
    }
    assert.equal((await fetch(origin + '/')).status, 404);
    assert.equal(
      (
        await fetch(base + 'snapshot', {
          headers: { Origin: 'https://example.com' },
        })
      ).status,
      403,
    );
    const chosen = process.env.OPENCUT_LIVE_BROWSER ?? 'chromium';
    const executablePath = process.env.OPENCUT_LIVE_BROWSER_PATH;
    const browser = await (chosen === 'webkit' ? webkit : chromium).launch(
      executablePath ? { executablePath } : {},
    );
    t.after(() => browser.close());
    const one = await browser.newPage({
      viewport: { width: 1100, height: 800 },
    });
    const faults: string[] = [];
    one.on('pageerror', (error) => faults.push(error.message));
    await one.goto(base);
    const initial = (await until((value) => Boolean(value.candidate?.revision)))
      .candidate!;
    const initialFrame = await presented(one, initial.generation);
    assert.equal(await initialFrame.getAttribute('data-frame'), '0');
    assert.equal(
      await one
        .locator('#picture img[data-generation]')
        .evaluate((node) => (node as HTMLImageElement).naturalWidth),
      640,
    );
    assert.equal(
      await one.locator('[data-track="video"] .label').textContent(),
      'Picture',
    );
    assert.equal(
      await one.locator('[data-item="subtitle:intro"]').textContent(),
      'First caption',
    );
    assert.equal(await one.locator('.marker span').textContent(), 'Review');

    await one.getByRole('button', { name: 'Next frame' }).click();
    await one.waitForSelector(liveFrame + '[data-frame="1"]');
    assert.equal((await readFile(evals, 'utf8')).trim().split('\n').length, 1);
    const oldFrame = await one.locator(liveFrame).getAttribute('src');
    assert.ok(oldFrame);
    const png = await fetch(base + oldFrame);
    assert.equal(png.headers.get('content-type'), 'image/png');
    assert.ok((await png.arrayBuffer()).byteLength > 500);

    const changedAt = performance.now();
    await writeFile(caption, 'Caption updated while paused');
    const candidate = (
      await until(
        (value) =>
          value.candidate?.generation !== initial.generation &&
          value.candidate?.diff.items.some(
            (item) => item.id === 'subtitle:intro',
          ) === true,
      )
    ).candidate!;
    const declaredMs = performance.now() - changedAt;
    await presented(one, candidate.generation);
    const frameMs = performance.now() - changedAt;
    t.diagnostic(
      'Paused save to candidate ' +
        Math.round(declaredMs) +
        ' ms, to visible PNG ' +
        Math.round(frameMs) +
        ' ms',
    );
    assert.equal(await one.locator(liveFrame).getAttribute('data-frame'), '1');
    assert.equal(
      await one.locator('[data-item="subtitle:intro"]').textContent(),
      'Caption updated while paused',
    );
    assert.equal((await readFile(evals, 'utf8')).trim().split('\n').length, 2);

    const second = await browser.newPage();
    await second.goto(base);
    await presented(second, candidate.generation);
    await second.getByRole('button', { name: 'Play', exact: true }).click();
    const before = await presented(second, candidate.generation, liveVideo);
    await second.waitForFunction(() => {
      const clip = document.querySelector<HTMLVideoElement>(
        'video[data-generation]',
      );
      return clip && !clip.paused && clip.currentTime > 0.25;
    });
    const oldVideo = await before.getAttribute('src');
    assert.ok(oldVideo);
    const ranged = await fetch(base + oldVideo, {
      headers: { Range: 'bytes=0-31' },
    });
    assert.equal(ranged.status, 206);
    assert.equal((await ranged.arrayBuffer()).byteLength, 32);
    assert.match(
      ranged.headers.get('content-range') ?? '',
      /^bytes 0-31\/[0-9]+$/,
    );

    await rename(source, source + '.missing');
    const broken = await until((value) => Boolean(value.error));
    assert.equal(broken.lastGood?.generation, candidate.generation);
    await one.locator('#error').waitFor();
    assert.equal(
      await one.locator(liveFrame).getAttribute('data-generation'),
      String(candidate.generation),
    );
    assert.equal(
      (await fetch(base + oldVideo, { headers: { Range: 'bytes=0-1' } }))
        .status,
      206,
    );
    await rename(source + '.missing', source);

    await writeFile(file, 'export default {\n');
    await until(
      (value) => value.generation > broken.generation && Boolean(value.error),
    );
    const save = join(directory, 'atomic-save');
    await writeFile(
      save,
      script
        .replace('"at":5', '"at":14')
        .replace('"durationFrames":1700', '"durationFrames":1650')
        .replace('"sourceOut":1700', '"sourceOut":1650'),
    );
    await rename(save, file);
    const final = (
      await until(
        (value) =>
          value.candidate?.timeline.frameCount === 1650 &&
          Boolean(value.candidate?.revision),
      )
    ).candidate!;
    assert.equal(
      final.diff.items.find((change) => change.id === 'clip:logo')?.kind,
      'moved',
    );
    await presented(one, final.generation);
    await presented(second, final.generation, liveVideo);
    assert.equal(
      await second.locator('video[data-generation]:not([data-staged])').count(),
      1,
    );
    assert.equal(await one.locator(liveFrame).getAttribute('data-frame'), '1');

    await appendFile(
      helper,
      '\n// A saved comment does not change the rendered plan.\n',
    );
    const noop = (
      await until(
        (value) =>
          value.generation > final.generation &&
          Boolean(value.candidate?.revision),
      )
    ).candidate!;
    assert.equal(noop.revision, final.revision);
    assert.equal(noop.diff.items.length, 0);
    await presented(one, noop.generation);
    await second.reload();
    await presented(second, noop.generation);
    const full = await until((value) => Boolean(value.candidate?.full));
    assert.equal(full.candidate?.full?.end, 1650);
    assert.equal(full.candidate?.full?.start, 0);

    await copyFile(caption, caption + '.new');
    await writeFile(caption + '.new', 'Final line');
    await rename(caption + '.new', caption);
    await until(
      (value) =>
        value.generation > noop.generation &&
        Boolean(value.candidate?.revision),
    );
    if (process.env.OPENCUT_LIVE_BENCHMARK === '1') {
      await second.close();
      const metrics = {
        structure: [] as number[],
        picture: [] as number[],
        window: [] as number[],
      };
      for (let sample = 0; sample < 20; sample++) {
        const label = 'Benchmark caption ' + sample;
        const started = performance.now();
        await writeFile(caption, label);
        await one.waitForFunction(
          (line) =>
            [...document.querySelectorAll('[data-item="subtitle:intro"]')].some(
              (element) => element.textContent === line,
            ),
          label,
        );
        metrics.structure.push(performance.now() - started);
        const current = (
          await until(
            (value) =>
              Boolean(value.candidate?.revision) &&
              value.candidate?.timeline.tracks.some((track) =>
                track.items.some(
                  (item) =>
                    item.id === 'subtitle:intro' && item.label === label,
                ),
              ) === true,
          )
        ).candidate!;
        await presented(one, current.generation);
        metrics.picture.push(performance.now() - started);
        await one.evaluate(async (generation) => {
          const clientId = crypto.randomUUID();
          const response = await fetch('preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              protocol: 1,
              clientId,
              requestId: 1,
              generation,
              kind: 'window',
              frame: 1,
            }),
            signal: AbortSignal.timeout(20_000),
          });
          if (!response.ok) throw new Error(await response.text());
          const media = (await response.json()) as { resource: string };
          const element = document.createElement('video');
          element.muted = true;
          element.preload = 'auto';
          try {
            const decoded = new Promise<void>((resolve, reject) => {
              element.oncanplay = () => resolve();
              element.onerror = () =>
                reject(
                  new Error('Could not decode the measured preview window.'),
                );
              AbortSignal.timeout(20_000).addEventListener(
                'abort',
                () =>
                  reject(new Error('Measured preview window did not buffer.')),
                { once: true },
              );
            });
            element.src = 'media/' + media.resource;
            await decoded;
          } finally {
            element.removeAttribute('src');
            element.load();
            await fetch('lease', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ protocol: 1, clientId, close: true }),
            });
          }
        }, current.generation);
        metrics.window.push(performance.now() - started);
      }
      const p95 = (values: number[]) =>
        Math.round(
          values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!,
        );
      t.diagnostic(
        '20 warm saves p95 (ms) ' +
          JSON.stringify({
            structure: p95(metrics.structure),
            visibleFrame: p95(metrics.picture),
            playableWindow: p95(metrics.window),
            peakProcessTreeMiB: Math.round(peak.rss / 1024 ** 2),
            peakTemporaryMiB: Math.round(peak.scratch / 1024 ** 2),
          }),
      );
    }
    assert.deepEqual(faults, []);
    t.diagnostic(diagnostics.trim());

    child.kill('SIGINT');
    const [code] = await exited;
    assert.equal(code, 130);
    await assert.rejects(fetch(base + 'snapshot'));
    assert.deepEqual(await readdir(scratch), []);
  },
);
