import { z } from 'zod';
import {
  timeSchema,
  frameRateSchema,
  authoredFrameRate,
  frameTime,
  addTimes,
  subtractTimes,
  compareTimes,
  type RationalTime,
} from './time.js';
import { createTiming } from './semantic-timing.js';
import { VideoDefinitionError } from './video-authoring-result.js';

const rate = z.union([z.int().positive(), frameRateSchema]);
const clock = z.enum(['author', 'delivery']);
const point = z.union([
  z.strictObject({ fixed: z.int().nonnegative(), clock }),
  z.strictObject({
    anchor: z.string().min(1),
    boundary: z.enum(['start', 'end', 'marker']),
    offset: z.int().optional(),
    deliveryOffset: z.int().nonnegative().optional(),
    clock,
  }),
]);
const entry = z.union([
  z.strictObject({
    id: z.string().min(1),
    name: z.string().min(1),
    marker: point,
    deliveryGrid: z.literal(true).optional(),
  }),
  z.strictObject({
    id: z.string().min(1),
    fragments: z.array(z.string().min(1)).optional(),
    start: point.optional(),
    end: point.optional(),
    duration: z.strictObject({ frames: z.int().positive(), clock }).optional(),
  }),
]);
export const timingGraphSchema = z.strictObject({
  authorRate: rate,
  deliveryRate: rate,
  markerRate: rate.optional(),
  entries: z.array(entry),
});
export type TimingGraph = z.input<typeof timingGraphSchema>;
export const timingReportSchema = timingGraphSchema.extend({
  positions: z.array(
    z.strictObject({
      id: z.string(),
      startFrame: z.int(),
      endFrame: z.int(),
      start: timeSchema,
      end: timeSchema,
    }),
  ),
});

/** Resolve exact boundaries first; markers live on the delivery grid. */
export function resolveTiming(input: TimingGraph) {
  return evaluateTiming(input, false);
}

/** Project even contradictory durations while assembling a patch. Never publish without strict resolution. */
export function projectTiming(
  input: TimingGraph,
  visitBoundary?: BoundaryVisitor,
) {
  return evaluateTiming(input, true, visitBoundary);
}
type BoundaryVisitor = (name: string, link: z.infer<typeof point>) => void;
function evaluateTiming(
  input: TimingGraph,
  projecting: boolean,
  visitBoundary?: BoundaryVisitor,
) {
  const graph = timingGraphSchema.parse(input);
  const rates = {
    author: authoredFrameRate(graph.authorRate),
    delivery: authoredFrameRate(graph.deliveryRate),
  };
  const { frame } = createTiming({ frameRate: graph.deliveryRate });
  const entries = new Map<string, TimingGraph['entries'][number]>();
  for (const item of graph.entries) {
    if (entries.has(item.id))
      throw new VideoDefinitionError(`Duplicate timing ID '${item.id}'.`);
    entries.set(item.id, item);
  }
  graph.entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const markerRate = authoredFrameRate(graph.markerRate ?? graph.deliveryRate);
  const markerClock = createTiming({ frameRate: markerRate });
  type Point = z.infer<typeof point>;
  const inheritedGrid = new Set<string>();
  const nodes = new Map<string, Point>();
  for (const item of graph.entries) {
    const { id } = item;
    if ('marker' in item) {
      if (!item.deliveryGrid) inheritedGrid.add(`${id}.marker`);
      nodes.set(`${id}.marker`, item.marker);
      continue;
    }
    const { start, end, duration } = item;
    if ((!start && !end) || ((!start || !end) && !duration))
      throw new VideoDefinitionError(`Incomplete timing: ${id}`);
    nodes.set(
      `${id}.start`,
      start ?? {
        anchor: id,
        boundary: 'end',
        offset: -duration!.frames,
        clock: duration!.clock,
      },
    );
    nodes.set(
      `${id}.end`,
      end ?? {
        anchor: id,
        boundary: 'start',
        offset: duration!.frames,
        clock: duration!.clock,
      },
    );
  }
  // Each boundary has at most one predecessor. Walk to a known value,
  // then evaluate the path in reverse without consuming the JS call stack.
  const values = new Map<string, RationalTime>();
  for (const root of nodes.keys()) {
    if (values.has(root)) continue;
    const path = new Set<string>();
    let key = root;
    while (!values.has(key)) {
      if (path.has(key))
        throw new VideoDefinitionError(
          `Timing cycle: ${[...path, key].join(' -> ')}`,
        );
      path.add(key);
      const p = nodes.get(key);
      if (!p)
        throw new VideoDefinitionError(
          `Missing timing anchor: ${[...path].join(' -> ')}`,
        );
      if ('fixed' in p) break;
      key = `${p.anchor}.${p.boundary}`;
    }
    for (const name of [...path].reverse()) {
      const p = nodes.get(name)!;
      visitBoundary?.(name, p);
      try {
        let value: RationalTime;
        if ('fixed' in p) value = frameTime(p.fixed, rates[p.clock]);
        else {
          const base = values.get(`${p.anchor}.${p.boundary}`)!;
          const offset = p.offset ?? 0;
          const delta = frameTime(Math.abs(offset), rates[p.clock]);
          const shifted = p.deliveryOffset
            ? addTimes(base, frameTime(p.deliveryOffset, rates.delivery))
            : base;
          value =
            offset < 0
              ? subtractTimes(shifted, delta)
              : addTimes(shifted, delta);
        }
        if (name.endsWith('.marker'))
          value = frameTime(
            frame(
              inheritedGrid.has(name)
                ? frameTime(markerClock.frame(value), markerRate)
                : value,
            ),
            rates.delivery,
          );
        values.set(name, value);
      } catch (error) {
        throw new VideoDefinitionError(
          `Invalid timing for ${name}: ${String(error)}`,
        );
      }
    }
  }
  function visit(id: string) {
    const item = entries.get(id)!;
    if ('marker' in item) {
      const start = values.get(`${id}.marker`)!;
      return { start, end: start };
    }
    const start = values.get(`${id}.start`)!;
    const end = values.get(`${id}.end`)!;
    const length =
      item.duration &&
      frameTime(item.duration.frames, rates[item.duration.clock]);
    if (
      !projecting &&
      (compareTimes(start, end) >= 0 ||
        (length && compareTimes(addTimes(start, length), end) !== 0))
    ) {
      const ids = [
        id,
        ...[item.start, item.end].flatMap((p) =>
          p && 'anchor' in p ? [p.anchor] : [],
        ),
      ];
      throw new VideoDefinitionError(
        `Incomplete or incompatible timing: ${ids.join(', ')}`,
      );
    }
    return { start, end };
  }
  const positions = graph.entries.map(({ id }) => {
    const { start, end } = visit(id);
    return { id, start, end, startFrame: frame(start), endFrame: frame(end) };
  });
  const markers = graph.entries.flatMap((item) =>
    'marker' in item
      ? [{ id: item.id, name: item.name, frame: frame(visit(item.id).start) }]
      : [],
  );
  function clip(id: string) {
    const item = entries.get(id);
    if (!item || 'marker' in item)
      throw new VideoDefinitionError(`Unknown timed clip '${id}'.`);
    const { start, end } = visit(id);
    return { id, at: start, duration: subtractTimes(end, start) };
  }
  return { clip, markers, graph, timing: { ...graph, positions } };
}
