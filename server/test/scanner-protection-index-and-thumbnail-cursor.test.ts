import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createFingerprint,
  getMediaTypeFromExtension,
  getMimeTypeFromExtension,
  getPreviewRelativePath,
  getThumbnailRelativePath
} from '../src/utils/image-utils.js';

type AppConfigModule = typeof import('../src/config/env.js');
type DatabaseModule = typeof import('../src/db/database.js');
type RepositoriesModule = typeof import('../src/db/repositories.js');
type ScannerServiceModule = typeof import('../src/services/scanner-service.js');
type StorageServiceModule = typeof import('../src/services/storage-service.js');
type SchemaModule = typeof import('../src/db/schema.js');
type SchemaCompatModule = typeof import('../src/db/schema-compat.js');

const generateThumbnailDerivativeMock = vi.fn();
const generateDerivativesMock = vi.fn();
const readMediaMetadataMock = vi.fn();

async function withPlatform<T>(platform: NodeJS.Platform, action: () => Promise<T> | T): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
    enumerable: true,
    writable: false
  });
  try {
    return await action();
  } finally {
    if (original) {
      Object.defineProperty(process, 'platform', original);
    }
  }
}

interface SqlInstrumentation {
  reset(): void;
  stats(): {
    prepareCount: number;
    queryExecCount: number;
    returnedRows: number;
    workRemovalQueryCount: number;
    workRemovalRows: number;
    mediaTrashQueryCount: number;
    mediaTrashRows: number;
    versionCheckCount: number;
    cursorQueryCount: number;
    cursorBatchSizes: number[];
  };
  restore(): void;
}

function instrumentDatabase(db: DatabaseSync): SqlInstrumentation {
  let prepareCount = 0;
  let queryExecCount = 0;
  let returnedRows = 0;
  let workRemovalQueryCount = 0;
  let workRemovalRows = 0;
  let mediaTrashQueryCount = 0;
  let mediaTrashRows = 0;
  let versionCheckCount = 0;
  let cursorQueryCount = 0;
  let cursorBatchSizes: number[] = [];

  const origPrepare = db.prepare.bind(db);
  const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
    prepareCount += 1;
    const stmt = origPrepare(sql);
    const isWorkRemoval = /FROM\s+work_removal_paths/i.test(sql);
    const isMediaTrash = /FROM\s+media_trash_entries/i.test(sql);
    const isVersionCheck = /pragma_data_version/i.test(sql);
    const isThumbnailCursor =
      /FROM\s+images\b/i.test(sql)
      && /id\s*>\s*\?\s*AND\s*(?:i\.)?id\s*<=\s*\?/i.test(sql)
      && /LIMIT\s*\?/i.test(sql);

    const origAll = stmt.all.bind(stmt);
    const origGet = stmt.get.bind(stmt);

    (stmt as unknown as { all: (...args: unknown[]) => unknown[] }).all = (...args: unknown[]) => {
      queryExecCount += 1;
      const rows = origAll(...(args as Parameters<typeof origAll>)) as unknown[];
      returnedRows += rows.length;
      if (isWorkRemoval) {
        workRemovalQueryCount += 1;
        workRemovalRows += rows.length;
      }
      if (isMediaTrash) {
        mediaTrashQueryCount += 1;
        mediaTrashRows += rows.length;
      }
      if (isVersionCheck) {
        versionCheckCount += 1;
      }
      if (isThumbnailCursor) {
        cursorQueryCount += 1;
        cursorBatchSizes.push(rows.length);
      }
      return rows;
    };

    (stmt as unknown as { get: (...args: unknown[]) => unknown }).get = (...args: unknown[]) => {
      queryExecCount += 1;
      const row = origGet(...(args as Parameters<typeof origGet>));
      if (row !== undefined) returnedRows += 1;
      if (isWorkRemoval) {
        workRemovalQueryCount += 1;
        if (row !== undefined) workRemovalRows += 1;
      }
      if (isMediaTrash) {
        mediaTrashQueryCount += 1;
        if (row !== undefined) mediaTrashRows += 1;
      }
      if (isVersionCheck) {
        versionCheckCount += 1;
      }
      return row;
    };

    return stmt;
  });

  return {
    reset() {
      prepareCount = 0;
      queryExecCount = 0;
      returnedRows = 0;
      workRemovalQueryCount = 0;
      workRemovalRows = 0;
      mediaTrashQueryCount = 0;
      mediaTrashRows = 0;
      versionCheckCount = 0;
      cursorQueryCount = 0;
      cursorBatchSizes = [];
    },
    stats() {
      return {
        prepareCount,
        queryExecCount,
        returnedRows,
        workRemovalQueryCount,
        workRemovalRows,
        mediaTrashQueryCount,
        mediaTrashRows,
        versionCheckCount,
        cursorQueryCount,
        cursorBatchSizes: [...cursorBatchSizes]
      };
    },
    restore() {
      prepareSpy.mockRestore();
    }
  };
}

function seedWorkRemovalPath(
  db: DatabaseSync,
  input: {
    id: number;
    creatorName?: string;
    workName?: string;
    relativePath: string;
    volumeId?: number | null;
    galleryRoot: string;
  }
): void {
  const creatorId = 900000 + Math.floor(input.id / 10000);
  const creatorName = input.creatorName ?? `Creator_${creatorId}`;
  const workName = input.workName ?? `Work_${input.id}`;

  db.prepare(
    `INSERT OR IGNORE INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id)
     VALUES(?, ?, ?, 'fixture', ?)`
  ).run(creatorId, creatorName, creatorName.toLowerCase(), `seed-${creatorId}`);
  db.prepare(
    `INSERT OR IGNORE INTO archive_catalog_local_creator_folders(id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at)
     VALUES(?, ?, NULL, ?, ?, ?, ?, 'matched', 'now')`
  ).run(
    creatorId,
    creatorId,
    input.galleryRoot,
    creatorName,
    path.join(input.galleryRoot, creatorName),
    creatorName
  );
  db.prepare(
    `INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(?, ?, ?)`
  ).run(input.id, creatorId, workName);
  db.prepare(
    `INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, match_status, scanned_at)
     VALUES(?, ?, ?, NULL, ?, ?, ?, 'matched', 'now')`
  ).run(
    input.id,
    creatorId,
    input.id,
    workName,
    path.join(input.galleryRoot, input.relativePath),
    workName
  );
  db.prepare(
    `INSERT INTO removal_operations(operation_id, kind, target_id, mode, state, payload_json, created_at, updated_at)
     VALUES(?, 'work', ?, 'trash', 'completed', '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
  ).run(`op-removal-${input.id}`, input.id);
  db.prepare(
    `INSERT INTO work_removals(work_id, state, operation_id, snapshot_json, created_at)
     VALUES(?, 'trashed', ?, '{}', '2026-01-01T00:00:00Z')`
  ).run(input.id, `op-removal-${input.id}`);

  if (input.volumeId === undefined) {
    db.prepare(
      `INSERT INTO work_removal_paths(work_id, local_work_id, volume_id, absolute_path, relative_path)
       VALUES(?, ?, 1, ?, ?)`
    ).run(input.id, input.id, path.join(input.galleryRoot, input.relativePath), input.relativePath);
  } else {
    db.prepare(
      `INSERT INTO work_removal_paths(work_id, local_work_id, volume_id, absolute_path, relative_path)
       VALUES(?, ?, ?, ?, ?)`
    ).run(
      input.id,
      input.id,
      input.volumeId,
      path.join(input.galleryRoot, input.relativePath),
      input.relativePath
    );
  }
}

describe.sequential('§8.1A protection index & §8.2c thumbnail cursor batching', () => {
  let tempRoot = '';
  let appConfig: AppConfigModule['appConfig'];
  let databaseManager: DatabaseModule['databaseManager'];
  let folderRepository: RepositoriesModule['folderRepository'];
  let imageRepository: RepositoriesModule['imageRepository'];
  let maintenanceRepository: RepositoriesModule['maintenanceRepository'];
  let scannerService: ScannerServiceModule['scannerService'];
  let VolumeProtectionIndex: ScannerServiceModule['VolumeProtectionIndex'];
  let THUMBNAIL_REBUILD_CURSOR_BATCH_SIZE: ScannerServiceModule['THUMBNAIL_REBUILD_CURSOR_BATCH_SIZE'];
  let storageService: StorageServiceModule['storageService'];
  let schemaSql: SchemaModule['schemaSql'];
  let tableHasColumn: SchemaCompatModule['tableHasColumn'];

  async function initEnv(options: { cosGalleryMode?: boolean; scanMediaErrorMode?: 'skip' | 'fail' } = {}) {
    databaseManager?.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
    generateThumbnailDerivativeMock.mockReset();
    generateDerivativesMock.mockReset();
    readMediaMetadataMock.mockReset();

    await fs.rm(tempRoot, { recursive: true, force: true });
    await fs.mkdir(tempRoot, { recursive: true });

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COS_GALLERY_MODE', options.cosGalleryMode === false ? '0' : '1');
    vi.stubEnv('DERIVATIVE_MODE', 'lazy');
    vi.stubEnv('SCAN_MEDIA_ERROR_MODE', options.scanMediaErrorMode ?? 'skip');
    vi.stubEnv('DATA_ROOT', path.join(tempRoot, 'data'));
    vi.stubEnv('GALLERY_ROOT', path.join(tempRoot, 'gallery'));
    vi.stubEnv('DB_DIR', path.join(tempRoot, 'db'));
    vi.stubEnv('THUMBNAILS_DIR', path.join(tempRoot, 'thumbnails'));
    vi.stubEnv('PREVIEWS_DIR', path.join(tempRoot, 'previews'));

    vi.doMock('../src/services/derivative-service.js', () => ({
      generateDerivatives: generateDerivativesMock,
      generateThumbnailDerivative: generateThumbnailDerivativeMock,
      readMediaMetadata: readMediaMetadataMock
    }));

    ({ appConfig } = await import('../src/config/env.js'));
    ({ databaseManager } = await import('../src/db/database.js'));
    ({ folderRepository, imageRepository, maintenanceRepository } = await import('../src/db/repositories.js'));
    ({ scannerService, VolumeProtectionIndex, THUMBNAIL_REBUILD_CURSOR_BATCH_SIZE } = await import(
      '../src/services/scanner-service.js'
    ));
    ({ storageService } = await import('../src/services/storage-service.js'));
    ({ schemaSql } = await import('../src/db/schema.js'));
    ({ tableHasColumn } = await import('../src/db/schema-compat.js'));

    await Promise.all([
      fs.mkdir(appConfig.galleryRoot, { recursive: true }),
      fs.mkdir(appConfig.thumbnailsDir, { recursive: true }),
      fs.mkdir(appConfig.previewsDir, { recursive: true })
    ]);
    maintenanceRepository.resetLibraryIndex();

    readMediaMetadataMock.mockImplementation(async () => ({
      width: 1200,
      height: 1600,
      displayOrientation: 1,
      durationMs: null,
      isAnimated: false,
      playbackStrategy: 'preview',
      takenAt: null,
      exif: null
    }));

    generateThumbnailDerivativeMock.mockImplementation(
      async (sourcePath: string, relativePath: string, _force?: boolean, targets?: { thumbnailPath?: string }) => {
        await fs.access(sourcePath);
        const thumbnailRelativePath = targets?.thumbnailPath ?? getThumbnailRelativePath(relativePath);
        const thumbnailAbsolutePath = path.join(appConfig.thumbnailsDir, thumbnailRelativePath);
        await fs.mkdir(path.dirname(thumbnailAbsolutePath), { recursive: true });
        await fs.writeFile(thumbnailAbsolutePath, `thumb:${relativePath}`);
        return {
          thumbnailPath: thumbnailRelativePath,
          generatedThumbnail: true
        };
      }
    );
  }

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-sec8-'));
  });

  beforeEach(async () => {
    await initEnv({ cosGalleryMode: true });
  });

  afterAll(async () => {
    databaseManager?.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  describe('Part 1 (§8.1A): Per-scan, per-volume invalidatable protection index', () => {
    it('keeps SQL query count and returned rows O(1) across 10,000 paths for 0, 100, and 1,000 work_removal_paths', async () => {
      const dummyFile = path.join(appConfig.galleryRoot, 'synthetic-stat-target.jpg');
      await fs.writeFile(dummyFile, 'synthetic-bytes');

      const folderBatches: Array<Array<{ absolutePath: string; relativePath: string }>> = [];
      const allPaths: string[] = [];
      for (let f = 1; f <= 50; f += 1) {
        const batch: Array<{ absolutePath: string; relativePath: string }> = [];
        for (let i = 1; i <= 200; i += 1) {
          const rel = `BenchCreator/Folder_${String(f).padStart(3, '0')}/img_${String(i).padStart(3, '0')}.jpg`;
          allPaths.push(rel);
          batch.push({ absolutePath: dummyFile, relativePath: rel });
        }
        folderBatches.push(batch);
      }

      const scannerAny = scannerService as unknown as {
        isManagedGalleryPath: (
          relativePath: string,
          volumeId?: number,
          protectionIndex?: InstanceType<typeof VolumeProtectionIndex>
        ) => boolean;
        statIndexedFiles: (
          files: Array<{ absolutePath: string; relativePath: string }>,
          errors: { add: (msg: string) => Promise<void> },
          captureIdentity?: boolean,
          volumeId?: number,
          protectionIndex?: InstanceType<typeof VolumeProtectionIndex>
        ) => Promise<{ activeRelativePaths: string[]; discoveredFiles: unknown[]; folderHadErrors: boolean }>;
      };

      for (const removalCount of [0, 100, 1000]) {
        const db = new DatabaseSync(path.join(tempRoot, `bench-${removalCount}.sqlite`));
        db.exec(schemaSql);
        const folderId = Number(
          db
            .prepare(`INSERT INTO folders(slug, name, folder_path, volume_id) VALUES('bench', 'BenchCreator', 'BenchCreator', 1)`)
            .run().lastInsertRowid
        );
        const postId = Number(
          db
            .prepare(`INSERT INTO posts(folder_id, source_path, sort_timestamp) VALUES(?, 'BenchCreator/TrashWork', 1)`)
            .run(folderId).lastInsertRowid
        );

        db.exec('BEGIN');
        for (let i = 1; i <= removalCount; i += 1) {
          seedWorkRemovalPath(db, {
            id: i,
            creatorName: 'BenchCreator',
            workName: `RemovedWork_${String(i).padStart(4, '0')}`,
            relativePath: `BenchCreator/RemovedWork_${String(i).padStart(4, '0')}`,
            volumeId: 1,
            galleryRoot: appConfig.galleryRoot
          });
        }
        for (let t = 1; t <= 20; t += 1) {
          const rel = `BenchCreator/Folder_001/trashed_${String(t).padStart(3, '0')}.jpg`;
          const imgId = Number(
            db
              .prepare(
                `INSERT INTO images(folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path)
                 VALUES(?, ?, '.jpg', ?, ?, 10, 10, 10, 'image/jpeg', ?, 1, 'now', ?, ?, ?)`
              )
              .run(
                folderId,
                `trashed_${t}.jpg`,
                rel,
                path.join(appConfig.galleryRoot, rel),
                `fp-trash-${t}`,
                t,
                `${rel}.t.webp`,
                `${rel}.p.webp`
              ).lastInsertRowid
          );
          db.prepare(
            `INSERT INTO media_trash_entries(image_id, post_id, original_position, original_post_type, original_order_json, active, trashed_at)
             VALUES(?, ?, ?, 'carousel', '[]', 1, 'now')`
          ).run(imgId, postId, t);
        }
        db.exec('COMMIT');

        const connSpy = vi.spyOn(databaseManager, 'connection', 'get').mockReturnValue(db);
        const inst = instrumentDatabase(db);
        try {
          // A) 10,000 isManagedGalleryPath checks with a scoped scan VolumeProtectionIndex
          inst.reset();
          const pathIndex = new VolumeProtectionIndex(db, 1);
          const t0 = performance.now();
          let matched = 0;
          for (const rel of allPaths) {
            if (scannerAny.isManagedGalleryPath(rel, 1, pathIndex)) {
              matched += 1;
            }
          }
          const pathElapsedMs = performance.now() - t0;
          const pathStats = inst.stats();

          expect(matched).toBe(0);
          expect(pathIndex.reloadCount).toBe(1);
          expect(pathStats.workRemovalQueryCount).toBe(1);
          expect(pathStats.workRemovalRows).toBe(removalCount);
          expect(pathStats.mediaTrashQueryCount).toBe(1);
          expect(pathStats.mediaTrashRows).toBe(20);
          expect(pathStats.prepareCount).toBeLessThanOrEqual(12);
          // 10,000 lookups should finish comfortably well under 500ms even on slow CI runners (baseline was 5,132ms!)
          expect(pathElapsedMs).toBeLessThan(500);

          // B) 50 folders x 200 files = 10,000 files through statIndexedFiles with scoped VolumeProtectionIndex
          inst.reset();
          const statIndex = new VolumeProtectionIndex(db, 1);
          let discoveredTotal = 0;
          const dummyErrors = { add: async () => {} };
          for (const batch of folderBatches) {
            const res = await scannerAny.statIndexedFiles(batch, dummyErrors, false, 1, statIndex);
            discoveredTotal += res.discoveredFiles.length;
          }
          const statStats = inst.stats();

          expect(discoveredTotal).toBe(10_000);
          expect(statIndex.reloadCount).toBe(1);
          expect(statStats.workRemovalQueryCount).toBe(1);
          expect(statStats.workRemovalRows).toBe(removalCount);
          expect(statStats.mediaTrashQueryCount).toBe(1);
          expect(statStats.mediaTrashRows).toBe(20);
          expect(statStats.prepareCount).toBeLessThanOrEqual(12);
          expect(statStats.returnedRows).toBeLessThan(removalCount + 400);
        } finally {
          inst.restore();
          connSpy.mockRestore();
          db.close();
        }
      }
    });

    it('accurately enforces removed dirs, supplementary-plane Unicode, platform case-folding, active media trash, sibling boundaries, multi-volume isolation, and legacy schemas', async () => {
      const db = databaseManager.connection;

      // Register a secondary volume (id=2) to verify strict per-volume isolation
      const vol2RootPath = path.join(tempRoot, 'vol2');
      db.prepare(
        `INSERT INTO storage_volumes(id, volume_uuid, slug, display_name, root_path, canonical_root_key, is_primary, is_enabled, is_default_ingest_target)
         VALUES(2, 'vol-2-uuid-test', 'vol-2', 'Volume 2', ?, ?, 0, 1, 0)`
      ).run(vol2RootPath, vol2RootPath.toLowerCase());

      // Seed Volume 1 removed work paths including supplementary-plane Unicode & non-canonical & legacy NULL volume_id
      seedWorkRemovalPath(db, { id: 1, relativePath: 'A/removed', volumeId: 1, galleryRoot: appConfig.galleryRoot });
      seedWorkRemovalPath(db, { id: 2, relativePath: 'A/set1', volumeId: 1, galleryRoot: appConfig.galleryRoot });
      seedWorkRemovalPath(db, { id: 3, relativePath: 'A/📷', volumeId: 1, galleryRoot: appConfig.galleryRoot });
      seedWorkRemovalPath(db, { id: 4, relativePath: 'A/𠮷', volumeId: 1, galleryRoot: appConfig.galleryRoot });
      seedWorkRemovalPath(db, {
        id: 5,
        relativePath: 'A/x/../canonical_removed/',
        volumeId: 1,
        galleryRoot: appConfig.galleryRoot
      });
      seedWorkRemovalPath(db, {
        id: 6,
        relativePath: 'A/legacy_null_vol',
        volumeId: null,
        galleryRoot: appConfig.galleryRoot
      });
      // Malformed empty/root paths must NEVER exclude the gallery root
      seedWorkRemovalPath(db, { id: 7, relativePath: '/', volumeId: 1, galleryRoot: appConfig.galleryRoot });
      seedWorkRemovalPath(db, { id: 8, relativePath: 'A/..', volumeId: 1, galleryRoot: appConfig.galleryRoot });

      // Seed active and inactive media_trash_entries on Vol 1
      const folderV1 = folderRepository.upsert({
        slug: 'a-keep',
        name: 'keep',
        folderPath: 'A/keep',
        volumeId: 1
      });
      const postV1 = Number(
        db
          .prepare(`INSERT INTO posts(folder_id, source_path, sort_timestamp) VALUES(?, 'A/keep', 1)`)
          .run(folderV1.id).lastInsertRowid
      );
      const activeTrashImg = imageRepository.upsert({
        folderId: folderV1.id,
        filename: 'trashed.jpg',
        extension: '.jpg',
        relativePath: 'A/keep/trashed.jpg',
        absolutePath: path.join(appConfig.galleryRoot, 'A/keep/trashed.jpg'),
        fileSize: 10,
        width: 10,
        height: 10,
        mediaType: 'image',
        mimeType: 'image/jpeg',
        durationMs: null,
        fingerprint: 'fp-active-trash',
        mtimeMs: 1,
        firstSeenAt: '2026-01-01T00:00:00Z',
        sortTimestamp: 1,
        takenAt: 1,
        takenAtSource: 'mtime',
        exifJson: '{}',
        thumbnailPath: 't1.webp',
        previewPath: 'p1.webp'
      });
      const restoredImg = imageRepository.upsert({
        folderId: folderV1.id,
        filename: 'restored.jpg',
        extension: '.jpg',
        relativePath: 'A/keep/restored.jpg',
        absolutePath: path.join(appConfig.galleryRoot, 'A/keep/restored.jpg'),
        fileSize: 10,
        width: 10,
        height: 10,
        mediaType: 'image',
        mimeType: 'image/jpeg',
        durationMs: null,
        fingerprint: 'fp-restored-trash',
        mtimeMs: 2,
        firstSeenAt: '2026-01-01T00:00:00Z',
        sortTimestamp: 2,
        takenAt: 2,
        takenAtSource: 'mtime',
        exifJson: '{}',
        thumbnailPath: 't2.webp',
        previewPath: 'p2.webp'
      });
      db.prepare(
        `INSERT INTO media_trash_entries(image_id, post_id, original_position, original_post_type, original_order_json, active, trashed_at)
         VALUES(?, ?, 1, 'carousel', '[]', 1, 'now')`
      ).run(activeTrashImg.id, postV1);
      db.prepare(
        `INSERT INTO media_trash_entries(image_id, post_id, original_position, original_post_type, original_order_json, active, trashed_at, restored_at)
         VALUES(?, ?, 2, 'carousel', '[]', 0, 'then', 'now')`
      ).run(restoredImg.id, postV1);

      // 1) Windows case-folding semantics
      await withPlatform('win32', () => {
        const vol1Index = new VolumeProtectionIndex(db, 1);
        const vol2Index = new VolumeProtectionIndex(db, 2);

        // Positives on Vol 1
        expect(vol1Index.isRemovedWorkPath('A/removed')).toBe(true);
        expect(vol1Index.isRemovedWorkPath('A/removed/01.jpg')).toBe(true);
        expect(vol1Index.isRemovedWorkPath('A/removed/nested/02.jpg')).toBe(true);
        expect(vol1Index.isRemovedWorkPath('a/REMOVED/01.jpg')).toBe(true);
        expect(vol1Index.isRemovedWorkPath('A\\REMOVED\\nested\\02.jpg')).toBe(true);
        expect(vol1Index.isRemovedWorkPath('A/📷/01.jpg')).toBe(true);
        expect(vol1Index.isRemovedWorkPath('a/📷/sub/02.jpg')).toBe(true);
        expect(vol1Index.isRemovedWorkPath('A/𠮷/01.jpg')).toBe(true);
        expect(vol1Index.isRemovedWorkPath('a/CANONICAL_REMOVED/01.jpg')).toBe(true);
        expect(vol1Index.isRemovedWorkPath('A/legacy_null_vol/01.jpg')).toBe(true);
        expect(vol1Index.isActiveTrashedMediaPath('A/keep/trashed.jpg')).toBe(true);
        expect(vol1Index.isActiveTrashedMediaPath('a/KEEP/TRASHED.JPG')).toBe(true);
        expect(vol1Index.isExcludedDiscoveredFile('A/keep/trashed.jpg')).toBe(true);
        expect(vol1Index.isExcludedDiscoveredFile('A/removed/01.jpg')).toBe(true);

        // Negatives (sibling prefixes, restored media, unrelated paths)
        expect(vol1Index.isRemovedWorkPath('A/removed2/01.jpg')).toBe(false);
        expect(vol1Index.isRemovedWorkPath('A/removed_other/01.jpg')).toBe(false);
        expect(vol1Index.isRemovedWorkPath('A/set10/01.jpg')).toBe(false);
        expect(vol1Index.isRemovedWorkPath('A/📷2/01.jpg')).toBe(false);
        expect(vol1Index.isRemovedWorkPath('A/keep/01.jpg')).toBe(false);
        expect(vol1Index.isActiveTrashedMediaPath('A/keep/restored.jpg')).toBe(false);
        expect(vol1Index.isActiveTrashedMediaPath('A/keep/normal.jpg')).toBe(false);
        expect(vol1Index.isExcludedDiscoveredFile('A/removed2/01.jpg')).toBe(false);
        expect(vol1Index.isExcludedDiscoveredFile('A/keep/restored.jpg')).toBe(false);

        // Multi-volume isolation: Vol 2 with identical relative paths MUST NOT be excluded!
        expect(vol2Index.isRemovedWorkPath('A/removed/01.jpg')).toBe(false);
        expect(vol2Index.isRemovedWorkPath('A/📷/01.jpg')).toBe(false);
        expect(vol2Index.isRemovedWorkPath('A/legacy_null_vol/01.jpg')).toBe(false);
        expect(vol2Index.isActiveTrashedMediaPath('A/keep/trashed.jpg')).toBe(false);
        expect(vol2Index.isExcludedDiscoveredFile('A/removed/01.jpg')).toBe(false);
      });

      // 2) POSIX case-sensitive semantics
      await withPlatform('linux', () => {
        const vol1Index = new VolumeProtectionIndex(db, 1);
        expect(vol1Index.isRemovedWorkPath('A/removed/01.jpg')).toBe(true);
        expect(vol1Index.isRemovedWorkPath('a/REMOVED/01.jpg')).toBe(false);
        expect(vol1Index.isActiveTrashedMediaPath('A/keep/trashed.jpg')).toBe(true);
        expect(vol1Index.isActiveTrashedMediaPath('A/keep/TRASHED.jpg')).toBe(false);
      });

      // 3) Legacy schema compatibility: missing `work_removal_paths.volume_id` column
      const legacyNoVolColDb = new DatabaseSync(':memory:');
      try {
        legacyNoVolColDb.exec(schemaSql);
        legacyNoVolColDb.exec(`
          PRAGMA foreign_keys = OFF;
          DROP INDEX IF EXISTS idx_work_removal_paths_volume_rel;
          ALTER TABLE work_removal_paths DROP COLUMN volume_id;
          PRAGMA foreign_keys = ON;
        `);
        expect(tableHasColumn(legacyNoVolColDb, 'work_removal_paths', 'volume_id')).toBe(false);
        legacyNoVolColDb.exec(`
          INSERT INTO archive_catalog_creators(id, canonical_name, normalized_name, seed_source, seed_source_creator_id)
          VALUES(1, 'Legacy', 'legacy', 'fixture', 'leg-1');
          INSERT INTO archive_catalog_local_creator_folders(id, creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at)
          VALUES(1, 1, NULL, '/leg', 'Legacy', '/leg/Legacy', 'Legacy', 'matched', 'now');
          INSERT INTO archive_catalog_works(id, creator_id, display_title) VALUES(1, 1, 'OldWork');
          INSERT INTO archive_catalog_local_works(id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name, match_status, scanned_at)
          VALUES(1, 1, 1, NULL, 'OldWork', '/leg/Legacy/OldWork', 'OldWork', 'matched', 'now');
          INSERT INTO removal_operations(operation_id, kind, target_id, mode, state, payload_json, created_at, updated_at)
          VALUES('op-leg', 'work', 1, 'trash', 'completed', '{}', 'now', 'now');
          INSERT INTO work_removals(work_id, state, operation_id, snapshot_json, created_at)
          VALUES(1, 'trashed', 'op-leg', '{}', 'now');
          INSERT INTO work_removal_paths(work_id, local_work_id, absolute_path, relative_path)
          VALUES(1, 1, '/leg/Legacy/OldWork', 'Legacy/OldWork');
        `);
        const legacyIdx = new VolumeProtectionIndex(legacyNoVolColDb, 1);
        expect(legacyIdx.isRemovedWorkPath('Legacy/OldWork/01.jpg')).toBe(true);
        expect(legacyIdx.isRemovedWorkPath('Legacy/OldWork2/01.jpg')).toBe(false);
      } finally {
        legacyNoVolColDb.close();
      }

      // 4) Legacy schema compatibility: `work_removal_paths` and `media_trash_entries` tables absent entirely
      const minimalDb = new DatabaseSync(':memory:');
      try {
        minimalDb.exec(`CREATE TABLE folders (id INTEGER PRIMARY KEY, folder_path TEXT);`);
        const minimalIdx = new VolumeProtectionIndex(minimalDb, 1);
        expect(minimalIdx.isRemovedWorkPath('Any/Path/01.jpg')).toBe(false);
        expect(minimalIdx.isActiveTrashedMediaPath('Any/Path/01.jpg')).toBe(false);
        expect(minimalIdx.isExcludedDiscoveredFile('Any/Path/01.jpg')).toBe(false);
      } finally {
        minimalDb.close();
      }
    });

    it('detects concurrent mutations from both a second SQLite connection (PRAGMA data_version) and same-connection writes (total_changes), and honors them mid-scan', async () => {
      const walDbPath = path.join(tempRoot, 'concurrent-invalidation.sqlite');
      const conn1 = new DatabaseSync(walDbPath);
      const conn2 = new DatabaseSync(walDbPath);
      try {
        conn1.exec('PRAGMA journal_mode = WAL;');
        conn1.exec(schemaSql);

        const folderId = Number(
          conn1
            .prepare(`INSERT INTO folders(slug, name, folder_path, volume_id) VALUES('a-live', 'live', 'A/live', 1)`)
            .run().lastInsertRowid
        );
        const postId = Number(
          conn1
            .prepare(`INSERT INTO posts(folder_id, source_path, sort_timestamp) VALUES(?, 'A/live', 1)`)
            .run(folderId).lastInsertRowid
        );
        const imgId = Number(
          conn1
            .prepare(
              `INSERT INTO images(folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path)
               VALUES(?, '01.jpg', '.jpg', 'A/live/01.jpg', '/g/A/live/01.jpg', 10, 10, 10, 'image/jpeg', 'fp-1', 1, 'now', 1, 't.webp', 'p.webp')`
            )
            .run(folderId).lastInsertRowid
        );

        const index = new VolumeProtectionIndex(conn1, 1, { freshnessCheckInterval: 4 });
        expect(index.isRemovedWorkPath('A/late-removed/01.jpg')).toBe(false);
        expect(index.isActiveTrashedMediaPath('A/live/01.jpg')).toBe(false);
        expect(index.reloadCount).toBe(1);

        // 1) Cross-connection write on conn2 -> PRAGMA data_version increments on conn1!
        seedWorkRemovalPath(conn2, {
          id: 101,
          creatorName: 'A',
          workName: 'late-removed',
          relativePath: 'A/late-removed',
          volumeId: 1,
          galleryRoot: appConfig.galleryRoot
        });
        conn2
          .prepare(
            `INSERT INTO media_trash_entries(image_id, post_id, original_position, original_post_type, original_order_json, active, trashed_at)
             VALUES(?, ?, 1, 'single', '[]', 1, 'now')`
          )
          .run(imgId, postId);

        expect(index.ensureFresh()).toBe(true);
        expect(index.reloadCount).toBe(2);
        expect(index.isRemovedWorkPath('A/late-removed/01.jpg')).toBe(true);
        expect(index.isActiveTrashedMediaPath('A/live/01.jpg')).toBe(true);

        // No-op check when nothing changed -> zero reload
        expect(index.ensureFresh()).toBe(false);
        expect(index.reloadCount).toBe(2);

        // 2) Automatic freshness refresh inside lookup loop after freshnessCheckInterval (4) even without explicit ensureFresh()
        conn2.prepare(`UPDATE media_trash_entries SET active = 0, restored_at = 'now' WHERE image_id = ?`).run(imgId);
        // Trigger enough lookups to cross freshnessCheckInterval=4
        let sawRestored = false;
        for (let i = 0; i < 6; i += 1) {
          if (!index.isActiveTrashedMediaPath('A/live/01.jpg')) {
            sawRestored = true;
            break;
          }
        }
        expect(sawRestored).toBe(true);
        expect(index.reloadCount).toBe(3);

        // 3) Same-connection write on conn1 -> total_changes() increments (data_version unchanged)!
        seedWorkRemovalPath(conn1, {
          id: 102,
          creatorName: 'A',
          workName: 'same-conn-removed',
          relativePath: 'A/same-conn-removed',
          volumeId: 1,
          galleryRoot: appConfig.galleryRoot
        });
        expect(index.ensureFresh()).toBe(true);
        expect(index.reloadCount).toBe(4);
        expect(index.isRemovedWorkPath('A/same-conn-removed/01.jpg')).toBe(true);

        // 4) Explicit invalidate() forces reload even without DB writes
        index.invalidate();
        expect(index.ensureFresh()).toBe(true);
        expect(index.reloadCount).toBe(5);
      } finally {
        conn2.close();
        conn1.close();
      }

      // 5) Real end-to-end full scan mid-scan cross-connection invalidation!
      const fileA = path.join(appConfig.galleryRoot, 'CreatorA', 'Work1', '01.jpg');
      const fileB = path.join(appConfig.galleryRoot, 'CreatorB', 'Work2', '01.jpg');
      const fileBKeep = path.join(appConfig.galleryRoot, 'CreatorB', 'Work20', '01.jpg');
      await fs.mkdir(path.dirname(fileA), { recursive: true });
      await fs.mkdir(path.dirname(fileB), { recursive: true });
      await fs.mkdir(path.dirname(fileBKeep), { recursive: true });
      await fs.writeFile(fileA, 'img-a');
      await fs.writeFile(fileB, 'img-b-removed-mid-scan');
      await fs.writeFile(fileBKeep, 'img-b-sibling-keep');

      const externalConn = new DatabaseSync(appConfig.databasePath);
      try {
        let injectedRemoval = false;
        readMediaMetadataMock.mockImplementation(async (sourcePath: string) => {
          if (!injectedRemoval && sourcePath.includes('CreatorA')) {
            injectedRemoval = true;
            // Concurrent external connection marks CreatorB/Work2 removed while scan is processing CreatorA!
            seedWorkRemovalPath(externalConn, {
              id: 501,
              creatorName: 'CreatorB',
              workName: 'Work2',
              relativePath: 'CreatorB/Work2',
              volumeId: 1,
              galleryRoot: appConfig.galleryRoot
            });
          }
          return {
            width: 800,
            height: 600,
            displayOrientation: 1,
            durationMs: null,
            isAnimated: false,
            playbackStrategy: 'preview',
            takenAt: null,
            exif: null
          };
        });

        const scan = await scannerService.scanAll('mid-scan-invalidation', {
          repairUnchangedDerivatives: false
        });
        expect(scan?.status).toBe('completed');
        expect(injectedRemoval).toBe(true);
        // CreatorA/Work1 and CreatorB/Work20 (sibling prefix!) MUST be indexed; CreatorB/Work2 MUST be excluded!
        expect(imageRepository.getByRelativePath('CreatorA/Work1/01.jpg')).toBeDefined();
        expect(imageRepository.getByRelativePath('CreatorB/Work20/01.jpg')).toBeDefined();
        expect(imageRepository.getByRelativePath('CreatorB/Work2/01.jpg')).toBeUndefined();
      } finally {
        externalConn.close();
      }
    });

    it('never permanently caches standalone isManagedGalleryPath across mutations', () => {
      const scannerAny = scannerService as unknown as {
        isManagedGalleryPath: (relativePath: string, volumeId?: number) => boolean;
      };

      expect(scannerAny.isManagedGalleryPath('Solo/RemovedLater/01.jpg', 1)).toBe(false);
      seedWorkRemovalPath(databaseManager.connection, {
        id: 701,
        creatorName: 'Solo',
        workName: 'RemovedLater',
        relativePath: 'Solo/RemovedLater',
        volumeId: 1,
        galleryRoot: appConfig.galleryRoot
      });
      expect(scannerAny.isManagedGalleryPath('Solo/RemovedLater/01.jpg', 1)).toBe(true);
      expect(scannerAny.isManagedGalleryPath('Solo/RemovedLater2/01.jpg', 1)).toBe(false);

      databaseManager.connection.prepare('DELETE FROM work_removal_paths WHERE work_id = 701').run();
      expect(scannerAny.isManagedGalleryPath('Solo/RemovedLater/01.jpg', 1)).toBe(false);
    });

    it('end-to-end full scan preserves active media trash, excludes removed Work dirs even after root rebind, and still indexes sibling-prefix works', async () => {
      const writeMedia = async (rel: string, content: string) => {
        const abs = path.join(appConfig.galleryRoot, rel);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, content);
      };

      await writeMedia('ArtistX/WorkLive/01.jpg', 'live-1');
      await writeMedia('ArtistX/WorkLive/02-trash.jpg', 'live-2-to-trash');
      await writeMedia('ArtistX/WorkRemoved/01.jpg', 'removed-work-file');
      await writeMedia('ArtistX/WorkRemoved2/01.jpg', 'sibling-prefix-keep');

      // Initial scan indexes WorkLive (and siblings before removal is recorded)
      const firstScan = await scannerService.scanAll('initial-e2e', { repairUnchangedDerivatives: false });
      expect(firstScan?.status).toBe('completed');

      const db = databaseManager.connection;
      const trashImg = imageRepository.getByRelativePath('ArtistX/WorkLive/02-trash.jpg')!;
      expect(trashImg).toBeDefined();
      const livePost = db
        .prepare(`SELECT id FROM posts WHERE source_path = 'ArtistX/WorkLive' AND is_deleted = 0`)
        .get() as { id: number };

      // Mark 02-trash.jpg actively trashed (file remains on disk!), matching real MediaTrashService.trash()
      // which sets BOTH is_deleted = 1 AND is_trashed = 1 and removes the post_items row.
      db.prepare(`DELETE FROM post_items WHERE post_id = ? AND image_id = ?`).run(livePost.id, trashImg.id);
      db.prepare(`UPDATE posts SET post_type = 'single' WHERE id = ?`).run(livePost.id);
      db.prepare(`UPDATE images SET is_deleted = 1, deleted_at = 'now', is_trashed = 1, trashed_at = 'now' WHERE id = ?`).run(
        trashImg.id
      );
      db.prepare(
        `INSERT INTO media_trash_entries(image_id, post_id, original_position, original_post_type, original_order_json, active, trashed_at)
         VALUES(?, ?, 2, 'carousel', '[]', 1, 'now')`
      ).run(trashImg.id, livePost.id);

      // Mark ArtistX/WorkRemoved in work_removal_paths (directory remains on disk!) and remove its active Post/image rows
      seedWorkRemovalPath(db, {
        id: 801,
        creatorName: 'ArtistX',
        workName: 'WorkRemoved',
        relativePath: 'ArtistX/WorkRemoved',
        volumeId: 1,
        galleryRoot: appConfig.galleryRoot
      });
      db.prepare(`UPDATE work_removal_paths SET absolute_path = ? WHERE work_id = 801`).run(
        path.join(tempRoot, 'old-rebound-drive', 'ArtistX', 'WorkRemoved')
      );
      db.prepare(`DELETE FROM post_items WHERE image_id IN (SELECT id FROM images WHERE relative_path LIKE 'ArtistX/WorkRemoved/%')`).run();
      db.prepare(`UPDATE posts SET is_deleted = 1, deleted_at = 'now' WHERE source_path = 'ArtistX/WorkRemoved'`).run();
      db.prepare(`DELETE FROM images WHERE relative_path LIKE 'ArtistX/WorkRemoved/%'`).run();

      // Add a fresh file inside ArtistX/WorkLive to ensure folder shortcut does not skip statIndexedFiles
      await writeMedia('ArtistX/WorkLive/03-new.jpg', 'live-3-new');

      const secondScan = await scannerService.scanAll('rescan-e2e', { repairUnchangedDerivatives: false });
      expect(secondScan?.status).toBe('completed');

      // 1) Active trashed single media keeps BOTH is_trashed=1 AND is_deleted=1 (refreshIndexed NEVER flips is_deleted back to 0!)
      const trashedAfter = imageRepository.getByRelativePath('ArtistX/WorkLive/02-trash.jpg');
      expect(trashedAfter?.is_trashed).toBe(1);
      expect(trashedAfter?.is_deleted).toBe(1);
      // 2) Live & new files in WorkLive are indexed
      expect(imageRepository.getByRelativePath('ArtistX/WorkLive/01.jpg')?.is_deleted).toBe(0);
      expect(imageRepository.getByRelativePath('ArtistX/WorkLive/03-new.jpg')?.is_deleted).toBe(0);
      // 3) Removed Work directory (even with stale pre-rebind absolute_path) is NEVER resurrected
      expect(imageRepository.getByRelativePath('ArtistX/WorkRemoved/01.jpg')).toBeUndefined();
      // 4) Same-prefix sibling WorkRemoved2 stays indexed
      expect(imageRepository.getByRelativePath('ArtistX/WorkRemoved2/01.jpg')?.is_deleted).toBe(0);
    });

    it('prevents transaction rollback poisoning and torn-snapshot caching in VolumeProtectionIndex', () => {
      const walDbPath = path.join(tempRoot, 'rollback-and-torn.sqlite');
      const conn1 = new DatabaseSync(walDbPath);
      const conn2 = new DatabaseSync(walDbPath);
      try {
        conn1.exec('PRAGMA journal_mode = WAL;');
        conn1.exec(schemaSql);
        seedWorkRemovalPath(conn1, {
          id: 901,
          creatorName: 'RollbackArtist',
          workName: 'KeepRemoved',
          relativePath: 'RollbackArtist/KeepRemoved',
          volumeId: 1,
          galleryRoot: appConfig.galleryRoot
        });

        const index = new VolumeProtectionIndex(conn1, 1);
        expect(index.isRemovedWorkPath('RollbackArtist/KeepRemoved/01.jpg')).toBe(true);

        // 1) Transaction ROLLBACK poisoning check:
        //    DELETE inside BEGIN increments SQLite total_changes() and ROLLBACK does NOT decrement it.
        //    VolumeProtectionIndex MUST NOT cache in-transaction snapshots!
        conn1.exec('BEGIN IMMEDIATE');
        conn1.prepare('DELETE FROM work_removal_paths WHERE work_id = 901').run();
        expect(index.ensureFresh()).toBe(true);
        expect(index.isRemovedWorkPath('RollbackArtist/KeepRemoved/01.jpg')).toBe(false);
        conn1.exec('ROLLBACK');

        // Post-rollback MUST immediately see the restored row again (both via ensureFresh and direct lookup)
        expect(index.ensureFresh()).toBe(true);
        expect(index.isRemovedWorkPath('RollbackArtist/KeepRemoved/01.jpg')).toBe(true);

        // 2) Direct lookup after SAVEPOINT rollback without explicit ensureFresh()
        conn1.exec('BEGIN IMMEDIATE');
        conn1.exec('SAVEPOINT sp_test');
        conn1.prepare('DELETE FROM work_removal_paths WHERE work_id = 901').run();
        expect(index.isRemovedWorkPath('RollbackArtist/KeepRemoved/01.jpg')).toBe(false);
        conn1.exec('ROLLBACK TO SAVEPOINT sp_test; RELEASE SAVEPOINT sp_test');
        expect(index.isRemovedWorkPath('RollbackArtist/KeepRemoved/01.jpg')).toBe(true);
        conn1.exec('ROLLBACK');
        expect(index.isRemovedWorkPath('RollbackArtist/KeepRemoved/01.jpg')).toBe(true);

        // 3) Torn-snapshot check: conn2 commits a new removal BETWEEN loading work_removal_paths and
        //    loading media_trash_entries on conn1 -> ensureFresh() detects versionAfter !== versionBefore
        //    and retries to obtain a consistent snapshot (never caching a torn pair)!
        const tornIndex = new VolumeProtectionIndex(conn1, 1);
        const origPrepare = conn1.prepare.bind(conn1);
        let injectedBetweenQueries = false;
        const prepareSpy = vi.spyOn(conn1, 'prepare').mockImplementation((sql: string) => {
          const stmt = origPrepare(sql);
          if (!injectedBetweenQueries && /FROM\s+media_trash_entries/i.test(sql)) {
            const origAll = stmt.all.bind(stmt);
            (stmt as unknown as { all: (...args: unknown[]) => unknown[] }).all = (...args: unknown[]) => {
              if (!injectedBetweenQueries) {
                injectedBetweenQueries = true;
                seedWorkRemovalPath(conn2, {
                  id: 902,
                  creatorName: 'TornArtist',
                  workName: 'MidSnapshotRemoved',
                  relativePath: 'TornArtist/MidSnapshotRemoved',
                  volumeId: 1,
                  galleryRoot: appConfig.galleryRoot
                });
              }
              return origAll(...(args as Parameters<typeof origAll>)) as unknown[];
            };
          }
          return stmt;
        });

        try {
          expect(tornIndex.ensureFresh()).toBe(true);
          expect(injectedBetweenQueries).toBe(true);
          // Retry converged cleanly onto conn2's committed removal!
          expect(tornIndex.reloadCount).toBe(2);
          expect(tornIndex.isRemovedWorkPath('TornArtist/MidSnapshotRemoved/01.jpg')).toBe(true);
          expect(tornIndex.isRemovedWorkPath('RollbackArtist/KeepRemoved/01.jpg')).toBe(true);
        } finally {
          prepareSpy.mockRestore();
        }
      } finally {
        conn2.close();
        conn1.close();
      }
    });

    it('closes <64-file mid-statIndexedFiles external connection trash/removal window', async () => {
      const smallFiles = [
        'SmallCreator/WorkKeep/01.jpg',
        'SmallCreator/WorkLateRemoved/02.jpg',
        'SmallCreator/WorkKeep/03-late-trash.jpg'
      ];
      for (const rel of smallFiles) {
        const abs = path.join(appConfig.galleryRoot, rel);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, `bytes:${rel}`);
      }

      const db = databaseManager.connection;
      const smallFolder = folderRepository.upsert({
        slug: 'smallcreator-workkeep',
        name: 'WorkKeep',
        folderPath: 'SmallCreator/WorkKeep',
        volumeId: 1
      });
      const smallPostId = Number(
        db
          .prepare(`INSERT INTO posts(folder_id, source_path, sort_timestamp) VALUES(?, 'SmallCreator/WorkKeep', 1)`)
          .run(smallFolder.id).lastInsertRowid
      );
      const lateTrashImg = imageRepository.upsert({
        folderId: smallFolder.id,
        filename: '03-late-trash.jpg',
        extension: '.jpg',
        relativePath: 'SmallCreator/WorkKeep/03-late-trash.jpg',
        absolutePath: path.join(appConfig.galleryRoot, 'SmallCreator/WorkKeep/03-late-trash.jpg'),
        fileSize: 10,
        width: 10,
        height: 10,
        mediaType: 'image',
        mimeType: 'image/jpeg',
        durationMs: null,
        fingerprint: 'fp-late-trash-small',
        mtimeMs: 1,
        firstSeenAt: '2026-01-01T00:00:00Z',
        sortTimestamp: 1,
        takenAt: 1,
        takenAtSource: 'mtime',
        exifJson: '{}',
        thumbnailPath: 't-small.webp',
        previewPath: 'p-small.webp'
      });

      const externalConn = new DatabaseSync(appConfig.databasePath);
      try {
        const scannerAny = scannerService as unknown as {
          statIndexedFiles: (
            files: Array<{ absolutePath: string; relativePath: string }>,
            errors: { add: (msg: string) => Promise<void> },
            captureIdentity?: boolean,
            volumeId?: number,
            protectionIndex?: InstanceType<typeof VolumeProtectionIndex>
          ) => Promise<{
            activeRelativePaths: string[];
            discoveredFiles: Array<{ relativePath: string }>;
            folderHadErrors: boolean;
          }>;
        };

        const origStat = fs.stat.bind(fs);
        let mutatedDuringStat = false;
        const statSpy = vi.spyOn(fs, 'stat').mockImplementation(async (targetPath, ...rest) => {
          const result = await origStat(targetPath, ...(rest as []));
          if (!mutatedDuringStat && String(targetPath).includes('01.jpg')) {
            mutatedDuringStat = true;
            // Concurrent external connection marks WorkLateRemoved & 03-late-trash.jpg excluded mid-stat (<64 files)!
            seedWorkRemovalPath(externalConn, {
              id: 951,
              creatorName: 'SmallCreator',
              workName: 'WorkLateRemoved',
              relativePath: 'SmallCreator/WorkLateRemoved',
              volumeId: 1,
              galleryRoot: appConfig.galleryRoot
            });
            externalConn
              .prepare(
                `INSERT INTO media_trash_entries(image_id, post_id, original_position, original_post_type, original_order_json, active, trashed_at)
                 VALUES(?, ?, 2, 'carousel', '[]', 1, 'now')`
              )
              .run(lateTrashImg.id, smallPostId);
          }
          return result;
        });

        try {
          const sharedIdx = new VolumeProtectionIndex(db, 1);
          const statRes = await scannerAny.statIndexedFiles(
            smallFiles.map((rel) => ({
              absolutePath: path.join(appConfig.galleryRoot, rel),
              relativePath: rel
            })),
            { add: async () => {} },
            false,
            1,
            sharedIdx
          );
          expect(mutatedDuringStat).toBe(true);
          expect(statRes.discoveredFiles.map((f) => f.relativePath)).toEqual(['SmallCreator/WorkKeep/01.jpg']);
        } finally {
          statSpy.mockRestore();
        }
      } finally {
        externalConn.close();
      }
    });

    it('closes same-creator sibling work mid-scanCreatorWorks and Phase-2 commit resurrection windows', async () => {
      const writeFile = async (rel: string, body: string) => {
        const abs = path.join(appConfig.galleryRoot, rel);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, body);
      };
      await writeFile('SameCreator/Work1/01.jpg', 'same-1');
      await writeFile('SameCreator/Work2/01.jpg', 'same-2-removed-mid-creator');
      await writeFile('SameCreator/Work3/01.jpg', 'same-3-keep');
      await writeFile('PhaseTwoCreator/WorkRemovedDuringMeta/01.jpg', 'phase2-removed-during-meta');

      const externalConn = new DatabaseSync(appConfig.databasePath);
      try {
        let removedSiblingWork2 = false;
        let removedPhaseTwoWork = false;
        readMediaMetadataMock.mockImplementation(async (sourcePath: string) => {
          if (!removedSiblingWork2 && sourcePath.includes(path.join('SameCreator', 'Work1'))) {
            removedSiblingWork2 = true;
            // While scanning SameCreator/Work1, external connection marks SAME-creator sibling Work2 removed!
            seedWorkRemovalPath(externalConn, {
              id: 952,
              creatorName: 'SameCreator',
              workName: 'Work2',
              relativePath: 'SameCreator/Work2',
              volumeId: 1,
              galleryRoot: appConfig.galleryRoot
            });
          }
          if (!removedPhaseTwoWork && sourcePath.includes('WorkRemovedDuringMeta')) {
            removedPhaseTwoWork = true;
            // While preparing WorkRemovedDuringMeta in Phase 1, external connection marks that exact Work removed!
            seedWorkRemovalPath(externalConn, {
              id: 953,
              creatorName: 'PhaseTwoCreator',
              workName: 'WorkRemovedDuringMeta',
              relativePath: 'PhaseTwoCreator/WorkRemovedDuringMeta',
              volumeId: 1,
              galleryRoot: appConfig.galleryRoot
            });
          }
          return {
            width: 800,
            height: 600,
            displayOrientation: 1,
            durationMs: null,
            isAnimated: false,
            playbackStrategy: 'preview',
            takenAt: null,
            exif: null
          };
        });

        const scan = await scannerService.scanAll('same-creator-and-phase2', {
          repairUnchangedDerivatives: false
        });
        expect(scan?.status).toBe('completed');
        expect(removedSiblingWork2).toBe(true);
        expect(removedPhaseTwoWork).toBe(true);

        // SameCreator/Work1 and Work3 indexed; SameCreator/Work2 skipped mid-scanCreatorWorks!
        expect(imageRepository.getByRelativePath('SameCreator/Work1/01.jpg')).toBeDefined();
        expect(imageRepository.getByRelativePath('SameCreator/Work3/01.jpg')).toBeDefined();
        expect(imageRepository.getByRelativePath('SameCreator/Work2/01.jpg')).toBeUndefined();
        // PhaseTwoCreator/WorkRemovedDuringMeta dropped by Phase-2 defense-in-depth before commit!
        expect(imageRepository.getByRelativePath('PhaseTwoCreator/WorkRemovedDuringMeta/01.jpg')).toBeUndefined();
      } finally {
        externalConn.close();
      }
    });

    it('guards freshnessCheckInterval against NaN, Infinity, and non-positive values', () => {
      const db = databaseManager.connection;
      for (const badInterval of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -10]) {
        const idx = new VolumeProtectionIndex(db, 1, { freshnessCheckInterval: badInterval });
        // First lookup triggers initial load (freshnessCheckCount=1); 64 more lookups MUST trigger a periodic re-check!
        for (let i = 0; i < 70; i += 1) {
          idx.isRemovedWorkPath(`Any/Work/img_${i}.jpg`);
        }
        expect(idx.freshnessCheckCount).toBeGreaterThanOrEqual(2);
      }
    });
  });

  describe('Part 2 (§8.2c): Bounded ID-cursor batching for thumbnail rebuild', () => {
    async function seedIndexedImages(
      entries: Array<{
        folderPath: string;
        filename: string;
        volumeId?: number;
        volumeRoot?: string;
        isDeleted?: boolean;
        isTrashed?: boolean;
        writeSource?: boolean;
      }>
    ) {
      const folderCache = new Map<string, number>();
      const created: Array<{ id: number; relativePath: string; thumbnailPath: string }> = [];

      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        const volId = entry.volumeId ?? 1;
        const volRoot = entry.volumeRoot ?? appConfig.galleryRoot;
        const folderKey = `${volId}:${entry.folderPath}`;
        let folderId = folderCache.get(folderKey);
        if (folderId === undefined) {
          const slug = `${volId}-${entry.folderPath.replaceAll('/', '-').toLowerCase()}`;
          const folder = folderRepository.upsert({
            slug,
            name: path.posix.basename(entry.folderPath),
            folderPath: entry.folderPath,
            volumeId: volId
          });
          folderId = folder.id;
          folderCache.set(folderKey, folderId);
        }

        const relativePath = `${entry.folderPath}/${entry.filename}`;
        const absolutePath = path.join(volRoot, relativePath);
        const ext = path.extname(entry.filename).toLowerCase();
        const mediaType = getMediaTypeFromExtension(ext);
        const thumbnailPath = getThumbnailRelativePath(relativePath);
        const previewPath = getPreviewRelativePath(relativePath, mediaType);

        if (entry.writeSource !== false) {
          await fs.mkdir(path.dirname(absolutePath), { recursive: true });
          await fs.writeFile(absolutePath, `src:${relativePath}`);
        }

        const thumbAbs = path.join(appConfig.thumbnailsDir, thumbnailPath);
        await fs.mkdir(path.dirname(thumbAbs), { recursive: true });
        await fs.writeFile(thumbAbs, `old-thumb:${relativePath}`);

        const img = imageRepository.upsert({
          folderId,
          filename: entry.filename,
          extension: ext,
          relativePath,
          absolutePath,
          fileSize: 128,
          width: 800,
          height: 600,
          mediaType,
          mimeType: getMimeTypeFromExtension(ext),
          durationMs: null,
          fingerprint: createFingerprint(relativePath, 128, 1_700_000_000_000 + i),
          mtimeMs: 1_700_000_000_000 + i,
          firstSeenAt: '2026-03-01T00:00:00.000Z',
          sortTimestamp: 1_700_000_000_000 + i,
          takenAt: 1_700_000_000_000 + i,
          takenAtSource: 'mtime',
          exifJson: '{}',
          thumbnailPath,
          previewPath
        });

        if (entry.isDeleted) {
          databaseManager.connection
            .prepare(`UPDATE images SET is_deleted = 1, deleted_at = 'now' WHERE id = ?`)
            .run(img.id);
        }
        if (entry.isTrashed) {
          databaseManager.connection
            .prepare(`UPDATE images SET is_trashed = 1, trashed_at = 'now' WHERE id = ?`)
            .run(img.id);
        }

        created.push({ id: img.id, relativePath, thumbnailPath });
      }

      return created;
    }

    it('streams bounded cursor batches (<= batchSize), starts first thumbnail after batch 1 only, uses PK range scan without temp B-tree, and honors deleted/trashed semantics', async () => {
      expect(THUMBNAIL_REBUILD_CURSOR_BATCH_SIZE).toBeGreaterThanOrEqual(500);
      expect(THUMBNAIL_REBUILD_CURSOR_BATCH_SIZE).toBeLessThanOrEqual(1000);

      // Verify EXPLAIN QUERY PLAN for single-volume and multi-volume PK cursor queries (zero temp B-tree!)
      const db = databaseManager.connection;
      const singlePlan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT id, relative_path, thumbnail_path, preview_path, ? AS owner_volume_id
           FROM images
           WHERE id > ? AND id <= ? AND +is_deleted = 0
           ORDER BY id ASC
           LIMIT ?`
        )
        .all(1, 0, 1000, 500) as Array<{ detail: string }>;
      const singlePlanText = singlePlan.map((r) => r.detail).join('\n');
      expect(singlePlanText).toMatch(/INTEGER PRIMARY KEY/i);
      expect(singlePlanText).not.toMatch(/TEMP B-TREE/i);

      const multiPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT i.id, i.relative_path, i.thumbnail_path, i.preview_path, f.volume_id AS owner_volume_id
           FROM images AS i
           CROSS JOIN folders AS f ON f.id = i.folder_id
           WHERE i.id > ? AND i.id <= ? AND +i.is_deleted = 0 AND (f.volume_id IN (?) OR f.volume_id IS NULL)
           ORDER BY i.id ASC
           LIMIT ?`
        )
        .all(0, 1000, 1, 500) as Array<{ detail: string }>;
      const multiPlanText = multiPlan.map((r) => r.detail).join('\n');
      expect(multiPlanText).toMatch(/INTEGER PRIMARY KEY/i);
      expect(multiPlanText).not.toMatch(/TEMP B-TREE/i);

      // Seed 23 active images (including 2 active trashed images) + 4 interspersed deleted images
      const entries: Array<{
        folderPath: string;
        filename: string;
        isDeleted?: boolean;
        isTrashed?: boolean;
      }> = [];
      for (let i = 1; i <= 27; i += 1) {
        const folderPath = `Creator_${(i % 3) + 1}/Work_1`;
        const isDeleted = i === 3 || i === 10 || i === 18 || i === 27;
        const isTrashed = i === 6 || i === 20;
        entries.push({
          folderPath,
          filename: `img_${String(i).padStart(3, '0')}.jpg`,
          isDeleted,
          isTrashed
        });
      }
      const seeded = await seedIndexedImages(entries);
      const expectedActivePaths = entries
        .filter((e) => !e.isDeleted)
        .map((e) => `${e.folderPath}/${e.filename}`);
      const deletedPaths = entries
        .filter((e) => e.isDeleted)
        .map((e) => `${e.folderPath}/${e.filename}`);
      expect(expectedActivePaths).toHaveLength(23);

      const inst = instrumentDatabase(db);
      let cursorQueriesWhenFirstThumbStarted = -1;
      const processedPaths: string[] = [];

      const baseThumbImpl = generateThumbnailDerivativeMock.getMockImplementation()!;
      generateThumbnailDerivativeMock.mockImplementation(
        async (sourcePath: string, relativePath: string, force?: boolean, targets?: { thumbnailPath?: string }) => {
          if (cursorQueriesWhenFirstThumbStarted === -1) {
            cursorQueriesWhenFirstThumbStarted = inst.stats().cursorQueryCount;
          }
          processedPaths.push(relativePath);
          return baseThumbImpl(sourcePath, relativePath, force, targets);
        }
      );

      try {
        const batchSize = 5;
        const result = await scannerService.rebuildThumbnails('cursor-batch-test', { batchSize });
        const stats = inst.stats();

        expect(result?.status).toBe('completed');
        expect(result?.scanned_files).toBe(23);
        // First thumbnail MUST begin immediately after fetching ONLY batch 1 (never materializing all 5 pages first!)
        expect(cursorQueriesWhenFirstThumbStarted).toBe(1);
        // 23 rows / batchSize 5 = [5, 5, 5, 5, 3] -> 5 bounded cursor batches
        expect(stats.cursorBatchSizes).toEqual([5, 5, 5, 5, 3]);
        expect(Math.max(...stats.cursorBatchSizes)).toBeLessThanOrEqual(batchSize);

        // Every active visible + active trashed image processed exactly once; deleted images never processed
        expect(new Set(processedPaths).size).toBe(23);
        expect([...processedPaths].sort()).toEqual([...expectedActivePaths].sort());
        for (const deletedPath of deletedPaths) {
          expect(processedPaths).not.toContain(deletedPath);
        }
        // Verify active trashed images had thumbnails regenerated after cache wipe
        for (const row of seeded.filter((_, idx) => entries[idx]!.isTrashed)) {
          await expect(fs.readFile(path.join(appConfig.thumbnailsDir, row.thumbnailPath), 'utf8')).resolves.toBe(
            `thumb:${row.relativePath}`
          );
        }
      } finally {
        inst.restore();
      }
    });

    it('bounds rebuild at snapshot maxId so concurrent inserts (id > maxId) never cause infinite loops', async () => {
      await seedIndexedImages(
        Array.from({ length: 10 }, (_, idx) => ({
          folderPath: 'CreatorBound/Work1',
          filename: `img_${String(idx + 1).padStart(2, '0')}.jpg`
        }))
      );
      const maxIdBefore = Number(
        (databaseManager.connection.prepare('SELECT MAX(id) AS m FROM images').get() as { m: number }).m
      );

      const processedPaths: string[] = [];
      let insertedDuringRebuild = false;
      const baseThumbImpl = generateThumbnailDerivativeMock.getMockImplementation()!;
      generateThumbnailDerivativeMock.mockImplementation(
        async (sourcePath: string, relativePath: string, force?: boolean, targets?: { thumbnailPath?: string }) => {
          processedPaths.push(relativePath);
          if (!insertedDuringRebuild) {
            insertedDuringRebuild = true;
            // Insert 3 new active rows with id > maxIdBefore mid-rebuild!
            await seedIndexedImages([
              { folderPath: 'CreatorBound/Work1', filename: 'late_11.jpg' },
              { folderPath: 'CreatorBound/Work1', filename: 'late_12.jpg' },
              { folderPath: 'CreatorBound/Work1', filename: 'late_13.jpg' }
            ]);
          }
          return baseThumbImpl(sourcePath, relativePath, force, targets);
        }
      );

      const result = await scannerService.rebuildThumbnails('upper-bound-guard', { batchSize: 4 });
      expect(result?.status).toBe('completed');
      expect(result?.scanned_files).toBe(10);
      expect(insertedDuringRebuild).toBe(true);
      expect(processedPaths).toHaveLength(10);
      expect(processedPaths).not.toContain('CreatorBound/Work1/late_11.jpg');
      expect(processedPaths).not.toContain('CreatorBound/Work1/late_12.jpg');
      expect(processedPaths).not.toContain('CreatorBound/Work1/late_13.jpg');

      const maxIdAfter = Number(
        (databaseManager.connection.prepare('SELECT MAX(id) AS m FROM images').get() as { m: number }).m
      );
      expect(maxIdAfter).toBe(maxIdBefore + 3);
    });

    it('preserves offline volume thumbnails and quarantine directory while streaming online volume batches', async () => {
      const vol2Root = path.join(tempRoot, 'vol2-online-then-offline');
      await fs.mkdir(vol2Root, { recursive: true });
      const db = databaseManager.connection;
      db.prepare(
        `INSERT INTO storage_volumes(id, volume_uuid, slug, display_name, root_path, canonical_root_key, is_primary, is_enabled, is_default_ingest_target)
         VALUES(2, 'vol-2-offline-thumb-test', 'vol-2', 'Volume 2', ?, ?, 0, 1, 0)`
      ).run(vol2Root, vol2Root.toLowerCase());

      const vol1Seeded = await seedIndexedImages(
        Array.from({ length: 7 }, (_, idx) => ({
          folderPath: 'CreatorV1/Work1',
          filename: `v1_${idx + 1}.jpg`,
          volumeId: 1,
          volumeRoot: appConfig.galleryRoot
        }))
      );
      const vol2Seeded = await seedIndexedImages([
        {
          folderPath: 'CreatorV2/Work2',
          filename: 'v2_1.jpg',
          volumeId: 2,
          volumeRoot: vol2Root
        }
      ]);

      // Add a quarantine entry inside thumbnailsDir that must always survive
      const quarantineThumb = path.join(
        appConfig.thumbnailsDir,
        '.foldergram-delete-quarantine',
        'files',
        'op-pending-1',
        'thumb.webp'
      );
      await fs.mkdir(path.dirname(quarantineThumb), { recursive: true });
      await fs.writeFile(quarantineThumb, 'quarantine-bytes');

      // Take Volume 2 offline by removing its root directory
      await fs.rm(vol2Root, { recursive: true, force: true });
      storageService.refreshAvailability();

      const inst = instrumentDatabase(db);
      try {
        const result = await scannerService.rebuildThumbnails('offline-vol-cursor', { batchSize: 3 });
        const stats = inst.stats();

        expect(result?.status).toBe('completed');
        expect(result?.scanned_files).toBe(7);
        expect(stats.cursorBatchSizes).toEqual([3, 3, 1]);

        // Vol 1 thumbnails rebuilt
        for (const item of vol1Seeded) {
          await expect(fs.readFile(path.join(appConfig.thumbnailsDir, item.thumbnailPath), 'utf8')).resolves.toBe(
            `thumb:${item.relativePath}`
          );
        }
        // Vol 2 cached thumbnail preserved intact (NOT wiped!)
        await expect(
          fs.readFile(path.join(appConfig.thumbnailsDir, vol2Seeded[0]!.thumbnailPath), 'utf8')
        ).resolves.toBe('old-thumb:CreatorV2/Work2/v2_1.jpg');
        // Quarantine preserved intact
        expect(fsSync.existsSync(quarantineThumb)).toBe(true);
      } finally {
        inst.restore();
      }
    });

    it('stops fetching further cursor batches when cooperative shutdown cancellation is triggered mid-rebuild', async () => {
      await seedIndexedImages(
        Array.from({ length: 16 }, (_, idx) => ({
          folderPath: 'CreatorCancel/Work1',
          filename: `img_${String(idx + 1).padStart(2, '0')}.jpg`
        }))
      );

      const inst = instrumentDatabase(databaseManager.connection);
      let processedCount = 0;
      const baseThumbImpl = generateThumbnailDerivativeMock.getMockImplementation()!;
      generateThumbnailDerivativeMock.mockImplementation(
        async (sourcePath: string, relativePath: string, force?: boolean, targets?: { thumbnailPath?: string }) => {
          processedCount += 1;
          if (processedCount === 1) {
            scannerService.stopActiveOperationForShutdown();
          }
          return baseThumbImpl(sourcePath, relativePath, force, targets);
        }
      );

      try {
        const result = await scannerService.rebuildThumbnails('cancel-cursor-batches', { batchSize: 4 });
        const stats = inst.stats();

        expect(result?.status).toBe('cancelled');
        // Only batch 1 (4 rows) was fetched before cancellation halted further cursor pages!
        expect(stats.cursorQueryCount).toBe(1);
        expect(stats.cursorBatchSizes).toEqual([4]);
        expect(processedCount).toBeLessThanOrEqual(4);
      } finally {
        inst.restore();
      }
    });

    it('handles an empty library cleanly while still clearing stale orphaned thumbnails and preserving quarantine', async () => {
      const staleOrphan = path.join(appConfig.thumbnailsDir, 'ab', 'orphan.webp');
      const quarantineThumb = path.join(
        appConfig.thumbnailsDir,
        '.foldergram-delete-quarantine',
        'files',
        'op-empty-1',
        'keep.webp'
      );
      await fs.mkdir(path.dirname(staleOrphan), { recursive: true });
      await fs.mkdir(path.dirname(quarantineThumb), { recursive: true });
      await fs.writeFile(staleOrphan, 'orphan');
      await fs.writeFile(quarantineThumb, 'keep');

      const inst = instrumentDatabase(databaseManager.connection);
      try {
        const result = await scannerService.rebuildThumbnails('empty-library', { batchSize: 5 });
        expect(result?.status).toBe('completed');
        expect(result?.scanned_files).toBe(0);
        expect(inst.stats().cursorQueryCount).toBe(0);
        expect(generateThumbnailDerivativeMock).not.toHaveBeenCalled();
        expect(fsSync.existsSync(staleOrphan)).toBe(false);
        expect(fsSync.existsSync(quarantineThumb)).toBe(true);
      } finally {
        inst.restore();
      }
    });

    it('handles mid-rebuild deletions of fetched, cursor-boundary, and unfetched rows cleanly without skipping or looping', async () => {
      const seeded = await seedIndexedImages(
        Array.from({ length: 12 }, (_, idx) => ({
          folderPath: 'CreatorDeleteMid/Work1',
          filename: `img_${String(idx + 1).padStart(2, '0')}.jpg`
        }))
      );
      // With batchSize = 4:
      // Batch 1 = ids [0,1,2,3] (indices 0..3; index 3 is the exact cursor boundary!)
      // Batch 2 = ids [4,5,6,7] (index 5 will be deleted BEFORE batch 2 is fetched!)
      // Batch 3 = ids [8,9,10,11]
      const fetchedRowId = seeded[1]!.id;
      const boundaryRowId = seeded[3]!.id;
      const unfetchedRowId = seeded[5]!.id;
      const unfetchedRowPath = seeded[5]!.relativePath;

      const processedPaths: string[] = [];
      let deletedMidRebuild = false;
      const baseThumbImpl = generateThumbnailDerivativeMock.getMockImplementation()!;
      generateThumbnailDerivativeMock.mockImplementation(
        async (sourcePath: string, relativePath: string, force?: boolean, targets?: { thumbnailPath?: string }) => {
          processedPaths.push(relativePath);
          if (!deletedMidRebuild) {
            deletedMidRebuild = true;
            // Delete an already-fetched row, the exact batch-1 cursor-boundary row, AND an unfetched batch-2 row!
            databaseManager.connection
              .prepare(`DELETE FROM images WHERE id IN (?, ?, ?)`)
              .run(fetchedRowId, boundaryRowId, unfetchedRowId);
          }
          return baseThumbImpl(sourcePath, relativePath, force, targets);
        }
      );

      const inst = instrumentDatabase(databaseManager.connection);
      try {
        const result = await scannerService.rebuildThumbnails('mid-delete-cursor', { batchSize: 4 });
        expect(result?.status).toBe('completed');
        expect(deletedMidRebuild).toBe(true);
        // Batch 1 already fetched 4 rows; Batch 2 skips deleted unfetchedRowId and fetches 4 remaining rows; Batch 3 fetches 3 -> 11 total
        expect(result?.scanned_files).toBe(11);
        expect(processedPaths).toHaveLength(11);
        expect(processedPaths).not.toContain(unfetchedRowPath);
        // Every remaining active row after batch 1 (indices 4, 6, 7, 8, 9, 10, 11) MUST be processed!
        for (const idx of [4, 6, 7, 8, 9, 10, 11]) {
          expect(processedPaths).toContain(seeded[idx]!.relativePath);
        }
        expect(inst.stats().cursorBatchSizes).toEqual([4, 4, 3]);
      } finally {
        inst.restore();
      }
    });

    it('handles multi-batch media errors accurately in both skip and fail modes, and guards NaN/Infinity/non-positive batchSize', async () => {
      // 1) 'skip' mode: missing source in batch 1 records error and continues through batches 2 & 3
      const seededSkip = await seedIndexedImages(
        Array.from({ length: 9 }, (_, idx) => ({
          folderPath: 'CreatorSkipErr/Work1',
          filename: `skip_${String(idx + 1).padStart(2, '0')}.jpg`,
          writeSource: idx !== 1 // item #2 missing on disk!
        }))
      );
      const skipInst = instrumentDatabase(databaseManager.connection);
      try {
        const skipResult = await scannerService.rebuildThumbnails('multi-batch-skip', { batchSize: 3 });
        expect(skipResult?.status).toBe('completed_with_errors');
        expect(skipResult?.scanned_files).toBe(9);
        expect(skipResult?.error_text).toContain('skip_02.jpg');
        expect(skipInst.stats().cursorBatchSizes).toEqual([3, 3, 3]);
        // All 8 valid images across all 3 batches got rebuilt
        for (const [idx, row] of seededSkip.entries()) {
          if (idx === 1) continue;
          await expect(fs.readFile(path.join(appConfig.thumbnailsDir, row.thumbnailPath), 'utf8')).resolves.toBe(
            `thumb:${row.relativePath}`
          );
        }
      } finally {
        skipInst.restore();
      }

      // 2) Guard NaN / Infinity / 0 / negative batchSize (falls back cleanly to default 500!)
      for (const badBatchSize of [Number.NaN, Number.POSITIVE_INFINITY, 0, -4]) {
        const guardRes = await scannerService.rebuildThumbnails('guard-batch-size', { batchSize: badBatchSize });
        expect(guardRes?.status).toBe('completed_with_errors');
        expect(guardRes?.scanned_files).toBe(9);
      }

      // 3) 'fail' mode: missing source in batch 1 stops immediately without fetching batch 2 or 3
      await initEnv({ cosGalleryMode: true, scanMediaErrorMode: 'fail' });
      await seedIndexedImages(
        Array.from({ length: 9 }, (_, idx) => ({
          folderPath: 'CreatorFailErr/Work1',
          filename: `fail_${String(idx + 1).padStart(2, '0')}.jpg`,
          writeSource: idx !== 1
        }))
      );
      const failInst = instrumentDatabase(databaseManager.connection);
      try {
        const failResult = await scannerService.rebuildThumbnails('multi-batch-fail', { batchSize: 3 });
        expect(failResult?.status).toBe('failed');
        expect(failResult?.error_text).toContain('fail_02.jpg');
        // Batch 2 and Batch 3 MUST NEVER be fetched after batch 1 failed in strict mode!
        expect(failInst.stats().cursorQueryCount).toBe(1);
        expect(failInst.stats().cursorBatchSizes).toEqual([3]);
      } finally {
        failInst.restore();
      }
    });
  });
});
