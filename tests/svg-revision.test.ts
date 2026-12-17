import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  compileVideoGraphics,
  graphicLayer,
} from '../packages/core/src/video-graphics.ts';
import { parseVideoDefinition } from '../packages/core/src/video-definition.ts';
import { graphicsFrameCache } from '../packages/core/src/video-graphics-cache.ts';
import {
  compareRevisionTimelines,
  type RevisionTimeline,
} from '../packages/core/src/video-revision.ts';
import { hashJson } from '../packages/core/src/video-integrity.ts';

// Replace the external bundler and media probe, not capture, receipts or range planning.
vi.mock('@opencut/graphics/renderer', () => ({
  async compileReactGraphic(
    entry: string,
    resources: Record<string, string>,
    read: (path: string, runtime?: boolean) => Promise<Buffer>,
  ) {
    const parts = [await read(entry)];
    if (resources.palette) {
      const nested = await read(join(dirname(entry), 'shape.ts'));
      if (nested.toString() === 'invalid') throw Error('shape.ts: invalid');
      parts.push(
        nested,
        await read(resources.palette),
        await read(join(dirname(entry), 'library.js'), true),
      );
    }
    return { key: hashJson(parts), js: 'fixture', css: '', resources: {} };
  },
}));
vi.mock('@opencut/media', async (original) => ({
  ...(await original<object>()),
  probeMedia: async (path: string) => ({ path, streams: [] }),
}));

it('pins editable and runtime inputs separately and reuses only unchanged graphic samples', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.svg-'));
  try {
    const at = (name: string) => join(dir, name);
    const files = [
      'Actor.tsx',
      'Rail.tsx',
      'shape.ts',
      'palette.json',
      'library.js',
    ];
    for (const name of files) await writeFile(at(name), 'initial');
    const asset = { kind: 'graphic', renderer: 'react', durationFrames: 30 };
    const definition = parseVideoDefinition({
      version: 2,
      canvas: { width: 720, height: 1280, frameRate: 30 },
      assets: {
        actor: {
          ...asset,
          path: 'Actor.tsx',
          resources: { palette: 'palette.json' },
        },
        rail: { ...asset, path: 'Rail.tsx' },
      },
      tracks: [],
    });
    const frameRate = { numerator: 30, denominator: 1 };
    const sample = async () => {
      const graphics = await compileVideoGraphics(
        at('edit.video.ts'),
        definition,
      );
      const cache = graphicsFrameCache(dir);
      const hits: string[] = [];
      const picture = [];
      for (const [id, graphic] of graphics) {
        if (id === 'actor')
          for (const name of files.filter((x) => x !== 'Rail.tsx'))
            expect(
              graphic.inputs.find((x) => x.path === at(name)),
            ).toMatchObject({
              kind: name === 'library.js' ? 'graphic-runtime' : 'graphic',
              fingerprint: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
            });
        const { key } = graphicLayer(graphic, frameRate);
        expect(
          (
            await cache(
              key,
              '1/2',
              async () => Buffer.from(key),
              undefined,
              () => hits.push(id),
            )
          ).toString(),
        ).toBe(key);
        picture.push({
          id,
          key,
          kind: 'graphic' as const,
          startFrame: 0,
          endFrame: 30,
        });
      }
      const timeline: RevisionTimeline = {
        frameRate,
        frameCount: 30,
        width: 720,
        height: 1280,
        picture,
        pictureKey: hashJson(picture),
        pictureSettingsKey: 'image',
        audioSettingsKey: 'audio',
        voiceSettingsKey: 'voice',
        audio: [
          {
            kind: 'music',
            id: 'bed',
            key: 'original',
            startFrame: 0,
            endFrame: 30,
          },
        ],
      };
      return { hits, timeline };
    };
    let previous = await sample();
    expect(previous.hits).toEqual([]);
    await writeFile(at('shape.ts'), 'invalid');
    await expect(sample()).rejects.toThrow(/shape.ts: invalid/);
    for (const name of files.slice(2)) {
      await writeFile(at(name), 'changed');
      const next = await sample();
      expect(next.hits).toEqual(['rail']);
      expect(
        compareRevisionTimelines(previous.timeline, next.timeline).ranges,
      ).toEqual([
        {
          startFrame: 0,
          endFrame: 30,
          affects: 'picture',
          reasons: ['graphic actor'],
        },
      ]);
      previous = next;
    }
    const { timeline, hits } = await sample();
    expect(hits).toEqual(['actor', 'rail']);
    expect(
      compareRevisionTimelines(previous.timeline, {
        ...timeline,
        audio: [{ ...timeline.audio[0]!, key: 'replacement' }],
      }).ranges,
    ).toMatchObject([{ affects: 'audio' }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
