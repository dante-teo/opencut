import { previewSettings } from '../../apps/cli/src/live-preview.js';
import { fraction } from '../fixture-values.js';
import { it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { previewSubtitleRasters } from '../../packages/media/src/render.js';
import {
  planPlayback,
  previewDependencies,
} from '../../apps/cli/src/live-sections.js';

type Plan = Parameters<typeof planPlayback>[0];
const settings: Parameters<typeof planPlayback>[2] = {
  file: 'test',
  renderer: 'build',
  size: 640,
  frameRateLimit: fraction(30),
  quality: 'fast',
  quick: true,
  audioComparison: undefined,
};
const base: Plan = {
  width: 3840,
  height: 2160,
  frameRate: fraction(60),
  frameCount: 10800,
  backgroundColor: '#111111',
  sourceMetadata: new Map(),
  visualClips: [
    {
      clipId: 'caption',
      subtitle: true,
      timelineStartFrame: 5400,
      frameCount: 300,
      sourceStartFrame: 0,
      text: { content: 'Before' },
    },
    {
      clipId: 'opening',
      timelineStartFrame: 600,
      frameCount: 300,
      sourceStartFrame: 0,
      path: 'art',
      graphic: { width: 640, height: 360, key: 'props', bundleKey: 'module' },
    },
  ],
  audioClips: [
    {
      path: 'song',
      assetId: 'song',
      clipId: 'music',
      timelineStartFrame: 0,
      sourceStartFrame: 0,
      frameCount: 10800,
      volume: 1,
      muted: false,
      required: true,
    },
  ],
};
function plan(changes: Partial<Plan> = {}, asset = 'art') {
  return planPlayback(
    { ...base, ...changes },
    (p) => (p === 'art' ? asset : p),
    settings,
  ).sections;
}
const original = plan();
function review(
  plan: Plan,
  rasters?: Map<Plan['visualClips'][number], string>,
) {
  return planPlayback(plan, (p) => p, {
    ...settings,
    review: true,
    ...(rasters && { subtitleRasters: rasters }),
  });
}

it('uses absolute review boundaries and keeps unaffected picture on odd lengths, trims and mix edits', () => {
  const media = (cut: number) => ({
    ...base,
    frameCount: 2071,
    visualClips: [
      {
        clipId: 'a',
        path: 'video',
        timelineStartFrame: 0,
        sourceStartFrame: 0,
        frameCount: cut,
      },
      {
        clipId: 'b',
        path: 'video',
        timelineStartFrame: cut,
        sourceStartFrame: cut + 120,
        frameCount: 2071 - cut,
      },
    ],
  });
  const { sections, canJoin } = review(media(900));
  expect(canJoin).toBe(true);
  expect(sections.map((s) => s.end)).toEqual([
    300, 600, 900, 1200, 1500, 1800, 2071,
  ]);
  const misses = (plan: Plan) =>
    review(plan)
      .sections.filter((s, i) => s.key !== sections[i]?.key)
      .map((s) => s.start);
  expect(misses(media(930))).toEqual([900]);
  expect(misses({ ...media(900), audioClips: [] })).toEqual([]);
  expect(misses({ ...media(900), frameCount: 2072 })).toHaveLength(7);
  expect(review({ ...base, frameCount: 355 }).sections).toEqual([]);
  expect(
    review({ ...base, frameCount: 907 }).sections.map((s) => s.end),
  ).toEqual([300, 600, 907]);
  expect(review({ ...base, frameCount: 45001 }).sections).toEqual([]);
});

it('uses actual caption ink when regenerating an embedded font and keeps the pinned plan intact', async () => {
  const font = await readFile('packages/media/fonts/NotoEmoji.ttf');
  async function captions(fontBytes: Buffer, content: string) {
    const embeddedFont = fontBytes.toString('base64');
    const plan = {
      ...base,
      frameCount: 900,
      visualClips: ['😀', content].map((title, i) => ({
        clipId: 'cue' + i,
        subtitle: true as const,
        timelineStartFrame: i * 300,
        frameCount: 60,
        sourceStartFrame: 0,
        text: { content: title, embeddedFont, fontSize: 110 },
      })),
    };
    const rasters = await previewSubtitleRasters({
      ...plan,
      maxDimension: 640,
      previewAtSize: true,
    });
    expect(rasters.size).toBe(2);
    const keys = review(plan, rasters).sections.map((s) => s.key);
    expect(plan.visualClips[0]?.text.embeddedFont).toBe(embeddedFont);
    return keys;
  }
  const first = await captions(font, '😮');
  const padded = Buffer.concat([font, Buffer.alloc(4)]);
  expect(await captions(padded, '😮')).toEqual(first);
  const edited = await captions(padded, '😆');
  expect(edited.filter((key, i) => key !== first[i])).toEqual([edited[1]]);
});
const changed = (next: ReturnType<typeof plan>) =>
  next.filter((s, i) => s.key !== original[i]?.key).map((s) => s.start);
it('keeps the opener and outro when a subtitle changes', () => {
  const visualClips = structuredClone(base.visualClips);
  visualClips[0]!.text!.content = 'After';
  expect(changed(plan({ visualClips }))).toEqual([5400]);
  expect(
    changed(
      plan({
        frameCount: 10980,
        visualClips: base.visualClips.map((c, i) => ({
          ...c,
          clipId: 'renumbered' + i,
        })),
      }),
    ),
  ).toEqual([10800]);
  expect(changed(plan({ backgroundColor: '#ffffff' }))).toHaveLength(
    original.length,
  );
});
it('binds source and bundle changes to the visible scene', () => {
  const visualClips = structuredClone(base.visualClips);
  visualClips[1]!.graphic!.bundleKey = 'updated';
  expect(changed(plan({ visualClips }))).toEqual([600]);
  expect(changed(plan({}, 'replacement'))).toEqual([600]);
});
it('retains picture keys for audio changes except on audio-reactive scenes', () => {
  const audioClips = structuredClone(base.audioClips);
  audioClips[0]!.volume = 0.25;
  const remix = plan({ audioClips });
  expect(changed(remix)).toHaveLength(original.length);
  expect(remix.map((s) => s.picture)).toEqual(original.map((s) => s.picture));
  const visualClips = structuredClone(base.visualClips);
  const layer = visualClips[1]!.graphic!;
  layer.audioAnalysis = { source: 'mix' } as NonNullable<
    typeof layer.audioAnalysis
  >;
  const before = plan({ visualClips });
  expect(
    plan({ visualClips, audioClips })
      .filter((s, i) => s.picture !== before[i]?.picture)
      .map((s) => s.start),
  ).toEqual([600]);
});

it('shares equal length held titles only when no sound or movement depends on time', () => {
  const visualClips = [
    {
      clipId: 'title',
      text: { content: 'Still' },
      timelineStartFrame: 0,
      sourceStartFrame: 0,
      frameCount: 10800,
    },
  ];
  const held = plan({ visualClips, audioClips: [] });
  expect(held[2]!.key).toBe(held[3]!.key);
  expect(held[0]!.key).not.toBe(held[2]!.key);
  const audible = plan({ visualClips });
  expect(audible[2]!.key).not.toBe(audible[3]!.key);
});

it('tracks a transition across a boundary even when the base clip is off screen', () => {
  const visualTransitions: Plan['visualTransitions'] = [
    {
      afterClipId: 'opening',
      layers: [
        {
          clipId: 'incoming',
          assetId: 'replacement',
          path: 'replacement.png',
          timelineStartFrame: 890,
          sourceStartFrame: 0,
          frameCount: 20,
          x: 0,
          y: 0,
          scale: 1,
          opacity: 1,
          fit: 'contain',
          ramp: { startFrame: 890, endFrame: 910, direction: 'in' },
        },
      ],
    },
  ];
  const before = plan({ visualTransitions });
  visualTransitions[0]!.layers[0]!.path = 'new.png';
  const after = plan({ visualTransitions });
  expect(
    after.filter((s, i) => s.key !== before[i]!.key).map((s) => s.start),
  ).toEqual([600, 900]);
});

it('aligns preview boundaries to the capped cadence and ignores private snapshot names', () => {
  const snapshots = (path: string, id: string) =>
    planPlayback(
      { ...base, audioClips: base.audioClips.map((c) => ({ ...c, path })) },
      (p) => p,
      { ...settings, frameRateLimit: fraction(15, 2) },
      new Map([[path, id]]),
    ).sections;
  const sections = snapshots('first', 'source');
  expect(sections[0]!.end).toBe(24);
  expect(sections.slice(0, -1).every((s) => (s.end - s.start) % 8 === 0)).toBe(
    true,
  );
  expect(snapshots('next', 'source')).toEqual(sections);
  expect(snapshots('next', 'different')[0]!.key).not.toBe(sections[0]!.key);
});

it('includes limiter history and lookahead across audio cuts', () => {
  const audioClips = [
    { ...base.audioClips[0]!, timelineStartFrame: 600, frameCount: 300 },
  ];
  const before = plan({ audioClips });
  audioClips[0]!.volume = 0.2;
  expect(
    plan({ audioClips })
      .filter((s, i) => s.key !== before[i]?.key)
      .map((s) => s.start),
  ).toEqual([300, 600, 900]);
});

it('uses one cadence for section boundaries and packet copy eligibility', () => {
  const render = (frameCount: number) =>
    planPlayback({ ...base, frameCount }, (p) => p, settings);
  expect(render(300).canJoin).toBe(true);
  expect(render(301).canJoin).toBe(false);
  expect(render(302).canJoin).toBe(true);
  const fractional = planPlayback(
    { ...base, frameRate: fraction(60000, 1001) },
    (p) => p,
    settings,
  );
  expect(fractional.sections[0]!.end).toBe(20);
  expect(fractional.canJoin).toBe(false);
});

it('invalidates track-reactive sections and transitions when a named clip moves between ordinary tracks', () => {
  const input = structuredClone(base);
  const graphic = input.visualClips[1]!.graphic!;
  graphic.audioAnalysis = {
    version: 1,
    source: { track: 'dialogue' },
    window: 1024,
    hop: 512,
    waveform: 16,
    bins: 8,
  };
  input.visualTransitions = [
    {
      afterClipId: 'caption',
      layers: [
        {
          clipId: 'transition',
          path: 'art',
          graphic,
          sourceStartFrame: 0,
          assetId: 'art',
          timelineStartFrame: 1200,
          frameCount: 30,
          x: 0,
          y: 0,
          scale: 1,
          opacity: 1,
          fit: 'contain',
          ramp: { startFrame: 1200, endFrame: 1230, direction: 'in' },
        },
      ],
    },
  ];
  const resolve = (trackId: string) =>
    previewDependencies(input, [{ id: 'music', trackId }]);
  const before = resolve('dialogue'),
    after = resolve('music');
  expect(before).not.toEqual(after);
  expect(input.visualClips[1]!.graphic!.key).toBe('props');
  const first = plan(before),
    next = plan(after);
  expect(
    next.filter((s, i) => s.key !== first[i]!.key).map((s) => s.start),
  ).toEqual([600, 1200]);
  expect(plan(resolve('effects'))).toEqual(next);
});

it('resolves watched settings against launch defaults without retaining previous overrides', () => {
  expect(previewSettings(settings, { fps: 'project' })).toEqual({
    size: 640,
    frameRateLimit: undefined,
  });
  expect(previewSettings(settings, { size: 1920 })).toEqual({
    size: 1920,
    frameRateLimit: fraction(30),
  });
  expect(
    previewSettings(settings, { fps: '30000/1001' }).frameRateLimit,
  ).toEqual(fraction(30000, 1001));
  for (const bad of [
    { fps: 0 },
    { fps: 121 },
    { size: 63 },
    { size: 1921 },
    { size: '720' },
    { codec: 'hevc' },
  ])
    expect(() => previewSettings(settings, bad)).toThrow();
});
