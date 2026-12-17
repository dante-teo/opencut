import { errorMessage, type VideoMixEdit } from '@opencut/shared';
import { videoMixEditSchema } from './professional-mix.js';
import { appendAudioStages, effectiveMaster } from './audio-processing.js';
import { resolveVocalRoutes, type VocalPath } from './vocal-routing.js';
import { createHash } from 'node:crypto';
import { basename, dirname, resolve } from 'node:path';
import {
  audioSourceDuration,
  fingerprintSourceFile,
  possibleStemIds,
  verifyStemManifest,
  orientedSource,
  resolveSourceWindow,
  videoSourceDuration,
  validateEmbeddedFont,
  validateSubtitleBurnIn,
  renderQualities,
  type GraphicBundle,
  type MediaMetadata,
  type RenderQuality,
} from '@opencut/media';
import { compileVideoAssets, readEmbeddedFont } from './video-assets.js';
import type { CompiledVideoAsset, VideoAssetOptions } from './video-assets.js';
import { validateDeclaredProject, validateProject } from './project.js';
import type { MediaAsset, Project, TimelineClip } from './project.js';
import {
  bindRenderSources,
  planValidatedProjectRender,
} from './render-plan.js';
import {
  createResolvedTimelineEvaluator,
  evaluateTimeline,
  resolveValidatedTimeline,
} from './evaluation.js';
import { resolveTiming } from './named-timing.js';
import { clipTimelineEnd, exceedsSourceDuration } from './clip-timing.js';
import { authoredFrameRate, frameTime, rationalTime } from './time.js';
import type { FrameRate, RationalTime } from './time.js';
import {
  definitionLoadError,
  isStillAsset,
  VideoDefinitionError,
  type ParsedVideoDefinition,
  type VideoDefinition,
} from './video-definition.js';
import {
  assertSourceIdentity,
  identifyVideoInput,
  videoInputIdentity,
} from './video-input.js';
import type { RecordVideoInput, VideoInput } from './video-input.js';
import { describeGraphicAsset, graphicLayer } from './video-graphics.js';
import { graphicFrameIndex } from './video-graphics-contract.js';
import type { CompiledGraphics } from './video-graphics.js';
import type { VideoBuild } from './video-files.js';
import { checkpointQualityCompilation } from './video-build.js';
import type { VideoProcessingProgress } from './video-processing.js';
import type { VideoRecipeInspection } from './video-recipe.js';
import { musicSelectionSchema } from './music-comparison.js';
import type { MusicSelection } from './music-comparison.js';

function stableId(kind: string, ...parts: unknown[]) {
  return (
    kind +
    '-' +
    createHash('sha256')
      .update(JSON.stringify(parts))
      .digest('hex')
      .slice(0, 24)
  );
}

function reduce(time: RationalTime) {
  return rationalTime(BigInt(time.numerator), BigInt(time.denominator));
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

type BoundRenderPlan = ReturnType<typeof bindRenderSources>;
type ExecutionPlan = BoundRenderPlan & {
  sourceMetadata: ReadonlyMap<string, MediaMetadata>;
};
type SourceAlias = { path: string; boundPath: string; identity: string };
const revisions = new WeakMap<
  CompiledVideo,
  {
    plan: ExecutionPlan;
    sourceAliases: readonly SourceAlias[];
    evaluate?: ReturnType<typeof createResolvedTimelineEvaluator>;
  }
>();

/** Borrow the compiled revision's plan inside OpenCut. Public callers get their own copy. */
export async function compiledExecutionPlan(
  video: CompiledVideo,
): Promise<ExecutionPlan> {
  return revisions.get(video)?.plan ?? video.resolveRender();
}

export function compiledSourceAliases(video: CompiledVideo) {
  return revisions.get(video)?.sourceAliases ?? [];
}

export function evaluateCompiledTimeline(
  video: CompiledVideo,
  time: RationalTime,
) {
  const revision = revisions.get(video);
  if (!revision) return evaluateTimeline(video.project, time);
  revision.evaluate ??= createResolvedTimelineEvaluator(
    video.project,
    resolveValidatedTimeline(video.project),
  );
  return revision.evaluate(time);
}

type AuthoredTrack = VideoDefinition['tracks'][number];
type AuthoredClip = AuthoredTrack['clips'][number];
type AuthoredTime = AuthoredClip['at'];
type FontStyle = {
  font?: string | undefined;
  embeddedFont?: string | null | undefined;
};
export type CompilationOptions = VideoAssetOptions & {
  preview?: boolean;
  audioMixEdit?: VideoMixEdit | undefined;
  musicSelection?: MusicSelection | undefined;
};

const epoch = '1970-01-01T00:00:00.000Z';

export interface CompiledVideo {
  readonly path: string;
  readonly build?: VideoBuild;
  /** A deeply frozen project snapshot. */
  readonly project: Project;
  readonly definition: ParsedVideoDefinition;
  readonly frameCount: number;
  readonly layoutAssertions?: ParsedVideoDefinition['layoutAssertions'];
  readonly recipes: readonly VideoRecipeInspection[];
  readonly audioMixEdit?: VideoMixEdit;
  forQuality(
    quality: RenderQuality,
    preview: boolean,
    signal?: AbortSignal,
    delivery?: boolean,
  ): Promise<CompiledVideo>;
  /** Media identity recorded before probing, keyed by the bound source path. */
  sourceIdentity(path: string): string | undefined;
  /** Original media binding before recipe processing. */
  originalSource(
    assetId: string,
  ): { path: string; identity: string } | undefined;
  readonly graphicInputs: readonly VideoInput[];
  graphicInputsFor(assetId: string): readonly VideoInput[];
  graphicSource(key: string): GraphicBundle | undefined;
  graphicScene(key: string): import('@opencut/shared').GraphicScene | undefined;
  resolveRender(): Promise<ExecutionPlan>;
}

export interface DefinitionSources {
  path: string;
  definition: ParsedVideoDefinition;
  graphics: CompiledGraphics;
}

export async function compileDefinition(
  sources: DefinitionSources,
  options: CompilationOptions,
  getBuild?: (steps: VideoBuild['processing']['steps']) => VideoBuild,
): Promise<CompiledVideo> {
  const { path, graphics } = sources;
  const {
    signal,
    preview = false,
    quality = preview ? 'fast' : 'quality',
    delivery = false,
  } = options;
  signal?.throwIfAborted();
  if (!renderQualities.includes(quality))
    throw new VideoDefinitionError(
      'Choose fast, quality, or maximum render quality.',
    );
  const definition = freeze(sources.definition);
  const audioMixEdit =
    options.audioMixEdit === undefined
      ? undefined
      : freeze(videoMixEditSchema.parse(options.audioMixEdit));
  const recipeSteps: VideoBuild['processing']['steps'][number][] = [];
  const { processing, probes = new Map() } = options;
  const authoredFiles = [
    ...Object.values(definition.assets ?? {})
      .filter((asset) => asset.kind !== 'graphic')
      .map(({ path }) => [path, 'media'] as const),
    ...Object.values(definition.fonts ?? {}).flatMap((font) =>
      'path' in font ? [[font.path, 'font'] as const] : [],
    ),
  ].map(([file, kind]) => [resolve(dirname(path), file), kind] as const);
  let pinnedSources = options.pinnedSources;
  let profileIdentities = new Map(
    authoredFiles.map(([file]) => {
      const source = pinnedSources?.get(file) ?? file;
      return [source, videoInputIdentity(source)];
    }),
  );
  const checkInputs = (quality: RenderQuality) => {
    for (const [file, identity] of profileIdentities) {
      assertSourceIdentity(
        file,
        identity,
        `input check for ${quality} compilation`,
      );
    }
  };
  const { project, assets, recipes, qualitySensitive, deliverySensitive } =
    await buildProject(sources, {
      ...options,
      quality,
      audioMixEdit,
      probes,
      ...(getBuild && {
        processing: {
          ...processing,
          onProgress(event: VideoProcessingProgress) {
            if (event.status === 'completed' || event.status === 'cache-hit') {
              const { assetId, step, key } = event;
              recipeSteps.push({ assetId, step, key });
            }
            processing?.onProgress?.(event);
          },
        },
      }),
    });
  if (
    (qualitySensitive || deliverySensitive) &&
    options.inputs &&
    !pinnedSources
  ) {
    checkInputs(quality);
    const snapshots = new Map<string, string>();
    for (const [file, kind] of authoredFiles)
      if (!snapshots.has(file))
        snapshots.set(file, await options.inputs.snapshotMedia(file, kind));
    checkInputs(quality);
    pinnedSources = snapshots;
    profileIdentities = new Map(
      [...snapshots.values()].map((file) => [file, videoInputIdentity(file)]),
    );
  }
  let renderPlan: BoundRenderPlan;
  try {
    const plan = planValidatedProjectRender(project);
    for (const clip of plan.visualClips) {
      if (!clip.sourceWindow || !clip.assetId) continue;
      const source = assets.get(clip.assetId)?.media?.metadata.video;
      if (source)
        resolveSourceWindow(
          orientedSource(source),
          clip.clipId,
          clip.sourceWindow,
        );
    }
    if (!preview) validateSubtitleBurnIn(plan.visualClips);
    renderPlan = bindRenderSources(plan, (id, props) => {
      const source = graphics.get(id);
      return source
        ? {
            path: source.path,
            graphic: graphicLayer(
              source,
              project.settings.frameRate,
              props,
              (assetId) => {
                const media = assets.get(assetId)?.media;
                if (!media?.metadata.video)
                  throw new VideoDefinitionError(
                    `Graphic '${id}' references '${assetId}', which has no timed video stream.`,
                  );
                return { path: media.metadata.path, identity: media.identity };
              },
            ),
          }
        : { path: assets.get(id)!.media!.metadata.path };
    });
  } catch (cause) {
    throw new VideoDefinitionError(errorMessage(cause), { cause });
  }
  signal?.throwIfAborted();
  const sourceMetadata = new Map<string, MediaMetadata>();
  const sourceIdentities = new Map<string, string>();
  for (const { media } of assets.values()) {
    if (!media) continue;
    const { metadata, identity } = media;
    sourceMetadata.set(metadata.path, freeze(metadata));
    sourceIdentities.set(metadata.path, identity);
  }
  const build = getBuild?.(
    recipeSteps.sort(
      (a, b) => a.assetId.localeCompare(b.assetId) || a.step - b.step,
    ),
  );
  const bundles = new Map(
    [...graphics.values()].map(({ bundle }) => [bundle.key, freeze(bundle)]),
  );
  const scenes = new Map(
    [...graphics.values()].flatMap(({ bundle, scene }) =>
      scene ? [[bundle.key, freeze(scene)] as const] : [],
    ),
  );
  const stages = definition.audioProcessing?.stages ?? [];
  const routed = new Set<string>();
  const stemIds = new Set<string>();
  const sourceHashes = new Map<string, string>();
  for (const [position, stage] of stages.entries()) {
    if (stage.type !== 'stems') continue;
    const clip = renderPlan.audioClips.find(
      (item) => item.clipId === stage.scope.id,
    );
    if (stage.enabled === false) {
      if (
        clip &&
        stages.some(
          (item) => item.scope.kind === 'stem' && item.enabled !== false,
        )
      ) {
        const original = sourceIdentities.get(clip.path);
        if (!original)
          throw new VideoDefinitionError(
            'MISSING_ASSET: Expected an original stem source.',
          );
        assertSourceIdentity(clip.path, original, 'bypassed stem source');
        const digest =
          sourceHashes.get(clip.path) ??
          (await fingerprintSourceFile(clip.path, signal)).sha256;
        assertSourceIdentity(clip.path, original, 'bypassed stem source');
        sourceHashes.set(clip.path, digest);
        for (const id of possibleStemIds(digest)) stemIds.add(id);
      }
      continue;
    }
    if (!clip)
      throw new VideoDefinitionError(
        `Missing audio route for '${stage.scope.id}'.`,
      );
    if (routed.has(clip.clipId))
      throw new VideoDefinitionError(
        `DUPLICATE_ROUTE: Multiple replacements for '${clip.clipId}'.`,
      );
    routed.add(clip.clipId);
    if (
      stages
        .slice(0, position)
        .some(
          (item) =>
            item.enabled !== false &&
            item.scope.kind === 'clip' &&
            item.scope.id === clip.clipId,
        )
    )
      throw new VideoDefinitionError(
        'Place the stems stage before clip processing.',
      );
    const manifest = resolve(dirname(path), stage.settings.manifest);
    const files = [
      manifest,
      resolve(dirname(manifest), 'voice.wav'),
      resolve(dirname(manifest), 'accompaniment.wav'),
    ];
    for (const file of files) {
      const identity = videoInputIdentity(file);
      if (identity === null)
        throw new VideoDefinitionError(
          `MISSING_ASSET: Cannot identify stem input '${file}'.`,
        );
      if (sourceIdentities.has(file) && sourceIdentities.get(file) !== identity)
        throw new VideoDefinitionError(
          'STALE_INPUT: A stem input changed during compilation.',
        );
      sourceIdentities.set(file, identity);
    }
    const original = sourceIdentities.get(clip.path);
    const audio = sourceMetadata.get(clip.path)?.audio;
    if (!original || !audio)
      throw new VideoDefinitionError(
        'MISSING_ASSET: Expected an original audio stream.',
      );
    assertSourceIdentity(clip.path, original, 'stem source verification');
    const digest =
      sourceHashes.get(clip.path) ??
      (await fingerprintSourceFile(clip.path, signal)).sha256;
    sourceHashes.set(clip.path, digest);
    const asset = await verifyStemManifest(
      manifest,
      stage.settings.manifestId,
      digest,
      signal,
    );
    if (
      asset.streamIndex !== audio.index ||
      asset.channels !== audio.channels ||
      asset.sampleRateHz !== audio.sampleRate
    )
      throw new VideoDefinitionError(
        'STALE_INPUT: Stem stream or layout differs from the original.',
      );
    for (const file of [...files, clip.path])
      assertSourceIdentity(
        file,
        sourceIdentities.get(file)!,
        'stem verification',
      );
    const inputs = asset.stems.map((stem) => {
      if (
        stages.some((item) => item.id === stem.id) ||
        project.clips.some((item) => item.id === stem.id) ||
        project.tracks.some((item) => item.id === stem.id) ||
        project.assets.some((item) => item.id === stem.id)
      )
        throw new VideoDefinitionError(`Duplicate audio entity '${stem.id}'.`);
      stemIds.add(stem.id);
      const effects = stages.flatMap<import('./audio.js').AudioEffect>(
        (item, index) => {
          if (
            item.type === 'stems' ||
            item.type === 'master' ||
            item.type === 'vocal-mix' ||
            item.scope.kind !== 'stem' ||
            item.scope.id !== stem.id ||
            item.enabled === false
          )
            return [];
          if (item.type === 'denoise' && stem.role !== 'voice')
            throw new VideoDefinitionError(
              `UNSUPPORTED: Denoise '${item.id}' requires a voice stem.`,
            );
          if (
            index < position ||
            stages
              .slice(position + 1, index)
              .some(
                (prior) =>
                  prior.enabled !== false &&
                  prior.scope.kind === 'clip' &&
                  prior.scope.id === clip.clipId,
              )
          )
            throw new VideoDefinitionError(
              'Place stem effects after separation and before clip processing.',
            );
          if (item.type === 'pitch') {
            if (stem.role !== 'voice')
              throw new VideoDefinitionError(
                `UNSUPPORTED: Pitch '${item.id}' requires a voice stem.`,
              );
            return [{ ...item.settings, type: 'pitch', id: item.id }];
          }
          if (item.type === 'tone')
            return [{ ...item.settings, type: 'tone', id: item.id }];
          if (item.type === 'level')
            return [{ ...item.settings, type: 'level', id: item.id }];
          if (item.type === 'echo-reduction')
            return [{ ...item.settings, type: 'echo-reduction', id: item.id }];
          if (item.type === 'dereverb')
            return [{ ...item.settings, type: 'dereverb', id: item.id }];
          if (item.type === 'declip')
            return [{ ...item.settings, type: 'declip', id: item.id }];
          if (item.type === 'denoise')
            return [{ ...item.settings, type: 'denoise', id: item.id }];
          return [{ ...item.settings, id: item.id }];
        },
      );
      if (effects.length > 12)
        throw new VideoDefinitionError('A stem supports at most 12 effects.');
      return {
        id: stem.id,
        role: stem.role,
        path: resolve(dirname(manifest), stem.path),
        sha256: stem.sha256,
        gainDb:
          (stem.role === 'voice'
            ? stage.settings.voiceGainDb
            : stage.settings.accompanimentGainDb) ?? 0,
        effects,
      };
    });
    const target: NonNullable<
      import('@opencut/media').VideoTimelineOptions['audioClips']
    >[number] = clip;
    target.stemRoute = {
      manifest,
      manifestId: asset.manifestId,
      mode: stage.settings.mode ?? 'both',
      inputs,
    };
    // An active vocal mix checks overlap on the aligned sample clock below.
    if (
      stages.some(
        (item) =>
          item.type === 'vocal-mix' &&
          item.enabled !== false &&
          item.settings.routes.some((route) => route.enabled !== false),
      )
    )
      continue;
    for (const other of renderPlan.audioClips) {
      if (
        other === clip ||
        other.muted ||
        clip.muted ||
        other.volume === 0 ||
        clip.volume === 0 ||
        other.timelineStartFrame >= clip.timelineStartFrame + clip.frameCount ||
        clip.timelineStartFrame >= other.timelineStartFrame + other.frameCount
      )
        continue;
      if (
        sourceIdentities.get(other.path) === original ||
        inputs.some(
          (input) =>
            sourceIdentities.get(input.path) ===
            sourceIdentities.get(other.path),
        )
      )
        throw new VideoDefinitionError(
          `DUPLICATE_ROUTE: '${other.clipId}' overlaps the replacement for '${clip.clipId}'.`,
        );
    }
  }
  for (const stage of stages) {
    if (
      stage.scope.kind === 'stem' &&
      stage.enabled !== false &&
      !stemIds.has(stage.scope.id)
    )
      throw new VideoDefinitionError(`Unknown stem '${stage.scope.id}'.`);
  }
  const mixes = stages.filter(
    (stage) => stage.type === 'vocal-mix' && stage.enabled !== false,
  );
  if (mixes.length > 1)
    throw new VideoDefinitionError(
      'DUPLICATE_ROUTE: Only one vocal mix can own the timeline.',
    );
  const mix = mixes[0];
  if (mix?.type === 'vocal-mix') {
    type Clip = NonNullable<
      import('@opencut/media').VideoTimelineOptions['audioClips']
    >[number];
    const clips: readonly Clip[] = renderPlan.audioClips;
    const buses = project.tracks.flatMap((track) =>
      track.audioBus ? [track.audioBus] : [],
    );
    const paths: VocalPath[] = [];
    const occurrences: Clip[] = [];
    for (const clip of clips) {
      const audio = sourceMetadata.get(clip.path)?.audio;
      if (!audio) continue;
      const replacement = clip.stemRoute;
      const selected = replacement
        ? replacement.inputs.filter(
            (input) =>
              replacement.mode === 'both' || input.role === replacement.mode,
          )
        : [undefined];
      const clipPitchCount = (clip.effects ?? []).filter(
        (effect) => effect.type === 'pitch' && effect.enabled !== false,
      ).length;
      for (const input of selected) {
        const stemPitchCount = (input?.effects ?? []).filter(
          (effect) => effect.type === 'pitch' && effect.enabled !== false,
        ).length;
        if (clipPitchCount + stemPitchCount > 1)
          throw new VideoDefinitionError(
            `TARGET_CONFLICT: Multiple active pitch processors on '${input?.id ?? clip.clipId}'. Bypass one before mixing.`,
          );
        paths.push({
          clipId: clip.clipId,
          trackId:
            clip.trackId ??
            project.clips.find((item) => item.id === clip.clipId)!.trackId,
          channels: audio.channels ?? 0,
          stemId: input?.id,
          busId: clip.audioBus?.id,
          automatic: Boolean(
            project.professionalMix &&
            project.professionalMix.enabled !== false,
          ),
        });
        occurrences.push(clip);
      }
    }
    const plan = resolveVocalRoutes(
      mix.settings.routes,
      paths,
      buses,
      mix.settings.headroomDb,
    );
    const active = plan.routes.filter((route) => route.enabled);
    if (active.length) {
      const rate = project.settings.frameRate;
      const at = (frame: number) =>
        Math.round((frame * 48000 * rate.denominator) / rate.numerator);
      const shifts = new Map(
        active.flatMap((route) =>
          route.inputs.map(
            (input) => [input.pathIndex, route.offsetSamples] as const,
          ),
        ),
      );
      const spans = occurrences.map((clip, index) => {
        const shift = shifts.get(index) ?? 0;
        const start = at(clip.timelineStartFrame) + shift,
          end = at(clip.timelineStartFrame + clip.frameCount) + shift;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end))
          throw new VideoDefinitionError(
            'INVALID_REQUEST: Unsafe aligned sample position.',
          );
        return {
          clip,
          stemId: paths[index]!.stemId,
          start: Math.max(0, start),
          end: Math.min(at(renderPlan.frameCount), end),
        };
      });
      // A copied original or stem can have a different file identity. Compare
      // its verified content only when the aligned intervals actually overlap.
      const contentDigest = async (file: string) => {
        const identity = sourceIdentities.get(file);
        if (!identity)
          throw new VideoDefinitionError(
            'MISSING_ASSET: Cannot identify vocal mix input.',
          );
        assertSourceIdentity(file, identity, 'vocal mix ownership');
        const hash =
          sourceHashes.get(file) ??
          (await fingerprintSourceFile(file, signal)).sha256;
        assertSourceIdentity(file, identity, 'vocal mix ownership');
        sourceHashes.set(file, hash);
        return hash;
      };
      for (const span of spans) {
        const { clip, start, end } = span;
        if (!clip.stemRoute || clip.muted || !clip.volume || start >= end)
          continue;
        const original = await contentDigest(clip.path);
        const replacement = clip.stemRoute;
        const components = replacement.inputs.filter(
          (input) => input.id === span.stemId,
        );
        const identities = new Set(components.map((input) => input.sha256));
        for (const other of spans) {
          if (
            other.clip === clip ||
            other.clip.muted ||
            !other.clip.volume ||
            other.start >= other.end ||
            other.start >= end ||
            other.end <= start
          )
            continue;
          const otherOriginal = await contentDigest(other.clip.path);
          const otherReplacement = other.clip.stemRoute;
          const duplicate = otherReplacement
            ? otherReplacement.inputs.some(
                (input) =>
                  input.id === other.stemId &&
                  (identities.has(input.sha256) ||
                    input.sha256 === original ||
                    (otherOriginal === original &&
                      components.some(
                        (component) => component.role === input.role,
                      ))),
              )
            : otherOriginal === original || identities.has(otherOriginal);
          if (duplicate)
            throw new VideoDefinitionError(
              `DUPLICATE_ROUTE: '${other.clip.clipId}' overlaps replacement '${clip.clipId}' after alignment.`,
            );
        }
      }
      for (const clip of clips) {
        clip.trackId ??= project.clips.find(
          (item) => item.id === clip.clipId,
        )!.trackId;
        clip.vocalMix = {
          stageId: mix.id,
          routes: plan.routes,
          buses,
          headroomDb: plan.headroomDb,
          ducking: mix.settings.ducking,
        };
      }
    }
  }
  const deliveryStage = stages.find(
    (stage) => stage.type === 'master' && stage.enabled !== false,
  );
  if (deliveryStage?.type === 'master') {
    if (
      project.professionalMix &&
      project.professionalMix.enabled !== false &&
      project.professionalMix.delivery !== undefined
    )
      throw new VideoDefinitionError(
        'DUPLICATE_MASTER: Remove explicit professional mix delivery or bypass the master stage.',
      );
    if (!renderPlan.audioClips.length)
      throw new VideoDefinitionError(
        'UNMEASURABLE: Mastering requires an audio timeline.',
      );
    const deliveryMaster = effectiveMaster(deliveryStage.settings);
    for (const clip of renderPlan.audioClips)
      Object.assign(clip, { deliveryMaster });
  }
  const executionPlan = freeze({ ...renderPlan, sourceMetadata });
  const compiled: CompiledVideo = Object.freeze({
    graphicScene: (key: string) => scenes.get(key),
    graphicInputsFor: (id: string) => graphics.get(id)?.inputs.slice() ?? [],
    graphicInputs: freeze(
      [...graphics.values()].flatMap(({ inputs }) => inputs),
    ),
    graphicSource: (key: string) => bundles.get(key),
    path,
    ...(build && { build: freeze(build) }),
    project: freeze(project),
    definition,
    ...(audioMixEdit && { audioMixEdit }),
    frameCount: renderPlan.frameCount,
    ...(definition.layoutAssertions?.length && {
      layoutAssertions: definition.layoutAssertions,
    }),
    recipes: freeze(recipes),
    async forQuality(
      next: RenderQuality,
      preview: boolean,
      signal?: AbortSignal,
      nextDelivery = false,
    ) {
      signal?.throwIfAborted();
      if (!renderQualities.includes(next))
        throw new VideoDefinitionError(
          'Choose fast, quality, or maximum render quality.',
        );
      const qualityChanged =
        qualitySensitive && (next === 'fast') !== (quality === 'fast');
      if (!qualityChanged && (!deliverySensitive || nextDelivery === delivery))
        return compiled;
      checkInputs(next);
      return checkpointQualityCompilation(
        compiled,
        definition,
        next,
        preview,
        nextDelivery,
        signal,
        async (recovery) => {
          const rebuilt = await compileDefinition(
            sources,
            {
              quality: next,
              preview,
              delivery: nextDelivery,
              signal,
              processing,
              probes,
              pinnedSources,
              audioMixEdit,
              musicSelection: options.musicSelection,
              ...(recovery && { recovery }),
            },
            getBuild,
          );
          checkInputs(next);
          return rebuilt;
        },
      );
    },
    sourceIdentity: (path: string) =>
      sourceIdentities.get(path) ?? profileIdentities.get(path) ?? undefined,
    originalSource(assetId: string) {
      const asset = assets.get(assetId);
      const source = asset?.original ?? asset?.media;
      if (source)
        return { path: source.metadata.path, identity: source.identity };
    },
    async resolveRender() {
      return structuredClone(executionPlan);
    },
  });
  // A watched revision deliberately keeps working with its private bindings
  // after a save. Foreground revisions also retain the authored aliases.
  const sourceAliases: SourceAlias[] = [];
  if (!options.inputs && !options.pinnedSources) {
    for (const { id, file } of project.assets) {
      const boundPath = assets.get(id)?.media?.metadata.path;
      const authored = resolve(dirname(path), file.path);
      const identity = profileIdentities.get(authored);
      if (boundPath && authored !== boundPath && identity)
        sourceAliases.push({ path: authored, boundPath, identity });
    }
  }
  revisions.set(compiled, {
    plan: executionPlan,
    sourceAliases: freeze(sourceAliases),
  });
  return compiled;
}

async function buildAuthoredTimeline(
  { path, definition }: Pick<DefinitionSources, 'path' | 'definition'>,
  options: CompilationOptions,
  metadataOnly = false,
) {
  const { signal, inputs, audioMixEdit } = options;
  const {
    canvas,
    assets = {},
    tracks,
    name = 'Untitled video',
    id = stableId('video', name),
    createdAt = epoch,
    updatedAt = createdAt,
    transitions,
    markers,
  } = definition;
  const professionalMix = audioMixEdit
    ? audioMixEdit.mix
    : definition.professionalMix;
  const selection =
    options.musicSelection &&
    musicSelectionSchema.parse(options.musicSelection);
  if (selection && !definition.musicComparison)
    throw new VideoDefinitionError(
      'Declare music candidates before selecting one.',
    );
  const musicComparison = definition.musicComparison && {
    ...definition.musicComparison,
    selected: selection?.candidate ?? definition.musicComparison.selected,
    matchLoudness:
      selection?.matchLoudness ?? definition.musicComparison.matchLoudness,
  };
  if (
    musicComparison &&
    !musicComparison.candidates.some(
      ({ trackId }) => trackId === musicComparison.selected,
    )
  )
    throw new VideoDefinitionError(
      `Unknown music candidate '${musicComparison.selected}'.`,
    );
  const { frameRate: authoredRate, ...settings } = canvas;
  const frameRate = authoredFrameRate(authoredRate);
  const project: Project = {
    metadata: { name, id, createdAt, updatedAt },
    settings: { ...settings, frameRate },
    assets: [],
    tracks: [],
    clips: [],
    transitions,
    markers,
    ...(definition.visualGroups && { visualGroups: definition.visualGroups }),
    ...(professionalMix && { professionalMix }),
    ...(musicComparison && { musicComparison }),
  };

  const resolveFont = metadataOnly
    ? async <Style extends FontStyle>(
        { font, ...style }: Style,
        location: string,
      ) => {
        if (font !== undefined && !Object.hasOwn(definition.fonts ?? {}, font))
          throw new VideoDefinitionError(
            `${location}.font: Unknown font '${font}'.`,
          );
        return style;
      }
    : await loadFonts(
        path,
        definition.fonts,
        signal,
        inputs?.record,
        options.pinnedSources,
      );
  const { subtitles } = definition;
  if (subtitles) {
    const cues = [];
    for (const [index, { style, ...cue }] of subtitles.cues.entries())
      cues.push({
        ...cue,
        ...(style && {
          style: await resolveFont(style, `subtitles.cues.${index}.style`),
        }),
      });
    project.subtitles = {
      style: await resolveFont(subtitles.style, 'subtitles.style'),
      cues,
    };
  }

  const resolveTrackId = trackIdResolver();
  const clipLocations: string[] = [];
  if (definition.audioProcessing) {
    const targets = new Set<string>();
    const occupied = new Set<string>([id, ...Object.keys(assets)]);
    for (const track of tracks) {
      if (track.id) occupied.add(track.id);
      if ('audioBus' in track && track.audioBus) {
        occupied.add(track.audioBus.id);
        for (const effect of track.audioBus.effects)
          if (effect.id) occupied.add(effect.id);
      }
      for (const item of track.clips) {
        if (item.id) occupied.add(item.id);
        if ('effects' in item)
          for (const effect of item.effects ?? [])
            if (effect.id) occupied.add(effect.id);
        if (!item.id || !('asset' in item)) continue;
        const asset = assets[item.asset];
        if (asset && (asset.kind === 'audio' || asset.kind === 'video'))
          targets.add(item.id);
      }
    }
    for (const stage of definition.audioProcessing.stages) {
      if (occupied.has(stage.id))
        throw new VideoDefinitionError(
          `Audio stage ID '${stage.id}' is already in use.`,
        );
      if (stage.scope.kind === 'clip' && !targets.has(stage.scope.id))
        throw new VideoDefinitionError(
          `Unknown audio clip '${stage.scope.id}'. Use an explicit clip ID.`,
        );
      occupied.add(stage.id);
    }
  }
  for (const [trackIndex, track] of tracks.entries()) {
    const {
      id: trackId = resolveTrackId(track),
      name,
      type,
      clips,
      ...properties
    } = track;
    const roles = audioMixEdit?.roles;
    const role =
      roles && Object.hasOwn(roles, trackId) ? roles[trackId] : undefined;
    if (role && type !== 'audio' && type !== 'video')
      throw new VideoDefinitionError(
        `Track '${trackId}' does not support audio routing.`,
      );
    project.tracks.push({
      ...properties,
      ...(role && { audioRole: role }),
      id: trackId,
      name: name ?? type,
      type: type === 'audio' ? 'audio' : 'video',
    });
    for (const [clipIndex, authoredClip] of clips.entries()) {
      const clip = appendAudioStages(authoredClip, definition.audioProcessing);
      const location = `tracks.${trackIndex}.clips.${clipIndex}`;
      const asset =
        'asset' in clip && Object.hasOwn(assets, clip.asset)
          ? assets[clip.asset]
          : undefined;
      if (
        'props' in clip &&
        clip.props !== undefined &&
        (asset?.kind !== 'graphic' ||
          !['react', 'template', 'provider'].includes(asset.renderer))
      )
        throw new VideoDefinitionError(
          `${location}.props: Only React graphics, providers and templates accept placement props.`,
        );
      if (
        asset?.kind === 'graphic' &&
        asset.renderer === 'react' &&
        asset.animation
      ) {
        if (clip.speed && clip.speed.numerator !== clip.speed.denominator)
          throw new VideoDefinitionError(
            `${location}.speed: Anime.js compositions support normal speed only.`,
          );
        try {
          graphicFrameIndex(clip.at, frameRate);
          graphicFrameIndex(clip.sourceIn ?? 0, frameRate);
          if (clip.sourceOut !== undefined)
            graphicFrameIndex(clip.sourceOut, frameRate);
        } catch (cause) {
          throw definitionLoadError(location, cause);
        }
      }
      if (
        asset?.kind === 'graphic' &&
        (type !== 'video' ||
          clip.gainKeys ||
          clip.effects?.length ||
          clip.detachedAudio)
      )
        throw new VideoDefinitionError(
          `${location}: Graphics require a video track and have no audio stream.`,
        );
      if (
        'asset' in clip &&
        (!asset ||
          (type === 'audio' && asset.kind === 'image') ||
          (type === 'video' && asset.kind === 'audio') ||
          (type === 'image' && asset.kind !== 'image'))
      )
        throw new VideoDefinitionError(
          `${location}.asset: Expected a named ${type} asset compatible with the track; received '${clip.asset}'.`,
        );
      clipLocations.push(location);
      project.clips.push(
        await compileClip(
          clip,
          frameRate,
          trackId,
          location,
          resolveFont,
          'text' in clip || isStillAsset(asset),
        ),
      );
    }
  }

  for (const id of Object.keys(audioMixEdit?.roles ?? {}))
    if (!project.tracks.some((track) => track.id === id))
      throw new VideoDefinitionError(`Unknown audio track '${id}'.`);
  if (definition.timing)
    project.timing = resolveTiming(definition.timing).timing;
  return { project, clipLocations };
}

function validateAuthoredTimeline(
  project: Project,
  clipLocations: string[],
  validate = validateProject,
) {
  const validated = validate(project);
  if (!validated.success)
    throw new VideoDefinitionError(
      validated.error.issues
        .map(
          ({ path, message }) =>
            `${path.replace(/^\/clips\/(\d+)/, (_, index: string) => clipLocations[Number(index)]!)}: ${message}`,
        )
        .join('\n'),
      { cause: validated.error },
    );
  return validated.project;
}

export async function compileDeclaredTimeline(
  sources: Pick<DefinitionSources, 'path' | 'definition'>,
  options: CompilationOptions,
) {
  const { project, clipLocations } = await buildAuthoredTimeline(
    sources,
    options,
    true,
  );
  const assets = Object.entries(sources.definition.assets ?? {}).map(
    ([id, source]): MediaAsset => {
      if (source.kind === 'graphic')
        return describeGraphicAsset(
          id,
          source,
          sources.path,
          project.settings.frameRate,
        );
      const kind = source.freezeFrame ? 'image' : source.kind;
      return {
        id,
        name: source.name ?? id,
        file: {
          type: 'relative',
          path: source.path ?? basename(sources.path),
        },
        mediaTypes:
          kind === 'video'
            ? ['video', 'audio']
            : [kind === 'audio' ? 'audio' : 'video'],
        ...(source.freezeFrame && { freezeFrame: source.freezeFrame }),
        ...(kind === 'image' && {
          metadata: {
            kind,
            formatName: null,
            durationSeconds: null,
            width: null,
            height: null,
            videoCodec: null,
            audioCodec: null,
            frameRate: null,
            frameRateRatio: null,
            hasAudio: false,
          },
        }),
      };
    },
  );
  return validateAuthoredTimeline(
    { ...project, assets },
    clipLocations,
    validateDeclaredProject,
  );
}

async function buildProject(
  sources: DefinitionSources,
  options: CompilationOptions,
) {
  const {
    path,
    graphics,
    definition: { assets = {} },
  } = sources;
  const { project, clipLocations } = await buildAuthoredTimeline(
    sources,
    options,
  );
  const mediaAssets = Object.fromEntries(
    Object.entries(assets).flatMap(([id, asset]) =>
      asset.kind === 'graphic' ? [] : ([[id, asset]] as const),
    ),
  );
  const clipAssets = new Set(
    project.clips.flatMap(({ assetId }) => (assetId ? [assetId] : [])),
  );
  for (const [id, graphic] of graphics)
    for (const { asset } of Object.values(graphic.react?.mediaFrames ?? {})) {
      if (mediaAssets[asset]?.kind !== 'video')
        throw new VideoDefinitionError(
          `Graphic '${id}' requires a non-graphic video asset for media-frame reference '${asset}'.`,
        );
      clipAssets.add(asset);
    }
  const compiled = await compileVideoAssets(
    dirname(path),
    mediaAssets,
    clipAssets,
    authoredAssetClipIds(sources.definition),
    options,
  );
  for (const [id, graphic] of graphics)
    compiled.assets.set(id, { asset: graphic.asset });
  project.assets = [...compiled.assets.values()].map(({ asset }) => asset);

  const validated = validateAuthoredTimeline(project, clipLocations);
  validateSourceBounds(validated, compiled.assets, clipLocations);
  return { project: validated, ...compiled };
}

function validateSourceBounds(
  project: Project,
  assets: ReadonlyMap<string, CompiledVideoAsset>,
  clipLocations: readonly string[],
) {
  const trackTypes = new Map(project.tracks.map(({ id, type }) => [id, type]));
  for (const [index, clip] of project.clips.entries()) {
    if (clip.assetId === undefined) continue;
    const { media, asset } = assets.get(clip.assetId)!;
    if (asset.metadata?.kind === 'image' || asset.metadata?.kind === 'graphic')
      continue;
    const source = media!.metadata;
    const audio = trackTypes.get(clip.trackId) === 'audio';
    if (audio && !source.audio)
      throw new VideoDefinitionError(
        `${clipLocations[index]}.asset: '${clip.assetId}' has no audio stream.`,
      );
    if (clip.detachedAudio) continue;
    const duration = audio
      ? audioSourceDuration(source)
      : videoSourceDuration(source);
    if (
      !(duration !== null && duration > 0) ||
      exceedsSourceDuration(clip.sourceOut, duration)
    )
      throw new VideoDefinitionError(
        `${clipLocations[index]}.sourceOut: Out point exceeds the duration of '${clip.assetId}' or its duration is unknown.`,
      );
  }
}

async function loadFonts(
  path: string,
  definitions: VideoDefinition['fonts'],
  signal?: AbortSignal,
  record?: RecordVideoInput,
  pinnedSources?: ReadonlyMap<string, string>,
) {
  const fonts = new Map<string, string>();
  const verifiedFonts = new Set<string>();
  async function verifyFont(data: string, location: string) {
    if (verifiedFonts.has(data)) return;
    try {
      await validateEmbeddedFont(Buffer.from(data, 'base64'));
      verifiedFonts.add(data);
    } catch (cause) {
      throw definitionLoadError(location, cause);
    }
  }
  for (const [id, font] of Object.entries(definitions ?? {})) {
    signal?.throwIfAborted();
    if ('data' in font) {
      await verifyFont(font.data, `fonts.${id}.data`);
      fonts.set(id, font.data);
    } else {
      try {
        const file = resolve(dirname(path), font.path);
        record?.(identifyVideoInput(file, 'font'));
        const data = await readEmbeddedFont(pinnedSources?.get(file) ?? file);
        verifiedFonts.add(data);
        fonts.set(id, data);
      } catch (cause) {
        signal?.throwIfAborted();
        throw definitionLoadError(`fonts.${id}.path`, cause);
      }
    }
  }
  return async <Style extends FontStyle>(style: Style, location: string) => {
    const { font, ...properties } = style;
    if (font === undefined) {
      if (style.embeddedFont)
        await verifyFont(style.embeddedFont, `${location}.embeddedFont`);
      return properties;
    }
    const embeddedFont = fonts.get(font);
    if (embeddedFont === undefined)
      throw new VideoDefinitionError(
        `${location}.font: Unknown font '${font}'.`,
      );
    return { ...properties, embeddedFont };
  };
}

/** Resolve IDs in authoring order, counting only identical anonymous tracks. */
export function trackIdResolver() {
  const occurrences = new Map<string, number>();
  return (track: AuthoredTrack) => {
    if (track.id !== undefined) return track.id;
    const key = stableId('track', track);
    const count = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, count);
    return count === 1 ? key : `${key}-${count}`;
  };
}

export function describeAuthoredClips(
  definition: ParsedVideoDefinition,
  rate: FrameRate,
) {
  const resolveTrackId = trackIdResolver();
  const time = (value: AuthoredTime) =>
    typeof value === 'number' ? frameTime(value, rate) : value;
  return definition.tracks.flatMap((track) => {
    const trackId = resolveTrackId(track);
    if (track.type === 'audio') return [];
    return track.clips.map((clip) => {
      const start = time(clip.at);
      if (clip.duration === undefined && clip.sourceOut === undefined)
        throw new VideoDefinitionError(
          'Clip must specify duration or sourceOut.',
        );
      return {
        id: clip.id ?? clipIdAt(trackId, start),
        start,
        end: clipTimelineEnd({
          timelineStart: start,
          sourceIn: time(clip.sourceIn ?? 0),
          sourceOut: time(clip.sourceOut ?? clip.duration!),
          speed: clip.speed,
        }),
      };
    });
  });
}

export function clipIdAt(trackId: string, start: RationalTime) {
  return stableId('clip', trackId, reduce(start));
}

export function authoredAssetClipIds(definition: ParsedVideoDefinition) {
  const result = new Map<string, string[]>();
  const resolveTrackId = trackIdResolver();
  const rate = authoredFrameRate(definition.canvas.frameRate);
  for (const track of definition.tracks) {
    const trackId = resolveTrackId(track);
    for (const clip of track.clips) {
      if (!('asset' in clip)) continue;
      const ids = result.get(clip.asset) ?? [];
      const start =
        typeof clip.at === 'number' ? frameTime(clip.at, rate) : clip.at;
      ids.push(clip.id ?? clipIdAt(trackId, start));
      result.set(clip.asset, ids);
    }
  }
  return result;
}

async function compileClip(
  clip: AuthoredClip,
  frameRate: FrameRate,
  trackId: string,
  location: string,
  resolveFont: Awaited<ReturnType<typeof loadFonts>>,
  still: boolean,
): Promise<TimelineClip> {
  const time = (value: AuthoredTime, field: string) => {
    if (typeof value !== 'number') return value;
    try {
      return frameTime(value, frameRate);
    } catch (cause) {
      throw new VideoDefinitionError(
        `${location}.${field}: Frame position exceeds the supported rational time range.`,
        { cause },
      );
    }
  };
  const {
    id,
    at,
    sourceIn,
    sourceOut,
    duration,
    fadeIn,
    fadeOut,
    ...properties
  } = clip;
  if (
    (sourceOut === undefined) === (duration === undefined) ||
    (duration !== undefined && (!still || sourceIn !== undefined))
  )
    throw new VideoDefinitionError(
      `${location}: Specify sourceOut with optional sourceIn, or duration alone for an image or text clip.`,
    );
  if (still && (clip.speed || clip.gainKeys || clip.effects?.length))
    throw new VideoDefinitionError(
      `${location}: Playback speed, audio effects and volume keyframes require timed media.`,
    );
  const timelineStart = time(at, 'at');
  const fade = (value: typeof fadeIn, field: string) =>
    typeof value === 'number' ? { duration: time(value, field) } : value;
  const timing = {
    id: id ?? clipIdAt(trackId, timelineStart),
    trackId,
    timelineStart,
    sourceIn: time(sourceIn ?? 0, 'sourceIn'),
    sourceOut: time(
      sourceOut ?? duration!,
      sourceOut === undefined ? 'duration' : 'sourceOut',
    ),
    fadeIn: fade(fadeIn, 'fadeIn'),
    fadeOut: fade(fadeOut, 'fadeOut'),
  };
  if ('asset' in properties) {
    const { asset, ...media } = properties;
    if ('props' in media) {
      const { props, ...visual } = media;
      return {
        ...visual,
        ...timing,
        assetId: asset,
        ...(props && { graphicProps: props }),
      };
    }
    return { ...media, ...timing, assetId: asset };
  }
  const { text, ...title } = properties;
  return {
    ...title,
    ...timing,
    text: await resolveFont(text, `${location}.text`),
  };
}
