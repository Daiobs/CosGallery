-- migrate:up
-- Hot-path indexes discovered during Post-Wave 6 RSI (R28-05 & R28-06)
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

-- Materialized read projection for R28-05A source-reuse pagination (avoids scanning multi-MB metadata_json blobs)
CREATE TABLE IF NOT EXISTS archive_catalog_source_reuse_entries (
  collection_id INTEGER NOT NULL,
  entry_index INTEGER NOT NULL,
  creator_id INTEGER NOT NULL,
  entry_json TEXT NOT NULL,
  PRIMARY KEY (collection_id, entry_index)
);
CREATE INDEX IF NOT EXISTS idx_source_reuse_entries_order
  ON archive_catalog_source_reuse_entries(collection_id DESC, entry_index ASC);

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

-- One-time backfill for existing collections
INSERT OR REPLACE INTO archive_catalog_source_reuse_entries(collection_id, entry_index, creator_id, entry_json)
SELECT c.id, CAST(je.key AS INTEGER), c.creator_id, je.value
FROM archive_catalog_collections AS c
JOIN json_each(
  CASE
    WHEN c.metadata_json IS NOT NULL
      AND instr(c.metadata_json, '"localSourceReuse"') > 0
      AND json_valid(c.metadata_json)
      AND json_type(c.metadata_json, '$.localSourceReuse') = 'array'
    THEN json_extract(c.metadata_json, '$.localSourceReuse')
    ELSE '[]'
  END
) AS je
WHERE c.metadata_json IS NOT NULL
  AND instr(c.metadata_json, '"localSourceReuse"') > 0
  AND je.type = 'object'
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

-- migrate:down
DROP TRIGGER IF EXISTS trg_source_reuse_entries_ad;
DROP TRIGGER IF EXISTS trg_source_reuse_entries_au;
DROP TRIGGER IF EXISTS trg_source_reuse_entries_ai;
DROP INDEX IF EXISTS idx_source_reuse_entries_order;
DROP TABLE IF EXISTS archive_catalog_source_reuse_entries;
DROP INDEX IF EXISTS idx_archive_fulfillments_decision_id;
DROP INDEX IF EXISTS idx_archive_fulfillments_work_id;
DROP INDEX IF EXISTS idx_archive_local_works_absolute_path;
DROP INDEX IF EXISTS idx_archive_local_admission_items_work_state;
DROP INDEX IF EXISTS idx_archive_local_admission_items_local_work_state;
DROP INDEX IF EXISTS idx_archive_decisions_work_kind_state;
DROP INDEX IF EXISTS idx_archive_decisions_source_work_kind_state;
