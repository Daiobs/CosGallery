import type { DatabaseSync } from 'node:sqlite';

import { tableExists } from '../../db/schema-compat.js';
import { chunkArray, SQLITE_IN_CHUNK_SIZE } from '../../db/sql-chunk-utils.js';
import type { UpstreamBatchStatus, UpstreamStagingTaskStatus } from './upstream-staging-service.js';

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

export interface ManualUnpackBlockingStagingTask {
  taskId: number;
  entryId: number;
  batchId: string;
  status: UpstreamStagingTaskStatus;
  reason: 'active' | 'unresolved_save_intent' | 'already_staged';
}

/**
 * Checks whether binding a manual local unpack (`mode: 'manual'`) to `entryId` must be blocked
 * by an existing staging task:
 * 1. Any non-cancelled batch task in an active status (`pending`/`claimed`/`staged`/`downloaded`/`unpacking`/`unpacked`), OR
 * 2. Any `failed` task (in ANY batch, including closed batches) still holding unresolved external save intent
 *    (`hasUnresolvedSaveIntent`) or already-staged cloud evidence (`staged_at IS NOT NULL`).
 *
 * Ordinary clean converged `failed` tasks (no unresolved save intent and no `staged_at`) and `cancelled` tasks
 * are explicitly ALLOWED so users can recover cloud transfer failures via manual download & unpack.
 */
export function findManualUnpackBlockingStagingTask(
  db: DatabaseSync,
  entryId: number
): ManualUnpackBlockingStagingTask | null {
  if (!tableExists(db, 'upstream_staging_tasks') || !tableExists(db, 'upstream_staging_batches')) {
    return null;
  }
  const activeStatusSql = ACTIVE_UNIQUE_STAGING_TASK_STATUSES.map((s) => `'${s}'`).join(', ');
  const activeRow = db
    .prepare(
      `SELECT t.id, t.entry_id, t.batch_id, t.status
       FROM upstream_staging_tasks t
       JOIN upstream_staging_batches b ON b.id = t.batch_id
       WHERE t.entry_id = ?
         AND b.status != 'cancelled'
         AND t.status IN (${activeStatusSql})
       ORDER BY t.id DESC
       LIMIT 1`
    )
    .get(entryId) as { id: number; entry_id: number; batch_id: string; status: UpstreamStagingTaskStatus } | undefined;
  if (activeRow) {
    return {
      taskId: Number(activeRow.id),
      entryId: Number(activeRow.entry_id),
      batchId: activeRow.batch_id,
      status: activeRow.status,
      reason: 'active'
    };
  }

  const failedRows = db
    .prepare(
      `SELECT id, entry_id, batch_id, status, intent_token, intent_at, staged_at
       FROM upstream_staging_tasks
       WHERE entry_id = ?
         AND status = 'failed'
       ORDER BY id DESC`
    )
    .all(entryId) as Array<{
    id: number;
    entry_id: number;
    batch_id: string;
    status: UpstreamStagingTaskStatus;
    intent_token: string | null;
    intent_at: string | null;
    staged_at: string | null;
  }>;

  for (const row of failedRows) {
    if (hasUnresolvedSaveIntent(row)) {
      return {
        taskId: Number(row.id),
        entryId: Number(row.entry_id),
        batchId: row.batch_id,
        status: row.status,
        reason: 'unresolved_save_intent'
      };
    }
    if (typeof row.staged_at === 'string' && row.staged_at.trim().length > 0) {
      return {
        taskId: Number(row.id),
        entryId: Number(row.entry_id),
        batchId: row.batch_id,
        status: row.status,
        reason: 'already_staged'
      };
    }
  }

  return null;
}

export function hasSaveIntentMetadata(row: { intent_token: string | null; intent_at: string | null }): boolean {
  return Boolean(
    (typeof row.intent_token === 'string' && row.intent_token.trim().length > 0) ||
      (typeof row.intent_at === 'string' && row.intent_at.trim().length > 0)
  );
}

export function hasUnresolvedSaveIntent(row: {
  status: UpstreamStagingTaskStatus;
  intent_token: string | null;
  intent_at: string | null;
  staged_at?: string | null;
}): boolean {
  if (row.status !== 'claimed' && row.status !== 'failed') {
    return false;
  }
  if (typeof row.staged_at === 'string' && row.staged_at.trim().length > 0) {
    return false;
  }
  return hasSaveIntentMetadata(row);
}

export const UPSTREAM_UNPACK_RUNTIME_PROOF_SETTING_PREFIX = 'upstream_unpack.runtime_proof.v1:';

export function hasLiveUnpackPublishIntent(db: DatabaseSync, jobId: number): boolean {
  if (!tableExists(db, 'app_settings')) return false;
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(`${UPSTREAM_UNPACK_RUNTIME_PROOF_SETTING_PREFIX}${jobId}`) as { value?: string } | undefined;
  if (!row?.value) return false;
  try {
    const parsed = JSON.parse(row.value) as { publishIntent?: unknown };
    return Boolean(parsed && typeof parsed === 'object' && parsed.publishIntent);
  } catch {
    return false;
  }
}

/**
 * Checks whether a staging task has an unresolved `UNPACK_PUBLISH_NEEDS_REVIEW` unpack job:
 * either its latest unpack job failed with `UNPACK_PUBLISH_NEEDS_REVIEW`, or any historical
 * `UNPACK_PUBLISH_NEEDS_REVIEW` unpack job for this task still holds a live `publishIntent`.
 */
export function hasUnresolvedPublishNeedsReviewForStagingTask(db: DatabaseSync, stagingTaskId: number): boolean {
  if (!tableExists(db, 'upstream_unpack_jobs')) return false;
  const rows = db
    .prepare(
      `SELECT id, status, error_code
       FROM upstream_unpack_jobs
       WHERE staging_task_id = ?
       ORDER BY id DESC`
    )
    .all(stagingTaskId) as Array<{ id: number; status: string; error_code: string | null }>;
  return rows.some(
    (row, idx) =>
      row.status === 'failed' &&
      row.error_code === 'UNPACK_PUBLISH_NEEDS_REVIEW' &&
      (idx === 0 || hasLiveUnpackPublishIntent(db, Number(row.id)))
  );
}

export type OccupiedUnpackJobStatus = 'queued' | 'unpacking' | 'unpacked' | 'publish_needs_review';

export interface OccupiedUnpackJobInfo {
  jobId: number;
  entryId: number;
  subscriptionId: number | null;
  stagingTaskId: number | null;
  status: OccupiedUnpackJobStatus;
  rawStatus: string;
  errorCode: string | null;
}

/**
 * Single source of truth for loading occupying local unpack jobs keyed by `entry_id`.
 * An entry is occupied by local unpack when an unpack job has:
 * - `status IN ('queued', 'unpacking', 'unpacked')`, OR
 * - unresolved `status = 'failed' AND error_code = 'UNPACK_PUBLISH_NEEDS_REVIEW'`
 *   (either the latest job for its `entry_id` / `staging_task_id`, OR still holding a live `publishIntent`).
 * Ordinary failures (e.g. wrong password, interrupted), `ingested`, and `cancelled` NEVER occupy.
 */
export function loadOccupiedUnpackJobsByEntryId(
  db: DatabaseSync,
  options: LoadOccupiedStagingTasksOptions = {}
): Map<number, OccupiedUnpackJobInfo> {
  const map = new Map<number, OccupiedUnpackJobInfo>();
  if (!tableExists(db, 'upstream_unpack_jobs')) {
    return map;
  }

  type RawUnpackRow = {
    id: number;
    entry_id: number;
    subscription_id: number | null;
    staging_task_id: number | null;
    status: string;
    error_code: string | null;
  };

  const allRows: RawUnpackRow[] = [];

  if (options.entryIds !== undefined) {
    if (options.entryIds.length === 0) return map;
    const uniqueEntryIds = [...new Set(options.entryIds)];
    for (const chunk of chunkArray(uniqueEntryIds, SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT id, entry_id, subscription_id, staging_task_id, status, error_code
           FROM upstream_unpack_jobs
           WHERE entry_id IN (${ph})
           ORDER BY id DESC`
        )
        .all(...chunk) as RawUnpackRow[];
      allRows.push(...rows);
    }
    allRows.sort((a, b) => Number(b.id) - Number(a.id));
  } else if (options.subscriptionIds !== undefined) {
    if (options.subscriptionIds.length === 0) return map;
    const uniqueSubIds = [...new Set(options.subscriptionIds)];
    const hasEntriesTable = tableExists(db, 'upstream_catalog_entries');
    // Halve chunk size when binding two `IN (...)` clauses so total SQLite bind params stay <= SQLITE_IN_CHUNK_SIZE.
    const chunkSize = hasEntriesTable ? Math.max(1, Math.floor(SQLITE_IN_CHUNK_SIZE / 2)) : SQLITE_IN_CHUNK_SIZE;
    for (const chunk of chunkArray(uniqueSubIds, chunkSize)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = hasEntriesTable
        ? (db
            .prepare(
              `SELECT id, entry_id, subscription_id, staging_task_id, status, error_code
               FROM upstream_unpack_jobs
               WHERE entry_id IS NOT NULL
                 AND (
                   subscription_id IN (${ph})
                   OR entry_id IN (SELECT id FROM upstream_catalog_entries WHERE subscription_id IN (${ph}))
                 )
               ORDER BY id DESC`
            )
            .all(...chunk, ...chunk) as RawUnpackRow[])
        : (db
            .prepare(
              `SELECT id, entry_id, subscription_id, staging_task_id, status, error_code
               FROM upstream_unpack_jobs
               WHERE entry_id IS NOT NULL
                 AND subscription_id IN (${ph})
               ORDER BY id DESC`
            )
            .all(...chunk) as RawUnpackRow[]);
      allRows.push(...rows);
    }
    allRows.sort((a, b) => Number(b.id) - Number(a.id));
  } else {
    const rows = db
      .prepare(
        `SELECT id, entry_id, subscription_id, staging_task_id, status, error_code
         FROM upstream_unpack_jobs
         WHERE entry_id IS NOT NULL
         ORDER BY id DESC`
      )
      .all() as RawUnpackRow[];
    allRows.push(...rows);
  }

  const seenLatestByEntryId = new Set<number>();
  const seenLatestByStagingTaskId = new Set<number>();
  const seenRowIds = new Set<number>();

  for (const row of allRows) {
    const jobId = Number(row.id);
    if (seenRowIds.has(jobId)) continue;
    seenRowIds.add(jobId);

    const entryId = Number(row.entry_id);
    const stagingTaskId = row.staging_task_id == null ? null : Number(row.staging_task_id);
    const isLatestForEntry = !seenLatestByEntryId.has(entryId);
    seenLatestByEntryId.add(entryId);
    const isLatestForTask = stagingTaskId !== null && !seenLatestByStagingTaskId.has(stagingTaskId);
    if (stagingTaskId !== null) {
      seenLatestByStagingTaskId.add(stagingTaskId);
    }

    let occupiedStatus: OccupiedUnpackJobStatus | null = null;
    if (row.status === 'queued' || row.status === 'unpacking' || row.status === 'unpacked') {
      occupiedStatus = row.status;
    } else if (
      row.status === 'failed' &&
      row.error_code === 'UNPACK_PUBLISH_NEEDS_REVIEW' &&
      (isLatestForEntry || isLatestForTask || hasLiveUnpackPublishIntent(db, jobId))
    ) {
      occupiedStatus = 'publish_needs_review';
    }

    if (!occupiedStatus) continue;

    const existing = map.get(entryId);
    if (!existing) {
      map.set(entryId, {
        jobId,
        entryId,
        subscriptionId: row.subscription_id == null ? null : Number(row.subscription_id),
        stagingTaskId,
        status: occupiedStatus,
        rawStatus: row.status,
        errorCode: row.error_code ?? null
      });
    } else if (existing.status === 'publish_needs_review' && occupiedStatus !== 'publish_needs_review') {
      // Active queued/unpacking/unpacked takes display precedence over historical needs-review.
      map.set(entryId, {
        jobId,
        entryId,
        subscriptionId: row.subscription_id == null ? null : Number(row.subscription_id),
        stagingTaskId,
        status: occupiedStatus,
        rawStatus: row.status,
        errorCode: row.error_code ?? null
      });
    }
  }

  return map;
}

/**
 * Counts standalone manual unpack jobs (`staging_task_id IS NULL`) that are in-flight (`queued`/`unpacking`)
 * or require manual review (unresolved `failed + UNPACK_PUBLISH_NEEDS_REVIEW`) for Tab 2 pipeline badges
 * without double-counting staging-linked jobs.
 */
export function countStandaloneManualUnpackPipeline(db: DatabaseSync): {
  inFlightCount: number;
  failedReviewCount: number;
} {
  if (!tableExists(db, 'upstream_unpack_jobs')) {
    return { inFlightCount: 0, failedReviewCount: 0 };
  }
  // Scan ALL unpack jobs in descending ID order BEFORE filtering `staging_task_id IS NULL` so that
  // a newer staging-linked unpack job properly supersedes an older manual UNPACK_PUBLISH_NEEDS_REVIEW
  // on the same entry_id / path instead of leaving Tab 2 inflated forever.
  const rows = db
    .prepare(
      `SELECT id, staging_task_id, entry_id, source_archive_path, status, error_code
       FROM upstream_unpack_jobs
       ORDER BY id DESC`
    )
    .all() as Array<{
    id: number;
    staging_task_id: number | null;
    entry_id: number | null;
    source_archive_path: string;
    status: string;
    error_code: string | null;
  }>;

  const seenEntry = new Set<number>();
  const seenPath = new Set<string>();
  let inFlightCount = 0;
  let failedReviewCount = 0;

  for (const row of rows) {
    const jobId = Number(row.id);
    const entryId = row.entry_id == null ? null : Number(row.entry_id);
    const foldedPath = process.platform === 'win32'
      ? row.source_archive_path.toLowerCase()
      : row.source_archive_path;

    const isLatestForEntry = entryId !== null && !seenEntry.has(entryId);
    if (entryId !== null) seenEntry.add(entryId);
    const isLatestForPath = !seenPath.has(foldedPath);
    seenPath.add(foldedPath);

    if (row.staging_task_id != null) {
      continue;
    }

    if (row.status === 'queued' || row.status === 'unpacking') {
      inFlightCount += 1;
    } else if (
      row.status === 'failed' &&
      row.error_code === 'UNPACK_PUBLISH_NEEDS_REVIEW' &&
      (isLatestForEntry || (entryId === null && isLatestForPath) || hasLiveUnpackPublishIntent(db, jobId))
    ) {
      inFlightCount += 1;
      failedReviewCount += 1;
    }
  }

  return { inFlightCount, failedReviewCount };
}

/**
 * Checks whether deleting a subscription would disrupt any active (`queued`/`unpacking`/`unpacked`)
 * or unresolved `UNPACK_PUBLISH_NEEDS_REVIEW` unpack job across all three FK linkage paths
 * (`subscription_id`, `entry_id`, `staging_task_id` — covering both staging and manual unpack jobs).
 */
export function findBlockingUnpackJobForSubscription(
  db: DatabaseSync,
  subscriptionId: number
): { kind: 'active' | 'publish_needs_review'; jobId: number } | null {
  if (!tableExists(db, 'upstream_unpack_jobs')) {
    return null;
  }

  const hasEntriesTable = tableExists(db, 'upstream_catalog_entries');
  const hasTasksTable = tableExists(db, 'upstream_staging_tasks');

  const conditions: string[] = ['j.subscription_id = ?'];
  const params: number[] = [subscriptionId];
  if (hasEntriesTable) {
    conditions.push('j.entry_id IN (SELECT e.id FROM upstream_catalog_entries e WHERE e.subscription_id = ?)');
    params.push(subscriptionId);
  }
  if (hasTasksTable) {
    if (hasEntriesTable) {
      conditions.push(
        `j.staging_task_id IN (
           SELECT t.id FROM upstream_staging_tasks t
           WHERE t.subscription_id = ?
              OR t.entry_id IN (SELECT e.id FROM upstream_catalog_entries e WHERE e.subscription_id = ?)
         )`
      );
      params.push(subscriptionId, subscriptionId);
    } else {
      conditions.push('j.staging_task_id IN (SELECT t.id FROM upstream_staging_tasks t WHERE t.subscription_id = ?)');
      params.push(subscriptionId);
    }
  }

  const rows = db
    .prepare(
      `SELECT j.id, j.staging_task_id, j.entry_id, j.source_archive_path, j.status, j.error_code
       FROM upstream_unpack_jobs j
       WHERE (${conditions.join(' OR ')})
         AND (
           j.status IN ('queued', 'unpacking', 'unpacked')
           OR (j.status = 'failed' AND j.error_code = 'UNPACK_PUBLISH_NEEDS_REVIEW')
         )
       ORDER BY j.id DESC`
    )
    .all(...params) as Array<{
    id: number;
    staging_task_id: number | null;
    entry_id: number | null;
    source_archive_path: string;
    status: string;
    error_code: string | null;
  }>;

  if (rows.length === 0) return null;

  for (const row of rows) {
    if (row.status === 'queued' || row.status === 'unpacking' || row.status === 'unpacked') {
      return { kind: 'active', jobId: Number(row.id) };
    }
  }

  const hasNewerForTaskStmt = db.prepare('SELECT 1 FROM upstream_unpack_jobs WHERE staging_task_id = ? AND id > ? LIMIT 1');
  const hasNewerForEntryStmt = db.prepare('SELECT 1 FROM upstream_unpack_jobs WHERE entry_id = ? AND id > ? LIMIT 1');
  const newerPathStmt = db.prepare('SELECT source_archive_path FROM upstream_unpack_jobs WHERE id > ?');

  for (const row of rows) {
    const jobId = Number(row.id);
    if (hasLiveUnpackPublishIntent(db, jobId)) {
      return { kind: 'publish_needs_review', jobId };
    }
    const taskId = row.staging_task_id == null ? null : Number(row.staging_task_id);
    if (taskId !== null) {
      if (!hasNewerForTaskStmt.get(taskId, jobId)) {
        return { kind: 'publish_needs_review', jobId };
      }
      continue;
    }
    const entryId = row.entry_id == null ? null : Number(row.entry_id);
    if (entryId !== null) {
      if (!hasNewerForEntryStmt.get(entryId, jobId)) {
        return { kind: 'publish_needs_review', jobId };
      }
      continue;
    }
    const targetFolded = process.platform === 'win32'
      ? row.source_archive_path.toLowerCase()
      : row.source_archive_path;
    const newerPaths = newerPathStmt.all(jobId) as Array<{ source_archive_path: string }>;
    const supersededByPath = newerPaths.some((p) => {
      const folded = process.platform === 'win32'
        ? p.source_archive_path.toLowerCase()
        : p.source_archive_path;
      return folded === targetFolded;
    });
    if (!supersededByPath) {
      return { kind: 'publish_needs_review', jobId };
    }
  }

  return null;
}

export function refreshUpstreamStagingBatchStatusInTx(db: DatabaseSync, batchId: string, now: string): void {
  if (!tableExists(db, 'upstream_staging_batches') || !tableExists(db, 'upstream_staging_tasks')) return;
  const batch = db
    .prepare('SELECT status FROM upstream_staging_batches WHERE id=?')
    .get(batchId) as { status: UpstreamBatchStatus } | undefined;
  if (!batch || batch.status === 'cancelled' || batch.status === 'completed') return;

  const counts = db
    .prepare(
      `SELECT
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
         SUM(CASE WHEN status = 'claimed' THEN 1 ELSE 0 END) AS claimed_count,
         SUM(CASE WHEN status = 'staged' THEN 1 ELSE 0 END) AS staged_count,
         SUM(CASE WHEN status IN ('downloaded','unpacking','unpacked') THEN 1 ELSE 0 END) AS local_progress_count,
         SUM(CASE WHEN status = 'ingested' THEN 1 ELSE 0 END) AS ingested_count,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_count,
         SUM(CASE WHEN status <> 'cancelled' THEN 1 ELSE 0 END) AS non_cancelled_count
       FROM upstream_staging_tasks
       WHERE batch_id=?`
    )
    .get(batchId) as {
    pending_count: number | null;
    claimed_count: number | null;
    staged_count: number | null;
    local_progress_count: number | null;
    ingested_count: number | null;
    failed_count: number | null;
    non_cancelled_count: number | null;
  };

  const pending = Number(counts.pending_count ?? 0);
  const claimed = Number(counts.claimed_count ?? 0);
  const staged = Number(counts.staged_count ?? 0);
  const localProgress = Number(counts.local_progress_count ?? 0);
  const ingested = Number(counts.ingested_count ?? 0);
  const failed = Number(counts.failed_count ?? 0);
  const nonCancelled = Number(counts.non_cancelled_count ?? 0);

  let nextStatus: UpstreamBatchStatus = batch.status;
  if (nonCancelled === 0) {
    nextStatus = 'cancelled';
  } else if (ingested === nonCancelled) {
    nextStatus = 'completed';
  } else if (pending === 0 && claimed === 0 && failed === 0 && staged === 0 && localProgress > 0) {
    nextStatus = 'downloaded';
  } else if (pending === 0 && claimed === 0 && failed === 0 && staged + localProgress + ingested === nonCancelled) {
    nextStatus = 'staged';
  } else if (claimed > 0 || staged > 0 || localProgress > 0 || ingested > 0) {
    nextStatus = 'staging';
  } else {
    nextStatus = 'open';
  }

  if (nextStatus !== batch.status) {
    db.prepare('UPDATE upstream_staging_batches SET status=?, updated_at=? WHERE id=?').run(nextStatus, now, batchId);
  }
}

/**
 * Cancels strictly pre-staging tasks (`pending` or clean pre-staging `failed` without save intent,
 * without `staged_at`, and without unresolved `UNPACK_PUBLISH_NEEDS_REVIEW`) for entries that just became
 * ignored or authoritatively fulfilled, then refreshes all affected batch statuses inside the caller's tx.
 */
export function cancelObsoletePreStagingTasksForEntriesInTx(
  db: DatabaseSync,
  entryIds: readonly number[],
  reason: string,
  now: string,
  options: { excludeTaskId?: number | null } = {}
): { cancelledCount: number; batchIds: string[] } {
  if (
    entryIds.length === 0 ||
    !tableExists(db, 'upstream_staging_tasks') ||
    !tableExists(db, 'upstream_staging_batches')
  ) {
    return { cancelledCount: 0, batchIds: [] };
  }

  const uniqueIds = [...new Set(entryIds)];
  const cancelStmt = db.prepare(
    `UPDATE upstream_staging_tasks
     SET status = 'cancelled',
         claimed_by = NULL,
         claimed_at = NULL,
         intent_token = NULL,
         intent_at = NULL,
         last_error = ?,
         completed_at = ?,
         updated_at = ?
     WHERE id = ?`
  );

  let cancelledCount = 0;
  const touchedBatchIds = new Set<string>();

  for (const chunk of chunkArray(uniqueIds, SQLITE_IN_CHUNK_SIZE)) {
    const ph = chunk.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT id, batch_id, status, intent_token, intent_at, staged_at
         FROM upstream_staging_tasks
         WHERE entry_id IN (${ph})
           AND status IN ('pending', 'failed')`
      )
      .all(...chunk) as Array<{
      id: number;
      batch_id: string;
      status: UpstreamStagingTaskStatus;
      intent_token: string | null;
      intent_at: string | null;
      staged_at: string | null;
    }>;

    for (const row of rows) {
      const taskId = Number(row.id);
      if (options.excludeTaskId != null && taskId === options.excludeTaskId) continue;
      if (hasUnresolvedSaveIntent(row)) continue;
      if (typeof row.staged_at === 'string' && row.staged_at.trim().length > 0) continue;

      if (row.status === 'failed' && hasUnresolvedPublishNeedsReviewForStagingTask(db, taskId)) {
        continue;
      }

      cancelStmt.run(reason, now, now, taskId);
      cancelledCount += 1;
      touchedBatchIds.add(row.batch_id);
    }
  }

  for (const batchId of touchedBatchIds) {
    refreshUpstreamStagingBatchStatusInTx(db, batchId, now);
  }

  return { cancelledCount, batchIds: [...touchedBatchIds] };
}

export function hasValidStageableSourceOrder(sourceOrder: unknown): sourceOrder is number {
  return typeof sourceOrder === 'number' && Number.isSafeInteger(sourceOrder) && sourceOrder >= 0;
}

const COSTUAN_BOUNDED_ARCHIVE_RE = /^0*(\d{1,6})\.(?:7z|zip|rar)$/i;
const ECYTT_BOUNDED_ARCHIVE_RE = /^0*(\d{1,6})(?:\.(?:7z|zip|rar))?$/i;

/**
 * Extracts a bounded numeric `source_order` from an inbox archive filename using rules
 * strictly symmetric with `CosGalleryUpstreamStager v0.3.0` (`core.js`):
 * - `costuan` (`pad3_7z`): `^0*<order>\.(?:7z|zip|rar)$`
 * - `ecytt` (`pad3_no_ext`): `^0*<order>(?:\.(?:7z|zip|rar))?$`
 * - other (`custom`): returns `null` (exact match only).
 */
export function extractBoundedStagingArchiveOrder(source: string, filename: string): number | null {
  const normalizedSource = source.trim().toLowerCase();
  const trimmed = filename.trim();
  if (!trimmed) return null;

  let match: RegExpExecArray | null = null;
  if (normalizedSource === 'costuan') {
    match = COSTUAN_BOUNDED_ARCHIVE_RE.exec(trimmed);
  } else if (normalizedSource === 'ecytt') {
    match = ECYTT_BOUNDED_ARCHIVE_RE.exec(trimmed);
  } else {
    return null;
  }

  if (!match) return null;
  const order = Number.parseInt(match[1]!, 10);
  if (!Number.isSafeInteger(order) || order < 0 || order > 999_999) return null;
  return order;
}

export function matchBoundedStagingArchiveFilename(
  source: string,
  sourceOrder: number,
  filename: string
): boolean {
  if (!hasValidStageableSourceOrder(sourceOrder)) return false;
  const extracted = extractBoundedStagingArchiveOrder(source, filename);
  return extracted !== null && extracted === sourceOrder;
}
