export const blendModes = ['normal', 'multiply', 'screen', 'overlay'] as const;
export type BlendMode = (typeof blendModes)[number];

export interface VisualGroup {
  id: string;
  tracks: readonly string[];
  matte?: string | undefined;
  x?: number | undefined;
  y?: number | undefined;
  scale?: number | undefined;
  rotation?: number | undefined;
  opacity?: number | undefined;
  blend?: BlendMode | undefined;
  clip?: { x: number; y: number; width: number; height: number } | undefined;
  blur?: number | undefined;
  backdropBlur?: number | undefined;
}
