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
  samplerFailure?: MediaError;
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
  const monitor = setInterval(() => {
    if (sampling || budget.samplerFailure || !children.size) return;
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
      const error = results.find(({ error }) => error)?.error;
      if (error) {
        budget.samplerFailure = error;
        for (const { stop } of children.values()) stop(error);
      } else if (
        results.reduce((total, { bytes }) => total + bytes, 0) >
        limits.maxNativeBytes
      ) {
        const failure = new MediaError(
          'Render exceeded its native memory budget.',
        );
        for (const [pid, child] of active)
          if (children.get(pid) === child) child.stop(failure);
      }
    });
  }, 50);
  try {
    return await storage.run(budget, render);
  } finally {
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
  const children = storage.getStore()?.children;
  if (pid === undefined || !children) return () => {};
  children.set(pid, { stop, group });
  return () => children.delete(pid);
}

export function renderAllocationLimit() {
  const budget = storage.getStore();
  if (budget?.samplerFailure) throw budget.samplerFailure;
  return budget && Math.min(budget.maxNativeBytes, 2_147_483_647);
}

export function nativeRenderBudgetBytes() {
  return (
    storage.getStore()?.maxNativeBytes ??
    hostRenderResources().nativeBudgetBytes
  );
}

export function renderFileLimit() {
  const budget = storage.getStore();
  if (budget?.diskFailure) throw budget.diskFailure;
  const limit = budget?.remainingBytes;
  if (limit !== undefined && limit < 1024)
    throw renderDiskBudgetError('starting a disk-writing process', 1024);
  return limit === undefined ? undefined : Math.floor(limit / 1024) * 1024;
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
