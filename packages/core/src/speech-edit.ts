import { z } from 'zod';
import { locatePhrase, phraseSchema } from './speech-phrase.js';
import { entityIdSchema } from './project.js';
import {
  transcriptCue,
  transcriptSchema,
  validateTranscriptWindows,
  type Transcript,
} from './transcript.js';
import { addTimes, subtractTimes, type RationalTime } from './time.js';
import { parseSubtitleTime } from './subtitle-formats.js';
import { VideoDefinitionError } from './video-definition.js';

type Segment = Transcript['segments'][number];
const exact = (seconds: number) => parseSubtitleTime(seconds.toFixed(6));
const round = (seconds: number) => Math.round(seconds * 1e6) / 1e6;

function checked(input: unknown) {
  const transcript = transcriptSchema.parse(input);
  validateTranscriptWindows(transcript);
  return transcript;
}

// Never silently discard unaligned speech when extracting a partial cue.
function alignmentIssue(s: Segment) {
  if (s.review.length)
    return s.review.join(' ').trim() || 'Alignment needs review';
  if (!s.words.length) return 'No word timing';
  let offset = 0,
    end = s.start;
  for (const w of s.words) {
    if (
      w.from < offset ||
      w.to <= w.from ||
      w.to > s.text.length ||
      !s.text.slice(w.from, w.to).trim() ||
      /\p{Cs}/u.test(s.text.slice(w.from, w.to)) ||
      w.start < end ||
      w.end > s.end ||
      round(w.end) <= round(w.start)
    )
      return 'Invalid word timing';
    if (/[\p{L}\p{N}]/u.test(s.text.slice(offset, w.from)))
      return 'Unaligned text';
    offset = w.to;
    end = w.end;
  }
  if (/[\p{L}\p{N}]/u.test(s.text.slice(offset))) return 'Unaligned text';
  return undefined;
}

function excerpt(s: Segment, first: number, last: number) {
  const start = first === 0 ? 0 : s.words[first]!.from;
  const raw = s.text.slice(start, s.words[last + 1]?.from);
  const trimmed = raw.trimStart();
  return { text: trimmed.trimEnd(), from: start + raw.length - trimmed.length };
}

export function transcriptDigest(
  input: unknown,
  options: { start?: number; end?: number; gap?: number; words?: boolean } = {},
) {
  const { segments, interval } = checked(input);
  const { start = interval.start, end = interval.end, gap = 0.5 } = options;
  if (!(
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    start >= 0 &&
    end > start &&
    Number.isFinite(gap) &&
    gap >= 0
  ))
    throw new VideoDefinitionError(
      'Choose an increasing source range and a nonnegative phrase gap.',
    );
  // Match the half-open query to the same clock used for displayed rows.
  const windowStart = round(start);
  const windowEnd = round(end);
  if (windowStart === windowEnd) return [];
  const rows = [];
  for (const s of segments) {
    if (
      round(s.end) <= windowStart ||
      round(s.start) >= windowEnd ||
      (!s.text.trim() && !s.review.length && !s.words.length)
    )
      continue;
    const review = alignmentIssue(s);
    if (review) {
      rows.push({
        segment: s.id,
        start: s.start,
        end: s.end,
        text: s.text,
        review,
      });
      continue;
    }
    for (let first = 0; first < s.words.length;) {
      const a = s.words[first]!;
      if (round(a.start) >= windowEnd) break;
      if (round(a.end) <= windowStart) {
        first++;
        continue;
      }
      let last = first;
      while (
        !options.words &&
        last + 1 < s.words.length &&
        round(s.words[last + 1]!.start) < windowEnd &&
        round(s.words[last + 1]!.start - s.words[last]!.end) < gap
      )
        last++;
      rows.push({
        segment: s.id,
        first,
        last,
        start: round(a.start),
        end: round(s.words[last]!.end),
        text: excerpt(s, first, last).text,
      });
      first = last + 1;
    }
  }
  return rows;
}

const pickBase = z.strictObject({
  id: entityIdSchema,
  asset: entityIdSchema,
  segment: entityIdSchema,
  quote: z.string().optional(),
  before: z.number().nonnegative().default(0.08),
  after: z.number().nonnegative().default(0.12),
});
const indexedPickSchema = pickBase.extend({
  first: z.int().nonnegative(),
  last: z.int().nonnegative(),
});
const phrasePickSchema = pickBase.extend(phraseSchema.shape);
const picksSchema = z
  .array(z.union([indexedPickSchema, phrasePickSchema]))
  .nonempty();
export type SpeechPick = z.input<typeof indexedPickSchema>;
export type PhrasePick = z.input<typeof phrasePickSchema>;

/** One continuous source range per pick, in story order. Times are exact seconds. */
export function buildSpeechEdit(
  sources: Record<string, unknown>,
  picks: readonly (SpeechPick | PhrasePick)[],
  at: RationalTime = { numerator: 0, denominator: 1 },
) {
  const ids = new Set<string>();
  const clips = [];
  const cache = new Map<string, Map<string, Segment>>();
  const cues: ReturnType<typeof transcriptCue>[] = [];
  const review: { id: string; reason: string; at: RationalTime }[] = [];
  let cursor = at;
  for (const pick of picksSchema.parse(picks)) {
    const { id, asset, segment, quote, before, after } = pick;
    if (ids.has(id))
      throw new VideoDefinitionError('Duplicate speech pick ' + id);
    ids.add(id);
    let index = cache.get(asset);
    if (!index) {
      if (!Object.hasOwn(sources, asset))
        throw new VideoDefinitionError('Missing transcript for ' + asset);
      index = new Map(checked(sources[asset]).segments.map((s) => [s.id, s]));
      cache.set(asset, index);
    }
    const s = index.get(segment);
    if (!s) throw new VideoDefinitionError('Unknown segment ' + segment);
    const problem = alignmentIssue(s);
    if (problem) throw new VideoDefinitionError(id + ': ' + problem);
    const { first, last } =
      'phrase' in pick ? locatePhrase(id, s.text, s.words, pick) : pick;
    if (first > last || last >= s.words.length || last - first >= 128)
      throw new VideoDefinitionError(
        id + ': Choose 1–128 consecutive timed words within one segment.',
      );
    const { text, from } = excerpt(s, first, last);
    if (quote !== undefined && text !== quote)
      throw new VideoDefinitionError(
        id + ': quote changed. Check the transcript selection.',
      );
    const a = s.words[first]!,
      b = s.words[last]!;
    // Split shared air between adjacent selections so it never plays twice.
    const left = first ? (s.words[first - 1]!.end + a.start) / 2 : s.start;
    const right = s.words[last + 1]
      ? (b.end + s.words[last + 1]!.start) / 2
      : s.end;
    const start = round(Math.max(left, a.start - before)),
      end = round(Math.min(right, b.end + after));
    const sourceIn = exact(start),
      sourceOut = exact(end);
    clips.push({ id: 'clip-' + id, asset, at: cursor, sourceIn, sourceOut });
    const part = {
      ...s,
      id: 'cue-' + id,
      start,
      end,
      text,
      words: s.words.slice(first, last + 1).map((w) => ({
        ...w,
        from: Math.max(0, w.from - from),
        to: Math.min(text.length, w.to - from),
      })),
    };

    cues.push(transcriptCue(part, sourceIn, cursor));
    if (round(a.start - start) < before)
      review.push({ id, reason: 'limited lead', at: cursor });
    cursor = addTimes(cursor, subtractTimes(sourceOut, sourceIn));
    if (round(end - b.end) < after)
      review.push({ id, reason: 'limited tail', at: cursor });
  }
  return { clips, cues, review, end: cursor };
}
