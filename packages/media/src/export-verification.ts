import { errorMessage } from '@opencut/shared';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { compareEncodedAudio } from './media-engine.js';
import { nativeKernels } from './native-kernels.js';
import {
  decodeMp4Tiles,
  increasingFrameIndices,
  tileDimensions,
} from './media-frame-index.js';
import type { Mp4FrameIndex } from './media-frame-index.js';
import {
  checkRenderSignal,
  localFile,
  MediaError,
  sourceFileStamp,
} from './process.js';

interface PacketCheck {
  passed: boolean;
  firstMismatch: {
    packet: number;
    expectedTimeSeconds: number | null;
    actualTimeSeconds: number | null;
    field?:
      | 'pts'
      | 'dts'
      | 'duration'
      | 'skipSamples'
      | 'discardPadding'
      | 'unavailable';
  } | null;
}

export interface AudioPacketComparison {
  approvedMaster: string;
  trackCount: number;
  expectedTrackCount: number;
  tracks: {
    track: number;
    expectedPackets: number;
    actualPackets: number;
    firstMismatch: number | null;
    expectedCodec: string | null;
    actualCodec: string | null;
    expectedSha256: string | null;
    actualSha256: string | null;
    content: PacketCheck;
    timing?: PacketCheck;
    passed: boolean;
  }[];
  content: { passed: boolean };
  timing?: { passed: boolean };
  passed: boolean;
}

/** Compare encoded payloads per audio track in demux order, independent of container tags. */
export async function compareAudioPackets(
  approved: string,
  delivered: string,
  signal?: AbortSignal,
  options: { includeTiming?: boolean } = {},
): Promise<AudioPacketComparison> {
  const paths = await Promise.all([localFile(approved), localFile(delivered)]);
  const stamps = await Promise.all(paths.map((path) => sourceFileStamp(path)));
  const result = await compareEncodedAudio(
    paths[0]!,
    paths[1]!,
    options.includeTiming ?? false,
    signal,
  );
  for (const [index, path] of paths.entries()) {
    if ((await sourceFileStamp(path)) !== stamps[index])
      throw new MediaError(
        `Audio source '${path}' changed while verifying packets.`,
      );
  }
  return { approvedMaster: approved, ...result };
}

export function audioPacketMismatch(comparison: AudioPacketComparison) {
  const track = comparison.tracks[0];
  if (!track || track.expectedPackets === 0)
    return 'The approved source has no readable audio packets.';
  if (track.expectedPackets !== track.actualPackets)
    return 'The approved audio packet count differs from the comparison track.';
  if (!track.content.passed)
    return (
      'AAC packet payloads differ at packet ' +
      (track.content.firstMismatch?.packet ?? 'unknown') +
      '.'
    );
  const timing = track.timing?.firstMismatch;
  return timing
    ? 'AAC timing differs at packet ' +
        timing.packet +
        ' (' +
        timing.field +
        ').'
    : 'Exact AAC timing could not be verified.';
}

export interface ExportFrameSample {
  frame: number;
  previewFrame: number;
  timeSeconds: number;
  image: string;
  meanAbsoluteLumaError: number;
  previewMeanLuma: number;
  exportMeanLuma: number;
  passed: boolean;
}

export interface ExportBoundaryCheck {
  frame: number;
  timeSeconds: number;
  previewMeanLumaChange: number;
  exportMeanLumaChange: number;
  maxRegionLumaChangeError: number;
  passed: boolean;
}

export class ExportFrameDecodeError extends MediaError {
  constructor(
    readonly input: 'preview' | 'export',
    cause: unknown,
  ) {
    super(errorMessage(cause), { cause });
  }
}

/** Save paired contact-sheet tiles and measure Rec. 709 luma on the same pixel grid. */
export async function compareExportFrames(
  preview: Mp4FrameIndex,
  delivered: Mp4FrameIndex,
  frames: number[],
  boundaries: number[],
  directory: string,
  {
    size = 320,
    lumaTolerance = 4,
    boundaryTolerance = 4,
    signal,
    previewFrames = frames,
    followingPreviewFrames = [],
  }: {
    size?: number;
    lumaTolerance?: number;
    boundaryTolerance?: number;
    signal?: AbortSignal | undefined;
    previewFrames?: number[];
    followingPreviewFrames?: number[];
  },
) {
  if (
    !frames.length ||
    previewFrames.length !== frames.length ||
    previewFrames.some(
      (frame) =>
        !Number.isSafeInteger(frame) ||
        frame < 0 ||
        frame >= preview.ticks.length,
    ) ||
    !increasingFrameIndices(frames, delivered.ticks.length)
  )
    throw new MediaError(
      'Choose increasing export frame indices paired with approved preview frames.',
    );
  const { width, height } = tileDimensions(preview, size);
  const scratch = await mkdtemp(join(directory, '.frames-'));
  const samples: ExportFrameSample[] = [];
  const checks: ExportBoundaryCheck[] = [];
  try {
    const referenceIndices = [
      ...new Set([...previewFrames, ...followingPreviewFrames]),
    ].sort((a, b) => a - b);
    async function decode(input: 'preview' | 'export', indices: number[]) {
      const destination = join(scratch, input);
      await mkdir(destination);
      try {
        const { paths } = await decodeMp4Tiles(
          input === 'preview' ? preview : delivered,
          indices,
          destination,
          width,
          height,
          signal,
        );
        return new Map(indices.map((frame, i) => [frame, paths[i]!]));
      } catch (cause) {
        throw new ExportFrameDecodeError(input, cause);
      }
    }
    const references = await decode('preview', referenceIndices);
    const missing =
      preview === delivered
        ? frames.filter((frame) => !references.has(frame))
        : frames;
    const actual = missing.length ? await decode('export', missing) : undefined;
    const { default: sharp } = await import('sharp');
    const { compareLuma } = nativeKernels();
    const boundaryMetrics = new Map<number, ReturnType<typeof compareLuma>>();
    const needed = new Set(boundaries.flatMap((frame) => [frame - 1, frame]));
    const previewEvidence = new Map<number, string>();
    for (const frame of new Set(followingPreviewFrames)) {
      checkRenderSignal(signal);
      const image = `preview-${String(frame).padStart(6, '0')}.png`;
      await rename(references.get(frame)!, join(directory, image));
      references.set(frame, join(directory, image));
      previewEvidence.set(frame, image);
    }
    const timeSeconds = (frame: number) =>
      (delivered.ticks[frame]! * delivered.timeBase.numerator) /
      delivered.timeBase.denominator;
    for (const [index, frame] of frames.entries()) {
      checkRenderSignal(signal);
      const previewFrame = previewFrames[index]!;
      const files = [
        references.get(previewFrame)!,
        actual?.get(frame) ?? references.get(frame)!,
      ];
      const [before, after] = await Promise.all(
        files.map((file) =>
          sharp(file).toColourspace('srgb').removeAlpha().raw().toBuffer(),
        ),
      );
      const metrics = compareLuma(before!, after!, width, height);
      if (needed.has(frame)) boundaryMetrics.set(frame, metrics);
      const image = `frame-${String(frame).padStart(6, '0')}.png`;
      await sharp({
        create: {
          width: width * 2,
          height,
          channels: 3,
          background: '#000000',
        },
      })
        .composite(
          files.map((input, column) => ({
            input,
            left: column * width,
            top: 0,
          })),
        )
        .png()
        .toFile(join(directory, image));
      samples.push({
        frame,
        previewFrame,
        timeSeconds: timeSeconds(frame),
        image,
        meanAbsoluteLumaError: metrics.error,
        previewMeanLuma: metrics.expectedMean,
        exportMeanLuma: metrics.actualMean,
        passed: metrics.error <= lumaTolerance,
      });
    }
    for (const frame of boundaries) {
      const previous = boundaryMetrics.get(frame - 1);
      const current = boundaryMetrics.get(frame);
      if (!previous || !current)
        throw new MediaError(
          `Boundary frame ${frame} needs samples immediately before and at the boundary.`,
        );
      const first = previous.regions;
      const last = current.regions;
      const error = Math.max(
        ...last.expected.map((value, index) =>
          Math.abs(
            last.actual[index]! -
              first.actual[index]! -
              (value - first.expected[index]!),
          ),
        ),
      );
      checks.push({
        frame,
        timeSeconds: timeSeconds(frame),
        previewMeanLumaChange: current.expectedMean - previous.expectedMean,
        exportMeanLumaChange: current.actualMean - previous.actualMean,
        maxRegionLumaChangeError: error,
        passed: error <= boundaryTolerance,
      });
    }
    return {
      width,
      height,
      lumaTolerance,
      boundaryTolerance,
      samples,
      previewEvidence,
      boundaries: checks,
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
