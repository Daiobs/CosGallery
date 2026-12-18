import fs from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import { EXCLUDED_FOLDERS_SETTING_KEY } from '../constants/app-setting-keys.js';
import { databaseManager } from '../db/database.js';
import {
  assertCreatorVolumeInvariants,
  normalizeCreatorFolderOccupationKey,
  PRIMARY_VOLUME_ID,
  resolveVolumeIdByRootPath,
  type StorageVolumeIdentityMeta
} from '../db/storage-volume-bootstrap.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import { invalidateGalleryStatisticsCache } from './gallery-statistics-cache.js';
import { libraryIdentityService } from './library-identity-service.js';
import { VolumeAvailabilityError } from './volume-resolver.js';
import { RETAINED_ORIGINALS_DIRECTORY } from '../constants/retained-originals.js';
import { LocalCreatorFolderBridgeService, normalizedAbsoluteCreatorPath } from './local-creator-folder-bridge-service.js';
import { WorkIdentityService } from './work-identity-service.js';
import { normalizeCreatorIdentity } from '../utils/creator-identity.js';
import {
  getEffectiveExcludedFolderRules,
  matchesExcludedFolder,
  parseExcludedFolderRulesFromSetting
} from '../utils/excluded-folder-rules.js';
import { SUPPORTED_VIDEO_EXTENSIONS } from '../utils/image-utils.js';
import { isHiddenPath, matchesRelativeRoot } from '../utils/path-utils.js';
import { parseWorkTitle } from '../utils/work-title.js';
import { isWorkTitleCandidate } from '../utils/work-title-candidate.js';
import { localWorkHasUsableIndexedMediaSql } from './archive-local-fulfillment-service.js';
import {
  areCostuanTitlesCompatible,
  parseCostuanNumbering
} from './costuan-numbering-service.js';

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif']);
const VIDEO_EXTENSIONS = SUPPORTED_VIDEO_EXTENSIONS;
const ADVERTISEMENT_EXTENSIONS = new Set(['.html', '.htm', '.txt', '.url']);
const CATALOG_SYSTEM_DIRECTORY_NAMES = new Set([
  '$recycle.bin',
  'system volume information',
  'recycler',
  'lost+found',
  '@eadir',
  '#recycle',
  '__macosx'
]);

type IndexedWorkStats = {
  imageCount: number;
  videoCount: number;
  advertisementFileCount: number;
  otherFileCount: number;
  totalBytes: number;
};

type PersistentLocalFolderRow = {
  id: number;
  creator_id: number | null;
  root_path: string;
  absolute_path: string;
  relative_path: string;
  match_method: string | null;
  gallery_folder_id: number | null;
  folder_path: string | null;
};

interface CatalogDirectoryScanOptions {
  excludedFolderRules?: string[];
  managedGalleryRelativeIgnores?: string[];
  indexedWorkStatsByKey?: Map<string, IndexedWorkStats>;
  skipCreatorOccupationKeys?: ReadonlySet<string>;
  observedTopLevelDirNames?: string[];
}

function foldCatalogPath(value: string): string {
  return process.platform === 'win32' ? value.toLocaleLowerCase() : value;
}

function shouldIgnoreCatalogDirectory(
  entryName: string,
  relativePath: string,
  options?: CatalogDirectoryScanOptions
): boolean {
  if (isHiddenPath(relativePath) || CATALOG_SYSTEM_DIRECTORY_NAMES.has(entryName.toLocaleLowerCase())) {
    return true;
  }
  if (options?.excludedFolderRules && options.excludedFolderRules.length > 0) {
    if (matchesExcludedFolder(relativePath, options.excludedFolderRules)) {
      return true;
    }
  }
  if (options?.managedGalleryRelativeIgnores && options.managedGalleryRelativeIgnores.length > 0) {
    if (matchesRelativeRoot(relativePath, options.managedGalleryRelativeIgnores)) {
      return true;
    }
  }
  return false;
}

type MatchStatus = 'matched' | 'unmatched' | 'ambiguous';

type LocalWorkSnapshot = {
  relativePath: string;
  absolutePath: string;
  folderName: string;
  parsedSourceOrder: number | null;
  numberingKey: string | null;
  imageCount: number;
  videoCount: number;
  advertisementFileCount: number;
  otherFileCount: number;
  totalBytes: number;
};

type LocalCreatorSnapshot = {
  relativePath: string;
  absolutePath: string;
  folderName: string;
  works: LocalWorkSnapshot[];
};

export type LocalCreatorReconciliationScope = {
  creatorId: number;
  folderName: string;
};

type ExistingLocalWorkLink = {
  id: number;
  relative_path: string;
  work_id: number | null;
  post_id: number | null;
  parsed_source_order: number | null;
  match_status: MatchStatus;
  match_method: string | null;
  work_creator_id: number | null;
  is_work_removed: number;
  identity_policy: string;
};

type RemoteWorkRow = {
  work_id: number;
  source_work_id: string;
  source_order: number | null;
  source_order_label: string | null;
  source_title: string;
  metadata_json: string | null;
};

export type LocalReconciliationResult = {
  bridgeReview: Array<{ catalogFolderId:number; status:string; candidates:number[] }>;
  rootPath: string;
  creatorFolders: number;
  matchedCreatorFolders: number;
  unmatchedCreatorFolders: string[];
  ambiguousCreatorFolders: string[];
  localWorks: number;
  matchedWorks: number;
  unmatchedWorks: number;
  ambiguousWorks: number;
};

export type CreatorReconciliationReport = {
  creatorId: number;
  creatorName: string;
  preference: 'liked' | 'kept' | null;
  rating: 'R15' | 'R18' | null;
  remoteWorks: number;
  localWorks: number;
  matchedWorks: number;
  missingWorks: Array<{
    workId: number;
    source: string;
    collectionId: string;
    sourceOrder: number | null;
    sourceOrderLabel: string | null;
    title: string;
  }>;
  unresolvedLocalWorks: Array<{
    folderName: string;
    relativePath: string;
    parsedSourceOrder: number | null;
    status: MatchStatus;
  }>;
};

export type ArchiveCatalogReport = {
  generatedAt: string;
  rootPath: string | null;
  summary: {
    creators: number;
    creatorsWithRemoteWorks: number;
    creatorsWithLocalWorks: number;
    remoteWorks: number;
    localWorks: number;
    matchedWorks: number;
    missingWorks: number;
    unresolvedCreatorFolders: number;
    unresolvedLocalWorks: number;
  };
  unresolvedCreatorFolders: Array<{
    folderName: string;
    relativePath: string;
    status: 'unmatched' | 'ambiguous';
  }>;
  creators: CreatorReconciliationReport[];
};

function withTransaction<T>(database: DatabaseSync, operation: () => T): T {
  // Both callers run synchronous catalog mutations after filesystem preparation.
  // Reserve the top-level writer before reading identity: a deferred read snapshot
  // cannot upgrade while the independent catalog publisher owns the writer.
  const ownWriteTransaction = !database.isTransaction;
  database.exec(ownWriteTransaction ? 'BEGIN IMMEDIATE' : 'SAVEPOINT archive_catalog_import');
  try {
    const result = operation();
    database.exec(ownWriteTransaction ? 'COMMIT' : 'RELEASE archive_catalog_import');
    invalidateGalleryStatisticsCache();
    return result;
  } catch (error) {
    database.exec(ownWriteTransaction ? 'ROLLBACK' : 'ROLLBACK TO archive_catalog_import; RELEASE archive_catalog_import');
    throw error;
  }
}

function toPosixRelative(value: string): string {
  return value.split(path.sep).join('/');
}

export function parseArchiveSourceOrder(value: string): number | null {
  const leaf = path.basename(value.replace(/\\/g, '/'));
  return parseCostuanNumbering(leaf)?.order ?? null;
}

function remoteWorkNumberingKey(work: RemoteWorkRow): string | null {
  if (work.metadata_json) {
    try {
      const metadata = JSON.parse(work.metadata_json) as { sourceOrderKey?: unknown };
      if (typeof metadata.sourceOrderKey === 'string' && metadata.sourceOrderKey.trim()) {
        return metadata.sourceOrderKey.trim();
      }
    } catch {
      // Legacy metadata remains usable through source_order_label/source_work_id.
    }
  }
  return parseCostuanNumbering(work.source_order_label ?? work.source_work_id)?.key ?? null;
}

async function inspectWorkDirectory(
  rootPath: string,
  workPath: string,
  scanOptions?: CatalogDirectoryScanOptions
): Promise<LocalWorkSnapshot> {
  let imageCount = 0;
  let videoCount = 0;
  let advertisementFileCount = 0;
  let otherFileCount = 0;
  let totalBytes = 0;
  const pending = [workPath];

  while (pending.length > 0) {
    const current = pending.pop()!;
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolutePath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (current === workPath && entry.name === RETAINED_ORIGINALS_DIRECTORY) continue;
        const relativeSubdir = toPosixRelative(path.relative(rootPath, absolutePath));
        if (shouldIgnoreCatalogDirectory(entry.name, relativeSubdir, scanOptions)) continue;
        pending.push(absolutePath);
        continue;
      }
      if (!entry.isFile()) continue;

      const extension = path.extname(entry.name).toLocaleLowerCase();
      const stat = await fs.stat(absolutePath);
      totalBytes += stat.size;
      if (IMAGE_EXTENSIONS.has(extension)) imageCount += 1;
      else if (VIDEO_EXTENSIONS.has(extension)) videoCount += 1;
      else if (ADVERTISEMENT_EXTENSIONS.has(extension)) advertisementFileCount += 1;
      else otherFileCount += 1;
    }
  }

  const numbering = parseCostuanNumbering(path.basename(workPath));
  return {
    relativePath: toPosixRelative(path.relative(rootPath, workPath)),
    absolutePath: workPath,
    folderName: path.basename(workPath),
    parsedSourceOrder: numbering?.order ?? null,
    numberingKey: numbering?.key ?? null,
    imageCount,
    videoCount,
    advertisementFileCount,
    otherFileCount,
    totalBytes
  };
}

export class CatalogReconcileSafetyError extends Error {
  readonly code = 'CATALOG_ROOT_REVERIFY_FAILED' as const;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CatalogReconcileSafetyError';
  }
}

export interface LocalRootReconciliationSafetyOptions {
  volumeId?: number;
  expectedTopLevelDirNames?: string[];
  expectedWorkRelativePaths?: string[];
  verifyGalleryRootIdentity?: boolean;
  /**
   * P1-2: When true (invoked right after a trusted ScannerService gallery scan),
   * still verifies the lightweight 2-level directory skeleton on disk (preserving CG5-02),
   * while reusing freshly indexed `folders`/`images` counts & byte totals instead of
   * re-running recursive per-file `readdir` + `fs.stat` across 600k+ files.
   */
  preferIndexedGallery?: boolean;
  /**
   * Normalized creator occupation keys (NFKC + lowercase) owned by this volume that are
   * temporarily absent on disk because they are protected as pending cross-volume rebind
   * candidates. Deactivation of their LocalCreatorFolder & LocalWork rows is frozen until
   * explicit rebind confirmation.
   */
  protectedRebindSourceOccupationKeys?: string[];
  /**
   * Normalized creator occupation keys (NFKC + lowercase) physically present on this volume
   * that belong to another volume and are pending cross-volume rebind confirmation.
   * Skipped during reconciliation so neither duplicate unlinked rows nor cross-volume
   * invariant conflicts are produced before explicit rebind.
   */
  protectedRebindTargetOccupationKeys?: string[];
}

async function scanLocalRoot(
  rootPath: string,
  onProgress?: (message: string) => void,
  scanOptions?: CatalogDirectoryScanOptions
): Promise<LocalCreatorSnapshot[]> {
  const resolvedRoot = path.resolve(rootPath);
  const rootStat = await fs.lstat(resolvedRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new CatalogReconcileSafetyError('图库根目录不是安全的直接文件夹，已中止账本扫描。');
  }

  const creatorEntries = (await fs.readdir(resolvedRoot, { withFileTypes: true }))
    .filter(
      (entry) =>
        entry.isDirectory()
        && !entry.isSymbolicLink()
        && !shouldIgnoreCatalogDirectory(entry.name, entry.name, scanOptions)
    )
    .sort((left, right) => left.name.localeCompare(right.name, 'zh-CN', { numeric: true }));

  if (scanOptions?.observedTopLevelDirNames) {
    for (const entry of creatorEntries) {
      scanOptions.observedTopLevelDirNames.push(entry.name);
    }
  }

  const activeCreatorEntries =
    scanOptions?.skipCreatorOccupationKeys && scanOptions.skipCreatorOccupationKeys.size > 0
      ? creatorEntries.filter(
          (entry) => !scanOptions.skipCreatorOccupationKeys!.has(normalizeCreatorFolderOccupationKey(entry.name))
        )
      : creatorEntries;
  const snapshots: LocalCreatorSnapshot[] = [];

  for (const [index, creatorEntry] of activeCreatorEntries.entries()) {
    onProgress?.(`[${index + 1}/${activeCreatorEntries.length}] 只读扫描 ${creatorEntry.name}`);
    snapshots.push(await scanLocalCreatorDirectory(resolvedRoot, creatorEntry.name, undefined, scanOptions));
  }

  return snapshots;
}

function assertDirectCreatorFolderName(folderName: string): string {
  const trimmed = folderName.trim();
  if (
    !trimmed
    || trimmed === '.'
    || trimmed === '..'
    || /[\\/]/u.test(trimmed)
    || path.basename(trimmed) !== trimmed
  ) {
    throw new Error('博主文件夹必须是图库根目录下的单个直接子目录。');
  }
  return trimmed;
}

async function resolveDirectCreatorFolder(rootPath: string, folderName: string): Promise<string> {
  const checkedName = assertDirectCreatorFolderName(folderName);
  const entries = await fs.readdir(rootPath, { withFileTypes: true });
  const matches = entries.filter((entry) =>
    entry.name.localeCompare(checkedName, undefined, { sensitivity: 'accent' }) === 0
  );
  if (matches.length !== 1 || !matches[0].isDirectory() || matches[0].isSymbolicLink()) {
    throw new Error(`图库根目录下找不到唯一的直接博主目录：${checkedName}`);
  }
  return matches[0].name;
}

async function scanLocalCreatorDirectory(
  rootPath: string,
  folderName: string,
  workFolderName?: string,
  scanOptions?: CatalogDirectoryScanOptions
): Promise<LocalCreatorSnapshot> {
  const resolvedRoot = path.resolve(rootPath);
  const creatorPath = path.join(resolvedRoot, folderName);
  const relativeCreatorPath = path.relative(resolvedRoot, creatorPath);
  if (
    !relativeCreatorPath
    || relativeCreatorPath.startsWith(`..${path.sep}`)
    || relativeCreatorPath === '..'
    || path.isAbsolute(relativeCreatorPath)
  ) {
    throw new Error(`博主目录超出图库根目录：${folderName}`);
  }
  const creatorStat = await fs.lstat(creatorPath);
  if (!creatorStat.isDirectory() || creatorStat.isSymbolicLink()) {
    throw new Error(`博主路径不是可扫描的直接文件夹：${folderName}`);
  }
  const normalizedCreatorRel = toPosixRelative(relativeCreatorPath);
  let workNames: string[];
  if (workFolderName !== undefined) {
    if (!workFolderName.trim() || workFolderName !== workFolderName.trim()
      || workFolderName === '.' || workFolderName === '..' || /[\\/:]/u.test(workFolderName)
      || workFolderName.endsWith('.')
      || path.basename(workFolderName) !== workFolderName || path.isAbsolute(workFolderName)) {
      throw new Error('作品文件夹必须是博主目录下的单个直接子目录。');
    }
    const workPath = path.join(creatorPath, workFolderName);
    const workStat = await fs.lstat(workPath);
    const [realRoot, realCreator, realWork] = await Promise.all([
      fs.realpath(resolvedRoot), fs.realpath(creatorPath), fs.realpath(workPath)
    ]);
    if (!workStat.isDirectory() || workStat.isSymbolicLink()
      || path.dirname(realCreator) !== realRoot || path.dirname(realWork) !== realCreator) {
      throw new Error('作品路径不是博主目录内可扫描的直接文件夹。');
    }
    workNames = [path.basename(realWork)];
  } else {
    workNames = (await fs.readdir(creatorPath, { withFileTypes: true }))
      .filter(
        (entry) =>
          entry.isDirectory()
          && !entry.isSymbolicLink()
          && !shouldIgnoreCatalogDirectory(entry.name, `${normalizedCreatorRel}/${entry.name}`, scanOptions)
      )
      .sort((left, right) => left.name.localeCompare(right.name, 'zh-CN', { numeric: true }))
      .map((entry) => entry.name);
  }
  const works: LocalWorkSnapshot[] = [];
  for (const workName of workNames) {
    const workPath = path.join(creatorPath, workName);
    const workRelPath = `${normalizedCreatorRel}/${workName}`;
    const indexedStats = scanOptions?.indexedWorkStatsByKey?.get(foldCatalogPath(workRelPath));
    if (indexedStats) {
      const numbering = parseCostuanNumbering(workName);
      works.push({
        relativePath: workRelPath,
        absolutePath: workPath,
        folderName: workName,
        parsedSourceOrder: numbering?.order ?? null,
        numberingKey: numbering?.key ?? null,
        imageCount: indexedStats.imageCount,
        videoCount: indexedStats.videoCount,
        advertisementFileCount: indexedStats.advertisementFileCount,
        otherFileCount: indexedStats.otherFileCount,
        totalBytes: indexedStats.totalBytes
      });
    } else {
      works.push(await inspectWorkDirectory(resolvedRoot, workPath, scanOptions));
    }
  }
  return {
    relativePath: normalizedCreatorRel,
    absolutePath: creatorPath,
    folderName,
    works
  };
}

export class ArchiveCatalogService {
  constructor(private readonly database: DatabaseSync = databaseManager.connection) {}

  private loadStorageVolumeRow(volumeId: number): {
    id: number;
    volume_uuid: string;
    display_name: string;
    is_primary: number;
    is_enabled: number;
    identity_meta_json: string | null;
  } | null {
    if (!tableExists(this.database, 'storage_volumes')) return null;
    const row = this.database
      .prepare('SELECT id, volume_uuid, display_name, is_primary, is_enabled, identity_meta_json FROM storage_volumes WHERE id = ?')
      .get(volumeId) as
      | {
          id: number;
          volume_uuid: string;
          display_name: string;
          is_primary: number;
          is_enabled: number;
          identity_meta_json: string | null;
        }
      | undefined;
    return row ?? null;
  }

  /**
   * Central catalog reconciliation admission gate (R3-01):
   * Disabled volumes (is_enabled = 0) are frozen read-only per frozen RFC #3 and must
   * never be scanned or have their local catalog ledger mutated from any caller.
   */
  private assertVolumeEnabledForCatalogReconciliation(volumeId: number | undefined): void {
    if (volumeId === undefined) return;
    const row = this.loadStorageVolumeRow(volumeId);
    if (row && row.is_enabled === 0) {
      throw new VolumeAvailabilityError({
        status: 409,
        code: 'VOLUME_DISABLED',
        message: `存储卷“${row.display_name}”已停用（暂停同步与写入），已中止本地账本对账与写入。`,
        volumeId: row.id,
        volumeName: row.display_name,
        volumeStatus: 'disabled'
      });
    }
  }

  private parseStoredVolumeMeta(raw: string | null | undefined): StorageVolumeIdentityMeta | null {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as StorageVolumeIdentityMeta)
        : null;
    } catch {
      return null;
    }
  }

  async reconcileLocalRoot(
    rootPath: string,
    onProgress?: (message: string) => void,
    safetyOptions: LocalRootReconciliationSafetyOptions = {}
  ): Promise<LocalReconciliationResult> {
    const resolvedRoot = path.resolve(rootPath);
    const resolvedVolumeMatch = safetyOptions.volumeId !== undefined
      ? { volumeId: safetyOptions.volumeId, matched: true }
      : resolveVolumeIdByRootPath(this.database, resolvedRoot);
    const resolvedVolumeId = resolvedVolumeMatch.volumeId;
    const scopedVolumeId = resolvedVolumeMatch.matched ? resolvedVolumeId : undefined;
    this.assertVolumeEnabledForCatalogReconciliation(scopedVolumeId);
    const volumeRow = this.loadStorageVolumeRow(resolvedVolumeId);
    let rootRealBefore: string;
    let rootDevBefore: bigint;
    let rootInoBefore: bigint;
    try {
      const preStat = await fs.lstat(resolvedRoot, { bigint: true });
      if (!preStat.isDirectory() || preStat.isSymbolicLink()) {
        throw new CatalogReconcileSafetyError('图库根目录不是安全的直接文件夹，已中止账本对账。');
      }
      rootDevBefore = preStat.dev;
      rootInoBefore = preStat.ino;
      rootRealBefore = await fs.realpath(resolvedRoot);
    } catch (error) {
      if (error instanceof CatalogReconcileSafetyError) throw error;
      throw new CatalogReconcileSafetyError('图库根目录不可用或无法读取，已中止账本对账。', { cause: error });
    }

    const protectedSourceOccupationKeys = new Set(
      (safetyOptions.protectedRebindSourceOccupationKeys ?? [])
        .map((key) => normalizeCreatorFolderOccupationKey(key))
        .filter(Boolean)
    );
    const protectedTargetOccupationKeys = new Set(
      (safetyOptions.protectedRebindTargetOccupationKeys ?? [])
        .map((key) => normalizeCreatorFolderOccupationKey(key))
        .filter(Boolean)
    );
    const observedTopLevelDirNames: string[] = [];

    const scanOptions = this.buildCatalogDirectoryScanOptions(
      resolvedRoot,
      safetyOptions.preferIndexedGallery ? scopedVolumeId : undefined,
      Boolean(safetyOptions.preferIndexedGallery)
    );
    scanOptions.observedTopLevelDirNames = observedTopLevelDirNames;
    if (protectedTargetOccupationKeys.size > 0) {
      scanOptions.skipCreatorOccupationKeys = protectedTargetOccupationKeys;
    }
    const snapshots = await scanLocalRoot(resolvedRoot, onProgress, scanOptions);

    // Re-verify root presence, physical identity (dev/ino), and snapshot completeness BEFORE writing
    // any LocalWork / LocalCreatorFolder deactivations.
    try {
      const postStat = await fs.lstat(resolvedRoot, { bigint: true });
      if (!postStat.isDirectory() || postStat.isSymbolicLink()) {
        throw new CatalogReconcileSafetyError('账本二次扫描后图库根目录不再是有效直接目录，已中止账本停用。');
      }
      const rootRealAfter = await fs.realpath(resolvedRoot);
      const fold = (value: string) => (process.platform === 'win32' ? value.toLocaleLowerCase() : value);
      if (fold(rootRealAfter) !== fold(rootRealBefore) || postStat.dev !== rootDevBefore || postStat.ino !== rootInoBefore) {
        throw new CatalogReconcileSafetyError('账本二次扫描期间图库根目录实际目标或物理卷身份发生变化，已中止账本停用。');
      }
    } catch (error) {
      if (error instanceof CatalogReconcileSafetyError) throw error;
      throw new CatalogReconcileSafetyError('账本二次扫描期间图库根目录失联，已中止账本停用与缺失任务规划。', { cause: error });
    }

    if (safetyOptions.verifyGalleryRootIdentity) {
      const preflight = libraryIdentityService.preflight({
        galleryRoot: resolvedRoot,
        database: this.database,
        volumeId: resolvedVolumeId,
        volumeUuid: volumeRow?.volume_uuid,
        isPrimary: volumeRow ? volumeRow.is_primary === 1 : resolvedVolumeId === PRIMARY_VOLUME_ID,
        storedVolumeMeta: this.parseStoredVolumeMeta(volumeRow?.identity_meta_json)
      });
      if (preflight.blocking) {
        throw new CatalogReconcileSafetyError(
          `账本写入前根身份复核失败（${preflight.reasonCode ?? preflight.state}），已中止 LocalWork 停用与缺失任务规划。`
        );
      }
    }

    const fold = (value: string) => (process.platform === 'win32' ? value.toLocaleLowerCase() : value);
    const rootMatchClause = process.platform === 'win32' ? 'LOWER(root_path) = LOWER(?)' : 'root_path = ?';
    const existingActiveLocalCreatorRows = (
      scopedVolumeId !== undefined
        ? this.database
            .prepare(
              `SELECT relative_path
               FROM archive_catalog_local_creator_folders
               WHERE volume_id = ? AND is_active = 1`
            )
            .all(scopedVolumeId)
        : this.database
            .prepare(
              `SELECT relative_path
               FROM archive_catalog_local_creator_folders
               WHERE ${rootMatchClause} AND is_active = 1`
            )
            .all(resolvedRoot)
    ) as Array<{ relative_path: string }>;
    const unprotectedActiveLocalCreatorCount = existingActiveLocalCreatorRows.filter(
      (row) => !protectedSourceOccupationKeys.has(normalizeCreatorFolderOccupationKey(row.relative_path))
    ).length;
    if (unprotectedActiveLocalCreatorCount > 0 && snapshots.length === 0) {
      throw new CatalogReconcileSafetyError(
        `账本二次扫描发现 0 个本地博主目录（库内原有 ${unprotectedActiveLocalCreatorCount} 个活跃目录），已中止停用与缺失任务规划。`
      );
    }

    if (safetyOptions.expectedTopLevelDirNames && safetyOptions.expectedTopLevelDirNames.length > 0) {
      const observedTopLevel = new Set(observedTopLevelDirNames.map((name) => fold(name)));
      const disappeared = safetyOptions.expectedTopLevelDirNames.filter((name) => !observedTopLevel.has(fold(name)));
      if (disappeared.length > 0) {
        throw new CatalogReconcileSafetyError(
          `账本二次扫描期间 ${disappeared.length} 个已验证博主目录消失，已中止 LocalWork 停用与缺失任务规划。`
        );
      }
    }

    // Work-level newly-missing protection (CG5-02):
    // 1) When preceded by a trusted full scan, ZERO verified work directories may disappear between scans.
    // 2) When called standalone without an upstream scan confirmation, guard against mass work disappearance
    //    or single-creator work wipes even when top-level creator directories still exist.
    const observedWorkPaths = new Set<string>();
    for (const snapshot of snapshots) {
      for (const work of snapshot.works) {
        observedWorkPaths.add(fold(work.relativePath));
      }
    }

    if (safetyOptions.expectedWorkRelativePaths !== undefined) {
      const disappearedWorks = safetyOptions.expectedWorkRelativePaths.filter(
        (workPath) => !observedWorkPaths.has(fold(workPath))
      );
      if (disappearedWorks.length > 0) {
        throw new CatalogReconcileSafetyError(
          `账本二次扫描期间 ${disappearedWorks.length} 个已验证作品目录消失，已中止 LocalWork 停用与缺失任务规划。`
        );
      }
    } else {
      const activeLocalWorkRows = (
        scopedVolumeId !== undefined
          ? this.database
              .prepare(
                `SELECT
                   cf.relative_path AS creator_relative_path,
                   lw.relative_path AS work_relative_path
                 FROM archive_catalog_local_works AS lw
                 JOIN archive_catalog_local_creator_folders AS cf ON cf.id = lw.local_creator_folder_id
                 WHERE cf.volume_id = ?
                   AND cf.is_active = 1
                   AND lw.is_active = 1
                   AND (cf.match_method IS NULL OR cf.match_method <> 'manual-unlinked')
                   AND (lw.work_id IS NULL OR NOT EXISTS (SELECT 1 FROM work_removals wr WHERE wr.work_id = lw.work_id))`
              )
              .all(scopedVolumeId)
          : this.database
              .prepare(
                `SELECT
                   cf.relative_path AS creator_relative_path,
                   lw.relative_path AS work_relative_path
                 FROM archive_catalog_local_works AS lw
                 JOIN archive_catalog_local_creator_folders AS cf ON cf.id = lw.local_creator_folder_id
                 WHERE ${process.platform === 'win32' ? 'LOWER(cf.root_path) = LOWER(?)' : 'cf.root_path = ?'}
                   AND cf.is_active = 1
                   AND lw.is_active = 1
                   AND (cf.match_method IS NULL OR cf.match_method <> 'manual-unlinked')
                   AND (lw.work_id IS NULL OR NOT EXISTS (SELECT 1 FROM work_removals wr WHERE wr.work_id = lw.work_id))`
              )
              .all(resolvedRoot)
      ) as Array<{ creator_relative_path: string; work_relative_path: string }>;

      if (activeLocalWorkRows.length > 0) {
        const hasRemovalPathsTable = tableExists(this.database, 'work_removal_paths');
        const hasRemovalVolumeCol = hasRemovalPathsTable && tableHasColumn(this.database, 'work_removal_paths', 'volume_id');
        const removedPaths = hasRemovalPathsTable
          ? (
              (scopedVolumeId !== undefined && hasRemovalVolumeCol
                ? this.database
                    .prepare('SELECT relative_path FROM work_removal_paths WHERE volume_id = ?')
                    .all(scopedVolumeId)
                : this.database
                    .prepare('SELECT relative_path FROM work_removal_paths')
                    .all()) as Array<{ relative_path: string }>
            )
              .map((row) => fold(toPosixRelative(row.relative_path)))
              .filter(Boolean)
          : [];
        const isRemovedWork = (fullRelPath: string) => {
          const folded = fold(fullRelPath);
          return removedPaths.some((removed) => folded === removed || folded.startsWith(`${removed}/`));
        };

        let existingActiveWorks = 0;
        let newlyMissingWorks = 0;
        const perCreatorCounts = new Map<string, { total: number; missing: number }>();

        for (const row of activeLocalWorkRows) {
          const fullRelPath = `${toPosixRelative(row.creator_relative_path)}/${toPosixRelative(row.work_relative_path)}`;
          if (isRemovedWork(fullRelPath)) continue;
          if (protectedSourceOccupationKeys.has(normalizeCreatorFolderOccupationKey(row.creator_relative_path))) {
            continue;
          }
          existingActiveWorks += 1;
          const creatorKey = fold(toPosixRelative(row.creator_relative_path));
          const stats = perCreatorCounts.get(creatorKey) ?? { total: 0, missing: 0 };
          stats.total += 1;
          if (!observedWorkPaths.has(fold(fullRelPath))) {
            newlyMissingWorks += 1;
            stats.missing += 1;
          }
          perCreatorCounts.set(creatorKey, stats);
        }

        const wipedCreatorCount = [...perCreatorCounts.values()].filter(
          (stats) => stats.total >= 5 && stats.missing === stats.total
        ).length;

        if (
          (existingActiveWorks >= 2 && newlyMissingWorks === existingActiveWorks)
          || (existingActiveWorks >= 5 && newlyMissingWorks / existingActiveWorks >= 0.25)
          || wipedCreatorCount > 0
        ) {
          throw new CatalogReconcileSafetyError(
            `账本扫描发现作品级异常缺失（原有 ${existingActiveWorks} 套活跃作品中缺失 ${newlyMissingWorks} 套），已中止 LocalWork 停用与缺失任务规划。`
          );
        }
      }
    }

    return this.reconcileLocalSnapshots({
      resolvedRoot,
      volumeId: scopedVolumeId,
      snapshots,
      explicitCreatorIds: null,
      deactivateMissingCreatorFolders: true,
      protectedSourceOccupationKeys
    });
  }

  async reconcileLocalCreators(options: {
    rootPath: string;
    volumeId?: number;
    creators: LocalCreatorReconciliationScope[];
    workFolderName?: string;
    exactWorkTarget?: { workFolderName: string; workId: number; sourceWorkId?: number };
    onProgress?: (message: string) => void;
  }): Promise<LocalReconciliationResult> {
    const resolvedRoot = path.resolve(options.rootPath);
    const resolvedVolumeMatch = options.volumeId !== undefined
      ? { volumeId: options.volumeId, matched: true }
      : resolveVolumeIdByRootPath(this.database, resolvedRoot);
    const scopedVolumeId = resolvedVolumeMatch.matched ? resolvedVolumeMatch.volumeId : undefined;
    this.assertVolumeEnabledForCatalogReconciliation(scopedVolumeId);
    const rootStat = await fs.lstat(resolvedRoot, { bigint: true });
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new CatalogReconcileSafetyError('图库根目录不是安全的直接文件夹，已中止博主定向对账。');
    }
    const rootRealBefore = await fs.realpath(resolvedRoot);
    if (options.creators.length === 0) {
      throw new Error('博主定向对账至少需要一个明确的博主范围。');
    }
    if (options.workFolderName !== undefined && options.creators.length !== 1) {
      throw new Error('作品定向对账必须且只能指定一个博主。');
    }

    const explicitCreatorIds = new Map<string, number>();
    const snapshots: LocalCreatorSnapshot[] = [];
    for (const [index, scope] of options.creators.entries()) {
      if (!Number.isSafeInteger(scope.creatorId) || scope.creatorId <= 0) {
        throw new Error(`无效的博主 ID：${String(scope.creatorId)}`);
      }
      const actualFolderName = await resolveDirectCreatorFolder(resolvedRoot, scope.folderName);
      const creator = this.database.prepare(
        'SELECT id FROM archive_catalog_creators WHERE id = ?'
      ).get(scope.creatorId) as { id: number } | undefined;
      if (!creator) throw new Error(`博主 ID 不存在：${scope.creatorId}`);
      const persistent = this.findPersistentLocalFolder(path.join(resolvedRoot, actualFolderName), resolvedRoot, scopedVolumeId);
      if (persistent && normalizedAbsoluteCreatorPath(persistent.absolute_path) !== normalizedAbsoluteCreatorPath(path.join(resolvedRoot, actualFolderName))) {
        throw new Error('LOCAL_FOLDER_LINK_CONFLICT: persistent path changed; review required before scoped reconciliation');
      }
      const creatorMatches = persistent?.match_method === 'manual-unlinked' ? []
        : persistent?.creator_id != null ? [persistent.creator_id] : this.findCreatorIdsByAliases([actualFolderName]);
      if (creatorMatches.length !== 1 || creatorMatches[0] !== scope.creatorId) {
        throw new Error(`博主 ID ${scope.creatorId} 与文件夹“${actualFolderName}”无法唯一对应。`);
      }
      options.onProgress?.(`[${index + 1}/${options.creators.length}] 只读扫描 ${actualFolderName}`);
      const scanOptions = this.buildCatalogDirectoryScanOptions(resolvedRoot, scopedVolumeId, false);
      const snapshot = await scanLocalCreatorDirectory(resolvedRoot, actualFolderName, options.workFolderName, scanOptions);
      if (explicitCreatorIds.has(snapshot.relativePath)) {
        throw new Error(`博主定向对账中出现重复文件夹：${actualFolderName}`);
      }
      explicitCreatorIds.set(snapshot.relativePath, scope.creatorId);
      snapshots.push(snapshot);
    }

    const postRootStat = await fs.lstat(resolvedRoot, { bigint: true });
    const postRootReal = await fs.realpath(resolvedRoot);
    const fold = (value: string) => (process.platform === 'win32' ? value.toLocaleLowerCase() : value);
    if (
      !postRootStat.isDirectory()
      || postRootStat.isSymbolicLink()
      || fold(postRootReal) !== fold(rootRealBefore)
      || postRootStat.dev !== rootStat.dev
      || postRootStat.ino !== rootStat.ino
    ) {
      throw new CatalogReconcileSafetyError('博主定向对账期间图库根目录状态异常，已中止本地账本写入。');
    }

    return this.reconcileLocalSnapshots({
      resolvedRoot,
      volumeId: scopedVolumeId,
      snapshots,
      explicitCreatorIds,
      deactivateMissingCreatorFolders: false,
      partialWorks: options.workFolderName !== undefined,
      exactWorkTarget: options.exactWorkTarget
    });
  }

  private reconcileLocalSnapshots(input: {
    resolvedRoot: string;
    volumeId?: number;
    snapshots: LocalCreatorSnapshot[];
    explicitCreatorIds: Map<string, number> | null;
    deactivateMissingCreatorFolders: boolean;
    partialWorks?: boolean;
    exactWorkTarget?: { workFolderName: string; workId: number; sourceWorkId?: number };
    protectedSourceOccupationKeys?: ReadonlySet<string>;
  }): LocalReconciliationResult {
    const scannedAt = new Date().toISOString();
    const result: LocalReconciliationResult = {
      bridgeReview: [],
      rootPath: input.resolvedRoot,
      creatorFolders: input.snapshots.length,
      matchedCreatorFolders: 0,
      unmatchedCreatorFolders: [],
      ambiguousCreatorFolders: [],
      localWorks: 0,
      matchedWorks: 0,
      unmatchedWorks: 0,
      ambiguousWorks: 0
    };

    this.assertVolumeEnabledForCatalogReconciliation(input.volumeId);

    withTransaction(this.database, () => {
      const activeCreatorPaths = new Set<string>();
      const upsertedLocalFolderIds: number[] = [];
      const postAttachTargets: Array<{ localFolderId: number; relativePath: string }> = [];
      const persistentLookup = this.buildPersistentLocalFolderLookup(input.resolvedRoot, input.volumeId);
      for (const creatorSnapshot of input.snapshots) {
        activeCreatorPaths.add(creatorSnapshot.relativePath);
        const explicitCreatorId = input.explicitCreatorIds?.get(creatorSnapshot.relativePath);
        const persistent = persistentLookup.find(creatorSnapshot.absolutePath);
        if (persistent) activeCreatorPaths.add(persistent.relative_path);
        if (persistent && normalizedAbsoluteCreatorPath(persistent.absolute_path) !== normalizedAbsoluteCreatorPath(creatorSnapshot.absolutePath)) {
          result.bridgeReview.push({catalogFolderId:persistent.id,status:'path-changed',candidates:persistent.gallery_folder_id === null ? [] : [persistent.gallery_folder_id]});
          continue;
        }
        // Explicit manual unlink is sticky. Preserve child Work relationships for
        // recovery; scanning may not silently relink or clear them.
        if (persistent?.match_method === 'manual-unlinked') {
          result.unmatchedCreatorFolders.push(creatorSnapshot.folderName);
          const existing = this.listExistingLocalWorkLinks(input.resolvedRoot, creatorSnapshot.relativePath, input.volumeId);
          result.localWorks += existing.length;
          result.matchedWorks += existing.filter(row => row.match_status === 'matched').length;
          result.unmatchedWorks += existing.filter(row => row.match_status === 'unmatched').length;
          result.ambiguousWorks += existing.filter(row => row.match_status === 'ambiguous').length;
          continue;
        }
        const creatorMatches = persistent?.creator_id != null ? [persistent.creator_id] : explicitCreatorId === undefined
          ? this.findCreatorIdsByAliases([creatorSnapshot.folderName])
          : [explicitCreatorId];
        const creatorId = creatorMatches.length === 1 ? creatorMatches[0] : null;
        const creatorStatus: MatchStatus = creatorMatches.length === 1
          ? 'matched'
          : creatorMatches.length > 1 ? 'ambiguous' : 'unmatched';
        if (creatorStatus === 'matched') result.matchedCreatorFolders += 1;
        else if (creatorStatus === 'ambiguous') result.ambiguousCreatorFolders.push(creatorSnapshot.folderName);
        else result.unmatchedCreatorFolders.push(creatorSnapshot.folderName);

        const existingLinks = this.listExistingLocalWorkLinks(
          input.resolvedRoot,
          creatorSnapshot.relativePath,
          input.volumeId
        );

        const localFolderId = this.upsertLocalCreatorFolder({
          creatorId,
          rootPath: input.resolvedRoot,
          snapshot: creatorSnapshot,
          status: creatorStatus,
          method: persistent?.match_method ?? (creatorStatus === 'matched' ? 'normalized-alias' : null),
          scannedAt,
          volumeId: input.volumeId
        });
        upsertedLocalFolderIds.push(localFolderId);
        const remoteWorks = creatorId === null ? [] : this.listRemoteWorks(creatorId);
        const creatorNames = creatorId === null
          ? []
          : [creatorSnapshot.folderName, ...this.listCreatorNames(creatorId)];
        const byNumberingKey = new Map<string, RemoteWorkRow[]>();
        const byTitle = new Map<string, RemoteWorkRow[]>();
        for (const remoteWork of remoteWorks) {
          const numberingKey = remoteWorkNumberingKey(remoteWork);
          if (numberingKey) {
            const values = byNumberingKey.get(numberingKey) ?? [];
            values.push(remoteWork);
            byNumberingKey.set(numberingKey, values);
          }
          const normalizedTitle = parseWorkTitle(remoteWork.source_title, creatorNames).exactKey;
          if (!normalizedTitle) continue;
          const values = byTitle.get(normalizedTitle) ?? [];
          values.push(remoteWork);
          byTitle.set(normalizedTitle, values);
        }
        const existingByRelativePath = new Map(existingLinks.map((row) => [row.relative_path, row]));
        const preservedByRelativePath = new Map<string, ExistingLocalWorkLink>();
        const claimedWorkIds = new Set<number>();
        if (input.partialWorks) {
          const selectedPaths = new Set(creatorSnapshot.works.map((work) => this.localWorkRelativePath(work)));
          // Unvisited links remain authoritative, even if their directories are currently absent.
          for (const existing of existingLinks) {
            if (!selectedPaths.has(existing.relative_path) && existing.match_status === 'matched'
              && existing.work_id !== null) claimedWorkIds.add(existing.work_id);
          }
        }
        if (creatorId !== null) {
          for (const workSnapshot of creatorSnapshot.works) {
            const relativePath = this.localWorkRelativePath(workSnapshot);
            const existing = existingByRelativePath.get(relativePath);
            if (
              existing
              && existing.work_id !== null
              && existing.match_status === 'matched'
              && existing.work_creator_id === creatorId
              && existing.is_work_removed === 0
            ) {
              preservedByRelativePath.set(relativePath, existing);
              claimedWorkIds.add(existing.work_id);
            }
          }
        }

        const activeWorkPaths = new Set<string>();
        const foldName = (value: string) => (process.platform === 'win32' ? value.toLocaleLowerCase() : value);
        const orderedWorks =
          input.exactWorkTarget && creatorId !== null
            ? [
                ...creatorSnapshot.works.filter(
                  (w) => foldName(this.localWorkRelativePath(w)) === foldName(input.exactWorkTarget!.workFolderName)
                ),
                ...creatorSnapshot.works.filter(
                  (w) => foldName(this.localWorkRelativePath(w)) !== foldName(input.exactWorkTarget!.workFolderName)
                )
              ]
            : creatorSnapshot.works;

        for (const workSnapshot of orderedWorks) {
          const oldLink = existingByRelativePath.get(this.localWorkRelativePath(workSnapshot));
          if (oldLink?.work_id && this.database.prepare('SELECT 1 FROM work_removals WHERE work_id=?').get(oldLink.work_id)) continue;
          result.localWorks += 1;
          const relativePath = this.localWorkRelativePath(workSnapshot);
          activeWorkPaths.add(relativePath);
          const explicitLocalOnly=existingByRelativePath.get(relativePath);
          if (explicitLocalOnly?.identity_policy === 'local_only' && explicitLocalOnly.work_id === null) {
            this.upsertLocalWork({localFolderId,workId:null,snapshot:workSnapshot,status:'unmatched',method:'manual-local-only',scannedAt});
            continue;
          }
          const preserved = preservedByRelativePath.get(relativePath);
          const matchesExactTarget = Boolean(
            input.exactWorkTarget &&
              creatorId !== null &&
              foldName(relativePath) === foldName(input.exactWorkTarget.workFolderName)
          );
          if (matchesExactTarget && input.exactWorkTarget && creatorId !== null) {
            const target = input.exactWorkTarget;
            const targetWork = this.database
              .prepare('SELECT id, creator_id, primary_local_work_id FROM archive_catalog_works WHERE id = ?')
              .get(target.workId) as
              | { id: number; creator_id: number; primary_local_work_id: number | null }
              | undefined;
            const targetWorkRemoved = targetWork
              ? Boolean(this.database.prepare('SELECT 1 FROM work_removals WHERE work_id = ?').get(targetWork.id))
              : true;
            const sourceMatchesWork =
              target.sourceWorkId === undefined
                ? true
                : Boolean(
                    this.database
                      .prepare(
                        'SELECT 1 FROM archive_catalog_source_works WHERE id = ? AND work_id = ? AND is_active = 1'
                      )
                      .get(target.sourceWorkId, target.workId)
                  );
            const hasObservedMediaFiles = workSnapshot.imageCount + workSnapshot.videoCount > 0;
            const existingAtPath = oldLink;
            const existingOwnedByOtherWork =
              existingAtPath !== undefined &&
              existingAtPath.work_id !== null &&
              existingAtPath.work_id !== target.workId;
            const existingLocalOnly = existingAtPath?.identity_policy === 'local_only';
            const existingBlockingDecision = existingAtPath
              ? Boolean(
                  this.database
                    .prepare(
                      `SELECT 1 FROM archive_catalog_work_decisions
                       WHERE local_work_id = ?
                         AND (
                           (kind = 'different_work' AND state = 'active')
                           OR (kind = 'same_work' AND state = 'revoked')
                         )
                       LIMIT 1`
                    )
                    .get(existingAtPath.id)
                )
              : false;
            const competingActiveSibling = Boolean(
              this.database
                .prepare(
                  `SELECT 1
                   FROM archive_catalog_local_works
                   WHERE work_id = ?
                     AND is_active = 1
                     AND id <> ?
                   LIMIT 1`
                )
                .get(target.workId, existingAtPath?.id ?? -1)
            ) || (claimedWorkIds.has(target.workId) && preserved?.work_id !== target.workId);
            const replacedPrimaryConflict =
              targetWork !== undefined &&
              targetWork.primary_local_work_id !== null &&
              targetWork.primary_local_work_id !== (existingAtPath?.id ?? -1);

            if (
              targetWork &&
              targetWork.creator_id === creatorId &&
              !targetWorkRemoved &&
              sourceMatchesWork &&
              hasObservedMediaFiles &&
              !existingOwnedByOtherWork &&
              !existingLocalOnly &&
              !existingBlockingDecision &&
              !competingActiveSibling &&
              !replacedPrimaryConflict
            ) {
              claimedWorkIds.add(target.workId);
              result.matchedWorks += 1;
              this.upsertLocalWork({
                localFolderId,
                workId: target.workId,
                snapshot:
                  workSnapshot.parsedSourceOrder === null && existingAtPath?.parsed_source_order !== null && existingAtPath?.parsed_source_order !== undefined
                    ? { ...workSnapshot, parsedSourceOrder: existingAtPath.parsed_source_order }
                    : workSnapshot,
                status: 'matched',
                method: existingAtPath?.match_method ?? 'local-ingest-exact',
                scannedAt
              });
              postAttachTargets.push({
                localFolderId,
                relativePath
              });
              continue;
            }
            // Reserve target.workId even when exact target fails closed so no sibling directory
            // processed later in the same rescan can hijack this Work.
            claimedWorkIds.add(target.workId);
            if (!existingAtPath) {
              // Fail closed without binding or creating a duplicate Work.
              this.upsertLocalWork({
                localFolderId,
                workId: null,
                snapshot: workSnapshot,
                status: 'ambiguous',
                method: !hasObservedMediaFiles ? 'empty-directory-media-review' : 'local-ingest-exact-conflict',
                scannedAt
              });
              result.ambiguousWorks += 1;
              continue;
            }
            // Existing row at exact target path has a conflict (different work / local_only / competing copy):
            // preserve existing row untouched rather than silently overwriting it.
            if (existingAtPath.match_status === 'matched') result.matchedWorks += 1;
            else if (existingAtPath.match_status === 'ambiguous') result.ambiguousWorks += 1;
            else result.unmatchedWorks += 1;
            continue;
          }
          if (preserved?.work_id !== null && preserved?.work_id !== undefined) {
            result.matchedWorks += 1;
            this.upsertLocalWork({
              localFolderId,
              workId: preserved.work_id,
              snapshot: workSnapshot.parsedSourceOrder === null && preserved.parsed_source_order !== null
                ? { ...workSnapshot, parsedSourceOrder: preserved.parsed_source_order }
                : workSnapshot,
              status: 'matched',
              method: preserved.match_method,
              scannedAt
            });
            if (preserved.post_id === null && preserved.identity_policy === 'auto') {
              postAttachTargets.push({ localFolderId, relativePath });
            }
            continue;
          }

          let matches: RemoteWorkRow[] = [];
          let matchMethod: string | null = null;
          let titleReviewRequired = false;
          let titleReviewWorkIds: number[] = [];
          if (creatorId !== null) {
            const localTitle = parseWorkTitle(workSnapshot.folderName, creatorNames);
            // Numbering belongs to the source, not the local Work. Never use a
            // source-specific typo, containment or equal ordinal to assign identity.
            matches = localTitle.exactKey ? byTitle.get(localTitle.exactKey) ?? [] : [];
            matches = [...new Map(matches.map(work => [work.work_id, work])).values()];
            if (matches.length > 0) matchMethod = 'shared-exact-title';
            if (!matches.length) {
              const numbered = workSnapshot.numberingKey === null ? [] : byNumberingKey.get(workSnapshot.numberingKey) ?? [];
              const candidates = remoteWorks.filter(remote => isWorkTitleCandidate(workSnapshot.folderName, remote.source_title, creatorNames)
                // Source quirks may hold acquisition for review, never assign identity.
                || areCostuanTitlesCompatible(workSnapshot.folderName, remote.source_title, creatorNames));
              if (numbered.length || candidates.length) {
                titleReviewRequired = true;
                titleReviewWorkIds = [...new Set([...numbered, ...candidates].map(work => work.work_id))];
                matchMethod = numbered.length ? 'source-numbering-title-review' : 'shared-title-candidate-review';
              }
            }
          }

          let status: MatchStatus;
          let workId: number | null = null;
          const hasObservedMediaFiles = workSnapshot.imageCount + workSnapshot.videoCount > 0;
          if (titleReviewRequired) {
            status = 'ambiguous';
            result.ambiguousWorks += 1;
          } else if (matches.length > 0 && !hasObservedMediaFiles) {
            // An empty or attachment-only directory lacks usable media evidence: hold candidate
            // works for review so it neither auto-fulfills tasks nor triggers blind redownload.
            status = 'ambiguous';
            titleReviewWorkIds = matches.map(work => work.work_id);
            matchMethod = 'empty-directory-media-review';
            result.ambiguousWorks += 1;
          } else if (matches.length === 1 && !claimedWorkIds.has(matches[0].work_id)) {
            status = 'matched';
            workId = matches[0].work_id;
            claimedWorkIds.add(workId);
            result.matchedWorks += 1;
          } else if (matches.length > 1 || (matches.length === 1 && claimedWorkIds.has(matches[0].work_id))) {
            status = 'ambiguous';
            titleReviewWorkIds = matches.map(work => work.work_id);
            result.ambiguousWorks += 1;
          } else {
            status = 'unmatched';
            result.unmatchedWorks += 1;
          }

          this.upsertLocalWork({
            localFolderId,
            workId,
            snapshot: workSnapshot,
            status,
            method: status === 'unmatched' ? null : matchMethod,
            scannedAt
          });
          if (status === 'matched' && workId !== null) {
            postAttachTargets.push({ localFolderId, relativePath });
          }
          // Review evidence is not a binding or fulfillment. Keep it on the
          // observed local row so all acquisition entry points can derive a hold.
          // Once the row is resolved/inactive, the hold no longer applies.
          this.database.prepare(`UPDATE archive_catalog_local_works SET provenance_json =
            CASE WHEN ? THEN json_set(COALESCE(provenance_json,'{}'),'$.sourceTitleReview',json(?))
            ELSE json_remove(COALESCE(provenance_json,'{}'),'$.sourceTitleReview') END
            WHERE local_creator_folder_id=? AND relative_path=?
            AND (? OR json_type(provenance_json,'$.sourceTitleReview') IS NOT NULL)`)
            .run(titleReviewWorkIds.length ? 1 : 0, JSON.stringify({rule:'shared-title-v1',candidateWorkIds:titleReviewWorkIds}),
              localFolderId, relativePath, titleReviewWorkIds.length ? 1 : 0);
        }

        if (!input.partialWorks) this.deactivateMissingLocalWorks(localFolderId, activeWorkPaths);
      }

      if (input.deactivateMissingCreatorFolders) {
        this.deactivateMissingLocalCreatorFolders(
          input.resolvedRoot,
          activeCreatorPaths,
          input.volumeId,
          input.protectedSourceOccupationKeys
        );
      }

      if (upsertedLocalFolderIds.length > 0) {
        result.bridgeReview.push(
          ...new LocalCreatorFolderBridgeService(this.database)
            .backfill(input.resolvedRoot, upsertedLocalFolderIds)
            .filter(row => row.status !== 'exact')
        );
      }

      if (postAttachTargets.length > 0 && tableExists(this.database, 'posts') && tableExists(this.database, 'post_items') && tableExists(this.database, 'images')) {
        const identityService = new WorkIdentityService(this.database);
        const lookupStmt = this.database.prepare(
          `SELECT id
           FROM archive_catalog_local_works
           WHERE local_creator_folder_id = ?
             AND relative_path = ?
             AND is_active = 1
             AND match_status = 'matched'
             AND identity_policy = 'auto'
             AND work_id IS NOT NULL
             AND post_id IS NULL`
        );
        const attemptedLocalWorkIds = new Set<number>();
        for (const attachTarget of postAttachTargets) {
          const row = lookupStmt.get(attachTarget.localFolderId, attachTarget.relativePath) as { id: number } | undefined;
          if (!row) continue;
          const localWorkId = Number(row.id);
          if (attemptedLocalWorkIds.has(localWorkId)) continue;
          attemptedLocalWorkIds.add(localWorkId);
          identityService.tryAttachUniqueUsablePost(localWorkId);
        }
      }
    });

    return result;
  }

  buildReconciliationReport(rootPath?: string): ArchiveCatalogReport {
    const resolvedRoot = rootPath ? path.resolve(rootPath) : null;
    const creators = this.database.prepare(
      `SELECT id, canonical_name, preference, effective_rating
       FROM archive_catalog_creators
       ORDER BY canonical_name COLLATE NOCASE`
    ).all() as Array<{
      id: number;
      canonical_name: string;
      preference: 'liked' | 'kept' | null;
      effective_rating: 'R15' | 'R18' | null;
    }>;
    const remoteRows = this.database.prepare(
      `SELECT
         works.creator_id,
         works.id AS work_id,
         source_works.source,
         collections.source_collection_id,
         source_works.source_order,
         source_works.source_order_label,
         source_works.source_title
       FROM archive_catalog_source_works source_works
       JOIN archive_catalog_works works ON works.id = source_works.work_id
       JOIN archive_catalog_collections collections ON collections.id = source_works.collection_id
       WHERE source_works.is_active = 1 AND collections.is_active = 1`
    ).all() as Array<{
      creator_id: number;
      work_id: number;
      source: string;
      source_collection_id: string;
      source_order: number | null;
      source_order_label: string | null;
      source_title: string;
    }>;
    const localRows = this.database.prepare(
      `SELECT
         local_folders.creator_id,
         local_works.work_id,
         local_works.folder_name,
         local_works.relative_path,
         local_works.parsed_source_order,
         local_works.match_status,
         ${localWorkHasUsableIndexedMediaSql('local_works', 'local_folders')} AS has_usable_media
       FROM archive_catalog_local_works local_works
       JOIN archive_catalog_local_creator_folders local_folders
         ON local_folders.id = local_works.local_creator_folder_id
       WHERE local_works.is_active = 1
         AND local_folders.is_active = 1
         AND (? IS NULL OR local_folders.root_path = ?)`
    ).all(resolvedRoot, resolvedRoot) as Array<{
      creator_id: number | null;
      work_id: number | null;
      folder_name: string;
      relative_path: string;
      parsed_source_order: number | null;
      match_status: MatchStatus;
      has_usable_media: number;
    }>;
    const unresolvedCreatorFolders = this.database.prepare(
      `SELECT folder_name, relative_path, match_status
       FROM archive_catalog_local_creator_folders
       WHERE is_active = 1
         AND match_status <> 'matched'
         AND (? IS NULL OR root_path = ?)
       ORDER BY folder_name COLLATE NOCASE`
    ).all(resolvedRoot, resolvedRoot) as Array<{
      folder_name: string;
      relative_path: string;
      match_status: 'unmatched' | 'ambiguous';
    }>;

    const remoteByCreator = new Map<number, typeof remoteRows>();
    const localByCreator = new Map<number, typeof localRows>();
    for (const row of remoteRows) {
      const rows = remoteByCreator.get(row.creator_id) ?? [];
      rows.push(row);
      remoteByCreator.set(row.creator_id, rows);
    }
    for (const row of localRows) {
      if (row.creator_id === null) continue;
      const rows = localByCreator.get(row.creator_id) ?? [];
      rows.push(row);
      localByCreator.set(row.creator_id, rows);
    }

    const reports: CreatorReconciliationReport[] = [];
    for (const creator of creators) {
      const remote = remoteByCreator.get(creator.id) ?? [];
      const local = localByCreator.get(creator.id) ?? [];
      if (remote.length === 0 && local.length === 0) continue;
      const matchedWorkIds = new Set(
        local.flatMap((row) =>
          row.work_id !== null && row.match_status === 'matched' && row.has_usable_media === 1
            ? [row.work_id]
            : []
        )
      );
      reports.push({
        creatorId: creator.id,
        creatorName: creator.canonical_name,
        preference: creator.preference,
        rating: creator.effective_rating,
        remoteWorks: remote.length,
        localWorks: local.length,
        matchedWorks: matchedWorkIds.size,
        missingWorks: remote
          .filter((row) => !matchedWorkIds.has(row.work_id))
          .sort((left, right) => (left.source_order ?? Number.MAX_SAFE_INTEGER) - (right.source_order ?? Number.MAX_SAFE_INTEGER))
          .map((row) => ({
            workId: row.work_id,
            source: row.source,
            collectionId: row.source_collection_id,
            sourceOrder: row.source_order,
            sourceOrderLabel: row.source_order_label,
            title: row.source_title
          })),
        unresolvedLocalWorks: local
          .filter((row) => row.work_id === null)
          .map((row) => ({
            folderName: row.folder_name,
            relativePath: row.relative_path,
            parsedSourceOrder: row.parsed_source_order,
            status: row.match_status
          }))
      });
    }

    return {
      generatedAt: new Date().toISOString(),
      rootPath: resolvedRoot,
      summary: {
        creators: creators.length,
        creatorsWithRemoteWorks: reports.filter((report) => report.remoteWorks > 0).length,
        creatorsWithLocalWorks: reports.filter((report) => report.localWorks > 0).length,
        remoteWorks: reports.reduce((sum, report) => sum + report.remoteWorks, 0),
        localWorks: reports.reduce((sum, report) => sum + report.localWorks, 0),
        matchedWorks: reports.reduce((sum, report) => sum + report.matchedWorks, 0),
        missingWorks: reports.reduce((sum, report) => sum + report.missingWorks.length, 0),
        unresolvedCreatorFolders: unresolvedCreatorFolders.length,
        unresolvedLocalWorks: reports.reduce((sum, report) => sum + report.unresolvedLocalWorks.length, 0)
      },
      unresolvedCreatorFolders: unresolvedCreatorFolders.map((folder) => ({
        folderName: folder.folder_name,
        relativePath: folder.relative_path,
        status: folder.match_status
      })),
      creators: reports.sort((left, right) =>
        right.missingWorks.length - left.missingWorks.length
        || left.creatorName.localeCompare(right.creatorName, 'zh-CN')
      )
    };
  }

  private buildCatalogDirectoryScanOptions(
    resolvedRoot: string,
    scopedVolumeId: number | undefined,
    preferIndexedGallery: boolean
  ): CatalogDirectoryScanOptions {
    let customExcludedSetting: string | null = null;
    if (tableExists(this.database, 'app_settings')) {
      const row = this.database
        .prepare('SELECT value FROM app_settings WHERE key = ?')
        .get(EXCLUDED_FOLDERS_SETTING_KEY) as { value: string } | undefined;
      customExcludedSetting = row?.value ?? null;
    }
    const excludedFolderRules = getEffectiveExcludedFolderRules({
      envRules: appConfig.galleryExcludedFolders,
      customRules: parseExcludedFolderRulesFromSetting(customExcludedSetting)
    });
    const isPrimaryConfiguredRoot = foldCatalogPath(resolvedRoot) === foldCatalogPath(path.resolve(appConfig.galleryRoot));
    const managedGalleryRelativeIgnores = isPrimaryConfiguredRoot ? appConfig.managedGalleryRelativeIgnores : [];
    const indexedWorkStatsByKey = preferIndexedGallery
      ? this.loadIndexedWorkStatsByRelativePath(resolvedRoot, scopedVolumeId)
      : undefined;
    return {
      excludedFolderRules,
      managedGalleryRelativeIgnores,
      indexedWorkStatsByKey
    };
  }

  private loadIndexedWorkStatsByRelativePath(
    resolvedRoot: string,
    volumeId?: number
  ): Map<string, IndexedWorkStats> | undefined {
    if (
      !tableExists(this.database, 'folders')
      || !tableExists(this.database, 'images')
      || !tableExists(this.database, 'archive_catalog_local_works')
      || !tableExists(this.database, 'archive_catalog_local_creator_folders')
    ) {
      return undefined;
    }

    // P1-2: Only reuse indexed gallery counts for works ALREADY registered in archive_catalog_local_works,
    // preserving their existing advertisement_file_count / other_file_count so we never wipe attachment counts
    // or spuriously fire resource_catalog dirty triggers; brand-new works fall back to inspectWorkDirectory.
    const rootMatchClause = process.platform === 'win32' ? 'LOWER(cf.root_path) = LOWER(?)' : 'cf.root_path = ?';
    const existingLocalRows = (
      volumeId !== undefined && tableHasColumn(this.database, 'archive_catalog_local_creator_folders', 'volume_id')
        ? this.database
            .prepare(
              `SELECT
                 cf.relative_path AS creator_relative_path,
                 lw.relative_path AS work_relative_path,
                 lw.image_count AS image_count,
                 lw.video_count AS video_count,
                 lw.advertisement_file_count AS advertisement_file_count,
                 lw.other_file_count AS other_file_count,
                 lw.total_bytes AS total_bytes
               FROM archive_catalog_local_works AS lw
               JOIN archive_catalog_local_creator_folders AS cf
                 ON cf.id = lw.local_creator_folder_id
               WHERE cf.volume_id = ?
                 AND cf.is_active = 1
                 AND lw.is_active = 1`
            )
            .all(volumeId)
        : this.database
            .prepare(
              `SELECT
                 cf.relative_path AS creator_relative_path,
                 lw.relative_path AS work_relative_path,
                 lw.image_count AS image_count,
                 lw.video_count AS video_count,
                 lw.advertisement_file_count AS advertisement_file_count,
                 lw.other_file_count AS other_file_count,
                 lw.total_bytes AS total_bytes
               FROM archive_catalog_local_works AS lw
               JOIN archive_catalog_local_creator_folders AS cf
                 ON cf.id = lw.local_creator_folder_id
               WHERE ${rootMatchClause}
                 AND cf.is_active = 1
                 AND lw.is_active = 1`
            )
            .all(resolvedRoot)
    ) as Array<{
      creator_relative_path: string;
      work_relative_path: string;
      image_count: number;
      video_count: number;
      advertisement_file_count: number;
      other_file_count: number;
      total_bytes: number;
    }>;

    const existingByFullRelKey = new Map<
      string,
      {
        imageCount: number;
        videoCount: number;
        advertisementFileCount: number;
        otherFileCount: number;
        totalBytes: number;
      }
    >();
    for (const row of existingLocalRows) {
      const fullRel = `${toPosixRelative(row.creator_relative_path)}/${toPosixRelative(row.work_relative_path)}`
        .replace(/^\/+|\/+$/g, '');
      if (!fullRel) continue;
      existingByFullRelKey.set(foldCatalogPath(fullRel), {
        imageCount: Number(row.image_count ?? 0),
        videoCount: Number(row.video_count ?? 0),
        advertisementFileCount: Number(row.advertisement_file_count ?? 0),
        otherFileCount: Number(row.other_file_count ?? 0),
        totalBytes: Number(row.total_bytes ?? 0)
      });
    }
    if (existingByFullRelKey.size === 0) {
      return new Map();
    }

    const hasVolumeId = tableHasColumn(this.database, 'folders', 'volume_id');
    const hasMediaTrashEntries = tableExists(this.database, 'media_trash_entries');
    // Count active images PLUS actively trashed single-media items whose original files remain on disk
    // (MediaTrashService.trash() sets BOTH is_deleted=1 AND is_trashed=1 with media_trash_entries.active=1).
    // Including them keeps image_count / video_count equal to actual on-disk media files and preserves
    // LocalSourceReuseService's trashed-media integrity gate.
    const activeOrTrashedPredicate = hasMediaTrashEntries
      ? `(i.is_deleted = 0 OR (i.is_trashed = 1 AND EXISTS (SELECT 1 FROM media_trash_entries m WHERE m.image_id = i.id AND m.active = 1)))`
      : `i.is_deleted = 0`;
    const rows = (
      volumeId !== undefined && hasVolumeId
        ? this.database
            .prepare(
              `SELECT
                 f.folder_path AS folder_path,
                 SUM(CASE WHEN i.media_type = 'video' THEN 0 ELSE 1 END) AS image_count,
                 SUM(CASE WHEN i.media_type = 'video' THEN 1 ELSE 0 END) AS video_count,
                 COALESCE(SUM(i.file_size), 0) AS total_bytes
               FROM folders AS f
               JOIN images AS i
                 ON i.folder_id = f.id
                AND ${activeOrTrashedPredicate}
               WHERE f.role = 'carousel_source'
                 AND f.volume_id = ?
               GROUP BY f.id, f.folder_path`
            )
            .all(volumeId)
        : this.database
            .prepare(
              `SELECT
                 f.folder_path AS folder_path,
                 SUM(CASE WHEN i.media_type = 'video' THEN 0 ELSE 1 END) AS image_count,
                 SUM(CASE WHEN i.media_type = 'video' THEN 1 ELSE 0 END) AS video_count,
                 COALESCE(SUM(i.file_size), 0) AS total_bytes
               FROM folders AS f
               JOIN images AS i
                 ON i.folder_id = f.id
                AND ${activeOrTrashedPredicate}
               WHERE f.role = 'carousel_source'
               GROUP BY f.id, f.folder_path`
            )
            .all()
    ) as Array<{
      folder_path: string;
      image_count: number;
      video_count: number;
      total_bytes: number;
    }>;
    const statsByKey = new Map<string, IndexedWorkStats>();
    for (const row of rows) {
      const normalizedRel = toPosixRelative(row.folder_path).replace(/^\/+|\/+$/g, '');
      if (!normalizedRel) continue;
      const key = foldCatalogPath(normalizedRel);
      const existing = existingByFullRelKey.get(key);
      if (!existing) continue;
      const imageCount = Number(row.image_count ?? 0);
      const videoCount = Number(row.video_count ?? 0);
      const indexedMediaBytes = Number(row.total_bytes ?? 0);
      const hasNonMediaFiles = existing.advertisementFileCount > 0 || existing.otherFileCount > 0;
      const totalBytes =
        hasNonMediaFiles
        && existing.imageCount === imageCount
        && existing.videoCount === videoCount
        && existing.totalBytes >= indexedMediaBytes
          ? existing.totalBytes
          : indexedMediaBytes;
      statsByKey.set(key, {
        imageCount,
        videoCount,
        advertisementFileCount: existing.advertisementFileCount,
        otherFileCount: existing.otherFileCount,
        totalBytes
      });
    }
    return statsByKey;
  }

  private buildPersistentLocalFolderLookup(galleryRoot: string, volumeId?: number): {
    find: (absolutePath: string) => PersistentLocalFolderRow | undefined;
  } {
    const normalizedRoot = normalizedAbsoluteCreatorPath(galleryRoot);
    const rows = (
      volumeId !== undefined
        ? this.database.prepare(`SELECT local.id,local.creator_id,local.root_path,local.absolute_path,local.relative_path,local.match_method,local.gallery_folder_id,folders.folder_path
            FROM archive_catalog_local_creator_folders local LEFT JOIN folders ON folders.id=local.gallery_folder_id WHERE local.is_active=1 AND local.volume_id=?`).all(volumeId)
        : this.database.prepare(`SELECT local.id,local.creator_id,local.root_path,local.absolute_path,local.relative_path,local.match_method,local.gallery_folder_id,folders.folder_path
            FROM archive_catalog_local_creator_folders local LEFT JOIN folders ON folders.id=local.gallery_folder_id WHERE local.is_active=1`).all()
    ) as PersistentLocalFolderRow[];
    const byNormalizedPath = new Map<string, PersistentLocalFolderRow[]>();
    const addKey = (key: string | null, row: PersistentLocalFolderRow) => {
      if (key === null) return;
      const list = byNormalizedPath.get(key);
      if (!list) {
        byNormalizedPath.set(key, [row]);
      } else if (!list.some((existing) => existing.id === row.id)) {
        list.push(row);
      }
    };
    for (const row of rows) {
      addKey(normalizedAbsoluteCreatorPath(row.absolute_path), row);
      if (
        row.folder_path !== null
        && (volumeId !== undefined || normalizedAbsoluteCreatorPath(row.root_path) === normalizedRoot)
      ) {
        addKey(normalizedAbsoluteCreatorPath(row.folder_path, galleryRoot), row);
      }
    }
    return {
      find: (absolutePath: string) => {
        const normalized = normalizedAbsoluteCreatorPath(absolutePath);
        if (normalized === null) return undefined;
        const matches = byNormalizedPath.get(normalized) ?? [];
        if (matches.length > 1) throw new Error('LOCAL_FOLDER_LINK_CONFLICT: multiple exact persistent paths');
        return matches[0];
      }
    };
  }

  private findPersistentLocalFolder(absolutePath: string, galleryRoot: string, volumeId?: number) {
    return this.buildPersistentLocalFolderLookup(galleryRoot, volumeId).find(absolutePath);
  }

  private findCreatorIdsByAliases(names: string[]): number[] {
    const ids = new Set<number>();
    const findAlias = this.database.prepare(
      `SELECT creator_id FROM archive_catalog_creator_aliases WHERE normalized_alias = ?`
    );
    const findName = this.database.prepare(
      `SELECT id FROM archive_catalog_creators WHERE normalized_name = ?`
    );
    for (const normalized of new Set(names.map(normalizeCreatorIdentity).filter(Boolean))) {
      for (const row of findAlias.all(normalized) as Array<{ creator_id: number }>) ids.add(row.creator_id);
      for (const row of findName.all(normalized) as Array<{ id: number }>) ids.add(row.id);
    }
    return [...ids];
  }

  private listCreatorNames(creatorId: number): string[] {
    const rows = this.database.prepare(
      `SELECT canonical_name AS name
       FROM archive_catalog_creators
       WHERE id = ?
       UNION
       SELECT alias AS name
       FROM archive_catalog_creator_aliases
       WHERE creator_id = ?`
    ).all(creatorId, creatorId) as Array<{ name: string }>;
    return [...new Set(rows.map((row) => row.name.trim()).filter(Boolean))];
  }

  private listRemoteWorks(creatorId: number): RemoteWorkRow[] {
    // Modern upstream radar collections use canonical `post:<id>` collection IDs (and/or an upstream_subscriptions row)
    // and reconcile exclusively via UpstreamRadarService + explicit local admission fulfillment.
    // Excluding them here prevents a modern radar source (e.g. `costuan NO.048`) from colliding with an unrelated
    // local folder carrying the same number from another site (e.g. `ecytt NO.048`) during gallery scans.
    const radarSubExclusionSql = tableExists(this.database, 'upstream_subscriptions')
      ? `AND NOT EXISTS (
           SELECT 1 FROM upstream_subscriptions us
           WHERE us.source = collections.source
             AND (
               us.source_collection_id = collections.source_collection_id
               OR us.source_collection_id = ('post:' || collections.source_collection_id)
             )
         )`
      : '';
    return this.database.prepare(
       `SELECT
          source_works.work_id,
          source_works.source_work_id,
          source_works.source_order,
          source_works.source_order_label,
          source_works.source_title,
          source_works.metadata_json
       FROM archive_catalog_source_works source_works
       JOIN archive_catalog_collections collections ON collections.id = source_works.collection_id
       WHERE collections.creator_id = ?
         AND collections.source = 'costuan'
         AND collections.is_active = 1
         AND collections.source_collection_id NOT LIKE 'post:%'
         ${radarSubExclusionSql}
         AND source_works.source = 'costuan'
         AND source_works.is_active = 1`
    ).all(creatorId) as RemoteWorkRow[];
  }

  private listExistingLocalWorkLinks(rootPath: string, creatorRelativePath: string, volumeId?: number): ExistingLocalWorkLink[] {
    const removedExpr = tableExists(this.database, 'work_removals')
      ? 'CASE WHEN EXISTS (SELECT 1 FROM work_removals wr WHERE wr.work_id = local_works.work_id) THEN 1 ELSE 0 END'
      : '0';
    if (volumeId !== undefined) {
      return this.database.prepare(
        `SELECT
           local_works.id,
           local_works.relative_path,
           local_works.identity_policy,
           local_works.work_id,
           local_works.post_id,
           local_works.parsed_source_order,
           local_works.match_status,
           local_works.match_method,
           works.creator_id AS work_creator_id,
           ${removedExpr} AS is_work_removed
         FROM archive_catalog_local_creator_folders local_folders
         JOIN archive_catalog_local_works local_works
           ON local_works.local_creator_folder_id = local_folders.id
         LEFT JOIN archive_catalog_works works ON works.id = local_works.work_id
         WHERE local_folders.volume_id = ?
           AND local_folders.relative_path = ?
         ORDER BY local_works.relative_path`
      ).all(volumeId, creatorRelativePath) as ExistingLocalWorkLink[];
    }
    return this.database.prepare(
      `SELECT
         local_works.id,
         local_works.relative_path,
         local_works.identity_policy,
         local_works.work_id,
         local_works.post_id,
         local_works.parsed_source_order,
         local_works.match_status,
         local_works.match_method,
         works.creator_id AS work_creator_id,
         ${removedExpr} AS is_work_removed
       FROM archive_catalog_local_creator_folders local_folders
       JOIN archive_catalog_local_works local_works
         ON local_works.local_creator_folder_id = local_folders.id
       LEFT JOIN archive_catalog_works works ON works.id = local_works.work_id
       WHERE local_folders.root_path = ?
         AND local_folders.relative_path = ?
       ORDER BY local_works.relative_path`
    ).all(rootPath, creatorRelativePath) as ExistingLocalWorkLink[];
  }

  private localWorkRelativePath(snapshot: LocalWorkSnapshot): string {
    return snapshot.relativePath.split('/').slice(1).join('/');
  }

  private deactivateMissingLocalWorks(localFolderId: number, activePaths: Set<string>): void {
    if (activePaths.size === 0) {
      this.database.prepare(
        `UPDATE archive_catalog_local_works
         SET is_active = 0
         WHERE local_creator_folder_id = ? AND is_active = 1`
      ).run(localFolderId);
      return;
    }
    const placeholders = [...activePaths].map(() => '?').join(', ');
    this.database.prepare(
      `UPDATE archive_catalog_local_works
       SET is_active = 0
       WHERE local_creator_folder_id = ?
         AND is_active = 1
         AND relative_path NOT IN (${placeholders})`
    ).run(localFolderId, ...activePaths);
  }

  private deactivateMissingLocalCreatorFolders(
    rootPath: string,
    activePaths: Set<string>,
    volumeId?: number,
    protectedSourceOccupationKeys?: ReadonlySet<string>
  ): void {
    const resolvedVolume = volumeId !== undefined
      ? { volumeId, matched: true }
      : resolveVolumeIdByRootPath(this.database, rootPath);
    const scopeClause = resolvedVolume.matched
      ? 'volume_id = ?'
      : 'volume_id = ? AND root_path = ?';
    const parameters: Array<string | number> = resolvedVolume.matched
      ? [resolvedVolume.volumeId]
      : [resolvedVolume.volumeId, rootPath];
    const activeFilter = activePaths.size === 0
      ? ''
      : `AND relative_path NOT IN (${[...activePaths].map(() => '?').join(', ')})`;
    parameters.push(...activePaths);
    const staleFolders = (this.database.prepare(
      `SELECT id, relative_path
       FROM archive_catalog_local_creator_folders
       WHERE ${scopeClause}
         AND is_active = 1
         ${activeFilter}`
    ).all(...parameters) as Array<{ id: number; relative_path: string }>).filter(
      (folder) => !protectedSourceOccupationKeys?.has(normalizeCreatorFolderOccupationKey(folder.relative_path))
    );
    const deactivateWorks = this.database.prepare(
      `UPDATE archive_catalog_local_works
       SET is_active = 0
       WHERE local_creator_folder_id = ? AND is_active = 1`
    );
    for (const folder of staleFolders) deactivateWorks.run(folder.id);
    if (staleFolders.length === 0) return;
    const placeholders = staleFolders.map(() => '?').join(', ');
    this.database.prepare(
      `UPDATE archive_catalog_local_creator_folders
       SET is_active = 0
       WHERE id IN (${placeholders}) AND is_active = 1`
    ).run(...staleFolders.map((folder) => folder.id));
  }

  private upsertLocalCreatorFolder(input: {
    creatorId: number | null;
    rootPath: string;
    snapshot: LocalCreatorSnapshot;
    status: MatchStatus;
    method: string | null;
    scannedAt: string;
    volumeId?: number;
  }): number {
    const resolvedVolumeId = input.volumeId ?? resolveVolumeIdByRootPath(this.database, input.rootPath).volumeId;
    const existing = (
      this.database.prepare(
        `SELECT id, creator_id, root_path, absolute_path, folder_name, match_status, match_method, is_active
         FROM archive_catalog_local_creator_folders
         WHERE volume_id = ? AND relative_path = ? AND is_active = 1
         LIMIT 1`
      ).get(resolvedVolumeId, input.snapshot.relativePath) ??
      this.database.prepare(
        `SELECT id, creator_id, root_path, absolute_path, folder_name, match_status, match_method, is_active
         FROM archive_catalog_local_creator_folders
         WHERE volume_id = ? AND root_path = ? AND relative_path = ?
         ORDER BY is_active DESC, id DESC
         LIMIT 1`
      ).get(resolvedVolumeId, input.rootPath, input.snapshot.relativePath)
    ) as {
      id: number;
      creator_id: number | null;
      root_path: string;
      absolute_path: string;
      folder_name: string;
      match_status: string;
      match_method: string | null;
      is_active: number;
    } | undefined;

    if (existing) {
      if (existing.creator_id !== input.creatorId || existing.is_active !== 1) {
        assertCreatorVolumeInvariants(this.database, {
          creatorId: input.creatorId,
          volumeId: resolvedVolumeId,
          relativePath: input.snapshot.relativePath,
          excludeRowId: existing.id
        });
      }
      const changed =
        existing.creator_id !== input.creatorId ||
        existing.root_path !== input.rootPath ||
        existing.absolute_path !== input.snapshot.absolutePath ||
        existing.folder_name !== input.snapshot.folderName ||
        existing.match_status !== input.status ||
        existing.match_method !== input.method ||
        existing.is_active !== 1;
      if (changed) {
        this.database.prepare(
          `UPDATE archive_catalog_local_creator_folders
           SET creator_id = ?,
               root_path = ?,
               absolute_path = ?,
               folder_name = ?,
               match_status = ?,
               match_method = ?,
               is_active = 1,
               scanned_at = ?,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        ).run(
          input.creatorId,
          input.rootPath,
          input.snapshot.absolutePath,
          input.snapshot.folderName,
          input.status,
          input.method,
          input.scannedAt,
          existing.id
        );
      }
      return existing.id;
    }

    assertCreatorVolumeInvariants(this.database, {
      creatorId: input.creatorId,
      volumeId: resolvedVolumeId,
      relativePath: input.snapshot.relativePath
    });
    const result = this.database.prepare(
      `INSERT INTO archive_catalog_local_creator_folders (
         volume_id, creator_id, root_path, relative_path, absolute_path, folder_name,
         match_status, match_method, scanned_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      resolvedVolumeId,
      input.creatorId,
      input.rootPath,
      input.snapshot.relativePath,
      input.snapshot.absolutePath,
      input.snapshot.folderName,
      input.status,
      input.method,
      input.scannedAt
    );
    return Number(result.lastInsertRowid);
  }

  private upsertLocalWork(input: {
    localFolderId: number;
    workId: number | null;
    snapshot: LocalWorkSnapshot;
    status: MatchStatus;
    method: string | null;
    scannedAt: string;
  }): void {
    const workRelativePath = this.localWorkRelativePath(input.snapshot);
    this.database.prepare(
      `INSERT INTO archive_catalog_local_works (
         local_creator_folder_id, work_id, relative_path, absolute_path, folder_name,
         parsed_source_order, image_count, video_count, advertisement_file_count,
         other_file_count, total_bytes, match_status, match_method, scanned_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(local_creator_folder_id, relative_path) DO UPDATE SET
         work_id = excluded.work_id,
         absolute_path = excluded.absolute_path,
         folder_name = excluded.folder_name,
         parsed_source_order = excluded.parsed_source_order,
         image_count = excluded.image_count,
         video_count = excluded.video_count,
         advertisement_file_count = excluded.advertisement_file_count,
         other_file_count = excluded.other_file_count,
         total_bytes = excluded.total_bytes,
         match_status = excluded.match_status,
         match_method = excluded.match_method,
          is_active = 1,
          scanned_at = excluded.scanned_at,
          updated_at = CURRENT_TIMESTAMP
        WHERE archive_catalog_local_works.work_id IS NOT excluded.work_id
           OR archive_catalog_local_works.absolute_path IS NOT excluded.absolute_path
           OR archive_catalog_local_works.folder_name IS NOT excluded.folder_name
           OR archive_catalog_local_works.parsed_source_order IS NOT excluded.parsed_source_order
           OR archive_catalog_local_works.image_count IS NOT excluded.image_count
           OR archive_catalog_local_works.video_count IS NOT excluded.video_count
           OR archive_catalog_local_works.advertisement_file_count IS NOT excluded.advertisement_file_count
           OR archive_catalog_local_works.other_file_count IS NOT excluded.other_file_count
           OR archive_catalog_local_works.total_bytes IS NOT excluded.total_bytes
           OR archive_catalog_local_works.match_status IS NOT excluded.match_status
           OR archive_catalog_local_works.match_method IS NOT excluded.match_method
           OR archive_catalog_local_works.is_active <> 1`
    ).run(
      input.localFolderId,
      input.workId,
      workRelativePath,
      input.snapshot.absolutePath,
      input.snapshot.folderName,
      input.snapshot.parsedSourceOrder,
      input.snapshot.imageCount,
      input.snapshot.videoCount,
      input.snapshot.advertisementFileCount,
      input.snapshot.otherFileCount,
      input.snapshot.totalBytes,
      input.status,
      input.method,
      input.scannedAt
    );
  }
}
