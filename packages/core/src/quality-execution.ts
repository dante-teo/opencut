import { isDeepStrictEqual } from 'node:util';
import type { QualityEvaluation } from '@opencut/shared';

type ExecutionEvidence = {
  operation: unknown;
  status: unknown;
  outputs: readonly unknown[];
};

export function verifyQualityExecution(
  evaluation: QualityEvaluation,
  id: string,
  report: Record<string, unknown>,
  output: Record<string, unknown>,
  fresh: ExecutionEvidence,
): boolean {
  const reject = (code: 'PARTIAL_OUTPUT' | 'STALE_INPUT', message: string) => {
    evaluation.valid = false;
    evaluation.improvement = 'unknown';
    evaluation.failures.push({ code, message: `${id} ${message}` });
    return false;
  };
  if (
    fresh.operation !== 'render' ||
    fresh.status !== 'complete' ||
    !Array.isArray(fresh.outputs) ||
    fresh.outputs.length !== 1
  ) {
    return reject(
      'PARTIAL_OUTPUT',
      'requires one complete independent render.',
    );
  }
  const actual = fresh.outputs[0];
  if (!actual || typeof actual !== 'object' || Array.isArray(actual))
    return reject('PARTIAL_OUTPUT', 'has no independent render output.');
  const evidence = actual as Record<string, unknown>;
  if (
    typeof evidence.sha256 !== 'string' ||
    !Array.isArray(evidence.appliedStageIds) ||
    !Array.isArray(evidence.bypassedStageIds)
  ) {
    return reject(
      'PARTIAL_OUTPUT',
      'lacks independent stage execution evidence.',
    );
  }
  for (const key of ['sha256', 'appliedStageIds', 'bypassedStageIds']) {
    if (
      !isDeepStrictEqual(output[key], evidence[key]) ||
      !isDeepStrictEqual(report[key], evidence[key])
    ) {
      return reject(
        'STALE_INPUT',
        `render ${key} differs from independent execution.`,
      );
    }
  }
  if (!isDeepStrictEqual(report.processingOrder, evidence.appliedStageIds)) {
    return reject(
      'STALE_INPUT',
      'processing order differs from independent execution.',
    );
  }
  return true;
}
