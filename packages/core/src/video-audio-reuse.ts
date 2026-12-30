import { errorMessage } from '@opencut/shared';
import { resolve } from 'node:path';
import {
  audioReuseDependencies,
  declipVersion,
  findRenderDiskBudgetError,
  findSourceChange,
  MediaError,
  preflightTimelineAudio,
} from '@opencut/media';
import type { RenderControls, VideoTimelineOptions } from '@opencut/media';
import {
  compiledExecutionPlan,
  compiledSourceAliases,
} from './video-compiler.js';
import type { CompiledVideo } from './video-compiler.js';
import { compileVideoInput, type VideoCompileOptions } from './video-files.js';
import { hashJson } from './video-integrity.js';
import { assertSourceIdentity } from './video-input.js';

type ExecutionPlan = Awaited<ReturnType<typeof compiledExecutionPlan>>;

export type VerifiedAudioSource = NonNullable<
  VideoTimelineOptions['audioFrom']
> & {
  checkTimeline?: (video: CompiledVideo, plan: ExecutionPlan) => void;
};

class AudioReusePreflightError extends MediaError {
  readonly code = 'AUDIO_REUSE_PREFLIGHT_FAILED';
}

export function audioInputKey(
  video: CompiledVideo,
  plan: ExecutionPlan,
  pendingSources?: ReadonlyMap<string, string>,
) {
  const { runs, loudnessClips } = audioReuseDependencies(plan);
  const clips = [...runs.flat(), ...loudnessClips];
  const enabled = new Set<string>();
  for (const clip of clips) {
    for (const effect of [
      ...(clip.effects ?? []),
      ...(clip.stemRoute?.inputs.flatMap((input) => input.effects) ?? []),
    ]) {
      if (effect.enabled === false) continue;
      if (effect.type === 'denoise' && effect.strength !== 0)
        throw new MediaError(
          'Render denoised audio directly. Approved audio reuse cannot verify the DeepFilterNet model identity.',
        );
      enabled.add(effect.type);
    }
  }
  const inputs = new Map<string, string>();
  const missing = new Set<string>();
  for (const { stemRoute } of clips) {
    if (!stemRoute) continue;
    for (const file of [
      stemRoute.manifest,
      ...stemRoute.inputs.map(({ path }) => path),
    ]) {
      const identity = video.sourceIdentity(file);
      if (!identity)
        throw new MediaError('Missing stem input identity for ' + file + '.');
      inputs.set(file, identity);
    }
  }
  for (const { path, required } of clips) {
    if (
      (!required && !plan.sourceMetadata.get(path)?.audio) ||
      inputs.has(path)
    )
      continue;
    const pending = pendingSources?.get(path);
    if (pending) {
      missing.add(pending);
      continue;
    }
    const identity = video.sourceIdentity(path);
    if (!identity)
      throw new MediaError('Missing audio input identity for ' + path + '.');
    inputs.set(path, identity);
  }
  if (missing.size)
    throw new MediaError(
      'Audio equivalence requires cached media for these recipe assets: ' +
        [...missing].join(', ') +
        '.',
    );
  const describeClip = ({ path, ...clip }: (typeof clips)[number]) =>
    inputs.has(path) ? [clip, path, inputs.get(path)] : [clip, null];
  const dependencyKeys = [
    ...(enabled.has('tone') || enabled.has('level')
      ? ['eq-k-weighted-level-48k-v1']
      : []),
    ...(enabled.has('declip') ? [declipVersion] : []),
    runs.map((run) => run.map(describeClip)),
    loudnessClips.map(describeClip),
  ];
  for (const { boundPath, path, identity } of compiledSourceAliases(video))
    if (inputs.has(boundPath) && !inputs.has(path)) inputs.set(path, identity);
  for (const [path, identity] of inputs)
    assertSourceIdentity(path, identity, 'approved audio preflight');
  return hashJson([
    plan.frameRate,
    plan.frameCount,
    dependencyKeys,
    plan.professionalMix,
    plan.musicComparison,
  ]);
}

function copyTimelineKey(plan: ExecutionPlan) {
  const usesMix = (layer: ExecutionPlan['visualClips'][number]) =>
    layer.graphic?.audioAnalysis?.source === 'mix';
  if (
    plan.visualClips.some(usesMix) ||
    plan.visualTransitions?.some(({ layers }) => layers.some(usesMix))
  )
    throw new AudioReusePreflightError(
      'Cannot use --audio-copy with graphics that analyze the timeline mix. Use --audio-from without --audio-copy or select a specific track for the graphic.',
    );
  return hashJson([plan.frameRate, plan.frameCount]);
}

export async function inspectVideoAudioReuse(
  video: CompiledVideo,
  plan: ExecutionPlan,
  controls: RenderControls & { output: string },
  approved: string,
  pendingSources: ReadonlyMap<string, string>,
  copyApprovedAudio = false,
) {
  const approvedMaster = resolve(approved);
  try {
    const inputKey = (
      current: CompiledVideo,
      execution: ExecutionPlan,
      pending?: ReadonlyMap<string, string>,
    ) =>
      copyApprovedAudio
        ? copyTimelineKey(execution)
        : audioInputKey(current, execution, pending);
    const key = inputKey(video, plan, pendingSources);
    const { audioFrom, audioControls, comparison, approvedBytes } =
      await preflightTimelineAudio(
        { ...plan, ...controls },
        approvedMaster,
        copyApprovedAudio,
      );
    const checkTimeline = (
      currentVideo: CompiledVideo,
      currentPlan: ExecutionPlan,
    ) => {
      if (inputKey(currentVideo, currentPlan) !== key)
        throw new AudioReusePreflightError(
          copyApprovedAudio
            ? 'Timeline duration or frame rate changed after audio preflight.'
            : 'Timeline audio inputs changed after preflight. Run the render again.',
        );
    };
    if (!copyApprovedAudio) checkTimeline(video, plan);
    return {
      report: {
        approvedMaster,
        status: 'eligible' as const,
        ...(copyApprovedAudio ? { mode: 'copy' as const } : { comparison }),
      },
      audioFrom: {
        ...audioFrom,
        ...(copyApprovedAudio && { copyApprovedAudio }),
        checkTimeline,
      },
      audioControls,
      approvedBytes,
    };
  } catch (error) {
    controls.signal?.throwIfAborted();
    if (findSourceChange(error) || findRenderDiskBudgetError(error))
      throw error;
    return {
      report: {
        approvedMaster,
        status: 'blocked' as const,
        reason: errorMessage(error),
      },
      audioFrom: undefined,
      audioControls: undefined,
    };
  }
}

export async function preflightVideoAudioReuse(
  file: string,
  output: string,
  approved: string,
  compileOptions: VideoCompileOptions,
  controls: RenderControls,
  copyApprovedAudio = false,
) {
  const pendingSources = new Map<string, string>();
  const video = await compileVideoInput(file, {
    ...compileOptions,
    recipePlan: { steps: [], pendingSources },
  });
  const plan = await compiledExecutionPlan(video);
  const result = await inspectVideoAudioReuse(
    video,
    plan,
    { ...controls, output },
    approved,
    pendingSources,
    copyApprovedAudio,
  );
  if (!result.audioFrom)
    throw new AudioReusePreflightError(result.report.reason);
  return { ...result.audioControls, audioFrom: result.audioFrom };
}
