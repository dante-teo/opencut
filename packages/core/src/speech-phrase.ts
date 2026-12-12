import { z } from 'zod';
import { VideoDefinitionError } from './video-authoring-result.js';

export const phraseSchema = z.strictObject({
  phrase: z.string().trim().min(1),
  repeat: z
    .strictObject({
      occurrence: z.int().positive(),
      count: z.int().positive(),
    })
    .optional(),
});

export type SpeechPhrase = z.input<typeof phraseSchema>;

/** Match literal, whole aligned tokens, including the original separators between them. */
export function locatePhrase(
  id: string,
  text: string,
  words: readonly { from: number; to: number }[],
  { phrase, repeat }: SpeechPhrase,
) {
  const starts = new Map<number, number>();
  const matches = [];
  let cursor = 0;
  for (const [i, { from, to }] of words.entries()) {
    if (/[\p{L}\p{M}\p{N}]/u.test(text.slice(cursor, from)))
      throw new VideoDefinitionError(id + ': unaligned text before word ' + i);
    const raw = text.slice(from, to);
    // Each aligned end has just one possible start for a literal of this length.
    starts.set(to - raw.trimStart().length, i);
    const start = from + raw.trimEnd().length - phrase.length;
    const first = starts.get(start);
    if (first !== undefined && text.startsWith(phrase, start))
      matches.push({ first, last: i });
    cursor = to;
  }
  if (/[\p{L}\p{M}\p{N}]/u.test(text.slice(cursor)))
    throw new VideoDefinitionError(id + ': unaligned text after timed words');
  const { occurrence, count } = repeat ?? { occurrence: 1, count: 1 };
  const selected = matches[occurrence - 1];
  if (!selected || matches.length !== count)
    throw new VideoDefinitionError(
      `${id}: found ${matches.length} aligned matches for ${JSON.stringify(phrase)}; expected ${count}. Check the words or specify repeat { occurrence, count } (one-based).`,
    );
  return selected;
}
