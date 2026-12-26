import { createHash } from 'node:crypto';
import fsSync, { createReadStream, type BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

import { appConfig } from '../../config/env.js';
import { UPSTREAM_UNPACK_SETTINGS_SETTING_KEY } from '../../constants/app-setting-keys.js';
import { databaseManager, runInWriteTransaction } from '../../db/database.js';
import { tableExists, tableHasColumn } from '../../db/schema-compat.js';
import { listRegisteredUpstreamAdapters } from './upstream-adapters.js';
import { chunkArray, SQLITE_IN_CHUNK_SIZE } from '../../db/sql-chunk-utils.js';
import {
  computeCanonicalRootKey,
  PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER,
  PRIMARY_VOLUME_ID,
  resolveVolumeIdByRootPath
} from '../../db/storage-volume-bootstrap.js';
import {
  ArchiveSafetyError,
  assertArchiveListingSafe,
  DEFAULT_ARCHIVE_SAFETY_LIMITS,
  detectArchiveMagicFile,
  sanitizeSecrets,
  type ArchiveSafetyLimits,
  type DetectedArchiveMagicFormat
} from '../../utils/archive-safety.js';
import { normalizeCreatorIdentity } from '../../utils/creator-identity.js';
import {
  assertPathInsideCanonicalLocalIngestRoot,
  assertPathInsideLocalIngestRoot,
  canonicalizeLocalIngestPath,
  canonicalizeLocalIngestPathSync,
  normalizeAbsoluteLocalIngestPath
} from '../../utils/local-ingest-paths.js';
import { sanitizeHostPathsInMessage } from '../../utils/path-sanitization.js';
import {
  ProcessAbortedError,
  ProcessOutputLimitError,
  ProcessTimeoutError,
  SEVEN_ZIP_LIST_MAX_STDOUT_BYTES,
  type ProcessRunResult
} from '../../utils/run-process.js';
import { trustedSevenZip, type SevenZipRunOptions } from '../../utils/trusted-seven-zip.js';
import { diskSpaceGuard, InsufficientDiskSpaceError, type DiskSpaceGuard } from '../disk-space-guard.js';
import { resolveBatchConfirmedPlanJson } from '../local-admission-later-completion.js';
import { log } from '../log-service.js';
import { recycleBinAdapter, type RecycleBinAdapter } from '../recycle-bin-adapter.js';
import { ServiceShuttingDownError, shutdownCoordinator } from '../shutdown-coordinator.js';
import {
  assertValidStorageTopology,
  buildAppStorageTopologySnapshot,
  StorageTopologyError,
  validateStorageTopology,
  validateStorageTopologyV2,
  type StorageTopologyVolumeInput
} from '../storage-topology-validator.js';
import { UpstreamPasswordVault } from './upstream-password-vault.js';
import { invalidateUpstreamRadarCache } from './upstream-radar-service.js';
import {
  extractBoundedStagingArchiveOrder,
  findManualUnpackBlockingStagingTask,
  hasValidStageableSourceOrder,
  loadOccupiedUnpackJobsByEntryId,
  matchBoundedStagingArchiveFilename
} from './upstream-staging-occupancy.js';
import {
  buildStagingBatchFilenameKey,
  parseSourcePrefixedCreatorDir,
  refreshUpstreamStagingBatchStatusInTx,
  sanitizeCloudSegment
} from './upstream-staging-service.js';

const LOCAL_ADMISSION_WAITING_ROOT_SETTING_KEY = 'local-admission.waiting-root.v1';
export const UPSTREAM_UNPACK_PROVENANCE_SETTING_PREFIX = 'upstream_unpack.provenance.v1:';
export const UPSTREAM_UNPACK_RUNTIME_PROOF_SETTING_PREFIX = 'upstream_unpack.runtime_proof.v1:';
const PROVENANCE_SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const EXTRACTION_TIMEOUT_MS = 30 * 60 * 1000;
const LIST_TIMEOUT_MS = 2 * 60 * 1000;
const SETTLED_ARCHIVE_RECHECK_MS = 300;
const TEMPORARY_DOWNLOAD_SUFFIXES = [
  '.crdownload',
  '.tmp',
  '.downloading',
  '.part',
  '.baiduyun.p.downloading',
  '.baiduyun.p.downloading.cfg'
];
const BAIDUYUN_TEMP_PATTERN = /(?:^|\.)baiduyun(?:\.|$)/i;
const DEFAULT_REGISTERED_SOURCES = ['ecytt', 'costuan', 'sndiary'] as const;

export const UPSTREAM_UNPACK_SAFETY_LIMITS: Readonly<ArchiveSafetyLimits> = {
  ...DEFAULT_ARCHIVE_SAFETY_LIMITS,
  maxSingleEntryBytes: 32 * 1024 * 1024 * 1024, // 32 GiB
  maxTotalUncompressedBytes: 64 * 1024 * 1024 * 1024 // 64 GiB
};

export type UpstreamUnpackJobStatus = 'queued' | 'unpacking' | 'unpacked' | 'ingested' | 'failed' | 'cancelled';
export type UpstreamUnpackCleanupStatus = 'not_ready' | 'pending' | 'recycled' | 'failed';
export type UpstreamUnpackCleanupOutcome =
  | 'not_ready'
  | 'pending'
  | 'recycled'
  | 'already_absent'
  | 'manual_acknowledged'
  | 'failed';
export type UpstreamUnpackCleanupTargetState = 'not_ready' | 'pending' | 'recycled' | 'already_absent' | 'completed' | 'failed';

export interface UpstreamUnpackCleanupTargetsView {
  sourceArchive: UpstreamUnpackCleanupTargetState;
  processingDir: UpstreamUnpackCleanupTargetState;
}

export class SafeArchiveUnpackError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 400
  ) {
    super(message);
    this.name = 'SafeArchiveUnpackError';
  }
}

export interface UpstreamUnpackSettingsView {
  unpackInboxRoot: string;
  processingRoot: string;
  waitingRoot: string;
  galleryRoot: string;
  fileStableSeconds: number;
  sevenZipPath: string;
}

export interface UpstreamUnpackPathCheck {
  path: string;
  exists: boolean;
  readable: boolean;
  writable: boolean;
  freeBytes: number | null;
  volume: string;
  error: string | null;
}

export interface UpstreamUnpackValidationView {
  valid: boolean;
  sameVolume: boolean;
  sevenZip: { valid: boolean; version: string | null; error: string | null };
  paths: Record<'unpackInboxRoot' | 'processingRoot' | 'waitingRoot', UpstreamUnpackPathCheck>;
  passwordCountsBySource: Record<string, number>;
  errors: string[];
}

export interface ScannedStagingArchiveItem {
  kind: 'staging';
  archivePath: string;
  relativePath: string;
  archiveName: string;
  size: number;
  mtimeMs: number;
  magicFormat: DetectedArchiveMagicFormat;
  batchId: string;
  source: string;
  creatorDirName: string;
  creatorId: number;
  creatorName: string;
  stagingTaskId: number;
  subscriptionId: number;
  entryId: number;
  sourceOrder: number | null;
  entryTitle: string;
  stagingStatus: string;
  alreadyProcessed: boolean;
  existingJobId: number | null;
  existingJobStatus: UpstreamUnpackJobStatus | null;
}

export interface ScannedAmbiguousTaskSummary {
  taskId: number;
  entryId: number;
  sourceOrder: number | null;
  entryTitle: string;
  stagingStatus: string;
}

export interface ScannedManualArchiveItem {
  kind: 'manual';
  archivePath: string;
  relativePath: string;
  archiveName: string;
  size: number;
  mtimeMs: number;
  magicFormat: DetectedArchiveMagicFormat;
  inferredSource: string | null;
  inferredCreatorDirName: string | null;
  inferredCreatorId: number | null;
  inferredCreatorName: string | null;
  alreadyProcessed: boolean;
  existingJobId: number | null;
  existingJobStatus: UpstreamUnpackJobStatus | null;
  ambiguousTarget?: true;
  ambiguousBatchId?: string;
  ambiguousTaskIds?: number[];
  ambiguousEntryIds?: number[];
  ambiguousTasks?: ScannedAmbiguousTaskSummary[];
  ambiguousReason?: string;
}

export interface ScannedIgnoredItem {
  relativePath: string;
  reason: 'temporary_download' | 'non_archive' | 'unreadable' | 'symlink' | 'publish_needs_review';
}

export interface UpstreamUnpackScanResult {
  unpackInboxRoot: string;
  exists: boolean;
  stagingItems: ScannedStagingArchiveItem[];
  manualItems: ScannedManualArchiveItem[];
  ignoredItems: ScannedIgnoredItem[];
}

export interface UpstreamUnpackJobView {
  id: number;
  stagingTaskId: number | null;
  subscriptionId: number | null;
  entryId: number | null;
  creatorId: number;
  creatorName?: string;
  source: string;
  sourceOrder?: number | null;
  entryTitle?: string | null;
  sourceArchivePath: string;
  sourceArchiveName: string;
  sourceArchiveSize: number;
  sourceArchiveMtime: number;
  sourceArchiveSha256: string;
  waitingParentName: string | null;
  waitingWorkDirName: string | null;
  status: UpstreamUnpackJobStatus;
  cleanupStatus: UpstreamUnpackCleanupStatus;
  cleanupOutcome: UpstreamUnpackCleanupOutcome;
  sourceArchiveRecycledByTask: boolean;
  cleanupTargets: UpstreamUnpackCleanupTargetsView;
  errorCode: string | null;
  errorDetail: string | null;
  cleanupError: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface UpstreamUnpackRecoverySummary {
  recoveredJobCount: number;
  revertedTaskCount: number;
  cleanedDirCount: number;
  recoveredJobIds: number[];
  resumedPublishedJobIds?: number[];
  needsReviewJobIds?: number[];
}

export interface UpstreamUnpackWorkdirProof {
  version: 1;
  unpackJobId: number;
  processingRoot: string;
  processingRootKey: string;
  workDirName: string;
  dirDev: string;
  dirIno: string;
  dirBirthtimeNs: string | null;
  createdAt: string;
}

export interface UpstreamUnpackPublishIntent {
  version: 1;
  unpackJobId: number;
  creatorId: number;
  targetVolumeId: number;
  waitingRoot: string;
  waitingRootKey: string;
  waitingParentName: string;
  waitingWorkDirName: string;
  sourceDirDev: string;
  sourceDirIno: string;
  sourceDirMtimeNs: string;
  fileCount: number;
  totalBytes: number;
  manifestDigest: string;
  preparedAt: string;
}

export interface UpstreamUnpackRuntimeProof {
  version: 1;
  unpackJobId: number;
  workdirProof: UpstreamUnpackWorkdirProof | null;
  publishIntent: UpstreamUnpackPublishIntent | null;
}

export interface SafeArchiveUnpackExecutionOptions {
  signal?: AbortSignal;
}

/**
 * Durable SQLite-only provenance proof captured at SafeArchiveUnpacker publish time
 * (stored in `app_settings` under `upstream_unpack.provenance.v1:<jobId>`, zero disk sidecars).
 */
export interface UpstreamUnpackWaitingProvenance {
  version: 1;
  unpackJobId: number;
  creatorId: number;
  targetVolumeId: number;
  waitingRootKey: string;
  waitingParentName: string;
  waitingWorkDirName: string;
  dirDev: string;
  dirIno: string;
  fileCount: number;
  totalBytes: number;
  manifestDigest: string;
  publishedAt: string;
  fulfilledByPlanKey?: string;
}

export interface WaitingManifestSummary {
  manifestDigest: string;
  fileCount: number;
  totalBytes: number;
}

export type WaitingProvenanceVerifyResult =
  | { ok: true }
  | { ok: false; reason: 'identity_mismatch' | 'root_mismatch' | 'manifest_mismatch' };

export function normalizeWaitingDirLookupKey(name: string): string {
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

export function computeWaitingRootKey(canonicalWaitingRoot: string): string {
  return createHash('sha256').update(computeCanonicalRootKey(canonicalWaitingRoot)).digest('hex');
}

/**
 * Deterministic relative manifest digest over a waiting directory's regular files & subdirectories.
 * Matches both `SafeArchiveUnpacker` publish-time filesystem walk and `LocalFolderAdmissionService`
 * `item.manifest` entries 1:1 with zero extra content reads or disk sidecars.
 */
export function computeWaitingManifestSummaryFromEntries(
  entries: ReadonlyArray<{
    relativePath: string;
    isDirectory?: boolean;
    kind?: string;
    size: number;
    dev: string;
    ino: string;
    mtimeNs: string;
  }>
): WaitingManifestSummary {
  const normalized = entries
    .map((entry) => {
      const relativePath = entry.relativePath.replaceAll('\\', '/');
      const isDirectory = entry.isDirectory ?? entry.kind === 'directory';
      return {
        relativePath,
        isDirectory,
        size: isDirectory ? 0 : Math.trunc(Number(entry.size)),
        dev: String(entry.dev),
        ino: String(entry.ino),
        mtimeNs: isDirectory ? '0' : String(entry.mtimeNs)
      };
    })
    .filter((entry) => entry.relativePath.length > 0)
    .sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));

  let fileCount = 0;
  let totalBytes = 0;
  const digest = createHash('sha256');
  digest.update('cosgallery-waiting-provenance-manifest-v1\n');
  for (const entry of normalized) {
    if (entry.isDirectory) {
      digest.update(`D\t${entry.relativePath}\t${entry.dev}\t${entry.ino}\n`);
    } else {
      fileCount += 1;
      totalBytes += entry.size;
      digest.update(`F\t${entry.relativePath}\t${entry.size}\t${entry.mtimeNs}\t${entry.dev}\t${entry.ino}\n`);
    }
  }
  return {
    manifestDigest: digest.digest('hex'),
    fileCount,
    totalBytes
  };
}

export async function captureWaitingDirectoryProvenance(options: {
  unpackJobId: number;
  creatorId: number;
  targetVolumeId: number;
  waitingRoot: string;
  waitingParentName: string;
  waitingWorkDirName: string;
  targetDirPath: string;
  publishedAt?: string;
}): Promise<UpstreamUnpackWaitingProvenance> {
  const canonicalWaitingRoot = await canonicalizeLocalIngestPath(options.waitingRoot);
  const canonicalTargetDir = await canonicalizeLocalIngestPath(options.targetDirPath);
  const rootStat = await fs.lstat(canonicalTargetDir, { bigint: true });
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new SafeArchiveUnpackError('等待区目标作品目录不是常规目录，无法记录解包证明。', 'UNSAFE_WAITING_PATH', 409);
  }

  const collected: Array<{
    relativePath: string;
    isDirectory: boolean;
    size: number;
    dev: string;
    ino: string;
    mtimeNs: string;
  }> = [];

  async function walk(currentDir: string): Promise<void> {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      await assertPathInsideCanonicalLocalIngestRoot(canonicalTargetDir, fullPath);
      const stat = await fs.lstat(fullPath, { bigint: true });
      if (stat.isSymbolicLink()) {
        throw new ArchiveSafetyError('UNSAFE_ARCHIVE_PATH', `Published waiting entry contains a symbolic link: ${entry.name}`, true);
      }
      if (!stat.isDirectory() && !stat.isFile()) {
        throw new ArchiveSafetyError('UNSAFE_ARCHIVE_PATH', `Published waiting entry is not a regular file or directory: ${entry.name}`, true);
      }
      const isDirectory = stat.isDirectory();
      const relativePath = path.relative(canonicalTargetDir, fullPath).split(path.sep).join('/');
      collected.push({
        relativePath,
        isDirectory,
        size: isDirectory ? 0 : Number(stat.size),
        dev: String(stat.dev),
        ino: String(stat.ino),
        mtimeNs: isDirectory ? '0' : String(stat.mtimeNs)
      });
      if (isDirectory) {
        await walk(fullPath);
      }
    }
  }

  await walk(canonicalTargetDir);
  const { manifestDigest, fileCount, totalBytes } = computeWaitingManifestSummaryFromEntries(collected);

  return {
    version: 1,
    unpackJobId: options.unpackJobId,
    creatorId: options.creatorId,
    targetVolumeId: options.targetVolumeId,
    waitingRootKey: computeWaitingRootKey(canonicalWaitingRoot),
    waitingParentName: options.waitingParentName,
    waitingWorkDirName: options.waitingWorkDirName,
    dirDev: String(rootStat.dev),
    dirIno: String(rootStat.ino),
    fileCount,
    totalBytes,
    manifestDigest,
    publishedAt: options.publishedAt ?? new Date().toISOString()
  };
}

function parseWaitingProvenanceJson(rawValue: string): UpstreamUnpackWaitingProvenance | null {
  try {
    const parsed = JSON.parse(rawValue) as Partial<UpstreamUnpackWaitingProvenance>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.version !== 1) return null;
    if (typeof parsed.unpackJobId !== 'number' || !Number.isSafeInteger(parsed.unpackJobId) || parsed.unpackJobId <= 0) return null;
    if (typeof parsed.creatorId !== 'number' || !Number.isSafeInteger(parsed.creatorId) || parsed.creatorId <= 0) return null;
    if (typeof parsed.targetVolumeId !== 'number' || !Number.isSafeInteger(parsed.targetVolumeId) || parsed.targetVolumeId <= 0) return null;
    if (typeof parsed.waitingRootKey !== 'string' || !PROVENANCE_SHA256_HEX_PATTERN.test(parsed.waitingRootKey)) return null;
    if (typeof parsed.waitingParentName !== 'string' || parsed.waitingParentName.trim().length === 0) return null;
    if (typeof parsed.waitingWorkDirName !== 'string' || parsed.waitingWorkDirName.trim().length === 0) return null;
    if (typeof parsed.dirDev !== 'string' || parsed.dirDev.length === 0) return null;
    if (typeof parsed.dirIno !== 'string' || parsed.dirIno.length === 0) return null;
    if (typeof parsed.fileCount !== 'number' || !Number.isSafeInteger(parsed.fileCount) || parsed.fileCount < 0) return null;
    if (typeof parsed.totalBytes !== 'number' || !Number.isSafeInteger(parsed.totalBytes) || parsed.totalBytes < 0) return null;
    if (typeof parsed.manifestDigest !== 'string' || !PROVENANCE_SHA256_HEX_PATTERN.test(parsed.manifestDigest)) return null;
    if (typeof parsed.publishedAt !== 'string' || parsed.publishedAt.length === 0) return null;
    if (parsed.fulfilledByPlanKey !== undefined && (typeof parsed.fulfilledByPlanKey !== 'string' || parsed.fulfilledByPlanKey.length === 0)) {
      return null;
    }
    return {
      version: 1,
      unpackJobId: parsed.unpackJobId,
      creatorId: parsed.creatorId,
      targetVolumeId: parsed.targetVolumeId,
      waitingRootKey: parsed.waitingRootKey.toLowerCase(),
      waitingParentName: parsed.waitingParentName,
      waitingWorkDirName: parsed.waitingWorkDirName,
      dirDev: parsed.dirDev,
      dirIno: parsed.dirIno,
      fileCount: parsed.fileCount,
      totalBytes: parsed.totalBytes,
      manifestDigest: parsed.manifestDigest.toLowerCase(),
      publishedAt: parsed.publishedAt,
      ...(parsed.fulfilledByPlanKey ? { fulfilledByPlanKey: parsed.fulfilledByPlanKey } : {})
    };
  } catch {
    return null;
  }
}

export function writeUpstreamUnpackProvenance(
  db: DatabaseSync,
  provenance: UpstreamUnpackWaitingProvenance
): void {
  if (!tableExists(db, 'app_settings')) return;
  db.prepare(
    'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(`${UPSTREAM_UNPACK_PROVENANCE_SETTING_PREFIX}${provenance.unpackJobId}`, JSON.stringify(provenance));
}

export function readUpstreamUnpackProvenance(
  db: DatabaseSync,
  unpackJobId: number
): UpstreamUnpackWaitingProvenance | null {
  if (!Number.isSafeInteger(unpackJobId) || unpackJobId <= 0 || !tableExists(db, 'app_settings')) {
    return null;
  }
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(`${UPSTREAM_UNPACK_PROVENANCE_SETTING_PREFIX}${unpackJobId}`) as { value?: string } | undefined;
  if (!row?.value) return null;
  const parsed = parseWaitingProvenanceJson(row.value);
  return parsed && parsed.unpackJobId === unpackJobId ? parsed : null;
}

export function batchReadUpstreamUnpackProvenance(
  db: DatabaseSync,
  unpackJobIds: readonly number[]
): Map<number, UpstreamUnpackWaitingProvenance> {
  const map = new Map<number, UpstreamUnpackWaitingProvenance>();
  const uniqueIds = [...new Set(unpackJobIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (uniqueIds.length === 0 || !tableExists(db, 'app_settings')) {
    return map;
  }
  for (const chunk of chunkArray(uniqueIds, SQLITE_IN_CHUNK_SIZE)) {
    const keys = chunk.map((id) => `${UPSTREAM_UNPACK_PROVENANCE_SETTING_PREFIX}${id}`);
    const placeholders = keys.map(() => '?').join(', ');
    const rows = db
      .prepare(`SELECT key, value FROM app_settings WHERE key IN (${placeholders})`)
      .all(...keys) as Array<{ key: string; value: string }>;
    for (const row of rows) {
      const idStr = row.key.slice(UPSTREAM_UNPACK_PROVENANCE_SETTING_PREFIX.length);
      const keyJobId = Number(idStr);
      const parsed = parseWaitingProvenanceJson(row.value);
      if (parsed && parsed.unpackJobId === keyJobId) {
        map.set(keyJobId, parsed);
      }
    }
  }
  return map;
}

export const UPSTREAM_UNPACK_PROVENANCE_MAX_RETAINED_COMPLETED = 200;
export const UPSTREAM_UNPACK_PROVENANCE_MIN_AGE_DAYS = 30;

function parseIsoTimestampMs(value: string | null | undefined): number | null {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // SQLite CURRENT_TIMESTAMP produces 'YYYY-MM-DD HH:MM:SS' (optionally fractional) in UTC; normalize to ISO-8601 UTC.
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Bounded retention pruning for completed+recycled `upstream_unpack.provenance.v1:*` records.
 * Fail-closed guarantees:
 *  - Never deletes non-terminal (`queued`/`unpacking`/`unpacked`/`failed`/`cancelled`) or unrecycled (`cleanup_status <> 'recycled'`) jobs.
 *  - Never deletes jobs whose admission item (`fulfilledByPlanKey`) is not `completed` or that are protected by any unfinished admission plan.
 *  - Always retains the newest `maxRetainedCompleted` genuinely completed+recycled records (never allowing protected/in-flight jobs to consume that budget) AND everything inside the `minAgeDays` replay window.
 */
export function pruneCompletedUpstreamUnpackProvenance(
  db: DatabaseSync,
  options: {
    maxRetainedCompleted?: number;
    minAgeDays?: number;
    nowMs?: number;
  } = {}
): number {
  if (!tableExists(db, 'app_settings') || !tableExists(db, 'upstream_unpack_jobs')) {
    return 0;
  }
  const rawMax = options.maxRetainedCompleted;
  const maxRetainedCompleted = Math.max(
    0,
    Math.trunc(typeof rawMax === 'number' && Number.isFinite(rawMax) ? rawMax : UPSTREAM_UNPACK_PROVENANCE_MAX_RETAINED_COMPLETED)
  );
  const rawMinAge = options.minAgeDays;
  const minAgeDays = Math.max(
    0,
    typeof rawMinAge === 'number' && Number.isFinite(rawMinAge) ? rawMinAge : UPSTREAM_UNPACK_PROVENANCE_MIN_AGE_DAYS
  );
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const minAgeCutoffMs = nowMs - minAgeDays * 86_400_000;

  const rows = db
    .prepare(`SELECT key, value FROM app_settings WHERE substr(key, 1, length(?)) = ?`)
    .all(UPSTREAM_UNPACK_PROVENANCE_SETTING_PREFIX, UPSTREAM_UNPACK_PROVENANCE_SETTING_PREFIX) as Array<{
    key: string;
    value: string;
  }>;
  if (rows.length <= maxRetainedCompleted) {
    return 0;
  }

  const parsedEntries: Array<{ key: string; jobId: number; provenance: UpstreamUnpackWaitingProvenance }> = [];
  for (const row of rows) {
    if (!row.key.startsWith(UPSTREAM_UNPACK_PROVENANCE_SETTING_PREFIX)) continue;
    const idStr = row.key.slice(UPSTREAM_UNPACK_PROVENANCE_SETTING_PREFIX.length);
    if (!/^\d+$/.test(idStr)) continue;
    const jobId = Number(idStr);
    if (!Number.isSafeInteger(jobId) || jobId <= 0) continue;
    const provenance = parseWaitingProvenanceJson(row.value);
    if (!provenance || provenance.unpackJobId !== jobId) continue;
    parsedEntries.push({ key: row.key, jobId, provenance });
  }
  if (parsedEntries.length <= maxRetainedCompleted) {
    return 0;
  }

  const jobById = new Map<
    number,
    { id: number; status: string; cleanup_status: string; completed_at: string | null; updated_at: string | null }
  >();
  const allJobIds = [...new Set(parsedEntries.map((entry) => entry.jobId))];
  for (const chunk of chunkArray(allJobIds, SQLITE_IN_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => '?').join(', ');
    const jobRows = db
      .prepare(
        `SELECT id, status, cleanup_status, completed_at, updated_at
         FROM upstream_unpack_jobs
         WHERE id IN (${placeholders})`
      )
      .all(...chunk) as Array<{
      id: number;
      status: string;
      cleanup_status: string;
      completed_at: string | null;
      updated_at: string | null;
    }>;
    for (const jr of jobRows) {
      jobById.set(Number(jr.id), jr);
    }
  }

  const completedRecycled: Array<{
    key: string;
    jobId: number;
    provenance: UpstreamUnpackWaitingProvenance;
    recencyMs: number | null;
  }> = [];
  for (const entry of parsedEntries) {
    const job = jobById.get(entry.jobId);
    if (!job || job.status !== 'ingested' || job.cleanup_status !== 'recycled') {
      continue;
    }
    const rawCandidates = [job.updated_at, job.completed_at, entry.provenance.publishedAt];
    let hasMalformedTimestamp = false;
    const timestamps: number[] = [];
    for (const candidate of rawCandidates) {
      if (candidate === null || candidate === undefined) continue;
      if (typeof candidate !== 'string' || candidate.trim().length === 0) continue;
      const parsed = parseIsoTimestampMs(candidate);
      if (parsed === null) {
        hasMalformedTimestamp = true;
        break;
      }
      timestamps.push(parsed);
    }
    const recencyMs = !hasMalformedTimestamp && timestamps.length > 0 ? Math.max(...timestamps) : null;
    completedRecycled.push({ ...entry, recencyMs });
  }
  if (completedRecycled.length <= maxRetainedCompleted) {
    return 0;
  }

  // Filter out protected/unfinished admission items BEFORE applying maxRetainedCompleted so
  // non-completed or protected jobs never consume the completed retention budget.
  const protectedPending = findProtectedPendingAdmissionUnpackJobs(
    db,
    new Set(completedRecycled.map((entry) => entry.jobId))
  );
  const hasAdmissionItems = tableExists(db, 'archive_local_admission_items');
  const itemStateStmt = hasAdmissionItems
    ? db.prepare('SELECT state FROM archive_local_admission_items WHERE plan_id = ? AND item_key = ?')
    : null;

  const eligibleCompleted: typeof completedRecycled = [];
  for (const entry of completedRecycled) {
    if (protectedPending.has(entry.jobId)) {
      continue;
    }
    if (entry.provenance.fulfilledByPlanKey) {
      if (!itemStateStmt) continue;
      const sep = entry.provenance.fulfilledByPlanKey.indexOf(':');
      const planId = sep > 0 ? entry.provenance.fulfilledByPlanKey.slice(0, sep) : '';
      const itemKey = sep > 0 ? entry.provenance.fulfilledByPlanKey.slice(sep + 1) : '';
      if (!planId || !itemKey) continue;
      const itemRow = itemStateStmt.get(planId, itemKey) as { state?: string } | undefined;
      if (!itemRow || itemRow.state !== 'completed') {
        continue;
      }
    }
    eligibleCompleted.push(entry);
  }
  if (eligibleCompleted.length <= maxRetainedCompleted) {
    return 0;
  }

  // Newest first (unknown timestamp treated as newest so fail-closed keeps it).
  eligibleCompleted.sort((a, b) => {
    const aMs = a.recencyMs ?? Number.MAX_SAFE_INTEGER;
    const bMs = b.recencyMs ?? Number.MAX_SAFE_INTEGER;
    if (bMs !== aMs) return bMs - aMs;
    return b.jobId - a.jobId;
  });

  const keysToDelete = eligibleCompleted
    .slice(maxRetainedCompleted)
    .filter((entry) => entry.recencyMs !== null && entry.recencyMs <= minAgeCutoffMs)
    .map((entry) => entry.key);
  if (keysToDelete.length === 0) {
    return 0;
  }

  let deleted = 0;
  runInWriteTransaction(db, 'upstream_unpack_provenance_prune', () => {
    for (const chunk of chunkArray(keysToDelete, SQLITE_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(', ');
      const res = db
        .prepare(`DELETE FROM app_settings WHERE key IN (${placeholders})`)
        .run(...chunk);
      deleted += Number(res.changes ?? 0);
    }
  });
  return deleted;
}

export function isDefiniteNotFoundErrno(error: unknown): boolean {
  const code = error && typeof error === 'object' ? (error as NodeJS.ErrnoException).code : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function parseWorkdirProofObject(raw: unknown, expectedJobId: number): UpstreamUnpackWorkdirProof | null {
  if (!raw || typeof raw !== 'object') return null;
  const parsed = raw as Partial<UpstreamUnpackWorkdirProof>;
  if (parsed.version !== 1) return null;
  if (parsed.unpackJobId !== expectedJobId) return null;
  if (typeof parsed.processingRoot !== 'string' || parsed.processingRoot.trim().length === 0) return null;
  if (typeof parsed.processingRootKey !== 'string' || !PROVENANCE_SHA256_HEX_PATTERN.test(parsed.processingRootKey)) return null;
  if (typeof parsed.workDirName !== 'string' || parsed.workDirName !== `unpack-${expectedJobId}`) return null;
  if (typeof parsed.dirDev !== 'string' || parsed.dirDev.length === 0) return null;
  if (typeof parsed.dirIno !== 'string' || parsed.dirIno.length === 0) return null;
  if (
    parsed.dirBirthtimeNs !== null &&
    (typeof parsed.dirBirthtimeNs !== 'string' || parsed.dirBirthtimeNs.length === 0)
  ) {
    return null;
  }
  if (typeof parsed.createdAt !== 'string' || parsed.createdAt.length === 0) return null;
  return {
    version: 1,
    unpackJobId: expectedJobId,
    processingRoot: parsed.processingRoot,
    processingRootKey: parsed.processingRootKey.toLowerCase(),
    workDirName: parsed.workDirName,
    dirDev: parsed.dirDev,
    dirIno: parsed.dirIno,
    dirBirthtimeNs: parsed.dirBirthtimeNs ?? null,
    createdAt: parsed.createdAt
  };
}

function parsePublishIntentObject(raw: unknown, expectedJobId: number): UpstreamUnpackPublishIntent | null {
  if (!raw || typeof raw !== 'object') return null;
  const parsed = raw as Partial<UpstreamUnpackPublishIntent>;
  if (parsed.version !== 1) return null;
  if (parsed.unpackJobId !== expectedJobId) return null;
  if (typeof parsed.creatorId !== 'number' || !Number.isSafeInteger(parsed.creatorId) || parsed.creatorId <= 0) return null;
  if (typeof parsed.targetVolumeId !== 'number' || !Number.isSafeInteger(parsed.targetVolumeId) || parsed.targetVolumeId <= 0) {
    return null;
  }
  if (typeof parsed.waitingRoot !== 'string' || parsed.waitingRoot.trim().length === 0) return null;
  if (typeof parsed.waitingRootKey !== 'string' || !PROVENANCE_SHA256_HEX_PATTERN.test(parsed.waitingRootKey)) return null;
  if (typeof parsed.waitingParentName !== 'string' || parsed.waitingParentName.trim().length === 0) return null;
  if (typeof parsed.waitingWorkDirName !== 'string' || parsed.waitingWorkDirName.trim().length === 0) return null;
  if (typeof parsed.sourceDirDev !== 'string' || parsed.sourceDirDev.length === 0) return null;
  if (typeof parsed.sourceDirIno !== 'string' || parsed.sourceDirIno.length === 0) return null;
  if (typeof parsed.sourceDirMtimeNs !== 'string' || parsed.sourceDirMtimeNs.length === 0) return null;
  if (typeof parsed.fileCount !== 'number' || !Number.isSafeInteger(parsed.fileCount) || parsed.fileCount < 0) return null;
  if (typeof parsed.totalBytes !== 'number' || !Number.isSafeInteger(parsed.totalBytes) || parsed.totalBytes < 0) return null;
  if (typeof parsed.manifestDigest !== 'string' || !PROVENANCE_SHA256_HEX_PATTERN.test(parsed.manifestDigest)) return null;
  if (typeof parsed.preparedAt !== 'string' || parsed.preparedAt.length === 0) return null;
  return {
    version: 1,
    unpackJobId: expectedJobId,
    creatorId: parsed.creatorId,
    targetVolumeId: parsed.targetVolumeId,
    waitingRoot: parsed.waitingRoot,
    waitingRootKey: parsed.waitingRootKey.toLowerCase(),
    waitingParentName: parsed.waitingParentName,
    waitingWorkDirName: parsed.waitingWorkDirName,
    sourceDirDev: parsed.sourceDirDev,
    sourceDirIno: parsed.sourceDirIno,
    sourceDirMtimeNs: parsed.sourceDirMtimeNs,
    fileCount: parsed.fileCount,
    totalBytes: parsed.totalBytes,
    manifestDigest: parsed.manifestDigest.toLowerCase(),
    preparedAt: parsed.preparedAt
  };
}

export function writeUpstreamUnpackRuntimeProof(
  db: DatabaseSync,
  proof: UpstreamUnpackRuntimeProof
): void {
  if (!tableExists(db, 'app_settings')) return;
  if (!proof.workdirProof && !proof.publishIntent) {
    deleteUpstreamUnpackRuntimeProof(db, proof.unpackJobId);
    return;
  }
  db.prepare(
    'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(`${UPSTREAM_UNPACK_RUNTIME_PROOF_SETTING_PREFIX}${proof.unpackJobId}`, JSON.stringify(proof));
}

export function readUpstreamUnpackRuntimeProof(
  db: DatabaseSync,
  unpackJobId: number
): UpstreamUnpackRuntimeProof | null {
  if (!Number.isSafeInteger(unpackJobId) || unpackJobId <= 0 || !tableExists(db, 'app_settings')) {
    return null;
  }
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(`${UPSTREAM_UNPACK_RUNTIME_PROOF_SETTING_PREFIX}${unpackJobId}`) as { value?: string } | undefined;
  if (!row?.value) return null;
  try {
    const parsed = JSON.parse(row.value) as Partial<UpstreamUnpackRuntimeProof>;
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || parsed.unpackJobId !== unpackJobId) {
      return null;
    }
    const workdirProof = parsed.workdirProof ? parseWorkdirProofObject(parsed.workdirProof, unpackJobId) : null;
    const publishIntent = parsed.publishIntent ? parsePublishIntentObject(parsed.publishIntent, unpackJobId) : null;
    if ((parsed.workdirProof && !workdirProof) || (parsed.publishIntent && !publishIntent)) {
      return null;
    }
    return {
      version: 1,
      unpackJobId,
      workdirProof,
      publishIntent
    };
  } catch {
    return null;
  }
}

export function deleteUpstreamUnpackRuntimeProof(db: DatabaseSync, unpackJobId: number): void {
  if (!Number.isSafeInteger(unpackJobId) || unpackJobId <= 0 || !tableExists(db, 'app_settings')) {
    return;
  }
  db.prepare('DELETE FROM app_settings WHERE key = ?').run(`${UPSTREAM_UNPACK_RUNTIME_PROOF_SETTING_PREFIX}${unpackJobId}`);
}

export async function captureOwnedWorkDirProof(options: {
  unpackJobId: number;
  processingRoot: string;
  workDirPath: string;
  createdAt?: string;
}): Promise<UpstreamUnpackWorkdirProof> {
  const normalizedRoot = path.normalize(path.resolve(options.processingRoot));
  const rootStat = await fs.lstat(normalizedRoot, { bigint: true });
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new SafeArchiveUnpackError('解包工作根目录不能是软链接或非目录。', 'UNSAFE_PROCESSING_ROOT', 409);
  }
  const canonicalRoot = await canonicalizeLocalIngestPath(normalizedRoot);
  const expectedDirName = `unpack-${options.unpackJobId}`;
  const checked = await assertPathInsideCanonicalLocalIngestRoot(canonicalRoot, options.workDirPath, {
    directChild: true,
    code: 'UNSAFE_PROCESSING_ROOT',
    label: 'Unpack work directory'
  });
  const expectedCanonicalWorkDir = path.normalize(path.join(canonicalRoot, expectedDirName));
  const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (fold(checked.candidate) !== fold(expectedCanonicalWorkDir)) {
    throw new SafeArchiveUnpackError('解包工作目录路径与预期归属不一致。', 'UNSAFE_PROCESSING_ROOT', 409);
  }
  const dirStat = await fs.lstat(checked.candidate, { bigint: true });
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new SafeArchiveUnpackError('解包工作目录必须是常规目录。', 'UNSAFE_PROCESSING_ROOT', 409);
  }
  return {
    version: 1,
    unpackJobId: options.unpackJobId,
    processingRoot: normalizedRoot,
    processingRootKey: computeWaitingRootKey(canonicalRoot),
    workDirName: expectedDirName,
    dirDev: String(dirStat.dev),
    dirIno: String(dirStat.ino),
    dirBirthtimeNs: dirStat.birthtimeNs > 0n ? String(dirStat.birthtimeNs) : null,
    createdAt: options.createdAt ?? new Date().toISOString()
  };
}

type OwnedWorkDirVerificationResult =
  | { status: 'verified'; workDir: string; canonicalProcessingRoot: string }
  | { status: 'absent'; processingRoot: string }
  | { status: 'root_missing'; processingRoot: string }
  | { status: 'unowned' | 'unsafe_root' | 'not_directory' | 'identity_mismatch'; reason: string };

async function verifyOwnedWorkDirIdentity(
  unpackJobId: number,
  proof: UpstreamUnpackWorkdirProof | null
): Promise<OwnedWorkDirVerificationResult> {
  if (!proof || proof.unpackJobId !== unpackJobId || proof.workDirName !== `unpack-${unpackJobId}`) {
    return {
      status: 'unowned',
      reason: 'PROCESSING_WORKDIR_OWNERSHIP_UNVERIFIED: 缺少有效的解包工作目录独占归属证明，已保留现目录供人工核对。'
    };
  }
  const normalizedRoot = path.normalize(path.resolve(proof.processingRoot));
  let rootStat: BigIntStats;
  try {
    rootStat = await fs.lstat(normalizedRoot, { bigint: true });
  } catch (error) {
    if (isDefiniteNotFoundErrno(error)) {
      return { status: 'root_missing', processingRoot: normalizedRoot };
    }
    throw error;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      status: 'unsafe_root',
      reason: 'RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT: 解包工作根目录不是常规目录，已拒绝清理残留目录。'
    };
  }
  const canonicalRoot = await canonicalizeLocalIngestPath(normalizedRoot);
  if (computeWaitingRootKey(canonicalRoot) !== proof.processingRootKey) {
    return {
      status: 'identity_mismatch',
      reason: 'PROCESSING_WORKDIR_OWNERSHIP_UNVERIFIED: 解包工作根目录身份已发生变化，已保留现目录供人工核对。'
    };
  }
  const targetDir = path.normalize(path.join(normalizedRoot, proof.workDirName));
  let dirStat: BigIntStats;
  try {
    dirStat = await fs.lstat(targetDir, { bigint: true });
  } catch (error) {
    if (isDefiniteNotFoundErrno(error)) {
      return { status: 'absent', processingRoot: normalizedRoot };
    }
    throw error;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return {
      status: 'not_directory',
      reason: 'RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT: 残留解包工作目录不是常规目录或为软链接，已拒绝清理。'
    };
  }
  const checked = await assertPathInsideCanonicalLocalIngestRoot(canonicalRoot, targetDir, {
    directChild: true,
    code: 'RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT',
    label: 'Processing directory'
  });
  const expectedCanonical = path.normalize(path.join(canonicalRoot, proof.workDirName));
  const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (fold(checked.candidate) !== fold(expectedCanonical)) {
    return {
      status: 'unsafe_root',
      reason: 'RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT: 残留解包工作目录真实路径与预期不一致，已拒绝清理。'
    };
  }
  if (
    String(dirStat.dev) !== proof.dirDev ||
    String(dirStat.ino) !== proof.dirIno ||
    (proof.dirBirthtimeNs !== null && (dirStat.birthtimeNs <= 0n || String(dirStat.birthtimeNs) !== proof.dirBirthtimeNs))
  ) {
    return {
      status: 'identity_mismatch',
      reason:
        'PROCESSING_WORKDIR_OWNERSHIP_UNVERIFIED: 残留解包工作目录身份（设备/inode）与本次独占创建记录不一致，已保留原目录及内容供人工核对。'
    };
  }
  return { status: 'verified', workDir: checked.candidate, canonicalProcessingRoot: canonicalRoot };
}

function combineAbortSignals(primary?: AbortSignal, secondary?: AbortSignal): AbortSignal | undefined {
  if (primary && secondary) {
    return AbortSignal.any([primary, secondary]);
  }
  return primary ?? secondary;
}

function isShutdownAbort(signal?: AbortSignal): boolean {
  return shutdownCoordinator.isDraining() || signal?.reason instanceof ServiceShuttingDownError;
}

function createAbortError(
  signal: AbortSignal | undefined,
  operation = 'upstream unpack',
  fallbackMessage?: string
): ServiceShuttingDownError | ProcessAbortedError {
  if (signal?.reason instanceof ServiceShuttingDownError) {
    return signal.reason;
  }
  if (shutdownCoordinator.isDraining()) {
    return new ServiceShuttingDownError(`服务正在关闭，已中止 ${operation} 操作。`);
  }
  return new ProcessAbortedError(fallbackMessage ?? `Operation aborted: ${operation}`);
}

function throwIfAborted(signal?: AbortSignal, operation = 'upstream unpack'): void {
  if (isShutdownAbort(signal) || signal?.aborted) {
    throw createAbortError(signal, operation);
  }
}

async function waitWithAbort(
  ms: number,
  sleepFn: (durationMs: number) => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  if (ms <= 0) {
    throwIfAborted(signal);
    return;
  }
  if (!signal) {
    await sleepFn(ms);
    return;
  }
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(createAbortError(signal, 'upstream unpack', 'Operation aborted while waiting for archive stability'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    sleepFn(ms).then(
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

export function verifyWaitingProvenanceRecord(options: {
  provenance: UpstreamUnpackWaitingProvenance;
  expectedJobId: number;
  expectedCreatorId: number;
  expectedVolumeId: number;
  expectedWaitingRootKey: string;
  alternateReboundWaitingRootKey?: string;
  expectedParentName: string;
  expectedWorkDirName: string;
  expectedDirDev?: string;
  expectedDirIno?: string;
  expectedManifest?: WaitingManifestSummary;
  expectedOriginManifestDigest?: string;
}): WaitingProvenanceVerifyResult {
  const { provenance } = options;
  if (
    provenance.unpackJobId !== options.expectedJobId ||
    provenance.creatorId !== options.expectedCreatorId ||
    normalizeWaitingDirLookupKey(provenance.waitingParentName) !== normalizeWaitingDirLookupKey(options.expectedParentName) ||
    normalizeWaitingDirLookupKey(provenance.waitingWorkDirName) !== normalizeWaitingDirLookupKey(options.expectedWorkDirName)
  ) {
    return { ok: false, reason: 'identity_mismatch' };
  }

  const rootMatches =
    provenance.waitingRootKey === options.expectedWaitingRootKey.toLowerCase() ||
    (options.alternateReboundWaitingRootKey !== undefined &&
      provenance.waitingRootKey === options.alternateReboundWaitingRootKey.toLowerCase());
  if (provenance.targetVolumeId !== options.expectedVolumeId || !rootMatches) {
    return { ok: false, reason: 'root_mismatch' };
  }

  if (
    (options.expectedDirDev !== undefined && provenance.dirDev !== options.expectedDirDev) ||
    (options.expectedDirIno !== undefined && provenance.dirIno !== options.expectedDirIno)
  ) {
    return { ok: false, reason: 'manifest_mismatch' };
  }

  if (options.expectedManifest !== undefined) {
    if (
      provenance.manifestDigest !== options.expectedManifest.manifestDigest.toLowerCase() ||
      provenance.fileCount !== options.expectedManifest.fileCount ||
      provenance.totalBytes !== options.expectedManifest.totalBytes
    ) {
      return { ok: false, reason: 'manifest_mismatch' };
    }
  }

  if (
    options.expectedOriginManifestDigest !== undefined &&
    provenance.manifestDigest !== options.expectedOriginManifestDigest.toLowerCase()
  ) {
    return { ok: false, reason: 'manifest_mismatch' };
  }

  return { ok: true };
}

export interface SafeArchiveUnpackerOptions {
  db?: DatabaseSync;
  galleryRoot?: string;
  processingRoot?: string;
  waitingRoot?: string;
  inboxRoot?: string;
  sevenZipPath?: string;
  sevenZipRunner?: (
    requestedPath: string,
    args: string[],
    timeoutMs: number,
    options?: SevenZipRunOptions
  ) => Promise<ProcessRunResult>;
  recycler?: Pick<RecycleBinAdapter, 'recycle'>;
  diskGuard?: Pick<DiskSpaceGuard, 'assertSufficientSpace'>;
  passwordVault?: UpstreamPasswordVault;
  safetyLimits?: Partial<ArchiveSafetyLimits>;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  skipMultiVolumeTopologyCheck?: boolean;
}

export const saveUnpackSettingsSchema = z
  .object({
    unpackInboxRoot: z.string().trim().min(1, '原始压缩包目录不能为空').max(1000),
    fileStableSeconds: z.number().int().min(0).max(3600).optional()
  })
  .strict();

export const unpackExecuteSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('staging'),
      stagingTaskId: z.number().int().positive(),
      archivePath: z.string().trim().min(1).max(2000)
    })
    .strict(),
  z
    .object({
      mode: z.literal('manual'),
      archivePath: z.string().trim().min(1).max(2000),
      source: z.string().trim().min(1).max(60).regex(/^[a-z0-9][a-z0-9_-]*$/i),
      creatorId: z.number().int().positive(),
      entryId: z.number().int().positive().nullable().optional(),
      subscriptionId: z.number().int().positive().nullable().optional()
    })
    .strict()
]);

export function isTemporaryDownloadFilename(filename: string): boolean {
  const lower = filename.toLocaleLowerCase();
  if (TEMPORARY_DOWNLOAD_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return true;
  if (BAIDUYUN_TEMP_PATTERN.test(lower)) return true;
  return false;
}

function deriveSiblingDir(name: string, galleryRoot = appConfig.galleryRoot): string {
  const parsed = path.parse(galleryRoot);
  if (parsed.root && galleryRoot !== parsed.root) {
    return path.join(path.dirname(galleryRoot), name);
  }
  return path.join(parsed.root || galleryRoot, name);
}

function isPureNumericOrEmptyDirName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  return /^\d{1,6}$/u.test(trimmed);
}

function formatFallbackWorkDirName(
  sourceOrder: number | null,
  entryTitle: string | null,
  archiveName: string
): string {
  if (entryTitle && entryTitle.trim()) {
    const orderPrefix =
      sourceOrder !== null && Number.isSafeInteger(sourceOrder) && sourceOrder >= 0
        ? `NO.${String(sourceOrder).padStart(3, '0')} `
        : '';
    const combined = `${orderPrefix}${entryTitle.trim()}`.slice(0, 160);
    return sanitizeCloudSegment(combined);
  }
  const stem = path.parse(archiveName).name || archiveName;
  const fallback = isPureNumericOrEmptyDirName(stem) ? `NO.${stem.padStart(3, '0')} unpacked` : `${stem} unpacked`;
  return sanitizeCloudSegment(fallback.slice(0, 160));
}

function sevenZipTypeArgs(format: DetectedArchiveMagicFormat): string[] {
  if (format === '7z') return ['-t7z'];
  if (format === 'zip') return ['-tzip'];
  // Omit -t for RAR so 7-Zip automatically distinguishes RAR4 vs RAR5 via magic headers.
  return [];
}

function isSevenZipPasswordError(output: string): boolean {
  return /wrong password|data error in encrypted file|password is incorrect|can not open encrypted archive|cannot open encrypted archive|enter password|password is required/i.test(
    output
  );
}

export async function sha256File(
  filePath: string,
  signal?: AbortSignal,
  options?: { createStream?: typeof createReadStream }
): Promise<string> {
  throwIfAborted(signal, 'upstream unpack');
  const hash = createHash('sha256');
  const openStream = options?.createStream ?? createReadStream;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const stream = openStream(filePath, { highWaterMark: 1024 * 1024 });
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      stream.destroy();
      reject(createAbortError(signal, 'upstream unpack', 'Operation aborted while hashing archive'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    stream.on('data', (chunk) => {
      if (settled) return;
      hash.update(chunk);
    });
    stream.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    });
  });
  return hash.digest('hex').toUpperCase();
}

async function pathExists(targetPath: string): Promise<boolean> {
  return fs.access(targetPath).then(() => true, () => false);
}

async function inspectDirectoryCheck(directoryPath: string, createIfMissing: boolean): Promise<UpstreamUnpackPathCheck> {
  const volume = path.parse(directoryPath).root.toLocaleLowerCase();
  try {
    if (createIfMissing) {
      await fs.mkdir(directoryPath, { recursive: true });
    }
    await fs.access(directoryPath, 4);
    let writable = false;
    try {
      await fs.access(directoryPath, 2);
      writable = true;
    } catch {
      writable = false;
    }
    let freeBytes: number | null = null;
    try {
      const stats = await fs.statfs(directoryPath);
      freeBytes = Number(stats.bavail) * Number(stats.bsize);
    } catch {
      freeBytes = null;
    }
    return { path: directoryPath, exists: true, readable: true, writable, freeBytes, volume, error: null };
  } catch (error) {
    return {
      path: directoryPath,
      exists: false,
      readable: false,
      writable: false,
      freeBytes: null,
      volume,
      error: error instanceof Error ? error.message : 'Path check failed'
    };
  }
}

async function assertTreeNoSymlinksAndInside(rootDir: string): Promise<void> {
  const canonicalRoot = await canonicalizeLocalIngestPath(rootDir);
  async function walk(current: string): Promise<void> {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      const stat = await fs.lstat(fullPath);
      if (stat.isSymbolicLink()) {
        throw new ArchiveSafetyError('UNSAFE_ARCHIVE_PATH', `Extracted entry contains a symbolic link: ${entry.name}`, true);
      }
      if (!stat.isDirectory() && !stat.isFile()) {
        throw new ArchiveSafetyError('UNSAFE_ARCHIVE_PATH', `Extracted entry is not a regular file or directory: ${entry.name}`, true);
      }
      await assertPathInsideCanonicalLocalIngestRoot(canonicalRoot, fullPath);
      if (stat.isDirectory()) {
        await walk(fullPath);
      }
    }
  }
  await walk(canonicalRoot);
}

async function containsNestedArchiveFiles(rootDir: string): Promise<string | null> {
  async function walk(current: string): Promise<string | null> {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '__MACOSX' || entry.name === '.DS_Store') continue;
      const fullPath = path.join(current, entry.name);
      const stat = await fs.lstat(fullPath);
      if (stat.isSymbolicLink()) {
        throw new ArchiveSafetyError('UNSAFE_ARCHIVE_PATH', `Extracted entry contains a symbolic link: ${entry.name}`, true);
      }
      if (stat.isDirectory()) {
        const nested = await walk(fullPath);
        if (nested) return nested;
      } else if (stat.isFile() && stat.size >= 4) {
        const magic = await detectArchiveMagicFile(fullPath);
        if (magic) return path.relative(rootDir, fullPath);
      }
    }
    return null;
  }
  return walk(rootDir);
}

type UnpackJobRow = {
  id: number;
  staging_task_id: number | null;
  subscription_id: number | null;
  entry_id: number | null;
  creator_id: number;
  creator_name?: string;
  source: string;
  source_order?: number | null;
  entry_title?: string | null;
  source_archive_path: string;
  source_archive_name: string;
  source_archive_size: number;
  source_archive_mtime: number;
  source_archive_sha256: string;
  waiting_parent_name: string | null;
  waiting_work_dir_name: string | null;
  status: UpstreamUnpackJobStatus;
  cleanup_status: UpstreamUnpackCleanupStatus;
  error_code: string | null;
  error_detail: string | null;
  cleanup_error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const CLEANUP_TARGET_MARKER_PATTERN =
  /^\[cleanup_targets:source=(pending|recycled|already_absent|failed),processing=(pending|recycled|already_absent|failed)\](?:\s*([\s\S]*))?$/;
const CLEANUP_TARGET_MARKER_STRIP_PATTERN = /\[cleanup_targets:[^\]]*\]/gi;
const SOURCE_ARCHIVE_ALREADY_ABSENT_CODE = 'SOURCE_ARCHIVE_ALREADY_ABSENT';
const SOURCE_ARCHIVE_ALREADY_ABSENT_DETAIL =
  `${SOURCE_ARCHIVE_ALREADY_ABSENT_CODE}: 原压缩包在本次清理前已不存在，未由本任务送入回收站。`;
const MANUAL_CLEANUP_ACKNOWLEDGED_CODE = 'MANUAL_CLEANUP_ACKNOWLEDGED';
const LEGACY_SOURCE_ARCHIVE_ABSENT_DETAIL = '原压缩包已不存在';

type TrackedCleanupTargetState = 'pending' | 'recycled' | 'already_absent' | 'failed';

interface ParsedCleanupProgress {
  sourceArchive: TrackedCleanupTargetState;
  processingDir: TrackedCleanupTargetState;
  message: string;
}

interface ValidatedSourceArchiveIdentity {
  sizeBytes: number;
  mtimeMs: number;
  sha256: string;
}

function stripCleanupTargetMarkers(value: string): string {
  let cleaned = value;
  let previous: string;
  do {
    previous = cleaned;
    cleaned = cleaned.replace(CLEANUP_TARGET_MARKER_STRIP_PATTERN, '');
  } while (cleaned !== previous);
  return cleaned.replace(/\[cleanup_targets:/gi, '(cleanup_targets:');
}

function sanitizeCleanupDetailText(
  rawDetail: string,
  knownRoots: readonly (string | null | undefined)[] = []
): string {
  const withoutMarkers = stripCleanupTargetMarkers(rawDetail);
  const withoutHostPaths = sanitizeHostPathsInMessage(withoutMarkers, { knownRoots });
  return withoutHostPaths.replace(/\s+/g, ' ').trim();
}

function isStrictAbsolutePath(value: string): boolean {
  if (!path.isAbsolute(value)) return false;
  if (process.platform === 'win32') {
    return /^[A-Za-z]:[\\/]/u.test(value) || /^\\\\[^\\/]+[\\/][^\\/]+/u.test(value);
  }
  return true;
}

function truncatedMtimeMsFromBigIntStat(stat: BigIntStats): number {
  const sec = stat.mtimeNs / 1_000_000_000n;
  const nsec = stat.mtimeNs % 1_000_000_000n;
  return Math.trunc(Number(sec) * 1000 + Number(nsec) / 1_000_000);
}

async function sha256FileFromHandle(fileHandle: fs.FileHandle, signal?: AbortSignal): Promise<string> {
  throwIfAborted(signal, 'upstream unpack cleanup');
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  for (;;) {
    throwIfAborted(signal, 'upstream unpack cleanup');
    const { bytesRead } = await fileHandle.read(buffer, 0, buffer.length, null);
    throwIfAborted(signal, 'upstream unpack cleanup');
    if (bytesRead === 0) break;
    hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
  }
  return hash.digest('hex').toUpperCase();
}

function parseCleanupProgressMarker(cleanupError: string | null): ParsedCleanupProgress | null {
  if (!cleanupError) return null;
  const match = CLEANUP_TARGET_MARKER_PATTERN.exec(cleanupError);
  if (!match) return null;
  return {
    sourceArchive: match[1] as TrackedCleanupTargetState,
    processingDir: match[2] as TrackedCleanupTargetState,
    message: (match[3] ?? '').trim()
  };
}

function formatCleanupProgressError(
  sourceArchive: TrackedCleanupTargetState,
  processingDir: TrackedCleanupTargetState,
  detail: string
): string {
  const safeDetail = stripCleanupTargetMarkers(detail).replace(/\s+/g, ' ').trim().slice(0, 900);
  const hasCompletedTarget =
    sourceArchive === 'recycled' ||
    sourceArchive === 'already_absent' ||
    processingDir === 'recycled' ||
    processingDir === 'already_absent';
  if (!hasCompletedTarget) {
    return safeDetail;
  }
  return `[cleanup_targets:source=${sourceArchive},processing=${processingDir}] ${safeDetail}`;
}

/**
 * Fallback failure recorder for callers wrapping `recycleCompletedJobSource` (e.g. post-admission hook).
 * Preserves any durable per-target checkpoint marker, never downgrades an already-recycled row,
 * strips spoofed protocol tokens, and redacts host filesystem paths.
 */
export function recordUpstreamCleanupFallbackFailure(
  db: DatabaseSync,
  jobId: number,
  error: unknown,
  knownRoots: readonly (string | null | undefined)[] = []
): void {
  const rawDetail = error instanceof Error ? error.message : String(error);
  const safeDetail = sanitizeCleanupDetailText(rawDetail, knownRoots) || '原压缩包清理发生异常';
  const now = new Date().toISOString();
  runInWriteTransaction(db, 'upstream_unpack_cleanup_fallback_fail', () => {
    const current = db
      .prepare('SELECT cleanup_status, cleanup_error FROM upstream_unpack_jobs WHERE id = ?')
      .get(jobId) as { cleanup_status: UpstreamUnpackCleanupStatus; cleanup_error: string | null } | undefined;
    if (!current || current.cleanup_status === 'recycled') {
      return;
    }
    const existingMarker = parseCleanupProgressMarker(current.cleanup_error);
    const nextError = existingMarker
      ? formatCleanupProgressError(existingMarker.sourceArchive, existingMarker.processingDir, safeDetail)
      : safeDetail.slice(0, 900);
    db.prepare(
      "UPDATE upstream_unpack_jobs SET cleanup_status = 'failed', cleanup_error = ?, updated_at = ? WHERE id = ? AND cleanup_status <> 'recycled'"
    ).run(nextError, now, jobId);
  });
}

function isSourceArchiveAlreadyAbsentError(cleanupError: string | null): boolean {
  if (!cleanupError) return false;
  return (
    cleanupError === LEGACY_SOURCE_ARCHIVE_ABSENT_DETAIL ||
    cleanupError.startsWith(`${SOURCE_ARCHIVE_ALREADY_ABSENT_CODE}:`)
  );
}

function isManualCleanupAcknowledgedError(cleanupError: string | null): boolean {
  if (!cleanupError) return false;
  return cleanupError.startsWith(`${MANUAL_CLEANUP_ACKNOWLEDGED_CODE}:`);
}

export function deriveUpstreamUnpackCleanupOutcome(
  cleanupStatus: UpstreamUnpackCleanupStatus,
  cleanupError: string | null
): UpstreamUnpackCleanupOutcome {
  return deriveCleanupView(cleanupStatus, cleanupError).cleanupOutcome;
}

/**
 * Finds `upstream_unpack_jobs.id` values currently held by an incomplete confirmed local admission plan
 * (including items already moved into the gallery in `move_intent` / `files_verified` / `indexed`, or
 * unfinished `queued` / `running` / `needs_review` / `failed` web batches). Such jobs must NEVER be
 * advertised as stale or archived as cancelled, because resuming the immutable plan relies on them.
 */
export function findProtectedPendingAdmissionUnpackJobs(
  db: DatabaseSync,
  candidateJobIds: ReadonlySet<number>
): Map<number, string> {
  const protectedByPlanId = new Map<number, string>();
  if (candidateJobIds.size === 0) {
    return protectedByPlanId;
  }

  const hasPlans = tableExists(db, 'archive_local_admission_plans');
  const hasItems = tableExists(db, 'archive_local_admission_items');
  const hasWebBatches = tableExists(db, 'local_admission_web_batches');
  const itemStatesByPlan = new Map<string, Map<string, string>>();
  const loadItemStates = (planId: string): Map<string, string> => {
    const cached = itemStatesByPlan.get(planId);
    if (cached) return cached;
    const map = new Map<string, string>();
    if (hasItems) {
      const rows = db
        .prepare('SELECT item_key, state FROM archive_local_admission_items WHERE plan_id = ?')
        .all(planId) as Array<{ item_key: string; state: string }>;
      for (const row of rows) {
        map.set(String(row.item_key), String(row.state));
      }
    }
    itemStatesByPlan.set(planId, map);
    return map;
  };

  const inspectPlanPayload = (planId: string, payloadJson: string, isUnfinishedWebBatch: boolean): void => {
    let parsed: { items?: Array<{ key?: unknown; upstreamOrigin?: { unpackJobId?: unknown } }> };
    try {
      parsed = JSON.parse(payloadJson) as {
        items?: Array<{ key?: unknown; upstreamOrigin?: { unpackJobId?: unknown } }>;
      };
    } catch {
      return;
    }
    if (!Array.isArray(parsed?.items)) return;
    const states = loadItemStates(planId);
    for (const item of parsed.items) {
      const rawJobId = item?.upstreamOrigin?.unpackJobId;
      const jobId = typeof rawJobId === 'number' ? rawJobId : Number(rawJobId);
      if (!Number.isSafeInteger(jobId) || !candidateJobIds.has(jobId) || protectedByPlanId.has(jobId)) {
        continue;
      }
      const key = typeof item.key === 'string' ? item.key : '';
      const state = key ? states.get(key) : undefined;
      const isMovedOrIndexed = state === 'move_intent' || state === 'files_verified' || state === 'indexed';
      const isTerminal = state === 'completed' || state === 'skipped' || state === 'deferred';
      if (isMovedOrIndexed || (isUnfinishedWebBatch && !isTerminal)) {
        protectedByPlanId.set(jobId, planId);
      }
    }
  };

  const seenPlanIds = new Set<string>();
  const unfinishedBatchIds = new Set<string>();
  if (hasWebBatches) {
    const unfinishedRows = db
      .prepare(
        `SELECT id, confirmed_json
         FROM local_admission_web_batches
         WHERE state IN ('queued', 'running', 'needs_review', 'failed')`
      )
      .all() as Array<{ id: string; confirmed_json: string | null }>;
    for (const row of unfinishedRows) {
      const batchId = String(row.id);
      unfinishedBatchIds.add(batchId);
      const resolvedConfirmed = resolveBatchConfirmedPlanJson(db, batchId, row.confirmed_json);
      if (resolvedConfirmed) {
        seenPlanIds.add(batchId);
        inspectPlanPayload(batchId, resolvedConfirmed, true);
      }
    }
  }

  if (hasPlans && hasItems) {
    const planRows = db
      .prepare(
        `SELECT DISTINCT p.plan_id, p.payload_json
         FROM archive_local_admission_plans p
         JOIN archive_local_admission_items i ON i.plan_id = p.plan_id
         WHERE i.state IN ('move_intent', 'files_verified', 'indexed')
           ${
             hasWebBatches
               ? `OR EXISTS (
                    SELECT 1 FROM local_admission_web_batches b
                    WHERE b.id = p.plan_id AND b.state IN ('queued', 'running', 'needs_review', 'failed')
                  )`
               : ''
           }`
      )
      .all() as Array<{ plan_id: string; payload_json: string }>;
    for (const row of planRows) {
      const planId = String(row.plan_id);
      const isUnfinished = unfinishedBatchIds.has(planId);
      if (!seenPlanIds.has(planId) || !isUnfinished) {
        seenPlanIds.add(planId);
        inspectPlanPayload(planId, row.payload_json, isUnfinished);
      }
    }
  }

  return protectedByPlanId;
}

export function deriveCleanupView(
  cleanupStatus: UpstreamUnpackCleanupStatus,
  cleanupError: string | null
): {
  cleanupOutcome: UpstreamUnpackCleanupOutcome;
  sourceArchiveRecycledByTask: boolean;
  cleanupTargets: UpstreamUnpackCleanupTargetsView;
} {
  const marker = parseCleanupProgressMarker(cleanupError);

  if (cleanupStatus === 'not_ready') {
    return {
      cleanupOutcome: 'not_ready',
      sourceArchiveRecycledByTask: false,
      cleanupTargets: { sourceArchive: 'not_ready', processingDir: 'not_ready' }
    };
  }

  if (cleanupStatus === 'recycled') {
    if (isManualCleanupAcknowledgedError(cleanupError)) {
      return {
        cleanupOutcome: 'manual_acknowledged',
        sourceArchiveRecycledByTask: false,
        cleanupTargets: {
          sourceArchive: marker?.sourceArchive ?? 'completed',
          processingDir: marker?.processingDir ?? 'completed'
        }
      };
    }
    const alreadyAbsent =
      marker?.sourceArchive === 'already_absent' || isSourceArchiveAlreadyAbsentError(cleanupError);
    if (alreadyAbsent) {
      return {
        cleanupOutcome: 'already_absent',
        sourceArchiveRecycledByTask: false,
        cleanupTargets: {
          sourceArchive: 'already_absent',
          processingDir: marker?.processingDir ?? 'completed'
        }
      };
    }
    return {
      cleanupOutcome: 'recycled',
      sourceArchiveRecycledByTask: true,
      cleanupTargets: {
        sourceArchive: 'recycled',
        processingDir: marker?.processingDir ?? 'completed'
      }
    };
  }

  if (cleanupStatus === 'pending') {
    return {
      cleanupOutcome: 'pending',
      sourceArchiveRecycledByTask: marker?.sourceArchive === 'recycled',
      cleanupTargets: {
        sourceArchive: marker?.sourceArchive ?? 'pending',
        processingDir: marker?.processingDir ?? 'pending'
      }
    };
  }

  return {
    cleanupOutcome: 'failed',
    sourceArchiveRecycledByTask: marker?.sourceArchive === 'recycled',
    cleanupTargets: {
      sourceArchive: marker?.sourceArchive ?? 'failed',
      processingDir: marker?.processingDir ?? 'pending'
    }
  };
}

function parseFiniteNumericColumn(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'bigint') {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : null;
  }
  return null;
}

function validateStoredSourceArchiveIdentity(row: UnpackJobRow): ValidatedSourceArchiveIdentity {
  const missingFields: string[] = [];
  const sizeBytes = parseFiniteNumericColumn(row.source_archive_size);
  if (sizeBytes === null || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    missingFields.push('size');
  }
  const mtimeMs = parseFiniteNumericColumn(row.source_archive_mtime);
  if (mtimeMs === null || !Number.isSafeInteger(mtimeMs) || mtimeMs <= 0) {
    missingFields.push('mtime');
  }
  const rawSha = typeof row.source_archive_sha256 === 'string' ? row.source_archive_sha256.trim() : '';
  if (!SHA256_HEX_PATTERN.test(rawSha)) {
    missingFields.push('sha256');
  }
  if (missingFields.length > 0) {
    throw new SafeArchiveUnpackError(
      `SOURCE_ARCHIVE_IDENTITY_EVIDENCE_MISSING: 解包记录缺少可信的原压缩包身份校验信息（${missingFields.join('/')}），已拒绝自动回收并保留当前文件供人工核查。`,
      'SOURCE_ARCHIVE_IDENTITY_EVIDENCE_MISSING',
      409
    );
  }
  return {
    sizeBytes: sizeBytes!,
    mtimeMs: mtimeMs!,
    sha256: rawSha.toUpperCase()
  };
}

const FAILED_CLEANUP_SQL = "j.status = 'ingested' AND j.cleanup_status = 'failed'";
const CLEANUP_PAGE_SIZE = 20;

function mapUnpackJobRow(row: UnpackJobRow): UpstreamUnpackJobView {
  const cleanupView = deriveCleanupView(row.cleanup_status, row.cleanup_error);
  const marker = parseCleanupProgressMarker(row.cleanup_error);
  const publicCleanupError = marker ? (marker.message || null) : row.cleanup_error;
  return {
    id: Number(row.id),
    stagingTaskId: row.staging_task_id == null ? null : Number(row.staging_task_id),
    subscriptionId: row.subscription_id == null ? null : Number(row.subscription_id),
    entryId: row.entry_id == null ? null : Number(row.entry_id),
    creatorId: Number(row.creator_id),
    ...(row.creator_name !== undefined ? { creatorName: row.creator_name } : {}),
    source: row.source,
    ...(row.source_order !== undefined ? { sourceOrder: row.source_order == null ? null : Number(row.source_order) } : {}),
    ...(row.entry_title !== undefined ? { entryTitle: row.entry_title } : {}),
    sourceArchivePath: row.source_archive_path,
    sourceArchiveName: row.source_archive_name,
    sourceArchiveSize: Number(row.source_archive_size),
    sourceArchiveMtime: Number(row.source_archive_mtime),
    sourceArchiveSha256: row.source_archive_sha256,
    waitingParentName: row.waiting_parent_name,
    waitingWorkDirName: row.waiting_work_dir_name,
    status: row.status,
    cleanupStatus: row.cleanup_status,
    cleanupOutcome: cleanupView.cleanupOutcome,
    sourceArchiveRecycledByTask: cleanupView.sourceArchiveRecycledByTask,
    cleanupTargets: cleanupView.cleanupTargets,
    errorCode: row.error_code,
    errorDetail: row.error_detail,
    cleanupError: publicCleanupError,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at
  };
}

export class SafeArchiveUnpacker {
  private static readonly inFlightCleanups = new WeakMap<DatabaseSync, Map<number, Promise<UpstreamUnpackJobView>>>();
  private static readonly activeWork = new Set<Promise<unknown>>();

  private static trackActiveWork<T>(promise: Promise<T>): Promise<T> {
    SafeArchiveUnpacker.activeWork.add(promise);
    const cleanup = () => {
      SafeArchiveUnpacker.activeWork.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  static async waitForIdle(): Promise<void> {
    while (SafeArchiveUnpacker.activeWork.size > 0) {
      await Promise.allSettled([...SafeArchiveUnpacker.activeWork]);
    }
  }

  private readonly db: DatabaseSync;
  private readonly fallbackGalleryRoot: string;
  private readonly explicitGalleryRoot?: string;
  private readonly explicitProcessingRoot?: string;
  private readonly explicitWaitingRoot?: string;
  private readonly explicitInboxRoot?: string;
  private readonly sevenZipPath: string;
  private readonly sevenZipRunner: NonNullable<SafeArchiveUnpackerOptions['sevenZipRunner']>;
  private readonly recycler: Pick<RecycleBinAdapter, 'recycle'>;
  private readonly diskGuard: Pick<DiskSpaceGuard, 'assertSufficientSpace'>;
  private readonly passwordVault: UpstreamPasswordVault;
  private readonly safetyLimits: Partial<ArchiveSafetyLimits>;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly skipMultiVolumeTopologyCheck: boolean;

  constructor(options: SafeArchiveUnpackerOptions = {}) {
    this.db = options.db ?? databaseManager.connection;
    this.explicitGalleryRoot = options.galleryRoot;
    this.fallbackGalleryRoot = options.galleryRoot ?? appConfig.galleryRoot;
    this.explicitProcessingRoot = options.processingRoot;
    this.explicitWaitingRoot = options.waitingRoot;
    this.explicitInboxRoot = options.inboxRoot;
    this.sevenZipPath = options.sevenZipPath ?? trustedSevenZip.executable;
    this.sevenZipRunner =
      options.sevenZipRunner ?? ((requested, args, timeout, runOpts) => trustedSevenZip.run(requested, args, timeout, runOpts));
    this.recycler = options.recycler ?? recycleBinAdapter;
    this.diskGuard = options.diskGuard ?? diskSpaceGuard;
    this.passwordVault = options.passwordVault ?? new UpstreamPasswordVault(this.db);
    this.safetyLimits = {
      ...UPSTREAM_UNPACK_SAFETY_LIMITS,
      ...(options.safetyLimits ?? {})
    };
    this.sleepFn = options.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.skipMultiVolumeTopologyCheck = options.skipMultiVolumeTopologyCheck ?? false;
  }

  private readPrimaryVolumeRow(): {
    id: number;
    root_path: string;
    waiting_root_path: string | null;
    processing_root_path: string | null;
  } | null {
    if (!tableExists(this.db, 'storage_volumes')) return null;
    if (!tableHasColumn(this.db, 'storage_volumes', 'is_primary')) return null;
    const hasWaitingRoot = tableHasColumn(this.db, 'storage_volumes', 'waiting_root_path');
    const hasProcessingRoot = tableHasColumn(this.db, 'storage_volumes', 'processing_root_path');
    const row = this.db
      .prepare(
        `SELECT id,
                root_path,
                ${hasWaitingRoot ? 'waiting_root_path' : 'NULL AS waiting_root_path'},
                ${hasProcessingRoot ? 'processing_root_path' : 'NULL AS processing_root_path'}
         FROM storage_volumes
         WHERE is_primary = 1
         LIMIT 1`
      )
      .get() as
      | {
          id: number;
          root_path: string;
          waiting_root_path: string | null;
          processing_root_path: string | null;
        }
      | undefined;
    return row ?? null;
  }

  private resolveEffectiveGalleryRoot(
    primaryRow: ReturnType<SafeArchiveUnpacker['readPrimaryVolumeRow']> = this.readPrimaryVolumeRow()
  ): string {
    if (this.explicitGalleryRoot) {
      return path.normalize(this.explicitGalleryRoot);
    }
    if (
      primaryRow &&
      typeof primaryRow.root_path === 'string' &&
      primaryRow.root_path.trim().length > 0 &&
      primaryRow.root_path.trim() !== PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER
    ) {
      return path.normalize(primaryRow.root_path.trim());
    }
    return path.normalize(this.fallbackGalleryRoot);
  }

  private readStoredSettings(effectiveGalleryRoot = this.resolveEffectiveGalleryRoot()): {
    unpackInboxRoot: string;
    fileStableSeconds: number;
  } {
    const fallbackRoot = deriveSiblingDir('cos待入库-原始', effectiveGalleryRoot);
    const row = this.db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(UPSTREAM_UNPACK_SETTINGS_SETTING_KEY) as { value?: string } | undefined;
    if (!row?.value) {
      return { unpackInboxRoot: fallbackRoot, fileStableSeconds: 5 };
    }
    try {
      const parsed = JSON.parse(row.value) as { unpackInboxRoot?: unknown; fileStableSeconds?: unknown };
      const unpackInboxRoot =
        typeof parsed.unpackInboxRoot === 'string' && parsed.unpackInboxRoot.trim().length > 0
          ? path.normalize(parsed.unpackInboxRoot.trim())
          : fallbackRoot;
      const fileStableSeconds =
        typeof parsed.fileStableSeconds === 'number' &&
        Number.isInteger(parsed.fileStableSeconds) &&
        parsed.fileStableSeconds >= 0 &&
        parsed.fileStableSeconds <= 3600
          ? parsed.fileStableSeconds
          : 5;
      return { unpackInboxRoot, fileStableSeconds };
    } catch {
      return { unpackInboxRoot: fallbackRoot, fileStableSeconds: 5 };
    }
  }

  private resolveTargetVolumeId(
    primaryRow: ReturnType<SafeArchiveUnpacker['readPrimaryVolumeRow']> = this.readPrimaryVolumeRow()
  ): number {
    if (!this.explicitGalleryRoot) {
      if (primaryRow && Number.isSafeInteger(Number(primaryRow.id)) && Number(primaryRow.id) > 0) {
        return Number(primaryRow.id);
      }
      return PRIMARY_VOLUME_ID;
    }
    const matched = resolveVolumeIdByRootPath(this.db, this.explicitGalleryRoot);
    return matched.matched ? matched.volumeId : PRIMARY_VOLUME_ID;
  }

  private resolveWaitingRoot(
    primaryRow: ReturnType<SafeArchiveUnpacker['readPrimaryVolumeRow']> = this.readPrimaryVolumeRow(),
    effectiveGalleryRoot = this.resolveEffectiveGalleryRoot(primaryRow)
  ): string {
    if (this.explicitWaitingRoot) return path.normalize(this.explicitWaitingRoot);
    if (
      !this.explicitGalleryRoot &&
      primaryRow &&
      typeof primaryRow.waiting_root_path === 'string' &&
      primaryRow.waiting_root_path.trim().length > 0
    ) {
      return path.normalize(primaryRow.waiting_root_path.trim());
    }
    const row = this.db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(LOCAL_ADMISSION_WAITING_ROOT_SETTING_KEY) as { value?: string } | undefined;
    if (row?.value && row.value.trim().length > 0) {
      return path.normalize(row.value.trim());
    }
    return deriveSiblingDir('cos等待入库', effectiveGalleryRoot);
  }

  private resolveProcessingRoot(
    primaryRow: ReturnType<SafeArchiveUnpacker['readPrimaryVolumeRow']> = this.readPrimaryVolumeRow(),
    effectiveGalleryRoot = this.resolveEffectiveGalleryRoot(primaryRow)
  ): string {
    if (this.explicitProcessingRoot) return path.normalize(this.explicitProcessingRoot);
    if (
      !this.explicitGalleryRoot &&
      primaryRow &&
      typeof primaryRow.processing_root_path === 'string' &&
      primaryRow.processing_root_path.trim().length > 0
    ) {
      return path.normalize(primaryRow.processing_root_path.trim());
    }
    try {
      const raw = this.db
        .prepare("SELECT value FROM app_settings WHERE key = 'local_ingest.settings'")
        .get() as { value?: string } | undefined;
      if (raw?.value) {
        const parsed = JSON.parse(raw.value) as { processingRoot?: unknown };
        if (typeof parsed.processingRoot === 'string' && parsed.processingRoot.trim().length > 0) {
          return path.normalize(parsed.processingRoot.trim());
        }
      }
    } catch {
      // Fallback below.
    }
    return deriveSiblingDir('cos处理中', effectiveGalleryRoot);
  }

  private resolveLegacyInboxRoot(effectiveGalleryRoot = this.resolveEffectiveGalleryRoot()): string {
    if (this.explicitInboxRoot) return path.normalize(this.explicitInboxRoot);
    try {
      const raw = this.db
        .prepare("SELECT value FROM app_settings WHERE key = 'local_ingest.settings'")
        .get() as { value?: string } | undefined;
      if (raw?.value) {
        const parsed = JSON.parse(raw.value) as { inboxRoot?: unknown };
        if (typeof parsed.inboxRoot === 'string' && parsed.inboxRoot.trim().length > 0) {
          return path.normalize(parsed.inboxRoot.trim());
        }
      }
    } catch {
      // Fallback below.
    }
    return deriveSiblingDir('cos待入库', effectiveGalleryRoot);
  }

  private readVolumesPathSignature(): string {
    if (!tableExists(this.db, 'storage_volumes')) return '';
    const hasIsPrimary = tableHasColumn(this.db, 'storage_volumes', 'is_primary');
    const hasIsEnabled = tableHasColumn(this.db, 'storage_volumes', 'is_enabled');
    const hasWaitingRoot = tableHasColumn(this.db, 'storage_volumes', 'waiting_root_path');
    const hasProcessingRoot = tableHasColumn(this.db, 'storage_volumes', 'processing_root_path');
    const rows = this.db
      .prepare(
        `SELECT id,
                ${hasIsPrimary ? 'is_primary' : '0 AS is_primary'},
                ${hasIsEnabled ? 'is_enabled' : '1 AS is_enabled'},
                root_path,
                ${hasWaitingRoot ? 'waiting_root_path' : 'NULL AS waiting_root_path'},
                ${hasProcessingRoot ? 'processing_root_path' : 'NULL AS processing_root_path'}
         FROM storage_volumes
         ORDER BY id ASC`
      )
      .all() as Array<{
      id: number;
      is_primary: number | null;
      is_enabled: number | null;
      root_path: string | null;
      waiting_root_path: string | null;
      processing_root_path: string | null;
    }>;
    const norm = (val: string | null | undefined) => {
      if (typeof val !== 'string' || val.trim().length === 0) return '';
      if (val.trim() === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER) return PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER;
      return this.foldPath(path.resolve(val.trim()));
    };
    return rows
      .map(
        (r) =>
          `${Number(r.id)}|${Number(r.is_primary ?? 0)}|${Number(r.is_enabled ?? 1)}|${norm(r.root_path)}|${norm(r.waiting_root_path)}|${norm(r.processing_root_path)}`
      )
      .join('\n');
  }

  private resolveLiveRootSnapshot(): {
    galleryRoot: string;
    unpackInboxRoot: string;
    processingRoot: string;
    waitingRoot: string;
    legacyInboxRoot: string;
    fileStableSeconds: number;
    targetVolumeId: number;
    volumesPathSignature: string;
  } {
    const primaryRow = this.readPrimaryVolumeRow();
    const galleryRoot = this.resolveEffectiveGalleryRoot(primaryRow);
    const stored = this.readStoredSettings(galleryRoot);
    return {
      galleryRoot,
      unpackInboxRoot: stored.unpackInboxRoot,
      processingRoot: this.resolveProcessingRoot(primaryRow, galleryRoot),
      waitingRoot: this.resolveWaitingRoot(primaryRow, galleryRoot),
      legacyInboxRoot: this.resolveLegacyInboxRoot(galleryRoot),
      fileStableSeconds: stored.fileStableSeconds,
      targetVolumeId: this.resolveTargetVolumeId(primaryRow),
      volumesPathSignature: this.readVolumesPathSignature()
    };
  }

  private hasLiveRootSnapshotDrifted(
    before: ReturnType<SafeArchiveUnpacker['resolveLiveRootSnapshot']>,
    after: ReturnType<SafeArchiveUnpacker['resolveLiveRootSnapshot']>
  ): boolean {
    if (before.targetVolumeId !== after.targetVolumeId) return true;
    if (before.volumesPathSignature !== after.volumesPathSignature) return true;
    return (
      this.foldPath(path.resolve(before.galleryRoot)) !== this.foldPath(path.resolve(after.galleryRoot)) ||
      this.foldPath(path.resolve(before.unpackInboxRoot)) !== this.foldPath(path.resolve(after.unpackInboxRoot)) ||
      this.foldPath(path.resolve(before.processingRoot)) !== this.foldPath(path.resolve(after.processingRoot)) ||
      this.foldPath(path.resolve(before.waitingRoot)) !== this.foldPath(path.resolve(after.waitingRoot)) ||
      this.foldPath(path.resolve(before.legacyInboxRoot)) !== this.foldPath(path.resolve(after.legacyInboxRoot))
    );
  }

  private assertUnpackTopology(
    unpackInboxRoot: string,
    liveSnapshot?: ReturnType<SafeArchiveUnpacker['resolveLiveRootSnapshot']>
  ): void {
    const snap = liveSnapshot ?? this.resolveLiveRootSnapshot();
    const processingRoot = snap.processingRoot;
    const waitingRoot = snap.waitingRoot;
    const inboxRoot = snap.legacyInboxRoot;
    const snapshot = buildAppStorageTopologySnapshot({
      galleryRoot: snap.galleryRoot,
      inboxRoot,
      unpackInboxRoot,
      processingRoot,
      waitingRoot
    });
    assertValidStorageTopology(snapshot);

    if (!this.skipMultiVolumeTopologyCheck && tableExists(this.db, 'storage_volumes')) {
      const rows = this.db
        .prepare(
          'SELECT id, slug, display_name, root_path, is_enabled, waiting_root_path, processing_root_path FROM storage_volumes ORDER BY id ASC'
        )
        .all() as Array<{
        id: number;
        slug: string;
        display_name: string;
        root_path: string;
        is_enabled: number;
        waiting_root_path: string | null;
        processing_root_path: string | null;
      }>;
      const hydrated: StorageTopologyVolumeInput[] = rows
        .filter((r) => r.root_path && r.root_path !== PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER)
        .map((r) => ({
          volumeId: r.id,
          slug: r.slug,
          label: r.display_name,
          rootPath: r.root_path,
          isEnabled: r.is_enabled === 1,
          waitingRootPath: r.waiting_root_path,
          processingRootPath: r.processing_root_path
        }));
      if (hydrated.length > 1) {
        const result = validateStorageTopologyV2({
          volumes: hydrated,
          dataRoot: snapshot.dataRoot,
          dbDir: snapshot.dbDir,
          dbPath: appConfig.databasePath,
          thumbnailsDir: snapshot.thumbnailsDir,
          previewsDir: snapshot.previewsDir,
          privateDir: snapshot.privateDir,
          catalogDir: snapshot.catalogDir,
          scanErrorReportDir: snapshot.scanErrorReportDir,
          backupRoot: snapshot.backupRoot,
          globalInboxRoot: snapshot.inboxRoot,
          globalUnpackInboxRoot: snapshot.unpackInboxRoot,
          globalProcessingRoot: snapshot.processingRoot,
          globalWaitingRoot: snapshot.waitingRoot
        });
        if (!result.ok) {
          throw new StorageTopologyError(result.issues);
        }
      }
    }
  }

  getSettings(): UpstreamUnpackSettingsView {
    const snap = this.resolveLiveRootSnapshot();
    return {
      unpackInboxRoot: snap.unpackInboxRoot,
      processingRoot: snap.processingRoot,
      waitingRoot: snap.waitingRoot,
      galleryRoot: snap.galleryRoot,
      fileStableSeconds: snap.fileStableSeconds,
      sevenZipPath: this.sevenZipPath
    };
  }

  saveSettings(rawInput: unknown): UpstreamUnpackSettingsView {
    const parsed = saveUnpackSettingsSchema.parse(rawInput);
    const normalizedRoot = normalizeAbsoluteLocalIngestPath(parsed.unpackInboxRoot, 'unpackInboxRoot');
    const snap = this.resolveLiveRootSnapshot();
    this.assertUnpackTopology(normalizedRoot, snap);
    const next = {
      unpackInboxRoot: normalizedRoot,
      fileStableSeconds: parsed.fileStableSeconds ?? snap.fileStableSeconds
    };
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value)
         VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(UPSTREAM_UNPACK_SETTINGS_SETTING_KEY, JSON.stringify(next));
    return this.getSettings();
  }

  async validateEnvironment(): Promise<UpstreamUnpackValidationView> {
    const snap = this.resolveLiveRootSnapshot();
    const settings: UpstreamUnpackSettingsView = {
      unpackInboxRoot: snap.unpackInboxRoot,
      processingRoot: snap.processingRoot,
      waitingRoot: snap.waitingRoot,
      galleryRoot: snap.galleryRoot,
      fileStableSeconds: snap.fileStableSeconds,
      sevenZipPath: this.sevenZipPath
    };
    const errors: string[] = [];

    const topology = validateStorageTopology(
      buildAppStorageTopologySnapshot({
        galleryRoot: snap.galleryRoot,
        inboxRoot: snap.legacyInboxRoot,
        unpackInboxRoot: settings.unpackInboxRoot,
        processingRoot: settings.processingRoot,
        waitingRoot: settings.waitingRoot
      })
    );
    if (!topology.ok) {
      for (const issue of topology.issues) errors.push(issue.sanitizedMessage);
    }

    const [unpackInboxRoot, processingRoot, waitingRoot, sevenZip] = await Promise.all([
      inspectDirectoryCheck(settings.unpackInboxRoot, false),
      inspectDirectoryCheck(settings.processingRoot, topology.ok),
      inspectDirectoryCheck(settings.waitingRoot, false),
      this.validateSevenZip()
    ]);

    const paths = { unpackInboxRoot, processingRoot, waitingRoot };
    const volumes = new Set(Object.values(paths).map((entry) => entry.volume));
    const sameVolume = volumes.size === 1 && !volumes.has('');

    if (!unpackInboxRoot.exists || !unpackInboxRoot.readable) errors.push('原始压缩包目录不存在或不可读');
    if (!processingRoot.exists || !processingRoot.writable) errors.push('解包工作目录不可写');
    if (!waitingRoot.exists || !waitingRoot.writable) errors.push('等待区目录不存在或不可写');
    if (!sameVolume) errors.push('原始压缩包区、解包工作区与等待区必须位于同一磁盘卷以支持零拷贝原子移动');
    if (!sevenZip.valid) errors.push(`7-Zip 不可用：${sevenZip.error ?? '校验失败'}`);

    const passwordCountsBySource: Record<string, number> = {};
    for (const entry of this.passwordVault.listEntries()) {
      passwordCountsBySource[entry.source] = (passwordCountsBySource[entry.source] ?? 0) + 1;
    }

    return {
      valid: errors.length === 0,
      sameVolume,
      sevenZip,
      paths,
      passwordCountsBySource,
      errors
    };
  }

  private async validateSevenZip(): Promise<{ valid: boolean; version: string | null; error: string | null }> {
    try {
      const result = await this.sevenZipRunner(this.sevenZipPath, ['i'], 10_000);
      if (result.code !== 0) {
        return { valid: false, version: null, error: '7-Zip returned a non-zero exit code' };
      }
      const version =
        result.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => /^7-Zip\b/i.test(line)) ?? null;
      return { valid: true, version, error: null };
    } catch (error) {
      return { valid: false, version: null, error: error instanceof Error ? error.message : 'Unable to run 7-Zip' };
    }
  }

  private listRegisteredSources(): string[] {
    const sources = new Set<string>(DEFAULT_REGISTERED_SOURCES);
    for (const adapter of listRegisteredUpstreamAdapters()) {
      const normalized = adapter.source?.trim().toLowerCase();
      if (normalized) sources.add(normalized);
    }
    if (tableExists(this.db, 'upstream_sources')) {
      const rows = this.db.prepare('SELECT source FROM upstream_sources').all() as Array<{ source: string }>;
      for (const row of rows) {
        const normalized = row.source?.trim().toLowerCase();
        if (normalized) sources.add(normalized);
      }
    }
    return [...sources];
  }

  private buildCreatorLookup(): Map<string, { id: number; canonicalName: string }> {
    const map = new Map<string, { id: number; canonicalName: string }>();
    const creators = this.db
      .prepare('SELECT id, canonical_name FROM archive_catalog_creators WHERE is_active = 1')
      .all() as Array<{ id: number; canonical_name: string }>;
    for (const c of creators) {
      const entry = { id: Number(c.id), canonicalName: c.canonical_name };
      map.set(normalizeCreatorIdentity(c.canonical_name), entry);
      map.set(normalizeCreatorIdentity(sanitizeCloudSegment(c.canonical_name)), entry);
    }
    const aliases = this.db
      .prepare(
        `SELECT a.creator_id, a.alias, c.canonical_name
         FROM archive_catalog_creator_aliases a
         JOIN archive_catalog_creators c ON c.id = a.creator_id
         WHERE c.is_active = 1`
      )
      .all() as Array<{ creator_id: number; alias: string; canonical_name: string }>;
    for (const a of aliases) {
      const key = normalizeCreatorIdentity(a.alias);
      if (!map.has(key)) {
        map.set(key, { id: Number(a.creator_id), canonicalName: a.canonical_name });
      }
    }
    return map;
  }

  private foldPath(value: string): string {
    const norm = path.normalize(value);
    return process.platform === 'win32' ? norm.toLocaleLowerCase() : norm;
  }

  async scanInbox(): Promise<UpstreamUnpackScanResult> {
    const settings = this.getSettings();
    const inboxRoot = settings.unpackInboxRoot;
    if (!(await pathExists(inboxRoot))) {
      return { unpackInboxRoot: inboxRoot, exists: false, stagingItems: [], manualItems: [], ignoredItems: [] };
    }

    const canonicalRoot = await canonicalizeLocalIngestPath(inboxRoot);
    const registeredSources = this.listRegisteredSources();
    const creatorLookup = this.buildCreatorLookup();

    // Index existing unpack jobs by canonical path so already unpacked/ingested files are clearly marked,
    // and track unresolved UNPACK_PUBLISH_NEEDS_REVIEW jobs (latest job per path/task, or any row still
    // carrying unconverged runtime_proof.publishIntent) so scanInbox never demotes them into manualItems
    // while superseded historical rows without publishIntent never permanently poison newer runs.
    const existingJobsByPath = new Map<string, { id: number; status: UpstreamUnpackJobStatus; errorCode: string | null }>();
    const seenLatestByStagingTaskId = new Set<number>();
    const seenLatestByEntryId = new Set<number>();
    const needsReviewPaths = new Set<string>();
    const needsReviewStagingTaskIds = new Set<number>();
    const needsReviewEntryIds = new Set<number>();
    if (tableExists(this.db, 'upstream_unpack_jobs')) {
      const jobs = this.db
        .prepare('SELECT id, source_archive_path, status, error_code, staging_task_id, entry_id FROM upstream_unpack_jobs ORDER BY id DESC')
        .all() as Array<{
        id: number;
        source_archive_path: string;
        status: UpstreamUnpackJobStatus;
        error_code: string | null;
        staging_task_id: number | null;
        entry_id: number | null;
      }>;
      for (const job of jobs) {
        const key = this.foldPath(job.source_archive_path);
        const isLatestForPath = !existingJobsByPath.has(key);
        if (isLatestForPath) {
          existingJobsByPath.set(key, { id: Number(job.id), status: job.status, errorCode: job.error_code ?? null });
        }
        const taskId = job.staging_task_id === null ? null : Number(job.staging_task_id);
        const isLatestForTask = taskId !== null && !seenLatestByStagingTaskId.has(taskId);
        if (isLatestForTask) {
          seenLatestByStagingTaskId.add(taskId);
        }
        const rowEntryId = job.entry_id === null ? null : Number(job.entry_id);
        const isLatestForEntry = rowEntryId !== null && !seenLatestByEntryId.has(rowEntryId);
        if (isLatestForEntry) {
          seenLatestByEntryId.add(rowEntryId);
        }
        if (job.status === 'failed' && job.error_code === 'UNPACK_PUBLISH_NEEDS_REVIEW') {
          const needsIntentCheck =
            !isLatestForPath ||
            (taskId !== null && !isLatestForTask) ||
            (rowEntryId !== null && !isLatestForEntry);
          const hasUnconvergedIntent = needsIntentCheck
            ? Boolean(readUpstreamUnpackRuntimeProof(this.db, Number(job.id))?.publishIntent)
            : false;
          if (isLatestForPath || hasUnconvergedIntent) {
            needsReviewPaths.add(key);
          }
          if (taskId !== null && (isLatestForTask || hasUnconvergedIntent)) {
            needsReviewStagingTaskIds.add(taskId);
          }
          if (rowEntryId !== null && (isLatestForEntry || hasUnconvergedIntent)) {
            needsReviewEntryIds.add(rowEntryId);
          }
        }
      }
    }

    // Index all non-cancelled staging tasks by canonical batchId::source::creatorId::normalizedFilename
    // into arrays so legacy same-order collisions are NEVER silently overwritten by max task ID.
    type TaskMatchRow = {
      id: number;
      batch_id: string;
      subscription_id: number;
      entry_id: number;
      creator_id: number;
      creator_name: string;
      source: string;
      source_order: number | null;
      expected_remote_filename: string;
      status: string;
      clean_title: string;
    };
    const taskLookup = new Map<string, TaskMatchRow[]>();
    const orderTaskLookup = new Map<string, TaskMatchRow[]>();
    const knownBatchIds = new Set<string>();
    if (tableExists(this.db, 'upstream_staging_batches') && tableExists(this.db, 'upstream_staging_tasks')) {
      const batches = this.db.prepare('SELECT id FROM upstream_staging_batches').all() as Array<{ id: string }>;
      for (const b of batches) knownBatchIds.add(b.id);

      const tasks = this.db
        .prepare(
          `SELECT t.id, t.batch_id, t.subscription_id, t.entry_id, t.creator_id, c.canonical_name AS creator_name,
                  t.source, t.source_order, t.expected_remote_filename, t.status, e.clean_title
           FROM upstream_staging_tasks t
           JOIN archive_catalog_creators c ON c.id = t.creator_id
           JOIN upstream_catalog_entries e ON e.id = t.entry_id
           WHERE t.status <> 'cancelled'
           ORDER BY t.id ASC`
        )
        .all() as TaskMatchRow[];
      for (const t of tasks) {
        const key = buildStagingBatchFilenameKey(t.batch_id, t.source, Number(t.creator_id), t.expected_remote_filename);
        const bucket = taskLookup.get(key) ?? [];
        bucket.push(t);
        taskLookup.set(key, bucket);

        const numericOrder = t.source_order == null ? null : Number(t.source_order);
        if (hasValidStageableSourceOrder(numericOrder)) {
          const orderKey = `${t.batch_id}::${t.source.trim().toLowerCase()}::${Number(t.creator_id)}::${numericOrder}`;
          const orderBucket = orderTaskLookup.get(orderKey) ?? [];
          orderBucket.push(t);
          orderTaskLookup.set(orderKey, orderBucket);
        }
      }
    }

    const resolveMatchingBatchTasks = (
      batchId: string,
      source: string,
      creatorId: number,
      filename: string
    ): TaskMatchRow[] => {
      const exactKey = buildStagingBatchFilenameKey(batchId, source, creatorId, filename);
      const exactMatches = taskLookup.get(exactKey) ?? [];
      const fallbackOrder = extractBoundedStagingArchiveOrder(source, filename);
      const orderMatches =
        fallbackOrder !== null
          ? (orderTaskLookup.get(`${batchId}::${source.trim().toLowerCase()}::${creatorId}::${fallbackOrder}`) ?? []).filter(
              (task) =>
                hasValidStageableSourceOrder(task.source_order == null ? null : Number(task.source_order)) &&
                matchBoundedStagingArchiveFilename(task.source, Number(task.source_order), filename)
            )
          : [];
      if (orderMatches.length === 0) return exactMatches;
      if (exactMatches.length === 0) return orderMatches;
      const mergedById = new Map<number, TaskMatchRow>();
      for (const t of exactMatches) mergedById.set(Number(t.id), t);
      for (const t of orderMatches) mergedById.set(Number(t.id), t);
      return [...mergedById.values()].sort((a, b) => Number(a.id) - Number(b.id));
    };

    const stagingItems: ScannedStagingArchiveItem[] = [];
    const manualItems: ScannedManualArchiveItem[] = [];
    const ignoredItems: ScannedIgnoredItem[] = [];

    const probeArchiveFile = async (
      fullPath: string,
      relativePath: string,
      filename: string
    ): Promise<{ stat: fsSync.Stats; magic: DetectedArchiveMagicFormat } | null> => {
      if (isTemporaryDownloadFilename(filename)) {
        ignoredItems.push({ relativePath, reason: 'temporary_download' });
        return null;
      }
      let stat: fsSync.Stats;
      try {
        stat = await fs.lstat(fullPath);
      } catch {
        ignoredItems.push({ relativePath, reason: 'unreadable' });
        return null;
      }
      if (stat.isSymbolicLink()) {
        ignoredItems.push({ relativePath, reason: 'symlink' });
        return null;
      }
      if (!stat.isFile()) return null;
      let magic: DetectedArchiveMagicFormat | null = null;
      try {
        magic = await detectArchiveMagicFile(fullPath);
      } catch {
        ignoredItems.push({ relativePath, reason: 'unreadable' });
        return null;
      }
      if (!magic) {
        ignoredItems.push({ relativePath, reason: 'non_archive' });
        return null;
      }
      return { stat, magic };
    };

    const classifyFile = async (
      fullPath: string,
      relativePath: string,
      filename: string,
      manualHint?: { source: string; creatorDirName: string; creator?: { id: number; canonicalName: string } }
    ) => {
      const probed = await probeArchiveFile(fullPath, relativePath, filename);
      if (!probed) return;
      const { stat, magic } = probed;

      const foldedFullPath = this.foldPath(fullPath);
      const existingJob = existingJobsByPath.get(foldedFullPath) ?? null;
      const alreadyProcessed = Boolean(existingJob && (existingJob.status === 'unpacked' || existingJob.status === 'ingested'));

      if (needsReviewPaths.has(foldedFullPath)) {
        ignoredItems.push({ relativePath, reason: 'publish_needs_review' });
        return;
      }

      manualItems.push({
        kind: 'manual',
        archivePath: fullPath,
        relativePath,
        archiveName: filename,
        size: stat.size,
        mtimeMs: Math.trunc(stat.mtimeMs),
        magicFormat: magic,
        inferredSource: manualHint?.source ?? null,
        inferredCreatorDirName: manualHint?.creatorDirName ?? null,
        inferredCreatorId: manualHint?.creator?.id ?? null,
        inferredCreatorName: manualHint?.creator?.canonicalName ?? null,
        alreadyProcessed,
        existingJobId: existingJob?.id ?? null,
        existingJobStatus: existingJob?.status ?? null
      });
    };

    const classifyBatchCreatorFiles = async (
      files: Array<{ fullPath: string; relativePath: string; filename: string }>,
      batchContext: { batchId: string; source: string; creatorDirName: string; creator?: { id: number; canonicalName: string } }
    ) => {
      type ProbedBatchFile = {
        fullPath: string;
        relativePath: string;
        filename: string;
        stat: fsSync.Stats;
        magic: DetectedArchiveMagicFormat;
        foldedFullPath: string;
        matchedTasks: TaskMatchRow[];
      };

      const probedFiles: ProbedBatchFile[] = [];
      const filesByTaskId = new Map<number, ProbedBatchFile[]>();

      // Phase 1: Probe all valid archives in this batch creator dir and map every taskId -> matching files
      // (both exact filename and bounded symmetric fallback) so multi-file collisions fail CLOSED.
      for (const file of files) {
        const probed = await probeArchiveFile(file.fullPath, file.relativePath, file.filename);
        if (!probed) continue;
        const foldedFullPath = this.foldPath(file.fullPath);
        const matchedTasks = batchContext.creator
          ? resolveMatchingBatchTasks(batchContext.batchId, batchContext.source, batchContext.creator.id, file.filename)
          : [];
        const item: ProbedBatchFile = {
          ...file,
          stat: probed.stat,
          magic: probed.magic,
          foldedFullPath,
          matchedTasks
        };
        probedFiles.push(item);
        for (const task of matchedTasks) {
          const taskId = Number(task.id);
          const list = filesByTaskId.get(taskId) ?? [];
          list.push(item);
          filesByTaskId.set(taskId, list);
        }
      }

      // Phase 2: Emit staging, needs_review, ambiguous manual, or regular manual items.
      for (const item of probedFiles) {
        const existingJob = existingJobsByPath.get(item.foldedFullPath) ?? null;
        const alreadyProcessed = Boolean(
          existingJob && (existingJob.status === 'unpacked' || existingJob.status === 'ingested')
        );
        const matchedTaskHasNeedsReview = item.matchedTasks.some(
          (t) => needsReviewStagingTaskIds.has(Number(t.id)) || needsReviewEntryIds.has(Number(t.entry_id))
        );
        if (needsReviewPaths.has(item.foldedFullPath) || matchedTaskHasNeedsReview) {
          ignoredItems.push({ relativePath: item.relativePath, reason: 'publish_needs_review' });
          continue;
        }

        const multiTaskCollision = item.matchedTasks.length > 1;
        const singleTask = item.matchedTasks.length === 1 ? item.matchedTasks[0]! : null;
        const competingFiles = singleTask ? (filesByTaskId.get(Number(singleTask.id)) ?? []) : [];
        const multiFileCollision = Boolean(singleTask && competingFiles.length > 1);

        if (multiTaskCollision || multiFileCollision) {
          const ambiguousTasks = item.matchedTasks;
          const ambiguousReason = multiTaskCollision
            ? `批次 ${batchContext.batchId} 中存在 ${ambiguousTasks.length} 条非取消暂存任务（${ambiguousTasks.map((t) => `#${Number(t.id)}`).join('、')}）共用目标文件「${item.filename}」，已禁止自动按批次匹配与核销，请先核实压缩包内容后再手工处理。`
            : `批次 ${batchContext.batchId} 中暂存任务 #${Number(singleTask!.id)}（期望「${singleTask!.expected_remote_filename}」）在本地目录同时命中 ${competingFiles.length} 个归档文件（${competingFiles.map((f) => f.filename).join('、')}），已禁止自动按批次匹配与核销，请先保留唯一有效文件或改用手工核对。`;
          manualItems.push({
            kind: 'manual',
            archivePath: item.fullPath,
            relativePath: item.relativePath,
            archiveName: item.filename,
            size: item.stat.size,
            mtimeMs: Math.trunc(item.stat.mtimeMs),
            magicFormat: item.magic,
            inferredSource: batchContext.source,
            inferredCreatorDirName: batchContext.creatorDirName,
            inferredCreatorId: batchContext.creator?.id ?? null,
            inferredCreatorName: batchContext.creator?.canonicalName ?? null,
            alreadyProcessed,
            existingJobId: existingJob?.id ?? null,
            existingJobStatus: existingJob?.status ?? null,
            ambiguousTarget: true,
            ambiguousBatchId: batchContext.batchId,
            ambiguousTaskIds: ambiguousTasks.map((t) => Number(t.id)),
            ambiguousEntryIds: [...new Set(ambiguousTasks.map((t) => Number(t.entry_id)))],
            ambiguousTasks: ambiguousTasks.map((t) => ({
              taskId: Number(t.id),
              entryId: Number(t.entry_id),
              sourceOrder: t.source_order == null ? null : Number(t.source_order),
              entryTitle: t.clean_title,
              stagingStatus: t.status
            })),
            ambiguousReason
          });
          continue;
        }

        if (singleTask && singleTask.status !== 'failed') {
          stagingItems.push({
            kind: 'staging',
            archivePath: item.fullPath,
            relativePath: item.relativePath,
            archiveName: item.filename,
            size: item.stat.size,
            mtimeMs: Math.trunc(item.stat.mtimeMs),
            magicFormat: item.magic,
            batchId: batchContext.batchId,
            source: singleTask.source,
            creatorDirName: batchContext.creatorDirName,
            creatorId: singleTask.creator_id,
            creatorName: singleTask.creator_name,
            stagingTaskId: Number(singleTask.id),
            subscriptionId: Number(singleTask.subscription_id),
            entryId: Number(singleTask.entry_id),
            sourceOrder: singleTask.source_order == null ? null : Number(singleTask.source_order),
            entryTitle: singleTask.clean_title,
            stagingStatus: singleTask.status,
            alreadyProcessed,
            existingJobId: existingJob?.id ?? null,
            existingJobStatus: existingJob?.status ?? null
          });
          continue;
        }

        manualItems.push({
          kind: 'manual',
          archivePath: item.fullPath,
          relativePath: item.relativePath,
          archiveName: item.filename,
          size: item.stat.size,
          mtimeMs: Math.trunc(item.stat.mtimeMs),
          magicFormat: item.magic,
          inferredSource: batchContext.source,
          inferredCreatorDirName: batchContext.creatorDirName,
          inferredCreatorId: batchContext.creator?.id ?? null,
          inferredCreatorName: batchContext.creator?.canonicalName ?? null,
          alreadyProcessed,
          existingJobId: existingJob?.id ?? null,
          existingJobStatus: existingJob?.status ?? null
        });
      }
    };

    const topEntries = (await fs.readdir(canonicalRoot, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name, 'zh-Hans-CN')
    );

    for (const top of topEntries) {
      const topPath = path.join(canonicalRoot, top.name);
      const topStat = await fs.lstat(topPath).catch(() => null);
      if (!topStat || topStat.isSymbolicLink()) {
        if (topStat?.isSymbolicLink()) ignoredItems.push({ relativePath: top.name, reason: 'symlink' });
        continue;
      }
      if (topStat.isFile()) {
        await classifyFile(topPath, top.name, top.name);
        continue;
      }
      if (!topStat.isDirectory()) continue;

      const isManualDir = top.name.toLowerCase() === 'manual';
      const children = (await fs.readdir(topPath, { withFileTypes: true })).sort((a, b) =>
        a.name.localeCompare(b.name, 'zh-Hans-CN')
      );

      for (const child of children) {
        const childPath = path.join(topPath, child.name);
        const childRel = `${top.name}/${child.name}`;
        const childStat = await fs.lstat(childPath).catch(() => null);
        if (!childStat || childStat.isSymbolicLink()) {
          if (childStat?.isSymbolicLink()) ignoredItems.push({ relativePath: childRel, reason: 'symlink' });
          continue;
        }
        if (childStat.isFile()) {
          const parsedTop = parseSourcePrefixedCreatorDir(top.name, registeredSources);
          const creator = parsedTop
            ? creatorLookup.get(normalizeCreatorIdentity(parsedTop.creatorName))
            : creatorLookup.get(normalizeCreatorIdentity(top.name));
          await classifyFile(
            childPath,
            childRel,
            child.name,
            parsedTop
              ? { source: parsedTop.source, creatorDirName: parsedTop.creatorName, creator }
              : creator
                ? { source: '', creatorDirName: top.name, creator }
                : undefined
          );
          continue;
        }
        if (!childStat.isDirectory()) continue;

        const parsedCreatorDir = parseSourcePrefixedCreatorDir(child.name, registeredSources);
        const creator = parsedCreatorDir
          ? creatorLookup.get(normalizeCreatorIdentity(parsedCreatorDir.creatorName))
          : creatorLookup.get(normalizeCreatorIdentity(child.name));

        const grandChildren = (await fs.readdir(childPath, { withFileTypes: true })).sort((a, b) =>
          a.name.localeCompare(b.name, 'zh-Hans-CN')
        );

        if (!isManualDir && parsedCreatorDir && knownBatchIds.has(top.name)) {
          const batchLeafFiles: Array<{ fullPath: string; relativePath: string; filename: string }> = [];
          for (const leaf of grandChildren) {
            const leafPath = path.join(childPath, leaf.name);
            const leafRel = `${childRel}/${leaf.name}`;
            const leafStat = await fs.lstat(leafPath).catch(() => null);
            if (!leafStat || leafStat.isSymbolicLink()) {
              if (leafStat?.isSymbolicLink()) ignoredItems.push({ relativePath: leafRel, reason: 'symlink' });
              continue;
            }
            if (!leafStat.isFile()) continue;
            batchLeafFiles.push({ fullPath: leafPath, relativePath: leafRel, filename: leaf.name });
          }
          await classifyBatchCreatorFiles(batchLeafFiles, {
            batchId: top.name,
            source: parsedCreatorDir.source,
            creatorDirName: parsedCreatorDir.creatorName,
            creator
          });
        } else {
          for (const leaf of grandChildren) {
            const leafPath = path.join(childPath, leaf.name);
            const leafRel = `${childRel}/${leaf.name}`;
            const leafStat = await fs.lstat(leafPath).catch(() => null);
            if (!leafStat || leafStat.isSymbolicLink()) {
              if (leafStat?.isSymbolicLink()) ignoredItems.push({ relativePath: leafRel, reason: 'symlink' });
              continue;
            }
            if (!leafStat.isFile()) continue;
            await classifyFile(
              leafPath,
              leafRel,
              leaf.name,
              parsedCreatorDir
                ? { source: parsedCreatorDir.source, creatorDirName: parsedCreatorDir.creatorName, creator }
                : creator
                  ? { source: '', creatorDirName: child.name, creator }
                  : undefined
            );
          }
        }
      }
    }

    return { unpackInboxRoot: inboxRoot, exists: true, stagingItems, manualItems, ignoredItems };
  }

  private async probeAndExtractLayer(options: {
    archivePath: string;
    archiveSize: number;
    magic: DetectedArchiveMagicFormat;
    candidatePasswords: string[];
    canonicalJobWorkDir: string;
    outputDir: string;
    allSecretsForRedaction: string[];
    signal?: AbortSignal;
  }): Promise<{ winningPassword: string }> {
    const {
      archivePath,
      archiveSize,
      magic,
      candidatePasswords,
      canonicalJobWorkDir,
      outputDir,
      allSecretsForRedaction,
      signal
    } = options;
    const typeArgs = sevenZipTypeArgs(magic);
    let winningPassword: string | null = null;
    let lastErrorOutput = '';
    let listingTotalBytes = archiveSize;

    for (const candidate of candidatePasswords) {
      throwIfAborted(signal, 'upstream unpack list');
      const listArgs = ['l', '-slt', '-y', '-sccUTF-8', ...typeArgs, `-p${candidate}`, '--', archivePath];
      let result: ProcessRunResult;
      try {
        result = await this.sevenZipRunner(this.sevenZipPath, listArgs, LIST_TIMEOUT_MS, {
          maxStdoutBytes: SEVEN_ZIP_LIST_MAX_STDOUT_BYTES,
          overflowBehavior: 'abort',
          ...(signal ? { signal } : {})
        });
      } catch (error) {
        if (error instanceof ProcessTimeoutError) {
          throw new SafeArchiveUnpackError('7-Zip 列表检查超时。', 'SEVEN_ZIP_TIMEOUT', 504);
        }
        if (error instanceof ProcessOutputLimitError) {
          throw new ArchiveSafetyError('ARCHIVE_BOMB_DETECTED', '压缩包目录清单超过安全输出上限。', true);
        }
        throw error;
      }

      if (result.code === 0) {
        const safety = assertArchiveListingSafe(result.stdout, archiveSize, this.safetyLimits);
        listingTotalBytes = safety.totalUncompressedBytes;
        winningPassword = candidate;
        break;
      }

      const combined = `${result.stdout}\n${result.stderr}`.trim();
      lastErrorOutput = combined;
      if (isSevenZipPasswordError(combined)) {
        continue;
      }
      throw new SafeArchiveUnpackError(
        `压缩包清单校验失败：${sanitizeSecrets(combined.slice(0, 400), allSecretsForRedaction)}`,
        'ARCHIVE_CORRUPT',
        422
      );
    }

    if (winningPassword === null) {
      const isPasswordNeeded = isSevenZipPasswordError(lastErrorOutput);
      throw new SafeArchiveUnpackError(
        isPasswordNeeded
          ? '密码本中所有候选密码均未通过校验，请在解包台补充正确密码后重试。'
          : `无法打开压缩包：${sanitizeSecrets(lastErrorOutput.slice(0, 400), allSecretsForRedaction)}`,
        isPasswordNeeded ? 'PASSWORD_INVALID' : 'ARCHIVE_CORRUPT',
        422
      );
    }

    throwIfAborted(signal, 'upstream unpack extract');
    await this.diskGuard.assertSufficientSpace({
      targetPath: canonicalJobWorkDir,
      role: 'processingRoot',
      requiredBytes: Math.max(listingTotalBytes, archiveSize)
    });

    await assertPathInsideCanonicalLocalIngestRoot(canonicalJobWorkDir, outputDir, {
      directChild: true,
      code: 'UNSAFE_PROCESSING_ROOT',
      label: 'Unpack layer directory'
    });
    try {
      await fs.mkdir(outputDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
        throw new SafeArchiveUnpackError(
          '解包层级工作目录已存在冲突路径，已中止以防覆盖。',
          'UNPACK_WORKDIR_EXISTS',
          409
        );
      }
      throw error;
    }
    const extractArgs = ['x', '-y', '-sccUTF-8', ...typeArgs, `-p${winningPassword}`, `-o${outputDir}`, '--', archivePath];
    let extractRes: ProcessRunResult;
    try {
      extractRes = await this.sevenZipRunner(
        this.sevenZipPath,
        extractArgs,
        EXTRACTION_TIMEOUT_MS,
        signal ? { signal } : undefined
      );
    } catch (error) {
      if (error instanceof ProcessTimeoutError) {
        throw new SafeArchiveUnpackError('7-Zip 解包超时。', 'SEVEN_ZIP_TIMEOUT', 504);
      }
      throw error;
    }

    if (extractRes.code !== 0) {
      const combined = `${extractRes.stdout}\n${extractRes.stderr}`.trim();
      throw new SafeArchiveUnpackError(
        `7-Zip 解包失败：${sanitizeSecrets(combined.slice(0, 400), allSecretsForRedaction)}`,
        isSevenZipPasswordError(combined) ? 'PASSWORD_INVALID' : 'ARCHIVE_EXTRACT_FAILED',
        422
      );
    }

    await assertTreeNoSymlinksAndInside(outputDir);
    return { winningPassword };
  }

  private async cleanupOwnedWorkDirIfVerified(
    jobId: number,
    workdirProof: UpstreamUnpackWorkdirProof | null,
    options?: { clearRuntimeProofOnDone?: boolean }
  ): Promise<boolean> {
    if (!workdirProof) {
      return false;
    }
    try {
      const verified = await verifyOwnedWorkDirIdentity(jobId, workdirProof);
      if (verified.status === 'verified') {
        await fs.rm(verified.workDir, { recursive: true, force: true });
        if (options?.clearRuntimeProofOnDone !== false) {
          this.clearWorkdirProofBestEffort(jobId);
        }
        return true;
      }
      if (verified.status === 'absent') {
        if (options?.clearRuntimeProofOnDone !== false) {
          this.clearWorkdirProofBestEffort(jobId);
        }
        return false;
      }
      if (verified.status !== 'root_missing') {
        log.info(
          'Skipped cleanup of unverified upstream unpack workdir',
          `jobId=${jobId} status=${verified.status}`
        );
      }
      return false;
    } catch {
      return false;
    }
  }

  private clearWorkdirProofBestEffort(jobId: number): void {
    try {
      runInWriteTransaction(this.db, 'upstream_unpack_clear_workdir_proof', () => {
        const existing = readUpstreamUnpackRuntimeProof(this.db, jobId);
        if (!existing) return;
        writeUpstreamUnpackRuntimeProof(this.db, {
          version: 1,
          unpackJobId: jobId,
          workdirProof: null,
          publishIntent: existing.publishIntent
        });
      });
    } catch {
      // Best-effort cleanup; ignore if database is already closing during shutdown.
    }
  }

  private async inspectPublishIntentOnDisk(
    intent: UpstreamUnpackPublishIntent
  ): Promise<
    | { outcome: 'not_moved' }
    | { outcome: 'verified_published'; provenance: UpstreamUnpackWaitingProvenance }
    | { outcome: 'needs_review'; reason: string; preservePublishIntent: true }
  > {
    // P1-5: Both waitingRoot and waitingParentDir were guaranteed to exist BEFORE publishIntent was persisted.
    // Therefore, ENOENT/ENOTDIR on waitingRoot or waitingParentDir indicates an offline/unmounted waiting
    // volume or moved parent directory — NEVER treat that as `not_moved` and NEVER erase publishIntent.
    // Only return `not_moved` when waitingRoot matches intent.waitingRootKey, waitingParentDir exists as a
    // regular directory, and solely finalTargetPath returns definite ENOENT/ENOTDIR.
    const normalizedWaitingRoot = path.normalize(path.resolve(intent.waitingRoot));
    let waitRootStat: BigIntStats;
    try {
      waitRootStat = await fs.lstat(normalizedWaitingRoot, { bigint: true });
    } catch (error) {
      return {
        outcome: 'needs_review',
        preservePublishIntent: true,
        reason: isDefiniteNotFoundErrno(error)
          ? '等待区根目录当前不存在或所在存储卷离线，无法确认移动结果，已保留发布意图证据待卷上线后核对。'
          : '等待区根目录暂时不可读，无法确认移动结果，已保留发布意图证据供人工核对。'
      };
    }
    if (waitRootStat.isSymbolicLink() || !waitRootStat.isDirectory()) {
      return {
        outcome: 'needs_review',
        preservePublishIntent: true,
        reason: '等待区根目录已变为软链接或非目录，已保留发布意图证据供人工核对。'
      };
    }
    let canonicalWaiting: string;
    try {
      canonicalWaiting = await canonicalizeLocalIngestPath(normalizedWaitingRoot);
    } catch {
      return {
        outcome: 'needs_review',
        preservePublishIntent: true,
        reason: '解析等待区根目录真实路径失败，无法确认移动结果，已保留发布意图证据供人工核对。'
      };
    }
    if (computeWaitingRootKey(canonicalWaiting) !== intent.waitingRootKey) {
      return {
        outcome: 'needs_review',
        preservePublishIntent: true,
        reason: '等待区根目录身份与发布意图不一致，已保留目标目录与发布意图证据供人工核对。'
      };
    }
    const waitingParentDir = path.join(canonicalWaiting, intent.waitingParentName);
    let parentStat: BigIntStats;
    try {
      parentStat = await fs.lstat(waitingParentDir, { bigint: true });
    } catch (error) {
      return {
        outcome: 'needs_review',
        preservePublishIntent: true,
        reason: isDefiniteNotFoundErrno(error)
          ? '等待区博主目录当前缺失（可能所在卷离线或目录被人工移动），已保留发布意图证据供人工核对。'
          : '等待区博主目录暂时不可读，无法确认移动结果，已保留发布意图证据供人工核对。'
      };
    }
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      return {
        outcome: 'needs_review',
        preservePublishIntent: true,
        reason: '等待区博主目录不是常规目录，已保留发布意图证据供人工核对。'
      };
    }
    const finalTargetPath = path.join(waitingParentDir, intent.waitingWorkDirName);
    let targetStat: BigIntStats;
    try {
      targetStat = await fs.lstat(finalTargetPath, { bigint: true });
    } catch (error) {
      if (isDefiniteNotFoundErrno(error)) {
        return { outcome: 'not_moved' };
      }
      return {
        outcome: 'needs_review',
        preservePublishIntent: true,
        reason: '等待区目标作品目录暂时不可读，无法确认移动结果，已保留发布意图证据供人工核对。'
      };
    }
    if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
      return {
        outcome: 'needs_review',
        preservePublishIntent: true,
        reason: '等待区目标路径存在非目录或软链接，已保留现路径与发布意图证据供人工核对。'
      };
    }
    try {
      await assertPathInsideCanonicalLocalIngestRoot(canonicalWaiting, waitingParentDir, { directChild: true });
      await assertPathInsideLocalIngestRoot(waitingParentDir, finalTargetPath, { directChild: true });
      const liveProv = await captureWaitingDirectoryProvenance({
        unpackJobId: intent.unpackJobId,
        creatorId: intent.creatorId,
        targetVolumeId: intent.targetVolumeId,
        waitingRoot: canonicalWaiting,
        waitingParentName: intent.waitingParentName,
        waitingWorkDirName: intent.waitingWorkDirName,
        targetDirPath: finalTargetPath,
        publishedAt: new Date().toISOString()
      });
      if (
        liveProv.dirDev === intent.sourceDirDev &&
        liveProv.dirIno === intent.sourceDirIno &&
        liveProv.fileCount === intent.fileCount &&
        liveProv.totalBytes === intent.totalBytes &&
        liveProv.manifestDigest === intent.manifestDigest
      ) {
        return { outcome: 'verified_published', provenance: liveProv };
      }
      return {
        outcome: 'needs_review',
        preservePublishIntent: true,
        reason:
          '等待区目标目录已存在但目录身份或文件清单与本次发布意图不一致，已保留目标目录与发布意图证据供人工核对。'
      };
    } catch {
      return {
        outcome: 'needs_review',
        preservePublishIntent: true,
        reason: '核验等待区目标目录清单时发生异常，已保留目标目录与发布意图证据供人工核对。'
      };
    }
  }

  async unpackItem(
    rawInput: unknown,
    execOptions?: SafeArchiveUnpackExecutionOptions
  ): Promise<UpstreamUnpackJobView> {
    const runPromise = this.executeUnpackItem(rawInput, execOptions);
    return SafeArchiveUnpacker.trackActiveWork(runPromise);
  }

  private async executeUnpackItem(
    rawInput: unknown,
    execOptions?: SafeArchiveUnpackExecutionOptions
  ): Promise<UpstreamUnpackJobView> {
    const effectiveSignal = combineAbortSignals(shutdownCoordinator.signal, execOptions?.signal);
    throwIfAborted(effectiveSignal, 'upstream unpack');

    const input = unpackExecuteSchema.parse(rawInput);
    const initialSnapshot = this.resolveLiveRootSnapshot();
    const settings: UpstreamUnpackSettingsView = {
      unpackInboxRoot: initialSnapshot.unpackInboxRoot,
      processingRoot: initialSnapshot.processingRoot,
      waitingRoot: initialSnapshot.waitingRoot,
      galleryRoot: initialSnapshot.galleryRoot,
      fileStableSeconds: initialSnapshot.fileStableSeconds,
      sevenZipPath: this.sevenZipPath
    };
    this.assertUnpackTopology(settings.unpackInboxRoot, initialSnapshot);

    const canonicalInbox = await canonicalizeLocalIngestPath(settings.unpackInboxRoot);
    const resolvedArchive = path.resolve(input.archivePath);
    await assertPathInsideCanonicalLocalIngestRoot(canonicalInbox, resolvedArchive);

    const stat1 = await fs.lstat(resolvedArchive).catch(() => {
      throw new SafeArchiveUnpackError('原始压缩包不存在。', 'SOURCE_ARCHIVE_NOT_FOUND', 404);
    });
    if (stat1.isSymbolicLink() || !stat1.isFile()) {
      throw new SafeArchiveUnpackError('原始压缩包必须是常规文件，禁止软链接或目录。', 'UNSAFE_ARCHIVE_PATH', 400);
    }
    const archiveName = path.basename(resolvedArchive);
    if (isTemporaryDownloadFilename(archiveName)) {
      throw new SafeArchiveUnpackError('该文件属于未完成的下载临时文件，已跳过。', 'TEMPORARY_DOWNLOAD', 409);
    }

    // Adaptive stability window: already-settled archives only need a short debounce recheck
    // to prevent 50-item batch timeouts, while freshly written archives wait the remaining window.
    if (settings.fileStableSeconds > 0) {
      const stableWindowMs = settings.fileStableSeconds * 1000;
      const ageMs = Math.max(0, this.nowFn() - stat1.mtimeMs);
      const waitMs =
        ageMs >= stableWindowMs
          ? Math.min(SETTLED_ARCHIVE_RECHECK_MS, stableWindowMs)
          : Math.max(SETTLED_ARCHIVE_RECHECK_MS, Math.ceil(stableWindowMs - ageMs));
      await waitWithAbort(waitMs, this.sleepFn, effectiveSignal);
      const stat2 = await fs.lstat(resolvedArchive);
      if (stat2.size !== stat1.size || stat2.mtimeMs !== stat1.mtimeMs || stat2.ino !== stat1.ino) {
        throw new SafeArchiveUnpackError('原始压缩包仍在写入中，请等待下载完全结束后重试。', 'ARCHIVE_NOT_STABLE', 409);
      }
    }

    throwIfAborted(effectiveSignal, 'upstream unpack');
    const magicFormat = await detectArchiveMagicFile(resolvedArchive);
    if (!magicFormat) {
      throw new SafeArchiveUnpackError('文件头魔数不属于受支持的 .7z / .zip / .rar 归档格式。', 'UNSUPPORTED_ARCHIVE', 422);
    }

    const sha256 = await sha256File(resolvedArchive, effectiveSignal);

    // Resolve binding metadata (staging task OR manual binding)
    let stagingTaskId: number | null = null;
    let stagingBatchId: string | null = null;
    let subscriptionId: number | null = null;
    let entryId: number | null = null;
    let creatorId: number;
    let creatorCanonicalName: string;
    let source: string;
    let sourceOrder: number | null = null;
    let entryTitle: string | null = null;

    if (input.mode === 'staging') {
      const taskRow = this.db
        .prepare(
          `SELECT t.id, t.batch_id, t.subscription_id, t.entry_id, t.creator_id, t.source, t.source_order,
                  t.expected_remote_filename, c.canonical_name AS creator_name, e.clean_title
           FROM upstream_staging_tasks t
           JOIN archive_catalog_creators c ON c.id = t.creator_id
           JOIN upstream_catalog_entries e ON e.id = t.entry_id
           WHERE t.id = ?`
        )
        .get(input.stagingTaskId) as
        | {
            id: number;
            batch_id: string;
            subscription_id: number;
            entry_id: number;
            creator_id: number;
            source: string;
            source_order: number | null;
            expected_remote_filename: string;
            creator_name: string;
            clean_title: string;
          }
        | undefined;
      if (!taskRow) {
        throw new SafeArchiveUnpackError('关联的上游暂存任务不存在。', 'STAGING_TASK_NOT_FOUND', 404);
      }
      stagingTaskId = Number(taskRow.id);
      stagingBatchId = taskRow.batch_id;
      subscriptionId = Number(taskRow.subscription_id);
      entryId = Number(taskRow.entry_id);
      creatorId = Number(taskRow.creator_id);
      creatorCanonicalName = taskRow.creator_name;
      source = taskRow.source.toLowerCase();
      sourceOrder = taskRow.source_order == null ? null : Number(taskRow.source_order);
      entryTitle = taskRow.clean_title;

      // R78-05 defense-in-depth outside write tx: if this archive matches the task's exact expected filename
      // OR bounded symmetric fallback order, reject if sibling real archive files in the same directory
      // also match the same task/order (e.g. both 007.7z and 7.zip coexist, or case-insensitive collisions).
      const normalizedExpected = taskRow.expected_remote_filename.trim().toLowerCase();
      const validSourceOrder = hasValidStageableSourceOrder(sourceOrder) ? sourceOrder : null;
      const archiveMatchesTask =
        archiveName.trim().toLowerCase() === normalizedExpected ||
        (validSourceOrder !== null && matchBoundedStagingArchiveFilename(source, validSourceOrder, archiveName));
      if (archiveMatchesTask) {
        const parentDir = path.dirname(resolvedArchive);
        const dirEntries = await fs.readdir(parentDir, { withFileTypes: true }).catch(() => []);
        const competingNames: string[] = [];
        for (const dirEntry of dirEntries) {
          if (isTemporaryDownloadFilename(dirEntry.name)) continue;
          const candidateName = dirEntry.name;
          const matchesCandidate =
            candidateName.trim().toLowerCase() === normalizedExpected ||
            (validSourceOrder !== null && matchBoundedStagingArchiveFilename(source, validSourceOrder, candidateName));
          if (!matchesCandidate) continue;
          const candidatePath = path.join(parentDir, candidateName);
          const candidateStat = await fs.lstat(candidatePath).catch(() => null);
          if (!candidateStat || candidateStat.isSymbolicLink() || !candidateStat.isFile()) continue;
          const candidateMagic = await detectArchiveMagicFile(candidatePath).catch(() => null);
          if (!candidateMagic) continue;
          competingNames.push(candidateName);
        }
        if (competingNames.length > 1) {
          competingNames.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
          throw new SafeArchiveUnpackError(
            `批次 ${stagingBatchId} 目录中同时存在 ${competingNames.length} 个归档文件（${competingNames.join('、')}）匹配暂存任务 #${stagingTaskId}，已阻断自动批次解包以免误核销，请先保留唯一有效文件或改用手工核对。`,
            'AMBIGUOUS_STAGING_TARGET',
            409
          );
        }
      }
    } else {
      const creatorRow = this.db
        .prepare('SELECT id, canonical_name FROM archive_catalog_creators WHERE id = ? AND is_active = 1')
        .get(input.creatorId) as { id: number; canonical_name: string } | undefined;
      if (!creatorRow) {
        throw new SafeArchiveUnpackError('指定的规范博主不存在。', 'CREATOR_NOT_FOUND', 404);
      }
      creatorId = Number(creatorRow.id);
      creatorCanonicalName = creatorRow.canonical_name;
      source = input.source.toLowerCase();
      subscriptionId = input.subscriptionId ?? null;
      entryId = input.entryId ?? null;

      if (entryId !== null) {
        const entryRow = this.db
          .prepare(
            `SELECT e.id, e.subscription_id, e.source_order, e.clean_title, s.creator_id, s.source
             FROM upstream_catalog_entries e
             JOIN upstream_subscriptions s ON s.id = e.subscription_id
             WHERE e.id = ?`
          )
          .get(entryId) as
          | {
              id: number;
              subscription_id: number;
              source_order: number | null;
              clean_title: string;
              creator_id: number;
              source: string;
            }
          | undefined;
        if (!entryRow) {
          throw new SafeArchiveUnpackError('指定的上游快照条目不存在。', 'ENTRY_NOT_FOUND', 404);
        }
        if (Number(entryRow.creator_id) !== creatorId || entryRow.source.toLowerCase() !== source) {
          throw new SafeArchiveUnpackError('指定的上游条目与所选博主或来源不匹配。', 'ENTRY_CREATOR_MISMATCH', 409);
        }
        subscriptionId = Number(entryRow.subscription_id);
        sourceOrder = entryRow.source_order == null ? null : Number(entryRow.source_order);
        entryTitle = entryRow.clean_title;
      }
    }

    // Read & decrypt candidate passwords BEFORE claiming 'unpacking' so a corrupt/unreadable vault
    // fails immediately without stranding upstream_unpack_jobs or upstream_staging_tasks in 'unpacking'.
    const vaultPasswords = this.passwordVault.getCandidatePasswords(source);
    const l1Candidates = [...vaultPasswords, ''];
    const allSecretsForRedaction = vaultPasswords;

    throwIfAborted(effectiveSignal, 'upstream unpack');

    const now = new Date().toISOString();
    const { jobId, targetVolumeId } = runInWriteTransaction(this.db, 'upstream_unpack_start', () => {
      // R78-09: Re-verify live DB storage roots & volume bindings inside SQLite BEGIN IMMEDIATE
      // (pure O(1) SQLite reads, zero disk I/O, zero maintenanceOperationLock) BEFORE creating any
      // directory or claiming 'unpacking', closing the pre-registration TOCTOU window against
      // concurrent volume rebind or unpack/waiting/processing root setting changes.
      const liveSnapshot = this.resolveLiveRootSnapshot();
      if (this.hasLiveRootSnapshotDrifted(initialSnapshot, liveSnapshot)) {
        throw new SafeArchiveUnpackError(
          '解包准备期间检测到存储卷或目录配置已变更，为防止跨卷误写已中止本次解包，请刷新后重试。',
          'UNPACK_STORAGE_CONFIG_CHANGED',
          409
        );
      }

      const activeSamePath = this.db
        .prepare("SELECT id FROM upstream_unpack_jobs WHERE source_archive_path = ? AND status = 'unpacking' LIMIT 1")
        .get(resolvedArchive) as { id: number } | undefined;
      if (activeSamePath) {
        throw new SafeArchiveUnpackError('该压缩包正在解包中，请勿重复提交。', 'UNPACK_ALREADY_RUNNING', 409);
      }

      const recentJobsForReviewGuard = this.db
        .prepare(
          `SELECT id, source_archive_path, staging_task_id, entry_id, status, error_code
           FROM upstream_unpack_jobs
           ORDER BY id DESC`
        )
        .all() as Array<{
        id: number;
        source_archive_path: string;
        staging_task_id: number | null;
        entry_id: number | null;
        status: UpstreamUnpackJobStatus;
        error_code: string | null;
      }>;
      const foldedResolvedArchive = this.foldPath(resolvedArchive);
      const seenPaths = new Set<string>();
      const seenTaskIds = new Set<number>();
      const seenEntryIds = new Set<number>();
      let blockedReviewJob: { id: number } | undefined;
      for (const r of recentJobsForReviewGuard) {
        const foldedRowPath = this.foldPath(r.source_archive_path);
        const isLatestPath = !seenPaths.has(foldedRowPath);
        if (isLatestPath) seenPaths.add(foldedRowPath);
        const rowTaskId = r.staging_task_id === null ? null : Number(r.staging_task_id);
        const isLatestTask = rowTaskId !== null && !seenTaskIds.has(rowTaskId);
        if (isLatestTask) seenTaskIds.add(rowTaskId);
        const rowEntryId = r.entry_id === null ? null : Number(r.entry_id);
        const isLatestEntry = rowEntryId !== null && !seenEntryIds.has(rowEntryId);
        if (isLatestEntry) seenEntryIds.add(rowEntryId);

        if (r.status !== 'failed' || r.error_code !== 'UNPACK_PUBLISH_NEEDS_REVIEW') {
          continue;
        }
        const matchesPath = foldedRowPath === foldedResolvedArchive;
        const matchesTask = stagingTaskId !== null && rowTaskId !== null && rowTaskId === stagingTaskId;
        const matchesEntry = entryId !== null && rowEntryId !== null && rowEntryId === entryId;
        if (!matchesPath && !matchesTask && !matchesEntry) {
          continue;
        }
        const isLatestForMatchedDimension =
          (matchesPath && isLatestPath) ||
          (matchesTask && isLatestTask) ||
          (matchesEntry && isLatestEntry);
        if (
          isLatestForMatchedDimension ||
          Boolean(readUpstreamUnpackRuntimeProof(this.db, Number(r.id))?.publishIntent)
        ) {
          blockedReviewJob = { id: Number(r.id) };
          break;
        }
      }
      if (blockedReviewJob) {
        throw new SafeArchiveUnpackError(
          `解包记录 #${blockedReviewJob.id} 存在尚未复核收敛的等待区发布异常（UNPACK_PUBLISH_NEEDS_REVIEW），禁止直接重新解包或手工绕过；请先确认等待区卷在线并执行中断恢复复验。`,
          'UNPACK_PUBLISH_NEEDS_REVIEW',
          409
        );
      }

      if (stagingTaskId !== null) {
        const currentTask = this.db
          .prepare(
            `SELECT t.status AS task_status, t.batch_id, t.creator_id, t.source, t.source_order,
                    t.expected_remote_filename, b.status AS batch_status
             FROM upstream_staging_tasks t
             JOIN upstream_staging_batches b ON b.id = t.batch_id
             WHERE t.id = ?`
          )
          .get(stagingTaskId) as
          | {
              task_status: string;
              batch_id: string;
              creator_id: number;
              source: string;
              source_order: number | null;
              expected_remote_filename: string;
              batch_status: string;
            }
          | undefined;
        if (!currentTask) {
          throw new SafeArchiveUnpackError('关联的上游暂存任务不存在。', 'STAGING_TASK_NOT_FOUND', 404);
        }
        if (currentTask.task_status === 'unpacking') {
          throw new SafeArchiveUnpackError('该暂存任务正在解包中。', 'UNPACK_ALREADY_RUNNING', 409);
        }
        if (currentTask.batch_status === 'cancelled' || currentTask.batch_status === 'completed') {
          throw new SafeArchiveUnpackError(
            `所属暂存批次 ${currentTask.batch_id} 已关闭（${currentTask.batch_status}），已拒绝本次解包。`,
            'STAGING_BATCH_CLOSED',
            409
          );
        }
        if (currentTask.task_status !== 'staged' && currentTask.task_status !== 'downloaded') {
          throw new SafeArchiveUnpackError(
            `暂存任务 #${stagingTaskId} 当前状态为 ${currentTask.task_status}，仅允许对已暂存或待解包任务执行解包。`,
            'STAGING_TASK_NOT_UNPACKABLE',
            409
          );
        }
        // §4.3 + R78-05 defense-in-depth: block staging auto-unpack if any sibling non-cancelled task in the same
        // batch shares the same (source, creator_id, normalized expected_remote_filename) OR same (source, source_order)
        // so a direct API call cannot bypass scanInbox() and auto-fulfill the wrong same-order work.
        const targetFilenameKey = buildStagingBatchFilenameKey(
          currentTask.batch_id,
          currentTask.source,
          Number(currentTask.creator_id),
          currentTask.expected_remote_filename
        );
        const currentOrder = currentTask.source_order == null ? null : Number(currentTask.source_order);
        const currentSourceLower = currentTask.source.trim().toLowerCase();
        const siblingRows = this.db
          .prepare(
            `SELECT id, source, source_order, expected_remote_filename
             FROM upstream_staging_tasks
             WHERE batch_id = ?
               AND creator_id = ?
               AND id <> ?
               AND status <> 'cancelled'
             ORDER BY id ASC`
          )
          .all(currentTask.batch_id, currentTask.creator_id, stagingTaskId) as Array<{
          id: number;
          source: string;
          source_order: number | null;
          expected_remote_filename: string;
        }>;
        const collidingSiblingIds = siblingRows
          .filter((row) => {
            const sameFilename =
              buildStagingBatchFilenameKey(
                currentTask.batch_id,
                row.source,
                Number(currentTask.creator_id),
                row.expected_remote_filename
              ) === targetFilenameKey;
            const rowOrder = row.source_order == null ? null : Number(row.source_order);
            const sameOrder =
              row.source.trim().toLowerCase() === currentSourceLower &&
              hasValidStageableSourceOrder(currentOrder) &&
              rowOrder !== null &&
              rowOrder === currentOrder;
            return sameFilename || sameOrder;
          })
          .map((row) => Number(row.id));
        if (collidingSiblingIds.length > 0) {
          const allIds = [stagingTaskId, ...collidingSiblingIds].sort((a, b) => a - b);
          throw new SafeArchiveUnpackError(
            `批次 ${currentTask.batch_id} 中存在多个非取消暂存任务（${allIds.map((id) => `#${id}`).join('、')}）共用同一远端文件名或期号「${currentTask.expected_remote_filename}」，无法自动归属；已阻断自动批次解包以免误核销，请取消歧义任务或改用手工纯本地解包后人工核对。`,
            'AMBIGUOUS_STAGING_TARGET',
            409
          );
        }
        const updateRes = this.db
          .prepare(
            `UPDATE upstream_staging_tasks
             SET status = 'unpacking', updated_at = ?
             WHERE id = ? AND status IN ('staged', 'downloaded')`
          )
          .run(now, stagingTaskId);
        if (Number(updateRes.changes) !== 1) {
          throw new SafeArchiveUnpackError(
            `暂存任务 #${stagingTaskId} 状态已变更，已阻断本次解包。`,
            'STAGING_TASK_NOT_UNPACKABLE',
            409
          );
        }
        stagingBatchId = currentTask.batch_id;
        if (stagingBatchId) {
          refreshUpstreamStagingBatchStatusInTx(this.db, stagingBatchId, now);
        }
      } else if (entryId !== null) {
        // R78-08 reverse guard (runs strictly AFTER UNPACK_PUBLISH_NEEDS_REVIEW check above):
        // Block manual unpack bound to entryId if there is an active staging task in a non-cancelled batch,
        // or a failed task with unresolved external save intent / staged cloud evidence;
        // ordinary clean converged `failed` staging tasks remain ALLOWED for manual fallback recovery.
        const blockingStaging = findManualUnpackBlockingStagingTask(this.db, entryId);
        if (blockingStaging) {
          const reasonHint =
            blockingStaging.reason === 'unresolved_save_intent'
              ? `存在未决云端转存意图（批次 ${blockingStaging.batchId} · 状态 ${blockingStaging.status}）`
              : blockingStaging.reason === 'already_staged'
                ? `已存在云端转存完成记录（批次 ${blockingStaging.batchId} · 状态 ${blockingStaging.status}）`
                : `已存在活跃暂存任务（批次 ${blockingStaging.batchId} · 状态 ${blockingStaging.status}）`;
          throw new SafeArchiveUnpackError(
            `该上游条目${reasonHint}，禁止通过手工解包重复绑定核销；请直接在批次队列处理，或先核对并移出该暂存任务。`,
            'ENTRY_ALREADY_IN_STAGING',
            409
          );
        }
        const occupiedUnpack = loadOccupiedUnpackJobsByEntryId(this.db, { entryIds: [entryId] }).get(entryId);
        if (occupiedUnpack) {
          throw new SafeArchiveUnpackError(
            `该上游条目已存在进行中或待入库的解包记录（#${occupiedUnpack.jobId} · ${occupiedUnpack.status}），请先完成本地入库或清理后再重试。`,
            'ENTRY_ALREADY_UNPACKING',
            409
          );
        }
      }

      const inserted = this.db
        .prepare(
          `INSERT INTO upstream_unpack_jobs (
             staging_task_id, subscription_id, entry_id, creator_id, source,
             source_archive_path, source_archive_name, source_archive_size, source_archive_mtime, source_archive_sha256,
             status, cleanup_status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unpacking', 'not_ready', ?, ?)`
        )
        .run(
          stagingTaskId,
          subscriptionId,
          entryId,
          creatorId,
          source,
          resolvedArchive,
          archiveName,
          stat1.size,
          Math.trunc(stat1.mtimeMs),
          sha256,
          now,
          now
        );
      return {
        jobId: Number(inserted.lastInsertRowid),
        targetVolumeId: liveSnapshot.targetVolumeId
      };
    });
    invalidateUpstreamRadarCache();

    const expectedWorkDirName = `unpack-${jobId}`;
    const normalizedProcessingRoot = path.normalize(path.resolve(settings.processingRoot));
    const normalizedWaitingRoot = path.normalize(path.resolve(settings.waitingRoot));
    let workdirProof: UpstreamUnpackWorkdirProof | null = null;
    let publishIntent: UpstreamUnpackPublishIntent | null = null;

    try {
      // Ensure processingRoot and waitingRoot exist strictly AFTER upstream_unpack_start commits
      // so a pre-registration storage rebind never leaves directories created in an obsolete root.
      throwIfAborted(effectiveSignal, 'upstream unpack');
      await fs.mkdir(normalizedProcessingRoot, { recursive: true });
      await fs.mkdir(normalizedWaitingRoot, { recursive: true });
      const [procLstat, waitLstat] = await Promise.all([
        fs.lstat(normalizedProcessingRoot, { bigint: true }),
        fs.lstat(normalizedWaitingRoot, { bigint: true })
      ]);
      if (procLstat.isSymbolicLink() || !procLstat.isDirectory()) {
        throw new SafeArchiveUnpackError('解包工作根目录不能是软链接或非目录。', 'UNSAFE_PROCESSING_ROOT', 409);
      }
      if (waitLstat.isSymbolicLink() || !waitLstat.isDirectory()) {
        throw new SafeArchiveUnpackError('等待区根目录不能是软链接或非目录。', 'UNSAFE_WAITING_PATH', 409);
      }
      const [canonicalProcessingRoot, canonicalWaitingRoot] = await Promise.all([
        canonicalizeLocalIngestPath(normalizedProcessingRoot),
        canonicalizeLocalIngestPath(normalizedWaitingRoot)
      ]);
      if (procLstat.dev !== waitLstat.dev) {
        throw new SafeArchiveUnpackError(
          '解包工作区与等待区不在同一存储卷，无法执行零拷贝原子移动。',
          'CROSS_VOLUME_UNSUPPORTED',
          409
        );
      }

      const jobWorkDir = path.normalize(path.join(canonicalProcessingRoot, expectedWorkDirName));

      // G01: Exclusively create jobWorkDir (no { recursive: true }) and immediately persist ownership proof.
      // Any pre-existing same-name directory/file/symlink fails atomically with EEXIST and is NEVER deleted.
      await assertPathInsideCanonicalLocalIngestRoot(canonicalProcessingRoot, jobWorkDir, {
        directChild: true,
        code: 'UNSAFE_PROCESSING_ROOT',
        label: 'Unpack work directory'
      });
      try {
        await fs.mkdir(jobWorkDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
          throw new SafeArchiveUnpackError(
            `解包工作目录已存在未受管的同名目录或文件（${expectedWorkDirName}），已中止并保留原内容供人工核对。`,
            'UNPACK_WORKDIR_EXISTS',
            409
          );
        }
        throw error;
      }
      workdirProof = await captureOwnedWorkDirProof({
        unpackJobId: jobId,
        processingRoot: normalizedProcessingRoot,
        workDirPath: jobWorkDir,
        createdAt: now
      });
      runInWriteTransaction(this.db, 'upstream_unpack_workdir_proof', () => {
        writeUpstreamUnpackRuntimeProof(this.db, {
          version: 1,
          unpackJobId: jobId,
          workdirProof,
          publishIntent: null
        });
      });

      const canonicalJobWorkDir = await canonicalizeLocalIngestPath(jobWorkDir);
      const l1Dir = path.join(canonicalJobWorkDir, 'l1');
      const l2Dir = path.join(canonicalJobWorkDir, 'l2');
      const wrappedDir = path.join(canonicalJobWorkDir, 'wrapped');

      // Layer 1 trial + safety + extract
      const { winningPassword } = await this.probeAndExtractLayer({
        archivePath: resolvedArchive,
        archiveSize: stat1.size,
        magic: magicFormat,
        candidatePasswords: l1Candidates,
        canonicalJobWorkDir,
        outputDir: l1Dir,
        allSecretsForRedaction,
        signal: effectiveSignal
      });

      // Inspect Layer 1 output for double-layer archive (e.g. ecytt outer 291 -> inner 291)
      const l1Entries = (await fs.readdir(l1Dir, { withFileTypes: true })).filter(
        (entry) => entry.name !== '__MACOSX' && entry.name !== '.DS_Store'
      );

      let extractedRoot = l1Dir;
      if (l1Entries.length === 1 && l1Entries[0]!.isFile()) {
        const innerPath = path.join(l1Dir, l1Entries[0]!.name);
        const innerMagic = await detectArchiveMagicFile(innerPath);
        if (innerMagic) {
          const innerStat = await fs.lstat(innerPath);
          const l2Candidates = [winningPassword, ...l1Candidates.filter((p) => p !== winningPassword)];
          await this.probeAndExtractLayer({
            archivePath: innerPath,
            archiveSize: innerStat.size,
            magic: innerMagic,
            candidatePasswords: l2Candidates,
            canonicalJobWorkDir,
            outputDir: l2Dir,
            allSecretsForRedaction,
            signal: effectiveSignal
          });
          const nestedInL2 = await containsNestedArchiveFiles(l2Dir);
          if (nestedInL2) {
            throw new SafeArchiveUnpackError(
              `解包深度超过最大限制（maxDepth=2），内层仍包含未解压压缩包：${nestedInL2}`,
              'NESTED_DEPTH_EXCEEDED',
              422
            );
          }
          extractedRoot = l2Dir;
        }
      } else {
        const nestedInL1 = await containsNestedArchiveFiles(l1Dir);
        if (nestedInL1) {
          throw new SafeArchiveUnpackError(
            `解包目录中存在未自动展开的嵌套压缩包：${nestedInL1}`,
            'NESTED_DEPTH_EXCEEDED',
            422
          );
        }
      }

      throwIfAborted(effectiveSignal, 'upstream unpack finalize');

      // Determine final work directory name and source path for atomic move into waitingRoot/<canonicalCreatorName>/
      const finalEntries = (await fs.readdir(extractedRoot, { withFileTypes: true })).filter(
        (entry) => entry.name !== '__MACOSX' && entry.name !== '.DS_Store'
      );
      if (finalEntries.length === 0) {
        throw new SafeArchiveUnpackError('压缩包解压后不包含任何可用文件。', 'ARCHIVE_EMPTY', 422);
      }

      let sourceDirToMove: string;
      let targetWorkDirName: string;

      if (finalEntries.length === 1 && finalEntries[0]!.isDirectory()) {
        const singleDirName = finalEntries[0]!.name;
        const singleDirPath = path.join(extractedRoot, singleDirName);
        if (!isPureNumericOrEmptyDirName(singleDirName)) {
          // Preserve meaningful title directory name intact (e.g. "Alias NO.291 ... [20P 315MB]").
          sourceDirToMove = singleDirPath;
          targetWorkDirName = singleDirName;
        } else {
          // Pure numeric dir (e.g. "291/") -> wrap/rename using bound entry title so title never degrades.
          sourceDirToMove = singleDirPath;
          targetWorkDirName = formatFallbackWorkDirName(sourceOrder, entryTitle, archiveName);
        }
      } else {
        // Loose files or multiple top-level entries -> wrap inside a clean named work folder (exclusive mkdir).
        targetWorkDirName = formatFallbackWorkDirName(sourceOrder, entryTitle, archiveName);
        await assertPathInsideCanonicalLocalIngestRoot(canonicalJobWorkDir, wrappedDir, {
          directChild: true,
          code: 'UNSAFE_PROCESSING_ROOT',
          label: 'Wrapped work container'
        });
        try {
          await fs.mkdir(wrappedDir);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
            throw new SafeArchiveUnpackError('解包封装目录冲突，已中止以防覆盖。', 'UNPACK_WORKDIR_EXISTS', 409);
          }
          throw error;
        }
        const canonicalWrappedDir = await canonicalizeLocalIngestPath(wrappedDir);
        const targetWrapped = path.join(canonicalWrappedDir, targetWorkDirName);
        await assertPathInsideCanonicalLocalIngestRoot(canonicalWrappedDir, targetWrapped, {
          directChild: true,
          code: 'UNSAFE_PROCESSING_ROOT',
          label: 'Wrapped work directory'
        });
        try {
          await fs.mkdir(targetWrapped);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
            throw new SafeArchiveUnpackError('解包封装目标目录冲突，已中止以防覆盖。', 'UNPACK_WORKDIR_EXISTS', 409);
          }
          throw error;
        }
        for (const entry of finalEntries) {
          await fs.rename(path.join(extractedRoot, entry.name), path.join(targetWrapped, entry.name));
        }
        sourceDirToMove = targetWrapped;
      }

      // Target in waitingRoot strips <source>__ prefix automatically: <waitingRoot>/<canonicalCreatorName>/<targetWorkDirName>
      const waitingParentName = sanitizeCloudSegment(creatorCanonicalName);
      const waitingParentDir = path.join(canonicalWaitingRoot, waitingParentName);
      await assertPathInsideCanonicalLocalIngestRoot(canonicalWaitingRoot, waitingParentDir, { directChild: true });
      await fs.mkdir(waitingParentDir, { recursive: true });
      const parentStat = await fs.lstat(waitingParentDir);
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
        throw new SafeArchiveUnpackError('等待区博主目录不能是软链接。', 'UNSAFE_WAITING_PATH', 409);
      }

      const finalTargetPath = path.join(waitingParentDir, targetWorkDirName);
      await assertPathInsideLocalIngestRoot(waitingParentDir, finalTargetPath, { directChild: true });
      // Use lstat instead of access so dangling symlinks are also detected and never overwritten.
      const existingTargetStat = await fs.lstat(finalTargetPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      if (existingTargetStat) {
        throw new SafeArchiveUnpackError(
          `等待区目标目录已存在（${waitingParentName}/${targetWorkDirName}），已阻断防止覆盖。`,
          'WAITING_TARGET_EXISTS',
          409
        );
      }

      // G03: Capture directory identity + manifest BEFORE fs.rename and persist publishIntent in app_settings
      // (strictly keeping upstream_unpack_jobs.waiting_parent_name/waiting_work_dir_name NULL while 'unpacking').
      // targetVolumeId was locked atomically inside upstream_unpack_start.
      throwIfAborted(effectiveSignal, 'upstream unpack publish');
      const preparedAt = new Date().toISOString();
      const sourceDirStat = await fs.lstat(sourceDirToMove, { bigint: true });
      if (sourceDirStat.isSymbolicLink() || !sourceDirStat.isDirectory()) {
        throw new SafeArchiveUnpackError('待发布解包作品目录不是常规目录。', 'UNSAFE_PROCESSING_ROOT', 409);
      }
      const prePublishProvenance = await captureWaitingDirectoryProvenance({
        unpackJobId: jobId,
        creatorId,
        targetVolumeId,
        waitingRoot: canonicalWaitingRoot,
        waitingParentName,
        waitingWorkDirName: targetWorkDirName,
        targetDirPath: sourceDirToMove,
        publishedAt: preparedAt
      });
      publishIntent = {
        version: 1,
        unpackJobId: jobId,
        creatorId,
        targetVolumeId,
        waitingRoot: normalizedWaitingRoot,
        waitingRootKey: prePublishProvenance.waitingRootKey,
        waitingParentName,
        waitingWorkDirName: targetWorkDirName,
        sourceDirDev: String(sourceDirStat.dev),
        sourceDirIno: String(sourceDirStat.ino),
        sourceDirMtimeNs: String(sourceDirStat.mtimeNs),
        fileCount: prePublishProvenance.fileCount,
        totalBytes: prePublishProvenance.totalBytes,
        manifestDigest: prePublishProvenance.manifestDigest,
        preparedAt
      };
      runInWriteTransaction(this.db, 'upstream_unpack_publish_intent', () => {
        writeUpstreamUnpackRuntimeProof(this.db, {
          version: 1,
          unpackJobId: jobId,
          workdirProof,
          publishIntent
        });
      });

      await fs.rename(sourceDirToMove, finalTargetPath);

      const doneAt = new Date().toISOString();
      const postRenameStat = await fs.lstat(finalTargetPath, { bigint: true });
      const provenance: UpstreamUnpackWaitingProvenance =
        String(postRenameStat.dev) === prePublishProvenance.dirDev &&
        String(postRenameStat.ino) === prePublishProvenance.dirIno
          ? { ...prePublishProvenance, publishedAt: doneAt }
          : await captureWaitingDirectoryProvenance({
              unpackJobId: jobId,
              creatorId,
              targetVolumeId,
              waitingRoot: canonicalWaitingRoot,
              waitingParentName,
              waitingWorkDirName: targetWorkDirName,
              targetDirPath: finalTargetPath,
              publishedAt: doneAt
            });

      runInWriteTransaction(this.db, 'upstream_unpack_complete', () => {
        this.db
          .prepare(
            `UPDATE upstream_unpack_jobs
             SET status = 'unpacked',
                 cleanup_status = 'not_ready',
                 waiting_parent_name = ?,
                 waiting_work_dir_name = ?,
                 error_code = NULL,
                 error_detail = NULL,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(waitingParentName, targetWorkDirName, doneAt, jobId);

        writeUpstreamUnpackProvenance(this.db, provenance);
        writeUpstreamUnpackRuntimeProof(this.db, {
          version: 1,
          unpackJobId: jobId,
          workdirProof,
          publishIntent: null
        });

        if (stagingTaskId !== null) {
          this.db
            .prepare("UPDATE upstream_staging_tasks SET status = 'unpacked', last_error = NULL, updated_at = ? WHERE id = ?")
            .run(doneAt, stagingTaskId);
          if (stagingBatchId) {
            refreshUpstreamStagingBatchStatusInTx(this.db, stagingBatchId, doneAt);
          }
        }
      });
      publishIntent = null;

      await this.cleanupOwnedWorkDirIfVerified(jobId, workdirProof);
      invalidateUpstreamRadarCache();
      return this.getJob(jobId)!;
    } catch (error) {
      // G03: If an exception happened AFTER publishIntent was persisted, reconcile disk state before deciding fail vs resume.
      if (publishIntent) {
        const reconciled = await this.inspectPublishIntentOnDisk(publishIntent);
        if (reconciled.outcome === 'verified_published') {
          try {
            const doneAt = new Date().toISOString();
            runInWriteTransaction(this.db, 'upstream_unpack_recover_publish', () => {
              this.db
                .prepare(
                  `UPDATE upstream_unpack_jobs
                   SET status = 'unpacked',
                       cleanup_status = 'not_ready',
                       waiting_parent_name = ?,
                       waiting_work_dir_name = ?,
                       error_code = NULL,
                       error_detail = NULL,
                       updated_at = ?
                   WHERE id = ? AND status = 'unpacking'`
                )
                .run(publishIntent!.waitingParentName, publishIntent!.waitingWorkDirName, doneAt, jobId);
              writeUpstreamUnpackProvenance(this.db, reconciled.provenance);
              writeUpstreamUnpackRuntimeProof(this.db, {
                version: 1,
                unpackJobId: jobId,
                workdirProof,
                publishIntent: null
              });
              if (stagingTaskId !== null) {
                this.db
                  .prepare(
                    "UPDATE upstream_staging_tasks SET status = 'unpacked', last_error = NULL, updated_at = ? WHERE id = ?"
                  )
                  .run(doneAt, stagingTaskId);
                if (stagingBatchId) {
                  refreshUpstreamStagingBatchStatusInTx(this.db, stagingBatchId, doneAt);
                }
              }
            });
            await this.cleanupOwnedWorkDirIfVerified(jobId, workdirProof);
            invalidateUpstreamRadarCache();
            return this.getJob(jobId)!;
          } catch {
            // DB commit itself failed (e.g. closing during shutdown): preserve publishIntent intact so startup recovery finishes it.
            throw error instanceof SafeArchiveUnpackError ||
              error instanceof ArchiveSafetyError ||
              error instanceof ServiceShuttingDownError
              ? error
              : new SafeArchiveUnpackError('等待区移动已完成但数据库提交中断，重启后将自动核实续接。', 'UNPACK_INTERRUPTED', 503);
          }
        }
        if (reconciled.outcome === 'needs_review') {
          const failAt = new Date().toISOString();
          try {
            runInWriteTransaction(this.db, 'upstream_unpack_publish_needs_review', () => {
              this.db
                .prepare(
                  `UPDATE upstream_unpack_jobs
                   SET status = 'failed',
                       error_code = 'UNPACK_PUBLISH_NEEDS_REVIEW',
                       error_detail = ?,
                       updated_at = ?
                   WHERE id = ?`
                )
                .run(reconciled.reason, failAt, jobId);
              // P1-4 / P1-5: Preserve publishIntent for forensic/offline-volume inspection and mark the
              // linked staging task as 'failed' (NOT 'downloaded') so scanInbox / retry cannot blindly overwrite.
              writeUpstreamUnpackRuntimeProof(this.db, {
                version: 1,
                unpackJobId: jobId,
                workdirProof,
                publishIntent
              });
              if (stagingTaskId !== null) {
                this.db
                  .prepare("UPDATE upstream_staging_tasks SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
                  .run(reconciled.reason, failAt, stagingTaskId);
                if (stagingBatchId) {
                  refreshUpstreamStagingBatchStatusInTx(this.db, stagingBatchId, failAt);
                }
              }
            });
          } catch {
            // Ignore DB errors when already closing.
          }
          await this.cleanupOwnedWorkDirIfVerified(jobId, workdirProof);
          invalidateUpstreamRadarCache();
          throw new SafeArchiveUnpackError(reconciled.reason, 'UNPACK_PUBLISH_NEEDS_REVIEW', 409);
        }
      }

      const isAborted =
        error instanceof ProcessAbortedError ||
        error instanceof ServiceShuttingDownError ||
        effectiveSignal?.aborted === true;
      const isShutdown = error instanceof ServiceShuttingDownError || isShutdownAbort(effectiveSignal);
      const errorCode = isAborted
        ? 'UNPACK_INTERRUPTED'
        : error instanceof SafeArchiveUnpackError || error instanceof ArchiveSafetyError
          ? error.code
          : error instanceof InsufficientDiskSpaceError
            ? error.code
            : 'UNPACK_FAILED';
      const rawMessage = isAborted
        ? isShutdown
          ? '服务正在关闭，当前解包已安全中止，重启后可重新解包。'
          : '客户端已断开或取消请求，当前解包已安全中止。'
        : error instanceof Error
          ? error.message
          : String(error);
      const safeDetail = sanitizeSecrets(rawMessage, allSecretsForRedaction).slice(0, 1000);
      const failAt = new Date().toISOString();

      try {
        runInWriteTransaction(this.db, 'upstream_unpack_fail', () => {
          this.db
            .prepare(
              `UPDATE upstream_unpack_jobs
               SET status = 'failed', error_code = ?, error_detail = ?, updated_at = ?
               WHERE id = ?`
            )
            .run(errorCode, safeDetail, failAt, jobId);
          writeUpstreamUnpackRuntimeProof(this.db, {
            version: 1,
            unpackJobId: jobId,
            workdirProof,
            publishIntent: null
          });
          if (stagingTaskId !== null) {
            this.db
              .prepare("UPDATE upstream_staging_tasks SET status = 'downloaded', last_error = ?, updated_at = ? WHERE id = ?")
              .run(safeDetail, failAt, stagingTaskId);
            if (stagingBatchId) {
              refreshUpstreamStagingBatchStatusInTx(this.db, stagingBatchId, failAt);
            }
          }
        });
      } catch {
        // Ignore if database already closed during forced shutdown; startup recovery will clean up.
      }

      // G01: Only remove jobWorkDir if THIS unpack run exclusively created it and ownership proof matches.
      await this.cleanupOwnedWorkDirIfVerified(jobId, workdirProof);
      invalidateUpstreamRadarCache();
      if (isShutdown) {
        throw error instanceof ServiceShuttingDownError
          ? error
          : createAbortError(effectiveSignal, 'upstream unpack');
      }
      throw error instanceof SafeArchiveUnpackError || error instanceof ArchiveSafetyError
        ? error
        : new SafeArchiveUnpackError(safeDetail, errorCode, isAborted ? 503 : 422);
    }
  }

  getJob(jobId: number): UpstreamUnpackJobView | null {
    const row = this.db
      .prepare(
        `SELECT j.*, c.canonical_name AS creator_name, e.source_order, e.clean_title AS entry_title
         FROM upstream_unpack_jobs j
         JOIN archive_catalog_creators c ON c.id = j.creator_id
         LEFT JOIN upstream_catalog_entries e ON e.id = j.entry_id
         WHERE j.id = ?`
      )
      .get(jobId) as UnpackJobRow | undefined;
    return row ? mapUnpackJobRow(row) : null;
  }

  listJobs(options: { status?: UpstreamUnpackJobStatus; creatorId?: number; limit?: number } = {}): UpstreamUnpackJobView[] {
    return this.queryJobs(options);
  }

  // The alert covers every failed cleanup, even when the history window contains only successes.
  listFailedCleanups(beforeId?: number, completeHistory?: UpstreamUnpackJobView[]) {
    const rows = completeHistory
      ? completeHistory.filter(job => job.status === 'ingested' && job.cleanupStatus === 'failed')
      : this.queryJobs({ failedCleanup: true, beforeId, limit: CLEANUP_PAGE_SIZE + 1 });
    const hasMore = rows.length > CLEANUP_PAGE_SIZE;
    const total = !completeHistory && (beforeId !== undefined || hasMore) && tableExists(this.db, 'upstream_unpack_jobs')
      ? Number(this.db.prepare(`SELECT COUNT(*) AS n FROM upstream_unpack_jobs j WHERE ${FAILED_CLEANUP_SQL}`).get()!.n)
      : rows.length;
    return { jobs: rows.slice(0, CLEANUP_PAGE_SIZE), total, hasMore };
  }

  private queryJobs(options: {
    status?: UpstreamUnpackJobStatus;
    creatorId?: number;
    limit?: number;
    failedCleanup?: boolean;
    beforeId?: number;
  }): UpstreamUnpackJobView[] {
    if (!tableExists(this.db, 'upstream_unpack_jobs')) return [];
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (options.failedCleanup) conditions.push(FAILED_CLEANUP_SQL);
    if (options.beforeId !== undefined) {
      conditions.push('j.id < ?');
      params.push(options.beforeId);
    }
    if (options.status) {
      conditions.push('j.status = ?');
      params.push(options.status);
    }
    if (options.creatorId) {
      conditions.push('j.creator_id = ?');
      params.push(options.creatorId);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(200, Math.max(1, options.limit ?? 50));
    const rows = this.db
      .prepare(
        `SELECT j.*, c.canonical_name AS creator_name, e.source_order, e.clean_title AS entry_title
         FROM upstream_unpack_jobs j
         JOIN archive_catalog_creators c ON c.id = j.creator_id
         LEFT JOIN upstream_catalog_entries e ON e.id = j.entry_id
         ${where}
         ORDER BY j.id DESC
         LIMIT ?`
      )
      .all(...params, limit) as UnpackJobRow[];
    return rows.map(mapUnpackJobRow);
  }

  /**
   * Walks every path segment strictly inside `unpackInboxRoot` using BigInt `lstat`,
   * rejecting relative paths, lexical `..` segments, intermediate symlinks/junctions,
   * dangling intermediate symlinks, and non-directory ancestors before checking the leaf file.
   */
  private async inspectSourceArchiveTargetForCleanup(
    unpackInboxRoot: string,
    rawArchivePath: string
  ): Promise<{ kind: 'already_absent'; targetArchive: string } | { kind: 'present'; targetArchive: string; stat: BigIntStats }> {
    if (!rawArchivePath || !isStrictAbsolutePath(rawArchivePath)) {
      throw new SafeArchiveUnpackError('原始压缩包路径必须是绝对路径，已拒绝回收。', 'RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT', 409);
    }
    if (rawArchivePath.split(/[\\/]+/).includes('..')) {
      throw new SafeArchiveUnpackError('原始压缩包路径包含非法上级跳转片段，已拒绝回收。', 'RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT', 409);
    }

    const inboxStat = await fs.lstat(unpackInboxRoot, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (!inboxStat || inboxStat.isSymbolicLink() || !inboxStat.isDirectory()) {
      throw new SafeArchiveUnpackError(
        'UNPACK_INBOX_ROOT_UNAVAILABLE: 原始压缩包根目录当前不可用或不存在，已中止回收以免误判文件状态。',
        'UNPACK_INBOX_ROOT_UNAVAILABLE',
        409
      );
    }

    const normalizedInbox = path.normalize(path.resolve(unpackInboxRoot));
    const canonicalInbox = await canonicalizeLocalIngestPath(normalizedInbox);
    const normalizedTarget = path.normalize(rawArchivePath);

    const relFromConfigured = path.relative(this.foldPath(normalizedInbox), this.foldPath(normalizedTarget));
    const relFromCanonical = path.relative(this.foldPath(canonicalInbox), this.foldPath(normalizedTarget));

    let walkBase: string;
    let lexicalRelative: string;
    if (relFromConfigured !== '' && !relFromConfigured.startsWith('..') && !path.isAbsolute(relFromConfigured)) {
      walkBase = normalizedInbox;
      lexicalRelative = path.relative(normalizedInbox, normalizedTarget);
    } else if (relFromCanonical !== '' && !relFromCanonical.startsWith('..') && !path.isAbsolute(relFromCanonical)) {
      walkBase = canonicalInbox;
      lexicalRelative = path.relative(canonicalInbox, normalizedTarget);
    } else {
      throw new SafeArchiveUnpackError('原始压缩包路径超出允许的根目录范围，已拒绝回收。', 'RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT', 409);
    }

    const segments = lexicalRelative.split(path.sep).filter((seg) => seg.length > 0 && seg !== '.');
    if (segments.length === 0 || segments.some((seg) => seg === '..')) {
      throw new SafeArchiveUnpackError('原始压缩包路径超出允许的根目录范围，已拒绝回收。', 'RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT', 409);
    }

    // Walk every ancestor segment from root down to parent; reject any symlink/junction or non-directory.
    // Only allow ENOENT after confirming every existing ancestor is a regular non-symlink directory.
    let current = walkBase;
    for (let index = 0; index < segments.length - 1; index += 1) {
      current = path.join(current, segments[index]!);
      const ancestorStat = await fs.lstat(current, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      if (!ancestorStat) {
        return { kind: 'already_absent', targetArchive: normalizedTarget };
      }
      if (ancestorStat.isSymbolicLink()) {
        throw new SafeArchiveUnpackError('原始压缩包路径包含符号链接或目录联接，已拒绝回收。', 'RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT', 409);
      }
      if (!ancestorStat.isDirectory()) {
        throw new SafeArchiveUnpackError('原始压缩包路径的父级不是常规目录，已拒绝回收。', 'RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT', 409);
      }
    }

    const leafPath = path.join(current, segments[segments.length - 1]!);
    const leafStat = await fs.lstat(leafPath, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (!leafStat) {
      return { kind: 'already_absent', targetArchive: leafPath };
    }
    if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
      throw new SafeArchiveUnpackError('原始压缩包目标不是常规文件，已拒绝回收。', 'RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT', 409);
    }

    const checked = await assertPathInsideCanonicalLocalIngestRoot(canonicalInbox, leafPath, {
      code: 'RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT',
      label: 'Source archive'
    });
    const expectedCanonicalTarget = path.normalize(path.join(canonicalInbox, ...segments));
    if (this.foldPath(checked.candidate) !== this.foldPath(expectedCanonicalTarget)) {
      throw new SafeArchiveUnpackError(
        '原始压缩包真实路径与登记路径不一致，疑似存在路径重定向，已拒绝回收。',
        'RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT',
        409
      );
    }

    return { kind: 'present', targetArchive: leafPath, stat: leafStat };
  }

  private async verifySourceArchiveMatchesStoredIdentity(
    targetArchive: string,
    stat: BigIntStats,
    expected: ValidatedSourceArchiveIdentity,
    signal?: AbortSignal
  ): Promise<void> {
    throwIfAborted(signal, 'upstream unpack cleanup');
    if (stat.size !== BigInt(expected.sizeBytes)) {
      throw new SafeArchiveUnpackError(
        `SOURCE_ARCHIVE_IDENTITY_MISMATCH: 原压缩包大小与解包记录不一致（记录 ${expected.sizeBytes} 字节，当前 ${stat.size.toString()} 字节），疑似已被替换，已拒绝回收并保留当前文件。`,
        'SOURCE_ARCHIVE_IDENTITY_MISMATCH',
        409
      );
    }

    const actualMtimeTrunc = truncatedMtimeMsFromBigIntStat(stat);
    if (actualMtimeTrunc !== expected.mtimeMs) {
      throw new SafeArchiveUnpackError(
        `SOURCE_ARCHIVE_IDENTITY_MISMATCH: 原压缩包修改时间与解包记录不一致（记录 ${expected.mtimeMs}，当前 ${actualMtimeTrunc}），疑似已被替换，已拒绝回收并保留当前文件。`,
        'SOURCE_ARCHIVE_IDENTITY_MISMATCH',
        409
      );
    }

    // Open the target once, verify the open FD matches (dev, ino, size, mtimeNs),
    // hash directly from that FileHandle, and re-verify FD stats before closing.
    const fileHandle = await fs.open(targetArchive, 'r');
    let actualSha256: string;
    try {
      const fhStat = await fileHandle.stat({ bigint: true });
      if (
        !fhStat.isFile() ||
        fhStat.dev !== stat.dev ||
        fhStat.ino !== stat.ino ||
        fhStat.size !== stat.size ||
        fhStat.mtimeNs !== stat.mtimeNs
      ) {
        throw new SafeArchiveUnpackError(
          'SOURCE_ARCHIVE_IDENTITY_MISMATCH: 原压缩包在打开校验时发生变化，已拒绝回收并保留当前文件。',
          'SOURCE_ARCHIVE_IDENTITY_MISMATCH',
          409
        );
      }

      actualSha256 = await sha256FileFromHandle(fileHandle, signal);

      const postFhStat = await fileHandle.stat({ bigint: true });
      if (
        postFhStat.dev !== stat.dev ||
        postFhStat.ino !== stat.ino ||
        postFhStat.size !== stat.size ||
        postFhStat.mtimeNs !== stat.mtimeNs
      ) {
        throw new SafeArchiveUnpackError(
          'SOURCE_ARCHIVE_IDENTITY_MISMATCH: 原压缩包在哈希校验过程中发生变化，已拒绝回收并保留当前文件。',
          'SOURCE_ARCHIVE_IDENTITY_MISMATCH',
          409
        );
      }
    } finally {
      await fileHandle.close();
    }

    if (actualSha256 !== expected.sha256) {
      throw new SafeArchiveUnpackError(
        'SOURCE_ARCHIVE_IDENTITY_MISMATCH: 原压缩包内容 SHA-256 校验与解包记录不一致，疑似已被替换或修改，已拒绝回收并保留当前文件。',
        'SOURCE_ARCHIVE_IDENTITY_MISMATCH',
        409
      );
    }

    throwIfAborted(signal, 'upstream unpack cleanup');
    // Re-lstat immediately after closing FD (checking dev/ino/size/mtimeNs) right before recycle.
    const postStat = await fs.lstat(targetArchive, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        throw new SafeArchiveUnpackError(
          'SOURCE_ARCHIVE_IDENTITY_MISMATCH: 原压缩包在校验过程中消失，已中止回收。',
          'SOURCE_ARCHIVE_IDENTITY_MISMATCH',
          409
        );
      }
      throw err;
    });
    if (
      postStat.isSymbolicLink() ||
      !postStat.isFile() ||
      postStat.dev !== stat.dev ||
      postStat.ino !== stat.ino ||
      postStat.size !== stat.size ||
      postStat.mtimeNs !== stat.mtimeNs
    ) {
      throw new SafeArchiveUnpackError(
        'SOURCE_ARCHIVE_IDENTITY_MISMATCH: 原压缩包在校验过程中发生变化，已拒绝回收并保留当前文件。',
        'SOURCE_ARCHIVE_IDENTITY_MISMATCH',
        409
      );
    }
  }

  /**
   * Independently recycles the original source archive (and any residual unpack processing directory)
   * for an already `ingested` unpack job.
   * Never reverts admission status on failure; strictly verifies stored identity evidence
   * (`source_archive_size`, `source_archive_mtime`, `source_archive_sha256`) and root containment
   * before invoking the recycle adapter, and tracks per-target completion durably across retries.
   */
  async recycleCompletedJobSource(
    jobId: number,
    execOptions?: SafeArchiveUnpackExecutionOptions
  ): Promise<UpstreamUnpackJobView> {
    throwIfAborted(combineAbortSignals(shutdownCoordinator.signal, execOptions?.signal), 'upstream unpack cleanup');
    let dbMap = SafeArchiveUnpacker.inFlightCleanups.get(this.db);
    if (!dbMap) {
      dbMap = new Map<number, Promise<UpstreamUnpackJobView>>();
      SafeArchiveUnpacker.inFlightCleanups.set(this.db, dbMap);
    }
    const existing = dbMap.get(jobId);
    if (existing) {
      return existing;
    }

    const runPromise = SafeArchiveUnpacker.trackActiveWork(
      this.executeRecycleCompletedJobSource(jobId, execOptions).finally(() => {
        const currentMap = SafeArchiveUnpacker.inFlightCleanups.get(this.db);
        if (currentMap?.get(jobId) === runPromise) {
          currentMap.delete(jobId);
        }
      })
    );
    dbMap.set(jobId, runPromise);
    return runPromise;
  }

  private isCleanupStillEligibleForRecycle(jobId: number): boolean {
    const live = this.db
      .prepare('SELECT status, cleanup_status FROM upstream_unpack_jobs WHERE id = ?')
      .get(jobId) as { status: UpstreamUnpackJobStatus; cleanup_status: UpstreamUnpackCleanupStatus } | undefined;
    return Boolean(live && live.status === 'ingested' && live.cleanup_status !== 'recycled');
  }

  private assertAdmissionCompletedForRecycle(jobId: number): void {
    const provenance = readUpstreamUnpackProvenance(this.db, jobId);
    if (provenance?.fulfilledByPlanKey && tableExists(this.db, 'archive_local_admission_items')) {
      const sep = provenance.fulfilledByPlanKey.indexOf(':');
      const planId = sep > 0 ? provenance.fulfilledByPlanKey.slice(0, sep) : '';
      const itemKey = sep > 0 ? provenance.fulfilledByPlanKey.slice(sep + 1) : '';
      if (!planId || !itemKey) {
        throw new SafeArchiveUnpackError(
          `解包记录 #${jobId} 的本地入库关联凭证不完整，已拒绝回收上游原包，请先在本地入库确认原计划已完成。`,
          'ADMISSION_ITEM_NOT_COMPLETED',
          409
        );
      }
      const itemRow = this.db
        .prepare('SELECT state FROM archive_local_admission_items WHERE plan_id = ? AND item_key = ?')
        .get(planId, itemKey) as { state?: string } | undefined;
      if (!itemRow || itemRow.state !== 'completed') {
        const stateLabel = itemRow?.state ?? 'missing';
        throw new SafeArchiveUnpackError(
          `原本地入库计划（${planId}）中的该作品尚未完成最终收尾（当前状态：${stateLabel}），禁止提前回收上游原包；请先前往「本地入库」按原计划完成恢复。`,
          'ADMISSION_ITEM_NOT_COMPLETED',
          409
        );
      }
    }

    // Also guard legacy ingested records missing `fulfilledByPlanKey` (and double-check all plans).
    const protectedPlanId = findProtectedPendingAdmissionUnpackJobs(this.db, new Set([jobId])).get(jobId);
    if (protectedPlanId) {
      throw new SafeArchiveUnpackError(
        `解包记录 #${jobId} 关联的本地入库计划（${protectedPlanId}）尚未完成，禁止提前回收上游原包；请先前往「本地入库」按原计划完成恢复。`,
        'ADMISSION_ITEM_NOT_COMPLETED',
        409
      );
    }
  }

  private async executeRecycleCompletedJobSource(
    jobId: number,
    execOptions?: SafeArchiveUnpackExecutionOptions
  ): Promise<UpstreamUnpackJobView> {
    const effectiveSignal = combineAbortSignals(shutdownCoordinator.signal, execOptions?.signal);
    throwIfAborted(effectiveSignal, 'upstream unpack cleanup');

    const row = this.db
      .prepare('SELECT * FROM upstream_unpack_jobs WHERE id = ?')
      .get(jobId) as UnpackJobRow | undefined;
    if (!row) {
      throw new SafeArchiveUnpackError('解包记录不存在。', 'UNPACK_JOB_NOT_FOUND', 404);
    }
    if (row.status !== 'ingested') {
      throw new SafeArchiveUnpackError('仅已入库完成的解包任务允许回收原始压缩包。', 'UNPACK_NOT_INGESTED', 409);
    }
    if (row.cleanup_status === 'recycled') {
      return this.getJob(jobId)!;
    }

    // GPT §6.2 P1: Enforce admission item completion gate BEFORE touching disk or calling recycler.
    this.assertAdmissionCompletedForRecycle(jobId);

    const priorMarker = parseCleanupProgressMarker(row.cleanup_error);
    let sourceState: TrackedCleanupTargetState =
      priorMarker?.sourceArchive === 'recycled' || priorMarker?.sourceArchive === 'already_absent'
        ? priorMarker.sourceArchive
        : 'pending';
    let processingState: TrackedCleanupTargetState =
      priorMarker?.processingDir === 'recycled' || priorMarker?.processingDir === 'already_absent'
        ? priorMarker.processingDir
        : 'pending';

    let sourceError: string | null = null;
    let processingError: string | null = null;
    let sourceCompletedInThisRun = false;
    let sourceInboxUnavailable = false;

    const settings = this.getSettings();
    const runtimeProof = readUpstreamUnpackRuntimeProof(this.db, jobId);
    const workdirProof = runtimeProof?.workdirProof ?? null;
    const knownRoots = [
      settings.unpackInboxRoot,
      settings.processingRoot,
      ...(workdirProof ? [workdirProof.processingRoot] : []),
      settings.waitingRoot,
      settings.galleryRoot,
      this.fallbackGalleryRoot
    ];
    const rawArchivePath = typeof row.source_archive_path === 'string' ? row.source_archive_path.trim() : '';
    let verifiedTargetArchive = isStrictAbsolutePath(rawArchivePath) ? path.normalize(rawArchivePath) : '';

    // Target 1: Original source archive inside unpackInboxRoot.
    // Skip completely if already completed in a prior partial attempt so retries NEVER touch a new same-name file.
    if (sourceState !== 'recycled' && sourceState !== 'already_absent') {
      try {
        throwIfAborted(effectiveSignal, 'upstream unpack cleanup');
        const inspected = await this.inspectSourceArchiveTargetForCleanup(settings.unpackInboxRoot, rawArchivePath);
        verifiedTargetArchive = inspected.targetArchive;

        if (inspected.kind === 'already_absent') {
          sourceState = 'already_absent';
          sourceCompletedInThisRun = true;
        } else {
          const expectedIdentity = validateStoredSourceArchiveIdentity(row);
          await this.verifySourceArchiveMatchesStoredIdentity(
            inspected.targetArchive,
            inspected.stat,
            expectedIdentity,
            effectiveSignal
          );
          throwIfAborted(effectiveSignal, 'upstream unpack cleanup');
          if (!this.isCleanupStillEligibleForRecycle(jobId)) {
            return this.getJob(jobId)!;
          }
          await this.recycler.recycle(inspected.targetArchive);
          sourceState = 'recycled';
          sourceCompletedInThisRun = true;
        }
      } catch (error) {
        if (error instanceof ServiceShuttingDownError || error instanceof ProcessAbortedError) {
          throw error;
        }
        sourceState = 'failed';
        if (error instanceof SafeArchiveUnpackError && error.code === 'UNPACK_INBOX_ROOT_UNAVAILABLE') {
          sourceInboxUnavailable = true;
        }
        const rawMsg = error instanceof Error ? error.message : String(error);
        sourceError = sanitizeCleanupDetailText(rawMsg, knownRoots) || '原压缩包回收失败';
      }
    }

    // Isolated best-effort durable checkpoint OUTSIDE Target 1's try/catch:
    // a transient DB failure here must NEVER revert an already-completed sourceState back to 'failed'.
    if (
      sourceCompletedInThisRun &&
      processingState !== 'recycled' &&
      processingState !== 'already_absent'
    ) {
      try {
        const checkpointAt = new Date().toISOString();
        const checkpointMsg =
          sourceState === 'recycled'
            ? '原压缩包已送入回收站，正在检查残留解包工作目录'
            : '原压缩包在本次清理前已不存在，正在检查残留解包工作目录';
        runInWriteTransaction(this.db, 'upstream_unpack_cleanup_checkpoint', () => {
          this.db
            .prepare(
              "UPDATE upstream_unpack_jobs SET cleanup_error = ?, updated_at = ? WHERE id = ? AND cleanup_status <> 'recycled'"
            )
            .run(formatCleanupProgressError(sourceState, 'pending', checkpointMsg), checkpointAt, jobId);
        });
      } catch {
        // Best-effort checkpoint; finalization transaction below will persist the authoritative state.
      }
    }

    // Target 2: Residual unpack processing directory (<processingRoot>/unpack-<jobId>).
    // G01: Strictly require valid ownership proof (processingRootKey + dev/ino + real directory) before recycling.
    if (processingState !== 'recycled' && processingState !== 'already_absent') {
      try {
        throwIfAborted(effectiveSignal, 'upstream unpack cleanup');
        if (!this.isCleanupStillEligibleForRecycle(jobId)) {
          return this.getJob(jobId)!;
        }
        const liveWorkdirProof = readUpstreamUnpackRuntimeProof(this.db, jobId)?.workdirProof ?? null;
        const checkVolumeOnline = async (rootToCheck: string): Promise<boolean> => {
          const procVolumeRoot = path.parse(path.resolve(rootToCheck)).root;
          if (!procVolumeRoot) return false;
          try {
            const volStat = await fs.stat(procVolumeRoot);
            return volStat.isDirectory();
          } catch {
            return false;
          }
        };

        if (liveWorkdirProof) {
          const verified = await verifyOwnedWorkDirIdentity(jobId, liveWorkdirProof);
          if (verified.status === 'root_missing') {
            const volumeRootOnline = await checkVolumeOnline(verified.processingRoot);
            if (sourceInboxUnavailable || !volumeRootOnline) {
              throw new SafeArchiveUnpackError(
                'PROCESSING_ROOT_UNAVAILABLE: 解包工作根目录所在磁盘或原始包目录当前不可用，已中止清理以免误判残留工作目录状态。',
                'PROCESSING_ROOT_UNAVAILABLE',
                409
              );
            }
            processingState = 'already_absent';
            this.clearWorkdirProofBestEffort(jobId);
          } else if (verified.status === 'absent') {
            processingState = 'already_absent';
            this.clearWorkdirProofBestEffort(jobId);
          } else if (verified.status === 'verified') {
            if (verifiedTargetArchive && this.foldPath(verified.workDir) === this.foldPath(verifiedTargetArchive)) {
              throw new SafeArchiveUnpackError(
                '残留解包工作目录与原压缩包路径冲突，已拒绝清理。',
                'RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT',
                409
              );
            }
            throwIfAborted(effectiveSignal, 'upstream unpack cleanup');
            if (
              !this.isCleanupStillEligibleForRecycle(jobId) ||
              !readUpstreamUnpackRuntimeProof(this.db, jobId)?.workdirProof
            ) {
              return this.getJob(jobId)!;
            }
            await this.recycler.recycle(verified.workDir);
            processingState = 'recycled';
            this.clearWorkdirProofBestEffort(jobId);
          } else {
            throw new SafeArchiveUnpackError(
              verified.reason,
              verified.status === 'unsafe_root' || verified.status === 'not_directory'
                ? 'RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT'
                : 'PROCESSING_WORKDIR_OWNERSHIP_UNVERIFIED',
              409
            );
          }
        } else {
          // No active workdir proof (already cleaned at unpack time or legacy row):
          // still fail closed if disk/root is offline or if an unowned path occupies unpack-<jobId>.
          const processingRootStat = await fs.lstat(settings.processingRoot, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
            if (isDefiniteNotFoundErrno(err)) return null;
            throw err;
          });
          if (!processingRootStat) {
            const volumeRootOnline = await checkVolumeOnline(settings.processingRoot);
            if (sourceInboxUnavailable || !volumeRootOnline) {
              throw new SafeArchiveUnpackError(
                'PROCESSING_ROOT_UNAVAILABLE: 解包工作根目录所在磁盘或原始包目录当前不可用，已中止清理以免误判残留工作目录状态。',
                'PROCESSING_ROOT_UNAVAILABLE',
                409
              );
            }
            processingState = 'already_absent';
          } else if (processingRootStat.isSymbolicLink() || !processingRootStat.isDirectory()) {
            throw new SafeArchiveUnpackError(
              '解包工作根目录不是常规目录，已拒绝清理残留目录。',
              'RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT',
              409
            );
          } else {
            const normalizedProcessingRoot = path.normalize(path.resolve(settings.processingRoot));
            const targetProcessingDir = path.normalize(path.join(normalizedProcessingRoot, `unpack-${jobId}`));
            const procStat = await fs.lstat(targetProcessingDir, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
              if (isDefiniteNotFoundErrno(err)) return null;
              throw err;
            });
            if (!procStat) {
              processingState = 'already_absent';
            } else if (procStat.isSymbolicLink() || !procStat.isDirectory()) {
              throw new SafeArchiveUnpackError(
                '残留解包工作目录不是常规目录，已拒绝清理。',
                'RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT',
                409
              );
            } else {
              throw new SafeArchiveUnpackError(
                'PROCESSING_WORKDIR_OWNERSHIP_UNVERIFIED: 缺少该解包工作目录的独占创建归属证明，已保留现目录及内容供人工核对，未送入回收站。',
                'PROCESSING_WORKDIR_OWNERSHIP_UNVERIFIED',
                409
              );
            }
          }
        }
      } catch (error) {
        if (error instanceof ServiceShuttingDownError || error instanceof ProcessAbortedError) {
          throw error;
        }
        processingState = 'failed';
        const rawMsg = error instanceof Error ? error.message : String(error);
        processingError = sanitizeCleanupDetailText(rawMsg, knownRoots) || '残留解包工作目录清理失败';
      }
    }

    const doneAt = new Date().toISOString();
    const sourceDone = sourceState === 'recycled' || sourceState === 'already_absent';
    const processingDone = processingState === 'recycled' || processingState === 'already_absent';

    if (sourceDone && processingDone) {
      const finalError = sourceState === 'already_absent' ? SOURCE_ARCHIVE_ALREADY_ABSENT_DETAIL : null;
      runInWriteTransaction(this.db, 'upstream_unpack_cleanup_finalize', () => {
        this.db
          .prepare(
            "UPDATE upstream_unpack_jobs SET cleanup_status = 'recycled', cleanup_error = ?, updated_at = ? WHERE id = ? AND cleanup_status <> 'recycled'"
          )
          .run(finalError, doneAt, jobId);
      });
      try {
        pruneCompletedUpstreamUnpackProvenance(this.db);
      } catch {
        // Best-effort retention pruning must never fail recycle completion.
      }
    } else {
      const perSideCap = sourceError && processingError ? 420 : 880;
      const parts: string[] = [];
      if (sourceError) {
        parts.push(sourceError.slice(0, perSideCap));
      }
      if (processingError) {
        const cappedProcError = processingError.slice(0, perSideCap);
        if (sourceState === 'recycled') {
          parts.push(`原压缩包已完成回收，但残留解包工作目录清理失败：${cappedProcError}`);
        } else if (sourceState === 'already_absent') {
          parts.push(`原压缩包在本次清理前已不存在，且残留解包工作目录清理失败：${cappedProcError}`);
        } else {
          parts.push(`残留解包工作目录清理失败：${cappedProcError}`);
        }
      }
      const combinedDetail = parts.join('；') || '清理失败';
      const persistedError = formatCleanupProgressError(sourceState, processingState, combinedDetail);
      runInWriteTransaction(this.db, 'upstream_unpack_cleanup_fail', () => {
        this.db
          .prepare(
            "UPDATE upstream_unpack_jobs SET cleanup_status = 'failed', cleanup_error = ?, updated_at = ? WHERE id = ? AND cleanup_status <> 'recycled'"
          )
          .run(persistedError, doneAt, jobId);
      });
    }

    invalidateUpstreamRadarCache();
    return this.getJob(jobId)!;
  }

  /**
   * Audited escape hatch for stale/orphaned `'unpacked'` jobs whose waiting directory was manually
   * moved, edited, skipped, or belongs to another volume (never deletes any disk files).
   * G04: Re-verifies the waiting target directory before archival so transient I/O/permission errors
   * or still-healthy directories are NEVER falsely archived.
   */
  dismissStaleUnpackedJob(
    jobId: number,
    options?: { reason?: string; allowPresentTarget?: boolean }
  ): UpstreamUnpackJobView {
    const reasonText =
      (options?.reason?.trim() || '已人工归档失效或不再通过解包台自动核销的解包记录（未删除任何磁盘文件）。').slice(
        0,
        300
      );
    const now = new Date().toISOString();
    const settings = this.getSettings();

    // G04: Pre-archive filesystem re-verification OUTSIDE the DB write lock.
    const preRow = this.db
      .prepare(
        'SELECT id, creator_id, status, waiting_parent_name, waiting_work_dir_name FROM upstream_unpack_jobs WHERE id = ?'
      )
      .get(jobId) as
      | {
          id: number;
          creator_id: number;
          status: UpstreamUnpackJobStatus;
          waiting_parent_name: string | null;
          waiting_work_dir_name: string | null;
        }
      | undefined;

    if (preRow && preRow.status === 'unpacked' && preRow.waiting_parent_name && preRow.waiting_work_dir_name) {
      const waitingRoot = path.normalize(path.resolve(settings.waitingRoot));
      let waitingRootStat: fsSync.BigIntStats | null = null;
      try {
        waitingRootStat = fsSync.lstatSync(waitingRoot, { bigint: true });
      } catch (error) {
        if (!isDefiniteNotFoundErrno(error)) {
          throw new SafeArchiveUnpackError(
            'WAITING_TARGET_UNREADABLE: 等待区根目录当前存在临时读写或权限异常，已拒绝归档以防误归档健康任务。',
            'WAITING_TARGET_UNREADABLE',
            409
          );
        }
        const waitVolRoot = path.parse(waitingRoot).root;
        let waitVolOnline = false;
        if (waitVolRoot) {
          try {
            waitVolOnline = fsSync.statSync(waitVolRoot).isDirectory();
          } catch {
            waitVolOnline = false;
          }
        }
        if (!waitVolOnline) {
          throw new SafeArchiveUnpackError(
            'WAITING_TARGET_UNREADABLE: 等待区根目录所在存储卷当前不可用，已拒绝归档以防误归档健康任务。',
            'WAITING_TARGET_UNREADABLE',
            409
          );
        }
      }
      if (waitingRootStat) {
        // P2-2: Fail closed if waitingRoot is a symlink or non-directory.
        if (waitingRootStat.isSymbolicLink() || !waitingRootStat.isDirectory()) {
          throw new SafeArchiveUnpackError(
            'WAITING_TARGET_UNREADABLE: 等待区根目录不是有效的常规目录（不允许软链接或文件），已拒绝归档。',
            'WAITING_TARGET_UNREADABLE',
            409
          );
        }
        const parentPath = path.join(waitingRoot, preRow.waiting_parent_name);
        let parentStat: fsSync.BigIntStats | null = null;
        try {
          parentStat = fsSync.lstatSync(parentPath, { bigint: true });
        } catch (error) {
          if (!isDefiniteNotFoundErrno(error)) {
            throw new SafeArchiveUnpackError(
              'WAITING_TARGET_UNREADABLE: 等待区博主目录当前存在临时读写或权限异常，已拒绝归档以防误归档健康任务。',
              'WAITING_TARGET_UNREADABLE',
              409
            );
          }
        }
        if (parentStat) {
          // P2-2: Fail closed if waiting parent directory is a symlink or non-directory.
          if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
            throw new SafeArchiveUnpackError(
              'WAITING_TARGET_UNREADABLE: 等待区博主目录不是有效的常规目录（不允许软链接或文件），已拒绝归档。',
              'WAITING_TARGET_UNREADABLE',
              409
            );
          }
          const targetPath = path.join(parentPath, preRow.waiting_work_dir_name);
          let targetStat: fsSync.BigIntStats | null = null;
          try {
            targetStat = fsSync.lstatSync(targetPath, { bigint: true });
          } catch (error) {
            if (!isDefiniteNotFoundErrno(error)) {
              throw new SafeArchiveUnpackError(
                'WAITING_TARGET_UNREADABLE: 等待区目标作品目录当前存在临时读写或权限异常，已拒绝归档以防误归档健康任务。',
                'WAITING_TARGET_UNREADABLE',
                409
              );
            }
          }
          if (targetStat && !targetStat.isSymbolicLink() && targetStat.isDirectory() && !options?.allowPresentTarget) {
            // Confirm readable directory entries too (catch EACCES/EIO inside the target dir).
            try {
              fsSync.readdirSync(targetPath);
            } catch (error) {
              if (!isDefiniteNotFoundErrno(error)) {
                throw new SafeArchiveUnpackError(
                  'WAITING_TARGET_UNREADABLE: 等待区目标作品目录当前无法正常读取，已拒绝归档以防误归档健康任务。',
                  'WAITING_TARGET_UNREADABLE',
                  409
                );
              }
            }
            // P2-1: Align strictly with LocalAdmissionWebService.workspace() — only block dismissal
            // with WAITING_TARGET_STILL_PRESENT when the on-disk directory still matches this job's
            // valid waiting provenance (dev/ino/rootKey/creatorId/names). Legacy provenance-less jobs
            // or replaced same-name directories (different dev/ino) are genuinely stale and dismissible.
            const provenance = readUpstreamUnpackProvenance(this.db, jobId);
            if (provenance) {
              let waitingRootKey: string;
              try {
                waitingRootKey = computeWaitingRootKey(canonicalizeLocalIngestPathSync(waitingRoot));
              } catch {
                throw new SafeArchiveUnpackError(
                  'WAITING_TARGET_UNREADABLE: 无法解析等待区根目录真实路径以核验来源证明，已拒绝归档。',
                  'WAITING_TARGET_UNREADABLE',
                  409
                );
              }
              const verification = verifyWaitingProvenanceRecord({
                provenance,
                expectedJobId: jobId,
                expectedCreatorId: Number(preRow.creator_id),
                expectedVolumeId: this.resolveTargetVolumeId(),
                expectedWaitingRootKey: waitingRootKey,
                expectedParentName: preRow.waiting_parent_name,
                expectedWorkDirName: preRow.waiting_work_dir_name,
                expectedDirDev: String(targetStat.dev),
                expectedDirIno: String(targetStat.ino)
              });
              if (verification.ok) {
                throw new SafeArchiveUnpackError(
                  'WAITING_TARGET_STILL_PRESENT: 复验发现等待区目标作品目录仍正常存在，已阻断误归档；请刷新后直接入库，或确认移走后再归档。',
                  'WAITING_TARGET_STILL_PRESENT',
                  409
                );
              }
            }
          }
        }
      }
    }

    runInWriteTransaction(this.db, 'upstream_unpack_dismiss_stale', () => {
      const row = this.db
        .prepare('SELECT id, status, staging_task_id, creator_id FROM upstream_unpack_jobs WHERE id = ?')
        .get(jobId) as
        | { id: number; status: UpstreamUnpackJobStatus; staging_task_id: number | null; creator_id: number }
        | undefined;
      if (!row) {
        throw new SafeArchiveUnpackError(`解包任务 #${jobId} 不存在。`, 'UNPACK_JOB_NOT_FOUND', 404);
      }
      if (row.status !== 'unpacked') {
        throw new SafeArchiveUnpackError(
          `解包任务 #${jobId} 当前状态为 ${row.status}，仅支持归档待入库（unpacked）记录。`,
          'UNPACK_JOB_NOT_DISMISSIBLE',
          409
        );
      }
      if (tableExists(this.db, 'local_admission_web_batches')) {
        const activeBatch = this.db
          .prepare(
            `SELECT id FROM local_admission_web_batches
             WHERE creator_id = ? AND state IN ('queued', 'running')
             LIMIT 1`
          )
          .get(row.creator_id) as { id: string } | undefined;
        if (activeBatch) {
          throw new SafeArchiveUnpackError(
            `该博主存在执行中的本地入库批次（${activeBatch.id}），请等待完成后再归档解包记录。`,
            'ADMISSION_IN_PROGRESS',
            409
          );
        }
      }
      const protectedPlanId = findProtectedPendingAdmissionUnpackJobs(this.db, new Set([jobId])).get(jobId);
      if (protectedPlanId) {
        throw new SafeArchiveUnpackError(
          `解包记录 #${jobId} 已被未完成的已确认本地入库计划（${protectedPlanId}）持有（可能已移入图库等待续跑），禁止归档；请先前往本地入库恢复或完成该计划。`,
          'ADMISSION_IN_PROGRESS',
          409
        );
      }

      this.db
        .prepare(
          `UPDATE upstream_unpack_jobs
           SET status = 'cancelled',
               error_code = 'STALE_UNPACK_DISMISSED',
               error_detail = ?,
               updated_at = ?
           WHERE id = ? AND status = 'unpacked'`
        )
        .run(reasonText, now, jobId);

      deleteUpstreamUnpackRuntimeProof(this.db, jobId);

      if (row.staging_task_id !== null && tableExists(this.db, 'upstream_staging_tasks')) {
        const taskRow = this.db
          .prepare('SELECT id, batch_id, status FROM upstream_staging_tasks WHERE id = ?')
          .get(row.staging_task_id) as { id: number; batch_id: string; status: string } | undefined;
        if (taskRow && taskRow.status === 'unpacked') {
          this.db
            .prepare(
              `UPDATE upstream_staging_tasks
               SET status = 'cancelled',
                   last_error = ?,
                   updated_at = ?
               WHERE id = ? AND status = 'unpacked'`
            )
            .run(`STALE_UNPACK_DISMISSED: ${reasonText}`.slice(0, 500), now, taskRow.id);
          refreshUpstreamStagingBatchStatusInTx(this.db, taskRow.batch_id, now);
        }
      }
    });

    invalidateUpstreamRadarCache();
    return this.getJob(jobId)!;
  }

  /**
   * Audited escape hatch for un-retryable cleanup failures (e.g. `SOURCE_ARCHIVE_IDENTITY_MISMATCH`,
   * `RECYCLE_PATH_OUTSIDE_ALLOWED_ROOT`, `SOURCE_ARCHIVE_IDENTITY_EVIDENCE_MISSING`).
   * Never touches disk; marks cleanup acknowledged so the persistent red alert clears cleanly.
   */
  acknowledgeCleanupFailure(jobId: number, options?: { reason?: string }): UpstreamUnpackJobView {
    if (SafeArchiveUnpacker.inFlightCleanups.get(this.db)?.has(jobId)) {
      throw new SafeArchiveUnpackError(
        `解包任务 #${jobId} 的原包回收流程正在执行中，请等待其结束后再执行人工确认。`,
        'CLEANUP_IN_FLIGHT',
        409
      );
    }

    const reasonText = (
      options?.reason?.trim() || '管理员已确认保留现文件或手工清理原压缩包，关闭回收失败告警。'
    ).slice(0, 300);
    const detail = `${MANUAL_CLEANUP_ACKNOWLEDGED_CODE}: ${reasonText}`;
    const now = new Date().toISOString();

    runInWriteTransaction(this.db, 'upstream_unpack_acknowledge_cleanup', () => {
      const row = this.db
        .prepare('SELECT id, status, cleanup_status FROM upstream_unpack_jobs WHERE id = ?')
        .get(jobId) as
        | { id: number; status: UpstreamUnpackJobStatus; cleanup_status: UpstreamUnpackCleanupStatus }
        | undefined;
      if (!row) {
        throw new SafeArchiveUnpackError(`解包任务 #${jobId} 不存在。`, 'UNPACK_JOB_NOT_FOUND', 404);
      }
      if (row.status !== 'ingested' || row.cleanup_status !== 'failed') {
        throw new SafeArchiveUnpackError(
          `解包任务 #${jobId} 当前状态（${row.status}/${row.cleanup_status}）不需要人工确认回收失败。`,
          'CLEANUP_NOT_FAILED',
          409
        );
      }
      this.db
        .prepare(
          `UPDATE upstream_unpack_jobs
           SET cleanup_status = 'recycled',
               cleanup_error = ?,
               updated_at = ?
           WHERE id = ? AND status = 'ingested' AND cleanup_status = 'failed'`
        )
        .run(detail, now, jobId);
      deleteUpstreamUnpackRuntimeProof(this.db, jobId);
    });
    try {
      pruneCompletedUpstreamUnpackProvenance(this.db);
    } catch {
      // Best-effort retention pruning must never fail cleanup acknowledgement.
    }

    invalidateUpstreamRadarCache();
    return this.getJob(jobId)!;
  }

  /**
   * Idempotent startup recovery for unpack jobs/tasks left in `'unpacking'` after a server crash or restart.
   * G03: Reconciles persisted publishIntent across both pre-rename and post-rename breakpoints.
   * G01: Only removes residual `unpack-<jobId>` directories when backed by a verified ownership proof
   * (exact processingRootKey, non-symlink directory, matching dev/ino/birthtimeNs).
   */
  async recoverInterruptedJobs(): Promise<UpstreamUnpackRecoverySummary> {
    if (!tableExists(this.db, 'upstream_unpack_jobs')) {
      return { recoveredJobCount: 0, revertedTaskCount: 0, cleanedDirCount: 0, recoveredJobIds: [] };
    }

    const now = new Date().toISOString();
    const hasStagingTables =
      tableExists(this.db, 'upstream_staging_tasks') && tableExists(this.db, 'upstream_staging_batches');

    const interruptedJobs = this.db
      .prepare("SELECT id, staging_task_id FROM upstream_unpack_jobs WHERE status = 'unpacking' ORDER BY id ASC")
      .all() as Array<{ id: number; staging_task_id: number | null }>;
    const pendingReviewJobs = this.db
      .prepare(
        "SELECT id, staging_task_id FROM upstream_unpack_jobs WHERE status = 'failed' AND error_code = 'UNPACK_PUBLISH_NEEDS_REVIEW' ORDER BY id ASC"
      )
      .all() as Array<{ id: number; staging_task_id: number | null }>;

    type PlannedJobRecovery = {
      jobId: number;
      stagingTaskId: number | null;
      originStatus: 'unpacking' | 'needs_review';
      workdirProof: UpstreamUnpackWorkdirProof | null;
      publishIntent: UpstreamUnpackPublishIntent | null;
      disposition:
        | { kind: 'interrupted' }
        | { kind: 'converged_not_moved' }
        | { kind: 'resumed_published'; intent: UpstreamUnpackPublishIntent; provenance: UpstreamUnpackWaitingProvenance }
        | { kind: 'needs_review'; reason: string };
    };

    const plannedRecoveries: PlannedJobRecovery[] = [];
    for (const row of interruptedJobs) {
      const jobId = Number(row.id);
      const stagingTaskId = row.staging_task_id === null ? null : Number(row.staging_task_id);
      const runtimeProof = readUpstreamUnpackRuntimeProof(this.db, jobId);
      const workdirProof = runtimeProof?.workdirProof ?? null;
      const intent = runtimeProof?.publishIntent ?? null;

      if (intent) {
        const reconciled = await this.inspectPublishIntentOnDisk(intent);
        if (reconciled.outcome === 'verified_published') {
          plannedRecoveries.push({
            jobId,
            stagingTaskId,
            originStatus: 'unpacking',
            workdirProof,
            publishIntent: intent,
            disposition: { kind: 'resumed_published', intent, provenance: reconciled.provenance }
          });
          continue;
        }
        if (reconciled.outcome === 'needs_review') {
          plannedRecoveries.push({
            jobId,
            stagingTaskId,
            originStatus: 'unpacking',
            workdirProof,
            publishIntent: intent,
            disposition: { kind: 'needs_review', reason: reconciled.reason }
          });
          continue;
        }
      }
      plannedRecoveries.push({
        jobId,
        stagingTaskId,
        originStatus: 'unpacking',
        workdirProof,
        publishIntent: intent,
        disposition: { kind: 'interrupted' }
      });
    }

    // E02: Idempotently re-verify UNPACK_PUBLISH_NEEDS_REVIEW jobs carrying preserved publishIntent
    // (e.g. after an offline waiting volume comes back online). Confirmed published -> unpacked + provenance;
    // definite not_moved on verified online waiting root -> converged back to retryable UNPACK_INTERRUPTED;
    // ongoing offline/conflict -> untouched, preserving publishIntent and error details.
    for (const row of pendingReviewJobs) {
      const jobId = Number(row.id);
      const stagingTaskId = row.staging_task_id === null ? null : Number(row.staging_task_id);
      const runtimeProof = readUpstreamUnpackRuntimeProof(this.db, jobId);
      const workdirProof = runtimeProof?.workdirProof ?? null;
      const intent = runtimeProof?.publishIntent ?? null;
      if (!intent) {
        continue;
      }
      const reconciled = await this.inspectPublishIntentOnDisk(intent);
      if (reconciled.outcome === 'verified_published') {
        plannedRecoveries.push({
          jobId,
          stagingTaskId,
          originStatus: 'needs_review',
          workdirProof,
          publishIntent: intent,
          disposition: { kind: 'resumed_published', intent, provenance: reconciled.provenance }
        });
      } else if (reconciled.outcome === 'not_moved') {
        plannedRecoveries.push({
          jobId,
          stagingTaskId,
          originStatus: 'needs_review',
          workdirProof,
          publishIntent: intent,
          disposition: { kind: 'converged_not_moved' }
        });
      }
    }

    const txSummary = runInWriteTransaction(this.db, 'upstream_unpack_recover_interrupted', () => {
      const recoveredJobIds: number[] = [];
      const resumedPublishedJobIds: number[] = [];
      const needsReviewJobIds: number[] = [];
      const handledStagingTaskIds = new Set<number>();
      const touchedBatchIds = new Set<string>();
      let revertedTaskCount = 0;

      const updateFailedJob = this.db.prepare(
        `UPDATE upstream_unpack_jobs
         SET status = 'failed',
             error_code = ?,
             error_detail = ?,
             updated_at = ?
         WHERE id = ? AND status = 'unpacking'`
      );
      const updateResumedJob = this.db.prepare(
        `UPDATE upstream_unpack_jobs
         SET status = 'unpacked',
             cleanup_status = 'not_ready',
             waiting_parent_name = ?,
             waiting_work_dir_name = ?,
             error_code = NULL,
             error_detail = NULL,
             updated_at = ?
         WHERE id = ? AND status = 'unpacking'`
      );
      const updateNeedsReviewResumedJob = this.db.prepare(
        `UPDATE upstream_unpack_jobs
         SET status = 'unpacked',
             cleanup_status = 'not_ready',
             waiting_parent_name = ?,
             waiting_work_dir_name = ?,
             error_code = NULL,
             error_detail = NULL,
             updated_at = ?
         WHERE id = ? AND status = 'failed' AND error_code = 'UNPACK_PUBLISH_NEEDS_REVIEW'`
      );
      const updateNeedsReviewNotMovedJob = this.db.prepare(
        `UPDATE upstream_unpack_jobs
         SET status = 'failed',
             error_code = 'UNPACK_INTERRUPTED',
             error_detail = ?,
             updated_at = ?
         WHERE id = ? AND status = 'failed' AND error_code = 'UNPACK_PUBLISH_NEEDS_REVIEW'`
      );
      const hasNewerJobForTaskStmt = this.db.prepare(
        'SELECT 1 FROM upstream_unpack_jobs WHERE staging_task_id = ? AND id > ? LIMIT 1'
      );
      const selectStagingTaskWithBatchStmt = hasStagingTables
        ? this.db.prepare(
            `SELECT t.id, t.batch_id, t.entry_id, t.status AS task_status, b.status AS batch_status
             FROM upstream_staging_tasks t
             JOIN upstream_staging_batches b ON b.id = t.batch_id
             WHERE t.id = ?`
          )
        : null;
      const hasConflictingActiveEntryTaskStmt = hasStagingTables
        ? this.db.prepare(
            `SELECT id FROM upstream_staging_tasks
             WHERE entry_id = ? AND id <> ?
               AND status IN ('pending', 'claimed', 'staged', 'downloaded', 'unpacking', 'unpacked')
             LIMIT 1`
          )
        : null;

      for (const plan of plannedRecoveries) {
        if (plan.originStatus === 'needs_review') {
          if (plan.disposition.kind === 'resumed_published') {
            const res = updateNeedsReviewResumedJob.run(
              plan.disposition.intent.waitingParentName,
              plan.disposition.intent.waitingWorkDirName,
              now,
              plan.jobId
            );
            if (Number(res.changes) === 1) {
              recoveredJobIds.push(plan.jobId);
              resumedPublishedJobIds.push(plan.jobId);
              writeUpstreamUnpackProvenance(this.db, plan.disposition.provenance);
              writeUpstreamUnpackRuntimeProof(this.db, {
                version: 1,
                unpackJobId: plan.jobId,
                workdirProof: plan.workdirProof,
                publishIntent: null
              });
              if (
                plan.stagingTaskId !== null &&
                hasStagingTables &&
                !hasNewerJobForTaskStmt.get(plan.stagingTaskId, plan.jobId)
              ) {
                const taskRow = selectStagingTaskWithBatchStmt?.get(plan.stagingTaskId) as
                  | {
                      id: number;
                      batch_id: string;
                      entry_id: number;
                      task_status: string;
                      batch_status: string;
                    }
                  | undefined;
                if (
                  taskRow &&
                  taskRow.batch_status !== 'cancelled' &&
                  taskRow.task_status === 'failed' &&
                  !hasConflictingActiveEntryTaskStmt?.get(Number(taskRow.entry_id), Number(taskRow.id))
                ) {
                  this.db
                    .prepare(
                      "UPDATE upstream_staging_tasks SET status = 'unpacked', last_error = NULL, updated_at = ? WHERE id = ? AND status = 'failed'"
                    )
                    .run(now, Number(taskRow.id));
                  handledStagingTaskIds.add(Number(taskRow.id));
                  touchedBatchIds.add(taskRow.batch_id);
                }
              }
            }
          } else if (plan.disposition.kind === 'converged_not_moved') {
            const res = updateNeedsReviewNotMovedJob.run(
              '等待区卷恢复在线后复核确认目标目录未移入等待区，已安全收敛为可重新解包状态',
              now,
              plan.jobId
            );
            if (Number(res.changes) === 1) {
              recoveredJobIds.push(plan.jobId);
              writeUpstreamUnpackRuntimeProof(this.db, {
                version: 1,
                unpackJobId: plan.jobId,
                workdirProof: plan.workdirProof,
                publishIntent: null
              });
              if (
                plan.stagingTaskId !== null &&
                hasStagingTables &&
                !hasNewerJobForTaskStmt.get(plan.stagingTaskId, plan.jobId)
              ) {
                const taskRow = selectStagingTaskWithBatchStmt?.get(plan.stagingTaskId) as
                  | {
                      id: number;
                      batch_id: string;
                      entry_id: number;
                      task_status: string;
                      batch_status: string;
                    }
                  | undefined;
                if (
                  taskRow &&
                  taskRow.batch_status !== 'cancelled' &&
                  taskRow.task_status === 'failed' &&
                  !hasConflictingActiveEntryTaskStmt?.get(Number(taskRow.entry_id), Number(taskRow.id))
                ) {
                  const taskRes = this.db
                    .prepare(
                      "UPDATE upstream_staging_tasks SET status = 'downloaded', last_error = '等待区卷恢复在线后复核确认目标目录未移入等待区，可重新扫描并解包', updated_at = ? WHERE id = ? AND status = 'failed'"
                    )
                    .run(now, Number(taskRow.id));
                  revertedTaskCount += Number(taskRes.changes);
                  handledStagingTaskIds.add(Number(taskRow.id));
                  touchedBatchIds.add(taskRow.batch_id);
                }
              }
            }
          }
          continue;
        }

        recoveredJobIds.push(plan.jobId);
        if (plan.disposition.kind === 'resumed_published') {
          const res = updateResumedJob.run(
            plan.disposition.intent.waitingParentName,
            plan.disposition.intent.waitingWorkDirName,
            now,
            plan.jobId
          );
          if (Number(res.changes) === 1) {
            resumedPublishedJobIds.push(plan.jobId);
            writeUpstreamUnpackProvenance(this.db, plan.disposition.provenance);
            writeUpstreamUnpackRuntimeProof(this.db, {
              version: 1,
              unpackJobId: plan.jobId,
              workdirProof: plan.workdirProof,
              publishIntent: null
            });
            if (plan.stagingTaskId !== null && hasStagingTables) {
              const taskRow = this.db
                .prepare('SELECT id, batch_id FROM upstream_staging_tasks WHERE id = ?')
                .get(plan.stagingTaskId) as { id: number; batch_id: string } | undefined;
              if (taskRow) {
                this.db
                  .prepare(
                    "UPDATE upstream_staging_tasks SET status = 'unpacked', last_error = NULL, updated_at = ? WHERE id = ? AND status = 'unpacking'"
                  )
                  .run(now, Number(taskRow.id));
                handledStagingTaskIds.add(Number(taskRow.id));
                touchedBatchIds.add(taskRow.batch_id);
              }
            }
          }
        } else if (plan.disposition.kind === 'needs_review') {
          const res = updateFailedJob.run('UNPACK_PUBLISH_NEEDS_REVIEW', plan.disposition.reason, now, plan.jobId);
          if (Number(res.changes) === 1) {
            needsReviewJobIds.push(plan.jobId);
            // P1-5: Preserve publishIntent for forensic inspection / offline waiting-volume re-verification.
            writeUpstreamUnpackRuntimeProof(this.db, {
              version: 1,
              unpackJobId: plan.jobId,
              workdirProof: plan.workdirProof,
              publishIntent: plan.publishIntent
            });
            // P1-4: Mark linked staging task 'failed' (NOT 'downloaded') and record it as handled
            // so the orphan-task sweep below does NOT revert it back to 'downloaded'.
            if (plan.stagingTaskId !== null && hasStagingTables) {
              const taskRow = this.db
                .prepare('SELECT id, batch_id FROM upstream_staging_tasks WHERE id = ?')
                .get(plan.stagingTaskId) as { id: number; batch_id: string } | undefined;
              if (taskRow) {
                this.db
                  .prepare(
                    "UPDATE upstream_staging_tasks SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ? AND status = 'unpacking'"
                  )
                  .run(plan.disposition.reason, now, Number(taskRow.id));
                handledStagingTaskIds.add(Number(taskRow.id));
                touchedBatchIds.add(taskRow.batch_id);
              }
            }
          }
        } else {
          const res = updateFailedJob.run(
            'UNPACK_INTERRUPTED',
            '服务重启导致上次解包中断，请重新扫描或重跑解包',
            now,
            plan.jobId
          );
          if (Number(res.changes) === 1) {
            writeUpstreamUnpackRuntimeProof(this.db, {
              version: 1,
              unpackJobId: plan.jobId,
              workdirProof: plan.workdirProof,
              publishIntent: null
            });
          }
        }
      }

      if (hasStagingTables) {
        const stuckTasks = this.db
          .prepare("SELECT id, batch_id FROM upstream_staging_tasks WHERE status = 'unpacking' ORDER BY id ASC")
          .all() as Array<{ id: number; batch_id: string }>;
        const revertTask = this.db.prepare(
          `UPDATE upstream_staging_tasks
           SET status = 'downloaded',
               last_error = '服务重启导致上次解包中断，可重新扫描并解包',
               updated_at = ?
           WHERE id = ? AND status = 'unpacking'`
        );
        for (const task of stuckTasks) {
          const taskId = Number(task.id);
          if (handledStagingTaskIds.has(taskId)) continue;
          const res = revertTask.run(now, taskId);
          revertedTaskCount += Number(res.changes);
          touchedBatchIds.add(task.batch_id);
        }
        for (const batchId of touchedBatchIds) {
          refreshUpstreamStagingBatchStatusInTx(this.db, batchId, now);
        }
      }

      return {
        recoveredJobCount: recoveredJobIds.length,
        revertedTaskCount,
        recoveredJobIds,
        resumedPublishedJobIds,
        needsReviewJobIds
      };
    });

    // G01 Exit 4: Clean residual workdirs ONLY when backed by a verified ownership proof.
    let cleanedDirCount = 0;
    for (const plan of plannedRecoveries) {
      if (await this.cleanupOwnedWorkDirIfVerified(plan.jobId, plan.workdirProof)) {
        cleanedDirCount += 1;
      }
    }

    if (txSummary.recoveredJobCount > 0 || txSummary.revertedTaskCount > 0) {
      invalidateUpstreamRadarCache();
    }

    return {
      recoveredJobCount: txSummary.recoveredJobCount,
      revertedTaskCount: txSummary.revertedTaskCount,
      cleanedDirCount,
      recoveredJobIds: txSummary.recoveredJobIds,
      ...(txSummary.resumedPublishedJobIds.length > 0
        ? { resumedPublishedJobIds: txSummary.resumedPublishedJobIds }
        : {}),
      ...(txSummary.needsReviewJobIds.length > 0 ? { needsReviewJobIds: txSummary.needsReviewJobIds } : {})
    };
  }
}
