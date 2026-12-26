import { describe, expect, it, vi } from 'vitest';

import { EcyttUpstreamAdapter } from '../src/services/upstream/ecytt-adapter.js';
import {
  buildSafeModifiedAfterIso,
  evaluateParseCircuitBreaker,
  extractMediaTailBracket,
  parseEcyttCollectionHtml,
  parseEcyttCollectionTitle
} from '../src/services/upstream/ecytt-parser.js';
import { parseMediaSummary } from '../src/services/upstream/upstream-parser-shared.js';
import {
  assertSafeUpstreamUrl,
  executeWithMirrorFailover,
  fetchBoundedUpstreamText,
  isBlockedIpAddress,
  normalizeMirrorDomain,
  UpstreamNetworkError
} from '../src/services/upstream/upstream-network.js';

describe('ecytt-parser: empirical 9-class edge cases & circuit breaker', () => {
  it('strips top quote duplicate block, all-tag collapse triggers, headings, and parses all 9 directory anomaly classes', () => {
    const html = `
      <div class="wp-block-zibllblock-quote">
        <div class="quote_q">
          <p>2026-12-06 更新2期作品</p>
          <p>SynthCoserA NO.004 冬季雪景 [59P3V/397MB]</p>
          <p>SynthCoserA NO.005 春日樱花 [ 4.6GB]</p>
        </div>
      </div>
      <h2 class="wp-block-heading">作品目录</h2>
      <div class="collapse-trigger" data-toggle="collapse" data-target="#collapse_1">往期合集 001-100期 [点击展开]</div>
      <div id="collapse_1" class="collapse">
        <p>NO.000 特别收录特典 [32P 180MB]<br/>
        001 校园水手服 [71+1P180M]<br/>
        SynthCoserA NO.002 晚风写真 [66P10V1.18GB]<br/>
        NO.004 冬季雪景 [59P3V/397MB]<br/>
        NO.004 冬季雪景 [59P3V/397MB]<br/>
        NO.014 秋日物语 [29P-3V 2.63 GB]<br/>
        NO.017 深夜咖啡 [130P28V 3.06G]<br/>
        NO.018 VOL.412 夏日海滩 [60P 520MB]<br/>
        NO.263 圣诞红裙 [45P 310MB]<br/>
        NO.263 温泉浴衣 [52P 420MB]<br/>
        特别番外篇 [38P 220MB]</p>
      </div>
      <button type="button" data-toggle="collapse" data-target="#collapse_2">NO.101-200 历史分段</button>
      <div id="collapse_2" class="collapse">
        <p>NO.005 春日樱花 [ 4.6GB]</p>
        <p>NO.006 奇特手误尾标A [42PP 300MB]</p>
        <p>NO.007 奇特手误尾标B [30P 2MOV 500M]</p>
        <p>NO.008 奇特手误尾标C [12V V1.2GB]</p>
        <p>NO.001-100 历史合集目录</p>
      </div>
    `;

    const parsed = parseEcyttCollectionHtml(html, { creatorNames: ['SynthCoserA'] });

    // Top quote note extracted & duplicate lines inside quote block NOT counted as entries
    expect(parsed.lastUpdateNote).toBe('2026-12-06 更新2期作品');
    expect(parsed.quoteBlockCount).toBe(1);
    // Both <div> and <button> [data-toggle="collapse"] triggers stripped
    expect(parsed.collapseTriggersStripped).toBe(2);
    // Exact pasted duplicate NO.004 removed once
    expect(parsed.duplicateLinesRemoved).toBe(1);
    // Defensive range line NO.001-100 skipped without creating a work
    expect(parsed.rangeLinesSkipped).toBe(1);
    expect(parsed.unparsedLines).toEqual([]);

    // Exact entry count: 000, 001, 002, 004, 014, 017, 018, 263(x2), unnum, 005, 006, 007, 008 = 14
    expect(parsed.entries).toHaveLength(14);

    // 1. Zero-based NO.000
    const e000 = parsed.entries.find((e) => e.sourceOrder === 0);
    expect(e000).toMatchObject({
      entryKey: 'ord:0',
      sourceOrder: 0,
      sourceOrderLabel: 'NO.000',
      cleanTitle: '特别收录特典',
      declaredImages: 32
    });

    // 2. BARE_NUM prefix stripped cleanly from cleanTitle + [71+1P180M] parsed
    const e001 = parsed.entries.find((e) => e.sourceOrder === 1);
    expect(e001).toMatchObject({
      entryKey: 'ord:1',
      prefixKind: 'BARE_NUM',
      sourceOrderLabel: '001',
      cleanTitle: '校园水手服',
      declaredImages: 72
    });
    expect(e001!.declaredBytes).toBe(180 * 1024 * 1024);

    // 3. Discontinuous gap 14 -> 17 never fabricates 15, 16
    expect(parsed.entries.some((e) => e.sourceOrder === 15 || e.sourceOrder === 16)).toBe(false);

    // 4. Embedded NO.018 VOL.412 keeps order=18, not 412
    const e018 = parsed.entries.find((e) => e.sourceOrder === 18);
    expect(e018).toMatchObject({
      entryKey: 'ord:18',
      sourceOrder: 18,
      embeddedVol: 'VOL.412',
      cleanTitle: 'VOL.412 夏日海滩',
      declaredImages: 60
    });

    // 5. Same-order double-work collision NO.263 gets distinct collision-safe keys
    const e263 = parsed.entries.filter((e) => e.sourceOrder === 263);
    expect(e263).toHaveLength(2);
    expect(parsed.collisionOrders).toEqual([263]);
    expect(e263[0]!.orderCollision).toBe(true);
    expect(e263[1]!.orderCollision).toBe(true);
    expect(e263[0]!.entryKey).toMatch(/^ord:263#c:[a-f0-9]{8}$/);
    expect(e263[1]!.entryKey).toMatch(/^ord:263#c:[a-f0-9]{8}$/);
    expect(e263[0]!.entryKey).not.toBe(e263[1]!.entryKey);

    // 6. Unnumbered work with media tail preserved as unnum:<hash8>
    const unnum = parsed.entries.find((e) => e.prefixKind === 'UNNUMBERED');
    expect(unnum).toMatchObject({
      sourceOrder: null,
      cleanTitle: '特别番外篇',
      declaredImages: 38
    });
    expect(unnum!.entryKey).toMatch(/^unnum:[a-f0-9]{8}$/);

    // 7. Leading-space bracket [ 4.6GB] & slash bracket [59P3V/397MB] & typo brackets stripped cleanly
    expect(parsed.entries.find((e) => e.sourceOrder === 4)).toMatchObject({
      cleanTitle: '冬季雪景',
      declaredImages: 59,
      declaredVideos: 3
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 5)).toMatchObject({
      cleanTitle: '春日樱花',
      declaredBytes: Math.round(4.6 * 1024 * 1024 * 1024)
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 6)).toMatchObject({
      cleanTitle: '奇特手误尾标A',
      declaredImages: 42
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 7)).toMatchObject({
      cleanTitle: '奇特手误尾标B',
      declaredImages: 30,
      declaredVideos: 2
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 8)).toMatchObject({
      cleanTitle: '奇特手误尾标C',
      declaredVideos: 12
    });
  });

  it('parses NO.<n> without trailing space (NO.001-标题, NO.001_标题, NO.001标题) while still blocking range headers like NO.001-100', () => {
    const html = `
      <p>NO.001-校园风 [40P 200MB]<br/>
      NO.002_暗黑女仆 [50P 300MB]<br/>
      NO.003白丝修女 [35P 180MB]<br/>
      SynthCoserA NO.004-夜色写真 [20P 100MB]<br/>
      NO.005：樱花和服 [30P 150MB]<br/>
      NO.001-100 历史目录<br/>
      NO.001-100<br/>
      NO.101~200 往期合集<br/>
      NO.001-NO.050 汇总分段</p>
    `;

    const parsed = parseEcyttCollectionHtml(html, { creatorNames: ['SynthCoserA'] });
    expect(parsed.unparsedLines).toEqual([]);
    expect(parsed.rangeLinesSkipped).toBe(4);
    expect(parsed.entries).toHaveLength(5);
    expect(parsed.entries.map((e) => ({ order: e.sourceOrder, kind: e.prefixKind, clean: e.cleanTitle }))).toEqual([
      { order: 1, kind: 'NO', clean: '校园风' },
      { order: 2, kind: 'NO', clean: '暗黑女仆' },
      { order: 3, kind: 'NO', clean: '白丝修女' },
      { order: 4, kind: 'NO', clean: '夜色写真' },
      { order: 5, kind: 'NO', clean: '樱花和服' }
    ]);
  });

  it('strips duplicate order tokens matching sourceOrder and creator prefixes after NO./BARE_NUM without harming dates', () => {
    const html = [
      '<p>NO.012 012 樱花和服 [30P 100MB]</p>',
      '<p>NO.013 SynthA - 校园夏日 [40P 200MB]</p>',
      '<p>NO.014 2024夏日限定 [25P 120MB]</p>',
      '<p>015 SynthA - 森林物语 [35P 180MB]</p>'
    ].join('\n');
    const parsed = parseEcyttCollectionHtml(html, { creatorNames: ['SynthA'] });
    expect(parsed.entries.map((e) => ({ order: e.sourceOrder, clean: e.cleanTitle }))).toEqual([
      { order: 12, clean: '樱花和服' },
      { order: 13, clean: '校园夏日' },
      { order: 14, clean: '2024夏日限定' },
      { order: 15, clean: '森林物语' }
    ]);
  });

  it('does not strip non-media trailing brackets like [2024] or [Part 2]', () => {
    expect(extractMediaTailBracket('夏日特辑 [2024]').media).toBeNull();
    expect(extractMediaTailBracket('夏日特辑 [Part 2]').media).toBeNull();
  });

  it('Matching v2 parser: supports en-dash/em-dash/fullwidth-slash, unclosed trailing brackets, and unbracketed media tails while protecting 2B/4K/1080P/V2/Part 2', () => {
    const html = [
      '<p>NO.001 主题A [142P–1.94GB]</p>',
      '<p>NO.002 主题B [80P—1.2GB]</p>',
      '<p>NO.003 主题C [50P／600MB]</p>',
      '<p>NO.004 Maid Marin [62P 171MB</p>',
      '<p>NO.005 主题D 57P 1V 2.34GB</p>',
      '<p>NO.006 主题E 84P1V</p>',
      '<p>NO.007 机甲 2B [30P 100MB]</p>',
      '<p>NO.008 纪念 4K</p>',
      '<p>NO.009 录像 1080P</p>',
      '<p>NO.010 番外 V2</p>',
      '<p>NO.011 章节 Part 2</p>',
      '<p>NO.012 标题 [2024</p>'
    ].join('\n');

    const parsed = parseEcyttCollectionHtml(html);
    expect(parsed.unparsedLines).toEqual([]);
    expect(parsed.entries).toHaveLength(12);

    expect(parsed.entries.find((e) => e.sourceOrder === 1)).toMatchObject({
      cleanTitle: '主题A',
      declaredImages: 142,
      declaredBytes: Math.round(1.94 * 1024 * 1024 * 1024)
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 2)).toMatchObject({
      cleanTitle: '主题B',
      declaredImages: 80
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 3)).toMatchObject({
      cleanTitle: '主题C',
      declaredImages: 50
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 4)).toMatchObject({
      cleanTitle: 'Maid Marin',
      declaredImages: 62,
      declaredBytes: 171 * 1024 * 1024
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 5)).toMatchObject({
      cleanTitle: '主题D',
      declaredImages: 57,
      declaredVideos: 1,
      declaredBytes: Math.round(2.34 * 1024 * 1024 * 1024)
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 6)).toMatchObject({
      cleanTitle: '主题E',
      declaredImages: 84,
      declaredVideos: 1
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 7)).toMatchObject({
      cleanTitle: '机甲 2B',
      declaredImages: 30
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 8)).toMatchObject({
      cleanTitle: '纪念 4K',
      declaredImages: null,
      declaredBytes: null
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 9)).toMatchObject({
      cleanTitle: '录像 1080P',
      declaredImages: null
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 10)).toMatchObject({
      cleanTitle: '番外 V2',
      declaredVideos: null
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 11)).toMatchObject({
      cleanTitle: '章节 Part 2',
      declaredImages: null
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 12)).toMatchObject({
      cleanTitle: '标题 [2024',
      declaredImages: null
    });

    // Direct negative checks on extractMediaTailBracket
    expect(extractMediaTailBracket('机甲 2B').media).toBeNull();
    expect(extractMediaTailBracket('高清 1080P').media).toBeNull();
    expect(extractMediaTailBracket('纪念 4K').media).toBeNull();
    expect(extractMediaTailBracket('标题 [Part 2').media).toBeNull();
  });

  it('Matching v2.2 parser: supports double closing brackets, post-』 unbracketed tails, and GIF/JPG/PNG/PDF tokens', () => {
    const html = [
      '<p>NO.001 主题A [27P1V-947MB]]</p>',
      '<p>NO.002 『主题B』38P-642M</p>',
      '<p>NO.003 『主题C』53P1V-815M</p>',
      '<p>NO.004 主题D [140P1PDF 1.6GB]</p>',
      '<p>NO.005 主题E [172P40GIF13V 3.36G]</p>',
      '<p>NO.006 主题F [30JPG 10PNG 420MB]</p>'
    ].join('\n');

    const parsed = parseEcyttCollectionHtml(html);
    expect(parsed.unparsedLines).toEqual([]);
    expect(parsed.entries).toHaveLength(6);

    expect(parsed.entries.find((e) => e.sourceOrder === 1)).toMatchObject({
      cleanTitle: '主题A',
      declaredImages: 27,
      declaredVideos: 1,
      declaredBytes: 947 * 1024 * 1024
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 2)).toMatchObject({
      cleanTitle: '『主题B』',
      declaredImages: 38,
      declaredVideos: null,
      declaredBytes: 642 * 1024 * 1024
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 3)).toMatchObject({
      cleanTitle: '『主题C』',
      declaredImages: 53,
      declaredVideos: 1,
      declaredBytes: 815 * 1024 * 1024
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 4)).toMatchObject({
      cleanTitle: '主题D',
      declaredImages: 140,
      declaredVideos: null,
      declaredBytes: Math.round(1.6 * 1024 * 1024 * 1024)
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 5)).toMatchObject({
      cleanTitle: '主题E',
      declaredImages: 212,
      declaredVideos: 13,
      declaredBytes: Math.round(3.36 * 1024 * 1024 * 1024)
    });
    expect(parsed.entries.find((e) => e.sourceOrder === 6)).toMatchObject({
      cleanTitle: '主题F',
      declaredImages: 40,
      declaredVideos: null,
      declaredBytes: 420 * 1024 * 1024
    });

    // Direct local title extraction after 』/」/》
    expect(extractMediaTailBracket('『主题B』38P-642M')).toMatchObject({
      strippedText: '『主题B』',
      media: { declaredImages: 38, declaredVideos: null, declaredBytes: 642 * 1024 * 1024 }
    });
    expect(extractMediaTailBracket('《主题G》42P2V-512M')).toMatchObject({
      strippedText: '《主题G》',
      media: { declaredImages: 42, declaredVideos: 2, declaredBytes: 512 * 1024 * 1024 }
    });
  });

  it('Phase 4B: supports bracketed count-less format+size media tails without fabricating video count while guarding pure tags and unbracketed tails', () => {
    expect(extractMediaTailBracket('SampleLatin 042 Special Clip [MP4-211MB]')).toMatchObject({
      strippedText: 'SampleLatin 042 Special Clip',
      media: {
        mediaSummary: 'MP4-211MB',
        declaredImages: null,
        declaredVideos: null,
        declaredBytes: 211 * 1024 * 1024
      }
    });
    expect(extractMediaTailBracket('Studio Clip [MOV / 1.2GB]')).toMatchObject({
      strippedText: 'Studio Clip',
      media: {
        mediaSummary: 'MOV / 1.2GB',
        declaredImages: null,
        declaredVideos: null,
        declaredBytes: Math.round(1.2 * 1024 * 1024 * 1024)
      }
    });
    expect(extractMediaTailBracket('Short Clip [MP4 211MB]')).toMatchObject({
      strippedText: 'Short Clip',
      media: { declaredImages: null, declaredVideos: null, declaredBytes: 211 * 1024 * 1024 }
    });
    expect(extractMediaTailBracket('Photobook [PDF-45MB]')).toMatchObject({
      strippedText: 'Photobook',
      media: { declaredImages: null, declaredVideos: null, declaredBytes: 45 * 1024 * 1024 }
    });
    expect(extractMediaTailBracket('Bonus [V-211MB]')).toMatchObject({
      strippedText: 'Bonus',
      media: { declaredImages: null, declaredVideos: null, declaredBytes: 211 * 1024 * 1024 }
    });
    expect(extractMediaTailBracket('Archive [AVI-850MB]')).toMatchObject({
      strippedText: 'Archive',
      media: { declaredImages: null, declaredVideos: null, declaredBytes: 850 * 1024 * 1024 }
    });
    expect(extractMediaTailBracket('Archive [MKV 1.5GB]')).toMatchObject({
      strippedText: 'Archive',
      media: { declaredImages: null, declaredVideos: null, declaredBytes: Math.round(1.5 * 1024 * 1024 * 1024) }
    });
    expect(extractMediaTailBracket('Mixed [30P MP4-211MB]')).toMatchObject({
      strippedText: 'Mixed',
      media: { declaredImages: 30, declaredVideos: null, declaredBytes: 211 * 1024 * 1024 }
    });
    expect(parseMediaSummary('[MP4-211MB]')).toMatchObject({
      mediaSummary: 'MP4-211MB',
      declaredImages: null,
      declaredVideos: null,
      declaredBytes: 211 * 1024 * 1024
    });

    // Strict negative guards: pure format/text brackets, ambiguous single-letter K/B, unknown prefix, and unbracketed format+size
    for (const bad of [
      'Clip [MP4]',
      'Clip [MOV]',
      'Clip [PDF]',
      'Clip [高清]',
      'Clip [MP4 2024]',
      'Clip [MP4 4K]',
      'Clip [V 2B]',
      'Clip [XMP4-211MB]',
      'Clip [MP4-高清-211MB]'
    ]) {
      expect(extractMediaTailBracket(bad).media, bad).toBeNull();
    }
    expect(parseMediaSummary('[MP4]')).toBeNull();
    expect(parseMediaSummary('[高清]')).toBeNull();
    // Unbracketed tail does NOT swallow leading standalone MP4 format token
    const unbracketed = extractMediaTailBracket('Special Clip MP4-211MB');
    expect(unbracketed.strippedText).toContain('MP4');
  });

  it('parses cold-start collection titles with primary names, parenthesized aliases, and counts', () => {
    expect(parseEcyttCollectionTitle('SynthA Cosplay写真合集 280套')).toEqual({
      primaryName: 'SynthA',
      aliases: [],
      declaredWorkCount: 280,
      rawLeadSegment: 'SynthA'
    });
    expect(parseEcyttCollectionTitle('SynthB (AliasB / AliasB2) 韩国美女写真合集 共42期')).toEqual({
      primaryName: 'SynthB',
      aliases: ['AliasB', 'AliasB2'],
      declaredWorkCount: 42,
      rawLeadSegment: 'SynthB (AliasB / AliasB2)'
    });
    expect(parseEcyttCollectionTitle('SynthC（小名C） Cosplay写真图集合集 19套')).toEqual({
      primaryName: 'SynthC',
      aliases: ['小名C'],
      declaredWorkCount: 19,
      rawLeadSegment: 'SynthC（小名C）'
    });
  });

  it('builds UTC modified_after cursor with explicit Z and 60s overlap window', () => {
    // WP modified_gmt omits trailing Z; must still be treated as UTC and shifted back 60s
    expect(buildSafeModifiedAfterIso('2026-12-06T13:58:31')).toBe('2026-12-06T13:57:31.000Z');
    expect(buildSafeModifiedAfterIso('2026-12-06T13:58:31Z')).toBe('2026-12-06T13:57:31.000Z');
  });

  it('trips parse circuit breaker on >30% entry drop, drop to 0, or >10% unparsed rate', () => {
    const clean = evaluateParseCircuitBreaker({ entries: Array(100).fill({} as never), unparsedLines: [] }, 100);
    expect(clean.tripped).toBe(false);

    const dropToZero = evaluateParseCircuitBreaker({ entries: [], unparsedLines: [] }, 50);
    expect(dropToZero.tripped).toBe(true);

    const steepDrop = evaluateParseCircuitBreaker({ entries: Array(60).fill({} as never), unparsedLines: [] }, 100);
    expect(steepDrop.tripped).toBe(true);
    expect(steepDrop.dropRatio).toBeCloseTo(0.4);

    const highUnparsed = evaluateParseCircuitBreaker(
      { entries: Array(8).fill({} as never), unparsedLines: ['bad1', 'bad2'] },
      0
    );
    expect(highUnparsed.tripped).toBe(true);
    expect(highUnparsed.unparsedRate).toBeCloseTo(0.2);
    expect(highUnparsed.reason).toContain('本次未更新条目');
    expect(highUnparsed.reason).not.toContain('保留旧快照');
  });
});

describe('upstream-network: SSRF hardening, bounded streaming, zero-cookie, and mirror failover', () => {
  it('blocks private, loopback, link-local, CGNAT, and IPv4-mapped IPv6 addresses', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.5',
      '192.168.1.10',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '::',
      'fc00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254'
    ]) {
      expect(isBlockedIpAddress(ip), ip).toBe(true);
    }
    expect(isBlockedIpAddress('93.184.216.34')).toBe(false);
    expect(isBlockedIpAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);
  });

  it('rejects non-HTTPS, raw IP, localhost, internal suffixes, and DNS private-IP resolutions', async () => {
    expect(() => normalizeMirrorDomain('http://upstream-wp.example')).toThrow(UpstreamNetworkError);
    expect(() => normalizeMirrorDomain('127.0.0.1')).toThrow(UpstreamNetworkError);
    expect(() => normalizeMirrorDomain('localhost')).toThrow(UpstreamNetworkError);
    expect(() => normalizeMirrorDomain('metadata.internal')).toThrow(UpstreamNetworkError);
    expect(normalizeMirrorDomain('https://UPSTREAM-WP.EXAMPLE/')).toBe('upstream-wp.example');

    await expect(
      assertSafeUpstreamUrl('http://upstream-wp.example/wp-json/wp/v2/posts', {
        dnsLookupImpl: async () => [{ address: '93.184.216.34', family: 4 }]
      })
    ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });

    await expect(
      assertSafeUpstreamUrl('https://upstream-wp.example/wp-json/wp/v2/posts', {
        dnsLookupImpl: async () => [{ address: '127.0.0.1', family: 4 }]
      })
    ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
  });

  it('allows desktop TUN Fake-IP (198.18.0.0/15) DNS resolutions for allowlisted HTTPS domains while still blocking raw IPs and mixed private records', async () => {
    expect(isBlockedIpAddress('198.18.0.181')).toBe(false);
    expect(isBlockedIpAddress('198.19.255.254')).toBe(false);
    expect(isBlockedIpAddress('198.51.100.1')).toBe(true);

    const parsed = await assertSafeUpstreamUrl('https://upstream-wp.example/wp-json/wp/v2/posts', {
      allowedHostnames: new Set(['upstream-wp.example']),
      dnsLookupImpl: async () => [{ address: '198.18.0.181', family: 4 }]
    });
    expect(parsed.hostname).toBe('upstream-wp.example');

    // Raw Fake-IP literals must still be rejected before DNS lookup
    expect(() => normalizeMirrorDomain('198.18.0.181')).toThrow(UpstreamNetworkError);
    await expect(
      assertSafeUpstreamUrl('https://198.18.0.181/wp-json/wp/v2/posts')
    ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });

    // Mixed DNS response with Fake-IP + loopback/private IP must still be rejected
    await expect(
      assertSafeUpstreamUrl('https://upstream-wp.example/wp-json/wp/v2/posts', {
        allowedHostnames: new Set(['upstream-wp.example']),
        dnsLookupImpl: async () => [
          { address: '198.18.0.181', family: 4 },
          { address: '127.0.0.1', family: 4 }
        ]
      })
    ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
  });

  it('blocks redirects to private/disallowed hosts, enforces maxBytes, sends credentials:omit, and fails over mirrors', async () => {
    const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
    const allowed = new Set(['upstream-wp.example', 'mirror2-wp.example']);

    // Redirect to disallowed host must be blocked before fetching target
    const redirectFetch = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: 'https://evil-outside.example/secret' }
    }));
    await expect(
      fetchBoundedUpstreamText('https://upstream-wp.example/wp-json/wp/v2/posts', {
        allowedHostnames: allowed,
        dnsLookupImpl: publicDns,
        fetchImpl: redirectFetch as unknown as typeof fetch
      })
    ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
    expect(redirectFetch).toHaveBeenCalledTimes(1);

    // Oversized streaming body must abort cleanly
    const bigFetch = vi.fn(async () => new Response('x'.repeat(2048), { status: 200 }));
    await expect(
      fetchBoundedUpstreamText('https://upstream-wp.example/wp-json/wp/v2/posts', {
        allowedHostnames: allowed,
        dnsLookupImpl: publicDns,
        maxBytes: 512,
        fetchImpl: bigFetch as unknown as typeof fetch
      })
    ).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });

    // Zero-cookie credentials: 'omit' + mirror failover from 503 primary to 200 backup
    const failoverFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.credentials).toBe('omit');
      const u = String(input);
      if (u.includes('upstream-wp.example')) {
        return new Response('unavailable', { status: 503 });
      }
      return new Response('[]', { status: 200 });
    });

    const outcome = await executeWithMirrorFailover(
      ['upstream-wp.example', 'mirror2-wp.example'],
      'upstream-wp.example',
      (domain) =>
        fetchBoundedUpstreamText(`https://${domain}/wp-json/wp/v2/posts`, {
          allowedHostnames: allowed,
          dnsLookupImpl: publicDns,
          fetchImpl: failoverFetch as unknown as typeof fetch
        })
    );
    expect(outcome.domain).toBe('mirror2-wp.example');
    expect(outcome.attemptedDomains).toEqual(['upstream-wp.example', 'mirror2-wp.example']);
    expect(outcome.result.bodyText).toBe('[]');
  });

  it('P2-1: two-stage modified_after polls lightweight headers only and fetches full content exclusively for changed subscribed posts', async () => {
    const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
    const adapter = new EcyttUpstreamAdapter();
    const requestedUrls: string[] = [];

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('modified_after=')) {
        // Stage A must NEVER request content or title!
        expect(url).toContain('_fields=id,modified_gmt,categories');
        expect(url).not.toContain(',content');
        expect(url).not.toContain(',title');
        return new Response(
          JSON.stringify([
            // Giant unsubscribed post -> must be ignored without fetching content!
            { id: 99999, modified_gmt: '2026-12-09T11:00:00', categories: [3] },
            // Subscribed post 7001 with unchanged modified_gmt -> must be skipped!
            { id: 7001, modified_gmt: '2026-12-08T10:00:00', categories: [2] },
            // Subscribed post 7002 with newer modified_gmt -> must be fetched in Stage B!
            { id: 7002, modified_gmt: '2026-12-09T10:30:00', categories: [2] }
          ]),
          { status: 200, headers: { 'x-wp-totalpages': '1' } }
        );
      }
      if (url.includes('include=')) {
        expect(url).toContain('include=7002');
        expect(url).not.toContain('99999');
        expect(url).not.toContain('7001');
        return new Response(
          JSON.stringify([
            {
              id: 7002,
              modified_gmt: '2026-12-09T10:30:00',
              categories: [2],
              title: { rendered: 'SynthB Cosplay写真合集 2套' },
              content: { rendered: '<p>NO.001 更新套 [30P 100MB]</p>' }
            }
          ]),
          { status: 200, headers: { 'x-wp-totalpages': '1' } }
        );
      }
      return new Response('[]', { status: 200 });
    });

    const result = await adapter.fetchModifiedPosts(
      {
        config: {
          source: 'ecytt',
          adapterKind: 'wordpress-zibll',
          displayName: 'ecytt',
          enabled: true,
          mirrorDomains: ['upstream-wp.example'],
          activeDomain: 'upstream-wp.example',
          categorySlugs: ['cosplay-gallery', 'foreign-photos'],
          excludedCategoryIds: [10],
          syncIntervalMinutes: 720,
          cursorModifiedGmt: '2026-12-08T10:00:00'
        },
        fetchImpl: mockFetch as unknown as typeof fetch,
        dnsLookupImpl: publicDns
      },
      {
        cursorModifiedGmt: '2026-12-08T10:00:00',
        subscribedPostModifiedMap: new Map([
          [7001, '2026-12-08T10:00:00'],
          [7002, '2026-12-07T08:00:00']
        ])
      }
    );

    expect(requestedUrls).toHaveLength(2);
    expect(result.posts.map((p) => p.wpPostId)).toEqual([7002]);
    // Cursor still advances to the site-wide max modified_gmt observed in Stage A
    expect(result.maxModifiedGmt).toBe('2026-12-09T11:00:00');
  });

  it('P2-01 + P2-02: isolates incremental cursor strictly to Stage A and probes pre-Stage-B site watermark on full sync', async () => {
    const adapter = new EcyttUpstreamAdapter();
    const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
    const baseConfig = {
      source: 'ecytt',
      adapterKind: 'wordpress-zibll',
      displayName: 'ecytt',
      enabled: true,
      mirrorDomains: ['upstream-wp.example'],
      activeDomain: 'upstream-wp.example',
      categorySlugs: ['cosplay-gallery', 'foreign-photos'],
      excludedCategoryIds: [10],
      syncIntervalMinutes: 720,
      cursorModifiedGmt: '2026-12-08T10:00:00'
    };

    // 1. Incremental P2-01: Stage A sees max T_A = 11:00, but Stage B returns a post edited later at T_B = 11:05
    //    (plus an includePostIds post edited at 11:08) -> maxModifiedGmt MUST stay at Stage A T_A = 11:00!
    const incRes = await adapter.fetchModifiedPosts(
      {
        config: baseConfig,
        dnsLookupImpl: publicDns,
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes('modified_after=')) {
            return new Response(
              JSON.stringify([{ id: 7001, modified_gmt: '2026-12-09T11:00:00', categories: [2] }]),
              { status: 200, headers: { 'x-wp-totalpages': '1' } }
            );
          }
          if (url.includes('include=')) {
            return new Response(
              JSON.stringify([
                {
                  id: 7001,
                  modified_gmt: '2026-12-09T11:05:00',
                  categories: [2],
                  title: { rendered: 'CreatorA 合集' },
                  content: { rendered: '<p>NO.001 A [10P 10MB]</p>' }
                },
                {
                  id: 7002,
                  modified_gmt: '2026-12-09T11:08:00',
                  categories: [2],
                  title: { rendered: 'CreatorB 合集' },
                  content: { rendered: '<p>NO.001 B [10P 10MB]</p>' }
                }
              ]),
              { status: 200, headers: { 'x-wp-totalpages': '1' } }
            );
          }
          return new Response('[]', { status: 200 });
        }) as unknown as typeof fetch
      },
      {
        cursorModifiedGmt: '2026-12-08T10:00:00',
        includePostIds: [7002],
        subscribedPostModifiedMap: new Map([
          [7001, '2026-12-08T10:00:00'],
          [7002, null]
        ])
      }
    );
    expect(incRes.maxModifiedGmt).toBe('2026-12-09T11:00:00');
    expect(incRes.posts.find((p) => p.wpPostId === 7001)?.modifiedGmt).toBe('2026-12-09T11:05:00');

    // 2. Incremental P2-01 with empty Stage A + non-empty includePostIds -> maxModifiedGmt MUST be null!
    const emptyStageARes = await adapter.fetchModifiedPosts(
      {
        config: baseConfig,
        dnsLookupImpl: publicDns,
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes('modified_after=')) {
            return new Response('[]', { status: 200, headers: { 'x-wp-totalpages': '1' } });
          }
          return new Response(
            JSON.stringify([
              {
                id: 7002,
                modified_gmt: '2026-12-09T12:00:00',
                categories: [2],
                title: { rendered: 'CreatorB 合集' },
                content: { rendered: '<p>NO.001 B [10P 10MB]</p>' }
              }
            ]),
            { status: 200, headers: { 'x-wp-totalpages': '1' } }
          );
        }) as unknown as typeof fetch
      },
      {
        cursorModifiedGmt: '2026-12-08T10:00:00',
        includePostIds: [7002]
      }
    );
    expect(emptyStageARes.maxModifiedGmt).toBeNull();

    // 3. Full sync P2-02: captureSiteWatermark probes per_page=1 BEFORE Stage B include= and uses W
    //    even when subscribed posts are older (< W) OR edited later during Stage B (> W).
    const fullCallOrder: string[] = [];
    const fullRes = await adapter.fetchModifiedPosts(
      {
        config: { ...baseConfig, cursorModifiedGmt: null },
        dnsLookupImpl: publicDns,
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes('per_page=1') && url.includes('orderby=modified')) {
            fullCallOrder.push('watermark');
            return new Response(
              JSON.stringify([{ id: 99999, modified_gmt: '2026-12-10T15:00:00' }]),
              { status: 200, headers: { 'x-wp-totalpages': '1' } }
            );
          }
          if (url.includes('include=')) {
            fullCallOrder.push('stageB');
            return new Response(
              JSON.stringify([
                {
                  id: 7001,
                  modified_gmt: '2026-12-08T09:00:00',
                  categories: [2],
                  title: { rendered: 'CreatorA 合集' },
                  content: { rendered: '<p>NO.001 A [10P 10MB]</p>' }
                },
                {
                  id: 7002,
                  modified_gmt: '2026-12-10T15:02:00',
                  categories: [2],
                  title: { rendered: 'CreatorB 合集' },
                  content: { rendered: '<p>NO.001 B [10P 10MB]</p>' }
                }
              ]),
              { status: 200, headers: { 'x-wp-totalpages': '1' } }
            );
          }
          return new Response('[]', { status: 200 });
        }) as unknown as typeof fetch
      },
      {
        cursorModifiedGmt: null,
        includePostIds: [7001, 7002],
        captureSiteWatermark: true
      }
    );
    expect(fullCallOrder).toEqual(['watermark', 'stageB']);
    expect(fullRes.maxModifiedGmt).toBe('2026-12-10T15:00:00');
  });
});
