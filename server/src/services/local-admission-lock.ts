import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_LOCK_STALE_AFTER_MS,
  getCurrentProcessIdentity,
  inspectLockOwnerLiveness,
  type LockOwnerDescriptor
} from '../utils/process-identity.js';

export const LOCAL_ADMISSION_LOCK_KEY = 'local-folder-admission.execution-lock.v1';
const LOCK_HEARTBEAT_INTERVAL_MS = 30_000;

type Owner = {
  pid: number;
  token: string;
  kind: string;
  processStartTimeMs?: number | null;
  hostname?: string;
  acquiredAt?: string;
  heartbeatAt?: string;
};
const context = new AsyncLocalStorage<Owner>();

function readOwner(value: string): Owner {
  let owner: Owner;
  try { owner = JSON.parse(value) as Owner; } catch { throw new Error('Admission lock metadata is invalid; manual review required'); }
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !owner.token || typeof owner.kind !== 'string') {
    throw new Error('Admission lock owner cannot be verified');
  }
  return owner;
}

function ownerAlive(owner: LockOwnerDescriptor): boolean {
  const liveness = inspectLockOwnerLiveness(owner, { staleAfterMs: DEFAULT_LOCK_STALE_AFTER_MS });
  if (liveness.reason === 'unknown_permission') {
    throw new Error('Admission lock process liveness is unknown; do not take over');
  }
  return liveness.alive;
}

/** Atomic across SQLite connections/processes. Uses process start-time + heartbeat identity against PID reuse. */
async function runLocked<T>(database: DatabaseSync, kind: string, allowNested: boolean, action: () => Promise<T>): Promise<T> {
  const current = database.prepare('SELECT value FROM app_settings WHERE key=?').get(LOCAL_ADMISSION_LOCK_KEY) as { value: string } | undefined;
  const inherited = context.getStore();
  if (allowNested && current && inherited && readOwner(current.value).token === inherited.token && inherited.pid === process.pid) {
    return action();
  }
  const owner: Owner = { ...getCurrentProcessIdentity(), token: randomUUID(), kind };
  let storedValue = JSON.stringify(owner);
  database.exec('BEGIN IMMEDIATE');
  try {
    const row = database.prepare('SELECT value FROM app_settings WHERE key=?').get(LOCAL_ADMISSION_LOCK_KEY) as { value: string } | undefined;
    if (row && ownerAlive(readOwner(row.value))) {
      throw new Error('Local admission or indexing operation is active in another execution; retry after completion');
    }
    database.prepare('INSERT INTO app_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(LOCAL_ADMISSION_LOCK_KEY, storedValue);
    database.exec('COMMIT');
  } catch (error) { database.exec('ROLLBACK'); throw error; }

  const heartbeat = setInterval(() => {
    try {
      const nextOwner: Owner = { ...owner, heartbeatAt: new Date().toISOString() };
      const nextValue = JSON.stringify(nextOwner);
      const updated = database
        .prepare('UPDATE app_settings SET value=? WHERE key=? AND value=?')
        .run(nextValue, LOCAL_ADMISSION_LOCK_KEY, storedValue);
      if (updated.changes === 1) {
        storedValue = nextValue;
        owner.heartbeatAt = nextOwner.heartbeatAt;
      }
    } catch {
      // Best-effort heartbeat; lock release still compares exact storedValue.
    }
  }, LOCK_HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  try { return await context.run(owner, action); }
  finally {
    clearInterval(heartbeat);
    // Never clear ownership acquired by a different execution.
    database.prepare('DELETE FROM app_settings WHERE key=? AND value=?').run(LOCAL_ADMISSION_LOCK_KEY, storedValue);
  }
}

export function runAdmissionExclusive<T>(database: DatabaseSync, action: () => Promise<T>): Promise<T> {
  return runLocked(database, 'admission', context.getStore()?.kind === 'admission-collection', action);
}

/** One serial collection owns the same cross-process lock, including gaps between children. */
export function runAdmissionCollectionExclusive<T>(database: DatabaseSync, action: () => Promise<T>): Promise<T> {
  return runLocked(database, 'admission-collection', false, action);
}

/** Allows the admission's own scoped scanner, but excludes unrelated workers. */
export function runWithAdmissionBarrier<T>(database: DatabaseSync, action: () => Promise<T>): Promise<T> {
  return runLocked(database, 'index-or-ingest', true, action);
}
