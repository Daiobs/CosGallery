import type { DatabaseSync } from 'node:sqlite';

import { tableExists } from '../../db/schema-compat.js';
import { chunkArray, SQLITE_IN_CHUNK_SIZE } from '../../db/sql-chunk-utils.js';
import type { UpstreamStagingTaskStatus } from './upstream-staging-service.js';

/**
 * Unified staging task statuses that occupy an upstream catalog entry against
 * duplicate scheduling and count as scheduled in radar reconciliation, pending-feed,
 * pipeline unscheduled badge counts, and batch enqueue deduplication.
 *
 * Includes `failed` so a failed task in a non-cancelled batch blocks blind re-enqueue
 * until the user explicitly retries or cancels it in the Staging tab.
 */
export const OCCUPYING_STAGING_TASK_STATUSES = [
  'pending',
  'claimed',
  'staged',
  'downloaded',
  'unpacking',
  'unpacked',
  'failed'
] as const satisfies readonly UpstreamStagingTaskStatus[];

/**
 * Mirrors the SQLite partial unique index `idx_upstream_staging_active_entry`
 * (excludes `failed`, `ingested`, `cancelled`).
 */
export const ACTIVE_UNIQUE_STAGING_TASK_STATUSES = [
  'pending',
  'claimed',
  'staged',
  'downloaded',
  'unpacking',
  'unpacked'
] as const satisfies readonly UpstreamStagingTaskStatus[];

/**
 * Pipeline Tab 2 (Staging & Unpack) blue badge statuses.
 * Intentionally excludes `unpacked` (which moves to Tab 3 Local Admission green badge)
 * and `ingested` / `cancelled`, while keeping `failed` visible for user remediation.
 */
export const PIPELINE_IN_FLIGHT_STAGING_TASK_STATUSES = [
  'pending',
  'claimed',
  'staged',
  'downloaded',
  'unpacking',
  'failed'
] as const satisfies readonly UpstreamStagingTaskStatus[];

export const OCCUPYING_STAGING_TASK_STATUS_SQL = OCCUPYING_STAGING_TASK_STATUSES.map((s) => `'${s}'`).join(', ');

export const PIPELINE_IN_FLIGHT_STAGING_TASK_STATUS_SQL = PIPELINE_IN_FLIGHT_STAGING_TASK_STATUSES.map(
  (s) => `'${s}'`
).join(', ');

export interface OccupiedStagingTaskInfo {
  taskId: number;
  entryId: number;
  batchId: string;
  status: UpstreamStagingTaskStatus;
}

export interface LoadOccupiedStagingTasksOptions {
  subscriptionIds?: readonly number[];
  entryIds?: readonly number[];
}

/**
 * Single source of truth for loading occupying staging tasks keyed by `entry_id`.
 * Excludes tasks in `cancelled` batches and prioritizes non-`failed` active tasks
 * ahead of `failed` tasks (newest `id` wins ties).
 */
export function loadOccupiedStagingTasksByEntryId(
  db: DatabaseSync,
  options: LoadOccupiedStagingTasksOptions = {}
): Map<number, OccupiedStagingTaskInfo> {
  const map = new Map<number, OccupiedStagingTaskInfo>();
  if (!tableExists(db, 'upstream_staging_tasks') || !tableExists(db, 'upstream_staging_batches')) {
    return map;
  }

  const recordRows = (rows: Array<{ id: number; entry_id: number; batch_id: string; status: string }>) => {
    for (const row of rows) {
      const entryId = Number(row.entry_id);
      if (!map.has(entryId)) {
        map.set(entryId, {
          taskId: Number(row.id),
          entryId,
          batchId: row.batch_id,
          status: row.status as UpstreamStagingTaskStatus
        });
      }
    }
  };

  if (options.entryIds !== undefined) {
    if (options.entryIds.length === 0) return map;
    const uniqueEntryIds = [...new Set(options.entryIds)];
    for (const chunk of chunkArray(uniqueEntryIds, SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT t.id, t.entry_id, t.batch_id, t.status
           FROM upstream_staging_tasks t
           JOIN upstream_staging_batches b ON b.id = t.batch_id
           WHERE t.entry_id IN (${ph})
             AND b.status != 'cancelled'
             AND t.status IN (${OCCUPYING_STAGING_TASK_STATUS_SQL})
           ORDER BY CASE WHEN t.status = 'failed' THEN 1 ELSE 0 END ASC, t.id DESC`
        )
        .all(...chunk) as Array<{ id: number; entry_id: number; batch_id: string; status: string }>;
      recordRows(rows);
    }
    return map;
  }

  if (options.subscriptionIds !== undefined) {
    if (options.subscriptionIds.length === 0) return map;
    const uniqueSubIds = [...new Set(options.subscriptionIds)];
    for (const chunk of chunkArray(uniqueSubIds, SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT t.id, t.entry_id, t.batch_id, t.status
           FROM upstream_staging_tasks t
           JOIN upstream_staging_batches b ON b.id = t.batch_id
           WHERE t.subscription_id IN (${ph})
             AND b.status != 'cancelled'
             AND t.status IN (${OCCUPYING_STAGING_TASK_STATUS_SQL})
           ORDER BY CASE WHEN t.status = 'failed' THEN 1 ELSE 0 END ASC, t.id DESC`
        )
        .all(...chunk) as Array<{ id: number; entry_id: number; batch_id: string; status: string }>;
      recordRows(rows);
    }
    return map;
  }

  const rows = db
    .prepare(
      `SELECT t.id, t.entry_id, t.batch_id, t.status
       FROM upstream_staging_tasks t
       JOIN upstream_staging_batches b ON b.id = t.batch_id
       WHERE b.status != 'cancelled'
         AND t.status IN (${OCCUPYING_STAGING_TASK_STATUS_SQL})
       ORDER BY CASE WHEN t.status = 'failed' THEN 1 ELSE 0 END ASC, t.id DESC`
    )
    .all() as Array<{ id: number; entry_id: number; batch_id: string; status: string }>;
  recordRows(rows);
  return map;
}
