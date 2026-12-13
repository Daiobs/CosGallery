import { requestJson } from './http';
import type { ImageVolumeSummary } from '../types/api';
export type WorkRemovalMode = 'trash' | 'restore' | 'permanent';
export interface WorkRemovalSnapshotDriftFile {
  relativePath: string;
  size?: number;
  previousSize?: number;
  currentSize?: number;
  previousIdentity?: string;
  currentIdentity?: string;
}
export interface WorkRemovalSnapshotDrift {
  hasChanges: boolean;
  baselineAvailable: boolean;
  addedFiles: WorkRemovalSnapshotDriftFile[];
  missingFiles: WorkRemovalSnapshotDriftFile[];
  modifiedFiles: WorkRemovalSnapshotDriftFile[];
}
export interface WorkRemovalPreview {
  previewToken: string;
  work: { id: number; title: string; creatorId: number };
  mode: WorkRemovalMode;
  localCopies: {
    id: number;
    directoryName: string;
    path: string;
    postId: number | null;
    imageCount: number;
    videoCount: number;
    fileCount: number;
    bytes: number;
  }[];
  fileCount: number;
  totalBytes: number;
  blockers: string[];
  warnings?: string[];
  snapshotDrift?: WorkRemovalSnapshotDrift;
  requiresExpandedScopeConfirmation?: boolean;
  canExecute: boolean;
}
export interface WorkRemovalResult {
  operationId: number | string;
  workId: number;
  mode: WorkRemovalMode;
  state:
    | 'completed'
    | 'committed'
    | 'cleanup_pending'
    | 'recovery_pending'
    | 'failed';
  filesRemoved: boolean;
  cleanupPending: boolean;
  recoveryPending?: boolean;
  message?: string | null;
}
export interface PendingWorkRemoval extends WorkRemovalResult {
  title: string;
  creatorName?: string | null;
  volume?: ImageVolumeSummary;
}
export interface TrashedWork {
  workId: number;
  title: string;
  creatorId: number;
  creatorName?: string | null;
  localCopyCount: number;
  trashedAt: string;
  volume?: ImageVolumeSummary;
}
export const previewWorkRemoval = (
  workId: number,
  mode: WorkRemovalMode,
  revision?: string,
  revisionScope?: 'all' | 'creator',
) =>
  requestJson<WorkRemovalPreview>(`/api/works/${workId}/removal-preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode, revision, revisionScope }),
  });
export interface ExecuteWorkRemovalOptions {
  confirmExpandedScope?: boolean;
}
export const executeWorkRemoval = (
  workId: number,
  previewToken: string,
  options?: ExecuteWorkRemovalOptions,
) =>
  requestJson<WorkRemovalResult>(`/api/works/${workId}/removal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      options?.confirmExpandedScope === true
        ? { previewToken, confirmExpandedScope: true }
        : { previewToken },
    ),
  });
export const fetchTrashedWorks = () =>
  requestJson<{
    items: TrashedWork[];
    pendingOperations?: PendingWorkRemoval[];
  }>('/api/trash/works');
export const retryWorkRemoval = (operationId: string | number) =>
  requestJson<WorkRemovalResult>(
    `/api/work-removal-operations/${encodeURIComponent(operationId)}/retry`,
    { method: 'POST' },
  );
