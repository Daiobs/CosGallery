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

export interface ParsedUpstreamCollection {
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
 * Finds the end offset of a balanced HTML element whose opening tag ends at `openTagEnd` (exclusive).
 * Handles nested same-name tags safely.
 */
export function findBalancedElementEnd(html: string, tagName: string, openTagEnd: number): number {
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
export function stripBalancedElements(
  html: string,
  openTagRegex: RegExp
): { html: string; strippedFragments: string[] } {
  const strippedFragments: string[] = [];
  let cursor = 0;
  let result = '';
  const re = new RegExp(
    openTagRegex.source,
    openTagRegex.flags.includes('g') ? openTagRegex.flags : `${openTagRegex.flags}g`
  );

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

export function htmlToPlainLines(html: string): string[] {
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

export function normalizeRawLineForHash(raw: string): string {
  return raw.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function shortHash8(text: string): string {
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

const TRAILING_BRACKET_RE = /\s*[\[【]([^\]】]{1,80})[\]】]{1,2}\s*$/u;
const TRAILING_UNCLOSED_BRACKET_RE = /\s*[\[【]([^\]】[\[【]{1,80})$/u;
const TRAILING_UNBRACKETED_MEDIA_RE =
  /(?:\s+|(?<=[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF)）】\]』」「》]))((?:(?:\d{1,5}(?:\s*\+\s*\d{1,5}){0,3})\s*(?:PP|MP4|MOV|GIF|JPG|PNG|PDF|P|V)|\d{1,5}(?:\.\d{1,3})?\s*(?:TB|GB|MB|KB|[MG]))(?:[\s/+,\-–—]{0,3}(?:(?:\d{1,5}(?:\s*\+\s*\d{1,5}){0,3})\s*(?:PP|MP4|MOV|GIF|JPG|PNG|PDF|P|V)|\d{1,5}(?:\.\d{1,3})?\s*(?:TB|GB|MB|KB|[MG]))){0,6})\s*$/iu;

const MEDIA_STRICT_TOKEN_GRAMMAR =
  '(?:(?:\\d{1,5}(?:\\s*\\+\\s*\\d{1,5}){0,3})\\s*(?:PP|MP4|MOV|JPG|PNG|GIF|PDF|P|V|KB|MB|GB|TB|K|M|G|T|B)|\\d{1,5}(?:\\.\\d{1,3})?\\s*(?:KB|MB|GB|TB|K|M|G|T|B)|V\\s*\\d{1,5}(?:\\.\\d{1,3})?\\s*(?:KB|MB|GB|TB|M|G))';
const STRICT_MEDIA_BODY_RE = new RegExp(
  `^${MEDIA_STRICT_TOKEN_GRAMMAR}(?:\\s*[\\s/+,\\-–—]\\s*${MEDIA_STRICT_TOKEN_GRAMMAR}){0,8}$`,
  'i'
);

const STANDALONE_MEDIA_FORMAT_TAG_RE = /^(?:MP4|MOV|AVI|MKV|PDF|V)$/i;

function parseMediaTokenBody(
  innerRaw: string,
  options: {
    allowTypoFallback: boolean;
    allowStandaloneFormatTags?: boolean;
    requireMultiOrExplicitSize?: boolean;
  }
): Omit<ParsedMediaTail, 'rawBracket'> | null {
  if (!innerRaw || !/\d/.test(innerRaw)) {
    return null;
  }

  const tokenRe =
    /(\d+(?:\s*\+\s*\d+)*)\s*(PP|MP4|MOV|GIF|JPG|PNG|PDF|TB|GB|MB|KB|P|V|T|G|M|K|B)|(\d+(?:\.\d+)?)\s*(TB|GB|MB|KB|T|G|M|K|B)/gi;
  const residualAfterTokens = innerRaw.replace(tokenRe, ' ');
  const compactCheck = residualAfterTokens.replace(/[\s/+,\-–—]+/g, '').trim();
  const residualParts = residualAfterTokens
    .split(/[\s/+,\-–—]+/)
    .map((part) => part.trim())
    .filter(Boolean);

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

  const hasStandaloneFormatMatch =
    Boolean(options.allowStandaloneFormatTags) &&
    tokens.length > 0 &&
    residualParts.length > 0 &&
    residualParts.every((part) => STANDALONE_MEDIA_FORMAT_TAG_RE.test(part)) &&
    !tokens.some((t) => t.unit === 'B' || t.unit === 'K' || t.unit === 'T');
  const hasStrictMatch =
    STRICT_MEDIA_BODY_RE.test(innerRaw) ||
    (tokens.length > 0 && compactCheck.length === 0) ||
    hasStandaloneFormatMatch;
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
  return parseMediaTokenBody(unwrapped, {
    allowTypoFallback: true,
    allowStandaloneFormatTags: true
  });
}

export function extractMediaTailBracket(text: string): { strippedText: string; media: ParsedMediaTail | null } {
  const closedMatch = TRAILING_BRACKET_RE.exec(text);
  if (closedMatch) {
    const innerRaw = closedMatch[1]!.normalize('NFKC').trim();
    const parsed = parseMediaTokenBody(innerRaw, {
      allowTypoFallback: true,
      allowStandaloneFormatTags: true
    });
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
    const parsed = parseMediaTokenBody(innerRaw, {
      allowTypoFallback: true,
      allowStandaloneFormatTags: true
    });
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
        allowStandaloneFormatTags: false,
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

export function stripOptionalLeadingCreator(text: string, creatorNames: readonly string[]): string {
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

/**
 * Evaluates parse quality against the previous snapshot to trip circuit breaker before
 * destructive snapshot overwrite.
 */
export function evaluateParseCircuitBreaker(
  parsed: Pick<ParsedUpstreamCollection, 'entries' | 'unparsedLines'>,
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

const STRICT_GMT_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})?$/i;

/**
 * Normalizes a WordPress `modified_gmt` string (trimming whitespace and stripping a bare trailing `Z`/`z`)
 * while failing safely on non-string values.
 */
export function normalizeGmtTimestamp(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return /(?:^|[^+-])Z$/i.test(trimmed) ? trimmed.slice(0, -1) : trimmed;
}

/**
 * Strictly parses an ISO/WordPress GMT timestamp into UTC epoch milliseconds without
 * V8 calendar rollover (e.g. rejects `2026-02-31`) or loose non-ISO acceptance.
 * Returns `null` for empty, missing, non-string, or malformed inputs.
 */
export function parseGmtTimestampMs(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = STRICT_GMT_TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;

  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const day = Number.parseInt(match[3]!, 10);
  const hour = Number.parseInt(match[4]!, 10);
  const minute = Number.parseInt(match[5]!, 10);
  const second = Number.parseInt(match[6]!, 10);
  const fracRaw = match[7] ?? '';
  const ms = fracRaw ? Number.parseInt(fracRaw.slice(0, 3).padEnd(3, '0'), 10) : 0;
  const tz = match[8] ?? 'Z';

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  if (!Number.isFinite(utcMs)) return null;
  const verify = new Date(utcMs);
  if (
    verify.getUTCFullYear() !== year ||
    verify.getUTCMonth() !== month - 1 ||
    verify.getUTCDate() !== day ||
    verify.getUTCHours() !== hour ||
    verify.getUTCMinutes() !== minute ||
    verify.getUTCSeconds() !== second
  ) {
    return null;
  }

  if (tz.toUpperCase() === 'Z') {
    return utcMs;
  }
  const sign = tz[0] === '-' ? -1 : 1;
  const offHours = Number.parseInt(tz.slice(1, 3), 10);
  const offMinutes = Number.parseInt(tz.slice(4, 6), 10);
  if (offHours > 23 || offMinutes > 59) return null;
  const offsetMs = sign * (offHours * 60 + offMinutes) * 60 * 1000;
  return utcMs - offsetMs;
}

export function isValidGmtTimestamp(raw: unknown): boolean {
  return parseGmtTimestampMs(raw) !== null;
}

/**
 * Compares two GMT timestamps ONLY when both are strictly valid.
 * Never falls back to `localeCompare` (which would misorder malformed strings against ISO dates).
 */
export function compareValidGmtTimestamps(a: unknown, b: unknown): number | null {
  const ma = parseGmtTimestampMs(a);
  const mb = parseGmtTimestampMs(b);
  if (ma === null || mb === null) return null;
  return ma - mb;
}

/**
 * Computes the safe UTC `modified_after` cursor parameter for WordPress REST API:
 * always appends explicit `Z` and subtracts overlapSeconds (default 60s) to avoid
 * local-TZ skew and strict-greater-than same-second misses.
 */
export function buildSafeModifiedAfterIso(cursorModifiedGmt: string, overlapSeconds = 60): string {
  const parsedMs = parseGmtTimestampMs(cursorModifiedGmt);
  if (parsedMs === null) {
    throw new Error(`Invalid cursor modified_gmt timestamp: ${cursorModifiedGmt}`);
  }
  return new Date(parsedMs - Math.max(0, overlapSeconds) * 1000).toISOString();
}
