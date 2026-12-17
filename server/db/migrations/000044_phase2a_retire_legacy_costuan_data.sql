-- migrate:up
-- Phase 2A (Stage B, PR-2A, strategy 1-A):
-- Safely retire all legacy Costuan catalog rows, 7 pure-Costuan legacy table contents,
-- and legacy Costuan app_settings keys while keeping all table schemas/indexes/triggers
-- intact and preserving 100% of non-Costuan data (ecytt, hentaiclub, manual works,
-- explicit local copies, retained_original_count, admission plans, and audit decisions).

-- Capture the authoritative set of Costuan source_work IDs once so FK cleanup is deterministic
-- even if a legacy Costuan collection ever contained mismatched source tags.
CREATE TEMP TABLE _phase2a_costuan_source_works AS
SELECT id
FROM archive_catalog_source_works
WHERE source = 'costuan'
   OR collection_id IN (SELECT id FROM archive_catalog_collections WHERE source = 'costuan');

CREATE UNIQUE INDEX temp._idx_phase2a_costuan_source_works_id
  ON _phase2a_costuan_source_works(id);

-- Step 1: Remove fulfillment adjustments referencing Costuan local fulfillments (NO ACTION FK).
DELETE FROM media_fulfillment_adjustments
WHERE fulfillment_id IN (
  SELECT id
  FROM archive_catalog_local_fulfillments
  WHERE source_work_id IN (SELECT id FROM temp._phase2a_costuan_source_works)
);

-- Step 2: Remove Costuan local fulfillments (100% preserves ecytt fulfillments).
-- Also detach any residual task_id pointer on surviving fulfillments before clearing download tasks.
DELETE FROM archive_catalog_local_fulfillments
WHERE source_work_id IN (SELECT id FROM temp._phase2a_costuan_source_works);

UPDATE archive_catalog_local_fulfillments
SET task_id = NULL
WHERE task_id IS NOT NULL;

-- Step 3: Remove Costuan source bindings (100% preserves ecytt bindings).
DELETE FROM archive_catalog_source_bindings
WHERE collection_id IN (SELECT id FROM archive_catalog_collections WHERE source = 'costuan');

-- Step 4: Detach Costuan source_work_id from archive_catalog_work_decisions (NO ACTION FK).
-- Preserve all manual identity decisions (same_work, source_mapping, unique_name, etc.) active.
-- Mark retired Costuan accept_version decisions revoked so no dangling active acceptance remains
-- while retaining the full audit row and local_work_id history.
UPDATE archive_catalog_work_decisions
SET source_work_id = NULL,
    state = CASE
      WHEN kind = 'accept_version' AND state = 'active' THEN 'revoked'
      ELSE state
    END,
    revoked_at = CASE
      WHEN kind = 'accept_version' AND state = 'active' THEN COALESCE(revoked_at, CURRENT_TIMESTAMP)
      ELSE revoked_at
    END,
    revoked_reason = CASE
      WHEN kind = 'accept_version' AND state = 'active'
      THEN COALESCE(revoked_reason, 'Legacy Costuan source retired (Phase 2A / migration 000044)')
      ELSE revoked_reason
    END
WHERE source_work_id IN (SELECT id FROM temp._phase2a_costuan_source_works);

-- Step 5: Detach Costuan source_work_id from source_evidence_admission_links (NO ACTION FK).
UPDATE source_evidence_admission_links
SET source_work_id = NULL
WHERE source_work_id IN (SELECT id FROM temp._phase2a_costuan_source_works);

-- Step 6: Empty the 7 pure-Costuan legacy tables while preserving table shells (strategy 1-A).
-- archive_catalog_import_runs retains non-Costuan history (e.g. hentaiclub).
DELETE FROM local_ingest_file_observations;
DELETE FROM local_ingest_jobs;
DELETE FROM archive_catalog_download_tasks;
DELETE FROM archive_catalog_metadata_tasks;
DELETE FROM archive_catalog_deliveries;
DELETE FROM archive_catalog_source_reuse_entries;
DELETE FROM archive_catalog_import_runs
WHERE source = 'costuan';

-- Step 7: Delete Costuan rows from shared catalog tables (100% preserves ecytt & hentaiclub).
DELETE FROM archive_catalog_source_works
WHERE id IN (SELECT id FROM temp._phase2a_costuan_source_works);

DELETE FROM archive_catalog_collections
WHERE source = 'costuan';

DELETE FROM archive_catalog_creator_sources
WHERE source = 'costuan';

DROP TABLE temp._phase2a_costuan_source_works;

-- Step 8: Converge any non-terminal legacy Costuan Stage3 web review sessions so
-- library relocation, creator volume rebind, and diagnostics cannot deadlock on
-- retired stage3 rows. 100% preserves active/historical admission sessions and
-- already-terminal (completed/failed) stage3 history.
DELETE FROM app_settings
WHERE key IN (
  SELECT 'local-review-web.owner.v1:' || id
  FROM local_review_web_sessions
  WHERE substr(target_key, 1, length('stage3:')) = 'stage3:'
     OR (json_valid(target_json) AND json_extract(target_json, '$.kind') = 'stage3')
);

UPDATE local_review_web_sessions
SET status = 'failed',
    phase = 'retired',
    owner_pid = NULL,
    error = COALESCE(error, 'Legacy Costuan Stage3 review retired (Phase 2A / migration 000044)'),
    updated_at = CURRENT_TIMESTAMP
WHERE status NOT IN ('completed', 'failed')
  AND (
    substr(target_key, 1, length('stage3:')) = 'stage3:'
    OR (json_valid(target_json) AND json_extract(target_json, '$.kind') = 'stage3')
  );

-- Step 9: Clean retired Costuan app_settings keys using exact prefix comparisons (never LIKE).
-- Preserves local_ingest.settings, archive_bridge_token_*, companion_readonly_grants_v1,
-- local-admission.waiting-root.v1, upstream_unpack.*, scanner.*, auth.*, library.*,
-- derivatives.*, app.*, and managed_creators.*.
DELETE FROM app_settings
WHERE substr(key, 1, length('archive.download-task.staged-at.')) = 'archive.download-task.staged-at.'
   OR substr(key, 1, length('archive.metadata-task.context.')) = 'archive.metadata-task.context.'
   OR substr(key, 1, length('archive.metadata-check.request.')) = 'archive.metadata-check.request.'
   OR substr(key, 1, length('archive.costuan-directory-review.')) = 'archive.costuan-directory-review.'
   OR substr(key, 1, length('archive.costuan-range-review.v1.')) = 'archive.costuan-range-review.v1.'
   OR key = 'local_ingest.allowlist'
   OR key = 'archive_catalog.inbox_root';

-- migrate:down
-- Phase 2A (strategy 1-A) only retires legacy Costuan data and leaves all table schemas,
-- indexes, and triggers intact. Reversing one-time retired Costuan data or legacy app_settings
-- requires restoring the automatic pre-migration application recovery point.
SELECT 1;
