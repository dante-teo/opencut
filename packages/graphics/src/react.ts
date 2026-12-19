import { createContext, useContext, useId } from 'react';
import { seededVariation, type GraphicAudioSample } from '@opencut/shared';

export interface GraphicTiming {
  frame: number;
  durationFrames: number;
  frameRate: { numerator: number; denominator: number };
  seconds: number;
  exactSourceTime?: { numerator: number; denominator: number } | undefined;
  width: number;
  height: number;
}

export const graphicContext = createContext<{
  timing: GraphicTiming;
  resources: Record<string, string>;
  readiness: Promise<unknown>[];
  animation?: { seed: number; prepare: (() => void)[] } | undefined;
  audio?: GraphicAudioSample | undefined;
} | null>(null);

export function useGraphicContext() {
  const value = useContext(graphicContext);
  if (!value) throw new Error('Graphics hooks require an OpenCut graphic.');
  return value;
}

export function useGraphicTiming(): GraphicTiming {
  return useGraphicContext().timing;
}

export function useGraphicExactTiming() {
  const { exactSourceTime } = useGraphicTiming();
  if (!exactSourceTime)
    throw new Error('This graphic must opt into exact sampling.');
  return exactSourceTime;
}

export function useGraphicAudio(): GraphicAudioSample | undefined {
  return useGraphicContext().audio;
}

export function useGraphicFrame() {
  return useGraphicTiming().frame;
}

export function useGraphicReadiness() {
  const { readiness } = useGraphicContext();
  return (ready: Promise<unknown>) => {
    readiness.push(ready);
  };
}

export function useGraphicResources() {
  return useGraphicContext().resources as Readonly<Record<string, string>>;
}

export function useGraphicResource(id: string) {
  const { resources } = useGraphicContext();
  if (!Object.hasOwn(resources, id))
    throw new Error(`Unknown graphics resource '${id}'.`);
  return resources[id]!;
}

export function useGraphicData(id: string): unknown {
  const resource = useGraphicResource(id);
  const prefix = 'data:application/json;base64,';
  if (!resource.startsWith(prefix))
    throw new Error(`Graphics resource '${id}' is not JSON.`);
  const bytes = Uint8Array.from(atob(resource.slice(prefix.length)), (byte) =>
    byte.charCodeAt(0),
  );
  return JSON.parse(new TextDecoder().decode(bytes));
}

export function graphicProgress(frame: number, start: number, end: number) {
  if (end <= start) return frame >= end ? 1 : 0;
  const t = Math.max(0, Math.min(1, (frame - start) / (end - start)));
  return t * t * (3 - 2 * t);
}

export function useGraphicRandom() {
  const { animation } = useGraphicContext();
  if (!animation)
    throw new Error('useGraphicRandom requires animation: { version: 1 }.');
  return (id: string) => seededVariation(animation.seed, id);
}

export function useGraphicSvgId() {
  return 'opencut-' + useId().replace(/[^a-zA-Z0-9_-]/g, '-');
}
