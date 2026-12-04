import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { nativeKernels } from '../../packages/media/src/native-kernels.js';
import { runMediaTool } from '../../packages/media/src/process.js';
import { withRenderBudget } from '../../packages/media/src/render-budget.js';

const exec = promisify(execFile);
const helper = fileURLToPath(
  new URL('../../packages/media/dist/process-memory', import.meta.url),
);

function spawnResidentGroup() {
  return spawn(
    '/bin/sh',
    [
      '-c',
      '"$1" -e "$2" & wait',
      'opencut-rss-test',
      process.execPath,
      'const resident = Buffer.alloc(8 * 1024 ** 2, 1); setInterval(() => resident[0], 10_000); console.log(process.pid);',
    ],
    { detached: true, stdio: ['ignore', 'pipe', 'inherit'] },
  );
}

test(
  'a render memory failure reaps its worker and closes the job to further work',
  {
    skip: !['linux', 'darwin'].includes(process.platform),
  },
  async () => {
    await withRenderBudget({ maxNativeBytes: 64 * 1024 ** 2 }, async () => {
      let pid: number | undefined;
      const worker = runMediaTool(
        process.execPath,
        [
          '-e',
          'console.log(process.pid); const bytes = Buffer.alloc(96 * 1024 ** 2, 1); setInterval(() => console.log(bytes[0]), 1000);',
        ],
        1024,
        5_000,
        {
          onStdout(chunk) {
            pid ??= Number(chunk.toString().trim());
          },
        },
      );
      let failure: unknown;
      await assert.rejects(worker, (error: unknown) => {
        failure = error;
        return (
          error instanceof Error &&
          error.message === 'Render exceeded its native memory budget.'
        );
      });
      assert.ok(pid && Number.isSafeInteger(pid));
      assert.throws(() => process.kill(pid!, 0), { code: 'ESRCH' });
      await assert.rejects(
        runMediaTool(process.execPath, ['-v']),
        (error: unknown) => error === failure,
      );
    });
  },
);

test(
  'native RSS samples detached groups and unique PIDs without starting a tool',
  {
    skip: !['darwin', 'linux'].includes(process.platform),
  },
  async () => {
    const child = spawnResidentGroup();
    const exit = once(child, 'exit');
    const signal = AbortSignal.timeout(5_000);
    const { sampleProcessMemory } = nativeKernels();
    assert.ok(child.pid);
    const leader = child.pid;
    let worker: number | undefined;
    try {
      const [chunk] = await once(child.stdout, 'data', { signal });
      const reported = Number(chunk.toString().trim());
      assert.ok(Number.isSafeInteger(reported) && reported > 1);
      worker = reported;
      const single = await sampleProcessMemory([leader], []);
      const both = await sampleProcessMemory([leader, worker], []);
      const combined = await sampleProcessMemory(
        [leader, worker, worker],
        [leader],
      );
      const groupOnly = await sampleProcessMemory([], [leader]);
      assert.ok(single > 0 && both > single);
      assert.equal(combined, groupOnly);
      assert.ok(Math.abs(groupOnly - both) <= 1024 * 1024);
    } finally {
      // Let the shell reap its child before the test can exit.
      if (worker && child.exitCode === null) process.kill(worker, 'SIGTERM');
      if (!worker) process.kill(-leader, 'SIGTERM');
      await exit;
    }
    assert.equal(await sampleProcessMemory([leader], []), 0);
  },
);

test(
  'macOS native RSS agrees with the packaged helper',
  {
    skip: process.platform !== 'darwin',
  },
  async () => {
    const child = spawnResidentGroup();
    const exit = once(child, 'exit');
    const signal = AbortSignal.timeout(5_000);
    async function rss(mode: 'pids' | 'group', ...pids: number[]) {
      const { stdout } = await exec(helper, [mode, ...pids.map(String)], {
        signal,
      });
      assert.match(stdout.trim(), /^\d+$/);
      return Number(stdout);
    }
    assert.ok(child.pid);
    const leader = child.pid;
    let worker: number | undefined;
    try {
      const [chunk] = await once(child.stdout, 'data', { signal });
      const reported = Number(chunk.toString().trim());
      assert.ok(Number.isSafeInteger(reported) && reported > 1);
      worker = reported;
      const single = await rss('pids', leader);
      const both = await rss('pids', leader, worker);
      const group = await rss('group', leader);
      const native = await nativeKernels().sampleProcessMemory(
        [leader, worker],
        [leader],
      );
      assert.ok(single > 0 && both > single && group > single);
      assert.ok(Math.abs(group - both) <= 1024 * 1024);
      assert.ok(Math.abs(native - group) <= 1024 * 1024);
    } finally {
      if (worker && child.exitCode === null) process.kill(worker, 'SIGTERM');
      if (!worker) process.kill(-leader, 'SIGTERM');
      await exit;
    }
    assert.equal(await rss('pids', leader), 0);
  },
);
