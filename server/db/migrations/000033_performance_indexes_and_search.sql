-- migrate:up
-- Prune strict-prefix and unused legacy image indexes to cut B-tree bloat,
-- write amplification during scans, and startup integrity_check time.
DROP INDEX IF EXISTS idx_images_folder_id;
DROP INDEX IF EXISTS idx_images_is_deleted;
DROP INDEX IF EXISTS idx_images_visibility_flags;
DROP INDEX IF EXISTS idx_images_taken_at_source;
DROP INDEX IF EXISTS idx_images_folder_sort;
DROP INDEX IF EXISTS idx_images_folder_media_sort;
DROP INDEX IF EXISTS idx_images_media_type;
DROP INDEX IF EXISTS idx_images_sort_timestamp;
DROP INDEX IF EXISTS idx_images_taken_at;

-- Replace sparse full-table image indexes with partial equivalents.
DROP INDEX IF EXISTS idx_images_trashed_listing;
CREATE INDEX IF NOT EXISTS idx_images_trashed_listing
  ON images(is_trashed, is_deleted, trashed_at DESC, id DESC)
  WHERE is_trashed = 1;

DROP INDEX IF EXISTS idx_images_deleted_at;
CREATE INDEX IF NOT EXISTS idx_images_deleted_at
  ON images(deleted_at, id)
  WHERE deleted_at IS NOT NULL;

DROP INDEX IF EXISTS idx_images_place_id;
CREATE INDEX IF NOT EXISTS idx_images_place_id
  ON images(place_id)
  WHERE place_id IS NOT NULL;

-- Hot-path covering / partial / expression indexes.
CREATE INDEX IF NOT EXISTS idx_images_folder_explicit_cover
  ON images(folder_id, id)
  WHERE is_deleted = 0
    AND is_trashed = 0
    AND LOWER(filename) IN ('cover.jpg', 'cover.jpeg', 'cover.png', 'cover.webp', 'cover.avif', 'cover.gif');

CREATE INDEX IF NOT EXISTS idx_images_filename_lc_visible
  ON images(LOWER(filename), id)
  WHERE is_deleted = 0 AND is_trashed = 0;

CREATE INDEX IF NOT EXISTS idx_posts_visible_effective_time
  ON posts(is_deleted, is_trashed, COALESCE(taken_at, sort_timestamp) DESC, sort_timestamp DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_work_removal_paths_relative_path
  ON work_removal_paths(relative_path);

CREATE INDEX IF NOT EXISTS idx_media_trash_entries_active_post
  ON media_trash_entries(active, post_id, image_id);

CREATE INDEX IF NOT EXISTS idx_media_trash_entries_active_image
  ON media_trash_entries(active, image_id);

CREATE INDEX IF NOT EXISTS idx_resource_catalog_rows_creator_sort
  ON resource_catalog_rows(creator_id, (no_number IS NULL), sort_timestamp DESC, work_id);

CREATE INDEX IF NOT EXISTS idx_resource_catalog_rows_global_sort
  ON resource_catalog_rows((no_number IS NULL), sort_timestamp DESC, work_id);

-- Dictionary-backed FTS5 trigram filename index and normalized EXIF lookup tables.
CREATE TABLE IF NOT EXISTS search_filename_dict (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename_lc TEXT NOT NULL UNIQUE
);

CREATE VIRTUAL TABLE IF NOT EXISTS search_filename_fts USING fts5(
  filename_lc,
  content='search_filename_dict',
  content_rowid='id',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS trg_search_filename_dict_ai
AFTER INSERT ON search_filename_dict
BEGIN
  INSERT INTO search_filename_fts(rowid, filename_lc) VALUES (NEW.id, NEW.filename_lc);
END;

CREATE TRIGGER IF NOT EXISTS trg_search_filename_dict_ad
AFTER DELETE ON search_filename_dict
BEGIN
  INSERT INTO search_filename_fts(search_filename_fts, rowid, filename_lc) VALUES ('delete', OLD.id, OLD.filename_lc);
END;

CREATE TABLE IF NOT EXISTS search_exif_dict (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  camera_make TEXT NOT NULL DEFAULT '',
  camera_model TEXT NOT NULL DEFAULT '',
  lens_model TEXT NOT NULL DEFAULT '',
  UNIQUE(camera_make, camera_model, lens_model)
);

CREATE TABLE IF NOT EXISTS image_search_exif (
  image_id INTEGER PRIMARY KEY REFERENCES images(id) ON DELETE CASCADE,
  exif_dict_id INTEGER NOT NULL REFERENCES search_exif_dict(id)
);

CREATE INDEX IF NOT EXISTS idx_image_search_exif_dict
  ON image_search_exif(exif_dict_id, image_id);

-- Backfill dictionaries from existing images.
INSERT OR IGNORE INTO search_filename_dict(filename_lc)
SELECT DISTINCT LOWER(filename) FROM images;

INSERT OR IGNORE INTO search_exif_dict(camera_make, camera_model, lens_model)
SELECT DISTINCT
  LOWER(COALESCE(json_extract(exif_json, '$.cameraMake'), '')),
  LOWER(COALESCE(json_extract(exif_json, '$.cameraModel'), '')),
  LOWER(COALESCE(json_extract(exif_json, '$.lensModel'), ''))
FROM images
WHERE exif_json IS NOT NULL
  AND exif_json != ''
  AND exif_json != '{}'
  AND json_valid(exif_json)
  AND (
    COALESCE(json_extract(exif_json, '$.cameraMake'), '') != ''
    OR COALESCE(json_extract(exif_json, '$.cameraModel'), '') != ''
    OR COALESCE(json_extract(exif_json, '$.lensModel'), '') != ''
  );

INSERT OR REPLACE INTO image_search_exif(image_id, exif_dict_id)
SELECT i.id, d.id
FROM images i
JOIN search_exif_dict d
  ON d.camera_make = LOWER(COALESCE(json_extract(i.exif_json, '$.cameraMake'), ''))
 AND d.camera_model = LOWER(COALESCE(json_extract(i.exif_json, '$.cameraModel'), ''))
 AND d.lens_model = LOWER(COALESCE(json_extract(i.exif_json, '$.lensModel'), ''))
WHERE i.exif_json IS NOT NULL
  AND i.exif_json != ''
  AND i.exif_json != '{}'
  AND json_valid(i.exif_json)
  AND (d.camera_make != '' OR d.camera_model != '' OR d.lens_model != '');

-- Keep search dictionaries synchronized on every image mutation.
CREATE TRIGGER IF NOT EXISTS trg_images_search_insert
AFTER INSERT ON images
BEGIN
  INSERT OR IGNORE INTO search_filename_dict(filename_lc) VALUES (LOWER(NEW.filename));
  INSERT OR IGNORE INTO search_exif_dict(camera_make, camera_model, lens_model)
  SELECT
    LOWER(COALESCE(json_extract(NEW.exif_json, '$.cameraMake'), '')),
    LOWER(COALESCE(json_extract(NEW.exif_json, '$.cameraModel'), '')),
    LOWER(COALESCE(json_extract(NEW.exif_json, '$.lensModel'), ''))
  WHERE NEW.exif_json IS NOT NULL
    AND NEW.exif_json != ''
    AND NEW.exif_json != '{}'
    AND json_valid(NEW.exif_json)
    AND (
      COALESCE(json_extract(NEW.exif_json, '$.cameraMake'), '') != ''
      OR COALESCE(json_extract(NEW.exif_json, '$.cameraModel'), '') != ''
      OR COALESCE(json_extract(NEW.exif_json, '$.lensModel'), '') != ''
    );
  INSERT OR REPLACE INTO image_search_exif(image_id, exif_dict_id)
  SELECT NEW.id, d.id
  FROM search_exif_dict d
  WHERE NEW.exif_json IS NOT NULL
    AND NEW.exif_json != ''
    AND NEW.exif_json != '{}'
    AND json_valid(NEW.exif_json)
    AND d.camera_make = LOWER(COALESCE(json_extract(NEW.exif_json, '$.cameraMake'), ''))
    AND d.camera_model = LOWER(COALESCE(json_extract(NEW.exif_json, '$.cameraModel'), ''))
    AND d.lens_model = LOWER(COALESCE(json_extract(NEW.exif_json, '$.lensModel'), ''))
    AND (d.camera_make != '' OR d.camera_model != '' OR d.lens_model != '');
END;

CREATE TRIGGER IF NOT EXISTS trg_images_search_update_filename
AFTER UPDATE OF filename ON images
WHEN LOWER(OLD.filename) IS NOT LOWER(NEW.filename)
BEGIN
  INSERT OR IGNORE INTO search_filename_dict(filename_lc) VALUES (LOWER(NEW.filename));
END;

CREATE TRIGGER IF NOT EXISTS trg_images_search_update_exif
AFTER UPDATE OF exif_json ON images
WHEN OLD.exif_json IS NOT NEW.exif_json
BEGIN
  DELETE FROM image_search_exif WHERE image_id = NEW.id;
  INSERT OR IGNORE INTO search_exif_dict(camera_make, camera_model, lens_model)
  SELECT
    LOWER(COALESCE(json_extract(NEW.exif_json, '$.cameraMake'), '')),
    LOWER(COALESCE(json_extract(NEW.exif_json, '$.cameraModel'), '')),
    LOWER(COALESCE(json_extract(NEW.exif_json, '$.lensModel'), ''))
  WHERE NEW.exif_json IS NOT NULL
    AND NEW.exif_json != ''
    AND NEW.exif_json != '{}'
    AND json_valid(NEW.exif_json)
    AND (
      COALESCE(json_extract(NEW.exif_json, '$.cameraMake'), '') != ''
      OR COALESCE(json_extract(NEW.exif_json, '$.cameraModel'), '') != ''
      OR COALESCE(json_extract(NEW.exif_json, '$.lensModel'), '') != ''
    );
  INSERT OR REPLACE INTO image_search_exif(image_id, exif_dict_id)
  SELECT NEW.id, d.id
  FROM search_exif_dict d
  WHERE NEW.exif_json IS NOT NULL
    AND NEW.exif_json != ''
    AND NEW.exif_json != '{}'
    AND json_valid(NEW.exif_json)
    AND d.camera_make = LOWER(COALESCE(json_extract(NEW.exif_json, '$.cameraMake'), ''))
    AND d.camera_model = LOWER(COALESCE(json_extract(NEW.exif_json, '$.cameraModel'), ''))
    AND d.lens_model = LOWER(COALESCE(json_extract(NEW.exif_json, '$.lensModel'), ''))
    AND (d.camera_make != '' OR d.camera_model != '' OR d.lens_model != '');
END;

CREATE TRIGGER IF NOT EXISTS trg_images_search_delete
AFTER DELETE ON images
BEGIN
  DELETE FROM image_search_exif WHERE image_id = OLD.id;
END;

-- migrate:down
DROP TRIGGER IF EXISTS trg_images_search_delete;
DROP TRIGGER IF EXISTS trg_images_search_update_exif;
DROP TRIGGER IF EXISTS trg_images_search_update_filename;
DROP TRIGGER IF EXISTS trg_images_search_insert;
DROP INDEX IF EXISTS idx_image_search_exif_dict;
DROP TABLE IF EXISTS image_search_exif;
DROP TABLE IF EXISTS search_exif_dict;
DROP TRIGGER IF EXISTS trg_search_filename_dict_ad;
DROP TRIGGER IF EXISTS trg_search_filename_dict_ai;
DROP TABLE IF EXISTS search_filename_fts;
DROP TABLE IF EXISTS search_filename_dict;

DROP INDEX IF EXISTS idx_resource_catalog_rows_global_sort;
DROP INDEX IF EXISTS idx_resource_catalog_rows_creator_sort;
DROP INDEX IF EXISTS idx_media_trash_entries_active_image;
DROP INDEX IF EXISTS idx_media_trash_entries_active_post;
DROP INDEX IF EXISTS idx_work_removal_paths_relative_path;
DROP INDEX IF EXISTS idx_posts_visible_effective_time;
DROP INDEX IF EXISTS idx_images_filename_lc_visible;
DROP INDEX IF EXISTS idx_images_folder_explicit_cover;

DROP INDEX IF EXISTS idx_images_place_id;
CREATE INDEX IF NOT EXISTS idx_images_place_id ON images(place_id);
DROP INDEX IF EXISTS idx_images_deleted_at;
CREATE INDEX IF NOT EXISTS idx_images_deleted_at ON images(deleted_at);
DROP INDEX IF EXISTS idx_images_trashed_listing;
CREATE INDEX IF NOT EXISTS idx_images_trashed_listing ON images(is_trashed, is_deleted, trashed_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_images_folder_id ON images(folder_id);
CREATE INDEX IF NOT EXISTS idx_images_is_deleted ON images(is_deleted);
CREATE INDEX IF NOT EXISTS idx_images_visibility_flags ON images(is_deleted, is_trashed);
CREATE INDEX IF NOT EXISTS idx_images_taken_at_source ON images(is_deleted, taken_at_source);
CREATE INDEX IF NOT EXISTS idx_images_folder_sort ON images(folder_id, is_deleted, sort_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_images_folder_media_sort ON images(folder_id, media_type, is_deleted, sort_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_images_media_type ON images(media_type, is_deleted, sort_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_images_sort_timestamp ON images(sort_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_images_taken_at ON images(taken_at DESC);
