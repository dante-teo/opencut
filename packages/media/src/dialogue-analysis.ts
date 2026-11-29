import type { MixGainPoint } from '@opencut/shared';
import { analyzeDialogueProfile } from './media-engine.js';
import { nativeKernels } from './native-kernels.js';

const analysisCache = new Map<string, DialogueProfile>();

export interface DialogueWindow {
  from: number;
  to: number;
  level: number;
  tone: number;
}

export interface DialogueProfile {
  windows: DialogueWindow[];
  floor: number;
}
export interface DialogueInterval {
  from: number;
  to: number;
}
export interface DialogueActivity {
  phrases: DialogueInterval[];
  level: number;
  tone: number;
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
  if (cached) {
    analysisCache.delete(key);
    analysisCache.set(key, cached);
    return cached;
  }
  const profile = await analyzeDialogueProfile(path, signal);
  analysisCache.set(key, profile);
  if (analysisCache.size > 96)
    analysisCache.delete(analysisCache.keys().next().value!);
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
  settings: {
    depthDb: number;
    attackMs: number;
    holdMs: number;
    releaseMs: number;
  },
  length: number,
): MixGainPoint[] {
  return nativeKernels().musicCurve(activity, settings, length);
}
