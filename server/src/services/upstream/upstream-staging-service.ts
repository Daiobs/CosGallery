import { createHash, randomUUID, type Hash } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

import { appConfig } from '../../config/env.js';
import {
  UPSTREAM_STAGING_CLOUD_ROOT_SETTING_KEY,
  UPSTREAM_UNPACK_SETTINGS_SETTING_KEY
} from '../../constants/app-setting-keys.js';
import { databaseManager, runInWriteTransaction } from '../../db/database.js';
import { tableExists, tableHasColumn } from '../../db/schema-compat.js';
import { chunkArray, SQLITE_IN_CHUNK_SIZE } from '../../db/sql-chunk-utils.js';
import { PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER } from '../../db/storage-volume-bootstrap.js';
import { fulfillmentValidSql } from '../archive-local-fulfillment-service.js';
import { volumeRegistryService } from '../volume-registry-service.js';
import { getUpstreamAdapter } from './upstream-adapters.js';
import { buildMirrorPostUrl } from './upstream-network.js';
import {
  invalidateUpstreamRadarCache,
  isUpstreamMissingPlaceholder,
  resolveMediaWithoutWorkMatching,
  UpstreamRadarService,
  type UpstreamPeerEntryMatch
} from './upstream-radar-service.js';
import {
  hasSaveIntentMetadata,
  hasUnresolvedPublishNeedsReviewForStagingTask,
  hasUnresolvedSaveIntent,
  hasValidStageableSourceOrder,
  loadOccupiedStagingTasksByEntryId,
  loadOccupiedUnpackJobsByEntryId,
  refreshUpstreamStagingBatchStatusInTx,
  type OccupiedUnpackJobStatus
} from './upstream-staging-occupancy.js';
import { stripRuntimeTitleNoise } from './upstream-title-normalizer.js';

export { hasSaveIntentMetadata, hasUnresolvedSaveIntent, refreshUpstreamStagingBatchStatusInTx };

export const DEFAULT_CLOUD_STAGING_ROOT = '我的网盘/cos待入库总汇';
export const DEFAULT_BATCH_MAX_CREATORS = 50;
export const MAX_BRIDGE_BATCH_ITEMS = 500;
export const DEFAULT_CLAIM_LEASE_MS = 15 * 60 * 1000;

export function parseIsoTimestampMs(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withT = trimmed.includes(' ') && !trimmed.includes('T') ? trimmed.replace(' ', 'T') : trimmed;
  let normalized = withT;
  if (/[zZ]$/u.test(withT)) {
    normalized = `${withT.slice(0, -1)}Z`;
  } else if (/[+-]\d{2}:\d{2}$/u.test(withT)) {
    normalized = withT;
  } else if (/[+-]\d{4}$/u.test(withT)) {
    normalized = `${withT.slice(0, -2)}:${withT.slice(-2)}`;
  } else {
    normalized = `${withT}Z`;
  }
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

export function isClaimLeaseExpired(
  claimedAt: string | null | undefined,
  nowMs: number,
  claimLeaseMs = DEFAULT_CLAIM_LEASE_MS
): boolean {
  const claimedAtMs = parseIsoTimestampMs(claimedAt);
  // Fail CLOSED: missing or unparseable claimed_at is NEVER treated as expired.
  if (claimedAtMs === null) return false;
  return nowMs - claimedAtMs >= claimLeaseMs;
}

export type UpstreamTopologyMode = 'batch_flat_source' | 'batch_nested_source' | 'flat_per_source';
export type UpstreamBatchStatus = 'open' | 'staging' | 'staged' | 'downloaded' | 'completed' | 'cancelled';
export type UpstreamStagingTaskStatus =
  | 'pending'
  | 'claimed'
  | 'staged'
  | 'downloaded'
  | 'unpacking'
  | 'unpacked'
  | 'ingested'
  | 'failed'
  | 'cancelled';
export type UpstreamDeliveryStatus = 'active' | 'stale' | 'invalidated';

export class UpstreamStagingError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 400,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'UpstreamStagingError';
  }
}

export interface UpstreamSiteProfile {
  source: string;
  fileNamingProfile: 'pad3_no_ext' | 'pad3_7z' | 'custom';
  allowedFolderDepths: Array<0 | 1>;
  filenamePattern: string;
  throttleMs: {
    cachedMin: number;
    cachedMax: number;
    refreshMin: number;
    refreshMax: number;
  };
}

export interface UpstreamDeliveryCacheView {
  id: number;
  subscriptionId: number;
  creatorId: number;
  creatorName?: string;
  collectionTitle?: string;
  sourceCollectionId?: string;
  source: string;
  provider: string;
  shareUrl: string;
  rootFolderName: string | null;
  folderDepth: 0 | 1;
  fileNamingProfile: string;
  lastVerifiedAt: string | null;
  lastFileCount: number | null;
  status: UpstreamDeliveryStatus;
  invalidatedReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpstreamStagingBatchCounts {
  total: number;
  pending: number;
  claimed: number;
  staged: number;
  downloaded: number;
  unpacking: number;
  unpacked: number;
  ingested: number;
  failed: number;
  cancelled: number;
  unresolvedIntent?: number;
  retryableFailed?: number;
  /** Already staged, failed downstream, cancellable without clearing transfer evidence. */
  postTransferFailed?: number;
  publishReviewFailed?: number;
  activeClaimed?: number;
  expiredClaimed?: number;
}

export interface UpstreamStagingAttentionTask {
  taskId: number;
  entryId: number;
  creatorId: number;
  creatorName: string;
  source: string;
  sourceOrder: number | null;
  expectedRemoteFilename: string;
  title: string;
  status: 'failed' | 'pending' | 'claimed';
  attemptCount: number;
  claimedBy?: string | null;
  claimedAt?: string | null;
  intentAt?: string | null;
  hasUnresolvedSaveIntent?: boolean;
  failureStage?: 'after_transfer' | 'publish_review';
  claimExpired?: boolean;
  lastError: string | null;
  updatedAt: string;
}

export type UnresolvedIntentResolution = 'mark_staged' | 'confirm_not_saved_requeue' | 'confirm_cancel';

export interface ResolveUnresolvedIntentTasksResult {
  resolution: UnresolvedIntentResolution;
  resolvedCount: number;
  resolvedTaskIds: number[];
  skippedConflictCount: number;
  skippedConflictTaskIds: number[];
  batchIds: string[];
}

export interface RetryStagingTasksResult {
  retriedCount: number;
  retriedFailedCount: number;
  releasedStuckClaimCount: number;
  retriedTaskIds: number[];
  skippedClaimedCount: number;
  skippedUnresolvedIntentCount: number;
  skippedConflictCount: number;
  skippedPostStagingCount?: number;
  cancelledStaleCount?: number;
  skippedClaimedTaskIds: number[];
  skippedUnresolvedIntentTaskIds: number[];
  skippedConflictTaskIds: number[];
  skippedPostStagingTaskIds?: number[];
  cancelledStaleTaskIds?: number[];
  skippedTaskIds: number[];
  batchIds: string[];
}

export interface CancelStagingBatchResult {
  batch: UpstreamStagingBatchView;
  cancelledTaskCount: number;
  cancelledCount: number;
  cancelledTaskIds: number[];
  skippedInFlightCount: number;
  skippedClaimedCount: number;
  skippedUnresolvedIntentCount: number;
  skippedUnpackedCount: number;
  skippedIngestedCount: number;
  skippedNeedsReviewCount?: number;
  skippedTaskIds: number[];
  skippedClaimedTaskIds: number[];
  skippedUnresolvedIntentTaskIds: number[];
  skippedUnpackedTaskIds: number[];
  skippedIngestedTaskIds: number[];
  skippedNeedsReviewTaskIds?: number[];
}

export type AmbiguousStagingTargetReason = 'duplicate_in_request' | 'conflicts_with_existing_batch_task';

export interface SkippedAmbiguousStagingTarget {
  entryId: number;
  entryKey: string;
  creatorId: number;
  creatorName: string;
  source: string;
  sourceOrder: number | null;
  expectedRemoteFilename: string;
  reason: AmbiguousStagingTargetReason;
  conflictingTaskIds: number[];
  conflictingEntryIds: number[];
}

export interface SkippedPeerInFlightEntry {
  entryId: number;
  creatorId: number;
  creatorName: string;
  source: string;
  sourceOrder: number | null;
  cleanTitle: string;
  peerMatches: Array<{
    source: string;
    subscriptionId: number;
    entryId: number;
    sourceOrderLabel: string | null;
    stagingStatus: string | null;
    stagingBatchId: string | null;
    unpackJobId?: number | null;
    unpackStatus?: OccupiedUnpackJobStatus | null;
  }>;
}

export interface CreateOrAppendStagingBatchResult {
  batch: UpstreamStagingBatchView;
  createdCount: number;
  skippedActiveCount: number;
  skippedIneligibleCount: number;
  skippedUnnumberedCount: number;
  skippedAmbiguousTargetCount: number;
  skippedAmbiguousTargets: SkippedAmbiguousStagingTarget[];
  skippedPeerInFlightCount: number;
  skippedPeerInFlightEntries: SkippedPeerInFlightEntry[];
  creatorCount: number;
}

export interface UpstreamStagingBatchView {
  id: string;
  cancelVersion: string;
  cloudRootPath: string;
  topologyMode: UpstreamTopologyMode;
  localUnpackInboxRoot: string;
  maxCreators: number;
  status: UpstreamBatchStatus;
  creatorCount: number;
  creators: Array<{
    creatorId: number;
    creatorName: string;
    source: string;
    cloudTargetRelativeDir: string;
    totalTasks: number;
    stagedOrBeyond: number;
    failedTasks: number;
  }>;
  counts: UpstreamStagingBatchCounts;
  attentionTasks?: UpstreamStagingAttentionTask[];
  createdAt: string;
  updatedAt: string;
}

export interface UpstreamBridgeClaimResult {
  batch: {
    id: string;
    cloudRootPath: string;
    topologyMode: UpstreamTopologyMode;
    localUnpackInboxRoot: string;
    status: UpstreamBatchStatus;
  };
  subscription: {
    id: number;
    creatorId: number;
    creatorName: string;
    source: string;
    sourceCollectionId: string;
    wpPostId: number;
    collectionTitle: string;
    collectionUrl: string | null;
  };
  siteProfile: UpstreamSiteProfile;
  cachedDelivery: UpstreamDeliveryCacheView | null;
  cloudTargetRelativeDir: string;
  items: Array<{
    taskId: number;
    entryId: number;
    entryKey: string;
    sourceOrder: number | null;
    expectedRemoteFilename: string;
    title: string;
    declaredBytes: number | null;
    attemptCount: number;
  }>;
}

/**
 * Strictly validates a Baidu share URL and rejects query strings (such as ?pwd=)
 * and URL fragments (#...) so credentials can NEVER be stored in SQLite.
 */
export function assertCleanBaiduShareUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new UpstreamStagingError('百度分享链接格式无效。', 'INVALID_SHARE_URL', 400);
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'pan.baidu.com') {
    throw new UpstreamStagingError('仅允许 https://pan.baidu.com/s/<token> 格式的百度分享链接。', 'INVALID_SHARE_URL', 400);
  }
  if (parsed.username || parsed.password || (parsed.port && parsed.port !== '443')) {
    throw new UpstreamStagingError('分享链接不允许包含凭据或非默认端口。', 'INVALID_SHARE_URL', 400);
  }
  if (parsed.search || parsed.hash) {
    throw new UpstreamStagingError(
      '分享链接禁止携带 query（如 ?pwd=）或 hash，提取码必须仅存于扩展本地。',
      'SHARE_URL_CONTAINS_QUERY_OR_HASH',
      400
    );
  }
  if (!/^\/s\/[A-Za-z0-9_-]{4,128}\/?$/u.test(parsed.pathname)) {
    throw new UpstreamStagingError('分享链接路径必须为 /s/<token>。', 'INVALID_SHARE_URL', 400);
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/u, '');
  return `https://pan.baidu.com${normalizedPath}`;
}

export function sanitizeCloudSegment(name: string): string {
  const cleaned = name
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/gu, '_')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/[. ]+$/gu, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new UpstreamStagingError('无法生成合法的网盘目录名称。', 'INVALID_CLOUD_PATH', 400);
  }
  return cleaned;
}

export function normalizeCloudRootPath(raw: string): string {
  const normalized = raw
    .trim()
    .replaceAll('\\', '/')
    .replace(/\/{2,}/gu, '/')
    .replace(/^\/+|\/+$/gu, '');
  if (!normalized || normalized.split('/').some((seg) => !seg || seg === '.' || seg === '..' || /[\x00-\x1f\x7f]/.test(seg))) {
    throw new UpstreamStagingError('云端根目录路径无效。', 'INVALID_CLOUD_PATH', 400);
  }
  return normalized;
}

export function buildCloudTargetRelativeDir(
  batchId: string,
  source: string,
  creatorName: string,
  topologyMode: UpstreamTopologyMode
): string {
  const safeCreator = sanitizeCloudSegment(creatorName);
  const safeSource = source.trim().toLowerCase();
  if (topologyMode === 'batch_flat_source') {
    return `${batchId}/${safeSource}__${safeCreator}`;
  }
  if (topologyMode === 'batch_nested_source') {
    return `${batchId}/${safeSource}/${safeCreator}`;
  }
  return `${safeSource}/${safeCreator}`;
}

/**
 * Splits `<source>__<creatorName>` strictly by the first `__` ONLY when `<source>`
 * is in the registered source whitelist, so creator names containing `__` are preserved intact.
 */
export function parseSourcePrefixedCreatorDir(
  dirName: string,
  registeredSources: readonly string[]
): { source: string; creatorName: string } | null {
  const idx = dirName.indexOf('__');
  if (idx <= 0) return null;
  const candidateSource = dirName.slice(0, idx).toLowerCase();
  const creatorName = dirName.slice(idx + 2).trim();
  if (!creatorName) return null;
  const matched = registeredSources.find((src) => src.toLowerCase() === candidateSource);
  if (!matched) return null;
  return { source: matched.toLowerCase(), creatorName };
}

export function getUpstreamSiteProfile(source: string): UpstreamSiteProfile {
  const normalized = source.trim().toLowerCase();
  if (normalized === 'costuan') {
    return {
      source: 'costuan',
      fileNamingProfile: 'pad3_7z',
      allowedFolderDepths: [1],
      filenamePattern: '^\\d{3,4}\\.7z$',
      throttleMs: { cachedMin: 2000, cachedMax: 5000, refreshMin: 5000, refreshMax: 10000 }
    };
  }
  if (normalized === 'ecytt') {
    return {
      source: 'ecytt',
      fileNamingProfile: 'pad3_no_ext',
      allowedFolderDepths: [0, 1],
      filenamePattern: '^\\d{3,5}$',
      throttleMs: { cachedMin: 3000, cachedMax: 6000, refreshMin: 10000, refreshMax: 20000 }
    };
  }
  return {
    source: normalized,
    fileNamingProfile: 'custom',
    allowedFolderDepths: [0, 1],
    filenamePattern: '^.+$',
    throttleMs: { cachedMin: 3000, cachedMax: 6000, refreshMin: 8000, refreshMax: 15000 }
  };
}

export function deriveExpectedRemoteFilename(source: string, sourceOrder: number | null, _entryKey: string): string {
  const normalized = source.trim().toLowerCase();
  if (hasValidStageableSourceOrder(sourceOrder)) {
    const padded = String(sourceOrder).padStart(3, '0');
    if (normalized === 'costuan') {
      return `${padded}.7z`;
    }
    return padded;
  }
  throw new UpstreamStagingError(
    '无编号上游条目暂不支持自动推导网盘文件名与自动转存，请下载后通过安全解包台手动绑定解包。',
    'UNNUMBERED_ENTRY_NOT_STAGEABLE',
    400
  );
}

export function normalizeExpectedRemoteFilename(filename: string): string {
  return filename.trim().toLocaleLowerCase();
}

export function buildStagingBatchFilenameKey(
  batchId: string,
  source: string,
  creatorId: number,
  expectedRemoteFilename: string
): string {
  return `${batchId.trim()}::${source.trim().toLowerCase()}::${Number(creatorId)}::${normalizeExpectedRemoteFilename(expectedRemoteFilename)}`;
}

function deriveDefaultUnpackInboxRoot(galleryRoot = appConfig.galleryRoot): string {
  const parsed = path.parse(galleryRoot);
  if (parsed.root && galleryRoot !== parsed.root) {
    return path.join(path.dirname(galleryRoot), 'cos待入库-原始');
  }
  return path.join(parsed.root || galleryRoot, 'cos待入库-原始');
}

const batchIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{1,79}$/;

export const createBatchSchema = z
  .object({
    batchId: z.string().trim().regex(batchIdPattern, '批次 ID 格式无效').optional(),
    entryIds: z.array(z.number().int().positive()).min(1).max(2000).optional(),
    subscriptionIds: z.array(z.number().int().positive()).min(1).max(200).optional(),
    source: z.string().trim().min(1).max(60).optional(),
    cloudRootPath: z.string().trim().min(1).max(400).optional(),
    topologyMode: z.enum(['batch_flat_source', 'batch_nested_source', 'flat_per_source']).optional(),
    maxCreators: z.number().int().min(1).max(500).optional(),
    allowPeerDuplicate: z.boolean().optional(),
    excludeUpstreamPlaceholders: z.boolean().optional()
  })
  .strict()
  .refine((v) => (Array.isArray(v.entryIds) && v.entryIds.length > 0) || (Array.isArray(v.subscriptionIds) && v.subscriptionIds.length > 0), {
    message: '必须提供 entryIds 或 subscriptionIds。'
  });

export const bridgeClaimSchema = z
  .object({
    workerId: z.string().trim().min(1).max(120),
    batchId: z.string().trim().regex(batchIdPattern).optional(),
    source: z.string().trim().min(1).max(60).optional(),
    sources: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
    limit: z.coerce.number().int().min(1).max(MAX_BRIDGE_BATCH_ITEMS).default(MAX_BRIDGE_BATCH_ITEMS)
  })
  .strict();

export const bridgeDeliveryCacheSchema = z
  .object({
    workerId: z.string().trim().min(1).max(120),
    provider: z.literal('baidu').default('baidu'),
    shareUrl: z.string().trim().min(1).max(500),
    rootFolderName: z
      .string()
      .trim()
      .max(255)
      .refine((v) => !/[\\/:\x00]/u.test(v) && v !== '.' && v !== '..', '根文件夹名不允许路径分隔符')
      .nullable()
      .optional(),
    folderDepth: z.union([z.literal(0), z.literal(1)]).default(1),
    fileNamingProfile: z.enum(['pad3_no_ext', 'pad3_7z', 'custom']).default('pad3_no_ext'),
    lastFileCount: z.number().int().nonnegative().nullable().optional(),
    status: z.enum(['active', 'stale', 'invalidated']).default('active'),
    invalidatedReason: z.string().trim().max(500).nullable().optional()
  })
  .strict();

export const bridgeSaveIntentSchema = z
  .object({
    workerId: z.string().trim().min(1).max(120),
    taskIds: z.array(z.number().int().positive()).min(1).max(MAX_BRIDGE_BATCH_ITEMS),
    expectedAttempts: z.record(z.string().regex(/^\d+$/), z.number().int().positive()).optional(),
    intentToken: z.string().trim().min(1).max(120).optional()
  })
  .strict();

export const bridgeBatchStatusSchema = z
  .object({
    workerId: z.string().trim().min(1).max(120),
    updates: z
      .array(
        z
          .object({
            taskId: z.number().int().positive(),
            status: z.enum(['staged', 'failed', 'pending', 'cancelled']),
            expectedAttempt: z.number().int().positive().optional(),
            error: z.string().trim().max(1000).nullable().optional(),
            transferNotAttempted: z.boolean().optional()
          })
          .strict()
      )
      .min(1)
      .max(MAX_BRIDGE_BATCH_ITEMS)
  })
  .strict();

export const retryStagingTasksSchema = z
  .object({
    taskIds: z.array(z.number().int().positive()).min(1).max(1000).optional(),
    batchId: z.string().trim().regex(batchIdPattern).optional(),
    releaseStuckClaims: z.boolean().optional(),
    includeFailed: z.boolean().optional()
  })
  .strict()
  .refine((v) => Boolean(v.batchId) || (Array.isArray(v.taskIds) && v.taskIds.length > 0), {
    message: '必须提供 taskIds 或 batchId。'
  });

const expectedTasksSchema = z.record(z.string().regex(/^[1-9]\d*$/), z.object({
  status: z.enum(['pending', 'claimed', 'failed', 'staged', 'downloaded']),
  attemptCount: z.number().int().nonnegative(),
  intentAt: z.string().max(80).nullable(),
  updatedAt: z.string().min(1).max(80),
  failureStage: z.enum(['after_transfer', 'publish_review']).optional()
}).strict());

// Parse old requests so protected-state errors still apply and missing snapshots
// get a refreshable 409. Every write checks the selection inside its transaction.
const stagingSelection = {
  taskIds: z.array(z.number().int().positive()).min(1).max(200),
  expectedTasks: expectedTasksSchema.optional()
};
const cancelBatchSchema = z.object({ expectedVersion: z.string().max(128).optional() }).strict();
export const cancelStagingTasksSchema = z.object(stagingSelection).strict();

export const resolveUnresolvedIntentTasksSchema = z
  .object({
    ...stagingSelection,
    resolution: z.enum(['mark_staged', 'confirm_not_saved_requeue', 'confirm_cancel']),
    note: z.string().trim().max(300).optional()
  })
  .strict();

type StagingSelectionRow = {
  id: number;
  status: UpstreamStagingTaskStatus;
  attempt_count: number;
  intent_token: string | null;
  intent_at: string | null;
  staged_at: string | null;
  updated_at: string;
};

function rejectChangedSelection(): never {
  throw new UpstreamStagingError(
    '暂存任务或转存意图已变化，或页面缺少核对信息。本次未修改任务，请刷新页面后重新核对并确认。',
    'STAGING_SELECTION_CHANGED',
    409
  );
}

function assertCurrentSelection(rows: StagingSelectionRow[], expected: z.infer<typeof expectedTasksSchema> | undefined) {
  if (!expected || Object.keys(expected).length !== rows.length) rejectChangedSelection();
  for (const row of rows) {
    const seen = expected[row.id];
    const failureStage = row.status === 'failed' && row.staged_at?.trim() ? 'after_transfer' : undefined;
    if (!seen || seen.status !== row.status || seen.attemptCount !== row.attempt_count ||
        seen.intentAt !== row.intent_at || seen.updatedAt !== row.updated_at || seen.failureStage !== failureStage) {
      rejectChangedSelection();
    }
  }
}

// Both reads are ordered by task id. Include tasks beyond the 50 displayed rows,
// and only the presence of unresolved evidence, never its private token.
function addBatchCancelState(hash: Hash, row: StagingSelectionRow, unresolved: boolean, needsReview: boolean) {
  // A failed unpack can return to downloaded without another transfer attempt.
  hash.update(JSON.stringify([row.id, row.status, row.attempt_count, row.intent_at, row.staged_at, row.updated_at, unresolved, needsReview]));
}

export const invalidateDeliverySchema = z
  .object({
    reason: z.string().trim().max(500).optional()
  })
  .strict();

type DeliveryRow = {
  id: number;
  subscription_id: number;
  creator_id: number;
  creator_name?: string;
  collection_title?: string;
  source_collection_id?: string;
  source: string;
  provider: string;
  share_url: string;
  root_folder_name: string | null;
  folder_depth: number;
  file_naming_profile: string;
  last_verified_at: string | null;
  last_file_count: number | null;
  status: UpstreamDeliveryStatus;
  invalidated_reason: string | null;
  created_at: string;
  updated_at: string;
};

function mapDeliveryRow(row: DeliveryRow): UpstreamDeliveryCacheView {
  return {
    id: Number(row.id),
    subscriptionId: Number(row.subscription_id),
    creatorId: Number(row.creator_id),
    ...(row.creator_name !== undefined ? { creatorName: row.creator_name } : {}),
    ...(row.collection_title !== undefined ? { collectionTitle: row.collection_title } : {}),
    ...(row.source_collection_id !== undefined ? { sourceCollectionId: row.source_collection_id } : {}),
    source: row.source,
    provider: row.provider,
    shareUrl: row.share_url,
    rootFolderName: row.root_folder_name,
    folderDepth: row.folder_depth === 0 ? 0 : 1,
    fileNamingProfile: row.file_naming_profile,
    lastVerifiedAt: row.last_verified_at,
    lastFileCount: row.last_file_count == null ? null : Number(row.last_file_count),
    status: row.status,
    invalidatedReason: row.invalidated_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export class UpstreamStagingService {
  constructor(
    private readonly db: DatabaseSync = databaseManager.connection,
    private readonly defaultGalleryRoot: string = appConfig.galleryRoot
  ) {}

  private readConfiguredUnpackInboxRoot(): string {
    try {
      const row = this.db
        .prepare('SELECT value FROM app_settings WHERE key=?')
        .get(UPSTREAM_UNPACK_SETTINGS_SETTING_KEY) as { value?: string } | undefined;
      if (row?.value) {
        const parsed = JSON.parse(row.value) as { unpackInboxRoot?: unknown };
        if (typeof parsed.unpackInboxRoot === 'string' && parsed.unpackInboxRoot.trim().length > 0) {
          return path.normalize(parsed.unpackInboxRoot.trim());
        }
      }
    } catch {
      // Fallback to sibling default when setting is missing or malformed.
    }
    return deriveDefaultUnpackInboxRoot(this.defaultGalleryRoot);
  }

  private readConfiguredCloudRootPath(): string {
    try {
      const row = this.db
        .prepare('SELECT value FROM app_settings WHERE key=?')
        .get(UPSTREAM_STAGING_CLOUD_ROOT_SETTING_KEY) as { value?: string } | undefined;
      if (row?.value && row.value.trim().length > 0) {
        return normalizeCloudRootPath(row.value);
      }
    } catch {
      // Fallback to default cloud staging root.
    }
    return DEFAULT_CLOUD_STAGING_ROOT;
  }

  private generateBatchId(nowDate = new Date()): string {
    const year = nowDate.getFullYear();
    const month = String(nowDate.getMonth() + 1).padStart(2, '0');
    const day = String(nowDate.getDate()).padStart(2, '0');
    const prefix = `${year}-${month}-${day}-b`;
    const rows = this.db
      .prepare('SELECT id FROM upstream_staging_batches WHERE id LIKE ?')
      .all(`${prefix}%`) as Array<{ id: string }>;
    let maxNum = 0;
    for (const row of rows) {
      const suffix = row.id.slice(prefix.length);
      if (/^\d+$/u.test(suffix)) {
        const parsed = Number(suffix);
        if (Number.isSafeInteger(parsed) && parsed > maxNum) maxNum = parsed;
      }
    }
    return `${prefix}${maxNum + 1}`;
  }

  /**
   * Probes volume health OUTSIDE any SQLite write transaction, matching the
   * archive-download-task-service.ts paradigm so write locks never block on disk I/O.
   */
  private evaluateVolumeGuardState(): {
    hasVolumeGuard: boolean;
    runtimeBlockedVolumeIds: number[];
    defaultIngestVolumeBlocked: boolean;
    creatorVolumeBlockedSql: string;
  } {
    const hasVolumeGuard =
      tableExists(this.db, 'storage_volumes') &&
      tableHasColumn(this.db, 'archive_catalog_local_creator_folders', 'volume_id');
    const runtimeBlockedVolumeIds: number[] = [];
    let defaultIngestVolumeBlocked = false;

    if (hasVolumeGuard) {
      const snapshot = volumeRegistryService.probeSnapshot(this.db, {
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
            info.volume.is_enabled === 0 ||
            info.volume.is_writable === 0 ||
            info.volume.access_mode !== 'read_write';
          const isUninitializedSingleTestPlaceholder =
            snapshot.volumes.length === 1 &&
            info.volume.is_primary === 1 &&
            (info.volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER ||
              (appConfig.nodeEnv === 'test' && info.uninitializedMissing)) &&
            info.indexedFolderCount === 0 &&
            !info.offlinePreserved &&
            !info.blocked;
          const runtimeBlocked =
            info.blocked || (!isUninitializedSingleTestPlaceholder && (info.offlinePreserved || !info.online));
          if (staticBlocked || runtimeBlocked) {
            const vid = Math.trunc(info.volume.id);
            runtimeBlockedVolumeIds.push(vid);
            blockedSet.add(vid);
          }
        }

        const defaultVol =
          snapshot.volumes.find((v) => v.volume.is_default_ingest_target === 1) ??
          snapshot.volumes.find((v) => v.volume.is_primary === 1) ??
          snapshot.volumes[0] ??
          null;
        defaultIngestVolumeBlocked = !defaultVol || blockedSet.has(Math.trunc(defaultVol.volume.id));
      }
    }

    const runtimeBlockedSql =
      runtimeBlockedVolumeIds.length > 0 ? ` OR lf.volume_id IN (${runtimeBlockedVolumeIds.join(',')})` : '';
    const unmappedDefaultBlockedSql = ` OR (
      EXISTS (SELECT 1 FROM storage_volumes)
      AND NOT EXISTS (
        SELECT 1
        FROM archive_catalog_local_creator_folders lf_any
        WHERE lf_any.creator_id = t.creator_id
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
          WHERE lf.creator_id = t.creator_id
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

  private resolveActiveDomainForSource(source: string): string | null {
    const row = this.db
      .prepare('SELECT active_domain, mirror_domains_json FROM upstream_sources WHERE source=?')
      .get(source) as { active_domain: string | null; mirror_domains_json: string } | undefined;
    if (!row) return null;
    if (row.active_domain) return row.active_domain;
    try {
      const parsed = JSON.parse(row.mirror_domains_json) as unknown;
      if (Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0].trim()) {
        return parsed[0].trim();
      }
    } catch {
      // Ignore malformed mirror json.
    }
    return null;
  }

  private refreshBatchStatusInTx(batchId: string, now: string): void {
    refreshUpstreamStagingBatchStatusInTx(this.db, batchId, now);
  }

  /**
   * R78-07a: Detects pre-staging tasks whose upstream target is no longer valid/needed:
   *  (a) missing or inactive entry / subscription / creator,
   *  (b) entry marked ignored (metadata_json.ignoredAt),
   *  (c) entry lacks a valid stageable numeric source_order (legacy unnumbered task), or
   *  (d) entry is already authoritatively fulfilled in archive_catalog_source_works.
   */
  private findStaleTaskReasonsInTx(
    taskIds: readonly number[],
    options: { includeOccupiedUnpack?: boolean } = {}
  ): Map<number, string> {
    const reasons = new Map<number, string>();
    const uniqueTaskIds = [...new Set(taskIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (uniqueTaskIds.length === 0) return reasons;

    const canCheckFulfillment =
      tableExists(this.db, 'archive_catalog_collections') &&
      tableExists(this.db, 'archive_catalog_source_works') &&
      tableExists(this.db, 'archive_catalog_local_fulfillments');
    const fulfilledStmt = canCheckFulfillment
      ? this.db.prepare(
          `SELECT 1
           FROM archive_catalog_collections col
           JOIN archive_catalog_source_works sw ON sw.collection_id = col.id
           WHERE col.source = ?
             AND col.source_collection_id = ?
             AND sw.source_work_id = ?
             AND sw.is_active = 1
             AND ${fulfillmentValidSql('sw')}
           LIMIT 1`
        )
      : null;

    for (const chunk of chunkArray(uniqueTaskIds, SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT t.id AS task_id,
                  t.source AS task_source,
                  t.source_collection_id AS task_source_collection_id,
                  e.id AS found_entry_id,
                  e.is_active AS entry_active,
                  e.entry_key AS entry_key,
                  e.source_order AS entry_source_order,
                  e.metadata_json AS entry_metadata_json,
                  s.id AS found_sub_id,
                  s.is_active AS sub_active,
                  s.source AS sub_source,
                  s.source_collection_id AS sub_source_collection_id,
                  c.id AS found_creator_id,
                  c.is_active AS creator_active
           FROM upstream_staging_tasks t
           LEFT JOIN upstream_catalog_entries e ON e.id = t.entry_id
           LEFT JOIN upstream_subscriptions s ON s.id = t.subscription_id
           LEFT JOIN archive_catalog_creators c ON c.id = t.creator_id
           WHERE t.id IN (${ph})`
        )
        .all(...chunk) as Array<{
        task_id: number;
        task_source: string;
        task_source_collection_id: string;
        found_entry_id: number | null;
        entry_active: number | null;
        entry_key: string | null;
        entry_source_order: number | null;
        entry_metadata_json: string | null;
        found_sub_id: number | null;
        sub_active: number | null;
        sub_source: string | null;
        sub_source_collection_id: string | null;
        found_creator_id: number | null;
        creator_active: number | null;
      }>;

      const occupiedUnpackByEntry = options.includeOccupiedUnpack
        ? loadOccupiedUnpackJobsByEntryId(this.db, {
            entryIds: rows
              .map((r) => (r.found_entry_id == null ? null : Number(r.found_entry_id)))
              .filter((id): id is number => id !== null)
          })
        : null;

      for (const row of rows) {
        const taskId = Number(row.task_id);
        if (
          row.found_entry_id == null ||
          Number(row.entry_active) !== 1 ||
          row.found_sub_id == null ||
          Number(row.sub_active) !== 1 ||
          row.found_creator_id == null ||
          Number(row.creator_active) !== 1
        ) {
          reasons.set(taskId, 'STALE_ENTRY_INACTIVE: 订阅、博主或上游快照条目已失效，自动取消待转存任务');
          continue;
        }

        let hasIgnoredAt = false;
        if (row.entry_metadata_json) {
          try {
            const parsed = JSON.parse(row.entry_metadata_json) as { ignoredAt?: unknown };
            hasIgnoredAt = typeof parsed?.ignoredAt === 'string' && parsed.ignoredAt.trim().length > 0;
          } catch {
            hasIgnoredAt = false;
          }
        }
        if (hasIgnoredAt) {
          reasons.set(taskId, 'STALE_ENTRY_IGNORED: 上游条目已标记忽略，自动取消待转存任务');
          continue;
        }

        if (!hasValidStageableSourceOrder(row.entry_source_order == null ? null : Number(row.entry_source_order))) {
          reasons.set(taskId, 'STALE_UNNUMBERED_ENTRY: 无编号条目不支持自动转存匹配，自动取消待转存任务');
          continue;
        }

        if (fulfilledStmt && row.entry_key) {
          const checkSource = (row.sub_source ?? row.task_source).trim().toLowerCase();
          const checkCollectionId = row.sub_source_collection_id ?? row.task_source_collection_id;
          const isFulfilled = Boolean(fulfilledStmt.get(checkSource, checkCollectionId, row.entry_key));
          if (isFulfilled) {
            reasons.set(taskId, 'STALE_ENTRY_FULFILLED: 条目已有权威本地满足记录，自动取消待转存任务');
            continue;
          }
        }

        if (occupiedUnpackByEntry?.has(Number(row.found_entry_id))) {
          reasons.set(
            taskId,
            'STALE_ENTRY_LOCAL_UNPACK_OCCUPIED: 条目已存在进行中、待入库或待人工复核的本地解包任务，自动取消重复待转存任务'
          );
        }
      }
    }

    return reasons;
  }

  getBridgeSummary() {
    if (!tableExists(this.db, 'upstream_staging_batches')) {
      return { activeBatches: [], bySource: [], byCreator: [], totals: { pending: 0, claimed: 0, staged: 0, failed: 0 } };
    }
    const activeBatches = this.db
      .prepare(
        `SELECT b.id, b.cloud_root_path, b.topology_mode, b.local_unpack_inbox_root, b.max_creators, b.status,
                b.created_at, b.updated_at,
                COUNT(DISTINCT t.creator_id) AS creator_count,
                SUM(CASE WHEN t.status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
                SUM(CASE WHEN t.status = 'claimed' THEN 1 ELSE 0 END) AS claimed_count,
                SUM(CASE WHEN t.status = 'staged' THEN 1 ELSE 0 END) AS staged_count,
                SUM(CASE WHEN t.status = 'failed' THEN 1 ELSE 0 END) AS failed_count
         FROM upstream_staging_batches b
         LEFT JOIN upstream_staging_tasks t ON t.batch_id = b.id
         WHERE b.status IN ('open', 'staging', 'staged')
         GROUP BY b.id
         ORDER BY b.created_at ASC, b.id ASC`
      )
      .all() as Array<Record<string, unknown>>;

    const bySource = this.db
      .prepare(
        `SELECT t.source,
                SUM(CASE WHEN t.status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
                SUM(CASE WHEN t.status = 'claimed' THEN 1 ELSE 0 END) AS claimed_count,
                SUM(CASE WHEN t.status = 'staged' THEN 1 ELSE 0 END) AS staged_count,
                SUM(CASE WHEN t.status = 'failed' THEN 1 ELSE 0 END) AS failed_count
         FROM upstream_staging_tasks t
         JOIN upstream_staging_batches b ON b.id = t.batch_id
         WHERE b.status IN ('open', 'staging', 'staged')
           AND t.status IN ('pending', 'claimed', 'staged', 'failed')
         GROUP BY t.source
         ORDER BY t.source ASC`
      )
      .all() as Array<Record<string, unknown>>;

    const byCreator = this.db
      .prepare(
        `SELECT t.creator_id, c.canonical_name AS creator_name, t.source, t.batch_id,
                SUM(CASE WHEN t.status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
                SUM(CASE WHEN t.status = 'claimed' THEN 1 ELSE 0 END) AS claimed_count,
                SUM(CASE WHEN t.status = 'staged' THEN 1 ELSE 0 END) AS staged_count,
                SUM(CASE WHEN t.status = 'failed' THEN 1 ELSE 0 END) AS failed_count
         FROM upstream_staging_tasks t
         JOIN upstream_staging_batches b ON b.id = t.batch_id
         JOIN archive_catalog_creators c ON c.id = t.creator_id
         WHERE b.status IN ('open', 'staging', 'staged')
           AND t.status IN ('pending', 'claimed', 'staged', 'failed')
         GROUP BY t.batch_id, t.creator_id, t.source
         ORDER BY b.created_at ASC, t.creator_id ASC`
      )
      .all() as Array<Record<string, unknown>>;

    const totals = { pending: 0, claimed: 0, staged: 0, failed: 0 };
    for (const row of bySource) {
      totals.pending += Number(row.pending_count ?? 0);
      totals.claimed += Number(row.claimed_count ?? 0);
      totals.staged += Number(row.staged_count ?? 0);
      totals.failed += Number(row.failed_count ?? 0);
    }

    return {
      activeBatches: activeBatches.map((b) => ({
        id: String(b.id),
        cloudRootPath: String(b.cloud_root_path),
        topologyMode: String(b.topology_mode) as UpstreamTopologyMode,
        localUnpackInboxRoot: String(b.local_unpack_inbox_root),
        maxCreators: Number(b.max_creators),
        status: String(b.status) as UpstreamBatchStatus,
        creatorCount: Number(b.creator_count ?? 0),
        pendingCount: Number(b.pending_count ?? 0),
        claimedCount: Number(b.claimed_count ?? 0),
        stagedCount: Number(b.staged_count ?? 0),
        failedCount: Number(b.failed_count ?? 0),
        createdAt: String(b.created_at),
        updatedAt: String(b.updated_at)
      })),
      bySource: bySource.map((row) => ({
        source: String(row.source),
        pending: Number(row.pending_count ?? 0),
        claimed: Number(row.claimed_count ?? 0),
        staged: Number(row.staged_count ?? 0),
        failed: Number(row.failed_count ?? 0)
      })),
      byCreator: byCreator.map((row) => ({
        creatorId: Number(row.creator_id),
        creatorName: String(row.creator_name),
        source: String(row.source),
        batchId: String(row.batch_id),
        pending: Number(row.pending_count ?? 0),
        claimed: Number(row.claimed_count ?? 0),
        staged: Number(row.staged_count ?? 0),
        failed: Number(row.failed_count ?? 0)
      })),
      totals
    };
  }

  claimForBridge(rawInput: unknown): UpstreamBridgeClaimResult | null {
    const input = bridgeClaimSchema.parse(rawInput);
    // Probe storage volume health strictly OUTSIDE the SQLite write transaction.
    const volumeGuard = this.evaluateVolumeGuardState();
    const now = new Date().toISOString();

    let anyStaleCancelled = false;
    const claimResult = runInWriteTransaction(this.db, 'upstream_staging_bridge_claim', () => {
      const filters: string[] = ["t.status = 'pending'", "b.status IN ('open', 'staging')"];
      const params: Array<string | number> = [];
      if (input.batchId) {
        filters.push('t.batch_id = ?');
        params.push(input.batchId);
      }

      // Compatibility guardrail for CosGalleryUpstreamStager v0.2.0:
      // when both `source` and `sources` are omitted ("All" mode on v0.2.0), default strictly to ['ecytt']
      // so non-ecytt pending tasks never cause head-of-line blocking on legacy extension versions.
      const normalizedSingle = input.source ? input.source.trim().toLowerCase() : null;
      const normalizedList = input.sources
        ? [...new Set(input.sources.map((s) => s.trim().toLowerCase()).filter(Boolean))]
        : null;
      let effectiveSources: string[];
      if (normalizedSingle && normalizedList) {
        effectiveSources = normalizedList.includes(normalizedSingle) ? [normalizedSingle] : [];
      } else if (normalizedList) {
        effectiveSources = normalizedList;
      } else if (normalizedSingle) {
        effectiveSources = [normalizedSingle];
      } else {
        effectiveSources = ['ecytt'];
      }
      if (effectiveSources.length === 0) return null;

      filters.push(`t.source IN (${effectiveSources.map(() => '?').join(',')})`);
      params.push(...effectiveSources);
      filters.push(`NOT (${volumeGuard.creatorVolumeBlockedSql})`);

      const selectSeedStmt = this.db.prepare(
        `SELECT t.batch_id, t.subscription_id
         FROM upstream_staging_tasks t
         JOIN upstream_staging_batches b ON b.id = t.batch_id
         WHERE ${filters.join(' AND ')}
         ORDER BY b.created_at ASC, t.id ASC
         LIMIT 1`
      );
      const selectPendingTasksStmt = this.db.prepare(
        `SELECT t.id, t.entry_id, t.source_order, t.expected_remote_filename,
                t.cloud_target_relative_dir, t.attempt_count,
                e.entry_key, e.clean_title, e.declared_bytes
         FROM upstream_staging_tasks t
         LEFT JOIN upstream_catalog_entries e ON e.id = t.entry_id
         WHERE t.batch_id = ?
           AND t.subscription_id = ?
           AND t.status = 'pending'
           AND NOT (${volumeGuard.creatorVolumeBlockedSql})
         ORDER BY COALESCE(t.source_order, 2147483647) ASC, t.id ASC
         LIMIT ?`
      );
      const cancelStaleTaskStmt = this.db.prepare(
        `UPDATE upstream_staging_tasks
         SET status = 'cancelled',
             claimed_by = NULL,
             claimed_at = NULL,
             intent_token = NULL,
             intent_at = NULL,
             completed_at = COALESCE(completed_at, ?),
             last_error = ?,
             updated_at = ?
         WHERE id = ? AND status = 'pending'`
      );

      // R78-07a: Loop forward inside the write tx so stale pending tasks are auto-cancelled
      // and NEVER cause head-of-line blocking for subsequent healthy batches/subscriptions.
      while (true) {
        const seed = selectSeedStmt.get(...params) as { batch_id: string; subscription_id: number } | undefined;
        if (!seed) return null;

        const taskRows = selectPendingTasksStmt.all(seed.batch_id, seed.subscription_id, input.limit) as Array<{
          id: number;
          entry_id: number;
          source_order: number | null;
          expected_remote_filename: string;
          cloud_target_relative_dir: string;
          attempt_count: number;
          entry_key: string | null;
          clean_title: string | null;
          declared_bytes: number | null;
        }>;

        if (taskRows.length === 0) return null;

        const staleReasons = this.findStaleTaskReasonsInTx(
          taskRows.map((row) => Number(row.id)),
          { includeOccupiedUnpack: true }
        );
        const healthyRows: typeof taskRows = [];
        let cancelledInIteration = 0;

        for (const row of taskRows) {
          const reason = staleReasons.get(Number(row.id));
          if (reason) {
            const res = cancelStaleTaskStmt.run(now, reason, now, row.id);
            if (Number(res.changes ?? 0) > 0) {
              cancelledInIteration += 1;
              anyStaleCancelled = true;
            }
          } else {
            healthyRows.push(row);
          }
        }

        if (healthyRows.length === 0) {
          this.refreshBatchStatusInTx(seed.batch_id, now);
          if (cancelledInIteration === 0) {
            return null;
          }
          continue;
        }

        const taskIds = healthyRows.map((row) => row.id);
        for (const chunk of chunkArray(taskIds, SQLITE_IN_CHUNK_SIZE)) {
          const ph = chunk.map(() => '?').join(',');
          this.db
            .prepare(
              `UPDATE upstream_staging_tasks
               SET status = 'claimed',
                   claimed_by = ?,
                   claimed_at = ?,
                   attempt_count = attempt_count + 1,
                   intent_token = NULL,
                   intent_at = NULL,
                   last_error = NULL,
                   updated_at = ?
               WHERE id IN (${ph})`
            )
            .run(input.workerId, now, now, ...chunk);
        }

        this.db
          .prepare(
            `UPDATE upstream_staging_batches
             SET status = CASE WHEN status = 'open' THEN 'staging' ELSE status END,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(now, seed.batch_id);
        if (cancelledInIteration > 0) {
          this.refreshBatchStatusInTx(seed.batch_id, now);
        }

        const batchRow = this.db
          .prepare(
            `SELECT id, cloud_root_path, topology_mode, local_unpack_inbox_root, status
             FROM upstream_staging_batches
             WHERE id = ?`
          )
          .get(seed.batch_id) as {
          id: string;
          cloud_root_path: string;
          topology_mode: UpstreamTopologyMode;
          local_unpack_inbox_root: string;
          status: UpstreamBatchStatus;
        };

        const subRow = this.db
          .prepare(
            `SELECT s.id, s.creator_id, c.canonical_name AS creator_name, s.source,
                    s.source_collection_id, s.wp_post_id, s.collection_title
             FROM upstream_subscriptions s
             JOIN archive_catalog_creators c ON c.id = s.creator_id
             WHERE s.id = ?`
          )
          .get(seed.subscription_id) as {
          id: number;
          creator_id: number;
          creator_name: string;
          source: string;
          source_collection_id: string;
          wp_post_id: number;
          collection_title: string;
        };

        const deliveryRow = this.db
          .prepare('SELECT * FROM upstream_collection_deliveries WHERE subscription_id = ?')
          .get(seed.subscription_id) as DeliveryRow | undefined;

        const activeDomain = this.resolveActiveDomainForSource(subRow.source);
        const sourceAdapter = getUpstreamAdapter(subRow.source);
        const collectionUrl = sourceAdapter
          ? sourceAdapter.buildCollectionUrl(activeDomain, subRow.source_collection_id)
          : buildMirrorPostUrl(activeDomain, subRow.source_collection_id);

        return {
          batch: {
            id: batchRow.id,
            cloudRootPath: batchRow.cloud_root_path,
            topologyMode: batchRow.topology_mode,
            localUnpackInboxRoot: batchRow.local_unpack_inbox_root,
            status: batchRow.status
          },
          subscription: {
            id: subRow.id,
            creatorId: subRow.creator_id,
            creatorName: subRow.creator_name,
            source: subRow.source,
            sourceCollectionId: subRow.source_collection_id,
            wpPostId: subRow.wp_post_id,
            collectionTitle: subRow.collection_title,
            collectionUrl
          },
          siteProfile: getUpstreamSiteProfile(subRow.source),
          cachedDelivery: deliveryRow ? mapDeliveryRow(deliveryRow) : null,
          cloudTargetRelativeDir: healthyRows[0]!.cloud_target_relative_dir,
          items: healthyRows.map((row) => ({
            taskId: Number(row.id),
            entryId: Number(row.entry_id),
            entryKey: row.entry_key ?? '',
            sourceOrder: row.source_order == null ? null : Number(row.source_order),
            expectedRemoteFilename: row.expected_remote_filename,
            title: row.clean_title ?? row.expected_remote_filename,
            declaredBytes: row.declared_bytes == null ? null : Number(row.declared_bytes),
            attemptCount: Number(row.attempt_count) + 1
          }))
        };
      }
    });

    if (claimResult !== null || anyStaleCancelled) {
      invalidateUpstreamRadarCache();
    }
    return claimResult;
  }

  upsertDeliveryCacheFromBridge(subscriptionId: number, rawInput: unknown): UpstreamDeliveryCacheView {
    const input = bridgeDeliveryCacheSchema.parse(rawInput);
    const cleanShareUrl = assertCleanBaiduShareUrl(input.shareUrl);
    const now = new Date().toISOString();

    return runInWriteTransaction(this.db, 'upstream_staging_upsert_delivery', () => {
      const sub = this.db
        .prepare('SELECT id, creator_id, source FROM upstream_subscriptions WHERE id = ?')
        .get(subscriptionId) as { id: number; creator_id: number; source: string } | undefined;
      if (!sub) {
        throw new UpstreamStagingError('上游订阅不存在。', 'SUBSCRIPTION_NOT_FOUND', 404);
      }

      const activeClaim = this.db
        .prepare(
          `SELECT id FROM upstream_staging_tasks
           WHERE subscription_id = ? AND status = 'claimed' AND claimed_by = ?
           LIMIT 1`
        )
        .get(subscriptionId, input.workerId) as { id: number } | undefined;
      if (!activeClaim) {
        throw new UpstreamStagingError(
          '当前执行器未持有该订阅的活动领取租约，不能写入分享档案缓存。',
          'DELIVERY_LEASE_REQUIRED',
          409
        );
      }

      const verifiedAt = input.status === 'active' ? now : null;
      this.db
        .prepare(
          `INSERT INTO upstream_collection_deliveries (
             subscription_id, creator_id, source, provider, share_url, root_folder_name,
             folder_depth, file_naming_profile, last_verified_at, last_file_count,
             status, invalidated_reason, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(subscription_id) DO UPDATE SET
             share_url = excluded.share_url,
             root_folder_name = COALESCE(excluded.root_folder_name, upstream_collection_deliveries.root_folder_name),
             folder_depth = excluded.folder_depth,
             file_naming_profile = excluded.file_naming_profile,
             last_verified_at = COALESCE(excluded.last_verified_at, upstream_collection_deliveries.last_verified_at),
             last_file_count = COALESCE(excluded.last_file_count, upstream_collection_deliveries.last_file_count),
             status = excluded.status,
             invalidated_reason = excluded.invalidated_reason,
             updated_at = excluded.updated_at`
        )
        .run(
          sub.id,
          sub.creator_id,
          sub.source,
          input.provider,
          cleanShareUrl,
          input.rootFolderName ?? null,
          input.folderDepth,
          input.fileNamingProfile,
          verifiedAt,
          input.lastFileCount ?? null,
          input.status,
          input.status === 'active' ? null : (input.invalidatedReason ?? null),
          now,
          now
        );

      const saved = this.db
        .prepare('SELECT * FROM upstream_collection_deliveries WHERE subscription_id = ?')
        .get(subscriptionId) as DeliveryRow;
      return mapDeliveryRow(saved);
    });
  }

  recordSaveIntent(batchId: string, rawInput: unknown): { batchId: string; intentToken: string; intentAt: string; updatedCount: number } {
    const input = bridgeSaveIntentSchema.parse(rawInput);
    const uniqueTaskIds = [...new Set(input.taskIds)];
    const intentToken = input.intentToken ?? randomUUID();
    const now = new Date().toISOString();

    return runInWriteTransaction(this.db, 'upstream_staging_save_intent', () => {
      const batch = this.db
        .prepare('SELECT id, status FROM upstream_staging_batches WHERE id = ?')
        .get(batchId) as { id: string; status: UpstreamBatchStatus } | undefined;
      if (!batch) {
        throw new UpstreamStagingError('暂存批次不存在。', 'BATCH_NOT_FOUND', 404);
      }
      if (batch.status === 'cancelled' || batch.status === 'completed') {
        throw new UpstreamStagingError('该暂存批次已结束，无法登记转存意图。', 'BATCH_CLOSED', 409);
      }

      const ph = uniqueTaskIds.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT id, batch_id, status, claimed_by, attempt_count
           FROM upstream_staging_tasks
           WHERE id IN (${ph})`
        )
        .all(...uniqueTaskIds) as Array<{
        id: number;
        batch_id: string;
        status: string;
        claimed_by: string | null;
        attempt_count: number;
      }>;

      if (rows.length !== uniqueTaskIds.length) {
        throw new UpstreamStagingError('部分暂存任务不存在，已拒绝登记转存意图。', 'TASK_NOT_FOUND', 404);
      }

      for (const row of rows) {
        if (row.batch_id !== batchId) {
          throw new UpstreamStagingError(`任务 #${row.id} 不属于批次 ${batchId}。`, 'BATCH_MISMATCH', 409);
        }
        if (row.status !== 'claimed' || row.claimed_by !== input.workerId) {
          throw new UpstreamStagingError(`任务 #${row.id} 领取租约已失效，请勿点击保存。`, 'LEASE_MISMATCH', 409);
        }
        const expectedAttempt = input.expectedAttempts?.[String(row.id)];
        if (expectedAttempt !== undefined && Number(row.attempt_count) !== expectedAttempt) {
          throw new UpstreamStagingError(`任务 #${row.id} 尝试次数已变化，请重新领取核对。`, 'ATTEMPT_MISMATCH', 409);
        }
      }

      this.db
        .prepare(
          `UPDATE upstream_staging_tasks
           SET intent_token = ?, intent_at = ?, updated_at = ?
           WHERE id IN (${ph})`
        )
        .run(intentToken, now, now, ...uniqueTaskIds);

      return { batchId, intentToken, intentAt: now, updatedCount: uniqueTaskIds.length };
    });
  }

  batchUpdateTaskStatus(rawInput: unknown): { updatedCount: number; batchIds: string[] } {
    const input = bridgeBatchStatusSchema.parse(rawInput);
    const seen = new Set<number>();
    for (const item of input.updates) {
      if (seen.has(item.taskId)) {
        throw new UpstreamStagingError(`批量更新中存在重复任务 ID #${item.taskId}。`, 'DUPLICATE_TASK_ID', 400);
      }
      seen.add(item.taskId);
    }

    const now = new Date().toISOString();
    const touchedBatchIds = new Set<string>();

    const result = runInWriteTransaction(this.db, 'upstream_staging_batch_status', () => {
      const taskIds = input.updates.map((u) => u.taskId);
      const existingById = new Map<
        number,
        {
          id: number;
          batch_id: string;
          status: UpstreamStagingTaskStatus;
          claimed_by: string | null;
          attempt_count: number;
          intent_token: string | null;
          intent_at: string | null;
          staged_at: string | null;
        }
      >();

      for (const chunk of chunkArray(taskIds, SQLITE_IN_CHUNK_SIZE)) {
        const ph = chunk.map(() => '?').join(',');
        const rows = this.db
          .prepare(
            `SELECT id, batch_id, status, claimed_by, attempt_count, intent_token, intent_at, staged_at
             FROM upstream_staging_tasks WHERE id IN (${ph})`
          )
          .all(...chunk) as Array<{
          id: number;
          batch_id: string;
          status: UpstreamStagingTaskStatus;
          claimed_by: string | null;
          attempt_count: number;
          intent_token: string | null;
          intent_at: string | null;
          staged_at: string | null;
        }>;
        for (const row of rows) existingById.set(Number(row.id), row);
      }

      for (const update of input.updates) {
        const existing = existingById.get(update.taskId);
        if (!existing) {
          throw new UpstreamStagingError(`暂存任务 #${update.taskId} 不存在。`, 'TASK_NOT_FOUND', 404);
        }
        if (existing.status !== 'claimed' || existing.claimed_by !== input.workerId) {
          throw new UpstreamStagingError(
            `暂存任务 #${update.taskId} 未由当前执行器持有（当前状态：${existing.status}）。`,
            'LEASE_MISMATCH',
            409
          );
        }
        if (update.expectedAttempt !== undefined && Number(existing.attempt_count) !== update.expectedAttempt) {
          throw new UpstreamStagingError(`暂存任务 #${update.taskId} 尝试次数不匹配。`, 'ATTEMPT_MISMATCH', 409);
        }
        // Never allow resetting a task with registered save intent back to 'pending' and wiping intent evidence.
        if (update.status === 'pending' && hasUnresolvedSaveIntent(existing)) {
          throw new UpstreamStagingError(
            `暂存任务 #${update.taskId} 已登记云端转存意图，不能直接退回待转存并清除转存证据；请上报实际转存结果（staged/failed）或交由人工核对处置。`,
            'UNRESOLVED_SAVE_INTENT',
            409
          );
        }
        // Never allow directly cancelling a task with unresolved save intent unless caller explicitly attests no transfer was attempted.
        if (update.status === 'cancelled' && hasUnresolvedSaveIntent(existing) && update.transferNotAttempted !== true) {
          throw new UpstreamStagingError(
            `暂存任务 #${update.taskId} 已登记云端转存意图，不能直接取消并释放占位；请上报实际转存结果（staged/failed）或在确认未尝试转存时标记 transferNotAttempted，或交由人工核对处置。`,
            'UNRESOLVED_SAVE_INTENT',
            409
          );
        }
      }

      const stmtStaged = this.db.prepare(
        `UPDATE upstream_staging_tasks
         SET status = 'staged', staged_at = ?, last_error = NULL, updated_at = ?
         WHERE id = ?`
      );
      const stmtPending = this.db.prepare(
        `UPDATE upstream_staging_tasks
         SET status = 'pending', claimed_by = NULL, claimed_at = NULL, intent_token = NULL, intent_at = NULL,
             last_error = ?, updated_at = ?
         WHERE id = ?`
      );
      const stmtFailedPreserveIntent = this.db.prepare(
        `UPDATE upstream_staging_tasks
         SET status = 'failed', last_error = ?, updated_at = ?
         WHERE id = ?`
      );
      const stmtFailedNotAttempted = this.db.prepare(
        `UPDATE upstream_staging_tasks
         SET status = 'failed', intent_token = NULL, intent_at = NULL, last_error = ?, updated_at = ?
         WHERE id = ?`
      );
      const stmtCancelled = this.db.prepare(
        `UPDATE upstream_staging_tasks
         SET status = 'cancelled', last_error = ?, completed_at = ?, updated_at = ?
         WHERE id = ?`
      );
      const stmtCancelledNotAttempted = this.db.prepare(
        `UPDATE upstream_staging_tasks
         SET status = 'cancelled', claimed_by = NULL, claimed_at = NULL, intent_token = NULL, intent_at = NULL,
             last_error = ?, completed_at = ?, updated_at = ?
         WHERE id = ?`
      );

      for (const update of input.updates) {
        const existing = existingById.get(update.taskId)!;
        touchedBatchIds.add(existing.batch_id);
        if (update.status === 'staged') {
          stmtStaged.run(now, now, update.taskId);
        } else if (update.status === 'pending') {
          stmtPending.run(update.error ?? null, now, update.taskId);
        } else if (update.status === 'failed') {
          if (update.transferNotAttempted === true) {
            stmtFailedNotAttempted.run(update.error ?? '转存失败', now, update.taskId);
          } else {
            stmtFailedPreserveIntent.run(update.error ?? '转存失败', now, update.taskId);
          }
        } else {
          if (update.transferNotAttempted === true) {
            stmtCancelledNotAttempted.run(update.error ?? null, now, now, update.taskId);
          } else {
            stmtCancelled.run(update.error ?? null, now, now, update.taskId);
          }
        }
      }

      for (const batchId of touchedBatchIds) {
        this.refreshBatchStatusInTx(batchId, now);
      }

      return { updatedCount: input.updates.length, batchIds: [...touchedBatchIds] };
    });

    invalidateUpstreamRadarCache();
    return result;
  }

  listBatches(options: { status?: UpstreamBatchStatus; limit?: number; activeFirst?: boolean } = {}): UpstreamStagingBatchView[] {
    if (!tableExists(this.db, 'upstream_staging_batches')) return [];
    const limit = Math.min(100, Math.max(1, options.limit ?? 30));
    const batches = (
      options.status
        ? this.db
            .prepare(
              `SELECT id, cloud_root_path, topology_mode, local_unpack_inbox_root, max_creators, status, created_at, updated_at
               FROM upstream_staging_batches
               WHERE status = ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`
            )
            .all(options.status, limit)
        : this.db
            .prepare(
              `SELECT id, cloud_root_path, topology_mode, local_unpack_inbox_root, max_creators, status, created_at, updated_at
               FROM upstream_staging_batches
               ORDER BY ${options.activeFirst ? "status IN ('completed', 'cancelled'), " : ''}created_at DESC, id DESC
               LIMIT ?`
            )
            .all(limit)
    ) as Array<{
      id: string;
      cloud_root_path: string;
      topology_mode: UpstreamTopologyMode;
      local_unpack_inbox_root: string;
      max_creators: number;
      status: UpstreamBatchStatus;
      created_at: string;
      updated_at: string;
    }>;

    return this.hydrateBatches(batches);
  }

  private hydrateBatches(
    batches: Array<{
      id: string;
      cloud_root_path: string;
      topology_mode: UpstreamTopologyMode;
      local_unpack_inbox_root: string;
      max_creators: number;
      status: UpstreamBatchStatus;
      created_at: string;
      updated_at: string;
    }>
  ): UpstreamStagingBatchView[] {
    if (batches.length === 0) return [];

    const nowMs = Date.now();
    const batchIds = batches.map((b) => b.id);
    const ph = batchIds.map(() => '?').join(',');
    const taskRows = this.db
      .prepare(
        `SELECT t.id, t.batch_id, t.creator_id, c.canonical_name AS creator_name, t.source,
                t.cloud_target_relative_dir, t.status, t.attempt_count, t.updated_at,
                t.claimed_at, t.intent_token, t.intent_at, t.staged_at
         FROM upstream_staging_tasks t
         JOIN archive_catalog_creators c ON c.id = t.creator_id
         WHERE t.batch_id IN (${ph})
         ORDER BY t.id ASC`
      )
      .all(...batchIds) as Array<StagingSelectionRow & {
      batch_id: string;
      creator_id: number;
      creator_name: string;
      source: string;
      cloud_target_relative_dir: string;
      claimed_at: string | null;
    }>;

    const countsByBatch = new Map<string, UpstreamStagingBatchCounts>();
    const cancelVersions = new Map(batchIds.map(id => [id, createHash('sha256')]));
    const failureStages = new Map<number, UpstreamStagingAttentionTask['failureStage']>();
    const creatorsByBatch = new Map<
      string,
      Map<
        string,
        {
          creatorId: number;
          creatorName: string;
          source: string;
          cloudTargetRelativeDir: string;
          totalTasks: number;
          stagedOrBeyond: number;
          failedTasks: number;
        }
      >
    >();

    for (const row of taskRows) {
      let counts = countsByBatch.get(row.batch_id);
      if (!counts) {
        counts = {
          total: 0,
          pending: 0,
          claimed: 0,
          staged: 0,
          downloaded: 0,
          unpacking: 0,
          unpacked: 0,
          ingested: 0,
          failed: 0,
          cancelled: 0,
          unresolvedIntent: 0,
          retryableFailed: 0,
          activeClaimed: 0,
          expiredClaimed: 0
        };
        countsByBatch.set(row.batch_id, counts);
      }
      counts.total += 1;
      counts[row.status] += 1;
      const unresolved = hasUnresolvedSaveIntent(row);
      const hasStagedTimestamp = typeof row.staged_at === 'string' && row.staged_at.trim().length > 0;
      if (unresolved) {
        counts.unresolvedIntent = (counts.unresolvedIntent ?? 0) + 1;
      } else if (row.status === 'failed') {
        const needsReview = hasUnresolvedPublishNeedsReviewForStagingTask(this.db, Number(row.id));
        if (needsReview || hasStagedTimestamp) {
          failureStages.set(Number(row.id), needsReview ? 'publish_review' : 'after_transfer');
          const key = needsReview ? 'publishReviewFailed' : 'postTransferFailed';
          counts[key] = (counts[key] ?? 0) + 1;
        } else {
          counts.retryableFailed = (counts.retryableFailed ?? 0) + 1;
        }
      } else if (row.status === 'claimed') {
        if (isClaimLeaseExpired(row.claimed_at, nowMs)) {
          counts.expiredClaimed = (counts.expiredClaimed ?? 0) + 1;
        } else {
          counts.activeClaimed = (counts.activeClaimed ?? 0) + 1;
        }
      }

      addBatchCancelState(cancelVersions.get(row.batch_id)!, row, unresolved, failureStages.get(row.id) === 'publish_review');
      let cmap = creatorsByBatch.get(row.batch_id);
      if (!cmap) {
        cmap = new Map();
        creatorsByBatch.set(row.batch_id, cmap);
      }
      const key = `${row.source}::${row.creator_id}`;
      let entry = cmap.get(key);
      if (!entry) {
        entry = {
          creatorId: Number(row.creator_id),
          creatorName: row.creator_name,
          source: row.source,
          cloudTargetRelativeDir: row.cloud_target_relative_dir,
          totalTasks: 0,
          stagedOrBeyond: 0,
          failedTasks: 0
        };
        cmap.set(key, entry);
      }
      if (row.status !== 'cancelled') {
        entry.totalTasks += 1;
        if (['staged', 'downloaded', 'unpacking', 'unpacked', 'ingested'].includes(row.status)) {
          entry.stagedOrBeyond += 1;
        }
        if (row.status === 'failed') {
          entry.failedTasks += 1;
        }
      }
    }

    const activeBatchIds = batches
      .filter((b) => b.status !== 'completed' && b.status !== 'cancelled')
      .map((b) => b.id);
    const attentionByBatch = new Map<string, UpstreamStagingAttentionTask[]>();

    if (activeBatchIds.length > 0) {
      const activePh = activeBatchIds.map(() => '?').join(',');
      const attentionRows = this.db
        .prepare(
          `SELECT t.id AS task_id, t.batch_id, t.entry_id, t.creator_id, c.canonical_name AS creator_name,
                  t.source, t.source_order, t.expected_remote_filename,
                  COALESCE(e.clean_title, e.raw_title, t.expected_remote_filename) AS title,
                  t.status, t.attempt_count, t.claimed_by, t.claimed_at, t.intent_token, t.intent_at, t.staged_at,
                  t.last_error, t.updated_at
           FROM upstream_staging_tasks t
           JOIN archive_catalog_creators c ON c.id = t.creator_id
           LEFT JOIN upstream_catalog_entries e ON e.id = t.entry_id
           WHERE t.batch_id IN (${activePh})
             AND t.status IN ('failed', 'pending', 'claimed')
           ORDER BY
             CASE
               WHEN t.status IN ('claimed', 'failed')
                 AND t.intent_token IS NOT NULL AND trim(t.intent_token) <> ''
                 AND t.staged_at IS NULL
               THEN 0
               WHEN t.status = 'failed' THEN 1
               WHEN t.status = 'claimed' THEN 2
               ELSE 3
             END ASC,
             t.updated_at DESC,
             t.id ASC`
        )
        .all(...activeBatchIds) as Array<{
        task_id: number;
        batch_id: string;
        entry_id: number;
        creator_id: number;
        creator_name: string;
        source: string;
        source_order: number | null;
        expected_remote_filename: string;
        title: string;
        status: 'failed' | 'pending' | 'claimed';
        attempt_count: number;
        claimed_by: string | null;
        claimed_at: string | null;
        intent_token: string | null;
        intent_at: string | null;
        staged_at: string | null;
        last_error: string | null;
        updated_at: string;
      }>;

      for (const row of attentionRows) {
        let list = attentionByBatch.get(row.batch_id);
        if (!list) {
          list = [];
          attentionByBatch.set(row.batch_id, list);
        }
        if (list.length >= 50) continue;
        const unresolved = hasUnresolvedSaveIntent(row);
        list.push({
          taskId: Number(row.task_id),
          entryId: Number(row.entry_id),
          creatorId: Number(row.creator_id),
          creatorName: row.creator_name,
          source: row.source,
          sourceOrder: row.source_order == null ? null : Number(row.source_order),
          expectedRemoteFilename: row.expected_remote_filename,
          title: row.title,
          status: row.status,
          attemptCount: Number(row.attempt_count ?? 0),
          claimedBy: row.claimed_by,
          claimedAt: row.claimed_at,
          intentAt: row.intent_at,
          hasUnresolvedSaveIntent: unresolved,
          failureStage: failureStages.get(Number(row.task_id)),
          claimExpired: row.status === 'claimed' ? isClaimLeaseExpired(row.claimed_at, nowMs) : false,
          lastError: row.last_error,
          updatedAt: row.updated_at
        });
      }
    }

    return batches.map((b) => {
      const counts = countsByBatch.get(b.id) ?? {
        total: 0,
        pending: 0,
        claimed: 0,
        staged: 0,
        downloaded: 0,
        unpacking: 0,
        unpacked: 0,
        ingested: 0,
        failed: 0,
        cancelled: 0,
        unresolvedIntent: 0,
        retryableFailed: 0,
        activeClaimed: 0,
        expiredClaimed: 0
      };
      const creators = [...(creatorsByBatch.get(b.id)?.values() ?? [])];
      const activeCreatorIds = new Set(creators.filter((c) => c.totalTasks > 0).map((c) => c.creatorId));
      const isActiveBatch = b.status !== 'completed' && b.status !== 'cancelled';
      return {
        id: b.id,
        cancelVersion: cancelVersions.get(b.id)!.digest('hex'),
        cloudRootPath: b.cloud_root_path,
        topologyMode: b.topology_mode,
        localUnpackInboxRoot: b.local_unpack_inbox_root,
        maxCreators: Number(b.max_creators),
        status: b.status,
        creatorCount: activeCreatorIds.size,
        creators,
        counts,
        ...(isActiveBatch ? { attentionTasks: attentionByBatch.get(b.id) ?? [] } : {}),
        createdAt: b.created_at,
        updatedAt: b.updated_at
      };
    });
  }

  getBatch(batchId: string): UpstreamStagingBatchView | null {
    if (!tableExists(this.db, 'upstream_staging_batches')) return null;
    const row = this.db
      .prepare(
        `SELECT id, cloud_root_path, topology_mode, local_unpack_inbox_root, max_creators, status, created_at, updated_at
         FROM upstream_staging_batches
         WHERE id = ?`
      )
      .get(batchId) as
      | {
          id: string;
          cloud_root_path: string;
          topology_mode: UpstreamTopologyMode;
          local_unpack_inbox_root: string;
          max_creators: number;
          status: UpstreamBatchStatus;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    return this.hydrateBatches([row])[0] ?? null;
  }

  private assertSourceSupportsAutomatedStaging(source: string): void {
    const normalized = source.trim().toLowerCase();
    const adapter = getUpstreamAdapter(normalized);
    if (!adapter) {
      throw new UpstreamStagingError(`不支持的上游资源站适配器：${source}`, 'UNSUPPORTED_SOURCE', 404);
    }
    if (!adapter.supportsAutomatedStaging) {
      throw new UpstreamStagingError(
        `上游源「${adapter.defaultDisplayName}（${normalized}）」暂未开放自动转存，请先通过原帖下载并在「转存与解包」手动解包入库。`,
        'SOURCE_AUTOMATED_STAGING_UNSUPPORTED',
        400
      );
    }
  }

  createOrAppendBatch(rawInput: unknown): CreateOrAppendStagingBatchResult {
    const input = createBatchSchema.parse(rawInput);
    const now = new Date().toISOString();
    const defaultCloudRoot = this.readConfiguredCloudRootPath();
    const unpackInboxRoot = this.readConfiguredUnpackInboxRoot();

    if (input.source) {
      this.assertSourceSupportsAutomatedStaging(input.source);
    }

    // Resolve and validate eligible net-missing entries strictly outside the write transaction.
    let skippedIneligibleCount = 0;
    let skippedUnnumberedCount = 0;
    const subscriptionsWithoutWorkMatching = new Set<number>();
    const peerMatchesByCandidateEntryId = new Map<number, UpstreamPeerEntryMatch[]>();
    let resolvedEntryIds: number[] = [...new Set(input.entryIds ?? [])];
    if (resolvedEntryIds.length > 0) {
      const lookupRows: Array<{
        entry_id: number;
        subscription_id: number;
        creator_id: number;
        source: string;
        source_order: number | null;
        metadata_json: string | null;
      }> = [];
      for (const chunk of chunkArray(resolvedEntryIds, SQLITE_IN_CHUNK_SIZE)) {
        const ph = chunk.map(() => '?').join(',');
        const rows = this.db
          .prepare(
            `SELECT e.id AS entry_id, e.subscription_id, s.creator_id, s.source, e.source_order, e.metadata_json
             FROM upstream_catalog_entries e
             JOIN upstream_subscriptions s ON s.id = e.subscription_id
             JOIN archive_catalog_creators c ON c.id = s.creator_id
             WHERE e.id IN (${ph}) AND e.is_active = 1 AND s.is_active = 1 AND c.is_active = 1`
          )
          .all(...chunk) as Array<{
          entry_id: number;
          subscription_id: number;
          creator_id: number;
          source: string;
          source_order: number | null;
          metadata_json: string | null;
        }>;
        lookupRows.push(...rows);
      }

      if (lookupRows.length === 0) {
        throw new UpstreamStagingError('未找到有效的上游快照条目。', 'ENTRIES_NOT_FOUND', 404);
      }

      for (const row of lookupRows) {
        this.assertSourceSupportsAutomatedStaging(row.source);
      }

      if (input.source) {
        const expectedSource = input.source.toLowerCase();
        if (lookupRows.some((row) => row.source.toLowerCase() !== expectedSource)) {
          throw new UpstreamStagingError(`所选条目与指定上游来源 ${expectedSource} 不一致。`, 'SOURCE_MISMATCH', 400);
        }
      }

      // §9.2: Batch reconcile all distinct subscriptions in ONE call instead of N per-subscription queries.
      const radar = new UpstreamRadarService(this.db);
      const distinctSubIds = [...new Set(lookupRows.map((row) => Number(row.subscription_id)))];
      const recBySubId = radar.getSubscriptionsReconciliationBatch(distinctSubIds, {
        includePeerMatches: true,
        subscriptionsWithoutWorkMatching
      });

      // Live reconciliation re-check: exclude ignored or already fulfilled/owned entries,
      // while preserving explicit single-entry override for placeholder entries still in netMissing.
      const eligibleNetMissingIds = new Set<number>();
      for (const subId of distinctSubIds) {
        const rec = recBySubId.get(subId);
        if (!rec) continue;
        for (const item of rec.buckets.netMissing) {
          eligibleNetMissingIds.add(item.entryId);
          if (item.peerMatches && item.peerMatches.length > 0) {
            peerMatchesByCandidateEntryId.set(item.entryId, item.peerMatches);
          }
        }
      }

      const lookupById = new Map<number, (typeof lookupRows)[number]>();
      for (const row of lookupRows) {
        lookupById.set(Number(row.entry_id), row);
      }

      const validatedIds: number[] = [];
      for (const entryId of resolvedEntryIds) {
        const row = lookupById.get(entryId);
        if (!row) {
          skippedIneligibleCount += 1;
          continue;
        }
        let hasIgnoredAt = false;
        if (row.metadata_json) {
          try {
            const parsed = JSON.parse(row.metadata_json) as { ignoredAt?: unknown };
            hasIgnoredAt = typeof parsed?.ignoredAt === 'string' && parsed.ignoredAt.trim().length > 0;
          } catch {
            hasIgnoredAt = false;
          }
        }
        if (hasIgnoredAt || !eligibleNetMissingIds.has(entryId)) {
          skippedIneligibleCount += 1;
          continue;
        }
        // R78-06: Exclude unnumbered entries from automated staging.
        const orderVal = row.source_order == null ? null : Number(row.source_order);
        if (!hasValidStageableSourceOrder(orderVal)) {
          skippedUnnumberedCount += 1;
          continue;
        }
        validatedIds.push(entryId);
      }

      resolvedEntryIds = validatedIds;
    } else if (input.subscriptionIds && input.subscriptionIds.length > 0) {
      const radar = new UpstreamRadarService(this.db);
      const uniqueInputSubIds = [...new Set(input.subscriptionIds)];
      const subRows: Array<{ id: number; creator_id: number; source: string }> = [];
      for (const chunk of chunkArray(uniqueInputSubIds, SQLITE_IN_CHUNK_SIZE)) {
        const ph = chunk.map(() => '?').join(',');
        const rows = this.db
          .prepare(
            `SELECT s.id, s.creator_id, s.source
             FROM upstream_subscriptions s
             JOIN archive_catalog_creators c ON c.id = s.creator_id
             WHERE s.id IN (${ph}) AND s.is_active = 1 AND c.is_active = 1`
          )
          .all(...chunk) as Array<{ id: number; creator_id: number; source: string }>;
        subRows.push(...rows);
      }
      const subById = new Map<number, (typeof subRows)[number]>();
      for (const sub of subRows) {
        subById.set(Number(sub.id), sub);
      }
      const orderedSubs = uniqueInputSubIds
        .map((id) => subById.get(id))
        .filter((sub): sub is (typeof subRows)[number] => sub !== undefined);
      for (const sub of orderedSubs) {
        this.assertSourceSupportsAutomatedStaging(sub.source);
      }
      if (input.source) {
        const expectedSource = input.source.toLowerCase();
        if (orderedSubs.some((sub) => sub.source.toLowerCase() !== expectedSource)) {
          throw new UpstreamStagingError(`所选订阅与指定上游来源 ${expectedSource} 不一致。`, 'SOURCE_MISMATCH', 400);
        }
      }

      // §9.2: Single batch reconciliation across all selected subscriptions.
      const recBySubId =
        orderedSubs.length > 0
          ? radar.getSubscriptionsReconciliationBatch(
              orderedSubs.map((sub) => Number(sub.id)),
              { includePeerMatches: true, subscriptionsWithoutWorkMatching }
            )
          : new Map();
      const collected: number[] = [];
      for (const sub of orderedSubs) {
        const rec = recBySubId.get(Number(sub.id));
        if (!rec) continue;
        for (const item of rec.buckets.netMissing) {
          if (item.isUpstreamPlaceholder) continue;
          if (!hasValidStageableSourceOrder(item.sourceOrder)) {
            skippedUnnumberedCount += 1;
            continue;
          }
          if (!item.stagingStatus && !item.unpackStatus) {
            collected.push(item.entryId);
            if (item.peerMatches && item.peerMatches.length > 0) {
              peerMatchesByCandidateEntryId.set(item.entryId, item.peerMatches);
            }
          }
        }
      }
      resolvedEntryIds = [...new Set(collected)];
    }

    if (resolvedEntryIds.length === 0) {
      if (skippedUnnumberedCount > 0 && skippedIneligibleCount === 0) {
        throw new UpstreamStagingError(
          '所选无编号条目暂不支持自动转存匹配，没有可加入暂存批次的带编号净缺失条目；请下载后通过安全解包台手动绑定解包。',
          'NO_ELIGIBLE_ENTRIES',
          400
        );
      }
      throw new UpstreamStagingError('所选范围内没有可加入暂存批次的新增净缺失条目。', 'NO_ELIGIBLE_ENTRIES', 400);
    }

    const txResult = runInWriteTransaction(this.db, 'upstream_staging_create_batch', () => {
      type CandidateEntry = {
        entry_id: number;
        subscription_id: number;
        creator_id: number;
        creator_name: string;
        source: string;
        source_collection_id: string;
        source_order: number | null;
        entry_key: string;
        clean_title: string;
        raw_title: string;
        media_summary: string | null;
        declared_images: number | null;
        declared_videos: number | null;
        declared_bytes: number | null;
        metadata_json: string | null;
      };

      const candidateById = new Map<number, CandidateEntry>();
      for (const chunk of chunkArray(resolvedEntryIds, SQLITE_IN_CHUNK_SIZE)) {
        const ph = chunk.map(() => '?').join(',');
        const rows = this.db
          .prepare(
            `SELECT e.id AS entry_id, e.subscription_id, s.creator_id, c.canonical_name AS creator_name,
                    s.source, s.source_collection_id, e.source_order, e.entry_key, e.clean_title, e.metadata_json,
                    e.raw_title, e.media_summary, e.declared_images, e.declared_videos, e.declared_bytes
             FROM upstream_catalog_entries e
             JOIN upstream_subscriptions s ON s.id = e.subscription_id
             JOIN archive_catalog_creators c ON c.id = s.creator_id
             WHERE e.id IN (${ph}) AND e.is_active = 1 AND s.is_active = 1 AND c.is_active = 1`
          )
          .all(...chunk) as CandidateEntry[];
        for (const row of rows) {
          candidateById.set(Number(row.entry_id), row);
        }
      }
      // Preserve caller's resolvedEntryIds order so intra-request cross-site dedup is deterministic.
      const candidateEntries: CandidateEntry[] = [];
      for (const id of resolvedEntryIds) {
        const row = candidateById.get(id);
        if (row) candidateEntries.push(row);
      }

      if (candidateEntries.length === 0) {
        throw new UpstreamStagingError('未找到有效的上游快照条目。', 'ENTRIES_NOT_FOUND', 404);
      }

      for (const row of candidateEntries) {
        this.assertSourceSupportsAutomatedStaging(row.source);
      }

      if (input.source) {
        const expectedSource = input.source.toLowerCase();
        if (candidateEntries.some((row) => row.source.toLowerCase() !== expectedSource)) {
          throw new UpstreamStagingError(`所选条目与指定上游来源 ${expectedSource} 不一致。`, 'SOURCE_MISMATCH', 400);
        }
      }

      // Guard inside write tx against concurrent ignore or source_order clearing right before entering tx
      const nonIgnoredCandidates: CandidateEntry[] = [];
      let txSkippedIneligibleCount = skippedIneligibleCount;
      let txSkippedUnnumberedCount = skippedUnnumberedCount;
      let skippedPlaceholder = false;
      for (const row of candidateEntries) {
        let hasIgnoredAt = false;
        if (row.metadata_json) {
          try {
            const parsed = JSON.parse(row.metadata_json) as { ignoredAt?: unknown };
            hasIgnoredAt = typeof parsed?.ignoredAt === 'string' && parsed.ignoredAt.trim().length > 0;
          } catch {
            hasIgnoredAt = false;
          }
        }
        if (hasIgnoredAt) {
          txSkippedIneligibleCount += 1;
          continue;
        }
        // Only a manual entry selection opts into placeholders. Retrying a partially
        // successful subscription uses IDs but retains the automatic selection rules.
        // Recheck the snapshot under the write lock, including radar's title-suffix evidence.
        if (!input.entryIds?.length || input.excludeUpstreamPlaceholders) {
          const fallback = subscriptionsWithoutWorkMatching.has(row.subscription_id)
            ? resolveMediaWithoutWorkMatching(row)
            : stripRuntimeTitleNoise(row.clean_title).fallbackMedia;
          if (isUpstreamMissingPlaceholder({
            cleanTitle: row.clean_title,
            rawTitle: row.raw_title,
            mediaSummary: row.media_summary ?? fallback?.mediaSummary,
            declaredImages: row.declared_images ?? fallback?.declaredImages,
            declaredVideos: row.declared_videos ?? fallback?.declaredVideos,
            declaredBytes: row.declared_bytes ?? fallback?.declaredBytes
          })) {
            skippedPlaceholder = true;
            txSkippedIneligibleCount += 1;
            continue;
          }
        }
        const orderVal = row.source_order == null ? null : Number(row.source_order);
        if (!hasValidStageableSourceOrder(orderVal)) {
          txSkippedUnnumberedCount += 1;
          continue;
        }
        nonIgnoredCandidates.push(row);
      }
      if (nonIgnoredCandidates.length === 0) {
        if (skippedPlaceholder) {
          throw new UpstreamStagingError('上游暂缺占位未加入。如需加入，请刷新详情并核对后手动勾选。', 'NO_ELIGIBLE_ENTRIES', 400);
        }
        if (txSkippedUnnumberedCount > 0 && txSkippedIneligibleCount === 0) {
          throw new UpstreamStagingError(
            '所选无编号条目暂不支持自动转存匹配，没有可加入暂存批次的带编号净缺失条目；请下载后通过安全解包台手动绑定解包。',
            'NO_ELIGIBLE_ENTRIES',
            400
          );
        }
        throw new UpstreamStagingError('所选范围内没有可加入暂存批次的新增净缺失条目。', 'NO_ELIGIBLE_ENTRIES', 400);
      }

      // R78-08: Check BOTH existing occupying staging tasks AND local unpack jobs for these entries
      // via the shared occupancy helpers (aligned with radar reconciliation, pending-feed & computePipelineSummary).
      const candidateEntryIds = nonIgnoredCandidates.map((c) => c.entry_id);
      const occupiedStagingByEntry = loadOccupiedStagingTasksByEntryId(this.db, {
        entryIds: candidateEntryIds
      });
      const occupiedUnpackByEntry = loadOccupiedUnpackJobsByEntryId(this.db, {
        entryIds: candidateEntryIds
      });

      const nonOccupiedCandidates = nonIgnoredCandidates.filter(
        (c) => !occupiedStagingByEntry.has(c.entry_id) && !occupiedUnpackByEntry.has(c.entry_id)
      );
      const skippedActiveCount = nonIgnoredCandidates.length - nonOccupiedCandidates.length;

      // Resolve target batch & existing batch tasks FIRST so same-batch filename collision screening
      // completes BEFORE intra-request cross-site peer dedup (preventing rejected colliding entries
      // from falsely suppressing valid peer entries, and supplying the concrete targetBatchId).
      const targetBatchId = input.batchId ?? this.generateBatchId();
      let topologyMode: UpstreamTopologyMode = input.topologyMode ?? 'batch_flat_source';
      let maxCreators = input.maxCreators ?? DEFAULT_BATCH_MAX_CREATORS;
      const cloudRootPath = input.cloudRootPath ? normalizeCloudRootPath(input.cloudRootPath) : defaultCloudRoot;

      const existingBatch = this.db
        .prepare(
          `SELECT id, cloud_root_path, topology_mode, local_unpack_inbox_root, max_creators, status
           FROM upstream_staging_batches WHERE id = ?`
        )
        .get(targetBatchId) as
        | {
            id: string;
            cloud_root_path: string;
            topology_mode: UpstreamTopologyMode;
            local_unpack_inbox_root: string;
            max_creators: number;
            status: UpstreamBatchStatus;
          }
        | undefined;

      const existingCreatorIds = new Set<number>();
      const existingBatchTasksByFilename = new Map<string, Array<{ taskId: number; entryId: number }>>();
      if (existingBatch) {
        if (existingBatch.status === 'cancelled' || existingBatch.status === 'completed') {
          throw new UpstreamStagingError(`批次 ${targetBatchId} 已关闭，不能继续追加。`, 'BATCH_CLOSED', 409);
        }
        topologyMode = existingBatch.topology_mode;
        maxCreators = Number(existingBatch.max_creators);
        const existingTaskRows = this.db
          .prepare(
            `SELECT id, entry_id, creator_id, source, expected_remote_filename
             FROM upstream_staging_tasks
             WHERE batch_id = ? AND status <> 'cancelled'
             ORDER BY id ASC`
          )
          .all(targetBatchId) as Array<{
          id: number;
          entry_id: number;
          creator_id: number;
          source: string;
          expected_remote_filename: string;
        }>;
        for (const r of existingTaskRows) {
          const creatorId = Number(r.creator_id);
          existingCreatorIds.add(creatorId);
          const key = buildStagingBatchFilenameKey(targetBatchId, r.source, creatorId, r.expected_remote_filename);
          const bucket = existingBatchTasksByFilename.get(key) ?? [];
          bucket.push({ taskId: Number(r.id), entryId: Number(r.entry_id) });
          existingBatchTasksByFilename.set(key, bucket);
        }
      }

      // 1) Filter entries whose cross-site peer is ALREADY in-flight in DB (staging OR local unpack)
      //    before computing same-request filename groups
      //    (a skipped DB-peer entry should never cause an unrelated entry in the same request to collide with it).
      const dbPeerSkippedEntries: SkippedPeerInFlightEntry[] = [];
      let afterDbPeerFilter = nonOccupiedCandidates;
      const occupiedPeerByEntry = new Map<number, { taskId: number; entryId: number; batchId: string; status: string }>();
      const occupiedPeerUnpackByEntry = new Map<
        number,
        { jobId: number; entryId: number; status: OccupiedUnpackJobStatus }
      >();
      if (!input.allowPeerDuplicate && peerMatchesByCandidateEntryId.size > 0 && nonOccupiedCandidates.length > 0) {
        const allPeerIds = new Set<number>();
        for (const cand of nonOccupiedCandidates) {
          for (const pm of peerMatchesByCandidateEntryId.get(cand.entry_id) ?? []) {
            allPeerIds.add(pm.entryId);
          }
        }
        if (allPeerIds.size > 0) {
          const peerIdList = [...allPeerIds];
          for (const [k, v] of loadOccupiedStagingTasksByEntryId(this.db, { entryIds: peerIdList }).entries()) {
            occupiedPeerByEntry.set(k, v);
          }
          for (const [k, v] of loadOccupiedUnpackJobsByEntryId(this.db, { entryIds: peerIdList }).entries()) {
            occupiedPeerUnpackByEntry.set(k, { jobId: v.jobId, entryId: v.entryId, status: v.status });
          }
        }
        const keptAfterDbPeer: CandidateEntry[] = [];
        for (const cand of nonOccupiedCandidates) {
          const peerList = peerMatchesByCandidateEntryId.get(cand.entry_id);
          if (!peerList || peerList.length === 0) {
            keptAfterDbPeer.push(cand);
            continue;
          }
          const activeDbPeers = peerList
            .map((pm) => {
              const liveStaging = occupiedPeerByEntry.get(pm.entryId);
              const liveUnpack = occupiedPeerUnpackByEntry.get(pm.entryId);
              if (!liveStaging && !liveUnpack) return null;
              return {
                source: pm.source,
                subscriptionId: pm.subscriptionId,
                entryId: pm.entryId,
                sourceOrderLabel: pm.sourceOrderLabel,
                stagingStatus: liveStaging?.status ?? null,
                stagingBatchId: liveStaging?.batchId ?? null,
                ...(liveUnpack ? { unpackJobId: liveUnpack.jobId, unpackStatus: liveUnpack.status } : {})
              };
            })
            .filter((item): item is NonNullable<typeof item> => item !== null);
          if (activeDbPeers.length > 0) {
            dbPeerSkippedEntries.push({
              entryId: Number(cand.entry_id),
              creatorId: Number(cand.creator_id),
              creatorName: cand.creator_name,
              source: cand.source.toLowerCase(),
              sourceOrder: cand.source_order == null ? null : Number(cand.source_order),
              cleanTitle: cand.clean_title,
              peerMatches: activeDbPeers
            });
            continue;
          }
          keptAfterDbPeer.push(cand);
        }
        afterDbPeerFilter = keptAfterDbPeer;
      }

      // 2) §4.3: Detect same-batch target filename collisions (e.g. dual NO.263 entries collapsing onto "263")
      //    BEFORE intra-request cross-site dedup so rejected colliding entries never suppress valid cross-site peers.
      type PreparedCandidate = CandidateEntry & {
        expectedFilename: string;
        filenameKey: string;
      };
      const preparedCandidates: PreparedCandidate[] = afterDbPeerFilter.map((entry) => {
        const expectedFilename = deriveExpectedRemoteFilename(entry.source, entry.source_order, entry.entry_key);
        return {
          ...entry,
          expectedFilename,
          filenameKey: buildStagingBatchFilenameKey(targetBatchId, entry.source, entry.creator_id, expectedFilename)
        };
      });

      const requestGroupsByFilename = new Map<string, PreparedCandidate[]>();
      for (const candidate of preparedCandidates) {
        const group = requestGroupsByFilename.get(candidate.filenameKey) ?? [];
        group.push(candidate);
        requestGroupsByFilename.set(candidate.filenameKey, group);
      }

      const collisionFreeCandidates: PreparedCandidate[] = [];
      const skippedAmbiguousTargets: SkippedAmbiguousStagingTarget[] = [];

      for (const candidate of preparedCandidates) {
        const requestGroup = requestGroupsByFilename.get(candidate.filenameKey) ?? [];
        const existingConflicts = existingBatchTasksByFilename.get(candidate.filenameKey) ?? [];
        const hasDuplicateInRequest = requestGroup.length > 1;
        const hasExistingConflict = existingConflicts.length > 0;
        if (hasDuplicateInRequest || hasExistingConflict) {
          const reason: AmbiguousStagingTargetReason = hasExistingConflict
            ? 'conflicts_with_existing_batch_task'
            : 'duplicate_in_request';
          skippedAmbiguousTargets.push({
            entryId: Number(candidate.entry_id),
            entryKey: candidate.entry_key,
            creatorId: Number(candidate.creator_id),
            creatorName: candidate.creator_name,
            source: candidate.source.toLowerCase(),
            sourceOrder: candidate.source_order == null ? null : Number(candidate.source_order),
            expectedRemoteFilename: candidate.expectedFilename,
            reason,
            conflictingTaskIds: existingConflicts.map((c) => c.taskId),
            conflictingEntryIds: [
              ...new Set([
                ...existingConflicts.map((c) => c.entryId),
                ...requestGroup.map((c) => Number(c.entry_id)).filter((id) => id !== Number(candidate.entry_id))
              ])
            ]
          });
          continue;
        }
        collisionFreeCandidates.push(candidate);
      }

      // 3) Intra-request cross-site dedup strictly over collision-free entries (preserving caller's entryIds order
      //    and reporting the concrete targetBatchId).
      const skippedPeerInFlightEntries: SkippedPeerInFlightEntry[] = [...dbPeerSkippedEntries];
      const toInsert: PreparedCandidate[] = [];
      if (!input.allowPeerDuplicate && peerMatchesByCandidateEntryId.size > 0 && collisionFreeCandidates.length > 0) {
        const acceptedInRequestEntryIds = new Set<number>();
        for (const cand of collisionFreeCandidates) {
          const peerList = peerMatchesByCandidateEntryId.get(cand.entry_id);
          if (!peerList || peerList.length === 0) {
            toInsert.push(cand);
            acceptedInRequestEntryIds.add(cand.entry_id);
            continue;
          }
          const inRequestPeers = peerList
            .filter((pm) => acceptedInRequestEntryIds.has(pm.entryId))
            .map((pm) => ({
              source: pm.source,
              subscriptionId: pm.subscriptionId,
              entryId: pm.entryId,
              sourceOrderLabel: pm.sourceOrderLabel,
              stagingStatus: 'pending',
              stagingBatchId: targetBatchId
            }));
          if (inRequestPeers.length > 0) {
            skippedPeerInFlightEntries.push({
              entryId: Number(cand.entry_id),
              creatorId: Number(cand.creator_id),
              creatorName: cand.creator_name,
              source: cand.source.toLowerCase(),
              sourceOrder: cand.source_order == null ? null : Number(cand.source_order),
              cleanTitle: cand.clean_title,
              peerMatches: inRequestPeers
            });
            continue;
          }
          toInsert.push(cand);
          acceptedInRequestEntryIds.add(cand.entry_id);
        }
      } else {
        toInsert.push(...collisionFreeCandidates);
      }

      const projectedCreators = new Set<number>(existingCreatorIds);
      for (const entry of toInsert) projectedCreators.add(Number(entry.creator_id));
      if (projectedCreators.size > maxCreators) {
        throw new UpstreamStagingError(
          `单批博主数将达到 ${projectedCreators.size} 位，超过当前上限（${maxCreators} 位），请新建下一批次。`,
          'BATCH_CREATOR_LIMIT_EXCEEDED',
          409
        );
      }

      if (toInsert.length === 0 && skippedAmbiguousTargets.length > 0) {
        const sampleNames = [...new Set(skippedAmbiguousTargets.map((item) => item.expectedRemoteFilename))]
          .slice(0, 5)
          .join('、');
        throw new UpstreamStagingError(
          `所选条目在同一批次内映射到相同的远端目标文件名（${sampleNames}），存在同号多作品冲突，已阻断自动入批以免覆盖或误核销；请将同号条目拆入不同批次或人工单独处理。`,
          'AMBIGUOUS_REMOTE_FILENAME_COLLISION',
          400
        );
      }

      // Throw 409 regardless of whether creating a new batch or appending to an existing batch
      // whenever cross-site peer dedup leaves 0 entries to insert (aligned with collision guard above).
      if (toInsert.length === 0 && skippedPeerInFlightEntries.length > 0) {
        const peerSources = [
          ...new Set(skippedPeerInFlightEntries.flatMap((item) => item.peerMatches.map((m) => m.source)))
        ].join(' / ');
        throw new UpstreamStagingError(
          `本次未新增。跨站防重跳过 ${skippedPeerInFlightEntries.length} 条来源记录，对应条目已在其他上游源（${peerSources}）的活跃暂存批次或本地解包队列中。请核对后再决定是否重复排批。`,
          'PEER_SOURCE_ALREADY_IN_FLIGHT',
          409,
          {
            skippedPeerInFlightCount: skippedPeerInFlightEntries.length,
            skippedPeerInFlightEntries
          }
        );
      }

      if (!existingBatch && toInsert.length === 0) {
        const hasStagingOccupancy = nonIgnoredCandidates.some((c) => occupiedStagingByEntry.has(c.entry_id));
        const hasUnpackOccupancy = nonIgnoredCandidates.some((c) => occupiedUnpackByEntry.has(c.entry_id));
        throw new UpstreamStagingError(
          !hasStagingOccupancy && hasUnpackOccupancy
            ? '所选条目均已在本地解包或待入库队列中，未创建空批次。'
            : '所选条目均已在活跃暂存批次中，未创建空批次。',
          'NO_ELIGIBLE_ENTRIES',
          400
        );
      }

      if (!existingBatch) {
        this.db
          .prepare(
            `INSERT INTO upstream_staging_batches (
               id, cloud_root_path, topology_mode, local_unpack_inbox_root, max_creators, status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 'open', ?, ?)`
          )
          .run(targetBatchId, cloudRootPath, topologyMode, unpackInboxRoot, maxCreators, now, now);
      }

      const insertTask = this.db.prepare(
        `INSERT INTO upstream_staging_tasks (
           batch_id, subscription_id, entry_id, creator_id, source, source_collection_id,
           source_order, expected_remote_filename, cloud_target_relative_dir, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
      );

      for (const entry of toInsert) {
        const targetRelDir = buildCloudTargetRelativeDir(targetBatchId, entry.source, entry.creator_name, topologyMode);
        insertTask.run(
          targetBatchId,
          entry.subscription_id,
          entry.entry_id,
          entry.creator_id,
          entry.source,
          entry.source_collection_id,
          entry.source_order,
          entry.expectedFilename,
          targetRelDir,
          now,
          now
        );
      }

      if (toInsert.length > 0 && existingBatch) {
        this.refreshBatchStatusInTx(targetBatchId, now);
      }

      return {
        batchId: targetBatchId,
        createdCount: toInsert.length,
        skippedActiveCount,
        skippedIneligibleCount: txSkippedIneligibleCount,
        skippedUnnumberedCount: txSkippedUnnumberedCount,
        skippedAmbiguousTargetCount: skippedAmbiguousTargets.length,
        skippedAmbiguousTargets,
        skippedPeerInFlightCount: skippedPeerInFlightEntries.length,
        skippedPeerInFlightEntries,
        creatorCount: projectedCreators.size
      };
    });

    invalidateUpstreamRadarCache();
    const batch = this.getBatch(txResult.batchId)!;
    return {
      batch,
      createdCount: txResult.createdCount,
      skippedActiveCount: txResult.skippedActiveCount,
      skippedIneligibleCount: txResult.skippedIneligibleCount,
      skippedUnnumberedCount: txResult.skippedUnnumberedCount,
      skippedAmbiguousTargetCount: txResult.skippedAmbiguousTargetCount,
      skippedAmbiguousTargets: txResult.skippedAmbiguousTargets,
      skippedPeerInFlightCount: txResult.skippedPeerInFlightCount,
      skippedPeerInFlightEntries: txResult.skippedPeerInFlightEntries,
      creatorCount: txResult.creatorCount
    };
  }

  cancelBatch(batchId: string, rawInput: unknown = {}): CancelStagingBatchResult {
    const { expectedVersion } = cancelBatchSchema.parse(rawInput);
    const now = new Date().toISOString();
    const txSummary = runInWriteTransaction(this.db, 'upstream_staging_cancel_batch', () => {
      const batch = this.db
        .prepare('SELECT id, status FROM upstream_staging_batches WHERE id = ?')
        .get(batchId) as { id: string; status: UpstreamBatchStatus } | undefined;
      if (!batch) {
        throw new UpstreamStagingError('暂存批次不存在。', 'BATCH_NOT_FOUND', 404);
      }
      const unpacking = this.db
        .prepare("SELECT id FROM upstream_staging_tasks WHERE batch_id = ? AND status = 'unpacking' LIMIT 1")
        .get(batchId) as { id: number } | undefined;
      if (unpacking) {
        throw new UpstreamStagingError('该批次存在正在解包的任务，请等待解包完成后再取消。', 'BATCH_UNPACKING_ACTIVE', 409);
      }

      const rows = this.db
        .prepare(
          `SELECT id, status, attempt_count, intent_token, intent_at, staged_at, updated_at
           FROM upstream_staging_tasks
           WHERE batch_id = ?
           ORDER BY id ASC`
        )
        .all(batchId) as StagingSelectionRow[];

      const version = createHash('sha256');
      const needsReviewIds = new Set<number>();
      for (const row of rows) {
        const unresolved = hasUnresolvedSaveIntent(row);
        const needsReview = row.status === 'failed' && !unresolved && hasUnresolvedPublishNeedsReviewForStagingTask(this.db, row.id);
        if (needsReview) needsReviewIds.add(row.id);
        addBatchCancelState(version, row, unresolved, needsReview);
      }
      if (expectedVersion !== version.digest('hex')) rejectChangedSelection();

      const cancelledTaskIds: number[] = [];
      const skippedClaimedTaskIds: number[] = [];
      const skippedUnresolvedIntentTaskIds: number[] = [];
      const skippedUnpackedTaskIds: number[] = [];
      const skippedIngestedTaskIds: number[] = [];
      const skippedNeedsReviewTaskIds: number[] = [];

      const cancelNotStagedStmt = this.db.prepare(
        `UPDATE upstream_staging_tasks
         SET status = 'cancelled',
             claimed_by = NULL,
             claimed_at = NULL,
             intent_token = NULL,
             intent_at = NULL,
             completed_at = ?,
             updated_at = ?
         WHERE id = ?`
      );
      const cancelStagedOrDownloadedStmt = this.db.prepare(
        `UPDATE upstream_staging_tasks
         SET status = 'cancelled',
             completed_at = ?,
             updated_at = ?
         WHERE id = ?`
      );

      for (const row of rows) {
        const taskId = Number(row.id);
        if (row.status === 'cancelled') {
          continue;
        }
        if (row.status === 'unpacked') {
          skippedUnpackedTaskIds.push(taskId);
          continue;
        }
        if (row.status === 'ingested') {
          skippedIngestedTaskIds.push(taskId);
          continue;
        }
        // Never cancel tasks carrying unresolved external save intent (claimed or failed)
        // and never wipe their claimer/lease/intent evidence.
        if (hasUnresolvedSaveIntent(row)) {
          skippedUnresolvedIntentTaskIds.push(taskId);
          continue;
        }
        // Never cancel actively claimed tasks: preserve lease & worker identity for late receipts.
        if (row.status === 'claimed') {
          skippedClaimedTaskIds.push(taskId);
          continue;
        }
        // E02 + M-05: Never cancel tasks linked to an unresolved UNPACK_PUBLISH_NEEDS_REVIEW unpack job
        // or wipe their claimed_by/intent_token/staged_at transfer audit evidence.
        if (needsReviewIds.has(taskId)) {
          skippedNeedsReviewTaskIds.push(taskId);
          continue;
        }
        const alreadyStaged = typeof row.staged_at === 'string' && row.staged_at.trim().length > 0;
        if (row.status === 'pending' || (row.status === 'failed' && !alreadyStaged)) {
          cancelNotStagedStmt.run(now, now, taskId);
          cancelledTaskIds.push(taskId);
        } else if (row.status === 'staged' || row.status === 'downloaded' || (row.status === 'failed' && alreadyStaged)) {
          // Preserve claimed_by/claimed_at/intent_token/intent_at/staged_at audit columns on already-staged/downloaded items.
          cancelStagedOrDownloadedStmt.run(now, now, taskId);
          cancelledTaskIds.push(taskId);
        }
      }

      // Recompute batch status accurately so batches with remaining claimed,
      // unresolved-intent, needs-review, unpacked, or ingested tasks are NEVER falsely marked 'cancelled'.
      this.refreshBatchStatusInTx(batchId, now);

      const skippedTaskIds = [
        ...skippedUnresolvedIntentTaskIds,
        ...skippedClaimedTaskIds,
        ...skippedNeedsReviewTaskIds,
        ...skippedUnpackedTaskIds,
        ...skippedIngestedTaskIds
      ];
      return {
        cancelledTaskIds,
        skippedClaimedTaskIds,
        skippedUnresolvedIntentTaskIds,
        skippedNeedsReviewTaskIds,
        skippedUnpackedTaskIds,
        skippedIngestedTaskIds,
        skippedTaskIds
      };
    });

    invalidateUpstreamRadarCache();
    return {
      batch: this.getBatch(batchId)!,
      cancelledTaskCount: txSummary.cancelledTaskIds.length,
      cancelledCount: txSummary.cancelledTaskIds.length,
      cancelledTaskIds: txSummary.cancelledTaskIds,
      skippedInFlightCount:
        txSummary.skippedClaimedTaskIds.length + txSummary.skippedUnresolvedIntentTaskIds.length,
      skippedClaimedCount: txSummary.skippedClaimedTaskIds.length,
      skippedUnresolvedIntentCount: txSummary.skippedUnresolvedIntentTaskIds.length,
      skippedUnpackedCount: txSummary.skippedUnpackedTaskIds.length,
      skippedIngestedCount: txSummary.skippedIngestedTaskIds.length,
      ...(txSummary.skippedNeedsReviewTaskIds.length > 0
        ? {
            skippedNeedsReviewCount: txSummary.skippedNeedsReviewTaskIds.length,
            skippedNeedsReviewTaskIds: txSummary.skippedNeedsReviewTaskIds
          }
        : {}),
      skippedTaskIds: txSummary.skippedTaskIds,
      skippedClaimedTaskIds: txSummary.skippedClaimedTaskIds,
      skippedUnresolvedIntentTaskIds: txSummary.skippedUnresolvedIntentTaskIds,
      skippedUnpackedTaskIds: txSummary.skippedUnpackedTaskIds,
      skippedIngestedTaskIds: txSummary.skippedIngestedTaskIds
    };
  }

  retryTasks(
    rawInput: unknown,
    options: { claimLeaseMs?: number; now?: Date } = {}
  ): RetryStagingTasksResult {
    const input = retryStagingTasksSchema.parse(rawInput);
    const releaseStuckClaims = Boolean(input.releaseStuckClaims);
    // Explicit releaseStuckClaims mode defaults to releasing ONLY expired non-intent claims
    // without touching failed tasks unless includeFailed: true is explicitly requested.
    const includeFailed = input.includeFailed ?? !releaseStuckClaims;
    const claimLeaseMs = options.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS;
    const nowDate = options.now ?? new Date();
    const now = nowDate.toISOString();
    const nowMs = nowDate.getTime();
    const touchedBatchIds = new Set<string>();

    const txSummary = runInWriteTransaction(this.db, 'upstream_staging_retry_tasks', () => {
      type RetryCandidateRow = {
        id: number;
        batch_id: string;
        entry_id: number;
        status: UpstreamStagingTaskStatus;
        claimed_by: string | null;
        claimed_at: string | null;
        intent_token: string | null;
        intent_at: string | null;
        staged_at: string | null;
      };

      const statusFilterSql = includeFailed ? "t.status IN ('failed', 'claimed')" : "t.status = 'claimed'";
      const batchFilterSql = input.batchId ? ' AND t.batch_id = ?' : '';
      const batchFilterParams = input.batchId ? [input.batchId] : [];

      const rows: RetryCandidateRow[] = [];
      if (input.taskIds) {
        const uniqueTaskIds = [...new Set(input.taskIds)];
        for (const chunk of chunkArray(uniqueTaskIds, SQLITE_IN_CHUNK_SIZE)) {
          const ph = chunk.map(() => '?').join(',');
          const chunkRows = this.db
            .prepare(
              `SELECT t.id, t.batch_id, t.entry_id, t.status, t.claimed_by, t.claimed_at,
                      t.intent_token, t.intent_at, t.staged_at
               FROM upstream_staging_tasks t
               JOIN upstream_staging_batches b ON b.id = t.batch_id
               WHERE t.id IN (${ph})
                 AND b.status NOT IN ('cancelled', 'completed')
                 AND ${statusFilterSql}${batchFilterSql}
               ORDER BY t.id ASC`
            )
            .all(...chunk, ...batchFilterParams) as RetryCandidateRow[];
          rows.push(...chunkRows);
        }
        rows.sort((a, b) => Number(a.id) - Number(b.id));
      } else {
        const batchRows = this.db
          .prepare(
            `SELECT t.id, t.batch_id, t.entry_id, t.status, t.claimed_by, t.claimed_at,
                    t.intent_token, t.intent_at, t.staged_at
             FROM upstream_staging_tasks t
             JOIN upstream_staging_batches b ON b.id = t.batch_id
             WHERE t.batch_id = ?
               AND b.status NOT IN ('cancelled', 'completed')
               AND ${statusFilterSql}
             ORDER BY t.id ASC`
          )
          .all(input.batchId!) as RetryCandidateRow[];
        rows.push(...batchRows);
      }

      const retriedTaskIds: number[] = [];
      let retriedFailedCount = 0;
      let releasedStuckClaimCount = 0;
      const skippedClaimedTaskIds: number[] = [];
      const skippedUnresolvedIntentTaskIds: number[] = [];
      const skippedConflictTaskIds: number[] = [];
      const skippedPostStagingTaskIds: number[] = [];
      const cancelledStaleTaskIds: number[] = [];
      const reopenedBatchIds = new Set<string>();
      const staleCancelledBatchIds = new Set<string>();

      // R78-07a + R78-08: Precompute staleness and local unpack occupancy inside tx.
      const staleReasons = this.findStaleTaskReasonsInTx(rows.map((r) => Number(r.id)));
      const occupiedUnpackByEntry = loadOccupiedUnpackJobsByEntryId(this.db, {
        entryIds: rows.map((r) => Number(r.entry_id))
      });
      const conflictActiveTaskStmt = this.db.prepare(
        `SELECT id FROM upstream_staging_tasks
         WHERE entry_id = ? AND id <> ?
           AND status IN ('pending','claimed','staged','downloaded','unpacking','unpacked')
         LIMIT 1`
      );

      const retryCleanFailedStmt = this.db.prepare(
        `UPDATE upstream_staging_tasks
         SET status = 'pending', claimed_by = NULL, claimed_at = NULL, intent_token = NULL, intent_at = NULL,
             last_error = NULL, updated_at = ?
         WHERE id = ?`
      );
      const releaseExpiredClaimStmt = this.db.prepare(
        `UPDATE upstream_staging_tasks
         SET status = 'pending', claimed_by = NULL, claimed_at = NULL,
             last_error = NULL, updated_at = ?
         WHERE id = ?`
      );
      const cancelStaleCleanTaskStmt = this.db.prepare(
        `UPDATE upstream_staging_tasks
         SET status = 'cancelled', claimed_by = NULL, claimed_at = NULL, intent_token = NULL, intent_at = NULL,
             completed_at = COALESCE(completed_at, ?), last_error = ?, updated_at = ?
         WHERE id = ?`
      );

      for (const row of rows) {
        const taskId = Number(row.id);
        // M-05: Never blindly reset, wipe, or auto-cancel tasks with unresolved external save-intent evidence
        // (even under explicit releaseStuckClaims: external action may already have succeeded in cloud).
        if (hasUnresolvedSaveIntent(row)) {
          skippedUnresolvedIntentTaskIds.push(taskId);
          continue;
        }

        if (row.status === 'claimed') {
          if (!releaseStuckClaims || !isClaimLeaseExpired(row.claimed_at, nowMs, claimLeaseMs)) {
            skippedClaimedTaskIds.push(taskId);
            continue;
          }
          const staleReason = staleReasons.get(taskId);
          if (staleReason) {
            cancelStaleCleanTaskStmt.run(now, staleReason, now, taskId);
            staleCancelledBatchIds.add(row.batch_id);
            touchedBatchIds.add(row.batch_id);
            cancelledStaleTaskIds.push(taskId);
            continue;
          }
          const conflicting = conflictActiveTaskStmt.get(row.entry_id, taskId) as { id: number } | undefined;
          if (conflicting || occupiedUnpackByEntry.has(Number(row.entry_id))) {
            skippedConflictTaskIds.push(taskId);
            continue;
          }
          // Release truly expired claim with NO save intent; attempt_count remains monotonic so
          // stale receipts from the prior leaseholder are rejected with LEASE_MISMATCH / ATTEMPT_MISMATCH.
          releaseExpiredClaimStmt.run(now, taskId);
          reopenedBatchIds.add(row.batch_id);
          touchedBatchIds.add(row.batch_id);
          retriedTaskIds.push(taskId);
          releasedStuckClaimCount += 1;
          continue;
        }

        if (row.status === 'failed' && includeFailed) {
          // G03 + M-05: Never reset or auto-cancel already-staged tasks (staged_at IS NOT NULL) or tasks linked to an
          // unresolved UNPACK_PUBLISH_NEEDS_REVIEW unpack job (preserving last_error & external audit evidence).
          const alreadyStaged = typeof row.staged_at === 'string' && row.staged_at.trim().length > 0;
          const hasNeedsReviewUnpack = hasUnresolvedPublishNeedsReviewForStagingTask(this.db, taskId);
          if (alreadyStaged || hasNeedsReviewUnpack) {
            skippedPostStagingTaskIds.push(taskId);
            continue;
          }
          const staleReason = staleReasons.get(taskId);
          if (staleReason) {
            cancelStaleCleanTaskStmt.run(now, staleReason, now, taskId);
            staleCancelledBatchIds.add(row.batch_id);
            touchedBatchIds.add(row.batch_id);
            cancelledStaleTaskIds.push(taskId);
            continue;
          }
          const conflicting = conflictActiveTaskStmt.get(row.entry_id, taskId) as { id: number } | undefined;
          if (conflicting || occupiedUnpackByEntry.has(Number(row.entry_id))) {
            skippedConflictTaskIds.push(taskId);
            continue;
          }
          retryCleanFailedStmt.run(now, taskId);
          reopenedBatchIds.add(row.batch_id);
          touchedBatchIds.add(row.batch_id);
          retriedTaskIds.push(taskId);
          retriedFailedCount += 1;
        }
      }

      // Only transition non-terminal 'staged' batches back to 'open' when tasks were genuinely retried to 'pending';
      // terminal 'completed' and 'cancelled' batches are NEVER reopened.
      for (const batchId of reopenedBatchIds) {
        this.db
          .prepare(
            `UPDATE upstream_staging_batches
             SET status = CASE WHEN status = 'staged' THEN 'open' ELSE status END,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(now, batchId);
        this.refreshBatchStatusInTx(batchId, now);
      }
      for (const batchId of staleCancelledBatchIds) {
        if (reopenedBatchIds.has(batchId)) continue;
        this.refreshBatchStatusInTx(batchId, now);
      }

      const skippedTaskIds = [
        ...skippedUnresolvedIntentTaskIds,
        ...skippedClaimedTaskIds,
        ...skippedConflictTaskIds,
        ...skippedPostStagingTaskIds
      ];
      return {
        retriedTaskIds,
        retriedFailedCount,
        releasedStuckClaimCount,
        skippedClaimedTaskIds,
        skippedUnresolvedIntentTaskIds,
        skippedConflictTaskIds,
        skippedPostStagingTaskIds,
        cancelledStaleTaskIds,
        skippedTaskIds
      };
    });

    invalidateUpstreamRadarCache();
    return {
      retriedCount: txSummary.retriedTaskIds.length,
      retriedFailedCount: txSummary.retriedFailedCount,
      releasedStuckClaimCount: txSummary.releasedStuckClaimCount,
      retriedTaskIds: txSummary.retriedTaskIds,
      skippedClaimedCount: txSummary.skippedClaimedTaskIds.length,
      skippedUnresolvedIntentCount: txSummary.skippedUnresolvedIntentTaskIds.length,
      skippedConflictCount: txSummary.skippedConflictTaskIds.length,
      ...(txSummary.skippedPostStagingTaskIds.length > 0
        ? {
            skippedPostStagingCount: txSummary.skippedPostStagingTaskIds.length,
            skippedPostStagingTaskIds: txSummary.skippedPostStagingTaskIds
          }
        : {}),
      ...(txSummary.cancelledStaleTaskIds.length > 0
        ? {
            cancelledStaleCount: txSummary.cancelledStaleTaskIds.length,
            cancelledStaleTaskIds: txSummary.cancelledStaleTaskIds
          }
        : {}),
      skippedClaimedTaskIds: txSummary.skippedClaimedTaskIds,
      skippedUnresolvedIntentTaskIds: txSummary.skippedUnresolvedIntentTaskIds,
      skippedConflictTaskIds: txSummary.skippedConflictTaskIds,
      skippedTaskIds: txSummary.skippedTaskIds,
      batchIds: [...touchedBatchIds]
    };
  }

  cancelTasks(rawInput: unknown): { cancelledCount: number; batchIds: string[] } {
    const input = cancelStagingTasksSchema.parse(rawInput);
    const uniqueTaskIds = [...new Set(input.taskIds)];
    const now = new Date().toISOString();
    const touchedBatchIds = new Set<string>();

    const cancelledCount = runInWriteTransaction(this.db, 'upstream_staging_cancel_tasks', () => {
      const ph = uniqueTaskIds.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT id, batch_id, status, attempt_count, intent_token, intent_at, staged_at, updated_at
           FROM upstream_staging_tasks WHERE id IN (${ph})`
        )
        .all(...uniqueTaskIds) as Array<StagingSelectionRow & { batch_id: string }>;

      if (rows.length !== uniqueTaskIds.length) {
        throw new UpstreamStagingError('指定的暂存任务不存在。', 'TASK_NOT_FOUND', 404);
      }

      for (const row of rows) {
        if (row.status === 'unpacking' || row.status === 'unpacked' || row.status === 'ingested') {
          throw new UpstreamStagingError(
            `任务 #${row.id} 当前状态为 ${row.status}，已进入解包/入库阶段，不能移出。`,
            'TASK_NOT_CANCELLABLE',
            409
          );
        }
        if (hasUnresolvedSaveIntent(row)) {
          throw new UpstreamStagingError(
            `任务 #${row.id} 已登记云端转存意图且尚未确认最终结果，不能直接移出并清除外部证据；请核对百度网盘实际文件后使用未决意图核对处置。`,
            'UNRESOLVED_SAVE_INTENT',
            409
          );
        }
        if (row.status === 'claimed') {
          throw new UpstreamStagingError(
            `任务 #${row.id} 正在被浏览器插件领取转存中（claimed），请等待插件完成本组回执，或待租约过期后再释放卡住任务。`,
            'TASK_NOT_CANCELLABLE',
            409
          );
        }
        if (row.status === 'failed' && hasUnresolvedPublishNeedsReviewForStagingTask(this.db, Number(row.id))) {
          throw new UpstreamStagingError(
            `任务 #${row.id} 关联尚未复核收敛的等待区发布异常（UNPACK_PUBLISH_NEEDS_REVIEW），不能直接移出或清除转存审计证据；请先确认等待区卷在线并执行中断恢复复验。`,
            'UNPACK_PUBLISH_NEEDS_REVIEW',
            409
          );
        }
      }
      assertCurrentSelection(rows, input.expectedTasks);

      const cancelNotStagedStmt = this.db.prepare(
        `UPDATE upstream_staging_tasks
         SET status = 'cancelled',
             claimed_by = NULL,
             claimed_at = NULL,
             intent_token = NULL,
             intent_at = NULL,
             completed_at = ?,
             updated_at = ?
         WHERE id = ?`
      );
      const cancelStagedOrDownloadedStmt = this.db.prepare(
        `UPDATE upstream_staging_tasks
         SET status = 'cancelled',
             completed_at = ?,
             updated_at = ?
         WHERE id = ?`
      );

      let count = 0;
      for (const row of rows) {
        const alreadyStaged = typeof row.staged_at === 'string' && row.staged_at.trim().length > 0;
        if (row.status === 'pending' || (row.status === 'failed' && !alreadyStaged)) {
          cancelNotStagedStmt.run(now, now, row.id);
          touchedBatchIds.add(row.batch_id);
          count += 1;
        } else if (row.status === 'staged' || row.status === 'downloaded' || (row.status === 'failed' && alreadyStaged)) {
          // Preserve external transfer audit metadata (claimed_by/claimed_at/intent_token/intent_at/staged_at).
          cancelStagedOrDownloadedStmt.run(now, now, row.id);
          touchedBatchIds.add(row.batch_id);
          count += 1;
        }
      }

      for (const batchId of touchedBatchIds) {
        this.refreshBatchStatusInTx(batchId, now);
      }

      return count;
    });

    invalidateUpstreamRadarCache();
    return { cancelledCount, batchIds: [...touchedBatchIds] };
  }

  resolveUnresolvedIntentTasks(rawInput: unknown): ResolveUnresolvedIntentTasksResult {
    const input = resolveUnresolvedIntentTasksSchema.parse(rawInput);
    const uniqueTaskIds = [...new Set(input.taskIds)];
    const now = new Date().toISOString();
    const touchedBatchIds = new Set<string>();

    const txSummary = runInWriteTransaction(this.db, 'upstream_staging_resolve_intent', () => {
      const ph = uniqueTaskIds.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT id, batch_id, entry_id, status, attempt_count, intent_token, intent_at, staged_at, updated_at
           FROM upstream_staging_tasks
           WHERE id IN (${ph})
           ORDER BY id ASC`
        )
        .all(...uniqueTaskIds) as Array<StagingSelectionRow & { batch_id: string; entry_id: number }>;

      if (rows.length !== uniqueTaskIds.length) {
        throw new UpstreamStagingError('部分指定的暂存任务不存在，无法执行未决意图核对处置。', 'TASK_NOT_FOUND', 404);
      }

      for (const row of rows) {
        if (row.status === 'unpacking' || row.status === 'unpacked' || row.status === 'ingested') {
          throw new UpstreamStagingError(
            `任务 #${row.id} 当前状态为 ${row.status}，已进入解包/入库阶段，不能执行未决转存意图处置。`,
            'TASK_NOT_UNRESOLVED_INTENT',
            409
          );
        }
        if (!hasUnresolvedSaveIntent(row)) {
          throw new UpstreamStagingError(
            `任务 #${row.id} 当前不包含未决外部转存意图（状态：${row.status}），无需执行意图核对处置。`,
            'TASK_NOT_UNRESOLVED_INTENT',
            409
          );
        }
      }
      assertCurrentSelection(rows, input.expectedTasks);

      const conflictCheckStmt = this.db.prepare(
        `SELECT id FROM upstream_staging_tasks
         WHERE entry_id = ? AND id <> ?
           AND status IN ('pending','claimed','staged','downloaded','unpacking','unpacked')
         LIMIT 1`
      );
      const markStagedStmt = this.db.prepare(
        `UPDATE upstream_staging_tasks
         SET status = 'staged',
             staged_at = ?,
             last_error = NULL,
             updated_at = ?
         WHERE id = ?`
      );
      const requeueStmt = this.db.prepare(
        `UPDATE upstream_staging_tasks
         SET status = 'pending',
             claimed_by = NULL,
             claimed_at = NULL,
             intent_token = NULL,
             intent_at = NULL,
             last_error = NULL,
             updated_at = ?
         WHERE id = ?`
      );
      const confirmCancelStmt = this.db.prepare(
        `UPDATE upstream_staging_tasks
         SET status = 'cancelled',
             completed_at = ?,
             last_error = COALESCE(?, last_error),
             updated_at = ?
         WHERE id = ?`
      );

      const resolvedTaskIds: number[] = [];
      const skippedConflictTaskIds: number[] = [];
      const cancelAuditNote = input.note ? `[人工核对未转存移出] ${input.note}` : null;

      for (const row of rows) {
        const taskId = Number(row.id);
        if (
          (input.resolution === 'mark_staged' || input.resolution === 'confirm_not_saved_requeue') &&
          row.status === 'failed'
        ) {
          const conflicting = conflictCheckStmt.get(row.entry_id, taskId) as { id: number } | undefined;
          if (conflicting) {
            skippedConflictTaskIds.push(taskId);
            continue;
          }
        }

        if (input.resolution === 'mark_staged') {
          markStagedStmt.run(now, now, taskId);
        } else if (input.resolution === 'confirm_not_saved_requeue') {
          requeueStmt.run(now, taskId);
        } else {
          confirmCancelStmt.run(now, cancelAuditNote, now, taskId);
        }

        touchedBatchIds.add(row.batch_id);
        resolvedTaskIds.push(taskId);
      }

      for (const batchId of touchedBatchIds) {
        if (input.resolution === 'mark_staged' || input.resolution === 'confirm_not_saved_requeue') {
          this.db
            .prepare(
              `UPDATE upstream_staging_batches
               SET status = CASE WHEN status IN ('cancelled', 'completed') THEN 'open' ELSE status END,
                   updated_at = ?
               WHERE id = ?`
            )
            .run(now, batchId);
        }
        this.refreshBatchStatusInTx(batchId, now);
      }

      return { resolvedTaskIds, skippedConflictTaskIds };
    });

    invalidateUpstreamRadarCache();
    return {
      resolution: input.resolution,
      resolvedCount: txSummary.resolvedTaskIds.length,
      resolvedTaskIds: txSummary.resolvedTaskIds,
      skippedConflictCount: txSummary.skippedConflictTaskIds.length,
      skippedConflictTaskIds: txSummary.skippedConflictTaskIds,
      batchIds: [...touchedBatchIds]
    };
  }

  listDeliveries(options: { source?: string; creatorId?: number } = {}): UpstreamDeliveryCacheView[] {
    if (!tableExists(this.db, 'upstream_collection_deliveries')) return [];
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (options.source) {
      conditions.push('d.source = ?');
      params.push(options.source.toLowerCase());
    }
    if (options.creatorId) {
      conditions.push('d.creator_id = ?');
      params.push(options.creatorId);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT d.*, c.canonical_name AS creator_name, s.collection_title, s.source_collection_id
         FROM upstream_collection_deliveries d
         JOIN archive_catalog_creators c ON c.id = d.creator_id
         JOIN upstream_subscriptions s ON s.id = d.subscription_id
         ${where}
         ORDER BY d.updated_at DESC, d.id DESC`
      )
      .all(...params) as DeliveryRow[];
    return rows.map(mapDeliveryRow);
  }

  invalidateDelivery(subscriptionId: number, rawInput: unknown = {}): UpstreamDeliveryCacheView {
    const input = invalidateDeliverySchema.parse(rawInput ?? {});
    const now = new Date().toISOString();
    const updated = runInWriteTransaction(this.db, 'upstream_staging_invalidate_delivery', () => {
      const existing = this.db
        .prepare('SELECT id FROM upstream_collection_deliveries WHERE subscription_id = ?')
        .get(subscriptionId) as { id: number } | undefined;
      if (!existing) {
        throw new UpstreamStagingError('该订阅尚无已缓存的分享档案。', 'DELIVERY_NOT_FOUND', 404);
      }
      this.db
        .prepare(
          `UPDATE upstream_collection_deliveries
           SET status = 'invalidated', invalidated_reason = ?, updated_at = ?
           WHERE subscription_id = ?`
        )
        .run(input.reason ?? '管理员手动失效分享缓存', now, subscriptionId);
      return this.db
        .prepare(
          `SELECT d.*, c.canonical_name AS creator_name, s.collection_title, s.source_collection_id
           FROM upstream_collection_deliveries d
           JOIN archive_catalog_creators c ON c.id = d.creator_id
           JOIN upstream_subscriptions s ON s.id = d.subscription_id
           WHERE d.subscription_id = ?`
        )
        .get(subscriptionId) as DeliveryRow;
    });
    return mapDeliveryRow(updated);
  }
}
