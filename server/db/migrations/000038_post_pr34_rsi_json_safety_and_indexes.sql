-- migrate:up
-- Post-PR34 Autonomous RSI:
-- 1) Harden archive_catalog_source_reuse_entries triggers & re-backfill against SQLite json_each()
--    string unboxing (Clue A): check je.type = 'object' and guard nested json_type/json_extract
--    inside CASE WHEN so primitive elements (e.g. ["foo"]) never throw SQLITE_ERROR: malformed JSON
--    and JSON-stringified objects (e.g. ["{\"status\":\"review\",...}"]) never falsely materialize.
-- 2) Add targeted partial/expression/covering indexes for admission & source-reuse hot paths (Clue F).

DROP TRIGGER IF EXISTS trg_source_reuse_entries_au;
DROP TRIGGER IF EXISTS trg_source_reuse_entries_ai;

CREATE TRIGGER trg_source_reuse_entries_ai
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

CREATE TRIGGER trg_source_reuse_entries_au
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

-- Re-backfill cleanly under the hardened predicate (removes any previously falsely materialized stringified objects).
DELETE FROM archive_catalog_source_reuse_entries;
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

-- Clue F: Covering & partial expression indexes for source-reuse counts and admission read/ownership paths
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

-- migrate:down
-- Keep the hardened trg_source_reuse_entries_ai / _au triggers in place on downgrade
-- because 000036 also defines the same hardened triggers and downgrading to legacy
-- unguarded json_type(je.value) triggers would crash on rows written while 000038 was live.
DROP INDEX IF EXISTS idx_admission_plans_lower_input_root;
DROP INDEX IF EXISTS idx_admission_plans_creator_id;
DROP INDEX IF EXISTS idx_admission_web_batches_prev_collection;
DROP INDEX IF EXISTS idx_admission_web_batches_lower_input_root;
DROP INDEX IF EXISTS idx_admission_web_batches_created_order;
DROP INDEX IF EXISTS idx_admission_web_collections_active_state;
DROP INDEX IF EXISTS idx_admission_web_batches_active_state;
DROP INDEX IF EXISTS idx_source_reuse_entries_order_creator;
