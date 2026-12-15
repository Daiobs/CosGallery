import { foldCjkAndHomophones } from '../services/upstream/upstream-title-normalizer.js';

export const WORK_TAG_NAMESPACES = ['ip', 'character', 'costume', 'theme', 'general'] as const;
export type WorkTagNamespace = (typeof WORK_TAG_NAMESPACES)[number];

export const WORK_TAG_MATCH_MODES = ['auto', 'requires_ip', 'search_only'] as const;
export type WorkTagMatchMode = (typeof WORK_TAG_MATCH_MODES)[number];

export const WORK_TAG_SOURCES = ['manual', 'rule_title', 'sidecar'] as const;
export type WorkTagSource = (typeof WORK_TAG_SOURCES)[number];

export const WORK_TAG_STATUSES = ['active', 'rejected'] as const;
export type WorkTagStatus = (typeof WORK_TAG_STATUSES)[number];

export const WORK_TAG_NAMESPACE_ORDER: Readonly<Record<WorkTagNamespace, number>> = {
  ip: 0,
  character: 1,
  costume: 2,
  theme: 3,
  general: 4
};

const EXPLICIT_SLUG_PATTERN = /^[a-z]+:[a-z0-9][a-z0-9-]{0,79}$/;
const ASCII_ONLY_DISPLAY_PATTERN = /^[\x20-\x7e]+$/;

export function isWorkTagNamespace(value: string): value is WorkTagNamespace {
  return (WORK_TAG_NAMESPACES as readonly string[]).includes(value);
}

/**
 * Normalizes a tag display name or alias for duplicate detection and search matching:
 * NFKC + CJK/homophone folding + whitespace collapsing + ASCII lowercase.
 */
export function normalizeWorkTagText(raw: string): string {
  return foldCjkAndHomophones(raw)
    .trim()
    .replace(/\s+/gu, ' ')
    .toLowerCase();
}

/**
 * Validates an explicit custom slug (`<namespace>:<ascii-kebab>`).
 */
export function normalizeExplicitWorkTagSlug(
  namespace: WorkTagNamespace,
  rawSlug: string
): string | null {
  const trimmed = rawSlug.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }
  const candidate = trimmed.includes(':') ? trimmed : `${namespace}:${trimmed}`;
  if (!EXPLICIT_SLUG_PATTERN.test(candidate)) {
    return null;
  }
  if (!candidate.startsWith(`${namespace}:`)) {
    return null;
  }
  return candidate;
}

/**
 * Derives an ASCII kebab-case slug ONLY when the display name is purely ASCII
 * and yields a non-empty alphanumeric token; returns null for CJK / non-ASCII names
 * so callers assign a collision-free CJK-safe `<namespace>:t<id>` slug.
 */
export function deriveAsciiWorkTagSlug(
  namespace: WorkTagNamespace,
  displayName: string
): string | null {
  const normalized = displayName.normalize('NFKC').trim();
  if (!normalized || !ASCII_ONLY_DISPLAY_PATTERN.test(normalized)) {
    return null;
  }
  const kebab = normalized
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
  if (!kebab || /^[0-9]+$/.test(kebab)) {
    return null;
  }
  const slug = `${namespace}:${kebab}`;
  return EXPLICIT_SLUG_PATTERN.test(slug) ? slug : null;
}

export function buildFallbackWorkTagSlug(namespace: WorkTagNamespace, id: number): string {
  return `${namespace}:t${id}`;
}
