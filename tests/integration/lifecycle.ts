import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';

// Subscribe and inspect retained state in one turn, including events that arrived
// while the test was busy asserting the previous revision.
export class Changes {
  private events = new EventEmitter();
  notify = () => {
    this.events.emit('change');
  };

  async until<T>(
    read: () => T | undefined,
    describe: () => string,
    limit = 15_000,
  ): Promise<T> {
    let check!: () => void;
    let timer!: NodeJS.Timeout;
    try {
      return await new Promise<T>((resolve, reject) => {
        check = () => {
          try {
            const value = read();
            if (value !== undefined) resolve(value);
          } catch (error) {
            reject(error);
          }
        };
        timer = setTimeout(
          () => reject(new Error(`Timed out waiting for ${describe()}`)),
          limit,
        );
        this.events.on('change', check);
        check();
      });
    } finally {
      clearTimeout(timer);
      this.events.off('change', check);
    }
  }
}

// Completion is close (including drained pipes), not kill() or exit.
export function observeChild(child: ChildProcess) {
  const changes = new Changes();
  let stderr = '';
  let failure: Error | undefined;
  let result: [number | null, NodeJS.Signals | null] | undefined;
  function data(chunk: string) {
    stderr += chunk;
    changes.notify();
  }
  function failed(error: Error) {
    failure = error;
    changes.notify();
  }
  child.stderr?.setEncoding('utf8').on('data', data);
  child.on('error', failed);
  child.once('close', closed);
  function detach() {
    child.off('close', closed);
    child.stderr?.off('data', data);
    child.off('error', failed);
  }
  function closed(code: number | null, signal: NodeJS.Signals | null) {
    result = [code, signal];
    detach();
    changes.notify();
  }
  const close = (limit?: number) =>
    changes.until(
      () => result,
      () => `child close: ${failure?.message ?? stderr}`,
      limit,
    );
  function ready<T>(read: () => T | undefined, label: string, limit?: number) {
    return changes.until(
      () => {
        if (failure) throw failure;
        if (result)
          throw new Error(
            `Child closed (${result.join(',')}) before ${label}: ${stderr}`,
          );
        return read();
      },
      () => `${label}: ${stderr}`,
      limit,
    );
  }
  return {
    notify: changes.notify,
    ready,
    async marker(path: string, limit?: number) {
      const poll = setInterval(changes.notify, 20);
      try {
        await ready(() => existsSync(path) || undefined, path, limit);
      } finally {
        clearInterval(poll);
      }
    },
    get stderr() {
      return stderr;
    },
    async closed(limit?: number) {
      const outcome = await close(limit);
      if (failure) throw failure;
      return outcome;
    },
    // Only for detached engine fixtures with a private POSIX process group.
    async withOwnerPipe(run: () => Promise<void>) {
      let primary: { error: unknown } | undefined;
      try {
        await run();
      } catch (error) {
        primary = { error };
      }
      try {
        child.stdio[3]!.destroy();
        // Let the engine reap its codecs on EOF before forcing the group
        // down. Even after engine exit, a codec can still hold stderr open.
        if (!result) await close(2000).catch(() => undefined);
        if (!result && child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
          }
        }
        await close(3000);
      } catch (cleanup) {
        if (primary !== undefined)
          throw new AggregateError(
            [primary.error, cleanup],
            `Engine cleanup failed after ${String(primary.error)}`,
          );
        throw cleanup;
      } finally {
        detach();
      }
      if (primary) throw primary.error;
    },
    async dispose() {
      if (result) return;
      try {
        child.kill('SIGKILL');
        await close(3000);
      } finally {
        detach();
      }
    },
    async interrupt(marker: string, signal: NodeJS.Signals, limit = 10_000) {
      try {
        await ready(() => stderr.includes(marker) || undefined, marker, limit);
        if (!child.kill(signal))
          throw new Error(`Cannot send ${signal}: ${stderr}`);
        return await this.closed(limit);
      } finally {
        await this.dispose();
      }
    },
  };
}

// A worker's marker is persistent; checking it also covers a write before
// registration. The interval only samples state, never triggers cancellation.
export async function cancelAtMarker<T>(
  path: string,
  work: Promise<T>,
  cancel: () => void,
  release: () => Promise<void>,
) {
  const changes = new Changes();
  let finished = false;
  let cause: unknown;
  const done = () => {
    finished = true;
    changes.notify();
  };
  void work.then(done, (error: unknown) => {
    cause = error;
    done();
  });
  const poll = setInterval(changes.notify, 20);
  try {
    await changes.until(
      () => {
        if (finished) throw new Error(`Work ended before ${path}`, { cause });
        return existsSync(path) || undefined;
      },
      () => path,
      10_000,
    );
  } finally {
    clearInterval(poll);
    cancel();
    try {
      await changes.until(
        () => finished || undefined,
        () => `cancellation after ${path}`,
        10_000,
      );
    } finally {
      // A broken abort must fail, not be rescued by opening the fixture gate.
      if (!finished) {
        await release();
        await changes.until(
          () => finished || undefined,
          () => `worker shutdown after releasing ${path}`,
          3000,
        );
      }
    }
  }
  return work;
}

// Substitute for an encoder that cannot finish until interrupted. The owning
// test removes its unique marker directory in finally, including on failure.
export const holdEncoder = `exec node -e 'const fs = require("node:fs");
const held = setInterval(() => {
  if (!fs.existsSync(process.argv[1])) clearInterval(held);
}, 100)'`;
