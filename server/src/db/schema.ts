import { resourceCatalogSchemaSql } from './resource-catalog-schema.js';
import { workSortSchemaSql } from './work-sort-schema.js';
import { sourceEvidenceSchemaSql } from './source-evidence-schema.js';
import { localAdmissionWebSchemaSql } from './local-admission-web-schema.js';
import { localReviewWebSchemaSql } from './local-review-web-schema.js';
import { localAdmissionCollectionSchemaSql } from './local-admission-collection-schema.js';
import { workRemovalSchemaSql } from './work-removal-schema.js';
import { creatorDeletionSchemaSql } from './creator-deletion-schema.js';

export const schemaSql = `
PRAGMA foreign_keys = ON;
SAVEPOINT __foldergram_schema_init;

CREATE TABLE IF NOT EXISTS storage_volumes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  volume_uuid TEXT NOT NULL UNIQUE,
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  driver_kind TEXT NOT NULL DEFAULT 'local'
    CHECK (driver_kind IN ('local', 'r2_readonly')),
  root_path TEXT NOT NULL,
  canonical_root_key TEXT NOT NULL UNIQUE,
  last_applied_env_root TEXT NULL,
  legacy_gallery_root TEXT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
  is_writable INTEGER NOT NULL DEFAULT 1 CHECK (is_writable IN (0, 1)),
  is_default_ingest_target INTEGER NOT NULL DEFAULT 0 CHECK (is_default_ingest_target IN (0, 1)),
  access_mode TEXT NOT NULL DEFAULT 'read_write'
    CHECK (access_mode IN ('read_write', 'read_only_archive')),
  waiting_root_path TEXT NULL,
  processing_root_path TEXT NULL,
  driver_config_json TEXT NULL,
  identity_meta_json TEXT NULL,
  last_verified_at TEXT NULL,
  last_seen_online_at TEXT NULL,
  last_offline_detected_at TEXT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_storage_volumes_single_primary
  ON storage_volumes(is_primary) WHERE is_primary = 1;
CREATE UNIQUE INDEX IF NOT EXISTS idx_storage_volumes_single_default_ingest
  ON storage_volumes(is_default_ingest_target) WHERE is_default_ingest_target = 1;

INSERT OR IGNORE INTO storage_volumes (
  id, volume_uuid, slug, display_name, driver_kind,
  root_path, canonical_root_key, is_primary, is_enabled, is_writable,
  is_default_ingest_target, access_mode, sort_order
) VALUES (
  1, '__PENDING_PRIMARY_BOOTSTRAP__', 'primary', 'Primary Library', 'local',
  '__PENDING_PRIMARY_BOOTSTRAP__', '__PENDING_PRIMARY_BOOTSTRAP__', 1, 1, 1,
  1, 'read_write', 0
);

CREATE TABLE IF NOT EXISTS folders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  folder_path TEXT NOT NULL,
  volume_id INTEGER NOT NULL DEFAULT 1 REFERENCES storage_volumes(id),
  role TEXT NOT NULL DEFAULT 'normal',
  story_owner_folder_id INTEGER NULL,
  carousel_owner_folder_id INTEGER NULL,
  description TEXT NULL,
  avatar_image_id INTEGER NULL,
  avatar_source TEXT NOT NULL DEFAULT 'auto',
  share_password_version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (avatar_image_id) REFERENCES images(id),
  FOREIGN KEY (story_owner_folder_id) REFERENCES folders(id) ON DELETE SET NULL,
  FOREIGN KEY (carousel_owner_folder_id) REFERENCES folders(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  folder_id INTEGER NOT NULL,
  place_id INTEGER NULL,
  asset_key TEXT NULL,
  filename TEXT NOT NULL,
  extension TEXT NOT NULL,
  relative_path TEXT NOT NULL UNIQUE,
  absolute_path TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  display_orientation INTEGER NULL,
  media_type TEXT NOT NULL DEFAULT 'image',
  mime_type TEXT NOT NULL,
  duration_ms REAL NULL,
  is_animated INTEGER NULL,
  checksum_or_fingerprint TEXT NOT NULL,
  mtime_ms REAL NOT NULL,
  first_seen_at TEXT NOT NULL,
  sort_timestamp INTEGER NOT NULL,
  taken_at INTEGER NULL,
  taken_at_source TEXT NULL,
  caption TEXT NULL,
  exif_json TEXT NULL,
  thumbnail_path TEXT NOT NULL,
  preview_path TEXT NOT NULL,
  playback_strategy TEXT NOT NULL DEFAULT 'preview',
  is_deleted INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT NULL,
  is_trashed INTEGER NOT NULL DEFAULT 0,
  trashed_at TEXT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE,
  FOREIGN KEY (place_id) REFERENCES places(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  folder_id INTEGER NOT NULL,
  place_id INTEGER NULL,
  source_path TEXT NOT NULL UNIQUE,
  post_type TEXT NOT NULL DEFAULT 'single',
  content_rating TEXT NOT NULL DEFAULT 'R15',
  caption TEXT NULL,
  sort_timestamp INTEGER NOT NULL,
  taken_at INTEGER NULL,
  taken_at_source TEXT NULL,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT NULL,
  is_trashed INTEGER NOT NULL DEFAULT 0,
  trashed_at TEXT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE,
  FOREIGN KEY (place_id) REFERENCES places(id) ON DELETE SET NULL,
  CHECK (post_type IN ('single', 'carousel')),
  CHECK (content_rating IN ('R15', 'R18'))
);

CREATE TABLE IF NOT EXISTS post_items (
  post_id INTEGER NOT NULL,
  image_id INTEGER NOT NULL UNIQUE,
  position INTEGER NOT NULL,
  PRIMARY KEY (post_id, position),
  FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
  FOREIGN KEY (image_id) REFERENCES images(id) ON DELETE CASCADE,
  CHECK (position >= 1)
);

CREATE TABLE IF NOT EXISTS creator_rating_sources (
  folder_id INTEGER NOT NULL,
  source TEXT NOT NULL,
  source_creator_id TEXT NOT NULL,
  source_display_name TEXT NOT NULL,
  rating TEXT NOT NULL,
  is_manual INTEGER NOT NULL DEFAULT 0,
  observed_at INTEGER NULL,
  metadata_json TEXT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (folder_id, source, source_creator_id),
  FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE,
  CHECK (rating IN ('R15', 'R18')),
  CHECK (is_manual IN (0, 1))
);

CREATE TABLE IF NOT EXISTS places (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  source_confidence REAL NULL,
  provider TEXT NULL,
  provider_place_id TEXT NULL,
  latitude REAL NULL,
  longitude REAL NULL,
  city_name TEXT NULL,
  admin1_name TEXT NULL,
  country_name TEXT NULL,
  country_code TEXT NULL,
  geonames_id INTEGER NULL,
  is_approximate INTEGER NOT NULL DEFAULT 1,
  name_override TEXT NULL,
  description TEXT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS scan_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  finished_at TEXT NULL,
  status TEXT NOT NULL,
  scanned_files INTEGER NOT NULL DEFAULT 0,
  new_files INTEGER NOT NULL DEFAULT 0,
  updated_files INTEGER NOT NULL DEFAULT 0,
  removed_files INTEGER NOT NULL DEFAULT 0,
  error_text TEXT NULL,
  warning_count INTEGER NOT NULL DEFAULT 0,
  warning_text TEXT NULL,
  volume_id INTEGER NULL REFERENCES storage_volumes(id),
  volume_summary_json TEXT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS folder_scan_state (
  folder_path TEXT PRIMARY KEY,
  signature TEXT NOT NULL,
  file_count INTEGER NOT NULL,
  max_mtime_ms REAL NOT NULL,
  total_size INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  volume_id INTEGER NOT NULL DEFAULT 1 REFERENCES storage_volumes(id)
);

CREATE TABLE IF NOT EXISTS creator_volume_rebind_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  creator_folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  from_volume_id INTEGER NOT NULL REFERENCES storage_volumes(id) ON DELETE RESTRICT,
  to_volume_id INTEGER NOT NULL REFERENCES storage_volumes(id) ON DELETE RESTRICT,
  creator_folder_path TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('committing', 'committed', 'failed')),
  verified_sample_json TEXT NULL,
  committed_at TEXT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS likes (
  post_id INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS collections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS collection_items (
  collection_id INTEGER NOT NULL,
  post_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (collection_id, post_id),
  FOREIGN KEY (collection_id) REFERENCES collections(id) ON DELETE CASCADE,
  FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS folder_share_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  folder_id INTEGER NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NULL,
  expires_at TEXT NULL,
  revoked_at TEXT NULL,
  allow_original_downloads INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at TEXT NULL,
  FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS folder_share_passwords (
  folder_id INTEGER PRIMARY KEY,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS archive_catalog_creators (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  canonical_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  preference TEXT NULL,
  effective_rating TEXT NULL,
  gallery_labels_revision INTEGER NOT NULL DEFAULT 0 CHECK (gallery_labels_revision >= 0),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  deactivated_at TEXT NULL,
  preferred_local_creator_folder_id INTEGER NULL
    REFERENCES archive_catalog_local_creator_folders(id) ON DELETE RESTRICT,
  seed_source TEXT NOT NULL,
  seed_source_creator_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(seed_source, seed_source_creator_id),
  CHECK (preference IS NULL OR preference IN ('liked', 'kept')),
  CHECK (effective_rating IS NULL OR effective_rating IN ('R15', 'R18'))
);

CREATE TABLE IF NOT EXISTS archive_catalog_creator_gallery_labels (
  creator_id INTEGER NOT NULL REFERENCES archive_catalog_creators(id) ON DELETE CASCADE,
  label TEXT NOT NULL CHECK (label IN ('cosplay', 'portrait', 'selfie', 'fuliji')),
  PRIMARY KEY (creator_id, label)
);

CREATE TABLE IF NOT EXISTS archive_catalog_creator_aliases (
  creator_id INTEGER NOT NULL,
  alias TEXT NOT NULL,
  normalized_alias TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (creator_id, source, normalized_alias),
  FOREIGN KEY (creator_id) REFERENCES archive_catalog_creators(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS archive_catalog_creator_sources (
  creator_id INTEGER NOT NULL,
  source TEXT NOT NULL,
  source_creator_id TEXT NOT NULL,
  source_display_name TEXT NOT NULL,
  source_url TEXT NULL,
  metadata_json TEXT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (source, source_creator_id),
  FOREIGN KEY (creator_id) REFERENCES archive_catalog_creators(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS archive_catalog_collections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  creator_id INTEGER NOT NULL,
  source TEXT NOT NULL,
  source_collection_id TEXT NOT NULL,
  title TEXT NOT NULL,
  source_url TEXT NULL,
  declared_work_count INTEGER NULL,
  raw_directory_text TEXT NULL,
  metadata_json TEXT NULL,
  observed_at TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(source, source_collection_id),
  FOREIGN KEY (creator_id) REFERENCES archive_catalog_creators(id) ON DELETE CASCADE,
  CHECK (is_active IN (0, 1))
);

CREATE TABLE IF NOT EXISTS archive_catalog_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  collection_id INTEGER NOT NULL,
  provider TEXT NOT NULL,
  delivery_key TEXT NOT NULL,
  delivery_type TEXT NOT NULL,
  status TEXT NULL,
  source_folder_name TEXT NULL,
  destination_path TEXT NULL,
  transferred_at TEXT NULL,
  metadata_json TEXT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  UNIQUE(collection_id, provider, delivery_key),
  FOREIGN KEY (collection_id) REFERENCES archive_catalog_collections(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS archive_catalog_works (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  creator_id INTEGER NOT NULL,
  display_title TEXT NOT NULL,
  title_policy TEXT NOT NULL DEFAULT 'auto' CHECK(title_policy IN ('auto','manual')),
  primary_local_work_id INTEGER NULL REFERENCES archive_catalog_local_works(id),
  content_rating TEXT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (creator_id) REFERENCES archive_catalog_creators(id) ON DELETE CASCADE,
  CHECK (content_rating IS NULL OR content_rating IN ('R15', 'R18'))
);

CREATE TABLE IF NOT EXISTS archive_catalog_source_works (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_id INTEGER NOT NULL,
  collection_id INTEGER NOT NULL,
  source TEXT NOT NULL,
  source_work_id TEXT NOT NULL,
  source_order INTEGER NULL,
  source_order_label TEXT NULL,
  source_title TEXT NOT NULL,
  raw_title TEXT NULL,
  media_summary TEXT NULL,
  metadata_json TEXT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  UNIQUE(collection_id, source_work_id),
  FOREIGN KEY (work_id) REFERENCES archive_catalog_works(id) ON DELETE CASCADE,
  FOREIGN KEY (collection_id) REFERENCES archive_catalog_collections(id) ON DELETE CASCADE,
  CHECK (source_order IS NULL OR source_order >= 0),
  CHECK (is_active IN (0, 1))
);

CREATE TABLE IF NOT EXISTS archive_catalog_local_creator_folders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  volume_id INTEGER NOT NULL DEFAULT 1 REFERENCES storage_volumes(id) ON DELETE RESTRICT,
  gallery_folder_id INTEGER NULL REFERENCES folders(id) ON DELETE SET NULL,
  creator_id INTEGER NULL,
  root_path TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  absolute_path TEXT NOT NULL,
  folder_name TEXT NOT NULL,
  match_status TEXT NOT NULL,
  match_method TEXT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  scanned_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (creator_id) REFERENCES archive_catalog_creators(id) ON DELETE SET NULL,
  CHECK (match_status IN ('matched', 'unmatched', 'ambiguous')),
  CHECK (is_active IN (0, 1))
);

CREATE TABLE IF NOT EXISTS archive_catalog_local_works (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  local_creator_folder_id INTEGER NOT NULL,
  work_id INTEGER NULL,
  identity_policy TEXT NOT NULL DEFAULT 'auto' CHECK(identity_policy IN ('auto','manual','local_only')),
  post_id INTEGER NULL REFERENCES posts(id),
  retained_original_count INTEGER NULL CHECK (retained_original_count IS NULL OR retained_original_count >= 0),
  provenance_json TEXT NULL,
  relative_path TEXT NOT NULL,
  absolute_path TEXT NOT NULL,
  folder_name TEXT NOT NULL,
  parsed_source_order INTEGER NULL,
  image_count INTEGER NOT NULL DEFAULT 0,
  video_count INTEGER NOT NULL DEFAULT 0,
  advertisement_file_count INTEGER NOT NULL DEFAULT 0,
  other_file_count INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  match_status TEXT NOT NULL,
  match_method TEXT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  scanned_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(local_creator_folder_id, relative_path),
  FOREIGN KEY (local_creator_folder_id) REFERENCES archive_catalog_local_creator_folders(id) ON DELETE CASCADE,
  FOREIGN KEY (work_id) REFERENCES archive_catalog_works(id) ON DELETE SET NULL,
  CHECK (parsed_source_order IS NULL OR parsed_source_order >= 0),
  CHECK (match_status IN ('matched', 'unmatched', 'ambiguous')),
  CHECK (is_active IN (0, 1))
);

CREATE TABLE IF NOT EXISTS archive_catalog_work_decisions (
 id INTEGER PRIMARY KEY AUTOINCREMENT, decision_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
 work_id INTEGER REFERENCES archive_catalog_works(id), local_work_id INTEGER REFERENCES archive_catalog_local_works(id),
 source_work_id INTEGER REFERENCES archive_catalog_source_works(id), reason TEXT NOT NULL, payload_json TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','revoked')),
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, revoked_at TEXT, revoked_reason TEXT
);
CREATE TABLE IF NOT EXISTS archive_catalog_source_bindings (
 collection_id INTEGER NOT NULL REFERENCES archive_catalog_collections(id), source_work_id TEXT NOT NULL,
 work_id INTEGER NOT NULL REFERENCES archive_catalog_works(id), decision_id INTEGER NOT NULL REFERENCES archive_catalog_work_decisions(id),
 PRIMARY KEY(collection_id,source_work_id)
);
CREATE TABLE IF NOT EXISTS archive_catalog_local_fulfillments (
 id INTEGER PRIMARY KEY AUTOINCREMENT, decision_id INTEGER NOT NULL REFERENCES archive_catalog_work_decisions(id),
 source_work_id INTEGER NOT NULL REFERENCES archive_catalog_source_works(id), local_work_id INTEGER NOT NULL REFERENCES archive_catalog_local_works(id),
 work_id INTEGER NOT NULL REFERENCES archive_catalog_works(id), task_id INTEGER REFERENCES archive_catalog_download_tasks(id),
 source_snapshot_json TEXT NOT NULL, local_snapshot_json TEXT NOT NULL, reason TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','revoked','stale')),
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, revoked_at TEXT, revoked_reason TEXT
);
CREATE TABLE IF NOT EXISTS archive_local_admission_plans (
 plan_id TEXT PRIMARY KEY, content_hash TEXT NOT NULL, payload_json TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 target_volume_id INTEGER NULL REFERENCES storage_volumes(id), target_volume_uuid TEXT NULL
);
CREATE TABLE IF NOT EXISTS archive_local_admission_items (
 plan_id TEXT NOT NULL REFERENCES archive_local_admission_plans(plan_id), item_key TEXT NOT NULL, state TEXT NOT NULL,
 manifest_json TEXT NOT NULL, work_id INTEGER REFERENCES archive_catalog_works(id),
 local_work_id INTEGER REFERENCES archive_catalog_local_works(id), last_error TEXT,
 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(plan_id,item_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_archive_local_work_post ON archive_catalog_local_works(post_id) WHERE post_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS archive_catalog_import_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  source_format TEXT NOT NULL,
  source_version TEXT NULL,
  source_path TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  stats_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS archive_catalog_download_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_work_id INTEGER NOT NULL,
  provider TEXT NOT NULL,
  target_root TEXT NOT NULL,
  target_relative_directory TEXT NOT NULL,
  target_filename TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  claimed_by TEXT NULL,
  claimed_at TEXT NULL,
  started_at TEXT NULL,
  completed_at TEXT NULL,
  download_id TEXT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(source_work_id, provider),
  FOREIGN KEY (source_work_id) REFERENCES archive_catalog_source_works(id) ON DELETE CASCADE,
  CHECK (status IN ('pending', 'claimed', 'staged', 'downloading', 'downloaded', 'ingested', 'failed', 'cancelled')),
  CHECK (attempt_count >= 0)
);

CREATE TABLE IF NOT EXISTS archive_catalog_metadata_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  creator_id INTEGER NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  claimed_by TEXT NULL,
  claimed_at TEXT NULL,
  completed_at TEXT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(creator_id, source),
  FOREIGN KEY (creator_id) REFERENCES archive_catalog_creators(id) ON DELETE CASCADE,
  CHECK (status IN ('pending', 'claimed', 'completed', 'not_found', 'failed', 'cancelled')),
  CHECK (attempt_count >= 0)
);

CREATE TABLE IF NOT EXISTS local_ingest_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  archive_download_task_id INTEGER NULL,
  source_work_id INTEGER NULL,
  creator_id INTEGER NOT NULL,
  source_archive_path TEXT NOT NULL,
  source_archive_name TEXT NOT NULL,
  source_archive_size INTEGER NOT NULL,
  source_archive_mtime REAL NOT NULL,
  source_archive_sha256 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  phase TEXT NOT NULL DEFAULT 'discovered',
  validation_status TEXT NOT NULL DEFAULT 'unknown',
  cleanup_status TEXT NOT NULL DEFAULT 'not_ready',
  processing_path TEXT NULL,
  target_path TEXT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  error_code TEXT NULL,
  error_detail TEXT NULL,
  summary_json TEXT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at TEXT NULL,
  claim_token TEXT NULL,
  claimed_at TEXT NULL,
  claim_heartbeat_at TEXT NULL,
  target_volume_id INTEGER NULL REFERENCES storage_volumes(id),
  target_volume_uuid TEXT NULL,
  FOREIGN KEY (archive_download_task_id) REFERENCES archive_catalog_download_tasks(id) ON DELETE SET NULL,
  FOREIGN KEY (source_work_id) REFERENCES archive_catalog_source_works(id) ON DELETE CASCADE,
  FOREIGN KEY (creator_id) REFERENCES archive_catalog_creators(id) ON DELETE CASCADE,
  CHECK (status IN ('queued', 'running', 'awaiting_review', 'reconciling', 'ingested', 'failed')),
  CHECK (phase IN (
    'discovered', 'waiting_stable', 'mapping', 'testing_outer', 'extracting_outer',
    'detecting_inner', 'renaming_inner', 'testing_inner', 'extracting_inner',
    'validating', 'awaiting_commit', 'committing', 'rescanning', 'reconciling',
    'cleanup', 'done'
  )),
  CHECK (validation_status IN ('unknown', 'passed', 'warning', 'failed')),
  CHECK (cleanup_status IN ('not_ready', 'pending', 'recycling', 'recycled', 'failed')),
  CHECK (attempt_count >= 0),
  CHECK (source_archive_size >= 0)
);

CREATE TABLE IF NOT EXISTS local_ingest_file_observations (
  source_archive_path TEXT PRIMARY KEY COLLATE NOCASE,
  creator_id INTEGER NOT NULL,
  source_archive_name TEXT NOT NULL,
  observed_size INTEGER NOT NULL,
  observed_mtime REAL NOT NULL,
  stable_since TEXT NOT NULL,
  last_observed_at TEXT NOT NULL,
  FOREIGN KEY (creator_id) REFERENCES archive_catalog_creators(id) ON DELETE CASCADE,
  CHECK (observed_size >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_folder_path ON folders(folder_path);
CREATE INDEX IF NOT EXISTS idx_folders_volume_role ON folders(volume_id, role, folder_path);
CREATE INDEX IF NOT EXISTS idx_folders_role ON folders(role);
CREATE INDEX IF NOT EXISTS idx_folders_story_owner_role ON folders(story_owner_folder_id, role, folder_path COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_folders_carousel_owner ON folders(carousel_owner_folder_id);

CREATE INDEX IF NOT EXISTS idx_images_place_id ON images(place_id) WHERE place_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_images_move_signature ON images(file_size, ROUND(mtime_ms), LOWER(extension), id) WHERE is_deleted = 0 AND is_trashed = 0;
CREATE INDEX IF NOT EXISTS idx_images_taken_at_source_visibility ON images(is_deleted, is_trashed, taken_at_source);
CREATE INDEX IF NOT EXISTS idx_images_folder_visible_sort ON images(folder_id, is_deleted, is_trashed, sort_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_images_folder_media_visible_sort ON images(folder_id, media_type, is_deleted, is_trashed, sort_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_images_media_visible_sort ON images(media_type, is_deleted, is_trashed, sort_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_images_trashed_listing ON images(is_trashed, is_deleted, trashed_at DESC, id DESC) WHERE is_trashed = 1;
CREATE INDEX IF NOT EXISTS idx_images_thumbnail_path ON images(thumbnail_path);
CREATE INDEX IF NOT EXISTS idx_images_preview_path ON images(preview_path);
CREATE UNIQUE INDEX IF NOT EXISTS idx_images_asset_key ON images(asset_key) WHERE asset_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_images_deleted_at ON images(deleted_at, id) WHERE deleted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_images_folder_explicit_cover
  ON images(folder_id, id)
  WHERE is_deleted = 0 AND is_trashed = 0 AND LOWER(filename) IN ('cover.jpg', 'cover.jpeg', 'cover.png', 'cover.webp', 'cover.avif', 'cover.gif');
CREATE INDEX IF NOT EXISTS idx_images_filename_lc_visible
  ON images(LOWER(filename), id)
  WHERE is_deleted = 0 AND is_trashed = 0;

CREATE INDEX IF NOT EXISTS idx_posts_folder_visible_sort ON posts(folder_id, is_deleted, is_trashed, sort_timestamp DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_posts_visible_sort ON posts(is_deleted, is_trashed, sort_timestamp DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_posts_visible_effective_time ON posts(is_deleted, is_trashed, COALESCE(taken_at, sort_timestamp) DESC, sort_timestamp DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_posts_visible_folded_source_path ON posts(lower(trim(replace(source_path, char(92), '/'), '/'))) WHERE is_deleted = 0 AND deleted_at IS NULL AND is_trashed = 0;
CREATE INDEX IF NOT EXISTS idx_posts_type_visibility ON posts(post_type, is_deleted, is_trashed);
CREATE INDEX IF NOT EXISTS idx_posts_place_visibility ON posts(place_id, is_deleted, is_trashed, sort_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_posts_trashed_listing ON posts(is_trashed, is_deleted, trashed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_posts_content_rating_visible_sort ON posts(content_rating, is_deleted, is_trashed, sort_timestamp DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_creator_rating_sources_folder ON creator_rating_sources(folder_id, is_manual, rating);
CREATE INDEX IF NOT EXISTS idx_creator_rating_sources_source ON creator_rating_sources(source, source_creator_id);

CREATE INDEX IF NOT EXISTS idx_places_display_name ON places(display_name);
CREATE INDEX IF NOT EXISTS idx_places_geonames_id ON places(geonames_id);
CREATE INDEX IF NOT EXISTS idx_folder_scan_state_updated_at ON folder_scan_state(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_folder_scan_state_volume ON folder_scan_state(volume_id, folder_path);
CREATE INDEX IF NOT EXISTS idx_creator_volume_rebind_events_folder ON creator_volume_rebind_events(creator_folder_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_likes_created_at ON likes(created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_collections_single_default ON collections(is_default) WHERE is_default = 1;
CREATE INDEX IF NOT EXISTS idx_collections_updated_at ON collections(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_collection_items_post ON collection_items(post_id);
CREATE INDEX IF NOT EXISTS idx_collection_items_created ON collection_items(collection_id, created_at DESC, post_id DESC);
CREATE INDEX IF NOT EXISTS idx_folder_share_links_folder_id ON folder_share_links(folder_id);
CREATE INDEX IF NOT EXISTS idx_folder_share_links_expires_at ON folder_share_links(expires_at);

CREATE INDEX IF NOT EXISTS idx_managed_creators_active ON archive_catalog_creators(is_active);
CREATE INDEX IF NOT EXISTS idx_managed_creators_preference ON archive_catalog_creators(preference);
CREATE INDEX IF NOT EXISTS idx_managed_creators_rating ON archive_catalog_creators(effective_rating);
CREATE INDEX IF NOT EXISTS idx_archive_catalog_creators_preferred_local_folder
  ON archive_catalog_creators(preferred_local_creator_folder_id);
CREATE INDEX IF NOT EXISTS idx_catalog_folder_gallery ON archive_catalog_local_creator_folders(gallery_folder_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_catalog_folder_gallery_active ON archive_catalog_local_creator_folders(gallery_folder_id) WHERE is_active=1 AND gallery_folder_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_archive_local_creator_vol_rel_active ON archive_catalog_local_creator_folders(volume_id, relative_path) WHERE is_active = 1;
CREATE UNIQUE INDEX IF NOT EXISTS idx_archive_local_creator_active_rel_ci ON archive_catalog_local_creator_folders(LOWER(relative_path)) WHERE is_active = 1 AND NOT (COALESCE(match_method, '') = 'manual-admission' AND gallery_folder_id IS NULL);
CREATE INDEX IF NOT EXISTS idx_archive_local_creator_volume_active ON archive_catalog_local_creator_folders(volume_id, is_active);
CREATE INDEX IF NOT EXISTS idx_archive_catalog_creators_normalized_name ON archive_catalog_creators(normalized_name);
CREATE INDEX IF NOT EXISTS idx_archive_catalog_aliases_normalized ON archive_catalog_creator_aliases(normalized_alias, creator_id);
CREATE INDEX IF NOT EXISTS idx_archive_catalog_sources_creator ON archive_catalog_creator_sources(creator_id, source);
CREATE INDEX IF NOT EXISTS idx_archive_catalog_collections_creator ON archive_catalog_collections(creator_id, source, is_active);
CREATE INDEX IF NOT EXISTS idx_archive_catalog_deliveries_collection ON archive_catalog_deliveries(collection_id, provider);
CREATE INDEX IF NOT EXISTS idx_archive_catalog_works_creator ON archive_catalog_works(creator_id);
CREATE INDEX IF NOT EXISTS idx_archive_catalog_source_works_order ON archive_catalog_source_works(collection_id, is_active, source_order);
CREATE INDEX IF NOT EXISTS idx_archive_catalog_source_works_creator ON archive_catalog_source_works(work_id, is_active);
CREATE INDEX IF NOT EXISTS idx_archive_catalog_local_folders_creator ON archive_catalog_local_creator_folders(creator_id, is_active);
CREATE INDEX IF NOT EXISTS idx_archive_catalog_local_works_work ON archive_catalog_local_works(work_id, is_active);
CREATE INDEX IF NOT EXISTS idx_archive_fulfillments_source_work_state ON archive_catalog_local_fulfillments(source_work_id, work_id, state);
CREATE INDEX IF NOT EXISTS idx_archive_fulfillments_local_work ON archive_catalog_local_fulfillments(local_work_id);
CREATE INDEX IF NOT EXISTS idx_archive_decisions_local_work ON archive_catalog_work_decisions(local_work_id);
CREATE INDEX IF NOT EXISTS idx_archive_catalog_local_works_folder ON archive_catalog_local_works(local_creator_folder_id, is_active);
CREATE INDEX IF NOT EXISTS idx_archive_catalog_import_runs_source ON archive_catalog_import_runs(source, imported_at DESC);
CREATE INDEX IF NOT EXISTS idx_archive_catalog_download_tasks_status ON archive_catalog_download_tasks(status, provider, id);
CREATE INDEX IF NOT EXISTS idx_archive_catalog_metadata_tasks_status ON archive_catalog_metadata_tasks(status, source, id);
CREATE INDEX IF NOT EXISTS idx_local_ingest_jobs_status ON local_ingest_jobs(status, phase, id);
CREATE INDEX IF NOT EXISTS idx_local_ingest_jobs_creator ON local_ingest_jobs(creator_id, status, id);
CREATE INDEX IF NOT EXISTS idx_local_ingest_jobs_archive_hash ON local_ingest_jobs(source_archive_sha256, source_work_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_local_ingest_jobs_source_hash
  ON local_ingest_jobs(source_work_id, source_archive_sha256)
  WHERE source_work_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_local_ingest_jobs_unmapped_path_hash
  ON local_ingest_jobs(creator_id, source_archive_path, source_archive_sha256)
  WHERE source_work_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_local_ingest_jobs_claim
  ON local_ingest_jobs(claim_token, claim_heartbeat_at, id);
CREATE INDEX IF NOT EXISTS idx_local_ingest_file_observations_creator
  ON local_ingest_file_observations(creator_id, last_observed_at);

${resourceCatalogSchemaSql}
DROP TRIGGER IF EXISTS rc_dirty_archive_catalog_local_creator_folders_update;
CREATE TRIGGER rc_dirty_archive_catalog_local_creator_folders_update
AFTER UPDATE OF volume_id,creator_id,gallery_folder_id,root_path,relative_path,absolute_path,match_status,is_active ON archive_catalog_local_creator_folders
WHEN OLD.volume_id IS NOT NEW.volume_id OR OLD.creator_id IS NOT NEW.creator_id OR OLD.gallery_folder_id IS NOT NEW.gallery_folder_id OR OLD.root_path IS NOT NEW.root_path OR OLD.relative_path IS NOT NEW.relative_path OR OLD.absolute_path IS NOT NEW.absolute_path OR OLD.match_status IS NOT NEW.match_status OR OLD.is_active IS NOT NEW.is_active
BEGIN
 INSERT INTO resource_catalog_state(creator_id,generation)
 SELECT creator_id,1 FROM (SELECT OLD.creator_id AS creator_id UNION SELECT creator_id FROM archive_catalog_local_creator_folders WHERE gallery_folder_id=OLD.gallery_folder_id UNION SELECT w.creator_id FROM archive_catalog_local_works l JOIN archive_catalog_works w ON w.id=l.work_id WHERE l.local_creator_folder_id=OLD.id UNION SELECT NEW.creator_id AS creator_id UNION SELECT creator_id FROM archive_catalog_local_creator_folders WHERE gallery_folder_id=NEW.gallery_folder_id UNION SELECT w.creator_id FROM archive_catalog_local_works l JOIN archive_catalog_works w ON w.id=l.work_id WHERE l.local_creator_folder_id=NEW.id) WHERE creator_id IS NOT NULL
 ON CONFLICT(creator_id) DO UPDATE SET generation=generation+1,last_error=NULL,failed_generation=NULL,retry_after=NULL;
END;
${workSortSchemaSql}
${sourceEvidenceSchemaSql}
${localAdmissionWebSchemaSql}
ALTER TABLE local_admission_web_batches ADD COLUMN target_volume_id INTEGER NULL REFERENCES storage_volumes(id);
ALTER TABLE local_admission_web_batches ADD COLUMN target_volume_uuid TEXT NULL;
${localReviewWebSchemaSql}
${localAdmissionCollectionSchemaSql}
${workRemovalSchemaSql}
${creatorDeletionSchemaSql}

CREATE INDEX IF NOT EXISTS idx_resource_catalog_rows_creator_sort
  ON resource_catalog_rows(creator_id, (no_number IS NULL), sort_timestamp DESC, work_id);
CREATE INDEX IF NOT EXISTS idx_resource_catalog_rows_global_sort
  ON resource_catalog_rows((no_number IS NULL), sort_timestamp DESC, work_id);

CREATE TABLE IF NOT EXISTS search_filename_dict (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename_lc TEXT NOT NULL UNIQUE
);
CREATE VIRTUAL TABLE IF NOT EXISTS search_filename_fts USING fts5(
  filename_lc,
  content='search_filename_dict',
  content_rowid='id',
  tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS trg_search_filename_dict_ai
AFTER INSERT ON search_filename_dict
BEGIN
  INSERT INTO search_filename_fts(rowid, filename_lc) VALUES (NEW.id, NEW.filename_lc);
END;
CREATE TRIGGER IF NOT EXISTS trg_search_filename_dict_ad
AFTER DELETE ON search_filename_dict
BEGIN
  INSERT INTO search_filename_fts(search_filename_fts, rowid, filename_lc) VALUES ('delete', OLD.id, OLD.filename_lc);
END;
CREATE TABLE IF NOT EXISTS search_exif_dict (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  camera_make TEXT NOT NULL DEFAULT '',
  camera_model TEXT NOT NULL DEFAULT '',
  lens_model TEXT NOT NULL DEFAULT '',
  UNIQUE(camera_make, camera_model, lens_model)
);
CREATE TABLE IF NOT EXISTS image_search_exif (
  image_id INTEGER PRIMARY KEY REFERENCES images(id) ON DELETE CASCADE,
  exif_dict_id INTEGER NOT NULL REFERENCES search_exif_dict(id)
);
CREATE INDEX IF NOT EXISTS idx_image_search_exif_dict
  ON image_search_exif(exif_dict_id, image_id);
CREATE TRIGGER IF NOT EXISTS trg_images_search_insert
AFTER INSERT ON images
BEGIN
  INSERT OR IGNORE INTO search_filename_dict(filename_lc) VALUES (LOWER(NEW.filename));
  INSERT OR IGNORE INTO search_exif_dict(camera_make, camera_model, lens_model)
  SELECT
    LOWER(COALESCE(json_extract(NEW.exif_json, '$.cameraMake'), '')),
    LOWER(COALESCE(json_extract(NEW.exif_json, '$.cameraModel'), '')),
    LOWER(COALESCE(json_extract(NEW.exif_json, '$.lensModel'), ''))
  WHERE NEW.exif_json IS NOT NULL AND NEW.exif_json != '' AND NEW.exif_json != '{}' AND json_valid(NEW.exif_json)
    AND (
      COALESCE(json_extract(NEW.exif_json, '$.cameraMake'), '') != ''
      OR COALESCE(json_extract(NEW.exif_json, '$.cameraModel'), '') != ''
      OR COALESCE(json_extract(NEW.exif_json, '$.lensModel'), '') != ''
    );
  INSERT OR REPLACE INTO image_search_exif(image_id, exif_dict_id)
  SELECT NEW.id, d.id
  FROM search_exif_dict d
  WHERE NEW.exif_json IS NOT NULL AND NEW.exif_json != '' AND NEW.exif_json != '{}' AND json_valid(NEW.exif_json)
    AND d.camera_make = LOWER(COALESCE(json_extract(NEW.exif_json, '$.cameraMake'), ''))
    AND d.camera_model = LOWER(COALESCE(json_extract(NEW.exif_json, '$.cameraModel'), ''))
    AND d.lens_model = LOWER(COALESCE(json_extract(NEW.exif_json, '$.lensModel'), ''))
    AND (d.camera_make != '' OR d.camera_model != '' OR d.lens_model != '');
END;
CREATE TRIGGER IF NOT EXISTS trg_images_search_update_filename
AFTER UPDATE OF filename ON images
WHEN LOWER(OLD.filename) IS NOT LOWER(NEW.filename)
BEGIN
  INSERT OR IGNORE INTO search_filename_dict(filename_lc) VALUES (LOWER(NEW.filename));
END;
CREATE TRIGGER IF NOT EXISTS trg_images_search_update_exif
AFTER UPDATE OF exif_json ON images
WHEN OLD.exif_json IS NOT NEW.exif_json
BEGIN
  DELETE FROM image_search_exif WHERE image_id = NEW.id;
  INSERT OR IGNORE INTO search_exif_dict(camera_make, camera_model, lens_model)
  SELECT
    LOWER(COALESCE(json_extract(NEW.exif_json, '$.cameraMake'), '')),
    LOWER(COALESCE(json_extract(NEW.exif_json, '$.cameraModel'), '')),
    LOWER(COALESCE(json_extract(NEW.exif_json, '$.lensModel'), ''))
  WHERE NEW.exif_json IS NOT NULL AND NEW.exif_json != '' AND NEW.exif_json != '{}' AND json_valid(NEW.exif_json)
    AND (
      COALESCE(json_extract(NEW.exif_json, '$.cameraMake'), '') != ''
      OR COALESCE(json_extract(NEW.exif_json, '$.cameraModel'), '') != ''
      OR COALESCE(json_extract(NEW.exif_json, '$.lensModel'), '') != ''
    );
  INSERT OR REPLACE INTO image_search_exif(image_id, exif_dict_id)
  SELECT NEW.id, d.id
  FROM search_exif_dict d
  WHERE NEW.exif_json IS NOT NULL AND NEW.exif_json != '' AND NEW.exif_json != '{}' AND json_valid(NEW.exif_json)
    AND d.camera_make = LOWER(COALESCE(json_extract(NEW.exif_json, '$.cameraMake'), ''))
    AND d.camera_model = LOWER(COALESCE(json_extract(NEW.exif_json, '$.cameraModel'), ''))
    AND d.lens_model = LOWER(COALESCE(json_extract(NEW.exif_json, '$.lensModel'), ''))
    AND (d.camera_make != '' OR d.camera_model != '' OR d.lens_model != '');
END;
CREATE TRIGGER IF NOT EXISTS trg_images_search_delete
AFTER DELETE ON images
BEGIN
  DELETE FROM image_search_exif WHERE image_id = OLD.id;
END;

CREATE INDEX IF NOT EXISTS idx_archive_decisions_source_work_kind_state
  ON archive_catalog_work_decisions(source_work_id, kind, state, id DESC);
CREATE INDEX IF NOT EXISTS idx_archive_decisions_work_kind_state
  ON archive_catalog_work_decisions(work_id, kind, state);
CREATE INDEX IF NOT EXISTS idx_archive_local_admission_items_local_work_state
  ON archive_local_admission_items(local_work_id, state);
CREATE INDEX IF NOT EXISTS idx_archive_local_admission_items_work_state
  ON archive_local_admission_items(work_id, state);
CREATE INDEX IF NOT EXISTS idx_archive_local_works_absolute_path
  ON archive_catalog_local_works(absolute_path);
CREATE INDEX IF NOT EXISTS idx_archive_fulfillments_work_id
  ON archive_catalog_local_fulfillments(work_id);
CREATE INDEX IF NOT EXISTS idx_archive_fulfillments_decision_id
  ON archive_catalog_local_fulfillments(decision_id);

CREATE TABLE IF NOT EXISTS archive_catalog_source_reuse_entries (
  collection_id INTEGER NOT NULL,
  entry_index INTEGER NOT NULL,
  creator_id INTEGER NOT NULL,
  entry_json TEXT NOT NULL,
  PRIMARY KEY (collection_id, entry_index)
);
CREATE INDEX IF NOT EXISTS idx_source_reuse_entries_order
  ON archive_catalog_source_reuse_entries(collection_id DESC, entry_index ASC);
CREATE INDEX IF NOT EXISTS idx_source_reuse_entries_order_creator
  ON archive_catalog_source_reuse_entries(collection_id DESC, entry_index ASC, creator_id);

CREATE INDEX IF NOT EXISTS idx_admission_web_batches_active_state
  ON local_admission_web_batches(state)
  WHERE state IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS idx_admission_web_collections_active_state
  ON local_admission_web_collections(state)
  WHERE state IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS idx_admission_web_batches_created_order
  ON local_admission_web_batches(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_admission_web_batches_lower_input_root
  ON local_admission_web_batches(lower(input_root))
  WHERE confirmed_json IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_admission_web_batches_prev_collection
  ON local_admission_web_batches(json_extract(context_json, '$.previousCollectionId'))
  WHERE json_valid(context_json);
CREATE INDEX IF NOT EXISTS idx_admission_plans_creator_id
  ON archive_local_admission_plans(json_extract(payload_json, '$.creatorId'))
  WHERE json_valid(payload_json);
CREATE INDEX IF NOT EXISTS idx_admission_plans_lower_input_root
  ON archive_local_admission_plans(lower(json_extract(payload_json, '$.inputRoot')))
  WHERE json_valid(payload_json);

CREATE TRIGGER IF NOT EXISTS trg_source_reuse_entries_ai
AFTER INSERT ON archive_catalog_collections
WHEN NEW.metadata_json IS NOT NULL
  AND json_valid(NEW.metadata_json)
  AND json_type(NEW.metadata_json, '$.localSourceReuse') = 'array'
BEGIN
  INSERT OR REPLACE INTO archive_catalog_source_reuse_entries(collection_id, entry_index, creator_id, entry_json)
  SELECT NEW.id, CAST(je.key AS INTEGER), NEW.creator_id, je.value
  FROM json_each(NEW.metadata_json, '$.localSourceReuse') AS je
  WHERE je.type = 'object'
    AND CASE
      WHEN je.type = 'object' AND json_valid(je.value) THEN (
        json_type(je.value, '$.sourceOrder') IN ('text', 'integer', 'real')
        AND json_type(je.value, '$.rawTitle') = 'text'
        AND json_type(je.value, '$.normalizedTitle') = 'text'
        AND json_type(je.value, '$.reason') = 'text'
        AND json_type(je.value, '$.satisfied') IN ('true', 'false')
        AND json_type(je.value, '$.ruleVersion') IN ('text', 'integer', 'real')
        AND (json_type(je.value, '$.workId') IS NULL OR json_type(je.value, '$.workId') IN ('integer', 'real'))
        AND (json_type(je.value, '$.localWorkId') IS NULL OR json_type(je.value, '$.localWorkId') IN ('integer', 'real'))
        AND json_type(je.value, '$.status') = 'text'
        AND (
          json_extract(je.value, '$.status') = 'review'
          OR (
            json_extract(je.value, '$.status') IN ('reuse', 'existing')
            AND json_type(je.value, '$.satisfied') = 'true'
          )
        )
      )
      ELSE 0
    END = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_source_reuse_entries_au
AFTER UPDATE OF metadata_json, creator_id ON archive_catalog_collections
WHEN OLD.metadata_json IS NOT NEW.metadata_json OR OLD.creator_id IS NOT NEW.creator_id
BEGIN
  DELETE FROM archive_catalog_source_reuse_entries WHERE collection_id = OLD.id;
  INSERT OR REPLACE INTO archive_catalog_source_reuse_entries(collection_id, entry_index, creator_id, entry_json)
  SELECT NEW.id, CAST(je.key AS INTEGER), NEW.creator_id, je.value
  FROM json_each(
    CASE
      WHEN NEW.metadata_json IS NOT NULL
        AND json_valid(NEW.metadata_json)
        AND json_type(NEW.metadata_json, '$.localSourceReuse') = 'array'
      THEN json_extract(NEW.metadata_json, '$.localSourceReuse')
      ELSE '[]'
    END
  ) AS je
  WHERE je.type = 'object'
    AND CASE
      WHEN je.type = 'object' AND json_valid(je.value) THEN (
        json_type(je.value, '$.sourceOrder') IN ('text', 'integer', 'real')
        AND json_type(je.value, '$.rawTitle') = 'text'
        AND json_type(je.value, '$.normalizedTitle') = 'text'
        AND json_type(je.value, '$.reason') = 'text'
        AND json_type(je.value, '$.satisfied') IN ('true', 'false')
        AND json_type(je.value, '$.ruleVersion') IN ('text', 'integer', 'real')
        AND (json_type(je.value, '$.workId') IS NULL OR json_type(je.value, '$.workId') IN ('integer', 'real'))
        AND (json_type(je.value, '$.localWorkId') IS NULL OR json_type(je.value, '$.localWorkId') IN ('integer', 'real'))
        AND json_type(je.value, '$.status') = 'text'
        AND (
          json_extract(je.value, '$.status') = 'review'
          OR (
            json_extract(je.value, '$.status') IN ('reuse', 'existing')
            AND json_type(je.value, '$.satisfied') = 'true'
          )
        )
      )
      ELSE 0
    END = 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_source_reuse_entries_ad
AFTER DELETE ON archive_catalog_collections
BEGIN
  DELETE FROM archive_catalog_source_reuse_entries WHERE collection_id = OLD.id;
END;

CREATE TABLE IF NOT EXISTS local_advertisement_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename TEXT NOT NULL,
  normalized_filename TEXT NOT NULL,
  match_mode TEXT NOT NULL CHECK (match_mode IN ('filename_size', 'filename_only')),
  file_size INTEGER CHECK (file_size IS NULL OR file_size > 0),
  sha256 TEXT,
  is_builtin INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  disabled_at TEXT,
  CHECK (
    (match_mode = 'filename_only' AND file_size IS NULL)
    OR (match_mode = 'filename_size' AND file_size IS NOT NULL AND file_size > 0)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_local_ad_rules_unique_key
  ON local_advertisement_rules(normalized_filename, match_mode, COALESCE(file_size, -1));

CREATE INDEX IF NOT EXISTS idx_local_ad_rules_enabled
  ON local_advertisement_rules(is_enabled, normalized_filename);

INSERT OR IGNORE INTO local_advertisement_rules (
  filename,
  normalized_filename,
  match_mode,
  file_size,
  sha256,
  is_builtin,
  is_enabled,
  note,
  created_at,
  updated_at,
  disabled_at
) VALUES
  ('492.jpg', '492.jpg', 'filename_only', NULL, NULL, 1, 1, '内置基线广告图片', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL),
  ('009-01.jpg', '009-01.jpg', 'filename_only', NULL, NULL, 1, 1, '内置基线广告图片', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL),
  ('252.jpg', '252.jpg', 'filename_only', NULL, NULL, 1, 1, '内置基线广告图片', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL),
  ('252.png', '252.png', 'filename_only', NULL, NULL, 1, 1, '内置基线广告图片', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL),
  ('101.1.jpg', '101.1.jpg', 'filename_only', NULL, NULL, 1, 1, '内置基线广告图片', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL),
  ('3211.jpg', '3211.jpg', 'filename_only', NULL, NULL, 1, 1, '内置基线广告图片', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL),
  ('扫码获取更多列表网红COS作品写真.png', '扫码获取更多列表网红cos作品写真.png', 'filename_only', NULL, NULL, 1, 1, '内置基线广告图片', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL);

CREATE TABLE IF NOT EXISTS upstream_sources (
  source TEXT PRIMARY KEY,
  adapter_kind TEXT NOT NULL,
  display_name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  mirror_domains_json TEXT NOT NULL DEFAULT '[]',
  active_domain TEXT,
  category_slugs_json TEXT NOT NULL DEFAULT '[]',
  excluded_category_ids_json TEXT NOT NULL DEFAULT '[]',
  sync_interval_minutes INTEGER NOT NULL DEFAULT 720 CHECK (sync_interval_minutes >= 15),
  cursor_modified_gmt TEXT,
  last_synced_at TEXT,
  last_sync_status TEXT CHECK (last_sync_status IS NULL OR last_sync_status IN ('ok', 'partial', 'error', 'circuit_open')),
  last_sync_error TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS upstream_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL REFERENCES upstream_sources(source) ON DELETE CASCADE,
  creator_id INTEGER NOT NULL REFERENCES archive_catalog_creators(id) ON DELETE RESTRICT,
  source_collection_id TEXT NOT NULL,
  wp_post_id INTEGER NOT NULL CHECK (wp_post_id > 0),
  collection_title TEXT NOT NULL,
  declared_work_count INTEGER CHECK (declared_work_count IS NULL OR declared_work_count >= 0),
  categories_json TEXT NOT NULL DEFAULT '[]',
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  last_modified_gmt TEXT,
  last_update_note TEXT,
  last_parsed_entry_count INTEGER NOT NULL DEFAULT 0 CHECK (last_parsed_entry_count >= 0),
  last_unparsed_line_count INTEGER NOT NULL DEFAULT 0 CHECK (last_unparsed_line_count >= 0),
  last_synced_at TEXT,
  last_sync_status TEXT CHECK (last_sync_status IS NULL OR last_sync_status IN ('ok', 'circuit_open', 'error')),
  last_sync_error TEXT,
  circuit_breaker_tripped INTEGER NOT NULL DEFAULT 0 CHECK (circuit_breaker_tripped IN (0, 1)),
  circuit_breaker_reason TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(source, source_collection_id),
  UNIQUE(source, wp_post_id)
);

CREATE INDEX IF NOT EXISTS idx_upstream_subscriptions_creator
  ON upstream_subscriptions(creator_id, is_active);

CREATE INDEX IF NOT EXISTS idx_upstream_subscriptions_source_active
  ON upstream_subscriptions(source, is_active, last_modified_gmt);

CREATE TABLE IF NOT EXISTS upstream_catalog_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id INTEGER NOT NULL REFERENCES upstream_subscriptions(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  entry_key TEXT NOT NULL,
  source_order INTEGER CHECK (source_order IS NULL OR source_order >= 0),
  source_order_label TEXT,
  raw_title TEXT NOT NULL,
  clean_title TEXT NOT NULL,
  media_summary TEXT,
  declared_images INTEGER CHECK (declared_images IS NULL OR declared_images >= 0),
  declared_videos INTEGER CHECK (declared_videos IS NULL OR declared_videos >= 0),
  declared_bytes INTEGER CHECK (declared_bytes IS NULL OR declared_bytes >= 0),
  order_collision INTEGER NOT NULL DEFAULT 0 CHECK (order_collision IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_revision TEXT,
  content_hash TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE(subscription_id, entry_key)
);

CREATE INDEX IF NOT EXISTS idx_upstream_entries_sub_active
  ON upstream_catalog_entries(subscription_id, is_active, source_order);

CREATE INDEX IF NOT EXISTS idx_upstream_entries_source_key
  ON upstream_catalog_entries(source, entry_key);

CREATE TABLE IF NOT EXISTS upstream_collection_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id INTEGER NOT NULL UNIQUE REFERENCES upstream_subscriptions(id) ON DELETE CASCADE,
  creator_id INTEGER NOT NULL REFERENCES archive_catalog_creators(id) ON DELETE RESTRICT,
  source TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'baidu',
  share_url TEXT NOT NULL,
  root_folder_name TEXT,
  folder_depth INTEGER NOT NULL DEFAULT 1 CHECK (folder_depth IN (0, 1)),
  file_naming_profile TEXT NOT NULL DEFAULT 'pad3_no_ext',
  last_verified_at TEXT,
  last_file_count INTEGER CHECK (last_file_count IS NULL OR last_file_count >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'stale', 'invalidated')),
  invalidated_reason TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_upstream_collection_deliveries_creator
  ON upstream_collection_deliveries(creator_id, source);

CREATE TABLE IF NOT EXISTS upstream_staging_batches (
  id TEXT PRIMARY KEY,
  cloud_root_path TEXT NOT NULL,
  topology_mode TEXT NOT NULL DEFAULT 'batch_flat_source'
    CHECK (topology_mode IN ('batch_flat_source', 'batch_nested_source', 'flat_per_source')),
  local_unpack_inbox_root TEXT NOT NULL,
  max_creators INTEGER NOT NULL DEFAULT 50 CHECK (max_creators >= 1 AND max_creators <= 500),
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'staging', 'staged', 'downloaded', 'completed', 'cancelled')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS upstream_staging_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id TEXT NOT NULL REFERENCES upstream_staging_batches(id) ON DELETE RESTRICT,
  subscription_id INTEGER NOT NULL REFERENCES upstream_subscriptions(id) ON DELETE CASCADE,
  entry_id INTEGER NOT NULL REFERENCES upstream_catalog_entries(id) ON DELETE CASCADE,
  creator_id INTEGER NOT NULL REFERENCES archive_catalog_creators(id) ON DELETE RESTRICT,
  source TEXT NOT NULL,
  source_collection_id TEXT NOT NULL,
  source_order INTEGER CHECK (source_order IS NULL OR source_order >= 0),
  expected_remote_filename TEXT NOT NULL,
  cloud_target_relative_dir TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'claimed', 'staged', 'downloaded', 'unpacking', 'unpacked', 'ingested', 'failed', 'cancelled')),
  claimed_by TEXT,
  claimed_at TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  intent_token TEXT,
  intent_at TEXT,
  last_error TEXT,
  staged_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_upstream_staging_active_entry
  ON upstream_staging_tasks(entry_id)
  WHERE status IN ('pending', 'claimed', 'staged', 'downloaded', 'unpacking', 'unpacked');

CREATE INDEX IF NOT EXISTS idx_upstream_staging_tasks_batch_sub_status
  ON upstream_staging_tasks(batch_id, subscription_id, status);

CREATE INDEX IF NOT EXISTS idx_upstream_staging_tasks_creator_status
  ON upstream_staging_tasks(creator_id, status);

CREATE INDEX IF NOT EXISTS idx_upstream_staging_tasks_sub_status
  ON upstream_staging_tasks(subscription_id, status);

CREATE TABLE IF NOT EXISTS upstream_unpack_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  staging_task_id INTEGER REFERENCES upstream_staging_tasks(id) ON DELETE SET NULL,
  subscription_id INTEGER REFERENCES upstream_subscriptions(id) ON DELETE SET NULL,
  entry_id INTEGER REFERENCES upstream_catalog_entries(id) ON DELETE SET NULL,
  creator_id INTEGER NOT NULL REFERENCES archive_catalog_creators(id) ON DELETE RESTRICT,
  source TEXT NOT NULL,
  source_archive_path TEXT NOT NULL,
  source_archive_name TEXT NOT NULL,
  source_archive_size INTEGER NOT NULL CHECK (source_archive_size >= 0),
  source_archive_mtime INTEGER NOT NULL,
  source_archive_sha256 TEXT NOT NULL,
  waiting_parent_name TEXT,
  waiting_work_dir_name TEXT,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'unpacking', 'unpacked', 'ingested', 'failed', 'cancelled')),
  cleanup_status TEXT NOT NULL DEFAULT 'not_ready'
    CHECK (cleanup_status IN ('not_ready', 'pending', 'recycled', 'failed')),
  error_code TEXT,
  error_detail TEXT,
  cleanup_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_upstream_unpack_jobs_waiting_lookup
  ON upstream_unpack_jobs(creator_id, waiting_parent_name, waiting_work_dir_name, status);

CREATE INDEX IF NOT EXISTS idx_upstream_unpack_jobs_creator_status
  ON upstream_unpack_jobs(creator_id, status);

CREATE INDEX IF NOT EXISTS idx_upstream_unpack_jobs_staging_task
  ON upstream_unpack_jobs(staging_task_id);

CREATE INDEX IF NOT EXISTS idx_upstream_unpack_jobs_entry
  ON upstream_unpack_jobs(entry_id, status);

CREATE TABLE IF NOT EXISTS work_tag_definitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  namespace TEXT NOT NULL CHECK (namespace IN ('ip', 'character', 'costume', 'theme', 'general')),
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  implied_tag_id INTEGER REFERENCES work_tag_definitions(id) ON DELETE SET NULL,
  is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1)),
  pinned_order INTEGER NOT NULL DEFAULT 0,
  is_builtin INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (implied_tag_id IS NULL OR implied_tag_id <> id),
  UNIQUE (namespace, normalized_name)
);

CREATE INDEX IF NOT EXISTS idx_work_tag_definitions_namespace_pinned
  ON work_tag_definitions(is_pinned DESC, pinned_order ASC, namespace ASC, display_name ASC);

CREATE INDEX IF NOT EXISTS idx_work_tag_definitions_implied
  ON work_tag_definitions(implied_tag_id)
  WHERE implied_tag_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS work_tag_aliases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tag_id INTEGER NOT NULL REFERENCES work_tag_definitions(id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  normalized_alias TEXT NOT NULL,
  match_mode TEXT NOT NULL DEFAULT 'auto' CHECK (match_mode IN ('auto', 'requires_ip', 'search_only')),
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('builtin', 'manual')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tag_id, normalized_alias)
);

CREATE INDEX IF NOT EXISTS idx_work_tag_aliases_normalized
  ON work_tag_aliases(normalized_alias, tag_id);

CREATE TABLE IF NOT EXISTS work_tags (
  work_id INTEGER NOT NULL REFERENCES archive_catalog_works(id) ON DELETE RESTRICT,
  tag_id INTEGER NOT NULL REFERENCES work_tag_definitions(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'rejected')),
  source TEXT NOT NULL CHECK (source IN ('manual', 'rule_title', 'sidecar')),
  confidence REAL CHECK (confidence IS NULL OR (confidence >= 0.0 AND confidence <= 1.0)),
  rule_version TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (work_id, tag_id)
);

CREATE INDEX IF NOT EXISTS idx_work_tags_tag_active
  ON work_tags(tag_id, work_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_work_tags_work_active
  ON work_tags(work_id, tag_id)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS smart_collections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  filter_json TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_smart_collections_order
  ON smart_collections(is_pinned DESC, sort_order ASC, id ASC);

CREATE TRIGGER IF NOT EXISTS rc_dirty_archive_catalog_local_works_retained_update
AFTER UPDATE OF retained_original_count ON archive_catalog_local_works
WHEN OLD.retained_original_count IS NOT NEW.retained_original_count
BEGIN
  INSERT INTO resource_catalog_state(creator_id,generation)
  SELECT creator_id,1 FROM (
    SELECT creator_id FROM archive_catalog_works WHERE id=OLD.work_id
    UNION SELECT creator_id FROM archive_catalog_local_creator_folders WHERE id=OLD.local_creator_folder_id
    UNION SELECT creator_id FROM archive_catalog_works WHERE id=NEW.work_id
    UNION SELECT creator_id FROM archive_catalog_local_creator_folders WHERE id=NEW.local_creator_folder_id
  ) WHERE creator_id IS NOT NULL
  ON CONFLICT(creator_id) DO UPDATE SET generation=generation+1,last_error=NULL,failed_generation=NULL,retry_after=NULL;
END;

RELEASE __foldergram_schema_init;
`;
