import type { BrowserType } from 'playwright-core';
import { probeCapture } from './capture-probe.js';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cancelAtMarker, Changes, observeChild } from './lifecycle.js';

function fixture() {
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
  });
  const observer = observeChild(child as unknown as ChildProcess);
  const outcome = observer.interrupt('decoder started', 'SIGTERM');
  return { child, outcome };
}

afterEach(() => {
  vi.useRealTimers();
});

it('waits for delayed, split readiness and drains the child after signalling', async () => {
  const { child, outcome } = fixture();
  const done = vi.fn();
  void outcome.then(done);
  child.stderr.write('decoder ');
  await vi.advanceTimersByTimeAsync(9000);
  expect(child.kill).not.toHaveBeenCalled();
  child.stderr.write('started');
  await vi.advanceTimersByTimeAsync(0);
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  child.emit('exit', 143, null);
  await vi.advanceTimersByTimeAsync(5000);
  expect(done).not.toHaveBeenCalled();
  child.emit('close', 143, null);
  await expect(outcome).resolves.toEqual([143, null]);
  expect(child.kill).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['early exit', 'missing readiness'])(
  'cleans up after %s with diagnostics',
  async (mode) => {
    const { child, outcome } = fixture();
    child.stderr.write('probe failed');
    const failed = expect(outcome).rejects.toThrow(
      /decoder started: probe failed/,
    );
    if (mode === 'early exit') child.emit('close', 1, null);
    else {
      await vi.advanceTimersByTimeAsync(10000);
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      child.emit('close', null, 'SIGKILL');
    }
    await failed;
    expect(child.listenerCount('close')).toBe(0);
    expect(child.listenerCount('error')).toBe(0);
    expect(child.stderr.listenerCount('data')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('retains watch updates across waits but requires a new matching generation', async () => {
  vi.useFakeTimers();
  const changes = new Changes();
  let generation = 1;
  changes.notify();
  const after = (previous: number) =>
    changes.until(
      () => (generation > previous ? generation : undefined),
      () => `revision after ${previous}`,
    );
  expect(await after(0)).toBe(1);
  const next = after(1);
  changes.notify();
  generation++;
  changes.notify();
  expect(await next).toBe(2);
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels only inside authoring and waits for work to settle', async () => {
  vi.useFakeTimers();
  const directory = mkdtempSync(join(process.cwd(), '.authoring-'));
  try {
    const marker = join(directory, 'entered');
    let finish!: () => void;
    const work = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const cancel = vi.fn();
    const done = vi.fn();
    const release = vi.fn(async () => finish());
    const outcome = cancelAtMarker(marker, work, cancel, release).then(done);
    await vi.advanceTimersByTimeAsync(4000);
    expect(cancel).not.toHaveBeenCalled();
    writeFileSync(marker, '');
    await vi.advanceTimersByTimeAsync(100);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(done).not.toHaveBeenCalled();
    finish();
    await outcome;
    expect(done).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('bounds shutdown when a signalled child never closes', async () => {
  const { child, outcome } = fixture();
  const failed = expect(outcome).rejects.toThrow(
    /child close: decoder started/,
  );
  child.stderr.write('decoder started');
  await vi.advanceTimersByTimeAsync(13_000);
  await failed;
  expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
  expect(child.listenerCount('close')).toBe(0);
  expect(child.listenerCount('error')).toBe(0);
  expect(child.stderr.listenerCount('data')).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('releases stuck authoring on failure without treating release as cancellation', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const work = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const release = vi.fn(async () => finish());
  const cancel = vi.fn();
  const failed = expect(
    cancelAtMarker(process.cwd(), work, cancel, release),
  ).rejects.toThrow(/cancellation after/);
  await vi.advanceTimersByTimeAsync(10_000);
  await failed;
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('stops sampling a file marker when the probe exits before readiness', async () => {
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
  const observer = observeChild(child as unknown as ChildProcess);
  const directory = mkdtempSync(join(process.cwd(), '.probe-'));
  try {
    const failed = expect(
      observer.marker(join(directory, 'runtime.ready')),
    ).rejects.toThrow(/closed .*runtime.ready/);
    child.emit('close', 1, null);
    await failed;
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await observer.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each(['owner EOF', 'stuck codec', 'stuck pipe'])(
  'drains detached engine pipes after readiness failure: %s',
  async (mode) => {
    vi.useFakeTimers();
    const owner = { destroy: vi.fn() };
    const child = Object.assign(new EventEmitter(), {
      pid: 123,
      stdio: [null, null, null, owner],
    });
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    try {
      const observer = observeChild(child as unknown as ChildProcess);
      const original = new Error('missing codec marker');
      const failed = observer.withOwnerPipe(async () => {
        throw original;
      });
      const settled = vi.fn();
      const error = failed.catch((cause: unknown) => {
        settled();
        return cause;
      });
      await vi.advanceTimersByTimeAsync(1500);
      expect(owner.destroy).toHaveBeenCalledOnce();
      expect(kill).not.toHaveBeenCalled();
      child.emit('exit', 1, null);
      if (mode !== 'owner EOF') {
        await vi.advanceTimersByTimeAsync(500);
        expect(kill).toHaveBeenCalledWith(-123, 'SIGKILL');
      }
      expect(settled).not.toHaveBeenCalled();
      if (mode === 'stuck pipe') {
        await vi.advanceTimersByTimeAsync(3000);
        expect(await error).toMatchObject({
          errors: [original, expect.any(Error)],
        });
      } else {
        child.emit('close', 1, null);
        expect(await error).toBe(original);
      }
      expect(child.listenerCount('close')).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      kill.mockRestore();
    }
  },
);

it('distinguishes in-frame console readiness from setup and server shutdown', async () => {
  const server = new EventEmitter();
  const context = new EventEmitter();
  const connect = async () => ({ newContext: async () => context });
  const launchServer = async () => server;
  const type = { connect, launchServer } as unknown as BrowserType;
  const events: string[] = [];
  const restore = probeCapture(
    type,
    () => events.push('abort'),
    () => events.push('closed'),
  );
  await type.launchServer();
  const browser = await type.connect('fixture');
  await browser.newContext();
  context.emit('console', { text: () => 'browser-capture' });
  expect(events).toEqual([]);
  context.emit('console', { text: () => 'stall-entered' });
  expect(events).toEqual(['abort']);
  server.emit('close');
  expect(events).toEqual(['abort', 'closed']);
  restore();
  expect(type.connect).toBe(connect);
  expect(type.launchServer).toBe(launchServer);
});
