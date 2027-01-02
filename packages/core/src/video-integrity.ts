import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { setTimeout as delay } from 'node:timers/promises';
import {
  fingerprintSourceFile as fingerprintFile,
  ifPresent,
  missing,
} from '@opencut/media';
export { fingerprintFile, ifPresent, missing };

export const hashJson = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export async function readOutputFingerprint(
  path: string,
  signal?: AbortSignal,
) {
  if ((await ifPresent(lstat(path)))?.isFile())
    return ifPresent(fingerprintFile(path, signal));
}

export function inspectOutputFingerprint(path: string, signal?: AbortSignal) {
  return readOutputFingerprint(path, signal).catch(() => {
    signal?.throwIfAborted();
    return undefined;
  });
}

export const fileFingerprintSchema = z.object({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.int().nonnegative(),
});
export type FileFingerprint = z.infer<typeof fileFingerprintSchema>;

export function matchesFingerprint(
  actual: FileFingerprint | undefined,
  expected: FileFingerprint,
) {
  return actual?.bytes === expected.bytes && actual.sha256 === expected.sha256;
}

export async function syncPath(path: string) {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function writeCheckpoint(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(value) + '\n');
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    await syncPath(dirname(path));
  } finally {
    await rm(temporary, { force: true });
  }
}

type LeaseMode = 'write' | 'read' | 'exclusive';
type LeaseDatabase = import('node:sqlite').DatabaseSync;

function beginLease(database: LeaseDatabase, mode: LeaseMode) {
  if (mode !== 'read') {
    database.exec(mode === 'exclusive' ? 'BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE');
    return;
  }
  database.exec('BEGIN');
  try {
    database.prepare('SELECT count(*) FROM sqlite_master').get();
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function isDatabaseBusy(error: unknown) {
  return (
    error instanceof Error &&
    'errcode' in error &&
    typeof error.errcode === 'number' &&
    (error.errcode & 0xff) === 5
  );
}

function loadSqlite() {
  const emitWarning = process.emitWarning;
  process.emitWarning = (warning: string | Error, ...args: unknown[]) => {
    if (
      args[0] === 'ExperimentalWarning' &&
      warning ===
        'SQLite is an experimental feature and might change at any time'
    )
      return;
    Reflect.apply(emitWarning, process, [warning, ...args]);
  };
  try {
    process.getBuiltinModule('node:sqlite');
  } finally {
    process.emitWarning = emitWarning;
  }
}

export async function fileLease(
  path: string,
  signal?: AbortSignal,
  wait = true,
  mode: LeaseMode = 'write',
) {
  loadSqlite();
  const { DatabaseSync } = await import('node:sqlite');
  const database = new DatabaseSync(path);
  try {
    for (;;) {
      signal?.throwIfAborted();
      try {
        beginLease(database, mode);
        return () => database.close();
      } catch (error) {
        if (!isDatabaseBusy(error)) throw error;
        if (!wait) {
          database.close();
          return null;
        }
        await delay(50, undefined, { signal });
      }
    }
  } catch (error) {
    database.close();
    throw error;
  }
}
