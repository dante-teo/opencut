import { errorMessage } from '@opencut/shared';
import { concurrentMap } from './concurrent-map.js';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  MediaError,
  hostRenderResources,
  ifPresent,
  sampleMemoryPressure,
  withRenderBudget,
} from '@opencut/media';
import type { RenderProgress } from '@opencut/media';
import { z } from 'zod';
import {
  renderCodecs,
  renderEncoders,
  renderResolutions,
} from '@opencut/media/render-options';
import { assetId, withDeliveryProfile } from './studio.js';
import { frameRateSchema } from './time.js';
import type { VideoSourceProbes } from './video-assets.js';
import { isVideoDefinitionPath, failDefinition } from './video-definition.js';
import type { VideoParameters } from './video-definition.js';
import { compileVideoInput } from './video-files.js';
import type {
  VideoProcessingOptions,
  VideoProcessingProgress,
} from './video-processing.js';
import { withVideoDeliveryReport } from './video-render-report.js';
import type { PublishVideoDelivery } from './video-render-report.js';
import { renderCompiledVideo } from './video-render.js';
import type { CompiledVideoRenderOptions } from './video-render.js';
import { SourceCoverageError } from './video-source-coverage.js';
import type { SourceCoverageReport } from './video-source-coverage.js';

const variantId = z
  .string()
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/,
    'Use 1–80 letters, digits, hyphens or underscores, starting with a letter or digit.',
  );
const outputName = z
  .string()
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}\.mp4$/i,
    'Use an MP4 basename with 1–120 letters, digits, hyphens or underscores, starting with a letter or digit.',
  );
const deliverySchema = z
  .strictObject({
    profile: assetId.optional(),
    codec: z.enum(renderCodecs).optional(),
    encoder: z.enum(renderEncoders).optional(),
    fps: z.union([z.int().positive(), frameRateSchema]).optional(),
    resolution: z.enum(renderResolutions).optional(),
    outputSize: z
      .strictObject({
        width: z.int().positive().multipleOf(2),
        height: z.int().positive().multipleOf(2),
      })
      .optional(),
    videoBitrateKbps: z.int().positive().optional(),
    audioBitrateKbps: z.int().positive().optional(),
  })
  .refine(
    (d) => !d.resolution || !d.outputSize,
    'Choose either resolution or outputSize.',
  );

const variantSchema = z.strictObject({
  id: variantId,
  output: outputName.optional(),
  params: z.unknown().optional(),
  delivery: deliverySchema.optional(),
});

export interface VideoVariant {
  readonly id: string;
  readonly output?: string;
  readonly params?: VideoParameters;
  readonly delivery?: z.input<typeof deliverySchema>;
}

type Phase = 'compiling' | 'rendering';
type BatchError = {
  code: string;
  message: string;
  sourceCoverage?: SourceCoverageReport;
};
type VariantResultBase = { id: string; output: string; elapsedSeconds: number };
export type VideoVariantResult = VariantResultBase &
  (
    | {
        status: 'completed';
        render: Awaited<ReturnType<typeof renderCompiledVideo>> & {
          renderReport?: string;
        };
      }
    | { status: 'failed'; phase: Phase; error: BatchError }
    | { status: 'cancelled'; reason: 'aborted' | 'fail-fast' }
  );

export type VideoBatchProgress = { id: string; output: string } & (
  | { status: Phase }
  | { status: 'recipe'; progress: VideoProcessingProgress }
  | { status: 'render'; progress: RenderProgress }
  | { status: 'finished'; result: VideoVariantResult }
);

export interface VideoBatchOptions {
  outputDirectory: string;
  deliveryReports?: boolean;
  only?: readonly string[];
  concurrency?: number | undefined;
  failFast?: boolean | undefined;
  signal?: AbortSignal | undefined;
  maxTemporaryBytes?: number | undefined;
  maxNativeBytes?: number | undefined;
  processing?: Omit<VideoProcessingOptions, 'concurrency' | 'onProgress'>;
  render?: Omit<
    CompiledVideoRenderOptions,
    'signal' | 'onProgress' | 'overwrite'
  >;
  onProgress?: (event: VideoBatchProgress) => void;
}

export interface VideoBatchResult {
  ok: boolean;
  variants: VideoVariantResult[];
}

const MiB = 1024 * 1024;

function boundedInteger(
  label: string,
  value: number,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    failDefinition(
      `Batch ${label} must be an integer between ${min} and ${max}.`,
    );
  return value;
}

function planVariants(variants: unknown, { only, render }: VideoBatchOptions) {
  const parsed = z.array(variantSchema).min(1).safeParse(variants);
  if (!parsed.success)
    failDefinition(
      parsed.error.issues
        .map(
          ({ path, message }) =>
            ['variants', ...path].join('.') + ': ' + message,
        )
        .join('\n'),
    );
  const { sourceMatch, ...defaults } = render ?? {};
  const ids = new Set<string>();
  const outputs = new Map<string, string>();
  const plan = parsed.data.map(
    ({ id, params, delivery, output = `${id}.mp4` }) => {
      if (ids.has(id)) failDefinition(`Duplicate batch variant ID '${id}'.`);
      ids.add(id);
      const key = output.toLowerCase();
      const other = outputs.get(key);
      if (other !== undefined)
        failDefinition(
          `Variants '${other}' and '${id}' both target '${output}'. Choose distinct output filenames.`,
        );
      outputs.set(key, id);
      let cloned;
      try {
        cloned = structuredClone(params);
      } catch {
        return { id, output, invalidParams: true };
      }
      const { profile, fps, ...overrides } = delivery ?? {};
      const match = {
        resolution:
          !!sourceMatch?.resolution &&
          !overrides.outputSize &&
          !overrides.resolution,
        bitrate:
          !!sourceMatch?.bitrate && overrides.videoBitrateKbps === undefined,
      };
      return {
        id,
        output,
        profile,
        params: cloned,
        render: {
          ...defaults,
          ...((match.resolution || match.bitrate) && { sourceMatch: match }),
          ...(overrides.outputSize && { resolution: undefined }),
          ...(overrides.resolution && { outputSize: undefined }),
          ...overrides,
          ...(fps !== undefined && {
            outputFrameRate:
              typeof fps === 'number'
                ? { numerator: fps, denominator: 1 }
                : fps,
          }),
          overwrite: false,
        },
      };
    },
  );
  if (only === undefined) return plan;
  if (!only.length) failDefinition('Choose at least one variant ID to render.');
  for (const id of only)
    if (!ids.has(id)) failDefinition(`Unknown batch variant '${id}'.`);
  const selected = new Set(only);
  return plan.filter(({ id }) => selected.has(id));
}

export function planBatchResources(
  count: number,
  options: Readonly<
    Pick<
      VideoBatchOptions,
      'concurrency' | 'maxTemporaryBytes' | 'maxNativeBytes' | 'processing'
    >
  >,
  host: Pick<
    ReturnType<typeof hostRenderResources>,
    'batchWorkers' | 'nativeBudgetBytes'
  >,
  pressure: Awaited<ReturnType<typeof sampleMemoryPressure>>,
) {
  if (pressure === 'critical')
    throw new MediaError(
      'System memory pressure is critical. Free memory and retry the batch.',
    );
  const concurrency = Math.min(
    count,
    boundedInteger('concurrency', options.concurrency ?? 1, 1, 8),
    pressure === 'warning' ? 1 : host.batchWorkers,
  );
  const limits = {
    maxTemporaryBytes: Math.floor(
      boundedInteger(
        'temporary bytes',
        options.maxTemporaryBytes ?? 8192 * MiB,
        concurrency * 1024,
      ) / concurrency,
    ),
    maxNativeBytes: Math.floor(
      Math.min(
        boundedInteger(
          'native bytes',
          options.maxNativeBytes ?? host.nativeBudgetBytes,
          concurrency * 32 * MiB,
        ),
        host.nativeBudgetBytes,
      ) / concurrency,
    ),
  };
  const processing = {
    ...options.processing,
    concurrency: 1,
    maxTemporaryBytes: Math.min(
      options.processing?.maxTemporaryBytes ?? 4096 * MiB,
      limits.maxTemporaryBytes,
    ),
    maxNativeBytes: Math.min(
      options.processing?.maxNativeBytes ?? limits.maxNativeBytes,
      limits.maxNativeBytes,
    ),
  };
  const authoringHeapMb = Math.min(
    256,
    Math.floor(limits.maxNativeBytes / MiB),
  );
  return { concurrency, limits, processing, authoringHeapMb };
}

export async function batchRenderVideo(
  file: string,
  variants: unknown,
  options: VideoBatchOptions,
): Promise<VideoBatchResult> {
  if (!isVideoDefinitionPath(file))
    failDefinition('Expected a .shot.ts or .sequence.ts project target.');
  if (process.platform !== 'darwin' && process.platform !== 'linux')
    throw new MediaError('Bounded batch rendering requires macOS or Linux.');
  const plan = planVariants(variants, options);
  const host = hostRenderResources();
  const pressure = options.signal?.aborted
    ? 'unavailable'
    : await sampleMemoryPressure();
  const { concurrency, limits, processing, authoringHeapMb } =
    planBatchResources(plan.length, options, host, pressure);

  const probes: VideoSourceProbes = new Map();
  const controller = new AbortController();
  const { onProgress, failFast, signal: callerSignal } = options;
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, controller.signal])
    : controller.signal;
  let progressError: { cause: unknown } | undefined;
  function emit(event: VideoBatchProgress) {
    if (progressError) return;
    try {
      onProgress?.(event);
    } catch (cause) {
      progressError = { cause };
      controller.abort(cause);
    }
  }
  const outputDirectory = options.outputDirectory;
  if (!outputDirectory?.trim())
    failDefinition('Choose a batch output directory.');
  if (!signal.aborted) await mkdir(outputDirectory, { recursive: true });
  const directory = signal.aborted
    ? await realpath(outputDirectory).catch(() => resolve(outputDirectory))
    : await realpath(outputDirectory);
  const results = await concurrentMap(plan, concurrency, async (variant) => {
    const { profile } = variant;
    const result = await withRenderBudget(limits, () =>
      profile
        ? withDeliveryProfile(profile, () => runVariant(variant))
        : runVariant(variant),
    );
    emit({ id: result.id, output: result.output, status: 'finished', result });
    return result;
  });
  if (progressError) throw progressError.cause;
  return {
    ok: results.every(({ status }) => status === 'completed'),
    variants: results,
  };

  async function runVariant(
    variant: (typeof plan)[number],
  ): Promise<VideoVariantResult> {
    const { id } = variant;
    const start = performance.now();
    const output = join(directory, variant.output);
    const event = { id, output };
    const timed = () => ({
      ...event,
      elapsedSeconds: (performance.now() - start) / 1000,
    });
    const cancelled = (): VideoVariantResult => ({
      ...timed(),
      status: 'cancelled',
      reason: callerSignal?.aborted ? 'aborted' : 'fail-fast',
    });
    if (signal.aborted) return cancelled();
    let phase: Phase = 'compiling';
    try {
      if ('invalidParams' in variant)
        failDefinition('params: Expected a JSON object.');
      const { render } = variant;
      await checkOutput(output);
      emit({ ...event, status: phase });
      const video = await compileVideoInput(file, {
        params: variant.params,
        signal,
        preview: render.burnSubtitles === false,
        delivery: true,
        quality: render.quality ?? 'quality',
        processing: {
          ...processing,
          onProgress(progress) {
            emit({ ...event, status: 'recipe', progress });
          },
        },
        probes,
        batch: { variant: id, ...limits },
        scriptWorker: { maxOldGenerationSizeMb: authoringHeapMb },
      });
      signal.throwIfAborted();
      phase = 'rendering';
      emit({ ...event, status: phase });
      const renderVariant = (publishOutput?: PublishVideoDelivery) =>
        renderCompiledVideo(video, output, {
          ...render,
          ...(publishOutput && {
            revisionEvidence: 'best-effort',
            publishOutput,
          }),
          signal,
          onProgress(progress) {
            emit({ ...event, status: 'render', progress });
          },
        });
      const rendered = options.deliveryReports
        ? await withVideoDeliveryReport(
            video,
            output,
            { signal },
            renderVariant,
          )
        : await renderVariant();
      return { ...timed(), status: 'completed', render: rendered };
    } catch (error) {
      if (signal.aborted) return cancelled();
      const code =
        error instanceof Error && 'code' in error
          ? String(error.code)
          : phase === 'compiling'
            ? 'COMPILE_FAILED'
            : 'RENDER_FAILED';
      const message = errorMessage(error);
      if (failFast) controller.abort();
      return {
        ...timed(),
        status: 'failed',
        phase,
        error: {
          code,
          message,
          ...(error instanceof SourceCoverageError && {
            sourceCoverage: error.sourceCoverage,
          }),
        },
      };
    }
  }
}

async function checkOutput(output: string) {
  if (await ifPresent(lstat(output)))
    throw new MediaError(
      `Refusing to overwrite existing batch output '${output}'.`,
    );
}
