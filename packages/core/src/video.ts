/** Node entrypoint for definition workflows. */
export {
  defineVideo,
  isVideoDefinitionPath,
  videoDefinitionFormats,
  videoId,
  videoParams,
} from './video-definition.js';
export { convertJsonVideoDefinition } from './convert-json-video.js';
export type { VideoDefinition, VideoParameters } from './video-definition.js';
export { inspectVideoLayout, VideoLayoutError } from './video-layout.js';
export {
  inspectVideoSourceCoverage,
  SourceCoverageError,
} from './video-source-coverage.js';
export type { SourceCoverageReport } from './video-source-coverage.js';
export type { LayoutAssertion } from './layout-assertion-schema.js';
export type {
  GraphicAssetDefinition,
  GraphicProps,
} from './video-graphics-contract.js';
export {
  contactTimelineSchema,
  describeProjectContactTimeline,
  readDefinitionContactTimeline,
} from './contact-timeline.js';
export type { ContactTimeline } from './contact-timeline.js';
export {
  fileFingerprintSchema,
  fingerprintFile,
  matchesFingerprint,
} from './video-integrity.js';
export { inspectProject, inspectTimeline } from './inspection.js';
export {
  parseSubtitles,
  serializeSubtitles,
  parseSubtitleTime,
} from './subtitle-formats.js';
export { OnlineMediaError, OnlineMediaLibrary } from './online-media.js';
export type {
  OnlineMediaPage,
  OnlineMediaResult,
  OnlineMediaSearch,
} from './online-media.js';
export { readSubtitleFile, writeSubtitleFile } from './subtitle-files.js';
export {
  compileVideo,
  compileCachedVideo,
  inspectVideoBuild,
  inspectDeclaredTimeline,
  inspectVideoRecipes,
} from './video-files.js';
export { VideoDefinitionError } from './video-definition.js';
export { withDefaultVideoCacheRetention } from './video-cache-retention.js';
export { buildNarration } from './narration.js';
export type { NarrationSegment } from './narration.js';
export type { CompiledVideo } from './video-compiler.js';
export {
  evenlySpacedFrames,
  previewVideo,
  VideoPreviewRangeError,
} from './video-preview.js';
export type {
  PreviewPosition,
  VideoPreviewOptions,
  VideoPreviewRange,
} from './video-preview.js';
export {
  checkDeliveryReportDestination,
  DeliveryPublicationError,
  deliveryReportPath,
  withVideoDeliveryReport,
} from './video-render-report.js';
export {
  createExportReview,
  exportReviewMarksSchema,
  exportReviewNotesSchema,
  inspectExportReviewNotes,
} from './video-export-review.js';
export { exportSourceMappingSchema } from './video-export-dialogue.js';
export { renderVideo, renderCompiledVideo } from './video-render.js';
export { create4K60Delivery } from './video-delivery.js';
export type { Delivery4K60Options } from './video-delivery.js';
export { planVideoRender } from './video-render-plan.js';
export type {
  CompiledVideoRenderOptions,
  VideoRenderBuild,
  VideoRenderOptions,
} from './video-render.js';
export { watchVideo } from './video-watch.js';
export type {
  VideoWatchOptions,
  VideoWatchRevision,
  VideoWatchStatus,
} from './video-watch.js';

export type { VideoRecipe } from './video-recipe-schema.js';
export { videoRecipeCacheDirectory } from './video-processing.js';
export type {
  VideoProcessingOptions,
  VideoProcessingProgress,
} from './video-processing.js';
export type { VideoRecipeInspection } from './video-recipe.js';
export type {
  VideoBuild,
  VideoBuildInspection,
  VideoCompileOptions,
} from './video-files.js';
export { batchRenderVideo } from './video-batch.js';
export type {
  VideoBatchOptions,
  VideoBatchProgress,
  VideoBatchResult,
  VideoVariant,
  VideoVariantResult,
} from './video-batch.js';

export {
  applyVideoCleanup,
  inspectVideoDependencies,
} from './video-dependencies.js';
export { packageVideo, verifyVideoPackage } from './video-package.js';
export type { VideoPackageOptions } from './video-package.js';
export { packageEntryName } from './video-package-format.js';
export type { VideoPackageManifest } from './video-package-format.js';

export { analyzeVideoMix } from './video-audio-mix.js';
export type { AudioMixAnalysisOptions } from './video-audio-mix.js';
export {
  audioRoleSchema,
  professionalMixSchema,
  videoMixEditSchema,
} from './professional-mix.js';
export type {
  AudioRole,
  DeliveryPreset,
  DialoguePreset,
  MixAutomation,
  MixGainPoint,
  ProfessionalMix,
  VideoMixEdit,
} from '@opencut/shared';
export type { AudioMixReport } from '@opencut/media';
export {
  describeMusicComparison,
  musicSelectionSchema,
} from './music-comparison.js';
export type { MusicSelection } from './music-comparison.js';

export {
  cycleTime,
  ease,
  interpolate,
  interpolateColor,
  sampleMotion,
  seededVariation,
  sequenceTime,
  staggerTime,
} from '@opencut/shared';
export type {
  Extrapolation,
  MotionChannel,
  MotionCycle,
  MotionEasing,
  MotionKeyframe,
} from '@opencut/shared';

export { defineGraphicScene, sceneLimits } from './graphic-scene-schema.js';
export type {
  AnimatedNumber,
  GraphicScene,
  GraphicSceneNode,
  SceneColor,
  SceneMask,
  ScenePaint,
} from '@opencut/shared';

export type { AnimatedVector, ThreeScene } from '@opencut/shared';
export { graphicTemplates } from './video-graphics-contract.js';

export { createPresetScene, graphicScenePresets } from './scene-presets.js';
export type { ScenePreset } from './scene-presets.js';
export type {
  GraphicAudioAnalysis,
  GraphicAudioSample,
  VisualGroup,
  TransitionStyle,
} from '@opencut/shared';

export {
  inspectGraphicFrames,
  videoGraphicsCapabilities,
  videoGraphicsSchemas,
} from './graphics-inspection.js';

export {
  describeMotionGraphics,
  editMotionDefinition,
  motionEditSchema,
  saveMotionDefinition,
  validateMotionSplit,
} from './video-motion-edit.js';
export type { MotionEdit, MotionGraphics } from './video-motion-edit.js';

export {
  compareRevisionTimelines,
  inspectVideoRevision,
  preflightPictureReuse,
  revisionEvidenceSchema,
  revisionRenderSettings,
} from './video-revision.js';
export type {
  RevisionEvidence,
  RevisionTimeline,
  RevisionRenderSettings,
} from './video-revision.js';

export {
  reviewMarksSchema,
  reviewNotesSchema,
  reviewVideoRevisions,
} from './video-review.js';
export type { ReviewVersion } from './video-review.js';

export {
  patchVideoTimeline,
  timelinePatchSchema,
} from './video-timeline-patch.js';

export {
  PictureRevisionTimingError,
  planPictureRevision,
  renderPictureRevision,
} from './video-picture-revision.js';

export { reviewSourcePicture } from './video-source-review.js';

export {
  applyTranscriptTimings,
  speechBackendResultSchema,
  transcriptCues,
  transcriptNarrationSegments,
  transcriptSchema,
  validateTranscriptWindows,
} from './transcript.js';
export type { Transcript } from './transcript.js';
export {
  analyzeBeauty,
  beautyCapabilities,
  beautyCorrectionsSchema,
  discoverBeauty,
  inspectBeautyAnalysis,
  removeBeautyAnalysis,
  sampleBeautyAnalysis,
} from './beauty-analysis.js';
export { findBeautyCoverageError } from './beauty-render.js';
export { findPictureTrimError } from './video-recipe.js';
export { validateBeautyRecipes } from './beauty-analysis.js';
export {
  beautyReviewSchema,
  evaluateBeautyRecipe,
  resolveBeautyReview,
} from './beauty-render.js';
export { beautyReports } from './video-recipe.js';
