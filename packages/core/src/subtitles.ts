import { z } from 'zod';
import { nativeKernels } from '@opencut/media/native-kernels';
import { textLayerSchema } from './text-style.js';
import type { Project } from './project.js';
import { compareTimes, addTimes, subtractTimes, timeSchema } from './time.js';
import { DEFAULT_TEXT_FONT, type TextLayer } from '@opencut/shared';
import type { RationalTime } from './time.js';
import type { VisualKeyframes } from '@opencut/shared';

export const subtitleIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
export const subtitleStyleSchema = textLayerSchema
  .pick({
    fontFamily: true,
    embeddedFont: true,
    fontSize: true,
    color: true,
    stroke: true,
    shadow: true,
    background: true,
    activeWordStyle: true,
  })
  .extend({
    x: z.number().min(-32768).max(32768).optional(),
    y: z.number().min(-32768).max(32768).optional(),
  });
export const subtitleCueInputSchema = z.strictObject({
  start: timeSchema,
  end: timeSchema,
  text: textLayerSchema.shape.content.refine(
    (value) => !/\p{Cs}/u.test(value),
    'Use valid Unicode text.',
  ),
});
export const MAX_SUBTITLE_CUES = 20000;
const wordsSchema = z
  .array(
    z.strictObject({
      from: z.int().nonnegative(),
      to: z.int().positive(),
      start: timeSchema,
      end: timeSchema,
    }),
  )
  .max(128);
export const subtitleTrackSchema = z.strictObject({
  style: subtitleStyleSchema,
  cues: z
    .array(
      subtitleCueInputSchema.extend({
        id: subtitleIdSchema,
        style: subtitleStyleSchema.optional(),
        pop: z.boolean().optional(),
        emphasis: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
        words: wordsSchema.optional(),
      }),
    )
    .max(MAX_SUBTITLE_CUES),
});
export type SubtitleCueInput = z.infer<typeof subtitleCueInputSchema>;
export type SubtitleTrack = z.infer<typeof subtitleTrackSchema>;
export type SubtitleCue = SubtitleTrack['cues'][number];
export type SubtitleStyle = SubtitleTrack['style'];

export function validSubtitleWords(cue: SubtitleCue, duration: RationalTime) {
  return (cue.words ?? []).every(
    (word, i, words) =>
      word.from < word.to &&
      word.to <= cue.text.length &&
      !!cue.text.slice(word.from, word.to).trim() &&
      !/\p{Cs}/u.test(cue.text.slice(word.from, word.to)) &&
      compareTimes(word.start, word.end) < 0 &&
      compareTimes(word.end, duration) <= 0 &&
      (!i ||
        (words[i - 1]!.to <= word.from &&
          compareTimes(words[i - 1]!.end, word.start) <= 0)),
  );
}

export const normalizeSubtitleText = (text: string) =>
  text.replace(/\r\n?/g, '\n');

export function sortSubtitleCues<T extends SubtitleCueInput>(
  cues: readonly T[],
): T[] {
  return [...cues].sort((a, b) => compareTimes(a.start, b.start));
}

export function effectiveSubtitleStyle(
  project: Pick<Project, 'settings' | 'subtitles'>,
  override?: SubtitleStyle,
) {
  const style = { ...project.subtitles?.style, ...override };
  const { width, height } = project.settings;
  return {
    fontFamily: style.fontFamily ?? DEFAULT_TEXT_FONT,
    ...(style.embeddedFont && { embeddedFont: style.embeddedFont }),
    fontSize:
      style.fontSize ??
      Math.min(512, Math.max(12, Math.round(Math.min(width, height) * 0.055))),
    color: style.color ?? '#ffffff',
    stroke:
      style.stroke === undefined
        ? { color: '#000000', width: 2 }
        : style.stroke,
    background: style.background ?? null,
    ...(style.activeWordStyle && { activeWordStyle: style.activeWordStyle }),
    shadow: style.shadow ?? null,
    x: style.x ?? 0,
    y: style.y ?? Math.round(height * 0.35),
  };
}

function validateCueTimes(cues: readonly SubtitleCue[]) {
  for (const { start, end } of cues) {
    timeSchema.parse(start);
    timeSchema.parse(end);
  }
}

/** Partition overlaps into display lanes. A release at the start time frees its lane. */
export function subtitleLanes(cues: readonly SubtitleCue[]): SubtitleCue[][] {
  validateCueTimes(cues);
  const lanes: SubtitleCue[][] = [];
  for (const { cue, lane } of nativeKernels().placeSubtitleCues(
    cues.map(({ start, end }) => ({ start, end })),
  ))
    (lanes[lane] ??= []).push(cues[cue]!);
  return lanes;
}

function subtitleGroupTextLayers(
  lanes: readonly SubtitleCue[][],
  project: Pick<Project, 'settings' | 'subtitles'>,
) {
  let offset = 0;
  return lanes.map((lane) => {
    let height = 0;
    let spacing = 0;
    const layers = lane.map((cue) => {
      const { x, y, ...style } = effectiveSubtitleStyle(project, cue.style);
      const padding =
        (style.background?.padding ?? 0) + (style.stroke?.width ?? 0);
      const text: TextLayer = {
        ...style,
        content: cue.text,
        ...(cue.emphasis?.length && { emphasis: cue.emphasis }),
      };
      const block =
        normalizeSubtitleText(cue.text).split('\n').length *
        style.fontSize *
        1.25;
      height = Math.max(height, block + padding * 2);
      spacing = Math.max(spacing, style.fontSize * 0.15);
      const duration = subtractTimes(cue.end, cue.start);
      const pop = { numerator: 3, denominator: 20 };
      const keyframes: VisualKeyframes | undefined = cue.pop
        ? {
            scale: [
              {
                time: { numerator: 0, denominator: 1 },
                value: 0.65,
                easing: 'ease-out',
              },
              {
                time: compareTimes(duration, pop) < 0 ? duration : pop,
                value: 1,
                easing: 'linear',
              },
            ],
          }
        : undefined;
      return {
        cue,
        text,
        keyframes,
        visual: {
          x,
          y: Math.max(-32768, y - offset - block / 2 - padding),
          scale: 1,
          opacity: 1,
          fit: 'contain' as const,
        },
      };
    });
    offset += height + spacing;
    return layers;
  });
}

type SubtitleTextSegment = ReturnType<
  typeof subtitleGroupTextLayers
>[number][number] & {
  id: string;
  start: RationalTime;
  end: RationalTime;
  subtitleCueId?: string;
  animationStart?: RationalTime;
};

export function subtitleTextLayers(
  project: Pick<Project, 'settings' | 'subtitles'>,
): SubtitleTextSegment[][] {
  validateCueTimes(project.subtitles?.cues ?? []);
  return compileSubtitleTextLayers(project);
}

/** Group and place positive, validated cues before applying authored typography. */
export function compileSubtitleTextLayers(
  project: Pick<Project, 'settings' | 'subtitles'>,
): SubtitleTextSegment[][] {
  const cues = project.subtitles?.cues.filter((cue) => cue.text !== '') ?? [];
  const placements = nativeKernels().placeSubtitleCues(
    cues.map(({ start, end }) => ({ start, end })),
  );
  const lanes: ReturnType<typeof subtitleGroupTextLayers> = [];
  let group: SubtitleCue[][] = [];
  let groupIndex = 0;
  const appendGroup = () => {
    for (const [lane, layers] of subtitleGroupTextLayers(
      group,
      project,
    ).entries())
      (lanes[lane] ??= []).push(...layers);
  };
  for (const placement of placements) {
    if (placement.group !== groupIndex) {
      appendGroup();
      group = [];
      groupIndex = placement.group;
    }
    (group[placement.lane] ??= []).push(cues[placement.cue]!);
  }
  appendGroup();
  return lanes.map((lane) =>
    lane.flatMap((layer) => {
      const { cue } = layer;
      const base = { ...layer, id: cue.id, start: cue.start, end: cue.end };
      if (!cue.words?.length) return [base];
      const result: SubtitleTextSegment[] = [];
      let cursor = cue.start;
      const append = (
        end: RationalTime,
        word?: NonNullable<TextLayer['activeWord']>,
      ) => {
        if (compareTimes(cursor, end) >= 0) return;
        result.push({
          ...base,
          id: `word:${cue.id}:${result.length}`,
          subtitleCueId: cue.id,
          ...(layer.keyframes && { animationStart: cue.start }),
          start: cursor,
          end,
          text: word ? { ...layer.text, activeWord: word } : layer.text,
        });
        cursor = end;
      };
      for (const word of cue.words) {
        const start = addTimes(cue.start, word.start);
        const end = addTimes(cue.start, word.end);
        append(start);
        const onset = { numerator: 1, denominator: 30 };
        if (compareTimes(subtractTimes(end, start), onset) > 0)
          append(addTimes(start, onset), {
            from: word.from,
            to: word.to,
            phase: 0,
          });
        append(end, { from: word.from, to: word.to, phase: 1 });
      }
      append(cue.end);
      return result;
    }),
  );
}
