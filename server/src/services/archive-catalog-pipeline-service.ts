import fs from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import {
  ARCHIVE_CATALOG_LAST_REFRESH_AT_SETTING_KEY,
  EXCLUDED_FOLDERS_SETTING_KEY
} from '../constants/app-setting-keys.js';
import { databaseManager } from '../db/database.js';
import { tableExists } from '../db/schema-compat.js';
import {
  normalizeCreatorFolderOccupationKey,
  PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER,
  PRIMARY_VOLUME_ID,
  resolveVolumeIdByRootPath,
  type StorageVolumeIdentityMeta
} from '../db/storage-volume-bootstrap.js';
import {
  getEffectiveExcludedFolderRules,
  parseExcludedFolderRulesFromSetting
} from '../utils/excluded-folder-rules.js';
import {
  CrossVolumeDuplicateCreatorError,
  detectCrossVolumeCreatorConflicts
} from './cross-volume-conflict-service.js';
import { libraryIdentityService } from './library-identity-service.js';
import { volumeRegistryService } from './volume-registry-service.js';
import { VolumeAvailabilityError } from './volume-resolver.js';
import {
  ArchiveCatalogService,
  CatalogReconcileSafetyError,
  type ArchiveCatalogReport,
  type LocalReconciliationResult,
  type LocalRootReconciliationSafetyOptions
} from './archive-catalog-service.js';

export type ArchiveCatalogPipelineResult = {
  refreshedAt: string;
  local: LocalReconciliationResult;
  report: ArchiveCatalogReport['summary'];
  reportPath: string;
};

export type ArchiveCatalogPipelineOptions = {
  galleryRoot?: string;
  reportPath?: string;
  defaultInboxRoot?: string;
  onProgress?: (message: string) => void;
  expectedTopLevelDirNames?: string[];
  expectedWorkRelativePaths?: string[];
  expectedTopLevelDirNamesByVolumeId?: Record<number, string[]>;
  expectedWorkRelativePathsByVolumeId?: Record<number, string[]>;
  protectedRebindSourceOccupationKeysByVolumeId?: Record<number, string[]>;
  protectedRebindTargetOccupationKeysByVolumeId?: Record<number, string[]>;
  onlineVolumeIds?: number[];
  verifyGalleryRootIdentity?: boolean;
  preferIndexedGallery?: boolean;
};

type RegisteredStorageVolumeRow = {
  id: number;
  volume_uuid: string;
  display_name: string;
  root_path: string;
  is_primary: number;
  is_enabled: number;
  identity_meta_json: string | null;
};

function parseStoredVolumeMeta(raw: string | null | undefined): StorageVolumeIdentityMeta | null {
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

export class ArchiveCatalogPipelineService {
  constructor(private readonly database: DatabaseSync = databaseManager.connection) {}

  private listRegisteredVolumes(): RegisteredStorageVolumeRow[] {
    if (!tableExists(this.database, 'storage_volumes')) return [];
    return this.database
      .prepare(
        `SELECT id, volume_uuid, display_name, root_path, is_primary, is_enabled, identity_meta_json
         FROM storage_volumes
         ORDER BY is_primary DESC, id ASC`
      )
      .all() as RegisteredStorageVolumeRow[];
  }

  private assertVolumeEnabledForCatalogPipeline(
    vol: RegisteredStorageVolumeRow | undefined,
    contextMessage?: string
  ): void {
    if (!vol || vol.is_enabled === 1) return;
    throw new VolumeAvailabilityError({
      status: 409,
      code: 'VOLUME_DISABLED',
      message:
        contextMessage
        ?? `存储卷“${vol.display_name}”已停用（暂停同步与写入），已保留来源；尚未执行本地账本对账或计算缺失作品。`,
      volumeId: vol.id,
      volumeName: vol.display_name,
      volumeStatus: 'disabled'
    });
  }

  private resolveVolumeRoot(row: RegisteredStorageVolumeRow): string {
    if (row.is_primary === 1 && row.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER) {
      return path.resolve(appConfig.galleryRoot);
    }
    return path.resolve(row.root_path);
  }

  private mergeLocalReconciliationResults(
    base: LocalReconciliationResult,
    addition: LocalReconciliationResult
  ): LocalReconciliationResult {
    return {
      bridgeReview: [...base.bridgeReview, ...addition.bridgeReview],
      rootPath: base.rootPath,
      creatorFolders: base.creatorFolders + addition.creatorFolders,
      matchedCreatorFolders: base.matchedCreatorFolders + addition.matchedCreatorFolders,
      unmatchedCreatorFolders: [...base.unmatchedCreatorFolders, ...addition.unmatchedCreatorFolders],
      ambiguousCreatorFolders: [...base.ambiguousCreatorFolders, ...addition.ambiguousCreatorFolders],
      localWorks: base.localWorks + addition.localWorks,
      matchedWorks: base.matchedWorks + addition.matchedWorks,
      unmatchedWorks: base.unmatchedWorks + addition.unmatchedWorks,
      ambiguousWorks: base.ambiguousWorks + addition.ambiguousWorks
    };
  }

  private getSetting(key: string): string | null {
    const row = this.database.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  private setSettings(entries: Array<{ key: string; value: string }>): void {
    const statement = this.database.prepare(
      `INSERT INTO app_settings (key, value)
       VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    );
    this.database.exec('BEGIN');
    try {
      for (const entry of entries) statement.run(entry.key, entry.value);
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  private resolveCrossVolumeCatalogProtection(
    targetVolumes: RegisteredStorageVolumeRow[],
    registeredVolumes: RegisteredStorageVolumeRow[],
    options: ArchiveCatalogPipelineOptions,
    probedSnapshot: ReturnType<typeof volumeRegistryService.probeSnapshot> | null
  ): {
    sourceByVolumeId: Record<number, string[]> | undefined;
    targetByVolumeId: Record<number, string[]> | undefined;
  } {
    const sourceMap: Record<number, string[]> = {};
    const targetMap: Record<number, string[]> = {};
    const addKey = (map: Record<number, string[]>, volId: number, rawKey: string): void => {
      const occKey = normalizeCreatorFolderOccupationKey(rawKey);
      if (!occKey) return;
      const list = map[volId] ?? [];
      if (!list.includes(occKey)) {
        list.push(occKey);
      }
      map[volId] = list;
    };

    for (const [rawVolId, keys] of Object.entries(options.protectedRebindSourceOccupationKeysByVolumeId ?? {})) {
      const volId = Number(rawVolId);
      if (!Number.isInteger(volId)) continue;
      for (const key of keys) addKey(sourceMap, volId, key);
    }
    for (const [rawVolId, keys] of Object.entries(options.protectedRebindTargetOccupationKeysByVolumeId ?? {})) {
      const volId = Number(rawVolId);
      if (!Number.isInteger(volId)) continue;
      for (const key of keys) addKey(targetMap, volId, key);
    }

    if (registeredVolumes.length <= 1 || targetVolumes.length === 0) {
      return {
        sourceByVolumeId: Object.keys(sourceMap).length > 0 ? sourceMap : undefined,
        targetByVolumeId: Object.keys(targetMap).length > 0 ? targetMap : undefined
      };
    }

    // Always run live cross-volume conflict detection in multi-volume DBs and merge
    // caller-supplied protection keys into live results so passing `{}` never bypasses
    // late-arriving duplicate conflicts or enumeration failures.
    const probe =
      probedSnapshot
      ?? volumeRegistryService.probeSnapshot(this.database, {
        fullIdentityPreflight: true,
        requireVerifiedIdentity: options.verifyGalleryRootIdentity ?? true,
        readOnlyProbe: true,
        includeBackupProbe: false,
        includeIndexedCounts: false
      });
    const excludedRules = getEffectiveExcludedFolderRules({
      envRules: appConfig.galleryExcludedFolders,
      customRules: parseExcludedFolderRulesFromSetting(this.getSetting(EXCLUDED_FOLDERS_SETTING_KEY))
    });
    const preflight = detectCrossVolumeCreatorConflicts({
      database: this.database,
      volumes: probe.volumes,
      excludedFolderRules: excludedRules
    });
    const targetVolumeIdSet = new Set(targetVolumes.map((vol) => vol.id));
    const relevantEnumFailures = preflight.enumerationFailures.filter((entry) =>
      targetVolumeIdSet.has(entry.volumeId)
    );
    if (relevantEnumFailures.length > 0) {
      const detail = relevantEnumFailures.map((entry) => entry.message).join('; ');
      throw new CatalogReconcileSafetyError(
        `跨卷前置检查读取目标存储卷失败（${detail}），已中止本地账本刷新与缺失任务规划。`
      );
    }
    const relevantDuplicates = preflight.duplicateConflicts.filter((entry) =>
      entry.targetVolumeIds.some((id) => targetVolumeIdSet.has(id))
    );
    if (relevantDuplicates.length > 0) {
      throw new CrossVolumeDuplicateCreatorError(relevantDuplicates);
    }

    // When a sibling (non-target) volume fails enumeration during a scoped/single-volume refresh,
    // we cannot observe creators that were moved onto that unreadable sibling volume.
    // Protect active local creator folders currently owned by target volumes from deactivation.
    const siblingEnumFailures = preflight.enumerationFailures.filter(
      (entry) => !targetVolumeIdSet.has(entry.volumeId)
    );
    if (siblingEnumFailures.length > 0) {
      const activeStmt = this.database.prepare(
        `SELECT relative_path
         FROM archive_catalog_local_creator_folders
         WHERE volume_id = ? AND is_active = 1`
      );
      for (const vol of targetVolumes) {
        const rows = activeStmt.all(vol.id) as Array<{ relative_path: string }>;
        for (const row of rows) {
          addKey(sourceMap, vol.id, row.relative_path);
        }
      }
    }

    const protectedEntries = [
      ...preflight.rebindCandidates,
      ...preflight.conflicts.filter((entry) => entry.kind === 'CROSS_VOLUME_SOURCE_UNREADABLE')
    ];
    for (const entry of protectedEntries) {
      const occKey = normalizeCreatorFolderOccupationKey(
        entry.occupationKey || entry.ownerFolderPath || entry.folderName
      );
      if (!occKey) continue;
      if (entry.ownerVolumeId !== null) {
        addKey(sourceMap, entry.ownerVolumeId, occKey);
      }
      for (const targetVolId of entry.targetVolumeIds) {
        if (targetVolId === entry.ownerVolumeId) continue;
        addKey(targetMap, targetVolId, occKey);
      }
    }
    return { sourceByVolumeId: sourceMap, targetByVolumeId: targetMap };
  }

  async refreshAfterGalleryScan(options: ArchiveCatalogPipelineOptions = {}): Promise<ArchiveCatalogPipelineResult> {
    const galleryRoot = path.resolve(options.galleryRoot ?? appConfig.galleryRoot);
    const reportPath = path.resolve(
      options.reportPath ?? path.join(appConfig.dataRoot, 'catalog', 'archive-catalog-report.json')
    );
    const catalogService = new ArchiveCatalogService(this.database);

    options.onProgress?.('正在只读核对图库账本……');
    const fold = (value: string) => (process.platform === 'win32' ? value.toLocaleLowerCase() : value);
    const registeredVolumes = this.listRegisteredVolumes();
    const isMultiVolumeRefresh =
      options.galleryRoot === undefined
      && (registeredVolumes.length > 1 || (options.onlineVolumeIds !== undefined && options.onlineVolumeIds.length > 0));

    let local: LocalReconciliationResult;
    let reportRootFilter: string | undefined = galleryRoot;

    if (isMultiVolumeRefresh && registeredVolumes.length > 0) {
      const volumesById = new Map(registeredVolumes.map((row) => [row.id, row]));
      let targetVolumes: RegisteredStorageVolumeRow[] = [];
      let probedSnapshot: ReturnType<typeof volumeRegistryService.probeSnapshot> | null = null;
      if (options.onlineVolumeIds !== undefined && options.onlineVolumeIds.length > 0) {
        targetVolumes = options.onlineVolumeIds
          .map((id) => volumesById.get(id))
          .filter((row): row is RegisteredStorageVolumeRow => row !== undefined);
        for (const vol of targetVolumes) {
          this.assertVolumeEnabledForCatalogPipeline(vol);
        }
      } else {
        probedSnapshot = volumeRegistryService.probeSnapshot(this.database, {
          fullIdentityPreflight: true,
          requireVerifiedIdentity: true,
          readOnlyProbe: true,
          includeBackupProbe: false,
          includeIndexedCounts: false
        });
        const onlineIds = new Set(
          probedSnapshot.volumes
            .filter((info) => info.state === 'online_verified')
            .map((info) => info.volume.id)
        );
        targetVolumes = registeredVolumes.filter((row) => onlineIds.has(row.id));
      }

      if (targetVolumes.length === 0) {
        throw new CatalogReconcileSafetyError('当前没有在线且身份通过校验的存储卷，已中止本地账本刷新与缺失任务规划。');
      }

      const {
        sourceByVolumeId: effectiveProtectedSourceByVolumeId,
        targetByVolumeId: effectiveProtectedTargetByVolumeId
      } = this.resolveCrossVolumeCatalogProtection(targetVolumes, registeredVolumes, options, probedSnapshot);

      const verifyGalleryRootIdentity = options.verifyGalleryRootIdentity ?? true;
      let mergedLocal: LocalReconciliationResult | null = null;
      for (const vol of targetVolumes) {
        const volRoot = this.resolveVolumeRoot(vol);
        const expectedTopLevelDirNames =
          options.expectedTopLevelDirNamesByVolumeId?.[vol.id]
          ?? (targetVolumes.length === 1 ? options.expectedTopLevelDirNames : undefined);
        const expectedWorkRelativePaths =
          options.expectedWorkRelativePathsByVolumeId?.[vol.id]
          ?? (targetVolumes.length === 1 ? options.expectedWorkRelativePaths : undefined);
        const protectedRebindSourceOccupationKeys = effectiveProtectedSourceByVolumeId?.[vol.id];
        const protectedRebindTargetOccupationKeys = effectiveProtectedTargetByVolumeId?.[vol.id];
        const safetyOptions: LocalRootReconciliationSafetyOptions = {
          volumeId: vol.id,
          verifyGalleryRootIdentity,
          ...(options.preferIndexedGallery ? { preferIndexedGallery: true } : {}),
          ...(expectedTopLevelDirNames !== undefined ? { expectedTopLevelDirNames } : {}),
          ...(expectedWorkRelativePaths !== undefined ? { expectedWorkRelativePaths } : {}),
          ...(protectedRebindSourceOccupationKeys && protectedRebindSourceOccupationKeys.length > 0
            ? { protectedRebindSourceOccupationKeys }
            : {}),
          ...(protectedRebindTargetOccupationKeys && protectedRebindTargetOccupationKeys.length > 0
            ? { protectedRebindTargetOccupationKeys }
            : {})
        };
        const partial = await catalogService.reconcileLocalRoot(volRoot, options.onProgress, safetyOptions);
        if (verifyGalleryRootIdentity) {
          const postPreflight = libraryIdentityService.preflight({
            galleryRoot: volRoot,
            database: this.database,
            volumeId: vol.id,
            volumeUuid: vol.volume_uuid,
            isPrimary: vol.is_primary === 1,
            storedVolumeMeta: parseStoredVolumeMeta(vol.identity_meta_json)
          });
          if (postPreflight.blocking) {
            throw new CatalogReconcileSafetyError(
              `账本刷新后存储卷 #${vol.id} 身份复核失败（${postPreflight.reasonCode ?? postPreflight.state}），已中止缺失任务规划。`
            );
          }
        }
        mergedLocal = mergedLocal ? this.mergeLocalReconciliationResults(mergedLocal, partial) : partial;
      }
      local = mergedLocal!;
      reportRootFilter = registeredVolumes.length > 1 ? undefined : galleryRoot;
    } else {
      const matchedVol = resolveVolumeIdByRootPath(this.database, galleryRoot);
      const volumeRow = matchedVol.matched
        ? registeredVolumes.find((row) => row.id === matchedVol.volumeId)
        : undefined;
      this.assertVolumeEnabledForCatalogPipeline(volumeRow);
      const verifyGalleryRootIdentity =
        options.verifyGalleryRootIdentity
        ?? (volumeRow !== undefined || fold(galleryRoot) === fold(path.resolve(appConfig.galleryRoot)));
      let protectedRebindSourceOccupationKeys: string[] | undefined;
      let protectedRebindTargetOccupationKeys: string[] | undefined;
      if (volumeRow && registeredVolumes.length > 1) {
        const protection = this.resolveCrossVolumeCatalogProtection(
          [volumeRow],
          registeredVolumes,
          options,
          null
        );
        protectedRebindSourceOccupationKeys = protection.sourceByVolumeId?.[volumeRow.id];
        protectedRebindTargetOccupationKeys = protection.targetByVolumeId?.[volumeRow.id];
      }
      const safetyOptions: LocalRootReconciliationSafetyOptions = {
        ...(volumeRow ? { volumeId: volumeRow.id } : {}),
        verifyGalleryRootIdentity,
        ...(options.preferIndexedGallery ? { preferIndexedGallery: true } : {}),
        ...(options.expectedTopLevelDirNames !== undefined
          ? { expectedTopLevelDirNames: options.expectedTopLevelDirNames }
          : {}),
        ...(options.expectedWorkRelativePaths !== undefined
          ? { expectedWorkRelativePaths: options.expectedWorkRelativePaths }
          : {}),
        ...(protectedRebindSourceOccupationKeys && protectedRebindSourceOccupationKeys.length > 0
          ? { protectedRebindSourceOccupationKeys }
          : {}),
        ...(protectedRebindTargetOccupationKeys && protectedRebindTargetOccupationKeys.length > 0
          ? { protectedRebindTargetOccupationKeys }
          : {})
      };
      local = await catalogService.reconcileLocalRoot(galleryRoot, options.onProgress, safetyOptions);
      if (verifyGalleryRootIdentity) {
        const postPreflight = libraryIdentityService.preflight({
          galleryRoot,
          database: this.database,
          ...(volumeRow
            ? {
                volumeId: volumeRow.id,
                volumeUuid: volumeRow.volume_uuid,
                isPrimary: volumeRow.is_primary === 1,
                storedVolumeMeta: parseStoredVolumeMeta(volumeRow.identity_meta_json)
              }
            : {})
        });
        if (postPreflight.blocking) {
          throw new CatalogReconcileSafetyError(
            `账本刷新后图库根身份复核失败（${postPreflight.reasonCode ?? postPreflight.state}），已中止缺失任务规划。`
          );
        }
      }
    }

    const report = catalogService.buildReconciliationReport(reportRootFilter);
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    const refreshedAt = new Date().toISOString();
    this.setSettings([
      { key: ARCHIVE_CATALOG_LAST_REFRESH_AT_SETTING_KEY, value: refreshedAt }
    ]);

    return {
      refreshedAt,
      local,
      report: report.summary,
      reportPath
    };
  }
}
