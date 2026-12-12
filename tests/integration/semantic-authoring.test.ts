import { expect, it } from 'vitest';
import { coffee } from '../../examples/video/coffee.video.js';
import { compileDeclaredTimeline } from '../../packages/core/src/video-compiler.js';
import { parseVideoDefinition } from '../../packages/core/src/video-definition.js';
import { resolveTransition } from '../../packages/core/src/transitions.js';
import { frameTime } from '../../packages/core/src/time.js';
import { videoExample } from '../fixture-paths.js';

it('recompiles a revised take without moving the wrong word or changing the B-roll in point', async () => {
  for (const [revised, hit, end] of [
    [false, 18, 36],
    [true, 42, 66],
  ] as const) {
    const definition = parseVideoDefinition(coffee(revised, 'Pour'));
    const project = await compileDeclaredTimeline(
      { path: videoExample('coffee.video.ts'), definition },
      {},
    );
    const rate = project.settings.frameRate;
    const clips = new Map(project.clips.map((clip) => [clip.id, clip]));
    const start = frameTime(hit, rate);
    for (const id of ['badge', 'hit', 'pour'])
      expect(clips.get(id)?.timelineStart).toEqual(start);
    expect(clips.get('pour')?.sourceIn).toEqual(frameTime(12, rate));
    expect(clips.get('pour')?.sourceOut).toEqual(
      frameTime(12 + end - hit, rate),
    );
    expect(project.subtitles?.cues[0]).toMatchObject({
      text: 'pour',
      start,
      end: frameTime(end, rate),
    });
    expect(project.markers?.[0]?.frame).toBe(hit);
    expect(
      resolveTransition(project.transitions![0]!, clips, rate).startFrame,
    ).toBe(hit);
    expect(parseVideoDefinition(coffee(revised, 'Pour'))).toEqual(definition);
  }
});
