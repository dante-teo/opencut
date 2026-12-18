import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { inspectVideoDependencies } from '../../packages/core/src/video-dependencies.js';
import { runVideoCommand } from '../../apps/cli/src/video.js';

vi.mock('../../packages/core/src/video-script.js', () => ({
  readIsolatedDefinitionScript: async (path: string) => ({
    value: JSON.parse(
      (await readFile(path, 'utf8')).slice('export default '.length),
    ),
  }),
}));
vi.mock('@opencut/graphics/renderer', () => ({
  compileReactGraphic: async (
    entry: string,
    _resources: unknown,
    read: (file: string) => Promise<Buffer>,
  ) => {
    await read(entry);
    await read(join(entry, '..', 'helper.ts'));
    return {
      adapter: 'provider',
      key: 'provider-test',
      js: '',
      css: '',
      resources: {},
    };
  },
}));
vi.mock('../../apps/cli/src/doctor.js', () => ({
  inspectReactGraphics: async () => ({ installed: false }),
}));

it('reports executable providers and follows their local imports during inspection', async () => {
  const root = await mkdtemp(join(process.cwd(), '.provider-inspection-'));
  const path = join(root, 'edit.video.ts');
  const helper = join(root, 'helper.ts');
  const entry = join(root, 'stripe.ts');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await writeFile(
      path,
      `export default ${JSON.stringify({ version: 3, canvas: { width: 320, height: 180, frameRate: 30 }, assets: { stripe: { kind: 'graphic', renderer: 'provider', path: 'stripe.ts', durationFrames: 30 } }, tracks: [{ type: 'video', clips: [{ asset: 'stripe', at: 0, sourceOut: 30 }] }] })}`,
    );
    await writeFile(
      entry,
      `import color from './helper'; export default () => color;`,
    );
    await writeFile(helper, 'export default 42;');
    const report = await inspectVideoDependencies(path, {
      recipeCache: join(root, 'cache'),
    });
    expect(report.summary.requiredInputs.status).toBe('available');
    expect(
      report.files.find((f) => f.relativePath === 'helper.ts')?.roles,
    ).toContain('graphic-dependency');
    await runVideoCommand('validate', path, {
      json: true,
      'recipe-cache': join(root, 'cache'),
    });
    expect(
      JSON.parse(String(log.mock.calls.at(-1)?.[0])).executableGraphics,
    ).toEqual([{ id: 'stripe', path: 'stripe.ts' }]);
    await rm(helper);
    const missing = await inspectVideoDependencies(path, {
      recipeCache: join(root, 'cache'),
    });
    expect(missing.summary.requiredInputs.status).not.toBe('available');
  } finally {
    log.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
