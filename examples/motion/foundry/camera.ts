type Point3 = [number, number, number];

export function shot(t: number): { eye: Point3; look: Point3 } {
  if (t < 2.25)
    return {
      eye: [2.94 + 0.48 * t, 0.94 + 0.26 * t, 2.81 + 0.72 * t],
      look: [3.38 + 0.14 * t, 0.94, 0.7],
    };
  if (t < 4.25)
    return {
      eye: [6.35 - (t - 2.25) * 1.1, 4.16, 4.56],
      look: [4.77 - (t - 2.25) * 1.45, 0.38, 1.38],
    };
  if (t < 6.25)
    return {
      eye: [
        -2.55 + (t - 4.25) * 1.77,
        -1.98 + (t - 4.25) * 0.7,
        5.26 - (t - 4.25) * 0.94,
      ],
      look: [0, 0, 1],
    };
  const u = 1 - Math.exp(-1.52 * (t - 6.25)),
    kick = 0.084 * Math.exp(-6 * Math.abs(t - 6.62));
  return {
    eye: [
      1 + 2.6 * u + kick * Math.sin(t * 99),
      -0.58 - 2 * u + kick * Math.cos(t * 75),
      3.4 + 16 * u,
    ],
    look: [0, 0, 1],
  };
}
