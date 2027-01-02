import { currentPreviewWorkers } from './preview-workers.js';
import { sourceIdentity } from './source-integrity.js';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import * as Shared from '@opencut/shared';
import type { VideoTimelineOptions, VisualTimelineClip } from './render.js';
import { createRenderVisualSampler } from './native-kernels.js';
import { isStillImage, sameFrameRate, type MediaMetadata } from './probe.js';
import { maxPictureInputs } from './bounded-picture.js';
import { pictureInputMatrix } from './picture-color.js';
import {
  accountRenderBytes,
  checkRenderBudget,
  trackRenderProcess,
} from './render-budget.js';
import {
  checkRenderSignal,
  MediaError,
  type MediaToolControl,
} from './process.js';
import { runPictureCommand } from './picture-backend.js';
import { renderProgress } from './render-progress.js';

const maxTexturePixels = 3840 * 2160;
const maxRetainedBytes = 32 * 1024 * 1024;
const executable = fileURLToPath(new URL('./picture-metal', import.meta.url));
export class MetalFailure extends MediaError {}

function available() {
  const backend = process.env.OPENCUT_PICTURE_BACKEND;
  return (
    (!backend || backend === 'metal') &&
    process.platform === 'darwin' &&
    process.arch === 'arm64' &&
    existsSync(executable)
  );
}

export function metalEligible(
  clips: VisualTimelineClip[],
  sources: ReadonlyMap<string, MediaMetadata>,
  rate: VideoTimelineOptions['frameRate'],
  pixels: number,
  interactive: boolean,
) {
  if (!available() || pixels > maxTexturePixels) return false;
  if (process.env.OPENCUT_PICTURE_BACKEND !== 'metal') {
    if (pixels < 320 * 180) return false;
    if (!interactive) {
      if (pixels < 640 * 360) return false;
      if (
        clips.length <= 1 &&
        !clips[0]?.animation &&
        !clips[0]?.graphic &&
        !clips[0]?.rotation
      )
        return false;
    }
  }
  return clips.every((clip) => {
    if (clip.grade || (clip.text && clip.crop)) return false;
    if (clip.graphic || clip.text) return true;
    const source = sources.get(clip.path);
    const video = source?.video;
    if (
      !video ||
      clip.sourceWindow ||
      clip.freezeFrame ||
      clip.retiming ||
      video.rotation ||
      video.displayMatrix ||
      !video.width ||
      !video.height ||
      video.width * video.height > maxTexturePixels
    )
      return false;
    if (isStillImage(source))
      return (
        video.codec === 'png' &&
        (video.pixelFormat === 'rgba' || video.pixelFormat === 'rgb24') &&
        (video.sampleAspectRatio ?? 1) === 1 &&
        source.imageIcc?.status === 'absent'
      );
    return (
      /\.(mp4|mov)$/i.test(clip.path) &&
      !video.isAttachedPicture &&
      (video.codec === 'h264' || video.codec === 'hevc') &&
      video.pixelFormat === 'yuv420p' &&
      video.sampleAspectRatio === 1 &&
      video.fieldOrder === 'progressive' &&
      source.startTimeSeconds === 0 &&
      video.startTimeSeconds === 0 &&
      (!video.colorRange || video.colorRange === 'tv') &&
      ['bt601', 'bt709', 'smpte170m'].includes(pictureInputMatrix(video)) &&
      sameFrameRate(video.frameRateRatio, rate.numerator, rate.denominator) &&
      sameFrameRate(
        video.nominalFrameRateRatio ?? null,
        rate.numerator,
        rate.denominator,
      )
    );
  });
}

type Raster = (
  { kind: 'text'; x: number; y: number } | { kind: 'graphic' | 'image' }
) & {
  still: boolean;
  rasterize: (
    frame: number,
    signal: AbortSignal,
    onHit: () => void,
  ) => Promise<Buffer>;
};
type Video = {
  kind: 'video';
  path: string;
  width: number;
  height: number;
  matrix: string;
};
type Layer = { clip: VisualTimelineClip; source: Raster | Video };
type Clock = VideoTimelineOptions['frameRate'] & {
  start: number;
  end: number;
  stride: number;
};

async function decodeRaster(png: Buffer) {
  if (png.readUInt32BE(16) * png.readUInt32BE(20) > maxTexturePixels)
    throw new MetalFailure('Raster exceeds the Metal texture budget.');
  let raw;
  try {
    raw = await sharp(png, {
      failOn: 'warning',
      limitInputPixels: maxTexturePixels,
    })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
  } catch (cause) {
    throw new MetalFailure(
      `Metal raster decode failed: ${Shared.errorMessage(cause)}`,
      { cause },
    );
  }
  const { channels } = raw.info;
  if (channels !== 4) throw new MetalFailure('Expected RGBA graphic.');
  return raw;
}

export class MetalPicture {
  layers: Layer[] = [];
  constructor(
    readonly width: number,
    readonly height: number,
    readonly clock: Clock,
    readonly background: string,
    readonly pipe: string | undefined,
    readonly report: VideoTimelineOptions['onProgress'],
  ) {}

  async *frames(signal: AbortSignal, cached?: Map<string, Buffer>) {
    const retained = new Map(cached);
    cached?.clear();
    let retainedBytes = 0;
    const { width, height, clock } = this;
    const sample = createRenderVisualSampler();
    const identities = new Map<string, string | null>();
    const identity = (path: string) => {
      if (!identities.has(path)) identities.set(path, sourceIdentity(path));
      return identities.get(path);
    };
    const layers = this.layers
      .map(({ clip, source }, i) => {
        const first =
          clock.start +
          Math.max(
            0,
            Math.ceil((clip.timelineStartFrame - clock.start) / clock.stride),
          ) *
            clock.stride;
        const last = Math.min(
          clock.end,
          clip.timelineStartFrame + clip.frameCount,
        );
        const offset = clip.sourceStartFrame - clip.timelineStartFrame;
        const stream =
          source.kind === 'video'
            ? JSON.stringify([
                source.path,
                identity(source.path),
                offset,
                clock.numerator,
                clock.denominator,
              ])
            : undefined;
        let hits = 0;
        const progress =
          source.kind === 'graphic' && this.report
            ? renderProgress(
                source.still ? 1 : Math.ceil((last - first) / clock.stride),
                this.report,
                {
                  stage: 'graphics',
                  clipId: clip.clipId,
                  detail:
                    source.still || clip.graphic?.external
                      ? 'graphic-rasterization'
                      : 'browser-capture',
                },
                () => hits,
              )
            : undefined;
        const id = String(i);
        let previous: Buffer | undefined;
        const draw = async (frame: number) => {
          const visual = sample(
            clip,
            clip.animation?.keyframes,
            {
              numerator: frame * clock.denominator,
              denominator: clock.numerator,
            },
            clip.animation?.start,
          );
          let pixels: Buffer | undefined;
          let input: object = {};
          let matrix = 0;
          if (source.kind === 'video') {
            matrix = source.matrix === 'bt709' ? 709 : 601;
            input = {
              path: source.path,
              width: source.width,
              height: source.height,
              frame: frame + offset,
              stream,
            };
          } else if (!previous || !source.still) {
            const png = await source.rasterize(frame, signal, () => hits++);
            if (cached) {
              retainedBytes += png.length;
              if (retainedBytes <= maxRetainedBytes) cached.set(id, png);
            }
            if (!previous?.equals(png) && !retained.get(id)?.equals(png)) {
              const raw = await decodeRaster(png);
              const { width, height } = raw.info;
              input = { width, height };
              pixels = raw.data;
            }
            previous = png;
            progress?.update((frame - first) / clock.stride + 1);
          }
          let rect: number[], sw: number, sh: number;
          if (source.kind === 'text') {
            const animated = !!(clip.rotation || clip.animation);
            const scale = animated ? (visual.scale ?? 1) : 1;
            const angle = animated
              ? ((visual.rotation ?? 0) * Math.PI) / 180
              : 0;
            const cx = width / 2 + (animated ? (visual.x ?? 0) : 0);
            const cy = height / 2 + (animated ? (visual.y ?? 0) : 0);
            sw = previous!.readUInt32BE(16) * scale;
            sh = previous!.readUInt32BE(20) * scale;
            rect = [
              cx + (source.x - width / 2) * scale,
              cy + (source.y - height / 2) * scale,
              sw,
              sh,
              cx,
              cy,
              Math.cos(angle),
              Math.sin(angle),
              0,
              0,
              1,
              1,
              animated ? (visual.opacity ?? 1) : 1,
              0,
            ];
          } else {
            const size =
              source.kind === 'video'
                ? source
                : (clip.graphic ?? {
                    width: previous!.readUInt32BE(16),
                    height: previous!.readUInt32BE(20),
                  });
            const g = Shared.visualGeometry(
              width,
              height,
              size.width,
              size.height,
              visual,
              clip.animation ? 'subpixel' : 'even',
            );
            const { left = 0, top = 0, right = 0, bottom = 0 } = g.crop ?? {};
            const x = left * g.layerWidth,
              y = top * g.layerHeight;
            const w = (1 - left - right) * g.layerWidth,
              h = (1 - top - bottom) * g.layerHeight;
            sw = g.scaledWidth;
            sh = g.scaledHeight;
            rect = [
              g.x + x,
              g.y + y,
              w,
              h,
              g.centerX,
              g.centerY,
              Math.cos(g.angle),
              Math.sin(g.angle),
              (g.cropX + x) / sw,
              (g.cropY + y) / sh,
              w / sw,
              h / sh,
              g.opacity,
              matrix,
            ];
          }
          return {
            data: {
              id,
              ...input,
              rect,
              sw: Math.max(1, Math.round(sw)),
              sh: Math.max(1, Math.round(sh)),
            },
            pixels,
          };
        };
        return { first, last, i, draw };
      })
      .filter((layer) => layer.first < layer.last)
      .sort((a, b) => b.first - a.first);
    let active: typeof layers = [];
    for (let frame = clock.start; frame < clock.end; frame += clock.stride) {
      active = active.filter((layer) => frame < layer.last);
      if (layers.length && layers.at(-1)!.first <= frame) {
        while (layers.length && layers.at(-1)!.first <= frame)
          active.push(layers.pop()!);
        if (active.length > maxPictureInputs)
          throw new MetalFailure('Too many simultaneous picture inputs.');
        active.sort((a, b) => a.i - b.i);
      }
      const commands: object[] = [],
        payload: Buffer[] = [];
      signal.throwIfAborted();
      for (const layer of active) {
        const next = await layer.draw(frame);
        commands.push(next.data);
        if (next.pixels) payload.push(next.pixels);
      }
      yield { layers: commands, payload };
    }
  }
}

export function openMetalWorker() {
  const child = spawn(executable, [], { stdio: 'pipe' });
  let reason = '';
  child.stderr.on('data', (part: Buffer) => {
    if (process.env.OPENCUT_PICTURE_PROFILE === '1') process.stderr.write(part);
    reason = (reason + part.toString()).slice(-4096);
  });
  child.on('error', (error) => {
    reason = error.message;
  });
  child.stdin.on('error', () => {});
  const output = child.stdout[Symbol.asyncIterator]();
  const closed = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  );
  async function read(bytes: number, marker: string) {
    const buffer = Buffer.allocUnsafe(bytes + 1);
    let n = 0;
    while (n < buffer.length) {
      const next = await output.next();
      if (next.done) {
        await closed;
        throw new MetalFailure(reason || 'Metal worker exited.');
      }
      const part = next.value as Buffer;
      if (n + part.length > buffer.length)
        throw new MetalFailure('Excess Metal output.');
      n += part.copy(buffer, n);
    }
    if (buffer[n - 1] !== marker.charCodeAt(0))
      throw new MetalFailure('Invalid Metal output.');
    return buffer.subarray(0, bytes);
  }
  async function send(command: object, payload: Buffer[] = []) {
    const json = Buffer.from(JSON.stringify(command));
    const bytes = Buffer.allocUnsafe(json.length + 4);
    bytes.writeUInt32LE(json.length);
    json.copy(bytes, 4);
    for (const part of [bytes, ...payload]) {
      if (child.stdin.destroyed)
        throw new MetalFailure(reason || 'Metal input closed.');
      await new Promise<void>((resolve, reject) =>
        child.stdin.write(part, (error) =>
          error ? reject(new MetalFailure(reason || error.message)) : resolve(),
        ),
      );
    }
  }
  return {
    child,
    send,
    read,
    closed,
    rasters: new Map<string, Buffer>(),
    async close() {
      child.stdin.end();
      await closed;
    },
  };
}

export function warmMetalWorker() {
  return available() ? openMetalWorker() : undefined;
}

export async function writeMetalFrame(
  plan: MetalPicture,
  output: string,
  control: MediaToolControl,
) {
  const pixels = await runMetalPicture(plan, [], control);
  const data = await sharp(pixels, {
    raw: { width: plan.width, height: plan.height, channels: 4 },
  })
    .removeAlpha()
    .png({ compressionLevel: 1 })
    .toBuffer();
  accountRenderBytes(data.length);
  await writeFile(output, data, { flag: 'wx', signal: control.signal });
}

export async function runMetalPicture(
  plan: MetalPicture,
  args: string[],
  control: MediaToolControl,
) {
  const { width, height, clock, background, pipe } = plan;
  checkRenderSignal(control.signal);
  const pool = pipe ? undefined : currentPreviewWorkers()?.metal;
  const session = pool?.take() ?? openMetalWorker();
  const { child, send, read, closed } = session;
  const abort = new AbortController();
  const signal = AbortSignal.any([
    abort.signal,
    ...(control.signal ? [control.signal] : []),
  ]);
  const stop = () => {
    child.kill('SIGKILL');
  };
  signal.addEventListener('abort', stop, { once: true });
  const untrack = trackRenderProcess(child.pid, stop);
  const watchdog = setTimeout(stop, 600_000);
  let reuse = false;
  let encode: Promise<void> | undefined;
  let encoderError: unknown;
  try {
    await send({
      width,
      height,
      ...clock,
      background: parseInt(background.slice(1), 16),
      pipe,
      frames: (clock.end - clock.start) / clock.stride,
    });
    await read(0, 'R');
    if (pipe)
      encode = runPictureCommand(args, { ...control, signal }).catch(
        (error: unknown) => {
          encoderError = error;
          stop();
        },
      );
    for await (const { layers, payload } of plan.frames(
      signal,
      pool ? session.rasters : undefined,
    )) {
      watchdog.refresh();
      await send({ layers }, payload);
    }
    const raw = await read(pipe ? 0 : width * height * 4, 'D');
    await encode;
    if (encoderError) throw encoderError;
    reuse = true;
    return raw;
  } catch (error) {
    checkRenderSignal(control.signal);
    checkRenderBudget();
    throw encoderError ?? error;
  } finally {
    clearTimeout(watchdog);
    untrack();
    signal.removeEventListener('abort', stop);
    if (!reuse || !pool?.release(session)) {
      abort.abort();
      stop();
      await Promise.all([closed, encode]);
    }
  }
}
