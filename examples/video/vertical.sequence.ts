import { resolveTiming, type VideoDefinition } from '@opencut/sdk';
export function vertical(
  revision: 'base' | 'dialogue' | 'prop' | 'outro' | 'music' = 'base',
): VideoDefinition {
  const {
    clip,
    markers,
    graph: timing,
  } = resolveTiming({
    authorRate: 30,
    deliveryRate: 60,
    entries: [
      {
        id: 'dialogue',
        start: { fixed: 0, clock: 'author' },
        duration: {
          frames: revision === 'dialogue' ? 120 : 30,
          clock: 'author',
        },
      },
      {
        id: 'scene',
        start: { anchor: 'dialogue', boundary: 'end', clock: 'author' },
        duration: { frames: 30, clock: 'author' },
      },
      {
        id: 'prop',
        start: { anchor: 'scene', boundary: 'start', clock: 'author' },
        end: { anchor: 'landing', boundary: 'marker', clock: 'delivery' },
      },
      {
        id: 'landing',
        name: 'Landing',
        marker: {
          anchor: 'scene',
          boundary: 'start',
          offset: 15,
          clock: 'author',
        },
      },
      { id: 'fixed', name: 'Fixed', marker: { fixed: 10, clock: 'delivery' } },
      {
        id: 'hit',
        start: {
          anchor: 'landing',
          boundary: 'marker',
          offset: -2,
          clock: 'delivery',
        },
        duration: { frames: 6, clock: 'delivery' },
      },
      {
        id: 'outro',
        start: { anchor: 'scene', boundary: 'end', clock: 'delivery' },
        duration: { frames: 30, clock: 'author' },
      },
    ],
  });
  const hit = clip('hit');
  return {
    name: 'Vertical',
    canvas: { width: 2160, height: 3840, frameRate: 60 },
    assets: {
      tone: {
        kind: 'audio',
        path: '../../tests/fixtures/generated/audio-tone.wav',
      },
    },
    markers,
    timing,
    tracks: [
      {
        type: 'text',
        id: 'story',
        clips: [
          { ...clip('dialogue'), text: { content: 'Hello', fontSize: 80 } },
          { ...clip('scene'), text: { content: 'Jump', fontSize: 80 } },
          {
            ...clip('outro'),
            text: {
              content: revision === 'outro' ? 'Encore' : 'End',
              fontSize: 80,
            },
          },
        ],
      },
      {
        type: 'text',
        id: 'overlay',
        clips: [
          {
            ...clip('prop'),
            text: {
              content: revision === 'prop' ? '--' : '----',
              fontSize: 80,
            },
          },
        ],
      },
      {
        type: 'audio',
        id: 'sounds',
        clips: [
          { id: hit.id, at: hit.at, asset: 'tone', sourceOut: hit.duration },
        ],
      },
      {
        type: 'audio',
        id: 'bed',
        volume: revision === 'music' ? 0.2 : 0.5,
        clips: [{ id: 'music', at: 0, asset: 'tone', sourceOut: 60 }],
      },
    ],
  };
}
export default vertical();
