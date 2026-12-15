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
  return terms.sort((a, b) => b.term.length - a.term.length || a.tagId - b.tagId);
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
      needRightBoundary: isAsciiAlnumCode(term.charCodeAt(term.length - 1))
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

  return {
    defById,
    ipAutoTerms: sortTermsLongestFirst(ipAutoTerms),
    charAutoTerms: sortTermsLongestFirst(charAutoTerms),
    charRequiresIpTerms: sortTermsLongestFirst(charRequiresIpTerms),
    secondaryTerms: sortTermsLongestFirst(secondaryTerms)
  };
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

/**
 * 4-phase ordered rule extraction:
 * 1. `ip` direct matches (`confidence = 0.95`);
 * 2a. `character` auto matches (`confidence = 0.92`) + single-hop `implied_tag_id` IP derivation (`confidence = 0.88`);
 * 2b. `character` `requires_ip` matches gated on `matchedIpIds.has(impliedTagId)` (`confidence = 0.90`);
 * 3. Mask matched `ip` + `character` spans with spaces so embedded words never trigger false costume/theme hits;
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
  const maskableSpans: Array<{ start: number; end: number }> = [];

  const recordMatch = (entry: ExtractedWorkTagMatch) => {
    const existing = results.get(entry.tagId);
    if (!existing || entry.confidence > existing.confidence) {
      results.set(entry.tagId, entry);
    }
  };

  // Phase 1: IP direct matches (mask ALL matched occurrences & aliases so bilingual/repeated IP tokens cannot leak into Phase 4)
  for (const term of index.ipAutoTerms) {
    const spans = findAllBoundaryMatches(cleanedTitle, term.term, term.needLeftBoundary, term.needRightBoundary);
    if (spans.length === 0) {
      continue;
    }
    for (const span of spans) {
      maskableSpans.push(span);
    }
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

  // Phase 2a: Unambiguous character matches + single-hop implied IP derivation
  const matchedCharIds = new Set<number>();
  for (const term of index.charAutoTerms) {
    const spans = findAllBoundaryMatches(cleanedTitle, term.term, term.needLeftBoundary, term.needRightBoundary);
    if (spans.length === 0) {
      continue;
    }
    for (const span of spans) {
      maskableSpans.push(span);
    }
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

  // Phase 2b: IP-gated character matches (`requires_ip`)
  if (matchedIpIds.size > 0) {
    for (const term of index.charRequiresIpTerms) {
      if (term.impliedTagId === null || !matchedIpIds.has(term.impliedTagId)) {
        continue;
      }
      const spans = findAllBoundaryMatches(cleanedTitle, term.term, term.needLeftBoundary, term.needRightBoundary);
      if (spans.length === 0) {
        continue;
      }
      for (const span of spans) {
        maskableSpans.push(span);
      }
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

  // Phase 3: Mask matched IP & character spans before matching costumes/themes/general
  const maskedTitle = maskSpans(cleanedTitle, maskableSpans);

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
