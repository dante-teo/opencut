/* global window, document */
import process from 'node:process';
import console from 'node:console';
// Standalone browser experiment. Neither engine runs inside OpenCut here.
import { chromium } from 'playwright-core';
import { resolve, join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const output = resolve(process.argv[2]);
const engines = {
  anime: {
    file: resolve(
      'packages/graphics/node_modules/animejs/dist/bundles/anime.umd.min.js',
    ),
    setup: () => {
      window.anime.engine.useDefaultMainLoop = false;
    },
    sample: (ms) => {
      const items = window.items;
      const tl = window.anime.createTimeline({ autoplay: false });
      tl.add(
        items,
        {
          y: [62, 0],
          angle: [-24, 0],
          alpha: [0, 1],
          duration: 650,
          delay: window.anime.stagger(130),
          ease: 'out(2)',
        },
        0,
      );
      tl.seek(ms, true);
    },
  },
  gsap: {
    file: join(output, 'node_modules/gsap/dist/gsap.min.js'),
    setup: () => window.gsap.ticker.sleep(),
    sample: (ms) => {
      const items = window.items;
      const tl = window.gsap.timeline({ paused: true });
      tl.fromTo(
        items,
        { y: 62, angle: -24, alpha: 0 },
        {
          y: 0,
          angle: 0,
          alpha: 1,
          duration: 0.65,
          stagger: 0.13,
          ease: 'power1.out',
        },
        0,
      );
      tl.seek(ms / 1000, true);
    },
  },
};
let previous;
const browser = await chromium.launch({ chromiumSandbox: true });
try {
  for (const [name, engine] of Object.entries(engines)) {
    const dir = join(output, name);
    await mkdir(dir, { recursive: true });
    const page = await browser.newPage({
      viewport: { width: 640, height: 360 },
    });
    await page.setContent(
      '<body style="margin:0;background:#251038"><svg width="640" height="360"></svg></body>',
    );
    await page.addScriptTag({ path: engine.file });
    await page.evaluate(engine.setup);
    const samples = new Map();
    for (const frame of [
      14,
      2,
      ...Array.from({ length: 32 }, (_, i) => i),
      2,
      14,
    ]) {
      await page.evaluate(() => {
        window.items = Array.from({ length: 4 }, () => ({
          y: 62,
          angle: -24,
          alpha: 0,
        }));
      });
      await page.evaluate(engine.sample, (frame * 1000) / 24);
      const values = await page.evaluate(() => {
        const items = window.items;
        document.querySelector('svg').innerHTML = items
          .map(
            ({ y, angle, alpha }, i) =>
              `<text x="0" y="56" text-anchor="middle" font-family="Arial" font-weight="900" font-size="160" fill="${i === 3 ? '#ff7549' : '#ffcefb'}" transform="translate(${140 + i * 120} ${180 + y}) rotate(${angle})" opacity="${alpha}">${'ECHO'[i]}</text>`,
          )
          .join('');
        return items.map(({ y, angle, alpha }) => [y, angle, alpha]);
      });
      const pixels = await page.screenshot();
      if (samples.has(frame))
        assert.ok(
          pixels.equals(samples.get(frame)),
          name + ' repeated seek ' + frame,
        );
      samples.set(frame, pixels);
      for (const [i, pose] of values.entries()) {
        const remaining =
          Math.max(0, Math.min(1, 1 - ((frame * 1000) / 24 - 130 * i) / 650)) **
          2;
        for (const [k, target] of [
          62 * remaining,
          -24 * remaining,
          1 - remaining,
        ].entries())
          assert.ok(
            Math.abs(pose[k] - target) < 0.05,
            JSON.stringify({ name, frame, i, pose, k, target }),
          );
      }
      await writeFile(join(dir, frame + '.png'), pixels);
    }
    console.log(
      name,
      String(engine.sample).replace(/\s/g, '').length,
      'non-space characters',
      samples.size,
      'frames',
    );
    if (previous)
      console.log(
        'identical PNGs',
        [...samples].filter(([frame, bytes]) =>
          previous.get(frame).equals(bytes),
        ).length,
      );
    previous = samples;
    await page.close();
  }
} finally {
  await browser.close();
}
