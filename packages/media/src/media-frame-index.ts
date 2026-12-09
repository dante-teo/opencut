import { MediaError } from './process.js';
import { extractFrameTiles, indexDecodedVideo } from './media-engine.js';
import { probeMedia } from './probe.js';
import { orientedSource } from './source-window.js';
import {
  fingerprintSourceFile,
  sourceIdentity,
  SourceChangedError,
} from './source-integrity.js';
import { join, resolve } from 'node:path';

export async function readMp4FrameIndex(file: string, signal?: AbortSignal) {
  const path = resolve(file);
  const stage = 'MP4 frame indexing';
  const baseline = await fingerprintSourceFile(path, signal, stage, true);
  async function checkSource(stage = 'MP4 frame inspection') {
    signal?.throwIfAborted();
    const observed = sourceIdentity(path);
    if (observed !== baseline.identity) {
      const error = new SourceChangedError(
        path,
        stage,
        baseline.identity,
        observed,
      );
      await error.compareContent(baseline, signal);
      throw error;
    }
  }
  const { video } = await probeMedia(path, signal).catch(
    async (error: unknown) => {
      await checkSource(stage);
      throw error;
    },
  );
  const [numerator = 0, denominator = 0] =
    video?.timeBase?.split('/').map(Number) ?? [];
  if (
    !video ||
    ![numerator, denominator].every((n) => Number.isSafeInteger(n) && n > 0)
  )
    throw new MediaError('MP4 has no usable video time base.');

  const { ticks, firstPts, frameClock } = await indexDecodedVideo(
    path,
    video.index,
    signal,
  ).finally(() => checkSource(stage));
  const last = ticks.at(-1)!;
  const duration = frameClock.at(-1)?.duration ?? 0;
  const end =
    Number.isSafeInteger(duration) && duration > 0
      ? last + duration
      : last +
        Math.max(
          1,
          Math.round(denominator / (numerator * (video.frameRate ?? 1))),
        );
  return {
    path,
    fingerprint: { bytes: baseline.bytes, sha256: baseline.sha256 },
    stream: video.index,
    frameRateRatio: video.frameRateRatio,
    nominalFrameRateRatio: video.nominalFrameRateRatio,
    frameClock,
    ...orientedSource(video),
    timeBase: { numerator, denominator },
    firstPts,
    ticks,
    end,
    checkSource,
  };
}

export type Mp4FrameIndex = Awaited<ReturnType<typeof readMp4FrameIndex>>;

export function tileDimensions(index: Mp4FrameIndex, size: number) {
  const displayWidth = index.width * index.sar;
  const scale = Math.min(1, size / Math.max(displayWidth, index.height));
  return {
    width: Math.max(1, Math.round(displayWidth * scale)),
    height: Math.max(1, Math.round(index.height * scale)),
  };
}

export function increasingFrameIndices(
  frames: readonly number[],
  count: number,
) {
  return frames.every(
    (frame, i) =>
      Number.isSafeInteger(frame) &&
      frame >= 0 &&
      frame < count &&
      (i === 0 || frame > frames[i - 1]!),
  );
}

/** Decode exact presentation-order indices with the contact-sheet sampling path. */
export async function decodeMp4Tiles(
  index: Mp4FrameIndex,
  frames: readonly number[],
  directory: string,
  width: number,
  height: number,
  signal?: AbortSignal,
) {
  const stage = 'MP4 frame decoding';
  const batchSize = 1024;
  for (let offset = 0; offset < frames.length; offset += batchSize) {
    await index.checkSource(stage);
    await extractFrameTiles(
      {
        path: index.path,
        stream: index.stream,
        frames: frames.slice(offset, offset + batchSize),
        directory,
        width,
        height,
        offset,
      },
      signal,
    ).finally(() => index.checkSource(stage));
  }
  return {
    paths: frames.map((_, i) => join(directory, `tile-${i}.png`)),
    width,
    height,
  };
}
