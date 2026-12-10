import { spawn } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { link, lstat, open } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { runMediaTool, withOutputScratch } from '@opencut/media';
import { chromium, type Browser, type Page } from 'playwright-core';
import type { CommandOptions } from './commands.js';
import { livePreviewCommand, type LiveOptions } from './live-preview.js';
import { UsageError } from './usage.js';

const viewport = { width: 1280, height: 720 };
const fps = 30;
type Startup = { url: string; statusUrl: string };
type Status = {
  sourceRevision: number;
  latestBuildSourceRevision: number | null;
  latestSuccessfulBuildGeneration: number | null;
  buildStatus: string;
  adapterStatus: string;
  adapterError: { message: string } | null;
  buildError: { message: string } | null;
  previewError: { generation: number; message: string } | null;
  viewers: { id: string; displayedGeneration: number | null }[];
};
type CapturedFrame = { time: number; data: string };
type Capture = { frames: CapturedFrame[]; displayedAt?: number };

function readLines(input: Readable, signal: AbortSignal) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  const abort = addAbortListener(signal, () => lines.close());
  lines.once('close', () => abort[Symbol.dispose]());
  return lines;
}

async function readStartup(stdout: Readable, signal: AbortSignal) {
  using lines = readLines(stdout, signal);
  const first = await lines[Symbol.asyncIterator]().next();
  signal.throwIfAborted();
  if (first.done)
    throw new Error('Live Preview did not print its session URL.');
  return JSON.parse(first.value) as Startup;
}

async function captureRevision(
  page: Page,
  statusUrl: string,
  viewerId: string,
  after: number,
  frame: number | undefined,
  signal: AbortSignal,
) {
  const expires = performance.now() + 120_000;
  let armed: number | undefined;
  while (performance.now() < expires) {
    const response = await fetch(statusUrl, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    });
    if (!response.ok)
      throw new Error(`Live Preview status returned ${response.status}.`);
    const state = (await response.json()) as Status;
    if (state.adapterStatus === 'failed')
      throw new Error(
        state.adapterError?.message ?? 'Live Preview worker failed.',
      );
    const { sourceRevision, latestSuccessfulBuildGeneration: generation } =
      state;
    if (
      sourceRevision > after &&
      state.latestBuildSourceRevision === sourceRevision
    ) {
      if (state.buildStatus === 'failed')
        throw new Error(
          state.buildError?.message ?? 'Live Preview build failed.',
        );
      if (state.buildStatus === 'succeeded' && generation !== null) {
        if (armed !== generation) {
          armed = generation;
          await page.evaluate(
            (detail) => {
              (globalThis as unknown as EventTarget).dispatchEvent(
                new CustomEvent('opencut-record-generation', { detail }),
              );
            },
            { generation, frame },
          );
        } else if (
          state.viewers.some(
            (viewer) =>
              viewer.id === viewerId &&
              viewer.displayedGeneration === generation,
          )
        ) {
          const time = await page
            .locator(`#picture[data-record-generation="${generation}"]`)
            .getAttribute('data-record-time');
          if (time !== null)
            return { sourceRevision, generation, time: Number(time) };
        } else if (
          state.adapterStatus === 'ready' &&
          state.previewError?.generation === generation
        ) {
          throw new Error(state.previewError.message);
        }
      }
    }
    await delay(50, undefined, { signal });
  }
  throw new Error(
    'Timed out waiting for the recording browser to display a saved revision.',
  );
}

async function recordBrowser(
  browser: Browser,
  { url, statusUrl }: Startup,
  images: string,
  json: boolean | undefined,
  signal: AbortSignal,
) {
  const page = await browser.newPage({
    viewport,
    reducedMotion: 'no-preference',
  });
  page.setDefaultTimeout(10_000);
  await page.goto(`${url}?record=1`);
  const viewerId = await page
    .locator('#picture')
    .getAttribute('data-record-viewer');
  if (!viewerId)
    throw new Error('The Live Preview recording browser did not initialize.');
  const cdp = await page.context().newCDPSession(page);
  let capture: Capture | undefined;
  cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    if (!capture || metadata.timestamp === undefined) return;
    const time = metadata.timestamp * 1000;
    const { frames, displayedAt } = capture;
    frames.push({ time, data });
    // Keep a short window while waiting for the browser acknowledgment.
    const cutoff = displayedAt ?? time - 2_000;
    while (frames[0] && frames[0].time < cutoff) frames.shift();
  });
  await cdp.send('Page.startScreencast', {
    format: 'jpeg',
    quality: 92,
  });
  using input = readLines(process.stdin, signal);
  const lines = input[Symbol.asyncIterator]();
  let marks = 0;
  let previousSource = 0;
  let totalFrames = 0;
  signal.throwIfAborted();
  console.log(
    json
      ? JSON.stringify({
          event: 'preview-recording-started',
          statusUrl,
        })
      : 'Live Preview recorder ready. Send a JSON capture mark on stdin.',
  );
  await using stream = await open(images, 'wx');
  for await (const line of lines) {
    signal.throwIfAborted();
    if (!line.trim()) continue;
    let hold: unknown;
    let frame: unknown;
    try {
      const mark = JSON.parse(line) as {
        holdSeconds?: unknown;
        frame?: unknown;
      } | null;
      hold = mark?.holdSeconds;
      frame = mark?.frame;
    } catch {
      throw new UsageError('Send one JSON capture mark per line.');
    }
    if (
      typeof hold !== 'number' ||
      !Number.isFinite(hold) ||
      hold < 0.1 ||
      hold > 30
    )
      throw new UsageError(
        'A capture mark needs holdSeconds between 0.1 and 30.',
      );
    if (
      frame !== undefined &&
      (typeof frame !== 'number' || !Number.isSafeInteger(frame) || frame < 0)
    )
      throw new UsageError(
        'A capture mark frame must be a nonnegative integer.',
      );
    const current: Capture = { frames: [] };
    capture = current;
    const { time, generation, sourceRevision } = await captureRevision(
      page,
      statusUrl,
      viewerId,
      previousSource,
      frame,
      signal,
    );
    current.displayedAt = time;
    const count = Math.round(hold * fps);
    const end = time + (count * 1000) / fps;
    await delay(Math.max(0, end - Date.now()) + 50, undefined, {
      signal,
    });
    capture = undefined;
    const visible = current.frames
      .filter((frame) => frame.time >= time && frame.time < end)
      .sort((first, second) => first.time - second.time);
    if (!visible.length) {
      const picture = await page.screenshot({
        type: 'jpeg',
        quality: 92,
        timeout: 5_000,
      });
      visible.push({ time, data: picture.toString('base64') });
    }
    let index = 0;
    let jpeg = Buffer.from(visible[0]!.data, 'base64');
    for (let frame = 0; frame < count; frame++) {
      signal.throwIfAborted();
      const position = time + (frame * 1000) / fps;
      const previous = index;
      while (visible[index + 1] && visible[index + 1]!.time <= position)
        index++;
      if (index !== previous)
        jpeg = Buffer.from(visible[index]!.data, 'base64');
      await stream.writeFile(jpeg);
    }
    previousSource = sourceRevision;
    totalFrames += count;
    marks++;
    console.log(
      json
        ? JSON.stringify({
            event: 'preview-revision-recorded',
            generation,
            sourceRevision,
            frames: count,
          })
        : `Recorded revision ${generation} for ${count / fps}s.`,
    );
  }
  signal.throwIfAborted();
  if (!marks)
    throw new UsageError(
      'Send at least one capture mark before closing stdin.',
    );
  return { marks, totalFrames };
}

export async function runLiveRecording(
  file: string,
  values: CommandOptions,
  size: number,
  quality: LiveOptions['quality'],
  processing: LiveOptions['processing'],
  commandSignal: AbortSignal,
) {
  if (!values.output?.toLowerCase().endsWith('.mp4'))
    throw new UsageError('Choose a new .mp4 path with --output.');
  const output = resolve(values.output);
  await lstat(output).then(
    () => {
      throw new UsageError(`Output already exists at '${output}'.`);
    },
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    },
  );
  const executablePath =
    values['browser-path'] ?? process.env.OPENCUT_LIVE_BROWSER_PATH;
  const { binary, args } = livePreviewCommand(
    file,
    { ...values, json: true, 'no-open': true },
    size,
    quality,
    processing,
    true,
  );
  commandSignal.throwIfAborted();
  const browser = await chromium
    .launch({ ...(executablePath && { executablePath }), timeout: 15_000 })
    .catch((cause: unknown) => {
      throw new Error(
        'Could not start headless Chromium. Point --browser-path to an installed Chromium or Chrome executable.',
        { cause },
      );
    });
  try {
    await withOutputScratch(
      dirname(output),
      'opencut-record-',
      async (scratch) => {
        commandSignal.throwIfAborted();
        const child = spawn(binary, args, {
          detached: true,
          stdio: ['pipe', 'pipe', 'inherit'],
        });
        const stopped = new AbortController();
        const signal = AbortSignal.any([commandSignal, stopped.signal]);
        child.stdin.on('error', (error: Error) => stopped.abort(error));
        child.on('error', (error: Error) => stopped.abort(error));
        const closed = new Promise<void>((done) => {
          child.once('close', (code, cause) => {
            stopped.abort(new Error(`Live Preview exited (${cause ?? code}).`));
            done();
          });
        });
        try {
          const startup = await readStartup(child.stdout, signal);
          const images = join(scratch, 'screen.mjpg');
          const { marks, totalFrames } = await recordBrowser(
            browser,
            startup,
            images,
            values.json,
            signal,
          );
          const staged = join(scratch, 'recording.mp4');
          await runMediaTool(
            'ffmpeg',
            [
              '-hide_banner',
              '-loglevel',
              'error',
              '-f',
              'image2pipe',
              '-framerate',
              String(fps),
              '-c:v',
              'mjpeg',
              '-i',
              images,
              '-c:v',
              'libx264',
              '-preset',
              'fast',
              '-crf',
              '20',
              '-pix_fmt',
              'yuv420p',
              '-movflags',
              '+faststart',
              staged,
            ],
            undefined,
            600_000,
            { signal },
          );
          signal.throwIfAborted();
          await link(staged, output);
          console.log(
            values.json
              ? JSON.stringify({
                  event: 'preview-recording-completed',
                  output,
                  marks,
                  frames: totalFrames,
                  fps,
                })
              : `Saved ${output}`,
          );
        } finally {
          child.stdin.end();
          await closed;
        }
      },
    );
  } finally {
    await browser.close();
  }
}
