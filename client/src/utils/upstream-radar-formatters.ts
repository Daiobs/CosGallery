import type {
  ReconciledLocalCandidate,
  ReconciledUpstreamEntry,
  ScannedManualArchiveItem,
  ScannedStagingArchiveItem,
  UpstreamRadarOverviewItem,
  UpstreamStagingBatchView,
  UpstreamUnpackJobView
} from '../api/upstream-radar';

export function onlyProcessingCleanupFailed(job: Pick<UpstreamUnpackJobView, 'cleanupTargets'>): boolean {
  const targets = job.cleanupTargets;
  return targets?.processingDir === 'failed' &&
    (targets.sourceArchive === 'recycled' || targets.sourceArchive === 'already_absent');
}

export interface BatchUnpackProgressState {
  active: boolean;
  batchId?: string | null;
  currentIndex: number;
  total: number;
  currentCreatorName: string;
  currentArchiveName: string;
  succeededCount: number;
  failedCount: number;
  stopRequested: boolean;
}

export interface LiveUnpackItemOverlay {
  liveJob: UpstreamUnpackJobView | null;
  liveStatus: string | null;
  isUnpacking: boolean;
  isProcessed: boolean;
  lastErrorCode: string | null;
  lastErrorDetail: string | null;
}

export type LiveStagingArchiveItem = ScannedStagingArchiveItem & LiveUnpackItemOverlay;
export type LiveManualArchiveItem = ScannedManualArchiveItem & LiveUnpackItemOverlay;

export function isOwnedItem(item: Pick<UpstreamRadarOverviewItem, 'trackingGroup' | 'localWorkCount'>): boolean {
  if (item.trackingGroup) return item.trackingGroup === 'owned';
  return (item.localWorkCount ?? 1) > 0;
}

/** Cancellation leaves these files on the cloud/disk. Publish-review failures stay protected. */
export function transferredCancellationCount(batch: UpstreamStagingBatchView): number {
  return batch.counts.staged + batch.counts.downloaded + (batch.counts.postTransferFailed ?? 0);
}

/**
 * Only batches with pending/claimed/staged items remain appendable in Radar.
 * Fully unpacked/downloaded/completed/cancelled batches are strictly excluded.
 */
export function isStagingBatchAppendable(batch: UpstreamStagingBatchView): boolean {
  if (!['open', 'staging', 'staged'].includes(batch.status)) return false;
  return batch.counts.pending + batch.counts.claimed + batch.counts.staged > 0;
}

export function stagingStatusText(status: string): string {
  return (
    {
      pending: '待转存',
      claimed: '领取中',
      staged: '已暂存网盘',
      downloaded: '待解包',
      unpacking: '解包中',
      unpacked: '已解包待入库',
      failed: '转存失败'
    }[status] ?? status
  );
}

export function unpackStatusText(status: string): string {
  return (
    {
      queued: '排队解包中',
      unpacking: '正在解包',
      unpacked: '已解包待入库',
      publish_needs_review: '待复核等待区发布',
      ingested: '已入库',
      failed: '解包失败',
      cancelled: '已取消'
    }[status] ?? status
  );
}

export function isEntryUnpackOccupied(entry: { unpackStatus?: string | null }): boolean {
  return Boolean(entry.unpackStatus && entry.unpackStatus !== 'ingested' && entry.unpackStatus !== 'cancelled' && entry.unpackStatus !== 'failed');
}

export function isEntryUnnumbered(entry: { sourceOrder?: number | null }): boolean {
  return entry.sourceOrder === null;
}

export function batchStatusLabel(status: UpstreamStagingBatchView['status']): string {
  return (
    {
      open: '待转存',
      staging: '转存中',
      staged: '已暂存网盘',
      downloaded: '待解包',
      completed: '已完成',
      cancelled: '已取消'
    }[status] ?? status
  );
}

export function formatMediaCounts(images: number | null | undefined, videos: number | null | undefined): string {
  const parts: string[] = [];
  if (typeof images === 'number' && images > 0) parts.push(`${images}P`);
  if (typeof videos === 'number' && videos > 0) parts.push(`${videos}V`);
  if (parts.length === 0 && (images === 0 || videos === 0)) return '0P';
  return parts.join(' ');
}

export function formatBytesCompact(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  const GiB = 1024 * 1024 * 1024;
  const MiB = 1024 * 1024;
  const KiB = 1024;
  if (bytes >= GiB) return `${(bytes / GiB).toFixed(2)}GB`;
  if (bytes >= MiB) return `${Math.round(bytes / MiB)}MB`;
  if (bytes >= KiB) return `${Math.round(bytes / KiB)}KB`;
  return `${Math.round(bytes)}B`;
}

export function formatArchiveBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function formatLocalMediaBadge(
  cand: Pick<ReconciledLocalCandidate, 'localImageCount' | 'localVideoCount' | 'localTotalBytes'>
): string {
  const counts = formatMediaCounts(cand.localImageCount, cand.localVideoCount);
  const size = formatBytesCompact(cand.localTotalBytes);
  if (counts && size) return `${counts} · ${size}`;
  return counts || size;
}

export function formatUpstreamMediaBadge(
  entry: Pick<ReconciledUpstreamEntry, 'mediaSummary' | 'declaredImages' | 'declaredVideos' | 'declaredBytes'>
): string {
  if (entry.mediaSummary && entry.mediaSummary.trim().length > 0) {
    return entry.mediaSummary.trim();
  }
  const counts = formatMediaCounts(entry.declaredImages, entry.declaredVideos);
  const size = formatBytesCompact(entry.declaredBytes);
  if (counts && size) return `${counts} · ${size}`;
  return counts || size;
}

export function getUniqueManualLocalWorkId(entry: ReconciledUpstreamEntry): number | null {
  if (
    entry.canOneClickConfirm ||
    entry.subKind === 'other_source_only_match' ||
    entry.subKind === 'source_declaration_changed'
  ) {
    return null;
  }
  if (entry.candidates.length !== 1) return null;
  const sole = entry.candidates[0]!;
  if (!sole.canAssignDirectly || sole.localWorkId === null) return null;
  return sole.localWorkId;
}

export function isHistoricalNetMissingEntry(
  entry: Pick<ReconciledUpstreamEntry, 'sourceOrder'>,
  hwm: number | null | undefined
): boolean {
  return hwm != null && entry.sourceOrder !== null && entry.sourceOrder <= hwm;
}

export function parseTimestampMs(raw: string | null | undefined): number {
  if (!raw) return 0;
  const iso = raw.endsWith('Z') || raw.includes('+') ? raw : `${raw}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function formatTime(iso: string | null): string {
  if (!iso) return '尚未执行';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export function formatDateShort(raw: string | null): string {
  if (!raw) return '未知';
  return raw.slice(0, 10);
}

export function findDuplicateLocalWorkIds(items: ReadonlyArray<{ entryId: number; localWorkId: number }>): number[] {
  const counts = new Map<number, number>();
  for (const item of items) {
    counts.set(item.localWorkId, (counts.get(item.localWorkId) ?? 0) + 1);
  }
  return [...counts.entries()].filter(([, c]) => c >= 2).map(([id]) => id);
}

export function normalizeArchivePathKey(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLocaleLowerCase();
}

export function formatJobFailureReason(errorCode: string | null, errorDetail: string | null): string {
  const parts = [errorCode, errorDetail].filter((part): part is string => Boolean(part && part.trim()));
  return parts.length > 0 ? parts.join(': ') : '解包失败，请查看下方解包历史';
}

export function extractArchiveOrderNumber(archiveName: string): number | null {
  const stem = archiveName.trim().replace(/\.(?:7z|zip|rar)$/iu, '').trim();
  if (!stem) return null;
  const pureDigits = /^0*(\d{1,6})$/u.exec(stem);
  if (pureDigits) {
    const parsed = Number(pureDigits[1]);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  const prefixed = /^(?:NO|VOL|EP)\.?\s*0*(\d{1,6})(?:\b|[^0-9]|$)/iu.exec(stem);
  if (prefixed) {
    const parsed = Number(prefixed[1]);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function formatManualEntryOption(entry: ReconciledUpstreamEntry): string {
  const orderText =
    entry.sourceOrderLabel ||
    (entry.sourceOrder != null ? `NO.${String(entry.sourceOrder).padStart(3, '0')}` : '未编号');
  const titleText = entry.cleanTitle || entry.rawTitle;
  const mediaText = entry.mediaSummary ? ` [${entry.mediaSummary}]` : '';
  const statusText = entry.stagingStatus
    ? `（已在途：${stagingStatusText(entry.stagingStatus)}）`
    : isEntryUnpackOccupied(entry)
      ? `（本地：${unpackStatusText(entry.unpackStatus!)}）`
      : '';
  return `${orderText} · ${titleText}${mediaText}${statusText}`;
}

export interface RadarCartItem {
  needsReview?: boolean;
  entryId: number;
  creatorId: number;
  creatorName: string;
  source: string;
  subscriptionId?: number;
  sourceOrder?: number | null;
  sourceOrderLabel: string | null;
  cleanTitle: string;
}

const UPSTREAM_MISSING_PLACEHOLDER_TITLE_RE =
  /(?:已删除|后续补|待补档|补档中|暂缺|待补充|资源失效|链接失效|已失效)/u;

/**
 * Shared client-side predicate matching server `isUpstreamMissingPlaceholder`:
 * requires BOTH empty media metadata AND an explicit missing/removed placeholder keyword in title.
 */
export function isUpstreamMissingPlaceholder(entry: {
  isUpstreamPlaceholder?: boolean;
  cleanTitle?: string | null;
  rawTitle?: string | null;
  mediaSummary?: string | null;
  declaredImages?: number | null;
  declaredVideos?: number | null;
  declaredBytes?: number | null;
}): boolean {
  if (typeof entry.isUpstreamPlaceholder === 'boolean') {
    return entry.isUpstreamPlaceholder;
  }
  const hasMediaSummary = typeof entry.mediaSummary === 'string' && entry.mediaSummary.trim().length > 0;
  const hasImages =
    typeof entry.declaredImages === 'number' && Number.isFinite(entry.declaredImages) && entry.declaredImages > 0;
  const hasVideos =
    typeof entry.declaredVideos === 'number' && Number.isFinite(entry.declaredVideos) && entry.declaredVideos > 0;
  const hasBytes =
    typeof entry.declaredBytes === 'number' && Number.isFinite(entry.declaredBytes) && entry.declaredBytes > 0;
  if (hasMediaSummary || hasImages || hasVideos || hasBytes) {
    return false;
  }
  const title = `${entry.cleanTitle ?? ''} ${entry.rawTitle ?? ''}`.trim();
  if (!title) return false;
  return UPSTREAM_MISSING_PLACEHOLDER_TITLE_RE.test(title);
}

export const MAX_CART_ENTRIES = 2000;

export function computeProjectedBatchCreatorCount(
  targetBatch: UpstreamStagingBatchView | null | undefined,
  cartItems: readonly Pick<RadarCartItem, 'creatorId'>[],
  defaultLimit = 50
): { projectedCreatorCount: number; limit: number; exceedsLimit: boolean } {
  const cartCreatorIds = new Set<number>();
  for (const item of cartItems) {
    cartCreatorIds.add(item.creatorId);
  }
  if (!targetBatch) {
    return {
      projectedCreatorCount: cartCreatorIds.size,
      limit: defaultLimit,
      exceedsLimit: cartCreatorIds.size > defaultLimit
    };
  }
  const limit = targetBatch.maxCreators > 0 ? targetBatch.maxCreators : defaultLimit;
  const activeExistingCreators = Array.isArray(targetBatch.creators)
    ? targetBatch.creators.filter((c) => c.totalTasks > 0)
    : [];
  if (activeExistingCreators.length > 0) {
    const union = new Set<number>(activeExistingCreators.map((c) => c.creatorId));
    for (const id of cartCreatorIds) union.add(id);
    const projectedCreatorCount = Math.max(union.size, targetBatch.creatorCount);
    return {
      projectedCreatorCount,
      limit,
      exceedsLimit: projectedCreatorCount > limit
    };
  }
  const projectedCreatorCount = targetBatch.creatorCount + cartCreatorIds.size;
  return {
    projectedCreatorCount,
    limit,
    exceedsLimit: projectedCreatorCount > limit
  };
}
