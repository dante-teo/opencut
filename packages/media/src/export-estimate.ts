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
type Reporter = (event: RenderProgress) => void;
export const estimates = new WeakMap<Reporter, ExportEstimate>();

// Cost units are relative priors, never seconds. Calibrate against elapsed
// wall time across all workers. Capture is serialized, composition can fan out.
export class ExportEstimate {
  private jobs = new Map<number, Job>();
  private graphics = new Map<
    string,
    { units: number; done: number; browser: boolean }
  >();
  private clips: NonNullable<VideoTimelineOptions['visualClips']> = [];
  private workers = 1;
  private persistent = false;
  private reused = 0;

  private encoding = 0;
  private audio = 0;
  private pictureDone = false;
  private browserObserved = false;
  private revisionSegment: Job | undefined;

  planRevision(segments: readonly (Span & { action: 'copy' | 'encode' })[]) {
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
    for (const range of ranges) {
      let cost = range.endFrame - range.startFrame;
      for (const c of clips)
        cost += 0.4 * this.overlap(c.timelineStartFrame, c.frameCount, range);
      this.jobs.set(range.startFrame, {
        ...range,
        cost: (cost * Math.max(0.15, pixels)) / this.workers,
        done: 0,
        active: false,
      });
    }
    for (const c of clips) {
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
      this.graphics.set(c.clipId, { units, done: 0, browser });
    }
    this.clips = clips;
  }
  private overlap(start: number, n: number, span: Span) {
    return Math.max(
      0,
      Math.min(start + n, span.endFrame) - Math.max(start, span.startFrame),
    );
  }
  activate(start: number) {
    const job = this.jobs.get(start);
    if (job) job.active = true;
  }
  finish(start: number, status: PictureRange['status']) {
    const job = this.jobs.get(start);
    if (!job || job.status) return;
    if (job === this.revisionSegment) this.revisionSegment = undefined;
    job.status = status;
    job.active = false;
    job.done = job.cost;
    if (status !== 'reused') return;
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
    const clip = this.clips.find((c) => c.clipId === id);
    if (g?.browser && !cached && !this.browserObserved) {
      // Start sampling the shared renderer separately from the cheap opening.
      this.browserObserved = true;
      this.mode = '';
    }
    if (g && clip)
      g.done = Math.min(
        g.units,
        g.done + (g.units * frames) / (g.browser ? clip.frameCount : 1),
      );
  }
  // Capture and writing can each emit an event per frame. Accumulate in
  // place so those updates don't allocate arrays of every planned range.
  private pictureProgress() {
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
    let graphicCost = 0,
      graphicDone = 0,
      unobservedBrowser = false;
    for (const graphic of this.graphics.values()) {
      graphicCost += graphic.units;
      graphicDone += graphic.done;
      if (graphic.browser && graphic.done < graphic.units)
        unobservedBrowser = true;
    }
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
    if (segment && e.overall?.percent != null)
      segment.done = Math.max(
        segment.done,
        (segment.cost * e.overall.percent) / 100,
      );
    const job = !segment && e.range && this.jobs.get(e.range.startFrame);
    if (job && e.range)
      job.done = Math.max(
        job.done,
        job.cost *
          Math.min(
            1,
            e.range.processedFrames / (job.endFrame - job.startFrame),
          ),
      );
    const encode = !segment && (stage === 'encoding' || stage === 'muxing');
    const verify =
      !segment && (stage === 'verification' || stage === 'encoding-complete');
    if (encode || verify) this.pictureDone = true;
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
