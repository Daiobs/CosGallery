import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveBinary } from 'dbmate';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { schemaSql } from '../src/db/schema.js';
import {
  fulfillmentValidSql,
  legacyLocalCoverageSql,
  sourceNeedsAcquisitionSql
} from '../src/services/archive-local-fulfillment-service.js';
import { CompanionReadService } from '../src/services/companion-read-service.js';
import { invalidateGalleryStatisticsCache } from '../src/services/gallery-statistics-cache.js';
import { LocalSourceReuseService } from '../src/services/local-source-reuse-service.js';
import { inspectCreatorDeletion } from '../src/services/managed-creator-deletion.js';
import { ResourceCatalogBuilder } from '../src/services/resource-catalog-builder.js';
import { ResourceCatalogReadModel } from '../src/services/resource-catalog-read-model.js';
import { SourceEvidenceService } from '../src/services/source-evidence-service.js';
import { UpstreamRadarService } from '../src/services/upstream/upstream-radar-service.js';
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

  it('000039 migration passes real dbmate up -> down -> up with integrity_check & foreign_key_check', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-mig039-'));
    tempRoots.push(root);
    const dbPath = path.join(root, 'mig039.sqlite');
    const dbUrl = toDbmateUrl(dbPath);
    const dbmateBin = resolveBinary();

    const up1 = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', migrationsDir, '--no-dump-schema', 'up'], {
      encoding: 'utf8'
    });
    expect(up1.status, up1.stderr).toBe(0);

    let db = new DatabaseSync(dbPath);
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'upstream_%' ORDER BY name")
        .all()
        .map((r) => String(r.name));
      expect(tables).toEqual(['upstream_catalog_entries', 'upstream_sources', 'upstream_subscriptions']);
      expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }

    const down = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', migrationsDir, '--no-dump-schema', 'down'], {
      encoding: 'utf8'
    });
    expect(down.status, down.stderr).toBe(0);

    db = new DatabaseSync(dbPath);
    try {
      const remaining = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'upstream_%'")
        .all();
      expect(remaining).toHaveLength(0);
    } finally {
      db.close();
    }

    const up2 = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', migrationsDir, '--no-dump-schema', 'up'], {
      encoding: 'utf8'
    });
    expect(up2.status, up2.stderr).toBe(0);

    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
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
      currentPostHtml = '<p>NO.001 仅剩1条 [10P 10MB]</p>';
      const syncBroken = await service.syncSource('ecytt');
      expect(syncBroken.circuitOpenCount).toBe(1);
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

      // 9d. LocalSourceReuseService supports parameterized source = 'ecytt'
      const reuseResults = new LocalSourceReuseService(db).evaluate(
        1,
        'post:7001',
        [{ sourceOrder: 'ord:1', label: '朝凪' }],
        undefined,
        'ecytt'
      );
      expect(reuseResults[0]).toMatchObject({ status: 'existing', workId: 10, satisfied: true });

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
              ? '<p>NO.001 樱花和服 [20P]</p><p>NO.002 summer beach [20P]</p><p>NO.003 真正缺失老套 [30P]</p>'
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
});
