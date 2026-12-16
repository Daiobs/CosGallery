import { foldCjkAndHomophones } from './upstream/upstream-title-normalizer.js';
import {
  normalizeWorkTagText,
  type WorkTagMatchMode,
  type WorkTagNamespace
} from '../utils/work-tag-normalization.js';

export const WORK_TAG_RULE_VERSION = 'rule_title:2026-12-v1';

export interface RuleEngineTagDefinitionInput {
  readonly id: number;
  readonly namespace: WorkTagNamespace;
  readonly slug: string;
  readonly displayName: string;
  readonly normalizedName: string;
  readonly impliedTagId: number | null;
}

export interface RuleEngineAliasInput {
  readonly id: number;
  readonly tagId: number;
  readonly alias: string;
  readonly normalizedAlias: string;
  readonly matchMode: WorkTagMatchMode;
  readonly isEnabled: boolean;
}

interface CompiledMatchTerm {
  readonly tagId: number;
  readonly namespace: WorkTagNamespace;
  readonly slug: string;
  readonly displayName: string;
  readonly impliedTagId: number | null;
  readonly matchMode: 'auto' | 'requires_ip';
  readonly term: string;
  readonly displayTerm: string;
  readonly needLeftBoundary: boolean;
  readonly needRightBoundary: boolean;
  shadowedBySecondaryTerms: readonly CompiledMatchTerm[];
}

export interface CompiledWorkTagRuleIndex {
  readonly defById: ReadonlyMap<number, RuleEngineTagDefinitionInput>;
  readonly ipAutoTerms: readonly CompiledMatchTerm[];
  readonly charAutoTerms: readonly CompiledMatchTerm[];
  readonly charRequiresIpTerms: readonly CompiledMatchTerm[];
  readonly secondaryTerms: readonly CompiledMatchTerm[];
}

export interface ExtractedWorkTagMatch {
  readonly tagId: number;
  readonly namespace: WorkTagNamespace;
  readonly slug: string;
  readonly displayName: string;
  readonly confidence: number;
  readonly matchedTerm: string;
  readonly derivedFromTagId: number | null;
  readonly derivedFromSlug: string | null;
}

export interface TitleRuleExtractionResult {
  readonly cleanedTitle: string;
  readonly matches: ExtractedWorkTagMatch[];
}

const BARE_NUMERIC_PATTERN = /^\d+$/u;
const ONLY_NOISE_CHARS_PATTERN = /^[\d\s\-–—_.,/\\|()[\]【】「」『』《》〈〉+＋&·•:：;；!！?？~～"'`]+$/u;

const MEDIA_BRACKET_PATTERN =
  /(?:\[[^\]]{0,48}\d+\s*[pP图張张](?:[^\]]{0,32})?\]|\([^)]{0,48}\d+\s*[pP图張张](?:[^)]{0,32})?\)|【[^】]{0,48}\d+\s*[pP图張张](?:[^】]{0,32})?】)/gu;
const INLINE_MEDIA_COUNT_PATTERN = /(?<![a-z0-9])[+＋]?\d{1,5}\s*[pv](?![a-z0-9])/giu;
const FILE_SIZE_PATTERN = /(?<![a-z0-9])\d+(?:\.\d+)?\s*(?:gib|mib|gb|mb|g|m)(?![a-z0-9])/giu;
const ISSUE_MARKER_PATTERN =
  /(?:^|[\s\-–—_.,/\\|[\]【】()（）])(?:no|vol|ep|part|set)\.?\s*\d{1,5}[a-z]?(?=$|[\s\-–—_.,/\\|[\]【】()（）])/giu;
const DATE_PATTERN =
  /(?<![0-9])(?:20\d{2}[.\-/年]\d{1,2}(?:[.\-/月]\d{1,2}日?)?|20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))(?![0-9])/gu;
const LEADING_SERIAL_PATTERN = /^\s*\d{1,4}(?=[\s\-–—_.,、/\\|]|$)/u;
const EMPTY_BRACKETS_PATTERN = /(?:\[\s*\]|\(\s*\)|【\s*】|（\s*）|《\s*》|「\s*」)/gu;

const BOILERPLATE_NOISE_PHRASES: readonly string[] = [
  'dl版写真集',
  'dl写真集',
  '电子写真集',
  '数字写真集',
  '来源未提供标题',
  '未提供标题',
  '月度订阅',
  '舰长特典',
  '无圣光',
  '未公开',
  '高清版',
  '完整版',
  '纯享版',
  '无水印',
  'untitled'
];

function isAsciiAlnumCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122);
}

export function isBareNumericTerm(normalizedTerm: string): boolean {
  return BARE_NUMERIC_PATTERN.test(normalizedTerm);
}

function findNextBoundaryMatch(
  text: string,
  term: string,
  needLeftBoundary: boolean,
  needRightBoundary: boolean,
  startFrom = 0
): { start: number; end: number } | null {
  let pos = startFrom;
  while (pos <= text.length - term.length) {
    const idx = text.indexOf(term, pos);
    if (idx === -1) {
      return null;
    }
    const end = idx + term.length;
    const leftOk = !needLeftBoundary || idx === 0 || !isAsciiAlnumCode(text.charCodeAt(idx - 1));
    const rightOk = !needRightBoundary || end === text.length || !isAsciiAlnumCode(text.charCodeAt(end));
    if (leftOk && rightOk) {
      return { start: idx, end };
    }
    pos = idx + 1;
  }
  return null;
}

function findAllBoundaryMatches(
  text: string,
  term: string,
  needLeftBoundary: boolean,
  needRightBoundary: boolean
): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  while (cursor <= text.length - term.length) {
    const match = findNextBoundaryMatch(text, term, needLeftBoundary, needRightBoundary, cursor);
    if (!match) {
      break;
    }
    spans.push(match);
    cursor = match.end;
  }
  return spans;
}

function replaceAllBoundaryMatchesWithSpaces(text: string, needle: string): string {
  if (!needle || needle.length > text.length) {
    return text;
  }
  const needLeft = isAsciiAlnumCode(needle.charCodeAt(0));
  const needRight = isAsciiAlnumCode(needle.charCodeAt(needle.length - 1));
  let cursor = 0;
  let result = '';
  let changed = false;
  while (cursor <= text.length - needle.length) {
    const match = findNextBoundaryMatch(text, needle, needLeft, needRight, cursor);
    if (!match) {
      break;
    }
    result += text.slice(cursor, match.start) + ' ';
    cursor = match.end;
    changed = true;
  }
  if (!changed) {
    return text;
  }
  return result + text.slice(cursor);
}

/**
 * Normalizes a Work display title for rule-based auto-tagging:
 * 1. NFKC + CJK/homophone folding + ASCII lowercasing (preserving spacing & punctuation for word boundaries);
 * 2. All-position, boundary-aware stripping of the current creator's canonical name and ALL aliases;
 * 3. Structural noise removal (media tails, issue prefixes, dates, sizes, boilerplate) replaced with spaces.
 */
export function cleanTitleForRuleTagging(
  rawTitle: string,
  creatorNames: readonly string[] = []
): string {
  if (!rawTitle) {
    return '';
  }

  let text = foldCjkAndHomophones(rawTitle).replace(/\s+/gu, ' ').toLowerCase();

  // 1. All-position, boundary-aware current creator name & alias stripping (longest first).
  if (creatorNames.length > 0) {
    const normalizedCreators = [...new Set(
      creatorNames
        .map((name) => foldCjkAndHomophones(name).trim().replace(/\s+/gu, ' ').toLowerCase())
        .filter((name) => name.length >= 2 && !isBareNumericTerm(name))
    )].sort((a, b) => b.length - a.length);

    for (const creatorName of normalizedCreators) {
      text = replaceAllBoundaryMatchesWithSpaces(text, creatorName);
    }
  }

  // 2. Structural noise stripping (always replace with spaces so neighboring ASCII tokens never fuse).
  text = text.replace(MEDIA_BRACKET_PATTERN, ' ');
  text = text.replace(INLINE_MEDIA_COUNT_PATTERN, ' ');
  text = text.replace(FILE_SIZE_PATTERN, ' ');
  text = text.replace(DATE_PATTERN, ' ');
  text = text.replace(ISSUE_MARKER_PATTERN, ' ');
  text = text.replace(LEADING_SERIAL_PATTERN, ' ');

  for (const phrase of BOILERPLATE_NOISE_PHRASES) {
    text = replaceAllBoundaryMatchesWithSpaces(text, phrase);
  }

  text = text.replace(EMPTY_BRACKETS_PATTERN, ' ');
  text = text.replace(/\s+/gu, ' ').trim();

  if (!text || ONLY_NOISE_CHARS_PATTERN.test(text)) {
    return '';
  }
  return text;
}

function sortTermsLongestFirst(terms: CompiledMatchTerm[]): CompiledMatchTerm[] {
  return terms.sort(
    (a, b) =>
      b.term.length - a.term.length ||
      a.slug.localeCompare(b.slug, 'en-US') ||
      a.term.localeCompare(b.term, 'en-US') ||
      a.tagId - b.tagId
  );
}

/**
 * Compiles active Work tag definitions & enabled aliases once per batch/dry-run.
 * Enforces precision guardrails:
 * - Ignores `is_enabled = 0` and `match_mode = 'search_only'`;
 * - Ignores bare numeric terms (`/^\d+$/`) and single-character terms (`length < 2`);
 * - Pre-computes ASCII word boundary requirements for every term.
 */
export function compileWorkTagRuleIndex(
  definitions: readonly RuleEngineTagDefinitionInput[],
  aliases: readonly RuleEngineAliasInput[]
): CompiledWorkTagRuleIndex {
  const defById = new Map<number, RuleEngineTagDefinitionInput>();
  for (const def of definitions) {
    defById.set(def.id, def);
  }

  const ipAutoTerms: CompiledMatchTerm[] = [];
  const charAutoTerms: CompiledMatchTerm[] = [];
  const charRequiresIpTerms: CompiledMatchTerm[] = [];
  const secondaryTerms: CompiledMatchTerm[] = [];
  const seenKey = new Set<string>();

  const pushTerm = (
    def: RuleEngineTagDefinitionInput,
    rawTerm: string,
    displayTerm: string,
    matchMode: 'auto' | 'requires_ip'
  ) => {
    const term = normalizeWorkTagText(rawTerm);
    if (term.length < 2 || isBareNumericTerm(term)) {
      return;
    }
    const dedupKey = `${def.id}\0${term}`;
    if (seenKey.has(dedupKey)) {
      return;
    }
    seenKey.add(dedupKey);

    const compiled: CompiledMatchTerm = {
      tagId: def.id,
      namespace: def.namespace,
      slug: def.slug,
      displayName: def.displayName,
      impliedTagId: def.impliedTagId,
      matchMode,
      term,
      displayTerm,
      needLeftBoundary: isAsciiAlnumCode(term.charCodeAt(0)),
      needRightBoundary: isAsciiAlnumCode(term.charCodeAt(term.length - 1)),
      shadowedBySecondaryTerms: []
    };

    if (def.namespace === 'ip') {
      if (matchMode === 'auto') {
        ipAutoTerms.push(compiled);
      }
    } else if (def.namespace === 'character') {
      if (matchMode === 'requires_ip') {
        charRequiresIpTerms.push(compiled);
      } else {
        charAutoTerms.push(compiled);
      }
    } else {
      secondaryTerms.push(compiled);
    }
  };

  // Explicit aliases first so if an alias intentionally matches `normalizedName` with a restricted mode it takes precedence.
  const overriddenByTagAndTerm = new Set<string>();
  for (const alias of aliases) {
    const def = defById.get(alias.tagId);
    if (!def) {
      continue;
    }
    const normalized = normalizeWorkTagText(alias.normalizedAlias || alias.alias);
    if (!normalized) {
      continue;
    }
    if (!alias.isEnabled || alias.matchMode === 'search_only') {
      overriddenByTagAndTerm.add(`${def.id}\0${normalized}`);
      continue;
    }
    pushTerm(def, normalized, alias.alias, alias.matchMode);
  }

  for (const def of definitions) {
    const normalized = normalizeWorkTagText(def.normalizedName || def.displayName);
    if (!normalized || overriddenByTagAndTerm.has(`${def.id}\0${normalized}`)) {
      continue;
    }
    pushTerm(def, normalized, def.displayName, 'auto');
  }

  const sortedIpAuto = sortTermsLongestFirst(ipAutoTerms);
  const sortedCharAuto = sortTermsLongestFirst(charAutoTerms);
  const sortedCharRequiresIp = sortTermsLongestFirst(charRequiresIpTerms);
  const sortedSecondary = sortTermsLongestFirst(secondaryTerms);

  // Pre-compute longer secondary (costume/theme/general) terms that strictly contain a shorter character term
  // (e.g. "洛丽塔" contains "丽塔") so character matching never hijacks a known longer outfit/theme keyword.
  for (const charList of [sortedCharAuto, sortedCharRequiresIp]) {
    for (const charTerm of charList) {
      const shadowing = sortedSecondary.filter(
        (sec) => sec.term.length > charTerm.term.length && sec.term.includes(charTerm.term)
      );
      if (shadowing.length > 0) {
        charTerm.shadowedBySecondaryTerms = shadowing;
      }
    }
  }

  return {
    defById,
    ipAutoTerms: sortedIpAuto,
    charAutoTerms: sortedCharAuto,
    charRequiresIpTerms: sortedCharRequiresIp,
    secondaryTerms: sortedSecondary
  };
}

function filterShadowedCharacterSpans(
  text: string,
  spans: ReadonlyArray<{ start: number; end: number }>,
  shadowingSecondaryTerms: readonly CompiledMatchTerm[]
): Array<{ start: number; end: number }> {
  if (spans.length === 0 || shadowingSecondaryTerms.length === 0) {
    return [...spans];
  }
  const coveringSpans: Array<{ start: number; end: number }> = [];
  for (const sec of shadowingSecondaryTerms) {
    const found = findAllBoundaryMatches(text, sec.term, sec.needLeftBoundary, sec.needRightBoundary);
    for (const s of found) {
      coveringSpans.push(s);
    }
  }
  if (coveringSpans.length === 0) {
    return [...spans];
  }
  return spans.filter(
    (span) => !coveringSpans.some((cover) => cover.start <= span.start && cover.end >= span.end)
  );
}

function maskSpans(text: string, spans: ReadonlyArray<{ start: number; end: number }>): string {
  if (spans.length === 0) {
    return text;
  }
  const chars = text.split('');
  for (const span of spans) {
    for (let i = span.start; i < span.end && i < chars.length; i += 1) {
      chars[i] = ' ';
    }
  }
  return chars.join('');
}

interface SpanCandidate {
  term: CompiledMatchTerm;
  start: number;
  end: number;
}

function resolveLongestFirstSpans(
  initialTitle: string,
  terms: readonly CompiledMatchTerm[],
  options: {
    filterShadowed?: boolean;
    matchedIpIds?: ReadonlySet<number>;
    extraCompetitorTerms?: readonly CompiledMatchTerm[];
  } = {}
): {
  workingTitle: string;
  accepted: SpanCandidate[];
} {
  if (terms.length === 0 || !initialTitle) {
    return { workingTitle: initialTitle, accepted: [] };
  }

  const bucketsByLength = new Map<number, CompiledMatchTerm[]>();
  for (const term of terms) {
    const len = term.term.length;
    let list = bucketsByLength.get(len);
    if (!list) {
      list = [];
      bucketsByLength.set(len, list);
    }
    list.push(term);
  }
  const lengths = [...bucketsByLength.keys()].sort((a, b) => b - a);

  let workingTitle = initialTitle;
  const accepted: SpanCandidate[] = [];

  for (const len of lengths) {
    const bucketTerms = bucketsByLength.get(len)!;
    const primaryCandidates: SpanCandidate[] = [];
    for (const term of bucketTerms) {
      const rawSpans = findAllBoundaryMatches(
        workingTitle,
        term.term,
        term.needLeftBoundary,
        term.needRightBoundary
      );
      const spans = options.filterShadowed
        ? filterShadowedCharacterSpans(workingTitle, rawSpans, term.shadowedBySecondaryTerms)
        : rawSpans;
      for (const span of spans) {
        primaryCandidates.push({ term, start: span.start, end: span.end });
      }
    }

    if (primaryCandidates.length === 0) {
      continue;
    }

    // Also inspect any active extra competitors (e.g. IP-satisfied `requires_ip` character terms
    // during Phase 2a) so an `auto` alias never silently hijacks a dual-IP ambiguous or strictly longer
    // IP-qualified character match.
    const competitorCandidates: SpanCandidate[] = [];
    if (options.extraCompetitorTerms && options.extraCompetitorTerms.length > 0) {
      for (const compTerm of options.extraCompetitorTerms) {
        if (compTerm.term.length < len) {
          continue;
        }
        const rawSpans = findAllBoundaryMatches(
          workingTitle,
          compTerm.term,
          compTerm.needLeftBoundary,
          compTerm.needRightBoundary
        );
        const spans = options.filterShadowed
          ? filterShadowedCharacterSpans(workingTitle, rawSpans, compTerm.shadowedBySecondaryTerms)
          : rawSpans;
        for (const span of spans) {
          competitorCandidates.push({ term: compTerm, start: span.start, end: span.end });
        }
      }
    }

    // Defer any primary candidate overlapping a strictly longer active competitor (let later phase claim it).
    const activePrimaries: SpanCandidate[] = [];
    for (const cand of primaryCandidates) {
      const overlappedByLongerCompetitor = competitorCandidates.some(
        (comp) =>
          comp.term.term.length > cand.term.term.length &&
          comp.start < cand.end &&
          cand.start < comp.end
      );
      if (!overlappedByLongerCompetitor) {
        activePrimaries.push(cand);
      }
    }

    if (activePrimaries.length === 0) {
      continue;
    }

    // Build overlapping connected components across active primaries + same-length overlapping competitors.
    const sameLengthCompetitors = competitorCandidates.filter(
      (comp) =>
        comp.term.term.length === len &&
        activePrimaries.some((p) => p.start < comp.end && comp.start < p.end)
    );
    const pool: Array<{ candidate: SpanCandidate; isPrimary: boolean }> = [
      ...activePrimaries.map((candidate) => ({ candidate, isPrimary: true })),
      ...sameLengthCompetitors.map((candidate) => ({ candidate, isPrimary: false }))
    ];

    const visited = new Array<boolean>(pool.length).fill(false);
    const spansToMask: Array<{ start: number; end: number }> = [];
    const bucketAccepted: SpanCandidate[] = [];

    for (let i = 0; i < pool.length; i += 1) {
      if (visited[i]) continue;
      const component: Array<{ candidate: SpanCandidate; isPrimary: boolean }> = [];
      const queue = [i];
      visited[i] = true;
      while (queue.length > 0) {
        const idx = queue.pop()!;
        const current = pool[idx]!;
        component.push(current);
        for (let j = 0; j < pool.length; j += 1) {
          if (visited[j]) continue;
          const other = pool[j]!;
          if (
            current.candidate.start < other.candidate.end &&
            other.candidate.start < current.candidate.end
          ) {
            visited[j] = true;
            queue.push(j);
          }
        }
      }

      const distinctTagIds = new Set(component.map((item) => item.candidate.term.tagId));
      if (distinctTagIds.size === 1) {
        const primaryItems = component.filter((item) => item.isPrimary);
        for (const item of primaryItems) {
          bucketAccepted.push(item.candidate);
        }
        for (const item of component) {
          spansToMask.push({ start: item.candidate.start, end: item.candidate.end });
        }
        continue;
      }

      // Multiple distinct tagIds overlap on the same length-bucket span:
      // resolve ONLY if all competing candidates carry an impliedTagId AND strictly one distinct tagId
      // is supported by matchedIpIds (order-independent); otherwise withhold ALL competing candidates.
      const matchedIpIds = options.matchedIpIds;
      const allHaveImplied = component.every((item) => item.candidate.term.impliedTagId !== null);
      if (matchedIpIds && matchedIpIds.size > 0 && allHaveImplied) {
        const ipSupportedTagIds = new Set(
          component
            .filter((item) => matchedIpIds.has(item.candidate.term.impliedTagId!))
            .map((item) => item.candidate.term.tagId)
        );
        if (ipSupportedTagIds.size === 1) {
          const [winnerTagId] = [...ipSupportedTagIds];
          const winners = component.filter((item) => item.candidate.term.tagId === winnerTagId);
          const primaryWinners = winners.filter((item) => item.isPrimary);
          if (primaryWinners.length > 0) {
            for (const item of primaryWinners) {
              bucketAccepted.push(item.candidate);
            }
            // Mask only the winning spans so non-overlapping tails of losing candidates remain intact.
            for (const item of winners) {
              spansToMask.push({ start: item.candidate.start, end: item.candidate.end });
            }
          }
          // When the unique IP-supported winner exists solely on non-primary extra competitors
          // (e.g. a Phase 2b `requires_ip` term), do NOT mask its span here — leave it unmasked
          // so Phase 2b claims and masks it (shorter Phase 2a primaries overlapping it are already
          // deferred by the longer-competitor overlap guard).
          continue;
        }
      }

      // Ambiguous overlap: withhold all competing candidates and mask the entire component so
      // shorter substrings in lower length buckets (e.g. "日奈" inside ambiguous "明日奈") never falsely fire.
      for (const item of component) {
        spansToMask.push({ start: item.candidate.start, end: item.candidate.end });
      }
    }

    bucketAccepted.sort(
      (a, b) =>
        a.start - b.start ||
        a.end - b.end ||
        a.term.slug.localeCompare(b.term.slug, 'en-US') ||
        a.term.term.localeCompare(b.term.term, 'en-US')
    );
    accepted.push(...bucketAccepted);
    workingTitle = maskSpans(workingTitle, spansToMask);
  }

  return { workingTitle, accepted };
}

/**
 * 4-phase ordered rule extraction with order-independent length-bucket progressive span masking:
 * 1. `ip` direct matches (`confidence = 0.95`), resolved longest-first without tag-ID order bias so IP titles
 *    (e.g. "葬送的芙莉莲") cannot falsely trigger embedded character names in Phase 2a;
 * 2a. `character` auto matches (`confidence = 0.92`) + single-hop `implied_tag_id` IP derivation (`confidence = 0.88`),
 *     resolved longest-first with ambiguity withholding (and competitor checks against active `requires_ip` terms);
 * 2b. `character` `requires_ip` matches gated on `matchedIpIds.has(impliedTagId)` (`confidence = 0.90`),
 *     resolved longest-first with dual-IP same-name ambiguity withholding (never dependent on tag ID order)
 *     and shadowed against strictly longer costume/theme keywords (preventing "丽塔" inside "洛丽塔");
 * 3. Remaining unmasked text enters Phase 4;
 * 4. `costume` / `theme` / `general` matches on masked title (`confidence = 0.85`).
 */
export function extractWorkTitleTags(
  rawTitle: string,
  creatorNames: readonly string[],
  index: CompiledWorkTagRuleIndex,
  options: { allowedNamespaces?: ReadonlySet<WorkTagNamespace> } = {}
): TitleRuleExtractionResult {
  const cleanedTitle = cleanTitleForRuleTagging(rawTitle, creatorNames);
  if (!cleanedTitle) {
    return { cleanedTitle: '', matches: [] };
  }

  const results = new Map<number, ExtractedWorkTagMatch>();
  const matchedIpIds = new Set<number>();

  const recordMatch = (entry: ExtractedWorkTagMatch) => {
    const existing = results.get(entry.tagId);
    if (!existing || entry.confidence > existing.confidence) {
      results.set(entry.tagId, entry);
    }
  };

  // Phase 1: IP direct matches (order-independent longest-first progressive masking)
  const phase1 = resolveLongestFirstSpans(cleanedTitle, index.ipAutoTerms);
  let workingTitle = phase1.workingTitle;
  for (const { term } of phase1.accepted) {
    if (matchedIpIds.has(term.tagId)) {
      continue;
    }
    matchedIpIds.add(term.tagId);
    recordMatch({
      tagId: term.tagId,
      namespace: 'ip',
      slug: term.slug,
      displayName: term.displayName,
      confidence: 0.95,
      matchedTerm: term.displayTerm,
      derivedFromTagId: null,
      derivedFromSlug: null
    });
  }

  // Phase 2a: Unambiguous character matches + single-hop implied IP derivation (order-independent)
  const matchedCharIds = new Set<number>();
  const phase1SatisfiedRequiresIpTerms =
    matchedIpIds.size > 0
      ? index.charRequiresIpTerms.filter(
          (term) => term.impliedTagId !== null && matchedIpIds.has(term.impliedTagId)
        )
      : [];
  const phase2a = resolveLongestFirstSpans(workingTitle, index.charAutoTerms, {
    filterShadowed: true,
    matchedIpIds,
    extraCompetitorTerms: phase1SatisfiedRequiresIpTerms
  });
  workingTitle = phase2a.workingTitle;
  for (const { term } of phase2a.accepted) {
    if (matchedCharIds.has(term.tagId)) {
      continue;
    }
    matchedCharIds.add(term.tagId);
    recordMatch({
      tagId: term.tagId,
      namespace: 'character',
      slug: term.slug,
      displayName: term.displayName,
      confidence: 0.92,
      matchedTerm: term.displayTerm,
      derivedFromTagId: null,
      derivedFromSlug: null
    });
    if (term.impliedTagId !== null) {
      const parent = index.defById.get(term.impliedTagId);
      if (parent) {
        if (parent.namespace === 'ip') {
          matchedIpIds.add(parent.id);
        }
        recordMatch({
          tagId: parent.id,
          namespace: parent.namespace,
          slug: parent.slug,
          displayName: parent.displayName,
          confidence: 0.88,
          matchedTerm: term.displayTerm,
          derivedFromTagId: term.tagId,
          derivedFromSlug: term.slug
        });
      }
    }
  }

  // Phase 2b: IP-gated character matches (`requires_ip`, order-independent dual-IP ambiguity withholding)
  if (matchedIpIds.size > 0) {
    const eligibleRequiresIpTerms = index.charRequiresIpTerms.filter(
      (term) => term.impliedTagId !== null && matchedIpIds.has(term.impliedTagId)
    );
    const phase2b = resolveLongestFirstSpans(workingTitle, eligibleRequiresIpTerms, {
      filterShadowed: true,
      matchedIpIds
    });
    workingTitle = phase2b.workingTitle;
    for (const { term } of phase2b.accepted) {
      if (matchedCharIds.has(term.tagId)) {
        continue;
      }
      matchedCharIds.add(term.tagId);
      recordMatch({
        tagId: term.tagId,
        namespace: 'character',
        slug: term.slug,
        displayName: term.displayName,
        confidence: 0.9,
        matchedTerm: term.displayTerm,
        derivedFromTagId: null,
        derivedFromSlug: null
      });
    }
  }

  // Phase 3/4: Costume / theme / general matches on progressively masked title
  const maskedTitle = workingTitle;

  // Phase 4: Costume / theme / general matches
  const matchedSecondaryIds = new Set<number>();
  for (const term of index.secondaryTerms) {
    if (matchedSecondaryIds.has(term.tagId)) {
      continue;
    }
    if (term.matchMode === 'requires_ip') {
      const ipSatisfied =
        term.impliedTagId !== null ? matchedIpIds.has(term.impliedTagId) : matchedIpIds.size > 0;
      if (!ipSatisfied) {
        continue;
      }
    }
    const span = findNextBoundaryMatch(maskedTitle, term.term, term.needLeftBoundary, term.needRightBoundary);
    if (!span) {
      continue;
    }
    matchedSecondaryIds.add(term.tagId);
    recordMatch({
      tagId: term.tagId,
      namespace: term.namespace,
      slug: term.slug,
      displayName: term.displayName,
      confidence: 0.85,
      matchedTerm: term.displayTerm,
      derivedFromTagId: null,
      derivedFromSlug: null
    });
    if (term.impliedTagId !== null) {
      const parent = index.defById.get(term.impliedTagId);
      if (parent) {
        recordMatch({
          tagId: parent.id,
          namespace: parent.namespace,
          slug: parent.slug,
          displayName: parent.displayName,
          confidence: 0.82,
          matchedTerm: term.displayTerm,
          derivedFromTagId: term.tagId,
          derivedFromSlug: term.slug
        });
      }
    }
  }

  let matches = [...results.values()];
  if (options.allowedNamespaces && options.allowedNamespaces.size > 0) {
    matches = matches.filter((item) => options.allowedNamespaces!.has(item.namespace));
  }
  return { cleanedTitle, matches };
}
