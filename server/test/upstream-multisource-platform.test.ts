import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { schemaSql } from '../src/db/schema.js';
import type { ArchiveCatalogService } from '../src/services/archive-catalog-service.js';
import type { CompanionReadService } from '../src/services/companion-read-service.js';
import type { ResourceCatalogBuilder } from '../src/services/resource-catalog-builder.js';
import type { ResourceCatalogReadModel } from '../src/services/resource-catalog-read-model.js';
import type { SourceEvidenceService } from '../src/services/source-evidence-service.js';
import type { UpstreamFullPost } from '../src/services/upstream/upstream-adapter.js';
import {
  extractMediaTailBracket,
  htmlToPlainLines,
  stripOptionalLeadingCreator,
  type ParsedCollectionTitleIdentity,
  type ParsedUpstreamCollection
} from '../src/services/upstream/upstream-parser-shared.js';
import type { WordPressJsonUpstreamAdapterBase } from '../src/services/upstream/wordpress-json-adapter-base.js';
import { requestTestApp } from './http-test-utils.js';

const NOW = '2026-12-18T00:00:00.000Z';

function createSyntheticPeerAdapterClass(
  BaseClass: typeof WordPressJsonUpstreamAdapterBase
) {
  return class SyntheticPeerAdapter extends BaseClass {
    override readonly source: string;
    override readonly adapterKind = 'wordpress-synth';
    override readonly defaultDisplayName: string;
    override readonly defaultCategorySlugs = ['synth-cosplay'] as const;
    override readonly defaultExcludedCategoryIds = [] as const;
    override readonly supportsAutomatedStaging: boolean;
    private readonly collectionUrlNull: boolean;

    constructor(options: {
      source: string;
      displayName: string;
      supportsAutomatedStaging: boolean;
      collectionUrlNull?: boolean;
    }) {
      super();
      this.source = options.source;
      this.defaultDisplayName = options.displayName;
      this.supportsAutomatedStaging = options.supportsAutomatedStaging;
      this.collectionUrlNull = options.collectionUrlNull ?? false;
    }

    override buildCollectionUrl(domain: string | null | undefined, sourceCollectionId: string): string | null {
      if (this.collectionUrlNull) return null;
      const cleanDomain = domain?.trim();
      if (!cleanDomain) return null;
      const numericId = /^post:(\d+)$/i.exec(sourceCollectionId.trim())?.[1] ?? sourceCollectionId.trim();
      if (!/^\d+$/.test(numericId)) return null;
      return `https://${cleanDomain}/collection/${numericId}.html`;
    }

    override extractCollectionIdFromPath(pathname: string): string | null {
      const match = /^\/collection\/(\d+)\.html$/i.exec(pathname.trim());
      return match ? `post:${match[1]}` : null;
    }

    override parseIndexCreatorNames(title: string): ParsedCollectionTitleIdentity {
      const cleaned = title.replace(/\s*\[[^\]]*\]/g, '').trim();
      const prefixMatch = /^(.+?)\s*(?:合集|写真集|图包).*$/u.exec(cleaned);
      const name = (prefixMatch?.[1] ?? cleaned).trim();
      return {
        primaryName: name || title.trim(),
        aliases: [],
        declaredWorkCount: null,
        rawLeadSegment: cleaned
      };
    }

    override parseCollectionContent(
      post: UpstreamFullPost,
      creatorNames: readonly string[] = []
    ): ParsedUpstreamCollection {
      const lines = htmlToPlainLines(post.contentHtml);
      const entries: ParsedUpstreamCollection['entries'] = [];
      const unparsedLines: string[] = [];
      for (const line of lines) {
        const m = /^NO\.?(\d{1,4})\s+(.+)$/i.exec(line);
        if (!m) {
          if (line.trim()) unparsedLines.push(line);
          continue;
        }
        const order = Number.parseInt(m[1]!, 10);
        const { strippedText, media } = extractMediaTailBracket(m[2]!);
        const cleanTitle = stripOptionalLeadingCreator(strippedText, creatorNames);
        entries.push({
          entryKey: `ord:${order}`,
          sourceOrder: order,
          sourceOrderLabel: `NO.${String(order).padStart(3, '0')}`,
          prefixKind: 'NO',
          embeddedVol: null,
          rawTitle: line,
          cleanTitle,
          mediaSummary: media?.mediaSummary ?? null,
          declaredImages: media?.declaredImages ?? null,
          declaredVideos: media?.declaredVideos ?? null,
          declaredBytes: media?.declaredBytes ?? null,
          orderCollision: false,
          contentHash: `synth-${this.source}-${order}`
        });
      }
      return {
        entries,
        lastUpdateNote: null,
        quoteBlockCount: 0,
        collapseTriggersStripped: 0,
        duplicateLinesRemoved: 0,
        rangeLinesSkipped: 0,
        unparsedLines,
        collisionOrders: []
      };
    }
  };
}

describe.sequential('Phase 3A: Peer multi-source platform, cross-site dedup & Bridge v0.2.0 compatibility', () => {
  let root = '';
  let bridgeToken = '';
  let app: ReturnType<typeof import('../src/app.js')['createApp']>;
  let databaseManager: typeof import('../src/db/database.js')['databaseManager'];
  let UpstreamRadarService: typeof import('../src/services/upstream/upstream-radar-service.js')['UpstreamRadarService'];
  let UpstreamStagingService: typeof import('../src/services/upstream/upstream-staging-service.js')['UpstreamStagingService'];
  let SafeArchiveUnpacker: typeof import('../src/services/upstream/safe-archive-unpacker.js')['SafeArchiveUnpacker'];
  let UpstreamPasswordVault: typeof import('../src/services/upstream/upstream-password-vault.js')['UpstreamPasswordVault'];
  let getUpstreamAdapter: typeof import('../src/services/upstream/upstream-adapters.js')['getUpstreamAdapter'];
  let listRegisteredUpstreamAdapters: typeof import('../src/services/upstream/upstream-adapters.js')['listRegisteredUpstreamAdapters'];
  let registerUpstreamAdapter: typeof import('../src/services/upstream/upstream-adapters.js')['registerUpstreamAdapter'];
  let unregisterUpstreamAdapter: typeof import('../src/services/upstream/upstream-adapters.js')['unregisterUpstreamAdapter'];
  let SyntheticPeerAdapterCtor: ReturnType<typeof createSyntheticPeerAdapterClass>;
  let ArchiveCatalogServiceCtor: typeof ArchiveCatalogService;
  let CompanionReadServiceCtor: typeof CompanionReadService;
  let ResourceCatalogBuilderCtor: typeof ResourceCatalogBuilder;
  let ResourceCatalogReadModelCtor: typeof ResourceCatalogReadModel;
  let SourceEvidenceServiceCtor: typeof SourceEvidenceService;

  const registeredTempSources: string[] = [];

  function registerTempAdapter(options: {
    source: string;
    displayName: string;
    supportsAutomatedStaging: boolean;
    collectionUrlNull?: boolean;
  }) {
    const adapter = new SyntheticPeerAdapterCtor(options);
    registerUpstreamAdapter(adapter);
    registeredTempSources.push(options.source);
    return adapter;
  }

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-phase3a-multisource-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COS_GALLERY_MODE', '1');
    for (const [key, dir] of Object.entries({
      DATA_ROOT: path.join(root, 'data'),
      GALLERY_ROOT: path.join(root, 'gallery'),
      DB_DIR: path.join(root, 'db'),
      THUMBNAILS_DIR: path.join(root, 'thumbs'),
      PREVIEWS_DIR: path.join(root, 'previews')
    })) {
      vi.stubEnv(key, dir);
      await fs.mkdir(dir, { recursive: true });
    }
    vi.resetModules();

    ({ databaseManager } = await import('../src/db/database.js'));
    ({
      getUpstreamAdapter,
      listRegisteredUpstreamAdapters,
      registerUpstreamAdapter,
      unregisterUpstreamAdapter
    } = await import('../src/services/upstream/upstream-adapters.js'));
    const { WordPressJsonUpstreamAdapterBase: BaseCls } = await import(
      '../src/services/upstream/wordpress-json-adapter-base.js'
    );
    SyntheticPeerAdapterCtor = createSyntheticPeerAdapterClass(BaseCls);
    ({ UpstreamRadarService } = await import('../src/services/upstream/upstream-radar-service.js'));
    ({ UpstreamStagingService } = await import('../src/services/upstream/upstream-staging-service.js'));
    ({ SafeArchiveUnpacker } = await import('../src/services/upstream/safe-archive-unpacker.js'));
    ({ UpstreamPasswordVault } = await import('../src/services/upstream/upstream-password-vault.js'));
    ({ ArchiveCatalogService: ArchiveCatalogServiceCtor } = await import('../src/services/archive-catalog-service.js'));
    ({ CompanionReadService: CompanionReadServiceCtor } = await import('../src/services/companion-read-service.js'));
    ({ ResourceCatalogBuilder: ResourceCatalogBuilderCtor } = await import('../src/services/resource-catalog-builder.js'));
    ({ ResourceCatalogReadModel: ResourceCatalogReadModelCtor } = await import(
      '../src/services/resource-catalog-read-model.js'
    ));
    ({ SourceEvidenceService: SourceEvidenceServiceCtor } = await import('../src/services/source-evidence-service.js'));
    const { ArchiveBridgeService } = await import('../src/services/archive-bridge-service.js');
    const { createApp } = await import('../src/app.js');

    expect(databaseManager.connection).toBeTruthy();
    const resolvedGalleryRoot = path.resolve(path.join(root, 'gallery'));
    databaseManager.connection
      .prepare(
        `UPDATE storage_volumes
         SET root_path = ?, canonical_root_key = ?, is_enabled = 1, is_writable = 1, access_mode = 'read_write'
         WHERE id = 1`
      )
      .run(resolvedGalleryRoot, resolvedGalleryRoot.toLowerCase());
    bridgeToken = new ArchiveBridgeService().rotateToken();
    app = createApp();
  });

  afterAll(async () => {
    databaseManager.close();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    const db = databaseManager.connection;
    db.exec(`
      DELETE FROM upstream_unpack_jobs;
      DELETE FROM upstream_staging_tasks;
      DELETE FROM upstream_staging_batches;
      DELETE FROM upstream_collection_deliveries;
      DELETE FROM upstream_catalog_entries;
      DELETE FROM upstream_subscriptions;
      DELETE FROM upstream_sources;
      DELETE FROM archive_catalog_local_fulfillments;
      DELETE FROM archive_catalog_source_bindings;
      DELETE FROM archive_catalog_work_decisions;
      DELETE FROM archive_catalog_source_works;
      DELETE FROM archive_catalog_deliveries;
      DELETE FROM archive_catalog_collections;
      DELETE FROM archive_catalog_creator_sources;
      DELETE FROM archive_catalog_creator_aliases;
      DELETE FROM archive_catalog_creator_gallery_labels;
      DELETE FROM archive_catalog_local_works;
      DELETE FROM archive_catalog_works;
      DELETE FROM archive_catalog_local_creator_folders;
      DELETE FROM archive_catalog_creators;
      DELETE FROM post_items;
      DELETE FROM posts;
      UPDATE folders SET avatar_image_id = NULL;
      DELETE FROM images;
      DELETE FROM folders;
    `);
  });

  afterEach(() => {
    while (registeredTempSources.length > 0) {
      const src = registeredTempSources.pop()!;
      unregisterUpstreamAdapter(src);
    }
  });

  function seedSource(source: string, domain: string, enabled = 1): void {
    const db = databaseManager.connection;
    db.prepare(
      `INSERT OR REPLACE INTO upstream_sources (
         source, adapter_kind, display_name, enabled, mirror_domains_json, active_domain,
         category_slugs_json, excluded_category_ids_json, created_at, updated_at
       ) VALUES (?, 'wordpress-synth', ?, ?, ?, ?, '["synth-cosplay"]', '[]', ?, ?)`
    ).run(source, `Source ${source}`, enabled, JSON.stringify([domain]), domain, NOW, NOW);
  }

  function seedCreator(name: string, seedId: string): number {
    return Number(
      databaseManager.connection
        .prepare(
          `INSERT INTO archive_catalog_creators (
             canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at
           ) VALUES (?, ?, 'manual', ?, 1, ?, ?)`
        )
        .run(name, name.toLowerCase(), seedId, NOW, NOW).lastInsertRowid
    );
  }

  function seedOwnedCreator(name: string, seedId: string): { creatorId: number; localFolderId: number } {
    const db = databaseManager.connection;
    const creatorId = seedCreator(name, seedId);
    const resolvedGalleryRoot = path.resolve(path.join(root, 'gallery'));
    fsSync.mkdirSync(path.join(resolvedGalleryRoot, name, 'Baseline'), { recursive: true });
    const folderId = Number(
      db
        .prepare(`INSERT INTO folders (slug, name, folder_path, volume_id, role) VALUES (?, ?, ?, 1, 'normal')`)
        .run(seedId, name, name).lastInsertRowid
    );
    const localFolderId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_local_creator_folders (
             volume_id, gallery_folder_id, creator_id, root_path, relative_path, absolute_path, folder_name,
             match_status, match_method, is_active, scanned_at
           ) VALUES (1, ?, ?, ?, ?, ?, ?, 'matched', 'manual', 1, ?)`
        )
        .run(folderId, creatorId, resolvedGalleryRoot, name, path.join(resolvedGalleryRoot, name), name, NOW)
        .lastInsertRowid
    );
    // Add 1 owned local work so trackingGroup === 'owned'
    const workId = Number(
      db
        .prepare(`INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at) VALUES (?, ?, ?, ?)`)
        .run(creatorId, `${name} Owned Baseline`, NOW, NOW).lastInsertRowid
    );
    const postId = Number(
      db
        .prepare(`INSERT INTO posts (folder_id, source_path, sort_timestamp) VALUES (?, ?, 1)`)
        .run(folderId, `${name}/Baseline`).lastInsertRowid
    );
    const imageId = Number(
      db
        .prepare(
          `INSERT INTO images (
             folder_id, filename, extension, relative_path, absolute_path, file_size, width, height,
             mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path
           ) VALUES (?, '001.jpg', '.jpg', ?, ?, 1024, 100, 100, 'image/jpeg', ?, 1, ?, 1, 'thumb', 'preview')`
        )
        .run(
          folderId,
          `${name}/Baseline/001.jpg`,
          path.join(resolvedGalleryRoot, name, 'Baseline', '001.jpg'),
          `fp-${seedId}`,
          NOW
        )
        .lastInsertRowid
    );
    db.prepare(`INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, 1)`).run(postId, imageId);
    db.prepare(
      `INSERT INTO archive_catalog_local_works (
         local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name,
         parsed_source_order, image_count, video_count, total_bytes, match_status, is_active, scanned_at
       ) VALUES (?, ?, ?, 'Baseline', ?, 'Baseline', 1, 20, 0, 100000000, 'matched', 1, ?)`
    ).run(localFolderId, workId, postId, path.join(resolvedGalleryRoot, name, 'Baseline'), NOW);
    return { creatorId, localFolderId };
  }

  function seedSubscriptionAndEntries(
    source: string,
    creatorId: number,
    wpPostId: number,
    entries: Array<{
      order: number;
      entryKey?: string;
      cleanTitle: string;
      rawTitle?: string;
      mediaSummary?: string;
      bytes?: number;
    }>
  ): { subscriptionId: number; entryIds: number[] } {
    const db = databaseManager.connection;
    const subscriptionId = Number(
      db
        .prepare(
          `INSERT INTO upstream_subscriptions (
             source, creator_id, source_collection_id, wp_post_id, collection_title,
             last_modified_gmt, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, '2026-12-18T00:00:00', 1, ?, ?)`
        )
        .run(source, creatorId, `post:${wpPostId}`, wpPostId, `Collection ${source} ${wpPostId}`, NOW, NOW)
        .lastInsertRowid
    );
    const entryIds: number[] = [];
    const insertEntry = db.prepare(
      `INSERT INTO upstream_catalog_entries (
         subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title,
         media_summary, declared_images, declared_videos, declared_bytes, is_active, first_seen_at, last_seen_at, content_hash
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 30, 0, ?, 1, ?, ?, ?)`
    );
    for (const item of entries) {
      const padded = String(item.order).padStart(3, '0');
      const entryKey = item.entryKey ?? `ord:${item.order}`;
      const res = insertEntry.run(
        subscriptionId,
        source,
        entryKey,
        item.order,
        `NO.${padded}`,
        item.rawTitle ?? `NO.${padded} ${item.cleanTitle}`,
        item.cleanTitle,
        item.mediaSummary ?? '30P 120MB',
        item.bytes ?? 125829120,
        NOW,
        NOW,
        `hash-${source}-${wpPostId}-${entryKey}`
      );
      entryIds.push(Number(res.lastInsertRowid));
    }
    return { subscriptionId, entryIds };
  }

  it('registers built-in ecytt and costuan adapters in production and supports neutral register/unregister + WordPressJsonUpstreamAdapterBase fetchIndex', async () => {
    expect(listRegisteredUpstreamAdapters().map((adapter) => adapter.source)).toEqual(['ecytt', 'costuan']);
    expect(getUpstreamAdapter('unregistered-synth-src')).toBeUndefined();
    expect(getUpstreamAdapter('ecytt')?.supportsAutomatedStaging).toBe(true);
    const costuanAdapter = getUpstreamAdapter('costuan');
    expect(costuanAdapter).toBeDefined();
    expect(costuanAdapter?.adapterKind).toBe('wordpress-b2');
    expect(costuanAdapter?.supportsAutomatedStaging).toBe(true);
    expect([...(costuanAdapter?.defaultCategorySlugs ?? [])]).toEqual(['meituheji', 'qzhj', 'xrhj']);

    const betaAdapter = registerTempAdapter({
      source: 'synth-beta',
      displayName: 'Synth Beta',
      supportsAutomatedStaging: true
    });
    expect(listRegisteredUpstreamAdapters().map((adapter) => adapter.source).sort()).toEqual([
      'costuan',
      'ecytt',
      'synth-beta'
    ]);

    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes('/wp-json/wp/v2/categories')) {
        return new Response(JSON.stringify([{ id: 42, slug: 'synth-cosplay', count: 1 }]), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(
        JSON.stringify([
          {
            id: 9001,
            modified_gmt: '2026-12-18T01:00:00',
            categories: [42],
            title: { rendered: 'SynthCreator 合集 [12套]' }
          }
        ]),
        {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' }
        }
      );
    });

    const dnsLookupImpl = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const indexRes = await betaAdapter.fetchIndex({
      config: {
        source: 'synth-beta',
        adapterKind: 'wordpress-synth',
        displayName: 'Synth Beta',
        enabled: true,
        mirrorDomains: ['synth-beta.example'],
        activeDomain: 'synth-beta.example',
        categorySlugs: ['synth-cosplay'],
        excludedCategoryIds: [],
        syncIntervalMinutes: 720,
        cursorModifiedGmt: null
      },
      fetchImpl,
      dnsLookupImpl
    });

    expect(indexRes.resolvedDomain).toBe('synth-beta.example');
    expect(indexRes.items).toHaveLength(1);
    expect(indexRes.items[0]).toMatchObject({
      wpPostId: 9001,
      parsedIdentity: expect.objectContaining({
        primaryName: 'SynthCreator'
      })
    });
    expect(betaAdapter.buildCollectionUrl('synth-beta.example', 'post:9001')).toBe(
      'https://synth-beta.example/collection/9001.html'
    );
  });

  it('computes read-only cross-site overlap with strict negative vetoes, cluster-deduped summary/badges, independent HWMs, and post-fulfillment likely_owned_unaccepted', () => {
    registerTempAdapter({
      source: 'synth-beta',
      displayName: 'Synth Beta',
      supportsAutomatedStaging: true
    });
    const db = databaseManager.connection;
    seedSource('ecytt', 'upstream-wp.example', 1);
    seedSource('synth-beta', 'synth-beta.example', 1);

    const { creatorId, localFolderId } = seedOwnedCreator('SynthDual', 'dual-1');
    const ecyttSeed = seedSubscriptionAndEntries('ecytt', creatorId, 7101, [
      { order: 12, cleanTitle: '碧蓝航线 柴郡' },
      { order: 13, cleanTitle: '幻想企划 VOL.01' },
      { order: 14, cleanTitle: '2025年3月 泳装特辑' },
      { order: 15, cleanTitle: '星穹铁道 上篇' },
      { order: 16, cleanTitle: '神里绫华' },
      { order: 17, cleanTitle: 'Ecytt 独占套图' },
      // Two same-source colliding titles to prove disjoint-source cluster math never under-counts
      { order: 18, cleanTitle: '重复标题测试' },
      { order: 19, cleanTitle: '重复标题测试' }
    ]);
    const betaSeed = seedSubscriptionAndEntries('synth-beta', creatorId, 8101, [
      { order: 5, cleanTitle: '碧蓝航线 柴郡' }, // True cross-site overlap with ecytt NO.012
      { order: 6, cleanTitle: '幻想企划 VOL.02' }, // Veto: VOL.01 vs VOL.02
      { order: 7, cleanTitle: '2025年4月 泳装特辑' }, // Veto: different month
      { order: 8, cleanTitle: '星穹铁道 下篇' }, // Veto: 上篇 vs 下篇
      { order: 9, cleanTitle: '神里绫华 温泉篇' }, // Veto: loose substring must NOT match
      { order: 10, cleanTitle: 'Beta 独占套图' },
      { order: 11, cleanTitle: '重复标题测试' } // Two direct peers, but only one can join this entry's cluster.
    ]);

    const radar = new UpstreamRadarService(db);
    const ecyttRec = radar.getCreatorReconciliation(creatorId, 'ecytt');
    const betaRec = radar.getCreatorReconciliation(creatorId, 'synth-beta');

    const findEntry = (rec: typeof ecyttRec, order: number) =>
      rec.buckets.netMissing.find((item) => item.sourceOrder === order)!;

    // 1. True overlap matched cleanly
    expect(findEntry(ecyttRec, 12).peerMatches).toEqual([
      expect.objectContaining({
        source: 'synth-beta',
        entryId: betaSeed.entryIds[0],
        sourceOrderLabel: 'NO.005',
        stagingStatus: null
      })
    ]);
    expect(findEntry(ecyttRec, 12).hasInFlightPeerStaging).toBe(false);
    expect(findEntry(betaRec, 5).peerMatches).toEqual([
      expect.objectContaining({
        source: 'ecytt',
        entryId: ecyttSeed.entryIds[0],
        sourceOrderLabel: 'NO.012',
        stagingStatus: null
      })
    ]);
    expect(findEntry(betaRec, 5).hasInFlightPeerStaging).toBe(false);

    // 2. All 4 negative veto cases MUST have empty peerMatches (zero false positives)
    for (const order of [13, 14, 15, 16, 17]) {
      expect(findEntry(ecyttRec, order).peerMatches ?? []).toEqual([]);
    }
    for (const order of [6, 7, 8, 9, 10]) {
      expect(findEntry(betaRec, order).peerMatches ?? []).toEqual([]);
    }

    // 3. Pending feed counts unique creatorId (1, not 2) and exposes peerMatches
    const feed = radar.getPendingFeed();
    expect(feed.totalCreators).toBe(1);
    expect(feed.creators).toHaveLength(2);
    const betaFeedEntry = feed.creators
      .find((group) => group.source === 'synth-beta')!
      .entries.find((item) => item.sourceOrder === 5)!;
    expect(betaFeedEntry.peerMatches).toHaveLength(1);
    expect(betaFeedEntry.hasInFlightPeerStaging).toBe(false);

    // 4. Summary: unique creator counts, disjoint-source cluster dedup, and per-source bySource
    // Raw: ecytt=8, synth-beta=7 (sum=15).
    // Overlaps: #12/#5 count once. The three entries #18/#19/#11 count as two distinct clusters.
    // Expected cluster-deduplicated total = 15 - 2 = 13.
    const summaryBefore = radar.getSummary();
    expect(summaryBefore.subscribedCreators).toBe(1);
    expect(summaryBefore.ownedSubscribedCreators).toBe(1);
    expect(summaryBefore.creatorsWithNetMissing).toBe(1);
    expect(summaryBefore.ownedCreatorsWithNetMissing).toBe(1);
    expect(summaryBefore.ownedNetMissing).toBe(13);
    expect(summaryBefore.actionableBadgeCount).toBe(13);
    expect(summaryBefore.pipeline?.unscheduledOwnedNetMissing).toBe(13);
    expect(summaryBefore.bySource).toEqual([
      expect.objectContaining({
        source: 'ecytt',
        supportsAutomatedStaging: true,
        subscribedCreators: 1,
        ownedNetMissing: 8,
        unscheduledOwnedNetMissing: 8
      }),
      expect.objectContaining({
        source: 'costuan',
        enabled: false,
        supportsAutomatedStaging: true,
        subscribedCreators: 0,
        ownedNetMissing: 0,
        unscheduledOwnedNetMissing: 0
      }),
      expect.objectContaining({
        source: 'synth-beta',
        supportsAutomatedStaging: true,
        subscribedCreators: 1,
        ownedNetMissing: 7,
        unscheduledOwnedNetMissing: 7
      })
    ]);

    // 5. Staging ecytt#12 drops cluster-deduped unscheduledOwnedNetMissing from 13 -> 12
    //    and marks synth-beta#5 as hasInFlightPeerStaging = true!
    const staging = new UpstreamStagingService(db);
    const created = staging.createOrAppendBatch({
      source: 'ecytt',
      entryIds: [ecyttSeed.entryIds[0]!]
    });
    expect(created.createdCount).toBe(1);

    const summaryStaged = radar.getSummary();
    expect(summaryStaged.pipeline?.unscheduledOwnedNetMissing).toBe(12);
    expect(summaryStaged.pipeline?.stagingInFlightCount).toBe(1);
    const betaRecDuringStaging = radar.getCreatorReconciliation(creatorId, 'synth-beta');
    expect(findEntry(betaRecDuringStaging, 5).hasInFlightPeerStaging).toBe(true);

    // Cancelling the ecytt batch returns unscheduledOwnedNetMissing back to 13 and clears hasInFlightPeerStaging
    staging.cancelBatch(created.batch.id, { expectedVersion: created.batch.cancelVersion });
    const summaryAfterCancel = radar.getSummary();
    expect(summaryAfterCancel.pipeline?.unscheduledOwnedNetMissing).toBe(13);
    expect(findEntry(radar.getCreatorReconciliation(creatorId, 'synth-beta'), 5).hasInFlightPeerStaging).toBe(false);

    // One scheduled cluster can block both direct peers, regardless of selection order.
    const peerId = findEntry(betaRec, 11).entryId;
    const sameTitle = [18, 19].map((order) => findEntry(ecyttRec, order).entryId);
    const peerBatch = staging.createOrAppendBatch({ entryIds: [peerId] });
    const sameTitleFeed = () => radar.getPendingFeed({ source: 'ecytt' }).creators
      .flatMap((group) => group.entries).filter((entry) => sameTitle.includes(entry.entryId));
    expect(radar.getSummary().pipeline?.unscheduledOwnedNetMissing).toBe(12);
    const blocked = sameTitleFeed();
    expect(blocked).toHaveLength(2);
    for (const entry of blocked) {
      expect(entry.hasInFlightPeerStaging).toBe(true);
      expect(entry.peerMatches).toMatchObject([{ entryId: peerId, stagingBatchId: peerBatch.batch.id }]);
    }
    for (const entryIds of [sameTitle, [...sameTitle].reverse()]) {
      expect(() => staging.createOrAppendBatch({ entryIds })).toThrowError(expect.objectContaining({
        status: 409,
        code: 'PEER_SOURCE_ALREADY_IN_FLIGHT',
        details: expect.objectContaining({ skippedPeerInFlightCount: 2 })
      }));
    }
    expect(radar.getSummary().pipeline?.stagingInFlightCount).toBe(1);
    staging.cancelBatch(peerBatch.batch.id, { expectedVersion: peerBatch.batch.cancelVersion });
    expect(radar.getSummary().pipeline?.unscheduledOwnedNetMissing).toBe(13);
    expect(sameTitleFeed().map((entry) => entry.hasInFlightPeerStaging)).toEqual([false, false]);
    const recovered = staging.createOrAppendBatch({ entryIds: sameTitle });
    expect(recovered.createdCount).toBe(2);
    staging.cancelBatch(recovered.batch.id, { expectedVersion: recovered.batch.cancelVersion });

    // 6. Once source A (ecytt#12) is confirmed/fulfilled locally:
    //    - the sites advance their own reliableHighWaterMark independently.
    //    - synth-beta's overlapping NO.005 moves out of netMissing into likelyOwnedUnaccepted (NEVER confirmedSatisfied)!
    const localWorkId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at)
           VALUES (?, 'NO.012 碧蓝航线 柴郡', ?, ?)`
        )
        .run(creatorId, NOW, NOW).lastInsertRowid
    );
    const localWorkDir = path.resolve(path.join(root, 'gallery', 'SynthDual', 'NO.012 碧蓝航线 柴郡'));
    fsSync.mkdirSync(localWorkDir, { recursive: true });
    const folderRow = db.prepare(`SELECT id FROM folders WHERE name = 'SynthDual'`).get() as { id: number };
    const workPostId = Number(
      db
        .prepare(`INSERT INTO posts (folder_id, source_path, sort_timestamp) VALUES (?, ?, 2)`)
        .run(folderRow.id, 'SynthDual/NO.012 碧蓝航线 柴郡').lastInsertRowid
    );
    const workImgId = Number(
      db
        .prepare(
          `INSERT INTO images (
             folder_id, filename, extension, relative_path, absolute_path, file_size, width, height,
             mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path
           ) VALUES (?, '001.jpg', '.jpg', 'SynthDual/NO.012 碧蓝航线 柴郡/001.jpg', ?, 1024, 100, 100, 'image/jpeg', 'fp-dual-012', 2, ?, 2, 'thumb', 'preview')`
        )
        .run(folderRow.id, path.join(localWorkDir, '001.jpg'), NOW).lastInsertRowid
    );
    db.prepare(`INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, 1)`).run(workPostId, workImgId);
    const localCopyId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_local_works (
             local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name,
             parsed_source_order, image_count, video_count, total_bytes, match_status, is_active, scanned_at
           ) VALUES (?, ?, ?, 'NO.012 碧蓝航线 柴郡', ?, 'NO.012 碧蓝航线 柴郡',
             12, 30, 0, 125829120, 'matched', 1, ?)`
        )
        .run(localFolderId, localWorkId, workPostId, localWorkDir, NOW).lastInsertRowid
    );
    radar.confirmLegacyLocalCoverageBatch(creatorId, {
      source: 'ecytt',
      requestKey: 'phase3a-fulfill-1',
      items: [{ entryId: ecyttSeed.entryIds[0]!, localWorkId: localCopyId }]
    });

    const ecyttAfterFulfill = radar.getCreatorReconciliation(creatorId, 'ecytt');
    const betaAfterFulfill = radar.getCreatorReconciliation(creatorId, 'synth-beta');
    // Each subscription computes its own independent HWM (ecytt=12 from NO.012, synth-beta=5 from NO.005 — never leaked across sites)
    expect(ecyttAfterFulfill.counts.reliableHighWaterMark).toBe(12);
    expect(betaAfterFulfill.counts.reliableHighWaterMark).toBe(5);
    expect(betaAfterFulfill.buckets.netMissing.some((item) => item.sourceOrder === 5)).toBe(false);
    expect(betaAfterFulfill.buckets.confirmedSatisfied.some((item) => item.sourceOrder === 5)).toBe(false);
    expect(betaAfterFulfill.buckets.likelyOwnedUnaccepted.some((item) => item.sourceOrder === 5)).toBe(true);
  });

  it('enforces soft cross-site duplicate-staging skip with allowPeerDuplicate override, intra-request dedup, and supportsAutomatedStaging soft-gate', async () => {
    registerTempAdapter({
      source: 'synth-beta',
      displayName: 'Synth Beta',
      supportsAutomatedStaging: true
    });
    registerTempAdapter({
      source: 'synth-manual',
      displayName: 'Synth Manual Only',
      supportsAutomatedStaging: false
    });
    const db = databaseManager.connection;
    seedSource('ecytt', 'upstream-wp.example', 1);
    seedSource('synth-beta', 'synth-beta.example', 1);
    seedSource('synth-manual', 'synth-manual.example', 1);

    const { creatorId } = seedOwnedCreator('SynthGuard', 'guard-1');
    const ecyttSeed = seedSubscriptionAndEntries('ecytt', creatorId, 7201, [
      { order: 1, cleanTitle: '夜兰 晚礼服' },
      { order: 2, cleanTitle: '雷电将军 樱花' }
    ]);
    const betaSeed = seedSubscriptionAndEntries('synth-beta', creatorId, 8201, [
      { order: 10, cleanTitle: '夜兰 晚礼服' }, // Peer of ecytt#1
      { order: 11, cleanTitle: '雷电将军 樱花' }, // Peer of ecytt#2
      { order: 12, cleanTitle: '甘雨 独享' }
    ]);
    const manualSeed = seedSubscriptionAndEntries('synth-manual', creatorId, 8301, [
      { order: 1, cleanTitle: '手动解包专属套图' }
    ]);

    const staging = new UpstreamStagingService(db);

    // 1. supportsAutomatedStaging === false is hard-rejected on automated staging (400),
    //    while SafeArchiveUnpacker & UpstreamPasswordVault still accept synth-manual!
    expect(() =>
      staging.createOrAppendBatch({
        source: 'synth-manual',
        entryIds: [manualSeed.entryIds[0]!]
      })
    ).toThrow(/暂未开放自动转存/);

    // Use public SafeArchiveUnpacker.scanInbox() (never calling private helpers) to prove synth-manual is recognized
    const manualInboxRoot = path.join(root, 'manual-unpack-inbox');
    const manualCreatorDir = path.join(manualInboxRoot, '2026-12-18-b1', 'synth-manual__SynthGuard');
    fsSync.mkdirSync(manualCreatorDir, { recursive: true });
    // Write a minimal 7z magic header so detectArchiveMagicFile classifies it as an archive candidate
    fsSync.writeFileSync(path.join(manualCreatorDir, '001'), Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]));
    const unpacker = new SafeArchiveUnpacker({ db });
    unpacker.saveSettings({ unpackInboxRoot: manualInboxRoot, fileStableSeconds: 0 });
    const scan = await unpacker.scanInbox();
    expect(scan.manualItems.some((item) => item.inferredSource === 'synth-manual')).toBe(true);
    const vault = new UpstreamPasswordVault(db);
    const addedPw = vault.addEntry({
      source: 'synth-manual',
      password: 'synth-manual-pass-1',
      label: 'manual-only'
    });
    expect(addedPw.source).toBe('synth-manual');

    // 2. Intra-request cross-site duplicate pair [ecytt#1, beta#10] skips beta#10 automatically
    //    AND populates concrete stagingBatchId === mixedBatch.batch.id (P2-1)
    const mixedBatch = staging.createOrAppendBatch({
      entryIds: [ecyttSeed.entryIds[0]!, betaSeed.entryIds[0]!]
    });
    expect(mixedBatch.createdCount).toBe(1);
    expect(mixedBatch.skippedPeerInFlightCount).toBe(1);
    expect(mixedBatch.skippedPeerInFlightEntries).toEqual([
      expect.objectContaining({
        entryId: betaSeed.entryIds[0]!,
        source: 'synth-beta',
        peerMatches: [
          expect.objectContaining({
            source: 'ecytt',
            entryId: ecyttSeed.entryIds[0]!,
            stagingBatchId: mixedBatch.batch.id
          })
        ]
      })
    ]);

    // 3. Submitting ONLY beta#10 on a new batch OR appending to an EXISTING batch throws 409 PEER_SOURCE_ALREADY_IN_FLIGHT (P1-1)
    for (const batchIdArg of [undefined, mixedBatch.batch.id]) {
      try {
        staging.createOrAppendBatch({
          ...(batchIdArg ? { batchId: batchIdArg } : {}),
          source: 'synth-beta',
          entryIds: [betaSeed.entryIds[0]!]
        });
        expect.fail('Expected 409 PEER_SOURCE_ALREADY_IN_FLIGHT');
      } catch (err: unknown) {
        expect(err).toMatchObject({
          code: 'PEER_SOURCE_ALREADY_IN_FLIGHT',
          status: 409,
          details: {
            skippedPeerInFlightCount: 1,
            skippedPeerInFlightEntries: [
              expect.objectContaining({
                entryId: betaSeed.entryIds[0]!
              })
            ]
          }
        });
      }
    }

    // 3b. Unregistered source fails closed with 404 UNSUPPORTED_SOURCE (P2-5)
    try {
      staging.createOrAppendBatch({
        source: 'unregistered-ghost',
        entryIds: [ecyttSeed.entryIds[1]!]
      });
      expect.fail('Expected 404 UNSUPPORTED_SOURCE');
    } catch (err: unknown) {
      expect(err).toMatchObject({
        code: 'UNSUPPORTED_SOURCE',
        status: 404
      });
    }

    // 4. Submitting [beta#10 (peer in-flight), beta#12 (unique)] skips beta#10 and enqueues beta#12
    const partialBatch = staging.createOrAppendBatch({
      source: 'synth-beta',
      entryIds: [betaSeed.entryIds[0]!, betaSeed.entryIds[2]!]
    });
    expect(partialBatch.createdCount).toBe(1);
    expect(partialBatch.skippedPeerInFlightCount).toBe(1);

    // The same request now hits one peer and one already active entry, not two peers.
    expect(() => staging.createOrAppendBatch({
      source: 'synth-beta',
      entryIds: [betaSeed.entryIds[0]!, betaSeed.entryIds[2]!]
    })).toThrow(expect.objectContaining({
      status: 409,
      code: 'PEER_SOURCE_ALREADY_IN_FLIGHT',
      message: expect.stringContaining('跨站防重跳过 1 条来源记录'),
      details: expect.objectContaining({ skippedPeerInFlightCount: 1 })
    }));

    // 5. Explicit allowPeerDuplicate: true overrides the soft guard
    const overrideBatch = staging.createOrAppendBatch({
      batchId: partialBatch.batch.id,
      entryIds: [betaSeed.entryIds[0]!],
      allowPeerDuplicate: true
    });
    expect(overrideBatch.createdCount).toBe(1);
    expect(overrideBatch.skippedPeerInFlightCount).toBe(0);
  });

  it.each([
    // Catalog, new snapshot, timing, expected result for entry 2.
    ['owned', 'placeholder', 'before', false],
    ['owned', 'placeholder', 'late', false],
    ['owned', 'placeholder', 'whole retry', false],
    ['owned', 'mixed', 'before', false],
    ['owned', 'unchanged', 'before', true],
    ['owned', 'media suffix', 'before', true],
    ['owned', 'zero counts', 'before', true],
    ['work without local copy', 'zero counts', 'before', true],
    ['roster', 'media suffix', 'before', true],
    ['roster', 'zero counts', 'before', false],
    ['roster', 'zero counts', 'late', false],
    ['roster', 'zero counts', 'whole retry', false],
    ['roster', 'zero counts', 'metadata loss', false]
  ] as const)('preserves automatic scope for a partial subscription retry (%s, %s, %s)', async (catalog, state, timing, addSecond) => {
    const db = databaseManager.connection;
    seedSource('ecytt', 'upstream-wp.example');
    seedSource('costuan', 'upstream-peer.example');
    const creatorId = catalog === 'owned' ? seedOwnedCreator('SynthRetry', 'retry-1').creatorId : seedCreator('SynthRetry', 'retry-1');
    if (catalog === 'work without local copy') {
      db.prepare("INSERT INTO archive_catalog_works (creator_id, display_title) VALUES (?, 'Unrelated Work')").run(creatorId);
    }
    const peers = [{ order: 2, cleanTitle: '樱花夜景' }];
    if (state === 'mixed') peers.push({ order: 4, cleanTitle: '晴空花园' });
    const peer = seedSubscriptionAndEntries('costuan', creatorId, 7201, peers);
    const sub = seedSubscriptionAndEntries('ecytt', creatorId, 7202, [...peers, { order: 3, cleanTitle: '独享晚霞' }]);
    const post = (body: object) =>
      requestTestApp(app, 'POST', '/api/admin/upstream-radar/staging/batches', { 'x-foldergram-intent': '1' }, body);
    expect((await post({ entryIds: peer.entryIds })).status).toBe(201);
    const initial = await post({ source: 'ecytt', subscriptionIds: [sub.subscriptionId] });
    expect(initial).toMatchObject({ status: 201, body: { createdCount: 1, skippedPeerInFlightCount: peers.length } });
    const batchId = initial.body.batch.id;
    const queued = () => db.prepare('SELECT source_order FROM upstream_staging_tasks WHERE batch_id = ? ORDER BY source_order').all(batchId);
    expect(queued()).toEqual([{ source_order: 3 }]);
    const updateTitle = () => db.prepare(
      `UPDATE upstream_catalog_entries SET raw_title = 'NO.002 上游暂缺', clean_title = ?,
       media_summary = NULL, declared_images = ?, declared_bytes = NULL, declared_videos = NULL WHERE id = ?`
    ).run(state === 'media suffix' || state === 'zero counts' ? '上游暂缺 [30P 120MB]' : '上游暂缺',
      state === 'zero counts' ? 0 : null, sub.entryIds[0]!);
    if (timing === 'metadata loss') {
      updateTitle();
      db.prepare("UPDATE upstream_catalog_entries SET media_summary = '20P' WHERE id = ?").run(sub.entryIds[0]!);
    }
    if (timing !== 'before') {
      const radar = new UpstreamRadarService(db);
      const reconcile = radar.getSubscriptionsReconciliationBatch.bind(radar);
      const spy = vi.spyOn(UpstreamRadarService.prototype, 'getSubscriptionsReconciliationBatch').mockImplementationOnce((...args) => {
        const result = reconcile(...args);
        updateTitle();
        return result;
      });
      onTestFinished(() => spy.mockRestore());
    } else if (state !== 'unchanged') updateTitle();
    if (state === 'zero counts' && timing === 'before') {
      const rec = new UpstreamRadarService(db).getSubscriptionsReconciliationBatch([sub.subscriptionId], { includePeerMatches: true });
      // Radar only derives media from a suffix on the roster fast path when both counts are null.
      expect(rec.get(sub.subscriptionId)?.buckets.netMissing.find(e => e.entryId === sub.entryIds[0])?.isUpstreamPlaceholder).toBe(!addSecond);
    }
    const entryIds = initial.body.skippedPeerInFlightEntries.map((item: { entryId: number }) => item.entryId);
    const scope = timing === 'whole retry'
      ? { subscriptionIds: [sub.subscriptionId] }
      : { entryIds, excludeUpstreamPlaceholders: true };
    const retry = await post({ batchId, source: 'ecytt', allowPeerDuplicate: true, ...scope });
    if (state === 'mixed' || addSecond) {
      expect(retry).toMatchObject({ status: 201, body: { createdCount: 1, skippedIneligibleCount: state === 'mixed' ? 1 : 0 } });
      expect(queued()).toEqual(state === 'mixed' ? [{ source_order: 3 }, { source_order: 4 }] : [{ source_order: 2 }, { source_order: 3 }]);
    } else {
      expect(queued()).toEqual([{ source_order: 3 }]);
      expect(retry).toMatchObject({ status: 400, body: { code: 'NO_ELIGIBLE_ENTRIES', message: expect.stringContaining('上游暂缺占位') } });
      expect((await post({ batchId, source: 'ecytt', entryIds })).status).toBe(201);
      expect(queued()).toEqual([{ source_order: 2 }, { source_order: 3 }]);
    }
  });

  it('protects unmodified Bridge v0.2.0 with default ecytt-only claim while enabling multi-source claim and adapter buildCollectionUrl', async () => {
    registerTempAdapter({
      source: 'synth-beta',
      displayName: 'Synth Beta',
      supportsAutomatedStaging: true
    });
    const db = databaseManager.connection;
    seedSource('ecytt', 'upstream-wp.example', 1);
    seedSource('synth-beta', 'synth-beta.example', 1);

    const { creatorId: betaCreatorId } = seedOwnedCreator('SynthBetaFirst', 'bf-1');
    const { creatorId: ecyttCreatorId } = seedOwnedCreator('SynthEcyttSecond', 'es-1');
    const betaSeed = seedSubscriptionAndEntries('synth-beta', betaCreatorId, 9001, [
      { order: 1, cleanTitle: 'Beta Older Set' }
    ]);
    const ecyttSeed = seedSubscriptionAndEntries('ecytt', ecyttCreatorId, 9002, [
      { order: 1, cleanTitle: 'Ecytt Newer Set' }
    ]);

    const staging = new UpstreamStagingService(db);
    // Create synth-beta batch FIRST (older created_at) and ecytt batch SECOND
    const betaBatch = staging.createOrAppendBatch({
      source: 'synth-beta',
      entryIds: [betaSeed.entryIds[0]!]
    });
    const ecyttBatch = staging.createOrAppendBatch({
      source: 'ecytt',
      entryIds: [ecyttSeed.entryIds[0]!]
    });
    db.prepare(`UPDATE upstream_staging_batches SET created_at = '2026-12-17T00:00:00.000Z' WHERE id = ?`).run(
      betaBatch.batch.id
    );
    db.prepare(`UPDATE upstream_staging_batches SET created_at = '2026-12-18T00:00:00.000Z' WHERE id = ?`).run(
      ecyttBatch.batch.id
    );

    const bridgeHeaders = { 'x-cosgallery-bridge-token': bridgeToken };

    // 1. /ping advertises both v1 and multi-source claim capability
    const pingRes = await requestTestApp(app, 'GET', '/api/archive-bridge/ping', bridgeHeaders);
    expect(pingRes.status).toBe(200);
    expect(pingRes.body).toEqual({
      ok: true,
      service: 'cosgallery-archive-bridge',
      version: 4,
      capabilities: {
        upstreamStagingV1: true,
        upstreamStagingMultiSourceClaim: true
      }
    });

    // 2. Bridge v0.2.0 omitted source/sources payload claims ONLY ecytt (zero head-of-line blocking by older synth-beta!)
    const v020Claim = await requestTestApp(app, 'POST', '/api/archive-bridge/upstream-staging/claim', bridgeHeaders, {
      workerId: 'stager-v020'
    });
    expect(v020Claim.status).toBe(200);
    expect(v020Claim.body).toMatchObject({
      ok: true,
      claim: {
        batch: { id: ecyttBatch.batch.id },
        subscription: {
          source: 'ecytt',
          collectionUrl: 'https://upstream-wp.example/9002.html'
        }
      }
    });

    // 3. Conflicting source + sources intersection returns claim: null
    const emptyIntersection = await requestTestApp(
      app,
      'POST',
      '/api/archive-bridge/upstream-staging/claim',
      bridgeHeaders,
      {
        workerId: 'stager-v030',
        source: 'ecytt',
        sources: ['synth-beta']
      }
    );
    expect(emptyIntersection.status).toBe(200);
    expect(emptyIntersection.body).toEqual({ ok: true, claim: null });

    // 4. Multi-source stager explicitly declaring sources claims synth-beta with custom adapter buildCollectionUrl!
    const multiClaim = await requestTestApp(app, 'POST', '/api/archive-bridge/upstream-staging/claim', bridgeHeaders, {
      workerId: 'stager-v030',
      sources: ['ecytt', 'synth-beta']
    });
    expect(multiClaim.status).toBe(200);
    expect(multiClaim.body).toMatchObject({
      ok: true,
      claim: {
        batch: { id: betaBatch.batch.id },
        subscription: {
          source: 'synth-beta',
          collectionUrl: 'https://synth-beta.example/collection/9001.html'
        }
      }
    });
  });

  it('attaches otherBoundSources in cold-start preview and resolves non-ecytt reconciliation via HTTP without ecytt hardcoding', async () => {
    registerTempAdapter({
      source: 'synth-beta',
      displayName: 'Synth Beta',
      supportsAutomatedStaging: true
    });
    const db = databaseManager.connection;
    seedSource('ecytt', 'upstream-wp.example', 1);
    seedSource('synth-beta', 'synth-beta.example', 1);

    const { creatorId: ecyttOnlyId } = seedOwnedCreator('OnlyEcyttCreator', 'oe-1');
    const { creatorId: betaOnlyId } = seedOwnedCreator('OnlyBetaCreator', 'ob-1');
    seedSubscriptionAndEntries('ecytt', ecyttOnlyId, 7301, [{ order: 1, cleanTitle: 'Ecytt Set' }]);
    const betaSeed = seedSubscriptionAndEntries('synth-beta', betaOnlyId, 8301, [
      { order: 2, cleanTitle: 'Beta Only Set' }
    ]);

    const radar = new UpstreamRadarService(db, {
      fetchImpl: vi.fn(async (input) => {
        const url = String(input);
        if (url.includes('/wp-json/wp/v2/categories')) {
          return new Response(JSON.stringify([{ id: 42, slug: 'synth-cosplay', count: 1 }]), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        return new Response(
          JSON.stringify([
            {
              id: 8801,
              modified_gmt: '2026-12-18T02:00:00',
              categories: [42],
              title: { rendered: 'OnlyEcyttCreator 合集 [5套]' }
            }
          ]),
          {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' }
          }
        );
      }),
      dnsLookupImpl: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }])
    });

    const preview = await radar.previewColdStartBindings('synth-beta', { persistActiveDomain: false });
    expect(preview.items).toEqual([
      expect.objectContaining({
        wpPostId: 8801,
        confidence: 'exact_unique',
        collectionUrl: 'https://synth-beta.example/collection/8801.html',
        otherBoundSources: ['ecytt']
      })
    ]);
    expect(preview.unboundOwnedCreators).toEqual([
      expect.objectContaining({
        creatorId: ecyttOnlyId,
        otherBoundSources: ['ecytt']
      })
    ]);

    // HTTP reconciliation route works for synth-beta-only creator with omitted source, explicit source, and subscriptionId
    const adminHeaders = { 'x-foldergram-intent': '1' };
    const omittedSourceRes = await requestTestApp(
      app,
      'GET',
      `/api/admin/upstream-radar/creators/${betaOnlyId}/reconciliation`,
      adminHeaders
    );
    expect(omittedSourceRes.status).toBe(200);
    expect(omittedSourceRes.body).toMatchObject({
      creatorId: betaOnlyId,
      source: 'synth-beta',
      subscriptionId: betaSeed.subscriptionId
    });

    const explicitSubRes = await requestTestApp(
      app,
      'GET',
      `/api/admin/upstream-radar/creators/${betaOnlyId}/reconciliation?source=synth-beta&subscriptionId=${betaSeed.subscriptionId}`,
      adminHeaders
    );
    expect(explicitSubRes.status).toBe(200);
    expect(explicitSubRes.body).toMatchObject({
      creatorId: betaOnlyId,
      source: 'synth-beta',
      subscriptionId: betaSeed.subscriptionId
    });
  });

  it('prevents cross-module single-source traps across ArchiveCatalogService, ResourceCatalogBuilder, CompanionReadService, and SourceEvidenceService', async () => {
    registerTempAdapter({
      source: 'synth-beta',
      displayName: 'Synth Beta',
      supportsAutomatedStaging: true
    });
    const memDb = new DatabaseSync(':memory:');
    try {
      memDb.exec(schemaSql);
      memDb.exec(`
        INSERT INTO upstream_sources (
          source, adapter_kind, display_name, enabled, mirror_domains_json, active_domain,
          category_slugs_json, excluded_category_ids_json, created_at, updated_at
        ) VALUES ('ecytt', 'wordpress-zibll', 'Synth Ecytt', 1, '["upstream-wp.example"]', 'upstream-wp.example', '["cosplay-gallery"]', '[]', '${NOW}', '${NOW}'),
                 ('synth-beta', 'wordpress-synth', 'Synth Beta', 1, '["synth-beta.example"]', 'synth-beta.example', '["synth-cosplay"]', '[]', '${NOW}', '${NOW}'),
                 ('costuan', 'wordpress-synth', 'Legacy Costuan Row', 0, '[]', NULL, '[]', '[]', '${NOW}', '${NOW}');
        INSERT INTO archive_catalog_creators (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, created_at, updated_at)
        VALUES (1, 'TrapAlpha', 'trapalpha', 'manual', 'ta-1', '${NOW}', '${NOW}'),
               (2, 'TrapBeta', 'trapbeta', 'manual', 'tb-1', '${NOW}', '${NOW}');
        INSERT INTO folders (id, slug, name, folder_path, volume_id, role)
        VALUES (1, 'trapalpha', 'TrapAlpha', 'TrapAlpha', 1, 'normal');
      `);

      // 1. ArchiveCatalogService: modern radar collection (source_collection_id='post:9001') with source_works
      //    MUST NOT cause unlinked local folder NO.048 to become 'ambiguous' during local scan!
      const galleryRoot = path.join(root, 'trap-gallery');
      const creatorDir = path.join(galleryRoot, 'TrapAlpha');
      const workDir = path.join(creatorDir, 'NO.048 Local Ecytt Set');
      await fs.mkdir(workDir, { recursive: true });
      await fs.writeFile(path.join(workDir, '001.jpg'), 'synthetic-jpeg');

      memDb.prepare(
        `UPDATE storage_volumes SET root_path = ?, canonical_root_key = ? WHERE id = 1`
      ).run(path.resolve(galleryRoot), path.resolve(galleryRoot).toLowerCase());
      memDb.exec(`
        INSERT INTO upstream_subscriptions (
          id, source, creator_id, source_collection_id, wp_post_id, collection_title, is_active, created_at, updated_at
        ) VALUES (800, 'costuan', 1, 'post:9009', 9009, 'Bare vs Post Exclusion', 1, '${NOW}', '${NOW}');
        INSERT INTO archive_catalog_collections (id, creator_id, source, source_collection_id, title, observed_at, is_active, created_at, updated_at)
        VALUES (501, 1, 'costuan', 'post:9001', 'Modern Radar Costuan Collection', '${NOW}', 1, '${NOW}', '${NOW}'),
               (509, 1, 'costuan', '9009', 'Legacy Bare-Digit Collection Covered By Radar', '${NOW}', 1, '${NOW}', '${NOW}');
        INSERT INTO archive_catalog_works (id, creator_id, display_title, created_at, updated_at)
        VALUES (601, 1, 'NO.048 Different Costuan Title', '${NOW}', '${NOW}'),
               (609, 1, 'NO.048 Bare Digit Costuan Title', '${NOW}', '${NOW}');
        INSERT INTO archive_catalog_source_works (id, work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, is_active, first_seen_at, last_seen_at)
        VALUES (701, 601, 501, 'costuan', 'post:9001:NO.048', 48, 'NO.048', 'Different Costuan Title', 1, '${NOW}', '${NOW}'),
               (709, 609, 509, 'costuan', '9009:NO.048', 48, 'NO.048', 'Bare Digit Costuan Title', 1, '${NOW}', '${NOW}');
      `);

      const catalogService = new ArchiveCatalogServiceCtor(memDb);
      const scanRes = await catalogService.reconcileLocalRoot(galleryRoot, undefined, { volumeId: 1 });
      expect(scanRes.ambiguousWorks).toBe(0);
      const localWorkRow = memDb
        .prepare(`SELECT match_status, match_method FROM archive_catalog_local_works WHERE folder_name = 'NO.048 Local Ecytt Set'`)
        .get() as { match_status: string; match_method: string | null };
      expect(localWorkRow.match_status).not.toBe('ambiguous');
      expect(localWorkRow.match_method).not.toBe('source-numbering-title-review');

      // 2. ResourceCatalogBuilder: delegates URL building for non-ecytt source_works to adapter.buildCollectionUrl
      memDb.exec(`
        INSERT INTO upstream_subscriptions (
          id, source, creator_id, source_collection_id, wp_post_id, collection_title, is_active, created_at, updated_at
        ) VALUES (801, 'synth-beta', 1, 'post:9001', 9001, 'TrapAlpha 合集', 1, '${NOW}', '${NOW}');
        INSERT INTO archive_catalog_collections (id, creator_id, source, source_collection_id, title, observed_at, is_active, created_at, updated_at)
        VALUES (502, 1, 'synth-beta', 'post:9001', 'Synth Beta Collection', '${NOW}', 1, '${NOW}', '${NOW}');
        INSERT INTO archive_catalog_works (id, creator_id, display_title, created_at, updated_at)
        VALUES (602, 1, 'NO.001 Beta Linked Work', '${NOW}', '${NOW}');
        INSERT INTO archive_catalog_source_works (id, work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, is_active, first_seen_at, last_seen_at)
        VALUES (702, 602, 502, 'synth-beta', 'post:9001:NO.001', 1, 'NO.001', 'Beta Linked Work', 1, '${NOW}', '${NOW}');
        INSERT INTO archive_catalog_local_works (
          id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name,
          parsed_source_order, image_count, video_count, total_bytes, match_status, is_active, scanned_at
        ) VALUES (
          902,
          (SELECT id FROM archive_catalog_local_creator_folders WHERE creator_id = 1 LIMIT 1),
          602,
          NULL,
          'NO.001 Beta Linked Work',
          '/gallery/TrapAlpha/NO.001 Beta Linked Work',
          'NO.001 Beta Linked Work',
          1, 10, 0, 1000, 'matched', 1, '${NOW}'
        );
      `);
      const builder = new ResourceCatalogBuilderCtor(memDb);
      const snapshot = builder.generate(1);
      const betaWorkRow = snapshot.page.items.find((item) => item.workId === 602);
      expect(betaWorkRow?.sources).toContainEqual(
        expect.objectContaining({
          platform: 'synth-beta',
          url: 'https://synth-beta.example/collection/9001.html'
        })
      );

      // 3. CompanionReadService: resolves synth-beta mirror domain via upstream_subscriptions (not ecytt-only)
      const readModel = new ResourceCatalogReadModelCtor(memDb);
      readModel.rebuildCreator(1);
      const companion = new CompanionReadServiceCtor(memDb);
      const [resolved] = companion.resolveBatch([
        {
          requestKey: 'beta-page',
          site: 'synth-beta.example',
          pageType: 'resource',
          pageIdentifier: '/collection/9001.html',
          candidateNames: []
        }
      ]);
      expect(resolved).toMatchObject({
        matchStatus: 'matched',
        matchedBy: 'source_relation',
        creator: { creatorId: 1 }
      });

      // 4. SourceEvidenceService: detects post:9001 <-> 9001 conflict across upstream_subscriptions & dynamic mirrors
      const evidence = new SourceEvidenceServiceCtor(memDb);
      const saved = evidence.save({
        creatorId: 2,
        requestId: 'multi-source-conflict-check',
        record: {
          platform: 'synth-beta',
          pageUrl: 'https://synth-beta.example/collection/9001.html',
          pageTitle: 'TrapBeta 合集 [3套]',
          method: 'manual',
          rawDirectoryText: 'NO.001 One',
          observedAt: NOW
        }
      });
      expect(saved.identityState).toBe('conflict');

      // 5. [P1-7] Respect adapter explicit `null` for non-collection paths on custom-URL sites (and reject leading-zero bare IDs)
      const [nonCollectionResolved, leadingZeroResolved] = companion.resolveBatch([
        {
          requestKey: 'beta-non-collection',
          site: 'synth-beta.example',
          pageType: 'resource',
          pageIdentifier: '/9001.html',
          candidateNames: []
        },
        {
          requestKey: 'beta-leading-zero',
          site: 'synth-beta.example',
          pageType: 'resource',
          pageIdentifier: '/009001.html',
          candidateNames: []
        }
      ]);
      expect(nonCollectionResolved.matchStatus).toBe('unresolved');
      expect(leadingZeroResolved.matchStatus).toBe('unresolved');

      const nonCollectionEvidence = evidence.save({
        creatorId: 2,
        requestId: 'beta-non-collection-evidence',
        record: {
          platform: 'synth-beta',
          pageUrl: 'https://synth-beta.example/9001.html',
          pageTitle: 'Notice Post',
          method: 'manual',
          rawDirectoryText: 'General announcement',
          observedAt: NOW
        }
      });
      // Must keep full pageUrl as pageKey instead of hijacking canonical `post:9001`!
      expect(nonCollectionEvidence.pageKey).toBe('https://synth-beta.example/9001.html');
      expect(nonCollectionEvidence.identityState).toBe('candidate');

      // 6. [P1-8] SourceEvidenceService.identity checks equivalent keys ('post:100' <-> '100') in source_evidence_pages itself
      const evPage1 = evidence.save({
        creatorId: 1,
        requestId: 'ev-post-100',
        record: {
          platform: 'ecytt',
          pageUrl: 'https://upstream-wp.example/100.html',
          pageTitle: 'TrapAlpha 合集',
          method: 'manual',
          rawDirectoryText: 'NO.001 Set',
          observedAt: NOW
        }
      });
      expect(evPage1.pageKey).toBe('post:100');
      evidence.confirmIdentity(evPage1.id, {
        creatorId: 1,
        requestId: 'ev-confirm-post-100',
        reason: 'confirmed page',
        expectedRevision: 0
      });
      // Seed bare key row collision check via direct synthetic costuan equivalent key
      memDb.exec(
        `INSERT INTO source_evidence_pages(platform, page_key, creator_id, created_at)
         VALUES ('costuan', 'post:200', 1, '${NOW}')`
      );
      const bareConflict = evidence.save({
        creatorId: 2,
        requestId: 'ev-bare-200',
        record: {
          platform: 'costuan',
          pageUrl: 'https://www.costuan.com/200.html',
          pageTitle: 'TrapBeta COS写真图片包合集[1套]',
          method: 'manual',
          rawDirectoryText: 'NO.001 Set',
          observedAt: NOW
        }
      });
      expect(bareConflict.identityState).toBe('conflict');
    } finally {
      memDb.close();
    }
  });

  it('Round 2 regressions: collision-before-peer-dedup (P1-2), caller order (P2-1), cross-source ignore/confirm (P2-2), raw_title cache parity (P2-3), punctuation veto (P2-4), Bridge boundaries (P3-1/P3-2), registry cache invalidation (P3-3), and syncSource E2E (P2-9)', async () => {
    registerTempAdapter({
      source: 'synth-beta',
      displayName: 'Synth Beta',
      supportsAutomatedStaging: true
    });
    const db = databaseManager.connection;
    seedSource('ecytt', 'upstream-wp.example', 1);
    seedSource('synth-beta', 'synth-beta.example', 1);

    // 1. [P1-2] & [P2-1]: Same-request collision on ecytt (dual NO.263) must NOT suppress valid synth-beta peer;
    //    caller order [betaEntry, ecyttEntry] must keep betaEntry and report concrete stagingBatchId.
    const { creatorId: c1 } = seedOwnedCreator('SynthCollisionOrder', 'co-1');
    const ecyttSub = seedSubscriptionAndEntries('ecytt', c1, 7401, [
      { order: 263, entryKey: 'ord:263', cleanTitle: '碰撞同套 阿尔法' },
      { order: 263, entryKey: 'ord:263#2', cleanTitle: '碰撞另一套 贝塔' },
      { order: 10, cleanTitle: '顺序优先测试 夕阳' }
    ]);
    const betaSub = seedSubscriptionAndEntries('synth-beta', c1, 8401, [
      { order: 50, cleanTitle: '碰撞同套 阿尔法' },
      { order: 51, cleanTitle: '顺序优先测试 夕阳' }
    ]);

    const staging = new UpstreamStagingService(db);
    const colRes = staging.createOrAppendBatch({
      entryIds: [ecyttSub.entryIds[0]!, ecyttSub.entryIds[1]!, betaSub.entryIds[0]!]
    });
    expect(colRes.createdCount).toBe(1);
    expect(colRes.skippedAmbiguousTargetCount).toBe(2);
    expect(colRes.skippedPeerInFlightCount).toBe(0);

    // Caller order: [betaSub#51, ecyttSub#10] -> beta wins and ecytt is skipped with concrete batchId
    const orderRes = staging.createOrAppendBatch({
      entryIds: [betaSub.entryIds[1]!, ecyttSub.entryIds[2]!]
    });
    expect(orderRes.createdCount).toBe(1);
    expect(orderRes.skippedPeerInFlightCount).toBe(1);
    expect(orderRes.skippedPeerInFlightEntries[0]).toMatchObject({
      entryId: ecyttSub.entryIds[2]!,
      source: 'ecytt',
      peerMatches: [
        expect.objectContaining({
          source: 'synth-beta',
          entryId: betaSub.entryIds[1]!,
          stagingBatchId: orderRes.batch.id
        })
      ]
    });

    // 2. [P2-2]: confirmLegacyLocalCoverageBatch rejects mismatched source+subscriptionId with 400 SOURCE_MISMATCH
    //    AND ignoreEntries/unignoreEntries with omitted source/subscriptionId works on synth-beta entries!
    const radar = new UpstreamRadarService(db);
    try {
      radar.confirmLegacyLocalCoverageBatch(c1, {
        source: 'ecytt',
        subscriptionId: betaSub.subscriptionId,
        requestKey: 'mismatch-test-1',
        items: [{ entryId: betaSub.entryIds[0]!, localWorkId: 1 }]
      });
      expect.fail('Expected 400 SOURCE_MISMATCH');
    } catch (err: unknown) {
      expect(err).toMatchObject({ code: 'SOURCE_MISMATCH', status: 400 });
    }
    const ignored = radar.ignoreEntries(c1, { entryIds: [betaSub.entryIds[0]!] });
    expect(ignored.ignoredCount).toBe(1);
    const restored = radar.unignoreEntries(c1, { entryIds: [betaSub.entryIds[0]!] });
    expect(restored.restoredCount).toBe(1);

    // 3. [P2-3] & [P2-4]: Cold getSummary() vs getPendingFeed() parity when placeholder keyword is ONLY in raw_title,
    //    AND punctuation-wrapped numeric / symbol titles ("#001", "(01)", "????") never cross-site match!
    const { creatorId: c2 } = seedOwnedCreator('SynthVetoCache', 'vc-1');
    const ecyttVeto = seedSubscriptionAndEntries('ecytt', c2, 7501, [
      { order: 1, cleanTitle: '#001' },
      { order: 2, cleanTitle: '(01)' },
      { order: 3, cleanTitle: '????' },
      { order: 4, cleanTitle: '普通标题', rawTitle: 'NO.004 普通标题（已删除）', mediaSummary: '', bytes: 0 }
    ]);
    db.prepare(
      `UPDATE upstream_catalog_entries SET media_summary = NULL, declared_images = NULL, declared_videos = NULL, declared_bytes = NULL WHERE id = ?`
    ).run(ecyttVeto.entryIds[3]!);
    seedSubscriptionAndEntries('synth-beta', c2, 8501, [
      { order: 1, cleanTitle: '#001' },
      { order: 2, cleanTitle: '(01)' },
      { order: 3, cleanTitle: '????' }
    ]);

    const vetoRec = radar.getCreatorReconciliation(c2, 'ecytt');
    for (const order of [1, 2, 3]) {
      expect(vetoRec.buckets.netMissing.find((e) => e.sourceOrder === order)?.peerMatches ?? []).toEqual([]);
    }
    const summaryFirst = radar.getSummary();
    const feedAfterSummary = radar.getPendingFeed();
    // Reverse order on fresh service/cache invalidation
    db.prepare(`UPDATE upstream_sources SET updated_at = ? WHERE source = 'ecytt'`).run('2026-12-18T00:01:00.000Z');
    const feedFirst = radar.getPendingFeed();
    const summaryAfterFeed = radar.getSummary();
    expect(summaryFirst.ownedNetMissing).toBe(summaryAfterFeed.ownedNetMissing);
    expect(feedFirst.totalPlaceholderEntries).toBe(feedAfterSummary.totalPlaceholderEntries);
    expect(feedFirst.totalPlaceholderEntries).toBeGreaterThanOrEqual(1);

    // 4. [P3-2]: Bridge claim boundaries: sources: [] -> claim: null; whitespace source/sources -> 400; uppercase dedup -> claims cleanly
    const bridgeHeaders = { 'x-cosgallery-bridge-token': bridgeToken };
    const emptySourcesRes = await requestTestApp(
      app,
      'POST',
      '/api/archive-bridge/upstream-staging/claim',
      bridgeHeaders,
      { workerId: 'w-boundary', sources: [] }
    );
    expect(emptySourcesRes.status).toBe(200);
    expect(emptySourcesRes.body).toEqual({ ok: true, claim: null });

    const blankSourceRes = await requestTestApp(
      app,
      'POST',
      '/api/archive-bridge/upstream-staging/claim',
      bridgeHeaders,
      { workerId: 'w-boundary', source: '   ' }
    );
    expect(blankSourceRes.status).toBe(400);

    const blankSourcesItemRes = await requestTestApp(
      app,
      'POST',
      '/api/archive-bridge/upstream-staging/claim',
      bridgeHeaders,
      { workerId: 'w-boundary', sources: ['   '] }
    );
    expect(blankSourcesItemRes.status).toBe(400);

    const caseDedupRes = await requestTestApp(
      app,
      'POST',
      '/api/archive-bridge/upstream-staging/claim',
      bridgeHeaders,
      { workerId: 'w-boundary', sources: ['SYNTH-BETA', 'synth-beta'] }
    );
    expect(caseDedupRes.status).toBe(200);
    expect(caseDedupRes.body).toMatchObject({
      ok: true,
      claim: { subscription: { source: 'synth-beta' } }
    });

    // [P3-1]: Adapter buildCollectionUrl returning explicit null MUST NOT fall back to buildMirrorPostUrl
    registerTempAdapter({
      source: 'synth-nullurl',
      displayName: 'Synth NullUrl',
      supportsAutomatedStaging: true,
      collectionUrlNull: true
    });
    seedSource('synth-nullurl', 'synth-nullurl.example', 1);
    const nullUrlSub = seedSubscriptionAndEntries('synth-nullurl', c1, 8601, [
      { order: 1, cleanTitle: 'NullUrl Collection Item' }
    ]);
    staging.createOrAppendBatch({ source: 'synth-nullurl', entryIds: [nullUrlSub.entryIds[0]!] });
    const nullUrlClaim = await requestTestApp(
      app,
      'POST',
      '/api/archive-bridge/upstream-staging/claim',
      bridgeHeaders,
      { workerId: 'w-nullurl', sources: ['synth-nullurl'] }
    );
    expect(nullUrlClaim.status).toBe(200);
    expect(nullUrlClaim.body).toMatchObject({
      ok: true,
      claim: {
        subscription: {
          source: 'synth-nullurl',
          collectionUrl: null
        }
      }
    });

    // [P2-5]: Unregistered source with orphan DB entries fails closed with 404 UNSUPPORTED_SOURCE
    seedSource('orphan-unreg', 'orphan.example', 1);
    const orphanSub = seedSubscriptionAndEntries('orphan-unreg', c1, 8701, [
      { order: 1, cleanTitle: 'Orphan Unregistered Item' }
    ]);
    try {
      staging.createOrAppendBatch({ source: 'orphan-unreg', entryIds: [orphanSub.entryIds[0]!] });
      expect.fail('Expected 404 UNSUPPORTED_SOURCE for unregistered source');
    } catch (err: unknown) {
      expect(err).toMatchObject({ code: 'UNSUPPORTED_SOURCE', status: 404 });
    }

    // 5. [P2-9]: Full syncSource('synth-beta') E2E via WordPressJsonUpstreamAdapterBase + parseCollectionContent + circuit breaker
    let syncPhase: 'normal' | 'corrupt' = 'normal';
    const syncRadar = new UpstreamRadarService(db, {
      fetchImpl: vi.fn(async () => {
        const html =
          syncPhase === 'normal'
            ? '<p>NO.001 SynthBetaSynced Alpha [20P-80M]</p><p>NO.002 SynthBetaSynced Beta [30P-120M]</p>'
            : '<p>unparseable garbage line 1</p><p>unparseable garbage line 2</p><p>unparseable garbage line 3</p>';
        return new Response(
          JSON.stringify([
            {
              id: 8401,
              modified_gmt: syncPhase === 'normal' ? '2026-12-18T03:00:00' : '2026-12-18T04:00:00',
              categories: [42],
              title: { rendered: 'SynthCollisionOrder 合集 [2套]' },
              content: { rendered: html }
            }
          ]),
          {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' }
          }
        );
      }),
      dnsLookupImpl: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }])
    });
    const syncRes1 = await syncRadar.syncSource('synth-beta', { creatorId: c1, force: true });
    expect(syncRes1.updatedCount).toBe(1);
    expect(syncRes1.circuitOpenCount).toBe(0);
    const syncedRec = syncRadar.getCreatorReconciliation(c1, 'synth-beta');
    expect(syncedRec.buckets.netMissing.map((e) => e.cleanTitle)).toEqual(
      expect.arrayContaining(['SynthBetaSynced Alpha', 'SynthBetaSynced Beta'])
    );

    // Corrupted HTML trips circuit breaker and preserves previous valid snapshot entries
    syncPhase = 'corrupt';
    const syncRes2 = await syncRadar.syncSource('synth-beta', { creatorId: c1, force: true });
    expect(syncRes2.circuitOpenCount).toBe(1);
    const afterCircuitRec = syncRadar.getCreatorReconciliation(c1, 'synth-beta');
    expect(afterCircuitRec.circuitBreakerTripped).toBe(true);
    expect(afterCircuitRec.buckets.netMissing.length).toBeGreaterThanOrEqual(2);

    // 6. [P3-3]: Unregistering synth-beta immediately invalidates radar read cache (no stale TTL hit)
    const beforeUnreg = radar.getSummary();
    expect(beforeUnreg.bySource?.some((s) => s.source === 'synth-beta')).toBe(true);
    unregisterUpstreamAdapter('synth-beta');
    const afterUnreg = radar.getSummary();
    expect(afterUnreg.bySource?.some((s) => s.source === 'synth-beta')).toBe(false);
  });
});
