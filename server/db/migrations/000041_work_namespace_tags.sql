-- migrate:up
-- Wave 1B PR-1: Work-level namespace tag definitions, aliases, and Work tag assignments.
-- Purely additive metadata layer; never alters disk topology or authoritative Work/LocalWork identity.

CREATE TABLE IF NOT EXISTS work_tag_definitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  namespace TEXT NOT NULL CHECK (namespace IN ('ip', 'character', 'costume', 'theme', 'general')),
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  implied_tag_id INTEGER REFERENCES work_tag_definitions(id) ON DELETE SET NULL,
  is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1)),
  pinned_order INTEGER NOT NULL DEFAULT 0,
  is_builtin INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (implied_tag_id IS NULL OR implied_tag_id <> id),
  UNIQUE (namespace, normalized_name)
);

CREATE INDEX IF NOT EXISTS idx_work_tag_definitions_namespace_pinned
  ON work_tag_definitions(is_pinned DESC, pinned_order ASC, namespace ASC, display_name ASC);

CREATE INDEX IF NOT EXISTS idx_work_tag_definitions_implied
  ON work_tag_definitions(implied_tag_id)
  WHERE implied_tag_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS work_tag_aliases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tag_id INTEGER NOT NULL REFERENCES work_tag_definitions(id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  normalized_alias TEXT NOT NULL,
  match_mode TEXT NOT NULL DEFAULT 'auto' CHECK (match_mode IN ('auto', 'requires_ip', 'search_only')),
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('builtin', 'manual')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tag_id, normalized_alias)
);

CREATE INDEX IF NOT EXISTS idx_work_tag_aliases_normalized
  ON work_tag_aliases(normalized_alias, tag_id);

CREATE TABLE IF NOT EXISTS work_tags (
  work_id INTEGER NOT NULL REFERENCES archive_catalog_works(id) ON DELETE RESTRICT,
  tag_id INTEGER NOT NULL REFERENCES work_tag_definitions(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'rejected')),
  source TEXT NOT NULL CHECK (source IN ('manual', 'rule_title', 'sidecar')),
  confidence REAL CHECK (confidence IS NULL OR (confidence >= 0.0 AND confidence <= 1.0)),
  rule_version TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (work_id, tag_id)
);

CREATE INDEX IF NOT EXISTS idx_work_tags_tag_active
  ON work_tags(tag_id, work_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_work_tags_work_active
  ON work_tags(work_id, tag_id)
  WHERE status = 'active';

-- migrate:down
DROP INDEX IF EXISTS idx_work_tags_work_active;
DROP INDEX IF EXISTS idx_work_tags_tag_active;
DROP TABLE IF EXISTS work_tags;
DROP INDEX IF EXISTS idx_work_tag_aliases_normalized;
DROP TABLE IF EXISTS work_tag_aliases;
DROP INDEX IF EXISTS idx_work_tag_definitions_implied;
DROP INDEX IF EXISTS idx_work_tag_definitions_namespace_pinned;
DROP TABLE IF EXISTS work_tag_definitions;
