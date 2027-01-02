import { offlineEncoderProbe } from '../../../tests/fixture-encoder.js';
import { fraction } from '../../../tests/fixture-values.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  providerSurface,
  inspectTimelineRender,
  renderTimelineFrame,
  renderVideoTimeline,
} from '@opencut/media';
import { compileGraphic, graphicLayer } from './video-graphics.js';
import { createProject } from './project.js';
import { parseVideoDefinition } from './video-definition.js';
import { bindGraphicFrames } from './render-sources.js';
import type { CompiledVideo } from './video-compiler.js';
import {
  deliveryReportPath,
  withVideoDeliveryReport,
} from './video-render-report.js';

const { frame, compile } = vi.hoisted(() => ({
  frame: vi.fn(),
  compile: vi.fn(),
}));
vi.mock('@opencut/graphics/renderer', () => ({
  compileReactGraphic: compile,
  openReactGraphics: () => ({ frame, close: vi.fn() }),
}));
vi.mock('../../media/src/transform-layer.js', () => ({
  stageTransformLayer: async ({
    source,
    startFrame,
  }: import('../../media/src/transform-layer.js').TransformLayerOptions) => {
    if (source.kind !== 'graphic') throw new Error('expected graphic');
    await source.rasterize(startFrame, new AbortController().signal);
    throw new Error('captured provider raster');
  },
}));
const rate = fraction(30);
const canvas = { width: 2160, height: 3840, frameRate: rate };
const asset = {
  kind: 'graphic',
  renderer: 'provider',
  path: 'stripe.ts',
  durationFrames: 60,
  resources: { colors: 'colors.json' },
} as const;
const definition = parseVideoDefinition({
  canvas,
  assets: { stripe: asset },
  tracks: [
    { type: 'video', clips: [{ asset: 'stripe', at: 0, sourceOut: 60 }] },
  ],
});
it.each([
  { path: 'x.tsx' },
  { durationFrames: 0 },
  { format: 'bgra8' },
  { resources: { x: 'https://invalid.test/x' } },
])('rejects bad provider definitions %#', (change) => {
  expect(() =>
    parseVideoDefinition({
      ...definition,
      assets: { stripe: { ...asset, ...change } },
    }),
  ).toThrow(/assets.stripe/);
});

it('pins inputs, serializes exact preview/export seeks, separates raster caches and fails before publication', async () => {
  const root = await mkdtemp(join(process.cwd(), '.provider-'));
  const path = join(root, 'edit.sequence.ts');
  const project = createProject({ name: 'provider' });
  try {
    await writeFile(join(root, 'stripe.ts'), 'export default () => 1');
    await writeFile(join(root, 'colors.json'), '{}');
    compile.mockImplementation(
      async (entry, resources, read, _signal, _missing, builtin) => {
        expect(builtin).toEqual({ kind: 'provider', path: entry });
        await read(entry);
        await read(resources.colors);
        return { adapter: 'provider', key: 'provider-test' };
      },
    );
    const source = await compileGraphic('stripe', asset, path, {
      ...project.settings,
      ...canvas,
    });
    expect(source.inputs.filter((i) => i.fingerprint)).toHaveLength(2);
    const graphic = graphicLayer(source, rate);
    expect(graphic).toMatchObject({ provider: true, sampling: 'exact' });
    const video = {
      path,
      project,
      definition,
      recipes: [],
      graphicSource: () => source.bundle,
    } as unknown as CompiledVideo;
    const renderer = bindGraphicFrames(
      video,
      rate,
      undefined,
      async () => undefined,
      async () => ({}),
    );
    const clip = {
      path: source.path,
      clipId: 'sweep',
      timelineStartFrame: 5,
      sourceStartFrame: 10,
      frameCount: 50,
      graphic,
    };
    const preview = {
      ...clip,
      graphic: providerSurface(graphic, 2160, 3840, 720, 1280),
    };
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    frame.mockImplementation(async (_bundle, { raster }) => {
      started();
      await gate;
      const png = Buffer.alloc(24);
      png.writeUInt32BE(raster.width, 16);
      png.writeUInt32BE(raster.height, 20);
      return png;
    });
    const a = renderer.frame(preview, 10);
    const b = renderer.frame(clip, 10);
    await entered;
    expect(frame).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([a, b]);
    await renderer.frame(preview, 10);
    expect(frame.mock.calls.map((call) => call[1].raster)).toEqual([
      { width: 720, height: 1280 },
      { width: 2160, height: 3840 },
    ]);
    for (const call of frame.mock.calls)
      expect(call[1].timing).toMatchObject({
        width: 2160,
        height: 3840,
        exactSourceTime: fraction(1, 2),
      });
    await expect(renderer.frame(clip, 55)).rejects.toThrow(/outside/);
    await expect(
      renderer.frame(clip, 11, AbortSignal.abort()),
    ).rejects.toMatchObject({ name: 'AbortError' });
    frame.mockClear();
    const options = {
      ...canvas,
      frameCount: 60,
      visualClips: [clip],
      renderGraphic: renderer.frame,
    };
    await expect(
      renderTimelineFrame({
        ...options,
        range: { startFrame: 5, endFrame: 6 },
        output: join(root, 'preview.png'),
        maxDimension: 1280,
        previewAtSize: true,
      }),
    ).rejects.toThrow('captured provider raster');
    const delivery = {
      encoderProbe: offlineEncoderProbe,
      ...options,
      output: join(root, 'export.mp4'),
      outputFrameRate: fraction(60),
    };
    expect(
      await inspectTimelineRender(delivery, { pendingSources: new Map() }),
    ).toMatchObject({
      outputFrameCount: 120,
      outputFrameRate: delivery.outputFrameRate,
    });
    await expect(renderVideoTimeline(delivery)).rejects.toThrow(
      'captured provider raster',
    );
    expect(frame.mock.calls.map((call) => call[1].raster)).toEqual([
      { width: 720, height: 1280 },
      { width: 2160, height: 3840 },
    ]);
    for (const call of frame.mock.calls)
      expect(call[1].timing).toMatchObject({
        frameRate: rate,
        exactSourceTime: fraction(1, 3),
      });
    frame.mockRejectedValue(new Error('invalid pixels'));
    const output = join(root, 'delivery.mp4');
    await writeFile(output, 'original');
    await expect(
      withVideoDeliveryReport(
        video,
        output,
        { overwrite: true },
        async (publish) => {
          await renderer.frame(clip, 12);
          const result = { path: output };
          await publish(result, () => writeFile(output, 'changed'));
          return result;
        },
      ),
    ).rejects.toThrow(/sweep.*stripe.ts.*timeline frame 12.*invalid pixels/);
    expect(await readFile(output, 'utf8')).toBe('original');
    await expect(readFile(deliveryReportPath(output))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await renderer.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps exact planned full-canvas rasters distinct even at the same limiting density', () => {
  const graphic = {
    provider: true,
    width: 3840,
    height: 2158,
    key: 'stripe',
    bundleKey: 'provider',
  };
  const preview = providerSurface(graphic, 3840, 2158, 1280, 718);
  const custom = providerSurface(graphic, 3840, 2158, 1600, 718);
  expect(preview.raster).toEqual({ width: 1280, height: 718 });
  expect(custom.raster).toEqual({ width: 1600, height: 718 });
  expect(custom.key).not.toBe(preview.key);
});
