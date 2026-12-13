import * as childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import type { DatabaseSync } from 'node:sqlite';

export const DEFAULT_PROCESS_START_TOLERANCE_MS = 5_000;
export const DEFAULT_LOCK_STALE_AFTER_MS = 30 * 60_000;
export const REVIEW_SESSION_OWNER_SETTING_PREFIX = 'local-review-web.owner.v1:';

const POSITIVE_PROBE_CACHE_TTL_MS = 10_000;
const NEGATIVE_PROBE_CACHE_TTL_MS = 2_000;
const PROBE_CACHE_MAX_ENTRIES = 128;
const POSIX_PROBE_TIMEOUT_MS = 3_000;
const WINDOWS_PROBE_TIMEOUT_MS = 5_000;
const CONSECUTIVE_TIMEOUT_BREAKER_THRESHOLD = 2;
const TIMEOUT_BREAKER_COOLDOWN_MS = 15_000;
const OWNER_TOKEN_IDENTITY_MARKER = '|pidv1:';

export interface ProbeProcessStartTimeOptions {
  platform?: NodeJS.Platform;
  spawnSync?: typeof childProcess.spawnSync;
  timeoutMs?: number;
  nowMs?: number;
  timeoutBreakerCooldownMs?: number;
}

interface ProbeOutcome {
  value: number | null;
  cacheable: boolean;
  timedOut?: boolean;
}

export interface ProcessIdentity {
  pid: number;
  processStartTimeMs: number | null;
  hostname: string;
  acquiredAt: string;
  heartbeatAt: string;
}

export interface LockOwnerDescriptor {
  pid: number | null | undefined;
  processStartTimeMs?: number | null;
  hostname?: string | null;
  acquiredAt?: string | null;
  heartbeatAt?: string | null;
}

export type PidExistenceState = 'alive' | 'dead' | 'eperm';

export type LockOwnerLivenessReason =
  | 'alive'
  | 'dead'
  | 'stale_pid_reused'
  | 'stale_expired'
  | 'unknown_permission'
  | 'unknown_probe';

export interface LockOwnerLivenessResult {
  alive: boolean;
  reason: LockOwnerLivenessReason;
}

export interface IsLockOwnerAliveOptions {
  staleAfterMs?: number;
  toleranceMs?: number;
  nowMs?: number;
  probeStartTime?: (pid: number) => number | null;
  checkPidExists?: (pid: number) => PidExistenceState;
  currentPid?: number;
  currentStartTimeMs?: number | null;
  currentHostname?: string;
}

const CURRENT_PROCESS_START_TIME_MS = Math.round(Date.now() - process.uptime() * 1000);
const probeCache = new Map<number, { value: number | null; expiresAt: number }>();
let consecutiveSpawnTimeouts = 0;
let spawnTimeoutBreakerUntilMs = 0;
let cachedLinuxBootTimeMs: number | null | undefined;

export function getCurrentProcessStartTimeMs(): number {
  return CURRENT_PROCESS_START_TIME_MS;
}

export function getCurrentProcessIdentity(now = new Date()): ProcessIdentity {
  const timestamp = now.toISOString();
  return {
    pid: process.pid,
    processStartTimeMs: CURRENT_PROCESS_START_TIME_MS,
    hostname: os.hostname(),
    acquiredAt: timestamp,
    heartbeatAt: timestamp
  };
}

export function clearProcessStartTimeCache(): void {
  probeCache.clear();
  consecutiveSpawnTimeouts = 0;
  spawnTimeoutBreakerUntilMs = 0;
}

function readLinuxBootTimeMs(): number | null {
  if (cachedLinuxBootTimeMs !== undefined) return cachedLinuxBootTimeMs;
  try {
    const stat = fs.readFileSync('/proc/stat', 'utf8');
    const match = /^btime\s+(\d+)/m.exec(stat);
    cachedLinuxBootTimeMs = match ? Number(match[1]) * 1000 : null;
  } catch {
    cachedLinuxBootTimeMs = null;
  }
  return cachedLinuxBootTimeMs;
}

function probeLinuxProcessStartTimeMs(pid: number): ProbeOutcome {
  const bootTimeMs = readLinuxBootTimeMs();
  if (bootTimeMs === null) return { value: null, cacheable: false };
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = raw.lastIndexOf(')');
    if (closeParen < 0) return { value: null, cacheable: true };
    // Fields after ") " start at index 0 = field 3 (state), so field 22 (starttime) is index 19.
    const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
    const startTicks = Number(fields[19]);
    if (!Number.isFinite(startTicks) || startTicks < 0) return { value: null, cacheable: true };
    // Linux USER_HZ is 100 on x86_64/arm64 standard kernels.
    return { value: Math.round(bootTimeMs + (startTicks / 100) * 1000), cacheable: true };
  } catch {
    return { value: null, cacheable: true };
  }
}

function isTimeoutSpawnError(error: Error | undefined): boolean {
  return Boolean(error && (error as NodeJS.ErrnoException).code === 'ETIMEDOUT');
}

function probeWindowsProcessStartTimeMs(
  pid: number,
  options: ProbeProcessStartTimeOptions = {}
): ProbeOutcome {
  try {
    const runSpawnSync = options.spawnSync ?? childProcess.spawnSync;
    if (typeof runSpawnSync !== 'function') return { value: null, cacheable: false };
    // Use .NET BCL System.Diagnostics.Process directly instead of Get-Process so PowerShell
    // skips importing Microsoft.PowerShell.Management under parallel Windows CPU load.
    // Keep a single bounded synchronous attempt (<= 5s) so live HTTP lock checks never chain
    // multi-attempt stalls on the Node.js event loop.
    const script =
      `try { $p = [System.Diagnostics.Process]::GetProcessById(${pid}); ` +
      `try { [Int64]($p.StartTime.ToFileTimeUtc() / 10000) - 11644473600000 } finally { $p.Dispose() } } catch { }`;
    const result = runSpawnSync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      {
        windowsHide: true,
        timeout: options.timeoutMs ?? WINDOWS_PROBE_TIMEOUT_MS,
        encoding: 'utf8',
        maxBuffer: 64 * 1024,
        stdio: ['ignore', 'pipe', 'ignore']
      }
    );
    if (result.error) {
      return { value: null, cacheable: false, timedOut: isTimeoutSpawnError(result.error) };
    }
    if (result.signal || result.status !== 0) {
      return { value: null, cacheable: false };
    }
    const parsed = Number((result.stdout ?? '').trim());
    return {
      value: Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null,
      cacheable: true
    };
  } catch {
    return { value: null, cacheable: false };
  }
}

function probePosixProcessStartTimeMs(
  pid: number,
  options: ProbeProcessStartTimeOptions = {}
): ProbeOutcome {
  try {
    const runSpawnSync = options.spawnSync ?? childProcess.spawnSync;
    if (typeof runSpawnSync !== 'function') return { value: null, cacheable: false };
    const result = runSpawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      windowsHide: true,
      timeout: options.timeoutMs ?? POSIX_PROBE_TIMEOUT_MS,
      encoding: 'utf8',
      maxBuffer: 16 * 1024,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    if (result.error) {
      return { value: null, cacheable: false, timedOut: isTimeoutSpawnError(result.error) };
    }
    if (result.signal || result.status !== 0) {
      return { value: null, cacheable: false };
    }
    const parsed = Date.parse((result.stdout ?? '').trim());
    return {
      value: Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null,
      cacheable: true
    };
  } catch {
    return { value: null, cacheable: false };
  }
}

export function probeProcessStartTimeMs(
  pid: number,
  options: ProbeProcessStartTimeOptions = {}
): number | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (pid === process.pid) return CURRENT_PROCESS_START_TIME_MS;

  const now = options.nowMs ?? Date.now();
  const cached = probeCache.get(pid);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  const platform = options.platform ?? process.platform;
  if (platform !== 'linux' && now < spawnTimeoutBreakerUntilMs) {
    return null;
  }

  let outcome: ProbeOutcome;
  if (platform === 'linux') {
    outcome = probeLinuxProcessStartTimeMs(pid);
  } else if (platform === 'win32') {
    outcome = probeWindowsProcessStartTimeMs(pid, options);
  } else {
    outcome = probePosixProcessStartTimeMs(pid, options);
  }

  if (platform !== 'linux') {
    if (outcome.timedOut) {
      consecutiveSpawnTimeouts += 1;
      if (consecutiveSpawnTimeouts >= CONSECUTIVE_TIMEOUT_BREAKER_THRESHOLD) {
        const cooldownMs = options.timeoutBreakerCooldownMs ?? TIMEOUT_BREAKER_COOLDOWN_MS;
        spawnTimeoutBreakerUntilMs = now + cooldownMs;
        consecutiveSpawnTimeouts = 0;
      }
    } else if (outcome.cacheable) {
      consecutiveSpawnTimeouts = 0;
      spawnTimeoutBreakerUntilMs = 0;
    }
  }

  if (outcome.cacheable) {
    if (probeCache.size >= PROBE_CACHE_MAX_ENTRIES) {
      const oldest = probeCache.keys().next().value;
      if (oldest !== undefined) probeCache.delete(oldest);
    }
    const ttlMs = outcome.value !== null ? POSITIVE_PROBE_CACHE_TTL_MS : NEGATIVE_PROBE_CACHE_TTL_MS;
    probeCache.set(pid, { value: outcome.value, expiresAt: now + ttlMs });
  }
  return outcome.value;
}

function defaultCheckPidExists(pid: number): PidExistenceState {
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return 'dead';
    return 'eperm';
  }
}

function parseTimestampMs(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function inspectLockOwnerLiveness(
  owner: LockOwnerDescriptor | null | undefined,
  options: IsLockOwnerAliveOptions = {}
): LockOwnerLivenessResult {
  if (!owner) return { alive: false, reason: 'dead' };

  const pid = owner.pid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
    return { alive: false, reason: 'dead' };
  }

  const staleAfterMs = options.staleAfterMs ?? DEFAULT_LOCK_STALE_AFTER_MS;
  const toleranceMs = options.toleranceMs ?? DEFAULT_PROCESS_START_TOLERANCE_MS;
  const nowMs = options.nowMs ?? Date.now();
  const currentPid = options.currentPid ?? process.pid;
  const currentStartTimeMs =
    options.currentStartTimeMs !== undefined ? options.currentStartTimeMs : CURRENT_PROCESS_START_TIME_MS;
  const currentHostname = options.currentHostname ?? os.hostname();
  const probeStartTime = options.probeStartTime ?? probeProcessStartTimeMs;
  const checkPidExists = options.checkPidExists ?? defaultCheckPidExists;

  const heartbeatMs = parseTimestampMs(owner.heartbeatAt) ?? parseTimestampMs(owner.acquiredAt);
  const expiredByHeartbeat =
    heartbeatMs !== null && Number.isFinite(staleAfterMs) && staleAfterMs > 0 && nowMs - heartbeatMs > staleAfterMs;

  const hasRecordedStartTime =
    typeof owner.processStartTimeMs === 'number' && Number.isFinite(owner.processStartTimeMs);

  // Different host: PID space is disjoint; rely on heartbeat/lease TTL.
  if (typeof owner.hostname === 'string' && owner.hostname.length > 0 && owner.hostname !== currentHostname) {
    if (heartbeatMs === null || expiredByHeartbeat) {
      return { alive: false, reason: 'stale_expired' };
    }
    return { alive: true, reason: 'alive' };
  }

  // Same PID as current process: alive if start time matches or is absent (legacy lock).
  if (pid === currentPid) {
    if (hasRecordedStartTime && currentStartTimeMs !== null) {
      if (Math.abs(owner.processStartTimeMs! - currentStartTimeMs) > toleranceMs) {
        return { alive: false, reason: 'stale_pid_reused' };
      }
    }
    return { alive: true, reason: 'alive' };
  }

  // Same host, different PID: check existence first.
  const existence = checkPidExists(pid);
  if (existence === 'dead') {
    return { alive: false, reason: 'dead' };
  }

  // If the lock recorded processStartTimeMs, verify the running PID matches it.
  if (hasRecordedStartTime) {
    const observedStartTime = probeStartTime(pid);
    if (observedStartTime !== null && Number.isFinite(observedStartTime)) {
      if (Math.abs(owner.processStartTimeMs! - observedStartTime) > toleranceMs) {
        return { alive: false, reason: 'stale_pid_reused' };
      }
      return { alive: true, reason: 'alive' };
    }
    // Start time could not be probed (e.g. elevated process, timeout under cold-boot load, or tool unavailable):
    // fall back to heartbeat TTL when configured, otherwise distinguish unknown_permission vs unknown_probe.
    if (expiredByHeartbeat) {
      return { alive: false, reason: 'stale_expired' };
    }
    if (existence === 'eperm') {
      return { alive: true, reason: 'unknown_permission' };
    }
    return { alive: true, reason: 'unknown_probe' };
  } else if (expiredByHeartbeat) {
    return { alive: false, reason: 'stale_expired' };
  }

  if (existence === 'eperm') {
    return { alive: true, reason: 'unknown_permission' };
  }
  return { alive: true, reason: 'alive' };
}

export function isLockOwnerAlive(
  owner: LockOwnerDescriptor | null | undefined,
  options: IsLockOwnerAliveOptions = {}
): boolean {
  return inspectLockOwnerLiveness(owner, options).alive;
}

/**
 * Encodes process identity into an opaque owner_token string so existing SQLite
 * tables with (owner_pid, owner_token) gain PID-reuse protection without DDL changes.
 */
export function formatOwnerTokenWithIdentity(
  baseToken: string,
  identity: ProcessIdentity = getCurrentProcessIdentity()
): string {
  const startPart =
    typeof identity.processStartTimeMs === 'number' && Number.isFinite(identity.processStartTimeMs)
      ? String(Math.round(identity.processStartTimeMs))
      : '';
  return `${baseToken}${OWNER_TOKEN_IDENTITY_MARKER}${startPart}:${encodeURIComponent(identity.hostname)}`;
}

export function parseOwnerTokenIdentity(token: string | null | undefined): {
  processStartTimeMs?: number | null;
  hostname?: string | null;
} {
  if (typeof token !== 'string') return {};
  const markerIndex = token.indexOf(OWNER_TOKEN_IDENTITY_MARKER);
  if (markerIndex < 0) return {};
  const payload = token.slice(markerIndex + OWNER_TOKEN_IDENTITY_MARKER.length);
  const separator = payload.indexOf(':');
  if (separator < 0) return {};
  const rawStart = payload.slice(0, separator);
  const rawHost = payload.slice(separator + 1);
  const parsedStart = rawStart ? Number(rawStart) : null;
  let hostname: string | null = null;
  if (rawHost) {
    try {
      hostname = decodeURIComponent(rawHost);
    } catch {
      hostname = rawHost;
    }
  }
  return {
    processStartTimeMs: parsedStart !== null && Number.isFinite(parsedStart) ? parsedStart : null,
    hostname
  };
}

/**
 * Sidecar process-identity storage in app_settings for local_review_web_sessions
 * (which only stores owner_pid + updated_at and must not undergo DDL changes).
 */
export function writeReviewSessionOwnerIdentity(
  db: DatabaseSync,
  sessionId: string,
  identity: ProcessIdentity = getCurrentProcessIdentity()
): void {
  try {
    db.prepare(
      'INSERT INTO app_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
    ).run(`${REVIEW_SESSION_OWNER_SETTING_PREFIX}${sessionId}`, JSON.stringify(identity));
  } catch {
    // Graceful fallback if app_settings is unavailable or read-only.
  }
}

export function readReviewSessionOwnerIdentity(
  db: DatabaseSync,
  sessionId: string
): Partial<ProcessIdentity> | null {
  try {
    const row = db
      .prepare('SELECT value FROM app_settings WHERE key=?')
      .get(`${REVIEW_SESSION_OWNER_SETTING_PREFIX}${sessionId}`) as { value: string } | undefined;
    if (!row?.value) return null;
    const parsed = JSON.parse(row.value) as Partial<ProcessIdentity>;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function clearReviewSessionOwnerIdentity(db: DatabaseSync, sessionId: string): void {
  try {
    db.prepare('DELETE FROM app_settings WHERE key=?').run(
      `${REVIEW_SESSION_OWNER_SETTING_PREFIX}${sessionId}`
    );
  } catch {
    // Graceful fallback if app_settings is unavailable or read-only.
  }
}
