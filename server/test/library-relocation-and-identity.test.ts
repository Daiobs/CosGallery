import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ARCHIVE_CATALOG_INBOX_ROOT_SETTING_KEY,
  LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY,
  LIBRARY_IDENTITY_SETTING_KEY,
  LIBRARY_REBUILD_REQUIRED_SETTING_KEY,
  LOCAL_INGEST_SETTINGS_SETTING_KEY,
  PREVIOUS_GALLERY_ROOT_SETTING_KEY
} from '../src/constants/app-setting-keys.js';
import { schemaSql } from '../src/db/schema.js';
import { getPreviewPathForAssetKey, getThumbnailPathForAssetKey } from '../src/utils/derivative-paths.js';
import { getMediaTypeFromExtension } from '../src/utils/image-utils.js';
import { normalizePath } from '../src/utils/path-utils.js';

const LOCAL_ADMISSION_WAITING_ROOT_SETTING_KEY = 'local-admission.waiting-root.v1';

const generateThumbnailDerivativeMock = vi.fn();
const generateDerivativesMock = vi.fn();
const readMediaMetadataMock = vi.fn();

const activeCleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const cleanup = activeCleanups.pop();
    if (cleanup) {
      await cleanup();
    }
  }
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function createMediaFile(galleryRoot: string, relativePath: string, content = 'synthetic-media'): Promise<string> {
  const absolutePath = path.join(galleryRoot, ...relativePath.split('/'));
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, content);
  return absolutePath;
}

async function copyDirectoryRecursive(sourceDir: string, destinationDir: string): Promise<void> {
  await fs.mkdir(destinationDir, { recursive: true });
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const src = path.join(sourceDir, entry.name);
    const dest = path.join(destinationDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirectoryRecursive(src, dest);
    } else if (entry.isFile()) {
      const stat = await fs.stat(src);
      await fs.copyFile(src, dest);
      await fs.utimes(dest, stat.atime, stat.mtime);
    }
  }
}

interface IsolatedWorkspacePaths {
  root: string;
  dataRoot: string;
  galleryRoot: string;
  dbDir: string;
  thumbnailsDir: string;
  previewsDir: string;
  backupRoot: string;
}

async function createWorkspaceDirs(prefix: string): Promise<IsolatedWorkspacePaths> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `cosgallery-w2-s1c-${prefix}-`));
  const paths: IsolatedWorkspacePaths = {
    root,
    dataRoot: path.join(root, 'data'),
    galleryRoot: path.join(root, 'gallery'),
    dbDir: path.join(root, 'data', 'db'),
    thumbnailsDir: path.join(root, 'data', 'thumbnails'),
    previewsDir: path.join(root, 'data', 'previews'),
    backupRoot: path.join(root, 'backups')
  };
  await Promise.all([
    fs.mkdir(paths.dataRoot, { recursive: true }),
    fs.mkdir(paths.galleryRoot, { recursive: true }),
    fs.mkdir(paths.dbDir, { recursive: true }),
    fs.mkdir(paths.thumbnailsDir, { recursive: true }),
    fs.mkdir(paths.previewsDir, { recursive: true }),
    fs.mkdir(paths.backupRoot, { recursive: true })
  ]);
  return paths;
}

async function bootModulesForWorkspace(
  paths: IsolatedWorkspacePaths,
  overrides: { galleryRoot?: string; cosGalleryMode?: string } = {}
) {
  generateThumbnailDerivativeMock.mockReset();
  generateDerivativesMock.mockReset();
  readMediaMetadataMock.mockReset();

  const effectiveGalleryRoot = overrides.galleryRoot ?? paths.galleryRoot;
  vi.unstubAllEnvs();
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('COS_GALLERY_MODE', overrides.cosGalleryMode ?? '1');
  vi.stubEnv('DERIVATIVE_MODE', 'eager');
  vi.stubEnv('DATA_ROOT', paths.dataRoot);
  vi.stubEnv('GALLERY_ROOT', effectiveGalleryRoot);
  vi.stubEnv('DB_DIR', paths.dbDir);
  vi.stubEnv('THUMBNAILS_DIR', paths.thumbnailsDir);
  vi.stubEnv('PREVIEWS_DIR', paths.previewsDir);
  vi.stubEnv('BACKUP_ROOT', paths.backupRoot);

  vi.resetModules();
  vi.doMock('../src/services/derivative-service.js', () => ({
    generateDerivatives: generateDerivativesMock,
    generateThumbnailDerivative: generateThumbnailDerivativeMock,
    readMediaMetadata: readMediaMetadataMock
  }));

  readMediaMetadataMock.mockImplementation(async (sourcePath: string) => {
    const mediaType = getMediaTypeFromExtension(path.extname(sourcePath));
    return {
      width: 1200,
      height: 1600,
      takenAt: null,
      durationMs: mediaType === 'video' ? 5000 : null,
      mediaType,
      playbackStrategy: 'preview',
      isAnimated: false
    };
  });

  generateDerivativesMock.mockImplementation(async (
    _sourcePath: string,
    relativePath: string,
    _force = false,
    derivativeOverrides?: { thumbnailPath?: string; previewPath?: string }
  ) => {
    const mediaType = getMediaTypeFromExtension(path.extname(relativePath));
    const assetKey = '11223344556677889900aabbccddeeff';
    const thumbnailPath = derivativeOverrides?.thumbnailPath ?? getThumbnailPathForAssetKey(assetKey);
    const previewPath = derivativeOverrides?.previewPath ?? getPreviewPathForAssetKey(assetKey, mediaType);
    const thumbAbs = path.join(paths.thumbnailsDir, thumbnailPath);
    const previewAbs = path.join(paths.previewsDir, previewPath);
    await fs.mkdir(path.dirname(thumbAbs), { recursive: true });
    await fs.mkdir(path.dirname(previewAbs), { recursive: true });
    if (!fsSync.existsSync(thumbAbs)) await fs.writeFile(thumbAbs, `thumb:${relativePath}`);
    if (!fsSync.existsSync(previewAbs)) await fs.writeFile(previewAbs, `preview:${relativePath}`);
    return {
      width: 1200,
      height: 1600,
      takenAt: null,
      durationMs: mediaType === 'video' ? 5000 : null,
      mediaType,
      playbackStrategy: 'preview',
      isAnimated: false,
      thumbnailPath,
      previewPath,
      generatedThumbnail: true,
      generatedPreview: true
    };
  });

  const { appConfig } = await import('../src/config/env.js');
  const { databaseManager } = await import('../src/db/database.js');
  const repos = await import('../src/db/repositories.js');
  const { storageService } = await import('../src/services/storage-service.js');
  const identityModule = await import('../src/services/library-identity-service.js');
  const relocationModule = await import('../src/services/library-relocation-service.js');
  const { scannerService } = await import('../src/services/scanner-service.js');
  const { galleryService } = await import('../src/services/gallery-service.js');
  const { ArchiveCatalogService } = await import('../src/services/archive-catalog-service.js');
  const {
    ArchiveLocalFulfillmentService,
    captureMediaAdjustment,
    fulfillmentValidSql,
    recordMediaAdjustment
  } = await import('../src/services/archive-local-fulfillment-service.js');
  const { ResourceCatalogBuilder } = await import('../src/services/resource-catalog-builder.js');
  const { runWriteLibraryIdentityCli } = await import('../src/scripts/write-library-identity.js');
  const { runRelocateLibraryCli } = await import('../src/scripts/relocate-library.js');

  storageService.prepareStartup();
  // Ensure schema and persistent database file are initialized.
  const db = databaseManager.connection;

  return {
    appConfig,
    databaseManager,
    db,
    repos,
    storageService,
    identityModule,
    relocationModule,
    scannerService,
    galleryService,
    ArchiveCatalogService,
    ArchiveLocalFulfillmentService,
    captureMediaAdjustment,
    fulfillmentValidSql,
    recordMediaAdjustment,
    ResourceCatalogBuilder,
    runWriteLibraryIdentityCli,
    runRelocateLibraryCli
  };
}

async function setupIsolatedEnv(prefix: string) {
  const paths = await createWorkspaceDirs(prefix);
  let booted = await bootModulesForWorkspace(paths);
  activeCleanups.push(async () => {
    try {
      booted.databaseManager.close();
    } catch {
      // Ignore already closed DB during cleanup.
    }
    await fs.rm(paths.root, { recursive: true, force: true });
  });

  return {
    paths,
    get current() {
      return booted;
    },
    async restart(overrides: { galleryRoot?: string; cosGalleryMode?: string } = {}) {
      booted.databaseManager.close();
      booted = await bootModulesForWorkspace(paths, overrides);
      return booted;
    }
  };
}

describe.sequential('W2-S1C: Cross-Restart Library Identity & Non-Destructive Two-Stage Relocation', () => {
  describe('1. Cross-restart library.identity.v1 persistence & O(1) anchor verification', () => {
    it('persists immutable library.identity.v1 capped to <=10 anchors with zero writes to GALLERY_ROOT and verifies across restart', async () => {
      const env = await setupIsolatedEnv('identity-persist');

      // Seed 14 creators (> 10 cap) to verify anchorFolders cap.
      for (let idx = 1; idx <= 14; idx += 1) {
        const creator = `Creator${String(idx).padStart(2, '0')}`;
        await createMediaFile(env.paths.galleryRoot, `${creator}/Work01/01.jpg`, `img-${idx}`);
      }

      const scan = await env.current.scannerService.scanAll('initial');
      expect(scan?.status).toBe('completed');

      // Zero files or hidden markers created inside GALLERY_ROOT (Q1=A).
      const rootEntries = await fs.readdir(env.paths.galleryRoot);
      expect(rootEntries.some((entry) => entry.startsWith('.'))).toBe(false);

      const storedBefore = env.current.identityModule.readStoredLibraryIdentity(env.current.db);
      expect(storedBefore.status).toBe('valid');
      if (storedBefore.status !== 'valid') throw new Error('expected valid stored identity');

      expect(storedBefore.record.version).toBe(1);
      expect(storedBefore.record.libraryId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(storedBefore.record.anchorFolders.length).toBeLessThanOrEqual(
        env.current.identityModule.MAX_PERSISTED_ANCHOR_FOLDERS
      );
      expect(storedBefore.record.anchorFolders.length).toBe(10);
      expect(storedBefore.record.volumeHint?.dev).toBeTruthy();
      expect(storedBefore.record.volumeHint?.ino).toBeTruthy();
      for (const anchor of storedBefore.record.anchorFolders) {
        expect(anchor.dev).toBeTruthy();
        expect(anchor.ino).toBeTruthy();
        expect(anchor.sampleWorkPath).toMatch(/^Creator\d{2}\/Work01$/);
      }

      // Simulate full process restart (clears in-memory WeakMap sessionPhysicalRoots).
      const restarted = await env.restart();
      const preflight = restarted.identityModule.libraryIdentityService.preflight();
      expect(preflight.state).toBe('verified');
      expect(preflight.blocking).toBe(false);
      expect(preflight.libraryId).toBe(storedBefore.record.libraryId);
      expect(preflight.identityFileStatus).toBe('absent');

      // Rescan preserves immutable libraryId & createdAt.
      const rescan = await restarted.scannerService.scanAll('manual');
      expect(rescan?.status).toBe('completed');
      const storedAfter = restarted.identityModule.readStoredLibraryIdentity(restarted.db);
      expect(storedAfter.status).toBe('valid');
      if (storedAfter.status !== 'valid') throw new Error('expected valid stored identity');
      expect(storedAfter.record.libraryId).toBe(storedBefore.record.libraryId);
      expect(storedAfter.record.createdAt).toBe(storedBefore.record.createdAt);
    });

    it('performs seamless legacy DB migration into library.identity.v1 with zero writes to GALLERY_ROOT', async () => {
      const env = await setupIsolatedEnv('legacy-migration');
      await createMediaFile(env.paths.galleryRoot, 'LegacyAlpha/Work01/01.jpg', 'legacy-1');
      await createMediaFile(env.paths.galleryRoot, 'LegacyBeta/Work02/01.jpg', 'legacy-2');

      expect((await env.current.scannerService.scanAll('initial'))?.status).toBe('completed');

      // Simulate a pre-W2-S1C legacy database: remove library.identity.v1 while keeping indexed rows & last_successful_gallery_root.
      env.current.repos.appSettingsRepository.remove(LIBRARY_IDENTITY_SETTING_KEY);
      expect(env.current.repos.appSettingsRepository.get(LIBRARY_IDENTITY_SETTING_KEY)).toBeNull();
      expect(env.current.repos.appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY)).toBeTruthy();

      const restarted = await env.restart();
      const preflight = restarted.identityModule.libraryIdentityService.preflight();
      expect(preflight.state).toBe('verified');
      expect(preflight.blocking).toBe(false);
      expect(preflight.libraryId).toMatch(/^[0-9a-f-]{36}$/i);

      // Persisted into SQLite app_settings ONLY; zero files written to GALLERY_ROOT.
      const migrated = restarted.identityModule.readStoredLibraryIdentity(restarted.db);
      expect(migrated.status).toBe('valid');
      if (migrated.status !== 'valid') throw new Error('expected migrated identity');
      expect(migrated.record.libraryId).toBe(preflight.libraryId);
      expect(migrated.record.anchorFolders.length).toBe(2);

      const diskEntries = await fs.readdir(env.paths.galleryRoot);
      expect(diskEntries.some((entry) => entry.startsWith('.'))).toBe(false);
    });

    it('accepts Windows case-folded GALLERY_ROOT after restart without false relocation or rebuild', async () => {
      const env = await setupIsolatedEnv('case-folded-root');
      await createMediaFile(env.paths.galleryRoot, 'Alpha/Work01/01.jpg', 'case-1');
      expect((await env.current.scannerService.scanAll('initial'))?.status).toBe('completed');

      const flippedGalleryRoot =
        process.platform === 'win32'
          ? env.paths.galleryRoot.replace(/gallery$/i, 'GaLLeRy')
          : env.paths.galleryRoot;

      const restarted = await env.restart({ galleryRoot: flippedGalleryRoot });
      const preflight = restarted.identityModule.libraryIdentityService.preflight();
      expect(preflight.state).toBe('verified');
      expect(preflight.blocking).toBe(false);

      const startupAction = restarted.scannerService.handleStartup('startup');
      expect(startupAction).toBe('idle');
      expect(restarted.repos.appSettingsRepository.get(LIBRARY_REBUILD_REQUIRED_SETTING_KEY)).toBeNull();
    });

    it('detects cross-restart same-path physical swap via persisted volumeHint and anchor (dev, ino)', async () => {
      const env = await setupIsolatedEnv('cross-restart-swap');
      await createMediaFile(env.paths.galleryRoot, 'Alice/Work01/01.jpg', 'orig-a');
      await createMediaFile(env.paths.galleryRoot, 'Bob/Work01/01.jpg', 'orig-b');
      expect((await env.current.scannerService.scanAll('initial'))?.status).toBe('completed');

      // Swap GALLERY_ROOT at the exact same path BEFORE restarting (so WeakMap is empty on boot!).
      const realBackup = path.join(env.paths.root, 'gallery-original-physical');
      await fs.rename(env.paths.galleryRoot, realBackup);
      await createMediaFile(env.paths.galleryRoot, 'Alice/Work01/01.jpg', 'decoy-a');
      await createMediaFile(env.paths.galleryRoot, 'Bob/Work01/01.jpg', 'decoy-b');

      try {
        const restarted = await env.restart();
        const swapped = restarted.identityModule.libraryIdentityService.preflight();
        expect(swapped.state).toBe('identity_mismatch');
        expect(swapped.blocking).toBe(true);
        expect(swapped.reasonCode).toBe('LIBRARY_IDENTITY_MISMATCH');
        expect(swapped.detail).toMatch(/physical volume or directory identity changed/i);

        // Even if volumeHint is absent in stored identity, anchor (dev, ino) still detects the same-path swap!
        const stored = restarted.identityModule.readStoredLibraryIdentity(restarted.db);
        expect(stored.status).toBe('valid');
        if (stored.status === 'valid') {
          const withoutVolumeHint = { ...stored.record };
          delete withoutVolumeHint.volumeHint;
          restarted.repos.appSettingsRepository.set(LIBRARY_IDENTITY_SETTING_KEY, JSON.stringify(withoutVolumeHint));
        }
        const swappedAnchorOnly = restarted.identityModule.libraryIdentityService.preflight();
        expect(swappedAnchorOnly.state).toBe('identity_mismatch');
        expect(swappedAnchorOnly.blocking).toBe(true);
        expect(swappedAnchorOnly.reasonCode).toBe('LIBRARY_IDENTITY_MISMATCH');
      } finally {
        await fs.rm(env.paths.galleryRoot, { recursive: true, force: true });
        await fs.rename(realBackup, env.paths.galleryRoot);
      }

      // Restoring the original physical directory recovers cleanly after restart.
      const recovered = await env.restart();
      const restoredPreflight = recovered.identityModule.libraryIdentityService.preflight();
      expect(restoredPreflight.state).toBe('verified');
      expect(restoredPreflight.blocking).toBe(false);
    });

    it('blocks with identity_mismatch when majority of persisted anchors vanish on a non-empty root with foreign folders', async () => {
      const env = await setupIsolatedEnv('anchor-majority-vanish');
      for (const creator of ['C1', 'C2', 'C3']) {
        await createMediaFile(env.paths.galleryRoot, `${creator}/Work01/01.jpg`, creator);
      }
      expect((await env.current.scannerService.scanAll('initial'))?.status).toBe('completed');

      // Remove 2 of 3 (>50%) anchors while keeping C1 and introducing an unrelated foreign folder.
      await fs.rm(path.join(env.paths.galleryRoot, 'C2'), { recursive: true, force: true });
      await fs.rm(path.join(env.paths.galleryRoot, 'C3'), { recursive: true, force: true });
      await createMediaFile(env.paths.galleryRoot, 'ForeignAlbum/Misc/01.jpg', 'foreign');

      const restarted = await env.restart();
      const preflight = restarted.identityModule.libraryIdentityService.preflight();
      expect(preflight.state).toBe('identity_mismatch');
      expect(preflight.blocking).toBe(true);
      expect(preflight.reasonCode).toBe('LIBRARY_IDENTITY_MISMATCH');
    });
  });

  describe('2. Q1=A Opt-in on-disk identity file (.cosgallery-library-identity.json) & CLI', () => {
    it('writes identity file ONLY when explicitly confirmed, validates matching files, and blocks mismatched/corrupt files', async () => {
      const env = await setupIsolatedEnv('opt-in-identity-file');
      await createMediaFile(env.paths.galleryRoot, 'Alice/Work01/01.jpg', 'alice');
      expect((await env.current.scannerService.scanAll('initial'))?.status).toBe('completed');

      const identityFilePath = path.join(
        env.paths.galleryRoot,
        env.current.identityModule.LIBRARY_IDENTITY_FILE_NAME
      );

      // Startup, preflight, scan, and preview NEVER create .cosgallery-library-identity.json.
      expect(env.current.scannerService.handleStartup('startup')).toBe('idle');
      expect(env.current.identityModule.libraryIdentityService.preflight().state).toBe('verified');
      expect(fsSync.existsSync(identityFilePath)).toBe(false);

      // CLI refuses without --confirm-write-identity-file.
      const refusedCli = env.current.runWriteLibraryIdentityCli([]);
      expect(refusedCli.exitCode).toBe(1);
      expect(refusedCli.output).toMatchObject({ ok: false, code: 'CONFIRMATION_REQUIRED' });
      expect(fsSync.existsSync(identityFilePath)).toBe(false);

      // Helper refuses without confirmWrite: true and refuses non-persistent :memory: DB.
      expect(() =>
        env.current.identityModule.writeLibraryIdentityFile({ confirmWrite: false })
      ).toThrow(/--confirm-write-identity-file/);

      const memDb = new DatabaseSync(':memory:');
      memDb.exec(schemaSql);
      try {
        expect(() =>
          env.current.identityModule.writeLibraryIdentityFile({
            confirmWrite: true,
            database: memDb
          })
        ).toThrow(/persistent SQLite database/i);
      } finally {
        memDb.close();
      }
      expect(fsSync.existsSync(identityFilePath)).toBe(false);

      // Explicit opt-in CLI writes atomically and prints sanitized JSON (no private host paths).
      const writtenCli = env.current.runWriteLibraryIdentityCli(['--confirm-write-identity-file']);
      expect(writtenCli.exitCode).toBe(0);
      expect(writtenCli.output).toMatchObject({
        ok: true,
        written: true,
        alreadyExisted: false,
        fileName: '.cosgallery-library-identity.json'
      });
      expect(JSON.stringify(writtenCli.output)).not.toContain(env.paths.root);
      expect(fsSync.existsSync(identityFilePath)).toBe(true);

      const filePayload = JSON.parse(await fs.readFile(identityFilePath, 'utf8')) as {
        version: number;
        libraryId: string;
        createdAt: string;
      };
      expect(filePayload.version).toBe(1);
      expect(filePayload.libraryId).toBe(writtenCli.output.libraryId);

      // Repeat call is idempotent without rewriting.
      const repeatCli = env.current.runWriteLibraryIdentityCli(['--confirm-write-identity-file']);
      expect(repeatCli.exitCode).toBe(0);
      expect(repeatCli.output).toMatchObject({ ok: true, written: false, alreadyExisted: true });

      // Matching file verifies cleanly after restart.
      const restarted = await env.restart();
      const matched = restarted.identityModule.libraryIdentityService.preflight();
      expect(matched.state).toBe('verified');
      expect(matched.blocking).toBe(false);
      expect(matched.identityFileStatus).toBe('matched');

      // Mismatched libraryId in identity file blocks immediately as identity_mismatch.
      await fs.writeFile(
        identityFilePath,
        JSON.stringify({ version: 1, libraryId: '00000000-0000-0000-0000-000000000099', createdAt: filePayload.createdAt })
      );
      const mismatched = restarted.identityModule.libraryIdentityService.preflight();
      expect(mismatched.state).toBe('identity_mismatch');
      expect(mismatched.blocking).toBe(true);
      expect(mismatched.reasonCode).toBe('LIBRARY_IDENTITY_MISMATCH');
      expect(mismatched.identityFileStatus).toBe('mismatch');

      // Corrupt JSON in identity file blocks immediately as identity_mismatch.
      await fs.writeFile(identityFilePath, '{not-valid-json');
      const malformed = restarted.identityModule.libraryIdentityService.preflight();
      expect(malformed.state).toBe('identity_mismatch');
      expect(malformed.blocking).toBe(true);
      expect(malformed.identityFileStatus).toBe('malformed');

      // Non-regular directory at identity file path blocks as identity_mismatch.
      await fs.rm(identityFilePath, { force: true });
      await fs.mkdir(identityFilePath);
      const dirIdentity = restarted.identityModule.libraryIdentityService.preflight();
      expect(dirIdentity.state).toBe('identity_mismatch');
      expect(dirIdentity.blocking).toBe(true);
      expect(dirIdentity.identityFileStatus).toBe('malformed');
    });
  });

  describe('3. Q3=A Active trash blockers & relocation preflight safety gate', () => {
    it('blocks relocation by default on active media_trash_entries and trashed work_removals without clearing trash (Q3=A)', async () => {
      const env = await setupIsolatedEnv('q3a-trash-block');
      await createMediaFile(env.paths.galleryRoot, 'Alpha/Work01/01.jpg', 'img-1');
      await createMediaFile(env.paths.galleryRoot, 'Alpha/Work01/02.jpg', 'img-2');
      expect((await env.current.scannerService.scanAll('initial'))?.status).toBe('completed');

      const newRoot = path.join(env.paths.root, 'gallery-relocated');
      await copyDirectoryRecursive(env.paths.galleryRoot, newRoot);

      const post = env.current.repos.postRepository.findBySourcePath('Alpha/Work01')!;
      const image1 = env.current.repos.imageRepository.getByRelativePath('Alpha/Work01/01.jpg')!;

      // Insert active media_trash_entries row.
      env.current.db
        .prepare(
          `INSERT INTO media_trash_entries(
             image_id, post_id, original_position, original_post_type, trashed_at, active
           ) VALUES (?, ?, 1, 'carousel', ?, 1)`
        )
        .run(image1.id, post.id, new Date().toISOString());

      // Insert creator, work, removal_operations (completed), and work_removals (state = 'trashed').
      const nowIso = new Date().toISOString();
      const creatorId = Number(
        env.current.db
          .prepare(
            `INSERT INTO archive_catalog_creators(canonical_name, normalized_name, seed_source, seed_source_creator_id)
             VALUES ('Alpha', 'alpha', 'test', 'alpha-1')`
          )
          .run().lastInsertRowid
      );
      const workId = Number(
        env.current.db
          .prepare(`INSERT INTO archive_catalog_works(creator_id, display_title) VALUES (?, 'Work01')`)
          .run(creatorId).lastInsertRowid
      );
      env.current.db
        .prepare(
          `INSERT INTO removal_operations(operation_id, kind, target_id, mode, state, payload_json, created_at, updated_at)
           VALUES ('11111111-1111-4111-8111-111111111111', 'work', ?, 'trash', 'completed', '{}', ?, ?)`
        )
        .run(workId, nowIso, nowIso);
      env.current.db
        .prepare(
          `INSERT INTO work_removals(work_id, state, operation_id, snapshot_json, created_at)
           VALUES (?, 'trashed', '11111111-1111-4111-8111-111111111111', '{}', ?)`
        )
        .run(workId, nowIso);

      const preview = env.current.relocationModule.previewRelocation(newRoot);
      expect(preview.ok).toBe(false);
      expect(preview.canApply).toBe(false);
      expect(preview.summary.activeMediaTrashCount).toBe(1);
      expect(preview.summary.activeWorkTrashCount).toBe(1);
      expect(preview.summary.affectedActiveTrashCount).toBe(2);
      const trashBlocker = preview.blockers.find((blocker) => blocker.code === 'ACTIVE_TRASH_RECORDS_EXIST');
      expect(trashBlocker).toBeDefined();
      expect(trashBlocker?.details).toMatchObject({
        activeMediaTrashCount: 1,
        activeWorkTrashCount: 1,
        totalActiveTrashCount: 2
      });

      // applyRelocation refuses and NEVER clears trash records!
      expect(() =>
        env.current.relocationModule.applyRelocation(newRoot, { planDigest: preview.planDigest })
      ).toThrow(/ACTIVE_TRASH_RECORDS_EXIST/);

      expect(
        (env.current.db.prepare('SELECT COUNT(*) AS n FROM media_trash_entries WHERE active = 1').get() as { n: number }).n
      ).toBe(1);
      expect(
        (env.current.db.prepare("SELECT COUNT(*) AS n FROM work_removals WHERE state = 'trashed'").get() as { n: number }).n
      ).toBe(1);

      // Once restored (media_trash_entries.active = 0) and work permanently deleted (work_removals.state = 'deleted'), blocker clears!
      env.current.db.prepare('UPDATE media_trash_entries SET active = 0, restored_at = ? WHERE image_id = ?').run(nowIso, image1.id);
      env.current.db.prepare("UPDATE work_removals SET state = 'deleted' WHERE work_id = ?").run(workId);

      const cleanPreview = env.current.relocationModule.previewRelocation(newRoot);
      expect(cleanPreview.canApply).toBe(true);
      expect(cleanPreview.blockers).toEqual([]);
    });

    it('blocks relocation on all active workflows, quarantine journals, invalid topology/symlinks, foreign identity files, and non-persistent DB', async () => {
      const env = await setupIsolatedEnv('preflight-blockers');
      await createMediaFile(env.paths.galleryRoot, 'Alpha/Work01/01.jpg', 'img-1');
      expect((await env.current.scannerService.scanAll('initial'))?.status).toBe('completed');

      const newRoot = path.join(env.paths.root, 'gallery-relocated');
      await copyDirectoryRecursive(env.paths.galleryRoot, newRoot);

      const nowIso = new Date().toISOString();
      const creatorId = Number(
        env.current.db
          .prepare(
            `INSERT INTO archive_catalog_creators(canonical_name, normalized_name, seed_source, seed_source_creator_id)
             VALUES ('Alpha', 'alpha', 'test', 'alpha-1')`
          )
          .run().lastInsertRowid
      );

      // 1. Pending removal_operations.
      env.current.db
        .prepare(
          `INSERT INTO removal_operations(operation_id, kind, target_id, mode, state, payload_json, created_at, updated_at)
           VALUES ('22222222-2222-4222-8222-222222222222', 'work', 1, 'permanent', 'cleanup_pending', '{}', ?, ?)`
        )
        .run(nowIso, nowIso);
      expect(
        env.current.relocationModule.evaluateRelocationBlockers(newRoot).map((b) => b.code)
      ).toContain('PENDING_REMOVAL_OPERATIONS');
      env.current.db.prepare("UPDATE removal_operations SET state = 'completed'").run();

      // 2. Delete quarantine journal in thumbnailsDir.
      const thumbJournalDir = path.join(env.paths.thumbnailsDir, '.foldergram-delete-quarantine', 'journals');
      await fs.mkdir(thumbJournalDir, { recursive: true });
      await fs.writeFile(path.join(thumbJournalDir, 'pending.json'), '{}');
      expect(
        env.current.relocationModule.evaluateRelocationBlockers(newRoot).map((b) => b.code)
      ).toContain('DELETE_QUARANTINE_JOURNALS_PRESENT');
      await fs.rm(path.join(env.paths.thumbnailsDir, '.foldergram-delete-quarantine'), { recursive: true, force: true });

      // 3. Active local_ingest_jobs (queued / running / awaiting_review).
      env.current.db
        .prepare(
          `INSERT INTO local_ingest_jobs(
             creator_id, source_archive_path, source_archive_name, source_archive_size,
             source_archive_mtime, source_archive_sha256, status, phase
           ) VALUES (?, ?, 'pack.7z', 100, 1, 'sha-1', 'awaiting_review', 'validating')`
        )
        .run(creatorId, path.join(env.paths.root, 'inbox', 'pack.7z'));
      expect(
        env.current.relocationModule.evaluateRelocationBlockers(newRoot).map((b) => b.code)
      ).toContain('ACTIVE_LOCAL_INGEST_JOBS');
      env.current.db.prepare("UPDATE local_ingest_jobs SET status = 'ingested', phase = 'done'").run();

      // 4. Unfinished archive_local_admission_plans.
      env.current.db
        .prepare(
          `INSERT INTO archive_local_admission_plans(plan_id, content_hash, payload_json)
           VALUES ('plan-in-progress', 'hash-1', '{}')`
        )
        .run();
      env.current.db
        .prepare(
          `INSERT INTO archive_local_admission_items(plan_id, item_key, state, manifest_json)
           VALUES ('plan-in-progress', 'item-1', 'move_intent', '[]')`
        )
        .run();
      expect(
        env.current.relocationModule.evaluateRelocationBlockers(newRoot).map((b) => b.code)
      ).toContain('UNFINISHED_ADMISSION_PLANS');
      env.current.db
        .prepare("UPDATE archive_local_admission_items SET state = 'completed' WHERE plan_id = 'plan-in-progress'")
        .run();

      // 5. Active local_review_web_sessions.
      env.current.db
        .prepare(
          `INSERT INTO local_review_web_sessions(
             id, creator_id, target_key, target_json, request_key, status, phase, created_at, updated_at
           ) VALUES ('rev-1', ?, 'target-1', '{}', 'req-1', 'running', 'reviewing', ?, ?)`
        )
        .run(creatorId, nowIso, nowIso);
      expect(
        env.current.relocationModule.evaluateRelocationBlockers(newRoot).map((b) => b.code)
      ).toContain('ACTIVE_REVIEW_SESSIONS');
      env.current.db.prepare("UPDATE local_review_web_sessions SET status = 'completed' WHERE id = 'rev-1'").run();

      // 6. Foreign .cosgallery-library-identity.json at newRoot.
      const targetIdentityFile = path.join(newRoot, env.current.identityModule.LIBRARY_IDENTITY_FILE_NAME);
      await fs.writeFile(
        targetIdentityFile,
        JSON.stringify({ version: 1, libraryId: '99999999-9999-4999-8999-999999999999', createdAt: nowIso })
      );
      expect(
        env.current.relocationModule.evaluateRelocationBlockers(newRoot).map((b) => b.code)
      ).toContain('IDENTITY_FILE_MISMATCH');
      await fs.rm(targetIdentityFile, { force: true });

      // 7. Invalid newRoot topology: symlink/junction target and overlapping dbDir.
      const symlinkRoot = path.join(env.paths.root, 'gallery-junction');
      await fs.symlink(newRoot, symlinkRoot, process.platform === 'win32' ? 'junction' : 'dir');
      try {
        const symlinkCodes = env.current.relocationModule.evaluateRelocationBlockers(symlinkRoot).map((b) => b.code);
        expect(symlinkCodes).toContain('STORAGE_TOPOLOGY_INVALID');
      } finally {
        await fs.rm(symlinkRoot, { recursive: true, force: true });
      }
      expect(
        env.current.relocationModule.evaluateRelocationBlockers(env.paths.dbDir).map((b) => b.code)
      ).toContain('STORAGE_TOPOLOGY_INVALID');
      expect(
        env.current.relocationModule.evaluateRelocationBlockers('relative/gallery').map((b) => b.code)
      ).toContain('INVALID_TARGET_ROOT');

      // 8. Non-persistent :memory: DB is rejected.
      const memDb = new DatabaseSync(':memory:');
      memDb.exec(schemaSql);
      try {
        expect(
          env.current.relocationModule.evaluateRelocationBlockers(newRoot, { database: memDb }).map((b) => b.code)
        ).toContain('DATABASE_NOT_PERSISTENT_WRITABLE');
      } finally {
        memDb.close();
      }

      // After clearing every blocker, preview is clean and canApply === true.
      const ready = env.current.relocationModule.previewRelocation(newRoot);
      expect(ready.canApply).toBe(true);
      expect(ready.blockers).toEqual([]);
    });
  });

  describe('4. Full two-stage relocation, fulfillment/catalog continuity & atomic rollback', () => {
    it('completes end-to-end two-stage relocation tolerating 1ms mtime drift while preserving all identities, fulfillments, retainedOriginalCount, immutable audits, and zero-move derivatives', async () => {
      const env = await setupIsolatedEnv('full-e2e-relocation');
      const oldRoot = env.paths.galleryRoot;
      const newRoot = path.join(env.paths.root, 'relocated-volume', 'gallery-new');

      await createMediaFile(oldRoot, 'CreatorOne/Work01/01.jpg', 'work01-image-01');
      await createMediaFile(oldRoot, 'CreatorOne/Work01/02.jpg', 'work01-image-02');
      await createMediaFile(oldRoot, 'CreatorOne/Work02/01.jpg', 'work02-image-01');
      expect((await env.current.scannerService.scanAll('initial'))?.status).toBe('completed');

      // Set manual avatar on CreatorOne to verify preservation.
      const img1 = env.current.repos.imageRepository.getByRelativePath('CreatorOne/Work01/01.jpg')!;
      const img2 = env.current.repos.imageRepository.getByRelativePath('CreatorOne/Work01/02.jpg')!;
      const img3 = env.current.repos.imageRepository.getByRelativePath('CreatorOne/Work02/01.jpg')!;
      expect(env.current.galleryService.setFolderAvatar('creatorone', img1.id)).toBe(true);

      // Add a soft-deleted image row (is_deleted = 1) to verify applyRelocation rewrites deleted rows too!
      const work1Folder = env.current.repos.folderRepository.getByFolderPath('CreatorOne/Work01')!;
      const deletedImageId = Number(
        env.current.db
          .prepare(
            `INSERT INTO images(
               folder_id, asset_key, filename, extension, relative_path, absolute_path,
               file_size, width, height, media_type, mime_type, checksum_or_fingerprint,
               mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path,
               is_deleted, deleted_at
             ) VALUES (?, 'deadbeefdeadbeefdeadbeefdeadbeef', 'deleted.jpg', '.jpg',
               'CreatorOne/Work01/deleted.jpg', ?, 123, 100, 100, 'image', 'image/jpeg',
               'fp-deleted', 1000, '2026-01-01T00:00:00.000Z', 1000,
               'de/ad/deadbeefdeadbeefdeadbeefdeadbeef.webp', 'de/ad/deadbeefdeadbeefdeadbeefdeadbeef.webp',
               1, '2026-01-02T00:00:00.000Z')`
          )
          .run(work1Folder.id, path.join(oldRoot, 'CreatorOne', 'Work01', 'deleted.jpg')).lastInsertRowid
      );

      // Record derivative file inodes before relocation to prove zero-move.
      const thumbPath1 = path.join(env.paths.thumbnailsDir, img1.thumbnail_path);
      const previewPath1 = path.join(env.paths.previewsDir, img1.preview_path);
      const thumbStatBefore = fsSync.lstatSync(thumbPath1, { bigint: true });
      const previewStatBefore = fsSync.lstatSync(previewPath1, { bigint: true });

      // Seed rich catalog, sources, bindings, fulfillments (both legacy absolute-path AND new relative-path),
      // completed admission plan, work decisions, creator deletion audit, completed local_ingest_job,
      // permanently removed work tombstone + work_removal_paths, and ingest settings.
      const db = env.current.db;
      const nowIso = new Date().toISOString();
      const creatorFolder = env.current.repos.folderRepository.getBySlug('creatorone')!;
      const post1 = env.current.repos.postRepository.findBySourcePath('CreatorOne/Work01')!;
      const post2 = env.current.repos.postRepository.findBySourcePath('CreatorOne/Work02')!;

      const creatorId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_creators(canonical_name, normalized_name, seed_source, seed_source_creator_id)
             VALUES ('CreatorOne', 'creatorone', 'synthetic-source', 'c-one')`
          )
          .run().lastInsertRowid
      );
      const localCreatorFolderId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_local_creator_folders(
               gallery_folder_id, creator_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at
             ) VALUES (?, ?, ?, 'CreatorOne', ?, 'CreatorOne', 'matched', ?)`
          )
          .run(creatorFolder.id, creatorId, oldRoot, path.join(oldRoot, 'CreatorOne'), nowIso).lastInsertRowid
      );
      const work1Id = Number(
        db
          .prepare(`INSERT INTO archive_catalog_works(creator_id, display_title) VALUES (?, 'Work 01')`)
          .run(creatorId).lastInsertRowid
      );
      const work2Id = Number(
        db
          .prepare(`INSERT INTO archive_catalog_works(creator_id, display_title) VALUES (?, 'Work 02')`)
          .run(creatorId).lastInsertRowid
      );
      const deletedWorkId = Number(
        db
          .prepare(`INSERT INTO archive_catalog_works(creator_id, display_title) VALUES (?, 'Removed Work')`)
          .run(creatorId).lastInsertRowid
      );
      const localWork1Id = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_local_works(
               local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path,
               folder_name, image_count, video_count, total_bytes, match_status, scanned_at
             ) VALUES (?, ?, 'manual', ?, 'Work01', ?, 'Work01', 2, 0, ?, 'matched', ?)`
          )
          .run(
            localCreatorFolderId,
            work1Id,
            post1.id,
            path.join(oldRoot, 'CreatorOne', 'Work01'),
            img1.file_size + img2.file_size,
            nowIso
          ).lastInsertRowid
      );
      const localWork2Id = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_local_works(
               local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path,
               folder_name, image_count, video_count, total_bytes, match_status, scanned_at
             ) VALUES (?, ?, 'manual', ?, 'Work02', ?, 'Work02', 1, 0, ?, 'matched', ?)`
          )
          .run(
            localCreatorFolderId,
            work2Id,
            post2.id,
            path.join(oldRoot, 'CreatorOne', 'Work02'),
            img3.file_size,
            nowIso
          ).lastInsertRowid
      );
      const removedLocalWorkId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_local_works(
               local_creator_folder_id, work_id, identity_policy, post_id, relative_path, absolute_path,
               folder_name, image_count, video_count, total_bytes, match_status, is_active, scanned_at
             ) VALUES (?, ?, 'manual', NULL, 'RemovedWork', ?, 'RemovedWork', 0, 0, 0, 'matched', 0, ?)`
          )
          .run(localCreatorFolderId, deletedWorkId, path.join(oldRoot, 'CreatorOne', 'RemovedWork'), nowIso)
          .lastInsertRowid
      );

      const collectionId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_collections(
               creator_id, source, source_collection_id, title, observed_at
             ) VALUES (?, 'synthetic-source', 'col-1', 'Collection One', ?)`
          )
          .run(creatorId, nowIso).lastInsertRowid
      );
      const sourceWork1Id = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_source_works(
               work_id, collection_id, source, source_work_id, source_order, source_title,
               media_summary, first_seen_at, last_seen_at
             ) VALUES (?, ?, 'synthetic-source', 'NO.001', 1, 'Work 01', '2P', ?, ?)`
          )
          .run(work1Id, collectionId, nowIso, nowIso).lastInsertRowid
      );
      const sourceWork2Id = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_source_works(
               work_id, collection_id, source, source_work_id, source_order, source_title,
               media_summary, first_seen_at, last_seen_at
             ) VALUES (?, ?, 'synthetic-source', 'NO.002', 2, 'Work 02', '1P', ?, ?)`
          )
          .run(work2Id, collectionId, nowIso, nowIso).lastInsertRowid
      );
      const task1Id = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_download_tasks(
               source_work_id, provider, target_root, target_relative_directory, target_filename, status
             ) VALUES (?, 'synthetic-provider', '/inbox', 'CreatorOne', '001.7z', 'staged')`
          )
          .run(sourceWork1Id).lastInsertRowid
      );
      const task2Id = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_download_tasks(
               source_work_id, provider, target_root, target_relative_directory, target_filename, status
             ) VALUES (?, 'synthetic-provider', '/inbox', 'CreatorOne', '002.7z', 'staged')`
          )
          .run(sourceWork2Id).lastInsertRowid
      );

      // Identity decisions + source binding.
      const identityDecision1Id = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_work_decisions(
               decision_key, kind, work_id, local_work_id, source_work_id, reason, payload_json
             ) VALUES ('id-work-1', 'same_work', ?, ?, ?, 'User confirmed work 1', '{}')`
          )
          .run(work1Id, localWork1Id, sourceWork1Id).lastInsertRowid
      );
      db.prepare(
        `INSERT INTO archive_catalog_work_decisions(
           decision_key, kind, work_id, local_work_id, source_work_id, reason, payload_json
         ) VALUES ('id-work-2', 'same_work', ?, ?, ?, 'User confirmed work 2', '{}')`
      ).run(work2Id, localWork2Id, sourceWork2Id);
      db.prepare(
        `INSERT INTO archive_catalog_source_bindings(collection_id, source_work_id, work_id, decision_id)
         VALUES (?, 'NO.001', ?, ?)`
      ).run(collectionId, work1Id, identityDecision1Id);

      // Fulfillment 1 (new relative-path snapshot via ArchiveLocalFulfillmentService).
      const fulfillmentService = new env.current.ArchiveLocalFulfillmentService(db);
      fulfillmentService.accept({
        decisionKey: 'accept-work-1',
        sourceWorkId: sourceWork1Id,
        localWorkId: localWork1Id,
        taskIds: [task1Id],
        reason: 'Accept local work 1'
      });

      // Fulfillment 2 (simulate LEGACY pre-W2-S1C fulfillment with absolute path embedded in local_snapshot_json + adjustment!).
      fulfillmentService.accept({
        decisionKey: 'accept-work-2',
        sourceWorkId: sourceWork2Id,
        localWorkId: localWork2Id,
        taskIds: [task2Id],
        reason: 'Accept local work 2'
      });
      const legacyAbsWork2 = path.join(oldRoot, 'CreatorOne', 'Work02');
      db.prepare(
        `UPDATE archive_catalog_local_fulfillments
         SET local_snapshot_json = json_set(local_snapshot_json, '$.path', ?)
         WHERE local_work_id = ?`
      ).run(legacyAbsWork2, localWork2Id);
      const fulfillment2 = db
        .prepare('SELECT id, local_snapshot_json FROM archive_catalog_local_fulfillments WHERE local_work_id = ?')
        .get(localWork2Id) as { id: number; local_snapshot_json: string };
      db.prepare(
        `INSERT INTO media_fulfillment_adjustments(fulfillment_id, before_snapshot_json, after_snapshot_json, reason)
         VALUES (?, ?, ?, 'Legacy adjustment with old absolute path')`
      ).run(fulfillment2.id, fulfillment2.local_snapshot_json, fulfillment2.local_snapshot_json);

      // Permanently deleted work tombstone (state = 'deleted' -> MUST NOT block, and work_removal_paths MUST be rewritten).
      db.prepare(
        `INSERT INTO removal_operations(operation_id, kind, target_id, mode, state, payload_json, created_at, updated_at)
         VALUES ('33333333-3333-4333-8333-333333333333', 'work', ?, 'permanent', 'completed', '{}', ?, ?)`
      ).run(deletedWorkId, nowIso, nowIso);
      db.prepare(
        `INSERT INTO work_removals(work_id, state, operation_id, snapshot_json, created_at)
         VALUES (?, 'deleted', '33333333-3333-4333-8333-333333333333', '{}', ?)`
      ).run(deletedWorkId, nowIso);
      db.prepare(
        `INSERT INTO work_removal_paths(work_id, local_work_id, absolute_path, relative_path)
         VALUES (?, ?, ?, 'CreatorOne/RemovedWork')`
      ).run(deletedWorkId, removedLocalWorkId, path.join(oldRoot, 'CreatorOne', 'RemovedWork'));

      // Immutable history tables: completed admission plan, creator_deletion_audits, completed local_ingest_job with retainedOriginalCount: 2.
      db.prepare(
        `INSERT INTO archive_local_admission_plans(plan_id, content_hash, payload_json)
         VALUES ('completed-plan-1', 'hash-complete', ?)`
      ).run(JSON.stringify({ galleryRoot: oldRoot, creatorDirectory: 'CreatorOne' }));
      db.prepare(
        `INSERT INTO archive_local_admission_items(plan_id, item_key, state, manifest_json, work_id, local_work_id)
         VALUES ('completed-plan-1', 'item-1', 'completed', '[]', ?, ?)`
      ).run(work1Id, localWork1Id);
      db.prepare(
        `INSERT INTO creator_deletion_audits(
           creator_id, canonical_name, confirmation_token, scope_json, snapshot_json, deleted_at
         ) VALUES (999, 'OldDeletedCreator', 'token-audit-1', '{}', ?, ?)`
      ).run(JSON.stringify({ oldRoot }), nowIso);
      db.prepare(
        `INSERT INTO local_ingest_jobs(
           source_work_id, creator_id, source_archive_path, source_archive_name, source_archive_size,
           source_archive_mtime, source_archive_sha256, status, phase, target_path, summary_json
         ) VALUES (?, ?, ?, 'work01.7z', 500, 1, 'sha-done-1', 'ingested', 'done', ?, ?)`
      ).run(
        sourceWork1Id,
        creatorId,
        path.join(env.paths.root, 'inbox-old', 'work01.7z'),
        path.join(oldRoot, 'CreatorOne', 'Work01'),
        JSON.stringify({ retainedOriginalCount: 2 })
      );

      // Ingest settings referencing sibling directories next to oldRoot.
      env.current.repos.appSettingsRepository.set(
        LOCAL_INGEST_SETTINGS_SETTING_KEY,
        JSON.stringify({
          libraryRoot: oldRoot,
          inboxRoot: path.join(env.paths.root, 'inbox-old'),
          processingRoot: path.join(env.paths.root, 'processing-old'),
          sevenZipPath: '',
          fileStableSeconds: 5,
          recycleAfterIngest: true,
          maxExtractionDepth: 2
        })
      );
      env.current.repos.appSettingsRepository.set(
        ARCHIVE_CATALOG_INBOX_ROOT_SETTING_KEY,
        path.join(env.paths.root, 'inbox-old')
      );
      env.current.repos.appSettingsRepository.set(
        LOCAL_ADMISSION_WAITING_ROOT_SETTING_KEY,
        path.join(env.paths.root, 'waiting-old')
      );

      // Snapshot immutable history tables BEFORE relocation.
      const admissionPlansBefore = db.prepare('SELECT * FROM archive_local_admission_plans ORDER BY plan_id').all();
      const decisionsBefore = db.prepare('SELECT * FROM archive_catalog_work_decisions ORDER BY id').all();
      const deletionAuditsBefore = db.prepare('SELECT * FROM creator_deletion_audits ORDER BY id').all();
      const ingestJobsBefore = db.prepare('SELECT * FROM local_ingest_jobs ORDER BY id').all();
      const identityBefore = env.current.identityModule.readStoredLibraryIdentity(db);
      expect(identityBefore.status).toBe('valid');
      const originalLibraryId = identityBefore.status === 'valid' ? identityBefore.record.libraryId : '';
      const rcGenerationBefore = Number(
        (
          db.prepare('SELECT generation FROM resource_catalog_state WHERE creator_id = ?').get(creatorId) as {
            generation: number;
          }
        ).generation
      );

      // Copy gallery files to newRoot, inject deterministic mtimeMs jitter on Work01/02.jpg, and add an extra untracked folder.
      await copyDirectoryRecursive(oldRoot, newRoot);
      const jitterFile = path.join(newRoot, 'CreatorOne', 'Work01', '02.jpg');
      const jitterStat = await fs.stat(jitterFile);
      await fs.utimes(jitterFile, jitterStat.atime, new Date(Math.round(jitterStat.mtimeMs) + 50));
      await createMediaFile(newRoot, 'ExtraCreator/NewSet/01.jpg', 'extra');

      // Stage 1: previewRelocation (via CLI --preview) tolerates 1ms mtime drift and does NOT set LIBRARY_REBUILD_REQUIRED!
      const previewCli = env.current.runRelocateLibraryCli(['--preview', newRoot]);
      expect(previewCli.exitCode).toBe(0);
      const preview = previewCli.output as unknown as import('../src/services/library-relocation-service.js').RelocationPreviewResult;
      expect(preview.ok).toBe(true);
      expect(preview.canApply).toBe(true);
      expect(preview.blockers).toEqual([]);
      expect(preview.planDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(preview.summary.indexedImages).toBe(3);
      expect(preview.summary.exactMatchCount).toBe(2);
      expect(preview.summary.mtimeDriftOnlyCount).toBe(1);
      expect(preview.summary.missingFileCount).toBe(0);
      expect(preview.summary.extraFolderCount).toBe(1);
      expect(preview.summary.affectedActiveTrashCount).toBe(0);
      expect(preview.summary.affectedIngestConfigPaths.length).toBeGreaterThanOrEqual(3);
      expect(env.current.repos.appSettingsRepository.get(LIBRARY_REBUILD_REQUIRED_SETTING_KEY)).toBeNull();
      expect(fsSync.existsSync(path.join(oldRoot, '.cosgallery-library-identity.json'))).toBe(false);
      expect(fsSync.existsSync(path.join(newRoot, '.cosgallery-library-identity.json'))).toBe(false);

      // Stage 2 rejects mismatched planDigest with zero DB mutations.
      const mismatchedApplyCli = env.current.runRelocateLibraryCli([
        '--apply',
        newRoot,
        '--plan-digest',
        '0'.repeat(64)
      ]);
      expect(mismatchedApplyCli.exitCode).toBe(1);
      expect(mismatchedApplyCli.output).toMatchObject({ ok: false, code: 'PLAN_DIGEST_MISMATCH' });

      // Stage 2 succeeds with exact planDigest.
      const applyCli = env.current.runRelocateLibraryCli([
        '--apply',
        newRoot,
        '--plan-digest',
        preview.planDigest
      ]);
      expect(applyCli.exitCode).toBe(0);
      const applied = applyCli.output as unknown as import('../src/services/library-relocation-service.js').RelocationApplyResult;
      expect(applied.ok).toBe(true);
      expect(applied.libraryId).toBe(originalLibraryId);
      expect(applied.updatedCounts.images).toBe(4); // 3 active + 1 soft-deleted!
      expect(applied.updatedCounts.localCreatorFolders).toBe(1);
      expect(applied.updatedCounts.localWorks).toBe(3); // 2 active + 1 removed inactive!
      expect(applied.updatedCounts.workRemovalPaths).toBe(1);
      expect(applied.updatedCounts.localFulfillments).toBe(1); // legacy absolute-path fulfillment rewritten
      expect(applied.updatedCounts.mediaFulfillmentAdjustments).toBe(2); // before + after snapshot rewritten

      const canonicalNewRoot = env.current.identityModule.canonicalizeGalleryRootReadOnly(newRoot);

      // Verify images (active + is_deleted = 1) rewritten cleanly, asset_key & derivatives preserved.
      const activeAfter = db.prepare('SELECT id, relative_path, absolute_path, asset_key, thumbnail_path, preview_path FROM images WHERE id = ?').get(img1.id) as Record<string, string>;
      expect(activeAfter.absolute_path).toBe(path.join(canonicalNewRoot, 'CreatorOne', 'Work01', '01.jpg'));
      expect(activeAfter.asset_key).toBe(img1.asset_key);
      expect(activeAfter.thumbnail_path).toBe(img1.thumbnail_path);
      expect(activeAfter.preview_path).toBe(img1.preview_path);

      const deletedAfter = db.prepare('SELECT absolute_path, is_deleted FROM images WHERE id = ?').get(deletedImageId) as { absolute_path: string; is_deleted: number };
      expect(deletedAfter.is_deleted).toBe(1);
      expect(deletedAfter.absolute_path).toBe(path.join(canonicalNewRoot, 'CreatorOne', 'Work01', 'deleted.jpg'));

      // Verify zero-move thumbnails & previews (identical inodes on disk).
      const thumbStatAfter = fsSync.lstatSync(thumbPath1, { bigint: true });
      const previewStatAfter = fsSync.lstatSync(previewPath1, { bigint: true });
      expect(thumbStatAfter.ino).toBe(thumbStatBefore.ino);
      expect(previewStatAfter.ino).toBe(previewStatBefore.ino);

      // Verify catalog folders, local works, and work_removal_paths rewritten & dirty trigger fired!
      const cfAfter = db.prepare('SELECT root_path, absolute_path FROM archive_catalog_local_creator_folders WHERE id = ?').get(localCreatorFolderId) as { root_path: string; absolute_path: string };
      expect(cfAfter.root_path).toBe(canonicalNewRoot);
      expect(cfAfter.absolute_path).toBe(path.join(canonicalNewRoot, 'CreatorOne'));

      const lw1After = db.prepare('SELECT absolute_path FROM archive_catalog_local_works WHERE id = ?').get(localWork1Id) as { absolute_path: string };
      expect(lw1After.absolute_path).toBe(path.join(canonicalNewRoot, 'CreatorOne', 'Work01'));

      const wrpAfter = db.prepare('SELECT absolute_path FROM work_removal_paths WHERE work_id = ?').get(deletedWorkId) as { absolute_path: string };
      expect(wrpAfter.absolute_path).toBe(path.join(canonicalNewRoot, 'CreatorOne', 'RemovedWork'));

      const rcGenerationAfter = Number(
        (
          db.prepare('SELECT generation FROM resource_catalog_state WHERE creator_id = ?').get(creatorId) as {
            generation: number;
          }
        ).generation
      );
      expect(rcGenerationAfter).toBeGreaterThan(rcGenerationBefore);

      // Verify BOTH new relative-path AND legacy absolute-path fulfillments stay satisfied (NOT stale/review_required)!
      const isTaskSatisfied = (taskId: number) =>
        (
          db
            .prepare(
              `SELECT ${env.current.fulfillmentValidSql('s')} AS ok
               FROM archive_catalog_download_tasks t
               JOIN archive_catalog_source_works s ON s.id = t.source_work_id
               WHERE t.id = ?`
            )
            .get(taskId) as { ok: number }
        ).ok;
      expect(isTaskSatisfied(task1Id)).toBe(1);
      expect(isTaskSatisfied(task2Id)).toBe(1);

      // Verify ResourceCatalogBuilder still preserves retainedOriginalCount from unmodified completed local_ingest_jobs!
      const catalogSnapshot = new env.current.ResourceCatalogBuilder(db).generate(creatorId);
      const work1Copies = catalogSnapshot.copies.get(work1Id) ?? [];
      expect(work1Copies).toHaveLength(1);
      expect(work1Copies[0]?.retainedOriginalCount).toBe(2);

      // Verify immutable history tables were NEVER modified!
      expect(db.prepare('SELECT * FROM archive_local_admission_plans ORDER BY plan_id').all()).toEqual(admissionPlansBefore);
      expect(db.prepare('SELECT * FROM archive_catalog_work_decisions ORDER BY id').all()).toEqual(decisionsBefore);
      expect(db.prepare('SELECT * FROM creator_deletion_audits ORDER BY id').all()).toEqual(deletionAuditsBefore);
      expect(db.prepare('SELECT * FROM local_ingest_jobs ORDER BY id').all()).toEqual(ingestJobsBefore);

      // Verify manual avatar & source bindings preserved!
      expect(env.current.repos.folderRepository.getBySlug('creatorone')).toMatchObject({
        avatar_source: 'manual',
        avatar_image_id: img1.id
      });
      expect(
        db.prepare('SELECT work_id FROM archive_catalog_source_bindings WHERE collection_id = ? AND source_work_id = ?').get(collectionId, 'NO.001')
      ).toEqual({ work_id: work1Id });

      // Verify app_settings updated cleanly.
      expect(env.current.repos.appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY)).toBe(
        normalizePath(canonicalNewRoot)
      );
      expect(env.current.repos.appSettingsRepository.get(LIBRARY_REBUILD_REQUIRED_SETTING_KEY)).toBeNull();
      expect(env.current.repos.appSettingsRepository.get(PREVIOUS_GALLERY_ROOT_SETTING_KEY)).toBeNull();

      const identityAfter = env.current.identityModule.readStoredLibraryIdentity(db);
      expect(identityAfter.status).toBe('valid');
      if (identityAfter.status !== 'valid') throw new Error('expected valid relocated identity');
      expect(identityAfter.record.libraryId).toBe(originalLibraryId);
      expect(identityAfter.record.canonicalRoot).toBe(canonicalNewRoot);
      const newRootStat = fsSync.lstatSync(canonicalNewRoot, { bigint: true });
      expect(identityAfter.record.volumeHint).toEqual({
        dev: newRootStat.dev.toString(),
        ino: newRootStat.ino.toString()
      });

      // Restart with GALLERY_ROOT pointed at newRoot -> immediately 'verified' with same libraryId!
      const restarted = await env.restart({ galleryRoot: newRoot });
      const postRelocationPreflight = restarted.identityModule.libraryIdentityService.preflight();
      expect(postRelocationPreflight.state).toBe('verified');
      expect(postRelocationPreflight.blocking).toBe(false);
      expect(postRelocationPreflight.libraryId).toBe(originalLibraryId);
      expect(restarted.scannerService.handleStartup('startup')).toBe('idle');
    });

    it('rolls back all tables atomically when an error is injected mid-transaction during applyRelocation', async () => {
      const env = await setupIsolatedEnv('atomic-rollback');
      const oldRoot = env.paths.galleryRoot;
      const newRoot = path.join(env.paths.root, 'gallery-rollback-target');

      await createMediaFile(oldRoot, 'CreatorRollback/Work01/01.jpg', 'rb-img-1');
      expect((await env.current.scannerService.scanAll('initial'))?.status).toBe('completed');
      await copyDirectoryRecursive(oldRoot, newRoot);

      const db = env.current.db;
      const nowIso = new Date().toISOString();
      const creatorId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_creators(canonical_name, normalized_name, seed_source, seed_source_creator_id)
             VALUES ('CreatorRollback', 'creatorrollback', 'test', 'rb-1')`
          )
          .run().lastInsertRowid
      );
      const folderId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_local_creator_folders(
               creator_id, root_path, relative_path, absolute_path, folder_name, match_status, scanned_at
             ) VALUES (?, ?, 'CreatorRollback', ?, 'CreatorRollback', 'matched', ?)`
          )
          .run(creatorId, oldRoot, path.join(oldRoot, 'CreatorRollback'), nowIso).lastInsertRowid
      );
      const workId = Number(
        db
          .prepare(`INSERT INTO archive_catalog_works(creator_id, display_title) VALUES (?, 'Work01')`)
          .run(creatorId).lastInsertRowid
      );
      db.prepare(
        `INSERT INTO archive_catalog_local_works(
           local_creator_folder_id, work_id, relative_path, absolute_path, folder_name, match_status, scanned_at
         ) VALUES (?, ?, 'Work01', ?, 'Work01', 'matched', ?)`
      ).run(folderId, workId, path.join(oldRoot, 'CreatorRollback', 'Work01'), nowIso);

      const imagesBefore = db.prepare('SELECT id, absolute_path FROM images ORDER BY id').all();
      const creatorFoldersBefore = db.prepare('SELECT id, root_path, absolute_path FROM archive_catalog_local_creator_folders ORDER BY id').all();
      const localWorksBefore = db.prepare('SELECT id, absolute_path FROM archive_catalog_local_works ORDER BY id').all();
      const settingsBefore = db.prepare('SELECT key, value FROM app_settings ORDER BY key').all();

      const preview = env.current.relocationModule.previewRelocation(newRoot);
      expect(preview.canApply).toBe(true);

      expect(() =>
        env.current.relocationModule.applyRelocation(newRoot, {
          planDigest: preview.planDigest,
          __beforeCommitForTest: () => {
            throw new Error('Injected mid-transaction failure');
          }
        })
      ).toThrow('Injected mid-transaction failure');

      // Every table must be byte-for-byte unchanged after rollback.
      expect(db.prepare('SELECT id, absolute_path FROM images ORDER BY id').all()).toEqual(imagesBefore);
      expect(db.prepare('SELECT id, root_path, absolute_path FROM archive_catalog_local_creator_folders ORDER BY id').all()).toEqual(
        creatorFoldersBefore
      );
      expect(db.prepare('SELECT id, absolute_path FROM archive_catalog_local_works ORDER BY id').all()).toEqual(localWorksBefore);
      expect(db.prepare('SELECT key, value FROM app_settings ORDER BY key').all()).toEqual(settingsBefore);
    });

    it('recovers from relocation_required after GALLERY_ROOT already moved to newRoot without rebuilding', async () => {
      const env = await setupIsolatedEnv('flow-b-already-moved');
      const oldRoot = env.paths.galleryRoot;
      const newRoot = path.join(env.paths.root, 'moved-drive-root');

      await createMediaFile(oldRoot, 'CreatorMove/Work01/01.jpg', 'move-img-1');
      expect((await env.current.scannerService.scanAll('initial'))?.status).toBe('completed');
      const originalIdentity = env.current.identityModule.readStoredLibraryIdentity(env.current.db);
      expect(originalIdentity.status).toBe('valid');
      const originalLibraryId = originalIdentity.status === 'valid' ? originalIdentity.record.libraryId : '';

      // Move gallery to newRoot and simulate user updating GALLERY_ROOT + restarting before relocating.
      await copyDirectoryRecursive(oldRoot, newRoot);
      const jitterTarget = path.join(newRoot, 'CreatorMove', 'Work01', '01.jpg');
      const stat = await fs.stat(jitterTarget);
      await fs.utimes(jitterTarget, stat.atime, new Date(Math.round(stat.mtimeMs) + 50));

      const restarted = await env.restart({ galleryRoot: newRoot });
      restarted.repos.appSettingsRepository.set(LIBRARY_REBUILD_REQUIRED_SETTING_KEY, '1');
      restarted.repos.appSettingsRepository.set(PREVIOUS_GALLERY_ROOT_SETTING_KEY, normalizePath(oldRoot));

      // Before relocation, preflight blocks as relocation_required.
      const blocked = restarted.identityModule.libraryIdentityService.preflight();
      expect(blocked.state).toBe('relocation_required');
      expect(blocked.blocking).toBe(true);

      // Running preview + apply against newRoot succeeds cleanly and clears rebuild flags!
      const preview = restarted.relocationModule.previewRelocation(newRoot);
      expect(preview.canApply).toBe(true);
      expect(preview.summary.mtimeDriftOnlyCount).toBe(1);

      const applied = restarted.relocationModule.applyRelocation(newRoot, {
        planDigest: preview.planDigest
      });
      expect(applied.ok).toBe(true);
      expect(applied.libraryId).toBe(originalLibraryId);
      expect(restarted.repos.appSettingsRepository.get(LIBRARY_REBUILD_REQUIRED_SETTING_KEY)).toBeNull();
      expect(restarted.repos.appSettingsRepository.get(PREVIOUS_GALLERY_ROOT_SETTING_KEY)).toBeNull();

      const verified = restarted.identityModule.libraryIdentityService.preflight();
      expect(verified.state).toBe('verified');
      expect(verified.blocking).toBe(false);
      expect(verified.libraryId).toBe(originalLibraryId);
    });

    it('invalidates planDigest inside BEGIN IMMEDIATE if newRoot is physically swapped between preview and apply', async () => {
      const env = await setupIsolatedEnv('relocate-swap-toctou');
      const oldRoot = env.paths.galleryRoot;
      const newRoot = path.join(env.paths.root, 'gallery-swapped-target');
      const decoyRoot = path.join(env.paths.root, 'gallery-decoy-target');
      await createMediaFile(oldRoot, 'CreatorSwap/Work01/01.jpg', 'swap-payload-01');
      expect((await env.current.scannerService.scanAll('initial'))?.status).toBe('completed');

      await copyDirectoryRecursive(oldRoot, newRoot);
      const preview = env.current.relocationModule.previewRelocation(newRoot);
      expect(preview.canApply).toBe(true);

      // Swap newRoot at the exact same path with a physically distinct directory holding identical files.
      await copyDirectoryRecursive(oldRoot, decoyRoot);
      await fs.rm(newRoot, { recursive: true, force: true });
      await fs.rename(decoyRoot, newRoot);

      expect(() =>
        env.current.relocationModule.applyRelocation(newRoot, {
          planDigest: preview.planDigest
        })
      ).toThrowError(expect.objectContaining({ code: 'PLAN_DIGEST_MISMATCH' }));

      // Stored gallery root and images must remain completely untouched after rollback.
      const imageRow = env.current.db
        .prepare('SELECT absolute_path FROM images WHERE relative_path = ?')
        .get('CreatorSwap/Work01/01.jpg') as { absolute_path: string };
      expect(imageRow.absolute_path).toContain(oldRoot);
    });
  });
});
