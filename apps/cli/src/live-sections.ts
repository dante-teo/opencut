import type { CompiledVideo } from '@opencut/core/video';
import type { LiveOptions } from './live-preview.js';
import { hashJson } from '@opencut/core/video-live';

type Plan = Awaited<ReturnType<CompiledVideo['resolveRender']>>;

// The ordinary mix can omit track IDs. Graphic analysis selects clips by
// project track even when a move leaves the mixed audio unchanged. Attach
// that selection to cache identities only, never to the renderer's layer key.
export function previewDependencies(
  plan: Plan,
  clips: readonly { id: string; trackId: string }[],
): Plan {
  let tracks: Map<string, string> | undefined;
  const members = new Map<string, string[]>();
  function bind<T extends Plan['visualClips'][number]>(clip: T): T {
    const graphic = clip.graphic;
    const source = graphic?.audioAnalysis?.source;
    if (!graphic || !source || source === 'mix') return clip;
    tracks ??= new Map(clips.map(({ id, trackId }) => [id, trackId]));
    let ids = members.get(source.track);
    if (!ids) {
      ids = plan.audioClips
        .filter(({ clipId }) => tracks?.get(clipId) === source.track)
        .map(({ clipId }) => clipId);
      members.set(source.track, ids);
    }
    return {
      ...clip,
      graphic: { ...graphic, key: hashJson([graphic.key, source.track, ids]) },
    };
  }
  const visualClips = plan.visualClips.map(bind);
  const visualTransitions = plan.visualTransitions?.map((t) => ({
    ...t,
    layers: t.layers.map(bind),
  }));
  return members.size
    ? { ...plan, visualClips, ...(visualTransitions && { visualTransitions }) }
    : plan;
}

type Settings = Pick<
  LiveOptions,
  'file' | 'size' | 'quality' | 'frameRateLimit'
> & {
  renderer: string | null;
  audioComparison: 'before' | 'after' | undefined;
  quick: boolean;
};

// A cut must be on both frame grids for FFmpeg to copy packets between
// sections. Keep the opener short even if the first common tick is far away.
function playbackGrid(
  { numerator, denominator }: Plan['frameRate'],
  limit: Settings['frameRateLimit'],
) {
  let period = 1n;
  if (limit) {
    const divisor = BigInt(numerator) * BigInt(limit.denominator);
    let a = divisor,
      b = BigInt(limit.numerator) * BigInt(denominator);
    if (b < divisor) {
      while (b !== 0n) [a, b] = [b, a % b];
      period = divisor / a;
    }
  }
  const step = Number(period) <= numerator / denominator ? Number(period) : 1;
  const span =
    step * Math.max(1, Math.round((5 * numerator) / (step * denominator)));
  const opening =
    step * Math.max(1, Math.ceil(numerator / (3 * step * denominator)));
  return {
    next: (start: number) =>
      start === 0 ? opening : (Math.floor(start / span) + 1) * span,
    aligned: (frames: number) => BigInt(frames) % period === 0n,
  };
}

// Hash resolved layers, including bundle keys, evaluated props and embedded
// media identities. A dynamic scene is atomic unless authored as separate clips.
export function planPlayback(
  plan: Plan,
  identity: CompiledVideo['sourceIdentity'],
  settings: Settings,
  bindings: ReadonlyMap<string, string> = new Map(),
) {
  const {
    file,
    renderer,
    size,
    frameRateLimit,
    quality,
    audioComparison,
    quick,
  } = settings;
  const controls = [
    file,
    renderer,
    size,
    frameRateLimit,
    quality,
    audioComparison,
    quick,
  ];
  const {
    frameCount,
    visualClips,
    visualTransitions,
    audioClips,
    musicComparison,
    professionalMix,
    width,
    height,
    frameRate,
    backgroundColor,
    visualGroups,
  } = plan;
  const canvas = { width, height, frameRate, backgroundColor, visualGroups };
  const { numerator, denominator } = canvas.frameRate;
  const grid = playbackGrid(frameRate, frameRateLimit);
  // Private snapshot names are random on every launch. Bind those paths
  // to the verified original file identity and demuxer suffix instead.
  const bind = <T extends { path?: string | undefined }>(clip: T) => {
    const source = clip.path && bindings.get(clip.path);
    return source
      ? [{ ...clip, path: undefined }, source]
      : [clip, clip.path && identity(clip.path)];
  };
  // Generated clip IDs can change when a sibling is appended. Only
  // transition ownership and routed sound depend on those IDs.
  const layer = ({ clipId, ...clip }: Plan['visualClips'][number]) => [
    visualTransitions?.some((t) => t.afterClipId === clipId) ? clipId : null,
    bind(clip),
  ];
  // Mastering, routed effects and source sample windows can depend on audio
  // outside the requested interval. Keep their full context separate from video.
  const globalMix =
    professionalMix ||
    musicComparison ||
    audioClips.some(
      (c) =>
        c.deliveryMaster ||
        c.vocalMix ||
        c.audioBus ||
        c.tempoRunId ||
        c.effects?.length ||
        c.stemRoute ||
        c.retiming,
    );
  const audio = hashJson([
    audioClips.map(bind),
    professionalMix,
    musicComparison,
    globalMix && frameCount,
  ]);
  // Include limiter release and lookahead, rounding sub-frame overlaps outwards.
  const history = Math.ceil((0.05 * numerator) / denominator);
  const ahead = Math.ceil((0.005 * numerator) / denominator);
  const sections = [];
  for (let start = 0; start < frameCount;) {
    const end = Math.min(frameCount, grid.next(start));
    const visible = visualClips.filter(
      (c) =>
        c.timelineStartFrame < end &&
        c.timelineStartFrame + c.frameCount > start,
    );
    const transitions = visualTransitions?.filter((t) =>
      t.layers.some(
        ({ ramp }) => ramp.startFrame < end && ramp.endFrame > start,
      ),
    );
    const reactive = [
      ...visible,
      ...(transitions ?? []).flatMap((t) => t.layers),
    ].some((c) => c.graphic?.audioAnalysis);
    // With no sound or moving layers, a held title or empty canvas has
    // identical packets anywhere on the timeline for the same duration.
    const held =
      !globalMix &&
      !audioClips.length &&
      !transitions?.length &&
      visible.every(
        (c) =>
          c.text &&
          !c.animation &&
          c.timelineStartFrame <= start &&
          c.timelineStartFrame + c.frameCount >= end,
      );
    const picture = hashJson([
      canvas,
      controls,
      held ? ['hold', end - start] : [start, end],
      visible.map((c) =>
        layer(
          held
            ? {
                ...c,
                timelineStartFrame: 0,
                sourceStartFrame: 0,
                frameCount: end - start,
              }
            : c,
        ),
      ),
      transitions?.map((t) => [t.afterClipId, t.layers.map(bind)]) ?? [],
      reactive && [audio, frameCount],
    ]);
    const sound = globalMix
      ? audio
      : audioClips
          .filter(
            (c) =>
              c.timelineStartFrame < end + ahead &&
              c.timelineStartFrame + c.frameCount > start - history,
          )
          .map((c) => bind({ ...c, clipId: undefined }));
    sections.push({ start, end, picture, key: hashJson([picture, sound]) });
    start = end;
  }
  return {
    sections,
    canJoin: sections.every(({ start, end }) => grid.aligned(end - start)),
    mixKey: hashJson([audio, frameCount, frameRate, audioComparison]),
  };
}
