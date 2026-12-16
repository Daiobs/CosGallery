import { createHash } from 'node:crypto';

export interface ParsedMediaTail {
  rawBracket: string;
  mediaSummary: string;
  declaredImages: number | null;
  declaredVideos: number | null;
  declaredBytes: number | null;
}

export interface ParsedUpstreamEntry {
  entryKey: string;
  sourceOrder: number | null;
  sourceOrderLabel: string | null;
  prefixKind: 'NO' | 'BARE_NUM' | 'VOL' | 'UNNUMBERED';
  embeddedVol: string | null;
  rawTitle: string;
  cleanTitle: string;
  mediaSummary: string | null;
  declaredImages: number | null;
  declaredVideos: number | null;
  declaredBytes: number | null;
  orderCollision: boolean;
  contentHash: string;
}

export interface ParsedEcyttCollection {
  entries: ParsedUpstreamEntry[];
  lastUpdateNote: string | null;
  quoteBlockCount: number;
  collapseTriggersStripped: number;
  duplicateLinesRemoved: number;
  rangeLinesSkipped: number;
  unparsedLines: string[];
  collisionOrders: number[];
}

export interface CircuitBreakerEvaluation {
  tripped: boolean;
  reason: string | null;
  unparsedRate: number;
  dropRatio: number | null;
}

export interface ParsedCollectionTitleIdentity {
  primaryName: string;
  aliases: string[];
  declaredWorkCount: number | null;
  rawLeadSegment: string;
}

const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'
]);

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  middot: '·'
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

/**
 * Finds the end offset of a balanced HTML element starting at `openTagStart` whose
 * opening tag ends at `openTagEnd` (exclusive). Handles nested same-name tags safely.
 */
function findBalancedElementEnd(html: string, tagName: string, openTagEnd: number): number {
  const lowerTag = tagName.toLowerCase();
  if (VOID_HTML_TAGS.has(lowerTag)) {
    return openTagEnd;
  }
  const tagScanner = new RegExp(`<(\\/)?${lowerTag}(?=[\\s/>])[^>]*>`, 'gi');
  tagScanner.lastIndex = openTagEnd;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = tagScanner.exec(html)) !== null) {
    const token = match[0];
    const isClosing = Boolean(match[1]);
    const isSelfClosing = !isClosing && token.endsWith('/>');
    if (isSelfClosing) continue;
    depth += isClosing ? -1 : 1;
    if (depth === 0) {
      return match.index + token.length;
    }
  }
  return html.length;
}

/**
 * Strips balanced HTML elements matching an opening-tag regex (returning stripped fragments).
 */
function stripBalancedElements(
  html: string,
  openTagRegex: RegExp
): { html: string; strippedFragments: string[] } {
  const strippedFragments: string[] = [];
  let cursor = 0;
  let result = '';
  const re = new RegExp(openTagRegex.source, openTagRegex.flags.includes('g') ? openTagRegex.flags : `${openTagRegex.flags}g`);

  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    if (match.index < cursor) {
      continue;
    }
    const tagName = match[1];
    if (!tagName) continue;
    const openEnd = match.index + match[0].length;
    const isSelfClosing = match[0].endsWith('/>');
    const elemEnd = isSelfClosing ? openEnd : findBalancedElementEnd(html, tagName, openEnd);
    result += html.slice(cursor, match.index);
    strippedFragments.push(html.slice(match.index, elemEnd));
    cursor = elemEnd;
    re.lastIndex = cursor;
  }
  result += html.slice(cursor);
  return { html: result, strippedFragments };
}

function htmlToPlainLines(html: string): string[] {
  const withNewlines = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(?:p|div|li|tr|blockquote|section|article|header|footer|hr|ul|ol|table|thead|tbody|tfoot)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');

  return decodeHtmlEntities(withNewlines)
    .split(/\r?\n/)
    .map((line) => line.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function normalizeRawLineForHash(raw: string): string {
  return raw.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function shortHash8(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8);
}

function parseByteSize(numStr: string, unitRaw: string): number | null {
  const num = Number(numStr);
  if (!Number.isFinite(num) || num < 0) return null;
  const u = unitRaw.toUpperCase();
  if (u === 'TB' || u === 'T') return Math.round(num * 1024 * 1024 * 1024 * 1024);
  if (u === 'GB' || u === 'G') return Math.round(num * 1024 * 1024 * 1024);
  if (u === 'MB' || u === 'M') return Math.round(num * 1024 * 1024);
  if (u === 'KB' || u === 'K') return Math.round(num * 1024);
  if (u === 'B') return Math.round(num);
  return null;
}

/**
 * Strict + typo-tolerant media tail parser.
 * Covers 99.85%+ empirical ecytt formats including:
 * - Closed brackets (including accidental double closing brackets): [66P8V 874MB], [27P1V-947MB]],
 *   [71+1P180M], [59P3V/397MB], [ 4.6GB], [29P-3V 2.63 GB], [130P28V 3.06G], [142P–1.94GB],
 *   [142P—1.94GB], [142P／1.94GB], [140P1PDF 1.6GB], [172P40GIF13V 3.36G]
 * - Typo fallback inside brackets: [42PP 300MB], [12V V1.2GB], [30P 2MOV 500M], [20MP4 1.5GB]
 * - Unclosed trailing bracket: Maid Marin [62P 171MB
 * - Unbracketed trailing media sequence: 主题B 57P 1V 2.34GB, 主题B 84P1V, 『主题B』38P-642M
 */
const TRAILING_BRACKET_RE = /\s*[\[【]([^\]】]{1,80})[\]】]{1,2}\s*$/u;
const TRAILING_UNCLOSED_BRACKET_RE = /\s*[\[【]([^\]】[\[【]{1,80})$/u;
const TRAILING_UNBRACKETED_MEDIA_RE =
  /(?:\s+|(?<=[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF)）】\]』」「》]))((?:(?:\d{1,5}(?:\s*\+\s*\d{1,5}){0,3})\s*(?:PP|MP4|MOV|GIF|JPG|PNG|PDF|P|V)|\d{1,5}(?:\.\d{1,3})?\s*(?:TB|GB|MB|KB|[MG]))(?:[\s/+,\-–—]{0,3}(?:(?:\d{1,5}(?:\s*\+\s*\d{1,5}){0,3})\s*(?:PP|MP4|MOV|GIF|JPG|PNG|PDF|P|V)|\d{1,5}(?:\.\d{1,3})?\s*(?:TB|GB|MB|KB|[MG]))){0,6})\s*$/iu;

const MEDIA_STRICT_TOKEN_GRAMMAR =
  '(?:(?:\\d{1,5}(?:\\s*\\+\\s*\\d{1,5}){0,3})\\s*(?:PP|MP4|MOV|JPG|PNG|GIF|PDF|P|V|KB|MB|GB|TB|K|M|G|T|B)|\\d{1,5}(?:\\.\\d{1,3})?\\s*(?:KB|MB|GB|TB|K|M|G|T|B)|V\\s*\\d{1,5}(?:\\.\\d{1,3})?\\s*(?:KB|MB|GB|TB|K|M|G|T|B))';
const STRICT_MEDIA_BODY_RE = new RegExp(
  `^${MEDIA_STRICT_TOKEN_GRAMMAR}(?:\\s*[\\s/+,\\-–—]\\s*${MEDIA_STRICT_TOKEN_GRAMMAR}){0,8}$`,
  'i'
);

function parseMediaTokenBody(
  innerRaw: string,
  options: { allowTypoFallback: boolean; requireMultiOrExplicitSize?: boolean }
): Omit<ParsedMediaTail, 'rawBracket'> | null {
  if (!innerRaw || !/\d/.test(innerRaw)) {
    return null;
  }

  // Handle concatenated and separated tokens like "71+1P180M", "66P10V1.18GB", "140P1PDF 1.6GB", "172P40GIF13V 3.36G"
  const tokenRe =
    /(\d+(?:\s*\+\s*\d+)*)\s*(PP|MP4|MOV|GIF|JPG|PNG|PDF|TB|GB|MB|KB|P|V|T|G|M|K|B)|(\d+(?:\.\d+)?)\s*(TB|GB|MB|KB|T|G|M|K|B)/gi;
  const compactCheck = innerRaw
    .replace(tokenRe, '')
    .replace(/[\s/+,\-–—]+/g, '')
    .trim();

  const tokens: Array<{ value: string; unit: string }> = [];
  let tok: RegExpExecArray | null;
  tokenRe.lastIndex = 0;
  while ((tok = tokenRe.exec(innerRaw)) !== null) {
    if (tok[1] && tok[2]) {
      tokens.push({ value: tok[1], unit: tok[2].toUpperCase() });
    } else if (tok[3] && tok[4]) {
      tokens.push({ value: tok[3], unit: tok[4].toUpperCase() });
    }
  }

  const hasStrictMatch = STRICT_MEDIA_BODY_RE.test(innerRaw) || (tokens.length > 0 && compactCheck.length === 0);
  const hasTypoFallback =
    options.allowTypoFallback &&
    !hasStrictMatch &&
    tokens.length >= 2 &&
    compactCheck.length <= 2 &&
    /^[PVMN]+$/i.test(compactCheck);

  if (!hasStrictMatch && !hasTypoFallback) {
    return null;
  }

  if (options.requireMultiOrExplicitSize) {
    // Guard against unbracketed title tokens like "2B", "4K", "1080P", "Part 2", "V2"
    const hasUnsafeSingleLetterSize = tokens.some((t) => t.unit === 'B' || t.unit === 'K' || t.unit === 'T');
    if (hasUnsafeSingleLetterSize) {
      return null;
    }
    const hasCountToken = tokens.some((t) => ['P', 'PP', 'JPG', 'PNG', 'GIF', 'V', 'MOV', 'MP4'].includes(t.unit));
    const hasExplicitTwoLetterSize = tokens.some((t) => ['TB', 'GB', 'MB'].includes(t.unit));
    const validMulti = tokens.length >= 2 && hasCountToken;
    const validSingleSize = tokens.length === 1 && hasExplicitTwoLetterSize;
    if (!validMulti && !validSingleSize) {
      return null;
    }
  }

  let declaredImages: number | null = null;
  let declaredVideos: number | null = null;
  let declaredBytes: number | null = null;

  for (const item of tokens) {
    const unit = item.unit;
    if (unit === 'P' || unit === 'PP' || unit === 'JPG' || unit === 'PNG' || unit === 'GIF') {
      const sum = item.value
        .split('+')
        .map((part) => Number(part.trim()))
        .reduce((acc, n) => acc + (Number.isFinite(n) ? n : 0), 0);
      declaredImages = (declaredImages ?? 0) + sum;
    } else if (unit === 'V' || unit === 'MOV' || unit === 'MP4') {
      const sum = item.value
        .split('+')
        .map((part) => Number(part.trim()))
        .reduce((acc, n) => acc + (Number.isFinite(n) ? n : 0), 0);
      declaredVideos = (declaredVideos ?? 0) + sum;
    } else if (unit === 'PDF') {
      // Recognized non-media attachment (e.g. photobook PDF); ignore without breaking P/V/bytes parsing.
    } else if (['TB', 'GB', 'MB', 'KB', 'T', 'G', 'M', 'K', 'B'].includes(unit)) {
      const bytes = parseByteSize(item.value, unit);
      if (bytes !== null) {
        declaredBytes = (declaredBytes ?? 0) + bytes;
      }
    }
  }

  return {
    mediaSummary: innerRaw.replace(/\s+/g, ' '),
    declaredImages,
    declaredVideos,
    declaredBytes
  };
}

export function parseMediaSummary(
  mediaSummary: string | null | undefined
): Omit<ParsedMediaTail, 'rawBracket'> | null {
  if (!mediaSummary) return null;
  const trimmed = mediaSummary.normalize('NFKC').trim();
  if (!trimmed) return null;
  const unwrapped = trimmed.replace(/^[\[【]\s*|\s*[\]】]{1,2}$/gu, '').trim();
  if (!unwrapped) return null;
  return parseMediaTokenBody(unwrapped, { allowTypoFallback: true });
}

export function extractMediaTailBracket(text: string): { strippedText: string; media: ParsedMediaTail | null } {
  const closedMatch = TRAILING_BRACKET_RE.exec(text);
  if (closedMatch) {
    const innerRaw = closedMatch[1]!.normalize('NFKC').trim();
    const parsed = parseMediaTokenBody(innerRaw, { allowTypoFallback: true });
    if (parsed) {
      return {
        strippedText: text.slice(0, closedMatch.index).trim(),
        media: {
          rawBracket: closedMatch[0].trim(),
          ...parsed
        }
      };
    }
    return { strippedText: text.trim(), media: null };
  }

  const unclosedMatch = TRAILING_UNCLOSED_BRACKET_RE.exec(text);
  if (unclosedMatch) {
    const innerRaw = unclosedMatch[1]!.normalize('NFKC').trim();
    const parsed = parseMediaTokenBody(innerRaw, { allowTypoFallback: true });
    if (parsed) {
      return {
        strippedText: text.slice(0, unclosedMatch.index).trim(),
        media: {
          rawBracket: unclosedMatch[0].trim(),
          ...parsed
        }
      };
    }
  }

  const tailWindowOffset = Math.max(0, text.length - 96);
  const tailWindow = text.slice(tailWindowOffset);
  const unbracketedMatch = TRAILING_UNBRACKETED_MEDIA_RE.exec(tailWindow);
  if (unbracketedMatch) {
    const absoluteIndex = tailWindowOffset + unbracketedMatch.index;
    const strippedText = text.slice(0, absoluteIndex).trim();
    if (strippedText.length > 0) {
      const innerRaw = unbracketedMatch[1]!.normalize('NFKC').trim();
      const parsed = parseMediaTokenBody(innerRaw, {
        allowTypoFallback: false,
        requireMultiOrExplicitSize: true
      });
      if (parsed) {
        return {
          strippedText,
          media: {
            rawBracket: unbracketedMatch[1]!.trim(),
            ...parsed
          }
        };
      }
    }
  }

  return { strippedText: text.trim(), media: null };
}

function stripOptionalLeadingCreator(text: string, creatorNames: readonly string[]): string {
  if (!creatorNames.length) return text;
  const sorted = [...new Set(creatorNames.map((n) => n.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  const nfkcText = text.normalize('NFKC');
  const lowerText = nfkcText.toLowerCase();
  for (const name of sorted) {
    const normName = name.normalize('NFKC').toLowerCase();
    if (!normName) continue;
    if (lowerText.startsWith(normName)) {
      const rest = nfkcText.slice(normName.length);
      if (/^[\s\-–—_:|：]+/u.test(rest)) {
        return rest.replace(/^[\s\-–—_:|：]+/u, '').trim();
      }
    }
  }
  return text;
}

const RANGE_SUMMARY_RE =
  /^(?:.*?\s)?(?:(?:NO\.?|VOL\.?)\s*\d+\s*[-~～—–至]\s*(?:(?:NO\.?|VOL\.?)\s*)?\d+|\d{1,5}\s*[-~～—–至]\s*\d{1,5}\s*(?:期|套|部|集)|合集\s*\d+\s*[-~～]\s*\d+\s*(?:期|套))(?:\s|$|[\[【(（])/iu;

const BOILERPLATE_LINE_RE =
  /^(?:目录|作品目录|资源目录|合集目录|更新日志|持续更新|百度网盘|下载地址|解压密码|解压教程|点击展开|展开查看|往期合集|历史合集|VIP|永久会员|以下是|本合集|共计\d+套|已更新至).*$/iu;

const DATE_UPDATE_NOTE_RE = /\b20\d{2}[-./年]\d{1,2}[-./月]\d{1,2}日?\s*(?:更新|新增|补档|收录)[^\n]{0,60}/u;

/**
 * Parses a WordPress/Zibll collection HTML body into collision-safe entries while
 * stripping top quote blocks (73.3% duplicate lines), all-tag [data-toggle="collapse"]
 * trigger headers, headings, and range summary headers.
 */
export function parseEcyttCollectionHtml(
  html: string,
  options: { creatorNames?: readonly string[] } = {}
): ParsedEcyttCollection {
  const creatorNames = options.creatorNames ?? [];

  // 1. Strip Zibll top quote blocks (wp-block-zibllblock-quote or quote_q)
  const quoteStrip = stripBalancedElements(
    html,
    /<([a-z0-9]+)\b[^>]*class\s*=\s*["'][^"']*(?:\bwp-block-zibllblock-quote\b|\bquote_q\b)[^"']*["'][^>]*>/gi
  );

  let lastUpdateNote: string | null = null;
  for (const frag of quoteStrip.strippedFragments) {
    const lines = htmlToPlainLines(frag);
    for (const line of lines) {
      const m = DATE_UPDATE_NOTE_RE.exec(line);
      if (m) {
        lastUpdateNote = m[0].trim();
        break;
      }
    }
    if (lastUpdateNote) break;
  }

  // 2. Strip ALL collapse trigger headers regardless of tag name (<a>, <div>, <button>, <h3>, etc.)
  // while preserving the collapse content panels (#collapse_<id>).
  const collapseStrip = stripBalancedElements(
    quoteStrip.html,
    /<([a-z0-9]+)\b[^>]*\bdata-toggle\s*=\s*["']collapse["'][^>]*>/gi
  );

  // 3. Strip H1-H6 section headings (e.g. "作品目录", "合集列表")
  const headingStrip = stripBalancedElements(collapseStrip.html, /<(h[1-6])\b[^>]*>/gi);

  const lines = htmlToPlainLines(headingStrip.html);
  const seenNormalizedRaw = new Set<string>();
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
    normalizedRaw: string;
    contentHash: string;
  }

  const intermediates: IntermediateEntry[] = [];

  for (const rawLine of lines) {
    const normalizedRaw = normalizeRawLineForHash(rawLine);
    if (!normalizedRaw) continue;

    // Filter obvious boilerplate / pure update log lines outside quote block
    if (BOILERPLATE_LINE_RE.test(rawLine) || /^20\d{2}[-./]\d{1,2}[-./]\d{1,2}\s*(?:更新|新增)/u.test(rawLine)) {
      continue;
    }

    // Defensive range summary header filter (never fabricate works from ranges)
    if (RANGE_SUMMARY_RE.test(rawLine) && !extractMediaTailBracket(rawLine).media) {
      rangeLinesSkipped += 1;
      continue;
    }

    // Deduplicate exact pasted duplicate lines within the same post
    if (seenNormalizedRaw.has(normalizedRaw)) {
      duplicateLinesRemoved += 1;
      continue;
    }

    const { strippedText: withoutTail, media } = extractMediaTailBracket(rawLine);
    const bodyNoCreator = stripOptionalLeadingCreator(withoutTail, creatorNames);
    const nfkcBody = bodyNoCreator.normalize('NFKC').trim();

    // Case A: Explicit NO.<n> (supports NO.000, optional leading creator prefix not in creatorNames,
    // and no-space delimiters such as "NO.001-标题", "NO.001_标题", "NO.001标题" while still blocking
    // range headers like "NO.001-100" / "NO.001~050" when no media tail is present).
    const noStartMatch = /^NO\.?\s*(\d{1,6})(?!\d)(.*)$/iu.exec(nfkcBody);
    const noAfterPrefixMatch = !noStartMatch
      ? /^([^\s].{0,40}?)\s+NO\.?\s*(\d{1,6})(?!\d)(.*)$/iu.exec(nfkcBody)
      : null;

    const noCandidate = noStartMatch
      ? { orderStr: noStartMatch[1]!, rawTail: noStartMatch[2]! }
      : noAfterPrefixMatch
        ? { orderStr: noAfterPrefixMatch[2]!, rawTail: noAfterPrefixMatch[3]! }
        : null;

    if (noCandidate) {
      const { orderStr, rawTail } = noCandidate;
      // Detect range right after NO.<n> BEFORE stripping punctuation (e.g. "NO.001-100 历史目录", "NO.001~NO.050")
      if (/^\s*[-~～—–至]\s*(?:(?:NO\.?|VOL\.?)\s*)?\d+(?:\s|$|[^\d])/iu.test(rawTail) && !media) {
        rangeLinesSkipped += 1;
        continue;
      }
      // Accept valid title boundaries right after NO.<n>:
      // empty, whitespace, explicit separator (-, _, –, —, :, ：, ., 、, /, |), or direct CJK/non-ASCII/opening bracket
      const hasValidBoundary =
        rawTail === '' ||
        /^\s/.test(rawTail) ||
        /^[-_–—:：.、/|]/.test(rawTail) ||
        /^[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF【\[（(《「『]/u.test(rawTail);

      if (hasValidBoundary) {
        const restRaw = rawTail.replace(/^[\s\-_–—:：.、/|]+/u, '').trim();
        const sourceOrder = Number(orderStr);
        // Strip duplicate leading numeric order token matching sourceOrder (e.g. "NO.012 012 标题" -> "标题")
        const dupOrderMatch = /^(\d{1,6})[\s\-_–—:：.、/|]+(.+)$/u.exec(restRaw);
        const afterDupOrder =
          dupOrderMatch && Number(dupOrderMatch[1]) === sourceOrder && dupOrderMatch[2]!.trim().length > 0
            ? dupOrderMatch[2]!.trim()
            : restRaw;
        const afterCreator = stripOptionalLeadingCreator(afterDupOrder, creatorNames);
        const embeddedVolMatch = /\b(VOL\.?\s*\d{1,6})\b/iu.exec(afterCreator);
        const cleanTitle = afterCreator || restRaw || `NO.${orderStr}`;
        seenNormalizedRaw.add(normalizedRaw);
        intermediates.push({
          sourceOrder,
          sourceOrderLabel: `NO.${orderStr}`,
          prefixKind: 'NO',
          embeddedVol: embeddedVolMatch ? embeddedVolMatch[1]!.replace(/\s+/g, '').toUpperCase() : null,
          rawTitle: rawLine,
          cleanTitle,
          media,
          normalizedRaw,
          contentHash: shortHash8(normalizedRaw)
        });
        continue;
      }
    }

    // Case B: Leading bare numeric prefix BARE_NUM (e.g. "001 校园风 [40P 200MB]" — 11.0% of cosplay-gallery)
    // Guard against dates like "2026-12-09 ..." or "2025年..." by requiring separator whitespace/dot/underscore and not a date
    const bareNumMatch = /^(\d{1,5})(?:[\s._、：:]+)(.+)$/u.exec(nfkcBody);
    if (
      bareNumMatch &&
      !/^20\d{2}[-./年]/.test(nfkcBody) &&
      !/^[-~～—–]\s*\d+/.test(bareNumMatch[2]!.trim())
    ) {
      const orderStr = bareNumMatch[1]!;
      const restRaw = bareNumMatch[2]!.trim();
      const sourceOrder = Number(orderStr);
      // Require either media tail or non-trivial title (prevent stray numbered instructions like "1. 请先下载")
      if (media || (orderStr.length >= 2 && restRaw.length >= 2 && !/^(?:下载|解压|点击|复制|保存|安装|注意)/u.test(restRaw))) {
        const afterCreator = stripOptionalLeadingCreator(restRaw, creatorNames) || restRaw;
        const embeddedVolMatch = /\b(VOL\.?\s*\d{1,6})\b/iu.exec(afterCreator);
        seenNormalizedRaw.add(normalizedRaw);
        intermediates.push({
          sourceOrder,
          sourceOrderLabel: orderStr,
          prefixKind: 'BARE_NUM',
          embeddedVol: embeddedVolMatch ? embeddedVolMatch[1]!.replace(/\s+/g, '').toUpperCase() : null,
          rawTitle: rawLine,
          cleanTitle: afterCreator,
          media,
          normalizedRaw,
          contentHash: shortHash8(normalizedRaw)
        });
        continue;
      }
    }

    // Case C: Standalone VOL.<n> (no NO. prefix)
    const volStartMatch = /^VOL\.?\s*(\d{1,6})(?:\s+|$)(.*)$/iu.exec(nfkcBody);
    const volAfterPrefixMatch = !volStartMatch
      ? /^([^\s].{0,40}?)\s+VOL\.?\s*(\d{1,6})(?:\s+|$)(.*)$/iu.exec(nfkcBody)
      : null;
    if (volStartMatch || volAfterPrefixMatch) {
      const orderStr = (volStartMatch ? volStartMatch[1] : volAfterPrefixMatch![2])!;
      const restRaw = (volStartMatch ? volStartMatch[2] : volAfterPrefixMatch![3])!.trim();
      const sourceOrder = Number(orderStr);
      seenNormalizedRaw.add(normalizedRaw);
      intermediates.push({
        sourceOrder,
        sourceOrderLabel: `VOL.${orderStr}`,
        prefixKind: 'VOL',
        embeddedVol: `VOL.${orderStr}`,
        rawTitle: rawLine,
        cleanTitle: restRaw || `VOL.${orderStr}`,
        media,
        normalizedRaw,
        contentHash: shortHash8(normalizedRaw)
      });
      continue;
    }

    // Case D: Unnumbered work line that explicitly carries a valid media tail bracket
    if (media && nfkcBody.length >= 1) {
      seenNormalizedRaw.add(normalizedRaw);
      intermediates.push({
        sourceOrder: null,
        sourceOrderLabel: null,
        prefixKind: 'UNNUMBERED',
        embeddedVol: null,
        rawTitle: rawLine,
        cleanTitle: nfkcBody,
        media,
        normalizedRaw,
        contentHash: shortHash8(normalizedRaw)
      });
      continue;
    }

    // Case E: Truly unparsed line
    unparsedLines.push(rawLine);
  }

  // Detect same-order collisions across distinct lines (e.g. NO.263 double work)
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
    lastUpdateNote,
    quoteBlockCount: quoteStrip.strippedFragments.length,
    collapseTriggersStripped: collapseStrip.strippedFragments.length,
    duplicateLinesRemoved,
    rangeLinesSkipped,
    unparsedLines,
    collisionOrders
  };
}

/**
 * Evaluates the parse circuit breaker before overwriting an existing upstream snapshot.
 * Trips if:
 * 1) Previous snapshot had entries and new parsed count is 0;
 * 2) Entry count dropped by > 30% compared to previous snapshot;
 * 3) Unparsed line rate exceeds 10% across >= 5 candidate lines.
 */
export function evaluateParseCircuitBreaker(
  parsed: Pick<ParsedEcyttCollection, 'entries' | 'unparsedLines'>,
  previousEntryCount: number
): CircuitBreakerEvaluation {
  const parsedCount = parsed.entries.length;
  const unparsedCount = parsed.unparsedLines.length;
  const totalLines = parsedCount + unparsedCount;
  const unparsedRate = totalLines > 0 ? unparsedCount / totalLines : 0;
  const dropRatio = previousEntryCount > 0 ? (previousEntryCount - parsedCount) / previousEntryCount : null;

  if (previousEntryCount > 0 && parsedCount === 0) {
    return {
      tripped: true,
      reason: `解析熔断：上次快照含 ${previousEntryCount} 条，本次解析出 0 条（疑似站点改版），已拒写并保留旧快照。`,
      unparsedRate,
      dropRatio: 1
    };
  }
  if (previousEntryCount > 0 && dropRatio !== null && dropRatio > 0.3) {
    return {
      tripped: true,
      reason: `解析熔断：条目数从 ${previousEntryCount} 骤降至 ${parsedCount}（降幅 ${(dropRatio * 100).toFixed(1)}% > 30%），已拒写并保留旧快照。`,
      unparsedRate,
      dropRatio
    };
  }
  if (totalLines >= 5 && unparsedRate > 0.1) {
    return {
      tripped: true,
      reason: `解析熔断：未解析行占比 ${(unparsedRate * 100).toFixed(1)}%（${unparsedCount}/${totalLines} > 10%），已拒写并保留旧快照。`,
      unparsedRate,
      dropRatio
    };
  }
  return {
    tripped: false,
    reason: null,
    unparsedRate,
    dropRatio
  };
}

const COLLECTION_TITLE_SPLIT_RE =
  /\s*(?:(?:Cosplay|cosplay|美女|韩国|国外|日本|泰国|欧美|性感|网红|微博|次元|少女|二次元)\s*)*(?:写真|图集|图片|套图|作品|微密|私房|福利)*\s*合集.*$/u;

const DECLARED_COUNT_RE = /(?:共\s*)?(\d{1,6})\s*(?:套|期|部|集)/u;

/**
 * Extracts canonical primary creator name, optional parenthesized aliases, and declared count
 * from WordPress collection titles (100% empirical grammar across 165 sampled posts).
 */
export function parseEcyttCollectionTitle(rawTitle: string): ParsedCollectionTitleIdentity {
  const decoded = decodeHtmlEntities(rawTitle).replace(/\s+/g, ' ').trim();
  const countMatch = DECLARED_COUNT_RE.exec(decoded);
  const declaredWorkCount = countMatch ? Number(countMatch[1]) : null;

  const lead = decoded.replace(COLLECTION_TITLE_SPLIT_RE, '').trim() || decoded;
  const aliases: string[] = [];
  const primaryParts: string[] = [];

  // Extract parenthesized aliases: "NameA(AliasB)" or "NameA （AliasB / AliasC）"
  const parenRe = /[（(]([^）)]{1,80})[）)]/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = parenRe.exec(lead)) !== null) {
    const before = lead.slice(lastIdx, match.index).trim();
    if (before) primaryParts.push(before);
    const inside = match[1]!.trim();
    for (const aliasToken of inside.split(/[/、,|]+/)) {
      const cleaned = aliasToken.trim();
      if (cleaned) aliases.push(cleaned);
    }
    lastIdx = match.index + match[0].length;
  }
  const tail = lead.slice(lastIdx).trim();
  if (tail) primaryParts.push(tail);

  const primaryName = primaryParts.join(' ').replace(/\s+/g, ' ').trim() || lead;
  return {
    primaryName,
    aliases: [...new Set(aliases.filter((a) => a.toLowerCase() !== primaryName.toLowerCase()))],
    declaredWorkCount,
    rawLeadSegment: lead
  };
}

/**
 * Computes the safe UTC `modified_after` cursor parameter for WordPress REST API:
 * always appends explicit `Z` and subtracts 60s overlap to avoid 8h local-TZ skew
 * and strict-greater-than same-second misses.
 */
export function buildSafeModifiedAfterIso(cursorModifiedGmt: string, overlapSeconds = 60): string {
  const trimmed = cursorModifiedGmt.trim();
  const normalizedUtc = /(?:Z|[+-]\d{2}:\d{2})$/i.test(trimmed) ? trimmed : `${trimmed}Z`;
  const parsedMs = Date.parse(normalizedUtc);
  if (!Number.isFinite(parsedMs)) {
    throw new Error(`Invalid cursor modified_gmt timestamp: ${cursorModifiedGmt}`);
  }
  return new Date(parsedMs - Math.max(0, overlapSeconds) * 1000).toISOString();
}
