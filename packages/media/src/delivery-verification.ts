import { countDecodedVideo } from './media-engine.js';
import { pictureColor } from './picture-color.js';
import { probeMedia, sameFrameRate } from './probe.js';
import { checkRenderSignal, MediaError } from './process.js';
import {
  inspectProbedEncodedPicture,
  PictureTimestampError,
  verifyDeliveryStreamTiming,
} from './revision-media.js';
import type { RenderCodec } from './render-options.js';
import { sourceIdentity, SourceChangedError } from './source-integrity.js';

interface ExpectedDelivery {
  codec: RenderCodec;
  width: number;
  height: number;
  frameRate: { numerator: number; denominator: number };
  frameCount: number;
  durationSeconds: number;
  audioSampleRate: number;
  audioChannels: number;
  copiedPicture: boolean;
  checkStreamTiming: boolean;
}

/** Verify the private stage and retain its identity through publication. */
export async function verifyStagedDelivery(
  staged: string,
  {
    codec,
    width,
    height,
    frameRate: { numerator, denominator },
    frameCount,
    durationSeconds,
    audioSampleRate,
    audioChannels,
    copiedPicture,
    checkStreamTiming,
  }: ExpectedDelivery,
  signal?: AbortSignal,
) {
  const identity = sourceIdentity(staged);
  const checkIdentity = () => {
    checkRenderSignal(signal);
    const observed = sourceIdentity(staged);
    if (!identity || observed !== identity)
      throw new SourceChangedError(
        staged,
        'staged MP4 verification',
        identity,
        observed,
      );
  };
  checkIdentity();
  const metadata = await probeMedia(staged, signal, {
    stage: 'verifying encoded MP4',
  });
  const video = metadata.video;
  const audio = metadata.audio;
  const frameRateRatio = video?.frameRateRatio ?? null;
  const frameRateMatches = sameFrameRate(
    frameRateRatio,
    numerator,
    denominator,
  );
  const actualDuration = metadata.durationSeconds;
  const containerDurationMatches =
    actualDuration !== null &&
    Math.abs(actualDuration - durationSeconds) <= 0.0011;
  if (checkStreamTiming) {
    verifyDeliveryStreamTiming(metadata, durationSeconds, frameCount);
    if (!frameRateMatches)
      throw new PictureTimestampError({
        field: 'Video frame rate',
        expected: `${numerator}/${denominator}`,
        actual: frameRateRatio,
        unit: 'fps',
      });
    if (!containerDurationMatches)
      throw new PictureTimestampError(
        {
          field: 'Container duration',
          expected: durationSeconds,
          actual: actualDuration,
          unit: 'seconds',
        },
        frameCount - 1,
      );
  }

  // Decode/count output frames rather than trusting its container header.
  const counted = await countDecodedVideo(staged, signal);
  checkIdentity();
  if (
    video?.codec !== codec ||
    video.colorRange !== pictureColor.colorRange ||
    video.colorSpace !== pictureColor.colorSpace ||
    video.colorPrimaries !== pictureColor.colorPrimaries ||
    video.colorTransfer !== pictureColor.colorTransfer ||
    (!copiedPicture && video.chromaLocation !== pictureColor.chromaLocation) ||
    metadata.streams.length !== 2 ||
    audio?.codec !== 'aac' ||
    audio.sampleRate !== audioSampleRate ||
    audio.channels !== audioChannels ||
    audio.startTimeSeconds !== 0 ||
    audio.durationSeconds === null ||
    Math.abs(audio.durationSeconds - durationSeconds) > 0.0011 ||
    video.width !== width ||
    video.height !== height ||
    !frameRateMatches ||
    video.durationSeconds === null ||
    Math.abs(video.durationSeconds - durationSeconds) > 0.000002 ||
    !containerDurationMatches ||
    video.startTimeSeconds !== 0 ||
    counted !== frameCount
  )
    throw new MediaError(
      `Render verification failed. Expected ${codec} ${width}×${height} BT.709 limited range${copiedPicture ? '' : ' with centered chroma'}, ${numerator}/${denominator} fps, ${frameCount} frames and ${durationSeconds}s with AAC ${audioSampleRate} Hz /${audioChannels} channels. ` +
        `Decoded ${video?.codec} ${video?.width}×${video?.height}, ${video?.colorSpace}/${video?.colorPrimaries}/${video?.colorTransfer}/${video?.colorRange}, chroma ${video?.chromaLocation}, ${video?.frameRateRatio} fps, ${counted} frames, video ${video?.durationSeconds}s, audio ${audio?.durationSeconds}s ${audio?.codec} ${audio?.sampleRate} Hz /${audio?.channels} channels, container ${metadata.durationSeconds}s. ` +
        'Check source decodability and trim ranges.',
    );
  let picture: ReturnType<typeof inspectProbedEncodedPicture> | undefined;
  return {
    metadata,
    checkIdentity,
    async inspectPicture() {
      checkIdentity();
      return (picture ??= inspectProbedEncodedPicture(metadata, signal).finally(
        checkIdentity,
      ));
    },
  };
}
