import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { schemaSql } from '../src/db/schema.js';
import { tableHasColumn } from '../src/db/schema-compat.js';

type DirectoryCase = {
  label: string;
  creatorRel: string;
  workRel: string;
  ownFileRel: string;
  externalFileRel: string;
};

const DIRECTORY_CASES: DirectoryCase[] = [
  {
    label: 'ordinary BMP Unicode (A/普通/)',
    creatorRel: 'A',
    workRel: 'A/普通',
    ownFileRel: 'A/普通/01.jpg',
    externalFileRel: 'A/普通/02.jpg',
  },
  {
    label: 'emoji supplementary-plane (A/📷/)',
    creatorRel: 'A',
    workRel: 'A/📷',
    ownFileRel: 'A/📷/01.jpg',
    externalFileRel: 'A/📷/02.jpg',
  },
  {
    label: 'CJK Extension B supplementary-plane (A/𠮷/)',
    creatorRel: 'A',
    workRel: 'A/𠮷',
    ownFileRel: 'A/𠮷/01.jpg',
    externalFileRel: 'A/𠮷/02.jpg',
  },
  {
    label: 'nested Work directory under emoji (A/📷/sub/)',
    creatorRel: 'A',
    workRel: 'A/📷/sub',
    ownFileRel: 'A/📷/sub/01.jpg',
    externalFileRel: 'A/📷/sub/02.jpg',
  },
  {
    label: 'nested external subdirectory inside emoji Work (A/📷/ -> A/📷/sub/02.jpg)',
    creatorRel: 'A',
    workRel: 'A/📷',
    ownFileRel: 'A/📷/01.jpg',
    externalFileRel: 'A/📷/sub/02.jpg',
  },
];

async function withPlatform<T>(platform: NodeJS.Platform, action: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
    enumerable: true,
    writable: false,
  });
  try {
    return await action();
  } finally {
    if (original) {
      Object.defineProperty(process, 'platform', original);
    }
  }
}

describe.sequential(
  'WorkRemovalService external Post media reference check with supplementary-plane Unicode directories',
  () => {
    let root: string;
    let db: DatabaseSync;
    let config: typeof import('../src/config/env.js').appConfig;
    let Deletion: typeof import('../src/services/permanent-deletion-service.js').PermanentDeletionService;
    let WorkRemovalServiceCtor: typeof import('../src/services/work-removal-service.js').WorkRemovalService;
    let buildWindowsNonAsciiLikePatternFn: typeof import('../src/services/work-removal-service.js').buildWindowsNonAsciiLikePattern;
    let service: InstanceType<typeof import('../src/services/work-removal-service.js').WorkRemovalService>;
    let storageState: { libraryAvailable: boolean; usingInMemoryDatabase: boolean };
    let seq = 0;

    beforeEach(async () => {
      seq = 0;
      root = await fs.mkdtemp(
        path.join(os.tmpdir(), 'cosgallery-work-removal-unicode-'),
      );
      for (const [name, value] of Object.entries({
        NODE_ENV: 'test',
        DATA_ROOT: root,
        GALLERY_ROOT: path.join(root, 'gallery'),
        DB_DIR: path.join(root, 'db'),
        THUMBNAILS_DIR: path.join(root, 'thumbnails'),
        PREVIEWS_DIR: path.join(root, 'previews'),
      })) {
        vi.stubEnv(name, value);
      }
      for (const directory of ['gallery', 'db', 'thumbnails', 'previews']) {
        await fs.mkdir(path.join(root, directory), { recursive: true });
      }
      vi.resetModules();
      db = new DatabaseSync(path.join(root, 'db', 'fixture.sqlite'));
      db.exec(schemaSql);
      (globalThis as Record<PropertyKey, unknown>)[
        Symbol.for('foldergram.database.connection')
      ] = db;
      storageState = { libraryAvailable: true, usingInMemoryDatabase: false };
      vi.doMock('../src/services/storage-service.js', () => ({
        storageService: { getState: () => storageState },
      }));
      config = (await import('../src/config/env.js')).appConfig;
      const permanent = await import('../src/services/permanent-deletion-service.js');
      Deletion = permanent.PermanentDeletionService;
      const workRemovalMod = await import('../src/services/work-removal-service.js');
      WorkRemovalServiceCtor = workRemovalMod.WorkRemovalService;
      buildWindowsNonAsciiLikePatternFn = workRemovalMod.buildWindowsNonAsciiLikePattern;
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
      (globalThis as Record<PropertyKey, unknown>)[
        Symbol.for('foldergram.database.connection')
      ] = null;
      vi.doUnmock('../src/services/storage-service.js');
      vi.unstubAllEnvs();
      vi.resetModules();
      if (root) {
        await fs
          .rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
          .catch(() => {});
      }
    });

    async function writeFile(filePath: string, contents: string) {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, contents, 'utf8');
    }

    const journalPath = (operationId: string, galleryRoot = config.galleryRoot) =>
      path.join(
        galleryRoot,
        '.foldergram-delete-quarantine',
        'journals',
        `${operationId}.json`,
      );

    function stripFoldersVolumeIdColumn() {
      db.exec(`
        PRAGMA foreign_keys = OFF;
        DROP INDEX IF EXISTS idx_folders_volume_role;
        ALTER TABLE folders DROP COLUMN volume_id;
        PRAGMA foreign_keys = ON;
      `);
      expect(tableHasColumn(db, 'folders', 'volume_id')).toBe(false);
    }

    function insertFolderRow(input: {
      slug: string;
      name: string;
      folderPath: string;
      role?: string;
      carouselOwnerFolderId?: number | null;
      volumeId?: number;
    }): number {
      const hasVol = tableHasColumn(db, 'folders', 'volume_id');
      if (hasVol) {
        return Number(
          db
            .prepare(
              `INSERT INTO folders(slug, name, folder_path, role, carousel_owner_folder_id, volume_id)
               VALUES(?, ?, ?, ?, ?, ?)`,
            )
            .run(
              input.slug,
              input.name,
              input.folderPath,
              input.role ?? 'creator',
              input.carouselOwnerFolderId ?? null,
              input.volumeId ?? 1,
            ).lastInsertRowid,
        );
      }
      return Number(
        db
          .prepare(
            `INSERT INTO folders(slug, name, folder_path, role, carousel_owner_folder_id)
             VALUES(?, ?, ?, ?, ?)`,
          )
          .run(
            input.slug,
            input.name,
            input.folderPath,
            input.role ?? 'creator',
            input.carouselOwnerFolderId ?? null,
          ).lastInsertRowid,
      );
    }

    function insertImageRow(input: {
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
             ) VALUES(?, ?, '.jpg', ?, ?, ?, 10, 10, 'image', 'image/jpeg', ?, ?, ?, ?, 1, 'mtime', ?, ?)`,
          )
          .run(
            input.folderId,
            input.filename,
            input.relativePath,
            input.absolutePath,
            input.fileSize,
            `fp-${idSeq}-${input.relativePath}`,
            input.mtimeMs,
            new Date().toISOString(),
            idSeq,
            input.thumbnailPath ?? `${input.relativePath}.webp`,
            input.previewPath ?? `${input.relativePath}.webp`,
          ).lastInsertRowid,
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
             VALUES(?, ?, ?, ?, 1, 'mtime', 0, 0)`,
          )
          .run(input.folderId, input.sourcePath, input.postType ?? 'single', ++seq)
          .lastInsertRowid,
      );
      db.prepare('INSERT INTO post_items(post_id, image_id, position) VALUES(?, ?, 1)').run(
        postId,
        input.imageId,
      );
      return postId;
    }

    /**
     * Seeds a Work with 1 owned file (`ownFileRel` -> Post A) and 1 initially unindexed
     * file (`externalFileRel`) already present on disk inside the same directory.
     * Calling `attachExternalPost()` later ONLY inserts DB rows (Post B + imageB + post_items)
     * without touching disk, so file manifests/identities do not change at all.
     */
    async function seedWorkWithUnindexedSecondFile(
      dirCase: DirectoryCase,
      options: {
        galleryRoot?: string;
        volumeId?: number;
        legacyNoVolumeColumn?: boolean;
        extraUnindexedFiles?: Array<{ relativePath: string; content: string }>;
      } = {},
    ) {
      if (options.legacyNoVolumeColumn) {
        stripFoldersVolumeIdColumn();
      }
      const galleryRoot = options.galleryRoot ?? config.galleryRoot;
      const volumeId = options.volumeId ?? 1;

      const ownBytes = `work-A-original-bytes:${dirCase.ownFileRel}`;
      const externalBytes = `external-post-B-bytes:${dirCase.externalFileRel}`;
      const ownAbs = path.join(galleryRoot, ...dirCase.ownFileRel.split('/'));
      const externalAbs = path.join(galleryRoot, ...dirCase.externalFileRel.split('/'));
      const workAbs = path.join(galleryRoot, ...dirCase.workRel.split('/'));
      const creatorAbs = path.join(galleryRoot, ...dirCase.creatorRel.split('/'));

      await writeFile(ownAbs, ownBytes);
      await writeFile(path.join(config.thumbnailsDir, `${dirCase.ownFileRel}.webp`), 'thumb-a');
      await writeFile(path.join(config.previewsDir, `${dirCase.ownFileRel}.webp`), 'preview-a');
      await writeFile(externalAbs, externalBytes);
      for (const extra of options.extraUnindexedFiles ?? []) {
        await writeFile(
          path.join(galleryRoot, ...extra.relativePath.split('/')),
          extra.content,
        );
      }

      const ownStat = await fs.stat(ownAbs);
      const externalStat = await fs.stat(externalAbs);

      const creatorId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_creators(canonical_name, normalized_name, seed_source, seed_source_creator_id)
             VALUES(?, ?, 'test', ?)`,
          )
          .run(`Creator-${++seq}`, `creator-${seq}`, `seed-${seq}`).lastInsertRowid,
      );
      const ownerFolderId = insertFolderRow({
        slug: `creator-${++seq}`,
        name: dirCase.creatorRel,
        folderPath: dirCase.creatorRel,
        role: 'creator',
        volumeId,
      });
      const workFolderId = insertFolderRow({
        slug: `work-folder-${++seq}`,
        name: path.posix.basename(dirCase.workRel),
        folderPath: dirCase.workRel,
        role: 'carousel_source',
        carouselOwnerFolderId: ownerFolderId,
        volumeId,
      });
      const hasLocalCreatorVolume = tableHasColumn(
        db,
        'archive_catalog_local_creator_folders',
        'volume_id',
      );
      const localCreatorFolderId = Number(
        (hasLocalCreatorVolume
          ? db
              .prepare(
                `INSERT INTO archive_catalog_local_creator_folders(
                   gallery_folder_id, creator_id, root_path, relative_path, absolute_path,
                   folder_name, match_status, volume_id, scanned_at
                 ) VALUES(?, ?, ?, ?, ?, ?, 'matched', ?, CURRENT_TIMESTAMP)`,
              )
              .run(
                ownerFolderId,
                creatorId,
                galleryRoot,
                dirCase.creatorRel,
                creatorAbs,
                dirCase.creatorRel,
                volumeId,
              )
          : db
              .prepare(
                `INSERT INTO archive_catalog_local_creator_folders(
                   gallery_folder_id, creator_id, root_path, relative_path, absolute_path,
                   folder_name, match_status, scanned_at
                 ) VALUES(?, ?, ?, ?, ?, ?, 'matched', CURRENT_TIMESTAMP)`,
              )
              .run(
                ownerFolderId,
                creatorId,
                galleryRoot,
                dirCase.creatorRel,
                creatorAbs,
                dirCase.creatorRel,
              )
        ).lastInsertRowid,
      );
      const workId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_works(creator_id, display_title) VALUES(?, ?)`,
          )
          .run(creatorId, `Work ${dirCase.workRel}`).lastInsertRowid,
      );
      const ownImageId = insertImageRow({
        folderId: workFolderId,
        filename: path.posix.basename(dirCase.ownFileRel),
        relativePath: dirCase.ownFileRel,
        absolutePath: ownAbs,
        fileSize: ownStat.size,
        mtimeMs: ownStat.mtimeMs,
      });
      const ownPostId = insertPostWithItem({
        folderId: ownerFolderId,
        sourcePath: dirCase.workRel,
        imageId: ownImageId,
        postType: 'carousel',
      });
      const localRelWithinCreator = path.posix.relative(dirCase.creatorRel, dirCase.workRel);
      const localWorkId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_local_works(
               local_creator_folder_id, work_id, post_id, relative_path, absolute_path,
               folder_name, image_count, total_bytes, match_status, scanned_at, identity_policy
             ) VALUES(?, ?, ?, ?, ?, ?, 1, ?, 'matched', CURRENT_TIMESTAMP, 'manual')`,
          )
          .run(
            localCreatorFolderId,
            workId,
            ownPostId,
            localRelWithinCreator,
            workAbs,
            path.posix.basename(dirCase.workRel),
            ownStat.size,
          ).lastInsertRowid,
      );
      db.prepare('UPDATE archive_catalog_works SET primary_local_work_id=? WHERE id=?').run(
        localWorkId,
        workId,
      );

      /**
       * Inserts ONLY the external Post B + imageB + post_items relation into SQLite
       * without modifying any files on disk.
       */
      function attachExternalPost(overrides: {
        relativePath?: string;
        absolutePath?: string;
        folderId?: number;
        volumeId?: number;
        sourcePath?: string;
      } = {}) {
        const storedRel = overrides.relativePath ?? dirCase.externalFileRel;
        const storedAbs = overrides.absolutePath ?? externalAbs;
        let extFolderId = overrides.folderId;
        if (extFolderId === undefined) {
          const extVol = overrides.volumeId ?? volumeId;
          extFolderId =
            extVol === volumeId
              ? ownerFolderId
              : insertFolderRow({
                  slug: `ext-folder-${++seq}`,
                  name: `ext-${seq}`,
                  folderPath: path.posix.dirname(storedRel),
                  role: 'creator',
                  volumeId: extVol,
                });
        }
        const externalImageId = insertImageRow({
          folderId: extFolderId,
          filename: path.posix.basename(dirCase.externalFileRel),
          relativePath: storedRel,
          absolutePath: storedAbs,
          fileSize: externalStat.size,
          mtimeMs: externalStat.mtimeMs,
          thumbnailPath: `ext-thumb-${++seq}.webp`,
          previewPath: `ext-preview-${seq}.webp`,
        });
        const externalPostId = insertPostWithItem({
          folderId: extFolderId,
          sourcePath: overrides.sourcePath ?? `external-post-${++seq}/${storedRel}`,
          imageId: externalImageId,
          postType: 'single',
        });
        return { externalPostId, externalImageId };
      }

      return {
        creatorId,
        ownerFolderId,
        workFolderId,
        workId,
        localWorkId,
        ownPostId,
        ownImageId,
        ownAbs,
        externalAbs,
        workAbs,
        ownBytes,
        externalBytes,
        attachExternalPost,
      };
    }

    function expectExternalPostIntact(externalPostId: number, externalImageId: number) {
      expect(
        db.prepare('SELECT id, is_deleted, is_trashed FROM posts WHERE id=?').get(externalPostId),
      ).toEqual({ id: externalPostId, is_deleted: 0, is_trashed: 0 });
      expect(
        db.prepare('SELECT id, is_deleted, is_trashed FROM images WHERE id=?').get(externalImageId),
      ).toEqual({ id: externalImageId, is_deleted: 0, is_trashed: 0 });
      expect(
        db
          .prepare('SELECT post_id, image_id FROM post_items WHERE post_id=? AND image_id=?')
          .get(externalPostId, externalImageId),
      ).toEqual({ post_id: externalPostId, image_id: externalImageId });
    }

    async function trashCleanly(workId: number) {
      const p = await service.preview(workId, 'trash');
      expect(p.blockers).toEqual([]);
      expect(p.canExecute).toBe(true);
      const res = await service.execute(workId, p.previewToken);
      expect(res.state).toBe('completed');
    }

    describe.each(DIRECTORY_CASES)('positive detection for $label', (dirCase) => {
      it('(a) blocks before trash (preview & execute)', async () => {
        const f = await seedWorkWithUnindexedSecondFile(dirCase);
        const { externalPostId, externalImageId } = f.attachExternalPost();

        const preview = await service.preview(f.workId, 'trash');
        expect(preview.canExecute).toBe(false);
        expect(preview.blockers.join(' ')).toContain('未归属于该作品');

        await expect(service.execute(f.workId, preview.previewToken)).rejects.toMatchObject({
          status: 409,
          code: 'WORK_REMOVAL_BLOCKED',
        });
        expect(db.prepare('SELECT COUNT(*) n FROM work_removals').get()).toEqual({ n: 0 });
        expect(await fs.readFile(f.ownAbs, 'utf8')).toBe(f.ownBytes);
        expect(await fs.readFile(f.externalAbs, 'utf8')).toBe(f.externalBytes);
        expectExternalPostIntact(externalPostId, externalImageId);
      });

      it('(b) blocks before permanent-deletion preview after external citation is added', async () => {
        const f = await seedWorkWithUnindexedSecondFile(dirCase);
        await trashCleanly(f.workId);

        // Add ONLY the external DB relation; do not modify files on disk.
        const { externalPostId, externalImageId } = f.attachExternalPost();

        const permPreview = await service.preview(f.workId, 'permanent');
        expect(permPreview.canExecute).toBe(false);
        expect(permPreview.blockers.join(' ')).toContain('未归属于该作品');

        await expect(service.execute(f.workId, permPreview.previewToken)).rejects.toMatchObject({
          status: 409,
          code: 'WORK_REMOVAL_BLOCKED',
        });
        expect(db.prepare('SELECT state FROM work_removals WHERE work_id=?').get(f.workId)).toEqual({
          state: 'trashed',
        });
        expect(await fs.readFile(f.ownAbs, 'utf8')).toBe(f.ownBytes);
        expect(await fs.readFile(f.externalAbs, 'utf8')).toBe(f.externalBytes);
        expectExternalPostIntact(externalPostId, externalImageId);
      });

      it('(c) blocks after permanent-deletion preview before execute via fingerprint/re-check', async () => {
        const f = await seedWorkWithUnindexedSecondFile(dirCase);
        await trashCleanly(f.workId);

        const permPreview = await service.preview(f.workId, 'permanent');
        expect(permPreview.canExecute).toBe(true);
        expect(permPreview.blockers).toEqual([]);
        // Confirm the second file entered the manifest initially as an unindexed attachment.
        expect(permPreview.fileCount).toBe(2);

        // Add ONLY the external Post B + imageB + post_items citation; disk untouched.
        const { externalPostId, externalImageId } = f.attachExternalPost();

        await expect(service.execute(f.workId, permPreview.previewToken)).rejects.toMatchObject({
          status: 409,
          code: 'WORK_REMOVAL_BLOCKED',
        });
        expect(service.status(permPreview.previewToken)).toMatchObject({
          state: 'previewed',
          filesRemoved: false,
          recoveryPending: false,
        });
        expect(fsSync.existsSync(journalPath(permPreview.previewToken))).toBe(false);
        expect(db.prepare('SELECT state FROM work_removals WHERE work_id=?').get(f.workId)).toEqual({
          state: 'trashed',
        });
        expect(await fs.readFile(f.ownAbs, 'utf8')).toBe(f.ownBytes);
        expect(await fs.readFile(f.externalAbs, 'utf8')).toBe(f.externalBytes);
        expectExternalPostIntact(externalPostId, externalImageId);
      });

      it('(d) rejects after quarantine and cleanly rolls back both originals', async () => {
        const f = await seedWorkWithUnindexedSecondFile(dirCase);
        await trashCleanly(f.workId);

        let attached: { externalPostId: number; externalImageId: number } | undefined;
        const raceService = new WorkRemovalServiceCtor(
          undefined,
          new Deletion({
            afterQuarantine: () => {
              // Simulate concurrent writer adding ONLY Post B + imageB + post_items right after quarantine.
              attached = f.attachExternalPost();
            },
          }),
        );

        const permPreview = await raceService.preview(f.workId, 'permanent');
        expect(permPreview.canExecute).toBe(true);
        expect(permPreview.fileCount).toBe(2);

        await expect(
          raceService.execute(f.workId, permPreview.previewToken),
        ).rejects.toThrow('共享引用');

        expect(attached).toBeDefined();
        expect(await fs.readFile(f.ownAbs, 'utf8')).toBe(f.ownBytes);
        expect(await fs.readFile(f.externalAbs, 'utf8')).toBe(f.externalBytes);
        expectExternalPostIntact(attached!.externalPostId, attached!.externalImageId);
        expect(db.prepare('SELECT state FROM work_removals WHERE work_id=?').get(f.workId)).toEqual({
          state: 'trashed',
        });
        expect(db.prepare('SELECT id FROM posts WHERE id=?').get(f.ownPostId)).toEqual({
          id: f.ownPostId,
        });
        expect(db.prepare('SELECT id FROM images WHERE id=?').get(f.ownImageId)).toEqual({
          id: f.ownImageId,
        });
        expect(raceService.status(permPreview.previewToken)).toMatchObject({
          state: 'failed',
          filesRemoved: false,
          cleanupPending: false,
          recoveryPending: false,
        });
        expect(fsSync.existsSync(journalPath(permPreview.previewToken))).toBe(false);
      });
    });

    it.each([DIRECTORY_CASES[1]!, DIRECTORY_CASES[2]!])(
      '(d2) post-quarantine rejection does NOT overwrite a new file placed at original path before rollback ($label)',
      async (dirCase) => {
        const f = await seedWorkWithUnindexedSecondFile(dirCase);
        await trashCleanly(f.workId);

        let attached: { externalPostId: number; externalImageId: number } | undefined;
        let injectedOccupant = false;
        const occupantBytes = 'new-occupant-must-not-be-overwritten';

        const raceService = new WorkRemovalServiceCtor(
          undefined,
          new Deletion({
            afterQuarantine: () => {
              attached = f.attachExternalPost();
            },
            rename: async (sourcePath, destinationPath) => {
              // Trigger right as rollback begins (first rename OUT of quarantine, AFTER commit() rejected).
              if (
                !injectedOccupant &&
                sourcePath.includes('.foldergram-delete-quarantine') &&
                !destinationPath.includes('.foldergram-delete-quarantine')
              ) {
                injectedOccupant = true;
                await writeFile(f.externalAbs, occupantBytes);
              }
              await fs.rename(sourcePath, destinationPath);
            },
          }),
        );

        const permPreview = await raceService.preview(f.workId, 'permanent');
        expect(permPreview.canExecute).toBe(true);
        expect(permPreview.fileCount).toBe(2);

        await expect(raceService.execute(f.workId, permPreview.previewToken)).rejects.toThrow(
          /Unable to restore/i,
        );

        expect(attached).toBeDefined();
        expect(injectedOccupant).toBe(true);
        // New occupant at external original path MUST NOT be overwritten!
        expect(await fs.readFile(f.externalAbs, 'utf8')).toBe(occupantBytes);
        // Unobstructed own file restored cleanly with exact original bytes!
        expect(await fs.readFile(f.ownAbs, 'utf8')).toBe(f.ownBytes);
        // Journal and quarantined original bytes of external file MUST survive for manual recovery!
        const jPath = journalPath(permPreview.previewToken);
        expect(fsSync.existsSync(jPath)).toBe(true);
        const journal = JSON.parse(await fs.readFile(jPath, 'utf8')) as {
          entries: Array<{
            root: string;
            originalRelativePath: string;
            quarantineRelativePath: string;
          }>;
        };
        const extEntry = journal.entries.find(
          (entry) =>
            entry.root === 'gallery' && entry.originalRelativePath === dirCase.externalFileRel,
        );
        expect(extEntry).toBeDefined();
        expect(
          await fs.readFile(
            path.join(config.galleryRoot, extEntry!.quarantineRelativePath),
            'utf8',
          ),
        ).toBe(f.externalBytes);

        // External Post B ownership and Work trashed state remain intact; operation is recovery_pending.
        expectExternalPostIntact(attached!.externalPostId, attached!.externalImageId);
        expect(db.prepare('SELECT state FROM work_removals WHERE work_id=?').get(f.workId)).toEqual({
          state: 'trashed',
        });
        expect(raceService.status(permPreview.previewToken)).toMatchObject({
          state: 'recovery_pending',
          filesRemoved: false,
          recoveryPending: true,
        });
        expect(raceService.listTrash().pendingOperations).toEqual([
          expect.objectContaining({
            operationId: permPreview.previewToken,
            state: 'recovery_pending',
            recoveryPending: true,
          }),
        ]);
      },
    );

    describe('negative counterexamples (MUST NOT falsely block)', () => {
      it.each([
        { workDir: 'A/📷', siblingFiles: ['A/📷2/02.jpg', 'A/📷_other/03.jpg'] },
        { workDir: 'A/𠮷', siblingFiles: ['A/𠮷2/02.jpg', 'A/𠮷_other/03.jpg'] },
        { workDir: 'A/普通', siblingFiles: ['A/普通2/02.jpg', 'A/普通_other/03.jpg'] },
      ])(
        '(a) does not block on same-prefix sibling directories for $workDir',
        async ({ workDir, siblingFiles }) => {
          const f = await seedWorkWithUnindexedSecondFile({
            label: workDir,
            creatorRel: 'A',
            workRel: workDir,
            ownFileRel: `${workDir}/01.jpg`,
            externalFileRel: `${workDir}/unindexed.txt`,
          });

          const siblings: Array<{ abs: string; bytes: string; postId: number; imageId: number }> = [];
          for (const sibRel of siblingFiles) {
            const sibAbs = path.join(config.galleryRoot, ...sibRel.split('/'));
            const sibBytes = `sibling-bytes:${sibRel}`;
            await writeFile(sibAbs, sibBytes);
            const { externalPostId, externalImageId } = f.attachExternalPost({
              relativePath: sibRel,
              absolutePath: sibAbs,
            });
            siblings.push({ abs: sibAbs, bytes: sibBytes, postId: externalPostId, imageId: externalImageId });
          }

          await trashCleanly(f.workId);
          const permPreview = await service.preview(f.workId, 'permanent');
          expect(permPreview.blockers).toEqual([]);
          expect(permPreview.canExecute).toBe(true);
          const result = await service.execute(f.workId, permPreview.previewToken);
          expect(result).toMatchObject({ state: 'completed', filesRemoved: true });

          await expect(fs.stat(f.workAbs)).rejects.toMatchObject({ code: 'ENOENT' });
          for (const sib of siblings) {
            expect(await fs.readFile(sib.abs, 'utf8')).toBe(sib.bytes);
            expectExternalPostIntact(sib.postId, sib.imageId);
          }
        },
      );

      it('(b) does not block on a different volume with identical relative path, while still blocking same volume on Vol 2', async () => {
        const vol2Root = path.join(root, 'gallery-vol2');
        await fs.mkdir(vol2Root, { recursive: true });
        const { computeCanonicalRootKey, normalizeVolumeRootPath } = await import(
          '../src/db/storage-volume-bootstrap.js'
        );
        const { volumeRegistryService } = await import(
          '../src/services/volume-registry-service.js'
        );

        const vol1Uuid = randomUUID();
        const vol2Uuid = randomUUID();
        db.prepare(
          `UPDATE storage_volumes
           SET volume_uuid = ?, root_path = ?, canonical_root_key = ?,
               is_enabled = 1, is_writable = 1, access_mode = 'read_write'
           WHERE id = 1`,
        ).run(
          vol1Uuid,
          normalizeVolumeRootPath(config.galleryRoot),
          computeCanonicalRootKey(config.galleryRoot),
        );
        db.prepare(
          `INSERT INTO storage_volumes(
             id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key,
             is_primary, is_enabled, is_writable, is_default_ingest_target, access_mode, sort_order
           ) VALUES(2, ?, 'vol-2', 'Archive B', 'local', ?, ?, 0, 1, 1, 0, 'read_write', 1)`,
        ).run(
          vol2Uuid,
          normalizeVolumeRootPath(vol2Root),
          computeCanonicalRootKey(vol2Root),
        );
        volumeRegistryService.invalidateCache();

        // Vol 1 Work at A/📷 with 01.jpg (owned) and 02.jpg (unindexed on Vol 1).
        const vol1Case: DirectoryCase = {
          label: 'vol1-emoji',
          creatorRel: 'A',
          workRel: 'A/📷',
          ownFileRel: 'A/📷/01.jpg',
          externalFileRel: 'A/📷/02.jpg',
        };
        const vol1Fixture = await seedWorkWithUnindexedSecondFile(vol1Case, {
          galleryRoot: config.galleryRoot,
          volumeId: 1,
        });

        const vol2ExternalFolderId = insertFolderRow({
          slug: 'vol2-external-folder',
          name: 'Vol2External',
          folderPath: 'Vol2External',
          role: 'creator',
          volumeId: 2,
        });
        // Vol 2 has an external Post B at the IDENTICAL relative path A/📷/02.jpg!
        const vol2ExternalAbs = path.join(vol2Root, 'A', '📷', '02.jpg');
        const vol2ExternalBytes = 'vol2-external-bytes-untouched';
        await writeFile(vol2ExternalAbs, vol2ExternalBytes);
        const vol2External = vol1Fixture.attachExternalPost({
          relativePath: 'A/📷/02.jpg',
          absolutePath: vol2ExternalAbs,
          folderId: vol2ExternalFolderId,
          volumeId: 2,
        });

        // Vol 1 Work MUST NOT be blocked by Vol 2's image at the identical relative path.
        await trashCleanly(vol1Fixture.workId);
        const permPreview = await service.preview(vol1Fixture.workId, 'permanent');
        expect(permPreview.blockers).toEqual([]);
        expect(permPreview.canExecute).toBe(true);
        const permResult = await service.execute(vol1Fixture.workId, permPreview.previewToken);
        expect(permResult).toMatchObject({ state: 'completed', filesRemoved: true });

        // Vol 1 directory removed; Vol 2 file & external Post remain 100% intact.
        await expect(fs.stat(vol1Fixture.workAbs)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await fs.readFile(vol2ExternalAbs, 'utf8')).toBe(vol2ExternalBytes);
        expectExternalPostIntact(vol2External.externalPostId, vol2External.externalImageId);

        // Positive check on Vol 2 itself: Vol 2 Work at V2/𠮷 IS blocked by an external Post on Vol 2 at V2/𠮷/02.jpg.
        const vol2Fixture = await seedWorkWithUnindexedSecondFile(
          {
            label: 'vol2-extb',
            creatorRel: 'V2',
            workRel: 'V2/𠮷',
            ownFileRel: 'V2/𠮷/01.jpg',
            externalFileRel: 'V2/𠮷/02.jpg',
          },
          { galleryRoot: vol2Root, volumeId: 2 },
        );
        vol2Fixture.attachExternalPost({ volumeId: 2 });
        const vol2Preview = await service.preview(vol2Fixture.workId, 'trash');
        expect(vol2Preview.canExecute).toBe(false);
        expect(vol2Preview.blockers.join(' ')).toContain('未归属于该作品');
      });

      it('(c) does not block legitimate unindexed attachments in emoji/Ext-B directories', async () => {
        const f = await seedWorkWithUnindexedSecondFile(DIRECTORY_CASES[1]!, {
          extraUnindexedFiles: [
            { relativePath: 'A/📷/notes.txt', content: 'attachment note' },
            { relativePath: 'A/📷/sub/readme.md', content: 'nested attachment' },
          ],
        });
        await trashCleanly(f.workId);
        const permPreview = await service.preview(f.workId, 'permanent');
        expect(permPreview.blockers).toEqual([]);
        expect(permPreview.canExecute).toBe(true);
        expect(permPreview.fileCount).toBe(4);
        const result = await service.execute(f.workId, permPreview.previewToken);
        expect(result).toMatchObject({ state: 'completed', filesRemoved: true });
        await expect(fs.stat(f.workAbs)).rejects.toMatchObject({ code: 'ENOENT' });
      });

      it('(d) does not block own-media-only emoji/Ext-B directory (including own media in media_trash_entries)', async () => {
        const dirCase = DIRECTORY_CASES[2]!;
        const f = await seedWorkWithUnindexedSecondFile(dirCase);
        // Attach 02.jpg to the SAME Work's Post A (not an external Post), then soft-trash it via MediaTrashService.
        const stat2 = await fs.stat(f.externalAbs);
        await writeFile(path.join(config.thumbnailsDir, `${dirCase.externalFileRel}.webp`), 't2');
        await writeFile(path.join(config.previewsDir, `${dirCase.externalFileRel}.webp`), 'p2');
        const secondOwnImageId = insertImageRow({
          folderId: f.workFolderId,
          filename: '02.jpg',
          relativePath: dirCase.externalFileRel,
          absolutePath: f.externalAbs,
          fileSize: stat2.size,
          mtimeMs: stat2.mtimeMs,
        });
        db.prepare('INSERT INTO post_items(post_id, image_id, position) VALUES(?, ?, 2)').run(
          f.ownPostId,
          secondOwnImageId,
        );
        const { MediaTrashService } = await import('../src/services/media-trash-service.js');
        await new MediaTrashService().trash(f.ownPostId, secondOwnImageId);

        await trashCleanly(f.workId);
        const permPreview = await service.preview(f.workId, 'permanent');
        expect(permPreview.blockers).toEqual([]);
        expect(permPreview.canExecute).toBe(true);
        const result = await service.execute(f.workId, permPreview.previewToken);
        expect(result).toMatchObject({ state: 'completed', filesRemoved: true });
        await expect(fs.stat(f.workAbs)).rejects.toMatchObject({ code: 'ENOENT' });
      });
    });

    describe('legacy compatibility branch (folders table without volume_id column)', () => {
      it('blocks external media in A/📷/ and A/𠮷/ across all lifecycle points including post-quarantine rollback', async () => {
        const dirCase = DIRECTORY_CASES[1]!;
        const f = await seedWorkWithUnindexedSecondFile(dirCase, {
          legacyNoVolumeColumn: true,
        });
        expect(tableHasColumn(db, 'folders', 'volume_id')).toBe(false);

        // Before trash (with unindexed second file): succeeds
        await trashCleanly(f.workId);

        // Post-quarantine race in legacy non-volume branch
        let attached: { externalPostId: number; externalImageId: number } | undefined;
        const raceService = new WorkRemovalServiceCtor(
          undefined,
          new Deletion({
            afterQuarantine: () => {
              attached = f.attachExternalPost();
            },
          }),
        );
        const permPreview = await raceService.preview(f.workId, 'permanent');
        expect(permPreview.canExecute).toBe(true);
        await expect(
          raceService.execute(f.workId, permPreview.previewToken),
        ).rejects.toThrow('共享引用');
        expect(await fs.readFile(f.ownAbs, 'utf8')).toBe(f.ownBytes);
        expect(await fs.readFile(f.externalAbs, 'utf8')).toBe(f.externalBytes);
        expectExternalPostIntact(attached!.externalPostId, attached!.externalImageId);

        // Now that external Post B exists, permanent preview MUST also block in legacy branch
        const blockedPreview = await raceService.preview(f.workId, 'permanent');
        expect(blockedPreview.canExecute).toBe(false);
        expect(blockedPreview.blockers.join(' ')).toContain('未归属于该作品');
      });

      it('does not falsely block same-prefix sibling directory in legacy compatibility branch', async () => {
        const f = await seedWorkWithUnindexedSecondFile(DIRECTORY_CASES[2]!, {
          legacyNoVolumeColumn: true,
        });
        expect(tableHasColumn(db, 'folders', 'volume_id')).toBe(false);

        const sibRel = 'A/𠮷2/02.jpg';
        const sibAbs = path.join(config.galleryRoot, ...sibRel.split('/'));
        await writeFile(sibAbs, 'legacy-sibling-bytes');
        const sib = f.attachExternalPost({ relativePath: sibRel, absolutePath: sibAbs });

        await trashCleanly(f.workId);
        const permPreview = await service.preview(f.workId, 'permanent');
        expect(permPreview.blockers).toEqual([]);
        expect(permPreview.canExecute).toBe(true);
        const res = await service.execute(f.workId, permPreview.previewToken);
        expect(res).toMatchObject({ state: 'completed', filesRemoved: true });
        expect(await fs.readFile(sibAbs, 'utf8')).toBe('legacy-sibling-bytes');
        expectExternalPostIntact(sib.externalPostId, sib.externalImageId);
      });
    });

    describe('platform branches (win32 vs POSIX) and edge-case boundaries', () => {
      it('win32: matches ASCII case-insensitive, same non-ASCII uppercase, and different non-ASCII case directories', async () => {
        await withPlatform('win32', async () => {
          // 1. ASCII case difference with supplementary-plane Unicode
          const asciiCase = await seedWorkWithUnindexedSecondFile({
            label: 'win32-ascii-case',
            creatorRel: 'CreatorA',
            workRel: 'CreatorA/📷',
            ownFileRel: 'CreatorA/📷/01.jpg',
            externalFileRel: 'CreatorA/📷/02.jpg',
          });
          asciiCase.attachExternalPost({ relativePath: 'creatora/📷/02.jpg' });
          const p1 = await service.preview(asciiCase.workId, 'trash');
          expect(p1.canExecute).toBe(false);
          expect(p1.blockers.join(' ')).toContain('未归属于该作品');

          // 2. Non-ASCII uppercase SAME casing (previously broken on Windows when ownPaths was lowercased via key())
          const sameNonAscii = await seedWorkWithUnindexedSecondFile({
            label: 'win32-same-non-ascii',
            creatorRel: 'B',
            workRel: 'B/Étoile',
            ownFileRel: 'B/Étoile/01.jpg',
            externalFileRel: 'B/Étoile/02.jpg',
          });
          sameNonAscii.attachExternalPost({ relativePath: 'B/Étoile/02.jpg' });
          const p2 = await service.preview(sameNonAscii.workId, 'trash');
          expect(p2.canExecute).toBe(false);
          expect(p2.blockers.join(' ')).toContain('未归属于该作品');

          // 3. Non-ASCII DIFFERENT casing on Windows (Étoile vs étoile)
          const diffNonAscii = await seedWorkWithUnindexedSecondFile({
            label: 'win32-diff-non-ascii',
            creatorRel: 'C',
            workRel: 'C/Étoile',
            ownFileRel: 'C/Étoile/01.jpg',
            externalFileRel: 'C/Étoile/02.jpg',
          });
          diffNonAscii.attachExternalPost({ relativePath: 'C/étoile/02.jpg' });
          const p3 = await service.preview(diffNonAscii.workId, 'trash');
          expect(p3.canExecute).toBe(false);
          expect(p3.blockers.join(' ')).toContain('未归属于该作品');

          // 4. Combined LIKE metacharacters (% _ !) + emoji + non-ASCII case folding
          const wildMix = await seedWorkWithUnindexedSecondFile({
            label: 'win32-like-metachars',
            creatorRel: 'D',
            workRel: 'D/100%_Étoile!_📷',
            ownFileRel: 'D/100%_Étoile!_📷/01.jpg',
            externalFileRel: 'D/100%_Étoile!_📷/02.jpg',
          });
          wildMix.attachExternalPost({ relativePath: 'D/100%_étoile!_📷/02.jpg' });
          const p4 = await service.preview(wildMix.workId, 'trash');
          expect(p4.canExecute).toBe(false);
          expect(p4.blockers.join(' ')).toContain('未归属于该作品');

          // 5. Same LIKE metacharacters sibling MUST NOT falsely block (no wildcard over-matching)
          const wildSibling = await seedWorkWithUnindexedSecondFile({
            label: 'win32-like-sibling',
            creatorRel: 'G',
            workRel: 'G/100%_Étoile!_📷',
            ownFileRel: 'G/100%_Étoile!_📷/01.jpg',
            externalFileRel: 'G/100%_Étoile!_📷/notes.txt',
          });
          const sibAbs = path.join(config.galleryRoot, 'G', '100X_Étoile!_📷', '02.jpg');
          await writeFile(sibAbs, 'sibling-wild');
          wildSibling.attachExternalPost({
            relativePath: 'G/100X_Étoile!_📷/02.jpg',
            absolutePath: sibAbs,
          });
          const p5 = await service.preview(wildSibling.workId, 'trash');
          expect(p5.blockers).toEqual([]);
          expect(p5.canExecute).toBe(true);
        });
      });

      it.each([
        'A\\📷\\02.jpg',
        './A/📷/02.jpg',
        'A/📷//02.jpg',
        'A/other/../📷/02.jpg',
      ])('win32: blocks non-canonical external path %s', async (storedRel) => {
        await withPlatform('win32', async () => {
          const f = await seedWorkWithUnindexedSecondFile(DIRECTORY_CASES[1]!);
          f.attachExternalPost({ relativePath: storedRel });
          const p = await service.preview(f.workId, 'trash');
          expect(p.canExecute, `expected ${storedRel} to block`).toBe(false);
          expect(p.blockers.join(' ')).toContain('未归属于该作品');
        });
      });

      it('win32: does not falsely block dot-dot path that escapes out of target directory', async () => {
        await withPlatform('win32', async () => {
          const escaped = await seedWorkWithUnindexedSecondFile(DIRECTORY_CASES[1]!);
          escaped.attachExternalPost({ relativePath: 'A/📷/../sibling/02.jpg' });
          const pEscaped = await service.preview(escaped.workId, 'trash');
          expect(pEscaped.blockers).toEqual([]);
          expect(pEscaped.canExecute).toBe(true);
        });
      });

      it('POSIX: exact case matches emoji/Ext-B and dot segments, while preserving case sensitivity and literal backslashes', async () => {
        await withPlatform('linux', async () => {
          // 1. Exact case supplementary-plane Unicode blocks on POSIX
          const exactEmoji = await seedWorkWithUnindexedSecondFile(DIRECTORY_CASES[1]!);
          exactEmoji.attachExternalPost({ relativePath: 'A/📷/02.jpg' });
          const p1 = await service.preview(exactEmoji.workId, 'trash');
          expect(p1.canExecute).toBe(false);
          expect(p1.blockers.join(' ')).toContain('未归属于该作品');

          // 2. Non-canonical POSIX dot segment blocks on POSIX
          const dotSeg = await seedWorkWithUnindexedSecondFile({
            label: 'posix-dot-seg',
            creatorRel: 'D',
            workRel: 'D/𠮷',
            ownFileRel: 'D/𠮷/01.jpg',
            externalFileRel: 'D/𠮷/02.jpg',
          });
          dotSeg.attachExternalPost({ relativePath: './D/𠮷//sub/../02.jpg' });
          const p2 = await service.preview(dotSeg.workId, 'trash');
          expect(p2.canExecute).toBe(false);
          expect(p2.blockers.join(' ')).toContain('未归属于该作品');

          // 3. Different ASCII case on POSIX MUST NOT falsely block (POSIX is case-sensitive)
          const diffCase = await seedWorkWithUnindexedSecondFile({
            label: 'posix-diff-case',
            creatorRel: 'CaseA',
            workRel: 'CaseA/📷',
            ownFileRel: 'CaseA/📷/01.jpg',
            externalFileRel: 'CaseA/📷/02.jpg',
          });
          diffCase.attachExternalPost({ relativePath: 'casea/📷/02.jpg' });
          const p3 = await service.preview(diffCase.workId, 'trash');
          expect(p3.blockers).toEqual([]);
          expect(p3.canExecute).toBe(true);

          // 4. Different non-ASCII case on POSIX MUST NOT falsely block
          const diffNonAscii = await seedWorkWithUnindexedSecondFile({
            label: 'posix-diff-non-ascii',
            creatorRel: 'E',
            workRel: 'E/Étoile',
            ownFileRel: 'E/Étoile/01.jpg',
            externalFileRel: 'E/Étoile/02.jpg',
          });
          diffNonAscii.attachExternalPost({ relativePath: 'E/étoile/02.jpg' });
          const p4 = await service.preview(diffNonAscii.workId, 'trash');
          expect(p4.blockers).toEqual([]);
          expect(p4.canExecute).toBe(true);

          // 5. Literal backslash on POSIX is a filename char, NOT a separator
          const literalBackslash = await seedWorkWithUnindexedSecondFile({
            label: 'posix-backslash',
            creatorRel: 'F',
            workRel: 'F/📷',
            ownFileRel: 'F/📷/01.jpg',
            externalFileRel: 'F/📷/02.jpg',
          });
          literalBackslash.attachExternalPost({ relativePath: 'F\\📷\\02.jpg' });
          const p5 = await service.preview(literalBackslash.workId, 'trash');
          expect(p5.blockers).toEqual([]);
          expect(p5.canExecute).toBe(true);
        });
      });

      it('P1-1: blocks ../<root-basename>/... and absolute-inside-root relative_path aliases on both win32 and POSIX, without blocking outside-root paths', async () => {
        const rootBase = path.basename(config.galleryRoot);

        // win32: ../<root-basename>/..., ..\root-basename\..., C:/.../gallery/..., C:\...\gallery\..., and drive-relative /.../gallery/...
        await withPlatform('win32', async () => {
          const winAbsForward = path
            .win32.resolve(config.galleryRoot, 'A/📷/02.jpg')
            .replaceAll('\\', '/');
          const winAbsBackslash = path.win32.resolve(
            config.galleryRoot,
            'A',
            '📷',
            '02.jpg',
          );
          const winDriveRelative = winAbsForward.replace(/^[a-zA-Z]:/, '');

          for (const [idx, alias] of [
            `../${rootBase}/A/📷/02.jpg`,
            `..\\${rootBase}\\A\\📷\\02.jpg`,
            winAbsForward,
            winAbsBackslash,
            winDriveRelative,
          ].entries()) {
            const creator = `W${idx}`;
            const dirCase: DirectoryCase = {
              label: `win32-alias-${idx}`,
              creatorRel: creator,
              workRel: `${creator}/📷`,
              ownFileRel: `${creator}/📷/01.jpg`,
              externalFileRel: `${creator}/📷/02.jpg`,
            };
            const f = await seedWorkWithUnindexedSecondFile(dirCase);
            const aliasForCreator = alias.replace('A/📷', `${creator}/📷`).replace('A\\📷', `${creator}\\📷`);
            f.attachExternalPost({ relativePath: aliasForCreator });
            const p = await service.preview(f.workId, 'trash');
            expect(p.canExecute, `win32 expected alias ${aliasForCreator} to block`).toBe(false);
            expect(p.blockers.join(' ')).toContain('未归属于该作品');
          }

          // Outside-root negative counterexamples on win32 MUST NOT falsely block
          const outsideWin = await seedWorkWithUnindexedSecondFile({
            label: 'win32-outside',
            creatorRel: 'WOut',
            workRel: 'WOut/📷',
            ownFileRel: 'WOut/📷/01.jpg',
            externalFileRel: 'WOut/📷/notes.txt',
          });
          outsideWin.attachExternalPost({
            relativePath: `../other-${rootBase}/WOut/📷/02.jpg`,
          });
          outsideWin.attachExternalPost({
            relativePath: 'Z:/unrelated-root/WOut/📷/03.jpg',
          });
          const pOutWin = await service.preview(outsideWin.workId, 'trash');
          expect(pOutWin.blockers).toEqual([]);
          expect(pOutWin.canExecute).toBe(true);
        });

        // POSIX: ../<root-basename>/... and /.../gallery/...
        await withPlatform('linux', async () => {
          const slashRoot = path.resolve(config.galleryRoot).split(path.sep).join('/');
          const posixRoot = slashRoot.startsWith('/') ? slashRoot : `/${slashRoot}`;
          for (const [creator, alias] of [
            ['P0', `../${rootBase}/P0/📷/02.jpg`],
            ['P1', `${posixRoot}/P1/📷/02.jpg`],
          ] as const) {
            const f = await seedWorkWithUnindexedSecondFile({
              label: `posix-alias-${creator}`,
              creatorRel: creator,
              workRel: `${creator}/📷`,
              ownFileRel: `${creator}/📷/01.jpg`,
              externalFileRel: `${creator}/📷/02.jpg`,
            });
            f.attachExternalPost({ relativePath: alias });
            const p = await service.preview(f.workId, 'trash');
            expect(p.canExecute, `POSIX expected alias ${alias} to block`).toBe(false);
            expect(p.blockers.join(' ')).toContain('未归属于该作品');
          }

          // Outside-root negative counterexamples on POSIX MUST NOT falsely block
          const outsidePosix = await seedWorkWithUnindexedSecondFile({
            label: 'posix-outside',
            creatorRel: 'POut',
            workRel: 'POut/📷',
            ownFileRel: 'POut/📷/01.jpg',
            externalFileRel: 'POut/📷/notes.txt',
          });
          outsidePosix.attachExternalPost({
            relativePath: `../other-${rootBase}/POut/📷/02.jpg`,
          });
          outsidePosix.attachExternalPost({
            relativePath: '/unrelated-root/POut/📷/03.jpg',
          });
          const pOutPosix = await service.preview(outsidePosix.workId, 'trash');
          expect(pOutPosix.blockers).toEqual([]);
          expect(pOutPosix.canExecute).toBe(true);
        });
      });

      it('P2-2: buildWindowsNonAsciiLikePattern emits single-char "_" for ordinary non-ASCII cased scripts (no "%" wildcard explosion)', () => {
        expect(buildWindowsNonAsciiLikePatternFn('Алиса/Косплей/')).toBe('_____/_______/%');
        expect(buildWindowsNonAsciiLikePatternFn('A/Étoile/')).toBe('A/_toile/%');
        expect(buildWindowsNonAsciiLikePatternFn('A/ა/')).toBe('A/_/%');
        expect(buildWindowsNonAsciiLikePatternFn('A/𐐀/')).toBe('A/_/%');
        expect(buildWindowsNonAsciiLikePatternFn('A/İ/')).toBe('A/%/%');
        expect(buildWindowsNonAsciiLikePatternFn('A/İİ/')).toBe('A/%/%');
        expect(buildWindowsNonAsciiLikePatternFn('A/!%İ/')).toBe('A/!!!%%/%');
        expect(buildWindowsNonAsciiLikePatternFn('D/100%_Étoile!_📷/')).toBe(
          'D/100!%!__toile!!!_📷/%',
        );
        expect(buildWindowsNonAsciiLikePatternFn('A/📷/')).toBeNull();
        expect(buildWindowsNonAsciiLikePatternFn('A/𠮷/')).toBeNull();
        expect(buildWindowsNonAsciiLikePatternFn('A/普通/')).toBeNull();
      });

      it('P2-3: win32 handles reverse non-ASCII case, Kelvin sign, Turkish İ, Georgian Mkhedruli/Mtavruli, and supplementary-plane cased letters', async () => {
        await withPlatform('win32', async () => {
          const cases: Array<{
            creator: string;
            workDir: string;
            externalRel: string;
          }> = [
            // Lowercase non-ASCII in prefix vs uppercase in relative_path
            { creator: 'U1', workDir: 'étoile', externalRel: 'U1/Étoile/02.jpg' },
            // Kelvin sign (U+212A) both directions
            { creator: 'U2', workDir: 'k', externalRel: 'U2/K/02.jpg' },
            { creator: 'U3', workDir: 'K', externalRel: 'U3/k/02.jpg' },
            // Turkish dotted İ (U+0130 <-> i + U+0307) both directions
            { creator: 'U4', workDir: 'İ', externalRel: 'U4/i\u0307/02.jpg' },
            { creator: 'U5', workDir: 'i\u0307', externalRel: 'U5/İ/02.jpg' },
            // Georgian Mkhedruli (U+10D0) <-> Mtavruli (U+1C90) both directions
            { creator: 'U6', workDir: 'ა', externalRel: 'U6/Ა/02.jpg' },
            { creator: 'U7', workDir: 'Ა', externalRel: 'U7/ა/02.jpg' },
            // Supplementary-plane cased Deseret letters (U+10400 <-> U+10428) both directions
            { creator: 'U8', workDir: '𐐀', externalRel: 'U8/𐐨/02.jpg' },
            { creator: 'U9', workDir: '𐐨', externalRel: 'U9/𐐀/02.jpg' },
            // Cyrillic multi-character cased path
            { creator: 'Алиса', workDir: 'Косплей', externalRel: 'алиса/косплей/02.jpg' },
          ];

          for (const c of cases) {
            const workRel = `${c.creator}/${c.workDir}`;
            const f = await seedWorkWithUnindexedSecondFile({
              label: `win32-unicode-case-${workRel}`,
              creatorRel: c.creator,
              workRel,
              ownFileRel: `${workRel}/01.jpg`,
              externalFileRel: `${workRel}/02.jpg`,
            });
            f.attachExternalPost({ relativePath: c.externalRel });
            const p = await service.preview(f.workId, 'trash');
            expect(p.canExecute, `expected ${workRel} to match ${c.externalRel}`).toBe(false);
            expect(p.blockers.join(' ')).toContain('未归属于该作品');
          }
        });
      });

      it('P2-4: orphan/NULL folder_id image row fails closed on primary volume (Vol 1) without falsely blocking Vol 2', async () => {
        const vol2Root = path.join(root, 'gallery-vol2-orphan');
        await fs.mkdir(vol2Root, { recursive: true });
        const { computeCanonicalRootKey, normalizeVolumeRootPath } = await import(
          '../src/db/storage-volume-bootstrap.js'
        );
        const { volumeRegistryService } = await import(
          '../src/services/volume-registry-service.js'
        );

        db.prepare(
          `UPDATE storage_volumes
           SET volume_uuid = ?, root_path = ?, canonical_root_key = ?,
               is_enabled = 1, is_writable = 1, access_mode = 'read_write'
           WHERE id = 1`,
        ).run(
          randomUUID(),
          normalizeVolumeRootPath(config.galleryRoot),
          computeCanonicalRootKey(config.galleryRoot),
        );
        db.prepare(
          `INSERT INTO storage_volumes(
             id, volume_uuid, slug, display_name, driver_kind, root_path, canonical_root_key,
             is_primary, is_enabled, is_writable, is_default_ingest_target, access_mode, sort_order
           ) VALUES(2, ?, 'vol-2', 'Archive B', 'local', ?, ?, 0, 1, 1, 0, 'read_write', 1)`,
        ).run(
          randomUUID(),
          normalizeVolumeRootPath(vol2Root),
          computeCanonicalRootKey(vol2Root),
        );
        volumeRegistryService.invalidateCache();

        // Vol 1 Work at O1/📷
        const vol1Fixture = await seedWorkWithUnindexedSecondFile(
          {
            label: 'vol1-orphan',
            creatorRel: 'O1',
            workRel: 'O1/📷',
            ownFileRel: 'O1/📷/01.jpg',
            externalFileRel: 'O1/📷/02.jpg',
          },
          { galleryRoot: config.galleryRoot, volumeId: 1 },
        );
        // Vol 2 Work at O2/📷
        const vol2Fixture = await seedWorkWithUnindexedSecondFile(
          {
            label: 'vol2-orphan',
            creatorRel: 'O2',
            workRel: 'O2/📷',
            ownFileRel: 'O2/📷/01.jpg',
            externalFileRel: 'O2/📷/02.jpg',
          },
          { galleryRoot: vol2Root, volumeId: 2 },
        );

        // Insert orphan image rows whose folder_id points to a non-existent folder (LEFT JOIN yields f.volume_id IS NULL)
        db.exec('PRAGMA foreign_keys = OFF');
        try {
          insertImageRow({
            folderId: 999999,
            filename: '02.jpg',
            relativePath: 'O1/📷/02.jpg',
            absolutePath: vol1Fixture.externalAbs,
            fileSize: 10,
            mtimeMs: 1,
          });
          insertImageRow({
            folderId: 999999,
            filename: '02.jpg',
            relativePath: 'O2/📷/02.jpg',
            absolutePath: vol2Fixture.externalAbs,
            fileSize: 10,
            mtimeMs: 1,
          });
        } finally {
          db.exec('PRAGMA foreign_keys = ON');
        }

        // Vol 1 MUST fail closed on orphan row (COALESCE(NULL, 1) = 1)
        const pVol1 = await service.preview(vol1Fixture.workId, 'trash');
        expect(pVol1.canExecute).toBe(false);
        expect(pVol1.blockers.join(' ')).toContain('未归属于该作品');

        // Vol 2 MUST NOT be falsely blocked by orphan row defaulting to PRIMARY_VOLUME_ID (COALESCE(NULL, 1) != 2)
        const pVol2 = await service.preview(vol2Fixture.workId, 'trash');
        expect(pVol2.blockers).toEqual([]);
        expect(pVol2.canExecute).toBe(true);
      });

      it('[PR53-P2-1] uses covering index sqlite_autoindex_images_1 in Step 1 without scanning folders across all images', async () => {
        const vol1Fixture = await seedWorkWithUnindexedSecondFile(
          {
            label: 'vol1-eqp',
            creatorRel: 'Eqp1',
            workRel: 'Eqp1/📷',
            ownFileRel: 'Eqp1/📷/01.jpg',
            externalFileRel: 'Eqp1/📷/02.jpg',
          },
          { galleryRoot: config.galleryRoot, volumeId: 1 },
        );
        const capturedQueries: Array<{ sql: string; args: unknown[] }> = [];
        const realPrepare = db.prepare.bind(db);
        const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
          const stmt = realPrepare(sql);
          if (/SELECT\s+id,\s*relative_path\s+FROM\s+images\s+WHERE/i.test(sql)) {
            const realIterate = stmt.iterate.bind(stmt);
            stmt.iterate = ((...args: unknown[]) => {
              capturedQueries.push({ sql, args });
              return realIterate(...args);
            }) as typeof stmt.iterate;
          }
          return stmt;
        }) as typeof db.prepare);

        try {
          const preview = await service.preview(vol1Fixture.workId, 'trash');
          expect(preview.canExecute).toBe(true);
        } finally {
          spy.mockRestore();
        }

        expect(capturedQueries.length).toBeGreaterThanOrEqual(1);
        const step1 = capturedQueries[0]!;
        expect(step1.sql).not.toMatch(/JOIN\s+folders/i);
        const plan = db
          .prepare(`EXPLAIN QUERY PLAN ${step1.sql}`)
          .all(...(step1.args as Array<string | number>)) as Array<{ detail: string }>;
        const details = plan.map((row) => row.detail).join(' | ');
        expect(details).toContain('USING COVERING INDEX');
        expect(details).not.toMatch(/\bfolders\b/i);
      });
    });
  },
);
