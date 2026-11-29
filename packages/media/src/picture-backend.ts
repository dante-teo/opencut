import { randomUUID } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { nativeKernels } from './native-kernels.js';
import { legacyPictureCompositor } from './visual-group.js';
import type { PictureClock } from './visual-group.js';
import { runPictureRender } from './media-engine.js';
import { checkRenderSignal, runMediaTool } from './process.js';
import type { MediaToolControl } from './process.js';
import { renderFileLimit } from './render-budget.js';

/** Keep the previous backend available for direct parity comparisons. */
export function useRustPicture() {
  return process.env.OPENCUT_PICTURE_BACKEND !== 'legacy';
}

export function openPictureCompositor(
  filters: string[],
  width: number,
  height: number,
  clock: PictureClock,
): ReturnType<typeof legacyPictureCompositor> {
  if (!useRustPicture())
    return legacyPictureCompositor(filters, width, height, clock);
  const compositor = new (nativeKernels().PictureCompositor)(
    width,
    height,
    clock,
  );
  const flush = () => filters.push(...compositor.takeFilters());
  return {
    get canvas() {
      return compositor.canvas;
    },
    background(color) {
      filters.push(compositor.background(color));
    },
    beginGroup(id, style, track) {
      compositor.beginGroup(id, style, track);
      flush();
    },
    endLayer(track) {
      compositor.endLayer(track);
    },
    finishGroup() {
      compositor.finishGroup();
      flush();
    },
    resumeBackdrop(input) {
      compositor.resumeBackdrop(input);
      flush();
    },
    overlay(label, placement, from, to, excluded = []) {
      compositor.overlay(label, placement, from, to, [...excluded]);
      flush();
    },
    blendTransition(label, from, to) {
      compositor.blendTransition(label, from, to);
      flush();
    },
  };
}

export async function runPictureCommand(
  args: string[],
  control: MediaToolControl,
): Promise<void> {
  if (!useRustPicture()) {
    await runMediaTool('ffmpeg', args, 4 * 1024 * 1024, 600_000, control);
    return;
  }
  checkRenderSignal(control.signal);
  const plan = JSON.stringify({ args, maxFileBytes: renderFileLimit() });
  const path = join(
    dirname(args.at(-1)!),
    `.opencut-picture-${randomUUID()}.json`,
  );
  const file = await open(path, 'wx', 0o600);
  try {
    try {
      await file.writeFile(plan, { signal: control.signal });
    } finally {
      await file.close();
    }
    await runPictureRender(path, control);
  } catch (error) {
    checkRenderSignal(control.signal);
    throw error;
  } finally {
    await rm(path, { force: true });
  }
}
