import { defineVideo } from '@opencut/sdk';

export default defineVideo({
  canvas: {
    width: 1280,
    height: 720,
    frameRate: 30,
    durationFrames: 60,
    backgroundColor: '#182032',
  },
  tracks: [
    {
      type: 'text',
      id: 'titles',
      clips: [
        {
          id: 'intro',
          at: 0,
          duration: 60,
          text: { content: 'Opening', fontSize: 64 },
        },
      ],
    },
  ],
});
