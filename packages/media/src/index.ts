/// <reference types="node" preserve="true" />
export * from './reactive-audio.js';
export { waveHeader, waveLayout } from './wave.js';
export { audioReuseDependencies, renderLivePcm } from './timeline-audio.js';
export {
  audioSampleAtFrame,
  isVoiceStem,
  planAudioSamples,
  renderRoomScope,
  detectClipDamage,
  readIsolatedClip,
} from './audio-graph.js';
export {
  processClipping,
  cropClipping,
  resolveDeclip,
  declipVersion,
  type DeclipReport,
  type DeclipSettings,
} from './declip.js';
export { inspectRoom, roomVersion } from './room-restoration.js';
export {
  measureEnhancement,
  enhancementLevelKeys,
} from './enhancement-analysis.js';
export * from './vocal-pitch.js';
export type {
  RoomReport,
  RoomControl,
  RoomEffect,
} from './room-restoration.js';
export { denoiseScratch, type DenoiseReport } from './denoise.js';
export { discoverAudioBackends } from './audio-discovery.js';
export {
  possibleStemIds,
  separateStems,
  verifyStemManifest,
  verifyStemWave,
  type StemManifest,
  type StemJob,
  type SeparatorAdapter,
} from './stem-assets.js';
export { stemModels, type StemBackend } from './stem-worker.js';
export type { AudioCapability } from './audio-discovery.js';
export * from './graphic-exposure.js';
export * from './probe.js';
export { orientedSource, resolveSourceWindow } from './source-window.js';
export * from './frame.js';
export {
  inspectDialogueModel,
  installDialogueModel,
  removeDialogueModel,
} from './dialogue-model.js';
export * from './video-toolbox-workers.js';
export { findErrorCause } from './media-error.js';
export { inspectRenderMemory } from './process-memory.js';
export { inspectMediaEngine, probePictureTrim } from './media-engine.js';
export * from './deepfilter.js';
export * from './dialogue.js';
export {
  fileIdentity,
  MediaError,
  RenderCancelledError,
  runMediaTool,
} from './process.js';
export {
  findSourceChange,
  fingerprintSourceFile,
  sourceIdentity,
  SourceChangedError,
} from './source-integrity.js';

export {
  renderVideoTimeline,
  renderTimelineFrame,
  renderReviewSection,
  previewSubtitleRasters,
  preflightTimelineAudio,
  inspectTimelineAudio,
  analyzeTimelineAudioMix,
  validateVideoTimeline,
  checkRenderEncoders,
  validateSubtitleBurnIn,
} from './render.js';
export type {
  VisualTimelineClip,
  VideoTimelineOptions,
  VideoTimelineResult,
  RenderControls,
} from './render.js';
export * from './render-options.js';

export { renderQualityProfiles } from '@opencut/shared';
export type {
  PictureCache,
  PictureRange,
  RangeDependencies,
} from './picture-cache.js';
export * from './graphics.js';

export type { RenderEncoderReport } from './render-encoder.js';
export { EncoderProbeError, RenderEncoderProbe } from './render-encoder.js';
export { withExportProgress, revisionProgress } from './render-progress.js';
export type { RenderProgress } from './render-progress.js';
export * from './contact-sheet.js';
export { readMp4FrameIndex } from './media-frame-index.js';
export type { Mp4FrameIndex } from './media-frame-index.js';
export {
  compareAudioPackets,
  compareExportFrames,
  ExportFrameDecodeError,
} from './export-verification.js';
export type { AudioPacketComparison } from './export-verification.js';
export { compareRebuild } from './rebuild-verification.js';
export { scanPicture } from './picture-scan.js';
export {
  verifyDecodedAudio,
  decodeQualityAsset,
  decodeComparisonReference,
} from './export-audio-checks.js';
export { comparisonCopy, comparisonSpectrum } from './comparison-spectrum.js';
export type { DecodedAudioCheck } from './export-audio-checks.js';
export * from './review-audio.js';
export * from './text.js';

export { runRecipeProcess, recipeBackendVersion } from './recipe-process.js';
export type { RecipeProcessLimits } from './recipe-process.js';
export * from './interpolate.js';
export * from './enhance.js';

export {
  accountRenderFile,
  accountRenderBytes,
  findRenderDiskBudgetError,
  renderDiskUsage,
  renderDiskBudgetError,
  renderFileLimit,
  withRenderBudget,
  withDefaultRenderBudget,
} from './render-budget.js';
export * from './host-resources.js';

export type { AudioMixReport, LoudnessMeasurement } from './audio-mastering.js';
export {
  renderDeliveryMaster,
  renderProfessionalPcm,
  meterEngineeringPcm,
} from './audio-mastering.js';
export { compareQualitySignal } from './quality-signal.js';
export type { MasterTarget, MasterReading } from './master-control.js';
export type { AudioMixCache } from './professional-mix.js';
export { renderProfessionalPremaster } from './professional-mix.js';
export type { MusicLoudnessReport } from './music-comparison.js';
export { inspectTimelineRender } from './render.js';
export type { TimelinePlan } from './render.js';

export {
  inspectEncodedPicture,
  inspectPicturePackets,
  PictureTimestampError,
  PicturePacketBufferLimitError,
  randomAccessFrames,
  renderReviewClip,
  verifyDeliveryStreamTiming,
  verifyMuxedPictureTiming,
} from './revision-media.js';

export type { PicturePackets } from './revision-media.js';
export * from './beauty.js';
export * from './file-status.js';
export * from './output-scratch.js';
export { readBoundedFile, readFilePrefix } from './bounded-file.js';
export { inspectMediaWindow } from './media-window.js';
export { auditPicture, pictureDefaults } from './audit-picture.js';
export { auditAudio } from './audit-audio.js';

export {
  defaultSuperResolutionBackend,
  swiftVRCanvas,
  swiftVRInstalled,
  swiftVRVersion,
  swiftVRBackendId,
} from './swiftvr.js';
export * from './separation.js';
export * from './separator-store.js';
export { processFrames } from './process-frames.js';
