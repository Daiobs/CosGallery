import type { DatabaseSync } from 'node:sqlite';

import { databaseManager } from '../db/database.js';
import {directShareDeliverySql,currentBaiduDeliverySql} from './archive-baidu-delivery.js';
import { DOWNLOAD_STAGED_AT_PREFIX } from './archive-download-activity.js';
import { acquisitionHeldSql, fulfillmentValidSql, sourceNeedsAcquisitionSql } from './archive-local-fulfillment-service.js';
import type { ArchiveDownloadTask, ArchiveDownloadTaskStatus, ArchiveDownloadTaskSummary } from './archive-download-task-service.js';
import type { ArchiveMetadataTaskStatus, ArchiveSourceState } from './archive-metadata-task-service.js';
import { normalizeCreatorIdentity } from '../utils/creator-identity.js';
import { RequestInputError } from '../utils/request-input-error.js';

export type CreatorSyncFilters = {
  q?: string;
  preference?: 'all' | 'liked' | 'kept' | 'unset';
  rating?: 'all' | 'R15' | 'R18' | 'unclassified';
  enabled?: 'all' | 'enabled' | 'disabled';
  local?: 'all' | 'present' | 'absent';
  source?: 'all' | 'present' | 'absent';
};
export type CreatorSyncPageOptions = CreatorSyncFilters & { page?: number; limit?: number };
export type CreatorSyncDownloadOptions = CreatorSyncPageOptions & { status?: ArchiveDownloadTaskStatus };
export type CreatorSyncDownloadCreatorOptions = CreatorSyncDownloadOptions & { sort?: 'recent' | 'name' };
export type CreatorSyncMetadataOptions = CreatorSyncPageOptions & { status?: ArchiveMetadataTaskStatus | 'no_task' };
export type CreatorSyncMetadataPage = CreatorSyncPage<CreatorSyncRosterItem> & {
  summary: {
    sourceCreators: number;
    sourceCollections: number;
    taskTotal: number;
    tasks: Record<ArchiveMetadataTaskStatus, number> & { total: number };
  };
};
export type CreatorSyncPage<T> = { items: T[]; total: number; page: number; limit: number; hasMore: boolean; readAt: string };
export type CreatorSyncMetadataTask = {
  id: number;
  status: ArchiveMetadataTaskStatus;
  attemptCount: number;
  claimedBy: string | null;
  claimedAt: string | null;
  completedAt: string | null;
  lastError: string | null;
  updatedAt: string;
};
export type CreatorSyncRosterItem = {
  creatorId: number;
  creatorName: string;
  aliases: string[];
  preference: 'liked' | 'kept' | null;
  rating: 'R15' | 'R18' | null;
  isActive: boolean;
  localWorks: number;
  matchedLocalWorks: number;
  unresolvedLocalWorks: number;
  sourceWorks: number;
  sourceCollections: number;
  missingWorks: number;
  latestSourceAt: string | null;
  pendingSupplementalTitles: string[];
  sourceState: ArchiveSourceState;
  metadataTask: CreatorSyncMetadataTask | null;
};
export type CreatorSyncDownloadCreator = Pick<CreatorSyncRosterItem, 'creatorId' | 'creatorName' | 'preference' | 'rating' | 'isActive'> & {
  total: number;
  summary: ArchiveDownloadTaskSummary;
  localSatisfied?: number;
  acquisitionReviewRequired?: number;
};
export type CreatorSyncStats = {
  readAt: string;
  creators: { total: number; enabled: number; disabled: number; withLocal: number; withSource: number };
  works: { source: number; local: number; matchedLocal: number; unresolvedLocal: number; missing: number };
  execution: {
    metadata: Record<ArchiveMetadataTaskStatus, number> & { total: number };
    download: ArchiveDownloadTaskSummary;
    ingest: Record<string, number> & { total: number };
  };
  /** Unlinked directories have no canonical creator; this separate count is intentionally outside creator filters. */
  unlinkedLocalFolders: { total: number; localWorks: number; scope: 'all-unlinked' };
};

const DOWNLOAD_STATUSES: ArchiveDownloadTaskStatus[] = ['pending', 'claimed', 'staged', 'downloading', 'downloaded', 'ingested', 'failed', 'cancelled'];
const METADATA_STATUSES: ArchiveMetadataTaskStatus[] = ['pending', 'claimed', 'completed', 'not_found', 'failed', 'cancelled'];
const INGEST_STATUSES = ['queued', 'running', 'awaiting_review', 'reconciling', 'ingested', 'failed'];

// A small fixed set of aggregate queries, never one query per roster item. Local
// means known active ledger rows, not a claim that the disk was checked now.
// Source coverage comes from actual active Costuan collections/source works, not
// metadata task presence. Distinct work identity (not title/number) defines gaps.
function buildCohortCtesSql(scopedCreatorId?: number): { sql: string; values: number[] } {
  const scoped = scopedCreatorId !== undefined;
  const v = scoped ? [scopedCreatorId] : [];
  const sql = `
  local_rows AS MATERIALIZED (
    SELECT local.id, local.work_id, local.match_status, folders.creator_id,linked_work.creator_id AS linked_creator_id
    FROM archive_catalog_local_works local
    JOIN archive_catalog_local_creator_folders folders ON folders.id=local.local_creator_folder_id
    LEFT JOIN archive_catalog_works linked_work ON linked_work.id=local.work_id
    WHERE local.is_active=1 AND folders.is_active=1 AND folders.creator_id IS NOT NULL${scoped ? ' AND folders.creator_id=?' : ''}
  ),
  local_counts AS (
    SELECT creator_id, COUNT(*) AS local_works,
      SUM(CASE WHEN match_status='matched' AND linked_creator_id=creator_id THEN 1 ELSE 0 END) AS matched_local_works
    FROM local_rows GROUP BY creator_id
  ),
  source_rows AS MATERIALIZED (
    SELECT source.id, source.work_id, work.creator_id, source.collection_id, collections.observed_at,${sourceNeedsAcquisitionSql('source')} AS needs_acquisition
    FROM archive_catalog_source_works source
    JOIN archive_catalog_works work ON work.id=source.work_id
    JOIN archive_catalog_collections collections ON collections.id=source.collection_id AND collections.creator_id=work.creator_id
    WHERE source.source='costuan' AND collections.source='costuan' AND source.is_active=1 AND collections.is_active=1${scoped ? ' AND work.creator_id=?' : ''}
  ),
  source_counts AS (
    SELECT creator_id, COUNT(*) AS source_works, COUNT(DISTINCT collection_id) AS source_collections,
      MAX(observed_at) AS latest_source_at,
      COUNT(DISTINCT CASE WHEN needs_acquisition THEN work_id END) AS missing_works
    FROM source_rows GROUP BY creator_id
  ),
  supplemental_counts AS (
    SELECT creator_id, json_group_array(label) AS titles_json FROM (
      SELECT DISTINCT collections.creator_id, json_extract(CASE WHEN item.type='object' THEN item.value ELSE '{}' END,'$.label') AS label
      FROM archive_catalog_collections collections,
        json_each(CASE WHEN json_valid(collections.metadata_json)
          THEN CASE WHEN json_type(collections.metadata_json,'$.supplementalContents')='array'
            THEN json_extract(collections.metadata_json,'$.supplementalContents') ELSE '[]' END
          ELSE '[]' END) item
      WHERE collections.source='costuan' AND collections.is_active=1${scoped ? ' AND collections.creator_id=?' : ''} AND item.type='object'
        AND json_extract(CASE WHEN item.type='object' THEN item.value ELSE '{}' END,'$.status')='awaiting_review'
        AND json_type(CASE WHEN item.type='object' THEN item.value ELSE '{}' END,'$.label')='text'
        AND TRIM(json_extract(CASE WHEN item.type='object' THEN item.value ELSE '{}' END,'$.label'))<>''
      ORDER BY collections.creator_id,label
    ) GROUP BY creator_id
  ),
  delivery_counts AS (
    SELECT collections.creator_id, COUNT(*) AS usable,
      MAX(CASE WHEN ${directShareDeliverySql('deliveries')} THEN 1 ELSE 0 END) AS direct_share,
      MAX(CASE WHEN json_valid(deliveries.metadata_json) THEN
        CASE WHEN ${directShareDeliverySql('deliveries')} THEN 1
          WHEN json_extract(deliveries.metadata_json,'$.verification.checkedAt') IS NOT NULL
          AND json_extract(deliveries.metadata_json,'$.verification.method') IN ('saved','reused')
          AND LENGTH(COALESCE(json_extract(deliveries.metadata_json,'$.verification.sourceDirectory'),''))>0 THEN 1 ELSE 0 END
        ELSE 0 END) AS verified
    FROM archive_catalog_collections collections
    JOIN archive_catalog_deliveries deliveries ON deliveries.collection_id=collections.id
    WHERE collections.id IN (SELECT collection_id FROM source_rows) AND deliveries.provider='baidu'
      AND ${currentBaiduDeliverySql('deliveries')}
    GROUP BY collections.creator_id
  ),
  aliases AS (
    SELECT creator_id, json_group_array(alias) AS aliases_json
    FROM (SELECT DISTINCT creator_id, alias FROM archive_catalog_creator_aliases${scoped ? ' WHERE creator_id=?' : ''} ORDER BY creator_id,alias)
    GROUP BY creator_id
  ),
  roster AS (
    SELECT creators.id AS creator_id, creators.canonical_name AS creator_name, creators.normalized_name,
      creators.preference, creators.effective_rating AS rating, creators.is_active,
      COALESCE(aliases.aliases_json,'[]') AS aliases_json,
      COALESCE(local_counts.local_works,0) AS local_works,
      COALESCE(local_counts.matched_local_works,0) AS matched_local_works,
      COALESCE(source_counts.source_works,0) AS source_works,
      COALESCE(source_counts.source_collections,0) AS source_collections,
      COALESCE(source_counts.missing_works,0) AS missing_works, source_counts.latest_source_at,
      COALESCE(supplemental_counts.titles_json,'[]') AS supplemental_titles_json,
      COALESCE(delivery_counts.usable,0) AS usable_delivery, COALESCE(delivery_counts.verified,0) AS verified_delivery,
      COALESCE(delivery_counts.direct_share,0) AS direct_share,
      tasks.id AS metadata_task_id, tasks.status AS metadata_status, tasks.attempt_count AS metadata_attempt_count,
      tasks.claimed_by AS metadata_claimed_by, tasks.claimed_at AS metadata_claimed_at,
      tasks.completed_at AS metadata_completed_at, tasks.last_error AS metadata_last_error, tasks.updated_at AS metadata_updated_at
    FROM archive_catalog_creators creators
    LEFT JOIN local_counts ON local_counts.creator_id=creators.id
    LEFT JOIN source_counts ON source_counts.creator_id=creators.id
    LEFT JOIN supplemental_counts ON supplemental_counts.creator_id=creators.id
    LEFT JOIN delivery_counts ON delivery_counts.creator_id=creators.id
    LEFT JOIN aliases ON aliases.creator_id=creators.id
    LEFT JOIN archive_catalog_metadata_tasks tasks ON tasks.creator_id=creators.id AND tasks.source='costuan'
    ${scoped ? 'WHERE creators.id=?' : ''}
  )`;
  return { sql, values: scoped ? [...v, ...v, ...v, ...v, ...v] : [] };
}

function foldSqliteNoCase(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function compareSqliteNoCase(left: string, right: string): number {
  const a = foldSqliteNoCase(left);
  const b = foldSqliteNoCase(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

function preferenceOrder(preference: 'liked' | 'kept' | null): number {
  return preference === 'liked' ? 0 : preference === 'kept' ? 1 : 2;
}

function compareRosterByPreferenceAndName(
  left: Pick<RosterRow, 'preference' | 'creator_name' | 'creator_id'>,
  right: Pick<RosterRow, 'preference' | 'creator_name' | 'creator_id'>
): number {
  const prefDiff = preferenceOrder(left.preference) - preferenceOrder(right.preference);
  if (prefDiff !== 0) return prefDiff;
  const nameDiff = compareSqliteNoCase(left.creator_name, right.creator_name);
  if (nameDiff !== 0) return nameDiff;
  return left.creator_id - right.creator_id;
}

type RosterRow = {
  creator_id: number; creator_name: string; preference: 'liked' | 'kept' | null; rating: 'R15' | 'R18' | null;
  is_active: number; aliases_json: string; local_works: number; matched_local_works: number;
  source_works: number; source_collections: number; missing_works: number; latest_source_at: string | null;
  supplemental_titles_json: string;
  usable_delivery: number; verified_delivery: number; direct_share:number; metadata_task_id: number | null;
  metadata_status: ArchiveMetadataTaskStatus | null; metadata_attempt_count: number | null;
  metadata_claimed_by: string | null; metadata_claimed_at: string | null; metadata_completed_at: string | null;
  metadata_last_error: string | null; metadata_updated_at: string | null;
};

function pageOptions(options: CreatorSyncPageOptions): { page: number; limit: number } {
  const page = options.page ?? 1, limit = options.limit ?? 50;
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('分页参数无效，page 必须为正整数，limit 必须为 1～100。');
  }
  if (!Number.isSafeInteger((page - 1) * limit)) throw new RequestInputError('分页范围过大。', 'PAGINATION_RANGE_INVALID');
  return { page, limit };
}

function validateFilters(options: CreatorSyncFilters): void {
  const enums = { preference: ['all', 'liked', 'kept', 'unset'], rating: ['all', 'R15', 'R18', 'unclassified'],
    enabled: ['all', 'enabled', 'disabled'], local: ['all', 'present', 'absent'], source: ['all', 'present', 'absent'] };
  for (const [key, allowed] of Object.entries(enums)) {
    const value = options[key as keyof typeof enums];
    if (value !== undefined && !allowed.includes(value)) throw new Error(`无效筛选条件 ${key}。`);
  }
  if (options.q !== undefined && (typeof options.q !== 'string' || options.q.length > 255)) throw new Error('搜索词无效。');
}

function rosterItem(row: RosterRow): CreatorSyncRosterItem {
  return { creatorId: row.creator_id, creatorName: row.creator_name, aliases: JSON.parse(row.aliases_json) as string[],
    preference: row.preference, rating: row.rating, isActive: !!row.is_active,
    localWorks: row.local_works, matchedLocalWorks: row.matched_local_works, unresolvedLocalWorks: row.local_works - row.matched_local_works,
    sourceWorks: row.source_works, sourceCollections: row.source_collections, missingWorks: row.missing_works,
    latestSourceAt: row.latest_source_at,
    pendingSupplementalTitles: JSON.parse(row.supplemental_titles_json) as string[],
    sourceState: { metadataAccepted: row.source_works > 0, deliveryReady: row.usable_delivery > 0,
      deliveryEvidence: row.verified_delivery ? 'verified' : row.usable_delivery ? 'historical' : 'missing',
      deliveryMode:row.direct_share?'direct-share':row.usable_delivery?'owned-folder':'missing',
      missing: !row.source_works ? ['尚无有效 Costuan 作品来源'] : row.usable_delivery ? [] : ['百度原分享或已有网盘来源尚未核验，缺少可用来源'] },
    metadataTask: row.metadata_task_id === null ? null : { id: row.metadata_task_id, status: row.metadata_status!,
      attemptCount: row.metadata_attempt_count!, claimedBy: row.metadata_claimed_by, claimedAt: row.metadata_claimed_at,
      completedAt: row.metadata_completed_at, lastError: row.metadata_last_error, updatedAt: row.metadata_updated_at! } };
}

function summary<T extends string>(statuses: readonly T[], rows: Array<{ status: string; count: number }>): Record<T, number> & { total: number } {
  const result = Object.fromEntries(statuses.map(status => [status, 0])) as Record<T, number> & { total: number };
  result.total = 0;
  for (const row of rows) {
    // Preserve future statuses as named counts rather than silently dropping jobs.
    (result as Record<string, number>)[row.status] = row.count;
    result.total += row.count;
  }
  return result;
}

/** Shared by authenticated admin and bridge routes. All methods are reads only. */
export class CreatorSyncQueryService {
  constructor(private readonly database: DatabaseSync = databaseManager.connection) {}

  private read<T>(operation: () => T): T {
    this.database.exec('SAVEPOINT creator_sync_read');
    try { const result = operation(); this.database.exec('RELEASE creator_sync_read'); return result; }
    catch (error) { this.database.exec('ROLLBACK TO creator_sync_read; RELEASE creator_sync_read'); throw error; }
  }

  private filteredRoster(options: CreatorSyncFilters, scopedCreatorId?: number): RosterRow[] {
    validateFilters(options);
    // Compute indexed source coverage once inside this request's read snapshot.
    // Reuse only the small creator aggregate, never a persistent media/version
    // cache. Later requests always re-evaluate the full acceptance evidence.
    const ctes = buildCohortCtesSql(scopedCreatorId);
    const rows = this.database.prepare(`WITH ${ctes.sql} SELECT * FROM roster`).all(...ctes.values) as RosterRow[];
    if (rows.length === 0) return [];

    let queryMatchedCreatorIds: Set<number> | null = null;
    if (options.q?.trim()) {
      const escaped = (value: string) => `%${value.replace(/[\\%_]/g, '\\$&')}%`;
      const plain = escaped(options.q.normalize('NFKC').trim());
      const normalized = normalizeCreatorIdentity(options.q);
      const queryParams: Array<string | number> = [];
      let scopeSql = '';
      if (scopedCreatorId !== undefined) {
        scopeSql = 'c.id=? AND ';
        queryParams.push(scopedCreatorId);
      }
      queryParams.push(plain, plain);
      if (normalized) queryParams.push(escaped(normalized), escaped(normalized));
      const matched = this.database.prepare(
        `SELECT c.id FROM archive_catalog_creators c
         WHERE ${scopeSql}(c.canonical_name LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM archive_catalog_creator_aliases a
           WHERE a.creator_id=c.id AND a.alias LIKE ? ESCAPE '\\')${normalized ? ` OR c.normalized_name LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM archive_catalog_creator_aliases a WHERE a.creator_id=c.id AND a.normalized_alias LIKE ? ESCAPE '\\')` : ''})`
      ).all(...queryParams) as Array<{ id: number }>;
      queryMatchedCreatorIds = new Set(matched.map(row => row.id));
    }

    const enabled = options.enabled ?? 'enabled';
    return rows.filter((row) => {
      if (enabled !== 'all' && (row.is_active === 1) !== (enabled === 'enabled')) return false;
      if (options.preference && options.preference !== 'all') {
        if (options.preference === 'unset' ? row.preference !== null : row.preference !== options.preference) return false;
      }
      if (options.rating && options.rating !== 'all') {
        if (options.rating === 'unclassified' ? row.rating !== null : row.rating !== options.rating) return false;
      }
      if (options.local && options.local !== 'all') {
        if (options.local === 'present' ? row.local_works <= 0 : row.local_works !== 0) return false;
      }
      if (options.source && options.source !== 'all') {
        if (options.source === 'present' ? row.source_works <= 0 : row.source_works !== 0) return false;
      }
      if (queryMatchedCreatorIds && !queryMatchedCreatorIds.has(row.creator_id)) return false;
      return true;
    });
  }

  roster(options: CreatorSyncPageOptions = {}): CreatorSyncPage<CreatorSyncRosterItem> {
    const { page, limit } = pageOptions(options);
    return this.read(() => {
      const cohortRows = this.filteredRoster(options);
      cohortRows.sort(compareRosterByPreferenceAndName);
      const offset = (page - 1) * limit;
      const slice = cohortRows.slice(offset, offset + limit);
      return { items: slice.map(rosterItem), total: cohortRows.length, page, limit, hasMore: page * limit < cohortRows.length, readAt: new Date().toISOString() };
    });
  }

  stats(options: CreatorSyncFilters = {}): CreatorSyncStats {
    return this.read(() => {
      const cohortRows = this.filteredRoster(options);
      let enabled = 0;
      let withLocal = 0;
      let withSource = 0;
      let source = 0;
      let local = 0;
      let matchedLocal = 0;
      let missing = 0;
      const creatorIds: number[] = [];
      for (const row of cohortRows) {
        creatorIds.push(row.creator_id);
        if (row.is_active) enabled += 1;
        if (row.local_works > 0) withLocal += 1;
        if (row.source_works > 0) withSource += 1;
        source += row.source_works;
        local += row.local_works;
        matchedLocal += row.matched_local_works;
        missing += row.missing_works;
      }
      const creatorIdsJson = JSON.stringify(creatorIds);
      const metadata = creatorIds.length === 0 ? [] : this.database.prepare(
        `SELECT tasks.status,COUNT(*) AS count FROM archive_catalog_metadata_tasks tasks
         WHERE tasks.source='costuan' AND tasks.creator_id IN (SELECT value FROM json_each(?)) GROUP BY tasks.status`
      ).all(creatorIdsJson) as Array<{ status: string; count: number }>;
      const download = creatorIds.length === 0 ? [] : this.database.prepare(
        `SELECT tasks.status,COUNT(*) AS count FROM archive_catalog_download_tasks tasks
         JOIN archive_catalog_source_works source ON source.id=tasks.source_work_id
         JOIN archive_catalog_works work ON work.id=source.work_id
         WHERE work.creator_id IN (SELECT value FROM json_each(?)) GROUP BY tasks.status`
      ).all(creatorIdsJson) as Array<{ status: string; count: number }>;
      const ingest = creatorIds.length === 0 ? [] : this.database.prepare(
        `SELECT jobs.status,COUNT(*) AS count FROM local_ingest_jobs jobs
         WHERE jobs.creator_id IN (SELECT value FROM json_each(?)) GROUP BY jobs.status`
      ).all(creatorIdsJson) as Array<{ status: string; count: number }>;
      const unlinked = this.database.prepare(`SELECT COUNT(*) AS total,COALESCE(SUM(local_works),0) AS localWorks FROM
        (SELECT folders.id,COUNT(local.id) AS local_works FROM archive_catalog_local_creator_folders folders
          LEFT JOIN archive_catalog_local_works local ON local.local_creator_folder_id=folders.id AND local.is_active=1
          WHERE folders.is_active=1 AND folders.creator_id IS NULL GROUP BY folders.id)`).get() as { total: number; localWorks: number };
      return { readAt: new Date().toISOString(), creators: { total: cohortRows.length, enabled,
        disabled: cohortRows.length - enabled, withLocal, withSource },
        works: { source, local, matchedLocal, unresolvedLocal: local - matchedLocal, missing },
        execution: { metadata: summary(METADATA_STATUSES, metadata), download: summary(DOWNLOAD_STATUSES, download), ingest: summary(INGEST_STATUSES, ingest) },
        unlinkedLocalFolders: { ...unlinked, scope: 'all-unlinked' } };
    });
  }

  /** Stage 1 is the canonical source/task union; a historical source never creates a task. */
  metadataCreators(options: CreatorSyncMetadataOptions = {}): CreatorSyncMetadataPage {
    const { page, limit } = pageOptions(options);
    if (options.status !== undefined && options.status !== 'no_task' && !METADATA_STATUSES.includes(options.status)) {
      throw new Error('来源检查任务状态无效。');
    }
    return this.read(() => {
      const cohortRows = this.filteredRoster(options);
      const scopedRows = cohortRows.filter((row) => {
        if (row.source_works <= 0 && row.metadata_task_id === null) return false;
        if (options.status === 'no_task') return row.metadata_task_id === null;
        if (options.status) return row.metadata_status === options.status;
        return true;
      });
      let sourceCreators = 0;
      let sourceCollections = 0;
      const taskStatusCounts = new Map<string, number>();
      for (const row of scopedRows) {
        if (row.source_works > 0) sourceCreators += 1;
        sourceCollections += row.source_collections;
        if (row.metadata_task_id !== null && row.metadata_status !== null) {
          taskStatusCounts.set(row.metadata_status, (taskStatusCounts.get(row.metadata_status) ?? 0) + 1);
        }
      }
      const tasks = summary(METADATA_STATUSES, [...taskStatusCounts].map(([status, count]) => ({ status, count })));
      scopedRows.sort(compareRosterByPreferenceAndName);
      const offset = (page - 1) * limit;
      const slice = scopedRows.slice(offset, offset + limit);
      return { items: slice.map(rosterItem), total: scopedRows.length, page, limit, hasMore: page * limit < scopedRows.length,
        readAt: new Date().toISOString(), summary: { sourceCreators,
          sourceCollections, taskTotal: tasks.total, tasks } };
    });
  }

  downloadCreators(options: CreatorSyncDownloadCreatorOptions = {}): CreatorSyncPage<CreatorSyncDownloadCreator> & { summary: ArchiveDownloadTaskSummary; taskTotal: number } {
    if (options.sort !== undefined && options.sort !== 'recent' && options.sort !== 'name') throw new Error('博主排序无效。');
    if (options.status !== undefined && !DOWNLOAD_STATUSES.includes(options.status)) throw new Error('暂存任务状态无效。');
    const { page, limit } = pageOptions(options);
    return this.read(() => {
      const cohortRows = this.filteredRoster(options);
      const cohortById = new Map<number, RosterRow>(cohortRows.map(row => [row.creator_id, row]));
      if (cohortRows.length === 0) {
        const emptySummary = summary(DOWNLOAD_STATUSES, []);
        return { items: [], total: 0, page, limit, hasMore: false, readAt: new Date().toISOString(), summary: emptySummary, taskTotal: 0 };
      }

      const cohortIdsJson = JSON.stringify(cohortRows.map(row => row.creator_id));
      const statusClause = options.status !== undefined ? ' AND tasks.status=?' : '';
      const taskParams = options.status !== undefined ? [cohortIdsJson, options.status] : [cohortIdsJson];

      // Single pass over task_scope computing status counts AND acceptance evidence together.
      const combinedRows = this.database.prepare(
        `WITH scoped_tasks AS (
           SELECT work.creator_id, tasks.status,
             ${fulfillmentValidSql('source')} AS local_satisfied,
             ${acquisitionHeldSql('source')} AS acquisition_held
           FROM archive_catalog_download_tasks tasks
           JOIN archive_catalog_source_works source ON source.id=tasks.source_work_id
           JOIN archive_catalog_works work ON work.id=source.work_id
           WHERE work.creator_id IN (SELECT value FROM json_each(?))${statusClause}
         )
         SELECT creator_id, status, COUNT(*) AS count,
           SUM(local_satisfied) AS satisfied,
           SUM(CASE WHEN acquisition_held AND NOT local_satisfied THEN 1 ELSE 0 END) AS review
         FROM scoped_tasks
         GROUP BY creator_id, status`
      ).all(...taskParams) as Array<{ creator_id: number; status: ArchiveDownloadTaskStatus; count: number; satisfied: number; review: number }>;

      const byCreator = new Map<number, Array<{ status: string; count: number }>>();
      const totals = new Map<string, number>();
      const acceptance = new Map<number, { satisfied: number; review: number }>();
      for (const row of combinedRows) {
        const statuses = byCreator.get(row.creator_id) ?? [];
        statuses.push({ status: row.status, count: row.count });
        byCreator.set(row.creator_id, statuses);
        totals.set(row.status, (totals.get(row.status) ?? 0) + row.count);
        const acc = acceptance.get(row.creator_id) ?? { satisfied: 0, review: 0 };
        acc.satisfied += row.satisfied;
        acc.review += row.review;
        acceptance.set(row.creator_id, acc);
      }
      const completeSummary = summary(DOWNLOAD_STATUSES, [...totals].map(([status, count]) => ({ status, count })));
      if (byCreator.size === 0) {
        return { items: [], total: 0, page, limit, hasMore: false, readAt: new Date().toISOString(), summary: completeSummary, taskTotal: 0 };
      }

      const activeCreatorIds = [...byCreator.keys()];
      let orderedRows: Array<Pick<RosterRow, 'creator_id' | 'creator_name' | 'preference' | 'rating' | 'is_active'>>;
      if (options.sort === 'name') {
        orderedRows = activeCreatorIds
          .map(id => cohortById.get(id)!)
          .sort(compareRosterByPreferenceAndName)
          .slice((page - 1) * limit, page * limit);
      } else {
        const activeCohortSubset = activeCreatorIds.map(id => {
          const r = cohortById.get(id)!;
          return {
            creator_id: r.creator_id,
            creator_name: r.creator_name,
            preference: r.preference,
            rating: r.rating,
            is_active: r.is_active,
            latest_source_at: r.latest_source_at,
            metadata_task_id: r.metadata_task_id,
            metadata_status: r.metadata_status,
            metadata_attempt_count: r.metadata_attempt_count,
            metadata_claimed_at: r.metadata_claimed_at,
            metadata_completed_at: r.metadata_completed_at,
            metadata_updated_at: r.metadata_updated_at
          };
        });
        const subsetJson = JSON.stringify(activeCohortSubset);
        const activeIdsJson = JSON.stringify(activeCreatorIds);
        // These are read-side evidence, not new execution timestamps. Stage3 may
        // overwrite download updated/completed_at and clear claimed_at. Retained
        // staging evidence survives those changes; historical staged rows still
        // use their current timestamp until their next write preserves it.
        // Older ingested rows without evidence fall back to source observation.
        // Activity is creator-wide even when the displayed tasks are status-filtered.
        orderedRows = this.database.prepare(
          `WITH active_cohort AS MATERIALIZED (
             SELECT
               json_extract(row.value,'$.creator_id') AS creator_id,
               json_extract(row.value,'$.creator_name') AS creator_name,
               json_extract(row.value,'$.preference') AS preference,
               json_extract(row.value,'$.rating') AS rating,
               json_extract(row.value,'$.is_active') AS is_active,
               json_extract(row.value,'$.latest_source_at') AS latest_source_at,
               json_extract(row.value,'$.metadata_task_id') AS metadata_task_id,
               json_extract(row.value,'$.metadata_status') AS metadata_status,
               json_extract(row.value,'$.metadata_attempt_count') AS metadata_attempt_count,
               json_extract(row.value,'$.metadata_claimed_at') AS metadata_claimed_at,
               json_extract(row.value,'$.metadata_completed_at') AS metadata_completed_at,
               json_extract(row.value,'$.metadata_updated_at') AS metadata_updated_at
             FROM json_each(?) row
           ), activity_tasks AS MATERIALIZED (
             SELECT tasks.*,work.creator_id,julianday(staging.value) AS staged_event FROM archive_catalog_download_tasks tasks
             JOIN archive_catalog_source_works source ON source.id=tasks.source_work_id
             JOIN archive_catalog_works work ON work.id=source.work_id
             LEFT JOIN app_settings staging ON staging.key='${DOWNLOAD_STAGED_AT_PREFIX}'||tasks.id
             WHERE work.creator_id IN (SELECT value FROM json_each(?))
           ), check_context AS (
             SELECT cohort.*,CASE WHEN json_valid(context.value) THEN context.value ELSE '{}' END AS context_json
             FROM active_cohort cohort LEFT JOIN app_settings context ON context.key='archive.metadata-task.context.'||cohort.metadata_task_id
           ), check_history AS (
             SELECT checks.creator_id,CASE WHEN history.type='object' THEN history.value ELSE '{}' END AS entry
             FROM check_context checks,json_each(CASE WHEN json_type(checks.context_json,'$.history')='array'
               THEN json_extract(checks.context_json,'$.history') ELSE '[]' END) history
           ), activity_events AS (
             SELECT creator_id,julianday(metadata_claimed_at) AS event_time FROM check_context
               WHERE metadata_status='claimed'
             UNION ALL
             SELECT creator_id,julianday(CASE WHEN metadata_status='failed' THEN metadata_updated_at ELSE metadata_completed_at END) FROM check_context
               WHERE metadata_attempt_count>0 AND (metadata_status IN ('failed','not_found')
                 OR (metadata_status='completed' AND json_type(context_json,'$.receipt')='object'))
             UNION ALL
             SELECT creator_id,julianday(json_extract(entry,'$.completedAt')) FROM check_history
               WHERE json_extract(entry,'$.attemptCount')>0
                 AND (json_extract(entry,'$.status') IN ('failed','not_found')
                   OR (json_extract(entry,'$.status')='completed' AND json_type(entry,'$.receipt')='object'))
             UNION ALL
             SELECT creator_id,julianday(claimed_at) FROM activity_tasks
             UNION ALL
             SELECT creator_id,COALESCE(staged_event,CASE WHEN status='staged' THEN julianday(updated_at) END) FROM activity_tasks
           ), activity_times AS (
             SELECT creator_id,MAX(event_time) AS latest_event FROM activity_events GROUP BY creator_id
           ), ordered_creators AS (
             SELECT cohort.*,COALESCE(activity_times.latest_event,julianday(cohort.latest_source_at)) AS last_activity,
               CASE WHEN cohort.metadata_status='claimed' OR EXISTS (SELECT 1 FROM activity_tasks tasks
                 WHERE tasks.creator_id=cohort.creator_id AND tasks.status IN ('claimed','downloading')) THEN 1 ELSE 0 END AS active
             FROM active_cohort cohort LEFT JOIN activity_times ON activity_times.creator_id=cohort.creator_id
           )
           SELECT creator_id,creator_name,preference,rating,is_active FROM ordered_creators
           ORDER BY active DESC,last_activity DESC,creator_name COLLATE NOCASE,creator_id LIMIT ? OFFSET ?`
        ).all(subsetJson, activeIdsJson, limit, (page - 1) * limit) as Array<Pick<RosterRow, 'creator_id' | 'creator_name' | 'preference' | 'rating' | 'is_active'>>;
      }

      const items = orderedRows.map(row => {
        const counts = summary(DOWNLOAD_STATUSES, byCreator.get(row.creator_id)!);
        return { creatorId: row.creator_id, creatorName: row.creator_name, preference: row.preference, rating: row.rating,
          isActive: !!row.is_active, total: counts.total, summary: counts,
          localSatisfied:acceptance.get(row.creator_id)?.satisfied??0,acquisitionReviewRequired:acceptance.get(row.creator_id)?.review??0 };
      });
      return { items, total: byCreator.size, page, limit, hasMore: page * limit < byCreator.size,
        readAt: new Date().toISOString(), summary: completeSummary, taskTotal: completeSummary.total };
    });
  }

  downloadTaskPage(options: CreatorSyncDownloadOptions & { creatorId: number }): CreatorSyncPage<ArchiveDownloadTask> & { summary: ArchiveDownloadTaskSummary } {
    if (!options || !Number.isSafeInteger(options.creatorId) || options.creatorId <= 0) throw new Error('任务明细必须指定有效的规范 creatorId。');
    if (options.status !== undefined && !DOWNLOAD_STATUSES.includes(options.status)) throw new Error('暂存任务状态无效。');
    const { page, limit } = pageOptions(options);
    return this.read(() => {
      validateFilters(options);
      const creator = this.database.prepare('SELECT id FROM archive_catalog_creators WHERE id=?').get(options.creatorId);
      if (!creator) throw new RequestInputError('规范博主不存在，不能将查询失败显示为 0 条。', 'CREATOR_SCOPE_NOT_FOUND');

      const matchedCohort = this.filteredRoster(options, options.creatorId);
      if (matchedCohort.length === 0) {
        const emptySummary = summary(DOWNLOAD_STATUSES, []);
        return { items: [], summary: emptySummary, total: 0, page, limit, hasMore: false, readAt: new Date().toISOString() };
      }

      const conditions = ['work.creator_id=?'];
      const scopeValues: Array<string | number> = [options.creatorId];
      if (options.status !== undefined) {
        conditions.push('tasks.status=?');
        scopeValues.push(options.status);
      }
      const taskScopeSql = `WITH task_scope AS (SELECT tasks.*,work.creator_id,${fulfillmentValidSql('source')} AS local_satisfied,${acquisitionHeldSql('source')} AS acquisition_held FROM archive_catalog_download_tasks tasks
        JOIN archive_catalog_source_works source ON source.id=tasks.source_work_id
        JOIN archive_catalog_works work ON work.id=source.work_id
        WHERE ${conditions.join(' AND ')})`;

      const counts = summary(DOWNLOAD_STATUSES, this.database.prepare(`${taskScopeSql} SELECT status,COUNT(*) AS count FROM task_scope GROUP BY status`)
        .all(...scopeValues) as Array<{ status: string; count: number }>);
      const items = this.database.prepare(`${taskScopeSql}, deliveries_ranked AS (
        SELECT deliveries.*,ROW_NUMBER() OVER (PARTITION BY collection_id,provider ORDER BY last_seen_at DESC,id DESC) AS ranking
        FROM archive_catalog_deliveries deliveries
        WHERE collection_id IN (SELECT source.collection_id FROM task_scope tasks JOIN archive_catalog_source_works source ON source.id=tasks.source_work_id)
      ) SELECT tasks.id,tasks.creator_id AS creatorId,creators.canonical_name AS creatorName,creators.preference,creators.effective_rating AS rating,
        source.work_id AS workId,source.id AS sourceWorkId,source.collection_id AS collectionId,source.source,
        collections.source_collection_id AS sourceCollectionId,source.source_order AS sourceOrder,source.source_order_label AS sourceOrderLabel,
        source.source_title AS title,tasks.provider,COALESCE(deliveries.source_folder_name,'') AS sourceFolderName,
        COALESCE(deliveries.destination_path,'') AS destinationPath,tasks.target_root AS targetRoot,
        CASE WHEN ${directShareDeliverySql('deliveries')} THEN 'direct-share' ELSE 'owned-folder' END AS sourceMode,
        CASE WHEN ${directShareDeliverySql('deliveries')} THEN json_extract(deliveries.metadata_json,'$.shareUrl') ELSE NULL END AS sourceShareUrl,
        tasks.target_relative_directory AS targetRelativeDirectory,tasks.target_filename AS targetFilename,tasks.status,
        tasks.claimed_by AS claimedBy,tasks.claimed_at AS claimedAt,tasks.started_at AS startedAt,tasks.completed_at AS completedAt,
        tasks.download_id AS downloadId,tasks.attempt_count AS attemptCount,tasks.last_error AS lastError,
        tasks.created_at AS createdAt,tasks.updated_at AS updatedAt,
        CASE WHEN tasks.local_satisfied THEN 'local_satisfied' WHEN tasks.acquisition_held THEN 'review_required' ELSE 'required' END AS acquisitionState,
        CASE WHEN tasks.local_satisfied THEN '本地已有资源满足，无需继续获取；下载执行历史保留。' WHEN tasks.acquisition_held THEN '接受决定需复核，不自动重新获取。' END AS acquisitionExplanation
      FROM task_scope tasks JOIN archive_catalog_source_works source ON source.id=tasks.source_work_id
      JOIN archive_catalog_collections collections ON collections.id=source.collection_id
      JOIN archive_catalog_creators creators ON creators.id=tasks.creator_id
      LEFT JOIN deliveries_ranked deliveries ON deliveries.collection_id=source.collection_id AND deliveries.provider=tasks.provider AND deliveries.ranking=1
      ORDER BY CASE tasks.status WHEN 'pending' THEN 0 WHEN 'failed' THEN 1 WHEN 'claimed' THEN 2 WHEN 'staged' THEN 3
        WHEN 'downloading' THEN 4 WHEN 'downloaded' THEN 5 WHEN 'ingested' THEN 6 ELSE 7 END,source.source_order,tasks.id LIMIT ? OFFSET ?`)
        .all(...scopeValues, limit, (page - 1) * limit) as ArchiveDownloadTask[];
      return { items, summary: counts, total: counts.total, page, limit, hasMore: page * limit < counts.total, readAt: new Date().toISOString() };
    });
  }
}
