export type FrameInterval = { startFrame: number; endFrame: number };
export type TimelineItem = FrameInterval & {
  id: string;
  kind: 'clip' | 'caption' | 'transition' | 'audio' | 'marker';
  trackId?: string;
};

/** Compare matched placements on a common delivery grid. */
export function timingChange(before: FrameInterval, after: FrameInterval) {
  const movementFrames = after.startFrame - before.startFrame;
  const durationDelta = after.endFrame - before.endFrame - movementFrames;
  return {
    movementFrames,
    durationDelta,
    shiftedOnly: movementFrames !== 0 && durationDelta === 0,
  };
}

type Finding = FrameInterval & {
  kind: 'gap' | 'overlap' | 'fixed-conflict' | 'truncation';
  lane: string;
  ids: string[];
};

function laneOf(item: TimelineItem) {
  return item.kind === 'clip' ? `track:${item.trackId}` : item.kind;
}
function occupancy(
  items: readonly TimelineItem[],
  duration: number,
  keys: Set<string>,
) {
  const lanes = new Map<string, TimelineItem[]>();
  for (const key of keys) lanes.set(key, []);
  for (const item of items) {
    if (item.kind === 'transition' || item.kind === 'marker') continue;
    const lane = laneOf(item);
    const list = lanes.get(lane) ?? [];
    list.push(item);
    lanes.set(lane, list);
  }
  const findings: Finding[] = [];
  for (const [lane, list] of lanes) {
    list.sort((a, b) => a.startFrame - b.startFrame);
    let active: TimelineItem[] = [];
    let last: TimelineItem | undefined;
    for (const item of list) {
      const startFrame = last?.endFrame ?? 0;
      if (startFrame < item.startFrame)
        findings.push({
          kind: 'gap',
          lane,
          ids: last ? [last.id, item.id] : [item.id],
          startFrame,
          endFrame: item.startFrame,
        });
      active = active.filter((other) => other.endFrame > item.startFrame);
      for (const other of active)
        findings.push({
          kind: 'overlap',
          lane,
          ids: [other.id, item.id].sort(),
          startFrame: item.startFrame,
          endFrame: Math.min(item.endFrame, other.endFrame),
        });
      active.push(item);
      if (!last || last.endFrame < item.endFrame) last = item;
    }
    if ((last?.endFrame ?? 0) < duration)
      findings.push({
        kind: 'gap',
        lane,
        ids: last ? [last.id] : [],
        startFrame: last?.endFrame ?? 0,
        endFrame: duration,
      });
  }
  return findings;
}

/** Ignore translated gaps/overlaps; report only new or enlarged intervals. */
export function timelineFindings(
  before: readonly TimelineItem[],
  after: readonly TimelineItem[],
  oldDuration: number,
  duration: number,
  fixed: ReadonlySet<string>,
) {
  const keys = new Set(
    [...before, ...after]
      .filter((i) => i.kind !== 'transition' && i.kind !== 'marker')
      .map(laneOf),
  );
  const old = occupancy(before, oldDuration, keys);
  const key = (f: Finding) =>
    JSON.stringify([
      f.lane,
      f.kind,
      f.ids,
      f.kind === 'gap' && f.startFrame === 0,
    ]);
  // A new item can split a pre-existing hole without creating new empty time.
  const holes = new Map<string, Finding[]>();
  for (const f of old)
    if (f.kind === 'gap') {
      const lane = holes.get(f.lane) ?? [];
      lane.push(f);
      holes.set(f.lane, lane);
    }
  const lengths = new Map(old.map((f) => [key(f), f.endFrame - f.startFrame]));
  const findings: Finding[] = [];
  for (const f of occupancy(after, duration, keys)) {
    if ((lengths.get(key(f)) ?? 0) >= f.endFrame - f.startFrame) continue;
    if (f.kind === 'gap') {
      let startFrame = f.startFrame;
      for (const gap of holes.get(f.lane) ?? []) {
        if (gap.endFrame <= startFrame) continue;
        if (gap.startFrame >= f.endFrame) break;
        if (startFrame < gap.startFrame)
          findings.push({ ...f, startFrame, endFrame: gap.startFrame });
        startFrame = gap.endFrame;
      }
      if (startFrame < f.endFrame) findings.push({ ...f, startFrame });
      continue;
    }
    findings.push(f);
    if (
      f.kind === 'overlap' &&
      f.lane.startsWith('track:') &&
      f.ids.some((id) => fixed.has(id))
    )
      findings.push({ ...f, kind: 'fixed-conflict' });
  }
  const clips = new Map(
    before.filter((i) => i.kind === 'clip').map((i) => [i.id, i]),
  );
  for (const item of after) {
    if (
      (item.kind === 'caption' || item.kind === 'clip') &&
      item.endFrame > duration
    ) {
      findings.push({
        kind: 'truncation',
        lane: item.kind === 'caption' ? 'caption' : `track:${item.trackId}`,
        ids: [item.id],
        startFrame: Math.max(item.startFrame, duration),
        endFrame: item.endFrame,
      });
    }
    if (item.kind !== 'clip') continue;
    const previous = clips.get(item.id);
    const delta = previous && timingChange(previous, item).durationDelta;
    if (delta && delta < 0)
      findings.push({
        kind: 'truncation',
        lane: `track:${item.trackId}`,
        ids: [item.id],
        startFrame: item.endFrame,
        endFrame: item.endFrame - delta,
      });
  }
  return findings;
}
