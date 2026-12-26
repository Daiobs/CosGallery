import { requestJson } from './http';

export interface UpstreamSourceSummary {
  source: string;
  adapterKind: string;
  displayName: string;
  enabled: boolean;
  supportsAutomatedStaging?: boolean;
  mirrorDomains: string[];
  activeDomain: string | null;
  categorySlugs: string[];
  excludedCategoryIds: number[];
  syncIntervalMinutes: number;
  cursorModifiedGmt: string | null;
  lastSyncedAt: string | null;
  lastSyncStatus: string | null;
  lastSyncError: string | null;
  subscriptionCount: number;
  circuitOpenCount: number;
}

export interface UpstreamRadarPipelineSummary {
  unscheduledOwnedNetMissing: number;
  stagingInFlightCount: number;
  stagingFailedCount: number;
  recycleFailedCount: number;
  unpackedReadyCount: number;
}

export interface UpstreamRadarSourceBreakdown {
  source: string;
  displayName: string;
  enabled: boolean;
  supportsAutomatedStaging: boolean;
  subscribedCreators: number;
  ownedSubscribedCreators: number;
  rosterOnlySubscribedCreators: number;
  totalNetMissing: number;
  ownedNetMissing: number;
  unscheduledOwnedNetMissing: number;
  rosterOnlyNetMissing: number;
  creatorsWithNetMissing: number;
  ownedCreatorsWithNetMissing: number;
  circuitOpenCount: number;
  lastSyncedAt: string | null;
  lastSyncStatus: string | null;
}

export interface UpstreamRadarSummary {
  enabledSources: number;
  subscribedCreators: number;
  ownedSubscribedCreators?: number;
  rosterOnlySubscribedCreators?: number;
  totalNetMissing: number;
  creatorsWithNetMissing: number;
  ownedNetMissing?: number;
  ownedCreatorsWithNetMissing?: number;
  rosterOnlyNetMissing?: number;
  rosterOnlyCreatorsWithNetMissing?: number;
  actionableBadgeCount?: number;
  totalLikelyOwned: number;
  totalLikelyOwnedConfirmable: number;
  ownedLikelyOwnedConfirmable?: number;
  totalIgnored?: number;
  circuitOpenCount: number;
  lastSyncedAt: string | null;
  pipeline?: UpstreamRadarPipelineSummary;
  bySource?: UpstreamRadarSourceBreakdown[];
}

export interface ColdStartCandidateCreator {
  creatorId: number;
  canonicalName: string;
  localWorkCount: number;
  matchedBy: 'canonical_name' | 'alias';
}

export interface ColdStartBindingCandidate {
  wpPostId: number;
  sourceCollectionId: string;
  title: string;
  modifiedGmt: string;
  categories: number[];
  primaryName: string;
  aliases: string[];
  declaredWorkCount: number | null;
  collectionUrl: string | null;
  alreadyBound: boolean;
  boundCreatorId: number | null;
  boundCreatorName: string | null;
  confidence: 'already_bound' | 'exact_unique' | 'ambiguous' | 'unmatched';
  defaultSelected: boolean;
  recommendedCreatorId: number | null;
  recommendedLocalWorkCount?: number;
  isRosterOnly?: boolean;
  otherBoundSources?: string[];
  candidates: ColdStartCandidateCreator[];
}

export interface UnboundOwnedCreatorSuggestion {
  wpPostId: number;
  sourceCollectionId: string;
  title: string;
  primaryName: string;
  aliases: string[];
  declaredWorkCount: number | null;
  categories: number[];
  collectionUrl: string | null;
  score: number;
  matchKind: 'exact_unique' | 'compact_exact' | 'substring' | 'bigram_similarity';
  reason: string;
}

export interface UnboundOwnedCreatorItem {
  creatorId: number;
  canonicalName: string;
  aliases: string[];
  preference: string | null;
  localWorkCount: number;
  otherBoundSources?: string[];
  suggestions: UnboundOwnedCreatorSuggestion[];
}

export interface ColdStartPreviewResult {
  source: string;
  resolvedDomain: string;
  pagesFetched: number;
  totalIndexPosts: number;
  exactUniqueCount: number;
  exactUniqueOwnedCount?: number;
  exactUniqueRosterOnlyCount?: number;
  ambiguousCount: number;
  unmatchedCount: number;
  alreadyBoundCount: number;
  totalOwnedCreators?: number;
  boundOwnedCreatorsCount?: number;
  unboundOwnedCreatorsCount?: number;
  unboundOwnedWithSuggestionsCount?: number;
  indexTruncated?: boolean;
  categoriesTruncated?: boolean;
  unmatchedCategorySlugs?: string[];
  reportedIndexTotalPages?: number | null;
  reportedCategoryTotalPages?: number | null;
  items: ColdStartBindingCandidate[];
  unboundOwnedCreators?: UnboundOwnedCreatorItem[];
}

export interface ReconciledLocalCandidate {
  workId: number;
  workTitle: string;
  localWorkId: number | null;
  folderName: string | null;
  postId: number | null;
  resolvablePostId: number | null;
  hasLiveMedia: boolean;
  canAssignDirectly?: boolean;
  localImageCount?: number | null;
  localVideoCount?: number | null;
  localTotalBytes?: number | null;
  mediaCountCorroborated?: boolean;
  mediaBytesCorroborated?: boolean;
  legacyCostuanCoMigrationCount: number;
  hasActiveSiblingDownload: boolean;
  otherSourceNames: string[];
}

export type UpstreamDeclarationChangedField = 'title' | 'images' | 'videos' | 'bytes' | 'entry_key';

export interface UpstreamDeclarationSnapshotView {
  title: string;
  mediaSummary: string | null;
  declaredImages: number | null;
  declaredVideos: number | null;
  declaredBytes: number | null;
}

export interface UpstreamDeclarationChangeSummary {
  kind: 'same_key_drift' | 'order_collision_key_shift' | 'unnumbered_key_shift';
  previousSourceWorkId: string;
  previousWorkId: number;
  previous: UpstreamDeclarationSnapshotView;
  current: UpstreamDeclarationSnapshotView;
  changedFields: UpstreamDeclarationChangedField[];
}

export interface UpstreamPeerEntryMatch {
  source: string;
  subscriptionId: number;
  entryId: number;
  sourceOrderLabel: string | null;
  cleanTitle: string;
  stagingStatus: string | null;
  stagingBatchId: string | null;
  unpackJobId?: number | null;
  unpackStatus?: string | null;
}

export interface ReconciledUpstreamEntry {
  entryId: number;
  entryKey: string;
  sourceOrder: number | null;
  sourceOrderLabel: string | null;
  rawTitle: string;
  cleanTitle: string;
  mediaSummary: string | null;
  declaredImages: number | null;
  declaredVideos: number | null;
  declaredBytes: number | null;
  orderCollision: boolean;
  firstSeenAt: string;
  lastSeenAt: string;
  ignoredAt?: string | null;
  ignoredReason?: string | null;
  bucket: 'confirmed_satisfied' | 'likely_owned_unaccepted' | 'net_missing' | 'ignored';
  subKind:
    | 'local_exact_match'
    | 'other_source_only_match'
    | 'ambiguous_local_candidate'
    | 'source_declaration_changed'
    | null;
  canOneClickConfirm: boolean;
  reason: string;
  recommendedLocalWorkId: number | null;
  legacyCostuanCoMigrationCount: number;
  candidates: ReconciledLocalCandidate[];
  collectionUrl: string | null;
  stagingTaskId?: number | null;
  stagingBatchId?: string | null;
  stagingStatus?: string | null;
  unpackJobId?: number | null;
  unpackStatus?: string | null;
  isUpstreamPlaceholder?: boolean;
  peerMatches?: UpstreamPeerEntryMatch[];
  hasInFlightPeerStaging?: boolean;
  declarationFingerprint?: string | null;
  declarationChange?: UpstreamDeclarationChangeSummary | null;
}

export interface UpstreamPendingFeedEntry {
  entryId: number;
  sourceOrder: number | null;
  sourceOrderLabel: string | null;
  cleanTitle: string;
  mediaSummary: string | null;
  declaredImages: number | null;
  declaredVideos: number | null;
  declaredBytes: number | null;
  firstSeenAt: string;
  isHistorical: boolean;
  stagingStatus: string | null;
  stagingBatchId: string | null;
  unpackJobId?: number | null;
  unpackStatus?: string | null;
  isUpstreamPlaceholder: boolean;
  orderCollision?: boolean;
  peerMatches?: UpstreamPeerEntryMatch[];
  hasInFlightPeerStaging?: boolean;
}

export interface UpstreamPendingFeedCreatorGroup {
  subscriptionId: number;
  creatorId: number;
  creatorName: string;
  source: string;
  localWorkCount: number;
  lastModifiedGmt: string | null;
  lastUpdateNote: string | null;
  reliableHighWaterMark: number | null;
  isUnbaselined: boolean;
  totalNetMissing: number;
  unscheduledNetMissing: number;
  newNetMissingCount: number;
  historicalNetMissingCount: number;
  entries: UpstreamPendingFeedEntry[];
}

export interface UpstreamPendingFeedResult {
  creators: UpstreamPendingFeedCreatorGroup[];
  totalCreators: number;
  totalEntries: number;
  totalNewEntries: number;
  totalPlaceholderEntries: number;
  inFlightExcludedCount?: number;
}

export interface CreatorReconciliationCounts {
  totalActiveEntries: number;
  confirmedSatisfied: number;
  likelyOwnedUnaccepted: number;
  likelyOwnedConfirmable: number;
  likelyOwnedOtherSourceOnly: number;
  likelyOwnedAmbiguous: number;
  likelyOwnedDeclarationChanged?: number;
  netMissing: number;
  ignored?: number;
  totalLegacyCostuanCoMigrations: number;
  reliableHighWaterMark?: number | null;
  netMissingNewCount?: number;
  netMissingHistoricalCount?: number;
  hwmIgnoredCount?: number;
}

export interface BacklogPreviewHwmCreator {
  creatorId: number;
  creatorName: string;
  localWorkCount: number;
  reliableHighWaterMark: number | null;
  historicalCount: number;
  preservedNewCount: number;
  hwmAlreadyIgnoredCount?: number;
  sampleHistoricalTitles: string[];
}

export interface BacklogPreviewTier0Creator {
  creatorId: number;
  creatorName: string;
  confirmableCount: number;
  coMigrationCount: number;
  items: Array<{ entryId: number; localWorkId: number }>;
}

export interface BacklogPreviewHighConfidenceEntry {
  entryId: number;
  sourceOrderLabel: string | null;
  cleanTitle: string;
  mediaSummary: string | null;
  declaredImages: number | null;
  declaredVideos: number | null;
  declaredBytes: number | null;
  localWorkId: number;
  workId: number;
  workTitle: string;
  localImageCount: number | null;
  localVideoCount: number | null;
  localTotalBytes: number | null;
  legacyCostuanCoMigrationCount: number;
  reason: string;
}

export interface BacklogPreviewHighConfidenceCreator {
  creatorId: number;
  creatorName: string;
  entries: BacklogPreviewHighConfidenceEntry[];
}

export interface UpstreamBacklogPreviewResult {
  source: string;
  hwmCleanup: {
    totalHistoricalEntries: number;
    totalPreservedNewEntries: number;
    creatorsCount: number;
    hwmAlreadyIgnoredCount: number;
    creators: BacklogPreviewHwmCreator[];
  };
  tier0Confirm: {
    totalConfirmableEntries: number;
    totalCoMigrationCount: number;
    creatorsCount: number;
    creators: BacklogPreviewTier0Creator[];
  };
  highConfidenceManual: {
    totalEntries: number;
    totalCoMigrationCount: number;
    creatorsCount: number;
    creators: BacklogPreviewHighConfidenceCreator[];
  };
}

export interface IgnoreHistoricalBacklogResult {
  affectedCreators: number;
  ignoredCount: number;
  preservedNewCount: number;
}

export interface RestoreHistoricalBacklogResult {
  affectedCreators: number;
  restoredCount: number;
}

export interface CreatorReconciliationResult {
  source: string;
  subscriptionId: number;
  creatorId: number;
  creatorName: string;
  localWorkCount?: number;
  trackingGroup?: 'owned' | 'roster_only';
  sourceCollectionId: string;
  wpPostId: number;
  collectionTitle: string;
  declaredWorkCount: number | null;
  collectionUrl: string | null;
  lastModifiedGmt: string | null;
  lastUpdateNote: string | null;
  lastSyncedAt: string | null;
  circuitBreakerTripped: boolean;
  circuitBreakerReason: string | null;
  counts: CreatorReconciliationCounts;
  buckets: {
    netMissing: ReconciledUpstreamEntry[];
    likelyOwnedUnaccepted: ReconciledUpstreamEntry[];
    confirmedSatisfied: ReconciledUpstreamEntry[];
    ignored?: ReconciledUpstreamEntry[];
  };
}

export interface UpstreamRadarOverviewItem {
  subscriptionId: number;
  source: string;
  creatorId: number;
  creatorName: string;
  preference: string | null;
  localWorkCount?: number;
  trackingGroup?: 'owned' | 'roster_only';
  sourceCollectionId: string;
  wpPostId: number;
  collectionTitle: string;
  declaredWorkCount: number | null;
  collectionUrl: string | null;
  lastModifiedGmt: string | null;
  lastUpdateNote: string | null;
  lastSyncedAt: string | null;
  lastUnparsedLineCount?: number;
  circuitBreakerTripped: boolean;
  circuitBreakerReason: string | null;
  counts: CreatorReconciliationCounts;
}

export interface UpstreamSyncResult {
  source: string;
  resolvedDomain: string | null;
  pagesFetched: number;
  subscriptionsChecked: number;
  updatedCount: number;
  unchangedCount: number;
  circuitOpenCount: number;
  errorCount: number;
  cursorModifiedGmt: string | null;
  isTargeted?: boolean;
  incrementalTruncated?: boolean;
  isComplete?: boolean;
  cursorAdvanced?: boolean;
  missingPostIds?: number[];
  stalePostIds?: number[];
}

export interface ConfirmLegacyCoverageReceipt {
  source: string;
  creatorId: number;
  requestKey: string;
  confirmedCount: number;
  attachedPostCount: number;
  coMigratedSiblingCount: number;
  coMigratedSourceWorkIds: number[];
  skippedAlreadyFulfilled: number;
}

// The pending feed also fills the server-side overview. Wait for the matching in-flight
// read before asking for the other projections. Never reuse a response or a failure.
const pendingReads = new Map<string, Promise<UpstreamPendingFeedResult>>();

export async function fetchUpstreamRadarSummary(): Promise<UpstreamRadarSummary> {
  const feed = pendingReads.get('');
  if (feed) await feed.catch(() => undefined);
  return requestJson<UpstreamRadarSummary>('/api/admin/upstream-radar/summary');
}

export async function fetchUpstreamSources(): Promise<{ sources: UpstreamSourceSummary[] }> {
  return requestJson<{ sources: UpstreamSourceSummary[] }>('/api/admin/upstream-radar/sources');
}

export async function updateUpstreamSource(
  source: string,
  payload: {
    enabled?: boolean;
    displayName?: string;
    mirrorDomains?: string[];
    activeDomain?: string | null;
    categorySlugs?: string[];
    excludedCategoryIds?: number[];
    syncIntervalMinutes?: number;
  }
): Promise<UpstreamSourceSummary> {
  return requestJson<UpstreamSourceSummary>(`/api/admin/upstream-radar/sources/${encodeURIComponent(source)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export async function previewUpstreamColdStart(source: string): Promise<ColdStartPreviewResult> {
  return requestJson<ColdStartPreviewResult>(
    `/api/admin/upstream-radar/sources/${encodeURIComponent(source)}/cold-start-preview`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
  );
}

export async function commitUpstreamBindings(
  source: string,
  bindings: Array<{
    wpPostId: number;
    creatorId: number;
    collectionTitle: string;
    declaredWorkCount?: number | null;
    categories?: number[];
  }>
): Promise<{ boundCount: number; subscriptionIds: number[] }> {
  return requestJson<{ boundCount: number; subscriptionIds: number[] }>(
    `/api/admin/upstream-radar/sources/${encodeURIComponent(source)}/bindings`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bindings })
    }
  );
}

export async function triggerUpstreamSync(
  source: string,
  options: { creatorId?: number; subscriptionId?: number; force?: boolean } = {}
): Promise<UpstreamSyncResult> {
  return requestJson<UpstreamSyncResult>(`/api/admin/upstream-radar/sources/${encodeURIComponent(source)}/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options)
  });
}

export async function deleteUpstreamSubscription(subscriptionId: number): Promise<{ deleted: boolean }> {
  return requestJson<{ deleted: boolean }>(`/api/admin/upstream-radar/subscriptions/${subscriptionId}`, {
    method: 'DELETE'
  });
}

export async function batchDeleteUpstreamSubscriptions(
  subscriptionIds: number[],
  options?: { source?: string }
): Promise<{ deletedCount: number; cleanedEmptyCollectionCount: number }> {
  return requestJson<{ deletedCount: number; cleanedEmptyCollectionCount: number }>(
    '/api/admin/upstream-radar/subscriptions/batch-delete',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subscriptionIds,
        ...(options?.source ? { source: options.source } : {})
      })
    }
  );
}

export async function ignoreUpstreamEntries(
  creatorId: number,
  payload: {
    source?: string;
    subscriptionId?: number;
    entryIds?: number[];
    ignoreAllCurrentNetMissing?: boolean;
    ignoreBeforeOrder?: number;
    reason?: string;
  }
): Promise<{ ignoredCount: number }> {
  return requestJson<{ ignoredCount: number }>(
    `/api/admin/upstream-radar/creators/${creatorId}/ignore-entries`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }
  );
}

export async function fetchUpstreamBacklogPreview(source: string): Promise<UpstreamBacklogPreviewResult> {
  return requestJson<UpstreamBacklogPreviewResult>(
    `/api/admin/upstream-radar/sources/${encodeURIComponent(source)}/backlog-preview`
  );
}

export async function ignoreUpstreamHistoricalBacklog(
  source: string,
  payload: {
    creatorIds?: number[];
    maxOrderByCreatorId?: Record<string, number>;
  } = {}
): Promise<IgnoreHistoricalBacklogResult> {
  return requestJson<IgnoreHistoricalBacklogResult>(
    `/api/admin/upstream-radar/sources/${encodeURIComponent(source)}/ignore-historical-backlog`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }
  );
}

export async function restoreUpstreamHistoricalBacklog(
  source: string,
  payload: {
    creatorIds?: number[];
  } = {}
): Promise<RestoreHistoricalBacklogResult> {
  return requestJson<RestoreHistoricalBacklogResult>(
    `/api/admin/upstream-radar/sources/${encodeURIComponent(source)}/restore-historical-backlog`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }
  );
}

export async function unignoreUpstreamEntries(
  creatorId: number,
  payload: {
    source?: string;
    subscriptionId?: number;
    entryIds?: number[];
    unignoreAll?: boolean;
  }
): Promise<{ restoredCount: number }> {
  return requestJson<{ restoredCount: number }>(
    `/api/admin/upstream-radar/creators/${creatorId}/unignore-entries`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }
  );
}

export async function fetchUpstreamOverview(source?: string): Promise<{ items: UpstreamRadarOverviewItem[] }> {
  const feed = pendingReads.get(source ?? '') ?? pendingReads.get('');
  if (feed) await feed.catch(() => undefined);
  const qs = source ? `?source=${encodeURIComponent(source)}` : '';
  return requestJson<{ items: UpstreamRadarOverviewItem[] }>(`/api/admin/upstream-radar/overview${qs}`);
}

export async function fetchUpstreamPendingFeed(options?: {
  source?: string;
  onlyNew?: boolean;
  recentDays?: number;
  excludeInFlight?: boolean;
  refresh?: boolean;
}): Promise<UpstreamPendingFeedResult> {
  const params = new URLSearchParams();
  if (options?.source) params.set('source', options.source);
  if (options?.onlyNew !== undefined) params.set('onlyNew', String(options.onlyNew));
  if (options?.recentDays !== undefined && options.recentDays > 0) {
    params.set('recentDays', String(options.recentDays));
  }
  if (options?.excludeInFlight !== undefined) params.set('excludeInFlight', String(options.excludeInFlight));
  if (options?.refresh) params.set('refresh', '1');
  const qs = params.toString() ? `?${params.toString()}` : '';
  const key = options?.source ?? '';
  const request = requestJson<UpstreamPendingFeedResult>(`/api/admin/upstream-radar/pending-feed${qs}`);
  pendingReads.set(key, request);
  try {
    return await request;
  } finally {
    if (pendingReads.get(key) === request) pendingReads.delete(key);
  }
}

export async function fetchCreatorReconciliation(
  creatorId: number,
  source?: string,
  subscriptionId?: number
): Promise<CreatorReconciliationResult> {
  const params = new URLSearchParams();
  if (source) params.set('source', source);
  if (subscriptionId !== undefined && Number.isInteger(subscriptionId) && subscriptionId > 0) {
    params.set('subscriptionId', String(subscriptionId));
  }
  const qs = params.toString() ? `?${params.toString()}` : '';
  return requestJson<CreatorReconciliationResult>(
    `/api/admin/upstream-radar/creators/${creatorId}/reconciliation${qs}`
  );
}

export async function confirmLegacyLocalCoverage(
  creatorId: number,
  payload: {
    source?: string;
    subscriptionId?: number;
    requestKey: string;
    reason?: string;
    items: Array<{ entryId: number; localWorkId: number; expectedDeclarationFingerprint?: string }>;
  }
): Promise<ConfirmLegacyCoverageReceipt> {
  return requestJson<ConfirmLegacyCoverageReceipt>(
    `/api/admin/upstream-radar/creators/${creatorId}/confirm-legacy-coverage`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }
  );
}

// --- M1 Multi-Source Staging & Safe Unpack APIs ---

export interface UpstreamStagingBatchCounts {
  total: number;
  pending: number;
  claimed: number;
  staged: number;
  downloaded: number;
  unpacking: number;
  unpacked: number;
  ingested: number;
  failed: number;
  cancelled: number;
  unresolvedIntent?: number;
  retryableFailed?: number;
  /** Already staged, failed downstream, cancellable without clearing transfer evidence. */
  postTransferFailed?: number;
  publishReviewFailed?: number;
  activeClaimed?: number;
  expiredClaimed?: number;
}

export interface UpstreamStagingAttentionTask {
  taskId: number;
  entryId: number;
  creatorId: number;
  creatorName: string;
  source: string;
  sourceOrder: number | null;
  expectedRemoteFilename: string;
  title: string;
  status: 'failed' | 'pending' | 'claimed';
  attemptCount: number;
  claimedBy?: string | null;
  claimedAt?: string | null;
  intentAt?: string | null;
  hasUnresolvedSaveIntent?: boolean;
  failureStage?: 'after_transfer' | 'publish_review';
  claimExpired?: boolean;
  lastError: string | null;
  updatedAt: string;
}

export interface CancelUpstreamStagingBatchResult {
  batch?: UpstreamStagingBatchView;
  cancelledTaskCount: number;
  cancelledCount?: number;
  cancelledTaskIds?: number[];
  skippedInFlightCount?: number;
  skippedClaimedCount?: number;
  skippedUnresolvedIntentCount?: number;
  skippedUnpackedCount?: number;
  skippedIngestedCount?: number;
  skippedNeedsReviewCount?: number;
  skippedTaskIds?: number[];
  skippedClaimedTaskIds?: number[];
  skippedUnresolvedIntentTaskIds?: number[];
  skippedUnpackedTaskIds?: number[];
  skippedIngestedTaskIds?: number[];
  skippedNeedsReviewTaskIds?: number[];
}

export type UnresolvedIntentResolution = 'mark_staged' | 'confirm_not_saved_requeue' | 'confirm_cancel';

export interface ResolveUnresolvedIntentTasksResult {
  resolution: UnresolvedIntentResolution;
  resolvedCount: number;
  resolvedTaskIds?: number[];
  skippedConflictCount?: number;
  skippedConflictTaskIds?: number[];
  batchIds?: string[];
}

export interface RetryUpstreamStagingTasksResult {
  retriedCount: number;
  retriedFailedCount?: number;
  releasedStuckClaimCount?: number;
  retriedTaskIds?: number[];
  skippedClaimedCount?: number;
  skippedUnresolvedIntentCount?: number;
  skippedConflictCount?: number;
  skippedPostStagingCount?: number;
  cancelledStaleCount?: number;
  skippedClaimedTaskIds?: number[];
  skippedUnresolvedIntentTaskIds?: number[];
  skippedConflictTaskIds?: number[];
  skippedPostStagingTaskIds?: number[];
  cancelledStaleTaskIds?: number[];
  skippedTaskIds?: number[];
  batchIds?: string[];
}

export interface UpstreamStagingBatchView {
  id: string;
  cancelVersion?: string;
  cloudRootPath: string;
  topologyMode: 'batch_flat_source' | 'batch_nested_source' | 'flat_per_source';
  localUnpackInboxRoot: string;
  maxCreators: number;
  status: 'open' | 'staging' | 'staged' | 'downloaded' | 'completed' | 'cancelled';
  creatorCount: number;
  creators: Array<{
    creatorId: number;
    creatorName: string;
    source: string;
    cloudTargetRelativeDir: string;
    totalTasks: number;
    stagedOrBeyond: number;
    failedTasks: number;
  }>;
  counts: UpstreamStagingBatchCounts;
  attentionTasks?: UpstreamStagingAttentionTask[];
  createdAt: string;
  updatedAt: string;
}

export interface UpstreamDeliveryCacheView {
  id: number;
  subscriptionId: number;
  creatorId: number;
  creatorName?: string;
  collectionTitle?: string;
  sourceCollectionId?: string;
  source: string;
  provider: string;
  shareUrl: string;
  rootFolderName: string | null;
  folderDepth: 0 | 1;
  fileNamingProfile: string;
  lastVerifiedAt: string | null;
  lastFileCount: number | null;
  status: 'active' | 'stale' | 'invalidated';
  invalidatedReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpstreamUnpackSettingsView {
  unpackInboxRoot: string;
  processingRoot: string;
  waitingRoot: string;
  galleryRoot: string;
  fileStableSeconds: number;
  sevenZipPath: string;
}

export interface UpstreamUnpackPathCheck {
  path: string;
  exists: boolean;
  readable: boolean;
  writable: boolean;
  freeBytes: number | null;
  volume: string;
  error: string | null;
}

export interface UpstreamUnpackValidationView {
  valid: boolean;
  sameVolume: boolean;
  sevenZip: { valid: boolean; version: string | null; error: string | null };
  paths: Record<'unpackInboxRoot' | 'processingRoot' | 'waitingRoot', UpstreamUnpackPathCheck>;
  passwordCountsBySource: Record<string, number>;
  errors: string[];
}

export interface UpstreamPasswordEntryView {
  id: string;
  source: string;
  label: string;
  updatedAt: string;
}

export interface ScannedStagingArchiveItem {
  kind: 'staging';
  archivePath: string;
  relativePath: string;
  archiveName: string;
  size: number;
  mtimeMs: number;
  magicFormat: '7z' | 'zip' | 'rar';
  batchId: string;
  source: string;
  creatorDirName: string;
  creatorId: number;
  creatorName: string;
  stagingTaskId: number;
  subscriptionId: number;
  entryId: number;
  sourceOrder: number | null;
  entryTitle: string;
  stagingStatus: string;
  alreadyProcessed: boolean;
  existingJobId: number | null;
  existingJobStatus: string | null;
}

export interface ScannedAmbiguousTaskSummary {
  taskId: number;
  entryId: number;
  sourceOrder: number | null;
  entryTitle: string;
  stagingStatus: string;
}

export interface ScannedManualArchiveItem {
  kind: 'manual';
  archivePath: string;
  relativePath: string;
  archiveName: string;
  size: number;
  mtimeMs: number;
  magicFormat: '7z' | 'zip' | 'rar';
  inferredSource: string | null;
  inferredCreatorDirName: string | null;
  inferredCreatorId: number | null;
  inferredCreatorName: string | null;
  alreadyProcessed: boolean;
  existingJobId: number | null;
  existingJobStatus: string | null;
  ambiguousTarget?: boolean;
  ambiguousBatchId?: string;
  ambiguousTaskIds?: number[];
  ambiguousEntryIds?: number[];
  ambiguousTasks?: ScannedAmbiguousTaskSummary[];
  ambiguousReason?: string;
}

export interface UpstreamUnpackScanResult {
  unpackInboxRoot: string;
  exists: boolean;
  stagingItems: ScannedStagingArchiveItem[];
  manualItems: ScannedManualArchiveItem[];
  ignoredItems: Array<{ relativePath: string; reason: string }>;
}

export type UpstreamUnpackCleanupOutcome =
  | 'not_ready'
  | 'pending'
  | 'recycled'
  | 'already_absent'
  | 'manual_acknowledged'
  | 'failed';

type CleanupTargetState = 'not_ready' | 'pending' | 'recycled' | 'already_absent' | 'completed' | 'failed';
export interface UpstreamCleanupTargets {
  sourceArchive: CleanupTargetState;
  processingDir: CleanupTargetState;
}

export interface UpstreamUnpackJobView {
  id: number;
  stagingTaskId: number | null;
  subscriptionId: number | null;
  entryId: number | null;
  creatorId: number;
  creatorName?: string;
  source: string;
  sourceOrder?: number | null;
  entryTitle?: string | null;
  sourceArchivePath: string;
  sourceArchiveName: string;
  sourceArchiveSize: number;
  sourceArchiveMtime: number;
  sourceArchiveSha256: string;
  waitingParentName: string | null;
  waitingWorkDirName: string | null;
  status: 'queued' | 'unpacking' | 'unpacked' | 'ingested' | 'failed' | 'cancelled';
  cleanupStatus: 'not_ready' | 'pending' | 'recycled' | 'failed';
  cleanupOutcome?: UpstreamUnpackCleanupOutcome;
  sourceArchiveRecycledByTask?: boolean;
  cleanupTargets?: UpstreamCleanupTargets;
  errorCode: string | null;
  errorDetail: string | null;
  cleanupError: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export async function fetchUpstreamStagingBatches(status?: string): Promise<{ batches: UpstreamStagingBatchView[] }> {
  const qs = status ? `?status=${encodeURIComponent(status)}` : '?activeFirst=1';
  return requestJson<{ batches: UpstreamStagingBatchView[] }>(`/api/admin/upstream-radar/staging/batches${qs}`);
}

export type AmbiguousStagingTargetReason = 'duplicate_in_request' | 'conflicts_with_existing_batch_task';

export interface SkippedAmbiguousStagingTarget {
  entryId: number;
  entryKey: string;
  creatorId: number;
  creatorName: string;
  source: string;
  sourceOrder: number | null;
  expectedRemoteFilename: string;
  reason: AmbiguousStagingTargetReason;
  conflictingTaskIds: number[];
  conflictingEntryIds: number[];
}

export interface SkippedPeerInFlightEntry {
  entryId: number;
  creatorId: number;
  creatorName: string;
  source: string;
  sourceOrder: number | null;
  cleanTitle: string;
  peerMatches: Array<{
    source: string;
    subscriptionId: number;
    entryId: number;
    sourceOrderLabel: string | null;
    stagingStatus: string | null;
    stagingBatchId: string | null;
    unpackJobId?: number | null;
    unpackStatus?: string | null;
  }>;
}

export async function createOrAppendUpstreamStagingBatch(payload: {
  batchId?: string;
  entryIds?: number[];
  subscriptionIds?: number[];
  source?: string;
  cloudRootPath?: string;
  topologyMode?: 'batch_flat_source' | 'batch_nested_source' | 'flat_per_source';
  maxCreators?: number;
  allowPeerDuplicate?: boolean;
  excludeUpstreamPlaceholders?: boolean;
}): Promise<{
  batch: UpstreamStagingBatchView;
  createdCount: number;
  skippedActiveCount: number;
  skippedIneligibleCount?: number;
  skippedUnnumberedCount?: number;
  skippedAmbiguousTargetCount?: number;
  skippedAmbiguousTargets?: SkippedAmbiguousStagingTarget[];
  skippedPeerInFlightCount?: number;
  skippedPeerInFlightEntries?: SkippedPeerInFlightEntry[];
  creatorCount: number;
}> {
  return requestJson('/api/admin/upstream-radar/staging/batches', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export async function cancelUpstreamStagingBatch(
  batchId: string,
  expectedVersion: string
): Promise<CancelUpstreamStagingBatchResult> {
  return requestJson(`/api/admin/upstream-radar/staging/batches/${encodeURIComponent(batchId)}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedVersion })
  });
}

export async function retryUpstreamStagingTasks(payload: {
  batchId?: string;
  taskIds?: number[];
  releaseStuckClaims?: boolean;
  includeFailed?: boolean;
}): Promise<RetryUpstreamStagingTasksResult> {
  return requestJson('/api/admin/upstream-radar/staging/tasks/retry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export interface UpstreamStagingTaskSelection {
  taskIds: number[];
  expectedTasks: Record<number, Pick<UpstreamStagingAttentionTask, 'status' | 'attemptCount' | 'updatedAt' | 'failureStage'> & {
    intentAt: string | null;
  }>;
}

export async function cancelUpstreamStagingTasks(payload: UpstreamStagingTaskSelection): Promise<{ cancelledCount: number; batchIds: string[] }> {
  return requestJson('/api/admin/upstream-radar/staging/tasks/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export async function resolveUpstreamStagingIntentTasks(payload: UpstreamStagingTaskSelection & {
  resolution: UnresolvedIntentResolution;
  note?: string;
}): Promise<ResolveUnresolvedIntentTasksResult> {
  return requestJson('/api/admin/upstream-radar/staging/tasks/resolve-intent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export async function fetchUpstreamDeliveries(source?: string): Promise<{ deliveries: UpstreamDeliveryCacheView[] }> {
  const qs = source ? `?source=${encodeURIComponent(source)}` : '';
  return requestJson<{ deliveries: UpstreamDeliveryCacheView[] }>(`/api/admin/upstream-radar/staging/deliveries${qs}`);
}

export async function invalidateUpstreamDelivery(
  subscriptionId: number,
  reason?: string
): Promise<{ delivery: UpstreamDeliveryCacheView }> {
  return requestJson(`/api/admin/upstream-radar/staging/deliveries/${subscriptionId}/invalidate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reason ? { reason } : {})
  });
}

export async function fetchUpstreamUnpackSettings(): Promise<UpstreamUnpackSettingsView> {
  return requestJson<UpstreamUnpackSettingsView>('/api/admin/upstream-radar/unpack/settings');
}

export async function saveUpstreamUnpackSettings(payload: {
  unpackInboxRoot: string;
  fileStableSeconds?: number;
}): Promise<UpstreamUnpackSettingsView> {
  return requestJson<UpstreamUnpackSettingsView>('/api/admin/upstream-radar/unpack/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export async function validateUpstreamUnpackEnv(): Promise<UpstreamUnpackValidationView> {
  return requestJson<UpstreamUnpackValidationView>('/api/admin/upstream-radar/unpack/validate');
}

export async function fetchUpstreamUnpackPasswords(source?: string): Promise<{ items: UpstreamPasswordEntryView[] }> {
  const qs = source ? `?source=${encodeURIComponent(source)}` : '';
  return requestJson<{ items: UpstreamPasswordEntryView[] }>(`/api/admin/upstream-radar/unpack/passwords${qs}`);
}

export async function addUpstreamUnpackPassword(payload: {
  source: string;
  label: string;
  password: string;
}): Promise<{ item: UpstreamPasswordEntryView }> {
  return requestJson('/api/admin/upstream-radar/unpack/passwords', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export async function removeUpstreamUnpackPassword(id: string): Promise<{ deleted: boolean }> {
  return requestJson(`/api/admin/upstream-radar/unpack/passwords/${encodeURIComponent(id)}`, {
    method: 'DELETE'
  });
}

export async function scanUpstreamUnpackInbox(): Promise<UpstreamUnpackScanResult> {
  return requestJson<UpstreamUnpackScanResult>('/api/admin/upstream-radar/unpack/scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}'
  });
}

export async function executeUpstreamUnpackItem(
  payload:
    | { mode: 'staging'; stagingTaskId: number; archivePath: string }
    | {
        mode: 'manual';
        archivePath: string;
        source: string;
        creatorId: number;
        entryId?: number | null;
        subscriptionId?: number | null;
      }
): Promise<{ job: UpstreamUnpackJobView }> {
  return requestJson('/api/admin/upstream-radar/unpack/execute', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export async function executeUpstreamUnpackBatch(
  items: Array<
    | { mode: 'staging'; stagingTaskId: number; archivePath: string }
    | {
        mode: 'manual';
        archivePath: string;
        source: string;
        creatorId: number;
        entryId?: number | null;
        subscriptionId?: number | null;
      }
  >
): Promise<{
  results: Array<{ ok: true; job: UpstreamUnpackJobView } | { ok: false; code: string; message: string; index: number }>;
  succeededCount: number;
  failedCount: number;
}> {
  return requestJson('/api/admin/upstream-radar/unpack/execute-batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items })
  });
}

export interface CleanupFailurePage {
  jobs: UpstreamUnpackJobView[];
  total: number;
  hasMore: boolean;
}

export async function fetchUpstreamUnpackJobs(options?: {
  status?: string;
  creatorId?: number;
  limit?: number;
  includeCleanupFailures?: boolean;
}): Promise<{ jobs: UpstreamUnpackJobView[]; cleanupFailures?: CleanupFailurePage }> {
  const params = new URLSearchParams();
  if (options?.status) params.set('status', options.status);
  if (options?.creatorId) params.set('creatorId', String(options.creatorId));
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.includeCleanupFailures) params.set('cleanupFailures', 'include');
  const qs = params.toString() ? `?${params.toString()}` : '';
  return requestJson(`/api/admin/upstream-radar/unpack/jobs${qs}`);
}

export async function fetchUpstreamCleanupFailures(beforeId?: number): Promise<CleanupFailurePage> {
  const params = new URLSearchParams({ cleanupFailures: 'only' });
  if (beforeId !== undefined) params.set('beforeId', String(beforeId));
  const page = await requestJson<CleanupFailurePage>(`/api/admin/upstream-radar/unpack/jobs?${params}`);
  // A previous server can ignore the filter and return recent history instead.
  if (!Number.isSafeInteger(page.total) || typeof page.hasMore !== 'boolean' ||
      !page.jobs.every(job => job.status === 'ingested' && job.cleanupStatus === 'failed')) {
    throw new Error('回收失败列表未更新，请刷新状态。');
  }
  return page;
}

export async function retryUpstreamUnpackCleanup(jobId: number): Promise<{ job: UpstreamUnpackJobView }> {
  return requestJson(`/api/admin/upstream-radar/unpack/jobs/${jobId}/retry-cleanup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}'
  });
}

export async function dismissStaleUpstreamUnpackJob(
  jobId: number,
  reason?: string
): Promise<{ job: UpstreamUnpackJobView }> {
  return requestJson(`/api/admin/upstream-radar/unpack/jobs/${jobId}/dismiss-stale`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reason ? { reason } : {})
  });
}

export async function acknowledgeUpstreamCleanupFailure(
  jobId: number,
  reason?: string
): Promise<{ job: UpstreamUnpackJobView }> {
  return requestJson(`/api/admin/upstream-radar/unpack/jobs/${jobId}/acknowledge-cleanup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reason ? { reason } : {})
  });
}
