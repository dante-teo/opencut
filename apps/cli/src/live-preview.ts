import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UsageError } from './usage.js';
import { parseFrameRateOption } from './render-options.js';
import type { CommandOptions } from './commands.js';
import type { parseProcessingControls } from './recipe-options.js';
import type { parseRenderQuality } from './render-options.js';

export interface LiveOptions {
  file: string;
  watchFiles: string[];
  values: CommandOptions;
  size: number;
  frameRateLimit?: ReturnType<typeof parseFrameRateOption>;
  quality: ReturnType<typeof parseRenderQuality>;
  processing: ReturnType<typeof parseProcessingControls>;
  recording?: boolean;
}

export async function runLivePreview(
  file: string,
  values: CommandOptions,
  size: number,
  quality: LiveOptions['quality'],
  processing: LiveOptions['processing'],
  signal: AbortSignal,
) {
  const { binary, args } = livePreviewCommand(
    file,
    values,
    size,
    quality,
    processing,
  );
  signal.throwIfAborted();
  await new Promise<void>((done, fail) => {
    const child = spawn(binary, args, {
      detached: true,
      stdio: ['pipe', 'inherit', 'inherit'],
    });
    const cancel = () => child.stdin.end();
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') fail(error);
    });
    child.on('error', fail);
    child.on('close', (code, cause) => {
      signal.removeEventListener('abort', cancel);
      if (signal.aborted || code === 0) done();
      else fail(new Error('Live Preview exited (' + (cause ?? code) + ').'));
    });
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

export function livePreviewCommand(
  file: string,
  values: CommandOptions,
  size: number,
  quality: LiveOptions['quality'],
  processing: LiveOptions['processing'],
  recording = false,
) {
  const frameRateLimit =
    recording || values.fps === 'project'
      ? undefined
      : parseFrameRateOption('fps', values.fps ?? '30');
  if (frameRateLimit) {
    const { numerator, denominator } = frameRateLimit;
    if (
      numerator > 0x7fffffff ||
      denominator > 0x7fffffff ||
      numerator < denominator ||
      numerator > 120 * denominator
    )
      throw new UsageError('--fps must be between 1 and 120, or project.');
  }
  const base = new URL(
    import.meta.url.endsWith('.ts') ? '../dist/' : './',
    import.meta.url,
  );
  const binary = fileURLToPath(new URL('opencut-live-preview', base));
  const adapter = fileURLToPath(new URL('live-adapter.js', base));
  if (!existsSync(binary) || !existsSync(adapter))
    throw new UsageError(
      'Live Preview is missing from this build. Run pnpm build in an OpenCut checkout or reinstall OpenCut.',
    );
  file = resolve(file);
  const watchFiles = [
    ...(values['watch-file'] ?? []).map((path) => {
      if (!path.trim()) throw new UsageError('--watch-file requires a path.');
      return resolve(dirname(file), path);
    }),
    ...[values.params, values['mix-settings']].flatMap((path) =>
      path === undefined ? [] : [resolve(path)],
    ),
  ];
  const config: LiveOptions = {
    file,
    watchFiles,
    values,
    size,
    ...(frameRateLimit && { frameRateLimit }),
    quality,
    processing,
    recording,
  };
  return { binary, args: [process.execPath, adapter, JSON.stringify(config)] };
}
