import { parseCostuanNumberRange, type CostuanNumberRange } from '../costuan-numbering-range.js';
import {
  parseCostuanCollectionCreator,
  parseCostuanNumbering,
  type ParsedCostuanNumbering
} from '../costuan-numbering-service.js';
import {
  decodeHtmlEntities,
  evaluateParseCircuitBreaker,
  extractMediaTailBracket,
  htmlToPlainLines,
  normalizeRawLineForHash,
  parseMediaSummary,
  shortHash8,
  stripBalancedElements,
  stripOptionalLeadingCreator,
  type CircuitBreakerEvaluation,
  type ParsedCollectionTitleIdentity,
  type ParsedMediaTail,
  type ParsedUpstreamCollection,
  type ParsedUpstreamEntry
} from './upstream-parser-shared.js';

export type ParsedCostuanCollection = ParsedUpstreamCollection;

export {
  decodeHtmlEntities,
  evaluateParseCircuitBreaker,
  extractMediaTailBracket,
  parseMediaSummary,
  type CircuitBreakerEvaluation,
  type ParsedCollectionTitleIdentity,
  type ParsedMediaTail,
  type ParsedUpstreamCollection,
  type ParsedUpstreamEntry
};

/**
 * Matches explicit directory section headings on WordPress B2 theme collection posts
 * (e.g. `<h2>资源目录</h2>`, `<h3>作品目录：</h3>`, `<h2>合集目录</h2>`).
 */
const DIRECTORY_HEADING_RE =
  /^(?:资源|作品|合集|图集|套图|更新|完整|全部|最新|以下)?目录(?:列表|清单|一览|索引|如下)?(?:\s*[:：]|(?:\s*\([^)]{0,24}\))|(?:\s*（[^）]{0,24}）))*\s*$/u;

/**
 * Sub-headings inside or after the directory that definitely mark non-directory footer/download sections.
 */
const STOP_HEADING_TEXT_RE =
  /(?:下载|网盘|提取|解压|教程|推荐|猜你喜欢|相关文章|相关合集|版权|免责|声明|说明|注意|会员|VIP|评论|赞助|打赏|常见问题)/iu;

/**
 * B2 theme download box, hidden paywall, related posts, and footer containers that terminate
 * or must be stripped from the directory scope.
 */
const B2_STOP_CONTAINER_RE =
  /<(div|section|aside|article|footer)\b[^>]*\b(?:id|class)\s*=\s*["'][^"']*(?:\bdownload-box\b|\bb2-download(?:-box)?\b|\bsingle-download(?:-box)?\b|\bpost-download\b|\bcontent-hidden\b|\bb2-hidden-box\b|\bcontent-show-roles\b|\bb2-content-hide\b|\bcontent-cap\b|\bpost-related\b|\brelated-posts\b|\bentry-footer\b|\bpost-footer\b|\bpost-tags\b|\bcomments-area\b)[^"']*["'][^>]*>/gi;

const B2_SHORTCODE_STOP_RE = /\[\s*(?:b2_file|content_hide|hide)\b/i;
const B2_SHORTCODE_STRIP_RE = /\[\s*(content_hide|hide)\b[^\]]*\][\s\S]*?\[\s*\/\1\s*\]|\[\s*b2_file\b[^\]]*\]/gi;

/**
 * Inline leading update-date prefix common on Costuan B2 directories:
 * e.g. `2026.01.02更新：博主名 NO.050 标题 [40P]`, `2026-01-02 更新: NO.050 ...`,
 * `2026/1/2新增：VOL.012 ...`, `【2026.01.02更新】NO.050 ...`.
 */
const LEADING_UPDATE_DATE_PREFIX_RE =
  /^(?:[\[【(（]\s*)?(20\d{2})[-./年](\d{1,2})[-./月](\d{1,2})日?\s*(?:最新)?(?:更新|新增|补档|补充|收录)(?:\s*[\]】)）])?(?:\s*[:：\-–—]\s*|\s+|(?=(?:NO|VOL)[\s._\-]?\d)|$)/iu;

const ANYWHERE_UPDATE_DATE_RE =
  /(20\d{2})[-./年](\d{1,2})[-./月](\d{1,2})日?\s*(?:最新)?(?:更新|新增|补档|补充|收录)[^\n]{0,60}/u;

/**
 * Pure update-announcement remainder after stripping a leading date prefix
 * (only skipped when no valid media tail and no numbered work exists).
 */
const PURE_UPDATE_REMAINDER_RE =
  /^(?:(?:共|本次|今日|最新|已)?(?:更新|新增|补档|补充|收录|上传|整理|同步|补齐)\s*(?:\d+\s*(?:套|期|部|集|个|篇))?|更新至\s*(?:NO\.?\s*\d+|第\s*\d+\s*[期套])?|持续更新中?|失效链接已补档|资源已补档|链接已修复).*$/iu;

const BOILERPLATE_LINE_RE =
  /^(?:目录|作品目录|资源目录|合集目录|更新日志|持续更新|百度网盘|网盘链接|下载地址|获取地址|解压密码|解压教程|点击展开|点击查看|展开查看|往期合集|历史合集|VIP\s*(?:免费|专属|会员|可下载)?|永久会员|登录后(?:可见|下载|查看)|以下是|以下为|本合集|共计\s*\d+\s*套|已更新至|温馨提示|免责声明|版权声明|相关推荐|猜你喜欢).*$/iu;

const EXTRA_RANGE_SUMMARY_RE =
  /^(?:.*?\s)?(?:\d{1,5}\s*[-~～—–至]\s*\d{1,5}\s*(?:期|套|部|集)|合集\s*\d+\s*[-~～—–至]\s*\d+\s*(?:期|套))(?:\s|$|[\[【(（])/iu;

const EMBEDDED_VOL_RE = /(?:^|[^A-Za-z0-9])(VOL\.?\s*\d{1,6})(?!\d)/iu;

interface TrackedUpdateNote {
  sortKey: number;
  note: string;
}

function parseValidDateSortKey(yearRaw: string, monthRaw: string, dayRaw: string): number | null {
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  const day = Number(dayRaw);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (year < 2000 || year > 2099 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  return year * 10000 + month * 100 + day;
}

function recordLaterUpdateNote(current: TrackedUpdateNote | null, sortKey: number, note: string): TrackedUpdateNote {
  const cleanNote = note.replace(/\s+/g, ' ').trim();
  if (!current || sortKey > current.sortKey) {
    return { sortKey, note: cleanNote };
  }
  return current;
}

function stripTagsToText(fragment: string): string {
  return decodeHtmlEntities(fragment.replace(/<[^>]+>/g, ''))
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts the B2 directory section starting after `<h2>资源目录</h2>` (or equivalent heading)
 * and terminating before the next same/higher-level heading, footer/download heading,
 * B2 `#download-box` / hidden-paywall / related container, or raw download shortcode.
 * Falls back conservatively to the full body (with B2 non-directory containers stripped) when
 * no explicit directory heading is present, allowing the circuit breaker to protect against
 * redesigned or non-collection pages.
 */
function extractCostuanDirectoryScope(html: string): {
  scopedHtml: string;
  preScopeHtml: string;
  hasExplicitHeading: boolean;
} {
  const headingRe = /<(h([1-6]))\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let dirHeadingMatch: { level: number; start: number; end: number } | null = null;
  let match: RegExpExecArray | null;

  while ((match = headingRe.exec(html)) !== null) {
    const level = Number(match[2]);
    const text = stripTagsToText(match[3] ?? '');
    if (DIRECTORY_HEADING_RE.test(text)) {
      dirHeadingMatch = {
        level,
        start: match.index,
        end: match.index + match[0].length
      };
      break;
    }
  }

  if (!dirHeadingMatch) {
    return {
      scopedHtml: html,
      preScopeHtml: '',
      hasExplicitHeading: false
    };
  }

  const preScopeHtml = html.slice(0, dirHeadingMatch.start);
  const afterHeading = html.slice(dirHeadingMatch.end);
  let stopOffset = afterHeading.length;

  // 1. Earliest next heading of same/higher level OR stop-topic sub-heading
  const stopHeadingScanner = /<(h([1-6]))\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let nextHeading: RegExpExecArray | null;
  while ((nextHeading = stopHeadingScanner.exec(afterHeading)) !== null) {
    const nextLevel = Number(nextHeading[2]);
    const nextText = stripTagsToText(nextHeading[3] ?? '');
    if (nextLevel <= dirHeadingMatch.level || STOP_HEADING_TEXT_RE.test(nextText)) {
      stopOffset = Math.min(stopOffset, nextHeading.index);
      break;
    }
  }

  // 2. Earliest B2 download-box / hidden-paywall / related-posts / footer container
  const containerScanner = new RegExp(B2_STOP_CONTAINER_RE.source, 'gi');
  const containerMatch = containerScanner.exec(afterHeading);
  if (containerMatch) {
    stopOffset = Math.min(stopOffset, containerMatch.index);
  }

  // 3. Earliest raw B2 download / hide shortcode
  const shortcodeMatch = B2_SHORTCODE_STOP_RE.exec(afterHeading);
  if (shortcodeMatch) {
    stopOffset = Math.min(stopOffset, shortcodeMatch.index);
  }

  return {
    scopedHtml: afterHeading.slice(0, stopOffset),
    preScopeHtml,
    hasExplicitHeading: true
  };
}

function isSuspiciousImplicitOrLeadingNumber(
  normalizedText: string,
  numbering: ParsedCostuanNumbering,
  hasMedia: boolean
): boolean {
  if (numbering.style !== 'leading' && numbering.style !== 'implicit') {
    return false;
  }
  const matchedDigits = normalizedText.slice(numbering.start, numbering.end).replace(/\D/g, '');
  const after = normalizedText.slice(numbering.end);
  const before = normalizedText.slice(0, numbering.start).trim();

  // Reject calendar years (e.g. "2025年12月 圣诞", "2025.01 自拍", "2025-05 作品")
  if (/^(?:19|20)\d{2}$/.test(matchedDigits) && /^(?:年|[-./]\s*\d{1,2})/u.test(after.trim())) {
    return true;
  }
  // Reject bare numeric ranges like "001~050" or "001 - 050" (must never downgrade to starting number)
  if (/^\s*[-–—~～至]\s*\d+/u.test(after)) {
    return true;
  }
  // Reject bare count / size tokens directly attached or space-separated from units (e.g. "300P精选", "180 套合集")
  if (
    /^\s*(?:(?:PP|MP4|MOV|JPG|PNG|GIF|TB|GB|MB|KB|P|V)(?![A-Za-z0-9])|(?:张|图|套|集|期|部|元|天|小时|分钟|篇|个))/iu.test(
      after
    )
  ) {
    return true;
  }
  // Reject obvious instruction lines without media (e.g. "100. 请先下载", "100. 下载解压")
  const restTrimmed = after.replace(/^[\s._\-–—:：、/|]+/u, '').trim();
  if (!hasMedia && /^(?:(?:请先?|先|务必)\s*)?(?:下载|解压|点击|复制|保存|安装|注意|打开|登录|查看|确认)/u.test(restTrimmed)) {
    return true;
  }
  // Guard implicit numeric matches buried inside long prose sentences
  if (numbering.style === 'implicit' && before.length > 0) {
    if (before.length > 48 || /[，。！？；,!;：:]/u.test(before)) {
      return true;
    }
  }
  return false;
}

function extractEmbeddedVol(text: string): string | null {
  const match = EMBEDDED_VOL_RE.exec(text);
  if (!match) return null;
  return match[1]!.replace(/\s+/g, '').toUpperCase();
}

function cleanEntryTail(
  tailRaw: string,
  options: {
    sourceOrder: number | null;
    qualifier: string | null;
    creatorNames: readonly string[];
    fallbackLabel: string;
  }
): string {
  const stripped = tailRaw.replace(/^[\s\-_–—:：.、/|]+/u, '').trim();
  let body = stripped;
  if (options.sourceOrder !== null) {
    const dupOrderMatch = /^(\d{1,6})[\s\-_–—:：.、/|]+(.+)$/u.exec(body);
    if (
      dupOrderMatch &&
      Number(dupOrderMatch[1]) === options.sourceOrder &&
      dupOrderMatch[2]!.trim().length > 0
    ) {
      body = dupOrderMatch[2]!.trim();
    }
  }
  const afterCreator = stripOptionalLeadingCreator(body, options.creatorNames) || body;
  if (options.qualifier) {
    if (!afterCreator) return options.qualifier;
    return afterCreator.startsWith(options.qualifier) ? afterCreator : `${options.qualifier} ${afterCreator}`;
  }
  return afterCreator || stripped || options.fallbackLabel;
}

/**
 * Parses a WordPress B2 theme Costuan collection HTML body into collision-safe entries.
 *
 * Key guarantees:
 * 1. Scopes strictly to `<h2>资源目录</h2>` (and equivalent headings) before `#download-box` / next section.
 * 2. Strips strikethrough `<del>`, `<s>`, `<strike>` balanced elements before line extraction.
 * 3. Strips inline leading update-date prefixes (e.g. `2026.01.02更新：`) while keeping and parsing
 *    the work entry on the same line, recording the latest update date in `lastUpdateNote`.
 * 4. Reuses `parseCostuanNumberRange` & `parseCostuanNumbering` with explicit `try/catch`:
 *    valid ranges increment `rangeLinesSkipped` (never fabricated); malformed/ambiguous ranges
 *    never crash and never fall back to the starting number (sent to `unparsedLines`).
 */
export function parseCostuanCollectionHtml(
  html: string,
  options: { creatorNames?: readonly string[] } = {}
): ParsedCostuanCollection {
  const creatorNames = options.creatorNames ?? [];
  const { scopedHtml, preScopeHtml } = extractCostuanDirectoryScope(html);

  let latestUpdateNote: TrackedUpdateNote | null = null;
  const scanFallbackUpdateNotes = (
    current: TrackedUpdateNote | null,
    scanLines: readonly string[]
  ): TrackedUpdateNote | null => {
    let next = current;
    for (const line of scanLines) {
      const m = ANYWHERE_UPDATE_DATE_RE.exec(line);
      if (!m) continue;
      const sortKey = parseValidDateSortKey(m[1]!, m[2]!, m[3]!);
      if (sortKey !== null) {
        next = recordLaterUpdateNote(next, sortKey, m[0]);
      }
    }
    return next;
  };

  if (preScopeHtml) {
    latestUpdateNote = scanFallbackUpdateNotes(latestUpdateNote, htmlToPlainLines(preScopeHtml));
  }

  // Strip any B2 download-box / hidden / related blocks remaining inside scope, plus raw B2 shortcodes
  const containerStrip = stripBalancedElements(scopedHtml, B2_STOP_CONTAINER_RE);
  const withoutShortcodes = containerStrip.html.replace(B2_SHORTCODE_STRIP_RE, '');
  // Strip strikethrough items (<del>, <s>, <strike>) without touching <span>/<strong>/<section>
  const strikeStrip = stripBalancedElements(withoutShortcodes, /<(del|s|strike)(?=\s|>|\/)[^>]*>/gi);
  // Strip any inner sub-headings (e.g. <h3>2025年更新</h3>), scanning them for date notes first
  const headingStrip = stripBalancedElements(strikeStrip.html, /<(h[1-6])\b[^>]*>/gi);
  for (const frag of headingStrip.strippedFragments) {
    latestUpdateNote = scanFallbackUpdateNotes(latestUpdateNote, htmlToPlainLines(frag));
  }

  const lines = htmlToPlainLines(headingStrip.html);
  const seenNormalizedEffective = new Set<string>();
  let duplicateLinesRemoved = 0;
  let rangeLinesSkipped = 0;
  const unparsedLines: string[] = [];

  interface IntermediateEntry {
    sourceOrder: number | null;
    sourceOrderLabel: string | null;
    prefixKind: ParsedUpstreamEntry['prefixKind'];
    embeddedVol: string | null;
    rawTitle: string;
    cleanTitle: string;
    media: ParsedMediaTail | null;
    normalizedEffective: string;
    contentHash: string;
  }

  const intermediates: IntermediateEntry[] = [];

  for (const rawLine of lines) {
    if (!rawLine) continue;

    // 1. Strip inline leading update-date prefix (NEVER drop the line if a work follows!)
    let effectiveLine = rawLine;
    const datePrefixMatch = LEADING_UPDATE_DATE_PREFIX_RE.exec(rawLine);
    if (datePrefixMatch) {
      const sortKey = parseValidDateSortKey(datePrefixMatch[1]!, datePrefixMatch[2]!, datePrefixMatch[3]!);
      const remainder = rawLine.slice(datePrefixMatch[0].length).trim();
      if (sortKey !== null) {
        const noteText =
          remainder.length === 0 || (PURE_UPDATE_REMAINDER_RE.test(remainder) && !extractMediaTailBracket(remainder).media)
            ? rawLine.slice(0, 80).trim()
            : datePrefixMatch[0].replace(/[\s:：\-–—]+$/u, '').trim();
        latestUpdateNote = recordLaterUpdateNote(latestUpdateNote, sortKey, noteText);
      }
      if (!remainder) {
        continue;
      }
      const remainderHasMedia = Boolean(extractMediaTailBracket(remainder).media);
      if (PURE_UPDATE_REMAINDER_RE.test(remainder) && !remainderHasMedia) {
        continue;
      }
      effectiveLine = remainder;
    }

    const { strippedText: withoutTail, media } = extractMediaTailBracket(effectiveLine);

    // 2. Skip obvious non-work boilerplate lines (only when no valid media bracket is attached)
    if (!media && BOILERPLATE_LINE_RE.test(effectiveLine)) {
      latestUpdateNote = scanFallbackUpdateNotes(latestUpdateNote, [effectiveLine]);
      continue;
    }

    // 3. Deduplicate exact duplicate work lines (computed on date-stripped effectiveLine for stability)
    const normalizedEffective = normalizeRawLineForHash(effectiveLine);
    if (!normalizedEffective) continue;
    if (seenNormalizedEffective.has(normalizedEffective)) {
      duplicateLinesRemoved += 1;
      continue;
    }

    // 4. Safe range guard via costuan-numbering-range.ts (explicit try/catch — NEVER crash or downgrade)
    let parsedRange: CostuanNumberRange | null = null;
    let rangeMalformed = false;
    try {
      parsedRange = parseCostuanNumberRange(withoutTail);
    } catch {
      rangeMalformed = true;
    }
    if (rangeMalformed) {
      unparsedLines.push(rawLine);
      continue;
    }
    if (parsedRange) {
      rangeLinesSkipped += 1;
      continue;
    }
    if (!media && EXTRA_RANGE_SUMMARY_RE.test(withoutTail)) {
      rangeLinesSkipped += 1;
      continue;
    }

    const normalizedWithoutTail = withoutTail.normalize('NFKC').replace(/\u00a0/gu, ' ').trim();
    const bodyNoCreatorPre = stripOptionalLeadingCreator(normalizedWithoutTail, creatorNames).trim();
    const bareRangeMatch = /^(\d{1,4})\s*[-–—~～至]\s*(\d{1,4})(?:\s|$|[^A-Za-z0-9])/u.exec(bodyNoCreatorPre);
    if (!media && bareRangeMatch && !/^(?:19|20)\d{2}[-./]\d{1,2}(?:\b|[^\d])/u.test(bodyNoCreatorPre)) {
      const rangeStartNum = Number(bareRangeMatch[1]);
      const rangeEndNum = Number(bareRangeMatch[2]);
      if (rangeStartNum >= 1 && rangeEndNum > rangeStartNum && rangeEndNum <= 9999) {
        rangeLinesSkipped += 1;
      } else {
        unparsedLines.push(rawLine);
      }
      continue;
    }

    // 5. Reuse parseCostuanNumbering safely inside try/catch
    let numbering: ParsedCostuanNumbering | null = null;
    let numberingFailed = false;
    try {
      numbering = parseCostuanNumbering(normalizedWithoutTail);
    } catch {
      numberingFailed = true;
    }
    if (numberingFailed) {
      unparsedLines.push(rawLine);
      continue;
    }
    if (numbering?.range) {
      rangeLinesSkipped += 1;
      continue;
    }

    if (numbering && !isSuspiciousImplicitOrLeadingNumber(normalizedWithoutTail, numbering, Boolean(media))) {
      const tailRaw = normalizedWithoutTail.slice(numbering.end);
      const contentHash = shortHash8(normalizedEffective);

      if (numbering.scheme === 'NO' && numbering.order !== null) {
        const prefixKind: ParsedUpstreamEntry['prefixKind'] =
          numbering.style === 'explicit' ? 'NO' : 'BARE_NUM';
        const sourceOrderLabel =
          prefixKind === 'NO' ? numbering.canonicalLabel : numbering.rawLabel;
        const cleanTitle = cleanEntryTail(tailRaw, {
          sourceOrder: numbering.order,
          qualifier: numbering.qualifier,
          creatorNames,
          fallbackLabel: sourceOrderLabel
        });
        seenNormalizedEffective.add(normalizedEffective);
        intermediates.push({
          sourceOrder: numbering.order,
          sourceOrderLabel,
          prefixKind,
          embeddedVol: extractEmbeddedVol(cleanTitle),
          rawTitle: rawLine,
          cleanTitle,
          media,
          normalizedEffective,
          contentHash
        });
        continue;
      }

      if (numbering.scheme === 'VOL' && numbering.order !== null) {
        const cleanTitle = cleanEntryTail(tailRaw, {
          sourceOrder: numbering.order,
          qualifier: numbering.qualifier,
          creatorNames,
          fallbackLabel: numbering.canonicalLabel
        });
        const embeddedVol = `VOL.${String(numbering.order).padStart(3, '0')}`;
        seenNormalizedEffective.add(normalizedEffective);
        intermediates.push({
          sourceOrder: numbering.order,
          sourceOrderLabel: numbering.canonicalLabel,
          prefixKind: 'VOL',
          embeddedVol,
          rawTitle: rawLine,
          cleanTitle,
          media,
          normalizedEffective,
          contentHash
        });
        continue;
      }

      if (numbering.scheme === 'SPECIAL') {
        const afterSpecial = tailRaw.replace(/^[\s\-_–—:：.、/|]+/u, '').trim();
        const afterCreator = stripOptionalLeadingCreator(afterSpecial, creatorNames) || afterSpecial;
        const cleanTitle = afterCreator
          ? `${numbering.canonicalLabel} ${afterCreator}`
          : numbering.canonicalLabel;
        seenNormalizedEffective.add(normalizedEffective);
        intermediates.push({
          sourceOrder: null,
          sourceOrderLabel: numbering.canonicalLabel,
          prefixKind: 'UNNUMBERED',
          embeddedVol: extractEmbeddedVol(cleanTitle),
          rawTitle: rawLine,
          cleanTitle,
          media,
          normalizedEffective,
          contentHash
        });
        continue;
      }
    }

    // 6. Conservative 2-digit bare number fallback (e.g. "01 校园写真 [25P]" after optional creator prefix)
    const bodyNoCreator = stripOptionalLeadingCreator(withoutTail, creatorNames).normalize('NFKC').trim();
    const bareTwoDigitMatch = /^(\d{2})[\s._、：:]+(.+)$/u.exec(bodyNoCreator);
    if (
      bareTwoDigitMatch &&
      !/^[-~～—–至]\s*\d+/u.test(bareTwoDigitMatch[2]!.trim()) &&
      !/^(?:月|日|年|岁|元|天|小时|分钟|张|图|套|集|期|部|篇|个|(?:PP|MP4|MOV|JPG|PNG|GIF|TB|GB|MB|KB|P|V)(?![A-Za-z0-9]))/iu.test(
        bareTwoDigitMatch[2]!.trim()
      )
    ) {
      const orderStr = bareTwoDigitMatch[1]!;
      const restRaw = bareTwoDigitMatch[2]!.trim();
      const sourceOrder = Number(orderStr);
      if (
        media ||
        (restRaw.length >= 2 && !/^(?:下载|解压|点击|复制|保存|安装|注意)/u.test(restRaw))
      ) {
        const cleanTitle = stripOptionalLeadingCreator(restRaw, creatorNames) || restRaw;
        seenNormalizedEffective.add(normalizedEffective);
        intermediates.push({
          sourceOrder,
          sourceOrderLabel: orderStr,
          prefixKind: 'BARE_NUM',
          embeddedVol: extractEmbeddedVol(cleanTitle),
          rawTitle: rawLine,
          cleanTitle,
          media,
          normalizedEffective,
          contentHash: shortHash8(normalizedEffective)
        });
        continue;
      }
    }

    // 7. Unnumbered work line carrying an explicit valid media tail bracket
    if (media && bodyNoCreator.length >= 1) {
      seenNormalizedEffective.add(normalizedEffective);
      intermediates.push({
        sourceOrder: null,
        sourceOrderLabel: null,
        prefixKind: 'UNNUMBERED',
        embeddedVol: extractEmbeddedVol(bodyNoCreator),
        rawTitle: rawLine,
        cleanTitle: bodyNoCreator,
        media,
        normalizedEffective,
        contentHash: shortHash8(normalizedEffective)
      });
      continue;
    }

    // 8. Truly unparsed line (feeds parse circuit breaker)
    unparsedLines.push(rawLine);
  }

  // Detect same-order collisions across distinct lines
  const orderCounts = new Map<number, number>();
  for (const item of intermediates) {
    if (item.sourceOrder !== null) {
      orderCounts.set(item.sourceOrder, (orderCounts.get(item.sourceOrder) ?? 0) + 1);
    }
  }
  const collisionOrders = [...orderCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([order]) => order)
    .sort((a, b) => a - b);
  const collisionSet = new Set(collisionOrders);

  const entries: ParsedUpstreamEntry[] = intermediates.map((item) => {
    let entryKey: string;
    let orderCollision = false;
    if (item.sourceOrder === null) {
      entryKey = `unnum:${item.contentHash}`;
    } else if (collisionSet.has(item.sourceOrder)) {
      orderCollision = true;
      entryKey = `ord:${item.sourceOrder}#c:${item.contentHash}`;
    } else {
      entryKey = `ord:${item.sourceOrder}`;
    }
    return {
      entryKey,
      sourceOrder: item.sourceOrder,
      sourceOrderLabel: item.sourceOrderLabel,
      prefixKind: item.prefixKind,
      embeddedVol: item.embeddedVol,
      rawTitle: item.rawTitle,
      cleanTitle: item.cleanTitle,
      mediaSummary: item.media?.mediaSummary ?? null,
      declaredImages: item.media?.declaredImages ?? null,
      declaredVideos: item.media?.declaredVideos ?? null,
      declaredBytes: item.media?.declaredBytes ?? null,
      orderCollision,
      contentHash: item.contentHash
    };
  });

  return {
    entries,
    lastUpdateNote: latestUpdateNote?.note ?? null,
    quoteBlockCount: 0,
    collapseTriggersStripped: 0,
    duplicateLinesRemoved,
    rangeLinesSkipped,
    unparsedLines,
    collisionOrders
  };
}

const LEADING_BRACKET_TAG_RE =
  /^(?:\s*[\[【]\s*(?:cosplay|cos|写真|美图|套图|图包|福利|合集|国模|日模|韩模|二次元|网红|微密|私房|持续更新|高清|全集)[^\]】]{0,20}[\]】]\s*)+/iu;

const COSTUAN_COLLECTION_SPLIT_RE =
  /\s*(?:[-–—|｜]\s*)?(?:(?:COSPLAY|COS|美女|韩国|国外|日本|泰国|欧美|性感|网红|微博|次元|少女|二次元|国模|嫩模|福利|私房|微密)\s*)*(?:写真图片包|写真图包|写真图片|写真图集|写真|图集|图片包|图片|套图|图包|作品|视频|微密|私房|福利)*\s*合集.*$/iu;

const TRAILING_TAG_SUFFIX_RE =
  /\s*(?:[\[【]\s*(?:\d+\s*[套期部集][^\]】]*|cosplay|cos|持续更新|合集|微博图[^\]】]*)\s*[\]】]\s*)+$/iu;

const DECLARED_COUNT_RE = /(?:共\s*)?(\d{1,6})\s*(?:套|期|部|集)/u;

/**
 * Extracts canonical primary creator name, optional parenthesized / slash-separated aliases,
 * and declared work count from Costuan collection titles across `meituheji`, `qzhj`, and `xrhj`.
 */
export function parseCostuanCollectionTitle(rawTitle: string): ParsedCollectionTitleIdentity {
  const decoded = decodeHtmlEntities(rawTitle).normalize('NFKC').replace(/\s+/g, ' ').trim();
  const countMatch = DECLARED_COUNT_RE.exec(decoded);
  const declaredWorkCount = countMatch ? Number(countMatch[1]) : null;

  const withoutLeadingTags = decoded.replace(LEADING_BRACKET_TAG_RE, '').trim() || decoded;
  const legacyCreator = parseCostuanCollectionCreator(withoutLeadingTags);
  const strippedLead = withoutLeadingTags
    .replace(COSTUAN_COLLECTION_SPLIT_RE, '')
    .replace(TRAILING_TAG_SUFFIX_RE, '')
    .replace(/\s*(?:(?:COSPLAY|COS)\s*)?(?:写真图片包|写真图包|写真图片|写真图集|写真|图集|图片包|图片|图包|套图)\s*$/iu, '')
    .replace(/[\s\-–—|｜:：]+$/u, '')
    .trim();

  const rawLead = (legacyCreator || strippedLead || withoutLeadingTags).trim();
  const lead =
    rawLead
      .replace(/\s*(?:COSPLAY|COS|写真图片包|写真图包|写真图片|写真图集|写真|图集|图片包|图片|套图)\s*$/iu, '')
      .replace(/[\s\-–—|｜:：]+$/u, '')
      .trim() || rawLead;
  const aliases: string[] = [];
  const primaryParts: string[] = [];

  // Extract parenthesized aliases: "NameA(AliasB)" or "NameA（AliasB / AliasC）"
  const parenRe = /[（(]([^）)]{1,80})[）)]/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = parenRe.exec(lead)) !== null) {
    const before = lead.slice(lastIdx, match.index).trim();
    if (before) primaryParts.push(before);
    const inside = match[1]!.trim();
    for (const aliasToken of inside.split(/[/／、,|｜]+/)) {
      const cleaned = aliasToken.trim();
      if (cleaned && !/^(?:\d+\s*[套期部集]|cosplay|cos|持续更新)$/iu.test(cleaned)) {
        aliases.push(cleaned);
      }
    }
    lastIdx = match.index + match[0].length;
  }
  const tail = lead.slice(lastIdx).trim();
  if (tail) primaryParts.push(tail);

  const joinedPrimary = primaryParts.join(' ').replace(/\s+/g, ' ').trim() || lead;

  // Support slash-separated aliases in primary segment: "主名/别名B" or "主名 / 别名B / 别名C"
  const slashTokens = joinedPrimary
    .split(/\s*[/／]\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
  const primaryName = slashTokens[0] || joinedPrimary;
  for (let i = 1; i < slashTokens.length; i += 1) {
    aliases.push(slashTokens[i]!);
  }

  return {
    primaryName,
    aliases: [...new Set(aliases.filter((a) => a.toLowerCase() !== primaryName.toLowerCase()))],
    declaredWorkCount,
    rawLeadSegment: lead
  };
}
