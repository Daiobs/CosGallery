import fs from 'node:fs/promises';
import path from 'node:path';

export const WINDOWS_RESERVED_DEVICE_NAME_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export interface ArchiveSafetyLimits {
  maxTotalUncompressedBytes: number;
  maxEntries: number;
  maxSingleEntryBytes: number;
  maxCompressionRatio: number;
  compressionRatioThresholdBytes: number;
}

export const DEFAULT_ARCHIVE_SAFETY_LIMITS: Readonly<ArchiveSafetyLimits> = {
  maxTotalUncompressedBytes: 32 * 1024 * 1024 * 1024, // 32 GiB
  maxEntries: 50_000,
  maxSingleEntryBytes: 8 * 1024 * 1024 * 1024, // 8 GiB
  maxCompressionRatio: 200,
  compressionRatioThresholdBytes: 256 * 1024 * 1024 // 256 MiB
};

export interface ArchiveSafetySummary {
  entryCount: number;
  totalUncompressedBytes: number;
  maxEntryBytes: number;
  compressionRatio: number;
}

export interface SevenZipListingEntry {
  path: string;
  fields: Map<string, string>;
}

export class ArchiveSafetyError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly review = false
  ) {
    super(message);
    this.name = 'ArchiveSafetyError';
  }
}

export function sanitizeSecret(value: string, secret: string): string {
  return secret.length > 0 ? value.split(secret).join('[REDACTED]') : value;
}

export function sanitizeSecrets(value: string, secrets: readonly string[]): string {
  let result = value;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      result = result.split(secret).join('[REDACTED]');
    }
  }
  return result;
}

export type DetectedArchiveMagicFormat = '7z' | 'zip' | 'rar';

/**
 * Identifies archive format strictly by inspecting the leading magic bytes (first 16 bytes),
 * completely independent of filename extension.
 */
export function detectArchiveMagicFromBuffer(header: Uint8Array): DetectedArchiveMagicFormat | null {
  if (header.length >= 6) {
    // 7-Zip: 37 7A BC AF 27 1C
    if (
      header[0] === 0x37 &&
      header[1] === 0x7a &&
      header[2] === 0xbc &&
      header[3] === 0xaf &&
      header[4] === 0x27 &&
      header[5] === 0x1c
    ) {
      return '7z';
    }
  }
  if (header.length >= 4) {
    // ZIP: 50 4B 03 04 (local file header) or 50 4B 05 06 (empty) or 50 4B 07 08 (spanned)
    if (
      header[0] === 0x50 &&
      header[1] === 0x4b &&
      ((header[2] === 0x03 && header[3] === 0x04) ||
        (header[2] === 0x05 && header[3] === 0x06) ||
        (header[2] === 0x07 && header[3] === 0x08))
    ) {
      return 'zip';
    }
  }
  if (header.length >= 7) {
    // RAR4: 52 61 72 21 1A 07 00  |  RAR5: 52 61 72 21 1A 07 01 00
    if (
      header[0] === 0x52 &&
      header[1] === 0x61 &&
      header[2] === 0x72 &&
      header[3] === 0x21 &&
      header[4] === 0x1a &&
      header[5] === 0x07 &&
      (header[6] === 0x00 || (header.length >= 8 && header[6] === 0x01 && header[7] === 0x00))
    ) {
      return 'rar';
    }
  }
  return null;
}

export async function detectArchiveMagicFile(filePath: string): Promise<DetectedArchiveMagicFormat | null> {
  const handle = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buf, 0, 16, 0);
    return detectArchiveMagicFromBuffer(buf.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

export async function discoverContentRoot(levelTwoRoot: string): Promise<string> {
  let current = levelTwoRoot;
  for (;;) {
    const entries = await fs.readdir(current, { withFileTypes: true });
    const visible = entries.filter((entry) => entry.name !== '__MACOSX' && entry.name !== '.DS_Store');
    const files = visible.filter((entry) => !entry.isDirectory());
    const directories = visible.filter((entry) => entry.isDirectory());
    if (files.length === 0 && directories.length === 1) {
      current = path.join(current, directories[0]!.name);
      continue;
    }
    return current;
  }
}

export function parseSevenZipListingEntries(stdout: string): SevenZipListingEntry[] {
  const cleaned = stdout.replace(/^\uFEFF/, '');
  const lines = cleaned.split(/\r?\n/);
  const separatorIndex = lines.findIndex((line) => line.trim() === '----------');
  const bodyLines = separatorIndex >= 0 ? lines.slice(separatorIndex + 1) : lines;

  const entries: SevenZipListingEntry[] = [];
  let fields = new Map<string, string>();
  const flush = (): void => {
    if (fields.size === 0) return;
    const entryPath = fields.get('Path')?.trim() ?? '';
    if (entryPath) {
      entries.push({ path: entryPath, fields });
    }
    fields = new Map();
  };

  for (const line of bodyLines) {
    if (!line.trim()) {
      flush();
      continue;
    }
    const delimiter = line.indexOf(' = ');
    if (delimiter <= 0) continue;
    const key = line.slice(0, delimiter).trim();
    const value = line.slice(delimiter + 3).trim();
    if (key === 'Path' && fields.has('Path')) {
      flush();
    }
    fields.set(key, value);
  }
  flush();
  return entries;
}

export function isSymlinkOrReparseEntry(fields: Map<string, string>): boolean {
  for (const key of fields.keys()) {
    if (/(?:symbolic|hard)\s*link|reparse/i.test(key)) return true;
  }
  const attributes = fields.get('Attributes') ?? '';
  const mode = fields.get('Mode') ?? '';
  if (/reparse|\bsymlink\b|\blink\b/i.test(attributes)) return true;
  // 7-Zip Windows/NTFS attribute tokens use uppercase L for symlink/reparse points (e.g. "L", "D L", "D...L", "....L").
  if (/(?:^|\s)[A-Z_.-]*L[A-Z_.-]*(?:\s|$)/.test(attributes)) return true;
  for (const field of [attributes, mode]) {
    if (/(?:^|\s)l[rwxStTs-]{9}(?:\s|$)/.test(field)) return true;
  }
  if (mode && /^0?[0-7]{5,6}$/.test(mode)) {
    const fileType = Number.parseInt(mode, 8) & 0o170000;
    if (fileType === 0o120000) return true;
  }
  return false;
}

export function assertSafeArchiveEntry(entryPath: string): void {
  const normalized = entryPath.replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (
    !normalized ||
    /[\x00-\x1f\x7f]/.test(normalized) ||
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.includes(':') ||
    parts.some((part) => part === '..' || WINDOWS_RESERVED_DEVICE_NAME_PATTERN.test(part))
  ) {
    throw new ArchiveSafetyError('UNSAFE_ARCHIVE_PATH', `Archive entry uses an unsafe path: ${entryPath}`, true);
  }
}

export function assertArchiveListingSafe(
  stdout: string,
  archiveSizeBytes: number,
  limits: Partial<ArchiveSafetyLimits> = {}
): ArchiveSafetySummary {
  const effective: ArchiveSafetyLimits = {
    maxTotalUncompressedBytes: limits.maxTotalUncompressedBytes ?? DEFAULT_ARCHIVE_SAFETY_LIMITS.maxTotalUncompressedBytes,
    maxEntries: limits.maxEntries ?? DEFAULT_ARCHIVE_SAFETY_LIMITS.maxEntries,
    maxSingleEntryBytes: limits.maxSingleEntryBytes ?? DEFAULT_ARCHIVE_SAFETY_LIMITS.maxSingleEntryBytes,
    maxCompressionRatio: limits.maxCompressionRatio ?? DEFAULT_ARCHIVE_SAFETY_LIMITS.maxCompressionRatio,
    compressionRatioThresholdBytes:
      limits.compressionRatioThresholdBytes ?? DEFAULT_ARCHIVE_SAFETY_LIMITS.compressionRatioThresholdBytes
  };

  const entries = parseSevenZipListingEntries(stdout);
  let entryCount = 0;
  let totalUncompressedBytes = 0;
  let maxEntryBytes = 0;

  for (const entry of entries) {
    assertSafeArchiveEntry(entry.path);
    if (isSymlinkOrReparseEntry(entry.fields)) {
      throw new ArchiveSafetyError(
        'UNSAFE_ARCHIVE_PATH',
        `Archive entry uses a symlink or reparse point: ${entry.path}`,
        true
      );
    }

    entryCount += 1;
    if (entryCount > effective.maxEntries) {
      throw new ArchiveSafetyError(
        'ARCHIVE_BOMB_DETECTED',
        `Archive exceeds maximum allowed entry count (${effective.maxEntries})`,
        true
      );
    }

    const rawSize = entry.fields.get('Size');
    if (rawSize !== undefined && rawSize.length > 0) {
      if (!/^\d+$/.test(rawSize)) {
        throw new ArchiveSafetyError(
          'ARCHIVE_BOMB_DETECTED',
          `Archive entry reports an invalid uncompressed size: ${entry.path}`,
          true
        );
      }
      const size = Number(rawSize);
      if (!Number.isSafeInteger(size) || size < 0 || size > effective.maxSingleEntryBytes) {
        throw new ArchiveSafetyError(
          'ARCHIVE_BOMB_DETECTED',
          `Archive entry exceeds maximum single-entry uncompressed size (${effective.maxSingleEntryBytes} bytes): ${entry.path}`,
          true
        );
      }
      if (size > maxEntryBytes) maxEntryBytes = size;
      totalUncompressedBytes += size;
      if (!Number.isSafeInteger(totalUncompressedBytes) || totalUncompressedBytes > effective.maxTotalUncompressedBytes) {
        throw new ArchiveSafetyError(
          'ARCHIVE_BOMB_DETECTED',
          `Archive exceeds maximum total uncompressed size (${effective.maxTotalUncompressedBytes} bytes)`,
          true
        );
      }
    }
  }

  const denominator = Math.max(Number.isFinite(archiveSizeBytes) && archiveSizeBytes > 0 ? archiveSizeBytes : 1, 1);
  const compressionRatio = totalUncompressedBytes / denominator;
  if (
    totalUncompressedBytes > effective.compressionRatioThresholdBytes &&
    compressionRatio > effective.maxCompressionRatio
  ) {
    throw new ArchiveSafetyError(
      'ARCHIVE_BOMB_DETECTED',
      `Archive compression ratio (${compressionRatio.toFixed(1)}x) exceeds safety limit (${effective.maxCompressionRatio}x)`,
      true
    );
  }

  return {
    entryCount,
    totalUncompressedBytes,
    maxEntryBytes,
    compressionRatio
  };
}
