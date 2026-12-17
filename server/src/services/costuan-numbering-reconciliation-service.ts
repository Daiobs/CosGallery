import type { DatabaseSync } from 'node:sqlite';

import { sanitizeArchiveDirectoryName } from './archive-download-task-service.js';
import { invalidateGalleryStatisticsCache } from './gallery-statistics-cache.js';
import { preserveDownloadStagedAt } from './archive-download-activity.js';
import {
  localWorkHasAnyLinkedPostSql,
  localWorkHasUsableIndexedMediaSql
} from './archive-local-fulfillment-service.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import { WorkIdentityService } from './work-identity-service.js';
import { parseWorkTitle } from '../utils/work-title.js';
import { isWorkTitleCandidate } from '../utils/work-title-candidate.js';
import {
  areCostuanTitlesCompatible,
  mergeCostuanDirectoryWorks,
  parseCostuanNumbering,
  type CostuanNumberingScheme
} from './costuan-numbering-service.js';

type CollectionRow = {
  collection_id: number;
  creator_id: number;
  creator_name: string;
  source_collection_id: string;
  raw_directory_text: string;
  metadata_json: string | null;
};

type SourceWorkRow = {
  id: number;
  work_id: number;
  collection_id: number;
  source_work_id: string;
  source_order: number | null;
  source_order_label: string | null;
  source_title: string;
  raw_title: string | null;
  media_summary: string | null;
  metadata_json: string | null;
  is_active: number;
};

type LocalWorkRow = {
  id: number;
  creator_id: number;
  creator_name: string;
  folder_name: string;
  relative_path: string;
  work_id: number | null;
  post_id: number | null;
  image_count: number;
  video_count: number;
  match_status: string;
  identity_policy: string;
  provenance_json: string | null;
  folder_match_status: string;
  has_any_linked_post: number;
  has_usable_indexed_media: number;
  linked_source_work_id: number | null;
};

type ParsedWork = {
  order?: number;
  sourceOrder: string;
  sourceOrderRaw?: string;
  sourceOrderScheme?: CostuanNumberingScheme;
  sourceOrderKey?: string;
  label: string;
  rawTitle?: string;
  mediaSummary?: string;
  declaredImageCount?: number | null;
  declaredVideoCount?: number | null;
  declaredSize?: string | null;
  [key: string]: unknown;
};

type SimulatedSourceWork = {
  stableId: string;
  databaseId: number | null;
  workId: number | null;
  creatorId: number;
  creatorName: string;
  collectionId: number;
  sourceCollectionId: string;
  sourceWorkId: string;
  numberingKey: string;
  scheme: CostuanNumberingScheme;
  order: number | null;
  sourceOrderLabel: string;
  title: string;
  rawTitle: string | null;
  mediaSummary: string | null;
  metadataJson: string;
};

export type CostuanNumberingReconciliationOptions = {
  creatorNames?: string[];
};

export type CostuanNumberingReconciliationPlan = {
  generatedAt: string;
  creatorNames: string[];
  summary: {
    collections: number;
    parsedSourceWorks: number;
    sourceWorksToAdd: number;
    sourceWorksToUpdate: number;
    localLinksToCreate: number;
    preservedLocalLinks: number;
    numberingConflicts: number;
    titleConflicts: number;
    unresolvedLocalWorks: number;
    missingWorksBefore: number;
    missingWorksAfter: number;
    downloadTasksToIngest: number;
    downloadTasksToCreate: number;
    downloadTasksSkipped: number;
    writeGuardIssues?: number;
    preservedManualTitles?: number;
    blockingIssues: number;
  };
  collections: Array<{
    creatorName: string;
    collectionId: number;
    sourceCollectionId: string;
    parsedWorks: number;
    existingActiveWorks: number;
  }>;
  sourceWorksToAdd: Array<{
    creatorName: string;
    collectionId: number;
    sourceWorkId: string;
    numberingKey: string;
    title: string;
  }>;
  sourceWorksToUpdate: Array<{
    creatorName: string;
    collectionId: number;
    sourceWorkDatabaseId: number;
    sourceWorkId: string;
    numberingKey: string;
    title: string;
  }>;
  localLinksToCreate: Array<{
    creatorName: string;
    localWorkId: number;
    localFolder: string;
    collectionId: number;
    sourceWorkId: string;
    numberingKey: string;
    title: string;
    order: number | null;
    matchMethod: 'shared-exact-title-with-source-numbering' | 'shared-exact-title';
  }>;
  numberingConflicts: Array<{
    creatorName: string;
    numberingKey: string;
    sourceWorkIds: string[];
    localFolder?: string;
  }>;
  titleConflicts: Array<{
    creatorName: string;
    localWorkId: number;
    localFolder: string;
    numberingKey: string;
    candidates: Array<{ sourceWorkId: string; title: string }>;
  }>;
  unresolvedLocalWorks: Array<{
    creatorName: string;
    localWorkId: number;
    localFolder: string;
    numberingKey: string | null;
    reason: string;
  }>;
  downloadTasksToIngest: Array<{ taskId: number; creatorName: string; sourceWorkId: string }>;
  downloadTasksToCreate: Array<{
    creatorName: string;
    collectionId: number;
    sourceWorkId: string;
    numberingKey: string;
    targetRoot: string;
    targetRelativeDirectory: string;
    targetFilename: string;
  }>;
  downloadTasksSkipped: Array<{
    creatorName: string;
    sourceWorkId: string;
    numberingKey: string;
    reason: string;
  }>;
  writeGuardIssues?: Array<{
    creatorName: string;
    kind: 'source_work_update' | 'source_work_add' | 'local_link' | 'download_task';
    sourceWorkId?: string;
    localWorkId?: number;
    taskId?: number;
    reason: string;
  }>;
  collectionMetadataUpdates: Array<{ collectionId: number; metadataJson: string }>;
};

export type CostuanNumberingReconciliationApplyResult = {
  applied: {
    sourceWorksAdded: number;
    sourceWorksUpdated: number;
    localLinksCreated: number;
    downloadTasksIngested: number;
    downloadTasksCreated: number;
  };
  before: CostuanNumberingReconciliationPlan;
  after: CostuanNumberingReconciliationPlan;
};

function parseJsonObject(value: string | null): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function parseMetadataWorks(metadata: Record<string, unknown>): ParsedWork[] {
  return Array.isArray(metadata.works)
    ? metadata.works.filter((work): work is ParsedWork => Boolean(
      work && typeof work === 'object'
      && typeof (work as ParsedWork).sourceOrder === 'string'
      && typeof (work as ParsedWork).label === 'string'
    ))
    : [];
}

function sameNullable(left: unknown, right: unknown): boolean {
  return (left ?? null) === (right ?? null);
}

function sourceNeedsUpdate(existing: SourceWorkRow, candidate: SimulatedSourceWork): boolean {
  return existing.is_active !== 1
    || existing.source_work_id !== candidate.sourceWorkId
    || !sameNullable(existing.source_order, candidate.order)
    || !sameNullable(existing.source_order_label, candidate.sourceOrderLabel)
    || existing.source_title !== candidate.title
    || !sameNullable(existing.raw_title, candidate.rawTitle)
    || !sameNullable(existing.media_summary, candidate.mediaSummary)
    || existing.metadata_json !== candidate.metadataJson;
}

function existingSourceNumberingKey(source: SourceWorkRow): string | null {
  const metadata = parseJsonObject(source.metadata_json);
  if (typeof metadata.sourceOrderKey === 'string' && metadata.sourceOrderKey.trim()) {
    return metadata.sourceOrderKey.trim();
  }
  return parseCostuanNumbering(source.source_order_label ?? source.source_work_id)?.key ?? null;
}

function creatorFilterSql(creatorNames: string[]): { sql: string; parameters: string[] } {
  const names = [...new Set(creatorNames.map((name) => name.trim()).filter(Boolean))];
  return names.length === 0
    ? { sql: '', parameters: [] }
    : { sql: `AND creators.canonical_name IN (${names.map(() => '?').join(', ')})`, parameters: names };
}

export class CostuanNumberingReconciliationService {
  constructor(private readonly database: DatabaseSync) {}

  plan(options: CostuanNumberingReconciliationOptions = {}): CostuanNumberingReconciliationPlan {
    const filter = creatorFilterSql(options.creatorNames ?? []);
    const collections = this.database.prepare(
      `SELECT collections.id AS collection_id,
              collections.creator_id,
              creators.canonical_name AS creator_name,
              collections.source_collection_id,
              collections.raw_directory_text,
              collections.metadata_json
       FROM archive_catalog_collections collections
       JOIN archive_catalog_creators creators ON creators.id = collections.creator_id
       WHERE collections.source = 'costuan'
         AND collections.is_active = 1
         AND TRIM(COALESCE(collections.raw_directory_text, '')) <> ''
         ${filter.sql}
       ORDER BY creators.id, collections.id`
    ).all(...filter.parameters) as CollectionRow[];

    const existingSourceRows = this.database.prepare(
      `SELECT source_works.id, source_works.work_id, source_works.collection_id,
              source_works.source_work_id, source_works.source_order,
              source_works.source_order_label, source_works.source_title,
              source_works.raw_title, source_works.media_summary,
              source_works.metadata_json, source_works.is_active
       FROM archive_catalog_source_works source_works
       WHERE source_works.source = 'costuan'`
    ).all() as SourceWorkRow[];
    const existingByCollectionAndId = new Map(
      existingSourceRows.map((row) => [`${row.collection_id}:${row.source_work_id}`, row])
    );
    const existingByCollectionAndNumbering = new Map<string, SourceWorkRow[]>();
    for (const row of existingSourceRows) {
      const numberingKey = existingSourceNumberingKey(row);
      if (!numberingKey) continue;
      const key = `${row.collection_id}:${numberingKey}`;
      const values = existingByCollectionAndNumbering.get(key) ?? [];
      values.push(row);
      existingByCollectionAndNumbering.set(key, values);
    }

    const sourceWorksToAdd: CostuanNumberingReconciliationPlan['sourceWorksToAdd'] = [];
    const sourceWorksToUpdate: CostuanNumberingReconciliationPlan['sourceWorksToUpdate'] = [];
    const collectionMetadataUpdates: CostuanNumberingReconciliationPlan['collectionMetadataUpdates'] = [];
    const existingSourceNumberingConflicts: CostuanNumberingReconciliationPlan['numberingConflicts'] = [];
    const writeGuardIssues: NonNullable<CostuanNumberingReconciliationPlan['writeGuardIssues']> = [];
    const reviewReuseLocalWorkIds = new Set<number>();
    const reviewReuseSourceKeys = new Set<string>();
    const reviewReuseNumberingKeys = new Set<string>();
    let preservedManualTitles = 0;
    const simulated: SimulatedSourceWork[] = [];
    const collectionSummaries: CostuanNumberingReconciliationPlan['collections'] = [];

    const hasFulfillmentsTable = tableExists(this.database, 'archive_catalog_local_fulfillments');
    const hasDecisionsTable = tableExists(this.database, 'archive_catalog_work_decisions');
    const hasBindingsTable = tableExists(this.database, 'archive_catalog_source_bindings');
    const hasRemovalsTable = tableExists(this.database, 'work_removals');
    const hasIngestJobsTable = tableExists(this.database, 'local_ingest_jobs');

    const workTitlePolicyById = new Map<number, { displayTitle: string; titlePolicy: string; primaryLocalWorkId: number | null }>();
    for (const row of this.database
      .prepare('SELECT id, display_title, title_policy, primary_local_work_id FROM archive_catalog_works')
      .all() as Array<{ id: number; display_title: string; title_policy: string; primary_local_work_id: number | null }>) {
      workTitlePolicyById.set(Number(row.id), {
        displayTitle: row.display_title,
        titlePolicy: row.title_policy,
        primaryLocalWorkId: row.primary_local_work_id
      });
    }
    const removedWorkIds = new Set<number>(
      hasRemovalsTable
        ? (this.database.prepare('SELECT work_id FROM work_removals').all() as Array<{ work_id: number }>).map((r) => Number(r.work_id))
        : []
    );
    const fulfillmentHeldSourceIds = new Set<number>(
      hasFulfillmentsTable
        ? (this.database
            .prepare('SELECT DISTINCT source_work_id FROM archive_catalog_local_fulfillments')
            .all() as Array<{ source_work_id: number }>).map((r) => Number(r.source_work_id))
        : []
    );
    const decisionHeldSourceIds = new Set<number>(
      hasDecisionsTable
        ? (this.database
            .prepare('SELECT DISTINCT source_work_id FROM archive_catalog_work_decisions WHERE source_work_id IS NOT NULL')
            .all() as Array<{ source_work_id: number }>).map((r) => Number(r.source_work_id))
        : []
    );
    const decisionHeldWorkIds = new Set<number>(
      hasDecisionsTable
        ? (this.database
            .prepare('SELECT DISTINCT work_id FROM archive_catalog_work_decisions WHERE work_id IS NOT NULL')
            .all() as Array<{ work_id: number }>).map((r) => Number(r.work_id))
        : []
    );
    const decisionHeldLocalWorkIds = new Set<number>(
      hasDecisionsTable
        ? (this.database
            .prepare('SELECT DISTINCT local_work_id FROM archive_catalog_work_decisions WHERE local_work_id IS NOT NULL')
            .all() as Array<{ local_work_id: number }>).map((r) => Number(r.local_work_id))
        : []
    );
    const bindingKeys = new Set<string>(
      hasBindingsTable
        ? (this.database
            .prepare('SELECT collection_id, source_work_id FROM archive_catalog_source_bindings')
            .all() as Array<{ collection_id: number; source_work_id: string }>).map(
            (r) => `${r.collection_id}:${r.source_work_id}`
          )
        : []
    );
    const activeIngestSourceWorkIds = new Set<number>(
      hasIngestJobsTable
        ? (this.database
            .prepare(
              `SELECT DISTINCT source_work_id
               FROM local_ingest_jobs
               WHERE source_work_id IS NOT NULL
                 AND (status IN ('queued', 'running', 'reconciling', 'awaiting_review') OR claim_token IS NOT NULL)`
            )
            .all() as Array<{ source_work_id: number }>).map((r) => Number(r.source_work_id))
        : []
    );
    const sourceIds = existingSourceRows.map((row) => row.id);
    const existingTasks = sourceIds.length === 0
      ? []
      : this.database.prepare(
        `SELECT id, source_work_id, status, claimed_by, claimed_at
         FROM archive_catalog_download_tasks
         WHERE source_work_id IN (${sourceIds.map(() => '?').join(', ')})`
      ).all(...sourceIds) as Array<{
        id: number;
        source_work_id: number;
        status: string;
        claimed_by: string | null;
        claimed_at: string | null;
      }>;
    const taskBySourceDatabaseId = new Map(existingTasks.map((task) => [task.source_work_id, task]));
    const activeClaimedTaskSourceIds = new Set<number>();
    for (const task of existingTasks) {
      if (
        task.status === 'claimed' ||
        task.status === 'downloading' ||
        task.status === 'downloaded' ||
        (task.status !== 'staged' && task.status !== 'ingested' && task.status !== 'cancelled' && (task.claimed_by !== null || task.claimed_at !== null))
      ) {
        activeClaimedTaskSourceIds.add(task.source_work_id);
      }
    }

    for (const collection of collections) {
      const metadata = parseJsonObject(collection.metadata_json);
      const localSourceReuse = Array.isArray(metadata.localSourceReuse)
        ? (metadata.localSourceReuse as Array<Record<string, unknown>>)
        : [];
      for (const entry of localSourceReuse) {
        if (entry && typeof entry === 'object' && entry.status === 'review') {
          if (typeof entry.localWorkId === 'number' && Number.isInteger(entry.localWorkId)) {
            reviewReuseLocalWorkIds.add(entry.localWorkId);
          }
          const reuseOrderKey =
            typeof entry.sourceOrder === 'string' && entry.sourceOrder.trim()
              ? entry.sourceOrder.trim()
              : typeof entry.sourceWorkId === 'string' && entry.sourceWorkId.trim()
                ? entry.sourceWorkId.trim()
                : '';
          if (reuseOrderKey) {
            reviewReuseSourceKeys.add(`${collection.collection_id}:${reuseOrderKey}`);
            const parsedReuseNum = parseCostuanNumbering(reuseOrderKey);
            if (parsedReuseNum?.key) {
              reviewReuseNumberingKeys.add(`${collection.collection_id}:${parsedReuseNum.key}`);
            }
          }
        }
      }
      const mergedWorks = mergeCostuanDirectoryWorks(
        parseMetadataWorks(metadata),
        collection.raw_directory_text
      ) as ParsedWork[];
      const updatedMetadataJson = JSON.stringify({ ...metadata, works: mergedWorks });
      if (updatedMetadataJson !== collection.metadata_json) {
        collectionMetadataUpdates.push({ collectionId: collection.collection_id, metadataJson: updatedMetadataJson });
      }
      const existingActiveWorks = existingSourceRows.filter(
        (row) => row.collection_id === collection.collection_id && row.is_active === 1
      ).length;
      collectionSummaries.push({
        creatorName: collection.creator_name,
        collectionId: collection.collection_id,
        sourceCollectionId: collection.source_collection_id,
        parsedWorks: mergedWorks.length,
        existingActiveWorks
      });

      for (const work of mergedWorks) {
        const numbering = parseCostuanNumbering(work.sourceOrder)
          ?? (work.rawTitle ? parseCostuanNumbering(work.rawTitle) : null);
        const numberingKey = work.sourceOrderKey ?? numbering?.key;
        const scheme = work.sourceOrderScheme ?? numbering?.scheme;
        if (!numberingKey || !scheme) continue;
        const sourceWorkId = work.sourceOrder;
        const exactExisting = existingByCollectionAndId.get(`${collection.collection_id}:${sourceWorkId}`);
        const numberingExisting = existingByCollectionAndNumbering.get(
          `${collection.collection_id}:${numberingKey}`
        ) ?? [];
        if (numberingExisting.length > 1) {
          existingSourceNumberingConflicts.push({
            creatorName: collection.creator_name,
            numberingKey,
            sourceWorkIds: numberingExisting.map((row) => row.source_work_id)
          });
        }
        const existing = exactExisting ?? (numberingExisting.length === 1 ? numberingExisting[0] : undefined);
        const candidate: SimulatedSourceWork = {
          stableId: `${collection.collection_id}:${sourceWorkId}`,
          databaseId: existing?.id ?? null,
          workId: existing?.work_id ?? null,
          creatorId: collection.creator_id,
          creatorName: collection.creator_name,
          collectionId: collection.collection_id,
          sourceCollectionId: collection.source_collection_id,
          sourceWorkId,
          numberingKey,
          scheme,
          order: work.order ?? numbering?.order ?? null,
          sourceOrderLabel: work.sourceOrder,
          title: work.label,
          rawTitle: work.rawTitle ?? null,
          mediaSummary: work.mediaSummary ?? null,
          metadataJson: JSON.stringify(work)
        };
        simulated.push(candidate);
        if (!existing) {
          if (bindingKeys.has(`${collection.collection_id}:${sourceWorkId}`)) {
            writeGuardIssues.push({
              creatorName: collection.creator_name,
              kind: 'source_work_add',
              sourceWorkId,
              reason: 'explicit-source-binding-exists-for-new-source-work'
            });
          } else if (
            reviewReuseSourceKeys.has(candidate.stableId) ||
            reviewReuseNumberingKeys.has(`${collection.collection_id}:${candidate.numberingKey}`)
          ) {
            writeGuardIssues.push({
              creatorName: collection.creator_name,
              kind: 'source_work_add',
              sourceWorkId,
              reason: 'source-under-review-blocks-source-add'
            });
          } else {
            sourceWorksToAdd.push({
              creatorName: collection.creator_name,
              collectionId: collection.collection_id,
              sourceWorkId,
              numberingKey,
              title: work.label
            });
          }
        } else if (sourceNeedsUpdate(existing, candidate)) {
          const workMeta = workTitlePolicyById.get(existing.work_id);
          if (removedWorkIds.has(existing.work_id)) {
            writeGuardIssues.push({
              creatorName: collection.creator_name,
              kind: 'source_work_update',
              sourceWorkId,
              reason: 'target-work-is-removed'
            });
          } else if (
            fulfillmentHeldSourceIds.has(existing.id) ||
            decisionHeldSourceIds.has(existing.id)
          ) {
            writeGuardIssues.push({
              creatorName: collection.creator_name,
              kind: 'source_work_update',
              sourceWorkId,
              reason: 'explicit-version-decision-blocks-source-overwrite'
            });
          } else if (
            reviewReuseSourceKeys.has(candidate.stableId) ||
            reviewReuseNumberingKeys.has(`${collection.collection_id}:${candidate.numberingKey}`)
          ) {
            writeGuardIssues.push({
              creatorName: collection.creator_name,
              kind: 'source_work_update',
              sourceWorkId,
              reason: 'source-under-review-blocks-source-overwrite'
            });
          } else if (activeIngestSourceWorkIds.has(existing.id)) {
            writeGuardIssues.push({
              creatorName: collection.creator_name,
              kind: 'source_work_update',
              sourceWorkId,
              reason: 'active-local-ingest-job-blocks-source-overwrite'
            });
          } else if (activeClaimedTaskSourceIds.has(existing.id)) {
            writeGuardIssues.push({
              creatorName: collection.creator_name,
              kind: 'source_work_update',
              sourceWorkId,
              reason: 'active-or-claimed-download-task-blocks-source-overwrite'
            });
          } else if (
            existing.source_work_id !== candidate.sourceWorkId &&
            bindingKeys.has(`${collection.collection_id}:${existing.source_work_id}`)
          ) {
            writeGuardIssues.push({
              creatorName: collection.creator_name,
              kind: 'source_work_update',
              sourceWorkId,
              reason: 'explicit-source-binding-blocks-source-id-rename'
            });
          } else {
            if (workMeta && workMeta.titlePolicy === 'manual' && workMeta.displayTitle !== candidate.title) {
              preservedManualTitles += 1;
            }
            sourceWorksToUpdate.push({
              creatorName: collection.creator_name,
              collectionId: collection.collection_id,
              sourceWorkDatabaseId: existing.id,
              sourceWorkId,
              numberingKey,
              title: work.label
            });
          }
        }
      }
    }

    const creatorIds = [...new Set(collections.map((collection) => collection.creator_id))];
    const hasLinkedPostSchema =
      tableExists(this.database, 'posts') &&
      tableExists(this.database, 'folders') &&
      tableHasColumn(this.database, 'folders', 'volume_id') &&
      tableHasColumn(this.database, 'archive_catalog_local_creator_folders', 'volume_id');
    const hasUsableIndexedMediaSchema =
      hasLinkedPostSchema &&
      tableExists(this.database, 'post_items') &&
      tableExists(this.database, 'images') &&
      tableExists(this.database, 'media_trash_entries');
    const linkedPostExpr = hasLinkedPostSchema
      ? `CASE WHEN ${localWorkHasAnyLinkedPostSql('local_works', 'local_folders')} THEN 1 ELSE 0 END`
      : '0';
    const usableIndexedExpr = hasUsableIndexedMediaSchema
      ? `CASE WHEN ${localWorkHasUsableIndexedMediaSql('local_works', 'local_folders')} THEN 1 ELSE 0 END`
      : '1';
    const localWorks = creatorIds.length === 0
      ? []
      : this.database.prepare(
        `SELECT local_works.id,
                local_folders.creator_id,
                creators.canonical_name AS creator_name,
                local_works.folder_name,
                local_works.relative_path,
                local_works.work_id,
                local_works.post_id,
                local_works.image_count,
                local_works.video_count,
                local_works.match_status,
                local_works.identity_policy,
                local_works.provenance_json,
                local_folders.match_status AS folder_match_status,
                ${linkedPostExpr} AS has_any_linked_post,
                ${usableIndexedExpr} AS has_usable_indexed_media,
                linked_source.id AS linked_source_work_id
         FROM archive_catalog_local_works local_works
         JOIN archive_catalog_local_creator_folders local_folders
           ON local_folders.id = local_works.local_creator_folder_id
         JOIN archive_catalog_creators creators ON creators.id = local_folders.creator_id
         LEFT JOIN archive_catalog_source_works linked_source
           ON linked_source.work_id = local_works.work_id
          AND linked_source.source = 'costuan'
          AND linked_source.is_active = 1
         WHERE local_works.is_active = 1
           AND local_folders.is_active = 1
           AND local_folders.creator_id IN (${creatorIds.map(() => '?').join(', ')})
         ORDER BY creators.id, local_works.id`
      ).all(...creatorIds) as LocalWorkRow[];

    const activeLocalCountByWorkId = new Map<number, number>();
    for (const row of localWorks) {
      if (row.work_id !== null) {
        activeLocalCountByWorkId.set(row.work_id, (activeLocalCountByWorkId.get(row.work_id) ?? 0) + 1);
      }
    }

    const numberingConflicts: CostuanNumberingReconciliationPlan['numberingConflicts'] = [
      ...existingSourceNumberingConflicts
    ];
    const namesByCreator = new Map<number, string[]>();
    for (const collection of collections) namesByCreator.set(collection.creator_id, [collection.creator_name]);
    if (creatorIds.length) {
      for (const alias of this.database.prepare(`SELECT creator_id,alias FROM archive_catalog_creator_aliases
        WHERE creator_id IN (${creatorIds.map(() => '?').join(',')})`).all(...creatorIds) as Array<{creator_id:number;alias:string}>) {
        namesByCreator.get(alias.creator_id)?.push(alias.alias);
      }
    }
    const byCreatorAndNumbering = new Map<string, SimulatedSourceWork[]>();
    const byCreatorAndTitle = new Map<string, SimulatedSourceWork[]>();
    for (const sourceWork of simulated) {
      const mapKey = `${sourceWork.creatorId}:${sourceWork.numberingKey}`;
      const values = byCreatorAndNumbering.get(mapKey) ?? [];
      values.push(sourceWork);
      byCreatorAndNumbering.set(mapKey, values);
      const titleKey = `${sourceWork.creatorId}:${parseWorkTitle(sourceWork.title, namesByCreator.get(sourceWork.creatorId)).exactKey}`;
      const titleValues = byCreatorAndTitle.get(titleKey) ?? [];
      titleValues.push(sourceWork);
      byCreatorAndTitle.set(titleKey, titleValues);
    }
    for (const values of byCreatorAndNumbering.values()) {
      if (values.length <= 1) continue;
      numberingConflicts.push({
        creatorName: values[0].creatorName,
        numberingKey: values[0].numberingKey,
        sourceWorkIds: values.map((value) => value.sourceWorkId)
      });
    }

    const localLinksToCreate: CostuanNumberingReconciliationPlan['localLinksToCreate'] = [];
    const titleConflicts: CostuanNumberingReconciliationPlan['titleConflicts'] = [];
    const unresolvedLocalWorks: CostuanNumberingReconciliationPlan['unresolvedLocalWorks'] = [];
    const claimedSourceStableIds = new Set<string>();
    const reviewSourceStableIds = new Set<string>();
    let preservedLocalLinks = 0;
    for (const localWork of localWorks) {
      if (localWork.linked_source_work_id !== null) {
        const linked = simulated.find((candidate) => candidate.databaseId === localWork.linked_source_work_id);
        if (linked) claimedSourceStableIds.add(linked.stableId);
        preservedLocalLinks += 1;
        continue;
      }
      if (localWork.work_id !== null) {
        unresolvedLocalWorks.push({
          creatorName: localWork.creator_name,
          localWorkId: localWork.id,
          localFolder: localWork.folder_name,
          numberingKey: parseCostuanNumbering(localWork.folder_name)?.key ?? null,
          reason: 'local-work-already-linked-outside-active-costuan-source'
        });
        continue;
      }

      const provenance = parseJsonObject(localWork.provenance_json);
      const hasSourceTitleReview = provenance.sourceTitleReview !== undefined && provenance.sourceTitleReview !== null;
      const numberingForHold = parseCostuanNumbering(localWork.folder_name);
      const holdCandidateSources = () => {
        const names = namesByCreator.get(localWork.creator_id) ?? [localWork.creator_name];
        const title = parseWorkTitle(localWork.folder_name, names);
        const byNum = numberingForHold ? (byCreatorAndNumbering.get(`${localWork.creator_id}:${numberingForHold.key}`) ?? []) : [];
        const byTit = title.exactKey ? (byCreatorAndTitle.get(`${localWork.creator_id}:${title.exactKey}`) ?? []) : [];
        for (const candidate of [...byNum, ...byTit]) reviewSourceStableIds.add(candidate.stableId);
      };

      // §4.3 Write guards on unlinked local directories:
      // never blindly link directories that are under review, manual/local-only, in unmatched creator folders,
      // lacking usable media (empty / attachment-only / all-trashed linked post), or carrying manual work decisions.
      if (
        localWork.folder_match_status !== 'matched' ||
        localWork.match_status === 'ambiguous' ||
        hasSourceTitleReview ||
        reviewReuseLocalWorkIds.has(localWork.id)
      ) {
        holdCandidateSources();
        unresolvedLocalWorks.push({
          creatorName: localWork.creator_name,
          localWorkId: localWork.id,
          localFolder: localWork.folder_name,
          numberingKey: numberingForHold?.key ?? null,
          reason: 'local-work-under-review-blocks-automatic-link'
        });
        continue;
      }
      if (
        localWork.identity_policy === 'local_only' ||
        localWork.identity_policy === 'manual' ||
        decisionHeldLocalWorkIds.has(localWork.id)
      ) {
        holdCandidateSources();
        unresolvedLocalWorks.push({
          creatorName: localWork.creator_name,
          localWorkId: localWork.id,
          localFolder: localWork.folder_name,
          numberingKey: numberingForHold?.key ?? null,
          reason: 'manual-identity-or-decision-blocks-automatic-link'
        });
        continue;
      }
      if ((localWork.image_count ?? 0) + (localWork.video_count ?? 0) <= 0) {
        holdCandidateSources();
        unresolvedLocalWorks.push({
          creatorName: localWork.creator_name,
          localWorkId: localWork.id,
          localFolder: localWork.folder_name,
          numberingKey: numberingForHold?.key ?? null,
          reason: 'empty-directory-lacks-usable-media'
        });
        continue;
      }
      if (
        hasUsableIndexedMediaSchema &&
        (localWork.post_id !== null || localWork.has_any_linked_post === 1) &&
        localWork.has_usable_indexed_media !== 1
      ) {
        holdCandidateSources();
        unresolvedLocalWorks.push({
          creatorName: localWork.creator_name,
          localWorkId: localWork.id,
          localFolder: localWork.folder_name,
          numberingKey: numberingForHold?.key ?? null,
          reason: 'linked-post-lacks-usable-indexed-media'
        });
        continue;
      }

      const checkTargetCandidateGuards = (candidate: SimulatedSourceWork): string | null => {
        if (
          reviewReuseSourceKeys.has(candidate.stableId) ||
          reviewReuseNumberingKeys.has(`${candidate.collectionId}:${candidate.numberingKey}`)
        ) {
          return 'source-under-review-blocks-automatic-link';
        }
        if (candidate.databaseId !== null) {
          if (fulfillmentHeldSourceIds.has(candidate.databaseId) || decisionHeldSourceIds.has(candidate.databaseId)) {
            return 'explicit-version-decision-blocks-automatic-link';
          }
          if (activeIngestSourceWorkIds.has(candidate.databaseId)) {
            return 'active-local-ingest-job-blocks-automatic-link';
          }
        }
        if (candidate.workId !== null) {
          if (removedWorkIds.has(candidate.workId)) {
            return 'target-work-is-removed';
          }
          const workMeta = workTitlePolicyById.get(candidate.workId);
          if (workMeta?.primaryLocalWorkId !== null && workMeta?.primaryLocalWorkId !== undefined) {
            return 'target-work-already-has-explicit-primary';
          }
          if ((activeLocalCountByWorkId.get(candidate.workId) ?? 0) > 0) {
            return 'target-work-already-has-active-local-copy';
          }
        }
        return null;
      };
      const numbering = parseCostuanNumbering(localWork.folder_name);
      const creatorNames = namesByCreator.get(localWork.creator_id) ?? [localWork.creator_name];
      const localTitle = parseWorkTitle(localWork.folder_name, creatorNames);
      if (!numbering) {
        const titleCandidates = byCreatorAndTitle.get(
          `${localWork.creator_id}:${localTitle.exactKey}`
        ) ?? [];
        if (titleCandidates.length !== 1) {
          if (titleCandidates.length > 1) {
            for (const candidate of titleCandidates) reviewSourceStableIds.add(candidate.stableId);
            titleConflicts.push({
              creatorName: localWork.creator_name,
              localWorkId: localWork.id,
              localFolder: localWork.folder_name,
              numberingKey: 'TITLE:EXACT',
              candidates: titleCandidates.map((candidate) => ({
                sourceWorkId: candidate.sourceWorkId,
                title: candidate.title
              }))
            });
          } else {
            const suggestions = simulated.filter(candidate => candidate.creatorId === localWork.creator_id
              && (isWorkTitleCandidate(localWork.folder_name, candidate.title, creatorNames)
                || areCostuanTitlesCompatible(localWork.folder_name, candidate.title, creatorNames)));
            for (const candidate of suggestions) reviewSourceStableIds.add(candidate.stableId);
            unresolvedLocalWorks.push({
              creatorName: localWork.creator_name,
              localWorkId: localWork.id,
              localFolder: localWork.folder_name,
              numberingKey: null,
              reason: suggestions.length ? 'shared-title-candidate-requires-review' : 'local-numbering-unparseable-and-exact-title-not-found'
            });
          }
          continue;
        }
        const candidate = titleCandidates[0];
        const guardReason = checkTargetCandidateGuards(candidate);
        if (guardReason) {
          reviewSourceStableIds.add(candidate.stableId);
          writeGuardIssues.push({
            creatorName: localWork.creator_name,
            kind: 'local_link',
            localWorkId: localWork.id,
            sourceWorkId: candidate.sourceWorkId,
            reason: guardReason
          });
          continue;
        }
        if (claimedSourceStableIds.has(candidate.stableId)) {
          numberingConflicts.push({
            creatorName: localWork.creator_name,
            numberingKey: candidate.numberingKey,
            sourceWorkIds: [candidate.sourceWorkId],
            localFolder: localWork.folder_name
          });
          continue;
        }
        claimedSourceStableIds.add(candidate.stableId);
        localLinksToCreate.push({
          creatorName: localWork.creator_name,
          localWorkId: localWork.id,
          localFolder: localWork.folder_name,
          collectionId: candidate.collectionId,
          sourceWorkId: candidate.sourceWorkId,
          numberingKey: candidate.numberingKey,
          title: candidate.title,
          order: candidate.order,
          matchMethod: 'shared-exact-title'
        });
        continue;
      }
      const candidates = byCreatorAndNumbering.get(`${localWork.creator_id}:${numbering.key}`) ?? [];
      if (candidates.length === 0) {
        const suggestions = simulated.filter(candidate => candidate.creatorId === localWork.creator_id
          && (isWorkTitleCandidate(localWork.folder_name, candidate.title, creatorNames)
            || areCostuanTitlesCompatible(localWork.folder_name, candidate.title, creatorNames)));
        for (const candidate of suggestions) reviewSourceStableIds.add(candidate.stableId);
        unresolvedLocalWorks.push({
          creatorName: localWork.creator_name,
          localWorkId: localWork.id,
          localFolder: localWork.folder_name,
          numberingKey: numbering.key,
          reason: 'source-numbering-key-not-found'
        });
        continue;
      }
      if (candidates.length > 1) {
        for (const candidate of candidates) reviewSourceStableIds.add(candidate.stableId);
        numberingConflicts.push({
          creatorName: localWork.creator_name,
          numberingKey: numbering.key,
          sourceWorkIds: candidates.map((candidate) => candidate.sourceWorkId),
          localFolder: localWork.folder_name
        });
        continue;
      }
      const compatible = candidates.filter(candidate => localTitle.exactKey.length > 0
        && localTitle.exactKey === parseWorkTitle(candidate.title, creatorNames).exactKey);
      const exactIdentities = byCreatorAndTitle.get(`${localWork.creator_id}:${localTitle.exactKey}`) ?? [];
      if (compatible.length === 0 || exactIdentities.length > 1) {
        const reviewCandidates = [...new Map([...candidates, ...exactIdentities].map(candidate => [candidate.stableId,candidate])).values()];
        for (const candidate of reviewCandidates) reviewSourceStableIds.add(candidate.stableId);
        titleConflicts.push({
          creatorName: localWork.creator_name,
          localWorkId: localWork.id,
          localFolder: localWork.folder_name,
          numberingKey: numbering.key,
          candidates: reviewCandidates.map((candidate) => ({
            sourceWorkId: candidate.sourceWorkId,
            title: candidate.title
          }))
        });
        continue;
      }
      const candidate = compatible[0];
      const guardReason = checkTargetCandidateGuards(candidate);
      if (guardReason) {
        reviewSourceStableIds.add(candidate.stableId);
        writeGuardIssues.push({
          creatorName: localWork.creator_name,
          kind: 'local_link',
          localWorkId: localWork.id,
          sourceWorkId: candidate.sourceWorkId,
          reason: guardReason
        });
        continue;
      }
      if (claimedSourceStableIds.has(candidate.stableId)) {
        numberingConflicts.push({
          creatorName: localWork.creator_name,
          numberingKey: numbering.key,
          sourceWorkIds: [candidate.sourceWorkId],
          localFolder: localWork.folder_name
        });
        continue;
      }
      claimedSourceStableIds.add(candidate.stableId);
      localLinksToCreate.push({
        creatorName: localWork.creator_name,
        localWorkId: localWork.id,
        localFolder: localWork.folder_name,
        collectionId: candidate.collectionId,
        sourceWorkId: candidate.sourceWorkId,
        numberingKey: candidate.numberingKey,
        title: candidate.title,
        order: candidate.order,
        matchMethod: 'shared-exact-title-with-source-numbering'
      });
    }

    const downloadTasksToIngest: CostuanNumberingReconciliationPlan['downloadTasksToIngest'] = [];
    for (const link of localLinksToCreate) {
      const source = simulated.find(
        (candidate) => candidate.collectionId === link.collectionId && candidate.sourceWorkId === link.sourceWorkId
      );
      if (!source?.databaseId) continue;
      const task = taskBySourceDatabaseId.get(source.databaseId);
      if (!task || ['ingested', 'cancelled'].includes(task.status)) continue;
      // §4.3: Never stomp active/claimed/downloading/downloaded tasks or clear live claim info.
      const isActivelyClaimedOrDownloading =
        task.status === 'claimed' ||
        task.status === 'downloading' ||
        task.status === 'downloaded' ||
        activeIngestSourceWorkIds.has(source.databaseId) ||
        (task.status !== 'staged' && (task.claimed_by !== null || task.claimed_at !== null));
      if (isActivelyClaimedOrDownloading) {
        writeGuardIssues.push({
          creatorName: link.creatorName,
          kind: 'download_task',
          sourceWorkId: link.sourceWorkId,
          taskId: task.id,
          reason: `active-or-claimed-download-task-status:${task.status}`
        });
        continue;
      }
      downloadTasksToIngest.push({ taskId: task.id, creatorName: link.creatorName, sourceWorkId: link.sourceWorkId });
    }

    const latestTargetRoot = (this.database.prepare(
      `SELECT target_root FROM archive_catalog_download_tasks
       WHERE TRIM(target_root) <> '' ORDER BY updated_at DESC, id DESC LIMIT 1`
    ).get() as { target_root: string } | undefined)?.target_root ?? null;
    const deliveryRows = this.database.prepare(
      `SELECT DISTINCT collection_id FROM archive_catalog_deliveries
       WHERE provider = 'baidu' AND status IN ('saved', 'already-saved')`
    ).all() as Array<{ collection_id: number }>;
    const deliveredCollections = new Set(deliveryRows.map((row) => row.collection_id));
    const downloadTasksToCreate: CostuanNumberingReconciliationPlan['downloadTasksToCreate'] = [];
    const downloadTasksSkipped: CostuanNumberingReconciliationPlan['downloadTasksSkipped'] = [];
    for (const source of simulated) {
      if (claimedSourceStableIds.has(source.stableId)) continue;
      if (source.databaseId && taskBySourceDatabaseId.has(source.databaseId)) continue;
      if (reviewSourceStableIds.has(source.stableId)) {
        downloadTasksSkipped.push({creatorName:source.creatorName,sourceWorkId:source.sourceWorkId,
          numberingKey:source.numberingKey,reason:'local title candidate requires review; no automatic acquisition'});
        continue;
      }
      if (!latestTargetRoot || !deliveredCollections.has(source.collectionId)) continue;
      const createGuardReason =
        source.workId !== null && removedWorkIds.has(source.workId)
          ? 'target-work-is-removed'
          : reviewReuseSourceKeys.has(source.stableId) ||
              reviewReuseNumberingKeys.has(`${source.collectionId}:${source.numberingKey}`)
            ? 'source-under-review-blocks-download-task'
            : source.databaseId !== null &&
                (fulfillmentHeldSourceIds.has(source.databaseId) ||
                  decisionHeldSourceIds.has(source.databaseId))
              ? 'explicit-version-decision-blocks-download-task'
              : source.workId !== null && decisionHeldWorkIds.has(source.workId)
                ? 'explicit-work-decision-blocks-download-task'
                : source.databaseId !== null && activeIngestSourceWorkIds.has(source.databaseId)
                  ? 'active-local-ingest-job-blocks-download-task'
                  : source.workId !== null && (activeLocalCountByWorkId.get(source.workId) ?? 0) > 0
                    ? 'target-work-already-has-active-local-copy'
                    : source.databaseId === null && bindingKeys.has(source.stableId)
                      ? 'explicit-source-binding-blocks-download-task'
                      : null;
      if (createGuardReason) {
        downloadTasksSkipped.push({
          creatorName: source.creatorName,
          sourceWorkId: source.sourceWorkId,
          numberingKey: source.numberingKey,
          reason: createGuardReason
        });
        continue;
      }
      if (source.scheme !== 'NO' || source.order === null) {
        downloadTasksSkipped.push({
          creatorName: source.creatorName,
          sourceWorkId: source.sourceWorkId,
          numberingKey: source.numberingKey,
          reason: 'non-NO source filename requires manual delivery mapping'
        });
        continue;
      }
      downloadTasksToCreate.push({
        creatorName: source.creatorName,
        collectionId: source.collectionId,
        sourceWorkId: source.sourceWorkId,
        numberingKey: source.numberingKey,
        targetRoot: latestTargetRoot,
        targetRelativeDirectory: sanitizeArchiveDirectoryName(source.creatorName),
        targetFilename: `${String(source.order).padStart(3, '0')}.7z`
      });
    }

    const currentMissing = this.database.prepare(
      `SELECT COUNT(*) AS count
       FROM archive_catalog_source_works source_works
       JOIN archive_catalog_works works ON works.id = source_works.work_id
       WHERE source_works.source = 'costuan'
         AND source_works.is_active = 1
         AND works.creator_id IN (${creatorIds.length ? creatorIds.map(() => '?').join(', ') : 'NULL'})
         AND NOT EXISTS (
           SELECT 1 FROM archive_catalog_local_works local_works
           JOIN archive_catalog_local_creator_folders local_folders
             ON local_folders.id = local_works.local_creator_folder_id
           WHERE local_works.work_id = source_works.work_id
             AND local_works.is_active = 1 AND local_folders.is_active = 1
         )`
    ).get(...creatorIds) as { count: number };
    const missingAfter = simulated.filter((source) => !claimedSourceStableIds.has(source.stableId)).length;
    const blockingIssues =
      numberingConflicts.length +
      titleConflicts.length +
      unresolvedLocalWorks.length +
      writeGuardIssues.length;

    return {
      generatedAt: new Date().toISOString(),
      creatorNames: [...new Set(collections.map((collection) => collection.creator_name))],
      summary: {
        collections: collections.length,
        parsedSourceWorks: simulated.length,
        sourceWorksToAdd: sourceWorksToAdd.length,
        sourceWorksToUpdate: sourceWorksToUpdate.length,
        localLinksToCreate: localLinksToCreate.length,
        preservedLocalLinks,
        numberingConflicts: numberingConflicts.length,
        titleConflicts: titleConflicts.length,
        unresolvedLocalWorks: unresolvedLocalWorks.length,
        missingWorksBefore: currentMissing.count,
        missingWorksAfter: missingAfter,
        downloadTasksToIngest: downloadTasksToIngest.length,
        downloadTasksToCreate: downloadTasksToCreate.length,
        downloadTasksSkipped: downloadTasksSkipped.length,
        writeGuardIssues: writeGuardIssues.length,
        preservedManualTitles,
        blockingIssues
      },
      collections: collectionSummaries,
      sourceWorksToAdd,
      sourceWorksToUpdate,
      localLinksToCreate,
      numberingConflicts,
      titleConflicts,
      unresolvedLocalWorks,
      downloadTasksToIngest,
      downloadTasksToCreate,
      downloadTasksSkipped,
      writeGuardIssues,
      collectionMetadataUpdates
    };
  }

  apply(options: CostuanNumberingReconciliationOptions = {}): CostuanNumberingReconciliationApplyResult {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const before = this.plan(options);
      if (before.summary.blockingIssues > 0) {
        throw new Error(`Costuan numbering reconciliation has ${before.summary.blockingIssues} blocking issue(s)`);
      }
      const timestamp = new Date().toISOString();

      for (const update of before.collectionMetadataUpdates) {
        this.database.prepare(
          `UPDATE archive_catalog_collections
           SET metadata_json = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        ).run(update.metadataJson, update.collectionId);
      }

      for (const update of before.sourceWorksToUpdate) {
        const source = this.findPlannedSource(before, update.collectionId, update.sourceWorkId);
        if (!source) continue;
        const existing = this.database.prepare(
          `SELECT work_id FROM archive_catalog_source_works WHERE id = ?`
        ).get(update.sourceWorkDatabaseId) as { work_id: number };
        this.database.prepare(
          `UPDATE archive_catalog_works
           SET display_title = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND title_policy = 'auto'`
        ).run(source.title, existing.work_id);
        this.database.prepare(
          `UPDATE archive_catalog_source_works SET
             source_work_id = ?, source_order = ?, source_order_label = ?, source_title = ?, raw_title = ?,
             media_summary = ?, metadata_json = ?, is_active = 1, last_seen_at = ?
           WHERE id = ?`
        ).run(
          source.sourceWorkId,
          source.order,
          source.sourceOrderLabel,
          source.title,
          source.rawTitle,
          source.mediaSummary,
          source.metadataJson,
          timestamp,
          update.sourceWorkDatabaseId
        );
      }

      for (const addition of before.sourceWorksToAdd) {
        const source = this.findPlannedSource(before, addition.collectionId, addition.sourceWorkId);
        if (!source) throw new Error(`Planned Costuan source work disappeared: ${addition.sourceWorkId}`);
        const insertedWork = this.database.prepare(
          `INSERT INTO archive_catalog_works (creator_id, display_title) VALUES (?, ?)`
        ).run(source.creatorId, source.title);
        const workId = Number(insertedWork.lastInsertRowid);
        this.database.prepare(
          `INSERT INTO archive_catalog_source_works (
             work_id, collection_id, source, source_work_id, source_order,
             source_order_label, source_title, raw_title, media_summary,
             metadata_json, is_active, first_seen_at, last_seen_at
           ) VALUES (?, ?, 'costuan', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
        ).run(
          workId,
          source.collectionId,
          source.sourceWorkId,
          source.order,
          source.sourceOrderLabel,
          source.title,
          source.rawTitle,
          source.mediaSummary,
          source.metadataJson,
          timestamp,
          timestamp
        );
      }

      const identityService = new WorkIdentityService(this.database);
      const canAttachPosts =
        tableExists(this.database, 'posts') &&
        tableExists(this.database, 'post_items') &&
        tableExists(this.database, 'images');
      for (const link of before.localLinksToCreate) {
        const source = this.database.prepare(
          `SELECT work_id FROM archive_catalog_source_works
           WHERE collection_id = ? AND source_work_id = ? AND source = 'costuan' AND is_active = 1`
        ).get(link.collectionId, link.sourceWorkId) as { work_id: number } | undefined;
        if (!source) throw new Error(`Cannot resolve Costuan source work ${link.sourceWorkId}`);
        const linkResult = this.database.prepare(
          `UPDATE archive_catalog_local_works SET
             work_id = ?, parsed_source_order = ?, match_status = 'matched',
             match_method = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?
             AND is_active = 1
             AND work_id IS NULL
             AND match_status = 'unmatched'
             AND identity_policy = 'auto'
             AND (image_count + video_count) > 0`
        ).run(source.work_id, link.order, link.matchMethod, link.localWorkId);
        if (linkResult.changes !== 1) {
          throw new Error(`Local work ${link.localWorkId} changed after dry-run; reconciliation aborted`);
        }
        if (canAttachPosts) {
          identityService.tryAttachUniqueUsablePost(link.localWorkId);
        }
      }

      for (const task of before.downloadTasksToIngest) {
        preserveDownloadStagedAt(this.database, { taskId: task.taskId });
        const taskResult = this.database.prepare(
          `UPDATE archive_catalog_download_tasks SET
             status = 'ingested', completed_at = COALESCE(completed_at, ?),
             claimed_by = NULL, claimed_at = NULL, last_error = NULL,
             updated_at = ?
           WHERE id = ?
             AND (
               status = 'staged'
               OR (status IN ('pending', 'failed') AND claimed_by IS NULL AND claimed_at IS NULL)
             )`
        ).run(timestamp, timestamp, task.taskId);
        if (taskResult.changes !== 1) {
          throw new Error(`Download task ${task.taskId} became active/claimed after dry-run; reconciliation aborted`);
        }
      }

      for (const task of before.downloadTasksToCreate) {
        const source = this.database.prepare(
          `SELECT id FROM archive_catalog_source_works
           WHERE collection_id = ? AND source_work_id = ? AND source = 'costuan' AND is_active = 1`
        ).get(task.collectionId, task.sourceWorkId) as { id: number } | undefined;
        if (!source) throw new Error(`Cannot create task for Costuan source work ${task.sourceWorkId}`);
        this.database.prepare(
          `INSERT INTO archive_catalog_download_tasks (
             source_work_id, provider, target_root, target_relative_directory,
             target_filename, status, created_at, updated_at
           ) VALUES (?, 'baidu', ?, ?, ?, 'pending', ?, ?)
           ON CONFLICT(source_work_id, provider) DO NOTHING`
        ).run(
          source.id,
          task.targetRoot,
          task.targetRelativeDirectory,
          task.targetFilename,
          timestamp,
          timestamp
        );
      }

      const after = this.plan(options);
      if (
        after.summary.blockingIssues > 0
        || after.summary.sourceWorksToAdd > 0
        || after.summary.sourceWorksToUpdate > 0
        || after.summary.localLinksToCreate > 0
        || after.summary.downloadTasksToIngest > 0
        || after.summary.downloadTasksToCreate > 0
        || after.collectionMetadataUpdates.length > 0
      ) {
        throw new Error('Costuan numbering reconciliation did not converge to an idempotent state');
      }
      this.database.exec('COMMIT');
      invalidateGalleryStatisticsCache();
      return {
        applied: {
          sourceWorksAdded: before.sourceWorksToAdd.length,
          sourceWorksUpdated: before.sourceWorksToUpdate.length,
          localLinksCreated: before.localLinksToCreate.length,
          downloadTasksIngested: before.downloadTasksToIngest.length,
          downloadTasksCreated: before.downloadTasksToCreate.length
        },
        before,
        after
      };
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  private findPlannedSource(
    plan: CostuanNumberingReconciliationPlan,
    collectionId: number | null,
    sourceWorkId: string
  ): SimulatedSourceWork | null {
    const targetCollectionIds = collectionId === null
      ? plan.collections.map((collection) => collection.collectionId)
      : [collectionId];
    for (const targetCollectionId of targetCollectionIds) {
      const collection = this.database.prepare(
        `SELECT collections.id AS collection_id, collections.creator_id,
                creators.canonical_name AS creator_name,
                collections.source_collection_id, collections.raw_directory_text,
                collections.metadata_json
         FROM archive_catalog_collections collections
         JOIN archive_catalog_creators creators ON creators.id = collections.creator_id
         WHERE collections.id = ?`
      ).get(targetCollectionId) as CollectionRow | undefined;
      if (!collection) continue;
      const metadata = parseJsonObject(collection.metadata_json);
      const works = mergeCostuanDirectoryWorks(
        parseMetadataWorks(metadata),
        collection.raw_directory_text
      ) as ParsedWork[];
      const work = works.find((candidate) => candidate.sourceOrder === sourceWorkId);
      if (!work) continue;
      const numbering = parseCostuanNumbering(work.sourceOrder)
        ?? (work.rawTitle ? parseCostuanNumbering(work.rawTitle) : null);
      const numberingKey = work.sourceOrderKey ?? numbering?.key;
      const scheme = work.sourceOrderScheme ?? numbering?.scheme;
      if (!numberingKey || !scheme) continue;
      const existing = this.database.prepare(
        `SELECT id, work_id FROM archive_catalog_source_works
         WHERE collection_id = ? AND source_work_id = ?`
      ).get(collection.collection_id, sourceWorkId) as { id: number; work_id: number } | undefined;
      return {
        stableId: `${collection.collection_id}:${sourceWorkId}`,
        databaseId: existing?.id ?? null,
        workId: existing?.work_id ?? null,
        creatorId: collection.creator_id,
        creatorName: collection.creator_name,
        collectionId: collection.collection_id,
        sourceCollectionId: collection.source_collection_id,
        sourceWorkId,
        numberingKey,
        scheme,
        order: work.order ?? numbering?.order ?? null,
        sourceOrderLabel: work.sourceOrder,
        title: work.label,
        rawTitle: work.rawTitle ?? null,
        mediaSummary: work.mediaSummary ?? null,
        metadataJson: JSON.stringify(work)
      };
    }
    return null;
  }
}
