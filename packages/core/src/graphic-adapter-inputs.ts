import { z } from 'zod';
import { bounded as limit } from './motion-schema.js';

export const intrinsicRangeSchema = z.enum(['hold', 'loop', 'error']);

const object = z.looseObject({});
const shape = object.extend({ ty: z.string() });
const vectorClock = z.object({
  w: z.int().min(1).max(3840),
  h: z.int().min(1).max(3840),
  fr: limit(1, 120),
  ip: limit(0, 72000),
  op: limit(0, 72000),
  assets: z.array(z.never()).max(0).optional(),
  layers: z
    .array(
      z.object({
        ty: z.literal(4),
        ddd: z.literal(0).optional(),
        bm: z.literal(0).optional(),
        sr: z.literal(1).optional(),
        tt: z.never().optional(),
        td: z.never().optional(),
        parent: z.never().optional(),
        ef: z.never().optional(),
        masksProperties: z.array(z.never()).max(0).optional(),
        shapes: z.array(z.unknown()).max(256),
      }),
    )
    .min(1)
    .max(32),
  ddd: z.literal(0).optional(),
  fonts: z.never().optional(),
  chars: z.never().optional(),
});

function walkAsset(
  value: unknown,
  visit: (key: string, item: unknown) => void,
) {
  const pending: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  let entries = 0;
  while (pending.length) {
    const current = pending.pop()!;
    if (!current.value || typeof current.value !== 'object') continue;
    if (current.depth > 32 || entries > 120000)
      throw new Error('Asset exceeds its nesting or entry limit.');
    for (const [key, item] of Object.entries(current.value)) {
      if (++entries > 120000) throw new Error('Asset exceeds its entry limit.');
      visit(key, item);
      if (item && typeof item === 'object')
        pending.push({ value: item, depth: current.depth + 1 });
    }
  }
}

export function readLottieClock(bytes: Buffer) {
  if (bytes.length > 4 * 1024 * 1024)
    throw new Error('Lottie assets are limited to 4 MiB.');
  const value: unknown = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes),
  );
  walkAsset(value, (key, item) => {
    if (
      (key === 'x' && typeof item === 'string') ||
      key === 'expression' ||
      key === 'expressions'
    )
      throw new Error('Lottie expressions are unsupported.');
    if (key === 'refId' || key === 'tm' || key === 'sy')
      throw new Error(
        `Unsupported Lottie reference or playback feature '${key}'.`,
      );
  });
  const result = vectorClock.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    throw new Error(
      `Unsupported Lottie feature at '${issue.path.join('.') || 'root'}': ${issue.message}`,
    );
  }
  const { fr, ip, op, layers } = result.data;
  if (ip >= op || op - ip > fr * 600)
    throw new Error(
      'Lottie needs increasing in/out frames and a duration of at most 600 seconds.',
    );
  const available = new Set(['gr', 'el', 'rc', 'sh', 'fl', 'st', 'tr', 'tm']);
  let count = 0;
  const pending = layers.flatMap(({ shapes }) => shapes);
  while (pending.length) {
    const item = shape.parse(pending.pop());
    if (++count > 1024)
      throw new Error('Lottie assets may use at most 1,024 shapes.');
    if (
      !available.has(item.ty) ||
      (Object.hasOwn(item, 'd') && Array.isArray(item.d))
    )
      throw new Error(
        `Unsupported Lottie shape or dashed stroke '${item.ty}'.`,
      );
    if (item.ty === 'gr')
      pending.push(...z.array(z.unknown()).max(256).parse(item.it));
  }
  return { fr, ip, op };
}
