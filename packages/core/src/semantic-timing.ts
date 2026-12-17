import { z } from 'zod';
import { entityIdSchema } from './entity-id.js';
import type { TimingGraph } from './named-timing.js';
import { nativeKernels } from '@opencut/media/native-kernels';
import { clipSpeedSchema } from './clip-timing.js';
import {
  locatePhrase,
  phraseSchema,
  type SpeechPhrase,
} from './speech-phrase.js';
import { subtitleTrackSchema, validSubtitleWords } from './subtitles.js';
import {
  addTimes,
  authoredFrameRate,
  compareTimes,
  divideRatios,
  frameRateSchema,
  frameTime,
  multiplyRatios,
  subtractTimes,
  timeSchema,
  type RationalTime,
} from './time.js';
import { VideoDefinitionError } from './video-authoring-result.js';
import type { VideoDefinition } from './video-definition.js';

type Position = number | RationalTime;
type Cue = NonNullable<VideoDefinition['subtitles']>['cues'][number];
type Marker = NonNullable<VideoDefinition['markers']>[number];
type Span = { start: Position; end: Position };
type Placement = {
  at: Position;
  sourceIn?: Position;
  sourceOut: Position;
  speed?: RationalTime;
};

// Ignore presentation fields, including authoring-only font references.
const cueTimingSchema = subtitleTrackSchema.shape.cues.element
  .pick({ id: true, start: true, end: true, text: true, words: true })
  .strip();

function lookup<T extends { id: string }>(kind: string, entries: readonly T[]) {
  const index = new Map<string, T>();
  for (const entry of entries) {
    if (index.has(entry.id))
      throw new VideoDefinitionError(`Duplicate ${kind} '${entry.id}'.`);
    index.set(entry.id, entry);
  }
  return (id: string) => {
    const entry = index.get(id);
    if (!entry) throw new VideoDefinitionError(`Unknown ${kind} '${id}'.`);
    return entry;
  };
}

/** Resolve the current edit's cues and events into ordinary definition fields. Numbers are frames. */
export function createTiming({
  frameRate,
  cues = [],
  markers = [],
}: {
  frameRate: VideoDefinition['canvas']['frameRate'];
  cues?: readonly Cue[];
  markers?: readonly Marker[];
}) {
  const rate = frameRateSchema.parse(authoredFrameRate(frameRate));
  const cueById = lookup('cue', cues);
  const markerById = lookup('marker', markers);
  const time = (value: Position) =>
    typeof value === 'number'
      ? frameTime(value, rate)
      : timeSchema.parse(value);

  function speech(id: string, selection?: SpeechPhrase) {
    const cue = cueTimingSchema.parse(cueById(id));
    const { start, end, text, words } = cue;
    if (
      compareTimes(start, end) >= 0 ||
      !validSubtitleWords(cue, subtractTimes(end, start))
    )
      throw new VideoDefinitionError(`Invalid timing for cue '${id}'.`);
    if (selection === undefined) return { start, end, text };
    if (!words?.length)
      throw new VideoDefinitionError(
        `Cue '${id}' needs aligned words. Check review flags and realign.`,
      );
    const query = phraseSchema.parse(selection);
    const { first, last } = locatePhrase(id, text, words, query);
    return {
      start: addTimes(start, words[first]!.start),
      end: addTimes(start, words[last]!.end),
      text: query.phrase,
    };
  }

  /** Map an observed source point through the current trim, placement and constant speed. */
  function sourceEvent(clip: Placement, point: Position) {
    const source = time(point);
    const from = time(clip.sourceIn ?? 0);
    if (
      compareTimes(source, from) < 0 ||
      compareTimes(source, time(clip.sourceOut)) >= 0
    )
      throw new VideoDefinitionError(
        'Source event is outside the retained clip.',
      );
    const elapsed = subtractTimes(source, from);
    return addTimes(
      time(clip.at),
      clip.speed === undefined
        ? elapsed
        : divideRatios(elapsed, clipSpeedSchema.parse(clip.speed)),
    );
  }

  /** First displayed frame at or after a boundary. Shared cuts always snap identically. */
  function frame(point: Position) {
    const position = nativeKernels().framePosition(time(point), rate);
    if (!position.safe)
      throw new VideoDefinitionError('Unsafe frame position.');
    return position.ceil;
  }

  function offset(point: Position, frames: number) {
    const delta = frameTime(Math.abs(frames), rate);
    return frames < 0
      ? subtractTimes(time(point), delta)
      : addTimes(time(point), delta);
  }

  function during(span: Span, { lead = 0, tail = 0, snap = false } = {}) {
    const anchorStart = time(span.start);
    const anchorEnd = time(span.end);
    if (compareTimes(anchorStart, anchorEnd) >= 0)
      throw new VideoDefinitionError('Expected increasing anchor times.');
    const boundary = (value: RationalTime) =>
      snap ? time(frame(value)) : value;
    const start = boundary(offset(anchorStart, -lead));
    const end = boundary(offset(anchorEnd, tail));
    if (compareTimes(start, end) >= 0)
      throw new VideoDefinitionError(
        'Timing adjustments left an empty or reversed window.',
      );
    const duration = subtractTimes(end, start);
    return {
      start,
      end,
      still: { at: start, duration },
      media(sourceIn: Position = 0, speed?: RationalTime) {
        const from = time(sourceIn);
        const length =
          speed === undefined
            ? duration
            : multiplyRatios(duration, clipSpeedSchema.parse(speed));
        return {
          at: start,
          sourceIn: from,
          sourceOut: addTimes(from, length),
          ...(speed && { speed }),
        };
      },
    };
  }

  return {
    speech,
    marker: (id: string) => time(markerById(id).frame),
    sourceEvent,
    frame,
    offset,
    during,
  };
}

const bindingSchema = z
  .strictObject({
    id: entityIdSchema,
    cue: z.string().min(1).optional(),
    selection: phraseSchema.optional(),
    edge: z.enum(['start', 'end']),
    offset: z.int().optional(),
    lockedFrame: z.int().nonnegative().optional(),
  })
  .refine(
    (b) => !b.selection || b.cue !== undefined,
    'A selection requires a cue ID.',
  );
export type SpeechBinding = z.input<typeof bindingSchema>;

type SpeechWarning =
  | { kind: 'unresolved-event'; binding: SpeechBinding; reason: string }
  | {
      kind: 'locked-conflict';
      binding: SpeechBinding;
      requestedFrame: number;
      retainedFrame: number;
    };

/** Re-evaluate persistent bindings against one recording, producing named delivery markers. */
export function retargetSpeech({
  frameRate,
  at = 0,
  duration,
  cues = [],
  bindings,
}: {
  frameRate: VideoDefinition['canvas']['frameRate'];
  at?: Position;
  duration: Position;
  cues?: readonly Cue[];
  bindings: readonly SpeechBinding[];
}) {
  const rate = frameRateSchema.parse(authoredFrameRate(frameRate));
  const time = (p: Position) =>
    typeof p === 'number' ? frameTime(p, rate) : timeSchema.parse(p);
  const origin = time(at);
  const recording = { start: time(0), end: time(duration) };
  if (!recording.end.numerator)
    throw new VideoDefinitionError('Expected positive recording duration.');
  const clock = createTiming({ frameRate, cues });
  let previous = recording.start;
  for (const { id } of cues) {
    const cue = clock.speech(id);
    if (
      compareTimes(cue.start, previous) < 0 ||
      compareTimes(cue.end, recording.end) > 0
    )
      throw new VideoDefinitionError(
        `Cue '${id}' must be in order and within recording duration.`,
      );
    previous = cue.end;
  }
  const events = bindingSchema.array().parse(bindings);
  lookup('speech event', events);
  const entries: TimingGraph['entries'] = [];
  const warnings: SpeechWarning[] = [];
  for (const binding of events) {
    const { id, cue, selection, edge, lockedFrame } = binding;
    let target: number | undefined;
    try {
      const span = cue === undefined ? recording : clock.speech(cue, selection);
      const requested =
        clock.frame(addTimes(origin, span[edge])) + (binding.offset ?? 0);
      if (!Number.isSafeInteger(requested) || requested < 0)
        throw new VideoDefinitionError(
          `Event '${id}' falls outside the timeline frame range.`,
        );
      target = requested;
    } catch (error) {
      if (!(error instanceof VideoDefinitionError)) throw error;
      warnings.push({
        kind: 'unresolved-event',
        binding,
        reason: error.message,
      });
    }
    if (
      lockedFrame !== undefined &&
      target !== undefined &&
      lockedFrame !== target
    )
      warnings.push({
        kind: 'locked-conflict',
        binding,
        requestedFrame: target,
        retainedFrame: lockedFrame,
      });
    const fixed = lockedFrame ?? target;
    if (fixed !== undefined)
      entries.push({
        id,
        name: id,
        deliveryGrid: true,
        marker: { fixed, clock: 'delivery' },
      });
  }
  return { entries, warnings };
}
