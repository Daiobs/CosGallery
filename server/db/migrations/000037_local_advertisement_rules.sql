-- migrate:up
-- PR-B (B1): SQLite-managed exact file-level advertisement image rules.
-- Supports exact filename+size binding (recommended for numeric names) and exact filename-only matching.
-- Rules use soft-disable (is_enabled = 0) instead of physical deletion so historical confirmed plans
-- and Stage 3 staging-move recovery remain 100% compatible.
CREATE TABLE IF NOT EXISTS local_advertisement_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename TEXT NOT NULL,
  normalized_filename TEXT NOT NULL,
  match_mode TEXT NOT NULL CHECK (match_mode IN ('filename_size', 'filename_only')),
  file_size INTEGER CHECK (file_size IS NULL OR file_size > 0),
  sha256 TEXT,
  is_builtin INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  disabled_at TEXT,
  CHECK (
    (match_mode = 'filename_only' AND file_size IS NULL)
    OR (match_mode = 'filename_size' AND file_size IS NOT NULL AND file_size > 0)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_local_ad_rules_unique_key
  ON local_advertisement_rules(normalized_filename, match_mode, COALESCE(file_size, -1));

CREATE INDEX IF NOT EXISTS idx_local_ad_rules_enabled
  ON local_advertisement_rules(is_enabled, normalized_filename);

INSERT OR IGNORE INTO local_advertisement_rules (
  filename,
  normalized_filename,
  match_mode,
  file_size,
  sha256,
  is_builtin,
  is_enabled,
  note,
  created_at,
  updated_at,
  disabled_at
) VALUES
  ('492.jpg', '492.jpg', 'filename_only', NULL, NULL, 1, 1, '内置基线广告图片', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL),
  ('009-01.jpg', '009-01.jpg', 'filename_only', NULL, NULL, 1, 1, '内置基线广告图片', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL),
  ('252.jpg', '252.jpg', 'filename_only', NULL, NULL, 1, 1, '内置基线广告图片', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL),
  ('252.png', '252.png', 'filename_only', NULL, NULL, 1, 1, '内置基线广告图片', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL),
  ('101.1.jpg', '101.1.jpg', 'filename_only', NULL, NULL, 1, 1, '内置基线广告图片', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL),
  ('3211.jpg', '3211.jpg', 'filename_only', NULL, NULL, 1, 1, '内置基线广告图片', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL),
  ('扫码获取更多列表网红COS作品写真.png', '扫码获取更多列表网红cos作品写真.png', 'filename_only', NULL, NULL, 1, 1, '内置基线广告图片', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL);

-- migrate:down
DROP INDEX IF EXISTS idx_local_ad_rules_enabled;
DROP INDEX IF EXISTS idx_local_ad_rules_unique_key;
DROP TABLE IF EXISTS local_advertisement_rules;
