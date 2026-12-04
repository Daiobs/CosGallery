import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { appConfig } from '../config/env.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import {
  listVolumeRootPathsById,
  PRIMARY_VOLUME_ID
} from '../db/storage-volume-bootstrap.js';
import { RequestInputError } from '../utils/request-input-error.js';

export const workRemovedSql = (workIdSql: string) =>
  `EXISTS (SELECT 1 FROM work_removals removal WHERE removal.work_id=${workIdSql})`;

export function assertWorkNotRemoved(
  db: DatabaseSync,
  workId: number | null | undefined,
): void {
  if (
    workId != null &&
    db.prepare('SELECT 1 FROM work_removals WHERE work_id=?').get(workId)
  ) {
    throw new RequestInputError(
      '该独立作品已移入回收站或永久删除，请先在回收站处理；旧计划不能重新创建作品。',
    );
  }
}

const canonical = (value: string) => {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLocaleLowerCase() : resolved;
};

const isWithinOrEqual = (removedRoot: string, candidate: string) => {
  const relative = path.relative(removedRoot, candidate);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
};

export function isRemovedPath(db: DatabaseSync, absolutePath: string): boolean {
  const candidate = canonical(absolutePath);
  const hasVolumeCol = tableHasColumn(db, 'work_removal_paths', 'volume_id');
  const volumeRoots = tableExists(db, 'storage_volumes') ? listVolumeRootPathsById(db) : new Map<number, string>();
  if (!volumeRoots.has(PRIMARY_VOLUME_ID) && appConfig.galleryRoot) {
    volumeRoots.set(PRIMARY_VOLUME_ID, appConfig.galleryRoot);
  }

  // R2-09: Identify which currently registered volume (if any) owns `candidate`.
  // Prefer the most specific matching root path if multiple exist.
  let candidateVolumeId: number | null = null;
  let candidateRootLen = -1;
  for (const [volId, rootPath] of volumeRoots.entries()) {
    const canonicalRoot = canonical(rootPath);
    if (isWithinOrEqual(canonicalRoot, candidate) && canonicalRoot.length > candidateRootLen) {
      candidateVolumeId = volId;
      candidateRootLen = canonicalRoot.length;
    }
  }

  const rows = (
    hasVolumeCol
      ? db
          .prepare(
            `SELECT p.absolute_path, p.relative_path, p.volume_id
             FROM work_removal_paths p
             JOIN work_removals r ON r.work_id=p.work_id`,
          )
          .all()
      : db
          .prepare(
            `SELECT p.absolute_path, p.relative_path, 1 AS volume_id
             FROM work_removal_paths p
             JOIN work_removals r ON r.work_id=p.work_id`,
          )
          .all()
  ) as Array<{ absolute_path: string; relative_path: string | null; volume_id: number | null }>;

  return rows.some((row) => {
    const volId = row.volume_id ?? PRIMARY_VOLUME_ID;
    // 1. Prefer live volume_id + relative_path resolution first so drive-letter rebinds stay accurate.
    if (row.relative_path) {
      const rootPath = volumeRoots.get(volId) ?? (volId === PRIMARY_VOLUME_ID ? appConfig.galleryRoot : null);
      if (rootPath) {
        const resolvedCurrent = canonical(path.resolve(rootPath, String(row.relative_path)));
        if (isWithinOrEqual(resolvedCurrent, candidate)) {
          return true;
        }
      }
    }
    // 2. Historical absolute_path fallback applies ONLY when candidate does NOT belong to a
    //    different currently registered volume (prevents stale pre-rebind paths from overblocking
    //    another volume mounted at the old root / drive letter).
    if (row.absolute_path && (candidateVolumeId === null || candidateVolumeId === volId)) {
      if (isWithinOrEqual(canonical(String(row.absolute_path)), candidate)) {
        return true;
      }
    }
    return false;
  });
}

export function assertPathNotRemoved(
  db: DatabaseSync,
  absolutePath: string | null | undefined,
): void {
  if (absolutePath && isRemovedPath(db, absolutePath)) {
    throw new RequestInputError(
      '目标目录属于已移除的独立作品，旧计划不能重新入库；请先在回收站处理。',
    );
  }
}

export function assertSourceWorkNotRemoved(
  db: DatabaseSync,
  sourceId: number | null | undefined,
): void {
  if (sourceId == null) return;
  const source = db
    .prepare('SELECT work_id FROM archive_catalog_source_works WHERE id=?')
    .get(sourceId);
  if (source) assertWorkNotRemoved(db, Number(source.work_id));
}
