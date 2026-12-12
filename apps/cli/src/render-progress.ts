import type { RenderProgress } from '@opencut/media';

let attempt = 1;
export function restartProgress() {
  attempt++;
}
export function progressAttempt() {
  return attempt;
}
let lastLine = 0;
let lastStage: string | undefined;
/** Keep machine-readable events on stderr and give interactive users the layer and frame count. */
export function writeRenderProgress(event: RenderProgress, json?: boolean) {
  if (json) {
    process.stderr.write(JSON.stringify({ ...event, attempt }) + '\n');
    return;
  }
  const now = Date.now();
  if (lastStage === event.stage && now - lastLine < 500 && event.percent < 100)
    return;
  lastLine = now;
  lastStage = event.stage;
  const overall = event.overall;
  const labels = {
    preparation: 'Preparing export',
    composition: 'Compositing',
    graphics: 'Rendering graphics',
    'audio-analysis': 'Analyzing audio',
    'audio-mastering': 'Mastering audio',
    encoding: 'Encoding',
    muxing: 'Combining picture and audio',
    'encoding-complete': 'Encoding complete',
    verification: 'Verifying',
    'review-labels': 'Rendering review labels',
    ready: 'Ready',
  };
  const stage = event.stage ? labels[event.stage] : event.phase;
  const details = [
    event.clipId && event.detail && `${event.detail} ${event.clipId}`,
    !event.indeterminate &&
      `${event.processedFrames}/${event.totalFrames} frames`,
    event.range &&
      `range [${event.range.startFrame}, ${event.range.endFrame}): ${event.range.processedFrames}/${event.range.endFrame - event.range.startFrame} frames`,
    `${(event.exportElapsedSeconds ?? event.elapsedSeconds).toFixed(1)}s elapsed`,
    event.idleSeconds !== undefined &&
      `${event.idleSeconds.toFixed(1)}s since last progress`,
    event.remainingSeconds !== null &&
      `stage ETA ${event.remainingSeconds.toFixed(1)}s`,
    overall?.percent != null && `Overall ${overall.percent}%`,
    overall?.estimatedRemainingSeconds != null
      ? `ETA ${overall.estimatedRemainingSeconds}s (${overall.confidence})`
      : overall?.reason,
    overall?.totalRanges &&
      `${overall.completedRanges}/${overall.totalRanges} ranges (${overall.reusedRanges} reused)`,
    overall?.bottleneck && `likely ${overall.bottleneck}`,
    event.cacheHits !== undefined && `${event.cacheHits} cache hits`,
  ].filter(Boolean);
  process.stderr.write(`${stage} · ${details.join(' · ')}\n`);
}
