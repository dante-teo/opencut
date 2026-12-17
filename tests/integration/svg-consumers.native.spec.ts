import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { consumer } from './svg-consumer.js';
import {
  compileVideo,
  previewVideo,
  renderCompiledVideo,
  watchVideo,
  type VideoWatchStatus,
} from '@opencut/sdk';

import { decodeFrames, ffmpeg } from './media-comparison.js';
import { decodeAudio } from './audio-comparison.js';
import {
  assertBedTone,
  comparePose,
  contactFrame,
  measureCue,
  combContrast,
} from './svg-evidence.js';

const exec = promisify(execFile);
const rgb = (file: string, index = 0) =>
  decodeFrames(file, [index], 720, 1280).get(index)!;
for (const name of ['chart', 'roll'] as const)
  test(
    `${name}: frozen external React project, range, export and source-free relocation`,
    { timeout: 900000 },
    async (t) => {
      const { root, src, cli, source } = await consumer(t, name);
      const at = (file: string) => join(root, file);
      const log = (data: object) =>
        t.diagnostic(JSON.stringify({ name, ...data }));
      async function compile(label: string) {
        const start = performance.now();
        const video = await compileVideo(source, { quality: 'quality' });
        log({
          label,
          compileMs: performance.now() - start,
          bundles: video.build?.graphics,
        });
        return video;
      }
      async function deliver(
        label: string,
        video: Awaited<ReturnType<typeof compile>>,
      ) {
        const path = at(label + '.mp4');
        const stages: object[] = [];
        const start = performance.now();
        const result = await renderCompiledVideo(video, path, {
          quality: 'quality',
          pictureCacheDirectory: at('cache'),
          onProgress(e) {
            if (e.stage)
              stages.push({
                stage: e.stage,
                clip: e.clipId,
                detail: e.detail,
                range: e.range,
                processed: e.processedFrames,
                hits: e.cacheHits,
                seconds: e.elapsedSeconds,
              });
          },
        });
        log({
          label,
          exportMs: performance.now() - start,
          processPeakKiB: process.resourceUsage().maxRSS,
          stages,
          ranges: result.pictureRanges,
        });
        if (label === 'runtime')
          assert.ok(
            result.pictureRanges?.some(
              (r) =>
                r.startFrame <= 42 &&
                r.endFrame > 42 &&
                r.status === 'rendered',
            ),
            'changed chart range must miss',
          );
        if (label === 'music330')
          assert.ok(
            result.pictureRanges?.length &&
              result.pictureRanges.every((r) => r.status === 'reused'),
            'music-only edit must reuse picture',
          );
        return path;
      }
      const start = performance.now();
      const video = await compile('initial');
      const preview = previewVideo(video);
      await preview.frame(42, at('cold.png'), { quality: 'quality' });
      const coldMs = performance.now() - start;
      const repeat = performance.now();
      await preview.frame(41, at('seek.png'), { quality: 'quality' });
      log({ coldMs, precompiledCaptureMs: performance.now() - repeat });
      const pose = rgb(at('cold.png'));
      const adjacent = rgb(at('seek.png'));
      assert.ok(!pose.equals(adjacent));
      const vendor = name === 'roll' ? 'asdtoon' : 'd3-shape';
      assert.ok(
        video.graphicInputs.some(
          (input) =>
            input.kind === 'graphic-runtime' &&
            input.path.startsWith(src + sep) &&
            input.path.includes(`${sep}${vendor}${sep}`),
        ),
      );
      await cli(
        'preview',
        'clip',
        source,
        '--from',
        '40',
        '--to',
        '45',
        '--size',
        '1280',
        '--quality',
        'quality',
        '-o',
        at('range.mp4'),
      );
      const initial = await deliver('initial', video);
      const reference = rgb(initial, 42);
      log({
        preview: comparePose(pose, reference, adjacent),
        range: comparePose(pose, rgb(at('range.mp4'), 2), adjacent),
      });
      await cli('package', source, '-o', at('bundle'));
      const notices = await readFile(at('bundle/graphics/notices.txt'), 'utf8');
      assert.ok(notices.includes(vendor + '@'));
      assert.match(notices, /react@/);
      assert.ok(
        !(await readdir(at('bundle'), { recursive: true })).some((file) =>
          file.split(sep).includes('node_modules'),
        ),
      );
      if (name === 'chart') {
        // Replace a private directory entry, never write through a pnpm hard link.
        const dependency = video.graphicInputs.find(
          ({ kind, path }) =>
            kind === 'graphic-runtime' &&
            path.startsWith(src + sep) &&
            path.endsWith(join('d3-shape', 'src', 'line.js')),
        );
        assert.ok(dependency);
        const target = await realpath(dependency.path);
        assert.ok(target.startsWith(src + sep));
        const replacement = at('replacement.js');
        await writeFile(
          replacement,
          (await readFile(target, 'utf8')).replace(
            'function line(data) {',
            'function line(data) { return "M100 300H620";',
          ),
          { flag: 'wx' },
        );
        await rename(replacement, target);
        const rebuilt = await compile('runtime change');
        assert.notEqual(
          rebuilt.build?.graphics?.chart,
          video.build?.graphics?.chart,
        );
        const revised = rgb(await deliver('runtime', rebuilt), 42);
        const green = (300 * 720 + 360) * 3 + 1;
        assert.ok(
          reference[green]! < 40 && revised[green]! > 180,
          'new cyan line from edited runtime',
        );
      }
      if (name === 'roll') {
        await readFile(at('bundle/project/shield.ts'));
        await readFile(at('bundle/project/palette.json'));
        const measure = (path: string, expected: number) =>
          measureCue(
            expected,
            contactFrame(
              decodeFrames(
                path,
                Array.from({ length: 18 }, (_, i) => 38 + i),
                720,
                1280,
              ),
            ),
            decodeAudio(path).samples,
          );
        const before = measure(initial, 42);
        const cut = join(src, 'cut.ts');
        const text = await readFile(cut, 'utf8');
        await writeFile(cut, text.replace('impact: 42', 'impact: 51'));
        const moved = await deliver('moved', await compile('moved'));
        const after = measure(moved, 51);
        for (const key of ['audio', 'visual'] as const)
          assert.ok(Math.abs(after[key] - before[key] - 9) <= 1);
        log({ before, after });
        await writeFile(
          join(src, 'palette.json'),
          JSON.stringify({ accent: '#2288ee' }),
        );
        const recolored = await compile('palette');
        assert.equal(
          recolored.build?.graphics?.rail,
          video.build?.graphics?.rail,
        );
        assert.notEqual(
          recolored.build?.graphics?.roll,
          video.build?.graphics?.roll,
        );
        const changed = await deliver('palette', recolored);
        assert.ok(
          !rgb(changed, 51)
            .subarray(650 * 2160, 651 * 2160)
            .equals(rgb(moved, 51).subarray(650 * 2160, 651 * 2160)),
        );
        await writeFile(
          cut,
          (await readFile(cut, 'utf8'))
            .replace(
              'assets: {',
              "assets: { bed: {kind:'audio',path:'bed.wav'},",
            )
            .replace(
              'tracks: [',
              "tracks: [{type:'audio',audioRole:'music',clips:[{asset:'bed',at:0,sourceOut:90}]},",
            ),
        );
        for (const hz of [220, 330]) {
          const label = 'music' + hz;
          ffmpeg([
            '-n',
            '-f',
            'lavfi',
            '-i',
            `sine=frequency=${hz}:sample_rate=48000:duration=3`,
            at(label + '.wav'),
          ]);
          await rename(at(label + '.wav'), join(src, 'bed.wav'));
          const music = await compile(label);
          assert.deepEqual(music.build?.graphics, recolored.build?.graphics);
          const path = await deliver(label, music);
          comparePose(rgb(changed, 51), rgb(path, 51));
          assertBedTone(decodeAudio(path).samples, hz);
        }
      }
      await rename(at('bundle'), at('portable'));
      await rm(src, { recursive: true });
      await rm(at('cache'), { recursive: true });
      // Use the same dependency closure and built files as the release archive.
      const { stageRuntime, readManifest, writeManifest } = createRequire(
        import.meta.url,
      )('../../scripts/release/stage.mjs');
      const runtime = at('runtime'),
        app = resolve('apps/cli');
      const { name: cliName, version, type } = readManifest(app);
      stageRuntime(resolve('.'), runtime, app, readManifest(app));
      writeManifest(runtime, { name: cliName, version, type, private: true });
      const isolated = (...args: string[]) =>
        exec(
          process.execPath,
          ['--no-global-search-paths', join(runtime, 'dist/index.js'), ...args],
          {
            cwd: root,
            signal: t.signal,
            timeout: 180000,
            env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
          },
        );
      await isolated('package', 'verify', at('portable'));
      await isolated(
        'render',
        at('portable/opencut.bundle.video.ts'),
        '--quality',
        'quality',
        '-o',
        at('portable.mp4'),
      );
      log({
        portable: comparePose(reference, rgb(at('portable.mp4'), 42), adjacent),
      });
    },
  );

test(
  'roll: two isolated SVG documents over light and dark, full resolution delivery detail',
  { timeout: 360000 },
  async (t) => {
    const { root, src, source } = await consumer(t, 'roll');
    const entry = join(src, 'Roll.tsx');
    const original = await readFile(entry, 'utf8');
    const frame = async (path: string, index: number, label: string) => {
      const file = join(root, label + '.png');
      await previewVideo(await compileVideo(path)).frame(index, file, {
        quality: 'quality',
      });
      return file;
    };
    const art = join(src, 'art.ts');
    const drawing = await readFile(art, 'utf8');
    await writeFile(
      art,
      drawing.replace(
        'return `<g',
        'return `<rect x="340" y="380" width="40" height="40" fill="#808080" opacity="0.5"/><g',
      ),
    );
    const cut = join(src, 'cut.ts');
    const definition = await readFile(cut, 'utf8');
    for (const bg of ['black', 'white']) {
      ffmpeg([
        '-n',
        '-f',
        'lavfi',
        '-i',
        `color=${bg}:size=360x640:rate=60:duration=3`,
        '-pix_fmt',
        'yuv420p',
        join(src, bg + '.mp4'),
      ]);
      await writeFile(cut, definition.replace('plate.mp4', bg + '.mp4'));
      await writeFile(
        entry,
        original.replace('export default function Roll', 'function Roll') +
          `
 export default function Pair(props: {contact:number}) {return <div style={{position:'absolute',inset:0}}>{[-180,180].map(left=><div key={left} style={{position:'absolute',left,top:0}}><Roll {...props}/></div>)}</div>}`,
      );
      const image = rgb(await frame(source, 42, bg));
      for (const center of [180, 540]) {
        const blue = (dx: number, y: number) =>
          image[(y * 720 + center + dx) * 3 + 2]!;
        const background = bg === 'black' ? 0 : 255;
        assert.ok(
          Math.abs(blue(0, 400) - (background + 128) / 2) < 20,
          'half-alpha over footage',
        );
        assert.ok(Math.abs(blue(0, 650) - 85) < 20, 'opaque accent');
        assert.ok(Math.abs(blue(0, 740) - background) < 20, 'mask hole');
        assert.ok(Math.abs(blue(36, 766) - background) < 20, 'clip corner');
        assert.ok(blue(-26, 740) > blue(26, 740) + 80, 'gradient');
        assert.ok(
          Math.abs(blue(88, 650) - background) < 20,
          'transparent outside',
        );
        assert.ok(Math.abs(blue(78, 650) - background) > 25, 'opaque inside');
      }
    }
    await writeFile(entry, original);
    await writeFile(cut, definition);
    const bars = Array.from(
      { length: 32 },
      (_, i) =>
        `<rect x="${300 + i}" y="300" width="0.5" height="10" fill="white"/>`,
    ).join('');
    await writeFile(
      art,
      drawing.replace(
        'return `<g',
        `return \`<rect x="300" y="300" width="32" height="10"/>${bars}<g`,
      ),
    );
    const low = rgb(await frame(source, 42, 'design'));
    const delivery = await frame(
      join(src, 'delivery.video.ts'),
      84,
      'delivery',
    );
    const scaled = ffmpeg([
      '-i',
      delivery,
      '-vf',
      'scale=720:1280:flags=area',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    ]);
    const parity = comparePose(low, scaled);
    const high = decodeFrames(delivery, [0], 2160, 3840).get(0)!;
    const detail = combContrast(high, 2160, 900, 915);
    assert.ok(detail > 100, `4K contrast ${detail}`);
    const enlarged = Buffer.from(
      Array.from(
        { length: 96 * 3 },
        (_, i) => low[(305 * 720 + 300 + Math.floor(i / 9)) * 3 + (i % 3)]!,
      ),
    );
    assert.ok(combContrast(enlarged, 96, 0, 0) < 10);
    t.diagnostic(JSON.stringify({ detail, parity }));
  },
);

test(
  'roll: recover in the same watch session and publish the last nested shield edit',
  { timeout: 360000 },
  async (t) => {
    const { src, source } = await consumer(t, 'roll');
    const shield = join(src, 'shield.ts');
    const original = await readFile(shield, 'utf8');
    const events: VideoWatchStatus[] = [];
    let notify: (() => void) | undefined;
    const watcher = await watchVideo(source, {
      quality: 'quality',
      maxDimension: 1280,
      signal: t.signal,
      onStatus(event) {
        events.push(event);
        notify?.();
      },
    });
    async function next(status: 'error' | 'ready', after = 0) {
      const deadline = AbortSignal.any([t.signal, AbortSignal.timeout(120000)]);
      for (;;) {
        const result = events.find(
          (e) =>
            e.generation > after &&
            (e.status === 'ready' || e.status === 'error'),
        );
        if (result) {
          assert.equal(
            result.status,
            status,
            result.status === 'error' ? result.error : 'unexpected publication',
          );
          return result;
        }
        if (deadline.aborted)
          assert.fail(
            `Expected ${status} after ${after}, saw ${events.at(-1)?.status}`,
          );
        await new Promise<void>((resolve) => {
          const wake = () => {
            deadline.removeEventListener('abort', wake);
            resolve();
          };
          notify = wake;
          deadline.addEventListener('abort', wake, { once: true });
        });
      }
    }
    let last: string | undefined;
    try {
      const first = await next('ready');
      assert.ok(first.current);
      const before = rgb(first.current.playback.path, 42);
      const staging = shield + '.new';
      await writeFile(staging, 'export const shield = ;');
      await rename(staging, shield);
      const failed = await next('error', first.generation);
      assert.equal(failed.current?.generation, first.generation);
      const start = performance.now();
      await writeFile(staging, original.replace('#ffb000', '#00ff00'));
      await rename(staging, shield);
      const fixed = await next('ready', failed.generation);
      assert.ok(fixed.current);
      last = fixed.current.playback.path;
      t.diagnostic(
        JSON.stringify({
          editToPreviewMs: performance.now() - start,
          generation: fixed.generation,
        }),
      );
      const after = rgb(last, 42);
      const offset = (740 * 720 + 386) * 3;
      assert.ok(
        before[offset]! > 200 &&
          after[offset]! < 110 &&
          after[offset + 1]! > 200,
        'latest green shield',
      );
    } finally {
      await watcher.close();
    }
    assert.ok(last);
    await assert.rejects(readFile(last), { code: 'ENOENT' });
  },
);
