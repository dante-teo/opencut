import { z } from 'zod';
import { describeAuthoredClips } from './video-compiler.js';
import { parseVideoDefinition } from './video-definition.js';
import { readVideoInput } from './video-files.js';
import { listTimeline } from './timeline-view.js';
import type { Project } from './project.js';
import type { ParsedVideoDefinition } from './video-definition.js';
import type { VideoRecipeInspection } from './video-recipe.js';
import { compareTimes, frameRateSchema, timeSchema } from './time.js';

const interval = z.object({
  id: z.string(),
  start: timeSchema,
  end: timeSchema,
});
export const contactTimelineSchema = z.object({
  frameRate: frameRateSchema,
  clips: z.array(
    interval.extend({
      shot: z.boolean().optional(),
      interpolated: z
        .object({
          sourceFrameRate: z.number().positive(),
          recipeFrameRate: z.number().positive(),
        })
        .optional(),
    }),
  ),
  cuts: z.array(timeSchema).optional(),
  captions: z.array(interval.extend({ text: z.string().optional() })),
});
export type ContactTimeline = z.infer<typeof contactTimelineSchema>;

export function describeProjectContactTimeline(
  project: Project,
  authored: ParsedVideoDefinition['assets'] = {},
  recipes: readonly VideoRecipeInspection[] = [],
): ContactTimeline {
  const timeline = listTimeline(project);
  const interpolation = new Map(
    recipes.flatMap((recipe) => {
      const step = recipe.steps.findLast(
        ({ parameters }) => parameters.type === 'interpolateFrames',
      );
      const recipeFrameRate = step?.media.frameRate;
      return recipe.interpolationSamples &&
        recipe.sourceFrameRate &&
        recipeFrameRate
        ? [
            [
              recipe.assetId,
              { sourceFrameRate: recipe.sourceFrameRate, recipeFrameRate },
            ] as const,
          ]
        : [];
    }),
  );
  const transitioning = new Set(
    (project.transitions ?? []).flatMap((transition) =>
      transition.kind === 'cross-dissolve' ? [transition.to] : [],
    ),
  );
  const isShot = (clip: { assetId?: string | undefined }) =>
    clip.assetId !== undefined && authored?.[clip.assetId]?.kind === 'video';
  const cuts = timeline.tracks
    .filter(({ type }) => type === 'video')
    .flatMap(({ clips }) =>
      clips.flatMap((clip, index) => {
        const previous = clips[index - 1];
        if (
          !previous ||
          transitioning.has(clip.id) ||
          !isShot(clip) ||
          !isShot(previous) ||
          compareTimes(previous.timelineEnd, clip.timelineStart) !== 0
        )
          return [];
        return [clip.timelineStart];
      }),
    );
  return {
    frameRate: timeline.frameRate,
    cuts,
    clips: timeline.tracks
      .filter((track) => track.type === 'video')
      .flatMap(({ clips }) =>
        clips.map((clip) => {
          const interpolated = clip.assetId && interpolation.get(clip.assetId);
          return {
            id: clip.id,
            start: clip.timelineStart,
            end: clip.timelineEnd,
            ...(isShot(clip) && { shot: true }),
            ...(interpolated && { interpolated }),
          };
        }),
      ),
    captions: (timeline.subtitles?.cues ?? []).map(
      ({ id, start, end, text }) => ({
        id,
        start,
        end,
        text,
      }),
    ),
  };
}

export async function readDefinitionContactTimeline(
  file: string,
  options: { signal: AbortSignal; params?: unknown },
): Promise<ContactTimeline> {
  const { value } = await readVideoInput(file, options);
  const definition = parseVideoDefinition(value);
  const rate = definition.canvas.frameRate;
  const frameRate =
    typeof rate === 'number' ? { numerator: rate, denominator: 1 } : rate;
  return {
    frameRate,
    clips: describeAuthoredClips(definition, frameRate),
    captions: (definition.subtitles?.cues ?? []).map(({ id, start, end }) => ({
      id,
      start,
      end,
    })),
  };
}
