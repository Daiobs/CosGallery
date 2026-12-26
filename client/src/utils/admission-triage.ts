import type {
  AdmissionAction,
  AdmissionDirectory,
  AdmissionItem,
  AdmissionStructureLayout,
  AdmissionWork
} from '../types/local-admission';
import { admissionAction, isAdmissionCompletedLater } from './admission-ui';

export interface AdmissionNetSummary {
  netImages: number;
  adImages: number;
  adOther: number;
  totalImages: number;
  videos: number;
  other: number;
  bytes: number;
  netBytes: number;
}

export interface AdmissionCountComparison {
  exactMatch: boolean;
  imageDelta: number;
  videoDelta: number;
  label: string;
}

export type AdmissionReviewIssueFilter =
  | 'all'
  | 'clean_structure'
  | 'candidates'
  | 'batch_candidate'
  | 'target_conflict'
  | 'read_error'
  | 'structure';

export type AdmissionReviewSortMode = 'triage' | 'original' | 'size_desc';

export interface TriageRowRef {
  batchId: string;
  item: AdmissionItem;
  getAction: () => AdmissionAction;
  setAction: (next: AdmissionAction) => void;
  getWork?: () => AdmissionWork | undefined;
  setWork?: (next: AdmissionWork | undefined) => void;
}

export interface BatchDraftSnapshot {
  batchId: string;
  key: string;
  previousAction: AdmissionAction;
  previousWork?: AdmissionWork;
}

export interface BatchDraftOpResult {
  changed: number;
  skippedClusters?: number;
  snapshots: BatchDraftSnapshot[];
  message: string;
}

export interface CleanDuplicateClusterPlan {
  batchId: string;
  clusterId: string;
  keeper: TriageRowRef;
  toSkip: TriageRowRef[];
  netImages: number;
  videos: number;
  netBytes: number;
  mediaManifestSignature: string;
}

export const admissionStructureLayoutLabels: Record<AdmissionStructureLayout, string> = {
  flat: '单层平铺目录',
  root_images_single_video_dir: '常规单套（根图 + 视频子目录，保留原结构）',
  single_media_subdir: '单一媒体子目录（保留原结构）',
  multi_branch: '多分支媒体子目录（需核对是否多套）',
  deep_nested: '深层嵌套媒体子目录（需核对边界）',
  mixed_levels: '图/视频跨层级分布（需核对是否同套）',
  nested_archives: '含未解压压缩包（本页不自动解压）',
  ads_only: '仅广告图片（无正片媒体）'
};

export type AdmissionDirStatusFilter = 'attention' | 'all' | 'new' | 'title_match' | 'in_gallery_disk';

export const admissionDirectoryStatusLabels: Record<NonNullable<AdmissionDirectory['galleryStatus']>, string> = {
  new: '未见',
  in_gallery_disk: '图库已有目录',
  title_exact: '标题命中',
  title_similar: '标题相近'
};

export function isAttentionAdmissionDirectory(dir: Pick<AdmissionDirectory, 'galleryStatus'>): boolean {
  return dir.galleryStatus !== 'in_gallery_disk';
}

export function isUnseenAdmissionDirectory(dir: AdmissionDirectory): boolean {
  // Older directory responses omit galleryStatus. Keep their original selection behavior.
  return dir.selectable && (!dir.galleryStatus || dir.galleryStatus === 'new');
}

export function defaultAdmissionDirSelection(directories: readonly AdmissionDirectory[]): string[] {
  return directories.filter(isUnseenAdmissionDirectory).map((dir) => dir.name);
}

export function canSelectNonGalleryDirectory(dir: AdmissionDirectory): boolean {
  return dir.selectable && isAttentionAdmissionDirectory(dir);
}

export function nonGalleryAdmissionDirSelection(directories: readonly AdmissionDirectory[]): string[] {
  return directories.filter(canSelectNonGalleryDirectory).map((dir) => dir.name);
}

export function retainMissingDirectories(items: readonly AdmissionDirectory[], selected: readonly string[]): AdmissionDirectory[] {
  const names = new Set(items.map(item => item.name));
  return [...items, ...selected.filter(name => !names.has(name)).map(name => ({
    name, selectable: false, reason: '原目录已不存在，请取消并选择整理后的目录。',
    matchedCreatorIds: [], matchesSelectedCreator: false
  }))];
}

export function admissionDirectoryRange(
  items: readonly AdmissionDirectory[], selected: readonly string[], filter: AdmissionDirStatusFilter, search: string
) {
  const query = search.trim().toLocaleLowerCase();
  const visible = items.filter(dir => {
    if (filter === 'attention' && !isAttentionAdmissionDirectory(dir)) return false;
    if (filter === 'new' && !isUnseenAdmissionDirectory(dir)) return false;
    if (filter === 'in_gallery_disk' && dir.galleryStatus !== 'in_gallery_disk') return false;
    if (filter === 'title_match' && dir.galleryStatus !== 'title_exact' && dir.galleryStatus !== 'title_similar') return false;
    return !query || dir.name.toLocaleLowerCase().includes(query);
  });
  const chosen = new Set(selected);
  const selectable = visible.filter(dir => dir.selectable).map(dir => dir.name);
  const hidden = items.filter(dir => dir.selectable).length - selectable.length;
  const hiddenSelected = chosen.size - visible.filter(dir => chosen.has(dir.name)).length;
  return { visible, selectable, hidden, hiddenSelected };
}

export function defaultAdmissionDirStatusFilter(
  directories: readonly AdmissionDirectory[],
  preservedSelectedNames?: readonly string[]
): AdmissionDirStatusFilter {
  if (preservedSelectedNames && preservedSelectedNames.length > 0) {
    const selectedSet = new Set(preservedSelectedNames);
    const preservesInGallery = directories.some(
      (dir) => selectedSet.has(dir.name) && dir.galleryStatus === 'in_gallery_disk'
    );
    if (preservesInGallery) return 'all';
  }
  const hasInGallery = directories.some((dir) => dir.galleryStatus === 'in_gallery_disk');
  const hasAttention = directories.some((dir) => isAttentionAdmissionDirectory(dir));
  return hasInGallery && hasAttention ? 'attention' : 'all';
}

export const admissionReviewIssueFilterLabels: Record<AdmissionReviewIssueFilter, string> = {
  all: '全部原因',
  clean_structure: '仅纯结构提示（无冲突无候选）',
  candidates: '已有作品候选',
  batch_candidate: '本批重复候选',
  target_conflict: '目标路径冲突',
  structure: '全部结构提示',
  read_error: '读取/预览失败'
};

export const admissionReviewSortLabels: Record<AdmissionReviewSortMode, string> = {
  triage: '按核对优先级（冲突/错误置底）',
  original: '按原目录顺序',
  size_desc: '按体积从大到小'
};

/**
 * Computes net feature media counts excluding automatic ad images, with safe fallback for legacy drafts.
 */
export function netAdmissionSummary(item: AdmissionItem): AdmissionNetSummary {
  const ads = item.ads ?? [];
  const adImages = item.summary.adImages ?? ads.filter((a) => a.automatic === true).length;
  const adOther = item.summary.adOther ?? Math.max(0, ads.length - adImages);
  const netImages = item.summary.netImages ?? Math.max(0, item.summary.images - adImages);
  const adBytes = ads.reduce((total, ad) => total + (Number.isFinite(ad.size) ? Math.max(0, ad.size) : 0), 0);
  const netBytes = item.summary.netBytes ?? Math.max(0, item.summary.bytes - adBytes);
  return {
    netImages,
    adImages,
    adOther,
    totalImages: item.summary.images,
    videos: item.summary.videos,
    other: item.summary.other,
    bytes: item.summary.bytes,
    netBytes
  };
}

/**
 * Compares pending item's ad-excluded net media count against an existing work candidate.
 * Informational only — equal counts never prove content identity.
 */
export function compareAdmissionCounts(
  item: AdmissionItem,
  candidate: Pick<AdmissionWork, 'images' | 'videos'>
): AdmissionCountComparison {
  const net = netAdmissionSummary(item);
  const imageDelta = net.netImages - candidate.images;
  const videoDelta = net.videos - candidate.videos;
  if (imageDelta === 0 && videoDelta === 0) {
    return { exactMatch: true, imageDelta: 0, videoDelta: 0, label: '与登记数量一致' };
  }
  const parts: string[] = [];
  if (imageDelta !== 0) parts.push(`${imageDelta > 0 ? '+' : ''}${imageDelta} 图`);
  if (videoDelta !== 0) parts.push(`${videoDelta > 0 ? '+' : ''}${videoDelta} 视频`);
  return {
    exactMatch: false,
    imageDelta,
    videoDelta,
    label: `待入库比登记数 ${parts.join(' / ')}`
  };
}

export function comparePeerCounts(item: AdmissionItem, peerItem: AdmissionItem): string {
  const a = netAdmissionSummary(item);
  const b = netAdmissionSummary(peerItem);
  const imgDiff = b.netImages - a.netImages;
  const vidDiff = b.videos - a.videos;
  // Equal folder totals can hide different attachment deductions.
  const sameBytes = a.netBytes === b.netBytes;
  if (imgDiff === 0 && vidDiff === 0 && sameBytes) return '净媒体数与体积一致';
  if (imgDiff === 0 && vidDiff === 0) return '净媒体数一致（体积不同）';
  const parts: string[] = [];
  if (imgDiff !== 0) parts.push(`${imgDiff > 0 ? '+' : ''}${imgDiff} 图`);
  if (vidDiff !== 0) parts.push(`${vidDiff > 0 ? '+' : ''}${vidDiff} 视频`);
  return `对方比本项 ${parts.join(' / ')}`;
}

export function isTargetConflictItem(item: AdmissionItem): boolean {
  return item.conflicts.includes('target exists') || Boolean(item.reviewIssues?.includes('target_conflict'));
}

export function isReadErrorItem(item: AdmissionItem): boolean {
  return Boolean(item.reviewIssues?.includes('read_error'));
}

/**
 * Strict guardrail: ONLY true when an item has ONLY structural boundary notices and ZERO conflicts,
 * ZERO read errors, ZERO existing candidates, ZERO unresolved within-batch duplicates,
 * ZERO nested unextracted archives, ZERO ads-only shell, and ZERO scope-review/later-completion risk.
 */
export function isCleanStructuralItem(item: AdmissionItem): boolean {
  if (isAdmissionCompletedLater(item)) return false;
  if (item.currentDisposition) return false;
  if (item.scopeReviewRequired) return false;
  if (item.conflicts.length > 0) return false;
  if (item.candidates.length > 0 || item.candidatesTruncated) return false;
  if (item.peerCandidates?.length || item.peerCandidatesTruncated) return false;
  if (item.structureSummary?.nestedArchiveCount) return false;
  if (item.structureSummary?.layout === 'ads_only') return false;
  if (!item.structureWarnings?.length && !item.needsBoundaryReview) return false;
  if (item.reviewIssues?.length && !item.reviewIssues.every((issue) => issue === 'structure')) return false;
  return true;
}

export function matchesIssueFilter(item: AdmissionItem, filter: AdmissionReviewIssueFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'clean_structure') return isCleanStructuralItem(item);
  if (filter === 'candidates') {
    return (
      item.candidates.length > 0 ||
      Boolean(item.candidatesTruncated) ||
      Boolean(
        item.reviewIssues?.some((i) =>
          ['title_exact', 'title_similar', 'multiple_candidates', 'existing_path'].includes(i)
        )
      )
    );
  }
  if (filter === 'batch_candidate') {
    return Boolean(item.peerCandidates?.length || item.peerCandidatesTruncated || item.reviewIssues?.includes('batch_candidate'));
  }
  if (filter === 'target_conflict') return isTargetConflictItem(item);
  if (filter === 'read_error') return isReadErrorItem(item);
  if (filter === 'structure') {
    return Boolean(item.structureWarnings?.length || item.needsBoundaryReview || item.reviewIssues?.includes('structure'));
  }
  return true;
}

/**
 * Priority ordering for Step 2 triage:
 * Clean actionable items and existing/duplicate/structural review items appear FIRST;
 * hard target conflicts (5) and unreadable/failed directories (6) sink to the bottom so they
 * never bury genuine new sets.
 */
export function triagePriority(item: AdmissionItem): number {
  if (isReadErrorItem(item)) return 6;
  if (isTargetConflictItem(item)) return 5;
  if (item.reviewIssues?.includes('multiple_candidates')) return 4;
  if (item.group === 'A' && !item.reviewIssues?.length && !item.structureWarnings?.length && !item.candidates.length) {
    return 0;
  }
  if (
    item.candidates.length > 0 ||
    item.reviewIssues?.some((i) => ['title_exact', 'title_similar', 'existing_path'].includes(i)) ||
    item.group === 'B' ||
    (item.group === 'C' &&
      !item.peerCandidates?.length &&
      !item.peerCandidatesTruncated &&
      !item.reviewIssues?.includes('batch_candidate'))
  ) {
    return 1;
  }
  if (item.peerCandidates?.length || item.peerCandidatesTruncated || item.reviewIssues?.includes('batch_candidate')) {
    return 2;
  }
  if (item.structureWarnings?.length || item.needsBoundaryReview || item.reviewIssues?.includes('structure')) {
    return 3;
  }
  return 4;
}

export function sortTriageItems<T>(
  entries: readonly T[],
  getItem: (entry: T) => AdmissionItem,
  mode: AdmissionReviewSortMode
): T[] {
  if (mode === 'original') return [...entries];
  const indexed = entries.map((entry, idx) => ({ entry, idx, item: getItem(entry) }));
  if (mode === 'size_desc') {
    indexed.sort((a, b) => (b.item.summary.bytes - a.item.summary.bytes) || (a.idx - b.idx));
    return indexed.map((x) => x.entry);
  }
  indexed.sort((a, b) => {
    const pa = triagePriority(a.item);
    const pb = triagePriority(b.item);
    if (pa !== pb) return pa - pb;
    // Keep within-batch duplicates clustered adjacently in triage mode
    if (pa === 2) {
      const ca = a.item.peerClusterId ?? '';
      const cb = b.item.peerClusterId ?? '';
      if (ca !== cb) return ca < cb ? -1 : 1;
    }
    return a.idx - b.idx;
  });
  return indexed.map((x) => x.entry);
}

function cloneAction(action: AdmissionAction): AdmissionAction {
  return {
    ...action,
    ...(action.approvedAds ? { approvedAds: [...action.approvedAds] } : {}),
    ...(action.acceptSourceIds ? { acceptSourceIds: [...action.acceptSourceIds] } : {}),
    ...(action.cancelledAds ? { cancelledAds: [...action.cancelledAds] } : {})
  };
}

function extractLeadingOrderNumber(name: string): number {
  const match = /^(?:\[[^\]]{1,24}\]\s*|【[^】]{1,24}】\s*)?(?:no\.?\s*)?0*(\d{1,6})(?=$|[\s._\-[\]()【】])/iu.exec(
    name.normalize('NFKC').trim()
  );
  return match ? Number(match[1]) : Number.POSITIVE_INFINITY;
}

const STRONG_PEER_MATCH_KINDS = new Set(['exact', 'candidate']);

/**
 * Extracts explicit split/part, version/edition, and release-date differentiator tokens from a folder name.
 * Two directories whose differentiator signatures disagree (e.g. Part A vs Part B, 上 vs 下,
 * RED.Ver vs BLUE.Ver, V1 vs V2, 2024-03 vs 2025-03) are treated as distinct sets/editions and
 * MUST NEVER be silently collapsed by batch duplicate resolution.
 */
export function extractVariantDifferentiatorSignature(name: string): string {
  const text = name.normalize('NFKC').toLowerCase();
  const tokens = new Set<string>();

  for (const m of text.matchAll(/(?:^|[^a-z0-9])(?:part|pt)\.?\s*0*([a-z]|\d{1,3})(?=$|[^a-z0-9])/giu)) {
    tokens.add(`part:${m[1]}`);
  }
  for (const m of text.matchAll(/(?:^|[^a-z0-9])(?:vol(?:ume)?|ep(?:isode)?|disc|cd)\.?\s*0*(\d{1,3}|[a-z])(?=$|[^a-z0-9])/giu)) {
    tokens.add(`vol:${m[1]}`);
  }
  for (const m of text.matchAll(/第\s*0*(\d{1,3}|[一二三四五六七八九十]+)\s*[部季卷集期篇弹册]/gu)) {
    tokens.add(`zh_ord:${m[1]}`);
  }
  for (const m of text.matchAll(/([上中下前后])(?:篇|集|部|册|卷)/gu)) {
    tokens.add(`zh_split:${m[1]}`);
  }
  for (const m of text.matchAll(/(?:^|[\s._\-[\]()【】（）/—])([上中下])(?=$|[\s._\-[\]()【】（）/—])/gu)) {
    tokens.add(`zh_split:${m[1]}`);
  }
  for (const m of text.matchAll(/(?:^|[^a-z0-9])v(?:er(?:sion)?)?\.?\s*0*(\d+(?:\.\d+)?)(?=$|[^a-z0-9])/giu)) {
    tokens.add(`ver:${m[1]}`);
  }
  for (const m of text.matchAll(/(?:^|[^a-z0-9])ver(?:sion)?\s*[._-]?\s*([a-z]|[a-z]\d+)(?=$|[^a-z0-9])/giu)) {
    tokens.add(`named_ver:${m[1]}`);
  }
  for (const m of text.matchAll(
    /(?:^|[^a-z0-9])([a-z0-9]{1,16})(?:\s*[._-]\s*|\s+)ver(?:sion)?(?=$|[^a-z0-9])/giu
  )) {
    tokens.add(`named_ver:${m[1]}`);
  }
  for (const m of text.matchAll(
    /(完整版|精修版|精修|未修版|未修|原图版|原图|无水印版|无水印|未删减版|未删减|限定版|特典版|特别版|重制版|重置版|高清版|修图版|自摄|差分|无圣光|圣光版|番外|特典|花絮|合集|打包)/gu
  )) {
    tokens.add(`zh_ed:${m[1]}`);
  }
  for (const m of text.matchAll(
    /(?:^|[^a-z0-9])(4k|8k|raw|r18|nsfw|sfw|uncensored|censored|bonus|extra|making|bts)(?=$|[^a-z0-9])/giu
  )) {
    tokens.add(`en_ed:${m[1]}`);
  }
  for (const m of text.matchAll(
    /(?:^|[^\d])((?:19|20)\d{2})\s*[年.\-/]\s*(0?[1-9]|1[0-2])(?:\s*[月.\-/]\s*(0?[1-9]|[12]\d|3[01])日?)?(?!\d)/gu
  )) {
    const day = m[3] ? `-${m[3].padStart(2, '0')}` : '';
    tokens.add(`date:${m[1]}-${m[2]!.padStart(2, '0')}${day}`);
  }
  for (const m of text.matchAll(/(?:^|[^\d])((?:19|20)\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])?(?!\d)/gu)) {
    const day = m[3] ? `-${m[3]}` : '';
    tokens.add(`date:${m[1]}-${m[2]}${day}`);
  }
  for (const m of text.matchAll(/(?:^|[^\d])((?:19|20)\d{2})(?:年)?(?=$|[^\d])/gu)) {
    tokens.add(`year:${m[1]}`);
  }

  return [...tokens].sort().join('|');
}

function hasDirectStrongPeerEdge(a: AdmissionItem, b: AdmissionItem): boolean {
  const forward = a.peerCandidates?.find((p) => p.sourceRelativePath === b.sourceRelativePath);
  const reverse = b.peerCandidates?.find((p) => p.sourceRelativePath === a.sourceRelativePath);
  return Boolean(
    forward?.matchKind &&
      STRONG_PEER_MATCH_KINDS.has(forward.matchKind) &&
      reverse?.matchKind &&
      STRONG_PEER_MATCH_KINDS.has(reverse.matchKind)
  );
}

export function isUndecidedAdmissionAction(action: AdmissionAction): boolean {
  return action.action === 'defer' && action.selectionOrigin !== 'manual' && action.selectionOrigin !== 'scope-review';
}

/**
 * Guarded manual batch op 1: Skip deferred target-path conflict items.
 * Never deletes files; only marks unsubmitted draft choice as `skip`.
 */
function isSkipTargetConflictEligible(row: TriageRowRef): boolean {
  if (isAdmissionCompletedLater(row.item)) return false;
  if (isReadErrorItem(row.item)) return false;
  if (!isTargetConflictItem(row.item)) return false;
  return isUndecidedAdmissionAction(row.getAction());
}

export function batchSkipTargetConflicts(rows: readonly TriageRowRef[]): BatchDraftOpResult {
  const snapshots: BatchDraftSnapshot[] = [];
  for (const row of rows) {
    if (!isSkipTargetConflictEligible(row)) continue;
    const prev = row.getAction();
    snapshots.push({
      batchId: row.batchId,
      key: row.item.key,
      previousAction: cloneAction(prev),
      previousWork: row.getWork?.()
    });
    row.setAction({
      ...admissionAction(row.item, 'skip', prev),
      selectionOrigin: 'manual',
      reason: '人工批量跳过：目标路径已占用（保留等待区文件）'
    });
    row.setWork?.(undefined);
  }
  return {
    changed: snapshots.length,
    snapshots,
    message:
      snapshots.length > 0
        ? `已将 ${snapshots.length} 个目标路径冲突目录设为本次跳过（等待区文件完整保留，尚未执行入库）。`
        : '当前范围没有可批量跳过的待处理目标冲突目录。'
  };
}

export function countSkipTargetConflictsEligible(rows: readonly TriageRowRef[]): number {
  return rows.filter(isSkipTargetConflictEligible).length;
}

/**
 * Guarded manual batch op 2: Skip automatic-deferred items that have exact existing work title candidates.
 * Never merges or modifies existing Works, never deletes files, and never overwrites manual choices.
 */
export function batchSkipExactExistingMatches(rows: readonly TriageRowRef[]): BatchDraftOpResult {
  const snapshots: BatchDraftSnapshot[] = [];
  for (const row of rows) {
    if (!isSkipExactMatchEligible(row)) continue;
    const prev = row.getAction();
    snapshots.push({
      batchId: row.batchId,
      key: row.item.key,
      previousAction: cloneAction(prev),
      previousWork: row.getWork?.()
    });
    row.setAction({
      ...admissionAction(row.item, 'skip', prev),
      selectionOrigin: 'manual',
      reason: '人工批量跳过：已有精确标题候选（保留等待区文件）'
    });
    row.setWork?.(undefined);
  }
  return {
    changed: snapshots.length,
    snapshots,
    message:
      snapshots.length > 0
        ? `已将 ${snapshots.length} 个精确命中已有作品的待处理目录设为本次跳过（等待区文件完整保留，可随时撤销或逐项改回）。`
        : '当前范围没有可批量跳过的精确命中待处理项。'
  };
}

function isSkipExactMatchEligible(row: TriageRowRef): boolean {
  if (isAdmissionCompletedLater(row.item)) return false;
  if (isReadErrorItem(row.item)) return false;
  if (row.item.candidates.length === 0 || row.item.candidatesTruncated) return false;
  if (!row.item.reviewIssues?.includes('title_exact')) return false;
  return isUndecidedAdmissionAction(row.getAction());
}

export function countSkipExactExistingMatchesEligible(rows: readonly TriageRowRef[]): number {
  return rows.filter(isSkipExactMatchEligible).length;
}

/**
 * Guarded manual batch op 3: Accept pure structural-hint items as new independent works (preserving original structure).
 * Strictly refuses any item with conflicts, read errors, existing candidates, unresolved batch duplicates,
 * nested archives, ads-only shells, scope-review flags, or manual choices.
 */
export function batchAcceptCleanStructuralItems(rows: readonly TriageRowRef[]): BatchDraftOpResult {
  const snapshots: BatchDraftSnapshot[] = [];
  for (const row of rows) {
    if (!isAcceptCleanStructuralEligible(row)) continue;
    const prev = row.getAction();
    snapshots.push({
      batchId: row.batchId,
      key: row.item.key,
      previousAction: cloneAction(prev),
      previousWork: row.getWork?.()
    });
    row.setAction({
      ...admissionAction(row.item, 'new', prev),
      selectionOrigin: 'manual',
      reason: '人工核对结构后批量整套接纳（保留原目录结构）'
    });
  }
  return {
    changed: snapshots.length,
    snapshots,
    message:
      snapshots.length > 0
        ? `已整套接纳 ${snapshots.length} 个无冲突无候选的纯结构提示目录（保留原目录结构，尚未执行入库）。`
        : '当前范围没有满足安全门槛的纯结构提示待处理目录。'
  };
}

function isAcceptCleanStructuralEligible(row: TriageRowRef): boolean {
  if (!isCleanStructuralItem(row.item)) return false;
  return isUndecidedAdmissionAction(row.getAction());
}

export function countAcceptCleanStructuralEligible(rows: readonly TriageRowRef[]): number {
  return rows.filter(isAcceptCleanStructuralEligible).length;
}

/**
 * Groups same-batch duplicate peers into connected components using peerClusterId (or bidirectional peerCandidates fallback).
 */
function buildDuplicateClusters(rows: readonly TriageRowRef[]): TriageRowRef[][] {
  const byBatch = new Map<string, TriageRowRef[]>();
  for (const row of rows) {
    if (!row.item.peerCandidates?.length && !row.item.peerClusterId) continue;
    const list = byBatch.get(row.batchId) ?? [];
    list.push(row);
    byBatch.set(row.batchId, list);
  }
  const clusters: TriageRowRef[][] = [];
  for (const batchRows of byBatch.values()) {
    const byPath = new Map(batchRows.map((r) => [r.item.sourceRelativePath, r]));
    const visited = new Set<string>();
    for (const start of batchRows) {
      const startPath = start.item.sourceRelativePath;
      if (visited.has(startPath)) continue;
      const comp: TriageRowRef[] = [];
      const queue = [start];
      visited.add(startPath);
      while (queue.length > 0) {
        const current = queue.shift()!;
        comp.push(current);
        for (const peer of current.item.peerCandidates ?? []) {
          if (!visited.has(peer.sourceRelativePath)) {
            const target = byPath.get(peer.sourceRelativePath);
            if (target) {
              visited.add(peer.sourceRelativePath);
              queue.push(target);
            }
          }
        }
        // Also join items sharing the same peerClusterId
        if (current.item.peerClusterId) {
          for (const other of batchRows) {
            if (
              other.item.peerClusterId === current.item.peerClusterId &&
              !visited.has(other.item.sourceRelativePath)
            ) {
              visited.add(other.item.sourceRelativePath);
              queue.push(other);
            }
          }
        }
      }
      if (comp.length >= 2) clusters.push(comp);
    }
  }
  return clusters;
}

function isCleanIdenticalCountDuplicateCluster(cluster: readonly TriageRowRef[]): {
  eligible: boolean;
  keeper?: TriageRowRef;
  toSkip?: TriageRowRef[];
  heterogeneous?: boolean;
  netImages?: number;
  videos?: number;
  netBytes?: number;
  mediaManifestSignature?: string;
} {
  if (cluster.length < 2) return { eligible: false };
  for (const row of cluster) {
    const item = row.item;
    if (
      isAdmissionCompletedLater(item) ||
      item.currentDisposition ||
      item.scopeReviewRequired ||
      item.peerCandidatesTruncated ||
      item.conflicts.length > 0 ||
      item.candidates.length > 0 ||
      item.candidatesTruncated ||
      item.structureWarnings?.length ||
      item.needsBoundaryReview ||
      item.structureSummary?.nestedArchiveCount ||
      item.structureSummary?.layout === 'ads_only'
    ) {
      return { eligible: false };
    }
  }

  // Require exact identical net media counts, positive netBytes, AND exact non-ad media manifest signature.
  // Equal image/video counts alone NEVER prove content identity (fail closed for legacy drafts too).
  const firstNet = netAdmissionSummary(cluster[0]!.item);
  const firstSig = cluster[0]!.item.mediaManifestSignature?.trim() ?? '';
  if (!firstSig || firstNet.netBytes <= 0) {
    return { eligible: false, heterogeneous: true };
  }
  const allSameManifestAndBytes = cluster.every((row) => {
    const net = netAdmissionSummary(row.item);
    const sig = row.item.mediaManifestSignature?.trim() ?? '';
    return (
      net.netImages === firstNet.netImages &&
      net.videos === firstNet.videos &&
      net.netBytes === firstNet.netBytes &&
      sig === firstSig
    );
  });
  if (!allSameManifestAndBytes) {
    return { eligible: false, heterogeneous: true };
  }

  // Refuse clusters with conflicting split/part/edition/version/date markers (e.g. Part A vs Part B, RED vs BLUE Ver)
  const firstVariant = extractVariantDifferentiatorSignature(cluster[0]!.item.sourceRelativePath);
  const allSameVariant = cluster.every(
    (row) => extractVariantDifferentiatorSignature(row.item.sourceRelativePath) === firstVariant
  );
  if (!allSameVariant) {
    return { eligible: false, heterogeneous: true };
  }

  const manualSelected = cluster.filter((r) => {
    const a = r.getAction();
    return a.selectionOrigin === 'manual' && (a.action === 'new' || a.action === 'existing');
  });
  const anyOtherManual = cluster.some((r) => {
    const a = r.getAction();
    return a.selectionOrigin === 'manual' && a.action !== 'new' && a.action !== 'existing';
  });
  const anyScopeReview = cluster.some((r) => r.getAction().selectionOrigin === 'scope-review');
  if (anyScopeReview || anyOtherManual || manualSelected.length > 1) {
    return { eligible: false };
  }

  let keeper: TriageRowRef;
  let toSkip: TriageRowRef[];

  if (manualSelected.length === 1) {
    keeper = manualSelected[0]!;
    toSkip = cluster.filter((r) => r !== keeper && r.getAction().action === 'defer');
    if (toSkip.length === 0) return { eligible: false };
  } else {
    // All deferred: prefer larger netBytes first (defense-in-depth), then start-anchored order number, then path
    const allDeferred = cluster.every((r) => r.getAction().action === 'defer');
    if (!allDeferred) return { eligible: false };
    const sorted = [...cluster].sort((a, b) => {
      const bytesDiff = netAdmissionSummary(b.item).netBytes - netAdmissionSummary(a.item).netBytes;
      if (bytesDiff !== 0) return bytesDiff;
      const numA = extractLeadingOrderNumber(a.item.sourceRelativePath);
      const numB = extractLeadingOrderNumber(b.item.sourceRelativePath);
      if (numA !== numB) return numA - numB;
      return a.item.sourceRelativePath.localeCompare(b.item.sourceRelativePath, 'zh-Hans-CN');
    });
    keeper = sorted[0]!;
    toSkip = sorted.slice(1);
  }

  // Require full pairwise strong ('exact' or 'candidate') bidirectional peer edges across every pair in the cluster.
  // Blocks transitive-only chains (A<->B<->C even when B is chosen as keeper) as well as weak/version/series candidates.
  for (let i = 0; i < cluster.length; i++) {
    for (let j = i + 1; j < cluster.length; j++) {
      if (!hasDirectStrongPeerEdge(cluster[i]!.item, cluster[j]!.item)) {
        return { eligible: false, heterogeneous: true };
      }
    }
  }

  return {
    eligible: true,
    keeper,
    toSkip,
    netImages: firstNet.netImages,
    videos: firstNet.videos,
    netBytes: firstNet.netBytes,
    mediaManifestSignature: firstSig
  };
}

export function planCleanDuplicateClusterResolutions(rows: readonly TriageRowRef[]): CleanDuplicateClusterPlan[] {
  const plans: CleanDuplicateClusterPlan[] = [];
  for (const cluster of buildDuplicateClusters(rows)) {
    const evaluation = isCleanIdenticalCountDuplicateCluster(cluster);
    if (!evaluation.eligible || !evaluation.keeper || !evaluation.toSkip?.length || !evaluation.mediaManifestSignature) {
      continue;
    }
    plans.push({
      batchId: evaluation.keeper.batchId,
      clusterId: evaluation.keeper.item.peerClusterId ?? evaluation.keeper.item.key,
      keeper: evaluation.keeper,
      toSkip: evaluation.toSkip,
      netImages: evaluation.netImages ?? 0,
      videos: evaluation.videos ?? 0,
      netBytes: evaluation.netBytes ?? 0,
      mediaManifestSignature: evaluation.mediaManifestSignature
    });
  }
  return plans;
}

export function countCleanDuplicateClustersEligible(rows: readonly TriageRowRef[]): number {
  return planCleanDuplicateClusterResolutions(rows).length;
}

/**
 * Guarded manual batch op 4: For clean within-batch duplicate clusters whose net media counts,
 * net byte totals, and non-ad file manifest signatures are strictly identical (with direct
 * exact/candidate peer match and zero variant/part/date differentiators), keep the selected/first
 * item and mark remaining peers as `skip`. Should only be invoked after explicit user confirmation
 * of the previewed keep/skip list.
 */
export function batchResolveCleanDuplicateClusters(rows: readonly TriageRowRef[]): BatchDraftOpResult {
  const snapshots: BatchDraftSnapshot[] = [];
  let resolvedClusters = 0;
  let skippedClusters = 0;
  for (const cluster of buildDuplicateClusters(rows)) {
    const evaluation = isCleanIdenticalCountDuplicateCluster(cluster);
    if (!evaluation.eligible || !evaluation.keeper || !evaluation.toSkip?.length) {
      if (evaluation.heterogeneous) skippedClusters++;
      continue;
    }
    resolvedClusters++;
    const keeper = evaluation.keeper;
    const prevKeeper = keeper.getAction();
    if (prevKeeper.action === 'defer') {
      snapshots.push({
        batchId: keeper.batchId,
        key: keeper.item.key,
        previousAction: cloneAction(prevKeeper),
        previousWork: keeper.getWork?.()
      });
      keeper.setAction({
        ...admissionAction(keeper.item, 'new', prevKeeper),
        selectionOrigin: 'manual',
        reason: '人工确认批量处理同清单重复：文件清单与净体积一致，保留本项为新独立作品'
      });
    }
    for (const peer of evaluation.toSkip) {
      const prevPeer = peer.getAction();
      snapshots.push({
        batchId: peer.batchId,
        key: peer.item.key,
        previousAction: cloneAction(prevPeer),
        previousWork: peer.getWork?.()
      });
      peer.setAction({
        ...admissionAction(peer.item, 'skip', prevPeer),
        selectionOrigin: 'manual',
        reason: `人工确认批量处理同清单重复：与保留项“${keeper.item.sourceRelativePath}”文件清单与净体积一致，本次跳过`
      });
      peer.setWork?.(undefined);
    }
  }
  return {
    changed: snapshots.length,
    skippedClusters,
    snapshots,
    message:
      resolvedClusters > 0
        ? `已按确认清单处理 ${resolvedClusters} 组文件清单与净体积完全一致的本批重复（共更新 ${snapshots.length} 项；等待区文件未删除）。${
            skippedClusters > 0 ? `另有 ${skippedClusters} 组存在清单/体积/版本差异或弱匹配的重复候选已保留暂缓，请并排人工核对。` : ''
          }`
        : skippedClusters > 0
          ? `本批 ${skippedClusters} 组重复候选存在文件清单、体积、版本差异或仅弱匹配，未纳入一键处理；请展开逐项并排对比后选择。`
          : '当前范围没有满足严格同清单门槛的无冲突重复组。'
  };
}

/**
 * Single-card side-by-side duplicate helper: Keep target item (promoting to `new` ONLY if clean of
 * conflicts/candidates/structure/scope-review) and mark actionable same-batch peers as `skip`.
 */
export function keepItemAndSkipPeers(target: TriageRowRef, batchRows: readonly TriageRowRef[]): BatchDraftOpResult {
  const snapshots: BatchDraftSnapshot[] = [];
  if (isAdmissionCompletedLater(target.item)) {
    return { changed: 0, snapshots, message: '本项已由后续批次完成，不能修改。' };
  }
  const peerPaths = new Set((target.item.peerCandidates ?? []).map((p) => p.sourceRelativePath));
  const peerRows = batchRows.filter(
    (row) =>
      row.batchId === target.batchId &&
      row.item.key !== target.item.key &&
      peerPaths.has(row.item.sourceRelativePath) &&
      !isAdmissionCompletedLater(row.item)
  );
  if (peerRows.length === 0) {
    return { changed: 0, snapshots, message: '没有可跳过的同组相关目录。' };
  }

  const prevTarget = target.getAction();
  if ((!isUndecidedAdmissionAction(prevTarget) && !['new', 'existing'].includes(prevTarget.action)) ||
      peerRows.some(row => row.getAction().action !== 'skip' && !isUndecidedAdmissionAction(row.getAction()))) {
    return { changed: 0, snapshots, message: '同组含已决定或待确认范围的目录，请逐项核对。本次未改动草稿。' };
  }
  const targetCanAutoPromoteToNew =
    isUndecidedAdmissionAction(prevTarget) &&
    !target.item.scopeReviewRequired &&
    !target.item.currentDisposition &&
    !target.item.peerCandidatesTruncated &&
    target.item.conflicts.length === 0 &&
    target.item.candidates.length === 0 &&
    !target.item.candidatesTruncated &&
    !target.item.structureWarnings?.length &&
    !target.item.needsBoundaryReview &&
    !target.item.structureSummary?.nestedArchiveCount &&
    target.item.structureSummary?.layout !== 'ads_only';

  let promoted = false;
  if (targetCanAutoPromoteToNew) {
    snapshots.push({
      batchId: target.batchId,
      key: target.item.key,
      previousAction: cloneAction(prevTarget),
      previousWork: target.getWork?.()
    });
    target.setAction({
      ...admissionAction(target.item, 'new', prevTarget),
      selectionOrigin: 'manual',
      reason: '人工核对本批重复：保留本目录并跳过同组其余项'
    });
    promoted = true;
  }

  let skippedCount = 0;
  for (const peer of peerRows) {
    const prevPeer = peer.getAction();
    if (prevPeer.action === 'skip') continue;
    snapshots.push({
      batchId: peer.batchId,
      key: peer.item.key,
      previousAction: cloneAction(prevPeer),
      previousWork: peer.getWork?.()
    });
    peer.setAction({
      ...admissionAction(peer.item, 'skip', prevPeer),
      selectionOrigin: 'manual',
      reason: `人工核对本批重复：保留同组“${target.item.sourceRelativePath}”`
    });
    peer.setWork?.(undefined);
    skippedCount++;
  }

  return {
    changed: snapshots.length,
    snapshots,
    message: promoted
      ? `已保留“${target.item.sourceRelativePath}”为新独立作品，并跳过 ${skippedCount} 个同组相关目录。`
      : `已跳过 ${skippedCount} 个同组相关目录；“${target.item.sourceRelativePath}”保留当前状态供继续核对。`
  };
}

/** A later manual choice supersedes every older batch edit of that row. */
export function forgetItemUndo(stack: { snapshots: BatchDraftSnapshot[] }[], batchId: string, key: string): void {
  for (let i = stack.length - 1; i >= 0; i--) {
    const entry = stack[i]!;
    const retained = entry.snapshots.filter(s => s.batchId !== batchId || s.key !== key);
    if (!retained.length) stack.splice(i, 1);
    else if (retained.length !== entry.snapshots.length) entry.snapshots = retained;
  }
}

export function applyBatchUndo(snapshots: readonly BatchDraftSnapshot[], rows: readonly TriageRowRef[]): number {
  const byKey = new Map(rows.map((r) => [`${r.batchId}:${r.item.key}`, r]));
  let restored = 0;
  for (const snap of snapshots) {
    const row = byKey.get(`${snap.batchId}:${snap.key}`);
    if (!row || isAdmissionCompletedLater(row.item)) continue;
    row.setAction(cloneAction(snap.previousAction));
    row.setWork?.(snap.previousWork);
    restored++;
  }
  return restored;
}
