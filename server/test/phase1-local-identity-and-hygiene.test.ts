import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { resolveBinary } from 'dbmate';
import { TEST_DBMATE_FLAGS } from '../src/db/test-migration-template.js';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { schemaSql } from '../src/db/schema.js';
import { ArchiveCatalogService } from '../src/services/archive-catalog-service.js';
import { legacyLocalCoverageSql, sourceNeedsAcquisitionSql } from '../src/services/archive-local-fulfillment-service.js';
import { ResourceCatalogBuilder } from '../src/services/resource-catalog-builder.js';
import { WorkIdentityService } from '../src/services/work-identity-service.js';
import {
  pruneCompletedUpstreamUnpackProvenance,
  readUpstreamUnpackProvenance,
  UPSTREAM_UNPACK_PROVENANCE_SETTING_PREFIX,
  writeUpstreamUnpackProvenance,
  type UpstreamUnpackWaitingProvenance
} from '../src/services/upstream/safe-archive-unpacker.js';
import { CONFIRMED_PLAN_REF_JSON } from '../src/services/local-admission-later-completion.js';
import { SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX } from '../src/constants/app-setting-keys.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(testDir, '..', 'db', 'migrations');
const NOW = '2026-12-17T00:00:00.000Z';

const tempRoots: string[] = [];
const closeCallbacks: Array<() => void> = [];

function toDbmateUrl(dbPath: string): string {
  const normalized = path.resolve(dbPath).replaceAll('\\', '/');
  return normalized.startsWith('/') ? `sqlite:${normalized}` : `sqlite:${normalized}`;
}

async function copyMigrationsThrough(targetDir: string, maxVersion: string): Promise<string> {
  await fs.mkdir(targetDir, { recursive: true });
  const files = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    if (file.slice(0, 6) <= maxVersion) {
      await fs.copyFile(path.join(migrationsDir, file), path.join(targetDir, file));
    }
  }
  return targetDir;
}

function seedVolume(db: DatabaseSync, id: number, rootPath: string, slug: string): void {
  const isPrimary = id === 1 ? 1 : 0;
  if (id === 1) {
    db.prepare(
      `UPDATE storage_volumes
       SET slug = ?, display_name = ?, root_path = ?, canonical_root_key = ?, is_enabled = 1, is_writable = 1, access_mode = 'read_write'
       WHERE id = 1`
    ).run(slug, slug, rootPath, rootPath.toLowerCase());
    return;
  }
  db.prepare(
    `INSERT INTO storage_volumes (id, volume_uuid, slug, display_name, root_path, canonical_root_key, is_primary, is_enabled, is_writable, access_mode, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 'read_write', ?, ?)`
  ).run(id, `vol-uuid-${id}`, slug, slug, rootPath, rootPath.toLowerCase(), isPrimary, NOW, NOW);
}

function seedCreator(db: DatabaseSync, id: number, name: string): void {
  db.prepare(
    `INSERT INTO archive_catalog_creators (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
     VALUES (?, ?, ?, 'costuan', ?, 1, ?, ?)`
  ).run(id, name, name.toLowerCase(), `seed-${id}`, NOW, NOW);
}

function seedFolder(
  db: DatabaseSync,
  id: number,
  slug: string,
  folderPath: string,
  volumeId = 1,
  role: 'normal' | 'carousel_source' = 'normal',
  carouselOwnerId: number | null = null
): void {
  db.prepare(
    `INSERT INTO folders (id, slug, name, folder_path, volume_id, role, carousel_owner_folder_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(id, slug, path.posix.basename(folderPath), folderPath, volumeId, role, carouselOwnerId);
}

function seedPostWithImage(
  db: DatabaseSync,
  postId: number,
  folderId: number,
  sourcePath: string,
  imageId: number,
  options: {
    filename?: string;
    imageFolderId?: number;
    relativePath?: string;
    isDeleted?: number;
    isTrashed?: number;
    mediaTrashed?: boolean;
    skipImage?: boolean;
  } = {}
): void {
  db.prepare(
    `INSERT INTO posts (id, folder_id, source_path, post_type, caption, sort_timestamp, is_deleted, deleted_at, is_trashed)
     VALUES (?, ?, ?, 'carousel', ?, 1700000000000, 0, NULL, 0)`
  ).run(postId, folderId, sourcePath, path.posix.basename(sourcePath));
  if (options.skipImage) return;
  const filename = options.filename ?? '001.jpg';
  const rel = options.relativePath ?? `${sourcePath}/${filename}`;
  db.prepare(
    `INSERT INTO images (
       id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height,
       media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp,
       thumbnail_path, preview_path, is_deleted, deleted_at, is_trashed
     ) VALUES (?, ?, ?, '.jpg', ?, ?, 1024, 100, 100, 'image', 'image/jpeg', ?, 1000, ?, 1700000000000, 't.webp', 'p.webp', ?, ?, ?)`
  ).run(
    imageId,
    options.imageFolderId ?? folderId,
    filename,
    rel,
    `/vol/${rel}`,
    `fp-${imageId}`,
    NOW,
    options.isDeleted ?? 0,
    options.isDeleted ? NOW : null,
    options.isTrashed ?? 0
  );
  db.prepare('INSERT INTO post_items (post_id, image_id, position) VALUES (?, ?, 1)').run(postId, imageId);
  if (options.mediaTrashed) {
    db.prepare(
      `INSERT INTO media_trash_entries (
         image_id, post_id, original_position, original_post_type, original_order_json, trashed_at, active
       ) VALUES (?, ?, 1, 'single', '[]', ?, 1)`
    ).run(imageId, postId, NOW);
  }
}

function makeProvenance(jobId: number, overrides: Partial<UpstreamUnpackWaitingProvenance> = {}): UpstreamUnpackWaitingProvenance {
  return {
    version: 1,
    unpackJobId: jobId,
    creatorId: 1,
    targetVolumeId: 1,
    waitingRootKey: 'a'.repeat(64),
    waitingParentName: 'Alpha',
    waitingWorkDirName: `Work-${jobId}`,
    dirDev: '1',
    dirIno: String(1000 + jobId),
    fileCount: 2,
    totalBytes: 2048,
    manifestDigest: 'b'.repeat(64),
    publishedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closeCallbacks.splice(0)) {
    try {
      close();
    } catch {
      // ignore cleanup close errors
    }
  }
  vi.unstubAllEnvs();
  for (const dir of tempRoots.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Phase 1 (Stage A local identity promotion + Stage D DB & startup hygiene)', () => {
  it('migration 000043 passes real dbmate up -> down -> up on fresh DB with integrity_check & foreign_key_check', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-phase1-mig043-'));
    tempRoots.push(root);
    const dbPath = path.join(root, 'fresh.sqlite');
    const dbUrl = toDbmateUrl(dbPath);
    const dbmateBin = resolveBinary();
    const through043 = await copyMigrationsThrough(path.join(root, 'mig-043'), '000043');

    const up1 = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', through043, ...TEST_DBMATE_FLAGS, '--no-dump-schema', 'up'], {
      encoding: 'utf8'
    });
    expect(up1.status, up1.stderr).toBe(0);

    let db = new DatabaseSync(dbPath);
    try {
      const cols = db.prepare('PRAGMA table_info(archive_catalog_local_works)').all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === 'retained_original_count')).toBe(true);
      const trigger = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'rc_dirty_archive_catalog_local_works_retained_update'")
        .get();
      expect(trigger).toEqual({ name: 'rc_dirty_archive_catalog_local_works_retained_update' });
      const foldedIdx = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_posts_visible_folded_source_path'")
        .get();
      expect(foldedIdx).toEqual({ name: 'idx_posts_visible_folded_source_path' });
      // P1-3: Verify EXPLAIN QUERY PLAN uses the partial expression index for competing Post lookups!
      const planRows = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT p.id
           FROM posts p
           JOIN folders pf ON pf.id = p.folder_id
           WHERE p.id <> 1
             AND pf.volume_id = 1
             AND p.is_deleted = 0
             AND p.deleted_at IS NULL
             AND p.is_trashed = 0
             AND lower(trim(replace(p.source_path, char(92), '/'), '/')) = lower('Alpha/WorkA')
           LIMIT 1`
        )
        .all() as Array<{ detail?: string }>;
      expect(planRows.some((r) => String(r.detail ?? '').includes('idx_posts_visible_folded_source_path'))).toBe(true);
      expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }

    const down = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', through043, ...TEST_DBMATE_FLAGS, '--no-dump-schema', 'down'], {
      encoding: 'utf8'
    });
    expect(down.status, down.stderr).toBe(0);

    db = new DatabaseSync(dbPath);
    try {
      const cols = db.prepare('PRAGMA table_info(archive_catalog_local_works)').all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === 'retained_original_count')).toBe(false);
      expect(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'rc_dirty_archive_catalog_local_works_retained_update'")
          .get()
      ).toBeUndefined();
      expect(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_posts_visible_folded_source_path'")
          .get()
      ).toBeUndefined();
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }

    const up2 = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', through043, ...TEST_DBMATE_FLAGS, '--no-dump-schema', 'up'], {
      encoding: 'utf8'
    });
    expect(up2.status, up2.stderr).toBe(0);

    db = new DatabaseSync(dbPath);
    try {
      const cols = db.prepare('PRAGMA table_info(archive_catalog_local_works)').all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === 'retained_original_count')).toBe(true);
      expect(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'rc_dirty_archive_catalog_local_works_retained_update'")
          .get()
      ).toEqual({ name: 'rc_dirty_archive_catalog_local_works_retained_update' });
      expect(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_posts_visible_folded_source_path'")
          .get()
      ).toEqual({ name: 'idx_posts_visible_folded_source_path' });
      expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  }, 30_000);

  it('Target 1 + Target 2 + Target 3 + Target 4 migration 000043 enforces fail-closed promotion, zero work_decisions, retainedOriginalCount survival after DELETE local_ingest_jobs, admission convergence/dedup, and bounded scan_runs pruning', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-phase1-upgrade-'));
    tempRoots.push(root);
    const mig042Dir = await copyMigrationsThrough(path.join(root, 'mig-042'), '000042');
    const dbPath = path.join(root, 'upgrade.sqlite');
    const dbUrl = toDbmateUrl(dbPath);
    const dbmateBin = resolveBinary();

    const up042 = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', mig042Dir, ...TEST_DBMATE_FLAGS, '--no-dump-schema', 'up'], {
      encoding: 'utf8'
    });
    expect(up042.status, up042.stderr).toBe(0);

    let db = new DatabaseSync(dbPath);
    let needsAcquisitionBefore = -1;
    let plansBeforeSha = '';
    const sampleManifest = Array.from({ length: 10 }, (_, idx) => ({
      relativePath: `img_${idx}.jpg`,
      size: 1024,
      dev: '1',
      ino: String(100 + idx),
      mtimeNs: '1000',
      kind: 'image'
    }));
    const buildPlan = (planId: string, itemKey: string) =>
      JSON.stringify({
        version: 1,
        planId,
        confirmed: true,
        creatorId: 1,
        inputRoot: '/waiting/Alpha',
        galleryRoot: '/vol1',
        creatorDirectory: 'Alpha',
        items: [
          {
            key: itemKey,
            sourceRelativePath: `Work-${itemKey}`,
            targetPath: `/vol1/Alpha/Work-${itemKey}`,
            displayTitle: `Work ${itemKey}`,
            identity: { kind: 'new' },
            reason: 'synthetic',
            localOnly: false,
            acceptExistingVersion: true,
            primary: false,
            approvedAds: [],
            acceptVersions: [],
            manifest: sampleManifest
          }
        ]
      });

    const bigPreview = JSON.stringify({ key: 'k', sourceRelativePath: 'Work', manifest: sampleManifest });

    try {
      db.exec('BEGIN');
      seedVolume(db, 1, '/vol1', 'vol1');
      seedVolume(db, 2, '/vol2', 'vol2');
      seedCreator(db, 1, 'Alpha');
      seedFolder(db, 10, 'alpha', 'Alpha', 1, 'normal');
      seedFolder(db, 20, 'alpha-v2', 'Alpha-V2', 2, 'normal');

      db.prepare(
        `INSERT INTO archive_catalog_local_creator_folders
         (id, volume_id, gallery_folder_id, creator_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at)
         VALUES (100, 1, 10, 1, '/vol1', 'Alpha', '/vol1/Alpha', 'Alpha', 'matched', 1, ?)`
      ).run(NOW);

      db.prepare(
        `INSERT INTO archive_catalog_collections (id, creator_id, source, source_collection_id, title, is_active, observed_at)
         VALUES (1, 1, 'costuan', 'col-1', 'Alpha Col', 1, ?)`
      ).run(NOW);

      // --- Target 1 fixtures ---
      // W1: Clean single active auto local work (folder name NO.001, display title 'Canonical Title 001') -> MUST PROMOTE
      db.prepare("INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy) VALUES (1, 1, 'Canonical Title 001', 'auto')").run();
      db.prepare(
        `INSERT INTO archive_catalog_source_works (id, work_id, collection_id, source, source_work_id, source_order, source_title, is_active, first_seen_at, last_seen_at)
         VALUES (1, 1, 1, 'costuan', 'NO.001', 1, 'Canonical Title 001', 1, ?, ?)`
      ).run(NOW, NOW);
      seedPostWithImage(db, 1001, 10, 'Alpha/NO.001', 10001);
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, is_active, scanned_at)
         VALUES (101, 100, 1, 'auto', NULL, 'NO.001', '/vol1/Alpha/NO.001', 'NO.001', 1, 1024, 'matched', 1, ?)`
      ).run(NOW);

      // W2: 1 active copy (102) + 1 inactive dead copy (103, is_active=0) -> 102 MUST promote & become primary, 103 MUST stay untouched!
      db.prepare("INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy) VALUES (2, 1, 'With Dead Sibling', 'auto')").run();
      seedPostWithImage(db, 1002, 10, 'Alpha/NO.002', 10002);
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, is_active, scanned_at)
         VALUES
           (102, 100, 2, 'auto', NULL, 'NO.002', '/vol1/Alpha/NO.002', 'NO.002', 1, 1024, 'matched', 1, ?),
           (103, 100, 2, 'auto', NULL, 'NO.002-old', '/vol1/Alpha/NO.002-old', 'NO.002-old', 1, 1024, 'matched', 0, ?)`
      ).run(NOW, NOW);

      // W3: Multi-active copies (104, 105) -> FAIL-CLOSED SKIP!
      db.prepare("INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy) VALUES (3, 1, 'Multi Active', 'auto')").run();
      seedPostWithImage(db, 1003, 10, 'Alpha/NO.003a', 10003);
      seedPostWithImage(db, 1004, 10, 'Alpha/NO.003b', 10004);
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, is_active, scanned_at)
         VALUES
           (104, 100, 3, 'auto', NULL, 'NO.003a', '/vol1/Alpha/NO.003a', 'NO.003a', 1, 1024, 'matched', 1, ?),
           (105, 100, 3, 'auto', NULL, 'NO.003b', '/vol1/Alpha/NO.003b', 'NO.003b', 1, 1024, 'matched', 1, ?)`
      ).run(NOW, NOW);

      // W4: Removed Work -> FAIL-CLOSED SKIP! (Insert local copy first, then mark work removed, matching 000032 trigger.)
      db.prepare("INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy) VALUES (4, 1, 'Removed Work', 'auto')").run();
      seedPostWithImage(db, 1005, 10, 'Alpha/NO.004', 10005);
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, is_active, scanned_at)
         VALUES (106, 100, 4, 'auto', NULL, 'NO.004', '/vol1/Alpha/NO.004', 'NO.004', 1, 1024, 'matched', 1, ?)`
      ).run(NOW);
      db.prepare(
        "INSERT INTO removal_operations (operation_id, kind, target_id, mode, state, payload_json, created_at, updated_at) VALUES ('rm-4', 'work', 4, 'delete', 'completed', '{}', ?, ?)"
      ).run(NOW, NOW);
      db.prepare("INSERT INTO work_removals (work_id, state, operation_id, snapshot_json, created_at) VALUES (4, 'deleted', 'rm-4', '{}', ?)").run(NOW);

      // W5: Media-less / trashed-media Post -> FAIL-CLOSED SKIP!
      db.prepare("INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy) VALUES (5, 1, 'Trashed Media', 'auto')").run();
      seedPostWithImage(db, 1006, 10, 'Alpha/NO.005', 10006, { mediaTrashed: true });
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, is_active, scanned_at)
         VALUES (107, 100, 5, 'auto', NULL, 'NO.005', '/vol1/Alpha/NO.005', 'NO.005', 1, 1024, 'matched', 1, ?)`
      ).run(NOW);

      // W6: Explicit cover.jpg Post -> FAIL-CLOSED SKIP!
      db.prepare("INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy) VALUES (6, 1, 'Cover Post', 'auto')").run();
      seedPostWithImage(db, 1007, 10, 'Alpha/NO.006', 10007, { filename: 'cover.jpg' });
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, is_active, scanned_at)
         VALUES (108, 100, 6, 'auto', NULL, 'NO.006', '/vol1/Alpha/NO.006', 'NO.006', 1, 1024, 'matched', 1, ?)`
      ).run(NOW);

      // W7: Target Post already occupied by another local work -> FAIL-CLOSED SKIP!
      db.prepare("INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy) VALUES (7, 1, 'Occupied Post Owner', 'manual')").run();
      db.prepare("INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy) VALUES (8, 1, 'Competing For Occupied', 'auto')").run();
      seedPostWithImage(db, 1008, 10, 'Alpha/NO.007', 10008);
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, is_active, scanned_at)
         VALUES
           (109, 100, 7, 'manual', 1008, 'NO.007-owner', '/vol1/Alpha/NO.007-owner', 'NO.007-owner', 1, 1024, 'matched', 1, ?),
           (110, 100, 8, 'auto', NULL, 'NO.007', '/vol1/Alpha/NO.007', 'NO.007', 1, 1024, 'matched', 1, ?)`
      ).run(NOW, NOW);

      // --- Target 2 fixtures: 6 works totaling 35 retained originals + 1 zero-count + 1 conflicting ---
      const retainedCounts = [5, 6, 2, 1, 20, 1, 0];
      for (let i = 0; i < retainedCounts.length; i += 1) {
        const workId = 20 + i;
        const localId = 200 + i;
        const sourceId = 20 + i;
        const postId = 2000 + i;
        const rel = `NO.02${i}`;
        db.prepare(`INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy) VALUES (?, 1, ?, 'auto')`).run(workId, `Retained ${i}`);
        db.prepare(
          `INSERT INTO archive_catalog_source_works (id, work_id, collection_id, source, source_work_id, source_order, source_title, is_active, first_seen_at, last_seen_at)
           VALUES (?, ?, 1, 'costuan', ?, ?, ?, 1, ?, ?)`
        ).run(sourceId, workId, rel, 20 + i, `Retained ${i}`, NOW, NOW);
        seedPostWithImage(db, postId, 10, `Alpha/${rel}`, 20000 + i);
        db.prepare(
          `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, is_active, scanned_at)
           VALUES (?, 100, ?, 'auto', NULL, ?, ?, ?, 1, 1024, 'matched', 1, ?)`
        ).run(localId, workId, rel, `/vol1/Alpha/${rel}`, rel, NOW);
        db.prepare(
          `INSERT INTO local_ingest_jobs (
             creator_id, source_work_id, source_archive_path, source_archive_name, source_archive_size,
             source_archive_mtime, source_archive_sha256, status, target_path, summary_json
           ) VALUES (1, ?, ?, ?, 100, 1000, ?, 'ingested', ?, ?)`
        ).run(
          sourceId,
          `/inbox/${rel}.7z`,
          `${rel}.7z`,
          `sha-${sourceId}`,
          `/vol1/Alpha/${rel}`,
          JSON.stringify({ retainedOriginalCount: retainedCounts[i] })
        );
      }
      // Conflicting local_ingest_jobs on Work 29 (retainedOriginalCount = 2 vs 5) -> MUST stay NULL!
      db.prepare("INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy) VALUES (29, 1, 'Retained Conflict', 'auto')").run();
      db.prepare(
        `INSERT INTO archive_catalog_source_works (id, work_id, collection_id, source, source_work_id, source_order, source_title, is_active, first_seen_at, last_seen_at)
         VALUES (29, 29, 1, 'costuan', 'NO.029', 29, 'Retained Conflict', 1, ?, ?)`
      ).run(NOW, NOW);
      seedPostWithImage(db, 2009, 10, 'Alpha/NO.029', 20009);
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, is_active, scanned_at)
         VALUES (209, 100, 29, 'auto', NULL, 'NO.029', '/vol1/Alpha/NO.029', 'NO.029', 1, 1024, 'matched', 1, ?)`
      ).run(NOW);
      for (const [idx, countVal] of [
        [1, 2],
        [2, 5]
      ] as const) {
        db.prepare(
          `INSERT INTO local_ingest_jobs (
             creator_id, source_work_id, source_archive_path, source_archive_name, source_archive_size,
             source_archive_mtime, source_archive_sha256, status, target_path, summary_json
           ) VALUES (1, 29, ?, ?, 100, 1000, ?, 'ingested', '/vol1/Alpha/NO.029', ?)`
        ).run(`/inbox/NO.029-${idx}.7z`, `NO.029-${idx}.7z`, `sha-29-${idx}`, JSON.stringify({ retainedOriginalCount: countVal }));
      }

      // --- Target 3 fixtures ---
      // Collection C1 (partial): child B1 already completed, child B2 stuck in needs_review with 1/1 completed -> BOTH B2 & C1 MUST converge!
      const p1 = buildPlan('batch-done', 'k1');
      const p2 = buildPlan('batch-stuck', 'k2');
      const p3 = buildPlan('batch-incomplete', 'k3');
      for (const [pid, payload] of [
        ['batch-done', p1],
        ['batch-stuck', p2],
        ['batch-incomplete', p3]
      ] as const) {
        db.prepare('INSERT INTO archive_local_admission_plans (plan_id, content_hash, payload_json) VALUES (?, ?, ?)').run(
          pid,
          createHash('sha256').update(payload).digest('hex'),
          payload
        );
      }
      db.prepare(
        `INSERT INTO local_admission_web_collections (id, state, created_at, updated_at, confirmed_json, error)
         VALUES
           ('col-converge', 'partial', ?, ?, '{"ok":true}', 'stale error'),
           ('col-keep-partial', 'partial', ?, ?, '{"ok":true}', 'still planned')`
      ).run(NOW, NOW, NOW, NOW);
      db.prepare(
        `INSERT INTO local_admission_web_batches (id, creator_id, input_root, state, created_at, updated_at, error, context_json, confirmed_json)
         VALUES
           ('batch-done', 1, '/waiting/Alpha', 'completed', ?, ?, NULL, '{}', ?),
           ('batch-stuck', 1, '/waiting/Alpha', 'needs_review', ?, ?, 'stuck error', '{}', ?),
           ('batch-incomplete', 1, '/waiting/Alpha', 'needs_review', ?, ?, 'has planned item', '{}', ?),
           ('batch-draft', 1, '/waiting/Alpha', 'draft', ?, ?, NULL, '{}', NULL),
           ('batch-skipped', 1, '/waiting/Alpha', 'completed', ?, ?, NULL, '{}', '{"skippedAll":true}')`
      ).run(NOW, NOW, p1, NOW, NOW, p2, NOW, NOW, p3, NOW, NOW, NOW, NOW);
      db.prepare(
        `INSERT INTO local_admission_web_collection_batches (collection_id, batch_id, position)
         VALUES
           ('col-converge', 'batch-done', 0),
           ('col-converge', 'batch-stuck', 1),
           ('col-keep-partial', 'batch-incomplete', 0)`
      ).run();
      db.prepare(
        `INSERT INTO local_admission_web_items (batch_id, item_key, position, summary_json, preview_json, action)
         VALUES
           ('batch-done', 'k1', 0, '{}', ?, 'new'),
           ('batch-stuck', 'k2', 0, '{}', ?, 'new'),
           ('batch-incomplete', 'k3', 0, '{}', ?, 'new'),
           ('batch-draft', 'k4', 0, '{}', ?, 'defer'),
           ('batch-skipped', 'k5', 0, '{}', ?, 'skip')`
      ).run(bigPreview, bigPreview, bigPreview, bigPreview, bigPreview);
      db.prepare(
        `INSERT INTO archive_local_admission_items (plan_id, item_key, state, manifest_json)
         VALUES
           ('batch-done', 'k1', 'completed', ?),
           ('batch-stuck', 'k2', 'completed', ?),
           ('batch-incomplete', 'k3', 'planned', ?)`
      ).run(JSON.stringify(sampleManifest), JSON.stringify(sampleManifest), JSON.stringify(sampleManifest));

      // --- Target 4 scan_runs fixtures ---
      // 230 scan_runs: id=1 on volume 2 (completed), id=2..11 failed issues, id=12..229 completed on volume 1, id=230 running
      db.prepare(
        `INSERT INTO scan_runs (id, started_at, finished_at, status, scanned_files, new_files, updated_files, removed_files, volume_id)
         VALUES (1, ?, ?, 'completed', 10, 0, 0, 0, 2)`
      ).run(NOW, NOW);
      for (let i = 2; i <= 11; i += 1) {
        db.prepare(
          `INSERT INTO scan_runs (id, started_at, finished_at, status, scanned_files, new_files, updated_files, removed_files, volume_id, error_text)
           VALUES (?, ?, ?, 'failed', 1, 0, 0, 0, 1, 'err')`
        ).run(i, NOW, NOW);
      }
      for (let i = 12; i <= 229; i += 1) {
        db.prepare(
          `INSERT INTO scan_runs (id, started_at, finished_at, status, scanned_files, new_files, updated_files, removed_files, volume_id)
           VALUES (?, ?, ?, 'completed', 1, 0, 0, 0, 1)`
        ).run(i, NOW, NOW);
      }
      db.prepare(
        `INSERT INTO scan_runs (id, started_at, finished_at, status, scanned_files, new_files, updated_files, removed_files, volume_id)
         VALUES (230, ?, NULL, 'running', 0, 0, 0, 0, 1)`
      ).run(NOW);
      db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?), (?, ?)').run(
        `${SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX}12`,
        `${NOW}/${NOW}`,
        `${SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX}11`,
        `${NOW}/${NOW}`
      );
      db.exec('COMMIT');

      needsAcquisitionBefore = Number(
        (
          db
            .prepare(`SELECT COUNT(*) AS cnt FROM archive_catalog_source_works s WHERE s.is_active = 1 AND ${sourceNeedsAcquisitionSql('s')}`)
            .get() as { cnt: number }
        ).cnt
      );
      const planHash = createHash('sha256');
      for (const r of db.prepare('SELECT plan_id, content_hash, payload_json FROM archive_local_admission_plans ORDER BY plan_id').all()) {
        planHash.update(`${r.plan_id}\0${r.content_hash}\0${r.payload_json}\n`);
      }
      plansBeforeSha = planHash.digest('hex');
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw err;
    } finally {
      db.close();
    }

    // Apply migration 000043!
    const through043 = await copyMigrationsThrough(path.join(root, 'mig-043-target'), '000043');
    const up043 = spawnSync(dbmateBin, ['--url', dbUrl, '--migrations-dir', through043, ...TEST_DBMATE_FLAGS, '--no-dump-schema', 'up'], {
      encoding: 'utf8'
    });
    expect(up043.status, up043.stderr).toBe(0);

    db = new DatabaseSync(dbPath);
    try {
      expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      // Target 1 assertions: P1 Red Line -> ZERO synthetic work_decisions, ZERO false acquisition gaps!
      expect(db.prepare('SELECT COUNT(*) AS cnt FROM archive_catalog_work_decisions').get()).toEqual({ cnt: 0 });
      const needsAcquisitionAfter = Number(
        (
          db
            .prepare(`SELECT COUNT(*) AS cnt FROM archive_catalog_source_works s WHERE s.is_active = 1 AND ${sourceNeedsAcquisitionSql('s')}`)
            .get() as { cnt: number }
        ).cnt
      );
      expect(needsAcquisitionAfter).toBe(needsAcquisitionBefore);
      expect(
        db
          .prepare(`SELECT ${legacyLocalCoverageSql('s')} AS covered FROM archive_catalog_source_works s WHERE s.id = 1`)
          .get()
      ).toEqual({ covered: 1 });

      // W1 & W2 promoted cleanly; inactive sibling 103 untouched!
      expect(db.prepare('SELECT post_id, identity_policy FROM archive_catalog_local_works WHERE id = 101').get()).toEqual({
        post_id: 1001,
        identity_policy: 'manual'
      });
      expect(db.prepare('SELECT primary_local_work_id, title_policy FROM archive_catalog_works WHERE id = 1').get()).toEqual({
        primary_local_work_id: 101,
        title_policy: 'manual'
      });
      expect(db.prepare('SELECT post_id, identity_policy FROM archive_catalog_local_works WHERE id = 102').get()).toEqual({
        post_id: 1002,
        identity_policy: 'manual'
      });
      expect(db.prepare('SELECT primary_local_work_id, title_policy FROM archive_catalog_works WHERE id = 2').get()).toEqual({
        primary_local_work_id: 102,
        title_policy: 'manual'
      });
      expect(db.prepare('SELECT post_id, identity_policy, is_active FROM archive_catalog_local_works WHERE id = 103').get()).toEqual({
        post_id: null,
        identity_policy: 'auto',
        is_active: 0
      });

      // Fail-closed skips (W3..W8) ALL remained auto + post_id NULL!
      for (const skippedLocalId of [104, 105, 106, 107, 108, 110]) {
        expect(
          db.prepare('SELECT post_id, identity_policy FROM archive_catalog_local_works WHERE id = ?').get(skippedLocalId)
        ).toEqual({ post_id: null, identity_policy: 'auto' });
      }

      // Target 2 assertions: retained_original_count persisted & survives DELETE FROM local_ingest_jobs!
      const retainedBeforeDelete = db
        .prepare('SELECT id, retained_original_count FROM archive_catalog_local_works WHERE id BETWEEN 200 AND 209 ORDER BY id')
        .all() as Array<{ id: number; retained_original_count: number | null }>;
      expect(retainedBeforeDelete.map((r) => r.retained_original_count)).toEqual([5, 6, 2, 1, 20, 1, 0, null]);

      const builder = new ResourceCatalogBuilder(db);
      const snapBeforeDelete = builder.generate(1);
      const getRetainedFromSnap = (snap: ReturnType<ResourceCatalogBuilder['generate']>) =>
        [20, 21, 22, 23, 24, 25, 26, 29].map((wid) => snap.copies.get(wid)?.[0]?.retainedOriginalCount ?? null);
      expect(getRetainedFromSnap(snapBeforeDelete)).toEqual([5, 6, 2, 1, 20, 1, 0, null]);

      // Simulate Stage B: delete ALL local_ingest_jobs!
      db.exec('DELETE FROM local_ingest_jobs');
      const snapAfterDelete = builder.generate(1);
      expect(getRetainedFromSnap(snapAfterDelete)).toEqual([5, 6, 2, 1, 20, 1, 0, null]);
      const retainedSum = [20, 21, 22, 23, 24, 25].reduce(
        (acc, wid) => acc + (snapAfterDelete.copies.get(wid)?.[0]?.retainedOriginalCount ?? 0),
        0
      );
      expect(retainedSum).toBe(35);

      // Verify dirty trigger on retained_original_count updates resource_catalog_state.generation!
      const genBefore = Number(
        (db.prepare('SELECT generation FROM resource_catalog_state WHERE creator_id = 1').get() as { generation: number }).generation
      );
      db.prepare('UPDATE archive_catalog_local_works SET retained_original_count = 7 WHERE id = 200').run();
      const genAfter = Number(
        (db.prepare('SELECT generation FROM resource_catalog_state WHERE creator_id = 1').get() as { generation: number }).generation
      );
      expect(genAfter).toBeGreaterThan(genBefore);

      // Target 3 assertions: convergence + lossless JSON reclamation + immutable plans!
      expect(db.prepare("SELECT state, error, confirmed_json FROM local_admission_web_batches WHERE id = 'batch-stuck'").get()).toEqual({
        state: 'completed',
        error: null,
        confirmed_json: CONFIRMED_PLAN_REF_JSON
      });
      expect(db.prepare("SELECT state, error FROM local_admission_web_collections WHERE id = 'col-converge'").get()).toEqual({
        state: 'completed',
        error: null
      });
      expect(db.prepare("SELECT state, error FROM local_admission_web_batches WHERE id = 'batch-incomplete'").get()).toEqual({
        state: 'needs_review',
        error: 'has planned item'
      });
      expect(db.prepare("SELECT state FROM local_admission_web_collections WHERE id = 'col-keep-partial'").get()).toEqual({
        state: 'partial'
      });
      expect(db.prepare("SELECT confirmed_json FROM local_admission_web_batches WHERE id = 'batch-done'").get()).toEqual({
        confirmed_json: CONFIRMED_PLAN_REF_JSON
      });
      expect(db.prepare("SELECT confirmed_json FROM local_admission_web_batches WHERE id = 'batch-skipped'").get()).toEqual({
        confirmed_json: '{"skippedAll":true}'
      });
      expect(db.prepare("SELECT manifest_json FROM archive_local_admission_items WHERE plan_id = 'batch-done'").get()).toEqual({
        manifest_json: '[]'
      });
      expect(db.prepare("SELECT manifest_json FROM archive_local_admission_items WHERE plan_id = 'batch-stuck'").get()).toEqual({
        manifest_json: '[]'
      });
      expect(
        JSON.parse(
          String(
            (db.prepare("SELECT manifest_json FROM archive_local_admission_items WHERE plan_id = 'batch-incomplete'").get() as { manifest_json: string })
              .manifest_json
          )
        )
      ).toHaveLength(10);
      expect(
        db.prepare("SELECT preview_json FROM local_admission_web_items WHERE batch_id = 'batch-done'").get()
      ).toEqual({ preview_json: null });
      expect(
        db.prepare("SELECT preview_json FROM local_admission_web_items WHERE batch_id = 'batch-incomplete'").get()
      ).toEqual({ preview_json: null });
      expect(
        db.prepare("SELECT preview_json FROM local_admission_web_items WHERE batch_id = 'batch-draft'").get()
      ).toEqual({ preview_json: bigPreview });

      const planHashAfter = createHash('sha256');
      for (const r of db.prepare('SELECT plan_id, content_hash, payload_json FROM archive_local_admission_plans ORDER BY plan_id').all()) {
        planHashAfter.update(`${r.plan_id}\0${r.content_hash}\0${r.payload_json}\n`);
      }
      expect(planHashAfter.digest('hex')).toBe(plansBeforeSha);

      // Target 4 scan_runs assertions: running (230), Vol 2 latest (1), top 10 failed (2..11), latest 200 (31..230) preserved!
      const remainingScanIds = (db.prepare('SELECT id FROM scan_runs ORDER BY id').all() as Array<{ id: number }>).map((r) => Number(r.id));
      expect(remainingScanIds).toContain(1); // Volume 2 latest completed preserved
      expect(remainingScanIds).toContain(2); // Top 10 issues preserved
      expect(remainingScanIds).toContain(11);
      expect(remainingScanIds).toContain(229); // Latest finished preserved
      expect(remainingScanIds).toContain(230); // Running scan preserved
      expect(remainingScanIds).not.toContain(12); // Old non-issue completed scan pruned
      expect(remainingScanIds).not.toContain(30);
      expect(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(`${SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX}12`)).toBeUndefined();
      expect(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(`${SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX}11`)).toBeTruthy();
    } finally {
      db.close();
    }
  }, 30_000);

  it('Target 1 regeneration closure: ArchiveCatalogService promotes newly indexed matched copies and retains them even after external sources are deleted', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-phase1-regen-'));
    tempRoots.push(root);
    const workDir = path.join(root, 'Alpha', 'NO.050 Summer');
    await fs.mkdir(workDir, { recursive: true });
    await fs.writeFile(path.join(workDir, '001.jpg'), Buffer.from('jpg'));

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedVolume(db, 1, root, 'primary');
      seedCreator(db, 1, 'Alpha');
      const catalog = new ArchiveCatalogService(db);
      const now = '2026-09-01T00:00:00.000Z';
      const colId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_collections (
               creator_id, source, source_collection_id, title, observed_at, is_active, created_at, updated_at
             ) VALUES (1, 'costuan', 'col-regen', 'Alpha Col', ?, 1, ?, ?)`
          )
          .run(now, now, now).lastInsertRowid
      );
      const regenWorkId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at)
             VALUES (1, 'Summer', ?, ?)`
          )
          .run(now, now).lastInsertRowid
      );
      db.prepare(
        `INSERT INTO archive_catalog_source_works (
           work_id, collection_id, source, source_work_id, source_order, source_order_label,
           source_title, raw_title, is_active, first_seen_at, last_seen_at
         ) VALUES (?, ?, 'costuan', 'NO.050', 50, 'NO.050', 'Summer', 'Alpha NO.050 Summer', 1, ?, ?)`
      ).run(regenWorkId, colId, now, now);

      // 1. Before gallery Post exists -> matched safely with post_id=NULL (fail-closed, never fabricates post_id)
      await catalog.reconcileLocalCreators({ rootPath: root, creators: [{ creatorId: 1, folderName: 'Alpha' }] });
      const beforePost = db
        .prepare("SELECT id, work_id, post_id, identity_policy FROM archive_catalog_local_works WHERE relative_path = 'NO.050 Summer'")
        .get() as { id: number; work_id: number; post_id: number | null; identity_policy: string };
      expect(beforePost.work_id).toBeGreaterThan(0);
      expect(beforePost.post_id).toBeNull();

      // 2. Once gallery Post + usable image exist -> reconcile automatically binds post_id + promotes manual + primary + title_policy='manual' with 0 work_decisions!
      seedFolder(db, 10, 'alpha', 'Alpha', 1, 'normal');
      seedPostWithImage(db, 5001, 10, 'Alpha/NO.050 Summer', 50001);
      await catalog.reconcileLocalCreators({ rootPath: root, creators: [{ creatorId: 1, folderName: 'Alpha' }] });

      const afterPost = db
        .prepare('SELECT id, work_id, post_id, identity_policy FROM archive_catalog_local_works WHERE id = ?')
        .get(beforePost.id) as { id: number; work_id: number; post_id: number | null; identity_policy: string };
      expect(afterPost).toEqual({
        id: beforePost.id,
        work_id: beforePost.work_id,
        post_id: 5001,
        identity_policy: 'manual'
      });
      expect(db.prepare('SELECT primary_local_work_id, title_policy FROM archive_catalog_works WHERE id = ?').get(beforePost.work_id)).toEqual({
        primary_local_work_id: beforePost.id,
        title_policy: 'manual'
      });
      expect(db.prepare('SELECT COUNT(*) AS cnt FROM archive_catalog_work_decisions').get()).toEqual({ cnt: 0 });

      // 3. Simulate Stage B: delete ALL archive_catalog_source_works and rescan -> binding MUST remain 100% preserved!
      db.exec('DELETE FROM archive_catalog_source_works');
      await catalog.reconcileLocalCreators({ rootPath: root, creators: [{ creatorId: 1, folderName: 'Alpha' }] });
      expect(db.prepare('SELECT id, work_id, post_id, identity_policy, match_status FROM archive_catalog_local_works WHERE id = ?').get(beforePost.id)).toEqual({
        id: beforePost.id,
        work_id: beforePost.work_id,
        post_id: 5001,
        identity_policy: 'manual',
        match_status: 'matched'
      });

      // 4. Red-team parity checks for WorkIdentityService.tryAttachUniqueUsablePost():
      const identity = new WorkIdentityService(db);
      const localFolder = db
        .prepare('SELECT id, root_path FROM archive_catalog_local_creator_folders WHERE creator_id = 1')
        .get() as { id: number; root_path: string };
      const localFolderId = Number(localFolder.id);
      const storedRoot = localFolder.root_path;

      // 4a: Multi-active-copy Work MUST fail closed (never auto-promoted on reconcile or direct tryAttachUniqueUsablePost).
      db.prepare("INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy) VALUES (901, 1, 'Multi Copy Runtime', 'auto')").run();
      seedPostWithImage(db, 9001, 10, 'Alpha/MultiA', 90001);
      seedPostWithImage(db, 9002, 10, 'Alpha/MultiB', 90002);
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, is_active, scanned_at)
         VALUES
           (9101, ?, 901, 'auto', NULL, 'MultiA', ?, 'MultiA', 1, 100, 'matched', 1, ?),
           (9102, ?, 901, 'auto', NULL, 'MultiB', ?, 'MultiB', 1, 100, 'matched', 1, ?)`
      ).run(localFolderId, path.join(storedRoot, 'Alpha', 'MultiA'), NOW, localFolderId, path.join(storedRoot, 'Alpha', 'MultiB'), NOW);
      expect(identity.tryAttachUniqueUsablePost(9101)).toBe(false);
      expect(identity.tryAttachUniqueUsablePost(9102)).toBe(false);
      expect(db.prepare('SELECT post_id, identity_policy FROM archive_catalog_local_works WHERE id IN (9101, 9102) ORDER BY id').all()).toEqual([
        { post_id: null, identity_policy: 'auto' },
        { post_id: null, identity_policy: 'auto' }
      ]);

      // 4b: Mixed-case competing Post on same volume ('Alpha/MixedCase' vs 'Alpha/Mixedcase') MUST fail closed!
      db.prepare("INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy) VALUES (902, 1, 'Mixed Case', 'auto')").run();
      seedPostWithImage(db, 9003, 10, 'Alpha/MixedCase', 90003);
      seedPostWithImage(db, 9004, 10, 'Alpha/Mixedcase', 90004);
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, is_active, scanned_at)
         VALUES (9103, ?, 902, 'auto', NULL, 'MixedCase', ?, 'MixedCase', 1, 100, 'matched', 1, ?)`
      ).run(localFolderId, path.join(storedRoot, 'Alpha', 'MixedCase'), NOW);
      expect(identity.tryAttachUniqueUsablePost(9103)).toBe(false);
      expect(db.prepare('SELECT post_id, identity_policy FROM archive_catalog_local_works WHERE id = 9103').get()).toEqual({
        post_id: null,
        identity_policy: 'auto'
      });

      // 4c: Active sibling local work in same creator folder resolving to same case-folded path MUST fail closed!
      db.prepare("INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy) VALUES (903, 1, 'Sib Collision', 'auto')").run();
      seedPostWithImage(db, 9005, 10, 'Alpha/SibWork', 90005);
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, is_active, scanned_at)
         VALUES
           (9104, ?, 903, 'auto', NULL, 'SibWork', ?, 'SibWork', 1, 100, 'matched', 1, ?),
           (9105, ?, NULL, 'auto', NULL, 'Alpha/SibWork', ?, 'SibWork', 1, 100, 'unmatched', 1, ?)`
      ).run(localFolderId, path.join(storedRoot, 'Alpha', 'SibWork'), NOW, localFolderId, path.join(storedRoot, 'Alpha', 'SibWork'), NOW);
      expect(identity.tryAttachUniqueUsablePost(9104)).toBe(false);
      expect(db.prepare('SELECT post_id, identity_policy FROM archive_catalog_local_works WHERE id = 9104').get()).toEqual({
        post_id: null,
        identity_policy: 'auto'
      });

      // 4d: Case-insensitive creator-folder prefix ('alpha/PrefixedCase' on folder 'Alpha') resolves cleanly without duplicating prefix!
      db.prepare("INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy) VALUES (904, 1, 'Prefixed Case', 'auto')").run();
      seedPostWithImage(db, 9006, 10, 'Alpha/PrefixedCase', 90006);
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, is_active, scanned_at)
         VALUES (9106, ?, 904, 'auto', NULL, 'alpha/PrefixedCase', ?, 'PrefixedCase', 1, 100, 'matched', 1, ?)`
      ).run(localFolderId, path.join(storedRoot, 'Alpha', 'PrefixedCase'), NOW);
      expect(identity.tryAttachUniqueUsablePost(9106)).toBe(true);
      expect(db.prepare('SELECT post_id, identity_policy FROM archive_catalog_local_works WHERE id = 9106').get()).toEqual({
        post_id: 9006,
        identity_policy: 'manual'
      });

      // 4e (P1-1): Non-ASCII full-width / accented uppercase competing Posts ('Alpha/Ｒｅ：ゼロ' vs 'alpha/Ｒｅ：ゼロ')
      // MUST fail closed cleanly (both SQL sides use SQLite lower(), never mixing JS Unicode toLowerCase with SQLite lower()).
      db.prepare("INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy) VALUES (905, 1, 'Fullwidth ReZero', 'auto')").run();
      seedPostWithImage(db, 9007, 10, 'Alpha/Ｒｅ：ゼロ', 90007);
      seedPostWithImage(db, 9008, 10, 'alpha/Ｒｅ：ゼロ', 90008);
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, is_active, scanned_at)
         VALUES (9107, ?, 905, 'auto', NULL, 'Ｒｅ：ゼロ', ?, 'Ｒｅ：ゼロ', 1, 100, 'matched', 1, ?)`
      ).run(localFolderId, path.join(storedRoot, 'Alpha', 'Ｒｅ：ゼロ'), NOW);
      expect(identity.tryAttachUniqueUsablePost(9107)).toBe(false);
      expect(db.prepare('SELECT post_id, identity_policy FROM archive_catalog_local_works WHERE id = 9107').get()).toEqual({
        post_id: null,
        identity_policy: 'auto'
      });
    } finally {
      db.close();
    }
  });

  it('Target 1 (P1-2): reconcileLocalRoot and tryAttachUniqueUsablePost never prematurely bind post_id or primary_local_work_id for in-flight/needs_review admission items', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-phase1-p1-2-'));
    tempRoots.push(root);
    const inFlightDir = path.join(root, 'Alpha', 'InFlightAdmission');
    const pendingReviewDir = path.join(root, 'Alpha', 'PendingReviewItem');
    await fs.mkdir(inFlightDir, { recursive: true });
    await fs.mkdir(pendingReviewDir, { recursive: true });
    await fs.writeFile(path.join(inFlightDir, '01.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    await fs.writeFile(path.join(pendingReviewDir, '01.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedVolume(db, 1, root, 'primary');
      seedCreator(db, 1, 'Alpha');
      seedFolder(db, 10, 'alpha', 'Alpha', 1, 'normal');

      const storedRoot = path.resolve(root);
      const localFolderId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_local_creator_folders (
               volume_id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at
             ) VALUES (1, 1, 10, ?, 'Alpha', ?, 'Alpha', 'matched', 1, ?)`
          )
          .run(storedRoot, path.join(storedRoot, 'Alpha'), NOW).lastInsertRowid
      );

      // Case (i): LocalFolderAdmissionService.registerLocal() creates manual/post_id=NULL row at move_intent (or halted at files_verified)
      db.prepare("INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy) VALUES (906, 1, 'InFlight Admission', 'manual')").run();
      seedPostWithImage(db, 9009, 10, 'Alpha/InFlightAdmission', 90009);
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, is_active, scanned_at)
         VALUES (9108, ?, 906, 'manual', NULL, 'InFlightAdmission', ?, 'InFlightAdmission', 1, 100, 'matched', 1, ?)`
      ).run(localFolderId, inFlightDir, NOW);

      // Case (ii): Even an 'auto' row referenced by a non-completed archive_local_admission_items row ('files_verified')
      db.prepare("INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy) VALUES (907, 1, 'Pending Review Item', 'auto')").run();
      seedPostWithImage(db, 9010, 10, 'Alpha/PendingReviewItem', 90010);
      db.prepare(
        `INSERT INTO archive_catalog_local_works (id, local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path, folder_name, image_count, total_bytes, match_status, is_active, scanned_at)
         VALUES (9109, ?, 907, 'auto', NULL, 'PendingReviewItem', ?, 'PendingReviewItem', 1, 100, 'matched', 1, ?)`
      ).run(localFolderId, pendingReviewDir, NOW);
      db.prepare(
        `INSERT INTO archive_local_admission_plans (plan_id, content_hash, payload_json)
         VALUES ('plan-p1-2', 'h-p1-2', '{"version":1,"planId":"plan-p1-2","items":[]}')`
      ).run();
      db.prepare(
        `INSERT INTO archive_local_admission_items (plan_id, item_key, state, manifest_json, work_id, local_work_id)
         VALUES ('plan-p1-2', 'k-fv', 'files_verified', '[]', 907, 9109)`
      ).run();

      const identity = new WorkIdentityService(db);
      const catalog = new ArchiveCatalogService(db);
      expect(identity.tryAttachUniqueUsablePost(9108)).toBe(false);
      expect(identity.tryAttachUniqueUsablePost(9109)).toBe(false);
      await catalog.reconcileLocalRoot(storedRoot);

      expect(db.prepare('SELECT post_id, identity_policy FROM archive_catalog_local_works WHERE id = 9108').get()).toEqual({
        post_id: null,
        identity_policy: 'manual'
      });
      expect(db.prepare('SELECT primary_local_work_id FROM archive_catalog_works WHERE id = 906').get()).toEqual({
        primary_local_work_id: null
      });
      expect(db.prepare('SELECT post_id, identity_policy FROM archive_catalog_local_works WHERE id = 9109').get()).toEqual({
        post_id: null,
        identity_policy: 'auto'
      });
      expect(db.prepare('SELECT primary_local_work_id FROM archive_catalog_works WHERE id = 907').get()).toEqual({
        primary_local_work_id: null
      });
    } finally {
      db.close();
    }
  });

  it('Target 3 runtime E2E: clears preview_json on confirm, writes manifest_json="[]", compacts confirmed_json on completion, keeps repreview/items/apply working, and LocalReviewWebService converges needs_review -> completed', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-phase1-admission-e2e-'));
    tempRoots.push(root);
    const waiting = path.join(root, 'waiting');
    const gallery = path.join(root, 'gallery');
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COS_GALLERY_MODE', '1');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');
    for (const [k, dir] of Object.entries({
      DATA_ROOT: path.join(root, 'data'),
      DB_DIR: path.join(root, 'db'),
      GALLERY_ROOT: gallery,
      THUMBNAILS_DIR: path.join(root, 'thumbs'),
      PREVIEWS_DIR: path.join(root, 'previews'),
      LOCAL_ADMISSION_WAITING_ROOT: waiting
    })) {
      vi.stubEnv(k, dir);
      await fs.mkdir(dir, { recursive: true });
    }
    vi.resetModules();

    const { databaseManager } = await import('../src/db/database.js');
    closeCallbacks.push(() => databaseManager.close());
    const db = databaseManager.connection;
    const { localReviewWebSchemaSql } = await import('../src/db/local-review-web-schema.js');
    db.exec(localReviewWebSchemaSql);
    const { ManagedCreatorService } = await import('../src/services/managed-creator-service.js');
    const creatorId = new ManagedCreatorService(db, gallery).create({ name: 'Alpha', rating: 'R15', preference: 'liked' }).id;
    const { LocalAdmissionWebService } = await import('../src/services/local-admission-web-service.js');
    const { LocalFolderAdmissionService } = await import('../src/services/local-folder-admission-service.js');
    const { LocalReviewWebService } = await import('../src/services/local-review-web-service.js');

    const web = new LocalAdmissionWebService(db, gallery);
    await web.saveSettings(waiting);
    const parent = 'Alpha';
    const makeWorkDir = async (name: string, extra?: Record<string, Buffer>) => {
      const dir = path.join(waiting, parent, name);
      await fs.mkdir(dir, { recursive: true });
      await sharp({ create: { width: 16, height: 24, channels: 3, background: '#224466' } }).jpeg().toFile(path.join(dir, 'ok.jpg'));
      if (extra) {
        for (const [fname, bytes] of Object.entries(extra)) {
          await fs.writeFile(path.join(dir, fname), bytes);
        }
      }
      return dir;
    };

    // Part A: 1 selected + 1 deferred -> verify preview_json cleared, manifest_json='[]', confirmed_json=planRef, repreview works!
    await makeWorkDir('NO.001 Selected');
    await makeWorkDir('NO.002 Deferred');
    const draft = await web.preview({ creatorId, parent, directories: ['NO.001 Selected', 'NO.002 Deferred'] });
    const kSel = draft.items.find((i) => i.sourceRelativePath === 'NO.001 Selected')!.key;
    const kDef = draft.items.find((i) => i.sourceRelativePath === 'NO.002 Deferred')!.key;

    await web.execute(draft.id, {
      requestKey: randomUUID(),
      confirmed: true,
      acceptExistingVersion: true,
      actions: [
        { key: kSel, action: 'new', displayTitle: 'Custom Title 001', approvedAds: [], acceptSourceIds: [] },
        { key: kDef, action: 'defer', approvedAds: [], acceptSourceIds: [] }
      ]
    });
    await web.waitForIdle();

    expect(web.get(draft.id).state).toBe('completed');
    expect(db.prepare('SELECT COUNT(*) AS cnt FROM local_admission_web_items WHERE batch_id = ? AND preview_json IS NOT NULL').get(draft.id)).toEqual({
      cnt: 0
    });
    expect(db.prepare('SELECT manifest_json FROM archive_local_admission_items WHERE plan_id = ? AND item_key = ?').get(draft.id, kSel)).toEqual({
      manifest_json: '[]'
    });
    expect(db.prepare('SELECT confirmed_json FROM local_admission_web_batches WHERE id = ?').get(draft.id)).toEqual({
      confirmed_json: CONFIRMED_PLAN_REF_JSON
    });
    // items() & repreview() continue working seamlessly via archive_local_admission_plans.payload_json!
    const listedItems = web.items(draft.id).items;
    expect(listedItems.find((i) => i.key === kSel)).toMatchObject({ state: 'completed', nextAction: 'none' });
    const repreviewed = await web.repreview(draft.id, [kDef]);
    expect(repreviewed.state).toBe('draft');
    expect(repreviewed.items).toHaveLength(1);
    expect(repreviewed.items[0]?.sourceRelativePath).toBe('NO.002 Deferred');

    // Part B: Collection with a reviewable bad image -> enters needs_review -> LocalReviewWebService completes it -> batch & collection converge to completed!
    await makeWorkDir('NO.003 NeedsReview', { 'broken.jpg': Buffer.alloc(0) });
    const colDraft = await web.previewCollection({ scopes: [{ creatorId, parent, directories: ['NO.003 NeedsReview'] }] });
    const childBatchId = colDraft.batches[0]!.id;
    const reviewItemKey = web.items(childBatchId).items[0]!.key;
    await web.executeCollection(colDraft.id, {
      requestKey: randomUUID(),
      confirmed: true,
      batches: [
        {
          batchId: childBatchId,
          acceptExistingVersion: true,
          actions: [{ key: reviewItemKey, action: 'new', approvedAds: [], acceptSourceIds: [] }]
        }
      ]
    });
    await web.waitForIdle();

    expect(db.prepare('SELECT state FROM local_admission_web_batches WHERE id = ?').get(childBatchId)).toEqual({ state: 'needs_review' });
    expect(db.prepare('SELECT state FROM local_admission_web_collections WHERE id = ?').get(colDraft.id)).toEqual({ state: 'partial' });

    const reviewService = new LocalReviewWebService(db, {
      galleryRoot: gallery,
      admission: new LocalFolderAdmissionService(db, gallery)
    });
    const prepared = reviewService.create({
      creatorId,
      target: { kind: 'admission', planId: childBatchId, itemKey: reviewItemKey },
      requestKey: randomUUID()
    });
    await reviewService.wait(prepared.sessionId);
    expect(reviewService.get(prepared.sessionId).status).toBe('ready');

    reviewService.execute(prepared.sessionId, {
      requestKey: randomUUID(),
      confirmed: true,
      quarantineConfirmed: true,
      note: 'quarantine broken file',
      choices: [{ relativePath: 'broken.jpg', action: 'quarantine', reason: 'damaged' }]
    });
    await reviewService.wait(prepared.sessionId);
    expect(reviewService.get(prepared.sessionId).status).toBe('completed');

    // Batch AND parent collection automatically converged in DB!
    expect(db.prepare('SELECT state, error, confirmed_json FROM local_admission_web_batches WHERE id = ?').get(childBatchId)).toEqual({
      state: 'completed',
      error: null,
      confirmed_json: CONFIRMED_PLAN_REF_JSON
    });
    expect(db.prepare('SELECT state, error FROM local_admission_web_collections WHERE id = ?').get(colDraft.id)).toEqual({
      state: 'completed',
      error: null
    });

    // Part C: A failure during post-completion batch-state convergence MUST NOT downgrade the
    // already-completed review session back to 'failed'.
    await makeWorkDir('NO.004 ReviewFailSafe', { 'broken2.jpg': Buffer.alloc(0) });
    const draftC = await web.preview({ creatorId, parent, directories: ['NO.004 ReviewFailSafe'] });
    const keyC = draftC.items[0]!.key;
    await web.execute(draftC.id, {
      requestKey: randomUUID(),
      confirmed: true,
      acceptExistingVersion: true,
      actions: [{ key: keyC, action: 'new', approvedAds: [], acceptSourceIds: [] }]
    });
    await web.waitForIdle();
    expect(db.prepare('SELECT state FROM local_admission_web_batches WHERE id = ?').get(draftC.id)).toEqual({ state: 'needs_review' });

    const preparedC = reviewService.create({
      creatorId,
      target: { kind: 'admission', planId: draftC.id, itemKey: keyC },
      requestKey: randomUUID()
    });
    await reviewService.wait(preparedC.sessionId);
    expect(reviewService.get(preparedC.sessionId).status).toBe('ready');

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    db.exec(`
      CREATE TEMP TRIGGER fail_batch_converge
      BEFORE UPDATE ON local_admission_web_batches
      WHEN NEW.id = '${draftC.id}' AND NEW.state = 'completed'
      BEGIN
        SELECT RAISE(ABORT, 'simulated transient convergence failure');
      END;
    `);
    try {
      reviewService.execute(preparedC.sessionId, {
        requestKey: randomUUID(),
        confirmed: true,
        quarantineConfirmed: true,
        note: 'quarantine broken file 2',
        choices: [{ relativePath: 'broken2.jpg', action: 'quarantine', reason: 'damaged' }]
      });
      await reviewService.wait(preparedC.sessionId);
    } finally {
      db.exec('DROP TRIGGER IF EXISTS temp.fail_batch_converge');
    }
    expect(reviewService.get(preparedC.sessionId).status).toBe('completed');
    expect(errSpy).toHaveBeenCalled();
    expect(db.prepare('SELECT manifest_json FROM archive_local_admission_items WHERE plan_id = ? AND item_key = ?').get(draftC.id, keyC)).toEqual({
      manifest_json: '[]'
    });
  }, 30_000);

  it('Target 4: scanRunRepository.pruneOldRuns and placeRepository.hasVisiblePlaces enforce all safety boundaries', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-phase1-target4-'));
    tempRoots.push(root);
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('DATA_ROOT', path.join(root, 'data'));
    vi.stubEnv('DB_DIR', path.join(root, 'db'));
    vi.stubEnv('GALLERY_ROOT', path.join(root, 'gallery'));
    vi.stubEnv('THUMBNAILS_DIR', path.join(root, 'thumbs'));
    vi.stubEnv('PREVIEWS_DIR', path.join(root, 'previews'));
    await fs.mkdir(path.join(root, 'gallery'), { recursive: true });
    vi.resetModules();

    const { databaseManager } = await import('../src/db/database.js');
    closeCallbacks.push(() => databaseManager.close());
    const { placeRepository, scanRunRepository } = await import('../src/db/repositories.js');
    const db = databaseManager.connection;

    // 4A: hasVisiblePlaces()
    expect(placeRepository.hasVisiblePlaces()).toBe(false);
    seedFolder(db, 10, 'alpha', 'Alpha', 1, 'normal');
    db.prepare(
      `INSERT INTO places (id, slug, display_name, kind, source, is_approximate, created_at, updated_at)
       VALUES (1, 'tokyo', 'Tokyo', 'city', 'geonames', 0, ?, ?)`
    ).run(NOW, NOW);
    // Place row without visible posts -> still false!
    expect(placeRepository.hasVisiblePlaces()).toBe(false);
    db.prepare(
      `INSERT INTO posts (id, folder_id, place_id, source_path, post_type, sort_timestamp, is_deleted, is_trashed)
       VALUES (100, 10, 1, 'Alpha/Trip', 'single', 1700000000000, 0, 0)`
    ).run();
    expect(placeRepository.hasVisiblePlaces()).toBe(true);
    db.prepare('UPDATE posts SET is_trashed = 1 WHERE id = 100').run();
    expect(placeRepository.hasVisiblePlaces()).toBe(false);

    // 4B: scanRunRepository.pruneOldRuns()
    db.exec('BEGIN');
    try {
      seedVolume(db, 2, path.join(root, 'vol2'), 'vol2');
      db.prepare(
        `INSERT INTO scan_runs (id, started_at, finished_at, status, scanned_files, new_files, updated_files, removed_files, volume_id)
         VALUES (1, ?, ?, 'completed', 5, 0, 0, 0, 2)`
      ).run(NOW, NOW);
      for (let id = 2; id <= 25; id += 1) {
        db.prepare(
          `INSERT INTO scan_runs (id, started_at, finished_at, status, scanned_files, new_files, updated_files, removed_files, volume_id)
           VALUES (?, ?, ?, ?, 1, 0, 0, 0, 1)`
        ).run(id, NOW, id === 25 ? null : NOW, id === 25 ? 'running' : id === 3 ? 'failed' : 'completed');
      }
      db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?), (?, ?), (?, ?)').run(
        `${SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX}3`,
        `${NOW}/${NOW}`,
        `${SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX}4`,
        `${NOW}/${NOW}`,
        'scanner.acknowledgedXscan.4',
        'keep-unrelated'
      );
      db.exec('COMMIT');
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw err;
    }

    // NaN maxRetained falls back cleanly to default limit (200) instead of binding NULL/throwing.
    expect(scanRunRepository.pruneOldRuns({ maxRetained: Number.NaN, db })).toBe(0);

    const pruned = scanRunRepository.pruneOldRuns({ maxRetained: 5, db });
    expect(pruned).toBeGreaterThan(10);
    const ids = (db.prepare('SELECT id FROM scan_runs ORDER BY id').all() as Array<{ id: number }>).map((r) => Number(r.id));
    expect(ids).toContain(1); // Vol 2 latest completed preserved
    expect(ids).toContain(3); // Recent issue preserved
    expect(ids).toContain(24); // Latest completed preserved
    expect(ids).toContain(25); // Running scan preserved
    expect(ids).not.toContain(4); // Old normal completed scan pruned
    expect(scanRunRepository.latestCompleted()?.id).toBe(24);
    expect(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(`${SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX}3`)).toBeTruthy();
    expect(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(`${SCAN_ACKNOWLEDGEMENT_SETTING_PREFIX}4`)).toBeUndefined();
    // Unrelated key matching LIKE '_' wildcard MUST NEVER be deleted!
    expect(db.prepare("SELECT value FROM app_settings WHERE key = 'scanner.acknowledgedXscan.4'").get()).toEqual({ value: 'keep-unrelated' });
  });

  it('Target 4C: pruneCompletedUpstreamUnpackProvenance strictly guards in-flight/unrecycled/pending-admission/replay-window records and prunes only aged overflow', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedCreator(db, 1, 'Alpha');

      const nowMs = Date.parse('2026-12-17T00:00:00.000Z');
      const oldDay = (offsetDays: number) => new Date(nowMs - offsetDays * 86_400_000).toISOString();

      const seedJob = (
        id: number,
        status: string,
        cleanupStatus: string,
        updatedAt: string,
        fulfilledByPlanKey?: string
      ) => {
        db.prepare(
          `INSERT INTO upstream_unpack_jobs (
             id, creator_id, source, source_archive_path, source_archive_name, source_archive_size,
             source_archive_mtime, source_archive_sha256, status, cleanup_status, completed_at, created_at, updated_at
           ) VALUES (?, 1, 'ecytt', ?, ?, 100, 1000, ?, ?, ?, ?, ?, ?)`
        ).run(id, `/inbox/${id}.7z`, `${id}.7z`, `sha-${id}`, status, cleanupStatus, updatedAt, updatedAt, updatedAt);
        writeUpstreamUnpackProvenance(
          db,
          makeProvenance(id, {
            publishedAt: updatedAt,
            ...(fulfilledByPlanKey ? { fulfilledByPlanKey } : {})
          })
        );
      };

      // Seed immutable plans + items separating each protection mechanism independently (P2-5 & P2-4):
      const planJson = JSON.stringify({
        version: 1,
        planId: 'plan-p',
        confirmed: true,
        creatorId: 1,
        inputRoot: '/w',
        galleryRoot: '/g',
        creatorDirectory: 'Alpha',
        items: [
          { key: 'k-done' },
          { key: 'k-indexed', upstreamOrigin: { unpackJobId: 4 } },
          { key: 'k-item-only' }
        ]
      });
      db.prepare("INSERT INTO archive_local_admission_plans (plan_id, content_hash, payload_json) VALUES ('plan-p', 'h', ?)").run(planJson);
      db.prepare(
        `INSERT INTO archive_local_admission_items (plan_id, item_key, state, manifest_json)
         VALUES ('plan-p', 'k-done', 'completed', '[]'),
                ('plan-p', 'k-indexed', 'indexed', '[]'),
                ('plan-p', 'k-item-only', 'indexed', '[]')`
      ).run();

      // Unfinished web batch with compacted confirmed_json = '{"planRef":true}' backing job 7 ONLY (no fulfilledByPlanKey, no archive_local_admission_items row yet!)
      const planPendingBatchJson = JSON.stringify({
        version: 1,
        planId: 'plan-pending-ref',
        confirmed: true,
        creatorId: 1,
        inputRoot: '/w',
        galleryRoot: '/g',
        creatorDirectory: 'Alpha',
        items: [{ key: 'k-pending-ref', upstreamOrigin: { unpackJobId: 7 } }]
      });
      db.prepare("INSERT INTO archive_local_admission_plans (plan_id, content_hash, payload_json) VALUES ('plan-pending-ref', 'h-pr', ?)").run(
        planPendingBatchJson
      );
      db.prepare(
        `INSERT INTO local_admission_web_batches (id, creator_id, input_root, state, created_at, updated_at, context_json, confirmed_json)
         VALUES ('plan-pending-ref', 1, '/w', 'needs_review', ?, ?, '{}', '{"planRef":true}')`
      ).run(oldDay(90), oldDay(90));

      // Protected jobs (MUST NEVER BE PRUNED, and MUST NOT consume maxRetainedCompleted budget):
      seedJob(1, 'unpacked', 'not_ready', oldDay(90));
      seedJob(2, 'failed', 'not_ready', oldDay(90));
      seedJob(3, 'ingested', 'pending', oldDay(90), 'plan-p:k-done');
      // Job 4: NEWER (5d) + protected (item 'indexed') -> verifies protected jobs do NOT steal maxRetainedCompleted budget
      seedJob(4, 'ingested', 'recycled', oldDay(5), 'plan-p:k-indexed');
      // Job 5: genuinely completed+recycled inside 30-day replay window (10d)
      seedJob(5, 'ingested', 'recycled', oldDay(10), 'plan-p:k-done');
      // Job 6 (P2-5 isolated): AGED (90d), ONLY protected by fulfilledByPlanKey item state = 'indexed' (not in upstreamOrigin/unfinished batch)
      seedJob(6, 'ingested', 'recycled', oldDay(90), 'plan-p:k-item-only');
      // Job 7 (P2-4 + P2-5 isolated): AGED (90d), NO fulfilledByPlanKey, ONLY protected via unfinished web batch with confirmed_json = '{"planRef":true}'
      seedJob(7, 'ingested', 'recycled', oldDay(90));
      // Job 8 (P2-4 malformed timestamp): AGED (90d) publishedAt/completed_at, but malformed non-empty updated_at -> MUST fail closed (retained!)
      seedJob(8, 'ingested', 'recycled', oldDay(90), 'plan-p:k-done');
      db.prepare("UPDATE upstream_unpack_jobs SET updated_at = 'corrupt-timestamp' WHERE id = 8").run();

      // Unrelated key matching LIKE '_' wildcard MUST NEVER be touched!
      db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run(
        'upstreamXunpack.provenance.v1:999',
        JSON.stringify(makeProvenance(999, { publishedAt: oldDay(100) }))
      );

      // Eligible completed+recycled+admission-completed jobs older than 30 days (ids 10..14, 14 newest):
      seedJob(10, 'ingested', 'recycled', oldDay(80), 'plan-p:k-done');
      seedJob(11, 'ingested', 'recycled', oldDay(70), 'plan-p:k-done');
      seedJob(12, 'ingested', 'recycled', oldDay(60), 'plan-p:k-done');
      seedJob(13, 'ingested', 'recycled', oldDay(50), 'plan-p:k-done');
      seedJob(14, 'ingested', 'recycled', oldDay(40), 'plan-p:k-done');

      // NaN maxRetainedCompleted falls back safely to default (200) -> deletes 0.
      expect(pruneCompletedUpstreamUnpackProvenance(db, { maxRetainedCompleted: Number.NaN, minAgeDays: 30, nowMs })).toBe(0);

      // maxRetainedCompleted = 3 (keeps newest 3 genuinely eligible: job 8 [unknown/malformed timestamp -> newest],
      // job 5 [10d], and job 14 [40d], while protected jobs 4/6/7 do NOT steal budget, plus protects 1/2/3).
      // Eligible overflow older than 30d = jobs 10, 11, 12, 13 -> exact 4 pruned!
      const deleted = pruneCompletedUpstreamUnpackProvenance(db, {
        maxRetainedCompleted: 3,
        minAgeDays: 30,
        nowMs
      });
      expect(deleted).toBe(4);

      for (const keptId of [1, 2, 3, 4, 5, 6, 7, 8, 14]) {
        expect(readUpstreamUnpackProvenance(db, keptId), `job ${keptId} must be retained`).not.toBeNull();
      }
      for (const prunedId of [10, 11, 12, 13]) {
        expect(readUpstreamUnpackProvenance(db, prunedId), `job ${prunedId} must be pruned`).toBeNull();
      }
      // Verify unrelated app_settings untouched and remaining exact-prefix key count exact
      expect(db.prepare("SELECT value FROM app_settings WHERE key = 'upstreamXunpack.provenance.v1:999'").get()).toBeTruthy();
      const remainingKeys = db
        .prepare('SELECT key FROM app_settings WHERE substr(key, 1, length(?)) = ?')
        .all(UPSTREAM_UNPACK_PROVENANCE_SETTING_PREFIX, UPSTREAM_UNPACK_PROVENANCE_SETTING_PREFIX);
      expect(remainingKeys).toHaveLength(9);
    } finally {
      db.close();
    }
  });
});
