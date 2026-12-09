import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runTool } from '../../scripts/fixture-lib.js';
import { fixtureDirectory } from '../fixture-paths.js';

const entry = fileURLToPath(
  new URL('../../apps/cli/dist/index.js', import.meta.url),
);

async function project(t: TestContext) {
  await mkdir(fixtureDirectory, { recursive: true });
  const directory = await mkdtemp(
    join(fixtureDirectory, 'delivery-publication-'),
  );
  const scratch = await mkdtemp(join(fixtureDirectory, 'delivery-scratch-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const path = (name: string) => join(directory, name);
  const definition = path('film.video.ts');
  const output = path('film.mp4');
  const report = output + '.render.json';
  const args = (command: string[], useDefaultCache = false) => [
    ...command,
    definition,
    '-o',
    output,
    ...(useDefaultCache ? [] : ['--recipe-cache', path('recipes')]),
    '--encoder',
    'software',
    '--quality',
    'fast',
    '--json',
  ];
  const edit = (durationFrames: number) =>
    writeFile(
      definition,
      'export default ' +
        JSON.stringify({
          canvas: { width: 96, height: 64, frameRate: 24, durationFrames },
          tracks: [],
        }),
    );
  await edit(12);
  return { directory, scratch, path, output, report, args, edit };
}

function run(
  args: string[],
  {
    status = 0,
    env = process.env,
    preload,
  }: {
    status?: number;
    env?: NodeJS.ProcessEnv;
    preload?: string;
  } = {},
) {
  const result = spawnSync(
    process.execPath,
    [
      ...(preload
        ? ['--import', 'data:text/javascript,' + encodeURIComponent(preload)]
        : []),
      entry,
      ...args,
    ],
    { encoding: 'utf8', timeout: 45_000, env },
  );
  assert.equal(
    result.status,
    status,
    result.error?.message ?? result.stderr + result.stdout,
  );
  return result;
}

test('packet buffer exhaustion keeps a verified delivery and explains unavailable revision evidence', async (t) => {
  const { path, output, report, args } = await project(t);
  const probe = runTool('which', ['ffprobe']).trim();
  await mkdir(path('bin'));
  await writeFile(
    path('bin/ffprobe'),
    `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args.includes('packet=pts,dts,duration,size,data_hash,pos,flags:stream=extradata_hash')) {
  // An oversized record exercises the native packet reader's limit.
  const chunk = Buffer.alloc(1024 * 1024, 32);
  for (let i = 0; i < 65; i++) process.stdout.write(chunk);
} else {
  const native = spawnSync(process.env.OPENCUT_REAL_FFPROBE, args, { stdio: 'inherit' });
  process.exitCode = native.status ?? 1;
}
`,
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    PATH: [path('bin'), process.env.PATH].join(delimiter),
    OPENCUT_REAL_FFPROBE: probe,
  };
  const strict = run([...args(['render']), '--revision-evidence'], {
    status: 1,
    env,
  });
  assert.match(strict.stderr, /packet verification buffer/);
  await assert.rejects(readFile(output), { code: 'ENOENT' });
  await assert.rejects(readFile(report), { code: 'ENOENT' });

  const result = JSON.parse(run(args(['render']), { env }).stdout);
  assert.deepEqual(result, JSON.parse(await readFile(report, 'utf8')));
  assert.equal(result.path, output);
  assert.equal(result.frameCount, 12);
  assert.equal(result.revisionEvidence, undefined);
  assert.match(
    result.revisionEvidenceUnavailable,
    /packet verification buffer/,
  );
  assert.equal(result.renderSettings.quality, 'fast');
  assert.equal(
    result.outputFingerprint.bytes,
    (await readFile(output)).byteLength,
  );
});

test('report and MP4 publication failures preserve the previous delivery and permit a retry', async (t) => {
  const { directory, scratch, output, report, edit, args } = await project(t);
  const env = {
    ...process.env,
    OPENCUT_SCRATCH_DIR: scratch,
    OPENCUT_TEST_OUTPUT: output,
    OPENCUT_TEST_REPORT: report,
  };
  const preload = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const write = fs.writeFile;
    const rename = fs.rename;
    fs.writeFile = async (file, ...args) => {
      if (typeof file === 'string' && /\\/opencut-delivery-[^/]+\\/report.json$/.test(file)) {
        if (!file.startsWith(process.env.OPENCUT_SCRATCH_DIR + '/'))
          throw new Error('Report was staged outside the configured scratch directory');
        if (process.env.OPENCUT_REPORT_FAULT === 'disk')
          throw Object.assign(new Error('Injected ENOSPC staging report'), { code: 'ENOSPC' });
        if (process.env.OPENCUT_REPORT_FAULT === 'collision')
          await write(process.env.OPENCUT_TEST_REPORT, 'concurrent report', { flag: 'wx' });
      }
      return write(file, ...args);
    };
    fs.rename = async (source, target) => {
      if (process.env.OPENCUT_REPORT_FAULT === 'commit-and-rollback') {
        if (target === process.env.OPENCUT_TEST_OUTPUT)
          throw Object.assign(new Error('Injected scratch budget failure'), {
            code: 'SCRATCH_BUDGET_EXCEEDED',
            storage: { limitBytes: 8, accountedBytes: 8, remainingBytes: 0 },
          });
        if (target === process.env.OPENCUT_TEST_REPORT && source.endsWith('/previous.json'))
          throw new Error('Injected rollback failure');
      }
      if (target === process.env.OPENCUT_TEST_OUTPUT && process.env.OPENCUT_REPORT_FAULT === 'commit') {
        const report = JSON.parse(await fs.readFile(process.env.OPENCUT_TEST_REPORT, 'utf8'));
        if (report.frameCount !== 24) throw new Error('Expected the new report before MP4 commit');
        throw Object.assign(new Error('Injected EIO committing MP4'), { code: 'EIO' });
      }
      return rename(source, target);
    };
    syncBuiltinESMExports();
  `;
  const fail = (fault: string, ...flags: string[]) =>
    run([...args(['render']), ...flags], {
      status: 1,
      env: { ...env, OPENCUT_REPORT_FAULT: fault },
      preload,
    });

  assert.match(
    fail('collision').stderr,
    /Refusing to overwrite existing render report/,
  );
  await assert.rejects(readFile(output), { code: 'ENOENT' });
  assert.equal(await readFile(report, 'utf8'), 'concurrent report');
  await rm(report);

  run(args(['render']));
  const [previousVideo, previousReport] = await Promise.all([
    readFile(output),
    readFile(report),
  ]);
  await edit(24);
  for (const [fault, message] of [
    ['disk', /Injected ENOSPC staging report/],
    ['commit', /Cannot publish render/],
  ] as const) {
    assert.match(fail(fault, '--overwrite').stderr, message);
    assert.deepEqual(await readFile(output), previousVideo);
    assert.deepEqual(await readFile(report), previousReport);
    assert.deepEqual(await readdir(scratch), []);
    assert.ok(
      !(await readdir(directory)).some((name) => name.startsWith('.opencut-')),
    );
  }
  const retry = JSON.parse(run([...args(['render']), '--overwrite']).stdout);
  assert.equal(retry.frameCount, 24);
  assert.deepEqual(retry, JSON.parse(await readFile(report, 'utf8')));

  const failed = fail('commit-and-rollback', '--overwrite');
  const diagnostic = JSON.parse(failed.stderr.trim().split('\n').at(-1)!);
  assert.match(diagnostic.error.message, /Could not restore the render report/);
  assert.equal(diagnostic.error.code, 'SCRATCH_BUDGET_EXCEEDED');
  assert.deepEqual(diagnostic.error.storage, {
    limitBytes: 8,
    accountedBytes: 8,
    remainingBytes: 0,
  });
});

test('render plan checks orphaned reports and an explicit recipe cache works with an unusable default', async (t) => {
  const { path, output, report, args } = await project(t);
  const defaultCache = path('default-cache');
  await writeFile(defaultCache, 'not a writable directory');
  const env = { ...process.env, XDG_CACHE_HOME: defaultCache };
  run(args(['render']), { env });
  await rename(output, path('moved.mp4'));
  const previous = await readFile(report);
  for (const command of [['render', 'plan'], ['render']]) {
    const result = run(args(command), { status: 1, env });
    assert.match(result.stderr, /Refusing to overwrite existing render report/);
    assert.deepEqual(await readFile(report), previous);
    await assert.rejects(readFile(output), { code: 'ENOENT' });
  }
  const plan = JSON.parse(
    run([...args(['render', 'plan']), '--overwrite'], { env }).stdout,
  );
  assert.equal(plan.ok, true);
  const approved = JSON.parse(
    run([...args(['render']), '--overwrite'], { env }).stdout,
  );
  assert.deepEqual(approved, JSON.parse(await readFile(report, 'utf8')));
});

test('the default cache evicts the oldest owned entries when its last user leaves', async (t) => {
  const { path, scratch, args } = await project(t);
  const cacheHome = path('cache-home');
  const cache = join(cacheHome, 'opencut', 'recipes-v3');
  const old = join(cache, 'a'.repeat(64));
  const recent = join(cache, 'b'.repeat(64));
  const unknown = join(cache, 'c'.repeat(64));
  const otherApp = join(cacheHome, 'other-app');
  for (const directory of [old, recent, unknown, otherApp])
    await mkdir(directory, { recursive: true });
  for (const directory of [old, recent]) {
    await writeFile(join(directory, 'media.mov'), Buffer.alloc(96 * 1024, 1));
    await writeFile(join(directory, 'result.json'), '{}');
  }
  await utimes(old, new Date(1000), new Date(1000));
  await writeFile(join(unknown, 'keep.txt'), 'user data');
  await writeFile(join(otherApp, 'keep.txt'), 'other app');
  await symlink(otherApp, join(cache, 'd'.repeat(64)));

  const env = {
    ...process.env,
    XDG_CACHE_HOME: cacheHome,
    OPENCUT_SCRATCH_DIR: scratch,
    OPENCUT_CACHE_MAX_BYTES: String(160 * 1024),
  };
  const cacheReader = new DatabaseSync(join(cache, '.cleanup-v1.sqlite'));
  try {
    cacheReader.exec('BEGIN');
    cacheReader.prepare('SELECT count(*) FROM sqlite_master').get();
    run(args(['render'], true), { env });
    assert.ok((await readdir(cache)).includes('a'.repeat(64)));
  } finally {
    cacheReader.close();
  }
  run([...args(['render'], true), '--overwrite'], { env });
  await assert.rejects(readFile(join(old, 'media.mov')), { code: 'ENOENT' });
  assert.equal((await readFile(join(recent, 'media.mov'))).length, 96 * 1024);
  assert.equal(await readFile(join(unknown, 'keep.txt'), 'utf8'), 'user data');
  assert.equal(await readFile(join(otherApp, 'keep.txt'), 'utf8'), 'other app');
  assert.deepEqual(await readdir(scratch), []);
});
