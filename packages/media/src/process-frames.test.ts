import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { upscaleFrameBatch } from './enhance.js';
import { processFrames } from './process-frames.js';

vi.mock('./enhance.js', () => ({
  enhancementBackendVersion: async () => ['test'],
  upscaleFrameBatch: vi.fn(),
}));
vi.mock('./recipe-process.js', () => ({
  recipeBackendVersion: async () => 'test',
}));

const image = (background: string) =>
  sharp({ create: { width: 16, height: 16, channels: 3, background } });

async function render(
  directory: string,
  extension: string,
  width: number,
  height: number,
  count: number,
) {
  for (let index = 0; index < count; index++) {
    await sharp(join(directory, `source${index}${extension}`), {
      ignoreIcc: true,
    })
      .resize(width * 2, height * 2)
      .png()
      .toFile(join(directory, `result${index}.png`));
  }
}

describe.skipIf(process.platform !== 'darwin')('frame publication', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'opencut-publish-'));
    vi.mocked(upscaleFrameBatch).mockReset().mockImplementation(render);
    return () => rm(directory, { recursive: true, force: true });
  });

  const run = (name: string, overwrite = false) =>
    processFrames(join(directory, name), join(directory, 'out', '%d.png'), {
      signal: new AbortController().signal,
      overwrite,
      onProgress: () => {},
    });

  it.each(['png', 'jpeg'] as const)(
    'converts embedded P3 before raw decoding for %s',
    async (format) => {
      await image('#bf5050')
        .withIccProfile('p3')
        [format]()
        .toFile(join(directory, '1.' + format));
      await image('#bf5050')
        [format]()
        .toFile(join(directory, '2.' + format));
      await run('%d.' + format);
      for (const name of ['1.png', '2.png']) {
        const rgb = await sharp(join(directory, 'out', name))
          .raw()
          .toBuffer();
        for (const [channel, expected] of [191, 80, 80].entries())
          expect(Math.abs(rgb[channel]! - expected)).toBeLessThanOrEqual(2);
      }
      expect((await run('%d.' + format)).reused).toBe(2);
    },
  );

  it.each([false, true])(
    'protects the winning receipt during competing publication (overwrite %s)',
    async (overwrite) => {
      if (overwrite) {
        await image('green').png().toFile(join(directory, 'base1.png'));
        await run('base%d.png');
      }
      const inputs = ['red', 'blue'];
      for (const color of inputs)
        await image(color)
          .png()
          .toFile(join(directory, color + '1.png'));
      const ready = Promise.withResolvers<void>();
      let arrived = 0;
      vi.mocked(upscaleFrameBatch).mockImplementation(
        async (work, ext, w, h, count) => {
          await render(work, ext, w, h, count);
          if (++arrived === 2) ready.resolve();
          await ready.promise;
        },
      );
      const outcomes = await Promise.allSettled(
        inputs.map((color) => run(color + '%d.png', overwrite)),
      );
      const winner = outcomes.findIndex(
        (result) => result.status === 'fulfilled',
      );
      expect(winner).toBeGreaterThanOrEqual(0);
      expect(outcomes[1 - winner]).toMatchObject({
        status: 'rejected',
        reason: expect.objectContaining({
          message: expect.stringContaining('Output changed'),
        }),
      });
      const receipt = join(directory, 'out', '.1.png.opencut');
      const before = await readFile(receipt, 'utf8');
      expect((await run(inputs[winner] + '%d.png')).reused).toBe(1);
      expect(await readFile(receipt, 'utf8')).toBe(before);
    },
  );
});
