import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_MIN_DISK_RESERVE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const BYTES_PER_MIB = 1024 * 1024;

export interface DiskSpaceCheckInput {
  targetPath: string;
  role: string;
  requiredBytes: number;
  minReserveBytes?: number;
}

export interface DiskSpaceCheckResult {
  ok: boolean;
  role: string;
  availableBytes: number;
  requiredBytes: number;
  reserveBytes: number;
  totalNeededBytes: number;
}

export interface DiskSpaceGuardOptions {
  defaultReserveBytes?: number;
  statfs?: (targetPath: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;
  statfsSync?: (targetPath: string) => { bavail: number | bigint; bsize: number | bigint };
}

function formatMiB(bytes: number): string {
  return (Math.max(0, bytes) / BYTES_PER_MIB).toFixed(1);
}

function normalizeNonNegativeBytes(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function configuredReserveBytes(): number {
  const raw = process.env.COSGALLERY_DISK_MIN_RESERVE_BYTES?.trim();
  if (!raw) return DEFAULT_MIN_DISK_RESERVE_BYTES;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_MIN_DISK_RESERVE_BYTES;
}

export class InsufficientDiskSpaceError extends Error {
  readonly code = 'INSUFFICIENT_DISK_SPACE';
  readonly status = 507;
  readonly role: string;
  readonly requiredBytes: number;
  readonly availableBytes: number;
  readonly reserveBytes: number;
  readonly totalNeededBytes: number;
  readonly shortfallBytes: number;

  constructor(details: {
    role: string;
    requiredBytes: number;
    availableBytes: number;
    reserveBytes: number;
  }) {
    const requiredBytes = Math.max(0, Math.floor(details.requiredBytes));
    const availableBytes = Math.max(0, Math.floor(details.availableBytes));
    const reserveBytes = Math.max(0, Math.floor(details.reserveBytes));
    const totalNeededBytes = requiredBytes + reserveBytes;
    const shortfallBytes = Math.max(0, totalNeededBytes - availableBytes);
    const sanitizedRole = details.role.replace(/[^a-zA-Z0-9._-]/g, '') || 'storage';
    super(
      `Insufficient disk space on ${sanitizedRole}: need ${formatMiB(totalNeededBytes)} MB ` +
        `(${formatMiB(requiredBytes)} MB operation + ${formatMiB(reserveBytes)} MB reserve), ` +
        `only ${formatMiB(availableBytes)} MB available. Free space on the ${sanitizedRole} volume ` +
        '(for example by clearing temporary processing files or regenerating unused derivatives) ' +
        'without deleting original gallery media or historical recovery points.'
    );
    this.name = 'InsufficientDiskSpaceError';
    this.role = sanitizedRole;
    this.requiredBytes = requiredBytes;
    this.availableBytes = availableBytes;
    this.reserveBytes = reserveBytes;
    this.totalNeededBytes = totalNeededBytes;
    this.shortfallBytes = shortfallBytes;
  }
}

export async function resolveExistingAncestor(targetPath: string): Promise<string> {
  let cursor = path.resolve(targetPath);
  for (;;) {
    try {
      await fsPromises.access(cursor);
      return cursor;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return cursor;
      cursor = parent;
    }
  }
}

export function resolveExistingAncestorSync(targetPath: string): string {
  let cursor = path.resolve(targetPath);
  for (;;) {
    if (fs.existsSync(cursor)) return cursor;
    const parent = path.dirname(cursor);
    if (parent === cursor) return cursor;
    cursor = parent;
  }
}

function safeFileSizeSync(filePath: string): number {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

async function safeFileSize(filePath: string): Promise<number> {
  try {
    const stat = await fsPromises.stat(filePath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

/** Measures a SQLite database together with its -wal and -shm companion files. */
export function estimateSqliteTotalBytesSync(databasePath: string): number {
  return (
    safeFileSizeSync(databasePath) +
    safeFileSizeSync(`${databasePath}-wal`) +
    safeFileSizeSync(`${databasePath}-shm`)
  );
}

export async function estimateSqliteTotalBytes(databasePath: string): Promise<number> {
  const [main, wal, shm] = await Promise.all([
    safeFileSize(databasePath),
    safeFileSize(`${databasePath}-wal`),
    safeFileSize(`${databasePath}-shm`)
  ]);
  return main + wal + shm;
}

function availableBytesFromStats(stats: { bavail: number | bigint; bsize: number | bigint }): number {
  const blocks = Number(stats.bavail);
  const blockSize = Number(stats.bsize);
  if (!Number.isFinite(blocks) || !Number.isFinite(blockSize) || blocks <= 0 || blockSize <= 0) {
    return 0;
  }
  return Math.floor(blocks * blockSize);
}

export class DiskSpaceGuard {
  private readonly defaultReserveOverride: number | undefined;
  private readonly statfsImpl: ((targetPath: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>) | undefined;
  private readonly statfsSyncImpl: ((targetPath: string) => { bavail: number | bigint; bsize: number | bigint }) | undefined;

  constructor(options: DiskSpaceGuardOptions = {}) {
    this.defaultReserveOverride = options.defaultReserveBytes !== undefined
      ? normalizeNonNegativeBytes(options.defaultReserveBytes, DEFAULT_MIN_DISK_RESERVE_BYTES)
      : undefined;
    this.statfsImpl = options.statfs;
    this.statfsSyncImpl = options.statfsSync;
  }

  private resolveReserveBytes(override?: number): number {
    if (override !== undefined) {
      return normalizeNonNegativeBytes(override, DEFAULT_MIN_DISK_RESERVE_BYTES);
    }
    if (this.defaultReserveOverride !== undefined) {
      return this.defaultReserveOverride;
    }
    return configuredReserveBytes();
  }

  async checkSpace(input: DiskSpaceCheckInput): Promise<DiskSpaceCheckResult> {
    const anchor = await resolveExistingAncestor(input.targetPath);
    const stats = this.statfsImpl ? await this.statfsImpl(anchor) : await fsPromises.statfs(anchor);
    const availableBytes = availableBytesFromStats(stats);
    const requiredBytes = normalizeNonNegativeBytes(input.requiredBytes, 0);
    const reserveBytes = this.resolveReserveBytes(input.minReserveBytes);
    const totalNeededBytes = requiredBytes + reserveBytes;
    return {
      ok: availableBytes >= totalNeededBytes,
      role: input.role,
      availableBytes,
      requiredBytes,
      reserveBytes,
      totalNeededBytes
    };
  }

  async assertSufficientSpace(input: DiskSpaceCheckInput): Promise<DiskSpaceCheckResult> {
    const result = await this.checkSpace(input);
    if (!result.ok) {
      throw new InsufficientDiskSpaceError({
        role: result.role,
        requiredBytes: result.requiredBytes,
        availableBytes: result.availableBytes,
        reserveBytes: result.reserveBytes
      });
    }
    return result;
  }

  checkSpaceSync(input: DiskSpaceCheckInput): DiskSpaceCheckResult {
    const anchor = resolveExistingAncestorSync(input.targetPath);
    const stats = this.statfsSyncImpl ? this.statfsSyncImpl(anchor) : fs.statfsSync(anchor);
    const availableBytes = availableBytesFromStats(stats);
    const requiredBytes = normalizeNonNegativeBytes(input.requiredBytes, 0);
    const reserveBytes = this.resolveReserveBytes(input.minReserveBytes);
    const totalNeededBytes = requiredBytes + reserveBytes;
    return {
      ok: availableBytes >= totalNeededBytes,
      role: input.role,
      availableBytes,
      requiredBytes,
      reserveBytes,
      totalNeededBytes
    };
  }

  assertSufficientSpaceSync(input: DiskSpaceCheckInput): DiskSpaceCheckResult {
    const result = this.checkSpaceSync(input);
    if (!result.ok) {
      throw new InsufficientDiskSpaceError({
        role: result.role,
        requiredBytes: result.requiredBytes,
        availableBytes: result.availableBytes,
        reserveBytes: result.reserveBytes
      });
    }
    return result;
  }
}

export const diskSpaceGuard = new DiskSpaceGuard();
