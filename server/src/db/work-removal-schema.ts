// Durable user decisions are separate from scan-derived availability.
export const workRemovalSchemaSql = `
CREATE TABLE IF NOT EXISTS removal_operations (
 operation_id TEXT PRIMARY KEY, kind TEXT NOT NULL, target_id INTEGER NOT NULL,
 mode TEXT NOT NULL, state TEXT NOT NULL, payload_json TEXT NOT NULL,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, error TEXT,
 volume_id INTEGER NULL REFERENCES storage_volumes(id), volume_uuid TEXT NULL
);
CREATE TABLE IF NOT EXISTS work_removals (
 work_id INTEGER PRIMARY KEY REFERENCES archive_catalog_works(id),
 state TEXT NOT NULL CHECK(state IN ('trashed','deleted')),
 operation_id TEXT NOT NULL REFERENCES removal_operations(operation_id),
 snapshot_json TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS work_removal_paths (
 work_id INTEGER NOT NULL REFERENCES archive_catalog_works(id),
 local_work_id INTEGER NOT NULL REFERENCES archive_catalog_local_works(id),
 absolute_path TEXT NOT NULL, relative_path TEXT NOT NULL,
 volume_id INTEGER NULL REFERENCES storage_volumes(id),
 PRIMARY KEY(work_id,local_work_id)
);
CREATE TABLE IF NOT EXISTS media_trash_entries (
 image_id INTEGER PRIMARY KEY REFERENCES images(id),
 post_id INTEGER NOT NULL REFERENCES posts(id),
 original_position INTEGER NOT NULL, original_post_type TEXT NOT NULL,
 original_order_json TEXT NOT NULL DEFAULT '[]',
 original_file_identity TEXT,
 previous_image_id INTEGER, next_image_id INTEGER,
 trashed_at TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
 restored_at TEXT
);
CREATE TABLE IF NOT EXISTS media_fulfillment_adjustments (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 fulfillment_id INTEGER NOT NULL REFERENCES archive_catalog_local_fulfillments(id),
 before_snapshot_json TEXT NOT NULL, after_snapshot_json TEXT NOT NULL,
 reason TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_media_fulfillment_adjustments_latest ON media_fulfillment_adjustments(fulfillment_id,id DESC);
CREATE INDEX IF NOT EXISTS idx_work_removal_paths_relative_path ON work_removal_paths(relative_path);
CREATE INDEX IF NOT EXISTS idx_work_removal_paths_volume_rel ON work_removal_paths(volume_id,relative_path);
CREATE INDEX IF NOT EXISTS idx_removal_operations_volume_state ON removal_operations(volume_id,state);
CREATE INDEX IF NOT EXISTS idx_media_trash_entries_active_post ON media_trash_entries(active,post_id,image_id);
CREATE INDEX IF NOT EXISTS idx_media_trash_entries_active_image ON media_trash_entries(active,image_id);
CREATE TRIGGER IF NOT EXISTS work_removal_dirty_insert AFTER INSERT ON work_removals BEGIN
 INSERT INTO resource_catalog_state(creator_id,generation)
 SELECT creator_id,1 FROM archive_catalog_works WHERE id=NEW.work_id
 ON CONFLICT(creator_id) DO UPDATE SET generation=generation+1,last_error=NULL,failed_generation=NULL,retry_after=NULL;
END;
CREATE TRIGGER IF NOT EXISTS work_removal_dirty_delete AFTER DELETE ON work_removals BEGIN
 INSERT INTO resource_catalog_state(creator_id,generation)
 SELECT creator_id,1 FROM archive_catalog_works WHERE id=OLD.work_id
 ON CONFLICT(creator_id) DO UPDATE SET generation=generation+1,last_error=NULL,failed_generation=NULL,retry_after=NULL;
END;
CREATE TRIGGER IF NOT EXISTS work_removal_dirty_update AFTER UPDATE ON work_removals BEGIN
 INSERT INTO resource_catalog_state(creator_id,generation)
 SELECT creator_id,1 FROM (
  SELECT creator_id FROM archive_catalog_works WHERE id=OLD.work_id
  UNION
  SELECT creator_id FROM archive_catalog_works WHERE id=NEW.work_id
 ) WHERE creator_id IS NOT NULL
 ON CONFLICT(creator_id) DO UPDATE SET generation=generation+1,last_error=NULL,failed_generation=NULL,retry_after=NULL;
END;
CREATE TRIGGER IF NOT EXISTS work_removal_prevent_local_insert BEFORE INSERT ON archive_catalog_local_works
WHEN EXISTS(SELECT 1 FROM work_removals WHERE work_id=NEW.work_id)
BEGIN SELECT RAISE(ABORT,'Removed Work cannot acquire local copies'); END;
CREATE TRIGGER IF NOT EXISTS work_removal_prevent_local_reattach BEFORE UPDATE OF work_id ON archive_catalog_local_works
WHEN NEW.work_id IS NOT OLD.work_id AND EXISTS(SELECT 1 FROM work_removals WHERE work_id=NEW.work_id)
BEGIN SELECT RAISE(ABORT,'Removed Work cannot acquire local copies'); END;
CREATE TRIGGER IF NOT EXISTS work_removal_preserve_local BEFORE UPDATE OF work_id,is_active,post_id ON archive_catalog_local_works
WHEN EXISTS(SELECT 1 FROM work_removals WHERE work_id=OLD.work_id)
 AND (NEW.work_id IS NOT OLD.work_id OR NEW.is_active<>0 OR (NEW.post_id IS NOT NULL AND NEW.post_id IS NOT OLD.post_id))
BEGIN SELECT RAISE(ABORT,'Removed Work cannot be reactivated'); END;
CREATE TRIGGER IF NOT EXISTS work_removal_preserve_deleted_update BEFORE UPDATE ON work_removals
WHEN OLD.state='deleted' AND (NEW.state IS NOT 'deleted' OR NEW.work_id IS NOT OLD.work_id)
BEGIN SELECT RAISE(ABORT,'Deleted Work removal record is immutable'); END;
CREATE TRIGGER IF NOT EXISTS work_removal_preserve_deleted_delete BEFORE DELETE ON work_removals
WHEN OLD.state='deleted'
BEGIN SELECT RAISE(ABORT,'Deleted Work removal record is immutable'); END;
`;
