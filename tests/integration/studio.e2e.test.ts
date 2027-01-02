import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  readdirSync,
  realpathSync,
  existsSync,
  symlinkSync,
  mkdirSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import {
  compileVideo,
  housekeeping,
  housekeepingCacheBatch,
  importAsset,
  initializeProject,
  inspectProjectGraph,
  planVideoRender,
  sequence,
  type VideoDefinition,
  restoreArchive,
  withDeliveryProfile,
} from '@opencut/sdk';
import { fastSoftware, invokeCli } from './cli-entry.js';
function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'oc-studio-')));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, '频道');
  const path = (file: string) => join(root, file);
  const put = (file: string, data: unknown) =>
    writeFileSync(
      path(file),
      typeof data === 'string' ? data : JSON.stringify(data),
    );
  const audio = join(dir, 'speech.wav');
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=330:sample_rate=48000:duration=3',
    audio,
  ]);
  mkdirSync(root);
  mkdirSync(path('sequences'));
  const policy = (retired: string[], ...enabled: string[]) =>
    put('opencut.json', {
      name: 'Channel',
      retired,
      lifecycle: Object.fromEntries(
        enabled.map((stage) => [stage, { enabled: true, days: 0 }]),
      ),
    });
  policy([]);
  const voice = (file: string, id: string) =>
    put(
      file,
      'export default ' +
        JSON.stringify({
          canvas: {
            width: 320,
            height: 180,
            frameRate: 30,
            durationFrames: 30,
          },
          tracks: [
            {
              id: 'dialogue',
              type: 'audio',
              clips: [
                { id: 'line', asset: id, at: 0, sourceIn: 15, sourceOut: 45 },
              ],
            },
          ],
        }),
    );
  return { root, path, dir, put, audio, policy, voice };
}
const edit = 'sequences/眉尾.sequence.ts';
it('requires a project and resolves a shared shot and only the selected profile', async () => {
  const { dir } = fixture();
  const file = join(dir, 'orphan.shot.ts');
  writeFileSync(file, 'export default {}');
  await expect(compileVideo(file)).rejects.toThrow(/opencut.json/);
  const { root, target } = initializeProject(join(dir, 'Show'));
  const sequence = join(root, target);
  const graph = await inspectProjectGraph(root);
  expect(graph.nodes.find((n) => n.file === target)?.inputs).toContain(
    'shots/title.shot.ts',
  );
  const shot = join(root, 'shots/title.shot.ts');
  expect((await compileVideo(shot)).project.settings.width).toBe(1280);
  expect(
    (await withDeliveryProfile('youtube', () => compileVideo(sequence))).project
      .settings.durationFrames,
  ).toBe(120);
  expect(
    invokeCli(['validate', sequence, '--profile', 'youtube']).stdout,
  ).toContain('120 frames');
  expect(
    invokeCli(['validate', sequence, '--profile', '../youtube']).status,
  ).not.toBe(0);
});
it('holds active work, rejects stale actions, verifies PCM, protects the last copy and restores', async () => {
  const { root, path, put, audio, policy, voice } = fixture();
  const full = readFileSync(audio);
  const source = await importAsset(root, 'voice', 'audio', audio);
  voice(edit, 'voice');
  const original = readFileSync(path(edit));
  expect((await housekeeping(root)).actions).toEqual([]);
  policy([], 'trim');
  expect((await housekeeping(root)).actions).toEqual([]);
  policy([edit], 'trim');
  const plan = await housekeeping(root);
  expect(plan.actions?.[0]?.stage).toBe('trim');
  expect(readFileSync(path(source.path))).toEqual(full);
  put(edit, original.toString() + '\n');
  await expect(housekeeping(root, plan.actions![0]!.actionId)).rejects.toThrow(
    /Stale/,
  );
  const apply = async () =>
    housekeeping(root, (await housekeeping(root)).actions![0]!.actionId);
  expect((await apply()).savedBytes).toBeGreaterThan(0);
  expect(
    (await compileVideo(path(edit))).project.clips[0]?.sourceIn.numerator,
  ).toBe(0);
  expect(readFileSync(path(edit), 'utf8')).toBe(original.toString() + '\n');
  expect(readFileSync(audio)).toEqual(full);
  const item = JSON.parse(readFileSync(path('assets/voice.json'), 'utf8'));
  const cut = readFileSync(path(item.path));
  expect((await housekeeping(root)).actions).toEqual([]);
  policy([edit], 'archive', 'expire');
  await apply();
  expect(existsSync(path(item.path))).toBe(false);
  expect((await housekeeping(root)).actions).toEqual([]);
  const key = readdirSync(path('archives'))
    .find((s) => s.endsWith('.gz'))!
    .slice(0, -3);
  const file = path('archives/' + key + '.gz');
  const packed = readFileSync(file);
  writeFileSync(file, 'damaged');
  await expect(restoreArchive(root, key)).rejects.toThrow();
  expect(existsSync(path(item.path))).toBe(false);
  writeFileSync(file, packed);
  await restoreArchive(root, key);
  expect(readFileSync(path(item.path))).toEqual(cut);
  expect((await housekeeping(root)).actions![0]?.stage).toBe('expire');
  await apply();
  expect(readdirSync(path('archives'))).toHaveLength(0);
}, 30000);
it('deduplicates identical managed copies without rewriting targets and rejects symlink escapes', async () => {
  const { root, path, audio, policy, voice } = fixture();
  const a = await importAsset(root, 'first', 'audio', audio);
  const b = await importAsset(root, 'other', 'audio', audio);
  const second = 'sequences/other.sequence.ts';
  voice(edit, 'first');
  voice(second, 'other');
  policy([second], 'deduplicate');
  const action = (await housekeeping(root)).actions![0]!;
  expect(action.estimatedBytes).toBe(readFileSync(audio).length);
  await housekeeping(root, action.actionId);
  expect(existsSync(path(b.path))).toBe(false);
  expect((await inspectProjectGraph(root)).assets.map((i) => i.path)).toEqual([
    a.path,
    a.path,
  ]);
  await compileVideo(path(second));
  symlinkSync(audio, path('alias.wav'));
  await expect(housekeeping(root)).rejects.toThrow(/symlink/);
});

it('checks every retained video frame and PCM sample on a synthetic camera clip', async () => {
  const { root, dir, put, policy } = fixture();
  const source = join(dir, 'source.nut');
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=duration=4:size=160x90:rate=30',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=300:sample_rate=48000:duration=4',
    '-c:v',
    'rawvideo',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'pcm_s16le',
    source,
  ]);
  await importAsset(root, 'take', 'video', source);
  const sampled = {
    kind: 'graphic',
    renderer: 'scene',
    durationFrames: 20,
    mediaFrames: { source: { asset: 'take' } },
    scene: {
      version: 1,
      units: 'px',
      children: [
        {
          type: 'media-frame',
          id: 'sample',
          resource: 'source',
          width: 160,
          height: 90,
        },
      ],
    },
  };
  const canvas = { width: 160, height: 90, frameRate: 30, durationFrames: 20 };
  const direct = {
    id: 'camera',
    type: 'video',
    clips: [{ id: 'shot', asset: 'take', at: 0, sourceIn: 20, sourceOut: 40 }],
  };
  const overlay = {
    id: 'overlay',
    type: 'video',
    clips: [{ id: 'frame', asset: 'sampled', at: 0, sourceOut: 20 }],
  };
  policy([edit], 'trim');
  for (const tracks of [[direct, overlay], [overlay]]) {
    put(
      edit,
      'export default ' +
        JSON.stringify({ canvas, assets: { sampled }, tracks }),
    );
    const plan = await housekeeping(root);
    expect(plan.blockers).toEqual([]);
    expect(plan.actions).toEqual([]);
    expect(plan.skipped).toContain(
      'take: graphic runtime is not preserved by source cleanup',
    );
    expect((await inspectProjectGraph(root)).assets[0]?.consumers).toEqual([
      edit,
    ]);
  }
  put(edit, 'export default ' + JSON.stringify({ canvas, tracks: [direct] }));
  const action = (await housekeeping(root)).actions[0]!;
  expect(
    (await housekeeping(root, action.actionId)).savedBytes,
  ).toBeGreaterThan(0);
  const video = await compileVideo(join(root, edit));
  expect(video.project.settings.durationFrames).toBe(20);
  expect(video.project.clips[0]?.sourceIn.numerator).toBe(0);
  const patch = join(dir, 'edit.json');
  writeFileSync(
    patch,
    JSON.stringify({
      operations: [
        { operation: 'replace-source', id: 'shot', asset: 'take', sourceIn: 0 },
      ],
    }),
  );
  const output = join(root, 'sequences/revised.sequence.ts');
  const args = ['timeline', 'patch', join(root, edit), '--edit', patch];
  for (const mode of [['--dry-run'], ['--output', output]]) {
    const result = invokeCli([...args, ...mode]);
    expect(result.status, result.stderr).toBe(0);
  }
  const revised = await compileVideo(output);
  expect(revised.project.clips[0]?.sourceIn).toEqual(
    video.project.clips[0]?.sourceIn,
  );
  expect(revised.project.clips[0]?.sourceOut).toEqual(
    video.project.clips[0]?.sourceOut,
  );
  expect(readFileSync(output, 'utf8')).not.toContain('sources/');
}, 30000);

it('only expires verified preview cache entries with the configured age', async () => {
  const { root, path, policy, put } = fixture();
  const { liveDisk } = await import('../../apps/cli/src/live-disk.js');
  const cache = path('.opencut/cache/live-v1');
  const key = 'b'.repeat(64);
  const file = join(cache, key + '.section');
  put('preview', 'synthetic');
  await liveDisk(cache, 512).store(key, path('preview'), {
    width: 320,
    height: 180,
  });
  put('.opencut/cache/live-v1/keep.txt', 'approved');
  put('.opencut/cache/live-v1/' + 'a'.repeat(64) + '.section', 'invalid');
  put('opencut.json', {
    name: 'Demo',
    lifecycle: { cache: { enabled: true, days: 5 } },
  });
  expect((await housekeeping(root)).actions).toEqual([]);
  policy([], 'cache');
  const plan = await housekeeping(root);
  expect(plan.actions).toHaveLength(1);
  expect(plan.estimatedBytes).toBe(readFileSync(file).length);
  await housekeeping(root, plan.actions[0]!.actionId);
  expect(existsSync(file)).toBe(false);
  expect(readdirSync(cache)).toHaveLength(2);
});

it('keeps a retired edit rebuildable when its picture and sound are archived separately', async () => {
  const { root, path, dir, put, policy, audio } = fixture();
  const still = join(dir, 'card.png');
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=red:s=320x180',
    '-frames:v',
    '1',
    still,
  ]);
  await importAsset(root, 'card', 'image', still);
  await importAsset(root, 'voice', 'audio', audio);
  put(
    edit,
    `export default {canvas:{width:320,height:180,frameRate:30,durationFrames:30},tracks:[{type:'image',clips:[{asset:'card',at:0,duration:30}]},{type:'audio',clips:[{asset:'voice',at:0,sourceOut:30}]}]}`,
  );
  policy([edit], 'archive', 'expire');
  const keys: string[] = [];
  for (let i = 0; i < 2; i++) {
    const plan = await housekeeping(root);
    const result = await housekeeping(
      root,
      plan.actions.find((action) => action.stage === 'archive')!.actionId,
    );
    keys.push(result.archiveId!);
  }
  expect((await housekeeping(root)).actions).toHaveLength(0);
  for (const key of keys) await restoreArchive(root, key);
  expect((await compileVideo(path(edit))).project.clips).toHaveLength(2);
}, 30000);

it('uses every consuming shot and sequence for retention, trimming and restore', async () => {
  const { root, voice, path, put, policy, audio } = fixture();
  const shot = 'dialogue.shot.ts';
  await importAsset(root, 'voice', 'audio', audio);
  voice(shot, 'voice');
  const sequence =
    "import {sequence} from '@opencut/sdk'; import shot from '../dialogue.shot.ts'; export default sequence(shot)";
  put(edit, sequence);
  policy([shot], 'trim', 'archive');
  expect((await housekeeping(root)).actions).toEqual([]);
  policy([shot, edit], 'trim', 'archive');
  voice(edit, 'voice');
  put(
    edit,
    readFileSync(path(edit), 'utf8').replace('"sourceIn":15', '"sourceIn":18'),
  );
  expect((await housekeeping(root)).actions.map((a) => a.stage)).toEqual([
    'archive',
  ]);
  put(edit, sequence);
  const trim = (await housekeeping(root)).actions.find(
    (a) => a.stage === 'trim',
  )!;
  expect(trim.consumers).toEqual([shot, edit]);
  await housekeeping(root, trim.actionId);
  const archive = (await housekeeping(root)).actions.find(
    (a) => a.stage === 'archive',
  )!;
  const { archiveId } = await housekeeping(root, archive.actionId);
  put(edit, sequence + '\n');
  await expect(restoreArchive(root, archiveId!)).rejects.toThrow(
    /dependency changed/,
  );
  put(edit, sequence);
  await restoreArchive(root, archiveId!);
  for (const target of [shot, edit])
    expect(
      (await compileVideo(path(target))).project.clips[0]?.sourceIn.numerator,
    ).toBe(0);
}, 30000);

it('rejects catalog IDs shadowed by inline assets in either shot order', () => {
  const shot: VideoDefinition = {
    canvas: { width: 320, height: 180, frameRate: 30, durationFrames: 30 },
    tracks: [
      {
        type: 'image',
        id: 'pictures',
        clips: [{ id: 'mark', asset: 'logo', at: 0, duration: 30 }],
      },
    ],
  };
  const local: VideoDefinition = {
    ...shot,
    assets: { logo: { kind: 'image', path: 'custom.png' } },
  };
  expect(() => sequence(shot, local)).toThrow(
    /Conflicting shot resource: logo/,
  );
  expect(() => sequence(local, shot)).toThrow(
    /Conflicting shot resource: logo/,
  );
  expect(sequence(shot, shot).canvas.durationFrames).toBe(60);
  expect(sequence(local, local).assets).toEqual(local.assets);
});

it('plans storage in the project cache unless overridden', async () => {
  const { dir } = fixture();
  const { root, target } = initializeProject(join(dir, 'Plan'));
  for (const cacheDirectory of [undefined, join(dir, 'custom')]) {
    const plan = await planVideoRender(
      join(root, target),
      join(dir, 'render.mp4'),
      {
        skipEncoderProbe: true,
        processing: { cacheDirectory },
      },
    );
    const cache = cacheDirectory ?? join(root, '.opencut/cache');
    expect(plan.storage.filesystems.map((f) => f.path)).toContain(cache);
    expect(JSON.stringify(plan.storage.stages)).toContain(
      join(cache, '.builds-v1'),
    );
  }
});

it('verifies a profiled export against the same target and profile', () => {
  const { dir } = fixture();
  const { root, target } = initializeProject(join(dir, 'Verify'));
  const file = join(root, target);
  const output = join(dir, 'delivery.mp4');
  writeFileSync(
    join(root, 'profiles/small.json'),
    JSON.stringify({ longEdge: 320, frameRate: 60 }),
  );
  const profile = ['--profile', 'small'];
  const render = invokeCli([
    'render',
    file,
    ...profile,
    '-o',
    output,
    ...fastSoftware,
    '--json',
  ]);
  expect(render.status, render.stderr).toBe(0);
  const check = invokeCli([
    'verify',
    'export',
    output,
    '--against',
    output,
    '--output',
    join(dir, 'check'),
    '--frames',
    '1,2',
    '--definition',
    file,
    ...profile,
    '--json',
  ]);
  expect(check.status, check.stderr || check.stdout.slice(0, 500)).toBe(0);
  expect(JSON.parse(check.stdout).definitionEvidence.status).toBe('verified');
  const audit = invokeCli([
    'review',
    'audit',
    output,
    '--definition',
    file,
    ...profile,
    '--json',
  ]);
  expect(JSON.parse(audit.stdout).evidence.definition, audit.stderr).toBe(
    'verified',
  );
}, 30000);

it('reports shared assets once and separates budget pressure from eligible savings', async () => {
  const { root, put, path, voice, audio } = fixture();
  const source = await importAsset(root, 'voice', 'audio', audio);
  voice(edit, 'voice');
  voice('sequences/other.sequence.ts', 'voice');
  put('opencut.json', { name: 'Channel', cacheBudgetBytes: 4 });
  mkdirSync(path('deliveries'));
  put('deliveries/test.mp4', 'fixture');
  put('.opencut/cache/unverified', 'abcdefgh');
  const run = invokeCli(['project', 'storage', root, '--json']);
  expect(run.status, run.stderr).toBe(0);
  const result = JSON.parse(run.stdout);
  expect(result.bytes.sources).toBe(readFileSync(path(source.path)).length);
  expect(result.sharedAssets).toEqual([
    { id: 'voice', consumers: ['sequences/other.sequence.ts', edit] },
  ]);
  expect(result.bytes.deliveries).toBe(7);
  expect(result.overBudgetBytes).toBe(result.bytes.cache - 4);
  expect(result.estimatedCacheSavingsBytes).toBe(0);
  expect(readFileSync(path('.opencut/cache/unverified'), 'utf8')).toBe(
    'abcdefgh',
  );
});

it('tracks graphic inputs and runtime while protecting rebuild sources', async () => {
  const { root, path, put, audio, policy } = fixture();
  await importAsset(root, 'voice', 'audio', audio);
  put('sequences/colour.ts', "export const colour = 'red';\n");
  put(
    'sequences/card.tsx',
    "import { colour } from './colour.ts'; export default function Card() { return <div>{colour}</div>; }\n",
  );
  const writeCard = (graphic: object) =>
    put(
      edit,
      'export default ' +
        JSON.stringify({
          canvas: {
            width: 320,
            height: 180,
            frameRate: 30,
            durationFrames: 30,
          },
          assets: {
            card: { kind: 'graphic', durationFrames: 30, ...graphic },
          },
          tracks: [
            {
              type: 'video',
              clips: [{ id: 'card-clip', asset: 'card', at: 0, sourceOut: 30 }],
            },
            {
              type: 'audio',
              clips: [
                { id: 'voice-clip', asset: 'voice', at: 0, sourceOut: 30 },
              ],
            },
          ],
        }),
    );
  policy([edit], 'archive');
  for (const extra of [{}, { resources: {} }]) {
    writeCard({ renderer: 'template', template: 'LowerThird', ...extra });
    const plan = await housekeeping(root);
    expect(plan.blockers).toEqual([]);
    expect(plan.actions).toEqual([]);
    expect(plan.skipped).toContain(
      'voice: graphic runtime is not preserved by source cleanup',
    );
  }
  writeCard({ renderer: 'react', path: './card.tsx' });
  const graph = await inspectProjectGraph(root);
  expect(graph.blockers).toEqual([]);
  expect(graph.nodes[0]?.inputs).toEqual(
    expect.arrayContaining(['sequences/card.tsx', 'sequences/colour.ts']),
  );
  expect((await housekeeping(root)).actions).toEqual([]);
  expect((await housekeeping(root)).skipped).toContain(
    'voice: graphic runtime is not preserved by source cleanup',
  );
  put('sequences/colour.ts', "export const colour = 'blue';\n");
  expect((await inspectProjectGraph(root)).revision).not.toBe(graph.revision);
  rmSync(path('sequences/colour.ts'));
  expect(
    (await inspectProjectGraph(root)).blockers.some((b) =>
      b.includes('cannot trace graphic'),
    ),
  ).toBe(true);
}, 30000);

it('blocks missing, outside, and untraceable graphics instead of offering cleanup', async () => {
  const { root, dir, put, policy } = fixture();
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>';
  writeFileSync(join(dir, 'outside.svg'), svg);
  put('sequences/inside.svg', svg);
  policy([], 'cache');
  const target = (asset: object) =>
    put(
      edit,
      'export default ' +
        JSON.stringify({
          canvas: {
            width: 320,
            height: 180,
            frameRate: 30,
            durationFrames: 30,
          },
          assets: { card: asset },
          tracks: [
            {
              type: 'video',
              clips: [{ id: 'card-clip', asset: 'card', at: 0, sourceOut: 30 }],
            },
          ],
        }),
    );
  target({ kind: 'graphic', renderer: 'svg', path: './inside.svg' });
  let graph = await inspectProjectGraph(root);
  expect(graph.blockers).toEqual([]);
  expect(graph.nodes[0]?.inputs).toContain('sequences/inside.svg');
  target({ kind: 'graphic', renderer: 'svg', path: '../../outside.svg' });
  graph = await inspectProjectGraph(root);
  expect(graph.blockers.some((b) => b.includes('unresolved input'))).toBe(true);
  expect((await housekeeping(root)).actions).toEqual([]);
  target({ kind: 'graphic', renderer: 'svg', path: './missing.svg' });
  expect(
    (await inspectProjectGraph(root)).blockers.some((b) =>
      b.includes('cannot trace graphic'),
    ),
  ).toBe(true);
  target({
    kind: 'graphic',
    renderer: 'external',
    path: './render.py',
    durationFrames: 30,
  });
  expect(
    (await inspectProjectGraph(root)).blockers.some((b) =>
      b.includes('untraceable graphic renderer'),
    ),
  ).toBe(true);
}, 30000);

it('applies only reviewed verified cache entries in one batch', async () => {
  const { root, path, policy, put } = fixture();
  const { liveDisk } = await import('../../apps/cli/src/live-disk.js');
  const cache = path('.opencut/cache/live-v1');
  put('preview', 'synthetic');
  for (const key of ['b'.repeat(64), 'c'.repeat(64)]) {
    await liveDisk(cache, 512).store(key, path('preview'), {
      width: 320,
      height: 180,
    });
    utimesSync(join(cache, key + '.section'), 1, 1);
  }
  policy([], 'cache');
  const plan = await housekeeping(root);
  expect(plan.actions).toHaveLength(2);
  const ids = plan.actions.map((action) => action.actionId);
  await expect(
    housekeepingCacheBatch(root, [ids[0]!, 'stale']),
  ).rejects.toThrow(/Stale/);
  expect((await housekeeping(root)).actions).toHaveLength(2);
  const result = await housekeepingCacheBatch(root, ids);
  expect(result.failed).toBeNull();
  expect(result.applied).toHaveLength(2);
  expect((await housekeeping(root)).actions).toEqual([]);
}, 30000);
