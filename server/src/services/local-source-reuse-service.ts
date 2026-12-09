import type { DatabaseSync } from 'node:sqlite';
import { existsSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { tableExists } from '../db/schema-compat.js';
import { chunkArray, SQLITE_IN_CHUNK_SIZE } from '../db/sql-chunk-utils.js';
import { PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER, PRIMARY_VOLUME_ID } from '../db/storage-volume-bootstrap.js';
import { createWorkTitleParser } from '../utils/work-title.js';
import { ArchiveLocalFulfillmentService, fulfillmentValidSql, localVersionSql } from './archive-local-fulfillment-service.js';
import { volumeRegistryService } from './volume-registry-service.js';

// Decision keys stay stable across suggestion-rule revisions.
const RULE='unique-work-title-v1';
const REVIEW_RULE='unique-work-title-v2-review-candidates';
type SourceInput={sourceOrder:string;label:string};
export type SourceReuseResult={sourceOrder:string;rawTitle:string;normalizedTitle:string;ruleVersion:string;
 status:'reuse'|'missing'|'review'|'existing';reason:string;workId?:number;localWorkId?:number;candidateWorkIds?:number[];satisfied:boolean};
type Local={id:number;work_id:number;absolute_path:string;post_id:number|null;is_active:number;identity_policy:string;
 provenance_json:string|null;folder_active:number;root_path:string;volume_id?:number;image_count:number;video_count:number};
export type LocalAvailability = 'online_usable' | 'offline_preserved' | 'blocked' | 'invalid';
export interface PrecomputedLocalAvailabilityEntry {
 availability: LocalAvailability;
 fingerprint: string;
}
export type PrecomputedLocalAvailabilityMap = Map<number, PrecomputedLocalAvailabilityEntry>;

/** Complete-set, read-only resolution, shared by preparation and import. Titles
 * produce rule decisions, never a claim of byte/content equality. */
export class LocalSourceReuseService {
 constructor(private readonly db:DatabaseSync){}

 /**
  * P1-1: Probe volume runtime state (with includeIndexedCounts: false & includeBackupProbe: false)
  * and filesystem lstatSync availability OUTSIDE SQLite BEGIN IMMEDIATE write transactions,
  * returning a DB-fingerprinted map so inside-tx evaluate() performs zero disk I/O and never
  * evicts volumeIndexedCountsCache.
  */
 prepareLocalAvailabilityForCreator(creatorId:number):PrecomputedLocalAvailabilityMap{
  return this.prepareLocalAvailabilityForCreators([creatorId]);
 }

 prepareLocalAvailabilityForCreators(creatorIds:Iterable<number>):PrecomputedLocalAvailabilityMap{
  const result: PrecomputedLocalAvailabilityMap = new Map();
  const uniqueIds = [...new Set([...creatorIds].filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (uniqueIds.length === 0) return result;
  const localsById = new Map<number, Local>();
  for (const chunk of chunkArray(uniqueIds, SQLITE_IN_CHUNK_SIZE)) {
   const placeholders = chunk.map(() => '?').join(', ');
   const byWorkRows = this.db.prepare(
    `SELECT l.*, f.is_active AS folder_active, f.root_path, f.volume_id
     FROM archive_catalog_local_works l
     JOIN archive_catalog_local_creator_folders f ON f.id = l.local_creator_folder_id
     JOIN archive_catalog_works w ON w.id = l.work_id
     WHERE w.creator_id IN (${placeholders})`
   ).all(...chunk) as Local[];
   for (const row of byWorkRows) localsById.set(row.id, row);

   const byFolderRows = this.db.prepare(
    `SELECT l.*, f.is_active AS folder_active, f.root_path, f.volume_id
     FROM archive_catalog_local_works l
     JOIN archive_catalog_local_creator_folders f ON f.id = l.local_creator_folder_id
     WHERE f.creator_id IN (${placeholders})`
   ).all(...chunk) as Local[];
   for (const row of byFolderRows) localsById.set(row.id, row);
  }
  const locals = [...localsById.values()];
  if (locals.length === 0) return result;

  const getVolumeById = this.createLazyVolumeProber();
  for (const local of locals) {
   const dbCheck = this.readDbAvailabilityContext(local);
   if (!dbCheck.ok) {
    result.set(local.id, { availability: 'invalid', fingerprint: dbCheck.fingerprint });
    continue;
   }
   const availability = this.probeLocalDiskAvailability(local, dbCheck, getVolumeById);
   result.set(local.id, { availability, fingerprint: dbCheck.fingerprint });
  }
  return result;
 }

 evaluate(
  creatorId:number,
  postId:string,
  inputs:SourceInput[],
  precomputedAvailability?:PrecomputedLocalAvailabilityMap,
  source = 'costuan'
 ):SourceReuseResult[]{
  const creator=this.db.prepare('SELECT canonical_name FROM archive_catalog_creators WHERE id=?').get(creatorId) as {canonical_name:string}|undefined;
  if(!creator)throw Error('Canonical creator not found');
  const names=[creator.canonical_name,...(this.db.prepare('SELECT alias FROM archive_catalog_creator_aliases WHERE creator_id=?').all(creatorId) as {alias:string}[]).map(x=>x.alias)];
  const parseTitle = createWorkTitleParser(names);
  const digitsKeyOf = (value: string) => (value.match(/\d+/g) ?? []).join();
  const strippedKeyOf = (value: string) => value.replace(/[\s\p{P}]/gu, '');

  const parsedInputs = inputs.map((i) => {
   const parsed = parseTitle(i.label);
   return {
    exactKey: parsed.exactKey,
    candidateKey: parsed.candidateKey,
    digitsKey: digitsKeyOf(parsed.exactKey),
    strippedKey: strippedKeyOf(parsed.exactKey)
   };
  });
  const counts=new Map<string,number>();for(const p of parsedInputs)counts.set(p.exactKey,(counts.get(p.exactKey)??0)+1);
  type WorkRow = {id:number;display_title:string;primary_local_work_id:number|null;has_local:number};
  type IndexedWork = WorkRow & { orderIdx: number; exactKey: string; candidateKey: string; digitsKey: string; strippedKey: string };
  const rawWorks=this.db.prepare(`SELECT w.id,w.display_title,w.primary_local_work_id,
   EXISTS(SELECT 1 FROM archive_catalog_local_works l WHERE l.work_id=w.id) AS has_local
   FROM archive_catalog_works w WHERE w.creator_id=?`).all(creatorId) as WorkRow[];
  const worksById = new Map<number, IndexedWork>();
  const worksByExactKey = new Map<string, IndexedWork[]>();
  const allWorksByDigitsKey = new Map<string, IndexedWork[]>();
  const localWorksByCandidateKey = new Map<string, IndexedWork[]>();
  const localWorksByDigitsKey = new Map<string, IndexedWork[]>();
  for (let idx = 0; idx < rawWorks.length; idx++) {
   const w = rawWorks[idx]!;
   const parsed = parseTitle(w.display_title);
   const indexed: IndexedWork = {
    ...w,
    orderIdx: idx,
    exactKey: parsed.exactKey,
    candidateKey: parsed.candidateKey,
    digitsKey: digitsKeyOf(parsed.exactKey),
    strippedKey: strippedKeyOf(parsed.exactKey)
   };
   worksById.set(indexed.id, indexed);
   const exactBucket = worksByExactKey.get(indexed.exactKey);
   if (exactBucket) exactBucket.push(indexed); else worksByExactKey.set(indexed.exactKey, [indexed]);
   const allDigitsBucket = allWorksByDigitsKey.get(indexed.digitsKey);
   if (allDigitsBucket) allDigitsBucket.push(indexed); else allWorksByDigitsKey.set(indexed.digitsKey, [indexed]);
   if (indexed.has_local) {
    if (indexed.candidateKey) {
     const candBucket = localWorksByCandidateKey.get(indexed.candidateKey);
     if (candBucket) candBucket.push(indexed); else localWorksByCandidateKey.set(indexed.candidateKey, [indexed]);
    }
    const localDigitsBucket = localWorksByDigitsKey.get(indexed.digitsKey);
    if (localDigitsBucket) localDigitsBucket.push(indexed); else localWorksByDigitsKey.set(indexed.digitsKey, [indexed]);
   }
  }
  const matchesVariant = (first: IndexedWork, second: { exactKey: string; strippedKey: string }) => {
   if (first.strippedKey === second.strippedKey) return true;
   const minLen = Math.min(first.exactKey.length, second.exactKey.length);
   if (minLen < 4) return false;
   const maxLen = Math.max(first.exactKey.length, second.exactKey.length);
   return (minLen / maxLen >= 0.7) && (first.exactKey.includes(second.exactKey) || second.exactKey.includes(first.exactKey));
  };

  const collection=this.db.prepare("SELECT id FROM archive_catalog_collections WHERE creator_id=? AND source=? AND source_collection_id=?").get(creatorId,source,postId) as {id:number}|undefined;
  const existingBySourceOrder = new Map<string, {id:number;work_id:number;satisfied:number}>();
  const bindingBySourceOrder = new Map<string, {work_id:number;state:string}>();
  if (collection) {
   const existingRows = this.db.prepare(
    `SELECT s.id, s.source_work_id, s.work_id, ${fulfillmentValidSql('s')} AS satisfied
     FROM archive_catalog_source_works s WHERE s.collection_id = ?`
   ).all(collection.id) as Array<{ id: number; source_work_id: string; work_id: number; satisfied: number }>;
   for (const row of existingRows) {
    existingBySourceOrder.set(String(row.source_work_id), { id: row.id, work_id: row.work_id, satisfied: row.satisfied });
   }
   const bindingRows = this.db.prepare(
    `SELECT b.source_work_id, b.work_id, d.state
     FROM archive_catalog_source_bindings b
     JOIN archive_catalog_work_decisions d ON d.id = b.decision_id
     WHERE b.collection_id = ?`
   ).all(collection.id) as Array<{ source_work_id: string; work_id: number; state: string }>;
   for (const row of bindingRows) {
    bindingBySourceOrder.set(String(row.source_work_id), { work_id: row.work_id, state: row.state });
   }
  }
  const getVolumeById = this.createLazyVolumeProber();
  return inputs.map((i,index)=>{
   const parsedInput = parsedInputs[index]!;
   const base:SourceReuseResult={sourceOrder:i.sourceOrder,rawTitle:i.label,normalizedTitle:parsedInput.exactKey,ruleVersion:REVIEW_RULE,status:'missing',satisfied:false,reason:'未发现可复用的同名本地作品'};
   // Equivalent to works.filter(w => w.has_local && isWorkTitleCandidate(w.display_title, i.label, names))
   const localCandidateMap = new Map<number, IndexedWork>();
   if (parsedInput.candidateKey) {
    for (const w of localWorksByCandidateKey.get(parsedInput.candidateKey) ?? []) {
     localCandidateMap.set(w.orderIdx, w);
    }
   }
   for (const w of localWorksByDigitsKey.get(parsedInput.digitsKey) ?? []) {
    if (!localCandidateMap.has(w.orderIdx) && matchesVariant(w, parsedInput)) {
     localCandidateMap.set(w.orderIdx, w);
    }
   }
   const localCandidates = localCandidateMap.size <= 1
    ? [...localCandidateMap.values()]
    : [...localCandidateMap.values()].sort((a, b) => a.orderIdx - b.orderIdx);

   const existing = existingBySourceOrder.get(String(i.sourceOrder));
   // Existing identity is never replaced by a name rule. A revoked rule is held,
   // not silently recreated, even after restart or a source refresh.
   if(existing){
    const boundLocal=this.db.prepare('SELECT id FROM archive_catalog_local_works WHERE work_id=?').get(existing.work_id);
    const explicit=this.db.prepare("SELECT id FROM archive_catalog_work_decisions WHERE source_work_id=? AND state='active' AND kind IN ('same_work','source_mapping','source_binding') ORDER BY id DESC LIMIT 1").get(existing.id) as {id:number}|undefined;
    if(!boundLocal && !explicit && localCandidates.some(w=>w.id!==existing.work_id))
     return {...base,status:'review',workId:existing.work_id,candidateWorkIds:localCandidates.map(w=>w.id),reason:'来源与本地候选已有不同Work ID；保留来源事实，待确认，不自动合并或重复获取'};
    const revoked=this.db.prepare("SELECT id FROM archive_catalog_work_decisions WHERE source_work_id=? AND kind='unique_name' AND state='revoked' ORDER BY id DESC LIMIT 1").get(existing.id) as {id:number}|undefined;
    const automatic=this.db.prepare("SELECT id,local_work_id FROM archive_catalog_work_decisions WHERE source_work_id=? AND kind='unique_name' AND state='active'").get(existing.id) as {id:number;local_work_id:number}|undefined;
    if(explicit && explicit.id>Math.max(revoked?.id??0,automatic?.id??0))return {...base,status:'existing',workId:existing.work_id,satisfied:!!existing.satisfied,reason:'复用后续人工确认的来源关系及版本决定'};
    if(automatic){
     const local=this.db.prepare('SELECT l.*,f.is_active AS folder_active,f.root_path,f.volume_id FROM archive_catalog_local_works l JOIN archive_catalog_local_creator_folders f ON f.id=l.local_creator_folder_id WHERE l.id=?').get(automatic.local_work_id) as Local|undefined;
     const availability = local ? this.evaluateLocalAvailability(local, precomputedAvailability, getVolumeById) : 'invalid';
     if (availability === 'offline_preserved') {
      if (!existing.satisfied) return {...base,status:'review',workId:existing.work_id,reason:'已有名称关联的本地版本变化或接受失效，待复核'};
      return {...base,status:'existing',workId:existing.work_id,localWorkId:local?.id,satisfied:true,reason:'所属存储卷当前离线，保留既有已接受本地版本'};
     }
     if(!local||availability!=='online_usable'||!existing.satisfied)return {...base,status:'review',workId:existing.work_id,reason:'已有名称关联的本地版本变化或接受失效，待复核'};
    }
    return {...base,status:revoked?'review':'existing',workId:existing.work_id,satisfied:!revoked&&!!existing.satisfied,reason:revoked?'名称关联已撤销，待人工纠正':automatic?'按唯一同名关联；本地已有，无需获取':'复用既有来源身份'};
   }
   const binding = bindingBySourceOrder.get(String(i.sourceOrder));
   if(binding?.state==='revoked')return {...base,status:'review',reason:'明确来源绑定已撤销，禁止自动重新关联'};
   const boundWork = binding ? worksById.get(binding.work_id) : undefined;
   const candidates = binding ? (boundWork ? [boundWork] : []) : (worksByExactKey.get(base.normalizedTitle) ?? []);
   if(!binding && localCandidates.some(w=>!candidates.some(exact=>exact.id===w.id)))
    return {...base,status:'review',candidateWorkIds:localCandidates.map(w=>w.id),reason:'发现格式或前缀不同的本地作品候选；待确认，不代表缺失或内容相同'};
   if(!binding && (counts.get(base.normalizedTitle)!==1 || candidates.length>1))return {...base,status:'review',reason:'同名冲突，完整来源清单或Work集合不唯一，待确认'};
   if(!candidates.length){
    // Suggestions only: never strip meaningful punctuation/numbers for identity.
    const variant = (allWorksByDigitsKey.get(parsedInput.digitsKey) ?? []).some((w) => matchesVariant(w, parsedInput));
    return variant?{...base,status:'review',reason:'标题可能是变体，非完全同名；仅作为候选，待确认'}:base;
   }
   const w=candidates[0];
   const locals=this.db.prepare(`SELECT l.*,f.is_active AS folder_active,f.root_path,f.volume_id FROM archive_catalog_local_works l JOIN archive_catalog_local_creator_folders f ON f.id=l.local_creator_folder_id WHERE l.work_id=?`).all(w.id) as Local[];
   if(!locals.length)return {...base,status:'review',workId:w.id,reason:'同名身份存在，但没有已索引本地副本，需确认复用范围'};
   const explicitBlock=this.db.prepare(`SELECT id FROM archive_catalog_work_decisions WHERE work_id=? AND (kind='different_work' AND state='active' OR kind IN ('same_work','unique_name') AND state='revoked') LIMIT 1`).get(w.id);
   if(!binding && (explicitBlock || locals.some(l=>l.identity_policy==='local_only')))return {...base,status:'review',workId:w.id,reason:'存在明确排除、禁止自动关联或撤销决定，名称规则不覆盖'};
   const local=locals.find(l=>l.id===w.primary_local_work_id) ?? (locals.length===1?locals[0]:undefined);
   if(!local)return {...base,status:'review',workId:w.id,reason:'同套多副本尚未明确主副本'};
   if(!this.usable(local, precomputedAvailability, getVolumeById))return {...base,status:'review',workId:w.id,localWorkId:local.id,reason:'本地副本离线、变化、未完成接纳或媒体索引，待核查而非已满足'};
   const policy=JSON.parse(local.provenance_json??'{}');
   if(policy.acceptExistingVersion!==true)return {...base,status:'review',workId:w.id,localWorkId:local.id,reason:'唯一同名候选，但尚未接受已有可用版本策略'};
   return {...base,status:'reuse',workId:w.id,localWorkId:local.id,satisfied:true,reason:binding?'按明确来源绑定复用本地已接受版本':'按唯一同名关联；本地已有，无需获取（非逐字节一致证明）'};
  });
 }

 private usable(
  l:Local,
  precomputedAvailability?:PrecomputedLocalAvailabilityMap,
  getVolumeById?:(volumeId: number) => ReturnType<typeof volumeRegistryService.probeVolumeById>
 ):boolean{
  return this.evaluateLocalAvailability(l, precomputedAvailability, getVolumeById)==='online_usable';
 }

 private createLazyVolumeProber(): (volumeId: number) => ReturnType<typeof volumeRegistryService.probeVolumeById> {
  const hasVolumesTable = tableExists(this.db, 'storage_volumes');
  const cache = new Map<number, ReturnType<typeof volumeRegistryService.probeVolumeById>>();
  return (volumeId: number) => {
   if (!hasVolumesTable) return undefined;
   if (cache.has(volumeId)) return cache.get(volumeId);
   const probed = volumeRegistryService.probeVolumeById(this.db, volumeId, {
    fullIdentityPreflight: false,
    requireVerifiedIdentity: true,
    readOnlyProbe: true,
    includeBackupProbe: false,
    includeIndexedCounts: false
   });
   cache.set(volumeId, probed);
   return probed;
  };
 }

 private readDbAvailabilityContext(l: Local):
  | {
     ok: false;
     fingerprint: string;
    }
  | {
     ok: true;
     fingerprint: string;
     postSourcePath: string;
     media: Array<{ relative_path: string; file_size: number; mtime_ms: number }>;
     volId: number;
     volumeRow: { id: number; root_path: string; is_enabled: number; canonical_root_key: string; identity_meta_json: string | null } | undefined;
    } {
  const volId = l.volume_id ?? PRIMARY_VOLUME_ID;
  const volumeRow = tableExists(this.db, 'storage_volumes')
   ? (this.db.prepare('SELECT id, root_path, is_enabled, canonical_root_key, identity_meta_json FROM storage_volumes WHERE id = ?').get(volId) as
      | { id: number; root_path: string; is_enabled: number; canonical_root_key: string; identity_meta_json: string | null }
      | undefined)
   : undefined;
  const baseFp = `${l.id}|${l.is_active}|${l.folder_active}|${l.post_id ?? ''}|${l.image_count}|${l.video_count}|${l.root_path}|${l.absolute_path}|${volId}|${volumeRow?.is_enabled ?? ''}|${volumeRow?.canonical_root_key ?? ''}|${volumeRow?.identity_meta_json ?? ''}`;
  if (!l.is_active || !l.folder_active || !l.post_id || l.image_count + l.video_count === 0) {
   return { ok: false, fingerprint: `${baseFp}|invalid-base` };
  }
  if (this.db.prepare("SELECT 1 FROM archive_local_admission_items WHERE local_work_id=? AND state<>'completed'").get(l.id)) {
   return { ok: false, fingerprint: `${baseFp}|pending-admission` };
  }
  const post = this.db.prepare('SELECT source_path FROM posts WHERE id=? AND is_deleted=0 AND is_trashed=0').get(l.post_id) as { source_path: string } | undefined;
  const foldComparePath = (value: string) => (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value));
  if (!post || foldComparePath(path.resolve(l.root_path, post.source_path)) !== foldComparePath(l.absolute_path)) {
   return { ok: false, fingerprint: `${baseFp}|invalid-post` };
  }
  const media = this.db.prepare('SELECT i.relative_path,i.file_size,i.mtime_ms FROM post_items p JOIN images i ON i.id=p.image_id WHERE p.post_id=? AND i.is_deleted=0 AND i.is_trashed=0 ORDER BY i.id ASC').all(l.post_id) as Array<{ relative_path: string; file_size: number; mtime_ms: number }>;
  if (media.length !== l.image_count + l.video_count) {
   return { ok: false, fingerprint: `${baseFp}|media-mismatch:${media.length}` };
  }
  const mediaDigest = createHash('sha256')
   .update(media.map((m) => `${m.relative_path}:${m.file_size}:${m.mtime_ms}`).join('\n'))
   .digest('hex');
  return {
   ok: true,
   fingerprint: `${baseFp}|${post.source_path}|${media.length}|${mediaDigest}`,
   postSourcePath: post.source_path,
   media,
   volId,
   volumeRow
  };
 }

 private probeLocalDiskAvailability(
  l: Local,
  dbCheck: Extract<ReturnType<LocalSourceReuseService['readDbAvailabilityContext']>, { ok: true }>,
  getVolumeById: (volumeId: number) => ReturnType<typeof volumeRegistryService.probeVolumeById>
 ): LocalAvailability {
  let effectiveRoot = l.root_path;
  let effectiveAbsolutePath = l.absolute_path;
  const { volId, volumeRow, postSourcePath, media } = dbCheck;
  if (volumeRow !== undefined) {
   const fold = (value: string) => (process.platform === 'win32' ? value.toLocaleLowerCase() : value);
   const isRegisteredRealVolume =
    volumeRow.root_path !== PRIMARY_VOLUME_BOOTSTRAP_PLACEHOLDER
    && (volId !== PRIMARY_VOLUME_ID
      || fold(path.resolve(volumeRow.root_path)) === fold(path.resolve(l.root_path))
      || !existsSync(l.absolute_path));
   if (isRegisteredRealVolume) {
    const volInfo = getVolumeById(volId);
    if (!volInfo) return 'blocked';
    if (volInfo.state === 'offline_preserved' || volInfo.state === 'disabled') {
     return 'offline_preserved';
    }
    if (volInfo.state !== 'online_verified') {
     return 'blocked';
    }
    effectiveRoot = volInfo.volume.root_path;
    effectiveAbsolutePath = path.resolve(effectiveRoot, postSourcePath);
   }
  }

  try {
   const dir = lstatSync(effectiveAbsolutePath);
   if (!dir.isDirectory() || dir.isSymbolicLink()) return 'invalid';
   for (const m of media) {
    const file = path.resolve(effectiveRoot, m.relative_path);
    const relative = path.relative(effectiveAbsolutePath, file);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return 'invalid';
    const s = lstatSync(file);
    if (!s.isFile() || s.isSymbolicLink() || s.size !== m.file_size || Math.abs(s.mtimeMs - m.mtime_ms) > 1) return 'invalid';
   }
   return 'online_usable';
  } catch {
   return 'invalid';
  }
 }

 private evaluateLocalAvailability(
  l:Local,
  precomputedAvailability?:PrecomputedLocalAvailabilityMap,
  getVolumeById?:(volumeId: number) => ReturnType<typeof volumeRegistryService.probeVolumeById>
 ):LocalAvailability{
  const dbCheck = this.readDbAvailabilityContext(l);
  if (!dbCheck.ok) return 'invalid';

  if (precomputedAvailability !== undefined) {
   // Inside BEGIN IMMEDIATE: pure DB TOCTOU fingerprint match against outside-tx probe.
   // Never run disk lstatSync or volumeRegistryService.probeVolumeById while holding write lock!
   // Check frozen-disabled volume state BEFORE fingerprint comparison (baseFp includes is_enabled)
   // so a volume disabled in the pre-tx window stays offline_preserved rather than failing into review.
   if (dbCheck.volumeRow && dbCheck.volumeRow.is_enabled === 0) {
    return 'offline_preserved';
   }
   const entry = precomputedAvailability.get(l.id);
   if (!entry || entry.fingerprint !== dbCheck.fingerprint) {
    return 'invalid';
   }
   return entry.availability;
  }

  return this.probeLocalDiskAvailability(l, dbCheck, getVolumeById ?? this.createLazyVolumeProber());
 }

 /** Called only after SourceWork insertion in the same import transaction. */
 accept(sourceId:number,result:SourceReuseResult,precomputedAvailability?:PrecomputedLocalAvailabilityMap):void{
  if(result.status==='review'){
   const prefix = `${RULE}:source:${sourceId}:accept:`;
   const upper = `${RULE}:source:${sourceId}:accept;`;
   this.db.prepare(`UPDATE archive_catalog_local_fulfillments SET state='stale' WHERE source_work_id=? AND state='active' AND decision_id IN
    (SELECT id FROM archive_catalog_work_decisions WHERE decision_key >= ? AND decision_key < ? AND kind='accept_version')`).run(sourceId, prefix, upper);
   return;
  }
  if(result.status!=='reuse'||!result.satisfied||!result.localWorkId||!result.workId)return;
  let preverifiedOnlineLocalWorkId: number | undefined;
  if (precomputedAvailability !== undefined) {
   const localRow = this.db.prepare(
    `SELECT l.*, f.is_active AS folder_active, f.root_path, f.volume_id
     FROM archive_catalog_local_works l
     JOIN archive_catalog_local_creator_folders f ON f.id = l.local_creator_folder_id
     WHERE l.id = ?`
   ).get(result.localWorkId) as Local | undefined;
   if (!localRow || this.evaluateLocalAvailability(localRow, precomputedAvailability) !== 'online_usable') {
    throw new Error('接受版本的本地目录在事务期间已失效，已中止自动复用接受。');
   }
   preverifiedOnlineLocalWorkId = result.localWorkId;
  }
  const key=`${RULE}:source:${sourceId}`;
  const evidence=JSON.stringify(result);
  this.db.prepare(`INSERT INTO archive_catalog_work_decisions(decision_key,kind,work_id,local_work_id,source_work_id,reason,payload_json)
   VALUES (?,'unique_name',?,?,?,?,?) ON CONFLICT(decision_key) DO NOTHING`).run(key,result.workId,result.localWorkId,sourceId,result.reason,evidence);
  // An admission same_work decision already backs the actual local identity.
  const tasks=this.db.prepare('SELECT id,status FROM archive_catalog_download_tasks WHERE source_work_id=? ORDER BY id').all(sourceId) as {id:number;status:string}[];
  if(tasks.some(t=>['claimed','downloading'].includes(t.status)))return;
  const snapshot=this.db.prepare(`SELECT ${localVersionSql('l')} AS snapshot FROM archive_catalog_local_works l WHERE l.id=?`).get(result.localWorkId) as {snapshot:string};
  const fingerprint=createHash('sha256').update(snapshot.snapshot).digest('hex');
  new ArchiveLocalFulfillmentService(this.db).accept({
   decisionKey:`${key}:accept:${fingerprint}`,
   sourceWorkId:sourceId,
   localWorkId:result.localWorkId,
   taskIds:tasks.map(t=>t.id),
   reason:result.reason,
   preverifiedOnlineLocalWorkId
  });
 }
}
