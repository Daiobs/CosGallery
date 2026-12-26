export interface AdmissionPage<T> { items: T[]; total: number; page: number; pageSize: number }
export interface AdmissionVolumeOption {
  id: number;
  displayName: string;
  isPrimary: boolean;
  isEnabled: boolean;
  isWritable: boolean;
  isDefaultIngestTarget: boolean;
  accessMode: 'read_write' | 'read_only_archive';
  state: string;
  online: boolean;
  writable: boolean;
  localAdmissionReady?: boolean;
  stage3ArchiveReady?: boolean;
  stage3DisabledReason?: string | null;
  sanitizedReason?: string | null;
  stagingConfigured: boolean;
  canDirectWebIngest: boolean;
  webIngestDisabledReason: string | null;
}
export interface AdmissionCreatorOwnershipSummary {
  id: number;
  name: string;
  owningVolumeId?: number | null;
  owningVolumeName?: string | null;
  owningVolumeCanDirectWebIngest?: boolean | null;
  owningVolumeDisabledReason?: string | null;
}
export interface AdmissionSettings {
  waitingRoot: string;
  galleryRoot: string;
  archiveInboxRoot: string;
  defaultIngestVolumeId?: number;
  volumes?: AdmissionVolumeOption[];
  creator?: AdmissionCreatorOwnershipSummary;
}
export type AdmissionDirectoryGalleryStatus = 'new' | 'in_gallery_disk' | 'title_exact' | 'title_similar';
export interface AdmissionDirectoryGalleryCounts {
  total: number;
  selectable: number;
  newCount: number;
  inGalleryCount: number;
  titleExactCount: number;
  titleSimilarCount: number;
}
export interface AdmissionWorkspaceGallerySummary {
  totalSubdirs: number;
  likelyNewCount: number;
  existingDirCount: number;
  titleMatchCount: number;
}
export interface AdmissionDirectory {
  name: string; selectable: boolean; reason?: string; matchedCreatorIds: number[]; matchesSelectedCreator: boolean;
  galleryStatus?: AdmissionDirectoryGalleryStatus;
  galleryHint?: string;
}
export interface AdmissionDirectories {
  root: string;
  parent: string | null;
  creator: AdmissionCreatorOwnershipSummary;
  targetVolumeId?: number;
  galleryCounts?: AdmissionDirectoryGalleryCounts;
  items: AdmissionDirectory[];
}
export interface AdmissionSource {
  sourceWorkId: number; title: string; sourceOrder: number | string | null; mediaSummary: string | null; taskIds: number[];
}
export interface AdmissionWork {
  workId: number; title: string; catalogNo: number | string | null; images: number; videos: number; bytes?: number | null;
  thumbnailUrl: string | null; primaryLocalWorkId: number | null; localState: string;
  originalDirectories: string[]; sources: AdmissionSource[];
  matchEvidence?: { level: 'exact' | 'similar' | 'path'; reasons: string[] };
}
export interface AdmissionStructureBranch {
  name: string;
  images: number;
  adImages: number;
  videos: number;
  other: number;
  archives: number;
  bytes: number;
  maxDepth: number;
  nestedSubdirs: number;
}
export type AdmissionStructureLayout =
  | 'flat'
  | 'root_images_single_video_dir'
  | 'single_media_subdir'
  | 'multi_branch'
  | 'deep_nested'
  | 'mixed_levels'
  | 'nested_archives'
  | 'ads_only';
export interface AdmissionStructureSummary {
  layout: AdmissionStructureLayout;
  root: {
    images: number;
    adImages: number;
    videos: number;
    other: number;
    archives: number;
    bytes: number;
  };
  branches: AdmissionStructureBranch[];
  totalBranches: number;
  branchesTruncated?: boolean;
  maxDepth: number;
  nestedArchiveCount: number;
}
export type AdmissionReviewIssue = 'title_exact' | 'title_similar' | 'multiple_candidates' | 'existing_path' | 'target_conflict' | 'structure' | 'read_error' | 'batch_candidate';
export type AdmissionActionKind = 'new' | 'existing' | 'same-as' | 'skip' | 'defer';
export interface AdmissionAction {
  key: string; action: AdmissionActionKind; workId?: number; sameAsKey?: string; primary?: boolean;
  displayTitle?: string; approvedAds?: string[]; acceptSourceIds?: number[]; reason?: string;
  /** Unsubmitted UI choice provenance; not part of the execution payload. */
  selectionOrigin?: 'automatic' | 'manual' | 'scope-review';
  /** Tab-local acknowledgement of discovered directories, not execution authority. */
  scopeConfirmed?: boolean;
  cancelledAds?: string[];
}
export type AdmissionCurrentDisposition = {status:'completed_later';batchId:string;collectionId:string|null;planId:string;itemKey:string;workId:number;localWorkId:number;postId:number|null;completedAt:string|null;completionTimeBasis:'batch_completed'|'unavailable';evidence:'exact_directory_scope'} | {status:'unresolved'};
export interface AdmissionCurrentTotals { completedLater:number;pending:number;unresolved:number }
export interface AdmissionExecutionIssue {
  kind: 'review' | 'dependency' | 'system'; code: string; message: string; detail?: string; blockedByItemKey?: string;
}
export interface AdmissionExecutionTotals {
  total: number; selected: number; completed: number; skipped: number; deferred: number;
  review?: number; dependency?: number; unstarted?: number;
}
export interface AdmissionPreviewSample {
  relativePath: string;
  branch: string | null;
  size: number;
  url: string;
}
export interface AdmissionPreviewSamples {
  cover: AdmissionPreviewSample | null;
  rootSamples: AdmissionPreviewSample[];
  branchSamples: Record<string, AdmissionPreviewSample[]>;
  totalSampled: number;
}
export type AdvertisementRuleMatchMode = 'filename_size' | 'filename_only';
export interface LocalAdvertisementRule {
  id: number;
  filename: string;
  normalizedFilename: string;
  matchMode: AdvertisementRuleMatchMode;
  fileSize: number | null;
  sha256: string | null;
  isBuiltin: boolean;
  isEnabled: boolean;
  isRiskyGenericName: boolean;
  note: string;
  createdAt: string;
  updatedAt: string;
  disabledAt: string | null;
}
export interface LocalAdvertisementRulesResponse {
  rulesVersion: string;
  items: LocalAdvertisementRule[];
}
export interface CreateAdvertisementRuleInput {
  filename: string;
  matchMode?: AdvertisementRuleMatchMode;
  fileSize?: number | null;
  note?: string;
  acknowledgeNumericRisk?: boolean;
}
export interface UpdateAdvertisementRuleInput {
  isEnabled?: boolean;
  note?: string;
}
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
export interface SuspectedAdvertisementResponse {
  rulesVersion: string;
  scannedDirectories: number;
  items: SuspectedAdvertisementCandidate[];
}
export type AdmissionPeerMatchKind = 'exact' | 'candidate' | 'version' | 'weak' | 'series';
export interface AdmissionUpstreamOrigin {
  unpackJobId: number;
  stagingTaskId?: number | null;
  subscriptionId?: number | null;
  entryId?: number | null;
  source: string;
  sourceOrder?: number | null;
  entryTitle?: string | null;
}
export interface AdmissionItem {
  key: string; sourceRelativePath: string; targetPath: string; displayTitle: string; group: 'A' | 'B' | 'C' | 'D';
  summary: { images: number; videos: number; other: number; bytes: number; netImages?: number; adImages?: number; adOther?: number; netBytes?: number }; candidates: AdmissionWork[];
  conflicts: string[]; ads: Array<{ relativePath: string; size: number; automatic?: boolean }>; state: string; lastError?: string | null;
  upstreamOrigin?: AdmissionUpstreamOrigin;
  upstreamOriginNotice?: string;
  upstreamOutcome?: {
    fulfilled: boolean;
    recycled: boolean;
    jobStatus: string | null;
    cleanupStatus: string | null;
    cleanupTargets?: import('../api/upstream-radar').UpstreamCleanupTargets;
    cleanupOutcome?: 'not_ready' | 'pending' | 'recycled' | 'already_absent' | 'manual_acknowledged' | 'failed' | null;
  };
  advertisementRulesVersion?: number;
  advertisementRulesSignature?: string;
  mediaManifestSignature?: string | null;
  previewSamples?: AdmissionPreviewSamples;
  workId?: number | null; localWorkId?: number | null; postId?: number | null;
  suggestedAction?: AdmissionAction;
  scopeReviewRequired?: true;
  structureWarnings?: string[];
  structureSummary?: AdmissionStructureSummary;
  needsBoundaryReview?: boolean;
  reviewFingerprint?: string;
  reviewIssues?: AdmissionReviewIssue[];
  candidatesTruncated?: boolean;
  peerCandidates?: Array<{ sourceRelativePath: string; reasons: string[]; matchKind?: AdmissionPeerMatchKind }>;
  peerCandidatesTruncated?: boolean;
  peerClusterId?: string;
  nextAction?: 'review_files' | 'resume_plan' | 'prepare_preview' | 'none';
  nextActionReason?: string;
  executionState?: string | null;
  executionIssue?: AdmissionExecutionIssue;
  errorMessage?: string | null;
  currentDisposition?: AdmissionCurrentDisposition;
}
export type AdmissionState = 'draft' | 'queued' | 'running' | 'completed' | 'needs_review' | 'interrupted' | 'failed';
export interface AdmissionBatch {
  finalizing?: boolean;
  id: string; planId: string | null; creatorId: number; creatorName: string; state: AdmissionState;
  createdAt: string; updatedAt: string; error?: string | null; errorMessage?: string | null; inputRoot: string; sourceEvidenceId?: number | null;
  totals: AdmissionExecutionTotals;
  items?: AdmissionItem[];
  collectionId?: string | null;
  blockingBatch?: { batchId: string; collectionId: string | null };
  parentCleanup?: {status:'recycled'|'not_empty'|'failed'|'not_applicable';message:string};
  currentTotals?: AdmissionCurrentTotals;
}
export interface AdmissionPreviewInput {
  creatorId: number; parent: string; directories: string[]; sourceEvidenceId?: number; acceptExistingVersion: boolean; targetVolumeId?: number;
}
export interface AdmissionExecuteInput {
  requestKey: string; confirmed: true; acceptExistingVersion: boolean; actions: AdmissionAction[]; adsConfirmed?: true;
  advertisementDisposition?: 'recycle_bin';
}
export interface AdmissionResumeInput { requestKey: string; confirmed: true }
export interface AdmissionCreator {
  id: number;
  name: string;
  aliases: string[];
  owningVolumeId?: number | null;
  owningVolumeName?: string | null;
  owningVolumeOnline?: boolean | null;
  owningVolumeWritable?: boolean | null;
  owningVolumeCanDirectWebIngest?: boolean | null;
  owningVolumeDisabledReason?: string | null;
}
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
  groups: AdmissionUnpackedReadyGroup[];
}
export interface AdmissionWorkspace extends AdmissionSettings {
  activeVolumeId?: number;
  unpackedReadySummary?: AdmissionUnpackedReadySummary;
  items: Array<{
    name: string;
    selectable: boolean;
    reason?: string;
    subdirCount?: number;
    gallerySummary?: AdmissionWorkspaceGallerySummary;
    matches: Array<{
      creatorId: number;
      creatorName: string;
      matchedName: string;
      matchKind: 'canonical' | 'alias';
      owningVolumeId?: number | null;
      owningVolumeName?: string | null;
      owningVolumeCanDirectWebIngest?: boolean | null;
      owningVolumeDisabledReason?: string | null;
    }>;
  }>;
}
export interface AdmissionCollection {
  finalizing?: boolean;
  id:string; state:'draft'|'queued'|'running'|'completed'|'partial'|'interrupted'; createdAt:string;updatedAt:string;error:string|null;errorMessage?:string|null;
  totals:AdmissionExecutionTotals & {creators:number;failedCreators:number};
  batches:Array<AdmissionBatch & {parent:string}>;
  previousCollectionId?:string|null;
  nextCollectionIds?:string[];
  remainingCount?:number;
  currentTotals?:AdmissionCurrentTotals;
  directoryRefresh?: {
    added:Array<{creatorId:number;parent:string;name:string}>;
    removed:Array<{creatorId:number;parent:string;name:string}>;
    warnings:string[];
  };
}
export interface AdmissionCollectionExecuteInput {
  requestKey:string;confirmed:true;
  batches:Array<{batchId:string;acceptExistingVersion:boolean;adsConfirmed?:true;advertisementDisposition?:'recycle_bin';actions:AdmissionAction[]}>;
}
