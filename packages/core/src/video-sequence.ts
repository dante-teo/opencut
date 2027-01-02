import { isDeepStrictEqual } from 'node:util';
import { clipSpeed, clipSpeedSchema } from './clip-timing.js';
import {
  addTimes,
  authoredFrameRate,
  frameTime,
  frameRateSchema,
  divideRatios,
  multiplyRatios,
  subtractTimes,
  timeSchema,
  type RationalTime,
} from './time.js';
import {
  isStillAsset,
  sampledAssetIds,
  videoId,
  type VideoDefinition,
} from './video-definition.js';

type Cues = NonNullable<VideoDefinition['subtitles']>['cues'];

export type VideoSequence = Pick<
  VideoDefinition,
  'tracks' | 'markers' | 'transitions' | 'visualGroups'
> & { cues?: Cues };

export function placeSequence(
  sequence: VideoSequence,
  {
    scope,
    assets,
    at,
    frameRate,
    localFrameRate = frameRate,
    speed = { numerator: 1, denominator: 1 },
    volume = 1,
    muted = false,
  }: {
    scope: string;
    assets?: VideoDefinition['assets'];
    at: number;
    frameRate: VideoDefinition['canvas']['frameRate'];
    localFrameRate?: VideoDefinition['canvas']['frameRate'];
    speed?: RationalTime | undefined;
    volume?: number | undefined;
    muted?: boolean;
  },
): { [K in keyof VideoSequence]-?: NonNullable<VideoSequence[K]> } {
  for (const key of Object.keys(sequence)) {
    if (
      !['tracks', 'transitions', 'visualGroups', 'markers', 'cues'].includes(
        key,
      )
    )
      throw new RangeError(
        `Unsupported sequence field '${key}'. Keep project settings and assets in the host definition.`,
      );
  }
  const host = authoredFrameRate(frameRate);
  const local = frameRateSchema.parse(authoredFrameRate(localFrameRate));
  const offset = frameTime(at, host);
  const qualify = (id: string) => videoId(scope, id);
  clipSpeedSchema.parse(speed);
  if (!(Number.isFinite(volume) && volume >= 0 && volume <= 1))
    throw new RangeError('Sequence volume must be between zero and one.');
  const retime = speed.numerator !== speed.denominator;
  const convert =
    local.numerator !== host.numerator ||
    local.denominator !== host.denominator;
  const source = (value: number | RationalTime) =>
    typeof value === 'number'
      ? frameTime(value, local)
      : timeSchema.parse(value);
  const scale = (value: number | RationalTime) =>
    divideRatios(source(value), speed);
  const frames = (value: number) => {
    const count = multiplyRatios(scale(value), host);
    if (count.denominator !== 1)
      throw new RangeError(
        'Sequence markers and transitions must align to whole host frames.',
      );
    return count.numerator;
  };
  const shift = (frame: number) => {
    const result = at + frames(frame);
    if (!Number.isSafeInteger(result))
      throw new RangeError('Sequence frame exceeds safe integer range.');
    return result;
  };
  const register = (ids: Set<string>, id: string | undefined) => {
    if (!id || ids.has(id))
      throw new RangeError(
        'Sequence tracks and clips need unique explicit local IDs.',
      );
    ids.add(id);
    return qualify(id);
  };
  const reference = (ids: Set<string>, id: string) => {
    if (!ids.has(id))
      throw new RangeError(`Unknown sequence reference '${id}'.`);
    return qualify(id);
  };

  const converted = new WeakSet<object>();
  const retimeKey = (key: { time: RationalTime }) => {
    if (converted.has(key)) return;
    key.time = scale(key.time);
    converted.add(key);
  };
  const tracks = structuredClone(sequence.tracks);
  const trackIds = new Set<string>();
  const clipIds = new Set<string>();
  for (const track of tracks) {
    track.id = register(trackIds, track.id);
    if (track.type === 'audio' || track.type === 'video') {
      if (track.audioBus)
        track.audioBus = { ...track.audioBus, id: qualify(track.audioBus.id) };
      if (volume !== 1) track.volume = (track.volume ?? 1) * volume;
      if (muted) track.muted = true;
    }
    for (const clip of track.clips) {
      clip.id = register(clipIds, clip.id);
      clip.at =
        typeof clip.at === 'number' && !convert && !retime
          ? shift(clip.at)
          : addTimes(offset, scale(clip.at));
      if (!convert && !retime) continue;
      if ('propSpans' in clip && clip.propSpans) {
        if (retime)
          throw new RangeError(
            'React prop spans require normal playback speed.',
          );
        for (const span of clip.propSpans) {
          if (converted.has(span)) continue;
          converted.add(span);
          span.startFrame = frames(span.startFrame);
          span.endFrame = frames(span.endFrame);
        }
      }
      if (clip.duration !== undefined) clip.duration = scale(clip.duration);
      if (convert && clip.sourceIn !== undefined)
        clip.sourceIn = source(clip.sourceIn);
      if (convert && clip.sourceOut !== undefined)
        clip.sourceOut = source(clip.sourceOut);
      if (retime && clip.sourceOut !== undefined) {
        if (
          'text' in clip ||
          track.type === 'image' ||
          isStillAsset(assets?.[clip.asset])
        ) {
          const start = source(clip.sourceIn ?? 0);
          const span = subtractTimes(source(clip.sourceOut), start);
          clip.sourceOut = addTimes(start, scale(span));
        } else {
          clip.speed = clipSpeedSchema.parse(
            multiplyRatios(clipSpeed(clip), speed),
          );
        }
      }
      for (const name of ['fadeIn', 'fadeOut'] as const) {
        const fade = clip[name];
        if (fade !== undefined)
          clip[name] =
            typeof fade === 'number'
              ? { duration: scale(fade) }
              : { ...fade, duration: scale(fade.duration) };
      }
      if (retime) {
        for (const channel of Object.values(clip.keyframes ?? {}))
          for (const key of channel ?? []) retimeKey(key);
        for (const key of clip.gainKeys ?? []) retimeKey(key);
      }
    }
  }
  const transitions = structuredClone(sequence.transitions ?? []);
  for (const transition of transitions) {
    transition.frames = frames(transition.frames);
    transition.id = qualify(transition.id);
    if (transition.kind === 'cross-dissolve') {
      transition.from = reference(clipIds, transition.from);
      transition.to = reference(clipIds, transition.to);
    } else transition.clipId = reference(clipIds, transition.clipId);
  }
  const visualGroups = structuredClone(sequence.visualGroups ?? []);
  for (const group of visualGroups) {
    group.id = qualify(group.id);
    group.tracks = group.tracks.map((id) => reference(trackIds, id));
    if (group.matte !== undefined)
      group.matte = reference(trackIds, group.matte);
  }
  const cues = structuredClone(sequence.cues ?? []);
  for (const cue of cues) {
    cue.id = qualify(cue.id);
    cue.start = addTimes(offset, scale(cue.start));
    cue.end = addTimes(offset, scale(cue.end));
    if (retime)
      for (const word of cue.words ?? []) {
        if (converted.has(word)) continue;
        converted.add(word);
        word.start = scale(word.start);
        word.end = scale(word.end);
      }
  }
  const markers = (sequence.markers ?? []).map((marker) => ({
    ...marker,
    id: qualify(marker.id),
    frame: shift(marker.frame),
  }));
  return { tracks, transitions, visualGroups, cues, markers };
}

export function sequence(...shots: VideoDefinition[]): VideoDefinition {
  const first = shots[0];
  if (!first) throw new Error('A sequence needs at least one shot.');
  const canvas = { ...first.canvas };
  delete canvas.durationFrames;
  const tracks: VideoDefinition['tracks'] = [];
  const transitions: NonNullable<VideoDefinition['transitions']> = [];
  const markers: NonNullable<VideoDefinition['markers']> = [];
  const visualGroups: NonNullable<VideoDefinition['visualGroups']> = [];
  const assets: NonNullable<VideoDefinition['assets']> = {};
  const fonts: NonNullable<VideoDefinition['fonts']> = {};
  const cues: Cues = [];
  const catalogIds = new Set<string>();
  let at = 0;
  for (const [index, shot] of shots.entries()) {
    const { durationFrames, ...settings } = shot.canvas;
    if (!durationFrames || !isDeepStrictEqual(canvas, settings))
      throw new Error('Shots need matching canvases and explicit durations.');
    if (
      shot.professionalMix ||
      shot.musicComparison ||
      shot.audioProcessing ||
      shot.timing ||
      shot.layoutAssertions ||
      !isDeepStrictEqual(first.subtitles?.style, shot.subtitles?.style)
    )
      throw new Error(
        'Apply global timing, assertions, subtitle style and mixing on the sequence.',
      );
    const referenced = sampledAssetIds(shot.assets);
    for (const track of shot.tracks)
      for (const clip of track.clips)
        if ('asset' in clip) referenced.add(clip.asset);
    for (const id of referenced) {
      if (Object.hasOwn(shot.assets ?? {}, id)) continue;
      catalogIds.add(id);
    }
    for (const [dest, src] of [
      [assets, shot.assets],
      [fonts, shot.fonts],
    ] as const) {
      for (const [id, item] of Object.entries(src ?? {})) {
        if (Object.hasOwn(dest, id) && !isDeepStrictEqual(dest[id], item))
          throw new Error('Conflicting shot resource: ' + id);
        Object.defineProperty(dest, id, {
          value: item,
          enumerable: true,
          configurable: true,
        });
      }
    }
    const placed = placeSequence(
      {
        tracks: shot.tracks,
        transitions: shot.transitions,
        markers: shot.markers,
        visualGroups: shot.visualGroups,
        cues: shot.subtitles?.cues ?? [],
      },
      { scope: 'shot' + index, at, frameRate: canvas.frameRate },
    );
    tracks.push(...placed.tracks);
    transitions.push(...placed.transitions);
    markers.push(...placed.markers);
    visualGroups.push(...placed.visualGroups);
    cues.push(...placed.cues);
    at += durationFrames;
  }
  for (const id of catalogIds)
    if (Object.hasOwn(assets, id))
      throw new Error('Conflicting shot resource: ' + id);
  return {
    canvas: { ...canvas, durationFrames: at },
    assets,
    fonts,
    tracks,
    transitions,
    markers,
    visualGroups,
    ...(cues.length && { subtitles: { ...first.subtitles!, cues } }),
  };
}
