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
 * Core directory heading keywords (e.g. "资源目录", "作品目录", "合集目录", "最新目录如下").
 */
const DIRECTORY_HEADING_CORE_RE =
  /^(?:资源|作品|合集|图集|套图|更新|完整|全部|最新|以下)?目录(?:列表|清单|一览|索引|如下)?$/u;

const DIRECTORY_HEADING_SUFFIX_TOKEN_RE =
  /^(?:\s*(?:[:：\-–—]\s*)?(?:共\s*\d+\s*[套期部集]|持续更新中?|更新至[^\s，,。]{0,20}|20\d{2}[-./年]\d{1,2}[-./月]\d{1,2}日?\s*(?:最新)?(?:更新|新增)?)|\s*[:：\-–—]+|\s*[\[【(（][^\]】)）]{0,28}[\]】)）])/u;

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
 * Bracketed leading update-date prefix where the closing bracket itself provides a complete boundary
 * (e.g. `【2026.01.02更新】白银81 NO.050 ...`, `【2026.01.02更新】051 ...`, `[2026-01-02更新]圣诞私房 [40P]`).
 */
const LEADING_BRACKETED_UPDATE_DATE_PREFIX_RE =
  /^[\[【(（]\s*(20\d{2})[-./年](\d{1,2})[-./月](\d{1,2})日?\s*(?:最新)?(?:更新|新增|补档|补充|收录)\s*[\]】)）](?:\s*[:：\-–—]\s*|\s*)/iu;

/**
 * Unbracketed leading update-date prefix requiring an explicit separator, whitespace, NO/VOL start, or EOL
 * (e.g. `2026.01.02更新：博主名 NO.050 ...`, `2026-01-02 更新: VOL.012 ...`, `2026/1/2新增：051 ...`).
 */
const LEADING_PLAIN_UPDATE_DATE_PREFIX_RE =
  /^(20\d{2})[-./年](\d{1,2})[-./月](\d{1,2})日?\s*(?:最新)?(?:更新|新增|补档|补充|收录)(?:\s*[:：\-–—]\s*|\s+|(?=(?:NO|VOL)[\s._\-]?\d)|$)/iu;

/**
 * Leading action verb right after a date prefix directly preceding a numbered work
 * (e.g. `补档 NO.042 紫阳花`, `新增 NO.050 原神 甘雨`, `更新至NO.050 甘雨`).
 */
const LEADING_UPDATE_ACTION_VERB_RE =
  /^(?:补档|新增|补充|更新至|更新|收录|修复)(?:\s*[:：\-–—]\s*|\s+|(?=(?:NO|VOL)[\s._\-]?\d))/iu;

const ANYWHERE_UPDATE_DATE_SOURCE =
  '(20\\d{2})[-./年](\\d{1,2})[-./月](\\d{1,2})日?\\s*(?:最新)?(?:更新|新增|补档|补充|收录)';

/**
 * Pure update-announcement remainder after stripping a leading date prefix.
 * Tightly anchored (never `.*$` after verbs) so real numbered works like `补档 NO.042 紫阳花`
 * or `更新至NO.050 甘雨` are NEVER swallowed.
 */
const PURE_UPDATE_REMAINDER_RE =
  /^(?:(?:共|本次|今日|最新|已)?(?:更新|新增|补档|补充|收录|上传|整理|同步|补齐)\s*\d+\s*(?:套|期|部|集|个|篇)(?:\s*[，,。！!]?\s*(?:持续更新中?|敬请期待|详见目录|如下))?|更新至\s*(?:(?:NO|VOL)[\s._]*\d{1,4}|第\s*\d{1,4}\s*[期套])(?:\s*[，,。！!]?\s*(?:持续更新中?|共\s*\d+\s*[套期]))?|持续更新中?|失效链接已补档|资源已补档|链接已修复)\s*[。！!~～]*$/iu;

const BOILERPLATE_LINE_RE =
  /^(?:目录|作品目录|资源目录|合集目录|更新日志|持续更新|百度网盘|网盘链接|下载地址|获取地址|解压密码|解压教程|点击展开|点击查看|展开查看|往期合集|历史合集|VIP\s*(?:免费|专属|会员|可下载)?|永久会员|登录后(?:可见|下载|查看)|以下是|以下为|本合集|共计\s*\d+\s*套|已更新至|温馨提示|免责声明|版权声明|相关推荐|猜你喜欢).*$/iu;

const EXTRA_RANGE_SUMMARY_RE =
  /^(?:.*?\s)?(?:\d{1,5}\s*[-~～—–至]\s*\d{1,5}\s*(?:期|套|部|集)|合集\s*\d+\s*[-~～—–至]\s*\d+\s*(?:期|套))(?:\s|$|[\[【(（])/iu;

const EMBEDDED_VOL_RE = /(?:^|[^A-Za-z0-9])VOL[\s._\-–—]*(\d{1,6})(?!\d)/iu;

const EXPLICIT_NO_VOL_TOKEN_RE = /(?:^|[^A-Za-z0-9])(?:NO|VOL)[\s._]*\d/iu;

const UNIT_OR_CALENDAR_SUFFIX_RE =
  /^\s*(?:(?:PP|MP4|MOV|JPG|PNG|GIF|TB|GB|MB|KB|P|V)(?![A-Za-z0-9])|(?:月|日|年|岁|张|图|套|集|期|部|元|天|小时|分钟|篇|个))/iu;

const INSTRUCTION_START_RE =
  /^(?:(?:请先?|先|务必)\s*)?(?:下载|解压|点击|复制|保存|安装|注意|打开|登录|查看|确认)/u;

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

function isAllowedHeadingSuffix(suffix: string): boolean {
  let cursor = suffix.trim();
  let guard = 0;
  while (cursor.length > 0 && guard < 8) {
    guard += 1;
    const m = DIRECTORY_HEADING_SUFFIX_TOKEN_RE.exec(cursor);
    if (!m || m[0].length === 0) {
      return false;
    }
    cursor = cursor.slice(m[0].length).trim();
  }
  return cursor.length === 0;
}

function isDirectoryHeadingText(rawText: string): boolean {
  const text = rawText.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (!text || text.length > 80) return false;

  // Unwrap optional outer 【...】 or [...] (e.g. "【资源目录】", "[作品目录]", "【资源目录】持续更新")
  const wrapped = /^[\[【]\s*([^\]】]+?)\s*[\]】](.*)$/u.exec(text);
  if (wrapped) {
    const inner = wrapped[1]!.trim();
    const rest = wrapped[2]!.trim();
    if (DIRECTORY_HEADING_CORE_RE.test(inner) && (rest === '' || isAllowedHeadingSuffix(rest))) {
      return true;
    }
  }

  // Match core heading at start followed by allowed structured suffix tokens
  const coreMatch =
    /^((?:资源|作品|合集|图集|套图|更新|完整|全部|最新|以下)?目录(?:列表|清单|一览|索引|如下)?)(.*)$/u.exec(text);
  if (!coreMatch) return false;
  return isAllowedHeadingSuffix(coreMatch[2] ?? '');
}

/**
 * Strips HTML comments, `<script>`, and `<style>` blocks upfront in a single left-to-right pass
 * so a literal `'<!--'` inside `<script>` cannot swallow the directory body, and commented-out
 * headings / `#download-box` / `<del>` tags cannot hijack scoping or balanced stripping.
 */
function stripHtmlCommentsAndScripts(html: string): string {
  return String(html ?? '').replace(
    /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>/gi,
    ''
  );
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
  const headingRe = /<(h([1-6]))\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
  let dirHeadingMatch: { level: number; start: number; end: number } | null = null;
  let match: RegExpExecArray | null;

  while ((match = headingRe.exec(html)) !== null) {
    const level = Number(match[2]);
    const text = stripTagsToText(match[3] ?? '');
    if (isDirectoryHeadingText(text)) {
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
  const stopHeadingScanner = /<(h([1-6]))\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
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

function isCalendarYearNumber(num: number): boolean {
  return Number.isInteger(num) && num >= 1990 && num <= 2099;
}

function isYearMonthPair(first: number, second: number): boolean {
  return isCalendarYearNumber(first) && Number.isInteger(second) && second >= 1 && second <= 12;
}

const RANGE_SUMMARY_KEYWORD_ANYWHERE_RE =
  /(?:合集|全集|打包|归档|汇总|目录|历史|旧作|早期|往期|倒序|^\s*[套期部集]|(?:共\s*)?\d+\s*[套期部集])/u;

/**
 * Classifies bare numeric ranges (without explicit NO/VOL) anywhere in `workText`.
 * Runs regardless of whether a media bracket is present so ranges like `001-010 [320P]`,
 * `001-010合集`, `001-010(合集)`, `050-010倒序合集`, or `早期作品 001-010 汇总` NEVER
 * downgrade into `ord:1` / `ord:10` / `ord:50`, while preserving calendar ranges (`2021-2023`),
 * `YYYY-MM` dates (`2025-12`), `001 - 2025 圣诞`, and mid-title `MM-DD` dates (`001 05-01 劳动节 [30P]`).
 */
function inspectBareNumericRange(workText: string, hasMedia: boolean): 'none' | 'valid_range' | 'malformed_range' {
  // Lines carrying an explicit NO/VOL token are governed by explicit range & numbering rules
  if (EXPLICIT_NO_VOL_TOKEN_RE.test(workText)) {
    return 'none';
  }
  const leadingOrderMatch = /^(\d{3,4})\s+(?![-–—~～至])/u.exec(workText);
  const leadingIsValidOrder = Boolean(leadingOrderMatch && !isCalendarYearNumber(Number(leadingOrderMatch[1])));

  const scanner =
    /(?:^|[\s(（\[【])(\d{1,4})\s*([-–—~～至])\s*(\d{1,4})(?=\s|$|[\])）】(（\[【:：、/|.;；，,。！!]|[-–—~～至]|(?:合集|全集|打包|归档|汇总|倒序|早期|往期|套|期|部|集))/gu;
  let validCount = 0;
  let match: RegExpExecArray | null;
  while ((match = scanner.exec(workText)) !== null) {
    const firstDigits = match[1]!;
    const first = Number(firstDigits);
    const sep = match[2]!;
    const secondDigits = match[3]!;
    const second = Number(secondDigits);
    const afterMatch = workText.slice(match.index + match[0].length);
    const isDashSep = sep === '-' || sep === '–' || sep === '—';

    // 1. Ignore calendar year ranges (e.g. "2021-2023 历年精选") and YYYY-MM dates (e.g. "2025-12 圣诞")
    if (isCalendarYearNumber(first) && isCalendarYearNumber(second) && second > first) {
      continue;
    }
    if (isDashSep && isYearMonthPair(first, second)) {
      continue;
    }
    // 2. Preserve leading order followed by spaced 4-digit calendar year title (e.g. "001 - 2025 圣诞 [30P]")
    if (
      isDashSep &&
      !isCalendarYearNumber(first) &&
      isCalendarYearNumber(second) &&
      afterMatch.trim().length > 0 &&
      !RANGE_SUMMARY_KEYWORD_ANYWHERE_RE.test(afterMatch)
    ) {
      continue;
    }
    // 3. Preserve mid-title MM-DD month-day dates when line already starts with a clear 3-4 digit collection order + media
    //    (e.g. "001 05-01 劳动节 [30P]", "001 12-25 圣诞 [30P]")
    if (
      leadingIsValidOrder &&
      hasMedia &&
      match.index > 0 &&
      isDashSep &&
      firstDigits.length === 2 &&
      secondDigits.length === 2 &&
      first >= 1 &&
      first <= 12 &&
      second >= 1 &&
      second <= 31 &&
      !RANGE_SUMMARY_KEYWORD_ANYWHERE_RE.test(afterMatch)
    ) {
      continue;
    }

    // Chained range endpoint (e.g. "001-010-020") is malformed
    if (/^\s*[-–—~～至]\s*\d/u.test(afterMatch)) {
      return 'malformed_range';
    }
    if (first >= 1 && second > first && second <= 9999) {
      validCount += 1;
    } else {
      return 'malformed_range';
    }
  }
  if (validCount > 1) return 'malformed_range';
  if (validCount === 1) return 'valid_range';
  return 'none';
}

/**
 * Detects real single-set works formatted as `[prefix] NO.<n> - <digit-led title>` (e.g. `NO.001 - 2B女仆 [30P]`,
 * `UnknownCreator NO.001 - 2B女仆 [30P]`, `NO.001 - 2025 圣诞`, `NO.001 - 18岁生日 [40P]`, `NO.004 - 02 国家队 [40P]`)
 * so they are NOT misclassified by `parseCostuanNumberRange` as numeric ranges or thrown as malformed ranges.
 * Strictly refuses spaced-dash real/malformed ranges (`NO.001 - 010 早期合集`, `NO.026 - 018 倒序`,
 * `NO.001 - 010 共10套`, `NO.001 - 010 (合集)`, `NO.000 - 010 零起点`) so Step 4b handles them accurately.
 */
function parseExplicitNumberDashNumericTitle(
  workText: string,
  hasMedia: boolean
): { beforeRaw: string; scheme: 'NO' | 'VOL'; order: number; canonicalLabel: string; tailRaw: string } | null {
  const m =
    /^(?:([^\s，。！？；,!?:：][^，。！？；,!?:：]{0,30}?)\s+)?(NO|VOL)[\s._]*(\d{1,4})(\s*[-–—]\s*)(\d+)([\s\S]*)$/iu.exec(
      workText
    );
  if (!m) return null;
  const beforeRaw = m[1] ?? '';
  if (beforeRaw && EXPLICIT_NO_VOL_TOKEN_RE.test(beforeRaw)) return null;

  const scheme = m[2]!.toUpperCase() as 'NO' | 'VOL';
  const firstDigits = m[3]!;
  const order = Number(firstDigits);
  const sep = m[4]!;
  const secondDigits = m[5]!;
  const secondNum = Number(secondDigits);
  const afterSecond = m[6] ?? '';

  // Reject invalid endpoints (e.g. NO.000 - 010) and multi/chained ranges
  if (!Number.isSafeInteger(order) || order < 1 || !Number.isSafeInteger(secondNum) || secondNum < 1) {
    return null;
  }
  if (/(?:NO|VOL)[\s._]*\d+\s*[-–—~～至]/iu.test(afterSecond)) return null;
  if (/^\s*[-–—~～至]\s*(?:\d|NO\b|VOL\b)/iu.test(afterSecond)) return null;

  const hasSpacedDash = /^\s+[-–—]\s+$/.test(sep);
  const isAlnumTitleToken = /^[A-Za-z]/u.test(afterSecond); // e.g. 2B女仆, 9S, 3D, 1st
  const isAgeOrCalendarYearTitle =
    /^(?:岁|年|月|日|%|℃|小时|分钟)/u.test(afterSecond) ||
    (isCalendarYearNumber(secondNum) &&
      /^\s*[\p{Script=Han}]/u.test(afterSecond) &&
      !RANGE_SUMMARY_KEYWORD_ANYWHERE_RE.test(afterSecond));
  const looksLikeRangeEndpoint =
    (secondDigits.length >= 3 && !isCalendarYearNumber(secondNum)) ||
    (secondDigits.length === firstDigits.length && firstDigits.startsWith('0') && secondDigits.startsWith('0'));
  const isSpacedDashMediaTitle =
    hasSpacedDash &&
    hasMedia &&
    afterSecond.trim().length > 0 &&
    !looksLikeRangeEndpoint &&
    !RANGE_SUMMARY_KEYWORD_ANYWHERE_RE.test(afterSecond);

  if (!isAlnumTitleToken && !isAgeOrCalendarYearTitle && !isSpacedDashMediaTitle) {
    return null;
  }

  return {
    beforeRaw,
    scheme,
    order,
    canonicalLabel: `${scheme}.${String(order).padStart(3, '0')}`,
    tailRaw: `${secondDigits}${afterSecond}`
  };
}

function hasValidExplicitNumberBoundary(after: string): boolean {
  return (
    after === '' ||
    /^\s/.test(after) ||
    /^[-_–—:：.、/|]/.test(after) ||
    /^[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF【\[（(《「『】\]）)》」』]/u.test(after)
  );
}

function isSuspiciousExplicitNumbering(
  workText: string,
  numbering: ParsedCostuanNumbering,
  hasMedia: boolean
): boolean {
  if (numbering.style !== 'explicit') return false;
  const after = workText.slice(numbering.end);
  const before = workText.slice(0, numbering.start).trim();

  // Reject glued ASCII suffixes such as "NO.1st 纪念写真" (mirrors ecytt-parser boundary rules)
  if (!hasValidExplicitNumberBoundary(after)) {
    return true;
  }
  // When no media tail is present, block embedded prose/announcement sentences mentioning NO.<n>
  if (!hasMedia) {
    if (
      before.length > 36 ||
      /[，。！？；,!?:：]/u.test(before) ||
      /^(?:注意|提示|说明|目前|当前|已经?|本合集|暂|仅|如果|请|欢迎|网盘|编号|原目录|历史目录)/u.test(before)
    ) {
      return true;
    }
    const afterTrimmed = after.trim();
    if (/^(?:之前|以前|之后|以后|开始|为止|请|已?包含|均已|全部|的(?:\s|$)|[，。！？；])/u.test(afterTrimmed)) {
      return true;
    }
  }
  return false;
}

function isSuspiciousImplicitOrLeadingNumber(
  workText: string,
  numbering: ParsedCostuanNumbering,
  hasMedia: boolean
): boolean {
  if (numbering.style !== 'leading' && numbering.style !== 'implicit') {
    return false;
  }
  const matchedDigits = workText.slice(numbering.start, numbering.end).replace(/\D/g, '');
  const after = workText.slice(numbering.end);
  const before = workText.slice(0, numbering.start).trim();

  // Because known creatorNames were already stripped into `workText`, any non-explicit bare number
  // appearing mid-title (start > 0, e.g. "赛博朋克 2077 露西", "少女前线 416 女仆") must NOT become sourceOrder!
  if (before.length > 0) {
    return true;
  }
  // Never latch onto the right endpoint of any numeric range (defense-in-depth)
  if (/\d\s*[-–—~～至]\s*$/u.test(workText.slice(0, numbering.start))) {
    return true;
  }
  // Reject bare 4-digit calendar years (e.g. "2025 圣诞特别篇", "2025年12月 圣诞", "2021-2023 历年精选")
  if (/^(?:19|20)\d{2}$/.test(matchedDigits)) {
    return true;
  }
  // Reject bare numeric ranges like "001~050" or "001 - 050"
  if (/^\s*[-–—~～至]\s*\d+/u.test(after)) {
    return true;
  }
  // Reject bare count / size tokens directly attached or space-separated from units (e.g. "300P精选", "180 套合集")
  if (UNIT_OR_CALENDAR_SUFFIX_RE.test(after)) {
    return true;
  }
  // Reject obvious instruction lines without media (e.g. "100. 请先下载", "100. 下载解压")
  const restTrimmed = after.replace(/^[\s._\-–—:：、/|]+/u, '').trim();
  if (!hasMedia && INSTRUCTION_START_RE.test(restTrimmed)) {
    return true;
  }
  return false;
}

function extractEmbeddedVol(text: string): string | null {
  const match = EMBEDDED_VOL_RE.exec(text);
  if (!match) return null;
  return `VOL.${match[1]!}`;
}

const WRAPPER_BRACKET_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['【', '】'],
  ['[', ']'],
  ['（', '）'],
  ['(', ')'],
  ['《', '》'],
  ['「', '」'],
  ['『', '』']
];

const GENERIC_NON_CREATOR_TOKEN_RE =
  /^(?:美女|女神|模特|嫩模|网红|福利姬|COSER|COSPLAY|COS|少女|写真|图集|套图|合集|全集|作品|视频|韩国|日本|泰国|欧美|国外|国内|中国|台湾|香港|韩模|日模|国模|二次元美女|目录|资源目录|作品目录|VOL|NO|MP4|MOV|AVI|MKV|PDF|VIP|NEW|HOT|SET|PART)$/iu;

const GLUED_EXPLICIT_NO_VOL_START_RE = /^(?:[\[【(（]\s*)?(?:NO|VOL)[\s._]*\d{1,4}(?!\d)/iu;

const MAX_CREATOR_STRIP_VARIANTS = 64;

export function isGenericNonCreatorToken(candidate: string): boolean {
  const trimmed = candidate.normalize('NFKC').trim();
  if (!trimmed || !/[\p{L}]/u.test(trimmed)) return true;
  return GENERIC_NON_CREATOR_TOKEN_RE.test(trimmed);
}

interface CreatorStripVariant {
  norm: string;
  lower: string;
}

interface CreatorStripVariants {
  fullVariants: CreatorStripVariant[];
  fullVariantLowerSet: Set<string>;
  subSegments: CreatorStripVariant[];
}

type ScriptKind = 'latin' | 'hangul' | 'han' | 'kana';

function classifyScriptChar(ch: string): ScriptKind | null {
  const code = ch.charCodeAt(0);
  if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) return 'latin';
  if (code >= 0xac00 && code <= 0xd7af) return 'hangul';
  if ((code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) return 'han';
  if (code >= 0x3040 && code <= 0x30ff) return 'kana';
  return null;
}

function extractDistinctScriptSegments(text: string): Array<{ script: ScriptKind; text: string }> {
  const rawSegments: Array<{ script: ScriptKind; text: string }> = [];
  let curScript: ScriptKind | null = null;
  let curBuf = '';

  const flush = () => {
    if (curScript && curBuf.trim().length > 0) {
      rawSegments.push({ script: curScript, text: curBuf.trim() });
    }
    curScript = null;
    curBuf = '';
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const kind = classifyScriptChar(ch);
    if (kind !== null) {
      if (curScript === kind) {
        curBuf += ch;
      } else {
        flush();
        curScript = kind;
        curBuf = ch;
      }
    } else if (ch === ' ' && curScript !== null) {
      // Keep single spaces inside same-script multi-word runs (e.g. "Sample Name 한글이름", "SampleLatin 김 유리")
      let j = i + 1;
      while (j < text.length && text[j] === ' ') j += 1;
      if (j < text.length && classifyScriptChar(text[j]!) === curScript) {
        curBuf += ' ';
        i = j - 1;
      } else {
        flush();
      }
    } else {
      flush();
    }
  }
  flush();
  return rawSegments;
}

function buildCreatorStripVariants(creatorNames: readonly string[]): CreatorStripVariants {
  const fullMap = new Map<string, CreatorStripVariant>();
  const subMap = new Map<string, CreatorStripVariant>();

  const addFull = (raw: string) => {
    if (fullMap.size >= MAX_CREATOR_STRIP_VARIANTS) return;
    const norm = raw.normalize('NFKC').replace(/\s+/g, ' ').trim();
    if (!norm) return;
    const lower = norm.toLocaleLowerCase('en-US');
    if (!fullMap.has(lower)) {
      fullMap.set(lower, { norm, lower });
    }
  };

  const addSub = (raw: string) => {
    if (subMap.size >= MAX_CREATOR_STRIP_VARIANTS) return;
    const norm = raw.normalize('NFKC').replace(/\s+/g, ' ').trim();
    if (!norm) return;
    const lower = norm.toLocaleLowerCase('en-US');
    if (!subMap.has(lower)) {
      subMap.set(lower, { norm, lower });
    }
  };

  for (const rawName of creatorNames) {
    const norm = rawName.normalize('NFKC').replace(/\s+/g, ' ').trim();
    if (!norm) continue;
    addFull(norm);

    const withCrossScriptSpace = norm
      .replace(/([A-Za-z0-9])([\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF])/gu, '$1 $2')
      .replace(/([\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF])([A-Za-z0-9])/gu, '$1 $2')
      .replace(/([\u3400-\u9FFF\uF900-\uFAFF])([\uAC00-\uD7AF])/gu, '$1 $2')
      .replace(/([\uAC00-\uD7AF])([\u3400-\u9FFF\uF900-\uFAFF])/gu, '$1 $2')
      .replace(/\s+/g, ' ')
      .trim();
    const withoutCrossScriptSpace = norm
      .replace(/([A-Za-z0-9])\s+([\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF])/gu, '$1$2')
      .replace(/([\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF])\s+([A-Za-z0-9])/gu, '$1$2')
      .replace(/([\u3400-\u9FFF\uF900-\uFAFF])\s+([\uAC00-\uD7AF])/gu, '$1$2')
      .replace(/([\uAC00-\uD7AF])\s+([\u3400-\u9FFF\uF900-\uFAFF])/gu, '$1$2')
      .trim();

    addFull(withCrossScriptSpace);
    addFull(withoutCrossScriptSpace);

    const segments = extractDistinctScriptSegments(withCrossScriptSpace);
    const distinctScripts = new Set(segments.map((seg) => seg.script));
    if (distinctScripts.size >= 2) {
      for (const seg of segments) {
        if (isGenericNonCreatorToken(seg.text)) continue;
        if (seg.script === 'latin') {
          const letterCount = seg.text.replace(/\s+/g, '').length;
          if (/^[A-Za-z]+(?:\s+[A-Za-z]+)*$/.test(seg.text) && letterCount >= 3) {
            addSub(seg.text);
          }
        } else if (seg.text.replace(/\s+/g, '').length >= 2) {
          addSub(seg.text);
        }
      }
    }
  }

  for (const key of fullMap.keys()) {
    subMap.delete(key);
  }

  const fullVariants = [...fullMap.values()].sort((a, b) => b.norm.length - a.norm.length);
  const subSegments = [...subMap.values()].sort((a, b) => b.norm.length - a.norm.length);
  return {
    fullVariants,
    fullVariantLowerSet: new Set(fullMap.keys()),
    subSegments
  };
}

function canStripTier2Remainder(rest: string, hasMedia: boolean): boolean {
  if (!rest) return false;
  if (hasMedia) return true;

  const explicitStart = GLUED_EXPLICIT_NO_VOL_START_RE.exec(rest);
  if (explicitStart && hasValidExplicitNumberBoundary(rest.slice(explicitStart[0].length))) {
    return true;
  }

  const bareStart = /^(\d{2,4})(?=[\s._\-–—、：:\[【])/u.exec(rest);
  if (bareStart) {
    const digits = bareStart[1]!;
    const afterDigits = rest.slice(digits.length);
    if (
      !/^(?:19|20)\d{2}$/.test(digits) &&
      !UNIT_OR_CALENDAR_SUFFIX_RE.test(afterDigits) &&
      !/^\s*[-–—~～至]\s*\d/u.test(afterDigits) &&
      afterDigits.replace(/^[\s._\-–—、：:]+/u, '').trim().length > 0
    ) {
      return true;
    }
  }

  return false;
}

function stripLeadingCreatorForCostuan(
  text: string,
  variants: CreatorStripVariants,
  hasMedia: boolean
): string {
  if (variants.fullVariants.length === 0 && variants.subSegments.length === 0) {
    return text;
  }
  let cursor = text.normalize('NFKC').trim();
  const usedLower = new Set<string>();
  let usedTier2 = false;

  for (let pass = 0; pass < 2; pass += 1) {
    const cursorLower = cursor.toLocaleLowerCase('en-US');
    let matchedInPass = false;

    for (const variant of variants.fullVariants) {
      if (usedLower.has(variant.lower)) continue;
      if (!cursorLower.startsWith(variant.lower)) continue;
      const rawRest = cursor.slice(variant.norm.length);

      if (/^[\s\-–—_:|：]+/u.test(rawRest)) {
        const next = rawRest.replace(/^[\s\-–—_:|：]+/u, '').trim();
        if (next.length > 0) {
          cursor = next;
          usedLower.add(variant.lower);
          matchedInPass = true;
          break;
        }
      } else {
        // P3-2: known full creator glued directly before explicit NO/VOL (e.g. "测试博主NO.051 - 2B女仆")
        const gluedMatch = GLUED_EXPLICIT_NO_VOL_START_RE.exec(rawRest);
        if (gluedMatch && hasValidExplicitNumberBoundary(rawRest.slice(gluedMatch[0].length))) {
          const next = rawRest.trim();
          if (next.length > 0) {
            cursor = next;
            usedLower.add(variant.lower);
            matchedInPass = true;
            break;
          }
        }
      }
    }

    if (matchedInPass) continue;

    if (!usedTier2) {
      for (const sub of variants.subSegments) {
        if (usedLower.has(sub.lower)) continue;
        if (!cursorLower.startsWith(sub.lower)) continue;
        const rawRest = cursor.slice(sub.norm.length);
        if (!/^[\s\-–—_:|：]+/u.test(rawRest)) continue;
        const next = rawRest.replace(/^[\s\-–—_:|：]+/u, '').trim();
        if (canStripTier2Remainder(next, hasMedia)) {
          cursor = next;
          usedLower.add(sub.lower);
          usedTier2 = true;
          break;
        }
      }
    }

    break;
  }

  return cursor;
}

function stripTier1LeadingCreator(text: string, variants: CreatorStripVariants): string {
  if (variants.fullVariants.length === 0) return text;
  const nfkcText = text.normalize('NFKC');
  const lowerText = nfkcText.toLocaleLowerCase('en-US');
  for (const variant of variants.fullVariants) {
    if (!lowerText.startsWith(variant.lower)) continue;
    const rest = nfkcText.slice(variant.norm.length);
    if (/^[\s\-–—_:|：]+/u.test(rest)) {
      const stripped = rest.replace(/^[\s\-–—_:|：]+/u, '').trim();
      if (stripped.length > 0) return stripped;
    }
  }
  return text;
}

function isExactCreatorName(candidate: string, variants: CreatorStripVariants): boolean {
  const normCandidate = candidate.normalize('NFKC').replace(/\s+/g, ' ').trim().toLocaleLowerCase('en-US');
  if (!normCandidate) return false;
  return variants.fullVariantLowerSet.has(normCandidate);
}

function buildCleanEntryTitle(options: {
  beforeRaw?: string;
  tailRaw: string;
  sourceOrder: number | null;
  qualifier: string | null;
  creatorVariants: CreatorStripVariants;
  fallbackLabel: string;
}): string {
  // Unwrap matching bracket pairs that directly wrapped the extracted NO/VOL token
  // (e.g. "【NO.005】原神 甘雨", "[NO.005] 原神 甘雨", "原神 甘雨 (NO.005)")
  let rawBefore = options.beforeRaw ?? '';
  let rawTail = options.tailRaw;
  for (const [openB, closeB] of WRAPPER_BRACKET_PAIRS) {
    const trimmedB = rawBefore.trimEnd();
    const trimmedT = rawTail.trimStart();
    if (trimmedB.endsWith(openB) && trimmedT.startsWith(closeB)) {
      rawBefore = trimmedB.slice(0, -openB.length);
      rawTail = trimmedT.slice(closeB.length);
      break;
    }
  }

  const beforeCleanRaw = rawBefore.replace(/[\s\-_–—:：.、/|]+$/u, '').trim();
  const beforeClean =
    !beforeCleanRaw || isExactCreatorName(beforeCleanRaw, options.creatorVariants)
      ? ''
      : stripTier1LeadingCreator(beforeCleanRaw, options.creatorVariants) || beforeCleanRaw;

  const strippedTail = rawTail.replace(/^[\s\-_–—:：.、/|]+/u, '').trim();
  let body = strippedTail;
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
  const afterClean = body ? stripTier1LeadingCreator(body, options.creatorVariants) || body : '';

  const combinedParts: string[] = [];
  if (beforeClean) combinedParts.push(beforeClean);
  if (options.qualifier) {
    if (!afterClean || !afterClean.startsWith(options.qualifier)) {
      combinedParts.push(options.qualifier);
    }
  }
  if (afterClean) combinedParts.push(afterClean);

  const combined = combinedParts.join(' ').replace(/\s+/g, ' ').trim();
  return combined || options.fallbackLabel;
}

/**
 * Parses a WordPress B2 theme Costuan collection HTML body into collision-safe entries.
 *
 * Key guarantees:
 * 1. Strips HTML comments, `<script>`, and `<style>` BEFORE directory heading scoping & tag stripping.
 * 2. Scopes strictly to `<h2>资源目录</h2>` (and equivalent headings) before `#download-box` / next section.
 * 3. Strips balanced strikethrough `<del>`, `<s>`, `<strike>` without touching `<span>`/`<strong>`/`<section>`.
 * 4. Strips bracketed and plain inline update-date prefixes (plus leading update action verbs before
 *    numbered works) while preserving work entries, tracking the latest date in `lastUpdateNote`, and
 *    keeping `entryKey`/`contentHash` stable across rotating update tags.
 * 5. Strips known `creatorNames` before range/numbering evaluation; rejects bare ranges (with or without
 *    media), bare years, mid-title franchise numbers, and prose announcements; preserves `NO.xxx - <numeric title>`
 *    works and rear-numbered works (`<title> NO.xxx`).
 */
export function parseCostuanCollectionHtml(
  html: string,
  options: { creatorNames?: readonly string[] } = {}
): ParsedCostuanCollection {
  const creatorNames = options.creatorNames ?? [];
  const creatorVariants = buildCreatorStripVariants(creatorNames);
  const sanitizedHtml = stripHtmlCommentsAndScripts(html);
  const { scopedHtml, preScopeHtml } = extractCostuanDirectoryScope(sanitizedHtml);

  let latestUpdateNote: TrackedUpdateNote | null = null;
  const scanFallbackUpdateNotes = (
    current: TrackedUpdateNote | null,
    scanLines: readonly string[]
  ): TrackedUpdateNote | null => {
    let next = current;
    for (const line of scanLines) {
      const re = new RegExp(ANYWHERE_UPDATE_DATE_SOURCE, 'gu');
      let m: RegExpExecArray | null;
      while ((m = re.exec(line)) !== null) {
        const sortKey = parseValidDateSortKey(m[1]!, m[2]!, m[3]!);
        if (sortKey !== null) {
          next = recordLaterUpdateNote(next, sortKey, m[0]);
        }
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

    // 1. Strip inline leading update-date prefix (bracketed or plain; NEVER drop the line if a work follows!)
    let effectiveLine = rawLine;
    const datePrefixMatch =
      LEADING_BRACKETED_UPDATE_DATE_PREFIX_RE.exec(rawLine) ??
      LEADING_PLAIN_UPDATE_DATE_PREFIX_RE.exec(rawLine);
    if (datePrefixMatch) {
      const sortKey = parseValidDateSortKey(datePrefixMatch[1]!, datePrefixMatch[2]!, datePrefixMatch[3]!);
      const remainder = rawLine.slice(datePrefixMatch[0].length).trim();
      const remainderHasMedia = remainder.length > 0 && Boolean(extractMediaTailBracket(remainder).media);
      const isPureAnnouncement =
        remainder.length === 0 || (!remainderHasMedia && PURE_UPDATE_REMAINDER_RE.test(remainder));

      if (sortKey !== null) {
        const noteText = isPureAnnouncement
          ? rawLine.slice(0, 80).trim()
          : datePrefixMatch[0].replace(/[\s:：\-–—]+$/u, '').trim();
        latestUpdateNote = recordLaterUpdateNote(latestUpdateNote, sortKey, noteText);
      }
      if (isPureAnnouncement) {
        continue;
      }

      // If remainder starts with an update verb directly before a numbered work (e.g. "补档 NO.042 紫阳花",
      // "新增 NO.050 原神 甘雨", "更新至NO.050 甘雨"), peel the verb so entryKey & contentHash stay stable.
      const verbMatch = LEADING_UPDATE_ACTION_VERB_RE.exec(remainder);
      if (verbMatch) {
        const afterVerb = remainder.slice(verbMatch[0].length).trim();
        if (
          afterVerb.length > 0 &&
          (EXPLICIT_NO_VOL_TOKEN_RE.test(afterVerb) || /^\d{2,4}[\s._\-–—]/.test(afterVerb) || remainderHasMedia)
        ) {
          effectiveLine = afterVerb;
        } else {
          effectiveLine = remainder;
        }
      } else {
        effectiveLine = remainder;
      }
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

    // Strip known creatorNames (including cross-script spacing variants, bounded bilingual sub-segments,
    // and known creators glued before NO/VOL) BEFORE range & numbering evaluation so digit-led, symbol-led,
    // or bilingual creator names cannot distort numbering or range disambiguation.
    const normalizedWithoutTail = withoutTail.normalize('NFKC').replace(/\u00a0/gu, ' ').trim();
    const strippedCreatorText = stripLeadingCreatorForCostuan(normalizedWithoutTail, creatorVariants, Boolean(media)).trim();
    const workText = strippedCreatorText || normalizedWithoutTail;

    // 4a. Recognize real `NO.xxx - <digit-led title>` works (e.g. "NO.001 - 2B女仆 [30P]", "NO.001 - 2025圣诞 [30P]",
    //     "NO.001 - 18岁生日 [40P]", "NO.001 - 02 国家队 [40P]") BEFORE invoking range rejection.
    const dashNumericTitle = parseExplicitNumberDashNumericTitle(workText, Boolean(media));
    if (dashNumericTitle) {
      const contentHash = shortHash8(normalizedEffective);
      const cleanTitle = buildCleanEntryTitle({
        beforeRaw: dashNumericTitle.beforeRaw,
        tailRaw: dashNumericTitle.tailRaw,
        sourceOrder: dashNumericTitle.order,
        qualifier: null,
        creatorVariants,
        fallbackLabel: dashNumericTitle.canonicalLabel
      });
      seenNormalizedEffective.add(normalizedEffective);
      intermediates.push({
        sourceOrder: dashNumericTitle.order,
        sourceOrderLabel: dashNumericTitle.canonicalLabel,
        prefixKind: dashNumericTitle.scheme,
        embeddedVol:
          dashNumericTitle.scheme === 'VOL'
            ? dashNumericTitle.canonicalLabel
            : extractEmbeddedVol(cleanTitle),
        rawTitle: rawLine,
        cleanTitle,
        media,
        normalizedEffective,
        contentHash
      });
      continue;
    }

    // 4b. Safe explicit NO/VOL range guard via costuan-numbering-range.ts (explicit try/catch — NEVER crash or downgrade)
    let parsedRange: CostuanNumberRange | null = null;
    let rangeMalformed = false;
    try {
      parsedRange = parseCostuanNumberRange(workText);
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
    if (!media && EXTRA_RANGE_SUMMARY_RE.test(workText)) {
      rangeLinesSkipped += 1;
      continue;
    }

    // 4c. Bare numeric range guard (runs with OR without media, anywhere in workText; skips calendar year ranges & dates)
    const bareRangeStatus = inspectBareNumericRange(workText, Boolean(media));
    if (bareRangeStatus === 'valid_range') {
      rangeLinesSkipped += 1;
      continue;
    }
    if (bareRangeStatus === 'malformed_range') {
      unparsedLines.push(rawLine);
      continue;
    }

    // 5. Reuse parseCostuanNumbering safely inside try/catch on creator-stripped `workText`
    let numbering: ParsedCostuanNumbering | null = null;
    let numberingFailed = false;
    try {
      numbering = parseCostuanNumbering(workText);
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

    // 5a. A clean leading 2-4 digit collection order (e.g. "042 [ARTGRAVIA] Vol.150-151" or
    //     "001 PUBLISHER_VOL144" after creator strip) wins over an embedded publisher VOL.<n>.
    const leadingOrderBeforeVol = /^(\d{2,4})(?=\s|[\[【]|[-._、：:](?!\d))/u.exec(workText);
    if (
      leadingOrderBeforeVol &&
      numbering &&
      numbering.style === 'explicit' &&
      numbering.scheme === 'VOL' &&
      numbering.start > 0
    ) {
      const leadDigits = leadingOrderBeforeVol[1]!;
      const leadAfter = workText.slice(leadDigits.length);
      if (
        !/^(?:19|20)\d{2}$/.test(leadDigits) &&
        !UNIT_OR_CALENDAR_SUFFIX_RE.test(leadAfter) &&
        !/^\s*[-–—~～至]\s*\d/u.test(leadAfter)
      ) {
        const sourceOrder = Number(leadDigits);
        const cleanTitle = buildCleanEntryTitle({
          tailRaw: leadAfter,
          sourceOrder,
          qualifier: null,
          creatorVariants,
          fallbackLabel: leadDigits
        });
        seenNormalizedEffective.add(normalizedEffective);
        intermediates.push({
          sourceOrder,
          sourceOrderLabel: leadDigits,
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

    if (
      numbering &&
      !isSuspiciousExplicitNumbering(workText, numbering, Boolean(media)) &&
      !isSuspiciousImplicitOrLeadingNumber(workText, numbering, Boolean(media))
    ) {
      const beforeRaw = workText.slice(0, numbering.start);
      const tailRaw = workText.slice(numbering.end);
      const contentHash = shortHash8(normalizedEffective);

      if (numbering.scheme === 'NO' && numbering.order !== null) {
        const prefixKind: ParsedUpstreamEntry['prefixKind'] =
          numbering.style === 'explicit' ? 'NO' : 'BARE_NUM';
        const sourceOrderLabel =
          prefixKind === 'NO' ? numbering.canonicalLabel : numbering.rawLabel;
        const cleanTitle = buildCleanEntryTitle({
          beforeRaw,
          tailRaw,
          sourceOrder: numbering.order,
          qualifier: numbering.qualifier,
          creatorVariants,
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
        const cleanTitle = buildCleanEntryTitle({
          beforeRaw,
          tailRaw,
          sourceOrder: numbering.order,
          qualifier: numbering.qualifier,
          creatorVariants,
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
        const beforeClean = beforeRaw.replace(/[\s\-_–—:：.、/|]+$/u, '').trim();
        const afterSpecial = tailRaw.replace(/^[\s\-_–—:：.、/|]+/u, '').trim();
        const afterCreator = stripTier1LeadingCreator(afterSpecial, creatorVariants) || afterSpecial;
        const cleanTitle = [beforeClean, numbering.canonicalLabel, afterCreator].filter(Boolean).join(' ').trim();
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

    // 6. Conservative leading bare 2-4 digit number fallback with space/dot/colon/dash separators
    //    (e.g. "01 校园写真 [25P]", "01-校园写真 [25P]", "001-校园写真 [25P]", "01 - 校园写真 [25P]")
    const bareNumberMatch = /^(\d{2,4})([\s._、：:]+(?:\s*[-–—]\s*)?|\s*[-–—]\s*)(.+)$/u.exec(workText);
    if (bareNumberMatch) {
      const orderStr = bareNumberMatch[1]!;
      const sepStr = bareNumberMatch[2]!;
      const rawAfterSep = bareNumberMatch[3]!.trim();
      const restRaw = rawAfterSep.replace(/^[\s\-–—]+/u, '').trim();
      const sourceOrder = Number(orderStr);
      const sepHasDash = /[-–—]/.test(sepStr);
      const dashDigitLooksLikeRange =
        sepHasDash &&
        /^\d+/.test(restRaw) &&
        !(
          /^\d+[A-Za-z]/u.test(restRaw) ||
          /^\d+(?:岁|年|月|日|%|℃|小时|分钟)/u.test(restRaw) ||
          (/^(?:19|20)\d{2}(?:\s*[\p{Script=Han}]|\s|$)/u.test(restRaw) &&
            !RANGE_SUMMARY_KEYWORD_ANYWHERE_RE.test(restRaw))
        );
      const isValidBareOrder =
        !/^(?:19|20)\d{2}$/.test(orderStr) &&
        !/^[-–—~～至]\s*\d/u.test(rawAfterSep) &&
        !dashDigitLooksLikeRange &&
        !UNIT_OR_CALENDAR_SUFFIX_RE.test(restRaw) &&
        (media || (restRaw.length >= 2 && !INSTRUCTION_START_RE.test(restRaw)));

      if (isValidBareOrder && restRaw.length > 0) {
        const cleanTitle = stripTier1LeadingCreator(restRaw, creatorVariants) || restRaw;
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
    if (media && workText.length >= 1) {
      seenNormalizedEffective.add(normalizedEffective);
      intermediates.push({
        sourceOrder: null,
        sourceOrderLabel: null,
        prefixKind: 'UNNUMBERED',
        embeddedVol: extractEmbeddedVol(workText),
        rawTitle: rawLine,
        cleanTitle: workText,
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

/**
 * Leading bracketed category/region/count tags common on Costuan collection titles
 * (e.g. `[Cosplay]`, `【写真】`, `[韩国]`, `[日本]`, `[欧美]`, `[新人]`, `【189套】`).
 */
const LEADING_BRACKET_TAG_ONCE_RE =
  /^\s*[\[【]\s*(?:cosplay|cos|写真|美图|套图|图包|福利|合集|国模|日模|韩模|二次元|网红|微密|私房|持续更新|高清|全集|韩国|日本|泰国|欧美|国外|国内|新人|\d+\s*[套期部集])[^\]】]{0,20}[\]】]\s*/iu;

const TRAILING_BRACKET_TAG_ONCE_RE =
  /\s*[\[【]\s*(?:\d+\s*[套期部集][^\]】]{0,16}|cosplay|cos|持续更新|合集|微博图[^\]】]{0,16})\s*[\]】]\s*$/iu;

const TRAILING_COUNT_SUFFIX_RE = /\s*(?:共\s*)?\d{1,6}\s*(?:套|期|部|集)\s*$/u;

/**
 * Strictly atomic, anchored-at-end single modifier token regex peeled iteratively in O(N) linear time
 * (eliminates all nested/overlapping `*` quantifiers and ReDoS backtracking).
 * Enforces `(?<![A-Za-z])` before `COSPLAY`/`COS` so English names ending in `cos` (e.g. `Marcos`,
 * `Nicos`, `Tacos`, `Micos`) are NEVER truncated.
 */
const TRAILING_COLLECTION_MODIFIER_ONCE_RE =
  /\s*(?:(?<![A-Za-z])COSPLAY|(?<![A-Za-z])COS|美女|韩国|国外|日本|泰国|欧美|性感|网红|微博|次元|少女|二次元|国模|嫩模|福利|私房|微密|写真|图集|图片包|图片|图包|套图|作品|视频|合集)\s*$/iu;

const DECLARED_COUNT_RE = /(?:共\s*)?(\d{1,6})\s*(?:套|期|部|集)/u;

/**
 * Unbracketed compound leading region/category modifiers on Costuan collection titles
 * (e.g. `韩国美女SampleLatin한글이름合集`, `日本模特 SampleName 图集合集`, `韩模 SampleKr 合集`).
 * Strictly anchored at `^` with finite alternatives and zero nested quantifiers (O(N) linear time).
 * Never strips standalone non-region words like `美女xxx` or `少女xxx`.
 */
const LEADING_UNBRACKETED_MODIFIER_ONCE_RE =
  /^(?:(?:韩国|日本|泰国|欧美|国外|国内|中国|台湾|香港)(?:(?:美女|女神|模特|嫩模|网红|福利姬|COSER|少女)[\s\-–—:：|｜/／]*|[\s\-–—:：|｜/／]+|(?=[A-Za-z\uAC00-\uD7AF]))|(?:(?:韩模|日模|国模)(?:美女|女神|网红)?|嫩模|福利姬|二次元美女)[\s\-–—:：|｜/／]*)/iu;

function isValidStrippedCreatorName(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  const withoutParens = trimmed.replace(/[（(][^）)]*[）)]/gu, '').trim();
  if (!/[\p{L}]/u.test(withoutParens)) return false;
  if (isGenericNonCreatorToken(withoutParens)) return false;
  return true;
}

function stripLeadingUnbracketedModifiersLinear(text: string): string {
  let cursor = text.trim();
  let guard = 0;
  while (cursor.length > 0 && guard < 8) {
    guard += 1;
    const match = LEADING_UNBRACKETED_MODIFIER_ONCE_RE.exec(cursor);
    if (!match || match[0].length === 0) break;
    const next = cursor.slice(match[0].length).trim();
    if (!isValidStrippedCreatorName(next) || next.length >= cursor.length) {
      break;
    }
    cursor = next;
  }
  return cursor;
}

function stripLeadingBracketTagsLinear(text: string): string {
  let cursor = text;
  let guard = 0;
  while (guard < 12) {
    guard += 1;
    const next = cursor.replace(LEADING_BRACKET_TAG_ONCE_RE, '').trim();
    if (!next || next === cursor) break;
    cursor = next;
  }
  return cursor;
}

function stripTrailingBracketTagsLinear(text: string): string {
  let cursor = text.trim();
  while (cursor.length > 0) {
    const next = cursor.replace(TRAILING_BRACKET_TAG_ONCE_RE, '').trim();
    if (!next || next.length >= cursor.length) break;
    cursor = next;
  }
  return cursor;
}

function stripTrailingCollectionModifiersLinear(text: string): string {
  let cursor = text.trim();
  while (cursor.length > 0) {
    let next = cursor
      .replace(TRAILING_BRACKET_TAG_ONCE_RE, '')
      .replace(TRAILING_COUNT_SUFFIX_RE, '')
      .replace(/[\s\-–—|｜:：]+$/u, '')
      .trim();
    const afterMod = next.replace(TRAILING_COLLECTION_MODIFIER_ONCE_RE, '').replace(/[\s\-–—|｜:：]+$/u, '').trim();
    if (afterMod.length > 0) {
      next = afterMod;
    }
    if (!next || next.length >= cursor.length) break;
    cursor = next;
  }
  return cursor;
}

/**
 * Extracts canonical primary creator name, optional parenthesized / slash-separated aliases,
 * and declared work count from Costuan collection titles across `meituheji`, `qzhj`, and `xrhj`.
 * Guaranteed O(N) linear time (zero backtracking / ReDoS safe).
 */
export function parseCostuanCollectionTitle(rawTitle: string): ParsedCollectionTitleIdentity {
  const decoded = decodeHtmlEntities(rawTitle).normalize('NFKC').replace(/\s+/g, ' ').trim();
  const countMatch = DECLARED_COUNT_RE.exec(decoded);
  const declaredWorkCount = countMatch ? Number(countMatch[1]) : null;

  const withoutLeadingTags = stripLeadingBracketTagsLinear(decoded) || decoded;
  const withoutOuterTags = stripTrailingBracketTagsLinear(withoutLeadingTags) || withoutLeadingTags;

  // Prefer deterministic linear stripping anchored on "合集" (when present) before falling back to
  // legacy parser, ensuring site modifiers ("微博", "韩国美女", "美女") never leak into primaryName
  // and English names ending in "cos" ("Marcos", "Nicos") are never truncated.
  const hejiIdx = withoutOuterTags.indexOf('合集');
  const beforeHeji = hejiIdx > 0 ? withoutOuterTags.slice(0, hejiIdx) : withoutOuterTags;
  const strippedLeadRaw = stripTrailingCollectionModifiersLinear(beforeHeji);
  const strippedLead = strippedLeadRaw ? stripLeadingUnbracketedModifiersLinear(strippedLeadRaw) : '';
  const legacyRaw = !strippedLead ? parseCostuanCollectionCreator(withoutOuterTags) : null;
  const cleanedLegacyRaw = legacyRaw ? stripTrailingCollectionModifiersLinear(legacyRaw) : null;
  const cleanedLegacy = cleanedLegacyRaw ? stripLeadingUnbracketedModifiersLinear(cleanedLegacyRaw) : null;

  const lead = (strippedLead || cleanedLegacy || withoutOuterTags).trim();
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
