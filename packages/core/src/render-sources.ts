import { errorMessage } from '@opencut/shared';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import {
  accountRenderFile,
  createEmbeddedMediaSampler,
  exposeGraphic,
  MediaError,
  openGraphicsRenderer,
  withDefaultRenderBudget,
} from '@opencut/media';
import type { GraphicLayer, VideoTimelineOptions } from '@opencut/media';
import { bindGraphicAudio } from './graphic-audio.js';
import type { GraphicAudioControls } from './graphic-audio.js';
import {
  declaredGraphicHold,
  graphicFrameSamples,
} from './graphic-sampling.js';
import { compareTimes, frameTime } from './time.js';
import {
  compiledExecutionPlan,
  compiledSourceAliases,
} from './video-compiler.js';
import type { CompiledVideo } from './video-compiler.js';
import { diagnoseCompiledSourceChange } from './video-build.js';
import { assertSourceIdentity, copyVideoInput } from './video-input.js';
import { graphicsFrameCache } from './video-graphics-cache.js';

type BoundPlan = Awaited<ReturnType<CompiledVideo['resolveRender']>>;
type RenderSourceBindings = Pick<
  VideoTimelineOptions,
  'boundSourceIdentity' | 'snapshotSource' | 'renderGraphic'
> & { checkSources(): void };
type RenderGraphic = NonNullable<RenderSourceBindings['renderGraphic']>;

export interface GraphicSamplingStats {
  holdRenders: number;
  holdReuses: number;
}
interface RenderSourceOptions extends GraphicAudioControls {
  graphicSampling?: GraphicSamplingStats;
  scratch?: string | undefined;
  pictureCacheDirectory?: string | undefined;
  /** The caller owns private snapshots for every source in this plan. */
  pinnedPlan?: BoundPlan;
}

/** Keep decoded sources stable for the lifetime of a render or preview. */
export async function withRenderSources<T>(
  video: CompiledVideo,
  signal: AbortSignal | undefined,
  render: (plan: BoundPlan & RenderSourceBindings) => Promise<T>,
  {
    scratch = tmpdir(),
    pictureCacheDirectory,
    pinnedPlan,
    graphicSampling,
    ...audioControls
  }: RenderSourceOptions = {},
) {
  const compiled = pinnedPlan ?? (await compiledExecutionPlan(video));
  return withDefaultRenderBudget(signal, async () => {
    const staged = new Map<string, Promise<string>>();
    const sources = new Map<string, string>();
    const plan = {
      ...compiled,
      boundSourceIdentity(path: string) {
        const identity = video.sourceIdentity(path);
        if (identity) sources.set(path, identity);
        return identity;
      },
    };
    for (const clip of plan.audioClips) {
      const { stemRoute } = clip as NonNullable<
        VideoTimelineOptions['audioClips']
      >[number];
      if (!stemRoute) continue;
      for (const file of [
        clip.path,
        stemRoute.manifest,
        ...stemRoute.inputs.map((input) => input.path),
      ]) {
        const identity = plan.boundSourceIdentity(file);
        if (!identity)
          throw new MediaError(
            `MISSING_ASSET: Missing compiled input '${file}'.`,
          );
        assertSourceIdentity(file, identity, 'stem render');
      }
    }
    const byIdentity = new Map<string, Promise<string>>();
    let sourceCount = 0;
    let directory: string | undefined;
    let opening: Promise<string> | undefined;
    const open = async () =>
      (directory = await (opening ??= mkdtemp(
        join(scratch, 'opencut-render-sources-'),
      )));

    async function snapshotSource(
      path: string,
      stage = 'picture source snapshot',
    ) {
      const existing = staged.get(path);
      if (existing) return existing;
      const identity = plan.boundSourceIdentity(path);
      if (!identity)
        throw new Error(`No compiled source identity for '${path}'.`);
      const extension = extname(path);
      // Different suffixes can select different demuxers. Only share a private
      // snapshot when both the compiled file identity and suffix match.
      const key = JSON.stringify([identity, extension]);
      const shared = byIdentity.get(key);
      const check = () => {
        signal?.throwIfAborted();
        assertSourceIdentity(path, identity, stage);
      };
      const pending = (async () => {
        if (shared) {
          check();
          const snapshot = await shared;
          check();
          return snapshot;
        }
        const index = sourceCount++;
        const snapshot = join(await open(), `${index}${extension}`);
        try {
          await accountRenderFile(path);
        } catch (error) {
          check();
          throw error;
        }
        await copyVideoInput(path, identity, snapshot, signal, stage);
        return snapshot;
      })();
      if (!shared) byIdentity.set(key, pending);
      staged.set(path, pending);
      return pending;
    }

    function checkSources() {
      signal?.throwIfAborted();
      const verify = (path: string, identity: string) => {
        assertSourceIdentity(path, identity, 'render publication');
      };
      for (const [path, identity] of sources) verify(path, identity);
      for (const { boundPath, path, identity } of compiledSourceAliases(video))
        if (sources.has(boundPath) && !sources.has(path))
          verify(path, identity);
    }

    // Keep the renderer's range pruning enabled when a source is already pinned.
    const sourceSnapshot = pinnedPlan
      ? async (path: string) => path
      : snapshotSource;
    let sampleMedia: ReturnType<typeof createEmbeddedMediaSampler> | undefined;
    const decodeMedia = async (
      graphic: GraphicLayer,
      sample: number | import('./time.js').RationalTime,
      signal?: AbortSignal,
    ) => {
      const resources: Record<string, string> = Object.create(null);
      const time =
        typeof sample === 'number' ? frameTime(sample, plan.frameRate) : sample;
      for (const [id, { path, offset }] of Object.entries(
        graphic.mediaFrames ?? {},
      )) {
        const info = plan.sourceMetadata.get(path);
        const identity = video.sourceIdentity(path);
        if (!info || !identity)
          throw new MediaError(
            `Missing pinned source for media frame '${id}'.`,
          );
        const denominator = BigInt(time.denominator);
        const offsetDenominator = BigInt(offset?.denominator ?? 1);
        const timestamp = {
          numerator:
            BigInt(time.numerator) * offsetDenominator +
            BigInt(offset?.numerator ?? 0) * denominator,
          denominator: denominator * offsetDenominator,
        };
        const snapshot = await sourceSnapshot(path);
        resources[id] = await (sampleMedia ??= createEmbeddedMediaSampler())(
          { ...info, path: snapshot },
          identity,
          timestamp,
          signal,
        );
      }
      return resources;
    };
    const audio = plan.visualClips.some(({ graphic }) => graphic)
      ? bindGraphicAudio(
          video,
          plan,
          open,
          sourceSnapshot,
          audioControls,
          signal,
        )
      : undefined;
    const graphics = audio
      ? bindGraphicFrames(
          video,
          plan.frameRate,
          pictureCacheDirectory,
          audio.sample,
          decodeMedia,
          graphicSampling,
        )
      : undefined;
    try {
      return await render({
        ...(audio?.plan ?? plan),
        snapshotSource: sourceSnapshot,
        checkSources,
        ...(graphics && { renderGraphic: graphics.frame }),
      });
    } catch (error) {
      await diagnoseCompiledSourceChange(video, error, signal);
      throw error;
    } finally {
      try {
        await graphics?.close();
      } finally {
        await Promise.allSettled(staged.values());
        if (directory) await rm(directory, { recursive: true, force: true });
      }
    }
  });
}

export function bindGraphicFrames(
  video: CompiledVideo,
  frameRate: BoundPlan['frameRate'],
  pictureCacheDirectory: string | undefined,
  audioAt: ReturnType<typeof bindGraphicAudio>['sample'],
  mediaAt: (
    graphic: GraphicLayer,
    sample: number | import('./time.js').RationalTime,
    signal?: AbortSignal,
  ) => Promise<Record<string, string>>,
  stats?: GraphicSamplingStats,
) {
  const graphics = openGraphicsRenderer();
  const cache = pictureCacheDirectory
    ? graphicsFrameCache(pictureCacheDirectory)
    : undefined;
  let held: { key: string; png: Buffer } | undefined;
  let pending = Promise.resolve();
  const capture: RenderGraphic = async (
    clip,
    timelineFrame,
    signal,
    onCacheHit,
  ) => {
    signal?.throwIfAborted();
    const { graphic, path, clipId } = clip;
    const bundle = video.graphicSource(graphic.bundleKey);
    if (!bundle)
      throw new MediaError(`No compiled graphic source for '${path}'.`);
    const { durationFrames } = graphic;
    let sampleDescription = '';
    let sampleContext = 'source sample';
    try {
      const samples = graphicFrameSamples(clip, timelineFrame, frameRate);
      sampleDescription = samples
        .map((sample) =>
          typeof sample === 'number'
            ? String(sample)
            : `${sample.numerator}/${sample.denominator}s`,
        )
        .join(', ');
      sampleContext =
        typeof samples[0] === 'number'
          ? `source frame ${sampleDescription}`
          : `source samples [${sampleDescription}]`;

      if (
        durationFrames !== undefined &&
        samples.some((sample) =>
          typeof sample === 'number'
            ? sample < 0 || sample >= durationFrames
            : compareTimes(sample, frameTime(durationFrames, frameRate)) >= 0,
        )
      )
        throw new MediaError('Sample is outside the graphics source.');
      const hold = declaredGraphicHold(graphic, samples, frameRate);
      if (hold) {
        const key = graphic.key + ':hold:' + hold.startFrame;
        if (held?.key === key) {
          if (stats) stats.holdReuses++;
          onCacheHit?.();
          return held.png;
        }
        const rasterize = () =>
          graphics.frame(
            bundle,
            graphic,
            graphic.sampling === 'exact'
              ? frameTime(hold.startFrame, frameRate)
              : hold.startFrame,
            frameRate,
            signal,
          );
        const png = await (cache
          ? cache(graphic.key, key, rasterize, signal, onCacheHit)
          : rasterize());
        held = { key, png };
        if (stats) stats.holdRenders++;
        return png;
      }
      const audio = await audioAt(graphic, timelineFrame, clipId);
      const rasterize = () =>
        exposeGraphic(
          graphic.width,
          graphic.height,
          samples.length,
          (index) =>
            graphics.frame(
              bundle,
              graphic,
              samples[index]!,
              frameRate,
              signal,
              audio,
              graphic.mediaFrames
                ? () => mediaAt(graphic, samples[index]!, signal)
                : undefined,
            ),
          signal,
        );
      const key = audio
        ? `${timelineFrame}:${sampleDescription}`
        : typeof samples[0] === 'number'
          ? samples[0]
          : sampleDescription;
      return await (cache
        ? cache(graphic.key, key, rasterize, signal, onCacheHit)
        : rasterize());
    } catch (cause) {
      signal?.throwIfAborted();
      throw new MediaError(
        `Clip '${clipId}' ${graphic.provider ? 'provider' : 'graphic'} '${path}', timeline frame ${timelineFrame}, ${sampleContext}: ${errorMessage(cause)}`,
        { cause },
      );
    }
  };
  const frame: RenderGraphic = (...args) => {
    // Picture ranges share one browser surface, which accepts one frame at a time.
    const next = pending.then(() => capture(...args));
    pending = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  return { frame, close: graphics.close };
}
