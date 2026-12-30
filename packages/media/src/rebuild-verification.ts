import { isDeepStrictEqual } from 'node:util';
import { compareAudioPackets } from './export-verification.js';
import { firstDecodedPictureMismatch } from './media-engine.js';
import type { Mp4FrameIndex } from './media-frame-index.js';

function properties(index: Mp4FrameIndex) {
  const video = index.streams.find((stream) => stream.index === index.stream)!;
  const {
    width,
    height,
    pixelFormat,
    sampleAspectRatio,
    rotation,
    displayMatrix,
    colorSpace,
    colorRange,
    colorPrimaries,
    colorTransfer,
    chromaLocation,
    fieldOrder,
    hasHdrMetadata,
  } = video;
  return {
    videoTracks: index.streams.filter(
      (stream) => stream.type === 'video' && !stream.isAttachedPicture,
    ).length,
    width,
    height,
    pixelFormat,
    sampleAspectRatio,
    rotation,
    displayMatrix,
    colorSpace,
    colorRange,
    colorPrimaries,
    colorTransfer,
    chromaLocation,
    fieldOrder,
    hasHdrMetadata,
    audio: index.streams
      .filter((stream) => stream.type === 'audio')
      .map(({ codec, sampleRate, channels, channelLayout, isDefault }) => ({
        codec,
        sampleRate,
        channels,
        channelLayout,
        isDefault,
      })),
  };
}

function frameSeconds(index: Mp4FrameIndex, frame: number) {
  const pts = index.frameClock[frame]?.pts;
  return pts === undefined
    ? null
    : (pts * index.timeBase.numerator) / index.timeBase.denominator;
}

function timingMismatch(expected: Mp4FrameIndex, actual: Mp4FrameIndex) {
  const left =
    BigInt(expected.timeBase.numerator) * BigInt(actual.timeBase.denominator);
  const right =
    BigInt(actual.timeBase.numerator) * BigInt(expected.timeBase.denominator);
  for (
    let frame = 0;
    frame < Math.max(expected.frameClock.length, actual.frameClock.length);
    frame++
  ) {
    const a = expected.frameClock[frame];
    const b = actual.frameClock[frame];
    if (!a || !b) return { frame, field: 'count' };
    for (const field of ['pts', 'duration'] as const) {
      const x = a[field],
        y = b[field];
      if (
        x === undefined ||
        y === undefined ||
        (field === 'duration' && (x <= 0 || y <= 0)) ||
        BigInt(x) * left !== BigInt(y) * right
      )
        return {
          frame,
          field,
          expectedTicks: x ?? null,
          actualTicks: y ?? null,
        };
    }
  }
  return null;
}

export async function compareRebuild(
  expected: Mp4FrameIndex,
  actual: Mp4FrameIndex,
  signal: AbortSignal,
) {
  const reference = properties(expected);
  const candidate = properties(actual);
  const differences = (
    Object.keys(reference) as (keyof typeof reference)[]
  ).filter((key) => !isDeepStrictEqual(reference[key], candidate[key]));
  const unsupported = [reference, candidate].some(
    (info) => info.videoTracks !== 1,
  )
    ? 'multiple-video-tracks'
    : [reference, candidate].some((info) => !info.pixelFormat)
      ? 'unknown-pixel-format'
      : [reference, candidate].some((info) => info.hasHdrMetadata)
        ? 'hdr-metadata'
        : undefined;
  const streamProperties = {
    expected: reference,
    actual: candidate,
    differences,
    unsupported,
    passed: !unsupported && !differences.length,
  };
  const source = (index: Mp4FrameIndex) => ({
    path: index.path,
    stream: index.stream,
    frames: index.frameClock.length,
  });
  const mismatch = await firstDecodedPictureMismatch(
    source(expected),
    source(actual),
    signal,
  );
  const times = (frame: number) => ({
    frame,
    expectedTimeSeconds: frameSeconds(expected, frame),
    actualTimeSeconds: frameSeconds(actual, frame),
  });
  const picture = {
    expectedFrames: expected.frameClock.length,
    actualFrames: actual.frameClock.length,
    passed: mismatch === null,
    firstMismatch: mismatch === null ? null : times(mismatch),
  };
  const timing = timingMismatch(expected, actual);
  const pictureTiming = {
    expectedTimeBase: expected.timeBase,
    actualTimeBase: actual.timeBase,
    passed: timing === null,
    firstMismatch: timing && { ...timing, ...times(timing.frame) },
  };
  const audio =
    reference.audio.length || candidate.audio.length
      ? await compareAudioPackets(expected.path, actual.path, signal, {
          includeTiming: true,
        })
      : null;
  await Promise.all([expected.checkSource(), actual.checkSource()]);
  return {
    reference: expected.path,
    export: actual.path,
    fileBytes: {
      expected: expected.fingerprint,
      actual: actual.fingerprint,
      identical:
        expected.fingerprint.bytes === actual.fingerprint.bytes &&
        expected.fingerprint.sha256 === actual.fingerprint.sha256,
    },
    picture,
    pictureTiming,
    streamProperties,
    audio,
    passed:
      picture.passed &&
      pictureTiming.passed &&
      streamProperties.passed &&
      (!audio || (audio.content.passed && audio.timing?.passed === true)),
  };
}
