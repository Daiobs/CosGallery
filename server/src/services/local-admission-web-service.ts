import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { appConfig } from '../config/env.js';
import { UPSTREAM_UNPACK_SETTINGS_SETTING_KEY } from '../constants/app-setting-keys.js';
import { databaseManager } from '../db/database.js';
import { LocalFolderAdmissionService, admissionPlanSchema, type AdmissionPlan, type AdmissionUpstreamOrigin } from './local-folder-admission-service.js';
import { localIngestSettingsService } from './local-ingest-settings-service.js';
import {
  assertPathInsideCanonicalLocalIngestRoot,
  assertPathInsideLocalIngestRoot,
  canonicalizeLocalIngestPath,
  isSameOrNestedPath
} from '../utils/local-ingest-paths.js';
import { LOCAL_ADMISSION_LOCK_KEY, runAdmissionCollectionExclusive } from './local-admission-lock.js';
import {
  baselineAdvertisementRuleMatcher,
  normalizeAdvertisementFilename,
  isRiskyGenericImageFilename,
  type AdvertisementRuleMatcher
} from '../utils/local-advertisements.js';
import {
  LocalAdvertisementRulesService,
  loadAdvertisementRulesSnapshot
} from './local-advertisement-rules-service.js';
import {
  buildAdmissionPreviewSamples,
  buildWaitingPreviewImageUrl,
  renderWaitingPreviewImage,
  WaitingPreviewImageError,
  type AdmissionPreviewSamples
} from './local-admission-preview-image-service.js';
import { analyzeAdmissionStructure, type AdmissionStructureSummary } from '../utils/admission-structure.js';
import { imageDerivativeVersion } from '../utils/derivative-version.js';
import { parseWorkTitle, createWorkTitleParser } from '../utils/work-title.js';
import { chunkArray, SQLITE_IN_CHUNK_SIZE } from '../db/sql-chunk-utils.js';
import { recycleEmptyAdmissionParent, type AdmissionParentCleanupResult } from './local-admission-parent-cleanup.js';
import {
  CONFIRMED_PLAN_REF_JSON,
  laterAdmissionCompletions,
  admissionItemIdentity,
  assertNoLaterAdmissionCompletion,
  isConfirmedPlanRef,
  resolveBatchConfirmedPlanJson,
  type CurrentAdmissionDisposition
} from './local-admission-later-completion.js';
import { LocalAdmissionTitleCandidates, assignPeerClusterIds, type AdmissionMatchEvidence, type AdmissionPeerCandidate } from './local-admission-title-candidates.js';
import { assertNewAdmissionOwnership, ownershipErrorPlan, ownershipErrorText, AdmissionPlanVolumeMismatchError } from './local-admission-plan-ownership.js';
import { decodeAdmissionIssue, admissionErrorDetail, admissionErrorMessage } from './local-admission-execution-issue.js';
import { assertStoragePersistentWritable } from '../db/database-open-guard.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import {
  deriveCleanupView,
  findProtectedPendingAdmissionUnpackJobs,
  type UpstreamUnpackCleanupStatus
} from './upstream/safe-archive-unpacker.js';
import {
  hasSecondaryVolumeData,
  PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER,
  PRIMARY_VOLUME_ID
} from '../db/storage-volume-bootstrap.js';
import { storageService } from './storage-service.js';
import { shutdownCoordinator } from './shutdown-coordinator.js';
import { maintenanceOperationLock } from './maintenance-operation-lock.js';
import { buildAppStorageTopologySnapshot, validateStorageTopology } from './storage-topology-validator.js';
import { volumeRegistryService, type VolumeRegistrySnapshot } from './volume-registry-service.js';
import { assertVolumeWritable } from './volume-resolver.js';
import {
  evaluateStagingCapability,
  evaluateStagingCapabilityAsync,
  SECONDARY_VOLUME_WEB_INGEST_DISABLED_HINT
} from './volume-management-service.js';
import { buildSimulatedTopologyV2 } from './volume-rebind-core.js';
import { sanitizeHostPathsInMessage } from '../utils/path-sanitization.js';
import {
  batchReadUpstreamUnpackProvenance,
  computeWaitingManifestSummaryFromEntries,
  computeWaitingRootKey,
  isDefiniteNotFoundErrno,
  normalizeWaitingDirLookupKey,
  readUpstreamUnpackProvenance,
  verifyWaitingProvenanceRecord
} from './upstream/safe-archive-unpacker.js';
import {
  formatOwnerTokenWithIdentity,
  getCurrentProcessIdentity,
  isLockOwnerAlive,
  parseOwnerTokenIdentity,
  readReviewSessionOwnerIdentity,
  type LockOwnerDescriptor
} from '../utils/process-identity.js';

const activeAdmissionTasks = new Set<Promise<void>>();

const ROOT_KEY = 'local-admission.waiting-root.v1';
const reservedDirectory = (name:string) => /^\.local-(?:admission|review)-/i.test(name);
const leaf = z.string().min(1).max(255).refine(v => !/[\\/:\x00]/u.test(v) && !['.','..'].includes(v), '只能选择允许等待区中的直接子目录')
  .refine(v => !reservedDirectory(v), '系统附件或审核隔离目录不能作为作品接纳');
const positive = z.number().int().positive();
export const webPreviewSchema = z.object({ creatorId:positive, parent:leaf, directories:z.array(leaf).min(1).max(500),
  sourceEvidenceId:positive.optional(), acceptExistingVersion:z.boolean().optional(), targetVolumeId:positive.optional() }).strict();
const actionSchema = z.object({ key:z.string().min(1), action:z.enum(['new','existing','same-as','skip','defer']),
  workId:positive.optional(), sameAsKey:z.string().optional(), primary:z.boolean().default(false), displayTitle:z.string().trim().min(1).max(1000).optional(),
  approvedAds:z.array(z.string().min(1)).max(2000).default([]), acceptSourceIds:z.array(positive).max(500).default([]), reason:z.string().trim().max(2000).optional() }).strict();
export const webExecuteSchema = z.object({ requestKey:z.string().min(1).max(150), confirmed:z.literal(true), acceptExistingVersion:z.boolean(),
  adsConfirmed:z.literal(true).optional(), advertisementDisposition:z.literal('recycle_bin').optional(), actions:z.array(actionSchema).min(1).max(500) }).strict();
export const webResumeSchema = z.object({requestKey:z.string().min(1).max(150),confirmed:z.literal(true)}).strict();
export const collectionPreviewSchema=z.object({scopes:z.array(webPreviewSchema).min(1).max(100)}).strict();
export const collectionRepreviewSchema=collectionPreviewSchema.partial().extend({refreshDirectories:z.boolean().optional()})
  .refine(value=>!(value.scopes&&value.refreshDirectories),'调整范围和重新读取目录不能同时指定');
export const collectionExecuteSchema=z.object({requestKey:z.string().min(1).max(150),confirmed:z.literal(true),
  batches:z.array(webExecuteSchema.omit({requestKey:true,confirmed:true}).extend({batchId:z.string().uuid()})).min(1).max(100)}).strict();
type Preview = Awaited<ReturnType<LocalFolderAdmissionService['preview']>>;
type PreviewItem = Preview['items'][number];
type Source = {sourceWorkId:number;title:string;sourceOrder:number|null;mediaSummary:string|null;taskIds:number[]};
export type AdmissionDirectoryGalleryStatus = 'new' | 'in_gallery_disk' | 'title_exact' | 'title_similar';
export type AdmissionWorkspaceGallerySummary = {
  totalSubdirs: number;
  likelyNewCount: number;
  existingDirCount: number;
  titleMatchCount: number;
};
export type AdmissionWorkChoice = {workId:number;title:string;catalogNo:string|null;images:number;videos:number;bytes?:number|null;
  thumbnailUrl:string|null;primaryLocalWorkId:number|null;localState:string;originalDirectories:string[];sources:Source[];matchEvidence?:AdmissionMatchEvidence};
type Batch = {id:string;creator_id:number;input_root:string;source_evidence_id:number|null;state:string;created_at:string;updated_at:string;
  error:string|null;context_json:string;confirmed_json:string|null;owner_pid:number|null;owner_token:string|null};
type DirectoryRefresh = {added:{creatorId:number;parent:string;name:string}[];removed:{creatorId:number;parent:string;name:string}[];warnings:string[]};
type Context = {galleryRoot:string;creatorDirectory:string;parent:string;waitingRoot:string;targetVolumeId?:number;targetVolumeUuid?:string;workFacts:Record<string,string>;sourceFacts:Record<string,string>;previousCollectionId?:string;remainingFromCollectionId?:string;remainingSourceSignature?:string;parentCleanup?:AdmissionParentCleanupResult;
  knownSiblingDirectories?:string[];directoryRefresh?:DirectoryRefresh};
type NextAction = {nextAction:'review_files'|'resume_plan'|'prepare_preview'|'none';nextActionReason:string};
type Summary = {key:string;sourceRelativePath:string;targetPath:string;displayTitle:string;group:'A'|'B'|'C'|'D';
  summary:{images:number;videos:number;other:number;bytes:number;netImages?:number;adImages?:number;adOther?:number;netBytes?:number};candidates:AdmissionWorkChoice[];conflicts:string[];
  ads:{relativePath:string;size:number;automatic?:boolean}[];advertisementRulesVersion?:number;advertisementRulesSignature?:string;suggestedAction?:z.input<typeof actionSchema>;
  scopeReviewRequired?:boolean;
  reviewIssues?:('title_exact'|'title_similar'|'multiple_candidates'|'existing_path'|'target_conflict'|'structure'|'read_error'|'batch_candidate')[];candidatesTruncated?:boolean;
  peerCandidates?:AdmissionPeerCandidate[];peerCandidatesTruncated?:boolean;peerClusterId?:string;mediaManifestSignature?:string|null;
  structureWarnings?:string[];structureSummary?:AdmissionStructureSummary;needsBoundaryReview?:boolean;previewSamples?:AdmissionPreviewSamples;reviewFingerprint?:string;
  upstreamOrigin?:AdmissionUpstreamOrigin;upstreamOriginNotice?:string};
export interface SuspectedAdvertisementCandidate {
  filename: string;
  normalizedFilename: string;
  fileSize: number;
  directoryCount: number;
  fileCount: number;
  isRiskyGenericName: boolean;
  existingDisabledRuleId: number | null;
  sample: {
    batchId: string;
    itemKey: string;
    sourceRelativePath: string;
    relativePath: string;
    previewUrl: string;
  };
}
type PreparedPreview={id:string;scope:z.infer<typeof webPreviewSchema>;inputRoot:string;context:Context;items:{summary:Summary;preview:PreviewItem|null}[];titleCandidates:LocalAdmissionTitleCandidates};
type PreparedExecution={batch:Batch;request:z.infer<typeof webExecuteSchema>;plan:AdmissionPlan|null;saved:Record<string,unknown>[];adMatcher:AdvertisementRuleMatcher;strippedOriginNotices:Map<string,string>};
type Collection={id:string;state:string;created_at:string;updated_at:string;confirmed_json:string|null;error:string|null;owner_pid:number|null;owner_token:string|null};
const advertisementRulesVersion=6;
const legacyScopeReviewReason='旧预览未记录父目录完整范围，请核对新发现目录是否属于本批作品';
function advertisementCandidates(
  manifest:PreviewItem['manifest'],
  adMatcher:AdvertisementRuleMatcher=baselineAdvertisementRuleMatcher
):Summary['ads'] {
  return manifest
    .filter(entry=>adMatcher.isActiveAdvertisementCandidate(entry))
    .map(e=>({
      relativePath:e.relativePath,
      size:e.size,
      ...(e.kind==='image'&&adMatcher.isActiveAdvertisementImage(e.relativePath,e.size)?{automatic:true}:{})
    }));
}
function computeMediaManifestSignature(
  manifest: PreviewItem['manifest'],
  adMatcher: AdvertisementRuleMatcher = baselineAdvertisementRuleMatcher
): string | null {
  const entries = manifest
    .filter((entry) => (entry.kind === 'image' || entry.kind === 'video') && !adMatcher.isActiveAdvertisementCandidate(entry))
    .map((entry) => {
      const normalizedRel = entry.relativePath.replaceAll('\\', '/');
      const base = path.posix.basename(normalizedRel).normalize('NFKC').toLowerCase();
      return `${entry.kind}:${base}:${entry.size}`;
    })
    .sort();
  if (entries.length === 0) return null;
  return createHash('sha256').update(entries.join('\n')).digest('hex');
}
function recomputeDraftSummaryWithAdRules(
  summary:Summary,
  manifest:PreviewItem['manifest'],
  adMatcher:AdvertisementRuleMatcher
):void {
  const ads=advertisementCandidates(manifest,adMatcher);
  const structure=analyzeAdmissionStructure(manifest,adMatcher);
  summary.ads=ads;
  if(summary.suggestedAction?.approvedAds?.length){
    const activeAdPaths=new Set(ads.map(ad=>ad.relativePath));
    summary.suggestedAction={
      ...summary.suggestedAction,
      approvedAds:summary.suggestedAction.approvedAds.filter(relPath=>activeAdPaths.has(relPath))
    };
  }
  summary.advertisementRulesVersion=advertisementRulesVersion;
  summary.advertisementRulesSignature=adMatcher.signature;
  summary.mediaManifestSignature=computeMediaManifestSignature(manifest,adMatcher);
  summary.structureSummary=structure.structureSummary;
  summary.summary={
    ...summary.summary,
    netImages:structure.netImages,
    adImages:structure.adImages,
    adOther:structure.adOther,
    netBytes:structure.netBytes
  };
  const issues=new Set(summary.reviewIssues??[]);
  if(structure.warnings.length){
    summary.structureWarnings=structure.warnings;
    summary.needsBoundaryReview=true;
    issues.add('structure');
  }else{
    delete summary.structureWarnings;
    delete summary.needsBoundaryReview;
    issues.delete('structure');
  }
  summary.reviewIssues=[...issues];
  const hasConflict=summary.conflicts.length>0||issues.has('target_conflict')||issues.has('read_error');
  const hasMulti=summary.candidates.length>1||Boolean(summary.candidatesTruncated)||issues.has('multiple_candidates');
  const hasExistingPath=issues.has('existing_path');
  const hasBatchPeer=Boolean(summary.peerCandidates?.length||summary.peerCandidatesTruncated||issues.has('batch_candidate'));
  let nextGroup:Summary['group']=structure.warnings.length||hasConflict||hasMulti
    ?'D'
    :hasExistingPath
      ?'C'
      :summary.candidates.length===1
        ?(summary.candidates[0]?.matchEvidence?.level==='exact'?'B':'C')
        :'A';
  if(hasBatchPeer&&nextGroup!=='D')nextGroup='C';
  summary.group=nextGroup;
}
function dirLookupKey(name:string):string {
  return process.platform==='win32'?name.toLocaleLowerCase():name;
}
function withDerivedAdSummary(summary:Summary['summary'],ads:Summary['ads'],force=false):Summary['summary'] {
  if(!force&&summary.netImages!==undefined&&summary.adImages!==undefined)return summary;
  const adImages=ads.filter(ad=>ad.automatic===true).length;
  const adOther=Math.max(0,ads.length-adImages);
  const adBytes=ads.reduce((total,ad)=>total+(Number.isFinite(ad.size)?Math.max(0,ad.size):0),0);
  return {
    ...summary,
    netImages:Math.max(0,summary.images-adImages),
    adImages,
    adOther,
    netBytes:Math.max(0,summary.bytes-adBytes)
  };
}
const now = () => new Date().toISOString();
const hash = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const same = (a:string,b:string) => process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
const message = (e:unknown) => e instanceof Error ? e.message : String(e);
export interface AdmissionUnpackedReadyGroup {
  creatorId: number;
  creatorName: string;
  parent: string;
  directories: string[];
  sources: string[];
  crossVolumeBlocked?: boolean;
  owningVolumeId?: number | null;
  owningVolumeName?: string | null;
}

export interface AdmissionUnpackedReadySummary {
  targetVolumeId: number;
  onOtherVolume: boolean;
  pendingJobCount: number;
  creatorCount: number;
  dirCount: number;
  staleJobCount: number;
  staleJobIds?: number[];
  unverifiedJobCount?: number;
  groups: AdmissionUnpackedReadyGroup[];
}

export class AdmissionWebError extends Error { constructor(text:string,readonly status=409){super(text);} }
function confirmationOwnershipError(error:unknown):unknown {
  const planId=ownershipErrorPlan(message(error));
  return planId?new AdmissionWebError(`${ownershipErrorText(message(error))} 所属批次：${planId}。`):error;
}
function ownerAlive(pid: number | null | undefined, ownerToken?: string | null, updatedAt?: string | null) {
  if (!pid) return false;
  const embedded = parseOwnerTokenIdentity(ownerToken);
  return isLockOwnerAlive({
    pid,
    processStartTimeMs: embedded.processStartTimeMs,
    hostname: embedded.hostname,
    heartbeatAt: updatedAt
  });
}
const STEP1_DIR_VALIDATION_CONCURRENCY = 8;
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  const runWorker = async () => {
    for (;;) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

async function strictDirectory(value:string) {
  if (!path.isAbsolute(value)) throw new AdmissionWebError('等待区必须是绝对路径',400);
  // Reject linked ancestors as well as a linked final component; do not treat a junction as permission.
  let cursor=path.resolve(value);
  for (;;) { const stat=await fs.lstat(cursor).catch(error=>{
      if((error as NodeJS.ErrnoException).code==='ENOENT')throw new AdmissionWebError('所需目录已不存在，请核对当前目录范围；已保存的执行记录保持。');
      throw error;
    }); if(!stat.isDirectory()||stat.isSymbolicLink()) throw new AdmissionWebError('目录链接或重解析点不能作为导入路径');
    const parent=path.dirname(cursor); if(parent===cursor)break; cursor=parent; }
  return path.resolve(value);
}

/** HTTP orchestration around the existing admission engine, not a second execution ledger. */
export class LocalAdmissionWebService {
  private readonly tasks = new Map<string,Promise<void>>();
  constructor(private readonly db:DatabaseSync=databaseManager.connection,private readonly galleryRoot=appConfig.galleryRoot,
    private readonly admission=new LocalFolderAdmissionService(db,galleryRoot)) {}
  private storedPrimaryWaitingRoot(): string {
    return String(
      this.db.prepare('SELECT value FROM app_settings WHERE key=?').get(ROOT_KEY)?.value
        ?? path.join(path.dirname(this.galleryRoot), 'cos等待入库')
    );
  }

  private volumeSummaries(existingSnapshot?: VolumeRegistrySnapshot) {
    if (!tableExists(this.db, 'storage_volumes')) {
      return {
        defaultIngestVolumeId: PRIMARY_VOLUME_ID,
        snapshot: null as VolumeRegistrySnapshot | null,
        volumes: [] as Array<{
          id: number; displayName: string; isPrimary: boolean; isEnabled: boolean; isWritable: boolean;
          isDefaultIngestTarget: boolean; accessMode: 'read_write' | 'read_only_archive'; state: string;
          online: boolean; writable: boolean; localAdmissionReady: boolean; stage3ArchiveReady: boolean;
          stagingConfigured: boolean; canDirectWebIngest: boolean;
          webIngestDisabledReason: string | null; stage3DisabledReason: string | null;
          sanitizedReason: string | null;
        }>
      };
    }
    const snapshot = existingSnapshot ?? volumeRegistryService.probeSnapshot(this.db, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: true,
      readOnlyProbe: true,
      includeBackupProbe: false,
      includeIndexedCounts: false
    });
    if (!snapshot.hydrated) {
      return { defaultIngestVolumeId: PRIMARY_VOLUME_ID, snapshot, volumes: [] };
    }
    const defaultVol = snapshot.volumes.find((entry) => entry.volume.is_default_ingest_target === 1);
    const volumes = snapshot.volumes.map((entry) => {
      const isPrimary = entry.volume.is_primary === 1;
      const staging = evaluateStagingCapability(this.db, entry);
      return {
        id: entry.volume.id,
        displayName: entry.volume.display_name,
        isPrimary,
        isEnabled: entry.volume.is_enabled === 1,
        isWritable: entry.volume.is_writable === 1,
        isDefaultIngestTarget: entry.volume.is_default_ingest_target === 1,
        accessMode: entry.volume.access_mode,
        state: entry.state,
        online: entry.online,
        writable: entry.writable,
        localAdmissionReady: staging.localAdmissionReady,
        stage3ArchiveReady: staging.stage3ArchiveReady,
        stagingConfigured: staging.stagingConfigured,
        canDirectWebIngest: staging.canDirectWebIngest,
        webIngestDisabledReason: staging.webIngestDisabledReason,
        stage3DisabledReason: staging.stage3DisabledReason,
        sanitizedReason: entry.sanitizedReason ? sanitizeHostPathsInMessage(entry.sanitizedReason) : null
      };
    });
    return {
      defaultIngestVolumeId: defaultVol?.volume.id ?? PRIMARY_VOLUME_ID,
      snapshot,
      volumes
    };
  }

  private async volumeSummariesAsync(existingSnapshot?: VolumeRegistrySnapshot) {
    if (!tableExists(this.db, 'storage_volumes')) {
      return this.volumeSummaries(existingSnapshot);
    }
    const snapshot = existingSnapshot ?? volumeRegistryService.probeSnapshot(this.db, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: true,
      readOnlyProbe: true,
      includeBackupProbe: false,
      includeIndexedCounts: false
    });
    if (!snapshot.hydrated) {
      return { defaultIngestVolumeId: PRIMARY_VOLUME_ID, snapshot, volumes: [] };
    }
    const defaultVol = snapshot.volumes.find((entry) => entry.volume.is_default_ingest_target === 1);
    const volumes = await Promise.all(
      snapshot.volumes.map(async (entry) => {
        const isPrimary = entry.volume.is_primary === 1;
        const staging = await evaluateStagingCapabilityAsync(this.db, entry);
        return {
          id: entry.volume.id,
          displayName: entry.volume.display_name,
          isPrimary,
          isEnabled: entry.volume.is_enabled === 1,
          isWritable: entry.volume.is_writable === 1,
          isDefaultIngestTarget: entry.volume.is_default_ingest_target === 1,
          accessMode: entry.volume.access_mode,
          state: entry.state,
          online: entry.online,
          writable: entry.writable,
          localAdmissionReady: staging.localAdmissionReady,
          stage3ArchiveReady: staging.stage3ArchiveReady,
          stagingConfigured: staging.stagingConfigured,
          canDirectWebIngest: staging.canDirectWebIngest,
          webIngestDisabledReason: staging.webIngestDisabledReason,
          stage3DisabledReason: staging.stage3DisabledReason,
          sanitizedReason: entry.sanitizedReason ? sanitizeHostPathsInMessage(entry.sanitizedReason) : null
        };
      })
    );
    return {
      defaultIngestVolumeId: defaultVol?.volume.id ?? PRIMARY_VOLUME_ID,
      snapshot,
      volumes
    };
  }

  private creatorOwningVolumeId(creatorId: number): number | null {
    if (!tableHasColumn(this.db, 'archive_catalog_local_creator_folders', 'volume_id')) {
      return null;
    }
    const row = this.db
      .prepare(
        `SELECT volume_id FROM archive_catalog_local_creator_folders
         WHERE creator_id = ? AND is_active = 1 AND volume_id IS NOT NULL
         ORDER BY id ASC LIMIT 1`
      )
      .get(creatorId) as { volume_id: number } | undefined;
    return row?.volume_id ?? null;
  }

  private batchCreatorOwningVolumeIds(creatorIds?: readonly number[]): Map<number, number> {
    const map = new Map<number, number>();
    if (!tableHasColumn(this.db, 'archive_catalog_local_creator_folders', 'volume_id')) {
      return map;
    }
    if (creatorIds !== undefined) {
      const unique = [...new Set(creatorIds)];
      if (unique.length === 0) return map;
      const CHUNK_SIZE = 500;
      for (let i = 0; i < unique.length; i += CHUNK_SIZE) {
        const chunk = unique.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        const rows = this.db
          .prepare(
            `SELECT creator_id, volume_id FROM archive_catalog_local_creator_folders
             WHERE creator_id IN (${placeholders}) AND is_active = 1 AND volume_id IS NOT NULL
             ORDER BY id ASC`
          )
          .all(...chunk) as Array<{ creator_id: number; volume_id: number }>;
        for (const row of rows) {
          if (!map.has(row.creator_id)) map.set(row.creator_id, row.volume_id);
        }
      }
      return map;
    }
    const rows = this.db
      .prepare(
        `SELECT creator_id, volume_id FROM archive_catalog_local_creator_folders
         WHERE is_active = 1 AND volume_id IS NOT NULL
         ORDER BY id ASC`
      )
      .all() as Array<{ creator_id: number; volume_id: number }>;
    for (const row of rows) {
      if (!map.has(row.creator_id)) map.set(row.creator_id, row.volume_id);
    }
    return map;
  }

  private resolveVolumeContext(options: {
    targetVolumeId?: number;
    creatorId?: number;
    requireWritable?: boolean;
    snapshot?: VolumeRegistrySnapshot | null;
  } = {}): {
    volumeId: number;
    volumeUuid: string | undefined;
    galleryRoot: string;
    waitingRoot: string;
  } {
    const ownedVolumeId = options.creatorId !== undefined ? this.creatorOwningVolumeId(options.creatorId) : null;
    if (ownedVolumeId !== null && options.targetVolumeId !== undefined && options.targetVolumeId !== ownedVolumeId) {
      throw new AdmissionWebError(`该博主已归属存储卷 #${ownedVolumeId}，不能向其他存储卷入库。`, 409);
    }
    if (!tableExists(this.db, 'storage_volumes')) {
      return {
        volumeId: PRIMARY_VOLUME_ID,
        volumeUuid: undefined,
        galleryRoot: this.galleryRoot,
        waitingRoot: this.storedPrimaryWaitingRoot()
      };
    }
    let chosenId: number;
    let info: ReturnType<typeof volumeRegistryService.probeVolumeById>;
    if (options.snapshot) {
      if (!options.snapshot.hydrated) {
        return {
          volumeId: PRIMARY_VOLUME_ID,
          volumeUuid: undefined,
          galleryRoot: this.galleryRoot,
          waitingRoot: this.storedPrimaryWaitingRoot()
        };
      }
      const defaultVol = options.snapshot.volumes.find((entry) => entry.volume.is_default_ingest_target === 1);
      chosenId = ownedVolumeId ?? options.targetVolumeId ?? defaultVol?.volume.id ?? PRIMARY_VOLUME_ID;
      info = options.snapshot.volumes.find((entry) => entry.volume.id === chosenId);
      if (info && info.identityState === 'unverified') {
        info = volumeRegistryService.probeVolumeById(this.db, chosenId, {
          fullIdentityPreflight: false,
          requireVerifiedIdentity: true,
          readOnlyProbe: true,
          includeBackupProbe: false,
          includeIndexedCounts: false
        });
      }
    } else {
      const volumeRows = this.db
        .prepare('SELECT id, is_default_ingest_target FROM storage_volumes')
        .all() as Array<{ id: number; is_default_ingest_target: number }>;
      if (volumeRows.length === 0) {
        return {
          volumeId: PRIMARY_VOLUME_ID,
          volumeUuid: undefined,
          galleryRoot: this.galleryRoot,
          waitingRoot: this.storedPrimaryWaitingRoot()
        };
      }
      const defaultRow = volumeRows.find((entry) => Number(entry.is_default_ingest_target) === 1);
      chosenId = ownedVolumeId ?? options.targetVolumeId ?? (defaultRow ? Number(defaultRow.id) : PRIMARY_VOLUME_ID);
      info = volumeRegistryService.probeVolumeById(this.db, chosenId, {
        fullIdentityPreflight: false,
        requireVerifiedIdentity: true,
        readOnlyProbe: true,
        includeBackupProbe: false,
        includeIndexedCounts: false
      });
    }
    if (!info) {
      throw new AdmissionWebError(`目标存储卷 #${chosenId} 不存在`, 404);
    }
    const isPlaceholder = info.volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER;
    const isLegacyIsolatedTest =
      info.volume.id === PRIMARY_VOLUME_ID
      && !hasSecondaryVolumeData(this.db)
      && (isPlaceholder || (appConfig.nodeEnv === 'test' && !same(info.volume.root_path, this.galleryRoot)));
    if (isLegacyIsolatedTest) {
      return {
        volumeId: info.volume.id,
        volumeUuid: info.volume.volume_uuid,
        galleryRoot: this.galleryRoot,
        waitingRoot: info.volume.waiting_root_path ?? this.storedPrimaryWaitingRoot()
      };
    }
    if (options.requireWritable !== false) {
      assertVolumeWritable(info);
    }
    const effectiveGalleryRoot = isPlaceholder ? this.galleryRoot : info.volume.root_path;
    const effectiveWaitingRoot =
      info.volume.is_primary === 1
        ? (info.volume.waiting_root_path ?? this.storedPrimaryWaitingRoot())
        : info.volume.waiting_root_path;
    if (!effectiveWaitingRoot) {
      throw new AdmissionWebError(SECONDARY_VOLUME_WEB_INGEST_DISABLED_HINT, 409);
    }
    return {
      volumeId: info.volume.id,
      volumeUuid: info.volume.volume_uuid,
      galleryRoot: effectiveGalleryRoot,
      waitingRoot: effectiveWaitingRoot
    };
  }

  settings(creatorId?: number) {
    const volInfo = this.volumeSummaries();
    const primaryVol = volInfo.snapshot?.volumes.find((v) => v.volume.is_primary === 1);
    const effectivePrimaryWaitingRoot = primaryVol?.volume.waiting_root_path ?? this.storedPrimaryWaitingRoot();
    const effectivePrimaryGalleryRoot =
      primaryVol && primaryVol.volume.root_path !== PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER && (appConfig.nodeEnv !== 'test' || same(primaryVol.volume.root_path, this.galleryRoot))
        ? primaryVol.volume.root_path
        : this.galleryRoot;
    let creatorPayload: {
      id: number;
      name: string;
      owningVolumeId: number | null;
      owningVolumeName: string | null;
      owningVolumeOnline: boolean | null;
      owningVolumeWritable: boolean | null;
      owningVolumeCanDirectWebIngest: boolean | null;
      owningVolumeDisabledReason: string | null;
    } | undefined;
    if (creatorId !== undefined) {
      const baseCreator = this.creator(creatorId);
      const owningVolumeId = this.creatorOwningVolumeId(creatorId);
      const owningVol = owningVolumeId !== null ? volInfo.volumes.find((v) => v.id === owningVolumeId) : undefined;
      creatorPayload = {
        id: baseCreator.id,
        name: baseCreator.name,
        owningVolumeId,
        owningVolumeName: owningVol?.displayName ?? null,
        owningVolumeOnline: owningVol?.online ?? null,
        owningVolumeWritable: owningVol?.writable ?? null,
        owningVolumeCanDirectWebIngest: owningVol?.canDirectWebIngest ?? null,
        owningVolumeDisabledReason: owningVol?.webIngestDisabledReason ?? null
      };
    }
    return {
      waitingRoot: effectivePrimaryWaitingRoot,
      galleryRoot: effectivePrimaryGalleryRoot,
      archiveInboxRoot: localIngestSettingsService.get().inboxRoot,
      defaultIngestVolumeId: volInfo.defaultIngestVolumeId,
      volumes: volInfo.volumes,
      ...(creatorPayload ? { creator: creatorPayload } : {})
    };
  }
  async saveSettings(value:string) {
    shutdownCoordinator.assertNotDraining('local admission settings update');
    assertStoragePersistentWritable(storageService, 'local admission settings update');
    return maintenanceOperationLock.runExclusive(async () => {
      shutdownCoordinator.assertNotDraining('local admission settings update');
      assertStoragePersistentWritable(storageService, 'local admission settings update');
      this.assertIdle();
      const primaryRecord = tableExists(this.db, 'storage_volumes')
        ? volumeRegistryService.getRecordById(this.db, PRIMARY_VOLUME_ID)
        : undefined;
      const effectiveGalleryRoot =
        primaryRecord
        && primaryRecord.root_path !== PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER
        && (appConfig.nodeEnv !== 'test' || same(primaryRecord.root_path, this.galleryRoot))
          ? primaryRecord.root_path
          : this.galleryRoot;
      const waitingRoot = await strictDirectory(value);
      await this.validateRoot(waitingRoot, effectiveGalleryRoot);
      // CONC-03: Also validate V2 multi-volume topology so primary waitingRoot never overlaps Vol 2+.
      if (primaryRecord && hasSecondaryVolumeData(this.db)) {
        const topo = buildSimulatedTopologyV2(
          this.db,
          new Map([[PRIMARY_VOLUME_ID, { waitingRootPath: waitingRoot }]])
        );
        const waitingIssues = topo.issues.filter((issue) => issue.roles.includes('waitingRoot'));
        if (waitingIssues.length > 0) {
          throw new AdmissionWebError(
            `已解压等待区路径与存储卷目录冲突：${waitingIssues.map((issue) => sanitizeHostPathsInMessage(issue.sanitizedMessage)).join('; ')}`,
            409
          );
        }
      }
      this.assertIdle();
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare('INSERT INTO app_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(ROOT_KEY, waitingRoot);
        // Keep storage_volumes primary row in sync when it already explicitly configured waiting_root_path
        // so PUT /local-admission/settings is never silently shadowed by storage_volumes.waiting_root_path.
        if (primaryRecord?.waiting_root_path) {
          this.db
            .prepare('UPDATE storage_volumes SET waiting_root_path = ?, updated_at = ? WHERE id = ?')
            .run(waitingRoot, new Date().toISOString(), PRIMARY_VOLUME_ID);
        }
        this.db.exec('COMMIT');
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error
        }
        throw error;
      }
      volumeRegistryService.invalidateCache(this.db, PRIMARY_VOLUME_ID);
      storageService.refreshAvailability();
      return this.settings();
    });
  }
  private creator(id:number) {const c=this.db.prepare('SELECT id,canonical_name name FROM archive_catalog_creators WHERE id=? AND is_active=1').get(id) as {id:number;name:string}|undefined;
    if(!c)throw new AdmissionWebError('规范博主不存在或已停用',404);return c;}
  private storedUnpackInboxRoot(): string | undefined {
    try {
      const row = this.db.prepare('SELECT value FROM app_settings WHERE key=?').get(UPSTREAM_UNPACK_SETTINGS_SETTING_KEY) as { value?: string } | undefined;
      if (row?.value) {
        const parsed = JSON.parse(row.value) as { unpackInboxRoot?: unknown };
        if (typeof parsed.unpackInboxRoot === 'string' && parsed.unpackInboxRoot.trim().length > 0) {
          return parsed.unpackInboxRoot.trim();
        }
      }
    } catch {
      // Ignore malformed optional unpack setting.
    }
    return undefined;
  }

  private async validateRoot(root=this.storedPrimaryWaitingRoot(), targetGalleryRoot=this.galleryRoot) {
    await strictDirectory(root);await strictDirectory(targetGalleryRoot);
    const settings=localIngestSettingsService.get();
    const unpackInboxRoot=this.storedUnpackInboxRoot();
    for(const other of [targetGalleryRoot,this.galleryRoot,settings.inboxRoot,settings.processingRoot,...(unpackInboxRoot?[unpackInboxRoot]:[])]){
      if(isSameOrNestedPath(root,other)||isSameOrNestedPath(other,root))throw new AdmissionWebError('已解压等待区必须与正式图库、压缩包等待区、原始压缩包区和处理中目录独立');
    }
    if (
      appConfig.backupRoot &&
      (isSameOrNestedPath(root, appConfig.backupRoot) || isSameOrNestedPath(appConfig.backupRoot, root))
    ) {
      throw new AdmissionWebError('已解压等待区不能与备份目录重叠', 409);
    }
    // R28-05B + Clue D: inspectDerivativeChildren: false and backupRoot: null avoid synchronous
    // derivative readdirSync and waking a sleeping BACKUP_ROOT USB drive on waiting-room browse/preview.
    const topology = validateStorageTopology(
      buildAppStorageTopologySnapshot({
        galleryRoot: targetGalleryRoot,
        inboxRoot: settings.inboxRoot,
        unpackInboxRoot,
        processingRoot: settings.processingRoot,
        waitingRoot: root,
        backupRoot: null
      }),
      { inspectDerivativeChildren: false }
    );
    const waitingIssues = topology.issues.filter((issue) => issue.roles.includes('waitingRoot'));
    if (waitingIssues.length > 0) {
      throw new AdmissionWebError(
        `已解压等待区路径与系统目录冲突：${waitingIssues.map((issue) => issue.sanitizedMessage).join('; ')}`,
        409
      );
    }
    if((await fs.stat(root,{bigint:true})).dev!==(await fs.stat(targetGalleryRoot,{bigint:true})).dev)throw new AdmissionWebError('本轮只支持同卷移动，请先准备到与目标存储卷同盘的等待区');
    return root;
  }
  private loadCreatorGalleryPreAwareness(creatorIds:readonly number[],volumeId:number,options:{includeExactTitles?:boolean}={}) {
    const existingDirKeysByCreator=new Map<number,Set<string>>();
    const liveCreatorRelativePathByCreator=new Map<number,string>();
    const exactTitleKeysByCreator=new Map<number,Set<string>>();
    const creatorNamesByCreator=new Map<number,string[]>();
    const uniqueIds=[...new Set(creatorIds.filter(id=>Number.isSafeInteger(id)&&id>0))];
    if(uniqueIds.length===0){
      return {existingDirKeysByCreator,liveCreatorRelativePathByCreator,exactTitleKeysByCreator,creatorNamesByCreator};
    }
    const cfHasVolume=tableHasColumn(this.db,'archive_catalog_local_creator_folders','volume_id');
    const foldersHasVolume=tableHasColumn(this.db,'folders','volume_id');
    const hasPreferredCol=tableHasColumn(this.db,'archive_catalog_creators','preferred_local_creator_folder_id');
    const addDirKey=(creatorId:number,rawName:string)=>{
      const leafName=rawName.replaceAll('\\','/').split('/').filter(Boolean).at(-1);
      if(!leafName)return;
      let set=existingDirKeysByCreator.get(creatorId);
      if(!set){set=new Set<string>();existingDirKeysByCreator.set(creatorId,set);}
      set.add(dirLookupKey(leafName));
    };

    for(const chunk of chunkArray(uniqueIds,SQLITE_IN_CHUNK_SIZE)){
      const placeholders=chunk.map(()=>'?').join(', ');
      const cfVolumeClause=cfHasVolume?' AND cf.volume_id = ?':'';
      const cfParams=cfHasVolume?[...chunk,volumeId]:chunk;

      // 1. Resolve creator live gallery folder relative path on target volume
      const folderSql=hasPreferredCol
        ? `SELECT cf.creator_id, cf.relative_path, CASE WHEN c.preferred_local_creator_folder_id = cf.id THEN 0 ELSE 1 END AS pref_rank
           FROM archive_catalog_local_creator_folders cf
           JOIN archive_catalog_creators c ON c.id = cf.creator_id
           WHERE cf.creator_id IN (${placeholders}) AND cf.is_active = 1${cfVolumeClause}
           ORDER BY pref_rank ASC, cf.id ASC`
        : `SELECT cf.creator_id, cf.relative_path
           FROM archive_catalog_local_creator_folders cf
           WHERE cf.creator_id IN (${placeholders}) AND cf.is_active = 1${cfVolumeClause}
           ORDER BY cf.id ASC`;
      for(const row of this.db.prepare(folderSql).all(...cfParams) as Array<{creator_id:number;relative_path:string}>){
        const cid=Number(row.creator_id);
        if(!liveCreatorRelativePathByCreator.has(cid)&&row.relative_path){
          liveCreatorRelativePathByCreator.set(cid,String(row.relative_path));
        }
      }

      // 2. Indexed active local works on target volume
      const lwRows=this.db.prepare(
        `SELECT cf.creator_id, lw.folder_name, lw.relative_path
         FROM archive_catalog_local_works lw
         JOIN archive_catalog_local_creator_folders cf ON cf.id = lw.local_creator_folder_id
         WHERE cf.creator_id IN (${placeholders}) AND cf.is_active = 1 AND lw.is_active = 1${cfVolumeClause}`
      ).all(...cfParams) as Array<{creator_id:number;folder_name:string;relative_path:string}>;
      for(const row of lwRows){
        const cid=Number(row.creator_id);
        if(row.folder_name)addDirKey(cid,String(row.folder_name));
        if(row.relative_path)addDirKey(cid,String(row.relative_path));
      }

      // 3. Indexed active gallery posts under creator folders on target volume (catches scanned-but-not-yet-reconciled works)
      const postVolClause=foldersHasVolume?' AND f.volume_id = ?':'';
      const postParams=[...chunk,...(cfHasVolume?[volumeId]:[]),...(foldersHasVolume?[volumeId]:[])];
      const postRows=this.db.prepare(
        `SELECT cf.creator_id, cf.relative_path AS creator_rel_path, p.source_path, p.post_type
         FROM archive_catalog_local_creator_folders cf
         JOIN folders f ON f.id = cf.gallery_folder_id
         JOIN posts p ON p.folder_id = f.id
         WHERE cf.creator_id IN (${placeholders}) AND cf.is_active = 1${cfVolumeClause}${postVolClause}
           AND p.is_deleted = 0 AND p.is_trashed = 0`
      ).all(...postParams) as Array<{creator_id:number;creator_rel_path:string;source_path:string;post_type:string}>;
      for(const row of postRows){
        const parts=String(row.source_path).replaceAll('\\','/').split('/').filter(Boolean);
        const creatorParts=String(row.creator_rel_path??'').replaceAll('\\','/').split('/').filter(Boolean);
        let remainder=parts;
        if(
          creatorParts.length>0
          && parts.length>=creatorParts.length
          && creatorParts.every((seg,idx)=>dirLookupKey(parts[idx]!)===dirLookupKey(seg))
        ){
          remainder=parts.slice(creatorParts.length);
        }else if(parts.length>1){
          remainder=parts.slice(1);
        }else{
          continue;
        }
        // Work folder is always the direct segment under the creator folder (for carousel or nested single media)
        if(remainder.length>1||(remainder.length===1&&row.post_type==='carousel')){
          addDirKey(Number(row.creator_id),remainder[0]!);
        }
      }

      if(options.includeExactTitles){
        const nameRows=this.db.prepare(
          `SELECT id AS creator_id, canonical_name AS name FROM archive_catalog_creators WHERE id IN (${placeholders})
           UNION ALL
           SELECT creator_id, alias AS name FROM archive_catalog_creator_aliases WHERE creator_id IN (${placeholders})`
        ).all(...chunk,...chunk) as Array<{creator_id:number;name:string}>;
        for(const row of nameRows){
          const cid=Number(row.creator_id);
          const list=creatorNamesByCreator.get(cid);
          if(list)list.push(String(row.name));
          else creatorNamesByCreator.set(cid,[String(row.name)]);
        }
        const workRows=this.db.prepare(
          `SELECT creator_id, display_title AS title FROM archive_catalog_works WHERE creator_id IN (${placeholders})
           UNION ALL
           SELECT w.creator_id, lw.folder_name AS title
           FROM archive_catalog_local_works lw
           JOIN archive_catalog_works w ON w.id = lw.work_id
           WHERE w.creator_id IN (${placeholders})`
        ).all(...chunk,...chunk) as Array<{creator_id:number;title:string}>;
        const parserByCreator=new Map<number,ReturnType<typeof createWorkTitleParser>>();
        const getParser=(cid:number)=>{
          let parser=parserByCreator.get(cid);
          if(!parser){
            parser=createWorkTitleParser(creatorNamesByCreator.get(cid)??[]);
            parserByCreator.set(cid,parser);
          }
          return parser;
        };
        for(const row of workRows){
          const cid=Number(row.creator_id);
          const parsed=getParser(cid)(String(row.title));
          if(!parsed.exactKey)continue;
          let set=exactTitleKeysByCreator.get(cid);
          if(!set){set=new Set<string>();exactTitleKeysByCreator.set(cid,set);}
          set.add(parsed.exactKey);
        }
      }
    }
    return {existingDirKeysByCreator,liveCreatorRelativePathByCreator,exactTitleKeysByCreator,creatorNamesByCreator};
  }
  async directories(creatorId:number,parent?:string,targetVolumeId?:number) {
    const baseCreator=this.creator(creatorId);
    const owningVolumeId=this.creatorOwningVolumeId(creatorId);
    const volInfo=await this.volumeSummariesAsync();
    const volSummaryById=new Map(volInfo.volumes.map(v=>[v.id,v]));
    const owningVol=owningVolumeId!==null?volSummaryById.get(owningVolumeId):undefined;
    const creator={
      ...baseCreator,
      ...(owningVolumeId!==null?{
        owningVolumeId,
        owningVolumeName:owningVol?.displayName??null,
        owningVolumeCanDirectWebIngest:owningVol?.canDirectWebIngest??null,
        owningVolumeDisabledReason:owningVol?.webIngestDisabledReason??null
      }:{})
    };
    const volCtx=this.resolveVolumeContext({creatorId,targetVolumeId,snapshot:volInfo.snapshot});
    const root=await this.validateRoot(volCtx.waitingRoot,volCtx.galleryRoot); if(parent)leaf.parse(parent);
    const current=parent?path.join(root,parent):root;
    const canonicalCurrent=parent
      ? (await strictDirectory(current),(await assertPathInsideLocalIngestRoot(root,current,{allowRoot:false,directChild:true})).candidate)
      : await canonicalizeLocalIngestPath(current);
    // R28-05B: O(C + A) normalized lookup map instead of O(D * (C + A)) repeated filter+normalize.
    const normalize=(name:string)=>name.normalize('NFKC').replace(/\s+/g,'').toLocaleLowerCase();
    const creatorIdsByNormalizedName=new Map<string,number[]>();
    const aliases=this.db.prepare(`SELECT id creatorId,canonical_name name FROM archive_catalog_creators WHERE is_active=1 UNION ALL
      SELECT c.id,a.alias FROM archive_catalog_creator_aliases a JOIN archive_catalog_creators c ON c.id=a.creator_id WHERE c.is_active=1`).all() as {creatorId:number;name:string}[];
    for(const row of aliases){
      const key=normalize(row.name);
      const list=creatorIdsByNormalizedName.get(key);
      if(list){if(!list.includes(row.creatorId))list.push(row.creatorId);}
      else creatorIdsByNormalizedName.set(key,[row.creatorId]);
    }
    // A1: Zero-recursion gallery pre-awareness when browsing work subdirectories under a creator parent.
    let indexedDirKeys=new Set<string>();
    const liveDiskDirKeys=new Set<string>();
    let titleCandidates:LocalAdmissionTitleCandidates|null=null;
    let liveCreatorDirToRead:string|null=null;
    if(parent){
      const preAwareness=this.loadCreatorGalleryPreAwareness([creatorId],volCtx.volumeId);
      indexedDirKeys=preAwareness.existingDirKeysByCreator.get(creatorId)??new Set<string>();
      const liveRel=preAwareness.liveCreatorRelativePathByCreator.get(creatorId)??baseCreator.name;
      const liveCreatorDir=path.resolve(volCtx.galleryRoot,liveRel);
      if(isSameOrNestedPath(volCtx.galleryRoot,liveCreatorDir)&&!same(volCtx.galleryRoot,liveCreatorDir)){
        liveCreatorDirToRead=liveCreatorDir;
      }
      titleCandidates=new LocalAdmissionTitleCandidates(this.db,creatorId);
    }
    const [rawCurrentEntries, liveEntries] = await Promise.all([
      fs.readdir(current,{withFileTypes:true}),
      liveCreatorDirToRead
        ? fs.readdir(liveCreatorDirToRead,{withFileTypes:true}).catch(()=>null)
        : Promise.resolve(null)
    ]);
    if(liveEntries){
      for(const liveEntry of liveEntries){
        if((liveEntry.isDirectory()||liveEntry.isSymbolicLink())&&!reservedDirectory(liveEntry.name)){
          liveDiskDirKeys.add(dirLookupKey(liveEntry.name));
        }
      }
    }
    const candidateEntries=rawCurrentEntries
      .filter(entry=>(entry.isDirectory()||entry.isSymbolicLink())&&!reservedDirectory(entry.name))
      .sort((a,b)=>a.name.localeCompare(b.name,'zh-Hans-CN'));
    const validatedEntries=await mapWithConcurrency(
      candidateEntries,
      STEP1_DIR_VALIDATION_CONCURRENCY,
      async(entry)=>{
        let reason:string|undefined;
        try {
          const childPath=path.join(current,entry.name);
          const childStat=await fs.lstat(childPath);
          if(!childStat.isDirectory()||childStat.isSymbolicLink())throw new AdmissionWebError('目录链接或重解析点不能作为导入路径');
          await assertPathInsideCanonicalLocalIngestRoot(canonicalCurrent,childPath,{directChild:true});
        }catch(e){reason=message(e);}
        return {entry,reason};
      }
    );
    const items=[];
    let selectableCount=0,newCount=0,inGalleryCount=0,titleExactCount=0,titleSimilarCount=0;
    for(const {entry,reason} of validatedEntries){
      const matchedCreatorIds=creatorIdsByNormalizedName.get(normalize(entry.name))??[];
      const selectable=!reason;
      let galleryStatus:AdmissionDirectoryGalleryStatus|undefined;
      let galleryHint:string|undefined;
      if(parent&&selectable){
        selectableCount++;
        const lookup=dirLookupKey(entry.name);
        if(liveDiskDirKeys.has(lookup)||indexedDirKeys.has(lookup)){
          galleryStatus='in_gallery_disk';
          galleryHint='正式图库已有同名目录';
          inGalleryCount++;
        }else if(titleCandidates){
          const found=titleCandidates.find(entry.name);
          let hasExact=false,hasSimilar=false;
          for(const ev of found.values()){
            if(ev.level==='exact')hasExact=true;
            else if(ev.level==='similar')hasSimilar=true;
          }
          if(hasExact){
            galleryStatus='title_exact';
            galleryHint='命中已有作品标题（待核对）';
            titleExactCount++;
          }else if(hasSimilar){
            galleryStatus='title_similar';
            galleryHint='与已有作品标题相近';
            titleSimilarCount++;
          }else{
            galleryStatus='new';
            newCount++;
          }
        }else{
          galleryStatus='new';
          newCount++;
        }
      }
      items.push({
        name:entry.name,
        selectable,
        reason,
        matchedCreatorIds,
        matchesSelectedCreator:matchedCreatorIds.includes(creatorId),
        ...(galleryStatus?{galleryStatus}:{}),
        ...(galleryHint?{galleryHint}:{})
      });
    }
    return {
      root,
      parent:parent??null,
      creator,
      targetVolumeId:volCtx.volumeId,
      ...(parent?{galleryCounts:{total:items.length,selectable:selectableCount,newCount,inGalleryCount,titleExactCount,titleSimilarCount}}:{}),
      items
    };
  }
  private async buildUnpackedReadySummary(options: {
    volumeId: number;
    waitingRoot?: string;
    waitingRootKey?: string;
    pendingSubdirsByParent?: ReadonlyMap<string, string[]>;
    unreadableParentKeys?: ReadonlySet<string>;
    owningVolumeByCreatorId?: ReadonlyMap<number, number>;
    volSummaryById?: ReadonlyMap<number, { displayName: string }>;
  }): Promise<AdmissionUnpackedReadySummary | undefined> {
    if (!tableExists(this.db, 'upstream_unpack_jobs')) {
      return undefined;
    }

    if (options.volumeId !== PRIMARY_VOLUME_ID) {
      const row = this.db
        .prepare(
          `SELECT
             COUNT(*) AS pendingJobCount,
             COUNT(DISTINCT j.creator_id) AS creatorCount
           FROM upstream_unpack_jobs j
           JOIN archive_catalog_creators c ON c.id = j.creator_id AND c.is_active = 1
           WHERE j.status = 'unpacked'
             AND j.waiting_parent_name IS NOT NULL AND trim(j.waiting_parent_name) != ''
             AND j.waiting_work_dir_name IS NOT NULL AND trim(j.waiting_work_dir_name) != ''`
        )
        .get() as { pendingJobCount?: number; creatorCount?: number } | undefined;
      return {
        targetVolumeId: PRIMARY_VOLUME_ID,
        onOtherVolume: true,
        pendingJobCount: Number(row?.pendingJobCount ?? 0),
        creatorCount: Number(row?.creatorCount ?? 0),
        dirCount: 0,
        staleJobCount: 0,
        staleJobIds: [],
        groups: []
      };
    }

    type UnpackedSummaryRow = {
      id: number;
      creator_id: number;
      creator_name: string;
      source: string;
      waiting_parent_name: string;
      waiting_work_dir_name: string;
    };

    const rows = this.db
      .prepare(
        `SELECT j.id, j.creator_id, c.canonical_name AS creator_name, j.source,
                j.waiting_parent_name, j.waiting_work_dir_name
         FROM upstream_unpack_jobs j
         JOIN archive_catalog_creators c ON c.id = j.creator_id AND c.is_active = 1
         WHERE j.status = 'unpacked'
           AND j.waiting_parent_name IS NOT NULL AND trim(j.waiting_parent_name) != ''
           AND j.waiting_work_dir_name IS NOT NULL AND trim(j.waiting_work_dir_name) != ''
         ORDER BY j.id ASC`
      )
      .all() as UnpackedSummaryRow[];

    // Reuse already-read pendingSubdirsByParent (zero extra fs.readdir).
    const parentActualByKey = new Map<string, string>();
    const subdirActualByParentKey = new Map<string, Map<string, string>>();
    if (options.pendingSubdirsByParent) {
      for (const [parentName, subdirs] of options.pendingSubdirsByParent.entries()) {
        const pKey = normalizeWaitingDirLookupKey(parentName);
        if (!parentActualByKey.has(pKey)) parentActualByKey.set(pKey, parentName);
        let subMap = subdirActualByParentKey.get(pKey);
        if (!subMap) {
          subMap = new Map<string, string>();
          subdirActualByParentKey.set(pKey, subMap);
        }
        for (const subName of subdirs) {
          const dKey = normalizeWaitingDirLookupKey(subName);
          if (!subMap.has(dKey)) subMap.set(dKey, subName);
        }
      }
    }

    // Group by (creator_id, parentKey, workDirKey) so ambiguous duplicate unpacked jobs NEVER appear verified.
    const rowsBySlot = new Map<string, { pKey: string; dKey: string; rows: UnpackedSummaryRow[] }>();
    for (const row of rows) {
      const pKey = normalizeWaitingDirLookupKey(row.waiting_parent_name);
      const dKey = normalizeWaitingDirLookupKey(row.waiting_work_dir_name);
      const slotKey = `${row.creator_id}::${pKey}::${dKey}`;
      const existing = rowsBySlot.get(slotKey);
      if (existing) {
        existing.rows.push(row);
      } else {
        rowsBySlot.set(slotKey, { pKey, dKey, rows: [row] });
      }
    }

    const provenanceByJobId = batchReadUpstreamUnpackProvenance(
      this.db,
      rows.map((r) => Number(r.id))
    );
    const protectedAdmissionJobIds = findProtectedPendingAdmissionUnpackJobs(
      this.db,
      new Set(rows.map((r) => Number(r.id)))
    );

    const groupMap = new Map<
      string,
      {
        creatorId: number;
        creatorName: string;
        parent: string;
        directories: string[];
        sources: Set<string>;
      }
    >();
    let staleJobCount = 0;
    const staleJobIds: number[] = [];
    let unverifiedJobCount = 0;
    const unreadableParentKeys = options.unreadableParentKeys;

    for (const slot of rowsBySlot.values()) {
      if (slot.rows.length > 1) {
        // Multiple unpacked jobs share the same waiting slot: ambiguous, never advertise as verified.
        // Never treat jobs held by an unfinished confirmed admission plan or transiently unreadable parents as stale,
        // and never push slots whose directory still exists on disk into bulk `staleJobIds`.
        const unprotectedRows = slot.rows.filter((dup) => !protectedAdmissionJobIds.has(Number(dup.id)));
        if (unreadableParentKeys?.has(slot.pKey)) {
          unverifiedJobCount += unprotectedRows.length;
          continue;
        }
        staleJobCount += unprotectedRows.length;
        const slotParent = parentActualByKey.get(slot.pKey);
        const slotDir = slotParent ? subdirActualByParentKey.get(slot.pKey)?.get(slot.dKey) : undefined;
        if (!slotParent || !slotDir) {
          for (const dup of unprotectedRows) staleJobIds.push(Number(dup.id));
        }
        continue;
      }
      const row = slot.rows[0]!;
      const rowId = Number(row.id);
      if (protectedAdmissionJobIds.has(rowId)) {
        // Job is actively held by an unfinished confirmed admission plan (e.g. moved to gallery,
        // waiting for resume after needs_review/failed): never advertise as stale or dismissible.
        continue;
      }
      if (unreadableParentKeys?.has(slot.pKey)) {
        // G04: Parent directory encountered transient I/O or permission error during workspace scan —
        // never misclassify healthy unpacked jobs as stale or dismissible.
        unverifiedJobCount += 1;
        continue;
      }
      const actualParent = parentActualByKey.get(slot.pKey);
      const actualDir = actualParent ? subdirActualByParentKey.get(slot.pKey)?.get(slot.dKey) : undefined;
      if (!actualParent || !actualDir || !options.waitingRoot || !options.waitingRootKey) {
        staleJobCount += 1;
        staleJobIds.push(rowId);
        continue;
      }

      const provenance = provenanceByJobId.get(rowId);
      if (!provenance) {
        // Legacy unpacked job without publish provenance: allow pure local admission via normal tree, never claim verified.
        staleJobCount += 1;
        staleJobIds.push(rowId);
        continue;
      }

      // G04: O(1) directory inode stat distinguishing definite absence (ENOENT/ENOTDIR) from transient I/O/permission errors.
      let dirStat: import('node:fs').BigIntStats | null = null;
      try {
        dirStat = await fs.lstat(path.join(options.waitingRoot, actualParent, actualDir), { bigint: true });
      } catch (err) {
        if (isDefiniteNotFoundErrno(err)) {
          staleJobCount += 1;
          staleJobIds.push(rowId);
        } else {
          unverifiedJobCount += 1;
        }
        continue;
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        staleJobCount += 1;
        staleJobIds.push(rowId);
        continue;
      }

      const verification = verifyWaitingProvenanceRecord({
        provenance,
        expectedJobId: rowId,
        expectedCreatorId: Number(row.creator_id),
        expectedVolumeId: options.volumeId,
        expectedWaitingRootKey: options.waitingRootKey,
        expectedParentName: actualParent,
        expectedWorkDirName: actualDir,
        expectedDirDev: String(dirStat.dev),
        expectedDirIno: String(dirStat.ino)
      });
      if (!verification.ok) {
        staleJobCount += 1;
        staleJobIds.push(rowId);
        continue;
      }

      const groupKey = `${row.creator_id}::${slot.pKey}`;
      let group = groupMap.get(groupKey);
      if (!group) {
        group = {
          creatorId: Number(row.creator_id),
          creatorName: String(row.creator_name),
          parent: actualParent,
          directories: [],
          sources: new Set<string>()
        };
        groupMap.set(groupKey, group);
      }
      if (row.source && row.source.trim()) {
        group.sources.add(row.source.trim());
      }
      group.directories.push(actualDir);
    }

    const groups: AdmissionUnpackedReadyGroup[] = [...groupMap.values()]
      .map((g) => {
        const owningVolumeId = options.owningVolumeByCreatorId?.get(g.creatorId) ?? null;
        const crossVolumeBlocked = owningVolumeId !== null && owningVolumeId !== options.volumeId;
        const owningVolumeName =
          owningVolumeId !== null ? (options.volSummaryById?.get(owningVolumeId)?.displayName ?? null) : null;
        g.directories.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
        return {
          creatorId: g.creatorId,
          creatorName: g.creatorName,
          parent: g.parent,
          directories: g.directories,
          sources: [...g.sources].sort(),
          ...(crossVolumeBlocked
            ? {
                crossVolumeBlocked: true,
                owningVolumeId,
                owningVolumeName
              }
            : {})
        };
      })
      .sort((a, b) => a.creatorName.localeCompare(b.creatorName, 'zh-Hans-CN') || a.parent.localeCompare(b.parent, 'zh-Hans-CN'));

    const creatorCount = new Set(groups.map((g) => g.creatorId)).size;
    const dirCount = groups.reduce((sum, g) => sum + g.directories.length, 0);

    return {
      targetVolumeId: PRIMARY_VOLUME_ID,
      onOtherVolume: false,
      pendingJobCount: rows.length,
      creatorCount,
      dirCount,
      staleJobCount,
      staleJobIds,
      ...(unverifiedJobCount > 0 ? { unverifiedJobCount } : {}),
      groups
    };
  }

  async workspace(targetVolumeId?:number) {
    const volInfo=await this.volumeSummariesAsync();
    const primaryVol=volInfo.snapshot?.volumes.find((v)=>v.volume.is_primary===1);
    const effectivePrimaryWaitingRoot=primaryVol?.volume.waiting_root_path??this.storedPrimaryWaitingRoot();
    const effectivePrimaryGalleryRoot=
      primaryVol&&primaryVol.volume.root_path!==PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER&&(appConfig.nodeEnv!=='test'||same(primaryVol.volume.root_path,this.galleryRoot))
        ?primaryVol.volume.root_path
        :this.galleryRoot;
    const baseSettings={
      waitingRoot:effectivePrimaryWaitingRoot,
      galleryRoot:effectivePrimaryGalleryRoot,
      archiveInboxRoot:localIngestSettingsService.get().inboxRoot,
      defaultIngestVolumeId:volInfo.defaultIngestVolumeId,
      volumes:volInfo.volumes
    };
    const requestedVolumeId=targetVolumeId??volInfo.defaultIngestVolumeId;
    const selectedSummary=baseSettings.volumes.find(v=>v.id===requestedVolumeId);
    const isLegacyTestPrimary =
      selectedSummary?.isPrimary === true
      && !hasSecondaryVolumeData(this.db)
      && (primaryVol?.volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER
        || (appConfig.nodeEnv === 'test' && primaryVol != null && !same(primaryVol.volume.root_path, this.galleryRoot)));
    if(selectedSummary&&!selectedSummary.canDirectWebIngest&&!isLegacyTestPrimary){
      const unpackedReadySummary=selectedSummary.id!==PRIMARY_VOLUME_ID
        ? await this.buildUnpackedReadySummary({volumeId:selectedSummary.id})
        : undefined;
      return {
        ...baseSettings,
        waitingRoot:'',
        galleryRoot:'',
        activeVolumeId:selectedSummary.id,
        items:[],
        ...(unpackedReadySummary?{unpackedReadySummary}:{})
      };
    }
    const volCtx=this.resolveVolumeContext({targetVolumeId,snapshot:volInfo.snapshot});
    const root=await this.validateRoot(volCtx.waitingRoot,volCtx.galleryRoot);
    const volSummaryById=new Map(baseSettings.volumes.map(v=>[v.id,v]));
    const owningVolumeByCreatorId=this.batchCreatorOwningVolumeIds();
    const normalize=(name:string)=>name.normalize('NFKC').replace(/\s+/g,'').toLocaleLowerCase();
    type NameRow={creatorId:number;creatorName:string;matchedName:string;matchKind:'canonical'|'alias'};
    const names=this.db.prepare(`SELECT id creatorId,canonical_name creatorName,canonical_name matchedName,'canonical' matchKind
      FROM archive_catalog_creators WHERE is_active=1 UNION ALL SELECT c.id,c.canonical_name,a.alias,'alias'
      FROM archive_catalog_creator_aliases a JOIN archive_catalog_creators c ON c.id=a.creator_id WHERE c.is_active=1`).all() as NameRow[];
    // R28-05B: Pre-index normalized creator/alias map once (O(C+A)) instead of O(D*(C+A)).
    const namesByNormalized=new Map<string,NameRow[]>();
    for(const row of names){
      const key=normalize(String(row.matchedName));
      const bucket=namesByNormalized.get(key);
      if(bucket)bucket.push(row);
      else namesByNormalized.set(key,[row]);
    }
    type WorkspaceEntry={
      name:string;
      selectable:boolean;
      reason:string|undefined;
      subdirCount?:number;
      gallerySummary?:AdmissionWorkspaceGallerySummary;
      matches:Array<{
        creatorId:number;
        creatorName:string;
        matchedName:string;
        matchKind:'canonical'|'alias';
        owningVolumeId?:number|null;
        owningVolumeName?:string|null;
        owningVolumeCanDirectWebIngest?:boolean|null;
        owningVolumeDisabledReason?:string|null;
      }>;
    };
    const items:WorkspaceEntry[]=[];
    const pendingSubdirsByParent=new Map<string,string[]>();
    const unambiguousSameVolumeCreatorIds:number[]=[];
    const [canonicalRoot, rawRootEntries]=await Promise.all([
      canonicalizeLocalIngestPath(root),
      fs.readdir(root,{withFileTypes:true})
    ]);
    const candidateParentEntries=rawRootEntries
      .filter(entry=>(entry.isDirectory()||entry.isSymbolicLink())&&!reservedDirectory(entry.name))
      .sort((a,b)=>a.name.localeCompare(b.name,'zh-Hans-CN'));
    const unreadableParentKeys=new Set<string>();
    const inspectedParents=await mapWithConcurrency(
      candidateParentEntries,
      STEP1_DIR_VALIDATION_CONCURRENCY,
      async(entry)=>{
        let reason:string|undefined;
        let pendingSubdirs:string[]|null=null;
        let transientReadError=false;
        try{
          const parentPath=path.join(root,entry.name);
          const childStat=await fs.lstat(parentPath);
          if(!childStat.isDirectory()||childStat.isSymbolicLink())throw new AdmissionWebError('目录链接或重解析点不能作为导入路径');
          await assertPathInsideCanonicalLocalIngestRoot(canonicalRoot,parentPath,{directChild:true});
          // Completed imports may leave internal attachment/review containers. Do
          // not offer these parents as pending creators; never traverse or delete
          // the containers, or hide ordinary files, links and unreadable content.
          const children=await fs.readdir(parentPath,{withFileTypes:true});
          if(children.length===0||children.every(child=>child.isDirectory()&&!child.isSymbolicLink()&&reservedDirectory(child.name)))return null;
          pendingSubdirs=children
            .filter(child=>(child.isDirectory()||child.isSymbolicLink())&&!reservedDirectory(child.name))
            .map(child=>child.name);
        }catch(e){
          reason=message(e);
          if(!(e instanceof AdmissionWebError)&&!isDefiniteNotFoundErrno(e)){
            transientReadError=true;
          }
        }
        return {entry,reason,pendingSubdirs,transientReadError};
      }
    );
    for(const inspected of inspectedParents){
      if(!inspected)continue;
      const {entry,reason,pendingSubdirs,transientReadError}=inspected;
      if(transientReadError){
        unreadableParentKeys.add(normalizeWaitingDirLookupKey(entry.name));
      }
      const matchesByCreator=new Map<number,WorkspaceEntry['matches'][number]>();
      const matchedRows=namesByNormalized.get(normalize(entry.name))??[];
      for(const row of matchedRows) {
        const creatorId=Number(row.creatorId),matchKind=String(row.matchKind) as 'canonical'|'alias';
        if(!matchesByCreator.has(creatorId)||matchKind==='canonical'){
          const owningVolumeId=owningVolumeByCreatorId.get(creatorId)??null;
          const owningVol=owningVolumeId!==null?volSummaryById.get(owningVolumeId):undefined;
          matchesByCreator.set(creatorId,{
            creatorId,
            creatorName:String(row.creatorName),
            matchedName:String(row.matchedName),
            matchKind,
            ...(owningVolumeId!==null?{
              owningVolumeId,
              owningVolumeName:owningVol?.displayName??null,
              owningVolumeCanDirectWebIngest:owningVol?.canDirectWebIngest??null,
              owningVolumeDisabledReason:owningVol?.webIngestDisabledReason??null
            }:{})
          });
        }
      }
      const matches=[...matchesByCreator.values()];
      if(!reason&&pendingSubdirs){
        pendingSubdirsByParent.set(entry.name,pendingSubdirs);
        if(matches.length===1){
          const m=matches[0]!;
          if(m.owningVolumeId==null||m.owningVolumeId===volCtx.volumeId){
            unambiguousSameVolumeCreatorIds.push(m.creatorId);
          }
        }
      }
      items.push({
        name:entry.name,
        selectable:!reason,
        reason,
        ...(pendingSubdirs?{subdirCount:pendingSubdirs.length}:{}),
        matches
      });
    }
    // A1: Batched zero-disk SQLite pre-awareness using already-read direct children (zero extra fs.readdir).
    if(unambiguousSameVolumeCreatorIds.length>0){
      const preAwareness=this.loadCreatorGalleryPreAwareness(unambiguousSameVolumeCreatorIds,volCtx.volumeId,{includeExactTitles:true});
      for(const item of items){
        if(!item.selectable||item.matches.length!==1)continue;
        const m=item.matches[0]!;
        if(m.owningVolumeId!=null&&m.owningVolumeId!==volCtx.volumeId)continue;
        const subdirs=pendingSubdirsByParent.get(item.name);
        if(!subdirs)continue;
        const existingKeys=preAwareness.existingDirKeysByCreator.get(m.creatorId);
        const exactTitleKeys=preAwareness.exactTitleKeysByCreator.get(m.creatorId);
        const creatorNames=preAwareness.creatorNamesByCreator.get(m.creatorId)??[m.creatorName];
        const parseCreatorTitle=exactTitleKeys&&exactTitleKeys.size>0?createWorkTitleParser(creatorNames):null;
        let existingDirCount=0,titleMatchCount=0,likelyNewCount=0;
        for(const dirName of subdirs){
          if(existingKeys?.has(dirLookupKey(dirName))){
            existingDirCount++;
          }else if(parseCreatorTitle&&exactTitleKeys){
            const exactKey=parseCreatorTitle(dirName).exactKey;
            if(exactKey&&exactTitleKeys.has(exactKey))titleMatchCount++;
            else likelyNewCount++;
          }else{
            likelyNewCount++;
          }
        }
        item.gallerySummary={
          totalSubdirs:subdirs.length,
          likelyNewCount,
          existingDirCount,
          titleMatchCount
        };
      }
    }
    const unpackedReadySummary=await this.buildUnpackedReadySummary({
      volumeId:volCtx.volumeId,
      waitingRoot:canonicalRoot,
      waitingRootKey:computeWaitingRootKey(canonicalRoot),
      pendingSubdirsByParent,
      unreadableParentKeys,
      owningVolumeByCreatorId,
      volSummaryById
    });
    return {
      ...baseSettings,
      waitingRoot:root,
      galleryRoot:volCtx.galleryRoot,
      activeVolumeId:volCtx.volumeId,
      items,
      ...(unpackedReadySummary?{unpackedReadySummary}:{})
    };
  }
  creators(q='',page=1,pageSize=20) {
    page=Math.max(1,page);pageSize=Math.max(1,Math.min(50,pageSize));const query=q.trim().toLocaleLowerCase();
    const where=`c.is_active=1 AND (?='' OR instr(lower(c.canonical_name),?)>0 OR EXISTS
      (SELECT 1 FROM archive_catalog_creator_aliases a WHERE a.creator_id=c.id AND instr(lower(a.alias),?)>0))`;
    const args=[query,query,query],total=Number(this.db.prepare(`SELECT COUNT(*) n FROM archive_catalog_creators c WHERE ${where}`).get(...args)!.n);
    const rows=this.db.prepare(`SELECT c.id,c.canonical_name name FROM archive_catalog_creators c WHERE ${where} ORDER BY c.canonical_name,c.id LIMIT ? OFFSET ?`).all(...args,pageSize,(page-1)*pageSize);
    const volSummaryById=new Map(this.volumeSummaries().volumes.map(v=>[v.id,v]));
    const pageCreatorIds=rows.map(row=>Number(row.id));
    const owningVolumeByCreatorId=this.batchCreatorOwningVolumeIds(pageCreatorIds);
    const aliasesByCreatorId=new Map<number,string[]>();
    if(pageCreatorIds.length>0){
      const placeholders=pageCreatorIds.map(()=>'?').join(', ');
      const aliasRows=this.db.prepare(`SELECT creator_id,alias FROM archive_catalog_creator_aliases WHERE creator_id IN (${placeholders}) ORDER BY alias`).all(...pageCreatorIds) as Array<{creator_id:number;alias:string}>;
      for(const a of aliasRows){
        const list=aliasesByCreatorId.get(a.creator_id);
        if(list)list.push(String(a.alias));
        else aliasesByCreatorId.set(a.creator_id,[String(a.alias)]);
      }
    }
    return {page,pageSize,total,items:rows.map(row=>{
      const creatorId=Number(row.id);
      const owningVolumeId=owningVolumeByCreatorId.get(creatorId)??null;
      const owningVol=owningVolumeId!==null?volSummaryById.get(owningVolumeId):undefined;
      return {
        id:creatorId,
        name:String(row.name),
        aliases:aliasesByCreatorId.get(creatorId)??[],
        ...(owningVolumeId!==null?{
          owningVolumeId,
          owningVolumeName:owningVol?.displayName??null,
          owningVolumeOnline:owningVol?.online??null,
          owningVolumeWritable:owningVol?.writable??null,
          owningVolumeCanDirectWebIngest:owningVol?.canDirectWebIngest??null,
          owningVolumeDisabledReason:owningVol?.webIngestDisabledReason??null
        }:{})
      };
    })};
  }
  private workFact(id:number) { return hash({work:this.db.prepare('SELECT id,creator_id,display_title,primary_local_work_id,title_policy FROM archive_catalog_works WHERE id=?').get(id),
    copies:this.db.prepare(`SELECT l.id,l.work_id,l.post_id,l.is_active,l.identity_policy,l.absolute_path,p.is_deleted,p.is_trashed
      FROM archive_catalog_local_works l LEFT JOIN posts p ON p.id=l.post_id WHERE l.work_id=? ORDER BY l.id`).all(id)}); }
  private sourceFact(id:number) {return hash({source:this.db.prepare('SELECT * FROM archive_catalog_source_works WHERE id=?').get(id),
    tasks:this.db.prepare('SELECT id,status,attempt_count FROM archive_catalog_download_tasks WHERE source_work_id=? ORDER BY id').all(id)});}
  private canFallbackLegacyLocalPost(): boolean {
    return (
      tableExists(this.db, 'archive_catalog_local_creator_folders') &&
      tableHasColumn(this.db, 'archive_catalog_local_creator_folders', 'gallery_folder_id') &&
      tableHasColumn(this.db, 'archive_catalog_local_creator_folders', 'relative_path') &&
      tableHasColumn(this.db, 'archive_catalog_local_creator_folders', 'is_active') &&
      tableHasColumn(this.db, 'archive_catalog_local_creator_folders', 'match_status') &&
      tableHasColumn(this.db, 'archive_catalog_local_creator_folders', 'creator_id') &&
      tableHasColumn(this.db, 'archive_catalog_local_works', 'local_creator_folder_id') &&
      tableHasColumn(this.db, 'archive_catalog_local_works', 'relative_path') &&
      tableHasColumn(this.db, 'archive_catalog_local_works', 'match_status') &&
      tableHasColumn(this.db, 'posts', 'folder_id') &&
      tableHasColumn(this.db, 'posts', 'source_path')
    );
  }
  private localPostJoinSql(): string {
    if (!this.canFallbackLegacyLocalPost()) {
      return 'LEFT JOIN posts p ON p.id=l.post_id';
    }
    return `LEFT JOIN archive_catalog_local_creator_folders f
        ON f.id=l.local_creator_folder_id
        AND f.is_active=1
        AND f.match_status='matched'
        AND f.creator_id=w.creator_id
      LEFT JOIN posts p ON p.id=COALESCE(
        l.post_id,
        (SELECT legacy.id FROM posts legacy
         WHERE l.is_active=1
           AND l.match_status='matched'
           AND f.gallery_folder_id IS NOT NULL
           AND legacy.folder_id=f.gallery_folder_id
           AND legacy.source_path=rtrim(replace(f.relative_path,char(92),'/'),'/') || '/' || ltrim(replace(l.relative_path,char(92),'/'),'/')
         LIMIT 1)
      )`;
  }
  works(creatorId:number,q='',page=1,pageSize=24) {
    this.creator(creatorId);page=Math.max(1,page);pageSize=Math.min(50,Math.max(1,pageSize));
    const query=q.trim().toLocaleLowerCase(),no=/^(?:no\.?\s*)?0*(\d+)$/i.exec(query)?.[1];
    const where=`w.creator_id=? AND ( ?='' OR instr(lower(w.display_title),?)>0 OR r.no_number=? OR EXISTS
      (SELECT 1 FROM archive_catalog_local_works x WHERE x.work_id=w.id AND instr(lower(x.folder_name),?)>0))
      AND (p.id IS NULL OR (p.is_deleted=0 AND p.is_trashed=0))`;
    const args=[creatorId,query,query,no?Number(no):-1,query];
    const from=`FROM archive_catalog_works w LEFT JOIN resource_catalog_rows r ON r.work_id=w.id AND r.creator_id=w.creator_id
      LEFT JOIN archive_catalog_local_works l ON l.id=COALESCE(w.primary_local_work_id,(SELECT l2.id FROM archive_catalog_local_works l2 WHERE l2.work_id=w.id AND l2.is_active=1 ORDER BY l2.post_id IS NULL,l2.id ASC LIMIT 1))
      ${this.localPostJoinSql()}`;
    const total=Number(this.db.prepare(`SELECT COUNT(*) n ${from} WHERE ${where}`).get(...args)!.n);
    const rows=this.db.prepare(`SELECT w.id,w.display_title,w.primary_local_work_id,l.image_count,l.video_count,l.total_bytes,l.is_active,p.id post_id,
      r.no_number,r.local_state,(SELECT i.id FROM post_items pi JOIN images i ON i.id=pi.image_id
      WHERE pi.post_id=p.id AND i.is_deleted=0 AND i.is_trashed=0 AND i.thumbnail_path IS NOT NULL ORDER BY pi.position LIMIT 1) cover_image_id ${from} WHERE ${where}
      ORDER BY w.id DESC LIMIT ? OFFSET ?`).all(...args,pageSize,(page-1)*pageSize);
    return {page,pageSize,total,items:rows.map(row=>this.choice(row))};
  }
  private buildCoverThumbnailUrl(coverImageId:unknown):string|null {
    if(coverImageId==null)return null;
    const cover=this.db.prepare('SELECT thumbnail_path,file_size,mtime_ms,media_type FROM images WHERE id=?').get(Number(coverImageId)) as
      {thumbnail_path:string|null;file_size:number|null;mtime_ms:number|null;media_type:string|null}|undefined;
    if(!cover?.thumbnail_path)return null;
    const encoded=String(cover.thumbnail_path).replaceAll('\\','/').split('/').map(encodeURIComponent).join('/');
    // A4 + PR-B polish: Match lazy-derivatives.ts imageDerivativeVersion() contract and guard nullable numeric columns.
    const version=cover.file_size!=null&&cover.mtime_ms!=null&&Number.isFinite(Number(cover.file_size))&&Number.isFinite(Number(cover.mtime_ms))
      ? imageDerivativeVersion({file_size:Number(cover.file_size),mtime_ms:Number(cover.mtime_ms),media_type:String(cover.media_type||'image')},'thumbnail')
      : null;
    return `/thumbnails/${encoded}${version?`?v=${encodeURIComponent(version)}`:''}`;
  }
  private choice(row:Record<string,unknown>):AdmissionWorkChoice {
    const workId=Number(row.id);
    return {workId,title:String(row.display_title),catalogNo:row.no_number==null?null:String(row.no_number).padStart(3,'0'),
      images:Number(row.image_count??0),videos:Number(row.video_count??0),
      ...(row.total_bytes!=null?{bytes:Number(row.total_bytes)}:{}),
      primaryLocalWorkId:row.primary_local_work_id==null?null:Number(row.primary_local_work_id),
      localState:row.local_state?String(row.local_state):row.post_id&&row.is_active?'indexed':'unavailable',
      thumbnailUrl:this.buildCoverThumbnailUrl(row.cover_image_id),
      originalDirectories:this.db.prepare('SELECT folder_name FROM archive_catalog_local_works WHERE work_id=? ORDER BY id').all(workId).map(r=>String(r.folder_name)),
      sources:this.db.prepare('SELECT id,source_title,source_order,media_summary FROM archive_catalog_source_works WHERE work_id=? AND is_active=1 ORDER BY id').all(workId).map(s=>({
        sourceWorkId:Number(s.id),title:String(s.source_title),sourceOrder:s.source_order==null?null:Number(s.source_order),mediaSummary:s.media_summary==null?null:String(s.media_summary),
        taskIds:this.db.prepare('SELECT id FROM archive_catalog_download_tasks WHERE source_work_id=? ORDER BY id').all(s.id).map(t=>Number(t.id))}))};
  }
  private workChoice(workId:number,creatorId:number){
    const row=this.db.prepare(`SELECT w.id,w.display_title,w.primary_local_work_id,l.image_count,l.video_count,l.total_bytes,l.is_active,p.id post_id,r.no_number,r.local_state,
      (SELECT i.id FROM post_items pi JOIN images i ON i.id=pi.image_id WHERE pi.post_id=p.id AND i.is_deleted=0 AND i.is_trashed=0 AND i.thumbnail_path IS NOT NULL ORDER BY pi.position LIMIT 1) cover_image_id
      FROM archive_catalog_works w
      LEFT JOIN archive_catalog_local_works l ON l.id=COALESCE(w.primary_local_work_id,(SELECT l2.id FROM archive_catalog_local_works l2 WHERE l2.work_id=w.id AND l2.is_active=1 ORDER BY l2.post_id IS NULL,l2.id ASC LIMIT 1))
      ${this.localPostJoinSql()}
      LEFT JOIN resource_catalog_rows r ON r.work_id=w.id AND r.creator_id=w.creator_id
      WHERE w.id=? AND w.creator_id=? AND (p.id IS NULL OR (p.is_deleted=0 AND p.is_trashed=0))`).get(workId,creatorId);
    return row?this.choice(row):null;
  }
  private async preparePreview(raw:unknown):Promise<PreparedPreview> {
    const scope=webPreviewSchema.parse(raw);this.creator(scope.creatorId);
    const volCtx=this.resolveVolumeContext({creatorId:scope.creatorId,targetVolumeId:scope.targetVolumeId});
    const root=await this.validateRoot(volCtx.waitingRoot,volCtx.galleryRoot);
    const inputRoot=path.join(root,scope.parent);await strictDirectory(inputRoot);await assertPathInsideLocalIngestRoot(root,inputRoot,{directChild:true});
    const siblings=await this.siblingEntries(inputRoot);
    if(new Set(scope.directories.map(d=>process.platform==='win32'?d.toLowerCase():d)).size!==scope.directories.length)throw new AdmissionWebError('选择了重复目录',400);
    const id=randomUUID(),items:{summary:Summary;preview:PreviewItem|null}[]=[];let creatorDirectory='';
    const adMatcher=loadAdvertisementRulesSnapshot(this.db);
    const titleCandidates=new LocalAdmissionTitleCandidates(this.db,scope.creatorId);
    const canonicalWaitingRoot=await canonicalizeLocalIngestPath(root);
    const currentWaitingRootKey=computeWaitingRootKey(canonicalWaitingRoot);
    type UnpackCandidateRow={
      id:number;staging_task_id:number|null;subscription_id:number|null;entry_id:number|null;source:string;
      waiting_parent_name:string;waiting_work_dir_name:string;source_order:number|null;entry_title:string|null;
    };
    const unpackCandidatesByWorkDir=new Map<string,UnpackCandidateRow[]>();
    const candidateJobIds:number[]=[];
    if(tableExists(this.db,'upstream_unpack_jobs')){
      const unpackRows=this.db.prepare(
        `SELECT j.id, j.staging_task_id, j.subscription_id, j.entry_id, j.source,
                j.waiting_parent_name, j.waiting_work_dir_name,
                e.source_order, e.clean_title AS entry_title
         FROM upstream_unpack_jobs j
         LEFT JOIN upstream_catalog_entries e ON e.id = j.entry_id
         WHERE j.creator_id = ? AND j.status = 'unpacked'
           AND j.waiting_parent_name IS NOT NULL AND j.waiting_work_dir_name IS NOT NULL
         ORDER BY j.id DESC`
      ).all(scope.creatorId) as UnpackCandidateRow[];
      const targetParentKey=normalizeWaitingDirLookupKey(scope.parent);
      for(const row of unpackRows){
        if(normalizeWaitingDirLookupKey(row.waiting_parent_name)!==targetParentKey)continue;
        const workKey=normalizeWaitingDirLookupKey(row.waiting_work_dir_name);
        const bucket=unpackCandidatesByWorkDir.get(workKey);
        if(bucket)bucket.push(row);
        else unpackCandidatesByWorkDir.set(workKey,[row]);
        candidateJobIds.push(Number(row.id));
      }
    }
    const provenanceByJobId=batchReadUpstreamUnpackProvenance(this.db,candidateJobIds);
    const choiceCache=new Map<number,AdmissionWorkChoice|null>();
    const getChoice=(workId:number)=>{if(!choiceCache.has(workId))choiceCache.set(workId,this.workChoice(workId,scope.creatorId));return choiceCache.get(workId);};
    for(const name of scope.directories){
      try {
        const preview=await this.admission.preview({...scope,targetVolumeId:volCtx.volumeId,inputRoot,directories:[name]});creatorDirectory=preview.creatorDirectory;
        const item=preview.items[0]!;
        const evidence=titleCandidates.find(name);
        for(const candidate of item.review.candidates as unknown as {workId:number;title:string}[]){
          const workId=Number(candidate.workId);if(!titleCandidates.workIds.has(workId))continue;
          const previous=evidence.get(workId),source=titleCandidates.sourceEvidence(name,candidate.title);
          evidence.set(workId,{level:previous?.level==='exact'?'exact':source.level,reasons:[...new Set([...(previous?.reasons??[]),...source.reasons])]});
        }
        for(const relation of item.review.existingRelations){
          const workId=Number(relation.workId);if(!titleCandidates.workIds.has(workId))continue;
          evidence.set(workId,{level:'path',reasons:[...(evidence.get(workId)?.reasons??[]),'目标路径已有本地副本关系；不能覆盖目标']});
        }
        const matching:(AdmissionWorkChoice&{matchEvidence:AdmissionMatchEvidence})[]=[];
        for(const [workId,matchEvidence] of [...evidence].sort(([a,ea],[b,eb])=>({path:0,exact:1,similar:2}[ea.level]-{path:0,exact:1,similar:2}[eb.level])||a-b)){
          const choice=getChoice(workId);if(choice)matching.push({...choice,matchEvidence});
          if(matching.length===51)break;
        }
        const candidates=matching.slice(0,50),candidatesTruncated=matching.length>50;
        const structure=analyzeAdmissionStructure(item.manifest,adMatcher);
        const warnings=structure.warnings;
        const reviewIssues:NonNullable<Summary['reviewIssues']>=[];
        if(matching.some(c=>c.matchEvidence.level==='exact'))reviewIssues.push('title_exact');
        if(matching.some(c=>c.matchEvidence.level==='similar'))reviewIssues.push('title_similar');
        if(matching.length>1)reviewIssues.push('multiple_candidates');
        if(item.review.existingRelations.length)reviewIssues.push('existing_path');
        if(item.review.conflicts.length)reviewIssues.push('target_conflict');
        if(warnings.length)reviewIssues.push('structure');
        const group:Summary['group']=warnings.length||item.review.conflicts.length||matching.length>1?'D':item.review.existingRelations.length?'C':
          candidates.length===1?(candidates[0]!.matchEvidence.level==='exact'?'B':'C'):'A';
        let upstreamOrigin:AdmissionUpstreamOrigin|undefined;
        let upstreamOriginNotice:string|undefined;
        const matchedUnpackJobs=unpackCandidatesByWorkDir.get(normalizeWaitingDirLookupKey(name))??[];
        if(matchedUnpackJobs.length>1){
          // Ambiguous duplicate unpacked jobs sharing the same waiting directory slot:
          // refuse automatic origin inheritance; allow pure local admission & preserve archives/radar.
          upstreamOriginNotice='检测到多条同目录名的未核销解包记录，已拒绝自动继承上游来源；按纯本地目录收录，原压缩包与上游雷达条目将保留供人工核对。';
        }else if(matchedUnpackJobs.length===1){
          const row=matchedUnpackJobs[0]!;
          const provenance=provenanceByJobId.get(Number(row.id));
          if(!provenance){
            // Legacy unpacked job without publish provenance: never fabricate proof from current files.
            upstreamOriginNotice='该目录对应的历史解包记录缺少落盘证明，已按纯本地目录收录并保留原压缩包与上游雷达条目。';
          }else{
            const sourceDirStat=await fs.lstat(path.join(inputRoot,name),{bigint:true});
            const manifestSummary=computeWaitingManifestSummaryFromEntries(item.manifest);
            const verification=verifyWaitingProvenanceRecord({
              provenance,
              expectedJobId:Number(row.id),
              expectedCreatorId:scope.creatorId,
              expectedVolumeId:volCtx.volumeId,
              expectedWaitingRootKey:currentWaitingRootKey,
              expectedParentName:scope.parent,
              expectedWorkDirName:name,
              expectedDirDev:String(sourceDirStat.dev),
              expectedDirIno:String(sourceDirStat.ino),
              expectedManifest:manifestSummary
            });
            if(verification.ok){
              upstreamOrigin={
                unpackJobId:Number(row.id),
                stagingTaskId:row.staging_task_id==null?null:Number(row.staging_task_id),
                subscriptionId:row.subscription_id==null?null:Number(row.subscription_id),
                entryId:row.entry_id==null?null:Number(row.entry_id),
                source:row.source,
                sourceOrder:row.source_order==null?null:Number(row.source_order),
                entryTitle:row.entry_title??null,
                manifestDigest:provenance.manifestDigest
              };
            }else if(verification.reason==='root_mismatch'){
              upstreamOriginNotice='解包记录所属等待区或存储卷与当前目录不一致，已按纯本地目录收录并保留原压缩包与上游雷达条目。';
            }else{
              upstreamOriginNotice='当前目录内容或目录身份与解包落盘证明不一致，已按纯本地目录收录并保留原压缩包与上游雷达条目。';
            }
          }
        }
        items.push({preview:item,summary:{key:item.key,sourceRelativePath:name,targetPath:item.targetPath,displayTitle:item.displayTitle,group,
          summary:{...item.review.summary,netImages:structure.netImages,adImages:structure.adImages,adOther:structure.adOther,netBytes:structure.netBytes},
          candidates,candidatesTruncated,reviewIssues,conflicts:item.review.conflicts,ads:advertisementCandidates(item.manifest,adMatcher),
          advertisementRulesVersion,advertisementRulesSignature:adMatcher.signature,
          mediaManifestSignature:computeMediaManifestSignature(item.manifest,adMatcher),
          structureSummary:structure.structureSummary,
          ...(upstreamOrigin?{upstreamOrigin}:{}),
          ...(upstreamOriginNotice?{upstreamOriginNotice}:{}),
          ...(warnings.length?{structureWarnings:warnings,needsBoundaryReview:true}:{})}});
      } catch(e) {items.push({preview:null,summary:{key:randomUUID(),sourceRelativePath:name,targetPath:'',displayTitle:name,group:'D',
        summary:{images:0,videos:0,other:0,bytes:0,netImages:0,adImages:0,adOther:0,netBytes:0},candidates:[],reviewIssues:['read_error'],candidatesTruncated:false,conflicts:[message(e)],ads:[]}});}
    }
    const peerCandidates=titleCandidates.peers(items.filter(item=>item.preview).map(item=>item.summary.sourceRelativePath));
    const peerClusters=assignPeerClusterIds(peerCandidates);
    for(const item of items){
      const peers=peerCandidates.get(item.summary.sourceRelativePath);
      const clusterId=peerClusters.get(item.summary.sourceRelativePath);
      item.summary.peerCandidates=peers?.items??[];
      item.summary.peerCandidatesTruncated=peers?.truncated??false;
      if(clusterId)item.summary.peerClusterId=clusterId;
      if(peers?.items.length||peers?.truncated){
        item.summary.reviewIssues=[...(item.summary.reviewIssues??[]),'batch_candidate'];
        if(item.summary.group!=='D')item.summary.group='C';
      }
    }
    const context:Context={galleryRoot:volCtx.galleryRoot,creatorDirectory,parent:scope.parent,waitingRoot:root,targetVolumeId:volCtx.volumeId,...(volCtx.volumeUuid?{targetVolumeUuid:volCtx.volumeUuid}:{}),workFacts:{},sourceFacts:{}};
    for(const w of this.db.prepare('SELECT id FROM archive_catalog_works WHERE creator_id=?').all(scope.creatorId))context.workFacts[String(w.id)]=this.workFact(Number(w.id));
    for(const s of this.db.prepare('SELECT s.id FROM archive_catalog_source_works s JOIN archive_catalog_works w ON w.id=s.work_id WHERE w.creator_id=?').all(scope.creatorId))context.sourceFacts[String(s.id)]=this.sourceFact(Number(s.id));
    // Keys are fresh on every draft. The review facts, including Works selected
    // through search rather than suggestions, decide whether an unsent choice
    // can safely carry forward. Invalid inventories never inherit a choice.
    const contextHash=hash(context);
    for(const item of items)if(item.preview)item.summary.reviewFingerprint=hash({
      creatorId:scope.creatorId,parent:scope.parent,sourceEvidenceId:scope.sourceEvidenceId??null,inputRoot,contextHash,
      manifest:item.preview.manifest,sourceRelativePath:item.summary.sourceRelativePath,targetPath:item.summary.targetPath,
      displayTitle:item.summary.displayTitle,group:item.summary.group,conflicts:item.summary.conflicts,
      candidates:item.summary.candidates.map(c=>({workId:c.workId,matchEvidence:c.matchEvidence})),
      reviewIssues:item.summary.reviewIssues,candidatesTruncated:item.summary.candidatesTruncated,
      ...(item.summary.peerCandidates?.length||item.summary.peerCandidatesTruncated?{
        peerCandidates:item.summary.peerCandidates?.map(p=>({sourceRelativePath:p.sourceRelativePath,reasons:p.reasons}))??[],
        peerCandidatesTruncated:item.summary.peerCandidatesTruncated
      }:{}),
      ads:item.summary.ads,advertisementRulesVersion,advertisementRulesSignature:adMatcher.signature,structureWarnings:item.summary.structureWarnings??[]
    });
    // Operational scope metadata must not invalidate unchanged per-work review facts.
    context.knownSiblingDirectories=siblings.filter(entry=>entry.directory).map(entry=>entry.name);
    if(hash(siblings)!==hash(await this.siblingEntries(inputRoot)))throw new AdmissionWebError('核对期间父目录范围发生变化，请待整理结束后重新读取');
    return {id,scope,inputRoot,context,items,titleCandidates};
  }
  private async siblingEntries(inputRoot:string) {
    return (await fs.readdir(inputRoot,{withFileTypes:true})).filter(entry=>!reservedDirectory(entry.name))
      .map(entry=>({name:entry.name,directory:entry.isDirectory()&&!entry.isSymbolicLink(),link:entry.isSymbolicLink()}))
      .sort((a,b)=>a.name.localeCompare(b.name,'zh-Hans-CN'));
  }
  private savePreview({id,scope,inputRoot,context,items,titleCandidates}:PreparedPreview) {
      // BEGIN IMMEDIATE already encloses every caller. Refuse stale recall
      // rather than saving a false A-group after an asynchronous inventory.
      if(!titleCandidates.unchanged())throw new AdmissionWebError('核对期间博主名称、别名或已有作品目录信息发生变化，请重新核对。');
      if(tableHasColumn(this.db,'local_admission_web_batches','target_volume_id')){
        this.db.prepare(`INSERT INTO local_admission_web_batches(id,creator_id,input_root,source_evidence_id,state,created_at,updated_at,context_json,target_volume_id,target_volume_uuid)
          VALUES(?,?,?,?,'draft',?,?,?,?,?)`).run(id,scope.creatorId,inputRoot,scope.sourceEvidenceId??null,now(),now(),JSON.stringify(context),context.targetVolumeId??null,context.targetVolumeUuid??null);
      }else{
        this.db.prepare(`INSERT INTO local_admission_web_batches(id,creator_id,input_root,source_evidence_id,state,created_at,updated_at,context_json)
          VALUES(?,?,?,?,'draft',?,?,?)`).run(id,scope.creatorId,inputRoot,scope.sourceEvidenceId??null,now(),now(),JSON.stringify(context));
      }
      for(const [position,item] of items.entries())this.db.prepare('INSERT INTO local_admission_web_items(batch_id,item_key,position,summary_json,preview_json) VALUES(?,?,?,?,?)')
        .run(id,item.summary.key,position,JSON.stringify(item.summary),item.preview?JSON.stringify(item.preview):null);
  }
  async preview(raw:unknown) {
    shutdownCoordinator.assertNotDraining('local admission preview');
    const prepared=await this.preparePreview(raw),id=prepared.id;
    this.db.exec('BEGIN IMMEDIATE');
    try{this.savePreview(prepared);this.db.exec('COMMIT');}catch(e){this.db.exec('ROLLBACK');throw e;}
    return {...this.get(id),items:this.items(id).items};
  }
  private row(id:string) {const row=this.db.prepare('SELECT * FROM local_admission_web_batches WHERE id=?').get(id) as Batch|undefined;
    if(!row)throw new AdmissionWebError('导入批次不存在',404);return row;}
  private collectionId(batchId:string):string|null {return this.db.prepare('SELECT collection_id FROM local_admission_web_collection_batches WHERE batch_id=?').get(batchId)?.collection_id as string|undefined??null;}
  private assertStandalone(batchId:string) {if(this.collectionId(batchId))throw new AdmissionWebError('此批次属于集中导入，请从集中导入页面确认或继续整个集合');}
  private assertNotCompletedLater(batchId:string,keys?:string[]) {
    try{assertNoLaterAdmissionCompletion(this.db,batchId,keys);}catch(error){throw new AdmissionWebError(message(error));}
  }
  private assertCollectionScopeNotCompletedLater(id:string,scopes:{creatorId:number;parent:string;directories:string[]}[]) {
    const batches=this.db.prepare(`SELECT b.id,b.creator_id,json_extract(b.context_json,'$.parent') parent
      FROM local_admission_web_collection_batches c JOIN local_admission_web_batches b ON b.id=c.batch_id WHERE c.collection_id=?`).all(id);
    for(const batch of batches){const selected=scopes.find(scope=>scope.creatorId===batch.creator_id&&scope.parent===batch.parent);if(!selected)continue;
      const keys=this.db.prepare("SELECT item_key,json_extract(summary_json,'$.sourceRelativePath') relative FROM local_admission_web_items WHERE batch_id=?").all(batch.id)
        .filter(item=>selected.directories.some(name=>same(path.join(String(batch.parent),name),path.join(String(batch.parent),String(item.relative)))))
        .map(item=>String(item.item_key));
      this.assertNotCompletedLater(String(batch.id),keys);
    }
  }
  private effectiveState(row:Pick<Batch,'state'|'owner_pid'|'owner_token'|'updated_at'>){return ['queued','running'].includes(row.state)&&!ownerAlive(row.owner_pid,row.owner_token,row.updated_at)?'interrupted':row.state;}
  private blockingBatch(error:string|null,creatorId:number) {
    const id=ownershipErrorPlan(error);if(!id)return undefined;
    const row=this.db.prepare('SELECT id FROM local_admission_web_batches WHERE id=? AND creator_id=?').get(id,creatorId);
    return row?{batchId:id,collectionId:this.collectionId(id)}:undefined;
  }
  get(id:string,later=laterAdmissionCompletions(this.db,[id])) {
    // No manifest/content reads, hashing or directory traversal on progress polling.
    const row=this.db.prepare(`SELECT id,creator_id,input_root,source_evidence_id,state,created_at,updated_at,error,owner_pid,owner_token,context_json FROM local_admission_web_batches WHERE id=?`).get(id) as Omit<Batch,'confirmed_json'>|undefined;
    if(!row)throw new AdmissionWebError('导入批次不存在',404);
    const counts=this.db.prepare(`SELECT COUNT(*) total,SUM(action NOT IN ('skip','defer')) selected,SUM(action='skip') skipped,SUM(action='defer') deferred
      FROM local_admission_web_items WHERE batch_id=?`).get(id)!;
    const completed=Number(this.db.prepare("SELECT COUNT(*) n FROM archive_local_admission_items WHERE plan_id=? AND state='completed'").get(id)!.n);
    const executionTotals={review:0,dependency:0,unstarted:0};
    if(row.state!=='draft')for(const item of this.db.prepare(`SELECT i.state,i.last_error FROM local_admission_web_items x
      LEFT JOIN archive_local_admission_items i ON i.plan_id=x.batch_id AND i.item_key=x.item_key
      WHERE x.batch_id=? AND x.action NOT IN ('skip','defer')`).all(id)){
      if(item.state==='completed')continue;
      const issue=decodeAdmissionIssue(item.last_error);
      if(issue?.kind==='review')executionTotals.review++;
      else if(issue?.kind==='dependency')executionTotals.dependency++;
      else if(!issue&&(item.state==null||item.state==='planned'))executionTotals.unstarted++;
    }
    const reconciled=Number(counts.selected)>0&&completed===Number(counts.selected);
    const dispositions=this.db.prepare('SELECT item_key,action FROM local_admission_web_items WHERE batch_id=?').all(id)
      .filter(item=>item.action!=='skip').map(item=>later.get(admissionItemIdentity(id,String(item.item_key))));
    const completedLater=dispositions.filter(item=>item?.status==='completed_later').length;
    const unresolved=dispositions.filter(item=>item?.status==='unresolved').length;
    const cleanup=(JSON.parse(row.context_json) as Context).parentCleanup;
    const cleanupMessage=cleanup?({recycled:'空博主目录已放入回收站',not_empty:'父目录仍有内容，已保留',not_applicable:'父目录已不存在，无需清理',failed:'空目录清理未完成，已入库作品不受影响'}[cleanup.status]
      +(cleanup.message?`：${cleanup.message}`:'')+(cleanup.retainedPath?`；保留位置：${cleanup.retainedPath}`:'')):undefined;
    return {id,planId:id,collectionId:this.collectionId(id),creatorId:row.creator_id,creatorName:String(this.db.prepare('SELECT canonical_name FROM archive_catalog_creators WHERE id=?').get(row.creator_id)?.canonical_name??''),
      inputRoot:row.input_root,sourceEvidenceId:row.source_evidence_id,state:reconciled?'completed':this.effectiveState(row),createdAt:row.created_at,updatedAt:row.updated_at,error:reconciled?null:ownershipErrorText(row.error),errorMessage:reconciled?null:admissionErrorMessage(ownershipErrorText(row.error)),
      // The work receipt can precede parent cleanup. Keep polling until its live owner releases it.
      ...(reconciled && row.owner_token && ownerAlive(row.owner_pid,row.owner_token,row.updated_at) ? {finalizing:true} : {}),
      ...(!reconciled?{blockingBatch:this.blockingBatch(row.error,row.creator_id)}:{}),
      ...(cleanup?{parentCleanup:{...cleanup,message:cleanupMessage!}}:{}),
      currentTotals:{completedLater,pending:Math.max(0,Number(counts.total)-Number(counts.skipped??0)-completed-completedLater),unresolved},
      totals:{total:Number(counts.total),selected:Number(counts.selected??0),completed,skipped:Number(counts.skipped??0),deferred:Number(counts.deferred??0),...executionTotals}};
  }
  list(creatorId?:number,page=1) {const where=creatorId?'WHERE creator_id=?':'';const args=creatorId?[creatorId]:[];
    const total=Number(this.db.prepare(`SELECT COUNT(*) n FROM local_admission_web_batches ${where}`).get(...args)!.n);
    const ids=this.db.prepare(`SELECT id FROM local_admission_web_batches ${where} ORDER BY created_at DESC,id DESC LIMIT 30 OFFSET ?`).all(...args,(page-1)*30).map(row=>String(row.id));
    const later=laterAdmissionCompletions(this.db,ids);
    return {page,pageSize:30,total,items:ids.map(id=>this.get(id,later))};}
  private scopeReviewPaths(batchId:string):Set<string> {
    const batch=this.db.prepare(`SELECT creator_id,json_extract(context_json,'$.parent') parent FROM local_admission_web_batches WHERE id=?`).get(batchId)!;
    // Historical system defaults were stored as ordinary suggested deferrals. Only
    // the exact server-generated reason AND the persisted discovery report identify
    // those entries; a user's reason or an unrelated deferred work is not enough.
    const report=this.db.prepare(`SELECT json_extract(b.context_json,'$.directoryRefresh') report
      FROM local_admission_web_collection_batches c JOIN local_admission_web_batches b ON b.id=c.batch_id
      WHERE c.collection_id=(SELECT collection_id FROM local_admission_web_collection_batches WHERE batch_id=?)
        AND json_extract(b.context_json,'$.directoryRefresh') IS NOT NULL LIMIT 1`).get(batchId);
    const discoveries=report?(JSON.parse(String(report.report)) as DirectoryRefresh).added:[];
    const legacyPaths=new Set(discoveries.filter(entry=>entry.creatorId===batch.creator_id&&entry.parent===batch.parent).map(entry=>entry.name));
    return new Set(this.db.prepare(`SELECT json_extract(summary_json,'$.sourceRelativePath') relative,
      json_extract(summary_json,'$.scopeReviewRequired') required,json_extract(summary_json,'$.suggestedAction.action') action,
      json_extract(summary_json,'$.suggestedAction.reason') reason FROM local_admission_web_items WHERE batch_id=?`).all(batchId)
      .filter(row=>row.required===1||(row.action==='defer'&&row.reason===legacyScopeReviewReason&&legacyPaths.has(String(row.relative))))
      .map(row=>String(row.relative)));
  }
  items(id:string,page=1,pageSize=24) {
    const later=laterAdmissionCompletions(this.db,[id]);
    const batch=this.get(id,later);page=Math.max(1,page);pageSize=Math.min(100,Math.max(1,pageSize));
    const isDraft=batch.state==='draft';
    const adMatcher=isDraft?loadAdvertisementRulesSnapshot(this.db):null;
    const scopeReview=isDraft?this.scopeReviewPaths(id):new Set<string>();
    let blocked:string|null=null;
    try{this.assertIdle();this.creator(batch.creatorId);this.assertCreatorIdle(batch.creatorId);}catch(error){blocked=message(error);}
    // Pre-parse saved & confirmed plan item keys ONCE per batch (O(items) instead of O(items^2) correlated json_each).
    const extractPlanKeys=(rawJson:unknown):Set<string>=>{
      const keys=new Set<string>();
      if(typeof rawJson!=='string'||!rawJson)return keys;
      try{
        const parsed=JSON.parse(rawJson) as {creatorId?:unknown;items?:unknown};
        if(Number(parsed?.creatorId)!==batch.creatorId||!Array.isArray(parsed.items))return keys;
        for(const entry of parsed.items){
          if(entry&&typeof entry==='object'&&typeof (entry as {key?:unknown}).key==='string'){
            keys.add(String((entry as {key:string}).key));
          }
        }
      }catch{/* Malformed JSON yields empty key set. */}
      return keys;
    };
    const savedPlanRow=isDraft?undefined:(this.db.prepare('SELECT payload_json FROM archive_local_admission_plans WHERE plan_id=?').get(id) as {payload_json:string|null}|undefined);
    const confirmedBatchRow=isDraft?undefined:(this.db.prepare('SELECT confirmed_json FROM local_admission_web_batches WHERE id=?').get(id) as {confirmed_json:string|null}|undefined);
    const savedPlanKeys=extractPlanKeys(savedPlanRow?.payload_json);
    const confirmedPlanKeys=isConfirmedPlanRef(confirmedBatchRow?.confirmed_json)?savedPlanKeys:extractPlanKeys(confirmedBatchRow?.confirmed_json);
    const rows=this.db.prepare(`SELECT x.item_key,x.summary_json,x.action,i.state,i.last_error,i.work_id,i.local_work_id,l.id existing_local_id,l.post_id,
      EXISTS(SELECT 1 FROM archive_catalog_local_fulfillments f WHERE f.local_work_id=l.id AND f.state='active') fulfilled,
      CASE WHEN ?='draft' THEN x.preview_json ELSE NULL END draft_preview_json
      FROM local_admission_web_items x LEFT JOIN archive_local_admission_items i ON i.plan_id=x.batch_id AND i.item_key=x.item_key
      LEFT JOIN archive_catalog_local_works l ON l.id=i.local_work_id AND l.work_id=i.work_id WHERE x.batch_id=? ORDER BY x.position LIMIT ? OFFSET ?`).all(batch.state,id,pageSize,(page-1)*pageSize);
    const parsedSummaries = rows.map((r) => JSON.parse(String(r.summary_json)) as Summary);
    const unpackJobStatusById = new Map<
      number,
      { status: string; cleanupStatus: string; cleanupError: string | null }
    >();
    const referencedJobIds = [
      ...new Set(
        parsedSummaries
          .map((s) => s.upstreamOrigin?.unpackJobId)
          .filter((jobId): jobId is number => typeof jobId === 'number' && Number.isSafeInteger(jobId) && jobId > 0)
      )
    ];
    if (referencedJobIds.length > 0 && tableExists(this.db, 'upstream_unpack_jobs')) {
      for (let i = 0; i < referencedJobIds.length; i += 500) {
        const chunk = referencedJobIds.slice(i, i + 500);
        const ph = chunk.map(() => '?').join(',');
        const jobRows = this.db
          .prepare(`SELECT id, status, cleanup_status, cleanup_error FROM upstream_unpack_jobs WHERE id IN (${ph})`)
          .all(...chunk) as Array<{
          id: number;
          status: string;
          cleanup_status: string;
          cleanup_error: string | null;
        }>;
        for (const jr of jobRows) {
          unpackJobStatusById.set(Number(jr.id), {
            status: jr.status,
            cleanupStatus: jr.cleanup_status,
            cleanupError: jr.cleanup_error
          });
        }
      }
    }

    return {page,pageSize,total:batch.totals.total,items:rows.map((r, rowIdx)=>{
      const itemKey=String(r.item_key);
      const rowWithPlanFlags={
        ...r,
        saved_plan_item:savedPlanKeys.has(itemKey)?1:0,
        confirmed_plan_item:confirmedPlanKeys.has(itemKey)?1:0
      };
      const summary=parsedSummaries[rowIdx]!;
      if(scopeReview.has(summary.sourceRelativePath))summary.scopeReviewRequired=true;else delete summary.scopeReviewRequired;
      // Unsubmitted drafts dynamically re-evaluate active ad rules & attach lazy waiting-area preview samples
      // directly from their saved inventory: zero disk reads and zero mutations to DB / confirmed plans.
      let reevaluated=false;
      if(isDraft&&adMatcher&&r.draft_preview_json){
        const preview=JSON.parse(String(r.draft_preview_json)) as PreviewItem;
        if(summary.advertisementRulesVersion!==advertisementRulesVersion||summary.advertisementRulesSignature!==adMatcher.signature){
          recomputeDraftSummaryWithAdRules(summary,preview.manifest,adMatcher);
          reevaluated=true;
        }else if(summary.mediaManifestSignature===undefined){
          summary.mediaManifestSignature=computeMediaManifestSignature(preview.manifest,adMatcher);
        }
        summary.previewSamples=buildAdmissionPreviewSamples(id,summary.key,preview.manifest,adMatcher);
      }
      if(!reevaluated){
        summary.summary=withDerivedAdSummary(summary.summary,summary.ads,false);
      }
      const state=r.state??(batch.state==='draft'?'preview':['skip','defer'].includes(String(r.action))?r.action:'not_started');
      const currentDisposition=later.get(admissionItemIdentity(id,itemKey));
      const issue=decodeAdmissionIssue(r.last_error);
      const detail=admissionErrorDetail(r.last_error==null?null:String(r.last_error));
      const liveUnpackJob=summary.upstreamOrigin?.unpackJobId!==undefined?unpackJobStatusById.get(summary.upstreamOrigin.unpackJobId):undefined;
      const cleanup=liveUnpackJob
        ? deriveCleanupView(liveUnpackJob.cleanupStatus as UpstreamUnpackCleanupStatus, liveUnpackJob.cleanupError)
        : null;
      const upstreamOutcome=summary.upstreamOrigin&&state==='completed'?{
        fulfilled:liveUnpackJob?.status==='ingested',
        recycled:cleanup?.cleanupOutcome==='recycled',
        jobStatus:liveUnpackJob?.status??null,
        cleanupStatus:liveUnpackJob?.cleanupStatus??null,
        cleanupOutcome:cleanup?.cleanupOutcome??null,
        ...(cleanup?.cleanupTargets.processingDir==='failed'?{cleanupTargets:cleanup.cleanupTargets}:{})
      }:undefined;
      return {...summary,action:String(r.action),state,executionState:r.state??null,...this.itemNextAction(batch,rowWithPlanFlags,blocked),
        ...(upstreamOutcome?{upstreamOutcome}:{}),
        ...(issue?{executionIssue:issue}:{}),errorMessage:issue?.message??admissionErrorMessage(ownershipErrorText(detail)),
        ...(currentDisposition?{currentDisposition}:{}),
        ...(currentDisposition?.status==='completed_later'?{nextAction:'none' as const,nextActionReason:'历史批次未完成；本项已在后续批次完成，请查看后续结果。'}:{}),
        ...(currentDisposition?.status!=='completed_later'&&ownershipErrorPlan(detail)?{nextAction:'none' as const,nextActionReason:'请查看上方提示中的所属批次；这不是文件损坏审核，不要移动或删除文件。'}:{}),
        lastError:ownershipErrorText(detail),workId:r.work_id??null,localWorkId:r.local_work_id??null,postId:r.post_id??null};})};
  }
  listAdvertisementRules() {
    return new LocalAdvertisementRulesService(this.db).list();
  }
  createAdvertisementRule(raw:unknown) {
    return new LocalAdvertisementRulesService(this.db).create(raw);
  }
  updateAdvertisementRule(ruleId:number,raw:unknown) {
    return new LocalAdvertisementRulesService(this.db).update(ruleId,raw);
  }
  private collectSuspectedAds(batchIds:readonly string[]):{rulesVersion:string;scannedDirectories:number;items:SuspectedAdvertisementCandidate[]} {
    const adMatcher=loadAdvertisementRulesSnapshot(this.db);
    if(batchIds.length===0){
      return {rulesVersion:adMatcher.signature,scannedDirectories:0,items:[]};
    }
    const disabledBySizeKey=new Map<string,number>();
    if(tableExists(this.db,'local_advertisement_rules')){
      const disabledRows=this.db.prepare(
        `SELECT id, normalized_filename, file_size
         FROM local_advertisement_rules
         WHERE is_enabled = 0 AND match_mode = 'filename_size' AND file_size IS NOT NULL
         ORDER BY id ASC`
      ).all() as Array<{id:number;normalized_filename:string;file_size:number}>;
      for(const row of disabledRows){
        const key=`${row.normalized_filename}\0${Number(row.file_size)}`;
        if(!disabledBySizeKey.has(key))disabledBySizeKey.set(key,Number(row.id));
      }
    }

    type Bucket={
      filename:string;
      normalizedFilename:string;
      fileSize:number;
      directories:Set<string>;
      fileCount:number;
      sample:SuspectedAdvertisementCandidate['sample'];
    };
    const buckets=new Map<string,Bucket>();
    let scannedDirectories=0;

    for(const batchId of batchIds){
      const rows=this.db.prepare(
        `SELECT item_key, preview_json
         FROM local_admission_web_items
         WHERE batch_id = ? AND preview_json IS NOT NULL
         ORDER BY position ASC`
      ).all(batchId) as Array<{item_key:string;preview_json:string}>;
      for(const row of rows){
        let preview:PreviewItem;
        try{preview=JSON.parse(String(row.preview_json)) as PreviewItem;}catch{continue;}
        if(!Array.isArray(preview.manifest))continue;
        scannedDirectories+=1;
        const dirId=`${batchId}\0${String(row.item_key)}`;
        for(const entry of preview.manifest){
          if(entry.kind!=='image'||!Number.isFinite(entry.size)||entry.size<=0)continue;
          const normalizedRel=entry.relativePath.replaceAll('\\','/');
          if(adMatcher.isActiveAdvertisementImage(normalizedRel,entry.size))continue;
          const filename=path.posix.basename(normalizedRel);
          if(!filename)continue;
          const normalizedFilename=normalizeAdvertisementFilename(filename);
          const key=`${normalizedFilename}\0${entry.size}`;
          let bucket=buckets.get(key);
          if(!bucket){
            bucket={
              filename,
              normalizedFilename,
              fileSize:entry.size,
              directories:new Set<string>(),
              fileCount:0,
              sample:{
                batchId,
                itemKey:String(row.item_key),
                sourceRelativePath:preview.sourceRelativePath,
                relativePath:normalizedRel,
                previewUrl:buildWaitingPreviewImageUrl(batchId,String(row.item_key),normalizedRel,240)
              }
            };
            buckets.set(key,bucket);
          }
          bucket.directories.add(dirId);
          bucket.fileCount+=1;
        }
      }
    }

    const items:SuspectedAdvertisementCandidate[]=[...buckets.values()]
      .filter(bucket=>bucket.directories.size>=2)
      .sort((a,b)=>
        (b.directories.size-a.directories.size)
        ||(b.fileCount-a.fileCount)
        ||a.filename.localeCompare(b.filename,'zh-Hans-CN')
        ||(a.fileSize-b.fileSize)
      )
      .slice(0,50)
      .map(bucket=>{
        const sizeKey=`${bucket.normalizedFilename}\0${bucket.fileSize}`;
        return {
          filename:bucket.filename,
          normalizedFilename:bucket.normalizedFilename,
          fileSize:bucket.fileSize,
          directoryCount:bucket.directories.size,
          fileCount:bucket.fileCount,
          isRiskyGenericName:isRiskyGenericImageFilename(bucket.filename),
          existingDisabledRuleId:disabledBySizeKey.get(sizeKey)??null,
          sample:bucket.sample
        };
      });

    return {rulesVersion:adMatcher.signature,scannedDirectories,items};
  }
  suspectedAdsForBatch(batchId:string) {
    const batch=this.row(batchId);
    if(batch.state!=='draft'||batch.confirmed_json){
      return {rulesVersion:loadAdvertisementRulesSnapshot(this.db).signature,scannedDirectories:0,items:[] as SuspectedAdvertisementCandidate[]};
    }
    return this.collectSuspectedAds([batchId]);
  }
  suspectedAdsForCollection(collectionId:string) {
    const record=this.collectionRow(collectionId);
    if(record.state!=='draft'||record.has_confirmation){
      return {rulesVersion:loadAdvertisementRulesSnapshot(this.db).signature,scannedDirectories:0,items:[] as SuspectedAdvertisementCandidate[]};
    }
    const batchIds=this.db.prepare(
      `SELECT b.id
       FROM local_admission_web_collection_batches c
       JOIN local_admission_web_batches b ON b.id = c.batch_id
       WHERE c.collection_id = ? AND b.state = 'draft' AND b.confirmed_json IS NULL
       ORDER BY c.position ASC`
    ).all(collectionId).map(row=>String(row.id));
    return this.collectSuspectedAds(batchIds);
  }
  async previewWaitingImage(batchId:string,itemKey:string,relativePath:string,width?:number):Promise<Buffer> {
    const batch=this.row(batchId);
    if(batch.state!=='draft'||batch.confirmed_json){
      throw new WaitingPreviewImageError('仅未确认草稿支持等待区图片只读预览',409);
    }
    const row=this.db.prepare(
      'SELECT preview_json FROM local_admission_web_items WHERE batch_id = ? AND item_key = ?'
    ).get(batchId,itemKey) as {preview_json:string|null}|undefined;
    if(!row?.preview_json){
      throw new WaitingPreviewImageError('草稿项目不存在或缺少有效文件清单',404);
    }
    const preview=JSON.parse(String(row.preview_json)) as PreviewItem;
    const context=JSON.parse(batch.context_json) as Context;
    const volCtx=this.resolveVolumeContext({
      creatorId:batch.creator_id,
      targetVolumeId:context.targetVolumeId,
      requireWritable:false
    });
    if(!same(context.waitingRoot,volCtx.waitingRoot)){
      throw new WaitingPreviewImageError('等待区配置已改变，请重新核对后再查看预览',409);
    }
    return renderWaitingPreviewImage({
      batchId,
      itemKey,
      waitingRoot:volCtx.waitingRoot,
      inputRoot:batch.input_root,
      sourceRelativePath:preview.sourceRelativePath,
      manifest:preview.manifest,
      relativePath,
      width
    });
  }
  private itemNextAction(batch:ReturnType<LocalAdmissionWebService['get']>,item:Record<string,unknown>,blocked:string|null):NextAction {
    const none=(nextActionReason:string):NextAction=>({nextAction:'none',nextActionReason});
    if(item.state==='completed')return none('此项目已完成，无需重复处理。');
    if(blocked)return none(blocked);
    if(batch.state==='draft')return none('尚未确认，请在预览中核对选择。');
    if(item.action==='skip')return none('此项目已明确跳过。');
    const issue=decodeAdmissionIssue(item.last_error);
    if(issue?.kind==='dependency')return none(issue.message);
    const activeReview=this.db.prepare(`SELECT id,owner_pid,updated_at FROM local_review_web_sessions
      WHERE target_key=? AND status IN ('preparing','submitted','running')`).all(`admission:${batch.id}:${String(item.item_key)}`);
    if(activeReview.some(row=>{
      const pid=row.owner_pid==null?null:Number(row.owner_pid);
      const sidecar=readReviewSessionOwnerIdentity(this.db,String(row.id));
      const matched=sidecar&&sidecar.pid===pid?sidecar:null;
      return isLockOwnerAlive({
        pid,
        processStartTimeMs:matched?.processStartTimeMs??null,
        hostname:matched?.hostname??null,
        acquiredAt:matched?.acquiredAt??null,
        heartbeatAt:matched?.heartbeatAt??String(row.updated_at??'')
      });
    }))return none('原项目的文件审核仍在执行，请等待完成。');
    if(item.state==null){
      if(item.confirmed_plan_item)return {nextAction:'resume_plan',nextActionReason:'本项属于原确认计划但尚未执行，请核对暂停原因后继续原计划。'};
      if(!batch.collectionId)return {nextAction:'prepare_preview',nextActionReason:'此项目没有执行记录，可为尚未执行的目录准备新预览。'};
      return none(item.action==='defer'?'此项目已暂缓，原集中确认未包含执行计划。':'尚未建立执行记录；请核对集中导入的原范围与失败原因。');
    }
    if(!item.saved_plan_item||!item.confirmed_plan_item)return none('原计划或项目记录不完整，不能推断恢复方式。');
    if(item.state!=='planned'&&(!item.existing_local_id||!item.work_id))return none('原项目的本地作品关联不完整，不能推断恢复方式。');
    if(issue?.kind!=='system'&&item.state==='files_verified'&&item.existing_local_id&&item.work_id&&item.post_id==null&&!item.fulfilled)
      return {nextAction:'review_files',nextActionReason:issue?.kind==='review'?'文件移动已核验且尚未关联图集，可进入原项目的文件审核。':'文件已移动但索引未完成，可检查原项文件；具体失败原因仍待核对。'};
    if(['planned','move_intent','files_verified','indexed'].includes(String(item.state))&&batch.state!=='completed')
      return {nextAction:'resume_plan',nextActionReason:batch.collectionId?'可继续原集中确认计划，已完成项目会沿用原执行记录。':'可从现有执行记录继续原确认计划。'};
    return none('当前记录不支持网页文件审核或自动推断下一步。');
  }
  async repreview(id:string,keys?:string[]) {
    shutdownCoordinator.assertNotDraining('local admission repreview');
    this.assertStandalone(id);
    const batch=this.row(id);if(['running','queued'].includes(this.effectiveState(batch)))throw new AdmissionWebError('执行中不能重新预览');
    const context=JSON.parse(batch.context_json) as Context;
    const items=this.db.prepare(`SELECT x.item_key,x.summary_json,x.action,i.state FROM local_admission_web_items x LEFT JOIN archive_local_admission_items i
      ON i.plan_id=x.batch_id AND i.item_key=x.item_key WHERE x.batch_id=? ORDER BY position`).all(id);
    const selected=items.filter(r=>keys?keys.includes(String(r.item_key)):r.action==='defer');
    this.assertNotCompletedLater(id,selected.map(row=>String(row.item_key)));
    if(!selected.length||selected.some(r=>r.state))throw new AdmissionWebError('已开始移动的作品只能继续原计划；请选择尚未执行的项目重新预览');
    if(keys&&selected.length!==new Set(keys).size)throw new AdmissionWebError('选择项不属于本批次');
    const next=await this.preview({creatorId:batch.creator_id,parent:context.parent,directories:selected.map(r=>(JSON.parse(String(r.summary_json)) as Summary).sourceRelativePath),
      ...(context.targetVolumeId?{targetVolumeId:context.targetVolumeId}:{}),
      ...(batch.source_evidence_id?{sourceEvidenceId:batch.source_evidence_id}:{})});
    const resolvedConfirmedJson=resolveBatchConfirmedPlanJson(this.db,id,batch.confirmed_json);
    const previous=resolvedConfirmedJson?admissionPlanSchema.safeParse(JSON.parse(resolvedConfirmedJson)):null;
    if(previous?.success){
      const nextContext=JSON.parse(this.row(next.id).context_json) as Context;
      const nextItems=this.db.prepare('SELECT item_key,preview_json,summary_json FROM local_admission_web_items WHERE batch_id=?').all(next.id);
      const matching=new Map<string,{item:PreviewItem;summary:Summary}>();
      for(const row of nextItems)if(row.preview_json){const item=JSON.parse(String(row.preview_json)) as PreviewItem;
        const old=previous.data.items.find(i=>i.sourceRelativePath===item.sourceRelativePath);
        if(old&&!item.review.conflicts.length&&hash(old.manifest)===hash(item.manifest))matching.set(old.key,{item,summary:JSON.parse(String(row.summary_json)) as Summary});}
      const eligible=(old:AdmissionPlan['items'][number]):boolean=>{
        if(!matching.has(old.key))return false;
        if(old.identity.kind==='existing'&&(!old.identity.workId||context.workFacts[String(old.identity.workId)]!==nextContext.workFacts[String(old.identity.workId)]))return false;
        if(old.acceptVersions.some(a=>context.sourceFacts[String(a.sourceWorkId)]!==nextContext.sourceFacts[String(a.sourceWorkId)]))return false;
        const identity=old.identity;
        return identity.kind!=='same-as'||eligible(previous.data.items.find(i=>i.key===identity.itemKey)!);
      };
      for(const old of previous.data.items)if(eligible(old)){
        const {item,summary}=matching.get(old.key)!;const identity=old.identity;
        if(identity.kind==='existing'){
          const candidate=this.workChoice(identity.workId!,batch.creator_id);
          if(!candidate)continue;
          if(!summary.candidates.some(c=>c.workId===candidate.workId))summary.candidates.push(candidate);
        }
        const activeAdPaths=new Set(summary.ads.map(ad=>ad.relativePath));
        const carriedApprovedAds=old.approvedAds.filter(relPath=>activeAdPaths.has(relPath));
        summary.suggestedAction={key:item.key,action:identity.kind,displayTitle:old.displayTitle,primary:old.primary,approvedAds:carriedApprovedAds,
          acceptSourceIds:old.acceptVersions.map(a=>a.sourceWorkId),reason:old.reason,
          ...(identity.kind==='existing'?{workId:identity.workId}:identity.kind==='same-as'?{sameAsKey:matching.get(identity.itemKey)!.item.key}:{})};
        this.db.prepare('UPDATE local_admission_web_items SET summary_json=? WHERE batch_id=? AND item_key=?').run(JSON.stringify(summary),next.id,item.key);
      }
    }
    return {...this.get(next.id),items:this.items(next.id).items};
  }
  private collectionRow(id:string) {
    const row=this.db.prepare(`SELECT id,state,created_at,updated_at,error,owner_pid,owner_token,confirmed_json IS NOT NULL has_confirmation
      FROM local_admission_web_collections WHERE id=?`).get(id) as (Omit<Collection,'confirmed_json'>&{has_confirmation:number})|undefined;
    if(!row)throw new AdmissionWebError('集中导入不存在',404);return row;
  }
  collection(id:string,completedLater?:Map<string,CurrentAdmissionDisposition>) {
    const row=this.collectionRow(id);
    const children=this.db.prepare(`SELECT b.id,json_extract(b.context_json,'$.parent') parent FROM local_admission_web_collection_batches c
      JOIN local_admission_web_batches b ON b.id=c.batch_id WHERE c.collection_id=? ORDER BY c.position`).all(id);
    const later=completedLater??laterAdmissionCompletions(this.db,children.map(child=>String(child.id)));
    const batches=children.map(child=>({...this.get(String(child.id),later),parent:String(child.parent)}));
    const currentTotals={completedLater:0,pending:0,unresolved:0};
    for(const child of batches)for(const key of ['completedLater','pending','unresolved'] as const)currentTotals[key]+=child.currentTotals[key];
    const totals={creators:batches.length,total:0,selected:0,completed:0,skipped:0,deferred:0,review:0,dependency:0,unstarted:0,failedCreators:0};
    for(const child of batches){for(const key of ['total','selected','completed','skipped','deferred','review','dependency','unstarted'] as const)totals[key]+=child.totals[key];
      if(['needs_review','failed','interrupted'].includes(child.state))totals.failedCreators++;}
    const state=row.has_confirmation&&batches.length&&batches.every(b=>b.state==='completed')?'completed':this.effectiveState(row);
    const previous=this.db.prepare(`SELECT json_extract(b.context_json,'$.previousCollectionId') previous_id
      FROM local_admission_web_collection_batches c JOIN local_admission_web_batches b ON b.id=c.batch_id
      WHERE c.collection_id=? AND json_extract(b.context_json,'$.previousCollectionId') IS NOT NULL LIMIT 1`).get(id);
    const next=this.db.prepare(`SELECT DISTINCT c.collection_id FROM local_admission_web_collection_batches c
      JOIN local_admission_web_batches b ON b.id=c.batch_id WHERE json_valid(b.context_json) AND json_extract(b.context_json,'$.previousCollectionId')=? ORDER BY c.collection_id`).all(id);
    const refresh=this.db.prepare(`SELECT json_extract(b.context_json,'$.directoryRefresh') report
      FROM local_admission_web_collection_batches c JOIN local_admission_web_batches b ON b.id=c.batch_id
      WHERE c.collection_id=? AND json_extract(b.context_json,'$.directoryRefresh') IS NOT NULL LIMIT 1`).get(id);
    return {id,state,createdAt:row.created_at,updatedAt:row.updated_at,error:state==='completed'?null:row.error,errorMessage:state==='completed'?null:admissionErrorMessage(row.error),totals,currentTotals,batches,remainingCount:row.has_confirmation?this.remainingItems(id,later).length:0,
      ...(state==='completed' && row.owner_token && ownerAlive(row.owner_pid,row.owner_token,row.updated_at) ? {finalizing:true} : {}),
      ...(refresh?{directoryRefresh:JSON.parse(String(refresh.report)) as DirectoryRefresh}:{}),
      previousCollectionId:previous?String(previous.previous_id):null,nextCollectionIds:next.map(child=>String(child.collection_id))};
  }
  collections(page=1) {
    page=Math.max(1,page);const pageSize=20,total=Number(this.db.prepare('SELECT COUNT(*) n FROM local_admission_web_collections').get()!.n);
    const ids=this.db.prepare('SELECT id FROM local_admission_web_collections ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?').all(pageSize,(page-1)*pageSize).map(row=>String(row.id));
    const batchIds=this.db.prepare('SELECT batch_id FROM local_admission_web_collection_batches WHERE collection_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)).map(row=>String(row.batch_id));
    const later=laterAdmissionCompletions(this.db,batchIds);
    return {page,pageSize,total,items:ids.map(id=>this.collection(id,later))};
  }
  collectionScope(id:string) {
    this.collectionRow(id);
    // Saved scope only: reopening the range picker never inventories the disk
    // and does not silently include newly added or renamed directories.
    const children=this.db.prepare(`SELECT b.id,b.creator_id,b.source_evidence_id,json_extract(b.context_json,'$.parent') parent,json_extract(b.context_json,'$.targetVolumeId') target_volume_id
      FROM local_admission_web_collection_batches c JOIN local_admission_web_batches b ON b.id=c.batch_id
      WHERE c.collection_id=? ORDER BY c.position`).all(id);
    const includeMultiVolume = hasSecondaryVolumeData(this.db);
    const dirsByBatchId = new Map<string, string[]>();
    if (children.length > 0) {
      const itemRows = this.db.prepare(
        `SELECT i.batch_id, json_extract(i.summary_json, '$.sourceRelativePath') AS source_relative_path
         FROM local_admission_web_collection_batches c
         JOIN local_admission_web_items i ON i.batch_id = c.batch_id
         WHERE c.collection_id = ?
         ORDER BY c.position, i.position`
      ).all(id) as Array<{ batch_id: string; source_relative_path: string }>;
      for (const row of itemRows) {
        const list = dirsByBatchId.get(row.batch_id);
        if (list) list.push(String(row.source_relative_path));
        else dirsByBatchId.set(row.batch_id, [String(row.source_relative_path)]);
      }
    }
    return {scopes:children.map(child=>({creatorId:Number(child.creator_id),parent:String(child.parent),
      directories:dirsByBatchId.get(String(child.id)) ?? [],
      acceptExistingVersion:true,...(child.target_volume_id==null||(!includeMultiVolume&&Number(child.target_volume_id)===PRIMARY_VOLUME_ID)?{}:{targetVolumeId:Number(child.target_volume_id)}),...(child.source_evidence_id==null?{}:{sourceEvidenceId:Number(child.source_evidence_id)})}))};
  }
  private assertDraftCollection(id:string) {
    const record=this.collectionRow(id);
    if(record.state!=='draft'||record.has_confirmation||record.owner_pid!==null||record.owner_token!==null)
      throw new AdmissionWebError('集中导入已有确认或正在执行，不能重新预览；请继续原集合');
    const changed=this.db.prepare(`SELECT b.id FROM local_admission_web_collection_batches c JOIN local_admission_web_batches b ON b.id=c.batch_id
      WHERE c.collection_id=? AND (b.state<>'draft' OR b.confirmed_json IS NOT NULL OR b.owner_pid IS NOT NULL OR b.owner_token IS NOT NULL) LIMIT 1`).get(id);
    if(changed)throw new AdmissionWebError('集中导入子批次已有确认或正在执行，不能重新预览；请继续原集合');
  }
  private async prepareCollectionPreview(raw:unknown) {
    const {scopes}=collectionPreviewSchema.parse(raw);
    if(new Set(scopes.map(s=>s.creatorId)).size!==scopes.length)throw new AdmissionWebError('同一规范博主本次只能选择一个父目录；多个别名目录请分别预览，不能静默合并或漏项',400);
    if(new Set(scopes.map(s=>process.platform==='win32'?s.parent.toLowerCase():s.parent)).size!==scopes.length)throw new AdmissionWebError('同一父目录不能重复分配给多位博主',400);
    const prepared:PreparedPreview[]=[];
    for(const scope of scopes)prepared.push(await this.preparePreview(scope));
    return prepared;
  }
  private publishCollectionPreview(prepared:PreparedPreview[],previousId?:string,remainingSignature?:string,requireIdle=false) {
    const id=randomUUID(),stamp=now();this.db.exec('BEGIN IMMEDIATE');
    try{
      if(requireIdle){this.assertIdle();for(const child of prepared)this.assertCreatorIdle(child.scope.creatorId);}
      // Another request may confirm while the selected manifests are read.
      // Recheck under the same transaction that publishes the new draft.
      if(previousId){
        this.assertCollectionScopeNotCompletedLater(previousId,prepared.map(child=>child.scope));
        if(remainingSignature===undefined)this.assertDraftCollection(previousId);
        else {
          this.assertRemainingIdle(previousId);
          const existing=this.remainingDraft(previousId);
          if(existing){this.db.exec('COMMIT');return this.collection(existing);}
          if(hash(this.remainingItems(previousId))!==remainingSignature)throw new AdmissionWebError('剩余范围已变化，请刷新后重新核对');
        }
      }
      this.db.prepare("INSERT INTO local_admission_web_collections(id,state,created_at,updated_at) VALUES(?,'draft',?,?)").run(id,stamp,stamp);
      for(const [position,child] of prepared.entries()){
        // Draft lineage is published with its children; original confirmations stay immutable.
        this.savePreview(previousId?{...child,context:{...child.context,previousCollectionId:previousId}}:child);
        this.db.prepare('INSERT INTO local_admission_web_collection_batches VALUES(?,?,?)').run(id,child.id,position);
      }
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
    return this.collection(id);
  }
  async previewCollection(raw:unknown) {
    shutdownCoordinator.assertNotDraining('local admission collection preview');
    assertStoragePersistentWritable(storageService, 'local admission collection preview');
    return this.publishCollectionPreview(await this.prepareCollectionPreview(raw));
  }
  async repreviewCollection(id:string,raw:unknown={}) {
    shutdownCoordinator.assertNotDraining('local admission collection repreview');
    assertStoragePersistentWritable(storageService, 'local admission collection repreview');
    const request=collectionRepreviewSchema.parse(raw);this.assertDraftCollection(id);
    if(!request.refreshDirectories)this.assertCollectionScopeNotCompletedLater(id,request.scopes??this.collectionScope(id).scopes);
    const prepared=request.refreshDirectories?await this.refreshCollectionDirectories(id):await this.prepareCollectionPreview(request.scopes?{scopes:request.scopes}:this.collectionScope(id));
    const lineage=this.db.prepare(`SELECT json_extract(b.context_json,'$.remainingFromCollectionId') origin,json_extract(b.context_json,'$.remainingSourceSignature') signature FROM local_admission_web_collection_batches c
      JOIN local_admission_web_batches b ON b.id=c.batch_id WHERE c.collection_id=? AND json_extract(b.context_json,'$.remainingFromCollectionId') IS NOT NULL LIMIT 1`).get(id);
    if(lineage)for(const child of prepared){child.context.remainingFromCollectionId=String(lineage.origin);child.context.remainingSourceSignature=String(lineage.signature);}
    return this.publishCollectionPreview(prepared,id,undefined,request.refreshDirectories===true);
  }
  private async refreshCollectionDirectories(id:string):Promise<PreparedPreview[]> {
    this.assertIdle();
    const report:DirectoryRefresh={added:[],removed:[],warnings:[]};
    const prepared:PreparedPreview[]=[];
    const empty:PreparedPreview[]=[];
    const observations:{inputRoot:string;waitingRoot:string;galleryRoot:string;entries:Awaited<ReturnType<LocalAdmissionWebService['refreshEntries']>>}[]=[];
    const normalize=(name:string)=>process.platform==='win32'?name.toLowerCase():name;
    for(const scope of this.collectionScope(id).scopes){
      this.assertCreatorIdle(scope.creatorId);
      const old=this.db.prepare(`SELECT b.id,b.input_root,b.context_json FROM local_admission_web_collection_batches c
        JOIN local_admission_web_batches b ON b.id=c.batch_id WHERE c.collection_id=? AND b.creator_id=?`).get(id,scope.creatorId)!;
      const context=JSON.parse(String(old.context_json)) as Context;
      const unresolvedScope=this.scopeReviewPaths(String(old.id));
      const volCtx=this.resolveVolumeContext({creatorId:scope.creatorId,targetVolumeId:context.targetVolumeId});
      const inputRoot=path.join(volCtx.waitingRoot,scope.parent);
      if(!same(inputRoot,String(old.input_root))||!same(volCtx.waitingRoot,context.waitingRoot))
        throw new AdmissionWebError('等待区设置已改变，请从选择范围核对原目录，不能自动改用新位置');
      const later=laterAdmissionCompletions(this.db,[String(old.id)]);
      const covered=new Set(this.db.prepare("SELECT item_key,json_extract(summary_json,'$.sourceRelativePath') relative FROM local_admission_web_items WHERE batch_id=?").all(old.id)
        .filter(row=>later.get(admissionItemIdentity(String(old.id),String(row.item_key)))?.status==='completed_later').map(row=>normalize(String(row.relative))));
      if(scope.directories.length&&scope.directories.every(name=>covered.has(normalize(name)))){
        report.warnings.push(`${scope.parent}：原范围已在后续批次完成，未重新读取或加入本次核对。`);continue;
      }
      const observed=await this.refreshEntries(inputRoot,volCtx.waitingRoot,volCtx.galleryRoot);observations.push({inputRoot,waitingRoot:volCtx.waitingRoot,galleryRoot:volCtx.galleryRoot,entries:observed});
      const entries=observed??[],byName=new Map(entries.map(entry=>[normalize(entry.name),entry]));
      if(observed===null)report.warnings.push(`${scope.parent}：等待区父目录已不存在，原预览保留；本次没有移动或删除文件。`);
      const selected=new Set(scope.directories.map(normalize));
      const known=new Set(context.knownSiblingDirectories?.map(normalize)??[]);
      const retained=scope.directories.filter(name=>byName.has(normalize(name))&&!covered.has(normalize(name)));
      const reserved=new Set<string>();
      for(const row of this.db.prepare(`SELECT json_extract(i.summary_json,'$.sourceRelativePath') relative
        FROM local_admission_web_batches b JOIN local_admission_web_items i ON i.batch_id=b.id
        WHERE b.confirmed_json IS NOT NULL AND i.action<>'defer' AND lower(b.input_root)=lower(?)`).all(inputRoot))reserved.add(normalize(String(row.relative)));
      for(const row of this.db.prepare(`SELECT json_extract(j.value,'$.sourceRelativePath') relative FROM archive_local_admission_plans p,json_each(p.payload_json,'$.items') j
        WHERE json_valid(p.payload_json)
          AND NOT EXISTS(SELECT 1 FROM local_admission_web_batches b WHERE b.id=p.plan_id)
          AND lower(json_extract(p.payload_json,'$.inputRoot'))=lower(?)`).all(inputRoot))reserved.add(normalize(String(row.relative)));
      const discovered=entries.filter(entry=>entry.directory&&!selected.has(normalize(entry.name))&&!known.has(normalize(entry.name)));
      const added=discovered.filter(entry=>!reserved.has(normalize(entry.name)));
      if(discovered.length!==added.length)report.warnings.push(`${scope.parent}：已由其他确认计划占用或已跳过的目录未自动加入，请从原记录处理。`);
      for(const name of scope.directories)if(!byName.has(normalize(name)))report.removed.push({creatorId:scope.creatorId,parent:scope.parent,name});
      for(const entry of added)report.added.push({creatorId:scope.creatorId,parent:scope.parent,name:entry.name});
      if(entries.some(entry=>entry.link&&!selected.has(normalize(entry.name))))report.warnings.push(`${scope.parent}：目录链接未加入核对范围。`);
      if(added.length&&!context.knownSiblingDirectories)report.warnings.push(`${scope.parent}：旧预览未记录完整父目录范围，新发现的 ${added.length} 个目录先暂缓，请核对是否属于本批拆分后的作品。`);
      if(!retained.length&&!added.length){
        // Keep a zero-item child so the persisted empty preview retains lineage
        // and the removal report without rewriting the historical draft.
        empty.push({id:randomUUID(),scope:{...scope,directories:[]},inputRoot,
          context:{...context,workFacts:{},sourceFacts:{},knownSiblingDirectories:entries.filter(entry=>entry.directory).map(entry=>entry.name)},
          items:[],titleCandidates:new LocalAdmissionTitleCandidates(this.db,scope.creatorId)});
        continue;
      }
      const child=await this.preparePreview({...scope,directories:[...retained,...added.map(entry=>entry.name)]});
      if(hash(entries)!==hash(await this.siblingEntries(inputRoot)))throw new AdmissionWebError('重新读取期间目录范围发生变化，请待整理结束后重试；原草稿保持');
      for(const item of child.items)if(unresolvedScope.has(item.summary.sourceRelativePath)||!context.knownSiblingDirectories&&added.some(entry=>entry.name===item.summary.sourceRelativePath)){
        item.summary.scopeReviewRequired=true;
        item.summary.suggestedAction={key:item.summary.key,action:'defer',reason:legacyScopeReviewReason};
      }
      prepared.push(child);
    }
    if(!prepared.length)prepared.push(...empty);
    if(!prepared.length)throw new AdmissionWebError('本批博主下没有可核对的作品目录，原草稿保留；请先完成目录整理或调整导入范围');
    for(const observation of observations)if(hash(observation.entries)!==hash(await this.refreshEntries(observation.inputRoot,observation.waitingRoot,observation.galleryRoot)))
      throw new AdmissionWebError('重新读取期间目录范围发生变化，请待整理结束后重试；原草稿保持');
    this.assertIdle();for(const child of prepared)this.assertCreatorIdle(child.scope.creatorId);
    prepared[0]!.context.directoryRefresh=report;
    return prepared;
  }
  private async refreshEntries(inputRoot:string,waitingRoot=this.storedPrimaryWaitingRoot(),galleryRoot=this.galleryRoot) {
    const root=await this.validateRoot(waitingRoot,galleryRoot);
    if(!same(path.dirname(inputRoot),root))throw new AdmissionWebError('等待区范围已改变，请重新选择目录');
    try{await fs.lstat(inputRoot);}catch(error){
      if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
      // A missing child is a scope change, not proof that a disconnected root
      // or inaccessible drive is an empty waiting area.
      await this.validateRoot(waitingRoot,galleryRoot);return null;
    }
    await strictDirectory(inputRoot);await assertPathInsideLocalIngestRoot(root,inputRoot,{directChild:true});
    return this.siblingEntries(inputRoot);
  }
  private remainingItems(id:string,completedLater?:Map<string,CurrentAdmissionDisposition>) {
    // DB-only projection: progress reads never re-inventory files or parse full manifests.
    const ids=this.db.prepare('SELECT batch_id FROM local_admission_web_collection_batches WHERE collection_id=?').all(id).map(row=>String(row.batch_id));
    const later=completedLater??laterAdmissionCompletions(this.db,ids),partiallyCovered=[...later].some(([key,value])=>value.status==='completed_later'&&ids.includes(JSON.parse(key)[0]));
    const rows=this.db.prepare(`SELECT b.id batch_id,b.creator_id,b.input_root,b.source_evidence_id,json_extract(b.context_json,'$.parent') parent,i.item_key,
      json_extract(i.summary_json,'$.sourceRelativePath') relative,json_extract(i.summary_json,'$.targetPath') target
      FROM local_admission_web_collection_batches c JOIN local_admission_web_batches b ON b.id=c.batch_id
      JOIN local_admission_web_items i ON i.batch_id=b.id
      WHERE c.collection_id=? AND i.action<>'skip'
        AND (i.action='defer' AND NOT EXISTS(SELECT 1 FROM archive_local_admission_items a WHERE a.plan_id=b.id AND a.item_key=i.item_key)
          OR ? AND EXISTS(SELECT 1 FROM archive_local_admission_items a WHERE a.plan_id=b.id AND a.item_key=i.item_key
            AND a.state='planned' AND a.work_id IS NULL AND a.local_work_id IS NULL))
      ORDER BY c.position,i.position`).all(id,partiallyCovered?1:0);
    if(!rows.length)return [];
    const reserved=new Set<string>();
    const key=(root:string,relative:string)=>{const resolved=path.resolve(root,relative);return process.platform==='win32'?resolved.toLowerCase():resolved;};
    // Retain the original "target already registered" safeguard, but scope it to
    // these exact destinations instead of reading every later LocalWork.
    const laterLocalTargets=new Set(this.db.prepare(`SELECT l.absolute_path FROM archive_catalog_local_works l
      WHERE l.absolute_path IN (SELECT value FROM json_each(?)) AND l.is_active=1 AND l.work_id IS NOT NULL
        AND julianday(l.created_at)>julianday((SELECT created_at FROM local_admission_web_collections WHERE id=?))`)
      .all(JSON.stringify(rows.map(row=>String(row.target??''))),id).map(row=>key(String(row.absolute_path),'.')));
    for(const root of new Set(rows.map(row=>String(row.input_root)))){
      for(const other of this.db.prepare(`SELECT b.input_root,json_extract(i.summary_json,'$.sourceRelativePath') relative
        FROM local_admission_web_batches b JOIN local_admission_web_items i ON i.batch_id=b.id
        WHERE b.confirmed_json IS NOT NULL AND i.action<>'defer' AND lower(b.input_root)=lower(?)
          AND NOT EXISTS(SELECT 1 FROM local_admission_web_collection_batches c WHERE c.collection_id=? AND c.batch_id=b.id)`).all(root,id))reserved.add(key(String(other.input_root),String(other.relative)));
      // CLI plans may exist without any web batch. Only project exact paths from the saved plan.
      for(const other of this.db.prepare(`SELECT json_extract(p.payload_json,'$.inputRoot') input_root,json_extract(j.value,'$.sourceRelativePath') relative
        FROM archive_local_admission_plans p,json_each(p.payload_json,'$.items') j
        WHERE json_valid(p.payload_json)
          AND NOT EXISTS(SELECT 1 FROM local_admission_web_batches b WHERE b.id=p.plan_id)
          AND lower(json_extract(p.payload_json,'$.inputRoot'))=lower(?)`).all(root))reserved.add(key(String(other.input_root),String(other.relative)));
    }
    return rows.map(row=>({batchId:String(row.batch_id),creatorId:Number(row.creator_id),inputRoot:String(row.input_root),sourceEvidenceId:row.source_evidence_id==null?undefined:Number(row.source_evidence_id),
      context:{parent:String(row.parent)},summary:{key:String(row.item_key),sourceRelativePath:String(row.relative),targetPath:String(row.target??'')}}))
      .filter(row=>!reserved.has(key(row.inputRoot,row.summary.sourceRelativePath))&&later.get(admissionItemIdentity(row.batchId,row.summary.key))?.status!=='completed_later'
        &&(!row.summary.targetPath||!laterLocalTargets.has(key(row.summary.targetPath,'.'))));
  }
  private assertRemainingIdle(id:string) {
    const row=this.collectionRow(id);
    if(!row.has_confirmation)throw new AdmissionWebError('未确认批次请在原集中核对页面继续');
    if(ownerAlive(row.owner_pid,row.owner_token,row.updated_at))throw new AdmissionWebError('集中导入仍有活动执行所有者');
    for(const child of this.db.prepare(`SELECT b.owner_pid,b.owner_token,b.updated_at FROM local_admission_web_collection_batches c JOIN local_admission_web_batches b ON b.id=c.batch_id WHERE c.collection_id=?`).all(id))
      if(ownerAlive(child.owner_pid==null?null:Number(child.owner_pid),child.owner_token==null?null:String(child.owner_token),String(child.updated_at??'')))throw new AdmissionWebError('子批次仍有活动执行所有者');
    this.assertIdle();
  }
  private remainingDraft(id:string):string|null {
    const signature=this.remainingSignature(id);
    const candidates=this.db.prepare(`SELECT DISTINCT c.id,c.created_at FROM local_admission_web_collections c
      JOIN local_admission_web_collection_batches cb ON cb.collection_id=c.id JOIN local_admission_web_batches b ON b.id=cb.batch_id
      WHERE c.state='draft' AND c.confirmed_json IS NULL AND c.owner_pid IS NULL
        AND json_extract(b.context_json,'$.remainingFromCollectionId')=? AND json_extract(b.context_json,'$.remainingSourceSignature')=?
        AND NOT EXISTS(SELECT 1 FROM local_admission_web_batches next WHERE json_valid(next.context_json) AND json_extract(next.context_json,'$.previousCollectionId')=c.id)
      ORDER BY c.created_at DESC,c.id DESC`).all(id,signature);
    for(const candidate of candidates){try{this.assertDraftCollection(String(candidate.id));return String(candidate.id);}catch{/* a child has already been confirmed */}}
    return null;
  }
  private remainingSignature(id:string) {return hash(this.remainingItems(id).map(row=>[row.batchId,row.summary.key,row.inputRoot,row.summary.sourceRelativePath]));}
  async remainingCollection(id:string) {
    shutdownCoordinator.assertNotDraining('local admission remaining collection');
    assertStoragePersistentWritable(storageService, 'local admission remaining collection');
    this.assertRemainingIdle(id);
    const remaining=this.remainingItems(id);if(!remaining.length)throw new AdmissionWebError('没有尚未执行的暂缓项；已开始项请继续原确认计划');
    const sourceSignature=hash(remaining.map(row=>[row.batchId,row.summary.key,row.inputRoot,row.summary.sourceRelativePath]));
    const existing=this.remainingDraft(id);if(existing)return this.collection(existing);
    const scopes=new Map<string,z.infer<typeof webPreviewSchema>>();
    for(const item of remaining){
      this.assertCreatorIdle(item.creatorId);
      const originCtx=JSON.parse(this.row(item.batchId).context_json) as Context;
      const volCtx=this.resolveVolumeContext({creatorId:item.creatorId,targetVolumeId:originCtx.targetVolumeId});
      if(!same(path.join(volCtx.waitingRoot,item.context.parent),item.inputRoot))throw new AdmissionWebError('等待区设置已改变，请从选择范围核对原目录，不能自动改用新位置');
      if(!scopes.has(item.batchId))scopes.set(item.batchId,{creatorId:item.creatorId,parent:item.context.parent,directories:[],sourceEvidenceId:item.sourceEvidenceId,acceptExistingVersion:true,...(originCtx.targetVolumeId?{targetVolumeId:originCtx.targetVolumeId}:{})});
      scopes.get(item.batchId)!.directories.push(item.summary.sourceRelativePath);
    }
    const prepared=await this.prepareCollectionPreview({scopes:[...scopes.values()]});
    const confirmation=JSON.parse(String(this.db.prepare('SELECT confirmed_json FROM local_admission_web_collections WHERE id=?').get(id)!.confirmed_json)) as z.infer<typeof collectionExecuteSchema>;
    for(const child of prepared){
      child.context.remainingFromCollectionId=id;
      child.context.remainingSourceSignature=sourceSignature;
      const origin=remaining.find(row=>row.creatorId===child.scope.creatorId)!;
      // Keep the original exclusion boundary, including legacy drafts with no inventory.
      const originalContext=JSON.parse(this.row(origin.batchId).context_json) as Context;
      child.context.knownSiblingDirectories=originalContext.knownSiblingDirectories;
      for(const item of child.items){
        const old=remaining.find(row=>row.creatorId===child.scope.creatorId&&row.summary.sourceRelativePath===item.summary.sourceRelativePath);
        const decision=confirmation.batches?.find(batch=>batch.batchId===old?.batchId)?.actions.find(action=>action.key===old?.summary.key);
        if(decision?.reason)item.summary.suggestedAction={key:item.summary.key,action:'defer',reason:decision.reason};
      }
    }
    return this.publishCollectionPreview(prepared,id,hash(remaining));
  }
  private async cleanupParent(batchId:string,assertIdle:()=>void) {
    const batch=this.row(batchId),context=JSON.parse(batch.context_json) as Context;
    if(this.get(batchId).state!=='completed'||this.get(batchId).totals.completed===0)return;
    const result=await recycleEmptyAdmissionParent({waitingRoot:context.waitingRoot,parentPath:batch.input_root,assertIdle});
    // Cleanup has a separate outcome, never rewrites the confirmed plan or a completed item.
    if(result.status==='not_applicable'&&context.parentCleanup?.status==='recycled')return;
    this.db.prepare('UPDATE local_admission_web_batches SET context_json=? WHERE id=?').run(JSON.stringify({...context,parentCleanup:result}),batchId);
  }
  private async finalizeParent(batchId:string,assertIdle:()=>void) {
    try{await this.cleanupParent(batchId,assertIdle);}
    catch(error){console.error('[local-admission-web] empty parent cleanup record failed; admission remains completed:',message(error));}
  }
  async cleanupEmptyParents(id:string) {
    shutdownCoordinator.assertNotDraining('local admission parent cleanup');
    assertStoragePersistentWritable(storageService, 'local admission parent cleanup');
    this.assertRemainingIdle(id);
    await runAdmissionCollectionExclusive(this.db,async()=>{
      for(const child of this.db.prepare('SELECT batch_id FROM local_admission_web_collection_batches WHERE collection_id=? ORDER BY position').all(id))
        await this.cleanupParent(String(child.batch_id),()=>{this.assertIdle(undefined,undefined,true);this.assertCreatorIdle(this.row(String(child.batch_id)).creator_id);});
    });
    return this.collection(id);
  }
  private collectionRequest(key:string,id:string,kind:string,payload:unknown) {
    const row=this.db.prepare('SELECT * FROM local_admission_web_collection_requests WHERE request_key=?').get(key);
    if(!row)return false;
    if(row.collection_id!==id||row.kind!==kind||row.payload_hash!==hash(payload))throw new AdmissionWebError('集中请求键已用于另一份确认，请重试原请求');
    return true;
  }
  async executeCollection(id:string,raw:unknown) {
    shutdownCoordinator.assertNotDraining('local admission collection execution');
    assertStoragePersistentWritable(storageService, 'local admission collection execution');
    const request=collectionExecuteSchema.parse(raw);if(this.collectionRequest(request.requestKey,id,'execute',request))return this.collection(id);
    const record=this.collectionRow(id);if(record.state!=='draft'||record.has_confirmation)throw new AdmissionWebError('集中确认已保存，请继续原集合');
    this.assertIdle();
    const children=this.db.prepare('SELECT batch_id FROM local_admission_web_collection_batches WHERE collection_id=? ORDER BY position').all(id);
    if(!children.length||!this.db.prepare(`SELECT 1 FROM local_admission_web_items i JOIN local_admission_web_collection_batches c ON c.batch_id=i.batch_id WHERE c.collection_id=? LIMIT 1`).get(id))
      throw new AdmissionWebError('已无待入库目录，无需提交；原预览与历史记录保留。');
    const requested=new Map(request.batches.map(child=>[child.batchId,child]));
    if(requested.size!==request.batches.length||requested.size!==children.length||children.some(row=>!requested.has(String(row.batch_id))))throw new AdmissionWebError('集中确认必须覆盖本集合所有博主批次',400);
    const prepared:PreparedExecution[]=[],targets=new Set<string>();
    try{for(const row of children){
      const child=requested.get(String(row.batch_id))!,{batchId,...options}=child;
      const input=webExecuteSchema.parse({...options,requestKey:`collection:${id}:execute:${batchId}`,confirmed:true});
      const next=await this.prepareExecution(batchId,input);
      if(next.plan){
        for(const item of next.plan.items){const target=process.platform==='win32'?path.resolve(item.targetPath).toLowerCase():path.resolve(item.targetPath);
          if(targets.has(target))throw new AdmissionWebError('不同博主批次指向同一目标目录，请重新核对');targets.add(target);}
        await this.admission.verifyUnstarted(next.plan);
      }
      prepared.push(next);
    }}catch(e){if(this.collectionRequest(request.requestKey,id,'execute',request))return this.collection(id);
      throw confirmationOwnershipError(e);}
    // Filesystem reads above do not hold a SQLite read snapshot. Commit all children
    // under one fresh write transaction; no child can run before the last validates.
    if(this.collectionRequest(request.requestKey,id,'execute',request))return this.collection(id);
    const token=formatOwnerTokenWithIdentity(randomUUID(),getCurrentProcessIdentity());this.db.exec('BEGIN IMMEDIATE');
    let deduplicated=false;
    try{
      if(this.collectionRequest(request.requestKey,id,'execute',request)){deduplicated=true;this.db.exec('COMMIT');}
      else{
        this.assertIdle();for(const child of prepared)this.assertPreparedCurrent(child);
        const changed=this.db.prepare("UPDATE local_admission_web_collections SET state='queued',confirmed_json=?,owner_pid=?,owner_token=?,updated_at=?,error=NULL WHERE id=? AND state='draft' AND confirmed_json IS NULL")
          .run(JSON.stringify(request),process.pid,token,now(),id);
        if(changed.changes!==1)throw new AdmissionWebError('集中批次已被另一请求确认');
        for(const child of prepared)this.saveExecution(child,token);
        this.db.prepare('INSERT INTO local_admission_web_collection_requests VALUES(?,?,?,?,?)').run(request.requestKey,id,'execute',hash(request),now());
        this.db.exec('COMMIT');
      }
    }catch(e){this.db.exec('ROLLBACK');throw e;}
    if(!deduplicated)this.scheduleCollection(id,token);return this.collection(id);
  }
  resumeCollection(id:string,raw:unknown) {
    shutdownCoordinator.assertNotDraining('local admission collection resume');
    assertStoragePersistentWritable(storageService, 'local admission collection resume');
    const request=webResumeSchema.parse(raw);if(this.collectionRequest(request.requestKey,id,'resume',request))return this.collection(id);
    const row=this.collectionRow(id);if(!row.has_confirmation)throw new AdmissionWebError('请先集中确认');
    if(this.collection(id).state==='completed')return this.collection(id);
    if(['queued','running'].includes(this.effectiveState(row)))throw new AdmissionWebError('集中队列仍在执行');
    this.assertIdle(undefined,id);const token=formatOwnerTokenWithIdentity(randomUUID(),getCurrentProcessIdentity());
    this.db.exec('BEGIN IMMEDIATE');
    let deduplicated=false;
    try{
      if(this.collectionRequest(request.requestKey,id,'resume',request)){deduplicated=true;this.db.exec('COMMIT');}
      else{
        const current=this.collectionRow(id);if(['queued','running'].includes(this.effectiveState(current)))throw new AdmissionWebError('集中队列已被另一请求继续');
        this.assertIdle(undefined,id);
        this.db.prepare("UPDATE local_admission_web_collections SET state='queued',owner_pid=?,owner_token=?,updated_at=?,error=NULL WHERE id=?").run(process.pid,token,now(),id);
        for(const row of this.db.prepare('SELECT batch_id FROM local_admission_web_collection_batches WHERE collection_id=? ORDER BY position').all(id)){
          const batchId=String(row.batch_id);if(this.get(batchId).state==='completed')continue;
          this.assertNotCompletedLater(batchId);
          const child=this.row(batchId);
          const resolvedChildPlan=resolveBatchConfirmedPlanJson(this.db,batchId,child.confirmed_json);
          if(!resolvedChildPlan)throw new AdmissionWebError('子批确认记录缺失，不能推断执行');
          admissionPlanSchema.parse(JSON.parse(resolvedChildPlan));
          this.db.prepare("UPDATE local_admission_web_batches SET state='queued',owner_pid=?,owner_token=?,updated_at=?,error=NULL WHERE id=?").run(process.pid,token,now(),batchId);
        }
        this.db.prepare('INSERT INTO local_admission_web_collection_requests VALUES(?,?,?,?,?)').run(request.requestKey,id,'resume',hash(request),now());
        this.db.exec('COMMIT');
      }
    }catch(e){this.db.exec('ROLLBACK');throw e;}
    if(!deduplicated)this.scheduleCollection(id,token);return this.collection(id);
  }
  private scheduleCollection(id:string,token:string) {
    const key=`collection:${id}`;
    let task!:Promise<void>;
    task=new Promise<void>(resolve=>setImmediate(resolve)).then(async()=>{
      const heartbeat=setInterval(()=>{
        try{
          const stamp=now();
          this.db.prepare('UPDATE local_admission_web_collections SET updated_at=? WHERE id=? AND owner_token=?').run(stamp,id,token);
          this.db.prepare('UPDATE local_admission_web_batches SET updated_at=? WHERE owner_token=? AND id IN (SELECT batch_id FROM local_admission_web_collection_batches WHERE collection_id=?)').run(stamp,token,id);
        }catch{/* Best-effort owner heartbeat. */}
      },30_000);
      heartbeat.unref?.();
      try{
        await runAdmissionCollectionExclusive(this.db,async()=>{
          const changed=this.db.prepare("UPDATE local_admission_web_collections SET state='running',updated_at=? WHERE id=? AND owner_token=?").run(now(),id,token);
          if(changed.changes!==1)throw new AdmissionWebError('集中执行所有者已改变');
          const children=this.db.prepare('SELECT batch_id FROM local_admission_web_collection_batches WHERE collection_id=? ORDER BY position').all(id);
          for(const row of children){
            const childId=String(row.batch_id);if(this.get(childId).state==='completed')continue;
            const child=this.row(childId);if(child.owner_token!==token)throw new AdmissionWebError('子批执行所有者已改变');
            this.db.prepare("UPDATE local_admission_web_batches SET state='running',updated_at=? WHERE id=? AND owner_token=?").run(now(),childId,token);
            try{
              const resolvedChildPlan=resolveBatchConfirmedPlanJson(this.db,childId,child.confirmed_json);
              if(!resolvedChildPlan)throw new AdmissionWebError('子批确认记录缺失，不能推断执行');
              const plan=admissionPlanSchema.parse(JSON.parse(resolvedChildPlan));
              this.creator(plan.creatorId);this.assertCreatorIdle(plan.creatorId);
              const result=await this.admission.apply(plan,{continueReviewable:true});
              this.db.prepare(
                `UPDATE local_admission_web_batches
                 SET state=?,error=?,updated_at=?,
                     confirmed_json=CASE WHEN ?=1 AND EXISTS(SELECT 1 FROM archive_local_admission_plans p WHERE p.plan_id=local_admission_web_batches.id AND json_valid(p.payload_json) AND json_type(p.payload_json,'$.items')='array') THEN ? ELSE confirmed_json END
                 WHERE id=? AND owner_token=?`
              ).run(result.completed?'completed':'needs_review',result.completed?null:'部分图集需要核对；其余独立图集已按原计划执行',now(),result.completed?1:0,CONFIRMED_PLAN_REF_JSON,childId,token);
              if(result.completed)await this.finalizeParent(childId,()=>{this.assertIdle(undefined,id,true);this.assertCreatorIdle(plan.creatorId);});
            }catch(e){
              const checkpoint=this.db.prepare('SELECT state FROM archive_local_admission_items WHERE plan_id=? AND last_error IS NOT NULL ORDER BY rowid LIMIT 1').get(childId);
              this.db.prepare('UPDATE local_admission_web_batches SET state=?,error=?,updated_at=? WHERE id=? AND owner_token=?')
                .run(checkpoint?.state==='indexed'?'failed':'needs_review',message(e),now(),childId,token);
              // Only explicitly diagnosed content problems return normally. Any
              // thrown storage, identity or unknown failure pauses later creators.
              throw e;
            }finally{this.db.prepare('UPDATE local_admission_web_batches SET owner_pid=NULL,owner_token=NULL WHERE id=? AND owner_token=?').run(childId,token);}
          }
          const complete=this.collection(id).batches.every(child=>child.state==='completed');
          this.db.prepare('UPDATE local_admission_web_collections SET state=?,error=?,updated_at=? WHERE id=? AND owner_token=?')
            .run(complete?'completed':'partial',complete?null:'独立图集已执行完毕；待核对和依赖等待项保留在原计划中',now(),id,token);
        });
      }catch(e){try{this.db.prepare("UPDATE local_admission_web_collections SET state='partial',error=?,updated_at=? WHERE id=? AND owner_token=?").run(message(e),now(),id,token);}catch(err){console.error('[local-admission-web] failed to record collection error:',message(err));}}
      finally{
        clearInterval(heartbeat);
        try{
          this.db.prepare('UPDATE local_admission_web_batches SET owner_pid=NULL,owner_token=NULL WHERE owner_token=? AND id IN (SELECT batch_id FROM local_admission_web_collection_batches WHERE collection_id=?)').run(token,id);
          this.db.prepare('UPDATE local_admission_web_collections SET owner_pid=NULL,owner_token=NULL WHERE id=? AND owner_token=?').run(id,token);
        }catch(err){console.error('[local-admission-web] failed to clear collection owner lock:',message(err));}
        this.tasks.delete(key);activeAdmissionTasks.delete(task);
      }
    });
    this.tasks.set(key,task);activeAdmissionTasks.add(task);void task.catch(error=>console.error('[local-admission-web] collection dispatch record failed:',message(error)));
  }
  private assertIdle(exceptId?:string,exceptCollection?:string,insideOwnedLock=false) {
    for(const row of this.db.prepare("SELECT id,owner_pid,owner_token,updated_at FROM local_admission_web_collections WHERE state IN ('queued','running')").all()){
      if(row.id!==exceptCollection&&ownerAlive(row.owner_pid==null?null:Number(row.owner_pid),row.owner_token==null?null:String(row.owner_token),String(row.updated_at??'')))throw new AdmissionWebError('已有集中导入正在执行，请等待完成');}
    const operation=this.db.prepare('SELECT value FROM app_settings WHERE key=?').get(LOCAL_ADMISSION_LOCK_KEY);
    if(operation&&!insideOwnedLock){
      let owner:LockOwnerDescriptor&{pid:number;token:string;kind:string};
      try{owner=JSON.parse(String(operation.value));}catch{throw new AdmissionWebError('现有执行所有者信息无法核对，请先处理原任务');}
      if(!Number.isSafeInteger(owner.pid)||owner.pid<=0||!owner.token||!owner.kind)throw new AdmissionWebError('现有执行所有者信息无法核对，请先处理原任务');
      if(isLockOwnerAlive(owner))throw new AdmissionWebError('接纳、扫描或 Stage3 正在执行，请等待完成');
    }
    for(const row of this.db.prepare("SELECT id,state,owner_pid,owner_token,updated_at FROM local_admission_web_batches WHERE state IN ('queued','running')").all()){
      if(row.id!==exceptId&&this.collectionId(String(row.id))!==exceptCollection&&ownerAlive(row.owner_pid==null?null:Number(row.owner_pid),row.owner_token==null?null:String(row.owner_token),String(row.updated_at??'')))throw new AdmissionWebError('已有导入批次正在执行');}
    if(this.db.prepare("SELECT id FROM scan_runs WHERE status='running' LIMIT 1").get()||this.db.prepare("SELECT id FROM local_ingest_jobs WHERE status IN ('running','reconciling') AND claim_token IS NOT NULL LIMIT 1").get())throw new AdmissionWebError('扫描或 Stage3 正在执行');
  }
  private request(key:string,id:string,kind:string,payload:unknown) {
    const row=this.db.prepare('SELECT * FROM local_admission_web_requests WHERE request_key=?').get(key);
    if(!row)return false;
    if(row.batch_id!==id||row.kind!==kind||row.payload_hash!==hash(payload))throw new AdmissionWebError('请求键已经用于另一份确认，请保留原请求或重新确认');
    return true;
  }
  private async prepareExecution(id:string,request:z.infer<typeof webExecuteSchema>):Promise<PreparedExecution> {
    const batch=this.row(id);if(batch.confirmed_json||batch.state!=='draft')throw new AdmissionWebError('本批次已有不可变确认计划，请继续原计划');
    const context=JSON.parse(batch.context_json) as Context;
    const volCtx=this.resolveVolumeContext({creatorId:batch.creator_id,targetVolumeId:context.targetVolumeId});
    if(!same(context.waitingRoot,volCtx.waitingRoot)||!same(context.galleryRoot,volCtx.galleryRoot))throw new AdmissionWebError('配置已改变，请重新预览');
    const saved=this.db.prepare('SELECT item_key,preview_json,summary_json FROM local_admission_web_items WHERE batch_id=? ORDER BY position').all(id);
    const actions=new Map(request.actions.map(a=>[a.key,a]));
    if(actions.size!==request.actions.length||actions.size!==saved.length||saved.some(s=>!actions.has(String(s.item_key))))throw new AdmissionWebError('确认必须覆盖本批准确项目；未处理项请选择跳过或暂缓',400);
    const items:AdmissionPlan['items']=[];
    const adMatcher=loadAdvertisementRulesSnapshot(this.db);
    const selected=saved.filter(s=>!['skip','defer'].includes(actions.get(String(s.item_key))!.action));
    this.assertNotCompletedLater(id,selected.map(row=>String(row.item_key)));
    await this.validateRoot(volCtx.waitingRoot,volCtx.galleryRoot);await strictDirectory(batch.input_root);this.creator(batch.creator_id);
    const canonicalWaitingRoot=await canonicalizeLocalIngestPath(volCtx.waitingRoot);
    const currentWaitingRootKey=computeWaitingRootKey(canonicalWaitingRoot);
    const strippedOriginNotices=new Map<string,string>();
    const verifyOriginForPlan=(
      origin:AdmissionUpstreamOrigin|undefined,
      previewItem:PreviewItem
    ):{origin?:AdmissionUpstreamOrigin;strippedNotice?:string}=>{
      if(!origin)return {};
      if(!tableExists(this.db,'upstream_unpack_jobs')){
        return {strippedNotice:'确认执行前解包记录表不可用，已取消自动上游核销并按纯本地目录收录，原压缩包与上游雷达条目已保留。'};
      }
      const jobRow=this.db.prepare(
        `SELECT id, staging_task_id, subscription_id, entry_id, creator_id, source, status,
                waiting_parent_name, waiting_work_dir_name
         FROM upstream_unpack_jobs WHERE id = ?`
      ).get(origin.unpackJobId) as {
        id:number;staging_task_id:number|null;subscription_id:number|null;entry_id:number|null;
        creator_id:number;source:string;status:string;waiting_parent_name:string|null;waiting_work_dir_name:string|null;
      }|undefined;
      if(!jobRow||jobRow.status!=='unpacked'||Number(jobRow.creator_id)!==batch.creator_id){
        return {strippedNotice:'确认执行前对应解包记录状态或归属已变更，已取消自动上游核销并按纯本地目录收录，原压缩包与上游雷达条目已保留。'};
      }
      const jobEntryId=jobRow.entry_id==null?null:Number(jobRow.entry_id);
      const jobSubscriptionId=jobRow.subscription_id==null?null:Number(jobRow.subscription_id);
      const jobStagingTaskId=jobRow.staging_task_id==null?null:Number(jobRow.staging_task_id);
      if(
        jobRow.source.toLowerCase()!==origin.source.toLowerCase()||
        (origin.entryId!==undefined&&origin.entryId!==jobEntryId)||
        (origin.subscriptionId!==undefined&&origin.subscriptionId!==jobSubscriptionId)||
        (origin.stagingTaskId!==undefined&&origin.stagingTaskId!==jobStagingTaskId)
      ){
        return {strippedNotice:'确认执行前解包记录绑定身份不一致，已取消自动上游核销并按纯本地目录收录，原压缩包与上游雷达条目已保留。'};
      }
      const expectedParentKey=normalizeWaitingDirLookupKey(context.parent);
      const expectedWorkKey=normalizeWaitingDirLookupKey(previewItem.sourceRelativePath);
      const slotMatches=(this.db.prepare(
        `SELECT id, waiting_parent_name, waiting_work_dir_name
         FROM upstream_unpack_jobs
         WHERE creator_id = ? AND status = 'unpacked'
           AND waiting_parent_name IS NOT NULL AND waiting_work_dir_name IS NOT NULL`
      ).all(batch.creator_id) as Array<{id:number;waiting_parent_name:string;waiting_work_dir_name:string}>).filter(
        r=>normalizeWaitingDirLookupKey(r.waiting_parent_name)===expectedParentKey&&normalizeWaitingDirLookupKey(r.waiting_work_dir_name)===expectedWorkKey
      );
      if(slotMatches.length>1){
        return {strippedNotice:'确认执行前检测到多条同目录名的未核销解包记录，已取消自动上游核销并按纯本地目录收录，原压缩包与上游雷达条目已保留供人工核对。'};
      }
      if(slotMatches.length!==1||Number(slotMatches[0]!.id)!==Number(jobRow.id)){
        return {strippedNotice:'确认执行前解包记录与当前等待区目录不再唯一对应，已取消自动上游核销并按纯本地目录收录，原压缩包与上游雷达条目已保留。'};
      }
      const provenance=readUpstreamUnpackProvenance(this.db,Number(jobRow.id));
      if(!provenance){
        return {strippedNotice:'确认执行前解包记录缺少有效落盘证明，已取消自动上游核销并按纯本地目录收录，原压缩包与上游雷达条目已保留。'};
      }
      const verification=verifyWaitingProvenanceRecord({
        provenance,
        expectedJobId:Number(jobRow.id),
        expectedCreatorId:batch.creator_id,
        expectedVolumeId:volCtx.volumeId,
        expectedWaitingRootKey:currentWaitingRootKey,
        expectedParentName:context.parent,
        expectedWorkDirName:previewItem.sourceRelativePath,
        expectedManifest:computeWaitingManifestSummaryFromEntries(previewItem.manifest),
        ...(origin.manifestDigest!==undefined?{expectedOriginManifestDigest:origin.manifestDigest}:{})
      });
      if(!verification.ok){
        return {
          strippedNotice:verification.reason==='root_mismatch'
            ?'确认执行前解包记录所属等待区或存储卷与当前目录不一致，已取消自动上游核销并按纯本地目录收录，原压缩包与上游雷达条目已保留。'
            :'确认执行前解包落盘证明校验未通过，已取消自动上游核销并按纯本地目录收录，原压缩包与上游雷达条目已保留。'
        };
      }
      return {origin};
    };
    const visited=new Set<string>();const visiting=new Set<string>();
    const add=(key:string)=>{
      if(visited.has(key))return;if(visiting.has(key))throw new AdmissionWebError('同套引用不能形成循环');visiting.add(key);
      const row=selected.find(s=>s.item_key===key),action=actions.get(key)!;
      if(!row?.preview_json)throw new AdmissionWebError('此项目没有有效预览，请暂缓后重新查看');
      const preview=JSON.parse(String(row.preview_json)) as PreviewItem;
      if(preview.review.conflicts.length)throw new AdmissionWebError(`${preview.sourceRelativePath}：目标已有内容，不能覆盖或混合`);
      let identity:AdmissionPlan['items'][number]['identity']={kind:'new'},title=action.displayTitle??preview.displayTitle;
      if(action.action==='existing'){
        if(!action.workId||context.workFacts[String(action.workId)]!==this.workFact(action.workId))throw new AdmissionWebError(`${preview.sourceRelativePath}：选择的作品身份已变化或不在预览范围，请重新预览`);
        const work=this.db.prepare(`SELECT w.display_title FROM archive_catalog_works w LEFT JOIN archive_catalog_local_works l ON l.id=w.primary_local_work_id
          LEFT JOIN posts p ON p.id=l.post_id WHERE w.id=? AND w.creator_id=? AND (p.id IS NULL OR (p.is_deleted=0 AND p.is_trashed=0))`).get(action.workId,batch.creator_id);
        if(!work)throw new AdmissionWebError('作品不属于当前博主');identity={kind:'existing',workId:action.workId};title=String(work.display_title);
      } else if(action.action==='same-as'){
        if(!action.sameAsKey||!actions.has(action.sameAsKey))throw new AdmissionWebError('请选择本批具体同套作品');add(action.sameAsKey);
        title=items.find(i=>i.key===action.sameAsKey)!.displayTitle;identity={kind:'same-as',itemKey:action.sameAsKey};
      }
      if(action.approvedAds.length&&!request.adsConfirmed)throw new AdmissionWebError('广告处置必须单独确认具体清单');
      const allowedAds=new Set(advertisementCandidates(preview.manifest,adMatcher).map(e=>e.relativePath));
      if(new Set(action.approvedAds).size!==action.approvedAds.length||action.approvedAds.some(ad=>!allowedAds.has(ad)))throw new AdmissionWebError('广告选择必须是本项预览中的具体候选文件');
      if(!preview.manifest.some(e=>['image','video'].includes(e.kind)&&!action.approvedAds.includes(e.relativePath)))throw new AdmissionWebError('移出广告后没有可展示媒体，请暂缓此目录');
      const reason=`用户在网页确认页选择：${{new:'新独立作品',existing:'复用所选作品','same-as':'与本批所选目录同套',skip:'跳过',defer:'暂缓'}[action.action]}${action.reason?'；'+action.reason:''}`;
      const acceptVersions=action.acceptSourceIds.map(sourceWorkId=>{
        if(!request.acceptExistingVersion||identity.kind!=='existing'||!identity.workId)throw new AdmissionWebError('精确来源版本接受必须明确复用对应作品并接受本地版本');
        const source=this.db.prepare('SELECT work_id,is_active FROM archive_catalog_source_works WHERE id=?').get(sourceWorkId);
        if(!source||source.work_id!==identity.workId||!source.is_active||context.sourceFacts[String(sourceWorkId)]!==this.sourceFact(sourceWorkId))throw new AdmissionWebError('来源或任务范围已变化，请重新核对');
        const tasks=this.db.prepare('SELECT id,status FROM archive_catalog_download_tasks WHERE source_work_id=? ORDER BY id').all(sourceWorkId);
        if(tasks.some(t=>['claimed','downloading'].includes(String(t.status))))throw new AdmissionWebError('该来源有活动任务，不能抢占或满足');
        return {sourceWorkId,taskIds:tasks.map(t=>Number(t.id)),reason:'用户在网页确认该具体来源与所选作品对应，并接受现有本地版本'};
      });
      const {review,...base}=preview;
      const savedSummary=row.summary_json?(JSON.parse(String(row.summary_json)) as Summary):null;
      const checkedOrigin=verifyOriginForPlan(savedSummary?.upstreamOrigin,preview);
      const upstreamOrigin=checkedOrigin.origin;
      if(checkedOrigin.strippedNotice)strippedOriginNotices.set(key,checkedOrigin.strippedNotice);
      items.push({...base,identity,displayTitle:title,reason,localOnly:false,acceptExistingVersion:request.acceptExistingVersion,primary:action.primary,approvedAds:action.approvedAds,acceptVersions,...(upstreamOrigin?{upstreamOrigin}:{})});
      visiting.delete(key);visited.add(key);
    };
    for(const row of selected)add(String(row.item_key));
    const group=(item:AdmissionPlan['items'][number]):string=>{const identity=item.identity;return identity.kind==='existing'?`work:${identity.workId}`:identity.kind==='same-as'?group(items.find(i=>i.key===identity.itemKey)!):item.key;};
    const primaries=new Set<string>();for(const item of items)if(item.primary){const g=group(item);if(primaries.has(g))throw new AdmissionWebError('同一作品只能选择一份主副本');primaries.add(g);}
    const plan=items.length?admissionPlanSchema.parse({version:1,planId:id,confirmed:true,creatorId:batch.creator_id,inputRoot:batch.input_root,galleryRoot:volCtx.galleryRoot,creatorDirectory:context.creatorDirectory,
      ...(volCtx.volumeId&&volCtx.volumeUuid?{targetVolumeId:volCtx.volumeId,targetVolumeUuid:volCtx.volumeUuid}:{}),
      ...(batch.source_evidence_id?{sourceEvidenceId:batch.source_evidence_id}:{}),...(request.advertisementDisposition?{advertisementDisposition:request.advertisementDisposition}:{}),items}):null;
    return {batch,request,plan,saved,adMatcher,strippedOriginNotices};
  }
  private assertPreparedCurrent(prepared:PreparedExecution) {
    const {batch,plan}=prepared,current=this.row(batch.id),context=JSON.parse(batch.context_json) as Context;
    if(current.confirmed_json||current.state!=='draft')throw new AdmissionWebError('该批次已被另一请求确认');
    const volCtx=this.resolveVolumeContext({creatorId:batch.creator_id,targetVolumeId:context.targetVolumeId});
    if(!same(context.waitingRoot,volCtx.waitingRoot)||!same(context.galleryRoot,volCtx.galleryRoot))throw new AdmissionWebError('配置已改变，请重新预览');
    this.creator(batch.creator_id);this.assertCreatorIdle(batch.creator_id);
    this.assertNotCompletedLater(batch.id,plan?.items.map(item=>item.key)??[]);
    if(plan){try{assertNewAdmissionOwnership(this.db,{...plan,targetVolumeId:volCtx.volumeId});}catch(error){throw confirmationOwnershipError(error);}}
    for(const item of plan?.items??[]) {
      if(item.identity.kind==='existing'&&context.workFacts[String(item.identity.workId)]!==this.workFact(item.identity.workId!))throw new AdmissionWebError('准备期间作品身份已变化，请重新预览');
      if(item.acceptVersions.some(a=>context.sourceFacts[String(a.sourceWorkId)]!==this.sourceFact(a.sourceWorkId)))throw new AdmissionWebError('准备期间来源或任务已变化，请重新预览');
    }
  }
  private saveExecution({batch,request,plan,saved,adMatcher,strippedOriginNotices}:PreparedExecution,token:string) {
      const id=batch.id,items=plan?.items??[];
      const changed=this.db.prepare("UPDATE local_admission_web_batches SET confirmed_json=?,state=?,owner_pid=?,owner_token=?,updated_at=?,error=NULL WHERE id=? AND state='draft' AND confirmed_json IS NULL")
        .run(JSON.stringify(plan??{skippedAll:true}),plan?'queued':'completed',plan?process.pid:null,plan?token:null,now(),id);
      if(changed.changes!==1)throw new AdmissionWebError('该批次已被另一请求确认');
      for(const a of request.actions){
        const summary=JSON.parse(String(saved.find(s=>s.item_key===a.key)!.summary_json)) as Summary;
        const confirmed=items.find(i=>i.key===a.key);
        if(confirmed){
          summary.displayTitle=confirmed.displayTitle;
          if(!confirmed.upstreamOrigin){
            delete summary.upstreamOrigin;
            const strippedNotice=strippedOriginNotices.get(a.key);
            if(strippedNotice)summary.upstreamOriginNotice=strippedNotice;
          }
          recomputeDraftSummaryWithAdRules(summary,confirmed.manifest,adMatcher);
        }
        this.db.prepare('UPDATE local_admission_web_items SET action=?,summary_json=?,preview_json=NULL WHERE batch_id=? AND item_key=?').run(a.action,JSON.stringify(summary),id,a.key);
      }
      this.db.prepare('INSERT INTO local_admission_web_requests VALUES(?,?,?,?,?)').run(request.requestKey,id,'execute',hash(request),now());
  }
  async execute(id:string,raw:unknown) {
    shutdownCoordinator.assertNotDraining('local admission execution');
    assertStoragePersistentWritable(storageService, 'local admission execution');
    this.assertStandalone(id);
    const request=webExecuteSchema.parse(raw);if(this.request(request.requestKey,id,'execute',request))return this.get(id);
    this.assertIdle();
    let prepared:PreparedExecution;
    try{
      prepared=await this.prepareExecution(id,request);
    }catch(e){
      if(this.request(request.requestKey,id,'execute',request))return this.get(id);
      throw confirmationOwnershipError(e);
    }
    if(this.request(request.requestKey,id,'execute',request))return this.get(id);
    const token=formatOwnerTokenWithIdentity(randomUUID(),getCurrentProcessIdentity()),plan=prepared.plan;this.db.exec('BEGIN IMMEDIATE');
    let deduplicated=false;
    try{
      if(this.request(request.requestKey,id,'execute',request)){deduplicated=true;this.db.exec('COMMIT');}
      else{this.assertIdle();this.assertPreparedCurrent(prepared);this.saveExecution(prepared,token);this.db.exec('COMMIT');}
    }
    catch(e){this.db.exec('ROLLBACK');throw e;}
    if(!deduplicated&&plan)this.schedule(id,token,plan);
    return this.get(id);
  }
  resume(id:string,raw:unknown) {
    shutdownCoordinator.assertNotDraining('local admission resume');
    assertStoragePersistentWritable(storageService, 'local admission resume');
    this.assertStandalone(id);
    const request=webResumeSchema.parse(raw);if(this.request(request.requestKey,id,'resume',request))return this.get(id);
    const row=this.row(id);
    if(row.state==='completed')return this.get(id);
    const resolvedPlanJson=resolveBatchConfirmedPlanJson(this.db,id,row.confirmed_json);
    if(!resolvedPlanJson)throw new AdmissionWebError('尚未确认，请先预览并确认');
    if(['running','queued'].includes(this.effectiveState(row)))throw new AdmissionWebError('原任务仍在执行，不重复提交');
    this.assertIdle(id);const plan=admissionPlanSchema.parse(JSON.parse(resolvedPlanJson));const token=formatOwnerTokenWithIdentity(randomUUID(),getCurrentProcessIdentity());
    this.db.exec('BEGIN IMMEDIATE');
    let deduplicated=false;
    try{
      if(this.request(request.requestKey,id,'resume',request)){deduplicated=true;this.db.exec('COMMIT');}
      else{
        this.assertIdle(id);
        this.assertNotCompletedLater(id,plan.items.map(item=>item.key));
        this.db.prepare("UPDATE local_admission_web_batches SET state='queued',owner_pid=?,owner_token=?,updated_at=?,error=NULL WHERE id=?").run(process.pid,token,now(),id);
        this.db.prepare('INSERT INTO local_admission_web_requests VALUES(?,?,?,?,?)').run(request.requestKey,id,'resume',hash(request),now());
        this.db.exec('COMMIT');
      }
    }catch(e){this.db.exec('ROLLBACK');throw e;}
    if(!deduplicated)this.schedule(id,token,plan);return this.get(id);
  }
  private schedule(id:string,token:string,plan:AdmissionPlan) {
    // Dispatch is ephemeral, but the immutable payload, receipt and existing checkpoints are durable.
    // A dead-process receipt is shown as interrupted; opening a page never automatically replays it.
    let task!:Promise<void>;
    task=new Promise<void>(resolve=>setImmediate(resolve)).then(async()=>{
      const heartbeat=setInterval(()=>{
        try{this.db.prepare('UPDATE local_admission_web_batches SET updated_at=? WHERE id=? AND owner_token=?').run(now(),id,token);}
        catch{/* Best-effort owner heartbeat. */}
      },30_000);
      heartbeat.unref?.();
      try {
        this.db.prepare("UPDATE local_admission_web_batches SET state='running',updated_at=? WHERE id=? AND owner_token=?").run(now(),id,token);
        this.assertCreatorIdle(plan.creatorId);
        const result=await this.admission.apply(plan,{continueReviewable:true});
        this.db.prepare(
          `UPDATE local_admission_web_batches
           SET state=?,error=?,updated_at=?,
               confirmed_json=CASE WHEN ?=1 AND EXISTS(SELECT 1 FROM archive_local_admission_plans p WHERE p.plan_id=local_admission_web_batches.id AND json_valid(p.payload_json) AND json_type(p.payload_json,'$.items')='array') THEN ? ELSE confirmed_json END
           WHERE id=? AND owner_token=?`
        ).run(result.completed?'completed':'needs_review',result.completed?null:'部分图集需要核对；其余独立图集已按原计划执行',now(),result.completed?1:0,CONFIRMED_PLAN_REF_JSON,id,token);
        try{if(result.completed){this.assertIdle(id);await runAdmissionCollectionExclusive(this.db,()=>this.finalizeParent(id,()=>{this.assertIdle(id,undefined,true);this.assertCreatorIdle(plan.creatorId);}));}}
        catch(error){console.error('[local-admission-web] empty parent finalization deferred; admission remains completed:',message(error));}}
      catch(e){
        try{
          const checkpoint=this.db.prepare("SELECT state FROM archive_local_admission_items WHERE plan_id=? AND last_error IS NOT NULL ORDER BY rowid LIMIT 1").get(id);
          // File/preview uncertainty needs review; a post-index failure can continue
          // the original plan without asking the user to reapprove media exceptions.
          const state=checkpoint?.state==='indexed'?'failed':'needs_review';
          this.db.prepare('UPDATE local_admission_web_batches SET state=?,error=?,updated_at=? WHERE id=? AND owner_token=?').run(state,message(e),now(),id,token);
        }catch(err){console.error('[local-admission-web] failed to record batch error:',message(err));}
      }
      finally {
        clearInterval(heartbeat);
        try{this.db.prepare('UPDATE local_admission_web_batches SET owner_pid=NULL,owner_token=NULL WHERE id=? AND owner_token=?').run(id,token);}
        catch(err){console.error('[local-admission-web] failed to clear batch owner lock:',message(err));}
        this.tasks.delete(id);activeAdmissionTasks.delete(task);
      }
    });
    this.tasks.set(id,task);activeAdmissionTasks.add(task);void task.catch(error=>console.error('[local-admission-web] dispatch record failed:',message(error)));
  }
  async waitForIdle() {
    while(this.tasks.size>0){await Promise.allSettled([...this.tasks.values()]);}
  }
  static async waitForIdle() {
    while(activeAdmissionTasks.size>0){await Promise.allSettled([...activeAdmissionTasks]);}
  }
  private assertCreatorIdle(creatorId:number) {
    if(this.db.prepare(`SELECT t.id FROM archive_catalog_download_tasks t JOIN archive_catalog_source_works s ON s.id=t.source_work_id
      JOIN archive_catalog_works w ON w.id=s.work_id WHERE w.creator_id=? AND t.status IN ('claimed','downloading') LIMIT 1`).get(creatorId))throw new AdmissionWebError('当前博主有活动领取或下载任务，请等待完成');
    if(tableExists(this.db,'upstream_staging_tasks')&&this.db.prepare(
      `SELECT id FROM upstream_staging_tasks WHERE creator_id=? AND status IN ('claimed','unpacking') LIMIT 1`
    ).get(creatorId))throw new AdmissionWebError('当前博主有活动上游转存或解包任务，请等待完成');
    if(tableExists(this.db,'upstream_unpack_jobs')&&this.db.prepare(
      `SELECT id FROM upstream_unpack_jobs WHERE creator_id=? AND status='unpacking' LIMIT 1`
    ).get(creatorId))throw new AdmissionWebError('当前博主有正在执行的解包任务，请等待完成');
  }
}
