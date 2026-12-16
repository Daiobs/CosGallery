import fs from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { appConfig } from '../config/env.js';
import {
  ARCHIVE_CATALOG_INBOX_ROOT_SETTING_KEY,
  ARCHIVE_CATALOG_LAST_REFRESH_AT_SETTING_KEY,
  EXCLUDED_FOLDERS_SETTING_KEY
} from '../constants/app-setting-keys.js';
import { databaseManager } from '../db/database.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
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
import {
  ArchiveDownloadTaskService,
  type ArchiveDownloadPlanResult,
  type ArchiveDownloadTaskSummary
} from './archive-download-task-service.js';
import {
  ArchiveMetadataTaskService,
  validateArchiveIds,
  type ArchiveMetadataPlanResult
} from './archive-metadata-task-service.js';

export type ArchiveCatalogPipelineResult = {
  refreshedAt: string;
  local: LocalReconciliationResult;
  report: ArchiveCatalogReport['summary'];
  reportPath: string;
  plan: ArchiveDownloadPlanResult;
  tasks: ArchiveDownloadTaskSummary;
  metadata: ArchiveMetadataPlanResult;
};

export type ArchiveCatalogCreatorPipelineResult = {
  refreshedAt: string;
  creatorId: number;
  creatorFolderName: string;
  local: LocalReconciliationResult;
  plan: ArchiveDownloadPlanResult;
  tasks: ArchiveDownloadTaskSummary;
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

type ArchiveCatalogCreatorPipelineOptions = {
  galleryRoot: string;
  creatorId: number;
  creatorFolderName: string;
  workFolderName?: string;
  exactWorkTarget?: { workFolderName: string; workId: number; sourceWorkId?: number };
  reviewDownloadTaskId?: number;
  defaultInboxRoot?: string;
  onProgress?: (message: string) => void;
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

  /** Source handoff is not a gallery scan. Only reconcile known local folders for this exact batch. */
  async refreshAfterMetadataTasks(options: {creatorIds:number[];galleryRoot?:string;defaultInboxRoot?:string}) {
    const creatorIds=validateArchiveIds(options.creatorIds);
    const galleryRoot=path.resolve(options.galleryRoot ?? appConfig.galleryRoot);
    const rows=this.database.prepare(`SELECT id FROM archive_catalog_creators WHERE is_active=1 AND id IN (${creatorIds.map(()=>'?').join(',')})`).all(...creatorIds);
    if(rows.length!==creatorIds.length) throw new Error('来源收尾包含不存在或停用的博主。');
    const explicitRootOverride = options.galleryRoot !== undefined;
    await this.assertMetadataHandoffLocalState(galleryRoot, creatorIds, explicitRootOverride);
    const folders=this.database.prepare(`SELECT DISTINCT creator_id AS creatorId, volume_id AS volumeId, root_path AS rootPath, relative_path AS folderName
      FROM archive_catalog_local_creator_folders WHERE is_active=1 AND creator_id IN (${creatorIds.map(()=>'?').join(',')})`)
      .all(...creatorIds) as Array<{creatorId:number;volumeId:number;rootPath:string;folderName:string}>;
    let local: LocalReconciliationResult | null = null;
    if (folders.length > 0) {
      const catalogService = new ArchiveCatalogService(this.database);
      if (explicitRootOverride) {
        local = await catalogService.reconcileLocalCreators({
          rootPath: galleryRoot,
          creators: folders.map(({ creatorId, folderName }) => ({ creatorId, folderName }))
        });
      } else {
        const volumesById = new Map(this.listRegisteredVolumes().map((vol) => [vol.id, vol]));
        const grouped = new Map<number, { rootPath: string; volumeId?: number; creators: Array<{ creatorId: number; folderName: string }> }>();
        for (const folder of folders) {
          const vol = volumesById.get(folder.volumeId);
          const groupRoot = vol ? this.resolveVolumeRoot(vol) : path.resolve(folder.rootPath || galleryRoot);
          const existingGroup = grouped.get(folder.volumeId) ?? {
            rootPath: groupRoot,
            volumeId: vol ? vol.id : undefined,
            creators: []
          };
          existingGroup.creators.push({ creatorId: folder.creatorId, folderName: folder.folderName });
          grouped.set(folder.volumeId, existingGroup);
        }
        for (const group of grouped.values()) {
          const partial = await catalogService.reconcileLocalCreators({
            rootPath: group.rootPath,
            volumeId: group.volumeId,
            creators: group.creators
          });
          local = local ? this.mergeLocalReconciliationResults(local, partial) : partial;
        }
      }
    }
    const download=new ArchiveDownloadTaskService(this.database);
    const targetRoot=this.getSetting(ARCHIVE_CATALOG_INBOX_ROOT_SETTING_KEY) ?? download.getLatestTargetRoot()
      ?? options.defaultInboxRoot ?? path.join(path.dirname(galleryRoot),'cos待入库');
    const plan=download.planMissing({targetRoot,creatorIds,provider:'baidu'});
    return {creatorIds,local,plan};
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

  /** Unknown/offline local state must not become an empty set. This does not gate source collection. */
  private async assertMetadataHandoffLocalState(
    galleryRoot: string,
    creatorIds: number[],
    explicitRootOverride = false
  ): Promise<void> {
    const fold = (value: string) => (process.platform === 'win32' ? value.toLocaleLowerCase() : value);
    const registeredVolumes = this.listRegisteredVolumes();
    const volumesById = new Map(registeredVolumes.map((vol) => [vol.id, vol]));
    const multiVolumeActive = !explicitRootOverride && registeredVolumes.length > 1;
    const placeholders = creatorIds.map(() => '?').join(',');
    const hasFoldersTable = tableExists(this.database, 'folders');
    const hasFolderVolumeCol = hasFoldersTable && tableHasColumn(this.database, 'folders', 'volume_id');
    const bridges = (
      hasFoldersTable
        ? this.database
            .prepare(
              `SELECT lf.creator_id, lf.volume_id, lf.root_path, lf.relative_path, lf.is_active,
                      lf.match_status, lf.match_method, lf.gallery_folder_id,
                      ${hasFolderVolumeCol ? 'gf.volume_id' : `${PRIMARY_VOLUME_ID}`} AS gallery_folder_volume_id
               FROM archive_catalog_local_creator_folders AS lf
               LEFT JOIN folders AS gf ON gf.id = lf.gallery_folder_id
               WHERE lf.creator_id IN (${placeholders})`
            )
            .all(...creatorIds)
        : this.database
            .prepare(
              `SELECT creator_id, volume_id, root_path, relative_path, is_active,
                      match_status, match_method, gallery_folder_id,
                      NULL AS gallery_folder_volume_id
               FROM archive_catalog_local_creator_folders
               WHERE creator_id IN (${placeholders})`
            )
            .all(...creatorIds)
    ) as Array<{
      creator_id: number;
      volume_id: number;
      root_path: string;
      relative_path: string;
      is_active: number;
      match_status: string | null;
      match_method: string | null;
      gallery_folder_id: number | null;
      gallery_folder_volume_id: number | null;
    }>;

    // R3-04: Only an active, matched row linked to an existing gallery folder entity on the same
    // volume proves creator-to-volume ownership; transitional manual-admission rows
    // (gallery_folder_id IS NULL), unlinked rows, or unverified rows never allow skipping
    // offline/disabled sibling volumes.
    const isVerifiedCreatorEntityBridge = (bridge: (typeof bridges)[number]): boolean =>
      bridge.is_active === 1
      && bridge.match_status === 'matched'
      && bridge.match_method !== 'manual-unlinked'
      && !(bridge.match_method === 'manual-admission' && bridge.gallery_folder_id === null)
      && bridge.gallery_folder_id !== null
      && bridge.gallery_folder_volume_id === bridge.volume_id;

    const rootsToCheck: Array<{ rootPath: string; volume?: RegisteredStorageVolumeRow; allowUnrelatedOffline?: boolean }> = [];
    if (multiVolumeActive) {
      if (bridges.some((bridge) => !bridge.is_active || !volumesById.has(bridge.volume_id))) {
        throw new Error('选中博主存在失效或其他图库根的目录关系，本地状态待确认；已保留来源，尚未计算缺失作品。');
      }
      const verifiedBridgedCreatorIds = new Set(
        bridges.filter(isVerifiedCreatorEntityBridge).map((bridge) => bridge.creator_id)
      );
      const allSelectedCreatorsBridged = creatorIds.every((id) => verifiedBridgedCreatorIds.has(id));
      const checkedIds = new Set<number>();
      for (const bridge of bridges) {
        const vol = volumesById.get(bridge.volume_id);
        if (!vol) continue;
        // R3-01: Disabled volumes are frozen read-only; never scan/reconcile/plan for a bridged creator on a disabled volume.
        this.assertVolumeEnabledForCatalogPipeline(vol);
        if (checkedIds.has(vol.id)) continue;
        checkedIds.add(vol.id);
        // Bridged volumes of selected creators are ALWAYS required online & identity-verified.
        rootsToCheck.push({ rootPath: this.resolveVolumeRoot(vol), volume: vol, allowUnrelatedOffline: false });
      }
      if (!allSelectedCreatorsBridged) {
        // An unbridged or only transitionally-admitted creator could still have unverified local works
        // on a disabled volume; fail closed instead of treating an uninspected disabled volume as zero.
        const disabledVol = registeredVolumes.find((vol) => vol.is_enabled === 0);
        if (disabledVol) {
          this.assertVolumeEnabledForCatalogPipeline(
            disabledVol,
            `存储卷“${disabledVol.display_name}”已停用（暂停同步与写入），未完成本地实体桥接的博主不能按零作品计算缺失；已保留来源。`
          );
        }
      }
      for (const vol of registeredVolumes) {
        if (vol.is_enabled === 1 && !checkedIds.has(vol.id)) {
          checkedIds.add(vol.id);
          // R2-08 / R3-04: When every selected creator already has an active verified entity bridge on an
          // online volume, an unrelated offline cold disk (missing_root / offline_preserved) must not block
          // scoped metadata handoff. When any selected creator lacks a verified entity bridge, all enabled
          // volumes remain required so unknown offline state is never treated as zero local works.
          rootsToCheck.push({
            rootPath: this.resolveVolumeRoot(vol),
            volume: vol,
            allowUnrelatedOffline: allSelectedCreatorsBridged
          });
        }
      }
    } else {
      const matchedVol = resolveVolumeIdByRootPath(this.database, galleryRoot);
      const vol = matchedVol.matched ? volumesById.get(matchedVol.volumeId) : undefined;
      this.assertVolumeEnabledForCatalogPipeline(vol);
      rootsToCheck.push({ rootPath: galleryRoot, volume: vol, allowUnrelatedOffline: false });
    }

    const names = this.database.prepare(`SELECT id AS creator_id, canonical_name AS name FROM archive_catalog_creators
      WHERE id IN (${placeholders}) UNION SELECT creator_id, alias AS name FROM archive_catalog_creator_aliases
      WHERE creator_id IN (${placeholders})`).all(...creatorIds, ...creatorIds) as Array<{creator_id:number;name:string}>;

    for (const target of rootsToCheck) {
      const shouldVerifyIdentity = target.volume !== undefined
        || fold(path.resolve(target.rootPath)) === fold(path.resolve(appConfig.galleryRoot));
      if (shouldVerifyIdentity) {
        const preflight = libraryIdentityService.preflight({
          galleryRoot: target.rootPath,
          database: this.database,
          ...(target.volume
            ? {
                volumeId: target.volume.id,
                volumeUuid: target.volume.volume_uuid,
                isPrimary: target.volume.is_primary === 1,
                storedVolumeMeta: parseStoredVolumeMeta(target.volume.identity_meta_json)
              }
            : {})
        });
        if (preflight.blocking) {
          if (target.allowUnrelatedOffline && preflight.state === 'missing_root') {
            continue;
          }
          throw new Error(
            `图库根目录身份校验未通过（${preflight.reasonCode ?? preflight.state}），已保留来源；尚未计算缺失作品。`
          );
        }
      }
      const entries = await (async () => {
        try {
          const root = await fs.lstat(target.rootPath);
          if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('不是安全的直接目录');
          return await fs.readdir(target.rootPath, { withFileTypes: true });
        } catch (cause) {
          const code = (cause as NodeJS.ErrnoException).code;
          if (target.allowUnrelatedOffline && code === 'ENOENT') {
            return null;
          }
          throw new Error(`图库根目录不可用或无法读取${code ? `（${code}）` : ''}，已保留来源；尚未计算缺失作品。`, {cause});
        }
      })();
      if (entries === null) {
        continue;
      }
      if (!multiVolumeActive && bridges.some(bridge => !bridge.is_active || path.resolve(bridge.root_path).toLocaleLowerCase() !== galleryRoot.toLocaleLowerCase())) {
        throw new Error('选中博主存在失效或其他图库根的目录关系，本地状态待确认；已保留来源，尚未计算缺失作品。');
      }
      for (const entry of entries) {
        const matches = names.filter(row => row.name.localeCompare(entry.name, undefined, {sensitivity:'accent'}) === 0);
        if (!matches.length || matches.every(match => bridges.some(bridge => bridge.creator_id === match.creator_id
          && (!multiVolumeActive || !target.volume || bridge.volume_id === target.volume.id)
          && bridge.relative_path.localeCompare(entry.name, undefined, {sensitivity:'accent'}) === 0))) continue;
        // An unindexed empty directory is genuinely zero works; populated or unsafe paths need an existing identity bridge.
        if (!entry.isDirectory() || entry.isSymbolicLink() || (await fs.readdir(path.join(target.rootPath, entry.name))).length) {
          throw new Error(`目录“${entry.name}”尚未确认本地归属或内容，不能按零作品计算缺失；已保留来源。`);
        }
      }
    }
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
    const downloadService = new ArchiveDownloadTaskService(this.database);
    const metadataService = new ArchiveMetadataTaskService(this.database);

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

    const configuredInboxRoot = this.getSetting(ARCHIVE_CATALOG_INBOX_ROOT_SETTING_KEY);
    const targetRoot = configuredInboxRoot
      ?? downloadService.getLatestTargetRoot()
      ?? options.defaultInboxRoot
      ?? path.join(path.dirname(galleryRoot), 'cos待入库');

    options.onProgress?.('正在根据平台作品与本地收录差集生成缺失任务……');
    const plan = downloadService.planMissing({ targetRoot, provider: 'baidu' });
    options.onProgress?.('正在生成本地博主元数据采集任务……');
    const metadata = metadataService.planLocalOnly({ source: 'costuan' });
    const refreshedAt = new Date().toISOString();
    this.setSettings([
      { key: ARCHIVE_CATALOG_INBOX_ROOT_SETTING_KEY, value: plan.targetRoot },
      { key: ARCHIVE_CATALOG_LAST_REFRESH_AT_SETTING_KEY, value: refreshedAt }
    ]);

    return {
      refreshedAt,
      local,
      report: report.summary,
      reportPath,
      plan,
      tasks: downloadService.list({ limit: 1 }).summary,
      metadata
    };
  }

  async refreshAfterCreatorGalleryScan(
    options: ArchiveCatalogCreatorPipelineOptions
  ): Promise<ArchiveCatalogCreatorPipelineResult> {
    if (!Number.isSafeInteger(options.creatorId) || options.creatorId <= 0) {
      throw new Error('博主定向刷新需要有效的 creatorId。');
    }
    const creatorFolderName = options.creatorFolderName.trim();
    if (!creatorFolderName) throw new Error('博主定向刷新需要 creatorFolderName。');
    if (options.reviewDownloadTaskId !== undefined
      && (!Number.isSafeInteger(options.reviewDownloadTaskId) || options.reviewDownloadTaskId <= 0 || !options.workFolderName?.trim())) {
      throw new Error('审核恢复需要精确下载任务 ID 和作品目录范围。');
    }

    const galleryRoot = path.resolve(options.galleryRoot);
    const fold = (value: string) => (process.platform === 'win32' ? value.toLocaleLowerCase() : value);
    const matchedVol = resolveVolumeIdByRootPath(this.database, galleryRoot);
    const volumeRow = matchedVol.matched
      ? this.listRegisteredVolumes().find((row) => row.id === matchedVol.volumeId)
      : undefined;
    this.assertVolumeEnabledForCatalogPipeline(volumeRow);
    if (volumeRow !== undefined || fold(galleryRoot) === fold(path.resolve(appConfig.galleryRoot))) {
      const preflight = libraryIdentityService.preflight({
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
      if (preflight.blocking) {
        throw new CatalogReconcileSafetyError(
          `博主定向账本刷新前图库根身份校验失败（${preflight.reasonCode ?? preflight.state}），已中止账本写入与缺失任务规划。`
        );
      }
    }
    const catalogService = new ArchiveCatalogService(this.database);
    const downloadService = new ArchiveDownloadTaskService(this.database);
    options.onProgress?.(`正在只读核对博主账本：${creatorFolderName}……`);
    const local = await catalogService.reconcileLocalCreators({
      rootPath: galleryRoot,
      volumeId: volumeRow?.id,
      creators: [{ creatorId: options.creatorId, folderName: creatorFolderName }],
      workFolderName: options.workFolderName,
      ...(options.exactWorkTarget ? { exactWorkTarget: options.exactWorkTarget } : {}),
      onProgress: options.onProgress
    });
    const configuredInboxRoot = this.getSetting(ARCHIVE_CATALOG_INBOX_ROOT_SETTING_KEY);
    const targetRoot = configuredInboxRoot
      ?? downloadService.getLatestTargetRoot()
      ?? options.defaultInboxRoot
      ?? path.join(path.dirname(galleryRoot), 'cos待入库');
    options.onProgress?.(options.reviewDownloadTaskId === undefined
      ? `正在更新博主缺失任务：${creatorFolderName}……`
      : `正在核对审核恢复的原下载任务：${creatorFolderName}……`);
    const plan: ArchiveDownloadPlanResult = options.reviewDownloadTaskId === undefined ? downloadService.planMissing({
      targetRoot,
      provider: 'baidu',
      creatorIds: [options.creatorId]
    }) : {
      created: 0, existing: 0, removedOutOfScope: 0,
      reconciledLocal: downloadService.reconcileReviewedLocalTask(options.reviewDownloadTaskId, options.creatorId),
      skippedWithoutOrder: 0, skippedWithoutDelivery: 0, targetRoot
    };

    return {
      refreshedAt: new Date().toISOString(),
      creatorId: options.creatorId,
      creatorFolderName,
      local,
      plan,
      tasks: downloadService.list({ limit: 1 }).summary
    };
  }
}
