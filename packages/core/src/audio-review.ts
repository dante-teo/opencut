import { z } from 'zod';
const interval = {
  id: z.string().trim().min(1),
  startFrame: z.int().nonnegative(),
  endFrame: z.int().positive(),
};
const ordered = (r: { startFrame: number; endFrame: number }) =>
  r.startFrame < r.endFrame;
export const audioReviewSchema = z.strictObject({
  expectedSpeech: z
    .array(
      z
        .strictObject({
          ...interval,
          thresholdDbfs: z.number().min(-180).max(0).default(-60),
          minimumSeconds: z.number().positive().default(0.3),
        })
        .refine(ordered),
    )
    .max(128)
    .default([]),
  intentionalPauses: z
    .array(z.strictObject(interval).refine(ordered))
    .max(128)
    .default([]),
});
type Intent = z.output<typeof audioReviewSchema>;
type Span = { start: number; end: number };
export function audibleParts(range: Span, pauses: Span[]) {
  let parts = [range];
  for (const pause of pauses)
    parts = parts.flatMap(({ start, end }) =>
      pause.end <= start || pause.start >= end
        ? [{ start, end }]
        : [
            ...(start < pause.start ? [{ start, end: pause.start }] : []),
            ...(end > pause.end ? [{ start: pause.end, end }] : []),
          ],
    );
  return parts;
}

type Read = (start: number, length: number) => Promise<Float32Array>;
export async function reviewSpeech(
  intent: Intent,
  at: (i: number) => number,
  signal: AbortSignal,
  decoded?: { rate: number; count: number; read: Read },
) {
  const issues: (Span &
    Intent['expectedSpeech'][number] & {
      classification: 'heuristic' | 'unavailable';
      peakDbfs?: number | null;
    })[] = [];
  const times = (
    r: Intent['expectedSpeech'][number] | Intent['intentionalPauses'][number],
  ) => ({ start: at(r.startFrame), end: at(r.endFrame) });
  const pauses = intent.intentionalPauses.map(times);
  for (const speech of intent.expectedSpeech) {
    for (const part of audibleParts(times(speech), pauses)) {
      if (!decoded) {
        issues.push({ ...speech, ...part, classification: 'unavailable' });
        continue;
      }
      const { rate, count, read } = decoded;
      const first = Math.round(part.start * rate),
        end = Math.round(part.end * rate);
      const threshold = Math.fround(10 ** (speech.thresholdDbfs / 20));
      let start = first,
        peak = 0;
      function close(i: number) {
        if ((i - start) / rate >= speech.minimumSeconds) {
          if (issues.length >= 4096)
            throw new RangeError(
              'Too many speech findings. Split ranges or increase minimumSeconds.',
            );
          issues.push({
            ...speech,
            start: Math.max(part.start, start / rate),
            end: Math.min(part.end, i / rate),
            classification: 'heuristic',
            peakDbfs: peak ? 20 * Math.log10(peak) : null,
          });
        }
        peak = 0;
        start = i + 1;
      }
      let cursor = first;
      while (cursor < Math.min(end, count)) {
        signal.throwIfAborted();
        const block = await read(
          cursor,
          Math.min(65536, end - cursor, count - cursor),
        );
        if (!block.length) break;
        for (const sample of block) {
          const value = Math.abs(sample);
          if (value >= threshold) close(cursor);
          else peak = Math.max(peak, value);
          cursor++;
        }
      }
      close(cursor);
      if (cursor < end || end === first)
        issues.push({
          ...speech,
          start:
            cursor === first ? part.start : Math.max(part.start, cursor / rate),
          end: part.end,
          classification: 'unavailable',
        });
    }
  }
  return issues;
}
