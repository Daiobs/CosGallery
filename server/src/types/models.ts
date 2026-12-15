export type MediaType = 'image' | 'video';
export type FolderImageOrder = 'newest' | 'oldest';
export type NestedFolderTitleFormat = 'folder' | 'parent-plus-folder';
export type TakenAtSource = 'exif' | 'mtime' | 'first_seen' | 'sort_timestamp';
export type PlaybackStrategy = 'preview' | 'original';
export type FolderAvatarSource = 'auto' | 'manual' | 'cover';
export type FolderRole = 'normal' | 'story_root' | 'story_capsule' | 'carousel_source';
export type PlaceKind = 'city' | 'approximate_spot' | 'manual';
export type PostType = 'single' | 'carousel';
export type ContentRating = 'R15' | 'R18';

export interface ImageExifData {
  cameraMake?: string;
  cameraModel?: string;
  lensModel?: string;
  fNumber?: number;
  exposureTimeSeconds?: number;
  iso?: number;
  focalLengthMm?: number;
  focalLength35mmMm?: number;
  latitude?: number;
  longitude?: number;
  altitudeMeters?: number;
}

export type VolumeDriverKind = 'local' | 'r2_readonly';
export type VolumeAccessMode = 'read_write' | 'read_only_archive';
export type VolumeRuntimeState =
  | 'online_verified'
  | 'online_uninitialized'
  | 'offline_preserved'
  | 'drive_letter_rebind_required'
  | 'identity_mismatch_blocked'
  | 'empty_review_blocked'
  | 'overlap_blocked'
  | 'disabled';

export interface StorageVolumeRecord {
  id: number;
  volume_uuid: string;
  slug: string;
  display_name: string;
  driver_kind: VolumeDriverKind;
  root_path: string;
  canonical_root_key: string;
  last_applied_env_root: string | null;
  legacy_gallery_root: string | null;
  is_primary: number;
  is_enabled: number;
  is_writable: number;
  is_default_ingest_target: number;
  access_mode: VolumeAccessMode;
  waiting_root_path: string | null;
  processing_root_path: string | null;
  driver_config_json: string | null;
  identity_meta_json: string | null;
  last_verified_at: string | null;
  last_seen_online_at: string | null;
  last_offline_detected_at: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface FolderRecord {
  id: number;
  slug: string;
  name: string;
  folder_path: string;
  volume_id?: number;
  role: FolderRole;
  story_owner_folder_id: number | null;
  carousel_owner_folder_id: number | null;
  description: string | null;
  avatar_image_id: number | null;
  avatar_source: FolderAvatarSource;
  created_at: string;
  updated_at: string;
}

export interface PlaceRecord {
  id: number;
  slug: string;
  display_name: string;
  kind: PlaceKind;
  source: string;
  source_confidence: number | null;
  provider: string | null;
  provider_place_id: string | null;
  latitude: number | null;
  longitude: number | null;
  city_name: string | null;
  admin1_name: string | null;
  country_name: string | null;
  country_code: string | null;
  geonames_id: number | null;
  is_approximate: number;
  name_override: string | null;
  description: string | null;
  created_at: string;
  updated_at: string;
}

export interface FolderSummaryRecord extends FolderRecord {
  summary_avatar_source_version?: string;
  summary_avatar_media_type?: string;
  content_rating: ContentRating;
  image_count: number;
  post_count: number;
  carousel_count: number;
  video_count: number;
  latest_image_mtime_ms: number | null;
  has_avatar_story?: number | null;
  summary_avatar_image_id?: number | null;
  summary_avatar_thumbnail_path?: string | null;
}

export interface CreatorRatingSourceRecord {
  folder_id: number;
  source: string;
  source_creator_id: string;
  source_display_name: string;
  rating: ContentRating;
  is_manual: number;
  observed_at: number | null;
  metadata_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface CosGalleryCreatorRecord {
  canonicalCreatorId: number | null;
  canonicalName: string | null;
  rosterStatus: 'active' | 'inactive' | 'unlinked';
  linkStatus: 'linked' | 'unlinked';
  id: number;
  slug: string;
  name: string;
  folderPath: string;
  workCount: number;
  latestWorkAt: number | null;
  contentRating: ContentRating | null;
  ratingSourceCount: number;
  ratingConflict: number;
  coverImageId: number | null;
  coverThumbnailPath: string | null;
  coverWidth: number | null;
  coverHeight: number | null;
}

export interface CosGalleryFolderCandidateRecord {
  folderId: number;
  slug: string;
  folderName: string;
  folderPath: string;
  description: string | null;
  canonicalCreatorId: number | null;
  canonicalName: string | null;
  creatorIsActive: number | null;
  contentRating: ContentRating | null;
  preference: 'liked' | 'kept' | null;
  ratingSourceCount: number;
  workCount: number;
  latestWorkAt: number | null;
  coverImageId: number | null;
  coverPriority: number;
}

export interface CosGalleryCreatorAliasRecord {
  creatorId: number;
  alias: string;
}

export interface ImageRecord {
  id: number;
  folder_id: number;
  place_id: number | null;
  asset_key: string | null;
  filename: string;
  extension: string;
  relative_path: string;
  absolute_path: string;
  file_size: number;
  width: number;
  height: number;
  display_orientation: number | null;
  media_type: MediaType;
  mime_type: string;
  duration_ms: number | null;
  is_animated: number | null;
  checksum_or_fingerprint: string;
  mtime_ms: number;
  first_seen_at: string;
  sort_timestamp: number;
  taken_at: number | null;
  taken_at_source: TakenAtSource | null;
  caption: string | null;
  exif_json: string | null;
  thumbnail_path: string;
  preview_path: string;
  playback_strategy: PlaybackStrategy | null;
  is_deleted: number;
  deleted_at: string | null;
  is_trashed: number;
  trashed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PostRecord {
  id: number;
  folder_id: number;
  place_id: number | null;
  source_path: string;
  post_type: PostType;
  content_rating: ContentRating;
  caption: string | null;
  sort_timestamp: number;
  taken_at: number | null;
  taken_at_source: TakenAtSource | null;
  is_deleted: number;
  deleted_at: string | null;
  is_trashed: number;
  trashed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PostItemRecord {
  post_id: number;
  image_id: number;
  position: number;
}

export interface PlaceSummary {
  id: number;
  slug: string;
  name: string;
  kind: PlaceKind;
  isApproximate: boolean;
}

export interface ScanRunRecord {
  id: number;
  started_at: string;
  finished_at: string | null;
  status: string;
  scanned_files: number;
  new_files: number;
  updated_files: number;
  removed_files: number;
  error_text: string | null;
  warning_count: number;
  warning_text: string | null;
  volume_id?: number | null;
  volume_summary_json?: string | null;
}

export interface AppSettingRecord {
  key: string;
  value: string;
}

export interface FolderScanStateRecord {
  folder_path: string;
  signature: string;
  file_count: number;
  max_mtime_ms: number;
  total_size: number;
  updated_at: string;
  volume_id?: number;
}

export interface LikeRecord {
  post_id: number;
  image_id?: number;
  created_at: string;
}

export interface CollectionRecord {
  id: number;
  slug: string;
  name: string;
  is_default: number;
  created_at: string;
  updated_at: string;
}

export interface CollectionSummaryRecord extends CollectionRecord {
  item_count: number;
  cover_image_id: number | null;
  cover_thumbnail_path: string | null;
  preview_image_ids: string | null;
  cover_post_id?: number | null;
  preview_post_ids?: string | null;
}

export interface CollectionMembershipRecord extends CollectionSummaryRecord {
  contains_image: number;
  contains_post?: number;
}

export interface FolderShareLinkRecord {
  id: number;
  folder_id: number;
  token_hash: string;
  token_prefix: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  allow_original_downloads: number;
  created_at: string;
  last_used_at: string | null;
}

export interface FolderSharePasswordRecord {
  folder_id: number;
  password_hash: string;
  password_salt: string;
  version: number;
  updated_at: string;
}

export interface PostMediaItem {
  /** Internal projection, removed by API mapping. */
  derivativeSourceVersion?: string;
  imageId: number;
  position: number;
  filename: string;
  width: number;
  height: number;
  mediaType: MediaType;
  durationMs: number | null;
  isAnimated: boolean | null;
  thumbnailUrl: string;
  previewUrl: string;
  originalUrl?: string;
  playbackStrategy?: PlaybackStrategy | null;
  exif?: ImageExifData | null;
  mimeType?: string;
  fileSize?: number;
  relativePath?: string;
}

export type WorkTagNamespace = 'ip' | 'character' | 'costume' | 'theme' | 'general';
export type WorkTagSource = 'manual' | 'rule_title' | 'sidecar';
export type WorkTagStatus = 'active' | 'rejected';

export interface WorkTagSummary {
  id: number;
  namespace: WorkTagNamespace;
  slug: string;
  displayName: string;
  isPinned: boolean;
  source?: WorkTagSource;
  status?: WorkTagStatus;
  confidence?: number | null;
}

export interface FeedImage {
  /** Internal projection, removed by API mapping. */
  derivativeSourceVersion?: string;
  id: number;
  folderId: number;
  folderSlug: string;
  folderName: string;
  folderParentName?: string | null;
  folderPath: string;
  folderBreadcrumb?: string | null;
  filename: string;
  sourcePath?: string;
  workDisplayTitle?: string | null;
  caption: string | null;
  carouselTitle?: string | null;
  contentRating?: ContentRating;
  width: number;
  height: number;
  mediaType: MediaType;
  durationMs: number | null;
  isAnimated?: boolean | null;
  thumbnailUrl: string;
  previewUrl: string;
  sortTimestamp: number;
  takenAt: number | null;
  isSaved: boolean;
  place?: PlaceSummary | null;

  // Carousel post properties
  postType?: PostType;
  itemCount?: number;
  mediaItems?: PostMediaItem[];
  resolvedWorkId?: number | null;
  resolvedCreatorId?: number | null;
  workTags?: WorkTagSummary[];
}

export interface FeedPost extends FeedImage {
  postType: PostType;
  itemCount: number;
  mediaItems: PostMediaItem[];
}

// A creator card is not an authorized, fully loaded album. Detail endpoints
// retain FeedPost/PostDetail and their complete position-ordered mediaItems.
export interface CanonicalWorkSummary extends Omit<FeedPost, 'mediaItems'> {
  cardCover?: {
    imageId: number;
    filename: string;
    thumbnailUrl: string;
    /** Internal cache provenance; stripped when mapping the API response. */
    derivativeSourceVersion?: string;
  };
  representation: 'summary';
  imageCount: number;
  videoCount: number;
  mediaItems?: never;
}

export interface ReelItem extends FeedPost {
  /** Reel identity is a media row; parent Post actions use postId. */
  mediaId: number;
  postId: number;
  mediaPosition: number;
  creatorId: number | null;
  mimeType: string;
  fileSize: number;
  originalDownloadUrl: string;
}

export interface ReelCandidate extends ReelItem {
  likedAt: string | null;
  /** Internal queue identity; do not serialize as a user-facing field. */
  sourceIdentity: string;
  scopedPreviewUrl: string;
}

export interface ImageVolumeSummary {
  id: number;
  displayName: string;
  state: VolumeRuntimeState;
  online: boolean;
  writable?: boolean;
}

export interface ImageDetail extends FeedImage {
  folderAvatarImageId: number | null;
  relativePath: string;
  mimeType: string;
  fileSize: number;
  exif: ImageExifData | null;
  originalUrl: string;
  playbackStrategy?: PlaybackStrategy | null;
  volume?: ImageVolumeSummary;
  nextImageId: number | null;
  previousImageId: number | null;
  canonicalWorkId?: number | null;
  canonicalWorkRemovable?: boolean;
}

export interface PostDetail extends ImageDetail {
  postType: PostType;
  itemCount: number;
  mediaItems: PostMediaItem[];
  nextPostId: number | null;
  previousPostId: number | null;
}

export interface TrashImage extends FeedImage {
  trashedAt: string | null;
  volume?: ImageVolumeSummary;
}

export interface TrashPost extends TrashImage {
  postType: PostType;
  itemCount: number;
  mediaItems: PostMediaItem[];
}

export interface PlaceDetail extends PlaceSummary {
  latitude: number | null;
  longitude: number | null;
  cityName: string | null;
  admin1Name: string | null;
  countryName: string | null;
  countryCode: string | null;
  description: string | null;
  postCount: number;
}

export interface SharedFolderSummary {
  id: number;
  slug: string;
  name: string;
  description: string | null;
  imageCount: number;
  postCount: number;
  videoCount: number;
  avatarThumbnailUrl: string | null;
  sortTimestamp: number;
}

export interface SharedFeedItem {
  id: number;
  folderId: number;
  folderSlug: string;
  folderName: string;
  filename: string;
  caption: string | null;
  carouselTitle?: string | null;
  width: number;
  height: number;
  mediaType: MediaType;
  durationMs: number | null;
  isAnimated?: boolean | null;
  thumbnailUrl: string;
  previewUrl: string;
  sortTimestamp: number;

  postType?: PostType;
  itemCount?: number;
  mediaItems?: PostMediaItem[];
}

export interface SharedImageDetail {
  id: number;
  folderId: number;
  folderSlug: string;
  folderName: string;
  filename: string;
  caption: string | null;
  carouselTitle?: string | null;
  mediaType: MediaType;
  mimeType: string;
  width: number;
  height: number;
  durationMs: number | null;
  isAnimated?: boolean | null;
  thumbnailUrl: string;
  previewUrl: string;
  sortTimestamp: number;
  nextImageId: number | null;
  previousImageId: number | null;

  postType?: PostType;
  itemCount?: number;
  mediaItems?: PostMediaItem[];
}
