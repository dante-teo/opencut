import { indexById, errorMessage } from '@opencut/shared';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  findSourceChange,
  MediaError,
  probeMedia,
  renderReviewAudio,
} from '@opencut/media';
import { z } from 'zod';
import { clipSourceTime } from './clip-timing.js';
import { contactTimelineSchema } from './contact-timeline.js';
import { frameTime } from './time.js';
import { listValidatedTimeline } from './timeline-view.js';
import type { CompiledVideo } from './video-compiler.js';
import {
  fileFingerprintSchema,
  ifPresent,
  matchesFingerprint,
} from './video-integrity.js';
import type { FileFingerprint } from './video-integrity.js';
import { videoInputIdentity } from './video-input.js';
import { originalRecipeTime } from './video-recipe.js';
import { deliveryReportPath } from './video-render-report.js';
import {
  inspectVideoRevision,
  revisionEvidenceSchema,
} from './video-revision.js';

const frame = z.int().nonnegative();
export const exportSourceMappingSchema = z.strictObject({
  clipId: z.string().min(1),
  projectStartFrame: frame,
  deliveryStartFrame: frame,
  dialogueClipId: z.string().min(1).optional(),
});
export type ExportSourceMapping = z.infer<typeof exportSourceMappingSchema>;

export const dialogueReportSchema = z.object({
  outputFingerprint: fileFingerprintSchema,
  contactTimeline: contactTimelineSchema.optional(),
  revisionEvidence: revisionEvidenceSchema.optional(),
  startFrame: frame.optional(),
  pictureStartFrame: frame.optional(),
  frameCount: frame,
});

export async function readExportDialogueReport(
  path: string,
  fingerprint: FileFingerprint,
  explicit?: string,
  signal?: AbortSignal,
) {
  const reportPath = explicit ?? deliveryReportPath(path);
  const text = await ifPresent(
    readFile(reportPath, { encoding: 'utf8', signal }),
  );
  const parsed = dialogueReportSchema.safeParse(text && parseJson(text));
  if (
    parsed.success &&
    matchesFingerprint(parsed.data.outputFingerprint, fingerprint)
  )
    return parsed.data;
  if (explicit !== undefined)
    throw new MediaError(
      `Render report '${reportPath}' does not match the export or uses an unsupported format.`,
    );
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

const seconds = ({
  numerator,
  denominator,
}: {
  numerator: number;
  denominator: number;
}) => numerator / denominator;

type DialogueReport = NonNullable<
  Awaited<ReturnType<typeof readExportDialogueReport>>
>;

export function exportReviewTimelineOffset(report?: DialogueReport) {
  if (!report?.contactTimeline) return 0;
  return seconds(
    frameTime(
      report.pictureStartFrame ?? report.startFrame ?? 0,
      report.contactTimeline.frameRate,
    ),
  );
}

export function exportReviewCaptions(report?: DialogueReport) {
  const timeline = report?.contactTimeline;
  if (!timeline) return [];
  const offset = exportReviewTimelineOffset(report);
  return timeline.captions.flatMap(({ start, end, text }) =>
    text === undefined
      ? []
      : [{ start: seconds(start) - offset, end: seconds(end) - offset, text }],
  );
}

export async function prepareExportDialogue(
  video: CompiledVideo,
  stage: string,
  duration: number,
  report: DialogueReport | undefined,
  mapping: ExportSourceMapping | undefined,
  signal?: AbortSignal,
) {
  const evidence = report?.revisionEvidence;
  let evidenceError: string | undefined;
  const candidate =
    evidence &&
    (await inspectVideoRevision(
      video,
      join(dirname(stage), 'export-review.mp4'),
      evidence.settings,
      signal,
    ).catch((error: unknown) => {
      signal?.throwIfAborted();
      if (findSourceChange(error)) throw error;
      evidenceError = errorMessage(error);
      return undefined;
    }));
  const verifiedPicture = Boolean(
    candidate &&
    candidate.timeline.pictureKey === evidence?.timeline.pictureKey &&
    candidate.timeline.pictureSettingsKey ===
      evidence.timeline.pictureSettingsKey,
  );
  const verifiedDialogue = Boolean(
    candidate &&
    candidate.timeline.voiceSettingsKey === evidence?.timeline.voiceSettingsKey,
  );
  const timeline = listValidatedTimeline(video.project);
  const frameRate = timeline.frameRate;
  const time = (index: number) => seconds(frameTime(index, frameRate));
  const projectStartFrame = mapping?.projectStartFrame ?? 0;
  const deliveryStartFrame = mapping?.deliveryStartFrame ?? 0;
  const offset = time(projectStartFrame) - time(deliveryStartFrame);
  const frameCount = Math.min(
    video.frameCount,
    projectStartFrame +
      Math.floor((duration - time(deliveryStartFrame)) / time(1) + 0.000001),
  );
  if (projectStartFrame >= frameCount || time(deliveryStartFrame) >= duration)
    throw new MediaError(
      'The source mapping must start within the timeline and export.',
    );

  const plan = await video.resolveRender();
  const subtitles =
    verifiedPicture || mapping
      ? (timeline.subtitles?.cues ?? []).map(({ start, end, text }) => ({
          start: seconds(start) - offset,
          end: seconds(end) - offset,
          text,
        }))
      : exportReviewCaptions(report);
  const pictures = plan.visualClips.filter(
    (clip) =>
      clip.path &&
      !clip.freezeFrame &&
      (mapping ? clip.clipId === mapping.clipId : verifiedPicture),
  );
  const authored = indexById(video.project.clips);
  const recipes = new Map(
    video.recipes.map((recipe) => [recipe.assetId, recipe]),
  );
  const sources = new Map(plan.sourceMetadata);
  const checkSources = new Map<string, string>();
  const location: Parameters<typeof renderReviewAudio>[0]['audioClips'] = [];
  const spans: {
    clipId: string;
    start: number;
    end: number;
    path: string;
    sourceStart: number;
    speed: number;
  }[] = [];
  for (const shot of pictures) {
    const clip = authored.get(shot.clipId);
    if (
      !clip?.assetId ||
      video.definition.assets?.[clip.assetId]?.kind !== 'video'
    )
      continue;
    const start = Math.max(projectStartFrame, shot.timelineStartFrame);
    const end = Math.min(frameCount, shot.timelineStartFrame + shot.frameCount);
    if (start >= end) continue;
    const original = video.originalSource(clip.assetId);
    if (!original) continue;
    const recipe = recipes.get(clip.assetId);
    const timelineStart = frameTime(start, frameRate);
    const timelineEnd = frameTime(end, frameRate);
    const sourceIn = originalRecipeTime(
      clipSourceTime(clip, timelineStart),
      recipe,
    );
    const sourceOut = originalRecipeTime(
      clipSourceTime(clip, timelineEnd),
      recipe,
    );
    const speed = (seconds(sourceOut) - seconds(sourceIn)) / time(end - start);
    if (speed <= 0) continue;
    spans.push({
      clipId: clip.id,
      start: time(start) - offset,
      end: time(end) - offset,
      path: original.path,
      sourceStart: seconds(sourceIn),
      speed,
    });
    const source =
      sources.get(original.path) ?? (await probeMedia(original.path, signal));
    sources.set(original.path, source);
    checkSources.set(original.path, original.identity);
    if (!source.audio || speed < 0.25 || speed > 4) continue;
    location.push({
      clipId: clip.id,
      path: original.path,
      timelineStartFrame: start,
      sourceStartFrame: 0,
      frameCount: end - start,
      retiming: {
        timelineStart,
        timelineEnd,
        sourceIn,
        sourceOut,
        speed: {
          numerator: Math.round(speed * 1_000_000),
          denominator: 1_000_000,
        },
      },
      volume: 1,
      muted: false,
      required: false,
    });
  }
  if (
    mapping &&
    !spans.some(
      ({ start, end }) =>
        start <= time(deliveryStartFrame) && end > time(deliveryStartFrame),
    )
  )
    throw new MediaError(
      'The mapping must start inside the selected camera clip.',
    );
  const dialogue = plan.audioClips.filter(
    (clip) =>
      (verifiedDialogue || mapping?.dialogueClipId === clip.clipId) &&
      (mapping?.dialogueClipId
        ? mapping.dialogueClipId === clip.clipId
        : clip.role === 'dialogue') &&
      !clip.muted &&
      clip.volume > 0 &&
      clip.timelineStartFrame < frameCount &&
      clip.timelineStartFrame + clip.frameCount > projectStartFrame &&
      plan.sourceMetadata.get(clip.path)?.audio,
  );
  if (mapping?.dialogueClipId && !dialogue.length)
    throw new MediaError(
      'The mapped dialogue clip must have active audio within the review window.',
    );

  // Establish correspondence only when the original source and its clock
  // agree across the whole overlapping placement.
  const spansBySource = Map.groupBy(spans, (span) => span.path);
  const correspondence =
    dialogue.length > 0 &&
    dialogue.every((clip) => {
      const input = authored.get(clip.clipId);
      if (!input?.assetId) return false;
      const original = video.originalSource(input.assetId);
      if (!original) return false;
      const recipe = recipes.get(input.assetId);
      const startFrame = Math.max(projectStartFrame, clip.timelineStartFrame);
      const endFrame = Math.min(
        frameCount,
        clip.timelineStartFrame + clip.frameCount,
      );
      const start = time(startFrame) - offset;
      const end = time(endFrame) - offset;
      return spansBySource.get(original.path)?.some(
        (span) =>
          span.start <= start &&
          span.end >= end &&
          [startFrame, endFrame].every((frame) => {
            const dialogueTime = originalRecipeTime(
              clipSourceTime(input, frameTime(frame, frameRate)),
              recipe,
            );
            const cameraTime =
              span.sourceStart +
              (time(frame) - offset - span.start) * span.speed;
            return Math.abs(seconds(dialogueTime) - cameraTime) <= 0.000001;
          }),
      );
    });
  const sourceMapping = mapping
    ? 'editor-supplied'
    : verifiedPicture && spans.length
      ? 'verified'
      : 'unverified';
  const dialogueMapping = !dialogue.length
    ? 'unavailable'
    : mapping?.dialogueClipId
      ? 'editor-supplied'
      : verifiedPicture && correspondence
        ? 'verified'
        : 'unverified';

  const audition = [];
  for (const [id, label, clips] of [
    ['location', 'Original location audio', location],
    ['dialogue', 'Cleaned dialogue', dialogue],
  ] as const) {
    if (!clips.length) continue;
    const file = id + '.wav';
    await renderReviewAudio({
      output: join(stage, file),
      audioClips: [...clips],
      frameRate,
      sourceMetadata: sources,
      sourceStartFrame: projectStartFrame,
      deliveryStartFrame,
      frameCount,
      signal,
    });
    audition.push({ id, label, file });
  }
  candidate?.checkInputs();
  for (const [path, identity] of checkSources)
    if (identity !== videoInputIdentity(path))
      throw new MediaError(
        `Original source '${path}' changed during review preparation.`,
      );
  for (const { path } of dialogue)
    if (video.sourceIdentity(path) !== videoInputIdentity(path))
      throw new MediaError(
        `Dialogue source '${path}' changed during review preparation.`,
      );
  return {
    subtitles,
    audition,
    spans,
    ...(evidenceError && { evidenceError }),
    timelineOffsetSeconds: offset,
    sourceMapping,
    dialogueMapping,
    dialogueTimeline: mapping?.dialogueClipId
      ? 'editor-supplied'
      : verifiedDialogue
        ? 'verified'
        : 'unverified',
  };
}

export type ExportDialogue = Awaited<ReturnType<typeof prepareExportDialogue>>;
