import { visiblePictureRegion } from '../../media/src/picture-decode.js';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type {
  GraphicLayer,
  PictureCache,
  VisualTimelineClip,
} from '@opencut/media';
import {
  cachePicture,
  planPictureRanges,
  encodedPictureKey,
} from '../../media/src/picture-cache.js';
import { indexRenderTransitions } from '../../media/src/render-validation.js';
import { inspectTimelineRender } from '@opencut/media';
import {
  describeRevisionPlan,
  revisionRenderSettings,
} from './video-revision.js';
import { bindGraphicAudio } from './graphic-audio.js';
import { deliveryWork, inspectPictureRanges } from './render-range-plan.js';
import { materializeMediaEntry } from './video-media-cache.js';
import { pictureInputs } from './video-render-plan.js';
import { compileGraphic, graphicLayer } from './video-graphics.js';
import { parseVideoDefinition } from './video-definition.js';
import { createProject } from './project.js';
import type { CompiledVideo } from './video-compiler.js';
import { hashJson } from './video-integrity.js';

// Substitute the bundler only. Follow an entry -> module -> helper chain via
// the real compiler capture callback, as well as declared resources.
vi.mock('@opencut/graphics/renderer', () => ({
  compileReactGraphic: async (
    entry: string,
    resources: Record<string, string>,
    read: (file: string, runtime?: boolean) => Promise<Buffer>,
  ) => {
    const graph: string[] = [];
    async function visit(file: string) {
      const content = (
        await read(file, file.includes('node_modules'))
      ).toString();
      graph.push(content);
      for (const [, name] of content.matchAll(/import '(.*?)'/g))
        await visit(join(file, '..', name!));
    }
    await visit(entry);
    for (const file of Object.values(resources)) await visit(file);
    return { adapter: 'provider', key: hashJson(graph) };
  },
}));
const frameRate = { numerator: 30, denominator: 1 };
const canvas = { width: 320, height: 180, frameRate };
const options = {
  ...canvas,
  frameCount: 30,
  output: 'fixture.mp4',
  backgroundColor: '#000000',
};
const signal = new AbortController().signal;
const base = {
  backend: 'test-encoder\0test-probe',
  sourceIdentity: () => 'fixture',
};
const fixture = {
  explain: true,
  cache: base,
  options,
  byOwner: new Map(),
  startFrame: 0,
  endFrame: 30,
  outputWidth: 320,
  outputHeight: 180,
  warnings: [],
  rasterize: async () => ({
    x: 0,
    y: 0,
    width: 1,
    height: 1,
    png: Buffer.from('fixed glyph'),
    warning: null,
  }),
};
function graphic(id: string, start: number, key = id) {
  return {
    path: id,
    assetId: id,
    clipId: id,
    timelineStartFrame: start,
    sourceStartFrame: 0,
    frameCount: 10,
    graphic: {
      key,
      bundleKey: key,
      width: 320,
      height: 180,
      durationFrames: 10,
    } as GraphicLayer,
  };
}
const plan = (visualClips: VisualTimelineClip[]) =>
  planPictureRanges({ ...fixture, visualClips, textRasterKeys: new Map() });

function syntheticCache(root: string) {
  const built: string[] = [];
  const cache: PictureCache = {
    ...base,
    async materialize(key) {
      const { entry, reused } = await materializeMediaEntry(
        root,
        key,
        'mkv',
        signal,
        async (path) => {
          built.push(key);
          await writeFile(path, key);
          return {
            path,
            formatName: null,
            startTimeSeconds: null,
            durationSeconds: null,
            hasAudio: false,
            video: null,
            audio: null,
            streams: [],
          };
        },
      );
      return { path: entry.metadata.path, reused };
    },
  };
  return { built, cache };
}

it('predicts actual range materialization across provider, shared and corrupt inputs', async () => {
  const root = await mkdtemp(join(process.cwd(), '.picture-deps-'));
  try {
    const path = join(root, 'edit.video.ts');
    const put = (file: string, data: string) =>
      writeFile(join(root, file), data);
    await put('first.ts', "import 'module.ts'; import 'prop.ts'");
    await put('second.ts', "import 'module.ts'");
    await mkdir(join(root, 'node_modules', 'example'), { recursive: true });
    const installed = 'node_modules/example/shared.ts';
    await put('module.ts', `import 'helper.ts'; import '${installed}'`);
    for (const file of [
      'prop.ts',
      installed,
      'helper.ts',
      'colors.json',
      'title.ttf',
    ])
      await put(file, file);
    const asset = {
      kind: 'graphic',
      renderer: 'provider',
      durationFrames: 10,
      resources: { colors: 'colors.json', font: 'title.ttf' },
    } as const;
    const assets = {
      first: { ...asset, path: 'first.ts' },
      second: { ...asset, path: 'second.ts' },
    };
    const definition = parseVideoDefinition({
      version: 3,
      canvas,
      assets,
      tracks: [
        {
          type: 'video',
          clips: [
            { asset: 'first', at: 0, sourceOut: 10 },
            { asset: 'second', at: 10, sourceOut: 10 },
          ],
        },
      ],
    });
    const settings = { ...createProject({ name: 'test' }).settings, ...canvas };
    const { built, cache } = syntheticCache(root);
    let helper = installed;
    async function revision(expected: number[], reason = 'entry-missing') {
      const sources = new Map<
        string,
        Awaited<ReturnType<typeof compileGraphic>>
      >();
      const clips = [];
      for (const [id, asset] of Object.entries(assets)) {
        const source = await compileGraphic(id, asset, path, settings);
        sources.set(id, source);
        clips.push({
          ...graphic(id, clips.length * 10),
          graphic: graphicLayer(source, frameRate),
        });
      }
      const ranges = await plan([...clips, graphic('outro', 20)]);
      const { pictureRanges, pictureFramesToBuild } =
        await inspectPictureRanges(
          { ranges, pictureRangeLimit: 30 },
          root,
          false,
          signal,
        );
      const inputs = pictureInputs(
        { definition, path, graphicInputsFor: (id) => sources.get(id)!.inputs },
        pictureRanges,
      );
      for (const row of inputs)
        expect(row.runtimeKey).toBe(
          hashJson([createHash('sha256').update(helper).digest('hex')]),
        );
      expect(
        inputs.map((row) => row.inputs.map((input) => input.role)),
      ).toEqual([
        ['resource', 'entry', 'import', 'import', 'import', 'font'],
        ['resource', 'import', 'import', 'entry', 'font'],
      ]);
      expect(
        JSON.parse(JSON.stringify(pictureRanges))[0].dependencies.layers[0],
      ).toMatchObject({
        assetId: 'first',
        kind: 'provider',
        conservativeReason: 'whole-provider-input',
      });
      expect(
        pictureRanges
          .filter((r) => r.status === 'rebuild')
          .map((r) => [r.startFrame, r.reason]),
      ).toEqual(expected.map((start) => [start, reason]));
      expect(pictureFramesToBuild).toBe(expected.length * 10);
      built.length = 0;
      const actual = await cachePicture(
        ranges,
        cache,
        frameRate,
        signal,
        async () => {
          throw Error('unexpected real encoder');
        },
      );
      expect(built).toEqual(expected.map((start) => ranges[start / 10]!.key));
      const count = actual.ranges
        .filter((r) => r.status === 'rendered')
        .reduce((n, r) => n + r.endFrame - r.startFrame, 0);
      expect(deliveryWork(pictureRanges, false, false, false)).toEqual({
        picture: { generatedFrames: count, reusedFrames: 30 - count },
        videoEncoding: 'encode',
        audio: 'mix-and-encode',
        mux: 'run',
      });
      return ranges;
    }
    await revision([0, 10, 20]);
    await revision([]);
    await put('prop.ts', 'short');
    await revision([0]);
    for (const file of ['helper.ts', installed, 'colors.json', 'title.ttf']) {
      if (file === installed) helper = 'changed';
      await put(file, 'changed');
      await revision([0, 10]);
    }
    const warm = await revision([]);
    await put(join(warm[2]!.key, 'media.mkv'), 'broken');
    await revision([20], 'entry-invalid');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('includes overlap, both handles, clipped shutter and unknown sample footprints', async () => {
  const a = graphic('a', 0),
    b = graphic('b', 10),
    c = graphic('c', 20);
  // Reserve two source frames past the cut and before the incoming clip.
  a.graphic.durationFrames = b.graphic.durationFrames = 12;
  b.sourceStartFrame = 2;
  const overlay = { ...graphic('overlay', 6), frameCount: 8 };
  const ramp = { startFrame: 8, endFrame: 12, direction: 'in' as const };
  async function revision(key: string) {
    const right = {
      ...b,
      graphic: {
        ...b.graphic,
        key,
        motionBlur: { samples: 4, shutterAngle: 180 },
        mediaFrames: { input: { path: 'plate', identity: key } },
      },
    };
    const visualClips = [a, right, c, overlay];
    const window = { timelineStartFrame: 8, frameCount: 4 };
    const { byOwner } = indexRenderTransitions(
      [
        {
          afterClipId: 'b',
          layers: [
            {
              ...a,
              ...window,
              sourceStartFrame: 8,
              ramp: { ...ramp, direction: 'out' },
            },
            { ...right, ...window, sourceStartFrame: 0, ramp },
          ],
        },
      ],
      visualClips,
      30,
      frameRate,
    );
    return planPictureRanges({ ...fixture, visualClips, byOwner });
  }
  const first = await revision('v1'),
    next = await revision('v2');
  expect(
    next
      .filter((r, i) => r.key !== first[i]!.key)
      .map((r) => [r.startFrame, r.endFrame]),
  ).toEqual([
    [8, 10],
    [10, 12],
    [12, 14],
    [14, 20],
  ]);
  const layers = next.find((r) => r.startFrame === 8)!.dependencies!.layers;
  expect(layers.map((l) => l.clipId)).toEqual(['a', 'a', 'b', 'overlay']);
  expect(layers[2]).toMatchObject({
    transition: ramp,
    shutter: { samples: 4 },
    conservativeReason: 'unknown-media-sample-footprint',
  });
  const shifted = await plan([c, a, b]);
  const renamed = await plan([a, { ...b, clipId: 'renamed' }, c]);
  expect(encodedPictureKey(shifted, [])).toBe(encodedPictureKey(renamed, []));
});

it('isolates shared embedded fonts and audio analysis from unaffected pictures', async () => {
  const text = (start: number, font: string) => ({
    clipId: String(start),
    timelineStartFrame: start,
    sourceStartFrame: 0,
    frameCount: 10,
    text: { content: 'A', embeddedFont: font },
  });
  const fonts = (font: string) =>
    plan([text(0, font), text(10, font), text(20, 'other')]);
  const old = await fonts('before');
  const legacy = await plan([text(0, ''), text(10, ''), text(20, '')]);
  expect(encodedPictureKey(old, [])).toBe(encodedPictureKey(legacy, []));
  expect((await fonts('after')).map((r, i) => r.key === old[i]!.key)).toEqual([
    false,
    false,
    true,
  ]);
  const music = (volume: number, reactive: boolean) => {
    const clips = [graphic('a', 0), graphic('b', 10), graphic('c', 20)];
    if (reactive)
      clips[1]!.graphic.audioAnalysis = {
        version: 1,
        source: 'mix',
        window: 512,
        hop: 128,
        waveform: 32,
        bins: 16,
      };
    const { plan: bound } = bindGraphicAudio(
      {
        path: 'test',
        sourceIdentity: () => 'music',
      } as unknown as CompiledVideo,
      {
        ...options,
        sourceMetadata: new Map(),
        visualClips: clips,
        audioClips: [
          {
            path: 'music',
            assetId: 'music',
            clipId: 'music',
            sourceStartFrame: 0,
            timelineStartFrame: 0,
            frameCount: 30,
            volume,
            muted: false,
            required: true,
          },
        ],
      },
      async () => '',
      undefined,
      {},
    );
    return plan(bound.visualClips);
  };
  const root = await mkdtemp(join(process.cwd(), '.music-deps-'));
  try {
    const { cache, built } = syntheticCache(root);
    const materialize = (ranges: Awaited<ReturnType<typeof plan>>) =>
      cachePicture(ranges, cache, frameRate, signal, async () => {
        throw Error('unexpected real encoder');
      });
    for (const reactive of [false, true]) {
      const first = await music(1, reactive),
        next = await music(0.5, reactive);
      expect(next.map((r, i) => r.key === first[i]!.key)).toEqual([
        true,
        !reactive,
        true,
      ]);
      await materialize(first);
      built.length = 0;
      const inspected = await inspectPictureRanges(
        { ranges: next, pictureRangeLimit: 30 },
        root,
        false,
        signal,
      );
      expect(inspected.pictureFramesToBuild).toBe(reactive ? 10 : 0);
      await materialize(next);
      expect(built).toEqual(reactive ? [next[1]!.key] : []);
      if (reactive)
        expect(next[1]!.dependencies!.layers[0]).toMatchObject({
          audioSource: 'mix',
          conservativeReason: 'whole-analysis-input',
        });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('preserves shifted samples, distinguishes settings, and names pending generated inputs', async () => {
  const clip = graphic('tag', 0);
  const first = await plan([clip]);
  const moved = await plan([{ ...clip, timelineStartFrame: 20 }]);
  expect(moved.at(-1)!.key).toBe(first[0]!.key);
  const resized = await planPictureRanges({
    ...fixture,
    visualClips: [clip],
    outputWidth: 160,
    outputHeight: 90,
  });
  expect(resized[0]!.dependencies!.settingsKey).not.toBe(
    first[0]!.dependencies!.settingsKey,
  );
  expect(resized[0]!.key).not.toBe(first[0]!.key);
  const pending = await planPictureRanges({
    ...fixture,
    visualClips: [
      {
        ...clip,
        graphic: {
          ...clip.graphic,
          mediaFrames: { camera: { path: 'generated', identity: 'pending' } },
        },
      },
    ],
    pendingSources: new Map([['generated', 'processed-shot']]),
  });
  const report = await inspectPictureRanges(
    { ranges: pending, pictureRangeLimit: 30 },
    undefined,
    false,
    signal,
  );
  expect(report.pictureRanges[0]).toMatchObject({
    recipeAssets: ['processed-shot'],
    reason: 'recipe-artifact-needed-for-key',
  });
  expect(report.pictureRanges[1]).not.toHaveProperty('recipeAssets');
  expect(deliveryWork(report.pictureRanges, true, false, false)).toEqual({
    picture: { generatedFrames: 0, reusedFrames: 0 },
    audio: 'blocked',
    videoEncoding: 'blocked',
    mux: 'blocked',
  });
  const saved = await inspectPictureRanges(
    { ranges: first, pictureRangeLimit: 30 },
    undefined,
    true,
    signal,
  );
  expect(deliveryWork(saved.pictureRanges, false, true, true)).toEqual({
    picture: { generatedFrames: 0, reusedFrames: 30 },
    audio: 'copy',
    videoEncoding: 'copy',
    mux: 'run',
  });
});

it('joins revision evidence to a bounded plan without changing saved picture identity', async () => {
  const layer = graphic('scene', 0, hashJson('provider'));
  const controls = {
    ...options,
    frameCount: 10,
    visualClips: [layer],
  };
  const inspection = await inspectTimelineRender(controls, {
    cache: base,
    pendingSources: new Map(),
  });
  const { timeline } = await describeRevisionPlan(
    { graphicInputs: [], definition: {} } as unknown as CompiledVideo,
    controls,
    revisionRenderSettings({}),
    base.backend,
  );
  expect(timeline.picture[0]).toMatchObject({
    assetId: layer.assetId,
    graphicKey: layer.graphic.key,
  });
  expect(inspection.ranges[0]!.dependencies!.layers[0]).toMatchObject({
    assetId: layer.assetId,
    sourceKey: timeline.picture[0]!.graphicKey,
  });
  expect(inspection.savedKey).toBe(timeline.pictureKey);
});

it('rebuilds bounded shutter ranges after trimming the exposure window, but not the adjacent shot', async () => {
  const build = (frameCount: number, blur: boolean) => {
    const scene = graphic('moving', 0);
    if (blur) scene.graphic.motionBlur = { samples: 4, shutterAngle: 360 };
    return planPictureRanges({
      ...fixture,
      maxFrames: 5,
      visualClips: [{ ...scene, frameCount }, graphic('outro', 10)],
    });
  };
  for (const blur of [false, true]) {
    const before = await build(10, blur),
      after = await build(9, blur);
    expect(before[0]!.key === after[0]!.key).toBe(!blur);
    expect(before.filter((r) => r.startFrame >= 10)).toEqual(
      after.filter((r) => r.startFrame >= 10),
    );
  }
});

it('blocks delivery work when source coverage fails preflight', async () => {
  const files = await import('./video-files.js');
  const coverage = await import('./video-source-coverage.js');
  const { planVideoRender } = await import('./video-render-plan.js');
  const path = join(process.cwd(), 'coverage.video.ts');
  const compile = vi.spyOn(files, 'compileVideoInput').mockResolvedValue({
    path,
    project: createProject({ name: 'coverage' }),
    definition: {},
    recipes: [],
    resolveRender: async () => ({
      ...options,
      sourceMetadata: new Map(),
      visualClips: [],
      audioClips: [],
    }),
  } as unknown as CompiledVideo);
  const check = vi
    .spyOn(coverage, 'checkVideoSourceCoverage')
    .mockResolvedValue({
      ok: false,
      fullyVerified: false,
      basis: 'timeline-sampling-plan',
      encodedMp4: 'not-checked',
      checks: [],
    });
  try {
    const report = await planVideoRender(path, options.output, {
      skipEncoderProbe: true,
    });
    expect(report).toMatchObject({
      ok: false,
      deliveryWork: {
        picture: { generatedFrames: 0, reusedFrames: 0 },
        audio: 'blocked',
        videoEncoding: 'blocked',
        mux: 'blocked',
      },
    });
  } finally {
    compile.mockRestore();
    check.mockRestore();
  }
});

it('keeps media identity stable when reframing changes the decode region', async () => {
  const video = { width: 7680, height: 4320, pixelFormat: 'yuv420p' };
  const metadata = { video } as import('@opencut/media').MediaMetadata;
  const clip = (x: number) => ({
    path: 'shot',
    clipId: 'shot',
    frameCount: 30,
    sourceStartFrame: 0,
    timelineStartFrame: 0,
    x,
    scale: 4,
    crop: { left: 0.1, right: 0.1, top: 0, bottom: 0 },
  });
  const width = 1920,
    height = 1080;
  const region = (x: number) =>
    visiblePictureRegion(metadata.video, clip(x), width, height);
  expect(region(0)).toBeDefined();
  expect(region(0)).not.toEqual(region(100));
  const placement = async (x: number) =>
    (
      await planPictureRanges({
        ...fixture,
        outputWidth: width,
        outputHeight: height,
        options: {
          ...options,
          width,
          height,
          sourceMetadata: new Map([['shot', metadata]]),
        },
        visualClips: [clip(x)],
      })
    )[0]!.dependencies!.layers[0]!;
  const a = await placement(0),
    b = await placement(100);
  expect(a.sourceKey).toBe(b.sourceKey);
  expect(a.layerKey).not.toBe(b.layerKey);
});
