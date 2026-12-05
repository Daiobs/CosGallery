-- migrate:up
CREATE INDEX IF NOT EXISTS idx_archive_fulfillments_local_work
  ON archive_catalog_local_fulfillments(local_work_id);

-- migrate:down
DROP INDEX IF EXISTS idx_archive_fulfillments_local_work;
