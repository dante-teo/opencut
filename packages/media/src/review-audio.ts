import { audioSampleAtFrame, buildAudioGraph } from './audio-graph.js';
import { writeReviewAudio } from './media-engine.js';
import { accountRenderFile } from './render-budget.js';
import type { VideoTimelineOptions } from './render.js';

/** Audition source audio on the same sample clock as the export mixer. */
export async function renderReviewAudio(
  options: Pick<VideoTimelineOptions, 'audioClips' | 'frameRate' | 'signal'> &
    Required<Pick<VideoTimelineOptions, 'sourceMetadata'>> & {
      output: string;
      sourceStartFrame: number;
      deliveryStartFrame: number;
      frameCount: number;
    },
) {
  const {
    output,
    frameRate,
    sourceStartFrame,
    deliveryStartFrame,
    frameCount,
  } = options;
  const filters: string[] = [];
  const inputs = new Map<string, number>();
  const start = audioSampleAtFrame(sourceStartFrame, frameRate);
  const end = audioSampleAtFrame(frameCount, frameRate);
  await buildAudioGraph(
    options,
    {
      filters,
      readSource: async ({ path }) => options.sourceMetadata.get(path)!,
      inputPathFor: (path) => path,
      openInput(_clip, path) {
        const existing = inputs.get(path);
        if (existing !== undefined) return existing;
        const index = inputs.size;
        inputs.set(path, index);
        return index;
      },
    },
    { total: end, from: start, to: end },
  );
  const delay = audioSampleAtFrame(deliveryStartFrame, frameRate);
  await writeReviewAudio(
    {
      inputs: [...inputs.keys()],
      filter: filters.join(';'),
      path: output,
      delaySamples: delay,
      samples: end - start + delay,
    },
    options.signal,
  );
  await accountRenderFile(output);
}
