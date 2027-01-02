import { z } from 'zod';
import { frameRateSchema } from './time.js';
import { lstat } from 'node:fs/promises';
import type { TimelinePlan } from '@opencut/media';
import { findMediaEntry, mediaCacheMissReason } from './video-media-cache.js';

type Range = TimelinePlan['ranges'][number];
type Decision = { status: 'reuse' | 'rebuild'; reason: string };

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
    const framesToBuild =
      decision.status === 'rebuild' ? endFrame - startFrame : 0;
    pictureRanges.push({
      startFrame,
      endFrame,
      ...decision,
      ...(range.dependencies && { dependencies: range.dependencies }),
      ...(key && !pending && { key }),
      ...(pending && { recipeAssets: pending }),
      ...(framesToBuild > timeline.pictureRangeLimit && {
        timeoutRisk: 'large-picture-range',
      }),
    });
  }
  const pictureCacheSummary = pictureReuseSummary(pictureRanges);
  return {
    pictureRanges,
    pictureCacheSummary,
    pictureFramesToBuild: pictureCacheSummary.rebuildFrames,
    observedBytes,
  };
}

export function deliveryWork(
  summary: ReturnType<typeof pictureReuseSummary>,
  blocked: boolean,
  savedPicture: boolean,
  approvedAudio: boolean,
) {
  return {
    picture: {
      generatedFrames: blocked ? 0 : summary.rebuildFrames,
      reusedFrames: blocked
        ? 0
        : summary.verifiedFrames + summary.scheduledFrames,
    },
    videoEncoding: blocked ? 'blocked' : savedPicture ? 'copy' : 'encode',
    audio: blocked ? 'blocked' : approvedAudio ? 'copy' : 'mix-and-encode',
    mux: blocked ? 'blocked' : 'run',
  };
}

export function pictureReuseSummary(
  ranges: readonly (Decision & { startFrame: number; endFrame: number })[],
) {
  let totalFrames = 0;
  let verifiedFrames = 0;
  let scheduledFrames = 0;
  const rebuildRanges: {
    startFrame: number;
    endFrame: number;
    reason: string;
  }[] = [];
  for (const { startFrame, endFrame, status, reason } of ranges) {
    const count = endFrame - startFrame;
    totalFrames += count;
    if (status === 'rebuild') {
      const previous = rebuildRanges.at(-1);
      if (previous?.endFrame === startFrame && previous.reason === reason)
        previous.endFrame = endFrame;
      else rebuildRanges.push({ startFrame, endFrame, reason });
    } else if (reason === 'scheduled-earlier-range') scheduledFrames += count;
    else verifiedFrames += count;
  }
  return {
    totalFrames,
    verifiedFrames,
    scheduledFrames,
    verifiedPercent: totalFrames
      ? Number(((100 * verifiedFrames) / totalFrames).toFixed(2))
      : null,
    rebuildFrames: totalFrames - verifiedFrames - scheduledFrames,
    rebuildRanges,
  };
}

const baselineLayer = z.object({
  clipId: z.string(),
  sourceKey: z.string(),
  layerKey: z.string(),
  fontKey: z.string().optional(),
});

type Layer = z.infer<typeof baselineLayer>;

function layerChange(left: Layer | undefined, right: Layer | undefined) {
  if (
    left?.sourceKey === right?.sourceKey &&
    left?.layerKey === right?.layerKey &&
    left?.fontKey === right?.fontKey
  )
    return null;
  if (!left || !right || left.clipId !== right.clipId) return 'layer-stack';
  if (left.sourceKey !== right.sourceKey) return 'source';
  if (left.fontKey !== right.fontKey) return 'font';
  return 'layer-samples';
}

const baseline = z.object({
  composition: z.object({ frameRate: frameRateSchema }),
  pictureRanges: z.array(
    z.object({
      startFrame: z.int().nonnegative(),
      endFrame: z.int().positive(),
      dependencies: z
        .object({
          settingsKey: z.string(),
          compositionKey: z.string(),
          layers: z.array(baselineLayer),
        })
        .optional(),
    }),
  ),
});

export function comparePicturePlans(
  previous: unknown,
  current: {
    composition: { frameRate: z.infer<typeof frameRateSchema> };
    pictureRanges: Awaited<
      ReturnType<typeof inspectPictureRanges>
    >['pictureRanges'];
  },
) {
  const before = baseline.parse(previous);
  const a = before.composition.frameRate,
    b = current.composition.frameRate;
  const sameClock =
    BigInt(a.numerator) * BigInt(b.denominator) ===
    BigInt(b.numerator) * BigInt(a.denominator);
  const prior = new Map(before.pictureRanges.map((r) => [r.startFrame, r]));
  return current.pictureRanges
    .filter((r) => r.status === 'rebuild')
    .map(({ startFrame, endFrame, dependencies: next }) => {
      const range = { startFrame, endFrame };
      if (!sameClock) return { ...range, changes: ['composition-rate'] };
      const match = prior.get(startFrame);
      if (match?.endFrame !== endFrame)
        return { ...range, changes: ['range-boundaries'] };
      const old = match.dependencies;
      if (!old || !next)
        return { ...range, changes: ['dependencies-unavailable'] };
      const changes = new Set<string>();
      const clips = new Set<string>();
      if (old.settingsKey !== next.settingsKey) changes.add('settings');
      if (old.compositionKey !== next.compositionKey)
        changes.add('composition');
      const count = Math.max(old.layers.length, next.layers.length);
      for (let i = 0; i < count; i++) {
        const left = old.layers[i];
        const right = next.layers[i];
        const change = layerChange(left, right);
        if (!change) continue;
        if (left) clips.add(left.clipId);
        if (right) clips.add(right.clipId);
        changes.add(change);
      }
      return { ...range, changes: [...changes], clipIds: [...clips] };
    });
}
