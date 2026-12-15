import type {
  ReelPlayback,
  AppLocaleSetting,
  AccentColor,
  AccentColorSetting,
  AppearanceSettings,
  AdminDiagnosticsResponse,
  AppStatus,
  AppStats,
  AuthMutationResult,
  AuthStatus,
  CollectionImagesPayload,
  CollectionMutationResult,
  CollectionsPayload,
  CreateCollectionResult,
  CreateFolderShareLinkInput,
  CreateFolderShareLinkResult,
  DeleteCollectionResult,
  FolderShareAccessState,
  FolderShareLinksPayload,
  FolderSharePasswordMutationResult,
  FolderShareUnlockResult,
  FolderStoriesPayload,
  FolderStoryFeedPayload,
  HealthResponseV1,
  HomeFeedDefaultSetting,
  UpdateCollectionResult,
  UpdateExcludedFoldersSettingResult,
  NestedFolderTitleFormatSetting,
  ReelsFeedDefaultSetting,
  SharedFolderImagesPayload,
  SharedFolderSummary,
  SharedImageDetail,
  StoriesModeSetting,
  ViewerAccessMode,
  DeleteImageResult,
  DeletePostPrecondition,
  FeedMode,
  FolderImageOrder,
  FolderImageOrderDefaultSetting,
  NestedFolderTitleFormat,
  ImageCaptionMutationResult,
  ImageDetail,
  ImageCollectionsPayload,
  LikeMutationResult,
  LikesPayload,
  ManualScanResult,
  MomentFeedPayload,
  MomentsPayload,
  PaginatedFeed,
  WorkDiscoveryFilters,
  PaginatedReels,
  FolderImagesPayload,
  PlaceDetail,
  PlaceImagesPayload,
  PlacesPrepareResult,
  PlacesRebuildResult,
  PlacesStatus,
  ReelItem,
  ReelsFeedMode,
  ReelsOrientation,
  RestoreImageResult,
  RebuildLibraryResult,
  RebuildThumbnailsResult,
  ScanProgress,
  FolderSummary,
  TrashImageResult,
  TrashImagesPayload
} from '../types/api';
import { requestJson } from './http';

export function fetchFeed(page = 1, limit = 24, mode: FeedMode = 'random', seed?: number) {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    mode
  });

  if (typeof seed === 'number') {
    params.set('seed', String(seed));
  }

  return requestJson<PaginatedFeed>(`/api/feed?${params.toString()}`);
}

export function fetchReel(mediaId: number) {
  return requestJson<ReelItem>(`/api/reels/media/${mediaId}`);
}

export function fetchReelPlayback(mediaId: number, signal?: AbortSignal, fallback = false) {
  return requestJson<ReelPlayback>(`/api/reels/media/${mediaId}/playback${fallback ? '?fallback=1' : ''}`, { signal });
}

export function fetchGalleryVideoPlayback(mediaId: number, signal?: AbortSignal, fallback = false) {
  return requestJson<ReelPlayback>(`/api/gallery/media/${mediaId}/playback${fallback ? '?fallback=1' : ''}`, { signal });
}

export function fetchReels(
  page = 1,
  limit = 6,
  mode: ReelsFeedMode = 'recommended',
  seed?: number,
  options: {
    cursor?: string;
    orientation?: ReelsOrientation;
    lastFolder?: string | null;
    recentFolders?: string[];
  } = {}
) {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    mode
  });

  if (typeof seed === 'number') {
    params.set('seed', String(seed));
  }

  if (options.cursor) params.set('cursor', options.cursor);

  if (options.orientation && options.orientation !== 'all') {
    params.set('orientation', options.orientation);
  }

  if (options.lastFolder) {
    params.set('lastFolder', options.lastFolder);
  }

  if (options.recentFolders && options.recentFolders.length > 0) {
    params.set('recentFolders', options.recentFolders.join(','));
  }

  return requestJson<PaginatedReels>(`/api/reels?${params.toString()}`);
}

export function fetchFeedSearch(
  query: string,
  page = 1,
  limit = 24,
  filters?: WorkDiscoveryFilters | null
) {
  const params = new URLSearchParams();
  const trimmedQuery = query.trim();
  if (trimmedQuery.length > 0 || !filters) {
    params.set('q', query);
  }
  params.set('page', String(page));
  params.set('limit', String(limit));

  if (filters) {
    if (filters.tags && filters.tags.length > 0) {
      params.set('tags', filters.tags.join(','));
    }
    if (filters.tagAny && filters.tagAny.length > 0) {
      params.set('tagAny', filters.tagAny.join(','));
    }
    if (filters.tagExclude && filters.tagExclude.length > 0) {
      params.set('tagExclude', filters.tagExclude.join(','));
    }
    if (filters.label && filters.label.length > 0) {
      params.set('label', filters.label.join(','));
    }
    if (filters.rating) {
      params.set('rating', filters.rating);
    }
    if (filters.hasVideo !== undefined) {
      params.set('hasVideo', filters.hasVideo ? '1' : '0');
    }
    if (filters.preference) {
      params.set('preference', filters.preference);
    }
    if (filters.sort && filters.sort !== 'newest') {
      params.set('sort', filters.sort);
    }
  }

  return requestJson<PaginatedFeed>(`/api/feed/search?${params.toString()}`);
}

export function fetchMoments() {
  return requestJson<MomentsPayload>('/api/feed/moments');
}

export function fetchMomentFeed(id: string, page = 1, limit = 24) {
  return requestJson<MomentFeedPayload>(`/api/feed/moments/${encodeURIComponent(id)}?page=${page}&limit=${limit}`);
}

export async function fetchFolders() {
  const payload = await requestJson<{ items: FolderSummary[] }>('/api/folders');
  return payload.items;
}

export function fetchFolder(slug: string) {
  return requestJson<FolderSummary>(`/api/folders/${encodeURIComponent(slug)}`);
}

export function fetchFolderImages(slug: string, page = 1, limit = 24, mediaType?: 'image' | 'video') {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit)
  });

  if (mediaType) {
    params.set('mediaType', mediaType);
  }

  return requestJson<FolderImagesPayload>(`/api/folders/${encodeURIComponent(slug)}/images?${params.toString()}`);
}

export function fetchPlaces() {
  return requestJson<{ items: PlaceDetail[] }>('/api/places');
}

export function fetchPlace(slug: string) {
  return requestJson<PlaceDetail>(`/api/places/${encodeURIComponent(slug)}`);
}

export function fetchPlaceImages(slug: string, page = 1, limit = 24, mediaType?: 'image' | 'video') {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit)
  });

  if (mediaType) {
    params.set('mediaType', mediaType);
  }

  return requestJson<PlaceImagesPayload>(`/api/places/${encodeURIComponent(slug)}/images?${params.toString()}`);
}

export function fetchFolderStories(slug: string) {
  return requestJson<FolderStoriesPayload>(`/api/folders/${encodeURIComponent(slug)}/stories`);
}

export function fetchFolderStoryFeed(slug: string, storyId: string, page = 1, limit = 24) {
  return requestJson<FolderStoryFeedPayload>(
    `/api/folders/${encodeURIComponent(slug)}/stories/${encodeURIComponent(storyId)}?page=${page}&limit=${limit}`
  );
}

export function updateFolderProfile(slug: string, name: string, description: string | null) {
  return requestJson<FolderSummary>(`/api/folders/${encodeURIComponent(slug)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, description })
  });
}

export function setFolderCover(slug: string, imageId: number) {
  return requestJson<{ ok: boolean }>(`/api/folders/${encodeURIComponent(slug)}/cover`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ imageId })
  });
}

export function fetchFolderShareLinks(slug: string) {
  return requestJson<FolderShareLinksPayload>(`/api/admin/folders/${encodeURIComponent(slug)}/share-links`);
}

export function createFolderShareLink(slug: string, input: CreateFolderShareLinkInput) {
  return requestJson<CreateFolderShareLinkResult>(`/api/admin/folders/${encodeURIComponent(slug)}/share-links`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input)
  });
}

export function revokeFolderShareLink(slug: string, linkId: number) {
  return requestJson<{ ok: boolean; link: CreateFolderShareLinkResult['link'] }>(
    `/api/admin/folders/${encodeURIComponent(slug)}/share-links/${linkId}`,
    {
      method: 'DELETE'
    }
  );
}

export function setFolderSharePassword(slug: string, password: string) {
  return requestJson<FolderSharePasswordMutationResult>(`/api/admin/folders/${encodeURIComponent(slug)}/share-password`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password })
  });
}

export function removeFolderSharePassword(slug: string) {
  return requestJson<FolderSharePasswordMutationResult>(`/api/admin/folders/${encodeURIComponent(slug)}/share-password`, {
    method: 'DELETE'
  });
}

export function fetchSharedFolderAccess(slug: string) {
  return requestJson<FolderShareAccessState>(`/api/share/folders/${encodeURIComponent(slug)}/access`);
}

export function unlockSharedFolderLink(slug: string, token: string) {
  return requestJson<FolderShareUnlockResult>(`/api/share/folders/${encodeURIComponent(slug)}/unlock-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token })
  });
}

export function unlockSharedFolderPassword(slug: string, password: string) {
  return requestJson<FolderShareUnlockResult>(`/api/share/folders/${encodeURIComponent(slug)}/unlock-password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password })
  });
}

export function fetchSharedFolder(slug: string) {
  return requestJson<SharedFolderSummary>(`/api/share/folders/${encodeURIComponent(slug)}`);
}

export function fetchSharedFolderImages(slug: string, page = 1, limit = 24, mediaType?: 'image' | 'video') {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit)
  });

  if (mediaType) {
    params.set('mediaType', mediaType);
  }

  return requestJson<SharedFolderImagesPayload>(`/api/share/folders/${encodeURIComponent(slug)}/images?${params.toString()}`);
}

function fetchSharedDetail(resource: 'posts' | 'images', id: number, mediaType?: 'image' | 'video') {
  const params = new URLSearchParams();
  if (mediaType) {
    params.set('mediaType', mediaType);
  }

  const suffix = params.size > 0 ? `?${params.toString()}` : '';
  return requestJson<SharedImageDetail>(`/api/share/${resource}/${id}${suffix}`);
}

export function fetchSharedPost(id: number, mediaType?: 'image' | 'video') {
  return fetchSharedDetail('posts', id, mediaType);
}

export function fetchSharedImage(id: number, mediaType?: 'image' | 'video') {
  return fetchSharedDetail('images', id, mediaType);
}

export function fetchPostSummary(id: number) {
  return requestJson<import('../types/api').CanonicalWorkSummary>(`/api/posts/${id}/summary`);
}

export function fetchPostMedia(id: number) {
  return requestJson<import('../types/api').PostMediaPayload>(`/api/posts/${id}/media`);
}

export function fetchImage(id: number, mediaType?: 'image' | 'video') {
  const params = new URLSearchParams();
  if (mediaType) {
    params.set('mediaType', mediaType);
  }

  const suffix = params.size > 0 ? `?${params.toString()}` : '';
  return requestJson<ImageDetail>(`/api/posts/${id}${suffix}`);
}

export async function updateImageCaption(id: number, caption: string | null) {
  const payload = await requestJson<ImageCaptionMutationResult>(`/api/posts/${id}/caption`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ caption })
  });

  return payload.image;
}

export function fetchCosGalleryWorks(
  page = 1,
  limit = 24,
  contentRating?: 'R15' | 'R18',
  query?: string
) {
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (contentRating) params.set('contentRating', contentRating);
  if (query?.trim()) params.set('q', query.trim());
  return requestJson<PaginatedFeed>(`/api/cos-gallery/works?${params.toString()}`);
}

export function fetchCosGalleryCreators(
  contentRating?: 'R15' | 'R18' | 'unclassified' | 'unlinked' | 'inactive',
  query?: string,
  page = 1,
  limit = 60,
  preference?: 'liked' | 'kept',
  label?: import('../types/api').CreatorGalleryLabel
) {
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (label) params.set('label', label);
  else if (contentRating) params.set('contentRating', contentRating);
  if (preference) params.set('preference', preference);
  if (query?.trim()) params.set('q', query.trim());
  return requestJson<import('../types/api').CosGalleryCreatorsPayload>(`/api/cos-gallery/creators?${params.toString()}`);
}

export function fetchCreatorGalleryLabels(id: number) {
  return requestJson<import('../types/api').CreatorGalleryLabelsState>(`/api/admin/archive-catalog/creators/${id}/gallery-labels`);
}

export function updateCreatorGalleryLabels(id: number, galleryLabels: import('../types/api').CreatorGalleryLabel[], expectedRevision: string) {
  return requestJson<import('../types/api').CreatorGalleryLabelsState>(`/api/admin/archive-catalog/creators/${id}/gallery-labels`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ galleryLabels, expectedRevision })
  });
}

export function fetchCanonicalCreator(id: number) {
  return requestJson<{ creator: import('../types/api').CosGalleryCreator }>(`/api/cos-gallery/creators/${id}`);
}

export function fetchCanonicalCreatorWorks(id: number, page = 1, limit = 24, mediaType?: 'image' | 'video') {
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (mediaType) params.set('mediaType', mediaType);
  return requestJson<import('../types/api').CanonicalCreatorWorksPayload>(
    `/api/cos-gallery/creators/${id}/works?${params.toString()}`
  );
}

export function fetchCanonicalCreatorWork(id: number, postId: number, mediaType?: 'image' | 'video') {
  const params = new URLSearchParams();
  if (mediaType) params.set('mediaType', mediaType);
  const suffix = params.size ? `?${params.toString()}` : '';
  return requestJson<import('../types/api').ImageDetail>(
    `/api/cos-gallery/creators/${id}/works/${postId}${suffix}`
  );
}

export function updateCreatorContentRating(id: number, contentRating: 'R15' | 'R18' | null) {
  return requestJson<{ ok: true; creator: import('../types/api').CosGalleryCreator }>(
    `/api/cos-gallery/creators/${id}/content-rating`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contentRating })
    }
  );
}

export function fetchArchiveCatalog(options: {
  page?: number;
  limit?: number;
  preference?: import('../types/api').ArchiveCatalogPreference | 'unset';
  rating?: 'R15' | 'R18' | 'unclassified';
  active?: 'active' | 'inactive' | 'all';
  hasLocal?: 'yes' | 'no';
  hasSource?: 'yes' | 'no' | 'no-unchecked' | 'no-not-found';
  state?: import('../types/api').ArchiveCatalogState;
  query?: string;
} = {}) {
  const params = new URLSearchParams({
    page: String(options.page ?? 1),
    limit: String(options.limit ?? 50)
  });
  if (options.preference) params.set('preference', options.preference);
  if (options.rating) params.set('rating', options.rating);
  if (options.active) params.set('active', options.active);
  if (options.hasLocal) params.set('hasLocal', options.hasLocal);
  if (options.hasSource) params.set('hasSource', options.hasSource);
  if (options.state) params.set('state', options.state);
  if (options.query?.trim()) params.set('q', options.query.trim());
  return requestJson<import('../types/api').ArchiveCatalogCreatorsPayload>(
    `/api/admin/archive-catalog?${params.toString()}`
  );
}

export function fetchArchiveCatalogCreator(id: number) {
  return requestJson<import('../types/api').ArchiveCatalogCreatorDetail>(
    `/api/admin/archive-catalog/creators/${id}`
  );
}

export function fetchArchiveDownloadTasks(options: {
  status?: import('../types/api').ArchiveDownloadTaskStatus;
  creatorId?: number;
  limit?: number;
} = {}) {
  const params = new URLSearchParams({ limit: String(options.limit ?? 100) });
  if (options.status) params.set('status', options.status);
  if (options.creatorId) params.set('creatorId', String(options.creatorId));
  return requestJson<import('../types/api').ArchiveDownloadTasksPayload>(
    `/api/admin/archive-catalog/download-tasks?${params.toString()}`
  );
}

export function planArchiveDownloadTasks(targetRoot: string, creatorIds?: number[]) {
  return requestJson<import('../types/api').ArchiveDownloadPlanResult>(
    '/api/admin/archive-catalog/download-tasks/plan',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetRoot, creatorIds, provider: 'baidu' })
    }
  );
}

export function fetchArchiveMetadataTasks(options: {
  status?: import('../types/api').ArchiveMetadataTaskStatus;
  limit?: number;
} = {}) {
  const params = new URLSearchParams({ limit: String(options.limit ?? 100) });
  if (options.status) params.set('status', options.status);
  return requestJson<import('../types/api').ArchiveMetadataTasksPayload>(
    `/api/admin/archive-catalog/metadata-tasks?${params.toString()}`
  );
}

export function planArchiveMetadataTasks(retryNotFound = false) {
  return requestJson<import('../types/api').ArchiveMetadataPlanResult>(
    '/api/admin/archive-catalog/metadata-tasks/plan',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ retryNotFound })
    }
  );
}

export function fetchArchiveBridgeStatus() {
  return requestJson<{ configured: boolean }>('/api/admin/archive-catalog/bridge-token');
}

export function rotateArchiveBridgeToken() {
  return requestJson<{ token: string }>('/api/admin/archive-catalog/bridge-token', {
    method: 'POST'
  });
}

export function fetchLocalIngestSettings() {
  return requestJson<import('../types/api').LocalIngestSettings>('/api/admin/local-ingest/settings');
}

export function saveLocalIngestSettings(settings: import('../types/api').LocalIngestSettingsInput) {
  return requestJson<import('../types/api').LocalIngestSettings>('/api/admin/local-ingest/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(settings)
  });
}

export function saveLocalIngestAllowlist(allowlist: string[]) {
  return requestJson<import('../types/api').LocalIngestSettings>('/api/admin/local-ingest/allowlist', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ allowlist })
  });
}

export function validateLocalIngestSettings(settings?: import('../types/api').LocalIngestSettingsInput) {
  return requestJson<import('../types/api').LocalIngestSettingsValidation>('/api/admin/local-ingest/settings/validate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(settings ?? {})
  });
}

export function smokeTestLocalIngestRecycleBin() {
  return requestJson<{ targetPath: string; recycled: boolean }>('/api/admin/local-ingest/recycle-bin-smoke-test', {
    method: 'POST'
  });
}

export function fetchLocalIngestJobs(options: {
  creatorId?: number;
  status?: import('../types/api').LocalIngestJobFilter;
  page?: number;
  limit?: number;
} = {}) {
  const params = new URLSearchParams({
    page: String(options.page ?? 1),
    limit: String(options.limit ?? 50)
  });
  if (options.creatorId) params.set('creatorId', String(options.creatorId));
  if (options.status) params.set('status', options.status);
  return requestJson<import('../types/api').LocalIngestJobsDashboard>(`/api/admin/local-ingest/jobs?${params.toString()}`);
}

export function fetchLocalIngestOperation() {
  return requestJson<import('../types/api').LocalIngestOperation>('/api/admin/local-ingest/operation');
}

export function fetchLocalIngestInboxCreators() {
  return requestJson<import('../types/api').LocalIngestInboxCreatorsResult>('/api/admin/local-ingest/inbox-creators');
}

export function scanLocalIngestInbox() {
  return requestJson<import('../types/api').LocalIngestDiscoveryResult>('/api/admin/local-ingest/scan', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({})
  });
}

export function runLocalIngestJob(id: number) {
  return requestJson<import('../types/api').LocalIngestJob>(`/api/admin/local-ingest/jobs/${id}/run`, { method: 'POST' });
}

export function runLocalIngestBatch(options: { jobIds?: number[]; creatorIds?: number[] } = {}) {
  return requestJson<import('../types/api').LocalIngestBatchResult>('/api/admin/local-ingest/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(options)
  });
}

export function retryLocalIngestCleanup(id: number) {
  return requestJson<import('../types/api').LocalIngestJob>(`/api/admin/local-ingest/jobs/${id}/retry-cleanup`, { method: 'POST' });
}

export async function updatePostContentRating(id: number, contentRating: 'R15' | 'R18') {
  return requestJson<import('../types/api').PostContentRatingMutationResult>(`/api/posts/${id}/content-rating`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contentRating })
  });
}

export function fetchLikes() {
  return requestJson<LikesPayload>('/api/likes');
}

export function fetchCollections() {
  return requestJson<CollectionsPayload>('/api/collections');
}

export function createCollection(name: string) {
  return requestJson<CreateCollectionResult>('/api/collections', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name })
  });
}

export function updateCollection(slug: string, name: string) {
  return requestJson<UpdateCollectionResult>(`/api/collections/${encodeURIComponent(slug)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name })
  });
}

export function deleteCollection(slug: string) {
  return requestJson<DeleteCollectionResult>(`/api/collections/${encodeURIComponent(slug)}`, {
    method: 'DELETE'
  });
}

export function fetchCollectionImages(slug: string, page = 1, limit = 24) {
  return requestJson<CollectionImagesPayload>(`/api/collections/${encodeURIComponent(slug)}/images?page=${page}&limit=${limit}`);
}

export function fetchImageCollections(id: number) {
  return requestJson<ImageCollectionsPayload>(`/api/posts/${id}/collections`);
}

export function fetchTrashImages(page = 1, limit = 24) {
  return requestJson<TrashImagesPayload>(`/api/trash/images?page=${page}&limit=${limit}`);
}

export function likeImage(id: number) {
  return requestJson<LikeMutationResult>(`/api/posts/${id}/like`, {
    method: 'POST'
  });
}

export function unlikeImage(id: number) {
  return requestJson<LikeMutationResult>(`/api/posts/${id}/like`, {
    method: 'DELETE'
  });
}

export function saveImage(id: number) {
  return requestJson<CollectionMutationResult>(`/api/posts/${id}/save`, {
    method: 'POST'
  });
}

export function unsaveImage(id: number) {
  return requestJson<CollectionMutationResult>(`/api/posts/${id}/save`, {
    method: 'DELETE'
  });
}

export function addImageToCollection(slug: string, id: number) {
  return requestJson<CollectionMutationResult>(`/api/collections/${encodeURIComponent(slug)}/posts/${id}`, {
    method: 'POST'
  });
}

export function removeImageFromCollection(slug: string, id: number) {
  return requestJson<CollectionMutationResult>(`/api/collections/${encodeURIComponent(slug)}/posts/${id}`, {
    method: 'DELETE'
  });
}

export function trashImage(id: number) {
  return requestJson<TrashImageResult>(`/api/posts/${id}/trash`, {
    method: 'POST'
  });
}

export function restoreImage(id: number) {
  return requestJson<RestoreImageResult>(`/api/posts/${id}/restore`, {
    method: 'POST'
  });
}

export function deleteImage(id: number, precondition?: DeletePostPrecondition) {
  const params = new URLSearchParams();
  if (precondition?.expectTrashed) {
    params.set('expectTrashed', '1');
  }
  if (typeof precondition?.expectedTrashedAt === 'string' && precondition.expectedTrashedAt.trim().length > 0) {
    params.set('expectedTrashedAt', precondition.expectedTrashedAt.trim());
  }
  if (
    typeof precondition?.expectedMemberFingerprint === 'string' &&
    precondition.expectedMemberFingerprint.trim().length > 0
  ) {
    params.set('expectedMemberFingerprint', precondition.expectedMemberFingerprint.trim());
  }
  const query = params.toString();
  const url = query ? `/api/posts/${id}?${query}` : `/api/posts/${id}`;
  return requestJson<DeleteImageResult>(url, {
    method: 'DELETE'
  });
}

export function fetchHealth() {
  return requestJson<HealthResponseV1>('/api/health');
}

export function fetchStats() {
  return requestJson<AppStatus>('/api/status');
}

export function fetchAdminStats() {
  return requestJson<AppStats>('/api/admin/stats');
}

export function fetchAdminDiagnostics() {
  return requestJson<AdminDiagnosticsResponse>('/api/admin/diagnostics');
}

export function fetchScanProgress() {
  return requestJson<ScanProgress>('/api/scan-progress');
}

export function fetchAdminScanProgress() {
  return requestJson<ScanProgress>('/api/admin/scan-progress');
}

export function acknowledgeScanIssues(
  results: readonly Pick<import('../types/api').ScanRunSummary, 'id' | 'started_at' | 'finished_at'>[]
) {
  return requestJson<{ ok: boolean; recentIssues?: import('../types/api').ScanRunSummary[] }>(
    '/api/admin/scan-issues/acknowledge',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        results: results.map(({ id, started_at, finished_at }) => ({ id, started_at, finished_at }))
      })
    }
  );
}

export function fetchAuthStatus() {
  return requestJson<AuthStatus>('/api/auth/status');
}

export function loginWithPassword(password: string) {
  return requestJson<AuthMutationResult>('/api/auth/login', {
    body: JSON.stringify({ password }),
    headers: {
      'content-type': 'application/json'
    },
    method: 'POST'
  });
}

export function unlockAdmin(password: string) {
  return requestJson<AuthMutationResult>('/api/auth/unlock-admin', {
    body: JSON.stringify({ password }),
    headers: {
      'content-type': 'application/json'
    },
    method: 'POST'
  });
}

export function logout() {
  return requestJson<AuthMutationResult>('/api/auth/logout', {
    method: 'POST'
  });
}

export function enablePasswordProtection(password: string) {
  return requestJson<AuthMutationResult>('/api/auth/password', {
    body: JSON.stringify({ password }),
    headers: {
      'content-type': 'application/json'
    },
    method: 'PUT'
  });
}

export function changePasswordProtection(currentPassword: string, password: string) {
  return requestJson<AuthMutationResult>('/api/auth/password', {
    body: JSON.stringify({ currentPassword, password }),
    headers: {
      'content-type': 'application/json'
    },
    method: 'PUT'
  });
}

export function disablePasswordProtection(currentPassword: string) {
  return requestJson<AuthMutationResult>('/api/auth/password', {
    body: JSON.stringify({ currentPassword }),
    headers: {
      'content-type': 'application/json'
    },
    method: 'DELETE'
  });
}

export function updateViewerAccess(mode: ViewerAccessMode, viewerPassword?: string) {
  return requestJson<AuthMutationResult>('/api/auth/viewer-access', {
    body: JSON.stringify({
      mode,
      viewerPassword
    }),
    headers: {
      'content-type': 'application/json'
    },
    method: 'PUT'
  });
}

export interface ManualScanOptions {
  confirmMissingDigest?: string;
  repairDerivatives?: boolean;
}

export function controlScanOperation(id: string, action: import('../types/api').ScanControl) {
  return requestJson<{ ok: boolean; operation: import('../types/api').ScanOperationStatus }>(
    `/api/admin/scan-operations/${encodeURIComponent(id)}/${action}`,
    { method: 'POST' }
  );
}

export function triggerManualScan(options?: ManualScanOptions) {
  const payload: ManualScanOptions = {};
  const confirmMissingDigest = options?.confirmMissingDigest?.trim();
  if (confirmMissingDigest) {
    payload.confirmMissingDigest = confirmMissingDigest;
  }
  if (options?.repairDerivatives !== undefined) {
    payload.repairDerivatives = options.repairDerivatives;
  }
  if (Object.keys(payload).length > 0) {
    return requestJson<ManualScanResult>('/api/admin/rescan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    });
  }
  return requestJson<ManualScanResult>('/api/admin/rescan', {
    method: 'POST'
  });
}

export function triggerLibraryRebuild() {
  return requestJson<RebuildLibraryResult>('/api/admin/rebuild-index', {
    method: 'POST'
  });
}

export function triggerThumbnailRebuild() {
  return requestJson<RebuildThumbnailsResult>('/api/admin/rebuild-thumbnails', {
    method: 'POST'
  });
}

export function fetchPlacesStatus() {
  return requestJson<PlacesStatus>('/api/admin/places/status');
}

export function preparePlacesGeodata() {
  return requestJson<PlacesPrepareResult>('/api/admin/places/geodata/prepare', {
    method: 'POST'
  });
}

export function rebuildPlaces() {
  return requestJson<PlacesRebuildResult>('/api/admin/places/rebuild', {
    method: 'POST'
  });
}

export function updateHomeFeedDefault(defaultMode: FeedMode) {
  return requestJson<HomeFeedDefaultSetting>('/api/admin/settings/home-feed-default', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ defaultMode })
  });
}

export function updateAppLocale(defaultLocale: AppLocaleSetting['defaultLocale']) {
  return requestJson<AppLocaleSetting>('/api/admin/settings/app-locale', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ defaultLocale })
  });
}

export function updateAccentColor(accentColor: AccentColor) {
  return requestJson<AccentColorSetting>('/api/admin/settings/accent-color', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accentColor })
  });
}

export function fetchAppearance(init?: RequestInit) {
  return requestJson<AppearanceSettings>('/api/appearance', init);
}

export function updateAppearance(appearance: AppearanceSettings) {
  return requestJson<AppearanceSettings>('/api/admin/settings/appearance', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(appearance)
  });
}

export function updateReelsFeedDefault(defaultMode: ReelsFeedMode) {
  return requestJson<ReelsFeedDefaultSetting>('/api/admin/settings/reels-feed-default', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ defaultMode })
  });
}

export function updateFolderImageOrderDefault(defaultOrder: FolderImageOrder) {
  return requestJson<FolderImageOrderDefaultSetting>('/api/admin/settings/folder-image-order-default', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ defaultOrder })
  });
}

export function updateNestedFolderTitleFormat(titleFormat: NestedFolderTitleFormat) {
  return requestJson<NestedFolderTitleFormatSetting>('/api/admin/settings/nested-folder-title-format', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ titleFormat })
  });
}

export function updateStoriesMode(treatStoriesAsFolders: boolean) {
  return requestJson<StoriesModeSetting>('/api/admin/settings/stories-mode', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ treatStoriesAsFolders })
  });
}

export function updateExcludedFolders(rules: string[]) {
  return requestJson<UpdateExcludedFoldersSettingResult>('/api/admin/settings/excluded-folders', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ rules })
  });
}

export function updateCarouselsMode(treatCarouselsAsFolders: boolean) {
  return requestJson<AppStats>('/api/admin/settings/carousels-as-folders', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ treatCarouselsAsFolders })
  });
}

export function updateCarouselsMigrationDecision(decision: 'restore' | 'carousels') {
  return requestJson<AppStats>('/api/admin/settings/carousels-migration-decision', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision })
  });
}
