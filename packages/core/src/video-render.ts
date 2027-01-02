import { sourceDelivery, type SourceMatch } from './source-delivery.js';
import { videoResolutionReport } from './video-resolution.js';
import { beautyReports } from './video-recipe.js';
import { stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import * as Media from '@opencut/media';
import type { RenderControls } from '@opencut/media';
import { authoredInputs, checkpointRender } from './video-build.js';
import { withProjectCacheUse } from './studio-storage.js';
import { projectCache } from './studio.js';
import { withRenderSources } from './render-sources.js';
import { compiledExecutionPlan, type CompiledVideo } from './video-compiler.js';
import type { VerifiedAudioSource } from './video-audio-reuse.js';
import type { VideoProcessingOptions } from './video-processing.js';
import { compileVideo } from './video-files.js';
import type { VideoBuild, VideoCompileOptions } from './video-files.js';
import { isInterpolationStep } from './video-recipe-schema.js';
import type { VideoMixEdit } from '@opencut/shared';
import { openAudioMixCache } from './video-audio-mix.js';
import { openPictureCache } from './video-picture-cache.js';
import { describeMusicComparison } from './music-comparison.js';
import { inspectVideoLayout, VideoLayoutError } from './video-layout.js';
import {
  inspectVideoSourceCoverage,
  SourceCoverageError,
} from './video-source-coverage.js';
import {
  describeRevisionPlan,
  revisionRenderSettings,
} from './video-revision.js';
import type { RevisionEvidence } from './video-revision.js';
import { fingerprintFile, ifPresent } from './video-integrity.js';
import type { FileFingerprint } from './video-integrity.js';
import type { PublishVideoDelivery } from './video-render-report.js';
import type { VideoTimelineOptions, VideoTimelineResult } from '@opencut/media';

export type VideoRenderOptions = Omit<
  RenderControls,
  'range' | 'maxDimension'
> & {
  sourceMatch?: SourceMatch;
  burnSubtitles?: boolean;
  pictureCacheDirectory?: string | undefined;
  pictureVersion?: string | undefined;
  audioMixCacheDirectory?: string | undefined;
  audioMixEdit?: VideoCompileOptions['audioMixEdit'];
  processing?: VideoProcessingOptions | undefined;
  params?: VideoCompileOptions['params'];
  musicSelection?: VideoCompileOptions['musicSelection'];
  revisionEvidence?: boolean | 'best-effort' | undefined;
  publishOutput?: PublishVideoDelivery | undefined;
  pictureFrom?: VideoTimelineOptions['pictureFrom'] | undefined;
  audioFrom?: VerifiedAudioSource | undefined;
};

export type CompiledVideoRenderOptions = Omit<
  VideoRenderOptions,
  'processing' | 'params' | 'audioMixEdit' | 'musicSelection'
>;
export type VideoRenderConfiguration = Omit<
  RenderControls,
  'onProgress' | 'signal' | 'overwrite'
> &
  Pick<CompiledVideoRenderOptions, 'burnSubtitles' | 'pictureVersion'> & {
    audioReuse?: { mode: 'copy'; approvedMaster: string };
    audioMixEdit?: VideoMixEdit;
    musicSelection?: { candidate: string; matchLoudness: boolean };
  };
export interface VideoRenderBuild extends VideoBuild {
  readonly version: 1;
  readonly render: Readonly<VideoRenderConfiguration>;
}

export async function protectRenderInputs(
  video: CompiledVideo,
  output: string,
  boundSources: Iterable<string>,
  signal?: AbortSignal,
) {
  const destination = await ifPresent(stat(resolve(output)));
  if (!destination) return;
  for (const path of new Set([
    ...boundSources,
    ...authoredInputs(video),
    ...video.graphicInputs.map(({ path }) => path),
    video.path,
    ...video.project.assets.map(({ file }) =>
      resolve(dirname(video.path), file.path),
    ),
  ])) {
    signal?.throwIfAborted();
    const source = await ifPresent(stat(path));
    if (source?.dev === destination.dev && source.ino === destination.ino)
      throw new Media.MediaError(
        `Render output must not replace input '${path}'.`,
      );
  }
}

export function renderCompiledVideo(
  video: CompiledVideo,
  output: string,
  options: CompiledVideoRenderOptions = {},
) {
  return Media.withExportProgress(
    options.onProgress,
    (onProgress, signal) =>
      executeCompiledRender(
        video,
        output,
        onProgress ? { ...options, onProgress, signal } : options,
      ),
    options.signal,
  );
}

async function executeCompiledRender(
  video: CompiledVideo,
  output: string,
  {
    burnSubtitles = true,
    quality = 'quality',
    pictureCacheDirectory,
    audioMixCacheDirectory,
    revisionEvidence,
    publishOutput,
    pictureFrom,
    audioFrom,
    sourceMatch,
    ...options
  }: CompiledVideoRenderOptions = {},
) {
  const { onProgress, signal, overwrite, ...settings } = options;
  video = await video.forQuality(quality, !burnSubtitles, signal, true);
  const matched =
    sourceMatch &&
    (await sourceDelivery(
      video,
      await compiledExecutionPlan(video),
      sourceMatch,
      signal,
    ));
  if (matched) Object.assign(settings, matched.settings);
  const copiedAudio = audioFrom?.copyApprovedAudio
    ? { mode: 'copy' as const, approvedMaster: audioFrom.path }
    : undefined;
  if (copiedAudio) {
    revisionEvidence = false;
    delete settings.audioComparison;
    delete settings.audioBitrateKbps;
  }
  const checkTimeline = audioFrom?.checkTimeline;
  const checkAudioTimeline =
    checkTimeline &&
    checkTimeline.bind(undefined, video, await compiledExecutionPlan(video));
  checkAudioTimeline?.();
  const sourceCoverage = await inspectVideoSourceCoverage(video, {
    ...settings,
    signal,
  });
  if (sourceCoverage && !sourceCoverage.ok)
    throw new SourceCoverageError(sourceCoverage);
  const layout =
    !pictureFrom && video.layoutAssertions?.length
      ? await inspectVideoLayout(video, { burnSubtitles, signal })
      : undefined;
  if (layout && !layout.ok) throw new VideoLayoutError(layout);
  const musicComparison = copiedAudio
    ? undefined
    : describeMusicComparison(video.project);
  const musicSelection = musicComparison && {
    candidate: musicComparison.selected,
    matchLoudness: musicComparison.matchLoudness,
  };
  const { range, maxDimension }: RenderControls = settings;
  const { encoder, pictureVersion, audioComparison } = settings;
  const { outputSize, outputFrameRate } = settings;
  const { keyframeInterval, videoBitrateKbps } = settings;
  const mix = copiedAudio
    ? { audioReuse: copiedAudio }
    : {
        ...(video.audioMixEdit && { audioMixEdit: video.audioMixEdit }),
        ...(musicSelection && { musicSelection }),
      };
  const build: VideoRenderBuild | undefined = video.build && {
    version: 1,
    ...video.build,
    render: {
      quality,
      codec: settings.codec ?? 'h264',
      ...(encoder && { encoder }),
      resolution: settings.resolution ?? 'project',
      ...(range !== undefined && { range: structuredClone(range) }),
      ...(maxDimension !== undefined && { maxDimension }),
      ...(outputSize !== undefined && {
        outputSize: structuredClone(outputSize),
      }),
      ...(outputFrameRate !== undefined && {
        outputFrameRate: structuredClone(outputFrameRate),
      }),
      ...(keyframeInterval !== undefined && { keyframeInterval }),
      ...(videoBitrateKbps !== undefined && { videoBitrateKbps }),
      ...(!copiedAudio && {
        audioBitrateKbps: settings.audioBitrateKbps ?? 192,
      }),
      audioSampleRate: settings.audioSampleRate ?? 48000,
      audioChannels: settings.audioChannels ?? 2,
      burnSubtitles,
      ...(pictureVersion && { pictureVersion }),
      ...(audioComparison && { audioComparison }),
      ...mix,
    },
  };
  const buildMetadata = build && JSON.stringify(build);
  const graphicSampling = { holdRenders: 0, holdReuses: 0 };
  signal?.throwIfAborted();
  return checkpointRender(
    video,
    output,
    {
      ...settings,
      quality,
      burnSubtitles,
      ...mix,
    },
    signal,
    (scratchDirectory, onVerifiedOutput) =>
      withRenderSources(
        video,
        signal,
        async ({ checkSources, ...plan }) => {
          if (overwrite)
            await protectRenderInputs(
              video,
              output,
              [
                ...plan.sourceMetadata.keys(),
                ...plan.audioClips.flatMap((clip) => {
                  const { stemRoute } = clip as NonNullable<
                    import('@opencut/media').VideoTimelineOptions['audioClips']
                  >[number];
                  return stemRoute
                    ? [
                        stemRoute.manifest,
                        ...stemRoute.inputs.map((input) => input.path),
                      ]
                    : [];
                }),
              ],
              signal,
            );
          if (!burnSubtitles)
            plan.visualClips = plan.visualClips.filter(
              (clip) => !clip.subtitle,
            );
          const pictureCache =
            pictureCacheDirectory === undefined
              ? undefined
              : await openPictureCache(
                  pictureCacheDirectory,
                  video,
                  signal,
                  plan.boundSourceIdentity,
                );
          const audioMixCache = await openAudioMixCache(
            audioMixCacheDirectory,
            signal,
          );
          const evidenceSettings = revisionRenderSettings({
            ...settings,
            quality,
            burnSubtitles,
          });
          const encoderProbe = revisionEvidence
            ? new Media.RenderEncoderProbe()
            : undefined;
          const evidencePlan = revisionEvidence
            ? await describeRevisionPlan(
                video,
                {
                  ...plan,
                  ...settings,
                  quality,
                  signal,
                  overwrite,
                  output,
                  encoderProbe,
                },
                evidenceSettings,
                pictureCache?.backend,
              )
            : undefined;
          let evidence: RevisionEvidence | undefined;
          let evidenceUnavailable: string | undefined;
          let fingerprint: FileFingerprint | undefined;
          const maximumRecipeWarning =
            quality === 'maximum' &&
            video.recipes.some(({ steps }) =>
              steps.some(
                ({ parameters }) =>
                  parameters.type === 'superResolution' ||
                  isInterpolationStep(parameters),
              ),
            );
          let resolution: ReturnType<typeof videoResolutionReport> | undefined;
          const describeDelivery = (result: VideoTimelineResult) => {
            resolution ??= videoResolutionReport(video, plan, result);
            const warnings = [
              ...(matched?.warnings ?? []),
              ...resolution.warnings,
              ...(result.warnings ?? []),
              ...video.recipes.flatMap(
                ({ assetId, superResolutionFallbacks }) =>
                  (superResolutionFallbacks ?? []).map(
                    ({ step, shots }) =>
                      `Asset '${assetId}' recipe step ${step} used Lanczos for ${shots} shot(s) after the texture check.`,
                  ),
              ),
              ...video.recipes.flatMap(({ assetId, swiftVRTextureWarnings }) =>
                (swiftVRTextureWarnings ?? []).map(
                  ({ step, shots }) =>
                    `Asset '${assetId}' recipe step ${step} kept SwiftVR output for ${shots} shot(s) with local texture changes. Review fine details.`,
                ),
              ),
              ...(maximumRecipeWarning
                ? [
                    'Maximum uses the same AI interpolation and super-resolution settings as quality. Authored recipe overrides still apply.',
                  ]
                : []),
              ...(evidenceUnavailable ? [evidenceUnavailable] : []),
            ];
            const beauty = beautyReports(video.recipes);
            return {
              ...result,
              videoResolution: resolution.videoResolution,
              ...(warnings.length && { warnings }),
              ...(beauty.length && { beauty }),
              ...(graphicSampling.holdRenders && { graphicSampling }),
              ...(evidence && { revisionEvidence: evidence }),
              ...(evidenceUnavailable && {
                revisionEvidenceUnavailable: evidenceUnavailable,
                renderSettings: evidenceSettings,
                backend: evidencePlan?.backend,
              }),
              ...(fingerprint && { outputFingerprint: fingerprint }),
              ...(layout && { layout }),
              ...(sourceCoverage && { sourceCoverage }),
              ...(build && { build }),
              ...(musicComparison && { musicComparison }),
            };
          };
          const result = await Media.renderVideoTimeline({
            ...plan,
            ...(pictureFrom && { pictureFrom }),
            ...(audioFrom && { audioFrom }),
            ...settings,
            quality,
            signal,
            overwrite,
            encoderProbe,
            pictureCache,
            ...(audioMixCache && { audioMixCache }),
            ...(onProgress && { onProgress }),
            ...(buildMetadata && { buildMetadata }),
            ...(scratchDirectory && { scratchDirectory }),
            async onVerifiedOutput(staged, verifiedPicture, inspectPicture) {
              if (evidencePlan) {
                try {
                  const encoded =
                    verifiedPicture ??
                    (await (inspectPicture?.() ??
                      Media.inspectEncodedPicture(staged, signal)));
                  evidence = {
                    version: 1,
                    backend: evidencePlan.backend,
                    settings: evidenceSettings,
                    timeline: evidencePlan.timeline,
                    packetHash: encoded.packetHash,
                    timingHash: encoded.timingHash,
                    frameCount: encoded.frameCount,
                    width: encoded.metadata.width,
                    height: encoded.metadata.height,
                    frameRate: settings.outputFrameRate ?? plan.frameRate,
                  };
                } catch (error) {
                  if (
                    revisionEvidence !== 'best-effort' ||
                    !(error instanceof Media.PicturePacketBufferLimitError)
                  )
                    throw error;
                  evidenceUnavailable =
                    error.message +
                    ' A full render is required for future picture changes.';
                }
                evidencePlan.checkInputs();
              }
              fingerprint = await onVerifiedOutput?.(staged);
              if (!fingerprint && (evidencePlan || publishOutput)) {
                const { bytes, sha256 } = await fingerprintFile(staged, signal);
                fingerprint = { bytes, sha256 };
              }
            },
            publishOutput: (result, publish) => {
              const publishChecked = () => {
                checkSources();
                checkAudioTimeline?.();
                return publish();
              };
              return publishOutput
                ? publishOutput(describeDelivery(result), publishChecked)
                : publishChecked();
            },
            output,
          });
          return describeDelivery(result);
        },
        {
          scratch: scratchDirectory,
          pictureCacheDirectory,
          graphicSampling,
          ...(onProgress && { onProgress }),
          audioComparison: settings.audioComparison,
          audioChannels: settings.audioChannels,
          audioSampleRate: settings.audioSampleRate,
          audioBitrateKbps: settings.audioBitrateKbps,
        },
      ),
  );
}

export async function renderVideo(
  file: string,
  output: string,
  {
    params,
    processing,
    audioMixEdit,
    musicSelection,
    ...options
  }: VideoRenderOptions = {},
) {
  const workspace = projectCache(file);
  return Media.withExportProgress(
    options.onProgress,
    (onProgress, signal) =>
      withProjectCacheUse(
        workspace,
        processing?.cacheDirectory ?? workspace,
        signal,
        async () => {
          const video = await compileVideo(file, {
            signal,
            preview: options.burnSubtitles === false,
            delivery: true,
            processing,
            quality: options.quality ?? 'quality',
            params,
            audioMixEdit,
            musicSelection,
          });
          return renderCompiledVideo(
            video,
            output,
            onProgress ? { ...options, onProgress, signal } : options,
          );
        },
      ),
    options.signal,
  );
}
