import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveBinary } from 'dbmate';
import { TEST_DBMATE_FLAGS } from '../src/db/test-migration-template.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { schemaSql } from '../src/db/schema.js';
import {
  fulfillmentValidSql,
  legacyLocalCoverageSql,
  sourceNeedsAcquisitionSql
} from '../src/services/archive-local-fulfillment-service.js';
import { CompanionReadService } from '../src/services/companion-read-service.js';
import { invalidateGalleryStatisticsCache } from '../src/services/gallery-statistics-cache.js';
import { inspectCreatorDeletion } from '../src/services/managed-creator-deletion.js';
import { ResourceCatalogBuilder } from '../src/services/resource-catalog-builder.js';
import { ResourceCatalogReadModel } from '../src/services/resource-catalog-read-model.js';
import { SourceEvidenceService } from '../src/services/source-evidence-service.js';
import {
  invalidateUpstreamRadarCache,
  isUpstreamMissingPlaceholder,
  UpstreamRadarService
} from '../src/services/upstream/upstream-radar-service.js';
import {
  detectFrequentSubscriptionAliasPrefixes,
  extractDateSignature,
  extractPartVersionSignature,
  hasPartVersionConflict
} from '../src/services/upstream/upstream-title-normalizer.js';
import { volumeRegistryService } from '../src/services/volume-registry-service.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(testDir, '../db/migrations');

function toDbmateUrl(dbPath: string): string {
  return `sqlite:${pathToFileURL(dbPath).pathname.replace(/^\/([A-Za-z]:)/, '$1')}`;
}

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];

describe('MVP-1A upstream radar: migration 000039, delayed Work invariant, legacy Costuan zero-regression & base compatibility', () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('000039 and 000040 migrations pass real dbmate up -> down -> down -> up with integrity_check & foreign_key_check', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-mig039-'));
    tempRoots.push(root);
    const dbPath = path.join(root, 'mig039.sqlite');
    const dbUrl = toDbmateUrl(dbPath);
    const dbmateBin = resolveBinary();

    const up1 = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', migrationsDir, ...TEST_DBMATE_FLAGS, '--no-dump-schema', 'up'], {
      encoding: 'utf8'
    });
    expect(up1.status, up1.stderr).toBe(0);

    let db = new DatabaseSync(dbPath);
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'upstream_%' ORDER BY name")
        .all()
        .map((r) => String(r.name));
      expect(tables).toEqual([
        'upstream_catalog_entries',
        'upstream_collection_deliveries',
        'upstream_sources',
        'upstream_staging_batches',
        'upstream_staging_tasks',
        'upstream_subscriptions',
        'upstream_unpack_jobs'
      ]);
      expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }

    // Roll back migrations down to 000040 (exclusive) so 000040 and 000039 are tested cleanly regardless of newer migrations.
    const allMigrationFiles = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
    const newerThan040 = allMigrationFiles.filter((f) => f.slice(0, 6) > '000040');
    for (let i = 0; i < newerThan040.length; i += 1) {
      const downNewer = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', migrationsDir, ...TEST_DBMATE_FLAGS, '--no-dump-schema', 'down'], {
        encoding: 'utf8'
      });
      expect(downNewer.status, downNewer.stderr).toBe(0);
    }

    const down040 = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', migrationsDir, ...TEST_DBMATE_FLAGS, '--no-dump-schema', 'down'], {
      encoding: 'utf8'
    });
    expect(down040.status, down040.stderr).toBe(0);

    db = new DatabaseSync(dbPath);
    try {
      const remainingAfter040 = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'upstream_%' ORDER BY name")
        .all()
        .map((r) => String(r.name));
      expect(remainingAfter040).toEqual(['upstream_catalog_entries', 'upstream_sources', 'upstream_subscriptions']);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }

    const down039 = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', migrationsDir, ...TEST_DBMATE_FLAGS, '--no-dump-schema', 'down'], {
      encoding: 'utf8'
    });
    expect(down039.status, down039.stderr).toBe(0);

    db = new DatabaseSync(dbPath);
    try {
      const remaining = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'upstream_%'")
        .all();
      expect(remaining).toHaveLength(0);
    } finally {
      db.close();
    }

    const up2 = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', migrationsDir, ...TEST_DBMATE_FLAGS, '--no-dump-schema', 'up'], {
      encoding: 'utf8'
    });
    expect(up2.status, up2.stderr).toBe(0);

    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const restored = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'upstream_%' ORDER BY name")
        .all()
        .map((r) => String(r.name));
      expect(restored).toEqual([
        'upstream_catalog_entries',
        'upstream_collection_deliveries',
        'upstream_sources',
        'upstream_staging_batches',
        'upstream_staging_tasks',
        'upstream_subscriptions',
        'upstream_unpack_jobs'
      ]);
      expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('cold-start binding, delayed authoritative Work sync, circuit breaker, 3-tier reconciliation, and Costuan zero-regression co-migration', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-mvp1a-e2e-'));
    tempRoots.push(root);
    const galleryRoot = path.join(root, 'gallery');
    const work1Dir = path.join(galleryRoot, 'SynthAlpha', 'NO.001 朝凪');
    await fs.mkdir(work1Dir, { recursive: true });
    await fs.writeFile(path.join(work1Dir, '001.jpg'), 'synthetic-img');

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      const now = '2026-12-01T00:00:00.000Z';

      // Seed creators (Alpha unique, Beta+Gamma share ambiguous alias "SharedAlias")
      db.prepare(`INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, preference, seed_source, seed_source_creator_id, is_active)
        VALUES(1, 'SynthAlpha', 'synthalpha', 'liked', 'fixture', 'c1', 1),
              (2, 'SynthBeta', 'synthbeta', 'kept', 'fixture', 'c2', 1),
              (3, 'SynthGamma', 'synthgamma', NULL, 'fixture', 'c3', 1)`).run();
      db.prepare(`INSERT INTO archive_catalog_creator_aliases(creator_id, alias, normalized_alias, source)
        VALUES(1, 'AlphaAlias', 'alphaalias', 'manual'),
              (2, 'SharedAlias', 'sharedalias', 'manual'),
              (3, 'SharedAlias', 'sharedalias', 'manual')`).run();

      // Seed gallery folder + live Post + live Image for Work #10 (legacy scanned copy: post_id = NULL, NO work_decisions!)
      db.prepare(`INSERT INTO folders(id, slug, name, folder_path, role) VALUES(1, 'synthalpha', 'SynthAlpha', 'SynthAlpha', 'normal')`).run();
      db.prepare(`INSERT INTO posts(id, folder_id, source_path, sort_timestamp, is_deleted, is_trashed)
        VALUES(100, 1, 'SynthAlpha/NO.001 朝凪', 1000, 0, 0)`).run();
      db.prepare(`INSERT INTO images(id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path, is_deleted, is_trashed)
        VALUES(1000, 1, '001.jpg', '.jpg', 'SynthAlpha/NO.001 朝凪/001.jpg', ?, 13, 10, 10, 'image/jpeg', 'fp1', 1, ?, 1, 't', 'p', 0, 0)`).run(
        path.join(work1Dir, '001.jpg'),
        now
      );
      db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(100, 1000, 1)`).run();

      db.prepare(`INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
        VALUES(1, 1, 1, 1, ?, 'SynthAlpha', ?, 'SynthAlpha', 'matched', ?, 1)`).run(
        galleryRoot,
        path.join(galleryRoot, 'SynthAlpha'),
        now
      );

      // Work #10: local legacy copy (post_id IS NULL, NO decisions) + existing Costuan source covered ONLY by legacyLocalCoverageSql!
      db.prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(10, 1, 'NO.001 朝凪')`).run();
      db.prepare(`INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, match_status, scanned_at, is_active)
        VALUES(101, 1, 10, NULL, 'NO.001 朝凪', ?, 'NO.001 朝凪', 1, 0, 'matched', ?, 1)`).run(work1Dir, now);
      db.prepare(`INSERT INTO archive_catalog_collections(id, creator_id, source, source_collection_id, title, source_url, observed_at, is_active)
        VALUES(50, 1, 'costuan', '9001', 'Costuan Alpha', 'https://costuan.com/9001.html', ?, 1)`).run(now);
      db.prepare(`INSERT INTO archive_catalog_source_works(id, work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, is_active, first_seen_at, last_seen_at)
        VALUES(501, 10, 50, 'costuan', '1', 1, 'NO.001', '朝凪', 1, ?, '2026-11-01T00:00:00.000Z')`).run(now);

      // Work #11: undownloaded Costuan source-only Work (0 local copies) -> must NOT split when syncing ecytt!
      db.prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(11, 1, 'NO.002 云端未下套')`).run();
      db.prepare(`INSERT INTO archive_catalog_source_works(id, work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, is_active, first_seen_at, last_seen_at)
        VALUES(502, 11, 50, 'costuan', '2', 2, 'NO.002', '云端未下套', 1, ?, '2026-11-01T00:00:00.000Z')`).run(now);

      // Verify Costuan #501 starts covered ONLY by legacyLocalCoverageSql (not fulfillmentValidSql)
      const beforeCostuan = db
        .prepare(
          `SELECT ${legacyLocalCoverageSql('s')} AS legacy, ${fulfillmentValidSql('s')} AS fulfilled, ${sourceNeedsAcquisitionSql('s')} AS needsAcq
           FROM archive_catalog_source_works s WHERE s.id = 501`
        )
        .get() as { legacy: number; fulfilled: number; needsAcq: number };
      expect(beforeCostuan).toEqual({ legacy: 1, fulfilled: 0, needsAcq: 0 });

      // Mock WP REST API (zero real network)
      let currentPostHtml = `
        <div class="wp-block-zibllblock-quote"><div class="quote_q"><p>2026-12-08 更新1期作品</p><p>NO.003 新增待补套 [40P2V 500MB]</p></div></div>
        <div data-toggle="collapse" data-target="#c1">分段 001-003</div>
        <div id="c1">
          <p>001 朝凪 [66P8V 874MB]<br/>
          NO.002 云端未下套 [35P 400MB]<br/>
          NO.003 新增待补套 [40P2V 500MB]<br/>
          NO.263 圣诞红裙 [45P 310MB]<br/>
          NO.263 温泉浴衣 [52P 420MB]</p>
        </div>
      `;
      let currentModifiedGmt = '2026-12-08T10:00:00';
      const fetchedUrls: string[] = [];

      const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url.includes('/wp-json/wp/v2/categories')) {
          return new Response(
            JSON.stringify([
              { id: 2, slug: 'cosplay-gallery', count: 325 },
              { id: 3, slug: 'foreign-photos', count: 65 },
              { id: 10, slug: 'site-help', count: 1 }
            ]),
            { status: 200, headers: { 'x-wp-totalpages': '1' } }
          );
        }
        if (url.includes('per_page=1') && url.includes('orderby=modified') && !url.includes('modified_after=')) {
          return new Response(
            JSON.stringify([{ id: 7001, modified_gmt: currentModifiedGmt }]),
            { status: 200, headers: { 'x-wp-totalpages': '1' } }
          );
        }
        if (url.includes('modified_after=') && !url.includes(',content')) {
          return new Response(
            JSON.stringify([
              { id: 7001, modified_gmt: currentModifiedGmt, categories: [2] }
            ]),
            { status: 200, headers: { 'x-wp-totalpages': '1' } }
          );
        }
        if (url.includes('_fields=id,modified_gmt,categories,title') && !url.includes(',content')) {
          return new Response(
            JSON.stringify([
              { id: 7001, modified_gmt: currentModifiedGmt, categories: [2], title: { rendered: 'AlphaAlias Cosplay写真合集 5套' } },
              { id: 7002, modified_gmt: currentModifiedGmt, categories: [3], title: { rendered: 'SharedAlias 韩国美女写真合集 10套' } },
              { id: 7003, modified_gmt: currentModifiedGmt, categories: [2], title: { rendered: 'UnknownPerson Cosplay写真合集 8套' } },
              { id: 623, modified_gmt: currentModifiedGmt, categories: [10], title: { rendered: '解压教程' } }
            ]),
            { status: 200, headers: { 'x-wp-totalpages': '1' } }
          );
        }
        if (url.includes(',content')) {
          return new Response(
            JSON.stringify([
              {
                id: 7001,
                modified_gmt: currentModifiedGmt,
                categories: [2],
                title: { rendered: 'AlphaAlias Cosplay写真合集 5套' },
                content: { rendered: currentPostHtml }
              }
            ]),
            { status: 200, headers: { 'x-wp-totalpages': '1' } }
          );
        }
        return new Response('[]', { status: 200 });
      });

      const service = new UpstreamRadarService(db, {
        fetchImpl: mockFetch as unknown as typeof fetch,
        dnsLookupImpl: publicDns
      });

      // 1. Configure mirror pool & verify SSRF validation
      const cfg = service.updateSourceConfig('ecytt', {
        enabled: true,
        mirrorDomains: ['upstream-wp.example', 'mirror2-wp.example'],
        categorySlugs: ['cosplay-gallery', 'foreign-photos']
      });
      expect(cfg.activeDomain).toBe('upstream-wp.example');

      // 2. Cold-start preview: filters cat 10, pre-checks exact 1:1 alias match, leaves ambiguous/unmatched unchecked
      const preview = await service.previewColdStartBindings('ecytt');
      expect(preview.totalIndexPosts).toBe(3);
      expect(preview.exactUniqueCount).toBe(1);
      expect(preview.ambiguousCount).toBe(1);
      expect(preview.unmatchedCount).toBe(1);
      const exactItem = preview.items.find((i) => i.wpPostId === 7001)!;
      expect(exactItem.defaultSelected).toBe(true);
      expect(exactItem.recommendedCreatorId).toBe(1);
      expect(preview.items.find((i) => i.wpPostId === 7002)!.defaultSelected).toBe(false);

      // 3. Commit batch binding -> MUST NOT write any archive_catalog_works or archive_catalog_source_works
      const workCountBefore = (db.prepare('SELECT COUNT(*) AS n FROM archive_catalog_works').get() as { n: number }).n;
      const swCountBefore = (db.prepare('SELECT COUNT(*) AS n FROM archive_catalog_source_works').get() as { n: number }).n;

      const bound = service.commitBatchBindings('ecytt', {
        bindings: [{ wpPostId: 7001, creatorId: 1, collectionTitle: exactItem.title, declaredWorkCount: 5, categories: [2] }]
      });
      expect(bound.boundCount).toBe(1);

      // Ownership conflict guard: another creator cannot steal post:7001
      expect(() =>
        service.commitBatchBindings('ecytt', {
          bindings: [{ wpPostId: 7001, creatorId: 2, collectionTitle: exactItem.title }]
        })
      ).toThrow(/已绑定到其他博主/);

      // 4. Initial sync -> writes ONLY to upstream_catalog_entries, ZERO writes to authoritative works / source_works!
      const sync1 = await service.syncSource('ecytt');
      expect(sync1.updatedCount).toBe(1);
      expect(sync1.cursorModifiedGmt).toBe('2026-12-08T10:00:00');
      expect((db.prepare('SELECT COUNT(*) AS n FROM archive_catalog_works').get() as { n: number }).n).toBe(workCountBefore);
      expect((db.prepare('SELECT COUNT(*) AS n FROM archive_catalog_source_works').get() as { n: number }).n).toBe(swCountBefore);
      // Costuan last_seen_at untouched!
      expect(
        (db.prepare('SELECT last_seen_at FROM archive_catalog_source_works WHERE id = 501').get() as { last_seen_at: string })
          .last_seen_at
      ).toBe('2026-11-01T00:00:00.000Z');

      // 5. Incremental sync uses UTC Z + 60s overlap window and is idempotent when modified_gmt unchanged
      const sync2 = await service.syncSource('ecytt');
      expect(sync2.unchangedCount).toBe(1);
      expect(fetchedUrls.some((u) => u.includes('modified_after=2026-12-08T09%3A59%3A00.000Z'))).toBe(true);

      // 6. Circuit breaker: sudden HTML break (>30% drop) preserves all 5 snapshot entries intact!
      currentModifiedGmt = '2026-12-09T10:00:00';
      currentPostHtml = '<p>NO.001 仅剩1条 [10P 10MB]</p><p>新版排版说明</p>';
      const syncBroken = await service.syncSource('ecytt');
      expect(syncBroken.circuitOpenCount).toBe(1);
      expect(service.getOverview('ecytt')[0]).toMatchObject({
        lastUnparsedLineCount: 1, circuitBreakerTripped: true, counts: { totalActiveEntries: 5 }
      });
      const snapshotCountAfterCircuit = (
        db.prepare('SELECT COUNT(*) AS n FROM upstream_catalog_entries WHERE is_active=1').get() as { n: number }
      ).n;
      expect(snapshotCountAfterCircuit).toBe(5);

      // 7. 3-Tier Cross-Source Reconciliation check
      const recon = service.getCreatorReconciliation(1, 'ecytt');
      expect(recon.circuitBreakerTripped).toBe(true);
      expect(recon.collectionUrl).toBe('https://upstream-wp.example/7001.html');
      expect(recon.counts.totalActiveEntries).toBe(5);
      // NO.001 -> likelyOwned confirmable (with 1 legacy Costuan co-migration!)
      // NO.002 -> likelyOwned other_source_only_match (Costuan undownloaded Work #11, zero duplicate Work!)
      // NO.003 + NO.263(x2) -> 3 net_missing
      expect(recon.counts.netMissing).toBe(3);
      expect(recon.counts.likelyOwnedConfirmable).toBe(1);
      expect(recon.counts.likelyOwnedOtherSourceOnly).toBe(1);
      expect(recon.counts.totalLegacyCostuanCoMigrations).toBe(1);

      const entry001 = recon.buckets.likelyOwnedUnaccepted.find((e) => e.sourceOrder === 1)!;
      expect(entry001.canOneClickConfirm).toBe(true);
      expect(entry001.recommendedLocalWorkId).toBe(101);
      expect(entry001.legacyCostuanCoMigrationCount).toBe(1);

      // 8. CRITICAL: confirmLegacyLocalCoverageBatch() attaches post_id, fulfills ecytt, AND co-migrates Costuan #501 with ZERO regression!
      const receipt = service.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'req-legacy-001',
        items: [{ entryId: entry001.entryId, localWorkId: 101 }]
      });
      expect(receipt).toMatchObject({
        confirmedCount: 1,
        attachedPostCount: 1,
        coMigratedSiblingCount: 1,
        coMigratedSourceWorkIds: [501],
        skippedAlreadyFulfilled: 0
      });

      // Verify Work count STILL equals initial workCountBefore (NO duplicate Work created!)
      expect((db.prepare('SELECT COUNT(*) AS n FROM archive_catalog_works').get() as { n: number }).n).toBe(workCountBefore);
      // Verify local_works.post_id was attached to live post 100
      expect(
        (db.prepare('SELECT post_id FROM archive_catalog_local_works WHERE id = 101').get() as { post_id: number }).post_id
      ).toBe(100);
      // Verify Costuan #501 is now fulfilled via explicit accept_version and needsAcquisition = 0 (ZERO REGRESSION!)
      const afterCostuan = db
        .prepare(
          `SELECT ${legacyLocalCoverageSql('s')} AS legacy, ${fulfillmentValidSql('s')} AS fulfilled, ${sourceNeedsAcquisitionSql('s')} AS needsAcq
           FROM archive_catalog_source_works s WHERE s.id = 501`
        )
        .get() as { legacy: number; fulfilled: number; needsAcq: number };
      expect(afterCostuan).toEqual({ legacy: 0, fulfilled: 1, needsAcq: 0 });

      // Verify ecytt entry #001 moved to confirmed_satisfied
      const reconAfter = service.getCreatorReconciliation(1, 'ecytt');
      expect(reconAfter.counts.confirmedSatisfied).toBe(1);
      expect(reconAfter.counts.likelyOwnedConfirmable).toBe(0);
      expect(reconAfter.counts.netMissing).toBe(3);

      // Idempotent replay with same requestKey succeeds cleanly without duplicating fulfillments
      const replay = service.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'req-legacy-001',
        items: [{ entryId: entry001.entryId, localWorkId: 101 }]
      });
      expect(replay.skippedAlreadyFulfilled).toBe(1);

      // 9. Mirror domain rotation -> Companion, ResourceCatalog, SourceEvidence, ManagedCreatorDeletion, LocalSourceReuse!
      service.updateSourceConfig('ecytt', { activeDomain: 'mirror2-wp.example' });

      // 9a. ResourceCatalogBuilder resolves dynamic active mirror URL for de-domained ecytt source_work
      const catalogSnapshot = new ResourceCatalogBuilder(db).generate(1);
      const work10Item = catalogSnapshot.page.items.find((i) => i.workId === 10)!;
      const ecyttSrc = work10Item.sources.find((s) => s.platform === 'ecytt')!;
      expect(ecyttSrc.url).toBe('https://mirror2-wp.example/7001.html');

      // 9b. CompanionReadService recognizes rotated mirror domain + post:7001 under PRAGMA query_only=ON
      new ResourceCatalogReadModel(db).rebuildCreator(1);
      const companion = new CompanionReadService(db);
      db.exec('PRAGMA query_only = ON');
      try {
        const resolved = companion.resolveBatch([
          {
            requestKey: 'ecytt-rotated',
            site: 'mirror2-wp.example',
            pageType: 'resource',
            pageIdentifier: '/7001.html',
            candidateNames: []
          }
        ]);
        expect(resolved[0]).toMatchObject({
          matchStatus: 'matched',
          matchedBy: 'source_relation',
          creator: { creatorId: 1, canonicalName: 'SynthAlpha' },
          collectedWorkCount: 1
        });
      } finally {
        db.exec('PRAGMA query_only = OFF');
      }

      // 9c. SourceEvidenceService normalizes mirror URLs to canonical post:<id> (zero split across domain changes)
      const evidenceService = new SourceEvidenceService(db);
      const obs1 = evidenceService.save({
        creatorId: 1,
        requestId: 'ev-mirror-1',
        record: {
          platform: 'ecytt',
          pageUrl: 'https://upstream-wp.example/7001.html',
          pageTitle: 'AlphaAlias Cosplay写真合集 5套',
          method: 'manual',
          rawDirectoryText: 'NO.001 朝凪 [66P8V 874MB]'
        }
      });
      const obs2 = evidenceService.save({
        creatorId: 1,
        requestId: 'ev-mirror-2',
        record: {
          platform: 'ecytt',
          pageUrl: 'https://mirror2-wp.example/7001.html',
          pageTitle: 'AlphaAlias Cosplay写真合集 5套',
          method: 'manual',
          rawDirectoryText: 'NO.001 朝凪 [66P8V 874MB]'
        }
      });
      expect(obs1.pageKey).toBe('post:7001');
      expect(obs2.pageKey).toBe('post:7001');
      expect(obs1.identityState).toBe('confirmed');

      // 9e. ManagedCreatorDeletion guard blocks deletion when upstream_subscriptions exists
      db.prepare('UPDATE archive_catalog_creators SET is_active=0 WHERE id=1').run();
      const delPreview = inspectCreatorDeletion(db, 1)!;
      expect(delPreview.eligible).toBe(false);
      expect(delPreview.blockers.some((b) => b.code === 'REFERENCE:upstream_subscriptions')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('confirmLegacyLocalCoverageBatch fails closed and rolls back atomically when a sibling Costuan download is active', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-mvp1a-active-dl-'));
    tempRoots.push(root);
    const galleryRoot = path.join(root, 'gallery');
    const workDir = path.join(galleryRoot, 'SynthD', 'NO.001 活动下载中');
    await fs.mkdir(workDir, { recursive: true });
    await fs.writeFile(path.join(workDir, '1.jpg'), 'img');

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      const now = '2026-12-01T00:00:00.000Z';
      db.prepare(`INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active)
        VALUES(1, 'SynthD', 'synthd', 'fixture', 'd1', 1)`).run();
      db.prepare(`INSERT INTO folders(id, slug, name, folder_path, role) VALUES(1, 'synthd', 'SynthD', 'SynthD', 'normal')`).run();
      db.prepare(`INSERT INTO posts(id, folder_id, source_path, sort_timestamp) VALUES(10, 1, 'SynthD/NO.001 活动下载中', 1)`).run();
      db.prepare(`INSERT INTO images(id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path)
        VALUES(10, 1, '1.jpg', '.jpg', 'SynthD/NO.001 活动下载中/1.jpg', ?, 3, 1, 1, 'image/jpeg', 'f', 1, ?, 1, 't', 'p')`).run(
        path.join(workDir, '1.jpg'),
        now
      );
      db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(10, 10, 1)`).run();
      db.prepare(`INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
        VALUES(1, 1, 1, 1, ?, 'SynthD', ?, 'SynthD', 'matched', ?, 1)`).run(galleryRoot, path.join(galleryRoot, 'SynthD'), now);
      db.prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(10, 1, 'NO.001 活动下载中')`).run();
      db.prepare(`INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, match_status, scanned_at, is_active)
        VALUES(10, 1, 10, NULL, 'NO.001 活动下载中', ?, 'NO.001 活动下载中', 1, 0, 'matched', ?, 1)`).run(workDir, now);
      db.prepare(`INSERT INTO archive_catalog_collections(id, creator_id, source, source_collection_id, title, observed_at, is_active)
        VALUES(1, 1, 'costuan', '888', 'Costuan D', ?, 1)`).run(now);
      db.prepare(`INSERT INTO archive_catalog_source_works(id, work_id, collection_id, source, source_work_id, source_order, source_title, is_active, first_seen_at, last_seen_at)
        VALUES(88, 10, 1, 'costuan', '1', 1, '活动下载中', 1, ?, ?)`).run(now, now);
      db.prepare(`INSERT INTO archive_catalog_download_tasks(id, source_work_id, provider, target_root, target_relative_directory, target_filename, status)
        VALUES(1, 88, 'baidu', ?, 'SynthD', '001.7z', 'downloading')`).run(galleryRoot);

      const service = new UpstreamRadarService(db, { dnsLookupImpl: publicDns });
      service.updateSourceConfig('ecytt', { mirrorDomains: ['upstream-wp.example'] });
      service.commitBatchBindings('ecytt', {
        bindings: [{ wpPostId: 8001, creatorId: 1, collectionTitle: 'SynthD Cosplay写真合集 1套' }]
      });
      const subId = (db.prepare('SELECT id FROM upstream_subscriptions WHERE wp_post_id=8001').get() as { id: number }).id;
      const entryId = Number(
        db
          .prepare(
            `INSERT INTO upstream_catalog_entries(subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, content_hash)
             VALUES(?, 'ecytt', 'ord:1', 1, 'NO.001', 'NO.001 活动下载中', '活动下载中', 'abcd1234')`
          )
          .run(subId).lastInsertRowid
      );

      expect(() =>
        service.confirmLegacyLocalCoverageBatch(1, {
          source: 'ecytt',
          requestKey: 'req-blocked',
          items: [{ entryId, localWorkId: 10 }]
        })
      ).toThrow(/活动下载任务/);

      // Transaction rolled back completely: post_id stays NULL and no decisions written!
      expect((db.prepare('SELECT post_id FROM archive_catalog_local_works WHERE id=10').get() as { post_id: number | null }).post_id).toBeNull();
      expect((db.prepare('SELECT COUNT(*) AS n FROM archive_catalog_work_decisions').get() as { n: number }).n).toBe(0);
    } finally {
      db.close();
    }
  });

  it('Red-Team P1 regressions: cleans empty un-materialized binding on deleteSubscription, rejects duplicate localWorkId/entryId, and blocks local_only bypass', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      const now = '2026-12-01T00:00:00.000Z';
      db.prepare(`INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active)
        VALUES(1, 'SynthE1', 'synthe1', 'fixture', 'e1', 1),
              (2, 'SynthE2', 'synthe2', 'fixture', 'e2', 1)`).run();

      const service = new UpstreamRadarService(db, { dnsLookupImpl: publicDns });
      service.updateSourceConfig('ecytt', { mirrorDomains: ['upstream-wp.example'] });

      // P1-1: Bind post:9100 mistakenly to creator #1 -> delete -> rebind cleanly to creator #2!
      const b1 = service.commitBatchBindings('ecytt', {
        bindings: [{ wpPostId: 9100, creatorId: 1, collectionTitle: 'SynthE2 Cosplay写真合集 3套' }]
      });
      const del = service.deleteSubscription(b1.subscriptionIds[0]!);
      expect(del).toEqual({ deleted: true, cleanedEmptyCollection: true });
      const b2 = service.commitBatchBindings('ecytt', {
        bindings: [{ wpPostId: 9100, creatorId: 2, collectionTitle: 'SynthE2 Cosplay写真合集 3套' }]
      });
      expect(b2.boundCount).toBe(1);

      // P1-2: Reject duplicate localWorkId or entryId in confirmLegacyLocalCoverageBatch
      expect(() =>
        service.confirmLegacyLocalCoverageBatch(2, {
          source: 'ecytt',
          requestKey: 'dup-local',
          items: [
            { entryId: 1, localWorkId: 50 },
            { entryId: 2, localWorkId: 50 }
          ]
        })
      ).toThrow(/重复的本地副本/);

      // P1-3: Block direct API bypass on local_only local copy
      db.prepare(`INSERT INTO folders(id, slug, name, folder_path, role) VALUES(1, 'synthe2', 'SynthE2', 'SynthE2', 'normal')`).run();
      db.prepare(`INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
        VALUES(1, 1, 2, 1, '/tmp/g', 'SynthE2', '/tmp/g/SynthE2', 'SynthE2', 'matched', ?, 1)`).run(now);
      db.prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(20, 2, 'NO.001 仅本地')`).run();
      db.prepare(`INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, match_status, identity_policy, scanned_at, is_active)
        VALUES(201, 1, 20, NULL, 'NO.001 仅本地', '/tmp/g/SynthE2/NO.001 仅本地', 'NO.001 仅本地', 1, 0, 'matched', 'local_only', ?, 1)`).run(now);
      const subId = b2.subscriptionIds[0]!;
      const entryId = Number(
        db
          .prepare(
            `INSERT INTO upstream_catalog_entries(subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, content_hash)
             VALUES(?, 'ecytt', 'ord:1', 1, 'NO.001', 'NO.001 仅本地', '仅本地', '11223344')`
          )
          .run(subId).lastInsertRowid
      );

      expect(() =>
        service.confirmLegacyLocalCoverageBatch(2, {
          source: 'ecytt',
          requestKey: 'local-only-bypass',
          items: [{ entryId, localWorkId: 201 }]
        })
      ).toThrow(/local_only/);
    } finally {
      db.close();
    }
  });

  it('R2 P1-1: getOverview uses O(1) bounded batch SQL (no N+1) and getSummary caches with write/tx invalidation', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      const now = '2026-12-01T00:00:00.000Z';
      const service = new UpstreamRadarService(db, { dnsLookupImpl: publicDns });
      service.updateSourceConfig('ecytt', { enabled: true, mirrorDomains: ['upstream-wp.example'] });

      const seedCreators = (startId: number, count: number) => {
        for (let i = startId; i < startId + count; i += 1) {
          db.prepare(
            `INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active)
             VALUES(?, ?, ?, 'fixture', ?, 1)`
          ).run(i, `BatchCreator${i}`, `batchcreator${i}`, `bc-${i}`);
          db.prepare(
            `INSERT INTO folders(id, slug, name, folder_path, role) VALUES(?, ?, ?, ?, 'normal')`
          ).run(i, `bc-${i}`, `BatchCreator${i}`, `BatchCreator${i}`);
          db.prepare(
            `INSERT INTO posts(id, folder_id, source_path, sort_timestamp) VALUES(?, ?, ?, 1000)`
          ).run(i * 10, i, `BatchCreator${i}/NO.001 作品A`);
          db.prepare(
            `INSERT INTO images(id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path)
             VALUES(?, ?, '1.jpg', '.jpg', ?, ?, 10, 10, 10, 'image/jpeg', 'fp', 1, ?, 1, 't', 'p')`
          ).run(i * 100, i, `BatchCreator${i}/NO.001 作品A/1.jpg`, `/tmp/BatchCreator${i}/NO.001 作品A/1.jpg`, now);
          db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(?, ?, 1)`).run(i * 10, i * 100);
          db.prepare(
            `INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
             VALUES(?, 1, ?, ?, '/tmp', ?, ?, ?, 'matched', ?, 1)`
          ).run(i, i, i, `BatchCreator${i}`, `/tmp/BatchCreator${i}`, `BatchCreator${i}`, now);
          db.prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(?, ?, 'NO.001 作品A')`).run(i * 10, i);
          db.prepare(
            `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, match_status, scanned_at, is_active)
             VALUES(?, ?, ?, NULL, 'NO.001 作品A', ?, 'NO.001 作品A', 1, 0, 'matched', ?, 1)`
          ).run(i * 10, i, i * 10, `/tmp/BatchCreator${i}/NO.001 作品A`, now);

          const bound = service.commitBatchBindings('ecytt', {
            bindings: [{ wpPostId: 5000 + i, creatorId: i, collectionTitle: `BatchCreator${i} 合集 2套` }]
          });
          const subId = bound.subscriptionIds[0]!;
          db.prepare(
            `INSERT INTO upstream_catalog_entries(subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, content_hash)
             VALUES(?, 'ecytt', 'ord:1', 1, 'NO.001', 'NO.001 作品A [10P]', '作品A', 'aaaa1111'),
                   (?, 'ecytt', 'ord:2', 2, 'NO.002', 'NO.002 净缺失B [10P]', '净缺失B', 'bbbb2222')`
          ).run(subId, subId);
        }
      };

      const countSqlCalls = (fn: () => void): number => {
        let count = 0;
        const origPrepare = db.prepare.bind(db);
        const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
          count += 1;
          return origPrepare(sql);
        }) as typeof db.prepare);
        try {
          fn();
        } finally {
          spy.mockRestore();
        }
        return count;
      };

      seedCreators(1, 2);
      const sqlCountFor2 = countSqlCalls(() => {
        const items = service.getOverview('ecytt');
        expect(items).toHaveLength(2);
      });

      seedCreators(3, 10);
      const sqlCountFor12 = countSqlCalls(() => {
        const items = service.getOverview('ecytt');
        expect(items).toHaveLength(12);
        expect(items.every((item) => item.counts.netMissing === 1 && item.counts.likelyOwnedConfirmable === 1)).toBe(true);
      });

      // Exact O(1) SQL statement count independent of creator count (2 vs 12 creators)!
      expect(sqlCountFor12).toBe(sqlCountFor2);
      expect(sqlCountFor12).toBeLessThanOrEqual(20);

      // Summary cache hit uses <= 2 pragma/marker queries, NOT full batch reconciliation
      const firstSummary = service.getSummary();
      expect(firstSummary).toMatchObject({
        subscribedCreators: 12,
        totalNetMissing: 12,
        totalLikelyOwnedConfirmable: 12
      });
      const cachedSummarySqlCount = countSqlCalls(() => {
        const secondSummary = service.getSummary();
        expect(secondSummary).toEqual(firstSummary);
      });
      expect(cachedSummarySqlCount).toBeLessThanOrEqual(2);

      // Invalidation via deleteSubscription + gallery statistics cache + open transaction bypass
      const subToDelete = (db.prepare('SELECT id FROM upstream_subscriptions WHERE creator_id=12').get() as { id: number }).id;
      db.prepare('INSERT OR IGNORE INTO resource_catalog_state(creator_id, generation) VALUES(12, 1)').run();
      const beforeGen = (db.prepare('SELECT generation FROM resource_catalog_state WHERE creator_id=12').get() as { generation: number }).generation;
      service.deleteSubscription(subToDelete);
      // P2-3: deleteSubscription must bump resource_catalog_state.generation!
      expect((db.prepare('SELECT generation FROM resource_catalog_state WHERE creator_id=12').get() as { generation: number }).generation).toBeGreaterThan(beforeGen);

      const afterDeleteSummary = service.getSummary();
      expect(afterDeleteSummary.subscribedCreators).toBe(11);
      expect(afterDeleteSummary.totalNetMissing).toBe(11);

      invalidateGalleryStatisticsCache();
      const postInvalidateSqlCount = countSqlCalls(() => {
        expect(service.getSummary().subscribedCreators).toBe(11);
      });
      expect(postInvalidateSqlCount).toBeGreaterThan(2);

      // Inside an open transaction, cache is always bypassed
      db.exec('BEGIN');
      try {
        const inTxSqlCount = countSqlCalls(() => {
          expect(service.getSummary().subscribedCreators).toBe(11);
        });
        expect(inTxSqlCount).toBeGreaterThan(2);
      } finally {
        db.exec('ROLLBACK');
      }
    } finally {
      db.close();
    }
  });

  it('R2 P1-2 & P1-3: confirmLegacyLocalCoverageBatch executes zero disk/volume probes inside BEGIN IMMEDIATE, reactivates is_active=0 source_works, and allows different-reason replay', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-r2-dtx-'));
    tempRoots.push(root);
    const galleryRoot = path.join(root, 'gallery');
    const work1Dir = path.join(galleryRoot, 'SynthDtx', 'NO.001 作品一');
    const work2Dir = path.join(galleryRoot, 'SynthDtx', 'NO.002 作品二');
    await fs.mkdir(work1Dir, { recursive: true });
    await fs.mkdir(work2Dir, { recursive: true });
    await fs.writeFile(path.join(work1Dir, '1.jpg'), 'img1');
    await fs.writeFile(path.join(work2Dir, '2.jpg'), 'img2');

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      const now = '2026-12-01T00:00:00.000Z';

      // Register real (non-placeholder) primary storage volume so volume probing is actually exercised!
      db.prepare(
        `UPDATE storage_volumes
         SET root_path = ?, canonical_root_key = ?, is_enabled = 1, is_writable = 1, access_mode = 'read_write'
         WHERE id = 1`
      ).run(galleryRoot, galleryRoot.toLowerCase());

      db.prepare(
        `INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active)
         VALUES(1, 'SynthDtx', 'synthdtx', 'fixture', 'dtx1', 1)`
      ).run();
      db.prepare(`INSERT INTO folders(id, slug, name, folder_path, role) VALUES(1, 'synthdtx', 'SynthDtx', 'SynthDtx', 'normal')`).run();
      db.prepare(`INSERT INTO posts(id, folder_id, source_path, sort_timestamp) VALUES(101, 1, 'SynthDtx/NO.001 作品一', 1), (102, 1, 'SynthDtx/NO.002 作品二', 2)`).run();
      db.prepare(
        `INSERT INTO images(id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path)
         VALUES(1001, 1, '1.jpg', '.jpg', 'SynthDtx/NO.001 作品一/1.jpg', ?, 4, 10, 10, 'image/jpeg', 'fp1', 1, ?, 1, 't1', 'p1'),
               (1002, 1, '2.jpg', '.jpg', 'SynthDtx/NO.002 作品二/2.jpg', ?, 4, 10, 10, 'image/jpeg', 'fp2', 2, ?, 2, 't2', 'p2')`
      ).run(path.join(work1Dir, '1.jpg'), now, path.join(work2Dir, '2.jpg'), now);
      db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(101, 1001, 1), (102, 1002, 1)`).run();

      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
         VALUES(1, 1, 1, 1, ?, 'SynthDtx', ?, 'SynthDtx', 'matched', ?, 1)`
      ).run(galleryRoot, path.join(galleryRoot, 'SynthDtx'), now);

      db.prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(11, 1, 'NO.001 作品一'), (12, 1, 'NO.002 作品二')`).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, match_status, scanned_at, is_active)
         VALUES(201, 1, 11, NULL, 'NO.001 作品一', ?, 'NO.001 作品一', 1, 0, 'matched', ?, 1),
               (202, 1, 12, NULL, 'NO.002 作品二', ?, 'NO.002 作品二', 1, 0, 'matched', ?, 1)`
      ).run(work1Dir, now, work2Dir, now);

      // Legacy Costuan siblings on BOTH works (2 ecytt + 2 Costuan = 4 accept() calls in one batch!)
      db.prepare(`INSERT INTO archive_catalog_collections(id, creator_id, source, source_collection_id, title, observed_at, is_active) VALUES(50, 1, 'costuan', '8001', 'Costuan Dtx', ?, 1)`).run(now);
      db.prepare(
        `INSERT INTO archive_catalog_source_works(id, work_id, collection_id, source, source_work_id, source_order, source_title, is_active, first_seen_at, last_seen_at)
         VALUES(601, 11, 50, 'costuan', '1', 1, '作品一', 1, ?, ?),
               (602, 12, 50, 'costuan', '2', 2, '作品二', 1, ?, ?)`
      ).run(now, now, now, now);

      const service = new UpstreamRadarService(db, { dnsLookupImpl: publicDns });
      service.updateSourceConfig('ecytt', { mirrorDomains: ['upstream-wp.example', 'mirror2-wp.example'] });
      const bound = service.commitBatchBindings('ecytt', {
        bindings: [{ wpPostId: 9500, creatorId: 1, collectionTitle: 'SynthDtx Cosplay写真合集 2套' }]
      });
      const subId = bound.subscriptionIds[0]!;
      const ecyttColId = (
        db.prepare("SELECT id FROM archive_catalog_collections WHERE source='ecytt' AND source_collection_id='post:9500'").get() as { id: number }
      ).id;

      // Seed historical is_active=0 source_work for ord:1 (P1-3 reactivation case!)
      db.prepare(
        `INSERT INTO archive_catalog_source_works(id, work_id, collection_id, source, source_work_id, source_order, source_title, is_active, first_seen_at, last_seen_at)
         VALUES(701, 11, ?, 'ecytt', 'ord:1', 1, '作品一', 0, ?, ?)`
      ).run(ecyttColId, now, now);

      const entry1 = Number(
        db
          .prepare(
            `INSERT INTO upstream_catalog_entries(subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, content_hash)
             VALUES(?, 'ecytt', 'ord:1', 1, 'NO.001', 'NO.001 作品一 [10P]', '作品一', '1111aaaa')`
          )
          .run(subId).lastInsertRowid
      );
      const entry2 = Number(
        db
          .prepare(
            `INSERT INTO upstream_catalog_entries(subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, content_hash)
             VALUES(?, 'ecytt', 'ord:2', 2, 'NO.002', 'NO.002 作品二 [10P]', '作品二', '2222bbbb')`
          )
          .run(subId).lastInsertRowid
      );

      // P1-2 Spy: probeVolumeById MUST NEVER be called while db.isTransaction === true, AND deduplicated to 1 call per volume!
      const volRecord = db.prepare('SELECT * FROM storage_volumes WHERE id = 1').get() as never;
      let probeCalls = 0;
      let probeCalledInsideTx = false;
      const probeSpy = vi.spyOn(volumeRegistryService, 'probeVolumeById').mockImplementation((probeDb, volId) => {
        probeCalls += 1;
        if ((probeDb as DatabaseSync & { isTransaction?: boolean }).isTransaction) {
          probeCalledInsideTx = true;
        }
        return {
          volume: volRecord,
          state: 'online_verified',
          online: true,
          writable: true,
          identityVerified: true,
          sanitizedReason: null,
          backupAvailable: false,
          indexedImageCount: 0,
          indexedPostCount: 0
        } as unknown as ReturnType<typeof volumeRegistryService.probeVolumeById>;
      });

      const receipt = service.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'req-dtx-1',
        reason: '首次签认理由A',
        items: [
          { entryId: entry1, localWorkId: 201 },
          { entryId: entry2, localWorkId: 202 }
        ]
      });

      expect(probeCalledInsideTx).toBe(false);
      expect(probeCalls).toBe(1); // Deduplicated once for volume #1 across 4 accept() calls!
      expect(receipt).toMatchObject({
        confirmedCount: 2,
        attachedPostCount: 2,
        coMigratedSiblingCount: 2,
        coMigratedSourceWorkIds: [601, 602]
      });

      // P1-3: Historical is_active=0 source_work #701 was reactivated to is_active=1!
      expect((db.prepare('SELECT is_active FROM archive_catalog_source_works WHERE id = 701').get() as { is_active: number }).is_active).toBe(1);

      // P1-3: Replay with DIFFERENT requestKey AND DIFFERENT reason must succeed without bindSource payload conflict!
      const replayDiffReason = service.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'req-dtx-2',
        reason: '二次重放携带不同理由B',
        items: [{ entryId: entry1, localWorkId: 201 }]
      });
      expect(replayDiffReason.skippedAlreadyFulfilled).toBe(1);
      expect(probeCalledInsideTx).toBe(false);

      // Even after local copy changes (forcing a fresh accept_version), re-confirming with different reason succeeds cleanly!
      db.prepare('UPDATE archive_catalog_local_works SET image_count = 2 WHERE id = 201').run();
      const reconfirmAfterChange = service.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'req-dtx-3',
        reason: '本地增补图片后重新签认理由C',
        items: [{ entryId: entry1, localWorkId: 201 }]
      });
      expect(reconfirmAfterChange.confirmedCount).toBe(1);
      expect(probeCalledInsideTx).toBe(false);

      // P1-3: previewColdStartBindings in query_only read-only mode never attempts DB write even on mirror failover
      const failoverService = new UpstreamRadarService(db, {
        dnsLookupImpl: publicDns,
        fetchImpl: vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes('upstream-wp.example')) {
            return new Response('unavailable', { status: 503 });
          }
          if (url.includes('/categories')) {
            return new Response(JSON.stringify([{ id: 2, slug: 'cosplay-gallery' }]), { status: 200 });
          }
          return new Response(JSON.stringify([]), { status: 200, headers: { 'x-wp-totalpages': '1' } });
        }) as unknown as typeof fetch
      });
      db.exec('PRAGMA query_only = ON');
      try {
        const roPreview = await failoverService.previewColdStartBindings('ecytt', { persistActiveDomain: false });
        expect(roPreview.resolvedDomain).toBe('mirror2-wp.example');
      } finally {
        db.exec('PRAGMA query_only = OFF');
      }
      // active_domain was NOT overwritten while read-only
      expect(service.getSourceConfig('ecytt').activeDomain).toBe('upstream-wp.example');

      probeSpy.mockRestore();
    } finally {
      db.close();
    }
  });

  it('MVP-1A+ polish: owned vs roster-only separation, reverse-lookup fuzzy suggestions, loose title recall, ignore/baseline sync survival & batch delete', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-radar-polish-'));
    tempRoots.push(tempDir);
    const db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    const now = '2026-12-09T10:00:00.000Z';

    const workDir1 = path.join(tempDir, 'gallery', 'SynthOwned', 'Prefix NO.001 樱花和服');
    const workDir2 = path.join(tempDir, 'gallery', 'SynthOwned', 'Summer Beach');
    await fs.mkdir(workDir1, { recursive: true });
    await fs.mkdir(workDir2, { recursive: true });

    try {
      // Seed 3 canonical creators:
      // #1 SynthOwned (owned, 2 local works -> bound later)
      // #2 SynthRoster (roster-only, 0 local works -> must NOT be auto-selected in cold start!)
      // #3 SynthFuzzy (owned, 1 local work -> unbound, matched via reverse-lookup fuzzy suggestion against "SynthFuzzyStar")
      db.prepare(
        `INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id, preference, is_active) VALUES
           (1, 'SynthOwned', 'synthowned', 'local', 'c1', 'liked', 1),
           (2, 'SynthRoster', 'synthroster', 'local', 'c2', 'kept', 1),
           (3, 'SynthFuzzy', 'synthfuzzy', 'local', 'c3', 'liked', 1)`
      ).run();

      const galleryRoot = path.join(tempDir, 'gallery');
      const workDir3 = path.join(galleryRoot, 'SynthFuzzy', 'Forest Walk');
      await fs.mkdir(workDir3, { recursive: true });
      await fs.writeFile(path.join(workDir1, 'a.jpg'), 'img1');
      await fs.writeFile(path.join(workDir2, 'b.jpg'), 'img2');
      await fs.writeFile(path.join(workDir3, 'c.jpg'), 'img3');

      db.prepare(
        `INSERT INTO folders(id, slug, name, folder_path, role) VALUES
           (10, 'synthowned', 'SynthOwned', 'SynthOwned', 'normal'),
           (30, 'synthfuzzy', 'SynthFuzzy', 'SynthFuzzy', 'normal')`
      ).run();
      db.prepare(
        `INSERT INTO posts(id, folder_id, source_path, sort_timestamp) VALUES
           (101, 10, 'SynthOwned/Prefix NO.001 樱花和服', 1),
           (102, 10, 'SynthOwned/Summer Beach', 2),
           (301, 30, 'SynthFuzzy/Forest Walk', 3)`
      ).run();
      db.prepare(
        `INSERT INTO images(id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path) VALUES
           (1001, 10, 'a.jpg', '.jpg', 'SynthOwned/Prefix NO.001 樱花和服/a.jpg', ?, 4, 10, 10, 'image/jpeg', 'pfp1', 1, ?, 1, 't1', 'p1'),
           (1002, 10, 'b.jpg', '.jpg', 'SynthOwned/Summer Beach/b.jpg', ?, 4, 10, 10, 'image/jpeg', 'pfp2', 2, ?, 2, 't2', 'p2'),
           (3001, 30, 'c.jpg', '.jpg', 'SynthFuzzy/Forest Walk/c.jpg', ?, 4, 10, 10, 'image/jpeg', 'pfp3', 3, ?, 3, 't3', 'p3')`
      ).run(path.join(workDir1, 'a.jpg'), now, path.join(workDir2, 'b.jpg'), now, path.join(workDir3, 'c.jpg'), now);
      db.prepare(
        `INSERT INTO post_items(post_id, image_id, position) VALUES
           (101, 1001, 1), (102, 1002, 1), (301, 3001, 1)`
      ).run();

      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active) VALUES
           (10, 1, 1, 10, ?, 'SynthOwned', ?, 'SynthOwned', 'matched', ?, 1),
           (30, 1, 3, 30, ?, 'SynthFuzzy', ?, 'SynthFuzzy', 'matched', ?, 1)`
      ).run(galleryRoot, path.join(galleryRoot, 'SynthOwned'), now, galleryRoot, path.join(galleryRoot, 'SynthFuzzy'), now);

      db.prepare(
        `INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES
           (11, 1, 'Prefix NO.001 樱花和服'),
           (12, 1, 'Summer Beach'),
           (31, 3, 'Forest Walk')`
      ).run();

      db.prepare(
        `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, match_status, scanned_at, is_active) VALUES
           (201, 10, 11, 101, 'Prefix NO.001 樱花和服', ?, 'Prefix NO.001 樱花和服', 1, 0, 'matched', ?, 1),
           (202, 10, 12, 102, 'Summer Beach', ?, 'Summer Beach', 1, 0, 'matched', ?, 1),
           (301, 30, 31, 301, 'Forest Walk', ?, 'Forest Walk', 1, 0, 'matched', ?, 1)`
      ).run(workDir1, now, workDir2, now, workDir3, now);

      let syncPhase = 1;
      const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/categories')) {
          return new Response(JSON.stringify([{ id: 2, slug: 'cosplay-gallery' }]), { status: 200 });
        }
        if (url.includes('include=')) {
          const ownedHtml =
            syncPhase === 1
              ? '<p>NO.001 樱花和服 [20P]</p><p>NO.002 summer beach [20P]</p><p>NO.003 真正缺失老套 [30P]</p><p>排版说明</p>'
              : '<p>NO.001 樱花和服 [20P]</p><p>NO.002 summer beach [20P]</p><p>NO.003 真正缺失老套 [30P]</p><p>NO.004 今日全新发布 [40P 1V]</p>';
          return new Response(
            JSON.stringify([
              {
                id: 8101,
                modified_gmt: syncPhase === 1 ? '2026-12-09T09:00:00' : '2026-12-09T11:00:00',
                categories: [2],
                title: { rendered: 'SynthOwned Cosplay写真合集' },
                content: { rendered: ownedHtml }
              },
              {
                id: 8102,
                modified_gmt: '2026-12-09T08:00:00',
                categories: [2],
                title: { rendered: 'SynthRoster Cosplay写真合集' },
                content: { rendered: '<p>NO.001 名单套一 [20P]</p><p>NO.002 名单套二 [20P]</p>' }
              }
            ]),
            { status: 200, headers: { 'x-wp-totalpages': '1' } }
          );
        }
        if (url.includes('_fields=id,modified_gmt,categories,title')) {
          return new Response(
            JSON.stringify([
              { id: 8101, modified_gmt: '2026-12-09T09:00:00', categories: [2], title: { rendered: 'SynthOwned Cosplay写真合集 3套' } },
              { id: 8102, modified_gmt: '2026-12-09T08:00:00', categories: [2], title: { rendered: 'SynthRoster Cosplay写真合集 2套' } },
              { id: 8103, modified_gmt: '2026-12-09T07:00:00', categories: [2], title: { rendered: 'SynthFuzzyStar Cosplay写真合集 5套' } }
            ]),
            { status: 200, headers: { 'x-wp-totalpages': '1' } }
          );
        }
        return new Response(JSON.stringify([]), { status: 200, headers: { 'x-wp-totalpages': '1' } });
      });

      const service = new UpstreamRadarService(db, {
        dnsLookupImpl: publicDns,
        fetchImpl: mockFetch as unknown as typeof fetch
      });
      service.updateSourceConfig('ecytt', { mirrorDomains: ['upstream-wp.example'], enabled: false });

      // 1. Cold-start preview: owned exact_unique is auto-checked, roster-only (0 works) is NOT auto-checked,
      //    and unboundOwnedCreators returns SynthFuzzy with fuzzy substring suggestion for SynthFuzzyStar!
      const preview = await service.previewColdStartBindings('ecytt');
      expect(preview.exactUniqueOwnedCount).toBe(1);
      expect(preview.exactUniqueRosterOnlyCount).toBe(1);
      expect(preview.totalOwnedCreators).toBe(2);
      expect(preview.unboundOwnedCreatorsCount).toBe(2);
      expect(preview.unboundOwnedWithSuggestionsCount).toBe(2);

      const ownedPost = preview.items.find((i) => i.wpPostId === 8101)!;
      const rosterPost = preview.items.find((i) => i.wpPostId === 8102)!;
      expect(ownedPost.defaultSelected).toBe(true);
      expect(ownedPost.isRosterOnly).toBe(false);
      expect(rosterPost.defaultSelected).toBe(false);
      expect(rosterPost.isRosterOnly).toBe(true);

      const fuzzyCreator = preview.unboundOwnedCreators.find((c) => c.creatorId === 3)!;
      expect(fuzzyCreator.suggestions[0]).toMatchObject({
        wpPostId: 8103,
        matchKind: 'substring'
      });

      // 2. Bind both SynthOwned (owned) and SynthRoster (0-work roster) and sync
      const committed = service.commitBatchBindings('ecytt', {
        bindings: [
          { wpPostId: 8101, creatorId: 1, collectionTitle: 'SynthOwned Cosplay写真合集 3套' },
          { wpPostId: 8102, creatorId: 2, collectionTitle: 'SynthRoster Cosplay写真合集 2套' }
        ]
      });
      await service.syncSource('ecytt');

      // 3. Loose title recall moves embedded-NO ("Prefix NO.001 樱花和服") & case-variant ("Summer Beach" vs "summer beach")
      //    out of netMissing into likelyOwnedUnaccepted (manual review, canOneClickConfirm=false, canAssignDirectly=true)!
      expect(service.getOverview().find((sub) => sub.creatorId === 1)).toMatchObject({
        lastUnparsedLineCount: 1, circuitBreakerTripped: false, counts: { totalActiveEntries: 3, netMissing: 1 }
      });
      const rec = service.getCreatorReconciliation(1, 'ecytt');
      expect(rec.localWorkCount).toBe(2);
      expect(rec.trackingGroup).toBe('owned');
      expect(rec.counts.netMissing).toBe(1); // ONLY NO.003!
      expect(rec.counts.likelyOwnedAmbiguous).toBe(2); // NO.001 + NO.002!
      expect(rec.counts.likelyOwnedConfirmable).toBe(0); // Never auto-confirm loose matches!
      for (const item of rec.buckets.likelyOwnedUnaccepted) {
        expect(item.canOneClickConfirm).toBe(false);
        expect(item.candidates[0]?.canAssignDirectly).toBe(true);
      }

      // 4. Summary separates owned vs roster-only & actionableBadgeCount excludes roster-only missing (2)
      const sumBeforeIgnore = service.getSummary(0);
      expect(sumBeforeIgnore.ownedSubscribedCreators).toBe(1);
      expect(sumBeforeIgnore.rosterOnlySubscribedCreators).toBe(1);
      expect(sumBeforeIgnore.ownedNetMissing).toBe(1);
      expect(sumBeforeIgnore.rosterOnlyNetMissing).toBe(2);
      expect(sumBeforeIgnore.actionableBadgeCount).toBe(1);

      // 5. Manual single-item assignment on loose candidate NO.001 -> confirmedSatisfied!
      const looseEntry1 = rec.buckets.likelyOwnedUnaccepted.find((e) => e.entryKey === 'ord:1')!;
      const manualReceipt = service.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'manual-assign-1',
        items: [{ entryId: looseEntry1.entryId, localWorkId: looseEntry1.candidates[0]!.localWorkId! }]
      });
      expect(manualReceipt.confirmedCount).toBe(1);

      // 6. Ignore current netMissing baseline -> actionableBadgeCount drops to 0, survives next sync with 1 new entry!
      const ignored = service.ignoreEntries(1, { source: 'ecytt', ignoreAllCurrentNetMissing: true });
      expect(ignored.ignoredCount).toBe(1);
      expect(service.getSummary(0).actionableBadgeCount).toBe(0);
      expect(service.getSummary(0).totalIgnored).toBe(1);

      syncPhase = 2;
      await service.syncSource('ecytt', { creatorId: 1, force: true });
      expect(service.getOverview().find((sub) => sub.creatorId === 1)).not.toHaveProperty('lastUnparsedLineCount');
      const recAfterSync = service.getCreatorReconciliation(1, 'ecytt');
      // Old ignored NO.003 stays ignored; ONLY brand-new NO.004 is netMissing!
      expect(recAfterSync.counts.ignored).toBe(1);
      expect(recAfterSync.buckets.ignored[0]?.entryKey).toBe('ord:3');
      expect(recAfterSync.counts.netMissing).toBe(1);
      expect(recAfterSync.buckets.netMissing[0]?.entryKey).toBe('ord:4');
      expect(recAfterSync.counts.confirmedSatisfied).toBe(1);

      // Unignore restores NO.003 cleanly; calling unignoreEntries on an already non-ignored entry returns restoredCount=0 (P3-1)
      const nonIgnoredEntryId = recAfterSync.buckets.netMissing[0]!.entryId;
      expect(service.unignoreEntries(1, { source: 'ecytt', entryIds: [nonIgnoredEntryId] }).restoredCount).toBe(0);
      const restored = service.unignoreEntries(1, { source: 'ecytt', unignoreAll: true });
      expect(restored.restoredCount).toBe(1);
      expect(service.getCreatorReconciliation(1, 'ecytt').counts.netMissing).toBe(2);

      // P3-1: EMBEDDED_ORDER_MARKER_RE word boundary must NOT strip "no 01" inside "Kimono 01 Garden" to match unrelated "Garden"
      const workDirKimono = path.join(galleryRoot, 'SynthOwned', 'Kimono 01 Garden');
      await fs.mkdir(workDirKimono, { recursive: true });
      await fs.writeFile(path.join(workDirKimono, 'k.jpg'), 'imgk');
      db.prepare(`INSERT INTO posts(id, folder_id, source_path, sort_timestamp) VALUES(103, 10, 'SynthOwned/Kimono 01 Garden', 4)`).run();
      db.prepare(
        `INSERT INTO images(id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path)
         VALUES(1003, 10, 'k.jpg', '.jpg', 'SynthOwned/Kimono 01 Garden/k.jpg', ?, 4, 10, 10, 'image/jpeg', 'pfpk', 4, ?, 4, 'tk', 'pk')`
      ).run(path.join(workDirKimono, 'k.jpg'), now);
      db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(103, 1003, 1)`).run();
      db.prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(13, 1, 'Kimono 01 Garden')`).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, match_status, scanned_at, is_active)
         VALUES(203, 10, 13, 103, 'Kimono 01 Garden', ?, 'Kimono 01 Garden', 1, 0, 'matched', ?, 1)`
      ).run(workDirKimono, now);
      const sub1Id = committed.subscriptionIds[0]!;
      db.prepare(
        `INSERT INTO upstream_catalog_entries(subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, content_hash)
         VALUES(?, 'ecytt', 'ord:5', 5, 'NO.005', 'NO.005 Garden [10P]', 'Garden', '5555eeee')`
      ).run(sub1Id);
      const recAfterKimono = service.getCreatorReconciliation(1, 'ecytt');
      expect(recAfterKimono.buckets.netMissing.some((e) => e.entryKey === 'ord:5')).toBe(true);
      expect(recAfterKimono.buckets.likelyOwnedUnaccepted.some((e) => e.entryKey === 'ord:5')).toBe(false);

      // 7. Batch delete roster-only subscription leaves owned subscription untouched
      const rosterSubId = committed.subscriptionIds[1]!;
      const delRes = service.batchDeleteSubscriptions({ subscriptionIds: [rosterSubId] });
      expect(delRes.deletedCount).toBe(1);
      expect(delRes.cleanedEmptyCollectionCount).toBe(1);
      expect(service.getOverview('ecytt', 0).map((i) => i.creatorId)).toEqual([1]);
    } finally {
      db.close();
    }
  });

  it('Matching Precision v2: 4-tier loose recall, 3 hard veto guards, legacy media backfill, zero auto-confirm weakening & O(1) SQL invariance', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-matching-v2-'));
    tempRoots.push(tempDir);
    const galleryRoot = path.join(tempDir, 'gallery');
    const db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    const now = '2026-12-10T00:00:00.000Z';

    try {
      db.prepare(
        `INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id, preference, is_active)
         VALUES(1, 'SynthV2', 'synthv2', 'local', 'v2-1', 'liked', 1)`
      ).run();
      db.prepare(
        `INSERT INTO archive_catalog_creator_aliases(creator_id, alias, normalized_alias, source)
         VALUES(1, 'AliasOne', 'aliasone', 'manual'),
               (1, '楽園Alias', '楽園alias', 'manual')`
      ).run();
      db.prepare(`INSERT INTO folders(id, slug, name, folder_path, role) VALUES(1, 'synthv2', 'SynthV2', 'SynthV2', 'normal')`).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
         VALUES(1, 1, 1, 1, ?, 'SynthV2', ?, 'SynthV2', 'matched', ?, 1)`
      ).run(galleryRoot, path.join(galleryRoot, 'SynthV2'), now);

      const localSpecs: Array<{ id: number; title: string; img: number; vid: number }> = [
        { id: 101, title: 'NO.001 严格精确作品', img: 40, vid: 0 },
        { id: 102, title: '2026年8月作品 主题甲', img: 50, vid: 1 },
        { id: 103, title: '24.4月作品 主题乙', img: 55, vid: 0 },
        { id: 104, title: '2023年12月 主题丙', img: 48, vid: 0 },
        { id: 105, title: '花绽精灵', img: 60, vid: 0 },
        { id: 106, title: '乐园 绝景', img: 35, vid: 0 },
        { id: 107, title: '私房小僵尸', img: 44, vid: 0 },
        { id: 108, title: '黑丝胡桃', img: 52, vid: 0 },
        { id: 109, title: '粉色诱惑', img: 38, vid: 0 },
        { id: 110, title: '主题 in secret', img: 42, vid: 0 },
        { id: 111, title: '日奈原皮猫猫耳', img: 64, vid: 1 },
        { id: 112, title: 'Maid Marin', img: 62, vid: 0 },
        { id: 113, title: '尾标短横主题', img: 142, vid: 0 },
        { id: 114, title: '无括号媒体主题', img: 57, vid: 1 },
        { id: 115, title: '副本后缀主题', img: 33, vid: 0 },
        { id: 116, title: '2024年3月 主题丁', img: 45, vid: 0 },
        { id: 117, title: '主题戊', img: 46, vid: 0 },
        { id: 118, title: 'SERIES_VOL559', img: 70, vid: 0 },
        { id: 119, title: '系列 VOL.412 特别版', img: 60, vid: 0 },
        { id: 120, title: '8月作品 星河幻梦', img: 80, vid: 1 },
        { id: 121, title: '月下独舞', img: 61, vid: 0 },
        { id: 122, title: '苍蓝魔女套装', img: 92, vid: 1 },
        { id: 123, title: '暗夜舞曲纯视频', img: 0, vid: 3 },
        // Veto guard targets (must NOT be falsely matched!)
        { id: 201, title: '2026-02 跨月角色甲', img: 60, vid: 0 },
        { id: 202, title: '2025年11月 跨年角色乙', img: 60, vid: 0 },
        { id: 203, title: '学院物语 下篇', img: 50, vid: 0 },
        { id: 204, title: '深海幻想 Part 2', img: 50, vid: 0 },
        { id: 205, title: '星空主题 V2', img: 50, vid: 0 },
        { id: 206, title: '圣诞特典 Ver.2', img: 50, vid: 0 },
        { id: 207, title: '花嫁系列 第二弹', img: 50, vid: 0 },
        { id: 208, title: '双版本系列 B', img: 50, vid: 0 },
        { id: 209, title: '老作品角色丙', img: 74, vid: 1 },
        { id: 210, title: '女仆', img: 50, vid: 0 },
        { id: 211, title: '苍蓝', img: 50, vid: 0 },
        { id: 212, title: '苍蓝星辰', img: 90, vid: 0 }
      ];

      for (const spec of localSpecs) {
        const dir = path.join(galleryRoot, 'SynthV2', spec.title);
        await fs.mkdir(dir, { recursive: true });
        const imgPath = path.join(dir, '1.jpg');
        await fs.writeFile(imgPath, 'img');
        db.prepare(`INSERT INTO posts(id, folder_id, source_path, sort_timestamp) VALUES(?, 1, ?, ?)`).run(
          spec.id,
          `SynthV2/${spec.title}`,
          spec.id
        );
        db.prepare(
          `INSERT INTO images(id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path)
           VALUES(?, 1, '1.jpg', '.jpg', ?, ?, 3, 10, 10, 'image/jpeg', ?, 1, ?, 1, 't', 'p')`
        ).run(spec.id * 10, `SynthV2/${spec.title}/1.jpg`, imgPath, `fp-${spec.id}`, now);
        db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(?, ?, 1)`).run(spec.id, spec.id * 10);
        db.prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(?, 1, ?)`).run(spec.id, spec.title);
        db.prepare(
          `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, match_status, scanned_at, is_active)
           VALUES(?, 1, ?, ?, ?, ?, ?, ?, ?, 'matched', ?, 1)`
        ).run(spec.id + 1000, spec.id, spec.id, spec.title, dir, spec.title, spec.img, spec.vid, now);
      }

      const service = new UpstreamRadarService(db, { dnsLookupImpl: publicDns });
      service.updateSourceConfig('ecytt', { mirrorDomains: ['upstream-wp.example'], enabled: false });
      const bound = service.commitBatchBindings('ecytt', {
        bindings: [{ wpPostId: 9600, creatorId: 1, collectionTitle: 'SynthV2 Cosplay写真合集 35套' }]
      });
      const subId = bound.subscriptionIds[0]!;

      const insertEntry = db.prepare(
        `INSERT INTO upstream_catalog_entries(
           subscription_id, source, entry_key, source_order, source_order_label,
           raw_title, clean_title, media_summary, declared_images, declared_videos, content_hash
         ) VALUES (?, 'ecytt', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      const entryRows: Array<{
        ord: number;
        clean: string;
        img: number | null;
        vid: number | null;
        expectBucket: 'exact' | 'manual' | 'missing';
        expectWorkId?: number;
        expectCorroborated?: boolean;
      }> = [
        // Tier 0: sole 1-click confirmable entry
        { ord: 1, clean: '严格精确作品', img: 40, vid: null, expectBucket: 'exact', expectWorkId: 101, expectCorroborated: true },
        // Tier 1: normalized_exact (dates, CJK/homophones, symbols, legacy residual media tails, dual aliases)
        { ord: 2, clean: '2026年08月作品 主题甲', img: 50, vid: 1, expectBucket: 'manual', expectWorkId: 102, expectCorroborated: true },
        { ord: 3, clean: '2404月作品 主题乙', img: 55, vid: null, expectBucket: 'manual', expectWorkId: 103, expectCorroborated: true },
        { ord: 4, clean: '23十二月作品 主题丙', img: 48, vid: null, expectBucket: 'manual', expectWorkId: 104, expectCorroborated: true },
        { ord: 5, clean: '花綻精靈', img: 60, vid: null, expectBucket: 'manual', expectWorkId: 105, expectCorroborated: true },
        { ord: 6, clean: '楽園 絶景', img: 35, vid: null, expectBucket: 'manual', expectWorkId: 106, expectCorroborated: true },
        { ord: 7, clean: '私訪小僵尸', img: 44, vid: null, expectBucket: 'manual', expectWorkId: 107, expectCorroborated: true },
        { ord: 8, clean: '黑咝胡桃', img: 52, vid: null, expectBucket: 'manual', expectWorkId: 108, expectCorroborated: true },
        { ord: 9, clean: '粉色诱或', img: 38, vid: null, expectBucket: 'manual', expectWorkId: 109, expectCorroborated: true },
        { ord: 10, clean: '主题🧪 in secret', img: 42, vid: null, expectBucket: 'manual', expectWorkId: 110, expectCorroborated: true },
        { ord: 11, clean: '日奈原皮+猫猫耳', img: 64, vid: 1, expectBucket: 'manual', expectWorkId: 111, expectCorroborated: true },
        // Legacy snapshot rows with NULL DB declared_images/videos -> runtime backfill + noise strip!
        { ord: 12, clean: 'Maid Marin [62P 171MB', img: null, vid: null, expectBucket: 'manual', expectWorkId: 112, expectCorroborated: true },
        { ord: 13, clean: '尾标短横主题 [142P–1.94GB]', img: null, vid: null, expectBucket: 'manual', expectWorkId: 113, expectCorroborated: true },
        { ord: 14, clean: '无括号媒体主题 57P 1V 2.34GB', img: null, vid: null, expectBucket: 'manual', expectWorkId: 114, expectCorroborated: true },
        { ord: 15, clean: '副本后缀主题~1', img: 33, vid: null, expectBucket: 'manual', expectWorkId: 115, expectCorroborated: true },
        { ord: 16, clean: 'AliasOne(SynthV2) 2403月作品 主题丁', img: 45, vid: null, expectBucket: 'manual', expectWorkId: 116, expectCorroborated: true },
        { ord: 17, clean: '(AliasOne) 主题戊', img: 46, vid: null, expectBucket: 'manual', expectWorkId: 117, expectCorroborated: true },
        // Tier 2: same VOL.<n> anchor
        { ord: 18, clean: 'Series Vol.559 SynthV2', img: 70, vid: null, expectBucket: 'manual', expectWorkId: 118, expectCorroborated: true },
        { ord: 19, clean: 'VOL.412 夏日海滩', img: 60, vid: null, expectBucket: 'manual', expectWorkId: 119, expectCorroborated: true },
        // Tier 3: quoted core / unlisted paren core + same-month or standard media corroboration
        { ord: 20, clean: '25年08月作品『星河幻梦』附赠舞曲', img: 80, vid: 1, expectBucket: 'manual', expectWorkId: 120, expectCorroborated: true },
        { ord: 21, clean: '(外文未登记别名) 月下独舞', img: 60, vid: null, expectBucket: 'manual', expectWorkId: 121, expectCorroborated: true },
        // Tier 4: corroborated containment (image set + pure video set)
        { ord: 22, clean: '某热门作品 苍蓝魔女套装', img: 90, vid: 1, expectBucket: 'manual', expectWorkId: 122, expectCorroborated: true },
        { ord: 23, clean: '某热门作品 暗夜舞曲纯视频', img: null, vid: 3, expectBucket: 'manual', expectWorkId: 123, expectCorroborated: true },
        // Hard Veto Guards: ALL MUST STAY IN netMissing!
        { ord: 31, clean: '2026-10 跨月角色甲', img: 60, vid: null, expectBucket: 'missing' },
        { ord: 32, clean: '2026年11月 跨年角色乙', img: 60, vid: null, expectBucket: 'missing' },
        { ord: 33, clean: '学院物语 上篇', img: 50, vid: null, expectBucket: 'missing' },
        { ord: 34, clean: '深海幻想 Part 1', img: 50, vid: null, expectBucket: 'missing' },
        { ord: 35, clean: '星空主题 V1', img: 50, vid: null, expectBucket: 'missing' },
        { ord: 36, clean: '圣诞特典 Ver.1', img: 50, vid: null, expectBucket: 'missing' },
        { ord: 37, clean: '花嫁系列 第一弹', img: 50, vid: null, expectBucket: 'missing' },
        { ord: 38, clean: '双版本系列 A', img: 50, vid: null, expectBucket: 'missing' },
        { ord: 39, clean: '2026年11月 老作品角色丙', img: 118, vid: 2, expectBucket: 'missing' },
        { ord: 40, clean: '厂牌大合集前缀 女仆', img: 50, vid: null, expectBucket: 'missing' },
        { ord: 41, clean: '超长前缀作品名称 苍蓝', img: 50, vid: null, expectBucket: 'missing' },
        { ord: 42, clean: '某热门作品 苍蓝星辰', img: 50, vid: null, expectBucket: 'missing' }
      ];

      for (const row of entryRows) {
        insertEntry.run(
          subId,
          `ord:${row.ord}`,
          row.ord,
          `NO.${String(row.ord).padStart(3, '0')}`,
          `NO.${String(row.ord).padStart(3, '0')} ${row.clean}`,
          row.clean,
          row.img !== null ? `${row.img}P` : null,
          row.img,
          row.vid,
          `hash${String(row.ord).padStart(4, '0')}`
        );
      }

      const rec = service.getCreatorReconciliation(1, 'ecytt');

      // Tier 0 invariant: ONLY ord:1 is confirmable; ALL 22 v2-recalled entries MUST stay canOneClickConfirm=false!
      expect(rec.counts.likelyOwnedConfirmable).toBe(1);
      expect(rec.counts.likelyOwnedAmbiguous).toBe(22);
      expect(rec.counts.netMissing).toBe(12);

      // Overview counts MUST match detail reconciliation counts 100% (identical declared_images/videos & local image/video columns)
      const ov = service.getOverview('ecytt', 0);
      expect(ov[0]!.counts).toEqual(rec.counts);

      for (const row of entryRows) {
        const key = `ord:${row.ord}`;
        if (row.expectBucket === 'exact') {
          const item = rec.buckets.likelyOwnedUnaccepted.find((e) => e.entryKey === key)!;
          expect(item, key).toBeDefined();
          expect(item.canOneClickConfirm).toBe(true);
          expect(item.subKind).toBe('local_exact_match');
          expect(item.candidates[0]).toMatchObject({
            workId: row.expectWorkId,
            localImageCount: 40,
            localVideoCount: 0,
            mediaCountCorroborated: true
          });
        } else if (row.expectBucket === 'manual') {
          const item = rec.buckets.likelyOwnedUnaccepted.find((e) => e.entryKey === key)!;
          expect(item, `${key} (${row.clean}) should recall into likelyOwnedUnaccepted`).toBeDefined();
          expect(item.canOneClickConfirm, `${key} MUST NOT auto-confirm`).toBe(false);
          expect(item.subKind).toBe('ambiguous_local_candidate');
          expect(item.candidates).toHaveLength(1);
          expect(item.candidates[0]!.workId).toBe(row.expectWorkId);
          expect(item.candidates[0]!.canAssignDirectly).toBe(true);
          if (row.expectCorroborated) {
            expect(item.candidates[0]!.mediaCountCorroborated, `${key} media corroborated`).toBe(true);
          }
        } else {
          const inMissing = rec.buckets.netMissing.some((e) => e.entryKey === key);
          expect(inMissing, `${key} (${row.clean}) MUST be vetoed into netMissing`).toBe(true);
        }
      }

      // Verify runtime backfill on legacy NULL-media snapshot entries (ord:12, ord:13, ord:14)
      expect(rec.buckets.likelyOwnedUnaccepted.find((e) => e.entryKey === 'ord:12')!.declaredImages).toBe(62);
      expect(rec.buckets.likelyOwnedUnaccepted.find((e) => e.entryKey === 'ord:13')!.declaredImages).toBe(142);
      expect(rec.buckets.likelyOwnedUnaccepted.find((e) => e.entryKey === 'ord:14')).toMatchObject({
        declaredImages: 57,
        declaredVideos: 1
      });
    } finally {
      db.close();
    }
  });

  it('Matching v2.2 precision: unit guards for YY.MM.DD, B WITH B, 第N季, 制服4, and dynamic alias prefix exclusions', () => {
    // 2-digit YY.MM.DD date extraction
    expect(extractDateSignature('23.02.06 合成冬季外拍')).toMatchObject({
      year: 2023,
      month: 2,
      years: [2023],
      months: [2]
    });

    // B WITH B must NOT be misclassified as editionLetter 'B'
    const bWithB = extractPartVersionSignature('B WITH B');
    expect(bWithB.editionLetter).toBeNull();
    expect(hasPartVersionConflict(bWithB, extractPartVersionSignature('B WITH B 完整版'), { strictAsymmetric: true })).toBe(
      false
    );

    // 第N季: single-sided allowed, differing seasons mutually vetoed
    const s2 = extractPartVersionSignature('第2季 星海幻想');
    const s3 = extractPartVersionSignature('第3季 星海幻想');
    const plain = extractPartVersionSignature('星海幻想');
    expect(s2.seasonKey).toBe('season:2');
    expect(s2.partKey).toBeNull();
    expect(hasPartVersionConflict(s2, plain, { strictAsymmetric: true })).toBe(false);
    expect(hasPartVersionConflict(s2, s3, { strictAsymmetric: false })).toBe(true);

    // CJK trailing bare ordinals (制服4 vs 制服, 订阅3 vs 订阅) must trigger strictAsymmetric veto
    const zf4 = extractPartVersionSignature('制服4');
    const zf = extractPartVersionSignature('制服');
    expect(zf4.partKey).toBe('tailnum:4');
    expect(zf4.isNonFirstPart).toBe(true);
    expect(hasPartVersionConflict(zf4, zf, { strictAsymmetric: true })).toBe(true);

    const sub3 = extractPartVersionSignature('订阅3');
    const subPlain = extractPartVersionSignature('订阅');
    expect(hasPartVersionConflict(sub3, subPlain, { strictAsymmetric: true })).toBe(true);

    // 序号 4 must NOT falsely trigger tailnum:4
    expect(extractPartVersionSignature('主题甲 序号4').partKey).toBeNull();

    // Dynamic per-subscription alias prefix detection: detects unlisted frequent alias, excludes English months & 23十二月作品
    const detected = detectFrequentSubscriptionAliasPrefixes(
      [
        'SynthAliasX 2403月作品 主题A',
        'SynthAliasX 『主题B』',
        'SynthAliasX 盒岛900目标奖励 主题C',
        'August 『ThemeOne』',
        'August 2025-08 ThemeTwo',
        'August 盒岛900目标奖励 ThemeThree',
        '23十二月作品 『主题D』',
        '23十二月作品 盒岛900目标奖励 主题E',
        '23十二月作品 主题F',
        '原神 『角色甲』',
        '原神 2404月 角色乙',
        '原神 角色丙'
      ],
      ['SynthMain']
    );
    expect(detected).toEqual(['SynthAliasX']);
  });

  it('Matching v2.2 E2E: Layer A fixes, dynamic alias prefix, Tier 3B, Tier 5, Tier 6 bijection, hard vetoes, and overview===detail parity', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-matching-v22-'));
    tempRoots.push(tempDir);
    const galleryRoot = path.join(tempDir, 'gallery');
    const db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    const now = '2026-12-10T00:00:00.000Z';
    const MiB = 1024 * 1024;
    const GiB = 1024 * 1024 * 1024;

    try {
      db.prepare(
        `INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id, preference, is_active)
         VALUES(1, 'SynthV22', 'synthv22', 'local', 'v22-1', 'liked', 1)`
      ).run();
      db.prepare(`INSERT INTO folders(id, slug, name, folder_path, role) VALUES(1, 'synthv22', 'SynthV22', 'SynthV22', 'normal')`).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
         VALUES(1, 1, 1, 1, ?, 'SynthV22', ?, 'SynthV22', 'matched', ?, 1)`
      ).run(galleryRoot, path.join(galleryRoot, 'SynthV22'), now);

      const localSpecs: Array<{ id: number; title: string; img: number; vid: number; bytes: number }> = [
        // Tier 0 invariant target
        { id: 101, title: 'NO.001 严格精确不变量', img: 40, vid: 0, bytes: 120 * MiB },
        // Layer A fixes
        { id: 102, title: '双闭括号主题', img: 27, vid: 1, bytes: 947 * MiB },
        { id: 103, title: '『书名号无括号尾标』38P-642M', img: 38, vid: 0, bytes: 642 * MiB },
        { id: 104, title: '带文档附件主题', img: 140, vid: 0, bytes: Math.round(1.6 * GiB) },
        { id: 105, title: '动图混合套图', img: 212, vid: 13, bytes: Math.round(3.36 * GiB) },
        { id: 106, title: '星空下的自拍', img: 45, vid: 0, bytes: 200 * MiB },
        { id: 107, title: '主题内联剪辑', img: 50, vid: 1, bytes: 300 * MiB },
        { id: 108, title: '目标奖励核心', img: 60, vid: 0, bytes: 250 * MiB },
        { id: 109, title: '2023.02.06 冬日留影', img: 35, vid: 0, bytes: 180 * MiB },
        { id: 110, title: '颜文字前缀作品', img: 42, vid: 0, bytes: 190 * MiB },
        { id: 111, title: 'B WITH B', img: 36, vid: 0, bytes: 160 * MiB },
        { id: 112, title: '季号包装测试', img: 48, vid: 0, bytes: 210 * MiB },
        // Dynamic frequent alias targets
        { id: 113, title: '24年03月 马甲作品甲', img: 44, vid: 0, bytes: 150 * MiB },
        { id: 114, title: '『马甲作品乙』', img: 46, vid: 0, bytes: 155 * MiB },
        { id: 115, title: '马甲作品丙', img: 49, vid: 0, bytes: 165 * MiB },
        // Tier 3B targets (edit-count delta so Tier 3/4 do NOT match!)
        { id: 116, title: '星河幻梦物语完整收藏', img: 95, vid: 0, bytes: 500 * MiB },
        { id: 117, title: '缺左引号星海传说', img: 90, vid: 0, bytes: 480 * MiB },
        { id: 118, title: '2025年06月 碧海星辰夜话特别收录', img: 120, vid: 0, bytes: 600 * MiB },
        { id: 119, title: 'Cyber Angel Valkyrie', img: 110, vid: 0, bytes: 520 * MiB },
        { id: 125, title: '星穹轨迹外传', img: 125, vid: 0, bytes: 610 * MiB },
        // Tier 5 targets (non-contiguous CJK, whole-word English, 2-char short title with exact P/V + <=1.5% bytes)
        { id: 120, title: '暗夜绯红花园梦境', img: 66, vid: 1, bytes: 320 * MiB },
        { id: 121, title: 'Moonlight Velvet Symphony', img: 72, vid: 0, bytes: 380 * MiB },
        { id: 122, title: '蕾姆', img: 58, vid: 0, bytes: 240 * MiB },
        // Tier 6 targets (strict 1:1 bijective P/V + bytes fingerprint)
        { id: 123, title: '本地跨语种原名作品', img: 30, vid: 0, bytes: 138 * MiB },
        { id: 124, title: '2025年04月 月度原名套图', img: 64, vid: 1, bytes: 400 * MiB },
        // Veto guard targets (MUST NOT be matched!)
        { id: 201, title: '制服', img: 50, vid: 0, bytes: 200 * MiB },
        { id: 202, title: '苍蓝星辰角色名', img: 100, vid: 0, bytes: 450 * MiB },
        { id: 203, title: 'C103 幻境魔女物语', img: 99, vid: 0, bytes: 440 * MiB },
        { id: 204, title: 'A B C', img: 55, vid: 0, bytes: 260 * MiB },
        { id: 205, title: '体积超限拒配本地作', img: 81, vid: 0, bytes: 500 * MiB },
        { id: 206, title: '体积不足30M本地作', img: 25, vid: 0, bytes: 20 * MiB },
        { id: 207, title: '双射冲突本地作A', img: 77, vid: 0, bytes: 350 * MiB },
        { id: 208, title: '双射冲突本地作B', img: 77, vid: 0, bytes: 350 * MiB }
      ];

      for (const spec of localSpecs) {
        const dir = path.join(galleryRoot, 'SynthV22', spec.title);
        await fs.mkdir(dir, { recursive: true });
        const imgPath = path.join(dir, '1.jpg');
        await fs.writeFile(imgPath, 'img');
        db.prepare(`INSERT INTO posts(id, folder_id, source_path, sort_timestamp) VALUES(?, 1, ?, ?)`).run(
          spec.id,
          `SynthV22/${spec.title}`,
          spec.id
        );
        db.prepare(
          `INSERT INTO images(id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path)
           VALUES(?, 1, '1.jpg', '.jpg', ?, ?, 3, 10, 10, 'image/jpeg', ?, 1, ?, 1, 't', 'p')`
        ).run(spec.id * 10, `SynthV22/${spec.title}/1.jpg`, imgPath, `fp-v22-${spec.id}`, now);
        db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(?, ?, 1)`).run(spec.id, spec.id * 10);
        db.prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(?, 1, ?)`).run(spec.id, spec.title);
        db.prepare(
          `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, total_bytes, match_status, scanned_at, is_active)
           VALUES(?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'matched', ?, 1)`
        ).run(spec.id + 1000, spec.id, spec.id, spec.title, dir, spec.title, spec.img, spec.vid, spec.bytes, now);
      }

      const service = new UpstreamRadarService(db, { dnsLookupImpl: publicDns });
      service.updateSourceConfig('ecytt', { mirrorDomains: ['upstream-wp.example'], enabled: false });
      const bound = service.commitBatchBindings('ecytt', {
        bindings: [{ wpPostId: 9700, creatorId: 1, collectionTitle: 'SynthV22 Cosplay写真合集 35套' }]
      });
      const subId = bound.subscriptionIds[0]!;

      const insertEntry = db.prepare(
        `INSERT INTO upstream_catalog_entries(
           subscription_id, source, entry_key, source_order, source_order_label,
           raw_title, clean_title, media_summary, declared_images, declared_videos, declared_bytes, content_hash
         ) VALUES (?, 'ecytt', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      const entryRows: Array<{
        ord: number;
        clean: string;
        img: number | null;
        vid: number | null;
        bytes: number | null;
        expectBucket: 'exact' | 'manual' | 'missing';
        expectWorkId?: number;
        expectReasonPart?: string;
        expectBytesCorroborated?: boolean;
      }> = [
        // Tier 0 invariant
        { ord: 1, clean: '严格精确不变量', img: 40, vid: null, bytes: 120 * MiB, expectBucket: 'exact', expectWorkId: 101, expectBytesCorroborated: true },
        // Layer A legacy un-refetched backfill + normalizer fixes
        { ord: 2, clean: '双闭括号主题 [27P1V-947MB]]', img: null, vid: null, bytes: null, expectBucket: 'manual', expectWorkId: 102, expectBytesCorroborated: true },
        { ord: 3, clean: '『书名号无括号尾标』', img: 38, vid: null, bytes: 642 * MiB, expectBucket: 'manual', expectWorkId: 103, expectBytesCorroborated: true },
        { ord: 4, clean: '带文档附件主题 [140P1PDF 1.6GB]', img: null, vid: null, bytes: null, expectBucket: 'manual', expectWorkId: 104, expectBytesCorroborated: true },
        { ord: 5, clean: '动图混合套图 [172P40GIF13V 3.36G]', img: null, vid: null, bytes: null, expectBucket: 'manual', expectWorkId: 105, expectBytesCorroborated: true },
        { ord: 6, clean: '星空下の自怕', img: 45, vid: null, bytes: 200 * MiB, expectBucket: 'manual', expectWorkId: 106 },
        { ord: 7, clean: '『主题内联剪辑+1V 小剧场』&舞蹈', img: 50, vid: 1, bytes: 300 * MiB, expectBucket: 'manual', expectWorkId: 107 },
        { ord: 8, clean: '盒岛900目标奖励 八月T3专属特典 目标奖励核心 序号03', img: 60, vid: null, bytes: 250 * MiB, expectBucket: 'manual', expectWorkId: 108 },
        { ord: 9, clean: '23.02.06 冬日留影', img: 35, vid: null, bytes: 180 * MiB, expectBucket: 'manual', expectWorkId: 109 },
        { ord: 10, clean: 'SynthV22ovo 颜文字前缀作品', img: 42, vid: null, bytes: 190 * MiB, expectBucket: 'manual', expectWorkId: 110 },
        { ord: 11, clean: 'B WITH B 完整版', img: 36, vid: null, bytes: 160 * MiB, expectBucket: 'manual', expectWorkId: 111 },
        { ord: 12, clean: '第2季 季号包装测试', img: 48, vid: null, bytes: 210 * MiB, expectBucket: 'manual', expectWorkId: 112 },
        // Dynamic frequent alias prefix (appears 3 times, >= 2 followed by date/『/reward)
        { ord: 13, clean: 'SynthAltTag 2403月作品 马甲作品甲', img: 44, vid: null, bytes: 150 * MiB, expectBucket: 'manual', expectWorkId: 113 },
        { ord: 14, clean: 'SynthAltTag 『马甲作品乙』', img: 46, vid: null, bytes: 155 * MiB, expectBucket: 'manual', expectWorkId: 114 },
        { ord: 15, clean: 'SynthAltTag 24年800目标奖励 马甲作品丙', img: 49, vid: null, bytes: 165 * MiB, expectBucket: 'manual', expectWorkId: 115 },
        // Tier 3B: quoted core, orphan ...』, same-YM non-quoted, >=3 Latin whole-word containment (all have big P delta so Tier 3/4 skip them!)
        { ord: 16, clean: '『星河幻梦物语』', img: 50, vid: null, bytes: 260 * MiB, expectBucket: 'manual', expectWorkId: 116, expectReasonPart: '高特异性专有核心' },
        { ord: 17, clean: '24年3月 缺左引号星海传说』附特典', img: 40, vid: null, bytes: 200 * MiB, expectBucket: 'manual', expectWorkId: 117, expectReasonPart: '高特异性专有核心' },
        { ord: 18, clean: '2025年06月 碧海星辰夜话', img: 60, vid: null, bytes: 280 * MiB, expectBucket: 'manual', expectWorkId: 118, expectReasonPart: '高特异性专有核心' },
        { ord: 19, clean: 'Archive Series Cyber Angel Valkyrie Extra', img: 55, vid: null, bytes: 250 * MiB, expectBucket: 'manual', expectWorkId: 119, expectReasonPart: '高特异性专有核心' },
        { ord: 25, clean: '星穹轨迹外传 盒岛1200目标', img: 60, vid: null, bytes: 290 * MiB, expectBucket: 'manual', expectWorkId: 125, expectReasonPart: '高特异性专有核心' },
        // Tier 5: non-contiguous CJK overlap, English whole-word overlap, 2-char short title exact containment + <=1.5% bytes
        { ord: 20, clean: '梦境花园绯红特别版', img: 65, vid: 1, bytes: 325 * MiB, expectBucket: 'manual', expectWorkId: 120, expectReasonPart: '语义词元交集' },
        { ord: 21, clean: 'Symphony of Velvet Moonlight', img: 71, vid: null, bytes: 385 * MiB, expectBucket: 'manual', expectWorkId: 121, expectReasonPart: '语义词元交集' },
        { ord: 22, clean: '某异世界超长标题前缀 蕾姆', img: 58, vid: null, bytes: 242 * MiB, expectBucket: 'manual', expectWorkId: 122, expectReasonPart: '语义词元交集' },
        // Tier 6: strict 1:1 bijective P/V + bytes fingerprint (untitled <=0.25% & same-YM monthly pack <=1.0%)
        { ord: 23, clean: '来源未提供标题', img: 30, vid: null, bytes: Math.round(138.2 * MiB), expectBucket: 'manual', expectWorkId: 123, expectReasonPart: '精确媒体与体积指纹', expectBytesCorroborated: true },
        { ord: 24, clean: '2025年04月 English Renamed Monthly', img: 64, vid: 1, bytes: Math.round(403.2 * MiB), expectBucket: 'manual', expectWorkId: 124, expectReasonPart: '精确媒体与体积指纹', expectBytesCorroborated: true },
        // Hard Veto Guards: ALL MUST STAY IN netMissing!
        { ord: 31, clean: '制服4', img: 50, vid: null, bytes: 200 * MiB, expectBucket: 'missing' },
        // Tier 3B cross-year hard veto: 2026年11月 角色 vs undated 角色 (big P diff so Tier 3/4/5/6 don't match)
        { ord: 32, clean: '2026年11月 苍蓝星辰角色名', img: 45, vid: null, bytes: 190 * MiB, expectBucket: 'missing' },
        // Tier 3B Comiket C103 asymmetry veto
        { ord: 33, clean: '幻境魔女物语', img: 45, vid: null, bytes: 190 * MiB, expectBucket: 'missing' },
        // Tier 5 single-letter Latin anti-false-match: "A B D" vs "A B C" with identical P/bytes MUST NOT match!
        { ord: 34, clean: 'A B D', img: 55, vid: null, bytes: 270 * MiB, expectBucket: 'missing' },
        // Tier 6 0.3% byte-error rejection (> 0.25% without same-YM monthly pack)
        { ord: 35, clean: '来源未提供标题', img: 81, vid: null, bytes: Math.round(501.6 * MiB), expectBucket: 'missing' },
        // Tier 6 < 30MB rejection
        { ord: 36, clean: '来源未提供标题', img: 25, vid: null, bytes: 20 * MiB, expectBucket: 'missing' },
        // Tier 6 non-unique bijection rejection (matches 2 local works 207 & 208)
        { ord: 37, clean: '来源未提供标题', img: 77, vid: null, bytes: 350 * MiB, expectBucket: 'missing' }
      ];

      for (const row of entryRows) {
        insertEntry.run(
          subId,
          `ord:${row.ord}`,
          row.ord,
          `NO.${String(row.ord).padStart(3, '0')}`,
          `NO.${String(row.ord).padStart(3, '0')} ${row.clean}`,
          row.clean,
          row.img !== null ? `${row.img}P` : null,
          row.img,
          row.vid,
          row.bytes,
          `h22_${String(row.ord).padStart(3, '0')}`
        );
      }

      const rec = service.getCreatorReconciliation(1, 'ecytt');

      // Verify every single row expectation first for clear diagnostics
      for (const row of entryRows) {
        const key = `ord:${row.ord}`;
        if (row.expectBucket === 'exact') {
          const item = rec.buckets.likelyOwnedUnaccepted.find((e) => e.entryKey === key)!;
          expect(item, key).toBeDefined();
          expect(item.canOneClickConfirm).toBe(true);
          expect(item.candidates[0]!.workId).toBe(row.expectWorkId);
          expect(item.candidates[0]!.localTotalBytes).toBe(120 * MiB);
          expect(item.candidates[0]!.mediaBytesCorroborated).toBe(true);
        } else if (row.expectBucket === 'manual') {
          const item = rec.buckets.likelyOwnedUnaccepted.find((e) => e.entryKey === key)!;
          expect(item, `${key} (${row.clean}) should recall into likelyOwnedUnaccepted`).toBeDefined();
          expect(item.canOneClickConfirm, `${key} MUST NOT auto-confirm`).toBe(false);
          expect(item.subKind).toBe('ambiguous_local_candidate');
          expect(item.candidates).toHaveLength(1);
          expect(item.candidates[0]!.workId).toBe(row.expectWorkId);
          if (row.expectReasonPart) {
            expect(item.reason, key).toContain(row.expectReasonPart);
          }
          if (row.expectBytesCorroborated) {
            expect(item.candidates[0]!.mediaBytesCorroborated, `${key} bytes corroborated`).toBe(true);
          }
        } else {
          const leaked = rec.buckets.likelyOwnedUnaccepted.find((e) => e.entryKey === key);
          expect(
            leaked,
            `${key} (${row.clean}) MUST stay in netMissing, but matched: ${leaked?.reason} -> ${leaked?.candidates.map((c) => `${c.workId}:${c.workTitle}`).join(',')}`
          ).toBeUndefined();
          const inMissing = rec.buckets.netMissing.some((e) => e.entryKey === key);
          expect(inMissing, `${key} (${row.clean}) MUST stay in netMissing`).toBe(true);
        }
      }

      // Tier 0 invariant: ONLY ord:1 is confirmable; ALL 24 v2.2 recalled entries MUST stay canOneClickConfirm=false!
      expect(rec.counts.likelyOwnedConfirmable).toBe(1);
      expect(rec.counts.likelyOwnedAmbiguous).toBe(24);
      expect(rec.counts.netMissing).toBe(7);

      // Overview counts MUST match detail reconciliation counts 100% (declared_bytes + l.total_bytes present in both!)
      const ov = service.getOverview('ecytt', 0);
      expect(ov[0]!.counts).toEqual(rec.counts);

      // Verify legacy backfill for PDF / GIF / double-bracket entries recovered declaredImages/Videos/Bytes
      expect(rec.buckets.likelyOwnedUnaccepted.find((e) => e.entryKey === 'ord:2')).toMatchObject({
        declaredImages: 27,
        declaredVideos: 1,
        declaredBytes: 947 * MiB
      });
      expect(rec.buckets.likelyOwnedUnaccepted.find((e) => e.entryKey === 'ord:4')).toMatchObject({
        declaredImages: 140,
        declaredBytes: Math.round(1.6 * GiB)
      });
      expect(rec.buckets.likelyOwnedUnaccepted.find((e) => e.entryKey === 'ord:5')).toMatchObject({
        declaredImages: 212,
        declaredVideos: 13,
        declaredBytes: Math.round(3.36 * GiB)
      });
    } finally {
      db.close();
    }
  });

  it('Matching v2.2 red-team fixes (P1 + P2): Tier 3B asymmetric year & DL format guard, Tier 5 2-Hanzi minCjk, and partial whole-word strict byte guard', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-matching-v22-rt-'));
    tempRoots.push(tempDir);
    const galleryRoot = path.join(tempDir, 'gallery');
    const db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    const now = '2026-12-10T00:00:00.000Z';
    const MiB = 1024 * 1024;

    try {
      db.prepare(
        `INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id, preference, is_active)
         VALUES(1, 'SynthRT', 'synthrt', 'local', 'rt-1', 'liked', 1)`
      ).run();
      db.prepare(`INSERT INTO folders(id, slug, name, folder_path, role) VALUES(1, 'synthrt', 'SynthRT', 'SynthRT', 'normal')`).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
         VALUES(1, 1, 1, 1, ?, 'SynthRT', ?, 'SynthRT', 'matched', ?, 1)`
      ).run(galleryRoot, path.join(galleryRoot, 'SynthRT'), now);

      const localSpecs: Array<{ id: number; title: string; img: number; vid: number; bytes: number }> = [
        // Case 1 (P1): undated local with 『...』 MUST NOT swallow dated upstream entry
        { id: 301, title: '『角色甲乙』 旧副标题', img: 74, vid: 1, bytes: 320 * MiB },
        // Case 2 (P1): generic format bracket 「DL版写真集」 MUST NOT match unrelated work
        { id: 302, title: '「DL版写真集」主题乙', img: 40, vid: 0, bytes: 180 * MiB },
        // Case 3 (P2-1): 2-Hanzi core vs 2-Hanzi + costume stopword recalled via Tier 5 Rule 1
        { id: 303, title: '苍蓝睡衣', img: 30, vid: 0, bytes: 201 * MiB },
        // Case 4 (P2-2): English studio partial word overlap MUST be rejected
        { id: 304, title: 'ModelC - Bloomers', img: 106, vid: 0, bytes: 1051 * MiB },
        { id: 305, title: 'ModelB - After School', img: 108, vid: 0, bytes: 1103 * MiB },
        // Case 5 (P2-2): English studio high word coverage (>=0.75) still recalled via Tier 5
        { id: 306, title: 'Ignis Girl - ModelE Variant', img: 77, vid: 0, bytes: 1123 * MiB }
      ];

      for (const spec of localSpecs) {
        const dir = path.join(galleryRoot, 'SynthRT', spec.title);
        await fs.mkdir(dir, { recursive: true });
        const imgPath = path.join(dir, '1.jpg');
        await fs.writeFile(imgPath, 'img');
        db.prepare(`INSERT INTO posts(id, folder_id, source_path, sort_timestamp) VALUES(?, 1, ?, ?)`).run(
          spec.id,
          `SynthRT/${spec.title}`,
          spec.id
        );
        db.prepare(
          `INSERT INTO images(id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path)
           VALUES(?, 1, '1.jpg', '.jpg', ?, ?, 3, 10, 10, 'image/jpeg', ?, 1, ?, 1, 't', 'p')`
        ).run(spec.id * 10, `SynthRT/${spec.title}/1.jpg`, imgPath, `fp-rt-${spec.id}`, now);
        db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(?, ?, 1)`).run(spec.id, spec.id * 10);
        db.prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(?, 1, ?)`).run(spec.id, spec.title);
        db.prepare(
          `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, total_bytes, match_status, scanned_at, is_active)
           VALUES(?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'matched', ?, 1)`
        ).run(spec.id + 1000, spec.id, spec.id, spec.title, dir, spec.title, spec.img, spec.vid, spec.bytes, now);
      }

      const service = new UpstreamRadarService(db, { dnsLookupImpl: publicDns });
      service.updateSourceConfig('ecytt', { mirrorDomains: ['upstream-wp.example'], enabled: false });
      const bound = service.commitBatchBindings('ecytt', {
        bindings: [{ wpPostId: 9800, creatorId: 1, collectionTitle: 'SynthRT Cosplay写真合集 6套' }]
      });
      const subId = bound.subscriptionIds[0]!;

      const insertEntry = db.prepare(
        `INSERT INTO upstream_catalog_entries(
           subscription_id, source, entry_key, source_order, source_order_label,
           raw_title, clean_title, media_summary, declared_images, declared_videos, declared_bytes, content_hash
         ) VALUES (?, 'ecytt', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      const cases: Array<{
        ord: number;
        clean: string;
        img: number;
        vid: number | null;
        bytes: number;
        expectBucket: 'missing' | 'manual';
        expectWorkId?: number;
      }> = [
        // 1. Dated upstream vs undated local 『...』 -> MUST stay in netMissing
        { ord: 1, clean: '2026年11月订阅 角色甲乙', img: 118, vid: 2, bytes: 650 * MiB, expectBucket: 'missing' },
        // 2. DL版写真集 generic format tag -> MUST stay in netMissing
        { ord: 2, clean: 'DL版写真集 主题甲', img: 80, vid: null, bytes: 420 * MiB, expectBucket: 'missing' },
        // 3. 2-Hanzi core vs 2-Hanzi+costume stopword (30P 200MB vs 30P 201MB) -> recalled via Tier 5
        { ord: 3, clean: '苍蓝', img: 30, vid: null, bytes: 200 * MiB, expectBucket: 'manual', expectWorkId: 303 },
        // 4a. English studio partial overlap (ModelC only, 114P 1003MB vs 106P 1051MB) -> MUST stay in netMissing
        { ord: 4, clean: 'ModelC - Cream', img: 114, vid: null, bytes: 1003 * MiB, expectBucket: 'missing' },
        // 4b. English studio partial overlap (After School only, 104P 1126MB vs 108P 1103MB) -> MUST stay in netMissing
        { ord: 5, clean: 'ModelA - After School', img: 104, vid: null, bytes: 1126 * MiB, expectBucket: 'missing' },
        // 5. English studio high coverage (ModelE + Ignis, 77P 1126MB vs 77P 1123MB) -> recalled via Tier 5
        { ord: 6, clean: 'ModelE - Ignis Girl', img: 77, vid: null, bytes: 1126 * MiB, expectBucket: 'manual', expectWorkId: 306 }
      ];

      for (const c of cases) {
        insertEntry.run(
          subId,
          `ord:${c.ord}`,
          c.ord,
          `NO.${String(c.ord).padStart(3, '0')}`,
          `NO.${String(c.ord).padStart(3, '0')} ${c.clean}`,
          c.clean,
          `${c.img}P`,
          c.img,
          c.vid,
          c.bytes,
          `rt_${String(c.ord).padStart(3, '0')}`
        );
      }

      const rec = service.getCreatorReconciliation(1, 'ecytt');
      expect(rec.counts.likelyOwnedConfirmable).toBe(0);
      expect(rec.counts.likelyOwnedAmbiguous).toBe(2);
      expect(rec.counts.netMissing).toBe(4);
      expect(service.getOverview('ecytt', 0)[0]!.counts).toEqual(rec.counts);

      for (const c of cases) {
        const key = `ord:${c.ord}`;
        if (c.expectBucket === 'manual') {
          const item = rec.buckets.likelyOwnedUnaccepted.find((e) => e.entryKey === key)!;
          expect(item, key).toBeDefined();
          expect(item.canOneClickConfirm).toBe(false);
          expect(item.subKind).toBe('ambiguous_local_candidate');
          expect(item.reason).toContain('语义词元交集');
          expect(item.candidates).toHaveLength(1);
          expect(item.candidates[0]!.workId).toBe(c.expectWorkId);
        } else {
          expect(rec.buckets.netMissing.some((e) => e.entryKey === key), `${key} MUST stay in netMissing`).toBe(true);
        }
      }
    } finally {
      db.close();
    }
  });

  it('Global backlog resolution: reliableHighWaterMark bounds, backlog-preview dedup, reversible HWM cleanup & ignoreBeforeOrder', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-global-backlog-'));
    tempRoots.push(root);
    const galleryRoot = path.join(root, 'gallery');
    const MiB = 1024 * 1024;
    const now = '2026-12-10T08:00:00.000Z';

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      // 3 synthetic creators: 1=owned with mixed tiers, 2=owned with 0 matches, 3=0-work roster-only
      db.prepare(
        `INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, preference, seed_source, seed_source_creator_id, is_active)
         VALUES
           (1, 'SynthHwmAlpha', 'synthhwmalpha', 'liked', 'costuan', 'c1', 1),
           (2, 'SynthZeroMatch', 'synthzeromatch', 'kept', 'costuan', 'c2', 1),
           (3, 'SynthRosterOnly', 'synthrosteronly', NULL, 'costuan', 'c3', 1)`
      ).run();

      db.prepare(`INSERT INTO folders(id, slug, name, folder_path, role) VALUES(1, 'synthhwmalpha', 'SynthHwmAlpha', 'SynthHwmAlpha', 'normal')`).run();
      db.prepare(`INSERT INTO folders(id, slug, name, folder_path, role) VALUES(2, 'synthzeromatch', 'SynthZeroMatch', 'SynthZeroMatch', 'normal')`).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
         VALUES
           (1, 1, 1, 1, ?, 'SynthHwmAlpha', ?, 'SynthHwmAlpha', 'matched', ?, 1),
           (2, 1, 2, 2, ?, 'SynthZeroMatch', ?, 'SynthZeroMatch', 'matched', ?, 1)`
      ).run(
        galleryRoot,
        path.join(galleryRoot, 'SynthHwmAlpha'),
        now,
        galleryRoot,
        path.join(galleryRoot, 'SynthZeroMatch'),
        now
      );

      const seedLocalWork = async (spec: {
        creatorId: number;
        folderId: number;
        folderName: string;
        workId: number;
        title: string;
        img: number;
        vid: number;
        bytes: number;
      }) => {
        const dir = path.join(galleryRoot, spec.folderName, spec.title);
        await fs.mkdir(dir, { recursive: true });
        const imgPath = path.join(dir, '1.jpg');
        await fs.writeFile(imgPath, 'img');
        db.prepare(`INSERT INTO posts(id, folder_id, source_path, sort_timestamp) VALUES(?, ?, ?, ?)`).run(
          spec.workId,
          spec.folderId,
          `${spec.folderName}/${spec.title}`,
          spec.workId
        );
        db.prepare(
          `INSERT INTO images(id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path)
           VALUES(?, ?, '1.jpg', '.jpg', ?, ?, 3, 10, 10, 'image/jpeg', ?, 1, ?, 1, 't', 'p')`
        ).run(
          spec.workId * 10,
          spec.folderId,
          `${spec.folderName}/${spec.title}/1.jpg`,
          imgPath,
          `fp-hwm-${spec.workId}`,
          now
        );
        db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(?, ?, 1)`).run(spec.workId, spec.workId * 10);
        db.prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(?, ?, ?)`).run(
          spec.workId,
          spec.creatorId,
          spec.title
        );
        db.prepare(
          `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, total_bytes, match_status, scanned_at, is_active)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'matched', ?, 1)`
        ).run(
          spec.workId + 1000,
          spec.folderId,
          spec.workId,
          spec.workId,
          spec.title,
          dir,
          spec.title,
          spec.img,
          spec.vid,
          spec.bytes,
          now
        );
      };

      // Alpha local works
      await seedLocalWork({ creatorId: 1, folderId: 1, folderName: 'SynthHwmAlpha', workId: 401, title: '已确认旧作', img: 30, vid: 0, bytes: 150 * MiB });
      await seedLocalWork({ creatorId: 1, folderId: 1, folderName: 'SynthHwmAlpha', workId: 402, title: '精确直命中套图', img: 45, vid: 1, bytes: 280 * MiB });
      await seedLocalWork({ creatorId: 1, folderId: 1, folderName: 'SynthHwmAlpha', workId: 403, title: '星穹秘境！', img: 40, vid: 0, bytes: 200 * MiB });
      await seedLocalWork({ creatorId: 1, folderId: 1, folderName: 'SynthHwmAlpha', workId: 404, title: '无印证弱匹配作！', img: 20, vid: 0, bytes: 90 * MiB });
      await seedLocalWork({ creatorId: 1, folderId: 1, folderName: 'SynthHwmAlpha', workId: 405, title: '异常大号作品', img: 50, vid: 0, bytes: 250 * MiB });
      await seedLocalWork({ creatorId: 1, folderId: 1, folderName: 'SynthHwmAlpha', workId: 406, title: '双射冲突本地副本！', img: 60, vid: 0, bytes: 300 * MiB });
      // ZeroMatch local work (does not match any upstream entry)
      await seedLocalWork({ creatorId: 2, folderId: 2, folderName: 'SynthZeroMatch', workId: 501, title: '完全无关的本地作品', img: 25, vid: 0, bytes: 120 * MiB });

      // Legacy Costuan source_work on workId=402 (so Tier 0 confirm discloses coMigrationCount=1)
      db.prepare(
        `INSERT INTO archive_catalog_collections(id, creator_id, source, source_collection_id, title, observed_at, is_active, created_at, updated_at)
         VALUES(90, 1, 'costuan', 'costuan:alpha', 'SynthHwmAlpha Costuan', ?, 1, ?, ?)`
      ).run(now, now, now);
      db.prepare(
        `INSERT INTO archive_catalog_source_works(id, work_id, collection_id, source, source_work_id, source_title, raw_title, is_active, first_seen_at, last_seen_at)
         VALUES(901, 402, 90, 'costuan', 'cs:402', '精确直命中套图', '精确直命中套图', 1, ?, ?)`
      ).run(now, now);

      const service = new UpstreamRadarService(db, { dnsLookupImpl: publicDns });
      service.updateSourceConfig('ecytt', { mirrorDomains: ['upstream-wp.example'], enabled: false });
      const bound = service.commitBatchBindings('ecytt', {
        bindings: [
          { wpPostId: 9901, creatorId: 1, collectionTitle: 'SynthHwmAlpha 写真合集 12套' },
          { wpPostId: 9902, creatorId: 2, collectionTitle: 'SynthZeroMatch 写真合集 2套' },
          { wpPostId: 9903, creatorId: 3, collectionTitle: 'SynthRosterOnly 写真合集 2套' }
        ]
      });
      const [sub1, sub2, sub3] = bound.subscriptionIds as [number, number, number];

      const insertEntry = db.prepare(
        `INSERT INTO upstream_catalog_entries(
           subscription_id, source, entry_key, source_order, source_order_label,
           raw_title, clean_title, media_summary, declared_images, declared_videos, declared_bytes, content_hash, metadata_json
         ) VALUES (?, 'ecytt', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      // Alpha entries:
      // NO.005: pre-existing manually ignored entry (MUST NEVER be restored by HWM restore!)
      insertEntry.run(
        sub1, 'ord:5', 5, 'NO.005', 'NO.005 手工忽略旧作', '手工忽略旧作', '30P', 30, null, 150 * MiB, 'h5',
        JSON.stringify({ ignoredAt: now, ignoredReason: '用户手动跳过' })
      );
      // NO.010 & NO.060: historical netMissing (<= HWM 80)
      insertEntry.run(sub1, 'ord:10', 10, 'NO.010', 'NO.010 早期缺失旧账甲', '早期缺失旧账甲', '35P', 35, null, 180 * MiB, 'h10', '{}');
      insertEntry.run(sub1, 'ord:60', 60, 'NO.060', 'NO.060 中期缺失旧账乙', '中期缺失旧账乙', '42P', 42, null, 210 * MiB, 'h60', '{}');
      // NO.020: confirmed_satisfied -> HWM >= 20
      const ord20Insert = insertEntry.run(sub1, 'ord:20', 20, 'NO.020', 'NO.020 已确认旧作', '已确认旧作', '30P', 30, null, 150 * MiB, 'h20', '{}');
      const ord20EntryId = Number(ord20Insert.lastInsertRowid);
      service.confirmLegacyLocalCoverageBatch(1, {
        source: 'ecytt',
        requestKey: 'seed-confirm-ord20',
        items: [{ entryId: ord20EntryId, localWorkId: 1401 }]
      });
      // NO.050: Tier 0 exact_local (confirmable, with Costuan sibling) -> HWM >= 50
      insertEntry.run(sub1, 'ord:50', 50, 'NO.050', 'NO.050 精确直命中套图', '精确直命中套图', '45P1V', 45, 1, 280 * MiB, 'h50', '{}');
      // NO.080: ambiguous_local single candidate WITH P/V+bytes double corroboration -> raises HWM to 80 & enters highConfidenceManual
      insertEntry.run(sub1, 'ord:80', 80, 'NO.080', 'NO.080 星穹秘境', '星穹秘境', '40P 200MB', 40, null, 200 * MiB, 'h80', '{}');
      // NO.041 & NO.042: two double-corroborated entries mapping to SAME localWorkId (1406) -> conflict filtered out of highConfidenceManual!
      insertEntry.run(sub1, 'ord:41', 41, 'NO.041', 'NO.041 双射冲突本地副本', '双射冲突本地副本', '60P 300MB', 60, null, 300 * MiB, 'h41', '{}');
      insertEntry.run(sub1, 'ord:42', 42, 'NO.042', 'NO.042 双射冲突本地副本 ', '双射冲突本地副本 ', '60P 300MB', 60, null, 300 * MiB, 'h42', '{}');
      // NO.120: ambiguous_local single candidate WITHOUT media/bytes corroboration (120P 900MB vs 20P 90MB) -> MUST NOT raise HWM!
      insertEntry.run(sub1, 'ord:120', 120, 'NO.120', 'NO.120 无印证弱匹配作', '无印证弱匹配作', '120P 900MB', 120, null, 900 * MiB, 'h120', '{}');
      // NO.9999: outlier order (> outlierCap=2000) exact_local -> MUST NOT raise HWM above 80!
      insertEntry.run(sub1, 'ord:9999', 9999, 'NO.9999', 'NO.9999 异常大号作品', '异常大号作品', '50P 250MB', 50, null, 250 * MiB, 'h9999', '{}');
      // NO.085, NO.090, and null-order: true new updates (> HWM 80 or null order)
      insertEntry.run(sub1, 'ord:85', 85, 'NO.085', 'NO.085 真新更套图甲', '真新更套图甲', '55P', 55, null, 260 * MiB, 'h85', '{}');
      insertEntry.run(sub1, 'ord:90', 90, 'NO.090', 'NO.090 真新更套图乙', '真新更套图乙', '65P', 65, null, 310 * MiB, 'h90', '{}');
      insertEntry.run(sub1, 'hash:unord1', null, null, '无编号新更番外', '无编号新更番外', '20P', 20, null, 100 * MiB, 'hu1', '{}');

      // ZeroMatch (owned, 0 matches) entries
      insertEntry.run(sub2, 'ord:1', 1, 'NO.001', 'NO.001 零匹配待补甲', '零匹配待补甲', '30P', 30, null, 150 * MiB, 'z1', '{}');
      insertEntry.run(sub2, 'ord:2', 2, 'NO.002', 'NO.002 零匹配待补乙', '零匹配待补乙', '32P', 32, null, 160 * MiB, 'z2', '{}');

      // RosterOnly (0 local works) entries
      insertEntry.run(sub3, 'ord:1', 1, 'NO.001', 'NO.001 名单观察甲', '名单观察甲', '40P', 40, null, 200 * MiB, 'r1', '{}');
      insertEntry.run(sub3, 'ord:2', 2, 'NO.002', 'NO.002 名单观察乙', '名单观察乙', '40P', 40, null, 200 * MiB, 'r2', '{}');

      // 1. Assert reliableHighWaterMark & overview === detail parity across all 3 creators
      const overview = service.getOverview('ecytt', 0);
      const rec1 = service.getCreatorReconciliation(1, 'ecytt');
      const rec2 = service.getCreatorReconciliation(2, 'ecytt');
      const rec3 = service.getCreatorReconciliation(3, 'ecytt');

      expect(overview.find((o) => o.creatorId === 1)!.counts).toEqual(rec1.counts);
      expect(overview.find((o) => o.creatorId === 2)!.counts).toEqual(rec2.counts);
      expect(overview.find((o) => o.creatorId === 3)!.counts).toEqual(rec3.counts);

      // Alpha HWM MUST be 80 (NO.120 uncorroborated and NO.9999 outlier rejected!)
      expect(rec1.counts.reliableHighWaterMark).toBe(80);
      expect(rec1.counts.netMissing).toBe(5);
      expect(rec1.counts.netMissingHistoricalCount).toBe(2); // NO.010, NO.060
      expect(rec1.counts.netMissingNewCount).toBe(3); // NO.085, NO.090, null-order
      expect(rec1.counts.ignored).toBe(1); // NO.005 manual ignore
      expect(rec1.counts.hwmIgnoredCount).toBe(0);
      // Tier 0 confirmable: NO.050 + NO.9999 = 2 (zero drift!)
      expect(rec1.counts.likelyOwnedConfirmable).toBe(2);

      // ZeroMatch & RosterOnly HWM MUST be null
      expect(rec2.counts.reliableHighWaterMark).toBeNull();
      expect(rec2.counts.netMissingHistoricalCount).toBe(0);
      expect(rec2.counts.netMissingNewCount).toBe(2);
      expect(rec3.counts.reliableHighWaterMark).toBeNull();
      expect(rec3.counts.netMissingHistoricalCount).toBe(0);
      expect(rec3.counts.netMissingNewCount).toBe(2);

      // 2. Assert backlog-preview 3 sections + conflict filtering
      const preview = service.getBacklogPreview('ecytt');
      expect(preview.hwmCleanup.totalHistoricalEntries).toBe(2);
      expect(preview.hwmCleanup.totalPreservedNewEntries).toBe(5); // 3 Alpha + 2 ZeroMatch (RosterOnly excluded)
      expect(preview.hwmCleanup.creatorsCount).toBe(1);
      expect(preview.hwmCleanup.hwmAlreadyIgnoredCount).toBe(0);
      expect(preview.hwmCleanup.creators).toHaveLength(1);
      expect(preview.hwmCleanup.creators[0]).toMatchObject({
        creatorId: 1,
        reliableHighWaterMark: 80,
        historicalCount: 2,
        preservedNewCount: 3
      });
      expect(preview.hwmCleanup.creators[0]!.sampleHistoricalTitles).toHaveLength(2);

      expect(preview.tier0Confirm.creatorsCount).toBe(1);
      expect(preview.tier0Confirm.totalConfirmableEntries).toBe(2);
      expect(preview.tier0Confirm.totalCoMigrationCount).toBe(1);

      // Only NO.080 enters highConfidenceManual (NO.120 uncorroborated excluded; NO.041/NO.042 duplicate localWorkId excluded!)
      expect(preview.highConfidenceManual.creatorsCount).toBe(1);
      expect(preview.highConfidenceManual.totalEntries).toBe(1);
      expect(preview.highConfidenceManual.creators[0]!.entries[0]!.cleanTitle).toBe('星穹秘境');
      expect(preview.highConfidenceManual.creators[0]!.entries[0]!.localWorkId).toBe(1403);

      // 3. Client cutoff clamp below server HWM (cutoff=30 < 80 -> ignores ONLY NO.010)
      const clampLow = service.ignoreHistoricalBacklog('ecytt', {
        creatorIds: [1, 2],
        maxOrderByCreatorId: { '1': 30 }
      });
      expect(clampLow).toEqual({ affectedCreators: 1, ignoredCount: 1, preservedNewCount: 6 });

      // 4. Client cutoff above server HWM (cutoff=999 > 80 -> clamped to 80, ignores ONLY NO.060, preserves NO.085/NO.090/null)
      const clampHigh = service.ignoreHistoricalBacklog('ecytt', {
        maxOrderByCreatorId: { '1': 999 }
      });
      expect(clampHigh).toEqual({ affectedCreators: 1, ignoredCount: 1, preservedNewCount: 5 });

      const afterCleanup = service.getCreatorReconciliation(1, 'ecytt');
      expect(afterCleanup.counts.netMissing).toBe(3);
      expect(afterCleanup.counts.netMissingHistoricalCount).toBe(0);
      expect(afterCleanup.counts.netMissingNewCount).toBe(3);
      expect(afterCleanup.counts.ignored).toBe(3); // NO.005 manual + NO.010 + NO.060 HWM
      expect(afterCleanup.counts.hwmIgnoredCount).toBe(2);
      expect(afterCleanup.counts.likelyOwnedConfirmable).toBe(2); // Tier 0 zero drift!
      expect(service.getOverview('ecytt', 0).find((o) => o.creatorId === 1)!.counts).toEqual(afterCleanup.counts);

      // 5. One-click restore ONLY restores HWM_BACKLOG: entries and preserves manual ignore NO.005!
      const restored = service.restoreHistoricalBacklog('ecytt', {});
      expect(restored).toEqual({ affectedCreators: 1, restoredCount: 2 });

      const afterRestore = service.getCreatorReconciliation(1, 'ecytt');
      expect(afterRestore.counts.netMissing).toBe(5);
      expect(afterRestore.counts.netMissingHistoricalCount).toBe(2);
      expect(afterRestore.counts.ignored).toBe(1);
      expect(afterRestore.counts.hwmIgnoredCount).toBe(0);
      expect(afterRestore.buckets.ignored[0]!.entryKey).toBe('ord:5');
      expect(afterRestore.buckets.ignored[0]!.ignoredReason).toBe('用户手动跳过');

      // 6. Single-creator ignoreBeforeOrder cutoff + reversible restore
      const singleCutoff = service.ignoreEntries(1, { source: 'ecytt', ignoreBeforeOrder: 60 });
      expect(singleCutoff.ignoredCount).toBe(2);
      const afterSingle = service.getCreatorReconciliation(1, 'ecytt');
      expect(afterSingle.counts.netMissing).toBe(3);
      expect(afterSingle.counts.hwmIgnoredCount).toBe(2);
      expect(
        afterSingle.buckets.ignored
          .filter((e) => e.entryKey === 'ord:10' || e.entryKey === 'ord:60')
          .every((e) => e.ignoredReason === 'HWM_BACKLOG:按编号截止忽略历史旧缺口 (<= NO.60)')
      ).toBe(true);

      const restoredSingle = service.restoreHistoricalBacklog('ecytt', { creatorIds: [1] });
      expect(restoredSingle).toEqual({ affectedCreators: 1, restoredCount: 2 });
      expect(service.getCreatorReconciliation(1, 'ecytt').counts.ignored).toBe(1);

      // 7. Reject mutually exclusive ignore modes or non-positive ignoreBeforeOrder
      expect(() =>
        service.ignoreEntries(1, { source: 'ecytt', ignoreBeforeOrder: 0 })
      ).toThrow();
      expect(() =>
        service.ignoreEntries(1, { source: 'ecytt', ignoreBeforeOrder: 50, ignoreAllCurrentNetMissing: true })
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('Phase 2: getSummary().pipeline computes strict mutually exclusive partition (Guardrail 2), handles 0-work/ignored/cancel/deep-copy/missing-000040', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      const now = '2026-12-11T00:00:00.000Z';

      // Creator 1: owned (has local work)
      // Creator 2: roster_only (0 local works)
      db.prepare(
        `INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active)
         VALUES(1, 'SynthOwnedP2', 'synthownedp2', 'fixture', 'p2-1', 1),
               (2, 'SynthRosterP2', 'synthrosterp2', 'fixture', 'p2-2', 1)`
      ).run();
      db.prepare(`INSERT INTO folders(id, slug, name, folder_path, role) VALUES(1, 'synthownedp2', 'SynthOwnedP2', 'SynthOwnedP2', 'normal')`).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
         VALUES(1, 1, 1, 1, 'R:/gallery', 'SynthOwnedP2', 'R:/gallery/SynthOwnedP2', 'SynthOwnedP2', 'matched', ?, 1)`
      ).run(now);
      db.prepare(`INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(101, 1, 'NO.001 已有作品')`).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, relative_path, absolute_path, folder_name, image_count, video_count, match_status, scanned_at, is_active)
         VALUES(1001, 1, 101, 'NO.001 已有作品', 'R:/gallery/SynthOwnedP2/NO.001 已有作品', 'NO.001 已有作品', 10, 0, 'matched', ?, 1)`
      ).run(now);

      const service = new UpstreamRadarService(db, { dnsLookupImpl: publicDns });
      service.updateSourceConfig('ecytt', { mirrorDomains: ['upstream-wp.example'] });
      const bound = service.commitBatchBindings('ecytt', {
        bindings: [
          { wpPostId: 9601, creatorId: 1, collectionTitle: 'SynthOwnedP2 合集' },
          { wpPostId: 9602, creatorId: 2, collectionTitle: 'SynthRosterP2 合集' }
        ]
      });
      const subOwned = bound.subscriptionIds[0]!;
      const subRoster = bound.subscriptionIds[1]!;

      const insertEntry = db.prepare(
        `INSERT INTO upstream_catalog_entries(subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, content_hash, metadata_json)
         VALUES(?, 'ecytt', ?, ?, ?, ?, ?, ?, ?)`
      );
      // Owned creator: 4 netMissing entries + 1 ignored entry
      const eUnscheduled = Number(insertEntry.run(subOwned, 'ord:10', 10, 'NO.010', 'NO.010 未建批新更', '未建批新更', 'p2-h10', '{}').lastInsertRowid);
      const eStaged = Number(insertEntry.run(subOwned, 'ord:11', 11, 'NO.011', 'NO.011 已转存新更', '已转存新更', 'p2-h11', '{}').lastInsertRowid);
      const eFailed = Number(insertEntry.run(subOwned, 'ord:12', 12, 'NO.012', 'NO.012 转存失败新更', '转存失败新更', 'p2-h12', '{}').lastInsertRowid);
      const eUnpacked = Number(insertEntry.run(subOwned, 'ord:13', 13, 'NO.013', 'NO.013 已解包待入库', '已解包待入库', 'p2-h13', '{}').lastInsertRowid);
      const eIgnored = Number(
        insertEntry.run(subOwned, 'ord:14', 14, 'NO.014', 'NO.014 已忽略条目', '已忽略条目', 'p2-h14', JSON.stringify({ ignoredAt: now, ignoredReason: '手动跳过' })).lastInsertRowid
      );
      // Roster-only (0-work) creator: 2 netMissing entries, BOTH scheduled into staging
      const eRoster1 = Number(insertEntry.run(subRoster, 'ord:1', 1, 'NO.001', 'NO.001 名单甲', '名单甲', 'p2-r1', '{}').lastInsertRowid);
      const eRoster2 = Number(insertEntry.run(subRoster, 'ord:2', 2, 'NO.002', 'NO.002 名单乙', '名单乙', 'p2-r2', '{}').lastInsertRowid);
      expect(eUnscheduled).toBeGreaterThan(0);

      // Active staging batch with mixed task statuses + roster_only tasks + ignored entry task
      db.prepare(
        `INSERT INTO upstream_staging_batches(id, cloud_root_path, local_unpack_inbox_root, status, created_at, updated_at)
         VALUES('batch-p2-active', '/cos待入库总汇', 'R:/inbox', 'staging', ?, ?)`
      ).run(now, now);
      const insertTask = db.prepare(
        `INSERT INTO upstream_staging_tasks(batch_id, subscription_id, entry_id, creator_id, source, source_collection_id, source_order, expected_remote_filename, cloud_target_relative_dir, status, created_at, updated_at)
         VALUES('batch-p2-active', ?, ?, ?, 'ecytt', 'post:9601', ?, ?, 'ecytt__Synth', ?, ?, ?)`
      );
      const tStaged = Number(insertTask.run(subOwned, eStaged, 1, 11, '011', 'staged', now, now).lastInsertRowid);
      insertTask.run(subOwned, eFailed, 1, 12, '012', 'failed', now, now);
      const tUnpacked = Number(insertTask.run(subOwned, eUnpacked, 1, 13, '013', 'unpacked', now, now).lastInsertRowid);
      // Task pointing at ignored owned entry + 2 tasks for 0-work roster_only creator (must NOT make unscheduledOwnedNetMissing negative or double-subtract!)
      insertTask.run(subOwned, eIgnored, 1, 14, '014', 'pending', now, now);
      insertTask.run(subRoster, eRoster1, 2, 1, '001', 'pending', now, now);
      insertTask.run(subRoster, eRoster2, 2, 2, '002', 'claimed', now, now);
      expect(tStaged).toBeGreaterThan(0);

      // Unpack jobs: 1 staging-linked 'unpacked' + 1 manual direct-drop 'unpacked' + 1 ingested with recycle 'failed'
      const insertJob = db.prepare(
        `INSERT INTO upstream_unpack_jobs(staging_task_id, subscription_id, entry_id, creator_id, source, source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256, waiting_parent_name, waiting_work_dir_name, status, cleanup_status, created_at, updated_at)
         VALUES(?, ?, ?, 1, 'ecytt', ?, ?, 1024, 1700000000000, 'sha-synth', 'SynthOwnedP2', ?, ?, ?, ?, ?)`
      );
      insertJob.run(tUnpacked, subOwned, eUnpacked, 'R:/inbox/013.7z', '013.7z', 'NO.013 已解包待入库', 'unpacked', 'not_ready', now, now);
      insertJob.run(null, null, null, 'R:/inbox/manual-extra.7z', 'manual-extra.7z', '手工直放新套', 'unpacked', 'not_ready', now, now);
      insertJob.run(null, null, null, 'R:/inbox/old-ingested.7z', 'old-ingested.7z', '历史已入库套', 'ingested', 'failed', now, now);

      const summary = service.getSummary();
      expect(summary.actionableBadgeCount).toBe(4); // all 4 owned netMissing (backward-compatible)
      expect(summary.pipeline).toEqual({
        // Strictly only eUnscheduled (eStaged, eFailed, eUnpacked excluded; eIgnored & eRoster1/2 do NOT over-subtract!)
        unscheduledOwnedNetMissing: 1,
        // staged + failed + pending(ignored) + pending(roster1) + claimed(roster2) = 5 (unpacked excluded!)
        stagingInFlightCount: 5,
        stagingFailedCount: 1,
        recycleFailedCount: 1,
        // 1 staging unpacked + 1 manual unpacked = 2
        unpackedReadyCount: 2
      });

      // Cache deep-copy protection: caller mutating returned pipeline must NOT pollute cached snapshot
      summary.pipeline!.unscheduledOwnedNetMissing = 999;
      summary.pipeline!.unpackedReadyCount = 888;
      const cached = service.getSummary();
      expect(cached.pipeline).toEqual({
        unscheduledOwnedNetMissing: 1,
        stagingInFlightCount: 5,
        stagingFailedCount: 1,
        recycleFailedCount: 1,
        unpackedReadyCount: 2
      });

      // Cancelling the batch returns scheduled staging-only entries back to Tab 1, while eUnpacked still has an
      // active 'unpacked' job in waitingRoot (Tab 3) so R78-08 prevents double-counting it in Tab 1 + Tab 3!
      db.prepare(`UPDATE upstream_staging_batches SET status = 'cancelled', updated_at = ? WHERE id = 'batch-p2-active'`).run(now);
      db.prepare(`UPDATE upstream_staging_tasks SET status = 'cancelled', updated_at = ? WHERE batch_id = 'batch-p2-active'`).run(now);
      invalidateUpstreamRadarCache();

      const afterCancel = service.getSummary();
      expect(afterCancel.pipeline).toEqual({
        unscheduledOwnedNetMissing: 3,
        stagingInFlightCount: 0,
        stagingFailedCount: 0,
        recycleFailedCount: 1,
        unpackedReadyCount: 2
      });

      // Once eUnpacked's unpack job is also cancelled/dismissed, all 4 owned entries return to Tab 1.
      db.prepare(`UPDATE upstream_unpack_jobs SET status = 'cancelled', updated_at = ? WHERE entry_id = ?`).run(now, eUnpacked);
      invalidateUpstreamRadarCache();

      const afterUnpackCancel = service.getSummary();
      expect(afterUnpackCancel.pipeline).toEqual({
        unscheduledOwnedNetMissing: 4,
        stagingInFlightCount: 0,
        stagingFailedCount: 0,
        recycleFailedCount: 1,
        unpackedReadyCount: 1
      });

      // Minimal DB compatibility: gracefully works even when 000040 staging/unpack tables do not exist
      db.exec('DROP TABLE upstream_unpack_jobs; DROP TABLE upstream_staging_tasks; DROP TABLE upstream_staging_batches;');
      invalidateUpstreamRadarCache();
      const withoutTables = service.getSummary();
      expect(withoutTables.pipeline).toEqual({
        unscheduledOwnedNetMissing: 4,
        stagingInFlightCount: 0,
        stagingFailedCount: 0,
        recycleFailedCount: 0,
        unpackedReadyCount: 0
      });
    } finally {
      db.close();
    }
  });

  it('Phase 3: isUpstreamMissingPlaceholder detects zero-media placeholder titles without false positives and auto-recovers upon re-upload', () => {
    expect(
      isUpstreamMissingPlaceholder({
        cleanTitle: '已删除后续补',
        mediaSummary: null,
        declaredImages: null,
        declaredVideos: null,
        declaredBytes: null
      })
    ).toBe(true);
    expect(
      isUpstreamMissingPlaceholder({
        cleanTitle: '暂缺待补档',
        mediaSummary: '   ',
        declaredImages: 0,
        declaredVideos: 0,
        declaredBytes: 0
      })
    ).toBe(true);
    expect(
      isUpstreamMissingPlaceholder({
        cleanTitle: '资源失效 链接失效',
        mediaSummary: null
      })
    ).toBe(true);

    // Must NOT mark as placeholder when ANY media metadata is present (zero false positives + auto-recovery!)
    expect(
      isUpstreamMissingPlaceholder({
        cleanTitle: '补档中 完整版',
        mediaSummary: '40P 300MB',
        declaredImages: 40,
        declaredVideos: null,
        declaredBytes: 314572800
      })
    ).toBe(false);
    expect(
      isUpstreamMissingPlaceholder({
        cleanTitle: '已失效旧标题',
        mediaSummary: null,
        declaredImages: 12,
        declaredVideos: null,
        declaredBytes: null
      })
    ).toBe(false);
    expect(
      isUpstreamMissingPlaceholder({
        cleanTitle: '已删除',
        mediaSummary: null,
        declaredVideos: 1
      })
    ).toBe(false);
    expect(
      isUpstreamMissingPlaceholder({
        cleanTitle: '待补充',
        mediaSummary: null,
        declaredBytes: 1024
      })
    ).toBe(false);
    // Normal title with empty media must NOT be treated as placeholder
    expect(
      isUpstreamMissingPlaceholder({
        cleanTitle: '夏日海边制服写真',
        mediaSummary: null,
        declaredImages: null,
        declaredVideos: null,
        declaredBytes: null
      })
    ).toBe(false);
  });

  it('Phase 3: getPendingFeed enforces 1x cold reconciliation with overview cache backfill, Guardrail 2 parity, filters, and placeholder auto-recovery', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    try {
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const recentGmt = new Date(nowMs - 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19);
      const oldGmt = new Date(nowMs - 20 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19);

      const service = new UpstreamRadarService(db, {
        dnsLookupImpl: async () => [{ address: '93.184.216.34', family: 4 }]
      });
      service.updateSourceConfig('ecytt', { mirrorDomains: ['upstream-wp.example'], enabled: true });

      // 3 synthetic creators:
      // #1 Owned recent with reliable HWM = 20 (NO.020 matched locally) -> has historical(15), true new(21), in-flight failed(22), placeholder(23)
      // #2 Owned old unbaselined (reliable HWM = null) -> has 2 unscheduled entries
      // #3 Roster-only (0 local works) -> MUST be excluded from pending-feed
      db.prepare(
        `INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active)
         VALUES
           (1, 'SynthRecentCreator', 'synthrecentcreator', 'fixture', 'p3-1', 1),
           (2, 'SynthOldCreator', 'syntholdcreator', 'fixture', 'p3-2', 1),
           (3, 'SynthRosterZero', 'synthrosterzero', 'fixture', 'p3-3', 1)`
      ).run();

      db.prepare(
        `INSERT INTO folders(id, slug, name, folder_path, role)
         VALUES
           (1, 'synthrecentcreator', 'SynthRecentCreator', 'SynthRecentCreator', 'normal'),
           (2, 'syntholdcreator', 'SynthOldCreator', 'SynthOldCreator', 'normal')`
      ).run();
      db.prepare(
        `INSERT INTO posts(id, folder_id, source_path, sort_timestamp, is_deleted, is_trashed)
         VALUES(100, 1, 'SynthRecentCreator/NO.020 基准作品', 1000, 0, 0)`
      ).run();
      db.prepare(
        `INSERT INTO images(id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path, is_deleted, is_trashed)
         VALUES(1000, 1, '001.jpg', '.jpg', 'SynthRecentCreator/NO.020 基准作品/001.jpg', 'R:/gallery/SynthRecentCreator/NO.020 基准作品/001.jpg', 1024, 10, 10, 'image/jpeg', 'fp-p3-20', 1, ?, 1, 't', 'p', 0, 0)`
      ).run(now);
      db.prepare(`INSERT INTO post_items(post_id, image_id, position) VALUES(100, 1000, 1)`).run();

      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
         VALUES
           (1, 1, 1, 1, 'R:/gallery', 'SynthRecentCreator', 'R:/gallery/SynthRecentCreator', 'SynthRecentCreator', 'matched', ?, 1),
           (2, 1, 2, 2, 'R:/gallery', 'SynthOldCreator', 'R:/gallery/SynthOldCreator', 'SynthOldCreator', 'matched', ?, 1)`
      ).run(now, now);

      // Local works for creator 1 (matching NO.020 with live media -> reliableHighWaterMark = 20) and creator 2 (unmatched -> unbaselined)
      db.prepare(
        `INSERT INTO archive_catalog_works(id, creator_id, display_title)
         VALUES
           (101, 1, 'NO.020 基准作品'),
           (102, 2, '本地无编号旧作')`
      ).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, image_count, video_count, total_bytes, match_status, scanned_at, is_active)
         VALUES
           (201, 1, 101, 100, 'NO.020 基准作品', 'R:/gallery/SynthRecentCreator/NO.020 基准作品', 'NO.020 基准作品', 30, 0, 104857600, 'matched', ?, 1),
           (202, 2, 102, NULL, '本地无编号旧作', 'R:/gallery/SynthOldCreator/本地无编号旧作', '本地无编号旧作', 20, 0, 52428800, 'matched', ?, 1)`
      ).run(now, now);

      const bound = service.commitBatchBindings('ecytt', {
        bindings: [
          { wpPostId: 9701, creatorId: 1, collectionTitle: 'SynthRecentCreator 合集' },
          { wpPostId: 9702, creatorId: 2, collectionTitle: 'SynthOldCreator 合集' },
          { wpPostId: 9703, creatorId: 3, collectionTitle: 'SynthRosterZero 合集' }
        ]
      });
      const [sub1, sub2, sub3] = bound.subscriptionIds as [number, number, number];
      db.prepare(`UPDATE upstream_subscriptions SET last_modified_gmt = ?, last_update_note = ? WHERE id = ?`).run(
        recentGmt,
        '近期更新',
        sub1
      );
      db.prepare(`UPDATE upstream_subscriptions SET last_modified_gmt = ?, last_update_note = ? WHERE id = ?`).run(
        oldGmt,
        '旧期更新',
        sub2
      );
      db.prepare(`UPDATE upstream_subscriptions SET last_modified_gmt = ?, last_update_note = ? WHERE id = ?`).run(
        recentGmt,
        '名单更新',
        sub3
      );

      const insertEntry = db.prepare(
        `INSERT INTO upstream_catalog_entries(subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, media_summary, declared_images, declared_videos, declared_bytes, content_hash, first_seen_at, last_seen_at, is_active)
         VALUES(?, 'ecytt', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
      );
      // Creator 1 entries:
      insertEntry.run(sub1, 'ord:20', 20, 'NO.020', 'NO.020 基准作品 [30P 100MB]', '基准作品', '30P 100MB', 30, 0, 104857600, 'h20', now, now);
      const eHist = Number(
        insertEntry.run(sub1, 'ord:15', 15, 'NO.015', 'NO.015 历史旧作 [25P 80MB]', '历史旧作', '25P 80MB', 25, 0, 83886080, 'h15', now, now).lastInsertRowid
      );
      const eTrueNew = Number(
        insertEntry.run(sub1, 'ord:21', 21, 'NO.021', 'NO.021 真新更含视频 [40P1V 300MB]', '真新更含视频', '40P1V 300MB', 40, 1, 314572800, 'h21', now, now).lastInsertRowid
      );
      const eFailedInFlight = Number(
        insertEntry.run(sub1, 'ord:22', 22, 'NO.022', 'NO.022 失败在途作 [35P 200MB]', '失败在途作', '35P 200MB', 35, 0, 209715200, 'h22', now, now).lastInsertRowid
      );
      const ePlaceholder = Number(
        insertEntry.run(sub1, 'ord:23', 23, 'NO.023', 'NO.023 已删除后续补', '已删除后续补', null, null, null, null, 'h23', now, now).lastInsertRowid
      );
      // Creator 2 entries (old, unbaselined):
      insertEntry.run(sub2, 'ord:1', 1, 'NO.001', 'NO.001 旧博主第一套 [20P 100MB]', '旧博主第一套', '20P 100MB', 20, 0, 104857600, 'h201', now, now);
      insertEntry.run(sub2, 'ord:2', 2, 'NO.002', 'NO.002 旧博主第二套 [22P 110MB]', '旧博主第二套', '22P 110MB', 22, 0, 115343360, 'h202', now, now);
      // Creator 3 (roster-only):
      insertEntry.run(sub3, 'ord:1', 1, 'NO.001', 'NO.001 名单新套 [15P 50MB]', '名单新套', '15P 50MB', 15, 0, 52428800, 'h301', now, now);

      // Put eFailedInFlight into an active non-cancelled staging batch with status='failed'
      db.prepare(
        `INSERT INTO upstream_staging_batches(id, cloud_root_path, local_unpack_inbox_root, status, created_at, updated_at)
         VALUES('batch-p3-feed', '/cos待入库总汇', 'R:/inbox', 'staging', ?, ?)`
      ).run(now, now);
      db.prepare(
        `INSERT INTO upstream_staging_tasks(batch_id, subscription_id, entry_id, creator_id, source, source_collection_id, source_order, expected_remote_filename, cloud_target_relative_dir, status, last_error, created_at, updated_at)
         VALUES('batch-p3-feed', ?, ?, 1, 'ecytt', 'post:9701', 22, '022', 'batch-p3-feed/ecytt__SynthRecentCreator', 'failed', 'REMOTE_FILE_NOT_FOUND: 022', ?, ?)`
      ).run(sub1, eFailedInFlight, now, now);

      invalidateUpstreamRadarCache();
      const reconcileSpy = vi.spyOn(
        service as unknown as { reconcileSubscriptionsBatch: (...args: unknown[]) => unknown },
        'reconcileSubscriptionsBatch'
      );

      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
      const started = Date.now();
      try {
        const first = service.getPendingFeed();
        const counts = service.getSummary();
        clock.mockReturnValue(started + 59_999);
        expect(service.getPendingFeed()).toEqual(first);
        expect(service.getOverview()).toHaveLength(3);
        expect(service.getSummary()).toEqual(counts);
        expect(reconcileSpy).toHaveBeenCalledTimes(1);
        clock.mockReturnValue(started + 60_000);
        expect(service.getPendingFeed()).toEqual(first);
        expect(reconcileSpy).toHaveBeenCalledTimes(2);
        // No explicit invalidator here. SQLite's own change marker must break the fresh cache.
        db.prepare("UPDATE upstream_catalog_entries SET clean_title='新标题' WHERE id=?").run(eTrueNew);
        expect(service.getPendingFeed().creators[0]!.entries.find(e => e.entryId === eTrueNew)?.cleanTitle).toBe('新标题');
        expect(reconcileSpy).toHaveBeenCalledTimes(3);
        invalidateGalleryStatisticsCache();
        service.getPendingFeed();
        expect(reconcileSpy).toHaveBeenCalledTimes(4);
        db.exec('BEGIN');
        try {
          service.getPendingFeed();
          service.getPendingFeed();
          expect(reconcileSpy).toHaveBeenCalledTimes(6);
        } finally { db.exec('ROLLBACK'); }
      } finally {
        clock.mockRestore();
        invalidateUpstreamRadarCache();
        reconcileSpy.mockClear();
      }

      // 1. Cold call to getPendingFeed() runs reconcileSubscriptionsBatch EXACTLY ONCE and backfills overviewBySource!
      const feed = service.getPendingFeed();
      expect(reconcileSpy).toHaveBeenCalledTimes(1);

      // 2. Subsequent getOverview(), getSummary(), and filtered getPendingFeed() MUST hit cache with 0 extra reconciliations!
      const overview = service.getOverview();
      expect(overview.length).toBe(3);
      const summary = service.getSummary();
      expect(reconcileSpy).toHaveBeenCalledTimes(1);

      // Guardrail 2 parity: pending-feed totalEntries (excludeInFlight=true) === summary.pipeline.unscheduledOwnedNetMissing
      expect(feed.totalEntries).toBe(summary.pipeline!.unscheduledOwnedNetMissing);
      expect(feed.totalCreators).toBe(2); // roster-only creator #3 excluded
      expect(feed.creators.map((c) => c.creatorId)).toEqual([1, 2]); // ordered by lastModifiedGmt DESC
      expect(feed.totalEntries).toBe(5); // Creator 1: eTrueNew + ePlaceholder + eHist (3) + Creator 2: 2
      expect(feed.totalNewEntries).toBe(4); // eTrueNew + ePlaceholder + Creator 2's 2
      expect(feed.totalPlaceholderEntries).toBe(1);
      expect(feed.inFlightExcludedCount).toBe(1);

      const g1 = feed.creators[0]!;
      expect(g1.reliableHighWaterMark).toBe(20);
      expect(g1.isUnbaselined).toBe(false);
      expect(g1.totalNetMissing).toBe(4);
      expect(g1.unscheduledNetMissing).toBe(3);
      expect(g1.entries.map((e) => e.entryId)).toEqual([ePlaceholder, eTrueNew, eHist]);
      expect(g1.entries.find((e) => e.entryId === ePlaceholder)?.isUpstreamPlaceholder).toBe(true);
      expect(g1.entries.find((e) => e.entryId === eTrueNew)?.isUpstreamPlaceholder).toBe(false);
      expect(g1.entries.find((e) => e.entryId === eHist)?.isHistorical).toBe(true);

      const g2 = feed.creators[1]!;
      expect(g2.reliableHighWaterMark).toBeNull();
      expect(g2.isUnbaselined).toBe(true);

      // 3. Hot filter toggles (onlyNew / recentDays / excludeInFlight=false) stay at 0 extra reconciliations
      const onlyNewFeed = service.getPendingFeed({ onlyNew: true });
      expect(onlyNewFeed.totalEntries).toBe(4);
      expect(onlyNewFeed.creators[0]!.entries.some((e) => e.entryId === eHist)).toBe(false);

      const recent7dFeed = service.getPendingFeed({ recentDays: 7 });
      expect(recent7dFeed.totalCreators).toBe(1);
      expect(recent7dFeed.creators[0]!.creatorId).toBe(1);

      const includeInFlightFeed = service.getPendingFeed({ excludeInFlight: false });
      expect(includeInFlightFeed.totalEntries).toBe(6);
      const failedItem = includeInFlightFeed.creators[0]!.entries.find((e) => e.entryId === eFailedInFlight);
      expect(failedItem?.stagingStatus).toBe('failed');
      expect(failedItem?.stagingBatchId).toBe('batch-p3-feed');
      expect(reconcileSpy).toHaveBeenCalledTimes(1);

      // 4. Single-creator reconciliation also attaches isUpstreamPlaceholder & auto-recovers when upstream updates media/title!
      const singleRec = service.getCreatorReconciliation(1, 'ecytt');
      expect(singleRec.buckets.netMissing.find((e) => e.entryId === ePlaceholder)?.isUpstreamPlaceholder).toBe(true);
      expect(singleRec.buckets.ignored).toHaveLength(0); // NEVER auto-ignored!

      // Simulate upstream re-uploading NO.023 with real title and media metadata -> placeholder clears automatically!
      db.prepare(
        `UPDATE upstream_catalog_entries
         SET raw_title = 'NO.023 补档完成夏日写真 [50P 380MB]',
             clean_title = '补档完成夏日写真',
             media_summary = '50P 380MB',
             declared_images = 50,
             declared_bytes = 398458880
         WHERE id = ?`
      ).run(ePlaceholder);
      invalidateUpstreamRadarCache();

      const recoveredFeed = service.getPendingFeed();
      expect(recoveredFeed.totalPlaceholderEntries).toBe(0);
      expect(recoveredFeed.creators[0]!.entries.find((e) => e.entryId === ePlaceholder)?.isUpstreamPlaceholder).toBe(false);

      // 5. Missing-table compatibility guard
      db.exec('DROP TABLE upstream_subscriptions;');
      invalidateUpstreamRadarCache();
      expect(service.getPendingFeed()).toEqual({
        creators: [],
        totalCreators: 0,
        totalEntries: 0,
        totalNewEntries: 0,
        totalPlaceholderEntries: 0,
        inFlightExcludedCount: 0
      });
    } finally {
      db.close();
    }
  });

  function seedPendingRadar(db: DatabaseSync) {
    db.exec(schemaSql);
    const service = new UpstreamRadarService(db, { dnsLookupImpl: publicDns });
    service.updateSourceConfig('ecytt', { mirrorDomains: ['upstream-wp.example'], enabled: true });
    db.exec(`INSERT INTO archive_catalog_creators(id,canonical_name,normalized_name,seed_source,seed_source_creator_id)
               VALUES(1,'Synth','synth','fixture','one');
             INSERT INTO archive_catalog_local_creator_folders(id,creator_id,root_path,relative_path,absolute_path,folder_name,match_status,scanned_at)
               VALUES(1,1,'/fixture','Synth','/fixture/Synth','Synth','matched','now');
             INSERT INTO archive_catalog_works(id,creator_id,display_title) VALUES(1,1,'Existing');
             INSERT INTO archive_catalog_local_works(local_creator_folder_id,work_id,relative_path,absolute_path,folder_name,image_count,match_status,scanned_at)
               VALUES(1,1,'Existing','/fixture/Synth/Existing','Existing',1,'matched','now')`);
    const [sub] = service.commitBatchBindings('ecytt', {
      bindings: [{ wpPostId: 9101, creatorId: 1, collectionTitle: 'Synth' }]
    }).subscriptionIds;
    db.prepare(`INSERT INTO upstream_catalog_entries(subscription_id,source,entry_key,source_order,raw_title,clean_title,content_hash)
                VALUES(?,'ecytt','ord:1',1,'New set','New set','new')`).run(sub!);
    return { service, subscriptionId: sub! };
  }

  it('keeps the upstream volume label separate from a reused local title and preserves subscription order', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const { service, subscriptionId } = seedPendingRadar(db);
      db.exec(`UPDATE upstream_catalog_entries SET clean_title='Existing', raw_title='Existing', source_order_label='VOL.01';
               INSERT INTO folders(id,slug,name,folder_path,role) VALUES(1,'synth','Synth','Synth','normal');
               INSERT INTO posts(id,folder_id,source_path,sort_timestamp) VALUES(1,1,'Synth/Existing',1);
               INSERT INTO images(id,folder_id,filename,extension,relative_path,absolute_path,file_size,width,height,
                 mime_type,checksum_or_fingerprint,mtime_ms,first_seen_at,sort_timestamp,thumbnail_path,preview_path)
                 VALUES(1,1,'1.jpg','.jpg','Synth/Existing/1.jpg','/fixture/Synth/Existing/1.jpg',10,10,10,
                   'image/jpeg','fp',1,'now',1,'t','p');
               INSERT INTO post_items(post_id,image_id,position) VALUES(1,1,1);
               UPDATE archive_catalog_local_creator_folders SET gallery_folder_id=1;
               UPDATE archive_catalog_local_works SET post_id=1;
               INSERT INTO archive_catalog_creators(id,canonical_name,normalized_name,seed_source,seed_source_creator_id)
                 VALUES(2,'Other','other','fixture','two');
               INSERT INTO upstream_sources(source,adapter_kind,display_name,enabled,mirror_domains_json,active_domain,
                 category_slugs_json,excluded_category_ids_json,created_at,updated_at)
                 VALUES('costuan','wordpress-zibll','Site B',1,'["other.example"]','other.example','[]','[]','now','now');
               INSERT INTO upstream_subscriptions(id,source,creator_id,source_collection_id,wp_post_id,
                 collection_title,is_active,created_at,updated_at)
                 VALUES(22,'ecytt',2,'post:9102',9102,'Other',1,'now','now'),
                       (33,'costuan',1,'post:9103',9103,'Synth',1,'now','now');
               INSERT INTO upstream_catalog_entries(subscription_id,source,entry_key,source_order,source_order_label,
                 raw_title,clean_title,content_hash)
                 VALUES(33,'costuan','ord:2',2,'VOL.02','Existing','Existing','two')`);
      const ids = [subscriptionId, 22, 33];
      const results = service.getSubscriptionsReconciliationBatch(ids);
      expect([...results.keys()]).toEqual(ids);
      expect(results.get(subscriptionId)?.buckets.likelyOwnedUnaccepted[0]).toMatchObject({
        subKind: 'local_exact_match',
        canOneClickConfirm: true
      });
      expect(results.get(33)?.counts.likelyOwnedConfirmable).toBe(0);
      expect(results.get(33)?.buckets.likelyOwnedUnaccepted.some((e) => e.subKind === 'local_exact_match')).toBe(false);
      const overview = service.getOverview();
      expect(overview.map((row) => row.subscriptionId)).toEqual([subscriptionId, 33, 22]);
      for (const row of overview) expect(row.counts).toEqual(results.get(row.subscriptionId)?.counts);
    } finally {
      db.close();
    }
  });

  it('keeps pending entries for an owned subscription even when the only Work is in trash', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const { service } = seedPendingRadar(db);
      // A legacy snapshot can retain an active local row after the Work was trashed.
      db.exec(`INSERT INTO removal_operations(operation_id,kind,target_id,mode,state,payload_json,created_at,updated_at)
                 VALUES('fixture-trash','work',1,'trash','completed','{}','now','now');
               INSERT INTO work_removals(work_id,state,operation_id,snapshot_json,created_at)
                 VALUES(1,'trashed','fixture-trash','{}','now')`);
      const feed = service.getPendingFeed();
      expect(service.getOverview()[0]).toMatchObject({ localWorkCount: 1, counts: { netMissing: 1 } });
      expect(feed.totalEntries).toBe(1);
    } finally {
      db.close();
    }
  });

  it('counts active same-order siblings outside the feed and keeps stored flags in the full detail', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const { service, subscriptionId } = seedPendingRadar(db);
      db.prepare(`INSERT INTO upstream_catalog_entries(subscription_id,source,entry_key,source_order,raw_title,clean_title,
                   content_hash,metadata_json,order_collision)
                   VALUES(?,'ecytt','ord:1#other',1,'Ignored','Ignored','ignored','{"ignoredAt":"now"}',0),
                         (?,'ecytt','ord:2',2,'Unique','Unique','unique','{}',1)`).run(subscriptionId, subscriptionId);
      const feed = service.getPendingFeed();
      expect(feed.totalEntries).toBe(2);
      const entries = feed.creators[0]!.entries;
      const first = entries.find((e) => e.sourceOrder === 1)!;
      expect(first.orderCollision).toBe(true);
      expect(entries.find((e) => e.sourceOrder === 2)).not.toHaveProperty('orderCollision');
      const detail = service.getCreatorReconciliation(1, 'ecytt');
      expect(detail.buckets.ignored).toHaveLength(1);
      expect(detail.buckets.netMissing.find((e) => e.sourceOrder === 2)?.orderCollision).toBe(true);

      first.cleanTitle = 'Changed by caller';
      expect(service.getPendingFeed().creators[0]!.entries.find((e) => e.sourceOrder === 1)?.cleanTitle).toBe('New set');
      db.exec("UPDATE upstream_catalog_entries SET is_active=0 WHERE entry_key='ord:1#other'");
      expect(service.getPendingFeed().creators[0]!.entries.find((e) => e.sourceOrder === 1)).not.toHaveProperty('orderCollision');
    } finally {
      db.close();
    }
  });

  it('expires the projected feed with its overview and isolates rolled-back changes', () => {
    const db = new DatabaseSync(':memory:');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    try {
      const { service } = seedPendingRadar(db);
      const reconcile = vi.spyOn(
        service as unknown as { reconcileSubscriptionsBatch: (...args: unknown[]) => unknown },
        'reconcileSubscriptionsBatch'
      );
      const overview = service.getOverview(undefined, 100);
      overview[0]!.counts.netMissing = 999;
      clock.mockReturnValue(1_800_000_000_099);
      expect(service.getSummary().totalNetMissing).toBe(1);
      expect(service.getPendingFeed().totalEntries).toBe(1);
      expect(service.getOverview()[0]!.counts.netMissing).toBe(1);
      expect(reconcile).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(1_800_000_000_100);
      expect(service.getPendingFeed().totalEntries).toBe(1);
      expect(reconcile).toHaveBeenCalledTimes(2);

      db.exec('BEGIN; UPDATE upstream_catalog_entries SET is_active=0');
      expect(service.getPendingFeed().totalEntries).toBe(0);
      expect(service.getSummary().totalNetMissing).toBe(0);
      db.exec('ROLLBACK');
      expect(service.getPendingFeed().totalEntries).toBe(1);
      expect(service.getSummary().totalNetMissing).toBe(1);
    } finally {
      clock.mockRestore();
      db.close();
    }
  });

  it('agrees on roster-only cross-site placeholders with and without a cached feed', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      const service = new UpstreamRadarService(db, { dnsLookupImpl: publicDns });
      service.updateSourceConfig('ecytt', { mirrorDomains: ['upstream-wp.example'], enabled: true });
      db.exec(`INSERT INTO archive_catalog_creators(id,canonical_name,normalized_name,seed_source,seed_source_creator_id)
                 VALUES(1,'Synth','synth','fixture','one');
               INSERT INTO upstream_sources(source,adapter_kind,display_name,enabled,mirror_domains_json,active_domain,
                 category_slugs_json,excluded_category_ids_json,created_at,updated_at)
                 VALUES('costuan','wordpress-zibll','Site B',1,'["other.example"]','other.example','[]','[]','now','now')`);
      for (const source of ['ecytt', 'costuan']) {
        const sub = db.prepare(`INSERT INTO upstream_subscriptions(source,creator_id,source_collection_id,wp_post_id,
                     collection_title,is_active,created_at,updated_at)
                     VALUES(?,1,'post:9101',9101,'Synth',1,'now','now')`).run(source).lastInsertRowid;
        db.prepare(`INSERT INTO upstream_catalog_entries(subscription_id,source,entry_key,source_order,raw_title,clean_title,content_hash)
                     VALUES(?,?,'ord:1',1,'夏日温泉 待补档 [12P]','夏日温泉 待补档 [12P]','media'),
                           (?,?,'ord:2',2,'冬日温泉 待补档','冬日温泉 待补档','empty')`).run(sub, source, sub, source);
      }
      // The media-bearing pair is one cross-site set. The two true placeholders stay separate.
      expect(service.getPendingFeed().totalEntries).toBe(0);
      expect(service.getSummary().rosterOnlyNetMissing).toBe(3);
      expect(service.getSummary(0).rosterOnlyNetMissing).toBe(3);
    } finally {
      db.close();
    }
  });

  // Force the elapsed-time checkpoints without a slow fixture or wall-clock assertions.
  function forceReadSlices() {
    let tick = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (tick += 20));
  }

  it('shares cold reads across callers and replaces an in-flight generation on a manual reread', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const { service } = seedPendingRadar(db);
      const other = new UpstreamRadarService(db);
      const load = vi.spyOn(service as unknown as { loadRadarInputs(): unknown }, 'loadRadarInputs');
      forceReadSlices();
      const first = service.prepareRadarRead();
      const joined = other.prepareRadarRead();
      const filtered = other.prepareRadarRead({ source: 'ecytt' });
      const refreshed = service.prepareRadarRead({ source: 'ecytt', refresh: true });
      await UpstreamRadarService.waitForIdle();
      expect(await Promise.all([first, joined, filtered, refreshed])).toEqual([true, true, true, true]);
      expect(load).toHaveBeenCalledTimes(2);
      expect(service.getOverview()[0]?.counts.netMissing).toBe(1);
      expect(service.getPendingFeed({ source: 'ecytt' }).totalEntries).toBe(1);
      expect(service.getSummary().totalNetMissing).toBe(1);
      expect(load).toHaveBeenCalledTimes(2);
      await expect(service.prepareRadarRead({ source: 'unknown', refresh: true })).rejects.toMatchObject({ status: 404, code: 'UNSUPPORTED_SOURCE' });
      expect(await service.prepareRadarRead()).toBe(true);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      db.close();
    }
  });

  it('holds no cursor when yielding and discards partial reads after another connection commits', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-radar-slices-'));
    tempRoots.push(root);
    const file = path.join(root, 'isolated.sqlite');
    const db = new DatabaseSync(file);
    const writer = new DatabaseSync(file);
    try {
      const { service } = seedPendingRadar(db);
      forceReadSlices();
      const first = service.prepareRadarRead();
      writer.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE; UPDATE upstream_catalog_entries SET is_active=0; COMMIT');
      expect(await first).toBe(true);
      expect(service.getPendingFeed().totalEntries).toBe(0);
      expect(service.getOverview()[0]?.counts.totalActiveEntries).toBe(0);
      expect(service.getSummary().totalNetMissing).toBe(0);
      const next = service.prepareRadarRead({ refresh: true });
      db.exec('BEGIN; UPDATE upstream_catalog_entries SET is_active=1');
      expect(await service.prepareRadarRead()).toBe(false);
      db.exec('ROLLBACK');
      expect(await next).toBe(true);
      expect(service.getPendingFeed().totalEntries).toBe(0);
      db.exec('UPDATE upstream_catalog_entries SET is_active=1');
      expect(await service.prepareRadarRead()).toBe(true);
      expect(service.getPendingFeed().totalEntries).toBe(1);
    } finally {
      writer.close();
      db.close();
    }
  });

  it('never caches read failures or resumes against a closed connection', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const { service } = seedPendingRadar(db);
      forceReadSlices();
      vi.spyOn(service as unknown as { buildOverviewPayload(): unknown }, 'buildOverviewPayload')
        .mockImplementationOnce(() => { throw new Error('synthetic read failure'); });
      await expect(service.prepareRadarRead()).rejects.toThrow('synthetic read failure');
      expect(await service.prepareRadarRead()).toBe(true);
      const interrupted = service.prepareRadarRead({ refresh: true });
      db.close();
      await expect(interrupted).rejects.toMatchObject({ status: 503, code: 'DATABASE_UNAVAILABLE' });
    } finally {
      if (db.isOpen) db.close();
    }
  });

  it('waits for a replacement cold read if a write lands after draining has begun', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const { service } = seedPendingRadar(db);
      forceReadSlices();
      const built = vi.spyOn(service as unknown as { buildOverviewPayload(): unknown }, 'buildOverviewPayload');
      const first = service.prepareRadarRead();
      const idle = UpstreamRadarService.waitForIdle();
      db.exec('UPDATE upstream_catalog_entries SET is_active=0');
      await idle;
      const completedAtIdle = built.mock.calls.length;
      await first;
      expect(completedAtIdle).toBe(1);
      expect(service.getPendingFeed().totalEntries).toBe(0);
    } finally {
      db.close();
    }
  });

  it('does not rebuild a cold feed just to serve a younger, still valid summary', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const { service } = seedPendingRadar(db);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
      service.getPendingFeed();
      clock.mockReturnValue(51_000);
      expect(service.getSummary().totalNetMissing).toBe(1);
      const build = vi.spyOn(service as unknown as { buildOverviewPayload(): unknown }, 'buildOverviewPayload');
      clock.mockReturnValue(62_000);
      await service.prepareRadarRead({ view: 'summary' });
      expect(service.getSummary().totalNetMissing).toBe(1);
      expect(build).not.toHaveBeenCalled();
      await service.prepareRadarRead();
      expect(build).toHaveBeenCalledTimes(1);
      db.exec('UPDATE upstream_catalog_entries SET is_active=0');
      await service.prepareRadarRead({ view: 'summary' });
      expect(service.getSummary().totalNetMissing).toBe(0);
      expect(build).toHaveBeenCalledTimes(2);
    } finally {
      db.close();
    }
  });

  function seedTwoSites(db: DatabaseSync) {
    const { service } = seedPendingRadar(db);
    db.exec(`INSERT INTO upstream_sources(source,adapter_kind,display_name,enabled,mirror_domains_json,active_domain,
                 category_slugs_json,excluded_category_ids_json,created_at,updated_at)
                 VALUES('costuan','wordpress-zibll','Site B',1,'["other.example"]','other.example','[]','[]','now','now');
               INSERT INTO upstream_subscriptions(id,source,creator_id,source_collection_id,wp_post_id,
                 collection_title,is_active,created_at,updated_at)
                 VALUES(33,'costuan',1,'post:9103',9103,'Synth',1,'now','now');
               INSERT INTO upstream_catalog_entries(subscription_id,source,entry_key,source_order,
                 raw_title,clean_title,content_hash)
                 VALUES(33,'costuan','ord:2',2,'New set','New set','two')`);
    return service;
  }

  it('waits for other scopes without exhausting the invalidation budget', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const service = seedTwoSites(db);
      forceReadSlices();
      const readers = await Promise.all([
        service.prepareRadarRead({ source: 'ecytt' }),
        service.prepareRadarRead({ source: 'costuan' }),
        service.prepareRadarRead({ view: 'summary' })
      ]);
      expect(readers).toEqual([true, true, true]);
      const sync = vi.spyOn(service as unknown as { reconcileSubscriptionsBatch(): unknown }, 'reconcileSubscriptionsBatch');
      expect(service.getOverview()).toHaveLength(2);
      expect(service.getSummary().totalNetMissing).toBeGreaterThan(0);
      expect(sync).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it('also prepares the pending projection of a warm scoped overview without blocking the next request', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const service = seedTwoSites(db);
      const source = 'ecytt';
      const reference = service.getPendingFeed({ source }, 0);
      expect(reference.totalEntries).toBe(1);
      forceReadSlices();
      await service.prepareRadarRead({ source, view: 'overview' });
      const sync = vi.spyOn(service as unknown as { reconcileSubscriptionsBatch(): unknown }, 'reconcileSubscriptionsBatch');
      const read = service.prepareRadarRead({ source });
      await expect(read).resolves.toBe(true);
      expect(service.getPendingFeed({ source })).toEqual(reference);
      expect(sync).not.toHaveBeenCalled();
      invalidateUpstreamRadarCache();
      await service.prepareRadarRead({ source, view: 'overview' });
      const interrupted = service.prepareRadarRead({ source });
      db.exec("UPDATE upstream_catalog_entries SET is_active=0 WHERE source='ecytt'");
      expect(await interrupted).toBe(true);
      expect(service.getPendingFeed({ source }).totalEntries).toBe(0);
      expect(sync).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it('prepares a scoped cold projection without widening it or warming the other source', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const service = seedTwoSites(db);
      const expected = service.getPendingFeed({ source: 'ecytt' }, 0);
      const build = vi.spyOn(service as unknown as { loadRadarInputs(source?: string): unknown }, 'loadRadarInputs');
      expect(await service.prepareRadarRead({ source: 'ecytt' })).toBe(true);
      expect(service.getPendingFeed({ source: 'ecytt' })).toEqual(expected);
      expect(service.getOverview('ecytt')).toHaveLength(1);
      expect(build.mock.calls).toEqual([['ecytt']]);
      expect(await service.prepareRadarRead({ view: 'overview', source: 'costuan' })).toBe(true);
      expect(service.getOverview('costuan')).toHaveLength(1);
      expect(build.mock.calls).toEqual([['ecytt'], ['costuan']]);
      expect(await service.prepareRadarRead({ source: 'costuan', refresh: true })).toBe(true);
      expect(service.getOverview()).toHaveLength(2);
      expect(build).toHaveBeenCalledTimes(3);
    } finally {
      db.close();
    }
  });

  it.each(['pending', 'overview', 'summary'])('never caches a stale %s result across a concurrent commit', async (view) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-radar-version-'));
    tempRoots.push(root);
    const file = path.join(root, 'isolated.sqlite');
    const db = new DatabaseSync(file);
    const writer = new DatabaseSync(file);
    try {
      const { service } = seedPendingRadar(db);

      // Commit after entries are read but before the cold result is put in the shared cache.
      const target = service as unknown as { buildOverviewPayload: (...args: unknown[]) => unknown };
      const build = target.buildOverviewPayload.bind(service);
      vi.spyOn(target, 'buildOverviewPayload').mockImplementationOnce((...args) => {
        writer.exec('UPDATE upstream_catalog_entries SET is_active=0');
        return build(...args);
      });
      if (view === 'pending') service.getPendingFeed({ refresh: true });
      if (view === 'overview') service.getOverview('ecytt');
      if (view === 'summary') service.getSummary();

      expect(service.getPendingFeed().totalEntries).toBe(0);
      expect(service.getOverview('ecytt')[0]!.counts.totalActiveEntries).toBe(0);
      expect(service.getSummary().totalNetMissing).toBe(0);
    } finally {
      writer.close();
      db.close();
    }
  });

  it('Round 3 P2-7: backfills wildcard (*) caches for single active source on parameterized /pending-feed?source= and verifies all 4 cold-arrival orders', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(schemaSql);
    try {
      const now = new Date().toISOString();
      const service = new UpstreamRadarService(db, {
        dnsLookupImpl: async () => [{ address: '93.184.216.34', family: 4 }]
      });
      service.updateSourceConfig('ecytt', { mirrorDomains: ['upstream-wp.example'], enabled: true });

      db.prepare(
        `INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active)
         VALUES
           (1, 'SynthSingleSrcA', 'synthsinglesrca', 'fixture', 'p27-1', 1),
           (2, 'SynthSingleSrcB', 'synthsinglesrcb', 'fixture', 'p27-2', 1),
           (3, 'SynthOtherSrcC', 'synthothersrcc', 'fixture', 'p27-3', 1)`
      ).run();
      db.prepare(
        `INSERT INTO folders(id, slug, name, folder_path, role)
         VALUES
           (1, 'synthsinglesrca', 'SynthSingleSrcA', 'SynthSingleSrcA', 'normal'),
           (2, 'synthsinglesrcb', 'SynthSingleSrcB', 'SynthSingleSrcB', 'normal')`
      ).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders(id, volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at, is_active)
         VALUES
           (1, 1, 1, 1, 'R:/gallery', 'SynthSingleSrcA', 'R:/gallery/SynthSingleSrcA', 'SynthSingleSrcA', 'matched', ?, 1),
           (2, 1, 2, 2, 'R:/gallery', 'SynthSingleSrcB', 'R:/gallery/SynthSingleSrcB', 'SynthSingleSrcB', 'matched', ?, 1)`
      ).run(now, now);
      db.prepare(
        `INSERT INTO archive_catalog_works(id, creator_id, display_title)
         VALUES(101, 1, 'Owned Work A'), (102, 2, 'Owned Work B')`
      ).run();
      db.prepare(
        `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, relative_path, absolute_path, folder_name, image_count, video_count, total_bytes, match_status, scanned_at, is_active)
         VALUES
           (201, 1, 101, 'Owned Work A', 'R:/gallery/SynthSingleSrcA/Owned Work A', 'Owned Work A', 10, 0, 1024000, 'matched', ?, 1),
           (202, 2, 102, 'Owned Work B', 'R:/gallery/SynthSingleSrcB/Owned Work B', 'Owned Work B', 10, 0, 1024000, 'matched', ?, 1)`
      ).run(now, now);

      const bound = service.commitBatchBindings('ecytt', {
        bindings: [
          { wpPostId: 9801, creatorId: 1, collectionTitle: 'SynthSingleSrcA 合集' },
          { wpPostId: 9802, creatorId: 2, collectionTitle: 'SynthSingleSrcB 合集' }
        ]
      });
      const [sub1] = bound.subscriptionIds as [number, number];
      // Only creator 1 has a net-missing entry; creator 2 has 0 net-missing entries
      db.prepare(
        `INSERT INTO upstream_catalog_entries(subscription_id, source, entry_key, source_order, source_order_label, raw_title, clean_title, media_summary, declared_images, declared_bytes, content_hash, first_seen_at, last_seen_at, is_active)
         VALUES(?, 'ecytt', 'ord:10', 10, 'NO.010', 'NO.010 新图 [20P 100MB]', '新图', '20P 100MB', 20, 104857600, 'p27-h10', ?, ?, 1)`
      ).run(sub1, now, now);

      const reconcileSpy = vi.spyOn(
        service as unknown as { reconcileSubscriptionsBatch: (...args: unknown[]) => unknown },
        'reconcileSubscriptionsBatch'
      );

      // Order 1: parameterized getPendingFeed({ source: 'ecytt' }) arrives FIRST on cold cache
      invalidateUpstreamRadarCache();
      reconcileSpy.mockClear();
      const feed1 = service.getPendingFeed({ source: 'ecytt' });
      expect(feed1.totalEntries).toBe(1);
      expect(reconcileSpy).toHaveBeenCalledTimes(1);
      // Both wildcard '*' and 'ecytt' caches are warm -> summary, overview, unfiltered pending-feed all do 0 extra reconciliations!
      expect(service.getSummary().pipeline!.unscheduledOwnedNetMissing).toBe(1);
      expect(service.getOverview('ecytt')).toHaveLength(2);
      expect(service.getOverview()).toHaveLength(2);
      expect(service.getPendingFeed().totalEntries).toBe(1);
      expect(reconcileSpy).toHaveBeenCalledTimes(1);

      // Order 2: summary first. Even the first feed must reuse the same single reconciliation.
      invalidateUpstreamRadarCache();
      reconcileSpy.mockClear();
      expect(service.getSummary().pipeline!.unscheduledOwnedNetMissing).toBe(1);
      expect(reconcileSpy).toHaveBeenCalledTimes(1);
      expect(service.getOverview('ecytt')).toHaveLength(2);
      expect(reconcileSpy).toHaveBeenCalledTimes(1);
      const feed2 = service.getPendingFeed({ source: 'ecytt' });
      expect(feed2.totalEntries).toBe(1);
      expect(feed2).toEqual(feed1);
      expect(reconcileSpy).toHaveBeenCalledTimes(1);
      expect(service.getPendingFeed()).toEqual(feed1);
      expect(reconcileSpy).toHaveBeenCalledTimes(1);

      // Order 3: getOverview('ecytt') arrives FIRST on cold cache -> backfills '*' so getSummary() does 0 extra reconciliations
      invalidateUpstreamRadarCache();
      reconcileSpy.mockClear();
      expect(service.getOverview('ecytt')).toHaveLength(2);
      expect(reconcileSpy).toHaveBeenCalledTimes(1);
      expect(service.getSummary().pipeline!.unscheduledOwnedNetMissing).toBe(1);
      expect(reconcileSpy).toHaveBeenCalledTimes(1);
      expect(service.getPendingFeed({ source: 'ecytt' })).toEqual(feed1);
      expect(reconcileSpy).toHaveBeenCalledTimes(2);
      // A lightweight site-only overview still limits the follow-up to sub1.
      expect(reconcileSpy.mock.calls[1]![0]).toMatchObject([{ id: sub1 }]);
      expect(service.getPendingFeed()).toEqual(feed1);
      expect(reconcileSpy).toHaveBeenCalledTimes(2);

      // Order 4: the unfiltered overview prepares the full feed in the first pass.
      invalidateUpstreamRadarCache();
      reconcileSpy.mockClear();
      expect(service.getOverview()).toHaveLength(2);
      expect(service.getPendingFeed({ source: 'ecytt' })).toEqual(feed1);
      expect(service.getPendingFeed()).toEqual(feed1);
      expect(service.getSummary().pipeline!.unscheduledOwnedNetMissing).toBe(1);
      expect(reconcileSpy).toHaveBeenCalledTimes(1);

      // Guard: when ANOTHER source has an active subscription (COUNT(*) > 0), parameterized query MUST NOT backfill '*'
      db.prepare(
        `INSERT INTO upstream_sources(source, adapter_kind, display_name, enabled, mirror_domains_json, active_domain, category_slugs_json, excluded_category_ids_json, created_at, updated_at)
         VALUES('costuan', 'wordpress-zibll', 'Synth Costuan', 1, '["costuan-synth.example"]', 'costuan-synth.example', '[]', '[]', ?, ?)`
      ).run(now, now);
      db.prepare(
        `INSERT INTO upstream_subscriptions(source, creator_id, source_collection_id, wp_post_id, collection_title, is_active, created_at, updated_at)
         VALUES('costuan', 3, 'post:9999', 9999, 'SynthOtherSrcC Collection', 1, ?, ?)`
      ).run(now, now);
      invalidateUpstreamRadarCache();
      reconcileSpy.mockClear();
      expect(service.getPendingFeed({ source: 'ecytt' }).totalEntries).toBe(1);
      expect(reconcileSpy).toHaveBeenCalledTimes(1);
      // Because another source exists, '*' was NOT backfilled -> getSummary() reconciles independently instead of using partial cache
      expect(service.getSummary().pipeline!.unscheduledOwnedNetMissing).toBe(1);
      expect(reconcileSpy).toHaveBeenCalledTimes(2);

      // A scoped overview must not mask the all-site feed prepared by a later summary.
      invalidateUpstreamRadarCache();
      reconcileSpy.mockClear();
      expect(service.getOverview('ecytt')).toHaveLength(2);
      expect(service.getSummary().subscribedCreators).toBe(3);
      expect(service.getPendingFeed({ source: 'ecytt' })).toEqual(feed1);
      expect(service.getPendingFeed({ source: 'costuan' }).totalEntries).toBe(0);
      expect(reconcileSpy).toHaveBeenCalledTimes(2);

      // A manual local read replaces all related snapshots once, returning only the chosen source.
      const changes = () => db.prepare('SELECT total_changes() n').get()!.n;
      const before = changes();
      reconcileSpy.mockClear();
      db.exec('PRAGMA query_only=ON');
      const refreshed = service.getPendingFeed({ source: 'costuan', refresh: true });
      expect(refreshed.totalEntries).toBe(0);
      expect(reconcileSpy).toHaveBeenCalledTimes(1);
      expect(service.getPendingFeed().totalEntries).toBe(1);
      expect(service.getOverview('ecytt')).toHaveLength(2);
      expect(service.getOverview('costuan')).toHaveLength(1);
      expect(service.getSummary().subscribedCreators).toBe(3);
      expect(reconcileSpy).toHaveBeenCalledTimes(1);
      expect(changes()).toBe(before);
    } finally {
      db.close();
    }
  });
});
