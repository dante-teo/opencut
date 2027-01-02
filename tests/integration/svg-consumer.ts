import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { cliEntry } from './cli-entry.js';
import { ffmpeg } from './media-comparison.js';
const exec = promisify(execFile);
export async function consumer(t: TestContext, name: 'chart' | 'roll') {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'opencut-svg-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.ok(!root.startsWith((await realpath(resolve('.'))) + sep));
  const src = join(root, 'author');
  await cp(resolve('examples', name), src, {
    recursive: true,
    filter: (path) =>
      basename(path) === name ||
      basename(path) === 'profiles' ||
      /(?:\.tsx?|\.json|^pnpm-lock\.yaml)$/.test(basename(path)),
  });
  await exec(
    'pnpm',
    ['--ignore-workspace', 'install', '--frozen-lockfile', '--ignore-scripts'],
    { cwd: src, timeout: 120000, signal: t.signal },
  );
  if (name === 'roll') {
    ffmpeg([
      '-n',
      '-f',
      'lavfi',
      '-i',
      'color=gray:size=360x640:rate=60:duration=3',
      '-pix_fmt',
      'yuv420p',
      join(src, 'plate.mp4'),
    ]);
    ffmpeg([
      '-n',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=1200:sample_rate=48000:duration=0.2',
      '-af',
      'afade=t=out:st=0:d=0.18',
      join(src, 'hit.wav'),
    ]);
  }
  const cli = (...args: string[]) =>
    exec(process.execPath, [cliEntry, ...args], {
      cwd: root,
      timeout: 180000,
      signal: t.signal,
    });
  return { root, src, cli, source: join(src, 'edit.sequence.ts') };
}
