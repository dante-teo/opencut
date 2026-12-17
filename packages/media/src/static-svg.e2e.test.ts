import { expect, it } from 'vitest';
import sharp from 'sharp';
import { compileStaticSvg } from './static-svg.js';

it('rasterizes bilingual text and anchored tspans with bundled and declared fonts', async () => {
  const font = await (
    await import('node:fs/promises')
  ).readFile(new URL('../fonts/NotoEmoji.ttf', import.meta.url));
  const bytes =
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="220" height="80">
    <text x="110" y="30" text-anchor="middle" font-size="24" fill="white">中文 OpenCut
      <tspan x="110" dy="30" font-family="Icons">📊</tspan>
    </text>
  </svg>`);
  const bundle = await compileStaticSvg(bytes, 220, 80, { Icons: font });
  const { rasterizeStaticSvg: rasterizeBuiltSvg } =
    await import('../dist/static-svg.js');
  const { data, info } = await sharp(await rasterizeBuiltSvg(bundle))
    .raw()
    .toBuffer({ resolveWithObject: true });
  const pixels = (start: number, end: number) => {
    let count = 0;
    for (let y = start; y < end; y++)
      for (let x = 24; x < 196; x++)
        if (data[(y * info.width + x) * info.channels + 3]! > 0) count++;
    return count;
  };
  expect(pixels(8, 36)).toBeGreaterThan(400);
  expect(pixels(37, 77)).toBeGreaterThan(40);
  expect(data.subarray(0, 4)).toEqual(Buffer.from([0, 0, 0, 0]));
  await expect(compileStaticSvg(bytes, 220, 80)).rejects.toThrow(
    /Unknown static SVG font family/,
  );
  await expect(
    compileStaticSvg(bytes, 220, 80, { Icons: Buffer.from('bad') }),
  ).rejects.toThrow(/TTF or OTF/);
});
