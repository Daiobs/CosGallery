import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { assertPathNotRemoved, assertWorkNotRemoved } from './work-removal-guards.js';
import { assertCreatorVolumeInvariants, PRIMARY_VOLUME_ID, resolveVolumeIdByRootPath } from '../db/storage-volume-bootstrap.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import { canonicalizeLocalIngestPathSync } from '../utils/local-ingest-paths.js';
import { invalidateGalleryStatisticsCache } from './gallery-statistics-cache.js';

function normalizeRelativeSlashPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function foldAscii(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function joinFolderAndWorkRelativePath(folderNorm: string, workNorm: string): string {
  if (!folderNorm || !workNorm) return '';
  if (
    workNorm.length > folderNorm.length &&
    foldAscii(workNorm.slice(0, folderNorm.length + 1)) === `${foldAscii(folderNorm)}/`
  ) {
    const child = workNorm.slice(folderNorm.length + 1);
    return child ? `${folderNorm}/${child}` : '';
  }
  return `${folderNorm}/${workNorm}`;
}

export type LocalIdentityInput = {
  creatorId: number; rootPath: string; creatorFolderName: string; absolutePath: string;
  relativePath: string; title: string; workId?: number; sourceWorkId?: number;
  sameAsLocalId?: number; reason: string; key: string; localOnly?: boolean; acceptExistingVersion?: boolean;
};

/** Explicit identity writes. No file operations and no execution-history rewriting. */
export class WorkIdentityService {
  constructor(private readonly database: DatabaseSync) {}

  private transaction<T>(action: () => T): T {
    // Reserve the top-level writer before reading identity. A deferred SAVEPOINT
    // can otherwise fail its read-to-write upgrade immediately when the catalog
    // worker owns the writer, despite busy_timeout. Preserve caller transactions.
    const ownWriteTransaction = !this.database.isTransaction;
    this.database.exec(ownWriteTransaction ? 'BEGIN IMMEDIATE' : 'SAVEPOINT local_identity');
    try {
      const result = action();
      this.database.exec(ownWriteTransaction ? 'COMMIT' : 'RELEASE local_identity');
      invalidateGalleryStatisticsCache();
      return result;
    } catch (error) {
      this.database.exec(ownWriteTransaction ? 'ROLLBACK' : 'ROLLBACK TO local_identity; RELEASE local_identity');
      throw error;
    }
  }

  private decision(key: string, kind: string, workId: number | null, localId: number | null,
    sourceId: number | null, reason: string, payload: unknown): number {
    if (!key.trim() || !reason.trim()) throw new Error('An explicit decision key and reason are required');
    const serialized = JSON.stringify(payload);
    const old = this.database.prepare('SELECT * FROM archive_catalog_work_decisions WHERE decision_key=?')
      .get(key) as { id: number; payload_json: string; state: string } | undefined;
    if (old) {
      if (old.payload_json !== serialized || old.state !== 'active') throw new Error('Decision key was already used with different or revoked content');
      return old.id;
    }
    return Number(this.database.prepare(`INSERT INTO archive_catalog_work_decisions
      (decision_key,kind,work_id,local_work_id,source_work_id,reason,payload_json) VALUES(?,?,?,?,?,?,?)`)
      .run(key,kind,workId,localId,sourceId,reason,serialized).lastInsertRowid);
  }

  registerLocal(input: LocalIdentityInput): { workId: number; localWorkId: number; decisionId: number } {
    if (!input.title.trim() || !input.reason.trim() || !input.key.trim()) throw new Error('Title, reason and key are required');
    return this.transaction(() => {
      assertPathNotRemoved(this.database, input.absolutePath);
      const old = this.database.prepare('SELECT * FROM archive_catalog_work_decisions WHERE decision_key=?')
        .get(input.key) as { work_id: number; local_work_id: number; id: number; payload_json: string; state: string } | undefined;
      if (old) {
        assertWorkNotRemoved(this.database, old.work_id);
        if (old.payload_json !== JSON.stringify(input) || old.state !== 'active') throw new Error('Admission identity content changed; a new confirmation is required');
        return { workId: old.work_id, localWorkId: old.local_work_id, decisionId: old.id };
      }
      const creator = this.database.prepare('SELECT id FROM archive_catalog_creators WHERE id=? AND is_active=1').get(input.creatorId);
      if (!creator) throw new Error('Active canonical creator not found');
      let workId = input.workId;
      if (input.sourceWorkId !== undefined) {
        const source = this.database.prepare('SELECT work_id FROM archive_catalog_source_works WHERE id=?').get(input.sourceWorkId) as {work_id:number}|undefined;
        if (!source || (workId !== undefined && workId !== source.work_id)) throw new Error('Existing Work merge is not supported');
        workId = source.work_id;
      }
      if (input.sameAsLocalId !== undefined) {
        const same = this.database.prepare('SELECT work_id FROM archive_catalog_local_works WHERE id=?').get(input.sameAsLocalId) as {work_id:number|null}|undefined;
        if (!same?.work_id || (workId !== undefined && workId !== same.work_id)) throw new Error('Same-work reference conflicts with existing identity');
        workId = same.work_id;
      }
      if (workId !== undefined) {
        assertWorkNotRemoved(this.database, workId);
        if (!this.database.prepare('SELECT id FROM archive_catalog_works WHERE id=? AND creator_id=?').get(workId,input.creatorId)) throw new Error('Work belongs to a different creator');
      } else workId = Number(this.database.prepare("INSERT INTO archive_catalog_works(creator_id,display_title,title_policy) VALUES(?,?,'manual')").run(input.creatorId,input.title).lastInsertRowid);
      const creatorPath = path.resolve(input.rootPath,input.creatorFolderName);
      const relative = input.relativePath.replaceAll('\\','/').replace(new RegExp('^' + input.creatorFolderName.replace(/[.*+?^${}()|[\]\\]/g,'\\$&') + '/'),'');
      if (relative.includes('/') || relative === '..' || path.resolve(creatorPath,relative) !== path.resolve(input.absolutePath)) throw new Error('Only an explicit direct work directory can be registered');
      const resolvedRoot = path.resolve(input.rootPath);
      const volumeId = resolveVolumeIdByRootPath(this.database, resolvedRoot).volumeId;
      const folder = (
        this.database.prepare(
          'SELECT id,creator_id FROM archive_catalog_local_creator_folders WHERE volume_id=? AND relative_path=? AND is_active=1 LIMIT 1'
        ).get(volumeId, input.creatorFolderName) ??
        this.database.prepare(
          'SELECT id,creator_id FROM archive_catalog_local_creator_folders WHERE root_path=? AND relative_path=? ORDER BY is_active DESC, id DESC LIMIT 1'
        ).get(resolvedRoot, input.creatorFolderName)
      ) as {id:number;creator_id:number|null}|undefined;
      if (folder && folder.creator_id !== input.creatorId) throw new Error('Creator directory is already owned by another identity');
      if (!folder) {
        assertCreatorVolumeInvariants(this.database, {
          creatorId: input.creatorId,
          volumeId,
          relativePath: input.creatorFolderName,
          allowTransitionalManualAdmission: true
        });
      }
      const folderId = folder?.id ?? Number(this.database.prepare(`INSERT INTO archive_catalog_local_creator_folders
        (volume_id,creator_id,root_path,relative_path,absolute_path,folder_name,match_status,match_method,scanned_at)
        VALUES(?,?,?,?,?,?,'matched','manual-admission',CURRENT_TIMESTAMP)`).run(volumeId,input.creatorId,resolvedRoot,input.creatorFolderName,creatorPath,input.creatorFolderName).lastInsertRowid);
      const existing = this.database.prepare('SELECT id,work_id FROM archive_catalog_local_works WHERE local_creator_folder_id=? AND relative_path=?').get(folderId,relative) as {id:number;work_id:number|null}|undefined;
      if (existing) throw new Error('Target local directory already has an identity; use its existing plan');
      const localId = Number(this.database.prepare(`INSERT INTO archive_catalog_local_works
        (local_creator_folder_id,work_id,relative_path,absolute_path,folder_name,match_status,match_method,scanned_at,identity_policy,provenance_json)
        VALUES(?,?,?,?,?,'matched','manual-admission',CURRENT_TIMESTAMP,?,?)`).run(folderId,workId,relative,path.resolve(input.absolutePath),relative,input.localOnly?'local_only':'manual',JSON.stringify({origin:'local-admission',key:input.key,acceptExistingVersion:input.acceptExistingVersion===true})).lastInsertRowid);
      this.database.prepare("UPDATE archive_catalog_works SET title_policy='manual' WHERE id=?").run(workId);
      const decisionId = this.decision(input.key,'same_work',workId,localId,input.sourceWorkId??null,input.reason,input);
      return {workId,localWorkId:localId,decisionId};
    });
  }

  attachPost(localWorkId: number, postId: number): void {
    this.transaction(() => {
      const hasVolumeId =
        tableHasColumn(this.database, 'folders', 'volume_id') &&
        tableHasColumn(this.database, 'archive_catalog_local_creator_folders', 'volume_id');
      const post = this.database
        .prepare(
          `SELECT p.id,
                  p.folder_id,
                  p.source_path,
                  pf.role AS folder_role
                  ${hasVolumeId ? ', pf.volume_id AS folder_volume_id' : ''}
           FROM posts p
           JOIN folders pf ON pf.id = p.folder_id
           WHERE p.id = ?
             AND p.is_deleted = 0
             AND p.is_trashed = 0`
        )
        .get(postId) as
        | {
            id: number;
            folder_id: number;
            source_path: string;
            folder_role: string;
            folder_volume_id?: number;
          }
        | undefined;
      if (!post || post.folder_role !== 'normal') throw new Error('Usable Post not found');

      const local = this.database
        .prepare(
          `SELECT lw.id,
                  lw.work_id,
                  lw.post_id,
                  lw.is_active AS local_active,
                  lw.match_status AS local_match_status,
                  lw.relative_path AS work_relative_path,
                  lw.absolute_path,
                  lf.id AS local_folder_id,
                  lf.root_path,
                  lf.relative_path AS folder_relative_path,
                  lf.creator_id AS folder_creator_id,
                  lf.gallery_folder_id,
                  lf.is_active AS folder_active,
                  lf.match_status AS folder_match_status,
                  w.creator_id AS work_creator_id
                  ${hasVolumeId ? ', lf.volume_id AS local_volume_id' : ''}
           FROM archive_catalog_local_works lw
           JOIN archive_catalog_local_creator_folders lf ON lf.id = lw.local_creator_folder_id
           LEFT JOIN archive_catalog_works w ON w.id = lw.work_id
           WHERE lw.id = ?`
        )
        .get(localWorkId) as
        | {
            id: number;
            work_id: number | null;
            post_id: number | null;
            local_active: number;
            local_match_status: string;
            work_relative_path: string;
            absolute_path: string;
            local_folder_id: number;
            root_path: string;
            folder_relative_path: string;
            folder_creator_id: number | null;
            gallery_folder_id: number | null;
            folder_active: number;
            folder_match_status: string;
            work_creator_id: number | null;
            local_volume_id?: number;
          }
        | undefined;

      if (
        !local ||
        local.work_id === null ||
        local.local_active !== 1 ||
        local.local_match_status !== 'matched' ||
        local.folder_active !== 1 ||
        local.folder_match_status !== 'matched' ||
        local.folder_creator_id === null ||
        local.work_creator_id !== local.folder_creator_id
      ) {
        throw new Error('Verified active matched local copy is required before attaching Post');
      }
      if (local.post_id !== null && local.post_id !== postId) {
        throw new Error('Local Post identity conflict');
      }
      if (hasVolumeId && local.local_volume_id !== post.folder_volume_id) {
        throw new Error('Post storage volume does not match local copy volume');
      }
      if (local.gallery_folder_id === null || local.gallery_folder_id !== post.folder_id) {
        throw new Error('Post gallery folder does not match local creator folder');
      }
      const competingOwner = this.database
        .prepare(
          `SELECT id
           FROM archive_catalog_local_creator_folders
           WHERE gallery_folder_id = ?
             AND id <> ?
             AND is_active = 1
             AND match_status = 'matched'
             AND creator_id IS NOT NULL
             AND creator_id <> ?
           LIMIT 1`
        )
        .get(post.folder_id, local.local_folder_id, local.folder_creator_id);
      if (competingOwner) {
        throw new Error('Post gallery folder is ambiguously owned by multiple creators');
      }

      const postNorm = normalizeRelativeSlashPath(post.source_path);
      let canonicalRoot = local.root_path;
      let canonicalAbs = local.absolute_path;
      let canonicalFolderRel = local.folder_relative_path;
      try {
        const nextRoot = canonicalizeLocalIngestPathSync(local.root_path);
        const nextAbs = canonicalizeLocalIngestPathSync(local.absolute_path);
        const nextFolderRel = local.folder_relative_path
          ? path.relative(
              nextRoot,
              canonicalizeLocalIngestPathSync(path.resolve(local.root_path, local.folder_relative_path))
            )
          : local.folder_relative_path;
        canonicalRoot = nextRoot;
        canonicalAbs = nextAbs;
        canonicalFolderRel = nextFolderRel;
      } catch {
        // Fall back to stored paths together when running against virtual/unmounted paths in unit tests.
      }
      const absRelNorm = normalizeRelativeSlashPath(path.relative(canonicalRoot, canonicalAbs));
      const folderRelNorm = normalizeRelativeSlashPath(canonicalFolderRel);
      const workRelNorm = normalizeRelativeSlashPath(local.work_relative_path);
      const joinedRelNorm = joinFolderAndWorkRelativePath(folderRelNorm, workRelNorm);
      if (!postNorm || absRelNorm !== postNorm || (joinedRelNorm && joinedRelNorm !== postNorm)) {
        throw new Error('Post path does not match the explicit local copy');
      }

      const slashVariants = [
        postNorm,
        `${postNorm}/`,
        postNorm.replaceAll('/', '\\'),
        `${postNorm.replaceAll('/', '\\')}\\`
      ];
      const readableMatches = this.database
        .prepare(
          `SELECT id
           FROM posts
           WHERE folder_id = ?
             AND is_deleted = 0
             AND is_trashed = 0
             AND source_path IN (?, ?, ?, ?)`
        )
        .all(post.folder_id, ...slashVariants) as Array<{ id: number }>;
      if (readableMatches.length !== 1 || Number(readableMatches[0]?.id) !== postId) {
        throw new Error('Target directory does not map to a unique readable Post');
      }

      assertWorkNotRemoved(this.database, local.work_id);
      if (
        this.database
          .prepare('SELECT id FROM archive_catalog_local_works WHERE post_id = ? AND id <> ?')
          .get(postId, localWorkId)
      ) {
        throw new Error('Post already belongs to another local copy');
      }
      this.database
        .prepare(
          `UPDATE archive_catalog_local_works
           SET post_id = ?,
               identity_policy = CASE WHEN identity_policy = 'auto' THEN 'manual' ELSE identity_policy END
           WHERE id = ?`
        )
        .run(postId, localWorkId);
      const activeCount = this.database
        .prepare('SELECT COUNT(*) n FROM archive_catalog_local_works WHERE work_id = ? AND is_active = 1')
        .get(local.work_id) as { n: number };
      if (activeCount.n === 1) {
        this.database
          .prepare(
            `UPDATE archive_catalog_works
             SET primary_local_work_id = COALESCE(primary_local_work_id, ?),
                 title_policy = 'manual'
             WHERE id = ?`
          )
          .run(localWorkId, local.work_id);
      } else {
        this.database
          .prepare("UPDATE archive_catalog_works SET title_policy = 'manual' WHERE id = ? AND title_policy = 'auto'")
          .run(local.work_id);
      }
    });
  }

  /**
   * Fail-closed attempt to bind an active matched `post_id IS NULL` local copy to its unique
   * same-volume, same-folder visible Post backed by usable indexed media. Never writes
   * `archive_catalog_work_decisions` (preserving legacy coverage semantics) and returns `false`
   * on any missing index, ambiguity, occupancy conflict, or removed Work.
   */
  tryAttachUniqueUsablePost(localWorkId: number): boolean {
    const hasVolumeId =
      tableHasColumn(this.database, 'folders', 'volume_id') &&
      tableHasColumn(this.database, 'archive_catalog_local_creator_folders', 'volume_id');
    const row = this.database
      .prepare(
        `SELECT lw.id AS local_work_id,
                lw.work_id,
                lw.post_id,
                lw.identity_policy,
                lw.local_creator_folder_id,
                lw.is_active AS local_active,
                lw.match_status AS local_match_status,
                lw.relative_path AS work_rel,
                lf.gallery_folder_id,
                lf.is_active AS folder_active,
                lf.match_status AS folder_match_status,
                lf.root_path AS folder_root_path,
                lf.relative_path AS folder_rel,
                w.primary_local_work_id
                ${hasVolumeId ? ', lf.volume_id AS local_volume_id' : ''}
         FROM archive_catalog_local_works lw
         JOIN archive_catalog_local_creator_folders lf ON lf.id = lw.local_creator_folder_id
         JOIN archive_catalog_works w ON w.id = lw.work_id
         WHERE lw.id = ?`
      )
      .get(localWorkId) as
      | {
          local_work_id: number;
          work_id: number | null;
          post_id: number | null;
          identity_policy: string;
          local_creator_folder_id: number;
          local_active: number;
          local_match_status: string;
          work_rel: string;
          gallery_folder_id: number | null;
          folder_active: number;
          folder_match_status: string;
          folder_root_path: string;
          folder_rel: string;
          primary_local_work_id: number | null;
          local_volume_id?: number;
        }
      | undefined;
    if (
      !row ||
      row.post_id !== null ||
      row.identity_policy !== 'auto' ||
      row.work_id === null ||
      row.local_active !== 1 ||
      row.local_match_status !== 'matched' ||
      row.folder_active !== 1 ||
      row.folder_match_status !== 'matched' ||
      row.gallery_folder_id === null ||
      (row.primary_local_work_id !== null && Number(row.primary_local_work_id) !== localWorkId)
    ) {
      return false;
    }

    // Never auto-attach a local copy that is still inside an unfinished LocalFolderAdmissionService item
    // (e.g. move_intent / files_verified / needs_review before LocalFolderAdmissionService explicitly attaches).
    if (tableExists(this.database, 'archive_local_admission_items')) {
      const pendingAdmission = this.database
        .prepare("SELECT 1 FROM archive_local_admission_items WHERE local_work_id = ? AND state <> 'completed' LIMIT 1")
        .get(localWorkId);
      if (pendingAdmission) return false;
    }

    // Fail-closed parity with migration 000043: never auto-promote multi-active-copy Works.
    const activeCopyCount = Number(
      (
        this.database
          .prepare('SELECT COUNT(*) AS cnt FROM archive_catalog_local_works WHERE work_id = ? AND is_active = 1')
          .get(row.work_id) as { cnt: number }
      ).cnt
    );
    if (activeCopyCount !== 1) return false;

    let canonicalFolderRel = row.folder_rel;
    try {
      const nextRoot = canonicalizeLocalIngestPathSync(row.folder_root_path);
      const nextFolder = canonicalizeLocalIngestPathSync(path.resolve(row.folder_root_path, row.folder_rel));
      canonicalFolderRel = path.relative(nextRoot, nextFolder);
    } catch {
      // Fall back to stored folder_rel for virtual/unmounted paths.
    }
    const folderNorm = normalizeRelativeSlashPath(canonicalFolderRel);
    const workNorm = normalizeRelativeSlashPath(row.work_rel);
    if (!folderNorm || !workNorm) return false;
    const canonicalSourcePath = joinFolderAndWorkRelativePath(folderNorm, workNorm);
    if (!canonicalSourcePath) return false;
    const asciiFoldedSourcePath = foldAscii(canonicalSourcePath);
    const unicodeFoldedSourcePath = canonicalSourcePath.toLowerCase();
    const slashVariants = [
      canonicalSourcePath,
      `${canonicalSourcePath}/`,
      canonicalSourcePath.replaceAll('/', '\\'),
      `${canonicalSourcePath.replaceAll('/', '\\')}\\`
    ];
    const volumeId = row.local_volume_id ?? PRIMARY_VOLUME_ID;
    const posts = this.database
      .prepare(
        `SELECT p.id
         FROM posts p
         JOIN folders pf ON pf.id = p.folder_id
         WHERE p.folder_id = ?
           AND pf.role = 'normal'
           ${hasVolumeId ? 'AND pf.volume_id = ?' : ''}
           AND p.is_deleted = 0
           AND p.deleted_at IS NULL
           AND p.is_trashed = 0
           AND p.source_path IN (?, ?, ?, ?)`
      )
      .all(...(hasVolumeId ? [row.gallery_folder_id, volumeId, ...slashVariants] : [row.gallery_folder_id, ...slashVariants])) as Array<{ id: number }>;
    if (posts.length !== 1) return false;

    const postId = Number(posts[0]!.id);
    // Reject any competing visible Post on the same volume using SQLite's own lower() on BOTH sides
    // (hitting partial expression index idx_posts_visible_folded_source_path in O(log P) AND staying
    // consistent on non-ASCII uppercase characters like full-width CJK / accented letters).
    const competingPost = this.database
      .prepare(
        `SELECT p.id
         FROM posts p
         JOIN folders pf ON pf.id = p.folder_id
         WHERE p.id <> ?
           ${hasVolumeId ? 'AND pf.volume_id = ?' : ''}
           AND p.is_deleted = 0
           AND p.deleted_at IS NULL
           AND p.is_trashed = 0
           AND lower(trim(replace(p.source_path, char(92), '/'), '/')) = lower(?)
         LIMIT 1`
      )
      .get(...(hasVolumeId ? [postId, volumeId, canonicalSourcePath] : [postId, canonicalSourcePath]));
    if (competingPost) return false;

    // Reject if another active local work in the same creator folder folds to the same expected path.
    const siblingLocals = this.database
      .prepare(
        `SELECT id, relative_path
         FROM archive_catalog_local_works
         WHERE local_creator_folder_id = ?
           AND is_active = 1
           AND id <> ?`
      )
      .all(row.local_creator_folder_id, localWorkId) as Array<{ id: number; relative_path: string }>;
    for (const sib of siblingLocals) {
      const sibWorkNorm = normalizeRelativeSlashPath(sib.relative_path);
      const sibCanonical = joinFolderAndWorkRelativePath(folderNorm, sibWorkNorm);
      if (
        sibCanonical &&
        (foldAscii(sibCanonical) === asciiFoldedSourcePath || sibCanonical.toLowerCase() === unicodeFoldedSourcePath)
      ) {
        return false;
      }
    }

    const occupied = this.database
      .prepare('SELECT id FROM archive_catalog_local_works WHERE post_id = ? AND id <> ? LIMIT 1')
      .get(postId, localWorkId);
    if (occupied) return false;

    const hasMediaTrash = tableExists(this.database, 'media_trash_entries');
    const usableMedia = this.database
      .prepare(
        `SELECT 1
         FROM post_items pi
         CROSS JOIN images img ON img.id = pi.image_id
         JOIN folders mf ON mf.id = img.folder_id
         WHERE pi.post_id = ?
           ${hasVolumeId ? 'AND mf.volume_id = ?' : ''}
           AND img.is_deleted = 0
           AND img.deleted_at IS NULL
           AND img.is_trashed = 0
           AND img.media_type IN ('image', 'video')
           AND instr('/' || replace(img.relative_path, char(92), '/'), '/_未支持格式原件/') = 0
           AND instr('/' || replace(img.relative_path, char(92), '/'), '/.local-admission-attachments/') = 0
           ${hasMediaTrash ? 'AND NOT EXISTS (SELECT 1 FROM media_trash_entries mte WHERE mte.image_id = img.id AND mte.active = 1)' : ''}
         LIMIT 1`
      )
      .get(...(hasVolumeId ? [postId, volumeId] : [postId]));
    if (!usableMedia) return false;

    const explicitCover = this.database
      .prepare(
        `SELECT 1
         FROM post_items pi
         JOIN images img ON img.id = pi.image_id
         WHERE pi.post_id = ?
           AND pi.position = 1
           AND img.folder_id = ?
           AND lower(img.filename) IN ('cover.jpg', 'cover.jpeg', 'cover.png', 'cover.webp', 'cover.avif', 'cover.gif')
         LIMIT 1`
      )
      .get(postId, row.gallery_folder_id);
    if (explicitCover) return false;

    try {
      this.attachPost(localWorkId, postId);
      return true;
    } catch {
      return false;
    }
  }

  choosePrimary(localWorkId: number, reason: string): void {
    if (!reason.trim()) throw new Error('Primary choice reason required');
    const local = this.database.prepare('SELECT work_id FROM archive_catalog_local_works WHERE id=? AND is_active=1 AND post_id IS NOT NULL').get(localWorkId) as {work_id:number}|undefined;
    if (!local) throw new Error('Usable indexed local copy required');
    assertWorkNotRemoved(this.database, local.work_id);
    const previous = this.database.prepare('SELECT primary_local_work_id FROM archive_catalog_works WHERE id=?').get(local.work_id) as {primary_local_work_id:number|null};
    if (previous.primary_local_work_id === localWorkId) return;
    this.decision(randomUUID(),'primary_copy',local.work_id,localWorkId,null,reason,{previousLocalId:previous.primary_local_work_id,localWorkId});
    this.database.prepare('UPDATE archive_catalog_works SET primary_local_work_id=? WHERE id=?').run(localWorkId,local.work_id);
    invalidateGalleryStatisticsCache();
  }

  excludeSource(localWorkId: number, sourceWorkId: number, reason: string, key: string): number {
    const local = this.database.prepare('SELECT work_id FROM archive_catalog_local_works WHERE id=?').get(localWorkId) as {work_id:number}|undefined;
    if (!local) throw new Error('Local copy not found');
    const source = this.database.prepare('SELECT work_id FROM archive_catalog_source_works WHERE id=?').get(sourceWorkId) as {work_id:number}|undefined;
    if (!source) throw new Error('Source not found');
    if (source.work_id === local.work_id) throw new Error('Exclusion conflicts with existing identity; revoke or correct the mapping first');
    const decisionId=this.decision(key,'different_work',local.work_id,localWorkId,sourceWorkId,reason,{localWorkId,sourceWorkId,reason});
    this.database.prepare("UPDATE archive_catalog_local_works SET identity_policy='local_only' WHERE id=? AND identity_policy='auto'").run(localWorkId);
    invalidateGalleryStatisticsCache();
    return decisionId;
  }

  bindSource(input: {workId:number;collectionId:number;sourceWorkId:string;reason:string;key:string}): number {
    assertWorkNotRemoved(this.database, input.workId);
    const work = this.database.prepare('SELECT creator_id FROM archive_catalog_works WHERE id=?').get(input.workId) as {creator_id:number}|undefined;
    const collection = this.database.prepare('SELECT creator_id FROM archive_catalog_collections WHERE id=?').get(input.collectionId) as {creator_id:number}|undefined;
    if (!work || !collection || work.creator_id !== collection.creator_id) throw new Error('Source creator conflicts with Work');
    const source = this.database.prepare('SELECT id,work_id FROM archive_catalog_source_works WHERE collection_id=? AND source_work_id=?').get(input.collectionId,input.sourceWorkId) as {id:number;work_id:number}|undefined;
    if (source && source.work_id !== input.workId) throw new Error('Existing Work merge is not supported');
    const decisionId = this.decision(input.key,'source_binding',input.workId,null,source?.id??null,input.reason,input);
    const existing = this.database.prepare('SELECT work_id FROM archive_catalog_source_bindings WHERE collection_id=? AND source_work_id=?').get(input.collectionId,input.sourceWorkId) as {work_id:number}|undefined;
    if (existing && existing.work_id !== input.workId) throw new Error('Existing explicit source mapping conflicts');
    this.database.prepare('INSERT INTO archive_catalog_source_bindings(collection_id,source_work_id,work_id,decision_id) VALUES(?,?,?,?) ON CONFLICT(collection_id,source_work_id) DO UPDATE SET decision_id=excluded.decision_id').run(input.collectionId,input.sourceWorkId,input.workId,decisionId);
    this.database.prepare("UPDATE archive_catalog_works SET title_policy='manual' WHERE id=?").run(input.workId);
    invalidateGalleryStatisticsCache();
    return decisionId;
  }

  revoke(decisionId: number, reason: string): void {
    if (!reason.trim()) throw new Error('Revocation reason required');
    const decision = this.database.prepare('SELECT kind,local_work_id,work_id,source_work_id,payload_json FROM archive_catalog_work_decisions WHERE id=?').get(decisionId) as {kind:string;local_work_id:number|null;work_id:number|null;source_work_id:number|null;payload_json:string}|undefined;
    if (!decision) throw new Error('Decision not found');
    if (decision.kind === 'primary_copy') throw new Error('Choose an explicit replacement primary copy; primary revocation cannot silently select a fallback');
    this.database.exec('SAVEPOINT revoke_identity');
    try {
      this.database.prepare("UPDATE archive_catalog_work_decisions SET state='revoked',revoked_at=CURRENT_TIMESTAMP,revoked_reason=? WHERE id=?").run(reason,decisionId);
      this.database.prepare("UPDATE archive_catalog_local_fulfillments SET state='revoked',revoked_at=CURRENT_TIMESTAMP,revoked_reason=? WHERE decision_id=?").run(reason,decisionId);
      if (decision.kind === 'unique_name') {
        this.database.prepare(`UPDATE archive_catalog_local_fulfillments SET state='revoked',revoked_at=CURRENT_TIMESTAMP,revoked_reason=?
          WHERE source_work_id=? AND local_work_id=? AND work_id=? AND state='active'`)
          .run(reason,decision.source_work_id,decision.local_work_id,decision.work_id);
      }
      if (decision.kind === 'source_binding') {
        this.database.prepare(`UPDATE archive_catalog_local_fulfillments SET state='revoked',revoked_at=CURRENT_TIMESTAMP,revoked_reason=?
          WHERE work_id=? AND source_work_id IN (
            SELECT s.id FROM archive_catalog_source_works s
            JOIN archive_catalog_source_bindings b ON b.collection_id=s.collection_id
              AND b.source_work_id=s.source_work_id AND b.work_id=s.work_id
            WHERE b.decision_id=? AND b.work_id=?
          ) AND state='active'`)
          .run(reason,decision.work_id,decisionId,decision.work_id);
      }
      // Keep local identity, but stop interpreting a revoked association as permission to rematch.
      if (decision.local_work_id !== null && decision.kind === 'same_work') {
        this.database.prepare("UPDATE archive_catalog_local_works SET identity_policy='local_only' WHERE id=?").run(decision.local_work_id);
        this.database.prepare("UPDATE archive_catalog_local_fulfillments SET state='revoked',revoked_at=CURRENT_TIMESTAMP,revoked_reason=? WHERE local_work_id=? AND state='active'").run(reason,decision.local_work_id);
      }
      this.database.exec('RELEASE revoke_identity');
      invalidateGalleryStatisticsCache();
    } catch(error) { this.database.exec('ROLLBACK TO revoke_identity; RELEASE revoke_identity'); throw error; }
  }
}
