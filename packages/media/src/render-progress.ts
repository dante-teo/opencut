import { estimates, ExportEstimate } from './export-estimate.js';
import { performance } from 'node:perf_hooks';
import { MediaError } from './process.js';

export interface RenderProgress {
  overall?: ReturnType<ExportEstimate['observe']>;
  event: 'progress';
  phase: 'rendering' | 'verifying';
  stage?:
    | 'preparation'
    | 'graphics'
    | 'composition'
    | 'audio-analysis'
    | 'audio-mastering'
    | 'encoding'
    | 'encoding-complete'
    | 'ready'
    | 'muxing'
    | 'verification'
    | 'review-labels';
  clipId?: string;
  detail?: 'browser-capture' | 'intermediate-writing' | 'graphic-rasterization';
  cacheHits?: number;
  range?: { startFrame: number; endFrame: number; processedFrames: number };
  percent: number;
  processedFrames: number;
  totalFrames: number;
  elapsedSeconds: number;
  remainingSeconds: number | null;
  /** Stage throughput estimate, when available. */
  estimateScope?: 'stage';
  /** Active wall-clock time across the export and time since meaningful progress. */
  exportElapsedSeconds?: number;
  idleSeconds?: number;
  heartbeat?: true;
  indeterminate?: true;
}

type ProgressReporter = (event: RenderProgress) => void;
const trackedCallbacks = new WeakSet<ProgressReporter>();

/** Cache ranges can span more frames than the selected preview. */
export function renderCompositionProgress(
  start: number,
  end: number,
  report?: ProgressReporter,
) {
  if (!report) return;
  const progress = renderProgress(Math.max(1, end - start), report, {
    stage: 'composition',
  });
  const completed = new Map<number, number>();
  let total = 0;
  progress.start();
  return (range: NonNullable<RenderProgress['range']>) => {
    const from = Math.max(start, range.startFrame);
    const to = Math.min(end, range.startFrame + range.processedFrames);
    const previous = completed.get(range.startFrame) ?? 0;
    const overlap = Math.max(previous, to - from);
    completed.set(range.startFrame, overlap);
    total += overlap - previous;
    progress.update(total, range);
  };
}

/** Keep temporary files on their own stage clocks. Only the delivery
 * observer may announce publication or complete a revision range. */
export function revisionProgress(
  report: ProgressReporter | undefined,
  segments: Parameters<ExportEstimate['planRevision']>[0],
  count: number,
) {
  if (!report) return;
  const estimate = estimates.get(report)!;
  estimate.planRevision(segments);
  const composition = renderProgress(count, report, { stage: 'composition' });
  const verification = renderProgress(count, report, {
    stage: 'verification',
    indeterminate: true,
  });
  return {
    child(event: RenderProgress) {
      if (event.stage !== 'ready' && !event.heartbeat) report(event);
    },
    start(start: number) {
      estimate.startSegment(start);
      composition.update(start);
    },
    finish(segment: (typeof segments)[number]) {
      estimate.finish(
        segment.startFrame,
        segment.action === 'copy' ? 'reused' : 'rendered',
      );
      composition.update(segment.endFrame);
    },
    mux: () =>
      renderProgress(count, report, {
        stage: 'muxing',
        indeterminate: true,
      }).start(),
    verifying: verification.verifying,
    ready: () =>
      renderProgress(count, report, { stage: 'ready' }).update(count),
  };
}

/** Use the outermost render entry point's clock through every nested stage. */
export async function withExportProgress<T>(
  onProgress: ProgressReporter | undefined,
  run: (
    report: ProgressReporter | undefined,
    signal: AbortSignal | undefined,
  ) => Promise<T>,
  signal?: AbortSignal,
) {
  if (!onProgress || trackedCallbacks.has(onProgress))
    return run(onProgress, signal);
  const estimate = new ExportEstimate();
  const notify = onProgress;
  const controller = new AbortController();
  const active = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal;
  let observerFailure: MediaError | undefined;
  const started = performance.now();
  let lastVisible = started;
  let lastEvent = started;
  let current: RenderProgress | undefined;
  function emit(event: RenderProgress, now: number) {
    lastEvent = now;
    try {
      notify({
        ...event,
        overall: estimate.observe(
          event,
          (now - started) / 1000,
          (now - lastVisible) / 1000,
        ),
        exportElapsedSeconds: (now - started) / 1000,
        idleSeconds: (now - lastVisible) / 1000,
      });
    } catch (cause) {
      if (event.stage === 'ready') {
        process.emitWarning(
          'OpenCut ready progress handler failed: ' + String(cause),
        );
        return;
      }
      observerFailure ??= new MediaError(
        'OpenCut render progress handler failed.',
        { cause },
      );
      controller.abort(observerFailure);
    }
  }
  const timer = setInterval(() => {
    const now = performance.now();
    // The final verification notification runs before publication. Leave the
    // commit and its receipts free of timer callbacks after that boundary.
    if (
      active.aborted ||
      !current ||
      current.stage === 'ready' ||
      (current.stage === 'verification' && current.percent === 100)
    )
      return;
    if (now - lastEvent >= 4000) emit({ ...current, heartbeat: true }, now);
  }, 5000);
  timer.unref();
  function report(event: RenderProgress) {
    if (observerFailure) throw observerFailure;
    const now = performance.now();
    if (
      !current ||
      current.stage !== event.stage ||
      current.phase !== event.phase ||
      current.clipId !== event.clipId ||
      current.detail !== event.detail ||
      current.range?.startFrame !== event.range?.startFrame ||
      current.range?.processedFrames !== event.range?.processedFrames ||
      current.processedFrames !== event.processedFrames
    )
      lastVisible = now;
    current = event;
    emit(event, now);
    if (observerFailure) throw observerFailure;
  }
  estimates.set(report, estimate);
  trackedCallbacks.add(report);
  try {
    renderProgress(1, report, {
      stage: 'preparation',
      indeterminate: true,
    }).start();
    const result = await run(report, active);
    if (observerFailure) throw observerFailure;
    return result;
  } catch (error) {
    throw observerFailure ?? error;
  } finally {
    clearInterval(timer);
    estimates.delete(report);
    trackedCallbacks.delete(report);
  }
}

/** FFmpeg -progress records end with progress=continue/end, independent of chunks. */
export function renderProgress(
  totalFrames: number,
  onProgress?: (progress: RenderProgress) => void,
  details?: Pick<
    RenderProgress,
    'stage' | 'clipId' | 'detail' | 'indeterminate'
  >,
  cacheHits?: () => number,
) {
  let started: number | undefined;
  let pending = '';
  let frames = 0;
  let processedFrames = 0;
  let previousHits = 0;
  const emit = (
    phase: RenderProgress['phase'],
    range?: RenderProgress['range'],
  ) => {
    const now = performance.now();
    const elapsedSeconds = (now - (started ??= now)) / 1000;
    const remainingSeconds =
      phase === 'rendering' &&
      !details?.indeterminate &&
      processedFrames > 0 &&
      processedFrames < totalFrames
        ? (elapsedSeconds * (totalFrames - processedFrames)) / processedFrames
        : null;
    onProgress?.({
      event: 'progress',
      phase,
      ...details,
      ...(range && { range }),
      ...(cacheHits && { cacheHits: cacheHits() }),
      percent: (processedFrames / totalFrames) * 100,
      processedFrames,
      totalFrames,
      elapsedSeconds,
      remainingSeconds,
      ...(remainingSeconds !== null && { estimateScope: 'stage' }),
    });
  };
  function update(frames: number, range?: RenderProgress['range']) {
    if (
      onProgress &&
      details?.clipId &&
      details.detail !== 'intermediate-writing' &&
      frames > processedFrames
    ) {
      const hits = cacheHits?.() ?? 0;
      estimates
        .get(onProgress)
        ?.capture(
          details.clipId,
          frames - processedFrames,
          hits - previousHits >= frames - processedFrames,
        );
      previousHits = hits;
    }
    processedFrames = Math.max(processedFrames, Math.min(totalFrames, frames));
    emit('rendering', range);
  }
  return {
    start: () => emit('rendering'),
    update,
    chunk: (chunk: Buffer) => {
      pending += chunk.toString('utf8');
      let end: number;
      while ((end = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, end).trim();
        pending = pending.slice(end + 1);
        const separator = line.indexOf('=');
        const key = line.slice(0, separator);
        const value = line.slice(separator + 1);
        if (key === 'frame' && /^\d+$/.test(value)) {
          const n = Number(value);
          if (Number.isSafeInteger(n)) frames = n;
        }
        if (key === 'progress' && (value === 'continue' || value === 'end'))
          update(frames);
      }
    },
    verifying: (complete = true) => {
      processedFrames = complete ? totalFrames : 0;
      emit('verifying');
    },
  };
}
