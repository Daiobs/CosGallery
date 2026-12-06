import { createHash } from 'node:crypto';

import { normalizePath } from './path-utils.js';

export type IndexedFileStatus = 'unchanged' | 'new' | 'updated';

export interface FullScanOptions {
  repairUnchangedDerivatives: boolean;
  forceNewFileDerivatives: boolean;
  allowDerivativeMigration: boolean;
  /**
   * When true (e.g. post-commit verification scan after creator cross-volume rebind),
   * updates DB metadata/fingerprints honestly without deleting or synchronously
   * regenerating/transcoding derivatives during the scan (defers to lazy on-demand per #6=B).
   */
  deferDerivativeGeneration?: boolean;
}

export interface FolderScanFileFingerprint {
  relativePath: string;
  fileSize: number;
  mtimeMs: number;
}

export interface FolderScanSignature {
  signature: string;
  fileCount: number;
  maxMtimeMs: number;
  totalSize: number;
}

export interface FolderShortcutDecisionInput {
  currentSignature: string;
  /**
   * @deprecated Path/drive-letter rebinds preserve logical (volumeId, volumeUuid) identity
   * and no longer force skipping folder signatures (RFC §1.4). Use volumeIdentityChanged instead.
   */
  galleryRootChanged?: boolean;
  /**
   * @deprecated Use hasVerifiedVolumeBaseline instead. Kept as backward-compatible alias.
   */
  hasStoredGalleryRoot?: boolean;
  hasVerifiedVolumeBaseline?: boolean;
  volumeIdentityChanged?: boolean;
  hasMatchingIndexedFiles: boolean;
  repairUnchangedDerivatives: boolean;
  storedSignature: string | null;
}

export interface UnchangedImageRefreshDecisionInput {
  /**
   * @deprecated images.absolute_path is no longer authoritative across volume rebinds (RFC §1.4).
   * Drive-letter / root-path rebinds must NOT trigger 600k-row rewrites.
   */
  absolutePathChanged?: boolean;
  /**
   * @deprecated Use volumeIdentityChanged instead.
   */
  galleryRootChanged?: boolean;
  /**
   * @deprecated Use hasVerifiedVolumeBaseline instead. Kept as backward-compatible alias.
   */
  hasStoredGalleryRoot?: boolean;
  hasVerifiedVolumeBaseline?: boolean;
  volumeIdentityChanged?: boolean;
  isDeleted: boolean;
}

const defaultFullScanOptions: FullScanOptions = {
  repairUnchangedDerivatives: true,
  forceNewFileDerivatives: true,
  allowDerivativeMigration: true
};

export function resolveFullScanOptions(options: Partial<FullScanOptions> = {}): FullScanOptions {
  return {
    ...defaultFullScanOptions,
    ...options
  };
}

export function shouldQueueDerivativeJobForStatus(status: IndexedFileStatus, options: FullScanOptions): boolean {
  return status !== 'unchanged' || options.repairUnchangedDerivatives;
}

export function createFolderScanSignature(files: FolderScanFileFingerprint[]): FolderScanSignature {
  const normalizedFiles = files
    .map((file) => ({
      relativePath: normalizePath(file.relativePath),
      fileSize: file.fileSize,
      mtimeMs: Math.round(file.mtimeMs)
    }))
    .sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  const hash = createHash('sha1');
  let totalSize = 0;
  let maxMtimeMs = 0;

  for (const file of normalizedFiles) {
    totalSize += file.fileSize;
    maxMtimeMs = Math.max(maxMtimeMs, file.mtimeMs);
    hash.update(`${file.relativePath}:${file.fileSize}:${file.mtimeMs}\n`);
  }

  return {
    signature: hash.digest('hex'),
    fileCount: normalizedFiles.length,
    maxMtimeMs,
    totalSize
  };
}

export function shouldSkipFolderBySignature(input: FolderShortcutDecisionInput): boolean {
  if (input.repairUnchangedDerivatives) {
    return false;
  }

  const hasBaseline = input.hasVerifiedVolumeBaseline ?? input.hasStoredGalleryRoot ?? false;
  if (!hasBaseline || input.volumeIdentityChanged) {
    return false;
  }

  if (!input.hasMatchingIndexedFiles) {
    return false;
  }

  return input.storedSignature !== null && input.storedSignature === input.currentSignature;
}

export function shouldRefreshUnchangedImage(input: UnchangedImageRefreshDecisionInput): boolean {
  if (input.isDeleted) {
    return true;
  }

  const hasBaseline = input.hasVerifiedVolumeBaseline ?? input.hasStoredGalleryRoot ?? false;
  if (!hasBaseline || input.volumeIdentityChanged) {
    return true;
  }

  return false;
}

const primaryCollator = new Intl.Collator('en', {
  numeric: true,
  sensitivity: 'base',
  usage: 'sort'
});

const secondaryCollator = new Intl.Collator('en', {
  numeric: true,
  sensitivity: 'variant',
  usage: 'sort'
});

export function compareNaturalFilename(a: string, b: string): number {
  const primary = primaryCollator.compare(a, b);
  if (primary !== 0) return primary;

  const secondary = secondaryCollator.compare(a, b);
  if (secondary !== 0) return secondary;

  const normA = a.normalize('NFKD');
  const normB = b.normalize('NFKD');
  if (normA !== normB) {
    return normA < normB ? -1 : 1;
  }

  return a < b ? -1 : a > b ? 1 : 0;
}
