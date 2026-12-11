import { lstat } from 'node:fs/promises';
import type { TimelinePlan } from '@opencut/media';
import { findMediaEntry, mediaCacheMissReason } from './video-media-cache.js';

type Range = TimelinePlan['ranges'][number];
type Decision = { status: 'reuse' | 'rebuild'; reason: string };

/** A repeated miss will be produced by its first occurrence in this render. */
export function decideRange(
  { key, pending }: Range,
  reuseSaved: boolean,
  cache: string | undefined,
  earlier: ReadonlyMap<string, Decision>,
): Decision | { status: 'lookup'; cache: string; key: string } {
  if (reuseSaved) return { status: 'reuse', reason: 'verified-saved-picture' };
  if (pending)
    return { status: 'rebuild', reason: 'recipe-artifact-needed-for-key' };
  if (!cache || !key)
    return { status: 'rebuild', reason: 'picture-cache-disabled' };
  const previous = earlier.get(key);
  return previous?.status === 'rebuild'
    ? { status: 'reuse', reason: 'scheduled-earlier-range' }
    : (previous ?? { status: 'lookup', cache, key });
}

export async function inspectPictureRanges(
  timeline: Pick<TimelinePlan, 'ranges' | 'pictureRangeLimit'>,
  cache: string | undefined,
  reuseSaved: boolean,
  signal: AbortSignal,
) {
  const lookups = new Map<string, Decision>();
  let observedBytes = 0;
  const pictureRanges = [];
  for (const range of timeline.ranges) {
    signal.throwIfAborted();
    const { key, pending, startFrame, endFrame } = range;
    let decision = decideRange(range, reuseSaved, cache, lookups);
    if (decision.status === 'lookup') {
      const { cache, key } = decision;
      const found = await findMediaEntry(cache, key, 'mkv', signal);
      if (found) observedBytes += (await lstat(found.entry.metadata.path)).size;
      decision = found
        ? { status: 'reuse', reason: 'verified-cache-entry' }
        : { status: 'rebuild', reason: await mediaCacheMissReason(cache, key) };
      lookups.set(key, decision);
    }
    pictureRanges.push({
      startFrame,
      endFrame,
      ...decision,
      ...(key && !pending && { key }),
      ...(pending && { recipeAssets: pending }),
      ...(decision.status === 'rebuild' &&
        endFrame - startFrame > timeline.pictureRangeLimit && {
          timeoutRisk: 'large-picture-range',
        }),
    });
  }
  const pictureFramesToBuild = pictureRanges.reduce(
    (total, range) =>
      total +
      (range.status === 'rebuild' ? range.endFrame - range.startFrame : 0),
    0,
  );
  return { pictureRanges, pictureFramesToBuild, observedBytes };
}
