import { expect, it, vi } from 'vitest';
import { reviewLayout } from './video-layout.js';
import { auditOptionsSchema } from './video-audit.js';
import { SourceChangedError } from '@opencut/media';
const canvasPath = await vi.hoisted(async () => {
  const { createRequire } = await import('node:module');
  return createRequire(
    new URL('../../media/package.json', import.meta.url),
  ).resolve('@napi-rs/canvas');
});
vi.mock(canvasPath, () => ({
  GlobalFonts: { registerFromPath: () => true },
  createCanvas: (width: number, height: number) => {
    if (width !== 1 || height !== 1) throw new Error('unexpected raster');
    return {
      getContext: () => ({
        measureText: (line: string) => {
          if (line === 'changed')
            throw new SourceChangedError('mock', 'measurement', 'a', 'b');
          if (line === 'cancelled')
            throw new DOMException('cancelled', 'AbortError');
          if (line === 'broken') throw new Error('missing metrics');
          const width = line === 'wide' ? 10000 : 10;
          return {
            width,
            fontBoundingBoxAscent: 8,
            fontBoundingBoxDescent: 2,
            actualBoundingBoxLeft: 5,
            actualBoundingBoxRight: width,
            actualBoundingBoxAscent: 8,
            actualBoundingBoxDescent: 2,
          };
        },
      }),
    };
  },
}));
const fill = { canvasFill: '#ffffff' };
function review(
  texts: Record<string, unknown>[],
  x = 0,
  grouped = false,
  clipIds: string[] = [],
) {
  const plan = {
    width: 100,
    height: 100,
    frameRate: { numerator: 30, denominator: 1 },
    visualGroups: grouped ? [{ tracks: ['titles'] }] : [],
    visualClips: texts.map((text, i) => ({
      text: { fontSize: 10, ...text },
      clipId: `c${i}`,
      timelineStartFrame: 0,
      frameCount: 1,
      x,
      opacity: 1,
      trackId: 'titles',
    })),
  } as unknown as Parameters<typeof reviewLayout>[0];
  const layout = auditOptionsSchema.parse({
    layout: {
      clipIds,
      insets: { left: 10 },
      protectedRegions: [
        {
          id: 'face',
          left: 0,
          right: 9,
          top: 0,
          bottom: 100,
          startFrame: 0,
          endFrame: 1,
        },
      ],
    },
  }).layout!;
  return reviewLayout(plan, layout, 1, (i) => i, new AbortController().signal);
}
it('continues after missing metrics and measures oversized static ink without a raster', async () => {
  const issues = await review([{ content: 'broken' }, { content: 'wide' }]);
  expect(issues).toContainEqual(
    expect.objectContaining({ clipId: 'c0', classification: 'unavailable' }),
  );
  expect(issues).toContainEqual(
    expect.objectContaining({ clipId: 'c1', reason: 'clipped-text' }),
  );
});
it('retains ink lost at a group boundary', async () => {
  expect(await review([{ content: 'title' }], -45, true)).toContainEqual(
    expect.objectContaining({
      reason: 'clipped-text',
      evidence: expect.objectContaining({
        actualBounds: expect.objectContaining({ left: -5 }),
      }),
    }),
  );
});
it('checks overhang beyond a safe panel against both margins and regions', async () => {
  expect(
    await review([{ content: 'title', background: { color: '#ffffff' } }], -33),
  ).toMatchObject(
    ['outside-safe-area', 'possible-obstruction'].map((reason) => ({
      reason,
      evidence: { actualBounds: { left: 7 } },
    })),
  );
});
it('reviews fills only by explicit ID without expecting ink', async () => {
  expect(await review([fill])).toEqual([]);
  expect(await review([fill], 0, false, ['c0'])).toMatchObject([
    { reason: 'outside-safe-area' },
    { reason: 'possible-obstruction' },
  ]);
});

it('propagates cancellation and source changes', async () => {
  await expect(review([{ content: 'changed' }])).rejects.toBeInstanceOf(
    SourceChangedError,
  );
  await expect(review([{ content: 'cancelled' }])).rejects.toMatchObject({
    name: 'AbortError',
  });
});
