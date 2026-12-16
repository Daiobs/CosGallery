import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { schemaSql } from '../src/db/schema.js';
import {
  SmartCollectionService,
  SmartCollectionServiceError
} from '../src/services/smart-collection-service.js';
import { WorkTagAutoTagService } from '../src/services/work-tag-auto-tag-service.js';
import {
  compileWorkTagRuleIndex,
  extractWorkTitleTags,
  type RuleEngineAliasInput,
  type RuleEngineTagDefinitionInput
} from '../src/services/work-tag-rule-engine.js';
import { WorkTagService, WorkTagServiceError } from '../src/services/work-tag-service.js';
import { requestTestApp } from './http-test-utils.js';

function seedSyntheticWave1bDb(db: DatabaseSync) {
  const now = '2026-12-16T00:00:00.000Z';

  db.prepare(
    `INSERT INTO archive_catalog_creators
     (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, effective_rating, preference, is_active, created_at, updated_at)
     VALUES
     (1, 'Synth Studio Alpha', 'synthstudioalpha', 'manual', 'a-1', 'R15', 'liked', 1, ?, ?),
     (2, 'Synth Studio Beta', 'synthstudiobeta', 'manual', 'b-2', 'R18', 'kept', 1, ?, ?)`
  ).run(now, now, now, now);

  db.prepare(
    `INSERT INTO folders (id, name, slug, folder_path, role, volume_id, created_at, updated_at)
     VALUES
     (10, 'Synth Studio Alpha', 'synth-studio-alpha', 'Synth Studio Alpha', 'normal', 1, ?, ?),
     (20, 'Synth Studio Beta', 'synth-studio-beta', 'Synth Studio Beta', 'normal', 1, ?, ?)`
  ).run(now, now, now, now);

  db.prepare(
    `INSERT INTO archive_catalog_works (id, creator_id, display_title, title_policy, content_rating, created_at, updated_at)
     VALUES
     (101, 1, 'NO.001 原神 雷电将军 旗袍', 'auto', 'R15', ?, ?),
     (102, 1, 'NO.002 崩铁 黑天鹅 礼服', 'auto', 'R15', ?, ?),
     (201, 2, 'NO.003 明日方舟 能天使 OL制服', 'auto', 'R18', ?, ?),
     (202, 2, 'NO.004 已移除作品 旗袍', 'auto', 'R18', ?, ?)`
  ).run(now, now, now, now, now, now, now, now);

  db.prepare(
    `INSERT INTO posts (id, folder_id, source_path, post_type, content_rating, caption, sort_timestamp, is_deleted, is_trashed, created_at, updated_at)
     VALUES
     (1001, 10, 'Synth Studio Alpha/Set101', 'carousel', 'R15', 'Set 101', 1700000101, 0, 0, ?, ?),
     (1002, 10, 'Synth Studio Alpha/Set102', 'carousel', 'R15', 'Set 102', 1700000102, 0, 0, ?, ?),
     (2001, 20, 'Synth Studio Beta/Set201', 'carousel', 'R18', 'Set 201', 1700000201, 0, 0, ?, ?),
     (2002, 20, 'Synth Studio Beta/Set202', 'carousel', 'R18', 'Set 202', 1700000202, 0, 0, ?, ?)`
  ).run(now, now, now, now, now, now, now, now);

  db.prepare(
    `INSERT INTO images (id, folder_id, filename, extension, relative_path, absolute_path, file_size, width, height, media_type, mime_type, checksum_or_fingerprint, mtime_ms, first_seen_at, sort_timestamp, thumbnail_path, preview_path, is_deleted, is_trashed, created_at, updated_at)
     VALUES
     (10001, 10, '001.jpg', '.jpg', 'Synth Studio Alpha/Set101/001.jpg', '/lib/Synth Studio Alpha/Set101/001.jpg', 1024, 800, 1200, 'image', 'image/jpeg', 'fp-10001', 1700000000000, ?, 1700000101, 't/10001.webp', 'p/10001.webp', 0, 0, ?, ?),
     (10002, 10, '001.jpg', '.jpg', 'Synth Studio Alpha/Set102/001.jpg', '/lib/Synth Studio Alpha/Set102/001.jpg', 1024, 800, 1200, 'image', 'image/jpeg', 'fp-10002', 1700000000000, ?, 1700000102, 't/10002.webp', 'p/10002.webp', 0, 0, ?, ?),
     (20001, 20, '001.jpg', '.jpg', 'Synth Studio Beta/Set201/001.jpg', '/lib/Synth Studio Beta/Set201/001.jpg', 1024, 800, 1200, 'image', 'image/jpeg', 'fp-20001', 1700000000000, ?, 1700000201, 't/20001.webp', 'p/20001.webp', 0, 0, ?, ?),
     (20002, 20, '001.jpg', '.jpg', 'Synth Studio Beta/Set202/001.jpg', '/lib/Synth Studio Beta/Set202/001.jpg', 1024, 800, 1200, 'image', 'image/jpeg', 'fp-20002', 1700000000000, ?, 1700000202, 't/20002.webp', 'p/20002.webp', 0, 0, ?, ?)`
  ).run(now, now, now, now, now, now, now, now, now, now, now, now);

  db.prepare(
    `INSERT INTO post_items (post_id, image_id, position)
     VALUES (1001, 10001, 1), (1002, 10002, 1), (2001, 20001, 1), (2002, 20002, 1)`
  ).run();

  db.prepare(
    `INSERT INTO archive_catalog_local_creator_folders
     (id, root_path, relative_path, absolute_path, folder_name, creator_id, gallery_folder_id, volume_id, match_status, is_active, scanned_at, created_at, updated_at)
     VALUES
     (10, '/lib', 'Synth Studio Alpha', '/lib/Synth Studio Alpha', 'Synth Studio Alpha', 1, 10, 1, 'matched', 1, ?, ?, ?),
     (20, '/lib', 'Synth Studio Beta', '/lib/Synth Studio Beta', 'Synth Studio Beta', 2, 20, 1, 'matched', 1, ?, ?, ?)`
  ).run(now, now, now, now, now, now);

  db.prepare(
    `INSERT INTO archive_catalog_local_works
     (id, local_creator_folder_id, relative_path, absolute_path, folder_name, work_id, post_id, match_status, is_active, image_count, video_count, scanned_at, created_at, updated_at)
     VALUES
     (101, 10, 'Set101', '/lib/Synth Studio Alpha/Set101', 'Set101', 101, 1001, 'matched', 1, 1, 0, ?, ?, ?),
     (102, 10, 'Set102', '/lib/Synth Studio Alpha/Set102', 'Set102', 102, 1002, 'matched', 1, 1, 0, ?, ?, ?),
     (201, 20, 'Set201', '/lib/Synth Studio Beta/Set201', 'Set201', 201, 2001, 'matched', 1, 1, 0, ?, ?, ?),
     (202, 20, 'Set202', '/lib/Synth Studio Beta/Set202', 'Set202', 202, 2002, 'matched', 1, 1, 0, ?, ?, ?)`
  ).run(now, now, now, now, now, now, now, now, now, now, now, now);

  db.prepare(
    `INSERT INTO removal_operations
     (operation_id, kind, target_id, mode, state, payload_json, created_at, updated_at, volume_id)
     VALUES ('op-rem-202', 'work', 202, 'app_trash', 'completed', '{}', ?, ?, 1)`
  ).run(now, now);

  db.prepare(
    `INSERT INTO work_removals
     (work_id, state, operation_id, snapshot_json, created_at)
     VALUES (202, 'trashed', 'op-rem-202', '{}', ?)`
  ).run(now);
}

describe('Governance Stage 2 — Module 1: Wave 1B Pre-Enablement Hardening (G11–G15 & §8.4)', () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('G11: rejects unknown keys, explicit empty arrays, implicit full-library clear, and preserves manual/rejected tags', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedSyntheticWave1bDb(db);
      const tagService = new WorkTagService(() => db);
      const autoService = new WorkTagAutoTagService(() => db);
      autoService.seedBuiltinDictionary();

      const defs = tagService.listDefinitions().items;
      const qipao = defs.find((d) => d.slug === 'costume:qipao')!;
      const raiden = defs.find((d) => d.slug === 'character:raiden-shogun')!;
      const ol = defs.find((d) => d.slug === 'costume:ol')!;

      // Manual tag on 101 + rejected rule_title tag on 101
      tagService.attachTagsToWork(101, { tagIds: [qipao.id] });
      db.prepare(
        `INSERT INTO work_tags (work_id, tag_id, status, source, confidence, rule_version)
         VALUES (101, ?, 'rejected', 'rule_title', 0.92, 'rule_title:old')`
      ).run(raiden.id);

      // previewAutoTag & executeAutoTag reject unknown keys, empty arrays, contradictory scope, and null
      for (const badPayload of [
        { workId: 101 },
        { creatorId: 1 },
        { creatorIds: [] },
        { workIds: [] },
        { namespaces: [] },
        { scope: 'all', creatorIds: [1] },
        { scope: 'all', workIds: [101] },
        null
      ]) {
        expect(() => autoService.previewAutoTag(badPayload)).toThrow();
        expect(() => autoService.executeAutoTag(badPayload)).toThrow();
      }
      // executeAutoTag rejects unknown sampleLimit
      expect(() => autoService.executeAutoTag({ sampleLimit: 10 })).toThrow();

      // Legitimate full-library and scoped preview/execute continue working
      expect(autoService.previewAutoTag({}).totalNewAssignments).toBeGreaterThan(0);
      expect(autoService.previewAutoTag({ scope: 'all', namespaces: ['costume'] }).totalNewAssignments).toBeGreaterThan(0);
      const exec = autoService.executeAutoTag({});
      expect(exec.insertedCount).toBeGreaterThan(0);

      const totalRowsBeforeBadClear = (
        db.prepare('SELECT COUNT(*) AS cnt FROM work_tags').get() as { cnt: number }
      ).cnt;

      // clearAutoTags rejects unknown keys (e.g. workIds!), empty arrays, implicit {}, null, and conflicting scope
      for (const badClear of [
        undefined,
        null,
        {},
        { includeRejected: false },
        { includeRejected: true },
        { workIds: [101] },
        { creatorId: 1 },
        { creatorIds: [] },
        { tagIds: [] },
        { scope: 'all', creatorIds: [1] },
        { scope: 'all', tagIds: [ol.id] }
      ]) {
        expect(() => autoService.clearAutoTags(badClear)).toThrow();
      }

      const totalRowsAfterBadClear = (
        db.prepare('SELECT COUNT(*) AS cnt FROM work_tags').get() as { cnt: number }
      ).cnt;
      expect(totalRowsAfterBadClear).toBe(totalRowsBeforeBadClear);

      // Scoped clear by creatorIds deletes ONLY creator 2's active rule_title rows
      const creator2Clear = autoService.clearAutoTags({ creatorIds: [2] });
      expect(creator2Clear.deletedCount).toBeGreaterThan(0);
      const work201After = tagService.getTagsForWork(201, { includeRejected: true });
      expect(work201After.activeTags).toEqual([]);
      // Creator 1 rule tags, manual qipao, and rejected raiden remain untouched
      const work101AfterCreator2Clear = tagService.getTagsForWork(101, { includeRejected: true });
      expect(work101AfterCreator2Clear.activeTags.some((t) => t.id === qipao.id && t.source === 'manual')).toBe(true);
      expect(work101AfterCreator2Clear.activeTags.some((t) => t.source === 'rule_title')).toBe(true);
      expect(work101AfterCreator2Clear.rejectedTags?.map((t) => t.id)).toEqual([raiden.id]);

      // Explicit scope: 'all' clears remaining active rule_title tags while preserving manual & rejected
      const allClear = autoService.clearAutoTags({ scope: 'all' });
      expect(allClear.deletedCount).toBeGreaterThan(0);
      const work101AfterAllClear = tagService.getTagsForWork(101, { includeRejected: true });
      expect(work101AfterAllClear.activeTags.map((t) => t.id)).toEqual([qipao.id]);
      expect(work101AfterAllClear.rejectedTags?.map((t) => t.id)).toEqual([raiden.id]);
    } finally {
      db.close();
    }
  });

  it('G12: resolves dual-IP same-name characters order-independently and withholds ambiguous characters', () => {
    const buildIndex = (swapCharIds: boolean) => {
      const baId = 1;
      const saoId = 2;
      const asunaBaId = swapCharIds ? 20 : 10;
      const asunaSaoId = swapCharIds ? 10 : 20;
      const hinaBaId = 30;
      const shirokoId = 31;

      const defs: RuleEngineTagDefinitionInput[] = [
        { id: baId, namespace: 'ip', slug: 'ip:blue-archive', displayName: 'Blue Archive', normalizedName: 'blue archive', impliedTagId: null },
        { id: saoId, namespace: 'ip', slug: 'ip:sword-art-online', displayName: 'Sword Art Online', normalizedName: 'sword art online', impliedTagId: null },
        { id: asunaBaId, namespace: 'character', slug: 'character:asuna-ba', displayName: '一之濑明日奈', normalizedName: '一之濑明日奈', impliedTagId: baId },
        { id: asunaSaoId, namespace: 'character', slug: 'character:asuna-sao', displayName: '结城明日奈', normalizedName: '结城明日奈', impliedTagId: saoId },
        { id: hinaBaId, namespace: 'character', slug: 'character:hina-ba', displayName: '空崎日奈', normalizedName: '空崎日奈', impliedTagId: baId },
        { id: shirokoId, namespace: 'character', slug: 'character:shiroko', displayName: '砂狼白子', normalizedName: '砂狼白子', impliedTagId: baId }
      ];
      const aliases: RuleEngineAliasInput[] = [
        { id: 1, tagId: baId, alias: '蔚蓝档案', normalizedAlias: '蔚蓝档案', matchMode: 'auto', isEnabled: true },
        { id: 2, tagId: saoId, alias: 'SAO', normalizedAlias: 'sao', matchMode: 'auto', isEnabled: true },
        { id: 3, tagId: asunaBaId, alias: 'Asuna', normalizedAlias: 'asuna', matchMode: 'requires_ip', isEnabled: true },
        { id: 4, tagId: asunaBaId, alias: '明日奈', normalizedAlias: '明日奈', matchMode: 'requires_ip', isEnabled: true },
        { id: 5, tagId: asunaSaoId, alias: 'Asuna', normalizedAlias: 'asuna', matchMode: 'requires_ip', isEnabled: true },
        { id: 6, tagId: asunaSaoId, alias: '明日奈', normalizedAlias: '明日奈', matchMode: 'requires_ip', isEnabled: true },
        { id: 7, tagId: asunaSaoId, alias: '亚丝娜', normalizedAlias: '亚丝娜', matchMode: 'auto', isEnabled: true },
        { id: 8, tagId: hinaBaId, alias: '日奈', normalizedAlias: '日奈', matchMode: 'requires_ip', isEnabled: true }
      ];
      return compileWorkTagRuleIndex(defs, aliases);
    };

    const idxNormal = buildIndex(false);
    const idxSwapped = buildIndex(true);

    // 1. Dual-IP ambiguous "Asuna" -> both ID orders keep deterministic IPs and withhold character
    const slugsNormal = extractWorkTitleTags('SAO Asuna Blue Archive', [], idxNormal).matches.map((m) => m.slug).sort();
    const slugsSwapped = extractWorkTitleTags('SAO Asuna Blue Archive', [], idxSwapped).matches.map((m) => m.slug).sort();
    expect(slugsNormal).toEqual(['ip:blue-archive', 'ip:sword-art-online']);
    expect(slugsSwapped).toEqual(slugsNormal);

    // 2. Single-IP "Asuna" still matches accurately
    expect(extractWorkTitleTags('SAO Asuna', [], idxNormal).matches.map((m) => m.slug).sort()).toEqual([
      'character:asuna-sao',
      'ip:sword-art-online'
    ]);
    expect(extractWorkTitleTags('Blue Archive Asuna', [], idxSwapped).matches.map((m) => m.slug).sort()).toEqual([
      'character:asuna-ba',
      'ip:blue-archive'
    ]);

    // 3. Unambiguous full name + ambiguous "Asuna" under dual IP -> never lets asuna-ba steal "Asuna"
    for (const idx of [idxNormal, idxSwapped]) {
      expect(extractWorkTitleTags('SAO 结城明日奈 Blue Archive Asuna', [], idx).matches.map((m) => m.slug).sort()).toEqual([
        'character:asuna-sao',
        'ip:blue-archive',
        'ip:sword-art-online'
      ]);
      // 4. Phase-1 BA + Phase-2a derived SAO ("亚丝娜") + "Asuna" -> dual-IP ambiguity still withheld!
      expect(extractWorkTitleTags('Blue Archive 亚丝娜 Asuna', [], idx).matches.map((m) => m.slug).sort()).toEqual([
        'character:asuna-sao',
        'ip:blue-archive',
        'ip:sword-art-online'
      ]);
      // 5. Dual derived IPs ("砂狼白子" + "亚丝娜") + "Asuna" -> withheld
      expect(extractWorkTitleTags('砂狼白子 亚丝娜 Asuna', [], idx).matches.map((m) => m.slug).sort()).toEqual([
        'character:asuna-sao',
        'character:shiroko',
        'ip:blue-archive',
        'ip:sword-art-online'
      ]);
      // 6. Withheld ambiguous "明日奈" masks the span so shorter substring "日奈" NEVER fires
      expect(extractWorkTitleTags('SAO 蔚蓝档案 明日奈', [], idx).matches.map((m) => m.slug).sort()).toEqual([
        'ip:blue-archive',
        'ip:sword-art-online'
      ]);
    }

    // 7. Mixed auto + requires_ip under dual IP -> still order-independent & withheld
    const mixedDefs: RuleEngineTagDefinitionInput[] = [
      { id: 1, namespace: 'ip', slug: 'ip:blue-archive', displayName: 'Blue Archive', normalizedName: 'blue archive', impliedTagId: null },
      { id: 2, namespace: 'ip', slug: 'ip:sword-art-online', displayName: 'SAO', normalizedName: 'sao', impliedTagId: null },
      { id: 10, namespace: 'character', slug: 'character:asuna-ba', displayName: '一之濑明日奈', normalizedName: '一之濑明日奈', impliedTagId: 1 },
      { id: 20, namespace: 'character', slug: 'character:asuna-sao', displayName: '结城明日奈', normalizedName: '结城明日奈', impliedTagId: 2 }
    ];
    const mixedAliases: RuleEngineAliasInput[] = [
      { id: 1, tagId: 10, alias: 'Asuna', normalizedAlias: 'asuna', matchMode: 'auto', isEnabled: true },
      { id: 2, tagId: 20, alias: 'Asuna', normalizedAlias: 'asuna', matchMode: 'requires_ip', isEnabled: true }
    ];
    const mixedIdx = compileWorkTagRuleIndex(mixedDefs, mixedAliases);
    expect(extractWorkTitleTags('SAO Asuna Blue Archive', [], mixedIdx).matches.map((m) => m.slug).sort()).toEqual([
      'ip:blue-archive',
      'ip:sword-art-online'
    ]);
    // 8. [P1-1] Single-IP title where winning character is `requires_ip` (non-primary in Phase 2a) MUST NOT be masked!
    expect(extractWorkTitleTags('SAO Asuna', [], mixedIdx).matches.map((m) => m.slug).sort()).toEqual([
      'character:asuna-sao',
      'ip:sword-art-online'
    ]);
    expect(extractWorkTitleTags('Blue Archive Asuna', [], mixedIdx).matches.map((m) => m.slug).sort()).toEqual([
      'character:asuna-ba',
      'ip:blue-archive'
    ]);

    // 9. [P2-1] Partial overlap: shorter `auto` character ("猫酱", len 2) must defer to strictly longer IP-satisfied
    //    `requires_ip` character ("小黑猫", len 3) in "IPX 小黑猫酱" (overlap on "猫", not strict containment)
    const overlapDefs: RuleEngineTagDefinitionInput[] = [
      { id: 1, namespace: 'ip', slug: 'ip:alpha', displayName: 'IPX', normalizedName: 'ipx', impliedTagId: null },
      { id: 2, namespace: 'ip', slug: 'ip:beta', displayName: 'IPY', normalizedName: 'ipy', impliedTagId: null },
      { id: 10, namespace: 'character', slug: 'character:cat-short', displayName: '猫酱', normalizedName: '猫酱', impliedTagId: 2 },
      { id: 20, namespace: 'character', slug: 'character:black-cat', displayName: '小黑猫', normalizedName: '小黑猫', impliedTagId: 1 },
      { id: 21, namespace: 'character', slug: 'character:cat-tail', displayName: '黑猫花', normalizedName: '黑猫花', impliedTagId: 2 },
      { id: 30, namespace: 'costume', slug: 'costume:bridal', displayName: '花嫁', normalizedName: '花嫁', impliedTagId: null }
    ];
    const overlapAliases: RuleEngineAliasInput[] = [
      { id: 1, tagId: 20, alias: '小黑猫', normalizedAlias: '小黑猫', matchMode: 'requires_ip', isEnabled: true },
      { id: 2, tagId: 10, alias: '猫酱', normalizedAlias: '猫酱', matchMode: 'auto', isEnabled: true },
      { id: 3, tagId: 21, alias: '黑猫花', normalizedAlias: '黑猫花', matchMode: 'auto', isEnabled: true }
    ];
    const overlapIdx = compileWorkTagRuleIndex(overlapDefs, overlapAliases);
    expect(extractWorkTitleTags('IPX 小黑猫酱', [], overlapIdx).matches.map((m) => m.slug).sort()).toEqual([
      'character:black-cat',
      'ip:alpha'
    ]);
    // 10. [P3-1] Unique IP winner ("小黑猫") must mask ONLY its own span, preserving non-overlapping tail "花嫁"
    expect(extractWorkTitleTags('IPX 小黑猫花嫁', [], overlapIdx).matches.map((m) => m.slug).sort()).toEqual([
      'character:black-cat',
      'costume:bridal',
      'ip:alpha'
    ]);
  });

  it('G13: mergeTags honors keepSourceNameAsAlias=false even when source has primary-name override alias', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedSyntheticWave1bDb(db);
      const tagService = new WorkTagService(() => db);

      // Case A: keepSourceNameAsAlias=false drops self-override (search_only) while preserving regular aliases
      const targetA = tagService.createTag({ namespace: 'costume', displayName: 'Target Gown' });
      const sourceA = tagService.createTag({
        namespace: 'costume',
        displayName: 'Source Dress',
        aliases: [
          { alias: 'Source Dress', matchMode: 'search_only', isEnabled: true },
          { alias: 'Evening Outfit', matchMode: 'requires_ip', isEnabled: true }
        ]
      });
      const resA = tagService.mergeTags(sourceA.id, {
        targetTagId: targetA.id,
        keepSourceNameAsAlias: false
      });
      expect(resA.migratedAliases).toBe(1);
      expect(resA.targetTag.aliases.map((a) => a.normalizedAlias)).toEqual(['evening outfit']);
      expect(resA.targetTag.aliases[0]?.matchMode).toBe('requires_ip');

      // Case B: keepSourceNameAsAlias=true preserves source self-override's restricted search_only rule (does NOT weaken to auto)
      const targetB = tagService.createTag({ namespace: 'costume', displayName: 'Target Coat' });
      const sourceB = tagService.createTag({
        namespace: 'costume',
        displayName: 'Source Jacket',
        aliases: [
          { alias: 'Source Jacket', matchMode: 'search_only', isEnabled: false },
          { alias: 'Winter Coat', matchMode: 'auto', isEnabled: true }
        ]
      });
      const resB = tagService.mergeTags(sourceB.id, {
        targetTagId: targetB.id,
        keepSourceNameAsAlias: true
      });
      expect(resB.migratedAliases).toBe(2);
      const keptSelf = resB.targetTag.aliases.find((a) => a.normalizedAlias === 'source jacket');
      expect(keptSelf).toBeDefined();
      expect(keptSelf?.matchMode).toBe('search_only');
      expect(keptSelf?.isEnabled).toBe(false);
    } finally {
      db.close();
    }
  });

  it('G14: allocates collision-free fallback slugs for CJK tags without mutating existing tags', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedSyntheticWave1bDb(db);
      const tagService = new WorkTagService(() => db);

      // Tag #1 explicitly occupies 'theme:t2' (what tag #2's CJK fallback would otherwise collide with)
      const existing = tagService.createTag({
        namespace: 'theme',
        displayName: 'Occupied Two',
        slug: 'theme:t2'
      });
      expect(existing.id).toBe(1);
      expect(existing.slug).toBe('theme:t2');

      // Tag #2 (CJK) -> fallback base 'theme:t2' collides -> allocates 'theme:t2-2'
      const cjk2 = tagService.createTag({
        namespace: 'theme',
        displayName: '星光幻想'
      });
      expect(cjk2.id).toBe(2);
      expect(cjk2.slug).toBe('theme:t2-2');

      // Pre-occupy 'theme:t5' and 'theme:t5-2' (ids 3 and 4) -> id 5 gets 'theme:t5-3'
      const occ3 = tagService.createTag({ namespace: 'theme', displayName: 'Occ 5', slug: 'theme:t5' });
      const occ4 = tagService.createTag({ namespace: 'theme', displayName: 'Occ 5-2', slug: 'theme:t5-2' });
      expect(occ3.slug).toBe('theme:t5');
      expect(occ4.slug).toBe('theme:t5-2');

      const cjk5 = tagService.createTag({ namespace: 'theme', displayName: '霓虹夜景' });
      expect(cjk5.id).toBe(5);
      expect(cjk5.slug).toBe('theme:t5-3');

      // Existing tags remain completely unchanged
      expect(tagService.getDefinitionById(existing.id)?.slug).toBe('theme:t2');
      expect(tagService.getDefinitionById(occ3.id)?.slug).toBe('theme:t5');
      expect(tagService.getDefinitionById(occ4.id)?.slug).toBe('theme:t5-2');

      // Explicit conflicting slug still returns 409 WORK_TAG_SLUG_CONFLICT
      expect(() =>
        tagService.createTag({ namespace: 'theme', displayName: 'Another', slug: 'theme:t2' })
      ).toThrow(WorkTagServiceError);
    } finally {
      db.close();
    }
  });

  it('G15: previewFilter validates tag & creator references consistently with create/update while keeping empty rules safe', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);
      seedSyntheticWave1bDb(db);
      const tagService = new WorkTagService(() => db);
      const scService = new SmartCollectionService(() => db);

      const validTag = tagService.createTag({ namespace: 'theme', displayName: 'Valid Theme' });
      const doomedTag = tagService.createTag({ namespace: 'theme', displayName: 'Doomed Theme' });
      tagService.attachTagsToWork(101, { tagIds: [validTag.id] });
      tagService.deleteTag(doomedTag.id);

      // Empty rule stays safe and returns 0 items
      const empty = scService.previewFilter({ filter: {} });
      expect(empty.emptyRule).toBe(true);
      expect(empty.itemCount).toBe(0);

      // Deleted tagExclude (alone or combined with rating) MUST NOT silently widen preview to full library
      for (const badFilter of [
        { tagExclude: [doomedTag.id] },
        { contentRating: 'R15', tagExclude: [doomedTag.id] },
        { tagAll: [validTag.id, doomedTag.id] },
        { tagAny: [doomedTag.id] }
      ]) {
        try {
          scService.previewFilter({ filter: badFilter });
          expect.fail(`Expected previewFilter to reject ${JSON.stringify(badFilter)}`);
        } catch (err) {
          expect(err).toBeInstanceOf(SmartCollectionServiceError);
          expect((err as SmartCollectionServiceError).status).toBe(400);
          expect((err as SmartCollectionServiceError).code).toBe('SMART_COLLECTION_INVALID_TAGS');
        }
      }

      // Non-existent creatorIds rejected with 400 SMART_COLLECTION_INVALID_CREATORS
      try {
        scService.previewFilter({ filter: { creatorIds: [99999] } });
        expect.fail('Expected previewFilter to reject missing creator');
      } catch (err) {
        expect(err).toBeInstanceOf(SmartCollectionServiceError);
        expect((err as SmartCollectionServiceError).status).toBe(400);
        expect((err as SmartCollectionServiceError).code).toBe('SMART_COLLECTION_INVALID_CREATORS');
      }

      // Valid filter still previews accurately
      const ok = scService.previewFilter({ filter: { tagAll: [validTag.id] } });
      expect(ok.emptyRule).toBe(false);
      expect(ok.itemCount).toBe(1);
    } finally {
      db.close();
    }
  });

  it('§8.4 + G11/G15 HTTP: hides zero-work tags (including pinned, countsByNamespace & zero-work implied parent) from non-admins and enforces strict HTTP validation', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-stage2-wave1b-http-'));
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
      const db = databaseManager.connection;
      seedSyntheticWave1bDb(db);
      authService.setAdminPassword('Stage2Admin1234');
      authService.setViewerAccess('password', 'Stage2Viewer1234');

      const loginAdmin = await requestTestApp(app, 'POST', '/api/auth/login', { 'x-foldergram-intent': '1' }, {
        password: 'Stage2Admin1234'
      });
      expect(loginAdmin.status).toBe(200);
      const cookie = (loginAdmin.headers.get('set-cookie') ?? '').split(';')[0]!;
      const adminHeaders = { cookie, 'x-foldergram-intent': '1' };

      const loginViewer = await requestTestApp(app, 'POST', '/api/auth/login', { 'x-foldergram-intent': '1' }, {
        password: 'Stage2Viewer1234'
      });
      expect(loginViewer.status).toBe(200);
      const viewerCookie = (loginViewer.headers.get('set-cookie') ?? '').split(';')[0]!;
      const viewerHeaders = { cookie: viewerCookie };

      const tagService = new WorkTagService(() => db);
      const zeroParent = tagService.createTag({
        namespace: 'ip',
        displayName: 'Zero Work Secret IP',
        isPinned: true
      });
      const visibleChild = tagService.createTag({
        namespace: 'character',
        displayName: 'Visible Heroine',
        impliedTagId: zeroParent.id,
        isPinned: true
      });
      const removedOnlyTag = tagService.createTag({
        namespace: 'costume',
        displayName: 'Removed Only Costume',
        isPinned: true
      });
      const zeroNormalTag = tagService.createTag({
        namespace: 'theme',
        displayName: 'Zero Normal Theme'
      });

      tagService.attachTagsToWork(101, { tagIds: [visibleChild.id] });
      // Simulate a tag attached prior to work 202 being moved to trash (in work_removals)
      db.prepare(
        `INSERT INTO work_tags (work_id, tag_id, status, source)
         VALUES (202, ?, 'active', 'manual')`
      ).run(removedOnlyTag.id);

      // Viewer GET /api/work-tags (even with ?includeEmpty=1, ?pinnedOnly=1, or ?q=Zero)
      for (const query of ['', '?includeEmpty=1', '?pinnedOnly=1', '?q=Zero']) {
        const viewerRes = await requestTestApp(app, 'GET', `/api/work-tags${query}`, viewerHeaders);
        expect(viewerRes.status).toBe(200);
        const body = viewerRes.body as {
          items: Array<{ id: number; slug: string; impliedTagId: number | null; impliedTagSlug: string | null; impliedTagDisplayName: string | null }>;
          pinnedItems: Array<{ id: number; slug: string }>;
          countsByNamespace: Record<string, number>;
        };
        expect(body.items.some((t) => t.id === zeroParent.id || t.id === removedOnlyTag.id || t.id === zeroNormalTag.id)).toBe(false);
        expect(body.pinnedItems.map((t) => t.id)).toEqual([visibleChild.id]);
        expect(body.countsByNamespace).toEqual({ ip: 0, character: 1, costume: 0, theme: 0, general: 0 });
        const childItem = body.items.find((t) => t.id === visibleChild.id);
        if (childItem) {
          expect(childItem.impliedTagId).toBeNull();
          expect(childItem.impliedTagSlug).toBeNull();
          expect(childItem.impliedTagDisplayName).toBeNull();
        }
      }

      // Admin GET /api/work-tags (default) sees all definitions + parent link
      const adminAll = await requestTestApp(app, 'GET', '/api/work-tags', adminHeaders);
      expect(adminAll.status).toBe(200);
      const adminAllBody = adminAll.body as {
        items: Array<{ id: number; impliedTagId: number | null }>;
        pinnedItems: Array<{ id: number }>;
        countsByNamespace: Record<string, number>;
      };
      expect(adminAllBody.items.length).toBe(4);
      expect(adminAllBody.pinnedItems.length).toBe(3);
      expect(adminAllBody.countsByNamespace).toEqual({ ip: 1, character: 1, costume: 1, theme: 1, general: 0 });
      expect(adminAllBody.items.find((t) => t.id === visibleChild.id)?.impliedTagId).toBe(zeroParent.id);

      // Admin GET /api/work-tags?includeEmpty=0 filters items, pinnedItems, AND countsByNamespace consistently
      const adminNonEmpty = await requestTestApp(app, 'GET', '/api/work-tags?includeEmpty=0', adminHeaders);
      expect(adminNonEmpty.status).toBe(200);
      const adminNonEmptyBody = adminNonEmpty.body as {
        items: Array<{ id: number }>;
        pinnedItems: Array<{ id: number }>;
        countsByNamespace: Record<string, number>;
      };
      expect(adminNonEmptyBody.items.map((t) => t.id)).toEqual([visibleChild.id]);
      expect(adminNonEmptyBody.pinnedItems.map((t) => t.id)).toEqual([visibleChild.id]);
      expect(adminNonEmptyBody.countsByNamespace).toEqual({ ip: 0, character: 1, costume: 0, theme: 0, general: 0 });

      // G11 HTTP: clear with unknown workIds or empty {} returns 400
      const badClear1 = await requestTestApp(app, 'POST', '/api/admin/work-tags/auto-tag/clear', adminHeaders, {
        workIds: [101]
      });
      expect(badClear1.status).toBe(400);
      const badClear2 = await requestTestApp(app, 'POST', '/api/admin/work-tags/auto-tag/clear', adminHeaders, {
        includeRejected: false
      });
      expect(badClear2.status).toBe(400);
      const badPreview = await requestTestApp(app, 'POST', '/api/admin/work-tags/auto-tag/preview', adminHeaders, {
        creatorIds: []
      });
      expect(badPreview.status).toBe(400);

      // G15 HTTP: smart-collections preview with missing tagExclude returns 400 SMART_COLLECTION_INVALID_TAGS
      const badScPreview = await requestTestApp(app, 'POST', '/api/admin/smart-collections/preview', adminHeaders, {
        filter: { tagExclude: [999999] }
      });
      expect(badScPreview.status).toBe(400);
      expect((badScPreview.body as { code: string }).code).toBe('SMART_COLLECTION_INVALID_TAGS');

      // Public anonymous GET /api/work-tags (when viewer access is public)
      authService.setViewerAccess('public');
      for (const query of ['', '?includeEmpty=1', '?pinnedOnly=1', '?q=Zero']) {
        const anonRes = await requestTestApp(app, 'GET', `/api/work-tags${query}`);
        expect(anonRes.status).toBe(200);
        const body = anonRes.body as {
          items: Array<{ id: number; slug: string; impliedTagId: number | null; impliedTagSlug: string | null; impliedTagDisplayName: string | null }>;
          pinnedItems: Array<{ id: number; slug: string }>;
          countsByNamespace: Record<string, number>;
        };
        expect(body.items.some((t) => t.id === zeroParent.id || t.id === removedOnlyTag.id || t.id === zeroNormalTag.id)).toBe(false);
        expect(body.pinnedItems.map((t) => t.id)).toEqual([visibleChild.id]);
        expect(body.countsByNamespace).toEqual({ ip: 0, character: 1, costume: 0, theme: 0, general: 0 });
        const childItem = body.items.find((t) => t.id === visibleChild.id);
        if (childItem) {
          expect(childItem.impliedTagId).toBeNull();
          expect(childItem.impliedTagSlug).toBeNull();
          expect(childItem.impliedTagDisplayName).toBeNull();
        }
      }
    } finally {
      databaseManager.close();
    }
  }, 30_000);
});
