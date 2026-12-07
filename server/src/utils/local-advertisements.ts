import { createHash } from 'node:crypto';
import path from 'node:path';
import { SUPPORTED_IMAGE_EXTENSIONS } from './image-utils.js';

/**
 * User-confirmed built-in image advertisement baseline.
 * Exact basenames only — never wildcards, regexes, or directory-level rules.
 * Recognition never deletes files or rewrites an already confirmed admission plan.
 */
export const BUILTIN_ADVERTISEMENT_IMAGE_NAMES = [
  '492.jpg',
  '009-01.jpg',
  '252.jpg',
  '252.png',
  '101.1.jpg',
  '3211.jpg',
  '扫码获取更多列表网红COS作品写真.png'
] as const;

export type AdvertisementRuleMatchMode = 'filename_size' | 'filename_only';

export interface AdvertisementRuleSpec {
  id?: number;
  filename: string;
  normalizedFilename: string;
  matchMode: AdvertisementRuleMatchMode;
  fileSize: number | null;
  isBuiltin: boolean;
  isEnabled: boolean;
}

export interface AdvertisementRuleMatcher {
  readonly signature: string;
  readonly activeRules: readonly AdvertisementRuleSpec[];
  readonly historicalRules: readonly AdvertisementRuleSpec[];
  isActiveAdvertisementImage(relativePath: string, fileSize?: number): boolean;
  isHistoricalOrActiveAdvertisementImage(relativePath: string, fileSize?: number): boolean;
  isActiveAdvertisementCandidate(entry: { relativePath: string; kind: string; size?: number }): boolean;
  isHistoricalOrActiveAdvertisementCandidate(entry: { relativePath: string; kind: string; size?: number }): boolean;
}

export function extractAdvertisementBasename(relativePath: string): string {
  return relativePath.split(/[\\/]/).at(-1) ?? '';
}

export function normalizeAdvertisementFilename(filename: string): string {
  return filename.trim().toLowerCase();
}

/**
 * Detects generic/numeric image basenames (e.g. 001.jpg, 492.jpg, 009-01.jpg, IMG_001.jpg, DSC0012.jpg, p1.png)
 * where filename-only matching carries high risk of colliding with genuine feature photos.
 */
export function isRiskyGenericImageFilename(filename: string): boolean {
  const base = extractAdvertisementBasename(filename).trim();
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length).normalize('NFKC').trim();
  if (!stem) return true;
  if (/^(?:img|dsc|pic|photo|image|screenshot|p|page|no|set)?[\s._-]*\d+(?:[\s._-]+\d+)*$/iu.test(stem)) {
    return true;
  }
  if (/^(?:cover|thumb|thumbnail|preview|index|main|folder|default)$/iu.test(stem)) {
    return true;
  }
  // Very short alphanumeric stems (<= 3 chars like "1a.jpg", "ab.png") are also collision-prone.
  if (stem.length <= 3 && /^[a-z0-9._-]+$/iu.test(stem)) {
    return true;
  }
  return false;
}

/**
 * Strictly validates that a rule targets a single exact supported image basename
 * (no path separators, no traversal, no wildcards/regex syntax, no control chars).
 */
export function validateAdvertisementRuleFilename(raw: string): { filename: string; normalizedFilename: string } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 255) {
    throw new Error('广告文件名不能为空且长度不得超过 255 个字符');
  }
  if (trimmed === '.' || trimmed === '..') {
    throw new Error('广告文件名不能为相对路径占位符');
  }
  if (/[\\/:\x00-\x1f]/u.test(trimmed)) {
    throw new Error('仅支持精确单文件名，禁止包含路径分隔符或控制字符');
  }
  if (/[*?[\]{}()^$|+]/u.test(trimmed)) {
    throw new Error('不支持通配符或正则表达式，请填写精确图片文件名');
  }
  const ext = path.extname(trimmed).toLowerCase();
  if (!SUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
    throw new Error('仅支持常见图片后缀（.jpg / .jpeg / .png / .webp / .gif / .avif）；TXT / URL 附件已自动识别');
  }
  return { filename: trimmed, normalizedFilename: normalizeAdvertisementFilename(trimmed) };
}

class IndexedRuleSet {
  private readonly filenameOnly = new Set<string>();
  private readonly filenameAndSize = new Map<string, Set<number>>();

  constructor(rules: readonly AdvertisementRuleSpec[]) {
    for (const rule of rules) {
      if (rule.matchMode === 'filename_only') {
        this.filenameOnly.add(rule.normalizedFilename);
      } else if (rule.matchMode === 'filename_size' && rule.fileSize != null && rule.fileSize > 0) {
        let sizes = this.filenameAndSize.get(rule.normalizedFilename);
        if (!sizes) {
          sizes = new Set<number>();
          this.filenameAndSize.set(rule.normalizedFilename, sizes);
        }
        sizes.add(rule.fileSize);
      }
    }
  }

  matches(relativePath: string, fileSize?: number): boolean {
    const normalized = normalizeAdvertisementFilename(extractAdvertisementBasename(relativePath));
    if (!normalized) return false;
    if (this.filenameOnly.has(normalized)) return true;
    if (fileSize !== undefined && Number.isFinite(fileSize)) {
      const sizes = this.filenameAndSize.get(normalized);
      if (sizes?.has(fileSize)) return true;
    }
    return false;
  }
}

export function createAdvertisementRuleMatcher(allRules: readonly AdvertisementRuleSpec[]): AdvertisementRuleMatcher {
  const activeRules = allRules.filter((rule) => rule.isEnabled);
  const historicalRules = [...allRules];
  const activeIndex = new IndexedRuleSet(activeRules);
  const historicalIndex = new IndexedRuleSet(historicalRules);

  const signaturePayload = activeRules
    .map((r) => [r.normalizedFilename, r.matchMode, r.fileSize ?? null])
    .sort((a, b) => {
      const fa = String(a[0]);
      const fb = String(b[0]);
      if (fa !== fb) return fa < fb ? -1 : 1;
      const ma = String(a[1]);
      const mb = String(b[1]);
      if (ma !== mb) return ma < mb ? -1 : 1;
      return Number(a[2] ?? -1) - Number(b[2] ?? -1);
    });
  const signature = createHash('sha256')
    .update(JSON.stringify(['v6', signaturePayload]))
    .digest('hex')
    .slice(0, 16);

  const isTextOrUrl = (entry: { relativePath: string; kind: string }) =>
    entry.kind === 'other' && /\.(txt|url)$/i.test(entry.relativePath);

  return {
    signature,
    activeRules,
    historicalRules,
    isActiveAdvertisementImage: (relativePath: string, fileSize?: number) => activeIndex.matches(relativePath, fileSize),
    isHistoricalOrActiveAdvertisementImage: (relativePath: string, fileSize?: number) =>
      historicalIndex.matches(relativePath, fileSize),
    isActiveAdvertisementCandidate: (entry) =>
      isTextOrUrl(entry) || (entry.kind === 'image' && activeIndex.matches(entry.relativePath, entry.size)),
    isHistoricalOrActiveAdvertisementCandidate: (entry) =>
      isTextOrUrl(entry) || (entry.kind === 'image' && historicalIndex.matches(entry.relativePath, entry.size))
  };
}

const baselineRules: readonly AdvertisementRuleSpec[] = BUILTIN_ADVERTISEMENT_IMAGE_NAMES.map((filename) => ({
  filename,
  normalizedFilename: normalizeAdvertisementFilename(filename),
  matchMode: 'filename_only' as const,
  fileSize: null,
  isBuiltin: true,
  isEnabled: true
}));

export const baselineAdvertisementRuleMatcher: AdvertisementRuleMatcher = createAdvertisementRuleMatcher(baselineRules);

export function isKnownAdvertisementImage(
  relativePath: string,
  options?: { fileSize?: number; matcher?: AdvertisementRuleMatcher; includeHistorical?: boolean }
): boolean {
  const matcher = options?.matcher ?? baselineAdvertisementRuleMatcher;
  return options?.includeHistorical
    ? matcher.isHistoricalOrActiveAdvertisementImage(relativePath, options?.fileSize)
    : matcher.isActiveAdvertisementImage(relativePath, options?.fileSize);
}

export function isAdmissionAdvertisementCandidate(
  entry: { relativePath: string; kind: string; size?: number },
  matcher: AdvertisementRuleMatcher = baselineAdvertisementRuleMatcher,
  options?: { includeHistorical?: boolean }
): boolean {
  return options?.includeHistorical
    ? matcher.isHistoricalOrActiveAdvertisementCandidate(entry)
    : matcher.isActiveAdvertisementCandidate(entry);
}
