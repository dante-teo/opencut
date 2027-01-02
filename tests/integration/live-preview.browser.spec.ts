import { softwareEncoderEnv } from './software-encoder.js';
import { writeVideo } from './write-fixture.js';
import { fraction, testCanvas, testTrack } from '../fixture-values.js';
import {
  lavfi,
  rgbPipe,
  singleFrame,
  singleThreadH264,
  h264Yuv420,
  quietInput,
} from './media-args.js';
import assert from 'node:assert/strict';
import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFile,
  copyFile,
  mkdir,
  readFile,
  readdir,
  stat,
  symlink,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { availableParallelism, cpus, release } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium, webkit } from 'playwright-core';
import { consumer } from './svg-consumer.js';
import type { Page, Response as BrowserResponse, Route } from 'playwright-core';
import type { Snapshot, Version } from '../../apps/preview-web/src/protocol.js';
import { testDirectory, makeFixtureDirectory } from '../fixture-paths.js';
import { dragUntilScrub } from './scrub-drag.js';

async function beginScrub(page: Page, x: number, y: number) {
  await page.mouse.move(x, y);
  const capture = await page.evaluateHandle(() => {
    const timers: Window = window;
    const schedule = timers.setTimeout;
    timers.setTimeout = (handler, delay, ...args) =>
      delay === 85 ? 0 : schedule(handler, delay, ...args);
    let src = '';
    const observer = new MutationObserver(() => {
      src ||=
        document.querySelector<HTMLVideoElement>('video[data-scrub]')?.src ??
        '';
    });
    observer.observe(document, {
      subtree: true,
      attributes: true,
      attributeFilter: ['data-scrub'],
    });
    window.addEventListener(
      'pointerup',
      () => {
        timers.setTimeout = schedule;
        observer.disconnect();
      },
      { once: true, capture: true },
    );
    return () => src;
  });
  try {
    await page.mouse.down();
    return await dragUntilScrub(
      (offset) => page.mouse.move(x + offset, y),
      () => capture.evaluate((read) => read()),
    );
  } finally {
    await capture.dispose();
  }
}

const run = promisify(execFile);
const cli = resolve(process.env.OPENCUT_LIVE_CLI ?? 'apps/cli/dist/index.js');
const liveFrame = '#picture img[data-generation]';
const liveVideo = '#picture video[data-generation]';

async function launchBrowser(
  t: TestContext,
  engine: typeof chromium | typeof webkit = chromium,
) {
  const executablePath = process.env.OPENCUT_LIVE_BROWSER_PATH;
  const browser = await engine.launch(executablePath ? { executablePath } : {});
  t.after(() => browser.close());
  return browser;
}

function writePreviewTitle(file: string, content: string, duration = 15) {
  return writeVideo(file, {
    canvas: testCanvas(128, 72, 30, duration),
    tracks: [{ type: 'text', clips: [{ at: 0, duration, text: { content } }] }],
  });
}

function previewEvents(
  t: TestContext,
  child: ChildProcessWithoutNullStreams,
  directory?: string,
  stop = () => {
    child.kill();
  },
) {
  const exited = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const events = lines[Symbol.asyncIterator]();
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) stop();
    await exited;
    lines.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  async function readEvent() {
    const { value } = await events.next();
    assert.ok(value, stderr);
    return JSON.parse(value);
  }
  return { readEvent, exited, diagnostics: () => stderr };
}

async function openPreview(
  t: TestContext,
  file: string,
  directory: string | undefined,
  flags: string[] = [],
  env = process.env,
) {
  const child = spawn(
    process.execPath,
    [cli, 'preview', file, '--watch', '--ui', '--no-open', ...flags, '--json'],
    { env },
  );
  const { readEvent, diagnostics } = previewEvents(t, child, directory);
  const { url, statusUrl }: { url: string; statusUrl: string } =
    await readEvent();
  return { url, statusUrl, diagnostics };
}

function statusPoller(statusUrl: string, diagnostics: () => string) {
  return async (
    matches: (status: Awaited<ReturnType<Response['json']>>) => boolean,
  ) => {
    const expires = Date.now() + 15_000;
    for (;;) {
      const response = await fetch(statusUrl);
      assert.equal(response.status, 200);
      const state = await response.json();
      if (matches(state)) return state;
      assert.ok(
        Date.now() < expires,
        JSON.stringify(state) + '\n' + diagnostics(),
      );
      await delay(50);
    }
  };
}

process.env.OPENCUT_LIVE_DISK_BYTES ??= '0';

test(
  'restarts restore only intact sections and preserve the mix offset',
  { timeout: 60000 },
  async (t) => {
    const root = await testDirectory(t, 'live-restart-');
    const file = join(root, 'mix.sequence.ts'),
      cache = join(root, '.opencut', 'cache', 'live-v1');
    await writeFile(
      join(root, 'opencut.json'),
      JSON.stringify({ name: 'Live' }),
    );
    await run('ffmpeg', [
      '-v',
      'error',
      ...lavfi(
        "sine=duration=12:sample_rate=48000,volume=enable='not(between(t,5,10))':volume=0",
      ),
      join(root, 'tone.wav'),
    ]);
    async function save(content: string) {
      await writeVideo(file, {
        canvas: testCanvas(640, 360, 30, 360),
        assets: { tone: { kind: 'audio', path: 'tone.wav' } },
        tracks: [
          testTrack('text', {
            at: 150,
            duration: 150,
            text: { content, fontSize: 40 },
          }),
          testTrack('audio', { asset: 'tone', at: 0, sourceOut: 360 }),
        ],
      });
    }
    async function launch(expected: number) {
      const child = spawn(
        process.execPath,
        [
          cli,
          'preview',
          file,
          '--watch',
          '--ui',
          '--no-open',
          '--json',
          '--size',
          '320',
        ],
        {
          env: {
            ...process.env,
            XDG_CACHE_HOME: resolve(root),
            OPENCUT_LIVE_DISK_BYTES: String(1024 ** 2),
          },
        },
      );
      const exited = once(child, 'exit');
      let diagnostics = '';
      child.stderr.on('data', (chunk) => (diagnostics += chunk));
      try {
        const [line] = await Promise.race([
          once(createInterface({ input: child.stdout }), 'line'),
          exited.then(() => {
            throw new Error(diagnostics);
          }),
        ]);
        const { statusUrl } = JSON.parse(line);
        const state = await statusPoller(
          statusUrl,
          () => diagnostics,
        )((state) => state.playbackReady);
        assert.equal(state.cache.diskHits, expected);
      } finally {
        child.kill();
        await exited;
      }
    }
    await save('Test');
    await launch(0);
    const files = await readdir(cache);
    assert.equal(files.length, 4);
    for (const f of files) {
      const mp4 = join(root, 'sample.mp4');
      await writeFile(mp4, (await readFile(join(cache, f))).subarray(40));
      const { stdout: data } = await run(
        'ffmpeg',
        [
          '-v',
          'error',
          '-ss',
          '1',
          '-i',
          mp4,
          '-t',
          '0.5',
          '-ac',
          '1',
          '-f',
          's16le',
          '-',
        ],
        { encoding: 'buffer' },
      );
      const { stdout: duration } = await run('ffprobe', [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'csv=p=0',
        mp4,
      ]);
      let peak = 0;
      for (let i = 0; i < data.length; i += 2)
        peak = Math.max(peak, Math.abs(data.readInt16LE(i)));
      assert.equal(peak > 100, Math.abs(Number(duration) - 5) < 0.01);
    }
    await launch(4);
    await writeFile(join(cache, files[0]!), 'damaged');
    await launch(3);
    await save('Changed');
    await launch(3);
  },
);

test(
  'status reports the built and browser-displayed generations independently',
  { timeout: 45_000 },
  async (t) => {
    const directory = await makeFixtureDirectory('live-status-');
    const edit = join(directory, 'edit.sequence.ts');
    await writePreviewTitle(edit, 'Original opening');
    const { url, statusUrl, diagnostics } = await openPreview(
      t,
      edit,
      directory,
    );
    const waitForStatus = statusPoller(statusUrl, diagnostics);
    const disconnected = await waitForStatus(
      (state) => state.buildStatus === 'succeeded',
    );
    assert.equal(disconnected.viewerConnected, false);
    assert.deepEqual(disconnected.viewers, []);
    const browser = await launchBrowser(t);
    const page = await browser.newPage();
    await page.goto(url);
    const iconPath = await page
      .locator('link[rel="icon"]')
      .getAttribute('href');
    assert.ok(iconPath);
    const icon = await fetch(new URL(iconPath, url));
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get('content-type'), 'image/png');
    await icon.body?.cancel();
    await page
      .locator('.brand img')
      .evaluate((image: HTMLImageElement) => image.decode());
    const displayed = (state: Awaited<ReturnType<typeof waitForStatus>>) =>
      state.viewers[0]?.displayedFrame;
    const initial = await waitForStatus(
      (state) =>
        state.buildStatus === 'succeeded' &&
        state.latestBuildSourceRevision === state.sourceRevision &&
        displayed(state)?.generation ===
          state.latestSuccessfulBuildGeneration &&
        displayed(state)?.frame === 0,
    );
    const generation = displayed(initial).generation;
    const surface = () =>
      page
        .locator('.top')
        .evaluate((node) => getComputedStyle(node).backgroundColor);
    await page.emulateMedia({ colorScheme: 'dark' });
    const dark = await surface();
    await page.emulateMedia({ colorScheme: 'light' });
    assert.notEqual(await surface(), dark);
    const handle = page.locator('.head-handle');
    const bounds = (await handle.boundingBox())!;
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + 10;
    await page.mouse.move(x, y);
    assert.equal(
      await page.evaluate(
        ({ x, y }) => {
          const hit = document.elementFromPoint(x, y);
          return hit?.matches('.head-handle') && getComputedStyle(hit).cursor;
        },
        { x, y },
      ),
      'grab',
    );
    await page.mouse.down();
    assert.equal(
      await page
        .locator('#sheet')
        .evaluate((node) => getComputedStyle(node).cursor),
      'grabbing',
    );
    await page.mouse.up();
    assert.equal(
      await page.locator('#sheet').getAttribute('data-scrubbing'),
      null,
    );
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          async writeText(text: string) {
            document.body.dataset.copied = text;
          },
        },
      });
    });
    await page.locator('#copy-context').click();
    const context = JSON.parse(
      (await page.locator('body').getAttribute('data-copied'))!,
    );
    assert.equal(context.generation, generation);
    assert.equal(context.frame, 0);
    assert.equal(context.items[0].stable, false);
    await page.locator('#timeline').focus();
    await page.keyboard.press('Shift+ArrowRight');
    await page.locator(liveFrame + '[data-frame="14"]').waitFor();
    await page.keyboard.press('Shift+ArrowLeft');
    await page.locator(liveFrame + '[data-frame="0"]').waitFor();
    const firstFrame = await fetch(
      new URL(displayed(initial).evidence.mediaUrl, url),
    );
    const originalPng = Buffer.from(await firstFrame.arrayBuffer());
    const frameRequests: number[] = [];
    page.on('request', (request) => {
      if (!request.url().endsWith('/preview')) return;
      const body = request.postDataJSON();
      if (body.kind === 'frame') frameRequests.push(body.frame);
    });
    let currentFrame = 0;
    const stepTo = async (frame: number) => {
      await page.keyboard.press(
        frame > currentFrame ? 'ArrowRight' : 'ArrowLeft',
      );
      await page.locator(liveFrame + '[data-frame="' + frame + '"]').waitFor();
      currentFrame = frame;
    };
    for (const frame of [1, 0, 1, 0]) await stepTo(frame);
    await waitForStatus((state) => displayed(state)?.frame === 0);
    assert.deepEqual(frameRequests, [1]);
    for (const frame of [1, 2, 3, 4, 3, 2, 1, 0]) await stepTo(frame);
    await waitForStatus((state) => displayed(state)?.frame === 0);
    assert.deepEqual(frameRequests, [1, 2, 3, 4]);
    for (const frame of [1, 2, 3, 4, 5, 4, 3, 2, 1, 0]) await stepTo(frame);
    await waitForStatus((state) => displayed(state)?.frame === 0);
    assert.deepEqual(frameRequests, [1, 2, 3, 4, 5, 0]);

    const expiredHolds: string[][] = [];
    const requestsBeforeExpiry = frameRequests.length;
    const expireFrame = async (route: Route) => {
      const { hold, presence } = route.request().postDataJSON();
      if (
        presence?.displayed?.frame === 1 &&
        frameRequests.length === requestsBeforeExpiry
      ) {
        expiredHolds.push(hold);
        await route.fulfill({
          status: 410,
          json: { message: 'Preview file expired.' },
        });
      } else await route.continue();
    };
    await page.route('**/lease', expireFrame);
    const replacement = page.waitForResponse(
      (response) =>
        response.url().endsWith('/preview') &&
        response.request().postDataJSON().frame === 1 &&
        response.ok(),
    );
    await stepTo(1);
    await replacement;
    await waitForStatus((state) => displayed(state)?.frame === 1);
    assert.ok(expiredHolds[0]!.length > 1);
    assert.equal(expiredHolds[1]!.length, 1);
    assert.deepEqual(frameRequests.slice(requestsBeforeExpiry), [1]);
    await page.unroute('**/lease', expireFrame);
    await stepTo(0);
    await waitForStatus((state) => displayed(state)?.frame === 0);

    const gateEdit = gate();
    t.after(gateEdit.open);
    await page.route('**/preview', async (route) => {
      if (route.request().postDataJSON().generation > generation)
        await gateEdit.promise;
      await route.continue();
    });
    await writePreviewTitle(edit, 'The new opening');
    const built = await waitForStatus(
      (state) =>
        state.buildStatus === 'succeeded' &&
        state.latestBuildSourceRevision > initial.sourceRevision &&
        state.latestSuccessfulBuildGeneration > generation,
    );
    assert.ok(built.sourceRevision > initial.sourceRevision);
    assert.equal(displayed(built).generation, generation);
    const pictureFades = page.waitForFunction(() => {
      const incoming = document.querySelector('#picture img[data-generation]');
      return Boolean(
        incoming?.getAnimations().length &&
        document.querySelector(
          '#picture img:not([data-generation]):not([data-staged])',
        ),
      );
    });
    gateEdit.open();
    await pictureFades;
    const edited = await waitForStatus(
      (state) =>
        displayed(state)?.generation === built.latestSuccessfulBuildGeneration,
    );
    assert.equal(displayed(edited).frame, 0);
    assert.equal(displayed(edited).evidence.kind, 'frame');
    const evidence = await fetch(
      new URL(displayed(edited).evidence.mediaUrl, url),
    );
    assert.equal(evidence.headers.get('content-type'), 'image/png');
    const editedPng = Buffer.from(await evidence.arrayBuffer());
    assert.notDeepEqual(editedPng, originalPng);
    assert.deepEqual(
      editedPng.subarray(0, 8),
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    );

    await writeFile(edit, 'export default {');
    const failed = await waitForStatus(
      (state) => state.buildStatus === 'failed',
    );
    assert.ok(failed.latestBuildGeneration > edited.latestBuildGeneration);
    assert.equal(failed.buildError.generation, failed.latestBuildGeneration);
    assert.equal(
      failed.latestSuccessfulBuildGeneration,
      edited.latestBuildGeneration,
    );
    assert.equal(displayed(failed).generation, edited.latestBuildGeneration);
    const layout = await checkTimelineViewport(page);
    t.diagnostic('Dense timeline viewport ' + JSON.stringify(layout));
    assert.ok(layout.rows < 12, JSON.stringify(layout));
    assert.ok(layout.initialClips < 400, JSON.stringify(layout));
    assert.ok(
      layout.reusedNode && layout.changedActive && layout.lastRowMounted,
    );
    assert.equal(layout.initialRowRetainedOffscreen, false);
    await page.close();
    await waitForStatus((state) => !state.viewerConnected);
  },
);

test(
  'Live Preview recovers repeated stuck cancellations in the same browser',
  { timeout: 55_000 },
  async (t) => {
    const directory = await makeFixtureDirectory('live-recovery-');
    const file = join(directory, 'edit.sequence.ts');
    const adapter = join(directory, 'adapter.mjs');
    const stuck = join(directory, 'stuck');
    const rejectRestart = join(directory, 'reject-restart');
    await writePreviewTitle(file, 'Original');
    await writeFile(
      adapter,
      `
    import { spawn } from 'node:child_process';
    import { existsSync, renameSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const stuck = ${JSON.stringify(stuck)};
    if (existsSync(${JSON.stringify(rejectRestart)})) process.exit(1);
    const worker = spawn(process.execPath, [${JSON.stringify(join(dirname(cli), 'live-adapter.js'))}, ...process.argv.slice(2)], { stdio: ['pipe', 'inherit', 'inherit'] });
    let holding = false;
    const lines = createInterface({ input: process.stdin });
    lines.on('line', (line) => {
      const { op } = JSON.parse(line);
      if (!holding && op === 'evaluate' && existsSync(stuck)) {
        renameSync(stuck, stuck + '.started');
        holding = true;
      }
      if (!holding) worker.stdin.write(line + '\\n');
    });
    lines.on('close', () => worker.stdin.end());
    worker.on('exit', (code) => process.exit(code ?? 1));
  `,
    );
    const child = spawn(join(dirname(cli), 'opencut-live-preview'), [
      process.execPath,
      adapter,
      JSON.stringify({
        file,
        watchFiles: [],
        values: { json: true, 'no-open': true },
        size: 128,
        quality: 'fast',
        processing: {},
      }),
    ]);
    const { readEvent, diagnostics } = previewEvents(t, child, directory, () =>
      child.stdin.end(),
    );
    const { url, statusUrl } = await readEvent();
    const browser = await launchBrowser(t);
    const page = await browser.newPage();
    await page.goto(url);
    const until = statusPoller(statusUrl, diagnostics);
    let displayed = (
      await until((state) => state.viewers[0]?.displayedGeneration > 0)
    ).viewers[0].displayedGeneration;
    for (const episode of [1, 2, 3]) {
      const oldImage = await page.locator(liveFrame).getAttribute('src');
      await writeFile(stuck, '');
      await writePreviewTitle(file, `Cancelled ${episode}`);
      const limit = Date.now() + 5_000;
      while (!(await stat(stuck + '.started').catch(() => undefined))) {
        assert.ok(
          Date.now() < limit,
          'The test adapter did not start its stuck task.',
        );
        await delay(20);
      }
      await rm(stuck + '.started');
      if (episode === 3) await writeFile(rejectRestart, '');
      await writePreviewTitle(file, `Newest ${episode}`);
      const recovering = await until(
        (state) => state.adapterStatus === 'recovering',
      );
      assert.match(recovering.adapterError.message, /did not cancel its task/);
      assert.equal(recovering.viewers[0].displayedGeneration, displayed);
      assert.equal(await page.locator(liveFrame).getAttribute('src'), oldImage);
      const next = await until((state) =>
        episode === 3
          ? state.adapterStatus === 'failed'
          : state.adapterStatus === 'ready' &&
            state.viewers[0]?.displayedGeneration > displayed,
      );
      assert.equal(next.sessionId, recovering.sessionId);
      if (episode === 3) {
        assert.equal(next.buildStatus, 'failed');
        assert.match(next.adapterError.message, /could not recover/);
        assert.equal(next.viewers[0].displayedGeneration, displayed);
        assert.equal(
          await page.locator(liveFrame).getAttribute('src'),
          oldImage,
        );
      } else {
        displayed = next.viewers[0].displayedGeneration;
        assert.equal(next.latestSuccessfulBuildGeneration, displayed);
        assert.equal(next.latestBuildSourceRevision, next.sourceRevision);
        assert.equal(next.adapterError, null);
        assert.notEqual(
          await page.locator(liveFrame).getAttribute('src'),
          oldImage,
        );
      }
    }
  },
);

test(
  'Live Preview plays 100 edits in order even when a later save changes queued clips',
  { timeout: 45_000 },
  async (t) => {
    const directory = await makeFixtureDirectory('live-edit-queue-');
    const file = join(directory, 'edit.sequence.ts');
    const save = join(directory, 'save.tmp');
    const clips = Array.from({ length: 100 }, (_, index) => ({
      id: 'entry-' + index,
      at: index * 3,
      duration: 3,
      text: { content: 'Caption ' + index },
    }));
    async function write(items: typeof clips) {
      await writeVideo(save, {
        canvas: { width: 128, height: 72, frameRate: 30 },
        tracks: items.length
          ? [{ id: 'captions', type: 'text', clips: items }]
          : [],
      });
      await rename(save, file);
    }
    await write([]);
    const { url } = await openPreview(t, file, directory);
    const browser = await launchBrowser(t);
    const page = await browser.newPage({
      reducedMotion: 'no-preference',
      viewport: { width: 600, height: 800 },
    });
    await page.goto(url);
    await page.getByText('The timeline is empty.').waitFor();
    const motionLog = await page.evaluateHandle(() => {
      const updateRate = Animation.prototype.updatePlaybackRate;
      Animation.prototype.updatePlaybackRate = function (rate) {
        updateRate.call(this, rate * 5);
      };
      const wrapper = document.getElementById('timeline-motion')!;
      const log = {
        edits: [] as string[][],
        maxActive: 0,
        maxFlights: 0,
        trails: 0,
        impacts: 0,
      };
      new MutationObserver((records) => {
        log.maxFlights = Math.max(
          log.maxFlights,
          wrapper.querySelectorAll('.motion-chip').length,
        );
        log.maxActive = Math.max(
          log.maxActive,
          wrapper.querySelectorAll('.motion-stage').length,
        );
        for (const record of records)
          for (const node of record.addedNodes)
            if (node instanceof HTMLElement && node.matches('.flight-impact'))
              log.impacts++;
            else if (
              node instanceof HTMLElement &&
              node.matches('.motion-stage')
            ) {
              if (node.querySelector('canvas.flight-trails')) log.trails++;
              log.edits.push([
                node.dataset.action!,
                node.dataset.editId!,
                node.querySelector('.motion-caption')!.textContent!,
              ]);
            }
      }).observe(wrapper, { childList: true });
      return log;
    });
    await write(clips);
    await page.locator('.motion-queue').waitFor();
    assert.equal(
      await page.locator('.motion-queue').evaluate((queue) => {
        const a = queue.getBoundingClientRect();
        const b = document
          .querySelector('#copy-context')!
          .getBoundingClientRect();
        return (
          a.left < b.right &&
          a.right > b.left &&
          a.top < b.bottom &&
          a.bottom > b.top
        );
      }),
      false,
    );
    await write(
      clips.flatMap((clip, index) =>
        index === 72
          ? []
          : index === 70
            ? [{ ...clip, text: { content: 'Corrected caption' } }]
            : [clip],
      ),
    );
    await page
      .locator('#sheet [data-item="clip:entry-70"]')
      .getByText('Corrected caption')
      .waitFor({ state: 'attached' });
    assert.ok(
      Number(
        await page.locator('#timeline-motion').getAttribute('data-remaining'),
      ) > 0,
    );
    await page
      .locator('#timeline-motion[data-remaining="0"]')
      .waitFor({ state: 'attached' });
    const log = await motionLog.jsonValue();
    await motionLog.dispose();
    assert.equal(log.maxActive, 1);
    assert.equal(log.maxFlights, 6);
    assert.equal(log.trails, log.edits.length);
    assert.equal(log.impacts, 100);
    const itemEdits = log.edits.filter(([, id]) => id?.startsWith('clip:'));
    assert.deepEqual(
      itemEdits.slice(0, 100),
      clips.map((clip) => ['added', 'clip:' + clip.id, clip.text.content]),
    );
    assert.deepEqual(itemEdits.slice(100), [
      ['changed', 'clip:entry-70', 'Corrected caption'],
      ['removed', 'clip:entry-72', 'Caption 72'],
    ]);
  },
);

test(
  'preview record captures marked browser revisions and timeline animations',
  { timeout: 45_000 },
  async (t) => {
    const directory = await makeFixtureDirectory('live-recording-');
    const file = join(directory, 'edit.sequence.ts');
    const output = join(directory, 'walkthrough.mp4');
    const write = (duration: number, card: boolean) =>
      writeVideo(file, {
        canvas: { width: 128, height: 72, frameRate: 30 },
        tracks: duration
          ? [
              {
                id: 'titles',
                type: 'text',
                clips: [
                  {
                    id: 'opening',
                    at: 0,
                    duration: duration * 30,
                    text: { content: 'Studio demo' },
                  },
                  ...(card
                    ? [
                        {
                          id: 'card',
                          at: duration * 30,
                          duration: 150,
                          text: { content: 'End card' },
                        },
                      ]
                    : []),
                ],
              },
            ]
          : [],
      });
    await write(0, false);
    const child = spawn(process.execPath, [
      cli,
      'preview',
      'record',
      file,
      '--output',
      output,
      '--json',
    ]);
    const { readEvent, exited, diagnostics } = previewEvents(
      t,
      child,
      directory,
    );
    async function event(expected: string) {
      const result = await readEvent();
      assert.equal(result.event, expected, JSON.stringify(result));
      return result;
    }
    const { statusUrl } = await event('preview-recording-started');
    let previousGeneration = 0;
    let previousPicture: string | undefined;
    for (const [duration, card, holdSeconds] of [
      [0, false, 0.3],
      [55, true, 1.2],
      [null, true, 0.3],
      [30, false, 1.2],
    ] as const) {
      if (duration !== 0) {
        if (duration === null)
          await appendFile(file, '\n// Keep the same picture.\n');
        else await write(duration, card);
      }
      const frame = duration === 30 ? 118 : undefined;
      child.stdin.write(JSON.stringify({ holdSeconds, frame }) + '\n');
      const mark = await event('preview-revision-recorded');
      assert.ok(mark.generation > previousGeneration);
      previousGeneration = mark.generation;
      const state = await (await fetch(statusUrl)).json();
      assert.equal(state.viewers[0].displayedGeneration, mark.generation);
      assert.equal(
        state.viewers[0].displayedFrame?.frame,
        duration === 0 ? undefined : (frame ?? 0),
      );
      const picture = state.viewers[0].displayedFrame?.evidence.mediaUrl;
      if (duration === null) {
        assert.equal(
          picture,
          previousPicture,
          'The comment-only save reuses the frame.',
        );
        const snapshot: Snapshot = await (
          await fetch(new URL('snapshot', statusUrl))
        ).json();
        assert.equal(
          snapshot.lastGood?.generation,
          mark.generation,
          'The reused frame becomes the base for the next change.',
        );
      }
      previousPicture = picture;
      assert.equal(mark.frames, Math.round(holdSeconds * 30));
    }
    child.stdin.end();
    const completed = await event('preview-recording-completed');
    assert.equal(completed.marks, 4);
    assert.equal(completed.frames, 90);
    assert.equal((await exited)[0], 0, diagnostics());
    const probe = await run('ffprobe', [
      '-v',
      'error',
      '-show_streams',
      '-show_format',
      '-of',
      'json',
      output,
    ]);
    const { streams, format } = JSON.parse(probe.stdout);
    assert.equal(streams.length, 1);
    assert.deepEqual(
      [
        streams[0].width,
        streams[0].height,
        streams[0].r_frame_rate,
        streams[0].nb_frames,
        Number(format.duration),
      ],
      [1280, 720, '30/1', '90', 3],
    );
    const decode = await run('ffmpeg', [
      ...quietInput(output),
      '-vf',
      'crop=1100:200:20:494',
      '-f',
      'framemd5',
      '-',
    ]);
    const hashes = decode.stdout
      .split('\n')
      .filter((line) => line.startsWith('0,'))
      .map((line) => line.split(',').at(-1));
    assert.notEqual(hashes[8], hashes[44]);
    assert.notEqual(hashes[53], hashes[89]);
    assert.ok(
      new Set(hashes.slice(54, 70)).size > 4,
      'Removal animates inside its recorded hold.',
    );
  },
);

async function checkTimelineViewport(page: Page) {
  return page.evaluate(async () => {
    const { TimelineView } = (await import(
      new URL('static/timeline.js', location.href).href
    )) as typeof import('../../apps/preview-web/src/timeline.js');
    const viewport = document.createElement('div');
    viewport.className = 'timeline';
    Object.assign(viewport.style, {
      position: 'fixed',
      left: '-2000px',
      top: '0',
      width: '650px',
      height: '200px',
    });
    const sheet = document.createElement('div');
    sheet.className = 'sheet';
    viewport.append(sheet);
    document.body.append(viewport);
    const view = new TimelineView(viewport, sheet, () => {});
    const rate = { numerator: 100, denominator: 1 };
    const version: Version = {
      generation: 1,
      revision: 'dense',
      baseGeneration: null,
      full: null,
      diff: {
        items: [],
        tracks: [],
        splits: [],
        joins: [],
        ripples: [],
        settings: false,
        markers: false,
      },
      timeline: {
        name: 'Dense timeline',
        frameRate: rate,
        frameCount: 60_000,
        width: 640,
        height: 360,
        markers: [],
        tracks: [
          {
            id: 'captions',
            name: 'Captions',
            kind: 'subtitle',
            stable: true,
            items: Array.from({ length: 20_000 }, (_, i) => ({
              id: 'caption-' + i,
              label: 'Caption ' + i,
              kind: 'subtitle',
              stable: true,
              start: i * 3,
              end: (i + 1) * 3,
            })),
          },
          ...Array.from({ length: 120 }, (_, i) => ({
            id: 'row-' + i,
            name: 'Track ' + i,
            kind: 'text',
            stable: true,
            items: [
              {
                id: 'item-' + i,
                label: 'Item ' + i,
                kind: 'text',
                stable: true,
                start: i * 500,
                end: (i + 1) * 500,
              },
            ],
          })),
        ],
      },
    };
    const rendering = {
      painted() {
        return new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
      },
    };
    const layoutStarted = performance.now();
    view.show(version, null);
    const layoutMs = performance.now() - layoutStarted;
    await rendering.painted();
    const rows = sheet.querySelectorAll('.track').length;
    const initialClips = sheet.querySelectorAll('.clip').length;
    const first = sheet.querySelector('[data-item="caption-0"]');
    view.move({ frame: 0, rate }, null);
    const initiallyActive = first?.getAttribute('data-active') === 'true';
    view.move({ frame: 3, rate }, null);
    const changedActive =
      initiallyActive &&
      first?.getAttribute('data-active') === 'false' &&
      sheet
        .querySelector('[data-item="caption-1"]')
        ?.getAttribute('data-active') === 'true';

    viewport.scrollLeft = 28;
    await rendering.painted();
    const reusedNode = Boolean(
      first && first === sheet.querySelector('[data-item="caption-0"]'),
    );
    const draws: number[] = [];
    for (let sample = 0; sample < 12; sample++) {
      const started = performance.now();
      view.zoom(sample % 2 ? 2 : 3);
      draws.push(performance.now() - started);
    }
    viewport.scrollTop = viewport.scrollHeight;
    await rendering.painted();
    const lastRowMounted = Boolean(
      sheet.querySelector('[data-track="row-119"]'),
    );
    const initialRowRetainedOffscreen = Boolean(
      sheet.querySelector('[data-track="captions"]'),
    );
    viewport.remove();
    return {
      rows,
      initialClips,
      reusedNode,
      changedActive,
      lastRowMounted,
      initialRowRetainedOffscreen,
      layoutMs,
      zoomP95Ms: draws.sort((a, b) => a - b)[
        Math.ceil(draws.length * 0.95) - 1
      ]!,
    };
  });
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

async function hideFullPlayback(page: Page) {
  await page.addInitScript(() => {
    const subscribe = EventSource.prototype.addEventListener;
    EventSource.prototype.addEventListener = function (
      type: string,
      listener:
        | EventListenerOrEventListenerObject
        | ((this: EventSource, event: MessageEvent) => unknown),
      options?: boolean | AddEventListenerOptions,
    ) {
      if (type !== 'message' || typeof listener !== 'function')
        return subscribe.call(
          this,
          type,
          listener as EventListenerOrEventListenerObject,
          options,
        );
      return subscribe.call(
        this,
        type,
        (event: Event) => {
          const snapshot = JSON.parse((event as MessageEvent<string>).data);
          if (snapshot.candidate) snapshot.candidate.full = null;
          if (snapshot.lastGood) snapshot.lastGood.full = null;
          listener.call(
            this,
            new MessageEvent('message', { data: JSON.stringify(snapshot) }),
          );
        },
        options,
      );
    };
  });
}

async function startFpsPreview(
  t: TestContext,
  directory: string,
  edit: string,
  fps: string,
  review = false,
  size = '64',
) {
  const { url, diagnostics } = await openPreview(t, edit, directory, [
    '--size',
    size,
    '--fps',
    fps,
    ...(review ? ['--review'] : []),
  ]);
  const waitForFull = async () => {
    const limit = Date.now() + 45_000;
    for (;;) {
      const response = await fetch(url + 'snapshot');
      assert.ok(response.ok);
      const state = (await response.json()) as Snapshot;
      if (state.lastGood?.full) return state.lastGood.full;
      assert.ok(
        Date.now() < limit,
        JSON.stringify(state) + '\n' + diagnostics(),
      );
      await delay(100);
    }
  };
  return { url, waitForFull };
}

test(
  'roll: late seek cannot replace contact; nested shield recovers on the same page',
  { timeout: 360000 },
  async (t) => {
    const { root, src, source } = await consumer(t, 'roll');
    const cut = join(src, 'cut.ts');
    await writeFile(
      cut,
      (await readFile(cut, 'utf8')).replace(
        "asset: 'plate'",
        "id:'plate-track',asset: 'plate'",
      ),
    );
    const browser = await launchBrowser(t);
    const page = await browser.newPage();
    page.setDefaultTimeout(90000);
    const cold = performance.now();
    const { url } = await startFpsPreview(t, root, source, '30', false, '1280');
    await page.goto(url);
    const still = page.locator(liveFrame);
    await still.waitFor();
    const liveColdMs = performance.now() - cold;
    const card = page.locator('[data-item="clip:plate-track"].clip');
    const box = await card.boundingBox();
    assert.ok(box);
    const seek = (frame: number) =>
      page.mouse.click(
        box.x + (box.width * (frame + 0.5)) / 90,
        box.y + box.height / 2,
      );
    const at = (frame: number) =>
      page.locator(`${liveFrame}[data-frame="${frame}"]`);
    const start = performance.now();
    await seek(40);
    await at(40).waitFor();
    t.diagnostic(
      JSON.stringify({
        liveColdMs,
        warmSeekMs: performance.now() - start,
        size: 1280,
      }),
    );
    await page.evaluate(() => {
      const decode = HTMLImageElement.prototype.decode;
      HTMLImageElement.prototype.decode = async function () {
        if (!this.matches('#picture img[data-staged]'))
          return decode.call(this);
        HTMLImageElement.prototype.decode = decode;
        await decode.call(this);
        await new Promise<void>((resolve) => {
          this.addEventListener('resume-decode', () => resolve(), {
            once: true,
          });
          this.dataset.held = '';
        });
      };
    });
    await seek(41);
    const held = page.locator('#picture img[data-held]');
    await held.waitFor({ state: 'attached' });
    await seek(42);
    const contact = at(42);
    await contact.waitFor();
    const generation = await contact.getAttribute('data-generation');
    assert.ok(generation);
    await held.dispatchEvent('resume-decode');
    await held.waitFor({ state: 'detached' });
    assert.equal(await still.getAttribute('data-frame'), '42');
    const pixel = () =>
      contact.evaluate((image: HTMLImageElement) => {
        const context = document.createElement('canvas').getContext('2d')!;
        context.drawImage(
          image,
          -Math.floor((image.naturalWidth * 386) / 720),
          -Math.floor((image.naturalHeight * 740) / 1280),
        );
        return Array.from(context.getImageData(0, 0, 1, 1).data);
      });
    assert.ok((await pixel())[0]! > 200);
    const shield = join(src, 'shield.ts');
    const original = await readFile(shield, 'utf8');
    await writeFile(shield + '.new', 'export const shield = ;');
    await rename(shield + '.new', shield);
    await page.locator('#error').waitFor();
    assert.equal(await contact.getAttribute('data-generation'), generation);
    const edited = performance.now();
    await writeFile(shield + '.new', original.replace('#ffb000', '#00ff00'));
    await rename(shield + '.new', shield);
    await page
      .locator(
        `${liveFrame}[data-frame="42"]:not([data-generation="${generation}"])`,
      )
      .waitFor();
    await page.locator('#error').waitFor({ state: 'hidden' });
    const [red, green] = await pixel();
    assert.ok(red! < 110 && green! > 200, 'corrected green shield');
    t.diagnostic(
      JSON.stringify({ editToVisibleMs: performance.now() - edited }),
    );
  },
);

test(
  'review reuses a caption edit and audio independently on an odd project clock with software fallback',
  { timeout: 60000 },
  async (t) => {
    const directory = await testDirectory(t, 'review-refresh-');
    const softwareEnv = await softwareEncoderEnv(directory);
    await run('ffmpeg', [
      '-v',
      'error',
      ...lavfi('testsrc2=s=320x180:r=60:d=13'),
      '-vf',
      "drawbox=color=white:t=fill:enable='mod(n,2)'",
      ...singleThreadH264,
      join(directory, 'clock.mp4'),
    ]);
    await run('ffmpeg', [
      '-v',
      'error',
      ...lavfi('sine=frequency=440:sample_rate=48000:duration=13'),
      join(directory, 'tone.wav'),
    ]);
    const file = join(directory, 'edit.sequence.ts');
    const save = (text: string, volume = 0.5, fileName = file) =>
      writeVideo(fileName, {
        canvas: testCanvas(320, 180, 60, 721),
        assets: {
          clock: { kind: 'video', path: 'clock.mp4' },
          tone: { kind: 'audio', path: 'tone.wav' },
        },
        tracks: [
          testTrack('video', {
            id: 'video',
            asset: 'clock',
            at: 0,
            sourceOut: 721,
            muted: true,
          }),
          testTrack('audio', {
            id: 'sound',
            asset: 'tone',
            at: 0,
            sourceOut: 721,
            volume,
          }),
        ],
        subtitles: {
          style: { fontSize: 24 },
          cues: [
            {
              id: 'opening',
              text: 'Opening',
              start: fraction(1),
              end: fraction(3),
            },
            { id: 'middle', text, start: fraction(6), end: fraction(8) },
          ],
        },
      });
    async function session(path: string) {
      const { url, statusUrl, diagnostics } = await openPreview(
        t,
        path,
        undefined,
        ['--review', '--size', '320', '--fps', '30'],
        softwareEnv,
      );
      const poll = statusPoller(statusUrl, diagnostics);
      const snapshot = async () =>
        (await (await fetch(url + 'snapshot')).json()) as Snapshot;
      async function download(name: string, after = 0) {
        const state = await poll(
          (s) => s.playbackReady && s.latestBuildGeneration > after,
        );
        const { lastGood } = await snapshot();
        assert.equal(lastGood?.generation, state.latestBuildGeneration);
        assert.ok(lastGood?.full);
        const response = await fetch(url + 'media/' + lastGood.full.resource);
        assert.ok(response.ok);
        const path = join(directory, name + '.mp4');
        await writeFile(path, Buffer.from(await response.arrayBuffer()));
        return { state, path, generation: lastGood.generation };
      }
      return { download, snapshot, poll };
    }
    await save('First');
    const live = await session(file);
    const first = await live.download('first');
    assert.equal(first.state.cache.misses, 3);
    await save('Second');
    await live.poll(
      (s) =>
        s.latestBuildGeneration > first.generation &&
        s.buildStatus === 'succeeded',
    );
    const during = await live.snapshot();
    if (!during.candidate?.full)
      assert.equal(during.lastGood?.generation, first.generation);
    const edited = await live.download('edited', first.generation);
    assert.deepEqual(edited.state.reviewReuse, {
      assembly: 'sections',
      audioReused: true,
    });
    assert.equal(edited.state.cache.hits, 2);
    assert.equal(edited.state.cache.diskHits, 0);
    assert.equal(edited.state.cache.ranges[1].reason, 'picture');
    const { stdout: brightness } = await run(
      'ffmpeg',
      [
        ...quietInput(edited.path),
        '-vf',
        'scale=1:1,format=gray',
        '-fps_mode',
        'passthrough',
        '-f',
        'rawvideo',
        '-',
      ],
      { encoding: 'buffer' },
    );
    assert.equal(brightness.length, 360);
    assert.equal(
      brightness.findIndex((value) => value > 230),
      -1,
      'the capped clock should select even frames throughout',
    );
    const hashes = async (path: string, stream: string) => {
      const { stdout } = await run('ffmpeg', [
        ...quietInput(path),
        '-map',
        '0:' + stream,
        ...(stream === 'a' ? ['-c:a', 'copy'] : ['-fps_mode', 'passthrough']),
        '-f',
        'framehash',
        '-',
      ]);
      return stdout
        .trim()
        .split('\n')
        .filter((line) => !line.startsWith('#'));
    };
    const before = await hashes(first.path, 'v');
    const after = await hashes(edited.path, 'v');
    assert.deepEqual(before.slice(0, 150), after.slice(0, 150));
    assert.notDeepEqual(before.slice(150, 300), after.slice(150, 300));
    assert.deepEqual(before.slice(300), after.slice(300));
    assert.deepEqual(
      await hashes(first.path, 'a'),
      await hashes(edited.path, 'a'),
    );
    const freshPath = join(directory, 'fresh.sequence.ts');
    await save('Second', 0.5, freshPath);
    const fresh = await (await session(freshPath)).download('fresh');
    assert.equal(fresh.state.cache.hits, 0);
    const { stdout } = await run(process.execPath, [
      cli,
      'verify',
      'export',
      edited.path,
      '--rebuild-against',
      fresh.path,
      '--json',
    ]);
    assert.ok(JSON.parse(stdout).rebuild.passed, stdout);
    await save('Second', 0.2);
    const remix = await live.download('remix', edited.generation);
    assert.deepEqual(remix.state.reviewReuse, {
      assembly: 'previous',
      audioReused: false,
    });
    assert.deepEqual(await hashes(remix.path, 'v'), after);
    assert.notDeepEqual(
      await hashes(remix.path, 'a'),
      await hashes(edited.path, 'a'),
    );
  },
);

test('review prepares a full video before playback and reuses it across seeks and reloads', async (t) => {
  const directory = await makeFixtureDirectory('live-review-');
  const edit = join(directory, 'edit.sequence.ts');
  await writePreviewTitle(edit, 'First', 240);
  const { url, waitForFull } = await startFpsPreview(
    t,
    directory,
    edit,
    '15',
    true,
  );
  const browser = await launchBrowser(t);
  const page = await browser.newPage();
  const requests: string[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/preview')) requests.push(r.postDataJSON().kind);
  });
  await page.goto(url);
  const full = await waitForFull();
  const video = page.locator(liveVideo + '[data-kind="full"]');
  await video.waitFor();
  assert.equal(await video.getAttribute('src'), 'media/' + full.resource);
  assert.equal(await page.locator('#status').textContent(), 'Ready for review');
  const status = await (await fetch(url + 'status')).json();
  assert.ok(status.review && status.playbackReady);
  const card = page.locator('.clip:not(.ghost)');
  await card.click({ position: { x: 240, y: 10 } });
  await page.locator(liveVideo + '[data-frame="90"]').waitFor();
  await page.locator('#play').click();
  await page.waitForFunction(
    (selector) =>
      Number(document.querySelector<HTMLElement>(selector)?.dataset.frame) > 92,
    liveVideo,
  );
  await card.click({ position: { x: 40, y: 10 } });
  await page.waitForFunction(
    (selector) =>
      Number(document.querySelector<HTMLElement>(selector)?.dataset.frame) < 30,
    liveVideo,
  );
  assert.equal(await video.getAttribute('src'), 'media/' + full.resource);
  await page.reload();
  await video.waitFor();
  assert.equal(await video.getAttribute('src'), 'media/' + full.resource);
  const release = gate();
  t.after(release.open);
  const replacement = page.waitForRequest(
    (request) =>
      request.resourceType() === 'media' &&
      !request.url().endsWith(full.resource),
  );
  await page.route('**/media/*', async (route) => {
    if (
      route.request().resourceType() === 'media' &&
      !route.request().url().endsWith(full.resource)
    ) {
      await release.promise;
    }
    await route.continue();
  });
  await page.locator('#play').click();
  await writePreviewTitle(edit, 'Second', 240);
  await replacement;
  await page.getByText('Showing v1 · v2 ready', { exact: true }).waitFor();
  const playbackTime = () =>
    video.evaluate((node: HTMLVideoElement) => node.currentTime);
  const initial = await playbackTime();
  await page.waitForFunction(
    ({ selector, initial }) =>
      (document.querySelector<HTMLVideoElement>(selector)?.currentTime ?? 0) >
      initial + 0.5,
    { selector: liveVideo, initial },
  );
  const beforeSwap = await playbackTime();
  release.open();
  await page.locator(liveVideo + '[data-generation="2"]').waitFor();
  assert.ok(
    (await playbackTime()) >= beforeSwap - 0.01,
    'review must not replay audio after a slow swap',
  );
  await page.getByText('Showing v2 · ready', { exact: true }).waitFor();
  assert.notEqual(await video.getAttribute('src'), 'media/' + full.resource);
  assert.deepEqual(requests, []);
});

async function checkCappedPlayback(
  t: TestContext,
  directory: string,
  edit: string,
) {
  const { url, waitForFull } = await startFpsPreview(t, directory, edit, '15');
  const full = await waitForFull();
  const { stdout } = await run(
    process.env.FFMPEG_PATH ?? 'ffmpeg',
    [
      ...quietInput(new URL('media/' + full.resource, url).href),
      '-vf',
      'scale=2:2',
      ...rgbPipe,
    ],
    { encoding: 'buffer' },
  );
  assert.equal(stdout.length, 36);
  assert.deepEqual(
    [0, 12, 24].map((i) => stdout[i]! > stdout[i + 2]!),
    [true, false, true],
  );
}

test('capped playback shows the SVG at frame 4 and omits off-grid overlays', async (t) => {
  const directory = await makeFixtureDirectory('live-svg-');
  const edit = join(directory, 'edit.sequence.ts');
  await writeFile(
    join(directory, 'blue.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="blue"/></svg>',
  );
  await writeVideo(edit, {
    canvas: {
      width: 64,
      height: 64,
      frameRate: 60,
      durationFrames: 12,
      backgroundColor: '#ff0000',
    },
    assets: {
      blue: { kind: 'graphic', renderer: 'svg', path: 'blue.svg' },
    },
    tracks: [
      testTrack(
        'video',
        { asset: 'blue', at: 4, duration: 1 },
        { asset: 'blue', at: 9, duration: 2 },
      ),
    ],
  });
  await checkCappedPlayback(t, directory, edit);
});

test('capped playback captures only the visible React frames in order', async (t) => {
  if (process.platform === 'linux' && process.getuid?.() === 0)
    return t.skip('Sandboxed React graphics require a non-root user');
  const directory = await makeFixtureDirectory('live-graphic-');
  const edit = join(directory, 'edit.sequence.ts');
  await writeFile(
    join(directory, 'Scene.tsx'),
    `
    import { useGraphicFrame } from '@opencut/graphics/react';
    export default function Scene() {
      const frame = useGraphicFrame();
      if (frame % 4) throw new Error('Unexpected preview frame ' + frame);
      return <svg width="64" height="64"><rect width="64" height="64" fill={frame === 4 ? 'blue' : 'red'}/></svg>;
    }
  `,
  );
  await writeVideo(edit, {
    canvas: testCanvas(64, 64, 60, 12),
    assets: {
      scene: {
        kind: 'graphic',
        renderer: 'react',
        path: 'Scene.tsx',
        durationFrames: 12,
      },
    },
    tracks: [
      { type: 'video', clips: [{ asset: 'scene', at: 0, sourceOut: 12 }] },
      testTrack(
        'video',
        { asset: 'scene', at: 3, sourceIn: 3, sourceOut: 6 },
        { asset: 'scene', at: 9, sourceIn: 1, sourceOut: 3 },
      ),
    ],
  });
  await checkCappedPlayback(t, directory, edit);
});

test(
  'full preview keeps the FPS cap when its exact frame rate exceeds the encoder time base',
  { timeout: 60_000 },
  async (t) => {
    const directory = await makeFixtureDirectory('live-preview-long-');
    const edit = join(directory, 'edit.sequence.ts');
    const frameCount = 71_927;
    const frameRate = fraction(120_000, 1001);
    await writeVideo(edit, {
      canvas: testCanvas(64, 64, frameRate, frameCount),
      tracks: [
        testTrack('text', {
          at: 0,
          duration: frameCount,
          text: { content: 'FPS cap' },
        }),
      ],
    });
    const { url, waitForFull } = await startFpsPreview(
      t,
      directory,
      edit,
      '30',
    );
    const full = await waitForFull();
    assert.deepEqual([full.start, full.end], [0, frameCount]);
    const { stdout } = await run('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'stream=avg_frame_rate,nb_frames,duration',
      '-of',
      'json',
      url + 'media/' + full.resource,
    ]);
    const [video, audio] = JSON.parse(stdout).streams;
    const [n, d] = (video.avg_frame_rate as string).split('/').map(Number);
    assert.ok(n! <= 30 * d!, video.avg_frame_rate);
    const duration = (frameCount * frameRate.denominator) / frameRate.numerator;
    assert.equal(Number(video.nb_frames), Math.floor(duration * 30));
    assert.ok(Math.abs(Number(video.duration) - duration) < 0.001);
    assert.ok(Math.abs(Number(audio.duration) - duration) < 0.001);
  },
);

test(
  'pausing a 1 fps preview resumes at the paused audio time',
  { timeout: 35_000 },
  async (t) => {
    const directory = await makeFixtureDirectory('live-preview-pause-');
    const edit = join(directory, 'edit.sequence.ts');
    await run(process.env.FFMPEG_PATH ?? 'ffmpeg', [
      '-v',
      'error',
      ...lavfi('sine=frequency=440:duration=4'),
      join(directory, 'tone.wav'),
    ]);
    await writeVideo(edit, {
      canvas: testCanvas(128, 72, 60, 240),
      assets: { tone: { kind: 'audio', path: 'tone.wav' } },
      tracks: [testTrack('audio', { asset: 'tone', at: 0, sourceOut: 240 })],
    });
    const { url, waitForFull } = await startFpsPreview(t, directory, edit, '1');
    await waitForFull();
    const browserType =
      process.env.OPENCUT_LIVE_BROWSER === 'webkit' ? webkit : chromium;
    const browser = await launchBrowser(t, browserType);
    const page = await browser.newPage();
    await page.goto(url);
    await page.locator(liveFrame).waitFor();
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    const paused = await (
      await page.waitForFunction(() => {
        const video = document.querySelector<HTMLVideoElement>(
          'video[data-kind="full"]',
        );
        if (
          !video ||
          video.paused ||
          video.currentTime < 0.6 ||
          video.currentTime >= 0.9 ||
          video.dataset.frame !== '0'
        )
          return;
        document.querySelector<HTMLButtonElement>('#play')!.click();
        return video.currentTime;
      })
    ).jsonValue();
    assert.ok(
      typeof paused === 'number' && paused >= 0.6 && paused < 1,
      String(paused),
    );
    const pausedFrame = Math.floor(paused / (1 / 60));
    await page
      .locator(liveFrame + '[data-frame="' + pausedFrame + '"]')
      .waitFor();
    await page.evaluate(() => {
      const picture = document.querySelector<HTMLElement>('#picture')!;
      picture.addEventListener(
        'playing',
        (event) => {
          if (
            event.target instanceof HTMLVideoElement &&
            event.target.dataset.kind === 'full'
          )
            picture.dataset.resumedTime = String(event.target.currentTime);
        },
        true,
      );
    });
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    const result = page.locator('#picture[data-resumed-time]');
    await result.waitFor();
    const resumed = Number(await result.getAttribute('data-resumed-time'));
    assert.ok(
      resumed >= paused - 0.005 && resumed < paused + 0.1,
      JSON.stringify({ paused, resumed }),
    );
  },
);

test(
  'live controls switch preview settings, compare pinned frames and show observed playback',
  { timeout: 60000 },
  async (t) => {
    const directory = await makeFixtureDirectory('live-settings-');
    const file = join(directory, 'edit.sequence.ts');
    const settings = join(directory, 'settings.json');
    await writePreviewTitle(file, 'First', 150);
    await writeFile(settings, JSON.stringify({ size: 64, fps: 15 }));
    const { url } = await openPreview(t, file, directory, [
      '--preview-settings',
      settings,
    ]);
    const browser = await launchBrowser(t);
    const page = await browser.newPage();
    await page.goto(url);
    const frame = page.locator(liveFrame);
    await frame.waitFor();
    assert.equal(
      await frame.evaluate((e: HTMLImageElement) => e.naturalWidth),
      64,
    );
    await page.locator('#timeline').focus();
    await page.keyboard.press('ArrowRight');
    await page.locator(liveFrame + '[data-frame="1"]').waitFor();
    await page.keyboard.press('p');
    await writeFile(settings, JSON.stringify({ size: 128, fps: 'project' }));
    await page.waitForFunction(
      (selector) =>
        document.querySelector<HTMLImageElement>(selector)?.naturalWidth ===
        128,
      liveFrame,
    );
    assert.equal(await frame.getAttribute('data-frame'), '1');
    await page.keyboard.press('b');
    assert.ok(await page.locator('#reference').isVisible());
    assert.ok(await page.locator('#copy-context').isDisabled());
    await page.keyboard.press('b');
    assert.ok(await page.locator('#copy-context').isEnabled());
    assert.ok(await page.locator('#reference').isHidden());
    const generation = await frame.getAttribute('data-generation');
    await writePreviewTitle(file, 'Second', 150);
    await page
      .locator(liveFrame + ':not([data-generation="' + generation + '"])')
      .waitFor();
    await page.keyboard.press('j');
    await page.locator(liveFrame + '[data-frame="0"]').waitFor();
    await page.keyboard.press('d');
    await page.keyboard.press('Space');
    await page
      .locator('#statistics')
      .filter({ hasText: /fps · \d+ dropped/ })
      .waitFor();
  },
);

test(
  'marked range loops in project time and survives a save',
  { timeout: 45000 },
  async (t) => {
    const directory = await makeFixtureDirectory('live-range-');
    const file = join(directory, 'edit.sequence.ts');
    await writePreviewTitle(file, 'First', 90);
    const { url, waitForFull } = await startFpsPreview(
      t,
      directory,
      file,
      '15',
    );
    const browser = await launchBrowser(t);
    const page = await browser.newPage();

    await waitForFull();
    await page.goto(url);
    await page.locator(liveFrame).waitFor();
    await page.locator('#timeline').focus();
    async function advance(count: number, frame: number) {
      for (let i = 0; i < count; i++) await page.keyboard.press('ArrowRight');
      await page.locator(liveFrame + '[data-frame="' + frame + '"]').waitFor();
    }
    await advance(6, 6);
    await page.keyboard.press('i');
    await advance(14, 20);
    await page.keyboard.press('o');
    await page.keyboard.press('l');
    assert.equal(
      await page.locator('#clear-range').innerText(),
      'Loop F6–20 ×',
    );
    await page.keyboard.press('Space');
    const video = page.locator(liveVideo + '[data-kind="full"]');
    await video.evaluate(
      (node: HTMLVideoElement) =>
        new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error('No range wrap')),
            3500,
          );
          let wraps = 0;
          node.addEventListener('seeking', () => {
            if (Math.abs(node.currentTime - 0.2) < 0.04 && ++wraps === 2) {
              clearTimeout(timeout);
              resolve();
            }
          });
        }),
    );
    const generation = await video.getAttribute('data-generation');
    await writePreviewTitle(file, 'Second', 90);
    await page
      .locator(liveVideo + ':not([data-generation="' + generation + '"])')
      .waitFor();
    assert.equal(
      await page.locator('#clear-range').innerText(),
      'Loop F6–20 ×',
    );
    await page.keyboard.press('x');
    assert.ok(await page.locator('#clear-range').isHidden());
    await page.locator(liveVideo + '[loop]').waitFor();
    await page.keyboard.press('l');
    assert.equal(
      await page.locator('#loop').getAttribute('aria-pressed'),
      'false',
    );
  },
);

test(
  'cold playback honors the size and FPS settings and loops with either playback source',
  { timeout: 35_000 },
  async (t) => {
    const directory = await makeFixtureDirectory('live-preview-loop-');
    const file = join(directory, 'edit.sequence.ts');
    const ffmpeg = process.env.FFMPEG_PATH ?? 'ffmpeg';
    await run(ffmpeg, [
      '-v',
      'error',
      ...lavfi(
        "color=red:s=128x72:r=60:d=1,drawbox=c=blue:t=fill:enable='mod(n,2)'",
      ),
      ...h264Yuv420,
      join(directory, 'source.mp4'),
    ]);
    await writeVideo(file, {
      canvas: testCanvas(3840, 2160, 60, 31),
      assets: { source: { kind: 'video', path: 'source.mp4' } },
      tracks: [
        testTrack('video', {
          asset: 'source',
          at: 0,
          sourceIn: 0,
          sourceOut: 31,
        }),
      ],
    });
    const { url } = await startFpsPreview(
      t,
      directory,
      file,
      '30',
      false,
      '1920',
    );
    const browserType =
      process.env.OPENCUT_LIVE_BROWSER === 'webkit' ? webkit : chromium;
    const browser = await launchBrowser(t, browserType);
    const page = await browser.newPage({
      viewport: { width: 320, height: 700 },
    });
    await hideFullPlayback(page);
    const openings = [] as { start: number; end: number; resource: string }[];
    let tail: string | undefined;
    const requestedRestart = gate();
    const allowRestart = gate();
    t.after(allowRestart.open);
    await page.route('**/preview', async (route) => {
      const request = route.request().postDataJSON();
      if (request.kind !== 'window') return route.continue();
      delete request.waitForFullMs;
      const response = await route.fetch({ postData: request });
      if (response.ok()) {
        const { start, end, resource } = await response.json();
        if (start === 0) {
          openings.push({ start, end, resource });
          if (openings.length === 3) {
            requestedRestart.open();
            await allowRestart.promise;
            await route.fulfill({ response }).catch(() => {});
            return;
          }
        }
        if (start === 20 && end === 31) tail = resource;
      }
      await route.fulfill({ response });
    });
    await page.goto(url);
    await page.locator(liveFrame).waitFor();
    const loopButton = page.getByRole('button', { name: 'Loop', exact: true });
    assert.ok(
      await page
        .locator('.transport')
        .evaluate((element) => element.scrollWidth <= element.clientWidth),
    );
    await loopButton.click();
    assert.equal(await loopButton.getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    await page.locator(liveVideo + '[data-end="20"]').waitFor();
    await requestedRestart.promise;
    await page
      .locator('#status')
      .filter({ hasText: /Buffering… preview request · frame 0 · \d+ ms/ })
      .waitFor();
    await loopButton.click();
    allowRestart.open();
    await page.getByRole('button', { name: 'Play', exact: true }).waitFor();
    await page.locator(liveFrame + '[data-frame="30"]').waitFor();
    assert.equal(await loopButton.getAttribute('aria-pressed'), 'false');
    assert.deepEqual(
      openings,
      Array.from({ length: 3 }, () => openings[0]),
    );
    assert.equal(openings[0]?.start, 0);
    assert.equal(openings[0]?.end, 20);
    assert.ok(tail);
    const inspect = async (resource: string) => {
      const { stdout } = await run('ffprobe', [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,width,height,avg_frame_rate,duration,nb_frames',
        '-of',
        'json',
        new URL('media/' + resource, url).href,
      ]);
      return JSON.parse(stdout).streams;
    };
    const [openingVideo] = await inspect(openings[0].resource);
    assert.deepEqual(
      [
        openingVideo.width,
        openingVideo.height,
        openingVideo.avg_frame_rate,
        openingVideo.nb_frames,
      ],
      [1920, 1080, '30/1', '10'],
    );
    const { stdout: pixels } = await run(
      ffmpeg,
      [
        ...quietInput(new URL('media/' + openings[0].resource, url).href),
        '-vf',
        'scale=2:2',
        ...rgbPipe,
      ],
      { encoding: 'buffer' },
    );
    assert.equal(pixels.length, 10 * 12);
    for (let index = 0; index < pixels.length; index += 3)
      assert.ok(
        pixels[index]! > pixels[index + 2]! + 80,
        'expected even red frames',
      );
    const [tailVideo, tailAudio] = await inspect(tail);
    assert.equal(tailVideo.nb_frames, '5');
    assert.ok(Math.abs(Number(tailVideo.duration) - 11 / 60) < 0.000002);
    assert.ok(Math.abs(Number(tailAudio.duration) - 11 / 60) < 0.0011);
    const complete = await browser.newPage();
    await complete.goto(url);
    await complete.waitForFunction(async () => {
      const snapshot = (await (await fetch('snapshot')).json()) as Snapshot;
      return Boolean(snapshot.lastGood?.full);
    });
    await complete.getByRole('button', { name: 'Loop', exact: true }).click();
    await complete.getByRole('button', { name: 'Play', exact: true }).click();
    await complete.locator(liveVideo + '[data-kind="full"][loop]').evaluate(
      (video: HTMLVideoElement) =>
        new Promise<void>((resolve, reject) => {
          let last = 0;
          let wraps = 0;
          const timeout = setTimeout(
            () => reject(new Error('Full preview did not loop')),
            4_000,
          );
          const monitor = {
            sample(_: number, { mediaTime }: VideoFrameCallbackMetadata) {
              if (mediaTime < last && ++wraps === 2) {
                clearTimeout(timeout);
                resolve();
              } else {
                last = mediaTime;
                video.requestVideoFrameCallback(monitor.sample);
              }
            },
          };
          video.requestVideoFrameCallback(monitor.sample);
        }),
    );
  },
);

test(
  'window playback stages the next range and preserves frame and audio continuity',
  { timeout: 65_000 },
  async (t) => {
    const directory = await testDirectory(t, 'live-window-playback-');
    await run('ffmpeg', [
      '-v',
      'error',
      ...lavfi('sine=frequency=480:sample_rate=48000:duration=25'),
      join(directory, 'tone.wav'),
    ]);
    const file = join(directory, 'window.sequence.ts');
    await writeVideo(file, {
      canvas: testCanvas(128, 72, fraction(30_000, 1001), 740),
      assets: { tone: { kind: 'audio', path: 'tone.wav' } },
      tracks: [testTrack('audio', { asset: 'tone', at: 0, sourceOut: 740 })],
    });
    const { url, diagnostics: stderr } = await openPreview(t, file, undefined, [
      '--size',
      '128',
    ]);
    let pageErrors = '';
    const browser = await launchBrowser(t);
    const page = await browser.newPage();
    page.on('pageerror', (error) => {
      pageErrors += `\n${error.message}`;
    });
    await hideFullPlayback(page);
    const fourth = gate();
    const requestedFourth = gate();
    t.after(fourth.open);
    const requests: { frame: number; waitForFullMs?: number }[] = [];
    const beforeBoundary: number[] = [];
    let windowsOnly = true;
    await page.route('**/preview', async (route) => {
      const request = route.request().postDataJSON();
      if (request.kind === 'window') {
        requests.push({
          frame: request.frame,
          waitForFullMs: request.waitForFullMs,
        });
        if (windowsOnly && (request.frame === 150 || request.frame === 300)) {
          const stillPlaying = await page.evaluate(() => {
            const node = document.querySelector<HTMLVideoElement>(
              'video[data-kind="window"]:not([data-staged])',
            );
            return Boolean(node && !node.ended && !node.paused);
          });
          if (stillPlaying) beforeBoundary.push(request.frame);
        }
        if (windowsOnly && request.frame === 150) await delay(4_000);
        if (windowsOnly && request.frame === 450) {
          requestedFourth.open();
          await fourth.promise;
        }
        if (windowsOnly) {
          delete request.waitForFullMs;
          await route.continue({ postData: request }).catch(() => {});
          return;
        }
      }
      await route.continue().catch(() => {});
    });
    await page.goto(url);
    const still = page.locator(liveFrame);
    await still.waitFor();
    const seed = await page.request.post(new URL('preview', url).href, {
      headers: { Origin: new URL(url).origin },
      data: {
        protocol: 1,
        clientId: '1111111111111111',
        requestId: 1,
        generation: Number(await still.getAttribute('data-generation')),
        kind: 'window',
        frame: 20,
      },
    });
    assert.equal(seed.status(), 200);
    const cached = (await seed.json()) as { resource: string; end: number };
    assert.equal(cached.end, 150);
    const audioClip = await page.locator('.audio-clip').boundingBox();
    assert.ok(audioClip);
    const seekFrame = 20;
    await page.mouse.click(
      audioClip.x + (audioClip.width * (seekFrame + 0.5)) / 740,
      audioClip.y + audioClip.height / 2,
    );
    await page
      .locator(liveFrame + '[data-frame="' + seekFrame + '"]')
      .waitFor();
    await page.locator('#zoom').evaluate((slider: HTMLInputElement) => {
      slider.value = slider.max;
      slider.dispatchEvent(new Event('input'));
    });
    const initialWindow = page.waitForResponse(
      (response) =>
        response.url().endsWith('/preview') &&
        response.request().postDataJSON()?.kind === 'window' &&
        response.request().postDataJSON()?.frame === seekFrame,
    );
    await page.evaluate(() => {
      const audio = new AudioContext({ sampleRate: 48_000 });
      const processor = audio.createScriptProcessor(512, 1, 1);
      const plays = {
        windows: [] as { frame: number; start: number; end: number }[],
        presentation: [] as {
          start: number;
          firstAt: number;
          lastAt: number;
        }[],
        requestedAt: 0,
        audible: [] as boolean[],
        sample(node: HTMLVideoElement) {
          node.requestVideoFrameCallback((_, frame) => {
            if (!node.isConnected) return;
            if (
              node.dataset.kind === 'window' &&
              node.dataset.staged === undefined
            ) {
              const start = Number(node.dataset.start);
              const at = frame.expectedDisplayTime;
              const previous = this.presentation.at(-1);
              if (previous?.start === start) previous.lastAt = at;
              else this.presentation.push({ start, firstAt: at, lastAt: at });
            }
            this.sample(node);
          });
        },
        scan() {
          const picture = document.querySelector('#picture')!;
          for (const node of picture.querySelectorAll('video')) {
            if (!connected.has(node)) {
              connected.add(node);
              audio.createMediaElementSource(node).connect(processor);
              this.sample(node);
            }
            if (
              node.dataset.staged !== undefined ||
              node.dataset.kind !== 'window'
            )
              continue;
            const start = Number(node.dataset.start);
            if (start === this.windows.at(-1)?.start) continue;
            this.windows.push({
              frame: Number(node.dataset.frame),
              start,
              end: Number(node.dataset.end),
            });
          }
        },
      };
      const connected = new WeakSet<HTMLVideoElement>();
      processor.onaudioprocess = (event) => {
        const samples = event.inputBuffer.getChannelData(0);
        const rms = Math.sqrt(
          samples.reduce((sum, value) => sum + value * value, 0) /
            samples.length,
        );
        plays.audible.push(rms > 0.025);
        event.outputBuffer.getChannelData(0).set(samples);
      };
      processor.connect(audio.destination);
      const observe = new MutationObserver(() => plays.scan());
      observe.observe(document.querySelector('#picture')!, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-kind', 'data-staged', 'data-start'],
      });
      document.getElementById('play')!.addEventListener(
        'click',
        () => {
          plays.requestedAt = performance.now();
          void audio.resume();
        },
        { once: true },
      );
      Object.assign(window, { windowPlaybackEvidence: plays });
    });
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    assert.equal(
      (await (await initialWindow).json()).resource,
      cached.resource,
    );
    await page.waitForFunction(
      () => {
        const playing = document.querySelector<HTMLElement>(
          'video[data-kind="window"]:not([data-staged])',
        );
        return Number(playing?.dataset.frame) >= 420;
      },
      undefined,
      { timeout: 35_000 },
    );
    const timelineScroll = await page.locator('#timeline').evaluate((view) => {
      const viewport = view.getBoundingClientRect();
      const head = view
        .querySelector('.head:not(.target)')!
        .getBoundingClientRect();
      return {
        left: view.scrollLeft,
        visible: head.left >= viewport.left && head.right <= viewport.right,
      };
    });
    assert.ok(
      timelineScroll.left > 0 && timelineScroll.visible,
      JSON.stringify(timelineScroll),
    );
    const evidence = await page.evaluate(
      () =>
        (
          window as Window & {
            windowPlaybackEvidence?: {
              windows: { frame: number; start: number; end: number }[];
              presentation: {
                start: number;
                firstAt: number;
                lastAt: number;
              }[];
              requestedAt: number;
              audible: boolean[];
            };
          }
        ).windowPlaybackEvidence!,
    );
    assert.deepEqual(evidence.windows, [
      { frame: seekFrame, start: 10, end: 150 },
      { frame: 150, start: 150, end: 300 },
      { frame: 300, start: 300, end: 450 },
    ]);
    assert.deepEqual(
      requests.slice(0, 3).map(({ frame }) => frame),
      [seekFrame, 150, 300],
    );
    assert.deepEqual(beforeBoundary, [150, 300]);
    assert.deepEqual(
      evidence.presentation.map(({ start }) => start),
      [10, 150, 300],
      stderr() + pageErrors,
    );
    const firstFrameMs =
      evidence.presentation[0]!.firstAt - evidence.requestedAt;
    const windowExtraMs = evidence.presentation
      .slice(1)
      .map(({ firstAt }, index) =>
        Math.max(0, firstAt - evidence.presentation[index]!.lastAt - 1001 / 30),
      );
    const audible = evidence.audible.slice(
      evidence.audible.indexOf(true),
      evidence.audible.lastIndexOf(true) + 1,
    );
    assert.ok(audible.length > 1000, stderr() + pageErrors);
    let gapBlocks = 0;
    let longest = 0;
    for (const heard of audible) {
      gapBlocks = heard ? 0 : gapBlocks + 1;
      longest = Math.max(longest, gapBlocks);
    }
    t.diagnostic(
      `Longest audio dropout across two window boundaries: ${((longest * 512) / 48).toFixed(1)} ms`,
    );
    t.diagnostic(
      'Live Preview window presentation ' +
        JSON.stringify({ firstFrameMs, windowExtraMs }),
    );
    assert.ok(longest <= 9, 'expected no audio stall longer than 96 ms');

    await requestedFourth.promise;
    await page.getByRole('button', { name: 'Next frame' }).click();
    await page.locator(liveFrame).waitFor();
    fourth.open();
    assert.equal(await page.locator(liveVideo).count(), 0);

    await page.waitForFunction(async () => {
      const snapshot = (await (await fetch('snapshot')).json()) as Snapshot;
      return Boolean(snapshot.lastGood?.full);
    });
    windowsOnly = false;
    const continuationStart = requests.length;
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    await page.locator(liveVideo + '[data-kind="full"]').waitFor();
    assert.ok(
      requests
        .slice(continuationStart)
        .some(({ waitForFullMs }) => waitForFullMs !== undefined),
    );
  },
);

async function usage(roots: number[], scratch: string) {
  const [processes, entries] = await Promise.all([
    run('/bin/ps', ['-axo', 'pid=,ppid=,rss=']),
    readdir(scratch, { recursive: true, withFileTypes: true }),
  ]);
  const children = processes.stdout
    .trim()
    .split('\n')
    .map((entry) => entry.trim().split(/\s+/).map(Number));
  const visited = new Set<number>();
  const pending = [...roots];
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

async function measureWarmPreview(
  one: Page,
  caption: string,
  until: (predicate: (snapshot: Snapshot) => boolean) => Promise<Snapshot>,
) {
  const metrics = {
    structure: [] as number[],
    picture: [] as number[],
    window: [] as number[],
  };
  let generation = 0;
  for (let sample = -1; sample < 20; sample++) {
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
    if (sample >= 0) metrics.structure.push(performance.now() - started);
    const current = (
      await until(
        (value) =>
          Boolean(value.candidate?.revision) &&
          value.candidate?.timeline.tracks.some((track) =>
            track.items.some(
              (item) => item.id === 'subtitle:intro' && item.label === label,
            ),
          ) === true,
      )
    ).candidate!;
    generation = current.generation;
    await presented(one, generation);
    if (sample >= 0) metrics.picture.push(performance.now() - started);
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
            reject(new Error('Could not decode the measured preview window.'));
          AbortSignal.timeout(20_000).addEventListener(
            'abort',
            () => reject(new Error('Measured preview window did not buffer.')),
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
    if (sample >= 0) metrics.window.push(performance.now() - started);
  }
  const seek: number[] = [];
  const picture = one.locator(
    liveFrame + '[data-generation="' + generation + '"]',
  );
  for (let i = 0; i < 12; i++) {
    const next = Number(await picture.getAttribute('data-frame')) + 1;
    const started = performance.now();
    await one.getByRole('button', { name: 'Next frame' }).click();
    await one
      .locator(
        liveFrame +
          '[data-generation="' +
          generation +
          '"][data-frame="' +
          next +
          '"]',
      )
      .waitFor();
    seek.push(performance.now() - started);
  }
  const samplesMs = { ...metrics, seek };
  const summarize = (quantile: number) =>
    Object.fromEntries(
      Object.entries(samplesMs).map(([key, values]) => [
        key,
        Math.round(
          values.toSorted((a, b) => a - b)[
            Math.ceil(values.length * quantile) - 1
          ]!,
        ),
      ]),
    );
  return { p50Ms: summarize(0.5), p95Ms: summarize(0.95), samplesMs };
}

type TimelineEffect = {
  action: string;
  id: string;
  kind: string;
  frames: Keyframe[];
  delay: number;
  thumbnails: string[];
};

async function traceTimelineMotion(page: Page) {
  await page.evaluate(() => {
    const effects: TimelineEffect[] = [];
    const animate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = function (frames, options) {
      const stage = this.closest<HTMLElement>('.motion-stage');
      if (Array.isArray(frames) && stage)
        effects.push({
          action: stage.dataset.action ?? '',
          id: this.dataset.motionItem ?? '',
          kind: this.dataset.editMotion ?? this.className,
          frames,
          delay: typeof options === 'object' ? (options.delay ?? 0) : 0,
          thumbnails: Array.from(
            this.querySelectorAll('img'),
            (image) => image.dataset.source ?? '',
          ),
        });
      return animate.call(this, frames, options);
    };
    Object.assign(window, { timelineEffects: effects });
  });
  return () =>
    page.evaluate(
      () =>
        (
          window as Window & {
            timelineEffects?: TimelineEffect[];
          }
        ).timelineEffects ?? [],
    );
}

test(
  'packaged Live Preview streams real media, saves and recovers per tab',
  {
    timeout: 240_000,
  },
  async (t) => {
    const directory = await testDirectory(t, 'live-preview-');
    const file = join(directory, 'edit.sequence.ts');
    const source = join(directory, 'source.mp4');
    const ffmpeg = process.env.FFMPEG_PATH ?? 'ffmpeg';
    const rate = '30000/1001';
    await run(
      ffmpeg,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        ...lavfi('testsrc2=size=1920x1080:rate=' + rate),
        ...lavfi('sine=frequency=330:sample_rate=48000'),
        '-t',
        '60',
        '-threads',
        '4',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-g',
        '60',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        source,
      ],
      { timeout: 40_000 },
    );
    await Promise.all([
      run(ffmpeg, [
        '-v',
        'error',
        '-itsoffset',
        '0.5',
        ...lavfi(
          "color=red:s=64x64:r=2:d=1.5,drawbox=c=blue:t=fill:enable='gte(t,1)'",
        ),
        ...lavfi('anullsrc=r=48000:cl=mono:d=2'),
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-fps_mode',
        'passthrough',
        ...singleThreadH264,
        '-bf',
        '0',
        '-c:a',
        'aac',
        join(directory, 'offset-video.mp4'),
      ]),
      run(ffmpeg, [
        '-v',
        'error',
        ...lavfi('color=lime:s=64x64'),
        ...singleFrame,
        join(directory, 'still.png'),
      ]),
      run(ffmpeg, [
        '-v',
        'error',
        ...lavfi(
          "aevalsrc='if(between(t,1,2),0.7*sin(2*PI*330*t),if(between(t,2,3),0.7*sin(2*PI*6000*t),0))':s=48000:d=5",
        ),
        join(directory, 'tone.wav'),
      ]),
    ]);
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
      canvas: testCanvas(1920, 1080, fraction(30000, 1001), 1700),
      assets: {
        movie: { kind: 'video', path: 'source.mp4' },
        tone: { kind: 'audio', path: 'tone.wav' },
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
        {
          id: 'audio',
          name: 'Sound',
          type: 'audio',
          clips: [
            {
              id: 'tone-clip',
              asset: 'tone',
              at: 0,
              sourceIn: 30,
              sourceOut: 120,
            },
          ],
        },
      ],
      subtitles: {
        style: { fontSize: 78 },
        cues: [
          {
            id: 'intro',
            start: fraction(0),
            end: fraction(8),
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
    const benchmark = process.env.OPENCUT_LIVE_BENCHMARK === '1';
    const fixtureSha256 = benchmark
      ? Object.fromEntries(
          await Promise.all(
            [
              'edit.sequence.ts',
              'title.ts',
              'caption.txt',
              'source.mp4',
              'tone.wav',
              'mark.svg',
            ].map(async (name) => [
              name,
              createHash('sha256')
                .update(await readFile(join(directory, name)))
                .digest('hex'),
            ]),
          ),
        )
      : undefined;
    const scratch = join(directory, 'temporary');
    await mkdir(scratch);
    const scratchAlias = join(directory, 'temporary-link');
    await symlink(scratch, scratchAlias, 'dir');
    const tools = join(directory, 'tools');
    const waveformTimeout = join(directory, 'waveform-timeout');
    await mkdir(tools);
    await writeFile(
      join(tools, 'ffmpeg'),
      `#!/bin/sh
export PATH="$OPENCUT_TEST_ORIGINAL_PATH"
for argument do
  if [ "$OPENCUT_LIVE_BENCHMARK" = 1 ]; then break; fi
  if [ "$argument" = aresample=48000:async=1:first_pts=0 ]; then
    if mkdir "$OPENCUT_TEST_WAVEFORM_TIMEOUT" 2>/dev/null; then
      printf '%s\n' "$$" > "$OPENCUT_TEST_WAVEFORM_TIMEOUT/pid"
      exec sleep 15
    fi
    if mkdir "$OPENCUT_TEST_WAVEFORM_TIMEOUT/failed" 2>/dev/null; then
      exit 1
    fi
  fi
done
exec "$OPENCUT_TEST_FFMPEG" "$@"
`,
      { mode: 0o700 },
    );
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
        env: {
          ...process.env,
          OPENCUT_LIVE_TIMINGS: '1',
          OPENCUT_TEST_ORIGINAL_PATH: process.env.PATH,
          OPENCUT_TEST_FFMPEG: ffmpeg,
          OPENCUT_TEST_WAVEFORM_TIMEOUT: waveformTimeout,
          PATH: tools + ':' + process.env.PATH,
          TMPDIR: scratchAlias,
        },
      },
    );
    const exited = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    });
    const peak = { rss: 0, scratch: 0 };
    let viewerPid: number | undefined;
    let sampling = false;
    if (benchmark && child.pid) {
      const pid = child.pid;
      const interval = setInterval(() => {
        if (sampling) return;
        sampling = true;
        void usage(viewerPid === undefined ? [pid] : [pid, viewerPid], scratch)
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
    const browserType = chosen === 'webkit' ? webkit : chromium;
    const launch = executablePath ? { executablePath } : {};
    const server = benchmark
      ? await browserType.launchServer({ ...launch, host: '127.0.0.1' })
      : undefined;
    if (server) {
      t.after(() => server.close());
      viewerPid = server.process().pid;
      assert.ok(viewerPid, 'expected a viewer process to account for');
    }
    const browser = server
      ? await browserType.connect(server.wsEndpoint())
      : await browserType.launch(launch);
    if (!server) t.after(() => browser.close());
    const one = await browser.newPage({
      viewport: { width: 1100, height: 800 },
    });
    const faults: string[] = [];
    one.on('pageerror', (error) => faults.push(error.message));
    async function stopPreview() {
      child.kill('SIGINT');
      const [code] = await exited;
      assert.equal(code, 130);
      await assert.rejects(fetch(base + 'snapshot'));
      assert.deepEqual(await readdir(scratch), []);
    }
    if (benchmark) {
      await one.goto(base);
      const initial = (
        await until((value) => Boolean(value.candidate?.revision))
      ).candidate!;
      await presented(one, initial.generation);
      const times = await measureWarmPreview(one, caption, until);
      assert.ok(peak.rss > 0, 'expected samples from the service and viewer');
      t.diagnostic(
        'Live Preview benchmark ' +
          JSON.stringify({
            ...times,
            peakServiceAndViewerMiB: Math.round(peak.rss / 1024 ** 2),
            peakServiceScratchMiB: Math.round(peak.scratch / 1024 ** 2),
            cli,
            fixtureSha256,
            preview: {
              size: 640,
              cache: 'warm after one unmeasured save',
              frameRate: rate,
            },
            host: {
              platform: process.platform,
              arch: process.arch,
              release: release(),
              cpu: cpus()[0]?.model,
              parallelism: availableParallelism(),
            },
            browser: browser.version(),
            node: process.version,
            ffmpeg: (await run(ffmpeg, ['-version'])).stdout.split('\n')[0],
          }),
      );
      assert.deepEqual(faults, []);
      await stopPreview();
      return;
    }
    const thumbnailResponses = new Map<string, BrowserResponse>();
    one.on('response', (response) => {
      if (response.url().startsWith(base + 'thumbnail/'))
        thumbnailResponses.set(response.url(), response);
    });
    const initialLease = one
      .waitForResponse(
        (response) =>
          response.url() === base + 'lease' &&
          response.status() === 204 &&
          typeof response.request().postDataJSON()?.generation === 'number',
      )
      .catch(() => null);
    const busyWaveform = gate();
    t.after(() => busyWaveform.open());
    let waveformAttempts = 0;
    const waveformStatuses: number[] = [];
    one.on('response', (response) => {
      if (response.url().endsWith('/clip%3Atone-clip'))
        waveformStatuses.push(response.status());
    });
    await one.route('**/waveform/*/clip%3Atone-clip', async (route) => {
      waveformAttempts++;
      if (waveformAttempts === 1) {
        await busyWaveform.promise;
        await route.fulfill({ status: 503 });
      } else if (waveformAttempts === 2) await route.abort('connectionreset');
      else await route.continue();
    });
    let thumbnailAttempts = 0;
    await one.route('**/thumbnail/*/clip%3Apicture/1', async (route) => {
      if (++thumbnailAttempts === 1) await route.fulfill({ status: 503 });
      else await route.continue();
    });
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
    const tiles = one.locator('[data-item="clip:picture"] .clip-thumbnail');
    assert.equal(
      await tiles.count(),
      3,
      JSON.stringify(initial.timeline.tracks[0]),
    );
    await one.waitForFunction(() => {
      const tiles = [
        ...document.querySelectorAll(
          '[data-item="clip:picture"] .clip-thumbnail',
        ),
      ];
      return (
        tiles.length === 3 &&
        tiles.every((tile) =>
          getComputedStyle(tile).backgroundImage.startsWith('url("blob:'),
        )
      );
    });
    const sizes = await tiles.evaluateAll((elements) =>
      Promise.all(
        elements.map(async (element) => {
          const image = new Image();
          image.src = getComputedStyle(element).backgroundImage.slice(5, -2);
          await image.decode();
          return image.naturalWidth;
        }),
      ),
    );
    assert.ok(sizes.every((width) => width > 0 && width <= 120));
    for (const slot of [0, 1, 2]) {
      const url =
        base + 'thumbnail/' + initial.generation + '/clip%3Apicture/' + slot;
      const image = thumbnailResponses.get(url);
      assert.equal(image?.status(), 200, url + '\n' + diagnostics);
      assert.equal(image?.headers()['content-type'], 'image/jpeg');
    }
    assert.equal(thumbnailAttempts, 2);
    await one.unroute('**/thumbnail/*/clip%3Apicture/1');
    const wave = one.locator('[data-item="clip:tone-clip"] .clip-waveform');
    const firstCanvas = await wave.elementHandle();
    assert.equal(waveformAttempts, 1);
    busyWaveform.open();
    await one
      .locator('[data-item="clip:tone-clip"] .clip-waveform[data-ready]')
      .waitFor();
    assert.equal(await firstCanvas.getAttribute('data-ready'), '');
    assert.equal(waveformAttempts, 5);
    assert.deepEqual(waveformStatuses, [503, 503, 503, 200]);
    const timedOutCodec = Number(await readFile(join(waveformTimeout, 'pid')));
    assert.ok(timedOutCodec > 1);
    assert.throws(() => process.kill(timedOutCodec, 0), { code: 'ESRCH' });
    await one.unroute('**/waveform/*/clip%3Atone-clip');
    const signal = await wave.evaluate((element) => {
      const canvas = element as HTMLCanvasElement;
      const context = canvas.getContext('2d')!;
      return (
        [
          [0.15, 7],
          [0.55, 7],
          [0.75, 7],
          [0.75, 12],
        ] as const
      ).map(
        ([fraction, y]) =>
          context.getImageData(
            Math.floor((canvas.width * fraction) / 2) * 2,
            y,
            1,
            1,
          ).data[3],
      );
    });
    assert.equal(signal[0], 255);
    assert.equal(signal[1], 255);
    assert.equal(signal[2], 0);
    assert.ok(signal[3]! > 0);
    const audio = initial.timeline.tracks
      .flatMap((track) => track.items)
      .find(({ id }) => id === 'clip:tone-clip');
    assert.equal(audio?.hasWaveform, true);
    assert.ok(!Object.hasOwn(audio!, 'waveform'));
    assert.equal(
      (await fetch(base + 'waveform/' + initial.generation + '/clip%3Apicture'))
        .status,
      404,
    );

    await one.getByRole('button', { name: 'Next frame' }).click();
    await one.waitForSelector(liveFrame + '[data-frame="1"]');
    assert.equal((await readFile(evals, 'utf8')).trim().split('\n').length, 1);
    const oldFrame = await one.locator(liveFrame).getAttribute('src');
    assert.ok(oldFrame);
    const png = await fetch(base + oldFrame);
    assert.equal(png.headers.get('content-type'), 'image/png');
    assert.ok((await png.arrayBuffer()).byteLength > 500);

    assert.ok(
      await initialLease,
      'the first tab leased its displayed revision',
    );
    const second = await browser.newPage();
    await second.goto(base);
    await presented(second, initial.generation);

    const unstall = gate();
    t.after(() => unstall.open());
    const holdReplacement = async (route: Route) => {
      if (route.request().postDataJSON()?.generation !== initial.generation)
        await unstall.promise;
      await route.continue();
    };
    await one.route('**/preview', holdReplacement);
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
    await presented(second, candidate.generation);
    await until((value) => value.lastGood?.generation === candidate.generation);
    const frameMs = performance.now() - changedAt;
    assert.equal(
      await one.locator(liveFrame).getAttribute('data-generation'),
      String(initial.generation),
    );
    for (const [path, mime] of [
      ['thumbnail/' + initial.generation + '/clip%3Apicture/1', 'image/jpeg'],
      [
        'waveform/' + initial.generation + '/clip%3Atone-clip',
        'application/octet-stream',
      ],
    ]) {
      const media = await fetch(base + path);
      assert.equal(media.status, 200, path);
      assert.equal(media.headers.get('content-type'), mime);
      assert.ok((await media.arrayBuffer()).byteLength > 0);
    }
    unstall.open();
    await presented(one, candidate.generation);
    await one.unroute('**/preview', holdReplacement);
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

    const reduced = await browser.newPage({ reducedMotion: 'reduce' });
    for (const viewer of [one, second, reduced]) {
      await viewer.route('**/thumbnail/*/*/*', async (route) => {
        const response = await route.fetch({ maxRedirects: 0 });
        try {
          await route.fulfill({ response });
        } finally {
          await response.dispose();
        }
      });
    }
    await reduced.goto(base);
    await presented(reduced, noop.generation);
    const motion = await traceTimelineMotion(one);
    const reducedMotion = await traceTimelineMotion(reduced);
    const revision = {
      ...definition,
      canvas: { ...definition.canvas, durationFrames: 1650 },
      assets: {
        ...definition.assets,
        alternate: { kind: 'video', path: 'source.mp4' },
        offset: { kind: 'video', path: 'offset-video.mp4' },
        still: { kind: 'image', path: 'still.png' },
      },
      tracks: [
        {
          ...definition.tracks[0],
          clips: [
            { id: 'picture', asset: 'movie', at: 0, sourceOut: 123 },
            {
              id: 'right',
              asset: 'movie',
              at: 123,
              sourceIn: 123,
              sourceOut: 1650,
            },
          ],
        },
        {
          ...definition.tracks[1],
          clips: [
            { id: 'incoming', asset: 'mark', at: 95, duration: 75 },
            { id: 'ripple-near', asset: 'mark', at: 183, duration: 14 },
            { id: 'ripple-far', asset: 'mark', at: 227, duration: 18 },
          ],
        },
        {
          id: 'detail',
          name: 'Details',
          type: 'video',
          clips: [
            {
              id: 'swap',
              asset: 'movie',
              at: 20,
              sourceIn: 201,
              sourceOut: 293,
            },
            {
              id: 'slip',
              asset: 'movie',
              at: 112,
              sourceIn: 300,
              sourceOut: 370,
            },
          ],
        },
        definition.tracks[2],
        {
          id: 'thumbnail-samples',
          name: 'Thumbnail samples',
          type: 'video',
          clips: [
            { id: 'tail-thumbnail', asset: 'movie', at: 139, sourceOut: 15 },
            { id: 'still-thumbnail', asset: 'movie', at: 206, sourceOut: 75 },
          ],
        },
      ],
    };
    await writeFile(
      save,
      script.replace(JSON.stringify(definition), JSON.stringify(revision)),
    );
    await rename(save, file);
    const motionRevision = (
      await until(
        (value) =>
          value.candidate?.generation !== noop.generation &&
          Boolean(value.candidate?.revision),
      )
    ).candidate!;
    assert.deepEqual(motionRevision.diff.splits, [
      { original: 'clip:picture', left: 'clip:picture', right: 'clip:right' },
    ]);
    await presented(one, motionRevision.generation);
    await presented(reduced, motionRevision.generation);
    await one
      .locator(
        `#timeline-motion[data-queued-generation="${motionRevision.generation}"][data-remaining="0"]`,
      )
      .waitFor({ state: 'attached' });
    const effects = await motion();
    assert.ok(effects.some(({ kind }) => kind === 'motion-cut'));
    const trailActions = (animations: TimelineEffect[]) =>
      new Set(
        animations
          .filter(
            ({ kind, frames }) => kind === 'edit-glyph' && frames.length === 37,
          )
          .map(({ action }) => action),
      );
    const firstTrails = trailActions(effects);
    for (const action of ['split', 'removed'])
      assert.ok(firstTrails.has(action), `Missing ${action} trail`);
    assert.deepEqual(
      effects.filter(({ kind }) => kind === 'split').map(({ id }) => id),
      ['clip:picture', 'clip:right'],
    );
    const arrival = effects.find(
      ({ id, kind }) => id === 'clip:incoming' && kind === 'added',
    );
    assert.match(String(arrival?.frames[0]?.transform), /translate.*rotate/);
    assert.match(String(arrival?.frames[2]?.transform), /scale\(1\.\d+/);
    assert.ok(
      effects.some(
        ({ kind, frames }) =>
          kind.includes('exit') &&
          frames.some(({ transform }) => transform === 'scale(.05, .68)'),
      ),
    );
    assert.ok(
      effects.filter(({ kind }) => kind === 'motion-spark').length >= 10,
    );
    assert.deepEqual(await reducedMotion(), []);
    assert.equal(await one.locator(liveFrame).getAttribute('data-frame'), '1');
    assert.equal(
      await reduced.locator('[data-item="clip:incoming"]').count(),
      1,
    );
    await one.waitForFunction(
      () =>
        !document.querySelector(
          '.motion-cut, .motion-spark, .exit, [data-edit-motion]',
        ),
    );

    const extra = {
      ...revision,
      tracks: [
        {
          ...revision.tracks[0],
          clips: [{ id: 'picture', asset: 'movie', at: 0, sourceOut: 1650 }],
        },
        {
          ...revision.tracks[1],
          clips: [
            { id: 'incoming', asset: 'mark', at: 95, duration: 85 },
            { id: 'ripple-near', asset: 'mark', at: 193, duration: 14 },
            { id: 'ripple-far', asset: 'mark', at: 237, duration: 18 },
          ],
        },
        {
          ...revision.tracks[2],
          clips: [
            {
              id: 'swap',
              asset: 'alternate',
              at: 20,
              sourceIn: 201,
              sourceOut: 293,
            },
            {
              id: 'slip',
              asset: 'movie',
              at: 112,
              sourceIn: 312,
              sourceOut: 382,
            },
          ],
        },
        revision.tracks[3],
        {
          ...revision.tracks[4],
          clips: [
            {
              id: 'tail-thumbnail',
              asset: 'offset',
              at: 139,
              sourceIn: fraction(1),
              sourceOut: fraction(3, 2),
            },
            { id: 'still-thumbnail', asset: 'still', at: 206, duration: 75 },
          ],
        },
      ],
      transitions: [
        {
          kind: 'cross-dissolve',
          id: 'opening-transition',
          from: 'swap',
          to: 'slip',
          frames: 19,
        },
      ],
    };
    await writeFile(
      save,
      script.replace(JSON.stringify(definition), JSON.stringify(extra)),
    );
    await rename(save, file);
    const secondMotion = (
      await until(
        (value) =>
          Boolean(value.candidate?.revision) &&
          value.generation > motionRevision.generation,
      )
    ).candidate!;
    assert.deepEqual(secondMotion.diff.joins, [
      { original: 'clip:picture', left: 'clip:picture', right: 'clip:right' },
    ]);
    assert.deepEqual(secondMotion.diff.ripples, [
      { at: 170, items: ['clip:ripple-near', 'clip:ripple-far'] },
    ]);
    assert.equal(
      secondMotion.diff.items.find(({ id }) => id === 'clip:swap')?.kind,
      'replaced',
    );
    assert.equal(
      secondMotion.diff.items.find(({ id }) => id === 'clip:slip')?.direction,
      1,
    );
    await presented(one, secondMotion.generation);
    await presented(reduced, secondMotion.generation);
    await one
      .locator(
        `#timeline-motion[data-queued-generation="${secondMotion.generation}"][data-remaining="0"]`,
      )
      .waitFor({ state: 'attached' });
    const nextEffects = (await motion()).slice(effects.length);
    const nextTrails = trailActions(nextEffects);
    for (const action of [
      'joined',
      'ripple',
      'replaced',
      'slipped',
      'transition-added',
    ])
      assert.ok(nextTrails.has(action), `Missing ${action} trail`);
    assert.ok(
      nextEffects.some(
        ({ id, kind }) => id === 'clip:picture' && kind === 'joined',
      ),
    );
    assert.deepEqual(
      nextEffects
        .filter(({ kind }) => kind === 'ripple')
        .map(({ id, delay }) => ({ id, delay })),
      [
        { id: 'clip:ripple-near', delay: 0 },
        { id: 'clip:ripple-far', delay: 0 },
      ],
    );
    assert.ok(nextEffects.some(({ kind }) => kind === 'motion-wipe'));
    assert.ok(nextEffects.some(({ kind }) => kind === 'motion-trim-edge'));
    assert.ok(
      nextEffects.some(
        ({ id, kind, frames }) =>
          id === 'clip:slip' &&
          kind === 'slipped' &&
          frames.every(({ transform }) => !transform),
      ),
    );
    assert.ok(
      nextEffects.some(
        ({ id, kind }) =>
          id === 'transition:opening-transition' && kind === 'transition-added',
      ),
    );
    assert.deepEqual(await reducedMotion(), []);
    const items = secondMotion.timeline.tracks.flatMap((track) => track.items);
    assert.equal(
      items.find(({ id }) => id === 'transition:opening-transition')?.anchor,
      112,
    );
    const slip = items.find(({ id }) => id === 'clip:slip');
    assert.equal(slip?.hasThumbnails, true);
    assert.ok(!Object.hasOwn(slip!, 'thumbnail'));
    assert.ok(!Object.hasOwn(slip!, 'source'));
    const thumbnail = (id: string, slot: number) =>
      'thumbnail/' +
      secondMotion.generation +
      '/' +
      encodeURIComponent(id) +
      '/' +
      slot;
    assert.deepEqual(
      nextEffects
        .filter(({ kind }) => kind === 'motion-filmstrip')
        .map(({ thumbnails }) => thumbnails),
      [
        'clip:swap',
        'clip:slip',
        'clip:tail-thumbnail',
        'clip:still-thumbnail',
      ].map((id) => [0, 1, 2].map((slot) => thumbnail(id, slot))),
    );
    const stillTile = reduced.locator(
      '[data-item="clip:still-thumbnail"] .clip-thumbnail',
    );
    await stillTile.waitFor();
    assert.equal(await stillTile.count(), 1);
    await reduced.waitForFunction(() =>
      getComputedStyle(
        document.querySelector(
          '[data-item="clip:still-thumbnail"] .clip-thumbnail',
        )!,
      ).backgroundImage.startsWith('url("blob:'),
    );
    async function fetchThumbnail(id: string, slot: number) {
      const path = thumbnail(id, slot);
      const response = await fetch(base + path);
      assert.equal(response.status, 200, path + '\n' + diagnostics);
      assert.equal(response.headers.get('content-type'), 'image/jpeg', path);
      return response;
    }
    const sample = await fetchThumbnail('clip:slip', 1);
    assert.deepEqual(
      new Uint8Array(await sample.arrayBuffer()).slice(0, 2),
      new Uint8Array([255, 216]),
    );
    assert.equal((await fetch(base + thumbnail('clip:slip', 3))).status, 404);
    assert.equal(
      (await fetch(base + thumbnail('clip:missing', 0))).status,
      404,
    );
    for (const [clip, channel] of [
      ['clip:tail-thumbnail', 2],
      ['clip:still-thumbnail', 1],
    ] as const) {
      for (const slot of [0, 1, 2]) {
        const image = await fetchThumbnail(clip, slot);
        const label = clip + ' slot ' + slot;
        const path = join(directory, 'sample.jpg');
        await writeFile(path, new Uint8Array(await image.arrayBuffer()));
        const { stdout: rgb } = await run(
          ffmpeg,
          [
            ...quietInput(path),
            '-frames:v',
            '1',
            '-vf',
            'scale=1:1',
            ...rgbPipe,
          ],
          { encoding: 'buffer' },
        );
        assert.equal(rgb.length, 3, label);
        assert.ok(
          rgb.every((value, index) =>
            index === channel ? value > 220 : value < 30,
          ),
          label,
        );
      }
    }
    assert.equal(await one.locator(liveFrame).getAttribute('data-frame'), '1');
    await reduced.close();

    await copyFile(caption, caption + '.new');
    await writeFile(caption + '.new', 'Final line');
    await rename(caption + '.new', caption);
    await until(
      (value) =>
        value.generation > secondMotion.generation &&
        Boolean(value.candidate?.revision),
    );
    assert.deepEqual(faults, []);
    t.diagnostic(diagnostics.trim());

    await stopPreview();
  },
);

test(
  'review gestures leave the source untouched and selection follows stable IDs',
  { timeout: 60000 },
  async (t) => {
    const directory = await makeFixtureDirectory('review-only-');
    const edit = join(directory, 'review.sequence.ts');
    const initial = `// @opencut-edit
export default {
  canvas:{width:128,height:72,frameRate:30,durationFrames:90},
  tracks:[{id:"titles",type:"text",clips:[{id:"card",at:0,duration:72,text:{content:"First"}}]}]
};
`;
    await writeFile(edit, initial);
    const { url, waitForFull } = await startFpsPreview(
      t,
      directory,
      edit,
      '15',
    );
    const browser = await launchBrowser(t);
    const page = await browser.newPage();
    await page.goto(url);
    await waitForFull();
    await page.locator(liveFrame).waitFor();
    const snapshot = await page.evaluate(
      async () => (await (await fetch('snapshot')).json()).lastGood,
    );
    assert.equal('sourceEdits' in snapshot.timeline, false);
    assert.equal(
      await page.locator('dialog, input[type=file], textarea').count(),
      0,
    );
    const card = page.locator('.clip[data-item="clip:card"]:not(.ghost)');
    const box = (await card.boundingBox())!;
    const x = box.x + 50;
    const y = box.y + 10;
    const begin = performance.now();
    await beginScrub(page, x, y);
    const preview = page.locator('video[data-scrub]');
    assert.equal(await preview.count(), 1);
    const first = performance.now();
    assert.equal(await page.locator(liveFrame).getAttribute('data-frame'), '0');
    await page.mouse.move(box.x + 82, y);
    await page.mouse.up();
    const settle = performance.now();
    await page
      .locator(liveFrame + '[data-frame="30"]')
      .waitFor({ timeout: 5000 });
    t.diagnostic(
      'Scrub first picture ms ' +
        (first - begin).toFixed(1) +
        ', exact after release ms ' +
        (performance.now() - settle).toFixed(1),
    );
    assert.equal(await preview.count(), 0);
    assert.equal(
      await page.evaluate(() => window.getSelection()?.toString()),
      '',
    );
    const poll = statusPoller(
      url + 'status',
      () => 'selection did not reach viewer status',
    );
    await poll((s) =>
      s.viewers.some(
        (v: { displayedFrame?: { selection?: string } }) =>
          v.displayedFrame?.selection === 'clip:card',
      ),
    );
    await page.locator('#timeline').focus();
    await page.keyboard.press('Escape');
    assert.equal(await card.getAttribute('data-selected'), null);
    const line = (await page.locator('.head:not(.target)').boundingBox())!;
    await page.mouse.click(line.x + 1, y);
    assert.equal(await card.getAttribute('data-selected'), '');
    await page.keyboard.down('Alt');
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(box.x + 122, y);
    assert.equal(
      await card.evaluate((node) => getComputedStyle(node).translate),
      'none',
    );
    await page.mouse.up();
    await page.keyboard.up('Alt');
    await page
      .locator(liveFrame + '[data-frame="45"]')
      .waitFor({ timeout: 5000 });
    assert.equal(await readFile(edit, 'utf8'), initial);
    const second = initial.replace('First', 'Second');
    const gen = await page.locator(liveFrame).getAttribute('data-generation');
    await writeFile(edit, second);
    await page
      .locator(liveFrame + ':not([data-generation="' + gen + '"])')
      .waitFor({ timeout: 8000 });
    assert.equal(await card.getAttribute('data-selected'), '');
    const next = await page.locator(liveFrame).getAttribute('data-generation');
    await writeFile(edit, second.replace('id:"card"', 'id:"replacement"'));
    await page
      .locator(liveFrame + ':not([data-generation="' + next + '"])')
      .waitFor({ timeout: 8000 });
    assert.equal(await page.locator('.clip[data-selected]').count(), 0);
    await poll((s) =>
      s.viewers.some(
        (v: { displayedFrame?: { generation: number; selection?: string } }) =>
          v.displayedFrame &&
          v.displayedFrame.generation > Number(next) &&
          !v.displayedFrame.selection,
      ),
    );
  },
);

test(
  'muted scrub handoff survives a continuous split and rejects a changed layer',
  { timeout: 90000 },
  async (t) => {
    const dir = await makeFixtureDirectory('scrub-handoff-');
    const file = join(dir, 'split.sequence.ts');
    const ffmpeg = process.env.FFMPEG_PATH ?? 'ffmpeg';
    await run(ffmpeg, [
      '-v',
      'error',
      ...lavfi('testsrc2=size=160x90:rate=30:duration=4'),
      '-vf',
      "select='if(lt(t,2),1,not(mod(n,2)))'",
      '-fps_mode',
      'vfr',
      '-c:v',
      'libx264',
      '-g',
      '120',
      '-sc_threshold',
      '0',
      join(dir, 'vfr.mp4'),
    ]);
    const shot = {
      id: 'a',
      at: 0,
      sourceIn: 0,
      sourceOut: 90,
      asset: 'main',
      muted: true,
    };
    const write = (split: boolean, overlay = false) =>
      writeVideo(file, {
        canvas: testCanvas(160, 90, 30, 90),
        assets: { main: { path: 'vfr.mp4', kind: 'video' } },
        tracks: [
          {
            id: 'base',
            type: 'video',
            clips: split
              ? [
                  { ...shot, sourceOut: 45 },
                  { ...shot, id: 'b', at: 45, sourceIn: 45 },
                ]
              : [shot],
          },
          ...(overlay
            ? [
                testTrack(
                  { id: 'title', type: 'text' },
                  {
                    id: 'layer',
                    text: { content: 'Layer' },
                    at: 0,
                    duration: 90,
                  },
                ),
              ]
            : []),
        ],
      });
    await write(false);
    const { url, waitForFull } = await startFpsPreview(t, dir, file, '15');
    const browser = await launchBrowser(t);
    const firstFull = await waitForFull();
    const page = await browser.newPage();
    await page.goto(url);
    await page.locator(liveFrame).waitFor();
    const box = (await page
      .locator('.clip[data-item="clip:a"]')
      .boundingBox())!;
    const drag = async (name: string, offset: number) => {
      const before = performance.now();
      const src = await beginScrub(page, box.x + offset, box.y + 10);
      const first = performance.now();
      await page.mouse.move(box.x + offset + 2, box.y + 10);
      await page.mouse.up();
      const release = performance.now();
      await page
        .locator(
          liveFrame +
            '[data-frame="' +
            Math.floor(((offset + 2) * 30) / 80) +
            '"]',
        )
        .waitFor({ timeout: 6000 });
      t.diagnostic(
        name +
          ' drag ms ' +
          (first - before).toFixed(1) +
          ', exact settle ms ' +
          (performance.now() - release).toFixed(1),
      );
      assert.ok(src, 'expected a muted proxy frame');
      return src;
    };
    const original = await drag('long-GOP VFR', 160);
    assert.ok(original.endsWith(firstFull.resource));
    const generation = async () =>
      page.locator(liveFrame).getAttribute('data-generation');
    const change = async (overlay: boolean) => {
      const old = await generation();
      await write(true, overlay);
      await page
        .locator(liveFrame + ':not([data-generation="' + old + '"])')
        .waitFor({ timeout: 8000 });
    };
    await change(false);
    assert.equal(await drag('continuous split', 80), original);
    await change(true);
    await page.waitForFunction(
      async () => {
        const state = await (await fetch('snapshot')).json();
        return (
          !!state.lastGood?.full &&
          state.lastGood.generation ===
            Number(
              document.querySelector<HTMLImageElement>('img[data-generation]')
                ?.dataset.generation,
            )
        );
      },
      undefined,
      { timeout: 12000 },
    );
    assert.notEqual(await drag('VFR with text', 160), original);
  },
);

test(
  'long preview locates a failed React section and can seek past it',
  { timeout: 60000 },
  async (t) => {
    if (process.platform === 'linux' && process.getuid?.() === 0)
      return t.skip('Sandboxed React graphics require a non-root user');
    const directory = await makeFixtureDirectory('live-lesson-');
    const edit = join(directory, 'lesson.sequence.ts');
    const title = join(directory, 'Title.tsx');
    await writeFile(
      title,
      `
    import {useGraphicFrame} from '@opencut/graphics/react';
    export default function Title(){
      if(useGraphicFrame() === 2) throw new Error('empty caption');
      return <svg width="128" height="72"/>;
    }
  `,
    );
    await writeVideo(edit, {
      canvas: testCanvas(128, 72, 24, 21962),
      assets: {
        title: {
          kind: 'graphic',
          renderer: 'react',
          path: 'Title.tsx',
          durationFrames: 24,
        },
      },
      tracks: [
        testTrack('text', {
          at: 0,
          duration: 21962,
          text: { content: 'Lesson' },
        }),
        testTrack('video', {
          id: 'lesson-title',
          asset: 'title',
          at: 3240,
          sourceOut: 24,
        }),
      ],
    });
    const { url, statusUrl, diagnostics } = await openPreview(
      t,
      edit,
      directory,
      ['--fps', '12'],
    );
    const browser = await launchBrowser(t);
    const page = await browser.newPage();
    const playTitle = async () => {
      await page.keyboard.press('Shift+ArrowRight');
      await page.locator(liveFrame + '[data-frame="3240"]').waitFor();
      await page.keyboard.press('Space');
    };
    await page.goto(url);
    await page.locator(liveFrame).waitFor();
    await playTitle();
    await page.locator('#error[open]').waitFor();
    assert.match(
      await page.locator('#diagnostics').innerText(),
      /lesson-title.*02:15.083.*3242.*empty caption/s,
    );
    assert.equal(await page.locator('#status').innerText(), '');
    await statusPoller(
      statusUrl,
      diagnostics,
    )((state) =>
      state.cache?.ranges.some(
        (r: { start: number; state: string }) =>
          r.start === 3240 && r.state === 'failed',
      ),
    );
    await page.keyboard.press('End');
    await page.locator(liveFrame + '[data-frame="21961"]').waitFor();
    assert.equal(await page.locator('#error').isVisible(), false);
    const generation = await page
      .locator(liveFrame)
      .getAttribute('data-generation');
    await writeFile(
      title,
      'export default function Title(){ return <svg width="128" height="72"/>; }',
    );
    await page
      .locator(liveFrame + ':not([data-generation="' + generation + '"])')
      .waitFor();
    await page.keyboard.press('Home');
    await page.locator(liveFrame + '[data-frame="0"]').waitFor();
    await playTitle();
    await page.waitForFunction(
      () =>
        Number(
          document
            .querySelector('video[data-generation]')
            ?.getAttribute('data-frame'),
        ) > 3242,
    );
    assert.equal(await page.locator('#error').isVisible(), false);
  },
);

test(
  'a delayed live edit failure reports the requested frame while playback advances',
  { timeout: 45000 },
  async (t) => {
    const directory = await makeFixtureDirectory('live-error-frame-');
    const edit = join(directory, 'lesson.sequence.ts');
    await writePreviewTitle(edit, 'First', 300);
    const { url, statusUrl, diagnostics } = await openPreview(
      t,
      edit,
      directory,
    );
    const initial = await statusPoller(
      statusUrl,
      diagnostics,
    )((state) => state.playbackReady);
    const browser = await launchBrowser(t);
    const page = await browser.newPage();
    await hideFullPlayback(page);
    const release = gate();
    t.after(release.open);
    await page.route('**/preview', async (route) => {
      const request = route.request().postDataJSON();
      if (
        request.kind !== 'window' ||
        request.generation === initial.latestBuildGeneration
      )
        return route.continue();
      await release.promise;
      await route.fulfill({
        status: 422,
        json: { message: 'replacement failed' },
      });
    });
    await page.goto(url);
    await page.locator(liveFrame).waitFor();
    await page.keyboard.press('Space');
    await page.locator(liveVideo).waitFor();
    const replacement = page.waitForRequest(
      (request) =>
        request.url().endsWith('/preview') &&
        request.postDataJSON().kind === 'window' &&
        request.postDataJSON().generation !== initial.latestBuildGeneration,
    );
    await writePreviewTitle(edit, 'Replacement', 300);
    const { frame, generation } = (await replacement).postDataJSON();
    await page.waitForFunction(
      (frame: number) =>
        Number(
          document
            .querySelector('video[data-generation]')
            ?.getAttribute('data-frame'),
        ) >
        frame + 5,
      frame,
    );
    release.open();
    await page.locator('#error[open]').waitFor();
    const detail = await page.locator('#diagnostics').innerText();
    assert.ok(detail.includes('frame ' + frame + ' · v' + generation), detail);
    assert.match(detail, /replacement failed/);
  },
);

test(
  'an uncached drag starts an exact frame and reuses the pending request on release',
  { timeout: 30000 },
  async (t) => {
    const directory = await makeFixtureDirectory('drag-frame-');
    const edit = join(directory, 'drag.sequence.ts');
    await writeVideo(edit, {
      canvas: testCanvas(640, 360, 30, 90),
      tracks: [
        {
          type: 'text',
          clips: [
            { id: 'card', at: 0, duration: 90, text: { content: 'Drag' } },
          ],
        },
      ],
    });
    const { url } = await startFpsPreview(
      t,
      directory,
      edit,
      '30',
      false,
      '640',
    );
    const browser = await launchBrowser(t);
    const page = await browser.newPage();
    await hideFullPlayback(page);
    await page.goto(url);
    await page.locator(liveFrame).waitFor();
    const box = (await page
      .locator('.clip[data-item="clip:card"]')
      .boundingBox())!;
    const frames: number[] = [];
    const release = gate();
    t.after(release.open);
    await page.route('**/preview', async (route) => {
      const request = route.request().postDataJSON();
      if (request.kind === 'frame') {
        frames.push(request.frame);
        await release.promise;
      }
      await route.continue();
    });
    await page.evaluate(() => {
      const timers: Window = window;
      const schedule = timers.setTimeout;
      timers.setTimeout = (handler, delay, ...args) =>
        delay === 85 ? 0 : schedule(handler, delay, ...args);
    });
    const requested = page.waitForRequest('**/preview', { timeout: 5000 });
    await page.mouse.move(box.x + 82, box.y + 10);
    await page.mouse.down();
    const frame = (await requested).postDataJSON().frame;
    assert.equal(frame, 30);
    await page.mouse.up();
    release.open();
    await page
      .locator(liveFrame + '[data-frame="30"]')
      .waitFor({ timeout: 6000 });
    assert.deepEqual(frames, [30]);
  },
);
