import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DERIVATIVE_STORAGE_LAYOUT_VERSION_SETTING_KEY,
  DERIVATIVE_STORAGE_MIGRATION_COMPLETE_AT_SETTING_KEY
} from '../src/constants/app-setting-keys.js';
import { getPreviewPathForAssetKey, getThumbnailPathForAssetKey } from '../src/utils/derivative-paths.js';
import {
  createFingerprint,
  getMimeTypeFromExtension,
  getPreviewRelativePath,
  getThumbnailRelativePath
} from '../src/utils/image-utils.js';
import { requestTestApp } from './http-test-utils.js';

const HOUR_MS = 1000 * 60 * 60;
const DAY_MS = HOUR_MS * 24;
const THIRTY_FIVE_DAYS_MS = DAY_MS * 35;

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function withTimeout<T>(promise: Promise<T>, ms = 2000, label = 'concurrent operation'): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${ms}ms waiting for ${label} (possible deadlock)`));
        }, ms);
      })
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function createSymlinkOrJunction(targetFile: string, targetDir: string, linkPath: string): Promise<void> {
  await fs.mkdir(path.dirname(linkPath), { recursive: true });
  if (process.platform === 'win32') {
    try {
      await fs.symlink(targetFile, linkPath, 'file');
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EPERM') {
        throw error;
      }
      await fs.symlink(targetDir, linkPath, 'junction');
      return;
    }
  }
  await fs.symlink(targetFile, linkPath, 'file');
}

describe.sequential('derivative GC lifecycle (NEW-01A/B/C)', () => {
  let root = '';
  let config: typeof import('../src/config/env.js')['appConfig'];
  let db: typeof import('../src/db/database.js')['databaseManager'];
  let repositories: typeof import('../src/db/repositories.js');
  let migrationService: typeof import('../src/services/derivative-migration-service.js')['derivativeMigrationService'];
  let versions: typeof import('../src/utils/derivative-version.js');
  let reelVersion: typeof import('../src/utils/reel-source-version.js');
  let outputLock: typeof import('../src/services/derivative-output-lock.js');
  let maintenanceLock: typeof import('../src/services/maintenance-operation-lock.js')['maintenanceOperationLock'];
  let MaintenanceOperationLockClass: typeof import('../src/services/maintenance-operation-lock.js')['MaintenanceOperationLock'];

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-gc-lifecycle-'));
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'test');
    for (const [key, directory] of Object.entries({
      DATA_ROOT: 'data',
      GALLERY_ROOT: 'gallery',
      DB_DIR: 'db',
      THUMBNAILS_DIR: 'thumbnails',
      PREVIEWS_DIR: 'previews'
    })) {
      const absolute = path.join(root, directory);
      await fs.mkdir(absolute, { recursive: true });
      vi.stubEnv(key, absolute);
    }
    vi.stubEnv('LOCAL_INGEST_STARTUP_SCAN', 'false');
    vi.stubEnv('DERIVATIVE_MODE', 'lazy');

    ({ appConfig: config } = await import('../src/config/env.js'));
    expect(config.dbDir).toBe(path.join(root, 'db'));
    expect(config.thumbnailsDir).toBe(path.join(root, 'thumbnails'));
    expect(config.previewsDir).toBe(path.join(root, 'previews'));
    ({ databaseManager: db } = await import('../src/db/database.js'));
    repositories = await import('../src/db/repositories.js');
    ({ derivativeMigrationService: migrationService } = await import('../src/services/derivative-migration-service.js'));
    versions = await import('../src/utils/derivative-version.js');
    reelVersion = await import('../src/utils/reel-source-version.js');
    outputLock = await import('../src/services/derivative-output-lock.js');
    ({
      maintenanceOperationLock: maintenanceLock,
      MaintenanceOperationLock: MaintenanceOperationLockClass
    } = await import('../src/services/maintenance-operation-lock.js'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.doUnmock('../src/services/derivative-service.js');
    vi.doUnmock('../src/services/storage-service.js');
    db?.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    expect(path.dirname(root)).toBe(os.tmpdir());
    expect(path.basename(root)).toMatch(/^cosgallery-gc-lifecycle-/);
    await fs.rm(root, { recursive: true, force: true });
  });

  async function writeWithAge(filePath: string, content: string, ageMs: number): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content);
    const ts = new Date(Date.now() - ageMs);
    await fs.utimes(filePath, ts, ts);
  }

  async function writeStampedWithAge(filePath: string, content: string, version: string, ageMs: number): Promise<void> {
    await writeWithAge(filePath, content, ageMs);
    await versions.stampDerivative(filePath, version);
    const ts = new Date(Date.now() - ageMs);
    await fs.utimes(versions.derivativeStampPath(filePath), ts, ts);
  }

  async function seedIndexedMedia(
    filename: string,
    mediaType: 'image' | 'video' = 'image',
    options: {
      folderPath?: string;
      assetKey?: string;
      thumbnailPath?: string;
      previewPath?: string;
      sourceAgeMs?: number;
      createSource?: boolean;
    } = {}
  ) {
    const folderPath = options.folderPath ?? 'synthetic';
    const folder = repositories.folderRepository.getByFolderPath(folderPath) ?? repositories.folderRepository.upsert({
      slug: folderPath.replaceAll('/', '-'),
      name: path.posix.basename(folderPath),
      folderPath
    });
    const relativePath = `${folderPath}/${filename}`;
    const absolutePath = path.join(config.galleryRoot, ...relativePath.split('/'));
    let fileSize = 16;
    let mtimeMs = Date.now() - (options.sourceAgeMs ?? 0);
    if (options.createSource !== false) {
      await writeWithAge(absolutePath, `source:${relativePath}`, options.sourceAgeMs ?? 0);
      const stat = await fs.stat(absolutePath);
      fileSize = stat.size;
      mtimeMs = stat.mtimeMs;
    }
    const ext = path.extname(filename).toLowerCase();
    const assetKey = options.assetKey ?? createHash('sha256').update(relativePath).digest('hex').slice(0, 32);
    return repositories.imageRepository.upsert({
      folderId: folder.id,
      assetKey,
      filename,
      extension: ext,
      relativePath,
      absolutePath,
      fileSize,
      width: 1200,
      height: 800,
      mediaType,
      mimeType: getMimeTypeFromExtension(ext),
      durationMs: mediaType === 'video' ? 4000 : null,
      isAnimated: false,
      fingerprint: createFingerprint(relativePath, fileSize, mtimeMs),
      mtimeMs,
      firstSeenAt: '2026-01-01T00:00:00.000Z',
      sortTimestamp: mtimeMs,
      takenAt: mtimeMs,
      takenAtSource: 'mtime',
      exifJson: mediaType === 'image' ? '{}' : null,
      thumbnailPath: options.thumbnailPath ?? getThumbnailPathForAssetKey(assetKey),
      previewPath: options.previewPath ?? getPreviewPathForAssetKey(assetKey, mediaType),
      playbackStrategy: 'preview'
    });
  }

  async function seedWorkFixture(options: {
    creatorName?: string;
    albumName?: string;
    assetKey?: string;
  } = {}) {
    const creatorName = options.creatorName ?? 'Creator';
    const albumName = options.albumName ?? 'Album';
    const normalizedCreator = creatorName.toLowerCase();
    const conn = db.connection;
    const creatorId = Number(
      conn
        .prepare(
          'INSERT INTO archive_catalog_creators(canonical_name,normalized_name,seed_source,seed_source_creator_id) VALUES(?,?,?,?)'
        )
        .run(creatorName, normalizedCreator, 'test', `${normalizedCreator}-${randomUUID()}`).lastInsertRowid
    );
    const owner = repositories.folderRepository.upsert({
      slug: normalizedCreator,
      name: creatorName,
      folderPath: creatorName
    });
    const localFolderId = Number(
      conn
        .prepare(
          `INSERT INTO archive_catalog_local_creator_folders(gallery_folder_id,creator_id,root_path,relative_path,absolute_path,folder_name,match_status,scanned_at) VALUES(?,?,?,?,?,?,'matched',CURRENT_TIMESTAMP)`
        )
        .run(owner.id, creatorId, config.galleryRoot, creatorName, path.join(config.galleryRoot, creatorName), creatorName).lastInsertRowid
    );
    const workId = Number(
      conn
        .prepare('INSERT INTO archive_catalog_works(creator_id,display_title) VALUES(?,?)')
        .run(creatorId, `Work ${albumName}`).lastInsertRowid
    );

    const copyRel = `${creatorName}/${albumName}`;
    const copyAbs = path.join(config.galleryRoot, creatorName, albumName);
    const sourceFolder = repositories.folderRepository.upsert({
      slug: `${normalizedCreator}-${albumName.toLowerCase()}`,
      name: albumName,
      folderPath: copyRel,
      role: 'carousel_source',
      carouselOwnerFolderId: owner.id
    });
    const relPath = `${copyRel}/01.jpg`;
    const absPath = path.join(config.galleryRoot, ...relPath.split('/'));
    await writeWithAge(absPath, 'work-original', THIRTY_FIVE_DAYS_MS);
    const stat = await fs.stat(absPath);
    const assetKey = options.assetKey ?? createHash('sha256').update(relPath).digest('hex').slice(0, 32);
    const thumbRel = getThumbnailPathForAssetKey(assetKey);
    const previewRel = getPreviewPathForAssetKey(assetKey, 'image');
    const thumbAbs = path.join(config.thumbnailsDir, thumbRel);
    const previewAbs = path.join(config.previewsDir, previewRel);
    await writeWithAge(thumbAbs, 'work-thumb', THIRTY_FIVE_DAYS_MS);
    await writeWithAge(previewAbs, 'work-preview', THIRTY_FIVE_DAYS_MS);

    const image = repositories.imageRepository.upsert({
      folderId: sourceFolder.id,
      assetKey,
      filename: '01.jpg',
      extension: '.jpg',
      relativePath: relPath,
      absolutePath: absPath,
      fileSize: stat.size,
      width: 100,
      height: 100,
      mediaType: 'image',
      mimeType: 'image/jpeg',
      durationMs: null,
      fingerprint: relPath,
      mtimeMs: stat.mtimeMs,
      firstSeenAt: '2026-01-01T00:00:00.000Z',
      sortTimestamp: stat.mtimeMs,
      takenAt: stat.mtimeMs,
      takenAtSource: 'mtime',
      exifJson: null,
      thumbnailPath: thumbRel,
      previewPath: previewRel
    });
    const post = repositories.postRepository.upsertPostWithItems(
      {
        folderId: owner.id,
        sourcePath: copyRel,
        postType: 'carousel',
        sortTimestamp: 1,
        takenAt: 1,
        takenAtSource: 'mtime',
        isDeleted: 0,
        isTrashed: 0
      },
      [{ imageId: image.id, position: 1 }]
    );
    const localId = Number(
      conn
        .prepare(
          `INSERT INTO archive_catalog_local_works(local_creator_folder_id,work_id,post_id,relative_path,absolute_path,folder_name,image_count,total_bytes,match_status,scanned_at,identity_policy) VALUES(?,?,?,?,?,?,1,13,'matched',CURRENT_TIMESTAMP,'manual')`
        )
        .run(localFolderId, workId, post.id, albumName, copyAbs, albumName).lastInsertRowid
    );
    conn.prepare('UPDATE archive_catalog_works SET primary_local_work_id=? WHERE id=?').run(localId, workId);

    return { workId, image, post, absPath, thumbAbs, previewAbs, thumbRel, previewRel };
  }

  describe('NEW-01C: permanent-deletion quarantine protection & traversal safety', () => {
    it('preserves suspended permanent-deletion quarantine files with 35-day-old mtime', async () => {
      const opId = 'op-recovery-pending-01';
      const quarantinedThumb = path.join(
        config.thumbnailsDir,
        '.foldergram-delete-quarantine',
        'files',
        opId,
        '0-ab-thumb.webp'
      );
      const quarantinedPreview = path.join(
        config.previewsDir,
        '.foldergram-delete-quarantine',
        'files',
        opId,
        '1-ab-preview.webp'
      );
      await writeWithAge(quarantinedThumb, 'quarantined-thumb', THIRTY_FIVE_DAYS_MS);
      await writeWithAge(quarantinedPreview, 'quarantined-preview', THIRTY_FIVE_DAYS_MS);

      const summary = await migrationService.cleanupStaleDerivatives();

      expect(summary.deletedOrphans).toBe(0);
      await expect(fs.readFile(quarantinedThumb, 'utf8')).resolves.toBe('quarantined-thumb');
      await expect(fs.readFile(quarantinedPreview, 'utf8')).resolves.toBe('quarantined-preview');
    });

    it('preserves real PermanentDeletionService recovery_pending quarantine across GC and restores files cleanly', async () => {
      const { PermanentDeletionService, SimulatedDeletionInterruptionError } = await import(
        '../src/services/permanent-deletion-service.js'
      );
      const image = await seedIndexedMedia('old-quarantined.jpg', 'image', {
        folderPath: 'quarantine-e2e',
        sourceAgeMs: THIRTY_FIVE_DAYS_MS
      });
      const post = repositories.postRepository.findByImageId(image.id)!;
      const thumbAbs = path.join(config.thumbnailsDir, image.thumbnail_path);
      const previewAbs = path.join(config.previewsDir, image.preview_path);
      await writeWithAge(thumbAbs, 'old-thumb-bytes', THIRTY_FIVE_DAYS_MS);
      await writeWithAge(previewAbs, 'old-preview-bytes', THIRTY_FIVE_DAYS_MS);

      const interrupted = new PermanentDeletionService({
        afterQuarantine: () => {
          throw new SimulatedDeletionInterruptionError();
        }
      });
      await expect(interrupted.deletePost(post.id)).rejects.toBeInstanceOf(SimulatedDeletionInterruptionError);
      await expect(fs.stat(thumbAbs)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(previewAbs)).rejects.toMatchObject({ code: 'ENOENT' });

      // GC runs while recovery is pending on Day 0 (files carry 35-day-old mtime preserved by rename).
      await migrationService.cleanupStaleDerivatives();

      // Recovery restores every quarantined file cleanly.
      await new PermanentDeletionService().recoverPendingDeletions();

      await expect(fs.readFile(image.absolute_path, 'utf8')).resolves.toBe('source:quarantine-e2e/old-quarantined.jpg');
      await expect(fs.readFile(thumbAbs, 'utf8')).resolves.toBe('old-thumb-bytes');
      await expect(fs.readFile(previewAbs, 'utf8')).resolves.toBe('old-preview-bytes');
    });

    it('preserves real WorkRemovalService recovery_pending quarantine across GC and retry restores all files', async () => {
      const { PermanentDeletionService, SimulatedDeletionInterruptionError } = await import(
        '../src/services/permanent-deletion-service.js'
      );
      const { WorkRemovalService } = await import('../src/services/work-removal-service.js');

      const { workId, absPath, thumbAbs, previewAbs } = await seedWorkFixture();

      const baseService = new WorkRemovalService();
      const trashPreview = await baseService.preview(workId, 'trash');
      expect(trashPreview.blockers).toEqual([]);
      await baseService.execute(workId, trashPreview.previewToken);

      const interruptedDeletion = new PermanentDeletionService({
        afterQuarantine: () => {
          throw new SimulatedDeletionInterruptionError();
        }
      });
      const workService = new WorkRemovalService(undefined, interruptedDeletion);
      const permPreview = await workService.preview(workId, 'permanent');
      expect(permPreview.blockers).toEqual([]);
      await expect(workService.execute(workId, permPreview.previewToken)).rejects.toThrow('Simulated');
      expect(workService.status(permPreview.previewToken)).toMatchObject({
        state: 'recovery_pending',
        recoveryPending: true
      });

      // Run GC while Work removal is recovery_pending.
      await migrationService.cleanupStaleDerivatives();

      // Retry recovers quarantined files cleanly back to their original + derivative paths.
      await new WorkRemovalService().retry(permPreview.previewToken);
      expect(new WorkRemovalService().status(permPreview.previewToken).state).toBe('failed');
      await expect(fs.readFile(absPath, 'utf8')).resolves.toBe('work-original');
      await expect(fs.readFile(thumbAbs, 'utf8')).resolves.toBe('work-thumb');
      await expect(fs.readFile(previewAbs, 'utf8')).resolves.toBe('work-preview');
    });

    it('keeps 2-hex shard directories intact when GC deletes a co-located >30d orphan during recovery_pending so WorkRemovalService.retry() succeeds', async () => {
      const { PermanentDeletionService, SimulatedDeletionInterruptionError } = await import(
        '../src/services/permanent-deletion-service.js'
      );
      const { WorkRemovalService } = await import('../src/services/work-removal-service.js');

      const { workId, absPath, thumbAbs, previewAbs } = await seedWorkFixture({
        creatorName: 'ShardCreator',
        albumName: 'ShardAlbum',
        assetKey: 'ab111111111111111111111111111111'
      });

      const baseService = new WorkRemovalService();
      const trashPreview = await baseService.preview(workId, 'trash');
      expect(trashPreview.blockers).toEqual([]);
      await baseService.execute(workId, trashPreview.previewToken);

      const interruptedDeletion = new PermanentDeletionService({
        afterQuarantine: () => {
          throw new SimulatedDeletionInterruptionError();
        }
      });
      const workService = new WorkRemovalService(undefined, interruptedDeletion);
      const permPreview = await workService.preview(workId, 'permanent');
      expect(permPreview.blockers).toEqual([]);
      await expect(workService.execute(workId, permPreview.previewToken)).rejects.toThrow('Simulated');
      expect(workService.status(permPreview.previewToken)).toMatchObject({
        state: 'recovery_pending',
        recoveryPending: true
      });

      // Place >30d orphans in the EXACT SAME 2-hex shard directories emptied by quarantine.
      const coLocatedThumbOrphan = path.join(path.dirname(thumbAbs), 'co-located-orphan.webp');
      const coLocatedPreviewOrphan = path.join(path.dirname(previewAbs), 'co-located-orphan.webp');
      await writeStampedWithAge(coLocatedThumbOrphan, 'orphan-t', 'v-ot', THIRTY_FIVE_DAYS_MS);
      await writeStampedWithAge(coLocatedPreviewOrphan, 'orphan-p', 'v-op', THIRTY_FIVE_DAYS_MS);

      const summary = await migrationService.cleanupStaleDerivatives();

      // Orphans are deleted, yet shard directories remain intact so restoreEntry()->captureDirectoryGuard() succeeds!
      expect(summary.deletedOrphans).toBe(4);
      await expect(fs.stat(coLocatedThumbOrphan)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(coLocatedPreviewOrphan)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(path.dirname(thumbAbs))).resolves.toBeDefined();
      await expect(fs.stat(path.dirname(previewAbs))).resolves.toBeDefined();

      await new WorkRemovalService().retry(permPreview.previewToken);
      expect(new WorkRemovalService().status(permPreview.previewToken).state).toBe('failed');
      await expect(fs.readFile(absPath, 'utf8')).resolves.toBe('work-original');
      await expect(fs.readFile(thumbAbs, 'utf8')).resolves.toBe('work-thumb');
      await expect(fs.readFile(previewAbs, 'utf8')).resolves.toBe('work-preview');
    });

    it('protects unquarantined pending journal targets (asset + sidecar) and suppresses shard pruning on corrupt journals', async () => {
      const journalsDir = path.join(config.galleryRoot, '.foldergram-delete-quarantine', 'journals');
      await fs.mkdir(journalsDir, { recursive: true });

      const unquarantinedThumbRel = 'cd/unquarantined-target.webp';
      const unquarantinedPreviewRel = 'ef/unquarantined-preview.webp';
      const unquarantinedThumbAbs = path.join(config.thumbnailsDir, ...unquarantinedThumbRel.split('/'));
      const unquarantinedPreviewAbs = path.join(config.previewsDir, ...unquarantinedPreviewRel.split('/'));
      await writeStampedWithAge(unquarantinedThumbAbs, 'unq-thumb', 'v-unq-t', THIRTY_FIVE_DAYS_MS);
      await writeStampedWithAge(unquarantinedPreviewAbs, 'unq-preview', 'v-unq-p', THIRTY_FIVE_DAYS_MS);

      const journalFile = path.join(journalsDir, `${randomUUID()}.json`);
      await fs.writeFile(
        journalFile,
        JSON.stringify({
          version: 1,
          operationId: path.basename(journalFile, '.json'),
          postId: 1,
          folderSlug: 'test',
          createdAt: new Date().toISOString(),
          entries: [
            {
              root: 'thumbnails',
              originalRelativePath: unquarantinedThumbRel,
              quarantineRelativePath: '.foldergram-delete-quarantine/files/op/0000-thumbnails',
              wasPresent: true,
              identity: { device: '1', inode: '1', size: '9', modifiedNanoseconds: '1' }
            },
            {
              root: 'previews',
              originalRelativePath: unquarantinedPreviewRel,
              quarantineRelativePath: '.foldergram-delete-quarantine/files/op/0001-previews',
              wasPresent: true,
              identity: { device: '1', inode: '2', size: '11', modifiedNanoseconds: '1' }
            }
          ]
        })
      );

      const summary = await migrationService.cleanupStaleDerivatives();
      expect(summary.deletedOrphans).toBe(0);
      await expect(fs.readFile(unquarantinedThumbAbs, 'utf8')).resolves.toBe('unq-thumb');
      await expect(fs.stat(versions.derivativeStampPath(unquarantinedThumbAbs))).resolves.toBeDefined();
      await expect(fs.readFile(unquarantinedPreviewAbs, 'utf8')).resolves.toBe('unq-preview');
      await expect(fs.stat(versions.derivativeStampPath(unquarantinedPreviewAbs))).resolves.toBeDefined();

      // Corrupt journal: conservatively suppresses directory pruning even while deleting unrelated stale orphans.
      await fs.writeFile(journalFile, '{not-valid-json');
      const orphanInShard = path.join(config.thumbnailsDir, '99', 'corrupt-journal-orphan.webp');
      await writeWithAge(orphanInShard, 'orphan', THIRTY_FIVE_DAYS_MS);

      const summary2 = await migrationService.cleanupStaleDerivatives();
      expect(summary2.deletedOrphans).toBeGreaterThanOrEqual(1);
      await expect(fs.stat(orphanInShard)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(path.dirname(orphanInShard))).resolves.toBeDefined();
    });

    it('preserves WorkRemovalService cleanup_pending quarantine across GC and WorkRemovalService.retry() completes cleanly', async () => {
      const { PermanentDeletionService } = await import('../src/services/permanent-deletion-service.js');
      const { WorkRemovalService } = await import('../src/services/work-removal-service.js');

      const { workId, thumbAbs, previewAbs } = await seedWorkFixture({
        creatorName: 'CleanupCreator',
        albumName: 'CleanupAlbum',
        assetKey: 'cd222222222222222222222222222222'
      });

      const baseService = new WorkRemovalService();
      const trashPreview = await baseService.preview(workId, 'trash');
      expect(trashPreview.blockers).toEqual([]);
      await baseService.execute(workId, trashPreview.previewToken);

      const failingCleanupEngine = new PermanentDeletionService();
      vi.spyOn(failingCleanupEngine as unknown as { cleanupCommittedJournal: () => Promise<void> }, 'cleanupCommittedJournal')
        .mockRejectedValueOnce(new Error('Simulated disk cleanup failure'));
      const workService = new WorkRemovalService(undefined, failingCleanupEngine);
      const permPreview = await workService.preview(workId, 'permanent');
      expect(permPreview.blockers).toEqual([]);
      expect(await workService.execute(workId, permPreview.previewToken)).toMatchObject({
        state: 'cleanup_pending',
        cleanupPending: true,
        filesRemoved: false
      });

      // Co-located >30d orphan in the same shard while cleanup_pending is active.
      const coLocatedOrphan = path.join(path.dirname(thumbAbs), 'cleanup-pending-orphan.webp');
      await writeWithAge(coLocatedOrphan, 'cp-orphan', THIRTY_FIVE_DAYS_MS);

      await migrationService.cleanupStaleDerivatives();

      // Quarantined files & shard survive GC; retry completes permanent removal cleanly!
      await expect(fs.stat(path.dirname(thumbAbs))).resolves.toBeDefined();
      await expect(fs.stat(path.dirname(previewAbs))).resolves.toBeDefined();
      const retried = await new WorkRemovalService().retry(permPreview.previewToken);
      expect(retried).toMatchObject({
        state: 'completed',
        filesRemoved: true,
        cleanupPending: false
      });
    });

    it('skips mixed-case quarantine directories and never follows symlinks or NTFS junctions', async () => {
      const mixedCaseQuarantine = path.join(
        config.thumbnailsDir,
        '.Foldergram-Delete-Quarantine',
        'files',
        'op-mixed',
        'saved.webp'
      );
      await writeWithAge(mixedCaseQuarantine, 'mixed-case-protected', THIRTY_FIVE_DAYS_MS);

      const outsideDir = path.join(root, 'outside-protected');
      const outsideFile = path.join(outsideDir, 'must-not-delete.webp');
      await writeWithAge(outsideFile, 'outside-data', THIRTY_FIVE_DAYS_MS);

      const linkInCache = path.join(config.thumbnailsDir, 'aa', 'linked-dir');
      await fs.mkdir(path.dirname(linkInCache), { recursive: true });
      await fs.symlink(outsideDir, linkInCache, process.platform === 'win32' ? 'junction' : 'dir');

      const linkToQuarantine = path.join(config.previewsDir, 'bb', 'link-to-quarantine');
      await fs.mkdir(path.dirname(linkToQuarantine), { recursive: true });
      await fs.symlink(
        path.join(config.thumbnailsDir, '.Foldergram-Delete-Quarantine'),
        linkToQuarantine,
        process.platform === 'win32' ? 'junction' : 'dir'
      );

      const summary = await migrationService.cleanupStaleDerivatives();

      expect(summary.deletedOrphans).toBe(0);
      await expect(fs.readFile(mixedCaseQuarantine, 'utf8')).resolves.toBe('mixed-case-protected');
      await expect(fs.readFile(outsideFile, 'utf8')).resolves.toBe('outside-data');
      expect((await fs.lstat(linkInCache)).isSymbolicLink()).toBe(true);
      expect((await fs.lstat(linkToQuarantine)).isSymbolicLink()).toBe(true);
    });

    it('blocks ancestor NTFS junction/symlink bypass in both soft-delete GC and migrateDerivativeFile', async () => {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';

      // 1) Soft-delete GC ancestor junction bypass: thumbnails/aa -> outsideGcDir
      const outsideGcDir = path.join(root, 'outside-gc-victim');
      const outsideGcVictim = path.join(outsideGcDir, 'victim.webp');
      await writeStampedWithAge(outsideGcVictim, 'do-not-delete-gc', 'v-gc', THIRTY_FIVE_DAYS_MS);

      const gcJunction = path.join(config.thumbnailsDir, 'aa');
      await fs.symlink(outsideGcDir, gcJunction, linkType);

      const softRec = await seedIndexedMedia('junction-soft.jpg', 'image', {
        folderPath: 'junc-gc',
        thumbnailPath: 'aa/victim.webp',
        previewPath: 'bb/missing-preview.webp',
        createSource: false
      });
      const expiredIso = new Date(Date.now() - THIRTY_FIVE_DAYS_MS).toISOString();
      db.connection.prepare('UPDATE images SET is_deleted = 1, deleted_at = ? WHERE id = ?').run(expiredIso, softRec.id);

      const gcSummary = await migrationService.cleanupStaleDerivatives();
      expect(gcSummary.deletedFiles).toBe(0);
      await expect(fs.readFile(outsideGcVictim, 'utf8')).resolves.toBe('do-not-delete-gc');
      await expect(fs.stat(versions.derivativeStampPath(outsideGcVictim))).resolves.toBeDefined();

      // 2) migrateDerivativeFile source ancestor junction & target ancestor junction
      const outsideMigSrc = path.join(root, 'outside-mig-src');
      const outsideMigSrcFile = path.join(outsideMigSrc, 'legacy.webp');
      await writeStampedWithAge(outsideMigSrcFile, 'outside-src-bytes', 'v-src', DAY_MS);
      await fs.symlink(outsideMigSrc, path.join(config.thumbnailsDir, 'src-link'), linkType);

      const outsideMigDst = path.join(root, 'outside-mig-dst');
      await fs.mkdir(outsideMigDst, { recursive: true });
      await fs.symlink(outsideMigDst, path.join(config.thumbnailsDir, '66'), linkType);

      const srcLinkKey = '55555555555555555555555555555555';
      const dstLinkKey = '66666666666666666666666666666666';
      await seedIndexedMedia('mig-src-junc.jpg', 'image', {
        folderPath: 'junc-mig',
        assetKey: srcLinkKey,
        thumbnailPath: 'src-link/legacy.webp',
        previewPath: 'junc-mig/none-1.webp',
        createSource: false
      });

      const realLocalLegacy = path.join(config.thumbnailsDir, 'real-legacy', 'target-junc.webp');
      await writeWithAge(realLocalLegacy, 'local-legacy-bytes', DAY_MS);
      await seedIndexedMedia('mig-dst-junc.jpg', 'image', {
        folderPath: 'junc-mig',
        assetKey: dstLinkKey,
        thumbnailPath: 'real-legacy/target-junc.webp',
        previewPath: 'junc-mig/none-2.webp',
        createSource: false
      });

      repositories.appSettingsRepository.remove(DERIVATIVE_STORAGE_LAYOUT_VERSION_SETTING_KEY);
      repositories.appSettingsRepository.remove(DERIVATIVE_STORAGE_MIGRATION_COMPLETE_AT_SETTING_KEY);
      await migrationService.ensureMigrated();

      // Source ancestor junction untouched; target ancestor junction did not receive any file!
      await expect(fs.readFile(outsideMigSrcFile, 'utf8')).resolves.toBe('outside-src-bytes');
      await expect(fs.stat(path.join(config.thumbnailsDir, getThumbnailPathForAssetKey(srcLinkKey)))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.readFile(realLocalLegacy, 'utf8')).resolves.toBe('local-legacy-bytes');
      expect(await fs.readdir(outsideMigDst)).toEqual([]);
    });
  });

  describe('NEW-01A: sidecar lifecycle, orphans, soft-delete retention, and temp candidates', () => {
    it('preserves 35-day-old .version.json sidecars for live indexed assets with zero lazy re-encode', async () => {
      const generateThumb = vi.fn();
      const generatePreview = vi.fn();
      vi.doMock('../src/services/derivative-service.js', () => ({
        generateThumbnailDerivative: generateThumb,
        generatePreviewDerivative: generatePreview,
        generateDerivatives: vi.fn()
      }));

      const image = await seedIndexedMedia('live-photo.jpg', 'image');
      const thumbAbs = path.join(config.thumbnailsDir, image.thumbnail_path);
      const previewAbs = path.join(config.previewsDir, image.preview_path);
      const thumbVersion = versions.imageDerivativeVersion(image, 'thumbnail');
      const previewVersion = versions.imageDerivativeVersion(image, 'preview');

      await writeStampedWithAge(thumbAbs, 'live-thumb', thumbVersion, THIRTY_FIVE_DAYS_MS);
      await writeStampedWithAge(previewAbs, 'live-preview', previewVersion, THIRTY_FIVE_DAYS_MS);

      await migrationService.cleanupStaleDerivatives();

      await expect(fs.stat(versions.derivativeStampPath(thumbAbs))).resolves.toBeDefined();
      await expect(fs.stat(versions.derivativeStampPath(previewAbs))).resolves.toBeDefined();
      expect(await versions.hasCurrentDerivative(thumbAbs, thumbVersion)).toBe(true);
      expect(await versions.hasCurrentDerivative(previewAbs, previewVersion)).toBe(true);

      const { lazyThumbnailsRouter, lazyPreviewsRouter } = await import('../src/routes/lazy-derivatives.js');
      const app = express()
        .use('/thumbnails', lazyThumbnailsRouter)
        .use('/previews', lazyPreviewsRouter);
      const thumbRes = await requestTestApp(app, 'GET', `/thumbnails/${image.thumbnail_path}?v=${thumbVersion}`);
      const previewRes = await requestTestApp(app, 'GET', `/previews/${image.preview_path}?v=${previewVersion}`);
      expect(thumbRes.status).toBe(200);
      expect(thumbRes.body).toBe('live-thumb');
      expect(previewRes.status).toBe(200);
      expect(previewRes.body).toBe('live-preview');
      expect(generateThumb).not.toHaveBeenCalled();
      expect(generatePreview).not.toHaveBeenCalled();
    });

    it('cleans 35-day-old orphan pairs, sidecar-only orphans, and asset-only orphans while keeping fresh orphans', async () => {
      const pairAsset = path.join(config.thumbnailsDir, 'aa', 'orphan-pair.webp');
      await writeStampedWithAge(pairAsset, 'orphan-pair', 'ver-pair', THIRTY_FIVE_DAYS_MS);

      const sidecarOnly = path.join(config.thumbnailsDir, 'bb', 'orphan-sidecar.webp.version.json');
      await writeWithAge(sidecarOnly, '{"version":"v","size":1,"mtimeMs":1}', THIRTY_FIVE_DAYS_MS);

      const assetOnly = path.join(config.previewsDir, 'cc', 'orphan-asset.webp');
      await writeWithAge(assetOnly, 'orphan-asset', THIRTY_FIVE_DAYS_MS);

      const freshOrphan = path.join(config.previewsDir, 'dd', 'fresh-orphan.webp');
      await writeStampedWithAge(freshOrphan, 'fresh-orphan', 'ver-fresh', DAY_MS * 5);

      const summary = await migrationService.cleanupStaleDerivatives();

      expect(summary.deletedOrphans).toBe(4);
      await expect(fs.stat(pairAsset)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(versions.derivativeStampPath(pairAsset))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(sidecarOnly)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(assetOnly)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(path.dirname(pairAsset))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(path.dirname(sidecarOnly))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(path.dirname(assetOnly))).rejects.toMatchObject({ code: 'ENOENT' });

      await expect(fs.readFile(freshOrphan, 'utf8')).resolves.toBe('fresh-orphan');
      await expect(fs.stat(versions.derivativeStampPath(freshOrphan))).resolves.toBeDefined();
    });

    it('cleans expired soft-deleted (>30d) asset + sidecar pairs and retains soft-deleted (<30d) and active media-trash pairs', async () => {
      const expired = await seedIndexedMedia('expired-soft.jpg', 'image');
      const retained = await seedIndexedMedia('retained-soft.jpg', 'image');
      const trashed = await seedIndexedMedia('media-trashed.jpg', 'image');
      const trashedPost = repositories.postRepository.findByImageId(trashed.id)!;

      const expiredIso = new Date(Date.now() - THIRTY_FIVE_DAYS_MS).toISOString();
      const retainedIso = new Date(Date.now() - DAY_MS * 5).toISOString();

      db.connection.prepare('UPDATE images SET is_deleted = 1, deleted_at = ? WHERE id = ?').run(expiredIso, expired.id);
      db.connection.prepare('UPDATE images SET is_deleted = 1, deleted_at = ? WHERE id = ?').run(retainedIso, retained.id);
      db.connection.prepare('UPDATE images SET is_deleted = 1, deleted_at = ?, is_trashed = 1, trashed_at = ? WHERE id = ?').run(
        expiredIso,
        expiredIso,
        trashed.id
      );
      db.connection.prepare(
        `INSERT INTO media_trash_entries(image_id,post_id,original_position,original_post_type,original_order_json,trashed_at,active)
         VALUES(?,?,1,'single','[]',?,1)`
      ).run(trashed.id, trashedPost.id, expiredIso);

      for (const rec of [expired, retained, trashed]) {
        await writeStampedWithAge(
          path.join(config.thumbnailsDir, rec.thumbnail_path),
          `thumb-${rec.filename}`,
          versions.imageDerivativeVersion(rec, 'thumbnail'),
          THIRTY_FIVE_DAYS_MS
        );
        await writeStampedWithAge(
          path.join(config.previewsDir, rec.preview_path),
          `preview-${rec.filename}`,
          versions.imageDerivativeVersion(rec, 'preview'),
          THIRTY_FIVE_DAYS_MS
        );
      }

      const summary = await migrationService.cleanupStaleDerivatives();

      expect(summary.deletedFiles).toBe(4);
      expect(summary.deletedOrphans).toBe(0);

      await expect(fs.stat(path.join(config.thumbnailsDir, expired.thumbnail_path))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(versions.derivativeStampPath(path.join(config.thumbnailsDir, expired.thumbnail_path)))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(path.join(config.previewsDir, expired.preview_path))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(versions.derivativeStampPath(path.join(config.previewsDir, expired.preview_path)))).rejects.toMatchObject({ code: 'ENOENT' });

      for (const kept of [retained, trashed]) {
        const t = path.join(config.thumbnailsDir, kept.thumbnail_path);
        const p = path.join(config.previewsDir, kept.preview_path);
        await expect(fs.stat(t)).resolves.toBeDefined();
        await expect(fs.stat(versions.derivativeStampPath(t))).resolves.toBeDefined();
        await expect(fs.stat(p)).resolves.toBeDefined();
        await expect(fs.stat(versions.derivativeStampPath(p))).resolves.toBeDefined();
      }
    });

    it('cleans >24h media/stamp temp files under owner write lock and keeps fresh <24h temp files', async () => {
      const oldMediaTemp = path.join(config.thumbnailsDir, 'aa', `.asset.${randomUUID()}.tmp.webp`);
      const oldStampTemp = path.join(config.thumbnailsDir, 'aa', `asset.webp.version.json.${randomUUID()}.tmp`);
      const freshMediaTemp = path.join(config.previewsDir, 'bb', `.fresh.${randomUUID()}.tmp.mp4`);
      const freshStampTemp = path.join(config.previewsDir, 'bb', `fresh.mp4.version.json.${randomUUID()}.tmp`);

      await writeWithAge(oldMediaTemp, 'stale-temp', HOUR_MS * 26);
      await writeWithAge(oldStampTemp, 'stale-stamp-temp', HOUR_MS * 26);
      await writeWithAge(freshMediaTemp, 'fresh-temp', HOUR_MS * 2);
      await writeWithAge(freshStampTemp, 'fresh-stamp-temp', HOUR_MS * 2);

      const summary = await migrationService.cleanupStaleDerivatives();

      expect(summary.deletedTempFiles).toBe(2);
      await expect(fs.stat(oldMediaTemp)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(oldStampTemp)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.readFile(freshMediaTemp, 'utf8')).resolves.toBe('fresh-temp');
      await expect(fs.readFile(freshStampTemp, 'utf8')).resolves.toBe('fresh-stamp-temp');
    });
  });

  describe('Safe sidecar migration (migrateDerivativeFile)', () => {
    function resetMigrationFlags() {
      repositories.appSettingsRepository.remove(DERIVATIVE_STORAGE_LAYOUT_VERSION_SETTING_KEY);
      repositories.appSettingsRepository.remove(DERIVATIVE_STORAGE_MIGRATION_COMPLETE_AT_SETTING_KEY);
    }

    it('migrates a valid matching stamp and discards a mismatched/stale stamp without copying to target', async () => {
      const validAssetKey = '11111111111111111111111111111111';
      const validLegacyThumb = getThumbnailRelativePath('mig/valid.jpg');
      const validLegacyPreview = getPreviewRelativePath('mig/valid.jpg', 'image');
      const validRec = await seedIndexedMedia('valid.jpg', 'image', {
        folderPath: 'mig',
        assetKey: validAssetKey,
        thumbnailPath: validLegacyThumb,
        previewPath: validLegacyPreview,
        createSource: false
      });

      const validThumbSrc = path.join(config.thumbnailsDir, validLegacyThumb);
      const validPreviewSrc = path.join(config.previewsDir, validLegacyPreview);
      const thumbVer = versions.imageDerivativeVersion(validRec, 'thumbnail');
      await writeStampedWithAge(validThumbSrc, 'valid-thumb', thumbVer, DAY_MS);

      // Preview has a mismatched stamp (wrong size/mtime) -> asset migrates, stale stamp discarded.
      await writeWithAge(validPreviewSrc, 'valid-preview-bytes', DAY_MS);
      await fs.writeFile(
        versions.derivativeStampPath(validPreviewSrc),
        JSON.stringify({ version: 'wrong', size: 999999, mtimeMs: 1 })
      );

      resetMigrationFlags();
      await migrationService.ensureMigrated();

      const nextThumbAbs = path.join(config.thumbnailsDir, getThumbnailPathForAssetKey(validAssetKey));
      const nextPreviewAbs = path.join(config.previewsDir, getPreviewPathForAssetKey(validAssetKey, 'image'));

      await expect(fs.readFile(nextThumbAbs, 'utf8')).resolves.toBe('valid-thumb');
      expect(await versions.hasCurrentDerivative(nextThumbAbs, thumbVer)).toBe(true);
      await expect(fs.stat(validThumbSrc)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(versions.derivativeStampPath(validThumbSrc))).rejects.toMatchObject({ code: 'ENOENT' });

      await expect(fs.readFile(nextPreviewAbs, 'utf8')).resolves.toBe('valid-preview-bytes');
      await expect(fs.stat(versions.derivativeStampPath(nextPreviewAbs))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(versions.derivativeStampPath(validPreviewSrc))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('preserves existing destination stamp when target exists and cleans obsolete source + source stamp', async () => {
      const assetKey = '22222222222222222222222222222222';
      const legacyThumb = getThumbnailRelativePath('mig-exists/photo.jpg');
      const legacyPreview = getPreviewRelativePath('mig-exists/photo.jpg', 'image');
      const rec = await seedIndexedMedia('photo.jpg', 'image', {
        folderPath: 'mig-exists',
        assetKey,
        thumbnailPath: legacyThumb,
        previewPath: legacyPreview,
        createSource: false
      });

      const targetThumbRel = getThumbnailPathForAssetKey(assetKey);
      const targetThumbAbs = path.join(config.thumbnailsDir, targetThumbRel);
      const legacyThumbAbs = path.join(config.thumbnailsDir, legacyThumb);
      const currentVer = versions.imageDerivativeVersion(rec, 'thumbnail');

      await writeStampedWithAge(targetThumbAbs, 'newer-destination-bytes', currentVer, HOUR_MS);
      const expectedTargetStamp = await fs.readFile(versions.derivativeStampPath(targetThumbAbs), 'utf8');
      await writeStampedWithAge(legacyThumbAbs, 'obsolete-legacy-bytes', 'old-version', DAY_MS * 10);

      resetMigrationFlags();
      await migrationService.ensureMigrated();

      await expect(fs.readFile(targetThumbAbs, 'utf8')).resolves.toBe('newer-destination-bytes');
      await expect(fs.readFile(versions.derivativeStampPath(targetThumbAbs), 'utf8')).resolves.toBe(expectedTargetStamp);
      expect(await versions.hasCurrentDerivative(targetThumbAbs, currentVer)).toBe(true);
      await expect(fs.stat(legacyThumbAbs)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(versions.derivativeStampPath(legacyThumbAbs))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('handles asset-only, sidecar-only, interrupted retry promotion, idempotency, and EBUSY tolerance', async () => {
      // 1) Asset-only + stray target stamp is discarded cleanly
      const assetOnlyKey = '33333333333333333333333333333333';
      const assetOnlyLegacy = getThumbnailRelativePath('mig-edge/asset-only.jpg');
      const sidecarOnlyLegacy = getPreviewRelativePath('mig-edge/asset-only.jpg', 'image');
      await seedIndexedMedia('asset-only.jpg', 'image', {
        folderPath: 'mig-edge',
        assetKey: assetOnlyKey,
        thumbnailPath: assetOnlyLegacy,
        previewPath: sidecarOnlyLegacy,
        createSource: false
      });
      const assetOnlySrc = path.join(config.thumbnailsDir, assetOnlyLegacy);
      const assetOnlyDst = path.join(config.thumbnailsDir, getThumbnailPathForAssetKey(assetOnlyKey));
      await writeWithAge(assetOnlySrc, 'asset-only-body', DAY_MS);
      await writeWithAge(versions.derivativeStampPath(assetOnlyDst), '{"version":"stray","size":1,"mtimeMs":1}', DAY_MS);

      // Sidecar-only at legacy preview path (no asset on either side)
      const sidecarOnlySrcStamp = versions.derivativeStampPath(path.join(config.previewsDir, sidecarOnlyLegacy));
      const sidecarOnlyDstStamp = versions.derivativeStampPath(
        path.join(config.previewsDir, getPreviewPathForAssetKey(assetOnlyKey, 'image'))
      );
      await writeWithAge(sidecarOnlySrcStamp, '{"version":"orphan","size":1,"mtimeMs":1}', DAY_MS);

      // 2) Interrupted retry: asset already moved to target, stamp left at legacy path matching target stat
      const retryKey = '44444444444444444444444444444444';
      const retryLegacyThumb = getThumbnailRelativePath('mig-edge/retry.jpg');
      const retryLegacyPreview = getPreviewRelativePath('mig-edge/retry.jpg', 'image');
      const retryRec = await seedIndexedMedia('retry.jpg', 'image', {
        folderPath: 'mig-edge',
        assetKey: retryKey,
        thumbnailPath: retryLegacyThumb,
        previewPath: retryLegacyPreview,
        createSource: false
      });
      const retryVer = versions.imageDerivativeVersion(retryRec, 'thumbnail');
      const retryLegacyThumbAbs = path.join(config.thumbnailsDir, retryLegacyThumb);
      const retryTargetThumbAbs = path.join(config.thumbnailsDir, getThumbnailPathForAssetKey(retryKey));
      await writeStampedWithAge(retryTargetThumbAbs, 'already-moved-asset', retryVer, DAY_MS);
      // Simulate crash right after renaming asset: move the valid stamp back to legacy path.
      await fs.mkdir(path.dirname(retryLegacyThumbAbs), { recursive: true });
      await fs.rename(versions.derivativeStampPath(retryTargetThumbAbs), versions.derivativeStampPath(retryLegacyThumbAbs));

      // Inject a one-time EBUSY on the first stamp rename to verify safe retry tolerance.
      const realRename = fs.rename.bind(fs);
      let injectedBusy = false;
      const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
        if (!injectedBusy && String(oldPath) === versions.derivativeStampPath(retryLegacyThumbAbs)) {
          injectedBusy = true;
          throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
        }
        return realRename(oldPath, newPath);
      });

      resetMigrationFlags();
      await migrationService.ensureMigrated();
      renameSpy.mockRestore();

      expect(injectedBusy).toBe(true);
      await expect(fs.readFile(assetOnlyDst, 'utf8')).resolves.toBe('asset-only-body');
      await expect(fs.stat(versions.derivativeStampPath(assetOnlyDst))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(sidecarOnlyDstStamp)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(sidecarOnlySrcStamp)).rejects.toMatchObject({ code: 'ENOENT' });
      // Retry stamp stayed at legacy path during EBUSY; revert row path & rerun migration -> promotes cleanly!
      await expect(fs.stat(versions.derivativeStampPath(retryLegacyThumbAbs))).resolves.toBeDefined();
      repositories.imageRepository.updateDerivativePaths(retryRec.id, retryLegacyThumb, retryLegacyPreview);
      resetMigrationFlags();
      await migrationService.ensureMigrated();
      expect(await versions.hasCurrentDerivative(retryTargetThumbAbs, retryVer)).toBe(true);
      await expect(fs.stat(versions.derivativeStampPath(retryLegacyThumbAbs))).rejects.toMatchObject({ code: 'ENOENT' });

      // Idempotent second run preserves migrated target + stamp.
      resetMigrationFlags();
      await migrationService.ensureMigrated();
      expect(await versions.hasCurrentDerivative(retryTargetThumbAbs, retryVer)).toBe(true);
    });

    it('never overwrites a destination symlink/junction or non-regular file during migrateDerivativeFile', async () => {
      const outsideDir = path.join(root, 'outside-dst-symlink-target');
      const outsideFile = path.join(outsideDir, 'precious.webp');
      await writeWithAge(outsideFile, 'precious-outside', DAY_MS);

      const symKey = '77777777777777777777777777777777';
      const symLegacyThumb = getThumbnailRelativePath('mig-sym/dest-sym.jpg');
      const symLegacyPreview = getPreviewRelativePath('mig-sym/dest-sym.jpg', 'image');
      await seedIndexedMedia('dest-sym.jpg', 'image', {
        folderPath: 'mig-sym',
        assetKey: symKey,
        thumbnailPath: symLegacyThumb,
        previewPath: symLegacyPreview,
        createSource: false
      });

      const srcThumbAbs = path.join(config.thumbnailsDir, symLegacyThumb);
      const dstThumbAbs = path.join(config.thumbnailsDir, getThumbnailPathForAssetKey(symKey));
      await writeWithAge(srcThumbAbs, 'legacy-src-thumb', DAY_MS);
      await createSymlinkOrJunction(outsideFile, outsideDir, dstThumbAbs);
      expect((await fs.lstat(dstThumbAbs)).isSymbolicLink()).toBe(true);

      // Non-regular directory sitting at destination stamp path must also abort migration safely.
      const srcPreviewAbs = path.join(config.previewsDir, symLegacyPreview);
      const dstPreviewAbs = path.join(config.previewsDir, getPreviewPathForAssetKey(symKey, 'image'));
      await writeWithAge(srcPreviewAbs, 'legacy-src-preview', DAY_MS);
      await fs.mkdir(versions.derivativeStampPath(dstPreviewAbs), { recursive: true });

      const renameSpy = vi.spyOn(fs, 'rename');
      resetMigrationFlags();
      await migrationService.ensureMigrated();

      const targetPathsRenamedTo = renameSpy.mock.calls.map(([, dst]) => String(dst));
      expect(targetPathsRenamedTo).not.toContain(dstThumbAbs);
      expect(targetPathsRenamedTo).not.toContain(dstPreviewAbs);
      renameSpy.mockRestore();

      expect((await fs.lstat(dstThumbAbs)).isSymbolicLink()).toBe(true);
      await expect(fs.readFile(srcThumbAbs, 'utf8')).resolves.toBe('legacy-src-thumb');
      await expect(fs.readFile(outsideFile, 'utf8')).resolves.toBe('precious-outside');
      expect((await fs.lstat(versions.derivativeStampPath(dstPreviewAbs))).isDirectory()).toBe(true);
      await expect(fs.readFile(srcPreviewAbs, 'utf8')).resolves.toBe('legacy-src-preview');
    });

    it('cleans stray destination stamp when matching source stamp rename hits EBUSY', async () => {
      const busyKey = '88888888888888888888888888888888';
      const legacyThumb = getThumbnailRelativePath('mig-stray-busy/photo.jpg');
      const legacyPreview = getPreviewRelativePath('mig-stray-busy/photo.jpg', 'image');
      const rec = await seedIndexedMedia('photo.jpg', 'image', {
        folderPath: 'mig-stray-busy',
        assetKey: busyKey,
        thumbnailPath: legacyThumb,
        previewPath: legacyPreview,
        createSource: false
      });

      const srcThumbAbs = path.join(config.thumbnailsDir, legacyThumb);
      const dstThumbAbs = path.join(config.thumbnailsDir, getThumbnailPathForAssetKey(busyKey));
      const srcStampAbs = versions.derivativeStampPath(srcThumbAbs);
      const dstStampAbs = versions.derivativeStampPath(dstThumbAbs);
      const validVer = versions.imageDerivativeVersion(rec, 'thumbnail');

      await writeStampedWithAge(srcThumbAbs, 'moved-asset-bytes', validVer, DAY_MS);
      // Stray mismatched stamp already sitting at destination with no destination asset!
      await writeWithAge(dstStampAbs, JSON.stringify({ version: 'old-stray', size: 1, mtimeMs: 1 }), DAY_MS);

      const realRename = fs.rename.bind(fs);
      let injectedStampBusy = false;
      const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
        if (!injectedStampBusy && String(oldPath) === srcStampAbs && String(newPath) === dstStampAbs) {
          injectedStampBusy = true;
          throw Object.assign(new Error('EBUSY: stamp busy'), { code: 'EBUSY' });
        }
        return realRename(oldPath, newPath);
      });

      resetMigrationFlags();
      await migrationService.ensureMigrated();
      renameSpy.mockRestore();

      expect(injectedStampBusy).toBe(true);
      await expect(fs.readFile(dstThumbAbs, 'utf8')).resolves.toBe('moved-asset-bytes');
      // Stray destination stamp MUST be removed so an old mismatched stamp is never attached to the moved asset!
      await expect(fs.stat(dstStampAbs)).rejects.toMatchObject({ code: 'ENOENT' });
      // Source stamp stays at legacy path because rename hit EBUSY.
      await expect(fs.stat(srcStampAbs)).resolves.toBeDefined();
    });
  });

  describe('TOCTOU safety, lock normalization, concurrency, and error boundaries', () => {
    it('does not delete an orphan regenerated after enumeration before GC acquires its write lock', async () => {
      const orphanRel = 'aa/race-orphan.webp';
      const orphanAbs = path.join(config.thumbnailsDir, ...orphanRel.split('/'));
      await writeStampedWithAge(orphanAbs, 'old-orphan', 'v-old', THIRTY_FIVE_DAYS_MS);

      const writerEntered = createDeferred<void>();
      const writerGate = createDeferred<void>();
      const gcWaitingForLock = createDeferred<void>();

      const realRunExclusive = MaintenanceOperationLockClass.prototype.runExclusive;
      let exclusiveCalls = 0;
      const lockSpy = vi.spyOn(MaintenanceOperationLockClass.prototype, 'runExclusive').mockImplementation(function (
        this: InstanceType<typeof MaintenanceOperationLockClass>,
        op
      ) {
        exclusiveCalls += 1;
        if (exclusiveCalls === 2) {
          gcWaitingForLock.resolve();
        }
        return realRunExclusive.call(this, op);
      });

      try {
        const holder = outputLock.withDerivativeOutputWrite(orphanAbs, async () => {
          writerEntered.resolve();
          await writerGate.promise;
          // File is regenerated right before releasing the write lock (after GC enumerated it).
          await fs.writeFile(orphanAbs, 'freshly-regenerated');
          await versions.stampDerivative(orphanAbs, 'v-new');
        });
        await withTimeout(writerEntered.promise, 2000, 'writerEntered');

        const gcPromise = migrationService.cleanupStaleDerivatives();
        await withTimeout(gcWaitingForLock.promise, 2000, 'gcWaitingForLock');
        writerGate.resolve();

        const [, summary] = await withTimeout(Promise.all([holder, gcPromise]), 2000, 'holder+gc');

        expect(summary.deletedOrphans).toBe(0);
        await expect(fs.readFile(orphanAbs, 'utf8')).resolves.toBe('freshly-regenerated');
        expect(await versions.hasCurrentDerivative(orphanAbs, 'v-new')).toBe(true);
      } finally {
        lockSpy.mockRestore();
      }
    });

    it('does not delete an expired soft-deleted file if restored in DB before GC acquires its write lock', async () => {
      const rec = await seedIndexedMedia('restored-race.jpg', 'image');
      const thumbAbs = path.join(config.thumbnailsDir, rec.thumbnail_path);
      const expiredIso = new Date(Date.now() - THIRTY_FIVE_DAYS_MS).toISOString();
      await writeStampedWithAge(thumbAbs, 'restored-thumb', versions.imageDerivativeVersion(rec, 'thumbnail'), THIRTY_FIVE_DAYS_MS);
      db.connection.prepare('UPDATE images SET is_deleted = 1, deleted_at = ? WHERE id = ?').run(expiredIso, rec.id);

      const blockerEntered = createDeferred<void>();
      const blockerGate = createDeferred<void>();
      const gcWaitingForLock = createDeferred<void>();

      const realRunExclusive = MaintenanceOperationLockClass.prototype.runExclusive;
      let exclusiveCalls = 0;
      const lockSpy = vi.spyOn(MaintenanceOperationLockClass.prototype, 'runExclusive').mockImplementation(function (
        this: InstanceType<typeof MaintenanceOperationLockClass>,
        op
      ) {
        exclusiveCalls += 1;
        if (exclusiveCalls === 2) {
          gcWaitingForLock.resolve();
        }
        return realRunExclusive.call(this, op);
      });

      try {
        const blocker = outputLock.withDerivativeOutputWrite(thumbAbs, async () => {
          blockerEntered.resolve();
          await blockerGate.promise;
          // Restore record before GC enters the write lock!
          db.connection.prepare('UPDATE images SET is_deleted = 0, deleted_at = NULL WHERE id = ?').run(rec.id);
        });
        await withTimeout(blockerEntered.promise, 2000, 'blockerEntered');

        const gcPromise = migrationService.cleanupStaleDerivatives();
        await withTimeout(gcWaitingForLock.promise, 2000, 'gcWaitingForLock');
        blockerGate.resolve();

        const [, summary] = await withTimeout(Promise.all([blocker, gcPromise]), 2000, 'blocker+gc');
        expect(summary.deletedFiles).toBe(0);
        await expect(fs.readFile(thumbAbs, 'utf8')).resolves.toBe('restored-thumb');
        await expect(fs.stat(versions.derivativeStampPath(thumbAbs))).resolves.toBeDefined();
      } finally {
        lockSpy.mockRestore();
      }
    });

    it('normalizes output lock keys across sidecar suffix, separators, relative segments, and Windows casing without deadlock', async () => {
      const target = path.join(config.thumbnailsDir, 'ab', 'CaseFile.webp');
      const forwardSlashes = target.replaceAll('\\', '/');
      const relativeSidecar = path.join(config.thumbnailsDir, 'ab', 'nested', '..', 'CaseFile.webp.version.json');
      const sidecarUpper = process.platform === 'win32'
        ? `${target.toUpperCase()}.VERSION.JSON`
        : `${target}.version.json`;

      expect(outputLock.normalizeDerivativeOutputLockKey(target)).toBe(
        outputLock.normalizeDerivativeOutputLockKey(forwardSlashes)
      );
      expect(outputLock.normalizeDerivativeOutputLockKey(target)).toBe(
        outputLock.normalizeDerivativeOutputLockKey(relativeSidecar)
      );
      expect(outputLock.normalizeDerivativeOutputLockKey(target)).toBe(
        outputLock.normalizeDerivativeOutputLockKey(sidecarUpper)
      );

      // Deterministic verification of serialization between differing path spellings.
      const events: string[] = [];
      const firstStarted = createDeferred<void>();
      const releaseFirst = createDeferred<void>();
      const secondQueued = createDeferred<void>();

      const realRunExclusive = MaintenanceOperationLockClass.prototype.runExclusive;
      let calls = 0;
      const lockSpy = vi.spyOn(MaintenanceOperationLockClass.prototype, 'runExclusive').mockImplementation(function (
        this: InstanceType<typeof MaintenanceOperationLockClass>,
        op
      ) {
        calls += 1;
        if (calls === 2) {
          secondQueued.resolve();
        }
        return realRunExclusive.call(this, op);
      });

      try {
        const first = outputLock.withDerivativeOutputWrite(forwardSlashes, async () => {
          events.push('write1:start');
          firstStarted.resolve();
          await releaseFirst.promise;
          events.push('write1:end');
        });
        await withTimeout(firstStarted.promise, 2000, 'firstStarted');

        const second = outputLock.withDerivativeOutputWrite(sidecarUpper, async () => {
          events.push('write2:start');
          events.push('write2:end');
        });
        await withTimeout(secondQueued.promise, 2000, 'secondQueued');
        await Promise.resolve();
        expect(events).toEqual(['write1:start']);

        releaseFirst.resolve();
        await withTimeout(Promise.all([first, second]), 2000, 'first+second');
        expect(events).toEqual(['write1:start', 'write1:end', 'write2:start', 'write2:end']);
      } finally {
        lockSpy.mockRestore();
      }

      // Deterministic verification of read/write/GC interleaving under maintenanceOperationLock without deadlock.
      const orphanAbs = path.join(config.thumbnailsDir, 'cc', 'interleave.webp');
      await writeWithAge(orphanAbs, 'interleave-orphan', THIRTY_FIVE_DAYS_MS);
      const readerEntered = createDeferred<void>();
      const releaseReader = createDeferred<void>();
      const gcQueuedOnOutputLock = createDeferred<void>();

      const interleaveSpy = vi.spyOn(MaintenanceOperationLockClass.prototype, 'runExclusive').mockImplementation(function (
        this: InstanceType<typeof MaintenanceOperationLockClass>,
        op
      ) {
        if (this !== maintenanceLock) {
          gcQueuedOnOutputLock.resolve();
        }
        return realRunExclusive.call(this, op);
      });

      try {
        const activeReader = outputLock.withDerivativeOutputRead(orphanAbs.replaceAll('\\', '/'), async () => {
          readerEntered.resolve();
          await releaseReader.promise;
        });
        await withTimeout(readerEntered.promise, 2000, 'readerEntered');

        let gcCompleted = false;
        const lockedGc = maintenanceLock.runExclusive(async () => {
          const res = await migrationService.cleanupStaleDerivatives();
          gcCompleted = true;
          return res;
        });
        await withTimeout(gcQueuedOnOutputLock.promise, 2000, 'gcQueuedOnOutputLock');
        expect(gcCompleted).toBe(false);
        await expect(fs.stat(orphanAbs)).resolves.toBeDefined();

        releaseReader.resolve();
        const [, gcSummary] = await withTimeout(Promise.all([activeReader, lockedGc]), 2000, 'activeReader+lockedGc');
        expect(gcCompleted).toBe(true);
        expect(gcSummary.deletedOrphans).toBe(1);
        await expect(fs.stat(orphanAbs)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        interleaveSpy.mockRestore();
      }
    });

    it('serializes concurrent withDerivativeOutputWritePair(A, B) and withDerivativeOutputWritePair(B, A) cleanly without deadlock', async () => {
      const pathA = path.join(config.thumbnailsDir, 'aa', 'pair-a.webp');
      const pathB = path.join(config.thumbnailsDir, 'zz', 'pair-b.webp');

      const firstAcquiredBoth = createDeferred<void>();
      const releaseFirst = createDeferred<void>();
      const secondQueued = createDeferred<void>();
      const trace: string[] = [];

      const realRunExclusive = MaintenanceOperationLockClass.prototype.runExclusive;
      let calls = 0;
      const lockSpy = vi.spyOn(MaintenanceOperationLockClass.prototype, 'runExclusive').mockImplementation(function (
        this: InstanceType<typeof MaintenanceOperationLockClass>,
        op
      ) {
        calls += 1;
        // Call 1 = outer(A) for p1, Call 2 = inner(B) for p1, Call 3 = outer(A) for p2 (reversed args B, A!).
        if (calls === 3) {
          secondQueued.resolve();
        }
        return realRunExclusive.call(this, op);
      });

      try {
        const p1 = outputLock.withDerivativeOutputWritePair(pathA, pathB, async () => {
          trace.push('AB:enter');
          firstAcquiredBoth.resolve();
          await releaseFirst.promise;
          trace.push('AB:exit');
          return 'AB';
        });
        await withTimeout(firstAcquiredBoth.promise, 2000, 'firstAcquiredBoth');

        const p2 = outputLock.withDerivativeOutputWritePair(pathB, pathA, async () => {
          trace.push('BA:enter');
          trace.push('BA:exit');
          return 'BA';
        });
        await withTimeout(secondQueued.promise, 2000, 'secondQueued');
        expect(trace).toEqual(['AB:enter']);

        releaseFirst.resolve();
        const results = await withTimeout(Promise.all([p1, p2]), 2000, 'AB+BA pair');
        expect(results).toEqual(['AB', 'BA']);
        expect(trace).toEqual(['AB:enter', 'AB:exit', 'BA:enter', 'BA:exit']);
      } finally {
        lockSpy.mockRestore();
      }

      // 20-way concurrent burst alternating (A, B), (B, A), and (A, A.version.json) with zero overlap or deadlock.
      let activeInside = 0;
      let maxConcurrent = 0;
      const burst = Array.from({ length: 20 }, (_, idx) => {
        const [first, second] = idx % 3 === 0 ? [pathA, pathB] : idx % 3 === 1 ? [pathB, pathA] : [pathA, `${pathA}.version.json`];
        return outputLock.withDerivativeOutputWritePair(first, second, async () => {
          activeInside += 1;
          maxConcurrent = Math.max(maxConcurrent, activeInside);
          await Promise.resolve();
          activeInside -= 1;
        });
      });
      await withTimeout(Promise.all(burst), 2000, '20-way pair burst');
      expect(maxConcurrent).toBe(1);
    });

    it('tolerates EBUSY/EPERM during unlink with warning without aborting GC or touching live files, and propagates fatal EIO/EACCES on readdir', async () => {
      const live = await seedIndexedMedia('still-live.jpg', 'image');
      const liveThumb = path.join(config.thumbnailsDir, live.thumbnail_path);
      await writeStampedWithAge(liveThumb, 'live-data', versions.imageDerivativeVersion(live, 'thumbnail'), THIRTY_FIVE_DAYS_MS);

      const busyOrphan = path.join(config.thumbnailsDir, 'aa', 'busy-orphan.webp');
      const epermOrphan = path.join(config.thumbnailsDir, 'bb', 'eperm-orphan.webp');
      const removableOrphan = path.join(config.thumbnailsDir, 'cc', 'removable-orphan.webp');
      await writeWithAge(busyOrphan, 'busy', THIRTY_FIVE_DAYS_MS);
      await writeWithAge(epermOrphan, 'eperm', THIRTY_FIVE_DAYS_MS);
      await writeWithAge(removableOrphan, 'ok', THIRTY_FIVE_DAYS_MS);

      const realUnlink = fs.unlink.bind(fs);
      const unlinkSpy = vi.spyOn(fs, 'unlink').mockImplementation(async (target) => {
        if (String(target) === busyOrphan) {
          throw Object.assign(new Error('EBUSY: file locked'), { code: 'EBUSY' });
        }
        if (String(target) === epermOrphan) {
          throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        }
        return realUnlink(target);
      });

      const summary = await migrationService.cleanupStaleDerivatives();
      unlinkSpy.mockRestore();

      expect(summary.deletedOrphans).toBe(1);
      expect(summary.skippedBusyFiles).toBe(2);
      expect(summary.warningCount).toBe(2);
      await expect(fs.stat(removableOrphan)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.readFile(busyOrphan, 'utf8')).resolves.toBe('busy');
      await expect(fs.readFile(epermOrphan, 'utf8')).resolves.toBe('eperm');
      await expect(fs.readFile(liveThumb, 'utf8')).resolves.toBe('live-data');
      await expect(fs.stat(versions.derivativeStampPath(liveThumb))).resolves.toBeDefined();

      // Fatal directory listing errors (EIO / EACCES) must NOT be masked.
      const readdirSpy = vi.spyOn(fs, 'readdir').mockRejectedValueOnce(
        Object.assign(new Error('EIO: disk read error'), { code: 'EIO' })
      );
      await expect(migrationService.cleanupStaleDerivatives()).rejects.toMatchObject({ code: 'EIO' });
      readdirSpy.mockRestore();
    });
  });

  describe('NEW-01B: .reel-remux independent owner lifecycle', () => {
    it('preserves 35-day-old .reel-remux mp4 and .version.json for a live video', async () => {
      const video = await seedIndexedMedia('live-clip.mov', 'video');
      const remux = reelVersion.getReelRemuxLocation(video);

      await writeStampedWithAge(remux.output, 'live-remux-bytes', remux.version, THIRTY_FIVE_DAYS_MS);
      expect(await versions.hasCurrentDerivative(remux.output, remux.version)).toBe(true);

      const summary = await migrationService.cleanupStaleDerivatives();

      expect(summary.deletedOrphans).toBe(0);
      expect(summary.deletedReelRemuxFiles).toBe(0);
      await expect(fs.readFile(remux.output, 'utf8')).resolves.toBe('live-remux-bytes');
      await expect(fs.stat(versions.derivativeStampPath(remux.output))).resolves.toBeDefined();
      expect(await versions.hasCurrentDerivative(remux.output, remux.version)).toBe(true);
    });

    it('preserves .reel-remux for logically trashed videos (media_trash_entries, work_removals=trashed) and soft-deleted (<30d)', async () => {
      const mediaTrashed = await seedIndexedMedia('media-trash-clip.mov', 'video');
      const mediaTrashedPost = repositories.postRepository.findByImageId(mediaTrashed.id)!;
      const workTrashed = await seedIndexedMedia('work-trash-clip.mov', 'video');
      const workTrashedPost = repositories.postRepository.findByImageId(workTrashed.id)!;
      const softRetained = await seedIndexedMedia('soft-retained-clip.mov', 'video');

      const expiredIso = new Date(Date.now() - THIRTY_FIVE_DAYS_MS).toISOString();
      const retainedIso = new Date(Date.now() - DAY_MS * 10).toISOString();

      // 1) media_trash_entries active=1 (even with >30d deleted_at)
      db.connection.prepare('UPDATE images SET is_deleted = 1, deleted_at = ?, is_trashed = 1, trashed_at = ? WHERE id = ?').run(
        expiredIso,
        expiredIso,
        mediaTrashed.id
      );
      db.connection.prepare(
        `INSERT INTO media_trash_entries(image_id,post_id,original_position,original_post_type,original_order_json,trashed_at,active)
         VALUES(?,?,1,'single','[]',?,1)`
      ).run(mediaTrashed.id, mediaTrashedPost.id, expiredIso);

      // 2) work_removals state='trashed'
      const creatorId = Number(
        db.connection
          .prepare("INSERT INTO archive_catalog_creators(canonical_name,normalized_name,seed_source,seed_source_creator_id) VALUES('ReelCreator','reelcreator','test','rc-1')")
          .run().lastInsertRowid
      );
      const workId = Number(
        db.connection
          .prepare("INSERT INTO archive_catalog_works(creator_id,display_title) VALUES(?,'Trashed Video Work')")
          .run(creatorId).lastInsertRowid
      );
      const localFolderId = Number(
        db.connection
          .prepare("INSERT INTO archive_catalog_local_creator_folders(creator_id,root_path,relative_path,absolute_path,folder_name,match_status,scanned_at) VALUES(?,'/r','synthetic','/r/synthetic','synthetic','matched',CURRENT_TIMESTAMP)")
          .run(creatorId).lastInsertRowid
      );
      db.connection.prepare(
        "INSERT INTO archive_catalog_local_works(local_creator_folder_id,work_id,post_id,relative_path,absolute_path,folder_name,match_status,is_active,scanned_at) VALUES(?,?,?,'work-trash','/r/synthetic/work-trash','work-trash','matched',0,CURRENT_TIMESTAMP)"
      ).run(localFolderId, workId, workTrashedPost.id);
      db.connection.prepare(
        "INSERT INTO removal_operations(operation_id,kind,target_id,mode,state,payload_json,created_at,updated_at) VALUES('op-work-trash','work',?,'trash','completed','{}',?,?)"
      ).run(workId, expiredIso, expiredIso);
      db.connection.prepare(
        "INSERT INTO work_removals(work_id,state,operation_id,snapshot_json,created_at) VALUES(?,'trashed','op-work-trash','{}',?)"
      ).run(workId, expiredIso);
      db.connection.prepare('UPDATE posts SET is_trashed = 1 WHERE id = ?').run(workTrashedPost.id);
      db.connection.prepare('UPDATE images SET is_trashed = 1 WHERE id = ?').run(workTrashed.id);

      // 3) soft-deleted within 30d retention
      db.connection.prepare('UPDATE images SET is_deleted = 1, deleted_at = ? WHERE id = ?').run(retainedIso, softRetained.id);

      const remuxes = [mediaTrashed, workTrashed, softRetained].map((vid) => reelVersion.getReelRemuxLocation(vid));
      for (const remux of remuxes) {
        await writeStampedWithAge(remux.output, `bytes-${remux.version}`, remux.version, THIRTY_FIVE_DAYS_MS);
      }

      const summary = await migrationService.cleanupStaleDerivatives();

      expect(summary.deletedReelRemuxFiles).toBe(0);
      for (const remux of remuxes) {
        await expect(fs.readFile(remux.output, 'utf8')).resolves.toBe(`bytes-${remux.version}`);
        await expect(fs.stat(versions.derivativeStampPath(remux.output))).resolves.toBeDefined();
      }
    });

    it('cleans superseded .reel-remux versions after 7-day grace (original changed / ID reused) while retaining recent superseded & current versions', async () => {
      const video = await seedIndexedMedia('evolving.mov', 'video');
      const oldRemux = reelVersion.getReelRemuxLocation(video);

      // Simulate original file changed (or ID reused for different relative_path/fingerprint).
      db.connection
        .prepare("UPDATE images SET relative_path = 'synthetic/reused-id.mov', checksum_or_fingerprint = 'new-fp', file_size = file_size + 50 WHERE id = ?")
        .run(video.id);
      const updatedVideo = repositories.imageRepository.getById(video.id)!;
      const currentRemux = reelVersion.getReelRemuxLocation(updatedVideo);
      expect(currentRemux.version).not.toBe(oldRemux.version);

      // Superseded version past 7d grace (10d old) -> should be cleaned!
      await writeStampedWithAge(oldRemux.output, 'old-superseded', oldRemux.version, DAY_MS * 10);
      // Recent superseded version within 7d grace (3d old) -> should be kept!
      const recentSupersededOutput = path.join(path.dirname(currentRemux.output), '000000000000000000000001.mp4');
      await writeStampedWithAge(recentSupersededOutput, 'recent-superseded', '000000000000000000000001', DAY_MS * 3);
      // Current version (35d old) -> must be kept!
      await writeStampedWithAge(currentRemux.output, 'current-remux', currentRemux.version, THIRTY_FIVE_DAYS_MS);

      const summary = await migrationService.cleanupStaleDerivatives();

      expect(summary.deletedReelRemuxFiles).toBe(2);
      await expect(fs.stat(oldRemux.output)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(versions.derivativeStampPath(oldRemux.output))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.readFile(recentSupersededOutput, 'utf8')).resolves.toBe('recent-superseded');
      await expect(fs.readFile(currentRemux.output, 'utf8')).resolves.toBe('current-remux');
      expect(await versions.hasCurrentDerivative(currentRemux.output, currentRemux.version)).toBe(true);
    });

    it('cleans hard-deleted video .reel-remux after 30d, prunes empty <imageId> dir, keeps .reel-remux root, and handles remux temp files', async () => {
      const survivingVideo = await seedIndexedMedia('survivor.mov', 'video');
      const survivorRemux = reelVersion.getReelRemuxLocation(survivingVideo);
      await writeStampedWithAge(survivorRemux.output, 'survivor-bytes', survivorRemux.version, THIRTY_FIVE_DAYS_MS);

      // Hard-deleted / non-existent imageId=9999 with 35d-old remux
      const deletedOldDir = path.join(config.previewsDir, '.reel-remux', '9999');
      const deletedOldMp4 = path.join(deletedOldDir, 'deadbeefdeadbeefdeadbeef.mp4');
      await writeStampedWithAge(deletedOldMp4, 'gone-old', 'deadbeefdeadbeefdeadbeef', THIRTY_FIVE_DAYS_MS);

      // Hard-deleted imageId=8888 within 30d retention (10d old) -> kept
      const deletedRecentDir = path.join(config.previewsDir, '.reel-remux', '8888');
      const deletedRecentMp4 = path.join(deletedRecentDir, 'cafebabecafebabecafebabe.mp4');
      await writeStampedWithAge(deletedRecentMp4, 'gone-recent', 'cafebabecafebabecafebabe', DAY_MS * 10);

      // Stale (>24h) and fresh (<24h) temp files inside .reel-remux
      const staleRemuxTemp = path.join(path.dirname(survivorRemux.output), `.${survivorRemux.version}.${randomUUID()}.tmp.mp4`);
      const freshRemuxTemp = path.join(path.dirname(survivorRemux.output), `.${survivorRemux.version}.${randomUUID()}.tmp.mp4`);
      await writeWithAge(staleRemuxTemp, 'stale-remux-tmp', HOUR_MS * 26);
      await writeWithAge(freshRemuxTemp, 'fresh-remux-tmp', HOUR_MS * 2);

      const summary = await migrationService.cleanupStaleDerivatives();

      expect(summary.deletedReelRemuxFiles).toBe(2);
      expect(summary.deletedTempFiles).toBe(1);
      await expect(fs.stat(deletedOldMp4)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(versions.derivativeStampPath(deletedOldMp4))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(deletedOldDir)).rejects.toMatchObject({ code: 'ENOENT' });

      await expect(fs.stat(path.join(config.previewsDir, '.reel-remux'))).resolves.toBeDefined();
      await expect(fs.readFile(deletedRecentMp4, 'utf8')).resolves.toBe('gone-recent');
      await expect(fs.readFile(survivorRemux.output, 'utf8')).resolves.toBe('survivor-bytes');
      await expect(fs.stat(staleRemuxTemp)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.readFile(freshRemuxTemp, 'utf8')).resolves.toBe('fresh-remux-tmp');
    });

    it('collects expired >30d non-trashed soft-deleted video in .reel-remux/ and prunes its empty <imageId> dir', async () => {
      const expiredVideo = await seedIndexedMedia('expired-soft-video.mov', 'video');
      const remux = reelVersion.getReelRemuxLocation(expiredVideo);
      await writeStampedWithAge(remux.output, 'expired-soft-remux', remux.version, THIRTY_FIVE_DAYS_MS);

      const expiredIso = new Date(Date.now() - THIRTY_FIVE_DAYS_MS).toISOString();
      db.connection.prepare('UPDATE images SET is_deleted = 1, deleted_at = ? WHERE id = ?').run(expiredIso, expiredVideo.id);

      const summary = await migrationService.cleanupStaleDerivatives();

      expect(summary.deletedReelRemuxFiles).toBe(2);
      await expect(fs.stat(remux.output)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(versions.derivativeStampPath(remux.output))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(path.dirname(remux.output))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(path.join(config.previewsDir, '.reel-remux'))).resolves.toBeDefined();
    });
  });

  describe('Scale, indexed fresh lookup EXPLAIN QUERY PLAN, and zero-DB-scan lazy mode', () => {
    it('handles 5,000 synthetic images with 500 missing expired soft-deletes in O(1) indexed fresh lookups and zero DB queries for missing disk files', async () => {
      const folder = repositories.folderRepository.upsert({
        slug: 'scale-folder',
        name: 'Scale',
        folderPath: 'scale'
      });

      const expiredIso = new Date(Date.now() - THIRTY_FIVE_DAYS_MS).toISOString();
      const conn = db.connection;
      conn.exec('BEGIN IMMEDIATE');
      try {
        const insertStmt = conn.prepare(
          `INSERT INTO images(
            folder_id, asset_key, filename, extension, relative_path, absolute_path,
            file_size, width, height, media_type, mime_type, checksum_or_fingerprint,
            mtime_ms, first_seen_at, sort_timestamp, taken_at, taken_at_source,
            thumbnail_path, preview_path, is_deleted, deleted_at
          ) VALUES(?, ?, ?, '.jpg', ?, ?, 1024, 800, 600, 'image', 'image/jpeg', ?, 1700000000000, '2026-01-01T00:00:00.000Z', 1700000000000, 1700000000000, 'mtime', ?, ?, ?, ?)`
        );
        for (let i = 0; i < 5000; i += 1) {
          const hex = i.toString(16).padStart(32, '0');
          const shard = hex.slice(0, 2);
          const rel = `scale/img-${i}.jpg`;
          const isExpired = i < 500;
          insertStmt.run(
            folder.id,
            hex,
            `img-${i}.jpg`,
            rel,
            path.join(config.galleryRoot, 'scale', `img-${i}.jpg`),
            `fp-${i}`,
            `${shard}/${hex}.webp`,
            `${shard}/${hex}.webp`,
            isExpired ? 1 : 0,
            isExpired ? expiredIso : null
          );
        }
        conn.exec('COMMIT');
      } catch (error) {
        conn.exec('ROLLBACK');
        throw error;
      }

      // Place 5 actual 35d-old orphan pairs on disk (3 thumbnails + 2 previews = 10 files)
      // while the 500 expired soft-deleted rows have ZERO files on disk (lazy mode).
      for (let i = 0; i < 3; i += 1) {
        await writeStampedWithAge(
          path.join(config.thumbnailsDir, 'ff', `scale-orphan-thumb-${i}.webp`),
          `ot-${i}`,
          `vt-${i}`,
          THIRTY_FIVE_DAYS_MS
        );
      }
      for (let i = 0; i < 2; i += 1) {
        await writeStampedWithAge(
          path.join(config.previewsDir, 'ee', `scale-orphan-preview-${i}.webp`),
          `op-${i}`,
          `vp-${i}`,
          THIRTY_FIVE_DAYS_MS
        );
      }

      const preparedSql: string[] = [];
      const realPrepare = conn.prepare.bind(conn);
      const prepareSpy = vi.spyOn(conn, 'prepare').mockImplementation((sql: string) => {
        preparedSql.push(sql);
        return realPrepare(sql);
      });

      const startedAt = performance.now();
      const summary = await migrationService.cleanupStaleDerivatives();
      const elapsedMs = performance.now() - startedAt;
      prepareSpy.mockRestore();

      expect(summary.deletedOrphans).toBe(10);
      expect(summary.deletedFiles).toBe(0);

      // Verify exact fresh lookup count: 3 thumbnail pairs + 2 preview pairs = 5 total!
      // 0 queries for the 500 missing expired soft-deleted rows AND 0 duplicate queries for sidecars!
      const freshThumbQueries = preparedSql.filter((sql) => sql.includes('WHERE thumbnail_path IN'));
      const freshPreviewQueries = preparedSql.filter((sql) => sql.includes('WHERE preview_path IN'));
      expect(freshThumbQueries).toHaveLength(3);
      expect(freshPreviewQueries).toHaveLength(2);

      // Verify EXPLAIN QUERY PLAN uses the B-tree indexes with ZERO table scans on images!
      const thumbPlan = conn
        .prepare(`EXPLAIN QUERY PLAN ${freshThumbQueries[0]}`)
        .all('ff/scale-orphan-thumb-0.webp', 'ff\\scale-orphan-thumb-0.webp') as Array<{ detail: string }>;
      const previewPlan = conn
        .prepare(`EXPLAIN QUERY PLAN ${freshPreviewQueries[0]}`)
        .all('ee/scale-orphan-preview-0.webp', 'ee\\scale-orphan-preview-0.webp') as Array<{ detail: string }>;

      const thumbDetails = thumbPlan.map((row) => row.detail);
      const previewDetails = previewPlan.map((row) => row.detail);
      expect(thumbDetails.some((detail) => detail.includes('USING INDEX idx_images_thumbnail_path'))).toBe(true);
      expect(thumbDetails.some((detail) => detail.includes('SCAN images'))).toBe(false);
      expect(previewDetails.some((detail) => detail.includes('USING INDEX idx_images_preview_path'))).toBe(true);
      expect(previewDetails.some((detail) => detail.includes('SCAN images'))).toBe(false);

      // Log measured timing and query plan details for Gate-2 evidence.
      console.info(
        `[SCALE-5000] elapsedMs=${elapsedMs.toFixed(1)} freshThumbQueries=${freshThumbQueries.length} freshPreviewQueries=${freshPreviewQueries.length} thumbPlan=${JSON.stringify(thumbDetails)} previewPlan=${JSON.stringify(previewDetails)}`
      );
    });
  });
});
