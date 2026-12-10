import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { appConfig } from '../config/env.js';
import { RETAINED_ORIGINALS_DIRECTORY } from '../constants/retained-originals.js';
import { PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME } from './maintenance-operation-lock.js';

export type StorageTopologyRole =
  | 'dataRoot'
  | 'galleryRoot'
  | 'dbDir'
  | 'privateDir'
  | 'thumbnailsDir'
  | 'previewsDir'
  | 'quarantineDir'
  | 'backupRoot'
  | 'inboxRoot'
  | 'unpackInboxRoot'
  | 'processingRoot'
  | 'waitingRoot'
  | 'scanErrorReportDir'
  | 'catalogDir'
  | 'retainedOriginalsDir';

export type StorageTopologyIssueSeverity = 'error';

export type StorageTopologyIssueCode =
  | 'STORAGE_TOPOLOGY_NON_ABSOLUTE_PATH'
  | 'STORAGE_TOPOLOGY_DISK_ROOT_FORBIDDEN'
  | 'STORAGE_TOPOLOGY_ROOT_SYMLINK'
  | 'STORAGE_TOPOLOGY_ANCESTOR_SYMLINK'
  | 'STORAGE_TOPOLOGY_CHILD_SYMLINK_OVERLAP'
  | 'STORAGE_TOPOLOGY_EQUAL_ROOTS'
  | 'STORAGE_TOPOLOGY_FORBIDDEN_CONTAINMENT'
  | 'STORAGE_TOPOLOGY_QUARANTINE_MISPLACED'
  | 'STORAGE_TOPOLOGY_RETAINED_ORIGINALS_MISPLACED'
  | 'STORAGE_TOPOLOGY_UNVERIFIABLE';

export interface StorageTopologyIssue {
  code: StorageTopologyIssueCode;
  severity: StorageTopologyIssueSeverity;
  roles: StorageTopologyRole[];
  sanitizedMessage: string;
  volumeIds?: number[];
}

export interface StorageTopologyValidationResult {
  ok: boolean;
  issues: StorageTopologyIssue[];
}

export interface StorageTopologyVolumeInput {
  volumeId: number;
  slug: string;
  label: string;
  rootPath: string;
  isEnabled: boolean;
  waitingRootPath?: string | null;
  processingRootPath?: string | null;
}

export interface StorageTopologySnapshotV2 {
  volumes: StorageTopologyVolumeInput[];
  dataRoot?: string | null;
  dbDir?: string | null;
  dbPath?: string | null;
  thumbnailsDir?: string | null;
  previewsDir?: string | null;
  privateDir?: string | null;
  catalogDir?: string | null;
  scanErrorReportDir?: string | null;
  retainedOriginalsDir?: string | readonly string[] | null;
  quarantineDir?: string | readonly string[] | null;
  backupRoot?: string | null;
  globalInboxRoot?: string | null;
  globalUnpackInboxRoot?: string | null;
  globalProcessingRoot?: string | null;
  globalWaitingRoot?: string | null;
  downloadTaskRoots?: readonly string[] | null;
}

export interface StorageTopologyValidationResultV2 extends StorageTopologyValidationResult {
  globalTopologyBlocked: boolean;
  blockedVolumeIds: number[];
}

export interface StorageTopologySnapshot {
  dataRoot?: string | null;
  galleryRoot?: string | null;
  dbDir?: string | null;
  privateDir?: string | null;
  thumbnailsDir?: string | null;
  previewsDir?: string | null;
  quarantineDir?: string | readonly string[] | null;
  backupRoot?: string | null;
  inboxRoot?: string | null;
  unpackInboxRoot?: string | null;
  processingRoot?: string | null;
  waitingRoot?: string | null;
  scanErrorReportDir?: string | null;
  catalogDir?: string | null;
  retainedOriginalsDir?: string | readonly string[] | null;
}

export class StorageTopologyError extends Error {
  readonly code = 'STORAGE_TOPOLOGY_INVALID' as const;
  readonly status = 409 as const;
  readonly issues: StorageTopologyIssue[];

  constructor(issues: StorageTopologyIssue[], message?: string) {
    const sanitized =
      message ??
      (issues.length > 0
        ? `Storage topology is invalid: ${issues.map((issue) => issue.sanitizedMessage).join('; ')}`
        : 'Storage topology is invalid.');
    super(sanitized);
    this.name = 'StorageTopologyError';
    this.issues = issues;
  }
}

const PEER_OPERATIONAL_ROLES = new Set<StorageTopologyRole>([
  'galleryRoot',
  'dbDir',
  'privateDir',
  'thumbnailsDir',
  'previewsDir',
  'backupRoot',
  'inboxRoot',
  'unpackInboxRoot',
  'processingRoot',
  'waitingRoot',
  'scanErrorReportDir',
  'catalogDir'
]);

const QUARANTINE_OWNER_ROLES = new Set<StorageTopologyRole>([
  'galleryRoot',
  'thumbnailsDir',
  'previewsDir'
]);

const DERIVATIVE_CACHE_ROLES = new Set<StorageTopologyRole>([
  'thumbnailsDir',
  'previewsDir'
]);

interface NormalizedTopologyEntry {
  role: StorageTopologyRole;
  resolvedPath: string;
  canonicalPath: string;
  exists: boolean;
  targetStat: fs.Stats | null;
  volumeId?: number;
}

function isFilesystemDiskRoot(resolvedPath: string): boolean {
  const normalized = path.normalize(stripWindowsDevicePrefix(resolvedPath));
  const parsed = path.parse(normalized);
  if (!parsed.root) {
    return false;
  }
  const strippedNormalized = normalized.replace(/[\\/]+$/, '');
  const strippedRoot = parsed.root.replace(/[\\/]+$/, '');
  if (process.platform === 'win32') {
    return strippedNormalized.toLocaleLowerCase() === strippedRoot.toLocaleLowerCase();
  }
  return normalized === parsed.root;
}

function stripWindowsDevicePrefix(value: string): string {
  if (process.platform !== 'win32') {
    return value;
  }
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(value)) {
    return value.slice(4);
  }
  return value;
}

function foldPathForCompare(value: string): string {
  const normalized = path.normalize(path.resolve(stripWindowsDevicePrefix(value)));
  const parsed = path.parse(normalized);
  const stripped = normalized === parsed.root ? normalized : normalized.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? stripped.toLocaleLowerCase() : stripped;
}

function foldSegmentForCompare(segment: string): string {
  return process.platform === 'win32' ? segment.toLocaleLowerCase() : segment;
}

function isSamePath(left: string, right: string): boolean {
  return foldPathForCompare(left) === foldPathForCompare(right);
}

function isStrictlyWithinPath(parent: string, child: string): boolean {
  const foldedParent = foldPathForCompare(parent);
  const foldedChild = foldPathForCompare(child);
  if (foldedParent === foldedChild) {
    return false;
  }
  const relative = path.relative(foldedParent, foldedChild);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function isSameOrWithinPath(parent: string, child: string): boolean {
  return isSamePath(parent, child) || isStrictlyWithinPath(parent, child);
}

function tryRealpathNative(targetPath: string): string | null {
  try {
    return path.normalize(stripWindowsDevicePrefix(fs.realpathSync.native(targetPath)));
  } catch {
    return null;
  }
}

/**
 * Pure read-only canonicalization using nearest existing ancestor and fs.realpathSync.native.
 * Never creates directories or files (Q1=A).
 */
function canonicalizeNearestExistingReadOnly(resolvedPath: string): {
  canonicalPath: string;
  exists: boolean;
  targetStat: fs.Stats | null;
} {
  let cursor = path.normalize(path.resolve(resolvedPath));
  const missingSegments: string[] = [];
  let exists = false;
  let targetStat: fs.Stats | null = null;

  for (;;) {
    try {
      const stat = fs.lstatSync(cursor);
      if (missingSegments.length === 0) {
        exists = true;
        targetStat = stat;
      }
      const realBase = tryRealpathNative(cursor) ?? cursor;
      const canonicalPath =
        missingSegments.length > 0
          ? path.normalize(path.resolve(realBase, ...missingSegments))
          : path.normalize(realBase);
      return {
        canonicalPath,
        exists,
        targetStat
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return {
          canonicalPath: path.normalize(path.resolve(resolvedPath)),
          exists: false,
          targetStat: null
        };
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return {
          canonicalPath: path.normalize(path.resolve(resolvedPath)),
          exists: false,
          targetStat: null
        };
      }
      missingSegments.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

function collectRawEntries(snapshot: StorageTopologySnapshot): Array<{ role: StorageTopologyRole; rawPath: string }> {
  const singleRoles: Array<Exclude<StorageTopologyRole, 'quarantineDir' | 'retainedOriginalsDir'>> = [
    'dataRoot',
    'galleryRoot',
    'dbDir',
    'privateDir',
    'thumbnailsDir',
    'previewsDir',
    'backupRoot',
    'inboxRoot',
    'unpackInboxRoot',
    'processingRoot',
    'waitingRoot',
    'scanErrorReportDir',
    'catalogDir'
  ];

  const collected: Array<{ role: StorageTopologyRole; rawPath: string }> = [];

  for (const role of singleRoles) {
    const value = snapshot[role];
    if (typeof value === 'string' && value.trim().length > 0) {
      collected.push({ role, rawPath: value.trim() });
    }
  }

  const multiRoles: Array<'quarantineDir' | 'retainedOriginalsDir'> = ['quarantineDir', 'retainedOriginalsDir'];
  for (const role of multiRoles) {
    const value = snapshot[role];
    if (typeof value === 'string') {
      if (value.trim().length > 0) {
        collected.push({ role, rawPath: value.trim() });
      }
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && item.trim().length > 0) {
          collected.push({ role, rawPath: item.trim() });
        }
      }
    }
  }

  return collected;
}

function isAllowedQuarantineContainment(owner: NormalizedTopologyEntry, quarantine: NormalizedTopologyEntry): boolean {
  if (!QUARANTINE_OWNER_ROLES.has(owner.role)) {
    return false;
  }
  const expectedQuarantinePath = path.join(owner.canonicalPath, PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME);
  return isSamePath(quarantine.canonicalPath, expectedQuarantinePath);
}

function isAllowedRetainedOriginalsContainment(
  owner: NormalizedTopologyEntry,
  retained: NormalizedTopologyEntry
): boolean {
  if (owner.role !== 'galleryRoot') {
    return false;
  }
  if (!isStrictlyWithinPath(owner.canonicalPath, retained.canonicalPath)) {
    return false;
  }
  return foldSegmentForCompare(path.basename(retained.canonicalPath)) === foldSegmentForCompare(RETAINED_ORIGINALS_DIRECTORY);
}

function addUniqueIssue(
  issues: StorageTopologyIssue[],
  seenKeys: Set<string>,
  issue: StorageTopologyIssue
): void {
  const volumeKey = issue.volumeIds && issue.volumeIds.length > 0 ? [...issue.volumeIds].sort((a, b) => a - b).join(',') : '';
  const key = `${issue.code}|${issue.roles.join(',')}|${volumeKey}|${issue.sanitizedMessage}`;
  if (seenKeys.has(key)) {
    return;
  }
  seenKeys.add(key);
  issues.push(issue);
}

function collectVolumeIds(...entries: Array<NormalizedTopologyEntry | undefined>): number[] | undefined {
  const ids = [...new Set(entries.map((entry) => entry?.volumeId).filter((id): id is number => id !== undefined))].sort(
    (a, b) => a - b
  );
  return ids.length > 0 ? ids : undefined;
}

function isOsTempPrefixAncestor(ancestorPath: string, configuredPath: string): boolean {
  const tmpDir = path.normalize(path.resolve(os.tmpdir()));
  return isStrictlyWithinPath(ancestorPath, tmpDir) && isSameOrWithinPath(tmpDir, configuredPath);
}

interface AncestorProbeCacheEntry {
  status: 'ok' | 'missing' | 'error';
  isSymlink: boolean;
  realPath: string | null;
}

function probeAncestorReadOnly(
  cursor: string,
  cache: Map<string, AncestorProbeCacheEntry>
): AncestorProbeCacheEntry {
  const folded = foldPathForCompare(cursor);
  const cached = cache.get(folded);
  if (cached) {
    return cached;
  }

  try {
    const stat = fs.lstatSync(cursor);
    const isSymlink = stat.isSymbolicLink();
    const entry: AncestorProbeCacheEntry = {
      status: 'ok',
      isSymlink,
      realPath: isSymlink ? tryRealpathNative(cursor) : null
    };
    cache.set(folded, entry);
    return entry;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    const entry: AncestorProbeCacheEntry = {
      status: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'error',
      isSymlink: false,
      realPath: null
    };
    cache.set(folded, entry);
    return entry;
  }
}

function checkAncestorSymlinks(
  entry: NormalizedTopologyEntry,
  allEntries: readonly NormalizedTopologyEntry[],
  issues: StorageTopologyIssue[],
  seenKeys: Set<string>,
  ancestorCache: Map<string, AncestorProbeCacheEntry>
): void {
  let cursor = path.dirname(entry.resolvedPath);
  const visited = new Set<string>();

  for (;;) {
    const folded = foldPathForCompare(cursor);
    if (visited.has(folded)) {
      break;
    }
    visited.add(folded);

    const probed = probeAncestorReadOnly(cursor, ancestorCache);
    if (probed.status === 'error') {
      break;
    }

    if (probed.isSymlink) {
      const realAncestor = probed.realPath;
      const overlappedRoles: StorageTopologyRole[] = [];

      if (realAncestor) {
        for (const other of allEntries) {
          if (other === entry) {
            continue;
          }
          if (other.role === 'dataRoot') {
            if (isSamePath(realAncestor, other.canonicalPath) || isStrictlyWithinPath(realAncestor, other.canonicalPath)) {
              overlappedRoles.push(other.role);
            }
            continue;
          }
          if (
            isSameOrWithinPath(other.canonicalPath, realAncestor) ||
            isSameOrWithinPath(realAncestor, other.canonicalPath)
          ) {
            overlappedRoles.push(other.role);
          }
        }
      }

      if (overlappedRoles.length > 0) {
        for (const otherRole of overlappedRoles) {
          addUniqueIssue(issues, seenKeys, {
            code: 'STORAGE_TOPOLOGY_ANCESTOR_SYMLINK',
            severity: 'error',
            roles: [entry.role, otherRole],
            sanitizedMessage: `${entry.role} traverses a symlink or NTFS junction ancestor pointing to or overlapping ${otherRole}.`
          });
        }
      } else if (!isOsTempPrefixAncestor(cursor, entry.resolvedPath)) {
        addUniqueIssue(issues, seenKeys, {
          code: 'STORAGE_TOPOLOGY_ANCESTOR_SYMLINK',
          severity: 'error',
          roles: [entry.role],
          sanitizedMessage: `${entry.role} traverses a symlink or NTFS junction ancestor.`
        });
      }
    }

    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
}

function checkDerivativeDirectChildSymlinks(
  derivativeEntry: NormalizedTopologyEntry,
  allEntries: readonly NormalizedTopologyEntry[],
  issues: StorageTopologyIssue[],
  seenKeys: Set<string>
): void {
  if (!derivativeEntry.exists || !derivativeEntry.targetStat) {
    return;
  }
  if (derivativeEntry.targetStat.isSymbolicLink() || !derivativeEntry.targetStat.isDirectory()) {
    return;
  }

  let children: fs.Dirent[];
  try {
    children = fs.readdirSync(derivativeEntry.resolvedPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const child of children) {
    if (!child.isSymbolicLink()) {
      continue;
    }
    const childPath = path.join(derivativeEntry.resolvedPath, child.name);
    const realChild = tryRealpathNative(childPath);
    if (!realChild) {
      continue;
    }

    for (const other of allEntries) {
      if (other === derivativeEntry) {
        continue;
      }
      if (other.role === 'dataRoot') {
        if (isSamePath(realChild, other.canonicalPath) || isStrictlyWithinPath(realChild, other.canonicalPath)) {
          addUniqueIssue(issues, seenKeys, {
            code: 'STORAGE_TOPOLOGY_CHILD_SYMLINK_OVERLAP',
            severity: 'error',
            roles: [derivativeEntry.role, other.role],
            sanitizedMessage: `${derivativeEntry.role} contains a symlink or NTFS junction pointing to or overlapping ${other.role}.`
          });
        }
        continue;
      }
      if (
        isSameOrWithinPath(other.canonicalPath, realChild) ||
        isSameOrWithinPath(realChild, other.canonicalPath)
      ) {
        addUniqueIssue(issues, seenKeys, {
          code: 'STORAGE_TOPOLOGY_CHILD_SYMLINK_OVERLAP',
          severity: 'error',
          roles: [derivativeEntry.role, other.role],
          sanitizedMessage: `${derivativeEntry.role} contains a symlink or NTFS junction pointing to or overlapping ${other.role}.`
        });
      }
    }
  }
}

function checkImplicitQuarantineSymlinks(
  ownerEntry: NormalizedTopologyEntry,
  issues: StorageTopologyIssue[],
  seenKeys: Set<string>
): void {
  if (!ownerEntry.exists || !ownerEntry.targetStat) {
    return;
  }
  if (ownerEntry.targetStat.isSymbolicLink() || !ownerEntry.targetStat.isDirectory()) {
    return;
  }

  const quarantinePath = path.join(ownerEntry.resolvedPath, PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME);
  try {
    const stat = fs.lstatSync(quarantinePath);
    if (stat.isSymbolicLink()) {
      addUniqueIssue(issues, seenKeys, {
        code: 'STORAGE_TOPOLOGY_ROOT_SYMLINK',
        severity: 'error',
        roles: ['quarantineDir', ownerEntry.role],
        sanitizedMessage: `quarantineDir inside ${ownerEntry.role} must not be a symlink or NTFS junction.`
      });
    }
  } catch {
    // Missing or inaccessible quarantine directory is normal; never create anything.
  }
}

function validateEntryPair(
  left: NormalizedTopologyEntry,
  right: NormalizedTopologyEntry,
  issues: StorageTopologyIssue[],
  seenKeys: Set<string>
): void {
  const equal = isSamePath(left.canonicalPath, right.canonicalPath);
  const leftContainsRight = !equal && isStrictlyWithinPath(left.canonicalPath, right.canonicalPath);
  const rightContainsLeft = !equal && isStrictlyWithinPath(right.canonicalPath, left.canonicalPath);

  if (!equal && !leftContainsRight && !rightContainsLeft) {
    return;
  }

  // Global inboxRoot and historical downloadTaskRoots belong to the same inbox family (W6-GATE-01);
  // they remain strictly isolated from galleryRoot, waitingRoot, processingRoot, backupRoot, and
  // core system directories, but must never conflict with each other.
  if (left.role === 'inboxRoot' && right.role === 'inboxRoot') {
    return;
  }

  const volumeIds = collectVolumeIds(left, right);
  const withVolumes = volumeIds ? { volumeIds } : {};

  // Case 1: dataRoot container relationships.
  if (left.role === 'dataRoot' || right.role === 'dataRoot') {
    const container = left.role === 'dataRoot' ? left : right;
    const other = left.role === 'dataRoot' ? right : left;

    if (equal) {
      addUniqueIssue(issues, seenKeys, {
        code: 'STORAGE_TOPOLOGY_EQUAL_ROOTS',
        severity: 'error',
        roles: [other.role, container.role],
        sanitizedMessage: `${other.role} must not equal ${container.role}.`,
        ...withVolumes
      });
      return;
    }

    if (isStrictlyWithinPath(other.canonicalPath, container.canonicalPath)) {
      addUniqueIssue(issues, seenKeys, {
        code: 'STORAGE_TOPOLOGY_FORBIDDEN_CONTAINMENT',
        severity: 'error',
        roles: [other.role, container.role],
        sanitizedMessage: `${other.role} must not contain ${container.role}.`,
        ...withVolumes
      });
    }
    // dataRoot strictly containing a sibling operational subdir is allowed (standard layout).
    return;
  }

  // Case 2: Equal paths between any two operational/scoped roles are always forbidden.
  if (equal) {
    addUniqueIssue(issues, seenKeys, {
      code: 'STORAGE_TOPOLOGY_EQUAL_ROOTS',
      severity: 'error',
      roles: [left.role, right.role],
      sanitizedMessage: `${left.role} and ${right.role} must not point to the same directory.`,
      ...withVolumes
    });
    return;
  }

  const parent = leftContainsRight ? left : right;
  const child = leftContainsRight ? right : left;

  // Case 3: Quarantine directory allowed only as the reserved .foldergram-delete-quarantine
  // direct child of galleryRoot, thumbnailsDir, or previewsDir.
  if (child.role === 'quarantineDir') {
    if (isAllowedQuarantineContainment(parent, child)) {
      return;
    }
    if (QUARANTINE_OWNER_ROLES.has(parent.role)) {
      addUniqueIssue(issues, seenKeys, {
        code: 'STORAGE_TOPOLOGY_QUARANTINE_MISPLACED',
        severity: 'error',
        roles: [parent.role, child.role],
        sanitizedMessage: `quarantineDir inside ${parent.role} must be the reserved delete-quarantine subdirectory.`,
        ...withVolumes
      });
      return;
    }
    addUniqueIssue(issues, seenKeys, {
      code: 'STORAGE_TOPOLOGY_FORBIDDEN_CONTAINMENT',
      severity: 'error',
      roles: [parent.role, child.role],
      sanitizedMessage: `${parent.role} must not contain ${child.role}.`,
      ...withVolumes
    });
    return;
  }

  // Case 4: Retained originals directory (_未支持格式原件) allowed only strictly inside galleryRoot.
  if (child.role === 'retainedOriginalsDir') {
    if (isAllowedRetainedOriginalsContainment(parent, child)) {
      return;
    }
    if (parent.role === 'galleryRoot') {
      addUniqueIssue(issues, seenKeys, {
        code: 'STORAGE_TOPOLOGY_RETAINED_ORIGINALS_MISPLACED',
        severity: 'error',
        roles: [parent.role, child.role],
        sanitizedMessage: `retainedOriginalsDir inside ${parent.role} must use the reserved retained-originals directory name.`,
        ...withVolumes
      });
      return;
    }
    addUniqueIssue(issues, seenKeys, {
      code: 'STORAGE_TOPOLOGY_FORBIDDEN_CONTAINMENT',
      severity: 'error',
      roles: [parent.role, child.role],
      sanitizedMessage: `${parent.role} must not contain ${child.role}.`,
      ...withVolumes
    });
    return;
  }

  // Case 5: No operational peer root (or quarantine/retained dir) may contain another peer root.
  if (PEER_OPERATIONAL_ROLES.has(parent.role) || parent.role === 'quarantineDir' || parent.role === 'retainedOriginalsDir') {
    addUniqueIssue(issues, seenKeys, {
      code: 'STORAGE_TOPOLOGY_FORBIDDEN_CONTAINMENT',
      severity: 'error',
      roles: [parent.role, child.role],
      sanitizedMessage: `${parent.role} must not contain ${child.role}.`,
      ...withVolumes
    });
  }
}

export function buildAppStorageTopologySnapshot(
  overrides: Partial<StorageTopologySnapshot> = {}
): StorageTopologySnapshot {
  const effectiveDataRoot = overrides.dataRoot !== undefined ? overrides.dataRoot : appConfig.dataRoot;
  const derivedBase = typeof effectiveDataRoot === 'string' && effectiveDataRoot.trim().length > 0
    ? effectiveDataRoot
    : appConfig.dataRoot;

  return {
    dataRoot: effectiveDataRoot,
    galleryRoot: overrides.galleryRoot !== undefined ? overrides.galleryRoot : appConfig.galleryRoot,
    dbDir: overrides.dbDir !== undefined ? overrides.dbDir : appConfig.dbDir,
    privateDir: overrides.privateDir !== undefined ? overrides.privateDir : path.join(derivedBase, 'private'),
    thumbnailsDir: overrides.thumbnailsDir !== undefined ? overrides.thumbnailsDir : appConfig.thumbnailsDir,
    previewsDir: overrides.previewsDir !== undefined ? overrides.previewsDir : appConfig.previewsDir,
    quarantineDir: overrides.quarantineDir,
    backupRoot: overrides.backupRoot !== undefined ? overrides.backupRoot : appConfig.backupRoot,
    inboxRoot: overrides.inboxRoot,
    unpackInboxRoot: overrides.unpackInboxRoot,
    processingRoot: overrides.processingRoot,
    waitingRoot: overrides.waitingRoot,
    scanErrorReportDir:
      overrides.scanErrorReportDir !== undefined ? overrides.scanErrorReportDir : appConfig.scanErrorReportDir,
    catalogDir: overrides.catalogDir !== undefined ? overrides.catalogDir : path.join(derivedBase, 'catalog'),
    retainedOriginalsDir: overrides.retainedOriginalsDir
  };
}

export interface ValidateStorageTopologyOptions {
  /**
   * When true (default), inspect direct children of derivative cache roots
   * (thumbnailsDir/previewsDir) for symlinks/junctions overlapping protected roots.
   * Hot read-only availability probes can set this to false to avoid fs.readdirSync.
   */
  inspectDerivativeChildren?: boolean;
}

function runTopologyValidationOnEntries(
  rawEntries: Array<{ role: StorageTopologyRole; rawPath: string; volumeId?: number }>,
  options: ValidateStorageTopologyOptions = {}
): StorageTopologyValidationResult {
  const inspectDerivativeChildren = options.inspectDerivativeChildren ?? true;
  const issues: StorageTopologyIssue[] = [];
  const seenKeys = new Set<string>();
  const normalizedEntries: NormalizedTopologyEntry[] = [];
  const ancestorCache = new Map<string, AncestorProbeCacheEntry>();

  for (const { role, rawPath, volumeId } of rawEntries) {
    const withVolume = volumeId !== undefined ? { volumeIds: [volumeId] } : {};
    if (!path.isAbsolute(rawPath)) {
      addUniqueIssue(issues, seenKeys, {
        code: 'STORAGE_TOPOLOGY_NON_ABSOLUTE_PATH',
        severity: 'error',
        roles: [role],
        sanitizedMessage: `${role} must be an absolute path.`,
        ...withVolume
      });
      continue;
    }

    const resolvedPath = path.normalize(path.resolve(rawPath));
    if (PEER_OPERATIONAL_ROLES.has(role) && isFilesystemDiskRoot(resolvedPath)) {
      addUniqueIssue(issues, seenKeys, {
        code: 'STORAGE_TOPOLOGY_DISK_ROOT_FORBIDDEN',
        severity: 'error',
        roles: [role],
        sanitizedMessage: `${role} must not point directly to a filesystem disk root.`,
        ...withVolume
      });
      continue;
    }

    const { canonicalPath, exists, targetStat } = canonicalizeNearestExistingReadOnly(resolvedPath);
    if (PEER_OPERATIONAL_ROLES.has(role) && isFilesystemDiskRoot(canonicalPath)) {
      addUniqueIssue(issues, seenKeys, {
        code: 'STORAGE_TOPOLOGY_DISK_ROOT_FORBIDDEN',
        severity: 'error',
        roles: [role],
        sanitizedMessage: `${role} must not resolve to a filesystem disk root.`,
        ...withVolume
      });
      continue;
    }

    normalizedEntries.push({
      role,
      resolvedPath,
      canonicalPath,
      exists,
      targetStat,
      ...(volumeId !== undefined ? { volumeId } : {})
    });
  }

  // 1. Leaf and ancestor symlink / NTFS junction checks.
  for (const entry of normalizedEntries) {
    const withVolume = entry.volumeId !== undefined ? { volumeIds: [entry.volumeId] } : {};
    if (entry.exists && entry.targetStat?.isSymbolicLink()) {
      addUniqueIssue(issues, seenKeys, {
        code: 'STORAGE_TOPOLOGY_ROOT_SYMLINK',
        severity: 'error',
        roles: [entry.role],
        sanitizedMessage: `${entry.role} must not be a symlink or NTFS junction.`,
        ...withVolume
      });
    }

    const beforeAncestorLen = issues.length;
    checkAncestorSymlinks(entry, normalizedEntries, issues, seenKeys, ancestorCache);
    if (entry.volumeId !== undefined) {
      for (let i = beforeAncestorLen; i < issues.length; i += 1) {
        if (!issues[i]!.volumeIds) {
          issues[i]!.volumeIds = [entry.volumeId];
        }
      }
    }

    if (inspectDerivativeChildren && DERIVATIVE_CACHE_ROLES.has(entry.role)) {
      const beforeChildLen = issues.length;
      checkDerivativeDirectChildSymlinks(entry, normalizedEntries, issues, seenKeys);
      for (let i = beforeChildLen; i < issues.length; i += 1) {
        const issue = issues[i]!;
        if (issue.roles.includes('galleryRoot') && !issue.volumeIds) {
          const matchedVolIds = normalizedEntries
            .filter((item) => item.role === 'galleryRoot' && item.volumeId !== undefined)
            .map((item) => item.volumeId!);
          if (matchedVolIds.length > 0) {
            issue.volumeIds = matchedVolIds;
          }
        }
      }
    }

    if (QUARANTINE_OWNER_ROLES.has(entry.role)) {
      const beforeQuarantineLen = issues.length;
      checkImplicitQuarantineSymlinks(entry, issues, seenKeys);
      if (entry.volumeId !== undefined) {
        for (let i = beforeQuarantineLen; i < issues.length; i += 1) {
          if (!issues[i]!.volumeIds) {
            issues[i]!.volumeIds = [entry.volumeId];
          }
        }
      }
    }
  }

  // 2. Pairwise canonical overlap and containment checks across all configured roles.
  for (let leftIndex = 0; leftIndex < normalizedEntries.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < normalizedEntries.length; rightIndex += 1) {
      validateEntryPair(normalizedEntries[leftIndex]!, normalizedEntries[rightIndex]!, issues, seenKeys);
    }
  }

  return {
    ok: issues.length === 0,
    issues
  };
}

/**
 * Pure read-only global storage topology validator.
 * Performs ZERO filesystem writes or mkdirSync calls (Q1=A).
 */
export function validateStorageTopology(
  snapshot: StorageTopologySnapshot,
  options: ValidateStorageTopologyOptions = {}
): StorageTopologyValidationResult {
  const rawEntries = collectRawEntries(snapshot);
  return runTopologyValidationOnEntries(rawEntries, options);
}

const CORE_SYSTEM_ROLES = new Set<StorageTopologyRole>([
  'dataRoot',
  'dbDir',
  'privateDir',
  'thumbnailsDir',
  'previewsDir',
  'catalogDir',
  'scanErrorReportDir'
]);

/**
 * Multi-volume read-only storage topology validator (RFC §3.1).
 * Evaluates all 1..N storage volumes (online via realpathSync.native, offline via platform lexical paths),
 * per-volume waiting/processing roots, and core system directories with per-volume fault isolation.
 */
export function validateStorageTopologyV2(
  snapshot: StorageTopologySnapshotV2,
  options: ValidateStorageTopologyOptions = {}
): StorageTopologyValidationResultV2 {
  const effectiveDbDir =
    snapshot.dbDir ??
    (typeof snapshot.dbPath === 'string' && snapshot.dbPath.trim().length > 0 && snapshot.dbPath !== ':memory:'
      ? path.dirname(snapshot.dbPath)
      : null);

  const primaryVolume = snapshot.volumes.find((vol) => vol.volumeId === 1);
  const normalizeOptionalAbsoluteKey = (raw: string | null | undefined): string | null => {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) return null;
    return foldPathForCompare(path.normalize(path.resolve(trimmed)));
  };
  const primaryWaitingKey = normalizeOptionalAbsoluteKey(primaryVolume?.waitingRootPath);
  const primaryProcessingKey = normalizeOptionalAbsoluteKey(primaryVolume?.processingRootPath);
  const globalWaitingKey = normalizeOptionalAbsoluteKey(snapshot.globalWaitingRoot);
  const globalProcessingKey = normalizeOptionalAbsoluteKey(snapshot.globalProcessingRoot);
  // If the primary volume explicitly sets waitingRootPath / processingRootPath equal to the
  // mirrored legacy global setting, avoid emitting a duplicate unowned entry that collides with itself.
  const effectiveGlobalWaitingRoot =
    primaryWaitingKey !== null && primaryWaitingKey === globalWaitingKey ? null : snapshot.globalWaitingRoot;
  const effectiveGlobalProcessingRoot =
    primaryProcessingKey !== null && primaryProcessingKey === globalProcessingKey ? null : snapshot.globalProcessingRoot;

  const rawEntries: Array<{ role: StorageTopologyRole; rawPath: string; volumeId?: number }> = collectRawEntries({
    dataRoot: snapshot.dataRoot,
    dbDir: effectiveDbDir,
    privateDir: snapshot.privateDir,
    thumbnailsDir: snapshot.thumbnailsDir,
    previewsDir: snapshot.previewsDir,
    quarantineDir: snapshot.quarantineDir,
    backupRoot: snapshot.backupRoot,
    inboxRoot: snapshot.globalInboxRoot,
    unpackInboxRoot: snapshot.globalUnpackInboxRoot,
    processingRoot: effectiveGlobalProcessingRoot,
    waitingRoot: effectiveGlobalWaitingRoot,
    scanErrorReportDir: snapshot.scanErrorReportDir,
    catalogDir: snapshot.catalogDir,
    retainedOriginalsDir: snapshot.retainedOriginalsDir
  });

  if (Array.isArray(snapshot.downloadTaskRoots)) {
    const seenInboxKeys = new Set<string>();
    if (typeof snapshot.globalInboxRoot === 'string' && snapshot.globalInboxRoot.trim().length > 0) {
      const trimmedGlobal = snapshot.globalInboxRoot.trim();
      if (path.isAbsolute(trimmedGlobal)) {
        seenInboxKeys.add(foldPathForCompare(path.normalize(path.resolve(trimmedGlobal))));
      }
    }
    for (const targetRoot of snapshot.downloadTaskRoots) {
      if (typeof targetRoot !== 'string') {
        continue;
      }
      const trimmed = targetRoot.trim();
      if (trimmed.length === 0) {
        continue;
      }
      if (path.isAbsolute(trimmed)) {
        const key = foldPathForCompare(path.normalize(path.resolve(trimmed)));
        if (seenInboxKeys.has(key)) {
          continue;
        }
        seenInboxKeys.add(key);
      }
      rawEntries.push({ role: 'inboxRoot', rawPath: trimmed });
    }
  }

  for (const volume of snapshot.volumes) {
    if (typeof volume.rootPath === 'string' && volume.rootPath.trim().length > 0) {
      rawEntries.push({
        role: 'galleryRoot',
        rawPath: volume.rootPath.trim(),
        volumeId: volume.volumeId
      });
    }
    if (typeof volume.waitingRootPath === 'string' && volume.waitingRootPath.trim().length > 0) {
      rawEntries.push({
        role: 'waitingRoot',
        rawPath: volume.waitingRootPath.trim(),
        volumeId: volume.volumeId
      });
    }
    if (typeof volume.processingRootPath === 'string' && volume.processingRootPath.trim().length > 0) {
      rawEntries.push({
        role: 'processingRoot',
        rawPath: volume.processingRootPath.trim(),
        volumeId: volume.volumeId
      });
    }
  }

  const base = runTopologyValidationOnEntries(rawEntries, options);
  const blockedVolumeIdSet = new Set<number>();
  let globalTopologyBlocked = false;

  for (const issue of base.issues) {
    if (issue.volumeIds && issue.volumeIds.length > 0) {
      for (const volId of issue.volumeIds) {
        blockedVolumeIdSet.add(volId);
      }
    } else if (issue.roles.some((role) => CORE_SYSTEM_ROLES.has(role))) {
      globalTopologyBlocked = true;
    } else if (issue.roles.length > 0 && !issue.roles.includes('galleryRoot')) {
      globalTopologyBlocked = true;
    }
  }

  return {
    ok: base.ok,
    issues: base.issues,
    globalTopologyBlocked,
    blockedVolumeIds: [...blockedVolumeIdSet].sort((a, b) => a - b)
  };
}

export function buildCoreOnlyStorageTopologySnapshot(
  overrides: Partial<StorageTopologySnapshot> = {}
): StorageTopologySnapshot {
  return buildAppStorageTopologySnapshot({
    ...overrides,
    galleryRoot: null
  });
}

export function assertValidStorageTopology(
  snapshot: StorageTopologySnapshot,
  options: ValidateStorageTopologyOptions = {}
): void {
  const result = validateStorageTopology(snapshot, options);
  if (!result.ok) {
    throw new StorageTopologyError(result.issues);
  }
}

export class StorageTopologyValidator {
  validate(
    snapshot: StorageTopologySnapshot,
    options?: ValidateStorageTopologyOptions
  ): StorageTopologyValidationResult {
    return validateStorageTopology(snapshot, options);
  }

  assertValid(snapshot: StorageTopologySnapshot, options?: ValidateStorageTopologyOptions): void {
    assertValidStorageTopology(snapshot, options);
  }
}

export const storageTopologyValidator = new StorageTopologyValidator();
