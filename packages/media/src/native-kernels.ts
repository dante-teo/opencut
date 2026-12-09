import type { RenderTimeMapping } from '@opencut/shared';
import type { AudioRenderClip } from './audio-graph.js';
import type { ImageIcc } from './probe.js';
import { createRequire } from 'node:module';
import { evaluateVisual } from '@opencut/shared';
import type {
  KeyframeLocator,
  VisualGroup,
  VisualKeyframes,
  VisualTransform,
  VisualKeyframe,
} from '@opencut/shared';

import type {
  AudioSampleWindow as NativeAudioWindow,
  Time,
} from '../dist/kernel-bindings.js';

export interface AudioSampleWindow extends Omit<
  NativeAudioWindow,
  'gainSamples'
> {
  gainSamples: Readonly<NativeAudioWindow['gainSamples']>;
}

type GeneratedKernels = typeof import('../dist/kernel-bindings.js');
interface KernelContracts {
  inspectImageIcc(path: string): Promise<ImageIcc>;
  validRenderClocks(
    picture: readonly RenderTimeMapping[],
    audio: readonly Pick<
      AudioRenderClip,
      'frameCount' | 'retiming' | 'fadeIn' | 'fadeOut'
    >[],
    rate: Time,
  ): boolean;
  planAudioSampleWindows(
    clips: readonly Pick<
      AudioRenderClip,
      | 'timelineStartFrame'
      | 'sourceStartFrame'
      | 'frameCount'
      | 'retiming'
      | 'fadeIn'
      | 'fadeOut'
      | 'gainKeys'
    >[],
    rate: Time,
  ): AudioSampleWindow[];
  scalePreviewGroup(
    style: VisualGroup,
    projectWidth: number,
    projectHeight: number,
    width: number,
    height: number,
  ): Omit<VisualGroup, 'id' | 'tracks'>;
}

type Kernels = Omit<GeneratedKernels, keyof KernelContracts> & KernelContracts;

const require = createRequire(import.meta.url);
let kernels: Kernels | undefined;

export function nativeKernels(): Kernels {
  return (kernels ??= require('../dist/opencut-kernels.node') as Kernels);
}

/** Compile each immutable animation channel once for this render or evaluation. */
export function createRenderVisualSampler() {
  const channels = new WeakMap<
    readonly VisualKeyframe[],
    InstanceType<Kernels['KeyframeChannel']>
  >();
  const locate: KeyframeLocator = (keys, time, start) => {
    let channel = channels.get(keys);
    if (!channel) {
      channel = new (nativeKernels().KeyframeChannel)(
        keys.map(({ time }) => time),
      );
      channels.set(keys, channel);
    }
    const { right, progress } = channel.locate(time, start);
    return {
      right,
      progress: progress
        ? Number(progress.numerator) / Number(progress.denominator)
        : 0,
    };
  };
  return function sample<T extends VisualTransform>(
    visual: T,
    keys: VisualKeyframes | undefined,
    time: Time,
    start?: Time,
  ): T {
    return evaluateVisual(visual, keys, time, start, locate);
  };
}
