import { previewVideo } from '../../packages/core/src/video-preview.js';
import { symlink, rename, realpath } from 'node:fs/promises';
import * as evaluation from '../../packages/core/src/evaluation.js';
import * as integrity from '../../packages/core/src/video-integrity.js';
import * as graphics from '../../packages/core/src/graphics-inspection.js';
import { expect, it, vi, onTestFinished } from 'vitest';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cachePictureFrameIndices,
  planCutSamples,
} from '../../packages/core/src/render-source-sampling.js';
import {
  runAudioOperation,
  compileVideo,
  validateTimelinePatch,
  inspectDeclaredPositions,
} from '@opencut/sdk';
import { inspectDeclaredTimeline } from '@opencut/core/video';
import { printHelp, parseCommandLine } from '../../apps/cli/src/commands.js';
import { runTimelineEdit } from '../../apps/cli/src/timeline-patch.js';
import { runInspectionCommand } from '../../apps/cli/src/inspection.js';
import { runEditing } from '../../apps/cli/src/editing.js';
import { inspectMediaWindow } from '../../packages/media/src/index.js';

const definition = {
  canvas: { width: 320, height: 180, frameRate: 30, durationFrames: 120 },
  assets: { take: { kind: 'video', path: 'take.mov' } },
  tracks: [
    {
      type: 'video',
      clips: [
        {
          id: 'first',
          asset: 'take',
          at: 0,
          sourceIn: 10,
          sourceOut: 70,
          muted: true,
        },
        {
          id: 'last',
          asset: 'take',
          at: 60,
          sourceIn: 80,
          sourceOut: 140,
          muted: true,
        },
      ],
    },
  ],
  transitions: [
    {
      id: 'fade',
      kind: 'cross-dissolve',
      from: 'first',
      to: 'last',
      frames: 6,
    },
  ],
};
vi.mock('../../packages/core/src/video-script.js', () => ({
  readIsolatedDefinitionScript: async (path: string) => ({
    value: JSON.parse(
      (await readFile(path, 'utf8')).slice('export default '.length),
    ),
  }),
}));
vi.mock(
  '../../packages/core/src/audio-operation.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../packages/core/src/audio-operation.js')
    >()),
    runAudioOperation: vi.fn(async () => ({ status: 'complete' })),
  }),
);
vi.mock('@opencut/media', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../packages/media/src/index.js')
  >()),
  probeMedia: async (path: string) => ({
    path,
    formatName: 'mov',
    durationSeconds: 20,
    hasAudio: false,
    video: {
      width: 320,
      height: 180,
      frameRate: 30,
      codec: 'h264',
      durationSeconds: 20,
    },
  }),
  inspectMediaWindow: vi.fn(async () => ({ bins: [] })),
}));
async function fixture() {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'edit-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'opencut.json'), JSON.stringify({ name: 'Edit' }));
  const file = join(dir, 'edit.sequence.ts');
  await writeFile(
    file,
    'export default ' + JSON.stringify({ ...definition, transitions: [] }),
  );
  return { dir, file };
}
function capture() {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => {
    log.mockRestore();
  });
  return () => JSON.parse(log.mock.calls.at(-1)![0]);
}
it('exposes parser metadata and schema-valid examples only on demand', () => {
  const read = capture();
  printHelp([], true);
  expect(read()).not.toHaveProperty('details');
  printHelp(['media', 'window'], true);
  expect(read().details.options.count.default).toBe(8);
  printHelp(['skills', 'install'], true);
  expect(read().commands[0].arguments).toEqual([]);
  printHelp(['review'], true);
  expect(read().details.options.candidate).toEqual({
    type: 'string',
    multiple: true,
  });
  expect(
    parseCommandLine(['review', '--candidate', 'b', '--candidate', 'a']).values
      .candidate,
  ).toEqual(['b', 'a']);
  printHelp(['timeline', 'patch'], true);
  const details = read().details;
  expect(details.exactlyOne).toEqual(['dry-run', 'output']);
  expect(details.options['dry-run']).toEqual({
    type: 'boolean',
    multiple: false,
  });
  expect(details.edit).toHaveLength(2);
  for (const entry of details.edit)
    expect(validateTimelinePatch(entry.example).ok).toBe(true);
});
it('locates a failed operation before writing and accepts a corrected input', async () => {
  const { dir, file } = await fixture();
  const op = { operation: 'caption', id: 'a', text: 'hello' };
  const bad = { operations: [op, { ...op, start: -1 }] };
  const result = validateTimelinePatch(bad);
  expect(result).toMatchObject({
    ok: false,
    issues: [
      {
        path: ['operations', 1, 'start'],
        operationIndex: 1,
        code: 'too_small',
      },
    ],
  });
  const output = join(dir, 'out.sequence.ts');
  const edit = JSON.stringify(bad);
  for (const options of [{ edit }, { edit, output, 'dry-run': true }])
    await expect(
      runTimelineEdit('timeline patch', file, options),
    ).rejects.toThrow('opencut timeline patch');
  await expect(
    runTimelineEdit('timeline patch', file, { edit, output }),
  ).rejects.toMatchObject({ issues: !result.ok && result.issues });
  await expect(
    runTimelineEdit('timeline patch', file, { edit: '{', output }),
  ).rejects.toMatchObject({ issues: [{ code: 'invalid_json' }] });
  expect((await readdir(dir)).filter((f) => f.endsWith('.ts'))).toEqual([
    'edit.sequence.ts',
  ]);
  const read = capture();
  await writeFile(join(dir, 'take.mov'), 'synthetic');
  await writeFile(
    file,
    'export default ' +
      JSON.stringify({
        ...definition,
        transitions: [],
        subtitles: {
          style: {},
          cues: [
            {
              id: 'caption1',
              text: 'Old',
              start: { numerator: 1, denominator: 1 },
              end: { numerator: 2, denominator: 1 },
            },
          ],
        },
      }),
  );
  printHelp(['timeline', 'patch'], true);
  const corrected = JSON.stringify(read().details.edit[0].example);
  await runTimelineEdit('timeline patch', file, {
    edit: corrected,
    'dry-run': true,
  });
  expect(read()).toMatchObject({ ok: true, dryRun: true });
  expect(await readdir(dir)).not.toContain('out.sequence.ts');
  await runTimelineEdit('timeline patch', file, { edit: corrected, output });
  expect(read()).toMatchObject({ ok: true, dryRun: false });
  expect(await readFile(file, 'utf8')).toContain('Old');
  expect(await readFile(output, 'utf8')).toContain('Hello');
  expect(
    validateTimelinePatch({ operations: [op, { ...op, start: 0 }] }).ok,
  ).toBe(true);
  expect(
    validateTimelinePatch({
      operations: [{ operation: 'audio-processing', stages: [] }],
    }),
  ).toMatchObject({
    issues: [{ path: ['operations', 0, 'expectedRevisionId'] }],
  });
});
it('preserves project positions, both dissolve samples and out-of-range evidence', async () => {
  const { dir, file } = await fixture();
  const read = capture();
  const positions = [60, 30, 60, 121];
  const init = vi.spyOn(evaluation, 'createTimelineEvaluator');
  const reports = await inspectDeclaredPositions(file, positions);
  expect(init).toHaveBeenCalledTimes(1);
  init.mockRestore();
  expect(reports).toEqual(
    await Promise.all(
      positions.map((frame) => inspectDeclaredTimeline(file, frame)),
    ),
  );
  await writeFile(file, 'export default ' + JSON.stringify(definition));
  await writeFile(join(dir, 'take.mov'), 'synthetic');
  await runInspectionCommand('timeline inspect', file, {
    frame: '60',
    view: 'sources',
  });
  const single = read();
  const video = await compileVideo(file);
  const sample = planCutSamples(
    video,
    { numerator: 30, denominator: 1 },
    { numerator: 60, denominator: 1 },
    new AbortController().signal,
    cachePictureFrameIndices(),
    [60, 120],
  );
  const plan = await sample(
    {
      path: join(dir, 'take.mov'),
      clipId: 'take',
      timelineStartFrame: 0,
      sourceStartFrame: 0,
      frameCount: 120,
    },
    { pending: true, recipe: undefined, interpolationStep: undefined },
  );
  expect(plan?.frames).toEqual([
    { outputFrame: 60, compositionFrame: 30 },
    { outputFrame: 120, compositionFrame: 60 },
  ]);
  await runInspectionCommand('timeline inspect', file, {
    timestamps: '2,1,2,5',
    view: 'sources',
  });
  const { points } = read();
  expect(points.map((p: { frame: number }) => p.frame)).toEqual([
    60, 30, 60, 150,
  ]);
  expect(
    points[0].sources.map((s: { sourceTime: unknown }) => s.sourceTime),
  ).toEqual(single.sources.map((c: { sourceTime: unknown }) => c.sourceTime));
  expect(points[0].sources).toHaveLength(2);
  expect([points[1].frame, points[0].frame]).toEqual(
    plan?.frames.map((f) => f.compositionFrame),
  );
  expect(points[3].boundary).toBe('after');
  await expect(
    runInspectionCommand('timeline inspect', file, {
      frames: '1,2',
      frame: '3',
    }),
  ).rejects.toThrow('--frames');
});
it('joins only matching transcripts and preserves default sampling', async () => {
  const { dir } = await fixture();
  const read = capture();
  const media = join(dir, 'take.mov');
  await writeFile(media, 'x');
  const transcript = join(dir, 'lines.json');
  const options = { start: '1', end: '2' };
  await runEditing('media window', media, options);
  expect(read()).not.toHaveProperty('transcript');
  expect(vi.mocked(inspectMediaWindow).mock.calls.at(-1)?.[3]).toBe(8);
  const input = {
    version: 1,
    backend: 'external',
    source: {
      path: 'take.mov',
      fingerprint: {
        bytes: 1,
        sha256:
          '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881',
      },
    },
    interval: { start: 0, end: 3 },
    segments: [
      {
        id: 'line',
        language: null,
        start: 0,
        end: 3,
        text: 'hi',
        review: [],
        words: [{ from: 0, to: 2, start: 0.9, end: 1.1 }],
      },
    ],
  };
  await writeFile(transcript, JSON.stringify(input));
  await runEditing('media window', media, {
    ...options,
    count: '8',
    transcript,
    words: true,
  });
  expect(read().transcript).toMatchObject([
    { text: 'hi', start: 0.9, end: 1.1 },
  ]);
  const alias = join(dir, 'alias.mov');
  await symlink(media, alias);
  await runEditing('media window', alias, { ...options, transcript });
  const args = vi.mocked(inspectMediaWindow).mock.calls.at(-1)!;
  expect(args[6]).toEqual(expect.any(String));
  const replacement = join(dir, 'new');
  await writeFile(replacement, 'y');
  await rename(replacement, media);
  const sample = await import('../../packages/media/src/media-window.js');
  args[4] = join(dir, 'out.png');
  await expect(sample.inspectMediaWindow(...args)).rejects.toThrow(/changed/i);
  expect(await readdir(dir)).not.toContain('out.png');
  input.source.fingerprint.bytes = 2;
  await writeFile(transcript, JSON.stringify(input));
  await expect(
    runEditing('media window', media, { ...options, transcript }),
  ).rejects.toThrow('fingerprint');
  expect(inspectMediaWindow).toHaveBeenCalledTimes(3);
});

it('routes the audio help example to a revision dry run', async () => {
  const read = capture();
  printHelp(['timeline', 'patch'], true);
  const edit = JSON.stringify(read().details.edit[1].example);
  await runTimelineEdit('timeline patch', 'edit.sequence.ts', {
    edit,
    'dry-run': true,
  });
  expect(runAudioOperation).toHaveBeenCalledWith(
    'revise',
    expect.objectContaining({
      definition: 'edit.sequence.ts',
      output: undefined,
      request: {
        version: 1,
        dryRun: true,
        expectedRevisionId: '0'.repeat(64),
        stages: [],
      },
    }),
  );
  expect(read().status).toBe('complete');
});
it('reports unknown patch keys', async () => {
  const { file } = await fixture();
  const patch = {
    operations: [{ operation: 'caption', id: 'a', text: 'hi', strat: 2 }],
  };
  const issues = [
    { code: 'unrecognized_keys', keys: ['strat'], operationIndex: 0 },
  ];
  expect(validateTimelinePatch(patch)).toMatchObject({ issues });
  await expect(
    runTimelineEdit('timeline patch', file, {
      edit: JSON.stringify(patch),
      'dry-run': true,
    }),
  ).rejects.toMatchObject({ issues });
});
it('keeps unverified audio evidence', async () => {
  const { file } = await fixture(),
    read = capture();
  await writeFile(
    file,
    (await readFile(file, 'utf8')).replaceAll('"muted":true', '"muted":false'),
  );
  const opts = { 'metadata-only': true, frame: '1' };
  await runInspectionCommand('timeline inspect', file, opts);
  const full = read();
  expect(full.mixingSources[0].audioPresence).toBe('unknown');
  await runInspectionCommand('timeline inspect', file, {
    ...opts,
    view: 'sources',
  });
  expect(read()).toMatchObject({
    mode: full.mode,
    evidence: full.evidence,
    sources: [{ kind: 'picture' }, { kind: 'audio', audioPresence: 'unknown' }],
  });
});
it('explains clock separators', async () => {
  const { file } = await fixture(),
    read = capture();
  const opts = { 'metadata-only': true };
  await expect(
    runInspectionCommand('timeline inspect', file, {
      ...opts,
      timestamps: '00:00:01,500',
    }),
  ).rejects.toThrow('00:00:01.500');
  await runInspectionCommand('timeline inspect', file, {
    ...opts,
    timestamp: '00:00:01,500',
  });
  const single = read();
  await runInspectionCommand('timeline inspect', file, {
    ...opts,
    timestamps: '00:00:01.500,2',
  });
  expect(read().points[0].frame).toBe(single.frame);
});
it.each(['layers', undefined])('reuses source hashes for %s', async (view) => {
  const { dir, file } = await fixture();
  capture();
  await writeFile(join(dir, 'take.mov'), 'synthetic');
  const hash = vi.spyOn(integrity, 'fingerprintFile'),
    graphic = vi.spyOn(graphics, 'inspectGraphicFrames');
  try {
    await runInspectionCommand('timeline inspect', file, {
      frames: '1,2,1',
      ...(view && { view }),
    });
    expect(
      hash.mock.calls.filter(([path]) => path === join(dir, 'take.mov')),
    ).toHaveLength(2);
    expect(graphic).toHaveBeenCalledTimes(view ? 0 : 3);
  } finally {
    hash.mockRestore();
    graphic.mockRestore();
  }
});

it('rejects a changed source when reusing framing evidence', async () => {
  const { file, dir } = await fixture();
  const path = join(dir, 'take.mov');
  await writeFile(path, 'original');
  const tools = previewVideo(await compileVideo(file));
  const inspect = tools.createFramingInspector();
  await inspect(tools.inspectFrame(1));
  const replacement = join(dir, 'replacement');
  await writeFile(replacement, 'modified');
  await rename(replacement, path);
  await expect(inspect(tools.inspectFrame(2))).rejects.toMatchObject({
    code: 'SOURCE_CHANGED',
  });
});
