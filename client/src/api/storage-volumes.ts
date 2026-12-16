import { requestJson } from './http';
import type { LibraryIdentityState, VolumeRuntimeState } from '../types/api';

export interface AdminStorageVolumeItem {
  id: number;
  volumeUuid: string;
  slug: string;
  displayName: string;
  driverKind: 'local';
  rootLabel: string;
  waitingRootConfigured: boolean;
  waitingRootLabel: string | null;
  processingRootConfigured: boolean;
  processingRootLabel: string | null;
  hasSuggestedNextRoot: boolean;
  suggestedNextRootLabel: string | null;
  isPrimary: boolean;
  isEnabled: boolean;
  isWritable: boolean;
  isDefaultIngestTarget: boolean;
  accessMode: 'read_write' | 'read_only_archive';
  sortOrder: number;
  state: VolumeRuntimeState;
  online: boolean;
  offlinePreserved: boolean;
  blocked: boolean;
  identityState: LibraryIdentityState;
  identityFileStatus: 'absent' | 'matched' | 'unclaimed' | 'mismatch' | 'malformed';
  anchorVersion: 1 | 2 | null;
  indexedFolderCount: number;
  indexedImageCount: number;
  pendingDeletionOpsCount: number;
  topologyIssueCount: number;
  topologyIssues: Array<{ code: string; message: string }>;
  sanitizedReason: string | null;
  lastVerifiedAt: string | null;
  lastSeenOnlineAt: string | null;
  lastOfflineDetectedAt: string | null;
  freeBytes: number | null;
  totalBytes: number | null;
  localAdmissionReady: boolean;
  stage3ArchiveReady: boolean;
  stage3DisabledReason?: string | null;
  stagingConfigured: boolean;
  canDirectWebIngest: boolean;
  webIngestDisabledReason: string | null;
}

export interface AdminEnvDriftInfo {
  hasDrift: boolean;
  envDiffersFromDb: boolean;
  rebindRequired: boolean;
  primaryVolumeId: number;
  suggestedNextRootLabel: string | null;
  notice: string | null;
}

export type CrossVolumeCreatorConflictKind =
  | 'CROSS_VOLUME_DUPLICATE_CREATOR'
  | 'REBIND_CANDIDATE_CONFIRMED_ABSENT'
  | 'REBIND_CANDIDATE_SOURCE_OFFLINE'
  | 'CROSS_VOLUME_SOURCE_UNREADABLE';

export interface CrossVolumeConflictItem {
  kind: CrossVolumeCreatorConflictKind;
  occupationKey: string;
  folderName: string;
  ownerVolumeId: number | null;
  ownerVolumeSlug: string | null;
  ownerVolumeDisplayName: string | null;
  ownerFolderId: number | null;
  ownerFolderPath: string | null;
  targetVolumeIds: number[];
  targetVolumeSlugs: string[];
  targetVolumeDisplayNames: string[];
  message: string;
}

export type RebindCandidateItem = CrossVolumeConflictItem;

export interface AdminStorageVolumesResponse {
  volumes: AdminStorageVolumeItem[];
  summary: {
    totalEnabled: number;
    online: number;
    offlinePreserved: number;
    blocked: number;
    writableOnline: number;
    disabled: number;
  };
  backupStorage: {
    available: boolean;
    sanitizedReason: string | null;
  };
  envDrift: AdminEnvDriftInfo;
  crossVolumeConflicts: CrossVolumeConflictItem[];
  rebindCandidates: RebindCandidateItem[];
  enumerationFailures: Array<{
    volumeId: number;
    volumeUuid: string;
    volumeSlug: string;
    volumeDisplayName: string;
    code: string | null;
    message: string;
  }>;
}

export interface CreateStorageVolumeInput {
  displayName: string;
  slug?: string;
  rootPath: string;
  accessMode?: 'read_write' | 'read_only_archive';
  isWritable?: boolean;
  isDefaultIngestTarget?: boolean;
  waitingRootPath?: string | null;
  processingRootPath?: string | null;
  sortOrder?: number;
  writeIdentityFile?: boolean;
}

export interface UpdateStorageVolumeInput {
  displayName?: string;
  isEnabled?: boolean;
  isWritable?: boolean;
  accessMode?: 'read_write' | 'read_only_archive';
  isDefaultIngestTarget?: boolean;
  waitingRootPath?: string | null;
  processingRootPath?: string | null;
  sortOrder?: number;
}

export type VolumeRebindProofLevel = 'A_ANCHOR_EXACT' | 'B_FINGERPRINT_SAMPLE' | 'UNINITIALIZED_EMPTY';

export interface VolumeDeletionRecoveryReport {
  volumeId: number;
  hasUnresolvedFailures: boolean;
  hasIndeterminateFailure: boolean;
  hasUnresolvedRestoreWithMissingOriginals: boolean;
  unresolvedOperationIds: string[];
  failureMessages: string[];
}

export interface VolumeRebindPreflightResponse {
  canCommit: boolean;
  volumeId: number;
  volumeUuid: string;
  volumeSlug: string;
  volumeDisplayName: string;
  isPrimary: boolean;
  oldRootLabel: string;
  newRootLabel: string;
  nextWaitingRootLabel?: string | null;
  nextProcessingRootLabel?: string | null;
  proofLevel: VolumeRebindProofLevel;
  planDigest: string;
  blockers: Array<{ code: string; message: string; count?: number }>;
  warnings: string[];
  canRetryWithPendingDeletionRecovery?: boolean;
  summary: {
    indexedFolders: number;
    indexedImages: number;
    checkedImageCount: number;
    matchedImageCount: number;
    mtimeDriftCount: number;
    sizeMismatchCount: number;
    missingFileCount: number;
    readErrorSampleCount?: number;
    nonRegularFileSampleCount?: number;
    anchorFolderTotal: number;
    anchorFolderMatched: number;
    affectedLocalCreatorFolders: number;
    affectedLocalWorks: number;
    affectedWorkRemovalPaths: number;
    envGalleryRootDiffers: boolean;
  };
}

export interface VolumeRebindCommitResponse {
  ok: true;
  volumeId: number;
  volumeUuid: string;
  oldRootLabel: string;
  newRootLabel: string;
  nextWaitingRootLabel?: string | null;
  nextProcessingRootLabel?: string | null;
  planDigest: string;
  proofLevel: VolumeRebindProofLevel;
  updatedCounts: {
    images: 0;
    localCreatorFolders: number;
    localWorks: number;
    workRemovalPaths: number;
    localFulfillments: number;
    mediaFulfillmentAdjustments: number;
  };
  deletionRecovery?: VolumeDeletionRecoveryReport;
  warnings: string[];
}

export interface BatchVolumeRebindMappingInput {
  volumeId: number;
  newRootPath: string;
  waitingRootPath?: string | null;
  processingRootPath?: string | null;
}

export interface BatchVolumeRebindPreflightResponse {
  canCommit: boolean;
  batchPlanDigest: string;
  blockers: Array<{ code: string; message: string; count?: number }>;
  warnings: string[];
  items: VolumeRebindPreflightResponse[];
}

export interface BatchVolumeRebindCommitResponse {
  ok: true;
  batchPlanDigest: string;
  items: VolumeRebindCommitResponse[];
  deletionRecoveryReports?: VolumeDeletionRecoveryReport[];
  hasDeletionRecoveryIssues?: boolean;
  warnings: string[];
}

export interface CreatorVolumeRebindPreflightResponse {
  canCommit: boolean;
  requiresSourceOfflineConfirmation: boolean;
  creatorFolderId: number;
  creatorFolderPath: string;
  topLevelDirName: string;
  canonicalCreatorId: number | null;
  fromVolumeId: number;
  fromVolumeDisplayName: string;
  fromVolumeOnline: boolean;
  toVolumeId: number;
  toVolumeUuid: string;
  toVolumeDisplayName: string;
  planDigest: string;
  blockers: Array<{ code: string; message: string; count?: number }>;
  warnings: string[];
  summary: {
    affectedFolderCount: number;
    affectedImageCount: number;
    sampledImageCount: number;
    matchedImageCount: number;
    missingSampleCount: number;
    sizeMismatchCount: number;
    mtimeDriftCount: number;
    mtimePreserved: boolean;
    affectedLocalCreatorFolderCount: number;
    affectedLocalWorkCount: number;
    activeWorkTrashCount: number;
    activeMediaTrashCount: number;
  };
}

export interface CreatorRebindVerificationScanResult {
  triggered: boolean;
  status: 'completed' | 'completed_with_errors' | 'blocked' | 'failed' | 'skipped';
  scanRunId: number | null;
  discoveryTrusted: boolean | null;
  message: string | null;
}

export interface CreatorVolumeRebindCommitResponse {
  ok: true;
  eventId: number;
  creatorFolderId: number;
  creatorFolderPath: string;
  fromVolumeId: number;
  toVolumeId: number;
  planDigest: string;
  mtimePreserved: boolean;
  updatedCounts: {
    folders: number;
    folderScanStateCleared: number;
    imagesAbsolutePathUpdated: number;
    localCreatorFolders: number;
    localWorks: number;
    workRemovalPaths: number;
    localFulfillments: number;
    mediaFulfillmentAdjustments: number;
  };
  verificationScan?: CreatorRebindVerificationScanResult;
  warnings: string[];
}

const BASE = '/api/admin/storage';

export function fetchAdminStorageVolumes(): Promise<AdminStorageVolumesResponse> {
  return requestJson<AdminStorageVolumesResponse>(`${BASE}/volumes`);
}

export function createStorageVolume(input: CreateStorageVolumeInput): Promise<{ ok: true; volume: AdminStorageVolumeItem }> {
  return requestJson<{ ok: true; volume: AdminStorageVolumeItem }>(`${BASE}/volumes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input)
  });
}

export function updateStorageVolume(
  volumeId: number,
  input: UpdateStorageVolumeInput
): Promise<{ ok: true; volume: AdminStorageVolumeItem }> {
  return requestJson<{ ok: true; volume: AdminStorageVolumeItem }>(`${BASE}/volumes/${volumeId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input)
  });
}

export function deleteStorageVolume(volumeId: number): Promise<{ ok: true; removedVolumeId: number }> {
  return requestJson<{ ok: true; removedVolumeId: number }>(`${BASE}/volumes/${volumeId}`, {
    method: 'DELETE'
  });
}

export function upgradeStorageVolumeIdentity(volumeId: number): Promise<{
  ok: true;
  written: boolean;
  alreadyExisted: boolean;
  libraryId: string;
  version: number;
}> {
  return requestJson(`${BASE}/volumes/${volumeId}/upgrade-identity`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  });
}

export function triggerStorageVolumeScan(
  volumeId: number,
  options: { repairDerivatives?: boolean; confirmMissingDigest?: string } = {}
): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>(`${BASE}/volumes/${volumeId}/scan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options)
  });
}

export function preflightVolumeRebind(
  volumeId: number,
  input: {
    newRootPath: string;
    waitingRootPath?: string | null;
    processingRootPath?: string | null;
    allowPendingDeletionRecovery?: boolean;
  }
): Promise<VolumeRebindPreflightResponse> {
  return requestJson<VolumeRebindPreflightResponse>(`${BASE}/volumes/${volumeId}/rebind/preflight`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input)
  });
}

export function commitVolumeRebind(
  volumeId: number,
  input: {
    newRootPath: string;
    waitingRootPath?: string | null;
    processingRootPath?: string | null;
    planDigest: string;
    updateLastAppliedEnvRoot?: boolean;
    allowPendingDeletionRecovery?: boolean;
  }
): Promise<VolumeRebindCommitResponse> {
  return requestJson<VolumeRebindCommitResponse>(`${BASE}/volumes/${volumeId}/rebind/commit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input)
  });
}

export function preflightBatchVolumeRebind(
  mappings: BatchVolumeRebindMappingInput[]
): Promise<BatchVolumeRebindPreflightResponse> {
  return requestJson<BatchVolumeRebindPreflightResponse>(`${BASE}/volumes/rebind-batch/preflight`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mappings })
  });
}

export function commitBatchVolumeRebind(
  mappings: BatchVolumeRebindMappingInput[],
  batchPlanDigest: string
): Promise<BatchVolumeRebindCommitResponse> {
  return requestJson<BatchVolumeRebindCommitResponse>(`${BASE}/volumes/rebind-batch/commit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mappings, batchPlanDigest })
  });
}

export function preflightCreatorVolumeRebind(input: {
  creatorFolderId: number;
  toVolumeId: number;
}): Promise<CreatorVolumeRebindPreflightResponse> {
  return requestJson<CreatorVolumeRebindPreflightResponse>(`${BASE}/rebind-creator/preflight`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input)
  });
}

export function commitCreatorVolumeRebind(input: {
  creatorFolderId: number;
  toVolumeId: number;
  planDigest: string;
  confirmSourceOffline?: boolean;
}): Promise<CreatorVolumeRebindCommitResponse> {
  return requestJson<CreatorVolumeRebindCommitResponse>(`${BASE}/rebind-creator/commit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input)
  });
}
