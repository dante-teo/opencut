/* global window, document */
import assert from 'node:assert/strict';
import process from 'node:process';
import console from 'node:console';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
const speech = process.env.OPENCUT_LIVE_SPEECH === '1';
const dir = await mkdtemp('tests/live-cache-');
const file = join(dir, 'test.video.ts');
const sequence = (n, f) => Array.from({ length: n }, (_, i) => f(i));
async function save(caption = 'First', opacity = 1, extra = 0, volume = 0.1) {
  const durationFrames = 10800 + extra;
  const audio = (asset, at, sourceOut, volume) => ({
    asset,
    at,
    sourceOut,
    volume,
  });
  await writeFile(
    file,
    'export default ' +
      JSON.stringify({
        canvas: {
          width: 3840,
          height: 2160,
          frameRate: 60,
          durationFrames,
          backgroundColor: '#162238',
        },
        assets: {
          scene: {
            kind: 'graphic',
            renderer: 'react',
            width: speech ? 3840 : 640,
            height: speech ? 2160 : 360,
            path: 'Scene.tsx',
            durationFrames: 300,
          },
          ...Object.fromEntries(
            sequence(4, (i) => ['a' + i, { kind: 'audio', path: i + '.wav' }]),
          ),
        },
        tracks: [
          {
            type: 'video',
            clips: sequence(36, (i) => ({
              asset: 'scene',
              at: i * 300,
              sourceOut: 300,
              ...(i === 2 ? { visual: { opacity } } : {}),
            })),
          },
          {
            type: 'text',
            clips: sequence(36, (i) => ({
              at: i * 300,
              duration: 300,
              text: {
                content: i === 35 ? 'Outro' : 'Part ' + i,
                fontSize: 140,
              },
              keyframes: {
                opacity: [
                  {
                    time: { numerator: 0, denominator: 1 },
                    value: 0,
                    easing: 'linear',
                  },
                  {
                    time: { numerator: 1, denominator: 2 },
                    value: 1,
                    easing: 'ease-out',
                  },
                ],
              },
            })).concat(
              extra
                ? [{ at: 10800, duration: extra, text: { content: 'End' } }]
                : [],
            ),
          },
          ...sequence(2, (i) => ({
            type: 'audio',
            clips: sequence(18, (j) =>
              audio('a' + i, j * 600 + i * 300, 240, 0.2),
            ),
          })),
          {
            type: 'audio',
            clips: sequence(12, (i) => audio('a2', i * 900, 12, 0.15)),
          },
          { type: 'audio', clips: [audio('a3', 0, 10800, volume)] },
        ],
        subtitles: {
          style: { fontSize: 90 },
          cues: [
            {
              id: 'caption',
              text: caption,
              start: { numerator: 90, denominator: 1 },
              end: { numerator: 95, denominator: 1 },
            },
          ],
        },
      }),
  );
}
await writeFile(
  join(dir, 'Scene.tsx'),
  `import {useGraphicFrame} from '@opencut/graphics/react'
export default function Scene(){ const f=useGraphicFrame(); return <svg width="100%" height="100%" viewBox="0 0 640 360">{Array.from({length:20},(_,i)=><circle key={i} cx={32*i} cy={180+120*Math.sin(i+f/25)} r="14" fill="#ec8"/>)}</svg> }`,
);
for (let i = 0; i < 4; i++) {
  if (speech && i < 2) {
    const voice = join(dir, i + '.aiff');
    execFileSync('say', [
      '-r',
      i ? '180' : '150',
      '-o',
      voice,
      i
        ? 'Watch the circles rise with the rhythm.'
        : 'How does the motion change in this scene?',
    ]);
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-i',
      voice,
      '-af',
      'apad',
      '-t',
      '5',
      join(dir, i + '.wav'),
    ]);
    continue;
  }
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    speech && i === 3
      ? 'aevalsrc=0.12*sin(2*PI*110*t)+0.06*sin(2*PI*165*t)+0.08*sin(2*PI*220*t)*exp(-5*mod(t\\,0.5)):d=180'
      : 'sine=frequency=' +
        (220 + i * 110) +
        ':duration=' +
        (i === 3 ? 180 : 5),
    join(dir, i + '.wav'),
  ]);
}
await save();
const cacheRoot = await mkdtemp(join(tmpdir(), 'opencut-live-'));
const child = spawn(
  process.execPath,
  [
    process.env.OPENCUT_LIVE_CLI ?? 'apps/cli/dist/index.js',
    'preview',
    file,
    '--watch',
    '--ui',
    '--no-open',
    '--json',
    '--size',
    speech ? '320' : '640',
    '--fps',
    speech ? '15' : '30',
  ],
  {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, XDG_CACHE_HOME: cacheRoot },
  },
);
const exited = once(child, 'exit');
const browser = await chromium.launch();
try {
  const [line] = await once(createInterface({ input: child.stdout }), 'line');
  const { url, statusUrl } = JSON.parse(line);
  let start = Date.now(),
    peak = 0,
    cpu = 0,
    waits = 0;
  const page = await browser.newPage();
  await page.exposeFunction('stall', () => waits++);
  const waitDurations = [];
  await page.exposeFunction('resumed', (ms) => waitDurations.push(ms));
  await page.addInitScript(() => {
    const started = new WeakMap();
    document.addEventListener(
      'waiting',
      (e) => {
        if (!e.target.dataset.generation) return;
        started.set(e.target, window.performance.now());
        window.stall();
      },
      true,
    );
    document.addEventListener(
      'playing',
      (e) => {
        const start = started.get(e.target);
        if (start === undefined) return;
        started.delete(e.target);
        window.resumed(window.performance.now() - start);
      },
      true,
    );
  });
  await page.goto(url);
  let previousGeneration = 0;
  async function ready(g) {
    let last = -1,
      changed = 0;
    for (;;) {
      const s = await (await globalThis.fetch(statusUrl)).json();
      if (s.previewError || Date.now() - start > 900000)
        throw Error(JSON.stringify(s));
      const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,%cpu='], {
        encoding: 'utf8',
      })
        .trim()
        .split('\n')
        .map((r) => r.trim().split(/\s+/).map(Number));
      const ids = new Set([child.pid]);
      for (let n = 0; n < 10; n++)
        for (const [id, p] of rows) if (ids.has(p)) ids.add(id);
      const tree = rows.filter(([id]) => ids.has(id));
      peak = Math.max(
        peak,
        tree.reduce((a, r) => a + r[2], 0),
      );
      cpu = Math.max(
        cpu,
        tree.reduce((a, r) => a + r[3], 0),
      );
      // A file watcher may evaluate a save again before the full join.
      // Measure the first invalidation as well as the final ready generation.
      if (s.cache?.generation > previousGeneration)
        changed = Math.max(changed, s.cache.misses);
      const pct = s.cache?.percent;
      if (pct !== last) {
        console.log(g, Date.now() - start, pct);
        last = pct;
      }
      if (s.latestBuildGeneration > previousGeneration && s.playbackReady) {
        previousGeneration = s.latestBuildGeneration;
        if (!process.env.OPENCUT_LIVE_CLI) {
          assert.equal(s.cache.percent, 100);
          if (g === 2 || g === 3 || g === 4)
            assert.equal(changed, 1, JSON.stringify(s.cache));
        }
        console.log({
          g,
          ms: Date.now() - start,
          peak,
          cpu,
          waits,
          hits: s.cache?.hits,
          misses: s.cache?.misses,
        });
        return;
      }
      await delay(500);
    }
  }
  await ready(1);
  if (!process.env.OPENCUT_LIVE_CLI) {
    await page.locator('.progress-label', { hasText: '100%' }).waitFor();
    assert.match(
      await page.locator('.coverage').evaluate((n) => n.style.background),
      /gradient/,
    );
  }
  const play = page.locator('#play');
  const video = page.locator('#picture video[data-generation]');
  await play.click();
  await video.waitFor();
  await page.evaluate(() =>
    document.querySelectorAll('video').forEach((v) => (v.playbackRate = 4)),
  );
  async function watchUntil(seconds) {
    await page.waitForFunction(
      (s) =>
        document.querySelector('#picture video[data-generation]')
          ?.currentTime >= s,
      seconds,
      { timeout: 120000 },
    );
  }
  await watchUntil(60);
  await page.locator('#timeline').press('Home');
  await page.locator('#picture img[data-frame="0"]').waitFor();
  await play.click();
  await video.waitFor();
  await page.evaluate(() =>
    document.querySelectorAll('video').forEach((v) => (v.playbackRate = 4)),
  );
  await watchUntil(60);
  console.log({ replayWaits: waits });
  await play.click();
  if (process.env.OPENCUT_LIVE_CLI) {
    start = Date.now();
    await save('Second');
    await ready(2);
  } else
    for (const [i, args] of [
      ['Second'],
      ['Second', 0.4],
      ['Second', 0.4, 180],
      ['Second', 0.4, 180, 0.05],
    ].entries()) {
      if (i === 1) {
        await play.click();
        await video.waitFor();
        await video.evaluate((v) => {
          v.playbackRate = 1;
          v.currentTime = 90;
        });
        await watchUntil(90);
      }
      start = Date.now();
      await save(...args);
      await ready(i + 2);
      if (i === 1) {
        await page
          .locator(
            '#picture video[data-generation="' + previousGeneration + '"]',
          )
          .waitFor();
        await video.evaluate((v) => {
          if (v.paused) throw Error('Unexpected pause');
        });
        await play.click();
      }
    }
  if (!process.env.OPENCUT_LIVE_CLI) {
    await page.locator('#timeline').press('Home');
    await page.locator('#picture img[data-frame="0"]').waitFor();
    await play.click();
    await video.waitFor();
    await page.locator('#loop').click();
    const initialWaits = waits;
    const resumed = waitDurations.length;
    const streams = JSON.parse(
      execFileSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-show_entries',
          'stream=start_time,duration,nb_frames',
          '-of',
          'json',
          await video.evaluate((v) => v.currentSrc),
        ],
        { encoding: 'utf8' },
      ),
    ).streams;
    for (const stream of streams) {
      assert.equal(Number(stream.start_time), 0);
      assert.ok(Math.abs(Number(stream.duration) - 183) < 0.0011);
    }
    assert.equal(Number(streams[0].nb_frames), 183 * (speech ? 15 : 30));
    await page.evaluate(() =>
      document.querySelectorAll('video').forEach((v) => (v.playbackRate = 4)),
    );
    for (let i = 0; i < 2; i++) {
      await watchUntil(182);
      await page.waitForFunction(
        () =>
          document.querySelector('#picture video[data-generation]')
            ?.currentTime < 5,
        null,
        { timeout: 10000 },
      );
    }
    console.log({
      loopWaits: waits - initialWaits,
      loopWaitMs: waitDurations.slice(resumed),
      streams,
    });
    for (const position of [76, 14, 171, 3, 120]) {
      await video.evaluate((v, t) => (v.currentTime = t), position);
      await watchUntil(position);
    }
    const state = await (await globalThis.fetch(statusUrl)).json();
    assert.equal(state.playbackReady, true);
    assert.equal(state.cache.activeWorkers, 0);
    // Burst of saves while the player is moving. Only the last is required
    // to finish. A stale ready response must never satisfy the final check.
    for (const [index, label] of ['Third', 'Fourth', 'Fifth'].entries()) {
      await save(label, 0.4, 180, 0.05);
      await delay(350);
      if (index !== 2) await play.click();
    }
    await delay(500);
    start = Date.now();
    await ready(6);
    await page
      .locator('#picture [data-generation="' + previousGeneration + '"]')
      .waitFor();
    console.log('Latest generation displayed', previousGeneration);
  }
} finally {
  child.kill();
  await Promise.all([browser.close(), exited]);
  await rm(cacheRoot, { recursive: true, force: true });
  await rm(dir, { recursive: true, force: true });
}
