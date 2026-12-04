import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { computeCanonicalRootKey } from '../db/storage-volume-bootstrap.js';

export const BACKUP_ROOT_IDENTITY_FILENAME = '.cosgallery-backup-root-identity.json';
export const BACKUP_TARGET_BINDING_FILENAME = '.cosgallery-backup-target.json';
const MAX_MARKER_BYTES = 16 * 1024;

export interface BackupRootIdentityMarker {
  version: 1;
  backupRootId: string;
  createdAt: string;
}

export interface BackupTargetBinding {
  version: 1;
  backupRootId: string;
  canonicalRootKey: string;
  createdAt: string;
}

export interface BackupMediumCheckResult {
  ok: boolean;
  code?: 'RECOVERY_BACKUP_ROOT_UNAVAILABLE' | 'RECOVERY_UNSAFE_PATH';
  sanitizedReason: string | null;
}

type MarkerReadResult<T> =
  | { status: 'absent' }
  | { status: 'valid'; value: T }
  | { status: 'invalid' };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function readJsonMarker<T>(
  filePath: string,
  validate: (parsed: Record<string, unknown>) => T | null
): MarkerReadResult<T> {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { status: 'absent' };
    }
    return { status: 'invalid' };
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0 || stat.size > MAX_MARKER_BYTES) {
    return { status: 'invalid' };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 'invalid' };
    }
    const validated = validate(parsed as Record<string, unknown>);
    return validated ? { status: 'valid', value: validated } : { status: 'invalid' };
  } catch {
    return { status: 'invalid' };
  }
}

export function readBackupRootIdentityMarker(backupRoot: string): MarkerReadResult<BackupRootIdentityMarker> {
  return readJsonMarker(path.join(path.resolve(backupRoot), BACKUP_ROOT_IDENTITY_FILENAME), (raw) => {
    if (raw.version !== 1 || !isNonEmptyString(raw.backupRootId) || !isNonEmptyString(raw.createdAt)) {
      return null;
    }
    return {
      version: 1,
      backupRootId: raw.backupRootId.trim(),
      createdAt: raw.createdAt.trim()
    };
  });
}

export function readBackupTargetBinding(dbDir: string): MarkerReadResult<BackupTargetBinding> {
  return readJsonMarker(path.join(path.resolve(dbDir), BACKUP_TARGET_BINDING_FILENAME), (raw) => {
    if (
      raw.version !== 1 ||
      !isNonEmptyString(raw.backupRootId) ||
      !isNonEmptyString(raw.canonicalRootKey) ||
      !isNonEmptyString(raw.createdAt)
    ) {
      return null;
    }
    return {
      version: 1,
      backupRootId: raw.backupRootId.trim(),
      canonicalRootKey: raw.canonicalRootKey.trim(),
      createdAt: raw.createdAt.trim()
    };
  });
}

function findDeepestExistingAncestor(targetPath: string): string | null {
  let cursor = path.resolve(targetPath);
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return null;
    }
    cursor = parent;
  }
  return cursor;
}

/**
 * Verifies that backupRoot resides on a distinct mounted filesystem (not the root '/' filesystem)
 * on POSIX hosts when BACKUP_ROOT_REQUIRE_MOUNT=true.
 */
export function checkPosixDistinctMount(
  backupRoot: string,
  options: {
    platform?: NodeJS.Platform;
    statSyncFn?: (target: string, opts: { bigint: true }) => { dev: bigint };
  } = {}
): BackupMediumCheckResult {
  const effectivePlatform = options.platform ?? process.platform;
  if (effectivePlatform === 'win32') {
    return { ok: true, sanitizedReason: null };
  }
  const ancestor = findDeepestExistingAncestor(backupRoot);
  if (!ancestor) {
    return {
      ok: false,
      code: 'RECOVERY_BACKUP_ROOT_UNAVAILABLE',
      sanitizedReason: 'Configured backup storage volume is offline or unmounted.'
    };
  }
  try {
    const statFn = options.statSyncFn ?? ((target: string, opts: { bigint: true }) => fs.statSync(target, opts));
    const ancestorStat = statFn(ancestor, { bigint: true });
    const rootFsStat = statFn('/', { bigint: true });
    if (ancestorStat.dev === rootFsStat.dev) {
      return {
        ok: false,
        code: 'RECOVERY_BACKUP_ROOT_UNAVAILABLE',
        sanitizedReason: 'Configured backup directory is on the host root filesystem rather than a mounted backup volume.'
      };
    }
    return { ok: true, sanitizedReason: null };
  } catch {
    return {
      ok: false,
      code: 'RECOVERY_BACKUP_ROOT_UNAVAILABLE',
      sanitizedReason: 'Configured backup storage mount status could not be verified.'
    };
  }
}

/**
 * Verifies backup medium identity binding (W6-21-03):
 * - Normal first-time backups (no prior binding for this canonicalRootKey) remain allowed.
 * - Once a backup target at canonicalRootKey has been initialized, an unmounted removable drive
 *   whose mountpoint remains an empty writable directory on the host OS filesystem (missing or
 *   mismatched .cosgallery-backup-root-identity.json) fails closed as RECOVERY_BACKUP_ROOT_UNAVAILABLE.
 * - Optional requireDistinctMount enforces POSIX non-root-FS mount verification even before first backup.
 */
export function verifyBackupTargetMedium(options: {
  backupRoot: string;
  dbDir?: string;
  requireDistinctMount?: boolean;
  platform?: NodeJS.Platform;
  statSyncFn?: (target: string, opts: { bigint: true }) => { dev: bigint };
}): BackupMediumCheckResult {
  const resolvedRoot = path.resolve(options.backupRoot);

  if (options.requireDistinctMount) {
    const mountCheck = checkPosixDistinctMount(resolvedRoot, {
      platform: options.platform,
      statSyncFn: options.statSyncFn
    });
    if (!mountCheck.ok) {
      return mountCheck;
    }
  }

  const markerOnMedium = readBackupRootIdentityMarker(resolvedRoot);
  if (markerOnMedium.status === 'invalid') {
    return {
      ok: false,
      code: 'RECOVERY_BACKUP_ROOT_UNAVAILABLE',
      sanitizedReason: 'Configured backup storage identity marker is invalid or unreadable.'
    };
  }

  if (!options.dbDir) {
    return { ok: true, sanitizedReason: null };
  }

  const localBinding = readBackupTargetBinding(options.dbDir);
  if (localBinding.status === 'invalid') {
    return {
      ok: false,
      code: 'RECOVERY_BACKUP_ROOT_UNAVAILABLE',
      sanitizedReason: 'Local backup target binding metadata is invalid.'
    };
  }

  if (localBinding.status === 'absent') {
    return { ok: true, sanitizedReason: null };
  }

  const currentKey = computeCanonicalRootKey(resolvedRoot);
  if (localBinding.value.canonicalRootKey !== currentKey) {
    // User explicitly configured a different BACKUP_ROOT path; allow initializing/re-binding it.
    return { ok: true, sanitizedReason: null };
  }

  // Same configured BACKUP_ROOT path as a previously initialized target: require exact medium marker!
  if (markerOnMedium.status !== 'valid' || markerOnMedium.value.backupRootId !== localBinding.value.backupRootId) {
    return {
      ok: false,
      code: 'RECOVERY_BACKUP_ROOT_UNAVAILABLE',
      sanitizedReason: 'Configured backup storage medium is unmounted or does not match the bound backup target.'
    };
  }

  return { ok: true, sanitizedReason: null };
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    return;
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}

/**
 * Persists backup-medium identity marker (on BACKUP_ROOT) and local target binding (in DB_DIR,
 * without touching gallery.sqlite bytes) after a successful recovery point publication.
 */
export function recordBackupTargetBindingBestEffort(backupRoot: string, sourceDbPath: string): void {
  try {
    const resolvedRoot = path.resolve(backupRoot);
    const dbDir = path.dirname(path.resolve(sourceDbPath));
    const existingMarker = readBackupRootIdentityMarker(resolvedRoot);
    const createdAt = existingMarker.status === 'valid' ? existingMarker.value.createdAt : new Date().toISOString();
    const backupRootId = existingMarker.status === 'valid' ? existingMarker.value.backupRootId : crypto.randomUUID();

    if (existingMarker.status === 'absent') {
      const marker: BackupRootIdentityMarker = {
        version: 1,
        backupRootId,
        createdAt
      };
      writeJsonAtomic(path.join(resolvedRoot, BACKUP_ROOT_IDENTITY_FILENAME), marker);
    }

    const binding: BackupTargetBinding = {
      version: 1,
      backupRootId,
      canonicalRootKey: computeCanonicalRootKey(resolvedRoot),
      createdAt
    };
    writeJsonAtomic(path.join(dbDir, BACKUP_TARGET_BINDING_FILENAME), binding);
  } catch {
    // Recording target binding must never invalidate an already-published recovery point.
  }
}
