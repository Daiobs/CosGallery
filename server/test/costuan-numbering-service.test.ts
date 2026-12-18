import { describe, expect, it } from 'vitest';

import {
  areCostuanTitlesCompatible,
  normalizeCostuanTitle,
  parseCostuanCollectionCreator,
  parseCostuanNumbering
} from '../src/services/costuan-numbering-service.js';

describe('Costuan numbering parser', () => {
  it.each(['Song Hana', 'Example Creator', '예시 이름', 'Example\tCreator', 'Example_123 Person', 'Example-123'])(
    'prioritizes a bounded multiword creator prefix: %s',
    (name) => {
      expect(parseCostuanNumbering(`${name} 1001 [Publisher] Vol.02 First`)?.key).toBe('NO:1001');
    }
  );

  it.each([
    ['Song Hana VOL 020 Title', 'VOL:020'],
    ['Song Hana NO 020 Title', 'NO:020'],
    ['Song Hana VOL.020 021 Title', 'VOL:020'],
    ['VOL 020 Title', 'VOL:020'],
    ['[Bimilstory] Vol.02 Title', 'VOL:002'],
    ['2023.07.14更新：', undefined],
    ['[200P-1GB]', undefined],
    ['Song\nHana 020 [Publisher] Vol.02 Title', 'VOL:002']
  ])('does not absorb explicit numbers, dates, sizes or cross-line names: %s', (text, key) => {
    expect(parseCostuanNumbering(text)?.key).toBe(key);
  });

  it('preserves embedded volume labels when comparing source titles', () => {
    for (const title of ['自分撮りvol.47', '自撮Vol.76', '自撮り VOL.63', '自摄Vol.102']) {
      expect(areCostuanTitlesCompatible(`白银81 NO.065 ${title}[121P3V-789MB]`, title, ['白银81'])).toBe(true);
    }
    expect(areCostuanTitlesCompatible('白银81 NO.065 自分撮りvol.47', '自分撮りvol.48', ['白银81'])).toBe(false);
    expect(areCostuanTitlesCompatible('博主 VOL.013 白蕾丝姐姐', '博主 VOL.013 白蕾丝姐姐', ['博主'])).toBe(true);
    expect(areCostuanTitlesCompatible('博主 VOL.013 白蕾丝姐姐', 'VOL.013 白蕾丝姐姐', ['博主'])).toBe(true);
  });

  it.each([
    ['白银81写真图片包合集[189套][Cosplay][持续更新]', '白银81'],
    ['小仓千代w COSPLAY写真图片包合集[182套+微博图][持续更新]', '小仓千代w'],
    ['soso_嗖嗖COSPLAY写真图片包合集[26套][持续更新]', 'soso_嗖嗖'],
    ['Fixture COS 合集[3套]', 'Fixture'],
    ['白银81写真图片包合集【189套】【COSPLAY】【持续更新】', '白银81'],
    ['其他标题[189套][Cosplay][持续更新]', null],
    ['白银81写真图片包合集[189套][Cosplay][持续更新] 广告', null]
  ])('extracts collection creator without reading category tags as identity: %s', (title, expected) => {
    expect(parseCostuanCollectionCreator(title)).toBe(expected);
  });

  it('keeps NO and VOL as distinct parts of work identity', () => {
    expect(parseCostuanNumbering('博主 NO.013 黑护士')).toMatchObject({
      scheme: 'NO',
      order: 13,
      key: 'NO:013',
      canonicalLabel: 'NO.013'
    });
    expect(parseCostuanNumbering('博主 Vol.13 白蕾丝姐姐')).toMatchObject({
      scheme: 'VOL',
      order: 13,
      key: 'VOL:013',
      canonicalLabel: 'VOL.013'
    });
    expect(parseCostuanNumbering('NO.013')?.key).not.toBe(parseCostuanNumbering('VOL.013')?.key);
  });

  it('normalizes Costuan separators, casing and local creator prefixes', () => {
    for (const value of [
      '五更百鬼_NO.010 巫女',
      '五更百鬼-NO.010 巫女',
      '五更百鬼 NO 010 巫女',
      '五更百鬼 no_010 巫女',
      '五更百鬼 -NO.010 巫女'
    ]) {
      expect(parseCostuanNumbering(value)?.key).toBe('NO:010');
    }
    expect(parseCostuanNumbering('五更百鬼_NO.010')?.rawLabel).toBe('_NO.010');
    expect(parseCostuanNumbering('五更百鬼-NO.010')?.rawLabel).toBe('-NO.010');
    for (const value of ['VOL.003', 'Vol.3', 'vol 3', 'VOL_003']) {
      expect(parseCostuanNumbering(value)?.key).toBe('VOL:003');
    }
    expect(normalizeCostuanTitle('五更百鬼 VOL.001 兔玩映画 五更百鬼 白咝JK [10P-26MB]')).toContain('白丝jk');
  });
});
