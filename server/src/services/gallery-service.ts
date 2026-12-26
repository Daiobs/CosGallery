import { ManagedCreatorService } from './managed-creator-service.js';
import { CreatorGalleryLabelService } from './creator-gallery-label-service.js';
import type { GalleryLabel } from '../types/gallery-labels.js';
import { parseAccentColor, type AccentColor } from '../types/accent-color.js';
import { assertLegacyPostRemovalAllowed, assertLegacyPostRestoreAllowed } from './media-trash-service.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';

import {
  APP_ACCENT_COLOR_SETTING_KEY,
  APP_DEFAULT_LOCALE_SETTING_KEY,
  CAROUSELS_APPLIED_MODE_SETTING_KEY,
  CAROUSELS_MIGRATION_DECISION_SETTING_KEY,
  EXCLUDED_FOLDERS_SETTING_KEY,
  FOLDER_IMAGE_DEFAULT_ORDER_SETTING_KEY,
  HOME_FEED_DEFAULT_MODE_SETTING_KEY,
  LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY,
  LIBRARY_REBUILD_REQUIRED_SETTING_KEY,
  NESTED_FOLDER_TITLE_FORMAT_SETTING_KEY,
  PREVIOUS_GALLERY_ROOT_SETTING_KEY,
  REELS_FEED_DEFAULT_MODE_SETTING_KEY,
  STORIES_MIGRATION_DECISION_SETTING_KEY,
  TREAT_CAROUSELS_AS_FOLDERS_SETTING_KEY,
  TREAT_STORIES_AS_FOLDERS_SETTING_KEY
} from '../constants/app-setting-keys.js';
import { derivativeVersion as buildDerivativeVersion, imageDerivativeVersion } from '../utils/derivative-version.js';
import { isPublishedDerivativeFile } from '../utils/derivative-spec.js';
import { appConfig } from '../config/env.js';
import { databaseManager, runInWriteTransaction } from '../db/database.js';
import { tableExists, tableHasColumn } from '../db/schema-compat.js';
import { requireCurrentTarget, targetChanged, type LegacyPostTarget } from '../db/legacy-post-removal.js';
import { PRIMARY_VOLUME_ID } from '../db/storage-volume-bootstrap.js';
import { getGalleryStatistics } from '../db/gallery-statistics-repository.js';
import { getCachedGalleryStatistics, invalidateGalleryStatisticsCache } from './gallery-statistics-cache.js';
import { createReelQueuePager, ReelQueueExpiredError } from './reel-queue.js';
import {
  appSettingsRepository,
  canonicalCreatorGalleryRepository,
  collectionConstants,
  collectionRepository,
  folderRepository,
  imageRepository,
  likeRepository,
  placeRepository,
  postRepository,
  scanRunRepository
} from '../db/repositories.js';
import { parseTreatCarouselsAsFoldersSetting, serializeTreatCarouselsAsFoldersSetting } from '../utils/carousels-utils.js';
import type {
  CanonicalWorkSummary,
  CollectionMembershipRecord,
  CollectionSummaryRecord,
  FeedImage,
  FeedPost,
  FolderImageOrder,
  NestedFolderTitleFormat,
  FolderRecord,
  FolderSummaryRecord,
  ImageDetail,
  ImageRecord,
  MediaType,
  PlaceKind,
  PlaybackStrategy,
  PostMediaItem,
  PostRecord,
  ReelCandidate,
  ReelItem,
  SharedFeedItem,
  SharedFolderSummary,
  SharedImageDetail,
  TrashImage
} from '../types/models.js';
import {
  getEffectiveExcludedFolderRules,
  parseExcludedFolderRulesFromSetting,
  serializeExcludedFolderRulesForSetting
} from '../utils/excluded-folder-rules.js';
import { normalizeCreatorIdentity } from '../utils/creator-identity.js';
import { deserializeImageExifData } from '../utils/exif-utils.js';
import { buildMonthDayKey, countFeedBursts, diversifyFeedCandidates, groupFeedBursts, listMonthDayKeysAroundDate } from '../utils/feed-utils.js';
import { shouldPreferMomentRail, type FeedRailKind } from '../utils/feed-rail-utils.js';
import { parseNestedFolderTitleFormatSetting, serializeNestedFolderTitleFormatSetting } from '../utils/folder-title-format.js';
import { isSupportedMediaFile } from '../utils/image-utils.js';
import { getLeafPathName, getParentRelativePath, getPathBreadcrumb, isHiddenPath } from '../utils/path-utils.js';
import {
  buildReelQueue,
  LANDSCAPE_REEL_ASPECT_RATIO,
  shuffleReelCandidates,
  type ReelAffinitySignals,
  type ReelsOrientation
} from '../utils/reels-utils.js';
import { parseTreatStoriesAsFoldersSetting, serializeTreatStoriesAsFoldersSetting } from '../utils/stories-utils.js';
import { scannerService } from './scanner-service.js';
import { storageService } from './storage-service.js';
import { geodataService, placeResolutionService } from './place-service.js';
import { permanentDeletionService } from './permanent-deletion-service.js';
import { maintenanceOperationLock } from './maintenance-operation-lock.js';
import { runWithAdmissionBarrier } from './local-admission-lock.js';
import { volumeRegistryService, type VolumeRuntimeInfo } from './volume-registry-service.js';
import {
  assertVolumeWritable,
  assertVolumeWritableForCommitSync,
  buildVolumeAvailabilityError,
  VolumeAvailabilityError,
  volumeResolver
} from './volume-resolver.js';
import { getCachedCrossVolumeStatusCounts, invalidateCrossVolumeStatusCache } from './cross-volume-conflict-service.js';
import { workTagService, type WorkDiscoveryFilterInput } from './work-tag-service.js';

type FeedMode = 'recent' | 'rediscover' | 'random';
type ReelsFeedMode = 'recommended' | 'recent' | 'random';
const readReelPage = createReelQueuePager();
type SupportedLocale = 'en' | 'es' | 'zh';

interface FeedCapsuleDefinition {
  id: string;
  title: string;
  subtitle: string;
  dateContext: string;
  momentDate?: MomentDateMetadata;
  minimumImageCount: number;
  count: () => number;
  // Candidate rows only; hydrate complete media after the final cover/page selection.
  list: (page: number, limit: number) => FeedPost[];
}

interface CalendarDateParts {
  year: number;
  month: number;
  day: number;
}

type MomentDateMetadata =
  | {
      type: 'on-this-day';
      date: CalendarDateParts;
    }
  | {
      type: 'this-week-previous-years';
      startDate: CalendarDateParts;
      endDate: CalendarDateParts;
    }
  | {
      type: 'from-last-year';
      referenceDate: CalendarDateParts;
      startDate: CalendarDateParts;
      endDate: CalendarDateParts;
    };

interface FeedRailDefinition {
  kind: FeedRailKind;
  title: string;
  description: string;
  singularLabel: string;
  capsules: FeedCapsuleDefinition[];
}

interface StoryRailCapsule {
  id: string;
  title: string;
  subtitle: string;
  dateContext: string;
  imageCount: number;
  coverImage: FeedImage;
  presentation: 'avatar' | 'highlight';
  latestActivityTimestamp: number;
}

interface StoryRailPayload {
  railKind: 'stories';
  railTitle: string;
  railDescription: string;
  railSingularLabel: string;
  hasAvatarStory: boolean;
  avatarStoryId: string | null;
  items: StoryRailCapsule[];
  highlights: StoryRailCapsule[];
}

const REDISCOVER_MIN_AGE_MS = 1000 * 60 * 60 * 24 * 180;
const DIVERSIFIED_FETCH_BATCH_SIZE = 72;
const MAX_DIVERSIFIED_CANDIDATES = 2400;
const THIS_WEEK_RADIUS_DAYS = 7;
const LAST_YEAR_RADIUS_DAYS = 45;
const HIGHLIGHT_BATCH_CANDIDATE_LIMIT = 180;
const HIGHLIGHT_BATCH_COUNT = 3;
const HIGHLIGHT_CAPSULE_MAX_ITEMS = 30;
// Keep the rail visually distinct from the first home-feed screen when enough alternatives exist.
const HIGHLIGHT_FEED_OVERLAP_WINDOW = 18;
const RAIL_COVER_CANDIDATE_LIMIT = 12;
const FALLBACK_AVATAR_STORY_LIMIT = 10;
const FALLBACK_AVATAR_STORY_ID = '__story-avatar-fallback__';
const SUPPORTED_LOCALES = ['en', 'es', 'zh'] as const;

interface PlaceRowFields {
  placeId?: number | null;
  placeSlug?: string | null;
  placeName?: string | null;
  placeKind?: PlaceKind | null;
  placeIsApproximate?: number | null;
}

type IndexedFeedImage = FeedImage & PlaceRowFields & {
  playbackStrategy?: PlaybackStrategy | null;
  mediaCount?: number;
  imageCount?: number;
  videoCount?: number;
  hasVideo?: boolean;
  matchedMediaId?: number;
  matchedMediaIndex?: number;
};
type SearchFeedImage = FeedImage & {
  mediaCount: number;
  imageCount: number;
  videoCount: number;
  hasVideo: boolean;
  matchedMediaId?: number;
  matchedMediaIndex?: number;
};
type IndexedImageDetail = ImageDetail & PlaceRowFields & { playbackStrategy?: PlaybackStrategy | null; exifJson?: string | null };
type IndexedTrashImage = TrashImage & PlaceRowFields & { playbackStrategy?: PlaybackStrategy | null };
type ScanSummaryRecord = ReturnType<typeof scanRunRepository.latestCompleted>;

function toViewerSafeScanSummary(scan: ScanSummaryRecord | null) {
  if (!scan) {
    return null;
  }

  return {
    ...scan,
    error_text: null,
    warning_text: null
  };
}

function buildViewerSafeStorageReason(libraryAvailable: boolean): string | null {
  return libraryAvailable ? null : 'Configured library storage is unavailable.';
}

function parseFeedMode(value: string | null): FeedMode {
  return value === 'recent' || value === 'rediscover' || value === 'random' ? value : 'random';
}

function getDefaultHomeFeedMode(): FeedMode {
  const storedMode = appSettingsRepository.get(HOME_FEED_DEFAULT_MODE_SETTING_KEY);
  return storedMode === null && appConfig.cosGalleryMode ? 'recent' : parseFeedMode(storedMode);
}

function parseSupportedLocale(value: string | null): SupportedLocale | null {
  if (!value) {
    return null;
  }

  return (SUPPORTED_LOCALES as readonly string[]).includes(value) ? (value as SupportedLocale) : null;
}

function getDefaultLocale(): SupportedLocale | null {
  return parseSupportedLocale(appSettingsRepository.get(APP_DEFAULT_LOCALE_SETTING_KEY));
}

function parseReelsFeedMode(value: string | null): ReelsFeedMode {
  return value === 'recommended' || value === 'recent' || value === 'random' ? value : 'random';
}

function getDefaultReelsFeedMode(): ReelsFeedMode {
  return parseReelsFeedMode(appSettingsRepository.get(REELS_FEED_DEFAULT_MODE_SETTING_KEY));
}

function parseFolderImageOrder(value: string | null): FolderImageOrder {
  return value === 'oldest' ? 'oldest' : 'newest';
}

function getDefaultFolderImageOrder(): FolderImageOrder {
  return parseFolderImageOrder(appSettingsRepository.get(FOLDER_IMAGE_DEFAULT_ORDER_SETTING_KEY));
}

function getNestedFolderTitleFormat(): NestedFolderTitleFormat {
  return parseNestedFolderTitleFormatSetting(appSettingsRepository.get(NESTED_FOLDER_TITLE_FORMAT_SETTING_KEY));
}

function getTreatStoriesAsFolders(): boolean {
  return parseTreatStoriesAsFoldersSetting(appSettingsRepository.get(TREAT_STORIES_AS_FOLDERS_SETTING_KEY));
}

function getTreatCarouselsAsFolders(): boolean {
  return parseTreatCarouselsAsFoldersSetting(appSettingsRepository.get(TREAT_CAROUSELS_AS_FOLDERS_SETTING_KEY));
}

function getCustomExcludedFolders(): string[] {
  return parseExcludedFolderRulesFromSetting(appSettingsRepository.get(EXCLUDED_FOLDERS_SETTING_KEY));
}

function getExcludedFolderSettings() {
  const envExcludedFolders = [...appConfig.galleryExcludedFolders];
  const customExcludedFolders = getCustomExcludedFolders();

  return {
    envExcludedFolders,
    customExcludedFolders,
    effectiveExcludedFolders: getEffectiveExcludedFolderRules({
      envRules: envExcludedFolders,
      customRules: customExcludedFolders
    })
  };
}

function getStoriesMigrationStatus() {
  return {
    hasLegacyStoriesCandidates: folderRepository.hasLegacyStoriesCandidates(),
    decisionPending: appSettingsRepository.get(STORIES_MIGRATION_DECISION_SETTING_KEY) === null
  };
}

function getCarouselsMigrationStatus() {
  const decision = appSettingsRepository.get(CAROUSELS_MIGRATION_DECISION_SETTING_KEY);
  const selectedMode = serializeTreatCarouselsAsFoldersSetting(getTreatCarouselsAsFolders());
  const appliedMode = appSettingsRepository.get(CAROUSELS_APPLIED_MODE_SETTING_KEY);

  return {
    hasLegacyCarouselsCandidates: folderRepository.hasLegacyCarouselsCandidates(),
    decisionPending: decision === null,
    reconciliationPending: decision !== null && appliedMode !== selectedMode
  };
}

function mediaVersion(image: { derivativeSourceVersion?: string; mediaType: string }, kind: 'thumbnail' | 'preview'): string | null {
  return image.derivativeSourceVersion ? buildDerivativeVersion(image.derivativeSourceVersion, kind, image.mediaType) : null;
}

function toPublicMediaUrl(basePath: '/thumbnails' | '/previews', relativePath: string, version?: string | null): string {
  const encodedSegments = relativePath.split('/').map(encodeURIComponent).join('/');
  if (!version) {
    return `${basePath}/${encodedSegments}`;
  }

  return `${basePath}/${encodedSegments}?v=${encodeURIComponent(version)}`;
}

function buildOriginalUrl(id: number): string {
  return `/api/originals/${id}`;
}

function appendVersion(url: string, version?: string | null): string {
  if (!version) {
    return url;
  }

  return `${url}?v=${encodeURIComponent(version)}`;
}

function buildShareThumbnailUrl(id: number, version?: string | null): string {
  return appendVersion(`/api/share/images/${id}/thumbnail`, version);
}

function buildSharePreviewUrl(id: number, version?: string | null): string {
  return appendVersion(`/api/share/images/${id}/preview`, version);
}

function buildPreviewUrl(
  image: {
    id: number;
    mediaType: MediaType;
    previewUrl: string;
  },
  useOriginalForImages = false,
  version?: string | null
): string {
  if (useOriginalForImages && image.mediaType === 'image') {
    return buildOriginalUrl(image.id);
  }

  return toPublicMediaUrl('/previews', image.previewUrl, version);
}

function mapPlaceSummaryFromRow(image: PlaceRowFields) {
  if (!image.placeId || !image.placeSlug || !image.placeName || !image.placeKind) {
    return null;
  }

  return {
    id: image.placeId,
    slug: image.placeSlug,
    name: image.placeName,
    kind: image.placeKind,
    isApproximate: image.placeIsApproximate === 1
  };
}

function resolveOriginalMediaFile(id: number): { path: string; filename: string } | null {
  if (!storageService.getState().libraryAvailable || scannerService.isLibraryRebuildRequired()) {
    return null;
  }

  const detail = imageRepository.getById(id);
  if (!detail || detail.is_deleted || detail.is_trashed) {
    return null;
  }

  let resolvedPath: string;
  try {
    resolvedPath = volumeResolver.assertOnlineLocalPathForImage(detail).absolutePath;
  } catch (error) {
    if (error instanceof VolumeAvailabilityError) {
      throw error;
    }
    return null;
  }

  if (!resolvedPath || !fs.existsSync(resolvedPath)) {
    return null;
  }

  return {
    path: resolvedPath,
    filename: detail.filename
  };
}

const ADMIN_FS_STATS_CACHE_TTL_MS = 30_000;
const ADMIN_FS_STATS_CACHE_MAX_ENTRIES = 16;

interface AdminFsStatsCounts {
  thumbnailCount: number;
  previewCount: number;
  ignoredRootMediaCount: number;
}

interface AdminFsStatsSnapshot extends AdminFsStatsCounts {
  updatedAt: number;
}

interface AdminFsStatsCacheEntry {
  snapshot: AdminFsStatsSnapshot | null;
  inFlight: Promise<AdminFsStatsSnapshot> | null;
  generation: number;
}

interface RootMediaCacheEntry {
  count: number | null;
  updatedAt: number;
  inFlight: Promise<number> | null;
  generation: number;
}

const ZERO_ADMIN_FS_STATS: AdminFsStatsCounts = {
  thumbnailCount: 0,
  previewCount: 0,
  ignoredRootMediaCount: 0
};

const adminFsStatsCache = new Map<string, AdminFsStatsCacheEntry>();
const rootMediaCountCache = new Map<string, RootMediaCacheEntry>();

function buildAdminFsStatsCacheKey(
  thumbnailsDir: string,
  previewsDir: string,
  galleryRoot: string
): string {
  return `${path.resolve(thumbnailsDir)}\0${path.resolve(previewsDir)}\0${path.resolve(galleryRoot)}`;
}

function pruneIdleCacheEntries<T extends { inFlight: Promise<unknown> | null }>(cache: Map<string, T>): void {
  if (cache.size < ADMIN_FS_STATS_CACHE_MAX_ENTRIES) {
    return;
  }
  for (const [candidateKey, candidateEntry] of cache) {
    if (!candidateEntry.inFlight) {
      cache.delete(candidateKey);
      if (cache.size < ADMIN_FS_STATS_CACHE_MAX_ENTRIES) {
        break;
      }
    }
  }
}

function getOrCreateAdminFsStatsCacheEntry(key: string): AdminFsStatsCacheEntry {
  let entry = adminFsStatsCache.get(key);
  if (!entry) {
    pruneIdleCacheEntries(adminFsStatsCache);
    entry = { snapshot: null, inFlight: null, generation: 0 };
    adminFsStatsCache.set(key, entry);
  }
  return entry;
}

function getOrCreateRootMediaCacheEntry(galleryRoot: string): { key: string; entry: RootMediaCacheEntry } {
  const key = path.resolve(galleryRoot);
  let entry = rootMediaCountCache.get(key);
  if (!entry) {
    pruneIdleCacheEntries(rootMediaCountCache);
    entry = { count: null, updatedAt: 0, inFlight: null, generation: 0 };
    rootMediaCountCache.set(key, entry);
  }
  return { key, entry };
}

async function countDerivativeFilesOnDiskAsync(rootPath: string, kind: 'thumbnail' | 'preview'): Promise<number> {
  const stack: string[] = [rootPath];
  let count = 0;

  while (stack.length > 0) {
    const currentPath = stack.pop()!;
    let entries: fs.Dirent[];

    try {
      entries = await fsPromises.readdir(currentPath, { withFileTypes: true });
    } catch (error) {
      const filesystemError = error as NodeJS.ErrnoException;
      if (filesystemError.code === 'ENOENT') {
        continue;
      }

      throw error;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        stack.push(path.join(currentPath, entry.name));
        continue;
      }

      if (entry.isFile() && isPublishedDerivativeFile(entry.name, kind)) {
        count += 1;
      }
    }
  }

  return count;
}

async function countSupportedRootMediaFilesAsync(galleryRoot: string): Promise<number> {
  try {
    const entries = await fsPromises.readdir(galleryRoot, { withFileTypes: true });
    let count = 0;

    for (const entry of entries) {
      if (isHiddenPath(entry.name)) {
        continue;
      }

      if (!entry.isFile() && !entry.isSymbolicLink()) {
        continue;
      }

      if (isSupportedMediaFile(entry.name)) {
        count += 1;
      }
    }

    return count;
  } catch {
    return 0;
  }
}

function startRootMediaCountRefresh(galleryRoot: string, forceNew = false): Promise<number> {
  const { key, entry } = getOrCreateRootMediaCacheEntry(galleryRoot);
  if (!forceNew && entry.inFlight) {
    return entry.inFlight;
  }

  if (forceNew) {
    entry.generation += 1;
  }
  const runGeneration = entry.generation;

  const refreshPromise = countSupportedRootMediaFilesAsync(galleryRoot).then((count) => {
    if (rootMediaCountCache.get(key) === entry && entry.generation === runGeneration) {
      entry.count = count;
      entry.updatedAt = Date.now();
    }
    return count;
  });

  entry.inFlight = refreshPromise;
  void refreshPromise.then(
    () => {
      if (entry.inFlight === refreshPromise) {
        entry.inFlight = null;
      }
    },
    () => {
      if (entry.inFlight === refreshPromise) {
        entry.inFlight = null;
      }
    }
  );

  return refreshPromise;
}

function readIgnoredRootMediaCountSync(galleryRoot: string): number {
  const { entry } = getOrCreateRootMediaCacheEntry(galleryRoot);
  if (entry.count === null) {
    void startRootMediaCountRefresh(galleryRoot, false).catch(() => {});
    return 0;
  }

  if (Date.now() - entry.updatedAt >= ADMIN_FS_STATS_CACHE_TTL_MS) {
    void startRootMediaCountRefresh(galleryRoot, false).catch(() => {});
  }

  return entry.count;
}

function startAdminFsStatsRefresh(
  key: string,
  entry: AdminFsStatsCacheEntry,
  thumbnailsDir: string,
  previewsDir: string,
  galleryRoot: string,
  forceNew = false
): Promise<AdminFsStatsSnapshot> {
  if (!forceNew && entry.inFlight) {
    return entry.inFlight;
  }

  if (forceNew) {
    entry.generation += 1;
  }
  const runGeneration = entry.generation;

  const refreshPromise = (async (): Promise<AdminFsStatsSnapshot> => {
    const [thumbnailCount, previewCount, ignoredRootMediaCount] = await Promise.all([
      countDerivativeFilesOnDiskAsync(thumbnailsDir, 'thumbnail'),
      countDerivativeFilesOnDiskAsync(previewsDir, 'preview'),
      startRootMediaCountRefresh(galleryRoot, forceNew)
    ]);

    const snapshot: AdminFsStatsSnapshot = {
      thumbnailCount,
      previewCount,
      ignoredRootMediaCount,
      updatedAt: Date.now()
    };

    if (adminFsStatsCache.get(key) === entry && entry.generation === runGeneration) {
      entry.snapshot = snapshot;
    }

    return snapshot;
  })();

  entry.inFlight = refreshPromise;
  void refreshPromise.then(
    () => {
      if (entry.inFlight === refreshPromise) {
        entry.inFlight = null;
      }
    },
    () => {
      if (entry.inFlight === refreshPromise) {
        entry.inFlight = null;
      }
    }
  );

  return refreshPromise;
}

async function resolveAdminFsStatsAsync(
  thumbnailsDir: string,
  previewsDir: string,
  galleryRoot: string,
  options: { forceRefresh?: boolean } = {}
): Promise<AdminFsStatsCounts> {
  const key = buildAdminFsStatsCacheKey(thumbnailsDir, previewsDir, galleryRoot);
  const entry = getOrCreateAdminFsStatsCacheEntry(key);

  if (options.forceRefresh) {
    return startAdminFsStatsRefresh(key, entry, thumbnailsDir, previewsDir, galleryRoot, true);
  }

  if (!entry.snapshot) {
    return startAdminFsStatsRefresh(key, entry, thumbnailsDir, previewsDir, galleryRoot, false);
  }

  if (Date.now() - entry.snapshot.updatedAt >= ADMIN_FS_STATS_CACHE_TTL_MS) {
    void startAdminFsStatsRefresh(key, entry, thumbnailsDir, previewsDir, galleryRoot, false).catch(() => {});
  }

  return entry.snapshot;
}

function readAdminFsStatsSync(
  thumbnailsDir: string,
  previewsDir: string,
  galleryRoot: string
): AdminFsStatsCounts {
  const key = buildAdminFsStatsCacheKey(thumbnailsDir, previewsDir, galleryRoot);
  const entry = getOrCreateAdminFsStatsCacheEntry(key);

  if (!entry.snapshot) {
    void startAdminFsStatsRefresh(key, entry, thumbnailsDir, previewsDir, galleryRoot, false).catch(() => {});
    return {
      thumbnailCount: 0,
      previewCount: 0,
      ignoredRootMediaCount: readIgnoredRootMediaCountSync(galleryRoot)
    };
  }

  if (Date.now() - entry.snapshot.updatedAt >= ADMIN_FS_STATS_CACHE_TTL_MS) {
    void startAdminFsStatsRefresh(key, entry, thumbnailsDir, previewsDir, galleryRoot, false).catch(() => {});
  }

  return entry.snapshot;
}

function invalidateAdminFsStatsCache(): void {
  for (const entry of adminFsStatsCache.values()) {
    entry.generation += 1;
    entry.snapshot = null;
    entry.inFlight = null;
  }
  adminFsStatsCache.clear();
  for (const entry of rootMediaCountCache.values()) {
    entry.generation += 1;
    entry.count = null;
    entry.updatedAt = 0;
    entry.inFlight = null;
  }
  rootMediaCountCache.clear();
}

function getParentFolderDisplayName(
  folderPath: string,
  preloadedParentNames?: Map<string, string>
): string | null {
  const parentFolderPath = getParentRelativePath(folderPath);
  if (!parentFolderPath) {
    return null;
  }

  if (preloadedParentNames !== undefined) {
    const cachedName = preloadedParentNames.get(parentFolderPath);
    if (cachedName?.trim()) {
      return cachedName.trim();
    }
    return getLeafPathName(parentFolderPath);
  }

  const parentFolder = folderRepository.getByFolderPath(parentFolderPath);
  if (parentFolder?.name.trim()) {
    return parentFolder.name.trim();
  }

  return getLeafPathName(parentFolderPath);
}

function preloadParentFolderDisplayNames(folderPaths: Iterable<string>): Map<string, string> {
  const parentPaths: string[] = [];
  for (const folderPath of folderPaths) {
    const parentPath = getParentRelativePath(folderPath);
    if (parentPath) {
      parentPaths.push(parentPath);
    }
  }
  return parentPaths.length > 0 ? folderRepository.getNamesByFolderPaths(parentPaths) : new Map<string, string>();
}

function mapFeedCover(
  image: IndexedFeedImage,
  preloadedParentNames?: Map<string, string>
): Omit<FeedImage, 'mediaItems'> {
  const {
    derivativeSourceVersion,
    playbackStrategy,
    placeId,
    placeSlug,
    placeName,
    placeKind,
    placeIsApproximate,
    isSaved,
    mediaItems,
    itemCount,
    mediaCount: _mediaCount,
    imageCount: _imageCount,
    videoCount: _videoCount,
    hasVideo: _hasVideo,
    matchedMediaId: _matchedMediaId,
    matchedMediaIndex: _matchedMediaIndex,
    ...rest
  } = image;
  return {
    ...rest,
    postType: rest.postType ?? 'single',
    carouselTitle: rest.workDisplayTitle ?? (rest.postType === 'carousel' && rest.sourcePath ? getLeafPathName(rest.sourcePath) : null),
    isAnimated: Boolean(rest.isAnimated),
    isSaved: Boolean(isSaved),
    folderParentName: getParentFolderDisplayName(rest.folderPath, preloadedParentNames),
    folderBreadcrumb: getPathBreadcrumb(rest.folderPath),
    thumbnailUrl: toPublicMediaUrl('/thumbnails', rest.thumbnailUrl, mediaVersion(image, 'thumbnail')),
    previewUrl: buildPreviewUrl({
      id: rest.id,
      mediaType: rest.mediaType,
      previewUrl: rest.previewUrl
    }, false, mediaVersion(image, 'preview')),
    place: mapPlaceSummaryFromRow({ placeId, placeSlug, placeName, placeKind, placeIsApproximate }),
    itemCount: itemCount ?? (mediaItems ? mediaItems.length : 1)
  };
}

function mapPostMediaItems(items: PostMediaItem[] | undefined): PostMediaItem[] {
  return (items ?? []).map((item) => ({
    imageId: item.imageId,
    position: item.position,
    filename: item.filename,
    mediaType: item.mediaType,
    width: item.width,
    height: item.height,
    durationMs: item.durationMs,
    isAnimated: Boolean(item.isAnimated),
    thumbnailUrl: toPublicMediaUrl('/thumbnails', item.thumbnailUrl, mediaVersion(item, 'thumbnail')),
    previewUrl: buildPreviewUrl({
      id: item.imageId,
      mediaType: item.mediaType,
      previewUrl: item.previewUrl
    }, false, mediaVersion(item, 'preview')),
    originalUrl: buildOriginalUrl(item.imageId),
    playbackStrategy: item.playbackStrategy ?? 'preview',
    mimeType: item.mimeType,
    fileSize: item.fileSize,
    relativePath: item.relativePath,
    exif: item.exif ?? null
  }));
}

function mapFeedImage(
  image: IndexedFeedImage,
  preloadedParentNames?: Map<string, string>
): FeedImage {
  return {
    ...mapFeedCover(image, preloadedParentNames),
    mediaItems: mapPostMediaItems(image.mediaItems)
  };
}

function mapReelCandidate(
  row: ReelCandidate,
  preloadedParentNames?: Map<string, string>
): ReelItem {
  const { sourceIdentity: _sourceIdentity, scopedPreviewUrl, likedAt: _likedAt, ...candidate } = row;
  const mapped = mapFeedImage(candidate, preloadedParentNames);
  return {
    ...mapped,
    postType: mapped.postType ?? 'single',
    itemCount: mapped.itemCount ?? 1,
    previewUrl: scopedPreviewUrl,
    mediaId: candidate.mediaId,
    postId: candidate.postId,
    mediaPosition: candidate.mediaPosition,
    creatorId: candidate.creatorId,
    mimeType: candidate.mimeType,
    fileSize: candidate.fileSize,
    originalDownloadUrl: candidate.originalDownloadUrl,
    mediaItems: mapped.mediaItems ?? []
  };
}

function mapCanonicalWorkSummary(
  item: CanonicalWorkSummary,
  preloadedParentNames?: Map<string, string>
): CanonicalWorkSummary {
  const { cardCover, ...firstMedia } = item;
  return {
    ...mapFeedCover(firstMedia, preloadedParentNames),
    ...(cardCover ? { cardCover: {
      imageId: cardCover.imageId,
      filename: cardCover.filename,
      thumbnailUrl: toPublicMediaUrl('/thumbnails', cardCover.thumbnailUrl,
        mediaVersion({ derivativeSourceVersion: cardCover.derivativeSourceVersion, mediaType: 'image' }, 'thumbnail'))
    } } : {}),
    representation: 'summary',
    postType: item.postType,
    itemCount: item.itemCount,
    imageCount: item.imageCount,
    videoCount: item.videoCount
  };
}

function resolvePostRecord(id: number, isLegacyImageAlias = false): PostRecord | undefined {
  if (isLegacyImageAlias) {
    return postRepository.findByImageId(id);
  }
  return postRepository.findById(id);
}

function isCoverPost(postId: number): boolean {
  return postRepository.isExplicitFolderCover(postId);
}

function mapSharedMediaItem(item: PostMediaItem): PostMediaItem {
  return {
    imageId: item.imageId,
    position: item.position,
    filename: item.filename,
    mediaType: item.mediaType,
    width: item.width,
    height: item.height,
    durationMs: item.durationMs,
    isAnimated: Boolean(item.isAnimated),
    thumbnailUrl: buildShareThumbnailUrl(item.imageId, mediaVersion(item, 'thumbnail')),
    previewUrl: buildSharePreviewUrl(item.imageId, mediaVersion(item, 'preview')),
    playbackStrategy: item.playbackStrategy ?? 'preview',
    mimeType: item.mimeType,
    fileSize: item.fileSize
  };
}

function mapSharedFeedImage(image: IndexedFeedImage): SharedFeedItem {
  const mediaItems = image.mediaItems ?? [];
  const representativeImageId = mediaItems[0]?.imageId ?? image.id;
  return {
    id: image.id,
    folderId: image.folderId,
    folderSlug: image.folderSlug,
    folderName: image.folderName,
    filename: image.filename,
    caption: image.caption,
    carouselTitle: image.workDisplayTitle ?? (image.postType === 'carousel' && image.sourcePath ? getLeafPathName(image.sourcePath) : null),
    width: image.width,
    height: image.height,
    mediaType: image.mediaType,
    durationMs: image.durationMs,
    isAnimated: Boolean(image.isAnimated),
    thumbnailUrl: buildShareThumbnailUrl(representativeImageId, mediaVersion(image, 'thumbnail')),
    previewUrl: buildSharePreviewUrl(representativeImageId, mediaVersion(image, 'preview')),
    sortTimestamp: image.sortTimestamp,
    postType: image.postType ?? 'single',
    itemCount: image.itemCount ?? (mediaItems.length || 1),
    mediaItems: mediaItems.map((item) => mapSharedMediaItem(item))
  };
}

interface PreloadedVolumeLookup {
  volumeById: Map<number, VolumeRuntimeInfo>;
  folderVolumeIds: Map<number, number>;
}

function createPreloadedVolumeLookup(): PreloadedVolumeLookup {
  return {
    volumeById: volumeResolver.getVolumeRuntimeMap(undefined, { requireVerifiedIdentity: false }),
    folderVolumeIds: new Map<number, number>()
  };
}

function resolveFolderVolumeFromLookup(
  folderId: number,
  lookup?: PreloadedVolumeLookup
): VolumeRuntimeInfo | undefined {
  if (!lookup) {
    return volumeResolver.getVolumeForFolder(folderId, undefined, { requireVerifiedIdentity: false });
  }
  if (lookup.volumeById.size === 0) {
    return undefined;
  }
  let volumeId = lookup.folderVolumeIds.get(folderId);
  if (volumeId === undefined) {
    volumeId = volumeResolver.getVolumeIdForFolder(folderId);
    lookup.folderVolumeIds.set(folderId, volumeId);
  }
  return lookup.volumeById.get(volumeId);
}

function mapImageDetail(image: IndexedImageDetail, volumeLookup?: PreloadedVolumeLookup): ImageDetail {
  const { derivativeSourceVersion, playbackStrategy, exifJson, placeId, placeSlug, placeName, placeKind, placeIsApproximate, isSaved, mediaItems, itemCount, ...rest } = image as any;
  const volumeInfo = resolveFolderVolumeFromLookup(rest.folderId, volumeLookup);
  const isVolumeOnline = volumeInfo ? volumeInfo.online : true;
  // When IMAGE_DETAIL_SOURCE=original and the target volume is offline/disabled/blocked,
  // fall back to persistent cached WebP previews so offline lightbox browsing remains smooth.
  const useOriginalForImages = appConfig.imageDetailSource === 'original' && isVolumeOnline;
  const representativeImageId = mediaItems?.[0]?.imageId ?? rest.id;
  return {
    ...rest,
    postType: rest.postType ?? 'single',
    carouselTitle: rest.workDisplayTitle ?? (rest.postType === 'carousel' && rest.sourcePath ? getLeafPathName(rest.sourcePath) : null),
    isAnimated: Boolean(rest.isAnimated),
    isSaved: Boolean(isSaved),
    exif: deserializeImageExifData(exifJson),
    folderParentName: getParentFolderDisplayName(rest.folderPath),
    folderBreadcrumb: getPathBreadcrumb(rest.folderPath),
    thumbnailUrl: toPublicMediaUrl('/thumbnails', rest.thumbnailUrl, mediaVersion(image, 'thumbnail')),
    previewUrl: buildPreviewUrl({
      id: representativeImageId,
      mediaType: rest.mediaType,
      previewUrl: rest.previewUrl
    }, useOriginalForImages, mediaVersion(image, 'preview')),
    originalUrl: buildOriginalUrl(representativeImageId),
    playbackStrategy,
    ...(volumeInfo
      ? {
          volume: {
            id: volumeInfo.volume.id,
            displayName: volumeInfo.volume.display_name,
            state: volumeInfo.state,
            online: volumeInfo.online,
            writable: volumeInfo.writable
          }
        }
      : {}),
    place: mapPlaceSummaryFromRow({ placeId, placeSlug, placeName, placeKind, placeIsApproximate }),
    mediaItems: mapPostMediaItems(mediaItems),
    itemCount: itemCount ?? (mediaItems ? mediaItems.length : 1)
  };
}

function mapSharedImageDetail(image: IndexedImageDetail): SharedImageDetail {
  const mediaItems = image.mediaItems ?? [];
  const representativeImageId = mediaItems[0]?.imageId ?? image.id;
  return {
    id: image.id,
    folderId: image.folderId,
    folderSlug: image.folderSlug,
    folderName: image.folderName,
    filename: image.filename,
    caption: image.caption,
    carouselTitle: image.workDisplayTitle ?? (image.postType === 'carousel' && image.sourcePath ? getLeafPathName(image.sourcePath) : null),
    mediaType: image.mediaType,
    mimeType: image.mimeType,
    width: image.width,
    height: image.height,
    durationMs: image.durationMs,
    isAnimated: Boolean(image.isAnimated),
    thumbnailUrl: buildShareThumbnailUrl(representativeImageId, mediaVersion(image, 'thumbnail')),
    previewUrl: buildSharePreviewUrl(representativeImageId, mediaVersion(image, 'preview')),
    sortTimestamp: image.sortTimestamp,
    nextImageId: image.nextImageId,
    previousImageId: image.previousImageId,
    postType: image.postType ?? 'single',
    itemCount: image.itemCount ?? (mediaItems.length || 1),
    mediaItems: mediaItems.map((item) => mapSharedMediaItem(item))
  };
}

function mapTrashImage(image: IndexedTrashImage, volumeLookup?: PreloadedVolumeLookup): TrashImage {
  const mapped = mapFeedImage(image as IndexedFeedImage);
  const volumeInfo = resolveFolderVolumeFromLookup(mapped.folderId, volumeLookup);
  return {
    ...mapped,
    trashedAt: image.trashedAt,
    ...(volumeInfo
      ? {
          volume: {
            id: volumeInfo.volume.id,
            displayName: volumeInfo.volume.display_name,
            state: volumeInfo.state,
            online: volumeInfo.online,
            writable: volumeInfo.writable
          }
        }
      : {})
  };
}

interface PreloadedFolderCanonicalCreator {
  canonicalCreatorId: number | null;
  canonicalCreatorName: string | null;
  creatorAliases: string[];
}

const EMPTY_FOLDER_CANONICAL_CREATOR: PreloadedFolderCanonicalCreator = {
  canonicalCreatorId: null,
  canonicalCreatorName: null,
  creatorAliases: []
};

function resolveFolderCanonicalCreator(
  folderId: number,
  preloadedIdentity?: PreloadedFolderCanonicalCreator
): PreloadedFolderCanonicalCreator {
  if (preloadedIdentity !== undefined) {
    return preloadedIdentity;
  }

  if (!appConfig.cosGalleryMode) {
    return EMPTY_FOLDER_CANONICAL_CREATOR;
  }

  const uniqueCreator = canonicalCreatorGalleryRepository.getUniqueCreatorForFolder(folderId);
  if (!uniqueCreator) {
    return EMPTY_FOLDER_CANONICAL_CREATOR;
  }

  const creatorAliases: string[] = [];
  for (const row of canonicalCreatorGalleryRepository.listAliases(uniqueCreator.creatorId)) {
    if (!creatorAliases.includes(row.alias)) {
      creatorAliases.push(row.alias);
    }
  }

  return {
    canonicalCreatorId: uniqueCreator.creatorId,
    canonicalCreatorName: uniqueCreator.canonicalName,
    creatorAliases
  };
}

function buildFolderSummary(
  folder: FolderSummaryRecord,
  preloadedCanonicalCreator?: PreloadedFolderCanonicalCreator,
  preloadedParentNames?: Map<string, string>
) {
  const workNavigationMode = appConfig.cosGalleryMode && folder.role === 'normal' ? 'work-gallery' : 'post';
  const identity = resolveFolderCanonicalCreator(folder.id, preloadedCanonicalCreator);
  const hasPreloadedAvatarSummary =
    Object.hasOwn(folder, 'summary_avatar_image_id') || Object.hasOwn(folder, 'summary_avatar_thumbnail_path');

  if (hasPreloadedAvatarSummary) {
    return {
      id: folder.id,
      canonicalCreatorId: identity.canonicalCreatorId,
      canonicalCreatorName: identity.canonicalCreatorName,
      creatorAliases: identity.creatorAliases,
      slug: folder.slug,
      name: folder.name,
      description: folder.description,
      parentFolderName: getParentFolderDisplayName(folder.folder_path, preloadedParentNames),
      folderPath: folder.folder_path,
      breadcrumb: getPathBreadcrumb(folder.folder_path),
      workNavigationMode,
      contentRating: folder.content_rating,
      imageCount: folder.image_count,
      postCount: folder.post_count,
      videoCount: folder.video_count,
      latestImageMtimeMs: folder.latest_image_mtime_ms,
      hasAvatarStory: Boolean(folder.has_avatar_story),
      avatarImageId: folder.summary_avatar_image_id ?? null,
      avatarUrl: folder.summary_avatar_thumbnail_path
        ? toPublicMediaUrl('/thumbnails', folder.summary_avatar_thumbnail_path, folder.summary_avatar_source_version ? buildDerivativeVersion(folder.summary_avatar_source_version, 'thumbnail', folder.summary_avatar_media_type) : null)
        : null
    };
  }

  const readUsableAvatarImage = (imageId: number | null | undefined): ImageRecord | undefined => {
    if (!imageId) return undefined;
    const candidate = imageRepository.getById(imageId);
    if (!candidate || candidate.is_deleted || candidate.is_trashed) return undefined;
    return candidate;
  };

  let avatar = readUsableAvatarImage(folder.avatar_image_id);
  if (!avatar) {
    avatar = readUsableAvatarImage(imageRepository.getLatestFolderImageId(folder.id));
  }

  return {
    id: folder.id,
    canonicalCreatorId: identity.canonicalCreatorId,
    canonicalCreatorName: identity.canonicalCreatorName,
    creatorAliases: identity.creatorAliases,
    slug: folder.slug,
    name: folder.name,
    description: folder.description,
    parentFolderName: getParentFolderDisplayName(folder.folder_path, preloadedParentNames),
    folderPath: folder.folder_path,
    breadcrumb: getPathBreadcrumb(folder.folder_path),
    workNavigationMode,
    contentRating: folder.content_rating,
    imageCount: folder.image_count,
    postCount: folder.post_count,
    videoCount: folder.video_count,
    latestImageMtimeMs: folder.latest_image_mtime_ms,
    hasAvatarStory: Boolean(folder.has_avatar_story),
    avatarImageId: avatar?.id ?? null,
    avatarUrl: avatar?.thumbnail_path
      ? toPublicMediaUrl('/thumbnails', avatar.thumbnail_path, imageDerivativeVersion(avatar, 'thumbnail'))
      : null
  };
}

function buildSharedFolderSummary(folder: FolderSummaryRecord): SharedFolderSummary {
  const summary = buildFolderSummary(folder, EMPTY_FOLDER_CANONICAL_CREATOR);

  return {
    id: summary.id,
    slug: summary.slug,
    name: summary.name,
    description: summary.description,
    imageCount: summary.imageCount,
    postCount: summary.postCount,
    videoCount: summary.videoCount,
    avatarThumbnailUrl: summary.avatarImageId ? buildShareThumbnailUrl(summary.avatarImageId, summary.avatarUrl ? new URL(summary.avatarUrl, 'http://localhost').searchParams.get('v') : null) : null,
    sortTimestamp: summary.latestImageMtimeMs ?? 0
  };
}

function mapFeedImageForOwnerFolder(
  image: IndexedFeedImage,
  ownerFolder: ReturnType<typeof buildFolderSummary>
): FeedImage {
  return {
    ...mapFeedImage(image),
    folderId: ownerFolder.id,
    folderSlug: ownerFolder.slug,
    folderName: ownerFolder.name,
    folderParentName: ownerFolder.parentFolderName,
    folderPath: ownerFolder.folderPath,
    folderBreadcrumb: ownerFolder.breadcrumb
  };
}

function formatStoryDateContext(timestamp: number | null): string {
  if (timestamp === null) {
    return 'No recent activity';
  }

  return `Latest ${new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  }).format(new Date(timestamp))}`;
}

function formatMonthDay(date: Date): string {
  return new Intl.DateTimeFormat(undefined, { month: 'long', day: 'numeric' }).format(date);
}

function formatShortRange(startDate: Date, endDate: Date): string {
  const sameMonth = startDate.getMonth() === endDate.getMonth();
  const sameYear = startDate.getFullYear() === endDate.getFullYear();

  if (sameMonth && sameYear) {
    const month = new Intl.DateTimeFormat(undefined, { month: 'short' }).format(startDate);
    return `${month} ${startDate.getDate()}-${endDate.getDate()}, ${startDate.getFullYear()}`;
  }

  return `${new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(startDate)} to ${new Intl.DateTimeFormat(
    undefined,
    {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    }
  ).format(endDate)}`;
}

function formatMonthYear(date: Date): string {
  return new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(date);
}

function mapFeedItems(items: IndexedFeedImage[]): FeedImage[] {
  if (items.length === 0) return [];
  const parentNames = preloadParentFolderDisplayNames(items.map((item) => item.folderPath));
  return items.map((item) => mapFeedImage(item, parentNames));
}

function parseCollectionPreviewPostIds(collection: Pick<CollectionSummaryRecord, 'preview_post_ids'>): number[] {
  return collection.preview_post_ids
    ? collection.preview_post_ids
      .split(',')
      .map((value) => Number.parseInt(value, 10))
      .filter((value, index, values) => Number.isInteger(value) && value > 0 && values.indexOf(value) === index)
    : [];
}

function preloadCollectionPostCovers(
  collections: ReadonlyArray<Pick<CollectionSummaryRecord, 'preview_post_ids' | 'cover_post_id'>>
): Map<number, IndexedImageDetail> {
  const postIds: number[] = [];
  for (const collection of collections) {
    postIds.push(...parseCollectionPreviewPostIds(collection));
    if (collection.cover_post_id && Number.isInteger(collection.cover_post_id) && collection.cover_post_id > 0) {
      postIds.push(collection.cover_post_id);
    }
  }
  return postRepository.getPostCoverDetails(postIds) as Map<number, IndexedImageDetail>;
}

function mapCollectionSummary(
  collection: CollectionSummaryRecord,
  volumeLookup?: PreloadedVolumeLookup,
  preloadedCovers?: Map<number, IndexedImageDetail>
) {
  const effectiveLookup = volumeLookup ?? createPreloadedVolumeLookup();
  const coversById = preloadedCovers ?? preloadCollectionPostCovers([collection]);
  const previewPostIds = parseCollectionPreviewPostIds(collection);
  const previewImages = previewPostIds
    .map((postId) => {
      const previewDetail = coversById.get(postId);
      return previewDetail ? mapImageDetail(previewDetail, effectiveLookup) : null;
    })
    .filter((image): image is ImageDetail => image !== null);
  const coverImage = previewImages[0]
    ?? (collection.cover_post_id
      ? (() => {
          const coverDetail = coversById.get(collection.cover_post_id);
          return coverDetail ? mapImageDetail(coverDetail, effectiveLookup) : null;
        })()
      : null);

  return {
    id: collection.id,
    slug: collection.slug,
    name: collection.name,
    isDefault: collection.is_default === 1,
    itemCount: collection.item_count,
    coverImage,
    previewImages,
    createdAt: collection.created_at,
    updatedAt: collection.updated_at
  };
}

function mapCollectionMembership(
  collection: CollectionMembershipRecord,
  volumeLookup?: PreloadedVolumeLookup,
  preloadedCovers?: Map<number, IndexedImageDetail>
) {
  return {
    ...mapCollectionSummary(collection, volumeLookup, preloadedCovers),
    containsImage: collection.contains_image === 1
  };
}

function buildPaginatedPayload<T extends FeedImage>(items: T[], page: number, limit: number, total: number) {
  return {
    items,
    page,
    limit,
    total,
    hasMore: page * limit < total
  };
}

type CosGalleryIdentityItem = {
  key: string;
  identityType: 'creator' | 'folder';
  id: number;
  slug: string;
  name: string;
  canonicalCreatorId: number | null;
  canonicalName: string | null;
  rosterStatus: 'active' | 'inactive' | 'unlinked';
  linkStatus: 'linked' | 'unlinked';
  preference: 'liked' | 'kept' | null;
  galleryLabels: GalleryLabel[];
  folderIds: number[];
  folderNames: string[];
  folderPath: string;
  workCount: number;
  latestWorkAt: number | null;
  contentRating: 'R15' | 'R18' | null;
  ratingSourceCount: number;
  ratingConflict: boolean;
  aliases: string[];
  coverImageId: number | null;
  coverUrl: string | null;
  coverWidth: number | null;
  coverHeight: number | null;
  avatarUrl: string | null;
  description: string | null;
  localFolders: Array<{ id: number; slug: string; name: string; path: string; workCount: number }>;
};

function chooseCanonicalCreatorCover<T extends {
  folderId: number;
  latestWorkAt: number | null;
  coverImageId: number | null;
  coverPriority: number;
}>(candidates: T[]): T {
  return [...candidates].sort((left, right) => {
    const leftMissing = left.coverImageId === null ? 1 : 0;
    const rightMissing = right.coverImageId === null ? 1 : 0;
    if (leftMissing !== rightMissing) return leftMissing - rightMissing;
    if (left.coverPriority !== right.coverPriority) return left.coverPriority - right.coverPriority;
    if (left.coverPriority < 3) return left.folderId - right.folderId;
    const latestDifference = (right.latestWorkAt ?? 0) - (left.latestWorkAt ?? 0);
    return latestDifference || left.folderId - right.folderId;
  })[0]!;
}

function hydrateCosGalleryCreatorCover(
  creator: CosGalleryIdentityItem,
  preloadedCovers?: Map<number, ImageRecord>
): CosGalleryIdentityItem {
  const cover = creator.coverImageId === null
    ? undefined
    : (preloadedCovers !== undefined ? preloadedCovers.get(creator.coverImageId) : imageRepository.getById(creator.coverImageId));
  const coverUrl = cover?.thumbnail_path
    ? toPublicMediaUrl('/thumbnails', cover.thumbnail_path, imageDerivativeVersion(cover, 'thumbnail'))
    : null;
  return {
    ...creator,
    coverImageId: cover?.id ?? null,
    coverUrl,
    avatarUrl: coverUrl,
    coverWidth: cover?.width ?? null,
    coverHeight: cover?.height ?? null
  };
}

function hydrateCosGalleryCreatorCovers(creators: CosGalleryIdentityItem[]): CosGalleryIdentityItem[] {
  if (creators.length === 0) return [];
  const coverIds = creators
    .map((creator) => creator.coverImageId)
    .filter((id): id is number => id !== null);
  const coversById = coverIds.length > 0 ? imageRepository.getByIds(coverIds) : new Map<number, ImageRecord>();
  return creators.map((creator) => hydrateCosGalleryCreatorCover(creator, coversById));
}

function buildCosGalleryIdentityItems(creatorId?: number, options: { hydrateCovers?: boolean } = {}): CosGalleryIdentityItem[] {
  const candidates = canonicalCreatorGalleryRepository.listFolderCandidates(creatorId);
  const labelsByCreator = new CreatorGalleryLabelService().list(creatorId);
  const aliasesByCreator = new Map<number, string[]>();
  for (const row of canonicalCreatorGalleryRepository.listAliases(creatorId)) {
    const aliases = aliasesByCreator.get(row.creatorId) ?? [];
    if (!aliases.includes(row.alias)) aliases.push(row.alias);
    aliasesByCreator.set(row.creatorId, aliases);
  }

  const grouped = new Map<string, typeof candidates>();
  for (const candidate of candidates) {
    const key = candidate.canonicalCreatorId === null
      ? `folder:${candidate.folderId}`
      : `creator:${candidate.canonicalCreatorId}`;
    const values = grouped.get(key) ?? [];
    values.push(candidate);
    grouped.set(key, values);
  }
  const items = [...grouped.entries()].map(([key, values]) => {
    const first = values[0]!;
    const coverSource = chooseCanonicalCreatorCover(values);
    const canonicalCreatorId = first.canonicalCreatorId;
    const linked = canonicalCreatorId !== null;
    const localFolders = [...values].sort((left, right) => left.folderId - right.folderId);
    const creator: CosGalleryIdentityItem = {
      key,
      identityType: linked ? 'creator' as const : 'folder' as const,
      id: linked ? canonicalCreatorId : first.folderId,
      slug: coverSource.slug,
      name: linked ? first.canonicalName! : first.folderName,
      canonicalCreatorId,
      canonicalName: first.canonicalName,
      rosterStatus: linked
        ? (first.creatorIsActive === 1 ? 'active' as const : 'inactive' as const)
        : 'unlinked' as const,
      linkStatus: linked ? 'linked' as const : 'unlinked' as const,
      preference: linked ? first.preference : null,
      galleryLabels: linked ? labelsByCreator.get(canonicalCreatorId) ?? [] : [],
      folderIds: values.map(value => value.folderId).sort((left, right) => left - right),
      folderNames: values.map(value => value.folderName).sort((left, right) => left.localeCompare(right)),
      folderPath: coverSource.folderPath,
      // Display metadata is read-only and independent of the ingest destination.
      // Retain the first non-empty description by stable physical Folder ID.
      description: localFolders.find(value => value.description?.trim())?.description ?? null,
      localFolders: localFolders.map(value => ({
        id: value.folderId, slug: value.slug, name: value.folderName,
        path: value.folderPath, workCount: Number(value.workCount)
      })),
      workCount: values.reduce((sum, value) => sum + Number(value.workCount), 0),
      latestWorkAt: values.reduce<number | null>((latest, value) => {
        const current = value.latestWorkAt === null ? null : Number(value.latestWorkAt);
        if (current === null) return latest;
        return latest === null || current > latest ? current : latest;
      }, null),
      contentRating: linked ? first.contentRating : null,
      ratingSourceCount: linked ? Number(first.ratingSourceCount) : 0,
      ratingConflict: false,
      aliases: linked ? aliasesByCreator.get(canonicalCreatorId) ?? [] : [],
      coverImageId: coverSource.coverImageId,
      coverUrl: null,
      avatarUrl: null,
      coverWidth: null,
      coverHeight: null
    };
    return creator;
  });
  const hydrated = options.hydrateCovers === false ? items : hydrateCosGalleryCreatorCovers(items);
  return hydrated.sort((left, right) =>
    (right.latestWorkAt ?? 0) - (left.latestWorkAt ?? 0)
    || left.name.localeCompare(right.name)
    || left.key.localeCompare(right.key)
  );
}

function buildTrashPaginatedPayload(items: TrashImage[], page: number, limit: number, total: number) {
  return {
    items,
    page,
    limit,
    total,
    hasMore: page * limit < total
  };
}

function sliceItemsForPage(items: FeedPost[], page: number, limit: number): FeedPost[] {
  const offset = (page - 1) * limit;
  return items.slice(offset, offset + limit);
}

function filterExcludedFeedItems(items: FeedPost[], excludedImageIds: Set<number>): FeedPost[] {
  if (excludedImageIds.size === 0) {
    return items;
  }

  return items.filter((item) => !excludedImageIds.has(item.id));
}

function limitHighlightItems(items: FeedPost[], minimumImageCount: number, excludedImageIds: Set<number>): FeedPost[] {
  const cappedItems = items.slice(0, HIGHLIGHT_CAPSULE_MAX_ITEMS);
  if (excludedImageIds.size === 0) {
    return cappedItems;
  }

  const filteredItems = filterExcludedFeedItems(items, excludedImageIds).slice(0, HIGHLIGHT_CAPSULE_MAX_ITEMS);
  return filteredItems.length >= minimumImageCount ? filteredItems : cappedItems;
}

function buildStaticCapsuleDefinition(
  capsule: Pick<FeedCapsuleDefinition, 'id' | 'title' | 'subtitle' | 'dateContext' | 'minimumImageCount'>,
  items: FeedPost[]
): FeedCapsuleDefinition {
  const cappedItems = items.slice(0, HIGHLIGHT_CAPSULE_MAX_ITEMS);

  return {
    ...capsule,
    count: () => cappedItems.length,
    list: (page, limit) => sliceItemsForPage(cappedItems, page, limit)
  };
}

function listDiversifiedModeItems<T extends FeedImage>(
  total: number,
  page: number,
  limit: number,
  loadBatch: (offset: number, limit: number) => T[]
): T[] {
  if (total === 0) {
    return [];
  }

  const targetCount = Math.min(total, page * limit);
  const candidateLimit = Math.min(total, Math.max(targetCount * 12, 720), MAX_DIVERSIFIED_CANDIDATES);
  const candidates: T[] = [];
  let offset = 0;

  while (offset < candidateLimit) {
    const batch = loadBatch(offset, Math.min(DIVERSIFIED_FETCH_BATCH_SIZE, candidateLimit - offset));
    if (batch.length === 0) {
      break;
    }

    candidates.push(...batch);
    offset += batch.length;

    if (countFeedBursts(candidates) >= targetCount || batch.length < DIVERSIFIED_FETCH_BATCH_SIZE) {
      break;
    }
  }

  const diversified = diversifyFeedCandidates(candidates);
  return diversified.slice((page - 1) * limit, page * limit);
}

function createDailySeed(now = new Date()): number {
  return Number(`${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`);
}

function toCalendarDateParts(date: Date): CalendarDateParts {
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate()
  };
}

function getRecentBatchHighlightItems(candidates: FeedPost[], excludedImageIds: Set<number>): FeedPost[] {
  const bursts = groupFeedBursts(candidates)
    .filter((burst) => burst.items.length >= 2)
    .slice(0, HIGHLIGHT_BATCH_COUNT * 2);
  const filteredBursts = bursts
    .map((burst) => ({
      ...burst,
      items: filterExcludedFeedItems(burst.items, excludedImageIds)
    }))
    .filter((burst) => burst.items.length >= 2)
    .slice(0, HIGHLIGHT_BATCH_COUNT);

  if (filteredBursts.length > 0) {
    return filteredBursts.flatMap((burst) => burst.items).slice(0, HIGHLIGHT_CAPSULE_MAX_ITEMS);
  }

  return bursts
    .slice(0, HIGHLIGHT_BATCH_COUNT)
    .flatMap((burst) => burst.items)
    .slice(0, HIGHLIGHT_CAPSULE_MAX_ITEMS);
}

function buildMomentRailDefinition(now = new Date()): FeedRailDefinition {
  const currentYear = now.getFullYear();
  const onThisDayKeys = [buildMonthDayKey(now)];
  const weekKeys = listMonthDayKeysAroundDate(now, THIS_WEEK_RADIUS_DAYS, THIS_WEEK_RADIUS_DAYS);
  const lastYearReference = new Date(now);
  lastYearReference.setFullYear(lastYearReference.getFullYear() - 1);
  const lastYearStart = new Date(lastYearReference);
  lastYearStart.setDate(lastYearStart.getDate() - LAST_YEAR_RADIUS_DAYS);
  lastYearStart.setHours(0, 0, 0, 0);
  const lastYearEnd = new Date(lastYearReference);
  lastYearEnd.setDate(lastYearEnd.getDate() + LAST_YEAR_RADIUS_DAYS);
  lastYearEnd.setHours(23, 59, 59, 999);
  const thisWeekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - THIS_WEEK_RADIUS_DAYS);
  const thisWeekEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate() + THIS_WEEK_RADIUS_DAYS);

  return {
    kind: 'moments',
    title: 'Moments',
    description: 'Memory capsules shaped by real capture dates from your library.',
    singularLabel: 'Moment',
    capsules: [
      {
        id: 'on-this-day',
        title: 'On This Day',
        subtitle: `${formatMonthDay(now)} across previous years`,
        dateContext: formatMonthDay(now),
        momentDate: {
          type: 'on-this-day',
          date: toCalendarDateParts(now)
        },
        minimumImageCount: 1,
        count: () => imageRepository.countByMonthDayKeys(onThisDayKeys, currentYear),
        list: (page, limit) => imageRepository.listByMonthDayKeys(onThisDayKeys, currentYear, page, limit, { hydrateMedia: false })
      },
      {
        id: 'this-week-previous-years',
        title: 'This Week',
        subtitle: `${formatShortRange(thisWeekStart, thisWeekEnd)} from previous years`,
        dateContext: formatShortRange(thisWeekStart, thisWeekEnd),
        momentDate: {
          type: 'this-week-previous-years',
          startDate: toCalendarDateParts(thisWeekStart),
          endDate: toCalendarDateParts(thisWeekEnd)
        },
        minimumImageCount: 2,
        count: () => imageRepository.countByMonthDayKeys(weekKeys, currentYear),
        list: (page, limit) => imageRepository.listByMonthDayKeys(weekKeys, currentYear, page, limit, { hydrateMedia: false })
      },
      {
        id: 'from-last-year',
        title: 'Last Year Around Now',
        subtitle: `A revisit to ${formatMonthYear(lastYearReference)}`,
        dateContext: formatShortRange(lastYearStart, lastYearEnd),
        momentDate: {
          type: 'from-last-year',
          referenceDate: toCalendarDateParts(lastYearReference),
          startDate: toCalendarDateParts(lastYearStart),
          endDate: toCalendarDateParts(lastYearEnd)
        },
        minimumImageCount: 1,
        count: () => imageRepository.countByEffectiveTimeRange(lastYearStart.getTime(), lastYearEnd.getTime()),
        list: (page, limit) => imageRepository.listByEffectiveTimeRange(lastYearStart.getTime(), lastYearEnd.getTime(), page, limit, { hydrateMedia: false })
      }
    ]
  };
}

function buildHighlightRailDefinition(now = new Date()): FeedRailDefinition {
  // Both reads used the same stable time/id order and offset. Reuse its prefix
  // for overlap exclusion instead of querying and hydrating the first 18 twice.
  const recentCandidates = imageRepository.listRecentCandidates(0, HIGHLIGHT_BATCH_CANDIDATE_LIMIT, { hydrateMedia: false });
  const excludedImageIds = new Set(recentCandidates.slice(0, HIGHLIGHT_FEED_OVERLAP_WINDOW).map(item => item.id));
  const rediscoverCutoff = now.getTime() - REDISCOVER_MIN_AGE_MS;
  const dailySeed = createDailySeed(now);
  const highlightFetchLimit = HIGHLIGHT_CAPSULE_MAX_ITEMS + HIGHLIGHT_FEED_OVERLAP_WINDOW;
  const recentBatchItems = getRecentBatchHighlightItems(recentCandidates, excludedImageIds);
  const forgottenFavoriteItems = limitHighlightItems(
    likeRepository.listLikedOlderThan(1, highlightFetchLimit, rediscoverCutoff, { hydrateMedia: false }),
    1,
    excludedImageIds
  );
  const deepCutItems = limitHighlightItems(
    listDiversifiedModeItems(imageRepository.countRediscover(rediscoverCutoff), 1, highlightFetchLimit, (offset, batchLimit) =>
      imageRepository.listRediscoverCandidates(offset, batchLimit, rediscoverCutoff, { hydrateMedia: false })
    ),
    1,
    excludedImageIds
  );
  const luckyDipItems = limitHighlightItems(imageRepository.listRandom(1, highlightFetchLimit, dailySeed, { hydrateMedia: false }), 1, excludedImageIds);
  const recentBatchCount = groupFeedBursts(recentBatchItems).length;

  return {
    kind: 'highlights',
    title: 'Stories',
    description: 'Curated story-style sets from your library when capture dates are sparse or synthetic.',
    singularLabel: 'Story',
    capsules: [
      buildStaticCapsuleDefinition(
        {
          id: 'highlight-recent-batches',
          title: 'Recent Batches',
          subtitle: 'Latest runs gathered into one set',
          dateContext: `${recentBatchCount} batch${recentBatchCount === 1 ? '' : 'es'}`,
          minimumImageCount: 2
        },
        recentBatchItems
      ),
      buildStaticCapsuleDefinition(
        {
          id: 'highlight-forgotten-favorites',
          title: 'Forgotten Favorites',
          subtitle: 'Older liked posts worth another look',
          dateContext: 'Liked and older than 6 months',
          minimumImageCount: 1
        },
        forgottenFavoriteItems
      ),
      buildStaticCapsuleDefinition(
        {
          id: 'highlight-deep-cuts',
          title: 'Deep Cuts',
          subtitle: 'Older posts resurfaced from the archive',
          dateContext: 'Older than 6 months',
          minimumImageCount: 1
        },
        deepCutItems
      ),
      buildStaticCapsuleDefinition(
        {
          id: 'highlight-lucky-dip',
          title: 'Lucky Dip',
          subtitle: 'A playful mix from across the library',
          dateContext: 'Stable for today',
          minimumImageCount: 1
        },
        luckyDipItems
      )
    ]
  };
}

function materializeRailDefinition(definition: FeedRailDefinition) {
  const usedCoverImageIds = new Set<number>();

  const capsules = definition.capsules
    .map((capsule) => {
      const imageCount = capsule.count();
      if (imageCount < capsule.minimumImageCount) {
        return null;
      }

      const coverCandidates = capsule.list(1, RAIL_COVER_CANDIDATE_LIMIT);
      const coverImage = coverCandidates.find((image) => !usedCoverImageIds.has(image.id)) ?? coverCandidates[0];
      if (!coverImage) {
        return null;
      }

      usedCoverImageIds.add(coverImage.id);

      return {
        id: capsule.id,
        title: capsule.title,
        subtitle: capsule.subtitle,
        dateContext: capsule.dateContext,
        momentDate: capsule.momentDate,
        imageCount,
        coverImage
      };
    })
    .filter((capsule): capsule is NonNullable<typeof capsule> => capsule !== null);

  // Selection only reads id/folder/time. Load full media for all final covers
  // together, rather than hydrating every candidate or querying each cover.
  postRepository.hydratePostItems(capsules.map(capsule => capsule.coverImage));
  return {
    ...definition,
    capsules: capsules.map(capsule => ({ ...capsule, coverImage: mapFeedImage(capsule.coverImage) }))
  };
}

function getSelectedFeedRail(now = new Date()) {
  const totalImages = imageRepository.countFeed();
  const exifImages = imageRepository.countByTakenAtSource('exif');
  const preferMoments = shouldPreferMomentRail(totalImages, exifImages);
  const build = (moments: boolean) => {
    const definition = moments ? buildMomentRailDefinition(now) : buildHighlightRailDefinition(now);
    return { definition, rail: materializeRailDefinition(definition) };
  };
  // Do not assemble the unused rail. The definitions belong to this read only:
  // capture-date windows, local calendar day and daily seed are recomputed next time.
  const preferred = build(preferMoments);
  if (preferred.rail.capsules.length > 0) return preferred;
  const fallback = build(!preferMoments);
  if (fallback.rail.capsules.length > 0) return fallback;
  // Preserve the original empty result's Highlights metadata regardless of preference.
  return preferMoments ? fallback : preferred;
}

function buildFolderStoryRail(folder: FolderSummaryRecord): StoryRailPayload {
  const ownerFolder = buildFolderSummary(folder);
  const storyFolders = folderRepository.listOwnedStoryFolders(folder.id);
  const rootStoryFolder = storyFolders.find((entry) => entry.role === 'story_root') ?? null;
  const highlightStoryFolders = storyFolders.filter((entry) => entry.role === 'story_capsule');

  const rootStoryCapsule = rootStoryFolder ? buildStoryRailCapsule(rootStoryFolder, ownerFolder) : null;
  const highlightCapsules = highlightStoryFolders
    .map((storyFolder) => buildStoryRailCapsule(storyFolder, ownerFolder))
    .filter((capsule): capsule is StoryRailCapsule => capsule !== null)
    .sort((left, right) => {
      if (left.latestActivityTimestamp !== right.latestActivityTimestamp) {
        return right.latestActivityTimestamp - left.latestActivityTimestamp;
      }

      return left.title.localeCompare(right.title, undefined, { sensitivity: 'base' });
    });
  const avatarStoryCapsule = rootStoryCapsule ?? buildFallbackAvatarStoryCapsule(ownerFolder);
  const items = avatarStoryCapsule ? [avatarStoryCapsule, ...highlightCapsules] : highlightCapsules;

  return {
    railKind: 'stories',
    railTitle: 'Stories',
    railDescription: `Stories and highlights for ${folder.name}.`,
    railSingularLabel: 'Story',
    hasAvatarStory: avatarStoryCapsule !== null,
    avatarStoryId: avatarStoryCapsule?.id ?? null,
    items,
    highlights: highlightCapsules
  };
}

function buildStoryRailCapsule(
  storyFolder: FolderRecord,
  ownerFolder: ReturnType<typeof buildFolderSummary>
): StoryRailCapsule | null {
  const imageCount = imageRepository.countStoryMediaByFolder(storyFolder.id);
  if (imageCount === 0) {
    return null;
  }

  const coverImage = imageRepository.listStoryFolderImages(storyFolder.id, 1, 1)[0];
  if (!coverImage) {
    return null;
  }

  const latestActivityTimestamp = imageRepository.getLatestEffectiveTimestampByFolder(storyFolder.id) ?? 0;
  const presentation = storyFolder.role === 'story_root' ? 'avatar' as const : 'highlight' as const;

  return {
    id: storyFolder.slug,
    title: presentation === 'avatar' ? ownerFolder.name : storyFolder.name,
    subtitle: presentation === 'avatar' ? `${ownerFolder.name} story set` : 'Profile highlight',
    dateContext: formatStoryDateContext(latestActivityTimestamp),
    imageCount,
    coverImage: mapFeedImageForOwnerFolder(coverImage, ownerFolder),
    presentation,
    latestActivityTimestamp
  };
}

function buildFallbackAvatarStoryCapsule(
  ownerFolder: ReturnType<typeof buildFolderSummary>
): StoryRailCapsule | null {
  const imageCount = Math.min(imageRepository.countStoryCapsuleMediaByOwnerFolder(ownerFolder.id), FALLBACK_AVATAR_STORY_LIMIT);
  if (imageCount === 0) {
    return null;
  }

  const coverImage = imageRepository.listStoryCapsuleImagesByOwnerFolder(ownerFolder.id, 1, 1)[0];
  if (!coverImage) {
    return null;
  }

  const latestActivityTimestamp = coverImage.takenAt ?? coverImage.sortTimestamp;

  return {
    id: FALLBACK_AVATAR_STORY_ID,
    title: ownerFolder.name,
    subtitle: 'Latest from highlights',
    dateContext: formatStoryDateContext(latestActivityTimestamp),
    imageCount,
    coverImage: mapFeedImageForOwnerFolder(coverImage, ownerFolder),
    presentation: 'avatar',
    latestActivityTimestamp
  };
}

function listFallbackAvatarStoryItems(
  ownerFolder: ReturnType<typeof buildFolderSummary>,
  page: number,
  limit: number
) {
  const total = Math.min(imageRepository.countStoryCapsuleMediaByOwnerFolder(ownerFolder.id), FALLBACK_AVATAR_STORY_LIMIT);
  const offset = (page - 1) * limit;
  const remaining = Math.max(total - offset, 0);
  const items =
    remaining > 0
      ? imageRepository
          .listStoryCapsuleImagesByOwnerFolder(ownerFolder.id, page, Math.min(limit, remaining))
          .map((image) => mapFeedImageForOwnerFolder(image, ownerFolder))
      : [];

  return {
    total,
    items
  };
}

function presentGalleryCreator(creator: CosGalleryIdentityItem, includePreference: boolean) {
  const { preference, ...publicCreator } = creator;
  return includePreference ? { ...publicCreator, preference } : publicCreator;
}

export const galleryService = {
  getCosGalleryCreators(
    page = 1,
    limit = 60,
    contentRating?: 'R15' | 'R18' | 'unclassified' | 'unlinked' | 'inactive',
    query?: string,
    preference?: 'liked' | 'kept',
    label?: GalleryLabel,
    includePreference = false
  ) {
    if (!storageService.getState().libraryAvailable) {
      return {
        items: [], page, limit, total: 0, hasMore: false,
        summary: { all: 0, R15: 0, R18: 0, unclassified: 0, unlinked: 0, inactive: 0 }
      };
    }

    const normalizedQuery = query?.trim().toLocaleLowerCase() ?? '';
    const identityTerm = normalizeCreatorIdentity(query ?? '');
    // A gallery label replaces even legacy lifecycle/rating query values.
    if (label) contentRating = undefined;
    if (!includePreference) preference = undefined;
    // Identity grouping, sorting and global counts still cover the complete range.
    // Thumbnail metadata is only needed for the filtered page returned below.
    const allItems = buildCosGalleryIdentityItems(undefined, { hydrateCovers: false });
    const summary = {
      all: allItems.filter(item => item.rosterStatus !== 'inactive').length,
      R15: allItems.filter(item => item.rosterStatus !== 'inactive' && item.contentRating === 'R15').length,
      R18: allItems.filter(item => item.rosterStatus !== 'inactive' && item.contentRating === 'R18').length,
      unclassified: allItems.filter(item => item.rosterStatus !== 'inactive' && item.linkStatus === 'linked' && item.contentRating === null).length,
      unlinked: allItems.filter(item => item.rosterStatus !== 'inactive' && item.linkStatus === 'unlinked').length,
      inactive: allItems.filter(item => item.rosterStatus === 'inactive').length
    };
    const filtered = allItems.filter((creator) => {
      // Apply user preference to the complete canonical identity range, before
      // pagination. It is not a work like, collection, or task priority.
      if (preference && creator.preference !== preference) return false;
      if (label && !creator.galleryLabels.includes(label)) return false;
      if (contentRating === 'inactive') {
        if (creator.rosterStatus !== 'inactive') return false;
      } else {
        if (creator.rosterStatus === 'inactive') return false;
        if (contentRating === 'unlinked' && creator.linkStatus !== 'unlinked') return false;
        if (contentRating === 'unclassified' && (creator.linkStatus !== 'linked' || creator.contentRating !== null)) return false;
        if ((contentRating === 'R15' || contentRating === 'R18') && creator.contentRating !== contentRating) return false;
      }
      if (!normalizedQuery) return true;
      if ([creator.name, creator.canonicalName, ...creator.aliases, ...creator.folderNames]
        .some(value => value?.toLocaleLowerCase().includes(normalizedQuery))) return true;
      // Match the same name variants as Explore. A physical folder name is not an alias.
      if (!identityTerm || !creator.canonicalName) return false;
      return [creator.canonicalName, ...creator.aliases]
        .some(value => normalizeCreatorIdentity(value).includes(identityTerm));
    });
    const offset = (page - 1) * limit;
    const pageSlice = hydrateCosGalleryCreatorCovers(filtered.slice(offset, offset + limit));
    return {
      items: pageSlice.map(creator => presentGalleryCreator(creator, includePreference)),
      page,
      limit,
      total: filtered.length,
      hasMore: offset + limit < filtered.length,
      summary
    };
  },

  updateCreatorContentRating(id: number, contentRating: 'R15' | 'R18' | null) {
    // This legacy route has always received a physical Folder ID. Keep that
    // contract intact; canonical-creator APIs use their own explicit routes.
    const canonical = new ManagedCreatorService().updateFolderRating(id, { contentRating });
    return buildCosGalleryIdentityItems().find(creator =>
      creator.identityType === 'creator' && creator.id === canonical.id
    ) ?? null;
  },

  getCanonicalCreator(id: number, includePreference = false) {
    if (!storageService.getState().libraryAvailable) return null;
    const creator = buildCosGalleryIdentityItems(id)[0];
    return creator ? {
      ...presentGalleryCreator(creator, includePreference),
      ...canonicalCreatorGalleryRepository.getVisibleMediaSummary(id),
      unavailablePrimaryWorks: canonicalCreatorGalleryRepository.listPrimaryCopies(id)
        .filter(copy => copy.indexedAvailable !== 1)
        .map(copy => ({ workId: copy.workId, postId: copy.postId, title: copy.title,
          reason: '主副本未索引或不可用，未自动切换其他副本' }))
    } : null;
  },

  getCanonicalCreatorWorks(
    id: number,
    page: number,
    limit: number,
    mediaType?: MediaType,
    includePreference = false
  ) {
    const creator = this.getCanonicalCreator(id, includePreference);
    if (!creator) return null;
    const total = canonicalCreatorGalleryRepository.countVisibleWorks(id, mediaType);
    const items = canonicalCreatorGalleryRepository.listVisibleWorks(
      id,
      page,
      limit,
      getDefaultFolderImageOrder(),
      mediaType
    );
    const parentNames = preloadParentFolderDisplayNames(items.map((item) => item.folderPath));
    return {
      creator,
      ...buildPaginatedPayload(items.map(item => mapCanonicalWorkSummary(item, parentNames)), page, limit, total)
    };
  },

  getPostSummary(postId: number) {
    if (!storageService.getState().libraryAvailable) return null;
    const summary = postRepository.getVisiblePostSummary(postId);
    return summary ? mapCanonicalWorkSummary(summary) : null;
  },

  getPostMedia(postId: number) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const result = postRepository.getReadablePostMedia(postId);
    if (!result) {
      return null;
    }

    const mediaItems = mapPostMediaItems(result.mediaItems);
    return {
      id: result.id,
      itemCount: mediaItems.length,
      mediaItems
    };
  },

  getCanonicalCreatorWork(
    id: number,
    postId: number,
    mediaType?: MediaType,
    options: { includeAdminFields?: boolean } = {}
  ) {
    if (!storageService.getState().libraryAvailable || !canonicalCreatorGalleryRepository.ownsVisiblePost(id, postId)) return null;
    const includeAdminFields = options.includeAdminFields ?? true;
    const rawDetail = this.getImageDetail(postId, mediaType, { includeAdminFields, skipWorkIdentity: true });
    if (!rawDetail) return null;
    const {
      resolvedWorkId: _discardResolvedWorkId,
      resolvedCreatorId: _discardResolvedCreatorId,
      workTags: _discardWorkTags,
      ...baseDetail
    } = rawDetail as typeof rawDetail & {
      resolvedWorkId?: number;
      resolvedCreatorId?: number;
      workTags?: unknown;
    };

    let canonicalWorkId: number | null = null;
    let hasExplicitAssociation = false;
    try {
      const conn = databaseManager.connection;
      const hasRemovalsTable = tableExists(conn, 'work_removals');
      const hasVolumeId =
        tableHasColumn(conn, 'folders', 'volume_id') &&
        tableHasColumn(conn, 'archive_catalog_local_creator_folders', 'volume_id');
      const hasRemovalExpr = hasRemovalsTable
        ? 'CASE WHEN lw.work_id IS NOT NULL AND EXISTS (SELECT 1 FROM work_removals wr WHERE wr.work_id = lw.work_id) THEN 1 ELSE 0 END'
        : '0';
      const explicitRows = conn
        .prepare(
          `SELECT lw.id AS localWorkId,
                  lw.work_id AS workId,
                  lw.is_active AS localWorkActive,
                  lw.match_status AS localWorkMatchStatus,
                  w.creator_id AS workCreatorId,
                  f.creator_id AS folderCreatorId,
                  f.is_active AS folderActive,
                  f.match_status AS folderMatchStatus,
                  f.gallery_folder_id AS galleryFolderId,
                  p.folder_id AS postFolderId,
                  pf.role AS postFolderRole,
                  ${hasVolumeId ? 'f.volume_id AS folderVolumeId, pf.volume_id AS postFolderVolumeId,' : ''}
                  ${hasRemovalExpr} AS hasRemoval
           FROM archive_catalog_local_works lw
           JOIN posts p ON p.id = lw.post_id
           JOIN folders pf ON pf.id = p.folder_id
           LEFT JOIN archive_catalog_works w ON w.id = lw.work_id
           LEFT JOIN archive_catalog_local_creator_folders f ON f.id = lw.local_creator_folder_id
           WHERE lw.post_id = ?
           LIMIT 2`
        )
        .all(postId) as Array<{
        localWorkId: number;
        workId: number | null;
        localWorkActive: number;
        localWorkMatchStatus: string;
        workCreatorId: number | null;
        folderCreatorId: number | null;
        folderActive: number | null;
        folderMatchStatus: string | null;
        galleryFolderId: number | null;
        postFolderId: number;
        postFolderRole: string;
        folderVolumeId?: number | null;
        postFolderVolumeId?: number | null;
        hasRemoval: number;
      }>;
      if (explicitRows.length > 0) {
        hasExplicitAssociation = true;
        if (explicitRows.length === 1) {
          const row = explicitRows[0]!;
          const volumeMatches = !hasVolumeId || Number(row.folderVolumeId) === Number(row.postFolderVolumeId);
          if (
            row.workId !== null &&
            Number.isInteger(row.workId) &&
            row.workId > 0 &&
            Number(row.localWorkActive) === 1 &&
            row.localWorkMatchStatus === 'matched' &&
            Number(row.workCreatorId) === id &&
            Number(row.folderCreatorId) === id &&
            Number(row.folderActive) === 1 &&
            row.folderMatchStatus === 'matched' &&
            row.galleryFolderId !== null &&
            Number(row.galleryFolderId) === Number(row.postFolderId) &&
            row.postFolderRole === 'normal' &&
            volumeMatches &&
            Number(row.hasRemoval) === 0
          ) {
            canonicalWorkId = row.workId;
          }
        }
      }
    } catch {
      canonicalWorkId = null;
      hasExplicitAssociation = true;
    }

    // Single final verified resolution:
    // - If an explicit `lw.post_id` row exists and fails verification, halt tag editing (`resolvedWorkId = null`)
    //   without leaking any earlier resolution or falling back to legacy path projection.
    // - If no explicit `lw.post_id` row exists (valid legacy `post_id IS NULL` direct link), resolve once via projection.
    let resolvedWorkId: number | null = canonicalWorkId;
    if (!hasExplicitAssociation && resolvedWorkId === null) {
      const identity = workTagService.resolvePostWorkIdentity(postId);
      if (identity && identity.creatorId === id) {
        resolvedWorkId = identity.workId;
      }
    }
    const workTags =
      resolvedWorkId !== null
        ? workTagService.getTagsForWork(resolvedWorkId, { includeAdminFields }).activeTags
        : [];
    return {
      ...baseDetail,
      ...(canonicalWorkId !== null ? { canonicalWorkId } : {}),
      canonicalWorkRemovable: canonicalWorkId !== null,
      ...(resolvedWorkId !== null ? { resolvedWorkId, resolvedCreatorId: id } : {}),
      workTags,
      sortTimestamp: canonicalCreatorGalleryRepository.effectiveSortTimestamp(postId) ?? baseDetail.sortTimestamp
    };
  },

  getCosGalleryWorks(
    page: number,
    limit: number,
    contentRating?: 'R15' | 'R18',
    query?: string
  ) {
    if (!storageService.getState().libraryAvailable) {
      return { items: [], page, limit, total: 0, hasMore: false };
    }

    const total = postRepository.countCosGalleryWorks(contentRating, query);
    const items = postRepository.listCosGalleryWorks(page, limit, contentRating, query);
    return buildPaginatedPayload(mapFeedItems(items), page, limit, total);
  },

  getFeed(
    page: number,
    limit: number,
    mode: FeedMode = 'random',
    randomSeed?: number,
    options: { mediaPreviewLimit?: number; fullMedia?: boolean } = {}
  ) {
    if (!storageService.getState().libraryAvailable) {
      return {
        mode,
        items: [],
        page,
        limit,
        total: 0,
        hasMore: false
      };
    }

    const DEFAULT_FEED_MEDIA_PREVIEW_LIMIT = 3;
    const maxItemsPerPost = options.fullMedia
      ? undefined
      : options.mediaPreviewLimit !== undefined
        ? options.mediaPreviewLimit
        : DEFAULT_FEED_MEDIA_PREVIEW_LIMIT;

    if (mode === 'random') {
      const total = imageRepository.countFeed();
      const seed = Number.isFinite(randomSeed)
        ? Number(randomSeed)
        : Number(new Date().toISOString().slice(0, 10).replaceAll('-', ''));

      return {
        mode,
        ...buildPaginatedPayload(
          mapFeedItems(imageRepository.listRandom(page, limit, seed, { mediaPreviewLimit: maxItemsPerPost })),
          page,
          limit,
          total
        )
      };
    }

    if (mode === 'rediscover') {
      const cutoffTimestamp = Date.now() - REDISCOVER_MIN_AGE_MS;
      const total = imageRepository.countRediscover(cutoffTimestamp);
      const rawItems = listDiversifiedModeItems(total, page, limit, (offset, batchLimit) =>
        imageRepository.listRediscoverCandidates(offset, batchLimit, cutoffTimestamp, { hydrateMedia: false })
      );
      const items = postRepository.hydratePostItems(
        rawItems,
        maxItemsPerPost !== undefined ? { maxItemsPerPost } : undefined
      );

      return {
        mode,
        ...buildPaginatedPayload(mapFeedItems(items), page, limit, total)
      };
    }

    const total = imageRepository.countFeed();
    const offset = (page - 1) * limit;
    const items = imageRepository.listRecentCandidates(offset, limit, { mediaPreviewLimit: maxItemsPerPost });

    return {
      mode,
      ...buildPaginatedPayload(mapFeedItems(items), page, limit, total)
    };
  },

  getReels(
    page: number,
    limit: number,
    mode: ReelsFeedMode = 'recommended',
    seed?: number,
    signals: ReelAffinitySignals = {},
    cursor?: string,
    orientation: ReelsOrientation = 'all'
  ) {
    if (!storageService.getState().libraryAvailable) {
      return {
        mode,
        orientation,
        items: [],
        page,
        limit,
        total: 0,
        hasMore: false,
        nextCursor: null
      };
    }

    if (page > 1 && !cursor) throw new ReelQueueExpiredError();
    const payload = readReelPage({
      database: databaseManager.connection,
      key: JSON.stringify([
        appConfig.galleryRoot,
        mode,
        orientation,
        seed ?? null,
        signals.lastOpenedFolderSlug ?? null,
        signals.recentOpenedFolderSlugs ?? []
      ]),
      cursor,
      limit,
      build: () => {
        const candidates = imageRepository.listVisibleVideoCandidates(orientation);
        if (mode === 'recent') return candidates;
        const sessionSeed = Number.isFinite(seed)
          ? Number(seed)
          : Number(new Date().toISOString().slice(0, 10).replaceAll('-', ''));
        return mode === 'random'
          ? shuffleReelCandidates(candidates, sessionSeed)
          : buildReelQueue(
              candidates,
              sessionSeed,
              signals,
              orientation === 'landscape' ? { targetAspectRatio: LANDSCAPE_REEL_ASPECT_RATIO } : undefined
            );
      },
      read: ids => imageRepository.listVisibleVideoCandidatesByIds(ids, orientation)
    });
    const parentNames = preloadParentFolderDisplayNames(payload.items.map((item) => item.folderPath));
    return {
      mode,
      orientation,
      ...payload,
      page,
      limit,
      items: payload.items.map((item) => mapReelCandidate(item, parentNames))
    };
  },

  getReelByMediaId(mediaId: number): ReelItem | null {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const candidate = imageRepository.listVisibleVideoCandidatesByIds([mediaId])[0];
    return candidate ? mapReelCandidate(candidate) : null;
  },

  searchMedia(
    query: string,
    page: number,
    limit: number,
    options: {
      mediaPreviewLimit?: number;
      fullMedia?: boolean;
      filters?: WorkDiscoveryFilterInput;
      includeAdminFields?: boolean;
    } = {}
  ) {
    if (!storageService.getState().libraryAvailable) {
      return {
        items: [] as SearchFeedImage[],
        page,
        limit,
        total: 0,
        hasMore: false
      };
    }

    const normalizedQuery = query.trim();
    const filters = options.filters;
    const hasFilters = Boolean(
      filters &&
        ((filters.tagSlugsAll && filters.tagSlugsAll.length > 0) ||
          (filters.tagIdsAll && filters.tagIdsAll.length > 0) ||
          (filters.tagSlugsAny && filters.tagSlugsAny.length > 0) ||
          (filters.tagIdsAny && filters.tagIdsAny.length > 0) ||
          (filters.tagSlugsExclude && filters.tagSlugsExclude.length > 0) ||
          (filters.tagIdsExclude && filters.tagIdsExclude.length > 0) ||
          (filters.creatorGalleryLabels && filters.creatorGalleryLabels.length > 0) ||
          filters.contentRating !== undefined ||
          filters.hasVideo !== undefined ||
          (filters.creatorIds && filters.creatorIds.length > 0) ||
          filters.creatorPreference !== undefined)
    );

    if (normalizedQuery.length === 0 && !hasFilters) {
      return {
        items: [] as SearchFeedImage[],
        page,
        limit,
        total: 0,
        hasMore: false
      };
    }

    // Search cards render cover + count + optional deep-match badge; full mediaItems load on demand via /api/posts/:id.
    const DEFAULT_SEARCH_MEDIA_PREVIEW_LIMIT = 0;
    const maxItemsPerPost = options.fullMedia
      ? undefined
      : options.mediaPreviewLimit !== undefined
        ? options.mediaPreviewLimit
        : DEFAULT_SEARCH_MEDIA_PREVIEW_LIMIT;

    let total = 0;
    let items: ReturnType<typeof postRepository.searchVisiblePosts>['items'] = [];
    // Public/viewer requests must neither populate nor probe the administrator's last search.
    const reuseRanking = options.includeAdminFields === true;

    if (hasFilters && filters) {
      const discovery = workTagService.discoverVisiblePosts(
        normalizedQuery.length > 0 ? { ...filters, skipSort: true } : filters
      );
      if (normalizedQuery.length === 0) {
        total = discovery.total;
        const offset = (page - 1) * limit;
        const pageIds = discovery.orderedPostIds.slice(offset, offset + limit);
        items = postRepository.hydrateSearchPostsByIds(pageIds, { mediaPreviewLimit: maxItemsPerPost });
      } else if (discovery.allowedPostIds.size > 0) {
        const result = postRepository.searchVisiblePosts(normalizedQuery, page, limit, {
          mediaPreviewLimit: maxItemsPerPost,
          reuseRanking,
          restrictToPostIds: discovery.allowedPostIds
        });
        total = result.total;
        items = result.items;
      }
    } else {
      const result = postRepository.searchVisiblePosts(normalizedQuery, page, limit, {
        reuseRanking,
        mediaPreviewLimit: maxItemsPerPost
      });
      total = result.total;
      items = result.items;
    }

    const postIds = items.map((item) => item.id);
    const includeAdminFields = options.includeAdminFields ?? true;
    const tagsByPostId = workTagService.getActiveTagsForPosts(postIds, { includeAdminFields });

    const mappedItems = mapFeedItems(items).map((mapped, index): SearchFeedImage => {
      const source = items[index];
      const mediaCount = source?.mediaCount ?? mapped.itemCount ?? 0;
      const imageCount = source?.imageCount ?? (mapped.mediaType === 'image' ? mediaCount : 0);
      const videoCount = source?.videoCount ?? (mapped.mediaType === 'video' ? mediaCount : 0);
      const hasVideo = source?.hasVideo ?? videoCount > 0;
      const identity = workTagService.resolvePostWorkIdentity(mapped.id);
      const workTags = tagsByPostId.get(mapped.id);
      const base: SearchFeedImage = {
        ...mapped,
        mediaCount,
        imageCount,
        videoCount,
        hasVideo,
        ...(identity ? { resolvedWorkId: identity.workId, resolvedCreatorId: identity.creatorId } : {}),
        ...(workTags && workTags.length > 0 ? { workTags } : {})
      };
      if (source?.matchedMediaId !== undefined && source.matchedMediaIndex !== undefined) {
        return {
          ...base,
          matchedMediaId: source.matchedMediaId,
          matchedMediaIndex: source.matchedMediaIndex
        };
      }
      return base;
    });

    return buildPaginatedPayload(mappedItems, page, limit, total);
  },

  hydrateSmartCollectionPosts(
    orderedPostIds: readonly number[],
    page: number,
    limit: number,
    options: {
      mediaPreviewLimit?: number;
      fullMedia?: boolean;
      includeAdminFields?: boolean;
    } = {}
  ) {
    if (!storageService.getState().libraryAvailable) {
      return {
        items: [] as SearchFeedImage[],
        page,
        limit,
        total: 0,
        hasMore: false
      };
    }

    const total = orderedPostIds.length;
    if (total === 0) {
      return buildPaginatedPayload([] as SearchFeedImage[], page, limit, 0);
    }

    const DEFAULT_SEARCH_MEDIA_PREVIEW_LIMIT = 0;
    const maxItemsPerPost = options.fullMedia
      ? undefined
      : options.mediaPreviewLimit !== undefined
        ? options.mediaPreviewLimit
        : DEFAULT_SEARCH_MEDIA_PREVIEW_LIMIT;

    const offset = (page - 1) * limit;
    const pageIds = orderedPostIds.slice(offset, offset + limit);
    const items = postRepository.hydrateSearchPostsByIds(pageIds, { mediaPreviewLimit: maxItemsPerPost });
    const postIds = items.map((item) => item.id);
    const includeAdminFields = options.includeAdminFields ?? true;
    const tagsByPostId = workTagService.getActiveTagsForPosts(postIds, { includeAdminFields });

    const mappedItems = mapFeedItems(items).map((mapped, index): SearchFeedImage => {
      const source = items[index];
      const mediaCount = source?.mediaCount ?? mapped.itemCount ?? 0;
      const imageCount = source?.imageCount ?? (mapped.mediaType === 'image' ? mediaCount : 0);
      const videoCount = source?.videoCount ?? (mapped.mediaType === 'video' ? mediaCount : 0);
      const hasVideo = source?.hasVideo ?? videoCount > 0;
      const identity = workTagService.resolvePostWorkIdentity(mapped.id);
      const workTags = tagsByPostId.get(mapped.id);
      return {
        ...mapped,
        mediaCount,
        imageCount,
        videoCount,
        hasVideo,
        ...(identity ? { resolvedWorkId: identity.workId, resolvedCreatorId: identity.creatorId } : {}),
        ...(workTags && workTags.length > 0 ? { workTags } : {})
      };
    });

    return buildPaginatedPayload(mappedItems, page, limit, total);
  },

  listMoments() {
    if (!storageService.getState().libraryAvailable) {
      return {
        railKind: 'moments' as FeedRailKind,
        railTitle: 'Moments',
        railDescription: 'Memory capsules shaped by real capture dates from your library.',
        railSingularLabel: 'Moment',
        items: []
      };
    }

    const { rail } = getSelectedFeedRail(new Date());
    return {
      railKind: rail.kind,
      railTitle: rail.title,
      railDescription: rail.description,
      railSingularLabel: rail.singularLabel,
      items: rail.capsules
    };
  },

  getMomentFeed(id: string, page: number, limit: number) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const now = new Date();
    const { rail, definition: selectedDefinition } = getSelectedFeedRail(now);
    const capsule = rail.capsules.find((entry) => entry.id === id);

    if (!capsule) {
      return null;
    }

    const definition = selectedDefinition.capsules.find(
      (entry) => entry.id === id
    );
    if (!definition) {
      return null;
    }

    const total = capsule.imageCount;

    return {
      railKind: rail.kind,
      railTitle: rail.title,
      railDescription: rail.description,
      railSingularLabel: rail.singularLabel,
      moment: capsule,
      ...buildPaginatedPayload(mapFeedItems(postRepository.hydratePostItems(definition.list(page, limit))), page, limit, total)
    };
  },

  listFolders() {
    if (!storageService.getState().libraryAvailable) {
      return [];
    }

    const folderIdentities = new Map<number, PreloadedFolderCanonicalCreator>();
    if (appConfig.cosGalleryMode) {
      const uniqueCreators = canonicalCreatorGalleryRepository.listUniqueFolderCreators();
      if (uniqueCreators.length > 0) {
        const aliasesByCreator = new Map<number, string[]>();
        for (const row of canonicalCreatorGalleryRepository.listAliases()) {
          const aliases = aliasesByCreator.get(row.creatorId) ?? [];
          if (!aliases.includes(row.alias)) {
            aliases.push(row.alias);
          }
          aliasesByCreator.set(row.creatorId, aliases);
        }
        for (const entry of uniqueCreators) {
          folderIdentities.set(entry.folderId, {
            canonicalCreatorId: entry.creatorId,
            canonicalCreatorName: entry.canonicalName,
            creatorAliases: aliasesByCreator.get(entry.creatorId) ?? []
          });
        }
      }
    }

    const summaries = folderRepository.getAllSummaries();
    const parentNames = preloadParentFolderDisplayNames(summaries.map((folder) => folder.folder_path));
    return summaries.map(folder =>
      buildFolderSummary(folder, folderIdentities.get(folder.id) ?? EMPTY_FOLDER_CANONICAL_CREATOR, parentNames)
    );
  },

  listPlaces() {
    if (!storageService.getState().libraryAvailable) {
      return [];
    }

    return placeRepository.list().map((place) => ({
      ...placeResolutionService.placeDetail(place, place.post_count)
    }));
  },

  getPlaceBySlug(slug: string) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const place = placeRepository.getBySlug(slug);
    if (!place) {
      return null;
    }

    return placeResolutionService.placeDetail(place, placeRepository.countVisibleImages(place.id));
  },

  getPlaceImages(slug: string, page: number, limit: number, mediaType?: MediaType) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const place = placeRepository.getBySlug(slug);
    if (!place) {
      return null;
    }

    const total = placeRepository.countVisibleImages(place.id, mediaType);

    return {
      place: placeResolutionService.placeDetail(place, total),
      items: imageRepository.listPlaceImages(place.id, page, limit, mediaType).map((image) => mapFeedImage(image)),
      page,
      limit,
      total,
      hasMore: page * limit < total
    };
  },

  getFolderBySlug(slug: string) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const folder = folderRepository.getSummaryBySlug(slug);
    if (!folder) {
      return null;
    }

    return buildFolderSummary(folder);
  },

  getSharedFolderBySlug(slug: string) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const folder = folderRepository.getSummaryBySlug(slug);
    if (!folder) {
      return null;
    }

    return buildSharedFolderSummary(folder);
  },

  updateFolderMetadata(slug: string, name: string, description: string | null) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    folderRepository.updateMetadata(slug, name, description);
    const folder = folderRepository.getSummaryBySlug(slug);
    if (!folder) {
      return null;
    }

    return buildFolderSummary(folder);
  },

  updateImageCaption(id: number, caption: string | null, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || post.is_deleted || post.is_trashed) {
      return null;
    }

    const defaultFolderImageOrder = getDefaultFolderImageOrder();
    const existing = imageRepository.getImageDetail(post.id, undefined, false, defaultFolderImageOrder);
    if (!existing) {
      return null;
    }

    postRepository.updateCaption(post.id, caption);

    const updated = imageRepository.getImageDetail(post.id, undefined, false, defaultFolderImageOrder);
    return updated ? mapImageDetail(updated) : null;
  },

  updatePostContentRating(id: number, contentRating: 'R15' | 'R18') {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const post = postRepository.findById(id);
    if (!post || post.is_deleted || post.is_trashed) {
      return null;
    }

    const updated = postRepository.updateContentRating(id, contentRating);
    return updated ? { id: updated.id, contentRating: updated.content_rating } : null;
  },

  setFolderAvatar(slug: string, imageId: number) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const folder = folderRepository.getNormalBySlug(slug);
    if (!folder) {
      return null;
    }

    const image = imageRepository.getById(imageId);
    const imageFolder = image ? folderRepository.getById(image.folder_id) : undefined;
    const belongsToFolder = image?.folder_id === folder.id || (
      imageFolder?.role === 'carousel_source' && imageFolder.carousel_owner_folder_id === folder.id
    );
    if (!image || !belongsToFolder || image.is_deleted !== 0 || image.is_trashed !== 0) {
      return null;
    }

    folderRepository.setAvatar(folder.id, imageId, 'manual');
    return true;
  },

  getFolderStories(slug: string) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const folder = folderRepository.getSummaryBySlug(slug);
    if (!folder) {
      return null;
    }

    return buildFolderStoryRail(folder);
  },

  getFolderStoryFeed(slug: string, storyId: string, page: number, limit: number) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const folder = folderRepository.getSummaryBySlug(slug);
    if (!folder) {
      return null;
    }

    const rail = buildFolderStoryRail(folder);
    const capsule = rail.items.find((entry) => entry.id === storyId);
    if (!capsule) {
      return null;
    }

    const ownerFolder = buildFolderSummary(folder);
    if (storyId === FALLBACK_AVATAR_STORY_ID) {
      const fallbackFeed = listFallbackAvatarStoryItems(ownerFolder, page, limit);

      return {
        railKind: 'stories' as const,
        railTitle: rail.railTitle,
        railDescription: rail.railDescription,
        railSingularLabel: rail.railSingularLabel,
        story: capsule,
        ...buildPaginatedPayload(fallbackFeed.items, page, limit, fallbackFeed.total)
      };
    }

    const storyFolder = folderRepository.getOwnedStoryFolderBySlug(folder.id, storyId);
    if (!storyFolder) {
      return null;
    }

    const total = imageRepository.countStoryMediaByFolder(storyFolder.id);
    const items = imageRepository
      .listStoryFolderImages(storyFolder.id, page, limit)
      .map((image) => mapFeedImageForOwnerFolder(image, ownerFolder));

    return {
      railKind: 'stories' as const,
      railTitle: rail.railTitle,
      railDescription: rail.railDescription,
      railSingularLabel: rail.railSingularLabel,
      story: capsule,
      ...buildPaginatedPayload(items, page, limit, total)
    };
  },

  getFolderImages(slug: string, page: number, limit: number, mediaType?: MediaType) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const folder = folderRepository.getSummaryBySlug(slug);
    if (!folder) {
      return null;
    }

    const total = imageRepository.countVisibleByFolder(folder.id, mediaType);
    const defaultFolderImageOrder = getDefaultFolderImageOrder();

    const rawItems = imageRepository.listFolderImages(folder.id, page, limit, mediaType, defaultFolderImageOrder);
    return {
      folder: buildFolderSummary(folder),
      items: mapFeedItems(rawItems),
      page,
      limit,
      total,
      hasMore: page * limit < total
    };
  },

  getSharedFolderImages(slug: string, page: number, limit: number, mediaType?: MediaType) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const folder = folderRepository.getSummaryBySlug(slug);
    if (!folder) {
      return null;
    }

    const total = imageRepository.countVisibleByFolder(folder.id, mediaType);
    const defaultFolderImageOrder = getDefaultFolderImageOrder();

    return {
      folder: buildSharedFolderSummary(folder),
      items: imageRepository
        .listFolderImages(folder.id, page, limit, mediaType, defaultFolderImageOrder)
        .map((image) => mapSharedFeedImage(image)),
      page,
      limit,
      total,
      hasMore: page * limit < total
    };
  },

  getImageDetail(
    id: number,
    mediaType?: MediaType,
    options: { isLegacyImageAlias?: boolean; includeAdminFields?: boolean; skipWorkIdentity?: boolean } = {}
  ) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || post.is_deleted || post.is_trashed) {
      return null;
    }

    const defaultFolderImageOrder = getDefaultFolderImageOrder();
    let detail = imageRepository.getImageDetail(post.id, mediaType, false, defaultFolderImageOrder);
    if (!detail) {
      const avatarDetail = imageRepository.getImageDetail(post.id, mediaType, true, defaultFolderImageOrder);
      const matchesFolderAvatar = Boolean(
        avatarDetail &&
          avatarDetail.folderAvatarImageId != null &&
          avatarDetail.mediaItems?.some((item) => item.imageId === avatarDetail.folderAvatarImageId)
      );
      if (avatarDetail && matchesFolderAvatar) {
        detail = avatarDetail;
      }
    }

    if (!detail) {
      return null;
    }

    const mapped = mapImageDetail(detail);
    if (options.skipWorkIdentity) {
      return mapped;
    }
    const identity = workTagService.resolvePostWorkIdentity(post.id);
    if (!identity) {
      return mapped;
    }
    const includeAdminFields = options.includeAdminFields ?? true;
    const workTags = workTagService.getTagsForWork(identity.workId, { includeAdminFields }).activeTags;
    return {
      ...mapped,
      resolvedWorkId: identity.workId,
      resolvedCreatorId: identity.creatorId,
      workTags
    };
  },

  getSharedImageDetail(id: number, mediaType?: MediaType, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || post.is_deleted || post.is_trashed) {
      return null;
    }

    const defaultFolderImageOrder = getDefaultFolderImageOrder();
    const detail = imageRepository.getImageDetail(post.id, mediaType, false, defaultFolderImageOrder);
    if (!detail) {
      return null;
    }

    return mapSharedImageDetail(detail);
  },

  getShareDerivativeImage(id: number): ImageRecord | null {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const image = imageRepository.getById(id);
    if (!image || image.is_deleted || image.is_trashed) {
      return null;
    }

    const folder = folderRepository.getById(image.folder_id);
    if (!folder) {
      return null;
    }

    if (folder.role === 'normal') return image;
    if (folder.role === 'carousel_source' && folder.carousel_owner_folder_id) {
      return { ...image, folder_id: folder.carousel_owner_folder_id };
    }
    return null;
  },

  getPlacesStatus() {
    return geodataService.getStatus();
  },

  async preparePlacesGeodata() {
    return geodataService.prepare();
  },

  rebuildPlaces() {
    return placeResolutionService.rebuildAssignments();
  },

  getTrashImages(page: number, limit: number) {
    if (!storageService.getState().libraryAvailable) {
      return {
        items: [],
        page,
        limit,
        total: 0,
        hasMore: false
      };
    }

    const total = imageRepository.countTrashed();
    const volumeLookup = createPreloadedVolumeLookup();
    const items = imageRepository
      .listTrashed(page, limit)
      .map((image) => mapTrashImage(image as IndexedTrashImage, volumeLookup));

    return buildTrashPaginatedPayload(items, page, limit, total);
  },

  getCollections() {
    if (!storageService.getState().libraryAvailable) {
      return {
        items: []
      };
    }
    const volumeLookup = createPreloadedVolumeLookup();
    const summaries = collectionRepository.listSummaries();
    const preloadedCovers = preloadCollectionPostCovers(summaries);
    return {
      items: summaries.map((collection) => mapCollectionSummary(collection, volumeLookup, preloadedCovers))
    };
  },

  getCollectionImages(slug: string, page: number, limit: number) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const collection = collectionRepository.getBySlug(slug);
    if (!collection) {
      return null;
    }

    const total = collectionRepository.countImages(slug);

    return {
      collection: mapCollectionSummary(
        collectionRepository.listSummaries().find((entry) => entry.slug === slug) ?? {
          ...collection,
          item_count: total,
          cover_image_id: null,
          cover_thumbnail_path: null,
          preview_image_ids: null,
          cover_post_id: null,
          preview_post_ids: null
        }
      ),
      ...buildPaginatedPayload(
        collectionRepository.listImages(slug, page, limit).map((image) => mapFeedImage(image)),
        page,
        limit,
        total
      )
    };
  },

  getImageCollections(id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || post.is_deleted || post.is_trashed) {
      return null;
    }
    const volumeLookup = createPreloadedVolumeLookup();
    const memberships = collectionRepository.listMembershipsForImage(post.id);
    const preloadedCovers = preloadCollectionPostCovers(memberships);
    return {
      imageId: post.id,
      isSaved: collectionRepository.isImageSaved(post.id),
      items: memberships.map((collection) => mapCollectionMembership(collection, volumeLookup, preloadedCovers))
    };
  },

  createCollection(name: string) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const collection = collectionRepository.create(name);
    const summary = collectionRepository.listSummaries().find((entry) => entry.id === collection.id);
    return summary ? mapCollectionSummary(summary) : null;
  },

  updateCollection(slug: string, name: string) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const collection = collectionRepository.updateName(slug, name);
    if (!collection) {
      return null;
    }

    const summary = collectionRepository.listSummaries().find((entry) => entry.id === collection.id);
    return summary ? mapCollectionSummary(summary) : null;
  },

  deleteCollection(slug: string) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const summary = collectionRepository.listSummaries().find((entry) => entry.slug === slug);
    if (!summary) {
      return null;
    }

    const deleted = collectionRepository.delete(slug);
    if (!deleted) {
      return null;
    }

    return mapCollectionSummary(summary);
  },

  saveImage(id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || post.is_deleted || post.is_trashed || isCoverPost(post.id)) {
      return null;
    }

    const collection = collectionRepository.saveToDefault(post.id);
    const summary = collectionRepository.listSummaries().find((entry) => entry.id === collection.id);

    return {
      id: post.id,
      imageId: post.id,
      isSaved: collectionRepository.isImageSaved(post.id),
      collection: summary ? mapCollectionSummary(summary) : undefined
    };
  },

  unsaveImage(id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || post.is_deleted || post.is_trashed || isCoverPost(post.id)) {
      return null;
    }

    collectionRepository.unsaveEverywhere(post.id);

    return {
      id: post.id,
      imageId: post.id,
      isSaved: false
    };
  },

  addImageToCollection(slug: string, id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || post.is_deleted || post.is_trashed || isCoverPost(post.id)) {
      return null;
    }

    const collection = slug === collectionConstants.defaultCollectionSlug
      ? collectionRepository.saveToDefault(post.id)
      : collectionRepository.addImage(slug, post.id);
    if (!collection) {
      return null;
    }

    const summary = collectionRepository.listSummaries().find((entry) => entry.id === collection.id);

    return {
      id: post.id,
      imageId: post.id,
      isSaved: true,
      collection: summary ? mapCollectionSummary(summary) : undefined
    };
  },

  removeImageFromCollection(slug: string, id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || post.is_deleted || post.is_trashed || isCoverPost(post.id)) {
      return null;
    }

    const collection = collectionRepository.getBySlug(slug);
    if (!collection) {
      return null;
    }

    if (collection.is_default === 1) {
      collectionRepository.unsaveEverywhere(post.id);
      return {
        id: post.id,
        imageId: post.id,
        isSaved: false
      };
    }

    collectionRepository.removeImage(slug, post.id);
    const summary = collectionRepository.listSummaries().find((entry) => entry.id === collection.id);

    return {
      id: post.id,
      imageId: post.id,
      isSaved: collectionRepository.isImageSaved(post.id),
      collection: summary ? mapCollectionSummary(summary) : undefined
    };
  },

  getLikes() {
    if (!storageService.getState().libraryAvailable) {
      return {
        items: []
      };
    }

    return {
      items: mapFeedItems(likeRepository.listLikedImages())
    };
  },

  likeImage(id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || post.is_deleted || post.is_trashed || isCoverPost(post.id)) {
      return null;
    }

    likeRepository.upsert(post.id);

    return {
      id: post.id,
      liked: true
    };
  },

  unlikeImage(id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!storageService.getState().libraryAvailable) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || post.is_deleted || post.is_trashed || isCoverPost(post.id)) {
      return null;
    }

    likeRepository.remove(post.id);

    return {
      id: post.id,
      liked: false
    };
  },

  trashImage(id: number, options: { isLegacyImageAlias?: boolean } = {}, expected?: LegacyPostTarget) {
    const storageState = storageService.getState();
    if (!storageState.libraryAvailable && !storageState.offlineReadOnlyMode) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (expected && post?.id !== expected.post.id) throw targetChanged();
    if (!post || post.is_deleted) {
      return null;
    }

    const folder = folderRepository.getById(post.folder_id);
    if (!folder) {
      return null;
    }

    // HIGH-1: Enforce live volume availability & writability barrier (blocks offline_preserved,
    // disabled/frozen #3=A, read_only_archive, identity/topology blocked, and all-offline read-only).
    const db = databaseManager.connection;
    const volumeId = folder.volume_id ?? volumeResolver.getVolumeIdForFolder(folder.id, db);
    assertVolumeWritableForCommitSync(db, volumeId);

    const target = expected ?? requireCurrentTarget(db, post.id, undefined, options.isLegacyImageAlias ? id : undefined);
    if (post.is_trashed === 0) {
      runInWriteTransaction(db, 'legacy_trash_post', () => {
        imageRepository.moveToTrash(post.id, undefined, target);
        folderRepository.syncAvatarSelection(post.folder_id);
      });
      invalidateGalleryStatisticsCache();
    } else {
      assertLegacyPostRemovalAllowed(post.id, target);
    }

    return {
      id: post.id,
      folderSlug: folder.slug
    };
  },

  async trashImageLocked(id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    const initial = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!initial || initial.is_deleted) return null;
    const expected = requireCurrentTarget(databaseManager.connection, initial.id, undefined, options.isLegacyImageAlias ? id : undefined);
    return maintenanceOperationLock.runExclusive(() =>
      runWithAdmissionBarrier(databaseManager.connection, async () => {
        const storageState = storageService.getState();
        if (!storageState.libraryAvailable && !storageState.offlineReadOnlyMode) {
          return null;
        }
        const post = resolvePostRecord(id, options.isLegacyImageAlias);
        if (!post || post.id !== initial.id || post.is_deleted) throw targetChanged();
        const db = databaseManager.connection;
        const volumeId = volumeResolver.getVolumeIdForFolder(post.folder_id, db);
        assertVolumeWritableForCommitSync(db, volumeId);
        await permanentDeletionService.ensureDeferredRecoveryForVolumeWhileLocked(volumeId);
        return this.trashImage(id, options, expected);
      })
    );
  },

  restoreImage(id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    const storageState = storageService.getState();
    if (!storageState.libraryAvailable && !storageState.offlineReadOnlyMode) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post || post.is_deleted || post.is_trashed === 0) {
      return null;
    }

    assertLegacyPostRestoreAllowed(post.id);

    const folder = folderRepository.getById(post.folder_id);
    if (!folder) {
      return null;
    }

    // HIGH-1: Enforce live volume availability & writability barrier before restoring trashed post.
    const db = databaseManager.connection;
    const volumeId = folder.volume_id ?? volumeResolver.getVolumeIdForFolder(folder.id, db);
    assertVolumeWritableForCommitSync(db, volumeId);

    runInWriteTransaction(db, 'legacy_restore_post', () => {
      imageRepository.restoreFromTrash(post.id);
      folderRepository.syncAvatarSelection(post.folder_id);
    });
    invalidateGalleryStatisticsCache();

    return {
      id: post.id,
      folderSlug: folder.slug
    };
  },

  async restoreImageLocked(id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    return maintenanceOperationLock.runExclusive(() =>
      runWithAdmissionBarrier(databaseManager.connection, async () => {
        const storageState = storageService.getState();
        if (!storageState.libraryAvailable && !storageState.offlineReadOnlyMode) {
          return null;
        }
        const post = resolvePostRecord(id, options.isLegacyImageAlias);
        if (!post || post.is_deleted || post.is_trashed === 0) {
          return null;
        }
        const db = databaseManager.connection;
        const volumeId = volumeResolver.getVolumeIdForFolder(post.folder_id, db);
        assertVolumeWritableForCommitSync(db, volumeId);
        await permanentDeletionService.ensureDeferredRecoveryForVolumeWhileLocked(volumeId);
        return this.restoreImage(id, options);
      })
    );
  },

  getStatus() {
    const storageState = storageService.getState();
    const settings = appSettingsRepository.getMany([
      LIBRARY_REBUILD_REQUIRED_SETTING_KEY,
      HOME_FEED_DEFAULT_MODE_SETTING_KEY,
      APP_DEFAULT_LOCALE_SETTING_KEY,
      REELS_FEED_DEFAULT_MODE_SETTING_KEY,
      FOLDER_IMAGE_DEFAULT_ORDER_SETTING_KEY,
      NESTED_FOLDER_TITLE_FORMAT_SETTING_KEY,
      TREAT_STORIES_AS_FOLDERS_SETTING_KEY,
      STORIES_MIGRATION_DECISION_SETTING_KEY,
      TREAT_CAROUSELS_AS_FOLDERS_SETTING_KEY,
      CAROUSELS_MIGRATION_DECISION_SETTING_KEY,
      CAROUSELS_APPLIED_MODE_SETTING_KEY,
      APP_ACCENT_COLOR_SETTING_KEY
    ]);
    const rebuildRequired = settings.get(LIBRARY_REBUILD_REQUIRED_SETTING_KEY) === '1';
    const storedHomeMode = settings.get(HOME_FEED_DEFAULT_MODE_SETTING_KEY) ?? null;
    const defaultHomeFeedMode = storedHomeMode === null && appConfig.cosGalleryMode ? 'recent' : parseFeedMode(storedHomeMode);
    const defaultLocale = parseSupportedLocale(settings.get(APP_DEFAULT_LOCALE_SETTING_KEY) ?? null);
    const defaultReelsFeedMode = parseReelsFeedMode(settings.get(REELS_FEED_DEFAULT_MODE_SETTING_KEY) ?? null);
    const defaultFolderImageOrder = parseFolderImageOrder(settings.get(FOLDER_IMAGE_DEFAULT_ORDER_SETTING_KEY) ?? null);
    const nestedFolderTitleFormat = parseNestedFolderTitleFormatSetting(settings.get(NESTED_FOLDER_TITLE_FORMAT_SETTING_KEY) ?? null);
    const treatStoriesAsFolders = parseTreatStoriesAsFoldersSetting(settings.get(TREAT_STORIES_AS_FOLDERS_SETTING_KEY) ?? null);
    const storiesMigration = {
      hasLegacyStoriesCandidates: folderRepository.hasLegacyStoriesCandidates(),
      decisionPending: (settings.get(STORIES_MIGRATION_DECISION_SETTING_KEY) ?? null) === null
    };
    const treatCarouselsAsFolders = parseTreatCarouselsAsFoldersSetting(settings.get(TREAT_CAROUSELS_AS_FOLDERS_SETTING_KEY) ?? null);
    const carouselsDecision = settings.get(CAROUSELS_MIGRATION_DECISION_SETTING_KEY) ?? null;
    const carouselsSelectedMode = serializeTreatCarouselsAsFoldersSetting(treatCarouselsAsFolders);
    const carouselsAppliedMode = settings.get(CAROUSELS_APPLIED_MODE_SETTING_KEY) ?? null;
    const carouselsMigration = {
      hasLegacyCarouselsCandidates: folderRepository.hasLegacyCarouselsCandidates(),
      decisionPending: carouselsDecision === null,
      reconciliationPending: carouselsDecision !== null && carouselsAppliedMode !== carouselsSelectedMode
    };
    const postCounts = storageState.libraryAvailable ? imageRepository.countVisiblePostSummary() : { posts: 0, carousels: 0 };
    const indexedPosts = postCounts.posts;
    const openDb = databaseManager.getOpenConnectionOrNull();
    const volumeSnapshot = openDb
      ? volumeRegistryService.probeSnapshot(openDb, {
          fullIdentityPreflight: false,
          requireVerifiedIdentity: false,
          readOnlyProbe: true
        })
      : null;
    const volumes = (volumeSnapshot?.volumes ?? []).map((entry) => ({
      id: entry.volume.id,
      slug: entry.volume.slug,
      displayName: entry.volume.display_name,
      isPrimary: entry.volume.is_primary === 1,
      isEnabled: entry.volume.is_enabled === 1,
      isWritable: entry.volume.is_writable === 1,
      accessMode: entry.volume.access_mode,
      state: entry.state,
      online: entry.online,
      writable: entry.writable,
      offlinePreserved: entry.offlinePreserved,
      blocked: entry.blocked,
      indexedFolderCount: entry.indexedFolderCount,
      indexedImageCount: entry.indexedImageCount
    }));
    const offlineVolumes = volumes.filter((entry) => entry.offlinePreserved || entry.state === 'disabled');
    const hasOfflineVolumes = offlineVolumes.length > 0;
    const offlineVolumeNames = offlineVolumes.map((entry) => entry.displayName);
    const hasWritableOnlineVolume = volumeSnapshot?.hydrated
      ? volumeSnapshot.summary.writableOnline > 0
      : storageState.libraryAvailable;
    const isReadOnlyOfflineMode =
      storageState.libraryAvailable &&
      Boolean(volumeSnapshot?.hydrated) &&
      (volumeSnapshot?.summary.online ?? 0) === 0 &&
      (volumeSnapshot?.summary.offlinePreserved ?? 0) > 0;
    const primaryOnline = !volumeSnapshot?.hydrated || Boolean(volumeSnapshot.volumes.find((v) => v.volume.is_primary === 1)?.online);

    let pendingRebindCandidatesCount = 0;
    let crossVolumeConflictsCount = 0;
    if (volumeSnapshot?.hydrated && volumeSnapshot.volumes.length > 1) {
      try {
        // C6-07: Use non-blocking single-flight TTL cache (fs.promises.readdir) so /api/status
        // NEVER runs synchronous fs.readdirSync on the Node.js event loop.
        const counts = getCachedCrossVolumeStatusCounts({
          database: databaseManager.connection,
          dbGeneration: databaseManager.generation,
          volumes: volumeSnapshot.volumes,
          excludedFolderRules: getExcludedFolderSettings().effectiveExcludedFolders
        });
        pendingRebindCandidatesCount = counts.pendingRebindCandidatesCount;
        crossVolumeConflictsCount = counts.crossVolumeConflictsCount;
      } catch {
        // Keep status lightweight and non-throwing
      }
    }

    return {
      folders: storageState.libraryAvailable ? folderRepository.count() : 0,
      indexedImages: indexedPosts,
      indexedPosts,
      galleryStatistics: storageState.libraryAvailable
        ? getCachedGalleryStatistics(databaseManager.connection, databaseManager.generation, () => getGalleryStatistics())
        : { creators: 0, works: 0, photos: 0 },
      indexedMediaAssets: storageState.libraryAvailable ? imageRepository.countVisibleMediaAssets() : 0,
      indexedCarousels: postCounts.carousels,
      indexedVideos: storageState.libraryAvailable ? imageRepository.countVisibleVideoCandidates() : 0,
      hasPlaces: storageState.libraryAvailable ? placeRepository.hasVisiblePlaces() : false,
      scan: this.getScanProgress(),
      storage: {
        available: storageState.libraryAvailable,
        reason: buildViewerSafeStorageReason(storageState.libraryAvailable)
      },
      volumes,
      hasOfflineVolumes,
      offlineVolumeNames,
      hasWritableOnlineVolume,
      isReadOnlyOfflineMode,
      pendingRebindCandidatesCount,
      crossVolumeConflictsCount,
      libraryIndex: {
        rebuildRequired,
        reason: rebuildRequired ? 'gallery_root_changed' : null,
        ignoredRootMediaCount: storageState.libraryAvailable && primaryOnline ? readIgnoredRootMediaCountSync(appConfig.galleryRoot) : 0
      },
      preferences: {
        accentColor: parseAccentColor(settings.get(APP_ACCENT_COLOR_SETTING_KEY) ?? null),
        defaultLocale,
        defaultHomeFeedMode,
        defaultReelsFeedMode,
        defaultFolderImageOrder,
        nestedFolderTitleFormat,
        treatStoriesAsFolders,
        treatCarouselsAsFolders
      },
      storiesMigration,
      carouselsMigration
    };
  },

  getScanProgress() {
    const lastCompletedScan = scanRunRepository.latestCompleted() ?? null;
    const scanProgress = scannerService.getProgress();

    return {
      ...scanProgress,
      currentFolder: null,
      currentFile: null,
      ...(scanProgress.operation
        ? { operation: { state: scanProgress.operation.state, controls: [] as const } }
        : {}),
      lastCompletedScan: toViewerSafeScanSummary(lastCompletedScan)
    };
  },

  getAdminScanProgress() {
    const lastCompletedScan = scanRunRepository.latestCompleted() ?? null;
    const scanProgress = scannerService.getProgress();

    return {
      ...scanProgress,
      lastCompletedScan,
      recentIssues: scanRunRepository.recentIssues()
    };
  },

  buildAdminStatsPayload(fsCounts: AdminFsStatsCounts) {
    const lastCompletedScan = scanRunRepository.latestCompleted() ?? null;
    const storageState = storageService.getState();
    const currentGalleryRoot = appConfig.galleryRoot;
    const previousGalleryRoot = appSettingsRepository.get(PREVIOUS_GALLERY_ROOT_SETTING_KEY);
    const rebuildRequired = appSettingsRepository.get(LIBRARY_REBUILD_REQUIRED_SETTING_KEY) === '1';
    const lastSuccessfulGalleryRoot = appSettingsRepository.get(LAST_SUCCESSFUL_GALLERY_ROOT_SETTING_KEY);
    const pendingDerivativeMigrationRows = storageState.libraryAvailable ? imageRepository.countPendingDerivativeMigrationRows() : 0;
    const postCounts = storageState.libraryAvailable ? imageRepository.countVisiblePostSummary() : { posts: 0, carousels: 0 };
    const indexedPosts = postCounts.posts;
    const defaultHomeFeedMode = getDefaultHomeFeedMode();
    const defaultLocale = getDefaultLocale();
    const defaultReelsFeedMode = getDefaultReelsFeedMode();
    const defaultFolderImageOrder = getDefaultFolderImageOrder();
    const nestedFolderTitleFormat = getNestedFolderTitleFormat();
    const treatStoriesAsFolders = getTreatStoriesAsFolders();
    const storiesMigration = getStoriesMigrationStatus();
    const treatCarouselsAsFolders = getTreatCarouselsAsFolders();
    const carouselsMigration = getCarouselsMigrationStatus();
    const excludedFolders = getExcludedFolderSettings();

    return {
      folders: storageState.libraryAvailable ? folderRepository.count() : 0,
      indexedImages: indexedPosts,
      indexedPosts,
      indexedMediaAssets: storageState.libraryAvailable ? imageRepository.countVisibleMediaAssets() : 0,
      indexedCarousels: postCounts.carousels,
      indexedVideos: storageState.libraryAvailable ? imageRepository.countVisibleVideoCandidates() : 0,
      hasPlaces: storageState.libraryAvailable ? placeRepository.hasVisiblePlaces() : false,
      deletedImages: storageState.libraryAvailable ? imageRepository.countDeleted() : 0,
      galleryStatistics: storageState.libraryAvailable
        ? getCachedGalleryStatistics(databaseManager.connection, databaseManager.generation, () => getGalleryStatistics())
        : { creators: 0, works: 0, photos: 0 },
      thumbnailCount: storageState.libraryAvailable ? fsCounts.thumbnailCount : 0,
      previewCount: storageState.libraryAvailable ? fsCounts.previewCount : 0,
      lastScan: lastCompletedScan,
      scan: this.getAdminScanProgress(),
      storage: {
        available: storageState.libraryAvailable,
        reason: storageState.reason,
        usingInMemoryDatabase: storageState.usingInMemoryDatabase
      },
      libraryIndex: {
        rebuildRequired,
        reason: rebuildRequired ? 'gallery_root_changed' : null,
        currentGalleryRoot,
        previousGalleryRoot,
        lastSuccessfulGalleryRoot,
        legacyDerivativeMigrationPending: pendingDerivativeMigrationRows > 0,
        pendingDerivativeMigrationRows,
        ignoredRootMediaCount: storageState.libraryAvailable ? fsCounts.ignoredRootMediaCount : 0
      },
      preferences: {
        accentColor: parseAccentColor(appSettingsRepository.get(APP_ACCENT_COLOR_SETTING_KEY)),
        defaultLocale,
        defaultHomeFeedMode,
        defaultReelsFeedMode,
        defaultFolderImageOrder,
        nestedFolderTitleFormat,
        treatStoriesAsFolders,
        treatCarouselsAsFolders
      },
      storiesMigration,
      carouselsMigration,
      excludedFolders,
      deletionRecovery: permanentDeletionService.getRecoveryStatus()
    };
  },

  getStats() {
    const storageState = storageService.getState();
    const fsCounts = storageState.libraryAvailable
      ? readAdminFsStatsSync(appConfig.thumbnailsDir, appConfig.previewsDir, appConfig.galleryRoot)
      : ZERO_ADMIN_FS_STATS;

    return this.buildAdminStatsPayload(fsCounts);
  },

  async getStatsAsync(options?: { forceRefresh?: boolean }) {
    const storageState = storageService.getState();
    const fsCounts = storageState.libraryAvailable
      ? await resolveAdminFsStatsAsync(
          appConfig.thumbnailsDir,
          appConfig.previewsDir,
          appConfig.galleryRoot,
          options
        )
      : ZERO_ADMIN_FS_STATS;

    return this.buildAdminStatsPayload(fsCounts);
  },

  invalidateStatsFsCache() {
    invalidateAdminFsStatsCache();
  },

  setDefaultHomeFeedMode(mode: FeedMode) {
    appSettingsRepository.set(HOME_FEED_DEFAULT_MODE_SETTING_KEY, mode);

    return {
      defaultMode: mode
    };
  },

  setAccentColor(accentColor: AccentColor) {
    appSettingsRepository.set(APP_ACCENT_COLOR_SETTING_KEY, accentColor);
    return { accentColor };
  },

  setDefaultLocale(defaultLocale: SupportedLocale) {
    appSettingsRepository.set(APP_DEFAULT_LOCALE_SETTING_KEY, defaultLocale);

    return {
      defaultLocale
    };
  },

  setDefaultReelsFeedMode(mode: ReelsFeedMode) {
    appSettingsRepository.set(REELS_FEED_DEFAULT_MODE_SETTING_KEY, mode);

    return {
      defaultMode: mode
    };
  },

  setDefaultFolderImageOrder(order: FolderImageOrder) {
    appSettingsRepository.set(FOLDER_IMAGE_DEFAULT_ORDER_SETTING_KEY, order);

    return {
      defaultOrder: order
    };
  },

  setNestedFolderTitleFormat(titleFormat: NestedFolderTitleFormat) {
    appSettingsRepository.set(
      NESTED_FOLDER_TITLE_FORMAT_SETTING_KEY,
      serializeNestedFolderTitleFormatSetting(titleFormat)
    );

    return {
      titleFormat
    };
  },

  setTreatStoriesAsFolders(treatStoriesAsFolders: boolean) {
    appSettingsRepository.set(TREAT_STORIES_AS_FOLDERS_SETTING_KEY, serializeTreatStoriesAsFoldersSetting(treatStoriesAsFolders));
    appSettingsRepository.set(STORIES_MIGRATION_DECISION_SETTING_KEY, treatStoriesAsFolders ? 'legacy' : 'stories');

    return {
      treatStoriesAsFolders
    };
  },

  setExcludedFolders(rules: string[]) {
    const serializedRules = serializeExcludedFolderRulesForSetting(rules);

    if (serializedRules.length > 0) {
      appSettingsRepository.set(EXCLUDED_FOLDERS_SETTING_KEY, serializedRules);
    } else {
      appSettingsRepository.remove(EXCLUDED_FOLDERS_SETTING_KEY);
    }
    invalidateCrossVolumeStatusCache();

    return {
      ...getExcludedFolderSettings(),
      requiresScan: true
    };
  },

  getOriginalMediaFile(id: number): { path: string; filename: string } | null {
    return resolveOriginalMediaFile(id);
  },

  getOriginalImagePath(id: number): string | null {
    return resolveOriginalMediaFile(id)?.path ?? null;
  },

  async deleteImage(id: number, options: { isLegacyImageAlias?: boolean } = {}) {
    if (!storageService.getState().libraryAvailable || scannerService.isLibraryRebuildRequired()) {
      return null;
    }

    const post = resolvePostRecord(id, options.isLegacyImageAlias);
    if (!post) {
      return null;
    }

    const volumeInfo = volumeResolver.getVolumeForFolder(post.folder_id);
    if (volumeInfo) {
      assertVolumeWritable(volumeInfo);
    }

    const result = await permanentDeletionService.deletePost(post.id, options.isLegacyImageAlias ? id : undefined);
    if (result) {
      invalidateGalleryStatisticsCache();
    }
    return result;
  },

  setTreatCarouselsAsFolders(treatCarouselsAsFolders: boolean) {
    appSettingsRepository.setMany([
      {
        key: TREAT_CAROUSELS_AS_FOLDERS_SETTING_KEY,
        value: serializeTreatCarouselsAsFoldersSetting(treatCarouselsAsFolders)
      },
      {
        key: CAROUSELS_MIGRATION_DECISION_SETTING_KEY,
        value: treatCarouselsAsFolders ? 'restore' : 'carousels'
      }
    ]);

    return this.getStats();
  },

  setCarouselsMigrationDecision(decision: 'restore' | 'carousels') {
    return this.setTreatCarouselsAsFolders(decision === 'restore');
  }
};
