import { nativeKernels } from '@opencut/media/native-kernels';
import { clipDuration } from './clip-timing.js';
import { validateProject, type Project, type TimelineClip } from './project.js';
import { addTimes, frameTime } from './time.js';

const ZERO = { numerator: 0, denominator: 1 };

/** Track insertion order, then exact timeline start order. No media access or mutation. */
export function listTimeline(project: Project) {
  const result = validateProject(project);
  if (!result.success) throw result.error;
  return listValidatedTimeline(result.project);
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
  const { compareTimelineTimes } = nativeKernels();
  const byTrack = new Map<string, TimelineClip[]>();
  for (const clip of validated.clips) {
    const clips = byTrack.get(clip.trackId);
    if (clips) clips.push(clip);
    else byTrack.set(clip.trackId, [clip]);
  }
  const tracks = validated.tracks.map((track) => ({
    ...track,
    clips: (byTrack.get(track.id) ?? [])
      .sort((a, b) => compareTimelineTimes(a.timelineStart, b.timelineStart))
      .map((clip) => {
        const length = clipDuration(clip);
        const timelineEnd = addTimes(clip.timelineStart, length);
        if (compareTimelineTimes(timelineEnd, duration) > 0)
          duration = timelineEnd;
        return { ...clip, duration: length, timelineEnd };
      }),
  }));
  for (const cue of validated.subtitles?.cues ?? []) {
    if (compareTimelineTimes(cue.end, duration) > 0) duration = cue.end;
  }
  return {
    frameRate: validated.settings.frameRate,
    duration,
    tracks,
    ...(validated.subtitles ? { subtitles: validated.subtitles } : {}),
    ...(validated.transitions ? { transitions: validated.transitions } : {}),
    ...(validated.markers ? { markers: validated.markers } : {}),
  };
}
