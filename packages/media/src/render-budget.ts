import { AsyncLocalStorage } from 'node:async_hooks';
import { stat } from 'node:fs/promises';
import { MediaError } from './process.js';
import { sampleProcessMemory } from './process-memory.js';
import { hostRenderResources, sampleMemoryPressure } from './host-resources.js';

interface RenderBudget {
  remainingBytes: number | undefined;
  writtenBytes: number;
  measureTemporaryBytes: boolean;
  configuredTemporaryBytes: number | undefined;
  diskFailure?: RenderDiskBudgetError;
  maxNativeBytes: number;
  children: Map<number, { stop(error: Error): void; group: boolean }>;
  nativeFailure?: MediaError;
}

const storage = new AsyncLocalStorage<RenderBudget>();

/** Each batch slot has its own share of the temporary disk and native budget. */
export async function withRenderBudget<T>(
  limits: {
    maxTemporaryBytes?: number;
    maxNativeBytes: number;
    measureTemporaryBytes?: boolean;
  },
  render: () => Promise<T>,
) {
  const children: RenderBudget['children'] = new Map();
  const budget: RenderBudget = {
    remainingBytes: limits.maxTemporaryBytes,
    writtenBytes: 0,
    measureTemporaryBytes: limits.measureTemporaryBytes ?? false,
    configuredTemporaryBytes: limits.maxTemporaryBytes,
    maxNativeBytes: limits.maxNativeBytes,
    children,
  };
  let sampling = false;
  let finished = false;
  const monitor = setInterval(() => {
    if (
      sampling ||
      budget.nativeFailure ||
      budget.diskFailure ||
      !children.size
    )
      return;
    sampling = true;
    const active = [...children];
    const pids = active.filter(([, child]) => !child.group).map(([pid]) => pid);
    const groups = active
      .filter(([, child]) => child.group)
      .map(([pid]) => pid);
    const selections =
      process.platform === 'linux'
        ? [{ pids, groups }]
        : [
            ...(pids.length ? [{ pids }] : []),
            ...groups.map((group) => ({ group })),
          ];
    void Promise.all(
      selections.map(
        (selection) =>
          new Promise<{ error: MediaError | null; bytes: number }>((resolve) =>
            sampleProcessMemory(selection, (error, bytes) =>
              resolve({ error, bytes }),
            ),
          ),
      ),
    ).then((results) => {
      sampling = false;
      if (
        finished ||
        budget.diskFailure ||
        !active.some(([pid, child]) => children.get(pid) === child)
      )
        return;
      const error = results.find(({ error }) => error)?.error;
      const measured = results.reduce((total, { bytes }) => total + bytes, 0);
      if (!error && measured <= limits.maxNativeBytes) return;
      budget.nativeFailure =
        error ?? new MediaError('Render exceeded its native memory budget.');
      // A sampling result applies to the render, including siblings admitted
      // while the sample was in progress.
      for (const { stop } of children.values()) stop(budget.nativeFailure);
    });
  }, 50);
  try {
    return await storage.run(budget, render);
  } finally {
    finished = true;
    clearInterval(monitor);
  }
}

export async function withDefaultRenderBudget<T>(
  signal: AbortSignal | undefined,
  render: () => Promise<T>,
  limits: { maxTemporaryBytes?: number; measureTemporaryBytes?: boolean } = {},
) {
  if (storage.getStore() || !['darwin', 'linux'].includes(process.platform))
    return render();
  const pressure = await sampleMemoryPressure(signal);
  if (pressure === 'critical')
    throw new MediaError(
      'System memory pressure is critical. Free memory and retry rendering.',
    );
  const { nativeBudgetBytes } = hostRenderResources();
  return withRenderBudget(
    {
      ...limits,
      maxNativeBytes:
        pressure === 'warning'
          ? Math.floor(nativeBudgetBytes / 2)
          : nativeBudgetBytes,
    },
    render,
  );
}

type RenderDiskBudgetError = MediaError & {
  code: 'SCRATCH_BUDGET_EXCEEDED';
  storage: {
    limitBytes: number;
    accountedBytes: number;
    remainingBytes: number;
    requestedBytes?: number;
    stage?: string;
  };
};

export function renderDiskBudgetError(stage?: string, requestedBytes?: number) {
  const budget = storage.getStore();
  if (budget?.remainingBytes === undefined)
    return new MediaError('Render exceeded its temporary disk budget.');
  if (budget.diskFailure) return budget.diskFailure;
  const error = Object.assign(
    new MediaError('Render exceeded its temporary disk budget.'),
    {
      code: 'SCRATCH_BUDGET_EXCEEDED' as const,
      storage: {
        limitBytes: budget.configuredTemporaryBytes!,
        accountedBytes: budget.writtenBytes,
        remainingBytes: budget.remainingBytes,
        ...(requestedBytes !== undefined && { requestedBytes }),
        ...(stage && { stage }),
      },
    },
  );
  budget.diskFailure = error;
  for (const { stop } of budget.children.values()) stop(error);
  return error;
}

export function findRenderDiskBudgetError(
  error: unknown,
): RenderDiskBudgetError | undefined {
  const visited = new Set<Error>();
  while (error instanceof Error && !visited.has(error)) {
    if ('code' in error && error.code === 'SCRATCH_BUDGET_EXCEEDED')
      return error as RenderDiskBudgetError;
    visited.add(error);
    error = error.cause;
  }
}

export function renderDiskUsage() {
  const budget = storage.getStore();
  if (!budget?.measureTemporaryBytes) return;
  if (budget.diskFailure) throw budget.diskFailure;
  return {
    accountedWriteBytes: budget.writtenBytes,
    ...(budget.configuredTemporaryBytes !== undefined && {
      scratchBudgetBytes: budget.configuredTemporaryBytes,
    }),
  };
}

export function accountRenderBytes(bytes: number) {
  const budget = storage.getStore();
  if (!budget) return;
  if (budget.diskFailure) throw budget.diskFailure;
  if (budget.remainingBytes !== undefined) {
    if (bytes > budget.remainingBytes)
      throw renderDiskBudgetError('accounting for a render write', bytes);
    budget.remainingBytes -= bytes;
  }
  budget.writtenBytes += bytes;
}

export async function accountRenderFile(file: string) {
  const budget = storage.getStore();
  if (budget?.measureTemporaryBytes || budget?.remainingBytes !== undefined)
    accountRenderBytes((await stat(file)).size);
}

export function trackRenderProcess(
  pid: number | undefined,
  stop: (error: Error) => void,
  group = false,
) {
  const budget = storage.getStore();
  if (pid === undefined || !budget) return () => {};
  const child = { stop, group };
  budget.children.set(pid, child);
  const failure = budget.diskFailure ?? budget.nativeFailure;
  if (failure) stop(failure);
  return () => {
    if (budget.children.get(pid) === child) budget.children.delete(pid);
  };
}

export function checkRenderBudget() {
  const budget = storage.getStore();
  const failure = budget?.diskFailure ?? budget?.nativeFailure;
  if (failure) throw failure;
}

export function renderAllocationLimit() {
  checkRenderBudget();
  const budget = storage.getStore();
  return budget && Math.min(budget.maxNativeBytes, 2_147_483_647);
}

export function renderNativeResources() {
  const { parallelism, nativeBudgetBytes } = hostRenderResources();
  return {
    parallelism,
    nativeBudgetBytes: storage.getStore()?.maxNativeBytes ?? nativeBudgetBytes,
  };
}

export function renderFileLimit() {
  checkRenderBudget();
  const budget = storage.getStore();
  const limit = budget?.remainingBytes;
  if (limit !== undefined && limit < 1024)
    throw renderDiskBudgetError('starting a disk-writing process', 1024);
  return limit === undefined ? undefined : Math.floor(limit / 1024) * 1024;
}

export function hasRenderWriteLimit() {
  return storage.getStore()?.configuredTemporaryBytes !== undefined;
}

/** Bound individual writes at the OS level before charging the finished file. */
export function renderToolCommand(
  tool: string,
  args: string[],
  writesFile = false,
) {
  const budget = storage.getStore();
  if (!budget) return { tool, args };
  const allocation = renderAllocationLimit();
  const bounded =
    (tool === 'ffmpeg' || tool === 'ffprobe') && allocation !== undefined
      ? ['-max_alloc', String(allocation), ...args]
      : args;
  const limit = writesFile ? renderFileLimit() : undefined;
  if (limit === undefined) return { tool, args: bounded };
  return {
    tool: '/bin/bash',
    args: [
      '-c',
      'ulimit -f "$1" || exit 125; shift; exec "$@"',
      'opencut-render',
      String(limit / 1024),
      tool,
      ...bounded,
    ],
  };
}
