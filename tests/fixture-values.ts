// Keep the original representation, including deliberately invalid rates.
export function fraction(numerator: number, denominator = 1) {
  return { numerator, denominator };
}

export function testCanvas<Rate>(
  width: number,
  height: number,
  frameRate: Rate,
  durationFrames: number,
) {
  return { width, height, frameRate, durationFrames };
}

export function testTrack<Type extends string, Clips extends unknown[]>(
  type: Type,
  ...clips: Clips
): { type: Type; clips: Clips };
export function testTrack<Track extends object, Clips extends unknown[]>(
  track: Track,
  ...clips: Clips
): Track & { clips: Clips };
export function testTrack(track: string | object, ...clips: unknown[]) {
  return typeof track === 'string'
    ? { type: track, clips }
    : { ...track, clips };
}
