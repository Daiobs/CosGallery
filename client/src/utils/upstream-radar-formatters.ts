import type {
  ReconciledLocalCandidate,
  ReconciledUpstreamEntry,
  ScannedManualArchiveItem,
  ScannedStagingArchiveItem,
  UpstreamRadarOverviewItem,
  UpstreamStagingBatchView,
  UpstreamUnpackJobView
} from '../api/upstream-radar';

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
      unpacked: '已解包待入库'
    }[status] ?? status
  );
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
  if (entry.canOneClickConfirm || entry.subKind === 'other_source_only_match') return null;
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
  const statusText = entry.stagingStatus ? `（已在途：${stagingStatusText(entry.stagingStatus)}）` : '';
  return `${orderText} · ${titleText}${mediaText}${statusText}`;
}
