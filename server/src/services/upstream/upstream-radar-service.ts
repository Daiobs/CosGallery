import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

import { databaseManager, runInWriteTransaction } from '../../db/database.js';
import { tableExists } from '../../db/schema-compat.js';
import { normalizeCreatorIdentity } from '../../utils/creator-identity.js';
import { createWorkTitleParser } from '../../utils/work-title.js';
import {
  ArchiveLocalFulfillmentService,
  fulfillmentValidSql,
  legacyLocalCoverageSql
} from '../archive-local-fulfillment-service.js';
import { invalidateGalleryStatisticsCache } from '../gallery-statistics-cache.js';
import { WorkIdentityService } from '../work-identity-service.js';
import { assertWorkNotRemoved } from '../work-removal-guards.js';
import { getUpstreamAdapter, listRegisteredUpstreamAdapters } from './ecytt-adapter.js';
import { evaluateParseCircuitBreaker, parseEcyttCollectionTitle } from './ecytt-parser.js';
import type { UpstreamAdapterExecutionContext, UpstreamSourceAdapter, UpstreamSourceRuntimeConfig } from './upstream-adapter.js';
import {
  formatCanonicalPostCollectionId,
  formatCanonicalPostCreatorSourceId,
  normalizeMirrorDomain,
  UpstreamNetworkError,
  type DnsLookupFn,
  type FetchLike
} from './upstream-network.js';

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
  candidates: ColdStartCandidateCreator[];
}

export interface ColdStartPreviewResult {
  source: string;
  resolvedDomain: string;
  pagesFetched: number;
  totalIndexPosts: number;
  exactUniqueCount: number;
  ambiguousCount: number;
  unmatchedCount: number;
  alreadyBoundCount: number;
  items: ColdStartBindingCandidate[];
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
  outcomes: UpstreamSyncSubscriptionOutcome[];
}

export type ReconciliationBucket = 'confirmed_satisfied' | 'likely_owned_unaccepted' | 'net_missing';

export type LikelyOwnedSubKind = 'local_exact_match' | 'other_source_only_match' | 'ambiguous_local_candidate';

export interface ReconciledLocalCandidate {
  workId: number;
  workTitle: string;
  localWorkId: number | null;
  folderName: string | null;
  postId: number | null;
  resolvablePostId: number | null;
  hasLiveMedia: boolean;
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
  bucket: ReconciliationBucket;
  subKind: LikelyOwnedSubKind | null;
  canOneClickConfirm: boolean;
  reason: string;
  recommendedLocalWorkId: number | null;
  legacyCostuanCoMigrationCount: number;
  candidates: ReconciledLocalCandidate[];
  collectionUrl: string | null;
}

export interface CreatorReconciliationResult {
  source: string;
  subscriptionId: number;
  creatorId: number;
  creatorName: string;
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
    netMissing: number;
    totalLegacyCostuanCoMigrations: number;
  };
  buckets: {
    netMissing: ReconciledUpstreamEntry[];
    likelyOwnedUnaccepted: ReconciledUpstreamEntry[];
    confirmedSatisfied: ReconciledUpstreamEntry[];
  };
}

export interface UpstreamRadarOverviewItem {
  subscriptionId: number;
  source: string;
  creatorId: number;
  creatorName: string;
  preference: string | null;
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

export interface UpstreamRadarSummary {
  enabledSources: number;
  subscribedCreators: number;
  totalNetMissing: number;
  creatorsWithNetMissing: number;
  totalLikelyOwned: number;
  totalLikelyOwnedConfirmable: number;
  circuitOpenCount: number;
  lastSyncedAt: string | null;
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

export const confirmLegacyCoverageSchema = z
  .object({
    source: z.string().trim().min(1).max(60),
    requestKey: z.string().trim().min(1).max(160),
    reason: z.string().trim().min(1).max(1000).optional(),
    items: z
      .array(
        z
          .object({
            entryId: z.number().int().positive(),
            localWorkId: z.number().int().positive()
          })
          .strict()
      )
      .min(1)
      .max(500)
  })
  .strict();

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
  const ma = Date.parse(a.endsWith('Z') ? a : `${a}Z`);
  const mb = Date.parse(b.endsWith('Z') ? b : `${b}Z`);
  if (Number.isFinite(ma) && Number.isFinite(mb)) return ma - mb;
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
    const domains = parseJsonStringArray(row.mirror_domains_json, []);
    const active = row.active_domain ?? domains[0] ?? null;
    result.set(row.source, { activeDomain: active, mirrorDomains: domains });
  }
  return result;
}

export class UpstreamRadarService {
  private static readonly activeSyncs = new Map<string, Promise<UpstreamSyncResult>>();

  constructor(
    private readonly db: DatabaseSync = databaseManager.connection,
    private readonly networkOverrides: { fetchImpl?: FetchLike; dnsLookupImpl?: DnsLookupFn } = {}
  ) {}

  static async waitForIdle(): Promise<void> {
    await Promise.allSettled([...UpstreamRadarService.activeSyncs.values()]);
  }

  private requireAdapter(source: string): UpstreamSourceAdapter {
    const normalized = source.trim().toLowerCase();
    const adapter = getUpstreamAdapter(normalized);
    if (!adapter) {
      throw new UpstreamRadarError(`不支持的上游资源站适配器：${source}`, 'UNSUPPORTED_SOURCE', 404);
    }
    return adapter;
  }

  private mapSourceRow(adapter: UpstreamSourceAdapter, row: UpstreamSourceRow | undefined): UpstreamSourceSummaryView {
    const mirrorDomains = parseJsonStringArray(row?.mirror_domains_json, []);
    const activeDomain = row?.active_domain && mirrorDomains.includes(row.active_domain)
      ? row.active_domain
      : (mirrorDomains[0] ?? null);
    const subStats = tableExists(this.db, 'upstream_subscriptions')
      ? (this.db
          .prepare(
            `SELECT COUNT(*) AS total, SUM(CASE WHEN circuit_breaker_tripped=1 THEN 1 ELSE 0 END) AS circuitOpen
             FROM upstream_subscriptions WHERE source=? AND is_active=1`
          )
          .get(adapter.source) as { total: number; circuitOpen: number | null })
      : { total: 0, circuitOpen: 0 };

    return {
      source: adapter.source,
      adapterKind: row?.adapter_kind ?? adapter.adapterKind,
      displayName: row?.display_name ?? adapter.defaultDisplayName,
      enabled: row ? row.enabled === 1 : false,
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
    return listRegisteredUpstreamAdapters().map((adapter) => this.mapSourceRow(adapter, bySource.get(adapter.source)));
  }

  getSourceConfig(source: string): UpstreamSourceSummaryView {
    const adapter = this.requireAdapter(source);
    const row = tableExists(this.db, 'upstream_sources')
      ? (this.db.prepare('SELECT * FROM upstream_sources WHERE source=?').get(adapter.source) as UpstreamSourceRow | undefined)
      : undefined;
    return this.mapSourceRow(adapter, row);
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
   */
  async previewColdStartBindings(source: string, signal?: AbortSignal): Promise<ColdStartPreviewResult> {
    const adapter = this.requireAdapter(source);
    const config = this.getSourceConfig(adapter.source);
    if (!config.mirrorDomains.length) {
      throw new UpstreamRadarError('请先配置至少一个可用的上游 HTTPS 镜像域名后再扫描目录索引。', 'MISSING_MIRROR_DOMAINS', 400);
    }

    const fetched = await adapter.fetchIndex(this.buildAdapterContext(config, signal));

    if (fetched.resolvedDomain && fetched.resolvedDomain !== config.activeDomain) {
      runInWriteTransaction(this.db, 'upstream_persist_resolved_domain', () => {
        this.ensureSourceRowExistsInTx(adapter);
        this.db
          .prepare('UPDATE upstream_sources SET active_domain=?, updated_at=? WHERE source=?')
          .run(fetched.resolvedDomain, new Date().toISOString(), adapter.source);
        this.markResourceCatalogDirtyForSource(adapter.source);
      });
    }

    const creators = this.db
      .prepare(
        `SELECT c.id, c.canonical_name, c.normalized_name,
           (SELECT COUNT(DISTINCT lw.work_id)
            FROM archive_catalog_local_works lw
            JOIN archive_catalog_local_creator_folders lf ON lf.id = lw.local_creator_folder_id
            WHERE lf.creator_id = c.id AND lf.is_active = 1 AND lw.is_active = 1 AND lw.work_id IS NOT NULL) AS localWorkCount
         FROM archive_catalog_creators c
         WHERE c.is_active = 1
         ORDER BY c.id`
      )
      .all() as Array<{ id: number; canonical_name: string; normalized_name: string; localWorkCount: number }>;

    const aliases = this.db
      .prepare(
        `SELECT a.creator_id, a.normalized_alias
         FROM archive_catalog_creator_aliases a
         JOIN archive_catalog_creators c ON c.id = a.creator_id
         WHERE c.is_active = 1`
      )
      .all() as Array<{ creator_id: number; normalized_alias: string }>;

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

    let exactUniqueCount = 0;
    let ambiguousCount = 0;
    let unmatchedCount = 0;
    let alreadyBoundCount = 0;

    const items: ColdStartBindingCandidate[] = fetched.items.map((post) => {
      const bound = existingSubByPostId.get(post.wpPostId);
      const collectionUrl = adapter.buildCollectionUrl(fetched.resolvedDomain, post.sourceCollectionId);
      if (bound) {
        alreadyBoundCount += 1;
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

      if (candidates.length === 1) {
        confidence = 'exact_unique';
        defaultSelected = true;
        recommendedCreatorId = candidates[0]!.creatorId;
        exactUniqueCount += 1;
      } else if (candidates.length > 1) {
        confidence = 'ambiguous';
        ambiguousCount += 1;
      } else {
        confidence = 'unmatched';
        unmatchedCount += 1;
      }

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
        alreadyBound: false,
        boundCreatorId: null,
        boundCreatorName: null,
        confidence,
        defaultSelected,
        recommendedCreatorId,
        candidates
      };
    });

    // Sort so exact_unique recommendations appear first, then ambiguous, then unmatched, then already_bound
    const rank: Record<ColdStartBindingCandidate['confidence'], number> = {
      exact_unique: 0,
      ambiguous: 1,
      unmatched: 2,
      already_bound: 3
    };
    items.sort((a, b) => rank[a.confidence] - rank[b.confidence] || b.wpPostId - a.wpPostId);

    return {
      source: adapter.source,
      resolvedDomain: fetched.resolvedDomain,
      pagesFetched: fetched.pagesFetched,
      totalIndexPosts: items.length,
      exactUniqueCount,
      ambiguousCount,
      unmatchedCount,
      alreadyBoundCount,
      items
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

        const parsedTitle = parseEcyttCollectionTitle(item.collectionTitle);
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
    return { boundCount: subscriptionIds.length, subscriptionIds };
  }

  deleteSubscription(subscriptionId: number): { deleted: boolean; cleanedEmptyCollection: boolean } {
    const existing = this.db
      .prepare('SELECT id, source, source_collection_id, wp_post_id FROM upstream_subscriptions WHERE id=?')
      .get(subscriptionId) as
      | { id: number; source: string; source_collection_id: string; wp_post_id: number }
      | undefined;
    if (!existing) {
      throw new UpstreamRadarError('上游订阅记录不存在。', 'SUBSCRIPTION_NOT_FOUND', 404);
    }
    let cleanedEmptyCollection = false;
    runInWriteTransaction(this.db, 'upstream_delete_subscription', () => {
      // Deleting the subscription cascades only to upstream_catalog_entries (snapshot table).
      this.db.prepare('DELETE FROM upstream_subscriptions WHERE id=?').run(subscriptionId);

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
    });
    invalidateGalleryStatisticsCache();
    return { deleted: true, cleanedEmptyCollection };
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
    const lockKey = `${adapter.source}:${options.subscriptionId ?? options.creatorId ?? 'all'}`;
    const existing = UpstreamRadarService.activeSyncs.get(lockKey);
    if (existing) {
      return existing;
    }

    const promise = this.runSyncSource(adapter, options).finally(() => {
      UpstreamRadarService.activeSyncs.delete(lockKey);
    });
    UpstreamRadarService.activeSyncs.set(lockKey, promise);
    return promise;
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
        outcomes: []
      };
    }

    const isTargeted = options.creatorId !== undefined || options.subscriptionId !== undefined;
    const includePostIds = subscriptions
      .filter((sub) => isTargeted || options.force || !sub.last_modified_gmt || sub.circuit_breaker_tripped === 1)
      .map((sub) => sub.wp_post_id);

    const useCursor = !isTargeted && !options.force ? config.cursorModifiedGmt : null;
    let fetched;
    try {
      fetched = await adapter.fetchModifiedPosts(this.buildAdapterContext(config, options.signal), {
        cursorModifiedGmt: useCursor,
        includePostIds
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      runInWriteTransaction(this.db, 'upstream_sync_error_record', () => {
        this.ensureSourceRowExistsInTx(adapter);
        this.db
          .prepare('UPDATE upstream_sources SET last_synced_at=?, last_sync_status=?, last_sync_error=?, updated_at=? WHERE source=?')
          .run(new Date().toISOString(), 'error', msg.slice(0, 500), new Date().toISOString(), adapter.source);
      });
      throw error;
    }

    const postById = new Map(fetched.posts.map((p) => [p.wpPostId, p]));
    const now = new Date().toISOString();
    const outcomes: UpstreamSyncSubscriptionOutcome[] = [];
    let updatedCount = 0;
    let unchangedCount = 0;
    let circuitOpenCount = 0;
    let errorCount = 0;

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
        const post = postById.get(sub.wp_post_id);
        if (!post) {
          if (includePostIds.includes(sub.wp_post_id)) {
            errorCount += 1;
            this.db
              .prepare(
                `UPDATE upstream_subscriptions
                 SET last_synced_at=?, last_sync_status='error', last_sync_error=?, updated_at=?
                 WHERE id=?`
              )
              .run(now, `上游未返回文章 post:${sub.wp_post_id}（可能已删除或暂不可访问）。`, now, sub.id);
            outcomes.push({
              subscriptionId: sub.id,
              creatorId: sub.creator_id,
              sourceCollectionId: sub.source_collection_id,
              status: 'missing_from_upstream',
              parsedEntries: sub.last_parsed_entry_count,
              unparsedLines: sub.last_unparsed_line_count,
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
              parsedEntries: sub.last_parsed_entry_count,
              unparsedLines: sub.last_unparsed_line_count,
              circuitBreakerReason: null,
              error: null
            });
          }
          continue;
        }

        // Idempotent skip when modified_gmt is identical and previous parse succeeded
        if (
          !options.force &&
          sub.last_modified_gmt &&
          post.modifiedGmt === sub.last_modified_gmt &&
          sub.last_sync_status === 'ok' &&
          sub.circuit_breaker_tripped === 0
        ) {
          unchangedCount += 1;
          this.db
            .prepare('UPDATE upstream_subscriptions SET last_synced_at=?, updated_at=? WHERE id=?')
            .run(now, now, sub.id);
          outcomes.push({
            subscriptionId: sub.id,
            creatorId: sub.creator_id,
            sourceCollectionId: sub.source_collection_id,
            status: 'unchanged',
            parsedEntries: sub.last_parsed_entry_count,
            unparsedLines: sub.last_unparsed_line_count,
            circuitBreakerReason: null,
            error: null
          });
          continue;
        }

        const creatorNames = getCreatorNames(sub.creator_id, sub.creator_name);
        const parsed = adapter.parseCollectionContent(post, creatorNames);
        const circuit = evaluateParseCircuitBreaker(parsed, sub.last_parsed_entry_count);

        if (circuit.tripped) {
          circuitOpenCount += 1;
          this.db
            .prepare(
              `UPDATE upstream_subscriptions
               SET last_synced_at=?, last_sync_status='circuit_open', last_sync_error=NULL,
                   circuit_breaker_tripped=1, circuit_breaker_reason=?, last_unparsed_line_count=?, updated_at=?
               WHERE id=?`
            )
            .run(now, circuit.reason, parsed.unparsedLines.length, now, sub.id);
          outcomes.push({
            subscriptionId: sub.id,
            creatorId: sub.creator_id,
            sourceCollectionId: sub.source_collection_id,
            status: 'circuit_open',
            parsedEntries: parsed.entries.length,
            unparsedLines: parsed.unparsedLines.length,
            circuitBreakerReason: circuit.reason,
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
             metadata_json = excluded.metadata_json`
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
            post.modifiedGmt || null,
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

        const titleInfo = adapter.parseIndexCreatorNames(post.title || sub.collection_title);
        const nextTitle = post.title || sub.collection_title;
        const nextDeclaredCount = titleInfo.declaredWorkCount ?? sub.declared_work_count;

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
            post.modifiedGmt || sub.last_modified_gmt,
            parsed.lastUpdateNote ?? sub.last_update_note,
            parsed.entries.length,
            parsed.unparsedLines.length,
            now,
            now,
            sub.id
          );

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

      // Compute next source cursor (only advance on full non-targeted sync when no errors occurred)
      let nextCursor = config.cursorModifiedGmt;
      if (!isTargeted && errorCount === 0) {
        const subMaxRow = this.db
          .prepare(
            `SELECT last_modified_gmt FROM upstream_subscriptions
             WHERE source=? AND is_active=1 AND last_modified_gmt IS NOT NULL`
          )
          .all(adapter.source) as Array<{ last_modified_gmt: string }>;
        const candidates = [
          ...(nextCursor ? [nextCursor] : []),
          ...(fetched.maxModifiedGmt ? [fetched.maxModifiedGmt] : []),
          ...subMaxRow.map((r) => r.last_modified_gmt)
        ];
        if (candidates.length) {
          candidates.sort(compareGmtTimestamps);
          nextCursor = candidates.at(-1) ?? nextCursor;
        }
      }

      const overallStatus =
        circuitOpenCount > 0 ? 'circuit_open' : errorCount > 0 ? 'partial' : 'ok';

      this.db
        .prepare(
          `UPDATE upstream_sources
           SET active_domain=?, cursor_modified_gmt=?, last_synced_at=?, last_sync_status=?, last_sync_error=NULL, updated_at=?
           WHERE source=?`
        )
        .run(fetched.resolvedDomain, nextCursor, now, overallStatus, now, adapter.source);
      if (fetched.resolvedDomain && fetched.resolvedDomain !== config.activeDomain) {
        this.markResourceCatalogDirtyForSource(adapter.source);
      }
    });

    const refreshedConfig = this.getSourceConfig(adapter.source);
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
      outcomes
    };
  }

  /**
   * Computes 3-tier cross-source local reconciliation for one subscribed creator.
   * Pure read-only calculation; inspects authoritative Works (including source-only Costuan Works),
   * local copies, live posts, active fulfillments, and legacyLocalCoverageSql risk counts.
   */
  getCreatorReconciliation(creatorId: number, source = 'ecytt'): CreatorReconciliationResult {
    const adapter = this.requireAdapter(source);
    const config = this.getSourceConfig(adapter.source);
    const sub = this.db
      .prepare(
        `SELECT s.*, c.canonical_name AS creator_name, c.preference
         FROM upstream_subscriptions s
         JOIN archive_catalog_creators c ON c.id = s.creator_id
         WHERE s.source=? AND s.creator_id=? AND s.is_active=1 AND c.is_active=1
         ORDER BY s.id LIMIT 1`
      )
      .get(adapter.source, creatorId) as SubscriptionRow | undefined;
    if (!sub) {
      throw new UpstreamRadarError(`博主 #${creatorId} 尚未订阅上游源 ${adapter.source}。`, 'SUBSCRIPTION_NOT_FOUND', 404);
    }
    return this.reconcileSubscriptionRow(adapter, config, sub);
  }

  private reconcileSubscriptionRow(
    adapter: UpstreamSourceAdapter,
    config: UpstreamSourceSummaryView,
    sub: SubscriptionRow
  ): CreatorReconciliationResult {
    const collectionUrl = adapter.buildCollectionUrl(config.activeDomain, sub.source_collection_id);

    const aliasRows = this.db
      .prepare('SELECT alias FROM archive_catalog_creator_aliases WHERE creator_id=?')
      .all(sub.creator_id) as Array<{ alias: string }>;
    const creatorNames = [sub.creator_name, ...aliasRows.map((a) => a.alias)];
    const parseTitle = createWorkTitleParser(creatorNames);

    const entries = this.db
      .prepare(
        `SELECT * FROM upstream_catalog_entries
         WHERE subscription_id=? AND is_active=1
         ORDER BY CASE WHEN source_order IS NULL THEN 1 ELSE 0 END, source_order DESC, id DESC`
      )
      .all(sub.id) as unknown as SnapshotEntryRow[];

    // Authoritative Works for this creator
    const works = this.db
      .prepare(
        `SELECT w.id, w.display_title, w.primary_local_work_id
         FROM archive_catalog_works w
         WHERE w.creator_id=?
           AND NOT EXISTS (SELECT 1 FROM work_removals wr WHERE wr.work_id = w.id AND wr.state IN ('trashed', 'deleted'))
         ORDER BY w.id`
      )
      .all(sub.creator_id) as Array<{ id: number; display_title: string; primary_local_work_id: number | null }>;

    // Active matched local copies for this creator
    const localRows = this.db
      .prepare(
        `SELECT l.id, l.work_id, l.post_id, l.folder_name, l.relative_path, l.absolute_path,
                l.image_count, l.video_count, l.identity_policy, l.provenance_json,
                f.gallery_folder_id, f.relative_path AS folder_rel
         FROM archive_catalog_local_works l
         JOIN archive_catalog_local_creator_folders f ON f.id = l.local_creator_folder_id
         WHERE f.creator_id=? AND f.is_active=1 AND l.is_active=1 AND l.match_status='matched' AND l.work_id IS NOT NULL`
      )
      .all(sub.creator_id) as Array<{
        id: number;
        work_id: number;
        post_id: number | null;
        folder_name: string;
        relative_path: string;
        absolute_path: string;
        image_count: number;
        video_count: number;
        identity_policy: string;
        provenance_json: string | null;
        gallery_folder_id: number | null;
        folder_rel: string;
      }>;

    // Resolve live posts for creator folders once (O(N), zero N+1)
    const folderIds = [...new Set(localRows.map((l) => l.gallery_folder_id).filter((id): id is number => id !== null))];
    const livePostByPathKey = new Map<string, { postId: number; hasMedia: boolean }>();
    const livePostById = new Map<number, { hasMedia: boolean }>();
    if (folderIds.length) {
      const ph = folderIds.map(() => '?').join(',');
      const postRows = this.db
        .prepare(
          `SELECT p.id, p.folder_id, p.source_path,
             EXISTS (
               SELECT 1 FROM post_items pi
               JOIN images i ON i.id = pi.image_id
               WHERE pi.post_id = p.id AND i.is_deleted = 0 AND i.is_trashed = 0
             ) AS hasMedia
           FROM posts p
           WHERE p.folder_id IN (${ph}) AND p.is_deleted = 0 AND p.is_trashed = 0`
        )
        .all(...folderIds) as Array<{ id: number; folder_id: number; source_path: string; hasMedia: number }>;
      for (const p of postRows) {
        const normPath = p.source_path.replaceAll('\\', '/');
        livePostByPathKey.set(`${p.folder_id}::${normPath}`, { postId: p.id, hasMedia: p.hasMedia === 1 });
        livePostById.set(p.id, { hasMedia: p.hasMedia === 1 });
      }
    }

    // Load all active source_works for this creator with fulfillment + legacy coverage flags
    const allSourceWorks = this.db
      .prepare(
        `SELECT s.id, s.work_id, s.collection_id, s.source, s.source_work_id,
                ${fulfillmentValidSql('s')} AS fulfilled,
                ${legacyLocalCoverageSql('s')} AS legacyCovered,
                EXISTS (
                  SELECT 1 FROM archive_catalog_download_tasks t
                  WHERE t.source_work_id = s.id AND t.status IN ('claimed', 'downloading')
                ) AS hasActiveTask
         FROM archive_catalog_source_works s
         JOIN archive_catalog_works w ON w.id = s.work_id
         WHERE w.creator_id=? AND s.is_active=1`
      )
      .all(sub.creator_id) as Array<{
        id: number;
        work_id: number;
        collection_id: number;
        source: string;
        source_work_id: string;
        fulfilled: number;
        legacyCovered: number;
        hasActiveTask: number;
      }>;

    // Collection row for this source (if materialized)
    const collectionRow = this.db
      .prepare('SELECT id FROM archive_catalog_collections WHERE source=? AND source_collection_id=?')
      .get(adapter.source, sub.source_collection_id) as { id: number } | undefined;

    const sameSourceWorkByKey = new Map<string, (typeof allSourceWorks)[number]>();
    const otherSourcesByWorkId = new Map<number, Array<(typeof allSourceWorks)[number]>>();
    for (const sw of allSourceWorks) {
      if (collectionRow && sw.collection_id === collectionRow.id && sw.source === adapter.source) {
        sameSourceWorkByKey.set(sw.source_work_id, sw);
      } else if (sw.source !== adapter.source) {
        let list = otherSourcesByWorkId.get(sw.work_id);
        if (!list) {
          list = [];
          otherSourcesByWorkId.set(sw.work_id, list);
        }
        list.push(sw);
      }
    }

    // Explicit source bindings for this collection
    const bindingByKey = new Map<string, { work_id: number; state: string }>();
    if (collectionRow) {
      const bindRows = this.db
        .prepare(
          `SELECT b.source_work_id, b.work_id, d.state
           FROM archive_catalog_source_bindings b
           JOIN archive_catalog_work_decisions d ON d.id = b.decision_id
           WHERE b.collection_id=?`
        )
        .all(collectionRow.id) as Array<{ source_work_id: string; work_id: number; state: string }>;
      for (const b of bindRows) bindingByKey.set(b.source_work_id, b);
    }

    // Blocked works (explicit different_work or revoked same_work/unique_name)
    const blockedWorkIds = new Set(
      (
        this.db
          .prepare(
            `SELECT DISTINCT d.work_id
             FROM archive_catalog_work_decisions d
             JOIN archive_catalog_works w ON w.id = d.work_id
             WHERE w.creator_id=?
               AND d.work_id IS NOT NULL
               AND ((d.kind='different_work' AND d.state='active') OR (d.kind IN ('same_work','unique_name') AND d.state='revoked'))`
          )
          .all(sub.creator_id) as Array<{ work_id: number }>
      ).map((r) => r.work_id)
    );

    // Group local copies by work_id
    const localsByWorkId = new Map<number, typeof localRows>();
    for (const l of localRows) {
      let arr = localsByWorkId.get(l.work_id);
      if (!arr) {
        arr = [];
        localsByWorkId.set(l.work_id, arr);
      }
      arr.push(l);
    }

    // Build title lookup indices over authoritative Works
    interface IndexedAuthoritativeWork {
      workId: number;
      displayTitle: string;
      primaryLocalWorkId: number | null;
      exactKeys: Set<string>;
      strippedKeys: Set<string>;
      candidateKeys: Set<string>;
      locals: typeof localRows;
      otherSources: Array<(typeof allSourceWorks)[number]>;
    }

    const worksByExactKey = new Map<string, IndexedAuthoritativeWork[]>();
    const worksByStrippedKey = new Map<string, IndexedAuthoritativeWork[]>();
    const indexedWorks: IndexedAuthoritativeWork[] = [];
    const strippedKeyOf = (value: string) => value.replace(/[\s\p{P}]/gu, '');
    const addWorkToMap = (map: Map<string, IndexedAuthoritativeWork[]>, key: string, item: IndexedAuthoritativeWork) => {
      if (!key) return;
      let arr = map.get(key);
      if (!arr) {
        arr = [];
        map.set(key, arr);
      }
      if (!arr.includes(item)) arr.push(item);
    };

    for (const w of works) {
      const locals = localsByWorkId.get(w.id) ?? [];
      const otherSources = otherSourcesByWorkId.get(w.id) ?? [];
      const exactKeys = new Set<string>();
      const strippedKeys = new Set<string>();
      const candidateKeys = new Set<string>();

      const indexTitle = (raw: string) => {
        const p = parseTitle(raw);
        const stripped = strippedKeyOf(p.exactKey);
        if (p.exactKey) exactKeys.add(p.exactKey);
        if (stripped) strippedKeys.add(stripped);
        if (p.candidateKey) candidateKeys.add(p.candidateKey);
      };
      indexTitle(w.display_title);
      for (const l of locals) indexTitle(l.folder_name);

      const indexed: IndexedAuthoritativeWork = {
        workId: w.id,
        displayTitle: w.display_title,
        primaryLocalWorkId: w.primary_local_work_id,
        exactKeys,
        strippedKeys,
        candidateKeys,
        locals,
        otherSources
      };
      indexedWorks.push(indexed);
      for (const k of exactKeys) addWorkToMap(worksByExactKey, k, indexed);
      for (const k of strippedKeys) addWorkToMap(worksByStrippedKey, k, indexed);
    }

    const toCandidateView = (w: IndexedAuthoritativeWork): ReconciledLocalCandidate => {
      const chosenLocal =
        w.locals.find((l) => l.id === w.primaryLocalWorkId) ?? (w.locals.length === 1 ? w.locals[0] : undefined);
      let resolvablePostId: number | null = chosenLocal?.post_id ?? null;
      let hasLiveMedia = false;

      if (chosenLocal) {
        if (chosenLocal.post_id !== null) {
          hasLiveMedia = livePostById.get(chosenLocal.post_id)?.hasMedia ?? false;
        } else if (chosenLocal.gallery_folder_id !== null) {
          const fRel = chosenLocal.folder_rel.replaceAll('\\', '/').replace(/\/+$/u, '');
          const wRel = chosenLocal.relative_path.replaceAll('\\', '/').replace(/^\/+/u, '');
          const hit = livePostByPathKey.get(`${chosenLocal.gallery_folder_id}::${fRel}/${wRel}`);
          if (hit) {
            resolvablePostId = hit.postId;
            hasLiveMedia = hit.hasMedia;
          }
        }
      }

      const legacySiblingCount = w.otherSources.filter((s) => s.legacyCovered === 1 && s.fulfilled === 0).length;
      const hasActiveSiblingDownload = w.otherSources.some((s) => s.hasActiveTask === 1);

      return {
        workId: w.workId,
        workTitle: w.displayTitle,
        localWorkId: chosenLocal?.id ?? null,
        folderName: chosenLocal?.folder_name ?? null,
        postId: chosenLocal?.post_id ?? null,
        resolvablePostId,
        hasLiveMedia,
        legacyCostuanCoMigrationCount: legacySiblingCount,
        hasActiveSiblingDownload,
        otherSourceNames: [...new Set(w.otherSources.map((s) => s.source))]
      };
    };

    const netMissing: ReconciledUpstreamEntry[] = [];
    const likelyOwnedUnaccepted: ReconciledUpstreamEntry[] = [];
    const confirmedSatisfied: ReconciledUpstreamEntry[] = [];
    let likelyOwnedConfirmable = 0;
    let likelyOwnedOtherSourceOnly = 0;
    let likelyOwnedAmbiguous = 0;
    let totalLegacyCostuanCoMigrations = 0;

    // Count clean title collisions inside the upstream snapshot itself
    const entryExactKeyCounts = new Map<string, number>();
    const parsedEntryTitles = entries.map((e) => {
      const p = parseTitle(e.clean_title);
      if (p.exactKey) {
        entryExactKeyCounts.set(p.exactKey, (entryExactKeyCounts.get(p.exactKey) ?? 0) + 1);
      }
      return p;
    });

    for (let idx = 0; idx < entries.length; idx += 1) {
      const entry = entries[idx]!;
      const parsedTitle = parsedEntryTitles[idx]!;
      const base = {
        entryId: entry.id,
        entryKey: entry.entry_key,
        sourceOrder: entry.source_order,
        sourceOrderLabel: entry.source_order_label,
        rawTitle: entry.raw_title,
        cleanTitle: entry.clean_title,
        mediaSummary: entry.media_summary,
        declaredImages: entry.declared_images,
        declaredVideos: entry.declared_videos,
        declaredBytes: entry.declared_bytes,
        orderCollision: entry.order_collision === 1,
        firstSeenAt: entry.first_seen_at,
        lastSeenAt: entry.last_seen_at,
        collectionUrl
      };

      const existingSw = sameSourceWorkByKey.get(entry.entry_key);
      if (existingSw && existingSw.fulfilled === 1) {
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
        continue;
      }

      const binding = bindingByKey.get(entry.entry_key);
      if (binding?.state === 'revoked') {
        likelyOwnedAmbiguous += 1;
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
        continue;
      }

      const exactMatches = parsedTitle.exactKey ? (worksByExactKey.get(parsedTitle.exactKey) ?? []) : [];
      const exactLocalWorks = exactMatches.filter((w) => w.locals.length > 0);
      const exactSourceOnlyWorks = exactMatches.filter((w) => w.locals.length === 0 && w.otherSources.length > 0);

      // Variant / stripped matches (when exact match didn't find a unique local copy)
      const entryStrippedKey = strippedKeyOf(parsedTitle.exactKey);
      const variantLocalWorks =
        exactLocalWorks.length === 0 && entryStrippedKey
          ? (worksByStrippedKey.get(entryStrippedKey) ?? []).filter((w) => w.locals.length > 0)
          : [];
      const variantSourceOnlyWorks =
        exactSourceOnlyWorks.length === 0 && exactLocalWorks.length === 0 && entryStrippedKey
          ? (worksByStrippedKey.get(entryStrippedKey) ?? []).filter(
              (w) => w.locals.length === 0 && w.otherSources.length > 0
            )
          : [];

      const upstreamTitleUnique = !parsedTitle.exactKey || (entryExactKeyCounts.get(parsedTitle.exactKey) ?? 0) === 1;

      if (exactLocalWorks.length === 1 && upstreamTitleUnique) {
        const w = exactLocalWorks[0]!;
        const cand = toCandidateView(w);
        const isBlocked = blockedWorkIds.has(w.workId) || w.locals.some((l) => l.identity_policy === 'local_only');
        const confirmable =
          !isBlocked &&
          cand.localWorkId !== null &&
          cand.resolvablePostId !== null &&
          cand.hasLiveMedia &&
          !cand.hasActiveSiblingDownload;

        if (confirmable) {
          likelyOwnedConfirmable += 1;
          totalLegacyCostuanCoMigrations += cand.legacyCostuanCoMigrationCount;
        } else {
          likelyOwnedAmbiguous += 1;
        }

        likelyOwnedUnaccepted.push({
          ...base,
          bucket: 'likely_owned_unaccepted',
          subKind: confirmable ? 'local_exact_match' : 'ambiguous_local_candidate',
          canOneClickConfirm: confirmable,
          reason: confirmable
            ? cand.legacyCostuanCoMigrationCount > 0
              ? `精确命中本地已有作品；签认时将自动协同迁移 ${cand.legacyCostuanCoMigrationCount} 条既有来源旧覆盖（零回退）`
              : '精确命中唯一在线本地作品，待一键签认覆盖'
            : isBlocked
              ? '命中的本地作品存在排除/撤销或 local_only 策略，需人工确认'
              : cand.hasActiveSiblingDownload
                ? '同作品其他来源存在活动下载任务，暂不可签认'
                : '命中本地同名作品，但缺少唯一主副本或可用媒体索引，需人工核查',
          recommendedLocalWorkId: confirmable ? cand.localWorkId : null,
          legacyCostuanCoMigrationCount: cand.legacyCostuanCoMigrationCount,
          candidates: [cand]
        });
        continue;
      }

      if (exactLocalWorks.length > 1 || variantLocalWorks.length > 0 || (exactLocalWorks.length === 1 && !upstreamTitleUnique)) {
        const matchedWorks = exactLocalWorks.length > 0 ? exactLocalWorks : variantLocalWorks;
        likelyOwnedAmbiguous += 1;
        likelyOwnedUnaccepted.push({
          ...base,
          bucket: 'likely_owned_unaccepted',
          subKind: 'ambiguous_local_candidate',
          canOneClickConfirm: false,
          reason: !upstreamTitleUnique
            ? '上游目录内存在重复标题，需人工逐条核对归属'
            : exactLocalWorks.length > 1
              ? `命中 ${exactLocalWorks.length} 个同名本地候选作品，禁止自动猜测`
              : '命中本地标题变体候选（非精确同名），需人工核对',
          recommendedLocalWorkId: null,
          legacyCostuanCoMigrationCount: 0,
          candidates: matchedWorks.slice(0, 10).map(toCandidateView)
        });
        continue;
      }

      if (exactSourceOnlyWorks.length > 0 || variantSourceOnlyWorks.length > 0) {
        const matchedSourceOnly = exactSourceOnlyWorks.length > 0 ? exactSourceOnlyWorks : variantSourceOnlyWorks;
        likelyOwnedOtherSourceOnly += 1;
        const sourceNames = [...new Set(matchedSourceOnly.flatMap((w) => w.otherSources.map((s) => s.source)))];
        likelyOwnedUnaccepted.push({
          ...base,
          bucket: 'likely_owned_unaccepted',
          subKind: 'other_source_only_match',
          canOneClickConfirm: false,
          reason: `已在其他来源（${sourceNames.join(' / ')}）登记但尚未下载到本地；待任一站下载入库时统一绑定，避免重复建 Work`,
          recommendedLocalWorkId: null,
          legacyCostuanCoMigrationCount: 0,
          candidates: matchedSourceOnly.slice(0, 5).map(toCandidateView)
        });
        continue;
      }

      // Bucket 3: genuine net-missing work!
      netMissing.push({
        ...base,
        bucket: 'net_missing',
        subKind: null,
        canOneClickConfirm: false,
        reason: '本地与其他来源均未收录的新增待补作品',
        recommendedLocalWorkId: null,
        legacyCostuanCoMigrationCount: 0,
        candidates: []
      });
    }

    return {
      source: adapter.source,
      subscriptionId: sub.id,
      creatorId: sub.creator_id,
      creatorName: sub.creator_name,
      sourceCollectionId: sub.source_collection_id,
      wpPostId: sub.wp_post_id,
      collectionTitle: sub.collection_title,
      declaredWorkCount: sub.declared_work_count,
      collectionUrl,
      lastModifiedGmt: sub.last_modified_gmt,
      lastUpdateNote: sub.last_update_note,
      lastSyncedAt: sub.last_synced_at,
      circuitBreakerTripped: sub.circuit_breaker_tripped === 1,
      circuitBreakerReason: sub.circuit_breaker_reason,
      counts: {
        totalActiveEntries: entries.length,
        confirmedSatisfied: confirmedSatisfied.length,
        likelyOwnedUnaccepted: likelyOwnedUnaccepted.length,
        likelyOwnedConfirmable,
        likelyOwnedOtherSourceOnly,
        likelyOwnedAmbiguous,
        netMissing: netMissing.length,
        totalLegacyCostuanCoMigrations
      },
      buckets: {
        netMissing,
        likelyOwnedUnaccepted,
        confirmedSatisfied
      }
    };
  }

  getOverview(source?: string): UpstreamRadarOverviewItem[] {
    if (!tableExists(this.db, 'upstream_subscriptions')) return [];
    const filterSource = source ? this.requireAdapter(source).source : undefined;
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

    const configCache = new Map<string, UpstreamSourceSummaryView>();
    const items: UpstreamRadarOverviewItem[] = [];

    for (const sub of rows) {
      const adapter = getUpstreamAdapter(sub.source);
      if (!adapter) continue;
      let cfg = configCache.get(sub.source);
      if (!cfg) {
        cfg = this.getSourceConfig(sub.source);
        configCache.set(sub.source, cfg);
      }
      const reconciled = this.reconcileSubscriptionRow(adapter, cfg, sub);
      items.push({
        subscriptionId: sub.id,
        source: sub.source,
        creatorId: sub.creator_id,
        creatorName: sub.creator_name,
        preference: sub.preference,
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
      });
    }

    // Sort: circuit open & netMissing descending, then liked preference, then creator name
    items.sort((a, b) => {
      if (b.counts.netMissing !== a.counts.netMissing) return b.counts.netMissing - a.counts.netMissing;
      if (Number(b.circuitBreakerTripped) !== Number(a.circuitBreakerTripped)) {
        return Number(b.circuitBreakerTripped) - Number(a.circuitBreakerTripped);
      }
      const prefRank = (p: string | null) => (p === 'liked' ? 0 : p === 'kept' ? 1 : 2);
      if (prefRank(a.preference) !== prefRank(b.preference)) return prefRank(a.preference) - prefRank(b.preference);
      return a.creatorName.localeCompare(b.creatorName, 'zh-Hans-CN');
    });

    return items;
  }

  getSummary(): UpstreamRadarSummary {
    const sources = this.listSources();
    const overview = this.getOverview();
    let totalNetMissing = 0;
    let creatorsWithNetMissing = 0;
    let totalLikelyOwned = 0;
    let totalLikelyOwnedConfirmable = 0;
    let circuitOpenCount = 0;
    let lastSyncedAt: string | null = null;

    for (const s of sources) {
      if (s.lastSyncedAt && (!lastSyncedAt || s.lastSyncedAt > lastSyncedAt)) {
        lastSyncedAt = s.lastSyncedAt;
      }
    }
    for (const item of overview) {
      totalNetMissing += item.counts.netMissing;
      if (item.counts.netMissing > 0) creatorsWithNetMissing += 1;
      totalLikelyOwned += item.counts.likelyOwnedUnaccepted;
      totalLikelyOwnedConfirmable += item.counts.likelyOwnedConfirmable;
      if (item.circuitBreakerTripped) circuitOpenCount += 1;
    }

    return {
      enabledSources: sources.filter((s) => s.enabled).length,
      subscribedCreators: overview.length,
      totalNetMissing,
      creatorsWithNetMissing,
      totalLikelyOwned,
      totalLikelyOwnedConfirmable,
      circuitOpenCount,
      lastSyncedAt
    };
  }

  /**
   * Atomic collaborative legacy coverage confirmation transaction.
   * 1) Resolves & attaches live `posts.id` when `local_work.post_id IS NULL`;
   * 2) BEFORE writing any decision on `local_work`, captures ALL sibling active source_works
   *    on the same Work that currently rely solely on `legacyLocalCoverageSql` (e.g. Costuan);
   * 3) Ensures explicit `same_work` decision on `(work_id, local_work_id)`;
   * 4) Materializes authoritative `source_works` + `bindSource()` + `accept()` for the new upstream entry;
   * 5) Atomically co-migrates EVERY captured sibling legacy source via `accept()` in the same transaction
   *    so existing Costuan coverage suffers ZERO regression!
   */
  confirmLegacyLocalCoverageBatch(
    creatorId: number,
    rawInput: unknown
  ): ConfirmLegacyCoverageReceipt {
    const parsed = confirmLegacyCoverageSchema.parse(rawInput);
    const adapter = this.requireAdapter(parsed.source);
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

    let confirmedCount = 0;
    let attachedPostCount = 0;
    let skippedAlreadyFulfilled = 0;
    const coMigratedSourceWorkIds: number[] = [];

    runInWriteTransaction(this.db, 'upstream_confirm_legacy_coverage', () => {
      const creator = this.db
        .prepare('SELECT id FROM archive_catalog_creators WHERE id=? AND is_active=1')
        .get(creatorId) as { id: number } | undefined;
      if (!creator) {
        throw new UpstreamRadarError(`规范博主 #${creatorId} 不存在或已停用。`, 'CREATOR_NOT_FOUND', 404);
      }

      const sub = this.db
        .prepare(
          `SELECT id, source_collection_id, collection_title, declared_work_count
           FROM upstream_subscriptions
           WHERE source=? AND creator_id=? AND is_active=1
           ORDER BY id LIMIT 1`
        )
        .get(adapter.source, creatorId) as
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
                    f.creator_id, f.gallery_folder_id, f.relative_path AS folder_rel, f.is_active AS folder_active
             FROM archive_catalog_local_works l
             JOIN archive_catalog_local_creator_folders f ON f.id = l.local_creator_folder_id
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
            }
          | undefined;

        if (
          !local ||
          local.is_active !== 1 ||
          local.folder_active !== 1 ||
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

        const workId = local.work_id;
        assertWorkNotRemoved(this.db, workId);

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

        const revokedBinding = this.db
          .prepare(
            `SELECT b.work_id FROM archive_catalog_source_bindings b
             JOIN archive_catalog_work_decisions d ON d.id = b.decision_id
             WHERE b.collection_id=? AND b.source_work_id=? AND d.state='revoked'
             LIMIT 1`
          )
          .get(collection.id, entry.entry_key);
        if (revokedBinding) {
          throw new UpstreamRadarError(
            `上游条目 ${entry.entry_key} 此前绑定已被撤销，禁止批量重建。`,
            'SOURCE_BINDING_REVOKED',
            409
          );
        }

        // 1. Resolve and attach live post_id when NULL (4,720/4,721 real legacy rows)
        if (local.post_id === null) {
          if (local.gallery_folder_id === null) {
            throw new UpstreamRadarError(
              `本地副本 #${local.id} 缺少图库目录映射，无法关联在线媒体索引。`,
              'LEGACY_POST_UNRESOLVABLE',
              409
            );
          }
          const fRel = local.folder_rel.replaceAll('\\', '/').replace(/\/+$/u, '');
          const wRel = local.relative_path.replaceAll('\\', '/').replace(/^\/+/u, '');
          const expectedSourcePath = `${fRel}/${wRel}`;

          const livePosts = this.db
            .prepare(
              `SELECT p.id
               FROM posts p
               WHERE p.folder_id=? AND p.source_path=? AND p.is_deleted=0 AND p.is_trashed=0
                 AND EXISTS (
                   SELECT 1 FROM post_items pi
                   JOIN images i ON i.id = pi.image_id
                   WHERE pi.post_id = p.id AND i.is_deleted = 0 AND i.is_trashed = 0
                 )`
            )
            .all(local.gallery_folder_id, expectedSourcePath) as Array<{ id: number }>;

          if (livePosts.length !== 1) {
            throw new UpstreamRadarError(
              `本地副本 #${local.id} 无法唯一反查到含有效媒体的在线 Post（命中 ${livePosts.length} 条），已拒绝签认。`,
              'LEGACY_POST_UNRESOLVABLE',
              409
            );
          }
          identityService.attachPost(local.id, livePosts[0]!.id);
          attachedPostCount += 1;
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

        // 4. Materialize authoritative source_work for this upstream entry attached directly to workId
        let existingSw = this.db
          .prepare(
            `SELECT id, work_id, ${fulfillmentValidSql('s')} AS fulfilled
             FROM archive_catalog_source_works s
             WHERE s.collection_id=? AND s.source_work_id=?`
          )
          .get(collection.id, entry.entry_key) as { id: number; work_id: number; fulfilled: number } | undefined;

        if (existingSw && existingSw.work_id !== workId) {
          throw new UpstreamRadarError(
            `上游条目 ${entry.entry_key} 已绑定到其他权威作品 #${existingSw.work_id}，禁止合并 Work。`,
            'EXISTING_WORK_MERGE_UNSUPPORTED',
            409
          );
        }

        let sourceWorkId: number;
        if (existingSw) {
          sourceWorkId = existingSw.id;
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
              JSON.stringify({
                orderCollision: entry.order_collision === 1,
                fromSnapshotEntryId: entry.id
              }),
              entry.first_seen_at,
              now
            );
          sourceWorkId = Number(insertedSw.lastInsertRowid);
          existingSw = { id: sourceWorkId, work_id: workId, fulfilled: 0 };
        }

        // Bind source explicitly to workId (idempotent key)
        identityService.bindSource({
          workId,
          collectionId: collection.id,
          sourceWorkId: entry.entry_key,
          reason,
          key: `upstream:bind:${adapter.source}:${collection.id}:${entry.entry_key}`
        });

        // 5. Accept version for this upstream source_work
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
            reason
          });
          confirmedCount += 1;
        }

        // 6. Co-migrate EVERY sibling legacy-covered source (e.g. Costuan) in the SAME transaction!
        for (const sib of siblingLegacySources) {
          if (sib.id === sourceWorkId) continue;
          const sibTasks = siblingTaskMap.get(sib.id) ?? [];
          fulfillmentService.accept({
            decisionKey: `upstream:co-migrate:${parsed.requestKey}:${sib.id}`,
            sourceWorkId: sib.id,
            localWorkId: local.id,
            taskIds: sibTasks,
            reason: `协同迁移：确认跨源本地副本满足 ${adapter.source} 条目，同步保持既有 ${sib.source} 来源覆盖连续性`
          });
          coMigratedSourceWorkIds.push(sib.id);
        }
      }
    });

    invalidateGalleryStatisticsCache();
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
