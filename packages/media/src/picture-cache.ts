import { verifyPictureRange } from './media-engine.js';
import { useRustPicture } from './picture-backend.js';
import { nativeKernels } from './native-kernels.js';
import { visiblePictureRegion } from './picture-decode.js';
import { createHash } from 'node:crypto';
import { opaqueCanvasColor, type TextLayer } from '@opencut/shared';
import {
  quietFfmpeg,
  MediaError,
  checkRenderSignal,
  runMediaTool,
} from './process.js';
import { isStillImage, probeMedia, type MediaMetadata } from './probe.js';
import type { TextRaster } from './text.js';
import type { VideoTimelineOptions, VisualTimelineClip } from './render.js';
import { accountRenderFile, renderNativeResources } from './render-budget.js';

export interface PictureRange {
  startFrame: number;
  endFrame: number;
  status: 'reused' | 'rendered';
}

export interface PictureCache {
  backend: string;
  sourceIdentity(path: string): string;
  materialize(
    key: string,
    encode: (path: string) => Promise<MediaMetadata>,
    signal?: AbortSignal,
  ): Promise<{ path: string; reused: boolean }>;
  encoded?: {
    find(key: string): Promise<string | undefined>;
    store(
      key: string,
      encode: (path: string) => Promise<MediaMetadata>,
    ): Promise<string>;
  };
}

type FrameRate = VideoTimelineOptions['frameRate'];
type Transition = NonNullable<
  VideoTimelineOptions['visualTransitions']
>[number];
type Time = NonNullable<VisualTimelineClip['animation']>['start'];

export interface RangeDependencies {
  settingsKey: string;
  compositionKey: string;
  layers: {
    clipId: string;
    assetId?: string;
    layerKey: string;
    kind: 'provider' | 'graphic' | 'text' | 'media';
    sourceKey: string;
    fontKey?: string;
    transition?: Transition['layers'][number]['ramp'];
    shutter?: NonNullable<VisualTimelineClip['graphic']>['motionBlur'];
    audioSource?: NonNullable<
      NonNullable<VisualTimelineClip['graphic']>['audioAnalysis']
    >['source'];
    conservativeReason?: string;
  }[];
}

interface CachePlan {
  options: VideoTimelineOptions;
  cache: Pick<PictureCache, 'backend' | 'sourceIdentity'>;
  explain?: boolean;
  pendingSources?: ReadonlyMap<string, string>;
  visualClips: VisualTimelineClip[];
  byOwner: ReadonlyMap<string, Transition[]>;
  startFrame: number;
  endFrame: number;
  outputWidth: number;
  maxFrames?: number | undefined;
  outputHeight: number;
  warnings: string[];
  textRasterKeys?: Map<string, string>;
  rasterize(
    clip: VisualTimelineClip & { text: TextLayer },
  ): Promise<TextRaster>;
}

export function pictureRangeBudget({
  width,
  height,
  frameRate,
}: Pick<VideoTimelineOptions, 'width' | 'height' | 'frameRate'>) {
  const { parallelism, nativeBudgetBytes } = renderNativeResources();
  const limit = nativeKernels().pictureRangeBudget(
    width,
    height,
    frameRate.numerator,
    frameRate.denominator,
    nativeBudgetBytes,
  );
  return {
    maxFrames: limit.maxFrames,
    workers: Math.min(parallelism, limit.workers),
  };
}

function digest(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

function relativeTime(time: Time, frame: number, rate: FrameRate) {
  const n =
    BigInt(time.numerator) * BigInt(rate.numerator) -
    BigInt(frame) * BigInt(rate.denominator) * BigInt(time.denominator);
  const d = BigInt(time.denominator) * BigInt(rate.numerator);
  let a = n < 0n ? -n : n;
  let b = d;
  while (b) [a, b] = [b, a % b];
  return [(n / a).toString(), (d / a).toString()];
}

/** Use render inputs and clip-local sample positions as the identity of a range. */
export async function planPictureRanges({
  options,
  cache,
  pendingSources,
  explain,
  visualClips,
  byOwner,
  startFrame,
  endFrame,
  outputWidth,
  outputHeight,
  maxFrames,
  warnings,
  textRasterKeys,
  rasterize,
}: CachePlan) {
  const { width, height, frameRate, signal } = options;
  const sources = new Map(options.sourceMetadata);
  const identities = new Map<string, string>();
  const layers = new Map<
    VisualTimelineClip,
    { key: string; still: boolean; fontKey?: string; sourceKey?: string }
  >();
  const layerKey = async (clip: VisualTimelineClip, start: number) => {
    let layer = layers.get(clip);
    const { retiming, text, animation } = clip;
    if (!layer) {
      let sourceKey: unknown;
      let mediaKey: string | undefined;
      let still = !!text;
      if (text) {
        // Include the raster so font installation and fallback affect cache hits.
        const { png, x, y, warning } = await rasterize(clip);
        if (warning) warnings.push(`Clip '${clip.clipId}': ${warning}`);
        sourceKey = png && [digest(png), x, y];
        textRasterKeys?.set(
          clip.clipId,
          digest(JSON.stringify(sourceKey ?? null)),
        );
      } else if (clip.graphic) {
        still = clip.graphic.durationFrames === undefined;
        sourceKey = clip.graphic.key;
      } else {
        let identity = identities.get(clip.path);
        if (!identity) {
          identity = cache.sourceIdentity(clip.path);
          identities.set(clip.path, identity);
        }
        let metadata = sources.get(clip.path);
        if (!metadata) {
          metadata = await probeMedia(clip.path, signal);
          sources.set(clip.path, metadata);
        }
        const { freezeFrame } = clip;
        still = !!freezeFrame || isStillImage(metadata);
        const region =
          'ramp' in clip
            ? undefined
            : visiblePictureRegion(
                metadata.video,
                clip,
                options.previewAtSize ? outputWidth : width,
                options.previewAtSize ? outputHeight : height,
              );
        if (explain) mediaKey = digest(JSON.stringify([clip.path, identity]));
        sourceKey = [
          clip.path,
          identity,
          freezeFrame,
          ...(region ? ['visible-source-region-v1', region] : []),
        ];
      }
      // Font changes affect every placement, even if these glyphs happen to
      // rasterize identically. Include the actual provider sampling surface.
      const fontKey = text?.embeddedFont && digest(text.embeddedFont);
      if (clip.graphic?.raster || clip.graphic?.previewDensity)
        sourceKey = [
          sourceKey,
          clip.graphic.raster,
          clip.graphic.previewDensity,
        ];
      layer = {
        still,
        ...(fontKey && { fontKey }),
        ...(explain && {
          sourceKey:
            mediaKey ??
            clip.graphic?.key ??
            digest(JSON.stringify(sourceKey ?? null)),
        }),
        key: digest(
          JSON.stringify([
            sourceKey,
            clip.x,
            ...(clip.trackId ? [clip.trackId] : []),
            clip.y,
            clip.scale,
            clip.opacity,
            clip.rotation,
            clip.fit,
            clip.crop,
            clip.sourceWindow,
            clip.grade,
            animation?.keyframes,
            ...(animation && !text ? ['subpixel-transforms'] : []),
          ]),
        ),
      };
      layers.set(clip, layer);
    }
    const offset = start - clip.timelineStartFrame;
    return [
      layer.key,
      ...(clip.graphic?.audioAnalysis ? [start] : []),
      animation && relativeTime(animation.start, start, frameRate),
      ...(clip.graphic?.motionBlur
        ? [
            offset,
            clip.frameCount - offset,
            retiming && relativeTime(retiming.timelineEnd, start, frameRate),
          ]
        : []),
      layer.still
        ? null
        : retiming
          ? [
              offset,
              retiming.speed,
              ...(clip.graphic
                ? [
                    relativeTime(retiming.timelineStart, start, frameRate),
                    retiming.sourceIn,
                  ]
                : []),
              retiming.localSourceOriginNs ?? [
                retiming.sourceOriginNs,
                clip.timelineStartFrame,
              ],
            ]
          : clip.sourceStartFrame + offset,
    ];
  };
  const layersInOrder = visualClips.flatMap((clip) => [
    {
      clip,
      transition: undefined,
      startFrame: clip.timelineStartFrame,
      endFrame: clip.timelineStartFrame + clip.frameCount,
    },
    ...(byOwner.get(clip.clipId) ?? []).map(({ layers }) => ({
      clip,
      transition: layers,
      startFrame: layers[0]!.ramp.startFrame,
      endFrame: layers[0]!.ramp.endFrame,
    })),
  ]);
  const partitions = nativeKernels().picturePartitions(
    layersInOrder,
    startFrame,
    endFrame,
    maxFrames,
  );
  const ranges: {
    key: string;
    packetKey?: string;
    startFrame: number;
    endFrame: number;
    pending?: string[];
    dependencies?: RangeDependencies;
  }[] = [];
  const settings = [
    'ffv1-matroska-limited-bt709-center-v2',
    cache.backend,
    width,
    height,
    frameRate,
    outputWidth,
    outputHeight,
    opaqueCanvasColor(options.backgroundColor ?? '#000000'),
    ...(options.visualGroups?.length ? [options.visualGroups] : []),
  ];
  const settingsKey = explain && digest(JSON.stringify(settings));
  for (const { startFrame: start, endFrame: end, active } of partitions) {
    checkRenderSignal(signal);
    const count = end - start;
    const composition = [];
    const pending = new Set<string>();
    const dependencies: RangeDependencies['layers'] = [];
    const activeKey = async (
      clip: VisualTimelineClip,
      ramp?: Transition['layers'][number]['ramp'],
    ) => {
      const paths = [
        clip.path,
        ...Object.values(clip.graphic?.mediaFrames ?? {}).map(
          ({ path }) => path,
        ),
      ];
      for (const path of paths)
        if (path && pendingSources?.has(path))
          pending.add(pendingSources.get(path)!);
      const samples = await layerKey(clip, start);
      if (explain) {
        const { clipId, assetId, graphic, text } = clip;
        const { fontKey, sourceKey } = layers.get(clip)!;
        return {
          samples,
          dependency: {
            clipId,
            ...(assetId && { assetId }),
            layerKey: digest(JSON.stringify(samples)),
            sourceKey: sourceKey!,
            kind: graphic?.provider
              ? 'provider'
              : graphic
                ? 'graphic'
                : text
                  ? 'text'
                  : 'media',
            ...(fontKey && { fontKey }),
            ...(ramp && { transition: ramp }),
            ...(graphic?.motionBlur && { shutter: graphic.motionBlur }),
            ...(graphic?.audioAnalysis && {
              audioSource: graphic.audioAnalysis.source,
            }),
            ...(graphic &&
              (graphic.audioAnalysis ||
                graphic.mediaFrames ||
                graphic.provider) && {
                conservativeReason: graphic.audioAnalysis
                  ? 'whole-analysis-input'
                  : graphic.mediaFrames
                    ? 'unknown-media-sample-footprint'
                    : 'whole-provider-input',
              }),
          } satisfies RangeDependencies['layers'][number],
        };
      }
      return { samples };
    };
    for (const layerIndex of active) {
      const { clip, transition, startFrame, endFrame } =
        layersInOrder[layerIndex]!;
      if (!transition) {
        const { samples, dependency } = await activeKey(clip);
        if (dependency) dependencies.push(dependency);
        composition.push(['layer', samples]);
      } else {
        const handles = await Promise.all(
          transition.map((layer) => activeKey(layer, layer.ramp)),
        );
        for (const { dependency } of handles)
          if (dependency) dependencies.push(dependency);
        composition.push([
          'transition',
          start - startFrame,
          endFrame - startFrame,
          transition.map((layer, i) => [
            layer.ramp.direction,
            ...(layer.ramp.style ? [layer.ramp.style] : []),
            handles[i]!.samples,
          ]),
        ]);
      }
    }
    // Saved packets depend on raster bytes as in picture-v1. Intermediate
    // ranges additionally track font inputs even for unchanged glyphs.
    const packetKey = digest(JSON.stringify([settings, count, composition]));
    const fonts = active.flatMap((index) => {
      const { clip, transition } = layersInOrder[index]!;
      return (transition ?? [clip]).flatMap(
        (layer) => layers.get(layer)?.fontKey ?? [],
      );
    });
    ranges.push({
      key: fonts.length
        ? digest(JSON.stringify([packetKey, fonts]))
        : packetKey,
      ...(fonts.length && { packetKey }),
      startFrame: start,
      endFrame: end,
      ...(settingsKey && {
        dependencies: {
          settingsKey,
          compositionKey: digest(JSON.stringify(composition)),
          layers: dependencies,
        },
      }),
      ...(pending.size && { pending: [...pending].sort() }),
    });
  }
  return ranges;
}

export function encodedPictureKey(
  ranges: Awaited<ReturnType<typeof planPictureRanges>>,
  settings: readonly unknown[],
) {
  // Explanation metadata (notably clip IDs) never participates in packet identity.
  const pictures = ranges.map(
    ({ key, packetKey, startFrame, endFrame, pending }) => ({
      key: packetKey ?? key,
      startFrame,
      endFrame,
      pending,
    }),
  );
  return digest(JSON.stringify(['opencut-picture-v1', pictures, settings]));
}

/** Retain only the already verified picture packets, with a content-specific ID. */
export async function saveEncodedPicture(
  cache: NonNullable<PictureCache['encoded']>,
  key: string,
  path: string,
  timescale: number,
  checkSource: () => void,
  signal?: AbortSignal,
) {
  const ffmpeg = [
    '-hide_banner',
    ...quietFfmpeg,
    '-n',
    '-xerror',
    '-i',
    path,
    '-map',
    '0:v:0',
    '-map_metadata',
    '-1',
    '-c:v',
    'copy',
  ];
  checkSource();
  const fingerprint = await runMediaTool(
    'ffmpeg',
    [...ffmpeg, '-f', 'hash', '-hash', 'sha256', 'pipe:1'],
    undefined,
    600_000,
    {
      signal,
      stage: `identifying verified picture in '${path}'`,
    },
  );
  checkSource();
  const hash = /^SHA256=([a-f0-9]{64})$/.exec(
    fingerprint.toString().trim(),
  )?.[1];
  if (!hash)
    throw new MediaError('Could not identify the encoded picture packets.');
  const id = `${key}.${hash}`;
  const saved = await cache.store(id, async (output) => {
    checkSource();
    await runMediaTool(
      'ffmpeg',
      [
        ...ffmpeg,
        '-video_track_timescale',
        String(timescale),
        '-f',
        'mp4',
        output,
      ],
      undefined,
      600_000,
      {
        signal,
        writesFile: true,
        stage: `saving verified picture '${id}'`,
      },
    );
    checkSource();
    await accountRenderFile(output);
    return probeMedia(output, signal, { stage: 'verifying saved picture' });
  });
  return { id, path: saved };
}

export async function cachePicture(
  planned: Awaited<ReturnType<typeof planPictureRanges>>,
  cache: PictureCache,
  frameRate: FrameRate,
  signal: AbortSignal | undefined,
  encode: (
    startFrame: number,
    endFrame: number,
    destination: string,
    signal: AbortSignal,
  ) => Promise<void>,
  onRange?: (range: PictureRange) => void,
  workers = 1,
) {
  const cursor = new (nativeKernels().PictureCacheExecution)(
    planned,
    frameRate,
  );
  const verifyRange = useRustPicture() ? verifyPictureRange : verifyLegacyRange;
  const cancellation = new AbortController();
  const active = signal
    ? AbortSignal.any([signal, cancellation.signal])
    : cancellation.signal;
  let failure: { reason: unknown } | undefined;
  async function work() {
    while (!active.aborted) {
      const index = cursor.nextRange();
      if (index == null) return;
      const { key, startFrame, endFrame } = planned[index]!;
      try {
        const { path, reused } = await cache.materialize(
          key,
          async (destination) => {
            checkRenderSignal(active);
            await encode(startFrame, endFrame, destination, active);
            await verifyRange(destination, startFrame, endFrame, active);
            return probeMedia(destination, active);
          },
          active,
        );
        cursor.complete(index, path, reused);
        onRange?.({
          startFrame,
          endFrame,
          status: reused ? 'reused' : 'rendered',
        });
      } catch (reason) {
        if (!failure) {
          failure = { reason };
          cancellation.abort(reason);
        }
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(workers, planned.length) }, work),
  );
  if (failure) throw failure.reason;
  checkRenderSignal(signal);
  return cursor.finish();
}

async function verifyLegacyRange(
  path: string,
  start: number,
  end: number,
  signal?: AbortSignal,
) {
  const packets = await runMediaTool(
    'ffprobe',
    [
      '-v',
      'error',
      '-count_packets',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=nb_read_packets',
      '-of',
      'csv=p=0',
      path,
    ],
    undefined,
    600_000,
    {
      signal,
      stage: `verifying picture range [${start}, ${end}) in '${path}'`,
    },
  );
  if (Number(packets.toString().trim()) !== end - start)
    throw new MediaError(
      `Picture range [${start}, ${end}) has an unexpected frame count.`,
    );
}
