import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { tableExists } from '../db/schema-compat.js';

const entrySchema = z.object({
  sourceOrder: z.string().or(z.number()), rawTitle: z.string(), normalizedTitle: z.string(),
  status: z.enum(['reuse', 'missing', 'review', 'existing']), reason: z.string(),
  workId: z.number().optional(), localWorkId: z.number().optional(),
  satisfied: z.boolean(), ruleVersion: z.string().or(z.number())
});
// Only publish the small explanation contract, never arbitrary collection metadata.
function publicText(value: string) {
  return /(?:[a-z]:[\\/]|\\\\|file:\/\/)/i.test(value) ? '内容包含本地路径，已隐藏' : value;
}

function toPublicEntry(
  row: { collectionId: unknown; creatorId: unknown; creatorName: unknown },
  rawValue: unknown
) {
  const parsed = entrySchema.safeParse(rawValue);
  if (!parsed.success) return null;
  const entry = parsed.data;
  if (entry.status !== 'review' && !(['reuse', 'existing'].includes(entry.status) && entry.satisfied)) {
    return null;
  }
  return {
    creatorId: Number(row.creatorId),
    creatorName: publicText(String(row.creatorName)),
    collectionId: Number(row.collectionId),
    ...entry,
    rawTitle: publicText(entry.rawTitle),
    normalizedTitle: publicText(entry.normalizedTitle),
    reason: publicText(entry.reason)
  };
}

export function readSourceReuse(database: DatabaseSync, page: number, limit: number) {
  const start = (page - 1) * limit;
  const safeStart = Number.isSafeInteger(start) && start >= 0 ? start : -1;

  // Fast path (Migration 000036+): O(log N + limit) indexed read from materialized projection,
  // avoiding full-table transfer and V8 JSON.parse of multi-MB metadata_json blobs.
  if (tableExists(database, 'archive_catalog_source_reuse_entries')) {
    const totalRow = database
      .prepare(
        `SELECT COUNT(*) AS total
         FROM archive_catalog_source_reuse_entries e
         JOIN archive_catalog_creators creators ON creators.id = e.creator_id`
      )
      .get() as { total: number } | undefined;
    const total = Number(totalRow?.total ?? 0);
    if (safeStart < 0 || safeStart >= total) {
      return { items: [], total, page, limit, hasMore: false };
    }
    const pageRows = database
      .prepare(
        `SELECT e.collection_id AS collectionId, e.creator_id AS creatorId,
           creators.canonical_name AS creatorName, e.entry_json AS entryJson
         FROM archive_catalog_source_reuse_entries e
         JOIN archive_catalog_creators creators ON creators.id = e.creator_id
         ORDER BY e.collection_id DESC, e.entry_index ASC
         LIMIT ? OFFSET ?`
      )
      .all(limit, safeStart) as Array<{
        collectionId: number;
        creatorId: number;
        creatorName: string;
        entryJson: string;
      }>;
    const items = [];
    for (const row of pageRows) {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(String(row.entryJson));
      } catch {
        continue;
      }
      const pub = toPublicEntry(row, parsedJson);
      if (pub) items.push(pub);
    }
    return { items, total, page, limit, hasMore: safeStart + limit < total };
  }

  // Fallback path for minimal unit-test schemas without the projection table:
  // pre-filter and extract only $.localSourceReuse inside SQLite and stream rows with bounded RAM.
  const stmt = database.prepare(
    `SELECT c.id AS collectionId, c.creator_id AS creatorId,
       creators.canonical_name AS creatorName,
       json_extract(c.metadata_json, '$.localSourceReuse') AS reuseJson
     FROM archive_catalog_collections c
     JOIN archive_catalog_creators creators ON creators.id = c.creator_id
     WHERE c.metadata_json IS NOT NULL
       AND instr(c.metadata_json, '"localSourceReuse"') > 0
       AND json_valid(c.metadata_json)
       AND json_type(c.metadata_json, '$.localSourceReuse') = 'array'
     ORDER BY c.id DESC`
  );
  const items = [];
  let total = 0;
  for (const row of stmt.iterate() as IterableIterator<{
    collectionId: number;
    creatorId: number;
    creatorName: string;
    reuseJson: string | null;
  }>) {
    if (!row.reuseJson) continue;
    let entries: unknown;
    try {
      entries = JSON.parse(String(row.reuseJson));
    } catch {
      continue;
    }
    if (!Array.isArray(entries)) continue;
    for (const value of entries) {
      const parsed = entrySchema.safeParse(value);
      if (!parsed.success) continue;
      const entry = parsed.data;
      if (entry.status !== 'review' && !(['reuse', 'existing'].includes(entry.status) && entry.satisfied)) {
        continue;
      }
      if (safeStart >= 0 && total >= safeStart && items.length < limit) {
        items.push({
          creatorId: Number(row.creatorId),
          creatorName: publicText(String(row.creatorName)),
          collectionId: Number(row.collectionId),
          ...entry,
          rawTitle: publicText(entry.rawTitle),
          normalizedTitle: publicText(entry.normalizedTitle),
          reason: publicText(entry.reason)
        });
      }
      total += 1;
    }
  }
  return {
    items,
    total,
    page,
    limit,
    hasMore: safeStart >= 0 && safeStart + limit < total
  };
}
