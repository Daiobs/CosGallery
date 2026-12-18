import {
  buildSafeModifiedAfterIso,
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

export type ParsedEcyttCollection = ParsedUpstreamCollection;

export {
  buildSafeModifiedAfterIso,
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
