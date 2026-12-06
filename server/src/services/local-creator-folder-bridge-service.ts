import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { listVolumeRootPathsById, PRIMARY_VOLUME_ID } from '../db/storage-volume-bootstrap.js';
import { tableHasColumn } from '../db/schema-compat.js';
import { invalidateGalleryStatisticsCache } from './gallery-statistics-cache.js';

export function normalizedAbsoluteCreatorPath(value: string, root?: string): string | null {
  if (!value || /^[a-z]:(?![\\/])/iu.test(value)) return null;
  const windows = /^[a-z]:[\\/]|^\\\\|^\/\//iu.test(root ?? value);
  const paths = windows ? path.win32 : path.posix;
  if (!paths.isAbsolute(root ?? value)) return null;
  const resolved = root ? paths.resolve(root, value) : paths.resolve(value);
  const normalized = resolved.replace(/\\/gu, '/').replace(/\/+$/u, '');
  return windows ? normalized.toLocaleLowerCase() : normalized;
}

export type FolderBridgeResult = {
  catalogFolderId: number;
  galleryFolderId: number | null;
  status: 'exact' | 'missing' | 'ambiguous' | 'conflict';
  candidates: number[];
};

export class LocalCreatorFolderBridgeService {
  constructor(private readonly database: DatabaseSync) {}

  preview(galleryRoot: string, catalogFolderIds?: number[]): FolderBridgeResult[] {
    const hasFolderVolume = tableHasColumn(this.database, 'folders', 'volume_id');
    const hasLocalVolume = tableHasColumn(this.database, 'archive_catalog_local_creator_folders', 'volume_id');
    const volumeRoots = listVolumeRootPathsById(this.database);
    const hasMultipleVolumes = volumeRoots.size > 1;

    const gallery = this.database
      .prepare(
        hasFolderVolume
          ? "SELECT id, folder_path, volume_id FROM folders WHERE role='normal'"
          : "SELECT id, folder_path, 1 AS volume_id FROM folders WHERE role='normal'"
      )
      .all() as Array<{ id: number; folder_path: string; volume_id: number }>;
    const locals = this.database
      .prepare(
        hasLocalVolume
          ? 'SELECT id, absolute_path, gallery_folder_id, volume_id, root_path, relative_path FROM archive_catalog_local_creator_folders WHERE is_active=1'
          : 'SELECT id, absolute_path, gallery_folder_id, 1 AS volume_id, root_path, relative_path FROM archive_catalog_local_creator_folders WHERE is_active=1'
      )
      .all() as Array<{
        id: number;
        absolute_path: string;
        gallery_folder_id: number | null;
        volume_id: number;
        root_path: string;
        relative_path: string;
      }>;

    // P1-2: Build O(G) lookup map by (volume, normalizedAbsolutePath) and O(C) claim-count map
    // so preview() runs in O(C + G) instead of O(C * G + C^2).
    const galleryByKey = new Map<string, number[]>();
    for (const folder of gallery) {
      const registeredRoot = volumeRoots.get(folder.volume_id);
      const folderRoot =
        registeredRoot && registeredRoot !== '__PENDING_PRIMARY_BOOTSTRAP__'
          ? registeredRoot
          : folder.volume_id === PRIMARY_VOLUME_ID
            ? galleryRoot
            : '';
      const normalizedFolderPath = normalizedAbsoluteCreatorPath(folder.folder_path, folderRoot);
      if (normalizedFolderPath === null) continue;
      const key = `${hasMultipleVolumes ? folder.volume_id : '*'}|${normalizedFolderPath}`;
      const list = galleryByKey.get(key);
      if (list) list.push(folder.id);
      else galleryByKey.set(key, [folder.id]);
    }

    const results: FolderBridgeResult[] = locals.map((local) => {
      const absolute = normalizedAbsoluteCreatorPath(local.absolute_path);
      const key = absolute === null ? null : `${hasMultipleVolumes ? local.volume_id : '*'}|${absolute}`;
      const candidates = key === null ? [] : [...(galleryByKey.get(key) ?? [])];
      let status: FolderBridgeResult['status'] = candidates.length === 1 ? 'exact' : candidates.length ? 'ambiguous' : 'missing';
      if (local.gallery_folder_id !== null && (candidates.length !== 1 || candidates[0] !== local.gallery_folder_id)) status = 'conflict';
      return { catalogFolderId: local.id, galleryFolderId: local.gallery_folder_id, status, candidates };
    });

    // Track distinct catalogFolderIds claiming each gallery folder id (via persisted link or candidate match).
    const claimantsByGalleryId = new Map<number, number>();
    for (const result of results) {
      const claimedIds = new Set<number>();
      if (result.galleryFolderId !== null) claimedIds.add(result.galleryFolderId);
      for (const candidateId of result.candidates) claimedIds.add(candidateId);
      for (const gid of claimedIds) {
        claimantsByGalleryId.set(gid, (claimantsByGalleryId.get(gid) ?? 0) + 1);
      }
    }
    for (const result of results) {
      if (result.status !== 'exact') continue;
      if ((claimantsByGalleryId.get(result.candidates[0]) ?? 0) > 1) {
        result.status = 'conflict';
      }
    }
    if (catalogFolderIds === undefined) return results;
    const requestedSet = new Set(catalogFolderIds);
    return results.filter((result) => requestedSet.has(result.catalogFolderId));
  }

  backfill(galleryRoot: string, catalogFolderIds?: number[]): FolderBridgeResult[] {
    const results = this.preview(galleryRoot, catalogFolderIds);
    const update = this.database.prepare('UPDATE archive_catalog_local_creator_folders SET gallery_folder_id=? WHERE id=? AND gallery_folder_id IS NULL');
    this.database.exec('SAVEPOINT creator_folder_backfill');
    try {
      for (const result of results) {
        if (result.status === 'exact' && result.galleryFolderId === null) {
          update.run(result.candidates[0], result.catalogFolderId);
          result.galleryFolderId = result.candidates[0];
        }
      }
      this.database.exec('RELEASE creator_folder_backfill');
      invalidateGalleryStatisticsCache();
    } catch (error) {
      this.database.exec('ROLLBACK TO creator_folder_backfill; RELEASE creator_folder_backfill');
      throw error;
    }
    return results;
  }
}
