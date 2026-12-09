import { LRUCache } from 'lru-cache';
import type {
  DialogueWindow,
  Activity as DialogueActivity,
  Interval as DialogueInterval,
  Ducking,
} from '@opencut/media/kernel-bindings';
import type { MixGainPoint } from '@opencut/shared';
import { analyzeDialogueProfile } from './media-engine.js';
import { nativeKernels } from './native-kernels.js';

const analysisCache = new LRUCache<string, DialogueProfile>({ max: 96 });

export type { DialogueWindow, DialogueActivity, DialogueInterval };
export interface DialogueProfile {
  windows: DialogueWindow[];
  floor: number;
}

export const clamp = (value: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, value));

/** K-weighted stereo energy and a coarse spectral tilt estimate in 100 ms windows. */
export async function profileDialogue(
  path: string,
  key: string,
  signal?: AbortSignal,
): Promise<DialogueProfile> {
  const cached = analysisCache.get(key);
  if (cached) return cached;
  const profile = await analyzeDialogueProfile(path, signal);
  analysisCache.set(key, profile);
  return profile;
}

export function detectDialogue(
  profile: DialogueProfile,
  pre: number,
  length: number,
  gainAt: (sample: number) => number,
): DialogueActivity {
  return nativeKernels().detectDialogue(profile.windows, pre, length, gainAt);
}

export function dialogueCurve(
  profile: DialogueProfile,
  activity: DialogueActivity,
  target: number,
  intensity: number,
  pre: number,
  length: number,
  gainAt: (sample: number) => number,
): MixGainPoint[] {
  return nativeKernels().dialogueCurve(
    profile.windows,
    activity,
    { target, intensity, pre, length },
    gainAt,
  );
}

export function musicCurve(
  activity: DialogueInterval[],
  settings: Ducking,
  length: number,
): MixGainPoint[] {
  return nativeKernels().musicCurve(activity, settings, length);
}
