import { performance } from 'node:perf_hooks';

type TimedRange = { startFrame: number; endFrame: number; seconds: number };
type TimedLayer = {
  clipId: string;
  stage: 'text-raster' | 'transform';
  seconds: number;
};

function slowest<T extends { seconds: number }>(list: T[], item: T) {
  list.push(item);
  list.sort((a, b) => b.seconds - a.seconds);
  if (list.length > 5) list.pop();
}

export class RenderPerformance {
  private readonly start = performance.now();
  private prepared = this.start;
  private encoded = this.start;
  private active = 0;
  private peak = 0;
  private rangeSeconds = 0;
  private audioSeconds = 0;
  private readonly ranges: TimedRange[] = [];
  private readonly layers: TimedLayer[] = [];
  beginRange(startFrame: number, endFrame: number) {
    const start = performance.now();
    this.peak = Math.max(this.peak, ++this.active);
    return () => {
      this.active--;
      const seconds = (performance.now() - start) / 1000;
      this.rangeSeconds += seconds;
      slowest(this.ranges, { startFrame, endFrame, seconds });
    };
  }
  beginLayer(clipId: string, stage: TimedLayer['stage']) {
    const start = performance.now();
    return () =>
      slowest(this.layers, {
        clipId,
        stage,
        seconds: (performance.now() - start) / 1000,
      });
  }
  beginAudio() {
    const start = performance.now();
    return () => {
      this.audioSeconds += (performance.now() - start) / 1000;
    };
  }
  beginOutput() {
    this.prepared = performance.now();
  }
  beginVerification() {
    this.encoded = performance.now();
  }
  report() {
    const end = performance.now();
    return {
      timelineSeconds: (end - this.start) / 1000,
      stages: {
        prepareAndStageSeconds: (this.prepared - this.start) / 1000,
        outputPassSeconds: (this.encoded - this.prepared) / 1000,
        verificationSeconds: (end - this.encoded) / 1000,
      },
      detail: {
        audioPreparationSeconds: this.audioSeconds,
        pictureWorkerSeconds: this.rangeSeconds,
        peakPictureWorkers: this.peak,
        slowestPictureRanges: this.ranges,
        slowestLayerStages: this.layers,
      },
    };
  }
}
