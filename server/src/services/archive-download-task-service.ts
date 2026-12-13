import { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import { databaseManager, runInWriteTransaction } from '../db/database.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import { PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER } from '../db/storage-volume-bootstrap.js';
import { RequestInputError } from '../utils/request-input-error.js';
import {directShareMetadata,currentBaiduDeliverySql} from './archive-baidu-delivery.js';
import { preserveDownloadStagedAt, recordDownloadStagedAt } from './archive-download-activity.js';
import {
  acquisitionHeldSql,
  explicitAcquisitionHeldSql,
  fulfillmentValidSql,
  localWorkHasUsableIndexedMediaSql,
  sourceNeedsAcquisitionSql
} from './archive-local-fulfillment-service.js';
import { volumeRegistryService } from './volume-registry-service.js';
import { workRemovedSql } from './work-removal-guards.js';

export type ArchiveDownloadTaskStatus =
  | 'pending'
  | 'claimed'
  | 'staged'
  | 'downloading'
  | 'downloaded'
  | 'ingested'
  | 'failed'
  | 'cancelled';

export type ArchiveDownloadTask = {
  id: number;
  creatorId: number;
  creatorName: string;
  preference: 'liked' | 'kept' | null;
  rating: 'R15' | 'R18' | null;
  workId: number;
  sourceWorkId: number;
  collectionId: number;
  source: string;
  sourceCollectionId: string;
  sourceOrder: number;
  sourceOrderLabel: string | null;
  title: string;
  provider: string;
  sourceFolderName: string;
  destinationPath: string;
  sourceMode?: 'owned-folder' | 'direct-share';
  sourceShareUrl?: string | null;
  targetRoot: string;
  targetRelativeDirectory: string;
  targetFilename: string;
  status: ArchiveDownloadTaskStatus;
  claimedBy: string | null;
  claimedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  downloadId: string | null;
  attemptCount: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  acquisitionState?: 'required' | 'local_satisfied' | 'review_required';
  acquisitionExplanation?: string | null;
};

export type ArchiveDownloadTaskSummary = Record<ArchiveDownloadTaskStatus, number> & {
  total: number;
};

export type ArchiveDownloadTaskPayload = {
  summary: ArchiveDownloadTaskSummary;
  items: ArchiveDownloadTask[];
  total: number;
};

export type ArchiveDownloadPlanResult = {
  created: number;
  existing: number;
  removedOutOfScope: number;
  reconciledLocal: number;
  skippedWithoutOrder: number;
  skippedWithoutDelivery: number;
  targetRoot: string;
};

const TASK_STATUSES: ArchiveDownloadTaskStatus[] = [
  'pending',
  'claimed',
  'staged',
  'downloading',
  'downloaded',
  'ingested',
  'failed',
  'cancelled'
];

const ALLOWED_TRANSITIONS: Record<ArchiveDownloadTaskStatus, Set<ArchiveDownloadTaskStatus>> = {
  pending: new Set(['claimed', 'cancelled']),
  claimed: new Set(['pending', 'staged', 'downloading', 'downloaded', 'failed', 'cancelled']),
  staged: new Set(['pending', 'downloaded', 'ingested', 'failed', 'cancelled']),
  downloading: new Set(['downloaded', 'failed', 'cancelled']),
  downloaded: new Set(['ingested', 'failed']),
  ingested: new Set(),
  failed: new Set(['pending', 'claimed', 'cancelled']),
  cancelled: new Set(['pending'])
};

type TaskRow = {
  id: number;
  creator_id: number;
  creator_name: string;
  preference: 'liked' | 'kept' | null;
  rating: 'R15' | 'R18' | null;
  work_id: number;
  source_work_id: number;
  collection_id: number;
  source: string;
  source_collection_id: string;
  source_order: number;
  source_order_label: string | null;
  source_title: string;
  provider: string;
  source_folder_name: string;
  destination_path: string;
  delivery_metadata: string|null;
  target_root: string;
  target_relative_directory: string;
  target_filename: string;
  status: ArchiveDownloadTaskStatus;
  claimed_by: string | null;
  claimed_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  download_id: string | null;
  attempt_count: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  local_satisfied?: number;
  acquisition_held?: number;
};

type PlanCandidateRow = {
  source_work_id: number;
  source_order: number | null;
  creator_name: string;
  delivery_id: number | null;
};

function nowIso(): string {
  return new Date().toISOString();
}

export function normalizeArchiveInboxRoot(value: string): string {
  const normalized = value.trim().replace(/[\\/]+$/u, '');
  if (!normalized) throw new RequestInputError('待入库根目录不能为空。');
  if (normalized.length > 500) throw new RequestInputError('待入库根目录过长。');
  return normalized;
}

export function sanitizeArchiveDirectoryName(value: string): string {
  const sanitized = value
    .normalize('NFKC')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_')
    .replace(/[. ]+$/gu, '')
    .trim();
  return sanitized || '未命名博主';
}

function buildTargetFilename(sourceOrder: number): string {
  return `${String(sourceOrder).padStart(3, '0')}.7z`;
}

function mapTask(row: TaskRow): ArchiveDownloadTask {
  const direct=directShareMetadata(row.delivery_metadata);
  return {
    id: row.id,
    creatorId: row.creator_id,
    creatorName: row.creator_name,
    preference: row.preference,
    rating: row.rating,
    workId: row.work_id,
    sourceWorkId: row.source_work_id,
    collectionId: row.collection_id,
    source: row.source,
    sourceCollectionId: row.source_collection_id,
    sourceOrder: row.source_order,
    sourceOrderLabel: row.source_order_label,
    title: row.source_title,
    provider: row.provider,
    sourceFolderName: row.source_folder_name,
    destinationPath: row.destination_path,
    sourceMode:direct?'direct-share':'owned-folder',
    sourceShareUrl:direct?.shareUrl??null,
    targetRoot: row.target_root,
    targetRelativeDirectory: row.target_relative_directory,
    targetFilename: row.target_filename,
    status: row.status,
    claimedBy: row.claimed_by,
    claimedAt: row.claimed_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    downloadId: row.download_id,
    attemptCount: row.attempt_count,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at
    ,acquisitionState: row.local_satisfied ? 'local_satisfied' : row.acquisition_held ? 'review_required' : 'required'
    ,acquisitionExplanation: row.local_satisfied ? '本地已有资源满足，无需继续获取；下载执行历史保留。' : row.acquisition_held ? '本地候选或接受决定需复核，不自动重新获取。' : null
  };
}

export class ArchiveDownloadTaskService {
  constructor(private readonly database: DatabaseSync = databaseManager.connection) {}

  private withImmediateWrite<T>(savepointName: string, action: () => T): T {
    return runInWriteTransaction(this.database, savepointName, action);
  }

  getLatestTargetRoot(): string | null {
    const row = this.database.prepare(
      `SELECT target_root
       FROM archive_catalog_download_tasks
       WHERE TRIM(target_root) <> ''
       ORDER BY updated_at DESC, id DESC
       LIMIT 1`
    ).get() as { target_root: string } | undefined;
    return row?.target_root ?? null;
  }

  planMissing(options: { targetRoot: string; creatorIds?: number[]; provider?: string }): ArchiveDownloadPlanResult {
    const targetRoot = normalizeArchiveInboxRoot(options.targetRoot);
    const provider = options.provider ?? 'baidu';
    const hasExplicitCreatorScope = Object.prototype.hasOwnProperty.call(options, 'creatorIds');
    const creatorIds = hasExplicitCreatorScope
      ? [...new Set(options.creatorIds ?? [])]
      : null;
    if (creatorIds !== null) {
      if (creatorIds.length === 0) {
        throw new RequestInputError('博主定向缺失任务规划不允许空 creatorIds。');
      }
      if (creatorIds.some((creatorId) => !Number.isSafeInteger(creatorId) || creatorId <= 0)) {
        throw new RequestInputError('博主定向缺失任务规划收到无效 creatorId。');
      }
      const placeholders = creatorIds.map(() => '?').join(', ');
      const rows = this.database.prepare(
        `SELECT id FROM archive_catalog_creators WHERE id IN (${placeholders})`
      ).all(...creatorIds) as Array<{ id: number }>;
      if (rows.length !== creatorIds.length) {
        throw new RequestInputError('博主定向缺失任务规划包含不存在的 creatorId。');
      }
    }
    const creatorParameters = creatorIds ?? [];
    const creatorFilter = creatorIds !== null
      ? `AND works.creator_id IN (${creatorIds.map(() => '?').join(', ')})`
      : '';
    let created = 0;
    let existing = 0;
    let reconciledLocal = 0;
    let removedOutOfScope = 0;
    let skippedWithoutOrder = 0;
    let skippedWithoutDelivery = 0;
    const timestamp = nowIso();

    this.withImmediateWrite('plan_missing_download_tasks', () => {
      reconciledLocal = this.reconcileAlreadyLocalTasks(provider, creatorIds, timestamp);
      removedOutOfScope = this.removeOutOfScopeTasks(provider, creatorIds);
      const candidates = this.database.prepare(
        `SELECT source_works.id AS source_work_id,
                source_works.source_order,
                creators.canonical_name AS creator_name,
                deliveries.id AS delivery_id
         FROM archive_catalog_source_works source_works
         JOIN archive_catalog_works works ON works.id = source_works.work_id
         JOIN archive_catalog_creators creators ON creators.id = works.creator_id
         JOIN archive_catalog_collections collections ON collections.id = source_works.collection_id
         LEFT JOIN archive_catalog_deliveries deliveries
           ON deliveries.id = (
             SELECT candidate.id
             FROM archive_catalog_deliveries candidate
             WHERE candidate.collection_id = collections.id
               AND candidate.provider = ?
               AND ${currentBaiduDeliverySql('candidate',"printf('%03d.7z',source_works.source_order)")}
             ORDER BY candidate.last_seen_at DESC, candidate.id DESC
             LIMIT 1
           )
         WHERE source_works.source = 'costuan'
           AND creators.is_active = 1
           AND source_works.is_active = 1
           AND collections.is_active = 1
           AND ${sourceNeedsAcquisitionSql('source_works')}
           AND NOT ${acquisitionHeldSql('source_works')}
           AND NOT EXISTS (
             SELECT 1
             FROM archive_catalog_local_works local_works
             JOIN archive_catalog_local_creator_folders local_folders
               ON local_folders.id = local_works.local_creator_folder_id
             WHERE local_works.work_id = works.id
               AND NOT EXISTS (SELECT 1 FROM archive_catalog_work_decisions manual WHERE manual.local_work_id=local_works.id)
               AND local_works.is_active = 1
               AND local_folders.is_active = 1
           )
           ${creatorFilter}
         ORDER BY creators.id, source_works.source_order, source_works.id`
      ).all(provider, ...creatorParameters) as PlanCandidateRow[];
      const insert = this.database.prepare(
        `INSERT INTO archive_catalog_download_tasks (
           source_work_id, provider, target_root, target_relative_directory,
           target_filename, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
         ON CONFLICT(source_work_id, provider) DO NOTHING`
      );
      for (const candidate of candidates) {
        if (candidate.source_order === null) {
          skippedWithoutOrder += 1;
          continue;
        }
        if (candidate.delivery_id === null) {
          skippedWithoutDelivery += 1;
          continue;
        }
        const result = insert.run(
          candidate.source_work_id,
          provider,
          targetRoot,
          sanitizeArchiveDirectoryName(candidate.creator_name),
          buildTargetFilename(candidate.source_order),
          timestamp,
          timestamp
        );
        if (Number(result.changes ?? 0) > 0) created += 1;
        else existing += 1;
      }
    });

    return {
      created,
      existing,
      removedOutOfScope,
      reconciledLocal,
      skippedWithoutOrder,
      skippedWithoutDelivery,
      targetRoot
    };
  }

  /** Explicit Stage3 review recovery settles only its original task, never a creator-wide plan. */
  reconcileReviewedLocalTask(taskId: number, creatorId: number): number {
    if (![taskId, creatorId].every(value => Number.isSafeInteger(value) && value > 0)) {
      throw new RequestInputError('审核恢复需要精确的下载任务和博主身份。');
    }
    return this.withImmediateWrite('reconcile_reviewed_local_task', () => {
      const task = this.database.prepare(
        `SELECT tasks.source_work_id, tasks.status
         FROM archive_catalog_download_tasks tasks
         JOIN archive_catalog_source_works source_works ON source_works.id=tasks.source_work_id
         JOIN archive_catalog_works works ON works.id=source_works.work_id
         JOIN archive_catalog_collections collections ON collections.id=source_works.collection_id
         JOIN archive_catalog_creators creators ON creators.id=works.creator_id
         WHERE tasks.id=? AND works.creator_id=? AND collections.creator_id=works.creator_id
           AND tasks.provider='baidu' AND source_works.is_active=1 AND collections.is_active=1 AND creators.is_active=1`
      ).get(taskId, creatorId) as { source_work_id: number; status: ArchiveDownloadTaskStatus } | undefined;
      if (!task) throw new RequestInputError('审核恢复的任务、来源或博主关系已变化。');
      if (task.status === 'claimed' || task.status === 'downloading') {
        throw new RequestInputError('审核恢复的下载任务已被领取或正在下载，保留活动 claim。');
      }
      if (!['pending', 'failed', 'staged', 'downloaded', 'ingested'].includes(task.status)) {
        throw new RequestInputError('审核恢复不能修改当前下载任务状态。');
      }
      const local = this.database.prepare(
        `SELECT 1 AS present
         FROM archive_catalog_source_works source_works
         JOIN archive_catalog_works works ON works.id=source_works.work_id
         JOIN archive_catalog_local_works local_works ON local_works.work_id=works.id
         JOIN archive_catalog_local_creator_folders local_folders ON local_folders.id=local_works.local_creator_folder_id
         WHERE source_works.id=? AND works.creator_id=? AND local_folders.creator_id=works.creator_id
           AND local_works.is_active=1 AND local_folders.is_active=1
           AND local_works.match_status='matched'
           AND ${localWorkHasUsableIndexedMediaSql('local_works', 'local_folders')}
           AND NOT EXISTS (SELECT 1 FROM archive_catalog_work_decisions manual WHERE manual.local_work_id=local_works.id)
           AND NOT ${explicitAcquisitionHeldSql('source_works')}
         LIMIT 1`
      ).get(task.source_work_id, creatorId);
      if (!local) throw new RequestInputError('审核恢复的来源尚未关联到可用的精确本地作品，或存在人工决定需保留。');
      if (task.status === 'ingested') {
        return 0;
      }
      // A real staged timestamp is saved before the status transition. Existing
      // worker, claim, attempts, download and error history are not rewritten.
      preserveDownloadStagedAt(this.database, { taskId });
      const result = this.database.prepare(
        `UPDATE archive_catalog_download_tasks
         SET status='ingested', completed_at=COALESCE(completed_at, ?), updated_at=?
         WHERE id=? AND source_work_id=? AND status IN ('pending','failed','staged','downloaded')`
      ).run(nowIso(), nowIso(), taskId, task.source_work_id);
      if (Number(result.changes) !== 1) throw new RequestInputError('审核恢复的任务状态已变化，未完成精确对账。');
      return 1;
    });
  }

  private reconcileAlreadyLocalTasks(
    provider: string,
    creatorIds: number[] | null = null,
    timestamp = nowIso()
  ): number {
    const creatorFilter = creatorIds === null
      ? ''
      : `AND works.creator_id IN (${creatorIds.map(() => '?').join(', ')})`;
    return this.withImmediateWrite('reconcile_download_activity', () => {
      preserveDownloadStagedAt(this.database, { provider, creatorIds });
      const result = this.database.prepare(
      `UPDATE archive_catalog_download_tasks
       SET status = 'ingested', completed_at = COALESCE(completed_at, ?), updated_at = ?,
           claimed_by = NULL, claimed_at = NULL, last_error = NULL
       WHERE provider = ?
         AND status IN ('pending', 'claimed', 'failed', 'staged', 'downloaded')
         AND EXISTS (
           SELECT 1
            FROM archive_catalog_source_works source_works
            JOIN archive_catalog_works works ON works.id = source_works.work_id
            JOIN archive_catalog_local_works local_works ON local_works.work_id = source_works.work_id
            JOIN archive_catalog_local_creator_folders local_folders
              ON local_folders.id = local_works.local_creator_folder_id
            WHERE source_works.id = archive_catalog_download_tasks.source_work_id
              AND local_works.is_active = 1
              AND local_works.match_status = 'matched'
              AND local_folders.creator_id = works.creator_id
              AND ${localWorkHasUsableIndexedMediaSql('local_works', 'local_folders')}
              AND NOT EXISTS (SELECT 1 FROM archive_catalog_work_decisions manual WHERE manual.local_work_id=local_works.id)
              AND NOT ${explicitAcquisitionHeldSql('source_works')}
              AND EXISTS (SELECT 1 FROM archive_catalog_creators active_creator WHERE active_creator.id=works.creator_id AND active_creator.is_active=1)
              AND local_folders.is_active = 1
              ${creatorFilter}
          )`
    ).run(timestamp, timestamp, provider, ...(creatorIds ?? []));
      return Number(result.changes ?? 0);
    });
  }

  private removeOutOfScopeTasks(provider: string, creatorIds: number[] | null = null): number {
    const creatorFilter = creatorIds === null
      ? ''
      : `AND source_work_id IN (
           SELECT scoped_source_works.id
           FROM archive_catalog_source_works scoped_source_works
           JOIN archive_catalog_works scoped_works ON scoped_works.id = scoped_source_works.work_id
           WHERE scoped_works.creator_id IN (${creatorIds.map(() => '?').join(', ')})
         )`;
    const result = this.database.prepare(
      `DELETE FROM archive_catalog_download_tasks
       WHERE provider = ?
          AND status IN ('pending', 'failed', 'cancelled')
          AND NOT EXISTS (SELECT 1 FROM archive_catalog_local_fulfillments held WHERE held.source_work_id=archive_catalog_download_tasks.source_work_id)
          AND EXISTS (SELECT 1 FROM archive_catalog_source_works active_source
            JOIN archive_catalog_works active_work ON active_work.id=active_source.work_id
            JOIN archive_catalog_creators active_creator ON active_creator.id=active_work.creator_id
            WHERE active_source.id=archive_catalog_download_tasks.source_work_id AND active_creator.is_active=1
              AND NOT ${workRemovedSql('active_work.id')})
          ${creatorFilter}
          AND NOT EXISTS (
           SELECT 1
           FROM archive_catalog_source_works source_works
           JOIN archive_catalog_collections collections
             ON collections.id = source_works.collection_id
           WHERE source_works.id = archive_catalog_download_tasks.source_work_id
             AND source_works.is_active = 1
             AND collections.is_active = 1
             AND EXISTS (
               SELECT 1
               FROM archive_catalog_deliveries deliveries
               WHERE deliveries.collection_id = collections.id
                 AND deliveries.provider = archive_catalog_download_tasks.provider
                 AND ${currentBaiduDeliverySql('deliveries')}
             )
         )`
    ).run(provider, ...(creatorIds ?? []));
    return Number(result.changes ?? 0);
  }

  list(options: { status?: ArchiveDownloadTaskStatus; creatorId?: number; limit?: number } = {}): ArchiveDownloadTaskPayload {
    const clauses: string[] = [];
    const parameters: Array<string | number> = [];
    if (options.status) {
      clauses.push('tasks.status = ?');
      parameters.push(options.status);
    }
    if (options.creatorId) {
      clauses.push('works.creator_id = ?');
      parameters.push(options.creatorId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(500, Math.max(1, options.limit ?? 100));
    const items = this.database.prepare(
      `${this.taskSelectSql()}
       ${where}
       ORDER BY
         CASE tasks.status
           WHEN 'pending' THEN 0 WHEN 'failed' THEN 1 WHEN 'claimed' THEN 2
           WHEN 'staged' THEN 3 WHEN 'downloading' THEN 4 WHEN 'downloaded' THEN 5
           WHEN 'ingested' THEN 6 ELSE 7
         END,
         CASE creators.preference WHEN 'liked' THEN 0 WHEN 'kept' THEN 1 ELSE 2 END,
         creators.id,
         source_works.source_order,
         tasks.id
       LIMIT ?`
    ).all(...parameters, limit) as TaskRow[];
    const totalRow = this.database.prepare(
      `SELECT COUNT(*) AS count
       FROM archive_catalog_download_tasks tasks
       JOIN archive_catalog_source_works source_works ON source_works.id = tasks.source_work_id
       JOIN archive_catalog_works works ON works.id = source_works.work_id
       ${where}`
    ).get(...parameters) as { count: number };

    return {
      summary: this.getSummary(),
      items: items.map(mapTask),
      total: totalRow.count
    };
  }

  private evaluateVolumeGuardState(): {
    hasVolumeGuard: boolean;
    runtimeBlockedVolumeIds: number[];
    defaultIngestVolumeBlocked: boolean;
    creatorVolumeBlockedSql: string;
  } {
    const hasVolumeGuard =
      tableExists(this.database, 'storage_volumes')
      && tableHasColumn(this.database, 'archive_catalog_local_creator_folders', 'volume_id');
    const runtimeBlockedVolumeIds: number[] = [];
    let defaultIngestVolumeBlocked = false;

    if (hasVolumeGuard) {
      // C6-05 + HIGH-3 + P1-1/P1-2: Run volume disk probing OUTSIDE SQLite BEGIN IMMEDIATE
      // with includeIndexedCounts: false so claim()/update() never destroy volumeIndexedCountsCache
      // or hold the write lock during disk lstatSync / 603k COUNT(*) scans.
      const snapshot = volumeRegistryService.probeSnapshot(this.database, {
        fullIdentityPreflight: false,
        requireVerifiedIdentity: true,
        readOnlyProbe: true,
        includeBackupProbe: false,
        includeIndexedCounts: false
      });
      if (snapshot.hydrated) {
        const blockedSet = new Set<number>();
        for (const info of snapshot.volumes) {
          const staticBlocked =
            info.volume.is_enabled === 0
            || info.volume.is_writable === 0
            || info.volume.access_mode !== 'read_write';
          const isUninitializedSingleTestPlaceholder =
            snapshot.volumes.length === 1
            && info.volume.is_primary === 1
            && (
              info.volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER
              || (appConfig.nodeEnv === 'test' && info.uninitializedMissing)
            )
            && info.indexedFolderCount === 0
            && !info.offlinePreserved
            && !info.blocked;
          const runtimeBlocked =
            info.blocked
            || (!isUninitializedSingleTestPlaceholder && (info.offlinePreserved || !info.online));
          if (staticBlocked || runtimeBlocked) {
            const vid = Math.trunc(info.volume.id);
            runtimeBlockedVolumeIds.push(vid);
            blockedSet.add(vid);
          }
        }

        const defaultVol =
          snapshot.volumes.find((v) => v.volume.is_default_ingest_target === 1)
          ?? snapshot.volumes.find((v) => v.volume.is_primary === 1)
          ?? snapshot.volumes[0]
          ?? null;
        defaultIngestVolumeBlocked = !defaultVol || blockedSet.has(Math.trunc(defaultVol.volume.id));
      }
    }

    const runtimeBlockedSql =
      runtimeBlockedVolumeIds.length > 0
        ? ` OR lf.volume_id IN (${runtimeBlockedVolumeIds.join(',')})`
        : '';
    // Combine outside-tx runtime probe verdict with live inside-tx SQL check on static volume flags
    // so concurrent admin toggles (disabled/read-only) are enforced atomically under BEGIN IMMEDIATE.
    const unmappedDefaultBlockedSql = ` OR (
           EXISTS (SELECT 1 FROM storage_volumes)
           AND NOT EXISTS (
             SELECT 1
             FROM archive_catalog_local_creator_folders lf_any
             WHERE lf_any.creator_id = works.creator_id
               AND lf_any.is_active = 1
           )
           AND (
             ${defaultIngestVolumeBlocked ? '1' : '0'} = 1
             OR NOT EXISTS (
               SELECT 1
               FROM storage_volumes sv_def
               WHERE (
                 sv_def.is_default_ingest_target = 1
                 OR (
                   NOT EXISTS (SELECT 1 FROM storage_volumes WHERE is_default_ingest_target = 1)
                   AND sv_def.is_primary = 1
                 )
               )
                 AND sv_def.is_enabled = 1
                 AND sv_def.is_writable = 1
                 AND sv_def.access_mode = 'read_write'
             )
           )
         )`;
    const creatorVolumeBlockedSql = hasVolumeGuard
      ? `(EXISTS (
           SELECT 1
           FROM archive_catalog_local_creator_folders lf
           JOIN storage_volumes sv ON sv.id = lf.volume_id
           WHERE lf.creator_id = works.creator_id
             AND lf.is_active = 1
             AND (
               sv.is_enabled = 0
               OR sv.is_writable = 0
               OR sv.access_mode <> 'read_write'${runtimeBlockedSql}
             )
         )${unmappedDefaultBlockedSql})`
      : '0';

    return {
      hasVolumeGuard,
      runtimeBlockedVolumeIds,
      defaultIngestVolumeBlocked,
      creatorVolumeBlockedSql
    };
  }

  private isCreatorVolumeBlocked(
    creatorId: number,
    precomputedGuard?: ReturnType<ArchiveDownloadTaskService['evaluateVolumeGuardState']>
  ): boolean {
    const guard = precomputedGuard ?? this.evaluateVolumeGuardState();
    if (!guard.hasVolumeGuard) {
      return false;
    }
    const runtimeBlockedSql =
      guard.runtimeBlockedVolumeIds.length > 0
        ? ` OR lf.volume_id IN (${guard.runtimeBlockedVolumeIds.join(',')})`
        : '';
    const hasActiveLocalFolder = Boolean(
      this.database
        .prepare(
          `SELECT 1 AS found
           FROM archive_catalog_local_creator_folders
           WHERE creator_id = ? AND is_active = 1
           LIMIT 1`
        )
        .get(creatorId)
    );
    if (!hasActiveLocalFolder) {
      if (guard.defaultIngestVolumeBlocked) {
        return true;
      }
      const hasAnyVolume = Boolean(
        this.database.prepare('SELECT 1 AS found FROM storage_volumes LIMIT 1').get()
      );
      if (!hasAnyVolume) {
        return false;
      }
      const liveWritableDefault = Boolean(
        this.database
          .prepare(
            `SELECT 1 AS ok
             FROM storage_volumes sv_def
             WHERE (
               sv_def.is_default_ingest_target = 1
               OR (
                 NOT EXISTS (SELECT 1 FROM storage_volumes WHERE is_default_ingest_target = 1)
                 AND sv_def.is_primary = 1
               )
             )
               AND sv_def.is_enabled = 1
               AND sv_def.is_writable = 1
               AND sv_def.access_mode = 'read_write'
             LIMIT 1`
          )
          .get()
      );
      return !liveWritableDefault;
    }
    return Boolean(
      this.database
        .prepare(
          `SELECT 1 AS blocked
           FROM archive_catalog_local_creator_folders lf
           JOIN storage_volumes sv ON sv.id = lf.volume_id
           WHERE lf.creator_id = ?
             AND lf.is_active = 1
             AND (
               sv.is_enabled = 0
               OR sv.is_writable = 0
               OR sv.access_mode <> 'read_write'${runtimeBlockedSql}
             )
           LIMIT 1`
        )
        .get(creatorId)
    );
  }

  claim(options: { workerId: string; limit?: number; seedTaskId?: number }): ArchiveDownloadTask[] {
    const workerId = options.workerId.trim().slice(0, 120);
    if (!workerId) throw new RequestInputError('下载工作端标识不能为空。');
    if (
      options.seedTaskId !== undefined
      && (!Number.isSafeInteger(options.seedTaskId) || options.seedTaskId <= 0)
    ) {
      throw new RequestInputError('指定暂存任务 ID 无效，不能扩大领取范围。');
    }
    const limit = Math.min(500, Math.max(1, options.limit ?? 1));
    const timestamp = nowIso();
    // P1-1: Probe runtime volume availability OUTSIDE SQLite BEGIN IMMEDIATE so disk lstatSync
    // never runs while holding the SQLite write lock and volumeIndexedCountsCache stays intact.
    const { creatorVolumeBlockedSql } = this.evaluateVolumeGuardState();

    return this.withImmediateWrite('claim_download_tasks', () => {

      if (options.seedTaskId !== undefined) {
        const target = this.database.prepare(`SELECT works.creator_id, tasks.provider,
            ${explicitAcquisitionHeldSql('source_works')} AS explicit_acquisition_held,
            ${acquisitionHeldSql('source_works')} AS acquisition_held,
            ${creatorVolumeBlockedSql} AS volume_blocked,
            creators.is_active AS creator_active, source_works.is_active AS source_active, collections.is_active AS collection_active,
            EXISTS (SELECT 1 FROM archive_catalog_deliveries deliveries WHERE deliveries.collection_id=collections.id
              AND deliveries.provider=tasks.provider AND ${currentBaiduDeliverySql('deliveries','tasks.target_filename')}) AS delivery_ready
          FROM archive_catalog_download_tasks tasks
          JOIN archive_catalog_source_works source_works ON source_works.id=tasks.source_work_id
          JOIN archive_catalog_works works ON works.id=source_works.work_id
          JOIN archive_catalog_creators creators ON creators.id=works.creator_id
          JOIN archive_catalog_collections collections ON collections.id=source_works.collection_id
          WHERE tasks.id=?`).get(options.seedTaskId) as {creator_id:number;provider:string;creator_active:number;source_active:number;collection_active:number;delivery_ready:number;explicit_acquisition_held:number;acquisition_held:number;volume_blocked:number}|undefined;
        if (!target) throw new RequestInputError('指定暂存任务不存在。');
        if (!target.creator_active || !target.source_active || !target.collection_active) {
          throw new RequestInputError('指定暂存任务的博主已停用或来源目录不可用，请先核验 Stage 1。');
        }
        if (target.explicit_acquisition_held) throw new RequestInputError('指定任务已有本地接受决定或待复核，不能再次领取。');
        if (target.volume_blocked) throw new RequestInputError('该博主归属的存储卷当前离线、已停用（暂停同步与写入）、只读或身份异常，不能领取下载任务。');
        if (!target.delivery_ready) {
          throw new RequestInputError('指定暂存任务的博主已停用或来源目录不可用，请先核验 Stage 1。');
        }
        if (target.acquisition_held) throw new RequestInputError('指定任务已有本地接受决定或待复核，不能再次领取。');
        this.reconcileAlreadyLocalTasks(target.provider, [target.creator_id], timestamp);
      } else {
        this.reconcileAlreadyLocalTasks('baidu', null, timestamp);
      }

      const seed = options.seedTaskId !== undefined
        ? this.database.prepare(
          `SELECT tasks.id, works.creator_id, source_works.collection_id, tasks.provider,
                  tasks.status, tasks.claimed_by
           FROM archive_catalog_download_tasks tasks
           JOIN archive_catalog_source_works source_works ON source_works.id = tasks.source_work_id
           JOIN archive_catalog_works works ON works.id = source_works.work_id
           WHERE tasks.id = ?`
        ).get(options.seedTaskId) as {
          id: number;
          creator_id: number;
          collection_id: number;
          provider: string;
          status: ArchiveDownloadTaskStatus;
          claimed_by: string | null;
        } | undefined
        : this.database.prepare(
          `SELECT tasks.id, works.creator_id, source_works.collection_id, tasks.provider,
                  tasks.status, tasks.claimed_by
           FROM archive_catalog_download_tasks tasks
           JOIN archive_catalog_source_works source_works ON source_works.id = tasks.source_work_id
           JOIN archive_catalog_works works ON works.id = source_works.work_id
           JOIN archive_catalog_creators creators ON creators.id = works.creator_id
           WHERE tasks.status IN ('pending', 'failed')
             AND NOT ${acquisitionHeldSql('source_works')}
             AND NOT (${creatorVolumeBlockedSql})
             AND creators.is_active=1 AND source_works.is_active=1
             AND EXISTS (SELECT 1 FROM archive_catalog_collections c JOIN archive_catalog_deliveries d ON d.collection_id=c.id
               WHERE c.id=source_works.collection_id AND c.is_active=1 AND d.provider=tasks.provider
               AND ${currentBaiduDeliverySql('d','tasks.target_filename')})
           ORDER BY CASE creators.preference WHEN 'liked' THEN 0 WHEN 'kept' THEN 1 ELSE 2 END,
                    creators.id, source_works.source_order, tasks.id
           LIMIT 1`
        ).get() as {
          id: number;
          creator_id: number;
          collection_id: number;
          provider: string;
          status: ArchiveDownloadTaskStatus;
          claimed_by: string | null;
        } | undefined;

      if (!seed) {
        return [];
      }
      if (!['pending', 'failed', 'claimed'].includes(seed.status)) {
        throw new RequestInputError(`下载任务 ${seed.id} 当前状态为 ${seed.status}，不能组成博主批次。`);
      }
      if (seed.status === 'claimed' && seed.claimed_by && seed.claimed_by !== workerId) {
        throw new RequestInputError('下载任务已由其他工作端领取。');
      }

      const rows = this.database.prepare(
        `SELECT tasks.id, tasks.status, tasks.claimed_by
         FROM archive_catalog_download_tasks tasks
         JOIN archive_catalog_source_works source_works ON source_works.id = tasks.source_work_id
         JOIN archive_catalog_works works ON works.id = source_works.work_id
         WHERE works.creator_id = ?
           AND source_works.collection_id = ?
           AND tasks.provider = ?
           AND source_works.is_active=1
           AND NOT ${acquisitionHeldSql('source_works')}
           AND EXISTS (SELECT 1 FROM archive_catalog_collections c JOIN archive_catalog_deliveries d ON d.collection_id=c.id
             WHERE c.id=source_works.collection_id AND c.is_active=1 AND d.provider=tasks.provider
             AND ${currentBaiduDeliverySql('d','tasks.target_filename')})
           AND (
             tasks.status IN ('pending', 'failed')
             OR (tasks.status = 'claimed' AND (tasks.claimed_by = ? OR tasks.claimed_by IS NULL))
           )
         ORDER BY source_works.source_order, tasks.id
         LIMIT ?`
      ).all(seed.creator_id, seed.collection_id, seed.provider, workerId, limit) as Array<{
        id: number;
        status: ArchiveDownloadTaskStatus;
        claimed_by: string | null;
      }>;
      const ids: number[] = [];
      const update = this.database.prepare(
        `UPDATE archive_catalog_download_tasks
         SET status = 'claimed', claimed_by = ?, claimed_at = ?, updated_at = ?,
             attempt_count = attempt_count + 1, last_error = NULL
         WHERE id = ? AND (status IN ('pending', 'failed') OR (status = 'claimed' AND claimed_by IS NULL))`
      );
      for (const row of rows) {
        if (row.status === 'claimed' && row.claimed_by === workerId) {
          ids.push(row.id);
          continue;
        }
        const result = update.run(workerId, timestamp, timestamp, row.id);
        if (Number(result.changes ?? 0) > 0) ids.push(row.id);
      }

      return ids.map((id) => this.get(id)).filter((task): task is ArchiveDownloadTask => task !== null);
    });
  }

  update(id: number, patch: {
    status: ArchiveDownloadTaskStatus;
    downloadId?: string | null;
    error?: string | null;
    workerId?: string;
  }): ArchiveDownloadTask | null {
    const normalizedWorkerId = patch.workerId?.trim().slice(0, 120) || null;
    // P1-1: Probe volume runtime availability OUTSIDE SQLite BEGIN IMMEDIATE only for
    // reactivating transitions, keeping write transactions pure DB-only with zero disk lstatSync.
    const precomputedVolumeGuard = ['pending', 'claimed', 'downloading'].includes(patch.status)
      ? this.evaluateVolumeGuardState()
      : undefined;
    return this.withImmediateWrite('update_download_activity', () => {
      const current = this.get(id);
      if (!current) return null;
      if (
        current.acquisitionState !== 'required'
        && ['pending', 'claimed', 'downloading'].includes(patch.status)
        && patch.status !== current.status
      ) {
        throw new RequestInputError('本地接受决定阻止重新获取；需明确复核，历史回执仍可正常提交。');
      }
      if (patch.status !== current.status && !ALLOWED_TRANSITIONS[current.status].has(patch.status)) {
        throw new RequestInputError(`下载任务不能从 ${current.status} 变更为 ${patch.status}。`);
      }
      // HIGH-3b: Block reactivating or claiming a task via PATCH when its owning volume
      // (or default ingest target volume for unmapped creators) is offline, disabled, read-only, or blocked.
      if (
        patch.status !== current.status
        && ['pending', 'claimed', 'downloading'].includes(patch.status)
        && this.isCreatorVolumeBlocked(current.creatorId, precomputedVolumeGuard)
      ) {
        throw new RequestInputError('该博主归属的存储卷（或默认入库存储卷）当前离线、已停用（暂停同步与写入）、只读或身份异常，不能重新激活或领取下载任务。');
      }
      if (current.claimedBy && normalizedWorkerId && current.claimedBy !== normalizedWorkerId) {
        throw new RequestInputError('下载任务已由其他工作端领取。');
      }
      const timestamp = nowIso();
      const startedAt = patch.status === 'downloading' && !current.startedAt ? timestamp : current.startedAt;
      const completedAt = ['downloaded', 'ingested'].includes(patch.status) ? timestamp : null;
      const clearsLease =
        patch.status === 'pending'
        || patch.status === 'failed'
        || patch.status === 'cancelled'
        || patch.status === 'downloaded'
        || patch.status === 'ingested';
      const nextClaimedBy = clearsLease
        ? null
        : patch.status === 'claimed'
          ? (normalizedWorkerId ?? current.claimedBy)
          : patch.status === 'downloading'
            ? (current.claimedBy ?? normalizedWorkerId)
            : current.claimedBy;
      const nextClaimedAt = clearsLease
        ? null
        : patch.status === 'claimed'
          ? (current.status === 'claimed' ? (current.claimedAt ?? timestamp) : timestamp)
          : patch.status === 'downloading'
            ? (current.claimedAt ?? (nextClaimedBy ? timestamp : null))
            : current.claimedAt;

      preserveDownloadStagedAt(this.database, { taskId: id });
      const result = this.database.prepare(
        `UPDATE archive_catalog_download_tasks
         SET status = ?, download_id = COALESCE(?, download_id), last_error = ?,
             claimed_by = ?, claimed_at = ?,
             started_at = ?, completed_at = ?, updated_at = ?
         WHERE id = ? AND status = ?`
      ).run(
        patch.status,
        patch.downloadId ?? null,
        patch.error?.trim().slice(0, 1000) || null,
        nextClaimedBy,
        nextClaimedAt,
        startedAt,
        completedAt,
        timestamp,
        id,
        current.status
      );
      if (Number(result.changes ?? 0) !== 1) {
        throw new RequestInputError('下载任务状态已变化，请刷新后重试。');
      }
      if (patch.status === 'staged' && current.status !== 'staged') {
        recordDownloadStagedAt(this.database, id, timestamp);
      }
      return this.get(id);
    });
  }

  get(id: number): ArchiveDownloadTask | null {
    const row = this.database.prepare(
      `${this.taskSelectSql()} WHERE tasks.id = ?`
    ).get(id) as TaskRow | undefined;
    return row ? mapTask(row) : null;
  }

  private getSummary(): ArchiveDownloadTaskSummary {
    const summary = Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as ArchiveDownloadTaskSummary;
    summary.total = 0;
    const rows = this.database.prepare(
      `SELECT status, COUNT(*) AS count
       FROM archive_catalog_download_tasks
       GROUP BY status`
    ).all() as Array<{ status: ArchiveDownloadTaskStatus; count: number }>;
    for (const row of rows) {
      summary[row.status] = row.count;
      summary.total += row.count;
    }
    return summary;
  }

  private taskSelectSql(): string {
    return `SELECT tasks.id,
                   creators.id AS creator_id,
                   creators.canonical_name AS creator_name,
                   creators.preference,
                   creators.effective_rating AS rating,
                   works.id AS work_id,
                   source_works.id AS source_work_id,
                   collections.id AS collection_id,
                   source_works.source,
                   collections.source_collection_id,
                   source_works.source_order,
                   source_works.source_order_label,
                   source_works.source_title,
                   ${fulfillmentValidSql('source_works')} AS local_satisfied,
                   ${acquisitionHeldSql('source_works')} AS acquisition_held,
                   tasks.provider,
                   COALESCE(deliveries.source_folder_name, '') AS source_folder_name,
                   COALESCE(deliveries.destination_path, '') AS destination_path,
                   deliveries.metadata_json AS delivery_metadata,
                   tasks.target_root,
                   tasks.target_relative_directory,
                   tasks.target_filename,
                   tasks.status,
                   tasks.claimed_by,
                   tasks.claimed_at,
                   tasks.started_at,
                   tasks.completed_at,
                   tasks.download_id,
                   tasks.attempt_count,
                   tasks.last_error,
                   tasks.created_at,
                   tasks.updated_at
            FROM archive_catalog_download_tasks tasks
            JOIN archive_catalog_source_works source_works ON source_works.id = tasks.source_work_id
            JOIN archive_catalog_works works ON works.id = source_works.work_id
            JOIN archive_catalog_creators creators ON creators.id = works.creator_id
            JOIN archive_catalog_collections collections ON collections.id = source_works.collection_id
            LEFT JOIN archive_catalog_deliveries deliveries
              ON deliveries.id = (
                SELECT candidate.id
                FROM archive_catalog_deliveries candidate
                WHERE candidate.collection_id = collections.id
                  AND candidate.provider = tasks.provider
                ORDER BY candidate.last_seen_at DESC, candidate.id DESC
                LIMIT 1
              )`;
  }
}
