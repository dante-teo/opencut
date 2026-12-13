export type PitchTime =
  { sample: number; seconds?: never } | { seconds: number; sample?: never };
export interface PitchPoint {
  id: string;
  enabled?: boolean | undefined;
  at: PitchTime;
  value: number;
}
export interface PitchCurve {
  id: string;
  enabled?: boolean | undefined;
  anchor: 'source' | 'timeline';
  start: PitchTime;
  end: PitchTime;
  unit: 'midi' | 'cents';
  interpolation: 'hold' | 'linear';
  rampMs?: number | undefined;
  points: PitchPoint[];
}

export interface PitchCurveEdit {
  action: 'add' | 'replace' | 'remove' | 'enable';
  curveId: string;
  pointId?: string | undefined;
  value?: unknown;
}

/** Mutate only a private copy. The caller validates the complete result before committing. */
export function editPitchCurves(
  original: readonly PitchCurve[],
  edits: readonly PitchCurveEdit[],
  fail: (code: string, path: string, message: string) => never,
): PitchCurve[] {
  const curves = structuredClone([...original]);
  for (const [i, edit] of edits.entries()) {
    const path = `curveEdits.${i}`;
    const curve = curves.find((item) => item.id === edit.curveId);
    if (edit.pointId !== undefined && !curve)
      fail('UNKNOWN_ID', `${path}.curveId`, 'Unknown parent curve.');
    const point = edit.pointId !== undefined;
    const id = edit.pointId ?? edit.curveId;
    const field = `${path}.${point ? 'pointId' : 'curveId'}`;
    const items: (PitchPoint | PitchCurve)[] = point ? curve!.points : curves;
    const index = items.findIndex((item) => item.id === id);
    if (edit.action === 'add' && index >= 0)
      fail('DUPLICATE_ID', field, 'ID already exists.');
    if (edit.action !== 'add' && index < 0)
      fail('UNKNOWN_ID', field, 'Unknown ID.');
    if (edit.action === 'remove') {
      if ('value' in edit)
        fail('INVALID_REQUEST', `${path}.value`, 'Remove takes no value.');
      items.splice(index, 1);
    } else if (edit.action === 'enable') {
      if (typeof edit.value !== 'boolean')
        fail('INVALID_REQUEST', `${path}.value`, 'Expected a boolean.');
      items[index]!.enabled = edit.value;
    } else {
      const value = edit.value as PitchPoint | PitchCurve;
      if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        value.id !== id
      )
        fail(
          'INVALID_REQUEST',
          `${path}.value.id`,
          'Expected a complete value with matching ID.',
        );
      if (
        point
          ? !('at' in value)
          : !('points' in value && Array.isArray(value.points))
      )
        fail(
          'INVALID_REQUEST',
          `${path}.value`,
          'Expected a complete matching point or curve.',
        );
      if (point) {
        const at = (value as PitchPoint).at;
        if (
          !at ||
          typeof at !== 'object' ||
          Array.isArray(at) ||
          'sample' in at === 'seconds' in at ||
          !Number.isSafeInteger(pitchSample(at)) ||
          pitchSample(at) < 0
        )
          fail(
            'INVALID_REQUEST',
            `${path}.value.at`,
            'Expected one nonnegative sample position or typed seconds.',
          );
      } else {
        const incoming = (value as PitchCurve).points;
        for (const [j, item] of incoming.entries()) {
          if (
            !item ||
            typeof item !== 'object' ||
            !item.at ||
            typeof item.at !== 'object'
          )
            fail(
              'INVALID_REQUEST',
              `${path}.value.points.${j}.at`,
              'Expected a point with a typed time.',
            );
        }
      }
      if (index >= 0) items.splice(index, 1);
      const next = point
        ? curve!.points.findIndex(
            (p) => pitchSample(p.at) > pitchSample((value as PitchPoint).at),
          )
        : index;
      items.splice(next < 0 ? items.length : next, 0, structuredClone(value));
    }
  }
  return curves;
}

export function pitchSample(time: PitchTime): number {
  return time.sample ?? Math.round(time.seconds! * 48000);
}

export function validatePitchCurves(
  curves: readonly PitchCurve[],
  issue: (code: string, path: (string | number)[], message: string) => void,
) {
  const ids = new Set<string>();
  for (const [i, curve] of curves.entries()) {
    const path = ['curves', i];
    if (ids.has(curve.id))
      issue(
        'DUPLICATE_ID',
        [...path, 'id'],
        'Curve IDs must be unique within a stage.',
      );
    ids.add(curve.id);
    const start = pitchSample(curve.start),
      end = pitchSample(curve.end);
    if (!Number.isSafeInteger(start))
      issue(
        'INVALID_REQUEST',
        [...path, 'start'],
        'Start exceeds the 48 kHz sample clock.',
      );
    if (!Number.isSafeInteger(end) || end <= start)
      issue(
        'INVALID_REQUEST',
        [...path, 'end'],
        'End must be a safe sample position after start.',
      );
    const pointIds = new Set<string>(),
      times = new Set<number>();
    let previous = -1;
    for (const [j, point] of curve.points.entries()) {
      const field = [...path, 'points', j];
      if (pointIds.has(point.id))
        issue(
          'DUPLICATE_ID',
          [...field, 'id'],
          'Point IDs must be unique within a curve.',
        );
      pointIds.add(point.id);
      const at = pitchSample(point.at);
      if (times.has(at))
        issue(
          'DUPLICATE_TIME',
          [...field, 'at'],
          'Two points resolve to the same 48 kHz sample.',
        );
      else if (
        !Number.isSafeInteger(at) ||
        at < start ||
        at >= end ||
        at < previous
      )
        issue(
          'INVALID_REQUEST',
          [...field, 'at'],
          'Points must increase strictly within [start,end).',
        );
      previous = at;
      times.add(at);
      const [min, max] =
        curve.unit === 'midi' ? ([0, 127] as const) : ([-600, 600] as const);
      if (
        !Number.isFinite(point.value) ||
        point.value < min ||
        point.value > max
      )
        issue(
          'INVALID_REQUEST',
          [...field, 'value'],
          `Expected ${min} through ${max} ${curve.unit}.`,
        );
    }
  }
}

/** Keep authored coordinates intact. Only the active intersection is clipped. */
export function resolvePitchCurves(
  curves: readonly PitchCurve[],
  timelineStart: number,
  sourceStart: number,
  length: number,
) {
  return curves.map((curve) => {
    const offset = curve.anchor === 'source' ? timelineStart - sourceStart : 0;
    const startSample = pitchSample(curve.start) + offset;
    const endSample = pitchSample(curve.end) + offset;
    const pointSamples = curve.points.map(
      (point) => pitchSample(point.at) + offset,
    );
    const points = curve.points.flatMap((point, i) =>
      point.enabled === false
        ? []
        : [{ sample: pointSamples[i]!, value: point.value }],
    );
    const start = Math.max(startSample, timelineStart);
    const end = Math.min(endSample, timelineStart + length);
    const active =
      curve.enabled !== false && points.length && start < end
        ? { startSample: start, endSample: end }
        : null;
    const rampSamples = Math.min(
      Math.round((curve.rampMs ?? 10) * 48),
      Math.floor((endSample - startSample) / 2),
    );
    return {
      id: curve.id,
      unit: curve.unit,
      interpolation: curve.interpolation,
      startSample,
      endSample,
      pointSamples,
      points,
      active,
      rampSamples,
    };
  });
}
export type ResolvedPitchCurve = ReturnType<typeof resolvePitchCurves>[number];

export function pitchOverlap(resolved: readonly ResolvedPitchCurve[]) {
  const active = resolved
    .filter((c) => c.active)
    .sort((a, b) => a.active!.startSample - b.active!.startSample);
  return active.find(
    (curve, i) =>
      i > 0 && curve.active!.startSample < active[i - 1]!.active!.endSample,
  );
}

export function pitchCurveValue(curve: ResolvedPitchCurve, sample: number) {
  const { points, active, startSample, endSample, rampSamples } = curve;
  if (!active || sample < active.startSample || sample >= active.endSample)
    return null;
  let lo = 0,
    hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid]!.sample <= sample) lo = mid + 1;
    else hi = mid;
  }
  const a = points[Math.max(0, lo - 1)]!;
  const b = points[lo];
  const value =
    curve.interpolation === 'linear' && lo && b
      ? a.value +
        (b.value - a.value) * ((sample - a.sample) / (b.sample - a.sample))
      : a.value;
  const gain = rampSamples
    ? Math.max(
        0,
        Math.min(
          1,
          (sample - startSample) / rampSamples,
          (endSample - 1 - sample) / rampSamples,
        ),
      )
    : 1;
  return { value, gain, unit: curve.unit };
}
