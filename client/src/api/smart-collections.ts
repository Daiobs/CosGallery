import { requestJson } from './http';
import type {
  SmartCollectionFilter,
  SmartCollectionPostsResponse,
  SmartCollectionPreviewResult,
  SmartCollectionSummary
} from '../types/api';

export function fetchSmartCollections() {
  return requestJson<{ items: SmartCollectionSummary[] }>('/api/admin/smart-collections');
}

export function fetchSmartCollection(slug: string) {
  return requestJson<{ collection: SmartCollectionSummary }>(
    `/api/admin/smart-collections/${encodeURIComponent(slug)}`
  );
}

export function fetchSmartCollectionPosts(slug: string, page = 1, limit = 36) {
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  return requestJson<SmartCollectionPostsResponse>(
    `/api/admin/smart-collections/${encodeURIComponent(slug)}/posts?${params.toString()}`
  );
}

export function previewSmartCollectionFilter(filter: SmartCollectionFilter) {
  return requestJson<SmartCollectionPreviewResult>('/api/admin/smart-collections/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filter })
  });
}

export function createSmartCollection(payload: {
  name: string;
  description?: string | null;
  filter: SmartCollectionFilter;
  isPinned?: boolean;
  sortOrder?: number;
}) {
  return requestJson<{ collection: SmartCollectionSummary }>('/api/admin/smart-collections', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export function updateSmartCollection(
  id: number,
  payload: {
    name?: string;
    description?: string | null;
    filter?: SmartCollectionFilter;
    isPinned?: boolean;
    sortOrder?: number;
  }
) {
  return requestJson<{ collection: SmartCollectionSummary }>(`/api/admin/smart-collections/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export function deleteSmartCollection(id: number) {
  return requestJson<{ deleted: true; id: number }>(`/api/admin/smart-collections/${id}`, {
    method: 'DELETE'
  });
}

export function reorderSmartCollections(orderedIds: number[]) {
  return requestJson<{ items: SmartCollectionSummary[] }>('/api/admin/smart-collections/reorder', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderedIds })
  });
}
