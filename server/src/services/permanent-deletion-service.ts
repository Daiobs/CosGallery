import { createHash, randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { appConfig } from '../config/env.js';
import {
  assertStoragePersistentWritable,
  isStoragePersistentWritable
} from '../db/database-open-guard.js';
import { folderRepository, postRepository } from '../db/repositories.js';
import { databaseManager, runInWriteTransaction } from '../db/database.js';
import {
  assertLegacyPostTrashDeletePrecondition,
  assertLegacyPostUnowned,
  readLegacyPostTarget,
  requireCurrentTarget,
  targetChanged,
  type LegacyPostTarget,
  type LegacyPostTrashDeletePrecondition
} from '../db/legacy-post-removal.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import {
  PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER,
  PRIMARY_VOLUME_ID,
  type StorageVolumeIdentityMeta
} from '../db/storage-volume-bootstrap.js';
import { invalidateGalleryStatisticsCache } from './gallery-statistics-cache.js';
import type { VolumeRuntimeState } from '../types/models.js';
import { MediaTrashError } from '../utils/media-trash-error.js';
import { sanitizeHostPathsInMessage } from '../utils/path-sanitization.js';
import { normalizePath } from '../utils/path-utils.js';
import { log } from './log-service.js';
import {
  maintenanceOperationLock,
  PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME
} from './maintenance-operation-lock.js';
import { storageService } from './storage-service.js';
import { libraryIdentityService } from './library-identity-service.js';
import { runWithAdmissionBarrier } from './local-admission-lock.js';
import { shutdownCoordinator } from './shutdown-coordinator.js';
import {
  registerVolumeOfflineTransitionHook,
  volumeRegistryService,
  type VolumeRuntimeInfo
} from './volume-registry-service.js';
import {
  assertVolumeWritable,
  assertVolumeWritableForCommitSync,
  buildVolumeAvailabilityError,
  VolumeAvailabilityError
} from './volume-resolver.js';

const QUARANTINE_DIRECTORY_NAME = PERMANENT_DELETION_QUARANTINE_DIRECTORY_NAME;
const JOURNAL_VERSION_V1 = 1;
const JOURNAL_VERSION_V2 = 2;
const JOURNAL_VERSION_V3 = 3;
const MARKER_BATCH_SIZE = 64;

function postRecoveryPending(): MediaTrashError {
  return new MediaTrashError('LEGACY_POST_RECOVERY_PENDING', '无法核对图集删除记录，请保留恢复材料。');
}

type DeletionRoot = 'gallery' | 'thumbnails' | 'previews';

interface FileIdentity {
  device: string;
  inode: string;
  size: string;
  modifiedNanoseconds: string;
}

export interface PermanentDeletionRecoveryFailure {
  journalName: string;
  operationId: string | null;
  postId: number | null;
  folderSlug: string | null;
  createdAt: string | null;
  message: string;
  volumeId?: number | null;
}

export interface PermanentDeletionDeferredVolume {
  volumeId: number;
  volumeUuid: string;
  slug: string;
  displayName: string;
  state: VolumeRuntimeState;
  pendingOperationsCount: number;
}

export interface PermanentDeletionRecoveryStatus {
  failedCount: number;
  failures: PermanentDeletionRecoveryFailure[];
  deferredOfflineVolumes?: PermanentDeletionDeferredVolume[];
}

export interface VolumeDeletionRecoveryReport {
  volumeId: number;
  hasUnresolvedFailures: boolean;
  hasIndeterminateFailure: boolean;
  hasUnresolvedRestoreWithMissingOriginals: boolean;
  unresolvedOperationIds: string[];
  failureMessages: string[];
}

function listAllRegisteredVolumeRootsForSanitization(): string[] {
  try {
    const db = databaseManager.connection;
    if (!tableExists(db, 'storage_volumes')) return [];
    const rows = db.prepare('SELECT root_path FROM storage_volumes').all() as Array<{ root_path: string }>;
    return rows
      .map((row) => row.root_path)
      .filter((root) => Boolean(root) && root !== PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER);
  } catch {
    return [];
  }
}

function sanitizeRecoveryFailureMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : 'Unknown permanent deletion recovery error';
  return sanitizeHostPathsInMessage(raw, {
    knownRoots: [
      appConfig.galleryRoot,
      ...listAllRegisteredVolumeRootsForSanitization(),
      appConfig.thumbnailsDir,
      appConfig.previewsDir,
      appConfig.dataRoot,
      appConfig.dbDir,
      appConfig.backupRoot
    ],
    knownRootPlaceholder: '<configured-root>',
    hostPathPlaceholder: '<host-path>'
  });
}

interface DirectoryIdentity {
  device: string;
  inode: string;
}

interface DirectoryGuardEntry extends DirectoryIdentity {
  path: string;
  followConfiguredRoot: boolean;
}

interface DirectoryGuard {
  rootPath: string;
  rootRealPath: string;
  entries: DirectoryGuardEntry[];
}

interface DeletionJournalEntry {
  root: DeletionRoot;
  originalRelativePath: string;
  quarantineRelativePath: string;
  wasPresent: boolean;
  identity: FileIdentity | null;
}

interface DeletionJournal {
  version: 1 | 2 | 3;
  operationId: string;
  postId: number;
  folderSlug: string;
  createdAt: string;
  entries: DeletionJournalEntry[];
  operationKind?: 'work';
  volumeId?: number;
  volumeUuid?: string;
}

export interface RemovalFileTarget { root: DeletionRoot; relativePath: string; identity?: string; present?: boolean }

interface WorkCleanupOperation {
  operation_id: string; kind: string; target_id: number; mode: string; state: string; payload_json: string;
  volume_id?: number | null; volume_uuid?: string | null;
}
interface MediaCleanupReceipt {
  version: 1; operationId: string; workId: number; scopeDigest: string; entryCount: number; completedAt: string;
}
const cleanupScopeDigest = (operation: WorkCleanupOperation, snapshot: unknown) => createHash('sha256')
  .update(JSON.stringify({ operationId: operation.operation_id, workId: operation.target_id, mode: operation.mode, snapshot }))
  .digest('hex');

function confirmedTargets(files: RemovalFileTarget[], galleryRoot = appConfig.galleryRoot): Array<{ target: RemovalFileTarget; index: number }> {
  const targets = new Map<string, {target: RemovalFileTarget; index: number}>();
  for (const [index, target] of files.entries()) {
    if (!['gallery','thumbnails','previews'].includes(target.root)) throw new Error('Invalid confirmed removal root');
    const absolute = resolveRelativePathWithinRoot(getRootPath(target.root, galleryRoot), target.relativePath, 'Confirmed removal target');
    const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    if (!targets.has(key)) targets.set(key, {target, index});
  }
  return [...targets.values()];
}

function readMediaCleanupReceipt(operation: WorkCleanupOperation, galleryRoot = appConfig.galleryRoot): MediaCleanupReceipt | null {
  if (operation.kind !== 'work' || operation.mode !== 'permanent' || !['committed', 'cleanup_pending', 'completed'].includes(operation.state)) return null;
  const payload = JSON.parse(operation.payload_json);
  const receipt = payload.mediaCleanupReceipt as MediaCleanupReceipt | undefined;
  if (!receipt) return null;
  if (payload.workId !== operation.target_id || payload.mode !== 'permanent' || !Array.isArray(payload.snapshot?.files) ||
      receipt.version !== 1 || receipt.operationId !== operation.operation_id || receipt.workId !== operation.target_id ||
      receipt.scopeDigest !== cleanupScopeDigest(operation, payload.snapshot) ||
      receipt.entryCount !== confirmedTargets(payload.snapshot.files, galleryRoot).length ||
      typeof receipt.completedAt !== 'string' || !Number.isFinite(Date.parse(receipt.completedAt))) {
    throw new Error('媒体清理完成凭据与原确认范围不符；请保留恢复材料并核对。');
  }
  return receipt;
}

/** A durable receipt proves media cleanup only; internal journal cleanup may still be pending. */
export function hasVerifiedWorkMediaCleanup(operation: WorkCleanupOperation): boolean {
  try { return readMediaCleanupReceipt(operation) !== null; } catch { return false; }
}

export class SimulatedDeletionInterruptionError extends Error {
  constructor(message = 'Simulated process termination during permanent deletion') {
    super(message);
    this.name = 'SimulatedDeletionInterruptionError';
  }
}

export interface PermanentDeletionServiceHooks {
  rename?: (sourcePath: string, destinationPath: string) => Promise<void>;
  afterPostTargetsValidated?: () => Promise<void> | void;
  beforeJournalWrite?: (journal: Readonly<DeletionJournal>) => Promise<void> | void;
  afterQuarantine?: (journal: Readonly<DeletionJournal>) => Promise<void> | void;
  afterDatabaseCommit?: (journal: Readonly<DeletionJournal>) => Promise<void> | void;
  afterMediaCleanup?: (journal: Readonly<DeletionJournal>) => Promise<void> | void;
  afterMediaCleanupReceipt?: (journal: Readonly<DeletionJournal>) => Promise<void> | void;
  afterJournalRemoval?: (operationId: string) => Promise<void> | void;
}

interface ValidatedDeletionTarget {
  root: DeletionRoot;
  rootPath: string;
  originalPath: string;
  originalRelativePath: string;
  quarantinePath: string;
  quarantineRelativePath: string;
  wasPresent: boolean;
  identity: FileIdentity | null;
}

function getRootPath(root: DeletionRoot, galleryRoot = appConfig.galleryRoot): string {
  if (root === 'gallery') return galleryRoot;
  if (root === 'thumbnails') return appConfig.thumbnailsDir;
  return appConfig.previewsDir;
}

function isMissingFileError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function toIdentity(stats: Awaited<ReturnType<typeof fs.lstat>>): FileIdentity {
  const bigintStats = stats as unknown as {
    dev: bigint | number;
    ino: bigint | number;
    size: bigint | number;
    mtimeNs?: bigint;
    mtimeMs: number;
  };

  return {
    device: String(bigintStats.dev),
    inode: String(bigintStats.ino),
    size: String(bigintStats.size),
    modifiedNanoseconds: bigintStats.mtimeNs !== undefined
      ? String(bigintStats.mtimeNs)
      : String(Math.round(bigintStats.mtimeMs * 1_000_000))
  };
}

function identitiesMatch(left: FileIdentity, right: FileIdentity): boolean {
  return left.device === right.device &&
    left.inode === right.inode &&
    left.size === right.size &&
    left.modifiedNanoseconds === right.modifiedNanoseconds;
}

function toDirectoryIdentity(stats: { dev: bigint | number; ino: bigint | number }): DirectoryIdentity {
  return {
    device: String(stats.dev),
    inode: String(stats.ino)
  };
}

function directoryIdentitiesMatch(left: DirectoryIdentity, right: DirectoryIdentity): boolean {
  return left.device === right.device && left.inode === right.inode;
}

function isPathWithin(rootPath: string, targetPath: string): boolean {
  const relative = path.relative(rootPath, targetPath);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function captureDirectoryGuard(rootPath: string, directoryPath: string, label: string): DirectoryGuard {
  const resolvedRoot = path.resolve(rootPath);
  const resolvedDirectory = path.resolve(directoryPath);
  if (!isPathWithin(resolvedRoot, resolvedDirectory)) {
    throw new Error(`${label} is outside its configured root`);
  }

  const rootRealPath = fsSync.realpathSync.native(resolvedRoot);
  const rootStats = fsSync.statSync(resolvedRoot, { bigint: true });
  if (!rootStats.isDirectory()) throw new Error(`Configured root is not a directory: ${resolvedRoot}`);

  const entries: DirectoryGuardEntry[] = [{
    path: resolvedRoot,
    followConfiguredRoot: true,
    ...toDirectoryIdentity(rootStats)
  }];
  const relative = path.relative(resolvedRoot, resolvedDirectory);
  let currentPath = resolvedRoot;
  for (const segment of relative ? relative.split(path.sep) : []) {
    currentPath = path.join(currentPath, segment);
    const stats = fsSync.lstatSync(currentPath, { bigint: true });
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error(`${label} traverses a non-directory or symbolic link`);
    }
    const realPath = fsSync.realpathSync.native(currentPath);
    if (!isPathWithin(rootRealPath, realPath)) {
      throw new Error(`${label} resolves outside its configured root`);
    }
    entries.push({
      path: currentPath,
      followConfiguredRoot: false,
      ...toDirectoryIdentity(stats)
    });
  }

  return { rootPath: resolvedRoot, rootRealPath, entries };
}

function assertDirectoryGuardStable(guard: DirectoryGuard, label: string): void {
  if (fsSync.realpathSync.native(guard.rootPath) !== guard.rootRealPath) {
    throw new Error(`${label} configured root changed during the filesystem operation`);
  }

  for (const entry of guard.entries) {
    const stats = entry.followConfiguredRoot
      ? fsSync.statSync(entry.path, { bigint: true })
      : fsSync.lstatSync(entry.path, { bigint: true });
    if (!stats.isDirectory() || (!entry.followConfiguredRoot && stats.isSymbolicLink()) ||
        !directoryIdentitiesMatch(toDirectoryIdentity(stats), entry)) {
      throw new Error(`${label} parent directory changed during the filesystem operation`);
    }
  }
}

function assertMatchingFileSync(targetPath: string, identity: FileIdentity, label: string): void {
  const stats = fsSync.lstatSync(targetPath, { bigint: true });
  if (!stats.isFile() || stats.isSymbolicLink() || !identitiesMatch(toIdentity(stats as unknown as Awaited<ReturnType<typeof fs.lstat>>), identity)) {
    throw new Error(`${label} no longer matches the file recorded in the deletion journal`);
  }
}

function lstatSyncIfPresent(targetPath: string): fsSync.Stats | fsSync.BigIntStats | null {
  try {
    return fsSync.lstatSync(targetPath, { bigint: true });
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

function resolveRelativePathWithinRoot(rootPath: string, relativePath: string, label: string): string {
  if (!relativePath || path.isAbsolute(relativePath)) {
    throw new Error(`${label} must be a non-empty relative path`);
  }

  const resolvedRoot = path.resolve(rootPath);
  const resolvedPath = path.resolve(resolvedRoot, relativePath);
  const relative = path.relative(resolvedRoot, resolvedPath);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`${label} is outside its configured root`);
  }

  return resolvedPath;
}

async function lstatIfPresent(targetPath: string, useBigInt = false): Promise<Awaited<ReturnType<typeof fs.lstat>> | null> {
  try {
    return useBigInt
      ? await fs.lstat(targetPath, { bigint: true }) as unknown as Awaited<ReturnType<typeof fs.lstat>>
      : await fs.lstat(targetPath);
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

async function assertNoSymlinkTraversal(rootPath: string, targetPath: string, label: string): Promise<void> {
  const resolvedRoot = path.resolve(rootPath);
  const relative = path.relative(resolvedRoot, targetPath);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`${label} is outside its configured root`);
  }

  const rootStats = await fs.stat(resolvedRoot);
  if (!rootStats.isDirectory()) {
    throw new Error(`Configured root is not a directory: ${resolvedRoot}`);
  }

  let currentPath = resolvedRoot;
  for (const segment of relative.split(path.sep)) {
    currentPath = path.join(currentPath, segment);
    const stats = await lstatIfPresent(currentPath);
    if (!stats) return;
    if (stats.isSymbolicLink()) {
      throw new Error(`${label} traverses a symbolic link`);
    }
  }
}

async function validateExistingFile(rootPath: string, targetPath: string, label: string): Promise<{
  wasPresent: boolean;
  identity: FileIdentity | null;
}> {
  await assertNoSymlinkTraversal(rootPath, targetPath, label);
  const stats = await lstatIfPresent(targetPath, true);
  if (!stats) {
    return { wasPresent: false, identity: null };
  }
  if (!stats.isFile()) {
    throw new Error(`${label} is not a regular file`);
  }
  return { wasPresent: true, identity: toIdentity(stats) };
}

async function ensurePrivateDirectory(rootPath: string, directoryPath: string): Promise<void> {
  await assertNoSymlinkTraversal(rootPath, directoryPath, 'Quarantine directory');
  await fs.mkdir(directoryPath, { recursive: true, mode: 0o700 });
  await assertNoSymlinkTraversal(rootPath, directoryPath, 'Quarantine directory');
  const stats = await fs.lstat(directoryPath);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error('Quarantine path is not a private directory');
  }
}

async function assertMatchingFile(targetPath: string, identity: FileIdentity, label: string): Promise<boolean> {
  const stats = await lstatIfPresent(targetPath, true);
  if (!stats) return false;
  if (!stats.isFile() || stats.isSymbolicLink() || !identitiesMatch(toIdentity(stats), identity)) {
    throw new Error(`${label} no longer matches the quarantined file recorded in the deletion journal`);
  }
  return true;
}

async function pruneEmptyAncestors(rootPath: string, startDirectory: string, stopDirectory = path.resolve(rootPath)): Promise<void> {
  const resolvedRoot = path.resolve(rootPath);
  const resolvedStop = path.resolve(stopDirectory);
  let currentDirectory = path.resolve(startDirectory);

  while (currentDirectory !== resolvedStop && currentDirectory !== resolvedRoot) {
    const relative = path.relative(resolvedRoot, currentDirectory);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('Directory pruning target is outside its configured root');
    }

    await assertNoSymlinkTraversal(resolvedRoot, currentDirectory, 'Directory pruning target');
    try {
      const directoryStats = fsSync.lstatSync(currentDirectory, { bigint: true });
      if (!directoryStats.isDirectory() || directoryStats.isSymbolicLink()) {
        throw new Error('Directory pruning target is not a real directory');
      }
      const parentGuard = captureDirectoryGuard(resolvedRoot, path.dirname(currentDirectory), 'Directory pruning target');
      assertDirectoryGuardStable(parentGuard, 'Directory pruning target');
      const currentStats = fsSync.lstatSync(currentDirectory, { bigint: true });
      if (!directoryIdentitiesMatch(toDirectoryIdentity(currentStats), toDirectoryIdentity(directoryStats))) {
        throw new Error('Directory pruning target changed during the filesystem operation');
      }
      fsSync.rmdirSync(currentDirectory);
      assertDirectoryGuardStable(parentGuard, 'Directory pruning target');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        currentDirectory = path.dirname(currentDirectory);
        continue;
      }
      if (code === 'ENOTEMPTY' || code === 'EEXIST') return;
      throw error;
    }

    currentDirectory = path.dirname(currentDirectory);
  }
}

function parseJournal(value: unknown): DeletionJournal {
  if (!value || typeof value !== 'object') throw new Error('Deletion journal is not an object');
  const candidate = value as Partial<DeletionJournal>;
  if ((candidate.version !== JOURNAL_VERSION_V1 && candidate.version !== JOURNAL_VERSION_V2 && candidate.version !== JOURNAL_VERSION_V3) ||
      typeof candidate.operationId !== 'string' || !/^[0-9a-f-]{36}$/i.test(candidate.operationId) ||
      !Number.isSafeInteger(candidate.postId) || Number(candidate.postId) <= 0 ||
      typeof candidate.folderSlug !== 'string' ||
      typeof candidate.createdAt !== 'string' ||
      !Array.isArray(candidate.entries) ||
      (candidate.operationKind !== undefined && candidate.operationKind !== 'work') ||
      (candidate.volumeId !== undefined && (!Number.isSafeInteger(candidate.volumeId) || candidate.volumeId <= 0)) ||
      (candidate.volumeUuid !== undefined && (typeof candidate.volumeUuid !== 'string' || candidate.volumeUuid.trim().length === 0))) {
    throw new Error('Deletion journal metadata is invalid');
  }
  if (candidate.version === JOURNAL_VERSION_V2) {
    if (
      !Number.isSafeInteger(candidate.volumeId)
      || Number(candidate.volumeId) <= 0
      || typeof candidate.volumeUuid !== 'string'
      || candidate.volumeUuid.trim().length === 0
    ) {
      throw new Error('Deletion journal v2 requires valid volumeId and volumeUuid');
    }
  }
  if (candidate.version === JOURNAL_VERSION_V3 &&
      (candidate.operationKind !== undefined || candidate.volumeId === undefined ||
       (!candidate.volumeUuid && candidate.volumeId !== PRIMARY_VOLUME_ID))) {
    throw new Error('Deletion journal v3 requires a Post and a valid volume binding');
  }

  for (const entry of candidate.entries) {
    if (!entry || typeof entry !== 'object' ||
        !['gallery', 'thumbnails', 'previews'].includes(entry.root) ||
        typeof entry.originalRelativePath !== 'string' ||
        typeof entry.quarantineRelativePath !== 'string' ||
        typeof entry.wasPresent !== 'boolean' ||
        (entry.wasPresent && (!entry.identity || typeof entry.identity !== 'object')) ||
        (!entry.wasPresent && entry.identity !== null)) {
      throw new Error('Deletion journal entry is invalid');
    }

    if (entry.identity && (
      typeof entry.identity.device !== 'string' ||
      typeof entry.identity.inode !== 'string' ||
      typeof entry.identity.size !== 'string' ||
      typeof entry.identity.modifiedNanoseconds !== 'string'
    )) {
      throw new Error('Deletion journal file identity is invalid');
    }

    const normalizedOriginalPath = normalizePath(entry.originalRelativePath);
    if (normalizedOriginalPath === QUARANTINE_DIRECTORY_NAME || normalizedOriginalPath.startsWith(`${QUARANTINE_DIRECTORY_NAME}/`)) {
      throw new Error('Deletion journal original path overlaps private quarantine storage');
    }

    const expectedPrefix = `${normalizePath(path.join(QUARANTINE_DIRECTORY_NAME, 'files', candidate.operationId))}/`;
    const normalizedQuarantinePath = normalizePath(entry.quarantineRelativePath);
    if (!normalizedQuarantinePath.startsWith(expectedPrefix) || normalizedQuarantinePath === expectedPrefix) {
      throw new Error('Deletion journal quarantine path is invalid');
    }
  }

  return candidate as DeletionJournal;
}

interface TrackedRecoveryFailure {
  volumeId: number;
  blocksVolume: boolean;
  failure: PermanentDeletionRecoveryFailure;
  scopeKnown: boolean;
  operationKind: 'post' | 'work' | null;
  postId: number | null;
  targetKeys: Set<string>;
}

interface TrackedPendingWorkTargets {
  volumeId: number;
  journalName: string;
  targetKeys: Set<string>;
}

function toRecoveryMapKey(volumeId: number, journalName: string): string {
  return `${volumeId}:${journalName}`;
}

function toTargetScopeKey(root: DeletionRoot, relativePath: string, volumeId = PRIMARY_VOLUME_ID): string {
  const normalized = normalizePath(relativePath).replace(/^\/+/, '');
  const folded = process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized;
  return root === 'gallery' ? `vol:${volumeId}:${root}:${folded}` : `${root}:${folded}`;
}

function buildJournalTargetKeys(journal: DeletionJournal, fallbackVolumeId = PRIMARY_VOLUME_ID): Set<string> {
  const keys = new Set<string>();
  const volId = journal.volumeId ?? fallbackVolumeId;
  for (const entry of journal.entries) {
    keys.add(toTargetScopeKey(entry.root, entry.originalRelativePath, volId));
  }
  return keys;
}

export class PermanentDeletionService {
  private readonly renameFile: (sourcePath: string, destinationPath: string) => Promise<void>;
  private recoveryFailures = new Map<string, TrackedRecoveryFailure>();
  private pendingWorkTargetKeys = new Map<string, TrackedPendingWorkTargets>();
  private deferredOfflineVolumes = new Map<number, PermanentDeletionDeferredVolume>();
  /**
   * Volumes confirmed clean of pending 2PC deletion journals in this session (HIGH-2a).
   * Automatically cleared whenever a volume goes offline or cache invalidates so hot-replug
   * triggers deferred 2PC recovery before any non-scan write touches the volume.
   */
  private verifiedCleanVolumes = new Set<number>();

  constructor(private readonly hooks: PermanentDeletionServiceHooks = {}) {
    this.renameFile = hooks.rename ?? ((sourcePath, destinationPath) => fs.rename(sourcePath, destinationPath));
    registerVolumeOfflineTransitionHook((volumeId) => {
      if (volumeId !== undefined) {
        this.verifiedCleanVolumes.delete(volumeId);
      } else {
        this.verifiedCleanVolumes.clear();
      }
    });
  }

  getRecoveryStatus(): PermanentDeletionRecoveryStatus {
    const failures = [...this.recoveryFailures.values()]
      .map((entry) => entry.failure)
      .sort((left, right) => left.journalName.localeCompare(right.journalName));
    const deferredOfflineVolumes = [...this.deferredOfflineVolumes.values()]
      .sort((left, right) => left.volumeId - right.volumeId);
    return {
      failedCount: failures.length,
      failures,
      ...(deferredOfflineVolumes.length > 0 ? { deferredOfflineVolumes } : {})
    };
  }

  private resolveVolumeRootPath(info: VolumeRuntimeInfo | null | undefined): string {
    if (!info) return appConfig.galleryRoot;
    return info.volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER
      ? appConfig.galleryRoot
      : info.volume.root_path;
  }

  private parseVolumeIdentityMeta(raw: string | null | undefined): StorageVolumeIdentityMeta | null {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as StorageVolumeIdentityMeta;
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  private probeVolumeInfo(volumeId: number): {
    info: VolumeRuntimeInfo | null;
    volumeRoot: string;
    volumeUuid: string | null;
    isPrimary: boolean;
  } {
    const db = databaseManager.connection;
    if (!tableExists(db, 'storage_volumes')) {
      return {
        info: null,
        volumeRoot: appConfig.galleryRoot,
        volumeUuid: null,
        isPrimary: volumeId === PRIMARY_VOLUME_ID
      };
    }
    const records = volumeRegistryService.listRecords(db);
    if (records.length === 0) {
      return {
        info: null,
        volumeRoot: appConfig.galleryRoot,
        volumeUuid: null,
        isPrimary: volumeId === PRIMARY_VOLUME_ID
      };
    }
    const info =
      volumeRegistryService.probeVolumeById(db, volumeId, {
        fullIdentityPreflight: true,
        requireVerifiedIdentity: true,
        allowV2ReconnectPersist: true,
        readOnlyProbe: false,
        includeBackupProbe: false,
        includeIndexedCounts: false
      }) ?? null;
    if (!info) {
      throw new VolumeAvailabilityError({
        status: 404,
        code: 'VOLUME_NOT_FOUND',
        message: `Storage volume #${volumeId} was not found.`,
        volumeId,
        volumeName: `Volume #${volumeId}`,
        volumeStatus: 'offline_preserved'
      });
    }
    return {
      info,
      volumeRoot: this.resolveVolumeRootPath(info),
      volumeUuid: info.volume.volume_uuid,
      isPrimary: info.volume.is_primary === 1
    };
  }

  private countPendingRemovalOpsForVolume(volumeId: number): number {
    const db = databaseManager.connection;
    if (!tableExists(db, 'removal_operations')) return 0;
    const hasVolumeCol = tableHasColumn(db, 'removal_operations', 'volume_id');
    const rows = (
      hasVolumeCol
        ? db
            .prepare(
              `SELECT operation_id, kind, target_id, volume_id, payload_json
               FROM removal_operations
               WHERE state IN ('executing', 'committed', 'cleanup_pending', 'recovery_pending')
                 AND (volume_id IS NULL OR volume_id = ?)`
            )
            .all(volumeId)
        : db
            .prepare(
              `SELECT operation_id, kind, target_id, NULL AS volume_id, payload_json
               FROM removal_operations
               WHERE state IN ('executing', 'committed', 'cleanup_pending', 'recovery_pending')`
            )
            .all()
    ) as Array<{
      operation_id: string;
      kind: string;
      target_id: number;
      volume_id: number | null;
      payload_json: string;
    }>;
    let count = 0;
    for (const row of rows) {
      if (this.resolveOperationVolumeId(row) === volumeId) {
        count += 1;
      }
    }
    return count;
  }

  private clearRecoveryState(): void {
    this.recoveryFailures.clear();
    this.pendingWorkTargetKeys.clear();
    this.deferredOfflineVolumes.clear();
    this.verifiedCleanVolumes.clear();
  }

  private recordRecoveryFailure(
    journalName: string,
    error: unknown,
    journal?: DeletionJournal,
    options: { scopeKnown?: boolean; volumeId?: number } = {}
  ): string {
    const volumeId = options.volumeId ?? journal?.volumeId ?? PRIMARY_VOLUME_ID;
    const mapKey = toRecoveryMapKey(volumeId, journalName);
    const scopeKnown = options.scopeKnown ?? Boolean(
      journal && `${journal.operationId}.json` === journalName && journal.entries.length > 0
    );
    this.recoveryFailures.set(mapKey, {
      volumeId,
      blocksVolume: journal?.version === JOURNAL_VERSION_V3,
      failure: {
        journalName,
        operationId: journal?.operationId ?? null,
        postId: journal?.postId ?? null,
        folderSlug: journal?.folderSlug ?? null,
        createdAt: journal?.createdAt ?? null,
        message: sanitizeRecoveryFailureMessage(error),
        volumeId
      },
      scopeKnown,
      operationKind: scopeKnown && journal ? (journal.operationKind === 'work' ? 'work' : 'post') : null,
      postId: scopeKnown && journal ? journal.postId : null,
      targetKeys: scopeKnown && journal ? buildJournalTargetKeys(journal, volumeId) : new Set<string>()
    });
    return mapKey;
  }

  private setPendingWorkTargets(volumeId: number, journalName: string, journal: DeletionJournal): string {
    const mapKey = toRecoveryMapKey(volumeId, journalName);
    this.pendingWorkTargetKeys.set(mapKey, {
      volumeId,
      journalName,
      targetKeys: buildJournalTargetKeys(journal, volumeId)
    });
    return mapKey;
  }

  /**
   * Intentional safety-first fault-domain exception (R3-03 ruling):
   * Healthy cold-disk disconnects and known-scope (`scopeKnown = true`) recovery failures on another
   * volume NEVER block unrelated permanent deletions on online volumes (verified by R2-07).
   * However, when ANY volume has an unresolved INDETERMINATE (`scopeKnown = false`) journal failure
   * (corrupt/unparseable JSON, unreadable journals directory, or cross-volume journal identity
   * mismatch), permanent deletion fails closed globally across volumes because `thumbnailsDir` and
   * `previewsDir` (and their quarantine subdirectories) are globally shared across all volumes and
   * an unreadable/corrupt journal cannot safely prove zero target overlap against shared cache roots.
   * Browsing, scanning, and soft-trash on online volumes remain unaffected.
   */
  private assertNoIndeterminateRecoveryFailure(operationLabel: string): void {
    const indeterminate = [...this.recoveryFailures.values()]
      .filter((entry) => !entry.scopeKnown)
      .map((entry) => entry.failure.journalName)
      .sort((left, right) => left.localeCompare(right));
    if (indeterminate.length > 0) {
      throw new Error(
        `${operationLabel} is blocked because pending deletion recovery has unresolved journal(s) with indeterminate targets (${indeterminate.join(', ')}). Resolve pending deletion recovery before starting new deletions.`
      );
    }
  }

  private hasUnresolvedMissingJournalPostOperation(volumeId: number): boolean {
    if (storageService.getState().usingInMemoryDatabase) return false;
    const db = databaseManager.connection;
    if (!tableExists(db, 'removal_operations')) return false;
    const hasVolumeCol = tableHasColumn(db, 'removal_operations', 'volume_id');
    const rows = (
      hasVolumeCol
        ? db
            .prepare(
              `SELECT operation_id, target_id, state, volume_id, payload_json
               FROM removal_operations
               WHERE kind = 'post'
                 AND mode = 'permanent'
                 AND state IN ('executing', 'committed', 'cleanup_pending', 'recovery_pending')`
            )
            .all()
        : db
            .prepare(
              `SELECT operation_id, target_id, state, NULL AS volume_id, payload_json
               FROM removal_operations
               WHERE kind = 'post'
                 AND mode = 'permanent'
                 AND state IN ('executing', 'committed', 'cleanup_pending', 'recovery_pending')`
            )
            .all()
    ) as Array<{
      operation_id: string;
      target_id: number;
      state: string;
      volume_id: number | null;
      payload_json: string;
    }>;

    for (const row of rows) {
      const opVolumeId = this.resolvePostOperationVolumeId(
        row.operation_id,
        row.target_id,
        row.volume_id,
        row.payload_json
      );
      if (opVolumeId !== volumeId) continue;
      const tracked = this.recoveryFailures.get(toRecoveryMapKey(volumeId, `${row.operation_id}.json`));
      // Historical v1/v2 journals still on disk with known scope permit disjoint writes on the same volume
      // (same postId and overlapping target paths remain blocked by assertPostTargetsNotBlockedByRecovery).
      if (tracked && tracked.scopeKnown && !tracked.blocksVolume) {
        continue;
      }
      return true;
    }
    return false;
  }

  private assertNoPendingPostRecovery(volumeId: number, volumeReport?: VolumeDeletionRecoveryReport): void {
    for (const tracked of this.recoveryFailures.values()) {
      if (tracked.volumeId === volumeId && tracked.blocksVolume) throw postRecoveryPending();
    }
    if (this.hasUnresolvedMissingJournalPostOperation(volumeId)) {
      throw postRecoveryPending();
    }
    if (volumeReport?.hasUnresolvedFailures) {
      if (volumeReport.hasIndeterminateFailure) {
        this.assertNoIndeterminateRecoveryFailure('Permanent deletion');
        throw new Error(
          `Permanent deletion is blocked on storage volume #${volumeId} because pending deletion recovery has unresolved indeterminate failure(s).`
        );
      }
      for (const opId of volumeReport.unresolvedOperationIds) {
        const mapKey = toRecoveryMapKey(volumeId, `${opId}.json`);
        const trackedFailure = this.recoveryFailures.get(mapKey);
        if (trackedFailure && trackedFailure.scopeKnown && !trackedFailure.blocksVolume) {
          continue;
        }
        if (this.pendingWorkTargetKeys.has(mapKey)) {
          continue;
        }
        throw postRecoveryPending();
      }
    }
  }

  private assertPostIdNotBlockedByRecovery(postId: number): void {
    this.assertNoIndeterminateRecoveryFailure('Permanent post deletion');
    for (const tracked of this.recoveryFailures.values()) {
      if (tracked.scopeKnown && tracked.operationKind !== 'work' && tracked.postId === postId) {
        throw new Error(
          `Permanent post deletion is blocked because post #${postId} has an unresolved deletion recovery journal (${tracked.failure.journalName}). Resolve pending recovery before deleting this post.`
        );
      }
    }
  }

  private assertPostTargetsNotBlockedByRecovery(
    postId: number,
    targets: ReadonlyArray<Pick<ValidatedDeletionTarget, 'root' | 'originalRelativePath'>>,
    volumeId = PRIMARY_VOLUME_ID
  ): void {
    this.assertPostIdNotBlockedByRecovery(postId);
    const requestedKeys = targets.map((target) => toTargetScopeKey(target.root, target.originalRelativePath, volumeId));
    for (const tracked of this.recoveryFailures.values()) {
      if (!tracked.scopeKnown) continue;
      if (requestedKeys.some((key) => tracked.targetKeys.has(key))) {
        throw new Error(
          `Permanent post deletion is blocked because target files overlap an unresolved deletion recovery journal (${tracked.failure.journalName}). Resolve pending recovery before deleting overlapping files.`
        );
      }
    }
    for (const trackedWork of this.pendingWorkTargetKeys.values()) {
      if (requestedKeys.some((key) => trackedWork.targetKeys.has(key))) {
        throw new Error(
          `Permanent post deletion is blocked because target files overlap a pending Work deletion recovery journal (${trackedWork.journalName}). Resolve pending recovery before deleting overlapping files.`
        );
      }
    }
  }

  private assertJournalMatchesVolume(
    journal: DeletionJournal,
    target: {
      volumeId: number;
      volumeUuid: string | null;
      isPrimary: boolean;
    }
  ): void {
    if (journal.volumeId !== undefined && journal.volumeId !== target.volumeId) {
      throw new Error(
        `Deletion journal volumeId (${journal.volumeId}) does not match target storage volume #${target.volumeId}`
      );
    }
    if (journal.volumeUuid !== undefined) {
      if (!target.volumeUuid || journal.volumeUuid !== target.volumeUuid) {
        throw new Error(
          `Deletion journal volumeUuid does not match target storage volume #${target.volumeId}`
        );
      }
    }
    if (journal.version === JOURNAL_VERSION_V3) {
      if (!journal.volumeUuid && (!target.isPrimary || target.volumeId !== PRIMARY_VOLUME_ID || target.volumeUuid)) {
        throw new Error('Unbound v3 deletion journal requires an unbootstrapped primary volume');
      }
      // V3 checks the mandatory receipt separately, without consulting a possibly reused Post ID.
      return;
    }
    if (
      journal.version === JOURNAL_VERSION_V1
      && journal.volumeId === undefined
      && journal.volumeUuid === undefined
      && (!target.isPrimary || target.volumeId !== PRIMARY_VOLUME_ID)
    ) {
      throw new Error(
        `Legacy v1 deletion journal without volume binding is only permitted on the primary storage volume, not volume #${target.volumeId}`
      );
    }

    const db = databaseManager.connection;
    if (tableExists(db, 'removal_operations')) {
      const hasVolumeCol = tableHasColumn(db, 'removal_operations', 'volume_id');
      const opRow = (
        hasVolumeCol
          ? db
              .prepare(
                'SELECT kind, target_id, volume_id, volume_uuid FROM removal_operations WHERE operation_id = ?'
              )
              .get(journal.operationId)
          : db
              .prepare(
                'SELECT kind, target_id, NULL AS volume_id, NULL AS volume_uuid FROM removal_operations WHERE operation_id = ?'
              )
              .get(journal.operationId)
      ) as { kind: string; target_id: number; volume_id: number | null; volume_uuid: string | null } | undefined;
      if (opRow) {
        const expectedKind = journal.operationKind === 'work' ? 'work' : 'post';
        if (opRow.kind !== expectedKind || opRow.target_id !== journal.postId) {
          throw new Error('Deletion journal does not match persisted removal operation target');
        }
        if (opRow.volume_id !== null && opRow.volume_id !== undefined && opRow.volume_id !== target.volumeId) {
          throw new Error(
            `Persisted removal operation belongs to storage volume #${opRow.volume_id}, not volume #${target.volumeId}`
          );
        }
        if (opRow.volume_uuid && target.volumeUuid && opRow.volume_uuid !== target.volumeUuid) {
          throw new Error(
            `Persisted removal operation volumeUuid does not match target storage volume #${target.volumeId}`
          );
        }
        if (opRow.volume_uuid && journal.volumeUuid && opRow.volume_uuid !== journal.volumeUuid) {
          throw new Error('Deletion journal volumeUuid does not match persisted removal operation');
        }
      }
    }

    if (journal.operationKind !== 'work') {
      const post = postRepository.findById(journal.postId);
      if (post) {
        const postVolumeId = this.resolveFolderVolumeId(post.folder_id);
        if (postVolumeId !== target.volumeId) {
          throw new Error(
            `Deletion journal post #${journal.postId} belongs to storage volume #${postVolumeId}, not volume #${target.volumeId}`
          );
        }
      }
    }
  }

  private async hasAnyMissingGalleryOriginal(journal: DeletionJournal, galleryRoot: string): Promise<boolean> {
    for (const entry of journal.entries) {
      if (entry.root !== 'gallery' || !entry.wasPresent) continue;
      try {
        const originalPath = resolveRelativePathWithinRoot(galleryRoot, entry.originalRelativePath, 'Journal original path');
        const stats = await lstatIfPresent(originalPath);
        if (!stats) {
          return true;
        }
      } catch {
        return true;
      }
    }
    return false;
  }

  private async assertWorkRemovalNotBlockedByPendingJournals(
    workId: number,
    targets: ReadonlyArray<Pick<ValidatedDeletionTarget, 'root' | 'originalRelativePath'>>,
    galleryRoot = appConfig.galleryRoot,
    volumeId = PRIMARY_VOLUME_ID,
    volumeUuid: string | null = null,
    isPrimary = volumeId === PRIMARY_VOLUME_ID
  ): Promise<void> {
    this.assertNoPendingPostRecovery(volumeId);
    this.assertNoIndeterminateRecoveryFailure('Permanent work file removal');
    const journalDirectory = path.join(galleryRoot, QUARANTINE_DIRECTORY_NAME, 'journals');
    const requestedKeys = new Set(targets.map((target) => toTargetScopeKey(target.root, target.originalRelativePath, volumeId)));

    // Also block if any tracked offline/other-volume failure or pending Work deletion overlaps shared cache targets.
    for (const tracked of this.recoveryFailures.values()) {
      if (!tracked.scopeKnown) continue;
      for (const key of requestedKeys) {
        if (tracked.targetKeys.has(key)) {
          throw new Error(
            `Permanent work file removal is blocked because target files overlap an unresolved deletion journal (${tracked.failure.journalName}).`
          );
        }
      }
    }
    for (const trackedWork of this.pendingWorkTargetKeys.values()) {
      for (const key of requestedKeys) {
        if (trackedWork.targetKeys.has(key)) {
          throw new Error(
            `Permanent work file removal is blocked because target files overlap an unresolved deletion journal (${trackedWork.journalName}).`
          );
        }
      }
    }

    let journalNames: string[];
    try {
      const directoryStats = await lstatIfPresent(journalDirectory);
      if (!directoryStats) return;
      await assertNoSymlinkTraversal(galleryRoot, journalDirectory, 'Deletion journal directory');
      if (!directoryStats.isDirectory() || directoryStats.isSymbolicLink()) {
        throw new Error('Deletion journal path is not a directory');
      }
      journalNames = (await fs.readdir(journalDirectory))
        .filter((name) => name.endsWith('.json'))
        .sort((left, right) => left.localeCompare(right));
    } catch (error) {
      throw new Error(
        `Permanent work file removal is blocked because deletion recovery journal directory cannot be verified (${sanitizeRecoveryFailureMessage(error)}).`
      );
    }

    for (const journalName of journalNames) {
      let journal: DeletionJournal;
      try {
        const journalPath = resolveRelativePathWithinRoot(
          galleryRoot,
          path.join(QUARANTINE_DIRECTORY_NAME, 'journals', journalName),
          'Deletion journal path'
        );
        await assertNoSymlinkTraversal(galleryRoot, journalPath, 'Deletion journal path');
        const stats = await fs.lstat(journalPath);
        if (!stats.isFile() || stats.isSymbolicLink()) {
          throw new Error(`Deletion journal is not a regular file: ${journalName}`);
        }
        journal = parseJournal(JSON.parse(await fs.readFile(journalPath, 'utf8')));
        if (`${journal.operationId}.json` !== journalName) {
          throw new Error('Deletion journal does not match its filename');
        }
        this.assertJournalMatchesVolume(journal, { volumeId, volumeUuid, isPrimary });
      } catch (error) {
        throw new Error(
          `Permanent work file removal is blocked because pending deletion recovery has an unreadable or corrupt journal (${journalName}) with indeterminate targets (${sanitizeRecoveryFailureMessage(error)}).`
        );
      }

      if (journal.version === JOURNAL_VERSION_V3) throw postRecoveryPending();
      if (journal.operationKind === 'work' && journal.postId === workId) {
        throw new Error(
          `Permanent work file removal is blocked because this Work already has an unresolved deletion journal (${journalName}).`
        );
      }
      const journalKeys = buildJournalTargetKeys(journal, volumeId);
      for (const key of requestedKeys) {
        if (journalKeys.has(key)) {
          throw new Error(
            `Permanent work file removal is blocked because target files overlap an unresolved deletion journal (${journalName}).`
          );
        }
      }
    }
  }

  async deletePost(
    postId: number,
    aliasImageId?: number,
    precondition?: LegacyPostTrashDeletePrecondition
  ): Promise<{ id: number; folderSlug: string } | null> {
    shutdownCoordinator.assertNotDraining('permanent post deletion');
    const expected = readLegacyPostTarget(databaseManager.connection, postId);
    if (aliasImageId != null && !expected?.members.some(member => member.id === aliasImageId)) throw targetChanged();
    if (expected && precondition) {
      assertLegacyPostTrashDeletePrecondition(expected, precondition);
    }
    return maintenanceOperationLock.runExclusive(() => runWithAdmissionBarrier(databaseManager.connection, async () => {
      const volumeReports = new Map<number, VolumeDeletionRecoveryReport>();
      await this.recoverPendingDeletionsInternal(undefined, undefined, { collectReports: volumeReports });
      return this.deletePostInternal(expected, volumeReports, precondition);
    }));
  }

  recoverPendingDeletions(): Promise<void> {
    return maintenanceOperationLock.runExclusive(() =>
      runWithAdmissionBarrier(databaseManager.connection, async () => {
        await this.recoverPendingDeletionsInternal();
      })
    );
  }

  async recoverPendingDeletionsWhileLocked(operationId?: string): Promise<void> {
    await this.recoverPendingDeletionsInternal(operationId);
  }

  /**
   * Prioritized per-volume recovery run immediately before scanning or mutating a specific online volume
   * (RFC §7.1 #4 / R2-01 / HIGH-2). When `deferIfReadOnly` is true (read-only archive scans),
   * skips all disk writes/renames/unlinks on read_only_archive volumes while still reporting any
   * unresolved pending deletion operations or quarantine journals.
   */
  async recoverPendingDeletionsForVolumeWhileLocked(
    volumeId: number,
    options: { deferIfReadOnly?: boolean } = {}
  ): Promise<VolumeDeletionRecoveryReport> {
    const report = await this.recoverPendingDeletionsInternal(undefined, volumeId, options);
    return (
      report ?? {
        volumeId,
        hasUnresolvedFailures: false,
        hasIndeterminateFailure: false,
        hasUnresolvedRestoreWithMissingOriginals: false,
        unresolvedOperationIds: [],
        failureMessages: []
      }
    );
  }

  /**
   * O(1) fast-path guard invoked by non-scan write paths (media-trash, work-removal, admission,
   * local-ingest, legacy trash/restore) while holding maintenanceOperationLock (HIGH-2a).
   * If the volume was offline at startup or has pending deletion operations/journals since last
   * verification, runs deferred 2PC recovery BEFORE the write touches disk or metadata.
   */
  async ensureDeferredRecoveryForVolumeWhileLocked(
    volumeId: number,
    options?: { allowKnownScopedPendingWorkResiduals?: boolean }
  ): Promise<void> {
    const storageState = storageService.getState();
    if (storageState.usingInMemoryDatabase || !isStoragePersistentWritable(storageService)) {
      return;
    }
    const pendingCount = this.countPendingRemovalOpsForVolume(volumeId);
    if (
      this.verifiedCleanVolumes.has(volumeId)
      && !this.deferredOfflineVolumes.has(volumeId)
      && pendingCount === 0
    ) {
      return;
    }
    const { info } = this.probeVolumeInfo(volumeId);
    if (!info || info.volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER) {
      if (pendingCount === 0) {
        this.verifiedCleanVolumes.add(volumeId);
      }
      return;
    }
    if (!info.online || !info.writable) {
      return;
    }
    const report = await this.recoverPendingDeletionsForVolumeWhileLocked(volumeId);
    if (report.hasUnresolvedFailures) {
      this.assertNoPendingPostRecovery(volumeId, report);
      // Only callers that enforce per-target pendingWorkTargetKeys overlap checks
      // (specifically WorkRemovalService) may proceed when known-scoped Work journals
      // remain unresolved. All other writers (admission, ingest, media-trash, legacy
      // trash/restore) remain fail-closed at the volume level.
      const allowDisjointWorkResiduals = options?.allowKnownScopedPendingWorkResiduals === true;
      const hasUnscopedResidual = !allowDisjointWorkResiduals || report.unresolvedOperationIds.some((opId) => {
        const mapKey = toRecoveryMapKey(volumeId, `${opId}.json`);
        const trackedFailure = this.recoveryFailures.get(mapKey);
        if (trackedFailure && trackedFailure.scopeKnown && !trackedFailure.blocksVolume) {
          return false;
        }
        return !this.pendingWorkTargetKeys.has(mapKey);
      });
      if (hasUnscopedResidual || report.unresolvedOperationIds.length === 0) {
        const detail = report.failureMessages.slice(0, 3).join('; ') || 'unresolved pending deletion recovery';
        throw new Error(
          `Write blocked on volume "${info.volume.display_name}" because deferred 2PC deletion recovery remains unresolved (${detail}).`
        );
      }
    }
  }

  private async inspectReadOnlyDeferredVolume(
    volumeId: number,
    volInfo: VolumeRuntimeInfo,
    galleryRoot: string
  ): Promise<VolumeDeletionRecoveryReport> {
    const report: VolumeDeletionRecoveryReport = {
      volumeId,
      hasUnresolvedFailures: false,
      hasIndeterminateFailure: false,
      hasUnresolvedRestoreWithMissingOriginals: false,
      unresolvedOperationIds: [],
      failureMessages: []
    };
    const pendingCount = this.countPendingRemovalOpsForVolume(volumeId);
    let journalCount = 0;
    try {
      const journalDir = path.join(galleryRoot, QUARANTINE_DIRECTORY_NAME, 'journals');
      const dirStat = await lstatIfPresent(journalDir);
      if (dirStat && !dirStat.isSymbolicLink() && dirStat.isDirectory()) {
        const names = await fs.readdir(journalDir);
        journalCount = names.filter((name) => name.endsWith('.json')).length;
      }
    } catch {
      report.hasUnresolvedFailures = true;
      report.hasIndeterminateFailure = true;
      report.hasUnresolvedRestoreWithMissingOriginals = true;
      report.failureMessages.push(
        `Read-only archive volume "${volInfo.volume.display_name}" quarantine directory could not be inspected.`
      );
    }
    const totalPending = Math.max(pendingCount, journalCount);
    if (totalPending > 0) {
      this.deferredOfflineVolumes.set(volumeId, {
        volumeId,
        volumeUuid: volInfo.volume.volume_uuid,
        slug: volInfo.volume.slug,
        displayName: volInfo.volume.display_name,
        state: volInfo.state,
        pendingOperationsCount: totalPending
      });
      report.hasUnresolvedFailures = true;
      report.hasUnresolvedRestoreWithMissingOriginals = true;
      report.failureMessages.push(
        `Storage volume "${volInfo.volume.display_name}" is read-only; deferred ${totalPending} pending 2PC deletion recovery item(s) without writing to disk.`
      );
      log.info('Deferred 2PC deletion recovery for read-only archive storage volume (zero disk writes)', {
        volumeId,
        slug: volInfo.volume.slug,
        pendingOperationsCount: totalPending
      });
    }
    return report;
  }

  private resolveFolderVolumeId(folderId: number): number {
    const db = databaseManager.connection;
    if (!tableHasColumn(db, 'folders', 'volume_id')) {
      return PRIMARY_VOLUME_ID;
    }
    const row = db
      .prepare('SELECT volume_id FROM folders WHERE id = ?')
      .get(folderId) as { volume_id: number | null } | undefined;
    return row?.volume_id ?? PRIMARY_VOLUME_ID;
  }

  private resolveWorkOperationVolumeId(
    operationId: string,
    targetWorkId?: number,
    explicitVolumeId?: number | null,
    payloadJson?: string
  ): number {
    if (explicitVolumeId !== undefined && explicitVolumeId !== null) {
      return explicitVolumeId;
    }
    if (payloadJson) {
      try {
        const parsed = JSON.parse(payloadJson) as { volumeId?: unknown };
        if (typeof parsed.volumeId === 'number' && Number.isSafeInteger(parsed.volumeId) && parsed.volumeId > 0) {
          return parsed.volumeId;
        }
      } catch {
        // Ignore malformed payload
      }
    }
    const db = databaseManager.connection;
    if (tableHasColumn(db, 'removal_operations', 'volume_id')) {
      const row = db
        .prepare('SELECT volume_id, target_id, payload_json FROM removal_operations WHERE operation_id = ?')
        .get(operationId) as { volume_id: number | null; target_id: number | null; payload_json: string | null } | undefined;
      if (row?.volume_id !== undefined && row.volume_id !== null) {
        return row.volume_id;
      }
      if (!payloadJson && row?.payload_json) {
        try {
          const parsed = JSON.parse(row.payload_json) as { volumeId?: unknown };
          if (typeof parsed.volumeId === 'number' && Number.isSafeInteger(parsed.volumeId) && parsed.volumeId > 0) {
            return parsed.volumeId;
          }
        } catch {
          // Ignore malformed payload
        }
      }
      if (targetWorkId === undefined && typeof row?.target_id === 'number') {
        targetWorkId = row.target_id;
      }
    }
    if (
      typeof targetWorkId === 'number' &&
      tableExists(db, 'archive_catalog_local_works') &&
      tableHasColumn(db, 'archive_catalog_local_creator_folders', 'volume_id')
    ) {
      const localRow = db
        .prepare(
          `SELECT f.volume_id
           FROM archive_catalog_local_works l
           JOIN archive_catalog_local_creator_folders f ON f.id = l.local_creator_folder_id
           WHERE l.work_id = ? AND f.volume_id IS NOT NULL
           ORDER BY l.id ASC
           LIMIT 1`
        )
        .get(targetWorkId) as { volume_id: number } | undefined;
      if (localRow) {
        return localRow.volume_id;
      }
    }
    return PRIMARY_VOLUME_ID;
  }

  private resolveOperationVolumeId(operation: {
    operation_id: string;
    kind: string;
    target_id: number;
    volume_id: number | null;
    payload_json: string;
  }): number {
    return operation.kind === 'post'
      ? this.resolvePostOperationVolumeId(
          operation.operation_id,
          operation.target_id,
          operation.volume_id,
          operation.payload_json
        )
      : this.resolveWorkOperationVolumeId(
          operation.operation_id,
          operation.target_id,
          operation.volume_id,
          operation.payload_json
        );
  }

  /** Caller owns both maintenance and cross-process admission locks. */
  async executeFileRemovalWhileLocked(input: {
    operationId: string; targetId: number; targets: RemovalFileTarget[]; commit: () => void; validateQuarantined?: () => Promise<void>;
    volumeId?: number;
  }): Promise<{ cleanupPending: boolean }> {
    if (storageService.getState().usingInMemoryDatabase) throw new Error('Configured database is offline');
    assertStoragePersistentWritable(storageService, 'permanent work file removal');
    const operationVolumeId = input.volumeId ?? this.resolveWorkOperationVolumeId(input.operationId, input.targetId);
    const { info, volumeRoot, volumeUuid, isPrimary } = this.probeVolumeInfo(operationVolumeId);
    if (info && !info.online) {
      throw buildVolumeAvailabilityError(info);
    }
    if (info && !info.writable) {
      throw new Error(`Target storage volume "${info.volume.display_name}" is read-only; permanent deletion is blocked.`);
    }
    const preflight = libraryIdentityService.preflight({
      database: databaseManager.connection,
      galleryRoot: volumeRoot,
      volumeId: operationVolumeId,
      ...(volumeUuid ? { volumeUuid } : {}),
      isPrimary,
      storedVolumeMeta: this.parseVolumeIdentityMeta(info?.volume.identity_meta_json)
    });
    if (preflight.blocking) {
      throw new Error(
        `Library root identity check failed (${preflight.reasonCode ?? preflight.state}): ${preflight.detail ?? preflight.sanitizedReason ?? 'file removal is blocked.'}`
      );
    }
    const targets = await this.buildValidatedCandidates(
      input.operationId,
      input.targets.map((t) => ({ ...t, label: 'Confirmed removal target' })),
      volumeRoot
    );
    for (const target of targets) {
      const expected = input.targets.find((t) => t.root === target.root && normalizePath(t.relativePath) === target.originalRelativePath);
      const identity = target.identity ? [target.identity.device, target.identity.inode, target.identity.size, target.identity.modifiedNanoseconds].join(':') : '';
      if (!expected || expected.present !== target.wasPresent || expected.identity !== identity) throw new Error('Removal target changed since confirmation');
    }
    await this.assertWorkRemovalNotBlockedByPendingJournals(
      input.targetId,
      targets,
      volumeRoot,
      operationVolumeId,
      volumeUuid,
      isPrimary
    );
    const journal: DeletionJournal = {
      version: volumeUuid ? JOURNAL_VERSION_V2 : JOURNAL_VERSION_V1,
      operationId: input.operationId,
      operationKind: 'work',
      postId: input.targetId,
      folderSlug: '',
      createdAt: new Date().toISOString(),
      volumeId: operationVolumeId,
      ...(volumeUuid ? { volumeUuid } : {}),
      entries: targets.map(({ root, originalRelativePath, quarantineRelativePath, wasPresent, identity }) =>
        ({ root, originalRelativePath, quarantineRelativePath, wasPresent, identity }))
    };
    // Invalidate the clean-volume cache before writing any Work deletion journal so a
    // crash leaving a residual journal after DB rollback still triggers recovery.
    this.verifiedCleanVolumes.delete(operationVolumeId);
    await this.hooks.beforeJournalWrite?.(journal);
    const journalPath = await this.writeJournal(journal, volumeRoot);
    const moves = new Set<number>();
    try {
      for (const [index, target] of targets.entries()) {
        if (!target.wasPresent || !target.identity) continue;
        await ensurePrivateDirectory(target.rootPath, path.dirname(target.quarantinePath));
        await this.renameValidatedFile(target.rootPath, target.originalPath, target.rootPath, target.quarantinePath, target.identity, 'Work removal');
        moves.add(index);
        await this.writeMoveMarker(journal, index, volumeRoot);
      }
      await this.hooks.afterQuarantine?.(journal);
      await input.validateQuarantined?.();
      input.commit();
    } catch (error) {
      if (error instanceof SimulatedDeletionInterruptionError) throw error;
      const committed = databaseManager.connection.prepare("SELECT 1 FROM removal_operations WHERE operation_id=? AND state IN ('committed','completed','cleanup_pending')").get(input.operationId);
      if (!committed) {
        await this.restoreJournal(journal, journalPath, moves, volumeRoot, sanitizeRecoveryFailureMessage(error));
        throw error;
      }
    }
    await this.hooks.afterDatabaseCommit?.(journal);
    await this.tryCleanupCommittedJournal(journal, journalPath, volumeRoot, operationVolumeId, volumeUuid, isPrimary);
    const operation = this.workCleanupOperation(input.operationId);
    return { cleanupPending: operation.state !== 'completed' };
  }

  private async renameValidatedFile(
    sourceRootPath: string,
    sourcePath: string,
    destinationRootPath: string,
    destinationPath: string,
    identity: FileIdentity,
    label: string
  ): Promise<void> {
    const sourceGuard = captureDirectoryGuard(sourceRootPath, path.dirname(sourcePath), `${label} source`);
    const destinationGuard = captureDirectoryGuard(destinationRootPath, path.dirname(destinationPath), `${label} destination`);
    assertDirectoryGuardStable(sourceGuard, `${label} source`);
    assertDirectoryGuardStable(destinationGuard, `${label} destination`);
    assertMatchingFileSync(sourcePath, identity, `${label} source`);
    if (lstatSyncIfPresent(destinationPath)) throw new Error(`${label} destination is already occupied`);

    if (this.hooks.rename) {
      await this.renameFile(sourcePath, destinationPath);
    } else {
      // Keep the final identity checks, rename, and post-checks in one event-loop turn.
      // This closes in-process races. Pre-existing symlinks are rejected above; an
      // external writer with access to these roots is outside the documented threat model.
      fsSync.renameSync(sourcePath, destinationPath);
    }

    assertDirectoryGuardStable(sourceGuard, `${label} source`);
    assertDirectoryGuardStable(destinationGuard, `${label} destination`);
    assertMatchingFileSync(destinationPath, identity, `${label} destination`);
  }

  private unlinkValidatedFile(
    rootPath: string, targetPath: string, identity: FileIdentity, label: string,
    parentGuard = captureDirectoryGuard(rootPath, path.dirname(targetPath), label)
  ): void {
    assertDirectoryGuardStable(parentGuard, label);
    assertMatchingFileSync(targetPath, identity, label);
    fsSync.unlinkSync(targetPath);
    assertDirectoryGuardStable(parentGuard, label);
  }

  private unlinkInternalFileIfPresent(rootPath: string, targetPath: string, label: string, parentGuard?: DirectoryGuard): void {
    const stats = lstatSyncIfPresent(targetPath);
    if (!stats) return;
    if (!stats.isFile() || stats.isSymbolicLink()) throw new Error(`${label} is not a regular file`);
    this.unlinkValidatedFile(
      rootPath,
      targetPath,
      toIdentity(stats as unknown as Awaited<ReturnType<typeof fs.lstat>>),
      label,
      parentGuard
    );
  }

  private recordPostRemovalOperation(input: {
    operationId: string;
    postId: number;
    volumeId: number;
    volumeUuid: string | null;
    targets: ReadonlyArray<ValidatedDeletionTarget>;
  }): void {
    // Even a terminal failed receipt can still have a journal awaiting cleanup.
    // Invalidate the preflight result before creating this operation.
    this.verifiedCleanVolumes.delete(input.volumeId);
    const db = databaseManager.connection;
    if (!tableExists(db, 'removal_operations')) return;
    const now = new Date().toISOString();
    // Persist full snapshot.files (including present + identity) so 5-layer derivative GC,
    // offline volume recovery tracking, and unjournaled crash reconciliation (R2-04) work
    // identically for both Work and legacy single-Post permanent deletions (RFC §7.1 #2).
    const payload = JSON.stringify({
      postId: input.postId,
      volumeId: input.volumeId,
      ...(input.volumeUuid ? { volumeUuid: input.volumeUuid } : {}),
      snapshot: {
        files: input.targets.map((target) => ({
          root: target.root,
          relativePath: target.originalRelativePath,
          present: target.wasPresent,
          identity: target.identity
            ? [target.identity.device, target.identity.inode, target.identity.size, target.identity.modifiedNanoseconds].join(':')
            : ''
        }))
      }
    });
    if (tableHasColumn(db, 'removal_operations', 'volume_id')) {
      db.prepare(
        `INSERT OR REPLACE INTO removal_operations (
           operation_id, kind, target_id, mode, state, volume_id, volume_uuid, payload_json, error, created_at, updated_at
         ) VALUES (?, 'post', ?, 'permanent', 'executing', ?, ?, ?, NULL, ?, ?)`
      ).run(input.operationId, input.postId, input.volumeId, input.volumeUuid, payload, now, now);
    } else {
      db.prepare(
        `INSERT OR REPLACE INTO removal_operations (
           operation_id, kind, target_id, mode, state, payload_json, error, created_at, updated_at
         ) VALUES (?, 'post', ?, 'permanent', 'executing', ?, NULL, ?, ?)`
      ).run(input.operationId, input.postId, payload, now, now);
    }
  }

  private markPostRemovalMediaCleanupCompleted(journal: DeletionJournal): void {
    const db = databaseManager.connection;
    const isV3 = journal.version === JOURNAL_VERSION_V3;
    if (!tableExists(db, 'removal_operations')) {
      if (isV3) throw new Error('Removal operations ledger is unavailable');
      return;
    }
    const row = db
      .prepare(
        `SELECT state, payload_json FROM removal_operations
         WHERE operation_id = ? AND kind = 'post' AND mode = 'permanent' AND target_id = ?`
      )
      .get(journal.operationId, journal.postId) as { state: string; payload_json: string } | undefined;
    if (!row) {
      if (isV3) throw postRecoveryPending();
      return; // Historical pre-ledger v1/v2 journal.
    }
    if (isV3) {
      if (!['committed', 'cleanup_pending', 'completed'].includes(row.state)) {
        throw new Error('Unexpected permanent Post operation state during post-commit cleanup');
      }
      this.assertPostPayload(journal, row.payload_json);
    }

    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(row.payload_json);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid permanent Post payload');
      }
      payload = parsed as Record<string, unknown>;
    } catch (error) {
      if (isV3) throw error;
      return; // Tolerate malformed legacy v1/v2 payload JSON only; never swallow SQLite write errors.
    }

    const allowedStates = isV3
      ? "('committed', 'cleanup_pending', 'completed')"
      : "('executing', 'committed', 'cleanup_pending', 'completed')";
    if (payload.mediaCleanupCompleted !== true) {
      const now = new Date().toISOString();
      const nextPayload = JSON.stringify({
        ...payload,
        mediaCleanupCompleted: true,
        mediaCleanupCompletedAt: typeof payload.mediaCleanupCompletedAt === 'string'
          ? payload.mediaCleanupCompletedAt
          : now
      });
      const result = db.prepare(
        `UPDATE removal_operations
         SET payload_json = ?, updated_at = ?
         WHERE operation_id = ? AND kind = 'post' AND mode = 'permanent' AND target_id = ?
           AND state IN ${allowedStates} AND payload_json = ?`
      ).run(nextPayload, now, journal.operationId, journal.postId, row.payload_json);
      if (result.changes !== 1) {
        throw new Error('Permanent Post media cleanup completion flag was not saved');
      }
    }

    const verified = db
      .prepare(
        `SELECT state, payload_json FROM removal_operations
         WHERE operation_id = ? AND kind = 'post' AND mode = 'permanent' AND target_id = ?`
      )
      .get(journal.operationId, journal.postId) as { state: string; payload_json: string } | undefined;
    if (!verified || (isV3 && !['committed', 'cleanup_pending', 'completed'].includes(verified.state))) {
      throw new Error('Permanent Post media cleanup completion flag could not be verified');
    }
    const verifiedPayload = JSON.parse(verified.payload_json) as Record<string, unknown>;
    if (verifiedPayload.mediaCleanupCompleted !== true) {
      throw new Error('Permanent Post media cleanup completion flag was not persisted');
    }
  }

  private updatePostRemovalOperationState(
    operationId: string,
    state: 'committed' | 'cleanup_pending' | 'recovery_pending' | 'completed' | 'failed',
    errorMessage: string | null = null,
    options: { requireUpdated?: boolean } = {}
  ): void {
    const db = databaseManager.connection;
    if (!tableExists(db, 'removal_operations')) {
      if (options.requireUpdated) {
        throw new Error('Removal operations ledger is unavailable');
      }
      return;
    }
    const result = db.prepare(
      "UPDATE removal_operations SET state = ?, error = ?, updated_at = ? WHERE operation_id = ? AND kind = 'post'"
    ).run(state, errorMessage, new Date().toISOString(), operationId);
    if (options.requireUpdated) {
      if (result.changes !== 1) {
        throw new Error(`Permanent Post operation state '${state}' was not saved`);
      }
      const verified = db
        .prepare("SELECT state FROM removal_operations WHERE operation_id = ? AND kind = 'post'")
        .get(operationId) as { state: string } | undefined;
      if (verified?.state !== state) {
        throw new Error(`Permanent Post operation state '${state}' could not be verified`);
      }
    }
  }

  private postJournalState(journal: DeletionJournal) {
    const db = databaseManager.connection;
    const v3 = journal.version === JOURNAL_VERSION_V3;
    const operation = tableExists(db, 'removal_operations')
      ? db.prepare('SELECT * FROM removal_operations WHERE operation_id=?').get(journal.operationId)
      : undefined;
    if (!operation) {
      if (v3) throw postRecoveryPending();
      return undefined; // Old journals can predate the operation ledger.
    }
    if (operation.kind !== 'post' || operation.mode !== 'permanent' || operation.target_id !== journal.postId ||
        (operation.volume_id != null && operation.volume_id !== (journal.volumeId ?? PRIMARY_VOLUME_ID)) ||
        (operation.volume_uuid != null && operation.volume_uuid !== journal.volumeUuid)) {
      throw postRecoveryPending();
    }
    if (v3) {
      if (operation.volume_id !== journal.volumeId || operation.volume_uuid !== (journal.volumeUuid ?? null)) {
        throw postRecoveryPending();
      }
      try {
        this.assertPostPayload(journal, operation.payload_json);
      } catch {
        throw postRecoveryPending();
      }
    }
    return { state: String(operation.state), payload: operation.payload_json };
  }

  private markPostRollbackPending(journal: DeletionJournal, reason: unknown): void {
    const db = databaseManager.connection;
    if (!tableExists(db, 'removal_operations')) return;
    // Never demote a durable failed receipt just because journal cleanup was interrupted.
    db.prepare(`UPDATE removal_operations SET state='recovery_pending', error=?, updated_at=?
      WHERE operation_id=? AND target_id=? AND kind='post' AND mode='permanent' AND state='executing'`)
      .run(sanitizeRecoveryFailureMessage(reason), new Date().toISOString(), journal.operationId, journal.postId);
  }

  private assertPostPayload(journal: DeletionJournal, payload: unknown): void {
    if (typeof payload !== 'string') throw new Error('Missing permanent Post rollback evidence');
    const { postId, snapshot, volumeId, volumeUuid } = JSON.parse(payload);
    if (postId !== journal.postId || (journal.version === JOURNAL_VERSION_V3 && volumeId !== journal.volumeId) ||
        (volumeId ?? PRIMARY_VOLUME_ID) !== (journal.volumeId ?? PRIMARY_VOLUME_ID) ||
        (volumeUuid ?? null) !== (journal.volumeUuid ?? null) || !Array.isArray(snapshot?.files) ||
        snapshot.files.length !== journal.entries.length) throw new Error('Incomplete permanent Post rollback evidence');
    for (const [index, entry] of journal.entries.entries()) {
      const file = snapshot.files[index];
      const id = entry.identity;
      const identity = id ? [id.device, id.inode, id.size, id.modifiedNanoseconds].join(':') : '';
      if (file?.root !== entry.root || file.relativePath !== entry.originalRelativePath ||
          file.present !== entry.wasPresent || file.identity !== identity) {
        throw new Error('Permanent Post rollback target differs from the recorded scope');
      }
    }
  }

  private verifyPostRollback(journal: DeletionJournal, live: boolean) {
    const receipt = this.postJournalState(journal);
    if (!live && !receipt) return; // Preserve pre-ledger recovery.
    if (!receipt || !['executing', 'recovery_pending', 'failed'].includes(receipt.state)) {
      throw new Error('Unexpected permanent Post operation state during rollback');
    }
    const { state, payload } = receipt;
    if (typeof payload !== 'string') throw new Error('Missing permanent Post rollback evidence');
    if (journal.version !== JOURNAL_VERSION_V3) this.assertPostPayload(journal, payload);
    return { state, payload };
  }

  private confirmPostRollback(journal: DeletionJournal, expected: { state: string; payload: string }): void {
    const db = databaseManager.connection;
    runInWriteTransaction(db, 'confirm_post_rollback', () => {
      if (expected.state !== 'failed') {
        const result = db.prepare(`UPDATE removal_operations SET state='failed',error=?,updated_at=?
          WHERE operation_id=? AND target_id=? AND mode='permanent' AND kind='post' AND state=? AND payload_json=?`)
          .run('Permanent Post deletion rolled back', new Date().toISOString(),
            journal.operationId, journal.postId, expected.state, expected.payload);
        if (result.changes !== 1) throw new Error('Permanent Post rollback receipt was not saved');
      }
      const confirmed = this.postJournalState(journal);
      if (confirmed?.state !== 'failed' || confirmed.payload !== expected.payload) {
        throw new Error('Permanent Post rollback receipt could not be verified');
      }
    });
  }

  private verifyWorkRollback(
    journal: DeletionJournal,
    galleryRoot = appConfig.galleryRoot
  ): { state: string; payload: string } {
    const operation = this.workCleanupOperation(journal.operationId);
    if (!['executing', 'recovery_pending', 'failed'].includes(operation.state)) {
      throw new Error('Unexpected permanent Work operation state during rollback');
    }
    this.assertWorkJournalScope(operation, journal, galleryRoot);
    return { state: operation.state, payload: operation.payload_json };
  }

  private confirmWorkRollback(
    journal: DeletionJournal,
    expected: { state: string; payload: string },
    errorMessage: string
  ): void {
    const db = databaseManager.connection;
    runInWriteTransaction(db, 'confirm_work_rollback', () => {
      if (expected.state !== 'failed') {
        const result = db.prepare(
          `UPDATE removal_operations SET state = 'failed', error = ?, updated_at = ?
           WHERE operation_id = ? AND target_id = ? AND mode = 'permanent' AND kind = 'work'
             AND state = ? AND payload_json = ?`
        ).run(
          errorMessage,
          new Date().toISOString(),
          journal.operationId,
          journal.postId,
          expected.state,
          expected.payload
        );
        if (result.changes !== 1) {
          throw new Error('Permanent Work rollback receipt was not saved');
        }
      }
      const confirmed = this.workCleanupOperation(journal.operationId);
      if (confirmed.state !== 'failed' || confirmed.payload_json !== expected.payload) {
        throw new Error('Permanent Work rollback receipt could not be verified');
      }
    });
  }

  private commitPostJournal(journal: DeletionJournal): void {
    const receipt = databaseManager.connection.prepare(`UPDATE removal_operations SET state='committed',error=NULL,updated_at=?
      WHERE operation_id=? AND target_id=? AND kind='post' AND mode='permanent' AND state='executing'`)
      .run(new Date().toISOString(), journal.operationId, journal.postId);
    if (!receipt.changes) throw targetChanged();
  }

  private postJournalNeedsRestore(journal: DeletionJournal, galleryRoot: string): boolean {
    if (journal.version === JOURNAL_VERSION_V3) {
      // Only the atomic receipt can distinguish a commit from another writer removing all indexes.
      switch (this.postJournalState(journal)?.state) {
        case 'committed': case 'cleanup_pending': case 'completed': return false;
        case 'executing': case 'recovery_pending': case 'failed': return true;
        default: throw postRecoveryPending();
      }
    }
    if (postRepository.findById(journal.postId)) return true;
    const state = this.postJournalState(journal)?.state;
    if (state === 'recovery_pending' || state === 'failed') return true;
    if (state !== 'executing') return false;

    // Before atomic receipts a crash could leave 'executing' after the Post AND
    // its images had committed. A surviving original index row rules that out.
    const db = databaseManager.connection;
    const volumeId = journal.volumeId ?? PRIMARY_VOLUME_ID;
    const paths = journal.entries.filter(entry => entry.root === 'gallery').map(entry => entry.originalRelativePath);
    if (db.prepare(`SELECT 1 FROM images i JOIN folders f ON f.id=i.folder_id
      WHERE i.relative_path IN (SELECT value FROM json_each(?)) AND f.volume_id=? LIMIT 1`)
      .get(JSON.stringify(paths), volumeId)) return true;

    // Only the ambiguous interrupted case reaches this fallback. The journal
    // stores resolved paths, whereas old index rows may retain ./ or mixed separators.
    const key = (file: string) => {
      const absolute = path.resolve(galleryRoot, normalizePath(file));
      return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    };
    const originals = new Set(paths.map(key));
    const rows = db.prepare(`SELECT i.relative_path,i.absolute_path FROM images i
      JOIN folders f ON f.id=i.folder_id WHERE f.volume_id=?`).iterate(volumeId);
    for (const row of rows) {
      if (originals.has(key(String(row.relative_path))) || originals.has(key(String(row.absolute_path)))) return true;
    }
    return false;
  }

  private buildVolumeUnavailableError(info: VolumeRuntimeInfo): VolumeAvailabilityError {
    const base = buildVolumeAvailabilityError(info);
    const reasonTag =
      info.identityState === 'unverified'
        ? 'LIBRARY_IDENTITY_UNVERIFIED'
        : info.identityState === 'missing_root' || info.state === 'offline_preserved'
          ? 'LIBRARY_ROOT_MISSING'
          : info.identityState;
    return new VolumeAvailabilityError({
      status: base.status,
      code: base.code,
      message: `${base.message} (identity preflight: ${reasonTag})`,
      volumeId: base.volumeId,
      volumeName: base.volumeName,
      volumeStatus: base.volumeStatus
    });
  }

  private async deletePostInternal(
    expected?: LegacyPostTarget,
    volumeReports?: ReadonlyMap<number, VolumeDeletionRecoveryReport>,
    precondition?: LegacyPostTrashDeletePrecondition
  ): Promise<{ id: number; folderSlug: string } | null> {
    shutdownCoordinator.assertNotDraining('permanent post deletion');
    if (storageService.getState().usingInMemoryDatabase) {
      throw new Error('Permanent deletion is unavailable while the configured database is offline');
    }
    assertStoragePersistentWritable(storageService, 'permanent post deletion');
    this.assertNoIndeterminateRecoveryFailure('Permanent post deletion');

    if (!expected) return null;
    const db = databaseManager.connection;
    const folderVolumeId = expected.post.volume_id;
    const { info, volumeRoot, volumeUuid, isPrimary } = this.probeVolumeInfo(folderVolumeId);
    if (info && !info.online) {
      throw this.buildVolumeUnavailableError(info);
    }
    if (info) assertVolumeWritable(info);
    this.assertNoPendingPostRecovery(folderVolumeId, volumeReports?.get(folderVolumeId));
    if (precondition) {
      const live = readLegacyPostTarget(db, expected.post.id);
      if (live) {
        assertLegacyPostTrashDeletePrecondition(live, precondition);
      }
    }
    const current = requireCurrentTarget(db, expected.post.id, expected);
    const { post } = current;
    const preflight = libraryIdentityService.preflight({
      database: databaseManager.connection,
      galleryRoot: volumeRoot,
      volumeId: folderVolumeId,
      ...(volumeUuid ? { volumeUuid } : {}),
      isPrimary,
      storedVolumeMeta: this.parseVolumeIdentityMeta(info?.volume.identity_meta_json)
    });
    if (preflight.blocking) {
      throw new Error(
        `Permanent deletion is blocked because library root preflight failed (${preflight.reasonCode ?? preflight.state}): ${preflight.detail ?? preflight.sanitizedReason ?? 'root check failed.'}`
      );
    }
    assertLegacyPostUnowned(db, current);
    this.assertPostIdNotBlockedByRecovery(post.id);
    const folderSlug = folderRepository.getById(post.folder_id)?.slug ?? '';
    const operationId = randomUUID();
    const targets = await this.buildValidatedTargets(operationId, current, volumeRoot);
    await this.hooks.afterPostTargetsValidated?.();
    this.assertPostTargetsNotBlockedByRecovery(post.id, targets, folderVolumeId);
    const journal: DeletionJournal = {
      version: JOURNAL_VERSION_V3,
      operationId,
      postId: post.id,
      folderSlug,
      createdAt: new Date().toISOString(),
      volumeId: folderVolumeId,
      ...(volumeUuid ? { volumeUuid } : {}),
      entries: targets.map((target) => ({
        root: target.root,
        originalRelativePath: target.originalRelativePath,
        quarantineRelativePath: target.quarantineRelativePath,
        wasPresent: target.wasPresent,
        identity: target.identity
      }))
    };

    this.assertJournalMatchesVolume(journal, { volumeId: folderVolumeId, volumeUuid, isPrimary });
    // Persist removal_operations row BEFORE Stage 1 quarantine rename so 5-layer GC
    // and offline volume recovery tracking always see pending single-Post deletions (RFC §7.1 #2).
    assertVolumeWritableForCommitSync(db, folderVolumeId);
    runInWriteTransaction(db, 'record_legacy_post_removal', () => {
      if (precondition) {
        const live = readLegacyPostTarget(db, post.id);
        if (live) {
          assertLegacyPostTrashDeletePrecondition(live, precondition);
        }
      }
      assertLegacyPostUnowned(db, requireCurrentTarget(db, post.id, expected), { permanent: true });
      this.recordPostRemovalOperation({
        operationId,
        postId: post.id,
        volumeId: folderVolumeId,
        volumeUuid,
        targets
      });
    });

    await this.hooks.beforeJournalWrite?.(journal);

    let journalPath: string;
    try {
      journalPath = await this.writeJournal(journal, volumeRoot);
    } catch (error) {
      if (error instanceof SimulatedDeletionInterruptionError) throw error;
      this.updatePostRemovalOperationState(operationId, 'failed', sanitizeRecoveryFailureMessage(error));
      throw error;
    }
    const completedMoves = new Set<number>();
    let deleted: { id: number; folderSlug: string };
    let committing = false;
    try {
      // Directory creation also yields. Finish the first one before the last
      // ownership check so no await separates that check from the first rename.
      const prepared = new Set<string>();
      const first = targets.find(target => target.wasPresent);
      if (first) {
        assertVolumeWritableForCommitSync(db, folderVolumeId);
        const directory = path.dirname(first.quarantinePath);
        await ensurePrivateDirectory(first.rootPath, directory);
        prepared.add(directory);
      }
      assertVolumeWritableForCommitSync(db, folderVolumeId);
      if (precondition) {
        const live = readLegacyPostTarget(db, post.id);
        if (live) {
          assertLegacyPostTrashDeletePrecondition(live, precondition);
        }
      }
      assertLegacyPostUnowned(db, requireCurrentTarget(db, post.id, expected), { permanent: true });
      if (this.postJournalState(journal)?.state !== 'executing') throw targetChanged();
      for (const [targetIndex, target] of targets.entries()) {
        if (!target.wasPresent) continue;
        if (!target.identity) throw new Error('Validated deletion target is missing its file identity');
        const directory = path.dirname(target.quarantinePath);
        if (!prepared.has(directory)) {
          await ensurePrivateDirectory(target.rootPath, directory);
          prepared.add(directory);
        }
        await this.renameValidatedFile(
          target.rootPath,
          target.originalPath,
          target.rootPath,
          target.quarantinePath,
          target.identity,
          'Quarantine move'
        );
        completedMoves.add(targetIndex);
        await this.writeMoveMarker(journal, targetIndex, volumeRoot);
      }

      await this.hooks.afterQuarantine?.(journal);
      assertVolumeWritableForCommitSync(db, folderVolumeId);
      committing = true;
      deleted = runInWriteTransaction(db, 'commit_legacy_post_removal', () => {
        if (this.postJournalState(journal)?.state !== 'executing') throw postRecoveryPending();
        if (precondition) {
          const live = readLegacyPostTarget(db, post.id);
          if (live) {
            assertLegacyPostTrashDeletePrecondition(live, precondition);
          }
        }
        const result = postRepository.deletePostAndImages(post.id, expected);
        if (!result) throw targetChanged();
        this.commitPostJournal(journal);
        return result;
      });
    } catch (error) {
      if (error instanceof SimulatedDeletionInterruptionError) throw error;
      if (committing && this.postJournalState(journal)?.state === 'committed') {
        invalidateGalleryStatisticsCache();
        log.error('Permanent deletion transaction outcome was committed despite an error; cleanup will be retried', {
          operationId,
          postId: post.id,
          error
        });
        await this.tryCleanupCommittedJournal(journal, journalPath, volumeRoot, folderVolumeId, volumeUuid, isPrimary);
        return { id: post.id, folderSlug };
      }

      if (error instanceof VolumeAvailabilityError || error instanceof MediaTrashError) {
        this.markPostRollbackPending(journal, error);
        if (error instanceof VolumeAvailabilityError) throw error;
      }
      try {
        await this.restoreJournal(journal, journalPath, completedMoves, volumeRoot);
      } catch (restoreErr) {
        if (restoreErr instanceof SimulatedDeletionInterruptionError) throw restoreErr;
        this.markPostRollbackPending(journal, restoreErr);
        if (restoreErr instanceof MediaTrashError) throw restoreErr;
        if (error instanceof MediaTrashError) {
          throw new MediaTrashError('LEGACY_POST_RECOVERY_PENDING',
            '图集删除已中止，部分文件尚待恢复。请保留现有文件和隔离材料，先核对恢复冲突。');
        }
        throw restoreErr;
      }
      throw error;
    }

    try {
      await this.hooks.afterDatabaseCommit?.(journal);
    } catch (error) {
      if (error instanceof SimulatedDeletionInterruptionError) throw error;
      log.error('Permanent deletion committed; quarantined file cleanup will be retried', {
        operationId,
        postId: post.id,
        error
      });
      return deleted;
    }

    if (this.postJournalNeedsRestore(journal, volumeRoot)) throw postRecoveryPending();
    await this.tryCleanupCommittedJournal(journal, journalPath, volumeRoot, folderVolumeId, volumeUuid, isPrimary);
    return deleted;
  }

  private async buildValidatedTargets(
    operationId: string,
    { post, members }: LegacyPostTarget,
    galleryRoot = appConfig.galleryRoot
  ): Promise<ValidatedDeletionTarget[]> {
    const candidates: Array<{ root: DeletionRoot; relativePath: string; label: string }> = [];
    for (const image of members) {
      candidates.push(
        { root: 'gallery', relativePath: image.relative_path, label: 'Stored original path' },
        { root: 'thumbnails', relativePath: image.thumbnail_path, label: 'Stored thumbnail path' },
        { root: 'previews', relativePath: image.preview_path, label: 'Stored preview path' }
      );
    }

    const targets = await this.buildValidatedCandidates(operationId, candidates, galleryRoot);
    const key = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file;
    // A stored alias can resolve back into a different operation's private files.
    if (targets.some(t => key(t.originalRelativePath).split('/', 1)[0] === QUARANTINE_DIRECTORY_NAME)) {
      throw targetChanged();
    }
    // Bind the first on-disk sample to the index, even for a request that waited
    // behind another operation. Missing originals remain eligible for index cleanup.
    const originals = new Map(targets.filter(t => t.root === 'gallery').map(t => [key(t.originalPath), t]));
    for (const image of members) {
      const sample = originals.get(key(path.resolve(galleryRoot, image.relative_path)));
      if (!sample) throw targetChanged();
      if (!sample.wasPresent) continue;
      const identity = sample.identity;
      if (!identity || post.is_deleted || image.is_deleted || Number(identity.size) !== image.file_size) {
        throw targetChanged();
      }
      // Match the rounded milliseconds used by single-media removal, without
      // converting the whole nanosecond timestamp to a lossy JS number.
      const ns = BigInt(identity.modifiedNanoseconds);
      const mtimeMs = Number(ns / 1_000_000n) + Number(ns % 1_000_000n) / 1_000_000;
      if (Math.round(mtimeMs) !== Math.round(image.mtime_ms)) throw targetChanged();
    }
    return targets;
  }

  private async buildValidatedCandidates(
    operationId: string,
    candidates: Array<{ root: DeletionRoot; relativePath: string; label: string }>,
    galleryRoot = appConfig.galleryRoot
  ): Promise<ValidatedDeletionTarget[]> {

    const targets: ValidatedDeletionTarget[] = [];
    const seenAbsolutePaths = new Set<string>();
    for (const [index, candidate] of candidates.entries()) {
      const rootPath = getRootPath(candidate.root, galleryRoot);
      const normalizedCandidatePath = normalizePath(candidate.relativePath).replace(/^\/+/, '');
      if (normalizedCandidatePath === QUARANTINE_DIRECTORY_NAME || normalizedCandidatePath.startsWith(`${QUARANTINE_DIRECTORY_NAME}/`)) {
        throw new Error(`${candidate.label} overlaps private quarantine storage`);
      }
      const originalPath = resolveRelativePathWithinRoot(rootPath, candidate.relativePath, candidate.label);
      const pathKey = process.platform === 'win32' ? originalPath.toLocaleLowerCase() : originalPath;
      if (seenAbsolutePaths.has(pathKey)) continue;
      seenAbsolutePaths.add(pathKey);

      const originalRelativePath = normalizePath(path.relative(rootPath, originalPath));
      const quarantineRelativePath = normalizePath(path.join(
        QUARANTINE_DIRECTORY_NAME,
        'files',
        operationId,
        `${String(index).padStart(4, '0')}-${candidate.root}`
      ));
      const quarantinePath = resolveRelativePathWithinRoot(rootPath, quarantineRelativePath, 'Quarantine path');
      const fileState = await validateExistingFile(rootPath, originalPath, candidate.label);
      await assertNoSymlinkTraversal(rootPath, quarantinePath, 'Quarantine path');
      if (await lstatIfPresent(quarantinePath)) {
        throw new Error('Quarantine destination is already occupied');
      }

      targets.push({
        root: candidate.root,
        rootPath,
        originalPath,
        originalRelativePath,
        quarantinePath,
        quarantineRelativePath,
        ...fileState
      });
    }

    return targets;
  }

  private async writeJournal(journal: DeletionJournal, galleryRoot = appConfig.galleryRoot): Promise<string> {
    const journalDirectory = path.join(galleryRoot, QUARANTINE_DIRECTORY_NAME, 'journals');
    await ensurePrivateDirectory(galleryRoot, journalDirectory);
    const finalPath = resolveRelativePathWithinRoot(
      galleryRoot,
      path.join(QUARANTINE_DIRECTORY_NAME, 'journals', `${journal.operationId}.json`),
      'Deletion journal path'
    );
    const temporaryPath = `${finalPath}.${randomUUID()}.tmp`;
    const directoryGuard = captureDirectoryGuard(galleryRoot, journalDirectory, 'Deletion journal directory');
    assertDirectoryGuardStable(directoryGuard, 'Deletion journal directory');
    if (lstatSyncIfPresent(finalPath) || lstatSyncIfPresent(temporaryPath)) {
      throw new Error('Deletion journal destination is already occupied');
    }
    const fileDescriptor = fsSync.openSync(temporaryPath, 'wx', 0o600);
    try {
      fsSync.writeFileSync(fileDescriptor, `${JSON.stringify(journal)}\n`, 'utf8');
      fsSync.fsyncSync(fileDescriptor);
    } finally {
      fsSync.closeSync(fileDescriptor);
    }
    assertDirectoryGuardStable(directoryGuard, 'Deletion journal directory');
    fsSync.renameSync(temporaryPath, finalPath);
    assertDirectoryGuardStable(directoryGuard, 'Deletion journal directory');
    await this.syncDirectoryIfSupported(journalDirectory);
    return finalPath;
  }

  private getMoveMarkerPath(journal: Pick<DeletionJournal, 'operationId'>, entryIndex: number, galleryRoot = appConfig.galleryRoot): string {
    return resolveRelativePathWithinRoot(
      galleryRoot,
      path.join(QUARANTINE_DIRECTORY_NAME, 'journals', `${journal.operationId}.${entryIndex}.moved`),
      'Deletion move marker path'
    );
  }

  private async writeMoveMarker(journal: DeletionJournal, entryIndex: number, galleryRoot = appConfig.galleryRoot): Promise<void> {
    const markerPath = this.getMoveMarkerPath(journal, entryIndex, galleryRoot);
    const markerDirectory = path.dirname(markerPath);
    const directoryGuard = captureDirectoryGuard(galleryRoot, markerDirectory, 'Deletion move marker directory');
    assertDirectoryGuardStable(directoryGuard, 'Deletion move marker directory');
    const fileDescriptor = fsSync.openSync(markerPath, 'wx', 0o600);
    try {
      fsSync.writeFileSync(fileDescriptor, 'moved\n', 'utf8');
      fsSync.fsyncSync(fileDescriptor);
    } finally {
      fsSync.closeSync(fileDescriptor);
    }
    assertDirectoryGuardStable(directoryGuard, 'Deletion move marker directory');
    await this.syncDirectoryIfSupported(markerDirectory);
  }

  private async hasMoveMarker(journal: DeletionJournal, entryIndex: number, galleryRoot = appConfig.galleryRoot): Promise<boolean> {
    const markerPath = this.getMoveMarkerPath(journal, entryIndex, galleryRoot);
    await assertNoSymlinkTraversal(galleryRoot, markerPath, 'Deletion move marker path');
    const stats = await lstatIfPresent(markerPath);
    if (!stats) return false;
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw new Error('Deletion move marker is not a regular file');
    }
    return true;
  }

  private async removeMoveMarkers(
    operation: Pick<DeletionJournal, 'operationId'>, entryCount: number, galleryRoot: string
  ): Promise<void> {
    if (entryCount === 0) return;
    const label = 'Deletion move marker';
    const directory = path.dirname(this.getMoveMarkerPath(operation, 0, galleryRoot));
    // Pin the same directory across yields. Every unlink still rechecks the
    // parent before and after the operation, and the individual file identity.
    const guard = captureDirectoryGuard(galleryRoot, directory, label);
    for (let index = 0; index < entryCount; index++) {
      if (index > 0 && index % MARKER_BATCH_SIZE === 0) {
        await new Promise<void>(resolve => setImmediate(resolve));
        assertDirectoryGuardStable(guard, label);
      }
      this.unlinkInternalFileIfPresent(galleryRoot, this.getMoveMarkerPath(operation, index, galleryRoot), label, guard);
    }
  }

  private async restoreJournal(
    journal: DeletionJournal,
    journalPath: string,
    completedMoves: ReadonlySet<number> | undefined,
    galleryRoot = appConfig.galleryRoot,
    workRollbackErrorMessage = 'Interrupted operation restored its quarantined files; preview again'
  ): Promise<void> {
    const postReceipt = journal.operationKind === 'work' ? undefined : this.verifyPostRollback(journal, !!completedMoves);
    const workReceipt = journal.operationKind === 'work' ? this.verifyWorkRollback(journal, galleryRoot) : undefined;
    const workRollbackAlreadyFinalized = completedMoves === undefined && workReceipt?.state === 'failed';
    if (workRollbackAlreadyFinalized) {
      // Window A already restored all quarantined files, synced quarantine empty, and committed state='failed'
      // before crashing prior to unlinking residual markers/journal. Verify quarantine is still empty so no
      // quarantined file is ever dropped, without re-failing on later original/derivative edits.
      await this.assertQuarantineEmptyAndSync(journal.operationId, galleryRoot);
      this.confirmWorkRollback(journal, workReceipt, workRollbackErrorMessage);
    } else {
      // Only the live operation knows which moves never began. During replay
      // a missing marker cannot vouch for a missing or changed original.
      const verifyOriginals = completedMoves === undefined && (postReceipt !== undefined || workReceipt !== undefined);
      const restoreErrors: unknown[] = [];
      for (let entryIndex = journal.entries.length - 1; entryIndex >= 0; entryIndex -= 1) {
        try {
          const moveCompleted = completedMoves?.has(entryIndex) || await this.hasMoveMarker(journal, entryIndex, galleryRoot);
          await this.restoreEntry(journal.entries[entryIndex]!, moveCompleted || verifyOriginals, galleryRoot);
        } catch (error) {
          restoreErrors.push(error);
        }
      }

      if (restoreErrors.length > 0) {
        const restoreError = new AggregateError(restoreErrors, `Unable to restore ${restoreErrors.length} quarantined deletion target(s)`);
        if (journal.operationKind !== 'work') {
          this.recordRecoveryFailure(path.basename(journalPath), restoreError, journal, {
            volumeId: journal.volumeId ?? PRIMARY_VOLUME_ID
          });
        }
        log.error('Permanent deletion rollback requires recovery', {
          operationId: journal.operationId,
          postId: journal.postId,
          error: restoreError
        });
        throw restoreError;
      }

      if (postReceipt) {
        await this.assertQuarantineEmptyAndSync(journal.operationId, galleryRoot);
        try {
          // No SQLite write transaction spans a file operation. The JSON and all
          // remaining move markers survive any failure to persist this receipt.
          this.confirmPostRollback(journal, postReceipt);
        } catch (error) {
          if (error instanceof SimulatedDeletionInterruptionError) throw error;
          throw new MediaTrashError('LEGACY_POST_RECOVERY_PENDING',
            '图集文件已还原，回滚状态尚未确认。请保留恢复材料，等待核对。');
        }
      } else if (workReceipt) {
        await this.assertQuarantineEmptyAndSync(journal.operationId, galleryRoot);
        // Persist and verify rolled-back 'failed' state BEFORE removing move markers & journal JSON.
        // If SQLite write fails, both journal and move markers stay intact so retry converges cleanly.
        this.confirmWorkRollback(journal, workReceipt, workRollbackErrorMessage);
      }
    }
    await this.removeMoveMarkers(journal, journal.entries.length, galleryRoot);
    this.unlinkInternalFileIfPresent(galleryRoot, journalPath, 'Deletion journal');
    this.recoveryFailures.delete(toRecoveryMapKey(journal.volumeId ?? PRIMARY_VOLUME_ID, path.basename(journalPath)));
    for (const root of new Set(journal.entries.map(entry => entry.root))) {
      const base = getRootPath(root, galleryRoot);
      const files = path.join(base, QUARANTINE_DIRECTORY_NAME, 'files');
      // Best effort only, never prune the parent shared by other operations.
      await pruneEmptyAncestors(base, path.join(files, journal.operationId), files).catch(() => {});
    }
  }

  private async restoreEntry(
    entry: DeletionJournalEntry,
    moveCompleted: boolean,
    galleryRoot = appConfig.galleryRoot
  ): Promise<void> {
    if (!entry.wasPresent || !entry.identity) return;
    const rootPath = getRootPath(entry.root, galleryRoot);
    const originalPath = resolveRelativePathWithinRoot(rootPath, entry.originalRelativePath, 'Journal original path');
    const quarantinePath = resolveRelativePathWithinRoot(rootPath, entry.quarantineRelativePath, 'Journal quarantine path');
    await assertNoSymlinkTraversal(rootPath, originalPath, 'Journal original path');
    await assertNoSymlinkTraversal(rootPath, quarantinePath, 'Journal quarantine path');

    const quarantineExists = await assertMatchingFile(quarantinePath, entry.identity, 'Quarantined file');
    const originalStats = await lstatIfPresent(originalPath, true);
    if (!quarantineExists) {
      if (originalStats?.isFile() && identitiesMatch(toIdentity(originalStats), entry.identity)) {
        return;
      }
      if (!moveCompleted) {
        return;
      }
      if (!originalStats || !originalStats.isFile() || !identitiesMatch(toIdentity(originalStats), entry.identity)) {
        throw new Error(`Cannot restore missing quarantined file: ${entry.originalRelativePath}`);
      }
    }
    if (originalStats) {
      throw new Error(`Cannot restore quarantined file because its original path is occupied: ${entry.originalRelativePath}`);
    }

    await this.renameValidatedFile(
      rootPath,
      quarantinePath,
      rootPath,
      originalPath,
      entry.identity,
      'Quarantine restore'
    );
  }

  private resolvePostOperationVolumeId(
    _operationId: string,
    postId: number,
    explicitVolumeId?: number | null,
    payloadJson?: string
  ): number {
    if (explicitVolumeId !== undefined && explicitVolumeId !== null) {
      return explicitVolumeId;
    }
    if (payloadJson) {
      try {
        const parsed = JSON.parse(payloadJson) as { volumeId?: unknown };
        if (typeof parsed.volumeId === 'number' && Number.isSafeInteger(parsed.volumeId) && parsed.volumeId > 0) {
          return parsed.volumeId;
        }
      } catch {
        // Ignore malformed payload
      }
    }
    const post = postRepository.findById(postId);
    if (post) {
      return this.resolveFolderVolumeId(post.folder_id);
    }
    return PRIMARY_VOLUME_ID;
  }

  private async reconcileUnjournaledOperations(
    volumeId: number,
    galleryRoot: string,
    journalDirectory: string,
    filterOperationId?: string
  ): Promise<{ recoveryPendingOperationIds: string[]; resolvedOperationIds: string[] }> {
    const recoveryPendingOperationIds: string[] = [];
    const resolvedOperationIds: string[] = [];
    if (storageService.getState().usingInMemoryDatabase) {
      return { recoveryPendingOperationIds, resolvedOperationIds };
    }
    const db = databaseManager.connection;
    if (!tableExists(db, 'removal_operations')) {
      return { recoveryPendingOperationIds, resolvedOperationIds };
    }
    const hasVolumeCol = tableHasColumn(db, 'removal_operations', 'volume_id');
    const operations = (
      filterOperationId
        ? db
            .prepare(
              `SELECT operation_id, kind, target_id, ${hasVolumeCol ? 'volume_id' : 'NULL AS volume_id'}, payload_json, state
               FROM removal_operations
               WHERE operation_id = ? AND kind IN ('work', 'post') AND mode = 'permanent'
                 AND state IN ('executing', 'recovery_pending')`
            )
            .all(filterOperationId)
        : hasVolumeCol
          ? db
              .prepare(
                `SELECT operation_id, kind, target_id, volume_id, payload_json, state
                 FROM removal_operations
                 WHERE kind IN ('work', 'post') AND mode = 'permanent' AND state = 'executing'
                   AND (volume_id IS NULL OR volume_id = ?)`
              )
              .all(volumeId)
          : db
              .prepare(
                "SELECT operation_id, kind, target_id, NULL AS volume_id, payload_json, state FROM removal_operations WHERE kind IN ('work', 'post') AND mode='permanent' AND state='executing'"
              )
              .all()
    ) as Array<{ operation_id: string; kind: string; target_id: number; volume_id: number | null; payload_json: string; state: string }>;

    const journalDirStats = await lstatIfPresent(journalDirectory);
    const existingJournalDirEntries =
      journalDirStats && journalDirStats.isDirectory() && !journalDirStats.isSymbolicLink()
        ? await fs.readdir(journalDirectory)
        : null;

    for (const operation of operations) {
      if (!/^[0-9a-f-]{36}$/i.test(operation.operation_id)) throw new Error('Invalid persisted removal operation identifier');
      const resolvedVolumeId = this.resolveOperationVolumeId(operation);
      if (resolvedVolumeId !== volumeId) continue;

      const journalPath = path.join(journalDirectory, `${operation.operation_id}.json`);
      await assertNoSymlinkTraversal(galleryRoot, journalPath, 'Deletion journal path');
      if (await lstatIfPresent(journalPath)) continue;
      // The journal is durable before any rename and the database commit changes
      // executing -> committed. Still verify every original, move marker, and quarantine root:
      // missing or altered recovery material must never be mistaken for no work.
      let unchanged = true;
      try {
        if (journalDirStats && (!journalDirStats.isDirectory() || journalDirStats.isSymbolicLink())) {
          throw new Error('Deletion journal directory is invalid');
        }
        if (existingJournalDirEntries?.some((name) => name.startsWith(`${operation.operation_id}.`) && name.endsWith('.moved'))) {
          throw new Error('Unjournaled move markers remain');
        }
        if (operation.kind === 'post' && !postRepository.findById(operation.target_id)) {
          throw new Error('Post record is missing despite unjournaled executing operation');
        }
        const payload = JSON.parse(operation.payload_json) as { snapshot?: { files?: RemovalFileTarget[] } };
        if (!Array.isArray(payload.snapshot?.files)) throw new Error('Missing confirmed removal manifest');
        for (const root of ['gallery', 'thumbnails', 'previews'] as const) {
          const rootPath = getRootPath(root, galleryRoot);
          const operationDirectory = path.join(rootPath, QUARANTINE_DIRECTORY_NAME, 'files', operation.operation_id);
          await assertNoSymlinkTraversal(rootPath, operationDirectory, 'Deletion quarantine path');
          const stat = await lstatIfPresent(operationDirectory);
          if (stat && (!stat.isDirectory() || (await fs.readdir(operationDirectory)).length > 0)) {
            throw new Error('Unjournaled quarantine files remain');
          }
        }
        for (const target of payload.snapshot.files) {
          if (!['gallery', 'thumbnails', 'previews'].includes(target.root)) throw new Error('Invalid removal manifest root');
          const rootPath = getRootPath(target.root, galleryRoot);
          const filename = resolveRelativePathWithinRoot(rootPath, target.relativePath, 'Confirmed original');
          const actual = await validateExistingFile(rootPath, filename, 'Confirmed original');
          const identity = actual.identity
            ? [actual.identity.device, actual.identity.inode, actual.identity.size, actual.identity.modifiedNanoseconds].join(':')
            : '';
          if (typeof target.present === 'boolean' && typeof target.identity === 'string') {
            if (target.present !== actual.wasPresent || target.identity !== identity) {
              throw new Error('Original no longer matches the confirmed manifest');
            }
          } else if (operation.kind === 'post') {
            // Backward compatibility for legacy pre-patch post rows that stored relativePath without present/identity:
            // require gallery originals to still exist on disk before clearing executing state.
            if (target.root === 'gallery' && !actual.wasPresent) {
              throw new Error('Legacy post original is missing on disk');
            }
          } else {
            throw new Error('Missing confirmed file identity in manifest');
          }
        }
      } catch {
        unchanged = false;
      }
      db.prepare("UPDATE removal_operations SET state=?,error=?,updated_at=? WHERE operation_id=? AND state IN ('executing', 'recovery_pending')").run(
        unchanged ? 'failed' : 'recovery_pending',
        unchanged
          ? operation.kind === 'work'
            ? 'Interrupted before commit; all originals verified unchanged and no quarantined files remain. Preview again.'
            : 'Interrupted before commit; all originals verified unchanged and no quarantined files remain.'
          : 'Recovery journal is missing and unchanged originals could not be verified; preserve recovery material for manual review.',
        new Date().toISOString(),
        operation.operation_id
      );
      if (unchanged) {
        resolvedOperationIds.push(operation.operation_id);
      } else {
        recoveryPendingOperationIds.push(operation.operation_id);
      }
    }
    return { recoveryPendingOperationIds, resolvedOperationIds };
  }

  private async recoverSingleVolumeDeletions(input: {
    volumeId: number;
    volumeInfo: VolumeRuntimeInfo | null;
    galleryRoot: string;
    operationId?: string;
    strictSingleVolume?: boolean;
  }): Promise<{ seenJournals: string[]; report: VolumeDeletionRecoveryReport }> {
    const { volumeId, volumeInfo, galleryRoot, operationId, strictSingleVolume } = input;
    // A previous clean result must not survive a failed or interrupted rescan.
    if (!operationId) this.verifiedCleanVolumes.delete(volumeId);
    const journalDirectory = path.join(galleryRoot, QUARANTINE_DIRECTORY_NAME, 'journals');
    const db = databaseManager.connection;
    const volumeUuid = volumeInfo?.volume.volume_uuid ?? null;
    const isPrimary = volumeInfo ? volumeInfo.volume.is_primary === 1 : volumeId === PRIMARY_VOLUME_ID;
    const failureDirJournalName = 'journals';
    const failureDirMapKey = toRecoveryMapKey(volumeId, failureDirJournalName);

    const report: VolumeDeletionRecoveryReport = {
      volumeId,
      hasUnresolvedFailures: false,
      hasIndeterminateFailure: false,
      hasUnresolvedRestoreWithMissingOriginals: false,
      unresolvedOperationIds: [],
      failureMessages: []
    };
    const activeFailureMapKeysForVolume = new Set<string>();
    const activePendingWorkMapKeysForVolume = new Set<string>();

    const recordUnresolvedOperation = (opId: string | null | undefined, message: string, opts: { indeterminate?: boolean; missingOriginals?: boolean } = {}): void => {
      report.hasUnresolvedFailures = true;
      if (opts.indeterminate) {
        report.hasIndeterminateFailure = true;
      }
      if (opts.missingOriginals) {
        report.hasUnresolvedRestoreWithMissingOriginals = true;
      }
      if (opId && !report.unresolvedOperationIds.includes(opId)) {
        report.unresolvedOperationIds.push(opId);
      }
      if (message && !report.failureMessages.includes(message)) {
        report.failureMessages.push(message);
      }
    };

    const pruneResolvedForVolume = (): void => {
      if (operationId !== undefined) return;
      for (const [mapKey, tracked] of [...this.recoveryFailures.entries()]) {
        if (tracked.volumeId === volumeId && !activeFailureMapKeysForVolume.has(mapKey)) {
          this.recoveryFailures.delete(mapKey);
        }
      }
      for (const [mapKey, tracked] of [...this.pendingWorkTargetKeys.entries()]) {
        if (tracked.volumeId === volumeId && !activePendingWorkMapKeysForVolume.has(mapKey)) {
          this.pendingWorkTargetKeys.delete(mapKey);
        }
      }
    };

    const identityPreflight = libraryIdentityService.preflight({
      database: db,
      galleryRoot,
      volumeId,
      ...(volumeInfo ? { volumeUuid: volumeInfo.volume.volume_uuid, isPrimary, storedVolumeMeta: this.parseVolumeIdentityMeta(volumeInfo.volume.identity_meta_json) } : { isPrimary })
    });
    if (identityPreflight.blocking) {
      const guardMessage = `Library root failed identity preflight (${identityPreflight.reasonCode ?? identityPreflight.state}); deferred deletion recovery and preserved all recovery material.`;
      if (operationId || strictSingleVolume) {
        throw new Error(guardMessage);
      }
      if (identityPreflight.pendingRemovalOperations > 0) {
        log.error(guardMessage, {
          volumeId,
          state: identityPreflight.state,
          pendingRemovalOperations: identityPreflight.pendingRemovalOperations
        });
      }
      recordUnresolvedOperation(null, guardMessage, { indeterminate: true });
      return { seenJournals: [], report };
    }

    if (!operationId) {
      const reconciled = await this.reconcileUnjournaledOperations(volumeId, galleryRoot, journalDirectory);
      for (const resolvedOpId of reconciled.resolvedOperationIds) {
        const mapKey = toRecoveryMapKey(volumeId, `${resolvedOpId}.json`);
        this.recoveryFailures.delete(mapKey);
        this.pendingWorkTargetKeys.delete(mapKey);
      }
      for (const failedOpId of reconciled.recoveryPendingOperationIds) {
        recordUnresolvedOperation(
          failedOpId,
          `Unjournaled permanent deletion ${failedOpId} could not be verified unchanged and requires manual recovery`,
          { missingOriginals: true }
        );
      }
    } else if (tableExists(db, 'removal_operations')) {
      const targetRow = db
        .prepare("SELECT state FROM removal_operations WHERE operation_id = ? AND mode = 'permanent'")
        .get(operationId) as { state: string } | undefined;
      if (targetRow && (targetRow.state === 'executing' || targetRow.state === 'recovery_pending')) {
        if (!/^[0-9a-f-]{36}$/i.test(operationId)) throw new Error('Invalid persisted removal operation identifier');
        const targetJournalPath = path.join(journalDirectory, `${operationId}.json`);
        await assertNoSymlinkTraversal(galleryRoot, targetJournalPath, 'Deletion journal path');
        if (!(await lstatIfPresent(targetJournalPath))) {
          const reconciled = await this.reconcileUnjournaledOperations(
            volumeId,
            galleryRoot,
            journalDirectory,
            operationId
          );
          if (reconciled.resolvedOperationIds.includes(operationId)) {
            const mapKey = toRecoveryMapKey(volumeId, `${operationId}.json`);
            this.recoveryFailures.delete(mapKey);
            this.pendingWorkTargetKeys.delete(mapKey);
            if (this.countPendingRemovalOpsForVolume(volumeId) === 0) {
              this.deferredOfflineVolumes.delete(volumeId);
            }
            return { seenJournals: [], report };
          }
          const msg = 'Recovery journal is missing and unchanged originals could not be verified; preserve recovery material for manual review.';
          recordUnresolvedOperation(operationId, msg, { missingOriginals: true });
          throw new Error(msg);
        }
      }
    }

    const hasVolumeCol = tableExists(db, 'removal_operations') && tableHasColumn(db, 'removal_operations', 'volume_id');
    const pending = operationId
      ? [{ operation_id: operationId, kind: 'work', target_id: 0, volume_id: volumeId, payload_json: '' }]
      : tableExists(db, 'removal_operations')
        ? ((
            hasVolumeCol
              ? db
                  .prepare(
                    `SELECT operation_id, kind, target_id, volume_id, payload_json
                     FROM removal_operations
                     WHERE kind IN ('work', 'post') AND mode = 'permanent' AND state IN ('committed', 'cleanup_pending')
                       AND (volume_id IS NULL OR volume_id = ?)`
                  )
                  .all(volumeId)
              : db
                  .prepare(
                    "SELECT operation_id, kind, target_id, NULL AS volume_id, payload_json FROM removal_operations WHERE kind IN ('work', 'post') AND mode='permanent' AND state IN ('committed','cleanup_pending')"
                  )
                  .all()
          ) as Array<{ operation_id: string; kind: string; target_id: number; volume_id: number | null; payload_json: string }>)
        : [];

    for (const operation of pending) {
      const resolvedVolumeId = this.resolveOperationVolumeId(operation);
      if (resolvedVolumeId !== volumeId) continue;
      const journalPath = path.join(journalDirectory, `${operation.operation_id}.json`);
      if (!/^[0-9a-f-]{36}$/i.test(operation.operation_id)) throw new Error('Invalid persisted removal operation identifier');
      await assertNoSymlinkTraversal(galleryRoot, journalPath, 'Deletion journal path');
      if (await lstatIfPresent(journalPath)) continue;
      try {
        const journalDirStats = await lstatIfPresent(journalDirectory);
        if (!journalDirStats || !journalDirStats.isDirectory() || journalDirStats.isSymbolicLink()) {
          throw new Error('图库隔离日志目录缺失，无法核对已提交删除的残留标记；请确认挂载盘并保留恢复材料。');
        }
        if (operation.kind === 'work') {
          const receipt = readMediaCleanupReceipt(this.workCleanupOperation(operation.operation_id), galleryRoot);
          if (!receipt) throw new Error('恢复日志缺失，且没有可验证的媒体清理完成凭据；请保留恢复材料并核对，不能自动判定删除成功。');
          await this.finishReceiptedWorkCleanup(receipt, journalPath, galleryRoot);
        } else {
          // Legacy post committed/cleanup_pending operation whose journal was already unlinked right before DB 'completed' update.
          const payload = JSON.parse(operation.payload_json || '{}') as { mediaCleanupCompleted?: boolean };
          if (payload.mediaCleanupCompleted !== true || postRepository.findById(operation.target_id)) {
            throw new Error('恢复日志缺失，且无法证实单条作品删除已完成媒体清理；保留恢复状态待人工核对。');
          }
          await this.assertQuarantineEmptyAndSync(operation.operation_id, galleryRoot);
          const dirEntries = await fs.readdir(journalDirectory);
          if (dirEntries.some((name) => name.startsWith(`${operation.operation_id}.`) && name.endsWith('.moved'))) {
            throw new Error('隔离日志缺失但仍有未清理的移动标记；保留恢复状态待人工核对。');
          }
          this.updatePostRemovalOperationState(operation.operation_id, 'completed', null, { requireUpdated: true });
        }
      } catch (error) {
        if (error instanceof SimulatedDeletionInterruptionError) throw error;
        const msg = sanitizeRecoveryFailureMessage(error);
        try {
          db.prepare('UPDATE removal_operations SET error=?,updated_at=? WHERE operation_id=?')
            .run(msg, new Date().toISOString(), operation.operation_id);
        } catch (updateError) {
          log.error('Failed to record pending deletion cleanup error', {
            operationId: operation.operation_id,
            error: updateError
          });
        }
        recordUnresolvedOperation(operation.operation_id, msg);
        if (operationId) throw error;
      }
      if (operationId) return { seenJournals: [], report };
    }

    let journalNames: string[];
    try {
      const directoryStats = await lstatIfPresent(journalDirectory);
      if (!directoryStats) {
        if (operationId) throw new Error('Deletion recovery journal is missing; manual review is required');
        this.recoveryFailures.delete(failureDirMapKey);
        pruneResolvedForVolume();
        if (tableExists(db, 'removal_operations')) {
          const orphanRecoveryPending = (
            hasVolumeCol
              ? db
                  .prepare(
                    `SELECT operation_id, kind, target_id, volume_id, payload_json FROM removal_operations
                     WHERE mode = 'permanent' AND state = 'recovery_pending' AND (volume_id IS NULL OR volume_id = ?)`
                  )
                  .all(volumeId)
              : db
                  .prepare(
                    "SELECT operation_id, kind, target_id, NULL AS volume_id, payload_json FROM removal_operations WHERE mode='permanent' AND state='recovery_pending'"
                  )
                  .all()
          ) as Array<{
            operation_id: string;
            kind: string;
            target_id: number;
            volume_id: number | null;
            payload_json: string;
          }>;
          for (const row of orphanRecoveryPending) {
            if (this.resolveOperationVolumeId(row) !== volumeId) continue;
            recordUnresolvedOperation(
              row.operation_id,
              `Pending deletion ${row.operation_id} remains in recovery_pending without a journal directory`
            );
          }
        }
        if (this.countPendingRemovalOpsForVolume(volumeId) === 0) {
          this.deferredOfflineVolumes.delete(volumeId);
          if (!operationId && !report.hasUnresolvedFailures) {
            this.verifiedCleanVolumes.add(volumeId);
          }
        }
        return { seenJournals: [], report };
      }
      await assertNoSymlinkTraversal(galleryRoot, journalDirectory, 'Deletion journal directory');
      if (!directoryStats.isDirectory() || directoryStats.isSymbolicLink()) {
        throw new Error('Deletion journal path is not a directory');
      }

      // An explicit retry owns exactly one already-confirmed operation. It must
      // not inspect or resume unrelated journals in the same directory.
      journalNames = operationId
        ? [`${operationId}.json`]
        : (await fs.readdir(journalDirectory))
            .filter((name) => name.endsWith('.json'))
            .sort((left, right) => left.localeCompare(right));
      if (journalNames.length > 0 && storageService.getState().usingInMemoryDatabase) {
        throw new Error('Cannot recover permanent deletions while the configured database is offline');
      }
      this.recoveryFailures.delete(failureDirMapKey);
    } catch (error) {
      if (operationId) throw error;
      const mapKey = this.recordRecoveryFailure(failureDirJournalName, error, undefined, {
        scopeKnown: false,
        volumeId
      });
      activeFailureMapKeysForVolume.add(mapKey);
      pruneResolvedForVolume();
      recordUnresolvedOperation(null, sanitizeRecoveryFailureMessage(error), { indeterminate: true });
      log.error('Permanent deletion recovery check failed; server operation will continue', error);
      return { seenJournals: [failureDirJournalName], report };
    }

    for (const journalName of journalNames) {
      let journal: DeletionJournal | undefined;
      let journalNameValidated = false;
      let journalVolumeValidated = false;
      const mapKey = toRecoveryMapKey(volumeId, journalName);
      try {
        const journalPath = resolveRelativePathWithinRoot(
          galleryRoot,
          path.join(QUARANTINE_DIRECTORY_NAME, 'journals', journalName),
          'Deletion journal path'
        );
        await assertNoSymlinkTraversal(galleryRoot, journalPath, 'Deletion journal path');
        const stats = await fs.lstat(journalPath);
        if (!stats.isFile() || stats.isSymbolicLink()) {
          throw new Error(`Deletion journal is not a regular file: ${journalName}`);
        }
        journal = parseJournal(JSON.parse(await fs.readFile(journalPath, 'utf8')));
        if (`${journal.operationId}.json` !== journalName || (operationId && journal.operationKind !== 'work')) {
          throw new Error('Deletion journal does not match the requested operation');
        }
        journalNameValidated = true;
        // R2-03: Strict journal-to-volume identity cross-check BEFORE acting on any journal.
        this.assertJournalMatchesVolume(journal, { volumeId, volumeUuid, isPrimary });
        journalVolumeValidated = true;

        const committed = journal.operationKind === 'work'
          ? db.prepare("SELECT 1 FROM removal_operations WHERE operation_id=? AND state IN ('committed','completed','cleanup_pending')").get(journal.operationId)
          : !this.postJournalNeedsRestore(journal, galleryRoot);
        if (!committed) {
          try {
            await this.restoreJournal(journal, journalPath, undefined, galleryRoot);
          } catch (error) {
            if (error instanceof SimulatedDeletionInterruptionError) throw error;
            const missingOriginals = await this.hasAnyMissingGalleryOriginal(journal, galleryRoot);
            if (journal.operationKind === 'work') {
              const workMapKey = this.setPendingWorkTargets(volumeId, journalName, journal);
              activePendingWorkMapKeysForVolume.add(workMapKey);
              // Never demote an already-persisted terminal 'failed' rollback back to 'recovery_pending'
              // when only residual marker/journal cleanup failed after confirmWorkRollback succeeded.
              try {
                db.prepare(
                  `UPDATE removal_operations SET state='recovery_pending',error=?,updated_at=?
                   WHERE operation_id=? AND kind='work' AND mode='permanent' AND state IN ('executing','recovery_pending')`
                ).run(sanitizeRecoveryFailureMessage(error), new Date().toISOString(), journal.operationId);
              } catch (updateError) {
                log.error('Failed to record recovery_pending state for permanent work deletion', {
                  operationId: journal.operationId,
                  error: updateError
                });
              }
              recordUnresolvedOperation(journal.operationId, sanitizeRecoveryFailureMessage(error), { missingOriginals });
              if (operationId) throw error;
              continue;
            }
            this.markPostRollbackPending(journal, error);
            recordUnresolvedOperation(journal.operationId, sanitizeRecoveryFailureMessage(error), { missingOriginals });
            throw error;
          }
          this.recoveryFailures.delete(mapKey);
          this.pendingWorkTargetKeys.delete(mapKey);
          log.info('Recovered interrupted permanent deletion by restoring quarantined files', {
            volumeId,
            operationId: journal.operationId,
            postId: journal.postId
          });
        } else {
          const cleaned = await this.tryCleanupCommittedJournal(journal, journalPath, galleryRoot, volumeId, volumeUuid, isPrimary);
          if (!cleaned) {
            if (journal.operationKind === 'work') {
              activePendingWorkMapKeysForVolume.add(mapKey);
            } else {
              activeFailureMapKeysForVolume.add(mapKey);
            }
            recordUnresolvedOperation(
              journal.operationId,
              `Committed deletion ${journal.operationId} cleanup remains pending`
            );
          }
        }
      } catch (error) {
        if (error instanceof SimulatedDeletionInterruptionError || operationId) throw error;
        const scopeKnown = journalNameValidated && journalVolumeValidated && Boolean(journal && journal.entries.length > 0);
        const failureMapKey = this.recordRecoveryFailure(journalName, error, journal, {
          scopeKnown,
          volumeId
        });
        activeFailureMapKeysForVolume.add(failureMapKey);
        const missingOriginals =
          journal && journalVolumeValidated
            ? await this.hasAnyMissingGalleryOriginal(journal, galleryRoot)
            : false;
        recordUnresolvedOperation(journal?.operationId ?? null, sanitizeRecoveryFailureMessage(error), {
          indeterminate: !scopeKnown,
          missingOriginals
        });
        log.error('Permanent deletion recovery remains pending; server operation will continue', {
          volumeId,
          journalName,
          operationId: journal?.operationId ?? null,
          postId: journal?.postId ?? null,
          error
        });
      }
    }

    pruneResolvedForVolume();

    // Also catch any persisted recovery_pending operation for this volume whose journal is missing on disk.
    if (!operationId && tableExists(db, 'removal_operations')) {
      const remainingRecoveryPending = (
        hasVolumeCol
          ? db
              .prepare(
                `SELECT operation_id, kind, target_id, volume_id, payload_json FROM removal_operations
                 WHERE mode = 'permanent' AND state = 'recovery_pending' AND (volume_id IS NULL OR volume_id = ?)`
              )
              .all(volumeId)
          : db
              .prepare(
                "SELECT operation_id, kind, target_id, NULL AS volume_id, payload_json FROM removal_operations WHERE mode='permanent' AND state='recovery_pending'"
              )
              .all()
      ) as Array<{
        operation_id: string;
        kind: string;
        target_id: number;
        volume_id: number | null;
        payload_json: string;
      }>;
      const seenJournalSet = new Set(journalNames);
      for (const row of remainingRecoveryPending) {
        if (this.resolveOperationVolumeId(row) !== volumeId) continue;
        if (!seenJournalSet.has(`${row.operation_id}.json`)) {
          recordUnresolvedOperation(
            row.operation_id,
            `Pending deletion ${row.operation_id} remains in recovery_pending without its journal file`
          );
        }
      }
    }

    if (this.countPendingRemovalOpsForVolume(volumeId) === 0) {
      this.deferredOfflineVolumes.delete(volumeId);
      if (!operationId && !report.hasUnresolvedFailures) {
        this.verifiedCleanVolumes.add(volumeId);
      }
    }
    return { seenJournals: journalNames, report };
  }

  private async recoverPendingDeletionsInternal(
    operationId?: string,
    targetVolumeId?: number,
    options: { deferIfReadOnly?: boolean; collectReports?: Map<number, VolumeDeletionRecoveryReport> } = {}
  ): Promise<VolumeDeletionRecoveryReport | undefined> {
    if (operationId !== undefined && !/^[0-9a-f-]{36}$/i.test(operationId)) throw new Error('Invalid deletion operation identifier');
    const storageState = storageService.getState();
    if (storageState.usingInMemoryDatabase || !isStoragePersistentWritable(storageService)) {
      if (operationId) throw new Error('Cannot recover permanent deletions while the configured database is offline');
      const journalDirectory = path.join(appConfig.galleryRoot, QUARANTINE_DIRECTORY_NAME, 'journals');
      const stats = await lstatIfPresent(journalDirectory);
      if (!stats) {
        this.clearRecoveryState();
        return undefined;
      }
      await assertNoSymlinkTraversal(appConfig.galleryRoot, journalDirectory, 'Deletion journal directory');
      if (!stats.isDirectory() || stats.isSymbolicLink()) {
        const error = new Error('Deletion journal path is not a directory');
        this.recordRecoveryFailure('journals', error, undefined, { scopeKnown: false, volumeId: PRIMARY_VOLUME_ID });
        throw error;
      }
      if ((await fs.readdir(journalDirectory)).some((name) => name.endsWith('.json'))) {
        const error = new Error('Cannot recover permanent deletions while the configured database is offline');
        this.recordRecoveryFailure('journals', error, undefined, { scopeKnown: false, volumeId: PRIMARY_VOLUME_ID });
        throw error;
      }
      this.clearRecoveryState();
      return undefined;
    }

    // Explicit operationId retry: strictly scoped to THAT operation's volume & single journal file.
    if (operationId !== undefined) {
      const opVolumeId = targetVolumeId ?? this.resolveWorkOperationVolumeId(operationId);
      const { info, volumeRoot } = this.probeVolumeInfo(opVolumeId);
      if (info && !info.online) {
        throw this.buildVolumeUnavailableError(info);
      }
      if (info && !info.writable) {
        assertVolumeWritable(info);
      }
      const { report } = await this.recoverSingleVolumeDeletions({
        volumeId: opVolumeId,
        volumeInfo: info,
        galleryRoot: volumeRoot,
        operationId
      });
      return report;
    }

    // Targeted per-volume recovery (e.g. prioritized before scanning or mutating a newly-online volume).
    if (targetVolumeId !== undefined) {
      const { info, volumeRoot } = this.probeVolumeInfo(targetVolumeId);
      if (info && !info.online) {
        throw this.buildVolumeUnavailableError(info);
      }
      if (info && !info.writable) {
        if (options.deferIfReadOnly) {
          return this.inspectReadOnlyDeferredVolume(targetVolumeId, info, volumeRoot);
        }
        assertVolumeWritable(info);
      }
      const { report } = await this.recoverSingleVolumeDeletions({
        volumeId: targetVolumeId,
        volumeInfo: info,
        galleryRoot: volumeRoot,
        strictSingleVolume: true
      });
      return report;
    }

    // Full startup / maintenance recovery across all registered volumes (RFC §7.1 #4).
    const db = databaseManager.connection;
    const snapshot = volumeRegistryService.probeSnapshot(db, {
      fullIdentityPreflight: true,
      requireVerifiedIdentity: true,
      allowV2ReconnectPersist: true,
      readOnlyProbe: false,
      includeBackupProbe: false
    });

    if (!snapshot.hydrated || snapshot.volumes.length === 0) {
      const { report } = await this.recoverSingleVolumeDeletions({
        volumeId: PRIMARY_VOLUME_ID,
        volumeInfo: null,
        galleryRoot: appConfig.galleryRoot
      });
      options.collectReports?.set(PRIMARY_VOLUME_ID, report);
      return report;
    }

    const sortedVolumes = [...snapshot.volumes].sort(
      (a, b) => a.volume.sort_order - b.volume.sort_order || a.volume.id - b.volume.id
    );
    const nextDeferredOffline = new Map<number, PermanentDeletionDeferredVolume>();

    for (const volInfo of sortedVolumes) {
      const volId = volInfo.volume.id;
      if (!volInfo.online || !volInfo.writable) {
        // R2-07 + HIGH-2b: Offline/unavailable OR read_only_archive volumes must NEVER receive
        // disk writes/renames/unlinks during 2PC recovery. Preserve operation state untouched and
        // mark volume unverified so re-enabling write access or hot-replugging triggers recovery.
        this.verifiedCleanVolumes.delete(volId);
        let pendingCount = this.countPendingRemovalOpsForVolume(volId);
        if (volInfo.online && !volInfo.writable) {
          try {
            const journalDir = path.join(this.resolveVolumeRootPath(volInfo), QUARANTINE_DIRECTORY_NAME, 'journals');
            const dirStat = await lstatIfPresent(journalDir);
            if (dirStat && !dirStat.isSymbolicLink() && dirStat.isDirectory()) {
              const journalFiles = (await fs.readdir(journalDir)).filter((name) => name.endsWith('.json'));
              pendingCount = Math.max(pendingCount, journalFiles.length);
            }
          } catch {
            pendingCount = Math.max(pendingCount, 1);
          }
        }
        if (pendingCount > 0) {
          nextDeferredOffline.set(volId, {
            volumeId: volId,
            volumeUuid: volInfo.volume.volume_uuid,
            slug: volInfo.volume.slug,
            displayName: volInfo.volume.display_name,
            state: volInfo.state,
            pendingOperationsCount: pendingCount
          });
          log.info('Deferred 2PC deletion recovery for offline/read-only storage volume; preserved operation state untouched', {
            volumeId: volId,
            slug: volInfo.volume.slug,
            state: volInfo.state,
            writable: volInfo.writable,
            pendingOperationsCount: pendingCount
          });
        }
        continue;
      }

      const volRoot = this.resolveVolumeRootPath(volInfo);
      const { report } = await this.recoverSingleVolumeDeletions({
        volumeId: volId,
        volumeInfo: volInfo,
        galleryRoot: volRoot
      });
      options.collectReports?.set(volId, report);
    }

    this.deferredOfflineVolumes = nextDeferredOffline;
    return undefined;
  }

  private async tryCleanupCommittedJournal(
    journal: DeletionJournal,
    journalPath: string,
    galleryRoot = appConfig.galleryRoot,
    volumeId = journal.volumeId ?? PRIMARY_VOLUME_ID,
    volumeUuid: string | null = journal.volumeUuid ?? null,
    isPrimary = volumeId === PRIMARY_VOLUME_ID
  ): Promise<boolean> {
    const journalName = path.basename(journalPath);
    const mapKey = toRecoveryMapKey(volumeId, journalName);
    try {
      if (journal.operationKind === 'work') {
        const operation = this.workCleanupOperation(journal.operationId);
        this.assertWorkJournalScope(operation, journal, galleryRoot, { volumeId, volumeUuid, isPrimary });
        let receipt = readMediaCleanupReceipt(operation, galleryRoot);
        if (!receipt) {
          await this.cleanupCommittedJournal(journal, journalPath, galleryRoot);
          await this.assertQuarantineEmptyAndSync(journal.operationId, galleryRoot);
          await this.hooks.afterMediaCleanup?.(journal);
          const payload = JSON.parse(operation.payload_json);
          receipt = {
            version: 1,
            operationId: journal.operationId,
            workId: operation.target_id,
            scopeDigest: cleanupScopeDigest(operation, payload.snapshot),
            entryCount: journal.entries.length,
            completedAt: new Date().toISOString()
          };
          // The original journal remains durable until this database write succeeds.
          const update = databaseManager.connection.prepare(
            "UPDATE removal_operations SET payload_json=?,updated_at=? WHERE operation_id=? AND payload_json=? AND state IN ('committed','cleanup_pending','completed')"
          ).run(JSON.stringify({ ...payload, mediaCleanupReceipt: receipt }), new Date().toISOString(), journal.operationId, operation.payload_json);
          if (update.changes !== 1) throw new Error('Removal operation changed before the media cleanup receipt could be saved');
          await this.hooks.afterMediaCleanupReceipt?.(journal);
        }
        await this.finishReceiptedWorkCleanup(receipt, journalPath, galleryRoot);
      } else {
        await this.cleanupCommittedJournal(journal, journalPath, galleryRoot);
        await this.assertQuarantineEmptyAndSync(journal.operationId, galleryRoot);
        // Persist & verify mediaCleanupCompleted BEFORE removing move markers & journal JSON.
        this.markPostRemovalMediaCleanupCompleted(journal);
        await this.removeMoveMarkers(journal, journal.entries.length, galleryRoot);
        this.unlinkInternalFileIfPresent(galleryRoot, journalPath, 'Deletion journal');
        await this.syncDirectoryIfSupported(path.dirname(journalPath));
        this.updatePostRemovalOperationState(journal.operationId, 'completed', null, {
          requireUpdated: journal.version === JOURNAL_VERSION_V3
        });
      }
      this.recoveryFailures.delete(mapKey);
      this.pendingWorkTargetKeys.delete(mapKey);
      return true;
    } catch (error) {
      if (error instanceof SimulatedDeletionInterruptionError) throw error;
      if (journal.operationKind === 'work') {
        this.setPendingWorkTargets(volumeId, journalName, journal);
        try {
          databaseManager.connection.prepare(
            "UPDATE removal_operations SET state='cleanup_pending',error=?,updated_at=? WHERE operation_id=? AND kind='work' AND state IN ('committed','cleanup_pending')"
          ).run(sanitizeRecoveryFailureMessage(error), new Date().toISOString(), journal.operationId);
        } catch (updateError) {
          log.error('Failed to record cleanup_pending state for permanent work deletion', {
            operationId: journal.operationId,
            error: updateError
          });
        }
      } else {
        this.recordRecoveryFailure(journalName, error, journal, { volumeId });
        try {
          const db = databaseManager.connection;
          if (tableExists(db, 'removal_operations')) {
            db.prepare(
              "UPDATE removal_operations SET state = 'cleanup_pending', error = ?, updated_at = ? WHERE operation_id = ? AND kind = 'post' AND state IN ('committed', 'cleanup_pending')"
            ).run(sanitizeRecoveryFailureMessage(error), new Date().toISOString(), journal.operationId);
          }
        } catch (updateError) {
          log.error('Failed to record cleanup_pending state for permanent post deletion', {
            operationId: journal.operationId,
            error: updateError
          });
        }
      }
      log.error('Permanent deletion cleanup is pending and will be retried', {
        volumeId,
        operationId: journal.operationId,
        postId: journal.postId,
        journalPath,
        error
      });
      return false;
    }
  }

  private workCleanupOperation(operationId: string): WorkCleanupOperation {
    const operation = databaseManager.connection.prepare("SELECT * FROM removal_operations WHERE operation_id=? AND kind='work' AND mode='permanent'").get(operationId) as unknown as WorkCleanupOperation | undefined;
    if (!operation) throw new Error('Permanent Work removal operation is missing');
    return operation;
  }

  private assertWorkJournalScope(
    operation: WorkCleanupOperation,
    journal: DeletionJournal,
    galleryRoot = appConfig.galleryRoot,
    targetVolume?: { volumeId: number; volumeUuid: string | null; isPrimary: boolean }
  ): void {
    const payload = JSON.parse(operation.payload_json);
    if (journal.postId !== operation.target_id || payload.workId !== operation.target_id || payload.mode !== 'permanent' || !Array.isArray(payload.snapshot?.files)) throw new Error('Deletion journal does not match the confirmed Work');
    const opVolumeId = operation.volume_id ?? (typeof payload.volumeId === 'number' ? payload.volumeId : PRIMARY_VOLUME_ID);
    const opVolumeUuid = operation.volume_uuid ?? (typeof payload.volumeUuid === 'string' ? payload.volumeUuid : null);
    if (targetVolume) {
      if (opVolumeId !== targetVolume.volumeId) {
        throw new Error(`Work removal operation belongs to storage volume #${opVolumeId}, not volume #${targetVolume.volumeId}`);
      }
      if (opVolumeUuid && targetVolume.volumeUuid && opVolumeUuid !== targetVolume.volumeUuid) {
        throw new Error(`Work removal operation volumeUuid does not match storage volume #${targetVolume.volumeId}`);
      }
      this.assertJournalMatchesVolume(journal, targetVolume);
    } else {
      if (journal.volumeId !== undefined && journal.volumeId !== opVolumeId) {
        throw new Error('Deletion journal volumeId does not match the confirmed Work operation');
      }
      if (journal.volumeUuid !== undefined && opVolumeUuid && journal.volumeUuid !== opVolumeUuid) {
        throw new Error('Deletion journal volumeUuid does not match the confirmed Work operation');
      }
    }
    const entries = confirmedTargets(payload.snapshot.files, galleryRoot);
    if (journal.entries.length !== entries.length) throw new Error('Deletion journal does not cover the confirmed file scope');
    for (const [index, entry] of journal.entries.entries()) {
      const { target, index: sourceIndex } = entries[index]!;
      const identity = entry.identity ? [entry.identity.device, entry.identity.inode, entry.identity.size, entry.identity.modifiedNanoseconds].join(':') : '';
      const expectedQuarantine = normalizePath(path.join(QUARANTINE_DIRECTORY_NAME, 'files', operation.operation_id, `${String(sourceIndex).padStart(4, '0')}-${target.root}`));
      if (entry.root !== target.root || entry.originalRelativePath !== normalizePath(target.relativePath) || entry.quarantineRelativePath !== expectedQuarantine || entry.wasPresent !== target.present || identity !== target.identity) throw new Error('Deletion journal file identity does not match the confirmed manifest');
    }
  }

  private async assertQuarantineEmptyAndSync(
    operationId: string,
    galleryRoot = appConfig.galleryRoot
  ): Promise<void> {
    for (const root of ['gallery', 'thumbnails', 'previews'] as const) {
      const rootPath = getRootPath(root, galleryRoot);
      const directory = path.join(rootPath, QUARANTINE_DIRECTORY_NAME, 'files', operationId);
      await assertNoSymlinkTraversal(rootPath, directory, 'Deletion quarantine path');
      const stats = await lstatIfPresent(directory);
      if (stats && (!stats.isDirectory() || (await fs.readdir(directory)).length > 0)) throw new Error('隔离目录仍有未处理或无法核实的文件；保留恢复材料，不能完成删除。');
      // Sync the nearest surviving ancestor after pruning removed directories.
      let parent = directory;
      while (!(await lstatIfPresent(parent)) && parent !== rootPath) parent = path.dirname(parent);
      await this.syncDirectoryIfSupported(parent);
    }
  }

  private async finishReceiptedWorkCleanup(
    receipt: MediaCleanupReceipt,
    journalPath: string,
    galleryRoot = appConfig.galleryRoot
  ): Promise<void> {
    await this.assertQuarantineEmptyAndSync(receipt.operationId, galleryRoot);
    await this.removeMoveMarkers(receipt, receipt.entryCount, galleryRoot);
    this.unlinkInternalFileIfPresent(galleryRoot, journalPath, 'Deletion journal');
    await this.hooks.afterJournalRemoval?.(receipt.operationId);
    if (await lstatIfPresent(path.dirname(journalPath))) await this.syncDirectoryIfSupported(path.dirname(journalPath));
    databaseManager.connection.prepare("UPDATE removal_operations SET state='completed',error=NULL,updated_at=? WHERE operation_id=? AND state IN ('committed','cleanup_pending','completed')")
      .run(new Date().toISOString(), receipt.operationId);
  }

  private async cleanupCommittedJournal(
    journal: DeletionJournal,
    journalPath: string,
    galleryRoot = appConfig.galleryRoot
  ): Promise<void> {
    const sourceDirectories = new Map<string, { rootPath: string; directoryPath: string; stopPath?: string }>();
    const quarantineOperationDirectories = new Map<string, { rootPath: string; directoryPath: string; stopPath: string }>();

    for (const entry of journal.entries) {
      const rootPath = getRootPath(entry.root, galleryRoot);
      const originalPath = resolveRelativePathWithinRoot(rootPath, entry.originalRelativePath, 'Journal original path');
      const quarantinePath = resolveRelativePathWithinRoot(rootPath, entry.quarantineRelativePath, 'Journal quarantine path');
      await assertNoSymlinkTraversal(rootPath, originalPath, 'Journal original path');
      await assertNoSymlinkTraversal(rootPath, quarantinePath, 'Journal quarantine path');

      if (entry.wasPresent && entry.identity) {
        const quarantineExists = await assertMatchingFile(quarantinePath, entry.identity, 'Quarantined file');
        if (quarantineExists) this.unlinkValidatedFile(rootPath, quarantinePath, entry.identity, 'Quarantine cleanup');
      }

      sourceDirectories.set(`${entry.root}:${path.dirname(originalPath)}`, {
        rootPath,
        directoryPath: path.dirname(originalPath),
        ...(journal.operationKind === 'work' && entry.root === 'gallery'
          ? { stopPath: path.join(rootPath, entry.originalRelativePath.split('/')[0]!) } : {})
      });
      const quarantineBase = path.join(rootPath, QUARANTINE_DIRECTORY_NAME);
      quarantineOperationDirectories.set(entry.root, {
        rootPath,
        directoryPath: path.join(quarantineBase, 'files', journal.operationId),
        stopPath: quarantineBase
      });
    }

    for (const directory of sourceDirectories.values()) {
      await pruneEmptyAncestors(directory.rootPath, directory.directoryPath, directory.stopPath);
    }
    for (const directory of quarantineOperationDirectories.values()) {
      await pruneEmptyAncestors(directory.rootPath, directory.directoryPath, directory.stopPath);
    }
  }

  private async syncDirectoryIfSupported(directoryPath: string): Promise<void> {
    const handle = await fs.open(directoryPath, 'r');
    try {
      try {
        await handle.sync();
      } catch (error) {
        const failure = error as NodeJS.ErrnoException;
        // Windows can open a directory but rejects fsync on its handle. Only
        // this known unsupported operation is optional; I/O/open/close errors
        // must retain the journal or receipt for a later retry.
        if (process.platform !== 'win32' || failure.code !== 'EPERM' || failure.syscall !== 'fsync') throw error;
      }
    } finally {
      await handle.close();
    }
  }
}

export const permanentDeletionService = new PermanentDeletionService();
