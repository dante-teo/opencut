import { startPictureCodec } from './media-engine.js';
import { useRustPicture } from './picture-backend.js';
import { createRenderVisualSampler, nativeKernels } from './native-kernels.js';
import { rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import type { Canvas, Image, SKRSContext2D } from '@napi-rs/canvas';
import {
  clampVisualValue,
  drawMediaLayer,
  transformTextLayer,
  transitionLayerGeometry,
  transitionProgress,
  visualGeometry,
  visualDefaults,
  type KeyframeTime,
  type VisualAnimation,
  type VisualTransform,
  type ColorGrade,
  type TransitionRamp,
} from '@opencut/shared';
import { quietFfmpeg, checkRenderSignal, MediaError } from './process.js';
import {
  accountRenderBytes,
  renderToolCommand,
  trackRenderProcess,
} from './render-budget.js';
import { rawPictureDecoder } from './picture-decode.js';
import type { PictureDecoderInput } from './picture-decode.js';

type TransformSource =
  | { kind: 'text'; rasterize: () => Promise<Buffer>; x: number; y: number }
  | {
      kind: 'graphic';
      still: boolean;
      aspect: number;
      rasterize(
        frame: number,
        signal: AbortSignal,
        onCacheHit?: () => void,
      ): Promise<Buffer>;
    }
  | ({ kind: 'media' } & PictureDecoderInput);

export interface TransformLayerOptions {
  width: number;
  height: number;
  rate: KeyframeTime;
  startFrame: number;
  stride?: number;
  frameCount: number;
  visual: VisualTransform;
  animation?: VisualAnimation;
  ramp?: TransitionRamp;
  grade?: ColorGrade;
  source: TransformSource;
  readback?: { x: number; y: number; width: number; height: number };
  signal?: AbortSignal | undefined;
  onIntermediateProgress?: (chunk: Buffer) => void;
}

export function transformedMediaReadback(
  width: number,
  height: number,
  aspect: number,
  visual: VisualTransform,
  animation: VisualAnimation | undefined,
) {
  const bounds = nativeKernels().layerReadbackBounds;
  if (!animation)
    return bounds(
      width,
      height,
      visualGeometry(width, height, aspect, 1, visual),
    );
  const { keyframes } = animation;
  const range = (property: 'x' | 'y' | 'scale') => {
    const keys = keyframes[property];
    const fallback = visual[property] ?? visualDefaults[property];
    if (!keys?.length) return [fallback, fallback] as const;
    let min = Infinity;
    let max = -Infinity;
    for (const key of keys) {
      if (typeof key.easing !== 'string') return;
      const value = clampVisualValue(property, key.curveValue ?? key.value);
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
    return [min, max] as const;
  };
  const x = range('x');
  const y = range('y');
  const scale = range('scale');
  // Springs and custom Beziers can overshoot positions or scale. Keep the
  // full canvas unless those channels are bounded by their endpoints.
  if (!x || !y || !scale) return;
  const geometry = visualGeometry(
    width,
    height,
    aspect,
    1,
    {
      ...visual,
      x: 0,
      y: 0,
      scale: scale[1],
      opacity: 1,
    },
    'subpixel',
  );
  return bounds(width, height, geometry, {
    minX: x[0],
    maxX: x[1],
    minY: y[0],
    maxY: y[1],
    changingRotation: !!keyframes.rotation?.length,
  });
}

function ffmpeg(
  args: string[],
  signal: AbortSignal,
  decode: boolean,
  progress?: (chunk: Buffer) => void,
) {
  checkRenderSignal(signal);
  if (useRustPicture())
    return startPictureCodec(
      [...quietFfmpeg, '-xerror', ...args],
      signal,
      decode,
      progress,
    );
  const command = renderToolCommand(
    'ffmpeg',
    [...quietFfmpeg, '-xerror', ...args],
    !decode,
  );
  const child = spawn(command.tool, command.args, {
    stdio: decode
      ? ['ignore', 'pipe', 'pipe']
      : ['pipe', progress ? 'pipe' : 'ignore', 'pipe'],
    signal,
    killSignal: 'SIGKILL',
    windowsHide: true,
  });
  let diagnostics = '';
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
    diagnostics = (diagnostics + chunk).slice(-16384);
  });
  const closed = new Promise<void>((resolve, reject) => {
    let failure: Error | undefined;
    child.on('error', (error) => {
      failure ??= error;
    });
    const stop = (error: Error) => {
      failure ??= error;
      child.kill('SIGKILL');
    };
    const untrack = trackRenderProcess(child.pid, stop);
    if (progress)
      child.stdout!.on('data', (chunk: Buffer) => {
        if (failure || signal.aborted) return;
        try {
          progress(chunk);
        } catch (cause) {
          stop(
            new MediaError('OpenCut transform progress handler failed.', {
              cause,
            }),
          );
        }
      });
    child.once('close', (code, signal) => {
      untrack();
      if (signal === 'SIGXFSZ' || /File too large/i.test(diagnostics))
        reject(new MediaError('Render exceeded its temporary disk budget.'));
      else if (failure) reject(failure);
      else if (code === 0) resolve();
      else
        reject(
          new MediaError(
            `FFmpeg transform ${decode ? 'decode' : 'encode'} failed: ${diagnostics.trim() || code}`,
          ),
        );
    });
  });
  return { child, closed };
}

async function* decodedFrames(
  stream: NodeJS.ReadableStream,
  pixels: Uint8ClampedArray,
) {
  let used = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    for (let offset = 0; offset < chunk.length;) {
      const count = Math.min(chunk.length - offset, pixels.length - used);
      pixels.set(chunk.subarray(offset, offset + count), used);
      used += count;
      offset += count;
      if (used === pixels.length) {
        yield;
        used = 0;
      }
    }
  }
  if (used) throw new MediaError('FFmpeg returned a partial transform frame.');
}

class IncompleteTransformFrames extends MediaError {}

/** Stage one alpha-preserving layer. Only the current input and output frames are held in memory. */
export async function stageTransformLayer(
  options: TransformLayerOptions,
  destination: string,
  stillPng = false,
) {
  const { source, signal } = options;
  try {
    await writeTransformLayer(options, destination, stillPng);
  } catch (error) {
    if (
      source.kind !== 'media' ||
      !(error instanceof IncompleteTransformFrames)
    )
      throw error;
    const seek = source.sampling?.seek;
    if (!seek) throw error;
    checkRenderSignal(signal);
    // A demuxer can seek by DTS to a keyframe that starts after the requested
    // presentation tick. Discard the short stage and sample from the origin.
    await rm(destination, { force: true });
    await writeTransformLayer(
      {
        ...options,
        source: { ...source, sampling: { filter: seek.fallbackFilter } },
      },
      destination,
      stillPng,
    );
  }
}

function transitionTransform(
  ctx: SKRSContext2D,
  ramp: TransitionRamp,
  progress: number,
  width: number,
  height: number,
) {
  const style = ramp.style;
  if (!style) return;
  const incoming = ramp.direction === 'in';
  const { x, y, scale } = transitionLayerGeometry(
    progress,
    ramp,
    width,
    height,
  );
  if (x || y) ctx.translate(x, y);
  if (scale !== 1) {
    ctx.translate(width / 2, height / 2);
    ctx.scale(scale, scale);
    ctx.translate(-width / 2, -height / 2);
  }
  if (style.kind === 'blur') {
    const radius = style.radius * (incoming ? 1 - progress : progress);
    if (radius > 0) ctx.filter = `blur(${radius}px)`;
  }
}

function finishTransition(
  ctx: SKRSContext2D,
  frame: number,
  ramp: TransitionRamp,
  width: number,
  height: number,
) {
  const { style } = ramp;
  if (
    style?.kind === 'push' ||
    (style?.kind === 'slide' && ramp.direction === 'in')
  )
    return;
  const progress = transitionProgress(frame, ramp);
  const { alpha, clip } = transitionLayerGeometry(
    progress,
    ramp,
    width,
    height,
  );
  ctx.save();
  if (alpha === 0) ctx.clearRect(0, 0, width, height);
  else {
    if (clip.left) ctx.clearRect(0, 0, clip.left, height);
    if (clip.top) ctx.clearRect(0, 0, width, clip.top);
    ctx.clearRect(clip.right, 0, width, height);
    ctx.clearRect(0, clip.bottom, width, height);
    if (alpha !== 1) {
      ctx.globalCompositeOperation = 'destination-in';
      ctx.fillStyle = '#fff';
      ctx.globalAlpha = alpha;
      ctx.fillRect(0, 0, width, height);
    }
  }
  if (style?.kind === 'dip-to-color' && ramp.direction === 'out') {
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = 1 - Math.abs(2 * progress - 1);
    ctx.fillStyle = style.color;
    ctx.fillRect(0, 0, width, height);
  }
  ctx.restore();
}

async function writeTransformLayer(
  options: TransformLayerOptions,
  destination: string,
  stillPng: boolean,
) {
  checkRenderSignal(options.signal);
  const { createCanvas, ImageData, loadImage } =
    await import('@napi-rs/canvas');
  const {
    width,
    height,
    rate,
    source,
    frameCount,
    startFrame,
    stride = 1,
    visual,
    animation,
  } = options;
  const readback = options.readback ?? { x: 0, y: 0, width, height };
  const grade = options.grade;
  const applyGrade = grade
    ? (pixels: Uint8ClampedArray) =>
        nativeKernels().gradeRgba(
          Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength),
          grade,
        )
    : undefined;
  const output = createCanvas(width, height);
  const ctx = output.getContext('2d');
  // The default filter can repeat samples at very small fractional offsets.
  if (animation && source.kind !== 'text') ctx.imageSmoothingQuality = 'high';
  const raster =
    source.kind === 'text' ? await loadImage(await source.rasterize()) : null;
  const raw =
    source.kind === 'media' ? rawPictureDecoder(source, frameCount) : null;
  const media = raw && {
    ...raw,
    canvas: createCanvas(raw.width, raw.height),
    pixels: new ImageData(raw.width, raw.height),
  };
  checkRenderSignal(options.signal);
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    ...(options.signal ? [options.signal] : []),
  ]);
  const encoder = stillPng
    ? undefined
    : ffmpeg(
        [
          '-n',
          ...(options.onIntermediateProgress
            ? ['-progress', 'pipe:1', '-stats_period', '0.25']
            : []),
          '-f',
          'rawvideo',
          '-pixel_format',
          'rgba',
          '-video_size',
          `${readback.width}x${readback.height}`,
          '-framerate',
          `${rate.numerator}/${rate.denominator}`,
          '-i',
          'pipe:0',
          '-an',
          '-c:v',
          'ffv1',
          '-pix_fmt',
          'bgra',
          '-threads',
          '2',
          '-f',
          'nut',
          destination,
        ],
        signal,
        false,
        options.onIntermediateProgress,
      );

  const decoder = media && ffmpeg(media.args, signal, true);

  const paint = useRustPicture()
    ? nativeKernels().paintPictureLayer
    : undefined;
  const evaluateVisual = createRenderVisualSampler();
  // A layer can span the whole project. Limit only time without frame flow,
  // including a blocked first read, encoder backpressure and final drain.
  const stalled = new MediaError(
    'FFmpeg transform stalled for 10 minutes without frame progress.',
  );
  const watchdog = setTimeout(() => controller.abort(stalled), 600_000);
  watchdog.unref();
  async function* frames() {
    const decoded =
      media && decoder
        ? decodedFrames(decoder.child.stdout!, media.pixels.data)
        : null;
    const sourceCtx = media?.canvas.getContext('2d');
    let graphic: Image | Canvas | undefined;
    let graphicBytes: Buffer | undefined;
    let staticTransform: Buffer | undefined;
    for (let i = 0; i < frameCount; i++) {
      signal.throwIfAborted();
      watchdog.refresh();
      const frameIndex = startFrame + i * stride;
      if (media && decoded && (!media.still || i === 0)) {
        if ((await decoded.next()).done)
          throw new IncompleteTransformFrames(
            'FFmpeg returned fewer transform frames than expected.',
          );
        applyGrade?.(media.pixels.data);
        sourceCtx!.putImageData(media.pixels, 0, 0);
      }
      if (source.kind === 'graphic' && (!graphic || !source.still)) {
        const bytes = await source.rasterize(frameIndex, signal);
        if (bytes !== graphicBytes && !graphicBytes?.equals(bytes)) {
          staticTransform = undefined;
          graphicBytes = bytes;
          const image = await loadImage(bytes);
          if (applyGrade) {
            const canvas = createCanvas(image.width, image.height);
            const ctx = canvas.getContext('2d');
            ctx.drawImage(image, 0, 0);
            const pixels = ctx.getImageData(0, 0, image.width, image.height);
            applyGrade(pixels.data);
            ctx.putImageData(pixels, 0, 0);
            graphic = canvas;
          } else graphic = image;
        }
      }
      // An identical PNG under a constant transform produces the same
      // immutable RGBA buffer. Avoid another full-resolution canvas readback.
      if (staticTransform) {
        yield staticTransform;
        continue;
      }
      const sampled = evaluateVisual(
        visual,
        animation?.keyframes,
        {
          numerator: frameIndex * rate.denominator,
          denominator: rate.numerator,
        },
        animation?.start,
      );
      const text = raster && source.kind === 'text' ? source : undefined;
      const input = text ? raster : (media?.canvas ?? graphic);
      const aspect = source.kind === 'graphic' ? source.aspect : media?.aspect;
      const placement =
        input && aspect !== undefined
          ? visualGeometry(
              width,
              height,
              aspect,
              1,
              sampled,
              animation ? 'subpixel' : 'even',
            )
          : undefined;
      const region = source.kind === 'media' ? source.visibleRegion : undefined;
      const geometry =
        placement && region
          ? {
              ...placement,
              cropX: placement.cropX - region.x,
              cropY: placement.cropY - region.y,
              scaledWidth: region.width,
              scaledHeight: region.height,
            }
          : placement;
      const ramp = options.ramp;
      if (paint) {
        const progress = ramp ? transitionProgress(frameIndex, ramp) : 0;
        const style = ramp?.style;
        const incoming = ramp?.direction === 'in';
        const radius =
          style?.kind === 'blur'
            ? style.radius * (incoming ? 1 - progress : progress)
            : 0;
        paint(ctx, input ?? undefined, {
          width,
          height,
          ...(geometry && { media: geometry }),
          ...(text && {
            text: {
              x: text.x,
              y: text.y,
              offsetX: sampled.x ?? 0,
              offsetY: sampled.y ?? 0,
              angle: (((sampled.rotation ?? 0) % 360) * Math.PI) / 180,
              scale: sampled.scale ?? 1,
              opacity: sampled.opacity ?? 1,
            },
          }),
          ...(ramp && {
            transition: {
              ...transitionLayerGeometry(progress, ramp, width, height),
              ...(radius > 0 && { blur: `blur(${radius}px)` }),
              ...(style?.kind === 'dip-to-color' &&
                !incoming && { color: style.color }),
              colorOpacity: 1 - Math.abs(2 * progress - 1),
              skipMask:
                style?.kind === 'push' || (style?.kind === 'slide' && incoming),
            },
          }),
        });
      } else {
        ctx.clearRect(0, 0, width, height);
        ctx.save();
        if (ramp)
          transitionTransform(
            ctx,
            ramp,
            transitionProgress(frameIndex, ramp),
            width,
            height,
          );
        if (text && raster) {
          ctx.save();
          transformTextLayer(ctx, width, height, sampled);
          ctx.drawImage(raster, text.x, text.y);
          ctx.restore();
        } else if (input && geometry?.visible)
          drawMediaLayer(ctx, input, geometry);
        ctx.restore();
        if (ramp) finishTransition(ctx, frameIndex, ramp, width, height);
      }
      if (stillPng) {
        yield await output.encode('png');
        continue;
      }
      const pixels = ctx.getImageData(
        readback.x,
        readback.y,
        readback.width,
        readback.height,
      ).data;
      const frame = Buffer.from(
        pixels.buffer,
        pixels.byteOffset,
        pixels.byteLength,
      );
      if (source.kind === 'graphic' && !animation && !options.ramp)
        staticTransform = frame;
      yield frame;
    }
    if (!signal.aborted) watchdog.refresh();
    if (decoded && !(await decoded.next()).done)
      throw new MediaError('FFmpeg returned extra transform frames.');
  }

  const transfer = encoder
    ? pipeline(frames(), encoder.child.stdin!, { signal })
    : (async () => {
        for await (const png of frames()) {
          signal.throwIfAborted();
          accountRenderBytes(png.length);
          await writeFile(destination, png, { flag: 'wx', signal });
        }
      })();
  const tasks = [
    ...(encoder ? [encoder.closed] : []),
    ...(decoder ? [decoder.closed] : []),
    transfer,
  ];
  try {
    await Promise.all(tasks);
  } catch (error) {
    controller.abort();
    const outcomes = await Promise.allSettled(tasks);
    checkRenderSignal(options.signal);
    if (controller.signal.reason === stalled) throw stalled;
    if (error instanceof Error && 'code' in error && error.code === 'EPIPE') {
      const root = outcomes.find(
        (result) =>
          result.status === 'rejected' &&
          result.reason instanceof Error &&
          result.reason.name === 'MediaError',
      );
      if (root?.status === 'rejected') throw root.reason;
    }
    throw error;
  } finally {
    clearTimeout(watchdog);
  }
}
