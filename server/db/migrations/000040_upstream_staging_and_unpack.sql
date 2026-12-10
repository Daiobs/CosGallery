-- migrate:up
-- M1: Multi-source upstream staging bridge tables, A-Slim batches, delivery cache,
-- and zero-sidecar safe archive unpack ledger. Purely additive; legacy Costuan tables untouched.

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

-- migrate:down
DROP INDEX IF EXISTS idx_upstream_unpack_jobs_entry;
DROP INDEX IF EXISTS idx_upstream_unpack_jobs_staging_task;
DROP INDEX IF EXISTS idx_upstream_unpack_jobs_creator_status;
DROP INDEX IF EXISTS idx_upstream_unpack_jobs_waiting_lookup;
DROP TABLE IF EXISTS upstream_unpack_jobs;
DROP INDEX IF EXISTS idx_upstream_staging_tasks_sub_status;
DROP INDEX IF EXISTS idx_upstream_staging_tasks_creator_status;
DROP INDEX IF EXISTS idx_upstream_staging_tasks_batch_sub_status;
DROP INDEX IF EXISTS idx_upstream_staging_active_entry;
DROP TABLE IF EXISTS upstream_staging_tasks;
DROP TABLE IF EXISTS upstream_staging_batches;
DROP INDEX IF EXISTS idx_upstream_collection_deliveries_creator;
DROP TABLE IF EXISTS upstream_collection_deliveries;
