import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { schemaSql } from '../src/db/schema.js';
import type { ArchiveCatalogService } from '../src/services/archive-catalog-service.js';
import type { CompanionReadService } from '../src/services/companion-read-service.js';
import type { ResourceCatalogBuilder } from '../src/services/resource-catalog-builder.js';
import type { ResourceCatalogReadModel } from '../src/services/resource-catalog-read-model.js';
import type { SourceEvidenceService } from '../src/services/source-evidence-service.js';
import { checkedIdentityEvidence } from '../src/services/costuan-identity-evidence.js';
import { CostuanUpstreamAdapter } from '../src/services/upstream/costuan-adapter.js';
import {
  evaluateParseCircuitBreaker,
  parseCostuanCollectionHtml,
  parseCostuanCollectionTitle
} from '../src/services/upstream/costuan-parser.js';
import type { SafeArchiveUnpacker } from '../src/services/upstream/safe-archive-unpacker.js';
import { UpstreamNetworkError } from '../src/services/upstream/upstream-network.js';
import type { UpstreamPasswordVault } from '../src/services/upstream/upstream-password-vault.js';
import { isUpstreamMissingPlaceholder } from '../src/services/upstream/upstream-radar-service.js';
import { requestTestApp } from './http-test-utils.js';

const NOW = '2026-12-18T00:00:00.000Z';

describe('Phase 3B: Costuan B2 directory parser & title parser (pure unit matrix)', () => {
  it('scopes strictly to <h2>资源目录</h2> before #download-box / related / next heading and strips strikethrough without touching <span>/<strong>/<section>', () => {
    const html = `
      <div class="entry-intro">
        <p>欢迎访问合成演示合集站，这里是简介正文，不应进入目录解析或污染未解析率。</p>
        <p>2025.12.20更新：早期公告</p>
      </div>
      <h2>资源目录</h2>
      <div class="dir-wrapper">
        <section class="dir-section">
          <p><strong>NO.001 碧蓝航线 柴郡 [42P-180MB]</strong></p>
          <p><span>NO.002 明日方舟 阿米娅 [35P1V-240MB]</span></p>
          <p><del>NO.003 已撤回旧版 [10P-20MB]</del></p>
          <p><s>NO.004 删除线测试 [12P-30MB]</s></p>
          <p><strike>NO.005 旧删除线标签 [15P-40MB]</strike></p>
          <p>NO.006 完整版 <strong>精修</strong> [50P-210MB]</p>
        </section>
      </div>
      <div id="download-box" class="b2-download-box">
        <p>下载说明：VIP 会员免费高速下载</p>
        <p>NO.999 绝不应被当作目录条目的下载区噪音 [99P-999MB]</p>
      </div>
      <h2>相关推荐</h2>
      <div class="related-posts">
        <p>NO.888 猜你喜欢其他博主合集 [88P-888MB]</p>
      </div>
    `;

    const parsed = parseCostuanCollectionHtml(html, { creatorNames: ['SynthB2Creator'] });
    expect(parsed.unparsedLines).toEqual([]);
    expect(parsed.entries.map((entry) => entry.sourceOrder)).toEqual([1, 2, 6]);
    expect(parsed.entries.map((entry) => entry.entryKey)).toEqual(['ord:1', 'ord:2', 'ord:6']);
    expect(parsed.entries[0]).toMatchObject({
      sourceOrderLabel: 'NO.001',
      cleanTitle: '碧蓝航线 柴郡',
      declaredImages: 42,
      declaredVideos: null
    });
    expect(parsed.entries[1]).toMatchObject({
      sourceOrderLabel: 'NO.002',
      cleanTitle: '明日方舟 阿米娅',
      declaredImages: 35,
      declaredVideos: 1
    });
    expect(parsed.entries[2]).toMatchObject({
      sourceOrderLabel: 'NO.006',
      cleanTitle: '完整版 精修',
      declaredImages: 50
    });
    expect(parsed.lastUpdateNote).toContain('2025.12.20更新');
  });

  it('strips inline leading update-date prefixes while preserving work entries, tracks latest date, stabilizes keys, and skips pure announcement lines', () => {
    const htmlWithUpdatePrefix = `
      <h3>作品目录：</h3>
      <p>2026.01.02更新：</p>
      <p>2026.01.02更新：共更新3套</p>
      <p>2026.01.02更新：SynthB2Creator NO.050 原神 甘雨 [40P-150MB]</p>
      <p>2026-01-05 更新: VOL.012 冬季私房 [28P-95MB]</p>
      <p>2026/1/3新增：051 校园双马尾 [32P-110MB]</p>
      <p>【2026.01.04更新】NO.052 温泉浴衣 [38P-140MB]</p>
      [b2_file id="12345"]
    `;
    const parsedWithTag = parseCostuanCollectionHtml(htmlWithUpdatePrefix, { creatorNames: ['SynthB2Creator'] });
    expect(parsedWithTag.unparsedLines).toEqual([]);
    expect(parsedWithTag.entries.map((entry) => entry.sourceOrder)).toEqual([50, 12, 51, 52]);
    expect(parsedWithTag.entries[0]).toMatchObject({
      entryKey: 'ord:50',
      sourceOrderLabel: 'NO.050',
      cleanTitle: '原神 甘雨',
      declaredImages: 40
    });
    expect(parsedWithTag.entries[1]).toMatchObject({
      entryKey: 'ord:12',
      prefixKind: 'VOL',
      sourceOrderLabel: 'VOL.012',
      embeddedVol: 'VOL.012',
      cleanTitle: '冬季私房'
    });
    expect(parsedWithTag.entries[2]).toMatchObject({
      entryKey: 'ord:51',
      prefixKind: 'BARE_NUM',
      cleanTitle: '校园双马尾'
    });
    expect(parsedWithTag.entries[3]).toMatchObject({
      entryKey: 'ord:52',
      cleanTitle: '温泉浴衣'
    });
    expect(parsedWithTag.lastUpdateNote).toBe('2026-01-05 更新');

    // Removing the rotating update-date prefix later MUST preserve identical entryKey & contentHash
    const htmlWithoutUpdatePrefix = `
      <h3>作品目录：</h3>
      <p>SynthB2Creator NO.050 原神 甘雨 [40P-150MB]</p>
    `;
    const parsedWithoutTag = parseCostuanCollectionHtml(htmlWithoutUpdatePrefix, { creatorNames: ['SynthB2Creator'] });
    expect(parsedWithoutTag.entries).toHaveLength(1);
    expect(parsedWithoutTag.entries[0]!.entryKey).toBe(parsedWithTag.entries[0]!.entryKey);
    expect(parsedWithoutTag.entries[0]!.contentHash).toBe(parsedWithTag.entries[0]!.contentHash);
  });

  it('handles valid ranges with 0 fabrication and catches malformed/ambiguous/multi ranges without crashing or downgrading to start order', () => {
    const validRangesHtml = `
      <h2>合集目录（持续更新）</h2>
      <p>NO.001-NO.010 早期合集包</p>
      <p>NO.011~020 历史归档</p>
      <p>VOL.01-VOL.05 电子刊合集</p>
      <p>021-030 旧作整理</p>
      <p>031~040 历史合集</p>
      <p>NO.041 正式单套 紫阳花 [36P-120MB]</p>
      <p>SynthB2Creator 042 [ARTGRAVIA] Vol.150-151 [44P-210MB]</p>
    `;
    const parsedValid = parseCostuanCollectionHtml(validRangesHtml, { creatorNames: ['SynthB2Creator'] });
    expect(parsedValid.rangeLinesSkipped).toBe(5);
    expect(parsedValid.unparsedLines).toEqual([]);
    expect(parsedValid.entries.map((entry) => entry.sourceOrder)).toEqual([41, 42]);
    expect(parsedValid.entries[1]).toMatchObject({
      sourceOrder: 42,
      cleanTitle: '[ARTGRAVIA] Vol.150-151',
      declaredImages: 44
    });

    const malformedRangesHtml = `
      <h2>资源目录</h2>
      <p>NO.001 正常条目 [30P-90MB]</p>
      <p>NO.026-018 倒序无效范围</p>
      <p>NO.018-VOL.026 跨体系无效范围</p>
      <p>NO.018-</p>
      <p>NO.018-NO. 残缺范围</p>
      <p>NO.018-026 NO.030-035 多重范围</p>
      <p>NO.001 女仆 NO.018-NO.026 歧义前置加范围</p>
      <p>050~010 倒序裸范围</p>
    `;
    const parsedMalformed = parseCostuanCollectionHtml(malformedRangesHtml);
    // Must NEVER throw, NEVER fabricate, and NEVER downgrade malformed ranges to NO.018/NO.026/NO.001/NO.050
    expect(parsedMalformed.entries.map((entry) => entry.sourceOrder)).toEqual([1]);
    expect(parsedMalformed.rangeLinesSkipped).toBe(0);
    expect(parsedMalformed.unparsedLines).toHaveLength(7);

    const breaker = evaluateParseCircuitBreaker(parsedMalformed, 10);
    expect(breaker.tripped).toBe(true);
  });

  it('supports NO/VOL/SPECIAL/2-4 digit bare/unnumbered/placeholder/duplicate/collision entries while rejecting years, counts, and instructions', () => {
    const html = `
      <h2>最新目录如下：</h2>
      <p>NO.010 增刊 特别篇 [25P-90MB]</p>
      <p>NO.010 原版 主题一 [30P-110MB]</p>
      <p>NO.010 原版 主题一 [30P-110MB]</p>
      <p>NO增刊A 番外特辑 [20P-70MB]</p>
      <p>01 校园风采 [28P-80MB]</p>
      <p>NO.042 已删除</p>
      <p>2025年12月 圣诞未编号私房 [40P-160MB]</p>
      <p>300P精选预告文案</p>
      <p>180 套合集介绍</p>
      <p>12 套精选说明</p>
      <p>05 月福利公告</p>
      <p>100. 请先下载并安装解压软件</p>
    `;

    const parsed = parseCostuanCollectionHtml(html);
    expect(parsed.duplicateLinesRemoved).toBe(1);
    expect(parsed.collisionOrders).toEqual([10]);
    expect(parsed.entries.map((entry) => entry.sourceOrder)).toEqual([10, 10, null, 1, 42, null]);

    // Same-order collision gets collision-safe hash-qualified keys
    expect(parsed.entries[0]!.orderCollision).toBe(true);
    expect(parsed.entries[1]!.orderCollision).toBe(true);
    expect(parsed.entries[0]!.entryKey).toMatch(/^ord:10#c:[0-9a-f]{8}$/);
    expect(parsed.entries[1]!.entryKey).toMatch(/^ord:10#c:[0-9a-f]{8}$/);
    expect(parsed.entries[0]!.entryKey).not.toBe(parsed.entries[1]!.entryKey);

    // SPECIAL and unnumbered media-tail entry
    expect(parsed.entries[2]).toMatchObject({
      sourceOrder: null,
      sourceOrderLabel: 'NO增刊A',
      prefixKind: 'UNNUMBERED'
    });
    expect(parsed.entries[3]).toMatchObject({
      sourceOrder: 1,
      sourceOrderLabel: '01',
      prefixKind: 'BARE_NUM',
      cleanTitle: '校园风采'
    });

    // Missing/deleted placeholder stays parsed and recognized by shared placeholder detector
    expect(parsed.entries[4]).toMatchObject({
      sourceOrder: 42,
      cleanTitle: '已删除',
      mediaSummary: null
    });
    expect(isUpstreamMissingPlaceholder(parsed.entries[4]!)).toBe(true);

    // Calendar year "2025年12月" is NOT misparsed as NO.2025; treated as unnumbered media work
    expect(parsed.entries[5]).toMatchObject({
      sourceOrder: null,
      prefixKind: 'UNNUMBERED',
      cleanTitle: '2025年12月 圣诞未编号私房',
      declaredImages: 40
    });

    // Unit counts & instructions are rejected into unparsedLines (never misparsed as sourceOrder)
    expect(parsed.unparsedLines).toEqual([
      '300P精选预告文案',
      '180 套合集介绍',
      '12 套精选说明',
      '05 月福利公告',
      '100. 请先下载并安装解压软件'
    ]);
  });

  it('falls back conservatively when explicit directory heading is missing and trips circuit breaker on redesigned prose', () => {
    const bareListHtml = `
      <p>NO.001 轻装版一 [20P-60MB]</p>
      <p>NO.002 轻装版二 [22P-65MB]</p>
      <div class="b2-download-box"><p>隐藏下载区文案</p></div>
      [content_hide]付费隐藏区文案[/content_hide]
    `;
    const parsedBare = parseCostuanCollectionHtml(bareListHtml);
    expect(parsedBare.entries.map((entry) => entry.sourceOrder)).toEqual([1, 2]);
    expect(parsedBare.unparsedLines).toEqual([]);

    const redesignedProseHtml = `
      <p>本站已升级新版结构，当前页面暂无作品目录列表。</p>
      <p>请等待管理员迁移新版结构或核查模板变化。</p>
      <p>如有疑问请查看帮助中心页面说明。</p>
      <p>NO.001 唯一残留行 [15P-40MB]</p>
    `;
    const parsedProse = parseCostuanCollectionHtml(redesignedProseHtml);
    expect(parsedProse.entries).toHaveLength(1);
    expect(parsedProse.unparsedLines).toHaveLength(3);
    const breaker = evaluateParseCircuitBreaker(parsedProse, 12);
    expect(breaker.tripped).toBe(true);
  });

  it('parses Costuan collection titles across meituheji, qzhj, and xrhj formats including leading tags, aliases, and declared count', () => {
    expect(parseCostuanCollectionTitle('SynthAlpha（AliasOne / AliasTwo）COSPLAY写真图片包合集 [189套][Cosplay][持续更新]')).toEqual({
      primaryName: 'SynthAlpha',
      aliases: ['AliasOne', 'AliasTwo'],
      declaredWorkCount: 189,
      rawLeadSegment: 'SynthAlpha(AliasOne / AliasTwo)'
    });

    expect(parseCostuanCollectionTitle('[Cosplay] SynthBeta 写真图片包合集 [72套][COS][持续更新]')).toMatchObject({
      primaryName: 'SynthBeta',
      aliases: [],
      declaredWorkCount: 72
    });

    expect(parseCostuanCollectionTitle('【写真】SynthMain / AliasThree 微博私房图集视频合集 共58套')).toMatchObject({
      primaryName: 'SynthMain',
      aliases: ['AliasThree'],
      declaredWorkCount: 58
    });

    expect(parseCostuanCollectionTitle('SynthGamma(AliasFour) 合集 [35期][持续更新]')).toMatchObject({
      primaryName: 'SynthGamma',
      aliases: ['AliasFour'],
      declaredWorkCount: 35
    });
  });

  it('Round 2 [P0-1, P1-6, P3-3]: guarantees linear O(N) title parsing (ReDoS-proof), respects COS word boundary, strips modifiers & region/count leading tags', () => {
    // P0-1: adversarial repeated modifier patterns MUST finish in linear time (< 50ms)
    const adversarialNoHeji = `${'写真图片'.repeat(40)}X`;
    const adversarialWithHeji = `${'写真图片'.repeat(40)}合集`;
    const adversarialOverlap = `${'微密私房福利写真图片包'.repeat(30)}X`;
    const startMs = performance.now();
    parseCostuanCollectionTitle(adversarialNoHeji);
    parseCostuanCollectionTitle(adversarialWithHeji);
    parseCostuanCollectionTitle(adversarialOverlap);
    const elapsedMs = performance.now() - startMs;
    expect(elapsedMs).toBeLessThan(50);

    // P1-6: English/Pinyin creator names ending in "cos" MUST NOT be truncated; site modifiers MUST NOT leak
    expect(parseCostuanCollectionTitle('Marcos 写真图片包合集 [50套][持续更新]').primaryName).toBe('Marcos');
    expect(parseCostuanCollectionTitle('Nicos 写真合集 [20套]').primaryName).toBe('Nicos');
    expect(parseCostuanCollectionTitle('Tacos COSPLAY写真合集 [15套]').primaryName).toBe('Tacos');
    expect(parseCostuanCollectionTitle('Micos 写真图片包合集[10套][Cosplay][持续更新]').primaryName).toBe('Micos');
    expect(parseCostuanCollectionTitle('SynthAlpha 微博 COSPLAY写真图片包合集 [50套][持续更新]').primaryName).toBe('SynthAlpha');
    expect(parseCostuanCollectionTitle('SynthBeta 韩国美女 COSPLAY写真图片包合集 [80套]').primaryName).toBe('SynthBeta');
    expect(parseCostuanCollectionTitle('SynthEps 美女写真图片包合集[80套][Cosplay][持续更新]').primaryName).toBe('SynthEps');
    expect(parseCostuanCollectionTitle('SynthZeta 写真 [30套][合集]').primaryName).toBe('SynthZeta');

    // P3-3: region / newcomer / count leading bracket tags stripped cleanly
    expect(parseCostuanCollectionTitle('[韩国]【189套】[新人] SynthRegion 合集').primaryName).toBe('SynthRegion');
    expect(parseCostuanCollectionTitle('[日本][欧美] SynthWorld 写真合集 [40套]').primaryName).toBe('SynthWorld');
  });

  it('Round 2 [P1-1, P1-2, P1-3, P1-4, P1-5, P1-7]: covers bare ranges with media, bracketed date prefixes, verb-led updates, creator-stripped numbering, NO-dash numeric titles, and rear-numbered works', () => {
    // P1-1: bare numeric ranges (with media, reversed, or prefixed) NEVER downgrade to right endpoint (ord:10 / ord:2023)
    const bareRangeHtml = `
      <h2>资源目录</h2>
      <p>001-010 早期合集包 [320P-1.2GB]</p>
      <p>050-010 倒序合集 [100P]</p>
      <p>早期作品 001-010 汇总</p>
      <p>2021-2023 历年精选 [100P]</p>
      <p>2025-12 圣诞私房 [40P]</p>
    `;
    const parsedBareRanges = parseCostuanCollectionHtml(bareRangeHtml);
    expect(parsedBareRanges.rangeLinesSkipped).toBe(2);
    expect(parsedBareRanges.unparsedLines).toEqual(['050-010 倒序合集 [100P]']);
    expect(parsedBareRanges.entries.map((e) => ({ order: e.sourceOrder, title: e.cleanTitle }))).toEqual([
      { order: null, title: '2021-2023 历年精选' },
      { order: null, title: '2025-12 圣诞私房' }
    ]);

    // P1-2: bracketed update-date prefixes immediately before non-NO/VOL text preserve order & contentHash stability
    const bracketDateHtml = `
      <h2>资源目录</h2>
      <p>【2026.01.02更新】SynthCreator81 NO.050 甘雨 [40P-150MB]</p>
      <p>【2026.01.02更新】051 校园双马尾 [32P-110MB]</p>
      <p>[2026-01-02更新]圣诞私房 [40P]</p>
    `;
    const parsedBracketDate = parseCostuanCollectionHtml(bracketDateHtml, { creatorNames: ['SynthCreator81'] });
    expect(parsedBracketDate.unparsedLines).toEqual([]);
    expect(parsedBracketDate.lastUpdateNote).toBe('【2026.01.02更新】');
    expect(parsedBracketDate.entries.map((e) => ({ order: e.sourceOrder, title: e.cleanTitle }))).toEqual([
      { order: 50, title: '甘雨' },
      { order: 51, title: '校园双马尾' },
      { order: null, title: '圣诞私房' }
    ]);
    const parsedWithoutBracketDate = parseCostuanCollectionHtml(
      `<h2>资源目录</h2><p>SynthCreator81 NO.050 甘雨 [40P-150MB]</p>`,
      { creatorNames: ['SynthCreator81'] }
    );
    expect(parsedBracketDate.entries[0]!.contentHash).toBe(parsedWithoutBracketDate.entries[0]!.contentHash);

    // P1-3: verb-led date updates with numbered works (no media tail) MUST NOT be swallowed; pure announcements stay skipped
    const verbUpdateHtml = `
      <h2>资源目录</h2>
      <p>2026.01.02更新：共更新3套</p>
      <p>2026.01.02更新：更新至NO.050</p>
      <p>2026.01.02更新：补档 NO.042 紫阳花</p>
      <p>2026.01.02更新：新增 NO.050 原神 甘雨</p>
      <p>2026.01.02更新：更新至NO.051 甘雨</p>
    `;
    const parsedVerbUpdate = parseCostuanCollectionHtml(verbUpdateHtml);
    expect(parsedVerbUpdate.unparsedLines).toEqual([]);
    expect(parsedVerbUpdate.entries.map((e) => ({ order: e.sourceOrder, title: e.cleanTitle }))).toEqual([
      { order: 42, title: '紫阳花' },
      { order: 50, title: '原神 甘雨' },
      { order: 51, title: '甘雨' }
    ]);
    const parsedDirectNo42 = parseCostuanCollectionHtml(`<h2>资源目录</h2><p>NO.042 紫阳花</p>`);
    expect(parsedVerbUpdate.entries[0]!.contentHash).toBe(parsedDirectNo42.entries[0]!.contentHash);

    // P1-4: creator stripping before range/numbering + reject mid-title franchise numbers & bare years
    const creatorDigitParsed = parseCostuanCollectionHtml(
      `<h2>资源目录</h2><p>007SynthFairy 圣诞私房 [30P]</p>`,
      { creatorNames: ['007SynthFairy'] }
    );
    expect(creatorDigitParsed.entries).toHaveLength(1);
    expect(creatorDigitParsed.entries[0]).toMatchObject({ sourceOrder: null, cleanTitle: '圣诞私房' });

    const symbolCreatorParsed = parseCostuanCollectionHtml(
      `<h2>资源目录</h2><p>@Synth 042 [ARTGRAVIA] Vol.150-151 [44P]</p>`,
      { creatorNames: ['@Synth'] }
    );
    expect(symbolCreatorParsed.rangeLinesSkipped).toBe(0);
    expect(symbolCreatorParsed.entries).toHaveLength(1);
    expect(symbolCreatorParsed.entries[0]).toMatchObject({
      sourceOrder: 42,
      cleanTitle: '[ARTGRAVIA] Vol.150-151'
    });

    const franchiseYearParsed = parseCostuanCollectionHtml(`
      <h2>资源目录</h2>
      <p>赛博朋克 2077 露西 [50P-200MB]</p>
      <p>少女前线 416 女仆 [30P]</p>
      <p>NO.416 真实编号四一六 [28P]</p>
      <p>2025 圣诞特别篇 [40P]</p>
    `);
    expect(franchiseYearParsed.collisionOrders).toEqual([]);
    expect(franchiseYearParsed.entries.map((e) => ({ order: e.sourceOrder, key: e.entryKey, title: e.cleanTitle }))).toEqual([
      { order: null, key: expect.stringMatching(/^unnum:/), title: '赛博朋克 2077 露西' },
      { order: null, key: expect.stringMatching(/^unnum:/), title: '少女前线 416 女仆' },
      { order: 416, key: 'ord:416', title: '真实编号四一六' },
      { order: null, key: expect.stringMatching(/^unnum:/), title: '2025 圣诞特别篇' }
    ]);

    // P1-5: NO.xxx - <digit-led character/year/age/spaced-dash title> preserved as valid single-set works
    const dashNumericTitles = parseCostuanCollectionHtml(`
      <h2>资源目录</h2>
      <p>NO.001 - 2B女仆 [30P]</p>
      <p>NO.002 - 2025圣诞 [30P]</p>
      <p>NO.003 - 18岁生日 [40P]</p>
      <p>NO.004 - 02 国家队 [40P]</p>
      <p>NO.010 - 02 国家队 [40P]</p>
    `);
    expect(dashNumericTitles.rangeLinesSkipped).toBe(0);
    expect(dashNumericTitles.unparsedLines).toEqual([]);
    expect(dashNumericTitles.entries.map((e) => ({ order: e.sourceOrder, title: e.cleanTitle }))).toEqual([
      { order: 1, title: '2B女仆' },
      { order: 2, title: '2025圣诞' },
      { order: 3, title: '18岁生日' },
      { order: 4, title: '02 国家队' },
      { order: 10, title: '02 国家队' }
    ]);

    // P1-7: rear-numbered works preserve preceding title segment
    const rearNumbered = parseCostuanCollectionHtml(`
      <h2>资源目录</h2>
      <p>原神 甘雨 NO.005 [40P-150MB]</p>
      <p>女仆装 VOL.02 [30P-100MB]</p>
    `);
    expect(rearNumbered.entries.map((e) => ({ order: e.sourceOrder, label: e.sourceOrderLabel, title: e.cleanTitle }))).toEqual([
      { order: 5, label: 'NO.005', title: '原神 甘雨' },
      { order: 2, label: 'VOL.002', title: '女仆装' }
    ]);
  });

  it('Round 2 [P2-1, P2-2, P2-3, P2-4, P3-2]: strips HTML comments/scripts upfront, blocks prose NO.<n> & NO.1st, supports bracketed directory headings, bare dashed numbers, and multi-date lines', () => {
    // P2-1 + P3-2: commented-out headings / #download-box / <del> and <script> cannot hijack real directory; multi-date picks latest
    const commentScriptHtml = `
      <!-- <h2>资源目录</h2> <p>NO.999 注释假条目 [10P]</p> -->
      <p>历史记录：2025.12.01更新，2026.01.08最新更新</p>
      <script>const fake = '<h2>资源目录</h2><div id="download-box">';</script>
      <style>.x::after { content: "<h2>资源目录</h2>"; }</style>
      <h2>【资源目录】</h2>
      <!-- <div id="download-box"> -->
      <!-- <del> -->
      <p>NO.001 真实条目一 [25P-90MB]</p>
      <p>01-校园写真 [25P]</p>
      <p>002-海滩写真 [25P]</p>
      <p>03 - 森林写真 [25P]</p>
      <p>NO.1st 纪念写真 [30P]</p>
      <p>注意：编号 NO.100 之前请到网盘旧目录查找</p>
      <p>目前更新至 NO.189，后续持续更新</p>
    `;
    const parsed = parseCostuanCollectionHtml(commentScriptHtml);
    expect(parsed.lastUpdateNote).toBe('2026.01.08最新更新');
    // P2-2: prose sentences containing NO.100 / NO.189 go to unparsedLines; NO.1st stays unnumbered
    expect(parsed.unparsedLines).toEqual([
      '注意：编号 NO.100 之前请到网盘旧目录查找',
      '目前更新至 NO.189，后续持续更新'
    ]);
    // P2-4: 01-, 002-, 03 - all keep clean numeric order without leading "- "
    expect(parsed.entries.map((e) => ({ order: e.sourceOrder, title: e.cleanTitle }))).toEqual([
      { order: 1, title: '真实条目一' },
      { order: 1, title: '校园写真' },
      { order: 2, title: '海滩写真' },
      { order: 3, title: '森林写真' },
      { order: null, title: 'NO.1st 纪念写真' }
    ]);

    // P2-3: bracketed & annotated headings + whitespace in closing tag all scope cleanly
    for (const heading of [
      '<h2>[作品目录]</h2>',
      '<h2>资源目录[持续更新]</h2>',
      '<h2>资源目录 - 共189套</h2 >',
      '<h2>【资源目录】持续更新</h2>'
    ]) {
      const scoped = parseCostuanCollectionHtml(
        `<p>顶部无关长篇介绍文案不应污染目录</p>${heading}<p>NO.001 单套作品 [20P]</p>`
      );
      expect(scoped.unparsedLines).toEqual([]);
      expect(scoped.entries.map((e) => e.sourceOrder)).toEqual([1]);
    }
  });

  it('Round 3 [R2-P1-1..3, R2-P2-1..2, R2-P3-1..2]: locks spaced-dash range rejection, glued bare ranges, bracketed NO/VOL, script literal comment, MM-DD/spaced-year bare orders, and glued creator stripping', () => {
    // R2-P1-1: spaced-dash real/malformed ranges MUST NOT be fabricated as single works; prefixed numeric titles preserved
    const r2P11Ranges = parseCostuanCollectionHtml(`
      <h2>资源目录</h2>
      <p>NO.001 - 010 早期合集 [320P-1.2GB]</p>
      <p>NO.026 - 018 倒序 [100P]</p>
      <p>NO.001 - 010 共10套 [320P-1.2GB]</p>
      <p>NO.001 - 010 (合集) [320P]</p>
      <p>NO.000 - 010 零起点 [100P]</p>
    `);
    expect(r2P11Ranges.entries).toEqual([]);
    expect(r2P11Ranges.rangeLinesSkipped).toBe(3);
    expect(r2P11Ranges.unparsedLines).toEqual([
      'NO.026 - 018 倒序 [100P]',
      'NO.000 - 010 零起点 [100P]'
    ]);

    const r2P11Works = parseCostuanCollectionHtml(`
      <h2>资源目录</h2>
      <p>UnknownCreator NO.001 - 2B女仆 [30P]</p>
      <p>UnknownCreator NO.002 - 2025圣诞 [30P]</p>
      <p>NO.003 - 2025 圣诞</p>
      <p>NO.004 - 02 国家队 [40P]</p>
    `);
    expect(r2P11Works.unparsedLines).toEqual([]);
    expect(r2P11Works.rangeLinesSkipped).toBe(0);
    expect(r2P11Works.entries.map((e) => ({ order: e.sourceOrder, title: e.cleanTitle }))).toEqual([
      { order: 1, title: 'UnknownCreator 2B女仆' },
      { order: 2, title: 'UnknownCreator 2025圣诞' },
      { order: 3, title: '2025 圣诞' },
      { order: 4, title: '02 国家队' }
    ]);

    // R2-P1-2: glued & punctuated bare numeric ranges NEVER fabricate ord:1/ord:50 via Step 6; numeric title dashes still pass
    const r2P12Ranges = parseCostuanCollectionHtml(`
      <h2>资源目录</h2>
      <p>001-010合集 [320P-1.2GB]</p>
      <p>001-010合集</p>
      <p>050-010倒序合集 [100P]</p>
      <p>001-010(合集) [320P]</p>
      <p>001-010【早期】[320P]</p>
      <p>001-010：早期合集 [320P]</p>
      <p>001-010/早期 [320P]</p>
      <p>01-2B女仆 [30P]</p>
      <p>002-18岁生日 [40P]</p>
      <p>003-2025圣诞 [30P]</p>
    `);
    expect(r2P12Ranges.rangeLinesSkipped).toBe(6);
    expect(r2P12Ranges.unparsedLines).toEqual(['050-010倒序合集 [100P]']);
    expect(r2P12Ranges.entries.map((e) => ({ order: e.sourceOrder, title: e.cleanTitle }))).toEqual([
      { order: 1, title: '2B女仆' },
      { order: 2, title: '18岁生日' },
      { order: 3, title: '2025圣诞' }
    ]);

    // R2-P1-3: bracket-wrapped 【NO.005】 / [NO.005] / (NO.005) / 【VOL.002】 parse cleanly with wrapper brackets stripped
    const r2P13Brackets = parseCostuanCollectionHtml(`
      <h2>资源目录</h2>
      <p>【NO.005】原神 甘雨 [40P]</p>
      <p>[NO.006] 原神 刻晴 [40P]</p>
      <p>(NO.007) 原神 申鹤 [40P]</p>
      <p>原神 雷电将军 (NO.008) [40P]</p>
      <p>【VOL.002】女仆装 [30P]</p>
      <p>【NO.009】无媒体尾作品</p>
    `);
    expect(r2P13Brackets.unparsedLines).toEqual([]);
    expect(r2P13Brackets.entries.map((e) => ({ order: e.sourceOrder, label: e.sourceOrderLabel, title: e.cleanTitle }))).toEqual([
      { order: 5, label: 'NO.005', title: '原神 甘雨' },
      { order: 6, label: 'NO.006', title: '原神 刻晴' },
      { order: 7, label: 'NO.007', title: '原神 申鹤' },
      { order: 8, label: 'NO.008', title: '原神 雷电将军' },
      { order: 2, label: 'VOL.002', title: '女仆装' },
      { order: 9, label: 'NO.009', title: '无媒体尾作品' }
    ]);

    // R2-P2-1: literal '<!--' inside <script> MUST NOT swallow the directory body
    const r2P21Script = parseCostuanCollectionHtml(
      `<script>const x='<!--';</script><h2>资源目录</h2><p>NO.001 作品 [20P]</p><!-- end -->`
    );
    expect(r2P21Script.unparsedLines).toEqual([]);
    expect(r2P21Script.entries.map((e) => ({ order: e.sourceOrder, title: e.cleanTitle }))).toEqual([
      { order: 1, title: '作品' }
    ]);

    // R2-P2-2: spaced 4-digit year after bare order & mid-title MM-DD dates after bare order are preserved
    const r2P22Dates = parseCostuanCollectionHtml(`
      <h2>资源目录</h2>
      <p>001 - 2025 圣诞 [30P]</p>
      <p>002 05-01 劳动节 [30P]</p>
      <p>003 12-25 圣诞 [30P]</p>
    `);
    expect(r2P22Dates.rangeLinesSkipped).toBe(0);
    expect(r2P22Dates.unparsedLines).toEqual([]);
    expect(r2P22Dates.entries.map((e) => ({ order: e.sourceOrder, title: e.cleanTitle }))).toEqual([
      { order: 1, title: '2025 圣诞' },
      { order: 2, title: '05-01 劳动节' },
      { order: 3, title: '12-25 圣诞' }
    ]);

    // R2-P3-1: exact known creator name glued directly before NO. is stripped cleanly from cleanTitle
    const r2P31Glued = parseCostuanCollectionHtml(`<h2>资源目录</h2><p>测试博主NO.050 甘雨 [40P]</p>`, {
      creatorNames: ['测试博主']
    });
    expect(r2P31Glued.entries).toHaveLength(1);
    expect(r2P31Glued.entries[0]).toMatchObject({ sourceOrder: 50, cleanTitle: '甘雨' });
  });

  it('Phase 4B [post:583 class]: strips unbracketed compound region/category title modifiers in O(N), merges post title identity, strips cross-script bilingual names & sub-segments, preserves embeddedVol, and parses [MP4-211MB]', () => {
    // 1. Unbracketed compound region/category leading modifiers stripped safely
    expect(parseCostuanCollectionTitle('韩国美女SampleLatin한글이름合集[49套]')).toMatchObject({
      primaryName: 'SampleLatin한글이름',
      aliases: [],
      declaredWorkCount: 49
    });
    expect(parseCostuanCollectionTitle('韩国美女SampleLatin 한글이름写真合集[49套]')).toMatchObject({
      primaryName: 'SampleLatin 한글이름',
      aliases: [],
      declaredWorkCount: 49
    });
    expect(parseCostuanCollectionTitle('日本模特 SampleName 图集合集')).toMatchObject({
      primaryName: 'SampleName'
    });
    expect(parseCostuanCollectionTitle('泰国网红 SampleThai 写真合集 [20套]')).toMatchObject({
      primaryName: 'SampleThai',
      declaredWorkCount: 20
    });
    expect(parseCostuanCollectionTitle('欧美美女 SampleEuro 写真合集')).toMatchObject({
      primaryName: 'SampleEuro'
    });
    expect(parseCostuanCollectionTitle('韩模 SampleKr 合集 [15套]').primaryName).toBe('SampleKr');
    expect(parseCostuanCollectionTitle('日模 SampleJp 合集 [15套]').primaryName).toBe('SampleJp');
    expect(parseCostuanCollectionTitle('国模 SampleCn 合集 [15套]').primaryName).toBe('SampleCn');
    expect(parseCostuanCollectionTitle('国模美女 SampleCnTwo 合集 [15套]').primaryName).toBe('SampleCnTwo');

    // Fail-closed: non-region creator names & standalone generic words MUST NOT be over-stripped; O(N) ReDoS check
    expect(parseCostuanCollectionTitle('美女SampleGirl 写真合集 [20套]').primaryName).toBe('美女SampleGirl');
    expect(parseCostuanCollectionTitle('少女SampleGirl 合集 [10套]').primaryName).toBe('少女SampleGirl');
    expect(parseCostuanCollectionTitle('美女 合集 [10套]').primaryName).toBe('美女');
    expect(parseCostuanCollectionTitle('少女 合集 [10套]').primaryName).toBe('少女');
    expect(parseCostuanCollectionTitle('韩国美女 合集 [10套]').primaryName.length).toBeGreaterThan(0);

    const redosStart = performance.now();
    parseCostuanCollectionTitle(`${'韩国美女'.repeat(40)}X`);
    parseCostuanCollectionTitle(`${'日本模特韩模'.repeat(30)}合集`);
    expect(performance.now() - redosStart).toBeLessThan(50);

    // 2. Full synthetic post:583-class Korean bilingual directory via CostuanUpstreamAdapter.parseCollectionContent
    const adapter = new CostuanUpstreamAdapter();
    const bilingualPost = {
      wpPostId: 9583,
      sourceCollectionId: 'post:9583',
      title: '韩国美女SampleLatin한글이름合集[49套]',
      modifiedGmt: '2026-12-18T00:00:00',
      categories: [31],
      contentHtml: `
        <h2>资源目录</h2>
        <p>SampleLatin 한글이름 001 PUBLISHER_VOL144</p>
        <p>SampleLatin한글이름 002 PUBLISHER_VOL145</p>
        <p>SampleLatin 027 PUBLISHER_VOL200 [65P]</p>
        <p>SampleLatin 028 PUBLISHER_VOL201</p>
        <p>한글이름 035 PUBLISHER_VOL210</p>
        <p>SampleLatin 042 Special Clip [MP4-211MB]</p>
        <p>SampleLatin 한글이름 043 Behind Scenes [MOV / 1.2GB]</p>
        <p>SampleLatin 044 Photobook [PDF-45MB]</p>
        <p>SampleLatin 045 Bonus Video [V-211MB]</p>
        <p>SampleLatin 한글이름 049 Final Set [50P-240MB]</p>
      `
    };

    for (const localNames of [['SampleLatin'], []] as const) {
      const parsed = adapter.parseCollectionContent(bilingualPost, localNames);
      expect(parsed.unparsedLines).toEqual([]);
      expect(evaluateParseCircuitBreaker(parsed, 0).tripped).toBe(false);
      expect(parsed.entries.map((e) => e.sourceOrder)).toEqual([1, 2, 27, 28, 35, 42, 43, 44, 45, 49]);
      expect(parsed.entries.every((e) => e.prefixKind === 'BARE_NUM')).toBe(true);

      expect(parsed.entries[0]).toMatchObject({
        entryKey: 'ord:1',
        sourceOrder: 1,
        cleanTitle: 'PUBLISHER_VOL144',
        embeddedVol: 'VOL.144'
      });
      expect(parsed.entries[2]).toMatchObject({
        entryKey: 'ord:27',
        sourceOrder: 27,
        cleanTitle: 'PUBLISHER_VOL200',
        embeddedVol: 'VOL.200',
        declaredImages: 65
      });
      expect(parsed.entries[3]).toMatchObject({
        entryKey: 'ord:28',
        sourceOrder: 28,
        cleanTitle: 'PUBLISHER_VOL201',
        embeddedVol: 'VOL.201'
      });
      expect(parsed.entries[4]).toMatchObject({
        entryKey: 'ord:35',
        sourceOrder: 35,
        cleanTitle: 'PUBLISHER_VOL210',
        embeddedVol: 'VOL.210'
      });
      expect(parsed.entries[5]).toMatchObject({
        entryKey: 'ord:42',
        sourceOrder: 42,
        cleanTitle: 'Special Clip',
        mediaSummary: 'MP4-211MB',
        declaredImages: null,
        declaredVideos: null,
        declaredBytes: 211 * 1024 * 1024
      });
      expect(parsed.entries[6]).toMatchObject({
        entryKey: 'ord:43',
        sourceOrder: 43,
        cleanTitle: 'Behind Scenes',
        declaredVideos: null,
        declaredBytes: Math.round(1.2 * 1024 * 1024 * 1024)
      });
      expect(parsed.entries[7]).toMatchObject({
        entryKey: 'ord:44',
        sourceOrder: 44,
        cleanTitle: 'Photobook',
        declaredVideos: null,
        declaredBytes: 45 * 1024 * 1024
      });
      expect(parsed.entries[8]).toMatchObject({
        entryKey: 'ord:45',
        sourceOrder: 45,
        cleanTitle: 'Bonus Video',
        declaredVideos: null,
        declaredBytes: 211 * 1024 * 1024
      });
    }

    // 3. Two-pass alias stripping when title uses parenthesized alias `NameA(AliasB)` and body writes `NameA AliasB 001 ...`
    const parenAliasParsed = adapter.parseCollectionContent(
      {
        wpPostId: 9584,
        sourceCollectionId: 'post:9584',
        title: '韩国美女SampleLatin(한글이름)写真合集[10套]',
        modifiedGmt: '2026-12-18T00:00:00',
        categories: [31],
        contentHtml: `<h2>资源目录</h2><p>SampleLatin 한글이름 001 PUBLISHER_VOL144</p>`
      },
      []
    );
    expect(parenAliasParsed.unparsedLines).toEqual([]);
    expect(parenAliasParsed.entries[0]).toMatchObject({
      sourceOrder: 1,
      prefixKind: 'BARE_NUM',
      cleanTitle: 'PUBLISHER_VOL144',
      embeddedVol: 'VOL.144'
    });
  });

  it('Phase 4B [Safety + P3-1 + P3-2]: preserves strict mid-line/year/range/empty-bracket guards, narrows single-char range quantifiers, and supports glued creator before NO.xxx - <numeric title>', () => {
    // 1. Strict negative safety under bilingual creator context (never fabricates sourceOrder)
    const safetyParsed = parseCostuanCollectionHtml(
      `
        <h2>资源目录</h2>
        <p>赛博朋克 2077 露西 [50P-200MB]</p>
        <p>少女前线 416 女仆 [30P]</p>
        <p>2025 圣诞特别篇 [40P]</p>
        <p>001-010 合集</p>
        <p>001-010套</p>
        <p>001-010 共10套 [320P]</p>
        <p>NO.001 - 010 早期合集 [320P]</p>
        <p>SampleLatin 赛博朋克 2077 露西</p>
        <p>SampleLatin 2025 圣诞公告</p>
        <p>NO.010 仅格式标签 [MP4]</p>
        <p>NO.011 仅画质标签 [MP4 4K]</p>
      `,
      { creatorNames: ['SampleLatin한글이름'] }
    );
    expect(safetyParsed.rangeLinesSkipped).toBe(4);
    expect(safetyParsed.unparsedLines).toEqual([
      'SampleLatin 赛博朋克 2077 露西',
      'SampleLatin 2025 圣诞公告'
    ]);
    expect(
      safetyParsed.entries.map((e) => ({ order: e.sourceOrder, title: e.cleanTitle, media: e.mediaSummary }))
    ).toEqual([
      { order: null, title: '赛博朋克 2077 露西', media: '50P-200MB' },
      { order: null, title: '少女前线 416 女仆', media: '30P' },
      { order: null, title: '2025 圣诞特别篇', media: '40P' },
      { order: 10, title: '仅格式标签 [MP4]', media: null },
      { order: 11, title: '仅画质标签 [MP4 4K]', media: null }
    ]);

    // 2. P3-1: ordinary words containing 套/期/部/集 (圣诞套装, 五一假期, 摄影部) are no longer falsely rejected as range summaries
    const p31Parsed = parseCostuanCollectionHtml(`
      <h2>资源目录</h2>
      <p>002 12-25 圣诞套装 [30P]</p>
      <p>001 05-01 五一假期 [30P]</p>
      <p>NO.004 - 02 摄影部 [40P]</p>
      <p>001-010套</p>
      <p>001-010 共10套</p>
      <p>NO.001 - 010 早期合集 [320P]</p>
    `);
    expect(p31Parsed.rangeLinesSkipped).toBe(3);
    expect(p31Parsed.unparsedLines).toEqual([]);
    expect(p31Parsed.entries.map((e) => ({ order: e.sourceOrder, title: e.cleanTitle }))).toEqual([
      { order: 2, title: '12-25 圣诞套装' },
      { order: 1, title: '05-01 五一假期' },
      { order: 4, title: '02 摄影部' }
    ]);

    // 3. P3-2: known creator glued directly before NO.xxx - <numeric title> parses cleanly while unknown prefix ranges stay rejected
    const p32Parsed = parseCostuanCollectionHtml(
      `
        <h2>资源目录</h2>
        <p>测试博主NO.051 - 2B女仆 [30P]</p>
        <p>UnknownCreator NO.026 - 018 倒序 [100P]</p>
      `,
      { creatorNames: ['测试博主'] }
    );
    expect(p32Parsed.entries.map((e) => ({ order: e.sourceOrder, title: e.cleanTitle }))).toEqual([
      { order: 51, title: '2B女仆' }
    ]);
    expect(p32Parsed.unparsedLines).toEqual(['UnknownCreator NO.026 - 018 倒序 [100P]']);
  });
});

describe('Phase 3B: CostuanUpstreamAdapter network contract, dual-source E2E & cross-module compatibility', () => {
  let root = '';
  let databaseManager: (typeof import('../src/db/database.js'))['databaseManager'];
  let UpstreamRadarService: (typeof import('../src/services/upstream/upstream-radar-service.js'))['UpstreamRadarService'];
  let UpstreamStagingService: (typeof import('../src/services/upstream/upstream-staging-service.js'))['UpstreamStagingService'];
  let getUpstreamAdapter: (typeof import('../src/services/upstream/upstream-adapter-registry.js'))['getUpstreamAdapter'];
  let listRegisteredUpstreamAdapters: (typeof import('../src/services/upstream/upstream-adapter-registry.js'))['listRegisteredUpstreamAdapters'];
  let ArchiveCatalogServiceCtor: typeof ArchiveCatalogService;
  let ResourceCatalogBuilderCtor: typeof ResourceCatalogBuilder;
  let ResourceCatalogReadModelCtor: typeof ResourceCatalogReadModel;
  let CompanionReadServiceCtor: typeof CompanionReadService;
  let SourceEvidenceServiceCtor: typeof SourceEvidenceService;

  let SafeArchiveUnpackerCtor: typeof SafeArchiveUnpacker;
  let UpstreamPasswordVaultCtor: typeof UpstreamPasswordVault;
  let CostuanUpstreamAdapterCtor: typeof CostuanUpstreamAdapter;
  let app: ReturnType<typeof import('../src/app.js')['createApp']>;
  let bridgeToken = '';

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cosgallery-phase3b-costuan-'));
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('COS_GALLERY_MODE', '1');
    for (const [key, dir] of Object.entries({
      DATA_ROOT: path.join(root, 'data'),
      GALLERY_ROOT: path.join(root, 'gallery'),
      DB_DIR: path.join(root, 'db'),
      THUMBNAILS_DIR: path.join(root, 'thumbs'),
      PREVIEWS_DIR: path.join(root, 'previews')
    })) {
      vi.stubEnv(key, dir);
      await fs.mkdir(dir, { recursive: true });
    }

    vi.resetModules();
    ({ databaseManager } = await import('../src/db/database.js'));
    ({ CostuanUpstreamAdapter: CostuanUpstreamAdapterCtor, getUpstreamAdapter, listRegisteredUpstreamAdapters } =
      await import('../src/services/upstream/upstream-adapters.js'));
    ({ UpstreamRadarService } = await import('../src/services/upstream/upstream-radar-service.js'));
    ({ UpstreamStagingService } = await import('../src/services/upstream/upstream-staging-service.js'));
    ({ SafeArchiveUnpacker: SafeArchiveUnpackerCtor } = await import(
      '../src/services/upstream/safe-archive-unpacker.js'
    ));
    ({ UpstreamPasswordVault: UpstreamPasswordVaultCtor } = await import(
      '../src/services/upstream/upstream-password-vault.js'
    ));
    ({ ArchiveCatalogService: ArchiveCatalogServiceCtor } = await import('../src/services/archive-catalog-service.js'));
    ({ ResourceCatalogBuilder: ResourceCatalogBuilderCtor } = await import('../src/services/resource-catalog-builder.js'));
    ({ ResourceCatalogReadModel: ResourceCatalogReadModelCtor } = await import('../src/services/resource-catalog-read-model.js'));
    ({ CompanionReadService: CompanionReadServiceCtor } = await import('../src/services/companion-read-service.js'));
    ({ SourceEvidenceService: SourceEvidenceServiceCtor } = await import('../src/services/source-evidence-service.js'));
    const { ArchiveBridgeService } = await import('../src/services/archive-bridge-service.js');
    const { createApp } = await import('../src/app.js');

    expect(databaseManager.connection).toBeTruthy();
    const resolvedGalleryRoot = path.resolve(path.join(root, 'gallery'));
    databaseManager.connection
      .prepare(
        `UPDATE storage_volumes
         SET root_path = ?, canonical_root_key = ?, is_enabled = 1, is_writable = 1, access_mode = 'read_write'
         WHERE id = 1`
      )
      .run(resolvedGalleryRoot, resolvedGalleryRoot.toLowerCase());
    bridgeToken = new ArchiveBridgeService().rotateToken();
    app = createApp();
  });

  afterAll(async () => {
    try {
      databaseManager?.close();
    } catch {
      // ignore close errors
    }
    vi.unstubAllEnvs();
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    const db = databaseManager.connection;
    db.exec(`
      DELETE FROM upstream_unpack_jobs;
      DELETE FROM upstream_staging_tasks;
      DELETE FROM upstream_staging_batches;
      DELETE FROM upstream_collection_deliveries;
      DELETE FROM upstream_catalog_entries;
      DELETE FROM upstream_subscriptions;
      DELETE FROM upstream_sources;
      DELETE FROM archive_catalog_local_fulfillments;
      DELETE FROM archive_catalog_source_bindings;
      DELETE FROM archive_catalog_work_decisions;
      DELETE FROM archive_catalog_source_works;
      DELETE FROM archive_catalog_deliveries;
      DELETE FROM archive_catalog_collections;
      DELETE FROM archive_catalog_creator_sources;
      DELETE FROM archive_catalog_creator_aliases;
      DELETE FROM archive_catalog_creator_gallery_labels;
      DELETE FROM archive_catalog_local_works;
      DELETE FROM archive_catalog_works;
      DELETE FROM archive_catalog_local_creator_folders;
      DELETE FROM archive_catalog_creators;
      DELETE FROM post_items;
      DELETE FROM posts;
      UPDATE folders SET avatar_image_id = NULL;
      DELETE FROM images;
      DELETE FROM folders;
    `);
  });

  it('registers built-in costuan adapter without pre-inserting upstream_sources rows and advertises supportsAutomatedStaging=true', () => {
    expect(listRegisteredUpstreamAdapters().map((adapter) => adapter.source)).toEqual(['ecytt', 'costuan']);
    const adapter = getUpstreamAdapter('costuan');
    expect(adapter).toBeInstanceOf(CostuanUpstreamAdapterCtor);
    expect(adapter).toMatchObject({
      source: 'costuan',
      adapterKind: 'wordpress-b2',
      supportsAutomatedStaging: true,
      defaultCategorySlugs: ['meituheji', 'qzhj', 'xrhj'],
      defaultExcludedCategoryIds: []
    });

    const db = databaseManager.connection;
    const rawCount = Number(
      (db.prepare(`SELECT COUNT(*) AS n FROM upstream_sources WHERE source = 'costuan'`).get() as { n: number }).n
    );
    expect(rawCount).toBe(0);

    const radar = new UpstreamRadarService(db);
    const listed = radar.listSources();
    expect(listed.map((s) => s.source)).toEqual(['ecytt', 'costuan']);
    expect(listed[1]).toMatchObject({
      source: 'costuan',
      adapterKind: 'wordpress-b2',
      enabled: false,
      supportsAutomatedStaging: true,
      mirrorDomains: [],
      activeDomain: null,
      categorySlugs: ['meituheji', 'qzhj', 'xrhj'],
      excludedCategoryIds: [],
      subscriptionCount: 0
    });
  });

  it('fails closed with CATEGORY_NOT_FOUND when configured slugs match 0 remote categories, and supports multi-page categories + mirror failover with zero cookies', async () => {
    const adapter = new CostuanUpstreamAdapter();
    const dnsLookupImpl = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const baseConfig = {
      source: 'costuan',
      adapterKind: 'wordpress-b2',
      displayName: 'Synth Costuan',
      enabled: true,
      mirrorDomains: ['costuan-b2-a.example', 'costuan-b2-b.example'],
      activeDomain: 'costuan-b2-a.example',
      categorySlugs: ['meituheji', 'qzhj', 'xrhj'],
      excludedCategoryIds: [],
      syncIntervalMinutes: 720,
      cursorModifiedGmt: null
    };

    // 1. All mirrors return only unrelated category (e.g. single-set zxxz) -> MUST fail closed with 422 CATEGORY_NOT_FOUND
    //    and NEVER request unfiltered `/wp-json/wp/v2/posts`!
    const seenUrlsFailClosed: string[] = [];
    const fetchAllUnmatched: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      seenUrlsFailClosed.push(url);
      const headers = new Headers(init?.headers);
      expect(headers.get('cookie')).toBeNull();
      return new Response(JSON.stringify([{ id: 99, slug: 'zxxz', count: 5813 }]), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' }
      });
    });

    await expect(
      adapter.fetchIndex({ config: baseConfig, fetchImpl: fetchAllUnmatched, dnsLookupImpl })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof UpstreamNetworkError &&
        err.code === 'CATEGORY_NOT_FOUND' &&
        err.status === 422
    );
    expect(seenUrlsFailClosed.some((u) => u.includes('/wp/v2/posts'))).toBe(false);

    // 2. Mirror 1 returns 0 matching categories -> failover to Mirror 2 which returns meituheji on category page 2
    const seenUrlsFailover: string[] = [];
    const fetchWithFailover: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      seenUrlsFailover.push(url);
      const headers = new Headers(init?.headers);
      expect(headers.get('cookie')).toBeNull();
      if (url.startsWith('https://costuan-b2-a.example/wp-json/wp/v2/categories')) {
        return new Response(JSON.stringify([{ id: 99, slug: 'zxxz', count: 5813 }]), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' }
        });
      }
      if (url.startsWith('https://costuan-b2-b.example/wp-json/wp/v2/categories') && !url.includes('page=2')) {
        return new Response(JSON.stringify([{ id: 10, slug: 'zxxz', count: 5813 }]), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-wp-totalpages': '2' }
        });
      }
      if (url.startsWith('https://costuan-b2-b.example/wp-json/wp/v2/categories') && url.includes('page=2')) {
        return new Response(JSON.stringify([{ id: 31, slug: 'meituheji', count: 2 }]), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-wp-totalpages': '2' }
        });
      }
      if (url.startsWith('https://costuan-b2-b.example/wp-json/wp/v2/posts')) {
        expect(url).toContain('categories=31');
        return new Response(
          JSON.stringify([
            {
              id: 5001,
              modified_gmt: '2026-12-18T02:00:00',
              categories: [31],
              title: { rendered: 'SynthDual（AliasDual）COSPLAY写真图片包合集 [12套][持续更新]' }
            }
          ]),
          {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' }
          }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const indexRes = await adapter.fetchIndex({ config: baseConfig, fetchImpl: fetchWithFailover, dnsLookupImpl });
    expect(indexRes.resolvedDomain).toBe('costuan-b2-b.example');
    expect(indexRes.items).toHaveLength(1);
    expect(indexRes.items[0]).toMatchObject({
      wpPostId: 5001,
      sourceCollectionId: 'post:5001'
    });
    expect(seenUrlsFailover.some((u) => u.startsWith('https://costuan-b2-a.example/wp-json/wp/v2/posts'))).toBe(false);

    // 3. [P3-1] Whitespace-only categorySlugs fall back to defaults, and non-positive/malformed category IDs are rejected fail-closed
    const fetchMalformedCatIds: typeof fetch = vi.fn(async () =>
      new Response(
        JSON.stringify([
          { id: 0, slug: 'meituheji', count: 10 },
          { id: -5, slug: 'qzhj', count: 5 },
          { id: 'bad-id', slug: 'xrhj', count: 3 }
        ]),
        { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
      )
    );
    await expect(
      adapter.fetchIndex({
        config: { ...baseConfig, categorySlugs: ['   ', ''] },
        fetchImpl: fetchMalformedCatIds,
        dnsLookupImpl
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof UpstreamNetworkError &&
        err.code === 'CATEGORY_NOT_FOUND' &&
        err.status === 422
    );

    // 4. [P2-5] fetchModifiedPosts incremental truncation (>500 modified posts) with exact [?&]page=(\d+) matching & zero cookies
    const requestedModPages: number[] = [];
    const fetchTruncated: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      expect(headers.get('cookie')).toBeNull();
      const pageMatch = /[?&]page=(\d+)/.exec(url);
      if (url.includes('_fields=id,modified_gmt') && !url.includes('include=') && pageMatch) {
        const page = Number(pageMatch[1]!);
        requestedModPages.push(page);
        const rows = Array.from({ length: 100 }, (_, idx) => ({
          id: page * 10000 + idx,
          modified_gmt: '2026-12-18T03:00:00'
        }));
        return new Response(JSON.stringify(rows), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-wp-totalpages': '6' }
        });
      }
      throw new Error(`Unexpected URL during truncation check: ${url}`);
    });
    const modRes = await adapter.fetchModifiedPosts(
      {
        config: baseConfig,
        fetchImpl: fetchTruncated,
        dnsLookupImpl
      },
      {
        cursorModifiedGmt: '2026-12-17T00:00:00',
        subscribedPostModifiedMap: new Map([[5001, '2026-12-17T00:00:00']])
      }
    );
    expect(requestedModPages).toEqual([1, 2, 3, 4, 5]);
    expect(modRes.incrementalTruncated).toBe(true);
    expect(modRes.isComplete).toBe(false);
    expect(modRes.posts).toEqual([]);
  });

  it('runs built-in ecytt + costuan dual-source E2E: cold-start, zero-cookie sync, cross-site dedup, costuan automated staging, Bridge v0.2.0 default, manual unpack & vault, and cross-module parity', async () => {
    const db = databaseManager.connection;
    const dnsLookupImpl = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);

    // 1. Seed canonical owned creator with 1 local work (NO.001) and active ecytt subscription
    const creatorId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_creators (canonical_name, normalized_name, seed_source, seed_source_creator_id, created_at, updated_at)
           VALUES ('SynthDual', 'synthdual', 'manual', 'sd-1', ?, ?)`
        )
        .run(NOW, NOW).lastInsertRowid
    );
    const galleryCreatorDir = path.join(root, 'gallery', 'SynthDual');
    const localWorkDir = path.join(galleryCreatorDir, 'NO.001 碧蓝航线 柴郡');
    await fs.mkdir(localWorkDir, { recursive: true });
    await fs.writeFile(path.join(localWorkDir, '001.jpg'), 'synthetic-jpg');
    const folderId = Number(
      db
        .prepare(`INSERT INTO folders (slug, name, folder_path, volume_id, role) VALUES ('synthdual', 'SynthDual', 'SynthDual', 1, 'normal')`)
        .run().lastInsertRowid
    );
    const localFolderId = Number(
      db
        .prepare(
          `INSERT INTO archive_catalog_local_creator_folders (
             creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at, volume_id
           ) VALUES (?, ?, ?, 'SynthDual', ?, 'SynthDual', 'matched', 1, ?, 1)`
        )
        .run(creatorId, folderId, path.resolve(path.join(root, 'gallery')), galleryCreatorDir, NOW).lastInsertRowid
    );
    const workId = Number(
      db
        .prepare(`INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at) VALUES (?, 'NO.001 碧蓝航线 柴郡', ?, ?)`)
        .run(creatorId, NOW, NOW).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO archive_catalog_local_works (
         local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name,
         parsed_source_order, image_count, video_count, total_bytes, match_status, is_active, scanned_at
       ) VALUES (?, ?, NULL, 'NO.001 碧蓝航线 柴郡', ?, 'NO.001 碧蓝航线 柴郡', 1, 30, 0, 125829120, 'matched', 1, ?)`
    ).run(localFolderId, workId, localWorkDir, NOW);

    // Mocked fetchImpl serving BOTH ecytt and costuan zero-cookie WP-JSON endpoints
    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      expect(headers.get('cookie')).toBeNull();
      if (url.startsWith('https://costuan-b2.example/wp-json/wp/v2/categories')) {
        return new Response(
          JSON.stringify([
            { id: 31, slug: 'meituheji', count: 1 },
            { id: 32, slug: 'qzhj', count: 0 }
          ]),
          { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
        );
      }
      if (url.startsWith('https://costuan-b2.example/wp-json/wp/v2/posts') && url.includes('include=5001')) {
        return new Response(
          JSON.stringify([
            {
              id: 5001,
              modified_gmt: '2026-12-18T02:00:00',
              categories: [31],
              title: { rendered: 'SynthDual（AliasDual）COSPLAY写真图片包合集 [3套][持续更新]' },
              content: {
                rendered: `
                  <h2>资源目录</h2>
                  <p>NO.001 碧蓝航线 柴郡 [30P-120MB]</p>
                  <p>2026.12.18更新：NO.005 明日方舟 银灰 [40P-160MB]</p>
                  <p>NO.006 绝区零 雅 [35P-140MB]</p>
                  <div id="download-box"><p>VIP 下载</p></div>
                `
              }
            }
          ]),
          { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
        );
      }
      if (url.startsWith('https://costuan-b2.example/wp-json/wp/v2/posts') && url.includes('per_page=1&orderby=modified')) {
        return new Response(
          JSON.stringify([{ id: 5001, modified_gmt: '2026-12-18T02:00:00' }]),
          { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
        );
      }
      if (url.startsWith('https://costuan-b2.example/wp-json/wp/v2/posts') && url.includes('_fields=id,modified_gmt,categories,title')) {
        return new Response(
          JSON.stringify([
            {
              id: 5001,
              modified_gmt: '2026-12-18T02:00:00',
              categories: [31],
              title: { rendered: 'SynthDual（AliasDual）COSPLAY写真图片包合集 [3套][持续更新]' }
            }
          ]),
          { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': '1' } }
        );
      }
      throw new Error(`Unexpected mocked fetch URL: ${url}`);
    });

    const radar = new UpstreamRadarService(db, { fetchImpl, dnsLookupImpl });

    // Configure ecytt & seed 1 overlapping entry (NO.012 明日方舟 银灰) + 1 ecytt-only entry (NO.013 独有作品)
    radar.updateSourceConfig('ecytt', {
      enabled: true,
      mirrorDomains: ['upstream-wp.example'],
      categorySlugs: ['cosplay-gallery']
    });
    const ecyttSubId = Number(
      db
        .prepare(
          `INSERT INTO upstream_subscriptions (
             source, creator_id, source_collection_id, wp_post_id, collection_title, is_active,
             last_modified_gmt, last_synced_at, last_sync_status, created_at, updated_at
           ) VALUES ('ecytt', ?, 'post:7001', 7001, 'SynthDual 合集', 1, '2026-12-18T01:00:00', ?, 'ok', ?, ?)`
        )
        .run(creatorId, NOW, NOW, NOW).lastInsertRowid
    );
    const ecyttEntry12 = Number(
      db
        .prepare(
          `INSERT INTO upstream_catalog_entries (
             subscription_id, source, entry_key, source_order, source_order_label,
             raw_title, clean_title, media_summary, declared_bytes,
             order_collision, is_active, first_seen_at, last_seen_at, content_hash, metadata_json
           ) VALUES (?, 'ecytt', 'ord:12', 12, 'NO.012', 'NO.012 明日方舟 银灰', '明日方舟 银灰', '40P 160MB', 167772160, 0, 1, ?, ?, 'h-e-12', '{}')`
        )
        .run(ecyttSubId, NOW, NOW).lastInsertRowid
    );
    const ecyttEntry13 = Number(
      db
        .prepare(
          `INSERT INTO upstream_catalog_entries (
             subscription_id, source, entry_key, source_order, source_order_label,
             raw_title, clean_title, media_summary, declared_bytes,
             order_collision, is_active, first_seen_at, last_seen_at, content_hash, metadata_json
           ) VALUES (?, 'ecytt', 'ord:13', 13, 'NO.013', 'NO.013 崩坏星穹 镜流', '崩坏星穹 镜流', '32P 130MB', 136314880, 0, 1, ?, ?, 'h-e-13', '{}')`
        )
        .run(ecyttSubId, NOW, NOW).lastInsertRowid
    );

    // 2. Configure costuan mirror lazily, preview cold-start (detects otherBoundSources=['ecytt']), commit & sync
    const savedCostuan = radar.updateSourceConfig('costuan', {
      enabled: false,
      mirrorDomains: ['costuan-b2.example']
    });
    expect(savedCostuan.categorySlugs).toEqual(['meituheji', 'qzhj', 'xrhj']);
    expect(savedCostuan.supportsAutomatedStaging).toBe(true);

    const preview = await radar.previewColdStartBindings('costuan');
    expect(preview.items).toHaveLength(1);
    expect(preview.items[0]).toMatchObject({
      recommendedCreatorId: creatorId,
      wpPostId: 5001,
      otherBoundSources: ['ecytt'],
      confidence: 'exact_unique'
    });

    const commitRes = radar.commitBatchBindings('costuan', {
      bindings: [
        {
          creatorId,
          wpPostId: 5001,
          collectionTitle: preview.items[0]!.title,
          declaredWorkCount: 3,
          categories: [31]
        }
      ]
    });
    expect(commitRes.boundCount).toBe(1);

    const syncRes = await radar.syncSource('costuan', { force: true });
    expect(syncRes).toMatchObject({
      source: 'costuan',
      resolvedDomain: 'costuan-b2.example',
      updatedCount: 1,
      circuitOpenCount: 0,
      errorCount: 0,
      isComplete: true
    });

    // 3. Cross-site read-only peerMatches & cluster-deduped summary
    //    ecytt netMissing = {NO.012 明日方舟 银灰, NO.013 崩坏星穹 镜流} (2)
    //    costuan netMissing = {NO.005 明日方舟 银灰, NO.006 绝区零 雅} (2; NO.001 is likely_owned_unaccepted via local work)
    //    Overlap cluster = (ecytt#12 <-> costuan#5) -> deduplicated total = 2 + 2 - 1 = 3!
    const costuanRec = radar.getCreatorReconciliation(creatorId, 'costuan');
    expect(costuanRec.counts.netMissing).toBe(2);
    expect(costuanRec.counts.likelyOwnedUnaccepted).toBe(1);
    const costuanOverlap = costuanRec.buckets.netMissing.find((item) => item.sourceOrder === 5)!;
    expect(costuanOverlap.peerMatches).toEqual([
      expect.objectContaining({ source: 'ecytt', entryId: ecyttEntry12, sourceOrderLabel: 'NO.012' })
    ]);

    const summary = radar.getSummary();
    expect(summary.subscribedCreators).toBe(1);
    expect(summary.ownedNetMissing).toBe(3);
    expect(summary.actionableBadgeCount).toBe(3);
    expect(summary.pipeline?.unscheduledOwnedNetMissing).toBe(3);
    expect(summary.bySource).toEqual([
      expect.objectContaining({ source: 'ecytt', supportsAutomatedStaging: true, ownedNetMissing: 2 }),
      expect.objectContaining({ source: 'costuan', supportsAutomatedStaging: true, ownedNetMissing: 2 })
    ]);

    // 4. Automated staging now accepts costuan; Bridge v0.2.0 default STILL claims ONLY ecytt (zero HOL blocking)
    const staging = new UpstreamStagingService(db);
    const costuanBatch = staging.createOrAppendBatch({
      source: 'costuan',
      entryIds: [costuanOverlap.entryId]
    });
    expect(costuanBatch.createdCount).toBe(1);
    db.prepare(`UPDATE upstream_staging_batches SET created_at = '2026-12-17T00:00:00.000Z' WHERE id = ?`).run(
      costuanBatch.batch.id
    );

    const ecyttBatch = staging.createOrAppendBatch({
      source: 'ecytt',
      entryIds: [ecyttEntry13]
    });
    expect(ecyttBatch.createdCount).toBe(1);
    const claimedV020 = staging.claimForBridge({ workerId: 'ext-v020' });
    expect(claimedV020).toMatchObject({
      batch: { id: ecyttBatch.batch.id },
      subscription: { source: 'ecytt' }
    });
    const claimedCostuan = staging.claimForBridge({ workerId: 'ext-v030', sources: ['ecytt', 'costuan'] });
    expect(claimedCostuan).toMatchObject({
      batch: { id: costuanBatch.batch.id },
      subscription: { source: 'costuan', collectionUrl: 'https://costuan-b2.example/5001.html' },
      siteProfile: {
        source: 'costuan',
        fileNamingProfile: 'pad3_7z',
        allowedFolderDepths: [1]
      },
      items: [expect.objectContaining({ expectedRemoteFilename: '005.7z' })]
    });

    // 5. Manual unpack inbox recognizes `costuan__SynthDual` and UpstreamPasswordVault handles encrypted costuan passwords
    const inboxRoot = path.join(root, 'unpack-inbox');
    await fs.mkdir(path.join(inboxRoot, '2026-12-18-manual', 'costuan__SynthDual'), { recursive: true });
    await fs.writeFile(
      path.join(inboxRoot, '2026-12-18-manual', 'costuan__SynthDual', '006.7z'),
      Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04])
    );

    const vault = new UpstreamPasswordVaultCtor(db);
    const createdPwd = vault.addEntry({
      source: 'costuan',
      label: 'Synth B2 Manual Password',
      password: 'synth-costuan-secret-01'
    });
    expect(createdPwd.source).toBe('costuan');
    expect(JSON.stringify(vault.listEntries('costuan'))).not.toContain('synth-costuan-secret-01');
    expect(vault.getCandidatePasswords('costuan')).toEqual(['synth-costuan-secret-01']);

    const unpacker = new SafeArchiveUnpackerCtor({ db });
    unpacker.saveSettings({
      unpackInboxRoot: inboxRoot,
      fileStableSeconds: 0
    });
    const scan = await unpacker.scanInbox();
    expect(scan.manualItems).toHaveLength(1);
    expect(scan.manualItems[0]).toMatchObject({
      inferredSource: 'costuan',
      inferredCreatorName: 'SynthDual',
      inferredCreatorId: creatorId,
      archiveName: '006.7z'
    });

    // 6. Cross-module parity on isolated :memory: DB (ArchiveCatalogService, CompanionReadService,
    //    SourceEvidenceService + checkedIdentityEvidence, ResourceCatalogBuilder fallback & dynamic mirror URL)
    const memDb = new DatabaseSync(':memory:');
    try {
      memDb.exec(schemaSql);
      const trapGallery = path.join(root, 'costuan-cross-module-gallery');
      const trapWorkDir = path.join(trapGallery, 'SynthCross', 'NO.048 Local Set');
      await fs.mkdir(trapWorkDir, { recursive: true });
      await fs.writeFile(path.join(trapWorkDir, '001.jpg'), 'synthetic-jpg');
      memDb
        .prepare(`UPDATE storage_volumes SET root_path = ?, canonical_root_key = ? WHERE id = 1`)
        .run(path.resolve(trapGallery), path.resolve(trapGallery).toLowerCase());
      memDb.exec(`
        INSERT INTO upstream_sources (
          source, adapter_kind, display_name, enabled, mirror_domains_json, active_domain,
          category_slugs_json, excluded_category_ids_json, created_at, updated_at
        ) VALUES ('costuan', 'wordpress-b2', 'Synth Costuan', 0, '[]', NULL, '["meituheji"]', '[]', '${NOW}', '${NOW}');
        INSERT INTO archive_catalog_creators (id, canonical_name, normalized_name, seed_source, seed_source_creator_id, created_at, updated_at)
        VALUES (1, 'SynthCross', 'synthcross', 'manual', 'sc-1', '${NOW}', '${NOW}'),
               (2, 'SynthOther', 'synthother', 'manual', 'sc-2', '${NOW}', '${NOW}');
        INSERT INTO folders (id, slug, name, folder_path, volume_id, role)
        VALUES (1, 'synthcross', 'SynthCross', 'SynthCross', 1, 'normal');
        INSERT INTO upstream_subscriptions (
          id, source, creator_id, source_collection_id, wp_post_id, collection_title, is_active, created_at, updated_at
        ) VALUES (901, 'costuan', 1, 'post:5001', 5001, 'SynthCross 合集', 1, '${NOW}', '${NOW}');
        INSERT INTO archive_catalog_collections (id, creator_id, source, source_collection_id, title, source_url, observed_at, is_active, created_at, updated_at)
        VALUES (501, 1, 'costuan', 'post:5001', 'Costuan Radar Collection', 'https://costuan.com/5001.html', '${NOW}', 1, '${NOW}', '${NOW}');
        INSERT INTO archive_catalog_works (id, creator_id, display_title, created_at, updated_at)
        VALUES (601, 1, 'NO.048 Different Title', '${NOW}', '${NOW}'),
               (602, 1, 'NO.001 Linked Work', '${NOW}', '${NOW}');
        INSERT INTO archive_catalog_source_works (id, work_id, collection_id, source, source_work_id, source_order, source_order_label, source_title, is_active, first_seen_at, last_seen_at)
        VALUES (701, 601, 501, 'costuan', 'post:5001:NO.048', 48, 'NO.048', 'Different Title', 1, '${NOW}', '${NOW}'),
               (702, 602, 501, 'costuan', 'post:5001:NO.001', 1, 'NO.001', 'Linked Work', 1, '${NOW}', '${NOW}');
      `);

      // 6a. ArchiveCatalogService: radar costuan collection must NOT cause ambiguous local match
      const catalogService = new ArchiveCatalogServiceCtor(memDb);
      const catalogScan = await catalogService.reconcileLocalRoot(trapGallery, undefined, { volumeId: 1 });
      expect(catalogScan.ambiguousWorks).toBe(0);

      // Attach local work for work 602 so ResourceCatalogBuilder includes work 602
      memDb.exec(`
        INSERT INTO archive_catalog_local_works (
          id, local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name,
          parsed_source_order, image_count, video_count, total_bytes, match_status, is_active, scanned_at
        ) VALUES (
          950,
          (SELECT id FROM archive_catalog_local_creator_folders WHERE creator_id = 1 LIMIT 1),
          602, NULL, 'NO.001 Linked Work', '/gallery/SynthCross/NO.001 Linked Work', 'NO.001 Linked Work',
          1, 10, 0, 1000, 'matched', 1, '${NOW}'
        );
      `);

      // 6b. ResourceCatalogBuilder: before mirror config, falls back to historical URL; after mirror config, uses dynamic mirror URL
      const builder = new ResourceCatalogBuilderCtor(memDb);
      const snapBeforeMirror = builder.generate(1);
      const rowBefore = snapBeforeMirror.page.items.find((item) => item.workId === 602);
      expect(rowBefore?.sources).toContainEqual(
        expect.objectContaining({ platform: 'costuan', url: 'https://costuan.com/5001.html' })
      );

      memDb.exec(`
        UPDATE upstream_sources
        SET mirror_domains_json = '["costuan-b2.example"]', active_domain = 'costuan-b2.example'
        WHERE source = 'costuan';
      `);
      const snapAfterMirror = builder.generate(1);
      const rowAfter = snapAfterMirror.page.items.find((item) => item.workId === 602);
      expect(rowAfter?.sources).toContainEqual(
        expect.objectContaining({ platform: 'costuan', url: 'https://costuan-b2.example/5001.html' })
      );

      // 6c. CompanionReadService: resolves BOTH dynamic mirror domain & www.costuan.com via post:5001
      const readModel = new ResourceCatalogReadModelCtor(memDb);
      readModel.rebuildCreator(1);
      const companion = new CompanionReadServiceCtor(memDb);
      const [mirrorMatch, legacyHostMatch] = companion.resolveBatch([
        {
          requestKey: 'costuan-mirror',
          site: 'costuan-b2.example',
          pageType: 'resource',
          pageIdentifier: '/5001.html',
          candidateNames: []
        },
        {
          requestKey: 'costuan-legacy-host',
          site: 'www.costuan.com',
          pageType: 'resource',
          pageIdentifier: '/5001.html',
          candidateNames: []
        }
      ]);
      expect(mirrorMatch).toMatchObject({ matchStatus: 'matched', matchedBy: 'source_relation', creator: { creatorId: 1 } });
      expect(legacyHostMatch).toMatchObject({ matchStatus: 'matched', matchedBy: 'source_relation', creator: { creatorId: 1 } });

      // 6d. SourceEvidenceService: detects conflict on dynamic costuan mirror AND preserves checkedIdentityEvidence
      const evidence = new SourceEvidenceServiceCtor(memDb);
      const conflictSaved = evidence.save({
        creatorId: 2,
        requestId: 'costuan-mirror-conflict',
        record: {
          platform: 'costuan',
          pageUrl: 'https://costuan-b2.example/5001.html',
          pageTitle: 'SynthOther COSPLAY写真图片包合集[1套]',
          method: 'manual',
          rawDirectoryText: 'NO.001 One',
          observedAt: NOW
        }
      });
      expect(conflictSaved.identityState).toBe('conflict');

      const creator2Evidence = evidence.save({
        creatorId: 2,
        requestId: 'costuan-checked-identity',
        record: {
          platform: 'costuan',
          pageUrl: 'https://costuan-b2.example/5099.html',
          pageTitle: 'SynthOther COSPLAY写真图片包合集[2套]',
          method: 'manual',
          rawDirectoryText: 'NO.001 Alpha\nNO.002 Beta',
          observedAt: NOW
        }
      });
      expect(creator2Evidence.identityState).toBe('candidate');
      // Preserves Costuan historical bare-digit pageKey ('5099') while still cross-checking 'post:5001' conflicts above
      expect(creator2Evidence.pageKey).toBe('5099');
      // checkedIdentityEvidence strict whitelist remains intact (accepts https://www.costuan.com/<id>.html + /tag/<n>, rejects arbitrary hosts)
      expect(
        checkedIdentityEvidence(
          {
            version: 1,
            pageUrl: 'https://www.costuan.com/5099.html',
            creatorTags: [{ name: 'SynthOther', url: 'https://costuan.com/tag/42' }]
          },
          '5099'
        ).creatorTags[0]!.name
      ).toBe('SynthOther');
      expect(() =>
        checkedIdentityEvidence(
          {
            version: 1,
            pageUrl: 'https://evil.example/5099.html',
            creatorTags: []
          },
          '5099'
        )
      ).toThrow();
    } finally {
      memDb.close();
    }
  });

  it('Phase 4B E2E: stages costuan net-missing entries (create & append) and completes Bridge v4 multi-source & single-source claim -> delivery-cache -> intent -> batch-status lifecycle', async () => {
    const db = databaseManager.connection;
    const radar = new UpstreamRadarService(db);
    radar.updateSourceConfig('ecytt', {
      enabled: true,
      mirrorDomains: ['upstream-wp.example'],
      categorySlugs: ['cosplay-gallery']
    });
    radar.updateSourceConfig('costuan', {
      enabled: true,
      mirrorDomains: ['costuan-b2.example'],
      categorySlugs: ['meituheji', 'qzhj', 'xrhj']
    });

    // Seed two canonical owned creators with baseline local works
    const seedOwned = (name: string, slug: string): number => {
      const creatorId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_creators (canonical_name, normalized_name, seed_source, seed_source_creator_id, created_at, updated_at)
             VALUES (?, ?, 'manual', ?, ?, ?)`
          )
          .run(name, name.toLowerCase(), slug, NOW, NOW).lastInsertRowid
      );
      const workDir = path.join(root, 'gallery', name, 'Baseline');
      const folderId = Number(
        db
          .prepare(`INSERT INTO folders (slug, name, folder_path, volume_id, role) VALUES (?, ?, ?, 1, 'normal')`)
          .run(slug, name, name).lastInsertRowid
      );
      const localFolderId = Number(
        db
          .prepare(
            `INSERT INTO archive_catalog_local_creator_folders (
               creator_id, gallery_folder_id, root_path, relative_path, absolute_path, folder_name, match_status, is_active, scanned_at, volume_id
             ) VALUES (?, ?, ?, ?, ?, ?, 'matched', 1, ?, 1)`
          )
          .run(creatorId, folderId, path.resolve(path.join(root, 'gallery')), name, path.join(root, 'gallery', name), name, NOW)
          .lastInsertRowid
      );
      const workId = Number(
        db
          .prepare(`INSERT INTO archive_catalog_works (creator_id, display_title, created_at, updated_at) VALUES (?, 'Baseline', ?, ?)`)
          .run(creatorId, NOW, NOW).lastInsertRowid
      );
      db.prepare(
        `INSERT INTO archive_catalog_local_works (
           local_creator_folder_id, work_id, post_id, relative_path, absolute_path, folder_name,
           parsed_source_order, image_count, video_count, total_bytes, match_status, is_active, scanned_at
         ) VALUES (?, ?, NULL, 'Baseline', ?, 'Baseline', 99, 20, 0, 100000000, 'matched', 1, ?)`
      ).run(localFolderId, workId, workDir, NOW);
      return creatorId;
    };

    const creatorAlphaId = seedOwned('SynthStageAlpha', 'synth-stage-alpha');
    const creatorBetaId = seedOwned('SynthStageBeta', 'synth-stage-beta');

    const alphaSubId = Number(
      db
        .prepare(
          `INSERT INTO upstream_subscriptions (
             source, creator_id, source_collection_id, wp_post_id, collection_title, is_active,
             last_modified_gmt, last_synced_at, last_sync_status, created_at, updated_at
           ) VALUES ('costuan', ?, 'post:5101', 5101, 'SynthStageAlpha 合集', 1, '2026-12-18T01:00:00', ?, 'ok', ?, ?)`
        )
        .run(creatorAlphaId, NOW, NOW, NOW).lastInsertRowid
    );
    const betaSubId = Number(
      db
        .prepare(
          `INSERT INTO upstream_subscriptions (
             source, creator_id, source_collection_id, wp_post_id, collection_title, is_active,
             last_modified_gmt, last_synced_at, last_sync_status, created_at, updated_at
           ) VALUES ('costuan', ?, 'post:5102', 5102, 'SynthStageBeta 合集', 1, '2026-12-18T01:00:00', ?, 'ok', ?, ?)`
        )
        .run(creatorBetaId, NOW, NOW, NOW).lastInsertRowid
    );

    const insertEntry = db.prepare(
      `INSERT INTO upstream_catalog_entries (
         subscription_id, source, entry_key, source_order, source_order_label,
         raw_title, clean_title, media_summary, declared_bytes,
         order_collision, is_active, first_seen_at, last_seen_at, content_hash, metadata_json
       ) VALUES (?, 'costuan', ?, ?, ?, ?, ?, '40P 160MB', 167772160, 0, 1, ?, ?, ?, '{}')`
    );
    const alphaEntry1 = Number(
      insertEntry.run(alphaSubId, 'ord:1', 1, 'NO.001', 'NO.001 首套测试', '首套测试', NOW, NOW, 'h-c-1').lastInsertRowid
    );
    const alphaEntry2 = Number(
      insertEntry.run(alphaSubId, 'ord:2', 2, 'NO.002', 'NO.002 次套测试', '次套测试', NOW, NOW, 'h-c-2').lastInsertRowid
    );
    const betaEntry1 = Number(
      insertEntry.run(betaSubId, 'ord:1', 1, 'NO.001', 'NO.001 副博主首套', '副博主首套', NOW, NOW, 'h-c-b1').lastInsertRowid
    );

    // 1. Create batch with alphaEntry1 and append alphaEntry2, plus create separate batch for betaEntry1
    const staging = new UpstreamStagingService(db);
    const created = staging.createOrAppendBatch({
      source: 'costuan',
      entryIds: [alphaEntry1]
    });
    expect(created.createdCount).toBe(1);
    const appended = staging.createOrAppendBatch({
      batchId: created.batch.id,
      source: 'costuan',
      entryIds: [alphaEntry2]
    });
    expect(appended.createdCount).toBe(1);
    expect(appended.batch.counts.pending).toBe(2);

    const betaBatch = staging.createOrAppendBatch({
      source: 'costuan',
      entryIds: [betaEntry1]
    });
    expect(betaBatch.createdCount).toBe(1);

    const bridgeHeaders = { 'x-cosgallery-bridge-token': bridgeToken };

    // 2. Legacy v0.2.0 omitted source/sources MUST return claim: null when only costuan tasks exist
    const v020Claim = await requestTestApp(app, 'POST', '/api/archive-bridge/upstream-staging/claim', bridgeHeaders, {
      workerId: 'stager-v020'
    });
    expect(v020Claim.status).toBe(200);
    expect(v020Claim.body).toEqual({ ok: true, claim: null });

    // 3. Bridge v4 multi-source claim (`sources: ['ecytt', 'costuan']`) claims Alpha batch with pad3_7z / depth-1 / 001.7z
    const multiClaimRes = await requestTestApp(app, 'POST', '/api/archive-bridge/upstream-staging/claim', bridgeHeaders, {
      workerId: 'stager-v030-multi',
      sources: ['ecytt', 'costuan']
    });
    expect(multiClaimRes.status).toBe(200);
    const multiClaim = (multiClaimRes.body as { ok: boolean; claim: Record<string, unknown> }).claim as {
      batch: { id: string };
      subscription: { id: number; source: string; collectionUrl: string };
      siteProfile: { source: string; fileNamingProfile: string; allowedFolderDepths: number[] };
      cloudTargetRelativeDir: string;
      items: Array<{ taskId: number; expectedRemoteFilename: string; attemptCount: number }>;
    };
    expect(multiClaim).toMatchObject({
      batch: { id: created.batch.id },
      subscription: {
        id: alphaSubId,
        source: 'costuan',
        collectionUrl: 'https://costuan-b2.example/5101.html'
      },
      siteProfile: {
        source: 'costuan',
        fileNamingProfile: 'pad3_7z',
        allowedFolderDepths: [1]
      },
      cloudTargetRelativeDir: `${created.batch.id}/costuan__SynthStageAlpha`
    });
    expect(multiClaim.items.map((item) => item.expectedRemoteFilename)).toEqual(['001.7z', '002.7z']);

    // 4. Write clean Baidu delivery-cache for costuan subscription (no ?pwd= query)
    const deliveryRes = await requestTestApp(
      app,
      'POST',
      `/api/archive-bridge/upstream-staging/subscriptions/${alphaSubId}/delivery-cache`,
      bridgeHeaders,
      {
        workerId: 'stager-v030-multi',
        provider: 'baidu',
        shareUrl: 'https://pan.baidu.com/s/1SynthCostuanShare01',
        rootFolderName: '5101',
        folderDepth: 1,
        fileNamingProfile: 'pad3_7z',
        lastFileCount: 2,
        status: 'active'
      }
    );
    expect(deliveryRes.status).toBe(200);
    expect(deliveryRes.body).toMatchObject({
      ok: true,
      delivery: {
        subscriptionId: alphaSubId,
        source: 'costuan',
        shareUrl: 'https://pan.baidu.com/s/1SynthCostuanShare01',
        rootFolderName: '5101',
        folderDepth: 1,
        fileNamingProfile: 'pad3_7z',
        status: 'active'
      }
    });

    // 5. Register save intent -> batch-status ('staged')
    const alphaTaskIds = multiClaim.items.map((item) => item.taskId);
    const alphaAttempts = Object.fromEntries(multiClaim.items.map((item) => [String(item.taskId), item.attemptCount]));
    const intentRes = await requestTestApp(
      app,
      'POST',
      `/api/archive-bridge/upstream-staging/batches/${created.batch.id}/intent`,
      bridgeHeaders,
      {
        workerId: 'stager-v030-multi',
        taskIds: alphaTaskIds,
        expectedAttempts: alphaAttempts
      }
    );
    expect(intentRes.status).toBe(200);
    expect(intentRes.body).toMatchObject({ ok: true, batchId: created.batch.id, updatedCount: 2 });

    const statusRes = await requestTestApp(
      app,
      'PATCH',
      '/api/archive-bridge/upstream-staging/tasks/batch-status',
      bridgeHeaders,
      {
        workerId: 'stager-v030-multi',
        updates: multiClaim.items.map((item) => ({
          taskId: item.taskId,
          status: 'staged',
          expectedAttempt: item.attemptCount
        }))
      }
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).toMatchObject({ ok: true, updatedCount: 2, batchIds: [created.batch.id] });
    expect(staging.getBatch(created.batch.id)?.status).toBe('staged');

    // 6. Explicit single-source claim (`source: 'costuan'`) claims Beta batch and completes lifecycle
    const singleClaimRes = await requestTestApp(app, 'POST', '/api/archive-bridge/upstream-staging/claim', bridgeHeaders, {
      workerId: 'stager-v030-single',
      source: 'costuan'
    });
    expect(singleClaimRes.status).toBe(200);
    const singleClaim = (singleClaimRes.body as { ok: boolean; claim: Record<string, unknown> }).claim as {
      batch: { id: string };
      subscription: { id: number; source: string };
      siteProfile: { fileNamingProfile: string; allowedFolderDepths: number[] };
      items: Array<{ taskId: number; expectedRemoteFilename: string; attemptCount: number }>;
    };
    expect(singleClaim).toMatchObject({
      batch: { id: betaBatch.batch.id },
      subscription: { id: betaSubId, source: 'costuan' },
      siteProfile: { fileNamingProfile: 'pad3_7z', allowedFolderDepths: [1] }
    });
    expect(singleClaim.items.map((item) => item.expectedRemoteFilename)).toEqual(['001.7z']);

    const betaIntentRes = await requestTestApp(
      app,
      'POST',
      `/api/archive-bridge/upstream-staging/batches/${betaBatch.batch.id}/intent`,
      bridgeHeaders,
      {
        workerId: 'stager-v030-single',
        taskIds: [singleClaim.items[0]!.taskId],
        expectedAttempts: { [String(singleClaim.items[0]!.taskId)]: singleClaim.items[0]!.attemptCount }
      }
    );
    expect(betaIntentRes.status).toBe(200);

    const betaStatusRes = await requestTestApp(
      app,
      'PATCH',
      '/api/archive-bridge/upstream-staging/tasks/batch-status',
      bridgeHeaders,
      {
        workerId: 'stager-v030-single',
        updates: [
          {
            taskId: singleClaim.items[0]!.taskId,
            status: 'staged',
            expectedAttempt: singleClaim.items[0]!.attemptCount
          }
        ]
      }
    );
    expect(betaStatusRes.status).toBe(200);
    expect(staging.getBatch(betaBatch.batch.id)?.status).toBe('staged');

    // No pending tasks left
    const emptyClaim = await requestTestApp(app, 'POST', '/api/archive-bridge/upstream-staging/claim', bridgeHeaders, {
      workerId: 'stager-v030-multi',
      sources: ['ecytt', 'costuan']
    });
    expect(emptyClaim.status).toBe(200);
    expect(emptyClaim.body).toEqual({ ok: true, claim: null });
  });
});
