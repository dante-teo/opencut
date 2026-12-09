import {
  audioSampleAtFrame,
  buildAudioGraph,
  centeredChannelWarnings,
  planAudioSamples,
} from './audio-graph.js';
import { prepareMusicComparison } from './music-comparison.js';
import { prepareProfessionalMix } from './professional-mix.js';
import { renderProgress } from './render-progress.js';
import type { VideoTimelineOptions } from './render.js';

type AudioInputs = Pick<
  Parameters<typeof buildAudioGraph>[1],
  'filters' | 'readSource' | 'openInput'
>;

/** Prepare a mastered audio input or append the live mix to the delivery filters. */
export async function prepareTimelineAudio(
  options: VideoTimelineOptions,
  {
    startFrame,
    endFrame,
    outputFrameCount,
  }: {
    startFrame: number;
    endFrame: number;
    outputFrameCount: number;
  },
  {
    scratch,
    warnings,
    ...inputs
  }: AudioInputs & {
    scratch: (() => Promise<string>) | undefined;
    warnings: string[];
  },
) {
  const { frameCount, frameRate, professionalMix, snapshotSource } = options;
  const outputRate = options.outputFrameRate ?? frameRate;
  const from = audioSampleAtFrame(startFrame, frameRate);
  const samples = audioSampleAtFrame(outputFrameCount, outputRate);
  const master =
    scratch && professionalMix && professionalMix.enabled !== false;
  const matchMusic = scratch && options.musicComparison?.matchLoudness;
  const analyzeChannels =
    scratch &&
    options.audioClips?.some(
      ({ channelMode, muted, volume }) =>
        channelMode === 'mono-center' && !muted && volume > 0,
    );
  const progress = (stage: 'audio-analysis' | 'audio-mastering') =>
    renderProgress(outputFrameCount, options.onProgress, { stage });
  const analysis =
    master || matchMusic || analyzeChannels
      ? progress('audio-analysis')
      : undefined;
  let stage = analysis ? 'audio analysis' : 'audio source snapshot';
  const snapshot =
    snapshotSource && ((path: string) => snapshotSource(path, stage));
  analysis?.start();
  const music = await prepareMusicComparison(
    snapshot ? { ...options, snapshotSource: snapshot } : options,
    inputs.readSource,
    matchMusic ? await scratch() : undefined,
  );
  if (music.warnings) warnings.push(...music.warnings);
  if (master) {
    const mastering = progress('audio-mastering');
    const mastered = await prepareProfessionalMix(
      music.options,
      professionalMix,
      await scratch(),
      inputs.readSource,
      {
        base: audioSampleAtFrame(frameCount, frameRate),
        from,
        to: samples + (options.range ? from : 0),
      },
      () => {
        analysis?.update(outputFrameCount);
        stage = 'audio mastering';
        mastering.start();
      },
    );
    mastering.update(outputFrameCount);
    warnings.push(...mastered.report.warnings);
    return { musicLoudness: music.musicLoudness, mastered };
  }

  const windows = planAudioSamples(music.options);
  if (scratch)
    warnings.push(
      ...(await centeredChannelWarnings(
        music.options,
        inputs.readSource,
        windows,
      )),
    );
  analysis?.update(outputFrameCount);
  stage = 'audio source snapshot';
  await buildAudioGraph(
    music.options,
    { ...inputs, windows, inputPathFor: snapshot ?? ((path) => path) },
    {
      total: options.range
        ? audioSampleAtFrame(frameCount, frameRate)
        : samples,
      from,
      to: options.range ? audioSampleAtFrame(endFrame, frameRate) : samples,
    },
  );
  return { musicLoudness: music.musicLoudness };
}
