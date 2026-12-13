import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { decodeQualityAsset } from '@opencut/media';
import type {
  QualityAsset,
  QualityCandidate,
  QualityEvaluation,
  QualityRequest,
} from '@opencut/shared';
import type { AudioResult } from './audio-operation.js';
import { fingerprintFile } from './video-integrity.js';
import type { QualityPair } from './quality-evaluation.js';
import { verifyQualityExecution } from './quality-execution.js';

type Failure = QualityEvaluation['failures'][number]['code'];
class InvalidAsset extends Error {
  constructor(
    readonly code: Failure,
    message: string,
  ) {
    super(message);
  }
}
function invalid(code: Failure, message: string): never {
  throw new InvalidAsset(code, message);
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    invalid('CORRUPT_OUTPUT', 'Expected a render report object.');
  return value as Record<string, unknown>;
}
function coverage(mapping: unknown) {
  if (!Array.isArray(mapping)) invalid('STALE_INPUT', 'Missing clip mapping.');
  return mapping.map((item) =>
    Object.fromEntries(
      Object.entries(record(item)).filter(
        ([key]) =>
          ![
            'effects',
            'bus',
            'volume',
            'gainKeys',
            'fadeIn',
            'fadeOut',
            'role',
            'stemRoute',
          ].includes(key),
      ),
    ),
  );
}
function serialized(value: unknown): unknown {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}
function verifyReport(
  value: unknown,
  candidate: QualityCandidate,
  fresh: AudioResult,
  count: number,
  evaluation: QualityEvaluation,
) {
  const report = record(value);
  if (
    report.status !== 'complete' ||
    report.operation !== 'render' ||
    report.version !== 1 ||
    !Array.isArray(report.outputs) ||
    report.outputs.length !== 1
  )
    invalid(
      'PARTIAL_OUTPUT',
      `${candidate.id} requires one complete version 1 audio render.`,
    );
  if (
    fresh.status !== 'complete' ||
    fresh.revisionId !== candidate.revisionId ||
    report.revisionId !== candidate.revisionId
  )
    invalid('STALE_INPUT', `${candidate.id} revision is no longer current.`);
  for (const key of [
    'sources',
    'scope',
    'mapping',
    'context',
    'stages',
    'processingOrder',
  ]) {
    if (
      fresh[key] === undefined ||
      !isDeepStrictEqual(report[key], serialized(fresh[key]))
    )
      invalid(
        'STALE_INPUT',
        `${candidate.id} render ${key} differs from the resolved definition.`,
      );
  }
  const output = record(report.outputs[0]);
  if (
    typeof output.path !== 'string' ||
    resolve(output.path) !== resolve(candidate.pcm.path) ||
    output.sha256 !== candidate.pcm.sha256 ||
    output.revisionId !== candidate.revisionId
  )
    invalid(
      'STALE_INPUT',
      `${candidate.id} PCM identity differs from its report.`,
    );
  if (output.channels !== 2 || output.sampleRateHz !== 48000)
    invalid('LAYOUT_MISMATCH', `${candidate.id} requires 48 kHz stereo.`);
  if (output.sampleCount !== count)
    invalid(
      'PARTIAL_OUTPUT',
      `${candidate.id} report has different sample coverage.`,
    );
  if (
    !Array.isArray(output.appliedStageIds) ||
    !Array.isArray(output.bypassedStageIds)
  )
    invalid(
      'PARTIAL_OUTPUT',
      `${candidate.id} lacks stage execution evidence.`,
    );
  const applied = output.appliedStageIds,
    bypassed = output.bypassedStageIds;
  const stages = [...applied, ...bypassed];
  if (
    new Set(stages).size !== stages.length ||
    stages.some(
      (id) =>
        typeof id !== 'string' ||
        !fresh.stages.some((stage) => stage.id === id),
    ) ||
    !Array.isArray(fresh.processingOrder) ||
    applied.some((id) => !(fresh.processingOrder as unknown[]).includes(id)) ||
    fresh.processingOrder.some((id) => !stages.includes(id))
  )
    invalid('STALE_INPUT', `${candidate.id} stage execution is inconsistent.`);
  return verifyQualityExecution(
    evaluation,
    candidate.id,
    report,
    output,
    fresh,
  );
}

export async function loadQualityAssets(
  request: QualityRequest,
  report: QualityEvaluation,
  baseline: AudioResult,
  candidate: AudioResult,
  count: number,
  freshBaseline: Float32Array,
  signal: AbortSignal,
  check: () => void,
) {
  const assets: QualityAsset[] = [];
  const verify = async (asset: QualityAsset) => {
    check();
    const info = await lstat(asset.path);
    if (!info.isFile() || !info.size)
      invalid('PARTIAL_OUTPUT', `Missing regular file for ${asset.path}.`);
    const fingerprint = await fingerprintFile(asset.path, signal);
    if (fingerprint.sha256 !== asset.sha256 || fingerprint.bytes !== info.size)
      invalid('STALE_INPUT', `Content changed for ${asset.path}.`);
    check();
  };
  const decode = async (asset: QualityAsset, delivery: boolean) => {
    await verify(asset);
    assets.push(asset);
    return decodeQualityAsset(asset.path, count, delivery, signal);
  };
  try {
    if (
      !isDeepStrictEqual(
        serialized(baseline.sources),
        serialized(candidate.sources),
      ) ||
      !isDeepStrictEqual(
        serialized(baseline.scope),
        serialized(candidate.scope),
      ) ||
      !isDeepStrictEqual(
        serialized(baseline.context),
        serialized(candidate.context),
      ) ||
      !isDeepStrictEqual(
        serialized(coverage(baseline.mapping)),
        serialized(coverage(candidate.mapping)),
      )
    )
      invalid(
        'STALE_INPUT',
        'Source identity or timeline coverage differs between revisions.',
      );
    for (const [input, fresh] of [
      [request.baseline, baseline],
      [request.candidate, candidate],
    ] as const) {
      const asset = input.renderReport;
      const info = await lstat(asset.path);
      if (!info.isFile() || info.size > 8 * 1024 * 1024)
        invalid(
          'CORRUPT_OUTPUT',
          'Render report must be a regular file within 8 MiB.',
        );
      const bytes = await readFile(asset.path, { signal });
      if (
        bytes.length !== info.size ||
        createHash('sha256').update(bytes).digest('hex') !== asset.sha256
      )
        invalid('STALE_INPUT', `${input.id} render report digest mismatch.`);
      if (
        !verifyReport(
          JSON.parse(bytes.toString('utf8')),
          input,
          fresh,
          count,
          report,
        )
      )
        return undefined;
      assets.push(asset);
    }
    const dry = await decode(request.baseline.pcm, false);
    if (
      freshBaseline.length !== dry.pcm.length ||
      !freshBaseline.every((v, i) => v === dry.pcm[i])
    )
      invalid(
        'STALE_INPUT',
        'Supplied baseline differs from the unchanged timeline PCM.',
      );
    const pcm: QualityPair = {
      baseline: dry,
      candidate: await decode(request.candidate.pcm, false),
    };
    let decoded: QualityPair | undefined;
    if (request.baseline.delivery || request.candidate.delivery) {
      if (!request.baseline.delivery || !request.candidate.delivery)
        invalid('PARTIAL_OUTPUT', 'Supply delivery audio for both revisions.');
      const left = await decode(request.baseline.delivery, true);
      const right = await decode(request.candidate.delivery, true);
      decoded = { baseline: left, candidate: right };
      report.limitations.push(
        `Excluded decoder tail padding in samples per channel, baseline ${left.trailingPaddingSamples}, candidate ${right.trailingPaddingSamples}. Picture sync uses presentation bounds.`,
      );
    }
    const truth = request.truth
      ? (await decode(request.truth, false)).pcm
      : undefined;
    for (const asset of assets) await verify(asset);
    return { pcm, decoded, truth };
  } catch (error) {
    check();
    signal.throwIfAborted();
    const message = error instanceof Error ? error.message : String(error);
    const code =
      error instanceof InvalidAsset
        ? error.code
        : ((
            [
              'STALE_INPUT',
              'PARTIAL_OUTPUT',
              'CORRUPT_OUTPUT',
              'MISALIGNED',
              'LAYOUT_MISMATCH',
              'SYNC_ERROR',
            ] as const
          ).find((value) => message.startsWith(value)) ??
          ((error as NodeJS.ErrnoException)?.code === 'ENOENT'
            ? 'PARTIAL_OUTPUT'
            : 'CORRUPT_OUTPUT'));
    report.failures.push({ code, message });
    return undefined;
  }
}
