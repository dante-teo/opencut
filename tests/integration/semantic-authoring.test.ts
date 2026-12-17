import { create4K60Delivery } from '../../packages/core/src/video-delivery.js';
import { resolveTiming } from '../../packages/core/src/named-timing.js';
import { validateProject } from '../../packages/core/src/project.js';
import { expect, it } from 'vitest';
import { coffee } from '../../examples/video/coffee.video.js';
import { compileDeclaredTimeline } from '../../packages/core/src/video-compiler.js';
import { parseVideoDefinition } from '../../packages/core/src/video-definition.js';
import { resolveTransition } from '../../packages/core/src/transitions.js';
import { frameTime } from '../../packages/core/src/time.js';
import { videoExample } from '../fixture-paths.js';
import { vertical } from '../../examples/video/vertical.video.js';
import { inspectTimeline } from '../../packages/core/src/inspection.js';

it('recompiles a revised take without moving the wrong word or changing the B-roll in point', async () => {
  for (const [revised, hit, end] of [
    [false, 18, 36],
    [true, 42, 66],
  ] as const) {
    const definition = parseVideoDefinition(coffee(revised, 'Pour'));
    const project = await compileDeclaredTimeline(
      { path: videoExample('coffee.video.ts'), definition },
      {},
    );
    const rate = project.settings.frameRate;
    const clips = new Map(project.clips.map((clip) => [clip.id, clip]));
    const start = frameTime(hit, rate);
    for (const id of ['badge', 'hit', 'pour'])
      expect(clips.get(id)?.timelineStart).toEqual(start);
    expect(clips.get('pour')?.sourceIn).toEqual(frameTime(12, rate));
    expect(clips.get('pour')?.sourceOut).toEqual(
      frameTime(12 + end - hit, rate),
    );
    expect(project.subtitles?.cues[0]).toMatchObject({
      text: 'pour',
      start,
      end: frameTime(end, rate),
    });
    expect(project.markers?.[0]?.frame).toBe(hit);
    expect(
      resolveTransition(project.transitions![0]!, clips, rate).startFrame,
    ).toBe(hit);
    expect(parseVideoDefinition(coffee(revised, 'Pour'))).toEqual(definition);
  }
});

it('inspects synthetic vertical revisions', async () => {
  for (const revision of [
    'base',
    'dialogue',
    'prop',
    'outro',
    'music',
  ] as const) {
    const path = videoExample('vertical.video.ts');
    const project = await compileDeclaredTimeline(
      { path, definition: parseVideoDefinition(vertical(revision)) },
      {},
    );
    const shift = revision === 'dialogue' ? 180 : 0;
    const report = inspectTimeline(project, path, 88 + shift);
    expect(report.timing?.positions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'scene',
          startFrame: 60 + shift,
          endFrame: 120 + shift,
        }),
        expect.objectContaining({ id: 'hit', startFrame: 88 + shift }),
        expect.objectContaining({ id: 'landing', startFrame: 90 + shift }),
      ]),
    );
    expect(report.timing?.entries).toContainEqual(
      expect.objectContaining({
        id: 'fixed',
        marker: { fixed: 10, clock: 'delivery' },
      }),
    );
    const repeated = await compileDeclaredTimeline(
      { path, definition: parseVideoDefinition(vertical(revision)) },
      {},
    );
    expect(inspectTimeline(repeated, path, 88 + shift)).toEqual(report);
    expect(report.activeClips.map((c) => c.id).sort()).toEqual([
      'hit',
      'prop',
      'scene',
    ]);
    expect(project.markers?.map((m) => m.frame)).toEqual([10, 90 + shift]);
    expect(project.clips.find((c) => c.id === 'outro')?.timelineStart).toEqual(
      frameTime(120 + shift, project.settings.frameRate),
    );
  }
});

it('rejects stale lowered placements before rendering', async () => {
  const definition = parseVideoDefinition(vertical());
  definition.tracks[0]!.clips[1]!.at = 61;
  await expect(
    compileDeclaredTimeline(
      { path: videoExample('vertical.video.ts'), definition },
      {},
    ),
  ).rejects.toThrow("Incompatible timing for 'scene'");
});
it('preserves approved marker and cut times at 60 fps and rejects stale snapshots', async () => {
  const {
    graph: timing,
    markers,
    clip,
  } = resolveTiming({
    authorRate: 60,
    deliveryRate: 30,
    entries: [
      {
        id: 'scene',
        start: { fixed: 10, clock: 'delivery' },
        duration: { frames: 20, clock: 'delivery' },
      },
      {
        id: 'snapped',
        name: 'Snapped',
        marker: { fixed: 57, clock: 'author' },
      },
      {
        id: 'hit',
        name: 'Hit',
        marker: {
          anchor: 'scene',
          boundary: 'end',
          offset: -1,
          clock: 'delivery',
        },
      },
    ],
  });
  const approved = parseVideoDefinition({
    name: 'Portrait',
    canvas: { width: 720, height: 1280, frameRate: 30 },
    timing,
    markers,
    tracks: [
      {
        type: 'text',
        clips: [{ ...clip('scene'), text: { content: 'Scene' } }],
      },
    ],
  });
  const path = videoExample('vertical.video.ts');
  const original = await compileDeclaredTimeline(
    { path, definition: approved },
    {},
  );
  const project = await compileDeclaredTimeline(
    { path, definition: parseVideoDefinition(create4K60Delivery(approved)) },
    {},
  );
  expect(project.markers?.map((m) => m.frame)).toEqual([58, 58]);
  expect(project.timing?.positions[1]).toMatchObject({
    startFrame: 20,
    endFrame: 60,
  });
  expect(validateProject(original).success).toBe(true);
  for (const edit of ['clip', 'rate', 'marker', 'position']) {
    const copy = structuredClone(original);
    if (edit === 'clip')
      copy.clips[0]!.timelineStart = frameTime(20, copy.settings.frameRate);
    if (edit === 'rate') copy.settings.frameRate.numerator = 60;
    if (edit === 'marker') copy.markers![0]!.frame = 28;
    if (edit === 'position') copy.timing!.positions[0]!.startFrame = 28;
    expect(validateProject(copy)).toMatchObject({
      success: false,
      error: {
        issues: expect.arrayContaining([
          expect.objectContaining({ path: '/timing' }),
        ]),
      },
    });
  }
});
it('validates the full logical React placement across prop spans', async () => {
  const { graph: timing, markers } = resolveTiming({
    authorRate: 30,
    deliveryRate: 30,
    entries: [
      {
        id: 'scene',
        start: { fixed: 0, clock: 'delivery' },
        duration: { frames: 10, clock: 'delivery' },
      },
      {
        id: 'hit',
        name: 'Hit',
        marker: { anchor: 'scene', boundary: 'end', clock: 'delivery' },
      },
    ],
  });
  const definition = parseVideoDefinition({
    name: 'Spans',
    canvas: { width: 720, height: 1280, frameRate: 30 },
    timing,
    markers,
    assets: {
      title: {
        kind: 'graphic',
        renderer: 'react',
        path: 'title.tsx',
        durationFrames: 10,
      },
    },
    tracks: [
      {
        type: 'video',
        clips: [
          {
            id: 'scene',
            asset: 'title',
            at: 0,
            sourceOut: 10,
            propSpans: [
              { startFrame: 0, endFrame: 5, props: { title: 'First' } },
            ],
          },
        ],
      },
    ],
  });
  const project = await compileDeclaredTimeline(
    { path: videoExample('vertical.video.ts'), definition },
    {},
  );
  expect(project.clips).toHaveLength(2);
  expect(project.markers?.[0]?.frame).toBe(10);
});
it('keeps a named provider placement and its anchored marker through delivery conversion', async () => {
  const {
    graph: timing,
    markers,
    clip,
  } = resolveTiming({
    authorRate: 30,
    deliveryRate: 30,
    entries: [
      {
        id: 'sweep',
        start: { fixed: 10, clock: 'delivery' },
        duration: { frames: 20, clock: 'delivery' },
      },
      {
        id: 'landing',
        name: 'Landing',
        marker: { anchor: 'sweep', boundary: 'end', clock: 'delivery' },
      },
    ],
  });
  const sweep = clip('sweep');
  const definition = parseVideoDefinition({
    canvas: { width: 720, height: 1280, frameRate: 30 },
    timing,
    markers,
    assets: {
      stripe: {
        kind: 'graphic',
        renderer: 'provider',
        path: 'stripe.ts',
        durationFrames: 20,
      },
    },
    tracks: [
      {
        type: 'video',
        clips: [
          {
            id: sweep.id,
            at: sweep.at,
            sourceOut: sweep.duration,
            asset: 'stripe',
          },
        ],
      },
    ],
  });
  expect(definition.version).toBe(3);
  const path = videoExample('vertical.video.ts');
  for (const [input, start, end] of [
    [definition, 10, 30],
    [parseVideoDefinition(create4K60Delivery(definition)), 20, 60],
  ] as const) {
    const project = await compileDeclaredTimeline(
      { path, definition: input },
      {},
    );
    expect(validateProject(project).success).toBe(true);
    expect(project.timing?.positions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'sweep',
          startFrame: start,
          endFrame: end,
        }),
        expect.objectContaining({ id: 'landing', startFrame: end }),
      ]),
    );
    expect(project.markers?.[0]?.frame).toBe(end);
  }
});

it('rejects an actual boundary cycle during compilation', async () => {
  const definition = parseVideoDefinition(vertical());
  definition.timing!.entries = [
    {
      id: 'scene',
      start: { fixed: 0, clock: 'author' },
      end: { anchor: 'landing', boundary: 'marker', clock: 'delivery' },
    },
    {
      id: 'landing',
      name: 'Landing',
      marker: { anchor: 'scene', boundary: 'end', clock: 'delivery' },
    },
  ];
  await expect(
    compileDeclaredTimeline(
      { path: videoExample('vertical.video.ts'), definition },
      {},
    ),
  ).rejects.toThrow('landing.marker -> scene.end -> landing.marker');
});
