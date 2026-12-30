import type { CompiledVideo } from '@opencut/core/video';
import type { LiveOptions } from './live-preview.js';
import { hashJson } from '@opencut/core/video-live';

type Plan = Awaited<ReturnType<CompiledVideo['resolveRender']>>;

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
  review?: boolean | undefined;
  subtitleRasters?: ReadonlyMap<Plan['visualClips'][number], string>;
};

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
    span,
    next: (start: number) =>
      start === 0 ? opening : (Math.floor(start / span) + 1) * span,
    aligned: (frames: number) => BigInt(frames) % period === 0n,
  };
}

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
  const review = settings.review;
  if (review)
    controls.push(
      'review-picture',
      grid.aligned(frameCount) ? null : String(frameCount),
    );
  const bind = <T extends { path?: string | undefined }>(clip: T) => {
    const source = clip.path && bindings.get(clip.path);
    return source
      ? [{ ...clip, path: undefined }, source]
      : [clip, clip.path && identity(clip.path)];
  };
  const layer = (
    input: Plan['visualClips'][number],
    start: number,
    end: number,
  ) => {
    const { clipId, ...clip } = input;
    const transitionOwner = visualTransitions?.some(
      (t) => t.afterClipId === clipId,
    );
    const raster = review && settings.subtitleRasters?.get(input);
    if (raster && clip.text) clip.text = { ...clip.text, embeddedFont: raster };
    if (
      review &&
      !transitionOwner &&
      clip.path &&
      !clip.graphic &&
      !clip.animation &&
      !clip.retiming &&
      !clip.freezeFrame
    ) {
      const from = Math.max(start, clip.timelineStartFrame);
      const to = Math.min(end, clip.timelineStartFrame + clip.frameCount);
      clip.sourceStartFrame += from - clip.timelineStartFrame;
      clip.timelineStartFrame = from;
      clip.frameCount = to - from;
    }
    return [transitionOwner ? clipId : null, bind(clip)];
  };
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
  const history = Math.ceil((0.05 * numerator) / denominator);
  const ahead = Math.ceil((0.005 * numerator) / denominator);
  const sections = [];
  const mixKey = hashJson([audio, frameCount, frameRate, audioComparison]);
  if (
    review &&
    (frameCount < grid.span + numerator / denominator ||
      frameCount > 150 * grid.span)
  )
    return { sections: [], canJoin: false, mixKey };
  for (let start = 0; start < frameCount;) {
    const next = review && start === 0 ? grid.span : grid.next(start);
    const end =
      review && frameCount - next < numerator / denominator
        ? frameCount
        : Math.min(frameCount, next);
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
    const held =
      !review &&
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
          start,
          end,
        ),
      ),
      transitions?.map((t) => [t.afterClipId, t.layers.map(bind)]) ?? [],
      reactive && [audio, frameCount],
    ]);
    const sound = review
      ? null
      : globalMix
        ? audio
        : audioClips
            .filter(
              (c) =>
                c.timelineStartFrame < end + ahead &&
                c.timelineStartFrame + c.frameCount > start - history,
            )
            .map((c) => bind({ ...c, clipId: undefined }));
    sections.push({
      start,
      end,
      picture,
      key: review ? picture : hashJson([picture, sound]),
    });
    start = end;
  }
  return {
    sections,
    canJoin:
      !!review || sections.every(({ start, end }) => grid.aligned(end - start)),
    mixKey,
  };
}
