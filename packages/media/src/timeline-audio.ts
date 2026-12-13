import { join } from 'node:path';
import { aacEncoderArguments, renderAudioFile } from './audio-mastering.js';
import { probeMedia } from './probe.js';
import {
  audioSampleAtFrame,
  buildAudioGraph,
  centeredChannelWarnings,
  groupAudioRuns,
  hasAudibleSamples,
  planAudioSamples,
} from './audio-graph.js';
import {
  prepareMusicComparison,
  selectedMusicClips,
} from './music-comparison.js';
import { prepareProfessionalMix } from './professional-mix.js';
import { renderProgress } from './render-progress.js';
import type { VideoTimelineOptions } from './render.js';

type AudioInputs = Pick<
  Parameters<typeof buildAudioGraph>[1],
  'filters' | 'readSource' | 'openInput'
>;

interface AudioWindow {
  startFrame: number;
  endFrame: number;
  outputFrameCount: number;
  outputFrameRate: VideoTimelineOptions['frameRate'];
}

import { deliverMasterRange } from './audio-mastering.js';
import { renderRoomScope } from './audio-graph.js';

/** Prepare a mastered audio input or append the live mix to the delivery filters. */
export async function prepareTimelineAudio(
  options: VideoTimelineOptions,
  { startFrame, endFrame, outputFrameCount, outputFrameRate }: AudioWindow,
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
  const from = audioSampleAtFrame(startFrame, frameRate);
  const samples = audioSampleAtFrame(outputFrameCount, outputFrameRate);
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
  const delivery =
    options.audioComparison === 'before'
      ? undefined
      : music.options.audioClips?.find((clip) => clip.deliveryMaster)
          ?.deliveryMaster;
  if (scratch && delivery) {
    const base = audioSampleAtFrame(frameCount, frameRate);
    const folder = await scratch();
    const premaster = await renderRoomScope(
      music.options,
      inputs.readSource,
      base,
      0,
      base,
      { signal: options.signal, scratch },
      snapshot,
    );
    stage = 'audio mastering';
    const mastering = progress('audio-mastering');
    mastering.start();
    const selected = await deliverMasterRange(
      premaster,
      folder,
      delivery,
      options,
      { base, from, to: from + samples },
      [],
    );
    mastering.update(outputFrameCount);
    warnings.push(...selected.report.warnings);
    return {
      musicLoudness: music.musicLoudness,
      mastered: {
        path: selected.path,
        report: { ...selected.report, automation: { dialogue: {}, music: [] } },
      },
    };
  }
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
    undefined,
    {
      signal: options.signal,
      planningOnly: !scratch,
      ...(scratch && { scratch }),
    },
  );
  return { musicLoudness: music.musicLoudness };
}

/** Keep whole tempo runs when any piece can affect the mix. */
export function audioReuseDependencies(
  options: Pick<
    VideoTimelineOptions,
    'audioClips' | 'frameRate' | 'musicComparison'
  >,
) {
  const { audioClips = [], musicComparison } = options;
  const selected = selectedMusicClips(audioClips, musicComparison);
  const samples = planAudioSamples({ ...options, audioClips: selected });
  // Professional mastering may split a run for analysis, but still depends on
  // the source and boundaries of all pieces in its contiguous tempo window.
  const runs = groupAudioRuns(selected, () => true).filter((run) =>
    run.some((clip) => hasAudibleSamples(clip, samples)),
  );
  // Matching measures every candidate, including tracks outside the final mix.
  const candidates = new Set(
    musicComparison?.matchLoudness ? musicComparison.candidates : [],
  );
  const loudnessClips = audioClips.filter(({ trackId }) =>
    candidates.has(trackId ?? ''),
  );
  return { runs, loudnessClips };
}

/** Reproduce the mix in an audio-only MP4 with the same mux step as delivery. */
export async function renderTimelineAudioReference(
  options: VideoTimelineOptions,
  window: AudioWindow,
  openScratch: () => Promise<string>,
) {
  const inputs: string[] = [];
  const filters: string[] = [];
  let input = 0;
  const { mastered } = await prepareTimelineAudio(options, window, {
    scratch: openScratch,
    filters,
    warnings: [],
    async readSource({ path }) {
      return (
        options.sourceMetadata?.get(path) ?? probeMedia(path, options.signal)
      );
    },
    openInput(_clip, path) {
      inputs.push('-threads', '1', '-i', path);
      return input++;
    },
  });
  const args = mastered
    ? ['-i', mastered.path, '-map', '0:a:0', '-c:a', 'copy']
    : [
        ...inputs,
        '-filter_complex_threads',
        '1',
        '-filter_complex',
        filters.join(';'),
        '-map',
        '[audio]',
        ...aacEncoderArguments(options),
      ];
  const reference = join(await openScratch(), 'reference.m4a');
  await renderAudioFile([...args, '-f', 'mp4'], reference, options.signal);
  return reference;
}

/** Mix a pinned live timeline once, retaining limiter history across seeks. */
export async function renderLivePcm(
  options: Pick<
    VideoTimelineOptions,
    | 'audioClips'
    | 'frameRate'
    | 'frameCount'
    | 'sourceMetadata'
    | 'audioComparison'
    | 'signal'
  >,
  path: string,
) {
  const { frameCount, frameRate, signal } = options;
  const total = audioSampleAtFrame(frameCount, frameRate);
  const args: string[] = [],
    filters: string[] = [];
  let input = 0;
  await buildAudioGraph(
    options,
    {
      filters,
      inputPathFor: (path) => path,
      readSource: async (clip) =>
        options.sourceMetadata?.get(clip.path) ?? probeMedia(clip.path, signal),
      openInput(_clip, path) {
        args.push('-protocol_whitelist', 'file', '-threads', '1', '-i', path);
        return input++;
      },
    },
    { from: 0, to: total, total },
    undefined,
    { signal },
  );
  await renderAudioFile(
    [
      ...args,
      '-filter_complex_threads',
      '1',
      '-filter_complex',
      filters.join(';'),
      '-map',
      '[audio]',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-c:a',
      'pcm_f32le',
      '-f',
      'f32le',
    ],
    path,
    signal,
  );
}
