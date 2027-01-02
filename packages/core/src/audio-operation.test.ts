import { basename } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  qualitySteps,
  runAudioOperation,
  type AudioResult,
} from './audio-operation.js';

afterEach(() => {
  vi.restoreAllMocks();
});
test.each([
  ['baseline', 'STALE_INPUT', 'STALE_INPUT'],
  ['candidate', 'INVALID_MEASUREMENT', 'PARTIAL_OUTPUT'],
  ['candidate', 'BUDGET', 'BUDGET'],
])('quality maps %s render failure %s', async (side, code, expected) => {
  const asset = { path: 'fixture.wav', sha256: 'a'.repeat(64) };
  const entry = (id: string) => ({
    id,
    definition: id + '.sequence.ts',
    revisionId: id + '-revision',
    pcm: asset,
    renderReport: asset,
  });
  const baseline = entry('original'),
    candidate = entry('edited');
  const complete: AudioResult = {
    version: 1,
    operation: 'analyze',
    status: 'complete',
    revisionId: baseline.revisionId,
    scope: null,
    sources: [],
    stages: [],
    backends: [],
    measurements: [],
    warnings: [],
    diagnostics: [],
    outputs: [],
    usage: { elapsedMs: 0, hashedBytes: 0 },
  };
  vi.spyOn(qualitySteps, 'analyze').mockImplementation(async (_, capture) => {
    Object.assign(capture, { pcm: new Float32Array(200), start: 25, end: 125 });
    return { ...complete, analysisId: 'analysis', findings: [] };
  });
  const issue = { code, path: 'limits.maxTempBytes', message: 'render failed' };
  const render = vi
    .spyOn(qualitySteps, 'render')
    .mockImplementation(async ({ output }) =>
      basename(output!) === side + '.wav'
        ? { ...complete, status: 'error', diagnostics: [issue] }
        : complete,
    );
  const result = await runAudioOperation('quality', {
    definition: baseline.definition,
    request: {
      version: 1,
      baseline,
      candidate,
      limits: { maxTempBytes: 100000 },
    },
  });
  const calls = render.mock.calls.map(([options]) => ({
    ...options,
    output: basename(options.output!),
  }));
  const requestFor = (
    item: typeof baseline,
    name: string,
    maxTempBytes: number,
  ) => ({
    definition: item.definition,
    output: name + '.wav',
    request: { expectedRevisionId: item.revisionId, limits: { maxTempBytes } },
  });
  const first = requestFor(baseline, 'baseline', 97544);
  expect(calls).toMatchObject(
    side === 'baseline'
      ? [first]
      : [first, requestFor(candidate, 'candidate', 99144)],
  );
  if (code === 'BUDGET') expect(result.diagnostics).toEqual([issue]);
  else
    expect(result).toMatchObject({
      failures: [{ code: expected, message: issue.message }],
    });
});
