import { clipDuration } from './clip-timing.js';
import { requireProject, type Project } from './project.js';
import { addTimes, compareValidatedTimes, frameTime } from './time.js';

const ZERO = { numerator: 0, denominator: 1 };

/** Track insertion order, then exact timeline start order. No media access or mutation. */
export function listTimeline(project: Project) {
  return listValidatedTimeline(requireProject(project));
}

/** Listing for projects already validated by the definition compiler. */
export function listValidatedTimeline(validated: Project) {
  let duration =
    validated.settings.durationFrames === undefined
      ? ZERO
      : frameTime(
          validated.settings.durationFrames,
          validated.settings.frameRate,
        );
  const byTrack = Map.groupBy(validated.clips, (clip) => clip.trackId);
  const tracks = validated.tracks.map((track) => ({
    ...track,
    clips: (byTrack.get(track.id) ?? [])
      .sort((a, b) => compareValidatedTimes(a.timelineStart, b.timelineStart))
      .map((clip) => {
        const length = clipDuration(clip);
        const timelineEnd = addTimes(clip.timelineStart, length);
        if (compareValidatedTimes(timelineEnd, duration) > 0)
          duration = timelineEnd;
        return { ...clip, duration: length, timelineEnd };
      }),
  }));
  for (const cue of validated.subtitles?.cues ?? []) {
    if (compareValidatedTimes(cue.end, duration) > 0) duration = cue.end;
  }
  return {
    frameRate: validated.settings.frameRate,
    duration,
    tracks,
    ...(validated.subtitles ? { subtitles: validated.subtitles } : {}),
    ...(validated.transitions ? { transitions: validated.transitions } : {}),
    ...(validated.timing && { timing: validated.timing }),
    ...(validated.markers ? { markers: validated.markers } : {}),
  };
}
