import { expect, it, vi, onTestFinished } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseVideoDefinition } from './video-definition.js';
import { compileRevisionDefinition } from './video-revision-output.js';
import {
  patchVideoTimeline,
  timelineFindings,
} from './video-timeline-patch.js';
import { resolveTiming } from './named-timing.js';

vi.mock('@opencut/media', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@opencut/media')>()),
  probeMedia: async (path: string) => ({
    path,
    formatName: 'mov',
    durationSeconds: 20,
    hasAudio: true,
    video: {
      width: 216,
      height: 384,
      frameRate: 60,
      codec: 'h264',
      durationSeconds: 20,
    },
    audio: {
      codec: 'aac',
      durationSeconds: 20,
      sampleRate: 48000,
      channels: 2,
    },
  }),
}));
const insert = {
  operation: 'insert-dialogue',
  id: 'line',
  at: 60,
  duration: 180,
  picture: { track: 'picture', asset: 'plate', sourceIn: 0 },
  audio: { id: 'voice', track: 'dialogue', asset: 'plate', sourceIn: 0 },
  caption: { id: 'words', text: 'Hello' },
} as const;
const edit = { operations: [insert] };
const length = { frames: 60, clock: 'delivery' } as const;
const after = (anchor: string) =>
  ({ anchor, boundary: 'end', clock: 'delivery' }) as const;
async function fixture(fixed = false, transition = false) {
  const dir = await mkdtemp(join(process.cwd(), '.patch-'));
  await writeFile(
    join(dir, 'opencut.json'),
    JSON.stringify({ name: 'Revision' }),
  );
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'input.sequence.ts');
  const output = join(dir, 'next.sequence.ts');
  const { graph, markers } = resolveTiming({
    authorRate: 30,
    deliveryRate: 60,
    entries: [
      {
        id: 'opening',
        start: { fixed: 0, clock: 'delivery' },
        duration: length,
      },
      { id: 'scene', start: after('opening'), duration: length },
      {
        id: 'outro',
        start: fixed ? { fixed: 120, clock: 'delivery' } : after('scene'),
        duration: length,
      },
      { id: 'landing', name: 'Landing', marker: after('scene') },
      {
        id: 'hit',
        start: {
          anchor: 'landing',
          boundary: 'marker',
          clock: 'delivery',
          offset: -2,
        },
        duration: { ...length, frames: 10 },
      },
    ],
  });
  const clip = (id: string, at: number, sourceOut = 60) => ({
    id,
    at,
    sourceOut,
    asset: 'plate',
  });
  const definition = parseVideoDefinition({
    canvas: { width: 216, height: 384, frameRate: 60 },
    timing: graph,
    markers,
    assets: { plate: { kind: 'video', path: 'plate.mp4' } },
    tracks: [
      {
        id: 'picture',
        type: 'video',
        clips: [
          clip('opening', 0),
          clip('scene', 60),
          { ...clip('outro', 120, 70), sourceIn: 10 },
        ],
      },
      { id: 'dialogue', type: 'audio', clips: [] },
      { id: 'effects', type: 'audio', clips: [clip('hit', 118, 10)] },
      { id: 'bed', type: 'audio', clips: [clip('music', 0, 150)] },
    ],
    ...(transition && {
      transitions: [
        {
          id: 'fade',
          kind: 'cross-dissolve',
          from: 'scene',
          to: 'outro',
          frames: 4,
        },
      ],
    }),
    subtitles: {
      style: {},
      cues: [
        {
          id: 'sub',
          text: 'Scene',
          start: { numerator: 1, denominator: 1 },
          end: { numerator: 2, denominator: 1 },
        },
      ],
    },
  });
  await writeFile(join(dir, 'plate.mp4'), 'synthetic');
  const bytes = `export default ${JSON.stringify(definition)};`;
  await writeFile(path, bytes);
  const video = await compileRevisionDefinition(path, definition, {});
  return { video, output, bytes };
}
it('predicts and publishes the same 90 author-frame insertion', async () => {
  const f = await fixture();
  const { video, output } = f;
  const report = await patchVideoTimeline(video, edit);
  expect(report.ok).toBe(true);
  expect(report.duration).toEqual({
    before: 180,
    after: 360,
    deltaFrames: 180,
  });
  expect(report.affectedTracks).toEqual([
    'caption',
    'dialogue',
    'effects',
    'marker',
    'picture',
  ]);
  for (const [id, start, end] of [
    ['scene', 60, 120],
    ['hit', 118, 128],
    ['outro', 120, 180],
    ['sub', 60, 120],
    ['landing', 120, 120],
  ] as const) {
    expect(report.affected.find((c) => c.id === id)).toMatchObject({
      before: { startFrame: start, endFrame: end },
      after: { startFrame: start + 180, endFrame: end + 180 },
      movementFrames: 180,
      changeType: 'propagated',
      causes: [{ index: 0, id: 'line' }],
    });
  }
  expect(report.affected.find((c) => c.id === 'line')).toMatchObject({
    changeType: 'direct',
    causes: [{ reason: 'edit' }],
  });
  expect(report.affected.find((c) => c.id === 'hit')).toMatchObject({
    anchors: ['landing'],
    causes: [{ reason: 'anchor' }],
  });
  expect(report.affected.find((c) => c.id === 'sub')).toMatchObject({
    causes: [{ reason: 'ripple' }],
  });
  expect(report.neighbors.some((i) => i.id === 'music')).toBe(true);
  expect(report.findings).toContainEqual(
    expect.objectContaining({
      kind: 'overlap',
      lane: 'audio',
      ids: ['music', 'voice'],
    }),
  );
  expect(JSON.stringify(await patchVideoTimeline(video, edit))).toBe(
    JSON.stringify(report),
  );
  expect(await readFile(video.path, 'utf8')).toBe(f.bytes);
  expect(await patchVideoTimeline(video, edit, { output })).toEqual({
    ...report,
    path: output,
  });
  const saved = parseVideoDefinition(
    JSON.parse(
      (await readFile(output, 'utf8')).slice('export default '.length, -2),
    ),
  );
  const compiled = await compileRevisionDefinition(output, saved, {});
  for (const p of compiled.project.timing!.positions.filter(
    (p) => p.id !== 'opening',
  ))
    expect(report.affected.find((c) => c.id === p.id)?.after).toMatchObject({
      startFrame: p.startFrame,
      endFrame: p.endFrame,
    });
});
it('reports a locked outro collision before validation and never publishes it', async () => {
  const f = await fixture(true);
  const proposal = { operations: [{ ...insert, duration: 30 }] };
  const dry = await patchVideoTimeline(f.video, proposal);
  expect(dry.ok).toBe(false);
  expect(dry.findings).toContainEqual({
    kind: 'fixed-conflict',
    lane: 'track:picture',
    ids: ['outro', 'scene'],
    startFrame: 120,
    endFrame: 150,
  });
  expect(dry.operations[0]?.moved).not.toContain('outro');
  expect(
    await patchVideoTimeline(f.video, proposal, { output: f.output }),
  ).toEqual(dry);
  await expect(readFile(f.output)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('propagates multiple trims through transitions and reports truncation', async () => {
  const f = await fixture(false, true);
  const report = await patchVideoTimeline(f.video, {
    operations: [
      { operation: 'trim', placement: 'ripple', id: 'opening', sourceOut: 50 },
      { operation: 'trim', placement: 'ripple', id: 'scene', sourceOut: 55 },
    ],
  });
  expect(report.findings).toContainEqual({
    kind: 'truncation',
    lane: 'track:picture',
    ids: ['opening'],
    startFrame: 50,
    endFrame: 60,
  });
  expect(report.affected.find((c) => c.id === 'fade')).toMatchObject({
    movementFrames: -15,
    causes: [{ index: 0 }, { index: 1 }],
  });
});
it('ignores translated holes and overlaps but identifies new gaps', () => {
  const audio = (id: string, startFrame: number, endFrame: number) => ({
    id,
    startFrame,
    endFrame,
    kind: 'audio' as const,
  });
  const before = [audio('a', 0, 10), audio('b', 8, 12), audio('c', 16, 20)];
  expect(
    timelineFindings(
      before,
      [...before, audio('insert', 13, 15)],
      20,
      20,
      new Set(),
    ),
  ).toEqual([]);
  expect(
    timelineFindings(
      before,
      [audio('a', 0, 12), audio('b', 10, 14), audio('c', 18, 22)],
      20,
      22,
      new Set(),
    ),
  ).toEqual([]);
  expect(
    timelineFindings(
      before,
      [audio('a', 0, 5), ...before.slice(1)],
      20,
      20,
      new Set(),
    ),
  ).toEqual([
    { kind: 'gap', lane: 'audio', ids: ['a', 'b'], startFrame: 5, endFrame: 8 },
  ]);
});

it('retains source, audio and transition safety checks', async () => {
  const { video } = await fixture(false, true);
  const replacement = {
    operation: 'replace-source',
    id: 'scene',
    asset: 'plate',
    sourceIn: 5,
  } as const;
  await expect(
    patchVideoTimeline(video, { operations: [replacement] }),
  ).rejects.toThrow(/embedded audio/);
  const report = await patchVideoTimeline(video, {
    operations: [{ ...replacement, audio: 'mute' }],
  });
  expect(report.operations[0]?.replacement).toMatchObject({
    transitionIds: ['fade'],
    embeddedAudio: 'mute',
  });
  expect(report.affected).toContainEqual(
    expect.objectContaining({ kind: 'audio', id: 'scene', after: null }),
  );
  await expect(
    patchVideoTimeline(video, {
      operations: [
        {
          operation: 'trim',
          placement: 'ripple',
          id: 'opening',
          sourceOut: 1300,
        },
      ],
    }),
  ).rejects.toThrow(/Insufficient source footage/);
});
it('reports a blocked insertion through an in-progress clip', async () => {
  const { video } = await fixture();
  const report = await patchVideoTimeline(video, {
    operations: [{ ...insert, at: 30, duration: 10 }],
  });
  expect(report.ok).toBe(false);
  expect(report.findings).toContainEqual({
    kind: 'overlap',
    lane: 'track:picture',
    ids: ['line', 'opening'],
    startFrame: 30,
    endFrame: 40,
  });
  expect(report.neighbors).toContainEqual(
    expect.objectContaining({ id: 'opening', startFrame: 0, endFrame: 60 }),
  );
});

it('keeps absolute placement semantics and distinguishes a new gap from a ripple', async () => {
  const { video } = await fixture();
  const definition = structuredClone(video.definition);
  delete definition.timing;
  const absolute = await compileRevisionDefinition(video.path, definition, {});
  const trim = { operation: 'trim', id: 'opening', sourceOut: 45 } as const;
  const kept = await patchVideoTimeline(absolute, {
    operations: [{ ...trim, placement: 'keep' }],
  });
  expect(kept.findings).toContainEqual({
    kind: 'gap',
    lane: 'track:picture',
    ids: ['opening', 'scene'],
    startFrame: 45,
    endFrame: 60,
  });
  const ripple = await patchVideoTimeline(absolute, {
    operations: [{ ...trim, placement: 'ripple' }],
  });
  expect(
    ripple.findings.some((f) => f.kind === 'gap' && f.lane === 'track:picture'),
  ).toBe(false);
  expect(ripple.affected.find((c) => c.id === 'scene')).toMatchObject({
    movementFrames: -15,
    causes: [{ reason: 'ripple' }],
  });
});

it('keeps a constrained end in place and exposes incompatible trims', async () => {
  const { video } = await fixture();
  const definition = structuredClone(video.definition);
  const opening = definition.timing!.entries.find((e) => e.id === 'opening')!;
  if ('marker' in opening) throw new Error('expected a timed clip');
  opening.end = { clock: 'delivery', fixed: 60 };
  const constrained = await compileRevisionDefinition(
    video.path,
    definition,
    {},
  );
  const result = await patchVideoTimeline(constrained, {
    operations: [
      { operation: 'trim', id: 'opening', placement: 'keep', sourceOut: 50 },
    ],
  });
  expect(result).toMatchObject({
    ok: false,
    error: { issues: [{ code: 'invalid_timing' }] },
  });
  expect(result.findings).toContainEqual({
    kind: 'gap',
    lane: 'track:picture',
    ids: ['opening', 'scene'],
    startFrame: 50,
    endFrame: 60,
  });
});

const shortInsert = { ...insert, duration: 30 };
it('carries the insertion once through a pre-cut lead and its dependent', async () => {
  const { video } = await fixture();
  const d = structuredClone(video.definition);
  const graph = d.timing!;
  graph.entries.push({
    id: 'lead',
    start: {
      anchor: 'scene',
      boundary: 'start',
      clock: 'delivery',
      offset: -2,
    },
    duration: { ...length, frames: 2 },
  });
  const hit = graph.entries.find((e) => e.id === 'hit')!;
  if ('marker' in hit) throw Error('expected clip');
  hit.start = after('lead');
  const effects = d.tracks.find((t) => t.id === 'effects')!;
  if (effects.type !== 'audio') throw Error('expected audio');
  effects.clips[0]!.at = 60;
  effects.clips.push({
    ...effects.clips[0]!,
    id: 'lead',
    at: 58,
    sourceOut: 2,
  });
  const report = await patchVideoTimeline(
    await compileRevisionDefinition(video.path, d, {}),
    { operations: [shortInsert] },
  );
  expect(report.ok).toBe(true);
  for (const id of ['lead', 'hit'])
    expect(report.affected.find((c) => c.id === id)).toMatchObject({
      movementFrames: 30,
    });
});
it.each([30, 31])(
  'preserves fractional author links when inserting %i frames',
  async (duration) => {
    const { video, output } = await fixture();
    const d = structuredClone(video.definition);
    const graph = d.timing!;
    graph.authorRate = 24;
    const hit = graph.entries.find((e) => e.id === 'hit')!;
    if ('marker' in hit) throw Error('expected clip');
    hit.start = { ...after('opening'), clock: 'author', offset: 1 };
    d.tracks.find((t) => t.id === 'effects')!.clips[0]!.at = {
      numerator: 25,
      denominator: 24,
    };
    const report = await patchVideoTimeline(
      await compileRevisionDefinition(video.path, d, {}),
      { operations: [{ ...insert, duration }] },
      { output },
    );
    expect(report.affected.find((c) => c.id === 'hit')).toMatchObject({
      movementFrames: duration,
    });
    const saved = parseVideoDefinition(
      JSON.parse(
        (await readFile(output, 'utf8')).slice('export default '.length, -2),
      ),
    );
    expect(saved.timing!.entries.find((e) => e.id === 'hit')).toMatchObject({
      start: {
        clock: 'author',
        offset: duration === 30 ? 13 : 1,
        ...(duration === 31 && { deliveryOffset: 31 }),
      },
    });
  },
);
it.each(['scene', 'outro'])(
  'reports constraints through a fixed marker on %s',
  async (id) => {
    const { video, output } = await fixture();
    const d = structuredClone(video.definition);
    const graph = d.timing!;
    graph.entries.push({
      id: 'lock',
      name: 'Lock',
      marker: { fixed: 120, clock: 'delivery' },
    });
    d.markers = resolveTiming(graph).markers;
    const clip = graph.entries.find((e) => e.id === id)!;
    if ('marker' in clip) throw Error('expected clip');
    clip[id === 'scene' ? 'end' : 'start'] = {
      anchor: 'lock',
      boundary: 'marker',
      clock: 'delivery',
    };
    const report = await patchVideoTimeline(
      await compileRevisionDefinition(video.path, d, {}),
      {
        operations: [
          shortInsert,
          { operation: 'trim', id: 'line', placement: 'keep', sourceOut: 25 },
        ],
      },
      { output },
    );
    expect(report.ok).toBe(false);
    expect(report.affected.find((c) => c.id === 'line')).toMatchObject({
      after: { startFrame: 60, endFrame: 85 },
    });
    expect(report.affected.find((c) => c.id === 'scene')).toMatchObject({
      movementFrames: 30,
    });
    if (id === 'scene')
      expect(report).toMatchObject({
        error: {
          issues: [
            {
              code: 'invalid_timing',
              message: expect.stringMatching(/scene.*lock/),
            },
          ],
        },
      });
    else
      expect(report.findings).toContainEqual({
        kind: 'fixed-conflict',
        lane: 'track:picture',
        ids: ['outro', 'scene'],
        startFrame: 120,
        endFrame: 150,
      });
    await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' });
  },
);
it('retains the original dissolve and both participants when insertion breaks adjacency', async () => {
  const { video } = await fixture(false, true);
  const report = await patchVideoTimeline(video, {
    operations: [{ ...shortInsert, at: 120 }],
  });
  expect(report.ok).toBe(false);
  expect(report.affected.find((c) => c.id === 'fade')).toMatchObject({
    before: { startFrame: 118, endFrame: 122 },
    after: null,
    invalid: true,
    anchors: ['scene', 'outro'],
    causes: [{ id: 'line', reason: 'transition' }],
  });
});
it('subtracts old silence even when the audio lane appears or disappears', () => {
  const sound = [
    { kind: 'audio' as const, id: 'only', startFrame: 3, endFrame: 8 },
  ];
  expect(timelineFindings(sound, [], 10, 10, new Set())).toEqual([
    { kind: 'gap', lane: 'audio', ids: [], startFrame: 3, endFrame: 8 },
  ]);
  expect(timelineFindings([], sound, 10, 10, new Set())).toEqual([]);
});

it('reports a trim that would pull a dependent before zero', async () => {
  const { video } = await fixture();
  const d = structuredClone(video.definition);
  const hit = d.timing!.entries.find((e) => e.id === 'hit')!;
  if ('marker' in hit) throw Error('expected clip');
  hit.start = { ...after('opening'), offset: -60 };
  d.tracks.find((t) => t.id === 'effects')!.clips[0]!.at = 0;
  const result = await patchVideoTimeline(
    await compileRevisionDefinition(video.path, d, {}),
    {
      operations: [
        { operation: 'trim', id: 'opening', sourceOut: 50, placement: 'keep' },
      ],
    },
  );
  expect(result).toMatchObject({
    ok: false,
    error: {
      issues: [
        {
          code: 'invalid_timing',
          message: expect.stringContaining('hit.start'),
        },
      ],
    },
    operations: [{ id: 'opening', after: { endFrame: 50 } }],
  });
});
