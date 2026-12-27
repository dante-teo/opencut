export const fps = 24;
export const shots = [
  { id: 'opening', start: 0, end: 24 },
  { id: 'middle', start: 24, end: 48 },
  { id: 'closing', start: 48, end: 72 },
] as const;
export const durationFrames = shots[shots.length - 1]!.end;
export const sizes = {
  review: { width: 160, height: 90 },
  delivery: { width: 320, height: 180 },
};
