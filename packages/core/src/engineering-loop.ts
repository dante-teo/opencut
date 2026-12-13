export interface EngineeringLimits {
  maxIterations: number;
  maxCandidates: number;
  maxTimeMs: number;
  maxTempBytes: number;
  maxMemoryBytes: number;
  maxThreads: number;
}

export type EngineeringStop =
  | 'target'
  | 'diminishing-returns'
  | 'iterations'
  | 'candidates'
  | 'time'
  | 'storage'
  | 'memory'
  | 'cancelled'
  | 'failure';

type Resources = Pick<
  EngineeringLimits,
  'maxTimeMs' | 'maxTempBytes' | 'maxMemoryBytes' | 'maxThreads'
>;

export interface EngineeringContext {
  signal: AbortSignal;
  remaining(): Resources;
  reserve(bytes: number, memory: number): () => void;
  retain(bytes: number): void;
}

export interface EngineeringEvidence<R> {
  id: string;
  revisionId: string;
  revision: R;
  sourceIds: readonly string[];
  backendIds: readonly string[];
  renderReport: unknown;
  evaluation: unknown;
  verified: boolean;
  rejectionReasons: readonly string[];
}

export interface EngineeringSelection {
  comparisonId: string;
  evaluationsById?: Readonly<Record<string, unknown>>;
  selectionId: string;
  decision: 'selected' | 'baseline' | 'abstain';
  selectedId: string | null;
  targetMet: boolean;
  ranking: readonly unknown[];
  rejected: readonly { id: string; reasons: readonly string[] }[];
  reasons: readonly string[];
}

export interface EngineeringProposal<S> {
  candidateId: string;
  settings: S;
  proposal: unknown;
}

interface Attempt<S, R> {
  iteration: number;
  candidateId: string;
  parentId: string;
  proposal: unknown;
  settings: S;
  evidence: EngineeringEvidence<R> | null;
  comparisonId: string | null;
  selection: EngineeringSelection | null;
  rejectionReasons: string[];
  usage: { elapsedMs: number; retainedBytes: number };
}

export interface EngineeringDriver<S, R> {
  preflight(
    context: EngineeringContext,
  ): Promise<{
    historyBytes: number;
    baselineBytes: number;
    candidateBytes: number;
    workingBytes: number;
    memoryBytes: number;
  }>;
  baseline(context: EngineeringContext): Promise<EngineeringEvidence<R>>;
  selectBaseline?(
    baseline: EngineeringEvidence<R>,
    context: EngineeringContext,
  ): Promise<EngineeringSelection>;
  verifyInputs(context: EngineeringContext): Promise<void>;
  propose(
    original: R,
    best: EngineeringEvidence<R> | null,
    attempts: readonly Attempt<S, R>[],
    context: EngineeringContext,
  ): Promise<EngineeringProposal<S> | null>;
  render(
    original: R,
    proposal: EngineeringProposal<S>,
    context: EngineeringContext,
  ): Promise<EngineeringEvidence<R>>;
  select(
    baseline: EngineeringEvidence<R>,
    candidates: readonly EngineeringEvidence<R>[],
    context: EngineeringContext,
  ): Promise<EngineeringSelection>;
}

export class EngineeringBudgetError extends Error {
  readonly code = 'BUDGET';
  readonly reason: 'time' | 'storage' | 'memory';
  constructor(reason: 'time' | 'storage' | 'memory') {
    super(`Engineering ${reason} budget exhausted.`);
    this.reason = reason;
  }
}

export async function finalizeEngineeringHistory(
  signal: AbortSignal,
  deadline: number,
  writePending: (signal: AbortSignal) => Promise<void>,
  commit: () => void,
  rollback: (reason: 'cancelled' | 'time' | 'failure') => void,
  now: () => number = () => performance.now(),
) {
  const check = () => {
    signal.throwIfAborted();
    if (now() >= deadline) throw new EngineeringBudgetError('time');
  };
  check();
  await writePending(signal);
  try {
    check();
    commit();
    check();
  } catch (error) {
    const timedOut =
      signal.reason instanceof EngineeringBudgetError &&
      signal.reason.reason === 'time';
    rollback(
      timedOut || (!signal.aborted && now() >= deadline)
        ? 'time'
        : signal.aborted
          ? 'cancelled'
          : 'failure',
    );
    throw error;
  }
}

function bytes(value: number) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError('Expected a nonnegative safe byte count.');
  return value;
}

export async function runEngineeringLoop<S, R>(
  limits: EngineeringLimits,
  driver: EngineeringDriver<S, R>,
  external?: AbortSignal,
  started = performance.now(),
) {
  // A caller may reuse or mutate its request while preflight is awaiting I/O.
  limits = { ...limits };
  const keys = [
    'maxIterations',
    'maxCandidates',
    'maxTimeMs',
    'maxTempBytes',
    'maxMemoryBytes',
    'maxThreads',
  ] as const;
  if (
    keys.some(
      (key) => !Number.isSafeInteger(limits[key]) || limits[key] <= 0,
    ) ||
    limits.maxIterations > 100 ||
    limits.maxCandidates > 256 ||
    limits.maxTimeMs > 2147483647
  ) {
    throw new RangeError('INVALID_REQUEST: Invalid engineering limits.');
  }
  const deadline = started + limits.maxTimeMs;
  const controller = new AbortController();
  const signal = external
    ? AbortSignal.any([external, controller.signal])
    : controller.signal;
  const timer = setTimeout(
    () => controller.abort(new EngineeringBudgetError('time')),
    Math.max(0, Math.ceil(deadline - performance.now())),
  );
  let retained = 0,
    reserved = 0,
    memory = 0,
    peakStorage = 0,
    peakMemory = 0;
  const remaining = () => {
    signal.throwIfAborted();
    const maxTimeMs = Math.floor(deadline - performance.now());
    if (maxTimeMs <= 0) {
      const error = new EngineeringBudgetError('time');
      controller.abort(error);
      throw error;
    }
    return {
      maxTimeMs,
      maxTempBytes: limits.maxTempBytes - retained - reserved,
      maxMemoryBytes: limits.maxMemoryBytes - memory,
      maxThreads: limits.maxThreads,
    };
  };
  const context: EngineeringContext = {
    signal,
    remaining,
    reserve(storage, native) {
      const available = remaining();
      if (bytes(storage) > available.maxTempBytes)
        throw new EngineeringBudgetError('storage');
      if (bytes(native) > available.maxMemoryBytes)
        throw new EngineeringBudgetError('memory');
      reserved += storage;
      memory += native;
      peakStorage = Math.max(peakStorage, retained + reserved);
      peakMemory = Math.max(peakMemory, memory);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        reserved -= storage;
        memory -= native;
      };
    },
    retain(storage) {
      if (bytes(storage) > remaining().maxTempBytes)
        throw new EngineeringBudgetError('storage');
      retained += storage;
      peakStorage = Math.max(peakStorage, retained + reserved);
    },
  };
  const attempts: Attempt<S, R>[] = [];
  const candidates: EngineeringEvidence<R>[] = [];
  const seen = new Set<string>();
  let baseline: EngineeringEvidence<R> | null = null;
  let best: EngineeringEvidence<R> | null = null;
  let baselineSelection: EngineeringSelection | null = null;
  let selection: EngineeringSelection | null = null;
  let stopReason: EngineeringStop = 'iterations';
  let diagnostic: { code: string; message: string } | null = null;
  let active: Attempt<S, R> | undefined;
  let attemptStart = started,
    attemptBytes = 0;
  let iteration = 0;
  const finishAttempt = () => {
    if (!active) return;
    active.usage = {
      elapsedMs: Math.ceil(performance.now() - attemptStart),
      retainedBytes: retained - attemptBytes,
    };
    active = undefined;
  };
  const check = async () => {
    remaining();
    await driver.verifyInputs(context);
    remaining();
  };
  try {
    remaining();
    const estimate = await driver.preflight(context);
    const capacity = remaining();
    let available = capacity.maxTempBytes;
    for (const cost of [
      estimate.historyBytes,
      estimate.baselineBytes,
      estimate.candidateBytes,
      estimate.workingBytes,
    ]) {
      if (bytes(cost) > available) throw new EngineeringBudgetError('storage');
      available -= cost;
    }
    if (
      bytes(estimate.memoryBytes) >
      capacity.maxMemoryBytes - estimate.historyBytes
    )
      throw new EngineeringBudgetError('memory');
    context.retain(estimate.historyBytes);
    // Keep the in-memory history allocation out of every subsequent child budget.
    context.reserve(0, estimate.historyBytes);
    await check();
    const original = structuredClone(await driver.baseline(context));
    await check();
    if (
      !original.verified ||
      original.rejectionReasons.length ||
      !original.id ||
      !original.revisionId
    )
      throw new Error('Baseline verification failed.');
    baseline = original;
    best = driver.selectBaseline ? null : original;
    let initialMeasurementsRequired = false;
    if (driver.selectBaseline) {
      const initial = structuredClone(
        await driver.selectBaseline(structuredClone(original), context),
      );
      await check();
      if (
        !initial.comparisonId ||
        !initial.selectionId ||
        (initial.decision === 'baseline'
          ? initial.selectedId !== original.id ||
            initial.rejected.some((item) => item.id === original.id)
          : initial.decision !== 'abstain' ||
            initial.selectedId !== null ||
            initial.targetMet)
      ) {
        throw new Error('Invalid baseline decision.');
      }
      if (
        initial.ranking.some(
          (row) =>
            !row ||
            typeof row !== 'object' ||
            !('id' in row) ||
            row.id !== original.id,
        ) ||
        initial.rejected.some((item) => item.id !== original.id)
      ) {
        throw Object.assign(
          new Error('Baseline decision references an unsubmitted revision.'),
          { code: 'STALE_INPUT' },
        );
      }
      if (initial.evaluationsById) {
        if (
          initial.ranking.length !== (initial.decision === 'baseline' ? 1 : 0)
        ) {
          throw Object.assign(
            new Error('Measured baseline decision disagrees with its ranking.'),
            { code: 'STALE_INPUT' },
          );
        }
        if (
          Object.keys(initial.evaluationsById).length !== 1 ||
          !Object.hasOwn(initial.evaluationsById, original.id) ||
          initial.evaluationsById[original.id] == null
        ) {
          throw Object.assign(
            new Error('Comparison omitted baseline measurements.'),
            { code: 'STALE_INPUT' },
          );
        }
        initialMeasurementsRequired = true;
        original.evaluation = structuredClone(
          initial.evaluationsById[original.id],
        );
      }
      baselineSelection = structuredClone(initial);
      delete baselineSelection.evaluationsById;
      selection = baselineSelection;
      best = initial.decision === 'baseline' ? original : null;
      if (initial.targetMet) stopReason = 'target';
    }
    seen.add(original.id);
    while (
      stopReason !== 'target' &&
      iteration < limits.maxIterations &&
      attempts.length < limits.maxCandidates
    ) {
      iteration++;
      await check();
      const proposal = structuredClone(
        await driver.propose(
          structuredClone(original.revision),
          structuredClone(best),
          structuredClone(attempts),
          context,
        ),
      );
      remaining();
      if (!proposal) {
        stopReason = 'diminishing-returns';
        break;
      }
      if (!proposal.candidateId) throw new Error('Missing candidate identity.');
      attemptStart = performance.now();
      attemptBytes = retained;
      active = {
        iteration,
        candidateId: proposal.candidateId,
        parentId: best?.id ?? original.id,
        proposal: structuredClone(proposal.proposal),
        settings: structuredClone(proposal.settings),
        evidence: null,
        comparisonId: null,
        selection: null,
        rejectionReasons: [],
        usage: { elapsedMs: 0, retainedBytes: 0 },
      };
      attempts.push(active);
      if (seen.has(proposal.candidateId)) {
        active.rejectionReasons.push('DUPLICATE_PROPOSAL');
        stopReason = 'diminishing-returns';
        break;
      }
      seen.add(proposal.candidateId);
      await check();
      const budget = remaining();
      if (estimate.candidateBytes > budget.maxTempBytes - estimate.workingBytes)
        throw new EngineeringBudgetError('storage');
      if (estimate.memoryBytes > budget.maxMemoryBytes)
        throw new EngineeringBudgetError('memory');
      const evidence = structuredClone(
        await driver.render(
          structuredClone(original.revision),
          structuredClone(proposal),
          context,
        ),
      );
      // Preserve provenance if cancellation or input verification fails after rendering.
      active.evidence = { ...evidence, verified: false };
      await check();
      if (evidence.id !== proposal.candidateId || !evidence.revisionId)
        throw new Error('Candidate identity mismatch.');
      const expectedSources = [...original.sourceIds].sort();
      const actualSources = [...evidence.sourceIds].sort();
      // Preserve the rejected render's provenance without admitting it to ranking.
      if (
        actualSources.length !== expectedSources.length ||
        actualSources.some((id, index) => id !== expectedSources[index])
      ) {
        active.evidence = {
          ...evidence,
          verified: false,
          rejectionReasons: [...evidence.rejectionReasons, 'STALE_INPUT'],
        };
        throw Object.assign(
          new Error('Candidate sources differ from the preserved baseline.'),
          { code: 'STALE_INPUT' },
        );
      }
      active.evidence = evidence;
      active.rejectionReasons.push(...evidence.rejectionReasons);
      if (!evidence.verified)
        throw new Error('Candidate verification incomplete.');
      if (evidence.rejectionReasons.length) {
        stopReason = 'diminishing-returns';
        break;
      }
      candidates.push(evidence);
      // The comparison contract permits sixteen challengers plus the baseline.
      // Only a winning challenger advances the loop, so the incumbent is always
      // the preceding candidate. Keep older evidence and decisions in history.
      const submitted = candidates.slice(-16);
      let decision: EngineeringSelection;
      try {
        decision = structuredClone(
          await driver.select(
            structuredClone(original),
            structuredClone(submitted),
            context,
          ),
        );
        await check();
      } catch (error) {
        active.evidence = { ...evidence, verified: false };
        throw error;
      }
      const winner =
        decision.selectedId === original.id
          ? original
          : submitted.find((item) => item.id === decision.selectedId);
      const submittedIds = new Set([
        original.id,
        ...submitted.map((item) => item.id),
      ]);
      if (
        decision.ranking.some(
          (row) =>
            !row ||
            typeof row !== 'object' ||
            !('id' in row) ||
            typeof row.id !== 'string' ||
            !submittedIds.has(row.id),
        ) ||
        decision.rejected.some((item) => !submittedIds.has(item.id)) ||
        (decision.selectedId !== null && !winner)
      ) {
        throw Object.assign(
          new Error(
            'Selection references a revision outside the submitted comparison.',
          ),
          { code: 'STALE_INPUT' },
        );
      }
      const measurements = decision.evaluationsById;
      const rankedIds = decision.ranking.map(
        (row) => (row as { id: string }).id,
      );
      const rejectedIds = decision.rejected.map((item) => item.id);
      if (
        measurements &&
        (new Set(rankedIds).size !== rankedIds.length ||
          new Set(rejectedIds).size !== rejectedIds.length ||
          rankedIds.some((id) => rejectedIds.includes(id)))
      ) {
        throw Object.assign(
          new Error(
            'Comparison contains duplicate or contradictory ranking evidence.',
          ),
          { code: 'STALE_INPUT' },
        );
      }
      const first = decision.ranking[0];
      if (
        measurements &&
        winner &&
        (!first ||
          typeof first !== 'object' ||
          !('id' in first) ||
          first.id !== winner.id)
      ) {
        throw Object.assign(
          new Error('Selected revision does not lead the verified ranking.'),
          { code: 'STALE_INPUT' },
        );
      }
      if (
        measurements &&
        Object.keys(measurements).some((id) => !submittedIds.has(id))
      ) {
        throw Object.assign(
          new Error(
            'Comparison contains measurements outside the submitted revisions.',
          ),
          { code: 'STALE_INPUT' },
        );
      }
      if (
        (initialMeasurementsRequired && !measurements) ||
        (measurements &&
          [original, ...submitted].some(
            (item) =>
              !Object.hasOwn(measurements, item.id) ||
              measurements[item.id] == null,
          ))
      ) {
        throw Object.assign(
          new Error(
            'Comparison omitted measurements for a submitted revision.',
          ),
          { code: 'STALE_INPUT' },
        );
      }
      if (
        !decision.comparisonId ||
        !decision.selectionId ||
        !['selected', 'baseline', 'abstain'].includes(decision.decision) ||
        (decision.decision === 'abstain'
          ? decision.selectedId !== null || decision.targetMet
          : !winner ||
            (decision.decision === 'baseline') !==
              (winner.id === original.id) ||
            decision.rejected.some((item) => item.id === winner.id))
      ) {
        active.evidence = { ...evidence, verified: false };
        throw new Error('Selection returned inconsistent evidence.');
      }
      if (decision.evaluationsById) {
        // Preserve the evidence used for each earlier decision. Later comparisons
        // may pair the baseline with a different challenger.
        if (!initialMeasurementsRequired && original.evaluation == null) {
          original.evaluation = structuredClone(
            decision.evaluationsById[original.id],
          );
        }
        // Once ranking uses measured evidence, later rounds must supply it too.
        initialMeasurementsRequired = true;
        evidence.evaluation = structuredClone(
          decision.evaluationsById[evidence.id],
        );
      }
      // Keep each measurement on its evidence record. Repeating all earlier
      // evaluations in every decision would consume quadratic history space.
      delete decision.evaluationsById;
      active.selection = decision;
      active.comparisonId = decision.comparisonId;
      active.rejectionReasons.push(
        ...(decision.rejected.find((item) => item.id === evidence.id)
          ?.reasons ?? []),
      );
      const improved = decision.selectedId === evidence.id;
      if (!improved && !active.rejectionReasons.length) {
        active.rejectionReasons.push(
          ...(decision.reasons.length
            ? decision.reasons
            : ['NO_MEANINGFUL_IMPROVEMENT']),
        );
      }
      selection = decision;
      best = decision.decision === 'abstain' ? null : (winner ?? null);
      finishAttempt();
      if (decision.targetMet) {
        stopReason = 'target';
        break;
      }
      if (!improved) {
        stopReason = 'diminishing-returns';
        break;
      }
      stopReason =
        attempts.length >= limits.maxCandidates ? 'candidates' : 'iterations';
    }
    await check();
  } catch (error) {
    // Synchronous measurement can cross the deadline before the timer runs.
    const cause = signal.aborted
      ? signal.reason
      : performance.now() >= deadline
        ? new EngineeringBudgetError('time')
        : error;
    const nativeCode =
      cause && typeof cause === 'object' && 'code' in cause
        ? String(cause.code)
        : '';
    const field =
      cause && typeof cause === 'object' && 'field' in cause
        ? String(cause.field)
        : '';
    stopReason = external?.aborted
      ? 'cancelled'
      : cause instanceof EngineeringBudgetError
        ? cause.reason
        : nativeCode === 'ENOSPC' || nativeCode === 'SCRATCH_BUDGET_EXCEEDED'
          ? 'storage'
          : nativeCode === 'ENOMEM'
            ? 'memory'
            : nativeCode === 'BUDGET' && field === 'limits.maxTimeMs'
              ? 'time'
              : nativeCode === 'BUDGET' && field === 'limits.maxTempBytes'
                ? 'storage'
                : nativeCode === 'BUDGET' && field === 'limits.maxMemoryBytes'
                  ? 'memory'
                  : 'failure';
    const code =
      stopReason === 'cancelled'
        ? 'CANCELLED'
        : cause && typeof cause === 'object' && 'code' in cause
          ? String(cause.code)
          : 'ENGINEERING_FAILED';
    diagnostic = {
      code,
      message: cause instanceof Error ? cause.message : String(cause),
    };
    if (active) {
      if (!active.rejectionReasons.includes(code))
        active.rejectionReasons.push(code);
      if (active.evidence && !active.selection) {
        active.evidence = {
          ...active.evidence,
          verified: false,
          rejectionReasons: [
            ...new Set([...active.evidence.rejectionReasons, code]),
          ],
        };
      }
    }
  } finally {
    clearTimeout(timer);
    finishAttempt();
  }
  const complete = [
    'target',
    'diminishing-returns',
    'iterations',
    'candidates',
  ].includes(stopReason);
  return {
    version: 1 as const,
    status: complete ? ('complete' as const) : ('incomplete' as const),
    baseline,
    attempts: attempts.map((attempt) => ({
      ...attempt,
      revisionId: attempt.evidence?.revisionId ?? null,
      sourceIds: attempt.evidence?.sourceIds ?? baseline?.sourceIds ?? [],
      backendIds: attempt.evidence?.backendIds ?? [],
      renderReport: attempt.evidence?.renderReport ?? null,
      evaluation: attempt.evidence?.evaluation ?? null,
    })),
    baselineSelection,
    selection,
    usage: {
      elapsedMs: Math.ceil(performance.now() - started),
      retainedBytes: retained,
      peakTempBytes: peakStorage,
      peakMemoryBytes: peakMemory,
      iterations: iteration,
      candidates: attempts.length,
    },
    stopReason,
    targetMet: complete && stopReason === 'target',
    diagnostic,
    bestValidId: best?.id ?? null,
    selectedRevision: best?.revision ?? null,
    decision: selection?.decision ?? (best ? 'baseline' : 'abstain'),
    releaseApproved: false as const,
  };
}
