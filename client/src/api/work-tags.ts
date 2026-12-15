import { requestJson } from './http';
import type {
  WorkTagChip,
  WorkTagDefinitionSummary,
  WorkTagListPayload,
  WorkTagMatchMode,
  WorkTagNamespace
} from '../types/api';

export function fetchWorkTags(params: {
  namespace?: WorkTagNamespace;
  q?: string;
  pinnedOnly?: boolean;
  includeEmpty?: boolean;
} = {}) {
  const query = new URLSearchParams();
  if (params.namespace) query.set('namespace', params.namespace);
  if (params.q && params.q.trim()) query.set('q', params.q.trim());
  if (params.pinnedOnly !== undefined) query.set('pinnedOnly', params.pinnedOnly ? '1' : '0');
  if (params.includeEmpty !== undefined) query.set('includeEmpty', params.includeEmpty ? '1' : '0');
  const qs = query.toString();
  return requestJson<WorkTagListPayload>(`/api/work-tags${qs ? `?${qs}` : ''}`);
}

export function fetchWorkAssignedTags(workId: number, includeRejected = false) {
  const qs = includeRejected ? '?includeRejected=1' : '';
  return requestJson<{ workId: number; activeTags: WorkTagChip[]; rejectedTags?: WorkTagChip[] }>(
    `/api/works/${workId}/tags${qs}`
  );
}

export function createWorkTag(payload: {
  namespace: WorkTagNamespace;
  displayName: string;
  slug?: string;
  impliedTagId?: number | null;
  isPinned?: boolean;
  pinnedOrder?: number;
  aliases?: Array<string | { alias: string; matchMode?: WorkTagMatchMode }>;
}) {
  return requestJson<{ tag: WorkTagDefinitionSummary }>('/api/admin/work-tags', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export function updateWorkTag(
  tagId: number,
  payload: {
    namespace?: WorkTagNamespace;
    displayName?: string;
    impliedTagId?: number | null;
    isPinned?: boolean;
    pinnedOrder?: number;
    addAliases?: Array<string | { alias: string; matchMode?: WorkTagMatchMode }>;
    removeAliasIds?: number[];
  }
) {
  return requestJson<{ tag: WorkTagDefinitionSummary }>(`/api/admin/work-tags/${tagId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export function deleteWorkTag(tagId: number, force = false) {
  const qs = force ? '?force=1' : '';
  return requestJson<{ deleted: true; tagId: number }>(`/api/admin/work-tags/${tagId}${qs}`, {
    method: 'DELETE'
  });
}

export function attachWorkTags(
  workId: number,
  payload: {
    tagIds?: number[];
    createTag?: {
      namespace: WorkTagNamespace;
      displayName: string;
      isPinned?: boolean;
    };
  }
) {
  return requestJson<{
    workId: number;
    attachedTagIds: number[];
    activeTags: WorkTagChip[];
    createdTag?: WorkTagDefinitionSummary;
  }>(`/api/admin/works/${workId}/tags`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export function detachWorkTag(workId: number, tagId: number, rememberRejection = false) {
  const qs = rememberRejection ? '?rememberRejection=1' : '';
  return requestJson<{
    workId: number;
    tagId: number;
    action: 'rejected' | 'deleted' | 'noop';
    activeTags: WorkTagChip[];
  }>(`/api/admin/works/${workId}/tags/${tagId}${qs}`, {
    method: 'DELETE'
  });
}
