import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { databaseManager } from '../db/database.js';
import { tableExists } from '../db/schema-compat.js';
import {
  WORK_TAG_MATCH_MODES,
  WORK_TAG_NAMESPACE_ORDER,
  WORK_TAG_NAMESPACES,
  buildFallbackWorkTagSlug,
  deriveAsciiWorkTagSlug,
  normalizeExplicitWorkTagSlug,
  normalizeWorkTagText,
  type WorkTagMatchMode,
  type WorkTagNamespace,
  type WorkTagSource,
  type WorkTagStatus
} from '../utils/work-tag-normalization.js';
import {
  carryForwardWorkTagProjectionCaches,
  getVisibleMediaCountsByPostIds,
  getVisibleVideoPostIds,
  getVisibleWorkPostProjection,
  readProjectionCacheVersion,
  type PostToWorkResolution
} from './work-tag-projection.js';

export class WorkTagServiceError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'WorkTagServiceError';
  }
}

export interface WorkTagChip {
  id: number;
  namespace: WorkTagNamespace;
  slug: string;
  displayName: string;
  isPinned: boolean;
  source?: WorkTagSource;
  status?: WorkTagStatus;
  confidence?: number | null;
}

export interface WorkTagAliasSummary {
  id: number;
  alias: string;
  normalizedAlias: string;
  matchMode?: WorkTagMatchMode;
  isEnabled?: boolean;
  source?: 'builtin' | 'manual';
}

export interface WorkTagDefinitionSummary {
  id: number;
  namespace: WorkTagNamespace;
  slug: string;
  displayName: string;
  normalizedName: string;
  impliedTagId: number | null;
  impliedTagSlug: string | null;
  impliedTagDisplayName: string | null;
  isPinned: boolean;
  pinnedOrder: number;
  workCount: number;
  aliases: WorkTagAliasSummary[];
  isBuiltin?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface WorkTagListPayload {
  items: WorkTagDefinitionSummary[];
  pinnedItems: WorkTagDefinitionSummary[];
  countsByNamespace: Record<WorkTagNamespace, number>;
}

export interface WorkDiscoveryFilterInput {
  tagSlugsAll?: string[];
  tagIdsAll?: number[];
  tagSlugsAny?: string[];
  tagIdsAny?: number[];
  tagSlugsExclude?: string[];
  tagIdsExclude?: number[];
  creatorGalleryLabels?: string[];
  contentRating?: 'R15' | 'R18';
  hasVideo?: boolean;
  creatorIds?: number[];
  creatorPreference?: 'liked' | 'kept';
  sortBy?: 'newest' | 'oldest' | 'media_count_desc';
  skipSort?: boolean;
}

export interface WorkDiscoveryResult {
  total: number;
  orderedPostIds: number[];
  allowedPostIds: Set<number>;
}

const namespaceSchema = z.enum(WORK_TAG_NAMESPACES);
const matchModeSchema = z.enum(WORK_TAG_MATCH_MODES);
const positiveIntSchema = z.coerce.number().int().positive();

const aliasInputSchema = z.union([
  z.string().trim().min(1).max(80),
  z.object({
    alias: z.string().trim().min(1).max(80),
    matchMode: matchModeSchema.optional().default('auto'),
    isEnabled: z.boolean().optional().default(true)
  })
]);

function isRedundantDefaultSelfAlias(
  normalizedAlias: string,
  normalizedName: string,
  matchMode: WorkTagMatchMode,
  isEnabled: boolean
): boolean {
  return normalizedAlias === normalizedName && matchMode === 'auto' && isEnabled;
}

const createTagSchema = z.object({
  namespace: namespaceSchema,
  displayName: z.string().trim().min(1, '标签名称不能为空').max(80, '标签名称不能超过 80 字'),
  slug: z.string().trim().min(1).max(96).optional(),
  impliedTagId: positiveIntSchema.nullable().optional(),
  isPinned: z.boolean().optional().default(false),
  pinnedOrder: z.coerce.number().int().min(-10_000).max(10_000).optional().default(0),
  aliases: z.array(aliasInputSchema).max(50).optional().default([])
});

const updateTagSchema = z.object({
  namespace: namespaceSchema.optional(),
  displayName: z.string().trim().min(1).max(80).optional(),
  impliedTagId: positiveIntSchema.nullable().optional(),
  isPinned: z.boolean().optional(),
  pinnedOrder: z.coerce.number().int().min(-10_000).max(10_000).optional(),
  addAliases: z.array(aliasInputSchema).max(50).optional(),
  removeAliasIds: z.array(positiveIntSchema).max(50).optional()
});

const updateAliasSchema = z
  .object({
    isEnabled: z.boolean().optional(),
    matchMode: matchModeSchema.optional()
  })
  .refine(
    (value) => value.isEnabled !== undefined || value.matchMode !== undefined,
    '请至少指定要修改的启用状态或匹配模式'
  );

const mergeTagsSchema = z.object({
  targetTagId: positiveIntSchema,
  keepSourceNameAsAlias: z.boolean().optional().default(true)
});

const attachTagsSchema = z
  .object({
    tagIds: z.array(positiveIntSchema).max(50).optional(),
    createTag: z
      .object({
        namespace: namespaceSchema,
        displayName: z.string().trim().min(1).max(80),
        isPinned: z.boolean().optional().default(false)
      })
      .optional()
  })
  .refine(
    (value) => (value.tagIds && value.tagIds.length > 0) || value.createTag !== undefined,
    '请至少选择一个标签或新建标签'
  );

interface TagDefRow {
  id: number;
  namespace: WorkTagNamespace;
  slug: string;
  display_name: string;
  normalized_name: string;
  implied_tag_id: number | null;
  is_pinned: number;
  pinned_order: number;
  is_builtin: number;
  created_at: string;
  updated_at: string;
}

interface TagAliasRow {
  id: number;
  tag_id: number;
  alias: string;
  normalized_alias: string;
  match_mode: WorkTagMatchMode;
  is_enabled: number;
  source: 'builtin' | 'manual';
}

function mergeWorkTagPriority(source: WorkTagSource, status: WorkTagStatus): number {
  if (source === 'manual') {
    return status === 'active' ? 4 : 3;
  }
  return status === 'active' ? 2 : 1;
}

function nowIso(): string {
  return new Date().toISOString();
}

function sortChips(chips: WorkTagChip[]): WorkTagChip[] {
  return chips.sort(
    (a, b) =>
      WORK_TAG_NAMESPACE_ORDER[a.namespace] - WORK_TAG_NAMESPACE_ORDER[b.namespace] ||
      Number(b.isPinned) - Number(a.isPinned) ||
      a.displayName.localeCompare(b.displayName, 'zh-Hans-CN') ||
      a.id - b.id
  );
}

export class WorkTagService {
  constructor(private readonly getDb: () => DatabaseSync = () => databaseManager.connection) {}

  private get db(): DatabaseSync {
    return this.getDb();
  }

  private hasTables(): boolean {
    return (
      tableExists(this.db, 'work_tag_definitions') &&
      tableExists(this.db, 'work_tag_aliases') &&
      tableExists(this.db, 'work_tags')
    );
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
        // Ignore rollback failure when original error already closed the tx.
      }
      throw error;
    }
  }

  private assertImpliedTagAcyclic(tagId: number | null, impliedTagId: number | null): void {
    if (impliedTagId === null) {
      return;
    }
    if (tagId !== null && impliedTagId === tagId) {
      throw new WorkTagServiceError(400, 'WORK_TAG_IMPLIED_SELF', '标签不能将自身设为推导父标签');
    }
    const visited = new Set<number>();
    if (tagId !== null) {
      visited.add(tagId);
    }
    let cursor: number | null = impliedTagId;
    let hops = 0;
    while (cursor !== null) {
      if (visited.has(cursor)) {
        throw new WorkTagServiceError(400, 'WORK_TAG_IMPLIED_CYCLE', '推导父标签存在循环引用');
      }
      visited.add(cursor);
      const row = this.db
        .prepare('SELECT id, implied_tag_id FROM work_tag_definitions WHERE id = ?')
        .get(cursor) as { id: number; implied_tag_id: number | null } | undefined;
      if (!row) {
        throw new WorkTagServiceError(404, 'WORK_TAG_NOT_FOUND', '指定的推导父标签不存在');
      }
      if (hops >= 1) {
        throw new WorkTagServiceError(400, 'WORK_TAG_IMPLIED_DEPTH', '推导关系仅支持单跳（如角色 → IP）');
      }
      cursor = row.implied_tag_id !== null ? Number(row.implied_tag_id) : null;
      hops += 1;
    }
    if (tagId !== null) {
      const existingChild = this.db
        .prepare('SELECT 1 AS ok FROM work_tag_definitions WHERE implied_tag_id = ? LIMIT 1')
        .get(tagId) as { ok?: number } | undefined;
      if (existingChild?.ok) {
        throw new WorkTagServiceError(
          400,
          'WORK_TAG_IMPLIED_DEPTH',
          '该标签已被其他标签设为推导父标签，推导关系仅支持单跳（如角色 → IP）'
        );
      }
    }
  }

  private assertWorkAccessible(workId: number): void {
    const work = this.db
      .prepare('SELECT id FROM archive_catalog_works WHERE id = ?')
      .get(workId) as { id: number } | undefined;
    if (!work) {
      throw new WorkTagServiceError(404, 'WORK_NOT_FOUND', '目标作品不存在');
    }
    if (tableExists(this.db, 'work_removals')) {
      const removed = this.db
        .prepare('SELECT state FROM work_removals WHERE work_id = ?')
        .get(workId) as { state: string } | undefined;
      if (removed) {
        throw new WorkTagServiceError(409, 'WORK_REMOVED', '该作品已移入回收站或已删除，无法修改标签');
      }
    }
  }

  private buildVisibleWorkCountsByTagId(): Map<number, number> {
    const counts = new Map<number, number>();
    if (!this.hasTables()) {
      return counts;
    }
    const projection = getVisibleWorkPostProjection(this.db);
    if (projection.workMeta.size === 0) {
      return counts;
    }
    const rows = this.db
      .prepare("SELECT tag_id AS tagId, work_id AS workId FROM work_tags WHERE status = 'active'")
      .all() as Array<{ tagId: number; workId: number }>;
    for (const row of rows) {
      const workId = Number(row.workId);
      if (!projection.workMeta.has(workId)) {
        continue;
      }
      const tagId = Number(row.tagId);
      counts.set(tagId, (counts.get(tagId) ?? 0) + 1);
    }
    return counts;
  }

  private loadAliasesByTagId(
    tagIds?: readonly number[],
    options: { includeAdminFields?: boolean } = {}
  ): Map<number, WorkTagAliasSummary[]> {
    const map = new Map<number, WorkTagAliasSummary[]>();
    if (!this.hasTables() || (tagIds !== undefined && tagIds.length === 0)) {
      return map;
    }
    const includeAdminFields = options.includeAdminFields ?? true;
    const enabledClause = includeAdminFields ? '' : 'is_enabled = 1';
    const rows =
      tagIds && tagIds.length > 0
        ? (this.db
            .prepare(
              `SELECT id, tag_id, alias, normalized_alias, match_mode, is_enabled, source
               FROM work_tag_aliases
               WHERE tag_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
                 ${enabledClause ? `AND ${enabledClause}` : ''}
               ORDER BY id ASC`
            )
            .all(JSON.stringify(tagIds)) as unknown as TagAliasRow[])
        : (this.db
            .prepare(
              `SELECT id, tag_id, alias, normalized_alias, match_mode, is_enabled, source
               FROM work_tag_aliases
               ${enabledClause ? `WHERE ${enabledClause}` : ''}
               ORDER BY id ASC`
            )
            .all() as unknown as TagAliasRow[]);
    for (const row of rows) {
      const list = map.get(Number(row.tag_id)) ?? [];
      const summary: WorkTagAliasSummary = includeAdminFields
        ? {
            id: Number(row.id),
            alias: row.alias,
            normalizedAlias: row.normalized_alias,
            matchMode: row.match_mode,
            isEnabled: Number(row.is_enabled) === 1,
            source: row.source
          }
        : {
            id: Number(row.id),
            alias: row.alias,
            normalizedAlias: row.normalized_alias
          };
      list.push(summary);
      map.set(Number(row.tag_id), list);
    }
    return map;
  }

  private mapDefinitionRow(
    row: TagDefRow,
    byId: ReadonlyMap<number, TagDefRow>,
    workCounts: ReadonlyMap<number, number>,
    aliasesByTagId: ReadonlyMap<number, WorkTagAliasSummary[]>,
    includeAdminFields = true
  ): WorkTagDefinitionSummary {
    const id = Number(row.id);
    const impliedId = row.implied_tag_id !== null ? Number(row.implied_tag_id) : null;
    const implied = impliedId !== null ? byId.get(impliedId) : undefined;
    const base: WorkTagDefinitionSummary = {
      id,
      namespace: row.namespace,
      slug: row.slug,
      displayName: row.display_name,
      normalizedName: row.normalized_name,
      impliedTagId: implied ? impliedId : null,
      impliedTagSlug: implied?.slug ?? null,
      impliedTagDisplayName: implied?.display_name ?? null,
      isPinned: Number(row.is_pinned) === 1,
      pinnedOrder: Number(row.pinned_order ?? 0),
      workCount: workCounts.get(id) ?? 0,
      aliases: includeAdminFields
        ? (aliasesByTagId.get(id) ?? [])
        : (aliasesByTagId.get(id) ?? []).filter((alias) => alias.normalizedAlias !== row.normalized_name)
    };
    if (!includeAdminFields) {
      return base;
    }
    return {
      ...base,
      isBuiltin: Number(row.is_builtin) === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  listDefinitions(options: {
    namespace?: WorkTagNamespace;
    q?: string;
    pinnedOnly?: boolean;
    includeEmpty?: boolean;
    includeAdminFields?: boolean;
  } = {}): WorkTagListPayload {
    const countsByNamespace: Record<WorkTagNamespace, number> = {
      ip: 0,
      character: 0,
      costume: 0,
      theme: 0,
      general: 0
    };
    if (!this.hasTables()) {
      return { items: [], pinnedItems: [], countsByNamespace };
    }

    const includeAdminFields = options.includeAdminFields ?? true;
    const includeEmpty = includeAdminFields ? (options.includeEmpty ?? true) : false;
    const rows = this.db
      .prepare(
        `SELECT id, namespace, slug, display_name, normalized_name, implied_tag_id,
                is_pinned, pinned_order, is_builtin, created_at, updated_at
         FROM work_tag_definitions
         ORDER BY is_pinned DESC, pinned_order ASC, namespace ASC, display_name ASC, id ASC`
      )
      .all() as unknown as TagDefRow[];

    const workCounts = this.buildVisibleWorkCountsByTagId();
    const visibleRows = includeEmpty
      ? rows
      : rows.filter((row) => (workCounts.get(Number(row.id)) ?? 0) > 0);
    const byId = new Map<number, TagDefRow>(visibleRows.map((row) => [Number(row.id), row]));
    const aliasesByTagId = includeEmpty
      ? this.loadAliasesByTagId(undefined, { includeAdminFields })
      : this.loadAliasesByTagId(
          visibleRows.map((row) => Number(row.id)),
          { includeAdminFields }
        );

    const allSummaries = visibleRows.map((row) =>
      this.mapDefinitionRow(row, byId, workCounts, aliasesByTagId, includeAdminFields)
    );
    for (const item of allSummaries) {
      countsByNamespace[item.namespace] += 1;
    }

    const pinnedItems = allSummaries
      .filter((item) => item.isPinned)
      .sort(
        (a, b) =>
          a.pinnedOrder - b.pinnedOrder ||
          WORK_TAG_NAMESPACE_ORDER[a.namespace] - WORK_TAG_NAMESPACE_ORDER[b.namespace] ||
          a.displayName.localeCompare(b.displayName, 'zh-Hans-CN') ||
          a.id - b.id
      );

    const normalizedQuery = options.q ? normalizeWorkTagText(options.q) : '';

    const filtered = allSummaries.filter((item) => {
      if (options.namespace && item.namespace !== options.namespace) {
        return false;
      }
      if (options.pinnedOnly && !item.isPinned) {
        return false;
      }
      if (normalizedQuery.length > 0) {
        const directHit =
          item.normalizedName.includes(normalizedQuery) ||
          item.slug.toLowerCase().includes(normalizedQuery) ||
          item.displayName.toLowerCase().includes(normalizedQuery);
        if (directHit) {
          return true;
        }
        return item.aliases.some(
          (alias) => alias.isEnabled !== false && alias.normalizedAlias.includes(normalizedQuery)
        );
      }
      return true;
    });

    filtered.sort(
      (a, b) =>
        Number(b.isPinned) - Number(a.isPinned) ||
        (a.isPinned && b.isPinned ? a.pinnedOrder - b.pinnedOrder : 0) ||
        b.workCount - a.workCount ||
        WORK_TAG_NAMESPACE_ORDER[a.namespace] - WORK_TAG_NAMESPACE_ORDER[b.namespace] ||
        a.displayName.localeCompare(b.displayName, 'zh-Hans-CN') ||
        a.id - b.id
    );

    return {
      items: filtered,
      pinnedItems,
      countsByNamespace
    };
  }

  getDefinitionById(tagId: number): WorkTagDefinitionSummary | null {
    if (!this.hasTables()) {
      return null;
    }
    const row = this.db
      .prepare(
        `SELECT id, namespace, slug, display_name, normalized_name, implied_tag_id,
                is_pinned, pinned_order, is_builtin, created_at, updated_at
         FROM work_tag_definitions
         WHERE id = ?`
      )
      .get(tagId) as TagDefRow | undefined;
    if (!row) {
      return null;
    }
    const byId = new Map<number, TagDefRow>([[Number(row.id), row]]);
    if (row.implied_tag_id !== null) {
      const parent = this.db
        .prepare(
          `SELECT id, namespace, slug, display_name, normalized_name, implied_tag_id,
                  is_pinned, pinned_order, is_builtin, created_at, updated_at
           FROM work_tag_definitions
           WHERE id = ?`
        )
        .get(row.implied_tag_id) as TagDefRow | undefined;
      if (parent) {
        byId.set(Number(parent.id), parent);
      }
    }
    const workCounts = this.buildVisibleWorkCountsByTagId();
    const aliasesByTagId = this.loadAliasesByTagId([Number(row.id)]);
    return this.mapDefinitionRow(row, byId, workCounts, aliasesByTagId);
  }

  getTagsForWork(
    workId: number,
    options: { includeRejected?: boolean; includeAdminFields?: boolean } = {}
  ): { workId: number; activeTags: WorkTagChip[]; rejectedTags?: WorkTagChip[] } {
    const includeAdminFields = options.includeAdminFields ?? true;
    const includeRejected = includeAdminFields && options.includeRejected === true;
    if (!this.hasTables()) {
      return includeRejected
        ? { workId, activeTags: [], rejectedTags: [] }
        : { workId, activeTags: [] };
    }
    const rows = this.db
      .prepare(
        `SELECT
           d.id,
           d.namespace,
           d.slug,
           d.display_name AS displayName,
           d.is_pinned AS isPinned,
           wt.source,
           wt.status,
           wt.confidence
         FROM work_tags wt
         INNER JOIN work_tag_definitions d ON d.id = wt.tag_id
         WHERE wt.work_id = ?
           ${includeRejected ? '' : "AND wt.status = 'active'"}`
      )
      .all(workId) as Array<{
      id: number;
      namespace: WorkTagNamespace;
      slug: string;
      displayName: string;
      isPinned: number;
      source: WorkTagSource;
      status: WorkTagStatus;
      confidence: number | null;
    }>;

    const activeTags: WorkTagChip[] = [];
    const rejectedTags: WorkTagChip[] = [];
    for (const row of rows) {
      const chip: WorkTagChip = includeAdminFields
        ? {
            id: Number(row.id),
            namespace: row.namespace,
            slug: row.slug,
            displayName: row.displayName,
            source: row.source,
            status: row.status,
            confidence: row.confidence !== null ? Number(row.confidence) : null,
            isPinned: Number(row.isPinned) === 1
          }
        : {
            id: Number(row.id),
            namespace: row.namespace,
            slug: row.slug,
            displayName: row.displayName,
            isPinned: Number(row.isPinned) === 1
          };
      if (row.status === 'active') {
        activeTags.push(chip);
      } else {
        rejectedTags.push(chip);
      }
    }
    sortChips(activeTags);
    sortChips(rejectedTags);
    return includeRejected
      ? { workId, activeTags, rejectedTags }
      : { workId, activeTags };
  }

  getActiveTagsForWorks(
    workIds: readonly number[],
    options: { includeAdminFields?: boolean } = {}
  ): Map<number, WorkTagChip[]> {
    const result = new Map<number, WorkTagChip[]>();
    if (workIds.length === 0 || !this.hasTables()) {
      return result;
    }
    const includeAdminFields = options.includeAdminFields ?? true;
    const uniqueIds = [...new Set(workIds.filter((id) => Number.isInteger(id) && id > 0))];
    if (uniqueIds.length === 0) {
      return result;
    }
    const rows = this.db
      .prepare(
        `SELECT
           wt.work_id AS workId,
           d.id,
           d.namespace,
           d.slug,
           d.display_name AS displayName,
           d.is_pinned AS isPinned,
           wt.source,
           wt.status,
           wt.confidence
         FROM work_tags wt
         INNER JOIN work_tag_definitions d ON d.id = wt.tag_id
         WHERE wt.status = 'active'
           AND wt.work_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`
      )
      .all(JSON.stringify(uniqueIds)) as Array<{
      workId: number;
      id: number;
      namespace: WorkTagNamespace;
      slug: string;
      displayName: string;
      isPinned: number;
      source: WorkTagSource;
      status: WorkTagStatus;
      confidence: number | null;
    }>;

    for (const row of rows) {
      const wid = Number(row.workId);
      const list = result.get(wid) ?? [];
      list.push(
        includeAdminFields
          ? {
              id: Number(row.id),
              namespace: row.namespace,
              slug: row.slug,
              displayName: row.displayName,
              source: row.source,
              status: row.status,
              confidence: row.confidence !== null ? Number(row.confidence) : null,
              isPinned: Number(row.isPinned) === 1
            }
          : {
              id: Number(row.id),
              namespace: row.namespace,
              slug: row.slug,
              displayName: row.displayName,
              isPinned: Number(row.isPinned) === 1
            }
      );
      result.set(wid, list);
    }
    for (const list of result.values()) {
      sortChips(list);
    }
    return result;
  }

  resolvePostWorkIdentity(postId: number): PostToWorkResolution | null {
    const projection = getVisibleWorkPostProjection(this.db);
    return projection.postToWork.get(postId) ?? null;
  }

  getActiveTagsForPosts(
    postIds: readonly number[],
    options: { includeAdminFields?: boolean } = {}
  ): Map<number, WorkTagChip[]> {
    const result = new Map<number, WorkTagChip[]>();
    if (postIds.length === 0 || !this.hasTables()) {
      return result;
    }
    const projection = getVisibleWorkPostProjection(this.db);
    const workIds: number[] = [];
    const postToWorkId = new Map<number, number>();
    for (const postId of postIds) {
      const resolved = projection.postToWork.get(postId);
      if (resolved) {
        postToWorkId.set(postId, resolved.workId);
        workIds.push(resolved.workId);
      }
    }
    if (workIds.length === 0) {
      return result;
    }
    const tagsByWorkId = this.getActiveTagsForWorks(workIds, options);
    for (const [postId, workId] of postToWorkId) {
      const tags = tagsByWorkId.get(workId);
      if (tags && tags.length > 0) {
        result.set(postId, tags);
      }
    }
    return result;
  }

  createTag(rawInput: unknown): WorkTagDefinitionSummary {
    const input = createTagSchema.parse(rawInput);
    const normalizedName = normalizeWorkTagText(input.displayName);
    if (!normalizedName) {
      throw new WorkTagServiceError(400, 'WORK_TAG_INVALID_NAME', '标签名称无效');
    }

    let explicitSlug: string | null = null;
    if (input.slug !== undefined) {
      explicitSlug = normalizeExplicitWorkTagSlug(input.namespace, input.slug);
      if (!explicitSlug) {
        throw new WorkTagServiceError(
          400,
          'WORK_TAG_INVALID_SLUG',
          '自定义 slug 格式无效（仅允许小写字母、数字与连字符，并匹配命名空间前缀）'
        );
      }
    }

    const createdId = this.runInTransaction(() => {
      const dup = this.db
        .prepare('SELECT id FROM work_tag_definitions WHERE namespace = ? AND normalized_name = ?')
        .get(input.namespace, normalizedName) as { id: number } | undefined;
      if (dup) {
        throw new WorkTagServiceError(409, 'WORK_TAG_DUPLICATE', '同命名空间下已存在相同名称的标签');
      }

      if (explicitSlug) {
        const dupSlug = this.db
          .prepare('SELECT id FROM work_tag_definitions WHERE slug = ?')
          .get(explicitSlug) as { id: number } | undefined;
        if (dupSlug) {
          throw new WorkTagServiceError(409, 'WORK_TAG_SLUG_CONFLICT', '标签 slug 已被占用');
        }
      }

      this.assertImpliedTagAcyclic(null, input.impliedTagId ?? null);

      const asciiCandidate = explicitSlug ?? deriveAsciiWorkTagSlug(input.namespace, input.displayName);
      let initialSlug: string;
      let needsFallbackSlug = false;
      if (asciiCandidate) {
        const existingSlug = this.db
          .prepare('SELECT id FROM work_tag_definitions WHERE slug = ?')
          .get(asciiCandidate) as { id: number } | undefined;
        if (!existingSlug) {
          initialSlug = asciiCandidate;
        } else if (explicitSlug) {
          throw new WorkTagServiceError(409, 'WORK_TAG_SLUG_CONFLICT', '标签 slug 已被占用');
        } else {
          initialSlug = `__pending__:${randomUUID()}`;
          needsFallbackSlug = true;
        }
      } else {
        initialSlug = `__pending__:${randomUUID()}`;
        needsFallbackSlug = true;
      }

      const now = nowIso();
      const inserted = this.db
        .prepare(
          `INSERT INTO work_tag_definitions
           (namespace, slug, display_name, normalized_name, implied_tag_id, is_pinned, pinned_order, is_builtin, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
        )
        .run(
          input.namespace,
          initialSlug,
          input.displayName,
          normalizedName,
          input.impliedTagId ?? null,
          input.isPinned ? 1 : 0,
          input.pinnedOrder,
          now,
          now
        );
      const id = Number(inserted.lastInsertRowid);

      if (needsFallbackSlug) {
        const baseFallback = buildFallbackWorkTagSlug(input.namespace, id);
        let fallbackSlug = baseFallback;
        let suffix = 2;
        const checkSlug = this.db.prepare('SELECT 1 FROM work_tag_definitions WHERE slug = ? AND id <> ?');
        while (checkSlug.get(fallbackSlug, id)) {
          fallbackSlug = `${baseFallback}-${suffix}`;
          suffix += 1;
        }
        this.db.prepare('UPDATE work_tag_definitions SET slug = ? WHERE id = ?').run(fallbackSlug, id);
      }

      for (const aliasEntry of input.aliases) {
        const aliasText = typeof aliasEntry === 'string' ? aliasEntry : aliasEntry.alias;
        const matchMode: WorkTagMatchMode = typeof aliasEntry === 'string' ? 'auto' : aliasEntry.matchMode;
        const isEnabled = typeof aliasEntry === 'string' ? true : aliasEntry.isEnabled;
        const normalizedAlias = normalizeWorkTagText(aliasText);
        if (!normalizedAlias || isRedundantDefaultSelfAlias(normalizedAlias, normalizedName, matchMode, isEnabled)) {
          continue;
        }
        this.db
          .prepare(
            `INSERT INTO work_tag_aliases
             (tag_id, alias, normalized_alias, match_mode, is_enabled, source, created_at)
             VALUES (?, ?, ?, ?, ?, 'manual', ?)
             ON CONFLICT (tag_id, normalized_alias) DO UPDATE SET
               match_mode = excluded.match_mode,
               is_enabled = excluded.is_enabled`
          )
          .run(id, aliasText, normalizedAlias, matchMode, isEnabled ? 1 : 0, now);
      }

      return id;
    });

    return this.getDefinitionById(createdId)!;
  }

  updateTag(tagId: number, rawInput: unknown): WorkTagDefinitionSummary {
    const input = updateTagSchema.parse(rawInput);

    this.runInTransaction(() => {
      const existing = this.db
        .prepare(
          `SELECT id, namespace, slug, display_name, normalized_name, implied_tag_id, is_pinned, pinned_order
           FROM work_tag_definitions WHERE id = ?`
        )
        .get(tagId) as TagDefRow | undefined;
      if (!existing) {
        throw new WorkTagServiceError(404, 'WORK_TAG_NOT_FOUND', '标签不存在');
      }

      const nextNamespace = input.namespace ?? existing.namespace;
      const nextDisplayName = input.displayName ?? existing.display_name;
      const nextNormalizedName = normalizeWorkTagText(nextDisplayName);
      if (!nextNormalizedName) {
        throw new WorkTagServiceError(400, 'WORK_TAG_INVALID_NAME', '标签名称无效');
      }

      if (nextNamespace !== existing.namespace || nextNormalizedName !== existing.normalized_name) {
        const dup = this.db
          .prepare('SELECT id FROM work_tag_definitions WHERE namespace = ? AND normalized_name = ? AND id <> ?')
          .get(nextNamespace, nextNormalizedName, tagId) as { id: number } | undefined;
        if (dup) {
          throw new WorkTagServiceError(409, 'WORK_TAG_DUPLICATE', '同命名空间下已存在相同名称的标签');
        }
      }

      const nextImpliedTagId =
        input.impliedTagId !== undefined
          ? input.impliedTagId
          : existing.implied_tag_id !== null
            ? Number(existing.implied_tag_id)
            : null;
      this.assertImpliedTagAcyclic(tagId, nextImpliedTagId);

      const nextPinned = input.isPinned !== undefined ? (input.isPinned ? 1 : 0) : Number(existing.is_pinned);
      const nextPinnedOrder = input.pinnedOrder !== undefined ? input.pinnedOrder : Number(existing.pinned_order);
      const now = nowIso();

      this.db
        .prepare(
          `UPDATE work_tag_definitions
           SET namespace = ?, display_name = ?, normalized_name = ?, implied_tag_id = ?,
               is_pinned = ?, pinned_order = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          nextNamespace,
          nextDisplayName,
          nextNormalizedName,
          nextImpliedTagId,
          nextPinned,
          nextPinnedOrder,
          now,
          tagId
        );

      if (input.removeAliasIds && input.removeAliasIds.length > 0) {
        this.db
          .prepare(
            `DELETE FROM work_tag_aliases
             WHERE tag_id = ? AND id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`
          )
          .run(tagId, JSON.stringify(input.removeAliasIds));
      }

      if (input.addAliases && input.addAliases.length > 0) {
        for (const aliasEntry of input.addAliases) {
          const aliasText = typeof aliasEntry === 'string' ? aliasEntry : aliasEntry.alias;
          const matchMode: WorkTagMatchMode = typeof aliasEntry === 'string' ? 'auto' : aliasEntry.matchMode;
          const isEnabled = typeof aliasEntry === 'string' ? true : aliasEntry.isEnabled;
          const normalizedAlias = normalizeWorkTagText(aliasText);
          if (!normalizedAlias) {
            continue;
          }
          if (isRedundantDefaultSelfAlias(normalizedAlias, nextNormalizedName, matchMode, isEnabled)) {
            // Reset any existing self-override back to default auto-enabled by removing the redundant override row.
            this.db
              .prepare('DELETE FROM work_tag_aliases WHERE tag_id = ? AND normalized_alias = ?')
              .run(tagId, normalizedAlias);
            continue;
          }
          this.db
            .prepare(
              `INSERT INTO work_tag_aliases
               (tag_id, alias, normalized_alias, match_mode, is_enabled, source, created_at)
               VALUES (?, ?, ?, ?, ?, 'manual', ?)
               ON CONFLICT (tag_id, normalized_alias) DO UPDATE SET
                 match_mode = excluded.match_mode,
                 is_enabled = excluded.is_enabled`
            )
            .run(tagId, aliasText, normalizedAlias, matchMode, isEnabled ? 1 : 0, now);
        }
      }
    });

    return this.getDefinitionById(tagId)!;
  }

  updateAlias(tagId: number, aliasId: number, rawInput: unknown): WorkTagDefinitionSummary {
    const input = updateAliasSchema.parse(rawInput);

    this.runInTransaction(() => {
      const existing = this.db
        .prepare('SELECT id, tag_id, is_enabled, match_mode FROM work_tag_aliases WHERE id = ? AND tag_id = ?')
        .get(aliasId, tagId) as
        | { id: number; tag_id: number; is_enabled: number; match_mode: WorkTagMatchMode }
        | undefined;
      if (!existing) {
        throw new WorkTagServiceError(404, 'WORK_TAG_ALIAS_NOT_FOUND', '标签别名不存在');
      }

      const nextEnabled = input.isEnabled !== undefined ? (input.isEnabled ? 1 : 0) : Number(existing.is_enabled);
      const nextMatchMode = input.matchMode ?? existing.match_mode;
      this.db
        .prepare('UPDATE work_tag_aliases SET is_enabled = ?, match_mode = ? WHERE id = ? AND tag_id = ?')
        .run(nextEnabled, nextMatchMode, aliasId, tagId);
      this.db.prepare('UPDATE work_tag_definitions SET updated_at = ? WHERE id = ?').run(nowIso(), tagId);
    });

    return this.getDefinitionById(tagId)!;
  }

  mergeTags(
    sourceTagId: number,
    rawInput: unknown
  ): {
    merged: true;
    sourceTagId: number;
    targetTagId: number;
    migratedWorks: number;
    migratedAliases: number;
    updatedSmartCollections: number;
    targetTag: WorkTagDefinitionSummary;
  } {
    const input = mergeTagsSchema.parse(rawInput);
    const { targetTagId, keepSourceNameAsAlias } = input;
    if (sourceTagId === targetTagId) {
      throw new WorkTagServiceError(400, 'WORK_TAG_MERGE_SELF', '不能将标签合并到自身');
    }

    const stats = this.runInTransaction(() => {
      const source = this.db
        .prepare(
          `SELECT id, namespace, slug, display_name, normalized_name, implied_tag_id
           FROM work_tag_definitions WHERE id = ?`
        )
        .get(sourceTagId) as
        | {
            id: number;
            namespace: WorkTagNamespace;
            slug: string;
            display_name: string;
            normalized_name: string;
            implied_tag_id: number | null;
          }
        | undefined;
      if (!source) {
        throw new WorkTagServiceError(404, 'WORK_TAG_NOT_FOUND', '源标签不存在');
      }

      const target = this.db
        .prepare(
          `SELECT id, namespace, slug, display_name, normalized_name, implied_tag_id
           FROM work_tag_definitions WHERE id = ?`
        )
        .get(targetTagId) as
        | {
            id: number;
            namespace: WorkTagNamespace;
            slug: string;
            display_name: string;
            normalized_name: string;
            implied_tag_id: number | null;
          }
        | undefined;
      if (!target) {
        throw new WorkTagServiceError(404, 'WORK_TAG_NOT_FOUND', '目标标签不存在');
      }

      const targetParentId = target.implied_tag_id !== null ? Number(target.implied_tag_id) : null;
      const sourceChildren = this.db
        .prepare('SELECT id FROM work_tag_definitions WHERE implied_tag_id = ? AND id <> ?')
        .all(sourceTagId, targetTagId) as Array<{ id: number }>;

      if (sourceChildren.length > 0 && targetParentId !== null && targetParentId !== sourceTagId) {
        throw new WorkTagServiceError(
          409,
          'WORK_TAG_MERGE_IMPLIED_DEPTH',
          '无法合并：已有子标签推导指向源标签，且目标标签本身已设有推导父标签（推导关系仅支持单跳）'
        );
      }

      const now = nowIso();

      // 1. Re-point implied_tag_id safely (avoiding self-reference if target implied source).
      if (targetParentId === sourceTagId) {
        this.db
          .prepare('UPDATE work_tag_definitions SET implied_tag_id = NULL, updated_at = ? WHERE id = ?')
          .run(now, targetTagId);
      }
      if (sourceChildren.length > 0) {
        this.db
          .prepare('UPDATE work_tag_definitions SET implied_tag_id = ?, updated_at = ? WHERE implied_tag_id = ? AND id <> ?')
          .run(targetTagId, now, sourceTagId, targetTagId);
      }

      // 2. Merge work_tags using 4x4 priority matrix:
      //    manual active (4) > manual rejected (3) > rule_title/sidecar active (2) > rule_title/sidecar rejected (1).
      interface WorkTagRow {
        work_id: number;
        status: WorkTagStatus;
        source: WorkTagSource;
        confidence: number | null;
        rule_version: string | null;
        created_at: string;
      }
      const sourceWorkRows = this.db
        .prepare(
          `SELECT work_id, status, source, confidence, rule_version, created_at
           FROM work_tags WHERE tag_id = ?`
        )
        .all(sourceTagId) as unknown as WorkTagRow[];

      const targetWorkRows = this.db
        .prepare(
          `SELECT work_id, status, source, confidence, rule_version, created_at
           FROM work_tags WHERE tag_id = ?`
        )
        .all(targetTagId) as unknown as WorkTagRow[];
      const targetByWorkId = new Map<number, WorkTagRow>(
        targetWorkRows.map((row) => [Number(row.work_id), row])
      );

      const insertTargetWorkTag = this.db.prepare(
        `INSERT INTO work_tags (work_id, tag_id, status, source, confidence, rule_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const updateTargetWorkTag = this.db.prepare(
        `UPDATE work_tags
         SET status = ?, source = ?, confidence = ?, rule_version = ?, updated_at = ?
         WHERE work_id = ? AND tag_id = ?`
      );

      let migratedWorks = 0;
      for (const srcRow of sourceWorkRows) {
        const workId = Number(srcRow.work_id);
        const existingTarget = targetByWorkId.get(workId);
        if (!existingTarget) {
          insertTargetWorkTag.run(
            workId,
            targetTagId,
            srcRow.status,
            srcRow.source,
            srcRow.confidence,
            srcRow.rule_version,
            srcRow.created_at,
            now
          );
          migratedWorks += 1;
        } else {
          const srcRank = mergeWorkTagPriority(srcRow.source, srcRow.status);
          const tgtRank = mergeWorkTagPriority(existingTarget.source, existingTarget.status);
          if (srcRank > tgtRank) {
            updateTargetWorkTag.run(
              srcRow.status,
              srcRow.source,
              srcRow.confidence,
              srcRow.rule_version,
              now,
              workId,
              targetTagId
            );
            migratedWorks += 1;
          }
        }
      }
      this.db.prepare('DELETE FROM work_tags WHERE tag_id = ?').run(sourceTagId);

      // 3. Migrate aliases and optionally retain source display_name as alias on target.
      const sourceAliases = this.db
        .prepare(
          `SELECT alias, normalized_alias, match_mode, is_enabled, source, created_at
           FROM work_tag_aliases WHERE tag_id = ?`
        )
        .all(sourceTagId) as unknown as Array<{
        alias: string;
        normalized_alias: string;
        match_mode: WorkTagMatchMode;
        is_enabled: number;
        source: 'builtin' | 'manual';
        created_at: string;
      }>;

      const insertAlias = this.db.prepare(
        `INSERT OR IGNORE INTO work_tag_aliases
         (tag_id, alias, normalized_alias, match_mode, is_enabled, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      let migratedAliases = 0;
      for (const alias of sourceAliases) {
        if (alias.normalized_alias === target.normalized_name) {
          continue;
        }
        if (!keepSourceNameAsAlias && alias.normalized_alias === source.normalized_name) {
          continue;
        }
        const res = insertAlias.run(
          targetTagId,
          alias.alias,
          alias.normalized_alias,
          alias.match_mode,
          Number(alias.is_enabled),
          alias.source,
          alias.created_at
        );
        if (Number(res.changes) > 0) {
          migratedAliases += 1;
        }
      }
      if (keepSourceNameAsAlias && source.normalized_name !== target.normalized_name) {
        const res = insertAlias.run(
          targetTagId,
          source.display_name,
          source.normalized_name,
          'auto',
          1,
          'manual',
          now
        );
        if (Number(res.changes) > 0) {
          migratedAliases += 1;
        }
      }

      // 4. Forward-compatible atomic rewrite of `smart_collections.filter_json` if table exists.
      //    Fails closed (409 + full rollback) if JSON is invalid/non-object or if rewriting sourceTagId -> targetTagId
      //    creates a cross-array contradiction (targetTagId in tagExclude AND in tagAll/tagAny).
      let updatedSmartCollections = 0;
      if (tableExists(this.db, 'smart_collections')) {
        const smartRows = this.db
          .prepare('SELECT id, slug, name, filter_json FROM smart_collections')
          .all() as Array<{ id: number; slug: string; name: string; filter_json: string }>;
        const pendingUpdates: Array<{ id: number; filterJson: string }> = [];
        const conflictingCollections: Array<{ id: number; slug: string; name: string }> = [];

        for (const row of smartRows) {
          let rawParsed: unknown;
          try {
            rawParsed = JSON.parse(row.filter_json);
          } catch {
            throw new WorkTagServiceError(
              409,
              'WORK_TAG_IN_USE',
              `智能合集「${row.name}」规则无法解析，已中止合并`
            );
          }
          if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
            throw new WorkTagServiceError(
              409,
              'WORK_TAG_IN_USE',
              `智能合集「${row.name}」规则结构无效，已中止合并`
            );
          }
          const parsed = rawParsed as Record<string, unknown>;
          let modified = false;
          for (const key of ['tagAll', 'tagAny', 'tagExclude'] as const) {
            if (!Array.isArray(parsed[key])) {
              continue;
            }
            const rawArr = parsed[key] as unknown[];
            if (rawArr.some((value) => Number(value) === sourceTagId)) {
              const mapped = rawArr.map((value) => (Number(value) === sourceTagId ? targetTagId : value));
              const deduped: unknown[] = [];
              const seen = new Set<string>();
              for (const item of mapped) {
                const dedupKey = typeof item === 'number' ? `n:${item}` : `v:${String(item)}`;
                if (!seen.has(dedupKey)) {
                  seen.add(dedupKey);
                  deduped.push(item);
                }
              }
              parsed[key] = deduped;
              modified = true;
            }
          }
          if (modified) {
            const hasTargetIn = (arr: unknown): boolean =>
              Array.isArray(arr) && arr.some((value) => Number(value) === targetTagId);
            if (
              hasTargetIn(parsed.tagExclude) &&
              (hasTargetIn(parsed.tagAll) || hasTargetIn(parsed.tagAny))
            ) {
              conflictingCollections.push({ id: Number(row.id), slug: row.slug, name: row.name });
            } else {
              pendingUpdates.push({ id: Number(row.id), filterJson: JSON.stringify(parsed) });
            }
          }
        }

        if (conflictingCollections.length > 0) {
          throw new WorkTagServiceError(
            409,
            'WORK_TAG_MERGE_SMART_COLLECTION_CONFLICT',
            `无法合并：${conflictingCollections.length} 个智能合集在合并后会同时包含与排除目标标签，请先调整合集条件`,
            { smartCollections: conflictingCollections }
          );
        }

        for (const update of pendingUpdates) {
          this.db
            .prepare('UPDATE smart_collections SET filter_json = ?, updated_at = ? WHERE id = ?')
            .run(update.filterJson, now, update.id);
          updatedSmartCollections += 1;
        }
      }

      // 5. Remove merged source definition and touch target updated_at.
      this.db.prepare('DELETE FROM work_tag_definitions WHERE id = ?').run(sourceTagId);
      this.db.prepare('UPDATE work_tag_definitions SET updated_at = ? WHERE id = ?').run(now, targetTagId);

      return { migratedWorks, migratedAliases, updatedSmartCollections };
    });

    return {
      merged: true,
      sourceTagId,
      targetTagId,
      ...stats,
      targetTag: this.getDefinitionById(targetTagId)!
    };
  }

  deleteTag(tagId: number, options: { force?: boolean } = {}): { deleted: true; tagId: number } {
    this.runInTransaction(() => {
      const existing = this.db
        .prepare('SELECT id, display_name FROM work_tag_definitions WHERE id = ?')
        .get(tagId) as { id: number; display_name: string } | undefined;
      if (!existing) {
        throw new WorkTagServiceError(404, 'WORK_TAG_NOT_FOUND', '标签不存在');
      }

      // Forward-compatible protection for PR-3 smart_collections referencing this tagId.
      if (tableExists(this.db, 'smart_collections')) {
        const smartRows = this.db
          .prepare('SELECT id, slug, name, filter_json FROM smart_collections')
          .all() as Array<{ id: number; slug: string; name: string; filter_json: string }>;
        const referencing: Array<{ id: number; slug: string; name: string; parsed: Record<string, unknown> }> = [];
        for (const row of smartRows) {
          try {
            const parsed = JSON.parse(row.filter_json) as Record<string, unknown>;
            const refs = (['tagAll', 'tagAny', 'tagExclude'] as const).some(
              (key) => Array.isArray(parsed[key]) && (parsed[key] as unknown[]).some((value) => Number(value) === tagId)
            );
            if (refs) {
              referencing.push({ id: Number(row.id), slug: row.slug, name: row.name, parsed });
            }
          } catch {
            // Unparseable JSON fails closed unless forced.
            if (!options.force) {
              throw new WorkTagServiceError(
                409,
                'WORK_TAG_IN_USE',
                `智能合集「${row.name}」规则无法核对，暂不能删除该标签`
              );
            }
          }
        }
        if (referencing.length > 0) {
          if (!options.force) {
            throw new WorkTagServiceError(
              409,
              'WORK_TAG_IN_USE',
              `该标签正被 ${referencing.length} 个智能合集引用，请先调整合集条件或确认级联移除`,
              {
                smartCollections: referencing.map(({ id, slug, name }) => ({ id, slug, name }))
              }
            );
          }
          const now = nowIso();
          for (const item of referencing) {
            for (const key of ['tagAll', 'tagAny', 'tagExclude'] as const) {
              if (Array.isArray(item.parsed[key])) {
                item.parsed[key] = (item.parsed[key] as unknown[]).filter((value) => Number(value) !== tagId);
              }
            }
            this.db
              .prepare('UPDATE smart_collections SET filter_json = ?, updated_at = ? WHERE id = ?')
              .run(JSON.stringify(item.parsed), now, item.id);
          }
        }
      }

      this.db.prepare('DELETE FROM work_tag_definitions WHERE id = ?').run(tagId);
    });

    return { deleted: true, tagId };
  }

  attachTagsToWork(
    workId: number,
    rawInput: unknown
  ): {
    workId: number;
    attachedTagIds: number[];
    activeTags: WorkTagChip[];
    createdTag?: WorkTagDefinitionSummary;
  } {
    const input = attachTagsSchema.parse(rawInput);

    let createdTagId: number | null = null;
    const attachedTagIds = this.runInTransaction(() => {
      this.assertWorkAccessible(workId);
      const targetIds = new Set<number>(input.tagIds ?? []);

      if (input.createTag) {
        const normalizedName = normalizeWorkTagText(input.createTag.displayName);
        if (!normalizedName) {
          throw new WorkTagServiceError(400, 'WORK_TAG_INVALID_NAME', '标签名称无效');
        }
        const existing = this.db
          .prepare('SELECT id FROM work_tag_definitions WHERE namespace = ? AND normalized_name = ?')
          .get(input.createTag.namespace, normalizedName) as { id: number } | undefined;
        if (existing) {
          targetIds.add(Number(existing.id));
        } else {
          const created = this.createTag({
            namespace: input.createTag.namespace,
            displayName: input.createTag.displayName,
            isPinned: input.createTag.isPinned ?? false
          });
          createdTagId = created.id;
          targetIds.add(created.id);
        }
      }

      const idsList = [...targetIds];
      const existingDefs = this.db
        .prepare(
          `SELECT id FROM work_tag_definitions
           WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`
        )
        .all(JSON.stringify(idsList)) as Array<{ id: number }>;
      if (existingDefs.length !== idsList.length) {
        throw new WorkTagServiceError(404, 'WORK_TAG_NOT_FOUND', '部分指定标签不存在');
      }

      const now = nowIso();
      const upsertStmt = this.db.prepare(
        `INSERT INTO work_tags (work_id, tag_id, status, source, confidence, rule_version, created_at, updated_at)
         VALUES (?, ?, 'active', 'manual', NULL, NULL, ?, ?)
         ON CONFLICT (work_id, tag_id) DO UPDATE SET
           status = 'active',
           source = 'manual',
           confidence = NULL,
           rule_version = NULL,
           updated_at = excluded.updated_at`
      );
      for (const tagId of idsList) {
        upsertStmt.run(workId, tagId, now, now);
      }
      return idsList;
    });

    const { activeTags } = this.getTagsForWork(workId);
    const createdTag = createdTagId !== null ? (this.getDefinitionById(createdTagId) ?? undefined) : undefined;
    return {
      workId,
      attachedTagIds,
      activeTags,
      ...(createdTag ? { createdTag } : {})
    };
  }

  detachTagFromWork(
    workId: number,
    tagId: number,
    options: { rememberRejection?: boolean } = {}
  ): {
    workId: number;
    tagId: number;
    action: 'rejected' | 'deleted' | 'noop';
    activeTags: WorkTagChip[];
  } {
    const action = this.runInTransaction<'rejected' | 'deleted' | 'noop'>(() => {
      this.assertWorkAccessible(workId);
      const existing = this.db
        .prepare('SELECT status, source FROM work_tags WHERE work_id = ? AND tag_id = ?')
        .get(workId, tagId) as { status: WorkTagStatus; source: WorkTagSource } | undefined;
      if (!existing) {
        return 'noop';
      }
      if (existing.source !== 'manual' || options.rememberRejection === true) {
        this.db
          .prepare("UPDATE work_tags SET status = 'rejected', updated_at = ? WHERE work_id = ? AND tag_id = ?")
          .run(nowIso(), workId, tagId);
        return 'rejected';
      }
      this.db.prepare('DELETE FROM work_tags WHERE work_id = ? AND tag_id = ?').run(workId, tagId);
      return 'deleted';
    });

    const { activeTags } = this.getTagsForWork(workId);
    return { workId, tagId, action, activeTags };
  }

  private resolveTagIdentifiers(slugs?: readonly string[], ids?: readonly number[]): {
    resolvedIds: number[];
    hasUnknownSlug: boolean;
  } {
    const idSet = new Set<number>((ids ?? []).filter((id) => Number.isInteger(id) && id > 0));
    let hasUnknownSlug = false;
    const cleanSlugs = [...new Set((slugs ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean))];
    if (cleanSlugs.length > 0 && this.hasTables()) {
      const rows = this.db
        .prepare(
          `SELECT id, LOWER(slug) AS slugLc
           FROM work_tag_definitions
           WHERE LOWER(slug) IN (SELECT value FROM json_each(?))`
        )
        .all(JSON.stringify(cleanSlugs)) as Array<{ id: number; slugLc: string }>;
      const foundSlugs = new Set<string>();
      for (const row of rows) {
        idSet.add(Number(row.id));
        foundSlugs.add(row.slugLc);
      }
      for (const slug of cleanSlugs) {
        if (!foundSlugs.has(slug)) {
          hasUnknownSlug = true;
          break;
        }
      }
    } else if (cleanSlugs.length > 0) {
      hasUnknownSlug = true;
    }
    return { resolvedIds: [...idSet], hasUnknownSlug };
  }

  /**
   * Shared structured Work discovery compiler used by both `/api/feed/search` (Explore dual-mode)
   * and future Smart Collections. Evaluates strictly over visible non-removed works using
   * indexed `work_tags` lookups, zero-clone cached projections, and planner-safe video/media counts.
   */
  discoverVisiblePosts(filters: WorkDiscoveryFilterInput): WorkDiscoveryResult {
    const empty: WorkDiscoveryResult = { total: 0, orderedPostIds: [], allowedPostIds: new Set() };
    const projection = getVisibleWorkPostProjection(this.db);
    if (projection.workMeta.size === 0) {
      return empty;
    }

    const allTags = this.resolveTagIdentifiers(filters.tagSlugsAll, filters.tagIdsAll);
    if (allTags.hasUnknownSlug) {
      return empty;
    }
    const anyTags = this.resolveTagIdentifiers(filters.tagSlugsAny, filters.tagIdsAny);
    const requestedAny = (filters.tagSlugsAny?.length ?? 0) + (filters.tagIdsAny?.length ?? 0) > 0;
    if (requestedAny && anyTags.resolvedIds.length === 0) {
      return empty;
    }
    const excludeTags = this.resolveTagIdentifiers(filters.tagSlugsExclude, filters.tagIdsExclude);

    // Narrow workId candidates via indexed `work_tags` queries when tag filters are present.
    let candidateWorkIds: Set<number> | null = null;
    if (allTags.resolvedIds.length > 0) {
      if (!this.hasTables()) return empty;
      const rows = this.db
        .prepare(
          `SELECT work_id AS workId
           FROM work_tags
           WHERE status = 'active'
             AND tag_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
           GROUP BY work_id
           HAVING COUNT(DISTINCT tag_id) = ?`
        )
        .all(JSON.stringify(allTags.resolvedIds), allTags.resolvedIds.length) as Array<{ workId: number }>;
      candidateWorkIds = new Set(rows.map((r) => Number(r.workId)));
      if (candidateWorkIds.size === 0) return empty;
    }

    if (anyTags.resolvedIds.length > 0) {
      if (!this.hasTables()) return empty;
      const rows = this.db
        .prepare(
          `SELECT DISTINCT work_id AS workId
           FROM work_tags
           WHERE status = 'active'
             AND tag_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`
        )
        .all(JSON.stringify(anyTags.resolvedIds)) as Array<{ workId: number }>;
      const anySet = new Set(rows.map((r) => Number(r.workId)));
      if (anySet.size === 0) return empty;
      if (candidateWorkIds === null) {
        candidateWorkIds = anySet;
      } else {
        for (const wid of [...candidateWorkIds]) {
          if (!anySet.has(wid)) candidateWorkIds.delete(wid);
        }
        if (candidateWorkIds.size === 0) return empty;
      }
    }

    let excludedWorkIds: Set<number> | null = null;
    if (excludeTags.resolvedIds.length > 0 && this.hasTables()) {
      const rows = this.db
        .prepare(
          `SELECT DISTINCT work_id AS workId
           FROM work_tags
           WHERE status = 'active'
             AND tag_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`
        )
        .all(JSON.stringify(excludeTags.resolvedIds)) as Array<{ workId: number }>;
      excludedWorkIds = new Set(rows.map((r) => Number(r.workId)));
    }

    const labelFilterSet =
      filters.creatorGalleryLabels && filters.creatorGalleryLabels.length > 0
        ? new Set(filters.creatorGalleryLabels)
        : null;
    const creatorIdFilterSet =
      filters.creatorIds && filters.creatorIds.length > 0 ? new Set(filters.creatorIds) : null;
    const videoPostIds = filters.hasVideo !== undefined ? getVisibleVideoPostIds(this.db) : null;

    const matchedPostIds: number[] = [];
    const seenPostIds = new Set<number>();

    const iterateWorkIds: Iterable<number> = candidateWorkIds ?? projection.workMeta.keys();
    for (const workId of iterateWorkIds) {
      if (excludedWorkIds?.has(workId)) {
        continue;
      }
      const meta = projection.workMeta.get(workId);
      if (!meta) {
        continue;
      }
      if (filters.contentRating && meta.effectiveRating !== filters.contentRating) {
        continue;
      }
      if (filters.creatorPreference && meta.creatorPreference !== filters.creatorPreference) {
        continue;
      }
      if (creatorIdFilterSet && !creatorIdFilterSet.has(meta.creatorId)) {
        continue;
      }
      if (labelFilterSet && !meta.galleryLabels.some((label) => labelFilterSet.has(label))) {
        continue;
      }

      const primaryPostId = meta.primaryPostId;
      if (videoPostIds !== null && filters.hasVideo !== videoPostIds.has(primaryPostId)) {
        continue;
      }

      if (seenPostIds.has(primaryPostId)) {
        continue;
      }
      seenPostIds.add(primaryPostId);
      matchedPostIds.push(primaryPostId);
    }

    if (matchedPostIds.length === 0) {
      return empty;
    }

    if (filters.skipSort) {
      return {
        total: matchedPostIds.length,
        orderedPostIds: matchedPostIds,
        allowedPostIds: seenPostIds
      };
    }

    const sortBy = filters.sortBy ?? 'newest';
    if (sortBy === 'media_count_desc') {
      const mediaCounts = getVisibleMediaCountsByPostIds(this.db, matchedPostIds);
      matchedPostIds.sort(
        (a, b) =>
          (mediaCounts.get(b) ?? 0) - (mediaCounts.get(a) ?? 0) ||
          (projection.postSortTimestamp.get(b) ?? 0) - (projection.postSortTimestamp.get(a) ?? 0) ||
          b - a
      );
    } else if (sortBy === 'oldest') {
      matchedPostIds.sort(
        (a, b) =>
          (projection.postSortTimestamp.get(a) ?? 0) - (projection.postSortTimestamp.get(b) ?? 0) ||
          a - b
      );
    } else {
      matchedPostIds.sort(
        (a, b) =>
          (projection.postSortTimestamp.get(b) ?? 0) - (projection.postSortTimestamp.get(a) ?? 0) ||
          b - a
      );
    }

    return {
      total: matchedPostIds.length,
      orderedPostIds: matchedPostIds,
      allowedPostIds: seenPostIds
    };
  }
}

export const workTagService = new WorkTagService();
