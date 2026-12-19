import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { assertPathInsideLocalIngestRoot, canonicalizeLocalIngestPath, isSameOrNestedPath } from '../utils/local-ingest-paths.js';
import { isSupportedImageFile, isSupportedVideoFile } from '../utils/image-utils.js';
import { LocalIngestDestinationService } from './local-ingest-destination-service.js';
import { WorkIdentityService } from './work-identity-service.js';
import { invalidateGalleryStatisticsCache } from './gallery-statistics-cache.js';
import { ArchiveLocalFulfillmentService, fulfillmentValidSql } from './archive-local-fulfillment-service.js';
import { buildCanonicalDeclarationSnapshot, invalidateUpstreamRadarCache } from './upstream/upstream-radar-service.js';
import { cancelObsoletePreStagingTasksForEntriesInTx } from './upstream/upstream-staging-occupancy.js';
import {
  computeWaitingManifestSummaryFromEntries,
  computeWaitingRootKey,
  normalizeWaitingDirLookupKey,
  readUpstreamUnpackProvenance,
  recordUpstreamCleanupFallbackFailure,
  SafeArchiveUnpacker,
  verifyWaitingProvenanceRecord,
  writeUpstreamUnpackProvenance
} from './upstream/safe-archive-unpacker.js';
import { runInWriteTransaction } from '../db/database.js';
import { assertPathNotRemoved, assertWorkNotRemoved } from './work-removal-guards.js';
import { SourceEvidenceService } from './source-evidence-service.js';
import { runAdmissionExclusive } from './local-admission-lock.js';
import { extractWorkDisplayTitle } from '../utils/work-title.js';
import { RETAINED_ORIGINALS_DIRECTORY } from '../constants/retained-originals.js';
import { isAdmissionAdvertisementCandidate, isKnownAdvertisementImage } from '../utils/local-advertisements.js';
import { loadAdvertisementRulesSnapshot } from './local-advertisement-rules-service.js';
import { recycleBinAdapter, type RecycleBinAdapter } from './recycle-bin-adapter.js';
import { assertNoLaterAdmissionCompletion } from './local-admission-later-completion.js';
import { assertNewAdmissionOwnership, admissionItemOwnershipGuard, foreignCaseCheckpointGuard, AdmissionPlanVolumeMismatchError } from './local-admission-plan-ownership.js';
import { AdmissionReviewRequiredError, encodeAdmissionIssue, admissionErrorMessage, type AdmissionExecutionIssue } from './local-admission-execution-issue.js';
import { assertStoragePersistentWritable } from '../db/database-open-guard.js';
import { workTagAutoTagService } from './work-tag-auto-tag-service.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import {
  hasSecondaryVolumeData,
  PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER,
  PRIMARY_VOLUME_ID,
  resolveVolumeIdByRootPath
} from '../db/storage-volume-bootstrap.js';
import { volumeRegistryService } from './volume-registry-service.js';
import { remapStagingPathForVolumeRebind } from './volume-rebind-core.js';
import { assertVolumeWritable, assertVolumeWritableForCommitSync } from './volume-resolver.js';
import { maintenanceOperationLock } from './maintenance-operation-lock.js';
import { ServiceShuttingDownError } from './shutdown-coordinator.js';
import { storageService } from './storage-service.js';
import { ProcessAbortedError } from '../utils/run-process.js';

const leaf = z.string().min(1).refine(v => !/[\\/:\x00]/.test(v) && v!=='.' && v!=='..', 'A direct child directory name is required');
const entrySchema = z.object({ relativePath:z.string().min(1), kind:z.enum(['directory','image','video','other']), size:z.number().int().nonnegative(), dev:z.string(), ino:z.string(), mtimeNs:z.string() }).strict();
const upstreamOriginSchema = z.object({
  unpackJobId: z.number().int().positive(),
  stagingTaskId: z.number().int().positive().nullable().optional(),
  subscriptionId: z.number().int().positive().nullable().optional(),
  entryId: z.number().int().positive().nullable().optional(),
  source: z.string().trim().min(1).max(60),
  sourceOrder: z.number().int().nonnegative().nullable().optional(),
  entryTitle: z.string().trim().max(1000).nullable().optional(),
  manifestDigest: z.string().regex(/^[0-9a-f]{64}$/i).optional()
}).strict();
export type AdmissionUpstreamOrigin = z.infer<typeof upstreamOriginSchema>;
const itemSchema = z.object({ key:z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/), sourceRelativePath:leaf, targetPath:z.string().min(1), displayTitle:z.string().trim().min(1),
  manifest:z.array(entrySchema).min(1), identity:z.discriminatedUnion('kind',[
    z.object({kind:z.literal('new')}),z.object({kind:z.literal('existing'),workId:z.number().int().positive().optional(),sourceWorkId:z.number().int().positive().optional()}),
    z.object({kind:z.literal('same-as'),itemKey:z.string().min(1)})
  ]), reason:z.string().trim().min(1), localOnly:z.boolean().default(true), excludeSourceIds:z.array(z.number().int().positive()).default([]),
  acceptExistingVersion:z.boolean().default(false), primary:z.boolean().default(false), approvedAds:z.array(z.string().min(1)).default([]),
  acceptVersions:z.array(z.object({sourceWorkId:z.number().int().positive(),taskIds:z.array(z.number().int().positive()),reason:z.string().trim().min(1)}).strict()).default([]),
  upstreamOrigin:upstreamOriginSchema.optional()
});
export const admissionPlanSchema=z.object({ version:z.literal(1),planId:z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),confirmed:z.literal(true),creatorId:z.number().int().positive(),
  sourceEvidenceId:z.number().int().positive().optional(),
  advertisementDisposition:z.literal('recycle_bin').optional(),
  targetVolumeId:z.number().int().positive().optional(),
  targetVolumeUuid:z.string().min(1).optional(),
  inputRoot:z.string().min(1),galleryRoot:z.string().min(1),creatorDirectory:leaf,items:z.array(itemSchema).min(1).max(500) }).strict();
export type AdmissionPlan=z.infer<typeof admissionPlanSchema>;
export interface AdmissionMissingApprovedAd {
  relativePath: string;
  size: number;
  kind: 'image' | 'video' | 'other';
}
export interface AdmissionRecoveryPreflightResult {
  inputRootMissing: boolean;
  missingApprovedAds: AdmissionMissingApprovedAd[];
  blocker: string | null;
}
type Entry=z.infer<typeof entrySchema>;
const recoverySchema=z.object({confirmed:z.literal(true),planId:z.string().min(1),key:z.string().min(1).max(100),reason:z.string().trim().min(1),evidence:z.string().trim().min(1),
  removals:z.array(z.object({itemKey:z.string().min(1),entry:entrySchema,retainOriginal:z.literal(true).optional(),approvedAdvertisement:z.literal(true).optional()}).strict()).min(1).max(2000)}).strict();
const removalKind='admission_file_removal';
type Removal={planId:string;itemKey:string;contentHash:string;entry:Entry;reason:string;evidence:string;retainOriginal?:true;approvedAdvertisement?:true};
const advertisementRecycleKind='admission_advertisement_recycle';
const advertisementRecycleSchema=z.object({confirmed:z.literal(true),planId:z.string().min(1),key:z.string().trim().min(1).max(100),reason:z.string().trim().min(1).max(2000),
  files:z.array(z.object({itemKey:z.string().min(1),entry:entrySchema}).strict()).min(1).max(2000)}).strict();
type AdvertisementRecycle={removal:Removal;sourcePath:string;requestKey:string;phase:'intent'|'recycled'};
type AdvertisementRecycleRow={decision_key:string;payload_json:string;state:string};

function cmp(v:string){return process.platform==='win32'?v.toLowerCase():v;}
function json(v:unknown){return JSON.stringify(v);}
function hash(v:unknown){return createHash('sha256').update(json(v)).digest('hex');}
async function exists(v:string){try{await fs.lstat(v);return true;}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return false;throw e;}}
async function regularDirectory(v:string){const s=await fs.lstat(v);if(!s.isDirectory()||s.isSymbolicLink())throw Error('Directory/link is not safe');}

/** Display-only extraction. Never changes path or assigns source identity. */
export function extractAdmissionTitle(name:string,creatorNames:string[]):string {
  return extractWorkDisplayTitle(name,creatorNames);
}

async function walkAdmissionDirectory(root:string):Promise<Entry[]> {
  await regularDirectory(root);const rows:Entry[]=[];
  async function walk(dir:string){
    for(const ent of (await fs.readdir(dir,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name,'en'))){
      const absolute=path.join(dir,ent.name);await assertPathInsideLocalIngestRoot(root,absolute);
      const s=await fs.lstat(absolute,{bigint:true});if(s.isSymbolicLink())throw Error('Linked entries are not supported');
      if(!s.isDirectory()&&!s.isFile())throw Error('Non-regular entry is not supported');
      // Align new admission previews strictly with ScannerService / image-utils supported media.
      const kind=s.isDirectory()?'directory':isSupportedImageFile(ent.name)?'image':isSupportedVideoFile(ent.name)?'video':'other';
      rows.push({relativePath:path.relative(root,absolute).split(path.sep).join('/'),kind,size:s.isDirectory()?0:Number(s.size),dev:String(s.dev),ino:String(s.ino),mtimeNs:s.isDirectory()?'0':String(s.mtimeNs)});
      if(s.isDirectory())await walk(absolute);
    }
  }
  await walk(root);
  return rows;
}

/** Metadata inventory only; no media decoding, file hashing or URL access. */
export async function inventoryAdmissionDirectory(root:string):Promise<Entry[]> {
  const rows=await walkAdmissionDirectory(root);
  if(!rows.some(r=>r.kind==='image'||r.kind==='video'))throw Error('No supported media found; nothing admitted');
  return rows;
}

/** Compare legacy immutable plans with their original TS/BMP/AVI classification; do not rewrite their evidence. */
export async function inventoryPlannedDirectory(root:string,manifest:Entry[]):Promise<Entry[]> {
  const legacyTs=new Set(manifest.filter(entry=>entry.kind==='other'&&path.extname(entry.relativePath).toLowerCase()==='.ts').map(entry=>entry.relativePath));
  const legacyBmp=new Set(manifest.filter(entry=>entry.kind==='image'&&path.extname(entry.relativePath).toLowerCase()==='.bmp').map(entry=>entry.relativePath));
  const legacyAvi=new Set(manifest.filter(entry=>entry.kind==='video'&&path.extname(entry.relativePath).toLowerCase()==='.avi').map(entry=>entry.relativePath));
  const rows=(await walkAdmissionDirectory(root)).map(entry=>{
    if(entry.kind==='video'&&legacyTs.has(entry.relativePath))return {...entry,kind:'other' as const};
    if(entry.kind==='other'&&legacyBmp.has(entry.relativePath))return {...entry,kind:'image' as const};
    if(entry.kind==='other'&&legacyAvi.has(entry.relativePath))return {...entry,kind:'video' as const};
    return entry;
  });
  if(!rows.some(r=>r.kind==='image'||r.kind==='video'))throw Error('No supported media found; nothing admitted');
  return rows;
}

type ItemState={state:string;local_work_id:number|null;work_id:number|null;manifest_json:string;last_error:string|null};
export class LocalFolderAdmissionService {
  private readonly recycler:Pick<RecycleBinAdapter,'recycle'>;
  constructor(private readonly db:DatabaseSync,private readonly galleryRoot:string,options:{recycler?:Pick<RecycleBinAdapter,'recycle'>}={}){
    this.recycler=options.recycler??recycleBinAdapter;
  }

  private resolvePlanVolumeContext(
    plan: AdmissionPlan,
    options: { requireWritable?: boolean } = {}
  ): {
    volumeId: number;
    volumeUuid: string | null;
    liveGalleryRoot: string;
    waitingRootPath: string | null;
    isRebound: boolean;
  } {
    let savedVolId: number | null = null;
    let savedVolUuid: string | null = null;
    if (tableHasColumn(this.db, 'archive_local_admission_plans', 'target_volume_id')) {
      const persisted = this.db
        .prepare('SELECT target_volume_id, target_volume_uuid FROM archive_local_admission_plans WHERE plan_id = ?')
        .get(plan.planId) as { target_volume_id: number | null; target_volume_uuid: string | null } | undefined;
      savedVolId = persisted?.target_volume_id ?? null;
      savedVolUuid = persisted?.target_volume_uuid ?? null;
    }

    if (!tableExists(this.db, 'storage_volumes')) {
      if (cmp(path.resolve(plan.galleryRoot)) !== cmp(path.resolve(this.galleryRoot))) {
        throw Error('Plan gallery differs from configured gallery');
      }
      return {
        volumeId: PRIMARY_VOLUME_ID,
        volumeUuid: null,
        liveGalleryRoot: path.resolve(this.galleryRoot),
        waitingRootPath: null,
        isRebound: false
      };
    }

    const matchedByPath = resolveVolumeIdByRootPath(this.db, plan.galleryRoot);
    const effectiveVolumeId =
      plan.targetVolumeId
      ?? savedVolId
      ?? (matchedByPath.matched ? matchedByPath.volumeId : PRIMARY_VOLUME_ID);
    const expectedUuid = plan.targetVolumeUuid ?? savedVolUuid ?? null;
    const hasAnyVolumeRows = Boolean(this.db.prepare('SELECT 1 FROM storage_volumes LIMIT 1').get());
    if (!hasAnyVolumeRows) {
      if (cmp(path.resolve(plan.galleryRoot)) !== cmp(path.resolve(this.galleryRoot))) {
        throw Error('Plan gallery differs from configured gallery');
      }
      return {
        volumeId: effectiveVolumeId,
        volumeUuid: expectedUuid,
        liveGalleryRoot: path.resolve(this.galleryRoot),
        waitingRootPath: null,
        isRebound: false
      };
    }
    const info = volumeRegistryService.probeVolumeById(this.db, effectiveVolumeId, {
      fullIdentityPreflight: false,
      requireVerifiedIdentity: true,
      readOnlyProbe: true,
      includeBackupProbe: false,
      includeIndexedCounts: false
    });
    if (!info) {
      throw new AdmissionPlanVolumeMismatchError(
        `入库计划指向的存储卷 #${effectiveVolumeId} 不存在，无法继续原计划。`
      );
    }
    if (expectedUuid && info.volume.volume_uuid !== expectedUuid) {
      throw new AdmissionPlanVolumeMismatchError(
        '入库计划记录的目标存储卷身份（UUID）与当前存储卷不一致，已阻断执行。'
      );
    }

    // Fail closed if the creator has been cross-volume rebound to a different storage volume.
    if (tableHasColumn(this.db, 'archive_catalog_local_creator_folders', 'volume_id')) {
      const creatorActiveVolume = this.db
        .prepare(
          `SELECT volume_id FROM archive_catalog_local_creator_folders
           WHERE creator_id = ? AND is_active = 1 AND volume_id IS NOT NULL AND volume_id <> ?
           LIMIT 1`
        )
        .get(plan.creatorId, info.volume.id) as { volume_id: number } | undefined;
      if (creatorActiveVolume) {
        throw new AdmissionPlanVolumeMismatchError(
          `该博主当前已归属存储卷 #${creatorActiveVolume.volume_id}，与原计划目标卷 #${info.volume.id} 不一致；不能跨卷继续原计划。`
        );
      }
    }

    const isPlaceholder = info.volume.root_path === PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER;
    // Legacy single-volume unit tests may pass a custom isolated temp galleryRoot into
    // LocalFolderAdmissionService(db, tempGallery) while storage_volumes row 1 holds appConfig.galleryRoot.
    const isLegacyIsolatedTest =
      info.volume.id === PRIMARY_VOLUME_ID
      && !hasSecondaryVolumeData(this.db)
      && !isPlaceholder
      && cmp(path.resolve(plan.galleryRoot)) === cmp(path.resolve(this.galleryRoot))
      && cmp(path.resolve(info.volume.root_path)) !== cmp(path.resolve(this.galleryRoot));

    let effectiveWaitingRootPath: string | null = info.volume.waiting_root_path;
    if (!effectiveWaitingRootPath && info.volume.is_primary === 1 && tableExists(this.db, 'app_settings')) {
      const settingRow = this.db
        .prepare("SELECT value FROM app_settings WHERE key = 'local-admission.waiting-root.v1'")
        .get() as { value: string } | undefined;
      if (settingRow?.value && settingRow.value.trim()) {
        effectiveWaitingRootPath = path.resolve(settingRow.value.trim());
      }
    }

    if (isLegacyIsolatedTest) {
      const restricted =
        info.volume.is_enabled === 0
        || info.volume.is_writable === 0
        || info.volume.access_mode !== 'read_write';
      if (options.requireWritable && restricted) {
        assertVolumeWritable(info);
      }
      return {
        volumeId: info.volume.id,
        volumeUuid: info.volume.volume_uuid,
        liveGalleryRoot: path.resolve(this.galleryRoot),
        waitingRootPath: effectiveWaitingRootPath,
        isRebound: false
      };
    }

    if (options.requireWritable) {
      assertVolumeWritable(info);
    }

    const liveGalleryRoot = path.resolve(isPlaceholder ? this.galleryRoot : info.volume.root_path);
    const sameRoot = cmp(path.resolve(plan.galleryRoot)) === cmp(liveGalleryRoot);
    if (!sameRoot) {
      const reboundAuthorized =
        Boolean(expectedUuid && expectedUuid === info.volume.volume_uuid)
        || Boolean(savedVolId === info.volume.id && savedVolUuid === info.volume.volume_uuid)
        || Boolean(
          info.volume.legacy_gallery_root
          && cmp(path.resolve(plan.galleryRoot)) === cmp(path.resolve(info.volume.legacy_gallery_root))
        );
      if (!reboundAuthorized) {
        throw Error('Plan gallery differs from configured gallery');
      }
    }
    return {
      volumeId: info.volume.id,
      volumeUuid: info.volume.volume_uuid,
      liveGalleryRoot,
      waitingRootPath: effectiveWaitingRootPath,
      isRebound: !sameRoot
    };
  }

  private async fulfillUpstreamOrigin(
    plan: AdmissionPlan,
    item: AdmissionPlan['items'][number],
    identity: WorkIdentityService,
    workId: number,
    localWorkId: number,
    volumeCtx: { volumeId: number; isRebound: boolean },
    liveInputRoot: string
  ): Promise<boolean> {
    const origin = item.upstreamOrigin;
    if (!origin) return false;
    if (!tableExists(this.db, 'upstream_unpack_jobs')) return false;

    const liveWaitingRootDir = path.dirname(path.resolve(liveInputRoot));
    const canonicalLiveWaitingRoot = await canonicalizeLocalIngestPath(liveWaitingRootDir).catch(() => liveWaitingRootDir);
    const expectedWaitingRootKey = computeWaitingRootKey(canonicalLiveWaitingRoot);
    const alternateReboundWaitingRootKey = volumeCtx.isRebound
      ? computeWaitingRootKey(path.dirname(path.resolve(plan.inputRoot)))
      : undefined;
    const expectedParentName = path.basename(path.resolve(plan.inputRoot));
    const expectedManifest = computeWaitingManifestSummaryFromEntries(item.manifest);
    const planItemKey = `${plan.planId}:${item.key}`;

    const now = new Date().toISOString();
    const reason = `本地解包入库主键核销（${origin.source}${origin.sourceOrder != null ? ` NO.${String(origin.sourceOrder).padStart(3, '0')}` : ''}）`;

    const fulfilled = runInWriteTransaction(this.db, 'admission_upstream_fulfill', (): boolean => {
      const unpackJob = this.db
        .prepare(
          `SELECT id, staging_task_id, subscription_id, entry_id, creator_id, source,
                  waiting_parent_name, waiting_work_dir_name, status
           FROM upstream_unpack_jobs
           WHERE id = ?`
        )
        .get(origin.unpackJobId) as
        | {
            id: number;
            staging_task_id: number | null;
            subscription_id: number | null;
            entry_id: number | null;
            creator_id: number;
            source: string;
            waiting_parent_name: string | null;
            waiting_work_dir_name: string | null;
            status: string;
          }
        | undefined;

      if (!unpackJob) return false;
      if (Number(unpackJob.creator_id) !== plan.creatorId) return false;
      if (unpackJob.source.toLowerCase() !== origin.source.toLowerCase()) return false;
      const jobEntryId = unpackJob.entry_id == null ? null : Number(unpackJob.entry_id);
      const jobSubscriptionId = unpackJob.subscription_id == null ? null : Number(unpackJob.subscription_id);
      const jobStagingTaskId = unpackJob.staging_task_id == null ? null : Number(unpackJob.staging_task_id);
      if (origin.entryId !== undefined && origin.entryId !== jobEntryId) return false;
      if (origin.subscriptionId !== undefined && origin.subscriptionId !== jobSubscriptionId) return false;
      if (origin.stagingTaskId !== undefined && origin.stagingTaskId !== jobStagingTaskId) return false;

      const provenance = readUpstreamUnpackProvenance(this.db, Number(unpackJob.id));
      if (!provenance) {
        // Legacy or provenance-less unpack jobs must NEVER auto-fulfill or auto-recycle;
        // pure local admission remains intact and original archive / radar entry are preserved.
        return false;
      }

      if (unpackJob.status === 'ingested') {
        if (provenance.fulfilledByPlanKey !== planItemKey) {
          return false;
        }
      } else if (unpackJob.status !== 'unpacked') {
        return false;
      }

      if (unpackJob.status === 'unpacked') {
        const expectedParentKey = normalizeWaitingDirLookupKey(expectedParentName);
        const expectedWorkKey = normalizeWaitingDirLookupKey(item.sourceRelativePath);
        const slotMatches = (
          this.db
            .prepare(
              `SELECT id, waiting_parent_name, waiting_work_dir_name
               FROM upstream_unpack_jobs
               WHERE creator_id = ? AND status = 'unpacked'
                 AND waiting_parent_name IS NOT NULL AND waiting_work_dir_name IS NOT NULL`
            )
            .all(plan.creatorId) as Array<{
            id: number;
            waiting_parent_name: string;
            waiting_work_dir_name: string;
          }>
        ).filter(
          (row) =>
            normalizeWaitingDirLookupKey(row.waiting_parent_name) === expectedParentKey &&
            normalizeWaitingDirLookupKey(row.waiting_work_dir_name) === expectedWorkKey
        );
        if (slotMatches.length !== 1 || Number(slotMatches[0]!.id) !== Number(unpackJob.id)) {
          return false;
        }
      }

      const verification = verifyWaitingProvenanceRecord({
        provenance,
        expectedJobId: Number(unpackJob.id),
        expectedCreatorId: plan.creatorId,
        expectedVolumeId: volumeCtx.volumeId,
        expectedWaitingRootKey,
        ...(alternateReboundWaitingRootKey !== undefined ? { alternateReboundWaitingRootKey } : {}),
        expectedParentName,
        expectedWorkDirName: item.sourceRelativePath,
        expectedManifest,
        ...(origin.manifestDigest !== undefined ? { expectedOriginManifestDigest: origin.manifestDigest } : {})
      });
      if (!verification.ok) {
        return false;
      }

      const effectiveSubId = unpackJob.subscription_id == null ? null : Number(unpackJob.subscription_id);
      const effectiveEntryId = unpackJob.entry_id == null ? null : Number(unpackJob.entry_id);
      const effectiveStagingTaskId = unpackJob.staging_task_id == null ? null : Number(unpackJob.staging_task_id);
      let fulfilledEntryId: number | null = null;

      if (effectiveSubId !== null && effectiveEntryId !== null && !item.localOnly && tableExists(this.db, 'upstream_catalog_entries')) {
        const sub = this.db
          .prepare('SELECT id, creator_id, source, source_collection_id, collection_title, declared_work_count FROM upstream_subscriptions WHERE id = ?')
          .get(effectiveSubId) as
          | {
              id: number;
              creator_id: number;
              source: string;
              source_collection_id: string;
              collection_title: string;
              declared_work_count: number | null;
            }
          | undefined;
        const entry = this.db
          .prepare(
            `SELECT id, subscription_id, source, entry_key, source_order, source_order_label,
                    raw_title, clean_title, media_summary, declared_images, declared_videos, declared_bytes,
                    order_collision, first_seen_at
             FROM upstream_catalog_entries
             WHERE id = ? AND subscription_id = ?`
          )
          .get(effectiveEntryId, effectiveSubId) as
          | {
              id: number;
              subscription_id: number;
              source: string;
              entry_key: string;
              source_order: number | null;
              source_order_label: string | null;
              raw_title: string;
              clean_title: string;
              media_summary: string | null;
              declared_images: number | null;
              declared_videos: number | null;
              declared_bytes: number | null;
              order_collision: number;
              first_seen_at: string;
            }
          | undefined;

        if (sub && entry && Number(sub.creator_id) === plan.creatorId) {
          // Pre-check all read-only blockers BEFORE executing any INSERT/UPDATE/bindSource
          // so a deferred `return false` never commits partial collection/source_work/binding rows.
          const preExistingCollection = this.db
            .prepare('SELECT id FROM archive_catalog_collections WHERE source = ? AND source_collection_id = ?')
            .get(sub.source, sub.source_collection_id) as { id: number } | undefined;
          if (preExistingCollection) {
            const preExistingBinding = this.db
              .prepare(
                `SELECT b.work_id, d.state
                 FROM archive_catalog_source_bindings b
                 JOIN archive_catalog_work_decisions d ON d.id = b.decision_id
                 WHERE b.collection_id = ? AND b.source_work_id = ?
                 LIMIT 1`
              )
              .get(preExistingCollection.id, entry.entry_key) as { work_id: number; state: string } | undefined;
            if (preExistingBinding) {
              if (preExistingBinding.state !== 'active') {
                // Respect prior revoked binding: do not silently overwrite or brick post-move resume.
                return false;
              }
              if (Number(preExistingBinding.work_id) !== workId) {
                // Never auto-merge Works and never brick post-move admission resume on cross-work binding conflict.
                return false;
              }
            }
            const preExistingSw = this.db
              .prepare(
                `SELECT id, work_id, is_active, ${fulfillmentValidSql('s')} AS fulfilled
                 FROM archive_catalog_source_works s
                 WHERE s.collection_id = ? AND s.source_work_id = ?`
              )
              .get(preExistingCollection.id, entry.entry_key) as
              | { id: number; work_id: number; is_active: number; fulfilled: number }
              | undefined;
            if (preExistingSw && Number(preExistingSw.work_id) !== workId) {
              // Never auto-merge Works and never brick post-move admission resume on cross-work source_work conflict.
              return false;
            }
            if (preExistingSw && preExistingSw.fulfilled !== 1) {
              const preSwTasks = this.db
                .prepare('SELECT id, status FROM archive_catalog_download_tasks WHERE source_work_id = ? ORDER BY id ASC')
                .all(Number(preExistingSw.id)) as Array<{ id: number; status: string }>;
              if (preSwTasks.some((t) => t.status === 'claimed' || t.status === 'downloading')) {
                // Do not steal an active download task or brick post-move admission resume.
                return false;
              }
              if (tableExists(this.db, 'local_ingest_jobs')) {
                const runningIngest = this.db
                  .prepare(
                    `SELECT id FROM local_ingest_jobs
                     WHERE archive_download_task_id IN (
                       SELECT id FROM archive_catalog_download_tasks WHERE source_work_id = ?
                     ) AND status IN ('running', 'reconciling')
                     LIMIT 1`
                  )
                  .get(Number(preExistingSw.id));
                if (runningIngest) {
                  return false;
                }
              }
            }
          }

          // Guard all fulfillment mutations in a SAVEPOINT so any early `return false`
          // atomically rolls back every side effect within the outer transaction.
          this.db.exec('SAVEPOINT sp_upstream_fulfill');
          let savepointSettled = false;
          const rollbackSavepoint = () => {
            if (savepointSettled) return;
            savepointSettled = true;
            this.db.exec('ROLLBACK TO SAVEPOINT sp_upstream_fulfill; RELEASE SAVEPOINT sp_upstream_fulfill');
          };
          try {
            let collection = preExistingCollection;
            if (!collection) {
              const insertedCol = this.db
                .prepare(
                  `INSERT INTO archive_catalog_collections (
                     creator_id, source, source_collection_id, title, source_url,
                     declared_work_count, observed_at, is_active, created_at, updated_at
                   ) VALUES (?, ?, ?, ?, NULL, ?, ?, 1, ?, ?)`
                )
                .run(
                  plan.creatorId,
                  sub.source,
                  sub.source_collection_id,
                  sub.collection_title,
                  sub.declared_work_count ?? null,
                  now,
                  now,
                  now
                );
              collection = { id: Number(insertedCol.lastInsertRowid) };
            }

            let existingSw = this.db
              .prepare(
                `SELECT id, work_id, is_active, source_order, source_order_label, source_title, raw_title,
                        media_summary, metadata_json, ${fulfillmentValidSql('s')} AS fulfilled
                 FROM archive_catalog_source_works s
                 WHERE s.collection_id = ? AND s.source_work_id = ?`
              )
              .get(collection.id, entry.entry_key) as
              | {
                  id: number;
                  work_id: number;
                  is_active: number;
                  source_order: number | null;
                  source_order_label: string | null;
                  source_title: string;
                  raw_title: string | null;
                  media_summary: string | null;
                  metadata_json: string | null;
                  fulfilled: number;
                }
              | undefined;

            if (existingSw && Number(existingSw.work_id) !== workId) {
              rollbackSavepoint();
              return false;
            }

            let sourceWorkId: number;
            const currentDecl = buildCanonicalDeclarationSnapshot({
              entryKey: entry.entry_key,
              sourceOrder: entry.source_order,
              title: entry.clean_title,
              mediaSummary: entry.media_summary,
              declaredImages: entry.declared_images,
              declaredVideos: entry.declared_videos,
              declaredBytes: entry.declared_bytes
            });
            if (existingSw) {
              sourceWorkId = Number(existingSw.id);
              let existingMeta: Record<string, unknown> = {};
              if (existingSw.metadata_json) {
                try {
                  const parsedMeta = JSON.parse(existingSw.metadata_json);
                  if (parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)) {
                    existingMeta = parsedMeta as Record<string, unknown>;
                  }
                } catch {
                  existingMeta = {};
                }
              }
              const declarationDiffers =
                existingSw.source_order !== entry.source_order ||
                existingSw.source_order_label !== entry.source_order_label ||
                existingSw.source_title !== entry.clean_title ||
                existingSw.raw_title !== entry.raw_title ||
                existingSw.media_summary !== entry.media_summary ||
                (existingMeta.declaredImages ?? null) !== (currentDecl.declaredImages ?? null) ||
                (existingMeta.declaredVideos ?? null) !== (currentDecl.declaredVideos ?? null) ||
                (existingMeta.declaredBytes ?? null) !== (currentDecl.declaredBytes ?? null) ||
                (existingMeta.declarationFingerprint ?? null) !== currentDecl.fingerprint;
              if (existingSw.is_active !== 1 || existingSw.fulfilled !== 1 || declarationDiffers) {
                const updatedMeta = JSON.stringify({
                  ...existingMeta,
                  orderCollision: entry.order_collision === 1,
                  fromSnapshotEntryId: entry.id,
                  fromUnpackJobId: origin.unpackJobId,
                  declaredImages: currentDecl.declaredImages,
                  declaredVideos: currentDecl.declaredVideos,
                  declaredBytes: currentDecl.declaredBytes,
                  declarationFingerprint: currentDecl.fingerprint
                });
                this.db
                  .prepare(
                    `UPDATE archive_catalog_source_works
                     SET source_order = ?, source_order_label = ?, source_title = ?, raw_title = ?,
                         media_summary = ?, metadata_json = ?, is_active = 1, last_seen_at = ?
                     WHERE id = ?`
                  )
                  .run(
                    entry.source_order,
                    entry.source_order_label,
                    entry.clean_title,
                    entry.raw_title,
                    entry.media_summary,
                    updatedMeta,
                    now,
                    sourceWorkId
                  );
                const refreshed = this.db
                  .prepare(`SELECT ${fulfillmentValidSql('s')} AS fulfilled FROM archive_catalog_source_works s WHERE s.id = ?`)
                  .get(sourceWorkId) as { fulfilled: number };
                existingSw = {
                  ...existingSw,
                  is_active: 1,
                  source_order: entry.source_order,
                  source_order_label: entry.source_order_label,
                  source_title: entry.clean_title,
                  raw_title: entry.raw_title,
                  media_summary: entry.media_summary,
                  metadata_json: updatedMeta,
                  fulfilled: refreshed.fulfilled
                };
              }
            } else {
              const insertedMeta = JSON.stringify({
                orderCollision: entry.order_collision === 1,
                fromSnapshotEntryId: entry.id,
                fromUnpackJobId: origin.unpackJobId,
                declaredImages: currentDecl.declaredImages,
                declaredVideos: currentDecl.declaredVideos,
                declaredBytes: currentDecl.declaredBytes,
                declarationFingerprint: currentDecl.fingerprint
              });
              const insertedSw = this.db
                .prepare(
                  `INSERT INTO archive_catalog_source_works (
                     work_id, collection_id, source, source_work_id, source_order, source_order_label,
                     source_title, raw_title, media_summary, metadata_json, is_active, first_seen_at, last_seen_at
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
                )
                .run(
                  workId,
                  collection.id,
                  sub.source,
                  entry.entry_key,
                  entry.source_order,
                  entry.source_order_label,
                  entry.clean_title,
                  entry.raw_title,
                  entry.media_summary,
                  insertedMeta,
                  entry.first_seen_at,
                  now
                );
              sourceWorkId = Number(insertedSw.lastInsertRowid);
              existingSw = {
                id: sourceWorkId,
                work_id: workId,
                is_active: 1,
                source_order: entry.source_order,
                source_order_label: entry.source_order_label,
                source_title: entry.clean_title,
                raw_title: entry.raw_title,
                media_summary: entry.media_summary,
                metadata_json: insertedMeta,
                fulfilled: 0
              };
            }

            const existingBinding = this.db
              .prepare(
                `SELECT b.work_id, d.state
                 FROM archive_catalog_source_bindings b
                 JOIN archive_catalog_work_decisions d ON d.id = b.decision_id
                 WHERE b.collection_id = ? AND b.source_work_id = ?
                 LIMIT 1`
              )
              .get(collection.id, entry.entry_key) as { work_id: number; state: string } | undefined;

            if (existingBinding) {
              if (existingBinding.state !== 'active') {
                rollbackSavepoint();
                return false;
              }
              if (Number(existingBinding.work_id) !== workId) {
                rollbackSavepoint();
                return false;
              }
            } else {
              identity.bindSource({
                workId,
                collectionId: collection.id,
                sourceWorkId: entry.entry_key,
                reason,
                key: `${plan.planId}:${item.key}:upstream-bind`
              });
            }

            if (existingSw.fulfilled !== 1) {
              const swTasks = this.db
                .prepare('SELECT id, status FROM archive_catalog_download_tasks WHERE source_work_id = ? ORDER BY id ASC')
                .all(sourceWorkId) as Array<{ id: number; status: string }>;
              if (swTasks.some((t) => t.status === 'claimed' || t.status === 'downloading')) {
                rollbackSavepoint();
                return false;
              }
              new ArchiveLocalFulfillmentService(this.db).accept({
                decisionKey: `${plan.planId}:${item.key}:upstream-fulfill`,
                sourceWorkId,
                localWorkId,
                taskIds: swTasks.map((t) => Number(t.id)),
                reason,
                preverifiedOnlineLocalWorkId: localWorkId
              });
            }

            savepointSettled = true;
            this.db.exec('RELEASE SAVEPOINT sp_upstream_fulfill');
            fulfilledEntryId = Number(entry.id);
          } catch (error) {
            rollbackSavepoint();
            throw error;
          }
        }
      }

      this.db
        .prepare(
          `UPDATE upstream_unpack_jobs
           SET status = 'ingested',
               cleanup_status = CASE WHEN cleanup_status = 'not_ready' THEN 'pending' ELSE cleanup_status END,
               completed_at = COALESCE(completed_at, ?),
               updated_at = ?
           WHERE id = ?`
        )
        .run(now, now, unpackJob.id);

      writeUpstreamUnpackProvenance(this.db, {
        ...provenance,
        fulfilledByPlanKey: planItemKey
      });

      if (effectiveStagingTaskId !== null && tableExists(this.db, 'upstream_staging_tasks')) {
        const taskRow = this.db
          .prepare('SELECT id, batch_id FROM upstream_staging_tasks WHERE id = ?')
          .get(effectiveStagingTaskId) as { id: number; batch_id: string } | undefined;
        if (taskRow) {
          this.db
            .prepare(
              `UPDATE upstream_staging_tasks
               SET status = 'ingested', completed_at = COALESCE(completed_at, ?), updated_at = ?
               WHERE id = ?`
            )
            .run(now, now, taskRow.id);
          const remaining = this.db
            .prepare(
              `SELECT COUNT(*) AS n FROM upstream_staging_tasks
               WHERE batch_id = ? AND status NOT IN ('ingested', 'cancelled')`
            )
            .get(taskRow.batch_id) as { n: number };
          if (Number(remaining.n) === 0) {
            this.db
              .prepare(
                "UPDATE upstream_staging_batches SET status = 'completed', updated_at = ? WHERE id = ? AND status <> 'cancelled'"
              )
              .run(now, taskRow.batch_id);
          }
        }
      }

      if (fulfilledEntryId !== null) {
        cancelObsoletePreStagingTasksForEntriesInTx(
          this.db,
          [fulfilledEntryId],
          'STALE_ENTRY_FULFILLED: 条目已完成本地入库，自动取消其余待转存任务',
          now,
          { excludeTaskId: effectiveStagingTaskId }
        );
      }

      return true;
    });

    if (fulfilled) {
      invalidateUpstreamRadarCache();
    }
    return fulfilled;
  }

  private async recycleUpstreamOriginAfterCompletion(
    item: AdmissionPlan['items'][number],
    liveGalleryRoot: string
  ): Promise<void> {
    const origin = item.upstreamOrigin;
    if (!origin || !tableExists(this.db, 'upstream_unpack_jobs')) return;
    try {
      const unpacker = new SafeArchiveUnpacker({
        db: this.db,
        galleryRoot: liveGalleryRoot,
        recycler: this.recycler
      });
      await unpacker.recycleCompletedJobSource(origin.unpackJobId);
    } catch (error) {
      if (!(error instanceof ServiceShuttingDownError || error instanceof ProcessAbortedError)) {
        // Independent post-completion cleanup must NEVER revert or fail a completed admission.
        // Graceful shutdown or cancellation preserves cleanup_status (and any durable Target 1 checkpoint)
        // rather than writing a permanent failure, while still invalidating read caches below.
        try {
          recordUpstreamCleanupFallbackFailure(this.db, origin.unpackJobId, error, [liveGalleryRoot]);
        } catch {
          // Ignore secondary failure while recording cleanup error.
        }
      }
    }
    invalidateUpstreamRadarCache();
    invalidateGalleryStatisticsCache();
  }

  private liveTargetPath(
    liveGalleryRoot: string,
    plan: AdmissionPlan,
    item: AdmissionPlan['items'][number]
  ): string {
    return path.join(liveGalleryRoot, plan.creatorDirectory, item.sourceRelativePath);
  }

  private async resolveLiveInputRoot(
    plan: AdmissionPlan,
    volumeCtx: { liveGalleryRoot: string; waitingRootPath: string | null; isRebound: boolean }
  ): Promise<string> {
    if (await exists(plan.inputRoot)) {
      return plan.inputRoot;
    }
    if (!volumeCtx.isRebound) {
      if (volumeCtx.waitingRootPath) {
        const candidateWithBase = path.join(volumeCtx.waitingRootPath, path.basename(plan.inputRoot));
        if (await exists(candidateWithBase)) {
          return candidateWithBase;
        }
      }
      return plan.inputRoot;
    }
    // Rebound volume: align with remapStagingPathForVolumeRebind while strictly keeping creator-parent level
    // (never falling back to bare waitingRootPath so sourceRelativePath & fulfillUpstreamOrigin stay intact).
    if (volumeCtx.waitingRootPath) {
      const remappedWaiting = remapStagingPathForVolumeRebind(
        volumeCtx.waitingRootPath,
        plan.galleryRoot,
        volumeCtx.liveGalleryRoot
      );
      const effectiveWaiting =
        remappedWaiting && cmp(path.resolve(remappedWaiting)) !== cmp(path.resolve(volumeCtx.waitingRootPath))
          ? remappedWaiting
          : volumeCtx.waitingRootPath;
      const candidate = path.join(effectiveWaiting, path.basename(plan.inputRoot));
      if (await exists(candidate)) {
        return candidate;
      }
      if (effectiveWaiting !== volumeCtx.waitingRootPath) {
        const rawCandidate = path.join(volumeCtx.waitingRootPath, path.basename(plan.inputRoot));
        if (await exists(rawCandidate)) {
          return rawCandidate;
        }
      }
    }
    const remappedInput = remapStagingPathForVolumeRebind(plan.inputRoot, plan.galleryRoot, volumeCtx.liveGalleryRoot);
    if (remappedInput && cmp(path.resolve(remappedInput)) !== cmp(path.resolve(plan.inputRoot))) {
      if (await exists(remappedInput)) {
        return remappedInput;
      }
    }
    const oldRoot = path.parse(path.resolve(plan.galleryRoot)).root;
    const newRoot = path.parse(path.resolve(volumeCtx.liveGalleryRoot)).root;
    if (oldRoot && newRoot && cmp(oldRoot) !== cmp(newRoot) && cmp(path.parse(path.resolve(plan.inputRoot)).root) === cmp(oldRoot)) {
      const suffix = path.resolve(plan.inputRoot).slice(oldRoot.length);
      const rewritten = path.join(newRoot, suffix);
      if (await exists(rewritten)) {
        return rewritten;
      }
    }
    return plan.inputRoot;
  }

  /**
   * Read-only preflight used by Web file review (`LocalReviewWebService.inspect`) to surface missing
   * `approvedAds` (e.g. when `plan.inputRoot` / `.local-admission-attachments` disappeared) and any
   * non-waivable manifest/target drift BEFORE marking a review session ready.
   */
  async inspectRecoveryTarget(planId: string, itemKey: string): Promise<AdmissionRecoveryPreflightResult> {
    const saved = this.db
      .prepare('SELECT payload_json, content_hash FROM archive_local_admission_plans WHERE plan_id = ?')
      .get(planId) as { payload_json: string; content_hash: string } | undefined;
    if (!saved) {
      return { inputRootMissing: false, missingApprovedAds: [], blocker: '原本地接纳计划不存在，无法核对。' };
    }
    const { plan, volumeCtx } = this.validate(JSON.parse(saved.payload_json), { requireWritable: false });
    const item = plan.items.find((entry) => entry.key === itemKey);
    if (!item) {
      return { inputRootMissing: false, missingApprovedAds: [], blocker: '原本地接纳项目不存在，无法核对。' };
    }
    const liveInputRoot = await this.resolveLiveInputRoot(plan, volumeCtx);
    const inputRootMissing = !(await exists(liveInputRoot));
    const sourcePath = path.join(liveInputRoot, item.sourceRelativePath);
    try {
      await assertPathInsideLocalIngestRoot(liveInputRoot, sourcePath, { directChild: true });
      if (await exists(sourcePath)) {
        return {
          inputRootMissing,
          missingApprovedAds: [],
          blocker: '等待区原作品目录仍存在，无法通过审核恢复；请先核对原位置文件。'
        };
      }
    } catch (error) {
      return {
        inputRootMissing,
        missingApprovedAds: [],
        blocker: error instanceof Error ? error.message : String(error)
      };
    }

    const targetPath = this.liveTargetPath(volumeCtx.liveGalleryRoot, plan, item);
    await assertPathInsideLocalIngestRoot(volumeCtx.liveGalleryRoot, targetPath);
    const observed = await inventoryPlannedDirectory(targetPath, item.manifest);
    const existingRemovals = this.removals(plan, item);
    const alreadyRemovedSet = new Set(existingRemovals.filter((r) => !r.retainOriginal).map((r) => r.entry.relativePath));
    const missingApprovedAds: AdmissionMissingApprovedAd[] = [];

    for (const ad of item.approvedAds) {
      const manifestEntry = item.manifest.find((e) => e.relativePath === ad);
      if (!manifestEntry || manifestEntry.kind === 'directory') continue;
      const savedPath = this.attachmentPath(plan, item, ad, liveInputRoot);
      try {
        await this.assertAdvertisementPath(plan, savedPath, liveInputRoot);
      } catch (error) {
        return {
          inputRootMissing,
          missingApprovedAds: [],
          blocker: error instanceof Error ? error.message : String(error)
        };
      }
      const inTarget = observed.some((e) => e.relativePath === ad);
      const inSaved = await exists(savedPath);
      if (alreadyRemovedSet.has(ad)) {
        if (inTarget || inSaved) {
          return {
            inputRootMissing,
            missingApprovedAds: [],
            blocker: `已批准移出的广告文件（${ad}）重新出现，无法直接审核恢复，请先人工核对。`
          };
        }
        continue;
      }
      if (inSaved) {
        if (inTarget) {
          return {
            inputRootMissing,
            missingApprovedAds: [],
            blocker: `已核准广告文件（${ad}）在图库目录与附件暂存目录同时存在，请先人工核对。`
          };
        }
        const stat = await fs.lstat(savedPath, { bigint: true });
        if (!stat.isFile() || stat.isSymbolicLink()) {
          return {
            inputRootMissing,
            missingApprovedAds: [],
            blocker: `已保存的广告附件（${ad}）不是常规文件，无法审核恢复。`
          };
        }
        observed.push({
          relativePath: ad,
          kind: manifestEntry.kind,
          size: Number(stat.size),
          dev: String(stat.dev),
          ino: String(stat.ino),
          mtimeNs: String(stat.mtimeNs)
        });
      } else if (!inTarget) {
        missingApprovedAds.push({
          relativePath: manifestEntry.relativePath,
          size: manifestEntry.size,
          kind: manifestEntry.kind
        });
      }
    }

    // Verify full manifest integrity assuming ONLY missingApprovedAds are explicitly confirmed as absent.
    const retained = new Map(existingRemovals.filter((r) => r.retainOriginal).map((r) => [r.entry.relativePath, r]));
    const generatedDirs = new Set<string>();
    for (const relative of retained.keys()) {
      const destination = RETAINED_ORIGINALS_DIRECTORY + '/' + relative;
      for (let parent = path.posix.dirname(destination); parent !== '.'; parent = path.posix.dirname(parent)) {
        generatedDirs.add(parent);
      }
      const from = observed.find((e) => e.relativePath === relative);
      const to = observed.find((e) => e.relativePath === destination);
      if ((from && to) || (!to && !from)) {
        return {
          inputRootMissing,
          missingApprovedAds,
          blocker: '保留原件目录状态异常（缺失或重复），请先人工核对。'
        };
      }
      if (to) to.relativePath = relative;
    }
    for (let n = observed.length - 1; n >= 0; n -= 1) {
      if (observed[n]!.kind === 'directory' && generatedDirs.has(observed[n]!.relativePath)) {
        observed.splice(n, 1);
      }
    }
    const tentativeRemoved = new Set([
      ...alreadyRemovedSet,
      ...missingApprovedAds.map((ad) => ad.relativePath)
    ]);
    if (observed.some((e) => alreadyRemovedSet.has(e.relativePath))) {
      return {
        inputRootMissing,
        missingApprovedAds,
        blocker: '已批准移出的文件重新出现，请先人工核对。'
      };
    }
    if (
      !item.manifest.some(
        (e) =>
          ['image', 'video'].includes(e.kind) &&
          !item.approvedAds.includes(e.relativePath) &&
          !tentativeRemoved.has(e.relativePath) &&
          !retained.has(e.relativePath)
      )
    ) {
      return {
        inputRootMissing,
        missingApprovedAds,
        blocker: '当前图集目录已没有可展示的图片或视频，无法审核恢复。'
      };
    }
    const sorted = (entries: Entry[]) => [...entries].sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'en'));
    const expectedAfterTentative = item.manifest.filter((e) => !tentativeRemoved.has(e.relativePath));
    if (hash(sorted(observed)) !== hash(sorted(expectedAfterTentative))) {
      return {
        inputRootMissing,
        missingApprovedAds,
        blocker: '目标图集目录或已保存附件与原计划清单存在未说明差异，不能直接继续审核恢复，请先人工核对。'
      };
    }

    return {
      inputRootMissing,
      missingApprovedAds,
      blocker: null
    };
  }

  async preview(input:{creatorId:number;inputRoot:string;directories:string[];sourceEvidenceId?:number;acceptExistingVersion?:boolean;targetVolumeId?:number}) {
    if(!Number.isSafeInteger(input.creatorId)||input.creatorId<=0||!Array.isArray(input.directories)||!input.directories.length)throw Error('Explicit creator and non-empty directory scope required');
    if(input.acceptExistingVersion!==undefined&&typeof input.acceptExistingVersion!=='boolean')throw Error('acceptExistingVersion must be an explicit boolean');
    if(input.sourceEvidenceId!==undefined)new SourceEvidenceService(this.db).assertAdmissionReference(input.sourceEvidenceId,input.creatorId);
    if(new Set(input.directories.map(cmp)).size!==input.directories.length)throw Error('Duplicate scope');
    if(!path.isAbsolute(input.inputRoot))throw Error('inputRoot must be absolute');
    await regularDirectory(input.inputRoot);
    const creator=this.db.prepare('SELECT canonical_name FROM archive_catalog_creators WHERE id=? AND is_active=1').get(input.creatorId) as {canonical_name:string}|undefined;
    if(!creator)throw Error('Enabled canonical creator not found');
    const aliases=this.db.prepare('SELECT alias FROM archive_catalog_creator_aliases WHERE creator_id=?').all(input.creatorId) as {alias:string}[];
    const destination=new LocalIngestDestinationService(this.db,this.galleryRoot);
    const items=[];let creatorDirectory='';let resolvedGalleryRoot=this.galleryRoot;let resolvedVolumeId:number|undefined;let resolvedVolumeUuid:string|undefined;
    const adMatcher=loadAdvertisementRulesSnapshot(this.db);
    for(const name of input.directories){
      leaf.parse(name);const source=path.join(input.inputRoot,name);
      await assertPathInsideLocalIngestRoot(input.inputRoot,source,{directChild:true});
      const target=await destination.resolveNewTarget(input.creatorId,name,undefined,{targetVolumeId:input.targetVolumeId});
      resolvedGalleryRoot=target.volumeRootPath??this.galleryRoot;
      resolvedVolumeId=target.volumeId;
      resolvedVolumeUuid=target.volumeUuid;
      if(isSameOrNestedPath(resolvedGalleryRoot,input.inputRoot)||isSameOrNestedPath(input.inputRoot,resolvedGalleryRoot))throw Error('Input and gallery roots must not overlap');
      // Destination helper sanitizes titles for archived jobs; legacy admission must preserve the exact basename.
      const checkedCreator=await assertPathInsideLocalIngestRoot(resolvedGalleryRoot,target.creatorDirectory,{directChild:true});
      // `relative` is a comparison key (lowercase on Windows), not a persisted directory spelling.
      creatorDirectory=path.relative(checkedCreator.root,checkedCreator.candidate);
      const targetPath=path.join(resolvedGalleryRoot,creatorDirectory,name);
      await assertPathInsideLocalIngestRoot(resolvedGalleryRoot,targetPath);
      leaf.parse(creatorDirectory);
      const manifest=await inventoryAdmissionDirectory(source);
      const displayTitle=extractAdmissionTitle(name,[creator.canonical_name,...aliases.map(x=>x.alias)]);
      const candidates=this.db.prepare(`SELECT s.id sourceWorkId,s.work_id workId,s.source_order sourceOrder,s.source_title title,s.media_summary mediaSummary,w.display_title canonicalTitle
        FROM archive_catalog_source_works s JOIN archive_catalog_collections c ON c.id=s.collection_id JOIN archive_catalog_works w ON w.id=s.work_id WHERE c.creator_id=? AND s.is_active=1`).all(input.creatorId)
        .filter((r)=>String(r.title).includes(displayTitle)||displayTitle.includes(String(r.title)))
        .map(r=>({...r,tasks:this.db.prepare('SELECT id,status,attempt_count FROM archive_catalog_download_tasks WHERE source_work_id=? ORDER BY id').all(r.sourceWorkId)}));
      const existingRelations=this.db.prepare(`SELECT l.id localWorkId,l.work_id workId,l.post_id postId,l.identity_policy identityPolicy,w.display_title canonicalTitle
        FROM archive_catalog_local_works l LEFT JOIN archive_catalog_works w ON w.id=l.work_id WHERE l.absolute_path=?`).all(targetPath);
      items.push({key:randomUUID(),sourceRelativePath:name,targetPath,displayTitle,manifest,identity:{kind:'new'},reason:'',localOnly:false,acceptExistingVersion:input.acceptExistingVersion??false,excludeSourceIds:[],primary:false,
        approvedAds:manifest.filter(e=>e.kind==='image'&&isKnownAdvertisementImage(e.relativePath,{fileSize:e.size,matcher:adMatcher})).map(e=>e.relativePath),
        review:{candidates,existingRelations,conflicts:await exists(targetPath)?['target exists']:[],summary:{images:manifest.filter(x=>x.kind==='image').length,videos:manifest.filter(x=>x.kind==='video').length,other:manifest.filter(x=>x.kind==='other').length,bytes:manifest.reduce((n,x)=>n+x.size,0)}}});
    }
    return {version:1,planId:randomUUID(),confirmed:false,creatorId:input.creatorId,...(input.sourceEvidenceId!==undefined?{sourceEvidenceId:input.sourceEvidenceId}:{}),...(resolvedVolumeId!==undefined&&resolvedVolumeUuid?{targetVolumeId:resolvedVolumeId,targetVolumeUuid:resolvedVolumeUuid}:{}),inputRoot:path.resolve(input.inputRoot),galleryRoot:path.resolve(resolvedGalleryRoot),creatorDirectory,items};
  }

  private validate(raw:unknown,options:{requireWritable?:boolean}={}):{plan:AdmissionPlan;volumeCtx:ReturnType<LocalFolderAdmissionService['resolvePlanVolumeContext']>} {
    const plan=admissionPlanSchema.parse(raw);
    if(plan.sourceEvidenceId!==undefined)new SourceEvidenceService(this.db).assertAdmissionReference(plan.sourceEvidenceId,plan.creatorId);
    if(!path.isAbsolute(plan.inputRoot)||!path.isAbsolute(plan.galleryRoot))throw Error('Absolute roots required');
    for(const item of plan.items){
      assertPathNotRemoved(this.db,item.targetPath);
    }
    const volumeCtx=this.resolvePlanVolumeContext(plan,options);
    if(isSameOrNestedPath(plan.inputRoot,plan.galleryRoot)||isSameOrNestedPath(plan.galleryRoot,plan.inputRoot))throw Error('Roots overlap');
    if(isSameOrNestedPath(plan.inputRoot,volumeCtx.liveGalleryRoot)||isSameOrNestedPath(volumeCtx.liveGalleryRoot,plan.inputRoot))throw Error('Roots overlap');
    const keys=new Set<string>(),targets=new Set<string>();
    const adMatcher=loadAdvertisementRulesSnapshot(this.db);
    for(const item of plan.items){
      assertPathNotRemoved(this.db,item.targetPath);
      const liveTarget=this.liveTargetPath(volumeCtx.liveGalleryRoot,plan,item);
      if(cmp(path.resolve(liveTarget))!==cmp(path.resolve(item.targetPath)))assertPathNotRemoved(this.db,liveTarget);
      if(keys.has(item.key)||targets.has(cmp(item.targetPath)))throw Error('Duplicate item or target');
      if(item.identity.kind==='existing'&&!item.identity.workId&&!item.identity.sourceWorkId)throw Error('Existing identity requires a Work or SourceWork ID');
      if(item.identity.kind==='existing'){
        const existing=this.db.prepare(`SELECT w.id,w.creator_id,w.display_title FROM archive_catalog_works w WHERE w.id=? OR w.id=(SELECT work_id FROM archive_catalog_source_works WHERE id=?)`).all(item.identity.workId??null,item.identity.sourceWorkId??null) as {id:number;creator_id:number;display_title:string}[];
        if(existing.length!==1||existing[0].creator_id!==plan.creatorId)throw Error('Existing Work/source identity conflict');
        assertWorkNotRemoved(this.db,existing[0].id);
        if(item.displayTitle!==existing[0].display_title)throw Error(`Existing Work keeps its canonical title; confirm displayTitle as: ${existing[0].display_title}`);
      }
      if(item.identity.kind==='same-as'&&!keys.has(item.identity.itemKey))throw Error('same-as must reference an earlier explicitly confirmed item');
      if(item.identity.kind==='same-as'){
        const referencedKey=item.identity.itemKey;
        if(item.displayTitle!==plan.items.find(i=>i.key===referencedKey)?.displayTitle)throw Error('Same-work copy must confirm the referenced canonical displayTitle; original directory remains unchanged');
      }
      keys.add(item.key);targets.add(cmp(item.targetPath));
      const expected=path.join(plan.galleryRoot,plan.creatorDirectory,item.sourceRelativePath);
      if(cmp(path.resolve(item.targetPath))!==cmp(expected))throw Error('Target must preserve original directory name');
      for(const ad of item.approvedAds){
        const entry=item.manifest.find(e=>e.relativePath===ad);
        if(!entry||!isAdmissionAdvertisementCandidate(entry,adMatcher,{includeHistorical:true}))throw Error('Advertisement exclusion must be an explicit existing TXT/URL or known advertisement image entry');
      }
      if(new Set(item.approvedAds).size!==item.approvedAds.length)throw Error('Duplicate advertisement approval');
      if(!item.manifest.some(e=>['image','video'].includes(e.kind)&&!item.approvedAds.includes(e.relativePath)))throw Error('No supported media remains after advertisement exclusion');
    }return {plan,volumeCtx};
  }

  private idle(){
    if(this.db.prepare("SELECT id FROM scan_runs WHERE status='running' LIMIT 1").get())throw Error('Gallery scan is active; retry after completion');
    if(this.db.prepare("SELECT id FROM local_ingest_jobs WHERE status IN ('running','reconciling') AND claim_token IS NOT NULL LIMIT 1").get())throw Error('Ingest execution is active');
  }

  private attachmentPath(plan:AdmissionPlan,item:AdmissionPlan['items'][number],relative:string,liveInputRoot=plan.inputRoot){
    return path.join(liveInputRoot,'.local-admission-attachments',plan.planId,item.key,relative);
  }

  private async assertAdvertisementPath(plan:AdmissionPlan,candidate:string,liveInputRoot=plan.inputRoot){
    await assertPathInsideLocalIngestRoot(liveInputRoot,candidate);
    const root=path.resolve(liveInputRoot),relative=path.relative(root,path.resolve(candidate));
    if(!relative||relative.startsWith('..')||path.isAbsolute(relative))throw Error('Advertisement path is outside its exact input root');
    const components=[root,...relative.split(path.sep)];let current='';
    for(const [index,component] of components.entries()){
      current=index===0?component:path.join(current,component);
      try{
        const stat=await fs.lstat(current);
        if(stat.isSymbolicLink()||index<components.length-1&&!stat.isDirectory())throw Error('Linked advertisement path is not supported');
      }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')break;throw error;}
    }
  }

  private advertisementRecycleKey(plan:AdmissionPlan,item:AdmissionPlan['items'][number],entry:Entry){
    return `admission-ad-recycle:${plan.planId}:${hash([item.key,entry.relativePath])}`;
  }

  private assertAdvertisementRecycleIdle(itemState:ItemState){
    this.idle();
    if(!itemState?.work_id||!itemState.local_work_id||!['indexed','completed'].includes(itemState.state))throw Error('Advertisement recycling requires indexed or completed admission');
    if(this.db.prepare(`SELECT t.id FROM archive_catalog_download_tasks t JOIN archive_catalog_source_works s ON s.id=t.source_work_id
      WHERE s.work_id=? AND t.status IN ('claimed','downloading') LIMIT 1`).get(itemState.work_id))throw Error('Related acquisition is active');
  }

  private advertisementRecycleJournal(plan:AdmissionPlan,item:AdmissionPlan['items'][number]){
    const state=this.db.prepare('SELECT * FROM archive_local_admission_items WHERE plan_id=? AND item_key=?').get(plan.planId,item.key) as ItemState;
    if(!state?.local_work_id)return [];
    const contentHash=String(this.db.prepare('SELECT content_hash FROM archive_local_admission_plans WHERE plan_id=?').get(plan.planId)!.content_hash);
    return (this.db.prepare('SELECT decision_key,payload_json,state FROM archive_catalog_work_decisions WHERE kind=? AND local_work_id=?').all(advertisementRecycleKind,state.local_work_id) as AdvertisementRecycleRow[]).map(row=>{
      const journal=JSON.parse(row.payload_json) as AdvertisementRecycle,removal=journal.removal;
      if(!removal||removal.planId!==plan.planId||removal.itemKey!==item.key||removal.contentHash!==contentHash||!removal.reason||!removal.evidence||
        removal.retainOriginal||removal.approvedAdvertisement||!item.approvedAds.includes(removal.entry.relativePath)||!item.manifest.some(e=>json(e)===json(removal.entry))||
        row.decision_key!==this.advertisementRecycleKey(plan,item,removal.entry)||journal.sourcePath!==this.attachmentPath(plan,item,removal.entry.relativePath)||
        !journal.requestKey||!['intent','recycled'].includes(journal.phase)||row.state!=='active')throw Error('Advertisement recycle journal changed or was revoked; review required');
      if(journal.requestKey===`plan:${plan.planId}`){
        if(plan.advertisementDisposition!=='recycle_bin')throw Error('Saved plan did not authorize advertisement recycling');
      }else{
        const receipt=this.db.prepare('SELECT kind,payload_json,state FROM archive_catalog_work_decisions WHERE decision_key=?').get(`admission-ad-recycle-request:${journal.requestKey}`);
        if(!receipt||receipt.kind!=='admission_advertisement_recycle_request'||receipt.state!=='active')throw Error('Advertisement recycling request changed or was revoked');
        const request=advertisementRecycleSchema.parse(JSON.parse(String(receipt.payload_json)));
        if(request.planId!==plan.planId||request.key!==journal.requestKey||request.reason!==removal.reason||!request.files.some(file=>file.itemKey===item.key&&json(file.entry)===json(removal.entry)))throw Error('Advertisement recycle intent differs from its explicit request');
      }
      return {row,journal};
    });
  }

  /** Filesystem success and its result may be separated by a process/SQLite failure. */
  private finishAdvertisementRecycle(row:AdvertisementRecycleRow,journal:AdvertisementRecycle){
    const key=`${row.decision_key}:removal`,payload=json(journal.removal);
    // Reserve the writer before SELECT so a catalog publisher cannot force a
    // deferred read-to-write upgrade to fail immediately despite busy_timeout.
    const ownWriteTransaction=!this.db.isTransaction;
    this.db.exec(ownWriteTransaction?'BEGIN IMMEDIATE':'SAVEPOINT admission_ad_recycle');
    try{
      const prior=this.db.prepare('SELECT kind,payload_json,state FROM archive_catalog_work_decisions WHERE decision_key=?').get(key) as {kind:string;payload_json:string;state:string}|undefined;
      if(prior&&(prior.kind!==removalKind||prior.payload_json!==payload||prior.state!=='active'))throw Error('Advertisement removal decision changed or was revoked; review required');
      const owner=this.db.prepare('SELECT work_id,local_work_id FROM archive_catalog_work_decisions WHERE decision_key=? AND state=\'active\'').get(row.decision_key);
      if(!owner)throw Error('Advertisement recycle intent is not active');
      this.db.prepare(`INSERT INTO archive_catalog_work_decisions(decision_key,kind,work_id,local_work_id,reason,payload_json)
        VALUES(?,?,?,?,?,?) ON CONFLICT(decision_key) DO NOTHING`).run(key,removalKind,owner.work_id,owner.local_work_id,journal.removal.reason,payload);
      this.db.prepare('UPDATE archive_catalog_work_decisions SET payload_json=? WHERE decision_key=?').run(json({...journal,phase:'recycled'}),row.decision_key);
      this.db.exec(ownWriteTransaction?'COMMIT':'RELEASE admission_ad_recycle');
    }catch(error){this.db.exec(ownWriteTransaction?'ROLLBACK':'ROLLBACK TO admission_ad_recycle; RELEASE admission_ad_recycle');throw error;}
  }

  /** A missing file is accepted only with a previously persisted exact recycle intent. */
  private async reconcileAdvertisementRecycling(plan:AdmissionPlan,item:AdmissionPlan['items'][number],liveGalleryRoot=plan.galleryRoot,liveInputRoot=plan.inputRoot){
    const missing=[];
    for(const {row,journal} of this.advertisementRecycleJournal(plan,item)){
      await this.assertAdvertisementPath(plan,journal.sourcePath,liveInputRoot);
      const present=await exists(journal.sourcePath);
      if(journal.phase==='recycled'&&present)throw Error('Recycled advertisement is present again; review required');
      if(journal.phase==='intent'&&!present)missing.push({row,journal});
    }
    if(!missing.length)return;
    await this.verifyTarget(plan,item,missing.map(value=>value.journal.removal),false,liveGalleryRoot,liveInputRoot);
    const state=this.db.prepare('SELECT * FROM archive_local_admission_items WHERE plan_id=? AND item_key=?').get(plan.planId,item.key) as ItemState;
    this.assertAdvertisementRecycleIdle(state);
    for(const {row,journal} of missing)this.finishAdvertisementRecycle(row,journal);
  }

  private async verifyAdvertisementFile(plan:AdmissionPlan,item:AdmissionPlan['items'][number],entry:Entry,liveInputRoot=plan.inputRoot){
    const saved=this.attachmentPath(plan,item,entry.relativePath,liveInputRoot);
    await this.assertAdvertisementPath(plan,saved,liveInputRoot);
    const stat=await fs.lstat(saved,{bigint:true});
    if(!stat.isFile()||stat.isSymbolicLink()||json({...entry,size:Number(stat.size),dev:String(stat.dev),ino:String(stat.ino),mtimeNs:String(stat.mtimeNs)})!==json(entry))throw Error('Advertisement changed since confirmation; review required');
    return saved;
  }

  /** Only known empty attachment ancestors are removed; foreign files are never traversed. */
  private async pruneAdvertisementContainers(plan:AdmissionPlan,item:AdmissionPlan['items'][number],entries:Entry[],liveInputRoot=plan.inputRoot){
    const root=path.join(liveInputRoot,'.local-admission-attachments'),directories=new Set<string>();
    for(const entry of entries){
      for(let dir=path.dirname(this.attachmentPath(plan,item,entry.relativePath,liveInputRoot));isSameOrNestedPath(root,dir);dir=path.dirname(dir)){
        directories.add(dir);if(dir===root)break;
      }
    }
    for(const dir of [...directories].sort((a,b)=>b.length-a.length)){
      await this.assertAdvertisementPath(plan,dir,liveInputRoot);
      try{await regularDirectory(dir);await fs.rmdir(dir);}catch(error){if(!['ENOENT','ENOTEMPTY','EEXIST'].includes((error as NodeJS.ErrnoException).code??''))throw error;}
    }
  }

  private async recycleItemAdvertisements(plan:AdmissionPlan,item:AdmissionPlan['items'][number],entries:Entry[],requestKey:string,reason:string,liveGalleryRoot=plan.galleryRoot,liveInputRoot=plan.inputRoot){
    await this.reconcileAdvertisementRecycling(plan,item,liveGalleryRoot,liveInputRoot);
    await this.verifyTarget(plan,item,[],false,liveGalleryRoot,liveInputRoot);
    if(this.db.isTransaction)throw Error('Advertisement recycling requires committed intent outside a caller transaction');
    const state=this.db.prepare('SELECT * FROM archive_local_admission_items WHERE plan_id=? AND item_key=?').get(plan.planId,item.key) as ItemState;
    this.assertAdvertisementRecycleIdle(state);
    const removed=new Set(this.removals(plan,item).map(value=>value.entry.relativePath));
    // Preflight the complete exact selection before creating any new intent or recycling.
    for(const entry of entries)if(!removed.has(entry.relativePath))await this.verifyAdvertisementFile(plan,item,entry,liveInputRoot);
    for(const entry of entries){
      const key=this.advertisementRecycleKey(plan,item,entry);
      let recorded=this.advertisementRecycleJournal(plan,item).find(value=>value.row.decision_key===key);
      if(recorded&&recorded.journal.requestKey!==requestKey)throw Error('Reuse the original advertisement recycling request');
      if(removed.has(entry.relativePath))continue;
      const saved=await this.verifyAdvertisementFile(plan,item,entry,liveInputRoot);
      this.assertAdvertisementRecycleIdle(state);
      if(!recorded){
        const contentHash=String(this.db.prepare('SELECT content_hash FROM archive_local_admission_plans WHERE plan_id=?').get(plan.planId)!.content_hash);
        const journal:AdvertisementRecycle={requestKey,sourcePath:saved,phase:'intent',removal:{planId:plan.planId,itemKey:item.key,contentHash,entry,reason,
          evidence:'Explicit Windows Recycle Bin request; absence is recorded only after durable exact-file recycle intent.'}};
        this.db.prepare('INSERT INTO archive_catalog_work_decisions(decision_key,kind,work_id,local_work_id,reason,payload_json) VALUES(?,?,?,?,?,?)')
          .run(key,advertisementRecycleKind,state.work_id,state.local_work_id,reason,json(journal));
        recorded={row:{decision_key:key,payload_json:json(journal),state:'active'},journal};
      }
      await this.verifyAdvertisementFile(plan,item,entry,liveInputRoot);this.assertAdvertisementRecycleIdle(state);
      const result=await this.recycler.recycle(saved);
      if(!result.recycled||await exists(saved))throw Error('Advertisement recycling did not remove the original path; retry the saved request');
      this.finishAdvertisementRecycle(recorded.row,recorded.journal);
    }
    await this.verifyTarget(plan,item,[],false,liveGalleryRoot,liveInputRoot);
    await this.pruneAdvertisementContainers(plan,item,entries,liveInputRoot);
  }

  async previewAdvertisementRecycling(raw:unknown){
    const request=z.object({planId:z.string().min(1),itemKeys:z.array(z.string().min(1)).min(1).max(500)}).strict().parse(raw);
    this.idle();
    const saved=this.db.prepare('SELECT payload_json FROM archive_local_admission_plans WHERE plan_id=?').get(request.planId);
    if(!saved)throw Error('Existing admission plan required');
    const {plan,volumeCtx}=this.validate(JSON.parse(String(saved.payload_json)));const files:Array<{itemKey:string;entry:Entry}>=[];
    const liveInputRoot=await this.resolveLiveInputRoot(plan,volumeCtx);
    if(new Set(request.itemKeys).size!==request.itemKeys.length)throw Error('Duplicate advertisement item scope');
    for(const itemKey of request.itemKeys){
      const item=plan.items.find(value=>value.key===itemKey);
      if(!item)throw Error('Item is not in the saved admission plan');
      const state=this.db.prepare('SELECT * FROM archive_local_admission_items WHERE plan_id=? AND item_key=?').get(plan.planId,itemKey) as ItemState;
      this.assertAdvertisementRecycleIdle(state);await this.verifyTarget(plan,item,[],false,volumeCtx.liveGalleryRoot,liveInputRoot);
      if(this.advertisementRecycleJournal(plan,item).some(value=>value.journal.phase==='intent'))throw Error('Pending advertisement recycle intent exists; reuse the original request or admission resume');
      const removed=new Set(this.removals(plan,item).map(value=>value.entry.relativePath));
      for(const relative of item.approvedAds)if(!removed.has(relative)){const entry=item.manifest.find(value=>value.relativePath===relative)!;await this.verifyAdvertisementFile(plan,item,entry,liveInputRoot);files.push({itemKey,entry});}
    }
    return {confirmed:false,planId:plan.planId,key:randomUUID(),reason:'',files};
  }

  /** Explicit historical cleanup never edits or silently upgrades the immutable plan. */
  async recycleAdvertisements(raw:unknown){
    assertStoragePersistentWritable(storageService, 'local folder admission advertisement recycling');
    if(this.db.isTransaction)throw Error('Advertisement recycling requires committed intent outside a caller transaction');
    return runAdmissionExclusive(this.db,async()=>{
      const request=advertisementRecycleSchema.parse(raw);this.idle();
      const saved=this.db.prepare('SELECT payload_json FROM archive_local_admission_plans WHERE plan_id=?').get(request.planId);
      if(!saved)throw Error('Existing admission plan required');
      const {plan,volumeCtx}=this.validate(JSON.parse(String(saved.payload_json)),{requireWritable:true}),selected=new Map<string,Entry[]>(),seen=new Set<string>();
      const liveInputRoot=await this.resolveLiveInputRoot(plan,volumeCtx);
      const requestDecisionKey=`admission-ad-recycle-request:${request.key}`;
      const oldRequest=this.db.prepare('SELECT kind,payload_json,state FROM archive_catalog_work_decisions WHERE decision_key=?').get(requestDecisionKey);
      if(oldRequest&&(oldRequest.kind!=='admission_advertisement_recycle_request'||oldRequest.payload_json!==json(request)||oldRequest.state!=='active'))throw Error('Advertisement recycling request changed or was revoked');
      for(const file of request.files){
        const item=plan.items.find(value=>value.key===file.itemKey),identifier=json([file.itemKey,file.entry.relativePath]);
        if(!item||!item.approvedAds.includes(file.entry.relativePath)||!item.manifest.some(entry=>json(entry)===json(file.entry)))throw Error('Recycling requires an exact original approved advertisement');
        if(seen.has(identifier))throw Error('Duplicate advertisement recycling selection');seen.add(identifier);
        selected.set(item.key,[...(selected.get(item.key)??[]),file.entry]);
      }
      // Verify every selected item before any new destructive file operation.
      for(const itemKey of selected.keys()){
        const item=plan.items.find(value=>value.key===itemKey)!;
        const state=this.db.prepare('SELECT * FROM archive_local_admission_items WHERE plan_id=? AND item_key=?').get(plan.planId,itemKey) as ItemState;
        const source=path.join(liveInputRoot,item.sourceRelativePath);await assertPathInsideLocalIngestRoot(liveInputRoot,source,{directChild:true});
        if(await exists(source))throw Error('Source still exists; advertisement recycling requires a completed move');
        this.assertAdvertisementRecycleIdle(state);
        const removed=new Set(this.removals(plan,item).map(value=>value.entry.relativePath));
        for(const entry of selected.get(itemKey)!){
          const recorded=this.advertisementRecycleJournal(plan,item).find(value=>value.row.decision_key===this.advertisementRecycleKey(plan,item,entry));
          if(recorded&&recorded.journal.requestKey!==request.key)throw Error('Reuse the original advertisement recycling request');
          if(!recorded&&removed.has(entry.relativePath))throw Error('Advertisement was already removed by a separate explicit decision; exclude it from this recycling request');
        }
        await this.reconcileAdvertisementRecycling(plan,item,volumeCtx.liveGalleryRoot,liveInputRoot);await this.verifyTarget(plan,item,[],false,volumeCtx.liveGalleryRoot,liveInputRoot);
      }
      this.idle();
      if(!oldRequest)this.db.prepare('INSERT INTO archive_catalog_work_decisions(decision_key,kind,reason,payload_json) VALUES(?,?,?,?)')
        .run(requestDecisionKey,'admission_advertisement_recycle_request',request.reason,json(request));
      for(const [itemKey,entries] of selected)await this.recycleItemAdvertisements(plan,plan.items.find(value=>value.key===itemKey)!,entries,request.key,request.reason,volumeCtx.liveGalleryRoot,liveInputRoot);
      return {planId:plan.planId,recycledFiles:request.files,resumed:false};
    });
  }

  private removals(plan:AdmissionPlan,item:AdmissionPlan['items'][number]):Removal[]{
    const rows=this.db.prepare(`SELECT payload_json FROM archive_catalog_work_decisions WHERE kind=? AND state='active'
      AND local_work_id=(SELECT local_work_id FROM archive_local_admission_items WHERE plan_id=? AND item_key=?)`).all(removalKind,plan.planId,item.key) as {payload_json:string}[];
    const saved=this.db.prepare('SELECT content_hash FROM archive_local_admission_plans WHERE plan_id=?').get(plan.planId) as {content_hash:string}|undefined;
    return rows.map(row=>{
      const r=JSON.parse(row.payload_json) as Removal;
      if(r.planId!==plan.planId||r.itemKey!==item.key||r.contentHash!==saved?.content_hash||!r.reason||!r.evidence||
        !item.manifest.some(e=>json(e)===json(r.entry)))throw Error('Recovery evidence does not match immutable plan');
      return r;
    });
  }

  /** Record explicit, already-performed removals. Never deletes files or rewrites a plan. */
  async recover(
    raw: unknown,
    beforeVerify?: () => Promise<void>,
    options?: { pendingMoveRelativePaths?: ReadonlySet<string> }
  ){
    assertStoragePersistentWritable(storageService, 'local folder admission recovery');
    return runAdmissionExclusive(this.db,async()=>{
      this.idle();const request=recoverySchema.parse(raw);
      const saved=this.db.prepare('SELECT payload_json,content_hash FROM archive_local_admission_plans WHERE plan_id=?').get(request.planId) as {payload_json:string;content_hash:string}|undefined;
      if(!saved)throw Error('Existing admission plan required');
      const {plan,volumeCtx}=this.validate(JSON.parse(saved.payload_json),{requireWritable:true});
      const liveInputRoot=await this.resolveLiveInputRoot(plan,volumeCtx);
      const pending:{key:string;payload:Removal;workId:number;localId:number}[]=[],seen=new Set<string>();
      for(const [index,removal] of request.removals.entries()){
        const item=plan.items.find(i=>i.key===removal.itemKey);
        if(!item||!item.manifest.some(e=>json(e)===json(removal.entry)))throw Error('Removal must exactly match original manifest entry');
        const identifier=item.key+'\0'+removal.entry.relativePath;if(seen.has(identifier))throw Error('Duplicate removal');seen.add(identifier);
        const state=this.db.prepare('SELECT * FROM archive_local_admission_items WHERE plan_id=? AND item_key=?').get(plan.planId,item.key) as ItemState|undefined;
        if(!state?.work_id||!state.local_work_id||!['files_verified','indexed','completed'].includes(state.state))throw Error('Removal requires an already verified move');
        if(removal.retainOriginal&&(!['image','video'].includes(removal.entry.kind)||item.manifest.some(e=>e.relativePath.split('/')[0]===RETAINED_ORIGINALS_DIRECTORY)))throw Error('Retention requires explicit media and an unused reserved originals directory');
        if(removal.approvedAdvertisement&&(removal.retainOriginal||removal.entry.kind!=='other'||!['.txt','.url'].includes(path.extname(removal.entry.relativePath).toLowerCase())||state.state!=='files_verified'))throw Error('New advertisement approval is limited to exact TXT/URL entries in unfinished indexing');
        const payload:Removal={planId:plan.planId,itemKey:item.key,contentHash:saved.content_hash,entry:removal.entry,reason:request.reason,evidence:request.evidence,...(removal.retainOriginal?{retainOriginal:true as const}:{}),...(removal.approvedAdvertisement?{approvedAdvertisement:true as const}:{})};
        const key=`admission-removal:${request.key}:${index}`;
        const old=this.db.prepare('SELECT kind,payload_json,state FROM archive_catalog_work_decisions WHERE decision_key=?').get(key) as {kind:string;payload_json:string;state:string}|undefined;
        if(old&&(old.kind!==removalKind||old.payload_json!==json(payload)||old.state!=='active'))throw Error('Recovery key differs or was revoked; explicit new decision required');
        if(!old&&this.removals(plan,item).some(r=>r.entry.relativePath===removal.entry.relativePath))throw Error('File already has an active removal decision; reuse the original request');
        if(this.db.prepare(`SELECT t.id FROM archive_catalog_download_tasks t JOIN archive_catalog_source_works s ON s.id=t.source_work_id
          WHERE s.work_id=? AND t.status IN ('claimed','downloading') LIMIT 1`).get(state.work_id))throw Error('Related acquisition is active');
        const ad=item.approvedAds.includes(removal.entry.relativePath);
        if(!ad&&!old){
          if(!['image','video'].includes(removal.entry.kind)&&!removal.approvedAdvertisement)throw Error('Only original approved advertisements, explicitly reviewed TXT/URL advertisements or explicitly failed media may be removed');
          const local=this.db.prepare('SELECT post_id FROM archive_catalog_local_works WHERE id=?').get(state.local_work_id) as {post_id:number|null};
          if(state.state!=='files_verified'||local.post_id!==null||this.db.prepare("SELECT id FROM archive_catalog_local_fulfillments WHERE local_work_id=? AND state='active'").get(state.local_work_id))throw Error('Media recovery is limited to unfinished, unfulfilled indexing');
        }
        pending.push({key,payload,workId:state.work_id,localId:state.local_work_id});
      }
      const affectedItemKeys = [...new Set(pending.map(r => r.payload.itemKey))];
      // Phase 1 (BEFORE beforeVerify / moveSelected): verify source absence and full target/attachment integrity
      // allowing ONLY the exact pending-move paths to still reside in targetDir before beforeVerify moves them.
      // Any missing unacknowledged approvedAds, drift, or invalid state fails BEFORE moving a single media file!
      if (beforeVerify) {
        const pendingMoves = options?.pendingMoveRelativePaths ?? new Set<string>();
        for (const itemKey of affectedItemKeys) {
          const item = plan.items.find(i => i.key === itemKey)!;
          await assertPathInsideLocalIngestRoot(liveInputRoot, path.join(liveInputRoot, item.sourceRelativePath), { directChild: true });
          if (await exists(path.join(liveInputRoot, item.sourceRelativePath))) {
            throw Error('Source still exists; recovery cannot authorize a move');
          }
          await this.verifyTarget(
            plan,
            item,
            pending.filter(r => r.payload.itemKey === itemKey).map(r => r.payload),
            true,
            volumeCtx.liveGalleryRoot,
            liveInputRoot,
            pendingMoves
          );
        }
        // Phase 2: Web callers may perform exact journaled moves only after Phase 1 verification passed.
        await beforeVerify();
      }
      // Phase 3 (AFTER beforeVerify): strict verification proving all moved files are gone and nothing drifted.
      for(const key of affectedItemKeys){
        const item=plan.items.find(i=>i.key===key)!;
        await assertPathInsideLocalIngestRoot(liveInputRoot,path.join(liveInputRoot,item.sourceRelativePath),{directChild:true});
        if(await exists(path.join(liveInputRoot,item.sourceRelativePath)))throw Error('Source still exists; recovery cannot authorize a move');
        await this.verifyTarget(plan,item,pending.filter(r=>r.payload.itemKey===key).map(r=>r.payload),true,volumeCtx.liveGalleryRoot,liveInputRoot);
      }
      this.db.exec('SAVEPOINT admission_recovery');
      try{
        // File verification yields to other connections. Recheck at the decision
        // transaction boundary so a newly acquired claim cannot be overlooked.
        this.idle();
        for(const workId of new Set(pending.map(r=>r.workId))){
          if(this.db.prepare(`SELECT t.id FROM archive_catalog_download_tasks t JOIN archive_catalog_source_works s ON s.id=t.source_work_id
            WHERE s.work_id=? AND t.status IN ('claimed','downloading') LIMIT 1`).get(workId))throw Error('Related acquisition is active');
        }
        const ids=pending.map(r=>{
          this.db.prepare(`INSERT INTO archive_catalog_work_decisions(decision_key,kind,work_id,local_work_id,reason,payload_json)
            VALUES(?,?,?,?,?,?) ON CONFLICT(decision_key) DO NOTHING`).run(r.key,removalKind,r.workId,r.localId,r.payload.reason,json(r.payload));
          return this.db.prepare('SELECT id FROM archive_catalog_work_decisions WHERE decision_key=?').get(r.key)!.id;
        });
        this.db.exec('RELEASE admission_recovery');
        return {planId:plan.planId,decisionIds:ids,recordedRemovals:pending.map(r=>r.payload),resumed:false};
      }catch(e){this.db.exec('ROLLBACK TO admission_recovery; RELEASE admission_recovery');throw e;}
    });
  }

  private async verifyTarget(
    plan: AdmissionPlan,
    item: AdmissionPlan['items'][number],
    additional: Removal[] = [],
    allowPendingRetention = false,
    liveGalleryRoot = plan.galleryRoot,
    liveInputRoot = plan.inputRoot,
    allowPresentRemovalPaths?: ReadonlySet<string>
  ){
    const targetPath=this.liveTargetPath(liveGalleryRoot,plan,item);
    await assertPathInsideLocalIngestRoot(liveGalleryRoot,targetPath);
    const observed=await inventoryPlannedDirectory(targetPath,item.manifest);
    for(const ad of item.approvedAds){
      const saved=this.attachmentPath(plan,item,ad,liveInputRoot);await this.assertAdvertisementPath(plan,saved,liveInputRoot);
      if(!await exists(saved))continue;
      if(observed.some(e=>e.relativePath===ad))throw Error('Attachment exists in both locations; review required');
      const stat=await fs.lstat(saved,{bigint:true});
      if(!stat.isFile()||stat.isSymbolicLink())throw Error('Saved attachment is not a regular file');
      observed.push({relativePath:ad,kind:item.manifest.find(e=>e.relativePath===ad)!.kind,size:Number(stat.size),dev:String(stat.dev),ino:String(stat.ino),mtimeNs:String(stat.mtimeNs)});
    }
    const decisions=[...this.removals(plan,item),...additional];
    const retained=new Map(decisions.filter(r=>r.retainOriginal).map(r=>[r.entry.relativePath,r]));
    const generatedDirs=new Set<string>();
    for(const relative of retained.keys()){
      const destination=RETAINED_ORIGINALS_DIRECTORY+'/'+relative;
      for(let parent=path.posix.dirname(destination);parent!=='.';parent=path.posix.dirname(parent))generatedDirs.add(parent);
      const from=observed.find(e=>e.relativePath===relative),to=observed.find(e=>e.relativePath===destination);
      if(from&&to||!to&&(!allowPendingRetention||!from))throw Error('Retained original missing or present in both locations');
      if(to)to.relativePath=relative;
    }
    for(let n=observed.length-1;n>=0;n--)if(observed[n].kind==='directory'&&generatedDirs.has(observed[n].relativePath))observed.splice(n,1);
    const removed=new Set(decisions.filter(r=>!r.retainOriginal).map(r=>r.entry.relativePath));
    if(!item.manifest.some(e=>['image','video'].includes(e.kind)&&!item.approvedAds.includes(e.relativePath)&&!removed.has(e.relativePath)&&!retained.has(e.relativePath)))throw Error('No supported media remains for display');
    // Phase 1 pre-move verification may observe exact planned-move files still in targetDir BEFORE beforeVerify moves them.
    // Every other removed path (including acknowledged missing approvedAds) MUST already be absent!
    const effectiveObserved = allowPresentRemovalPaths && allowPresentRemovalPaths.size > 0
      ? observed.filter((entry) => {
          if (!removed.has(entry.relativePath) || !allowPresentRemovalPaths.has(entry.relativePath)) {
            return true;
          }
          const expected = item.manifest.find((m) => m.relativePath === entry.relativePath);
          if (!expected || json(expected) !== json(entry)) {
            throw Error('Target or saved attachments changed; review required');
          }
          return false;
        })
      : observed;
    // A returned/replaced file is not ignored. Explicit removal describes absence only.
    if(effectiveObserved.some(e=>removed.has(e.relativePath)))throw Error('Approved removed file is present again; review required');
    const sorted=(entries:Entry[])=>[...entries].sort((a,b)=>a.relativePath.localeCompare(b.relativePath,'en'));
    if(hash(sorted(effectiveObserved))!==hash(sorted(item.manifest.filter(e=>!removed.has(e.relativePath)))))throw Error('Target or saved attachments changed; review required');
  }

  /** The durable decision precedes rename. Replay verifies either side, never overwrites. */
  private async retainRecoveredOriginals(plan:AdmissionPlan,item:AdmissionPlan['items'][number],liveGalleryRoot=plan.galleryRoot,liveInputRoot=plan.inputRoot,volumeId=plan.targetVolumeId??PRIMARY_VOLUME_ID){
    const retained=this.removals(plan,item).filter(r=>r.retainOriginal);
    if(!retained.length)return;
    const targetPath=this.liveTargetPath(liveGalleryRoot,plan,item);
    await this.verifyTarget(plan,item,[],true,liveGalleryRoot,liveInputRoot);
    if(!(await Promise.all(retained.map(r=>exists(path.join(targetPath,r.entry.relativePath))))).some(Boolean))return;
    const state=this.db.prepare('SELECT work_id,local_work_id FROM archive_local_admission_items WHERE plan_id=? AND item_key=?').get(plan.planId,item.key)!;
    if(this.db.prepare("SELECT id FROM archive_catalog_local_fulfillments WHERE local_work_id=? AND state='active'").get(state.local_work_id)||
      this.db.prepare("SELECT t.id FROM archive_catalog_download_tasks t JOIN archive_catalog_source_works s ON s.id=t.source_work_id WHERE s.work_id=? AND t.status IN ('claimed','downloading') LIMIT 1").get(state.work_id))throw Error('Retention acquisition changed; review required');
    for(const r of retained){
      const from=path.join(targetPath,r.entry.relativePath),to=path.join(targetPath,RETAINED_ORIGINALS_DIRECTORY,r.entry.relativePath);
      await assertPathInsideLocalIngestRoot(targetPath,from);await assertPathInsideLocalIngestRoot(targetPath,to);
      if(await exists(from)){
        await maintenanceOperationLock.runExclusive(async()=>{
          assertVolumeWritableForCommitSync(this.db,volumeId,{expectedLiveRoot:liveGalleryRoot});
          if(await exists(to))throw Error('Retained original target occupied');
          await fs.mkdir(path.dirname(to),{recursive:true});
          await assertPathInsideLocalIngestRoot(targetPath,to);
          if((await fs.stat(from,{bigint:true})).dev!==(await fs.stat(path.dirname(to),{bigint:true})).dev)throw Error('Retention must remain on the same volume');
          await fs.rename(from,to);
        });
      }
    }
    await this.verifyTarget(plan,item,[],false,liveGalleryRoot,liveInputRoot);
  }

  private async directorySpelling(parent:string,name:string){
    const matches=(await fs.readdir(parent,{withFileTypes:true})).filter(entry=>cmp(entry.name)===cmp(name));
    if(matches.length!==1||!matches[0]!.isDirectory()||matches[0]!.isSymbolicLink())throw Error('Confirmed indexing directory is missing or ambiguous; keep files for review');
    return matches[0]!.name;
  }

  /** Resolve only the two confirmed directory components; never infer identity from a case-folded DB query. */
  private async indexedScope(plan:AdmissionPlan,item:AdmissionPlan['items'][number],liveGalleryRoot=plan.galleryRoot){
    let parent=liveGalleryRoot;const names:string[]=[];
    for(const name of [plan.creatorDirectory,item.sourceRelativePath]){
      const actual=await this.directorySpelling(parent,name);parent=path.join(parent,actual);
      await assertPathInsideLocalIngestRoot(liveGalleryRoot,parent);await regularDirectory(parent);
      names.push(actual);
    }
    return {creatorDirectory:names[0]!,workFolderName:names[1]!,sourcePath:names.join('/')};
  }

  /** Repair only this unfinished checkpoint's legacy case-only registration, never merge Works or rewrite decisions. */
  private alignIndexedRegistration(plan:AdmissionPlan,item:AdmissionPlan['items'][number],localId:number,scope:{creatorDirectory:string;workFolderName:string},liveGalleryRoot=plan.galleryRoot){
    const actual=path.resolve(liveGalleryRoot,scope.creatorDirectory,scope.workFolderName);
    const own=!this.db.isTransaction;this.db.exec(own?'BEGIN IMMEDIATE':'SAVEPOINT admission_case');
    try {
      const local=this.db.prepare(`SELECT l.*,f.root_path,f.relative_path creator_path,f.creator_id,f.gallery_folder_id,f.match_method parent_method,f.is_active parent_active,f.match_status parent_status
        FROM archive_catalog_local_works l JOIN archive_catalog_local_creator_folders f ON f.id=l.local_creator_folder_id WHERE l.id=?`).get(localId)!;
      if(!local||local.is_active!==1||local.parent_active!==1||local.parent_status!=='matched'||local.creator_id!==plan.creatorId||cmp(path.resolve(String(local.absolute_path)))!==cmp(actual))throw Error('Indexed directory ownership changed; review required');
      if(path.resolve(String(local.absolute_path))!==actual||local.creator_path!==scope.creatorDirectory){
        const decision=this.db.prepare("SELECT work_id,local_work_id,payload_json FROM archive_catalog_work_decisions WHERE decision_key=? AND state='active' AND kind='same_work'").get(`${plan.planId}:${item.key}`);
        const recorded=decision?JSON.parse(String(decision.payload_json)):null;
        if(process.platform!=='win32'||local.post_id!==null||local.relative_path!==scope.workFolderName||local.gallery_folder_id!==null||local.parent_method!=='manual-admission'
          ||decision?.local_work_id!==localId||decision.work_id!==local.work_id||recorded?.creatorId!==plan.creatorId||recorded?.absolutePath!==local.absolute_path
          ||recorded?.absolutePath!==item.targetPath||recorded?.rootPath!==plan.galleryRoot||recorded?.creatorFolderName!==plan.creatorDirectory
          ||recorded?.relativePath!==path.relative(plan.galleryRoot,item.targetPath)||cmp(path.resolve(String(local.root_path)))!==cmp(path.resolve(liveGalleryRoot))
          ||cmp(String(local.creator_path))!==cmp(scope.creatorDirectory))throw Error('Legacy directory spelling needs explicit review');
        // Do not adopt or retire a parent used by another local copy.
        if(this.db.prepare('SELECT id FROM archive_catalog_local_works WHERE local_creator_folder_id=? AND id<>? LIMIT 1').get(local.local_creator_folder_id,localId))throw Error('Legacy directory has other copies; review required');
        const parent=this.db.prepare('SELECT id,creator_id,is_active,match_status,absolute_path FROM archive_catalog_local_creator_folders WHERE root_path=? AND relative_path=?').get(path.resolve(liveGalleryRoot),scope.creatorDirectory);
        if(parent){
          if(parent.creator_id!==plan.creatorId||parent.is_active!==1||parent.match_status!=='matched'||cmp(path.resolve(String(parent.absolute_path)))!==cmp(path.dirname(actual))||this.db.prepare('SELECT id FROM archive_catalog_local_works WHERE local_creator_folder_id=? AND relative_path=?').get(parent.id,scope.workFolderName))throw Error('Canonical directory identity conflicts; review required');
          this.db.prepare('UPDATE archive_catalog_local_works SET local_creator_folder_id=?,absolute_path=? WHERE id=?').run(parent.id,actual,localId);
          this.db.prepare('UPDATE archive_catalog_local_creator_folders SET is_active=0 WHERE id=?').run(local.local_creator_folder_id);
        }else{
          this.db.prepare('UPDATE archive_catalog_local_creator_folders SET relative_path=?,folder_name=?,absolute_path=? WHERE id=?').run(scope.creatorDirectory,scope.creatorDirectory,path.dirname(actual),local.local_creator_folder_id);
          this.db.prepare('UPDATE archive_catalog_local_works SET absolute_path=? WHERE id=?').run(actual,localId);
        }
      }
      this.db.exec(own?'COMMIT':'RELEASE admission_case');
      invalidateGalleryStatisticsCache();
    }catch(error){this.db.exec(own?'ROLLBACK':'ROLLBACK TO admission_case; RELEASE admission_case');throw error;}
  }

  private async detachRecoveredMedia(plan:AdmissionPlan,item:AdmissionPlan['items'][number],localId:number,sourcePath:string){
    const removals=this.removals(plan,item).filter(r=>['image','video'].includes(r.entry.kind));
    if(!removals.length)return;
    const local=this.db.prepare('SELECT post_id,work_id FROM archive_catalog_local_works WHERE id=?').get(localId) as {post_id:number|null;work_id:number}|undefined;
    if(!local||this.db.prepare("SELECT id FROM archive_catalog_local_fulfillments WHERE local_work_id=? AND state='active'").get(localId)||
      this.db.prepare(`SELECT t.id FROM archive_catalog_download_tasks t JOIN archive_catalog_source_works s ON s.id=t.source_work_id
        WHERE s.work_id=? AND t.status IN ('claimed','downloading') LIMIT 1`).get(local.work_id))throw Error('Media recovery ownership or acquisition changed; review required');
    const post=this.db.prepare('SELECT id FROM posts WHERE source_path=? AND is_deleted=0 AND is_trashed=0').get(sourcePath) as {id:number}|undefined;
    if(local.post_id!==null&&local.post_id!==post?.id)throw Error('Recovery LocalWork Post changed; review required');
    if(!post)return;
    if(this.db.prepare('SELECT id FROM archive_catalog_local_works WHERE post_id=? AND id<>?').get(post.id,localId))throw Error('Recovery Post belongs to another LocalWork');
    const removedPaths=new Set(removals.map(r=>sourcePath+'/'+r.entry.relativePath));
    const members=this.db.prepare(`SELECT p.image_id,p.position,i.relative_path FROM post_items p JOIN images i ON i.id=p.image_id
      WHERE p.post_id=? ORDER BY p.position`).all(post.id) as {image_id:number;position:number;relative_path:string}[];
    const kept=members.filter(m=>!removedPaths.has(m.relative_path));
    if(kept.length===members.length)return;
    // Only the audited absent media is detached. No ID deletion or arbitrary topology repair.
    // The normal scoped scanner must still finish and mark absent Image rows inactive.
    const {postRepository}=await import('../db/repositories.js');
    postRepository.setPostItems(post.id,kept.map((m,n)=>({imageId:m.image_id,position:n+1})));
  }

  /** Read-only preparation for an all-child confirmation; apply repeats these guards under its execution lock. */
  async verifyUnstarted(raw:unknown):Promise<void> {
    const {plan,volumeCtx}=this.validate(raw,{requireWritable:true});this.idle();
    const liveInputRoot=await this.resolveLiveInputRoot(plan,volumeCtx);
    assertNewAdmissionOwnership(this.db,{...plan,inputRoot:liveInputRoot,targetVolumeId:volumeCtx.volumeId});
    await regularDirectory(liveInputRoot);await regularDirectory(volumeCtx.liveGalleryRoot);
    for(const item of plan.items){
      const source=path.join(liveInputRoot,item.sourceRelativePath);
      const target=this.liveTargetPath(volumeCtx.liveGalleryRoot,plan,item);
      await assertPathInsideLocalIngestRoot(liveInputRoot,source,{directChild:true});
      await assertPathInsideLocalIngestRoot(volumeCtx.liveGalleryRoot,target);
      if(await exists(target))throw Error(`${item.sourceRelativePath}: Target exists; never overwrite`);
      if(hash(await inventoryPlannedDirectory(source,item.manifest))!==hash(item.manifest))throw Error(`${item.sourceRelativePath}: Source changed since preview`);
    }
  }

  /** Each DB checkpoint commits before/after a filesystem step, never pretending rename is part of SQLite. */
  async apply(raw:unknown,options:{stopAfterMove?:boolean;continueReviewable?:boolean}={}) {
    assertStoragePersistentWritable(storageService, 'local folder admission execution');
    return runAdmissionExclusive(this.db,()=>this.applyConfirmed(raw,options));
  }

  private async applyConfirmed(raw:unknown,options:{stopAfterMove?:boolean;continueReviewable?:boolean}) {
    const {plan,volumeCtx}=this.validate(raw,{requireWritable:true});this.idle();
    assertNoLaterAdmissionCompletion(this.db,plan.planId,plan.items.map(item=>item.key));
    const {databaseManager}=await import('../db/database.js');const {appConfig}=await import('../config/env.js');
    const isRegisteredVolume=tableExists(this.db,'storage_volumes')&&Boolean(this.db.prepare('SELECT 1 FROM storage_volumes WHERE id=?').get(volumeCtx.volumeId));
    if(this.db!==databaseManager.connection||(!isRegisteredVolume&&cmp(path.resolve(volumeCtx.liveGalleryRoot))!==cmp(path.resolve(appConfig.galleryRoot))))throw Error('Admission database/gallery must match the scoped scanner configuration');
    const liveInputRoot=await this.resolveLiveInputRoot(plan,volumeCtx);
    await regularDirectory(volumeCtx.liveGalleryRoot);
    const hasPendingMove=plan.items.some(item=>{
      const st=this.db.prepare('SELECT state FROM archive_local_admission_items WHERE plan_id=? AND item_key=?').get(plan.planId,item.key) as {state:string}|undefined;
      return !st||st.state==='planned'||st.state==='move_intent';
    });
    if(hasPendingMove||await exists(liveInputRoot))await regularDirectory(liveInputRoot);
    const identity=new WorkIdentityService(this.db);
    const payload=json(plan);const prior=this.db.prepare('SELECT payload_json FROM archive_local_admission_plans WHERE plan_id=?').get(plan.planId) as {payload_json:string}|undefined;
    // Older checkpoints lack the new optional policy field. Compare normalized plans,
    // while retaining their original persisted payload and hash unchanged.
    if(prior&&json(admissionPlanSchema.parse(JSON.parse(prior.payload_json)))!==payload)throw Error('Plan ID content changed; new confirmation required');
    if(!prior){
      assertNewAdmissionOwnership(this.db,{...plan,inputRoot:liveInputRoot,targetVolumeId:volumeCtx.volumeId});
      const destination=await new LocalIngestDestinationService(this.db,volumeCtx.liveGalleryRoot).resolveNewTarget(plan.creatorId,plan.items[0].sourceRelativePath,undefined,{targetVolumeId:volumeCtx.volumeId});
      const expected=(await assertPathInsideLocalIngestRoot(volumeCtx.liveGalleryRoot,destination.creatorDirectory,{directChild:true})).relative;
      if(cmp(expected)!==cmp(plan.creatorDirectory))throw Error('Destination is no longer the selected legal creator directory');
      // Validate every untouched source/target before the first move.
      for(const item of plan.items){const target=this.liveTargetPath(volumeCtx.liveGalleryRoot,plan,item);
        if(await exists(target))throw Error(`${item.sourceRelativePath}: Target exists; never overwrite`);
        if(hash(await inventoryPlannedDirectory(path.join(liveInputRoot,item.sourceRelativePath),item.manifest))!==hash(item.manifest))throw Error(`${item.sourceRelativePath}: Source changed since preview`);}
      this.db.exec('SAVEPOINT admission_plan');
      try {
        if(tableHasColumn(this.db,'archive_local_admission_plans','target_volume_id')){
          this.db.prepare('INSERT INTO archive_local_admission_plans(plan_id,payload_json,content_hash,target_volume_id,target_volume_uuid) VALUES(?,?,?,?,?)').run(plan.planId,payload,hash(plan),volumeCtx.volumeId,volumeCtx.volumeUuid);
        }else{
          this.db.prepare('INSERT INTO archive_local_admission_plans(plan_id,payload_json,content_hash) VALUES(?,?,?)').run(plan.planId,payload,hash(plan));
        }
        for(const item of plan.items)this.db.prepare("INSERT INTO archive_local_admission_items(plan_id,item_key,state,manifest_json) VALUES(?,?,'planned','[]')").run(plan.planId,item.key);
        this.db.exec('RELEASE admission_plan');
      } catch(error) {this.db.exec('ROLLBACK TO admission_plan; RELEASE admission_plan');throw error;}
    }
    const results=[];const issues:Array<{key:string;issue:AdmissionExecutionIssue}>=[];
    const blockedWorks=new Map<number,string>();
    const ownershipScope={...plan,inputRoot:liveInputRoot,targetVolumeId:volumeCtx.volumeId};
    const assertItemOwnership=admissionItemOwnershipGuard(this.db,ownershipScope),assertCaseCheckpoint=foreignCaseCheckpointGuard(this.db,ownershipScope);
    for(const item of plan.items){
      let state=this.db.prepare('SELECT * FROM archive_local_admission_items WHERE plan_id=? AND item_key=?').get(plan.planId,item.key) as ItemState;
      if(!state)throw Error('Plan checkpoint missing; cannot infer progress');
      assertWorkNotRemoved(this.db,state.work_id);
      try {
        assertItemOwnership(item);
        assertCaseCheckpoint(item);
        if(options.continueReviewable&&state.state!=='completed'){
          let workId=state.work_id,blockedByItemKey:string|undefined;
          if(item.identity.kind==='same-as'){
            const dependency=this.db.prepare('SELECT state,work_id FROM archive_local_admission_items WHERE plan_id=? AND item_key=?').get(plan.planId,item.identity.itemKey) as Pick<ItemState,'state'|'work_id'>|undefined;
            if(!dependency)throw Error('Referenced plan checkpoint missing; cannot infer dependency');
            workId=dependency.work_id;
            if(dependency.state!=='completed')blockedByItemKey=item.identity.itemKey;
          }else if(item.identity.kind==='existing'){
            workId=workId??item.identity.workId??(item.identity.sourceWorkId===undefined?null:Number(this.db.prepare('SELECT work_id FROM archive_catalog_source_works WHERE id=?').get(item.identity.sourceWorkId)?.work_id??0));
          }
          blockedByItemKey=blockedByItemKey??(workId?blockedWorks.get(workId):undefined);
          if(blockedByItemKey){
            const issue:AdmissionExecutionIssue={kind:'dependency',code:'ADMISSION_DEPENDENCY_PENDING',message:'同一作品的前项尚未完成，本项等待前项处理后继续',blockedByItemKey};
            state.last_error=encodeAdmissionIssue(issue);
            this.db.prepare('UPDATE archive_local_admission_items SET last_error=? WHERE plan_id=? AND item_key=?').run(state.last_error,plan.planId,item.key);
            if(workId)blockedWorks.set(workId,item.key);
            issues.push({key:item.key,issue});results.push({key:item.key,...state,executionIssue:issue});continue;
          }
        }
        const source=path.join(liveInputRoot,item.sourceRelativePath),target=this.liveTargetPath(volumeCtx.liveGalleryRoot,plan,item);
        if(await exists(liveInputRoot))await assertPathInsideLocalIngestRoot(liveInputRoot,source,{directChild:true});
        await assertPathInsideLocalIngestRoot(volumeCtx.liveGalleryRoot,target);
        const sourceExists=await exists(source),targetExists=await exists(target);
        if(sourceExists===targetExists)throw Error('Both source and target exist or both are absent; review required');
        if(sourceExists){if(hash(await inventoryPlannedDirectory(source,item.manifest))!==hash(item.manifest))throw Error('Directory changed since confirmation; review required');}
        else {await this.reconcileAdvertisementRecycling(plan,item,volumeCtx.liveGalleryRoot,liveInputRoot);await this.retainRecoveredOriginals(plan,item,volumeCtx.liveGalleryRoot,liveInputRoot,volumeCtx.volumeId);await this.verifyTarget(plan,item,[],false,volumeCtx.liveGalleryRoot,liveInputRoot);}
        if(state.state==='planned'){
          if(!sourceExists)throw Error('No recorded move intent; cannot adopt target');
          await maintenanceOperationLock.runExclusive(async()=>{
            assertVolumeWritableForCommitSync(this.db,volumeCtx.volumeId,{expectedLiveRoot:volumeCtx.liveGalleryRoot});
            const {permanentDeletionService}=await import('./permanent-deletion-service.js');
            await permanentDeletionService.ensureDeferredRecoveryForVolumeWhileLocked(volumeCtx.volumeId);
            await fs.mkdir(path.dirname(target),{recursive:true});await regularDirectory(path.dirname(target));
          });
          if((await fs.stat(source,{bigint:true})).dev!==(await fs.stat(path.dirname(target),{bigint:true})).dev)throw Error('Cross-volume admission is not supported in V1');
          let sameAsLocalId:number|undefined;
          if(item.identity.kind==='same-as')sameAsLocalId=(this.db.prepare('SELECT local_work_id FROM archive_local_admission_items WHERE plan_id=? AND item_key=?').get(plan.planId,item.identity.itemKey) as {local_work_id:number}).local_work_id;
          const actualCreator=await this.directorySpelling(volumeCtx.liveGalleryRoot,plan.creatorDirectory);
          const actualTarget=path.join(volumeCtx.liveGalleryRoot,actualCreator,item.sourceRelativePath);
          const registration={creatorId:plan.creatorId,rootPath:volumeCtx.liveGalleryRoot,creatorFolderName:actualCreator,absolutePath:actualTarget,relativePath:path.relative(volumeCtx.liveGalleryRoot,actualTarget),title:item.displayTitle,
            ...(item.identity.kind==='existing'?{workId:item.identity.workId,sourceWorkId:item.identity.sourceWorkId}:{}),sameAsLocalId,reason:item.reason,key:`${plan.planId}:${item.key}`,localOnly:item.localOnly,
            ...(item.acceptExistingVersion?{acceptExistingVersion:true}:{})};
          const previous=this.db.prepare('SELECT payload_json FROM archive_catalog_work_decisions WHERE decision_key=?').get(registration.key);
          const legacy={...registration,rootPath:plan.galleryRoot,creatorFolderName:plan.creatorDirectory,absolutePath:item.targetPath,relativePath:path.relative(plan.galleryRoot,item.targetPath)};
          // Registration may have committed before the checkpoint: validate either exact historical input, never silently rewrite it.
          const mapped=identity.registerLocal(previous?.payload_json===json(legacy)?legacy:registration);
          this.db.prepare("UPDATE archive_local_admission_items SET state='move_intent',work_id=?,local_work_id=? WHERE plan_id=? AND item_key=?").run(mapped.workId,mapped.localWorkId,plan.planId,item.key);
          state={...state,state:'move_intent',work_id:mapped.workId,local_work_id:mapped.localWorkId};
        }
        if(state.state==='move_intent'){
          if(sourceExists){
            await maintenanceOperationLock.runExclusive(async()=>{
              assertVolumeWritableForCommitSync(this.db,volumeCtx.volumeId,{expectedLiveRoot:volumeCtx.liveGalleryRoot});
              if(await exists(target))throw Error('Target occupied');
              await fs.rename(source,target);
            });
          }
          if(options.stopAfterMove)throw Error('Simulated interruption after move');
          if(hash(await inventoryPlannedDirectory(target,item.manifest))!==hash(item.manifest))throw Error('Moved directory manifest differs');
          this.db.prepare("UPDATE archive_local_admission_items SET state='files_verified' WHERE plan_id=? AND item_key=?").run(plan.planId,item.key);state.state='files_verified';
        }
        if(state.state==='files_verified'){
          // Reversible exclusion, never deletion: retain only explicitly approved candidates
          // outside the gallery, with the same plan and relative names for safe replay.
          for(const ad of item.approvedAds){
            const from=path.join(target,ad),to=this.attachmentPath(plan,item,ad,liveInputRoot);
            await assertPathInsideLocalIngestRoot(target,from);await this.assertAdvertisementPath(plan,to,liveInputRoot);
            if(await exists(from)){
              await maintenanceOperationLock.runExclusive(async()=>{
                assertVolumeWritableForCommitSync(this.db,volumeCtx.volumeId,{expectedLiveRoot:volumeCtx.liveGalleryRoot});
                if(await exists(to))throw Error('Attachment target occupied');
                await fs.mkdir(path.dirname(to),{recursive:true});
                await this.assertAdvertisementPath(plan,to,liveInputRoot);
                if((await fs.stat(from,{bigint:true})).dev!==(await fs.stat(path.dirname(to),{bigint:true})).dev)throw Error('Cross-volume attachment exclusion unsupported');
                await fs.rename(from,to);
              });
            }
          }
          await this.verifyTarget(plan,item,[],false,volumeCtx.liveGalleryRoot,liveInputRoot);
          const scope=await this.indexedScope(plan,item,volumeCtx.liveGalleryRoot);
          this.alignIndexedRegistration(plan,item,state.local_work_id!,scope,volumeCtx.liveGalleryRoot);
          await this.detachRecoveredMedia(plan,item,state.local_work_id!,scope.sourcePath);
          const {scannerService}=await import('./scanner-service.js');
          const scan=await scannerService.scanCosCreators([scope.creatorDirectory],'local-folder-admission',{workFolderName:scope.workFolderName,volumeId:volumeCtx.volumeId});
          if(!scan||scan.status!=='completed'||scan.discoveryTrusted===false||scan.safetyGuard?.blocked){
            if(scan?.admissionIssue){
              // A typed content diagnosis cannot bypass the original full manifest.
              await this.verifyTarget(plan,item,[],false,volumeCtx.liveGalleryRoot,liveInputRoot);
              throw new AdmissionReviewRequiredError(scan.admissionIssue);
            }
            const detail=scan?.safetyGuard?.message??scan?.error_text??scan?.warning_text;
            throw Error(detail?`Scoped media indexing did not complete: ${detail}`:'Scoped media indexing did not complete');
          }
          const post=this.db.prepare('SELECT id,folder_id FROM posts WHERE source_path=? AND is_deleted=0 AND is_trashed=0').get(scope.sourcePath) as {id:number;folder_id:number}|undefined;
          if(!post)throw Error('Scoped Post was not found; keep files and retry indexing');
          const {ManagedCreatorService}=await import('./managed-creator-service.js');new ManagedCreatorService(this.db,volumeCtx.liveGalleryRoot).linkFolder(post.folder_id,{creatorId:plan.creatorId});
          identity.attachPost(state.local_work_id!,post.id);
          const {ArchiveCatalogService}=await import('./archive-catalog-service.js');await new ArchiveCatalogService(this.db).reconcileLocalCreators({rootPath:volumeCtx.liveGalleryRoot,volumeId:volumeCtx.volumeId,creators:[{creatorId:plan.creatorId,folderName:scope.creatorDirectory}],workFolderName:scope.workFolderName});
          this.db.prepare("UPDATE archive_local_admission_items SET state='indexed' WHERE plan_id=? AND item_key=?").run(plan.planId,item.key);state.state='indexed';
        }
        if(state.state==='indexed'){
          for(const id of item.excludeSourceIds)identity.excludeSource(state.local_work_id!,id,item.reason,`${plan.planId}:${item.key}:exclude:${id}`);
          if(item.primary)identity.choosePrimary(state.local_work_id!,item.reason);
          for(const acceptance of item.acceptVersions)new ArchiveLocalFulfillmentService(this.db).accept({decisionKey:`${plan.planId}:${item.key}:accept:${acceptance.sourceWorkId}`,localWorkId:state.local_work_id!,...acceptance});
          let upstreamOriginVerified=false;
          if(item.upstreamOrigin)upstreamOriginVerified=await this.fulfillUpstreamOrigin(plan,item,identity,state.work_id!,state.local_work_id!,volumeCtx,liveInputRoot);
          // Provenance is not a source binding or a fulfillment. If this step fails,
          // leave the indexed checkpoint intact; replay links it without moving again.
          if(plan.sourceEvidenceId!==undefined)new SourceEvidenceService(this.db).linkAdmission({
            observationId:plan.sourceEvidenceId,creatorId:plan.creatorId,workId:state.work_id!,localWorkId:state.local_work_id!,
            planId:plan.planId,itemKey:item.key,reason:item.reason,key:`admission-evidence:${plan.planId}:${item.key}`
          });
          if(plan.advertisementDisposition==='recycle_bin'&&item.approvedAds.length)await this.recycleItemAdvertisements(plan,item,
            item.approvedAds.map(ad=>item.manifest.find(entry=>entry.relativePath===ad)!),`plan:${plan.planId}`,item.reason,volumeCtx.liveGalleryRoot,liveInputRoot);
          this.db.prepare("UPDATE archive_local_admission_items SET state='completed',last_error=NULL WHERE plan_id=? AND item_key=?").run(plan.planId,item.key);state.state='completed';state.last_error=null;
          workTagAutoTagService.tryAutoTagWorkOnIngest(this.db, state.work_id);
          if(item.upstreamOrigin&&upstreamOriginVerified)await this.recycleUpstreamOriginAfterCompletion(item,volumeCtx.liveGalleryRoot);
        }
        const approvedRemovals=this.removals(plan,item);
        results.push({key:item.key,...state,approvedRemovals:approvedRemovals.filter(r=>!r.retainOriginal),retainedOriginals:approvedRemovals.filter(r=>r.retainOriginal).map(r=>({...r,preservedAt:path.join(target,RETAINED_ORIGINALS_DIRECTORY,r.entry.relativePath)})),excludedAttachments:item.approvedAds.map(ad=>({relativePath:ad,preservedAt:this.attachmentPath(plan,item,ad,liveInputRoot),status:approvedRemovals.some(r=>r.entry.relativePath===ad)?'removed_by_explicit_decision':'preserved'}))});
      } catch(e){
        const detail=e instanceof Error?e.message:String(e);
        const review=options.continueReviewable&&e instanceof AdmissionReviewRequiredError&&e.issue.kind==='review';
        const issue:AdmissionExecutionIssue=review?e.issue:{kind:'system',code:'ADMISSION_EXECUTION_PAUSED',message:admissionErrorMessage(detail)!,detail};
        state.last_error=options.continueReviewable?encodeAdmissionIssue(issue):detail;
        this.db.prepare('UPDATE archive_local_admission_items SET last_error=? WHERE plan_id=? AND item_key=?').run(state.last_error,plan.planId,item.key);
        if(!review)throw e;
        if(state.work_id)blockedWorks.set(state.work_id,item.key);
        issues.push({key:item.key,issue});results.push({key:item.key,...state,executionIssue:issue});
      }
    }return {planId:plan.planId,completed:issues.length===0,items:results,issues};
  }
}
