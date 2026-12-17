import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cliEntry } from './cli-entry.js';
import { ffmpeg } from './media-comparison.js';

async function projects(root: string) {
  const cache = join(root, 'recipes');
  const first = join(root, 'first.video.ts');
  const second = join(root, 'second.video.ts');
  const source = join(root, 'source.mov');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=128x128:rate=60',
    '-frames:v',
    '4',
    '-c:v',
    'libx264',
    '-threads',
    '1',
    source,
  ]);
  const resize = (width: number) => ({
    kind: 'video',
    path: 'source.mov',
    recipe: [{ type: 'resize', width, height: 64 }],
  });
  const shared = resize(64);
  const define = (
    path: string,
    assets: Record<string, ReturnType<typeof resize>>,
  ) =>
    writeFile(
      path,
      'export default ' +
        JSON.stringify({
          canvas: { width: 64, height: 64, frameRate: 60, durationFrames: 4 },
          assets,
          tracks: Object.keys(assets).map((asset) => ({
            type: 'video',
            clips: [{ asset, at: 0, sourceOut: 4 }],
          })),
        }),
    );
  await define(first, { active: resize(56), shared });
  await define(second, { shared });
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cliEntry, ...args, '--json'], {
      encoding: 'utf8',
      timeout: 90000,
      env: {
        ...process.env,
        NODE_NO_WARNINGS: '1',
        HOME: root,
        XDG_CACHE_HOME: join(root, 'cache'),
        XDG_DATA_HOME: join(root, 'data'),
      },
    });
  const json = (...args: string[]) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr || String(result.error));
    return JSON.parse(result.stdout);
  };
  const render = (path: string, output: string) =>
    json(
      'render',
      path,
      '--recipe-cache',
      cache,
      '--output',
      join(root, output),
      '--encoder',
      'software',
    );
  const a = render(first, 'first.mp4');
  const b = render(second, 'second.mp4');
  const sharedKey = b.recipeProcessing[0].key;
  const keys = new Set<string>(
    a.recipeProcessing.map(({ key }: { key: string }) => key),
  );
  assert.equal(keys.size, 2);
  assert.ok(keys.delete(sharedKey));
  const [activeKey] = keys;
  assert.ok(activeKey);
  const inspect = (...policy: string[]) =>
    json(
      'inspect',
      'dependencies',
      first,
      '--recipe-cache',
      cache,
      '--cleanup-plan',
      ...policy,
    ).cleanupPlan;
  return {
    first,
    second,
    source,
    cache,
    a,
    b,
    run,
    inspect,
    active: join(cache, activeKey),
    shared: join(cache, sharedKey),
  };
}

async function snapshot(root: string) {
  const entries = (await readdir(root, { recursive: true })).sort();
  return Promise.all(
    entries.map(async (name) => {
      const path = join(root, name);
      const info = await stat(path, { bigint: true });
      const digest = info.isFile()
        ? createHash('sha256')
            .update(await readFile(path))
            .digest('hex')
        : null;
      return [name, info.ino, info.mtimeNs, digest];
    }),
  );
}

test(
  'closeout protects shared recipes and verifies a delivered project without rebuilding',
  { timeout: 240_000 },
  async ({ skip }) => {
    if (process.platform === 'linux') {
      const help = spawnSync('ffmpeg', ['-hide_banner', '-h', 'full'], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      });
      assert.equal(help.status, 0, help.stderr);
      if (!help.stdout.includes('filter_buffered_frames'))
        skip('Software recipes require FFmpeg filter buffer limits.');
    }
    const parent = process.env.OPENCUT_SYNTHETIC_PARENT;
    const root = parent
      ? join(await realpath(parent), 'project')
      : await realpath(await mkdtemp(join(tmpdir(), 'opencut-closeout-')));
    if (parent) await mkdir(root, { recursive: false, mode: 0o700 });
    try {
      const {
        first,
        second,
        source,
        cache,
        active,
        shared,
        a,
        b,
        inspect,
        run,
      } = await projects(root);
      const policy = ['--closeout', '--render-report', a.renderReport];
      const closeout = () => inspect(...policy);
      const apply = (id: string, ...flags: string[]) =>
        run(
          'inspect',
          'dependencies',
          first,
          '--recipe-cache',
          cache,
          ...policy,
          '--apply-cleanup',
          id,
          ...flags,
        );
      const rejected = (id: string, status: string) => {
        const result = apply(id);
        assert.equal(result.status, 1, result.stderr || result.stdout);
        assert.equal(JSON.parse(result.stdout).status, status);
      };
      type Item = { path: string; reason: string; referencedBy?: string[] };
      const ordinary = inspect();
      assert.deepEqual(ordinary.eligible, []);
      for (const path of [active, shared])
        assert.ok(ordinary.keep.some((item: Item) => item.path === path));

      const reviewed = closeout();
      assert.equal(reviewed.mode, 'project-closeout');
      assert.equal(reviewed.disposition, 'trash');
      assert.equal(reviewed.blocked, null);
      assert.notEqual(reviewed.planId, ordinary.planId);
      assert.deepEqual(
        reviewed.eligible.map((item: Item) => item.path),
        [active],
      );
      const candidate = reviewed.eligible[0];
      assert.equal(candidate.rebuild.verified, true);
      assert.ok(candidate.rebuild.chains.length > 0);
      const evidence = candidate.rebuild.chains[0].chain[0].rebuildEvidence;
      assert.equal(evidence.input, source);
      assert.equal(
        evidence.inputSha256,
        createHash('sha256')
          .update(await readFile(source))
          .digest('hex'),
      );
      assert.equal(evidence.recipe.parameters.type, 'resize');
      assert.ok(evidence.toolVersions.ffmpeg.trim());
      assert.deepEqual(evidence.externalDependencies, []);
      assert.ok(candidate.rebuildImpact);
      assert.ok(candidate.bytes > 0);
      assert.equal(reviewed.eligibleBytes, candidate.bytes);
      assert.equal(
        candidate.bytes,
        candidate.files.reduce(
          (sum: number, file: { bytes: number }) => sum + file.bytes,
          0,
        ),
      );
      const retained = reviewed.keep.find((item: Item) => item.path === shared);
      assert.equal(retained?.reason, 'referenced-by-another-timeline');
      assert.ok(retained.referencedBy.includes(first));
      assert.ok(retained.referencedBy.includes(second));
      const originalShared = await snapshot(shared);
      const originalActive = await snapshot(active);
      const required = [
        first,
        second,
        source,
        a.path,
        a.renderReport,
        b.path,
        b.renderReport,
      ];
      const retainedContents = () =>
        Promise.all(required.map((path) => readFile(path)));
      const originalContents = await retainedContents();

      const beforeDryRun = await snapshot(root);
      const dry = apply(reviewed.planId, '--dry-run');
      assert.equal(dry.status, 0, dry.stderr || dry.stdout);
      const preview = JSON.parse(dry.stdout);
      assert.equal(preview.status, 'dry-run');
      assert.deepEqual(preview.wouldMove, reviewed.eligible);
      assert.equal(preview.movedBytes, 0);
      assert.equal(preview.permanentlyReclaimedBytes, 0);
      assert.deepEqual(await snapshot(root), beforeDryRun);
      rejected(ordinary.planId, 'plan-changed');
      assert.deepEqual(await snapshot(active), originalActive);

      const unknown = join(active, 'unexplained.bin');
      await writeFile(unknown, 'synthetic unknown payload');
      const unsafe = closeout();
      assert.deepEqual(unsafe.eligible, []);
      assert.ok(
        unsafe.uncertain.some(
          (item: Item) =>
            item.path === active &&
            item.reason === 'unverified-cache-directory',
        ),
      );
      assert.notEqual(unsafe.planId, reviewed.planId);
      rejected(reviewed.planId, 'plan-changed');
      assert.equal(
        await readFile(unknown, 'utf8'),
        'synthetic unknown payload',
      );
      await rm(unknown);

      const beforeMissing = closeout();
      assert.equal(beforeMissing.eligible.length, 1);
      await rename(source, source + '.missing');
      try {
        const missing = closeout();
        assert.deepEqual(missing.eligible, []);
        assert.ok(missing.missingInputs.includes(source));
        rejected(beforeMissing.planId, 'plan-changed');
        assert.deepEqual(await snapshot(active), originalActive);
      } finally {
        await rename(source + '.missing', source);
      }

      const current = closeout();
      assert.deepEqual(
        current.eligible.map((item: Item) => item.path),
        [active],
      );
      const lease = new DatabaseSync(join(cache, '.cleanup-v1.sqlite'));
      try {
        lease.exec('BEGIN');
        lease.prepare('SELECT count(*) FROM sqlite_master').get();
        rejected(current.planId, 'cache-in-use');
        assert.deepEqual(await snapshot(active), originalActive);
      } finally {
        lease.close();
      }
      assert.deepEqual(await snapshot(shared), originalShared);
      assert.deepEqual(await retainedContents(), originalContents);

      // Linux respects the isolated XDG trash. macOS uses the account's Trash.
      if (process.platform === 'linux') {
        const result = apply(current.planId);
        assert.equal(result.status, 0, result.stderr || result.stdout);
        const applied = JSON.parse(result.stdout);
        assert.equal(applied.status, 'applied', result.stdout);
        assert.deepEqual(applied.moved, [
          { path: active, bytes: current.eligibleBytes },
        ]);
        assert.equal(applied.movedBytes, current.eligibleBytes);
        assert.equal(applied.permanentlyReclaimedBytes, 0);
        assert.deepEqual(applied.skipped, []);
        assert.equal(applied.verification.verified, true);
        assert.equal(applied.verification.deliveryVerified, true);
        assert.equal(applied.verification.rebuildDependenciesVerified, true);
        assert.deepEqual(applied.verification.inputs, {
          verified: true,
          missing: [],
          changed: [],
        });
        await assert.rejects(stat(active), { code: 'ENOENT' });
        const trashed = join(
          root,
          'data',
          'Trash',
          'files',
          candidate.rebuild.key,
        );
        assert.deepEqual(await snapshot(trashed), originalActive);
      } else {
        // Exercise real post-removal inspection without sending files to the account Trash.
        // This simulates the move only. The Linux branch checks the native trash operation.
        const isolated = join(root, 'removed-exclusive');
        await rename(active, isolated);
        assert.deepEqual(await snapshot(isolated), originalActive);
      }
      {
        const after = closeout();
        assert.deepEqual(after.eligible, []);
        assert.deepEqual(after.missingInputs, []);
        assert.equal(after.blocked, null);
        assert.deepEqual(after.requiredFiles, current.requiredFiles);
        assert.deepEqual(after.rebuildStages, current.rebuildStages);
        assert.deepEqual(after.rebuildRoots, current.rebuildRoots);
        await assert.rejects(stat(active), { code: 'ENOENT' });
        assert.deepEqual(await snapshot(shared), originalShared);
        assert.deepEqual(await retainedContents(), originalContents);
        rejected(current.planId, 'plan-changed');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
