import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { databaseManager } from '../db/database.js';
import { tableExists } from '../db/schema-compat.js';
import { GALLERY_LABELS, type GalleryLabel } from '../types/gallery-labels.js';
import { imageDerivativeVersion } from '../utils/derivative-version.js';
import type { WorkTagNamespace } from '../utils/work-tag-normalization.js';
import {
  carryForwardWorkTagProjectionCaches,
  readProjectionCacheVersion
} from './work-tag-projection.js';
import { WorkTagService, type WorkDiscoveryFilterInput } from './work-tag-service.js';

export type SmartCollectionSortBy = 'newest' | 'oldest' | 'media_count_desc';

export interface SmartCollectionFilter {
  tagAll?: number[];
  tagAny?: number[];
  tagExclude?: number[];
  creatorIds?: number[];
  creatorGalleryLabels?: GalleryLabel[];
  contentRating?: 'R15' | 'R18';
  hasVideo?: boolean;
  creatorPreference?: 'liked' | 'kept';
  sortBy?: SmartCollectionSortBy;
}

export interface SmartCollectionCoverPreview {
  postId: number;
  thumbnailUrl: string;
  mediaType: 'image' | 'video';
}

export interface SmartCollectionResolvedTag {
  id: number;
  namespace: WorkTagNamespace;
  slug: string;
  displayName: string;
}

export interface SmartCollectionResolvedCreator {
  id: number;
  canonicalName: string;
}

export interface SmartCollectionSummary {
  id: number;
  slug: string;
  name: string;
  description: string | null;
  filter: SmartCollectionFilter;
  sortOrder: number;
  isPinned: boolean;
  itemCount: number;
  emptyRule: boolean;
  previewImages: SmartCollectionCoverPreview[];
  resolvedTags: SmartCollectionResolvedTag[];
  resolvedCreators: SmartCollectionResolvedCreator[];
  createdAt: string;
  updatedAt: string;
}

export interface SmartCollectionPreviewResult {
  itemCount: number;
  emptyRule: boolean;
  previewImages: SmartCollectionCoverPreview[];
  filter: SmartCollectionFilter;
}

export class SmartCollectionServiceError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'SmartCollectionServiceError';
  }
}

interface SmartCollectionRow {
  id: number;
  slug: string;
  name: string;
  description: string | null;
  filter_json: string;
  sort_order: number;
  is_pinned: number;
  created_at: string;
  updated_at: string;
}

const positiveIntSchema = z.coerce.number().int().positive();
const galleryLabelSchema = z.enum(GALLERY_LABELS);

const smartCollectionFilterSchema = z
  .object({
    tagAll: z.array(positiveIntSchema).max(50).optional(),
    tagAny: z.array(positiveIntSchema).max(50).optional(),
    tagExclude: z.array(positiveIntSchema).max(50).optional(),
    creatorIds: z.array(positiveIntSchema).max(100).optional(),
    creatorGalleryLabels: z.array(galleryLabelSchema).max(GALLERY_LABELS.length).optional(),
    contentRating: z.enum(['R15', 'R18']).nullable().optional(),
    hasVideo: z.boolean().nullable().optional(),
    creatorPreference: z.enum(['liked', 'kept']).nullable().optional(),
    sortBy: z.enum(['newest', 'oldest', 'media_count_desc']).optional()
  })
  .strict();

const createSmartCollectionSchema = z
  .object({
    name: z.string().trim().min(1, '合集名称不能为空').max(80, '合集名称不能超过 80 字'),
    description: z.string().trim().max(300, '合集说明不能超过 300 字').nullable().optional(),
    filter: smartCollectionFilterSchema,
    isPinned: z.boolean().optional().default(false),
    sortOrder: z.coerce.number().int().min(-100_000).max(100_000).optional()
  })
  .strict();

const updateSmartCollectionSchema = z
  .object({
    name: z.string().trim().min(1, '合集名称不能为空').max(80, '合集名称不能超过 80 字').optional(),
    description: z.string().trim().max(300, '合集说明不能超过 300 字').nullable().optional(),
    filter: smartCollectionFilterSchema.optional(),
    isPinned: z.boolean().optional(),
    sortOrder: z.coerce.number().int().min(-100_000).max(100_000).optional()
  })
  .strict()
  .refine(
    (value) =>
      value.name !== undefined ||
      value.description !== undefined ||
      value.filter !== undefined ||
      value.isPinned !== undefined ||
      value.sortOrder !== undefined,
    '请至少指定一个要更新的字段'
  );

const reorderSmartCollectionsSchema = z
  .object({
    orderedIds: z.array(positiveIntSchema).min(1).max(500)
  })
  .strict();

const previewSmartCollectionSchema = z
  .object({
    filter: smartCollectionFilterSchema
  })
  .strict();

const ASCII_ONLY_PATTERN = /^[\x20-\x7e]+$/;
const SAFE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/;

function nowIso(): string {
  return new Date().toISOString();
}

function dedupeSortedInts(values?: readonly number[]): number[] | undefined {
  if (!values || values.length === 0) {
    return undefined;
  }
  const unique = [...new Set(values.map((v) => Number(v)).filter((v) => Number.isInteger(v) && v > 0))].sort(
    (a, b) => a - b
  );
  return unique.length > 0 ? unique : undefined;
}

function dedupeGalleryLabels(values?: readonly GalleryLabel[]): GalleryLabel[] | undefined {
  if (!values || values.length === 0) {
    return undefined;
  }
  const unique = GALLERY_LABELS.filter((label) => values.includes(label));
  return unique.length > 0 ? unique : undefined;
}

export function normalizeSmartCollectionFilter(raw: z.infer<typeof smartCollectionFilterSchema>): SmartCollectionFilter {
  const filter: SmartCollectionFilter = {};
  const tagAll = dedupeSortedInts(raw.tagAll);
  const tagAny = dedupeSortedInts(raw.tagAny);
  const tagExclude = dedupeSortedInts(raw.tagExclude);
  const creatorIds = dedupeSortedInts(raw.creatorIds);
  const creatorGalleryLabels = dedupeGalleryLabels(raw.creatorGalleryLabels);

  if (tagAll) filter.tagAll = tagAll;
  if (tagAny) filter.tagAny = tagAny;
  if (tagExclude) filter.tagExclude = tagExclude;
  if (creatorIds) filter.creatorIds = creatorIds;
  if (creatorGalleryLabels) filter.creatorGalleryLabels = creatorGalleryLabels;
  if (raw.contentRating) filter.contentRating = raw.contentRating;
  if (typeof raw.hasVideo === 'boolean') filter.hasVideo = raw.hasVideo;
  if (raw.creatorPreference) filter.creatorPreference = raw.creatorPreference;
  if (raw.sortBy && raw.sortBy !== 'newest') filter.sortBy = raw.sortBy;
  return filter;
}

export function hasActiveSmartCollectionCondition(filter: SmartCollectionFilter): boolean {
  return Boolean(
    (filter.tagAll && filter.tagAll.length > 0) ||
      (filter.tagAny && filter.tagAny.length > 0) ||
      (filter.tagExclude && filter.tagExclude.length > 0) ||
      (filter.creatorIds && filter.creatorIds.length > 0) ||
      (filter.creatorGalleryLabels && filter.creatorGalleryLabels.length > 0) ||
      filter.contentRating !== undefined ||
      filter.hasVideo !== undefined ||
      filter.creatorPreference !== undefined
  );
}

function assertNoFilterContradiction(filter: SmartCollectionFilter): void {
  if (!filter.tagExclude || filter.tagExclude.length === 0) {
    return;
  }
  const excluded = new Set(filter.tagExclude);
  const conflicting: number[] = [];
  for (const id of [...(filter.tagAll ?? []), ...(filter.tagAny ?? [])]) {
    if (excluded.has(id) && !conflicting.includes(id)) {
      conflicting.push(id);
    }
  }
  if (conflicting.length > 0) {
    throw new SmartCollectionServiceError(
      400,
      'SMART_COLLECTION_FILTER_CONFLICT',
      '筛选条件存在矛盾：同一标签不能同时包含与排除',
      { conflictingTagIds: conflicting }
    );
  }
}

function toDiscoveryFilter(filter: SmartCollectionFilter): WorkDiscoveryFilterInput {
  return {
    ...(filter.tagAll?.length ? { tagIdsAll: filter.tagAll } : {}),
    ...(filter.tagAny?.length ? { tagIdsAny: filter.tagAny } : {}),
    ...(filter.tagExclude?.length ? { tagIdsExclude: filter.tagExclude } : {}),
    ...(filter.creatorIds?.length ? { creatorIds: filter.creatorIds } : {}),
    ...(filter.creatorGalleryLabels?.length ? { creatorGalleryLabels: filter.creatorGalleryLabels } : {}),
    ...(filter.contentRating ? { contentRating: filter.contentRating } : {}),
    ...(filter.hasVideo !== undefined ? { hasVideo: filter.hasVideo } : {}),
    ...(filter.creatorPreference ? { creatorPreference: filter.creatorPreference } : {}),
    ...(filter.sortBy ? { sortBy: filter.sortBy } : {})
  };
}

function parseStoredFilterJson(raw: string): SmartCollectionFilter {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const result = smartCollectionFilterSchema.safeParse(parsed);
    if (!result.success) {
      return {};
    }
    return normalizeSmartCollectionFilter(result.data);
  } catch {
    return {};
  }
}

const RESERVED_SLUGS = new Set(['preview', 'reorder', 'new']);

function deriveAsciiSlug(name: string): string | null {
  const normalized = name.normalize('NFKC').trim();
  if (!normalized || !ASCII_ONLY_PATTERN.test(normalized)) {
    return null;
  }
  const kebab = normalized
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72)
    .replace(/-+$/g, '');
  if (!kebab || /^[0-9]+$/.test(kebab) || RESERVED_SLUGS.has(kebab)) {
    return null;
  }
  return SAFE_SLUG_PATTERN.test(kebab) ? kebab : null;
}

function toPublicThumbnailUrl(relativePath: string, version?: string | null): string {
  const encodedSegments = relativePath.replaceAll('\\', '/').split('/').map(encodeURIComponent).join('/');
  return version ? `/thumbnails/${encodedSegments}?v=${encodeURIComponent(version)}` : `/thumbnails/${encodedSegments}`;
}

/**
 * Planner-safe cover preview lookup for a bounded list of post IDs.
 * Drives from `json_each(?)` via `sqlite_autoindex_post_items_2(post_id, position)` + `CROSS JOIN images`
 * with correlated `LIMIT 1`, avoiding full-index scans on `images` and temp B-tree sorting on large libraries.
 */
export function buildSmartCollectionCoverPreviewSql(includeMediaTrashGuard: boolean): string {
  const excludeMediaTrashSql = includeMediaTrashGuard
    ? `AND NOT EXISTS (
         SELECT 1 FROM media_trash_entries mte
         WHERE mte.image_id = i.id AND mte.active = 1
       )`
    : '';
  return `WITH target_ids AS (
            SELECT DISTINCT CAST(value AS INTEGER) AS postId
            FROM json_each(?)
          ),
          chosen AS MATERIALIZED (
            SELECT
              t.postId AS postId,
              (
                SELECT pi.image_id
                FROM post_items pi
                CROSS JOIN images i ON i.id = pi.image_id
                WHERE pi.post_id = t.postId
                  AND i.is_deleted = 0
                  AND i.is_trashed = 0
                  AND i.thumbnail_path IS NOT NULL
                  AND i.thumbnail_path <> ''
                  ${excludeMediaTrashSql}
                ORDER BY pi.position ASC, pi.image_id ASC
                LIMIT 1
              ) AS imageId
            FROM target_ids t
          )
          SELECT
            c.postId AS postId,
            i.thumbnail_path AS thumbnailPath,
            i.media_type AS mediaType,
            i.file_size AS fileSize,
            i.mtime_ms AS mtimeMs
          FROM chosen c
          CROSS JOIN images i ON i.id = c.imageId
          WHERE c.imageId IS NOT NULL`;
}

export class SmartCollectionService {
  private readonly workTagService: WorkTagService;

  constructor(private readonly getDb: () => DatabaseSync = () => databaseManager.connection) {
    this.workTagService = new WorkTagService(getDb);
  }

  private get db(): DatabaseSync {
    return this.getDb();
  }

  private hasTable(): boolean {
    return tableExists(this.db, 'smart_collections');
  }

  private runInTransaction<T>(fn: () => T): T {
    const db = this.db;
    const nested = (db as DatabaseSync & { isTransaction?: boolean }).isTransaction === true;
    if (nested) {
      return fn();
    }
    const beforeVersion = readProjectionCacheVersion(db);
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      const afterVersion = readProjectionCacheVersion(db);
      carryForwardWorkTagProjectionCaches(db, beforeVersion, afterVersion);
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if transaction already terminated.
      }
      throw error;
    }
  }

  private validateFilterReferences(filter: SmartCollectionFilter): void {
    const allTagIds = [...new Set([...(filter.tagAll ?? []), ...(filter.tagAny ?? []), ...(filter.tagExclude ?? [])])];
    if (allTagIds.length > 0) {
      if (!tableExists(this.db, 'work_tag_definitions')) {
        throw new SmartCollectionServiceError(400, 'SMART_COLLECTION_INVALID_TAGS', '标签系统尚未初始化');
      }
      const existing = this.db
        .prepare(
          `SELECT id FROM work_tag_definitions
           WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`
        )
        .all(JSON.stringify(allTagIds)) as Array<{ id: number }>;
      const found = new Set(existing.map((row) => Number(row.id)));
      const missing = allTagIds.filter((id) => !found.has(id));
      if (missing.length > 0) {
        throw new SmartCollectionServiceError(
          400,
          'SMART_COLLECTION_INVALID_TAGS',
          '部分筛选标签不存在或已被删除',
          { missingTagIds: missing }
        );
      }
    }

    const creatorIds = filter.creatorIds ?? [];
    if (creatorIds.length > 0) {
      if (!tableExists(this.db, 'archive_catalog_creators')) {
        throw new SmartCollectionServiceError(400, 'SMART_COLLECTION_INVALID_CREATORS', '博主目录尚未初始化');
      }
      const existing = this.db
        .prepare(
          `SELECT id FROM archive_catalog_creators
           WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`
        )
        .all(JSON.stringify(creatorIds)) as Array<{ id: number }>;
      const found = new Set(existing.map((row) => Number(row.id)));
      const missing = creatorIds.filter((id) => !found.has(id));
      if (missing.length > 0) {
        throw new SmartCollectionServiceError(
          400,
          'SMART_COLLECTION_INVALID_CREATORS',
          '部分筛选博主不存在或已被删除',
          { missingCreatorIds: missing }
        );
      }
    }
  }

  private parseAndValidateFilterForWrite(rawFilter: z.infer<typeof smartCollectionFilterSchema>): SmartCollectionFilter {
    const normalized = normalizeSmartCollectionFilter(rawFilter);
    if (!hasActiveSmartCollectionCondition(normalized)) {
      throw new SmartCollectionServiceError(
        400,
        'SMART_COLLECTION_EMPTY_FILTER',
        '请至少设置一项筛选条件（标签、博主、分类、分级、视频或偏好）'
      );
    }
    assertNoFilterContradiction(normalized);
    this.validateFilterReferences(normalized);
    return normalized;
  }

  private loadCoverPreviewsByPostIds(postIds: readonly number[]): Map<number, SmartCollectionCoverPreview> {
    const result = new Map<number, SmartCollectionCoverPreview>();
    if (postIds.length === 0 || !tableExists(this.db, 'post_items') || !tableExists(this.db, 'images')) {
      return result;
    }
    const uniqueIds = [...new Set(postIds)];
    const sql = buildSmartCollectionCoverPreviewSql(tableExists(this.db, 'media_trash_entries'));
    const rows = this.db.prepare(sql).all(JSON.stringify(uniqueIds)) as Array<{
      postId: number;
      thumbnailPath: string;
      mediaType: 'image' | 'video';
      fileSize: number | null;
      mtimeMs: number | null;
    }>;

    for (const row of rows) {
      const fileSize = row.fileSize == null ? NaN : Number(row.fileSize);
      const mtimeMs = row.mtimeMs == null ? NaN : Number(row.mtimeMs);
      const version =
        Number.isFinite(fileSize) && Number.isFinite(mtimeMs)
          ? imageDerivativeVersion(
              {
                file_size: fileSize,
                mtime_ms: mtimeMs,
                media_type: row.mediaType || 'image'
              },
              'thumbnail'
            )
          : null;
      result.set(Number(row.postId), {
        postId: Number(row.postId),
        thumbnailUrl: toPublicThumbnailUrl(row.thumbnailPath, version),
        mediaType: row.mediaType
      });
    }
    return result;
  }

  private loadResolvedTags(tagIds: ReadonlySet<number>): Map<number, SmartCollectionResolvedTag> {
    const map = new Map<number, SmartCollectionResolvedTag>();
    if (tagIds.size === 0 || !tableExists(this.db, 'work_tag_definitions')) {
      return map;
    }
    const rows = this.db
      .prepare(
        `SELECT id, namespace, slug, display_name AS displayName
         FROM work_tag_definitions
         WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`
      )
      .all(JSON.stringify([...tagIds])) as Array<{
      id: number;
      namespace: WorkTagNamespace;
      slug: string;
      displayName: string;
    }>;
    for (const row of rows) {
      map.set(Number(row.id), {
        id: Number(row.id),
        namespace: row.namespace,
        slug: row.slug,
        displayName: row.displayName
      });
    }
    return map;
  }

  private loadResolvedCreators(creatorIds: ReadonlySet<number>): Map<number, SmartCollectionResolvedCreator> {
    const map = new Map<number, SmartCollectionResolvedCreator>();
    if (creatorIds.size === 0 || !tableExists(this.db, 'archive_catalog_creators')) {
      return map;
    }
    const rows = this.db
      .prepare(
        `SELECT id, canonical_name AS canonicalName
         FROM archive_catalog_creators
         WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`
      )
      .all(JSON.stringify([...creatorIds])) as Array<{ id: number; canonicalName: string }>;
    for (const row of rows) {
      map.set(Number(row.id), {
        id: Number(row.id),
        canonicalName: row.canonicalName
      });
    }
    return map;
  }

  private hydrateRows(rows: readonly SmartCollectionRow[]): SmartCollectionSummary[] {
    if (rows.length === 0) {
      return [];
    }

    const evaluated: Array<{
      row: SmartCollectionRow;
      filter: SmartCollectionFilter;
      emptyRule: boolean;
      itemCount: number;
      coverPostIds: number[];
    }> = [];
    const allCoverPostIds: number[] = [];
    const allTagIds = new Set<number>();
    const allCreatorIds = new Set<number>();

    for (const row of rows) {
      const filter = parseStoredFilterJson(row.filter_json);
      const emptyRule = !hasActiveSmartCollectionCondition(filter);
      let itemCount = 0;
      let coverPostIds: number[] = [];
      if (!emptyRule) {
        const discovery = this.workTagService.discoverVisiblePosts(toDiscoveryFilter(filter));
        itemCount = discovery.total;
        coverPostIds = discovery.orderedPostIds.slice(0, 4);
        for (const postId of coverPostIds) {
          allCoverPostIds.push(postId);
        }
      }
      for (const tid of [...(filter.tagAll ?? []), ...(filter.tagAny ?? []), ...(filter.tagExclude ?? [])]) {
        allTagIds.add(tid);
      }
      for (const cid of filter.creatorIds ?? []) {
        allCreatorIds.add(cid);
      }
      evaluated.push({ row, filter, emptyRule, itemCount, coverPostIds });
    }

    // Single batch query each for cover thumbnails, referenced tags, and referenced creators (0 N+1).
    const coversByPostId = this.loadCoverPreviewsByPostIds(allCoverPostIds);
    const tagsById = this.loadResolvedTags(allTagIds);
    const creatorsById = this.loadResolvedCreators(allCreatorIds);

    return evaluated.map(({ row, filter, emptyRule, itemCount, coverPostIds }) => {
      const previewImages = coverPostIds
        .map((postId) => coversByPostId.get(postId))
        .filter((item): item is SmartCollectionCoverPreview => item !== undefined);

      const seenTagIds = new Set<number>();
      const resolvedTags: SmartCollectionResolvedTag[] = [];
      for (const tid of [...(filter.tagAll ?? []), ...(filter.tagAny ?? []), ...(filter.tagExclude ?? [])]) {
        if (seenTagIds.has(tid)) continue;
        seenTagIds.add(tid);
        const resolved = tagsById.get(tid);
        if (resolved) resolvedTags.push(resolved);
      }

      const resolvedCreators: SmartCollectionResolvedCreator[] = [];
      for (const cid of filter.creatorIds ?? []) {
        const resolved = creatorsById.get(cid);
        if (resolved) resolvedCreators.push(resolved);
      }

      return {
        id: Number(row.id),
        slug: row.slug,
        name: row.name,
        description: row.description,
        filter,
        sortOrder: Number(row.sort_order ?? 0),
        isPinned: Number(row.is_pinned) === 1,
        itemCount,
        emptyRule,
        previewImages,
        resolvedTags,
        resolvedCreators,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };
    });
  }

  list(): SmartCollectionSummary[] {
    if (!this.hasTable()) {
      return [];
    }
    const rows = this.db
      .prepare(
        `SELECT id, slug, name, description, filter_json, sort_order, is_pinned, created_at, updated_at
         FROM smart_collections
         ORDER BY is_pinned DESC, sort_order ASC, id ASC`
      )
      .all() as unknown as SmartCollectionRow[];
    return this.hydrateRows(rows);
  }

  getBySlug(slug: string): SmartCollectionSummary | null {
    if (!this.hasTable()) {
      return null;
    }
    const row = this.db
      .prepare(
        `SELECT id, slug, name, description, filter_json, sort_order, is_pinned, created_at, updated_at
         FROM smart_collections
         WHERE slug = ?`
      )
      .get(slug.trim()) as SmartCollectionRow | undefined;
    if (!row) {
      return null;
    }
    return this.hydrateRows([row])[0] ?? null;
  }

  getById(id: number): SmartCollectionSummary | null {
    if (!this.hasTable()) {
      return null;
    }
    const row = this.db
      .prepare(
        `SELECT id, slug, name, description, filter_json, sort_order, is_pinned, created_at, updated_at
         FROM smart_collections
         WHERE id = ?`
      )
      .get(id) as SmartCollectionRow | undefined;
    if (!row) {
      return null;
    }
    return this.hydrateRows([row])[0] ?? null;
  }

  evaluateBySlug(slug: string): {
    collection: SmartCollectionSummary;
    orderedPostIds: number[];
    total: number;
  } | null {
    if (!this.hasTable()) {
      return null;
    }
    const row = this.db
      .prepare(
        `SELECT id, slug, name, description, filter_json, sort_order, is_pinned, created_at, updated_at
         FROM smart_collections
         WHERE slug = ?`
      )
      .get(slug.trim()) as SmartCollectionRow | undefined;
    if (!row) {
      return null;
    }
    const filter = parseStoredFilterJson(row.filter_json);
    const emptyRule = !hasActiveSmartCollectionCondition(filter);
    const discovery = emptyRule
      ? { total: 0, orderedPostIds: [] as number[] }
      : this.workTagService.discoverVisiblePosts(toDiscoveryFilter(filter));

    const coverPostIds = discovery.orderedPostIds.slice(0, 4);
    const coversByPostId = this.loadCoverPreviewsByPostIds(coverPostIds);
    const tagIdSet = new Set<number>([
      ...(filter.tagAll ?? []),
      ...(filter.tagAny ?? []),
      ...(filter.tagExclude ?? [])
    ]);
    const creatorIdSet = new Set<number>(filter.creatorIds ?? []);
    const tagsById = this.loadResolvedTags(tagIdSet);
    const creatorsById = this.loadResolvedCreators(creatorIdSet);

    const resolvedTags: SmartCollectionResolvedTag[] = [];
    for (const tid of tagIdSet) {
      const resolved = tagsById.get(tid);
      if (resolved) resolvedTags.push(resolved);
    }
    const resolvedCreators: SmartCollectionResolvedCreator[] = [];
    for (const cid of creatorIdSet) {
      const resolved = creatorsById.get(cid);
      if (resolved) resolvedCreators.push(resolved);
    }

    const collection: SmartCollectionSummary = {
      id: Number(row.id),
      slug: row.slug,
      name: row.name,
      description: row.description,
      filter,
      sortOrder: Number(row.sort_order ?? 0),
      isPinned: Number(row.is_pinned) === 1,
      itemCount: discovery.total,
      emptyRule,
      previewImages: coverPostIds
        .map((postId) => coversByPostId.get(postId))
        .filter((item): item is SmartCollectionCoverPreview => item !== undefined),
      resolvedTags,
      resolvedCreators,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };

    return {
      collection,
      orderedPostIds: discovery.orderedPostIds,
      total: discovery.total
    };
  }

  previewFilter(rawInput: unknown): SmartCollectionPreviewResult {
    const input = previewSmartCollectionSchema.parse(rawInput);
    const filter = normalizeSmartCollectionFilter(input.filter);
    assertNoFilterContradiction(filter);
    if (!hasActiveSmartCollectionCondition(filter)) {
      return {
        itemCount: 0,
        emptyRule: true,
        previewImages: [],
        filter
      };
    }
    this.validateFilterReferences(filter);
    const discovery = this.workTagService.discoverVisiblePosts(toDiscoveryFilter(filter));
    const coverPostIds = discovery.orderedPostIds.slice(0, 4);
    const coversByPostId = this.loadCoverPreviewsByPostIds(coverPostIds);
    return {
      itemCount: discovery.total,
      emptyRule: false,
      previewImages: coverPostIds
        .map((postId) => coversByPostId.get(postId))
        .filter((item): item is SmartCollectionCoverPreview => item !== undefined),
      filter
    };
  }

  create(rawInput: unknown): SmartCollectionSummary {
    if (!this.hasTable()) {
      throw new SmartCollectionServiceError(503, 'SMART_COLLECTIONS_UNAVAILABLE', '智能动态合集数据表尚未就绪');
    }
    const input = createSmartCollectionSchema.parse(rawInput);
    const filter = this.parseAndValidateFilterForWrite(input.filter);
    const description = input.description && input.description.length > 0 ? input.description : null;

    const createdId = this.runInTransaction(() => {
      const now = nowIso();
      let sortOrder = input.sortOrder;
      if (sortOrder === undefined) {
        const maxRow = this.db
          .prepare('SELECT COALESCE(MAX(sort_order), -1) AS maxOrder FROM smart_collections')
          .get() as { maxOrder: number };
        sortOrder = Number(maxRow.maxOrder) + 1;
      }

      const asciiBase = deriveAsciiSlug(input.name);
      let initialSlug: string;
      let needsFallbackSlug = false;
      if (asciiBase) {
        let candidate = asciiBase;
        let suffix = 2;
        while (this.db.prepare('SELECT 1 FROM smart_collections WHERE slug = ?').get(candidate)) {
          candidate = `${asciiBase}-${suffix}`;
          suffix += 1;
        }
        initialSlug = candidate;
      } else {
        initialSlug = `__pending__:${randomUUID()}`;
        needsFallbackSlug = true;
      }

      const inserted = this.db
        .prepare(
          `INSERT INTO smart_collections
           (slug, name, description, filter_json, sort_order, is_pinned, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          initialSlug,
          input.name,
          description,
          JSON.stringify(filter),
          sortOrder,
          input.isPinned ? 1 : 0,
          now,
          now
        );
      const id = Number(inserted.lastInsertRowid);
      if (needsFallbackSlug) {
        let fallback = `sc-${id}`;
        let suffix = 2;
        while (this.db.prepare('SELECT 1 FROM smart_collections WHERE slug = ? AND id != ?').get(fallback, id)) {
          fallback = `sc-${id}-${suffix}`;
          suffix += 1;
        }
        this.db.prepare('UPDATE smart_collections SET slug = ? WHERE id = ?').run(fallback, id);
      }
      return id;
    });

    return this.getById(createdId)!;
  }

  update(id: number, rawInput: unknown): SmartCollectionSummary {
    if (!this.hasTable()) {
      throw new SmartCollectionServiceError(503, 'SMART_COLLECTIONS_UNAVAILABLE', '智能动态合集数据表尚未就绪');
    }
    const input = updateSmartCollectionSchema.parse(rawInput);

    this.runInTransaction(() => {
      const existing = this.db
        .prepare(
          `SELECT id, slug, name, description, filter_json, sort_order, is_pinned, created_at, updated_at
           FROM smart_collections WHERE id = ?`
        )
        .get(id) as SmartCollectionRow | undefined;
      if (!existing) {
        throw new SmartCollectionServiceError(404, 'SMART_COLLECTION_NOT_FOUND', '智能动态合集不存在');
      }

      const nextName = input.name ?? existing.name;
      const nextDescription =
        input.description !== undefined
          ? input.description && input.description.length > 0
            ? input.description
            : null
          : existing.description;
      const nextFilterJson =
        input.filter !== undefined
          ? JSON.stringify(this.parseAndValidateFilterForWrite(input.filter))
          : existing.filter_json;
      const nextSortOrder = input.sortOrder !== undefined ? input.sortOrder : Number(existing.sort_order);
      const nextPinned = input.isPinned !== undefined ? (input.isPinned ? 1 : 0) : Number(existing.is_pinned);

      this.db
        .prepare(
          `UPDATE smart_collections
           SET name = ?, description = ?, filter_json = ?, sort_order = ?, is_pinned = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(nextName, nextDescription, nextFilterJson, nextSortOrder, nextPinned, nowIso(), id);
    });

    return this.getById(id)!;
  }

  delete(id: number): { deleted: true; id: number } {
    if (!this.hasTable()) {
      throw new SmartCollectionServiceError(503, 'SMART_COLLECTIONS_UNAVAILABLE', '智能动态合集数据表尚未就绪');
    }
    this.runInTransaction(() => {
      const res = this.db.prepare('DELETE FROM smart_collections WHERE id = ?').run(id);
      if (Number(res.changes) === 0) {
        throw new SmartCollectionServiceError(404, 'SMART_COLLECTION_NOT_FOUND', '智能动态合集不存在');
      }
    });
    return { deleted: true, id };
  }

  reorder(rawInput: unknown): SmartCollectionSummary[] {
    if (!this.hasTable()) {
      throw new SmartCollectionServiceError(503, 'SMART_COLLECTIONS_UNAVAILABLE', '智能动态合集数据表尚未就绪');
    }
    const input = reorderSmartCollectionsSchema.parse(rawInput);
    const uniqueIds = [...new Set(input.orderedIds)];
    if (uniqueIds.length !== input.orderedIds.length) {
      throw new SmartCollectionServiceError(400, 'SMART_COLLECTION_REORDER_DUPLICATE', '排序列表中存在重复的合集 ID');
    }

    this.runInTransaction(() => {
      const existing = this.db
        .prepare(
          `SELECT id FROM smart_collections
           WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`
        )
        .all(JSON.stringify(uniqueIds)) as Array<{ id: number }>;
      if (existing.length !== uniqueIds.length) {
        throw new SmartCollectionServiceError(404, 'SMART_COLLECTION_NOT_FOUND', '部分待排序的智能动态合集不存在');
      }
      const now = nowIso();
      const stmt = this.db.prepare('UPDATE smart_collections SET sort_order = ?, updated_at = ? WHERE id = ?');
      uniqueIds.forEach((collectionId, index) => {
        stmt.run(index, now, collectionId);
      });
    });

    return this.list();
  }
}

export const smartCollectionService = new SmartCollectionService();
