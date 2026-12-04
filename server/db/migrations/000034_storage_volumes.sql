-- migrate:up transaction:false
PRAGMA foreign_keys = OFF;
PRAGMA legacy_alter_table = ON;
BEGIN IMMEDIATE;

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

CREATE INDEX IF NOT EXISTS idx_creator_volume_rebind_events_folder
  ON creator_volume_rebind_events(creator_folder_id, created_at DESC);

-- Zero-rebuild incremental column additions on folders/scan/removal/ingest/admission tables.
-- images (600k+) and posts (11k+) remain 100% untouched; all 000033 indexes stay intact.
ALTER TABLE folders ADD COLUMN volume_id INTEGER NOT NULL DEFAULT 1 REFERENCES storage_volumes(id);
CREATE INDEX IF NOT EXISTS idx_folders_volume_role ON folders(volume_id, role, folder_path);

ALTER TABLE folder_scan_state ADD COLUMN volume_id INTEGER NOT NULL DEFAULT 1 REFERENCES storage_volumes(id);
CREATE INDEX IF NOT EXISTS idx_folder_scan_state_volume ON folder_scan_state(volume_id, folder_path);

ALTER TABLE scan_runs ADD COLUMN volume_id INTEGER NULL REFERENCES storage_volumes(id);
ALTER TABLE scan_runs ADD COLUMN volume_summary_json TEXT NULL;

ALTER TABLE removal_operations ADD COLUMN volume_id INTEGER NULL REFERENCES storage_volumes(id);
ALTER TABLE removal_operations ADD COLUMN volume_uuid TEXT NULL;
UPDATE removal_operations SET volume_id = 1 WHERE volume_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_removal_operations_volume_state ON removal_operations(volume_id, state);

ALTER TABLE local_ingest_jobs ADD COLUMN target_volume_id INTEGER NULL REFERENCES storage_volumes(id);
ALTER TABLE local_ingest_jobs ADD COLUMN target_volume_uuid TEXT NULL;
UPDATE local_ingest_jobs
SET target_volume_id = 1
WHERE target_volume_id IS NULL
  AND (target_path IS NOT NULL OR status IN ('queued', 'running', 'awaiting_review', 'reconciling'));

ALTER TABLE archive_local_admission_plans ADD COLUMN target_volume_id INTEGER NULL REFERENCES storage_volumes(id);
ALTER TABLE archive_local_admission_plans ADD COLUMN target_volume_uuid TEXT NULL;

ALTER TABLE local_admission_web_batches ADD COLUMN target_volume_id INTEGER NULL REFERENCES storage_volumes(id);
ALTER TABLE local_admission_web_batches ADD COLUMN target_volume_uuid TEXT NULL;

-- Small-table atomic replacement of archive_catalog_local_creator_folders:
-- preserves exact 13 columns + id + FKs, adds volume_id, replaces UNIQUE(root_path, relative_path)
-- with partial unique indexes so historical is_active=0 rows remain intact.
DROP TRIGGER IF EXISTS rc_dirty_archive_catalog_local_creator_folders_insert;
DROP TRIGGER IF EXISTS rc_dirty_archive_catalog_local_creator_folders_update;
DROP TRIGGER IF EXISTS rc_dirty_archive_catalog_local_creator_folders_delete;

CREATE TABLE archive_catalog_local_creator_folders_v34 (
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

INSERT INTO archive_catalog_local_creator_folders_v34 (
  id, volume_id, gallery_folder_id, creator_id, root_path, relative_path,
  absolute_path, folder_name, match_status, match_method, is_active,
  scanned_at, created_at, updated_at
)
SELECT
  id, 1, gallery_folder_id, creator_id, root_path, relative_path,
  absolute_path, folder_name, match_status, match_method, is_active,
  scanned_at, created_at, updated_at
FROM archive_catalog_local_creator_folders;

DROP TABLE archive_catalog_local_creator_folders;
ALTER TABLE archive_catalog_local_creator_folders_v34
  RENAME TO archive_catalog_local_creator_folders;

CREATE INDEX idx_catalog_folder_gallery
  ON archive_catalog_local_creator_folders(gallery_folder_id);
CREATE UNIQUE INDEX idx_catalog_folder_gallery_active
  ON archive_catalog_local_creator_folders(gallery_folder_id)
  WHERE is_active = 1 AND gallery_folder_id IS NOT NULL;
CREATE INDEX idx_archive_catalog_local_folders_creator
  ON archive_catalog_local_creator_folders(creator_id, is_active);

CREATE UNIQUE INDEX idx_archive_local_creator_vol_rel_active
  ON archive_catalog_local_creator_folders(volume_id, relative_path)
  WHERE is_active = 1;
CREATE UNIQUE INDEX idx_archive_local_creator_active_rel_ci
  ON archive_catalog_local_creator_folders(LOWER(relative_path))
  WHERE is_active = 1
    AND NOT (COALESCE(match_method, '') = 'manual-admission' AND gallery_folder_id IS NULL);
CREATE INDEX idx_archive_local_creator_volume_active
  ON archive_catalog_local_creator_folders(volume_id, is_active);

CREATE TRIGGER IF NOT EXISTS rc_dirty_archive_catalog_local_creator_folders_insert
AFTER INSERT ON archive_catalog_local_creator_folders
BEGIN
 INSERT INTO resource_catalog_state(creator_id,generation)
 SELECT creator_id,1 FROM (SELECT NEW.creator_id AS creator_id UNION SELECT creator_id FROM archive_catalog_local_creator_folders WHERE gallery_folder_id=NEW.gallery_folder_id UNION SELECT w.creator_id FROM archive_catalog_local_works l JOIN archive_catalog_works w ON w.id=l.work_id WHERE l.local_creator_folder_id=NEW.id) WHERE creator_id IS NOT NULL
 ON CONFLICT(creator_id) DO UPDATE SET generation=generation+1,last_error=NULL,failed_generation=NULL,retry_after=NULL;
END;

CREATE TRIGGER IF NOT EXISTS rc_dirty_archive_catalog_local_creator_folders_update
AFTER UPDATE OF volume_id,creator_id,gallery_folder_id,root_path,relative_path,absolute_path,match_status,is_active ON archive_catalog_local_creator_folders
WHEN OLD.volume_id IS NOT NEW.volume_id OR OLD.creator_id IS NOT NEW.creator_id OR OLD.gallery_folder_id IS NOT NEW.gallery_folder_id OR OLD.root_path IS NOT NEW.root_path OR OLD.relative_path IS NOT NEW.relative_path OR OLD.absolute_path IS NOT NEW.absolute_path OR OLD.match_status IS NOT NEW.match_status OR OLD.is_active IS NOT NEW.is_active
BEGIN
 INSERT INTO resource_catalog_state(creator_id,generation)
 SELECT creator_id,1 FROM (SELECT OLD.creator_id AS creator_id UNION SELECT creator_id FROM archive_catalog_local_creator_folders WHERE gallery_folder_id=OLD.gallery_folder_id UNION SELECT w.creator_id FROM archive_catalog_local_works l JOIN archive_catalog_works w ON w.id=l.work_id WHERE l.local_creator_folder_id=OLD.id UNION SELECT NEW.creator_id AS creator_id UNION SELECT creator_id FROM archive_catalog_local_creator_folders WHERE gallery_folder_id=NEW.gallery_folder_id UNION SELECT w.creator_id FROM archive_catalog_local_works l JOIN archive_catalog_works w ON w.id=l.work_id WHERE l.local_creator_folder_id=NEW.id) WHERE creator_id IS NOT NULL
 ON CONFLICT(creator_id) DO UPDATE SET generation=generation+1,last_error=NULL,failed_generation=NULL,retry_after=NULL;
END;

CREATE TRIGGER IF NOT EXISTS rc_dirty_archive_catalog_local_creator_folders_delete
BEFORE DELETE ON archive_catalog_local_creator_folders
BEGIN
 INSERT INTO resource_catalog_state(creator_id,generation)
 SELECT creator_id,1 FROM (SELECT OLD.creator_id AS creator_id UNION SELECT creator_id FROM archive_catalog_local_creator_folders WHERE gallery_folder_id=OLD.gallery_folder_id UNION SELECT w.creator_id FROM archive_catalog_local_works l JOIN archive_catalog_works w ON w.id=l.work_id WHERE l.local_creator_folder_id=OLD.id) WHERE creator_id IS NOT NULL
 ON CONFLICT(creator_id) DO UPDATE SET generation=generation+1,last_error=NULL,failed_generation=NULL,retry_after=NULL;
END;

ALTER TABLE work_removal_paths ADD COLUMN volume_id INTEGER NULL REFERENCES storage_volumes(id);
UPDATE work_removal_paths
SET volume_id = COALESCE(
  (
    SELECT cf.volume_id
    FROM archive_catalog_local_works lw
    JOIN archive_catalog_local_creator_folders cf ON cf.id = lw.local_creator_folder_id
    WHERE lw.id = work_removal_paths.local_work_id
  ),
  1
)
WHERE volume_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_work_removal_paths_volume_rel ON work_removal_paths(volume_id, relative_path);

COMMIT;
PRAGMA legacy_alter_table = OFF;
PRAGMA foreign_keys = ON;

-- migrate:down transaction:false
PRAGMA foreign_keys = OFF;
PRAGMA legacy_alter_table = ON;
BEGIN IMMEDIATE;

-- Fail-closed guard: refuse downgrade whenever any secondary volume or multi-volume reference exists.
CREATE TEMP TABLE _v34_down_guard (ok INTEGER);
CREATE TEMP TRIGGER _v34_down_guard_trg
BEFORE INSERT ON _v34_down_guard
WHEN (SELECT COUNT(*) FROM storage_volumes) > 1
  OR EXISTS (SELECT 1 FROM storage_volumes WHERE id <> 1)
  OR EXISTS (SELECT 1 FROM folders WHERE volume_id <> 1)
  OR EXISTS (SELECT 1 FROM folder_scan_state WHERE volume_id <> 1)
  OR EXISTS (SELECT 1 FROM archive_catalog_local_creator_folders WHERE volume_id <> 1)
  OR EXISTS (SELECT 1 FROM scan_runs WHERE volume_id IS NOT NULL AND volume_id <> 1)
  OR EXISTS (SELECT 1 FROM work_removal_paths WHERE volume_id IS NOT NULL AND volume_id <> 1)
  OR EXISTS (SELECT 1 FROM removal_operations WHERE volume_id IS NOT NULL AND volume_id <> 1)
  OR EXISTS (SELECT 1 FROM local_ingest_jobs WHERE target_volume_id IS NOT NULL AND target_volume_id <> 1)
  OR EXISTS (SELECT 1 FROM archive_local_admission_plans WHERE target_volume_id IS NOT NULL AND target_volume_id <> 1)
  OR EXISTS (SELECT 1 FROM local_admission_web_batches WHERE target_volume_id IS NOT NULL AND target_volume_id <> 1)
  OR EXISTS (SELECT 1 FROM creator_volume_rebind_events)
BEGIN
  SELECT RAISE(ABORT, 'MIGRATION_DOWN_MULTI_VOLUME_DATA_PRESENT');
END;
INSERT INTO _v34_down_guard VALUES (1);
DROP TRIGGER _v34_down_guard_trg;
DROP TABLE _v34_down_guard;

-- Step 1: Explicitly DROP triggers and indexes BEFORE any ALTER TABLE DROP COLUMN.
DROP TRIGGER IF EXISTS rc_dirty_archive_catalog_local_creator_folders_insert;
DROP TRIGGER IF EXISTS rc_dirty_archive_catalog_local_creator_folders_update;
DROP TRIGGER IF EXISTS rc_dirty_archive_catalog_local_creator_folders_delete;

DROP INDEX IF EXISTS idx_folders_volume_role;
DROP INDEX IF EXISTS idx_folder_scan_state_volume;
DROP INDEX IF EXISTS idx_work_removal_paths_volume_rel;
DROP INDEX IF EXISTS idx_removal_operations_volume_state;
DROP INDEX IF EXISTS idx_archive_local_creator_vol_rel_active;
DROP INDEX IF EXISTS idx_archive_local_creator_active_rel_ci;
DROP INDEX IF EXISTS idx_archive_local_creator_volume_active;
DROP INDEX IF EXISTS idx_creator_volume_rebind_events_folder;
DROP INDEX IF EXISTS idx_storage_volumes_single_primary;
DROP INDEX IF EXISTS idx_storage_volumes_single_default_ingest;

-- Step 2: Restore archive_catalog_local_creator_folders to exact 000033 structure.
CREATE TABLE archive_catalog_local_creator_folders_v33 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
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
  UNIQUE(root_path, relative_path),
  FOREIGN KEY (creator_id) REFERENCES archive_catalog_creators(id) ON DELETE SET NULL,
  CHECK (match_status IN ('matched', 'unmatched', 'ambiguous')),
  CHECK (is_active IN (0, 1))
);

INSERT INTO archive_catalog_local_creator_folders_v33 (
  id, gallery_folder_id, creator_id, root_path, relative_path,
  absolute_path, folder_name, match_status, match_method, is_active,
  scanned_at, created_at, updated_at
)
SELECT
  id, gallery_folder_id, creator_id, root_path, relative_path,
  absolute_path, folder_name, match_status, match_method, is_active,
  scanned_at, created_at, updated_at
FROM archive_catalog_local_creator_folders;

DROP TABLE archive_catalog_local_creator_folders;
ALTER TABLE archive_catalog_local_creator_folders_v33
  RENAME TO archive_catalog_local_creator_folders;

CREATE INDEX idx_catalog_folder_gallery
  ON archive_catalog_local_creator_folders(gallery_folder_id);
CREATE UNIQUE INDEX idx_catalog_folder_gallery_active
  ON archive_catalog_local_creator_folders(gallery_folder_id)
  WHERE is_active = 1 AND gallery_folder_id IS NOT NULL;
CREATE INDEX idx_archive_catalog_local_folders_creator
  ON archive_catalog_local_creator_folders(creator_id, is_active);

CREATE TRIGGER IF NOT EXISTS rc_dirty_archive_catalog_local_creator_folders_insert
AFTER INSERT ON archive_catalog_local_creator_folders
BEGIN
 INSERT INTO resource_catalog_state(creator_id,generation)
 SELECT creator_id,1 FROM (SELECT NEW.creator_id AS creator_id UNION SELECT creator_id FROM archive_catalog_local_creator_folders WHERE gallery_folder_id=NEW.gallery_folder_id UNION SELECT w.creator_id FROM archive_catalog_local_works l JOIN archive_catalog_works w ON w.id=l.work_id WHERE l.local_creator_folder_id=NEW.id) WHERE creator_id IS NOT NULL
 ON CONFLICT(creator_id) DO UPDATE SET generation=generation+1,last_error=NULL,failed_generation=NULL,retry_after=NULL;
END;

CREATE TRIGGER IF NOT EXISTS rc_dirty_archive_catalog_local_creator_folders_update
AFTER UPDATE OF creator_id,gallery_folder_id,relative_path,match_status,is_active ON archive_catalog_local_creator_folders WHEN OLD.creator_id IS NOT NEW.creator_id OR OLD.gallery_folder_id IS NOT NEW.gallery_folder_id OR OLD.relative_path IS NOT NEW.relative_path OR OLD.match_status IS NOT NEW.match_status OR OLD.is_active IS NOT NEW.is_active
BEGIN
 INSERT INTO resource_catalog_state(creator_id,generation)
 SELECT creator_id,1 FROM (SELECT OLD.creator_id AS creator_id UNION SELECT creator_id FROM archive_catalog_local_creator_folders WHERE gallery_folder_id=OLD.gallery_folder_id UNION SELECT w.creator_id FROM archive_catalog_local_works l JOIN archive_catalog_works w ON w.id=l.work_id WHERE l.local_creator_folder_id=OLD.id UNION SELECT NEW.creator_id AS creator_id UNION SELECT creator_id FROM archive_catalog_local_creator_folders WHERE gallery_folder_id=NEW.gallery_folder_id UNION SELECT w.creator_id FROM archive_catalog_local_works l JOIN archive_catalog_works w ON w.id=l.work_id WHERE l.local_creator_folder_id=NEW.id) WHERE creator_id IS NOT NULL
 ON CONFLICT(creator_id) DO UPDATE SET generation=generation+1,last_error=NULL,failed_generation=NULL,retry_after=NULL;
END;

CREATE TRIGGER IF NOT EXISTS rc_dirty_archive_catalog_local_creator_folders_delete
BEFORE DELETE ON archive_catalog_local_creator_folders
BEGIN
 INSERT INTO resource_catalog_state(creator_id,generation)
 SELECT creator_id,1 FROM (SELECT OLD.creator_id AS creator_id UNION SELECT creator_id FROM archive_catalog_local_creator_folders WHERE gallery_folder_id=OLD.gallery_folder_id UNION SELECT w.creator_id FROM archive_catalog_local_works l JOIN archive_catalog_works w ON w.id=l.work_id WHERE l.local_creator_folder_id=OLD.id) WHERE creator_id IS NOT NULL
 ON CONFLICT(creator_id) DO UPDATE SET generation=generation+1,last_error=NULL,failed_generation=NULL,retry_after=NULL;
END;

-- Step 3: Drop added columns and new tables.
ALTER TABLE work_removal_paths DROP COLUMN volume_id;
ALTER TABLE local_admission_web_batches DROP COLUMN target_volume_uuid;
ALTER TABLE local_admission_web_batches DROP COLUMN target_volume_id;
ALTER TABLE archive_local_admission_plans DROP COLUMN target_volume_uuid;
ALTER TABLE archive_local_admission_plans DROP COLUMN target_volume_id;
ALTER TABLE local_ingest_jobs DROP COLUMN target_volume_uuid;
ALTER TABLE local_ingest_jobs DROP COLUMN target_volume_id;
ALTER TABLE removal_operations DROP COLUMN volume_uuid;
ALTER TABLE removal_operations DROP COLUMN volume_id;
ALTER TABLE scan_runs DROP COLUMN volume_summary_json;
ALTER TABLE scan_runs DROP COLUMN volume_id;
ALTER TABLE folder_scan_state DROP COLUMN volume_id;
ALTER TABLE folders DROP COLUMN volume_id;

DROP TABLE IF EXISTS creator_volume_rebind_events;
DROP TABLE IF EXISTS storage_volumes;

COMMIT;
PRAGMA legacy_alter_table = OFF;
PRAGMA foreign_keys = ON;
