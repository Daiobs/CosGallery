import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { schemaSql } from '../src/db/schema.js';
import { createLegacyPostFixture } from './helpers/legacy-post-fixture.js';
import { requestTestApp } from './http-test-utils.js';

let tinyJpegA!: Buffer;
let tinyJpegB!: Buffer;

async function writeFileEnsuringDir(filePath: string, contents: Buffer | string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, contents);
}

describe.sequential('§3.2 Missing-JSON recovery_pending Legacy Post consistency across volumes', () => {
  let tempRoot = '';
  let root = '';
  const closers: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-sec32-'));
    tinyJpegA = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 175, g: 90, b: 120 } }
    })
      .jpeg({ quality: 80 })
      .toBuffer();
    tinyJpegB = await sharp({
      create: { width: 48, height: 32, channels: 3, background: { r: 75, g: 145, b: 205 } }
    })
      .jpeg({ quality: 80 })
      .toBuffer();
  });

  beforeEach(async () => {
    root = path.join(tempRoot, `case-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    await fs.mkdir(root, { recursive: true });
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'test');
  });

  afterEach(async () => {
    while (closers.length > 0) {
      try {
        await closers.pop()!();
      } catch {
        // Ignore teardown errors
      }
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
    }
  });

  async function initTwoVolumeEnv() {
    const dirs = {
      DATA_ROOT: path.join(root, 'data'),
      GALLERY_ROOT: path.join(root, 'vol-1'),
      VOL2_ROOT: path.join(root, 'vol-2'),
      DB_DIR: path.join(root, 'db'),
      THUMBNAILS_DIR: path.join(root, 'thumbnails'),
      PREVIEWS_DIR: path.join(root, 'previews'),
      BACKUP_ROOT: path.join(root, 'backups')
    };
    for (const dir of Object.values(dirs)) {
      await fs.mkdir(dir, { recursive: true });
    }

    for (const [k, v] of Object.entries({
      DATA_ROOT: dirs.DATA_ROOT,
      GALLERY_ROOT: dirs.GALLERY_ROOT,
      DB_DIR: dirs.DB_DIR,
      THUMBNAILS_DIR: dirs.THUMBNAILS_DIR,
      PREVIEWS_DIR: dirs.PREVIEWS_DIR,
      BACKUP_ROOT: dirs.BACKUP_ROOT,
      COS_GALLERY_MODE: '1',
      DERIVATIVE_MODE: 'eager',
      LOCAL_INGEST_STARTUP_SCAN: 'false',
      BACKUP_AUTO_ENABLED: 'false',
      SCAN_MEDIA_ERROR_MODE: 'skip'
    })) {
      vi.stubEnv(k, v);
    }

    const { initializePersistentDatabase } = await import('../src/db/init-database.js');
    initializePersistentDatabase();
    const { storageService } = await import('../src/services/storage-service.js');
    const { databaseManager } = await import('../src/db/database.js');
    const repositories = await import('../src/db/repositories.js');
    const { scannerService } = await import('../src/services/scanner-service.js');
    const { galleryService } = await import('../src/services/gallery-service.js');
    const { maintenanceOperationLock } = await import('../src/services/maintenance-operation-lock.js');
    const { runWithAdmissionBarrier } = await import('../src/services/local-admission-lock.js');
    const { permanentDeletionService, PermanentDeletionService, SimulatedDeletionInterruptionError } = await import(
      '../src/services/permanent-deletion-service.js'
    );
    const { computeCanonicalRootKey, normalizeVolumeRootPath } = await import(
      '../src/db/storage-volume-bootstrap.js'
    );

    storageService.prepareStartup();
    const conn = databaseManager.connection;
    closers.push(() => {
      databaseManager.close();
    });

    const vol2Uuid = randomUUID();
    conn
      .prepare(
        `INSERT INTO storage_volumes
           (id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key, is_primary, is_enabled, is_writable, access_mode, sort_order)
         VALUES (2, ?, 'vol-2', 'Archive Disk B', 'local', ?, ?, 0, 1, 1, 'read_write', 1)`
      )
      .run(vol2Uuid, normalizeVolumeRootPath(dirs.VOL2_ROOT), computeCanonicalRootKey(dirs.VOL2_ROOT));

    storageService.refreshAvailability();

    return {
      dirs,
      conn,
      repositories,
      scannerService,
      galleryService,
      maintenanceOperationLock,
      runWithAdmissionBarrier,
      permanentDeletionService,
      PermanentDeletionService,
      SimulatedDeletionInterruptionError
    };
  }

  it('blocks same-Post and same-volume sibling permanent deletions when a recovery_pending Post journal is missing, while leaving healthy Vol 2 unblocked', async () => {
    const env = await initTwoVolumeEnv();

    await writeFileEnsuringDir(path.join(env.dirs.GALLERY_ROOT, 'CreatorV1/PostA/01.jpg'), tinyJpegA);
    await writeFileEnsuringDir(path.join(env.dirs.GALLERY_ROOT, 'CreatorV1/PostB/01.jpg'), tinyJpegA);
    await writeFileEnsuringDir(path.join(env.dirs.VOL2_ROOT, 'CreatorV2/PostC/01.jpg'), tinyJpegB);
    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    const postA = env.conn
      .prepare("SELECT id FROM posts WHERE source_path = 'CreatorV1/PostA'")
      .get() as { id: number };
    const postB = env.conn
      .prepare("SELECT id FROM posts WHERE source_path = 'CreatorV1/PostB'")
      .get() as { id: number };
    const postC = env.conn
      .prepare("SELECT id FROM posts WHERE source_path = 'CreatorV2/PostC'")
      .get() as { id: number };
    expect(postA?.id).toBeGreaterThan(0);
    expect(postB?.id).toBeGreaterThan(0);
    expect(postC?.id).toBeGreaterThan(0);

    // Trigger Post A permanent deletion rollback conflict -> enters recovery_pending on Vol 1.
    let opId = '';
    const postAOriginal = path.join(env.dirs.GALLERY_ROOT, 'CreatorV1/PostA/01.jpg');
    const failingSvc = new env.PermanentDeletionService({
      afterQuarantine: async (journal) => {
        opId = journal.operationId;
        await fs.writeFile(postAOriginal, 'occupant-conflict', { flag: 'wx' });
        throw new Error('trigger rollback with occupant conflict');
      }
    });
    await expect(failingSvc.deletePost(postA.id)).rejects.toThrow();
    expect(
      env.conn.prepare('SELECT state, volume_id FROM removal_operations WHERE operation_id = ?').get(opId)
    ).toEqual({ state: 'recovery_pending', volume_id: 1 });

    // Remove occupant and move Post A's JSON journal off disk so ONLY DB recovery_pending remains!
    await fs.unlink(postAOriginal);
    const journalsDir = path.join(env.dirs.GALLERY_ROOT, '.foldergram-delete-quarantine', 'journals');
    const journalFile = path.join(journalsDir, `${opId}.json`);
    const savedJournal = path.join(root, `${opId}.json.saved`);
    expect(fsSync.existsSync(journalFile)).toBe(true);
    await fs.rename(journalFile, savedJournal);

    const recoverVol = (volId: number) =>
      env.maintenanceOperationLock.runExclusive(() =>
        env.runWithAdmissionBarrier(env.conn, () =>
          new env.PermanentDeletionService().recoverPendingDeletionsForVolumeWhileLocked(volId)
        )
      );

    expect(await recoverVol(1)).toMatchObject({
      volumeId: 1,
      hasUnresolvedFailures: true,
      unresolvedOperationIds: [opId]
    });

    // 1. Soft-trash on Vol 1 sibling Post B is blocked.
    await expect(env.galleryService.trashImageLocked(postB.id)).rejects.toThrow();
    expect(env.repositories.postRepository.findById(postB.id)?.is_trashed).toBe(0);

    // 2. Permanent deletion on SAME Post A MUST be blocked consistently (fresh instance AND galleryService.deleteImage)!
    await expect(new env.PermanentDeletionService().deletePost(postA.id)).rejects.toMatchObject({
      status: 409,
      code: 'LEGACY_POST_RECOVERY_PENDING'
    });
    await expect(env.galleryService.deleteImage(postA.id)).rejects.toMatchObject({
      status: 409,
      code: 'LEGACY_POST_RECOVERY_PENDING'
    });
    expect(env.repositories.postRepository.findById(postA.id)).toBeDefined();

    // 3. Permanent deletion on SAME-VOLUME sibling Post B MUST be blocked consistently (both fresh & existing instances)!
    await expect(new env.PermanentDeletionService().deletePost(postB.id)).rejects.toMatchObject({
      status: 409,
      code: 'LEGACY_POST_RECOVERY_PENDING'
    });
    await expect(failingSvc.deletePost(postB.id)).rejects.toMatchObject({
      status: 409,
      code: 'LEGACY_POST_RECOVERY_PENDING'
    });
    await expect(env.galleryService.deleteImage(postB.id)).rejects.toMatchObject({
      status: 409,
      code: 'LEGACY_POST_RECOVERY_PENDING'
    });
    expect(env.repositories.postRepository.findById(postB.id)).toBeDefined();
    expect(fsSync.existsSync(path.join(env.dirs.GALLERY_ROOT, 'CreatorV1/PostB/01.jpg'))).toBe(true);

    // 4. Negative control: healthy Post C on DIFFERENT online volume (Vol 2) MUST remain completely unblocked!
    const deletedVol2 = await new env.PermanentDeletionService().deletePost(postC.id);
    expect(deletedVol2?.id).toBe(postC.id);
    expect(env.repositories.postRepository.findById(postC.id)).toBeUndefined();
    expect(fsSync.existsSync(path.join(env.dirs.VOL2_ROOT, 'CreatorV2/PostC/01.jpg'))).toBe(false);

    // 5. Even if the entire journals directory is missing on Vol 1, same-volume permanent deletions stay blocked!
    const savedJournalsDir = path.join(root, 'journals-dir-saved');
    await fs.rename(journalsDir, savedJournalsDir);
    await expect(new env.PermanentDeletionService().deletePost(postB.id)).rejects.toMatchObject({
      status: 409,
      code: 'LEGACY_POST_RECOVERY_PENDING'
    });
    expect(env.repositories.postRepository.findById(postB.id)).toBeDefined();

    // 6. Restore journals dir + JSON -> recovery converges to 'failed', originals restored, and Post B deletion resumes!
    await fs.rename(savedJournalsDir, journalsDir);
    await fs.rename(savedJournal, journalFile);
    expect(await recoverVol(1)).toMatchObject({
      volumeId: 1,
      hasUnresolvedFailures: false,
      unresolvedOperationIds: []
    });
    expect(
      env.conn.prepare('SELECT state FROM removal_operations WHERE operation_id = ?').get(opId)
    ).toEqual({ state: 'failed' });
    expect(fsSync.existsSync(postAOriginal)).toBe(true);

    const deletedPostB = await env.galleryService.deleteImage(postB.id);
    expect(deletedPostB?.id).toBe(postB.id);
    expect(env.repositories.postRepository.findById(postB.id)).toBeUndefined();
  });

  it('blocks same-volume permanent deletion after unjournaled executing->recovery_pending reconciliation while keeping Vol 2 unblocked', async () => {
    const env = await initTwoVolumeEnv();

    await writeFileEnsuringDir(path.join(env.dirs.GALLERY_ROOT, 'CreatorU1/PostA/01.jpg'), tinyJpegA);
    await writeFileEnsuringDir(path.join(env.dirs.GALLERY_ROOT, 'CreatorU1/PostB/01.jpg'), tinyJpegA);
    await writeFileEnsuringDir(path.join(env.dirs.VOL2_ROOT, 'CreatorU2/PostC/01.jpg'), tinyJpegB);
    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    const postA = env.conn.prepare("SELECT id FROM posts WHERE source_path = 'CreatorU1/PostA'").get() as { id: number };
    const postB = env.conn.prepare("SELECT id FROM posts WHERE source_path = 'CreatorU1/PostB'").get() as { id: number };
    const postC = env.conn.prepare("SELECT id FROM posts WHERE source_path = 'CreatorU2/PostC'").get() as { id: number };

    // Crash right BEFORE journal write -> DB has 'executing', zero JSON journal ever written.
    let opId = '';
    const crashBeforeJournal = new env.PermanentDeletionService({
      beforeJournalWrite: (journal) => {
        opId = journal.operationId;
        throw new env.SimulatedDeletionInterruptionError();
      }
    });
    await expect(crashBeforeJournal.deletePost(postA.id)).rejects.toBeInstanceOf(
      env.SimulatedDeletionInterruptionError
    );

    // Mutate original so reconcileUnjournaledOperations transitions executing -> recovery_pending.
    await fs.writeFile(path.join(env.dirs.GALLERY_ROOT, 'CreatorU1/PostA/01.jpg'), tinyJpegB);

    // Same-volume sibling deletion MUST trigger reconciliation and block with LEGACY_POST_RECOVERY_PENDING!
    await expect(new env.PermanentDeletionService().deletePost(postB.id)).rejects.toMatchObject({
      status: 409,
      code: 'LEGACY_POST_RECOVERY_PENDING'
    });
    expect(
      env.conn.prepare('SELECT state FROM removal_operations WHERE operation_id = ?').get(opId)
    ).toEqual({ state: 'recovery_pending' });
    expect(env.repositories.postRepository.findById(postB.id)).toBeDefined();

    // Soft-trash on Vol 1 sibling is ALSO blocked.
    await expect(env.galleryService.trashImageLocked(postB.id)).rejects.toThrow();

    // Healthy Vol 2 deletion MUST still succeed!
    const deletedVol2 = await new env.PermanentDeletionService().deletePost(postC.id);
    expect(deletedVol2?.id).toBe(postC.id);
  });

  it('[PR53-P2-2] attributes legacy volume_id IS NULL recovery_pending rows to their real Vol 2 owner and returns 409 for missing-journal work recovery_pending', async () => {
    const env = await initTwoVolumeEnv();

    await writeFileEnsuringDir(path.join(env.dirs.GALLERY_ROOT, 'CreatorLegV1/PostA/01.jpg'), tinyJpegA);
    await writeFileEnsuringDir(path.join(env.dirs.VOL2_ROOT, 'CreatorLegV2/PostB/01.jpg'), tinyJpegB);
    await writeFileEnsuringDir(path.join(env.dirs.VOL2_ROOT, 'CreatorLegV2/PostC/01.jpg'), tinyJpegB);
    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    const postA = env.conn.prepare("SELECT id FROM posts WHERE source_path = 'CreatorLegV1/PostA'").get() as { id: number };
    const postB = env.conn.prepare("SELECT id FROM posts WHERE source_path = 'CreatorLegV2/PostB'").get() as { id: number };
    const postC = env.conn.prepare("SELECT id FROM posts WHERE source_path = 'CreatorLegV2/PostC'").get() as { id: number };

    // 1. Seed a legacy volume_id IS NULL missing-journal Post recovery_pending row whose real owner is Vol 2 (via Post B).
    const legacyNullVolOpId = '11111111-1111-4111-8111-111111111111';
    env.conn
      .prepare(
        `INSERT INTO removal_operations (operation_id, kind, target_id, mode, state, volume_id, payload_json, created_at, updated_at)
         VALUES (?, 'post', ?, 'permanent', 'recovery_pending', NULL, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
      )
      .run(legacyNullVolOpId, postB.id, JSON.stringify({ volumeId: 2 }));

    // Vol 2 sibling Post C MUST be blocked with 409 LEGACY_POST_RECOVERY_PENDING!
    await expect(new env.PermanentDeletionService().deletePost(postC.id)).rejects.toMatchObject({
      status: 409,
      code: 'LEGACY_POST_RECOVERY_PENDING'
    });
    expect(env.repositories.postRepository.findById(postC.id)).toBeDefined();

    // Vol 1 healthy Post A MUST NOT be misattributed or blocked by the Vol 2 volume_id IS NULL row!
    const deletedVol1 = await new env.PermanentDeletionService().deletePost(postA.id);
    expect(deletedVol1?.id).toBe(postA.id);
    expect(env.repositories.postRepository.findById(postA.id)).toBeUndefined();

    // 2. Replace the legacy Post row with a missing-journal kind='work' recovery_pending row on Vol 2 (also volume_id IS NULL).
    env.conn.prepare('DELETE FROM removal_operations WHERE operation_id = ?').run(legacyNullVolOpId);
    const workNullVolOpId = '22222222-2222-4222-8222-222222222222';
    env.conn
      .prepare(
        `INSERT INTO removal_operations (operation_id, kind, target_id, mode, state, volume_id, payload_json, created_at, updated_at)
         VALUES (?, 'work', 99999, 'permanent', 'recovery_pending', NULL, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
      )
      .run(workNullVolOpId, JSON.stringify({ volumeId: 2 }));

    // Deleting Vol 2 Post C MUST fail closed with standardized HTTP 409 (NOT HTTP 500)!
    await expect(new env.PermanentDeletionService().deletePost(postC.id)).rejects.toMatchObject({
      status: 409,
      code: 'LEGACY_POST_RECOVERY_PENDING'
    });
    expect(env.repositories.postRepository.findById(postC.id)).toBeDefined();
  });

  it('blocks same-volume permanent deletion when a committed Post lacks both journal and mediaCleanupCompleted while leaving Vol 2 unblocked', async () => {
    const env = await initTwoVolumeEnv();

    await writeFileEnsuringDir(path.join(env.dirs.GALLERY_ROOT, 'CreatorC1/PostA/01.jpg'), tinyJpegA);
    await writeFileEnsuringDir(path.join(env.dirs.GALLERY_ROOT, 'CreatorC1/PostB/01.jpg'), tinyJpegA);
    await writeFileEnsuringDir(path.join(env.dirs.VOL2_ROOT, 'CreatorC2/PostC/01.jpg'), tinyJpegB);
    expect((await env.scannerService.scanAll('initial'))?.status).toBe('completed');

    const postA = env.conn.prepare("SELECT id FROM posts WHERE source_path = 'CreatorC1/PostA'").get() as { id: number };
    const postB = env.conn.prepare("SELECT id FROM posts WHERE source_path = 'CreatorC1/PostB'").get() as { id: number };
    const postC = env.conn.prepare("SELECT id FROM posts WHERE source_path = 'CreatorC2/PostC'").get() as { id: number };

    let opId = '';
    const crashAfterCommit = new env.PermanentDeletionService({
      afterDatabaseCommit: (journal) => {
        opId = journal.operationId;
        throw new env.SimulatedDeletionInterruptionError();
      }
    });
    await expect(crashAfterCommit.deletePost(postA.id)).rejects.toBeInstanceOf(
      env.SimulatedDeletionInterruptionError
    );

    // Delete the v3 journal before mediaCleanupCompleted is recorded.
    const journalFile = path.join(env.dirs.GALLERY_ROOT, '.foldergram-delete-quarantine', 'journals', `${opId}.json`);
    await fs.unlink(journalFile);

    // Both soft-trash and permanent deletion on Vol 1 sibling MUST block!
    await expect(env.galleryService.trashImageLocked(postB.id)).rejects.toThrow();
    await expect(new env.PermanentDeletionService().deletePost(postB.id)).rejects.toMatchObject({
      status: 409,
      code: 'LEGACY_POST_RECOVERY_PENDING'
    });
    expect(env.repositories.postRepository.findById(postB.id)).toBeDefined();

    // Healthy Vol 2 Post deletion MUST still succeed!
    const deletedVol2 = await new env.PermanentDeletionService().deletePost(postC.id);
    expect(deletedVol2?.id).toBe(postC.id);
  });
});

describe.sequential('§3.3 Window A: Work rollback persists failed before removing markers & journal', () => {
  let root = '';
  let db: DatabaseSync;
  let config: typeof import('../src/config/env.js').appConfig;
  let repo: typeof import('../src/db/repositories.js');
  let Deletion: typeof import('../src/services/permanent-deletion-service.js').PermanentDeletionService;
  let Interrupted: typeof import('../src/services/permanent-deletion-service.js').SimulatedDeletionInterruptionError;
  let WorkRemovalServiceCtor: typeof import('../src/services/work-removal-service.js').WorkRemovalService;
  let service: InstanceType<typeof import('../src/services/work-removal-service.js').WorkRemovalService>;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-sec33a-'));
    for (const [name, value] of Object.entries({
      NODE_ENV: 'test',
      DATA_ROOT: root,
      GALLERY_ROOT: path.join(root, 'gallery'),
      DB_DIR: path.join(root, 'db'),
      THUMBNAILS_DIR: path.join(root, 'thumbnails'),
      PREVIEWS_DIR: path.join(root, 'previews')
    })) {
      vi.stubEnv(name, value);
    }
    for (const dir of ['gallery', 'db', 'thumbnails', 'previews']) {
      await fs.mkdir(path.join(root, dir), { recursive: true });
    }
    vi.resetModules();
    db = new DatabaseSync(path.join(root, 'db', 'fixture.sqlite'));
    db.exec(schemaSql);
    (globalThis as Record<PropertyKey, unknown>)[Symbol.for('foldergram.database.connection')] = db;
    vi.doMock('../src/services/storage-service.js', () => ({
      storageService: { getState: () => ({ libraryAvailable: true, usingInMemoryDatabase: false }) }
    }));
    config = (await import('../src/config/env.js')).appConfig;
    repo = await import('../src/db/repositories.js');
    const perm = await import('../src/services/permanent-deletion-service.js');
    Deletion = perm.PermanentDeletionService;
    Interrupted = perm.SimulatedDeletionInterruptionError;
    WorkRemovalServiceCtor = (await import('../src/services/work-removal-service.js')).WorkRemovalService;
    service = new WorkRemovalServiceCtor();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    db.close();
    (globalThis as Record<PropertyKey, unknown>)[Symbol.for('foldergram.database.connection')] = null;
    vi.doUnmock('../src/services/storage-service.js');
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
  });

  async function seedTrashedWork() {
    const relative = 'Synthetic/AlbumOne';
    const absolute = path.join(config.galleryRoot, relative);
    const imagesMeta = [];
    for (const filename of ['01.jpg', '02.jpg']) {
      const relativePath = `${relative}/${filename}`;
      const absolutePath = path.join(config.galleryRoot, relativePath);
      await writeFileEnsuringDir(absolutePath, `original:${relativePath}`);
      await writeFileEnsuringDir(path.join(config.thumbnailsDir, `${relativePath}.webp`), `thumb:${relativePath}`);
      await writeFileEnsuringDir(path.join(config.previewsDir, `${relativePath}.webp`), `preview:${relativePath}`);
      const stat = await fs.stat(absolutePath);
      imagesMeta.push({ filename, relativePath, absolutePath, stat });
    }
    await writeFileEnsuringDir(path.join(absolute, 'notes.txt'), 'attachment-notes');

    const creatorId = Number(
      db
        .prepare(
          "INSERT INTO archive_catalog_creators(canonical_name,normalized_name,seed_source,seed_source_creator_id) VALUES('Synthetic','synthetic','test','c1')"
        )
        .run().lastInsertRowid
    );
    const owner = repo.folderRepository.upsert({ slug: 'synthetic', name: 'Synthetic', folderPath: 'Synthetic' });
    const localFolderId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_local_creator_folders(gallery_folder_id,creator_id,root_path,relative_path,absolute_path,folder_name,match_status,scanned_at)
           VALUES(?,?,?,'Synthetic',?,'Synthetic','matched',CURRENT_TIMESTAMP)`
        )
        .run(owner.id, creatorId, config.galleryRoot, path.join(config.galleryRoot, 'Synthetic')).lastInsertRowid
    );
    const workId = Number(
      db.prepare("INSERT INTO archive_catalog_works(creator_id,display_title) VALUES(?,'AlbumOne')").run(creatorId)
        .lastInsertRowid
    );
    const folder = repo.folderRepository.upsert({
      slug: 'album-one',
      name: 'AlbumOne',
      folderPath: relative,
      role: 'carousel_source',
      carouselOwnerFolderId: owner.id
    });
    const images = imagesMeta.map(({ filename, relativePath, absolutePath, stat }) =>
      repo.imageRepository.upsert({
        folderId: folder.id,
        filename,
        extension: '.jpg',
        relativePath,
        absolutePath,
        fileSize: stat.size,
        width: 10,
        height: 10,
        mediaType: 'image',
        mimeType: 'image/jpeg',
        durationMs: null,
        fingerprint: relativePath,
        mtimeMs: stat.mtimeMs,
        firstSeenAt: new Date().toISOString(),
        sortTimestamp: 1,
        takenAt: 1,
        takenAtSource: 'mtime',
        exifJson: null,
        thumbnailPath: `${relativePath}.webp`,
        previewPath: `${relativePath}.webp`
      })
    );
    const post = repo.postRepository.upsertPostWithItems(
      {
        folderId: owner.id,
        sourcePath: relative,
        postType: 'carousel',
        sortTimestamp: 1,
        takenAt: 1,
        takenAtSource: 'mtime',
        isDeleted: 0,
        isTrashed: 0
      },
      images.map((img, i) => ({ imageId: img.id, position: i + 1 }))
    );
    const localId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_local_works(local_creator_folder_id,work_id,post_id,relative_path,absolute_path,folder_name,image_count,total_bytes,match_status,scanned_at,identity_policy)
           VALUES(?,?,?,?,?,?,2,32,'matched',CURRENT_TIMESTAMP,'manual')`
        )
        .run(localFolderId, workId, post.id, 'AlbumOne', absolute, 'AlbumOne').lastInsertRowid
    );
    db.prepare('UPDATE archive_catalog_works SET primary_local_work_id=? WHERE id=?').run(localId, workId);

    const trashPreview = await service.preview(workId, 'trash');
    expect(trashPreview.canExecute).toBe(true);
    await service.execute(workId, trashPreview.previewToken);

    const journalsDir = path.join(config.galleryRoot, '.foldergram-delete-quarantine', 'journals');
    return { workId, absolute, imagesMeta, journalsDir };
  }

  async function enterOccupiedRecoveryPending(workId: number, firstOriginalPath: string) {
    const interrupting = new WorkRemovalServiceCtor(
      undefined,
      new Deletion({
        afterQuarantine: () => {
          throw new Interrupted();
        }
      })
    );
    const p = await interrupting.preview(workId, 'permanent');
    await expect(interrupting.execute(workId, p.previewToken)).rejects.toBeInstanceOf(Interrupted);
    // Occupy original path so first rollback recovery hits conflict -> stays recovery_pending.
    await writeFileEnsuringDir(firstOriginalPath, 'blocking-occupant');
    await new Deletion().recoverPendingDeletions();
    expect(service.status(p.previewToken)).toMatchObject({ state: 'recovery_pending', recoveryPending: true });
    // Release the occupant so next recovery can restore the quarantined files!
    await fs.unlink(firstOriginalPath);
    return p.previewToken;
  }

  it.each(['abort', 'ignore'] as const)(
    'keeps journal and move markers intact when persisting failed state suffers SQLite %s during Work rollback recovery',
    async (faultMode) => {
      const f = await seedTrashedWork();
      const firstOriginal = f.imagesMeta[0]!.absolutePath;
      const opId = await enterOccupiedRecoveryPending(f.workId, firstOriginal);
      const journalFile = path.join(f.journalsDir, `${opId}.json`);
      const listMarkers = async () =>
        (await fs.readdir(f.journalsDir)).filter((name) => name.startsWith(`${opId}.`) && name.endsWith('.moved'));

      expect(fsSync.existsSync(journalFile)).toBe(true);
      const initialMarkerCount = (await listMarkers()).length;
      expect(initialMarkerCount).toBeGreaterThan(0);

      // Inject SQLite trigger rejecting transition to 'failed' for this Work operation!
      db.exec(`CREATE TEMP TRIGGER fail_work_rollback BEFORE UPDATE OF state ON removal_operations
        WHEN OLD.operation_id = '${opId}' AND OLD.kind = 'work' AND NEW.state = 'failed'
        BEGIN
          ${faultMode === 'abort' ? "SELECT RAISE(ABORT, 'synthetic work failed write abort');" : 'SELECT RAISE(IGNORE);'}
        END;`);

      // Recovery restores files, fails to persist 'failed' -> MUST retain journal AND move markers!
      await new Deletion().recoverPendingDeletions();

      expect(service.status(opId)).toMatchObject({ state: 'recovery_pending', recoveryPending: true });
      expect(fsSync.existsSync(journalFile)).toBe(true);
      expect((await listMarkers()).length).toBe(initialMarkerCount);
      expect(await fs.readFile(firstOriginal, 'utf8')).toBe(`original:${f.imagesMeta[0]!.relativePath}`);
      expect(service.listTrash().pendingOperations).toHaveLength(1);

      // Also retry() while trigger is still active -> still retains journal & stays recovery_pending!
      const retryBlocked = await service.retry(opId);
      expect(retryBlocked).toMatchObject({ state: 'recovery_pending', recoveryPending: true });
      expect(fsSync.existsSync(journalFile)).toBe(true);

      // Drop trigger -> retry/recovery converges cleanly to 'failed' and removes journal & markers!
      db.exec('DROP TRIGGER fail_work_rollback');
      const retryDone = await service.retry(opId);
      expect(retryDone).toMatchObject({ state: 'failed', recoveryPending: false });
      expect(fsSync.existsSync(journalFile)).toBe(false);
      expect(await listMarkers()).toEqual([]);
      expect(service.listTrash().pendingOperations).toEqual([]);
      expect(await fs.readFile(firstOriginal, 'utf8')).toBe(`original:${f.imagesMeta[0]!.relativePath}`);
      expect(await fs.readFile(path.join(f.absolute, 'notes.txt'), 'utf8')).toBe('attachment-notes');
      expect((await service.preview(f.workId, 'permanent')).canExecute).toBe(true);
    }
  );

  it('converges across two consecutive crashes after DB already persisted failed while residual journal and markers exist', async () => {
    const f = await seedTrashedWork();
    const firstOriginal = f.imagesMeta[0]!.absolutePath;
    const opId = await enterOccupiedRecoveryPending(f.workId, firstOriginal);
    const journalFile = path.join(f.journalsDir, `${opId}.json`);
    const readState = () =>
      (db.prepare('SELECT state FROM removal_operations WHERE operation_id=?').get(opId) as { state: string }).state;

    // Crash #1: Process crashes right when unlinking the journal JSON AFTER DB has already committed state='failed'!
    const realUnlink = fsSync.unlinkSync;
    const crash1 = new Interrupted('crash-1-after-failed-db-write');
    let sawFailedBeforeJournalUnlink = false;
    const spy1 = vi.spyOn(fsSync, 'unlinkSync').mockImplementation((target) => {
      if (String(target) === journalFile) {
        sawFailedBeforeJournalUnlink = readState() === 'failed';
        throw crash1;
      }
      return realUnlink(target);
    });
    await expect(new Deletion().recoverPendingDeletions()).rejects.toBe(crash1);
    spy1.mockRestore();

    expect(sawFailedBeforeJournalUnlink).toBe(true);
    expect(readState()).toBe('failed');
    expect(fsSync.existsSync(journalFile)).toBe(true);
    expect(await fs.readFile(firstOriginal, 'utf8')).toBe(`original:${f.imagesMeta[0]!.relativePath}`);

    // Crash #2 (second consecutive restart): non-interruption I/O error during residual journal unlink
    // MUST NOT demote DB 'failed' back to 'recovery_pending' and MUST keep journal intact!
    const spy2 = vi.spyOn(fsSync, 'unlinkSync').mockImplementation((target) => {
      if (String(target) === journalFile) {
        throw new Error('synthetic EBUSY on residual journal');
      }
      return realUnlink(target);
    });
    await new Deletion().recoverPendingDeletions();
    spy2.mockRestore();

    expect(readState()).toBe('failed');
    expect(fsSync.existsSync(journalFile)).toBe(true);

    // Restart #3: clean restart sees DB already 'failed', verifies restored files & empty quarantine, and removes residual journal!
    await new Deletion().recoverPendingDeletions();
    expect(readState()).toBe('failed');
    expect(fsSync.existsSync(journalFile)).toBe(false);
    const remainingArtifacts = (await fs.readdir(f.journalsDir)).filter((name) => name.startsWith(`${opId}.`));
    expect(remainingArtifacts).toEqual([]);
    expect(await fs.readFile(firstOriginal, 'utf8')).toBe(`original:${f.imagesMeta[0]!.relativePath}`);

    // Idempotent second clean pass.
    await new Deletion().recoverPendingDeletions();
    expect(readState()).toBe('failed');
    expect((await service.preview(f.workId, 'permanent')).canExecute).toBe(true);
  });

  it('[PR53-P2-3] cleans up residual Window A failed journal even if a derivative or file changed after state=failed committed', async () => {
    const f = await seedTrashedWork();
    const firstOriginal = f.imagesMeta[0]!.absolutePath;
    const opId = await enterOccupiedRecoveryPending(f.workId, firstOriginal);
    const journalFile = path.join(f.journalsDir, `${opId}.json`);
    const readState = () =>
      (db.prepare('SELECT state FROM removal_operations WHERE operation_id = ?').get(opId) as { state: string } | undefined)?.state;

    // Let confirmWorkRollback commit state='failed', then crash BEFORE journal unlink.
    const realUnlink = fsSync.unlinkSync;
    const spy = vi.spyOn(fsSync, 'unlinkSync').mockImplementation((target) => {
      if (String(target) === journalFile) {
        throw new Error('synthetic crash after state=failed commit');
      }
      return realUnlink(target);
    });
    await new Deletion().recoverPendingDeletions();
    spy.mockRestore();

    expect(readState()).toBe('failed');
    expect(fsSync.existsSync(journalFile)).toBe(true);

    // Mutate regeneratable thumbnail AND original file AFTER state='failed' was already committed and quarantine is empty!
    const thumbAbs = path.join(config.thumbnailsDir, `${f.imagesMeta[0]!.relativePath}.webp`);
    await fs.writeFile(thumbAbs, 'regenerated-thumbnail-after-failed-commit');
    await fs.writeFile(firstOriginal, 'user-edited-original-after-failed-commit');

    // Next restart MUST verify empty quarantine and unlink the residual journal cleanly instead of wedging forever!
    await new Deletion().recoverPendingDeletions();
    expect(readState()).toBe('failed');
    expect(fsSync.existsSync(journalFile)).toBe(false);
    const remainingArtifacts = (await fs.readdir(f.journalsDir)).filter((name) => name.startsWith(`${opId}.`));
    expect(remainingArtifacts).toEqual([]);
  });
});

describe.sequential('§3.3 Window B: Post post-commit mediaCleanupCompleted persistence before removing v3 journal', () => {
  async function createCommittedPostWithJournal() {
    const f = await createLegacyPostFixture({ managed: false, members: 2 });
    onTestFinished(f.dispose);
    const { completeStorageVolumeBootstrap } = await import('../src/db/storage-volume-bootstrap.js');
    const { volumeRegistryService } = await import('../src/services/volume-registry-service.js');
    const { maintenanceOperationLock } = await import('../src/services/maintenance-operation-lock.js');
    const { runWithAdmissionBarrier } = await import('../src/services/local-admission-lock.js');
    const { PermanentDeletionService, SimulatedDeletionInterruptionError } = await import(
      '../src/services/permanent-deletion-service.js'
    );

    const { volumeId } = completeStorageVolumeBootstrap(f.db, f.config.galleryRoot)!;
    volumeRegistryService.invalidateCache(f.db);

    let opId = '';
    const svc = new PermanentDeletionService({
      afterDatabaseCommit: (journal) => {
        opId = journal.operationId;
        throw new SimulatedDeletionInterruptionError();
      }
    });
    await expect(svc.deletePost(f.post.id)).rejects.toBeInstanceOf(SimulatedDeletionInterruptionError);

    const journalsDir = path.join(f.config.galleryRoot, '.foldergram-delete-quarantine', 'journals');
    const journalFile = path.join(journalsDir, `${opId}.json`);
    expect(fsSync.existsSync(journalFile)).toBe(true);
    expect(f.repo.postRepository.findById(f.post.id)).toBeUndefined();

    const recover = () =>
      maintenanceOperationLock.runExclusive(() =>
        runWithAdmissionBarrier(f.db, () =>
          new PermanentDeletionService().recoverPendingDeletionsForVolumeWhileLocked(volumeId)
        )
      );
    const readOp = () =>
      f.db
        .prepare('SELECT state, payload_json FROM removal_operations WHERE operation_id = ?')
        .get(opId) as { state: string; payload_json: string };

    return { f, volumeId, opId, journalsDir, journalFile, recover, readOp };
  }

  it.each(['abort', 'ignore'] as const)(
    'retains v3 journal when markPostRemovalMediaCleanupCompleted suffers SQLite %s and never resurrects committed originals',
    async (faultMode) => {
      const { f, opId, journalFile, recover, readOp } = await createCommittedPostWithJournal();

      f.db.exec(`CREATE TEMP TRIGGER fail_post_cleanup_receipt BEFORE UPDATE OF payload_json ON removal_operations
        WHEN OLD.operation_id = '${opId}' AND OLD.kind = 'post'
          AND json_extract(NEW.payload_json, '$.mediaCleanupCompleted') = 1
        BEGIN
          ${faultMode === 'abort' ? "SELECT RAISE(ABORT, 'synthetic cleanup receipt abort');" : 'SELECT RAISE(IGNORE);'}
        END;`);

      // First recovery pass cleans quarantine, fails saving mediaCleanupCompleted -> MUST KEEP v3 journal!
      const report1 = await recover();
      expect(report1).toMatchObject({ hasUnresolvedFailures: true, unresolvedOperationIds: [opId] });
      expect(fsSync.existsSync(journalFile)).toBe(true);
      const opAfterFail = readOp();
      expect(['committed', 'cleanup_pending']).toContain(opAfterFail.state);
      expect(JSON.parse(opAfterFail.payload_json).mediaCleanupCompleted).not.toBe(true);
      // Committed originals MUST NEVER be restored!
      for (const file of f.files) {
        expect(fsSync.existsSync(file)).toBe(false);
      }
      expect(f.repo.postRepository.findById(f.post.id)).toBeUndefined();

      // Drop trigger -> retry/recovery finishes cleanly and removes v3 journal without ever resurrecting originals!
      f.db.exec('DROP TRIGGER fail_post_cleanup_receipt');
      const report2 = await recover();
      expect(report2).toMatchObject({ hasUnresolvedFailures: false, unresolvedOperationIds: [] });
      const opAfterSuccess = readOp();
      expect(opAfterSuccess.state).toBe('completed');
      expect(JSON.parse(opAfterSuccess.payload_json).mediaCleanupCompleted).toBe(true);
      expect(fsSync.existsSync(journalFile)).toBe(false);
      for (const file of f.files) {
        expect(fsSync.existsSync(file)).toBe(false);
      }
      expect(f.repo.postRepository.findById(f.post.id)).toBeUndefined();
    }
  );

  it.each(['abort', 'ignore'] as const)(
    'converges via missing-journal compensation when completed status write suffers SQLite %s after cleanup flag persisted',
    async (faultMode) => {
      const { f, opId, journalFile, recover, readOp } = await createCommittedPostWithJournal();

      // Place a brand-new unrelated file at the old original location AFTER commit to verify it is NEVER overwritten/resurrected!
      const newUserFile = f.files[0]!;
      await writeFileEnsuringDir(newUserFile, 'brand-new-file-after-commit');

      f.db.exec(`CREATE TEMP TRIGGER fail_post_completed BEFORE UPDATE OF state ON removal_operations
        WHEN OLD.operation_id = '${opId}' AND OLD.kind = 'post' AND NEW.state = 'completed'
        BEGIN
          ${faultMode === 'abort' ? "SELECT RAISE(ABORT, 'synthetic completed abort');" : 'SELECT RAISE(IGNORE);'}
        END;`);

      // Pass 1: cleanup completes, mediaCleanupCompleted=true persists, journal unlinked, then state='completed' fails.
      const report1 = await recover();
      expect(report1).toMatchObject({ hasUnresolvedFailures: true, unresolvedOperationIds: [opId] });
      const opAfterPass1 = readOp();
      expect(['committed', 'cleanup_pending']).toContain(opAfterPass1.state);
      expect(JSON.parse(opAfterPass1.payload_json).mediaCleanupCompleted).toBe(true);
      expect(fsSync.existsSync(journalFile)).toBe(false);
      expect(await fs.readFile(newUserFile, 'utf8')).toBe('brand-new-file-after-commit');

      // Pass 2 while trigger is STILL active: missing-journal compensation stays unresolved (does NOT falsely report success).
      const report2 = await recover();
      expect(report2).toMatchObject({ hasUnresolvedFailures: true, unresolvedOperationIds: [opId] });
      expect(['committed', 'cleanup_pending']).toContain(readOp().state);

      // Pass 3 after dropping trigger: missing-journal compensation succeeds cleanly -> state='completed', new file untouched!
      f.db.exec('DROP TRIGGER fail_post_completed');
      const report3 = await recover();
      expect(report3).toMatchObject({ hasUnresolvedFailures: false, unresolvedOperationIds: [] });
      expect(readOp().state).toBe('completed');
      expect(await fs.readFile(newUserFile, 'utf8')).toBe('brand-new-file-after-commit');
      for (const file of f.files.slice(1)) {
        expect(fsSync.existsSync(file)).toBe(false);
      }
      expect(f.repo.postRepository.findById(f.post.id)).toBeUndefined();
    }
  );

  it('retains v3 journal on live deletePost when markPostRemovalMediaCleanupCompleted fails with SQLite abort, then converges cleanly on retry', async () => {
    const f = await createLegacyPostFixture({ managed: false, members: 2 });
    onTestFinished(f.dispose);
    const { completeStorageVolumeBootstrap } = await import('../src/db/storage-volume-bootstrap.js');
    const { volumeRegistryService } = await import('../src/services/volume-registry-service.js');
    const { PermanentDeletionService } = await import('../src/services/permanent-deletion-service.js');
    completeStorageVolumeBootstrap(f.db, f.config.galleryRoot);
    volumeRegistryService.invalidateCache(f.db);

    f.db.exec(`CREATE TEMP TRIGGER fail_live_cleanup_receipt BEFORE UPDATE OF payload_json ON removal_operations
      WHEN OLD.kind = 'post' AND json_extract(NEW.payload_json, '$.mediaCleanupCompleted') = 1
      BEGIN SELECT RAISE(ABORT, 'synthetic live cleanup receipt abort'); END;`);

    let opId = '';
    const svc = new PermanentDeletionService({
      afterDatabaseCommit: (journal) => {
        opId = journal.operationId;
      }
    });
    const deleted = await svc.deletePost(f.post.id);
    expect(deleted?.id).toBe(f.post.id);

    const journalFile = path.join(f.config.galleryRoot, '.foldergram-delete-quarantine', 'journals', `${opId}.json`);
    expect(fsSync.existsSync(journalFile)).toBe(true);
    const opBefore = f.db
      .prepare('SELECT state, payload_json FROM removal_operations WHERE operation_id = ?')
      .get(opId) as { state: string; payload_json: string };
    expect(['committed', 'cleanup_pending']).toContain(opBefore.state);
    expect(JSON.parse(opBefore.payload_json).mediaCleanupCompleted).not.toBe(true);
    for (const file of f.files) {
      expect(fsSync.existsSync(file)).toBe(false);
    }

    f.db.exec('DROP TRIGGER fail_live_cleanup_receipt');
    await new PermanentDeletionService().recoverPendingDeletions();
    const opAfter = f.db
      .prepare('SELECT state, payload_json FROM removal_operations WHERE operation_id = ?')
      .get(opId) as { state: string; payload_json: string };
    expect(opAfter.state).toBe('completed');
    expect(JSON.parse(opAfter.payload_json).mediaCleanupCompleted).toBe(true);
    expect(fsSync.existsSync(journalFile)).toBe(false);
    for (const file of f.files) {
      expect(fsSync.existsSync(file)).toBe(false);
    }
  });
});

describe.sequential('§3.4 Safe Subset: Work permanent-deletion preview snapshot drift summary', () => {
  let root = '';
  let db: DatabaseSync;
  let config: typeof import('../src/config/env.js').appConfig;
  let repo: typeof import('../src/db/repositories.js');
  let service: InstanceType<typeof import('../src/services/work-removal-service.js').WorkRemovalService>;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-sec34-'));
    for (const [name, value] of Object.entries({
      NODE_ENV: 'test',
      DATA_ROOT: root,
      GALLERY_ROOT: path.join(root, 'gallery'),
      DB_DIR: path.join(root, 'db'),
      THUMBNAILS_DIR: path.join(root, 'thumbnails'),
      PREVIEWS_DIR: path.join(root, 'previews')
    })) {
      vi.stubEnv(name, value);
    }
    for (const dir of ['gallery', 'db', 'thumbnails', 'previews']) {
      await fs.mkdir(path.join(root, dir), { recursive: true });
    }
    vi.resetModules();
    db = new DatabaseSync(path.join(root, 'db', 'fixture.sqlite'));
    db.exec(schemaSql);
    (globalThis as Record<PropertyKey, unknown>)[Symbol.for('foldergram.database.connection')] = db;
    vi.doMock('../src/services/storage-service.js', () => ({
      storageService: { getState: () => ({ libraryAvailable: true, usingInMemoryDatabase: false }) }
    }));
    config = (await import('../src/config/env.js')).appConfig;
    repo = await import('../src/db/repositories.js');
    service = new (await import('../src/services/work-removal-service.js')).WorkRemovalService();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    db.close();
    (globalThis as Record<PropertyKey, unknown>)[Symbol.for('foldergram.database.connection')] = null;
    vi.doUnmock('../src/services/storage-service.js');
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
  });

  async function seedTrashedWork() {
    const copies = [];
    const creatorId = Number(
      db
        .prepare(
          "INSERT INTO archive_catalog_creators(canonical_name,normalized_name,seed_source,seed_source_creator_id) VALUES('Synthetic','synthetic','test','creator')"
        )
        .run().lastInsertRowid
    );
    const owner = repo.folderRepository.upsert({ slug: 'synthetic', name: 'Synthetic', folderPath: 'Synthetic' });
    const localFolderId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_local_creator_folders(gallery_folder_id,creator_id,root_path,relative_path,absolute_path,folder_name,match_status,scanned_at)
           VALUES(?,?,?,'Synthetic',?,'Synthetic','matched',CURRENT_TIMESTAMP)`
        )
        .run(owner.id, creatorId, config.galleryRoot, path.join(config.galleryRoot, 'Synthetic')).lastInsertRowid
    );
    const workId = Number(
      db.prepare("INSERT INTO archive_catalog_works(creator_id,display_title) VALUES(?,'Drift Album')").run(creatorId)
        .lastInsertRowid
    );

    for (const name of ['Copy One', 'Copy Two']) {
      const relative = `Synthetic/${name}`;
      const absolute = path.join(config.galleryRoot, relative);
      const folder = repo.folderRepository.upsert({
        slug: name.toLowerCase().replaceAll(' ', '-'),
        name,
        folderPath: relative,
        role: 'carousel_source',
        carouselOwnerFolderId: owner.id
      });
      const images = [];
      for (const filename of ['01.jpg', '02.jpg']) {
        const relativePath = `${relative}/${filename}`;
        const absolutePath = path.join(config.galleryRoot, relativePath);
        await writeFileEnsuringDir(absolutePath, `orig:${relativePath}`);
        await writeFileEnsuringDir(path.join(config.thumbnailsDir, `${relativePath}.webp`), `thumb:${relativePath}`);
        await writeFileEnsuringDir(path.join(config.previewsDir, `${relativePath}.webp`), `preview:${relativePath}`);
        const stat = await fs.stat(absolutePath);
        images.push(
          repo.imageRepository.upsert({
            folderId: folder.id,
            filename,
            extension: '.jpg',
            relativePath,
            absolutePath,
            fileSize: stat.size,
            width: 10,
            height: 10,
            mediaType: 'image',
            mimeType: 'image/jpeg',
            durationMs: null,
            fingerprint: relativePath,
            mtimeMs: stat.mtimeMs,
            firstSeenAt: new Date().toISOString(),
            sortTimestamp: 1,
            takenAt: 1,
            takenAtSource: 'mtime',
            exifJson: null,
            thumbnailPath: `${relativePath}.webp`,
            previewPath: `${relativePath}.webp`
          })
        );
      }
      await writeFileEnsuringDir(path.join(absolute, 'notes.txt'), 'private attachment');
      const post = repo.postRepository.upsertPostWithItems(
        {
          folderId: owner.id,
          sourcePath: relative,
          postType: 'carousel',
          sortTimestamp: 1,
          takenAt: 1,
          takenAtSource: 'mtime',
          isDeleted: 0,
          isTrashed: 0
        },
        images.map((img, i) => ({ imageId: img.id, position: i + 1 }))
      );
      const localId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_local_works(local_creator_folder_id,work_id,post_id,relative_path,absolute_path,folder_name,image_count,total_bytes,match_status,scanned_at,identity_policy)
             VALUES(?,?,?,?,?,?,2,32,'matched',CURRENT_TIMESTAMP,'manual')`
          )
          .run(localFolderId, workId, post.id, name, absolute, name).lastInsertRowid
      );
      copies.push({ localId, post, images, absolute, relative });
    }
    db.prepare('UPDATE archive_catalog_works SET primary_local_work_id=? WHERE id=?').run(copies[0]!.localId, workId);

    const trashPreview = await service.preview(workId, 'trash');
    expect(trashPreview.canExecute).toBe(true);
    await service.execute(workId, trashPreview.previewToken);

    return { workId, copies, trashOperationId: trashPreview.previewToken };
  }

  it('reports zero drift when no gallery originals or attachments changed since initial trash', async () => {
    const f = await seedTrashedWork();
    const preview = await service.preview(f.workId, 'permanent');
    expect(preview.canExecute).toBe(true);
    expect(preview.blockers).toEqual([]);
    expect(preview.warnings).toEqual([]);
    expect(preview.snapshotDrift).toEqual({
      hasChanges: false,
      baselineAvailable: true,
      addedFiles: [],
      missingFiles: [],
      modifiedFiles: []
    });
  });

  it('detects added, missing, and replaced/mtime-modified gallery files in permanent-deletion preview without narrowing permissions', async () => {
    const f = await seedTrashedWork();

    // 1. Add a new file in Copy One
    await writeFileEnsuringDir(path.join(f.copies[0]!.absolute, 'added-extra.txt'), 'brand new attachment');
    // 2. Remove an attachment and an original in Copy Two
    await fs.unlink(path.join(f.copies[1]!.absolute, 'notes.txt'));
    await fs.unlink(path.join(f.copies[1]!.absolute, '02.jpg'));
    // 3. Replace an original with different size in Copy One
    await fs.writeFile(path.join(f.copies[0]!.absolute, '01.jpg'), 'replaced-with-larger-payload-bytes');
    // 4. Change mtime ONLY (same size) on Copy One 02.jpg
    const mtimeTarget = path.join(f.copies[0]!.absolute, '02.jpg');
    const oldStat = await fs.stat(mtimeTarget);
    const futureTime = new Date(oldStat.mtimeMs + 60_000);
    await fs.utimes(mtimeTarget, futureTime, futureTime);

    const preview = await service.preview(f.workId, 'permanent');
    // Safe subset: MUST NOT unilaterally block or narrow existing deletion permissions!
    expect(preview.canExecute).toBe(true);
    expect(preview.blockers).toEqual([]);
    expect(preview.snapshotDrift).toBeDefined();
    expect(preview.snapshotDrift?.hasChanges).toBe(true);
    expect(preview.snapshotDrift?.baselineAvailable).toBe(true);
    expect(preview.snapshotDrift?.addedFiles.map((item) => item.relativePath)).toEqual([
      'Synthetic/Copy One/added-extra.txt'
    ]);
    expect(preview.snapshotDrift?.missingFiles.map((item) => item.relativePath)).toEqual([
      'Synthetic/Copy Two/02.jpg',
      'Synthetic/Copy Two/notes.txt'
    ]);
    expect(preview.snapshotDrift?.modifiedFiles.map((item) => item.relativePath)).toEqual([
      'Synthetic/Copy One/01.jpg',
      'Synthetic/Copy One/02.jpg'
    ]);
    expect(preview.warnings.length).toBeGreaterThan(0);
    const combinedWarning = preview.warnings.join(' ');
    expect(combinedWarning).toContain('新增 1');
    expect(combinedWarning).toContain('缺失 2');
    expect(combinedWarning).toContain('变更 2');
    expect(combinedWarning).not.toContain(root);

    // Also verify HTTP preview route exposes additive snapshotDrift & warnings cleanly.
    const app = (await import('../src/app.js')).createApp();
    const res = await requestTestApp(
      app,
      'POST',
      `/api/works/${f.workId}/removal-preview`,
      { 'x-foldergram-intent': '1' },
      { mode: 'permanent' }
    );
    expect(res.status).toBe(200);
    expect(res.body.canExecute).toBe(true);
    expect(res.body.snapshotDrift?.hasChanges).toBe(true);
    expect(res.body.warnings?.length).toBeGreaterThan(0);
  });

  it('does NOT trigger original-file drift warnings when only regeneratable thumbnails or previews change', async () => {
    const f = await seedTrashedWork();
    const img0 = f.copies[0]!.images[0]!;
    const img1 = f.copies[0]!.images[1]!;

    // Mutate thumbnail, delete preview, and rewrite another thumbnail!
    await fs.writeFile(path.join(config.thumbnailsDir, img0.thumbnail_path), 'regenerated-thumbnail-v2-longer');
    await fs.unlink(path.join(config.previewsDir, img0.preview_path));
    await fs.writeFile(path.join(config.thumbnailsDir, img1.thumbnail_path), 'regen-2');

    const preview = await service.preview(f.workId, 'permanent');
    expect(preview.canExecute).toBe(true);
    expect(preview.blockers).toEqual([]);
    expect(preview.warnings).toEqual([]);
    expect(preview.snapshotDrift).toEqual({
      hasChanges: false,
      baselineAvailable: true,
      addedFiles: [],
      missingFiles: [],
      modifiedFiles: []
    });
  });

  it('falls back to trash operation payload_json when work_removals.snapshot_json lacks files, and handles missing baselines gracefully', async () => {
    const f = await seedTrashedWork();
    await writeFileEnsuringDir(path.join(f.copies[0]!.absolute, 'from-op-payload.txt'), 'drift-check');

    // Clear work_removals.snapshot_json while keeping removal_operations.payload_json intact.
    db.prepare("UPDATE work_removals SET snapshot_json = '{}' WHERE work_id = ?").run(f.workId);
    const previewFromOp = await service.preview(f.workId, 'permanent');
    expect(previewFromOp.snapshotDrift?.baselineAvailable).toBe(true);
    expect(previewFromOp.snapshotDrift?.hasChanges).toBe(true);
    expect(previewFromOp.snapshotDrift?.addedFiles.map((item) => item.relativePath)).toEqual([
      'Synthetic/Copy One/from-op-payload.txt'
    ]);

    // Now clear BOTH snapshot_json and trash operation payload_json -> graceful degrade, no throw!
    db.prepare("UPDATE removal_operations SET payload_json = '{}' WHERE operation_id = ?").run(f.trashOperationId);
    const previewNoBaseline = await service.preview(f.workId, 'permanent');
    expect(previewNoBaseline.canExecute).toBe(true);
    expect(previewNoBaseline.requiresExpandedScopeConfirmation).toBe(false);
    expect(previewNoBaseline.warnings).toEqual([]);
    expect(previewNoBaseline.snapshotDrift).toEqual({
      hasChanges: false,
      baselineAvailable: false,
      addedFiles: [],
      missingFiles: [],
      modifiedFiles: []
    });
  });

  it('enforces §3.4 Option 3 graded confirmation gate on added gallery files via service and HTTP route', async () => {
    const app = (await import('../src/app.js')).createApp();
    const fAdded = await seedTrashedWork();
    const addedFilePath = path.join(fAdded.copies[0]!.absolute, 'unexpected-post-trash.txt');
    await writeFileEnsuringDir(addedFilePath, 'newly-dropped-after-trash');

    const addedPreviewRes = await requestTestApp(
      app,
      'POST',
      `/api/works/${fAdded.workId}/removal-preview`,
      { 'x-foldergram-intent': '1' },
      { mode: 'permanent' }
    );
    expect(addedPreviewRes.status).toBe(200);
    expect(addedPreviewRes.body.canExecute).toBe(true);
    expect(addedPreviewRes.body.requiresExpandedScopeConfirmation).toBe(true);

    // Executing without confirmExpandedScope -> rejected 409 EXPANDED_SCOPE_CONFIRMATION_REQUIRED, zero files removed.
    const rejectedNoFlag = await requestTestApp(
      app,
      'POST',
      `/api/works/${fAdded.workId}/removal`,
      { 'x-foldergram-intent': '1' },
      { previewToken: addedPreviewRes.body.previewToken }
    );
    expect(rejectedNoFlag.status).toBe(409);
    expect(rejectedNoFlag.body.code).toBe('EXPANDED_SCOPE_CONFIRMATION_REQUIRED');
    expect(await fs.readFile(addedFilePath, 'utf8')).toBe('newly-dropped-after-trash');
    expect(
      (db.prepare('SELECT state FROM removal_operations WHERE operation_id = ?').get(addedPreviewRes.body.previewToken) as { state: string }).state
    ).toBe('previewed');

    // Non-boolean confirmExpandedScope -> rejected 400 INVALID_REMOVAL_REQUEST.
    const rejectedBadType = await requestTestApp(
      app,
      'POST',
      `/api/works/${fAdded.workId}/removal`,
      { 'x-foldergram-intent': '1' },
      { previewToken: addedPreviewRes.body.previewToken, confirmExpandedScope: 'yes' }
    );
    expect(rejectedBadType.status).toBe(400);

    // Executing with explicit confirmExpandedScope: true -> succeeds cleanly.
    const confirmedAddedRes = await requestTestApp(
      app,
      'POST',
      `/api/works/${fAdded.workId}/removal`,
      { 'x-foldergram-intent': '1' },
      { previewToken: addedPreviewRes.body.previewToken, confirmExpandedScope: true }
    );
    expect(confirmedAddedRes.status).toBe(200);
    expect(confirmedAddedRes.body.state).toBe('completed');
    expect(confirmedAddedRes.body.filesRemoved).toBe(true);
    await expect(fs.stat(addedFilePath)).rejects.toThrow();
  });

  it('enforces §3.4 Option 3 graded confirmation gate on modified/replaced gallery files', async () => {
    const fMod = await seedTrashedWork();
    const modTarget = path.join(fMod.copies[0]!.absolute, '01.jpg');
    await fs.writeFile(modTarget, 'replaced-different-content-payload');
    const modPreview = await service.preview(fMod.workId, 'permanent');
    expect(modPreview.requiresExpandedScopeConfirmation).toBe(true);
    await expect(service.execute(fMod.workId, modPreview.previewToken)).rejects.toMatchObject({
      status: 409,
      code: 'EXPANDED_SCOPE_CONFIRMATION_REQUIRED'
    });
    const modDone = await service.execute(fMod.workId, modPreview.previewToken, { confirmExpandedScope: true });
    expect(modDone.state).toBe('completed');
    expect(modDone.filesRemoved).toBe(true);
  });

  it('keeps §3.4 Option 3 zero-friction when only files went missing or regeneratable derivatives changed', async () => {
    const fMissing = await seedTrashedWork();
    await fs.unlink(path.join(fMissing.copies[1]!.absolute, 'notes.txt'));
    await fs.writeFile(
      path.join(config.thumbnailsDir, fMissing.copies[0]!.images[0]!.thumbnail_path),
      'regenerated-thumb-bytes'
    );
    const missingPreview = await service.preview(fMissing.workId, 'permanent');
    expect(missingPreview.snapshotDrift?.missingFiles).toHaveLength(1);
    expect(missingPreview.snapshotDrift?.addedFiles).toEqual([]);
    expect(missingPreview.snapshotDrift?.modifiedFiles).toEqual([]);
    expect(missingPreview.warnings.length).toBeGreaterThan(0);
    expect(missingPreview.requiresExpandedScopeConfirmation).toBe(false);
    const missingDone = await service.execute(fMissing.workId, missingPreview.previewToken);
    expect(missingDone.state).toBe('completed');
    expect(missingDone.filesRemoved).toBe(true);
  });

  it('falls back to trash operation payload_json when work_removals.snapshot_json contains a corrupted non-empty files array', async () => {
    const f = await seedTrashedWork();
    await writeFileEnsuringDir(path.join(f.copies[0]!.absolute, 'corrupt-fallback-added.txt'), 'x');
    db.prepare("UPDATE work_removals SET snapshot_json = ? WHERE work_id = ?").run(
      JSON.stringify({ files: [{ invalid: true }] }),
      f.workId
    );
    const preview = await service.preview(f.workId, 'permanent');
    expect(preview.snapshotDrift?.baselineAvailable).toBe(true);
    expect(preview.snapshotDrift?.addedFiles.map((item) => item.relativePath)).toEqual([
      'Synthetic/Copy One/corrupt-fallback-added.txt'
    ]);
    expect(preview.requiresExpandedScopeConfirmation).toBe(true);
  });
});
