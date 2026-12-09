-- migrate:up
-- MVP-1A: Multi-source upstream update radar with independent snapshot table
-- (delayed authoritative Work creation until download admission or explicit user sign-off).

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

-- migrate:down
DROP INDEX IF EXISTS idx_upstream_entries_source_key;
DROP INDEX IF EXISTS idx_upstream_entries_sub_active;
DROP TABLE IF EXISTS upstream_catalog_entries;
DROP INDEX IF EXISTS idx_upstream_subscriptions_source_active;
DROP INDEX IF EXISTS idx_upstream_subscriptions_creator;
DROP TABLE IF EXISTS upstream_subscriptions;
DROP TABLE IF EXISTS upstream_sources;
