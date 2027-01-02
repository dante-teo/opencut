import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi, onTestFinished } from 'vitest';
import {
  parseCommandLine,
  resolveCommand,
} from '../../apps/cli/src/commands.js';
import { runDependencies } from '../../apps/cli/src/dependencies.js';
import { inspectDefinitionHashes } from '../../packages/core/src/video-files.js';
import {
  identifyVideoInput,
  type RecordVideoInput,
} from '../../packages/core/src/video-input.js';
import {
  fingerprintFile,
  inspectDeliveryRelocation,
  inspectVideoDependencies,
} from '@opencut/core/video';

const evaluation = vi.fn<() => Promise<void>>();

vi.mock('../../packages/core/src/video-script.js', () => ({
  readIsolatedDefinitionScript: async (
    path: string,
    _signal: unknown,
    record: RecordVideoInput,
  ) => {
    await evaluation();
    const source = await readFile(path, 'utf8');
    const module = join(dirname(path), source.split("'")[1]!);
    record(identifyVideoInput(module, 'source'));
    const durationFrames = Number(
      (await readFile(module, 'utf8')).split('default ')[1],
    );
    return {
      value: {
        canvas: { width: 64, height: 64, frameRate: 24, durationFrames },
        assets: source.includes('badge.svg')
          ? { badge: { kind: 'graphic', renderer: 'svg', path: 'badge.svg' } }
          : { shared: { kind: 'video', path: 'shared.mp4' } },
        tracks: [],
      },
    };
  },
}));

async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'delivery-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const original = join(root, 'original');
  await mkdir(original);
  const file = join(original, 'delivery.sequence.ts');
  const output = join(original, 'master.mp4');
  const report = output + '.render.json';
  const script = (path: string) =>
    `import durationFrames from '${path}'; export default {canvas:{width:64,height:64,frameRate:24,durationFrames},assets:{shared:{kind:'video',path:'shared.mp4'}},tracks:[]};`;
  await writeFile(file, script('./duration.ts'));
  await writeFile(join(original, 'duration.ts'), 'export default 4');
  await writeFile(join(original, 'shared.mp4'), 'asset');
  await writeFile(
    join(original, 'preview.sequence.ts'),
    script('./duration.ts'),
  );
  await writeFile(output, 'master');
  const data = {
    path: output,
    metadata: { path: output },
    frameCount: 4,
    definitionPath: file,
    outputFingerprint: await fingerprintFile(output),
    build: {
      definition: { path: file, ...(await inspectDefinitionHashes(file, {})) },
    },
  };
  const saved = JSON.stringify(data);
  await writeFile(report, saved);
  return { file, output, report, original, root, data, saved, script };
}

it('tracks picture inputs and their reports separately from historical evidence', async () => {
  const { file, report, root, original, data } = await fixture();
  await writeFile(
    report,
    JSON.stringify({
      ...data,
      pictureReuse: { baseline: 'shared.mp4' },
      audioReuse: { approvedMaster: 'shared.mp4', mode: 'copy' },
      preflight: {
        event: 'picture-preflight',
        baselineReport: { path: 'baseline.json' },
      },
    }),
  );
  const result = await inspectVideoDependencies(file, {
    renderReport: report,
    recipeCache: join(root, 'cache'),
    cleanupPlan: true,
    closeout: true,
  });
  const purposes = (name: string) =>
    result.files.find((f) => f.relativePath === name)?.purposes;
  expect(purposes('shared.mp4')).toEqual(['project-input', 'render-input']);
  expect(
    result.renderInputs
      ?.filter((input) => input.path === join(original, 'shared.mp4'))
      .map(({ role }) => role)
      .sort(),
  ).toEqual(['approved-audio', 'picture-baseline']);
  expect(purposes('master.mp4.render.json')).toEqual(['delivery-evidence']);
  expect(purposes('baseline.json')).toEqual([
    'render-input',
    'delivery-evidence',
  ]);
  expect(result.cleanupPlan?.missingInputs).toEqual([
    join(original, 'baseline.json'),
  ]);
  expect(result.cleanupPlan?.blocked).toBeTruthy();
  expect(result.cleanupPlan?.eligible).toEqual([]);
});

it('keeps strict inspection and cleanup separate from a moved project diagnostic', async () => {
  const { file, output, report, original, root, saved } = await fixture();
  const options = { renderReport: report, recipeCache: join(root, 'cache') };
  const inventory = await inspectVideoDependencies(file, options);
  expect(
    inventory.files.find((f) => f.relativePath === 'master.mp4')?.roles,
  ).toContain('export');
  for (const definition of [file, join(original, 'preview.sequence.ts')]) {
    const result = await inspectVideoDependencies(definition, {
      recipeCache: options.recipeCache,
    });
    expect(
      result.files.find((f) => f.relativePath === 'shared.mp4')?.regenerable,
    ).toBe(false);
  }
  expect(
    (await inspectDeliveryRelocation(file, report, output)).definition.location,
  ).toBe('same');
  const moved = join(root, 'moved');
  await rename(original, moved);
  const current = join(moved, 'delivery.sequence.ts');
  const master = join(moved, 'master.mp4');
  const evidence = master + '.render.json';
  await expect(
    inspectVideoDependencies(current, {
      ...options,
      renderReport: evidence,
      closeout: true,
      cleanupPlan: true,
    }),
  ).rejects.toMatchObject({ code: 'RENDER_REPORT_TIMELINE_MISMATCH' });
  const { values, positionals } = parseCommandLine([
    'inspect',
    'dependencies',
    current,
    '--render-report',
    evidence,
    '--relocated-output',
    master,
    '--json',
  ]);
  expect(resolveCommand(positionals, values).retainCache).toBe(false);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await runDependencies(current, values);
    const result = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(result).toMatchObject({
      definition: {
        recorded: file,
        current,
        location: 'different',
        source: 'match',
        composition: 'match',
      },
      delivery: { recorded: output, current: master, bytes: 'match' },
      timelineEquivalence: 'unknown',
      projectIdentity: 'unknown',
    });
    expect(result).not.toHaveProperty('cleanupPlan');
    for (const extra of [
      { closeout: true },
      { 'cleanup-plan': true },
      { 'apply-cleanup': 'a'.repeat(64) },
    ])
      await expect(
        runDependencies(current, { ...values, ...extra }),
      ).rejects.toThrow('read-only');
  } finally {
    log.mockRestore();
  }
  expect(await readFile(evidence, 'utf8')).toBe(saved);
  expect((await readdir(moved)).sort()).toEqual([
    'delivery.sequence.ts',
    'duration.ts',
    'master.mp4',
    'master.mp4.render.json',
    'preview.sequence.ts',
    'shared.mp4',
  ]);
});

it('distinguishes adjusted imports, different compositions and unavailable inputs', async () => {
  const { file, root, report, output, script, original } = await fixture();
  const nested = join(original, 'nested');
  await mkdir(nested);
  const current = join(nested, 'delivery.sequence.ts');
  await rename(file, current);
  await writeFile(current, script('../duration.ts'));
  const inspect = () => inspectDeliveryRelocation(current, report, output);
  expect((await inspect()).definition).toMatchObject({
    source: 'different',
    composition: 'match',
  });
  await writeFile(join(original, 'duration.ts'), 'export default 8');
  expect(await inspect()).toMatchObject({
    definition: { source: 'different', composition: 'different' },
    delivery: { bytes: 'match' },
    timelineEquivalence: 'unknown',
  });
  await rm(join(original, 'duration.ts'));
  expect(await inspect()).toMatchObject({
    definition: { source: 'unavailable' },
    delivery: { bytes: 'match' },
  });
  const other = join(root, 'delivery.sequence.ts');
  await writeFile(other, script('./duration.ts'));
  await writeFile(join(root, 'duration.ts'), 'export default 12');
  const otherMaster = join(root, 'master.mp4');
  await writeFile(otherMaster, 'other!');
  expect(
    await inspectDeliveryRelocation(other, report, otherMaster),
  ).toMatchObject({
    projectIdentity: 'unknown',
    definition: { composition: 'different' },
    delivery: { bytes: 'fingerprint-mismatch' },
  });
});

it('checks a moved pair without trusting names or incomplete evidence', async () => {
  const { file, root, report, output, data } = await fixture();
  const master = join(root, 'master.mp4');
  const evidence = master + '.render.json';
  await rename(output, master);
  await rename(report, evidence);
  const inspect = () => inspectDeliveryRelocation(file, evidence, master);
  expect(await inspect()).toMatchObject({
    definition: { location: 'same' },
    delivery: { location: 'different', bytes: 'match' },
  });
  await writeFile(master, 'edited');
  expect((await inspect()).delivery.bytes).toBe('fingerprint-mismatch');
  await rm(master);
  expect((await inspect()).delivery.bytes).toBe('missing-or-unreadable-output');
  await writeFile(
    evidence,
    JSON.stringify({ ...data, definitionPath: 'different.sequence.ts' }),
  );
  expect((await inspect()).definition.source).toBe(
    'conflicting-definition-paths',
  );
  await writeFile(
    evidence,
    JSON.stringify({ path: output, metadata: { path: output }, frameCount: 4 }),
  );
  expect(await inspect()).toMatchObject({
    definition: {
      recorded: null,
      location: 'unknown',
      source: 'missing-or-invalid-digest',
    },
    delivery: { bytes: 'missing-or-invalid-fingerprint' },
  });
  await writeFile(evidence, '{}');
  await expect(inspect()).rejects.toMatchObject({
    code: 'UNSUPPORTED_RENDER_REPORT',
  });
});

it('checks the master after an atomic replacement during evaluation', async () => {
  const { file, report, output } = await fixture();
  const replacement = output + '.new';
  await writeFile(replacement, 'edited');
  evaluation.mockImplementationOnce(() => rename(replacement, output));
  expect(
    (await inspectDeliveryRelocation(file, report, output)).delivery.bytes,
  ).toBe('fingerprint-mismatch');
});

it('does not infer historical locations from a moved relative report', async () => {
  const { root, original, data, report } = await fixture();
  data.definitionPath = data.build.definition.path = 'delivery.sequence.ts';
  data.path = data.metadata.path = 'master.mp4';
  await writeFile(report, JSON.stringify(data));
  const moved = join(root, 'moved');
  await rename(original, moved);
  const master = join(moved, data.path);
  expect(
    await inspectDeliveryRelocation(
      join(moved, data.definitionPath),
      master + '.render.json',
      master,
    ),
  ).toMatchObject({
    definition: { location: 'unknown', composition: 'match' },
    delivery: { location: 'unknown', bytes: 'match' },
  });
});

it('still compares the parsed composition when a graphic is missing', async () => {
  const { file, report, output } = await fixture();
  await writeFile(
    file,
    "import duration from './duration.ts'; export default {assets:{badge:{kind:'graphic',renderer:'svg',path:'badge.svg'}}}",
  );
  expect(
    (await inspectDeliveryRelocation(file, report, output)).definition,
  ).toMatchObject({
    source: 'unavailable',
    composition: 'different',
    error: expect.any(String),
  });
});
