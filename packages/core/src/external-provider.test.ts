import { setTimeout as delay } from 'node:timers/promises';
import type { VideoInput } from './video-input.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { openGraphicsRenderer, providerSurface } from '@opencut/media';
import { compileGraphic, graphicLayer } from './video-graphics.js';
import { createProject } from './project.js';

const frameRate = { numerator: 60, denominator: 1 };
const canvas = {
  ...createProject({ name: 'test' }).settings,
  width: 320,
  height: 180,
  frameRate,
};

it('requests only missing samples, reuses a process and invalidates changed external inputs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'external-'));
  const renderer = openGraphicsRenderer();
  const compile = () =>
    compileGraphic(
      'sweep',
      {
        kind: 'graphic',
        renderer: 'external',
        path: 'draw.cjs',
        resources: { data: 'data.txt' },
        durationFrames: 60,
      },
      join(root, 'edit.sequence.ts'),
      canvas,
    );
  try {
    await writeFile(
      join(root, 'draw.cjs'),
      `
      const fs = require('node:fs');
      require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
        const q = JSON.parse(line);
        fs.appendFileSync('log',JSON.stringify([process.pid,q])+'\\n');
        process.stdout.write(Buffer.alloc(q.width*q.height*4,Number(fs.readFileSync(q.resources.data))));
      });
    `,
    );
    const data = join(root, 'data.txt');
    await writeFile(data, '128');
    vi.stubEnv('OPENCUT_FRAME_RUNTIME', undefined);
    const disabled = await compile();
    const time = { numerator: 1, denominator: 5 };
    await expect(
      renderer.frame(
        disabled.bundle,
        graphicLayer(disabled, frameRate),
        time,
        frameRate,
      ),
    ).rejects.toThrow('OPENCUT_FRAME_RUNTIME');
    vi.stubEnv('OPENCUT_FRAME_RUNTIME', process.execPath);
    const source = await compile();
    const layer = graphicLayer(source, frameRate, { speed: 2 });
    const small = providerSurface(layer, 320, 180, 160, 90);
    const preview = () => renderer.frame(source.bundle, small, time, frameRate);
    const first = await preview();
    expect(first.readUInt32BE(16)).toBe(160);
    expect(await preview()).toEqual(first);
    const full = await renderer.frame(source.bundle, layer, time, frameRate);
    expect(full.readUInt32BE(16)).toBe(320);
    const log = (await readFile(join(root, 'log'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(log).toHaveLength(2);
    expect(log[0][0]).toBe(log[1][0]);
    expect(log[0][1]).toMatchObject({
      frame: 12,
      sourceTime: time,
      width: 160,
      height: 90,
      logicalWidth: 320,
      props: { speed: 2 },
    });
    await writeFile(data, '255');
    await expect(
      renderer.frame(
        source.bundle,
        layer,
        { numerator: 1, denominator: 4 },
        frameRate,
      ),
    ).rejects.toThrow(/changed/i);
    const updated = await compile();
    expect(updated.bundle.key).not.toBe(source.bundle.key);
    expect(
      await renderer.frame(
        updated.bundle,
        graphicLayer(updated, frameRate),
        time,
        frameRate,
      ),
    ).not.toEqual(full);
    await writeFile(
      join(root, 'draw.cjs'),
      "console.error('bad input');process.exit(2)",
    );
    const broken = await compile();
    await expect(
      renderer.frame(
        broken.bundle,
        graphicLayer(broken, frameRate),
        time,
        frameRate,
      ),
    ).rejects.toThrow('bad input');
  } finally {
    vi.unstubAllEnvs();
    await renderer.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('records the runtime for watch and revision checks before and after installation or replacement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'external-watch-'));
  const runtime = join(root, 'interpreter');
  vi.stubEnv('OPENCUT_FRAME_RUNTIME', runtime);
  try {
    await writeFile(join(root, 'draw.py'), '');
    const compile = async () => {
      const watched: VideoInput[] = [];
      const source = await compileGraphic(
        'draw',
        {
          kind: 'graphic',
          renderer: 'external',
          path: 'draw.py',
          durationFrames: 1,
        },
        join(root, 'edit.sequence.ts'),
        canvas,
        (input) => watched.push(input),
      );
      const input = watched.find((item) => item.path === runtime);
      expect(input).toMatchObject({ kind: 'graphic-runtime', path: runtime });
      expect(source.inputs).toContainEqual(input);
      return { key: source.bundle.key, identity: input!.identity };
    };
    const missing = await compile();
    expect(missing.identity).toBeNull();
    await writeFile(runtime, 'first');
    const installed = await compile();
    expect(installed.identity).toBeTruthy();
    expect(installed.key).not.toBe(missing.key);
    await writeFile(runtime, 'replacement');
    const replaced = await compile();
    expect(replaced.identity).not.toBe(installed.identity);
    expect(replaced.key).not.toBe(installed.key);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['cancel', 'timeout'])(
  'closes inherited renderer pipes on %s',
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), 'external-stop-'));
    const renderer = openGraphicsRenderer();
    vi.stubEnv('OPENCUT_FRAME_RUNTIME', process.execPath);
    try {
      await writeFile(
        join(root, 'draw.cjs'),
        `
      process.stdin.once('data', () => {
        require('node:child_process').spawn(process.execPath,['helper.cjs'],{stdio:['ignore','inherit','inherit']});
      });
    `,
      );
      await writeFile(
        join(root, 'helper.cjs'),
        `
      require('node:fs').writeFileSync('ready',String(process.pid));
      setTimeout(()=>process.exit(),5000);
    `,
      );
      const source = await compileGraphic(
        'draw',
        {
          kind: 'graphic',
          renderer: 'external',
          path: 'draw.cjs',
          durationFrames: 1,
        },
        join(root, 'edit.sequence.ts'),
        canvas,
      );
      const controller = new AbortController();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const frame = renderer.frame(
        source.bundle,
        graphicLayer(source, frameRate),
        { numerator: 0, denominator: 1 },
        frameRate,
        controller.signal,
      );
      const rejected = expect(frame).rejects.toThrow(
        mode === 'cancel' ? /cancelled/ : /timed out/,
      );
      let pid = 0;
      for (let attempt = 0; attempt < 200 && !pid; attempt++) {
        await delay(10);
        pid = Number(
          await readFile(join(root, 'ready'), 'utf8').catch(() => ''),
        );
      }
      expect(pid).toBeGreaterThan(0);
      if (mode === 'cancel') controller.abort();
      else vi.advanceTimersByTime(30000);
      await rejected;
      await expect(
        Promise.race([
          renderer.close().then(() => true),
          delay(1500, false, { ref: false }),
        ]),
      ).resolves.toBe(true);
      vi.useRealTimers();
      await vi.waitFor(() =>
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/),
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await renderer.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
