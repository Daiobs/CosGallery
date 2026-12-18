import { parseCostuanNumberRange, type CostuanNumberRange } from './costuan-numbering-range.js';
import { matchNamedCostuanNumberPrefix } from './costuan-numbering-prefix.js';
import { parseWorkTitle, type ParsedWorkTitle } from '../utils/work-title.js';

export type CostuanNumberingScheme = 'NO' | 'VOL' | 'SPECIAL';

export type ParsedCostuanNumbering = {
  scheme: CostuanNumberingScheme;
  order: number | null;
  key: string;
  canonicalLabel: string;
  rawLabel: string;
  qualifier: string | null;
  start: number;
  end: number;
  style: 'explicit' | 'implicit' | 'leading' | 'special';
  range?: CostuanNumberRange;
};

function padOrder(order: number): string {
  return String(order).padStart(3, '0');
}

function stableSpecialKey(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[\s_.\-–—:：·・]+/gu, '');
}

function explicitMatch(value: string): ParsedCostuanNumbering | null {
  const match = /(?:^|[^A-Za-z0-9])((NO|VOL)[\s._\-–—]*(\d{1,4}))(?!\d)/iu.exec(value);
  if (!match) return null;

  const order = Number(match[3]);
  if (!Number.isInteger(order) || order < 0) return null;
  let start = (match.index ?? 0) + match[0].indexOf(match[1]);
  if (start > 0 && /[_\-–—]/u.test(value[start - 1])) start -= 1;
  let end = start + match[1].length;
  if (start < (match.index ?? 0) + match[0].indexOf(match[1])) end += 1;
  let rawLabel = value.slice(start, end);
  let qualifier: string | null = null;
  const qualifierMatch = /^[\s._\-–—]*(增刊)(?![\p{L}\p{N}])/u.exec(value.slice(end));
  if (qualifierMatch) {
    qualifier = qualifierMatch[1];
    end += qualifierMatch[0].length;
    rawLabel = value.slice(start, end).trim();
  }

  const scheme = match[2].toLocaleUpperCase() as 'NO' | 'VOL';
  const canonicalBase = `${scheme}.${padOrder(order)}`;
  return {
    scheme,
    order,
    key: qualifier ? `${scheme}:${padOrder(order)}:${stableSpecialKey(qualifier)}` : `${scheme}:${padOrder(order)}`,
    canonicalLabel: qualifier ? `${canonicalBase} ${qualifier}` : canonicalBase,
    rawLabel,
    qualifier,
    start,
    end,
    style: 'explicit'
  };
}

function specialMatch(value: string): ParsedCostuanNumbering | null {
  const match = /(?:^|[^A-Za-z0-9])((?:NO|VOL)\s*增刊\s*[A-Za-z]*\s*\d*)/iu.exec(value);
  if (!match) return null;
  const rawLabel = match[1].trim();
  const stable = stableSpecialKey(rawLabel);
  if (!stable) return null;
  const start = (match.index ?? 0) + match[0].indexOf(match[1]);
  return {
    scheme: 'SPECIAL',
    order: null,
    key: `SPECIAL:${stable}`,
    canonicalLabel: rawLabel.normalize('NFKC').replace(/\s+/gu, ''),
    rawLabel,
    qualifier: null,
    start,
    end: start + match[1].length,
    style: 'special'
  };
}

function legacyNumericMatch(value: string): ParsedCostuanNumbering | null {
  const dotted = /^(\d{3})\.\s*(?=[^\d\s./\\-])/u.exec(value);
  const leading = /^(\d{3,4})(?=[^\d.\/-])/u.exec(value);
  const implicit = /(?:^|[\s_\-–—])(\d{3,4})(?=\s|[《【\[(])/u.exec(value);
  const match = dotted ?? leading ?? implicit;
  if (!match) return null;
  const order = Number(match[1]);
  if (!Number.isInteger(order) || order < 0) return null;
  const start = (match.index ?? 0) + match[0].lastIndexOf(match[1]);
  return {
    scheme: 'NO',
    order,
    key: `NO:${padOrder(order)}`,
    canonicalLabel: `NO.${padOrder(order)}`,
    rawLabel: match[1],
    qualifier: null,
    start,
    end: dotted ? match[0].length : start + match[1].length,
    style: !dotted && leading ? 'leading' : 'implicit'
  };
}

export function parseCostuanNumbering(value: string): ParsedCostuanNumbering | null {
  const normalized = String(value ?? '')
    .normalize('NFKC')
    .replace(/\u00a0/gu, ' ');
  const range = parseCostuanNumberRange(normalized);
  if (range) return { scheme: range.scheme, order: null, key: range.key,
    canonicalLabel: range.canonicalLabel, rawLabel: range.rawLabel, qualifier: null,
    start: range.start, end: range.end, style: 'explicit', range };
  // The creator-prefixed collection number wins over publisher Vol./No. in the title.
  const named = matchNamedCostuanNumberPrefix(normalized);
  if (named) {
    const order = Number(named.rawLabel);
    // Use the selected outer token, not an earlier numeric suffix in the name.
    return { ...named, scheme: 'NO', order, key: `NO:${padOrder(order)}`, canonicalLabel: `NO.${padOrder(order)}`, qualifier: null, style: 'implicit' };
  }
  return explicitMatch(normalized) ?? specialMatch(normalized) ?? legacyNumericMatch(normalized);
}

export function parseCostuanCollectionCreator(title: string): string | null {
  const normalized = String(title ?? '').normalize('NFKC').trim();
  // Some collections put the category after the count, not after the creator.
  // Match that complete shape before the legacy prefix; never consume [Cosplay]
  // and everything before it as a creator identity.
  const postfix = normalized.match(/^([^\[\]【】]+?)\s*写真图片包合集\s*[\[【]\d+\s*套[^\]】]*[\]】]\s*[\[【]COS(?:PLAY)?[\]】]\s*[\[【]持续更新[\]】]$/iu);
  if (postfix) return postfix[1].trim();
  const prefix = normalized.match(/^([^\[\]【】]+?)\s*COS(?:PLAY)?(?=\s|写真)/iu);
  if (prefix) return prefix[1].trim();
  const photo = normalized.match(/^([^\[\]【】]+?)\s*写真图片(?:包)?合集\s*\[\d+\s*套[^\]]*\]\s*\[持续更新\]$/u);
  return photo?.[1]?.trim() || null;
}

/** Source-adapter evidence only. verificationKey verifies an already scoped
 * Costuan directory/file pair; it is deliberately NOT the shared exactKey and
 * must never assign a local Work or establish fulfillment on its own. */
export function parseCostuanVerificationTitle(
  value: string,
  stripNumbering = true,
  creatorNames: readonly string[] = []
): ParsedWorkTitle & { readonly verificationKey: string } {
  const normalized = String(value ?? '')
    .normalize('NFKC')
    .replace(/\u00a0/gu, ' ')
    // Costuan has used both spellings for the same hosiery title. This is a
    // deterministic glyph normalization, not creator-specific fuzzy matching.
    .replace(/咝/gu, '丝')
    // Preserve the raw title separately while correcting a known literal
    // platform typo for source-directory verification (not exact work identity).
    .replace(/自怕/gu, '自拍')
    .replace(/\s*[\[【][^\]】]+[\]】]\s*$/u, '')
    .trim();
  const numbering = parseCostuanNumbering(normalized);
  const title = numbering && stripNumbering ? normalized.slice(numbering.end) : normalized;
  const verificationKey = title
    .toLocaleLowerCase()
    .replace(/^[\s_\-–—:：]+/u, '')
    .replace(/[\s_\-–—:：·・.《》【】[\]()（）?!？!]+/gu, '');
  return { ...parseWorkTitle(String(value ?? ''), creatorNames), verificationKey };
}

/** Legacy source-adapter API. Do not use this key for local Work identity. */
export function normalizeCostuanTitle(value: string, stripNumbering = true): string {
  return parseCostuanVerificationTitle(value, stripNumbering).verificationKey;
}

function stripCreatorPrefix(value: string, creatorNames: string[]): string {
  const names = creatorNames
    .map(name => normalizeCostuanTitle(name))
    .filter(Boolean)
    .sort((left, right) => right.length - left.length);
  for (const name of names) {
    if (value.startsWith(name)) return value.slice(name.length);
  }
  return value;
}

/** Compatibility evidence inside an already identified Costuan source scope,
 * never an identity decision for a local Work. Includes lossy containment. */
export function areCostuanTitlesCompatible(
  localTitle: string,
  remoteTitle: string,
  creatorNames: string[] = []
): boolean {
  const local = stripCreatorPrefix(normalizeCostuanTitle(localTitle), creatorNames);
  // Source titles are usually already labels: an embedded Vol.47 is content,
  // not a second collection number. Still accept explicit numbered headers.
  const remoteNumbering = parseCostuanNumbering(remoteTitle.normalize('NFKC'));
  const prefix = remoteNumbering ? remoteTitle.normalize('NFKC').slice(0, remoteNumbering.start).trim().replace(/[\s_\-–—]+$/u, '') : '';
  const numberedHeader = !prefix || creatorNames.some(name => name.normalize('NFKC').trim().toLocaleLowerCase() === prefix.toLocaleLowerCase());
  const remote = stripCreatorPrefix(normalizeCostuanTitle(remoteTitle, numberedHeader), creatorNames);
  if (!local || !remote) return false;
  return local === remote || local.includes(remote) || remote.includes(local);
}
