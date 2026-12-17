import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { fixtureDirectory } from '../fixture-paths.js';

const run = promisify(execFile);

it('cancels pending and CPU-bound SDK authoring and recovers from a worker exit', async () => {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(join(fixtureDirectory, 'authoring-worker-'));
  try {
    const script = join(directory, 'test.mjs');
    await Promise.all([
      writeFile(
        join(directory, 'pending.video.ts'),
        `
import { writeFileSync } from 'node:fs';
writeFileSync('pending.entered', '');
await new Promise(() => {});
`,
      ),
      writeFile(
        join(directory, 'busy.video.ts'),
        `
import { writeFileSync } from 'node:fs';
writeFileSync('busy.entered', '');
for (;;) {}
`,
      ),
      writeFile(join(directory, 'crash.video.ts'), 'process.exit(23);'),
      writeFile(join(directory, 'local.ts'), 'export const title = "first";'),
      writeFile(
        join(directory, 'edit.video.ts'),
        `
import { defineVideo } from '@opencut/sdk';
const { title } = await import('./local.ts');
console.log('Authoring', title);
setInterval(() => {}, 60_000);
export default defineVideo({
  name: title,
  canvas: { width: 192, height: 108, frameRate: 30, durationFrames: 1 },
  tracks: [{
    type: 'text',
    clips: [{ id: 'title', at: 0, duration: 1, text: { content: title } }],
  }],
});
`,
      ),
      writeFile(
        script,
        `
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { compileVideo } from '@opencut/sdk';

for (const mode of ['pending', 'busy']) {
  const controller = new AbortController();
  const reason = new Error('Cancel ' + mode);
  const check = setInterval(() => {
    if (existsSync(mode + '.entered')) controller.abort(reason);
  }, 5);
  try {
    await assert.rejects(
      compileVideo(mode + '.video.ts', { signal: controller.signal }),
      (error) => error === reason,
    );
    assert.ok(existsSync(mode + '.entered'));
  } finally {
    clearInterval(check);
  }
}

await assert.rejects(compileVideo('crash.video.ts'), {
  code: 'INVALID_VIDEO_DEFINITION',
  message: /Definition worker exited \\(23\\)/,
});
const options = { processing: { cacheDirectory: 'recipe-cache' } };
const first = await compileVideo('edit.video.ts', options);
assert.equal(first.project.metadata.name, 'first');
const detached = await first.resolveRender();
detached.visualClips[0].text.content = 'Changed by caller';
detached.visualClips.pop();
assert.equal((await first.resolveRender()).visualClips[0].text.content, 'first');
await writeFile('local.ts', 'export const title = "second";');
const next = await compileVideo('edit.video.ts', options);
assert.equal(next.project.metadata.name, 'second');
assert.equal(first.project.metadata.name, 'first');
console.log('completed');
`,
      ),
    ]);
    // The external deadline also catches a CPU-bound script blocking the SDK host.
    const { stdout, stderr } = await run(process.execPath, [script], {
      cwd: directory,
      timeout: 8_000,
      killSignal: 'SIGKILL',
    });
    expect(stdout.trim(), stderr).toBe('completed');
    expect(stderr).toContain('Authoring first');
    expect(stderr).toContain('Authoring second');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
