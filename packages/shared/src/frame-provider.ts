type Ratio = { numerator: number; denominator: number };

export interface FrameRequest {
  sourceTime: Ratio;
  frame: number;
  durationFrames: number;
  frameRate: Ratio;
  logicalWidth: number;
  logicalHeight: number;
  width: number;
  height: number;
  format: 'rgba8';
  alpha: 'straight';
  resources: Readonly<Record<string, string>>;
  props: Readonly<Record<string, unknown>>;
  signal: AbortSignal;
}

export interface FramePixels {
  format: 'rgba8';
  alpha: 'straight';
  data: Uint8Array | Uint8ClampedArray;
}

export type FrameProvider = (
  request: FrameRequest,
) => FramePixels | Promise<FramePixels>;
