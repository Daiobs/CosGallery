import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { schemaSql } from '../src/db/schema.js';

async function writeFileEnsuringDir(filePath: string, contents: Buffer | string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, contents);
}
describe.sequential(
  '§9 Row 4: Work preview -> quarantine -> external Post in A/📷/ -> occupant conflict (recovery_pending) -> occupant removed -> Window A DB fault -> second restart converges cleanly',
  () => {
    let root = '';
    let db: DatabaseSync;
    let config: typeof import('../src/config/env.js').appConfig;
    let repo: typeof import('../src/db/repositories.js');
    let Deletion: typeof import('../src/services/permanent-deletion-service.js').PermanentDeletionService;
    let WorkRemovalServiceCtor: typeof import('../src/services/work-removal-service.js').WorkRemovalService;
    let service: InstanceType<typeof import('../src/services/work-removal-service.js').WorkRemovalService>;
    let seq = 0;

    beforeEach(async () => {
      seq = 0;
      root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-xwf-row4-'));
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
      const { completeStorageVolumeBootstrap } = await import('../src/db/storage-volume-bootstrap.js');
      const { volumeRegistryService } = await import('../src/services/volume-registry-service.js');
      completeStorageVolumeBootstrap(db, config.galleryRoot);
      volumeRegistryService.invalidateCache(db);

      const perm = await import('../src/services/permanent-deletion-service.js');
      Deletion = perm.PermanentDeletionService;
      WorkRemovalServiceCtor = (await import('../src/services/work-removal-service.js')).WorkRemovalService;
      service = new WorkRemovalServiceCtor();
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
      (globalThis as Record<PropertyKey, unknown>)[Symbol.for('foldergram.database.connection')] = null;
      vi.doUnmock('../src/services/storage-service.js');
      vi.unstubAllEnvs();
      vi.resetModules();
      if (root) {
        await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
      }
    });

    function insertFolder(input: {
      slug: string;
      name: string;
      folderPath: string;
      role?: string;
      carouselOwnerFolderId?: number | null;
    }): number {
      return Number(
        db
          .prepare(
            `INSERT INTO folders(slug, name, folder_path, role, carousel_owner_folder_id, volume_id)
             VALUES(?, ?, ?, ?, ?, 1)`
          )
          .run(
            input.slug,
            input.name,
            input.folderPath,
            input.role ?? 'normal',
            input.carouselOwnerFolderId ?? null
          ).lastInsertRowid
      );
    }

    function insertImage(input: {
      folderId: number;
      filename: string;
      relativePath: string;
      absolutePath: string;
      fileSize: number;
      mtimeMs: number;
      thumbnailPath?: string;
      previewPath?: string;
    }): number {
      const idSeq = ++seq;
      return Number(
        db
          .prepare(
            `INSERT INTO images(
               folder_id, filename, extension, relative_path, absolute_path,
               file_size, width, height, media_type, mime_type,
               checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp,
               taken_at, taken_at_source, thumbnail_path, preview_path
             ) VALUES(?, ?, '.jpg', ?, ?, ?, 10, 10, 'image', 'image/jpeg', ?, ?, ?, ?, 1, 'mtime', ?, ?)`
          )
          .run(
            input.folderId,
            input.filename,
            input.relativePath,
            input.absolutePath,
            input.fileSize,
            `fp-row4-${idSeq}-${input.relativePath}`,
            input.mtimeMs,
            new Date().toISOString(),
            idSeq,
            input.thumbnailPath ?? `${input.relativePath}.webp`,
            input.previewPath ?? `${input.relativePath}.webp`
          ).lastInsertRowid
      );
    }

    function insertPostWithItem(input: {
      folderId: number;
      sourcePath: string;
      imageId: number;
      postType?: 'single' | 'carousel';
    }): number {
      const postId = Number(
        db
          .prepare(
            `INSERT INTO posts(folder_id, source_path, post_type, sort_timestamp, taken_at, taken_at_source, is_deleted, is_trashed)
             VALUES(?, ?, ?, ?, 1, 'mtime', 0, 0)`
          )
          .run(input.folderId, input.sourcePath, input.postType ?? 'single', ++seq).lastInsertRowid
      );
      db.prepare('INSERT INTO post_items(post_id, image_id, position) VALUES(?, ?, 1)').run(postId, input.imageId);
      return postId;
    }

    async function seedRow4Fixture() {
      const creatorRel = 'A';
      const workARel = 'A/📷';
      const ownFileRel = 'A/📷/01.jpg';
      const externalFileRel = 'A/📷/02.jpg';
      const notesFileRel = 'A/📷/notes.txt';

      const ownBytes = 'work-A-original-01-bytes-📷';
      const externalBytes = 'external-post-B-precious-original-bytes-📷';
      const notesBytes = 'attachment-notes-must-survive-📷';

      const creatorAbs = path.join(config.galleryRoot, creatorRel);
      const workAAbs = path.join(config.galleryRoot, 'A', '📷');
      const ownAbs = path.join(config.galleryRoot, 'A', '📷', '01.jpg');
      const externalAbs = path.join(config.galleryRoot, 'A', '📷', '02.jpg');
      const notesAbs = path.join(config.galleryRoot, 'A', '📷', 'notes.txt');

      await writeFileEnsuringDir(ownAbs, ownBytes);
      await writeFileEnsuringDir(path.join(config.thumbnailsDir, `${ownFileRel}.webp`), 'thumb-work-a-01');
      await writeFileEnsuringDir(path.join(config.previewsDir, `${ownFileRel}.webp`), 'preview-work-a-01');
      await writeFileEnsuringDir(externalAbs, externalBytes);
      await writeFileEnsuringDir(notesAbs, notesBytes);

      const ownStat = await fs.stat(ownAbs);
      const externalStat = await fs.stat(externalAbs);

      // Seed creator A + Work A (A/📷)
      const creatorId = Number(
        db
          .prepare(
            "INSERT INTO archive_catalog_creators(canonical_name, normalized_name, seed_source, seed_source_creator_id) VALUES('CreatorA', 'creatora', 'test', 'row4-c1')"
          )
          .run().lastInsertRowid
      );
      const ownerFolderId = insertFolder({
        slug: 'creator-a',
        name: 'A',
        folderPath: creatorRel,
        role: 'normal'
      });
      const localCreatorFolderId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_local_creator_folders(
               gallery_folder_id, creator_id, root_path, relative_path, absolute_path,
               folder_name, match_status, volume_id, scanned_at
             ) VALUES(?, ?, ?, 'A', ?, 'A', 'matched', 1, CURRENT_TIMESTAMP)`
          )
          .run(ownerFolderId, creatorId, config.galleryRoot, creatorAbs).lastInsertRowid
      );

      const workAFolderId = insertFolder({
        slug: 'work-a-camera',
        name: '📷',
        folderPath: workARel,
        role: 'carousel_source',
        carouselOwnerFolderId: ownerFolderId
      });
      const workAId = Number(
        db
          .prepare("INSERT INTO archive_catalog_works(creator_id, display_title) VALUES(?, 'Work Emoji 📷')")
          .run(creatorId).lastInsertRowid
      );
      const ownImageId = insertImage({
        folderId: workAFolderId,
        filename: '01.jpg',
        relativePath: ownFileRel,
        absolutePath: ownAbs,
        fileSize: ownStat.size,
        mtimeMs: ownStat.mtimeMs
      });
      const ownPostId = insertPostWithItem({
        folderId: ownerFolderId,
        sourcePath: workARel,
        imageId: ownImageId,
        postType: 'carousel'
      });
      const localWorkAId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_local_works(
               local_creator_folder_id, work_id, post_id, relative_path, absolute_path,
               folder_name, image_count, total_bytes, match_status, scanned_at, identity_policy
             ) VALUES(?, ?, ?, '📷', ?, '📷', 1, ?, 'matched', CURRENT_TIMESTAMP, 'manual')`
          )
          .run(localCreatorFolderId, workAId, ownPostId, workAAbs, ownStat.size).lastInsertRowid
      );
      db.prepare('UPDATE archive_catalog_works SET primary_local_work_id = ? WHERE id = ?').run(localWorkAId, workAId);

      // Seed healthy sibling Work B (A/HealthySibling) to verify subsequent Work deletion succeeds after recovery!
      const workBRel = 'A/HealthySibling';
      const workBAbs = path.join(config.galleryRoot, 'A', 'HealthySibling');
      const workBFileRel = 'A/HealthySibling/01.jpg';
      const workBFileAbs = path.join(config.galleryRoot, 'A', 'HealthySibling', '01.jpg');
      await writeFileEnsuringDir(workBFileAbs, 'healthy-work-b-bytes');
      await writeFileEnsuringDir(path.join(config.thumbnailsDir, `${workBFileRel}.webp`), 'thumb-work-b');
      await writeFileEnsuringDir(path.join(config.previewsDir, `${workBFileRel}.webp`), 'preview-work-b');
      const workBStat = await fs.stat(workBFileAbs);

      const workBFolderId = insertFolder({
        slug: 'work-b-healthy',
        name: 'HealthySibling',
        folderPath: workBRel,
        role: 'carousel_source',
        carouselOwnerFolderId: ownerFolderId
      });
      const workBId = Number(
        db
          .prepare("INSERT INTO archive_catalog_works(creator_id, display_title) VALUES(?, 'HealthySibling')")
          .run(creatorId).lastInsertRowid
      );
      const workBImgId = insertImage({
        folderId: workBFolderId,
        filename: '01.jpg',
        relativePath: workBFileRel,
        absolutePath: workBFileAbs,
        fileSize: workBStat.size,
        mtimeMs: workBStat.mtimeMs
      });
      const workBPostId = insertPostWithItem({
        folderId: ownerFolderId,
        sourcePath: workBRel,
        imageId: workBImgId,
        postType: 'carousel'
      });
      const localWorkBId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_local_works(
               local_creator_folder_id, work_id, post_id, relative_path, absolute_path,
               folder_name, image_count, total_bytes, match_status, scanned_at, identity_policy
             ) VALUES(?, ?, ?, 'HealthySibling', ?, 'HealthySibling', 1, ?, 'matched', CURRENT_TIMESTAMP, 'manual')`
          )
          .run(localCreatorFolderId, workBId, workBPostId, workBAbs, workBStat.size).lastInsertRowid
      );
      db.prepare('UPDATE archive_catalog_works SET primary_local_work_id = ? WHERE id = ?').run(localWorkBId, workBId);

      // Seed healthy unowned legacy Post (LegacyCreator/HealthySet) to verify subsequent legacy Post deletion succeeds!
      const legacyOwnerFolderId = insertFolder({
        slug: 'legacy-creator',
        name: 'LegacyCreator',
        folderPath: 'LegacyCreator',
        role: 'normal'
      });
      const legacyWorkFolderId = insertFolder({
        slug: 'legacy-healthy-set',
        name: 'HealthySet',
        folderPath: 'LegacyCreator/HealthySet',
        role: 'carousel_source',
        carouselOwnerFolderId: legacyOwnerFolderId
      });
      const legacyFileRel = 'LegacyCreator/HealthySet/01.jpg';
      const legacyFileAbs = path.join(config.galleryRoot, 'LegacyCreator', 'HealthySet', '01.jpg');
      await writeFileEnsuringDir(legacyFileAbs, 'legacy-healthy-post-bytes');
      await writeFileEnsuringDir(path.join(config.thumbnailsDir, `${legacyFileRel}.webp`), 'thumb-legacy');
      await writeFileEnsuringDir(path.join(config.previewsDir, `${legacyFileRel}.webp`), 'preview-legacy');
      const legacyStat = await fs.stat(legacyFileAbs);
      const legacyImgId = insertImage({
        folderId: legacyWorkFolderId,
        filename: '01.jpg',
        relativePath: legacyFileRel,
        absolutePath: legacyFileAbs,
        fileSize: legacyStat.size,
        mtimeMs: legacyStat.mtimeMs
      });
      const legacyHealthyPostId = insertPostWithItem({
        folderId: legacyOwnerFolderId,
        sourcePath: 'LegacyCreator/HealthySet',
        imageId: legacyImgId,
        postType: 'single'
      });

      const attachExternalPostInEmojiDir = () => {
        const externalImageId = insertImage({
          folderId: ownerFolderId,
          filename: '02.jpg',
          relativePath: externalFileRel,
          absolutePath: externalAbs,
          fileSize: externalStat.size,
          mtimeMs: externalStat.mtimeMs,
          thumbnailPath: 'ext-thumb-row4.webp',
          previewPath: 'ext-preview-row4.webp'
        });
        const externalPostId = insertPostWithItem({
          folderId: ownerFolderId,
          sourcePath: 'external-post-row4/A/📷/02.jpg',
          imageId: externalImageId,
          postType: 'single'
        });
        return { externalPostId, externalImageId };
      };

      const journalsDir = path.join(config.galleryRoot, '.foldergram-delete-quarantine', 'journals');

      return {
        workAId,
        workBId,
        workBAbs,
        ownPostId,
        ownImageId,
        ownAbs,
        externalAbs,
        notesAbs,
        ownBytes,
        externalBytes,
        notesBytes,
        externalFileRel,
        legacyHealthyPostId,
        legacyFileAbs,
        journalsDir,
        attachExternalPostInEmojiDir
      };
    }

    function expectExternalPostIntact(externalPostId: number, externalImageId: number) {
      expect(db.prepare('SELECT id, is_deleted, is_trashed FROM posts WHERE id = ?').get(externalPostId)).toEqual({
        id: externalPostId,
        is_deleted: 0,
        is_trashed: 0
      });
      expect(db.prepare('SELECT id, is_deleted, is_trashed FROM images WHERE id = ?').get(externalImageId)).toEqual({
        id: externalImageId,
        is_deleted: 0,
        is_trashed: 0
      });
      expect(
        db
          .prepare('SELECT post_id, image_id FROM post_items WHERE post_id = ? AND image_id = ?')
          .get(externalPostId, externalImageId)
      ).toEqual({ post_id: externalPostId, image_id: externalImageId });
    }

    it.each(['abort', 'ignore'] as const)(
      'chains A/📷 external Post post-quarantine race -> occupant conflict (recovery_pending) -> Window A SQLite %s fault -> second restart convergence -> healthy sibling ops succeed',
      async (faultMode) => {
        const f = await seedRow4Fixture();

        // Step 1: Soft-trash Work A cleanly
        const trashPreview = await service.preview(f.workAId, 'trash');
        expect(trashPreview.canExecute).toBe(true);
        expect(trashPreview.blockers).toEqual([]);
        expect((await service.execute(f.workAId, trashPreview.previewToken)).state).toBe('completed');

        // Step 2: Permanent-deletion preview on Work A succeeds BEFORE concurrent external Post B arrives
        let attached: { externalPostId: number; externalImageId: number } | undefined;
        let injectedOccupant = false;
        const occupantBytes = 'occupant-conflict-must-never-be-overwritten';

        const raceService = new WorkRemovalServiceCtor(
          undefined,
          new Deletion({
            afterQuarantine: () => {
              // Concurrent writer registers external Post B owning A/📷/02.jpg right after quarantine!
              attached = f.attachExternalPostInEmojiDir();
            },
            rename: async (sourcePath, destinationPath) => {
              // Trigger right as rollback begins moving files OUT of quarantine (after DB commit rejected on §3.1).
              if (
                !injectedOccupant
                && sourcePath.includes('.foldergram-delete-quarantine')
                && !destinationPath.includes('.foldergram-delete-quarantine')
              ) {
                injectedOccupant = true;
                await writeFileEnsuringDir(f.externalAbs, occupantBytes);
              }
              await fs.rename(sourcePath, destinationPath);
            }
          })
        );

        const permPreview = await raceService.preview(f.workAId, 'permanent');
        expect(permPreview.canExecute).toBe(true);
        expect(permPreview.blockers).toEqual([]);
        expect(permPreview.fileCount).toBe(3);
        const opId = permPreview.previewToken;

        // Step 3: Execute -> quarantine -> external Post B added -> DB commit rejects (§3.1) ->
        //         rollback hits occupant conflict at A/📷/02.jpg -> enters recovery_pending!
        await expect(raceService.execute(f.workAId, opId)).rejects.toThrow(/Unable to restore/i);

        expect(attached).toBeDefined();
        expect(injectedOccupant).toBe(true);

        // Verify occupant NOT overwritten, unobstructed files restored with exact bytes, quarantined 02.jpg intact!
        expect(await fs.readFile(f.externalAbs, 'utf8')).toBe(occupantBytes);
        expect(await fs.readFile(f.ownAbs, 'utf8')).toBe(f.ownBytes);
        expect(await fs.readFile(f.notesAbs, 'utf8')).toBe(f.notesBytes);

        const journalFile = path.join(f.journalsDir, `${opId}.json`);
        const listMarkers = async () =>
          (await fs.readdir(f.journalsDir)).filter((name) => name.startsWith(`${opId}.`) && name.endsWith('.moved'));

        expect(fsSync.existsSync(journalFile)).toBe(true);
        const markersAfterConflict = await listMarkers();
        expect(markersAfterConflict.length).toBeGreaterThan(0);

        const journal = JSON.parse(await fs.readFile(journalFile, 'utf8')) as {
          entries: Array<{ root: string; originalRelativePath: string; quarantineRelativePath: string }>;
        };
        const extEntry = journal.entries.find(
          (entry) => entry.root === 'gallery' && entry.originalRelativePath === f.externalFileRel
        );
        expect(extEntry).toBeDefined();
        expect(
          await fs.readFile(path.join(config.galleryRoot, extEntry!.quarantineRelativePath), 'utf8')
        ).toBe(f.externalBytes);

        // Verify ledger & external Post B ownership while in recovery_pending
        expect(
          db.prepare('SELECT state, kind, mode FROM removal_operations WHERE operation_id = ?').get(opId)
        ).toEqual({ state: 'recovery_pending', kind: 'work', mode: 'permanent' });
        expect(service.status(opId)).toMatchObject({
          state: 'recovery_pending',
          filesRemoved: false,
          recoveryPending: true
        });
        expect(service.listTrash().pendingOperations).toEqual([
          expect.objectContaining({ operationId: opId, state: 'recovery_pending', recoveryPending: true })
        ]);
        expectExternalPostIntact(attached!.externalPostId, attached!.externalImageId);
        expect(db.prepare('SELECT state FROM work_removals WHERE work_id = ?').get(f.workAId)).toEqual({
          state: 'trashed'
        });

        // While Work A has unresolved recovery_pending, Work A restore/permanent previews MUST block on the pending recovery!
        const blockedWhilePending = await service.preview(f.workAId, 'restore');
        expect(blockedWhilePending.canExecute).toBe(false);
        expect(blockedWhilePending.blockers.join(' ')).toContain('尚未完成的文件清理或恢复操作');

        // Step 4: Operator removes the blocking occupant at A/📷/02.jpg
        await fs.unlink(f.externalAbs);
        expect(fsSync.existsSync(f.externalAbs)).toBe(false);

        // Step 5 (Restart #1): Inject Window A DB write failure rejecting transition to 'failed' for this Work op
        db.exec(`CREATE TEMP TRIGGER fail_row4_window_a BEFORE UPDATE OF state ON removal_operations
          WHEN OLD.operation_id = '${opId}' AND OLD.kind = 'work' AND NEW.state = 'failed'
          BEGIN
            ${faultMode === 'abort' ? "SELECT RAISE(ABORT, 'row4 synthetic Window A abort');" : 'SELECT RAISE(IGNORE);'}
          END;`);

        await new Deletion().recoverPendingDeletions();

        // Original 02.jpg bytes ARE restored on disk, yet because Window A DB write failed,
        // ledger stays 'recovery_pending' AND journal + move markers MUST stay intact!
        expect(await fs.readFile(f.externalAbs, 'utf8')).toBe(f.externalBytes);
        expect(await fs.readFile(f.ownAbs, 'utf8')).toBe(f.ownBytes);
        expect(await fs.readFile(f.notesAbs, 'utf8')).toBe(f.notesBytes);
        expect(
          db.prepare('SELECT state FROM removal_operations WHERE operation_id = ?').get(opId)
        ).toEqual({ state: 'recovery_pending' });
        expect(service.status(opId)).toMatchObject({ state: 'recovery_pending', recoveryPending: true });
        expect(fsSync.existsSync(journalFile)).toBe(true);
        expect((await listMarkers()).length).toBe(markersAfterConflict.length);
        expect(service.listTrash().pendingOperations).toHaveLength(1);
        expectExternalPostIntact(attached!.externalPostId, attached!.externalImageId);

        // Step 6 (Restart #2): Drop Window A fault trigger -> recovery converges cleanly!
        db.exec('DROP TRIGGER fail_row4_window_a');
        await new Deletion().recoverPendingDeletions();

        // Verify converged operation ledger, cleaned journal & markers, original file bytes, and external Post ownership
        expect(
          db.prepare('SELECT state FROM removal_operations WHERE operation_id = ?').get(opId)
        ).toEqual({ state: 'failed' });
        expect(service.status(opId)).toMatchObject({
          state: 'failed',
          filesRemoved: false,
          cleanupPending: false,
          recoveryPending: false
        });
        expect(fsSync.existsSync(journalFile)).toBe(false);
        expect(await listMarkers()).toEqual([]);
        expect(service.listTrash().pendingOperations).toEqual([]);

        // Byte-for-byte original file verification across ALL files in A/📷/
        expect(await fs.readFile(f.ownAbs, 'utf8')).toBe(f.ownBytes);
        expect(await fs.readFile(f.externalAbs, 'utf8')).toBe(f.externalBytes);
        expect(await fs.readFile(f.notesAbs, 'utf8')).toBe(f.notesBytes);

        // External Post B and Work A's own DB records remain 100% intact
        expectExternalPostIntact(attached!.externalPostId, attached!.externalImageId);
        expect(db.prepare('SELECT id FROM posts WHERE id = ?').get(f.ownPostId)).toEqual({ id: f.ownPostId });
        expect(db.prepare('SELECT id FROM images WHERE id = ?').get(f.ownImageId)).toEqual({ id: f.ownImageId });
        expect(db.prepare('SELECT state FROM work_removals WHERE work_id = ?').get(f.workAId)).toEqual({
          state: 'trashed'
        });

        // Re-previewing Work A permanent/restore previews NO LONGER report a pending recovery blocker,
        // and STILL fail closed strictly because external Post B owns A/📷/02.jpg!
        const recheckWorkAPerm = await service.preview(f.workAId, 'permanent');
        expect(recheckWorkAPerm.canExecute).toBe(false);
        expect(recheckWorkAPerm.blockers.join(' ')).toContain('未归属于该作品');
        expect(recheckWorkAPerm.blockers.join(' ')).not.toContain('尚未完成的文件清理或恢复操作');

        const recheckWorkARestore = await service.preview(f.workAId, 'restore');
        expect(recheckWorkARestore.blockers.join(' ')).not.toContain('尚未完成的文件清理或恢复操作');

        // Step 7: Subsequent healthy operations succeed cleanly (both healthy Work B & healthy legacy Post)!
        const workBTrash = await service.preview(f.workBId, 'trash');
        expect(workBTrash.canExecute).toBe(true);
        expect((await service.execute(f.workBId, workBTrash.previewToken)).state).toBe('completed');

        const workBPerm = await service.preview(f.workBId, 'permanent');
        expect(workBPerm.canExecute).toBe(true);
        const workBDeleted = await service.execute(f.workBId, workBPerm.previewToken);
        expect(workBDeleted).toMatchObject({ state: 'completed', filesRemoved: true, recoveryPending: false });
        expect(fsSync.existsSync(f.workBAbs)).toBe(false);

        const legacyDeleted = await new Deletion().deletePost(f.legacyHealthyPostId);
        expect(legacyDeleted?.id).toBe(f.legacyHealthyPostId);
        expect(repo.postRepository.findById(f.legacyHealthyPostId)).toBeUndefined();
        expect(fsSync.existsSync(f.legacyFileAbs)).toBe(false);

        // Final sanity: A/📷/ originals and external Post B remain untouched after sibling deletions!
        expect(await fs.readFile(f.ownAbs, 'utf8')).toBe(f.ownBytes);
        expect(await fs.readFile(f.externalAbs, 'utf8')).toBe(f.externalBytes);
        expect(await fs.readFile(f.notesAbs, 'utf8')).toBe(f.notesBytes);
        expectExternalPostIntact(attached!.externalPostId, attached!.externalImageId);
      }
    );
  }
);
