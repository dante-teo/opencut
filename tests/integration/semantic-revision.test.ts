import {
  parseCommandLine,
  resolveCommand,
} from '../../apps/cli/src/commands.js';
import { runReview } from '../../apps/cli/src/revision.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it, expect, onTestFinished, vi } from 'vitest';
import {
  readRevisionSnapshot,
  compareSemanticRevisions,
} from '../../packages/core/src/semantic-revision.js';
import { restoreRevision } from '../../packages/core/src/video-revision-output.js';
import {
  semanticReviewMarks,
  reviewMarksSchema,
} from '../../packages/core/src/video-review.js';
import {
  compareRevisionTimelines,
  type RevisionTimeline,
} from '../../packages/core/src/video-revision.js';

// Substitute only the built JS worker; fixtures contain literal JSON exports.
vi.mock('../../packages/core/src/video-script.js', async (original) => ({
  ...(await original<
    typeof import('../../packages/core/src/video-script.js')
  >()),
  readIsolatedDefinitionScript: async (path: string) => ({
    value: JSON.parse(
      (await readFile(path, 'utf8')).trim().slice('export default '.length, -1),
    ),
  }),
}));
async function fixture() {
  const dir = await mkdtemp(join(process.cwd(), '.revision-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  let n = 0;
  async function save({
    outro = 'old',
    line = 'Hi',
    shift = 0,
    volume = 1,
    rate = 60,
    cut: start = 0,
    endingLength: length = 0,
    shared = false,
    anonymous = false,
    allAnonymous = false,
    styled = false,
    swap = false,
    sample = false,
    reverse = false,
    reverseTracks = false,
    blend = false,
    anchor = 0,
    fixed = false,
  } = {}) {
    const cut = start || rate;
    const endingLength = length || rate;
    const path = join(dir, `${++n}.video.ts`);
    const definition = {
      canvas: { width: 2160, height: 3840, frameRate: rate },
      ...(blend && {
        transitions: [
          {
            id: 'blend',
            kind: 'cross-dissolve',
            from: 'opening',
            to: 'outro',
            frames: 20,
          },
        ],
      }),
      ...(anchor && {
        markers: [{ id: 'landing', name: 'Landing', frame: anchor }],
        timing: {
          authorRate: 60,
          deliveryRate: 60,
          entries: [
            {
              id: 'landing',
              name: 'Landing',
              marker: { fixed: anchor, clock: 'delivery' },
            },
            {
              id: 'outro',
              start: fixed
                ? { fixed: anchor, clock: 'delivery' }
                : { anchor: 'landing', boundary: 'marker', clock: 'delivery' },
              duration: { frames: 60, clock: 'delivery' },
            },
          ],
        },
      }),
      assets: {
        ...(sample && {
          overlay: {
            kind: 'graphic',
            renderer: 'three',
            durationFrames: 8,
            mediaFrames: { footage: { asset: 'ending' } },
            scene: {
              version: 1,
              camera: { position: [0, 0, 5], target: [0, 0, 0] },
              lights: [{ type: 'ambient', color: '#ffffff', intensity: 1 }],
              shader: {
                input: 'footage',
                fragment: 'vec4 effect(vec2 uv){return texture2D(uSource,uv);}',
                parameters: [0.75],
              },
            },
          },
        }),
        scene: { kind: 'video', path: 'scene.mp4' },
        ...(shift && { dialogue: { kind: 'video', path: 'new-line.mp4' } }),
        ending: { kind: 'video', path: `${outro}.mp4` },
        ...(swap && {
          replacement: { kind: 'video', path: 'replacement.mp4' },
        }),
      },
      tracks: [
        {
          type: 'video',
          id: 'picture',
          clips: [
            {
              ...(!allAnonymous && { id: 'opening' }),
              at: 0,
              sourceOut: cut,
              asset: shared ? 'ending' : 'scene',
              volume,
            },
            ...(shift
              ? [{ id: 'insert', at: cut, sourceOut: shift, asset: 'dialogue' }]
              : []),
            {
              ...(!anonymous && !allAnonymous && { id: 'outro' }),
              at: anchor || cut + shift,
              ...(blend && { sourceIn: 10 }),
              sourceOut: endingLength + (blend ? 10 : 0),
              asset: swap ? 'replacement' : 'ending',
              ...(styled && {
                visual: { scale: 1.2 },
                grade: {
                  exposure: 1,
                  temperature: 0,
                  tint: 0,
                  contrast: 1,
                  saturation: 1,
                  curve: [],
                },
              }),
            },
          ],
        },
        {
          type: 'text',
          id: 'words',
          clips: [
            {
              ...(!allAnonymous && { id: 'line' }),
              at: 0,
              duration: rate,
              text: { content: line },
            },
          ],
        },
      ],
    };
    if (sample)
      definition.tracks.push({
        id: 'graphic',
        type: 'video',
        clips: [{ id: 'sample', asset: 'overlay', at: 0, sourceOut: 8 }],
      });
    if (reverse) definition.tracks[0]!.clips.reverse();
    if (reverseTracks) definition.tracks.reverse();
    await writeFile(path, `export default ${JSON.stringify(definition)};`);
    return readRevisionSnapshot(path);
  }
  return { save, output: join(dir, 'restored.video.ts') };
}
it('isolates the final asset and restores only that placement against current target evidence', async () => {
  const { save, output } = await fixture();
  const before = await save();
  const after = await save({ outro: 'new' });
  const report = compareSemanticRevisions(before, after);
  expect(report.changes).toMatchObject([
    {
      id: 'outro',
      groups: ['media'],
      beforeAsset: 'ending',
      afterAsset: 'ending',
      after: { startFrame: 60, endFrame: 120 },
    },
  ]);
  expect(reviewMarksSchema.parse(semanticReviewMarks(report))).toMatchObject([
    { start: '1/1', end: '2/1', candidate: { start: '1/1', end: '2/1' } },
  ]);
  const patch = JSON.parse(JSON.stringify(report.patch));
  const current = await save({ outro: 'new', line: 'Edited' });
  const bytes = await readFile(current.path, 'utf8');
  await expect(
    restoreRevision(before, await save({ outro: 'stale' }), patch, output),
  ).rejects.toThrow(/Stale.*outro/);
  await expect(
    restoreRevision(before, current, [...patch, ...patch], output),
  ).rejects.toThrow(/ambiguous/);
  await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' });
  await restoreRevision(before, current, patch, output);
  expect(
    compareSemanticRevisions(before, await readRevisionSnapshot(output))
      .changes,
  ).toMatchObject([{ id: 'line', groups: ['text'] }]);
  await expect(
    restoreRevision(before, current, patch, output),
  ).rejects.toThrow();
  expect(await readFile(current.path, 'utf8')).toBe(bytes);
});
it('separates additions and removals from timing-only shifts and gain', async () => {
  const { save } = await fixture();
  const a = await save(),
    b = await save({ shift: 180 });
  expect(compareSemanticRevisions(a, b).changes).toMatchObject([
    {
      id: 'outro',
      kind: 'shift-only',
      possibleDownstreamOf: ['clip:insert'],
      timing: { movementFrames: 180 },
    },
    { id: 'insert', kind: 'added' },
  ]);
  expect(
    compareSemanticRevisions(b, a).changes.find((c) => c.id === 'insert')?.kind,
  ).toBe('removed');
  expect(
    compareSemanticRevisions(a, await save({ volume: 0.5 })).changes,
  ).toMatchObject([{ id: 'opening', groups: ['audio'] }]);
});
it('labels uncertain correspondence and keeps review marks separate from encoded evidence', async () => {
  const { save } = await fixture();
  const a = await save({ anonymous: true }),
    b = await save({ anonymous: true, styled: true, rate: 30, line: 'New' });
  const report = compareSemanticRevisions(a, b);
  expect(report.changes).toMatchObject([
    { groups: ['delivery'] },
    { match: 'uncertain', groups: ['layout', 'effects'], timing: null },
    { groups: ['text'] },
  ]);
  expect(report.patch).toEqual([]);
  expect(reviewMarksSchema.parse(semanticReviewMarks(report))[1]).toMatchObject(
    { start: '1/1', end: '2/1', candidate: { start: '1/1', end: '2/1' } },
  );
  const key = '0'.repeat(64);
  const timeline = (numerator: number): RevisionTimeline => ({
    frameRate: { numerator, denominator: 1 },
    frameCount: 120,
    width: 2160,
    height: 3840,
    pictureKey: key,
    pictureSettingsKey: key,
    audioSettingsKey: key,
    voiceSettingsKey: key,
    picture: [
      {
        id: 'outro',
        kind: 'picture',
        key,
        alignmentKey: key,
        startFrame: 60,
        endFrame: 120,
      },
    ],
    audio: [],
  });
  const original = timeline(60);
  expect(
    compareRevisionTimelines(original, { ...original, frameCount: 150 })
      .alignment,
  ).toBe('manual');
  expect(
    compareRevisionTimelines(original, {
      ...original,
      picture: [{ ...original.picture[0]!, startFrame: 61 }],
    }).alignment,
  ).toBe('manual');
  expect(compareRevisionTimelines(timeline(60), timeline(30)).alignment).toBe(
    'manual',
  );
});
it('reports changed asset IDs and rejects stale placement identity', async () => {
  const { save, output } = await fixture();
  const a = await save(),
    b = await save({ swap: true });
  const report = compareSemanticRevisions(a, b);
  expect(report.changes).toMatchObject([
    { beforeAsset: 'ending', afterAsset: 'replacement' },
  ]);
  await expect(
    restoreRevision(
      a,
      await save({ swap: true, anonymous: true }),
      report.patch,
      output,
    ),
  ).rejects.toThrow(/ambiguous/);
});

it('isolates the last 170 frames of a synthetic 61.83 second revision', async () => {
  const { save } = await fixture();
  const settings = { cut: 3540, endingLength: 170 };
  const a = await save(settings),
    b = await save({ ...settings, outro: 'replacement' });
  const report = compareSemanticRevisions(a, b);
  const range = { startFrame: 3540, endFrame: 3710 };
  expect(report.changes).toMatchObject([
    {
      id: 'outro',
      before: range,
      after: range,
      differences: {
        media: {
          before: { source: { path: 'old.mp4' } },
          after: { source: { path: 'replacement.mp4' } },
        },
      },
    },
  ]);
  expect(reviewMarksSchema.parse(semanticReviewMarks(report))).toMatchObject([
    { start: '59/1', end: '371/6', candidate: { start: '59/1', end: '371/6' } },
  ]);
  const long = compareSemanticRevisions(
    a,
    await save({ ...settings, volume: 0.2 }),
  );
  expect(reviewMarksSchema.parse(semanticReviewMarks(long))).toMatchObject([
    { start: '0/1', end: '30/1' },
    { start: '30/1', end: '59/1' },
  ]);
});
it('blocks asset replacement if another clip now consumes the target', async () => {
  const { save, output } = await fixture();
  const baseline = await save();
  const current = await save({ outro: 'new', line: 'Updated' });
  const patch = compareSemanticRevisions(baseline, current).patch.filter(
    (p) => p.id === 'outro',
  );
  const shared = await save({ outro: 'new', shared: true });
  await expect(
    restoreRevision(baseline, shared, patch, output),
  ).rejects.toThrow(/ambiguous/);
  await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' });
  await restoreRevision(baseline, current, patch, output);
  expect(
    compareSemanticRevisions(baseline, await readRevisionSnapshot(output))
      .changes,
  ).toMatchObject([{ id: 'line' }]);
});

it('routes semantic review JSON and restore through the CLI without invoking preview', async () => {
  const { save, output } = await fixture();
  const original = await save(),
    candidate = await save({ swap: true });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => {
    log.mockRestore();
  });
  async function run(...extra: string[]) {
    const { values, positionals } = parseCommandLine([
      'review',
      candidate.path,
      '--semantic',
      '--against',
      original.path,
      '--json',
      ...extra,
    ]);
    const { file, command } = resolveCommand(positionals, values);
    expect(command).toBe('review');
    await runReview(file, values);
    return JSON.parse(log.mock.calls.at(-1)![0]);
  }
  await expect(run('--restore', 'restore.json')).rejects.toThrow(/--output/);
  const report = await run();
  expect(reviewMarksSchema.parse(report.marks)).toHaveLength(1);
  const patch = output + '.json';
  await writeFile(patch, JSON.stringify(report.patch));
  expect(await run('--restore', patch, '--output', output)).toEqual({
    path: output,
  });
  expect(
    compareSemanticRevisions(original, await readRevisionSnapshot(output))
      .changes,
  ).toEqual([]);
});

it('includes indirect graphic consumers and blocks stale shared-asset restores', async () => {
  const { save, output } = await fixture();
  const a = await save({ sample: true }),
    b = await save({ sample: true, outro: 'new' });
  const report = compareSemanticRevisions(a, b);
  expect(report.changes).toMatchObject([
    { id: 'outro' },
    { id: 'sample', groups: ['media'], after: { startFrame: 0, endFrame: 8 } },
  ]);
  expect(report.patch).toEqual([]);
  const patch = compareSemanticRevisions(a, await save({ outro: 'new' })).patch;
  await expect(restoreRevision(a, b, patch, output)).rejects.toThrow(
    /ambiguous/,
  );
});
it('compares visual track stacking, not the ordering of clip declarations', async () => {
  const { save } = await fixture();
  expect(
    compareSemanticRevisions(
      await save({ allAnonymous: true }),
      await save({ allAnonymous: true, reverse: true }),
    ).changes,
  ).toEqual([]);
  expect(
    compareSemanticRevisions(await save(), await save({ reverse: true }))
      .changes,
  ).toEqual([]);
  expect(
    compareSemanticRevisions(
      await save({ allAnonymous: true }),
      await save({ allAnonymous: true, reverseTracks: true }),
    ).changes,
  ).toMatchObject([{ id: 'project', groups: ['layout'] }]);
});
it('resolves relative assets against each snapshot directory', async () => {
  const a = await fixture(),
    b = await fixture();
  expect(
    compareSemanticRevisions(await a.save(), await b.save()).changes,
  ).toMatchObject([
    { id: 'opening', groups: ['media'] },
    { id: 'outro', groups: ['media'] },
  ]);
});
it('reviews replacement footage throughout an unchanged dissolve', async () => {
  const { save } = await fixture();
  const report = compareSemanticRevisions(
    await save({ blend: true }),
    await save({ blend: true, outro: 'new' }),
  );
  expect(semanticReviewMarks(report)).toMatchObject([
    { start: '5/6', candidate: { start: '5/6' } },
  ]);
});
it('reports direct marker edits, named propagation and same-frame constraint edits', async () => {
  const { save } = await fixture();
  const a = await save({ anchor: 60 });
  expect(
    compareSemanticRevisions(a, await save({ anchor: 80 })).changes,
  ).toMatchObject([
    { id: 'landing', kind: 'edited' },
    { id: 'outro', kind: 'shift-only', downstreamOf: ['marker:landing'] },
  ]);
  expect(
    compareSemanticRevisions(a, await save({ anchor: 60, fixed: true }))
      .changes,
  ).toMatchObject([{ id: 'outro', kind: 'edited', groups: ['timing'] }]);
});
it('retains ranges without generating marks for unrenderable timelines', async () => {
  const { save } = await fixture();
  const report = compareSemanticRevisions(
    await save({ cut: 18000000 }),
    await save({ cut: 18000000, volume: 0.5 }),
  );
  expect(report.changes[0]?.after?.endFrame).toBe(18000000);
  expect(report.marksUnavailableReason).toMatch(/600 seconds/);
  expect(semanticReviewMarks(report)).toEqual([]);
});
