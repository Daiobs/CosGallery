-- migrate:up
-- Wave 1B PR-3: Persistent rule-driven Smart Collections (admin-only in Wave 1B).
-- Purely additive metadata layer; never alters disk topology or authoritative Work/LocalWork identity.

CREATE TABLE IF NOT EXISTS smart_collections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  filter_json TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_smart_collections_order
  ON smart_collections(is_pinned DESC, sort_order ASC, id ASC);

-- migrate:down
DROP INDEX IF EXISTS idx_smart_collections_order;
DROP TABLE IF EXISTS smart_collections;
