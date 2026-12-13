import type { PictureRange } from './picture-cache.js';
import type { RenderProgress } from './render-progress.js';
import type { VideoTimelineOptions } from './render.js';

type Span = { startFrame: number; endFrame: number };
type Job = Span & {
  cost: number;
  done: number;
  active: boolean;
  status?: PictureRange['status'];
};
type GraphicWork = {
  units: number;
  done: number;
  browser: boolean;
  frameCount: number;
};
type Reporter = (event: RenderProgress) => void;
export const estimates = new WeakMap<Reporter, ExportEstimate>();

// Cost units are relative priors, never seconds. Calibrate against elapsed
// wall time across all workers. Capture is serialized, composition can fan out.
export class ExportEstimate {
  private jobs = new Map<number, Job>();
  private graphics = new Map<string, GraphicWork>();
  private clips: NonNullable<VideoTimelineOptions['visualClips']> = [];
  private workers = 1;
  private persistent = false;
  private reused = 0;

  private encoding = 0;
  private audio = 0;
  private pictureDone = false;
  private browserObserved = false;
  private revisionSegment: Job | undefined;
  private pictureSnapshot:
    ReturnType<ExportEstimate['summarizePicture']> | undefined;
  private rangeSnapshot:
    ReturnType<ExportEstimate['summarizeRanges']> | undefined;
  private graphicSnapshot:
    ReturnType<ExportEstimate['summarizeGraphics']> | undefined;

  planRevision(segments: readonly (Span & { action: 'copy' | 'encode' })[]) {
    this.graphicSnapshot = undefined;
    this.rangeSnapshot = undefined;
    this.pictureSnapshot = undefined;
    this.started = true;
    for (const segment of segments) {
      const length = segment.endFrame - segment.startFrame;
      this.jobs.set(segment.startFrame, {
        ...segment,
        active: false,
        done: 0,
        cost: length * (segment.action === 'copy' ? 0.05 : 1),
      });
      this.encoding += length * 0.05; // final join and mux
    }
  }
  startSegment(start: number) {
    this.revisionSegment = this.jobs.get(start);
    this.activate(start);
  }
  private rate = 0;
  private lastTime = 0;
  private lastWork = 0;
  private samples = 0;
  private unstable = 0;
  private maximum = 0;
  private mode = '';
  private started = false;
  private estimate: number | null = null;
  plan(
    options: VideoTimelineOptions,
    ranges: Span[] = [],
    workers = 1,
    delivery?: {
      outputWidth: number;
      outputHeight: number;
      outputFrameCount: number;
    },
  ) {
    this.graphicSnapshot = undefined;
    this.rangeSnapshot = undefined;
    this.pictureSnapshot = undefined;
    this.started = true;
    this.persistent = !!options.pictureCache;
    this.workers = Math.min(workers, ranges.length || 1);
    const pixels = (options.width * options.height) / 2073600;
    const count = options.range
      ? options.range.endFrame - options.range.startFrame
      : options.frameCount;
    const encodedPixels = delivery
      ? (delivery.outputHeight * delivery.outputWidth) / 2073600
      : pixels;
    this.encoding =
      (delivery?.outputFrameCount ?? count) *
      (options.pictureFrom
        ? 0.05
        : (options.codec === 'hevc' ? 2 : 1) *
          (options.encoder === 'videotoolbox' ? 0.45 : 1) *
          Math.max(0.15, encodedPixels));
    this.audio =
      options.professionalMix?.enabled !== false && options.professionalMix
        ? count * 0.25
        : 0;
    if (options.pictureFrom) return;
    const clips = [
      ...(options.visualClips ?? []),
      ...(options.visualTransitions ?? []).flatMap((t) => t.layers),
    ];
    const costs = ranges.map((range) => range.endFrame - range.startFrame);
    const ordered = ranges.every(
      (range, i) =>
        range.startFrame <= range.endFrame &&
        (i === 0 || ranges[i - 1]!.endFrame <= range.startFrame),
    );
    // Visit intersecting ranges in authored clip order so floating-point
    // additions remain identical to the exhaustive calculation.
    for (const clip of clips) {
      const start = clip.timelineStartFrame;
      const end = start + clip.frameCount;
      let first = 0;
      if (ordered) {
        let last = ranges.length;
        while (first < last) {
          const middle = (first + last) >>> 1;
          if (ranges[middle]!.endFrame <= start) first = middle + 1;
          else last = middle;
        }
      }
      for (let i = first; i < ranges.length; i++) {
        const range = ranges[i]!;
        if (ordered && range.startFrame >= end) break;
        const frames = this.overlap(start, clip.frameCount, range);
        costs[i] = costs[i]! + 0.4 * frames;
      }
    }
    for (const [i, range] of ranges.entries()) {
      const cost = costs[i]!;
      this.jobs.set(range.startFrame, {
        ...range,
        cost: (cost * Math.max(0.15, pixels)) / this.workers,
        done: 0,
        active: false,
      });
    }
    // Transition layers can repeat a clip ID. Match the first authored clip
    // just as capture's previous linear lookup did.
    const frameCounts = new Map<string, number>();
    for (const c of clips) {
      if (!frameCounts.has(c.clipId)) frameCounts.set(c.clipId, c.frameCount);
      if (!c.graphic) continue;
      const browser = c.graphic.durationFrames !== undefined;
      const length = this.overlap(
        c.timelineStartFrame,
        c.frameCount,
        options.range ?? { startFrame: 0, endFrame: options.frameCount },
      );
      if (!length) continue;
      const units =
        (browser ? length * 5 : 1) *
        Math.max(0.15, (c.graphic.width * c.graphic.height) / 2073600);
      this.graphics.set(c.clipId, {
        units,
        done: 0,
        browser,
        frameCount: frameCounts.get(c.clipId)!,
      });
    }
    // Reused ranges only credit graphics. Keep every occurrence of a matching
    // ID, including transition layers, in authored order.
    this.clips = this.graphics.size
      ? clips.filter((clip) => this.graphics.has(clip.clipId))
      : [];
  }
  private overlap(start: number, n: number, span: Span) {
    return Math.max(
      0,
      Math.min(start + n, span.endFrame) - Math.max(start, span.startFrame),
    );
  }
  activate(start: number) {
    const job = this.jobs.get(start);
    if (job && !job.active) {
      job.active = true;
      this.rangeSnapshot = undefined;
      this.pictureSnapshot = undefined;
    }
  }
  finish(start: number, status: PictureRange['status']) {
    const job = this.jobs.get(start);
    if (!job || job.status) return;
    this.rangeSnapshot = undefined;
    this.pictureSnapshot = undefined;
    if (job === this.revisionSegment) this.revisionSegment = undefined;
    job.status = status;
    job.active = false;
    job.done = job.cost;
    if (status !== 'reused' || !this.clips.length) return;
    this.graphicSnapshot = undefined;
    for (const c of this.clips) {
      const g = this.graphics.get(c.clipId);
      if (!g) continue;
      g.done = Math.min(
        g.units,
        g.done +
          (g.units * this.overlap(c.timelineStartFrame, c.frameCount, job)) /
            c.frameCount,
      );
    }
  }
  capture(id: string, frames: number, cached = false) {
    const g = this.graphics.get(id);
    if (!g) return;
    this.graphicSnapshot = undefined;
    this.pictureSnapshot = undefined;
    if (g.browser && !cached && !this.browserObserved) {
      // Start sampling the shared renderer separately from the cheap opening.
      this.browserObserved = true;
      this.mode = '';
    }
    g.done = Math.min(
      g.units,
      g.done + (g.units * frames) / (g.browser ? g.frameCount : 1),
    );
  }
  // Reuse the summary until picture work changes. Encoding, verification,
  // heartbeats and intermediate writes can all report the same picture state.
  private pictureProgress() {
    return (this.pictureSnapshot ??= this.summarizePicture());
  }

  private summarizeRanges() {
    let completed = 0,
      reused = 0,
      active = 0,
      rangeCost = 0,
      rangeDone = 0;
    for (const job of this.jobs.values()) {
      if (job.status) completed++;
      if (job.status === 'reused') reused++;
      if (job.active) active++;
      rangeCost += job.cost;
      rangeDone += job.done;
    }
    return { completed, reused, active, rangeCost, rangeDone };
  }

  private summarizeGraphics() {
    let graphicCost = 0,
      graphicDone = 0,
      unobservedBrowser = false;
    for (const graphic of this.graphics.values()) {
      graphicCost += graphic.units;
      graphicDone += graphic.done;
      if (graphic.browser && graphic.done < graphic.units)
        unobservedBrowser = true;
    }
    return { graphicCost, graphicDone, unobservedBrowser };
  }

  private summarizePicture() {
    const ranges = (this.rangeSnapshot ??= this.summarizeRanges());
    const graphics = (this.graphicSnapshot ??= this.summarizeGraphics());
    const { completed, reused, active, rangeCost, rangeDone } = ranges;
    const { graphicCost, graphicDone, unobservedBrowser } = graphics;
    const count = this.jobs.size;
    const picture = rangeCost + graphicCost;
    return {
      picture,
      donePicture: this.pictureDone ? picture : rangeDone + graphicDone,
      unseen:
        !this.browserObserved &&
        !this.pictureDone &&
        completed < Math.max(1, count) &&
        unobservedBrowser,
      counters: {
        plannedWorkers: count ? this.workers : null,
        persistentRanges: count ? this.persistent : null,
        totalRanges: count || null,
        completedRanges: count ? completed : null,
        reusedRanges: count ? reused : null,
        activeRanges: count ? active : null,
        remainingRanges: count ? count - completed : null,
        invalidatedRanges: null,
      },
    };
  }

  observe(e: RenderProgress, time: number, idle: number) {
    const stage = e.stage;
    const ready = stage === 'ready';
    // A child render's percentage describes only its temporary segment.
    const segment = this.revisionSegment;
    if (segment && e.overall?.percent != null) {
      const done = Math.max(
        segment.done,
        (segment.cost * e.overall.percent) / 100,
      );
      if (done !== segment.done) {
        segment.done = done;
        this.rangeSnapshot = undefined;
        this.pictureSnapshot = undefined;
      }
    }
    const job = !segment && e.range && this.jobs.get(e.range.startFrame);
    if (job && e.range) {
      const done = Math.max(
        job.done,
        job.cost *
          Math.min(
            1,
            e.range.processedFrames / (job.endFrame - job.startFrame),
          ),
      );
      if (done !== job.done) {
        job.done = done;
        this.rangeSnapshot = undefined;
        this.pictureSnapshot = undefined;
      }
    }
    const encode = !segment && (stage === 'encoding' || stage === 'muxing');
    const verify =
      !segment && (stage === 'verification' || stage === 'encoding-complete');
    if ((encode || verify) && !this.pictureDone) {
      this.pictureDone = true;
      this.pictureSnapshot = undefined;
    }
    const { picture, donePicture, unseen, counters } = this.pictureProgress();
    const reused = counters.reusedRanges ?? 0;
    const fraction = Math.min(
      1,
      e.processedFrames / Math.max(1, e.totalFrames),
    );
    const audio = this.pictureDone
      ? this.audio
      : stage === 'audio-mastering'
        ? this.audio * (0.5 + 0.5 * fraction)
        : stage === 'audio-analysis'
          ? this.audio * 0.5 * fraction
          : 0;
    const total = picture + this.audio + this.encoding;
    const work =
      donePicture +
      audio +
      this.encoding * (verify ? 1 : encode ? fraction : 0);
    const known =
      this.started && total > 0 && (!e.indeterminate || verify || encode);
    if (known) {
      const percent = verify
        ? 98 + (stage === 'verification' ? fraction : 0)
        : 3 + (94 * work) / total;
      this.maximum = Math.max(
        this.maximum,
        Math.min(99, Math.round(percent * 10) / 10),
      );
    }
    const mode = encode
      ? 'encode'
      : verify
        ? 'verify'
        : stage?.startsWith('audio')
          ? 'audio'
          : 'picture';
    // Reset on phase changes or cache jumps. A hit is not a throughput sample.
    if (this.mode !== mode || reused !== this.reused || !known) {
      this.mode = mode;
      this.reused = reused;
      this.lastTime = time;
      this.lastWork = work;
      this.samples = this.rate = this.unstable = 0;
      this.estimate = null;
    }
    if (!e.heartbeat && work > this.lastWork && time - this.lastTime >= 0.2) {
      const speed = (work - this.lastWork) / (time - this.lastTime);
      if (this.rate && (speed < this.rate * 0.4 || speed > this.rate * 2.5))
        this.unstable = 3;
      else this.unstable = Math.max(0, this.unstable - 1);
      this.rate = this.rate ? this.rate * 0.6 + speed * 0.4 : speed;
      this.lastTime = time;
      this.lastWork = work;
      this.samples++;
      this.estimate = Math.ceil(
        (total - work + this.encoding * 0.02) / this.rate,
      );
    }
    const stalled = idle >= 30;
    let reason: string | null = null;
    if (!ready) {
      if (stalled) reason = 'stalled-progress';
      else if (!known || e.indeterminate) reason = 'unbounded-stage';
      else if (verify || idle >= 10 || work >= total)
        reason = 'waiting-for-dependency';
      else if (unseen) reason = 'unobserved-renderer';
      else if (this.samples < 2) reason = 'insufficient-samples';
      else if (this.unstable) reason = 'unstable-throughput';
    }
    const eta = ready ? 0 : reason ? null : this.estimate;
    const bottleneck =
      e.detail ??
      (encode
        ? stage === 'muxing'
          ? 'muxing'
          : 'video-encoding'
        : verify
          ? 'verification'
          : mode === 'audio'
            ? 'audio-processing'
            : stage === 'composition' && counters.activeRanges
              ? 'picture-composition'
              : null);
    return {
      ...counters,
      percent: ready ? 100 : known ? this.maximum : null,
      estimatedRemainingSeconds: eta,
      confidence:
        eta === null
          ? 'unknown'
          : ready || (encode && this.samples >= 8)
            ? 'high'
            : this.samples >= 4 && encode
              ? 'medium'
              : 'low',
      reason,
      bottleneck,
      bottleneckEvidence: bottleneck ? 'inferred' : null,
      suspectedStall: stalled,
    };
  }
}
