import { warmMetalWorker } from './metal-picture.js';
import { previewWorkers, currentPreviewWorkers } from './preview-workers.js';
import {
  openExternalProviders,
  type ExternalBundle,
} from './external-provider.js';
import { readFile } from 'node:fs/promises';
import type { GraphicAudioAnalysis, GraphicAudioSample } from '@opencut/shared';
import type {
  GraphicTemplate,
  ReactGraphicBundle,
} from '@opencut/graphics/renderer';
import { failMedia } from './process.js';
import type { StaticSvgBundle } from './static-svg.js';
import { LRUCache } from 'lru-cache';
import { trackRenderProcess } from './render-budget.js';

export type { BuiltinGraphic } from '@opencut/graphics/renderer';

export type GraphicBundle =
  | ExternalBundle
  | (ReactGraphicBundle & { renderer: 'react' })
  | (StaticSvgBundle & { renderer: 'svg' });

async function graphicsAdapter() {
  try {
    return await import('@opencut/graphics/renderer');
  } catch (cause) {
    failMedia('React graphics require the optional OpenCut graphics runtime.', {
      cause,
    });
  }
}

export async function compileReactGraphic(
  ...args: Parameters<
    typeof import('@opencut/graphics/renderer').compileReactGraphic
  >
) {
  return (await graphicsAdapter()).compileReactGraphic(...args);
}

export async function compileStaticSvg(
  ...args: Parameters<typeof import('./static-svg.js').compileStaticSvg>
) {
  return (await import('./static-svg.js')).compileStaticSvg(...args);
}

export async function validateGraphicTemplate(
  template: GraphicTemplate,
  props: unknown,
) {
  (await graphicsAdapter()).parseTemplateProps(template, props);
}

export async function inspectGraphicsRuntime() {
  return (await graphicsAdapter()).graphicsRuntime();
}

export interface GraphicLayer {
  provider?: boolean;
  external?: boolean;
  raster?: { width: number; height: number };
  previewDensity?: number;
  key: string;
  bundleKey: string;
  width: number;
  height: number;
  durationFrames?: number;
  staticRanges?: readonly { startFrame: number; endFrame: number }[];
  props?: Record<string, unknown>;
  sampling?: 'exact';
  audioAnalysis?: GraphicAudioAnalysis;
  mediaFrames?: Readonly<
    Record<
      string,
      {
        path: string;
        identity: string;
        offset?: { numerator: number; denominator: number } | undefined;
      }
    >
  >;
  motionBlur?: { samples: number; shutterAngle: number };
}

const frames = new LRUCache<string, Buffer>({
  maxSize: 32 * 1024 * 1024,
  sizeCalculation: (frame) => frame.length,
});

type BrowserRenderer = ReturnType<
  typeof import('@opencut/graphics/renderer').openReactGraphics
>;
export function previewGraphicsSession() {
  return previewWorkers(warmMetalWorker());
}

export function openGraphicsRenderer() {
  const external = openExternalProviders();
  const slot = currentPreviewWorkers()?.browser;
  let react: Promise<BrowserRenderer> | undefined;
  async function acquire() {
    const cached = slot?.take();
    if (cached) {
      if (await cached.resume()) return cached;
      await cached.close();
    }
    const adapter = await graphicsAdapter();
    let font: Promise<Buffer> | undefined;
    return adapter.openReactGraphics(
      () =>
        (font ??= readFile(
          new URL('../fonts/NotoSansSC.ttf', import.meta.url),
        )),
      (pid, stop) => trackRenderProcess(pid, stop, true),
    );
  }
  return {
    async frame(
      bundle: GraphicBundle,
      graphic: GraphicLayer,
      sample: number | { numerator: number; denominator: number },
      frameRate: { numerator: number; denominator: number },
      signal?: AbortSignal,
      audio?: { key: number; sample: GraphicAudioSample },
      readMedia?: () => Promise<Record<string, string>>,
    ) {
      signal?.throwIfAborted();
      const exact = typeof sample === 'number' ? undefined : sample;
      const frame =
        typeof sample === 'number'
          ? sample
          : Number(
              (BigInt(sample.numerator) * BigInt(frameRate.numerator)) /
                (BigInt(sample.denominator) * BigInt(frameRate.denominator)),
            );
      const sourceId = exact
        ? `${exact.numerator}/${exact.denominator}`
        : frame;
      const density =
        bundle.renderer === 'react' ? (graphic.previewDensity ?? 1) : 1;
      const raster = graphic.raster ?? {
        width: Math.round(graphic.width * density),
        height: Math.round(graphic.height * density),
      };
      const cacheKey = `${raster.width}x${raster.height}:${density}:${graphic.key}:${sourceId}:${audio?.key ?? ''}`;
      const cached = frames.get(cacheKey);
      if (cached) return cached;
      const { durationFrames, width, height, props } = graphic;
      let png: Buffer;
      if (bundle.renderer === 'external') {
        const bytes = await external.frame(
          bundle,
          {
            frame,
            frameRate,
            durationFrames,
            sourceTime: exact,
            logicalWidth: width,
            logicalHeight: height,
            ...raster,
            props: props ?? {},
          },
          signal,
        );
        const { default: sharp } = await import('sharp');
        png = await sharp(bytes, { raw: { ...raster, channels: 4 } })
          .png()
          .toBuffer();
      } else if (bundle.renderer === 'svg') {
        png = await (
          await import('./static-svg.js')
        ).rasterizeStaticSvg(bundle, signal);
      } else {
        if (durationFrames === undefined)
          failMedia('Missing React graphics duration.');
        const worker = await (react ??= acquire());
        png = await worker.frame(
          bundle,
          {
            ...(graphic.provider && {
              raster,
            }),
            timing: {
              width,
              height,
              frame,
              durationFrames,
              ...(exact && { exactSourceTime: exact }),
              frameRate,
              seconds: (frame * frameRate.denominator) / frameRate.numerator,
            },
            props: props ?? {},
            ...(audio && { audio: audio.sample }),
            ...(readMedia && { mediaFrames: await readMedia() }),
          },
          signal,
          bundle.template ? graphic.key : undefined,
          density,
        );
      }
      if (
        png.length < 24 ||
        png.readUInt32BE(16) !== raster.width ||
        png.readUInt32BE(20) !== raster.height
      )
        failMedia('Graphics renderer returned unexpected frame dimensions.');
      signal?.throwIfAborted();
      frames.set(cacheKey, png);
      return png;
    },
    async close() {
      await external.close();
      const worker = await react?.catch(() => undefined);
      if (worker && !(slot && worker.detach() && slot.release(worker)))
        await worker.close();
    },
  };
}

export function providerSurface(
  graphic: GraphicLayer,
  projectWidth: number,
  projectHeight: number,
  outputWidth: number,
  outputHeight: number,
): GraphicLayer {
  const fullCanvas =
    graphic.width === projectWidth && graphic.height === projectHeight;
  const density = Math.min(
    outputWidth / projectWidth,
    outputHeight / projectHeight,
  );
  const targetWidth = fullCanvas ? outputWidth : graphic.width * density;
  const targetHeight = fullCanvas ? outputHeight : graphic.height * density;
  const scale = Math.min(
    1,
    3840 / targetWidth,
    3840 / targetHeight,
    Math.sqrt((3840 * 2160) / (targetWidth * targetHeight)),
  );
  const width = Math.max(1, Math.round(targetWidth * scale));
  const height = Math.max(
    1,
    Math.min(
      Math.floor((3840 * 2160) / width),
      Math.round(targetHeight * scale),
    ),
  );
  if (width === graphic.width && height === graphic.height) return graphic;
  return {
    ...graphic,
    raster: { width, height },
    key: `${graphic.key}:provider:${width}x${height}`,
  };
}
