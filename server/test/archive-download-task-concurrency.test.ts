import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { schemaSql } from '../src/db/schema.js';
import { DOWNLOAD_STAGED_AT_PREFIX } from '../src/services/archive-download-activity.js';
import { ArchiveDownloadTaskService } from '../src/services/archive-download-task-service.js';

const signal = (state: Int32Array, slot: number) => {
  Atomics.store(state, slot, 1);
  Atomics.notify(state, slot);
};

function wait(state: Int32Array, slot: number) {
  const deadline = performance.now() + 10_000;
  while (!Atomics.load(state, slot)) {
    if (Atomics.load(state, 4)) throw new Error('Synthetic worker connection failed');
    if (performance.now() > deadline) throw new Error(`Synthetic worker barrier ${slot} timed out`);
    Atomics.wait(state, slot, 0, 50);
  }
}

// Separate real SQLite writer connection on a worker thread. Barriers only coordinate
// lock overlap; every SQL statement and SQLite lock transition is real.
const writerWorkerScript = String.raw`
const { DatabaseSync } = require('node:sqlite');
const { parentPort, workerData } = require('node:worker_threads');
const state = new Int32Array(workerData.shared);
const db = new DatabaseSync(workerData.file);
const signal = slot => { Atomics.store(state, slot, 1); Atomics.notify(state, slot); };
const wait = slot => {
  const end = Date.now() + 10000;
  while (!Atomics.load(state, slot)) {
    if (Date.now() > end) throw new Error('Synthetic writer barrier timed out');
    Atomics.wait(state, slot, 0, 50);
  }
};
try {
  db.exec('PRAGMA busy_timeout=5000');
  signal(0);
  wait(1);
  db.exec('BEGIN IMMEDIATE');
  for (const sql of workerData.statements) {
    db.exec(sql);
  }
  signal(2);
  wait(3);
  if (workerData.releaseDelayMs) {
    Atomics.wait(state, 5, 0, workerData.releaseDelayMs);
  }
  db.exec('COMMIT');
  parentPort.postMessage({ committed: true });
} catch (error) {
  try {
    if (db.isTransaction) db.exec('ROLLBACK');
  } catch {
    // Ignore secondary rollback failure
  }
  signal(4);
  parentPort.postMessage({ error: error.message });
} finally {
  db.close();
  parentPort.close();
}
`;

describe('archive download task concurrency and lease lifecycle', () => {
  let directory: string;
  let file: string;
  let db: DatabaseSync;
  const workers: Worker[] = [];

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'download-task-concurrency-'));
    file = path.join(directory, 'synthetic.sqlite');
    db = new DatabaseSync(file);
    db.exec(schemaSql);
    db.exec('PRAGMA busy_timeout=5000');

    const now = '2026-09-10T00:00:00.000Z';
    db.exec(`
      INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, preference, effective_rating, seed_source, seed_source_creator_id)
      VALUES (1, 'Synthetic Creator', 'syntheticcreator', 'liked', 'R15', 'fixture', 'creator-1');
      INSERT INTO archive_catalog_works(id, creator_id, display_title)
      VALUES (1, 1, 'Synthetic Work 1'), (2, 1, 'Synthetic Work 2');
      INSERT INTO archive_catalog_collections(id, creator_id, source, source_collection_id, title, observed_at)
      VALUES (1, 1, 'costuan', 'col-1', 'Synthetic Collection', '${now}');
      INSERT INTO archive_catalog_source_works(id, work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, first_seen_at, last_seen_at)
      VALUES
        (1, 1, 1, 'costuan', 'NO.001', 1, 'NO.001', 'Work 1', '${now}', '${now}'),
        (2, 2, 1, 'costuan', 'NO.002', 2, 'NO.002', 'Work 2', '${now}', '${now}');
      INSERT INTO archive_catalog_deliveries(collection_id, provider, delivery_key, delivery_type, status, source_folder_name, destination_path, first_seen_at, last_seen_at, metadata_json)
      VALUES (1, 'baidu', 'primary', 'share-folder', 'saved', '100', 'root/100', '${now}', '${now}',
        '{"verification":{"checkedAt":"${now}","method":"saved","sourceDirectory":"root/100"}}');
      INSERT INTO archive_catalog_download_tasks(id, source_work_id, provider, target_root, target_relative_directory, target_filename, status, created_at, updated_at)
      VALUES
        (1, 1, 'baidu', '/synthetic/inbox', 'Synthetic Creator', '001.7z', 'pending', '${now}', '${now}'),
        (2, 2, 'baidu', '/synthetic/inbox', 'Synthetic Creator', '002.7z', 'pending', '${now}', '${now}');
    `);
  });

  afterEach(async () => {
    await Promise.all(workers.splice(0).map((worker) => worker.terminate()));
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function spawnWriter(statements: string[], releaseDelayMs = 0) {
    const shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 6);
    const state = new Int32Array(shared);
    const worker = new Worker(writerWorkerScript, {
      eval: true,
      workerData: { file, shared, statements, releaseDelayMs }
    });
    workers.push(worker);
    const result = new Promise<{ committed?: boolean; error?: string }>((resolve) => {
      worker.once('message', resolve);
      worker.once('error', (error) => resolve({ error: error.message }));
    });
    return { state, result };
  }

  it('waits cleanly via BEGIN IMMEDIATE in update() when another writer holds a write lock', async () => {
    const service = new ArchiveDownloadTaskService(db);
    const [claimed] = service.claim({ workerId: 'worker-a', seedTaskId: 1, limit: 1 });
    expect(claimed).toMatchObject({ id: 1, status: 'claimed', claimedBy: 'worker-a' });

    const writer = spawnWriter(
      ["INSERT INTO app_settings(key, value) VALUES ('concurrent.writer', '1')"],
      150
    );
    wait(writer.state, 0);
    signal(writer.state, 1);
    wait(writer.state, 2);

    let reserved = false;
    const readsReserved: boolean[] = [];
    const trace: string[] = [];
    const scheduled = new Proxy(db, {
      get(target, key) {
        if (key === 'exec') {
          return (sql: string) => {
            trace.push(sql);
            if (sql === 'BEGIN IMMEDIATE') signal(writer.state, 3);
            const result = target.exec(sql);
            if (sql === 'BEGIN IMMEDIATE') reserved = true;
            return result;
          };
        }
        if (key === 'prepare') {
          return (sql: string) => {
            if (sql.trimStart().startsWith('SELECT')) readsReserved.push(reserved);
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });

    const started = performance.now();
    let updated: ReturnType<ArchiveDownloadTaskService['update']>;
    try {
      updated = new ArchiveDownloadTaskService(scheduled).update(1, {
        status: 'staged',
        workerId: 'worker-a'
      });
    } finally {
      signal(writer.state, 3);
    }

    expect(performance.now() - started).toBeGreaterThanOrEqual(80);
    expect(await writer.result).toEqual({ committed: true });
    expect(trace[0]).toBe('BEGIN IMMEDIATE');
    expect(trace.at(-1)).toBe('COMMIT');
    expect(readsReserved.length).toBeGreaterThan(0);
    expect(readsReserved.every(Boolean)).toBe(true);
    expect(db.isTransaction).toBe(false);
    expect(updated).toMatchObject({ id: 1, status: 'staged', claimedBy: 'worker-a' });
    expect(
      db.prepare('SELECT value FROM app_settings WHERE key = ?').get(`${DOWNLOAD_STAGED_AT_PREFIX}1`)
    ).toBeDefined();
  });

  it('rejects a stale concurrent transition atomically after waiting for the competing writer', async () => {
    const service = new ArchiveDownloadTaskService(db);
    service.claim({ workerId: 'worker-a', seedTaskId: 1, limit: 1 });

    // Competing writer cancels task 1 and releases its claim while holding the write lock.
    const writer = spawnWriter(
      [
        "UPDATE archive_catalog_download_tasks SET status = 'cancelled', claimed_by = NULL, claimed_at = NULL WHERE id = 1"
      ],
      150
    );
    wait(writer.state, 0);
    signal(writer.state, 1);
    wait(writer.state, 2);

    const scheduled = new Proxy(db, {
      get(target, key) {
        if (key === 'exec') {
          return (sql: string) => {
            if (sql === 'BEGIN IMMEDIATE') signal(writer.state, 3);
            return target.exec(sql);
          };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });

    let caught: unknown;
    try {
      new ArchiveDownloadTaskService(scheduled).update(1, {
        status: 'staged',
        workerId: 'worker-a'
      });
    } catch (error) {
      caught = error;
    } finally {
      signal(writer.state, 3);
    }

    expect(await writer.result).toEqual({ committed: true });
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('cancelled');
    expect(db.isTransaction).toBe(false);
    expect(service.get(1)).toMatchObject({
      status: 'cancelled',
      claimedBy: null,
      claimedAt: null
    });
    expect(
      db.prepare('SELECT value FROM app_settings WHERE key = ?').get(`${DOWNLOAD_STAGED_AT_PREFIX}1`)
    ).toBeUndefined();
  });

  it('waits cleanly in claim() (including seed validation and local reconciliation) and rejects stale concurrent claims', async () => {
    // Competing writer claims task 1 as worker-a while holding the write lock.
    const writer = spawnWriter(
      [
        "UPDATE archive_catalog_download_tasks SET status = 'claimed', claimed_by = 'worker-a', claimed_at = '2026-09-10T01:00:00.000Z', attempt_count = 1 WHERE id = 1"
      ],
      150
    );
    wait(writer.state, 0);
    signal(writer.state, 1);
    wait(writer.state, 2);

    let reserved = false;
    const readsReserved: boolean[] = [];
    const trace: string[] = [];
    const scheduled = new Proxy(db, {
      get(target, key) {
        if (key === 'exec') {
          return (sql: string) => {
            trace.push(sql);
            if (sql === 'BEGIN IMMEDIATE') signal(writer.state, 3);
            const result = target.exec(sql);
            if (sql === 'BEGIN IMMEDIATE') reserved = true;
            return result;
          };
        }
        if (key === 'prepare') {
          return (sql: string) => {
            if (sql.trimStart().startsWith('SELECT')) {
              if (!reserved) {
                // P1-1: Only read-only volume runtime pre-probe metadata may run outside
                // BEGIN IMMEDIATE so synchronous disk lstatSync never holds the SQLite write lock.
                expect(sql).not.toMatch(/archive_catalog_/i);
                expect(sql).toMatch(/\b(sqlite_master|storage_volumes|folders|removal_operations|app_settings)\b/i);
              } else {
                readsReserved.push(true);
              }
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });

    let caught: unknown;
    try {
      new ArchiveDownloadTaskService(scheduled).claim({
        workerId: 'worker-b',
        seedTaskId: 1,
        limit: 5
      });
    } catch (error) {
      caught = error;
    } finally {
      signal(writer.state, 3);
    }

    expect(await writer.result).toEqual({ committed: true });
    expect(trace[0]).toBe('BEGIN IMMEDIATE');
    expect(readsReserved.length).toBeGreaterThan(0);
    expect(readsReserved.every(Boolean)).toBe(true);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('其他工作端领取');
    expect(db.isTransaction).toBe(false);
    expect(new ArchiveDownloadTaskService(db).get(1)).toMatchObject({
      status: 'claimed',
      claimedBy: 'worker-a'
    });
  });

  it('propagates bounded SQLITE_BUSY timeout without a secondary ROLLBACK error', async () => {
    db.exec('PRAGMA busy_timeout=50');
    const writer = spawnWriter(
      ["INSERT INTO app_settings(key, value) VALUES ('busy.writer', '1')"]
    );
    wait(writer.state, 0);
    signal(writer.state, 1);
    wait(writer.state, 2);

    const service = new ArchiveDownloadTaskService(db);
    try {
      expect(() => service.update(1, { status: 'cancelled' })).toThrow('database is locked');
      expect(() => service.claim({ workerId: 'worker-a', limit: 1 })).toThrow('database is locked');
      expect(() => service.planMissing({ targetRoot: '/synthetic/inbox' })).toThrow('database is locked');
    } finally {
      signal(writer.state, 3);
    }

    expect(db.isTransaction).toBe(false);
    expect(await writer.result).toEqual({ committed: true });
    expect(service.get(1)?.status).toBe('pending');
  });

  it('clears claimed_by and claimed_at on pending, failed, cancelled, downloaded, and ingested while preserving staged history', () => {
    const service = new ArchiveDownloadTaskService(db);

    // 1. Claim -> release back to pending -> another worker can claim & update cleanly
    const [first] = service.claim({ workerId: 'worker-a', seedTaskId: 1, limit: 1 });
    expect(first.claimedBy).toBe('worker-a');
    expect(first.claimedAt).not.toBeNull();

    expect(() => service.update(1, { status: 'pending', workerId: 'worker-b' })).toThrow('其他工作端领取');

    const released = service.update(1, { status: 'pending', workerId: 'worker-a' });
    expect(released).toMatchObject({
      status: 'pending',
      claimedBy: null,
      claimedAt: null
    });

    // 2. Worker B claims via update(pending -> claimed) and transitions to failed -> lease cleared
    const reclaimed = service.update(1, { status: 'claimed', workerId: 'worker-b' });
    expect(reclaimed).toMatchObject({ status: 'claimed', claimedBy: 'worker-b' });
    expect(reclaimed?.claimedAt).not.toBeNull();

    const failed = service.update(1, { status: 'failed', workerId: 'worker-b', error: 'network reset' });
    expect(failed).toMatchObject({
      status: 'failed',
      claimedBy: null,
      claimedAt: null,
      lastError: 'network reset'
    });

    // 3. Worker C reclaims failed task, cancels -> lease cleared, reopens to pending
    const [retryClaim] = service.claim({ workerId: 'worker-c', seedTaskId: 1, limit: 1 });
    expect(retryClaim).toMatchObject({ status: 'claimed', claimedBy: 'worker-c', lastError: null });

    const cancelled = service.update(1, { status: 'cancelled', workerId: 'worker-c' });
    expect(cancelled).toMatchObject({
      status: 'cancelled',
      claimedBy: null,
      claimedAt: null
    });

    expect(service.update(1, { status: 'pending' })).toMatchObject({
      status: 'pending',
      claimedBy: null,
      claimedAt: null
    });

    // 4. Staged preserves worker history & records staged-at; downloaded/ingested clear lease
    const [finalClaim] = service.claim({ workerId: 'worker-d', seedTaskId: 1, limit: 1 });
    const staged = service.update(1, { status: 'staged', workerId: 'worker-d' });
    expect(staged).toMatchObject({
      status: 'staged',
      claimedBy: 'worker-d',
      claimedAt: finalClaim.claimedAt
    });
    // Same-status late receipt still respects staged owner and succeeds for owner
    expect(() => service.update(1, { status: 'staged', workerId: 'worker-other' })).toThrow('其他工作端领取');
    expect(service.update(1, { status: 'staged', workerId: 'worker-d' })?.status).toBe('staged');

    const downloaded = service.update(1, { status: 'downloaded', workerId: 'worker-d' });
    expect(downloaded).toMatchObject({
      status: 'downloaded',
      claimedBy: null,
      claimedAt: null
    });
    expect(downloaded?.completedAt).not.toBeNull();

    const ingested = service.update(1, { status: 'ingested' });
    expect(ingested).toMatchObject({
      status: 'ingested',
      claimedBy: null,
      claimedAt: null
    });
    expect(
      db.prepare('SELECT value FROM app_settings WHERE key = ?').get(`${DOWNLOAD_STAGED_AT_PREFIX}1`)
    ).toBeDefined();
  });

  it('respects outer caller transactions via nested SAVEPOINT without leaking partial state', () => {
    const service = new ArchiveDownloadTaskService(db);

    db.exec('BEGIN IMMEDIATE');
    db.prepare("INSERT INTO app_settings(key, value) VALUES ('caller.tx', 'keep')").run();
    const claimed = service.claim({ workerId: 'worker-nested', seedTaskId: 1, limit: 1 });
    expect(claimed).toHaveLength(1);
    expect(db.isTransaction).toBe(true);
    // Invalid transition inside outer tx rolls back only its own savepoint
    expect(() => service.update(1, { status: 'ingested', workerId: 'worker-nested' })).toThrow('不能从 claimed 变更为 ingested');
    expect(db.isTransaction).toBe(true);
    expect(db.prepare("SELECT value FROM app_settings WHERE key = 'caller.tx'").get()).toEqual({ value: 'keep' });
    // Rollback outer transaction undoes the nested claim as well
    db.exec('ROLLBACK');
    expect(db.isTransaction).toBe(false);
    expect(service.get(1)).toMatchObject({ status: 'pending', claimedBy: null, claimedAt: null });
    expect(db.prepare("SELECT value FROM app_settings WHERE key = 'caller.tx'").get()).toBeUndefined();
  });
});
