import {
  MediaError,
  orientedSource,
  probeMedia,
  isStillImage,
} from '@opencut/media';
import type { CompiledVideo } from './video-compiler.js';
import { indexVideoSources } from './video-resolution.js';

export type SourceMatch = { resolution: boolean; bitrate: boolean };

export async function sourceDelivery(
  video: CompiledVideo,
  plan: Awaited<ReturnType<CompiledVideo['resolveRender']>>,
  match: SourceMatch,
  signal?: AbortSignal,
) {
  const { clips, recipes } = indexVideoSources(video);
  const mattes = new Set(
    plan.visualGroups?.map((group) => group.matte).filter(Boolean),
  );
  const originals = new Map<string, Awaited<ReturnType<typeof probeMedia>>>();
  const sizes = new Map<
    string,
    { width: number; height: number; frames: number }
  >();
  const rates: { kbps: number; frames: number }[] = [];
  let total = 0;
  for (const layer of plan.visualClips) {
    if (
      !layer.path ||
      layer.graphic ||
      layer.freezeFrame ||
      !layer.frameCount ||
      (layer.trackId && mattes.has(layer.trackId))
    )
      continue;
    const id = clips.get(layer.clipId)?.assetId;
    if (!id || video.definition.assets?.[id]?.kind !== 'video') continue;
    const original = recipes.get(id)?.source;
    let media = plan.sourceMetadata.get(layer.path);
    if (original) {
      media = originals.get(original);
      if (!media) {
        media = await probeMedia(original, signal);
        originals.set(original, media);
      }
    }
    if (media && isStillImage(media)) continue;
    const stream = media?.video;
    if (!stream?.width || !stream.height)
      throw new MediaError('Missing source video dimensions for ' + id + '.');
    const { width, height } = orientedSource(stream);
    const size = width + '×' + height;
    sizes.set(size, {
      width,
      height,
      frames: (sizes.get(size)?.frames ?? 0) + layer.frameCount,
    });
    total += layer.frameCount;
    if (match.bitrate) {
      if (!stream.bitRate)
        throw new MediaError(
          'Missing video stream bitrate for ' +
            id +
            '. Specify --video-bitrate in kbps.',
        );
      rates.push({
        kbps: Math.round(stream.bitRate / 1000),
        frames: layer.frameCount,
      });
    }
  }
  if (!total)
    throw new MediaError(
      'Source matching requires moving video on the timeline. Specify explicit delivery settings.',
    );
  const ranked = [...sizes.values()].sort((a, b) => b.frames - a.frames);
  const { width, height } = ranked[0]!;
  if (match.resolution && sizes.size > 1) {
    const summary = ranked
      .map((s) => s.width + '×' + s.height + ' (' + s.frames + ' clip frames)')
      .join(', ');
    throw new MediaError(
      'Mixed source sizes: ' +
        summary +
        '. For the size with the most clip frames, specify --width ' +
        width +
        ' --height ' +
        height +
        ' instead of --resolution source.',
    );
  }
  const warnings: string[] = [];
  if (match.resolution && width * plan.height !== height * plan.width)
    warnings.push(
      'Source aspect ratio differs from the composition. Review framing at the requested output size.',
    );
  let videoBitrateKbps;
  if (match.bitrate) {
    rates.sort((a, b) => a.kbps - b.kbps);
    let cumulative = 0;
    for (const rate of rates) {
      cumulative += rate.frames;
      if (cumulative * 2 >= total) {
        videoBitrateKbps = rate.kbps;
        break;
      }
    }
    const min = rates[0]!.kbps;
    const max = rates.at(-1)!.kbps;
    if (min !== max)
      warnings.push(
        `Mixed video bitrates (${min}–${max} kbps). Using the median weighted by clip duration, ${videoBitrateKbps} kbps. Override with --video-bitrate <kbps>.`,
      );
  }
  return {
    settings: {
      ...(match.resolution && { outputSize: { width, height } }),
      ...(videoBitrateKbps !== undefined && { videoBitrateKbps }),
    },
    warnings,
  };
}
