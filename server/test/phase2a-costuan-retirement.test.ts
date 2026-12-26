import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { resolveBinary } from 'dbmate';
import { TEST_DBMATE_FLAGS } from '../src/db/test-migration-template.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ArchiveCatalogService } from '../src/services/archive-catalog-service.js';
import { ArchiveCatalogPipelineService } from '../src/services/archive-catalog-pipeline-service.js';
import { ResourceCatalogBuilder } from '../src/services/resource-catalog-builder.js';
import { requestTestApp } from './http-test-utils.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(testDir, '..', 'db', 'migrations');
const NOW = '2026-12-17T00:00:00.000Z';

const cleanupPaths: string[] = [];
const closeCallbacks: Array<() => void> = [];

function toDbmateUrl(dbPath: string): string {
  const normalized = path.resolve(dbPath).replaceAll('\\', '/');
  return `sqlite:${normalized}`;
}

async function copyMigrationsThrough(targetDir: string, maxVersion: string): Promise<string> {
  await fs.mkdir(targetDir, { recursive: true });
  const files = (await fs.readdir(migrationsDir)).filter((file) => file.endsWith('.sql')).sort();
  for (const file of files) {
    if (file.slice(0, 6) <= maxVersion) {
      await fs.copyFile(path.join(migrationsDir, file), path.join(targetDir, file));
    }
  }
  return targetDir;
}

function runDbmate(
  dbPath: string,
  dir: string,
  command: 'up' | 'down',
  extraArgs: string[] = []
): void {
  const result = spawnSync(
    resolveBinary(),
    ['--url', toDbmateUrl(dbPath), '--migrations-dir', dir, ...TEST_DBMATE_FLAGS, '--no-dump-schema', command, ...extraArgs],
    { encoding: 'utf8' }
  );
  if (result.status !== 0) {
    throw new Error(`dbmate ${command} failed (${result.status}): ${result.stdout}\n${result.stderr}`);
  }
}

afterEach(async () => {
  while (closeCallbacks.length > 0) {
    closeCallbacks.pop()?.();
  }
  vi.unstubAllEnvs();
  vi.resetModules();
  while (cleanupPaths.length > 0) {
    const target = cleanupPaths.pop()!;
    await fs.rm(target, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Phase 2A: Costuan data migration 000044 and surface retirement', () => {
  it('migrates 000043 -> 000044 cleanly, preserves ecytt/hentaiclub/manual/same_work/retained_original_count/protected settings, supports ResourceCatalogBuilder, and reverses via down -> up', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-phase2a-mig-'));
    cleanupPaths.push(tempRoot);
    const dbPath = path.join(tempRoot, 'gallery.sqlite');
    const dir043 = await copyMigrationsThrough(path.join(tempRoot, 'migrations-043'), '000043');

    runDbmate(dbPath, dir043, 'up');

    const db = new DatabaseSync(dbPath);
    closeCallbacks.push(() => db.close());
    db.exec('PRAGMA foreign_keys = ON;');

    // Seed storage volume, folders, posts, images
    db.prepare(
      `UPDATE storage_volumes
       SET slug = 'primary', display_name = 'Primary', root_path = '/gallery', canonical_root_key = '/gallery',
           is_enabled = 1, is_writable = 1, access_mode = 'read_write'
       WHERE id = 1`
    ).run();

    db.prepare(
      `INSERT INTO folders (id, slug, name, folder_path, volume_id, role)
       VALUES (10, 'creator-costuan', 'CostuanOnly', 'CostuanOnly', 1, 'normal'),
              (11, 'work-c1', 'NO.001 Alpha', 'CostuanOnly/NO.001 Alpha', 1, 'carousel_source'),
              (20, 'creator-ecytt', 'EcyttDual', 'EcyttDual', 1, 'normal'),
              (21, 'work-e1', 'NO.001 Beta', 'EcyttDual/NO.001 Beta', 1, 'carousel_source')`
    ).run();

    db.prepare(
      `INSERT INTO posts (id, folder_id, source_path, post_type, caption, sort_timestamp, is_deleted, is_trashed)
       VALUES (101, 11, 'CostuanOnly/NO.001 Alpha', 'carousel', 'NO.001 Alpha', 1700000000000, 0, 0),
              (201, 21, 'EcyttDual/NO.001 Beta', 'carousel', 'NO.001 Beta', 1700000001000, 0, 0)`
    ).run();

    db.prepare(
      `INSERT INTO images (
         id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height,
         media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp,
         thumbnail_path, preview_path, is_deleted, is_trashed
       ) VALUES
         (1001, 11, '001.jpg', '.jpg', 'CostuanOnly/NO.001 Alpha/001.jpg', '/gallery/CostuanOnly/NO.001 Alpha/001.jpg', 1024, 100, 100, 'image', 'image/jpeg', 'fp-1001', 1000, ?, 1700000000000, 't1.webp', 'p1.webp', 0, 0),
         (2001, 21, '001.jpg', '.jpg', 'EcyttDual/NO.001 Beta/001.jpg', '/gallery/EcyttDual/NO.001 Beta/001.jpg', 1024, 100, 100, 'image', 'image/jpeg', 'fp-2001', 1000, ?, 1700000001000, 't2.webp', 'p2.webp', 0, 0)`
    ).run(NOW, NOW);

    db.prepare(
      `INSERT INTO post_items (post_id, image_id, position) VALUES (101, 1001, 1), (201, 2001, 1)`
    ).run();

    // Seed two creators: Creator 1 (Costuan-only with retained originals), Creator 2 (ecytt + hentaiclub + costuan)
    db.prepare(
      `INSERT INTO archive_catalog_creators (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
       VALUES (1, 'CostuanOnly', 'costuanonly', 'costuan', 'c-1', 1, ?, ?),
              (2, 'EcyttDual', 'ecyttdual', 'hentaiclub', 'hc-2', 1, ?, ?)`
    ).run(NOW, NOW, NOW, NOW);

    db.prepare(
      `INSERT INTO archive_catalog_creator_sources (creator_id, source, source_creator_id, source_display_name, source_url, first_seen_at, last_seen_at)
       VALUES (1, 'costuan', 'c-src-1', 'CostuanOnly', 'https://www.costuan.com/1.html', ?, ?),
              (2, 'costuan', 'c-src-2', 'EcyttDual', 'https://www.costuan.com/2.html', ?, ?),
              (2, 'ecytt', 'e-src-2', 'EcyttDual', 'https://ecytt.example/2.html', ?, ?),
              (2, 'hentaiclub', 'hc-src-2', 'EcyttDual', NULL, ?, ?)`
    ).run(NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW);

    db.prepare(
      `INSERT INTO archive_catalog_collections (id, creator_id, source, source_collection_id, title, source_url, declared_work_count, observed_at, is_active, created_at, updated_at)
       VALUES (100, 1, 'costuan', 'col-c-1', 'Costuan Collection 1', 'https://www.costuan.com/100.html', 2, ?, 1, ?, ?),
              (200, 2, 'ecytt', 'col-e-2', 'Ecytt Collection 2', 'https://ecytt.example/200.html', 1, ?, 1, ?, ?)`
    ).run(NOW, NOW, NOW, NOW, NOW, NOW);

    db.prepare(
      `INSERT INTO archive_catalog_deliveries (id, collection_id, provider, delivery_key, delivery_type, status, source_folder_name, destination_path, first_seen_at, last_seen_at)
       VALUES (1, 100, 'baidu', 'dk-1', 'share-folder', 'saved', '360', '/disk', ?, ?)`
    ).run(NOW, NOW);

    db.prepare(
      `INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy, created_at, updated_at)
       VALUES (501, 1, 'NO.001 Alpha', 'manual', ?, ?),
              (502, 1, 'NO.002 Unmatched Costuan', 'auto', ?, ?),
              (601, 2, 'NO.001 Beta', 'auto', ?, ?)`
    ).run(NOW, NOW, NOW, NOW, NOW, NOW);

    db.prepare(
      `INSERT INTO archive_catalog_source_works (id, work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, is_active, first_seen_at, last_seen_at)
       VALUES (701, 501, 100, 'costuan', 'sw-c-1', 1, 'NO.001', 'Alpha', 1, ?, ?),
              (702, 502, 100, 'costuan', 'sw-c-2', 2, 'NO.002', 'Second', 1, ?, ?),
              (703, 502, 100, 'legacy-mismatch', 'sw-c-mismatch', 3, 'NO.003', 'Mismatched Source Tag In Costuan Collection', 1, ?, ?),
              (801, 601, 200, 'ecytt', 'sw-e-1', 1, 'NO.001', 'Beta', 1, ?, ?)`
    ).run(NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW);

    db.prepare(
      `INSERT INTO archive_catalog_local_creator_folders (id, volume_id, gallery_folder_id, creator_id, root_path, relative_path, absolute_path, folder_name, match_status, match_method, is_active, scanned_at)
       VALUES (301, 1, 10, 1, '/gallery', 'CostuanOnly', '/gallery/CostuanOnly', 'CostuanOnly', 'matched', 'manual', 1, ?),
              (302, 1, 20, 2, '/gallery', 'EcyttDual', '/gallery/EcyttDual', 'EcyttDual', 'matched', 'manual', 1, ?)`
    ).run(NOW, NOW);

    db.prepare(
      `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, retained_original_count, relative_path, absolute_path, folder_name, parsed_source_order, image_count, video_count, total_bytes, match_status, match_method, is_active, scanned_at)
       VALUES (401, 301, 501, 'manual', 101, 5, 'CostuanOnly/NO.001 Alpha', '/gallery/CostuanOnly/NO.001 Alpha', 'NO.001 Alpha', 1, 1, 0, 1024, 'matched', 'manual', 1, ?),
              (402, 302, 601, 'auto', 201, NULL, 'EcyttDual/NO.001 Beta', '/gallery/EcyttDual/NO.001 Beta', 'NO.001 Beta', 1, 1, 0, 1024, 'matched', 'order', 1, ?)`
    ).run(NOW, NOW);

    // Decisions across all kinds: Costuan accept_version (active + already-revoked), same_work, source_mapping, unique_name, null-source, and ecytt
    db.prepare(
      `INSERT INTO archive_catalog_work_decisions (id, decision_key, kind, work_id, local_work_id, source_work_id, reason, payload_json, state, created_at, revoked_at, revoked_reason)
       VALUES
         (901, 'dec-c-accept', 'accept_version', 501, 401, 701, 'costuan accepted', '{}', 'active', ?, NULL, NULL),
         (902, 'dec-c-same', 'same_work', 501, 401, 701, 'same work confirmed', '{}', 'active', ?, NULL, NULL),
         (903, 'dec-c-map', 'source_mapping', 501, 401, 701, 'source mapping', '{}', 'active', ?, NULL, NULL),
         (904, 'dec-c-uniq', 'unique_name', 501, 401, 701, 'unique name', '{}', 'active', ?, NULL, NULL),
         (905, 'dec-null', 'same_work', 501, 401, NULL, 'local only decision', '{}', 'active', ?, NULL, NULL),
         (906, 'dec-e-accept', 'accept_version', 601, 402, 801, 'ecytt accepted', '{}', 'active', ?, NULL, NULL),
         (907, 'dec-e-bind', 'source_binding', 601, NULL, 801, 'ecytt bind', '{}', 'active', ?, NULL, NULL),
         (908, 'dec-c-accept-old-revoked', 'accept_version', 502, 401, 702, 'old costuan revoked', '{}', 'revoked', ?, '2026-08-01T00:00:00Z', 'Prior manual revoke')`
    ).run(NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW);

    // Download & metadata tasks, local ingest jobs, file observations, source reuse, import runs
    db.prepare(
      `INSERT INTO archive_catalog_download_tasks (id, source_work_id, provider, target_root, target_relative_directory, target_filename, status, created_at, updated_at)
       VALUES (1101, 701, 'baidu', '/inbox', 'CostuanOnly', '001.7z', 'ingested', ?, ?)`
    ).run(NOW, NOW);

    db.prepare(
      `INSERT INTO archive_catalog_metadata_tasks (id, creator_id, source, status, created_at, updated_at)
       VALUES (1201, 1, 'costuan', 'completed', ?, ?)`
    ).run(NOW, NOW);

    db.prepare(
      `INSERT INTO local_ingest_jobs (id, archive_download_task_id, source_work_id, creator_id, source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256, status, phase, created_at, updated_at)
       VALUES (1301, 1101, 701, 1, '/inbox/CostuanOnly/001.7z', '001.7z', 100, 1000, 'sha-1', 'ingested', 'done', ?, ?)`
    ).run(NOW, NOW);

    db.prepare(
      `INSERT INTO local_ingest_file_observations (source_archive_path, creator_id, source_archive_name, observed_size, observed_mtime, stable_since, last_observed_at)
       VALUES ('/inbox/CostuanOnly/001.7z', 1, '001.7z', 100, 1000, ?, ?)`
    ).run(NOW, NOW);

    db.prepare(
      `INSERT INTO archive_catalog_source_reuse_entries (collection_id, entry_index, creator_id, entry_json)
       VALUES (100, 0, 1, '{"status":"existing"}')`
    ).run();

    db.prepare(
      `INSERT INTO archive_catalog_import_runs (id, source, source_format, source_path, source_sha256, imported_at, stats_json)
       VALUES (1401, 'costuan', 'json', '/costuan.json', 'sha-c', ?, '{}'),
              (1402, 'hentaiclub', 'json', '/hc.json', 'sha-hc', ?, '{}')`
    ).run(NOW, NOW);

    // Fulfillments + media_fulfillment_adjustments (both Costuan and Ecytt, including stray task_id on surviving Ecytt row!)
    db.prepare(
      `INSERT INTO archive_catalog_local_fulfillments (id, decision_id, source_work_id, local_work_id, work_id, task_id, source_snapshot_json, local_snapshot_json, reason, state, created_at)
       VALUES (1501, 901, 701, 401, 501, 1101, '{}', '{}', 'costuan fulfilled', 'active', ?),
              (1502, 906, 801, 402, 601, 1101, '{}', '{}', 'ecytt fulfilled', 'active', ?)`
    ).run(NOW, NOW);

    db.prepare(
      `INSERT INTO media_fulfillment_adjustments (id, fulfillment_id, before_snapshot_json, after_snapshot_json, reason, created_at)
       VALUES (1601, 1501, '{}', '{}', 'costuan adjustment', ?),
              (1602, 1502, '{}', '{}', 'ecytt adjustment', ?)`
    ).run(NOW, NOW);

    // Source bindings (Costuan + Ecytt)
    db.prepare(
      `INSERT INTO archive_catalog_source_bindings (collection_id, source_work_id, work_id, decision_id)
       VALUES (100, 'sw-c-1', 501, 903),
              (200, 'sw-e-1', 601, 907)`
    ).run();

    // Source evidence admission links referencing Costuan (must detach) and Ecytt (control row, must preserve)
    db.prepare(
      `INSERT INTO source_evidence_pages (id, platform, page_key, creator_id, created_at)
       VALUES (1701, 'costuan', 'page-1', 1, ?),
              (1711, 'ecytt', 'page-e-1', 2, ?)`
    ).run(NOW, NOW);
    db.prepare(
      `INSERT INTO source_evidence_observations (id, page_id, candidate_creator_id, request_key, payload_hash, payload_json, identity_state, identity_reason, parsed_json, completeness, created_at)
       VALUES (1702, 1701, 1, 'req-1', 'hash-1', '{}', 'confirmed', 'ok', '[]', 'partial', ?),
              (1712, 1711, 2, 'req-e-1', 'hash-e-1', '{}', 'confirmed', 'ok', '[]', 'partial', ?)`
    ).run(NOW, NOW);
    db.prepare(
      `INSERT INTO source_evidence_admission_links (id, link_key, observation_id, creator_id, work_id, local_work_id, link_kind, source_work_id, identity_decision_id, reason, payload_hash, created_at)
       VALUES (1703, 'lnk-1', 1702, 1, 501, 401, 'exact', 701, 902, 'exact link', 'ph-1', ?),
              (1713, 'lnk-e-1', 1712, 2, 601, 402, 'exact', 801, 906, 'ecytt exact link', 'ph-e-1', ?)`
    ).run(NOW, NOW);

    // Immutable local admission plan + historical stage3 vs active admission web review sessions
    db.prepare(
      `INSERT INTO archive_local_admission_plans (plan_id, content_hash, payload_json, created_at, updated_at)
       VALUES ('plan-immutable-1', 'hash-plan-1', '{"creatorId":1,"items":["a"]}', ?, ?)`
    ).run(NOW, NOW);

    db.prepare(
      `INSERT INTO local_review_web_sessions (id, creator_id, target_key, target_json, request_key, status, phase, owner_pid, title, error, created_at, updated_at)
       VALUES
         ('s3-preparing', 1, 'stage3:10', '{"kind":"stage3","jobId":10}', 'req-s3-10', 'preparing', 'inspecting', 99991, 'Stage3 Prep', NULL, ?, ?),
         ('s3-ready-json', 1, 'legacy-non-prefix-key', '{"kind":"stage3","jobId":11}', 'req-s3-11', 'ready', 'ready', NULL, 'Stage3 Ready', NULL, ?, ?),
         ('s3-interrupted', 1, 'stage3:12', '{"kind":"stage3","jobId":12}', 'req-s3-12', 'interrupted', 'interrupted', NULL, 'Stage3 Interrupted', 'Prior custom interruption', ?, ?),
         ('s3-completed', 1, 'stage3:13', '{"kind":"stage3","jobId":13}', 'req-s3-13', 'completed', 'completed', NULL, 'Stage3 Done', NULL, ?, ?),
         ('adm-running', 2, 'admission:plan-immutable-1:item-1', '{"kind":"admission","planId":"plan-immutable-1","itemKey":"item-1"}', 'req-adm-1', 'running', 'applying', 99992, 'Admission Running', NULL, ?, ?)`
    ).run(NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW);

    // Sync resource_catalog_state built_generation = generation before 000044 to assert dirty triggers fire
    db.prepare(`UPDATE resource_catalog_state SET built_generation = generation WHERE creator_id IN (1, 2)`).run();

    // app_settings: legacy Costuan keys + review owner sidecars + SQL LIKE wildcard traps (_ and %) + REAL protected production keys
    const insertSetting = db.prepare(`INSERT INTO app_settings (key, value) VALUES (?, ?)`);
    for (const [key, value] of [
      ['archive.download-task.staged-at.1101', '2026-09-01T00:00:00Z'],
      ['archive.metadata-task.context.1201', '{"round":"r1"}'],
      ['archive.metadata-check.request.r1', '{"ok":true}'],
      ['archive.costuan-directory-review.1', '{"note":"old"}'],
      ['archive.costuan-range-review.v1.1.deadbeef', '{"note":"old-range"}'],
      ['local_ingest.allowlist', '["CostuanOnly"]'],
      ['archive_catalog.inbox_root', '/legacy-costuan-inbox'],
      ['local-review-web.owner.v1:s3-preparing', '{"pid":99991}'],
      ['local-review-web.owner.v1:adm-running', '{"pid":99992}'],
      // Real SQL LIKE wildcard traps: '_' and '%' must NOT match under substr() exact prefix checks
      ['archive.download-task.staged-at_keep', 'keep-underscore'],
      ['archive.metadata-task.context%keep', 'keep-percent'],
      ['archive.costuan-directory-review_keep', 'keep-dir-underscore'],
      // Actual protected production app_settings keys (Phase 2A hard red line)
      ['local_ingest.settings', '{"libraryRoot":"/gallery","inboxRoot":"/inbox","processingRoot":"/processing"}'],
      ['local_ingest.archive_password', '{"encrypted":true}'],
      ['archive_bridge_token_sha256', 'protected-sha256'],
      ['archive_bridge_token_meta_v1', '{"createdAt":"2026-09-01T00:00:00Z"}'],
      ['companion_readonly_grants_v1', '[]'],
      ['local-admission.waiting-root.v1', '/waiting'],
      ['upstream_unpack.settings.v1', '{"unpackInboxRoot":"/unpack"}'],
      ['upstream_unpack.passwords.v1', '{"entries":[]}'],
      ['upstream_unpack.provenance.v1:abc', '{"source":"ecytt"}'],
      ['scanner.acknowledged_scan.1', '{"ack":true}'],
      ['auth.password_hash', 'protected-auth-hash'],
      ['library.identity.v1', '{"libraryId":"lib-1"}'],
      ['derivatives.storage_layout_version', '2'],
      ['app.default_locale', 'zh'],
      ['managed_creators.migration_000016', '{"version":1}']
    ]) {
      insertSetting.run(key, value);
    }

    db.close();
    closeCallbacks.pop();

    // Run full migrations up through 000044
    runDbmate(dbPath, migrationsDir, 'up');

    const migrated = new DatabaseSync(dbPath);
    closeCallbacks.push(() => migrated.close());
    migrated.exec('PRAGMA foreign_keys = ON;');

    // Integrity & FK checks
    expect(migrated.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
    expect(migrated.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    // Costuan catalog & 7 pure legacy tables zeroed (including mismatched source tag inside Costuan collection), non-Costuan preserved
    const count = (sql: string) => (migrated.prepare(sql).get() as { n: number }).n;
    expect(count(`SELECT COUNT(*) AS n FROM archive_catalog_source_works WHERE source = 'costuan'`)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM archive_catalog_source_works WHERE id = 703`)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM archive_catalog_source_works WHERE source = 'ecytt'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM archive_catalog_collections WHERE source = 'costuan'`)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM archive_catalog_collections WHERE source = 'ecytt'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM archive_catalog_creator_sources WHERE source = 'costuan'`)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM archive_catalog_creator_sources WHERE source = 'ecytt'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM archive_catalog_creator_sources WHERE source = 'hentaiclub'`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM archive_catalog_local_fulfillments`)).toBe(1);
    expect(migrated.prepare(`SELECT id, task_id FROM archive_catalog_local_fulfillments WHERE id = 1502`).get()).toEqual({
      id: 1502,
      task_id: null
    });
    expect(count(`SELECT COUNT(*) AS n FROM media_fulfillment_adjustments`)).toBe(1);
    expect(count(`SELECT COUNT(*) AS n FROM archive_catalog_source_bindings`)).toBe(1);

    // 7 pure legacy tables emptied while table shells remain intact (NO DROP TABLE)
    for (const table of [
      'archive_catalog_deliveries',
      'archive_catalog_download_tasks',
      'archive_catalog_metadata_tasks',
      'local_ingest_jobs',
      'local_ingest_file_observations',
      'archive_catalog_source_reuse_entries'
    ]) {
      expect(count(`SELECT COUNT(*) AS n FROM ${table}`), table).toBe(0);
      expect(
        migrated.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table)
      ).toEqual({ name: table });
    }
    expect(count(`SELECT COUNT(*) AS n FROM archive_catalog_import_runs WHERE source = 'costuan'`)).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM archive_catalog_import_runs WHERE source = 'hentaiclub'`)).toBe(1);

    // Works, local works (retained_original_count), and immutable admission plans untouched
    expect(count(`SELECT COUNT(*) AS n FROM archive_catalog_works`)).toBe(3);
    expect(
      migrated.prepare(`SELECT retained_original_count FROM archive_catalog_local_works WHERE id = 401`).get()
    ).toEqual({ retained_original_count: 5 });
    expect(
      migrated.prepare(`SELECT content_hash, payload_json FROM archive_local_admission_plans WHERE plan_id = 'plan-immutable-1'`).get()
    ).toEqual({ content_hash: 'hash-plan-1', payload_json: '{"creatorId":1,"items":["a"]}' });

    // Work decisions: Costuan accept_version revoked+nulled (preserving prior revoked_at); same_work/source_mapping/unique_name stay ACTIVE+nulled; ecytt & null-source untouched
    const decisions = new Map(
      (
        migrated
          .prepare(`SELECT id, kind, source_work_id, state, revoked_at, revoked_reason FROM archive_catalog_work_decisions`)
          .all() as Array<{ id: number; kind: string; source_work_id: number | null; state: string; revoked_at: string | null; revoked_reason: string | null }>
      ).map((row) => [row.id, row])
    );
    expect(decisions.get(901)).toMatchObject({
      kind: 'accept_version',
      source_work_id: null,
      state: 'revoked',
      revoked_reason: 'Legacy Costuan source retired (Phase 2A / migration 000044)'
    });
    expect(decisions.get(901)?.revoked_at).toBeTruthy();
    expect(decisions.get(902)).toMatchObject({ kind: 'same_work', source_work_id: null, state: 'active', revoked_at: null, revoked_reason: null });
    expect(decisions.get(903)).toMatchObject({ kind: 'source_mapping', source_work_id: null, state: 'active', revoked_at: null, revoked_reason: null });
    expect(decisions.get(904)).toMatchObject({ kind: 'unique_name', source_work_id: null, state: 'active', revoked_at: null, revoked_reason: null });
    expect(decisions.get(905)).toMatchObject({ kind: 'same_work', source_work_id: null, state: 'active', revoked_at: null, revoked_reason: null });
    expect(decisions.get(906)).toMatchObject({ kind: 'accept_version', source_work_id: 801, state: 'active', revoked_at: null, revoked_reason: null });
    expect(decisions.get(907)).toMatchObject({ kind: 'source_binding', source_work_id: 801, state: 'active', revoked_at: null, revoked_reason: null });
    expect(decisions.get(908)).toMatchObject({
      kind: 'accept_version',
      source_work_id: null,
      state: 'revoked',
      revoked_at: '2026-08-01T00:00:00Z',
      revoked_reason: 'Prior manual revoke'
    });

    // Source evidence admission links: Costuan detached (NULL), Ecytt control preserved (801)
    expect(
      migrated.prepare(`SELECT work_id, source_work_id, identity_decision_id FROM source_evidence_admission_links WHERE id = 1703`).get()
    ).toEqual({ work_id: 501, source_work_id: null, identity_decision_id: 902 });
    expect(
      migrated.prepare(`SELECT work_id, source_work_id, identity_decision_id FROM source_evidence_admission_links WHERE id = 1713`).get()
    ).toEqual({ work_id: 601, source_work_id: 801, identity_decision_id: 906 });

    // Non-terminal stage3 review sessions converged to failed/retired & owner sidecar cleaned; terminal stage3 & active admission untouched
    const reviewSessions = new Map(
      (
        migrated
          .prepare(`SELECT id, status, phase, owner_pid, error FROM local_review_web_sessions`)
          .all() as Array<{ id: string; status: string; phase: string; owner_pid: number | null; error: string | null }>
      ).map((row) => [row.id, row])
    );
    expect(reviewSessions.get('s3-preparing')).toEqual({
      id: 's3-preparing',
      status: 'failed',
      phase: 'retired',
      owner_pid: null,
      error: 'Legacy Costuan Stage3 review retired (Phase 2A / migration 000044)'
    });
    expect(reviewSessions.get('s3-ready-json')).toEqual({
      id: 's3-ready-json',
      status: 'failed',
      phase: 'retired',
      owner_pid: null,
      error: 'Legacy Costuan Stage3 review retired (Phase 2A / migration 000044)'
    });
    expect(reviewSessions.get('s3-interrupted')).toEqual({
      id: 's3-interrupted',
      status: 'failed',
      phase: 'retired',
      owner_pid: null,
      error: 'Prior custom interruption'
    });
    expect(reviewSessions.get('s3-completed')).toMatchObject({
      id: 's3-completed',
      status: 'completed',
      phase: 'completed',
      owner_pid: null
    });
    expect(reviewSessions.get('adm-running')).toMatchObject({
      id: 'adm-running',
      status: 'running',
      phase: 'applying',
      owner_pid: 99992,
      error: null
    });

    // Existing resource_catalog_state triggers fired dirty generation bump for affected creator
    const rcState1 = migrated
      .prepare(`SELECT generation, built_generation FROM resource_catalog_state WHERE creator_id = 1`)
      .get() as { generation: number; built_generation: number };
    expect(rcState1.generation).toBeGreaterThan(rcState1.built_generation);

    // app_settings cleaned strictly, protected & SQL LIKE wildcard-trap keys preserved
    const remainingKeys = (
      migrated.prepare(`SELECT key FROM app_settings ORDER BY key`).all() as Array<{ key: string }>
    ).map((row) => row.key);
    expect(remainingKeys).not.toContain('archive.download-task.staged-at.1101');
    expect(remainingKeys).not.toContain('archive.metadata-task.context.1201');
    expect(remainingKeys).not.toContain('archive.metadata-check.request.r1');
    expect(remainingKeys).not.toContain('archive.costuan-directory-review.1');
    expect(remainingKeys).not.toContain('archive.costuan-range-review.v1.1.deadbeef');
    expect(remainingKeys).not.toContain('local_ingest.allowlist');
    expect(remainingKeys).not.toContain('archive_catalog.inbox_root');
    expect(remainingKeys).not.toContain('local-review-web.owner.v1:s3-preparing');
    expect(remainingKeys).toContain('local-review-web.owner.v1:adm-running');
    for (const preserved of [
      'archive.download-task.staged-at_keep',
      'archive.metadata-task.context%keep',
      'archive.costuan-directory-review_keep',
      'local_ingest.settings',
      'local_ingest.archive_password',
      'archive_bridge_token_sha256',
      'archive_bridge_token_meta_v1',
      'companion_readonly_grants_v1',
      'local-admission.waiting-root.v1',
      'upstream_unpack.settings.v1',
      'upstream_unpack.passwords.v1',
      'upstream_unpack.provenance.v1:abc',
      'scanner.acknowledged_scan.1',
      'auth.password_hash',
      'library.identity.v1',
      'derivatives.storage_layout_version',
      'app.default_locale',
      'managed_creators.migration_000016'
    ]) {
      expect(remainingKeys, preserved).toContain(preserved);
    }

    // ResourceCatalogBuilder generates cleanly post-000044 and preserves retained_original_count = 5
    const builder = new ResourceCatalogBuilder(migrated);
    const buildCreator1 = builder.generate(1);
    expect(buildCreator1.page.items.some((row) => row.workId === 501)).toBe(true);
    expect(buildCreator1.copies.get(501)?.some((copy) => copy.retainedOriginalCount === 5)).toBe(true);
    const buildCreator2 = builder.generate(2);
    expect(buildCreator2.page.items.some((row) => row.workId === 601)).toBe(true);

    migrated.close();
    closeCallbacks.pop();

    // Verify dbmate down (000044 -> 000043) -> dbmate up (000043 -> 000044) reversibility
    runDbmate(dbPath, migrationsDir, 'down');
    const afterDown = new DatabaseSync(dbPath);
    closeCallbacks.push(() => afterDown.close());
    const versionsAfterDown = (
      afterDown.prepare(`SELECT version FROM schema_migrations ORDER BY version`).all() as Array<{ version: string }>
    ).map((row) => row.version);
    expect(versionsAfterDown.at(-1)).toBe('000043');
    afterDown.close();
    closeCallbacks.pop();

    runDbmate(dbPath, migrationsDir, 'up');
    const afterReUp = new DatabaseSync(dbPath);
    closeCallbacks.push(() => afterReUp.close());
    const versionsAfterReUp = (
      afterReUp.prepare(`SELECT version FROM schema_migrations ORDER BY version`).all() as Array<{ version: string }>
    ).map((row) => row.version);
    expect(versionsAfterReUp.at(-1)).toBe('000044');
    expect(afterReUp.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
    expect(afterReUp.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('retires all legacy Costuan bridge/admin/stage3 routes while preserving CosGalleryUpstreamStager v0.2.0, active admin APIs, and scan refresh without Costuan task generation', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-phase2a-http-'));
    cleanupPaths.push(root);
    await fs.mkdir(path.join(root, 'gallery'), { recursive: true });
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COS_GALLERY_MODE', '1');
    for (const [key, leaf] of Object.entries({
      DATA_ROOT: '',
      DB_DIR: 'db',
      GALLERY_ROOT: 'gallery',
      THUMBNAILS_DIR: 'thumbnails',
      PREVIEWS_DIR: 'previews'
    })) {
      vi.stubEnv(key, path.join(root, leaf));
    }
    vi.resetModules();

    const { databaseManager } = await import('../src/db/database.js');
    closeCallbacks.push(() => databaseManager.close());
    const { createApp } = await import('../src/app.js');
    const { ArchiveBridgeService } = await import('../src/services/archive-bridge-service.js');
    const { ArchiveCatalogPipelineService } = await import('../src/services/archive-catalog-pipeline-service.js');
    const app = createApp();
    const token = new ArchiveBridgeService().rotateToken();
    const bridgeHeaders = { 'x-cosgallery-bridge-token': token };
    const intentHeaders = { 'x-foldergram-intent': '1' };

    // 1. All 6 CosGalleryUpstreamStager v0.2.0 preserved routes remain mounted and obey protocol
    const ping = await requestTestApp(app, 'GET', '/api/archive-bridge/ping', bridgeHeaders);
    expect(ping.status).toBe(200);
    expect(ping.body).toEqual({
      ok: true,
      service: 'cosgallery-archive-bridge',
      version: 4,
      capabilities: { upstreamStagingV1: true, upstreamStagingMultiSourceClaim: true }
    });

    const upstreamSummary = await requestTestApp(app, 'GET', '/api/archive-bridge/upstream-staging/summary', bridgeHeaders);
    expect(upstreamSummary.status).toBe(200);
    expect(upstreamSummary.body).toHaveProperty('activeBatches');

    const upstreamClaim = await requestTestApp(app, 'POST', '/api/archive-bridge/upstream-staging/claim', bridgeHeaders, {
      workerId: 'phase2a-stager'
    });
    expect(upstreamClaim.status).toBe(200);
    expect(upstreamClaim.body).toEqual({ ok: true, claim: null });

    // Route-scoped Zod/domain responses (code !== route-404) prove all remaining 3 upstream-staging routes stay mounted & wired
    const deliveryCache = await requestTestApp(
      app,
      'POST',
      '/api/archive-bridge/upstream-staging/subscriptions/999999/delivery-cache',
      bridgeHeaders,
      {}
    );
    expect(deliveryCache.status).toBe(400);
    expect(deliveryCache.body).toMatchObject({ ok: false, code: 'INVALID_STAGING_INPUT' });

    const saveIntent = await requestTestApp(
      app,
      'POST',
      '/api/archive-bridge/upstream-staging/batches/nonexistent-batch/intent',
      bridgeHeaders,
      {}
    );
    expect(saveIntent.status).toBe(400);
    expect(saveIntent.body).toMatchObject({ ok: false, code: 'INVALID_STAGING_INPUT' });

    const batchStatus = await requestTestApp(
      app,
      'PATCH',
      '/api/archive-bridge/upstream-staging/tasks/batch-status',
      bridgeHeaders,
      { workerId: 'phase2a-stager', updates: [] }
    );
    expect(batchStatus.status).toBe(400);
    expect(batchStatus.body).toMatchObject({ ok: false, code: 'INVALID_STAGING_INPUT' });

    // 2. All 12 ACTUAL retired legacy Costuan bridge routes + 6 creator-sync read routes return 404
    const retiredBridgeRoutes: Array<[string, string, unknown?]> = [
      ['GET', '/api/archive-bridge/creator-sync/roster'],
      ['GET', '/api/archive-bridge/creator-sync/source-reuse'],
      ['GET', '/api/archive-bridge/creator-sync/stats'],
      ['GET', '/api/archive-bridge/creator-sync/metadata-creators'],
      ['GET', '/api/archive-bridge/download-creators'],
      ['GET', '/api/archive-bridge/download-task-page?creatorId=1'],
      ['POST', '/api/archive-bridge/creator-sync/checks', { creatorIds: [1], requestId: 'r1' }],
      ['GET', '/api/archive-bridge/metadata-tasks'],
      ['POST', '/api/archive-bridge/metadata-tasks/claim', { workerId: 'w', taskIds: [1] }],
      ['PATCH', '/api/archive-bridge/metadata-tasks/1', { workerId: 'w', status: 'failed' }],
      ['POST', '/api/archive-bridge/metadata-tasks/1/source-evidence', { workerId: 'w' }],
      ['POST', '/api/archive-bridge/metadata-tasks/1/validate-source', { workerId: 'w' }],
      ['POST', '/api/archive-bridge/metadata-tasks/1/validate-directory', { workerId: 'w' }],
      ['POST', '/api/archive-bridge/metadata-tasks/finalize-selected', { workerId: 'w', creatorIds: [1], taskIds: [1] }],
      ['POST', '/api/archive-bridge/metadata-tasks/finalize', {}],
      ['GET', '/api/archive-bridge/download-tasks'],
      ['POST', '/api/archive-bridge/download-tasks/claim', { workerId: 'w' }],
      ['PATCH', '/api/archive-bridge/download-tasks/1', { status: 'failed' }]
    ];
    for (const [method, endpoint, body] of retiredBridgeRoutes) {
      const res = await requestTestApp(app, method, endpoint, bridgeHeaders, body);
      expect(res.status, `${method} ${endpoint}`).toBe(404);
    }

    // 3. All ACTUAL retired admin Costuan / local-ingest / download-task / metadata-task / creator-sync routes return 404
    const retiredAdminRoutes: Array<[string, string, unknown?]> = [
      ['GET', '/api/admin/local-ingest/settings'],
      ['GET', '/api/admin/local-ingest/archive-password'],
      ['GET', '/api/admin/local-ingest/operation'],
      ['PUT', '/api/admin/local-ingest/settings', {}],
      ['POST', '/api/admin/local-ingest/settings/validate', {}],
      ['PUT', '/api/admin/local-ingest/allowlist', { allowlist: [] }],
      ['POST', '/api/admin/local-ingest/recycle-bin-smoke-test', {}],
      ['GET', '/api/admin/local-ingest/jobs'],
      ['GET', '/api/admin/local-ingest/inbox-creators'],
      ['POST', '/api/admin/local-ingest/scan', {}],
      ['POST', '/api/admin/local-ingest/jobs/1/run', {}],
      ['POST', '/api/admin/local-ingest/jobs/1/retry-cleanup', {}],
      ['POST', '/api/admin/local-ingest/run', {}],
      ['GET', '/api/admin/archive-catalog/download-tasks'],
      ['POST', '/api/admin/archive-catalog/download-tasks/plan', { targetRoot: '/inbox' }],
      ['GET', '/api/admin/archive-catalog/metadata-tasks/candidates'],
      ['POST', '/api/admin/archive-catalog/metadata-tasks/plan-selected', { creatorIds: [1], requestId: 'r1' }],
      ['GET', '/api/admin/archive-catalog/metadata-tasks'],
      ['POST', '/api/admin/archive-catalog/metadata-tasks/plan', {}],
      ['GET', '/api/admin/archive-catalog/creator-sync/roster'],
      ['GET', '/api/admin/archive-catalog/creator-sync/source-reuse'],
      ['GET', '/api/admin/archive-catalog/creator-sync/stats'],
      ['GET', '/api/admin/archive-catalog/creator-sync/metadata-creators'],
      ['GET', '/api/admin/archive-catalog/download-creators'],
      ['GET', '/api/admin/archive-catalog/download-task-page?creatorId=1']
    ];
    for (const [method, endpoint, body] of retiredAdminRoutes) {
      const res = await requestTestApp(
        app,
        method,
        endpoint,
        method === 'GET' ? {} : intentHeaders,
        body
      );
      expect(res.status, `${method} ${endpoint}`).toBe(404);
    }

    // 4. Retired query params rejected cleanly (hasSource=no-unchecked/no-not-found, local-review kind=stage3)
    expect((await requestTestApp(app, 'GET', '/api/admin/archive-catalog?hasSource=no-unchecked')).status).toBe(400);
    expect((await requestTestApp(app, 'GET', '/api/admin/archive-catalog?hasSource=no-not-found')).status).toBe(400);
    expect((await requestTestApp(app, 'GET', '/api/admin/local-review/target?creatorId=1&kind=stage3&jobId=1')).status).toBe(400);

    // 5. Retained admin endpoints and Companion read-only contract stay healthy
    expect((await requestTestApp(app, 'GET', '/api/admin/archive-catalog?hasSource=no')).status).toBe(200);
    expect((await requestTestApp(app, 'GET', '/api/admin/archive-catalog/bridge-token')).status).toBe(200);
    expect((await requestTestApp(app, 'GET', '/api/admin/upstream-radar/summary')).status).toBe(200);
    expect((await requestTestApp(app, 'GET', '/api/admin/companion/grants')).status).toBe(200);

    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    const createdCreator = new ManagedCreatorService().create({ name: 'Phase2aCompanionCreator', rating: 'R15' });
    const companionOrigin = `chrome-extension://${'b'.repeat(32)}`;
    const grantRes = await requestTestApp(
      app,
      'POST',
      '/api/admin/companion/grants',
      { ...intentHeaders, host: 'localhost:4141', origin: 'http://localhost:4141' },
      {
        label: 'Phase2a Companion',
        extensionOrigin: companionOrigin,
        expiresInDays: 30,
        scopes: ['identity:read', 'summary:read', 'library:link', 'catalog:link']
      }
    );
    expect(grantRes.status).toBe(201);
    const companionHeaders = {
      host: 'localhost:4141',
      origin: companionOrigin,
      authorization: `Bearer ${grantRes.body.token}`
    };
    const compConn = await requestTestApp(app, 'GET', '/api/companion/v1/connection', companionHeaders);
    expect(compConn.status).toBe(200);
    expect(compConn.body).toMatchObject({ apiVersion: 'companion-v1', capabilities: { mutations: false } });
    const compRoster = await requestTestApp(app, 'GET', '/api/companion/v1/roster?limit=10', companionHeaders);
    expect(compRoster.status).toBe(200);
    expect(compRoster.body.items.some((item: { creatorId: number }) => item.creatorId === createdCreator.id)).toBe(true);
    const compCreator = await requestTestApp(app, 'GET', `/api/companion/v1/creators/${createdCreator.id}`, companionHeaders);
    expect(compCreator.status).toBe(200);
    expect(compCreator.body).toMatchObject({ creatorId: createdCreator.id, canonicalName: 'Phase2aCompanionCreator' });
    expect(compCreator.body.links?.catalog).toBe(`/archive-catalog?workspace=resources&creatorId=${createdCreator.id}`);
    const compResolve = await requestTestApp(app, 'POST', '/api/companion/v1/resolve', companionHeaders, {
      items: [{
        requestKey: 'phase2a-r1',
        site: 'ecytt02.com',
        pageType: 'creator',
        pageIdentifier: '/tag/phase2a',
        candidateNames: ['Phase2aCompanionCreator']
      }]
    });
    expect(compResolve.status).toBe(200);
    expect(compResolve.body.batchStatus).toBe('complete');
    expect(compResolve.body.items[0]?.creator?.creatorId).toBe(createdCreator.id);

    // 6. refreshAfterGalleryScan reconciles local catalog without generating download or metadata tasks
    const refresh = await new ArchiveCatalogPipelineService().refreshAfterGalleryScan();
    expect(refresh.local).toBeDefined();
    expect(refresh.report).toBeDefined();
    expect('plan' in refresh).toBe(false);
    expect('tasks' in refresh).toBe(false);
    expect('metadata' in refresh).toBe(false);
    expect(databaseManager.connection.prepare('SELECT COUNT(*) AS n FROM archive_catalog_download_tasks').get()).toEqual({ n: 0 });
    expect(databaseManager.connection.prepare('SELECT COUNT(*) AS n FROM archive_catalog_metadata_tasks').get()).toEqual({ n: 0 });
  });

  it('preserves unpromoted (auto, post_id IS NULL) matched local works across post-000044 gallery scan reconciliation (cover.jpg, multi-copy, offline returning online)', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-phase2a-p01-'));
    cleanupPaths.push(tempRoot);
    const galleryRoot = path.join(tempRoot, 'gallery');
    const creatorDir = path.join(galleryRoot, 'LocalFirstCreator');
    const coverWorkDir = path.join(creatorDir, 'NO.001 CoverSkip');
    const multiCopyADir = path.join(creatorDir, 'NO.002 MultiCopy A');
    const multiCopyBDir = path.join(creatorDir, 'NO.002 MultiCopy B');
    const offlineReturnDir = path.join(creatorDir, 'NO.003 OfflineReturn');
    const removedWorkDir = path.join(creatorDir, 'NO.004 RemovedWork');
    for (const dir of [coverWorkDir, multiCopyADir, multiCopyBDir, offlineReturnDir, removedWorkDir]) {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, '01.jpg'), Buffer.from('synthetic-image-bytes'));
    }

    const dbPath = path.join(tempRoot, 'gallery.sqlite');
    const dir043 = await copyMigrationsThrough(path.join(tempRoot, 'migrations-043'), '000043');
    runDbmate(dbPath, dir043, 'up');

    const db = new DatabaseSync(dbPath);
    closeCallbacks.push(() => db.close());
    db.exec('PRAGMA foreign_keys = ON;');

    const resolvedGallery = path.resolve(galleryRoot);
    db.prepare(
      `UPDATE storage_volumes
       SET slug = 'primary', display_name = 'Primary', root_path = ?, canonical_root_key = ?,
           is_enabled = 1, is_writable = 1, access_mode = 'read_write'
       WHERE id = 1`
    ).run(resolvedGallery, resolvedGallery.toLowerCase());

    db.prepare(
      `INSERT INTO archive_catalog_creators (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
       VALUES (1, 'LocalFirstCreator', 'localfirstcreator', 'costuan', 'lf-1', 1, ?, ?)`
    ).run(NOW, NOW);

    db.prepare(
      `INSERT INTO archive_catalog_collections (id, creator_id, source, source_collection_id, title, source_url, declared_work_count, observed_at, is_active, created_at, updated_at)
       VALUES (100, 1, 'costuan', 'col-lf-1', 'Legacy Costuan Col', 'https://www.costuan.com/900.html', 4, ?, 1, ?, ?)`
    ).run(NOW, NOW, NOW);

    db.prepare(
      `INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy, created_at, updated_at)
       VALUES (9001, 1, 'NO.001 CoverSkip', 'auto', ?, ?),
              (9002, 1, 'NO.002 MultiCopy', 'auto', ?, ?),
              (9003, 1, 'NO.003 OfflineReturn', 'auto', ?, ?),
              (9004, 1, 'NO.004 RemovedWork', 'auto', ?, ?)`
    ).run(NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW);

    db.prepare(
      `INSERT INTO archive_catalog_source_works (id, work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, is_active, first_seen_at, last_seen_at)
       VALUES (9101, 9001, 100, 'costuan', 'sw-9001', 1, 'NO.001', 'CoverSkip', 1, ?, ?),
              (9102, 9002, 100, 'costuan', 'sw-9002', 2, 'NO.002', 'MultiCopy', 1, ?, ?),
              (9103, 9003, 100, 'costuan', 'sw-9003', 3, 'NO.003', 'OfflineReturn', 1, ?, ?),
              (9104, 9004, 100, 'costuan', 'sw-9004', 4, 'NO.004', 'RemovedWork', 1, ?, ?)`
    ).run(NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW);

    db.prepare(
      `INSERT INTO archive_catalog_local_creator_folders (id, volume_id, gallery_folder_id, creator_id, root_path, relative_path, absolute_path, folder_name, match_status, match_method, is_active, scanned_at)
       VALUES (301, 1, NULL, 1, ?, 'LocalFirstCreator', ?, 'LocalFirstCreator', 'matched', 'manual', 1, ?)`
    ).run(resolvedGallery, creatorDir, NOW);

    // All 4 surviving rows intentionally remain (identity_policy = 'auto', post_id = NULL) — simulating
    // cover.jpg skip, multi_active_copies skip, and offline is_active = 0 copy returning online
    db.prepare(
      `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, parsed_source_order, image_count, video_count, total_bytes, match_status, match_method, is_active, scanned_at)
       VALUES
         (4001, 301, 9001, 'auto', NULL, 'NO.001 CoverSkip', ?, 'NO.001 CoverSkip', 1, 1, 0, 21, 'matched', 'shared-exact-title', 1, ?),
         (4002, 301, 9002, 'auto', NULL, 'NO.002 MultiCopy A', ?, 'NO.002 MultiCopy A', 2, 1, 0, 21, 'matched', 'shared-exact-title', 1, ?),
         (4003, 301, 9002, 'auto', NULL, 'NO.002 MultiCopy B', ?, 'NO.002 MultiCopy B', 2, 1, 0, 21, 'matched', 'shared-exact-title', 1, ?),
         (4004, 301, 9003, 'auto', NULL, 'NO.003 OfflineReturn', ?, 'NO.003 OfflineReturn', 3, 1, 0, 21, 'matched', 'shared-exact-title', 0, ?),
         (4005, 301, 9004, 'auto', NULL, 'NO.004 RemovedWork', ?, 'NO.004 RemovedWork', 4, 1, 0, 21, 'matched', 'shared-exact-title', 1, ?)`
    ).run(coverWorkDir, NOW, multiCopyADir, NOW, multiCopyBDir, NOW, offlineReturnDir, NOW, removedWorkDir, NOW);

    // Mark work 9004 as explicitly removed so we also verify work_removals stays respected
    db.prepare(
      `INSERT INTO removal_operations (operation_id, kind, target_id, mode, state, payload_json, created_at, updated_at)
       VALUES ('remove-9004', 'work', 9004, 'trash', 'completed', '{}', ?, ?)`
    ).run(NOW, NOW);
    db.prepare(
      `INSERT INTO work_removals (work_id, state, operation_id, snapshot_json, created_at)
       VALUES (9004, 'trashed', 'remove-9004', '{}', ?)`
    ).run(NOW);

    db.close();
    closeCallbacks.pop();

    // Run 000044: wipes all Costuan source_works so has_active_source would be 0 for every work
    runDbmate(dbPath, migrationsDir, 'up');

    const migrated = new DatabaseSync(dbPath);
    closeCallbacks.push(() => migrated.close());
    migrated.exec('PRAGMA foreign_keys = ON;');
    expect(
      (migrated.prepare('SELECT COUNT(*) AS n FROM archive_catalog_source_works').get() as { n: number }).n
    ).toBe(0);

    // Trigger post-000044 gallery scan reconciliation via both direct service and pipeline refreshAfterGalleryScan
    const catalog = new ArchiveCatalogService(migrated);
    const directRes = await catalog.reconcileLocalRoot(resolvedGallery, undefined, { volumeId: 1 });
    expect(directRes.matchedWorks).toBe(4);
    expect(directRes.unmatchedWorks).toBe(0);
    expect(directRes.ambiguousWorks).toBe(0);

    const pipeline = new ArchiveCatalogPipelineService(migrated);
    const refreshRes = await pipeline.refreshAfterGalleryScan({
      galleryRoot: resolvedGallery,
      reportPath: path.join(tempRoot, 'report.json')
    });
    expect(refreshRes.local.matchedWorks).toBe(4);
    expect(refreshRes.local.unmatchedWorks).toBe(0);

    const rows = migrated
      .prepare(
        `SELECT relative_path, work_id, match_status, is_active
         FROM archive_catalog_local_works
         ORDER BY relative_path`
      )
      .all() as Array<{ relative_path: string; work_id: number | null; match_status: string; is_active: number }>;

    expect(rows).toEqual([
      { relative_path: 'NO.001 CoverSkip', work_id: 9001, match_status: 'matched', is_active: 1 },
      { relative_path: 'NO.002 MultiCopy A', work_id: 9002, match_status: 'matched', is_active: 1 },
      { relative_path: 'NO.002 MultiCopy B', work_id: 9002, match_status: 'matched', is_active: 1 },
      { relative_path: 'NO.003 OfflineReturn', work_id: 9003, match_status: 'matched', is_active: 1 },
      { relative_path: 'NO.004 RemovedWork', work_id: 9004, match_status: 'matched', is_active: 0 }
    ]);
  });
});
