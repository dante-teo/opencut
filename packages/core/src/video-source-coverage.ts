import { errorMessage } from '@opencut/shared';
import {
  findSourceChange,
  MediaError,
  SourceChangedError,
} from '@opencut/media';
import type { RenderControls } from '@opencut/media';
import { nativeKernels } from '@opencut/media/native-kernels';
import {
  cachePictureFrameIndices,
  pictureSampleWindow,
} from './render-source-sampling.js';
import { videoInputIdentity } from './video-input.js';
import { compiledExecutionPlan, type CompiledVideo } from './video-compiler.js';

type BoundPlan = Awaited<ReturnType<CompiledVideo['resolveRender']>>;
type Placement = Parameters<
  ReturnType<typeof nativeKernels>['missingPictureRanges']
>[5][number];

type CoverageOptions = Pick<
  RenderControls,
  'outputFrameRate' | 'range' | 'signal'
>;

/** Check which original picture frames the composition and delivery grids select. */
export async function inspectVideoSourceCoverage(
  video: CompiledVideo,
  options: CoverageOptions = {},
) {
  return checkVideoSourceCoverage(video, options);
}

export async function checkVideoSourceCoverage(
  video: CompiledVideo,
  { outputFrameRate, range, signal }: CoverageOptions = {},
  {
    plan: boundPlan,
    frameIndex = cachePictureFrameIndices(signal),
  }: {
    plan?: BoundPlan;
    frameIndex?: ReturnType<typeof cachePictureFrameIndices>;
  } = {},
) {
  const assets = Object.entries(video.definition.assets ?? {});
  const assertions = assets.flatMap(([assetId, asset]) =>
    asset.kind === 'video' && asset.requireFullPicture
      ? [
          {
            assetId,
            sourcePath: asset.path,
            ...(asset.requireFullPicture === 'strict' && { strict: true }),
          },
        ]
      : [],
  );
  if (!assertions.length) return;

  const plan = boundPlan ?? (await compiledExecutionPlan(video));
  const rate = outputFrameRate ?? plan.frameRate;
  if (
    ![rate.numerator, rate.denominator].every(
      (part) => Number.isSafeInteger(part) && part > 0 && part <= 2147483647,
    ) ||
    rate.numerator < rate.denominator ||
    rate.numerator > 120 * rate.denominator
  )
    throw new MediaError('Output frame rate must be between 1 and 120 fps.');
  const composition = {
    ...plan.frameRate,
    start: range?.startFrame ?? 0,
    end: range?.endFrame ?? plan.frameCount,
  };
  if (
    ![composition.start, composition.end].every(Number.isSafeInteger) ||
    composition.start < 0 ||
    composition.end <= composition.start ||
    composition.end > plan.frameCount ||
    (range && outputFrameRate)
  )
    throw new MediaError(
      'Preview range must satisfy 0 <= start < end <= timeline frame count; range and outputFrameRate cannot be combined.',
    );

  const originals = new Map(
    assets.map(([id]) => [id, video.originalSource(id)]),
  );
  const assertedSources = new Set(
    assertions.map(({ assetId }) => originals.get(assetId)!.identity),
  );
  const clipAssets = new Map(
    video.project.clips.map(({ id, assetId }) => [id, assetId]),
  );
  const transitions =
    plan.visualTransitions?.flatMap(({ layers }) => layers) ?? [];
  const windows = new Map<string, Placement['excluded']>();
  for (const {
    clipId,
    ramp: { startFrame, endFrame },
  } of transitions) {
    const excluded = windows.get(clipId) ?? [];
    excluded.push({ startFrame, endFrame });
    windows.set(clipId, excluded);
  }
  const byOriginal = new Map<
    string,
    { placements: Placement[]; hasRecipe: boolean }
  >();
  for (const layer of [...plan.visualClips, ...transitions]) {
    const assetId = clipAssets.get(layer.clipId);
    const original = assetId && originals.get(assetId);
    if (
      !assetId ||
      !original ||
      !assertedSources.has(original.identity) ||
      !layer.path ||
      layer.graphic ||
      layer.freezeFrame
    )
      continue;
    const group = byOriginal.get(original.identity) ?? {
      placements: [],
      hasRecipe: false,
    };
    byOriginal.set(original.identity, group);
    const window = pictureSampleWindow(layer, plan.frameRate);
    if (
      window.clock.end <= composition.start ||
      window.clock.start >= composition.end
    )
      continue;
    if (video.sourceIdentity(layer.path) !== original.identity)
      group.hasRecipe = true;
    else
      group.placements.push({
        window,
        excluded: 'ramp' in layer ? [] : (windows.get(layer.clipId) ?? []),
      });
  }

  const checks = [];
  for (const assertion of assertions) {
    signal?.throwIfAborted();
    const source = originals.get(assertion.assetId)!;
    const group = byOriginal.get(source.identity);
    const checkIdentity = () => {
      const observed = videoInputIdentity(source.path);
      if (observed !== source.identity)
        throw new SourceChangedError(
          source.path,
          'source picture coverage',
          source.identity,
          observed,
        );
    };
    checkIdentity();
    let index;
    try {
      index = await frameIndex(source.path);
    } catch (error) {
      signal?.throwIfAborted();
      if (findSourceChange(error)) throw error;
      checkIdentity();
      checks.push({
        ...assertion,
        status: 'unverified' as const,
        reason: 'source-frame-clock-unavailable' as const,
        detail: errorMessage(error),
        action:
          'Check that the original decodes with readable frame timestamps.',
      });
      continue;
    }
    checkIdentity();
    const { ticks, timeBase, firstPts, end } = index;
    const missing = nativeKernels().missingPictureRanges(
      ticks,
      timeBase,
      end,
      composition,
      rate,
      group?.placements ?? [],
    );
    const clock = {
      sourceFrameCount: ticks.length,
      sourceTimeBase: timeBase,
      firstSourcePts: firstPts,
    };
    if (missing.length && group?.hasRecipe) {
      checks.push({
        ...assertion,
        ...clock,
        status: 'unverified' as const,
        reason: 'recipe-source-mapping-unavailable' as const,
        action:
          'Check the original without a frame-changing recipe or review its source mapping manually.',
      });
      continue;
    }
    const seconds = (tick: number) =>
      (tick * timeBase.numerator) / timeBase.denominator;
    checks.push({
      ...assertion,
      ...clock,
      status: missing.length ? ('incomplete' as const) : ('complete' as const),
      missingRanges: missing.map((range) => ({
        ...range,
        startSeconds: seconds(range.startTick),
        endSeconds: seconds(range.endTick),
      })),
    });
  }
  return {
    ok: checks.every((check) => !blocksCoverage(check)),
    fullyVerified: checks.every((check) => check.status === 'complete'),
    basis: 'timeline-sampling-plan' as const,
    encodedMp4: 'not-checked' as const,
    checks,
  };
}

export type SourceCoverageReport = NonNullable<
  Awaited<ReturnType<typeof inspectVideoSourceCoverage>>
>;

function blocksCoverage(check: { status: string; strict?: boolean }) {
  return (
    check.status === 'incomplete' ||
    (check.strict === true && check.status === 'unverified')
  );
}

export class SourceCoverageError extends MediaError {
  readonly code = 'SOURCE_PICTURE_COVERAGE_FAILED';

  constructor(readonly sourceCoverage: SourceCoverageReport) {
    const assets = sourceCoverage.checks
      .filter(blocksCoverage)
      .map(({ assetId }) => assetId);
    super(`Full source picture coverage failed for: ${assets.join(', ')}.`);
  }
}
