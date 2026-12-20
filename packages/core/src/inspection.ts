import { z } from 'zod';
import { renderQualities } from '@opencut/shared';
import {
  requireProject,
  snapshotSchema,
  trackSchema,
  clipSchema,
  clipVisualSchema,
} from './project.js';
import type { Project } from './project.js';
import { createTimelineEvaluator } from './evaluation.js';
import { listValidatedTimeline } from './timeline-view.js';
import { frameRateSchema, frameTime, timeSchema } from './time.js';
import type { FrameRate, RationalTime } from './time.js';
import type { TimelineEvaluation } from './evaluation.js';
import { evaluateCompiledTimeline } from './video-compiler.js';
import type { CompiledVideo } from './video-compiler.js';

const natural = z.int().nonnegative();
const version = z.literal(1);
const resolvedClip = clipSchema.extend({
  id: z
    .string()
    .regex(
      /^(?:[A-Za-z0-9][A-Za-z0-9_-]*|word:[A-Za-z0-9][A-Za-z0-9_-]*:\d+)$/,
    ),
  text: clipSchema.shape.text
    .unwrap()
    .extend({
      activeWord: z
        .strictObject({ from: natural, to: natural, phase: z.number() })
        .optional(),
    })
    .optional(),
  trackId: z.string(),
  subtitle: z.literal(true).optional(),
  subtitleCueId: z.string().optional(),
  animationStart: timeSchema.optional(),
  duration: timeSchema,
  timelineEnd: timeSchema,
  trackIndex: natural,
  trackType: z.enum(['video', 'audio']),
  kind: z.enum(['video', 'audio', 'image', 'text', 'graphic']),
  volume: z.number(),
  muted: z.boolean(),
  audioBus: trackSchema.shape.audioBus,
  trackVolume: z.number().optional(),
  trackMuted: z.boolean().optional(),
  visual: z.strictObject({
    crop: clipVisualSchema.shape.crop,
    sourceWindow: clipVisualSchema.shape.sourceWindow,
    x: z.number(),
    y: z.number(),
    scale: z.number(),
    opacity: z.number(),
    rotation: z.number().optional(),
    fit: z.enum(['contain', 'cover', 'stretch']),
  }),
  audioPresence: z.enum(['present', 'absent', 'unknown']),
  sourceTime: timeSchema,
  visible: z.boolean(),
  effectiveVolume: z.number(),
  transitionId: z.string().optional(),
});
const inspectionDetails = z.strictObject({
  inspectionVersion: version,
  path: z.string(),
  duration: timeSchema,
});
export const projectInspectionSchema = snapshotSchema.extend(
  inspectionDetails.shape,
);
export const timelineInspectionSchema = z.strictObject({
  inspectionVersion: version,
  path: z.string(),
  timing: snapshotSchema.shape.timing,
  projectId: z.string(),
  frame: natural,
  frameRate: frameRateSchema,
  time: timeSchema,
  duration: timeSchema,
  boundary: z.enum(['inside', 'end', 'after']),
  activeClips: z.array(resolvedClip),
  visualClips: z.array(resolvedClip),
  audioClips: z.array(resolvedClip),
  mixingSources: z.array(resolvedClip),
  gap: z.boolean(),
  visualGap: z.boolean(),
  backgroundColor: z.string(),
});
const previewBase = z.strictObject({
  inspectionVersion: version,
  path: z.string(),
  projectPath: z.string(),
  projectId: z.string(),
  frameRate: frameRateSchema,
  width: z.int().positive(),
  height: z.int().positive(),
  quality: z.enum(renderQualities),
});
export const previewFrameSchema = previewBase.extend({
  kind: z.literal('frame'),
  frame: natural,
  time: timeSchema,
});
export const previewClipSchema = previewBase.extend({
  kind: z.literal('clip'),
  startFrame: natural,
  endFrame: natural,
  startTime: timeSchema,
  endTime: timeSchema,
  frameCount: z.int().positive(),
  durationSeconds: z.number().positive(),
});
export const previewSheetSchema = previewBase.extend({
  kind: z.literal('contact-sheet'),
  startFrame: natural,
  endFrame: natural,
  columns: z.int().positive(),
  rows: z.int().positive(),
  tileWidth: z.int().positive(),
  cellWidth: z.int().positive(),
  tileHeight: z.int().positive(),
  labelHeight: z.int().positive(),
  samples: z.array(
    z.strictObject({
      frame: natural,
      time: timeSchema,
      x: natural,
      y: natural,
    }),
  ),
});
export function inspectProject(project: Project, path: string) {
  const snapshot = requireProject(project);
  const { durationFrames, frameRate } = snapshot.settings;
  const duration =
    durationFrames === undefined
      ? listValidatedTimeline(snapshot).duration
      : frameTime(durationFrames, frameRate);
  return {
    ...snapshot,
    ...inspectionDetails.parse({ inspectionVersion: 1, path, duration }),
  };
}

export function inspectTimeline(project: Project, path: string, frame: number) {
  return createTimelineInspector(project, path)(frame);
}
export function createTimelineInspector(project: Project, path: string) {
  const evaluate = createTimelineEvaluator(project);
  return (frame: number) =>
    timelineInspection(
      project,
      path,
      frame,
      evaluate(frameTime(frame, project.settings.frameRate)),
    );
}

export function inspectCompiledTimeline(video: CompiledVideo, frame: number) {
  const time = frameTime(frame, video.project.settings.frameRate);
  return timelineInspection(
    video.project,
    video.path,
    frame,
    evaluateCompiledTimeline(video, time),
  );
}

function timelineInspection(
  project: Project,
  path: string,
  frame: number,
  evaluation: TimelineEvaluation,
) {
  return timelineInspectionSchema.parse({
    inspectionVersion: 1,
    path,
    ...(project.timing && { timing: project.timing }),
    projectId: project.metadata.id,
    frame,
    frameRate: project.settings.frameRate,
    ...evaluation,
  });
}

export function previewFrameIndex(
  position: number | RationalTime,
  rate: FrameRate,
): number {
  if (typeof position === 'number') return position;
  const { numerator, denominator } = timeSchema.parse(position);
  return Number(
    (BigInt(numerator) * BigInt(rate.numerator)) /
      (BigInt(denominator) * BigInt(rate.denominator)),
  );
}
