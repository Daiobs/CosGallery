-- migrate:up
-- Phase 1 (Stage A + Stage D):
-- 1. Decouple historical retainedOriginalCount from local_ingest_jobs onto archive_catalog_local_works.retained_original_count
--    (survives future Stage B removal of local_ingest_jobs; zero synthetic rows written to archive_catalog_work_decisions).
-- 2. Fail-closed explicit promotion of unambiguous active legacy auto local works (post_id IS NULL, identity_policy = 'auto')
--    to explicit post_id + identity_policy = 'manual', with primary_local_work_id & title_policy = 'manual' on their Work,
--    strictly without writing archive_catalog_work_decisions (preserving legacyLocalCoverageSql).
-- 3. Converge historical needs_review/failed admission batches (and parent partial collections) whose selected items are
--    100% completed, then reclaim redundant JSON payloads while keeping archive_local_admission_plans.payload_json immutable.
-- 4. Apply bounded retention pruning to historical scan_runs while protecting running, latest-completed, per-volume latest,
--    and recent issue records.

ALTER TABLE archive_catalog_local_works
  ADD COLUMN retained_original_count INTEGER NULL
  CHECK (retained_original_count IS NULL OR retained_original_count >= 0);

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

CREATE INDEX IF NOT EXISTS idx_posts_visible_folded_source_path
  ON posts(lower(trim(replace(source_path, char(92), '/'), '/')))
  WHERE is_deleted = 0 AND deleted_at IS NULL AND is_trashed = 0;

-- Step 1 (Target 2): Backfill deterministic retained_original_count from ingested local_ingest_jobs.
CREATE TEMP TABLE _phase1_retained_originals AS
SELECT
  l.id AS local_work_id,
  MIN(CAST(json_extract(j.summary_json, '$.retainedOriginalCount') AS INTEGER)) AS min_count,
  MAX(CAST(json_extract(j.summary_json, '$.retainedOriginalCount') AS INTEGER)) AS max_count
FROM archive_catalog_works w
JOIN archive_catalog_local_works l ON l.work_id = w.id
JOIN archive_catalog_local_creator_folders f ON f.id = l.local_creator_folder_id
JOIN archive_catalog_source_works s ON s.work_id = w.id
JOIN local_ingest_jobs j ON j.source_work_id = s.id AND j.creator_id = w.creator_id
WHERE j.status = 'ingested'
  AND j.target_path IS NOT NULL
  AND (
    lower(rtrim(replace(j.target_path, char(92), '/'), '/')) = lower(rtrim(replace(l.absolute_path, char(92), '/'), '/'))
    OR (
      trim(replace(f.relative_path, char(92), '/'), '/') <> ''
      AND trim(replace(l.relative_path, char(92), '/'), '/') <> ''
      AND length(rtrim(replace(j.target_path, char(92), '/'), '/')) >= length('/' || trim(replace(f.relative_path, char(92), '/'), '/') || '/' || trim(replace(l.relative_path, char(92), '/'), '/'))
      AND lower(substr(
        rtrim(replace(j.target_path, char(92), '/'), '/'),
        length(rtrim(replace(j.target_path, char(92), '/'), '/')) - length('/' || trim(replace(f.relative_path, char(92), '/'), '/') || '/' || trim(replace(l.relative_path, char(92), '/'), '/')) + 1
      )) = lower('/' || trim(replace(f.relative_path, char(92), '/'), '/') || '/' || trim(replace(l.relative_path, char(92), '/'), '/'))
    )
  )
  AND json_valid(j.summary_json)
  AND json_type(j.summary_json, '$.retainedOriginalCount') = 'integer'
  AND CAST(json_extract(j.summary_json, '$.retainedOriginalCount') AS INTEGER) >= 0
GROUP BY l.id
HAVING min_count = max_count;

UPDATE archive_catalog_local_works
SET retained_original_count = (
  SELECT r.min_count FROM temp._phase1_retained_originals r WHERE r.local_work_id = archive_catalog_local_works.id
)
WHERE retained_original_count IS NULL
  AND id IN (SELECT local_work_id FROM temp._phase1_retained_originals);

DROP TABLE temp._phase1_retained_originals;

-- Step 2 (Target 1): Fail-closed promotion of active legacy auto local works (post_id IS NULL, identity_policy = 'auto').
-- Inactive (is_active = 0), ambiguous, multi-active-copy, removed-work, occupied-post, or media-less rows are strictly skipped.
CREATE TEMP TABLE _phase1_active_visible_posts AS
SELECT
  p.id AS post_id,
  p.folder_id,
  pf.volume_id,
  pf.role AS folder_role,
  trim(replace(p.source_path, char(92), '/'), '/') AS norm_path,
  lower(trim(replace(p.source_path, char(92), '/'), '/')) AS fold_path
FROM posts p
JOIN folders pf ON pf.id = p.folder_id
WHERE p.is_deleted = 0
  AND p.deleted_at IS NULL
  AND p.is_trashed = 0;

CREATE INDEX temp._idx_phase1_posts_vol_fold ON _phase1_active_visible_posts(volume_id, fold_path);
CREATE INDEX temp._idx_phase1_posts_folder_norm ON _phase1_active_visible_posts(folder_id, volume_id, norm_path);

CREATE TEMP TABLE _phase1_stage_a_candidates AS
WITH eligible_locals AS (
  SELECT
    l.id AS local_work_id,
    l.work_id,
    l.local_creator_folder_id,
    f.gallery_folder_id,
    f.volume_id,
    CASE
      WHEN trim(replace(f.relative_path, char(92), '/'), '/') = '' THEN trim(replace(l.relative_path, char(92), '/'), '/')
      WHEN trim(replace(l.relative_path, char(92), '/'), '/') = '' THEN trim(replace(f.relative_path, char(92), '/'), '/')
      WHEN length(trim(replace(l.relative_path, char(92), '/'), '/')) > length(trim(replace(f.relative_path, char(92), '/'), '/'))
           AND lower(substr(
             trim(replace(l.relative_path, char(92), '/'), '/'),
             1,
             length(trim(replace(f.relative_path, char(92), '/'), '/')) + 1
           )) = lower(trim(replace(f.relative_path, char(92), '/'), '/') || '/')
        THEN trim(replace(l.relative_path, char(92), '/'), '/')
      ELSE trim(replace(f.relative_path, char(92), '/'), '/') || '/' || trim(replace(l.relative_path, char(92), '/'), '/')
    END AS expected_path
  FROM archive_catalog_local_works l
  JOIN archive_catalog_local_creator_folders f ON f.id = l.local_creator_folder_id
  JOIN folders gf ON gf.id = f.gallery_folder_id
  JOIN archive_catalog_works w ON w.id = l.work_id
  WHERE l.is_active = 1
    AND l.match_status = 'matched'
    AND l.post_id IS NULL
    AND l.identity_policy = 'auto'
    AND l.work_id IS NOT NULL
    AND f.is_active = 1
    AND f.match_status = 'matched'
    AND f.creator_id IS NOT NULL
    AND f.gallery_folder_id IS NOT NULL
    AND trim(replace(f.relative_path, char(92), '/'), '/') <> ''
    AND trim(replace(l.relative_path, char(92), '/'), '/') <> ''
    AND gf.role = 'normal'
    AND gf.volume_id = f.volume_id
    AND w.creator_id = f.creator_id
    AND (w.primary_local_work_id IS NULL OR w.primary_local_work_id = l.id)
    AND NOT EXISTS (SELECT 1 FROM work_removals wr WHERE wr.work_id = w.id)
    AND (SELECT COUNT(*) FROM archive_catalog_local_works sib WHERE sib.work_id = w.id AND sib.is_active = 1) = 1
    AND NOT EXISTS (
      SELECT 1 FROM archive_catalog_local_creator_folders other_cf
      WHERE other_cf.is_active = 1
        AND other_cf.match_status = 'matched'
        AND other_cf.gallery_folder_id = f.gallery_folder_id
        AND other_cf.creator_id IS NOT NULL
        AND other_cf.creator_id <> f.creator_id
    )
)
SELECT
  el.local_work_id,
  el.work_id,
  ap.post_id
FROM eligible_locals el
JOIN temp._phase1_active_visible_posts ap
  ON ap.folder_id = el.gallery_folder_id
 AND ap.volume_id = el.volume_id
 AND ap.folder_role = 'normal'
 AND ap.norm_path = el.expected_path
WHERE el.expected_path <> ''
  AND (
    SELECT COUNT(*) FROM temp._phase1_active_visible_posts ap2
    WHERE ap2.volume_id = el.volume_id AND ap2.fold_path = lower(el.expected_path)
  ) = 1
  AND NOT EXISTS (SELECT 1 FROM archive_catalog_local_works occ WHERE occ.post_id = ap.post_id)
  AND NOT EXISTS (
    SELECT 1
    FROM archive_catalog_local_works sib_path
    JOIN archive_catalog_local_creator_folders sib_f ON sib_f.id = sib_path.local_creator_folder_id
    WHERE sib_path.local_creator_folder_id = el.local_creator_folder_id
      AND sib_path.is_active = 1
      AND sib_path.id <> el.local_work_id
      AND lower(
        CASE
          WHEN trim(replace(sib_f.relative_path, char(92), '/'), '/') = '' THEN trim(replace(sib_path.relative_path, char(92), '/'), '/')
          WHEN trim(replace(sib_path.relative_path, char(92), '/'), '/') = '' THEN trim(replace(sib_f.relative_path, char(92), '/'), '/')
          WHEN length(trim(replace(sib_path.relative_path, char(92), '/'), '/')) > length(trim(replace(sib_f.relative_path, char(92), '/'), '/'))
               AND lower(substr(
                 trim(replace(sib_path.relative_path, char(92), '/'), '/'),
                 1,
                 length(trim(replace(sib_f.relative_path, char(92), '/'), '/')) + 1
               )) = lower(trim(replace(sib_f.relative_path, char(92), '/'), '/') || '/')
            THEN trim(replace(sib_path.relative_path, char(92), '/'), '/')
          ELSE trim(replace(sib_f.relative_path, char(92), '/'), '/') || '/' || trim(replace(sib_path.relative_path, char(92), '/'), '/')
        END
      ) = lower(el.expected_path)
  )
  AND EXISTS (
    SELECT 1 FROM post_items pi
    CROSS JOIN images img ON img.id = pi.image_id
    JOIN folders mf ON mf.id = img.folder_id
    WHERE pi.post_id = ap.post_id
      AND mf.volume_id = el.volume_id
      AND img.is_deleted = 0
      AND img.deleted_at IS NULL
      AND img.is_trashed = 0
      AND img.media_type IN ('image', 'video')
      AND instr('/' || replace(img.relative_path, char(92), '/'), '/_未支持格式原件/') = 0
      AND instr('/' || replace(img.relative_path, char(92), '/'), '/.local-admission-attachments/') = 0
      AND NOT EXISTS (
        SELECT 1 FROM media_trash_entries mte
        WHERE mte.image_id = img.id AND mte.active = 1
      )
  )
  AND NOT EXISTS (
    SELECT 1 FROM post_items pi
    JOIN images img ON img.id = pi.image_id
    WHERE pi.post_id = ap.post_id
      AND pi.position = 1
      AND img.folder_id = ap.folder_id
      AND lower(img.filename) IN ('cover.jpg', 'cover.jpeg', 'cover.png', 'cover.webp', 'cover.avif', 'cover.gif')
  );

CREATE TEMP TABLE _phase1_stage_a_promotions AS
SELECT local_work_id, work_id, post_id
FROM (
  SELECT
    local_work_id,
    work_id,
    post_id,
    COUNT(*) OVER (PARTITION BY local_work_id) AS by_local,
    COUNT(*) OVER (PARTITION BY work_id) AS by_work,
    COUNT(*) OVER (PARTITION BY post_id) AS by_post
  FROM temp._phase1_stage_a_candidates
)
WHERE by_local = 1 AND by_work = 1 AND by_post = 1;

CREATE UNIQUE INDEX temp._idx_phase1_promo_local ON _phase1_stage_a_promotions(local_work_id);
CREATE UNIQUE INDEX temp._idx_phase1_promo_work ON _phase1_stage_a_promotions(work_id);

UPDATE archive_catalog_local_works
SET post_id = (SELECT p.post_id FROM temp._phase1_stage_a_promotions p WHERE p.local_work_id = archive_catalog_local_works.id),
    identity_policy = 'manual',
    updated_at = CURRENT_TIMESTAMP
WHERE id IN (SELECT local_work_id FROM temp._phase1_stage_a_promotions);

UPDATE archive_catalog_works
SET primary_local_work_id = COALESCE(
      primary_local_work_id,
      (SELECT p.local_work_id FROM temp._phase1_stage_a_promotions p WHERE p.work_id = archive_catalog_works.id)
    ),
    title_policy = 'manual',
    updated_at = CURRENT_TIMESTAMP
WHERE id IN (SELECT work_id FROM temp._phase1_stage_a_promotions);

DROP TABLE temp._phase1_stage_a_promotions;
DROP TABLE temp._phase1_stage_a_candidates;
DROP TABLE temp._phase1_active_visible_posts;

-- Step 3 (Target 3): Converge historical needs_review/failed batches whose selected items are 100% completed,
-- and their parent partial collections when all children are completed.
-- Never touches draft batches or batches with any non-completed (e.g. planned) items.
UPDATE local_admission_web_batches
SET state = 'completed',
    error = NULL,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE state IN ('needs_review', 'failed')
  AND owner_pid IS NULL
  AND owner_token IS NULL
  AND confirmed_json IS NOT NULL
  AND COALESCE((
    SELECT SUM(CASE WHEN x.action NOT IN ('skip', 'defer') THEN 1 ELSE 0 END)
    FROM local_admission_web_items x
    WHERE x.batch_id = local_admission_web_batches.id
  ), 0) > 0
  AND (
    SELECT COUNT(*)
    FROM archive_local_admission_items a
    WHERE a.plan_id = local_admission_web_batches.id
      AND a.state = 'completed'
  ) = COALESCE((
    SELECT SUM(CASE WHEN x.action NOT IN ('skip', 'defer') THEN 1 ELSE 0 END)
    FROM local_admission_web_items x
    WHERE x.batch_id = local_admission_web_batches.id
  ), 0)
  AND NOT EXISTS (
    SELECT 1
    FROM archive_local_admission_items a
    WHERE a.plan_id = local_admission_web_batches.id
      AND a.state <> 'completed'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM local_admission_web_items x
    WHERE x.batch_id = local_admission_web_batches.id
      AND x.action NOT IN ('skip', 'defer')
      AND NOT EXISTS (
        SELECT 1
        FROM archive_local_admission_items a
        WHERE a.plan_id = local_admission_web_batches.id
          AND a.item_key = x.item_key
          AND a.state = 'completed'
      )
  );

UPDATE local_admission_web_collections
SET state = 'completed',
    error = NULL,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE state = 'partial'
  AND confirmed_json IS NOT NULL
  AND owner_pid IS NULL
  AND owner_token IS NULL
  AND EXISTS (
    SELECT 1 FROM local_admission_web_collection_batches cb
    WHERE cb.collection_id = local_admission_web_collections.id
  )
  AND NOT EXISTS (
    SELECT 1
    FROM local_admission_web_collection_batches cb
    JOIN local_admission_web_batches b ON b.id = cb.batch_id
    WHERE cb.collection_id = local_admission_web_collections.id
      AND b.state <> 'completed'
  );

-- Step 4 (Target 3): Losslessly reclaim three redundant JSON columns while preserving
-- archive_local_admission_plans.payload_json & content_hash 100% immutable.
UPDATE archive_local_admission_items
SET manifest_json = '[]'
WHERE state = 'completed'
  AND manifest_json <> '[]'
  AND EXISTS (
    SELECT 1 FROM archive_local_admission_plans p
    WHERE p.plan_id = archive_local_admission_items.plan_id
      AND json_valid(p.payload_json)
  );

UPDATE local_admission_web_items
SET preview_json = NULL
WHERE preview_json IS NOT NULL
  AND batch_id IN (
    SELECT id FROM local_admission_web_batches WHERE state <> 'draft'
  );

UPDATE local_admission_web_batches
SET confirmed_json = '{"planRef":true}'
WHERE state = 'completed'
  AND confirmed_json IS NOT NULL
  AND confirmed_json <> '{"planRef":true}'
  AND EXISTS (
    SELECT 1 FROM archive_local_admission_plans p
    WHERE p.plan_id = local_admission_web_batches.id
      AND json_valid(p.payload_json)
      AND json_type(p.payload_json, '$.items') = 'array'
  );

-- Step 5 (Target 4): Bounded historical pruning of scan_runs (keep running, latest 200,
-- latest finished, latest completed per volume_id, and latest 10 issue runs) + orphan ack cleanup.
DELETE FROM scan_runs
WHERE finished_at IS NOT NULL
  AND status <> 'running'
  AND id NOT IN (
    SELECT id FROM (SELECT id FROM scan_runs ORDER BY id DESC LIMIT 200)
    UNION
    SELECT id FROM (SELECT id FROM scan_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1)
    UNION
    SELECT MAX(id) FROM scan_runs
      WHERE finished_at IS NOT NULL AND status IN ('completed', 'completed_with_errors')
      GROUP BY COALESCE(volume_id, -1)
      HAVING MAX(id) IS NOT NULL
    UNION
    SELECT id FROM (
      SELECT id FROM scan_runs
      WHERE finished_at IS NOT NULL
        AND (
          status IN ('failed', 'completed_with_errors', 'skipped_unavailable')
          OR (status = 'completed' AND COALESCE(warning_count, 0) > 0)
        )
      ORDER BY id DESC
      LIMIT 10
    )
  );

DELETE FROM app_settings
WHERE substr(key, 1, length('scanner.acknowledged_scan.')) = 'scanner.acknowledged_scan.'
  AND NOT EXISTS (
    SELECT 1 FROM scan_runs
    WHERE 'scanner.acknowledged_scan.' || scan_runs.id = app_settings.key
  );

-- migrate:down
-- Schema rollback removes the added expression index, trigger, and retained_original_count column cleanly.
-- Reversing one-time data hygiene (promoted identities, compacted redundant JSON, pruned scan_runs)
-- requires restoring the automatic pre-migration application recovery point.
DROP INDEX IF EXISTS idx_posts_visible_folded_source_path;
DROP TRIGGER IF EXISTS rc_dirty_archive_catalog_local_works_retained_update;
ALTER TABLE archive_catalog_local_works DROP COLUMN retained_original_count;
