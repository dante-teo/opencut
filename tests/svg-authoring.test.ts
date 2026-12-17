import { afterEach, expect, it, vi } from 'vitest';
import { openGraphicsRenderer } from '../packages/media/src/graphics.ts';
import { actor, design } from '../examples/roll/art.ts';
import { image } from '../examples/roll/image.ts';
import { cut } from '../examples/roll/cut.ts';
import { graphicFrameSamples } from '../packages/core/src/graphic-sampling.ts';
import { frameTime } from '../packages/core/src/time.ts';
import { create4K60Delivery } from '../packages/core/src/video-delivery.ts';
import { parseVideoDefinition } from '../packages/core/src/video-definition.ts';
import { compileDeclaredTimeline } from '../packages/core/src/video-compiler.ts';
import { evaluateTimelineFrame } from '../packages/core/src/evaluation.ts';
import { planProjectRender } from '../packages/core/src/render-plan.ts';

const worker = vi.hoisted(() => ({ frame: vi.fn(), close: vi.fn() }));
vi.mock('@opencut/graphics/renderer', () => ({
  openReactGraphics: () => worker,
}));

const hooks = vi.hoisted(() => ({ timing: vi.fn(), render: vi.fn() }));
vi.mock('@opencut/graphics/react', () => ({
  useGraphicTiming: hooks.timing,
  useGraphicData: () => ({ accent: '#ff8055' }),
}));
afterEach(() => {
  vi.unstubAllGlobals();
});
async function loadRoll(path: string) {
  // Vitest transforms the consumer TSX with the classic JSX factory.
  vi.stubGlobal('React', {
    createElement: (_tag: string, props: unknown) => ({ props }),
  });
  const { default: Roll } = await vi.importActual<{
    default: (props: unknown) => { props: { src: string } };
  }>(`../examples/roll/${path}`);
  return Roll;
}
vi.mock('asdtoon', () => ({
  createScene: ({ width, height }: typeof design) => ({
    add: (draw: (input: { time: number }) => string) => ({
      renderSVG(time: number, surface: typeof design, prefix: string) {
        hooks.render(time, surface, prefix);
        return `<svg viewBox="0 0 ${width} ${height}">${draw({ time })}</svg>`;
      },
    }),
  }),
}));

const base = { key: 'a', bundleKey: 'b', ...design, durationFrames: 78 };
const graphic = { ...base, sampling: 'exact' as const };
const clip = {
  clipId: 'roll',
  path: 'Roll.tsx',
  timelineStartFrame: 12,
  sourceStartFrame: 6,
  frameCount: 72,
  graphic,
};
const rate = { numerator: 30000, denominator: 1001 };
const at = (i: number) => frameTime(i, rate);

it('keeps the integer clock separate from fractional seconds at the capture boundary', async () => {
  const renderer = openGraphicsRenderer();
  const bundle = {
    renderer: 'react',
    version: 2,
    backend: 'fake',
    key: 'b',
    js: '',
    css: '',
    resources: {},
  } as const;
  const header = Buffer.alloc(24);
  header.writeUInt32BE(design.width, 16);
  header.writeUInt32BE(design.height, 20);
  const exactSourceTime = { numerator: 13013, denominator: 60000 };
  worker.frame
    .mockResolvedValueOnce(header)
    .mockRejectedValueOnce(new Error('decode failed'));
  try {
    await renderer.frame(bundle, graphic, exactSourceTime, rate);
    const { timing } = worker.frame.mock.calls[0]![1];
    expect(timing).toMatchObject({
      ...design,
      frame: 6,
      seconds: 6006 / 30000,
      exactSourceTime,
    });
    const Roll = await loadRoll(clip.path);
    hooks.timing.mockReturnValue(timing);
    Roll({ contact: 1.2 });
    expect(hooks.render).toHaveBeenLastCalledWith(
      13013 / 60000,
      design,
      'roll-',
    );
    await expect(renderer.frame(bundle, graphic, at(6), rate)).rejects.toThrow(
      'decode failed',
    );
  } finally {
    await renderer.close();
  }
  expect(worker.close).toHaveBeenCalledOnce();
});

it('passes exact source seconds through half-speed seeks and preserves legacy repeats', () => {
  const slow = {
    ...clip,
    retiming: {
      timelineStart: at(12),
      timelineEnd: at(84),
      sourceIn: at(6),
      sourceOut: at(42),
      sourceOriginNs: 0,
      speed: { numerator: 1, denominator: 2 },
    },
  };
  const renderSVG = vi.fn(() => '<svg/>');
  for (const i of [12, 83, 13, 12, 13]) {
    const [exactSourceTime] = graphicFrameSamples(slow, i, rate);
    if (!exactSourceTime || typeof exactSourceTime === 'number')
      throw Error('expected rational time');
    const [legacy] = graphicFrameSamples({ ...slow, graphic: base }, i, rate);
    expect(legacy).toBe(Math.floor(i / 2));
    const seconds = (Number(legacy) * 1001) / 30000;
    image({ ...design, seconds, exactSourceTime }, { renderSVG }, 'a-');
    expect(renderSVG).toHaveBeenLastCalledWith(
      (i * 1001) / 60000,
      design,
      'a-',
    );
    image({ ...design, seconds }, { renderSVG }, 'a-');
    expect(renderSVG).toHaveBeenLastCalledWith(
      (Math.floor(i / 2) * 1001) / 30000,
      design,
      'a-',
    );
  }
});

it.each([42, 51])(
  'keeps contact and sound together at approved frame %i',
  async (impact) => {
    const original = cut({ impact });
    const before = structuredClone(original);
    const delivery = create4K60Delivery(original, { nativeSources: ['plate'] });
    expect(original).toEqual(before);
    for (const [definition, scale] of [
      [original, 1],
      [delivery, 2],
    ] as const) {
      const parsed = parseVideoDefinition(definition);
      const project = await compileDeclaredTimeline(
        { path: '/edit.video.ts', definition: parsed },
        {},
      );
      const plan = planProjectRender(project);
      const asset = parsed.assets?.roll;
      if (
        asset?.kind !== 'graphic' ||
        asset.renderer !== 'react' ||
        !asset.width ||
        !asset.height
      )
        throw Error('missing React surface');
      const Roll = await loadRoll(asset.path);
      const surface = { width: asset.width, height: asset.height };
      expect(
        plan.audioClips.find((c) => c.assetId === 'hit')?.timelineStartFrame,
      ).toBe(impact * scale);
      const roll = plan.visualClips.find((c) => c.assetId === 'roll');
      expect(roll).toMatchObject({
        timelineStartFrame: 12 * scale,
        frameCount: 72 * scale,
        sourceStartFrame: 6 * scale,
      });
      if (roll?.assetId !== 'roll') throw Error('missing roll');
      expect(roll.timelineStartFrame + roll.frameCount).toBe(84 * scale); // exclusive end
      const contact = impact === 42 ? 1.2 : 1.5;
      const size = scale === 1 ? design : { width: 2160, height: 3840 };
      expect(definition.assets?.roll).toMatchObject({
        ...size,
        props: { contact },
        durationFrames: 78 * scale,
      });
      const sample = (frame: number) => {
        if (
          !evaluateTimelineFrame(project, frame).activeClips.some(
            (c) => c.assetId === 'roll',
          )
        )
          return;
        const [t] = graphicFrameSamples(
          {
            ...roll,
            path: asset.path,
            graphic: {
              ...base,
              ...surface,
              durationFrames: asset.durationFrames,
              ...(asset.sampling && { sampling: asset.sampling }),
            },
          },
          frame,
          plan.frameRate,
        );
        if (!t || typeof t === 'number') throw Error('expected exact');
        const seconds = (frame - 6 * scale) / (30 * scale);
        hooks.timing.mockReturnValue({
          ...surface,
          exactSourceTime: t,
          seconds,
        });
        const result = Roll(asset.props);
        expect(hooks.render).toHaveBeenLastCalledWith(seconds, size, 'roll-');
        const svg = decodeURIComponent(result.props.src.split(',')[1]!);
        expect(svg).toContain('viewBox="0 0 720 1280"');
        return svg;
      };
      expect(sample(impact * scale)).toContain('cy="780"');
      expect(sample(impact * scale - 1)).not.toContain('cy="780"');
      expect(sample(12 * scale)).toContain(actor(0.2, contact, '#ff8055'));
      hooks.render.mockClear();
      expect(sample(84 * scale - 1)).toContain(
        actor((78 * scale - 1) / (30 * scale), contact, '#ff8055'),
      );
      expect(sample(84 * scale)).toBeUndefined();
      expect(hooks.render).toHaveBeenCalledOnce();
      expect(sample(42 * scale)).toContain(actor(1.2, contact, '#ff8055'));
      if (scale === 2) {
        expect(sample(85)).not.toEqual(sample(84));
        expect(sample(85)).not.toEqual(sample(86));
      }
    }
  },
);

it('embeds separate image documents without changing local references or swallowing errors', () => {
  const capture = (accent: string) =>
    image(
      { ...design, seconds: 1 },
      { renderSVG: (t) => actor(t, 1, accent) },
      'roll-',
    ).src;
  const first = capture('#abcdef');
  const other = capture('#123456');
  expect(first).not.toEqual(other);
  expect(capture('#abcdef')).toEqual(first);
  for (const uri of [first, other]) {
    expect(uri).toMatch(/^data:image\/svg\+xml;charset=utf-8,%3C/);
    expect(uri).not.toContain('#');
    for (const id of ['gold', 'rim', 'stud']) {
      expect(decodeURIComponent(uri)).toContain(`id="${id}"`);
      expect(decodeURIComponent(uri)).toContain(`url(#${id})`);
    }
  }
  expect(() => capture('invalid')).toThrow('Expected hex accent');
});
