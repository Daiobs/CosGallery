import { createHash } from 'node:crypto';
import { existsSync, lstatSync, statSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

import { databaseManager, runInWriteTransaction } from '../../db/database.js';
import { tableExists } from '../../db/schema-compat.js';
import { chunkArray, SQLITE_IN_CHUNK_SIZE } from '../../db/sql-chunk-utils.js';
import { PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER, PRIMARY_VOLUME_ID } from '../../db/storage-volume-bootstrap.js';
import { normalizeCreatorIdentity } from '../../utils/creator-identity.js';
import { createWorkTitleParser } from '../../utils/work-title.js';
import {
  ArchiveLocalFulfillmentService,
  fulfillmentValidSql,
  legacyLocalCoverageSql,
  localWorkHasAnyLinkedPostSql,
  localWorkHasUsableIndexedMediaSql,
  postHasActiveIndexedMediaSql
} from '../archive-local-fulfillment-service.js';
import {
  getGalleryStatisticsInvalidationVersion,
  invalidateGalleryStatisticsCache
} from '../gallery-statistics-cache.js';
import { volumeRegistryService, type VolumeRuntimeInfo } from '../volume-registry-service.js';
import { VolumeAvailabilityError, volumeResolver } from '../volume-resolver.js';
import { WorkIdentityService } from '../work-identity-service.js';
import { assertWorkNotRemoved } from '../work-removal-guards.js';
import {
  getUpstreamAdapter,
  listRegisteredUpstreamAdapters,
  onUpstreamAdapterRegistryChanged
} from './upstream-adapters.js';
import {
  computeCrossSiteNetMissingMatches,
  type CrossSiteNetMissingCandidate,
  type UpstreamPeerEntryMatch
} from './upstream-cross-site-matcher.js';
import {
  compareValidGmtTimestamps,
  evaluateParseCircuitBreaker,
  parseGmtTimestampMs,
  parseMediaSummary,
  type ParsedMediaTail
} from './upstream-parser-shared.js';
export type { UpstreamPeerEntryMatch } from './upstream-cross-site-matcher.js';
import {
  cancelObsoletePreStagingTasksForEntriesInTx,
  countStandaloneManualUnpackPipeline,
  findBlockingUnpackJobForSubscription,
  hasUnresolvedSaveIntent,
  loadOccupiedStagingTasksByEntryId,
  loadOccupiedUnpackJobsByEntryId,
  PIPELINE_IN_FLIGHT_STAGING_TASK_STATUS_SQL,
  refreshUpstreamStagingBatchStatusInTx,
  type OccupiedUnpackJobInfo
} from './upstream-staging-occupancy.js';
import type { UpstreamStagingTaskStatus } from './upstream-staging-service.js';
import type { UpstreamAdapterExecutionContext, UpstreamSourceAdapter, UpstreamSourceRuntimeConfig } from './upstream-adapter.js';
import {
  formatCanonicalPostCollectionId,
  formatCanonicalPostCreatorSourceId,
  normalizeMirrorDomain,
  UpstreamNetworkError,
  type DnsLookupFn,
  type FetchLike
} from './upstream-network.js';
import {
  buildNormalizedTitleProfile,
  buildTier5Tokens,
  createCreatorNameMatcher,
  detectFrequentSubscriptionAliasPrefixes,
  hasDateConflict,
  hasPartVersionConflict,
  hasSameMonthCorroboration,
  hasSameYearAndMonth,
  isBytesWithinTolerance,
  isExactMediaCountMatch,
  isMediaCountCorroborated,
  matchesCorroboratedContainment,
  matchesTier3BProfile,
  matchesTier5Tokens,
  passesTier5MediaBytesGate,
  strippedKeyOf,
  stripRuntimeTitleNoise,
  type DateSignature,
  type EffectiveMediaCounts,
  type NormalizedTitleProfile,
  type Tier5TokenProfile
} from './upstream-title-normalizer.js';

export class UpstreamRadarError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 400
  ) {
    super(message);
    this.name = 'UpstreamRadarError';
  }
}

export interface UpstreamSourceSummaryView extends UpstreamSourceRuntimeConfig {
  supportsAutomatedStaging: boolean;
  lastSyncedAt: string | null;
  lastSyncStatus: string | null;
  lastSyncError: string | null;
  subscriptionCount: number;
  circuitOpenCount: number;
}

export interface ColdStartCandidateCreator {
  creatorId: number;
  canonicalName: string;
  localWorkCount: number;
  matchedBy: 'canonical_name' | 'alias';
}

export interface ColdStartBindingCandidate {
  wpPostId: number;
  sourceCollectionId: string;
  title: string;
  modifiedGmt: string;
  categories: number[];
  primaryName: string;
  aliases: string[];
  declaredWorkCount: number | null;
  collectionUrl: string | null;
  alreadyBound: boolean;
  boundCreatorId: number | null;
  boundCreatorName: string | null;
  confidence: 'already_bound' | 'exact_unique' | 'ambiguous' | 'unmatched';
  defaultSelected: boolean;
  recommendedCreatorId: number | null;
  recommendedLocalWorkCount: number;
  isRosterOnly: boolean;
  otherBoundSources?: string[];
  candidates: ColdStartCandidateCreator[];
}

export interface UnboundOwnedCreatorSuggestion {
  wpPostId: number;
  sourceCollectionId: string;
  title: string;
  primaryName: string;
  aliases: string[];
  declaredWorkCount: number | null;
  categories: number[];
  collectionUrl: string | null;
  score: number;
  matchKind: 'exact_unique' | 'compact_exact' | 'substring' | 'bigram_similarity';
  reason: string;
}

export interface UnboundOwnedCreatorItem {
  creatorId: number;
  canonicalName: string;
  aliases: string[];
  preference: string | null;
  localWorkCount: number;
  otherBoundSources?: string[];
  suggestions: UnboundOwnedCreatorSuggestion[];
}

export interface ColdStartPreviewResult {
  source: string;
  resolvedDomain: string;
  pagesFetched: number;
  totalIndexPosts: number;
  exactUniqueCount: number;
  exactUniqueOwnedCount: number;
  exactUniqueRosterOnlyCount: number;
  ambiguousCount: number;
  unmatchedCount: number;
  alreadyBoundCount: number;
  totalOwnedCreators: number;
  boundOwnedCreatorsCount: number;
  unboundOwnedCreatorsCount: number;
  unboundOwnedWithSuggestionsCount: number;
  indexTruncated?: boolean;
  categoriesTruncated?: boolean;
  unmatchedCategorySlugs?: string[];
  reportedIndexTotalPages?: number | null;
  reportedCategoryTotalPages?: number | null;
  items: ColdStartBindingCandidate[];
  unboundOwnedCreators: UnboundOwnedCreatorItem[];
}

export interface UpstreamSyncSubscriptionOutcome {
  subscriptionId: number;
  creatorId: number;
  sourceCollectionId: string;
  status: 'updated' | 'unchanged' | 'circuit_open' | 'missing_from_upstream' | 'error';
  parsedEntries: number;
  unparsedLines: number;
  circuitBreakerReason: string | null;
  error: string | null;
}

export interface UpstreamSyncResult {
  source: string;
  resolvedDomain: string | null;
  pagesFetched: number;
  subscriptionsChecked: number;
  updatedCount: number;
  unchangedCount: number;
  circuitOpenCount: number;
  errorCount: number;
  cursorModifiedGmt: string | null;
  isTargeted?: boolean;
  incrementalTruncated?: boolean;
  isComplete?: boolean;
  cursorAdvanced?: boolean;
  missingPostIds?: number[];
  stalePostIds?: number[];
  outcomes: UpstreamSyncSubscriptionOutcome[];
}

export type ReconciliationBucket = 'confirmed_satisfied' | 'likely_owned_unaccepted' | 'net_missing' | 'ignored';

export type LikelyOwnedSubKind =
  | 'local_exact_match'
  | 'other_source_only_match'
  | 'ambiguous_local_candidate'
  | 'source_declaration_changed';

export type UpstreamDeclarationChangedField = 'title' | 'images' | 'videos' | 'bytes' | 'entry_key';

export interface UpstreamDeclarationSnapshotView {
  title: string;
  mediaSummary: string | null;
  declaredImages: number | null;
  declaredVideos: number | null;
  declaredBytes: number | null;
}

export interface UpstreamDeclarationChangeSummary {
  kind: 'same_key_drift' | 'order_collision_key_shift' | 'unnumbered_key_shift';
  previousSourceWorkId: string;
  previousWorkId: number;
  previous: UpstreamDeclarationSnapshotView;
  current: UpstreamDeclarationSnapshotView;
  changedFields: UpstreamDeclarationChangedField[];
}

export interface ReconciledLocalCandidate {
  workId: number;
  workTitle: string;
  localWorkId: number | null;
  folderName: string | null;
  postId: number | null;
  resolvablePostId: number | null;
  hasLiveMedia: boolean;
  canAssignDirectly: boolean;
  localImageCount: number | null;
  localVideoCount: number | null;
  localTotalBytes: number | null;
  mediaCountCorroborated: boolean;
  mediaBytesCorroborated: boolean;
  legacyCostuanCoMigrationCount: number;
  hasActiveSiblingDownload: boolean;
  otherSourceNames: string[];
}

export interface ReconciledUpstreamEntry {
  entryId: number;
  entryKey: string;
  sourceOrder: number | null;
  sourceOrderLabel: string | null;
  rawTitle: string;
  cleanTitle: string;
  mediaSummary: string | null;
  declaredImages: number | null;
  declaredVideos: number | null;
  declaredBytes: number | null;
  orderCollision: boolean;
  firstSeenAt: string;
  lastSeenAt: string;
  ignoredAt: string | null;
  ignoredReason: string | null;
  bucket: ReconciliationBucket;
  subKind: LikelyOwnedSubKind | null;
  canOneClickConfirm: boolean;
  reason: string;
  recommendedLocalWorkId: number | null;
  legacyCostuanCoMigrationCount: number;
  candidates: ReconciledLocalCandidate[];
  collectionUrl: string | null;
  stagingTaskId?: number | null;
  stagingBatchId?: string | null;
  stagingStatus?: string | null;
  unpackJobId?: number | null;
  unpackStatus?: string | null;
  isUpstreamPlaceholder?: boolean;
  peerMatches?: UpstreamPeerEntryMatch[];
  hasInFlightPeerStaging?: boolean;
  declarationFingerprint?: string | null;
  declarationChange?: UpstreamDeclarationChangeSummary | null;
}

const UPSTREAM_MISSING_PLACEHOLDER_TITLE_RE =
  /(?:已删除|后续补|待补档|补档中|暂缺|待补充|资源失效|链接失效|已失效)/u;

/**
 * Dynamically detects upstream missing/removed placeholder entries (zero false positives):
 * requires BOTH completely empty media metadata AND an explicit placeholder keyword in title.
 * Never persists as ignored so future upstream re-uploads automatically restore visibility.
 */
export function isUpstreamMissingPlaceholder(entry: {
  cleanTitle?: string | null;
  rawTitle?: string | null;
  mediaSummary?: string | null;
  declaredImages?: number | null;
  declaredVideos?: number | null;
  declaredBytes?: number | null;
}): boolean {
  const hasMediaSummary = typeof entry.mediaSummary === 'string' && entry.mediaSummary.trim().length > 0;
  const hasImages =
    typeof entry.declaredImages === 'number' && Number.isFinite(entry.declaredImages) && entry.declaredImages > 0;
  const hasVideos =
    typeof entry.declaredVideos === 'number' && Number.isFinite(entry.declaredVideos) && entry.declaredVideos > 0;
  const hasBytes =
    typeof entry.declaredBytes === 'number' && Number.isFinite(entry.declaredBytes) && entry.declaredBytes > 0;
  if (hasMediaSummary || hasImages || hasVideos || hasBytes) {
    return false;
  }
  const title = `${entry.cleanTitle ?? ''} ${entry.rawTitle ?? ''}`.trim();
  if (!title) return false;
  return UPSTREAM_MISSING_PLACEHOLDER_TITLE_RE.test(title);
}

export interface UpstreamPendingFeedEntry {
  entryId: number;
  sourceOrder: number | null;
  sourceOrderLabel: string | null;
  cleanTitle: string;
  mediaSummary: string | null;
  declaredImages: number | null;
  declaredVideos: number | null;
  declaredBytes: number | null;
  firstSeenAt: string;
  isHistorical: boolean;
  stagingStatus: string | null;
  stagingBatchId: string | null;
  unpackJobId?: number | null;
  unpackStatus?: string | null;
  isUpstreamPlaceholder: boolean;
  orderCollision?: boolean;
  peerMatches?: UpstreamPeerEntryMatch[];
  hasInFlightPeerStaging?: boolean;
}

export interface UpstreamPendingFeedCreatorGroup {
  subscriptionId: number;
  creatorId: number;
  creatorName: string;
  source: string;
  localWorkCount: number;
  lastModifiedGmt: string | null;
  lastUpdateNote: string | null;
  reliableHighWaterMark: number | null;
  isUnbaselined: boolean;
  totalNetMissing: number;
  unscheduledNetMissing: number;
  newNetMissingCount: number;
  historicalNetMissingCount: number;
  entries: UpstreamPendingFeedEntry[];
}

export interface UpstreamPendingFeedResult {
  creators: UpstreamPendingFeedCreatorGroup[];
  totalCreators: number;
  totalEntries: number;
  totalNewEntries: number;
  totalPlaceholderEntries: number;
  inFlightExcludedCount: number;
}

export interface UpstreamPendingFeedOptions {
  source?: string;
  onlyNew?: boolean;
  recentDays?: number;
  excludeInFlight?: boolean;
  refresh?: boolean;
}

export const HWM_BACKLOG_REASON_PREFIX = 'HWM_BACKLOG:';

export interface BacklogPreviewHwmCreator {
  creatorId: number;
  creatorName: string;
  localWorkCount: number;
  reliableHighWaterMark: number | null;
  historicalCount: number;
  preservedNewCount: number;
  hwmAlreadyIgnoredCount: number;
  sampleHistoricalTitles: string[];
}

export interface BacklogPreviewTier0Creator {
  creatorId: number;
  creatorName: string;
  confirmableCount: number;
  coMigrationCount: number;
  items: Array<{ entryId: number; localWorkId: number }>;
}

export interface BacklogPreviewHighConfidenceEntry {
  entryId: number;
  sourceOrderLabel: string | null;
  cleanTitle: string;
  mediaSummary: string | null;
  declaredImages: number | null;
  declaredVideos: number | null;
  declaredBytes: number | null;
  localWorkId: number;
  workId: number;
  workTitle: string;
  localImageCount: number | null;
  localVideoCount: number | null;
  localTotalBytes: number | null;
  legacyCostuanCoMigrationCount: number;
  reason: string;
}

export interface BacklogPreviewHighConfidenceCreator {
  creatorId: number;
  creatorName: string;
  entries: BacklogPreviewHighConfidenceEntry[];
}

export interface UpstreamBacklogPreviewResult {
  source: string;
  hwmCleanup: {
    totalHistoricalEntries: number;
    totalPreservedNewEntries: number;
    creatorsCount: number;
    hwmAlreadyIgnoredCount: number;
    creators: BacklogPreviewHwmCreator[];
  };
  tier0Confirm: {
    totalConfirmableEntries: number;
    totalCoMigrationCount: number;
    creatorsCount: number;
    creators: BacklogPreviewTier0Creator[];
  };
  highConfidenceManual: {
    totalEntries: number;
    totalCoMigrationCount: number;
    creatorsCount: number;
    creators: BacklogPreviewHighConfidenceCreator[];
  };
}

export interface IgnoreHistoricalBacklogResult {
  affectedCreators: number;
  ignoredCount: number;
  preservedNewCount: number;
}

export interface RestoreHistoricalBacklogResult {
  affectedCreators: number;
  restoredCount: number;
}

export interface CreatorReconciliationResult {
  source: string;
  subscriptionId: number;
  creatorId: number;
  creatorName: string;
  localWorkCount: number;
  trackingGroup: 'owned' | 'roster_only';
  sourceCollectionId: string;
  wpPostId: number;
  collectionTitle: string;
  declaredWorkCount: number | null;
  collectionUrl: string | null;
  lastModifiedGmt: string | null;
  lastUpdateNote: string | null;
  lastSyncedAt: string | null;
  circuitBreakerTripped: boolean;
  circuitBreakerReason: string | null;
  counts: {
    totalActiveEntries: number;
    confirmedSatisfied: number;
    likelyOwnedUnaccepted: number;
    likelyOwnedConfirmable: number;
    likelyOwnedOtherSourceOnly: number;
    likelyOwnedAmbiguous: number;
    likelyOwnedDeclarationChanged?: number;
    netMissing: number;
    ignored: number;
    totalLegacyCostuanCoMigrations: number;
    reliableHighWaterMark: number | null;
    netMissingNewCount: number;
    netMissingHistoricalCount: number;
    hwmIgnoredCount: number;
  };
  buckets: {
    netMissing: ReconciledUpstreamEntry[];
    likelyOwnedUnaccepted: ReconciledUpstreamEntry[];
    confirmedSatisfied: ReconciledUpstreamEntry[];
    ignored: ReconciledUpstreamEntry[];
  };
}

export interface UpstreamRadarOverviewItem {
  subscriptionId: number;
  source: string;
  creatorId: number;
  creatorName: string;
  preference: string | null;
  localWorkCount: number;
  trackingGroup: 'owned' | 'roster_only';
  sourceCollectionId: string;
  wpPostId: number;
  collectionTitle: string;
  declaredWorkCount: number | null;
  collectionUrl: string | null;
  lastModifiedGmt: string | null;
  lastUpdateNote: string | null;
  lastSyncedAt: string | null;
  circuitBreakerTripped: boolean;
  circuitBreakerReason: string | null;
  counts: CreatorReconciliationResult['counts'];
}

export interface UpstreamRadarPipelineSummary {
  unscheduledOwnedNetMissing: number;
  stagingInFlightCount: number;
  stagingFailedCount: number;
  recycleFailedCount: number;
  unpackedReadyCount: number;
}

export interface UpstreamRadarSourceBreakdown {
  source: string;
  displayName: string;
  enabled: boolean;
  supportsAutomatedStaging: boolean;
  subscribedCreators: number;
  ownedSubscribedCreators: number;
  rosterOnlySubscribedCreators: number;
  totalNetMissing: number;
  ownedNetMissing: number;
  unscheduledOwnedNetMissing: number;
  rosterOnlyNetMissing: number;
  creatorsWithNetMissing: number;
  ownedCreatorsWithNetMissing: number;
  circuitOpenCount: number;
  lastSyncedAt: string | null;
  lastSyncStatus: string | null;
}

export interface UpstreamRadarSummary {
  enabledSources: number;
  subscribedCreators: number;
  ownedSubscribedCreators: number;
  rosterOnlySubscribedCreators: number;
  totalNetMissing: number;
  creatorsWithNetMissing: number;
  ownedNetMissing: number;
  ownedCreatorsWithNetMissing: number;
  rosterOnlyNetMissing: number;
  rosterOnlyCreatorsWithNetMissing: number;
  actionableBadgeCount: number;
  totalLikelyOwned: number;
  totalLikelyOwnedConfirmable: number;
  ownedLikelyOwnedConfirmable: number;
  totalIgnored: number;
  circuitOpenCount: number;
  lastSyncedAt: string | null;
  pipeline?: UpstreamRadarPipelineSummary;
  bySource?: UpstreamRadarSourceBreakdown[];
}

export interface ConfirmLegacyCoverageReceipt {
  source: string;
  creatorId: number;
  requestKey: string;
  confirmedCount: number;
  attachedPostCount: number;
  coMigratedSiblingCount: number;
  coMigratedSourceWorkIds: number[];
  skippedAlreadyFulfilled: number;
}

export const updateSourceConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    displayName: z.string().trim().min(1).max(120).optional(),
    mirrorDomains: z.array(z.string().trim().min(1).max(255)).max(12).optional(),
    activeDomain: z.string().trim().min(1).max(255).nullable().optional(),
    categorySlugs: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
    excludedCategoryIds: z.array(z.number().int().positive()).max(50).optional(),
    syncIntervalMinutes: z.number().int().min(15).max(10_080).optional()
  })
  .strict();

export const commitBatchBindingsSchema = z
  .object({
    bindings: z
      .array(
        z
          .object({
            wpPostId: z.number().int().positive(),
            creatorId: z.number().int().positive(),
            collectionTitle: z.string().trim().min(1).max(500),
            declaredWorkCount: z.number().int().nonnegative().nullable().optional(),
            categories: z.array(z.number().int().nonnegative()).max(50).optional()
          })
          .strict()
      )
      .min(1)
      .max(500)
  })
  .strict();

export const batchDeleteSubscriptionsSchema = z
  .object({
    subscriptionIds: z.array(z.number().int().positive()).min(1).max(500),
    source: z.string().trim().min(1).max(60).optional()
  })
  .strict();

export const ignoreUpstreamEntriesSchema = z
  .object({
    source: z.string().trim().min(1).max(60).optional(),
    subscriptionId: z.number().int().positive().optional(),
    entryIds: z.array(z.number().int().positive()).min(1).max(2000).optional(),
    ignoreAllCurrentNetMissing: z.boolean().optional(),
    ignoreBeforeOrder: z.number().int().positive().optional(),
    reason: z.string().trim().min(1).max(300).optional()
  })
  .strict()
  .refine(
    (v) => {
      const modes = [
        Array.isArray(v.entryIds) && v.entryIds.length > 0,
        Boolean(v.ignoreAllCurrentNetMissing),
        v.ignoreBeforeOrder !== undefined
      ].filter(Boolean).length;
      return modes === 1;
    },
    {
      message: '必须且仅能选择一种忽略方式：entryIds、ignoreAllCurrentNetMissing=true 或 ignoreBeforeOrder。'
    }
  );

export const ignoreHistoricalBacklogSchema = z
  .object({
    creatorIds: z.array(z.number().int().positive()).min(1).max(2000).optional(),
    maxOrderByCreatorId: z.record(z.string().regex(/^\d+$/), z.number().int().nonnegative()).optional()
  })
  .strict();

export const restoreHistoricalBacklogSchema = z
  .object({
    creatorIds: z.array(z.number().int().positive()).min(1).max(2000).optional()
  })
  .strict();

export const unignoreUpstreamEntriesSchema = z
  .object({
    source: z.string().trim().min(1).max(60).optional(),
    subscriptionId: z.number().int().positive().optional(),
    entryIds: z.array(z.number().int().positive()).min(1).max(2000).optional(),
    unignoreAll: z.boolean().optional()
  })
  .strict()
  .refine((v) => Boolean(v.unignoreAll) || (Array.isArray(v.entryIds) && v.entryIds.length > 0), {
    message: '必须提供 entryIds 或设置 unignoreAll=true。'
  });

export const confirmLegacyCoverageSchema = z
  .object({
    source: z.string().trim().min(1).max(60).optional(),
    subscriptionId: z.number().int().positive().optional(),
    requestKey: z.string().trim().min(1).max(160),
    reason: z.string().trim().min(1).max(1000).optional(),
    items: z
      .array(
        z
          .object({
            entryId: z.number().int().positive(),
            localWorkId: z.number().int().positive(),
            expectedDeclarationFingerprint: z.string().trim().min(8).max(64).optional()
          })
          .strict()
      )
      .min(1)
      .max(500)
  })
  .strict()
  .refine((v) => Boolean(v.source || v.subscriptionId), {
    message: '必须提供 source 或 subscriptionId。'
  });

interface UpstreamSourceRow {
  source: string;
  adapter_kind: string;
  display_name: string;
  enabled: number;
  mirror_domains_json: string;
  active_domain: string | null;
  category_slugs_json: string;
  excluded_category_ids_json: string;
  sync_interval_minutes: number;
  cursor_modified_gmt: string | null;
  last_synced_at: string | null;
  last_sync_status: string | null;
  last_sync_error: string | null;
}

interface SubscriptionRow {
  id: number;
  source: string;
  creator_id: number;
  creator_name: string;
  preference: string | null;
  source_collection_id: string;
  wp_post_id: number;
  collection_title: string;
  declared_work_count: number | null;
  categories_json: string;
  is_active: number;
  last_modified_gmt: string | null;
  last_update_note: string | null;
  last_parsed_entry_count: number;
  last_unparsed_line_count: number;
  last_synced_at: string | null;
  last_sync_status: string | null;
  last_sync_error: string | null;
  circuit_breaker_tripped: number;
  circuit_breaker_reason: string | null;
}

interface SnapshotEntryRow {
  id: number;
  subscription_id: number;
  source: string;
  entry_key: string;
  source_order: number | null;
  source_order_label: string | null;
  raw_title: string;
  clean_title: string;
  media_summary: string | null;
  declared_images: number | null;
  declared_videos: number | null;
  declared_bytes: number | null;
  order_collision: number;
  is_active: number;
  first_seen_at: string;
  last_seen_at: string;
  last_seen_revision: string | null;
  content_hash: string;
  metadata_json: string;
}

function compactIdentityKey(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function buildBigrams(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  const chars = [...text];
  for (let i = 0; i < chars.length - 1; i += 1) {
    const bg = `${chars[i]}${chars[i + 1]}`;
    counts.set(bg, (counts.get(bg) ?? 0) + 1);
  }
  return counts;
}

function diceBigramSimilarity(a: string, b: string): number {
  const ca = [...a];
  const cb = [...b];
  if (ca.length < 2 || cb.length < 2) return 0;
  const mapA = buildBigrams(a);
  const mapB = buildBigrams(b);
  let overlap = 0;
  for (const [bg, countA] of mapA.entries()) {
    const countB = mapB.get(bg);
    if (countB) overlap += Math.min(countA, countB);
  }
  return (2 * overlap) / (ca.length - 1 + (cb.length - 1));
}

function parseIgnoredEntryMetadata(rawJson: string | null | undefined): {
  ignoredAt: string | null;
  ignoredReason: string | null;
} {
  if (!rawJson || !rawJson.includes('ignoredAt')) {
    return { ignoredAt: null, ignoredReason: null };
  }
  try {
    const parsed = JSON.parse(rawJson) as { ignoredAt?: unknown; ignoredReason?: unknown };
    const ignoredAt = typeof parsed.ignoredAt === 'string' && parsed.ignoredAt.trim().length > 0 ? parsed.ignoredAt : null;
    const ignoredReason =
      ignoredAt && typeof parsed.ignoredReason === 'string' && parsed.ignoredReason.trim().length > 0
        ? parsed.ignoredReason
        : null;
    return { ignoredAt, ignoredReason };
  } catch {
    return { ignoredAt: null, ignoredReason: null };
  }
}

const EMBEDDED_ORDER_MARKER_RE =
  /(?<![A-Za-z0-9])(?:NO\.?|VOL\.?)\s*\d{1,6}(?!\d)(?:[\s\-_–—:：.、/|]+|(?=[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF【\[（(《「『]))(.+)$/iu;

function extractEmbeddedOrderTail(raw: string): string | null {
  const normalized = raw.normalize('NFKC').trim();
  const m = EMBEDDED_ORDER_MARKER_RE.exec(normalized);
  if (!m || m.index === 0) return null;
  const prefix = normalized.slice(0, m.index).trim();
  if (!prefix || prefix.length > 60) return null;
  const tail = m[1]!.trim();
  return tail.length >= 2 ? tail : null;
}

interface CanonicalDeclarationSnapshot {
  entryKey: string;
  sourceOrder: number | null;
  title: string;
  normalizedTitle: string;
  mediaSummary: string | null;
  declaredImages: number | null;
  declaredVideos: number | null;
  declaredBytes: number | null;
  fingerprint: string;
}

function normalizePositiveCount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.trunc(value);
}

function parseStoredDeclarationMetadata(rawJson: string | null | undefined): {
  declaredImages: number | null;
  declaredVideos: number | null;
  declaredBytes: number | null;
} {
  if (!rawJson) return { declaredImages: null, declaredVideos: null, declaredBytes: null };
  try {
    const parsed = JSON.parse(rawJson) as {
      declaredImages?: unknown;
      declaredVideos?: unknown;
      declaredBytes?: unknown;
    };
    return {
      declaredImages: normalizePositiveCount(parsed?.declaredImages),
      declaredVideos: normalizePositiveCount(parsed?.declaredVideos),
      declaredBytes: normalizePositiveCount(parsed?.declaredBytes)
    };
  } catch {
    return { declaredImages: null, declaredVideos: null, declaredBytes: null };
  }
}

export function buildCanonicalDeclarationSnapshot(input: {
  entryKey: string;
  sourceOrder: number | null;
  title: string;
  mediaSummary?: string | null;
  declaredImages?: number | null;
  declaredVideos?: number | null;
  declaredBytes?: number | null;
  metadataJson?: string | null;
}): CanonicalDeclarationSnapshot {
  const stripped = stripRuntimeTitleNoise(input.title ?? '');
  const normalizedTitle = strippedKeyOf(stripped.text);
  const metaCounts = parseStoredDeclarationMetadata(input.metadataJson);
  const parsedSummary = parseMediaSummary(input.mediaSummary);

  const declaredImages =
    normalizePositiveCount(input.declaredImages) ??
    metaCounts.declaredImages ??
    normalizePositiveCount(parsedSummary?.declaredImages) ??
    normalizePositiveCount(stripped.fallbackMedia?.declaredImages);
  const declaredVideos =
    normalizePositiveCount(input.declaredVideos) ??
    metaCounts.declaredVideos ??
    normalizePositiveCount(parsedSummary?.declaredVideos) ??
    normalizePositiveCount(stripped.fallbackMedia?.declaredVideos);
  const declaredBytes =
    normalizePositiveCount(input.declaredBytes) ??
    metaCounts.declaredBytes ??
    normalizePositiveCount(parsedSummary?.declaredBytes) ??
    normalizePositiveCount(stripped.fallbackMedia?.declaredBytes);

  const mediaSummary =
    (typeof input.mediaSummary === 'string' && input.mediaSummary.trim().length > 0
      ? input.mediaSummary.trim()
      : null) ??
    stripped.fallbackMedia?.mediaSummary ??
    null;

  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        input.entryKey,
        input.sourceOrder ?? null,
        normalizedTitle,
        declaredImages,
        declaredVideos,
        declaredBytes
      ])
    )
    .digest('hex')
    .slice(0, 24);

  return {
    entryKey: input.entryKey,
    sourceOrder: input.sourceOrder ?? null,
    title: stripped.text || (input.title ?? '').trim(),
    normalizedTitle,
    mediaSummary,
    declaredImages,
    declaredVideos,
    declaredBytes,
    fingerprint
  };
}

export function detectSubstantiveDeclarationDrift(
  previous: CanonicalDeclarationSnapshot,
  current: CanonicalDeclarationSnapshot,
  options: { entryKeyChanged?: boolean } = {}
): UpstreamDeclarationChangedField[] {
  const changed: UpstreamDeclarationChangedField[] = [];
  if (options.entryKeyChanged || previous.entryKey !== current.entryKey) {
    changed.push('entry_key');
  }
  if (previous.normalizedTitle !== current.normalizedTitle) {
    changed.push('title');
  }
  if (previous.declaredImages !== current.declaredImages) {
    changed.push('images');
  }
  if (previous.declaredVideos !== current.declaredVideos) {
    changed.push('videos');
  }
  if (previous.declaredBytes !== current.declaredBytes) {
    if (previous.declaredBytes === null || current.declaredBytes === null) {
      changed.push('bytes');
    } else {
      const diff = Math.abs(previous.declaredBytes - current.declaredBytes);
      const tolerance = Math.max(2 * 1024 * 1024, Math.max(previous.declaredBytes, current.declaredBytes) * 0.02);
      if (diff > tolerance) {
        changed.push('bytes');
      }
    }
  }
  return changed;
}

function toDeclarationSnapshotView(snapshot: CanonicalDeclarationSnapshot): UpstreamDeclarationSnapshotView {
  return {
    title: snapshot.title,
    mediaSummary: snapshot.mediaSummary,
    declaredImages: snapshot.declaredImages,
    declaredVideos: snapshot.declaredVideos,
    declaredBytes: snapshot.declaredBytes
  };
}

function formatDeclarationChangeReason(change: UpstreamDeclarationChangeSummary): string {
  const fieldLabels: Record<UpstreamDeclarationChangedField, string> = {
    entry_key: '同编号条目拆分/键变化',
    title: '标题变化',
    images: '图片数变化',
    videos: '视频数变化',
    bytes: '体积变化'
  };
  const labelText = change.changedFields.map((f) => fieldLabels[f]).join('、');
  if (change.kind === 'order_collision_key_shift') {
    return `来源声明变化，待核对（原已签认条目 ${change.previousSourceWorkId} 因同号碰撞拆分或键变化，检测到：${labelText}；禁止自动沿用或一键核销）`;
  }
  if (change.kind === 'unnumbered_key_shift') {
    return `来源声明变化，待核对（原已签认无编号条目 ${change.previousSourceWorkId} 声明变更导致键更新，检测到：${labelText}；禁止一键核销）`;
  }
  return `来源声明变化，待核对（相对已签认版本检测到：${labelText}；需人工复核并重新确认）`;
}

function parseJsonStringArray(raw: string | null | undefined, fallback: readonly string[]): string[] {
  if (!raw) return [...fallback];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    }
  } catch {
    // ignore malformed json
  }
  return [...fallback];
}

function parseJsonIntArray(raw: string | null | undefined, fallback: readonly number[]): number[] {
  if (!raw) return [...fallback];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is number => typeof item === 'number' && Number.isInteger(item));
    }
  } catch {
    // ignore malformed json
  }
  return [...fallback];
}

function compareGmtTimestamps(a: string, b: string): number {
  const validDiff = compareValidGmtTimestamps(a, b);
  if (validDiff !== null) return validDiff;
  return a.localeCompare(b);
}

/**
 * Pure read helper used by resource-catalog-builder, companion-read-service, and source-evidence-service.
 * Safe under PRAGMA query_only=ON and when 000039 tables do not yet exist.
 */
export function loadUpstreamSourceDomainMap(
  db: DatabaseSync
): Map<string, { activeDomain: string | null; mirrorDomains: string[] }> {
  const result = new Map<string, { activeDomain: string | null; mirrorDomains: string[] }>();
  if (!tableExists(db, 'upstream_sources')) return result;
  const rows = db
    .prepare('SELECT source, active_domain, mirror_domains_json FROM upstream_sources')
    .all() as Array<{ source: string; active_domain: string | null; mirror_domains_json: string }>;
  for (const row of rows) {
    const normalizedSource = row.source.trim().toLowerCase();
    if (!normalizedSource) continue;
    const domains = parseJsonStringArray(row.mirror_domains_json, [])
      .map((d) => d.trim())
      .filter(Boolean);
    const activeRaw = row.active_domain?.trim() || null;
    const active = activeRaw ?? domains[0] ?? null;
    result.set(normalizedSource, { activeDomain: active, mirrorDomains: domains });
  }
  return result;
}

export const DEFAULT_UPSTREAM_SUMMARY_CACHE_TTL_MS = 60_000;

interface CachedUpstreamEntry<T> {
  radarWriteVersion: number;
  galleryStatsVersion: number;
  dataVersion: number;
  totalChanges: number;
  expiresAt: number;
  value: T;
}

interface CachedOverviewPayload {
  items: UpstreamRadarOverviewItem[];
  ownedNetMissingEntryIds: number[];
  netMissingCandidates: CrossSiteNetMissingCandidate[];
  creatorNamesByCreatorId: Record<number, string[]>;
}

interface CachedPendingFeedPayload {
  creators: UpstreamPendingFeedCreatorGroup[];
}

interface UpstreamDbReadCache {
  summary?: CachedUpstreamEntry<UpstreamRadarSummary>;
  overviewBySource: Map<string, CachedUpstreamEntry<CachedOverviewPayload>>;
  pendingFeedBySource: Map<string, CachedUpstreamEntry<CachedPendingFeedPayload>>;
}

let upstreamRadarWriteVersion = 0;
const readCacheByDb = new WeakMap<DatabaseSync, UpstreamDbReadCache>();

export function invalidateUpstreamRadarCache(): void {
  upstreamRadarWriteVersion += 1;
}

onUpstreamAdapterRegistryChanged(() => {
  invalidateUpstreamRadarCache();
});

function getOrCreateDbReadCache(db: DatabaseSync): UpstreamDbReadCache {
  let entry = readCacheByDb.get(db);
  if (!entry) {
    entry = { overviewBySource: new Map(), pendingFeedBySource: new Map() };
    readCacheByDb.set(db, entry);
  }
  return entry;
}

function isDatabaseQueryOnly(db: DatabaseSync): boolean {
  try {
    const row = db.prepare('PRAGMA query_only').get() as { query_only?: number } | undefined;
    return Number(row?.query_only ?? 0) === 1;
  } catch {
    return false;
  }
}

function readSqliteChangeMarkers(db: DatabaseSync): { dataVersion: number; totalChanges: number } {
  const dvRow = db.prepare('PRAGMA data_version').get() as { data_version?: number } | undefined;
  const tcRow = db.prepare('SELECT total_changes() AS n').get() as { n?: number } | undefined;
  return {
    dataVersion: Number(dvRow?.data_version ?? 0),
    totalChanges: Number(tcRow?.n ?? 0)
  };
}

interface StorageVolumeMetaRow {
  id: number;
  root_path: string;
  is_enabled: number;
  canonical_root_key: string;
  identity_meta_json: string | null;
}

function computeLocalDirectoryFingerprint(
  local: {
    id: number;
    work_id: number | null;
    is_active: number;
    folder_active: number;
    absolute_path: string;
    folder_root_path: string | null;
    volume_id?: number | null;
  },
  volRow: StorageVolumeMetaRow | undefined
): string {
  const volId = local.volume_id ?? PRIMARY_VOLUME_ID;
  return [
    local.id,
    local.work_id ?? '',
    local.is_active,
    local.folder_active,
    volId,
    local.folder_root_path ?? '',
    local.absolute_path,
    volRow?.root_path ?? '',
    volRow?.is_enabled ?? '',
    volRow?.canonical_root_key ?? '',
    volRow?.identity_meta_json ?? ''
  ].join('|');
}

export class UpstreamRadarService {
  private static readonly activeSyncsByDb = new WeakMap<DatabaseSync, Map<string, Promise<UpstreamSyncResult>>>();
  private static readonly activeSyncPromises = new Set<Promise<UpstreamSyncResult>>();
  private static readonly fullSyncSeqByDb = new WeakMap<
    DatabaseSync,
    Map<string, { nextSeq: number; lastCommittedSeq: number }>
  >();
  private static readonly subSyncSeqByDb = new WeakMap<
    DatabaseSync,
    { nextSeq: number; lastCommittedBySubId: Map<number, number> }
  >();

  constructor(
    private readonly db: DatabaseSync = databaseManager.connection,
    private readonly networkOverrides: { fetchImpl?: FetchLike; dnsLookupImpl?: DnsLookupFn } = {}
  ) {}

  static async waitForIdle(): Promise<void> {
    await Promise.allSettled([...UpstreamRadarService.activeSyncPromises]);
  }

  private getDbActiveSyncMap(): Map<string, Promise<UpstreamSyncResult>> {
    let map = UpstreamRadarService.activeSyncsByDb.get(this.db);
    if (!map) {
      map = new Map();
      UpstreamRadarService.activeSyncsByDb.set(this.db, map);
    }
    return map;
  }

  private getFullSyncSeqState(source: string): { nextSeq: number; lastCommittedSeq: number } {
    let bySource = UpstreamRadarService.fullSyncSeqByDb.get(this.db);
    if (!bySource) {
      bySource = new Map();
      UpstreamRadarService.fullSyncSeqByDb.set(this.db, bySource);
    }
    let state = bySource.get(source);
    if (!state) {
      state = { nextSeq: 0, lastCommittedSeq: 0 };
      bySource.set(source, state);
    }
    return state;
  }

  private getSubSyncSeqState(): { nextSeq: number; lastCommittedBySubId: Map<number, number> } {
    let state = UpstreamRadarService.subSyncSeqByDb.get(this.db);
    if (!state) {
      state = { nextSeq: 0, lastCommittedBySubId: new Map() };
      UpstreamRadarService.subSyncSeqByDb.set(this.db, state);
    }
    return state;
  }

  private requireAdapter(source: string): UpstreamSourceAdapter {
    const normalized = source.trim().toLowerCase();
    const adapter = getUpstreamAdapter(normalized);
    if (!adapter) {
      throw new UpstreamRadarError(`不支持的上游资源站适配器：${source}`, 'UNSUPPORTED_SOURCE', 404);
    }
    return adapter;
  }

  private mapSourceRow(
    adapter: UpstreamSourceAdapter,
    row: UpstreamSourceRow | undefined,
    subStats: { total: number; circuitOpen: number }
  ): UpstreamSourceSummaryView {
    const mirrorDomains = parseJsonStringArray(row?.mirror_domains_json, []);
    const activeDomain = row?.active_domain && mirrorDomains.includes(row.active_domain)
      ? row.active_domain
      : (mirrorDomains[0] ?? null);

    return {
      source: adapter.source,
      adapterKind: row?.adapter_kind ?? adapter.adapterKind,
      displayName: row?.display_name ?? adapter.defaultDisplayName,
      enabled: row ? row.enabled === 1 : false,
      supportsAutomatedStaging: adapter.supportsAutomatedStaging,
      mirrorDomains,
      activeDomain,
      categorySlugs: parseJsonStringArray(row?.category_slugs_json, adapter.defaultCategorySlugs),
      excludedCategoryIds: parseJsonIntArray(row?.excluded_category_ids_json, adapter.defaultExcludedCategoryIds),
      syncIntervalMinutes: row?.sync_interval_minutes ?? 720,
      cursorModifiedGmt: row?.cursor_modified_gmt ?? null,
      lastSyncedAt: row?.last_synced_at ?? null,
      lastSyncStatus: row?.last_sync_status ?? null,
      lastSyncError: row?.last_sync_error ?? null,
      subscriptionCount: Number(subStats.total ?? 0),
      circuitOpenCount: Number(subStats.circuitOpen ?? 0)
    };
  }

  listSources(): UpstreamSourceSummaryView[] {
    const rows = tableExists(this.db, 'upstream_sources')
      ? (this.db.prepare('SELECT * FROM upstream_sources').all() as unknown as UpstreamSourceRow[])
      : [];
    const bySource = new Map(rows.map((r) => [r.source, r]));
    const statsBySource = new Map<string, { total: number; circuitOpen: number }>();
    if (tableExists(this.db, 'upstream_subscriptions')) {
      const statRows = this.db
        .prepare(
          `SELECT source, COUNT(*) AS total, SUM(CASE WHEN circuit_breaker_tripped=1 THEN 1 ELSE 0 END) AS circuitOpen
           FROM upstream_subscriptions WHERE is_active=1
           GROUP BY source`
        )
        .all() as Array<{ source: string; total: number; circuitOpen: number | null }>;
      for (const s of statRows) {
        statsBySource.set(s.source, { total: Number(s.total ?? 0), circuitOpen: Number(s.circuitOpen ?? 0) });
      }
    }
    return listRegisteredUpstreamAdapters().map((adapter) =>
      this.mapSourceRow(adapter, bySource.get(adapter.source), statsBySource.get(adapter.source) ?? { total: 0, circuitOpen: 0 })
    );
  }

  getSourceConfig(source: string): UpstreamSourceSummaryView {
    const adapter = this.requireAdapter(source);
    const row = tableExists(this.db, 'upstream_sources')
      ? (this.db.prepare('SELECT * FROM upstream_sources WHERE source=?').get(adapter.source) as UpstreamSourceRow | undefined)
      : undefined;
    const subStats = tableExists(this.db, 'upstream_subscriptions')
      ? (this.db
          .prepare(
            `SELECT COUNT(*) AS total, SUM(CASE WHEN circuit_breaker_tripped=1 THEN 1 ELSE 0 END) AS circuitOpen
             FROM upstream_subscriptions WHERE source=? AND is_active=1`
          )
          .get(adapter.source) as { total: number; circuitOpen: number | null })
      : { total: 0, circuitOpen: 0 };
    return this.mapSourceRow(adapter, row, {
      total: Number(subStats.total ?? 0),
      circuitOpen: Number(subStats.circuitOpen ?? 0)
    });
  }

  private markResourceCatalogDirtyForSource(source: string): void {
    if (!tableExists(this.db, 'resource_catalog_state')) return;
    this.db
      .prepare(
        `UPDATE resource_catalog_state
         SET generation = generation + 1
         WHERE creator_id IN (
           SELECT DISTINCT creator_id FROM archive_catalog_collections WHERE source = ?
         )`
      )
      .run(source);
  }

  private markResourceCatalogDirtyForCreator(creatorId: number): void {
    if (!tableExists(this.db, 'resource_catalog_state')) return;
    this.db
      .prepare('UPDATE resource_catalog_state SET generation = generation + 1 WHERE creator_id = ?')
      .run(creatorId);
  }

  private ensureSourceRowExistsInTx(adapter: UpstreamSourceAdapter): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO upstream_sources (
           source, adapter_kind, display_name, enabled, mirror_domains_json, active_domain,
           category_slugs_json, excluded_category_ids_json, sync_interval_minutes, created_at, updated_at
         ) VALUES (?, ?, ?, 0, '[]', NULL, ?, ?, 720, ?, ?)`
      )
      .run(
        adapter.source,
        adapter.adapterKind,
        adapter.defaultDisplayName,
        JSON.stringify([...adapter.defaultCategorySlugs]),
        JSON.stringify([...adapter.defaultExcludedCategoryIds]),
        now,
        now
      );
  }

  updateSourceConfig(source: string, rawInput: unknown): UpstreamSourceSummaryView {
    const adapter = this.requireAdapter(source);
    const input = updateSourceConfigSchema.parse(rawInput);
    const current = this.getSourceConfig(adapter.source);

    const nextMirrors = input.mirrorDomains !== undefined
      ? [...new Set(input.mirrorDomains.map((d) => normalizeMirrorDomain(d)))]
      : current.mirrorDomains;

    let nextActive: string | null = current.activeDomain;
    if (input.activeDomain !== undefined) {
      if (input.activeDomain === null) {
        nextActive = nextMirrors[0] ?? null;
      } else {
        const normalizedActive = normalizeMirrorDomain(input.activeDomain);
        if (!nextMirrors.includes(normalizedActive)) {
          throw new UpstreamRadarError('当前活跃镜像域名必须包含在镜像域池列表中。', 'ACTIVE_DOMAIN_NOT_IN_POOL', 400);
        }
        nextActive = normalizedActive;
      }
    } else if (!nextActive || !nextMirrors.includes(nextActive)) {
      nextActive = nextMirrors[0] ?? null;
    }

    const nextEnabled = input.enabled ?? current.enabled;
    if (nextEnabled && nextMirrors.length === 0) {
      throw new UpstreamRadarError('启用上游自动巡检前，请先配置至少一个 HTTPS 镜像域名。', 'MISSING_MIRROR_DOMAINS', 400);
    }

    const nextCategories = input.categorySlugs ?? current.categorySlugs;
    const nextExcluded = input.excludedCategoryIds ?? current.excludedCategoryIds;
    const nextInterval = input.syncIntervalMinutes ?? current.syncIntervalMinutes;
    const nextDisplayName = input.displayName ?? current.displayName;
    const now = new Date().toISOString();

    runInWriteTransaction(this.db, 'upstream_update_source_config', () => {
      this.ensureSourceRowExistsInTx(adapter);
      this.db
        .prepare(
          `UPDATE upstream_sources
           SET display_name=?, enabled=?, mirror_domains_json=?, active_domain=?,
               category_slugs_json=?, excluded_category_ids_json=?, sync_interval_minutes=?, updated_at=?
           WHERE source=?`
        )
        .run(
          nextDisplayName,
          nextEnabled ? 1 : 0,
          JSON.stringify(nextMirrors),
          nextActive,
          JSON.stringify(nextCategories),
          JSON.stringify(nextExcluded),
          nextInterval,
          now,
          adapter.source
        );
      if (nextActive !== current.activeDomain) {
        this.markResourceCatalogDirtyForSource(adapter.source);
      }
    });

    invalidateUpstreamRadarCache();
    return this.getSourceConfig(adapter.source);
  }

  private buildAdapterContext(config: UpstreamSourceRuntimeConfig, signal?: AbortSignal): UpstreamAdapterExecutionContext {
    return {
      config,
      fetchImpl: this.networkOverrides.fetchImpl,
      dnsLookupImpl: this.networkOverrides.dnsLookupImpl,
      signal
    };
  }

  /**
   * 5-minute Cold-Start Batch Binding Wizard preview:
   * Fetches index posts via lightweight _fields GETs (default cosplay-gallery + foreign-photos),
   * extracts primary creator + parenthesized aliases, and matches against canonical creators & aliases.
   * Never writes to DB when persistActiveDomain=false or when the SQLite connection is read-only.
   */
  async previewColdStartBindings(
    source: string,
    optionsOrSignal?: AbortSignal | { signal?: AbortSignal; persistActiveDomain?: boolean }
  ): Promise<ColdStartPreviewResult> {
    const signal = optionsOrSignal instanceof AbortSignal ? optionsOrSignal : optionsOrSignal?.signal;
    const persistActiveDomain =
      optionsOrSignal instanceof AbortSignal ? true : (optionsOrSignal?.persistActiveDomain ?? true);
    const adapter = this.requireAdapter(source);
    const config = this.getSourceConfig(adapter.source);
    if (!config.mirrorDomains.length) {
      throw new UpstreamRadarError('请先配置至少一个可用的上游 HTTPS 镜像域名后再扫描目录索引。', 'MISSING_MIRROR_DOMAINS', 400);
    }

    const fetched = await adapter.fetchIndex(this.buildAdapterContext(config, signal));

    if (
      persistActiveDomain &&
      fetched.resolvedDomain &&
      fetched.resolvedDomain !== config.activeDomain &&
      !isDatabaseQueryOnly(this.db)
    ) {
      runInWriteTransaction(this.db, 'upstream_persist_resolved_domain', () => {
        this.ensureSourceRowExistsInTx(adapter);
        this.db
          .prepare('UPDATE upstream_sources SET active_domain=?, updated_at=? WHERE source=?')
          .run(fetched.resolvedDomain, new Date().toISOString(), adapter.source);
        this.markResourceCatalogDirtyForSource(adapter.source);
      });
      invalidateUpstreamRadarCache();
    }

    const creators = this.db
      .prepare(
        `SELECT c.id, c.canonical_name, c.normalized_name, c.preference,
           (SELECT COUNT(DISTINCT lw.work_id)
            FROM archive_catalog_local_works lw
            JOIN archive_catalog_local_creator_folders lf ON lf.id = lw.local_creator_folder_id
            WHERE lf.creator_id = c.id AND lf.is_active = 1 AND lw.is_active = 1 AND lw.work_id IS NOT NULL) AS localWorkCount
         FROM archive_catalog_creators c
         WHERE c.is_active = 1
         ORDER BY c.id`
      )
      .all() as Array<{
      id: number;
      canonical_name: string;
      normalized_name: string;
      preference: string | null;
      localWorkCount: number;
    }>;

    const aliases = this.db
      .prepare(
        `SELECT a.creator_id, a.alias, a.normalized_alias
         FROM archive_catalog_creator_aliases a
         JOIN archive_catalog_creators c ON c.id = a.creator_id
         WHERE c.is_active = 1`
      )
      .all() as Array<{ creator_id: number; alias: string; normalized_alias: string }>;

    const aliasesByCreatorId = new Map<number, string[]>();
    for (const a of aliases) {
      let arr = aliasesByCreatorId.get(a.creator_id);
      if (!arr) {
        arr = [];
        aliasesByCreatorId.set(a.creator_id, arr);
      }
      arr.push(a.alias);
    }

    const creatorById = new Map(creators.map((c) => [c.id, c]));
    const byNormalizedName = new Map<string, Array<{ creatorId: number; matchedBy: 'canonical_name' | 'alias' }>>();
    const addIndex = (norm: string, entry: { creatorId: number; matchedBy: 'canonical_name' | 'alias' }) => {
      if (!norm) return;
      let list = byNormalizedName.get(norm);
      if (!list) {
        list = [];
        byNormalizedName.set(norm, list);
      }
      if (!list.some((existing) => existing.creatorId === entry.creatorId)) {
        list.push(entry);
      }
    };
    for (const c of creators) addIndex(c.normalized_name, { creatorId: c.id, matchedBy: 'canonical_name' });
    for (const a of aliases) addIndex(a.normalized_alias, { creatorId: a.creator_id, matchedBy: 'alias' });

    const existingSubs = this.db
      .prepare(
        `SELECT s.wp_post_id, s.creator_id, c.canonical_name
         FROM upstream_subscriptions s
         JOIN archive_catalog_creators c ON c.id = s.creator_id
         WHERE s.source=? AND s.is_active=1`
      )
      .all(adapter.source) as Array<{ wp_post_id: number; creator_id: number; canonical_name: string }>;
    const existingSubByPostId = new Map(existingSubs.map((r) => [r.wp_post_id, r]));
    const boundCreatorIds = new Set(existingSubs.map((r) => r.creator_id));

    const otherBoundRows = this.db
      .prepare(
        `SELECT DISTINCT s.creator_id, s.source
         FROM upstream_subscriptions s
         WHERE s.source <> ? AND s.is_active = 1
         ORDER BY s.source ASC`
      )
      .all(adapter.source) as Array<{ creator_id: number; source: string }>;
    const otherBoundSourcesByCreatorId = new Map<number, string[]>();
    for (const row of otherBoundRows) {
      if (!getUpstreamAdapter(row.source)) continue;
      let arr = otherBoundSourcesByCreatorId.get(row.creator_id);
      if (!arr) {
        arr = [];
        otherBoundSourcesByCreatorId.set(row.creator_id, arr);
      }
      arr.push(row.source);
    }

    let exactUniqueCount = 0;
    let exactUniqueOwnedCount = 0;
    let exactUniqueRosterOnlyCount = 0;
    let ambiguousCount = 0;
    let unmatchedCount = 0;
    let alreadyBoundCount = 0;
    const exactPostByCreatorId = new Map<number, ColdStartBindingCandidate>();

    const items: ColdStartBindingCandidate[] = fetched.items.map((post) => {
      const bound = existingSubByPostId.get(post.wpPostId);
      const collectionUrl = adapter.buildCollectionUrl(fetched.resolvedDomain, post.sourceCollectionId);
      if (bound) {
        alreadyBoundCount += 1;
        const boundCreator = creatorById.get(bound.creator_id);
        const boundLocalWorkCount = Number(boundCreator?.localWorkCount ?? 0);
        return {
          wpPostId: post.wpPostId,
          sourceCollectionId: post.sourceCollectionId,
          title: post.title,
          modifiedGmt: post.modifiedGmt,
          categories: post.categories,
          primaryName: post.parsedIdentity.primaryName,
          aliases: post.parsedIdentity.aliases,
          declaredWorkCount: post.parsedIdentity.declaredWorkCount,
          collectionUrl,
          alreadyBound: true,
          boundCreatorId: bound.creator_id,
          boundCreatorName: bound.canonical_name,
          confidence: 'already_bound',
          defaultSelected: false,
          recommendedCreatorId: bound.creator_id,
          recommendedLocalWorkCount: boundLocalWorkCount,
          isRosterOnly: boundLocalWorkCount === 0,
          otherBoundSources: [...(otherBoundSourcesByCreatorId.get(bound.creator_id) ?? [])],
          candidates: []
        };
      }

      const candidateMap = new Map<number, ColdStartCandidateCreator>();
      const collectMatches = (rawName: string) => {
        const norm = normalizeCreatorIdentity(rawName);
        if (!norm) return;
        for (const hit of byNormalizedName.get(norm) ?? []) {
          const creator = creatorById.get(hit.creatorId);
          if (!creator) continue;
          const prev = candidateMap.get(hit.creatorId);
          if (!prev || (prev.matchedBy === 'alias' && hit.matchedBy === 'canonical_name')) {
            candidateMap.set(hit.creatorId, {
              creatorId: creator.id,
              canonicalName: creator.canonical_name,
              localWorkCount: Number(creator.localWorkCount ?? 0),
              matchedBy: hit.matchedBy
            });
          }
        }
      };

      collectMatches(post.parsedIdentity.primaryName);
      for (const alias of post.parsedIdentity.aliases) {
        collectMatches(alias);
      }

      const candidates = [...candidateMap.values()].sort((a, b) => a.creatorId - b.creatorId);
      let confidence: ColdStartBindingCandidate['confidence'];
      let defaultSelected = false;
      let recommendedCreatorId: number | null = null;
      let recommendedLocalWorkCount = 0;
      let isRosterOnly = false;

      if (candidates.length === 1) {
        confidence = 'exact_unique';
        recommendedCreatorId = candidates[0]!.creatorId;
        recommendedLocalWorkCount = candidates[0]!.localWorkCount;
        isRosterOnly = recommendedLocalWorkCount === 0;
        // Only auto-select locally owned creators (>0 works) so roster-only watchlist entries do not flood the radar.
        defaultSelected = recommendedLocalWorkCount > 0;
        exactUniqueCount += 1;
        if (recommendedLocalWorkCount > 0) {
          exactUniqueOwnedCount += 1;
        } else {
          exactUniqueRosterOnlyCount += 1;
        }
      } else if (candidates.length > 1) {
        confidence = 'ambiguous';
        ambiguousCount += 1;
      } else {
        confidence = 'unmatched';
        unmatchedCount += 1;
      }

      const row: ColdStartBindingCandidate = {
        wpPostId: post.wpPostId,
        sourceCollectionId: post.sourceCollectionId,
        title: post.title,
        modifiedGmt: post.modifiedGmt,
        categories: post.categories,
        primaryName: post.parsedIdentity.primaryName,
        aliases: post.parsedIdentity.aliases,
        declaredWorkCount: post.parsedIdentity.declaredWorkCount,
        collectionUrl,
        alreadyBound: false,
        boundCreatorId: null,
        boundCreatorName: null,
        confidence,
        defaultSelected,
        recommendedCreatorId,
        recommendedLocalWorkCount,
        isRosterOnly,
        otherBoundSources:
          recommendedCreatorId !== null
            ? [...(otherBoundSourcesByCreatorId.get(recommendedCreatorId) ?? [])]
            : [],
        candidates
      };
      if (confidence === 'exact_unique' && recommendedCreatorId !== null && !exactPostByCreatorId.has(recommendedCreatorId)) {
        exactPostByCreatorId.set(recommendedCreatorId, row);
      }
      return row;
    });

    // Sort: owned exact_unique first, then roster-only exact_unique, ambiguous, unmatched, already_bound
    const rank = (item: ColdStartBindingCandidate): number => {
      if (item.confidence === 'exact_unique') return item.isRosterOnly ? 1 : 0;
      if (item.confidence === 'ambiguous') return 2;
      if (item.confidence === 'unmatched') return 3;
      return 4;
    };
    items.sort((a, b) => rank(a) - rank(b) || b.recommendedLocalWorkCount - a.recommendedLocalWorkCount || b.wpPostId - a.wpPostId);

    // Reverse lookup for ALL locally owned creators (>0 local works) with fuzzy suggestions against unbound upstream posts
    const unboundPostsForFuzzy = items
      .filter((item) => !item.alreadyBound)
      .map((item) => {
        const rawTerms = [item.primaryName, ...item.aliases].filter(Boolean);
        const compactTerms = [...new Set(rawTerms.map((t) => compactIdentityKey(t)).filter((t) => t.length >= 2))];
        return { item, compactTerms };
      });

    const ownedCreators = creators.filter((c) => Number(c.localWorkCount ?? 0) > 0);
    const totalOwnedCreators = ownedCreators.length;
    let boundOwnedCreatorsCount = 0;
    const unboundOwnedCreators: UnboundOwnedCreatorItem[] = [];
    let unboundOwnedWithSuggestionsCount = 0;

    for (const creator of ownedCreators) {
      if (boundCreatorIds.has(creator.id)) {
        boundOwnedCreatorsCount += 1;
        continue;
      }
      const creatorAliases = aliasesByCreatorId.get(creator.id) ?? [];
      const creatorTerms = [...new Set([creator.canonical_name, ...creatorAliases].map((t) => compactIdentityKey(t)).filter((t) => t.length >= 2))];
      const exactHit = exactPostByCreatorId.get(creator.id) ?? null;

      const suggestions: UnboundOwnedCreatorSuggestion[] = [];
      for (const { item, compactTerms } of unboundPostsForFuzzy) {
        if (exactHit && item.wpPostId === exactHit.wpPostId) {
          suggestions.push({
            wpPostId: item.wpPostId,
            sourceCollectionId: item.sourceCollectionId,
            title: item.title,
            primaryName: item.primaryName,
            aliases: item.aliases,
            declaredWorkCount: item.declaredWorkCount,
            categories: item.categories,
            collectionUrl: item.collectionUrl,
            score: 1.0,
            matchKind: 'exact_unique',
            reason: '精确 1:1 命中规范名或别名'
          });
          continue;
        }

        let bestScore = 0;
        let bestKind: UnboundOwnedCreatorSuggestion['matchKind'] | null = null;
        let bestReason = '';

        for (const ct of creatorTerms) {
          for (const ut of compactTerms) {
            if (ct === ut) {
              if (0.95 > bestScore) {
                bestScore = 0.95;
                bestKind = 'compact_exact';
                bestReason = '去符号/大小写后名称一致';
              }
            } else if (ct.length >= 2 && ut.length >= 2 && (ct.includes(ut) || ut.includes(ct))) {
              const ratio = Math.min(ct.length, ut.length) / Math.max(ct.length, ut.length);
              const subScore = Number((0.78 + ratio * 0.14).toFixed(3));
              if (subScore > bestScore) {
                bestScore = subScore;
                bestKind = 'substring';
                bestReason = '名称/别名包含命中（待人工核对）';
              }
            } else {
              const sim = diceBigramSimilarity(ct, ut);
              if (sim >= 0.45 && sim > bestScore) {
                bestScore = Number(sim.toFixed(3));
                bestKind = 'bigram_similarity';
                bestReason = `名称相似度 ${Math.round(sim * 100)}%（待人工核对）`;
              }
            }
          }
        }

        if (bestKind !== null) {
          suggestions.push({
            wpPostId: item.wpPostId,
            sourceCollectionId: item.sourceCollectionId,
            title: item.title,
            primaryName: item.primaryName,
            aliases: item.aliases,
            declaredWorkCount: item.declaredWorkCount,
            categories: item.categories,
            collectionUrl: item.collectionUrl,
            score: bestScore,
            matchKind: bestKind,
            reason: bestReason
          });
        }
      }

      suggestions.sort((a, b) => b.score - a.score || b.wpPostId - a.wpPostId);
      const topSuggestions = suggestions.slice(0, 5);
      if (topSuggestions.length > 0) {
        unboundOwnedWithSuggestionsCount += 1;
      }

      unboundOwnedCreators.push({
        creatorId: creator.id,
        canonicalName: creator.canonical_name,
        aliases: creatorAliases,
        preference: creator.preference,
        localWorkCount: Number(creator.localWorkCount ?? 0),
        otherBoundSources: [...(otherBoundSourcesByCreatorId.get(creator.id) ?? [])],
        suggestions: topSuggestions
      });
    }

    // Sort unbound owned creators: those with highest fuzzy suggestion score first, then liked preference, then localWorkCount DESC
    unboundOwnedCreators.sort((a, b) => {
      const sa = a.suggestions[0]?.score ?? -1;
      const sb = b.suggestions[0]?.score ?? -1;
      if (sb !== sa) return sb - sa;
      const prefRank = (p: string | null) => (p === 'liked' ? 0 : p === 'kept' ? 1 : 2);
      if (prefRank(a.preference) !== prefRank(b.preference)) return prefRank(a.preference) - prefRank(b.preference);
      if (b.localWorkCount !== a.localWorkCount) return b.localWorkCount - a.localWorkCount;
      return a.canonicalName.localeCompare(b.canonicalName, 'zh-Hans-CN');
    });

    return {
      source: adapter.source,
      resolvedDomain: fetched.resolvedDomain,
      pagesFetched: fetched.pagesFetched,
      totalIndexPosts: items.length,
      exactUniqueCount,
      exactUniqueOwnedCount,
      exactUniqueRosterOnlyCount,
      ambiguousCount,
      unmatchedCount,
      alreadyBoundCount,
      totalOwnedCreators,
      boundOwnedCreatorsCount,
      unboundOwnedCreatorsCount: unboundOwnedCreators.length,
      unboundOwnedWithSuggestionsCount,
      indexTruncated: Boolean(fetched.indexTruncated),
      categoriesTruncated: Boolean(fetched.categoriesTruncated),
      unmatchedCategorySlugs: fetched.unmatchedCategorySlugs ?? [],
      reportedIndexTotalPages: fetched.reportedIndexTotalPages ?? null,
      reportedCategoryTotalPages: fetched.reportedCategoryTotalPages ?? null,
      items,
      unboundOwnedCreators
    };
  }

  /**
   * Atomically commits confirmed creator <-> upstream collection bindings.
   * Writes ONLY to upstream_subscriptions + de-domained collection/creator_source metadata.
   * Strictly writes ZERO rows to archive_catalog_works or archive_catalog_source_works!
   */
  commitBatchBindings(source: string, rawInput: unknown): { boundCount: number; subscriptionIds: number[] } {
    const adapter = this.requireAdapter(source);
    const { bindings } = commitBatchBindingsSchema.parse(rawInput);

    const seenPostIds = new Set<number>();
    for (const item of bindings) {
      if (seenPostIds.has(item.wpPostId)) {
        throw new UpstreamRadarError(`批量绑定中存在重复的上游文章编号 post:${item.wpPostId}。`, 'DUPLICATE_POST_BINDING', 400);
      }
      seenPostIds.add(item.wpPostId);
    }

    const subscriptionIds: number[] = [];
    const now = new Date().toISOString();

    runInWriteTransaction(this.db, 'upstream_commit_batch_bindings', () => {
      this.ensureSourceRowExistsInTx(adapter);

      for (const item of bindings) {
        const creator = this.db
          .prepare('SELECT id, canonical_name FROM archive_catalog_creators WHERE id=? AND is_active=1')
          .get(item.creatorId) as { id: number; canonical_name: string } | undefined;
        if (!creator) {
          throw new UpstreamRadarError(`规范博主 #${item.creatorId} 不存在或已停用。`, 'CREATOR_NOT_FOUND', 404);
        }

        const sourceCollectionId = formatCanonicalPostCollectionId(item.wpPostId);
        const sourceCreatorId = formatCanonicalPostCreatorSourceId(item.wpPostId);

        // Guard against stealing an existing binding owned by a different canonical creator
        const existingSub = this.db
          .prepare('SELECT id, creator_id FROM upstream_subscriptions WHERE source=? AND wp_post_id=?')
          .get(adapter.source, item.wpPostId) as { id: number; creator_id: number } | undefined;
        if (existingSub && existingSub.creator_id !== item.creatorId) {
          throw new UpstreamRadarError(
            `上游合集 ${sourceCollectionId} 已绑定到其他博主（#${existingSub.creator_id}），禁止改绑覆盖。`,
            'BINDING_OWNERSHIP_CONFLICT',
            409
          );
        }
        const existingCollection = this.db
          .prepare('SELECT creator_id FROM archive_catalog_collections WHERE source=? AND source_collection_id=?')
          .get(adapter.source, sourceCollectionId) as { creator_id: number } | undefined;
        if (existingCollection && existingCollection.creator_id !== item.creatorId) {
          throw new UpstreamRadarError(
            `合集 ${sourceCollectionId} 在来源目录中已归属其他博主（#${existingCollection.creator_id}）。`,
            'BINDING_OWNERSHIP_CONFLICT',
            409
          );
        }
        const existingCreatorSource = this.db
          .prepare('SELECT creator_id FROM archive_catalog_creator_sources WHERE source=? AND source_creator_id=?')
          .get(adapter.source, sourceCreatorId) as { creator_id: number } | undefined;
        if (existingCreatorSource && existingCreatorSource.creator_id !== item.creatorId) {
          throw new UpstreamRadarError(
            `来源身份 ${sourceCreatorId} 已归属其他博主（#${existingCreatorSource.creator_id}）。`,
            'BINDING_OWNERSHIP_CONFLICT',
            409
          );
        }

        const parsedTitle = adapter.parseIndexCreatorNames(item.collectionTitle);
        const declaredCount = item.declaredWorkCount ?? parsedTitle.declaredWorkCount;
        const categoriesJson = JSON.stringify(item.categories ?? []);

        if (existingSub) {
          this.db
            .prepare(
              `UPDATE upstream_subscriptions
               SET collection_title=?, declared_work_count=?, categories_json=?, is_active=1, updated_at=?
               WHERE id=?`
            )
            .run(item.collectionTitle, declaredCount, categoriesJson, now, existingSub.id);
          subscriptionIds.push(existingSub.id);
        } else {
          const inserted = this.db
            .prepare(
              `INSERT INTO upstream_subscriptions (
                 source, creator_id, source_collection_id, wp_post_id, collection_title,
                 declared_work_count, categories_json, is_active, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
            )
            .run(
              adapter.source,
              item.creatorId,
              sourceCollectionId,
              item.wpPostId,
              item.collectionTitle,
              declaredCount,
              categoriesJson,
              now,
              now
            );
          subscriptionIds.push(Number(inserted.lastInsertRowid));
        }

        // Persist de-domained creator_source & collection metadata (source_url = NULL)
        // so Companion, SourceEvidence, and ResourceCatalog recognize this binding immediately.
        this.db
          .prepare(
            `INSERT INTO archive_catalog_creator_sources (
               creator_id, source, source_creator_id, source_display_name, source_url, first_seen_at, last_seen_at
             ) VALUES (?, ?, ?, ?, NULL, ?, ?)
             ON CONFLICT(source, source_creator_id) DO UPDATE SET
               source_display_name = excluded.source_display_name,
               last_seen_at = excluded.last_seen_at`
          )
          .run(item.creatorId, adapter.source, sourceCreatorId, parsedTitle.primaryName || creator.canonical_name, now, now);

        this.db
          .prepare(
            `INSERT INTO archive_catalog_collections (
               creator_id, source, source_collection_id, title, source_url, declared_work_count, observed_at, is_active, created_at, updated_at
             ) VALUES (?, ?, ?, ?, NULL, ?, ?, 1, ?, ?)
             ON CONFLICT(source, source_collection_id) DO UPDATE SET
               title = excluded.title,
               declared_work_count = excluded.declared_work_count,
               observed_at = excluded.observed_at,
               is_active = 1,
               updated_at = excluded.updated_at`
          )
          .run(item.creatorId, adapter.source, sourceCollectionId, item.collectionTitle, declaredCount, now, now, now);
      }
    });

    invalidateGalleryStatisticsCache();
    invalidateUpstreamRadarCache();
    return { boundCount: subscriptionIds.length, subscriptionIds };
  }

  private deleteSubscriptionInTx(
    existing: {
      id: number;
      creator_id: number;
      source: string;
      source_collection_id: string;
      wp_post_id: number;
    },
    options: { deferBatchRefreshTo?: Set<string> } = {}
  ): boolean {
    const affectedBatchIds = new Set<string>();
    const now = new Date().toISOString();
    if (tableExists(this.db, 'upstream_staging_tasks')) {
      const hasEntriesTable = tableExists(this.db, 'upstream_catalog_entries');
      const taskRows = (
        hasEntriesTable
          ? this.db
              .prepare(
                `SELECT id, batch_id, status, intent_token, intent_at, staged_at
                 FROM upstream_staging_tasks
                 WHERE subscription_id = ?
                    OR entry_id IN (SELECT id FROM upstream_catalog_entries WHERE subscription_id = ?)`
              )
              .all(existing.id, existing.id)
          : this.db
              .prepare(
                `SELECT id, batch_id, status, intent_token, intent_at, staged_at
                 FROM upstream_staging_tasks
                 WHERE subscription_id = ?`
              )
              .all(existing.id)
      ) as Array<{
        id: number;
        batch_id: string;
        status: UpstreamStagingTaskStatus;
        intent_token: string | null;
        intent_at: string | null;
        staged_at: string | null;
      }>;

      for (const task of taskRows) {
        if (hasUnresolvedSaveIntent(task)) {
          throw new UpstreamRadarError(
            '该订阅存在尚未核实的云端转存意图记录，请先在「转存与解包」确认转存状态后再移除订阅。',
            'UNRESOLVED_SAVE_INTENT',
            409
          );
        }
      }
      for (const task of taskRows) {
        if (
          task.status === 'pending' ||
          task.status === 'claimed' ||
          task.status === 'staged' ||
          task.status === 'downloaded' ||
          task.status === 'unpacking' ||
          task.status === 'unpacked'
        ) {
          throw new UpstreamRadarError(
            '该订阅存在进行中的暂存任务，请先完成或取消相关批次后再移除订阅。',
            'ACTIVE_STAGING_TASK',
            409
          );
        }
        affectedBatchIds.add(task.batch_id);
      }
    }

    const blockingUnpack = findBlockingUnpackJobForSubscription(this.db, existing.id);
    if (blockingUnpack?.kind === 'publish_needs_review') {
      throw new UpstreamRadarError(
        '该订阅存在待人工复核的解包发布记录（UNPACK_PUBLISH_NEEDS_REVIEW），请先完成复核或清理后再移除订阅。',
        'UNPACK_PUBLISH_NEEDS_REVIEW',
        409
      );
    }
    if (blockingUnpack?.kind === 'active') {
      throw new UpstreamRadarError(
        '该订阅存在进行中或待入库的解包记录，请先处理后再移除订阅。',
        'ACTIVE_UNPACK_JOB',
        409
      );
    }

    let cleanedEmptyCollection = false;
    this.db.prepare('DELETE FROM upstream_subscriptions WHERE id=?').run(existing.id);

    if (options.deferBatchRefreshTo) {
      for (const batchId of affectedBatchIds) {
        options.deferBatchRefreshTo.add(batchId);
      }
    } else {
      for (const batchId of affectedBatchIds) {
        refreshUpstreamStagingBatchStatusInTx(this.db, batchId, now);
      }
    }

    // P1 Red-Team Fix: If this subscription had never materialized any authoritative
    // source_works, deliveries, bindings, or metadata tasks, clean up the empty collection
    // and creator_source metadata so a mistaken binding can be cleanly rebound to another creator.
    const col = this.db
      .prepare('SELECT id FROM archive_catalog_collections WHERE source=? AND source_collection_id=?')
      .get(existing.source, existing.source_collection_id) as { id: number } | undefined;
    if (col) {
      const refCount = Number(
        (
          this.db
            .prepare(
              `SELECT
                 (SELECT COUNT(*) FROM archive_catalog_source_works WHERE collection_id=?) +
                 (SELECT COUNT(*) FROM archive_catalog_deliveries WHERE collection_id=?) +
                 (SELECT COUNT(*) FROM archive_catalog_source_bindings WHERE collection_id=?) AS n`
            )
            .get(col.id, col.id, col.id) as { n: number }
        ).n
      );
      if (refCount === 0) {
        this.db.prepare('DELETE FROM archive_catalog_collections WHERE id=?').run(col.id);
        const sourceCreatorId = formatCanonicalPostCreatorSourceId(existing.wp_post_id);
        this.db
          .prepare('DELETE FROM archive_catalog_creator_sources WHERE source=? AND source_creator_id=?')
          .run(existing.source, sourceCreatorId);
        cleanedEmptyCollection = true;
      }
    }

    // P2-3: Mark resource_catalog_state dirty for this creator so cached outbound links refresh immediately.
    this.markResourceCatalogDirtyForCreator(existing.creator_id);
    return cleanedEmptyCollection;
  }

  deleteSubscription(subscriptionId: number): { deleted: boolean; cleanedEmptyCollection: boolean } {
    const existing = this.db
      .prepare('SELECT id, creator_id, source, source_collection_id, wp_post_id FROM upstream_subscriptions WHERE id=?')
      .get(subscriptionId) as
      | { id: number; creator_id: number; source: string; source_collection_id: string; wp_post_id: number }
      | undefined;
    if (!existing) {
      throw new UpstreamRadarError('上游订阅记录不存在。', 'SUBSCRIPTION_NOT_FOUND', 404);
    }
    let cleanedEmptyCollection = false;
    runInWriteTransaction(this.db, 'upstream_delete_subscription', () => {
      cleanedEmptyCollection = this.deleteSubscriptionInTx(existing);
    });
    invalidateGalleryStatisticsCache();
    invalidateUpstreamRadarCache();
    return { deleted: true, cleanedEmptyCollection };
  }

  batchDeleteSubscriptions(rawInput: unknown): { deletedCount: number; cleanedEmptyCollectionCount: number } {
    const { subscriptionIds, source } = batchDeleteSubscriptionsSchema.parse(rawInput);
    const expectedSource = source !== undefined ? this.requireAdapter(source).source : null;
    const uniqueIds = [...new Set(subscriptionIds)];
    let deletedCount = 0;
    let cleanedEmptyCollectionCount = 0;

    runInWriteTransaction(this.db, 'upstream_batch_delete_subscriptions', () => {
      const matchedRows: Array<{
        id: number;
        creator_id: number;
        source: string;
        source_collection_id: string;
        wp_post_id: number;
      }> = [];
      for (const chunk of chunkArray(uniqueIds, SQLITE_IN_CHUNK_SIZE)) {
        const ph = chunk.map(() => '?').join(',');
        const rows = this.db
          .prepare(
            `SELECT id, creator_id, source, source_collection_id, wp_post_id
             FROM upstream_subscriptions
             WHERE id IN (${ph})`
          )
          .all(...chunk) as Array<{
          id: number;
          creator_id: number;
          source: string;
          source_collection_id: string;
          wp_post_id: number;
        }>;
        matchedRows.push(...rows);
      }

      if (expectedSource !== null) {
        const mismatched = matchedRows.find((row) => row.source !== expectedSource);
        if (mismatched) {
          throw new UpstreamRadarError(
            `订阅 #${mismatched.id} 属于「${mismatched.source}」，与目标站点「${expectedSource}」不一致，已中止批量移出。`,
            'SOURCE_MISMATCH',
            400
          );
        }
      }

      const deferredBatchIds = new Set<string>();
      for (const row of matchedRows) {
        const cleaned = this.deleteSubscriptionInTx(row, { deferBatchRefreshTo: deferredBatchIds });
        deletedCount += 1;
        if (cleaned) cleanedEmptyCollectionCount += 1;
      }
      if (deferredBatchIds.size > 0) {
        const batchRefreshNow = new Date().toISOString();
        for (const batchId of deferredBatchIds) {
          refreshUpstreamStagingBatchStatusInTx(this.db, batchId, batchRefreshNow);
        }
      }
    });

    if (deletedCount > 0) {
      invalidateGalleryStatisticsCache();
      invalidateUpstreamRadarCache();
    }
    return { deletedCount, cleanedEmptyCollectionCount };
  }

  private resolveCreatorTargetSubscriptions(
    creatorId: number,
    options: { source?: string; subscriptionId?: number }
  ): { adapter: UpstreamSourceAdapter; subscriptions: SubscriptionRow[] } {
    if (options.subscriptionId !== undefined) {
      const sub = this.db
        .prepare(
          `SELECT s.*, c.canonical_name AS creator_name, c.preference
           FROM upstream_subscriptions s
           JOIN archive_catalog_creators c ON c.id = s.creator_id
           WHERE s.id=? AND s.creator_id=? AND s.is_active=1 AND c.is_active=1`
        )
        .get(options.subscriptionId, creatorId) as SubscriptionRow | undefined;
      if (!sub) {
        throw new UpstreamRadarError(`博主 #${creatorId} 不存在活跃订阅 #${options.subscriptionId}。`, 'SUBSCRIPTION_NOT_FOUND', 404);
      }
      if (options.source) {
        const expected = this.requireAdapter(options.source);
        if (sub.source !== expected.source) {
          throw new UpstreamRadarError(
            `订阅 #${options.subscriptionId} 属于上游源 ${sub.source}，与指定的 ${expected.source} 不一致。`,
            'SOURCE_MISMATCH',
            400
          );
        }
      }
      const adapter = this.requireAdapter(sub.source);
      return { adapter, subscriptions: [sub] };
    }

    if (options.source) {
      const adapter = this.requireAdapter(options.source);
      const subs = this.db
        .prepare(
          `SELECT s.*, c.canonical_name AS creator_name, c.preference
           FROM upstream_subscriptions s
           JOIN archive_catalog_creators c ON c.id = s.creator_id
           WHERE s.source=? AND s.creator_id=? AND s.is_active=1 AND c.is_active=1
           ORDER BY s.id`
        )
        .all(adapter.source, creatorId) as unknown as SubscriptionRow[];
      if (subs.length === 0) {
        throw new UpstreamRadarError(`博主 #${creatorId} 尚未订阅上游源 ${adapter.source}。`, 'SUBSCRIPTION_NOT_FOUND', 404);
      }
      return { adapter, subscriptions: subs };
    }

    const allSubs = this.db
      .prepare(
        `SELECT s.*, c.canonical_name AS creator_name, c.preference
         FROM upstream_subscriptions s
         JOIN archive_catalog_creators c ON c.id = s.creator_id
         WHERE s.creator_id=? AND s.is_active=1 AND c.is_active=1
         ORDER BY CASE WHEN s.source='ecytt' THEN 0 ELSE 1 END, s.id`
      )
      .all(creatorId) as unknown as SubscriptionRow[];
    const first = allSubs.find((s) => Boolean(getUpstreamAdapter(s.source)));
    if (!first) {
      throw new UpstreamRadarError(`博主 #${creatorId} 尚未订阅任意上游源。`, 'SUBSCRIPTION_NOT_FOUND', 404);
    }
    const adapter = this.requireAdapter(first.source);
    return { adapter, subscriptions: allSubs.filter((s) => s.source === adapter.source) };
  }

  ignoreEntries(creatorId: number, rawInput: unknown): { ignoredCount: number } {
    const parsed = ignoreUpstreamEntriesSchema.parse(rawInput);
    const now = new Date().toISOString();
    const isOrderCutoff = parsed.ignoreBeforeOrder !== undefined;
    const isExplicitEntryIdsOnly = !isOrderCutoff && !parsed.ignoreAllCurrentNetMissing;
    const reason = isOrderCutoff
      ? parsed.reason
        ? parsed.reason.startsWith(HWM_BACKLOG_REASON_PREFIX)
          ? parsed.reason
          : `${HWM_BACKLOG_REASON_PREFIX}${parsed.reason}`
        : `${HWM_BACKLOG_REASON_PREFIX}按编号截止忽略历史旧缺口 (<= NO.${parsed.ignoreBeforeOrder})`
      : (parsed.reason ??
        (parsed.ignoreAllCurrentNetMissing ? '设为追更基线（忽略当前历史存量缺口）' : '用户手动跳过'));

    // When explicit entryIds are passed with BOTH source and subscriptionId omitted, resolve across
    // all active registered subscriptions owned by this creator so dual-source entries are never silently skipped.
    let explicitScopeSubIds: number[] | null = null;
    let resolvedAdapterSource: string | null = null;
    let resolvedTargetSubId: number | undefined = parsed.subscriptionId;

    if (isExplicitEntryIdsOnly && !parsed.source && parsed.subscriptionId === undefined) {
      const allCreatorSubs = this.db
        .prepare(
          `SELECT s.id, s.source
           FROM upstream_subscriptions s
           JOIN archive_catalog_creators c ON c.id = s.creator_id
           WHERE s.creator_id=? AND s.is_active=1 AND c.is_active=1
           ORDER BY s.id`
        )
        .all(creatorId) as Array<{ id: number; source: string }>;
      const registeredSubIds = allCreatorSubs.filter((s) => Boolean(getUpstreamAdapter(s.source))).map((s) => s.id);
      if (registeredSubIds.length === 0) {
        throw new UpstreamRadarError(`博主 #${creatorId} 尚未订阅任意上游源。`, 'SUBSCRIPTION_NOT_FOUND', 404);
      }
      explicitScopeSubIds = registeredSubIds;
    } else {
      const resolvedTarget = this.resolveCreatorTargetSubscriptions(creatorId, {
        source: parsed.source,
        subscriptionId: parsed.subscriptionId
      });
      resolvedAdapterSource = resolvedTarget.adapter.source;
      resolvedTargetSubId = parsed.subscriptionId ?? resolvedTarget.subscriptions[0]?.id;
    }

    let targetEntryIds: number[] = [];
    if (isOrderCutoff) {
      const rec = this.getCreatorReconciliation(creatorId, resolvedAdapterSource!, { subscriptionId: resolvedTargetSubId });
      const cutoff = parsed.ignoreBeforeOrder!;
      targetEntryIds = rec.buckets.netMissing
        .filter((e) => e.sourceOrder !== null && e.sourceOrder <= cutoff)
        .map((e) => e.entryId);
    } else if (parsed.ignoreAllCurrentNetMissing) {
      const rec = this.getCreatorReconciliation(creatorId, resolvedAdapterSource!, { subscriptionId: resolvedTargetSubId });
      targetEntryIds = rec.buckets.netMissing.map((e) => e.entryId);
    } else {
      targetEntryIds = [...new Set(parsed.entryIds ?? [])];
    }

    if (targetEntryIds.length === 0) {
      return { ignoredCount: 0 };
    }

    let ignoredCount = 0;
    runInWriteTransaction(this.db, 'upstream_ignore_entries', () => {
      let subIds: number[];
      if (explicitScopeSubIds !== null) {
        const currentSubs = this.db
          .prepare('SELECT id, source FROM upstream_subscriptions WHERE creator_id=? AND is_active=1 ORDER BY id')
          .all(creatorId) as Array<{ id: number; source: string }>;
        subIds = currentSubs.filter((s) => Boolean(getUpstreamAdapter(s.source))).map((s) => s.id);
        if (subIds.length === 0) {
          throw new UpstreamRadarError(`博主 #${creatorId} 尚未订阅任意上游源。`, 'SUBSCRIPTION_NOT_FOUND', 404);
        }
      } else {
        const subs =
          parsed.subscriptionId !== undefined
            ? (this.db
                .prepare('SELECT id FROM upstream_subscriptions WHERE id=? AND source=? AND creator_id=? AND is_active=1')
                .all(parsed.subscriptionId, resolvedAdapterSource!, creatorId) as Array<{ id: number }>)
            : (this.db
                .prepare('SELECT id FROM upstream_subscriptions WHERE source=? AND creator_id=? AND is_active=1 ORDER BY id')
                .all(resolvedAdapterSource!, creatorId) as Array<{ id: number }>);
        if (subs.length === 0) {
          throw new UpstreamRadarError(
            `博主 #${creatorId} 尚未订阅上游源 ${resolvedAdapterSource!}。`,
            'SUBSCRIPTION_NOT_FOUND',
            404
          );
        }
        subIds = subs.map((s) => s.id);
      }
      const subPh = subIds.map(() => '?').join(',');
      const patchJson = JSON.stringify({ ignoredAt: now, ignoredReason: reason });
      const stmt =
        isOrderCutoff || parsed.ignoreAllCurrentNetMissing
          ? this.db.prepare(
              `UPDATE upstream_catalog_entries
               SET metadata_json = json_patch(
                 CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,
                 ?
               )
               WHERE id=? AND subscription_id IN (${subPh}) AND is_active=1
                 AND (metadata_json IS NULL OR NOT json_valid(metadata_json) OR json_extract(metadata_json, '$.ignoredAt') IS NULL)`
            )
          : this.db.prepare(
              `UPDATE upstream_catalog_entries
               SET metadata_json = json_patch(
                 CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,
                 ?
               )
               WHERE id=? AND subscription_id IN (${subPh}) AND is_active=1`
            );
      const actuallyIgnoredEntryIds: number[] = [];
      for (const entryId of targetEntryIds) {
        const res = stmt.run(patchJson, entryId, ...subIds);
        const changes = Number(res.changes ?? 0);
        ignoredCount += changes;
        if (changes > 0) {
          actuallyIgnoredEntryIds.push(entryId);
        }
      }
      if (actuallyIgnoredEntryIds.length > 0) {
        cancelObsoletePreStagingTasksForEntriesInTx(
          this.db,
          actuallyIgnoredEntryIds,
          'STALE_ENTRY_IGNORED: 条目已被忽略，自动取消待转存任务',
          now
        );
      }
    });

    if (ignoredCount > 0) {
      invalidateUpstreamRadarCache();
    }
    return { ignoredCount };
  }

  unignoreEntries(creatorId: number, rawInput: unknown): { restoredCount: number } {
    const parsed = unignoreUpstreamEntriesSchema.parse(rawInput);
    const uniqueIds = [...new Set(parsed.entryIds ?? [])];
    const isCrossSourceExplicitIds = !parsed.unignoreAll && !parsed.source && parsed.subscriptionId === undefined;

    let resolvedAdapterSource: string | null = null;
    if (isCrossSourceExplicitIds) {
      const allCreatorSubs = this.db
        .prepare(
          `SELECT s.id, s.source
           FROM upstream_subscriptions s
           JOIN archive_catalog_creators c ON c.id = s.creator_id
           WHERE s.creator_id=? AND s.is_active=1 AND c.is_active=1
           ORDER BY s.id`
        )
        .all(creatorId) as Array<{ id: number; source: string }>;
      if (!allCreatorSubs.some((s) => Boolean(getUpstreamAdapter(s.source)))) {
        throw new UpstreamRadarError(`博主 #${creatorId} 尚未订阅任意上游源。`, 'SUBSCRIPTION_NOT_FOUND', 404);
      }
    } else {
      const resolvedTarget = this.resolveCreatorTargetSubscriptions(creatorId, {
        source: parsed.source,
        subscriptionId: parsed.subscriptionId
      });
      resolvedAdapterSource = resolvedTarget.adapter.source;
    }

    let restoredCount = 0;
    runInWriteTransaction(this.db, 'upstream_unignore_entries', () => {
      let subIds: number[];
      if (isCrossSourceExplicitIds) {
        const currentSubs = this.db
          .prepare('SELECT id, source FROM upstream_subscriptions WHERE creator_id=? AND is_active=1 ORDER BY id')
          .all(creatorId) as Array<{ id: number; source: string }>;
        subIds = currentSubs.filter((s) => Boolean(getUpstreamAdapter(s.source))).map((s) => s.id);
        if (subIds.length === 0) {
          throw new UpstreamRadarError(`博主 #${creatorId} 尚未订阅任意上游源。`, 'SUBSCRIPTION_NOT_FOUND', 404);
        }
      } else {
        const subs =
          parsed.subscriptionId !== undefined
            ? (this.db
                .prepare('SELECT id FROM upstream_subscriptions WHERE id=? AND source=? AND creator_id=? AND is_active=1')
                .all(parsed.subscriptionId, resolvedAdapterSource!, creatorId) as Array<{ id: number }>)
            : (this.db
                .prepare('SELECT id FROM upstream_subscriptions WHERE source=? AND creator_id=? AND is_active=1 ORDER BY id')
                .all(resolvedAdapterSource!, creatorId) as Array<{ id: number }>);
        if (subs.length === 0) {
          throw new UpstreamRadarError(
            `博主 #${creatorId} 尚未订阅上游源 ${resolvedAdapterSource!}。`,
            'SUBSCRIPTION_NOT_FOUND',
            404
          );
        }
        subIds = subs.map((s) => s.id);
      }
      const subPh = subIds.map(() => '?').join(',');
      if (parsed.unignoreAll) {
        const res = this.db
          .prepare(
            `UPDATE upstream_catalog_entries
             SET metadata_json = json_remove(
               CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,
               '$.ignoredAt',
               '$.ignoredReason'
             )
             WHERE subscription_id IN (${subPh}) AND is_active=1 AND metadata_json LIKE '%ignoredAt%'`
          )
          .run(...subIds);
        restoredCount = Number(res.changes ?? 0);
      } else {
        const stmt = this.db.prepare(
          `UPDATE upstream_catalog_entries
           SET metadata_json = json_remove(
             CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,
             '$.ignoredAt',
             '$.ignoredReason'
           )
           WHERE id=? AND subscription_id IN (${subPh}) AND is_active=1 AND metadata_json LIKE '%ignoredAt%'`
        );
        for (const entryId of uniqueIds) {
          const res = stmt.run(entryId, ...subIds);
          restoredCount += Number(res.changes ?? 0);
        }
      }
    });

    if (restoredCount > 0) {
      invalidateUpstreamRadarCache();
    }
    return { restoredCount };
  }

  /**
   * Incremental / targeted upstream sync writing ONLY to the independent snapshot table
   * `upstream_catalog_entries` (never creating premature Works or updating archive_catalog_source_works.last_seen_at).
   */
  async syncSource(
    source: string,
    options: { creatorId?: number; subscriptionId?: number; force?: boolean; signal?: AbortSignal } = {}
  ): Promise<UpstreamSyncResult> {
    const adapter = this.requireAdapter(source);
    const scopeKey =
      options.creatorId !== undefined && options.subscriptionId !== undefined
        ? `creator:${options.creatorId}:sub:${options.subscriptionId}`
        : options.subscriptionId !== undefined
          ? `sub:${options.subscriptionId}`
          : options.creatorId !== undefined
            ? `creator:${options.creatorId}`
            : 'all';
    const lockKey = `${adapter.source}|${scopeKey}|force:${options.force ? '1' : '0'}`;
    const dbActiveSyncs = this.getDbActiveSyncMap();
    const existing = dbActiveSyncs.get(lockKey);
    if (existing) {
      return existing;
    }

    let trackedPromise: Promise<UpstreamSyncResult>;
    trackedPromise = this.runSyncSource(adapter, options).finally(() => {
      if (dbActiveSyncs.get(lockKey) === trackedPromise) {
        dbActiveSyncs.delete(lockKey);
      }
      UpstreamRadarService.activeSyncPromises.delete(trackedPromise);
    });
    dbActiveSyncs.set(lockKey, trackedPromise);
    UpstreamRadarService.activeSyncPromises.add(trackedPromise);
    return trackedPromise;
  }

  private async runSyncSource(
    adapter: UpstreamSourceAdapter,
    options: { creatorId?: number; subscriptionId?: number; force?: boolean; signal?: AbortSignal }
  ): Promise<UpstreamSyncResult> {
    const config = this.getSourceConfig(adapter.source);
    if (!config.mirrorDomains.length) {
      throw new UpstreamRadarError('请先配置至少一个可用的上游 HTTPS 镜像域名。', 'MISSING_MIRROR_DOMAINS', 400);
    }

    const whereClauses = ['s.source = ?', 's.is_active = 1', 'c.is_active = 1'];
    const params: Array<string | number> = [adapter.source];
    if (options.creatorId !== undefined) {
      whereClauses.push('s.creator_id = ?');
      params.push(options.creatorId);
    }
    if (options.subscriptionId !== undefined) {
      whereClauses.push('s.id = ?');
      params.push(options.subscriptionId);
    }

    const subscriptions = this.db
      .prepare(
        `SELECT s.*, c.canonical_name AS creator_name, c.preference
         FROM upstream_subscriptions s
         JOIN archive_catalog_creators c ON c.id = s.creator_id
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY s.id`
      )
      .all(...params) as unknown as SubscriptionRow[];

    const isTargeted = options.creatorId !== undefined || options.subscriptionId !== undefined;

    if (!subscriptions.length) {
      return {
        source: adapter.source,
        resolvedDomain: config.activeDomain,
        pagesFetched: 0,
        subscriptionsChecked: 0,
        updatedCount: 0,
        unchangedCount: 0,
        circuitOpenCount: 0,
        errorCount: 0,
        cursorModifiedGmt: config.cursorModifiedGmt,
        isTargeted,
        incrementalTruncated: false,
        isComplete: true,
        cursorAdvanced: false,
        missingPostIds: [],
        stalePostIds: [],
        outcomes: []
      };
    }

    const useCursor = !isTargeted && !options.force ? config.cursorModifiedGmt : null;
    // Full-site bootstrap (!isTargeted && !useCursor) MUST include every active subscription so
    // subscriptions previously touched by a targeted refresh are never skipped before the first cursor.
    const includePostIds = subscriptions
      .filter(
        (sub) => isTargeted || options.force || !useCursor || !sub.last_modified_gmt || sub.circuit_breaker_tripped === 1
      )
      .map((sub) => sub.wp_post_id);

    const subscribedPostModifiedMap = new Map<number, string | null>(
      subscriptions.map((sub) => [
        sub.wp_post_id,
        options.force || sub.circuit_breaker_tripped === 1 ? null : sub.last_modified_gmt
      ])
    );

    const seqState = this.getFullSyncSeqState(adapter.source);
    const fullSyncSeq = isTargeted ? null : ++seqState.nextSeq;
    const subSeqState = this.getSubSyncSeqState();
    const subSyncSeq = ++subSeqState.nextSeq;
    const syncStartedAt = new Date().toISOString();
    const syncStartedMs = parseGmtTimestampMs(syncStartedAt);
    const isStaleSubSync = (subId: number, liveLastSyncedAt: string | null | undefined): boolean => {
      const lastCommitted = subSeqState.lastCommittedBySubId.get(subId) ?? 0;
      if (subSyncSeq < lastCommitted) return true;
      const liveSyncedMs = parseGmtTimestampMs(liveLastSyncedAt);
      if (liveSyncedMs !== null && syncStartedMs !== null && liveSyncedMs > syncStartedMs) {
        return true;
      }
      return false;
    };
    const markSubCommitted = (subId: number): void => {
      const prev = subSeqState.lastCommittedBySubId.get(subId) ?? 0;
      if (subSyncSeq > prev) {
        subSeqState.lastCommittedBySubId.set(subId, subSyncSeq);
      }
    };

    let fetched;
    try {
      fetched = await adapter.fetchModifiedPosts(this.buildAdapterContext(config, options.signal), {
        cursorModifiedGmt: useCursor,
        includePostIds,
        subscribedPostModifiedMap,
        captureSiteWatermark: !isTargeted && !useCursor
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const errNow = new Date().toISOString();
      runInWriteTransaction(this.db, 'upstream_sync_error_record', () => {
        if (isTargeted) {
          // Targeted sync failure MUST NEVER overwrite site-level upstream_sources status/error/cursor.
          const readLiveSyncedStmt = this.db.prepare('SELECT last_synced_at FROM upstream_subscriptions WHERE id=?');
          const updateTargetedErr = this.db.prepare(
            `UPDATE upstream_subscriptions
             SET last_synced_at=?, last_sync_status='error', last_sync_error=?, updated_at=?
             WHERE id=?`
          );
          for (const sub of subscriptions) {
            const liveRow = readLiveSyncedStmt.get(sub.id) as { last_synced_at: string | null } | undefined;
            if (!liveRow || isStaleSubSync(sub.id, liveRow.last_synced_at)) continue;
            updateTargetedErr.run(errNow, msg.slice(0, 500), errNow, sub.id);
            markSubCommitted(sub.id);
          }
        } else if (fullSyncSeq !== null && fullSyncSeq >= seqState.lastCommittedSeq) {
          seqState.lastCommittedSeq = fullSyncSeq;
          this.ensureSourceRowExistsInTx(adapter);
          this.db
            .prepare('UPDATE upstream_sources SET last_synced_at=?, last_sync_status=?, last_sync_error=?, updated_at=? WHERE source=?')
            .run(errNow, 'error', msg.slice(0, 500), errNow, adapter.source);
        }
      });
      invalidateUpstreamRadarCache();
      throw error;
    }

    const postById = new Map(fetched.posts.map((p) => [p.wpPostId, p]));
    const expectedFullFetchIds = new Set<number>([
      ...includePostIds,
      ...(fetched.discoveredPostIds ?? []),
      ...(fetched.missingFullPostIds ?? [])
    ]);
    const rawStalePostIdSet = new Set<number>(fetched.staleFullPostIds ?? []);
    const stageAObservedMap = fetched.stageAObservedModifiedGmtByPostId ?? {};
    const now = new Date().toISOString();
    const outcomes: UpstreamSyncSubscriptionOutcome[] = [];
    let updatedCount = 0;
    let unchangedCount = 0;
    let circuitOpenCount = 0;
    let errorCount = 0;
    const missingPostIdSet = new Set<number>(fetched.missingFullPostIds ?? []);
    const unresolvedStalePostIdSet = new Set<number>();
    const visitedPostIdSet = new Set<number>();
    let cursorAdvanced = false;

    // Preload creator aliases for accurate leading-creator-prefix stripping
    const creatorNamesCache = new Map<number, string[]>();
    const getCreatorNames = (creatorId: number, canonicalName: string): string[] => {
      const cached = creatorNamesCache.get(creatorId);
      if (cached) return cached;
      const aliasRows = this.db
        .prepare('SELECT alias FROM archive_catalog_creator_aliases WHERE creator_id=?')
        .all(creatorId) as Array<{ alias: string }>;
      const names = [canonicalName, ...aliasRows.map((a) => a.alias)];
      creatorNamesCache.set(creatorId, names);
      return names;
    };

    runInWriteTransaction(this.db, 'upstream_apply_sync_snapshots', () => {
      this.ensureSourceRowExistsInTx(adapter);

      for (const sub of subscriptions) {
        visitedPostIdSet.add(sub.wp_post_id);
        const liveSub = this.db
          .prepare(
            `SELECT id, is_active, last_modified_gmt, last_synced_at, last_sync_status,
                    last_parsed_entry_count, last_unparsed_line_count, circuit_breaker_tripped,
                    collection_title, declared_work_count, last_update_note
             FROM upstream_subscriptions WHERE id = ?`
          )
          .get(sub.id) as
          | {
              id: number;
              is_active: number;
              last_modified_gmt: string | null;
              last_synced_at: string | null;
              last_sync_status: string | null;
              last_parsed_entry_count: number;
              last_unparsed_line_count: number;
              circuit_breaker_tripped: number;
              collection_title: string;
              declared_work_count: number | null;
              last_update_note: string | null;
            }
          | undefined;
        if (!liveSub || liveSub.is_active !== 1) {
          continue;
        }

        const post = postById.get(sub.wp_post_id);
        if (!post) {
          if (expectedFullFetchIds.has(sub.wp_post_id)) {
            errorCount += 1;
            missingPostIdSet.add(sub.wp_post_id);
            if (!isStaleSubSync(sub.id, liveSub.last_synced_at)) {
              this.db
                .prepare(
                  `UPDATE upstream_subscriptions
                   SET last_synced_at=?, last_sync_status='error', last_sync_error=?, updated_at=?
                   WHERE id=?`
                )
                .run(now, `上游未返回文章 post:${sub.wp_post_id}（可能已删除或暂不可访问）。`, now, sub.id);
              markSubCommitted(sub.id);
            }
            outcomes.push({
              subscriptionId: sub.id,
              creatorId: sub.creator_id,
              sourceCollectionId: sub.source_collection_id,
              status: 'missing_from_upstream',
              parsedEntries: liveSub.last_parsed_entry_count,
              unparsedLines: liveSub.last_unparsed_line_count,
              circuitBreakerReason: null,
              error: `上游未返回文章 post:${sub.wp_post_id}`
            });
          } else {
            unchangedCount += 1;
            outcomes.push({
              subscriptionId: sub.id,
              creatorId: sub.creator_id,
              sourceCollectionId: sub.source_collection_id,
              status: 'unchanged',
              parsedEntries: liveSub.last_parsed_entry_count,
              unparsedLines: liveSub.last_unparsed_line_count,
              circuitBreakerReason: null,
              error: null
            });
          }
          continue;
        }

        const postMs = parseGmtTimestampMs(post.modifiedGmt);
        const liveMs = parseGmtTimestampMs(liveSub.last_modified_gmt);

        // R78-04: If Stage B returned a valid detail timestamp strictly older than the valid Stage A
        // list timestamp and local DB has NOT yet reached Stage A's timestamp, keep existing snapshot
        // untouched and mark this run incomplete so the site cursor does NOT advance past the update.
        const stageAIso = stageAObservedMap[sub.wp_post_id];
        const stageAMs = parseGmtTimestampMs(stageAIso);
        const detailLagsStageA =
          (rawStalePostIdSet.has(sub.wp_post_id) && (stageAMs === null || liveMs === null || liveMs < stageAMs)) ||
          (stageAMs !== null && postMs !== null && postMs < stageAMs && (liveMs === null || liveMs < stageAMs));
        if (detailLagsStageA) {
          unresolvedStalePostIdSet.add(sub.wp_post_id);
          unchangedCount += 1;
          outcomes.push({
            subscriptionId: sub.id,
            creatorId: sub.creator_id,
            sourceCollectionId: sub.source_collection_id,
            status: 'unchanged',
            parsedEntries: liveSub.last_parsed_entry_count,
            unparsedLines: liveSub.last_unparsed_line_count,
            circuitBreakerReason: null,
            error: null
          });
          continue;
        }

        const versionCmp = postMs !== null && liveMs !== null ? postMs - liveMs : null;

        // R78-03: Unconditional strict version monotonicity guard.
        // Decoupled from `last_sync_status` and `circuit_breaker_tripped`: because `last_modified_gmt`
        // only updates on valid snapshot commits, a strictly older upstream body MUST NEVER regress
        // a committed snapshot or clear `error`/`circuit_open`, even on a single stale-mirror hit or force sync.
        if (versionCmp !== null && versionCmp < 0) {
          unchangedCount += 1;
          outcomes.push({
            subscriptionId: sub.id,
            creatorId: sub.creator_id,
            sourceCollectionId: sub.source_collection_id,
            status: 'unchanged',
            parsedEntries: liveSub.last_parsed_entry_count,
            unparsedLines: liveSub.last_unparsed_line_count,
            circuitBreakerReason: null,
            error: null
          });
          continue;
        }

        const staleComparedToLatestSync = isStaleSubSync(sub.id, liveSub.last_synced_at);

        // R78-03 + M-03: Same-timestamp or uncomparable timestamp (`liveMs === null` or `postMs === null`)
        // from an earlier-started in-flight sync MUST NOT overwrite snapshot, wash out a newer
        // `error`/`circuit_open` (including missing_from_upstream when `last_modified_gmt` is NULL),
        // or advance `last_synced_at`.
        if ((versionCmp === null || versionCmp === 0) && staleComparedToLatestSync) {
          unchangedCount += 1;
          outcomes.push({
            subscriptionId: sub.id,
            creatorId: sub.creator_id,
            sourceCollectionId: sub.source_collection_id,
            status: 'unchanged',
            parsedEntries: liveSub.last_parsed_entry_count,
            unparsedLines: liveSub.last_unparsed_line_count,
            circuitBreakerReason: null,
            error: null
          });
          continue;
        }

        // Non-stale idempotent skip when valid modified_gmt is equal and previous parse succeeded
        if (
          !options.force &&
          versionCmp === 0 &&
          liveSub.last_sync_status === 'ok' &&
          liveSub.circuit_breaker_tripped === 0
        ) {
          unchangedCount += 1;
          this.db
            .prepare('UPDATE upstream_subscriptions SET last_synced_at=?, updated_at=? WHERE id=?')
            .run(now, now, sub.id);
          markSubCommitted(sub.id);
          outcomes.push({
            subscriptionId: sub.id,
            creatorId: sub.creator_id,
            sourceCollectionId: sub.source_collection_id,
            status: 'unchanged',
            parsedEntries: liveSub.last_parsed_entry_count,
            unparsedLines: liveSub.last_unparsed_line_count,
            circuitBreakerReason: null,
            error: null
          });
          continue;
        }

        const creatorNames = getCreatorNames(sub.creator_id, sub.creator_name);
        const parsed = adapter.parseCollectionContent(post, creatorNames);
        const circuit = evaluateParseCircuitBreaker(parsed, liveSub.last_parsed_entry_count);

        if (circuit.tripped) {
          if (!staleComparedToLatestSync) {
            circuitOpenCount += 1;
            this.db
              .prepare(
                `UPDATE upstream_subscriptions
                 SET last_synced_at=?, last_sync_status='circuit_open', last_sync_error=NULL,
                     circuit_breaker_tripped=1, circuit_breaker_reason=?, last_unparsed_line_count=?, updated_at=?
                 WHERE id=?`
              )
              .run(now, circuit.reason, parsed.unparsedLines.length, now, sub.id);
            markSubCommitted(sub.id);
          } else {
            unchangedCount += 1;
          }
          outcomes.push({
            subscriptionId: sub.id,
            creatorId: sub.creator_id,
            sourceCollectionId: sub.source_collection_id,
            status: staleComparedToLatestSync ? 'unchanged' : 'circuit_open',
            parsedEntries: parsed.entries.length,
            unparsedLines: parsed.unparsedLines.length,
            circuitBreakerReason: staleComparedToLatestSync ? null : circuit.reason,
            error: null
          });
          continue;
        }

        // Upsert independent snapshot rows ONLY (never touches archive_catalog_works or archive_catalog_source_works)
        const activeKeys = new Set<string>();
        const upsertEntry = this.db.prepare(
          `INSERT INTO upstream_catalog_entries (
             subscription_id, source, entry_key, source_order, source_order_label,
             raw_title, clean_title, media_summary, declared_images, declared_videos, declared_bytes,
             order_collision, is_active, first_seen_at, last_seen_at, last_seen_revision, content_hash, metadata_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
           ON CONFLICT(subscription_id, entry_key) DO UPDATE SET
             source_order = excluded.source_order,
             source_order_label = excluded.source_order_label,
             raw_title = excluded.raw_title,
             clean_title = excluded.clean_title,
             media_summary = excluded.media_summary,
             declared_images = excluded.declared_images,
             declared_videos = excluded.declared_videos,
             declared_bytes = excluded.declared_bytes,
             order_collision = excluded.order_collision,
             is_active = 1,
             last_seen_at = excluded.last_seen_at,
             last_seen_revision = excluded.last_seen_revision,
             content_hash = excluded.content_hash,
             metadata_json = json_patch(
               CASE WHEN json_valid(upstream_catalog_entries.metadata_json) THEN upstream_catalog_entries.metadata_json ELSE '{}' END,
               excluded.metadata_json
             )`
        );

        for (const entry of parsed.entries) {
          activeKeys.add(entry.entryKey);
          upsertEntry.run(
            sub.id,
            adapter.source,
            entry.entryKey,
            entry.sourceOrder,
            entry.sourceOrderLabel,
            entry.rawTitle,
            entry.cleanTitle,
            entry.mediaSummary,
            entry.declaredImages,
            entry.declaredVideos,
            entry.declaredBytes,
            entry.orderCollision ? 1 : 0,
            now,
            now,
            postMs !== null ? post.modifiedGmt : null,
            entry.contentHash,
            JSON.stringify({
              prefixKind: entry.prefixKind,
              embeddedVol: entry.embeddedVol
            })
          );
        }

        // Soft-deactivate entries removed from upstream post (preserve history)
        const existingActiveEntries = this.db
          .prepare('SELECT id, entry_key FROM upstream_catalog_entries WHERE subscription_id=? AND is_active=1')
          .all(sub.id) as Array<{ id: number; entry_key: string }>;
        const deactivateStmt = this.db.prepare('UPDATE upstream_catalog_entries SET is_active=0 WHERE id=?');
        for (const row of existingActiveEntries) {
          if (!activeKeys.has(row.entry_key)) {
            deactivateStmt.run(row.id);
          }
        }

        const titleInfo = adapter.parseIndexCreatorNames(post.title || liveSub.collection_title);
        const nextTitle = post.title || liveSub.collection_title;
        const nextDeclaredCount = titleInfo.declaredWorkCount ?? liveSub.declared_work_count;

        this.db
          .prepare(
            `UPDATE upstream_subscriptions
             SET collection_title=?, declared_work_count=?, categories_json=?,
                 last_modified_gmt=?, last_update_note=?, last_parsed_entry_count=?, last_unparsed_line_count=?,
                 last_synced_at=?, last_sync_status='ok', last_sync_error=NULL,
                 circuit_breaker_tripped=0, circuit_breaker_reason=NULL, updated_at=?
             WHERE id=?`
          )
          .run(
            nextTitle,
            nextDeclaredCount,
            JSON.stringify(post.categories),
            postMs !== null ? post.modifiedGmt : liveSub.last_modified_gmt,
            parsed.lastUpdateNote ?? liveSub.last_update_note,
            parsed.entries.length,
            parsed.unparsedLines.length,
            now,
            now,
            sub.id
          );
        markSubCommitted(sub.id);

        // Keep de-domained collection metadata fresh without creating any Work or SourceWork
        this.db
          .prepare(
            `UPDATE archive_catalog_collections
             SET title=?, declared_work_count=?, observed_at=?, updated_at=?
             WHERE source=? AND source_collection_id=?`
          )
          .run(nextTitle, nextDeclaredCount, now, now, adapter.source, sub.source_collection_id);

        updatedCount += 1;
        outcomes.push({
          subscriptionId: sub.id,
          creatorId: sub.creator_id,
          sourceCollectionId: sub.source_collection_id,
          status: 'updated',
          parsedEntries: parsed.entries.length,
          unparsedLines: parsed.unparsedLines.length,
          circuitBreakerReason: null,
          error: null
        });
      }

      for (const staleId of rawStalePostIdSet) {
        if (!visitedPostIdSet.has(staleId)) {
          unresolvedStalePostIdSet.add(staleId);
        }
      }

      const liveSource = this.db
        .prepare('SELECT active_domain, mirror_domains_json, cursor_modified_gmt FROM upstream_sources WHERE source = ?')
        .get(adapter.source) as
        | { active_domain: string | null; mirror_domains_json: string; cursor_modified_gmt: string | null }
        | undefined;
      const liveMirrors = parseJsonStringArray(liveSource?.mirror_domains_json, []);
      const resolvedDomainAllowed = Boolean(
        fetched.resolvedDomain &&
          liveMirrors.some((d) => d.toLowerCase() === fetched.resolvedDomain.toLowerCase())
      );

      if (isTargeted) {
        // Targeted sync MUST NEVER overwrite site-level cursor_modified_gmt, last_synced_at,
        // last_sync_status, or last_sync_error. At most update active_domain if failover switched within live mirrors.
        if (resolvedDomainAllowed && fetched.resolvedDomain !== liveSource?.active_domain) {
          this.db
            .prepare('UPDATE upstream_sources SET active_domain=?, updated_at=? WHERE source=?')
            .run(fetched.resolvedDomain, now, adapter.source);
          this.markResourceCatalogDirtyForSource(adapter.source);
        }
      } else if (fullSyncSeq !== null && fullSyncSeq >= seqState.lastCommittedSeq) {
        seqState.lastCommittedSeq = fullSyncSeq;
        const incrementalTruncated = Boolean(fetched.incrementalTruncated);
        const adapterIncompleteNonStale =
          fetched.isComplete === false && rawStalePostIdSet.size === 0;
        const isComplete =
          !incrementalTruncated &&
          !adapterIncompleteNonStale &&
          missingPostIdSet.size === 0 &&
          unresolvedStalePostIdSet.size === 0 &&
          errorCount === 0;
        const priorCursor = liveSource?.cursor_modified_gmt ?? null;
        let nextCursor = priorCursor;

        // Advance cursor monotonically strictly from THIS full-site sync's fetched range ONLY when complete
        // and strictly using parsed valid GMT timestamps (never localeCompare).
        if (isComplete && fetched.maxModifiedGmt) {
          const fetchedMs = parseGmtTimestampMs(fetched.maxModifiedGmt);
          const priorMs = parseGmtTimestampMs(priorCursor);
          if (fetchedMs !== null && (priorMs === null || fetchedMs > priorMs)) {
            nextCursor = fetched.maxModifiedGmt;
            cursorAdvanced = nextCursor !== priorCursor;
          }
        }

        const overallStatus =
          circuitOpenCount > 0 ? 'circuit_open' : !isComplete ? 'partial' : 'ok';
        const nextActiveDomain = resolvedDomainAllowed
          ? fetched.resolvedDomain
          : (liveSource?.active_domain ?? fetched.resolvedDomain);
        const partialError = incrementalTruncated
          ? '上游增量变更超过单次安全页数上限（500 篇），本次仅完成部分同步；游标未前推，请执行全量同步以防漏检。'
          : missingPostIdSet.size > 0
            ? `有 ${missingPostIdSet.size} 篇订阅合集未返回正文，游标未前推。`
            : unresolvedStalePostIdSet.size > 0
              ? `有 ${unresolvedStalePostIdSet.size} 篇订阅合集详情时间戳滞后于列表更新时间（可能命中旧缓存），已保留现有快照且游标未前推，下轮同步将自动补回。`
              : !isComplete
                ? '本次同步未完整完成，游标未前推，请执行全量检查确认。'
                : null;

        this.db
          .prepare(
            `UPDATE upstream_sources
             SET active_domain=?, cursor_modified_gmt=?, last_synced_at=?, last_sync_status=?, last_sync_error=?, updated_at=?
             WHERE source=?`
          )
          .run(nextActiveDomain, nextCursor, now, overallStatus, partialError, now, adapter.source);
        if (nextActiveDomain && nextActiveDomain !== liveSource?.active_domain) {
          this.markResourceCatalogDirtyForSource(adapter.source);
        }
      }
    });

    invalidateUpstreamRadarCache();
    const refreshedConfig = this.getSourceConfig(adapter.source);
    const incrementalTruncated = Boolean(fetched.incrementalTruncated);
    const missingPostIds = [...missingPostIdSet];
    const stalePostIds = [...unresolvedStalePostIdSet];
    const adapterIncompleteNonStale = fetched.isComplete === false && rawStalePostIdSet.size === 0;
    const isComplete =
      !incrementalTruncated &&
      !adapterIncompleteNonStale &&
      missingPostIds.length === 0 &&
      stalePostIds.length === 0 &&
      errorCount === 0;
    return {
      source: adapter.source,
      resolvedDomain: fetched.resolvedDomain,
      pagesFetched: fetched.pagesFetched,
      subscriptionsChecked: subscriptions.length,
      updatedCount,
      unchangedCount,
      circuitOpenCount,
      errorCount,
      cursorModifiedGmt: refreshedConfig.cursorModifiedGmt,
      isTargeted,
      incrementalTruncated,
      isComplete,
      cursorAdvanced,
      missingPostIds,
      stalePostIds,
      outcomes
    };
  }

  /**
   * Computes 3-tier cross-source local reconciliation for one subscribed creator.
   * Pure read-only calculation; inspects authoritative Works (including source-only Costuan Works),
   * local copies, live posts, active fulfillments, and legacyLocalCoverageSql risk counts.
   */
  getCreatorReconciliation(
    creatorId: number,
    source?: string,
    options: { subscriptionId?: number } = {}
  ): CreatorReconciliationResult {
    const resolved = this.resolveCreatorTargetSubscriptions(creatorId, {
      source,
      subscriptionId: options.subscriptionId
    });
    const adapter = resolved.adapter;
    const sub = resolved.subscriptions[0]!;
    const allSources = this.listSources();
    const configMap = new Map<string, UpstreamSourceSummaryView>(allSources.map((s) => [s.source, s]));
    if (!configMap.has(adapter.source)) {
      configMap.set(adapter.source, this.getSourceConfig(adapter.source));
    }
    const batch = this.reconcileSubscriptionsBatch([sub], configMap, {
      includeBuckets: true,
      includePeerMatches: true
    });
    const result = batch.get(sub.id)!;
    return {
      source: adapter.source,
      subscriptionId: sub.id,
      creatorId: sub.creator_id,
      creatorName: sub.creator_name,
      localWorkCount: result.localWorkCount,
      trackingGroup: result.localWorkCount > 0 ? 'owned' : 'roster_only',
      sourceCollectionId: sub.source_collection_id,
      wpPostId: sub.wp_post_id,
      collectionTitle: sub.collection_title,
      declaredWorkCount: sub.declared_work_count,
      collectionUrl: result.collectionUrl,
      lastModifiedGmt: sub.last_modified_gmt,
      lastUpdateNote: sub.last_update_note,
      lastSyncedAt: sub.last_synced_at,
      circuitBreakerTripped: sub.circuit_breaker_tripped === 1,
      circuitBreakerReason: sub.circuit_breaker_reason,
      counts: result.counts,
      buckets: result.buckets!
    };
  }

  /**
   * Batch live reconciliation for a set of subscription IDs in a single `reconcileSubscriptionsBatch` call
   * (eliminates N+1 per-subscription reconciliation in `UpstreamStagingService.createOrAppendBatch`).
   */
  getSubscriptionsReconciliationBatch(
    subscriptionIds: readonly number[],
    options: { includePeerMatches?: boolean } = {}
  ): Map<number, CreatorReconciliationResult> {
    const out = new Map<number, CreatorReconciliationResult>();
    const uniqueSubIds = [...new Set(subscriptionIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (uniqueSubIds.length === 0) return out;

    const activeSubs: SubscriptionRow[] = [];
    for (const chunk of chunkArray(uniqueSubIds, SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT s.*, c.canonical_name AS creator_name, c.preference
           FROM upstream_subscriptions s
           JOIN archive_catalog_creators c ON c.id = s.creator_id
           WHERE s.id IN (${ph}) AND s.is_active = 1 AND c.is_active = 1
           ORDER BY s.id`
        )
        .all(...chunk) as unknown as SubscriptionRow[];
      for (const row of rows) {
        if (getUpstreamAdapter(row.source)) {
          activeSubs.push(row);
        }
      }
    }
    if (activeSubs.length === 0) return out;

    const allSources = this.listSources();
    const configMap = new Map<string, UpstreamSourceSummaryView>(allSources.map((s) => [s.source, s]));
    for (const sub of activeSubs) {
      if (!configMap.has(sub.source)) {
        configMap.set(sub.source, this.getSourceConfig(sub.source));
      }
    }

    const batch = this.reconcileSubscriptionsBatch(activeSubs, configMap, {
      includeBuckets: true,
      includePeerMatches: options.includePeerMatches ?? true
    });

    for (const sub of activeSubs) {
      const result = batch.get(sub.id);
      if (!result || !result.buckets) continue;
      out.set(sub.id, {
        source: sub.source,
        subscriptionId: sub.id,
        creatorId: sub.creator_id,
        creatorName: sub.creator_name,
        localWorkCount: result.localWorkCount,
        trackingGroup: result.localWorkCount > 0 ? 'owned' : 'roster_only',
        sourceCollectionId: sub.source_collection_id,
        wpPostId: sub.wp_post_id,
        collectionTitle: sub.collection_title,
        declaredWorkCount: sub.declared_work_count,
        collectionUrl: result.collectionUrl,
        lastModifiedGmt: sub.last_modified_gmt,
        lastUpdateNote: sub.last_update_note,
        lastSyncedAt: sub.last_synced_at,
        circuitBreakerTripped: sub.circuit_breaker_tripped === 1,
        circuitBreakerReason: sub.circuit_breaker_reason,
        counts: result.counts,
        buckets: result.buckets
      });
    }

    return out;
  }

  /**
   * P1-1: O(1) fixed-query-count batch reconciliation across all subscriptions (zero per-creator N+1 SQL).
   * Loads aliases, snapshot entries, works, local copies, decisions, source works, active fulfillments,
   * active download tasks, source bindings, and light live posts in chunked batch queries, computes
   * legacyLocalCoverage equivalence in memory, and runs a single batched CROSS JOIN hasMedia check
   * strictly for the matched candidate post IDs that require it.
   */
  private reconcileSubscriptionsBatch(
    subscriptions: SubscriptionRow[],
    configBySource: ReadonlyMap<string, UpstreamSourceSummaryView>,
    options: { includeBuckets: boolean; includePeerMatches?: boolean }
  ): Map<
    number,
    {
      collectionUrl: string | null;
      localWorkCount: number;
      counts: CreatorReconciliationResult['counts'];
      netMissingEntryIds: number[];
      netMissingCandidates: CrossSiteNetMissingCandidate[];
      creatorNames: string[];
      buckets?: CreatorReconciliationResult['buckets'];
    }
  > {
    const results = new Map<
      number,
      {
        collectionUrl: string | null;
        localWorkCount: number;
        counts: CreatorReconciliationResult['counts'];
        netMissingEntryIds: number[];
        netMissingCandidates: CrossSiteNetMissingCandidate[];
        creatorNames: string[];
        buckets?: CreatorReconciliationResult['buckets'];
      }
    >();
    if (subscriptions.length === 0) return results;

    const requestedSubIds = new Set(subscriptions.map((s) => s.id));
    const creatorIds = [...new Set(subscriptions.map((s) => s.creator_id))];
    const siblingSubs: SubscriptionRow[] = [];
    if (options.includeBuckets && options.includePeerMatches) {
      for (const chunk of chunkArray(creatorIds, SQLITE_IN_CHUNK_SIZE)) {
        const ph = chunk.map(() => '?').join(',');
        const rows = this.db
          .prepare(
            `SELECT s.*, c.canonical_name AS creator_name, c.preference
             FROM upstream_subscriptions s
             JOIN archive_catalog_creators c ON c.id = s.creator_id
             WHERE s.creator_id IN (${ph}) AND s.is_active = 1 AND c.is_active = 1
             ORDER BY s.id`
          )
          .all(...chunk) as unknown as SubscriptionRow[];
        for (const row of rows) {
          if (!requestedSubIds.has(row.id) && getUpstreamAdapter(row.source)) {
            siblingSubs.push(row);
          }
        }
      }
    }
    const effectiveSubs = siblingSubs.length > 0 ? [...subscriptions, ...siblingSubs] : subscriptions;
    const subscriptionIds = effectiveSubs.map((s) => s.id);

    type WorkRow = { id: number; creator_id: number; display_title: string; primary_local_work_id: number | null };
    type LocalRow = {
      id: number;
      work_id: number;
      post_id: number | null;
      folder_name: string;
      relative_path: string;
      absolute_path: string;
      image_count: number;
      video_count: number;
      total_bytes: number;
      identity_policy: string;
      provenance_json: string | null;
      creator_id: number;
      gallery_folder_id: number | null;
      folder_rel: string;
      volume_id: number;
      gallery_folder_volume_id: number | null;
      gallery_folder_role: string | null;
    };
    type SourceWorkRow = {
      id: number;
      work_id: number;
      collection_id: number;
      source: string;
      source_work_id: string;
      source_order: number | null;
      source_order_label: string | null;
      source_title: string;
      raw_title: string | null;
      media_summary: string | null;
      metadata_json: string | null;
      creator_id: number;
    };

    // 1. Batch load aliases for all subscribed creators
    const aliasesByCreatorId = new Map<number, string[]>();
    for (const chunk of chunkArray(creatorIds, SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT creator_id, alias FROM archive_catalog_creator_aliases WHERE creator_id IN (${ph})`)
        .all(...chunk) as Array<{ creator_id: number; alias: string }>;
      for (const row of rows) {
        let arr = aliasesByCreatorId.get(row.creator_id);
        if (!arr) {
          arr = [];
          aliasesByCreatorId.set(row.creator_id, arr);
        }
        arr.push(row.alias);
      }
    }

    // 2. Batch load active snapshot entries for all subscriptions (trim heavy columns in overview mode; keep O(1) SQL)
    const entriesBySubId = new Map<number, SnapshotEntryRow[]>();
    const entrySelectCols = options.includeBuckets
      ? '*'
      : 'id, subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, media_summary, declared_images, declared_videos, declared_bytes, order_collision, metadata_json';
    for (const chunk of chunkArray(subscriptionIds, SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT ${entrySelectCols} FROM upstream_catalog_entries
           WHERE subscription_id IN (${ph}) AND is_active=1
           ORDER BY subscription_id, CASE WHEN source_order IS NULL THEN 1 ELSE 0 END, source_order DESC, id DESC`
        )
        .all(...chunk) as unknown as SnapshotEntryRow[];
      for (const row of rows) {
        let arr = entriesBySubId.get(row.subscription_id);
        if (!arr) {
          arr = [];
          entriesBySubId.set(row.subscription_id, arr);
        }
        arr.push(row);
      }
    }

    // 3. Batch load active non-removed authoritative Works for all subscribed creators
    const worksByCreatorId = new Map<number, WorkRow[]>();
    const workCreatorById = new Map<number, number>();
    for (const chunk of chunkArray(creatorIds, SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT w.id, w.creator_id, w.display_title, w.primary_local_work_id
           FROM archive_catalog_works w
           WHERE w.creator_id IN (${ph})
             AND NOT EXISTS (SELECT 1 FROM work_removals wr WHERE wr.work_id = w.id AND wr.state IN ('trashed', 'deleted'))
           ORDER BY w.id`
        )
        .all(...chunk) as WorkRow[];
      for (const w of rows) {
        workCreatorById.set(w.id, w.creator_id);
        let arr = worksByCreatorId.get(w.creator_id);
        if (!arr) {
          arr = [];
          worksByCreatorId.set(w.creator_id, arr);
        }
        arr.push(w);
      }
    }

    // 4. Batch load active matched local copies for all subscribed creators
    const localsByWorkId = new Map<number, LocalRow[]>();
    const localWorkIdsByCreatorId = new Map<number, Set<number>>();
    const allLocals: LocalRow[] = [];
    const folderIdSet = new Set<number>();
    const localSelectCols = options.includeBuckets
      ? `l.id, l.work_id, l.post_id, l.folder_name, l.relative_path, l.absolute_path,
         l.image_count, l.video_count, l.total_bytes, l.identity_policy, l.provenance_json,
         f.creator_id, f.gallery_folder_id, f.relative_path AS folder_rel,
         f.volume_id, gf.volume_id AS gallery_folder_volume_id, gf.role AS gallery_folder_role`
      : `l.id, l.work_id, l.post_id, l.folder_name, l.relative_path,
         l.image_count, l.video_count, l.total_bytes, l.identity_policy,
         f.creator_id, f.gallery_folder_id, f.relative_path AS folder_rel,
         f.volume_id, gf.volume_id AS gallery_folder_volume_id, gf.role AS gallery_folder_role`;
    // Post-PR54 & §4.2 parity: exclude empty/attachment-only local copies, cross-volume/wrong-folder/ambiguous-owner
    // explicit bindings, and cross-volume legacy copies so they never suppress net_missing or inflate canOneClickConfirm.
    const localUsableMediaClause = `AND (
      (l.post_id IS NOT NULL AND EXISTS (
        SELECT 1
        FROM posts p
        JOIN folders pf ON pf.id = p.folder_id
        WHERE p.id = l.post_id
          AND pf.role = 'normal'
          AND f.gallery_folder_id = p.folder_id
          AND pf.volume_id = f.volume_id
          AND NOT EXISTS (
            SELECT 1
            FROM archive_catalog_local_creator_folders cf
            WHERE cf.gallery_folder_id = p.folder_id
              AND cf.is_active = 1
              AND cf.match_status = 'matched'
              AND cf.creator_id IS NOT NULL
              AND cf.creator_id <> f.creator_id
          )
          AND p.is_deleted = 0
          AND p.deleted_at IS NULL
          AND p.is_trashed = 0
          AND ${postHasActiveIndexedMediaSql('p', 'f')}
      ))
      OR (l.post_id IS NULL AND (
        ${localWorkHasUsableIndexedMediaSql('l', 'f')}
        OR (
          (COALESCE(l.image_count, 0) > 0 OR COALESCE(l.video_count, 0) > 0)
          AND (f.gallery_folder_id IS NULL OR (gf.role = 'normal' AND gf.volume_id = f.volume_id))
          AND NOT ${localWorkHasAnyLinkedPostSql('l', 'f')}
        )
      ))
    )`;
    for (const chunk of chunkArray(creatorIds, SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT ${localSelectCols}
           FROM archive_catalog_local_works l
           JOIN archive_catalog_local_creator_folders f ON f.id = l.local_creator_folder_id
           LEFT JOIN folders gf ON gf.id = f.gallery_folder_id
           WHERE f.creator_id IN (${ph}) AND f.is_active=1 AND f.match_status='matched' AND l.is_active=1 AND l.match_status='matched' AND l.work_id IS NOT NULL
             ${localUsableMediaClause}`
        )
        .all(...chunk) as LocalRow[];
      for (const l of rows) {
        allLocals.push(l);
        let creatorWorkSet = localWorkIdsByCreatorId.get(l.creator_id);
        if (!creatorWorkSet) {
          creatorWorkSet = new Set<number>();
          localWorkIdsByCreatorId.set(l.creator_id, creatorWorkSet);
        }
        creatorWorkSet.add(l.work_id);
        if (l.gallery_folder_id !== null) folderIdSet.add(l.gallery_folder_id);
        let arr = localsByWorkId.get(l.work_id);
        if (!arr) {
          arr = [];
          localsByWorkId.set(l.work_id, arr);
        }
        arr.push(l);
      }
    }

    // 5. Batch load local_work_ids referenced by any work decision (in-memory exact legacyLocalCoverageSql equivalence)
    const decisionLocalWorkIds = new Set<number>();
    for (const chunk of chunkArray(creatorIds, SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT DISTINCT d.local_work_id
           FROM archive_catalog_work_decisions d
           JOIN archive_catalog_local_works l ON l.id = d.local_work_id
           JOIN archive_catalog_local_creator_folders f ON f.id = l.local_creator_folder_id
           WHERE f.creator_id IN (${ph}) AND d.local_work_id IS NOT NULL`
        )
        .all(...chunk) as Array<{ local_work_id: number }>;
      for (const r of rows) decisionLocalWorkIds.add(r.local_work_id);
    }

    const legacyCoveredWorkIds = new Set<number>();
    for (const l of allLocals) {
      if (!decisionLocalWorkIds.has(l.id) && workCreatorById.get(l.work_id) === l.creator_id) {
        legacyCoveredWorkIds.add(l.work_id);
      }
    }

    // 6. Batch load blocked work IDs (explicit different_work or revoked same_work/unique_name)
    const blockedWorkIds = new Set<number>();
    for (const chunk of chunkArray(creatorIds, SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT DISTINCT d.work_id
           FROM archive_catalog_work_decisions d
           JOIN archive_catalog_works w ON w.id = d.work_id
           WHERE w.creator_id IN (${ph})
             AND d.work_id IS NOT NULL
             AND ((d.kind='different_work' AND d.state='active') OR (d.kind IN ('same_work','unique_name') AND d.state='revoked'))`
        )
        .all(...chunk) as Array<{ work_id: number }>;
      for (const r of rows) blockedWorkIds.add(r.work_id);
    }

    // 7. Batch load collection rows for subscribed creators
    const collectionIdByKey = new Map<string, number>();
    const subscribedCollectionIds = new Set<number>();
    for (const chunk of chunkArray(creatorIds, SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT id, source, source_collection_id
           FROM archive_catalog_collections
           WHERE creator_id IN (${ph})`
        )
        .all(...chunk) as Array<{ id: number; source: string; source_collection_id: string }>;
      for (const r of rows) {
        collectionIdByKey.set(`${r.source}::${r.source_collection_id}`, r.id);
      }
    }
    for (const sub of effectiveSubs) {
      const colId = collectionIdByKey.get(`${sub.source}::${sub.source_collection_id}`);
      if (colId !== undefined) subscribedCollectionIds.add(colId);
    }

    // 8. Batch load active source_works (zero correlated SQL subqueries; includes snapshot columns for §5.2 drift detection)
    const sourceWorksByCreatorId = new Map<number, SourceWorkRow[]>();
    for (const chunk of chunkArray(creatorIds, SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT s.id, s.work_id, s.collection_id, s.source, s.source_work_id,
                  s.source_order, s.source_order_label, s.source_title, s.raw_title,
                  s.media_summary, s.metadata_json, w.creator_id
           FROM archive_catalog_source_works s
           JOIN archive_catalog_works w ON w.id = s.work_id
           WHERE w.creator_id IN (${ph}) AND s.is_active=1`
        )
        .all(...chunk) as SourceWorkRow[];
      for (const sw of rows) {
        let arr = sourceWorksByCreatorId.get(sw.creator_id);
        if (!arr) {
          arr = [];
          sourceWorksByCreatorId.set(sw.creator_id, arr);
        }
        arr.push(sw);
      }
    }

    // 9. fulfillmentValidSql already requires an active receipt. Starting at the unique source
    // work avoids joining its receipts twice and deduplicating wide rows for multi-task accepts.
    //    Also captures inactive (is_active=0) rows that STILL satisfy an active fulfillment (P1-R2-1) in the
    //    same single query (0 extra SQL statements) so declaration drift emits declarationFingerprint symmetrically.
    const fulfilledSourceWorkIds = new Set<number>();
    const inactiveFulfilledSourceWorksByCreatorId = new Map<number, SourceWorkRow[]>();
    for (const chunk of chunkArray(creatorIds, SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT s.id, s.is_active, s.work_id, s.collection_id, s.source, s.source_work_id,
                  s.source_order, s.source_order_label, s.source_title, s.raw_title,
                  s.media_summary, s.metadata_json, w.creator_id
           FROM archive_catalog_source_works s
           JOIN archive_catalog_works w ON w.id = s.work_id
           WHERE w.creator_id IN (${ph})
             AND ${fulfillmentValidSql('s')}`
        )
        .all(...chunk) as Array<SourceWorkRow & { is_active: number }>;
      for (const sw of rows) {
        if (sw.is_active === 1) {
          fulfilledSourceWorkIds.add(sw.id);
        } else {
          let arr = inactiveFulfilledSourceWorksByCreatorId.get(sw.creator_id);
          if (!arr) {
            arr = [];
            inactiveFulfilledSourceWorksByCreatorId.set(sw.creator_id, arr);
          }
          arr.push(sw);
        }
      }
    }

    // 10. Batch load active download task source_work IDs
    const activeTaskSourceWorkIds = new Set<number>();
    for (const chunk of chunkArray(creatorIds, SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT DISTINCT t.source_work_id
           FROM archive_catalog_download_tasks t
           JOIN archive_catalog_source_works s ON s.id = t.source_work_id
           JOIN archive_catalog_works w ON w.id = s.work_id
           WHERE w.creator_id IN (${ph})
             AND s.is_active=1
             AND t.status IN ('claimed', 'downloading')`
        )
        .all(...chunk) as Array<{ source_work_id: number }>;
      for (const r of rows) activeTaskSourceWorkIds.add(r.source_work_id);
    }

    // 11. Batch load explicit source bindings for matched subscription collections
    const bindingByCollectionAndKey = new Map<number, Map<string, { work_id: number; state: string }>>();
    const subscribedColIdList = [...subscribedCollectionIds];
    for (const chunk of chunkArray(subscribedColIdList, SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT b.collection_id, b.source_work_id, b.work_id, d.state
           FROM archive_catalog_source_bindings b
           JOIN archive_catalog_work_decisions d ON d.id = b.decision_id
           WHERE b.collection_id IN (${ph})`
        )
        .all(...chunk) as Array<{ collection_id: number; source_work_id: string; work_id: number; state: string }>;
      for (const b of rows) {
        let map = bindingByCollectionAndKey.get(b.collection_id);
        if (!map) {
          map = new Map();
          bindingByCollectionAndKey.set(b.collection_id, map);
        }
        map.set(b.source_work_id, { work_id: b.work_id, state: b.state });
      }
    }

    // 12. Batch load conflict-safe live posts, folder-owner ambiguity, explicit post occupancy,
    //     and active competing local works keyed strictly by folder_id::volume_id::canonicalPath (§4.2 parity)
    const livePostIdByPathKey = new Map<string, number>();
    const ambiguousFolderIds = new Set<number>();
    const activeCompetingLocalWorkByKey = new Map<string, number>();
    const folderIdList = [...folderIdSet];
    if (folderIdList.length > 0) {
      const folderOwnerById = new Map<number, number>();
      for (const chunk of chunkArray(folderIdList, SQLITE_IN_CHUNK_SIZE)) {
        const ph = chunk.map(() => '?').join(',');
        // Single combined query for folder-owner ambiguity AND active competing local works
        const folderWorkRows = this.db
          .prepare(
            `SELECT cf.gallery_folder_id,
                    cf.volume_id,
                    cf.relative_path AS folder_rel,
                    cf.creator_id,
                    cf.is_active AS folder_active,
                    cf.match_status AS folder_match_status,
                    lw.id AS local_work_id,
                    lw.relative_path AS work_rel
             FROM archive_catalog_local_creator_folders cf
             LEFT JOIN archive_catalog_local_works lw
               ON lw.local_creator_folder_id = cf.id AND lw.is_active = 1
             WHERE cf.gallery_folder_id IN (${ph})`
          )
          .all(...chunk) as Array<{
          gallery_folder_id: number;
          volume_id: number;
          folder_rel: string;
          creator_id: number | null;
          folder_active: number;
          folder_match_status: string;
          local_work_id: number | null;
          work_rel: string | null;
        }>;
        for (const row of folderWorkRows) {
          const gfId = Number(row.gallery_folder_id);
          if (
            row.folder_active === 1 &&
            row.folder_match_status === 'matched' &&
            row.creator_id !== null
          ) {
            const creatorId = Number(row.creator_id);
            const prevOwner = folderOwnerById.get(gfId);
            if (prevOwner === undefined) {
              folderOwnerById.set(gfId, creatorId);
            } else if (prevOwner !== creatorId) {
              ambiguousFolderIds.add(gfId);
            }
          }
          if (row.local_work_id !== null && row.work_rel !== null) {
            const fRel = row.folder_rel.replaceAll('\\', '/').replace(/\/+$/u, '');
            const wRel = row.work_rel.replaceAll('\\', '/').replace(/^\/+|\/+$/gu, '');
            if (!fRel || !wRel) continue;
            const key = `${gfId}::${row.volume_id}::${fRel}/${wRel}`;
            const lwId = Number(row.local_work_id);
            const prev = activeCompetingLocalWorkByKey.get(key);
            if (prev === undefined) {
              activeCompetingLocalWorkByKey.set(key, lwId);
            } else if (prev !== lwId) {
              activeCompetingLocalWorkByKey.set(key, -1);
            }
          }
        }

        const postRows = this.db
          .prepare(
            `SELECT p.id, p.folder_id, p.source_path, pf.volume_id
             FROM posts p
             JOIN folders pf ON pf.id = p.folder_id
             WHERE p.folder_id IN (${ph})
               AND pf.role = 'normal'
               AND p.is_deleted = 0
               AND p.is_trashed = 0
               AND NOT EXISTS (
                 SELECT 1 FROM archive_catalog_local_works occ WHERE occ.post_id = p.id
               )`
          )
          .all(...chunk) as Array<{ id: number; folder_id: number; source_path: string; volume_id: number }>;
        for (const p of postRows) {
          const canonical = p.source_path.replaceAll('\\', '/').replace(/\/+$/u, '');
          const key = `${p.folder_id}::${p.volume_id}::${canonical}`;
          const prev = livePostIdByPathKey.get(key);
          if (prev === undefined) {
            livePostIdByPathKey.set(key, Number(p.id));
          } else if (prev !== Number(p.id)) {
            livePostIdByPathKey.set(key, -1);
          }
        }
      }
    }

    // 13. Batch load occupying multi-source staging tasks & unpack jobs for subscribed entries via shared helpers (§7.3(1) + R78-08)
    const activeStagingByEntryId =
      options.includeBuckets && subscriptionIds.length > 0
        ? loadOccupiedStagingTasksByEntryId(this.db, { subscriptionIds })
        : new Map<number, { taskId: number; entryId: number; batchId: string; status: string }>();
    const activeUnpackByEntryId: Map<number, OccupiedUnpackJobInfo> =
      options.includeBuckets && subscriptionIds.length > 0
        ? loadOccupiedUnpackJobsByEntryId(this.db, { subscriptionIds })
        : new Map<number, OccupiedUnpackJobInfo>();

    // Helper types for Pass 1 -> minimal batched hasMedia -> Pass 2
    interface IndexedAuthoritativeWork {
      workId: number;
      displayTitle: string;
      primaryLocalWorkId: number | null;
      exactKeys: Set<string>;
      strippedKeys: Set<string>;
      candidateKeys: Set<string>;
      profiles: NormalizedTitleProfile[];
      dates: DateSignature[];
      tier5Tokens?: Tier5TokenProfile[];
      localMedia: EffectiveMediaCounts;
      locals: LocalRow[];
      otherSources: SourceWorkRow[];
      chosenLocal: LocalRow | undefined;
      resolvablePostId: number | null;
      isBlocked: boolean;
      legacySiblingCount: number;
      hasActiveSiblingDownload: boolean;
      otherSourceNames: string[];
    }

    type PendingExactDecision = {
      kind: 'exact_local';
      entry: SnapshotEntryRow;
      entryMedia: EffectiveMediaCounts;
      fallbackMedia: ParsedMediaTail | null;
      work: IndexedAuthoritativeWork;
      isBlocked: boolean;
    };
    type PendingDetailDecision =
      | { kind: 'confirmed'; entry: SnapshotEntryRow; fallbackMedia: ParsedMediaTail | null }
      | {
          kind: 'declaration_changed';
          entry: SnapshotEntryRow;
          entryMedia: EffectiveMediaCounts;
          fallbackMedia: ParsedMediaTail | null;
          declarationFingerprint: string;
          declarationChange: UpstreamDeclarationChangeSummary;
          matchedWorks: IndexedAuthoritativeWork[];
        }
      | { kind: 'revoked_binding'; entry: SnapshotEntryRow; fallbackMedia: ParsedMediaTail | null }
      | PendingExactDecision
      | {
          kind: 'ambiguous_local';
          entry: SnapshotEntryRow;
          entryMedia: EffectiveMediaCounts;
          fallbackMedia: ParsedMediaTail | null;
          reason: string;
          matchedWorks: IndexedAuthoritativeWork[];
        }
      | {
          kind: 'other_source_only';
          entry: SnapshotEntryRow;
          entryMedia: EffectiveMediaCounts;
          fallbackMedia: ParsedMediaTail | null;
          sourceNames: string[];
          matchedSourceOnly: IndexedAuthoritativeWork[];
        }
      | {
          kind: 'ignored';
          entry: SnapshotEntryRow;
          fallbackMedia: ParsedMediaTail | null;
          ignoredAt: string;
          ignoredReason: string | null;
        }
      | { kind: 'net_missing'; entry: SnapshotEntryRow; fallbackMedia: ParsedMediaTail | null };

    interface SubIntermediateState {
      sub: SubscriptionRow;
      collectionUrl: string | null;
      localWorkCount: number;
      outlierCap: number;
      maxPass1HwmOrder: number | null;
      totalActiveEntries: number;
      confirmedSatisfiedCount: number;
      likelyOwnedDeclarationChangedCount: number;
      likelyOwnedOtherSourceOnlyCount: number;
      likelyOwnedAmbiguousCount: number;
      netMissingCount: number;
      netMissingEntryIds: number[];
      netMissingCandidates: CrossSiteNetMissingCandidate[];
      netMissingOrders: Array<number | null>;
      ignoredCount: number;
      hwmIgnoredCount: number;
      pendingExactDecisions: PendingExactDecision[];
      detailDecisions?: PendingDetailDecision[];
    }

    const addWorkToMap = <K,>(map: Map<K, IndexedAuthoritativeWork[]>, key: K, item: IndexedAuthoritativeWork) => {
      if (key === '' || key === null || key === undefined) return;
      let arr = map.get(key);
      if (!arr) {
        arr = [];
        map.set(key, arr);
      }
      if (!arr.includes(item)) arr.push(item);
    };

    const workHasDateConflict = (entryProfile: NormalizedTitleProfile, w: IndexedAuthoritativeWork): boolean =>
      w.profiles.some((p) => hasDateConflict(entryProfile.date, p.date));

    const workHasPartVersionConflict = (
      entryProfile: NormalizedTitleProfile,
      w: IndexedAuthoritativeWork,
      strictAsymmetric: boolean
    ): boolean => w.profiles.some((p) => hasPartVersionConflict(entryProfile.partVersion, p.partVersion, { strictAsymmetric }));

    const workHasVolConflict = (
      entryProfile: NormalizedTitleProfile,
      w: IndexedAuthoritativeWork,
      options?: { strictAsymmetricNonFirst?: boolean }
    ): boolean => {
      const workVols = w.profiles.map((p) => p.volNumber).filter((v): v is number => v !== null);
      if (entryProfile.volNumber === null) {
        if (options?.strictAsymmetricNonFirst && workVols.some((v) => v > 1)) {
          return true;
        }
        return false;
      }
      if (workVols.length === 0) {
        if (options?.strictAsymmetricNonFirst && entryProfile.volNumber > 1) {
          return true;
        }
        return false;
      }
      return !workVols.includes(entryProfile.volNumber);
    };

    const workHasSameMonth = (entryProfile: NormalizedTitleProfile, w: IndexedAuthoritativeWork): boolean =>
      !workHasDateConflict(entryProfile, w) &&
      w.profiles.some((p) => hasSameMonthCorroboration(entryProfile.date, p.date));

    const workIsMediaCorroborated = (
      entryMedia: EffectiveMediaCounts,
      w: IndexedAuthoritativeWork,
      mode: 'standard' | 'strict'
    ): boolean =>
      isMediaCountCorroborated(
        entryMedia.images,
        entryMedia.videos,
        w.localMedia.images,
        w.localMedia.videos,
        mode
      );

    const resolvePostIdForLocal = (chosenLocal: LocalRow | undefined): number | null => {
      if (!chosenLocal) return null;
      if (chosenLocal.post_id !== null) return chosenLocal.post_id;
      if (chosenLocal.gallery_folder_id !== null) {
        if (
          ambiguousFolderIds.has(chosenLocal.gallery_folder_id) ||
          chosenLocal.gallery_folder_role !== 'normal' ||
          chosenLocal.gallery_folder_volume_id !== chosenLocal.volume_id
        ) {
          return null;
        }
        const fRel = chosenLocal.folder_rel.replaceAll('\\', '/').replace(/\/+$/u, '');
        const wRel = chosenLocal.relative_path.replaceAll('\\', '/').replace(/^\/+|\/+$/gu, '');
        if (!fRel || !wRel) return null;
        const key = `${chosenLocal.gallery_folder_id}::${chosenLocal.volume_id}::${fRel}/${wRel}`;
        const competing = activeCompetingLocalWorkByKey.get(key);
        if (competing !== undefined && competing !== chosenLocal.id) {
          return null;
        }
        const resolved = livePostIdByPathKey.get(key);
        return resolved !== undefined && resolved > 0 ? resolved : null;
      }
      return null;
    };

    const postIdsNeedingMediaCheck = new Set<number>();
    const intermediates: SubIntermediateState[] = [];

    const buildSummaryCandidate = (
      sub: SubscriptionRow,
      entry: SnapshotEntryRow,
      fallbackMedia?: ParsedMediaTail | null
    ): CrossSiteNetMissingCandidate => {
      const staging = activeStagingByEntryId.get(entry.id);
      const unpack = activeUnpackByEntryId.get(entry.id);
      const mediaSummary = entry.media_summary ?? fallbackMedia?.mediaSummary ?? null;
      const declaredImages = entry.declared_images ?? fallbackMedia?.declaredImages ?? null;
      const declaredVideos = entry.declared_videos ?? fallbackMedia?.declaredVideos ?? null;
      const declaredBytes = entry.declared_bytes ?? fallbackMedia?.declaredBytes ?? null;
      return {
        entryId: entry.id,
        subscriptionId: sub.id,
        creatorId: sub.creator_id,
        source: sub.source,
        sourceOrderLabel: entry.source_order_label,
        cleanTitle: entry.clean_title,
        isUpstreamPlaceholder: isUpstreamMissingPlaceholder({
          cleanTitle: entry.clean_title,
          rawTitle: entry.raw_title,
          mediaSummary,
          declaredImages,
          declaredVideos,
          declaredBytes
        }),
        stagingStatus: (staging?.status as CrossSiteNetMissingCandidate['stagingStatus']) ?? null,
        stagingBatchId: staging?.batchId ?? null,
        ...(unpack ? { unpackJobId: unpack.jobId, unpackStatus: unpack.status } : {})
      };
    };

    // Pass 1: Pure in-memory title matching & bucketing across all subscriptions
    for (const sub of effectiveSubs) {
      const adapter = getUpstreamAdapter(sub.source);
      const cfg = configBySource.get(sub.source);
      const collectionUrl = adapter && cfg ? adapter.buildCollectionUrl(cfg.activeDomain, sub.source_collection_id) : null;
      const localWorkCount = localWorkIdsByCreatorId.get(sub.creator_id)?.size ?? 0;

      const entries = entriesBySubId.get(sub.id) ?? [];
      const outlierCap = Math.max(2000, entries.length * 5);
      if (entries.length === 0) {
        intermediates.push({
          sub,
          collectionUrl,
          localWorkCount,
          outlierCap,
          maxPass1HwmOrder: null,
          totalActiveEntries: 0,
          confirmedSatisfiedCount: 0,
          likelyOwnedDeclarationChangedCount: 0,
          likelyOwnedOtherSourceOnlyCount: 0,
          likelyOwnedAmbiguousCount: 0,
          netMissingCount: 0,
          netMissingOrders: [],
          netMissingEntryIds: [],
          netMissingCandidates: [],
          ignoredCount: 0,
          hwmIgnoredCount: 0,
          pendingExactDecisions: [],
          ...(options.includeBuckets ? { detailDecisions: [] } : {})
        });
        continue;
      }

      const works = worksByCreatorId.get(sub.creator_id) ?? [];
      const collectionId = collectionIdByKey.get(`${sub.source}::${sub.source_collection_id}`);
      const bindingByKey = collectionId !== undefined ? bindingByCollectionAndKey.get(collectionId) : undefined;
      if (works.length === 0 && !bindingByKey) {
        // Fast path for 0-work roster-only subscriptions: zero title parsing/profile building needed!
        let netMissingCount = 0;
        const netMissingOrders: Array<number | null> = [];
        const netMissingEntryIds: number[] = [];
        const netMissingCandidates: CrossSiteNetMissingCandidate[] = [];
        let ignoredCount = 0;
        let hwmIgnoredCount = 0;
        const detailDecisions: PendingDetailDecision[] | undefined = options.includeBuckets ? [] : undefined;
        for (const entry of entries) {
          const fallbackMedia =
            detailDecisions && entry.declared_images === null && entry.declared_videos === null
              ? stripRuntimeTitleNoise(entry.clean_title).fallbackMedia
              : null;
          const ignoredMeta = parseIgnoredEntryMetadata(entry.metadata_json);
          if (ignoredMeta.ignoredAt) {
            ignoredCount += 1;
            if (ignoredMeta.ignoredReason?.startsWith(HWM_BACKLOG_REASON_PREFIX)) {
              hwmIgnoredCount += 1;
            }
            detailDecisions?.push({
              kind: 'ignored',
              entry,
              fallbackMedia,
              ignoredAt: ignoredMeta.ignoredAt,
              ignoredReason: ignoredMeta.ignoredReason
            });
          } else {
            netMissingCount += 1;
            netMissingOrders.push(entry.source_order);
            netMissingEntryIds.push(entry.id);
            netMissingCandidates.push(buildSummaryCandidate(sub, entry, fallbackMedia));
            detailDecisions?.push({ kind: 'net_missing', entry, fallbackMedia });
          }
        }
        intermediates.push({
          sub,
          collectionUrl,
          localWorkCount,
          outlierCap,
          maxPass1HwmOrder: null,
          totalActiveEntries: entries.length,
          confirmedSatisfiedCount: 0,
          likelyOwnedDeclarationChangedCount: 0,
          likelyOwnedOtherSourceOnlyCount: 0,
          likelyOwnedAmbiguousCount: 0,
          netMissingCount,
          netMissingOrders,
          netMissingEntryIds,
          netMissingCandidates,
          ignoredCount,
          hwmIgnoredCount,
          pendingExactDecisions: [],
          detailDecisions
        });
        continue;
      }

      const creatorNames = [sub.creator_name, ...(aliasesByCreatorId.get(sub.creator_id) ?? [])];
      const parseTitle = createWorkTitleParser(creatorNames);
      const dynamicAliasPrefixes = detectFrequentSubscriptionAliasPrefixes(
        entries.map((e) => e.clean_title),
        creatorNames
      );
      const creatorMatcher = createCreatorNameMatcher(
        dynamicAliasPrefixes.length > 0 ? [...creatorNames, ...dynamicAliasPrefixes] : creatorNames
      );
      const creatorSourceWorks = sourceWorksByCreatorId.get(sub.creator_id) ?? [];

      const sameSourceWorkByKey = new Map<string, SourceWorkRow>();
      const otherSourcesByWorkId = new Map<number, SourceWorkRow[]>();
      for (const sw of creatorSourceWorks) {
        if (collectionId !== undefined && sw.collection_id === collectionId && sw.source === sub.source) {
          sameSourceWorkByKey.set(sw.source_work_id, sw);
        } else if (sw.source !== sub.source) {
          let list = otherSourcesByWorkId.get(sw.work_id);
          if (!list) {
            list = [];
            otherSourcesByWorkId.set(sw.work_id, list);
          }
          list.push(sw);
        }
      }
      const inactiveFulfilledSameSourceByKey = new Map<string, SourceWorkRow>();
      if (collectionId !== undefined) {
        for (const sw of inactiveFulfilledSourceWorksByCreatorId.get(sub.creator_id) ?? []) {
          if (sw.collection_id === collectionId && sw.source === sub.source) {
            inactiveFulfilledSameSourceByKey.set(sw.source_work_id, sw);
          }
        }
      }

      const worksByExactKey = new Map<string, IndexedAuthoritativeWork[]>();
      const worksByStrippedKey = new Map<string, IndexedAuthoritativeWork[]>();
      const worksByCandidateKey = new Map<string, IndexedAuthoritativeWork[]>();
      const worksByTier1Key = new Map<string, IndexedAuthoritativeWork[]>();
      const worksByVolNumber = new Map<number, IndexedAuthoritativeWork[]>();
      const worksByCoreKey = new Map<string, IndexedAuthoritativeWork[]>();
      const worksById = new Map<number, IndexedAuthoritativeWork>();
      const localWorksForTier4: IndexedAuthoritativeWork[] = [];
      const allLocalWorks: IndexedAuthoritativeWork[] = [];

      for (const w of works) {
        const locals = localsByWorkId.get(w.id) ?? [];
        const otherSources = otherSourcesByWorkId.get(w.id) ?? [];
        const exactKeys = new Set<string>();
        const strippedKeys = new Set<string>();
        const candidateKeys = new Set<string>();
        const profiles: NormalizedTitleProfile[] = [];

        const indexTitle = (raw: string) => {
          const p = parseTitle(raw);
          const stripped = strippedKeyOf(p.exactKey);
          if (p.exactKey) exactKeys.add(p.exactKey);
          if (stripped) strippedKeys.add(stripped);
          if (p.candidateKey && p.candidateKey.length >= 2) {
            candidateKeys.add(p.candidateKey);
          }
          // Recall local works shaped like "<prefix> NO.001 <title>" or "<unlisted-alias>-VOL.02 <title>"
          // Strictly feeds manual-review candidates only (never authorizes 1-click auto-confirm).
          const embeddedTail = extractEmbeddedOrderTail(raw);
          if (embeddedTail) {
            const ep = parseTitle(embeddedTail);
            if (ep.candidateKey && ep.candidateKey.length >= 2) candidateKeys.add(ep.candidateKey);
            const es = strippedKeyOf(ep.exactKey);
            if (es.length >= 2) candidateKeys.add(es);
          }
          profiles.push(buildNormalizedTitleProfile(raw, creatorMatcher));
        };
        indexTitle(w.display_title);
        for (const l of locals) {
          if (l.folder_name !== w.display_title) {
            indexTitle(l.folder_name);
          }
        }

        // §4.2: Never silently promote a remaining secondary copy when an explicit primary_local_work_id
        // is set and unavailable. Fallback to the unique active copy ONLY when no primary was ever specified.
        const chosenLocal =
          w.primary_local_work_id !== null
            ? locals.find((l) => l.id === w.primary_local_work_id)
            : locals.length === 1
              ? locals[0]
              : undefined;
        const resolvablePostId = resolvePostIdForLocal(chosenLocal);
        const isBlocked = blockedWorkIds.has(w.id) || locals.some((l) => l.identity_policy === 'local_only');
        const workIsLegacyCovered = legacyCoveredWorkIds.has(w.id);
        const legacySiblingCount = workIsLegacyCovered
          ? otherSources.filter((s) => !fulfilledSourceWorkIds.has(s.id)).length
          : 0;
        const hasActiveSiblingDownload = otherSources.some((s) => activeTaskSourceWorkIds.has(s.id));
        const localMedia: EffectiveMediaCounts = {
          images: chosenLocal ? chosenLocal.image_count : null,
          videos: chosenLocal ? chosenLocal.video_count : null,
          bytes: chosenLocal && chosenLocal.total_bytes > 0 ? chosenLocal.total_bytes : null
        };

        const indexed: IndexedAuthoritativeWork = {
          workId: w.id,
          displayTitle: w.display_title,
          primaryLocalWorkId: w.primary_local_work_id,
          exactKeys,
          strippedKeys,
          candidateKeys,
          profiles,
          dates: profiles.map((p) => p.date),
          localMedia,
          locals,
          otherSources,
          chosenLocal,
          resolvablePostId,
          isBlocked,
          legacySiblingCount,
          hasActiveSiblingDownload,
          otherSourceNames: [...new Set(otherSources.map((s) => s.source))]
        };
        worksById.set(w.id, indexed);
        for (const k of exactKeys) addWorkToMap(worksByExactKey, k, indexed);
        for (const k of strippedKeys) addWorkToMap(worksByStrippedKey, k, indexed);
        for (const k of candidateKeys) addWorkToMap(worksByCandidateKey, k, indexed);
        for (const prof of profiles) {
          if (prof.tier1Key.length >= 2) addWorkToMap(worksByTier1Key, prof.tier1Key, indexed);
          if (prof.volNumber !== null) addWorkToMap(worksByVolNumber, prof.volNumber, indexed);
          for (const core of prof.tier3Cores) addWorkToMap(worksByCoreKey, core, indexed);
        }
        if (locals.length > 0) {
          allLocalWorks.push(indexed);
          if (chosenLocal !== undefined && profiles.some((p) => p.tier4Core.length >= 3)) {
            localWorksForTier4.push(indexed);
          }
        }
      }

      const entryExactKeyCounts = new Map<string, number>();
      const parsedEntryTitles = entries.map((e) => {
        const p = parseTitle(e.clean_title);
        if (p.exactKey) {
          entryExactKeyCounts.set(p.exactKey, (entryExactKeyCounts.get(p.exactKey) ?? 0) + 1);
        }
        return p;
      });

      // §5.2: Precompute canonical declaration snapshots for fulfilled same-source works & identify
      // unresolved orphaned fulfilled source_works caused by order-collision key shift (e.g. ord:263 -> ord:263#c:<hash>).
      const activeEntryByKey = new Map<string, SnapshotEntryRow>();
      for (const e of entries) activeEntryByKey.set(e.entry_key, e);
      const entryDeclarationById = new Map<number, CanonicalDeclarationSnapshot>();
      const getEntryDeclaration = (entry: SnapshotEntryRow): CanonicalDeclarationSnapshot => {
        let cached = entryDeclarationById.get(entry.id);
        if (!cached) {
          cached = buildCanonicalDeclarationSnapshot({
            entryKey: entry.entry_key,
            sourceOrder: entry.source_order,
            title: entry.clean_title,
            mediaSummary: entry.media_summary,
            declaredImages: entry.declared_images,
            declaredVideos: entry.declared_videos,
            declaredBytes: entry.declared_bytes
          });
          entryDeclarationById.set(entry.id, cached);
        }
        return cached;
      };
      const sourceWorkDeclCache = new Map<number, CanonicalDeclarationSnapshot>();
      const getSourceWorkDeclaration = (sw: SourceWorkRow): CanonicalDeclarationSnapshot => {
        let cached = sourceWorkDeclCache.get(sw.id);
        if (!cached) {
          cached = buildCanonicalDeclarationSnapshot({
            entryKey: sw.source_work_id,
            sourceOrder: sw.source_order,
            title: sw.source_title,
            mediaSummary: sw.media_summary,
            metadataJson: sw.metadata_json
          });
          sourceWorkDeclCache.set(sw.id, cached);
        }
        return cached;
      };
      const supersededOrderWorkPairs = new Set<string>();
      const supersededUnnumberedWorkIds = new Set<number>();
      for (const sw of sameSourceWorkByKey.values()) {
        if (!fulfilledSourceWorkIds.has(sw.id)) continue;
        const activeEntry = activeEntryByKey.get(sw.source_work_id);
        if (!activeEntry) continue;
        const drift = detectSubstantiveDeclarationDrift(
          getSourceWorkDeclaration(sw),
          getEntryDeclaration(activeEntry)
        );
        if (drift.length === 0) {
          if (sw.source_order !== null) {
            supersededOrderWorkPairs.add(`${sw.source_order}::${sw.work_id}`);
          } else {
            supersededUnnumberedWorkIds.add(sw.work_id);
          }
        }
      }
      const unresolvedOrphanedFulfilledByOrder = new Map<number, SourceWorkRow[]>();
      const unresolvedOrphanedUnnumberedByNormTitle = new Map<string, SourceWorkRow[]>();
      const unresolvedOrphanedUnnumberedByWorkId = new Map<number, SourceWorkRow[]>();
      for (const sw of sameSourceWorkByKey.values()) {
        if (!fulfilledSourceWorkIds.has(sw.id)) continue;
        if (activeEntryByKey.has(sw.source_work_id)) continue;
        if (sw.source_order !== null) {
          if (supersededOrderWorkPairs.has(`${sw.source_order}::${sw.work_id}`)) continue;
          let list = unresolvedOrphanedFulfilledByOrder.get(sw.source_order);
          if (!list) {
            list = [];
            unresolvedOrphanedFulfilledByOrder.set(sw.source_order, list);
          }
          list.push(sw);
        } else {
          if (supersededUnnumberedWorkIds.has(sw.work_id)) continue;
          const swDecl = getSourceWorkDeclaration(sw);
          if (swDecl.normalizedTitle) {
            let byTitle = unresolvedOrphanedUnnumberedByNormTitle.get(swDecl.normalizedTitle);
            if (!byTitle) {
              byTitle = [];
              unresolvedOrphanedUnnumberedByNormTitle.set(swDecl.normalizedTitle, byTitle);
            }
            byTitle.push(sw);
          }
          let byWork = unresolvedOrphanedUnnumberedByWorkId.get(sw.work_id);
          if (!byWork) {
            byWork = [];
            unresolvedOrphanedUnnumberedByWorkId.set(sw.work_id, byWork);
          }
          byWork.push(sw);
        }
      }

      let confirmedSatisfiedCount = 0;
      let likelyOwnedDeclarationChangedCount = 0;
      let likelyOwnedOtherSourceOnlyCount = 0;
      let likelyOwnedAmbiguousCount = 0;
      let netMissingCount = 0;
      const netMissingEntryIds: number[] = [];
      const netMissingCandidates: CrossSiteNetMissingCandidate[] = [];
      const netMissingOrders: Array<number | null> = [];
      let ignoredCount = 0;
      let hwmIgnoredCount = 0;
      let maxPass1HwmOrder: number | null = null;
      const recordPass1HwmOrder = (ord: number | null) => {
        if (localWorkCount <= 0 || ord === null || ord > outlierCap) return;
        if (maxPass1HwmOrder === null || ord > maxPass1HwmOrder) {
          maxPass1HwmOrder = ord;
        }
      };
      const pendingExactDecisions: PendingExactDecision[] = [];
      const detailDecisionsByIdx: Array<PendingDetailDecision | null> | undefined = options.includeBuckets
        ? new Array<PendingDetailDecision | null>(entries.length).fill(null)
        : undefined;
      const occupiedByConfirmedOrTier0 = new Set<number>();
      const occupiedForTier6 = new Set<number>();

      interface UnresolvedEntryState {
        idx: number;
        entry: SnapshotEntryRow;
        entryProfile: NormalizedTitleProfile;
        entryMedia: EffectiveMediaCounts;
        fallbackSourceOnlyWorks: IndexedAuthoritativeWork[];
        resolved: boolean;
      }
      const unresolvedEntries: UnresolvedEntryState[] = [];

      const recordAmbiguousLocal = (
        idx: number,
        entry: SnapshotEntryRow,
        entryMedia: EffectiveMediaCounts,
        fallbackMedia: ParsedMediaTail | null,
        reason: string,
        matchedWorks: IndexedAuthoritativeWork[]
      ) => {
        // §5.2 [P1-R2-2]: If an unnumbered entry (source_order === null) recalled via Tier 1..6 matches
        // any local Work carrying an orphaned fulfilled unnumbered source_work with substantive drift,
        // promote it to declaration_changed (with declarationFingerprint) so confirmLegacyLocalCoverageBatch
        // stays 100% symmetric and never deadlocks with 409 DECLARATION_CONFIRMATION_REQUIRED.
        if (entry.source_order === null && unresolvedOrphanedUnnumberedByWorkId.size > 0) {
          const currDecl = getEntryDeclaration(entry);
          const driftedOrphans: Array<{
            sw: SourceWorkRow;
            prevDecl: CanonicalDeclarationSnapshot;
            fields: UpstreamDeclarationChangedField[];
          }> = [];
          const seenSwIds = new Set<number>();
          for (const mw of matchedWorks) {
            for (const sw of unresolvedOrphanedUnnumberedByWorkId.get(mw.workId) ?? []) {
              if (seenSwIds.has(sw.id)) continue;
              seenSwIds.add(sw.id);
              const prevDecl = getSourceWorkDeclaration(sw);
              const fields = detectSubstantiveDeclarationDrift(prevDecl, currDecl);
              if (fields.length > 0) {
                driftedOrphans.push({ sw, prevDecl, fields });
              }
            }
          }
          if (driftedOrphans.length > 0) {
            const best =
              driftedOrphans.find((item) => item.prevDecl.normalizedTitle === currDecl.normalizedTitle) ??
              driftedOrphans[0]!;
            likelyOwnedDeclarationChangedCount += 1;
            for (const mw of matchedWorks) {
              occupiedByConfirmedOrTier0.add(mw.workId);
              occupiedForTier6.add(mw.workId);
            }
            for (const item of driftedOrphans) {
              occupiedByConfirmedOrTier0.add(item.sw.work_id);
              occupiedForTier6.add(item.sw.work_id);
            }
            if (detailDecisionsByIdx) {
              const prioritizedWorks: IndexedAuthoritativeWork[] = [];
              const seenWorkIds = new Set<number>();
              for (const item of driftedOrphans) {
                if (seenWorkIds.has(item.sw.work_id)) continue;
                const w = worksById.get(item.sw.work_id);
                if (w) {
                  seenWorkIds.add(item.sw.work_id);
                  prioritizedWorks.push(w);
                }
              }
              for (const mw of matchedWorks) {
                if (seenWorkIds.has(mw.workId)) continue;
                seenWorkIds.add(mw.workId);
                prioritizedWorks.push(mw);
              }
              const limited = prioritizedWorks.slice(0, 10);
              for (const mw of limited) {
                if (mw.resolvablePostId !== null) postIdsNeedingMediaCheck.add(mw.resolvablePostId);
              }
              detailDecisionsByIdx[idx] = {
                kind: 'declaration_changed',
                entry,
                entryMedia: {
                  images: currDecl.declaredImages,
                  videos: currDecl.declaredVideos,
                  bytes: currDecl.declaredBytes
                },
                fallbackMedia,
                declarationFingerprint: currDecl.fingerprint,
                declarationChange: {
                  kind: 'unnumbered_key_shift',
                  previousSourceWorkId: best.sw.source_work_id,
                  previousWorkId: best.sw.work_id,
                  previous: toDeclarationSnapshotView(best.prevDecl),
                  current: toDeclarationSnapshotView(currDecl),
                  changedFields: best.fields
                },
                matchedWorks: limited
              };
            }
            return;
          }
        }

        likelyOwnedAmbiguousCount += 1;
        for (const mw of matchedWorks) {
          occupiedForTier6.add(mw.workId);
        }
        if (matchedWorks.length === 1) {
          const sole = matchedWorks[0]!;
          const corroborated =
            workIsMediaCorroborated(entryMedia, sole, 'standard') ||
            isBytesWithinTolerance(entryMedia.bytes ?? null, sole.localMedia.bytes ?? null, 0.06);
          if (corroborated) {
            recordPass1HwmOrder(entry.source_order);
          }
        }
        if (detailDecisionsByIdx) {
          const prioritized =
            matchedWorks.length > 1
              ? [...matchedWorks].sort((a, b) => {
                  const ma =
                    Number(workIsMediaCorroborated(entryMedia, a, 'standard')) * 2 +
                    Number(isBytesWithinTolerance(entryMedia.bytes ?? null, a.localMedia.bytes ?? null, 0.06));
                  const mb =
                    Number(workIsMediaCorroborated(entryMedia, b, 'standard')) * 2 +
                    Number(isBytesWithinTolerance(entryMedia.bytes ?? null, b.localMedia.bytes ?? null, 0.06));
                  if (mb !== ma) return mb - ma;
                  return a.workId - b.workId;
                })
              : matchedWorks;
          const limited = prioritized.slice(0, 10);
          for (const mw of limited) {
            if (mw.resolvablePostId !== null) postIdsNeedingMediaCheck.add(mw.resolvablePostId);
          }
          detailDecisionsByIdx[idx] = {
            kind: 'ambiguous_local',
            entry,
            entryMedia,
            fallbackMedia,
            reason,
            matchedWorks: limited
          };
        }
      };

      // Phase A: Confirmed, Revoked, Tier 0 (100% invariant), and Tier 1..4
      for (let idx = 0; idx < entries.length; idx += 1) {
        const entry = entries[idx]!;
        const parsedTitle = parsedEntryTitles[idx]!;

        const existingSw = sameSourceWorkByKey.get(entry.entry_key);
        if (existingSw && fulfilledSourceWorkIds.has(existingSw.id)) {
          const prevDecl = getSourceWorkDeclaration(existingSw);
          const currDecl = getEntryDeclaration(entry);
          const changedFields = detectSubstantiveDeclarationDrift(prevDecl, currDecl);
          if (changedFields.length === 0) {
            confirmedSatisfiedCount += 1;
            recordPass1HwmOrder(entry.source_order);
            occupiedByConfirmedOrTier0.add(existingSw.work_id);
            occupiedForTier6.add(existingSw.work_id);
            if (detailDecisionsByIdx) {
              const fallbackMedia =
                entry.declared_images === null && entry.declared_videos === null && entry.declared_bytes === null
                  ? stripRuntimeTitleNoise(entry.clean_title).fallbackMedia
                  : null;
              detailDecisionsByIdx[idx] = { kind: 'confirmed', entry, fallbackMedia };
            }
            continue;
          }

          // §5.2: Substantive source declaration drift on a previously signed-off entry ->
          // NEVER remain confirmed_satisfied, NEVER feed HWM, NEVER auto-confirm; route to manual review.
          likelyOwnedDeclarationChangedCount += 1;
          occupiedByConfirmedOrTier0.add(existingSw.work_id);
          occupiedForTier6.add(existingSw.work_id);
          if (detailDecisionsByIdx) {
            const fallbackMedia =
              entry.declared_images === null && entry.declared_videos === null && entry.declared_bytes === null
                ? stripRuntimeTitleNoise(entry.clean_title).fallbackMedia
                : null;
            const entryMedia: EffectiveMediaCounts = {
              images: currDecl.declaredImages,
              videos: currDecl.declaredVideos,
              bytes: currDecl.declaredBytes
            };
            const existingWork = worksById.get(existingSw.work_id);
            const matchedWorks = existingWork ? [existingWork] : [];
            if (existingWork && existingWork.resolvablePostId !== null) {
              postIdsNeedingMediaCheck.add(existingWork.resolvablePostId);
            }
            detailDecisionsByIdx[idx] = {
              kind: 'declaration_changed',
              entry,
              entryMedia,
              fallbackMedia,
              declarationFingerprint: currDecl.fingerprint,
              declarationChange: {
                kind: 'same_key_drift',
                previousSourceWorkId: existingSw.source_work_id,
                previousWorkId: existingSw.work_id,
                previous: toDeclarationSnapshotView(prevDecl),
                current: toDeclarationSnapshotView(currDecl),
                changedFields
              },
              matchedWorks
            };
          }
          continue;
        }

        const binding = bindingByKey?.get(entry.entry_key);
        if (binding?.state === 'revoked') {
          likelyOwnedAmbiguousCount += 1;
          if (detailDecisionsByIdx) {
            const fallbackMedia =
              entry.declared_images === null && entry.declared_videos === null && entry.declared_bytes === null
                ? stripRuntimeTitleNoise(entry.clean_title).fallbackMedia
                : null;
            detailDecisionsByIdx[idx] = { kind: 'revoked_binding', entry, fallbackMedia };
          }
          continue;
        }

        // §5.2 [P1-R2-1]: Inactive (is_active=0) source_work that STILL satisfies an active fulfillment
        // and has drifted relative to the current upstream declaration -> emit source_declaration_changed
        // + declarationFingerprint in exact symmetry with confirmLegacyLocalCoverageBatch.
        const inactiveFulfilledSw = !existingSw ? inactiveFulfilledSameSourceByKey.get(entry.entry_key) : undefined;
        if (inactiveFulfilledSw) {
          const prevDecl = getSourceWorkDeclaration(inactiveFulfilledSw);
          const currDecl = getEntryDeclaration(entry);
          const changedFields = detectSubstantiveDeclarationDrift(prevDecl, currDecl);
          if (changedFields.length > 0) {
            likelyOwnedDeclarationChangedCount += 1;
            occupiedByConfirmedOrTier0.add(inactiveFulfilledSw.work_id);
            occupiedForTier6.add(inactiveFulfilledSw.work_id);
            if (detailDecisionsByIdx) {
              const fallbackMedia =
                entry.declared_images === null && entry.declared_videos === null && entry.declared_bytes === null
                  ? stripRuntimeTitleNoise(entry.clean_title).fallbackMedia
                  : null;
              const entryMedia: EffectiveMediaCounts = {
                images: currDecl.declaredImages,
                videos: currDecl.declaredVideos,
                bytes: currDecl.declaredBytes
              };
              const existingWork = worksById.get(inactiveFulfilledSw.work_id);
              const matchedWorks = existingWork ? [existingWork] : [];
              if (existingWork && existingWork.resolvablePostId !== null) {
                postIdsNeedingMediaCheck.add(existingWork.resolvablePostId);
              }
              detailDecisionsByIdx[idx] = {
                kind: 'declaration_changed',
                entry,
                entryMedia,
                fallbackMedia,
                declarationFingerprint: currDecl.fingerprint,
                declarationChange: {
                  kind: 'same_key_drift',
                  previousSourceWorkId: inactiveFulfilledSw.source_work_id,
                  previousWorkId: inactiveFulfilledSw.work_id,
                  previous: toDeclarationSnapshotView(prevDecl),
                  current: toDeclarationSnapshotView(currDecl),
                  changedFields
                },
                matchedWorks
              };
            }
            continue;
          }
        }

        // §5.2 Scenario 2: Order-collision key shift (e.g. ord:263 -> ord:263#c:<hA>/<hB>) while old fulfilled
        // source_work on the same source_order is orphaned and not yet superseded -> require manual review.
        const orphanedFulfilled =
          entry.source_order !== null ? unresolvedOrphanedFulfilledByOrder.get(entry.source_order) : undefined;
        if (orphanedFulfilled && orphanedFulfilled.length > 0) {
          const currDecl = getEntryDeclaration(entry);
          const bestPrevSw =
            orphanedFulfilled.find((sw) => getSourceWorkDeclaration(sw).normalizedTitle === currDecl.normalizedTitle) ??
            orphanedFulfilled[0]!;
          const prevDecl = getSourceWorkDeclaration(bestPrevSw);
          const changedFields = detectSubstantiveDeclarationDrift(prevDecl, currDecl, { entryKeyChanged: true });
          likelyOwnedDeclarationChangedCount += 1;
          for (const sw of orphanedFulfilled) {
            occupiedByConfirmedOrTier0.add(sw.work_id);
            occupiedForTier6.add(sw.work_id);
          }
          if (detailDecisionsByIdx) {
            const fallbackMedia =
              entry.declared_images === null && entry.declared_videos === null && entry.declared_bytes === null
                ? stripRuntimeTitleNoise(entry.clean_title).fallbackMedia
                : null;
            const entryMedia: EffectiveMediaCounts = {
              images: currDecl.declaredImages,
              videos: currDecl.declaredVideos,
              bytes: currDecl.declaredBytes
            };
            const matchedWorks: IndexedAuthoritativeWork[] = [];
            const seenWorkIds = new Set<number>();
            for (const sw of orphanedFulfilled) {
              if (seenWorkIds.has(sw.work_id)) continue;
              const w = worksById.get(sw.work_id);
              if (w) {
                seenWorkIds.add(sw.work_id);
                matchedWorks.push(w);
                if (w.resolvablePostId !== null) {
                  postIdsNeedingMediaCheck.add(w.resolvablePostId);
                }
              }
            }
            detailDecisionsByIdx[idx] = {
              kind: 'declaration_changed',
              entry,
              entryMedia,
              fallbackMedia,
              declarationFingerprint: currDecl.fingerprint,
              declarationChange: {
                kind: 'order_collision_key_shift',
                previousSourceWorkId: bestPrevSw.source_work_id,
                previousWorkId: bestPrevSw.work_id,
                previous: toDeclarationSnapshotView(prevDecl),
                current: toDeclarationSnapshotView(currDecl),
                changedFields
              },
              matchedWorks
            };
          }
          continue;
        }

        // §5.2 [P1-5]: Unnumbered entry key shift (unnum:<oldHash> -> unnum:<newHash>) when a
        // previously fulfilled unnumbered source_work is orphaned and substantively changed (e.g.
        // media count/bytes expanded) — route to source_declaration_changed instead of Tier 0 auto-confirm.
        if (
          entry.source_order === null &&
          (unresolvedOrphanedUnnumberedByNormTitle.size > 0 || unresolvedOrphanedUnnumberedByWorkId.size > 0)
        ) {
          const currDecl = getEntryDeclaration(entry);
          const candidateOrphans = new Map<number, SourceWorkRow>();
          if (currDecl.normalizedTitle) {
            for (const sw of unresolvedOrphanedUnnumberedByNormTitle.get(currDecl.normalizedTitle) ?? []) {
              candidateOrphans.set(sw.id, sw);
            }
          }
          if (parsedTitle.exactKey) {
            for (const w of worksByExactKey.get(parsedTitle.exactKey) ?? []) {
              for (const sw of unresolvedOrphanedUnnumberedByWorkId.get(w.workId) ?? []) {
                candidateOrphans.set(sw.id, sw);
              }
            }
          }
          const driftedOrphans: Array<{ sw: SourceWorkRow; prevDecl: CanonicalDeclarationSnapshot; fields: UpstreamDeclarationChangedField[] }> = [];
          for (const sw of candidateOrphans.values()) {
            const prevDecl = getSourceWorkDeclaration(sw);
            const fields = detectSubstantiveDeclarationDrift(prevDecl, currDecl);
            if (fields.length > 0) {
              driftedOrphans.push({ sw, prevDecl, fields });
            }
          }
          if (driftedOrphans.length > 0) {
            const best =
              driftedOrphans.find((item) => item.prevDecl.normalizedTitle === currDecl.normalizedTitle) ??
              driftedOrphans[0]!;
            likelyOwnedDeclarationChangedCount += 1;
            for (const item of driftedOrphans) {
              occupiedByConfirmedOrTier0.add(item.sw.work_id);
              occupiedForTier6.add(item.sw.work_id);
            }
            if (detailDecisionsByIdx) {
              const fallbackMedia =
                entry.declared_images === null && entry.declared_videos === null && entry.declared_bytes === null
                  ? stripRuntimeTitleNoise(entry.clean_title).fallbackMedia
                  : null;
              const entryMedia: EffectiveMediaCounts = {
                images: currDecl.declaredImages,
                videos: currDecl.declaredVideos,
                bytes: currDecl.declaredBytes
              };
              const matchedWorks: IndexedAuthoritativeWork[] = [];
              const seenWorkIds = new Set<number>();
              for (const item of driftedOrphans) {
                if (seenWorkIds.has(item.sw.work_id)) continue;
                const w = worksById.get(item.sw.work_id);
                if (w) {
                  seenWorkIds.add(item.sw.work_id);
                  matchedWorks.push(w);
                  if (w.resolvablePostId !== null) {
                    postIdsNeedingMediaCheck.add(w.resolvablePostId);
                  }
                }
              }
              detailDecisionsByIdx[idx] = {
                kind: 'declaration_changed',
                entry,
                entryMedia,
                fallbackMedia,
                declarationFingerprint: currDecl.fingerprint,
                declarationChange: {
                  kind: 'unnumbered_key_shift',
                  previousSourceWorkId: best.sw.source_work_id,
                  previousWorkId: best.sw.work_id,
                  previous: toDeclarationSnapshotView(best.prevDecl),
                  current: toDeclarationSnapshotView(currDecl),
                  changedFields: best.fields
                },
                matchedWorks
              };
            }
            continue;
          }
        }

        const entryProfile = buildNormalizedTitleProfile(entry.clean_title, creatorMatcher, {
          sourceOrderLabel: entry.source_order_label
        });
        const exactMatches = parsedTitle.exactKey ? (worksByExactKey.get(parsedTitle.exactKey) ?? []) : [];
        const rawExactLocalWorks = exactMatches.filter((w) => w.locals.length > 0);
        // Apply intrinsic work discriminators (VOL.<n>, date, part/version) BEFORE Tier 0 so a new
        // volume/part/date sharing the stripped title (e.g. VOL.02 vs VOL.01) is never auto-confirmed.
        const exactLocalWorks = rawExactLocalWorks.filter(
          (w) =>
            !workHasVolConflict(entryProfile, w, { strictAsymmetricNonFirst: true }) &&
            !workHasDateConflict(entryProfile, w) &&
            !workHasPartVersionConflict(entryProfile, w, false)
        );
        const exactSourceOnlyWorks = exactMatches.filter(
          (w) =>
            w.locals.length === 0 &&
            w.otherSources.length > 0 &&
            !workHasVolConflict(entryProfile, w) &&
            !workHasDateConflict(entryProfile, w) &&
            !workHasPartVersionConflict(entryProfile, w, false)
        );
        const upstreamTitleUnique = !parsedTitle.exactKey || (entryExactKeyCounts.get(parsedTitle.exactKey) ?? 0) === 1;

        // Tier 0 (exact_local): SOLE path permitted to set canOneClickConfirm=true
        if (exactLocalWorks.length === 1 && upstreamTitleUnique) {
          const w = exactLocalWorks[0]!;
          occupiedByConfirmedOrTier0.add(w.workId);
          occupiedForTier6.add(w.workId);
          const needsMedia =
            w.resolvablePostId !== null &&
            (options.includeBuckets || (!w.isBlocked && w.chosenLocal !== undefined && !w.hasActiveSiblingDownload));
          if (needsMedia && w.resolvablePostId !== null) {
            postIdsNeedingMediaCheck.add(w.resolvablePostId);
          }
          const fallbackMedia =
            options.includeBuckets &&
            entry.declared_images === null &&
            entry.declared_videos === null &&
            entry.declared_bytes === null
              ? stripRuntimeTitleNoise(entry.clean_title).fallbackMedia
              : null;
          const entryMedia: EffectiveMediaCounts = {
            images: entry.declared_images ?? fallbackMedia?.declaredImages ?? null,
            videos: entry.declared_videos ?? fallbackMedia?.declaredVideos ?? null,
            bytes: entry.declared_bytes ?? fallbackMedia?.declaredBytes ?? null
          };
          const pending: PendingExactDecision = {
            kind: 'exact_local',
            entry,
            entryMedia,
            fallbackMedia,
            work: w,
            isBlocked: w.isBlocked
          };
          pendingExactDecisions.push(pending);
          if (detailDecisionsByIdx) detailDecisionsByIdx[idx] = pending;
          continue;
        }

        const entryMedia: EffectiveMediaCounts = {
          images: entry.declared_images ?? entryProfile.fallbackMedia?.declaredImages ?? null,
          videos: entry.declared_videos ?? entryProfile.fallbackMedia?.declaredVideos ?? null,
          bytes: entry.declared_bytes ?? entryProfile.fallbackMedia?.declaredBytes ?? null
        };

        // Progressive v2 Loose Recall (Tier 1..4): ALL strictly routed to ambiguous_local (canOneClickConfirm=false)
        let variantLocalWorks: IndexedAuthoritativeWork[] = [];
        let variantSourceOnlyWorks: IndexedAuthoritativeWork[] = [];
        let variantReason = '命中本地标题变体候选（大小写/符号差异），需人工核对';

        if (exactLocalWorks.length === 0) {
          // Tier 1: PR #39 stripped/candidateKey + v2 normalized_exact (filtered by Hard Date & Part/Version Vetoes)
          const tier1Set = new Set<IndexedAuthoritativeWork>();
          let matchedByCandidateKey = false;
          let matchedByNormalizedV2 = false;

          const addTier1Candidate = (
            w: IndexedAuthoritativeWork,
            origin: 'stripped' | 'candidate' | 'normalized_exact'
          ) => {
            if (workHasVolConflict(entryProfile, w)) return;
            if (workHasDateConflict(entryProfile, w)) return;
            if (workHasPartVersionConflict(entryProfile, w, false)) return;
            if (!tier1Set.has(w)) {
              if (origin === 'candidate') matchedByCandidateKey = true;
              if (origin === 'normalized_exact') matchedByNormalizedV2 = true;
              tier1Set.add(w);
            }
          };

          const entryStrippedKey = strippedKeyOf(parsedTitle.exactKey);
          if (entryStrippedKey) {
            for (const w of worksByStrippedKey.get(entryStrippedKey) ?? []) {
              addTier1Candidate(w, 'stripped');
            }
          }
          if (parsedTitle.candidateKey && parsedTitle.candidateKey.length >= 2) {
            for (const w of worksByCandidateKey.get(parsedTitle.candidateKey) ?? []) {
              addTier1Candidate(w, 'candidate');
            }
          }
          const entryEmbeddedTail = extractEmbeddedOrderTail(entry.clean_title);
          if (entryEmbeddedTail) {
            const ep = parseTitle(entryEmbeddedTail);
            if (ep.candidateKey && ep.candidateKey.length >= 2) {
              for (const w of worksByCandidateKey.get(ep.candidateKey) ?? []) {
                addTier1Candidate(w, 'candidate');
              }
            }
          }
          if (entryProfile.tier1Key.length >= 2) {
            for (const w of worksByTier1Key.get(entryProfile.tier1Key) ?? []) {
              addTier1Candidate(w, 'normalized_exact');
            }
          }

          const tier1List = [...tier1Set];
          const tier1Local = tier1List.filter((w) => w.locals.length > 0);
          const tier1SourceOnly =
            exactSourceOnlyWorks.length === 0
              ? tier1List.filter((w) => w.locals.length === 0 && w.otherSources.length > 0)
              : [];

          if (tier1Local.length > 0) {
            variantLocalWorks = tier1Local;
            variantReason = matchedByNormalizedV2
              ? '命中规范化标题变体（年月/简繁/符号/尾标归一），请人工核对后按需确认归属'
              : matchedByCandidateKey
                ? '命中本地去前缀/去编号变体候选（非严格同名），请人工核对后按需点选归属'
                : '命中本地标题变体候选（大小写/符号差异），需人工核对';
          } else {
            // Tier 2: Same creator VOL.<n> anchor (filtered by Hard Date & Part/Version Vetoes)
            let tier2Local: IndexedAuthoritativeWork[] = [];
            let tier2SourceOnly: IndexedAuthoritativeWork[] = [];
            if (entryProfile.volNumber !== null) {
              const volCandidates = (worksByVolNumber.get(entryProfile.volNumber) ?? []).filter(
                (w) => !workHasDateConflict(entryProfile, w) && !workHasPartVersionConflict(entryProfile, w, true)
              );
              tier2Local = volCandidates.filter((w) => w.locals.length > 0);
              if (exactSourceOnlyWorks.length === 0 && tier1SourceOnly.length === 0) {
                tier2SourceOnly = volCandidates.filter((w) => w.locals.length === 0 && w.otherSources.length > 0);
              }
            }

            if (tier2Local.length > 0) {
              variantLocalWorks = tier2Local;
              variantReason = `命中同 VOL.${entryProfile.volNumber} 编号锚点候选，请人工核对后确认归属`;
            } else {
              // Tier 3: Quoted (『』/「」/《》) or date/bonus-stripped core exact match + (same-month OR standard media corroboration)
              const tier3Set = new Set<IndexedAuthoritativeWork>();
              for (const core of entryProfile.tier3Cores) {
                for (const w of worksByCoreKey.get(core) ?? []) {
                  if (w.locals.length === 0 || tier3Set.has(w)) continue;
                  if (workHasVolConflict(entryProfile, w)) continue;
                  if (workHasDateConflict(entryProfile, w)) continue;
                  if (workHasPartVersionConflict(entryProfile, w, true)) continue;
                  if (workHasSameMonth(entryProfile, w) || workIsMediaCorroborated(entryMedia, w, 'standard')) {
                    tier3Set.add(w);
                  }
                }
              }

              if (tier3Set.size > 0) {
                variantLocalWorks = [...tier3Set];
                variantReason = '命中书名号/去装饰核心标题且同月或媒体数印证候选，请人工核对后确认归属';
              } else if (
                (entryProfile.tier4Core.length >= 3 || entryProfile.tier3Cores.some((c) => c.length >= 3)) &&
                localWorksForTier4.length > 0 &&
                ((entryMedia.images !== null && entryMedia.images > 0) ||
                  (entryMedia.images === null && entryMedia.videos !== null && entryMedia.videos > 0))
              ) {
                // Tier 4: Pure-integer strict media count pruning BEFORE any string containment check!
                const entryTier4Keys = [
                  ...new Set([
                    ...(entryProfile.tier4Core.length >= 3 ? [entryProfile.tier4Core] : []),
                    ...entryProfile.tier3Cores.filter((c) => c.length >= 3)
                  ])
                ];
                const tier4Matches: IndexedAuthoritativeWork[] = [];
                for (const w of localWorksForTier4) {
                  if (!workIsMediaCorroborated(entryMedia, w, 'strict')) continue;
                  if (workHasVolConflict(entryProfile, w)) continue;
                  if (workHasDateConflict(entryProfile, w)) continue;
                  if (workHasPartVersionConflict(entryProfile, w, true)) continue;
                  const coreMatched = w.profiles.some(
                    (p) =>
                      p.tier4Core.length >= 3 &&
                      entryTier4Keys.some((ek) => matchesCorroboratedContainment(ek, p.tier4Core))
                  );
                  if (coreMatched) {
                    tier4Matches.push(w);
                    if (tier4Matches.length > 2) break;
                  }
                }
                if (tier4Matches.length >= 1 && tier4Matches.length <= 2) {
                  variantLocalWorks = tier4Matches;
                  variantReason = '命中标题包含且媒体数严格印证候选，请人工核对后确认归属';
                }
              }

              variantSourceOnlyWorks = tier1SourceOnly.length > 0 ? tier1SourceOnly : tier2SourceOnly;
            }
          }
        }

        if (exactLocalWorks.length > 1 || variantLocalWorks.length > 0 || (exactLocalWorks.length === 1 && !upstreamTitleUnique)) {
          const matchedWorks = exactLocalWorks.length > 0 ? exactLocalWorks : variantLocalWorks;
          const reason = !upstreamTitleUnique
            ? '上游目录内存在重复标题，需人工逐条核对归属'
            : exactLocalWorks.length > 1
              ? `命中 ${exactLocalWorks.length} 个同名本地候选作品，禁止自动猜测`
              : variantReason;
          recordAmbiguousLocal(idx, entry, entryMedia, entryProfile.fallbackMedia, reason, matchedWorks);
          continue;
        }

        unresolvedEntries.push({
          idx,
          entry,
          entryProfile,
          entryMedia,
          fallbackSourceOnlyWorks: exactSourceOnlyWorks.length > 0 ? exactSourceOnlyWorks : variantSourceOnlyWorks,
          resolved: false
        });
      }

      // Phase B (v2.2): Progressive high-precision recall (Tier 3B -> Tier 5 -> Tier 6)
      // Strictly runs ONLY on unresolved entries against unoccupied local works; 100% routed to ambiguous_local.
      if (unresolvedEntries.length > 0 && allLocalWorks.length > 0) {
        const eligibleLocalWorks = allLocalWorks.filter((w) => !occupiedByConfirmedOrTier0.has(w.workId));

        // Step B1: Tier 3B — High-specificity proper core (explicit book-bracket core or undated/same-YM proper core, cap <= 2)
        if (eligibleLocalWorks.length > 0) {
          for (const u of unresolvedEntries) {
            if (u.resolved) continue;
            if (u.entryProfile.quotedCores.length === 0 && u.entryProfile.plainCoreEntries.length === 0) continue;
            const tier3BMatches: IndexedAuthoritativeWork[] = [];
            for (const w of eligibleLocalWorks) {
              if (workHasVolConflict(u.entryProfile, w)) continue;
              if (workHasDateConflict(u.entryProfile, w)) continue;
              if (workHasPartVersionConflict(u.entryProfile, w, true)) continue;
              if (w.profiles.some((p) => matchesTier3BProfile(u.entryProfile, p))) {
                tier3BMatches.push(w);
                if (tier3BMatches.length > 2) break;
              }
            }
            if (tier3BMatches.length >= 1 && tier3BMatches.length <= 2) {
              u.resolved = true;
              recordAmbiguousLocal(
                u.idx,
                u.entry,
                u.entryMedia,
                u.entryProfile.fallbackMedia,
                '命中高特异性专有核心标题候选，请人工核对后确认归属',
                tier3BMatches
              );
            }
          }
        }

        // Step B2: Tier 5 — Hardened non-contiguous semantic token overlap + media/bytes/same-YM gate (cap <= 2)
        const eligibleLocalWorksWithChosen = eligibleLocalWorks.filter((w) => w.chosenLocal !== undefined);
        if (eligibleLocalWorksWithChosen.length > 0) {
          const getWorkTokens = (w: IndexedAuthoritativeWork): Tier5TokenProfile[] => {
            if (!w.tier5Tokens) {
              w.tier5Tokens = w.profiles.map((p) => buildTier5Tokens(p));
            }
            return w.tier5Tokens;
          };

          for (const u of unresolvedEntries) {
            if (u.resolved) continue;
            const hasEntryMedia =
              (u.entryMedia.images !== null && u.entryMedia.images > 0) ||
              (u.entryMedia.images === null && u.entryMedia.videos !== null && u.entryMedia.videos > 0);
            if (!hasEntryMedia) continue;

            let entryTokens: Tier5TokenProfile | null = null;
            const tier5Matches: IndexedAuthoritativeWork[] = [];
            for (const w of eligibleLocalWorksWithChosen) {
              // Pure-integer media & bytes gate FIRST before any tokenization or string comparison!
              if (!passesTier5MediaBytesGate(u.entryProfile.date, u.entryMedia, w.dates, w.localMedia)) continue;
              if (workHasVolConflict(u.entryProfile, w)) continue;
              if (workHasDateConflict(u.entryProfile, w)) continue;
              if (workHasPartVersionConflict(u.entryProfile, w, true)) continue;

              if (!entryTokens) {
                entryTokens = buildTier5Tokens(u.entryProfile);
              }
              const workTokens = getWorkTokens(w);
              if (workTokens.some((wt) => matchesTier5Tokens(entryTokens!, wt, u.entryMedia, w.localMedia))) {
                tier5Matches.push(w);
                if (tier5Matches.length > 2) break;
              }
            }

            if (tier5Matches.length >= 1 && tier5Matches.length <= 2) {
              u.resolved = true;
              recordAmbiguousLocal(
                u.idx,
                u.entry,
                u.entryMedia,
                u.entryProfile.fallbackMedia,
                '命中语义词元交集且媒体/体积印证候选，请人工核对后确认归属',
                tier5Matches
              );
            }
          }
        }

        // Step B3: Tier 6 — Ultra-strict 1:1 bijective exact media + bytes fingerprint (for untitled / cross-language sets)
        const TIER6_MIN_BYTES = 30 * 1024 * 1024;
        const tier6Works = allLocalWorks.filter(
          (w) => !occupiedForTier6.has(w.workId) && w.chosenLocal !== undefined && (w.localMedia.bytes ?? 0) >= TIER6_MIN_BYTES
        );
        const remainingForTier6 = unresolvedEntries.filter(
          (u) => !u.resolved && (u.entryMedia.bytes ?? 0) >= TIER6_MIN_BYTES
        );

        if (remainingForTier6.length > 0 && tier6Works.length > 0) {
          const worksByExactPV = new Map<string, IndexedAuthoritativeWork[]>();
          const worksByPureVideo = new Map<number, IndexedAuthoritativeWork[]>();
          for (const w of tier6Works) {
            const lp = w.localMedia.images ?? 0;
            const lv = w.localMedia.videos ?? 0;
            if (lp > 0) {
              addWorkToMap(worksByExactPV, `${lp}:${lv}`, w);
            }
            if (lp <= 2 && lv > 0) {
              addWorkToMap(worksByPureVideo, lv, w);
            }
          }

          const worksByEntryState = new Map<UnresolvedEntryState, IndexedAuthoritativeWork[]>();
          const entryStatesByWorkId = new Map<number, UnresolvedEntryState[]>();

          for (const u of remainingForTier6) {
            const upP = u.entryMedia.images;
            const upV = u.entryMedia.videos ?? 0;
            const upBytes = u.entryMedia.bytes!;
            const candidatePool =
              upP !== null && upP > 0
                ? worksByExactPV.get(`${upP}:${upV}`)
                : upV > 0
                  ? worksByPureVideo.get(upV)
                  : undefined;
            if (!candidatePool || candidatePool.length === 0) continue;

            const isUntitledEntry =
              u.entryProfile.quotedCores.length === 0 && u.entryProfile.plainCoreEntries.length === 0;
            for (const w of candidatePool) {
              if (!isExactMediaCountMatch(upP, u.entryMedia.videos, w.localMedia.images, w.localMedia.videos)) continue;
              if (workHasVolConflict(u.entryProfile, w)) continue;
              if (workHasDateConflict(u.entryProfile, w)) continue;
              if (workHasPartVersionConflict(u.entryProfile, w, !isUntitledEntry)) continue;
              const isMonthlySameYM =
                w.dates.some((d) => hasSameYearAndMonth(u.entryProfile.date, d)) && ((upP ?? 0) >= 30 || upV >= 1);
              const maxRelDiff = isMonthlySameYM ? 0.01 : 0.0025;
              if (!isBytesWithinTolerance(upBytes, w.localMedia.bytes, maxRelDiff)) continue;

              let wList = worksByEntryState.get(u);
              if (!wList) {
                wList = [];
                worksByEntryState.set(u, wList);
              }
              wList.push(w);

              let eList = entryStatesByWorkId.get(w.workId);
              if (!eList) {
                eList = [];
                entryStatesByWorkId.set(w.workId, eList);
              }
              eList.push(u);
            }
          }

          // Accept strictly 1:1 bijective pairs ONLY
          for (const [u, matchedWorks] of worksByEntryState.entries()) {
            if (matchedWorks.length !== 1) continue;
            const soleWork = matchedWorks[0]!;
            if ((entryStatesByWorkId.get(soleWork.workId)?.length ?? 0) !== 1) continue;
            u.resolved = true;
            recordAmbiguousLocal(
              u.idx,
              u.entry,
              u.entryMedia,
              u.entryProfile.fallbackMedia,
              '命中同博主精确媒体与体积指纹（跨站同包异名/无标题），请人工核对后确认归属',
              [soleWork]
            );
          }
        }
      }

      // Step B4: Finalize remaining unresolved entries (other_source_only / ignored / net_missing)
      for (const u of unresolvedEntries) {
        if (u.resolved) continue;
        if (u.fallbackSourceOnlyWorks.length > 0) {
          likelyOwnedOtherSourceOnlyCount += 1;
          if (detailDecisionsByIdx) {
            const limited = u.fallbackSourceOnlyWorks.slice(0, 5);
            for (const mw of limited) {
              if (mw.resolvablePostId !== null) postIdsNeedingMediaCheck.add(mw.resolvablePostId);
            }
            detailDecisionsByIdx[u.idx] = {
              kind: 'other_source_only',
              entry: u.entry,
              entryMedia: u.entryMedia,
              fallbackMedia: u.entryProfile.fallbackMedia,
              sourceNames: [...new Set(u.fallbackSourceOnlyWorks.flatMap((w) => w.otherSourceNames))],
              matchedSourceOnly: limited
            };
          }
          continue;
        }

        const ignoredMeta = parseIgnoredEntryMetadata(u.entry.metadata_json);
        if (ignoredMeta.ignoredAt) {
          ignoredCount += 1;
          if (ignoredMeta.ignoredReason?.startsWith(HWM_BACKLOG_REASON_PREFIX)) {
            hwmIgnoredCount += 1;
          }
          if (detailDecisionsByIdx) {
            detailDecisionsByIdx[u.idx] = {
              kind: 'ignored',
              entry: u.entry,
              fallbackMedia: u.entryProfile.fallbackMedia,
              ignoredAt: ignoredMeta.ignoredAt,
              ignoredReason: ignoredMeta.ignoredReason
            };
          }
          continue;
        }

        netMissingCount += 1;
        netMissingEntryIds.push(u.entry.id);
        netMissingCandidates.push(buildSummaryCandidate(sub, u.entry, u.entryProfile.fallbackMedia));
        netMissingOrders.push(u.entry.source_order);
        if (detailDecisionsByIdx) {
          detailDecisionsByIdx[u.idx] = {
            kind: 'net_missing',
            entry: u.entry,
            fallbackMedia: u.entryProfile.fallbackMedia
          };
        }
      }

      const detailDecisions = detailDecisionsByIdx
        ? detailDecisionsByIdx.filter((d): d is PendingDetailDecision => d !== null)
        : undefined;

      intermediates.push({
        sub,
        collectionUrl,
        localWorkCount,
        outlierCap,
        maxPass1HwmOrder,
        totalActiveEntries: entries.length,
        confirmedSatisfiedCount,
        likelyOwnedDeclarationChangedCount,
        likelyOwnedOtherSourceOnlyCount,
        likelyOwnedAmbiguousCount,
        netMissingCount,
        netMissingEntryIds,
        netMissingCandidates,
        netMissingOrders,
        ignoredCount,
        hwmIgnoredCount,
        pendingExactDecisions,
        detailDecisions
      });
    }

    // 13. Single batched PK-seek + CROSS JOIN hasMedia check over ONLY the post IDs that require verification.
    //     Aligned with PR #54's postHasActiveIndexedMediaSql so attachment-only, non-media, or all-media-trashed
    //     Posts never surface as canOneClickConfirm=true and never cause accept() HTTP 500 rollbacks.
    const liveMediaPostIds = new Set<number>();
    const postIdsToCheck = [...postIdsNeedingMediaCheck];
    for (const chunk of chunkArray(postIdsToCheck, SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT p.id
           FROM posts p
           JOIN folders pf ON pf.id = p.folder_id
           WHERE p.id IN (${ph})
             AND +p.is_deleted = 0
             AND p.deleted_at IS NULL
             AND +p.is_trashed = 0
             AND ${postHasActiveIndexedMediaSql('p', 'pf')}`
        )
        .all(...chunk) as Array<{ id: number }>;
      for (const r of rows) liveMediaPostIds.add(r.id);
    }

    const toCandidateView = (w: IndexedAuthoritativeWork, entryMedia: EffectiveMediaCounts): ReconciledLocalCandidate => {
      const hasLiveMedia = w.resolvablePostId !== null && liveMediaPostIds.has(w.resolvablePostId);
      const canAssignDirectly =
        !w.isBlocked &&
        w.chosenLocal !== undefined &&
        w.resolvablePostId !== null &&
        hasLiveMedia &&
        !w.hasActiveSiblingDownload;
      return {
        workId: w.workId,
        workTitle: w.displayTitle,
        localWorkId: w.chosenLocal?.id ?? null,
        folderName: w.chosenLocal?.folder_name ?? null,
        postId: w.chosenLocal?.post_id ?? null,
        resolvablePostId: w.resolvablePostId,
        hasLiveMedia,
        canAssignDirectly,
        localImageCount: w.chosenLocal ? w.chosenLocal.image_count : null,
        localVideoCount: w.chosenLocal ? w.chosenLocal.video_count : null,
        localTotalBytes: w.chosenLocal && w.chosenLocal.total_bytes > 0 ? w.chosenLocal.total_bytes : null,
        mediaCountCorroborated: workIsMediaCorroborated(entryMedia, w, 'standard'),
        mediaBytesCorroborated: isBytesWithinTolerance(entryMedia.bytes ?? null, w.localMedia.bytes ?? null, 0.06),
        legacyCostuanCoMigrationCount: w.legacySiblingCount,
        hasActiveSiblingDownload: w.hasActiveSiblingDownload,
        otherSourceNames: w.otherSourceNames
      };
    };

    const toBaseEntry = (
      entry: SnapshotEntryRow,
      collectionUrl: string | null,
      fallbackMedia: ParsedMediaTail | null
    ) => {
      const ignoredMeta = parseIgnoredEntryMetadata(entry.metadata_json);
      const staging = activeStagingByEntryId.get(entry.id);
      const unpack = activeUnpackByEntryId.get(entry.id);
      const mediaSummary = entry.media_summary ?? fallbackMedia?.mediaSummary ?? null;
      const declaredImages = entry.declared_images ?? fallbackMedia?.declaredImages ?? null;
      const declaredVideos = entry.declared_videos ?? fallbackMedia?.declaredVideos ?? null;
      const declaredBytes = entry.declared_bytes ?? fallbackMedia?.declaredBytes ?? null;
      return {
        entryId: entry.id,
        entryKey: entry.entry_key,
        sourceOrder: entry.source_order,
        sourceOrderLabel: entry.source_order_label,
        rawTitle: entry.raw_title,
        cleanTitle: entry.clean_title,
        mediaSummary,
        declaredImages,
        declaredVideos,
        declaredBytes,
        orderCollision: entry.order_collision === 1,
        firstSeenAt: entry.first_seen_at,
        lastSeenAt: entry.last_seen_at,
        ignoredAt: ignoredMeta.ignoredAt,
        ignoredReason: ignoredMeta.ignoredReason,
        collectionUrl,
        isUpstreamPlaceholder: isUpstreamMissingPlaceholder({
          cleanTitle: entry.clean_title,
          rawTitle: entry.raw_title,
          mediaSummary,
          declaredImages,
          declaredVideos,
          declaredBytes
        }),
        ...(staging
          ? {
              stagingTaskId: staging.taskId,
              stagingBatchId: staging.batchId,
              stagingStatus: staging.status
            }
          : {}),
        ...(unpack
          ? {
              unpackJobId: unpack.jobId,
              unpackStatus: unpack.status
            }
          : {})
      };
    };

    // Compute read-only cross-site peer matches across net_missing entries ONLY for multi-source creators.
    const peerMatchesByEntryId = new Map<number, UpstreamPeerEntryMatch[]>();
    if (options.includeBuckets && options.includePeerMatches) {
      const candidatesByCreator = new Map<number, CrossSiteNetMissingCandidate[]>();
      const canonicalNameByCreator = new Map<number, string>();
      for (const state of intermediates) {
        canonicalNameByCreator.set(state.sub.creator_id, state.sub.creator_name);
        if (state.netMissingCandidates.length === 0) continue;
        let arr = candidatesByCreator.get(state.sub.creator_id);
        if (!arr) {
          arr = [];
          candidatesByCreator.set(state.sub.creator_id, arr);
        }
        arr.push(...state.netMissingCandidates);
      }
      for (const [creatorId, creatorCandidates] of candidatesByCreator.entries()) {
        const distinctSources = new Set(creatorCandidates.map((c) => c.source));
        if (distinctSources.size < 2) continue;
        const creatorNames = [
          canonicalNameByCreator.get(creatorId) ?? '',
          ...(aliasesByCreatorId.get(creatorId) ?? [])
        ].filter(Boolean);
        const matched = computeCrossSiteNetMissingMatches(creatorCandidates, creatorNames);
        for (const [entryId, matches] of matched.peerMatchesByEntryId.entries()) {
          peerMatchesByEntryId.set(entryId, matches);
        }
      }
    }

    // Pass 2: Finalize counts (and detailed buckets when includeBuckets=true)
    for (const state of intermediates) {
      if (!requestedSubIds.has(state.sub.id)) {
        continue;
      }
      let likelyOwnedConfirmable = 0;
      let likelyOwnedAmbiguous = state.likelyOwnedAmbiguousCount;
      let totalLegacyCostuanCoMigrations = 0;
      let reliableHighWaterMark: number | null = state.localWorkCount > 0 ? state.maxPass1HwmOrder : null;

      for (const pending of state.pendingExactDecisions) {
        const w = pending.work;
        const hasLiveMedia = w.resolvablePostId !== null && liveMediaPostIds.has(w.resolvablePostId);
        const confirmable =
          !pending.isBlocked &&
          w.chosenLocal !== undefined &&
          w.resolvablePostId !== null &&
          hasLiveMedia &&
          !w.hasActiveSiblingDownload;
        if (confirmable) {
          likelyOwnedConfirmable += 1;
          totalLegacyCostuanCoMigrations += w.legacySiblingCount;
          if (
            state.localWorkCount > 0 &&
            pending.entry.source_order !== null &&
            pending.entry.source_order <= state.outlierCap &&
            (reliableHighWaterMark === null || pending.entry.source_order > reliableHighWaterMark)
          ) {
            reliableHighWaterMark = pending.entry.source_order;
          }
        } else {
          likelyOwnedAmbiguous += 1;
        }
      }

      let netMissingHistoricalCount = 0;
      let netMissingNewCount = 0;
      if (reliableHighWaterMark === null) {
        netMissingNewCount = state.netMissingCount;
      } else {
        for (const ord of state.netMissingOrders) {
          if (ord !== null && ord <= reliableHighWaterMark) {
            netMissingHistoricalCount += 1;
          } else {
            netMissingNewCount += 1;
          }
        }
      }

      const likelyOwnedUnacceptedTotal =
        likelyOwnedConfirmable +
        likelyOwnedAmbiguous +
        state.likelyOwnedDeclarationChangedCount +
        state.likelyOwnedOtherSourceOnlyCount;

      let buckets: CreatorReconciliationResult['buckets'] | undefined;
      if (options.includeBuckets && state.detailDecisions) {
        const netMissing: ReconciledUpstreamEntry[] = [];
        const likelyOwnedUnaccepted: ReconciledUpstreamEntry[] = [];
        const confirmedSatisfied: ReconciledUpstreamEntry[] = [];
        const ignored: ReconciledUpstreamEntry[] = [];

        for (const decision of state.detailDecisions) {
          const base = toBaseEntry(decision.entry, state.collectionUrl, decision.fallbackMedia);
          switch (decision.kind) {
            case 'confirmed':
              confirmedSatisfied.push({
                ...base,
                bucket: 'confirmed_satisfied',
                subKind: null,
                canOneClickConfirm: false,
                reason: '已签认并满足本地版本覆盖',
                recommendedLocalWorkId: null,
                legacyCostuanCoMigrationCount: 0,
                candidates: []
              });
              break;
            case 'declaration_changed':
              likelyOwnedUnaccepted.push({
                ...base,
                bucket: 'likely_owned_unaccepted',
                subKind: 'source_declaration_changed',
                canOneClickConfirm: false,
                reason: formatDeclarationChangeReason(decision.declarationChange),
                recommendedLocalWorkId: null,
                legacyCostuanCoMigrationCount: 0,
                candidates: decision.matchedWorks.map((mw) => toCandidateView(mw, decision.entryMedia)),
                declarationFingerprint: decision.declarationFingerprint,
                declarationChange: decision.declarationChange
              });
              break;
            case 'revoked_binding':
              likelyOwnedUnaccepted.push({
                ...base,
                bucket: 'likely_owned_unaccepted',
                subKind: 'ambiguous_local_candidate',
                canOneClickConfirm: false,
                reason: '此前来源绑定已撤销，需人工核对，禁止自动预选',
                recommendedLocalWorkId: null,
                legacyCostuanCoMigrationCount: 0,
                candidates: []
              });
              break;
            case 'exact_local': {
              const cand = toCandidateView(decision.work, decision.entryMedia);
              const confirmable =
                !decision.isBlocked &&
                cand.localWorkId !== null &&
                cand.resolvablePostId !== null &&
                cand.hasLiveMedia &&
                !cand.hasActiveSiblingDownload;
              likelyOwnedUnaccepted.push({
                ...base,
                bucket: 'likely_owned_unaccepted',
                subKind: confirmable ? 'local_exact_match' : 'ambiguous_local_candidate',
                canOneClickConfirm: confirmable,
                reason: confirmable
                  ? cand.legacyCostuanCoMigrationCount > 0
                    ? `精确命中本地已有作品；签认时将自动协同迁移 ${cand.legacyCostuanCoMigrationCount} 条既有来源旧覆盖（零回退）`
                    : '精确命中唯一在线本地作品，待一键签认覆盖'
                  : decision.isBlocked
                    ? '命中的本地作品存在排除/撤销或 local_only 策略，需人工确认'
                    : cand.hasActiveSiblingDownload
                      ? '同作品其他来源存在活动下载任务，暂不可签认'
                      : '命中本地同名作品，但缺少唯一主副本或可用媒体索引，需人工核查',
                recommendedLocalWorkId: confirmable ? cand.localWorkId : null,
                legacyCostuanCoMigrationCount: cand.legacyCostuanCoMigrationCount,
                candidates: [cand]
              });
              break;
            }
            case 'ambiguous_local':
              likelyOwnedUnaccepted.push({
                ...base,
                bucket: 'likely_owned_unaccepted',
                subKind: 'ambiguous_local_candidate',
                canOneClickConfirm: false,
                reason: decision.reason,
                recommendedLocalWorkId: null,
                legacyCostuanCoMigrationCount: 0,
                candidates: decision.matchedWorks.map((mw) => toCandidateView(mw, decision.entryMedia))
              });
              break;
            case 'other_source_only':
              likelyOwnedUnaccepted.push({
                ...base,
                bucket: 'likely_owned_unaccepted',
                subKind: 'other_source_only_match',
                canOneClickConfirm: false,
                reason: `已在其他来源（${decision.sourceNames.join(' / ')}）登记但尚未下载到本地；待任一站下载入库时统一绑定，避免重复建 Work`,
                recommendedLocalWorkId: null,
                legacyCostuanCoMigrationCount: 0,
                candidates: decision.matchedSourceOnly.map((mw) => toCandidateView(mw, decision.entryMedia))
              });
              break;
            case 'ignored':
              ignored.push({
                ...base,
                ignoredAt: decision.ignoredAt,
                ignoredReason: decision.ignoredReason,
                bucket: 'ignored',
                subKind: null,
                canOneClickConfirm: false,
                reason: decision.ignoredReason ?? '已忽略此条目，不计入净缺失红点',
                recommendedLocalWorkId: null,
                legacyCostuanCoMigrationCount: 0,
                candidates: []
              });
              break;
            case 'net_missing': {
              const peerMatches = peerMatchesByEntryId.get(base.entryId);
              const hasPeerMatches = Boolean(peerMatches && peerMatches.length > 0);
              netMissing.push({
                ...base,
                bucket: 'net_missing',
                subKind: null,
                canOneClickConfirm: false,
                reason: '本地与其他来源均未收录的新增待补作品',
                recommendedLocalWorkId: null,
                legacyCostuanCoMigrationCount: 0,
                candidates: [],
                ...(hasPeerMatches
                  ? {
                      peerMatches: peerMatches!.map((m) => ({ ...m })),
                      hasInFlightPeerStaging: peerMatches!.some(
                        (m) => m.stagingStatus !== null || Boolean(m.unpackStatus)
                      )
                    }
                  : {})
              });
              break;
            }
          }
        }
        buckets = { netMissing, likelyOwnedUnaccepted, confirmedSatisfied, ignored };
      }

      results.set(state.sub.id, {
        collectionUrl: state.collectionUrl,
        localWorkCount: state.localWorkCount,
        counts: {
          totalActiveEntries: state.totalActiveEntries,
          confirmedSatisfied: state.confirmedSatisfiedCount,
          likelyOwnedUnaccepted: likelyOwnedUnacceptedTotal,
          likelyOwnedConfirmable,
          likelyOwnedOtherSourceOnly: state.likelyOwnedOtherSourceOnlyCount,
          likelyOwnedAmbiguous,
          likelyOwnedDeclarationChanged: state.likelyOwnedDeclarationChangedCount,
          netMissing: state.netMissingCount,
          ignored: state.ignoredCount,
          totalLegacyCostuanCoMigrations,
          reliableHighWaterMark,
          netMissingNewCount,
          netMissingHistoricalCount,
          hwmIgnoredCount: state.hwmIgnoredCount
        },
        netMissingEntryIds: state.netMissingEntryIds,
        netMissingCandidates: state.netMissingCandidates,
        creatorNames: [state.sub.creator_name, ...(aliasesByCreatorId.get(state.sub.creator_id) ?? [])],
        ...(buckets ? { buckets } : {})
      });
    }

    return results;
  }

  getOverview(source?: string, ttlMs = DEFAULT_UPSTREAM_SUMMARY_CACHE_TTL_MS): UpstreamRadarOverviewItem[] {
    return this.getOverviewInternal(source, ttlMs).items;
  }

  private cloneOverviewPayload(payload: CachedOverviewPayload): CachedOverviewPayload {
    const clonedCreatorNames: Record<number, string[]> = {};
    for (const [key, names] of Object.entries(payload.creatorNamesByCreatorId)) {
      clonedCreatorNames[Number(key)] = [...names];
    }
    return {
      items: payload.items.map((item) => ({ ...item, counts: { ...item.counts } })),
      ownedNetMissingEntryIds: [...payload.ownedNetMissingEntryIds],
      netMissingCandidates: payload.netMissingCandidates.map((c) => ({ ...c })),
      creatorNamesByCreatorId: clonedCreatorNames
    };
  }

  private getOverviewInternal(
    source?: string,
    ttlMs = DEFAULT_UPSTREAM_SUMMARY_CACHE_TTL_MS
  ): CachedOverviewPayload {
    if (!tableExists(this.db, 'upstream_subscriptions')) {
      return { items: [], ownedNetMissingEntryIds: [], netMissingCandidates: [], creatorNamesByCreatorId: {} };
    }
    const filterSource = source ? this.requireAdapter(source).source : undefined;
    const cacheKey = filterSource ?? '*';
    const inTransaction = (this.db as DatabaseSync & { isTransaction?: boolean }).isTransaction !== false;
    const galleryStatsVersion = getGalleryStatisticsInvalidationVersion();
    const now = Date.now();

    if (inTransaction) {
      readCacheByDb.delete(this.db);
    } else if (ttlMs > 0) {
      const dbCache = readCacheByDb.get(this.db);
      const cached = dbCache?.overviewBySource.get(cacheKey);
      if (
        cached &&
        cached.radarWriteVersion === upstreamRadarWriteVersion &&
        cached.galleryStatsVersion === galleryStatsVersion &&
        now < cached.expiresAt
      ) {
        const markers = readSqliteChangeMarkers(this.db);
        if (markers.dataVersion === cached.dataVersion && markers.totalChanges === cached.totalChanges) {
          return this.cloneOverviewPayload(cached.value);
        }
      }
      // If unfiltered overview '*' is already warmly cached, filter in memory with zero SQL!
      if (filterSource && dbCache) {
        const allCached = dbCache.overviewBySource.get('*');
        if (
          allCached &&
          allCached.radarWriteVersion === upstreamRadarWriteVersion &&
          allCached.galleryStatsVersion === galleryStatsVersion &&
          now < allCached.expiresAt
        ) {
          const markers = readSqliteChangeMarkers(this.db);
          if (markers.dataVersion === allCached.dataVersion && markers.totalChanges === allCached.totalChanges) {
            const filteredItems = allCached.value.items
              .filter((item) => item.source === filterSource)
              .map((item) => ({ ...item, counts: { ...item.counts } }));
            const filteredCandidates = allCached.value.netMissingCandidates
              .filter((c) => c.source === filterSource)
              .map((c) => ({ ...c }));
            return {
              items: filteredItems,
              ownedNetMissingEntryIds: [],
              netMissingCandidates: filteredCandidates,
              creatorNamesByCreatorId: {}
            };
          }
        }
      }
    }

    const sources = this.listSources();
    const configBySource = new Map(sources.map((s) => [s.source, s]));
    const rows = (
      filterSource
        ? this.db
            .prepare(
              `SELECT s.*, c.canonical_name AS creator_name, c.preference
               FROM upstream_subscriptions s
               JOIN archive_catalog_creators c ON c.id = s.creator_id
               WHERE s.source=? AND s.is_active=1 AND c.is_active=1
               ORDER BY s.id`
            )
            .all(filterSource)
        : this.db
            .prepare(
              `SELECT s.*, c.canonical_name AS creator_name, c.preference
               FROM upstream_subscriptions s
               JOIN archive_catalog_creators c ON c.id = s.creator_id
               WHERE s.is_active=1 AND c.is_active=1
               ORDER BY s.id`
            )
            .all()
    ) as unknown as SubscriptionRow[];

    const activeSubs = rows.filter((sub) => Boolean(getUpstreamAdapter(sub.source)));
    const batchResults = this.reconcileSubscriptionsBatch(activeSubs, configBySource, { includeBuckets: false });
    const payload = this.buildOverviewPayload(activeSubs, batchResults);

    if (!inTransaction && ttlMs > 0) {
      const markers = readSqliteChangeMarkers(this.db);
      const dbCache = getOrCreateDbReadCache(this.db);
      dbCache.overviewBySource.set(cacheKey, {
        radarWriteVersion: upstreamRadarWriteVersion,
        galleryStatsVersion,
        dataVersion: markers.dataVersion,
        totalChanges: markers.totalChanges,
        expiresAt: now + ttlMs,
        value: this.cloneOverviewPayload(payload)
      });
      if (filterSource && !this.hasOtherSourceActiveSubscriptions(filterSource)) {
        dbCache.overviewBySource.set('*', {
          radarWriteVersion: upstreamRadarWriteVersion,
          galleryStatsVersion,
          dataVersion: markers.dataVersion,
          totalChanges: markers.totalChanges,
          expiresAt: now + ttlMs,
          value: this.cloneOverviewPayload(payload)
        });
      }
    }

    return payload;
  }

  private hasOtherSourceActiveSubscriptions(excludeSource: string): boolean {
    if (!tableExists(this.db, 'upstream_subscriptions')) return false;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM upstream_subscriptions s
         JOIN archive_catalog_creators c ON c.id = s.creator_id
         WHERE s.source <> ? AND s.is_active = 1 AND c.is_active = 1`
      )
      .get(excludeSource) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0) > 0;
  }

  private buildOverviewPayload(
    activeSubs: readonly SubscriptionRow[],
    batchResults: Map<
      number,
      {
        collectionUrl: string | null;
        localWorkCount: number;
        counts: CreatorReconciliationResult['counts'];
        netMissingEntryIds: number[];
        netMissingCandidates: CrossSiteNetMissingCandidate[];
        creatorNames: string[];
        buckets?: CreatorReconciliationResult['buckets'];
      }
    >
  ): CachedOverviewPayload {
    const ownedNetMissingEntryIds: number[] = [];
    const netMissingCandidates: CrossSiteNetMissingCandidate[] = [];
    const creatorNamesByCreatorId: Record<number, string[]> = {};
    const items: UpstreamRadarOverviewItem[] = activeSubs.map((sub) => {
      const reconciled = batchResults.get(sub.id)!;
      const trackingGroup = reconciled.localWorkCount > 0 ? 'owned' : 'roster_only';
      if (!creatorNamesByCreatorId[sub.creator_id]) {
        creatorNamesByCreatorId[sub.creator_id] = [...reconciled.creatorNames];
      }
      if (reconciled.netMissingCandidates.length > 0) {
        for (const cand of reconciled.netMissingCandidates) {
          netMissingCandidates.push(cand);
        }
      }
      if (trackingGroup === 'owned' && reconciled.netMissingEntryIds.length > 0) {
        for (const entryId of reconciled.netMissingEntryIds) {
          ownedNetMissingEntryIds.push(entryId);
        }
      }
      return {
        subscriptionId: sub.id,
        source: sub.source,
        creatorId: sub.creator_id,
        creatorName: sub.creator_name,
        preference: sub.preference,
        localWorkCount: reconciled.localWorkCount,
        trackingGroup,
        sourceCollectionId: sub.source_collection_id,
        wpPostId: sub.wp_post_id,
        collectionTitle: sub.collection_title,
        declaredWorkCount: sub.declared_work_count,
        collectionUrl: reconciled.collectionUrl,
        lastModifiedGmt: sub.last_modified_gmt,
        lastUpdateNote: sub.last_update_note,
        lastSyncedAt: sub.last_synced_at,
        circuitBreakerTripped: sub.circuit_breaker_tripped === 1,
        circuitBreakerReason: sub.circuit_breaker_reason,
        counts: reconciled.counts
      };
    });

    // Sort: owned creators first, then newest upstream modification time descending, then netMissing, circuit open, liked, name
    items.sort((a, b) => {
      const groupA = a.trackingGroup === 'owned' ? 0 : 1;
      const groupB = b.trackingGroup === 'owned' ? 0 : 1;
      if (groupA !== groupB) return groupA - groupB;
      if (a.lastModifiedGmt && b.lastModifiedGmt && a.lastModifiedGmt !== b.lastModifiedGmt) {
        return compareGmtTimestamps(b.lastModifiedGmt, a.lastModifiedGmt);
      }
      if (a.lastModifiedGmt && !b.lastModifiedGmt) return -1;
      if (!a.lastModifiedGmt && b.lastModifiedGmt) return 1;
      if (b.counts.netMissing !== a.counts.netMissing) return b.counts.netMissing - a.counts.netMissing;
      if (Number(b.circuitBreakerTripped) !== Number(a.circuitBreakerTripped)) {
        return Number(b.circuitBreakerTripped) - Number(a.circuitBreakerTripped);
      }
      const prefRank = (p: string | null) => (p === 'liked' ? 0 : p === 'kept' ? 1 : 2);
      if (prefRank(a.preference) !== prefRank(b.preference)) return prefRank(a.preference) - prefRank(b.preference);
      return a.creatorName.localeCompare(b.creatorName, 'zh-Hans-CN');
    });

    return { items, ownedNetMissingEntryIds, netMissingCandidates, creatorNamesByCreatorId };
  }

  private loadScheduledStagingTaskMap(): Map<number, { batchId: string; status: string }> {
    const occupied = loadOccupiedStagingTasksByEntryId(this.db);
    const map = new Map<number, { batchId: string; status: string }>();
    for (const [entryId, info] of occupied.entries()) {
      map.set(entryId, { batchId: info.batchId, status: info.status });
    }
    return map;
  }

  private buildBasePendingFeedCreators(
    subs: readonly SubscriptionRow[],
    batchResults: Map<
      number,
      {
        collectionUrl: string | null;
        localWorkCount: number;
        counts: CreatorReconciliationResult['counts'];
        netMissingEntryIds: number[];
        buckets?: CreatorReconciliationResult['buckets'];
      }
    >,
    scheduledTaskByEntryId: ReadonlyMap<number, { batchId: string; status: string }>
  ): UpstreamPendingFeedCreatorGroup[] {
    const creators: UpstreamPendingFeedCreatorGroup[] = [];
    for (const sub of subs) {
      const reconciled = batchResults.get(sub.id);
      if (!reconciled || reconciled.localWorkCount <= 0 || reconciled.counts.netMissing === 0) continue;
      const netMissing = reconciled.buckets?.netMissing ?? [];
      if (netMissing.length === 0) continue;

      const hwm = reconciled.counts.reliableHighWaterMark;
      let unscheduledNetMissing = 0;
      let newNetMissingCount = 0;
      let historicalNetMissingCount = 0;

      const orderCounts = new Map<number, number>();
      if (reconciled.buckets) {
        const allSubEntries = [
          ...reconciled.buckets.confirmedSatisfied,
          ...reconciled.buckets.likelyOwnedUnaccepted,
          ...reconciled.buckets.netMissing,
          ...reconciled.buckets.ignored
        ];
        for (const e of allSubEntries) {
          if (e.sourceOrder !== null && Number.isFinite(e.sourceOrder)) {
            orderCounts.set(e.sourceOrder, (orderCounts.get(e.sourceOrder) ?? 0) + 1);
          }
        }
      }

      const entries: UpstreamPendingFeedEntry[] = netMissing.map((entry) => {
        const scheduled = scheduledTaskByEntryId.get(entry.entryId);
        const stagingStatus = scheduled?.status ?? null;
        const stagingBatchId = scheduled?.batchId ?? null;
        const unpackJobId = entry.unpackJobId ?? null;
        const unpackStatus = entry.unpackStatus ?? null;
        if (!scheduled && !unpackStatus) {
          unscheduledNetMissing += 1;
        }
        const isHistorical = hwm !== null && entry.sourceOrder !== null && entry.sourceOrder <= hwm;
        if (isHistorical) {
          historicalNetMissingCount += 1;
        } else {
          newNetMissingCount += 1;
        }
        const orderCollision =
          entry.sourceOrder !== null && (orderCounts.get(entry.sourceOrder) ?? 0) > 1;
        return {
          entryId: entry.entryId,
          sourceOrder: entry.sourceOrder,
          sourceOrderLabel: entry.sourceOrderLabel,
          cleanTitle: entry.cleanTitle,
          mediaSummary: entry.mediaSummary,
          declaredImages: entry.declaredImages,
          declaredVideos: entry.declaredVideos,
          declaredBytes: entry.declaredBytes,
          firstSeenAt: entry.firstSeenAt,
          isHistorical,
          stagingStatus,
          stagingBatchId,
          ...(unpackStatus ? { unpackJobId, unpackStatus } : {}),
          isUpstreamPlaceholder:
            entry.isUpstreamPlaceholder ??
            isUpstreamMissingPlaceholder({
              cleanTitle: entry.cleanTitle,
              rawTitle: entry.rawTitle,
              mediaSummary: entry.mediaSummary,
              declaredImages: entry.declaredImages,
              declaredVideos: entry.declaredVideos,
              declaredBytes: entry.declaredBytes
            }),
          ...(orderCollision ? { orderCollision: true } : {}),
          ...(entry.peerMatches && entry.peerMatches.length > 0
            ? {
                peerMatches: entry.peerMatches.map((m) => ({ ...m })),
                hasInFlightPeerStaging: Boolean(entry.hasInFlightPeerStaging)
              }
            : {})
        };
      });

      entries.sort((a, b) => {
        if (Number(a.isHistorical) !== Number(b.isHistorical)) {
          return Number(a.isHistorical) - Number(b.isHistorical);
        }
        const oa = a.sourceOrder ?? -1;
        const ob = b.sourceOrder ?? -1;
        if (oa !== ob) return ob - oa;
        const tDiff = compareGmtTimestamps(b.firstSeenAt, a.firstSeenAt);
        if (tDiff !== 0) return tDiff;
        return b.entryId - a.entryId;
      });

      creators.push({
        subscriptionId: sub.id,
        creatorId: sub.creator_id,
        creatorName: sub.creator_name,
        source: sub.source,
        localWorkCount: reconciled.localWorkCount,
        lastModifiedGmt: sub.last_modified_gmt,
        lastUpdateNote: sub.last_update_note,
        reliableHighWaterMark: hwm,
        isUnbaselined: hwm === null,
        totalNetMissing: reconciled.counts.netMissing,
        unscheduledNetMissing,
        newNetMissingCount,
        historicalNetMissingCount,
        entries
      });
    }

    creators.sort((a, b) => {
      if (a.lastModifiedGmt && b.lastModifiedGmt && a.lastModifiedGmt !== b.lastModifiedGmt) {
        return compareGmtTimestamps(b.lastModifiedGmt, a.lastModifiedGmt);
      }
      if (a.lastModifiedGmt && !b.lastModifiedGmt) return -1;
      if (!a.lastModifiedGmt && b.lastModifiedGmt) return 1;
      if (b.newNetMissingCount !== a.newNetMissingCount) return b.newNetMissingCount - a.newNetMissingCount;
      if (b.unscheduledNetMissing !== a.unscheduledNetMissing) return b.unscheduledNetMissing - a.unscheduledNetMissing;
      return a.creatorName.localeCompare(b.creatorName, 'zh-Hans-CN');
    });

    return creators;
  }

  private filterPendingFeedCreators(
    baseCreators: readonly UpstreamPendingFeedCreatorGroup[],
    options: {
      filterSource?: string;
      onlyNew: boolean;
      recentDays?: number;
      excludeInFlight: boolean;
      nowMs: number;
    }
  ): UpstreamPendingFeedResult {
    const cutoffMs = options.recentDays ? options.nowMs - options.recentDays * 24 * 60 * 60 * 1000 : null;
    const creators: UpstreamPendingFeedCreatorGroup[] = [];
    let totalEntries = 0;
    let totalNewEntries = 0;
    let totalPlaceholderEntries = 0;
    let inFlightExcludedCount = 0;

    for (const group of baseCreators) {
      if (options.filterSource && group.source !== options.filterSource) continue;

      if (cutoffMs !== null) {
        let withinWindow = false;
        if (group.lastModifiedGmt) {
          const ts = Date.parse(
            group.lastModifiedGmt.endsWith('Z') || group.lastModifiedGmt.includes('+')
              ? group.lastModifiedGmt
              : `${group.lastModifiedGmt}Z`
          );
          withinWindow = Number.isFinite(ts) && ts >= cutoffMs;
        } else {
          withinWindow = group.entries.some((entry) => {
            const ts = Date.parse(
              entry.firstSeenAt.endsWith('Z') || entry.firstSeenAt.includes('+')
                ? entry.firstSeenAt
                : `${entry.firstSeenAt}Z`
            );
            return Number.isFinite(ts) && ts >= cutoffMs;
          });
        }
        if (!withinWindow) continue;
      }

      const filteredEntries: UpstreamPendingFeedEntry[] = [];
      let newNetMissingCount = 0;
      let historicalNetMissingCount = 0;

      for (const entry of group.entries) {
        if (options.excludeInFlight && (entry.stagingStatus !== null || Boolean(entry.unpackStatus))) {
          inFlightExcludedCount += 1;
          continue;
        }
        if (options.onlyNew && entry.isHistorical) {
          continue;
        }
        filteredEntries.push({
          ...entry,
          ...(entry.peerMatches ? { peerMatches: entry.peerMatches.map((m) => ({ ...m })) } : {})
        });
        if (entry.isHistorical) {
          historicalNetMissingCount += 1;
        } else {
          newNetMissingCount += 1;
          totalNewEntries += 1;
        }
        if (entry.isUpstreamPlaceholder) {
          totalPlaceholderEntries += 1;
        }
      }

      if (filteredEntries.length === 0) continue;

      totalEntries += filteredEntries.length;
      creators.push({
        subscriptionId: group.subscriptionId,
        creatorId: group.creatorId,
        creatorName: group.creatorName,
        source: group.source,
        localWorkCount: group.localWorkCount,
        lastModifiedGmt: group.lastModifiedGmt,
        lastUpdateNote: group.lastUpdateNote,
        reliableHighWaterMark: group.reliableHighWaterMark,
        isUnbaselined: group.isUnbaselined,
        totalNetMissing: group.totalNetMissing,
        unscheduledNetMissing: group.unscheduledNetMissing,
        newNetMissingCount,
        historicalNetMissingCount,
        entries: filteredEntries
      });
    }

    return {
      creators,
      totalCreators: new Set(creators.map((c) => c.creatorId)).size,
      totalEntries,
      totalNewEntries,
      totalPlaceholderEntries,
      inFlightExcludedCount
    };
  }

  /**
   * Read-only cross-creator pending feed for owned tracked creators.
   * Cold-cache 1x reconciliation guardrail: runs reconcileSubscriptionsBatch(..., { includeBuckets: true })
   * at most once and backfills overviewBySource cache so getOverview()/getSummary() never reconcile twice.
   */
  getPendingFeed(
    options: UpstreamPendingFeedOptions = {},
    ttlMs = DEFAULT_UPSTREAM_SUMMARY_CACHE_TTL_MS
  ): UpstreamPendingFeedResult {
    if (!tableExists(this.db, 'upstream_subscriptions')) {
      return {
        creators: [],
        totalCreators: 0,
        totalEntries: 0,
        totalNewEntries: 0,
        totalPlaceholderEntries: 0,
        inFlightExcludedCount: 0
      };
    }

    const filterSource = options.source ? this.requireAdapter(options.source).source : undefined;
    const onlyNew = Boolean(options.onlyNew);
    const excludeInFlight = options.excludeInFlight !== false;
    const recentDays =
      typeof options.recentDays === 'number' && Number.isInteger(options.recentDays) && options.recentDays > 0
        ? options.recentDays
        : undefined;
    // One explicit reread also repopulates the all-site overview used by the header.
    // The caller still receives only its selected source and filters.
    const readSource = options.refresh ? undefined : filterSource;
    const cacheKey = readSource ?? '*';
    const inTransaction = (this.db as DatabaseSync & { isTransaction?: boolean }).isTransaction !== false;
    const galleryStatsVersion = getGalleryStatisticsInvalidationVersion();
    const now = Date.now();

    let warmOverviewItems: UpstreamRadarOverviewItem[] | null = null;

    if (inTransaction || options.refresh) {
      readCacheByDb.delete(this.db);
    } else if (ttlMs > 0) {
      const dbCache = readCacheByDb.get(this.db);
      const markers = dbCache ? readSqliteChangeMarkers(this.db) : null;
      const isFresh = <T,>(entry: CachedUpstreamEntry<T> | undefined): entry is CachedUpstreamEntry<T> =>
        Boolean(
          entry &&
            markers &&
            entry.radarWriteVersion === upstreamRadarWriteVersion &&
            entry.galleryStatsVersion === galleryStatsVersion &&
            now < entry.expiresAt &&
            markers.dataVersion === entry.dataVersion &&
            markers.totalChanges === entry.totalChanges
        );

      const directFeedCache = dbCache?.pendingFeedBySource.get(cacheKey);
      if (isFresh(directFeedCache)) {
        return this.filterPendingFeedCreators(directFeedCache.value.creators, {
          filterSource,
          onlyNew,
          recentDays,
          excludeInFlight,
          nowMs: now
        });
      }
      if (filterSource) {
        const allFeedCache = dbCache?.pendingFeedBySource.get('*');
        if (isFresh(allFeedCache)) {
          return this.filterPendingFeedCreators(allFeedCache.value.creators, {
            filterSource,
            onlyNew,
            recentDays,
            excludeInFlight,
            nowMs: now
          });
        }
      }

      const directOv = dbCache?.overviewBySource.get(cacheKey);
      if (isFresh(directOv)) {
        warmOverviewItems = directOv.value.items;
      } else if (filterSource) {
        const allOv = dbCache?.overviewBySource.get('*');
        if (isFresh(allOv)) {
          warmOverviewItems = allOv.value.items.filter((item) => item.source === filterSource);
        }
      }
    }

    const sources = this.listSources();
    const configBySource = new Map(sources.map((s) => [s.source, s]));
    const scheduledTaskByEntryId = this.loadScheduledStagingTaskMap();
    let baseCreators: UpstreamPendingFeedCreatorGroup[];

    const canBackfillWildcard = readSource !== undefined && !this.hasOtherSourceActiveSubscriptions(readSource);
    if (warmOverviewItems !== null) {
      // Overview cache is already warm: only reconcile owned subscriptions with netMissing > 0!
      const targetSubIds = warmOverviewItems
        .filter((item) => item.trackingGroup === 'owned' && item.counts.netMissing > 0)
        .map((item) => item.subscriptionId);

      if (targetSubIds.length === 0) {
        baseCreators = [];
      } else {
        const targetSubs: SubscriptionRow[] = [];
        for (const chunk of chunkArray(targetSubIds, SQLITE_IN_CHUNK_SIZE)) {
          const ph = chunk.map(() => '?').join(',');
          const rows = this.db
            .prepare(
              `SELECT s.*, c.canonical_name AS creator_name, c.preference
               FROM upstream_subscriptions s
               JOIN archive_catalog_creators c ON c.id = s.creator_id
               WHERE s.id IN (${ph}) AND s.is_active=1 AND c.is_active=1
               ORDER BY s.id`
            )
            .all(...chunk) as unknown as SubscriptionRow[];
          targetSubs.push(...rows);
        }
        const activeTargetSubs = targetSubs.filter((sub) => Boolean(getUpstreamAdapter(sub.source)));
        const batchResults = this.reconcileSubscriptionsBatch(activeTargetSubs, configBySource, {
          includeBuckets: true,
          includePeerMatches: true
        });
        baseCreators = this.buildBasePendingFeedCreators(activeTargetSubs, batchResults, scheduledTaskByEntryId);
      }
    } else {
      // Cold cache: single 1x reconciliation across active subscriptions, backfilling overviewBySource too!
      const rows = (
        readSource
          ? this.db
              .prepare(
                `SELECT s.*, c.canonical_name AS creator_name, c.preference
                 FROM upstream_subscriptions s
                 JOIN archive_catalog_creators c ON c.id = s.creator_id
                 WHERE s.source=? AND s.is_active=1 AND c.is_active=1
                 ORDER BY s.id`
              )
              .all(readSource)
          : this.db
              .prepare(
                `SELECT s.*, c.canonical_name AS creator_name, c.preference
                 FROM upstream_subscriptions s
                 JOIN archive_catalog_creators c ON c.id = s.creator_id
                 WHERE s.is_active=1 AND c.is_active=1
                 ORDER BY s.id`
              )
              .all()
      ) as unknown as SubscriptionRow[];

      const activeSubs = rows.filter((sub) => Boolean(getUpstreamAdapter(sub.source)));
      const batchResults = this.reconcileSubscriptionsBatch(activeSubs, configBySource, {
        includeBuckets: true,
        includePeerMatches: true
      });

      if (!inTransaction && ttlMs > 0) {
        const overviewPayload = this.buildOverviewPayload(activeSubs, batchResults);
        const markers = readSqliteChangeMarkers(this.db);
        const dbCache = getOrCreateDbReadCache(this.db);
        dbCache.overviewBySource.set(cacheKey, {
          radarWriteVersion: upstreamRadarWriteVersion,
          galleryStatsVersion,
          dataVersion: markers.dataVersion,
          totalChanges: markers.totalChanges,
          expiresAt: now + ttlMs,
          value: this.cloneOverviewPayload(overviewPayload)
        });
        if (canBackfillWildcard) {
          dbCache.overviewBySource.set('*', {
            radarWriteVersion: upstreamRadarWriteVersion,
            galleryStatsVersion,
            dataVersion: markers.dataVersion,
            totalChanges: markers.totalChanges,
            expiresAt: now + ttlMs,
            value: this.cloneOverviewPayload(overviewPayload)
          });
        }
      }

      baseCreators = this.buildBasePendingFeedCreators(activeSubs, batchResults, scheduledTaskByEntryId);
    }

    if (!inTransaction && ttlMs > 0) {
      const markers = readSqliteChangeMarkers(this.db);
      const dbCache = getOrCreateDbReadCache(this.db);
      const cloneFeedValue = () => ({
        creators: baseCreators.map((group) => ({
          ...group,
          entries: group.entries.map((entry) => ({
            ...entry,
            ...(entry.peerMatches ? { peerMatches: entry.peerMatches.map((m) => ({ ...m })) } : {})
          }))
        }))
      });
      dbCache.pendingFeedBySource.set(cacheKey, {
        radarWriteVersion: upstreamRadarWriteVersion,
        galleryStatsVersion,
        dataVersion: markers.dataVersion,
        totalChanges: markers.totalChanges,
        expiresAt: now + ttlMs,
        value: cloneFeedValue()
      });
      if (canBackfillWildcard) {
        dbCache.pendingFeedBySource.set('*', {
          radarWriteVersion: upstreamRadarWriteVersion,
          galleryStatsVersion,
          dataVersion: markers.dataVersion,
          totalChanges: markers.totalChanges,
          expiresAt: now + ttlMs,
          value: cloneFeedValue()
        });
      }
    }

    return this.filterPendingFeedCreators(baseCreators, {
      filterSource,
      onlyNew,
      recentDays,
      excludeInFlight,
      nowMs: now
    });
  }

  private computePipelineSummary(
    ownedClusters: readonly (readonly number[])[],
    occupiedEntryIds: ReadonlySet<number>
  ): UpstreamRadarPipelineSummary {
    let unscheduledOwnedNetMissing = 0;
    for (const cluster of ownedClusters) {
      if (!cluster.some((entryId) => occupiedEntryIds.has(entryId))) {
        unscheduledOwnedNetMissing += 1;
      }
    }
    let stagingInFlightCount = 0;
    let stagingFailedCount = 0;
    let recycleFailedCount = 0;
    let unpackedReadyCount = 0;

    if (tableExists(this.db, 'upstream_staging_tasks') && tableExists(this.db, 'upstream_staging_batches')) {
      const stagingRow = this.db
        .prepare(
          `SELECT
             COUNT(*) AS inFlightCount,
             COALESCE(SUM(CASE WHEN t.status = 'failed' THEN 1 ELSE 0 END), 0) AS failedCount
           FROM upstream_staging_tasks t
           JOIN upstream_staging_batches b ON b.id = t.batch_id
           WHERE b.status NOT IN ('cancelled', 'completed')
             AND t.status IN (${PIPELINE_IN_FLIGHT_STAGING_TASK_STATUS_SQL})`
        )
        .get() as { inFlightCount?: number; failedCount?: number } | undefined;
      stagingInFlightCount = Number(stagingRow?.inFlightCount ?? 0);
      stagingFailedCount = Number(stagingRow?.failedCount ?? 0);
    }

    if (tableExists(this.db, 'upstream_unpack_jobs')) {
      const unpackRow = this.db
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN status = 'unpacked' THEN 1 ELSE 0 END), 0) AS unpackedReadyCount,
             COALESCE(SUM(CASE WHEN status = 'ingested' AND cleanup_status = 'failed' THEN 1 ELSE 0 END), 0) AS recycleFailedCount
           FROM upstream_unpack_jobs`
        )
        .get() as { unpackedReadyCount?: number; recycleFailedCount?: number } | undefined;
      unpackedReadyCount = Number(unpackRow?.unpackedReadyCount ?? 0);
      recycleFailedCount = Number(unpackRow?.recycleFailedCount ?? 0);

      // Include standalone manual unpack in-flight / needs-review jobs (`staging_task_id IS NULL`)
      // so token conservation holds across Tab 1 -> Tab 2 -> Tab 3 with zero double-counting.
      const manualPipeline = countStandaloneManualUnpackPipeline(this.db);
      stagingInFlightCount += manualPipeline.inFlightCount;
      stagingFailedCount += manualPipeline.failedReviewCount;
    }

    return {
      unscheduledOwnedNetMissing,
      stagingInFlightCount,
      stagingFailedCount,
      recycleFailedCount,
      unpackedReadyCount
    };
  }

  private cloneSummaryValue(summary: UpstreamRadarSummary): UpstreamRadarSummary {
    return {
      ...summary,
      ...(summary.pipeline ? { pipeline: { ...summary.pipeline } } : {}),
      ...(summary.bySource ? { bySource: summary.bySource.map((item) => ({ ...item })) } : {})
    };
  }

  getSummary(ttlMs = DEFAULT_UPSTREAM_SUMMARY_CACHE_TTL_MS): UpstreamRadarSummary {
    const inTransaction = (this.db as DatabaseSync & { isTransaction?: boolean }).isTransaction !== false;
    const galleryStatsVersion = getGalleryStatisticsInvalidationVersion();
    const now = Date.now();

    if (inTransaction) {
      readCacheByDb.delete(this.db);
    } else if (ttlMs > 0) {
      const cached = readCacheByDb.get(this.db)?.summary;
      if (
        cached &&
        cached.radarWriteVersion === upstreamRadarWriteVersion &&
        cached.galleryStatsVersion === galleryStatsVersion &&
        now < cached.expiresAt
      ) {
        const markers = readSqliteChangeMarkers(this.db);
        if (markers.dataVersion === cached.dataVersion && markers.totalChanges === cached.totalChanges) {
          return this.cloneSummaryValue(cached.value);
        }
      }
    }

    const sources = this.listSources();
    const {
      items: overview,
      ownedNetMissingEntryIds,
      netMissingCandidates,
      creatorNamesByCreatorId
    } = this.getOverviewInternal(undefined, ttlMs);

    const subscribedCreatorIds = new Set<number>();
    const ownedCreatorIds = new Set<number>();
    const rosterOnlyCreatorIds = new Set<number>();
    const creatorsWithNetMissingIds = new Set<number>();
    const ownedCreatorsWithNetMissingIds = new Set<number>();
    const rosterOnlyCreatorsWithNetMissingIds = new Set<number>();

    let totalLikelyOwned = 0;
    let totalLikelyOwnedConfirmable = 0;
    let ownedLikelyOwnedConfirmable = 0;
    let totalIgnored = 0;
    let circuitOpenCount = 0;
    let lastSyncedAt: string | null = null;

    for (const s of sources) {
      if (s.lastSyncedAt && (!lastSyncedAt || s.lastSyncedAt > lastSyncedAt)) {
        lastSyncedAt = s.lastSyncedAt;
      }
    }
    for (const item of overview) {
      subscribedCreatorIds.add(item.creatorId);
      if (item.counts.netMissing > 0) creatorsWithNetMissingIds.add(item.creatorId);
      if (item.trackingGroup === 'owned') {
        ownedCreatorIds.add(item.creatorId);
        if (item.counts.netMissing > 0) ownedCreatorsWithNetMissingIds.add(item.creatorId);
        ownedLikelyOwnedConfirmable += item.counts.likelyOwnedConfirmable;
      } else {
        rosterOnlyCreatorIds.add(item.creatorId);
        if (item.counts.netMissing > 0) rosterOnlyCreatorsWithNetMissingIds.add(item.creatorId);
      }
      totalLikelyOwned += item.counts.likelyOwnedUnaccepted;
      totalLikelyOwnedConfirmable += item.counts.likelyOwnedConfirmable;
      totalIgnored += item.counts.ignored;
      if (item.circuitBreakerTripped) circuitOpenCount += 1;
    }

    // Load active staging & local unpack occupancy ONCE for all owned net_missing entries across all sources.
    const occupiedStagingByEntry =
      ownedNetMissingEntryIds.length > 0 &&
      tableExists(this.db, 'upstream_staging_tasks') &&
      tableExists(this.db, 'upstream_staging_batches')
        ? loadOccupiedStagingTasksByEntryId(this.db, { entryIds: ownedNetMissingEntryIds })
        : new Map<number, { taskId: number; entryId: number; batchId: string; status: string }>();
    const occupiedUnpackByEntry =
      ownedNetMissingEntryIds.length > 0 && tableExists(this.db, 'upstream_unpack_jobs')
        ? loadOccupiedUnpackJobsByEntryId(this.db, { entryIds: ownedNetMissingEntryIds })
        : new Map<number, OccupiedUnpackJobInfo>();
    const occupiedEntryIds = new Set<number>([
      ...occupiedStagingByEntry.keys(),
      ...occupiedUnpackByEntry.keys()
    ]);

    // Cross-site cluster deduplication for netMissing & unscheduledOwnedNetMissing (0 overhead for single-source creators).
    const candidatesByCreator = new Map<number, CrossSiteNetMissingCandidate[]>();
    for (const cand of netMissingCandidates) {
      let list = candidatesByCreator.get(cand.creatorId);
      if (!list) {
        list = [];
        candidatesByCreator.set(cand.creatorId, list);
      }
      list.push(cand);
    }

    let totalNetMissing = 0;
    let ownedNetMissing = 0;
    let rosterOnlyNetMissing = 0;
    const ownedClusters: number[][] = [];
    for (const [creatorId, creatorCandidates] of candidatesByCreator.entries()) {
      const names = creatorNamesByCreatorId[creatorId] ?? [];
      const { clusters } = computeCrossSiteNetMissingMatches(creatorCandidates, names);
      totalNetMissing += clusters.length;
      if (ownedCreatorIds.has(creatorId)) {
        ownedNetMissing += clusters.length;
        for (const cluster of clusters) {
          ownedClusters.push(cluster);
        }
      } else {
        rosterOnlyNetMissing += clusters.length;
      }
    }

    // Per-source breakdown for transparent top-bar tooltip & single-source consistency.
    const overviewBySource = new Map<string, UpstreamRadarOverviewItem[]>();
    for (const item of overview) {
      let arr = overviewBySource.get(item.source);
      if (!arr) {
        arr = [];
        overviewBySource.set(item.source, arr);
      }
      arr.push(item);
    }
    const unscheduledOwnedCountBySource = new Map<string, number>();
    for (const cand of netMissingCandidates) {
      if (!ownedCreatorIds.has(cand.creatorId)) continue;
      if (!occupiedEntryIds.has(cand.entryId)) {
        unscheduledOwnedCountBySource.set(cand.source, (unscheduledOwnedCountBySource.get(cand.source) ?? 0) + 1);
      }
    }

    const bySource: UpstreamRadarSourceBreakdown[] = sources.map((src) => {
      const srcItems = overviewBySource.get(src.source) ?? [];
      const srcSubCreators = new Set<number>();
      const srcOwnedCreators = new Set<number>();
      const srcRosterCreators = new Set<number>();
      const srcCreatorsWithGap = new Set<number>();
      const srcOwnedCreatorsWithGap = new Set<number>();
      let srcTotalGap = 0;
      let srcOwnedGap = 0;
      let srcRosterGap = 0;
      let srcCircuitOpen = 0;
      for (const item of srcItems) {
        srcSubCreators.add(item.creatorId);
        srcTotalGap += item.counts.netMissing;
        if (item.counts.netMissing > 0) srcCreatorsWithGap.add(item.creatorId);
        if (item.trackingGroup === 'owned') {
          srcOwnedCreators.add(item.creatorId);
          srcOwnedGap += item.counts.netMissing;
          if (item.counts.netMissing > 0) srcOwnedCreatorsWithGap.add(item.creatorId);
        } else {
          srcRosterCreators.add(item.creatorId);
          srcRosterGap += item.counts.netMissing;
        }
        if (item.circuitBreakerTripped) srcCircuitOpen += 1;
      }
      return {
        source: src.source,
        displayName: src.displayName,
        enabled: src.enabled,
        supportsAutomatedStaging: src.supportsAutomatedStaging,
        subscribedCreators: srcSubCreators.size,
        ownedSubscribedCreators: srcOwnedCreators.size,
        rosterOnlySubscribedCreators: srcRosterCreators.size,
        totalNetMissing: srcTotalGap,
        ownedNetMissing: srcOwnedGap,
        unscheduledOwnedNetMissing: unscheduledOwnedCountBySource.get(src.source) ?? 0,
        rosterOnlyNetMissing: srcRosterGap,
        creatorsWithNetMissing: srcCreatorsWithGap.size,
        ownedCreatorsWithNetMissing: srcOwnedCreatorsWithGap.size,
        circuitOpenCount: srcCircuitOpen,
        lastSyncedAt: src.lastSyncedAt,
        lastSyncStatus: src.lastSyncStatus
      };
    });

    const pipeline = this.computePipelineSummary(ownedClusters, occupiedEntryIds);

    const value: UpstreamRadarSummary = {
      enabledSources: sources.filter((s) => s.enabled).length,
      subscribedCreators: subscribedCreatorIds.size,
      ownedSubscribedCreators: ownedCreatorIds.size,
      rosterOnlySubscribedCreators: rosterOnlyCreatorIds.size,
      totalNetMissing,
      creatorsWithNetMissing: creatorsWithNetMissingIds.size,
      ownedNetMissing,
      ownedCreatorsWithNetMissing: ownedCreatorsWithNetMissingIds.size,
      rosterOnlyNetMissing,
      rosterOnlyCreatorsWithNetMissing: rosterOnlyCreatorsWithNetMissingIds.size,
      actionableBadgeCount: ownedNetMissing,
      totalLikelyOwned,
      totalLikelyOwnedConfirmable,
      ownedLikelyOwnedConfirmable,
      totalIgnored,
      circuitOpenCount,
      lastSyncedAt,
      pipeline,
      bySource
    };

    if (!inTransaction && ttlMs > 0) {
      const markers = readSqliteChangeMarkers(this.db);
      const dbCache = getOrCreateDbReadCache(this.db);
      dbCache.summary = {
        radarWriteVersion: upstreamRadarWriteVersion,
        galleryStatsVersion,
        dataVersion: markers.dataVersion,
        totalChanges: markers.totalChanges,
        expiresAt: now + ttlMs,
        value: this.cloneSummaryValue(value)
      };
    }

    return value;
  }

  /**
   * Single O(1) batch read-only preview for global backlog resolution across owned creators:
   * 1) Reliable High-Water Mark historical net-missing cleanup (preserving all true new updates)
   * 2) Global Tier 0 exact confirmable entries (conflict-free per creator, 100% ready for batch confirm)
   * 3) High-confidence double-corroborated (media count + bytes) single-candidate manual review entries
   */
  getBacklogPreview(source: string): UpstreamBacklogPreviewResult {
    const adapter = this.requireAdapter(source);
    if (!tableExists(this.db, 'upstream_subscriptions')) {
      return {
        source: adapter.source,
        hwmCleanup: {
          totalHistoricalEntries: 0,
          totalPreservedNewEntries: 0,
          creatorsCount: 0,
          hwmAlreadyIgnoredCount: 0,
          creators: []
        },
        tier0Confirm: {
          totalConfirmableEntries: 0,
          totalCoMigrationCount: 0,
          creatorsCount: 0,
          creators: []
        },
        highConfidenceManual: {
          totalEntries: 0,
          totalCoMigrationCount: 0,
          creatorsCount: 0,
          creators: []
        }
      };
    }

    const config = this.getSourceConfig(adapter.source);
    const configBySource = new Map<string, UpstreamSourceSummaryView>([[adapter.source, config]]);
    const subs = this.db
      .prepare(
        `SELECT s.*, c.canonical_name AS creator_name, c.preference
         FROM upstream_subscriptions s
         JOIN archive_catalog_creators c ON c.id = s.creator_id
         WHERE s.source=? AND s.is_active=1 AND c.is_active=1
         ORDER BY s.id`
      )
      .all(adapter.source) as unknown as SubscriptionRow[];

    const batchResults = this.reconcileSubscriptionsBatch(subs, configBySource, { includeBuckets: true });

    let totalHistoricalEntries = 0;
    let totalPreservedNewEntries = 0;
    let hwmCreatorsCount = 0;
    let hwmAlreadyIgnoredCount = 0;
    const hwmCreators: BacklogPreviewHwmCreator[] = [];

    let totalConfirmableEntries = 0;
    let tier0TotalCoMigrationCount = 0;
    const tier0Creators: BacklogPreviewTier0Creator[] = [];

    let highConfTotalEntries = 0;
    let highConfTotalCoMigrationCount = 0;
    const highConfCreators: BacklogPreviewHighConfidenceCreator[] = [];

    for (const sub of subs) {
      const reconciled = batchResults.get(sub.id);
      if (!reconciled || reconciled.localWorkCount <= 0 || !reconciled.buckets) {
        continue;
      }

      const { counts, buckets } = reconciled;

      // 1. Reliable HWM historical backlog cleanup preview
      const hwm = counts.reliableHighWaterMark;
      const historicalCount = counts.netMissingHistoricalCount;
      const preservedNewCount = counts.netMissingNewCount;
      const creatorHwmIgnored = counts.hwmIgnoredCount;
      totalHistoricalEntries += historicalCount;
      totalPreservedNewEntries += preservedNewCount;
      hwmAlreadyIgnoredCount += creatorHwmIgnored;

      if (historicalCount > 0 || creatorHwmIgnored > 0) {
        if (historicalCount > 0) {
          hwmCreatorsCount += 1;
        }
        const sampleHistoricalTitles =
          hwm !== null
            ? buckets.netMissing
                .filter((e) => e.sourceOrder !== null && e.sourceOrder <= hwm)
                .slice(0, 3)
                .map((e) => (e.sourceOrderLabel ? `${e.sourceOrderLabel} ${e.cleanTitle}` : e.cleanTitle))
            : [];
        hwmCreators.push({
          creatorId: sub.creator_id,
          creatorName: sub.creator_name,
          localWorkCount: reconciled.localWorkCount,
          reliableHighWaterMark: hwm,
          historicalCount,
          preservedNewCount,
          hwmAlreadyIgnoredCount: creatorHwmIgnored,
          sampleHistoricalTitles
        });
      }

      // 2. Tier 0 exact confirmable preview (filter out any same-creator duplicate localWorkId conflict)
      const rawTier0 = buckets.likelyOwnedUnaccepted.filter(
        (e) => e.canOneClickConfirm && e.recommendedLocalWorkId !== null
      );
      const tier0LocalIdCounts = new Map<number, number>();
      for (const e of rawTier0) {
        const lid = e.recommendedLocalWorkId!;
        tier0LocalIdCounts.set(lid, (tier0LocalIdCounts.get(lid) ?? 0) + 1);
      }
      const keptTier0 = rawTier0.filter((e) => tier0LocalIdCounts.get(e.recommendedLocalWorkId!) === 1);
      if (keptTier0.length > 0) {
        const coMigrationCount = keptTier0.reduce((acc, e) => acc + e.legacyCostuanCoMigrationCount, 0);
        totalConfirmableEntries += keptTier0.length;
        tier0TotalCoMigrationCount += coMigrationCount;
        tier0Creators.push({
          creatorId: sub.creator_id,
          creatorName: sub.creator_name,
          confirmableCount: keptTier0.length,
          coMigrationCount,
          items: keptTier0.map((e) => ({ entryId: e.entryId, localWorkId: e.recommendedLocalWorkId! }))
        });
      }

      // 3. High-confidence double-corroborated (media count + bytes) unique local candidate preview
      const rawManual = buckets.likelyOwnedUnaccepted.filter((e) => {
        if (e.canOneClickConfirm || e.subKind !== 'ambiguous_local_candidate') return false;
        if (e.candidates.length !== 1) return false;
        const cand = e.candidates[0]!;
        return (
          cand.canAssignDirectly &&
          cand.localWorkId !== null &&
          cand.mediaCountCorroborated &&
          cand.mediaBytesCorroborated
        );
      });
      const manualLocalIdCounts = new Map<number, number>();
      for (const e of rawManual) {
        const lid = e.candidates[0]!.localWorkId!;
        manualLocalIdCounts.set(lid, (manualLocalIdCounts.get(lid) ?? 0) + 1);
      }
      const keptManual: BacklogPreviewHighConfidenceEntry[] = [];
      for (const e of rawManual) {
        const cand = e.candidates[0]!;
        const lid = cand.localWorkId!;
        if (manualLocalIdCounts.get(lid) !== 1 || tier0LocalIdCounts.has(lid)) continue;
        keptManual.push({
          entryId: e.entryId,
          sourceOrderLabel: e.sourceOrderLabel,
          cleanTitle: e.cleanTitle,
          mediaSummary: e.mediaSummary,
          declaredImages: e.declaredImages,
          declaredVideos: e.declaredVideos,
          declaredBytes: e.declaredBytes,
          localWorkId: lid,
          workId: cand.workId,
          workTitle: cand.workTitle,
          localImageCount: cand.localImageCount,
          localVideoCount: cand.localVideoCount,
          localTotalBytes: cand.localTotalBytes,
          legacyCostuanCoMigrationCount: cand.legacyCostuanCoMigrationCount,
          reason: e.reason
        });
      }
      if (keptManual.length > 0) {
        highConfTotalEntries += keptManual.length;
        highConfTotalCoMigrationCount += keptManual.reduce((acc, e) => acc + e.legacyCostuanCoMigrationCount, 0);
        highConfCreators.push({
          creatorId: sub.creator_id,
          creatorName: sub.creator_name,
          entries: keptManual
        });
      }
    }

    hwmCreators.sort(
      (a, b) =>
        b.historicalCount - a.historicalCount ||
        b.hwmAlreadyIgnoredCount - a.hwmAlreadyIgnoredCount ||
        a.creatorName.localeCompare(b.creatorName, 'zh-Hans-CN')
    );
    tier0Creators.sort(
      (a, b) => b.confirmableCount - a.confirmableCount || a.creatorName.localeCompare(b.creatorName, 'zh-Hans-CN')
    );
    highConfCreators.sort(
      (a, b) => b.entries.length - a.entries.length || a.creatorName.localeCompare(b.creatorName, 'zh-Hans-CN')
    );

    return {
      source: adapter.source,
      hwmCleanup: {
        totalHistoricalEntries,
        totalPreservedNewEntries,
        creatorsCount: hwmCreatorsCount,
        hwmAlreadyIgnoredCount,
        creators: hwmCreators
      },
      tier0Confirm: {
        totalConfirmableEntries,
        totalCoMigrationCount: tier0TotalCoMigrationCount,
        creatorsCount: tier0Creators.length,
        creators: tier0Creators
      },
      highConfidenceManual: {
        totalEntries: highConfTotalEntries,
        totalCoMigrationCount: highConfTotalCoMigrationCount,
        creatorsCount: highConfCreators.length,
        creators: highConfCreators
      }
    };
  }

  /**
   * Atomically marks historical net-missing entries (<= reliableHighWaterMark, clamped by optional client cutoff)
   * with HWM_BACKLOG: prefix in metadata_json so they are 100% one-click reversible without ever touching
   * confirmed, likely-owned, manually ignored, or true new updates.
   */
  ignoreHistoricalBacklog(source: string, rawInput: unknown = {}): IgnoreHistoricalBacklogResult {
    const adapter = this.requireAdapter(source);
    const parsed = ignoreHistoricalBacklogSchema.parse(rawInput ?? {});
    const targetCreatorSet = parsed.creatorIds ? new Set(parsed.creatorIds) : null;

    const config = this.getSourceConfig(adapter.source);
    const configBySource = new Map<string, UpstreamSourceSummaryView>([[adapter.source, config]]);
    const allSubs = this.db
      .prepare(
        `SELECT s.*, c.canonical_name AS creator_name, c.preference
         FROM upstream_subscriptions s
         JOIN archive_catalog_creators c ON c.id = s.creator_id
         WHERE s.source=? AND s.is_active=1 AND c.is_active=1
         ORDER BY s.id`
      )
      .all(adapter.source) as unknown as SubscriptionRow[];
    const targetSubs = targetCreatorSet
      ? allSubs.filter((s) => targetCreatorSet.has(s.creator_id))
      : allSubs;

    if (targetSubs.length === 0) {
      return { affectedCreators: 0, ignoredCount: 0, preservedNewCount: 0 };
    }

    // Reconcile OUTSIDE write transaction (zero lock hold during read/reconciliation)
    const batchResults = this.reconcileSubscriptionsBatch(targetSubs, configBySource, { includeBuckets: true });
    let preservedNewCount = 0;
    const plans: Array<{ subscriptionId: number; effectiveCutoff: number; entryIds: number[] }> = [];

    for (const sub of targetSubs) {
      const reconciled = batchResults.get(sub.id);
      if (!reconciled || reconciled.localWorkCount <= 0 || !reconciled.buckets) {
        continue;
      }
      const serverHwm = reconciled.counts.reliableHighWaterMark;
      const netMissing = reconciled.buckets.netMissing;
      if (serverHwm === null) {
        preservedNewCount += netMissing.length;
        continue;
      }
      const clientCutoff = parsed.maxOrderByCreatorId?.[String(sub.creator_id)];
      const effectiveCutoff = clientCutoff !== undefined ? Math.min(serverHwm, clientCutoff) : serverHwm;
      const toIgnore = netMissing.filter((e) => e.sourceOrder !== null && e.sourceOrder <= effectiveCutoff);
      preservedNewCount += netMissing.length - toIgnore.length;
      if (toIgnore.length > 0) {
        plans.push({
          subscriptionId: sub.id,
          effectiveCutoff,
          entryIds: toIgnore.map((e) => e.entryId)
        });
      }
    }

    if (plans.length === 0) {
      return { affectedCreators: 0, ignoredCount: 0, preservedNewCount };
    }

    const now = new Date().toISOString();
    let affectedCreators = 0;
    let ignoredCount = 0;

    runInWriteTransaction(this.db, 'upstream_ignore_historical_backlog', () => {
      const stmt = this.db.prepare(
        `UPDATE upstream_catalog_entries
         SET metadata_json = json_patch(
           CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,
           ?
         )
         WHERE id=? AND subscription_id=? AND is_active=1
           AND (metadata_json IS NULL OR NOT json_valid(metadata_json) OR json_extract(metadata_json, '$.ignoredAt') IS NULL)`
      );
      const actuallyIgnoredIds: number[] = [];
      for (const plan of plans) {
        const patchJson = JSON.stringify({
          ignoredAt: now,
          ignoredReason: `${HWM_BACKLOG_REASON_PREFIX}高水位线历史旧账一键清噪 (<= NO.${plan.effectiveCutoff})`
        });
        let creatorChanges = 0;
        for (const entryId of plan.entryIds) {
          const res = stmt.run(patchJson, entryId, plan.subscriptionId);
          const changes = Number(res.changes ?? 0);
          creatorChanges += changes;
          if (changes > 0) {
            actuallyIgnoredIds.push(entryId);
          }
        }
        if (creatorChanges > 0) {
          affectedCreators += 1;
          ignoredCount += creatorChanges;
        }
      }
      if (actuallyIgnoredIds.length > 0) {
        cancelObsoletePreStagingTasksForEntriesInTx(
          this.db,
          actuallyIgnoredIds,
          'STALE_ENTRY_IGNORED: 条目已纳入历史旧账忽略，自动取消待转存任务',
          now
        );
      }
    });

    if (ignoredCount > 0) {
      invalidateUpstreamRadarCache();
    }
    return { affectedCreators, ignoredCount, preservedNewCount };
  }

  /**
   * Atomically restores ONLY entries previously ignored via HWM_BACKLOG: prefix;
   * strictly preserves all manually ignored entries untouched.
   */
  restoreHistoricalBacklog(source: string, rawInput: unknown = {}): RestoreHistoricalBacklogResult {
    const adapter = this.requireAdapter(source);
    const parsed = restoreHistoricalBacklogSchema.parse(rawInput ?? {});
    const targetCreatorSet = parsed.creatorIds ? new Set(parsed.creatorIds) : null;

    let affectedCreators = 0;
    let restoredCount = 0;

    runInWriteTransaction(this.db, 'upstream_restore_historical_backlog', () => {
      const subs = this.db
        .prepare(
          `SELECT s.id, s.creator_id
           FROM upstream_subscriptions s
           JOIN archive_catalog_creators c ON c.id = s.creator_id
           WHERE s.source=? AND s.is_active=1 AND c.is_active=1
           ORDER BY s.id`
        )
        .all(adapter.source) as Array<{ id: number; creator_id: number }>;
      const targetSubs = targetCreatorSet ? subs.filter((s) => targetCreatorSet.has(s.creator_id)) : subs;
      if (targetSubs.length === 0) return;

      const stmt = this.db.prepare(
        `UPDATE upstream_catalog_entries
         SET metadata_json = json_remove(
           CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,
           '$.ignoredAt',
           '$.ignoredReason'
         )
         WHERE subscription_id=?
           AND is_active=1
           AND json_valid(metadata_json)
           AND json_extract(metadata_json, '$.ignoredAt') IS NOT NULL
           AND substr(COALESCE(json_extract(metadata_json, '$.ignoredReason'), ''), 1, ?) = ?`
      );

      for (const sub of targetSubs) {
        const res = stmt.run(sub.id, HWM_BACKLOG_REASON_PREFIX.length, HWM_BACKLOG_REASON_PREFIX);
        const changes = Number(res.changes ?? 0);
        if (changes > 0) {
          affectedCreators += 1;
          restoredCount += changes;
        }
      }
    });

    if (restoredCount > 0) {
      invalidateUpstreamRadarCache();
    }
    return { affectedCreators, restoredCount };
  }

  /**
   * P1-2 (PR #36 D-tx pattern): Pre-verifies volume online state (deduplicated once per volume)
   * and local directory existence/type OUTSIDE SQLite BEGIN IMMEDIATE write transactions,
   * returning DB-fingerprinted verification tokens so inside-tx accept() runs with ZERO disk I/O.
   */
  private preverifyLocalDirectoriesOutsideTx(
    creatorId: number,
    localWorkIds: readonly number[]
  ): Map<number, string> {
    const fingerprints = new Map<number, string>();
    if (localWorkIds.length === 0) return fingerprints;

    const hasVolumesTable = tableExists(this.db, 'storage_volumes');
    const volumeRowsById = new Map<number, StorageVolumeMetaRow>();
    if (hasVolumesTable) {
      const volRows = this.db
        .prepare('SELECT id, root_path, is_enabled, canonical_root_key, identity_meta_json FROM storage_volumes')
        .all() as unknown as StorageVolumeMetaRow[];
      for (const v of volRows) volumeRowsById.set(v.id, v);
    }

    type PrecheckLocalRow = {
      id: number;
      work_id: number | null;
      is_active: number;
      match_status: string;
      identity_policy: string;
      absolute_path: string;
      creator_id: number | null;
      folder_active: number;
      folder_root_path: string | null;
      volume_id: number | null;
    };

    const localsById = new Map<number, PrecheckLocalRow>();
    for (const chunk of chunkArray([...localWorkIds], SQLITE_IN_CHUNK_SIZE)) {
      const ph = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT l.id, l.work_id, l.is_active, l.match_status, l.identity_policy, l.absolute_path,
                  f.creator_id, f.is_active AS folder_active, f.root_path AS folder_root_path, f.volume_id
           FROM archive_catalog_local_works l
           JOIN archive_catalog_local_creator_folders f ON f.id = l.local_creator_folder_id
           WHERE l.id IN (${ph})`
        )
        .all(...chunk) as PrecheckLocalRow[];
      for (const row of rows) localsById.set(row.id, row);
    }

    const probedVolumeCache = new Map<number, VolumeRuntimeInfo | undefined>();
    const probeVolumeOnce = (volId: number): VolumeRuntimeInfo | undefined => {
      if (!hasVolumesTable) return undefined;
      if (probedVolumeCache.has(volId)) return probedVolumeCache.get(volId);
      const probed = volumeRegistryService.probeVolumeById(this.db, volId, {
        fullIdentityPreflight: false,
        requireVerifiedIdentity: true,
        readOnlyProbe: true,
        includeBackupProbe: false,
        includeIndexedCounts: false
      });
      probedVolumeCache.set(volId, probed);
      return probed;
    };

    const fold = (value: string) => (process.platform === 'win32' ? value.toLocaleLowerCase() : value);

    for (const localWorkId of localWorkIds) {
      const local = localsById.get(localWorkId);
      if (
        !local ||
        local.is_active !== 1 ||
        local.folder_active !== 1 ||
        local.match_status !== 'matched' ||
        local.creator_id !== creatorId ||
        local.work_id === null
      ) {
        // Defer exact invalid-local error reporting to inside-tx checks (after creator/subscription validation)
        continue;
      }
      if (local.identity_policy === 'local_only') {
        continue;
      }

      const volId = local.volume_id ?? PRIMARY_VOLUME_ID;
      const volRow = hasVolumesTable ? volumeRowsById.get(volId) : undefined;
      let resolvedLocalDir = local.absolute_path;

      if (volRow && volRow.root_path !== PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER) {
        const folderRoot = local.folder_root_path ? path.resolve(local.folder_root_path) : null;
        const rootMatchesVolume = folderRoot !== null && fold(path.resolve(volRow.root_path)) === fold(folderRoot);
        if (volId !== PRIMARY_VOLUME_ID || rootMatchesVolume || !existsSync(local.absolute_path)) {
          const info = probeVolumeOnce(volId);
          if (!info) {
            throw new VolumeAvailabilityError({
              status: 404,
              code: 'VOLUME_NOT_FOUND',
              message: 'Target storage volume was not found.',
              volumeId: volId,
              volumeName: `Volume #${volId}`,
              volumeStatus: 'offline_preserved'
            });
          }
          const relativePath = folderRoot
            ? path.relative(folderRoot, local.absolute_path).split(path.sep).join('/')
            : '';
          resolvedLocalDir = volumeResolver.assertOnlineLocalPathWithInfo(info, relativePath).absolutePath;
        }
      }

      if (
        !existsSync(resolvedLocalDir) ||
        lstatSync(resolvedLocalDir).isSymbolicLink() ||
        !statSync(resolvedLocalDir).isDirectory()
      ) {
        throw new UpstreamRadarError(
          `接受版本的本地目录不可用（副本 #${local.id}）。`,
          'LOCAL_DIRECTORY_UNAVAILABLE',
          409
        );
      }

      fingerprints.set(local.id, computeLocalDirectoryFingerprint(local, volRow));
    }

    return fingerprints;
  }

  /**
   * Atomic collaborative legacy coverage confirmation transaction.
   * 0) Pre-verifies volume health (deduplicated per volume) & local directories OUTSIDE the write lock (P1-2);
   * 1) Resolves & attaches live `posts.id` when `local_work.post_id IS NULL`;
   * 2) BEFORE writing any decision on `local_work`, captures ALL sibling active source_works
   *    on the same Work that currently rely solely on `legacyLocalCoverageSql` (e.g. Costuan);
   * 3) Ensures explicit `same_work` decision on `(work_id, local_work_id)`;
   * 4) Materializes or reactivates authoritative `source_works` + idempotent `bindSource()` + zero-disk-IO `accept()`;
   * 5) Atomically co-migrates EVERY captured sibling legacy source via zero-disk-IO `accept()` in the same transaction
   *    so existing Costuan coverage suffers ZERO regression!
   */
  confirmLegacyLocalCoverageBatch(
    creatorId: number,
    rawInput: unknown
  ): ConfirmLegacyCoverageReceipt {
    const parsed = confirmLegacyCoverageSchema.parse(rawInput);
    // Validate creator/source/subscription consistency strictly BEFORE any disk probe (preverifyLocalDirectoriesOutsideTx)
    // so mismatched source + subscriptionId always fails fast with 400 SOURCE_MISMATCH.
    const resolvedTarget = this.resolveCreatorTargetSubscriptions(creatorId, {
      source: parsed.source,
      subscriptionId: parsed.subscriptionId
    });
    const adapter = resolvedTarget.adapter;
    const reason = parsed.reason ?? `用户在更新雷达确认本地已有作品满足 ${adapter.source} 来源条目`;
    const now = new Date().toISOString();

    const identityService = new WorkIdentityService(this.db);
    const fulfillmentService = new ArchiveLocalFulfillmentService(this.db);

    // P1 Red-Team Fix: reject duplicate entryId or duplicate localWorkId within one batch
    const seenEntries = new Set<number>();
    const seenLocals = new Set<number>();
    for (const pair of parsed.items) {
      if (seenEntries.has(pair.entryId)) {
        throw new UpstreamRadarError(`批量签认中存在重复的快照条目 #${pair.entryId}。`, 'DUPLICATE_BATCH_ITEM', 400);
      }
      if (seenLocals.has(pair.localWorkId)) {
        throw new UpstreamRadarError(`批量签认中存在重复的本地副本 #${pair.localWorkId}，禁止将多条上游条目映射到同一副本。`, 'DUPLICATE_BATCH_ITEM', 400);
      }
      seenEntries.add(pair.entryId);
      seenLocals.add(pair.localWorkId);
    }

    // P1-2: Run all volume probes (deduplicated per volume) & filesystem stat checks OUTSIDE BEGIN IMMEDIATE!
    const preverifiedLocalFingerprints = this.preverifyLocalDirectoriesOutsideTx(
      creatorId,
      parsed.items.map((pair) => pair.localWorkId)
    );
    const hasVolumesTable = tableExists(this.db, 'storage_volumes');

    let confirmedCount = 0;
    let attachedPostCount = 0;
    let skippedAlreadyFulfilled = 0;
    const coMigratedSourceWorkIds: number[] = [];
    const confirmedOrFulfilledEntryIds: number[] = [];

    runInWriteTransaction(this.db, 'upstream_confirm_legacy_coverage', () => {
      const creator = this.db
        .prepare('SELECT id FROM archive_catalog_creators WHERE id=? AND is_active=1')
        .get(creatorId) as { id: number } | undefined;
      if (!creator) {
        throw new UpstreamRadarError(`规范博主 #${creatorId} 不存在或已停用。`, 'CREATOR_NOT_FOUND', 404);
      }

      const sub = (
        parsed.subscriptionId !== undefined
          ? this.db
              .prepare(
                `SELECT id, source_collection_id, collection_title, declared_work_count
                 FROM upstream_subscriptions
                 WHERE id=? AND source=? AND creator_id=? AND is_active=1`
              )
              .get(parsed.subscriptionId, adapter.source, creatorId)
          : this.db
              .prepare(
                `SELECT id, source_collection_id, collection_title, declared_work_count
                 FROM upstream_subscriptions
                 WHERE source=? AND creator_id=? AND is_active=1
                 ORDER BY id LIMIT 1`
              )
              .get(adapter.source, creatorId)
      ) as
        | { id: number; source_collection_id: string; collection_title: string; declared_work_count: number | null }
        | undefined;
      if (!sub) {
        throw new UpstreamRadarError(`博主 #${creatorId} 尚未订阅上游源 ${adapter.source}。`, 'SUBSCRIPTION_NOT_FOUND', 404);
      }

      // Ensure authoritative de-domained collection row exists
      this.db
        .prepare(
          `INSERT INTO archive_catalog_collections (
             creator_id, source, source_collection_id, title, source_url, declared_work_count, observed_at, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, NULL, ?, ?, 1, ?, ?)
           ON CONFLICT(source, source_collection_id) DO NOTHING`
        )
        .run(
          creatorId,
          adapter.source,
          sub.source_collection_id,
          sub.collection_title,
          sub.declared_work_count,
          now,
          now,
          now
        );
      const collection = this.db
        .prepare('SELECT id, creator_id FROM archive_catalog_collections WHERE source=? AND source_collection_id=?')
        .get(adapter.source, sub.source_collection_id) as { id: number; creator_id: number };
      if (collection.creator_id !== creatorId) {
        throw new UpstreamRadarError('合集归属与当前博主冲突。', 'COLLECTION_OWNER_MISMATCH', 409);
      }

      for (const pair of parsed.items) {
        const entry = this.db
          .prepare('SELECT * FROM upstream_catalog_entries WHERE id=? AND subscription_id=? AND is_active=1')
          .get(pair.entryId, sub.id) as SnapshotEntryRow | undefined;
        if (!entry) {
          throw new UpstreamRadarError(`上游快照条目 #${pair.entryId} 不存在或已失效。`, 'ENTRY_NOT_FOUND', 404);
        }

        const local = this.db
          .prepare(
            `SELECT l.id, l.work_id, l.post_id, l.relative_path, l.absolute_path, l.is_active, l.match_status, l.identity_policy,
                    f.creator_id, f.gallery_folder_id, f.relative_path AS folder_rel, f.is_active AS folder_active,
                    f.match_status AS folder_match_status, f.root_path AS folder_root_path, f.volume_id,
                    w.primary_local_work_id
             FROM archive_catalog_local_works l
             JOIN archive_catalog_local_creator_folders f ON f.id = l.local_creator_folder_id
             LEFT JOIN archive_catalog_works w ON w.id = l.work_id
             WHERE l.id=?`
          )
          .get(pair.localWorkId) as
          | {
              id: number;
              work_id: number | null;
              post_id: number | null;
              relative_path: string;
              absolute_path: string;
              is_active: number;
              match_status: string;
              identity_policy: string;
              creator_id: number | null;
              gallery_folder_id: number | null;
              folder_rel: string;
              folder_active: number;
              folder_match_status: string;
              folder_root_path: string | null;
              volume_id: number | null;
              primary_local_work_id: number | null;
            }
          | undefined;

        if (
          !local ||
          local.is_active !== 1 ||
          local.folder_active !== 1 ||
          local.folder_match_status !== 'matched' ||
          local.match_status !== 'matched' ||
          local.creator_id !== creatorId ||
          local.work_id === null
        ) {
          throw new UpstreamRadarError(
            `本地副本 #${pair.localWorkId} 无效、未匹配或不属于当前博主。`,
            'INVALID_LOCAL_WORK',
            409
          );
        }

        // P1 Red-Team Fix: enforce server-side policy guards even if client bypasses UI filters
        if (local.identity_policy === 'local_only') {
          throw new UpstreamRadarError(
            `本地副本 #${local.id} 已标记为仅本地（local_only），禁止通过批量签认关联上游来源。`,
            'LOCAL_ONLY_BLOCKED',
            409
          );
        }

        // P1-2: Pure DB TOCTOU fingerprint verification inside BEGIN IMMEDIATE (zero disk I/O!)
        const volId = local.volume_id ?? PRIMARY_VOLUME_ID;
        const volRow = hasVolumesTable
          ? (this.db
              .prepare('SELECT id, root_path, is_enabled, canonical_root_key, identity_meta_json FROM storage_volumes WHERE id = ?')
              .get(volId) as StorageVolumeMetaRow | undefined)
          : undefined;
        if (volRow && volRow.is_enabled === 0) {
          throw new UpstreamRadarError('所属存储卷已停用，已中止批量签认。', 'VOLUME_DISABLED', 409);
        }
        const expectedFingerprint = preverifiedLocalFingerprints.get(local.id);
        const currentFingerprint = computeLocalDirectoryFingerprint(local, volRow);
        if (!expectedFingerprint || expectedFingerprint !== currentFingerprint) {
          throw new UpstreamRadarError(
            `本地副本 #${local.id} 的目录或存储卷状态在事务期间已变化，请刷新后重试。`,
            'LOCAL_STATE_DRIFTED',
            409
          );
        }

        const workId = local.work_id;
        assertWorkNotRemoved(this.db, workId);
        if (local.primary_local_work_id !== null && local.primary_local_work_id !== local.id) {
          throw new UpstreamRadarError(
            `作品 #${workId} 已明确指定主本地副本 #${local.primary_local_work_id}，禁止对非主副本 #${local.id} 直接签认。`,
            'NON_PRIMARY_LOCAL_COPY_BLOCKED',
            409
          );
        }

        const explicitBlock = this.db
          .prepare(
            `SELECT id FROM archive_catalog_work_decisions
             WHERE work_id=? AND ((kind='different_work' AND state='active') OR (kind IN ('same_work','unique_name') AND state='revoked'))
             LIMIT 1`
          )
          .get(workId);
        if (explicitBlock) {
          throw new UpstreamRadarError(
            `作品 #${workId} 存在明确排除或已撤销的身份决定，禁止批量自动签认。`,
            'EXPLICIT_IDENTITY_BLOCK',
            409
          );
        }

        // P1-3: Check existing source_binding state once (handle revoked, work mismatch, or already-active replay!)
        const existingBinding = this.db
          .prepare(
            `SELECT b.work_id, d.state
             FROM archive_catalog_source_bindings b
             JOIN archive_catalog_work_decisions d ON d.id = b.decision_id
             WHERE b.collection_id=? AND b.source_work_id=?`
          )
          .get(collection.id, entry.entry_key) as { work_id: number; state: string } | undefined;
        if (existingBinding) {
          if (existingBinding.state !== 'active') {
            throw new UpstreamRadarError(
              `上游条目 ${entry.entry_key} 此前绑定已被撤销，禁止批量重建。`,
              'SOURCE_BINDING_REVOKED',
              409
            );
          }
          if (existingBinding.work_id !== workId) {
            throw new UpstreamRadarError(
              `上游条目 ${entry.entry_key} 已明确绑定到其他权威作品 #${existingBinding.work_id}，禁止合并 Work。`,
              'EXISTING_WORK_MERGE_UNSUPPORTED',
              409
            );
          }
        }

        // 1. Resolve and attach live post_id when NULL (4,720/4,721 real legacy rows),
        //    and verify PR #54 usable indexed media + unambiguous folder ownership for BOTH NULL and non-NULL post_id.
        const hasMediaTrashTable = tableExists(this.db, 'media_trash_entries');
        if (local.gallery_folder_id === null) {
          throw new UpstreamRadarError(
            `本地副本 #${local.id} 缺少图库目录映射，无法关联在线媒体索引。`,
            'LEGACY_POST_UNRESOLVABLE',
            409
          );
        }
        const competingOwner = this.db
          .prepare(
            `SELECT 1
             FROM archive_catalog_local_creator_folders cf
             WHERE cf.gallery_folder_id = ?
               AND cf.is_active = 1
               AND cf.match_status = 'matched'
               AND cf.creator_id IS NOT NULL
               AND cf.creator_id <> ?
             LIMIT 1`
          )
          .get(local.gallery_folder_id, creatorId);
        if (competingOwner) {
          throw new UpstreamRadarError(
            `本地副本 #${local.id} 所在图库目录存在多博主归属冲突，已拒绝自动签认。`,
            'LEGACY_POST_UNRESOLVABLE',
            409
          );
        }

        if (local.post_id === null) {
          const fRel = local.folder_rel.replaceAll('\\', '/').replace(/\/+$/u, '');
          const wRel = local.relative_path.replaceAll('\\', '/').replace(/^\/+|\/+$/gu, '');
          const expectedSourcePath = fRel ? `${fRel}/${wRel}` : wRel;
          const slashVariants = [
            expectedSourcePath,
            `${expectedSourcePath}/`,
            expectedSourcePath.replaceAll('/', '\\'),
            `${expectedSourcePath.replaceAll('/', '\\')}\\`
          ];

          const competingLocal = this.db
            .prepare(
              `SELECT lw.id, lw.relative_path, cf.relative_path AS folder_rel
               FROM archive_catalog_local_creator_folders cf
               JOIN archive_catalog_local_works lw ON lw.local_creator_folder_id = cf.id
               WHERE cf.gallery_folder_id = ?
                 AND cf.volume_id = ?
                 AND lw.is_active = 1
                 AND lw.id <> ?`
            )
            .all(local.gallery_folder_id, local.volume_id ?? PRIMARY_VOLUME_ID, local.id) as Array<{
            id: number;
            relative_path: string;
            folder_rel: string;
          }>;
          const hasCompetingCopy = competingLocal.some((row) => {
            const cfRel = row.folder_rel.replaceAll('\\', '/').replace(/\/+$/u, '');
            const cwRel = row.relative_path.replaceAll('\\', '/').replace(/^\/+|\/+$/gu, '');
            return `${cfRel}/${cwRel}` === expectedSourcePath;
          });
          if (hasCompetingCopy) {
            throw new UpstreamRadarError(
              `本地副本 #${local.id} 所在目录存在同路径竞争副本，已拒绝自动签认。`,
              'LEGACY_POST_UNRESOLVABLE',
              409
            );
          }

          const livePosts = this.db
            .prepare(
              hasMediaTrashTable
                ? `SELECT p.id
                   FROM posts p
                   JOIN folders pf ON pf.id = p.folder_id
                   WHERE p.folder_id=? AND pf.role='normal' AND pf.volume_id=?
                     AND p.source_path IN (?,?,?,?)
                     AND p.is_deleted=0 AND p.deleted_at IS NULL AND p.is_trashed=0
                     AND NOT EXISTS (SELECT 1 FROM archive_catalog_local_works occ WHERE occ.post_id = p.id AND occ.id <> ?)
                     AND ${postHasActiveIndexedMediaSql('p', 'pf')}`
                : `SELECT p.id
                   FROM posts p
                   JOIN folders pf ON pf.id = p.folder_id
                   WHERE p.folder_id=? AND pf.role='normal' AND pf.volume_id=?
                     AND p.source_path IN (?,?,?,?)
                     AND p.is_deleted=0 AND p.is_trashed=0
                     AND NOT EXISTS (SELECT 1 FROM archive_catalog_local_works occ WHERE occ.post_id = p.id AND occ.id <> ?)
                     AND EXISTS (
                       SELECT 1 FROM post_items pi
                       CROSS JOIN images i ON i.id = pi.image_id
                       WHERE pi.post_id = p.id AND i.is_deleted = 0 AND i.is_trashed = 0
                     )`
            )
            .all(
              local.gallery_folder_id,
              local.volume_id ?? PRIMARY_VOLUME_ID,
              ...slashVariants,
              local.id
            ) as Array<{ id: number }>;

          if (livePosts.length !== 1) {
            throw new UpstreamRadarError(
              `本地副本 #${local.id} 无法唯一反查到含有效媒体的在线 Post（命中 ${livePosts.length} 条），已拒绝签认。`,
              'LEGACY_POST_UNRESOLVABLE',
              409
            );
          }
          identityService.attachPost(local.id, livePosts[0]!.id);
          attachedPostCount += 1;
        } else {
          const validLinkedPost = this.db
            .prepare(
              hasMediaTrashTable
                ? `SELECT 1
                   FROM posts p
                   JOIN folders pf ON pf.id = p.folder_id
                   WHERE p.id = ? AND pf.role = 'normal' AND pf.volume_id = ?
                     AND p.folder_id = ?
                     AND p.is_deleted = 0 AND p.deleted_at IS NULL AND p.is_trashed = 0
                     AND ${postHasActiveIndexedMediaSql('p', 'pf')}
                   LIMIT 1`
                : `SELECT 1
                   FROM posts p
                   JOIN folders pf ON pf.id = p.folder_id
                   WHERE p.id = ? AND pf.role = 'normal' AND pf.volume_id = ?
                     AND p.folder_id = ?
                     AND p.is_deleted = 0 AND p.is_trashed = 0
                     AND EXISTS (
                       SELECT 1 FROM post_items pi
                       CROSS JOIN images i ON i.id = pi.image_id
                       WHERE pi.post_id = p.id AND i.is_deleted = 0 AND i.is_trashed = 0
                     )
                   LIMIT 1`
            )
            .get(local.post_id, local.volume_id ?? PRIMARY_VOLUME_ID, local.gallery_folder_id);
          if (!validLinkedPost) {
            throw new UpstreamRadarError(
              `本地副本 #${local.id} 关联的展示记录暂无有效媒体索引（可能已移入回收站、跨卷或仅含附件），已拒绝签认。`,
              'LOCAL_WORK_NOT_INDEXED',
              409
            );
          }
        }

        // 2. Capture ALL sibling active source_works (e.g. Costuan) relying on legacyLocalCoverageSql
        //    BEFORE inserting any decision row referencing local.id!
        const siblingLegacySources = this.db
          .prepare(
            `SELECT s.id, s.source, s.source_work_id
             FROM archive_catalog_source_works s
             WHERE s.work_id=? AND s.is_active=1
               AND ${legacyLocalCoverageSql('s')}
               AND NOT ${fulfillmentValidSql('s')}
             ORDER BY s.id`
          )
          .all(workId) as Array<{ id: number; source: string; source_work_id: string }>;

        // Pre-validate sibling tasks before making any mutation
        const siblingTaskMap = new Map<number, number[]>();
        for (const sib of siblingLegacySources) {
          const tasks = this.db
            .prepare('SELECT id, status FROM archive_catalog_download_tasks WHERE source_work_id=? ORDER BY id')
            .all(sib.id) as Array<{ id: number; status: string }>;
          if (tasks.some((t) => t.status === 'claimed' || t.status === 'downloading')) {
            throw new UpstreamRadarError(
              `同作品既有来源（${sib.source} #${sib.source_work_id}）存在活动下载任务，已中止签认防冲突。`,
              'ACTIVE_SIBLING_DOWNLOAD',
              409
            );
          }
          siblingTaskMap.set(
            sib.id,
            tasks.map((t) => Number(t.id))
          );
        }

        // 3. Ensure explicit identity decision on (workId, local.id) required by ArchiveLocalFulfillmentService.accept()
        const existingIdentityDecision = this.db
          .prepare(
            `SELECT id FROM archive_catalog_work_decisions
             WHERE work_id=? AND local_work_id=? AND state='active'
               AND kind IN ('same_work','manual','local_only','source_mapping')
             LIMIT 1`
          )
          .get(workId, local.id) as { id: number } | undefined;

        if (!existingIdentityDecision) {
          const sameWorkKey = `upstream:legacy-same-work:${workId}:${local.id}`;
          const sameWorkPayload = JSON.stringify({
            origin: 'upstream-radar-legacy-confirm',
            workId,
            localWorkId: local.id,
            source: adapter.source
          });
          const priorKey = this.db
            .prepare('SELECT id, state FROM archive_catalog_work_decisions WHERE decision_key=?')
            .get(sameWorkKey) as { id: number; state: string } | undefined;
          if (priorKey && priorKey.state !== 'active') {
            throw new UpstreamRadarError(
              `本地副本 #${local.id} 的同作品身份决定此前已被撤销，不能自动重建。`,
              'IDENTITY_DECISION_REVOKED',
              409
            );
          }
          if (!priorKey) {
            this.db
              .prepare(
                `INSERT INTO archive_catalog_work_decisions (
                   decision_key, kind, work_id, local_work_id, source_work_id, reason, payload_json, state, created_at
                 ) VALUES (?, 'same_work', ?, ?, NULL, ?, ?, 'active', ?)`
              )
              .run(sameWorkKey, workId, local.id, reason, sameWorkPayload, now);
          }
        }

        // 4. Materialize, reactivate (P1-3), or re-confirm drifted (§5.2) authoritative source_work attached directly to workId
        const currentDecl = buildCanonicalDeclarationSnapshot({
          entryKey: entry.entry_key,
          sourceOrder: entry.source_order,
          title: entry.clean_title,
          mediaSummary: entry.media_summary,
          declaredImages: entry.declared_images,
          declaredVideos: entry.declared_videos,
          declaredBytes: entry.declared_bytes
        });

        let existingSw = this.db
          .prepare(
            `SELECT id, work_id, source_work_id, source_order, source_order_label, source_title, raw_title,
                    media_summary, metadata_json, is_active, ${fulfillmentValidSql('s')} AS fulfilled
             FROM archive_catalog_source_works s
             WHERE s.collection_id=? AND s.source_work_id=?`
          )
          .get(collection.id, entry.entry_key) as
          | {
              id: number;
              work_id: number;
              source_work_id: string;
              source_order: number | null;
              source_order_label: string | null;
              source_title: string;
              raw_title: string | null;
              media_summary: string | null;
              metadata_json: string | null;
              is_active: number;
              fulfilled: number;
            }
          | undefined;

        if (existingSw && existingSw.work_id !== workId) {
          throw new UpstreamRadarError(
            `上游条目 ${entry.entry_key} 已绑定到其他权威作品 #${existingSw.work_id}，禁止合并 Work。`,
            'EXISTING_WORK_MERGE_UNSUPPORTED',
            409
          );
        }

        // §5.2 [P1-5 + P1-6 + P1-R2-1]: Evaluate substantive declaration drift on:
        // 1) Same-key rows that still satisfy an active fulfillment (whether active or reactivating inactive;
        //    unfulfilled rows refresh declaration directly on confirm without forcing fingerprint),
        // 2) Orphaned order-collision fulfilled rows (source_order IS NOT NULL), and
        // 3) Orphaned unnumbered fulfilled rows (source_order IS NULL, e.g. unnum:<hash> expansion),
        // in 100% symmetry with reconcileSubscriptionsBatch so stale previews fail closed (409) without UI deadlock.
        const sameKeyDriftFields = existingSw
          ? detectSubstantiveDeclarationDrift(
              buildCanonicalDeclarationSnapshot({
                entryKey: existingSw.source_work_id,
                sourceOrder: existingSw.source_order,
                title: existingSw.source_title,
                mediaSummary: existingSw.media_summary,
                metadataJson: existingSw.metadata_json
              }),
              currentDecl
            )
          : [];
        const hasSameKeyDrift = Boolean(existingSw && existingSw.fulfilled === 1 && sameKeyDriftFields.length > 0);

        let hasOrphanedOrderDrift = false;
        let hasOrphanedUnnumberedDrift = false;
        if (!existingSw || existingSw.fulfilled !== 1) {
          if (entry.source_order !== null) {
            const sameOrderFulfilledRows = this.db
              .prepare(
                `SELECT s.id, s.work_id, s.source_work_id, s.source_order, s.source_title, s.media_summary, s.metadata_json
                 FROM archive_catalog_source_works s
                 WHERE s.collection_id=? AND s.source_order=? AND s.is_active=1 AND ${fulfillmentValidSql('s')}`
              )
              .all(collection.id, entry.source_order) as Array<{
              id: number;
              work_id: number;
              source_work_id: string;
              source_order: number | null;
              source_title: string;
              media_summary: string | null;
              metadata_json: string | null;
            }>;
            if (sameOrderFulfilledRows.length > 0) {
              const activeEntriesForSub = this.db
                .prepare(
                  `SELECT entry_key, source_order, clean_title, media_summary, declared_images, declared_videos, declared_bytes
                   FROM upstream_catalog_entries
                   WHERE subscription_id=? AND is_active=1`
                )
                .all(sub.id) as Array<{
                entry_key: string;
                source_order: number | null;
                clean_title: string;
                media_summary: string | null;
                declared_images: number | null;
                declared_videos: number | null;
                declared_bytes: number | null;
              }>;
              const activeEntryMap = new Map(activeEntriesForSub.map((r) => [r.entry_key, r]));
              const supersededWorkIds = new Set<number>();
              for (const sw of sameOrderFulfilledRows) {
                const activeMatch = activeEntryMap.get(sw.source_work_id);
                if (!activeMatch) continue;
                const matchDrift = detectSubstantiveDeclarationDrift(
                  buildCanonicalDeclarationSnapshot({
                    entryKey: sw.source_work_id,
                    sourceOrder: sw.source_order,
                    title: sw.source_title,
                    mediaSummary: sw.media_summary,
                    metadataJson: sw.metadata_json
                  }),
                  buildCanonicalDeclarationSnapshot({
                    entryKey: activeMatch.entry_key,
                    sourceOrder: activeMatch.source_order,
                    title: activeMatch.clean_title,
                    mediaSummary: activeMatch.media_summary,
                    declaredImages: activeMatch.declared_images,
                    declaredVideos: activeMatch.declared_videos,
                    declaredBytes: activeMatch.declared_bytes
                  })
                );
                if (matchDrift.length === 0) {
                  supersededWorkIds.add(sw.work_id);
                }
              }
              hasOrphanedOrderDrift = sameOrderFulfilledRows.some(
                (sw) => !activeEntryMap.has(sw.source_work_id) && !supersededWorkIds.has(sw.work_id)
              );
            }
          } else {
            const unnumberedFulfilledRows = this.db
              .prepare(
                `SELECT s.id, s.work_id, s.source_work_id, s.source_order, s.source_title, s.media_summary, s.metadata_json
                 FROM archive_catalog_source_works s
                 WHERE s.collection_id=? AND s.source_order IS NULL AND s.is_active=1 AND ${fulfillmentValidSql('s')}`
              )
              .all(collection.id) as Array<{
              id: number;
              work_id: number;
              source_work_id: string;
              source_order: number | null;
              source_title: string;
              media_summary: string | null;
              metadata_json: string | null;
            }>;
            if (unnumberedFulfilledRows.length > 0) {
              const activeEntriesForSub = this.db
                .prepare(
                  `SELECT entry_key, source_order, clean_title, media_summary, declared_images, declared_videos, declared_bytes
                   FROM upstream_catalog_entries
                   WHERE subscription_id=? AND is_active=1`
                )
                .all(sub.id) as Array<{
                entry_key: string;
                source_order: number | null;
                clean_title: string;
                media_summary: string | null;
                declared_images: number | null;
                declared_videos: number | null;
                declared_bytes: number | null;
              }>;
              const activeEntryMap = new Map(activeEntriesForSub.map((r) => [r.entry_key, r]));
              const supersededWorkIds = new Set<number>();
              for (const sw of unnumberedFulfilledRows) {
                const activeMatch = activeEntryMap.get(sw.source_work_id);
                if (!activeMatch) continue;
                const matchDrift = detectSubstantiveDeclarationDrift(
                  buildCanonicalDeclarationSnapshot({
                    entryKey: sw.source_work_id,
                    sourceOrder: sw.source_order,
                    title: sw.source_title,
                    mediaSummary: sw.media_summary,
                    metadataJson: sw.metadata_json
                  }),
                  buildCanonicalDeclarationSnapshot({
                    entryKey: activeMatch.entry_key,
                    sourceOrder: activeMatch.source_order,
                    title: activeMatch.clean_title,
                    mediaSummary: activeMatch.media_summary,
                    declaredImages: activeMatch.declared_images,
                    declaredVideos: activeMatch.declared_videos,
                    declaredBytes: activeMatch.declared_bytes
                  })
                );
                if (matchDrift.length === 0) {
                  supersededWorkIds.add(sw.work_id);
                }
              }
              hasOrphanedUnnumberedDrift = unnumberedFulfilledRows.some((sw) => {
                if (activeEntryMap.has(sw.source_work_id) || supersededWorkIds.has(sw.work_id)) return false;
                const prevDecl = buildCanonicalDeclarationSnapshot({
                  entryKey: sw.source_work_id,
                  sourceOrder: sw.source_order,
                  title: sw.source_title,
                  mediaSummary: sw.media_summary,
                  metadataJson: sw.metadata_json
                });
                const matchesTarget =
                  sw.work_id === workId ||
                  (prevDecl.normalizedTitle.length > 0 && prevDecl.normalizedTitle === currentDecl.normalizedTitle);
                return matchesTarget && detectSubstantiveDeclarationDrift(prevDecl, currentDecl).length > 0;
              });
            }
          }
        }

        if (
          pair.expectedDeclarationFingerprint !== undefined &&
          pair.expectedDeclarationFingerprint !== currentDecl.fingerprint
        ) {
          throw new UpstreamRadarError(
            `上游条目 ${entry.entry_key} 的来源声明在预览后已再次变化，请刷新对账后再确认。`,
            'DECLARATION_CHANGED_SINCE_PREVIEW',
            409
          );
        }
        if ((hasSameKeyDrift || hasOrphanedOrderDrift || hasOrphanedUnnumberedDrift) && !pair.expectedDeclarationFingerprint) {
          throw new UpstreamRadarError(
            `上游条目 ${entry.entry_key} 检测到来源声明变化，必须携带当前预览的声明指纹进行人工二次确认。`,
            'DECLARATION_CONFIRMATION_REQUIRED',
            409
          );
        }

        const buildSourceWorkMetadataJson = (existingRaw?: string | null): string => {
          let baseObj: Record<string, unknown> = {};
          if (existingRaw) {
            try {
              const parsedMeta = JSON.parse(existingRaw);
              if (parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)) {
                baseObj = parsedMeta as Record<string, unknown>;
              }
            } catch {
              baseObj = {};
            }
          }
          return JSON.stringify({
            ...baseObj,
            orderCollision: entry.order_collision === 1,
            fromSnapshotEntryId: entry.id,
            declaredImages: currentDecl.declaredImages,
            declaredVideos: currentDecl.declaredVideos,
            declaredBytes: currentDecl.declaredBytes,
            declarationFingerprint: currentDecl.fingerprint
          });
        };

        let sourceWorkId: number;
        if (existingSw) {
          sourceWorkId = existingSw.id;
          // [P1-6] Refresh declaration fields whenever the existing row has drifted, was inactive,
          // or is currently unfulfilled (fulfilled = 0), without revoking historical decisions/fulfillments.
          // Preserve untouched active+fulfilled rows with zero substantive drift for idempotent replay.
          if (hasSameKeyDrift || existingSw.is_active !== 1 || existingSw.fulfilled !== 1) {
            this.db
              .prepare(
                `UPDATE archive_catalog_source_works
                 SET source_order = ?, source_order_label = ?, source_title = ?, raw_title = ?,
                     media_summary = ?, metadata_json = ?, is_active = 1, last_seen_at = ?
                 WHERE id = ?`
              )
              .run(
                entry.source_order,
                entry.source_order_label,
                entry.clean_title,
                entry.raw_title,
                entry.media_summary,
                buildSourceWorkMetadataJson(existingSw.metadata_json),
                now,
                sourceWorkId
              );
            const refreshed = this.db
              .prepare(`SELECT ${fulfillmentValidSql('s')} AS fulfilled FROM archive_catalog_source_works s WHERE s.id = ?`)
              .get(sourceWorkId) as { fulfilled: number };
            existingSw = { ...existingSw, is_active: 1, fulfilled: refreshed.fulfilled };
          }
        } else {
          const insertedSw = this.db
            .prepare(
              `INSERT INTO archive_catalog_source_works (
                 work_id, collection_id, source, source_work_id, source_order, source_order_label,
                 source_title, raw_title, media_summary, metadata_json, is_active, first_seen_at, last_seen_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
            )
            .run(
              workId,
              collection.id,
              adapter.source,
              entry.entry_key,
              entry.source_order,
              entry.source_order_label,
              entry.clean_title,
              entry.raw_title,
              entry.media_summary,
              buildSourceWorkMetadataJson(null),
              entry.first_seen_at,
              now
            );
          sourceWorkId = Number(insertedSw.lastInsertRowid);
          existingSw = {
            id: sourceWorkId,
            work_id: workId,
            source_work_id: entry.entry_key,
            source_order: entry.source_order,
            source_order_label: entry.source_order_label,
            source_title: entry.clean_title,
            raw_title: entry.raw_title,
            media_summary: entry.media_summary,
            metadata_json: buildSourceWorkMetadataJson(null),
            is_active: 1,
            fulfilled: 0
          };
        }

        // P1-3: Bind source explicitly to workId only when not already actively bound to workId;
        // request-scoped key prevents dynamic-reason payload mismatch conflicts on replays.
        if (!existingBinding) {
          identityService.bindSource({
            workId,
            collectionId: collection.id,
            sourceWorkId: entry.entry_key,
            reason,
            key: `upstream:bind:${parsed.requestKey}:${adapter.source}:${collection.id}:${entry.entry_key}`
          });
        }

        // 5. Accept version for this upstream source_work (zero disk I/O via preverifiedOnlineLocalWorkId)
        if (existingSw.fulfilled === 1) {
          skippedAlreadyFulfilled += 1;
        } else {
          const swTasks = this.db
            .prepare('SELECT id, status FROM archive_catalog_download_tasks WHERE source_work_id=? ORDER BY id')
            .all(sourceWorkId) as Array<{ id: number; status: string }>;
          if (swTasks.some((t) => t.status === 'claimed' || t.status === 'downloading')) {
            throw new UpstreamRadarError(`来源条目 ${entry.entry_key} 存在活动下载任务。`, 'ACTIVE_DOWNLOAD', 409);
          }
          fulfillmentService.accept({
            decisionKey: `upstream:accept:${parsed.requestKey}:${sourceWorkId}`,
            sourceWorkId,
            localWorkId: local.id,
            taskIds: swTasks.map((t) => Number(t.id)),
            reason,
            preverifiedOnlineLocalWorkId: local.id
          });
          confirmedCount += 1;
        }
        confirmedOrFulfilledEntryIds.push(entry.id);

        // 6. Co-migrate EVERY sibling legacy-covered source (e.g. Costuan) in the SAME transaction (zero disk I/O)!
        for (const sib of siblingLegacySources) {
          if (sib.id === sourceWorkId) continue;
          const sibTasks = siblingTaskMap.get(sib.id) ?? [];
          fulfillmentService.accept({
            decisionKey: `upstream:co-migrate:${parsed.requestKey}:${sib.id}`,
            sourceWorkId: sib.id,
            localWorkId: local.id,
            taskIds: sibTasks,
            reason: `协同迁移：确认跨源本地副本满足 ${adapter.source} 条目，同步保持既有 ${sib.source} 来源覆盖连续性`,
            preverifiedOnlineLocalWorkId: local.id
          });
          coMigratedSourceWorkIds.push(sib.id);
        }
      }

      // R78-07a: Eagerly cancel any obsolete pre-staging tasks for entries now authoritatively fulfilled.
      if (confirmedOrFulfilledEntryIds.length > 0) {
        cancelObsoletePreStagingTasksForEntriesInTx(
          this.db,
          confirmedOrFulfilledEntryIds,
          'STALE_ENTRY_FULFILLED: 条目已确认本地拥有，自动取消待转存任务',
          now
        );
      }
    });

    invalidateGalleryStatisticsCache();
    invalidateUpstreamRadarCache();
    return {
      source: adapter.source,
      creatorId,
      requestKey: parsed.requestKey,
      confirmedCount,
      attachedPostCount,
      coMigratedSiblingCount: coMigratedSourceWorkIds.length,
      coMigratedSourceWorkIds,
      skippedAlreadyFulfilled
    };
  }
}
