import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { schemaSql } from '../src/db/schema.js';
import {
  BUILTIN_WORK_TAG_DICTIONARY,
  BUILTIN_WORK_TAG_DICTIONARY_VERSION
} from '../src/services/work-tag-builtin-dictionary.js';
import {
  cleanTitleForRuleTagging,
  compileWorkTagRuleIndex,
  extractWorkTitleTags,
  isBareNumericTerm
} from '../src/services/work-tag-rule-engine.js';
import { WorkTagAutoTagService } from '../src/services/work-tag-auto-tag-service.js';
import { WorkTagService, WorkTagServiceError } from '../src/services/work-tag-service.js';
import { normalizeWorkTagText, type WorkTagSource, type WorkTagStatus } from '../src/utils/work-tag-normalization.js';
import { requestTestApp } from './http-test-utils.js';

function seedSyntheticAutoTagDb(db: DatabaseSync) {
  const now = '2026-12-15T00:00:00.000Z';

  db.prepare(
    `INSERT INTO archive_catalog_creators
     (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, effective_rating, preference, is_active, created_at, updated_at)
     VALUES
     (1, 'Synth Maid Studio', 'synthmaidstudio', 'manual', 's-1', 'R15', 'liked', 1, ?, ?),
     (2, 'Synth Cosmos Lab', 'synthcosmoslab', 'manual', 's-2', 'R18', 'kept', 1, ?, ?)`
  ).run(now, now, now, now);

  db.prepare(
    `INSERT INTO archive_catalog_creator_aliases (creator_id, alias, normalized_alias, source, created_at)
     VALUES (1, 'Maid Studio Alias', 'maidstudioalias', 'manual', ?)`
  ).run(now);

  db.prepare(
    `INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy, content_rating, created_at, updated_at)
     VALUES
     (101, 1, 'Synth Maid Studio NO.012 原神 雷电将军 旗袍 [42P1V-512M]', 'auto', NULL, ?, ?),
     (102, 1, 'NO.013 Maid Studio Alias 崩铁 黑天鹅 礼服 2026.05.01', 'auto', NULL, ?, ?),
     (103, 2, 'NO.014 鬼灭之刃 Demon Slayer 蝴蝶忍', 'auto', NULL, ?, ?),
     (104, 2, 'NO.015 能天使 OL制服 Collection Solo', 'auto', NULL, ?, ?),
     (105, 2, 'NO.016 纯风景无标签标题 DL版写真集', 'auto', NULL, ?, ?)`
  ).run(now, now, now, now, now, now, now, now, now, now);
}

describe('Wave 1B PR-2: Auto-tagging engine, sanitized dictionary, alias/merge & ingest hooks', () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('validates built-in dictionary invariants and idempotent non-destructive seeding', () => {
    const slugSet = new Set<string>();
    const nsNameSet = new Set<string>();

    for (const seed of BUILTIN_WORK_TAG_DICTIONARY) {
      expect(slugSet.has(seed.slug), `duplicate slug: ${seed.slug}`).toBe(false);
      slugSet.add(seed.slug);
      expect(seed.slug.startsWith(`${seed.namespace}:`), `slug namespace prefix: ${seed.slug}`).toBe(true);

      const norm = normalizeWorkTagText(seed.displayName);
      expect(norm.length).toBeGreaterThanOrEqual(2);
      expect(isBareNumericTerm(norm), `bare numeric displayName: ${seed.displayName}`).toBe(false);
      const nsKey = `${seed.namespace}\0${norm}`;
      expect(nsNameSet.has(nsKey), `duplicate (ns, name): ${nsKey}`).toBe(false);
      nsNameSet.add(nsKey);

      for (const alias of seed.aliases ?? []) {
        const aliasNorm = normalizeWorkTagText(alias.alias);
        expect(aliasNorm.length).toBeGreaterThan(0);
        expect(isBareNumericTerm(aliasNorm), `bare numeric alias: ${alias.alias}`).toBe(false);
        expect(aliasNorm, `alias duplicates displayName on ${seed.slug}`).not.toBe(norm);
      }
    }

    // All impliedTagSlug targets exist and are strictly single-hop (parent has no impliedTagSlug).
    const bySlug = new Map(BUILTIN_WORK_TAG_DICTIONARY.map((s) => [s.slug, s]));
    for (const seed of BUILTIN_WORK_TAG_DICTIONARY) {
      if (!seed.impliedTagSlug) continue;
      const parent = bySlug.get(seed.impliedTagSlug);
      expect(parent, `missing impliedTagSlug ${seed.impliedTagSlug} on ${seed.slug}`).toBeDefined();
      expect(parent!.impliedTagSlug, `2-hop implied chain on ${seed.slug}`).toBeUndefined();
    }

    // Seed idempotency & user customization preservation.
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      const autoService = new WorkTagAutoTagService(() => db);
      const tagService = new WorkTagService(() => db);

      const first = autoService.seedBuiltinDictionary();
      expect(first.dictionaryVersion).toBe(BUILTIN_WORK_TAG_DICTIONARY_VERSION);
      expect(first.createdTags).toBe(BUILTIN_WORK_TAG_DICTIONARY.length);
      expect(first.existingTags).toBe(0);
      expect(first.createdAliases).toBeGreaterThan(100);
      expect(first.linkedImplications).toBeGreaterThan(50);

      // Simulate user customization: disable an alias, change match_mode, and toggle pin.
      const maid = tagService.listDefinitions().items.find((t) => t.slug === 'costume:maid')!;
      const maidAlias = maid.aliases[0]!;
      tagService.updateAlias(maid.id, maidAlias.id, { isEnabled: false, matchMode: 'search_only' });
      tagService.updateTag(maid.id, { isPinned: false });

      // Re-seeding MUST be idempotent and MUST NOT overwrite user customizations.
      const second = autoService.seedBuiltinDictionary();
      expect(second.createdTags).toBe(0);
      expect(second.createdAliases).toBe(0);
      expect(second.linkedImplications).toBe(0);
      expect(second.existingTags).toBe(BUILTIN_WORK_TAG_DICTIONARY.length);

      const maidAfter = tagService.listDefinitions().items.find((t) => t.slug === 'costume:maid')!;
      expect(maidAfter.isPinned).toBe(false);
      const aliasAfter = maidAfter.aliases.find((a) => a.id === maidAlias.id)!;
      expect(aliasAfter.isEnabled).toBe(false);
      expect(aliasAfter.matchMode).toBe('search_only');
    } finally {
      db.close();
    }
  });

  it('enforces 4-phase rule precision: creator/alias stripping, ASCII boundaries, requires_ip gating, derived IP, and multi-occurrence span masking', () => {
    // 1. Creator canonical + alias stripping at any position (start / middle / end) with boundary awareness
    expect(
      cleanTitleForRuleTagging('NO.012 Synth   Maid Studio - 旗袍 [42P1V-512M]', ['Synth Maid Studio'])
    ).toBe('- 旗袍');
    expect(
      cleanTitleForRuleTagging('旗袍摄影 - Maid Studio Alias (2026-05-01)', ['Synth Maid Studio', 'Maid Studio Alias'])
    ).toBe('旗袍摄影 -');
    // Boundary-aware ASCII stripping does not eat substrings inside longer English words
    expect(cleanTitleForRuleTagging('Starlight Collection', ['Star'])).toBe('starlight collection');

    // 2. Compile synthetic dictionary covering all 4 phases & guardrails
    const index = compileWorkTagRuleIndex(
      [
        { id: 1, namespace: 'ip', slug: 'ip:hsr', displayName: '崩坏：星穹铁道', normalizedName: '崩坏：星穹铁道', impliedTagId: null },
        { id: 2, namespace: 'ip', slug: 'ip:demon-slayer', displayName: '鬼灭之刃', normalizedName: '鬼灭之刃', impliedTagId: null },
        { id: 3, namespace: 'ip', slug: 'ip:arknights', displayName: '明日方舟', normalizedName: '明日方舟', impliedTagId: null },
        { id: 10, namespace: 'character', slug: 'character:kafka', displayName: '卡芙卡', normalizedName: '卡芙卡', impliedTagId: 1 },
        { id: 11, namespace: 'character', slug: 'character:black-swan', displayName: '黑天鹅 (星穹铁道)', normalizedName: '黑天鹅 (星穹铁道)', impliedTagId: 1 },
        { id: 12, namespace: 'character', slug: 'character:exusiai', displayName: '能天使', normalizedName: '能天使', impliedTagId: 3 },
        { id: 20, namespace: 'costume', slug: 'costume:ol', displayName: 'OL制服', normalizedName: 'ol制服', impliedTagId: null },
        { id: 21, namespace: 'costume', slug: 'costume:maid', displayName: '女仆装', normalizedName: '女仆装', impliedTagId: null },
        { id: 30, namespace: 'theme', slug: 'theme:succubus', displayName: '魅魔', normalizedName: '魅魔', impliedTagId: null },
        { id: 31, namespace: 'theme', slug: 'theme:angel', displayName: '天使', normalizedName: '天使', impliedTagId: null }
      ],
      [
        { id: 101, tagId: 1, alias: '崩铁', normalizedAlias: '崩铁', matchMode: 'auto', isEnabled: true },
        { id: 102, tagId: 2, alias: 'Demon Slayer', normalizedAlias: 'demon slayer', matchMode: 'auto', isEnabled: true },
        { id: 103, tagId: 11, alias: '黑天鹅', normalizedAlias: '黑天鹅', matchMode: 'requires_ip', isEnabled: true },
        { id: 104, tagId: 20, alias: 'OL', normalizedAlias: 'ol', matchMode: 'auto', isEnabled: true },
        { id: 105, tagId: 21, alias: '999', normalizedAlias: '999', matchMode: 'auto', isEnabled: true }, // bare numeric -> ignored
        { id: 106, tagId: 21, alias: 'Meido', normalizedAlias: 'meido', matchMode: 'search_only', isEnabled: true }, // search_only -> ignored
        { id: 107, tagId: 21, alias: '女仆', normalizedAlias: '女仆', matchMode: 'auto', isEnabled: false }, // disabled -> ignored
        { id: 108, tagId: 30, alias: 'Demon', normalizedAlias: 'demon', matchMode: 'auto', isEnabled: true }
      ]
    );

    // Phase 2b requires_ip blocked without IP
    const swanNoIp = extractWorkTitleTags('黑天鹅 芭蕾写真', [], index);
    expect(swanNoIp.matches.map((m) => m.slug)).toEqual([]);

    // Phase 2b requires_ip unlocked by DIRECT IP
    const swanDirectIp = extractWorkTitleTags('崩铁 黑天鹅', [], index);
    expect(swanDirectIp.matches.map((m) => m.slug).sort()).toEqual(['character:black-swan', 'ip:hsr']);

    // Phase 2b requires_ip unlocked by DERIVED IP from Phase 2a unambiguous character in same title
    const swanDerivedIp = extractWorkTitleTags('卡芙卡 与 黑天鹅 双人', [], index);
    expect(swanDerivedIp.matches.map((m) => m.slug).sort()).toEqual([
      'character:black-swan',
      'character:kafka',
      'ip:hsr'
    ]);
    expect(swanDerivedIp.matches.find((m) => m.slug === 'ip:hsr')?.derivedFromSlug).toBe('character:kafka');

    // Phase 3 span masking: bilingual IP ("鬼灭之刃 Demon Slayer") masks BOTH occurrences so "Demon" does NOT hit theme:succubus
    const demonSlayer = extractWorkTitleTags('鬼灭之刃 Demon Slayer 外拍', [], index);
    expect(demonSlayer.matches.map((m) => m.slug)).toEqual(['ip:demon-slayer']);

    // Phase 3 span masking: character "能天使" masks span so "天使" does NOT hit theme:angel; derives ip:arknights
    const exusiai = extractWorkTitleTags('能天使 能天使 现场', [], index);
    expect(exusiai.matches.map((m) => m.slug).sort()).toEqual(['character:exusiai', 'ip:arknights']);

    // ASCII word boundaries: "OL" does NOT match "Collection", "Solo", "Idol", "Color", but DOES match standalone "OL"
    expect(extractWorkTitleTags('Photo Collection Solo Idol Color', [], index).matches).toEqual([]);
    expect(extractWorkTitleTags('Office OL Photo', [], index).matches.map((m) => m.slug)).toEqual(['costume:ol']);

    // Bare numeric alias, search_only alias, disabled alias are all ignored
    expect(extractWorkTitleTags('999 Meido 女仆', [], index).matches).toEqual([]);

    // Creator name containing "女仆装" is stripped before matching so it does not falsely tag costume:maid
    const creatorStripped = extractWorkTitleTags('女仆装工作室 原创风车摄影', ['女仆装工作室'], index);
    expect(creatorStripped.matches).toEqual([]);
  });

  it('runs strictly read-only Dry-Run, safe ON CONFLICT DO NOTHING execution, reversible clear, and non-blocking ingest hook', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedSyntheticAutoTagDb(db);
      const autoService = new WorkTagAutoTagService(() => db);
      const tagService = new WorkTagService(() => db);

      autoService.seedBuiltinDictionary();

      // Pre-seed: manual tag on work 101 (costume:qipao) and rejected rule_title tag on work 101 (character:raiden-shogun)
      const allDefs = tagService.listDefinitions().items;
      const qipao = allDefs.find((t) => t.slug === 'costume:qipao')!;
      const raiden = allDefs.find((t) => t.slug === 'character:raiden-shogun')!;
      const maid = allDefs.find((t) => t.slug === 'costume:maid')!;
      const ol = allDefs.find((t) => t.slug === 'costume:ol')!;

      tagService.attachTagsToWork(101, { tagIds: [qipao.id] });
      db.prepare(
        `INSERT INTO work_tags (work_id, tag_id, status, source, confidence, rule_version)
         VALUES (101, ?, 'rejected', 'rule_title', 0.92, 'rule_title:old')`
      ).run(raiden.id);

      // 1. Dry-Run Preview MUST NOT write any row to work_tags
      const countBefore = (db.prepare('SELECT COUNT(*) AS cnt FROM work_tags').get() as { cnt: number }).cnt;
      const preview = autoService.previewAutoTag({});
      const countAfterPreview = (db.prepare('SELECT COUNT(*) AS cnt FROM work_tags').get() as { cnt: number }).cnt;
      expect(countAfterPreview).toBe(countBefore);
      expect(preview.scannedWorks).toBe(5);
      expect(preview.unmatchedWorks).toBe(1); // work 105 has no matching keywords
      expect(preview.skippedAlreadyActive).toBe(1); // qipao on work 101
      expect(preview.skippedRejected).toBe(1); // raiden on work 101
      expect(preview.totalNewAssignments).toBeGreaterThan(0);

      // Creator name "Synth Maid Studio" / "Maid Studio Alias" stripped -> costume:maid MUST NOT appear in breakdown
      expect(preview.tagBreakdown.find((b) => b.tagId === maid.id)).toBeUndefined();
      // Bilingual "鬼灭之刃 Demon Slayer" -> theme:succubus MUST NOT appear
      expect(preview.tagBreakdown.find((b) => b.slug === 'theme:succubus')).toBeUndefined();
      // "能天使" -> theme:angel MUST NOT appear
      expect(preview.tagBreakdown.find((b) => b.slug === 'theme:angel')).toBeUndefined();
      // "OL制服" on work 104 matches costume:ol
      expect(preview.tagBreakdown.find((b) => b.tagId === ol.id)?.newWorkCount).toBe(1);

      // 2. Execute Auto-Tag commits new assignments, preserves manual tag, never resurrects rejected tag
      const exec = autoService.executeAutoTag({});
      expect(exec.insertedCount).toBe(preview.totalNewAssignments);
      expect(exec.skippedAlreadyActive).toBe(1);
      expect(exec.skippedRejected).toBe(1);

      // Work 101: qipao remains source='manual'; raiden remains status='rejected'
      const work101Tags = tagService.getTagsForWork(101, { includeRejected: true, includeAdminFields: true });
      expect(work101Tags.activeTags.find((t) => t.id === qipao.id)?.source).toBe('manual');
      expect(work101Tags.activeTags.find((t) => t.id === raiden.id)).toBeUndefined();
      expect(work101Tags.rejectedTags?.map((t) => t.id)).toEqual([raiden.id]);

      // Re-running execute immediately is a 0-insert no-op
      const exec2 = autoService.executeAutoTag({});
      expect(exec2.insertedCount).toBe(0);

      // 3. Clear Auto-Tags deletes ONLY source='rule_title' & preserves manual AND rejected by default
      const cleared = autoService.clearAutoTags({});
      expect(cleared.deletedCount).toBe(exec.insertedCount);
      expect(cleared.includeRejected).toBe(false);
      const afterClear = tagService.getTagsForWork(101, { includeRejected: true, includeAdminFields: true });
      expect(afterClear.activeTags.map((t) => t.id)).toEqual([qipao.id]);
      expect(afterClear.rejectedTags?.map((t) => t.id)).toEqual([raiden.id]);

      // Clear with includeRejected: true removes the rejected rule_title row too, still keeping manual
      const clearedAll = autoService.clearAutoTags({ includeRejected: true });
      expect(clearedAll.deletedCount).toBe(1);
      const afterClearAll = tagService.getTagsForWork(101, { includeRejected: true });
      expect(afterClearAll.activeTags.map((t) => t.id)).toEqual([qipao.id]);
      expect(afterClearAll.rejectedTags).toEqual([]);

      // 4. Settings + non-blocking ingest hook (`tryAutoTagWorkOnIngest`)
      expect(autoService.getSettings().autoTagOnIngest).toBe(true);
      const taggedOnIngest = autoService.tryAutoTagWorkOnIngest(db, 104);
      expect(taggedOnIngest).toBeGreaterThanOrEqual(3); // 能天使 + 明日方舟(derived) + OL制服

      autoService.updateSettings({ autoTagOnIngest: false });
      expect(autoService.getSettings().autoTagOnIngest).toBe(false);
      expect(autoService.tryAutoTagWorkOnIngest(db, 103)).toBe(0);

      // Failure isolation: even if executeAutoTag throws unexpectedly, tryAutoTagWorkOnIngest MUST swallow and return 0
      autoService.updateSettings({ autoTagOnIngest: true });
      vi.spyOn(autoService, 'executeAutoTag').mockImplementationOnce(() => {
        throw new Error('simulated failure');
      });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(autoService.tryAutoTagWorkOnIngest(db, 103)).toBe(0);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  it('enforces full 4x4 conflict priority matrix, alias migration, single-hop depth guard, and smart_collections atomic rewrite on mergeTags', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      const now = '2026-12-15T00:00:00.000Z';
      db.prepare(
        `INSERT INTO archive_catalog_creators
         (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, is_active, created_at, updated_at)
         VALUES (1, 'Merge Test Creator', 'mergetestcreator', 'manual', 'm-1', 1, ?, ?)`
      ).run(now, now);

      // Create 17 synthetic works: 16 for the complete 4x4 conflict matrix + 1 source-only work
      const insertWork = db.prepare(
        `INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy, created_at, updated_at)
         VALUES (?, 1, ?, 'manual', ?, ?)`
      );
      for (let i = 1; i <= 17; i += 1) {
        insertWork.run(2000 + i, `Synthetic Matrix Work ${i}`, now, now);
      }

      const service = new WorkTagService(() => db);
      const sourceTag = service.createTag({
        namespace: 'costume',
        displayName: 'Source Outfit',
        aliases: ['SrcAliasA', { alias: 'SrcAliasB', matchMode: 'search_only' }]
      });
      const targetTag = service.createTag({
        namespace: 'costume',
        displayName: 'Target Outfit',
        aliases: ['SrcAliasA'] // duplicate alias should be ignored cleanly
      });

      const combos: Array<{ source: WorkTagSource; status: WorkTagStatus; rank: number }> = [
        { source: 'manual', status: 'active', rank: 4 },
        { source: 'manual', status: 'rejected', rank: 3 },
        { source: 'rule_title', status: 'active', rank: 2 },
        { source: 'rule_title', status: 'rejected', rank: 1 }
      ];

      const insertWt = db.prepare(
        `INSERT INTO work_tags (work_id, tag_id, status, source, confidence, rule_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );

      let workCursor = 2001;
      const expectedWinners = new Map<number, { source: WorkTagSource; status: WorkTagStatus }>();
      for (const srcCombo of combos) {
        for (const tgtCombo of combos) {
          const wid = workCursor++;
          insertWt.run(wid, sourceTag.id, srcCombo.status, srcCombo.source, srcCombo.source === 'rule_title' ? 0.85 : null, null, now, now);
          insertWt.run(wid, targetTag.id, tgtCombo.status, tgtCombo.source, tgtCombo.source === 'rule_title' ? 0.85 : null, null, now, now);
          expectedWinners.set(
            wid,
            srcCombo.rank > tgtCombo.rank
              ? { source: srcCombo.source, status: srcCombo.status }
              : { source: tgtCombo.source, status: tgtCombo.status }
          );
        }
      }
      // Work 2017 only has sourceTag
      insertWt.run(2017, sourceTag.id, 'active', 'rule_title', 0.85, 'v1', now, now);

      // Forward-compatible PR-3 smart_collections table
      db.exec(`
        CREATE TABLE smart_collections (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          slug TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          filter_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      db.prepare(
        `INSERT INTO smart_collections (slug, name, filter_json, updated_at)
         VALUES ('sc-1', 'Smart Test', ?, ?)`
      ).run(
        JSON.stringify({
          tagAll: [sourceTag.id, targetTag.id],
          tagAny: [sourceTag.id],
          tagExclude: [sourceTag.id, 9999]
        }),
        now
      );

      const merged = service.mergeTags(sourceTag.id, {
        targetTagId: targetTag.id,
        keepSourceNameAsAlias: true
      });
      expect(merged.merged).toBe(true);
      expect(merged.updatedSmartCollections).toBe(1);
      // 6 pairs where srcRank > tgtRank + 1 source-only work = 7 migratedWorks
      expect(merged.migratedWorks).toBe(7);
      // SrcAliasB + 'Source Outfit' retained as alias (SrcAliasA deduplicated) = 2
      expect(merged.migratedAliases).toBe(2);

      // Verify all 16 conflict cells resolved strictly by 4x4 priority
      for (const [wid, expected] of expectedWinners) {
        const row = db
          .prepare('SELECT source, status FROM work_tags WHERE work_id = ? AND tag_id = ?')
          .get(wid, targetTag.id) as { source: WorkTagSource; status: WorkTagStatus };
        expect(row, `matrix cell workId=${wid}`).toEqual(expected);
      }
      // Source-only work migrated cleanly
      const migratedOnly = db
        .prepare('SELECT source, status FROM work_tags WHERE work_id = 2017 AND tag_id = ?')
        .get(targetTag.id) as { source: string; status: string };
      expect(migratedOnly).toEqual({ source: 'rule_title', status: 'active' });

      // Source definition deleted; target holds migrated aliases & source displayName as alias
      expect(service.getDefinitionById(sourceTag.id)).toBeNull();
      const targetAliasNames = merged.targetTag.aliases.map((a) => a.alias).sort();
      expect(targetAliasNames).toEqual(['Source Outfit', 'SrcAliasA', 'SrcAliasB']);

      // smart_collections filter_json rewritten and deduplicated atomically
      const smartRow = db
        .prepare("SELECT filter_json FROM smart_collections WHERE slug = 'sc-1'")
        .get() as { filter_json: string };
      expect(JSON.parse(smartRow.filter_json)).toEqual({
        tagAll: [targetTag.id],
        tagAny: [targetTag.id],
        tagExclude: [targetTag.id, 9999]
      });

      // Single-hop implied_tag_id depth guard on merge:
      // childA -> ipSrc; targetWithParent -> ipOther => merging ipSrc into targetWithParent MUST fail 409!
      const ipSrc = service.createTag({ namespace: 'ip', displayName: 'IP Source' });
      const ipOther = service.createTag({ namespace: 'ip', displayName: 'IP Other' });
      const childA = service.createTag({ namespace: 'character', displayName: 'Char Child A', impliedTagId: ipSrc.id });
      const targetWithParent = service.createTag({
        namespace: 'character',
        displayName: 'Char Target With Parent',
        impliedTagId: ipOther.id
      });
      try {
        service.mergeTags(ipSrc.id, { targetTagId: targetWithParent.id });
        expect.unreachable('Expected WORK_TAG_MERGE_IMPLIED_DEPTH');
      } catch (error) {
        expect(error).toBeInstanceOf(WorkTagServiceError);
        expect((error as WorkTagServiceError).status).toBe(409);
        expect((error as WorkTagServiceError).code).toBe('WORK_TAG_MERGE_IMPLIED_DEPTH');
      }
      // Atomic rollback: ipSrc and childA->ipSrc remain intact
      expect(service.getDefinitionById(ipSrc.id)).not.toBeNull();
      expect(service.getDefinitionById(childA.id)?.impliedTagId).toBe(ipSrc.id);

      // Self-implication cleanup: targetChild implies ipSrc, and childA also implies ipSrc.
      // Merging ipSrc -> targetChild clears targetChild.impliedTagId to NULL and re-points childA -> targetChild (single-hop).
      const targetChild = service.createTag({
        namespace: 'character',
        displayName: 'Target Implies Source',
        impliedTagId: ipSrc.id
      });
      const selfClean = service.mergeTags(ipSrc.id, { targetTagId: targetChild.id, keepSourceNameAsAlias: false });
      expect(selfClean.targetTag.impliedTagId).toBeNull();
      expect(service.getDefinitionById(childA.id)?.impliedTagId).toBe(targetChild.id);
    } finally {
      db.close();
    }
  });

  it('enforces admin/viewer/anonymous/CSRF/demo guards and end-to-end HTTP contracts across all 8 PR-2 endpoints', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-wt-pr2-http-'));
    tempRoots.push(tempDir);
    const dbDir = path.join(tempDir, 'db');
    const galleryDir = path.join(tempDir, 'gallery');
    const backupsDir = path.join(tempDir, 'backups');
    await fs.mkdir(galleryDir, { recursive: true });
    await fs.mkdir(dbDir, { recursive: true });
    await fs.mkdir(backupsDir, { recursive: true });

    vi.stubEnv('GALLERY_ROOT', galleryDir);
    vi.stubEnv('DB_DIR', dbDir);
    vi.stubEnv('THUMBNAILS_DIR', path.join(tempDir, 'thumbs'));
    vi.stubEnv('PREVIEWS_DIR', path.join(tempDir, 'previews'));
    vi.stubEnv('BACKUP_ROOT', backupsDir);
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PUBLIC_DEMO_MODE', '0');

    vi.resetModules();
    const { databaseManager } = await import('../src/db/database.js');
    const { authService } = await import('../src/services/auth-service.js');
    const { storageService } = await import('../src/services/storage-service.js');
    const { createApp } = await import('../src/app.js');

    const app = createApp();
    try {
      storageService.refreshAvailability();
      seedSyntheticAutoTagDb(databaseManager.connection);
      authService.setAdminPassword('AdminPass1234');
      authService.setViewerAccess('password', 'ViewerPass1234');

      const csrfHeaders = { 'x-foldergram-intent': '1' };

      const loginAdmin = await requestTestApp(app, 'POST', '/api/auth/login', csrfHeaders, {
        password: 'AdminPass1234'
      });
      expect(loginAdmin.status).toBe(200);
      const adminCookie = (loginAdmin.headers.get('set-cookie') ?? '').split(';')[0]!;

      const loginViewer = await requestTestApp(app, 'POST', '/api/auth/login', csrfHeaders, {
        password: 'ViewerPass1234'
      });
      expect(loginViewer.status).toBe(200);
      const viewerCookie = (loginViewer.headers.get('set-cookie') ?? '').split(';')[0]!;

      // Anonymous -> 401; Viewer -> 403; Cross-site CSRF -> 403
      expect((await requestTestApp(app, 'GET', '/api/admin/work-tags/settings')).status).toBe(401);
      expect(
        (await requestTestApp(app, 'GET', '/api/admin/work-tags/settings', { cookie: viewerCookie })).status
      ).toBe(403);
      expect(
        (
          await requestTestApp(app, 'POST', '/api/admin/work-tags/seed-builtin', {
            cookie: viewerCookie,
            ...csrfHeaders
          })
        ).status
      ).toBe(403);
      expect(
        (
          await requestTestApp(app, 'POST', '/api/admin/work-tags/seed-builtin', {
            cookie: adminCookie,
            'sec-fetch-site': 'cross-site'
          })
        ).status
      ).toBe(403);

      const adminHeaders = { cookie: adminCookie, ...csrfHeaders };

      // 1. Settings GET + PUT
      const settingsGet = await requestTestApp(app, 'GET', '/api/admin/work-tags/settings', adminHeaders);
      expect(settingsGet.status).toBe(200);
      expect((settingsGet.body as { autoTagOnIngest: boolean }).autoTagOnIngest).toBe(true);

      const settingsPut = await requestTestApp(app, 'PUT', '/api/admin/work-tags/settings', adminHeaders, {
        autoTagOnIngest: false
      });
      expect(settingsPut.status).toBe(200);
      expect((settingsPut.body as { autoTagOnIngest: boolean }).autoTagOnIngest).toBe(false);

      // 2. Seed builtin
      const seedRes = await requestTestApp(app, 'POST', '/api/admin/work-tags/seed-builtin', adminHeaders);
      expect(seedRes.status).toBe(200);
      expect((seedRes.body as { createdTags: number }).createdTags).toBe(BUILTIN_WORK_TAG_DICTIONARY.length);

      // 3. Dry-Run Preview
      const previewRes = await requestTestApp(
        app,
        'POST',
        '/api/admin/work-tags/auto-tag/preview',
        adminHeaders,
        {}
      );
      expect(previewRes.status).toBe(200);
      const previewBody = previewRes.body as { scannedWorks: number; totalNewAssignments: number };
      expect(previewBody.scannedWorks).toBe(5);
      expect(previewBody.totalNewAssignments).toBeGreaterThan(0);

      // 4. Execute Auto-Tag
      const execRes = await requestTestApp(
        app,
        'POST',
        '/api/admin/work-tags/auto-tag/execute',
        adminHeaders,
        {}
      );
      expect(execRes.status).toBe(200);
      expect((execRes.body as { insertedCount: number }).insertedCount).toBe(previewBody.totalNewAssignments);

      // 5. Patch Alias + Merge Tag
      const listRes = await requestTestApp(app, 'GET', '/api/work-tags', adminHeaders);
      const items = (listRes.body as { items: Array<{ id: number; slug: string; aliases: Array<{ id: number }> }> }).items;
      const maid = items.find((t) => t.slug === 'costume:maid')!;
      const aliasPatch = await requestTestApp(
        app,
        'PATCH',
        `/api/admin/work-tags/${maid.id}/aliases/${maid.aliases[0]!.id}`,
        adminHeaders,
        { isEnabled: false, matchMode: 'search_only' }
      );
      expect(aliasPatch.status).toBe(200);

      const createTmp = await requestTestApp(app, 'POST', '/api/admin/work-tags', adminHeaders, {
        namespace: 'costume',
        displayName: 'Maid Duplicate'
      });
      expect(createTmp.status).toBe(201);
      const tmpId = (createTmp.body as { tag: { id: number } }).tag.id;

      const mergeRes = await requestTestApp(app, 'POST', `/api/admin/work-tags/${tmpId}/merge`, adminHeaders, {
        targetTagId: maid.id,
        keepSourceNameAsAlias: true
      });
      expect(mergeRes.status).toBe(200);
      expect((mergeRes.body as { merged: boolean; targetTagId: number }).merged).toBe(true);

      // 6. Clear Auto-Tags
      const clearRes = await requestTestApp(app, 'POST', '/api/admin/work-tags/auto-tag/clear', adminHeaders, {
        includeRejected: false
      });
      expect(clearRes.status).toBe(200);
      expect((clearRes.body as { deletedCount: number }).deletedCount).toBe(previewBody.totalNewAssignments);
    } finally {
      databaseManager.close();
    }
  }, 30_000);

  it('blocks PR-2 work-tag mutations when PUBLIC_DEMO_MODE=1', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-wt-pr2-demo-'));
    tempRoots.push(tempDir);
    const dbDir = path.join(tempDir, 'db');
    const galleryDir = path.join(tempDir, 'gallery');
    const backupsDir = path.join(tempDir, 'backups');
    await fs.mkdir(galleryDir, { recursive: true });
    await fs.mkdir(dbDir, { recursive: true });
    await fs.mkdir(backupsDir, { recursive: true });

    vi.stubEnv('GALLERY_ROOT', galleryDir);
    vi.stubEnv('DB_DIR', dbDir);
    vi.stubEnv('THUMBNAILS_DIR', path.join(tempDir, 'thumbs'));
    vi.stubEnv('PREVIEWS_DIR', path.join(tempDir, 'previews'));
    vi.stubEnv('BACKUP_ROOT', backupsDir);
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('PUBLIC_DEMO_MODE', '1');

    vi.resetModules();
    const { databaseManager } = await import('../src/db/database.js');
    const { createApp } = await import('../src/app.js');
    const app = createApp();
    try {
      for (const endpoint of [
        '/api/admin/work-tags/seed-builtin',
        '/api/admin/work-tags/auto-tag/execute',
        '/api/admin/work-tags/auto-tag/clear',
        '/api/admin/work-tags/1/merge'
      ]) {
        const res = await requestTestApp(
          app,
          'POST',
          endpoint,
          { 'x-foldergram-intent': '1' },
          {}
        );
        expect(res.status, endpoint).toBe(403);
      }
    } finally {
      databaseManager.close();
    }
  }, 30_000);
});
