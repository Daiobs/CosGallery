import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  assertNoSymlinkOrJunction,
  DatabaseOpenGuardError,
  resolveNearestRealPath
} from '../db/database-open-guard.js';
import {
  clearProcessStartTimeCache,
  getCurrentProcessIdentity,
  inspectLockOwnerLiveness,
  type IsLockOwnerAliveOptions,
  type LockOwnerDescriptor,
  type ProcessIdentity
} from '../utils/process-identity.js';

export const SERVER_INSTANCE_LOCK_ROLE = 'server' as const;
export const SERVER_INSTANCE_LOCK_VERSION = 1 as const;
export const DEFAULT_SERVER_LOCK_DIR_NAME = '.cosgallery-server-owner.lock';
export const DEFAULT_SERVER_LOCK_HEARTBEAT_INTERVAL_MS = 30_000;
export const DEFAULT_SERVER_LOCK_RACE_RETRY_WINDOW_MS = 500;
export const DEFAULT_SERVER_LOCK_RACE_POLL_INTERVAL_MS = 25;

const OWNER_FILENAME = 'owner.json';
const REAPER_DIR_NAME = '.reaper';
const MAX_ACQUIRE_ATTEMPTS = 4;
const RENAME_RETRY_DELAYS_MS = [25, 50, 100, 150, 200, 250] as const;
const PRIOR_BOOT_MARGIN_MS = 60_000;
const UNKNOWN_PROBE_RETRY_DELAY_MS = 150;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export type ServerInstanceLockErrorCode =
  | 'SERVER_DB_OWNERSHIP_CONFLICT'
  | 'SERVER_DB_OWNERSHIP_UNKNOWN'
  | 'SERVER_DB_OWNERSHIP_UNSAFE_PATH'
  | 'SERVER_DB_OWNERSHIP_IO_ERROR';

export interface ServerInstanceLockOwner extends LockOwnerDescriptor {
  version: 1;
  role: 'server';
  token: string;
  pid: number;
  processStartTimeMs: number;
  hostname: string;
  databasePathHash: string;
  host?: string;
  port?: number;
  nodeEnv?: string;
  acquiredAt: string;
  heartbeatAt: string;
}

interface ReaperOwnerDescriptor extends LockOwnerDescriptor {
  version: 1;
  token: string;
  pid: number;
  processStartTimeMs: number;
  hostname: string;
  acquiredAt: string;
  heartbeatAt: string;
}

export class ServerInstanceLockError extends Error {
  constructor(
    readonly code: ServerInstanceLockErrorCode,
    message: string,
    readonly owner: Partial<ServerInstanceLockOwner> | null = null
  ) {
    super(message.startsWith(`${code}:`) ? message : `${code}: ${message}`);
    this.name = 'ServerInstanceLockError';
  }
}

export interface ServerInstanceLockPaths {
  canonicalDatabasePath: string;
  dbDir: string;
  lockDir: string;
  ownerFilePath: string;
  databasePathHash: string;
}

export interface ServerLockLivenessOptions extends Omit<IsLockOwnerAliveOptions, 'staleAfterMs'> {
  /** Override host OS boot epoch timestamp (ms) for deterministic prior-boot liveness testing. */
  bootTimeMs?: number;
}

export interface AcquireServerInstanceLockOptions {
  databasePath: string;
  host?: string;
  port?: number;
  nodeEnv?: string;
  heartbeatIntervalMs?: number;
  raceRetryWindowMs?: number;
  racePollIntervalMs?: number;
  livenessOptions?: ServerLockLivenessOptions;
  identity?: ProcessIdentity;
}

export interface ServerInstanceLockHandle {
  readonly lockDir: string | null;
  readonly ownerFilePath: string | null;
  readonly owner: ServerInstanceLockOwner | null;
  readonly skipped: boolean;
  isReleased(): boolean;
  stopHeartbeat(): void;
  release(): boolean;
}

export interface ServerInstanceLockInspection {
  exists: boolean;
  lockDir: string;
  ownerFilePath: string;
  databasePathHash: string;
  owner: ServerInstanceLockOwner | null;
  state: 'unlocked' | 'alive' | 'provably_dead' | 'unknown' | 'unsafe_path';
  reason: string;
}

function getErrnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null | undefined)?.code;
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function isNonPersistentDatabasePath(databasePath: string | null | undefined): boolean {
  if (typeof databasePath !== 'string') {
    return true;
  }
  const trimmed = databasePath.trim();
  return trimmed.length === 0 || trimmed === ':memory:';
}

function createNoopLockHandle(): ServerInstanceLockHandle {
  return {
    lockDir: null,
    ownerFilePath: null,
    owner: null,
    skipped: true,
    isReleased: () => true,
    stopHeartbeat: () => {},
    release: () => false
  };
}

export function resolveServerInstanceLockPaths(databasePath: string): ServerInstanceLockPaths {
  const canonicalDatabasePath = path.normalize(resolveNearestRealPath(path.resolve(databasePath)));
  const foldedForHash =
    process.platform === 'win32' ? canonicalDatabasePath.toLowerCase() : canonicalDatabasePath;
  const databasePathHash = createHash('sha256').update(foldedForHash).digest('hex');
  const dbDir = path.dirname(canonicalDatabasePath);
  const baseName = path.basename(canonicalDatabasePath);
  const lockDirName =
    baseName.toLowerCase() === 'gallery.sqlite'
      ? DEFAULT_SERVER_LOCK_DIR_NAME
      : `.cosgallery-server-owner-${databasePathHash.slice(0, 12)}.lock`;
  const lockDir = path.join(dbDir, lockDirName);
  const ownerFilePath = path.join(lockDir, OWNER_FILENAME);

  return {
    canonicalDatabasePath,
    dbDir,
    lockDir,
    ownerFilePath,
    databasePathHash
  };
}

function parseServerInstanceLockOwner(rawText: string): ServerInstanceLockOwner | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const candidate = parsed as Record<string, unknown>;
  if (candidate.version !== SERVER_INSTANCE_LOCK_VERSION) {
    return null;
  }
  if (candidate.role !== SERVER_INSTANCE_LOCK_ROLE) {
    return null;
  }
  if (typeof candidate.token !== 'string' || candidate.token.trim().length === 0) {
    return null;
  }
  if (typeof candidate.pid !== 'number' || !Number.isSafeInteger(candidate.pid) || candidate.pid <= 0) {
    return null;
  }
  if (
    typeof candidate.processStartTimeMs !== 'number' ||
    !Number.isFinite(candidate.processStartTimeMs) ||
    candidate.processStartTimeMs <= 0
  ) {
    return null;
  }
  if (typeof candidate.hostname !== 'string' || candidate.hostname.trim().length === 0) {
    return null;
  }
  if (typeof candidate.databasePathHash !== 'string' || !SHA256_HEX_RE.test(candidate.databasePathHash)) {
    return null;
  }
  if (typeof candidate.acquiredAt !== 'string' || !Number.isFinite(Date.parse(candidate.acquiredAt))) {
    return null;
  }
  if (typeof candidate.heartbeatAt !== 'string' || !Number.isFinite(Date.parse(candidate.heartbeatAt))) {
    return null;
  }

  return {
    version: SERVER_INSTANCE_LOCK_VERSION,
    role: SERVER_INSTANCE_LOCK_ROLE,
    token: candidate.token,
    pid: candidate.pid,
    processStartTimeMs: candidate.processStartTimeMs,
    hostname: candidate.hostname,
    databasePathHash: candidate.databasePathHash,
    ...(typeof candidate.host === 'string' && candidate.host.length > 0 ? { host: candidate.host } : {}),
    ...(typeof candidate.port === 'number' && Number.isSafeInteger(candidate.port) && candidate.port > 0
      ? { port: candidate.port }
      : {}),
    ...(typeof candidate.nodeEnv === 'string' && candidate.nodeEnv.length > 0 ? { nodeEnv: candidate.nodeEnv } : {}),
    acquiredAt: candidate.acquiredAt,
    heartbeatAt: candidate.heartbeatAt
  };
}

function parseReaperOwner(rawText: string): ReaperOwnerDescriptor | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const candidate = parsed as Record<string, unknown>;
  if (candidate.version !== 1) {
    return null;
  }
  if (typeof candidate.token !== 'string' || candidate.token.trim().length === 0) {
    return null;
  }
  if (typeof candidate.pid !== 'number' || !Number.isSafeInteger(candidate.pid) || candidate.pid <= 0) {
    return null;
  }
  if (
    typeof candidate.processStartTimeMs !== 'number' ||
    !Number.isFinite(candidate.processStartTimeMs) ||
    candidate.processStartTimeMs <= 0
  ) {
    return null;
  }
  if (typeof candidate.hostname !== 'string' || candidate.hostname.trim().length === 0) {
    return null;
  }
  if (typeof candidate.acquiredAt !== 'string' || typeof candidate.heartbeatAt !== 'string') {
    return null;
  }

  return {
    version: 1,
    token: candidate.token,
    pid: candidate.pid,
    processStartTimeMs: candidate.processStartTimeMs,
    hostname: candidate.hostname,
    acquiredAt: candidate.acquiredAt,
    heartbeatAt: candidate.heartbeatAt
  };
}

function evaluateDescriptorLiveness(
  owner: LockOwnerDescriptor & {
    hostname: string;
    processStartTimeMs: number;
    pid: number;
    acquiredAt?: string | null;
    heartbeatAt?: string | null;
  },
  livenessOptions: ServerLockLivenessOptions = {}
): { state: 'provably_dead' | 'alive' | 'unknown'; reason: string } {
  const currentHostname = livenessOptions.currentHostname ?? os.hostname();
  if (owner.hostname !== currentHostname) {
    return { state: 'unknown', reason: 'different_host' };
  }

  // Cross-reboot provably-dead detection: if BOTH the recorded process start time and
  // latest recorded heartbeat precede this OS boot (with 60s clock-skew margin), the
  // previous server instance cannot have survived the reboot even if its PID was later
  // reassigned to an elevated/system service (e.g. Windows svchost.exe / System PID 4).
  const nowMs = livenessOptions.nowMs ?? Date.now();
  const bootTimeMs =
    livenessOptions.bootTimeMs !== undefined ? livenessOptions.bootTimeMs : nowMs - os.uptime() * 1000;
  const heartbeatMs = typeof owner.heartbeatAt === 'string' ? Date.parse(owner.heartbeatAt) : Number.NaN;
  const acquiredMs = typeof owner.acquiredAt === 'string' ? Date.parse(owner.acquiredAt) : Number.NaN;
  const latestActivityMs = Number.isFinite(heartbeatMs) ? heartbeatMs : acquiredMs;
  if (
    Number.isFinite(bootTimeMs) &&
    bootTimeMs > 0 &&
    owner.processStartTimeMs < bootTimeMs - PRIOR_BOOT_MARGIN_MS &&
    Number.isFinite(latestActivityMs) &&
    latestActivityMs < bootTimeMs - PRIOR_BOOT_MARGIN_MS
  ) {
    return { state: 'provably_dead', reason: 'prior_boot' };
  }

  const liveness = inspectLockOwnerLiveness(owner, {
    ...livenessOptions,
    currentHostname,
    // Never treat an existing or unprobeable PID as stale solely from heartbeat age.
    staleAfterMs: 0
  });

  if (liveness.reason === 'dead' || liveness.reason === 'stale_pid_reused') {
    return { state: 'provably_dead', reason: liveness.reason };
  }
  if (liveness.reason === 'unknown_permission' || liveness.reason === 'unknown_probe') {
    return { state: 'unknown', reason: liveness.reason };
  }
  return { state: 'alive', reason: liveness.reason };
}

function writeJsonFileAtomically(directory: string, targetPath: string, tempPrefix: string, payload: unknown): void {
  const tempPath = path.join(directory, `${tempPrefix}.${randomUUID().slice(0, 8)}`);
  const serialized = JSON.stringify(payload, null, 2);
  fs.writeFileSync(tempPath, serialized, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  try {
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw error;
  }
}

function assertRawDatabasePathAncestorsSafe(rawDatabasePath: string): void {
  const resolvedRawDbPath = path.resolve(rawDatabasePath);
  const rawDbDir = path.dirname(resolvedRawDbPath);
  try {
    assertNoSymlinkOrJunction(rawDbDir, 'Database directory');
    assertNoSymlinkOrJunction(resolvedRawDbPath, 'Database file path');
  } catch (error) {
    if (error instanceof DatabaseOpenGuardError && error.code === 'DATABASE_UNSAFE_SYMLINK') {
      throw new ServerInstanceLockError(
        'SERVER_DB_OWNERSHIP_UNSAFE_PATH',
        'Configured persistent database directory or path traverses a symlink or NTFS junction. Refusing startup.'
      );
    }
    throw new ServerInstanceLockError(
      'SERVER_DB_OWNERSHIP_IO_ERROR',
      'Configured persistent database directory could not be verified before acquiring server ownership lock.'
    );
  }
}

function assertSafeLockAncestors(dbDir: string, lockDir: string, dbHashPrefix: string): void {
  try {
    assertNoSymlinkOrJunction(dbDir, 'Database directory');
    assertNoSymlinkOrJunction(lockDir, 'Server ownership lock path');
  } catch (error) {
    if (error instanceof DatabaseOpenGuardError && error.code === 'DATABASE_UNSAFE_SYMLINK') {
      throw new ServerInstanceLockError(
        'SERVER_DB_OWNERSHIP_UNSAFE_PATH',
        `Server ownership lock path for persistent database (db=${dbHashPrefix}) contains a symlink or NTFS junction. Refusing startup.`
      );
    }
    throw new ServerInstanceLockError(
      'SERVER_DB_OWNERSHIP_IO_ERROR',
      `Server ownership lock directory could not be verified for persistent database (db=${dbHashPrefix}).`
    );
  }

  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(dbDir);
  } catch (error) {
    const code = getErrnoCode(error) ?? 'IO_ERROR';
    throw new ServerInstanceLockError(
      'SERVER_DB_OWNERSHIP_IO_ERROR',
      `Database directory is unreachable when acquiring server ownership lock (db=${dbHashPrefix}, code=${code}).`
    );
  }

  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new ServerInstanceLockError(
      'SERVER_DB_OWNERSHIP_UNSAFE_PATH',
      `Database directory is not a regular directory when acquiring server ownership lock (db=${dbHashPrefix}).`
    );
  }
}

type ReadLockObservation =
  | { kind: 'absent' }
  | { kind: 'unsafe_path'; detail: string }
  | { kind: 'valid'; stat: fs.BigIntStats; rawText: string; owner: ServerInstanceLockOwner }
  | { kind: 'unreadable_or_invalid'; stat: fs.BigIntStats; detail: string };

function readLockObservationOnce(lockDir: string, ownerFilePath: string): ReadLockObservation {
  let dirStat: fs.BigIntStats;
  try {
    dirStat = fs.lstatSync(lockDir, { bigint: true });
  } catch (error) {
    if (getErrnoCode(error) === 'ENOENT') {
      return { kind: 'absent' };
    }
    return {
      kind: 'unsafe_path',
      detail: `stat failed (${getErrnoCode(error) ?? 'IO_ERROR'})`
    };
  }

  if (dirStat.isSymbolicLink()) {
    return { kind: 'unsafe_path', detail: 'lock entry is a symlink or junction' };
  }
  if (!dirStat.isDirectory()) {
    return { kind: 'unsafe_path', detail: 'lock entry is not a directory' };
  }

  let ownerStat: fs.BigIntStats;
  try {
    ownerStat = fs.lstatSync(ownerFilePath, { bigint: true });
  } catch (error) {
    const code = getErrnoCode(error);
    return {
      kind: 'unreadable_or_invalid',
      stat: dirStat,
      detail: code === 'ENOENT' ? 'owner metadata file is missing' : `owner metadata stat failed (${code ?? 'IO_ERROR'})`
    };
  }

  if (ownerStat.isSymbolicLink() || !ownerStat.isFile()) {
    return { kind: 'unsafe_path', detail: 'owner metadata entry is not a regular file' };
  }

  let rawText: string;
  try {
    rawText = fs.readFileSync(ownerFilePath, 'utf8');
  } catch (error) {
    return {
      kind: 'unreadable_or_invalid',
      stat: dirStat,
      detail: `owner metadata could not be read (${getErrnoCode(error) ?? 'IO_ERROR'})`
    };
  }

  const parsed = parseServerInstanceLockOwner(rawText);
  if (!parsed) {
    return {
      kind: 'unreadable_or_invalid',
      stat: dirStat,
      detail: 'owner metadata is corrupt or missing required liveness identity'
    };
  }

  return {
    kind: 'valid',
    stat: dirStat,
    rawText,
    owner: parsed
  };
}

async function observeExistingLockWithRaceRetry(
  lockDir: string,
  ownerFilePath: string,
  retryWindowMs: number,
  pollIntervalMs: number
): Promise<ReadLockObservation> {
  const normalizedWindowMs = Math.max(0, Math.floor(retryWindowMs));
  const normalizedPollMs = Math.max(5, Math.floor(pollIntervalMs));
  const deadline = Date.now() + normalizedWindowMs;

  let observation = readLockObservationOnce(lockDir, ownerFilePath);
  while (observation.kind === 'unreadable_or_invalid' && Date.now() < deadline) {
    await sleepMs(Math.min(normalizedPollMs, Math.max(1, deadline - Date.now())));
    observation = readLockObservationOnce(lockDir, ownerFilePath);
  }
  return observation;
}

function cleanupOwnReaperDir(reaperDir: string, reaperOwnerPath: string, reaperToken: string): void {
  try {
    const stat = fs.lstatSync(reaperDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return;
    }
    const raw = fs.readFileSync(reaperOwnerPath, 'utf8');
    const parsed = parseReaperOwner(raw);
    if (!parsed || parsed.token !== reaperToken) {
      return;
    }
    fs.unlinkSync(reaperOwnerPath);
    for (const entry of fs.readdirSync(reaperDir)) {
      if (entry.startsWith(`.reaper.tmp.${reaperToken}.`)) {
        try {
          fs.unlinkSync(path.join(reaperDir, entry));
        } catch {
          // Best-effort cleanup.
        }
      }
    }
    fs.rmdirSync(reaperDir);
  } catch {
    // Lock directory may already have been renamed away or replaced.
  }
}

function tryCleanupDeadReaperDir(
  reaperDir: string,
  reaperOwnerPath: string,
  livenessOptions: ServerLockLivenessOptions
): 'cleaned' | 'alive' | 'unknown' | 'absent' {
  let reaperStat: fs.BigIntStats;
  try {
    reaperStat = fs.lstatSync(reaperDir, { bigint: true });
  } catch (error) {
    if (getErrnoCode(error) === 'ENOENT') {
      return 'absent';
    }
    return 'unknown';
  }
  if (reaperStat.isSymbolicLink() || !reaperStat.isDirectory()) {
    return 'unknown';
  }

  let rawText: string;
  try {
    const ownerStat = fs.lstatSync(reaperOwnerPath);
    if (ownerStat.isSymbolicLink() || !ownerStat.isFile()) {
      return 'unknown';
    }
    rawText = fs.readFileSync(reaperOwnerPath, 'utf8');
  } catch {
    return 'unknown';
  }

  const parsed = parseReaperOwner(rawText);
  if (!parsed) {
    return 'unknown';
  }

  const verdict = evaluateDescriptorLiveness(parsed, livenessOptions);
  if (verdict.state === 'alive') {
    return 'alive';
  }
  if (verdict.state !== 'provably_dead') {
    return 'unknown';
  }

  try {
    fs.unlinkSync(reaperOwnerPath);
    for (const entry of fs.readdirSync(reaperDir)) {
      if (entry.startsWith('.reaper.tmp.')) {
        try {
          fs.unlinkSync(path.join(reaperDir, entry));
        } catch {
          // Best-effort cleanup.
        }
      }
    }
    fs.rmdirSync(reaperDir);
    return 'cleaned';
  } catch {
    return 'unknown';
  }
}

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      // Fallback bounded busy wait if SharedArrayBuffer is unavailable.
    }
  }
}

function renameSyncWithWindowsTransientRetry(sourcePath: string, targetPath: string): void {
  let lastError: unknown;
  const maxAttempts = RENAME_RETRY_DELAYS_MS.length + 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      fs.renameSync(sourcePath, targetPath);
      return;
    } catch (error) {
      lastError = error;
      const code = getErrnoCode(error);
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < RENAME_RETRY_DELAYS_MS.length) {
        sleepSyncMs(RENAME_RETRY_DELAYS_MS[attempt]!);
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

async function renameWithWindowsTransientRetry(sourcePath: string, targetPath: string): Promise<void> {
  let lastError: unknown;
  const maxAttempts = RENAME_RETRY_DELAYS_MS.length + 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      fs.renameSync(sourcePath, targetPath);
      return;
    } catch (error) {
      lastError = error;
      const code = getErrnoCode(error);
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < RENAME_RETRY_DELAYS_MS.length) {
        await sleepMs(RENAME_RETRY_DELAYS_MS[attempt]!);
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

async function reclaimStaleLockDir(
  paths: ServerInstanceLockPaths,
  observedStat: fs.BigIntStats,
  priorText: string,
  identity: ProcessIdentity,
  livenessOptions: ServerLockLivenessOptions,
  raceRetryWindowMs: number,
  racePollIntervalMs: number
): Promise<'reclaimed' | 'retry'> {
  const dbHashPrefix = paths.databasePathHash.slice(0, 12);
  const reaperDir = path.join(paths.lockDir, REAPER_DIR_NAME);
  const reaperOwnerPath = path.join(reaperDir, OWNER_FILENAME);

  let reaperAcquired = false;
  for (let reaperAttempt = 0; reaperAttempt < 2; reaperAttempt++) {
    try {
      fs.mkdirSync(reaperDir);
      reaperAcquired = true;
      break;
    } catch (error) {
      const code = getErrnoCode(error);
      if (code === 'ENOENT') {
        // Stale lock directory already disappeared or was renamed away by another server.
        return 'retry';
      }
      if (code !== 'EEXIST') {
        throw new ServerInstanceLockError(
          'SERVER_DB_OWNERSHIP_IO_ERROR',
          `Failed to arbitrate stale server ownership lock reclaim (db=${dbHashPrefix}, code=${code ?? 'IO_ERROR'}).`
        );
      }

      // Another process may be mid-reclaim right now; wait briefly to let it finish.
      const waitDeadline = Date.now() + Math.min(200, Math.max(25, raceRetryWindowMs));
      while (Date.now() < waitDeadline) {
        await sleepMs(Math.min(Math.max(5, racePollIntervalMs), Math.max(1, waitDeadline - Date.now())));
        const current = readLockObservationOnce(paths.lockDir, paths.ownerFilePath);
        if (
          current.kind === 'absent' ||
          (current.kind === 'valid' &&
            (current.stat.dev !== observedStat.dev ||
              current.stat.ino !== observedStat.ino ||
              current.rawText !== priorText))
        ) {
          return 'retry';
        }
      }

      // Still the exact same stale lock directory — check whether the prior reaper crashed.
      const reaperCleanup = tryCleanupDeadReaperDir(reaperDir, reaperOwnerPath, livenessOptions);
      if (reaperCleanup === 'cleaned' || reaperCleanup === 'absent') {
        continue;
      }
      if (reaperCleanup === 'alive') {
        throw new ServerInstanceLockError(
          'SERVER_DB_OWNERSHIP_CONFLICT',
          `Another CosGallery server instance is actively reclaiming ownership of persistent database (db=${dbHashPrefix}).`
        );
      }
      throw new ServerInstanceLockError(
        'SERVER_DB_OWNERSHIP_UNKNOWN',
        `Stale server ownership lock (${path.basename(paths.lockDir)}) has an unverified reclaim marker for persistent database (db=${dbHashPrefix}); refusing takeover.`
      );
    }
  }

  if (!reaperAcquired) {
    return 'retry';
  }

  const reaperToken = randomUUID();
  const reaperOwner: ReaperOwnerDescriptor = {
    version: 1,
    token: reaperToken,
    pid: identity.pid,
    processStartTimeMs: identity.processStartTimeMs ?? Math.round(Date.now() - process.uptime() * 1000),
    hostname: identity.hostname,
    acquiredAt: identity.acquiredAt,
    heartbeatAt: identity.heartbeatAt
  };

  let movedAside = false;
  try {
    writeJsonFileAtomically(reaperDir, reaperOwnerPath, `.reaper.tmp.${reaperToken}`, reaperOwner);

    // Re-verify the lock directory identity and owner payload right before renaming.
    const current = readLockObservationOnce(paths.lockDir, paths.ownerFilePath);
    if (
      current.kind !== 'valid' ||
      current.stat.dev !== observedStat.dev ||
      current.stat.ino !== observedStat.ino ||
      current.rawText !== priorText
    ) {
      return 'retry';
    }

    const reclaimedDir = path.join(paths.dbDir, `.cosgallery-server-owner.reclaimed-${randomUUID()}`);
    await renameWithWindowsTransientRetry(paths.lockDir, reclaimedDir);
    movedAside = true;

    try {
      fs.rmSync(reclaimedDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of renamed stale directory.
    }
    return 'reclaimed';
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === 'ENOENT') {
      return 'retry';
    }
    throw new ServerInstanceLockError(
      'SERVER_DB_OWNERSHIP_CONFLICT',
      `Could not atomically reclaim stale server ownership lock for persistent database (db=${dbHashPrefix}, code=${code ?? 'IO_ERROR'}).`
    );
  } finally {
    if (!movedAside) {
      cleanupOwnReaperDir(reaperDir, reaperOwnerPath, reaperToken);
    }
  }
}

export function inspectServerInstanceLock(
  databasePath: string,
  livenessOptions: ServerLockLivenessOptions = {}
): ServerInstanceLockInspection {
  try {
    assertRawDatabasePathAncestorsSafe(databasePath);
  } catch (error) {
    const paths = resolveServerInstanceLockPaths(databasePath);
    return {
      exists: true,
      lockDir: paths.lockDir,
      ownerFilePath: paths.ownerFilePath,
      databasePathHash: paths.databasePathHash,
      owner: null,
      state: 'unsafe_path',
      reason: error instanceof Error ? error.message : 'database path contains symlink or junction'
    };
  }
  const paths = resolveServerInstanceLockPaths(databasePath);
  const observation = readLockObservationOnce(paths.lockDir, paths.ownerFilePath);

  if (observation.kind === 'absent') {
    return {
      exists: false,
      lockDir: paths.lockDir,
      ownerFilePath: paths.ownerFilePath,
      databasePathHash: paths.databasePathHash,
      owner: null,
      state: 'unlocked',
      reason: 'unlocked'
    };
  }

  if (observation.kind === 'unsafe_path') {
    return {
      exists: true,
      lockDir: paths.lockDir,
      ownerFilePath: paths.ownerFilePath,
      databasePathHash: paths.databasePathHash,
      owner: null,
      state: 'unsafe_path',
      reason: observation.detail
    };
  }

  if (observation.kind === 'unreadable_or_invalid') {
    return {
      exists: true,
      lockDir: paths.lockDir,
      ownerFilePath: paths.ownerFilePath,
      databasePathHash: paths.databasePathHash,
      owner: null,
      state: 'unknown',
      reason: observation.detail
    };
  }

  const verdict = evaluateDescriptorLiveness(observation.owner, livenessOptions);
  return {
    exists: true,
    lockDir: paths.lockDir,
    ownerFilePath: paths.ownerFilePath,
    databasePathHash: paths.databasePathHash,
    owner: observation.owner,
    state: verdict.state,
    reason: verdict.reason
  };
}

/**
 * Acquires an exclusive, per-persistent-database server ownership lock BEFORE any
 * destructive startup recovery runs.
 *
 * Invariants:
 * - Keyed to the canonical persistent database path (NOT SERVER_PORT).
 * - Skipped for non-persistent `:memory:` databases.
 * - Fails closed (`SERVER_DB_OWNERSHIP_CONFLICT`) when another live server owns the DB.
 * - Fails closed (`SERVER_DB_OWNERSHIP_UNKNOWN`) when lock metadata is corrupt, missing
 *   required liveness identity, belongs to another host, or cannot be proven dead.
 * - Atomically reclaims stale locks ONLY when the previous owner is provably dead
 *   (`ESRCH` or provable PID reuse via process start-time mismatch).
 */
export async function acquireServerInstanceLock(
  options: AcquireServerInstanceLockOptions
): Promise<ServerInstanceLockHandle> {
  if (isNonPersistentDatabasePath(options.databasePath)) {
    return createNoopLockHandle();
  }

  // Verify the raw configured DB directory & path BEFORE resolveNearestRealPath dereferences any symlink/junction.
  assertRawDatabasePathAncestorsSafe(options.databasePath);

  const paths = resolveServerInstanceLockPaths(options.databasePath);
  const dbHashPrefix = paths.databasePathHash.slice(0, 12);
  const lockDirBaseName = path.basename(paths.lockDir);
  assertSafeLockAncestors(paths.dbDir, paths.lockDir, dbHashPrefix);

  const livenessOptions = options.livenessOptions ?? {};
  const raceRetryWindowMs = options.raceRetryWindowMs ?? DEFAULT_SERVER_LOCK_RACE_RETRY_WINDOW_MS;
  const racePollIntervalMs = options.racePollIntervalMs ?? DEFAULT_SERVER_LOCK_RACE_POLL_INTERVAL_MS;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_SERVER_LOCK_HEARTBEAT_INTERVAL_MS;
  const identity = options.identity ?? getCurrentProcessIdentity();

  const processStartTimeMs =
    typeof identity.processStartTimeMs === 'number' &&
    Number.isFinite(identity.processStartTimeMs) &&
    identity.processStartTimeMs > 0
      ? Math.round(identity.processStartTimeMs)
      : Math.round(Date.now() - process.uptime() * 1000);

  const owner: ServerInstanceLockOwner = {
    version: SERVER_INSTANCE_LOCK_VERSION,
    role: SERVER_INSTANCE_LOCK_ROLE,
    token: randomUUID(),
    pid: identity.pid,
    processStartTimeMs,
    hostname: identity.hostname,
    databasePathHash: paths.databasePathHash,
    ...(typeof options.host === 'string' && options.host.length > 0 ? { host: options.host } : {}),
    ...(typeof options.port === 'number' && Number.isSafeInteger(options.port) && options.port > 0
      ? { port: options.port }
      : {}),
    ...(typeof options.nodeEnv === 'string' && options.nodeEnv.length > 0 ? { nodeEnv: options.nodeEnv } : {}),
    acquiredAt: identity.acquiredAt,
    heartbeatAt: identity.heartbeatAt
  };

  let createdLockDir = false;
  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt++) {
    assertSafeLockAncestors(paths.dbDir, paths.lockDir, dbHashPrefix);

    try {
      fs.mkdirSync(paths.lockDir);
      createdLockDir = true;
      break;
    } catch (error) {
      const code = getErrnoCode(error);
      if (code !== 'EEXIST') {
        throw new ServerInstanceLockError(
          'SERVER_DB_OWNERSHIP_IO_ERROR',
          `Failed to create server ownership lock directory for persistent database (db=${dbHashPrefix}, code=${code ?? 'IO_ERROR'}).`
        );
      }

      const observation = await observeExistingLockWithRaceRetry(
        paths.lockDir,
        paths.ownerFilePath,
        raceRetryWindowMs,
        racePollIntervalMs
      );

      if (observation.kind === 'absent') {
        continue;
      }

      if (observation.kind === 'unsafe_path') {
        throw new ServerInstanceLockError(
          'SERVER_DB_OWNERSHIP_UNSAFE_PATH',
          `Existing server ownership lock path is unsafe for persistent database (db=${dbHashPrefix}, detail=${observation.detail}). Refusing startup.`
        );
      }

      if (observation.kind === 'unreadable_or_invalid') {
        throw new ServerInstanceLockError(
          'SERVER_DB_OWNERSHIP_UNKNOWN',
          `Existing server ownership lock (${lockDirBaseName}) for persistent database (db=${dbHashPrefix}) cannot be verified (${observation.detail}). Refusing automatic takeover to protect active tasks.`
        );
      }

      let verdict = evaluateDescriptorLiveness(observation.owner, livenessOptions);
      if (verdict.state === 'unknown' && verdict.reason === 'unknown_probe') {
        // Bounded single retry for transient cold-boot process start-time probe timeouts.
        clearProcessStartTimeCache();
        await sleepMs(UNKNOWN_PROBE_RETRY_DELAY_MS);
        verdict = evaluateDescriptorLiveness(observation.owner, livenessOptions);
      }
      if (verdict.state === 'alive') {
        const portLabel = observation.owner.port ? `, port=${observation.owner.port}` : '';
        throw new ServerInstanceLockError(
          'SERVER_DB_OWNERSHIP_CONFLICT',
          `Another CosGallery server instance (pid=${observation.owner.pid}${portLabel}) already owns this persistent database (db=${dbHashPrefix}). Stop the running server first before starting another instance.`,
          observation.owner
        );
      }

      if (verdict.state === 'unknown') {
        throw new ServerInstanceLockError(
          'SERVER_DB_OWNERSHIP_UNKNOWN',
          `Existing server ownership lock (${lockDirBaseName}, pid=${observation.owner.pid}, db=${dbHashPrefix}) cannot be proven dead (reason=${verdict.reason}). Refusing automatic takeover to protect active tasks.`,
          observation.owner
        );
      }

      // Owner is provably dead (ESRCH or provable PID reuse via process start-time mismatch).
      await reclaimStaleLockDir(
        paths,
        observation.stat,
        observation.rawText,
        identity,
        livenessOptions,
        raceRetryWindowMs,
        racePollIntervalMs
      );
    }
  }

  if (!createdLockDir) {
    throw new ServerInstanceLockError(
      'SERVER_DB_OWNERSHIP_CONFLICT',
      `Could not acquire exclusive server ownership lock for persistent database (db=${dbHashPrefix}) due to concurrent server startup contention.`
    );
  }

  try {
    writeJsonFileAtomically(paths.lockDir, paths.ownerFilePath, `.owner.tmp.${owner.token}`, owner);
  } catch (error) {
    try {
      fs.rmdirSync(paths.lockDir);
    } catch {
      // Best-effort rollback of empty lock directory.
    }
    const code = getErrnoCode(error) ?? 'IO_ERROR';
    throw new ServerInstanceLockError(
      'SERVER_DB_OWNERSHIP_IO_ERROR',
      `Failed to write server ownership lock metadata for persistent database (db=${dbHashPrefix}, code=${code}).`
    );
  }

  let released = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  const stopHeartbeat = (): void => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  if (Number.isFinite(heartbeatIntervalMs) && heartbeatIntervalMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (released) {
        stopHeartbeat();
        return;
      }
      try {
        const currentRaw = fs.readFileSync(paths.ownerFilePath, 'utf8');
        const current = parseServerInstanceLockOwner(currentRaw);
        if (!current || current.token !== owner.token) {
          stopHeartbeat();
          return;
        }
        const refreshed: ServerInstanceLockOwner = {
          ...owner,
          heartbeatAt: new Date().toISOString()
        };
        writeJsonFileAtomically(paths.lockDir, paths.ownerFilePath, `.owner.tmp.${owner.token}`, refreshed);
        owner.heartbeatAt = refreshed.heartbeatAt;
      } catch {
        // Best-effort heartbeat; transient Windows file-sharing errors must not crash the server.
      }
    }, Math.max(50, Math.floor(heartbeatIntervalMs)));
    heartbeatTimer.unref?.();
  }

  const release = (): boolean => {
    if (released) {
      return false;
    }
    released = true;
    stopHeartbeat();

    try {
      const verifyStillOwned = (expectedDev?: bigint, expectedIno?: bigint): { dev: bigint; ino: bigint } | null => {
        const stat = fs.lstatSync(paths.lockDir, { bigint: true });
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          return null;
        }
        if (expectedDev !== undefined && expectedIno !== undefined && (stat.dev !== expectedDev || stat.ino !== expectedIno)) {
          return null;
        }
        const currentRaw = fs.readFileSync(paths.ownerFilePath, 'utf8');
        const current = parseServerInstanceLockOwner(currentRaw);
        if (!current || current.token !== owner.token) {
          return null;
        }
        return { dev: stat.dev, ino: stat.ino };
      };
      const initialIdentity = verifyStillOwned();
      if (!initialIdentity) {
        return false;
      }
      // Atomically move the lock directory aside BEFORE unlinking owner.json so a Windows
      // Defender/Indexer handle, EBUSY/EPERM, or mid-release termination can never leave an
      // empty .cosgallery-server-owner.lock/ directory that bricks subsequent startups with
      // SERVER_DB_OWNERSHIP_UNKNOWN. Re-verify dir identity and owner.token before every retry
      // so we can never rename a replacement instance's lock directory.
      const releasingDir = path.join(
        paths.dbDir,
        `.cosgallery-server-owner.releasing-${process.pid}-${randomUUID()}`
      );
      const retryDelays = RENAME_RETRY_DELAYS_MS;
      let renamed = false;
      for (let attempt = 0; ; attempt += 1) {
        if (attempt > 0 && !verifyStillOwned(initialIdentity.dev, initialIdentity.ino)) {
          return false;
        }
        try {
          fs.renameSync(paths.lockDir, releasingDir);
          renamed = true;
          break;
        } catch (error) {
          const code = getErrnoCode(error);
          if ((code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || attempt >= retryDelays.length) {
            throw error;
          }
          sleepSyncMs(retryDelays[attempt]!);
        }
      }
      if (!renamed) {
        return false;
      }
      try {
        fs.rmSync(releasingDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of renamed release directory; the active lock path is already free.
      }
      return true;
    } catch {
      return false;
    }
  };

  return {
    lockDir: paths.lockDir,
    ownerFilePath: paths.ownerFilePath,
    owner,
    skipped: false,
    isReleased: () => released,
    stopHeartbeat,
    release
  };
}
