-- migrate:up

DROP TRIGGER IF EXISTS work_removal_dirty_insert;
CREATE TRIGGER work_removal_dirty_insert AFTER INSERT ON work_removals BEGIN
 INSERT INTO resource_catalog_state(creator_id,generation)
 SELECT creator_id,1 FROM archive_catalog_works WHERE id=NEW.work_id
 ON CONFLICT(creator_id) DO UPDATE SET generation=generation+1,last_error=NULL,failed_generation=NULL,retry_after=NULL;
END;

DROP TRIGGER IF EXISTS work_removal_dirty_delete;
CREATE TRIGGER work_removal_dirty_delete AFTER DELETE ON work_removals BEGIN
 INSERT INTO resource_catalog_state(creator_id,generation)
 SELECT creator_id,1 FROM archive_catalog_works WHERE id=OLD.work_id
 ON CONFLICT(creator_id) DO UPDATE SET generation=generation+1,last_error=NULL,failed_generation=NULL,retry_after=NULL;
END;

DROP TRIGGER IF EXISTS work_removal_dirty_update;
CREATE TRIGGER work_removal_dirty_update AFTER UPDATE ON work_removals BEGIN
 INSERT INTO resource_catalog_state(creator_id,generation)
 SELECT creator_id,1 FROM (
  SELECT creator_id FROM archive_catalog_works WHERE id=OLD.work_id
  UNION
  SELECT creator_id FROM archive_catalog_works WHERE id=NEW.work_id
 ) WHERE creator_id IS NOT NULL
 ON CONFLICT(creator_id) DO UPDATE SET generation=generation+1,last_error=NULL,failed_generation=NULL,retry_after=NULL;
END;

DROP TRIGGER IF EXISTS work_removal_prevent_local_reattach;
CREATE TRIGGER work_removal_prevent_local_reattach BEFORE UPDATE OF work_id ON archive_catalog_local_works
WHEN NEW.work_id IS NOT OLD.work_id AND EXISTS(SELECT 1 FROM work_removals WHERE work_id=NEW.work_id)
BEGIN SELECT RAISE(ABORT,'Removed Work cannot acquire local copies'); END;

DROP TRIGGER IF EXISTS work_removal_preserve_deleted_update;
CREATE TRIGGER work_removal_preserve_deleted_update BEFORE UPDATE ON work_removals
WHEN OLD.state='deleted' AND (NEW.state IS NOT 'deleted' OR NEW.work_id IS NOT OLD.work_id)
BEGIN SELECT RAISE(ABORT,'Deleted Work removal record is immutable'); END;

DROP TRIGGER IF EXISTS work_removal_preserve_deleted_delete;
CREATE TRIGGER work_removal_preserve_deleted_delete BEFORE DELETE ON work_removals
WHEN OLD.state='deleted'
BEGIN SELECT RAISE(ABORT,'Deleted Work removal record is immutable'); END;

-- migrate:down

DROP TRIGGER IF EXISTS work_removal_preserve_deleted_delete;
DROP TRIGGER IF EXISTS work_removal_preserve_deleted_update;
DROP TRIGGER IF EXISTS work_removal_prevent_local_reattach;
DROP TRIGGER IF EXISTS work_removal_dirty_update;
DROP TRIGGER IF EXISTS work_removal_dirty_delete;
DROP TRIGGER IF EXISTS work_removal_dirty_insert;

CREATE TRIGGER IF NOT EXISTS work_removal_dirty_insert AFTER INSERT ON work_removals BEGIN
 INSERT INTO resource_catalog_state(creator_id,generation)
 SELECT creator_id,1 FROM archive_catalog_works WHERE id=NEW.work_id
 ON CONFLICT(creator_id) DO UPDATE SET generation=generation+1;
END;
CREATE TRIGGER IF NOT EXISTS work_removal_dirty_delete AFTER DELETE ON work_removals BEGIN
 INSERT INTO resource_catalog_state(creator_id,generation)
 SELECT creator_id,1 FROM archive_catalog_works WHERE id=OLD.work_id
 ON CONFLICT(creator_id) DO UPDATE SET generation=generation+1;
END;
