import {
  baselineAdvertisementRuleMatcher,
  isAdmissionAdvertisementCandidate,
  isKnownAdvertisementImage,
  type AdvertisementRuleMatcher
} from './local-advertisements.js';

export interface AdmissionManifestEntry {
  relativePath: string;
  kind: 'directory' | 'image' | 'video' | 'other';
  size: number;
}

export interface AdmissionStructureBranch {
  name: string;
  images: number;
  adImages: number;
  videos: number;
  other: number;
  archives: number;
  bytes: number;
  maxDepth: number;
  nestedSubdirs: number;
}

export type AdmissionStructureLayout =
  | 'flat'
  | 'root_images_single_video_dir'
  | 'single_media_subdir'
  | 'multi_branch'
  | 'deep_nested'
  | 'mixed_levels'
  | 'nested_archives'
  | 'ads_only';

export interface AdmissionStructureSummary {
  layout: AdmissionStructureLayout;
  root: {
    images: number;
    adImages: number;
    videos: number;
    other: number;
    archives: number;
    bytes: number;
  };
  branches: AdmissionStructureBranch[];
  totalBranches: number;
  branchesTruncated?: boolean;
  maxDepth: number;
  nestedArchiveCount: number;
}

export interface AdmissionStructureAnalysis {
  warnings: string[];
  structureSummary: AdmissionStructureSummary;
  netImages: number;
  adImages: number;
  adOther: number;
  adBytes: number;
  netBytes: number;
}

/**
 * Strict allowlist of conventional single video subdirectory names (e.g. V, Video, Videos, 视频, 花絮).
 * Never matches ambiguous names like Part2, Bonus, Extra, or generic series numbers.
 */
const REGULAR_VIDEO_SUBDIR_PATTERN =
  /^(?:v|vid|video|videos|视频|短片|花絮|视频花絮|正片视频|mp4|mov)(?:[\s_-]*(?:\(\d+[vV]?\)|\[\d+[vV]?\]|\d+[vV]?))?$/iu;

const NESTED_ARCHIVE_EXT_PATTERN = /\.(?:zip|rar|7z|tar|tgz|gz|bz2|xz|cbr|cbz)$/i;
const MAX_REPORTED_BRANCHES = 20;

export function isRegularVideoSubdirectoryName(name: string): boolean {
  const normalized = name.normalize('NFKC').trim();
  if (!normalized) return false;
  return REGULAR_VIDEO_SUBDIR_PATTERN.test(normalized);
}

export function isNestedArchiveEntry(entry: Pick<AdmissionManifestEntry, 'relativePath' | 'kind'>): boolean {
  return entry.kind === 'other' && NESTED_ARCHIVE_EXT_PATTERN.test(entry.relativePath);
}

/**
 * Zero-I/O structural & ad-vs-feature analysis over an already-inventoried manifest.
 * Preserves original directory hierarchy semantics: never splits or merges directories.
 */
export function analyzeAdmissionStructure(
  manifest: readonly AdmissionManifestEntry[],
  adMatcher: AdvertisementRuleMatcher = baselineAdvertisementRuleMatcher
): AdmissionStructureAnalysis {
  const root = { images: 0, adImages: 0, videos: 0, other: 0, archives: 0, bytes: 0 };
  const branchMap = new Map<string, AdmissionStructureBranch>();
  const mediaDepthByBranch = new Map<string, number>();
  let maxDepth = 1;
  let nestedArchiveCount = 0;
  let adImages = 0;
  let adOther = 0;
  let adBytes = 0;
  let totalNetImages = 0;
  let totalVideos = 0;
  let totalBytes = 0;

  const ensureBranch = (name: string): AdmissionStructureBranch => {
    let branch = branchMap.get(name);
    if (!branch) {
      branch = {
        name,
        images: 0,
        adImages: 0,
        videos: 0,
        other: 0,
        archives: 0,
        bytes: 0,
        maxDepth: 1,
        nestedSubdirs: 0
      };
      branchMap.set(name, branch);
    }
    return branch;
  };

  for (const entry of manifest) {
    const normalizedPath = entry.relativePath.replaceAll('\\', '/');
    const parts = normalizedPath.split('/').filter(Boolean);
    if (parts.length === 0) continue;

    if (entry.kind === 'directory') {
      const branch = ensureBranch(parts[0]!);
      if (parts.length >= 2) {
        branch.nestedSubdirs += 1;
        branch.maxDepth = Math.max(branch.maxDepth, parts.length);
      }
      continue;
    }

    const size = Number.isFinite(entry.size) ? Math.max(0, entry.size) : 0;
    totalBytes += size;
    const isAdImage =
      entry.kind === 'image' && isKnownAdvertisementImage(normalizedPath, { fileSize: size, matcher: adMatcher });
    const isAdCandidate = isAdmissionAdvertisementCandidate({ ...entry, size }, adMatcher);
    const isArchive = isNestedArchiveEntry(entry);

    if (isAdImage) {
      adImages += 1;
      adBytes += size;
    } else if (isAdCandidate) {
      adOther += 1;
      adBytes += size;
    }

    if (isArchive) {
      nestedArchiveCount += 1;
    }

    const isFeatureMedia = (entry.kind === 'image' && !isAdImage) || entry.kind === 'video';
    if (entry.kind === 'image' && !isAdImage) totalNetImages += 1;
    if (entry.kind === 'video') totalVideos += 1;

    if (parts.length === 1) {
      root.bytes += size;
      if (isAdImage) root.adImages += 1;
      else if (entry.kind === 'image') root.images += 1;
      else if (entry.kind === 'video') root.videos += 1;
      else {
        root.other += 1;
        if (isArchive) root.archives += 1;
      }
    } else {
      const depth = parts.length;
      if (isFeatureMedia || isArchive) {
        maxDepth = Math.max(maxDepth, depth);
      }
      const branch = ensureBranch(parts[0]!);
      branch.bytes += size;
      if (isFeatureMedia || isArchive) {
        branch.maxDepth = Math.max(branch.maxDepth, depth);
      }
      if (isFeatureMedia) {
        mediaDepthByBranch.set(branch.name, Math.max(mediaDepthByBranch.get(branch.name) ?? 1, depth));
      }
      if (isAdImage) branch.adImages += 1;
      else if (entry.kind === 'image') branch.images += 1;
      else if (entry.kind === 'video') branch.videos += 1;
      else {
        branch.other += 1;
        if (isArchive) branch.archives += 1;
      }
    }
  }

  const allBranches = [...branchMap.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  const mediaBranches = allBranches.filter((b) => b.images > 0 || b.videos > 0);
  const hasDeepMedia = mediaBranches.some((b) => (mediaDepthByBranch.get(b.name) ?? 1) > 2);

  const rootHasImages = root.images > 0;
  const rootHasVideos = root.videos > 0;
  const rootHasMedia = rootHasImages || rootHasVideos;

  const isStandardRootImagesSingleVideoSubdir =
    rootHasImages &&
    !rootHasVideos &&
    mediaBranches.length === 1 &&
    mediaBranches[0]!.images === 0 &&
    mediaBranches[0]!.videos > 0 &&
    (mediaDepthByBranch.get(mediaBranches[0]!.name) ?? 1) === 2 &&
    mediaBranches[0]!.nestedSubdirs === 0 &&
    nestedArchiveCount === 0 &&
    isRegularVideoSubdirectoryName(mediaBranches[0]!.name);

  const hasMixedLevelMedia =
    rootHasMedia &&
    mediaBranches.some(
      (b) => (b.images > 0 && !rootHasImages) || (b.videos > 0 && !rootHasVideos)
    );

  const warnings: string[] = [];
  if (totalNetImages === 0 && totalVideos === 0 && adImages > 0) {
    warnings.push('去除已知广告图片后没有正片媒体，请核对是否为空壳或仅广告目录。');
  }
  if (mediaBranches.length > 1) {
    warnings.push(`包含 ${mediaBranches.length} 个有媒体的一级分支，可能是多套合集；请确认作品边界后再选择整套接纳。`);
  }
  if (hasDeepMedia) {
    warnings.push('存在多层媒体子目录；这里只保留结构，不会自动按子目录拆分作品。');
  }
  if (hasMixedLevelMedia && !isStandardRootImagesSingleVideoSubdir) {
    warnings.push('图片和视频分布在不同层级，请确认是否属于同一套。');
  }
  if (nestedArchiveCount > 0) {
    warnings.push(`目录内包含 ${nestedArchiveCount} 个未解压压缩包，本页不会自动解压；请先确认是否需要解压后再入库。`);
  }

  let layout: AdmissionStructureLayout = 'flat';
  if (totalNetImages === 0 && totalVideos === 0 && adImages > 0) {
    layout = 'ads_only';
  } else if (nestedArchiveCount > 0) {
    layout = 'nested_archives';
  } else if (mediaBranches.length > 1) {
    layout = 'multi_branch';
  } else if (hasDeepMedia) {
    layout = 'deep_nested';
  } else if (isStandardRootImagesSingleVideoSubdir) {
    layout = 'root_images_single_video_dir';
  } else if (hasMixedLevelMedia) {
    layout = 'mixed_levels';
  } else if (mediaBranches.length === 1) {
    layout = 'single_media_subdir';
  }

  const reportedBranches = allBranches.slice(0, MAX_REPORTED_BRANCHES);
  const structureSummary: AdmissionStructureSummary = {
    layout,
    root,
    branches: reportedBranches,
    totalBranches: allBranches.length,
    ...(allBranches.length > MAX_REPORTED_BRANCHES ? { branchesTruncated: true } : {}),
    maxDepth,
    nestedArchiveCount
  };

  return {
    warnings,
    structureSummary,
    netImages: totalNetImages,
    adImages,
    adOther,
    adBytes,
    netBytes: Math.max(0, totalBytes - adBytes)
  };
}
