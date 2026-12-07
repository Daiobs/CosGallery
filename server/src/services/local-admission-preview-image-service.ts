import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { assertPathInsideLocalIngestRoot } from '../utils/local-ingest-paths.js';
import {
  baselineAdvertisementRuleMatcher,
  isKnownAdvertisementImage,
  type AdvertisementRuleMatcher
} from '../utils/local-advertisements.js';
import type { AdmissionManifestEntry } from '../utils/admission-structure.js';

export class WaitingPreviewImageError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
    this.name = 'WaitingPreviewImageError';
  }
}

export interface AdmissionPreviewSample {
  relativePath: string;
  branch: string | null;
  size: number;
  url: string;
}

export interface AdmissionPreviewSamples {
  cover: AdmissionPreviewSample | null;
  rootSamples: AdmissionPreviewSample[];
  branchSamples: Record<string, AdmissionPreviewSample[]>;
  totalSampled: number;
}

const MAX_PREVIEW_SOURCE_BYTES = 64 * 1024 * 1024;
const MAX_PREVIEW_INPUT_PIXELS = 100_000_000;
const MIN_PREVIEW_WIDTH = 120;
const MAX_PREVIEW_WIDTH = 480;
const DEFAULT_PREVIEW_WIDTH = 320;
const MAX_CONCURRENT_PREVIEW_RENDERS = 3;
const MAX_QUEUED_PREVIEW_RENDERS = 48;
const MAX_ROOT_SAMPLES = 4;
const MAX_BRANCH_GROUPS = 6;
const MAX_SAMPLES_PER_BRANCH = 2;

let activePreviewRenders = 0;
const renderWaitQueue: Array<() => void> = [];
const inflightPreviewRenders = new Map<string, Promise<Buffer>>();

async function withPreviewRenderSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activePreviewRenders >= MAX_CONCURRENT_PREVIEW_RENDERS) {
    if (renderWaitQueue.length >= MAX_QUEUED_PREVIEW_RENDERS) {
      throw new WaitingPreviewImageError('预览渲染队列繁忙，请稍候重试', 429);
    }
    await new Promise<void>((resolve) => renderWaitQueue.push(resolve));
  }
  activePreviewRenders += 1;
  try {
    return await task();
  } finally {
    activePreviewRenders -= 1;
    const next = renderWaitQueue.shift();
    if (next) next();
  }
}

export function normalizeManifestRelativePath(raw: string): string {
  const normalized = raw.replaceAll('\\', '/').trim();
  if (!normalized || normalized.startsWith('/') || normalized.endsWith('/')) {
    throw new WaitingPreviewImageError('无效的图片相对路径', 400);
  }
  const parts = normalized.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[:\x00-\x1f]/u.test(part))) {
    throw new WaitingPreviewImageError('图片相对路径包含非法字符或越界段', 400);
  }
  return normalized;
}

export function buildWaitingPreviewImageUrl(
  batchId: string,
  itemKey: string,
  relativePath: string,
  width = DEFAULT_PREVIEW_WIDTH
): string {
  const safeWidth = clampPreviewWidth(width);
  const normalized = relativePath.replaceAll('\\', '/');
  return `/api/admin/local-admission/batches/${encodeURIComponent(batchId)}/items/${encodeURIComponent(itemKey)}/preview-image?path=${encodeURIComponent(normalized)}&w=${safeWidth}`;
}

export function clampPreviewWidth(width?: number): number {
  if (typeof width !== 'number' || !Number.isFinite(width)) return DEFAULT_PREVIEW_WIDTH;
  return Math.max(MIN_PREVIEW_WIDTH, Math.min(MAX_PREVIEW_WIDTH, Math.round(width)));
}

/**
 * Zero-I/O manifest sampler: picks a small, deterministic set of representative feature images
 * (cover + root samples + per-branch samples) for lazy on-demand review without touching disk.
 */
export function buildAdmissionPreviewSamples(
  batchId: string,
  itemKey: string,
  manifest: readonly AdmissionManifestEntry[],
  adMatcher: AdvertisementRuleMatcher = baselineAdvertisementRuleMatcher
): AdmissionPreviewSamples {
  const rootImages: AdmissionManifestEntry[] = [];
  const branchImages = new Map<string, AdmissionManifestEntry[]>();
  const fallbackAdImages: AdmissionManifestEntry[] = [];

  for (const entry of manifest) {
    if (entry.kind !== 'image') continue;
    const normalized = entry.relativePath.replaceAll('\\', '/');
    const parts = normalized.split('/').filter(Boolean);
    if (parts.length === 0) continue;
    if (isKnownAdvertisementImage(normalized, { fileSize: entry.size, matcher: adMatcher })) {
      if (fallbackAdImages.length < 2) fallbackAdImages.push({ ...entry, relativePath: normalized });
      continue;
    }
    if (parts.length === 1) {
      rootImages.push({ ...entry, relativePath: normalized });
    } else {
      const branch = parts[0]!;
      const list = branchImages.get(branch);
      if (list) list.push({ ...entry, relativePath: normalized });
      else branchImages.set(branch, [{ ...entry, relativePath: normalized }]);
    }
  }

  const byName = (a: AdmissionManifestEntry, b: AdmissionManifestEntry) =>
    a.relativePath.localeCompare(b.relativePath, 'zh-Hans-CN');
  rootImages.sort(byName);
  const sortedBranches = [...branchImages.entries()].sort(([a], [b]) => a.localeCompare(b, 'zh-Hans-CN'));
  for (const [, list] of sortedBranches) list.sort(byName);

  const toSample = (entry: AdmissionManifestEntry, branch: string | null): AdmissionPreviewSample => ({
    relativePath: entry.relativePath,
    branch,
    size: entry.size,
    url: buildWaitingPreviewImageUrl(batchId, itemKey, entry.relativePath, DEFAULT_PREVIEW_WIDTH)
  });

  const rootSamples = rootImages.slice(0, MAX_ROOT_SAMPLES).map((entry) => toSample(entry, null));
  const branchSamples: Record<string, AdmissionPreviewSample[]> = {};
  let totalSampled = rootSamples.length;
  for (const [branch, list] of sortedBranches.slice(0, MAX_BRANCH_GROUPS)) {
    const picked = list.slice(0, MAX_SAMPLES_PER_BRANCH).map((entry) => toSample(entry, branch));
    if (picked.length > 0) {
      branchSamples[branch] = picked;
      totalSampled += picked.length;
    }
  }

  let cover: AdmissionPreviewSample | null = rootSamples[0] ?? null;
  if (!cover) {
    for (const list of Object.values(branchSamples)) {
      if (list[0]) {
        cover = list[0];
        break;
      }
    }
  }
  if (!cover && fallbackAdImages[0]) {
    const rel = fallbackAdImages[0].relativePath;
    const parts = rel.split('/');
    cover = toSample(fallbackAdImages[0], parts.length > 1 ? parts[0]! : null);
    totalSampled = Math.max(totalSampled, 1);
  }

  return { cover, rootSamples, branchSamples, totalSampled };
}

async function assertRealNonSymlinkDirectory(targetPath: string, errorMessage: string): Promise<string> {
  if (!path.isAbsolute(targetPath)) {
    throw new WaitingPreviewImageError(errorMessage, 400);
  }
  let cursor = path.resolve(targetPath);
  for (;;) {
    let stat;
    try {
      stat = await fs.lstat(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new WaitingPreviewImageError('等待区源目录已不存在，请刷新草稿范围', 404);
      }
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new WaitingPreviewImageError('目录链接或重解析点不能用于等待区只读预览', 403);
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return path.resolve(targetPath);
}

async function assertSafeWaitingImageFile(
  waitingRoot: string,
  inputRoot: string,
  sourceRelativePath: string,
  relativePath: string
): Promise<{ filePath: string; size: number; mtimeMs: number }> {
  const safeWaitingRoot = await assertRealNonSymlinkDirectory(waitingRoot, '等待区根目录无效');
  const safeInputRoot = await assertRealNonSymlinkDirectory(inputRoot, '等待区博主目录无效');
  try {
    await assertPathInsideLocalIngestRoot(safeWaitingRoot, safeInputRoot, { allowRoot: false, directChild: true });
  } catch {
    throw new WaitingPreviewImageError('等待区博主目录超出允许范围', 403);
  }

  const safeSourceName = normalizeManifestRelativePath(sourceRelativePath);
  if (safeSourceName.includes('/')) {
    throw new WaitingPreviewImageError('作品源目录路径不合法', 400);
  }
  const itemRoot = path.join(safeInputRoot, safeSourceName);
  const safeItemRoot = await assertRealNonSymlinkDirectory(itemRoot, '等待区作品目录无效');
  try {
    await assertPathInsideLocalIngestRoot(safeInputRoot, safeItemRoot, { allowRoot: false, directChild: true });
  } catch {
    throw new WaitingPreviewImageError('作品目录超出博主等待区边界', 403);
  }

  const normalizedRel = normalizeManifestRelativePath(relativePath);
  const segments = normalizedRel.split('/');
  let current = safeItemRoot;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]!);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new WaitingPreviewImageError('等待区源图片已不存在', 404);
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new WaitingPreviewImageError('禁止通过符号链接或重解析点读取预览图片', 403);
    }
    const isLeaf = i === segments.length - 1;
    if (!isLeaf && !stat.isDirectory()) {
      throw new WaitingPreviewImageError('预览路径包含非目录中间节点', 403);
    }
    if (isLeaf) {
      if (!stat.isFile()) {
        throw new WaitingPreviewImageError('预览目标不是常规图片文件', 403);
      }
      try {
        await assertPathInsideLocalIngestRoot(safeItemRoot, current, { allowRoot: false });
      } catch {
        throw new WaitingPreviewImageError('预览目标超出当前作品目录边界', 403);
      }
      if (stat.size <= 0) {
        throw new WaitingPreviewImageError('源图片文件为空，无法生成只读预览', 422);
      }
      if (stat.size > MAX_PREVIEW_SOURCE_BYTES) {
        throw new WaitingPreviewImageError('源图片超过 64 MiB 只读预览上限', 413);
      }
      return { filePath: current, size: stat.size, mtimeMs: stat.mtimeMs };
    }
  }
  throw new WaitingPreviewImageError('无法定位等待区预览图片', 404);
}

async function readValidatedImageBuffer(filePath: string): Promise<Buffer> {
  // Open read-only with O_NOFOLLOW (where supported) and close handle immediately after reading
  // so libvips never retains OS file handles on Windows waiting-area directories before admit moves.
  const flags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new WaitingPreviewImageError('等待区源图片已不存在', 404);
    }
    if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM') {
      throw new WaitingPreviewImageError('禁止通过符号链接或受限目标读取预览图片', 403);
    }
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new WaitingPreviewImageError('预览目标不是常规图片文件', 403);
    }
    if (stat.size <= 0) {
      throw new WaitingPreviewImageError('源图片文件为空，无法生成只读预览', 422);
    }
    if (stat.size > MAX_PREVIEW_SOURCE_BYTES) {
      throw new WaitingPreviewImageError('源图片超过 64 MiB 只读预览上限', 413);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * Strictly read-only, manifest-allowlisted, in-memory WebP thumbnail renderer for waiting-area files.
 * Never writes to waitingRoot, galleryRoot, or thumbnails/previews directories.
 */
export async function renderWaitingPreviewImage(options: {
  batchId: string;
  itemKey: string;
  waitingRoot: string;
  inputRoot: string;
  sourceRelativePath: string;
  manifest: readonly AdmissionManifestEntry[];
  relativePath: string;
  width?: number;
}): Promise<Buffer> {
  const normalizedRel = normalizeManifestRelativePath(options.relativePath);
  const manifestEntry = options.manifest.find(
    (entry) => entry.kind === 'image' && entry.relativePath.replaceAll('\\', '/') === normalizedRel
  );
  if (!manifestEntry) {
    throw new WaitingPreviewImageError('请求的预览图片不在当前草稿清单白名单中', 404);
  }

  const width = clampPreviewWidth(options.width);
  const { filePath, size, mtimeMs } = await assertSafeWaitingImageFile(
    options.waitingRoot,
    options.inputRoot,
    options.sourceRelativePath,
    normalizedRel
  );

  const singleflightKey = `${options.batchId}:${options.itemKey}:${normalizedRel}:${width}:${size}:${Math.round(mtimeMs)}`;
  const existing = inflightPreviewRenders.get(singleflightKey);
  if (existing) return existing;

  const task = withPreviewRenderSlot(async () => {
    const sourceBuffer = await readValidatedImageBuffer(filePath);
    try {
      return await sharp(sourceBuffer, {
        failOn: 'none',
        limitInputPixels: MAX_PREVIEW_INPUT_PIXELS
      })
        .rotate()
        .resize({
          width,
          height: width * 2,
          fit: 'inside',
          withoutEnlargement: true
        })
        .webp({ quality: 72, effort: 2 })
        .toBuffer();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (/pixel limit|exceeds/i.test(detail)) {
        throw new WaitingPreviewImageError('图片像素尺寸超出只读预览安全上限', 413);
      }
      throw new WaitingPreviewImageError('无法解码该等待区图片用于预览', 422);
    }
  });

  inflightPreviewRenders.set(singleflightKey, task);
  try {
    return await task;
  } finally {
    if (inflightPreviewRenders.get(singleflightKey) === task) {
      inflightPreviewRenders.delete(singleflightKey);
    }
  }
}
