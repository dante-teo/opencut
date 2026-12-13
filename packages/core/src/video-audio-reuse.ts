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

function audioInputKey(
  video: CompiledVideo,
  plan: ExecutionPlan,
  pendingSources?: ReadonlyMap<string, string>,
) {
  const { runs, loudnessClips } = audioReuseDependencies(plan);
  const clips = [...runs.flat(), ...loudnessClips];
  // An approved master has no binding to the external neural model bytes.
  for (const clip of clips) {
    const effects = [
      ...(clip.effects ?? []),
      ...(clip.stemRoute?.inputs.flatMap((input) => input.effects) ?? []),
    ];
    if (
      effects.some(
        (effect) =>
          effect.type === 'denoise' &&
          effect.enabled !== false &&
          effect.strength !== 0,
      )
    )
      throw new MediaError(
        'Render denoised audio directly. Approved audio reuse cannot verify the DeepFilterNet model identity.',
      );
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
    ...(clips.some((clip) =>
      [
        ...(clip.effects ?? []),
        ...(clip.stemRoute?.inputs.flatMap((input) => input.effects) ?? []),
      ].some(
        (effect) =>
          (effect.type === 'tone' || effect.type === 'level') &&
          effect.enabled !== false,
      ),
    )
      ? ['eq-k-weighted-level-48k-v1']
      : []),
    ...(clips.some((clip) =>
      [
        ...(clip.effects ?? []),
        ...(clip.stemRoute?.inputs.flatMap((input) => input.effects) ?? []),
      ].some((effect) => effect.type === 'declip' && effect.enabled !== false),
    )
      ? [declipVersion]
      : []),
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

export async function inspectVideoAudioReuse(
  video: CompiledVideo,
  plan: ExecutionPlan,
  controls: RenderControls & { output: string },
  approved: string,
  pendingSources: ReadonlyMap<string, string>,
) {
  const approvedMaster = resolve(approved);
  try {
    const key = audioInputKey(video, plan, pendingSources);
    const { audioFrom, audioControls, comparison, approvedBytes } =
      await preflightTimelineAudio({ ...plan, ...controls }, approvedMaster);
    const checkTimeline = (
      currentVideo: CompiledVideo,
      currentPlan: ExecutionPlan,
    ) => {
      if (audioInputKey(currentVideo, currentPlan) !== key)
        throw new AudioReusePreflightError(
          'Timeline audio inputs changed after preflight. Run the render again.',
        );
    };
    checkTimeline(video, plan);
    return {
      report: { approvedMaster, status: 'eligible' as const, comparison },
      audioFrom: { ...audioFrom, checkTimeline },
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

/** Check the audio before the delivery compilation can materialize picture recipes. */
export async function preflightVideoAudioReuse(
  file: string,
  output: string,
  approved: string,
  compileOptions: VideoCompileOptions,
  controls: RenderControls,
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
  );
  if (!result.audioFrom)
    throw new AudioReusePreflightError(result.report.reason);
  return { ...result.audioControls, audioFrom: result.audioFrom };
}
