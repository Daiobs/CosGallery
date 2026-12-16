import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { databaseManager } from '../db/database.js';
import { tableExists } from '../db/schema-compat.js';
import {
  WORK_TAG_NAMESPACES,
  normalizeWorkTagText,
  type WorkTagMatchMode,
  type WorkTagNamespace,
  type WorkTagSource,
  type WorkTagStatus
} from '../utils/work-tag-normalization.js';
import {
  BUILTIN_WORK_TAG_DICTIONARY,
  BUILTIN_WORK_TAG_DICTIONARY_VERSION
} from './work-tag-builtin-dictionary.js';
import {
  carryForwardWorkTagProjectionCaches,
  readProjectionCacheVersion
} from './work-tag-projection.js';
import {
  WORK_TAG_RULE_VERSION,
  compileWorkTagRuleIndex,
  extractWorkTitleTags,
  type ExtractedWorkTagMatch,
  type RuleEngineAliasInput,
  type RuleEngineTagDefinitionInput
} from './work-tag-rule-engine.js';

export const WORK_TAG_AUTO_SETTINGS_KEY = 'work_tags.auto_tag.settings.v1';

export interface WorkTagAutoTagSettings {
  autoTagOnIngest: boolean;
  dictionaryVersion: string;
  ruleVersion: string;
  builtinSeedCount: number;
}

export interface SeedBuiltinDictionaryResult {
  dictionaryVersion: string;
  createdTags: number;
  existingTags: number;
  createdAliases: number;
  skippedAliases: number;
  linkedImplications: number;
  totalBuiltinTags: number;
}

export interface AutoTagBreakdownSample {
  workId: number;
  creatorId: number;
  creatorName: string;
  displayTitle: string;
  matchedTerm: string;
  derivedFromSlug: string | null;
}

export interface AutoTagBreakdownItem {
  tagId: number;
  namespace: WorkTagNamespace;
  slug: string;
  displayName: string;
  newWorkCount: number;
  totalMatchedCount: number;
  sampleWorks: AutoTagBreakdownSample[];
}

export interface AutoTagWorkSample {
  workId: number;
  creatorId: number;
  creatorName: string;
  displayTitle: string;
  cleanedTitle: string;
  newTags: Array<{
    tagId: number;
    namespace: WorkTagNamespace;
    slug: string;
    displayName: string;
    confidence: number;
    matchedTerm: string;
    derivedFromSlug: string | null;
  }>;
}

export interface AutoTagPreviewResult {
  ruleVersion: string;
  dictionaryVersion: string;
  scannedWorks: number;
  matchedWorks: number;
  worksWithNewTags: number;
  totalNewAssignments: number;
  skippedAlreadyActive: number;
  skippedRejected: number;
  unmatchedWorks: number;
  countsByNamespace: Record<WorkTagNamespace, number>;
  tagBreakdown: AutoTagBreakdownItem[];
  workSamples: AutoTagWorkSample[];
  elapsedMs: number;
}

export interface AutoTagExecuteResult {
  ruleVersion: string;
  scannedWorks: number;
  worksUpdated: number;
  insertedCount: number;
  skippedAlreadyActive: number;
  skippedRejected: number;
  elapsedMs: number;
}

export interface AutoTagClearResult {
  deletedCount: number;
  includeRejected: boolean;
}

const positiveIntSchema = z.coerce.number().int().positive();
const namespaceSchema = z.enum(WORK_TAG_NAMESPACES);

const autoTagSettingsUpdateSchema = z
  .object({
    autoTagOnIngest: z.boolean()
  })
  .strict();

const autoTagScopeBaseFields = {
  creatorIds: z.array(positiveIntSchema).min(1).max(200).optional(),
  workIds: z.array(positiveIntSchema).min(1).max(500).optional(),
  namespaces: z.array(namespaceSchema).min(1).max(5).optional(),
  scope: z.enum(['all']).optional()
};

function refineAutoTagScope(
  value: {
    creatorIds?: number[];
    workIds?: number[];
    scope?: 'all';
  },
  ctx: z.RefinementCtx
): void {
  const hasEntityScope = Boolean(value.creatorIds?.length || value.workIds?.length);
  if (value.scope === 'all' && hasEntityScope) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Cannot combine scope="all" with creatorIds or workIds'
    });
  }
}

const autoTagExecuteSchema = z.object(autoTagScopeBaseFields).strict().superRefine(refineAutoTagScope);

const autoTagScopeSchema = z
  .object({
    ...autoTagScopeBaseFields,
    sampleLimit: z.coerce.number().int().min(1).max(200).optional().default(50)
  })
  .strict()
  .superRefine(refineAutoTagScope);

const autoTagClearSchema = z
  .object({
    creatorIds: z.array(positiveIntSchema).min(1).max(200).optional(),
    tagIds: z.array(positiveIntSchema).min(1).max(200).optional(),
    scope: z.enum(['all']).optional(),
    includeRejected: z.boolean().optional().default(false)
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasScopedFilter = Boolean(value.creatorIds?.length || value.tagIds?.length);
    if (value.scope === 'all' && hasScopedFilter) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cannot combine scope="all" with creatorIds or tagIds'
      });
      return;
    }
    if (!hasScopedFilter && value.scope !== 'all') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Must provide creatorIds/tagIds or explicit scope="all" to clear rule-generated tags'
      });
    }
  });

function nowIso(): string {
  return new Date().toISOString();
}

function emptyNamespaceCounts(): Record<WorkTagNamespace, number> {
  return {
    ip: 0,
    character: 0,
    costume: 0,
    theme: 0,
    general: 0
  };
}

export class WorkTagAutoTagService {
  constructor(private readonly getDb: () => DatabaseSync = () => databaseManager.connection) {}

  private get db(): DatabaseSync {
    return this.getDb();
  }

  private hasTagTables(db: DatabaseSync = this.db): boolean {
    return (
      tableExists(db, 'work_tag_definitions') &&
      tableExists(db, 'work_tag_aliases') &&
      tableExists(db, 'work_tags') &&
      tableExists(db, 'archive_catalog_works') &&
      tableExists(db, 'archive_catalog_creators')
    );
  }

  private runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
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

  getSettings(db: DatabaseSync = this.db): WorkTagAutoTagSettings {
    let autoTagOnIngest = true;
    if (tableExists(db, 'app_settings')) {
      const row = db
        .prepare('SELECT value FROM app_settings WHERE key = ?')
        .get(WORK_TAG_AUTO_SETTINGS_KEY) as { value: string } | undefined;
      if (row?.value) {
        try {
          const parsed = JSON.parse(row.value) as { autoTagOnIngest?: unknown };
          if (typeof parsed.autoTagOnIngest === 'boolean') {
            autoTagOnIngest = parsed.autoTagOnIngest;
          }
        } catch {
          autoTagOnIngest = true;
        }
      }
    }
    return {
      autoTagOnIngest,
      dictionaryVersion: BUILTIN_WORK_TAG_DICTIONARY_VERSION,
      ruleVersion: WORK_TAG_RULE_VERSION,
      builtinSeedCount: BUILTIN_WORK_TAG_DICTIONARY.length
    };
  }

  updateSettings(rawInput: unknown, db: DatabaseSync = this.db): WorkTagAutoTagSettings {
    const input = autoTagSettingsUpdateSchema.parse(rawInput);
    if (tableExists(db, 'app_settings')) {
      this.runInTransaction(db, () => {
        db.prepare(
          `INSERT INTO app_settings (key, value) VALUES (?, ?)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value`
        ).run(WORK_TAG_AUTO_SETTINGS_KEY, JSON.stringify({ autoTagOnIngest: input.autoTagOnIngest }));
      });
    }
    return this.getSettings(db);
  }

  /**
   * Idempotently seeds the sanitized public built-in dictionary.
   * Respects all existing user customizations:
   * - Never overwrites display_name, is_pinned, pinned_order, or existing implied_tag_id;
   * - Uses `INSERT OR IGNORE` on aliases so user-disabled aliases (`is_enabled=0`) or
   *   custom `match_mode` edits are NEVER reverted.
   */
  seedBuiltinDictionary(db: DatabaseSync = this.db): SeedBuiltinDictionaryResult {
    if (!this.hasTagTables(db)) {
      return {
        dictionaryVersion: BUILTIN_WORK_TAG_DICTIONARY_VERSION,
        createdTags: 0,
        existingTags: 0,
        createdAliases: 0,
        skippedAliases: 0,
        linkedImplications: 0,
        totalBuiltinTags: BUILTIN_WORK_TAG_DICTIONARY.length
      };
    }

    return this.runInTransaction(db, () => {
      const now = nowIso();
      let createdTags = 0;
      let existingTags = 0;
      let createdAliases = 0;
      let skippedAliases = 0;
      let linkedImplications = 0;

      const findBySlug = db.prepare(
        'SELECT id, normalized_name, implied_tag_id FROM work_tag_definitions WHERE slug = ?'
      );
      const findByNsName = db.prepare(
        'SELECT id, normalized_name, implied_tag_id FROM work_tag_definitions WHERE namespace = ? AND normalized_name = ?'
      );
      const insertDef = db.prepare(
        `INSERT INTO work_tag_definitions
         (namespace, slug, display_name, normalized_name, implied_tag_id, is_pinned, pinned_order, is_builtin, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, 1, ?, ?)`
      );

      const resolvedBySeedSlug = new Map<
        string,
        { id: number; normalizedName: string; impliedTagId: number | null }
      >();

      // Pass 1: ensure definitions exist without clobbering user customizations.
      for (const seed of BUILTIN_WORK_TAG_DICTIONARY) {
        const normalizedName = normalizeWorkTagText(seed.displayName);
        if (!normalizedName) {
          continue;
        }
        const bySlug = findBySlug.get(seed.slug) as
          | { id: number; normalized_name: string; implied_tag_id: number | null }
          | undefined;
        const existing =
          bySlug ??
          (findByNsName.get(seed.namespace, normalizedName) as
            | { id: number; normalized_name: string; implied_tag_id: number | null }
            | undefined);
        if (existing) {
          existingTags += 1;
          resolvedBySeedSlug.set(seed.slug, {
            id: Number(existing.id),
            normalizedName: existing.normalized_name,
            impliedTagId: existing.implied_tag_id !== null ? Number(existing.implied_tag_id) : null
          });
        } else {
          const res = insertDef.run(
            seed.namespace,
            seed.slug,
            seed.displayName,
            normalizedName,
            seed.isPinned ? 1 : 0,
            seed.pinnedOrder ?? 0,
            now,
            now
          );
          const createdId = Number(res.lastInsertRowid);
          createdTags += 1;
          resolvedBySeedSlug.set(seed.slug, {
            id: createdId,
            normalizedName,
            impliedTagId: null
          });
        }
      }

      // Pass 2: link single-hop `implied_tag_id` only when currently NULL and acyclic/single-hop safe.
      const checkParentHasParent = db.prepare(
        'SELECT implied_tag_id FROM work_tag_definitions WHERE id = ?'
      );
      const checkHasChildren = db.prepare(
        'SELECT 1 AS ok FROM work_tag_definitions WHERE implied_tag_id = ? LIMIT 1'
      );
      const updateImplied = db.prepare(
        'UPDATE work_tag_definitions SET implied_tag_id = ?, updated_at = ? WHERE id = ? AND implied_tag_id IS NULL'
      );

      for (const seed of BUILTIN_WORK_TAG_DICTIONARY) {
        if (!seed.impliedTagSlug) {
          continue;
        }
        const self = resolvedBySeedSlug.get(seed.slug);
        const parent = resolvedBySeedSlug.get(seed.impliedTagSlug);
        if (!self || !parent || self.id === parent.id || self.impliedTagId !== null) {
          continue;
        }
        const parentRow = checkParentHasParent.get(parent.id) as { implied_tag_id: number | null } | undefined;
        if (!parentRow || parentRow.implied_tag_id !== null) {
          continue;
        }
        const hasChild = checkHasChildren.get(self.id) as { ok?: number } | undefined;
        if (hasChild?.ok) {
          continue;
        }
        const updated = updateImplied.run(parent.id, now, self.id);
        if (Number(updated.changes) > 0) {
          linkedImplications += 1;
        }
      }

      // Pass 3: insert built-in aliases with ON CONFLICT DO NOTHING (preserves user disables & match_mode edits).
      const insertAlias = db.prepare(
        `INSERT OR IGNORE INTO work_tag_aliases
         (tag_id, alias, normalized_alias, match_mode, is_enabled, source, created_at)
         VALUES (?, ?, ?, ?, 1, 'builtin', ?)`
      );

      for (const seed of BUILTIN_WORK_TAG_DICTIONARY) {
        if (!seed.aliases || seed.aliases.length === 0) {
          continue;
        }
        const resolved = resolvedBySeedSlug.get(seed.slug);
        if (!resolved) {
          continue;
        }
        for (const aliasSeed of seed.aliases) {
          const normalizedAlias = normalizeWorkTagText(aliasSeed.alias);
          const matchMode = aliasSeed.matchMode ?? 'auto';
          if (!normalizedAlias || (normalizedAlias === resolved.normalizedName && matchMode === 'auto')) {
            skippedAliases += 1;
            continue;
          }
          const res = insertAlias.run(
            resolved.id,
            aliasSeed.alias,
            normalizedAlias,
            matchMode,
            now
          );
          if (Number(res.changes) > 0) {
            createdAliases += 1;
          } else {
            skippedAliases += 1;
          }
        }
      }

      return {
        dictionaryVersion: BUILTIN_WORK_TAG_DICTIONARY_VERSION,
        createdTags,
        existingTags,
        createdAliases,
        skippedAliases,
        linkedImplications,
        totalBuiltinTags: BUILTIN_WORK_TAG_DICTIONARY.length
      };
    });
  }

  private runRuleExtraction(
    db: DatabaseSync,
    scope: {
      creatorIds?: number[];
      workIds?: number[];
      namespaces?: WorkTagNamespace[];
    }
  ): {
    scannedWorks: number;
    matchedWorks: number;
    worksWithNewTags: number;
    skippedAlreadyActive: number;
    skippedRejected: number;
    unmatchedWorks: number;
    pendingByWork: Array<{
      workId: number;
      creatorId: number;
      creatorName: string;
      displayTitle: string;
      cleanedTitle: string;
      allMatches: ExtractedWorkTagMatch[];
      newMatches: ExtractedWorkTagMatch[];
    }>;
  } {
    if (!this.hasTagTables(db)) {
      return {
        scannedWorks: 0,
        matchedWorks: 0,
        worksWithNewTags: 0,
        skippedAlreadyActive: 0,
        skippedRejected: 0,
        unmatchedWorks: 0,
        pendingByWork: []
      };
    }

    const defRows = db
      .prepare(
        `SELECT id, namespace, slug, display_name AS displayName, normalized_name AS normalizedName, implied_tag_id AS impliedTagId
         FROM work_tag_definitions`
      )
      .all() as unknown as Array<{
      id: number;
      namespace: WorkTagNamespace;
      slug: string;
      displayName: string;
      normalizedName: string;
      impliedTagId: number | null;
    }>;

    if (defRows.length === 0) {
      return {
        scannedWorks: 0,
        matchedWorks: 0,
        worksWithNewTags: 0,
        skippedAlreadyActive: 0,
        skippedRejected: 0,
        unmatchedWorks: 0,
        pendingByWork: []
      };
    }

    const definitions: RuleEngineTagDefinitionInput[] = defRows.map((r) => ({
      id: Number(r.id),
      namespace: r.namespace,
      slug: r.slug,
      displayName: r.displayName,
      normalizedName: r.normalizedName,
      impliedTagId: r.impliedTagId !== null && r.impliedTagId !== undefined ? Number(r.impliedTagId) : null
    }));

    const aliasRows = db
      .prepare(
        `SELECT id, tag_id AS tagId, alias, normalized_alias AS normalizedAlias, match_mode AS matchMode, is_enabled AS isEnabled
         FROM work_tag_aliases`
      )
      .all() as unknown as Array<{
      id: number;
      tagId: number;
      alias: string;
      normalizedAlias: string;
      matchMode: WorkTagMatchMode;
      isEnabled: number;
    }>;
    const aliases: RuleEngineAliasInput[] = aliasRows.map((r) => ({
      id: Number(r.id),
      tagId: Number(r.tagId),
      alias: r.alias,
      normalizedAlias: r.normalizedAlias,
      matchMode: r.matchMode,
      isEnabled: Number(r.isEnabled) === 1
    }));

    const ruleIndex = compileWorkTagRuleIndex(definitions, aliases);

    // Defense-in-depth: never broaden an explicit empty filter array to the whole library.
    if (
      (scope.creatorIds !== undefined && scope.creatorIds.length === 0) ||
      (scope.workIds !== undefined && scope.workIds.length === 0) ||
      (scope.namespaces !== undefined && scope.namespaces.length === 0)
    ) {
      return {
        scannedWorks: 0,
        matchedWorks: 0,
        worksWithNewTags: 0,
        skippedAlreadyActive: 0,
        skippedRejected: 0,
        unmatchedWorks: 0,
        pendingByWork: []
      };
    }

    // Load scoped non-removed works + creator canonical name.
    const whereParts: string[] = [];
    const params: Array<string | number> = [];
    if (tableExists(db, 'work_removals')) {
      whereParts.push('NOT EXISTS (SELECT 1 FROM work_removals wr WHERE wr.work_id = w.id)');
    }
    if (scope.creatorIds && scope.creatorIds.length > 0) {
      whereParts.push('w.creator_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))');
      params.push(JSON.stringify(scope.creatorIds));
    }
    if (scope.workIds && scope.workIds.length > 0) {
      whereParts.push('w.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))');
      params.push(JSON.stringify(scope.workIds));
    }
    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';

    const workRows = db
      .prepare(
        `SELECT w.id AS workId, w.creator_id AS creatorId, w.display_title AS displayTitle, c.canonical_name AS creatorName
         FROM archive_catalog_works w
         INNER JOIN archive_catalog_creators c ON c.id = w.creator_id
         ${whereSql}
         ORDER BY w.id DESC`
      )
      .all(...params) as unknown as Array<{
      workId: number;
      creatorId: number;
      displayTitle: string;
      creatorName: string;
    }>;

    if (workRows.length === 0) {
      return {
        scannedWorks: 0,
        matchedWorks: 0,
        worksWithNewTags: 0,
        skippedAlreadyActive: 0,
        skippedRejected: 0,
        unmatchedWorks: 0,
        pendingByWork: []
      };
    }

    // Load creator canonical names + all creator aliases for boundary-aware all-position stripping.
    const creatorNamesByCreatorId = new Map<number, string[]>();
    for (const row of workRows) {
      const cid = Number(row.creatorId);
      if (!creatorNamesByCreatorId.has(cid)) {
        creatorNamesByCreatorId.set(cid, [row.creatorName]);
      }
    }
    if (tableExists(db, 'archive_catalog_creator_aliases')) {
      const creatorAliasRows =
        scope.creatorIds && scope.creatorIds.length > 0
          ? (db
              .prepare(
                `SELECT creator_id AS creatorId, alias
                 FROM archive_catalog_creator_aliases
                 WHERE creator_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`
              )
              .all(JSON.stringify(scope.creatorIds)) as unknown as Array<{ creatorId: number; alias: string }>)
          : (db
              .prepare('SELECT creator_id AS creatorId, alias FROM archive_catalog_creator_aliases')
              .all() as unknown as Array<{ creatorId: number; alias: string }>);
      for (const row of creatorAliasRows) {
        const list = creatorNamesByCreatorId.get(Number(row.creatorId));
        if (list && row.alias) {
          list.push(row.alias);
        }
      }
    }

    // Load existing work_tags (both active and rejected) for target works.
    const existingByWorkId = new Map<number, Map<number, { status: WorkTagStatus; source: WorkTagSource }>>();
    const existingRows =
      scope.workIds && scope.workIds.length > 0
        ? (db
            .prepare(
              `SELECT work_id AS workId, tag_id AS tagId, status, source
               FROM work_tags
               WHERE work_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`
            )
            .all(JSON.stringify(scope.workIds)) as unknown as Array<{
            workId: number;
            tagId: number;
            status: WorkTagStatus;
            source: WorkTagSource;
          }>)
        : (db
            .prepare('SELECT work_id AS workId, tag_id AS tagId, status, source FROM work_tags')
            .all() as unknown as Array<{
            workId: number;
            tagId: number;
            status: WorkTagStatus;
            source: WorkTagSource;
          }>);
    for (const row of existingRows) {
      const wid = Number(row.workId);
      let map = existingByWorkId.get(wid);
      if (!map) {
        map = new Map();
        existingByWorkId.set(wid, map);
      }
      map.set(Number(row.tagId), { status: row.status, source: row.source });
    }

    const allowedNamespaces =
      scope.namespaces && scope.namespaces.length > 0 ? new Set<WorkTagNamespace>(scope.namespaces) : undefined;

    let matchedWorks = 0;
    let worksWithNewTags = 0;
    let skippedAlreadyActive = 0;
    let skippedRejected = 0;
    let unmatchedWorks = 0;
    const pendingByWork: Array<{
      workId: number;
      creatorId: number;
      creatorName: string;
      displayTitle: string;
      cleanedTitle: string;
      allMatches: ExtractedWorkTagMatch[];
      newMatches: ExtractedWorkTagMatch[];
    }> = [];

    for (const row of workRows) {
      const workId = Number(row.workId);
      const creatorId = Number(row.creatorId);
      const creatorNames = creatorNamesByCreatorId.get(creatorId) ?? [row.creatorName];
      const extracted = extractWorkTitleTags(row.displayTitle, creatorNames, ruleIndex, {
        allowedNamespaces
      });

      if (extracted.matches.length === 0) {
        unmatchedWorks += 1;
        continue;
      }

      matchedWorks += 1;
      const existing = existingByWorkId.get(workId);
      const newMatches: ExtractedWorkTagMatch[] = [];

      for (const match of extracted.matches) {
        const prev = existing?.get(match.tagId);
        if (!prev) {
          newMatches.push(match);
        } else if (prev.status === 'rejected') {
          skippedRejected += 1;
        } else {
          skippedAlreadyActive += 1;
        }
      }

      if (newMatches.length > 0) {
        worksWithNewTags += 1;
      }
      pendingByWork.push({
        workId,
        creatorId,
        creatorName: row.creatorName,
        displayTitle: row.displayTitle,
        cleanedTitle: extracted.cleanedTitle,
        allMatches: extracted.matches,
        newMatches
      });
    }

    return {
      scannedWorks: workRows.length,
      matchedWorks,
      worksWithNewTags,
      skippedAlreadyActive,
      skippedRejected,
      unmatchedWorks,
      pendingByWork
    };
  }

  /**
   * Strictly read-only Dry-Run preview across all or scoped non-removed works.
   * Performs ZERO database writes.
   */
  previewAutoTag(rawInput: unknown = {}, db: DatabaseSync = this.db): AutoTagPreviewResult {
    const startMs = performance.now();
    const input = autoTagScopeSchema.parse(rawInput === undefined ? {} : rawInput);
    const extraction = this.runRuleExtraction(db, {
      creatorIds: input.creatorIds,
      workIds: input.workIds,
      namespaces: input.namespaces
    });

    const countsByNamespace = emptyNamespaceCounts();
    let totalNewAssignments = 0;

    const breakdownByTagId = new Map<number, AutoTagBreakdownItem>();
    const workSamples: AutoTagWorkSample[] = [];

    for (const entry of extraction.pendingByWork) {
      for (const match of entry.allMatches) {
        let bucket = breakdownByTagId.get(match.tagId);
        if (!bucket) {
          bucket = {
            tagId: match.tagId,
            namespace: match.namespace,
            slug: match.slug,
            displayName: match.displayName,
            newWorkCount: 0,
            totalMatchedCount: 0,
            sampleWorks: []
          };
          breakdownByTagId.set(match.tagId, bucket);
        }
        bucket.totalMatchedCount += 1;
      }

      if (entry.newMatches.length === 0) {
        continue;
      }

      for (const match of entry.newMatches) {
        totalNewAssignments += 1;
        countsByNamespace[match.namespace] += 1;
        const bucket = breakdownByTagId.get(match.tagId)!;
        bucket.newWorkCount += 1;
        if (bucket.sampleWorks.length < 3) {
          bucket.sampleWorks.push({
            workId: entry.workId,
            creatorId: entry.creatorId,
            creatorName: entry.creatorName,
            displayTitle: entry.displayTitle,
            matchedTerm: match.matchedTerm,
            derivedFromSlug: match.derivedFromSlug
          });
        }
      }

      if (workSamples.length < input.sampleLimit) {
        workSamples.push({
          workId: entry.workId,
          creatorId: entry.creatorId,
          creatorName: entry.creatorName,
          displayTitle: entry.displayTitle,
          cleanedTitle: entry.cleanedTitle,
          newTags: entry.newMatches.map((m) => ({
            tagId: m.tagId,
            namespace: m.namespace,
            slug: m.slug,
            displayName: m.displayName,
            confidence: m.confidence,
            matchedTerm: m.matchedTerm,
            derivedFromSlug: m.derivedFromSlug
          }))
        });
      }
    }

    const tagBreakdown = [...breakdownByTagId.values()]
      .sort(
        (a, b) =>
          b.newWorkCount - a.newWorkCount ||
          b.totalMatchedCount - a.totalMatchedCount ||
          a.tagId - b.tagId
      )
      .slice(0, 200);

    return {
      ruleVersion: WORK_TAG_RULE_VERSION,
      dictionaryVersion: BUILTIN_WORK_TAG_DICTIONARY_VERSION,
      scannedWorks: extraction.scannedWorks,
      matchedWorks: extraction.matchedWorks,
      worksWithNewTags: extraction.worksWithNewTags,
      totalNewAssignments,
      skippedAlreadyActive: extraction.skippedAlreadyActive,
      skippedRejected: extraction.skippedRejected,
      unmatchedWorks: extraction.unmatchedWorks,
      countsByNamespace,
      tagBreakdown,
      workSamples,
      elapsedMs: Number((performance.now() - startMs).toFixed(2))
    };
  }

  /**
   * Commits rule-extracted tags using `INSERT ... ON CONFLICT (work_id, tag_id) DO NOTHING`.
   * Guarantees manual tags are never overwritten and rejected tags are never resurrected.
   */
  executeAutoTag(rawInput: unknown = {}, db: DatabaseSync = this.db): AutoTagExecuteResult {
    const startMs = performance.now();
    const input = autoTagExecuteSchema.parse(rawInput === undefined ? {} : rawInput);
    const extraction = this.runRuleExtraction(db, {
      creatorIds: input.creatorIds,
      workIds: input.workIds,
      namespaces: input.namespaces
    });

    let worksUpdated = 0;
    let insertedCount = 0;

    if (extraction.worksWithNewTags > 0) {
      this.runInTransaction(db, () => {
        const now = nowIso();
        const insertStmt = db.prepare(
          `INSERT INTO work_tags (work_id, tag_id, status, source, confidence, rule_version, created_at, updated_at)
           VALUES (?, ?, 'active', 'rule_title', ?, ?, ?, ?)
           ON CONFLICT (work_id, tag_id) DO NOTHING`
        );
        for (const entry of extraction.pendingByWork) {
          if (entry.newMatches.length === 0) {
            continue;
          }
          let workInserted = 0;
          for (const match of entry.newMatches) {
            const res = insertStmt.run(
              entry.workId,
              match.tagId,
              match.confidence,
              WORK_TAG_RULE_VERSION,
              now,
              now
            );
            workInserted += Number(res.changes);
          }
          if (workInserted > 0) {
            worksUpdated += 1;
            insertedCount += workInserted;
          }
        }
      });
    }

    return {
      ruleVersion: WORK_TAG_RULE_VERSION,
      scannedWorks: extraction.scannedWorks,
      worksUpdated,
      insertedCount,
      skippedAlreadyActive: extraction.skippedAlreadyActive,
      skippedRejected: extraction.skippedRejected,
      elapsedMs: Number((performance.now() - startMs).toFixed(2))
    };
  }

  /**
   * Clears rule-generated tags (`source = 'rule_title'`) without ever touching `manual` tags.
   * By default preserves `status = 'rejected'` rejection memory so re-runs stay clean.
   */
  clearAutoTags(rawInput: unknown, db: DatabaseSync = this.db): AutoTagClearResult {
    const input = autoTagClearSchema.parse(rawInput);
    if (!this.hasTagTables(db)) {
      return { deletedCount: 0, includeRejected: input.includeRejected };
    }

    const whereParts: string[] = ["source = 'rule_title'"];
    const params: Array<string | number> = [];
    if (!input.includeRejected) {
      whereParts.push("status = 'active'");
    }
    if (input.tagIds && input.tagIds.length > 0) {
      whereParts.push('tag_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))');
      params.push(JSON.stringify(input.tagIds));
    }
    if (input.creatorIds && input.creatorIds.length > 0) {
      whereParts.push(
        'work_id IN (SELECT id FROM archive_catalog_works WHERE creator_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)))'
      );
      params.push(JSON.stringify(input.creatorIds));
    }

    const deletedCount = this.runInTransaction(db, () => {
      const res = db
        .prepare(`DELETE FROM work_tags WHERE ${whereParts.join(' AND ')}`)
        .run(...params);
      return Number(res.changes);
    });

    return {
      deletedCount,
      includeRejected: input.includeRejected
    };
  }

  /**
   * Non-blocking single-work ingest hook shared by both `local-folder-admission-service.ts`
   * (`state === 'completed'`) and `local-ingest-service.ts` (`status === 'ingested'`).
   * Strictly wrapped in `try/catch` so auto-tagging can NEVER fail or roll back an ingest.
   */
  tryAutoTagWorkOnIngest(db: DatabaseSync, workId: number | null | undefined): number {
    if (!Number.isInteger(workId) || Number(workId) <= 0) {
      return 0;
    }
    try {
      if (!this.hasTagTables(db)) {
        return 0;
      }
      if (!this.getSettings(db).autoTagOnIngest) {
        return 0;
      }
      const hasAnyDef = db
        .prepare('SELECT 1 AS ok FROM work_tag_definitions LIMIT 1')
        .get() as { ok?: number } | undefined;
      if (!hasAnyDef?.ok) {
        return 0;
      }
      const result = this.executeAutoTag({ workIds: [Number(workId)] }, db);
      return result.insertedCount;
    } catch (error) {
      console.warn(
        `[work-tags] Non-blocking auto-tag hook failed for work #${workId}:`,
        error instanceof Error ? error.message : String(error)
      );
      return 0;
    }
  }
}

export const workTagAutoTagService = new WorkTagAutoTagService();
