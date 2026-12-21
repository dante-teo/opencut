import type { StemJob } from './stem-assets.js';
import { decodeStem, openStemWorker } from './stem-io.js';
import type { PinnedSeparator } from './separation.js';
import { checkRenderBudget } from './render-budget.js';

export function windowLayout(job: Readonly<StemJob>, model: PinnedSeparator) {
  const frames =
    (job.performance === 'memory' || model.modelId.endsWith('-deformer-v1')
      ? 4
      : 6) * job.rate;
  const overlap =
    job.quality === 'high' || job.performance === 'quality'
      ? Math.floor(frames / 3)
      : job.rate;
  const reserved =
    frames * job.channels * 4 * (2 * model.roles.length + 4) + 16 * 1048576;
  return { frames, overlap, reserved };
}

function similarity(a: Buffer, b: Buffer) {
  let xy = 0,
    xx = 0,
    yy = 0;
  for (let i = 0; i < a.length; i += 4) {
    const x = a.readFloatLE(i),
      y = b.readFloatLE(i);
    xy += x * y;
    xx += x * x;
    yy += y * y;
  }
  return xx * yy > 1e-16 ? xy / Math.sqrt(xx * yy) : 0;
}

function fingerprint(data: Buffer, rate: number, stride: number) {
  const step = stride * Math.max(1, Math.floor(data.length / stride / 4096));
  const result = Buffer.alloc(32 * 4);
  for (let k = 1; k <= 32; k++) {
    const lag = stride * Math.max(1, Math.round((rate * k) / 4000));
    let xy = 0,
      xx = 0;
    for (let channel = 0; channel < stride; channel += 4)
      for (let i = lag + channel; i < data.length; i += step) {
        const x = data.readFloatLE(i);
        xx += x * x;
        xy += x * data.readFloatLE(i - lag);
      }
    if (xx > 1e-10) result.writeFloatLE(xy / xx, (k - 1) * 4);
  }
  return result;
}

function preference(previous: Buffer[], current: Buffer[]) {
  return (
    similarity(previous[0]!, current[0]!) +
    similarity(previous[1]!, current[1]!) -
    similarity(previous[1]!, current[0]!) -
    similarity(previous[0]!, current[1]!)
  );
}

export async function* inferWindows(
  job: Readonly<StemJob>,
  model: PinnedSeparator,
  open = openStemWorker,
  align?: (mix: Buffer, voice: Buffer, n: number) => Promise<void>,
) {
  const { frames, overlap } = windowLayout(job, model);
  const stride = job.channels * 4,
    tail = overlap * stride;
  const input = Buffer.alloc(frames * stride);
  const hop = input.length - tail;
  const worker = open(job, model, frames);
  let held: Buffer[] | undefined;
  let profiles: Buffer[] | undefined;
  let filled = 0,
    decoded = 0;
  async function predict() {
    checkRenderBudget();
    job.signal.throwIfAborted();
    const outputs = await worker.infer(input);
    job.signal.throwIfAborted();
    if (outputs.length !== (align ? 1 : model.roles.length))
      throw new Error('INFERENCE_FAILED: Wrong output count.');
    for (const data of [input, ...outputs]) {
      if (data.length !== input.length)
        throw new Error('INFERENCE_FAILED: Misaligned window.');
      for (let i = 0; i < data.length; i += 4)
        if (!Number.isFinite(data.readFloatLE(i)))
          throw new Error('Nonfinite window sample.');
    }
    await align?.(input, outputs[0]!, filled / stride);
    if (model.purpose === 'speakers' && outputs.length === 2) {
      const signatures = outputs.map((data) =>
        fingerprint(data, job.rate, stride),
      );
      if (held && profiles) {
        const score = preference(held, outputs);
        if (
          (Math.abs(score) > 0.1 ? score : preference(profiles, signatures)) < 0
        ) {
          outputs.reverse();
          signatures.reverse();
        }
      }
      profiles = signatures.map((signature, i) =>
        similarity(signature, signature)
          ? signature
          : (profiles?.[i] ?? signature),
      );
    }
    if (held) {
      for (const [k, data] of outputs.entries()) {
        const previous = held[k]!;
        for (let i = 0; i < tail; i += 4) {
          const weight =
            0.5 -
            0.5 * Math.cos((Math.PI * Math.floor(i / stride)) / (overlap - 1));
          data.writeFloatLE(
            (1 - weight) * previous.readFloatLE(i) +
              weight * data.readFloatLE(i),
            i,
          );
        }
      }
    }
    return outputs;
  }
  try {
    for await (const chunk of decodeStem(job)) {
      decoded += chunk.length;
      if (decoded > Math.ceil((job.duration + 1) * job.rate) * stride)
        throw new Error('Unexpected decoded source length.');
      for (let offset = 0; offset < chunk.length;) {
        const n = chunk.copy(input, filled, offset);
        filled += n;
        offset += n;
        if (filled === input.length) {
          const outputs = await predict();
          held = outputs.map((data) => data.subarray(hop));
          yield {
            mix: input.subarray(0, hop),
            buffers: outputs.map((data) => data.subarray(0, hop)),
          };
          input.copyWithin(0, hop);
          filled = tail;
        }
      }
    }
    if (!filled || filled % stride)
      throw new Error('Unexpected decoded source length.');
    input.fill(0, filled);
    const outputs = held && filled === tail ? held : await predict();
    await worker.finish();
    yield {
      mix: input.subarray(0, filled),
      buffers: outputs.map((data) => data.subarray(0, filled)),
    };
  } finally {
    await worker.dispose();
  }
}
