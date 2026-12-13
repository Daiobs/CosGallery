import { createHash } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { appConfig } from '../config/env.js';
import { MediaTrashError } from '../utils/media-trash-error.js';
import { PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER, PRIMARY_VOLUME_ID } from './storage-volume-bootstrap.js';

interface PostTarget {
  id: number;
  is_deleted: number;
  is_trashed: number;
  trashed_at: string | null;
  folder_id: number;
  folder_path: string;
  source_path: string;
  volume_id: number;
  root_path: string;
  volume_uuid: string;
}

interface MemberTarget {
  position: number;
  id: number;
  file_size: number;
  mtime_ms: number;
  is_deleted: number;
  is_trashed: number;
  trashed_at: string | null;
  folder_id: number;
  folder_path: string;
  carousel_owner_folder_id: number | null;
  volume_id: number;
  relative_path: string;
  absolute_path: string;
  thumbnail_path: string;
  preview_path: string;
}

export interface LegacyPostTarget {
  post: PostTarget;
  members: MemberTarget[];
}

export interface LegacyPostTrashDeletePrecondition {
  expectTrashed?: boolean;
  expectedTrashedAt?: string | null;
  expectedMemberFingerprint?: string;
}

interface MemberFingerprintRow {
  position: number;
  id: number | null;
  is_deleted: number | null;
  is_trashed: number | null;
  trashed_at: string | null;
  relative_path: string | null;
  file_size: number | null;
  mtime_ms: number | null;
}

function hashPostMemberFingerprint(postId: number, members: ReadonlyArray<MemberFingerprintRow>): string {
  const payload = JSON.stringify({
    v: 1,
    postId,
    members: members.map((member) => [
      member.position,
      member.id ?? null,
      member.is_deleted ?? null,
      member.is_trashed ?? null,
      member.trashed_at ?? null,
      member.relative_path ?? null,
      member.file_size ?? null,
      typeof member.mtime_ms === 'number' && Number.isFinite(member.mtime_ms) ? Math.round(member.mtime_ms) : null
    ])
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function computeLegacyPostMemberFingerprint(target: Pick<LegacyPostTarget, 'post' | 'members'>): string {
  return hashPostMemberFingerprint(target.post.id, target.members);
}

export function readLegacyPostMemberFingerprints(db: DatabaseSync, postIds: ReadonlyArray<number>): Map<number, string> {
  const uniquePostIds = [...new Set(postIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  const fingerprints = new Map<number, string>();
  if (uniquePostIds.length === 0) {
    return fingerprints;
  }

  const rows = db.prepare(`SELECT pi.post_id,pi.position,i.id,i.is_deleted,i.is_trashed,i.trashed_at,
      i.relative_path,i.file_size,i.mtime_ms
    FROM post_items pi LEFT JOIN images i ON i.id=pi.image_id
    WHERE pi.post_id IN (SELECT value FROM json_each(?))
    ORDER BY pi.post_id,pi.position,pi.image_id`)
    .all(JSON.stringify(uniquePostIds)) as unknown as Array<MemberFingerprintRow & { post_id: number }>;

  const membersByPostId = new Map<number, MemberFingerprintRow[]>();
  for (const postId of uniquePostIds) {
    membersByPostId.set(postId, []);
  }
  for (const row of rows) {
    membersByPostId.get(row.post_id)?.push(row);
  }
  for (const [postId, members] of membersByPostId.entries()) {
    fingerprints.set(postId, hashPostMemberFingerprint(postId, members));
  }
  return fingerprints;
}

// Snapshot only fields that identify the target. No cached catalog, file probes or locks.
// Keep the order and all three deletion paths, including members outside the first page.
export function readLegacyPostTarget(db: DatabaseSync, postId: number): LegacyPostTarget | undefined {
  const post = db.prepare(`SELECT p.id,p.folder_id,p.source_path,p.post_type,p.created_at,p.is_deleted,p.is_trashed,p.trashed_at,
      f.folder_path,f.volume_id,f.role,f.carousel_owner_folder_id,v.root_path,v.volume_uuid,
      v.is_primary,v.is_enabled,v.is_writable,v.access_mode,v.driver_kind
    FROM posts p LEFT JOIN folders f ON f.id=p.folder_id
    LEFT JOIN storage_volumes v ON v.id=f.volume_id WHERE p.id=?`).get(postId) as unknown as PostTarget | undefined;
  if (!post) return undefined;
  const members = db.prepare(`SELECT pi.position,i.id,i.folder_id,i.asset_key,i.relative_path,i.absolute_path,
      i.thumbnail_path,i.preview_path,i.file_size,i.mtime_ms,i.checksum_or_fingerprint,i.is_deleted,i.is_trashed,i.trashed_at,
      f.volume_id,f.folder_path,f.role,f.carousel_owner_folder_id
    FROM post_items pi LEFT JOIN images i ON i.id=pi.image_id LEFT JOIN folders f ON f.id=i.folder_id
    WHERE pi.post_id=? ORDER BY pi.position,pi.image_id`).all(postId) as unknown as MemberTarget[];
  return { post, members };
}

export function targetChanged(): MediaTrashError {
  return new MediaTrashError('LEGACY_POST_TARGET_CHANGED', '图集成员、路径或存储卷已变化，请先核对图集和回收状态。');
}

export function trashStateChanged(): MediaTrashError {
  return new MediaTrashError(
    'LEGACY_POST_TRASH_STATE_CHANGED',
    '该回收站条目的状态或成员已发生变化（可能已恢复、重新移入回收站或内容变更），请刷新回收站后重新确认。'
  );
}

export function assertLegacyPostTrashDeletePrecondition(
  target: LegacyPostTarget,
  precondition?: LegacyPostTrashDeletePrecondition,
): void {
  if (!precondition) return;
  const requireTrashed = precondition.expectTrashed === true || precondition.expectedTrashedAt !== undefined;
  if (requireTrashed) {
    if (target.post.is_deleted !== 0 || target.post.is_trashed !== 1) {
      throw trashStateChanged();
    }
    if (
      target.members.length === 0 ||
      target.members.some((member) => !member.id || member.is_deleted !== 0 || member.is_trashed !== 1)
    ) {
      throw trashStateChanged();
    }
  }
  if (precondition.expectedTrashedAt !== undefined) {
    if ((target.post.trashed_at ?? null) !== precondition.expectedTrashedAt) {
      throw trashStateChanged();
    }
  }
  if (precondition.expectedMemberFingerprint !== undefined) {
    const actualFingerprint = computeLegacyPostMemberFingerprint(target);
    if (actualFingerprint !== precondition.expectedMemberFingerprint.toLowerCase()) {
      throw trashStateChanged();
    }
  }
}

export function requireCurrentTarget(
  db: DatabaseSync, postId: number, expected?: LegacyPostTarget, aliasImageId?: number,
): LegacyPostTarget {
  const current = readLegacyPostTarget(db, postId);
  if (!current || (expected && !isDeepStrictEqual(current, expected)) ||
      (aliasImageId != null && !current.members.some(member => member.id === aliasImageId))) {
    throw targetChanged();
  }
  return current;
}

// Normalize separators and dot segments without resolving links or touching disk.
// Use native case semantics and compare complete segments (including non-BMP text).
function pathKey(value: string): string {
  const normalized = path.posix.normalize(value.replaceAll('\\', '/')).replace(/\/$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function relative(value: string): string | undefined {
  if (!value || value.includes('\0') || path.win32.isAbsolute(value) || /^[a-z]:/i.test(value) ||
      /(^|[\\/])\.\.([\\/]|$)/.test(value)) return undefined;
  const key = pathKey(value);
  return key && key !== '.' ? key : undefined;
}

function within(root: string, candidate: string) {
  return candidate === root || candidate.startsWith(root + '/');
}

function overlaps(a: string, b: string) {
  return within(a, b) || within(b, a);
}

interface LocalCopy {
  volume_id: number;
  gallery_folder_id: number | null;
  gallery_path: string | null;
  creator_path: string;
  creator_absolute: string;
  relative_path: string;
  absolute_path: string;
}

type Evidence = 'explicit' | 'media' | 'uncertain' | 'local' | 'removed' | 'unowned';

// No active/primary/match filters: an inactive parent or manual unbind does not
// release its children. Resolve physical paths against today's volume, not a
// former drive letter now assigned to a different volume.
export function legacyPostEvidence(db: DatabaseSync, { post, members }: LegacyPostTarget): Evidence {
  if (db.prepare('SELECT 1 FROM archive_catalog_local_works WHERE post_id=?').get(post.id)) return 'explicit';
  if (db.prepare(`SELECT 1 FROM media_trash_entries WHERE post_id=?
    UNION ALL SELECT 1 FROM post_items pi JOIN media_trash_entries m ON m.image_id=pi.image_id
    WHERE pi.post_id=? LIMIT 1`).get(post.id, post.id)) return 'media';

  const volumeRoot = post.volume_id === PRIMARY_VOLUME_ID && post.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER
    ? appConfig.galleryRoot : post.root_path;
  const owner = relative(post.folder_path);
  const source = relative(post.source_path);
  if (!post.volume_uuid || !volumeRoot || !path.isAbsolute(volumeRoot) || !owner || !source || !members.length) {
    return 'uncertain';
  }
  if (!within(owner, source)) return 'uncertain';
  const root = pathKey(volumeRoot);
  for (const member of members) {
    const file = relative(member.relative_path);
    const folder = relative(member.folder_path);
    if (!member.id || member.volume_id !== post.volume_id || !file || !folder ||
        (member.carousel_owner_folder_id != null && member.carousel_owner_folder_id !== post.folder_id) ||
        !member.absolute_path || !path.isAbsolute(member.absolute_path)) return 'uncertain';
    // Every member must be covered by the same source. Subdirectories are legal.
    const stored = pathKey(member.absolute_path);
    if (!within(source, file) || !within(folder, file) ||
        (stored !== root + '/' + file && (within(root, stored) || !stored.endsWith('/' + file)))) return 'uncertain';
  }

  // Having proved containment above, a single overlap test per candidate covers
  // every member. Never multiply a catalog scan by the number of images.
  const sourceKey = root + '/' + source;
  const copies = db.prepare(`SELECT c.volume_id,c.gallery_folder_id,g.folder_path gallery_path,
      c.relative_path creator_path,c.absolute_path creator_absolute,l.relative_path,l.absolute_path
    FROM archive_catalog_local_creator_folders c
    JOIN archive_catalog_local_works l ON l.local_creator_folder_id=c.id
    LEFT JOIN folders g ON g.id=c.gallery_folder_id
    WHERE c.volume_id=? OR c.gallery_folder_id=? OR g.volume_id=?`)
    .iterate(post.volume_id, post.folder_id, post.volume_id) as unknown as Iterable<LocalCopy>;
  for (const copy of copies) {
    // The historical catalog trims leading separators on a child path.
    // Do not interpret a UNC server/share or a drive name as a local child.
    const portable = copy.relative_path.replaceAll('\\', '/');
    const child = /^\/\/[^/]+\/+[^/]+/.test(portable) ? undefined : relative(portable.replace(/^\/+/, ''));
    const parent = relative(copy.creator_path);
    const gallery = copy.gallery_path && relative(copy.gallery_path);
    if (!child) {
      if (copy.gallery_folder_id === post.folder_id || (parent && overlaps(source, parent))) return 'uncertain';
    } else {
      if (parent && overlaps(source, parent + '/' + child)) return 'local';
      if (gallery && gallery !== parent && overlaps(source, gallery + '/' + child)) return 'local';
      if (copy.volume_id === post.volume_id && copy.creator_absolute &&
          overlaps(sourceKey, pathKey(copy.creator_absolute) + '/' + child)) return 'local';
    }
    if (copy.volume_id === post.volume_id && copy.absolute_path && overlaps(sourceKey, pathKey(copy.absolute_path))) return 'local';
  }

  const removed = db.prepare(`SELECT r.relative_path,r.absolute_path,COALESCE(r.volume_id,?) volume_id
    FROM work_removal_paths r JOIN archive_catalog_local_works l ON l.id=r.local_work_id
    JOIN archive_catalog_local_creator_folders c ON c.id=l.local_creator_folder_id
    WHERE COALESCE(r.volume_id,?)=? OR c.volume_id=? OR c.gallery_folder_id=?`)
    .iterate(PRIMARY_VOLUME_ID, PRIMARY_VOLUME_ID, post.volume_id, post.volume_id, post.folder_id);
  for (const row of removed) {
    const recorded = String(row.relative_path ?? '');
    const current = recorded && pathKey(path.resolve(volumeRoot, recorded.replaceAll('\\', '/')));
    if ((current && overlaps(sourceKey, current)) || (row.volume_id === post.volume_id && row.absolute_path &&
        overlaps(sourceKey, pathKey(String(row.absolute_path))))) return 'removed';
  }
  return 'unowned';
}

// Compare the names the deletion code actually addresses. In particular,
// ../<root-name>/file can resolve back into the configured root.
function deletionKey(root: string, stored: string): string {
  const name = path.relative(root, path.resolve(root, stored));
  return process.platform === 'win32' ? name.replaceAll('\\', '/').toLowerCase() : name;
}

function hasExternalFileReference(db: DatabaseSync, { post, members }: LegacyPostTarget): boolean {
  const owned = new Set(members.map(member => member.id));
  const gallery = post.volume_id === PRIMARY_VOLUME_ID && post.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER
    ? appConfig.galleryRoot : post.root_path;
  for (const [column, root] of [
    ['relative_path', gallery], ['thumbnail_path', appConfig.thumbnailsDir], ['preview_path', appConfig.previewsDir],
  ] as const) {
    const keys = new Set(members.map(member => deletionKey(root, member[column])));
    const names = [...keys];
    // NOCASE only folds ASCII. For Unicode targets use the entire trailing
    // ASCII token, not a fixed width that could truncate a numbered filename.
    // Use SQLite's own text lengths on both sides. This is only a candidate
    // filter; matching still requires the complete resolved key.
    const unicode = process.platform === 'win32' && names.some(name => /[^\x00-\x7f]/.test(name));
    const probe = (field: string) => unicode
      ? `substr(${field},length(rtrim(${field},'0123456789.-_/abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'))+1)`
      : field;
    // The Kelvin sign folds to ASCII k. Also include non-canonical spellings
    // whose suffix may change when resolved against the actual removal root.
    const rows = db.prepare(`SELECT id,${column} AS stored FROM images
      WHERE ${probe(column)} COLLATE NOCASE IN (SELECT ${probe('value')} FROM json_each(?))
         OR instr(${column},'./') OR instr(${column},'//') OR instr(${column},char(92))
         OR substr(${column},-1) IN ('/','.') OR ${column} GLOB '/*' OR ${column} GLOB '?:*'
         OR instr(${column},'K')`).iterate(JSON.stringify(names));
    const aliases: number[] = [];
    for (const row of rows) {
      const id = Number(row.id);
      if (owned.has(id) || !keys.has(deletionKey(root, String(row.stored)))) continue;
      if (column !== 'relative_path') return true; // Derivative roots are shared across volumes.
      aliases.push(id);
    }
    // Ignore stale absolute caches. Only original files on this volume share a root.
    if (aliases.length && db.prepare(`SELECT 1 FROM images i LEFT JOIN folders f ON f.id=i.folder_id
      WHERE i.id IN (SELECT value FROM json_each(?)) AND (f.volume_id=? OR f.volume_id IS NULL) LIMIT 1`)
      .get(JSON.stringify(aliases), post.volume_id)) return true;
  }
  return false;
}

export function assertLegacyPostUnowned(
  db: DatabaseSync, target: LegacyPostTarget, options: { permanent?: boolean } = {},
): void {
  const reason = legacyPostEvidence(db, target);
  if (reason === 'unowned' && (!options.permanent || !hasExternalFileReference(db, target))) return;
  if (reason === 'explicit' || reason === 'media') {
    throw new MediaTrashError('WORK_REMOVAL_REQUIRED',
      '请在资源目录回收独立作品（whole-Work），或在单张详情回收当前媒体。');
  }
  throw new MediaTrashError('LEGACY_POST_OWNERSHIP_UNCERTAIN',
    '图集与作品目录、回收路径有关联或归属不清，请保留文件并核对作品关联。');
}
