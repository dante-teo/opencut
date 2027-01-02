import { defineVideo } from '@opencut/sdk';
export default defineVideo({
  canvas: {
    width: 1280,
    height: 720,
    frameRate: 30,
    durationFrames: 45,
    backgroundColor: '#182032',
  },
  tracks: [
    {
      type: 'text',
      id: 'titles',
      clips: [
        {
          id: 'end',
          at: 0,
          duration: 45,
          text: { content: 'See you next week', fontSize: 54 },
        },
      ],
    },
  ],
});
