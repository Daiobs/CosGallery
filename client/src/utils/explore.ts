import type { FeedItem, FolderSummary } from '../types/api';

const RECENT_ACTIVITY_WINDOW_MS = 1000 * 60 * 60 * 24 * 60;

interface IndexedFolderSearchEntry {
  name: string;
  slug: string;
  breadcrumb: string;
  folderPath: string;
  canonicalName: string;
  canonicalNameIdentity: string;
  aliases: string[];
  aliasIdentities: string[];
  haystack: string;
}

const folderSearchIndexCache = new WeakMap<FolderSummary, IndexedFolderSearchEntry>();

function getIndexedFolderSearchEntry(folder: FolderSummary): IndexedFolderSearchEntry {
  const cached = folderSearchIndexCache.get(folder);
  if (cached) {
    return cached;
  }
  const name = normalizeText(folder.name);
  const slug = normalizeText(folder.slug);
  const breadcrumb = normalizeText(folder.breadcrumb ?? '');
  const folderPath = normalizeText(folder.folderPath);
  const canonicalName = normalizeText(folder.canonicalCreatorName ?? '');
  const canonicalNameIdentity = normalizeIdentityText(folder.canonicalCreatorName ?? '');
  const aliases = (folder.creatorAliases ?? []).map(normalizeText).filter(Boolean);
  const aliasIdentities = (folder.creatorAliases ?? []).map(normalizeIdentityText).filter(Boolean);
  const haystack = `${name} ${slug} ${breadcrumb} ${folderPath} ${canonicalName} ${aliases.join(' ')}`.trim();
  const entry: IndexedFolderSearchEntry = {
    name,
    slug,
    breadcrumb,
    folderPath,
    canonicalName,
    canonicalNameIdentity,
    aliases,
    aliasIdentities,
    haystack
  };
  folderSearchIndexCache.set(folder, entry);
  return entry;
}

export function rankExploreItems(
  items: FeedItem[],
  folders: FolderSummary[],
  likedCountByFolder: Map<string, number>,
  recentOpenedFolderSlugs: string[],
  lastOpenedFolderSlug: string | null,
  now = Date.now()
): FeedItem[] {
  if (items.length <= 1) {
    return items;
  }

  const folderBySlug = new Map(folders.map((folder) => [folder.slug, folder] as const));
  const recentOrder = new Map(recentOpenedFolderSlugs.map((slug, index) => [slug, index] as const));

  const scored = items.map((item) => ({
    item,
    score: getExploreItemScore(item, folderBySlug, likedCountByFolder, recentOrder, lastOpenedFolderSlug, now)
  }));
  scored.sort((left, right) => {
    const scoreComparison = compareNumbers(right.score, left.score);
    if (scoreComparison !== 0) {
      return scoreComparison;
    }

    return compareNumbers(right.item.sortTimestamp, left.item.sortTimestamp) || compareNumbers(right.item.id, left.item.id);
  });
  return scored.map((entry) => entry.item);
}

export function searchFolders(folders: FolderSummary[], query: string): FolderSummary[] {
  const normalizedQuery = normalizeText(query);
  if (normalizedQuery.length === 0) {
    return [];
  }

  const normalizedQueryIdentity = normalizeIdentityText(query);
  const queryTokens = normalizedQuery.split(' ').filter(Boolean);
  const tokenIdentities = queryTokens.map(normalizeIdentityText);
  const now = Date.now();
  const matches: Array<{ folder: FolderSummary; score: number }> = [];

  for (const folder of folders) {
    const {
      name,
      slug,
      breadcrumb,
      folderPath,
      canonicalName,
      canonicalNameIdentity,
      aliases,
      aliasIdentities,
      haystack
    } = getIndexedFolderSearchEntry(folder);

    let allTokensMatch = true;
    for (let i = 0; i < queryTokens.length; i += 1) {
      const token = queryTokens[i]!;
      if (haystack.includes(token)) {
        continue;
      }

      const tokenIdentity = tokenIdentities[i]!;
      if (
        tokenIdentity.length === 0 ||
        !(
          (canonicalNameIdentity.length > 0 && canonicalNameIdentity.includes(tokenIdentity)) ||
          aliasIdentities.some((aliasIdentity) => aliasIdentity.includes(tokenIdentity))
        )
      ) {
        allTokensMatch = false;
        break;
      }
    }

    if (!allTokensMatch) {
      continue;
    }

    let score = 0;

    if (canonicalName.length > 0) {
      if (
        canonicalName === normalizedQuery ||
        (normalizedQueryIdentity.length > 0 && canonicalNameIdentity === normalizedQueryIdentity)
      ) {
        score += 125;
      } else if (
        canonicalName.startsWith(normalizedQuery) ||
        (normalizedQueryIdentity.length > 0 && canonicalNameIdentity.startsWith(normalizedQueryIdentity))
      ) {
        score += 68;
      } else if (
        canonicalName.includes(normalizedQuery) ||
        (normalizedQueryIdentity.length > 0 && canonicalNameIdentity.includes(normalizedQueryIdentity))
      ) {
        score += 44;
      }
    }

    if (aliases.length > 0 || aliasIdentities.length > 0) {
      let bestAliasScore = 0;
      for (const alias of aliases) {
        if (alias === normalizedQuery) {
          bestAliasScore = Math.max(bestAliasScore, 82);
        } else if (alias.startsWith(normalizedQuery)) {
          bestAliasScore = Math.max(bestAliasScore, 44);
        } else if (alias.includes(normalizedQuery)) {
          bestAliasScore = Math.max(bestAliasScore, 28);
        }
      }
      if (normalizedQueryIdentity.length > 0) {
        for (const aliasIdentity of aliasIdentities) {
          if (aliasIdentity === normalizedQueryIdentity) {
            bestAliasScore = Math.max(bestAliasScore, 82);
          } else if (aliasIdentity.startsWith(normalizedQueryIdentity)) {
            bestAliasScore = Math.max(bestAliasScore, 44);
          } else if (aliasIdentity.includes(normalizedQueryIdentity)) {
            bestAliasScore = Math.max(bestAliasScore, 28);
          }
        }
      }
      score += bestAliasScore;
    }

    if (name === normalizedQuery) {
      score += 90;
    } else if (name.startsWith(normalizedQuery)) {
      score += 48;
    } else if (name.includes(normalizedQuery)) {
      score += 32;
    }

    if (slug === normalizedQuery) {
      score += 42;
    } else if (slug.startsWith(normalizedQuery)) {
      score += 24;
    } else if (slug.includes(normalizedQuery)) {
      score += 16;
    }

    if (breadcrumb.includes(normalizedQuery)) {
      score += 12;
    }

    if (folderPath.includes(normalizedQuery)) {
      score += 10;
    }

    for (let i = 0; i < queryTokens.length; i += 1) {
      const token = queryTokens[i]!;
      const tokenIdentity = tokenIdentities[i]!;

      if (
        canonicalName.startsWith(token) ||
        (tokenIdentity.length > 0 && canonicalNameIdentity.startsWith(tokenIdentity))
      ) {
        score += 12;
      } else if (
        canonicalName.includes(token) ||
        (tokenIdentity.length > 0 && canonicalNameIdentity.includes(tokenIdentity))
      ) {
        score += 6;
      }

      if (
        aliases.some((alias) => alias.startsWith(token)) ||
        (tokenIdentity.length > 0 && aliasIdentities.some((aliasIdentity) => aliasIdentity.startsWith(tokenIdentity)))
      ) {
        score += 8;
      } else if (
        aliases.some((alias) => alias.includes(token)) ||
        (tokenIdentity.length > 0 && aliasIdentities.some((aliasIdentity) => aliasIdentity.includes(tokenIdentity)))
      ) {
        score += 4;
      }

      if (name.startsWith(token)) {
        score += 10;
      } else if (name.includes(token)) {
        score += 5;
      }

      if (slug.startsWith(token)) {
        score += 6;
      }
    }

    score += normalizeLogarithmicValue(folder.imageCount, 50) * 6;
    score += getRecentActivityScore(folder.latestImageMtimeMs, now) * 4;

    matches.push({ folder, score });
  }

  return matches
    .sort((left, right) => {
      const scoreComparison = compareNumbers(right.score, left.score);
      if (scoreComparison !== 0) {
        return scoreComparison;
      }

      const imageCountComparison = compareNumbers(right.folder.imageCount, left.folder.imageCount);
      if (imageCountComparison !== 0) {
        return imageCountComparison;
      }

      const recentComparison = compareNumbers(right.folder.latestImageMtimeMs ?? 0, left.folder.latestImageMtimeMs ?? 0);
      if (recentComparison !== 0) {
        return recentComparison;
      }

      return left.folder.name.localeCompare(right.folder.name, undefined, { sensitivity: 'base' });
    })
    .map((entry) => entry.folder);
}

export function findMatchedFolderAlias(
  folder: FolderSummary,
  query: string,
  excludedNames: ReadonlyArray<string | null | undefined> = []
): string | null {
  const aliases = folder.creatorAliases ?? [];
  if (aliases.length === 0) {
    return null;
  }

  const normalizedQuery = normalizeText(query);
  if (normalizedQuery.length === 0) {
    return null;
  }

  const queryTokens = normalizedQuery.split(' ').filter(Boolean);
  const excludedSet = new Set(
    excludedNames
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .map((value) => normalizeText(value))
  );

  for (const rawAlias of aliases) {
    const trimmedAlias = rawAlias.trim();
    if (trimmedAlias.length === 0) {
      continue;
    }

    const normalizedAlias = normalizeText(trimmedAlias);
    if (excludedSet.has(normalizedAlias)) {
      continue;
    }

    const aliasIdentity = normalizeIdentityText(trimmedAlias);
    const matched = queryTokens.some((token) => {
      if (normalizedAlias.includes(token)) {
        return true;
      }
      const tokenIdentity = normalizeIdentityText(token);
      return tokenIdentity.length > 0 && aliasIdentity.includes(tokenIdentity);
    });

    if (matched) {
      return trimmedAlias;
    }
  }

  return null;
}

function getExploreItemScore(
  item: FeedItem,
  folderBySlug: Map<string, FolderSummary>,
  likedCountByFolder: Map<string, number>,
  recentOrder: Map<string, number>,
  lastOpenedFolderSlug: string | null,
  now: number
): number {
  const folder = folderBySlug.get(item.folderSlug);
  const recentOrderIndex = recentOrder.get(item.folderSlug);
  const recentOpenBoost =
    typeof recentOrderIndex === 'number' ? Math.max(0, 1 - recentOrderIndex / Math.max(1, recentOrder.size)) : 0;
  const lastOpenedBoost = lastOpenedFolderSlug === item.folderSlug ? 1 : 0;
  const folderRecencyScore = getRecentActivityScore(folder?.latestImageMtimeMs ?? item.sortTimestamp, now);
  const likeScore = normalizeLogarithmicValue(likedCountByFolder.get(item.folderSlug) ?? 0, 8);
  const imageVolumeScore = normalizeLogarithmicValue(folder?.imageCount ?? 0, 40);
  const contentFreshnessScore = getRecentActivityScore(item.sortTimestamp, now);

  return (
    folderRecencyScore * 0.33 +
    contentFreshnessScore * 0.24 +
    likeScore * 0.2 +
    imageVolumeScore * 0.11 +
    recentOpenBoost * 0.08 +
    lastOpenedBoost * 0.04 +
    getItemJitter(item.id) * 0.01
  );
}

function getRecentActivityScore(timestampMs: number | null | undefined, now: number): number {
  if (!timestampMs) {
    return 0;
  }

  const ageMs = Math.max(0, now - timestampMs);
  return Math.max(0, 1 - ageMs / RECENT_ACTIVITY_WINDOW_MS);
}

function normalizeLogarithmicValue(value: number, cap: number): number {
  if (value <= 0) {
    return 0;
  }

  return Math.min(1, Math.log(value + 1) / Math.log(cap));
}

function normalizeText(value: string): string {
  return value.trim().toLocaleLowerCase().replace(/\s+/g, ' ');
}

function normalizeIdentityText(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/[\s_\-@·・.]+/gu, '');
}

function getItemJitter(id: number): number {
  let state = id >>> 0;
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;

  return (state >>> 0) / 4294967295;
}

function compareNumbers(left: number, right: number): number {
  if (left === right) {
    return 0;
  }

  return left > right ? 1 : -1;
}
