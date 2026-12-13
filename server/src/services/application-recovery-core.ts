import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { isLockOwnerAlive, type LockOwnerDescriptor } from '../utils/process-identity.js';
import { killProcessTree } from '../utils/run-process.js';

const MAX_RECOVERY_WORKER_STDOUT_BYTES = 4 * 1024 * 1024;

export type RecoveryReason = 'manual' | 'daily' | 'pre-migration' | 'pre-rebuild' | 'maintenance';
export interface ApplicationRecoveryConfig {
  backupRoot: string;
  sourceDbPath: string;
  instanceId: string;
  codeVersion: string;
  configFiles: Array<{ path: string; label: string; required?: boolean }>;
  privateRoot?: string;
  requiredPrivateFiles?: string[];
  forbiddenRoots: string[];
  configurationGaps?: string[];
  automatic?: { enabled: boolean; intervalHours?: number; retainDaily?: number; retainWeekly?: number };
  /** Require BACKUP_ROOT to reside on a distinct mounted filesystem on POSIX hosts (W6-21-03). */
  requireDistinctMount?: boolean;
  /** Bounded backup/validation execution; integration leaves the 15 minute default. */
  timeoutMs?: number;
}
export interface RecoveryStorageSummary {
  volumeCount: number;
  volumes: Array<{
    id: number;
    slug: string;
    driverKind: string;
    isPrimary: boolean;
    volumeUuid: string;
  }>;
}

export interface RecoveryPoint {
  format: 'cosgallery-application-recovery-v1';
  id: string;
  status: 'success';
  reason: RecoveryReason;
  startedAt: string;
  completedAt: string;
  instanceId: string;
  codeVersion: string;
  schemaVersions: string[];
  files: Array<{ name: string; bytes: number; sha256: string }>;
  configuration: { complete: boolean; gaps: string[] };
  validation: { integrity: 'ok'; foreignKeys: 0; tables: number };
  timings: { backupMs: number; validationMs: number; totalMs: number };
  bytes: number;
  storageSummary?: RecoveryStorageSummary;
  sourceFingerprint?: string;
}
export interface RecoveryFailure { at: string; code: string; message: string }
export interface RecoveryActive { id: string; startedAt: string; reason: RecoveryReason }
export class RecoveryPointError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}
const format = 'cosgallery-application-recovery-v1';

interface RecoveryQueueEntry {
  active: RecoveryActive;
}

interface RootRecoveryQueue {
  tail: Promise<void>;
  entries: RecoveryQueueEntry[];
  coalescePromises: Map<string, Promise<RecoveryPoint>>;
}

const rootQueues = new Map<string, RootRecoveryQueue>();
const localFailures = new Map<string, RecoveryFailure>();
const pendingCreates = new Set<Promise<unknown>>();

function normalizeRecoveryPathKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  let canonical = resolved;
  try {
    let cursor = resolved;
    const suffix: string[] = [];
    while (!fs.existsSync(cursor)) {
      suffix.unshift(path.basename(cursor));
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    if (fs.existsSync(cursor)) {
      canonical = path.join(fs.realpathSync(cursor), ...suffix);
    }
  } catch {
    canonical = resolved;
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

export function computeRecoverySourceFingerprint(config: ApplicationRecoveryConfig): string {
  const payload = {
    sourceDbPath: normalizeRecoveryPathKey(config.sourceDbPath),
    privateRoot: config.privateRoot ? normalizeRecoveryPathKey(config.privateRoot) : null,
    configFiles: config.configFiles
      .map((file) => ({
        label: file.label,
        path: normalizeRecoveryPathKey(file.path)
      }))
      .sort((a, b) => a.label.localeCompare(b.label) || a.path.localeCompare(b.path))
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function isCoalescableReason(reason: RecoveryReason): boolean {
  return reason === 'daily' || reason === 'manual' || reason === 'maintenance';
}

function computeCoalesceKey(config: ApplicationRecoveryConfig, reason: RecoveryReason): string | null {
  if (!isCoalescableReason(reason)) {
    return null;
  }
  const payload = {
    backupRoot: normalizeRecoveryPathKey(config.backupRoot),
    instanceId: config.instanceId,
    reason,
    sourceFingerprint: computeRecoverySourceFingerprint(config),
    configFilesRequired: config.configFiles
      .map((file) => ({
        label: file.label,
        path: normalizeRecoveryPathKey(file.path),
        required: Boolean(file.required)
      }))
      .sort((a, b) => a.label.localeCompare(b.label) || a.path.localeCompare(b.path)),
    requiredPrivateFiles: [...(config.requiredPrivateFiles ?? [])].sort(),
    forbiddenRoots: [...new Set(config.forbiddenRoots.map(normalizeRecoveryPathKey))].sort(),
    configurationGaps: [...(config.configurationGaps ?? [])].sort(),
    codeVersion: config.codeVersion,
    requireDistinctMount: Boolean(config.requireDistinctMount),
    automatic: config.automatic
      ? {
          enabled: Boolean(config.automatic.enabled),
          intervalHours: config.automatic.intervalHours ?? 24,
          retainDaily: config.automatic.retainDaily ?? 7,
          retainWeekly: config.automatic.retainWeekly ?? 4
        }
      : null,
    timeoutMs: config.timeoutMs ?? null
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export async function waitForRecoveryCreates(): Promise<void> {
  while (pendingCreates.size > 0) {
    await Promise.allSettled([...pendingCreates]);
  }
}
export function readRecoveryJson(filename: string): unknown {
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('Invalid recovery metadata');
  return JSON.parse(fs.readFileSync(filename, 'utf8'));
}
function isRecoveryPoint(value: unknown, id: string): value is RecoveryPoint {
  const object = (input: unknown): input is Record<string, unknown> => input !== null && typeof input === 'object' && !Array.isArray(input);
  const finiteNonnegative = (input: unknown): input is number => typeof input === 'number' && Number.isFinite(input) && input >= 0;
  const nonemptyString = (input: unknown): input is string => typeof input === 'string' && input.length > 0;
  const stringList = (input: unknown): input is string[] => Array.isArray(input) && input.every(item => typeof item === 'string');
  const timestamp = (input: unknown): input is string => typeof input === 'string' && Number.isFinite(Date.parse(input)) && new Date(input).toISOString() === input;
  if (!object(value) || value.format !== format || value.status !== 'success' || value.id !== id
    || typeof value.reason !== 'string' || !['manual', 'daily', 'pre-migration', 'pre-rebuild', 'maintenance'].includes(value.reason)
    || !timestamp(value.startedAt) || !timestamp(value.completedAt)
    || !nonemptyString(value.instanceId) || !nonemptyString(value.codeVersion)
    || !stringList(value.schemaVersions) || !finiteNonnegative(value.bytes) || !Number.isSafeInteger(value.bytes)) return false;
  if (!Array.isArray(value.files) || !value.files.length || !value.files.every(file => object(file)
    && nonemptyString(file.name) && !/[\\\u0000:]/.test(file.name) && !file.name.startsWith('/') && !file.name.split('/').includes('..')
    && finiteNonnegative(file.bytes) && Number.isSafeInteger(file.bytes)
    && typeof file.sha256 === 'string' && /^[0-9a-f]{64}$/.test(file.sha256))) return false;
  if (!value.files.some(file => file.name === 'gallery.sqlite') || new Set(value.files.map(file => file.name)).size !== value.files.length) return false;
  if (value.storageSummary !== undefined) {
    if (
      !object(value.storageSummary) ||
      !finiteNonnegative(value.storageSummary.volumeCount) ||
      !Number.isSafeInteger(value.storageSummary.volumeCount) ||
      !Array.isArray(value.storageSummary.volumes) ||
      !value.storageSummary.volumes.every(
        (vol) =>
          object(vol) &&
          finiteNonnegative(vol.id) &&
          Number.isSafeInteger(vol.id) &&
          nonemptyString(vol.slug) &&
          nonemptyString(vol.driverKind) &&
          typeof vol.isPrimary === 'boolean' &&
          nonemptyString(vol.volumeUuid)
      )
    ) {
      return false;
    }
  }
  if (
    value.sourceFingerprint !== undefined &&
    (typeof value.sourceFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(value.sourceFingerprint))
  ) {
    return false;
  }
  return object(value.configuration) && typeof value.configuration.complete === 'boolean' && stringList(value.configuration.gaps)
    && object(value.validation) && value.validation.integrity === 'ok' && value.validation.foreignKeys === 0
    && finiteNonnegative(value.validation.tables) && Number.isSafeInteger(value.validation.tables) && value.validation.tables > 0
    && object(value.timings) && finiteNonnegative(value.timings.backupMs) && finiteNonnegative(value.timings.validationMs) && finiteNonnegative(value.timings.totalMs);
}
export function readRecoveryPoints(root: string): RecoveryPoint[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^point-[a-zA-Z0-9-]+$/.test(entry.name))
    .flatMap(entry => {
      try {
        const point = readRecoveryJson(path.join(root, entry.name, 'metadata.json'));
        const database = fs.lstatSync(path.join(root, entry.name, 'gallery.sqlite'));
        return isRecoveryPoint(point, entry.name) && database.isFile() && !database.isSymbolicLink() ? [point] : [];
      } catch { return []; }
    }).sort((a, b) => b.completedAt.localeCompare(a.completedAt));
}
function workerArgs() {
  const js = fileURLToPath(new URL('./application-recovery-worker.js', import.meta.url));
  return fs.existsSync(js) ? [js] : ['--import', 'tsx', fileURLToPath(new URL('./application-recovery-worker.ts', import.meta.url))];
}
function parseWorkerResult(output: string): RecoveryPoint {
  let result: { point?: RecoveryPoint; error?: { code: string; message: string } };
  try { result = JSON.parse(output.trim()); } catch { throw new RecoveryPointError('RECOVERY_WORKER_FAILED', '恢复点后台进程未正常完成；已有成功恢复点保持。'); }
  if (result.error) throw new RecoveryPointError(result.error.code, result.error.message);
  if (!result.point) throw new RecoveryPointError('RECOVERY_WORKER_FAILED', '恢复点后台进程未正常完成；已有成功恢复点保持。');
  return result.point;
}
function spawnRecoveryWorker(config: ApplicationRecoveryConfig, reason: RecoveryReason): Promise<RecoveryPoint> {
  return new Promise<RecoveryPoint>((resolve, reject) => {
    const child = spawn(process.execPath, workerArgs(), {
      detached: process.platform === 'win32' ? false : true,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const decoder = new StringDecoder('utf8');
    let output = '';
    let outputBytes = 0;
    let outputTruncated = false;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const pid = child.pid;
      const killPromise = pid ? killProcessTree(pid).catch(() => undefined) : Promise.resolve();
      void killPromise.finally(async () => {
        try { child.kill('SIGKILL'); } catch { /* Already exited. */ }
        // Wait boundedly for the killed worker process to exit/reap before releasing the queue tail
        // so the next queued recovery request (e.g. pre-rebuild) does not race on `.recovery-lock`.
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise<void>((resolveExit) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(reapTimer);
              child.off('exit', finish);
              child.off('close', finish);
              resolveExit();
            };
            const reapTimer = setTimeout(finish, 2_000);
            reapTimer.unref?.();
            child.once('exit', finish);
            child.once('close', finish);
          });
        }
        child.stdout.destroy();
        child.stderr.destroy();
        reject(new RecoveryPointError('RECOVERY_TIMEOUT', '恢复点生成超时，未完成产物不会发布。'));
      });
    }, config.timeoutMs ?? 15 * 60_000);
    timer.unref?.();
    child.stdout.on('data', (rawChunk: Buffer | string) => {
      if (outputTruncated) return;
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, 'utf8');
      if (outputBytes + chunk.length <= MAX_RECOVERY_WORKER_STDOUT_BYTES) {
        outputBytes += chunk.length;
        output += decoder.write(chunk);
      } else {
        const remaining = Math.max(0, MAX_RECOVERY_WORKER_STDOUT_BYTES - outputBytes);
        if (remaining > 0) {
          outputBytes += remaining;
          output += decoder.write(chunk.subarray(0, remaining));
        }
        outputTruncated = true;
      }
    });
    // Never forward worker stderr: SQLite or filesystem messages can contain private paths.
    child.stderr.resume();
    child.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new RecoveryPointError('RECOVERY_WORKER_FAILED', '无法启动恢复点后台进程。'));
    });
    child.on('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      output += decoder.end();
      try { resolve(parseWorkerResult(output)); } catch (error) { reject(error); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ config, reason }));
  });
}

export class ApplicationRecoveryService {
  constructor(readonly config: ApplicationRecoveryConfig) {}
  getStatus() {
    const points = readRecoveryPoints(this.config.backupRoot);
    const rootKey = normalizeRecoveryPathKey(this.config.backupRoot);
    let active: RecoveryActive | null = rootQueues.get(rootKey)?.entries[0]?.active ?? null;
    let lastFailure: RecoveryFailure | null = localFailures.get(rootKey) ?? null;
    try {
      const owner = readRecoveryJson(path.join(this.config.backupRoot, '.recovery-lock', 'owner.json')) as RecoveryActive & LockOwnerDescriptor;
      const staleAfterMs = Math.max(this.config.timeoutMs ?? 15 * 60_000, 15 * 60_000);
      if (isLockOwnerAlive(owner, { staleAfterMs })) {
        active = { id: owner.id, startedAt: owner.startedAt, reason: owner.reason };
      } else if (!lastFailure && (!points[0] || owner.startedAt > points[0].completedAt)) {
        lastFailure = { at: owner.startedAt, code: 'RECOVERY_INTERRUPTED', message: '上次恢复点生成被中断；未完成目录不是成功恢复点。' };
      }
    } catch { /* No active worker. */ }
    try { const failure = readRecoveryJson(path.join(this.config.backupRoot, 'last-failure.json')) as RecoveryFailure; if (typeof failure.at === 'string' && typeof failure.code === 'string' && typeof failure.message === 'string' && (!lastFailure || failure.at > lastFailure.at)) lastFailure = failure; } catch { /* No recorded failure. */ }
    return { backupRoot: this.config.backupRoot, automatic: { enabled: false, intervalHours: 24, retainDaily: 7, retainWeekly: 4, ...this.config.automatic }, active, latestSuccess: points[0] ?? null, points, lastFailure };
  }
  create(reason: RecoveryReason): Promise<RecoveryPoint> {
    const rootKey = normalizeRecoveryPathKey(this.config.backupRoot);
    const coalesceKey = computeCoalesceKey(this.config, reason);
    let queue = rootQueues.get(rootKey);
    if (queue && coalesceKey) {
      const pending = queue.coalescePromises.get(coalesceKey);
      if (pending) return pending;
    }
    if (!queue) {
      queue = {
        tail: Promise.resolve(),
        entries: [],
        coalescePromises: new Map()
      };
      rootQueues.set(rootKey, queue);
    }

    const activeQueue = queue;
    const entry: RecoveryQueueEntry = {
      active: { id: 'starting', startedAt: new Date().toISOString(), reason }
    };
    const isImmediatelyRunning = activeQueue.entries.length === 0;
    activeQueue.entries.push(entry);

    const previousTail = activeQueue.tail;
    let releaseTail!: () => void;
    activeQueue.tail = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });

    const configSnapshot: ApplicationRecoveryConfig = {
      ...this.config,
      configFiles: this.config.configFiles.map((file) => ({ ...file })),
      requiredPrivateFiles: this.config.requiredPrivateFiles ? [...this.config.requiredPrivateFiles] : undefined,
      forbiddenRoots: [...this.config.forbiddenRoots],
      configurationGaps: this.config.configurationGaps ? [...this.config.configurationGaps] : undefined,
      automatic: this.config.automatic ? { ...this.config.automatic } : undefined
    };

    const execute = async (): Promise<RecoveryPoint> => {
      if (!isImmediatelyRunning) {
        await previousTail;
        entry.active = { id: 'starting', startedAt: new Date().toISOString(), reason };
      }
      try {
        const point = await spawnRecoveryWorker(configSnapshot, reason);
        localFailures.delete(rootKey);
        return point;
      } catch (error) {
        localFailures.set(rootKey, {
          at: new Date().toISOString(),
          code: error instanceof RecoveryPointError ? error.code : 'RECOVERY_FAILED',
          message:
            error instanceof RecoveryPointError
              ? error.message
              : '恢复点生成失败，已有成功恢复点保持。'
        });
        throw error;
      } finally {
        const index = activeQueue.entries.indexOf(entry);
        if (index >= 0) {
          activeQueue.entries.splice(index, 1);
        }
        if (coalesceKey && activeQueue.coalescePromises.get(coalesceKey) === promise) {
          activeQueue.coalescePromises.delete(coalesceKey);
        }
        pendingCreates.delete(promise);
        if (
          activeQueue.entries.length === 0 &&
          activeQueue.coalescePromises.size === 0 &&
          rootQueues.get(rootKey) === activeQueue
        ) {
          rootQueues.delete(rootKey);
        }
        releaseTail();
      }
    };

    const promise = execute();
    pendingCreates.add(promise);
    if (coalesceKey) {
      activeQueue.coalescePromises.set(coalesceKey, promise);
    }
    return promise;
  }
  createSync(reason: RecoveryReason): RecoveryPoint {
    const result = spawnSync(process.execPath, workerArgs(), { windowsHide: true, input: JSON.stringify({ config: this.config, reason }), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: this.config.timeoutMs ?? 15 * 60_000 });
    if (result.error && (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') throw new RecoveryPointError('RECOVERY_TIMEOUT', '恢复点生成超时，未完成产物不会发布。');
    return parseWorkerResult(result.stdout ?? '');
  }
}
