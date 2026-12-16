import type {
  SmartCollectionFilter,
  SmartCollectionSummary,
  WorkDiscoveryFilters,
  WorkTagDefinitionSummary
} from '../types/api';

export function hasActiveSmartCollectionFilter(filter: SmartCollectionFilter): boolean {
  return Boolean(
    (filter.tagAll && filter.tagAll.length > 0) ||
      (filter.tagAny && filter.tagAny.length > 0) ||
      (filter.tagExclude && filter.tagExclude.length > 0) ||
      (filter.creatorIds && filter.creatorIds.length > 0) ||
      (filter.creatorGalleryLabels && filter.creatorGalleryLabels.length > 0) ||
      filter.contentRating !== undefined ||
      filter.hasVideo !== undefined ||
      filter.creatorPreference !== undefined
  );
}

export function cleanSmartCollectionFilter(filter: SmartCollectionFilter): SmartCollectionFilter {
  const next: SmartCollectionFilter = {};
  if (filter.tagAll?.length) next.tagAll = [...new Set(filter.tagAll)].sort((a, b) => a - b);
  if (filter.tagAny?.length) next.tagAny = [...new Set(filter.tagAny)].sort((a, b) => a - b);
  if (filter.tagExclude?.length) next.tagExclude = [...new Set(filter.tagExclude)].sort((a, b) => a - b);
  if (filter.creatorIds?.length) next.creatorIds = [...new Set(filter.creatorIds)].sort((a, b) => a - b);
  if (filter.creatorGalleryLabels?.length) next.creatorGalleryLabels = [...new Set(filter.creatorGalleryLabels)];
  if (filter.contentRating) next.contentRating = filter.contentRating;
  if (typeof filter.hasVideo === 'boolean') next.hasVideo = filter.hasVideo;
  if (filter.creatorPreference) next.creatorPreference = filter.creatorPreference;
  if (filter.sortBy && filter.sortBy !== 'newest') next.sortBy = filter.sortBy;
  return next;
}

export function buildSmartCollectionFilterFromExplore(
  filters: WorkDiscoveryFilters,
  tagsBySlug: ReadonlyMap<string, WorkTagDefinitionSummary>,
  isAdmin: boolean
): {
  filter: SmartCollectionFilter;
  suggestedName: string;
  unresolvedIncludeSlugs: string[];
  unresolvedExcludeSlugs: string[];
} {
  const resolveBySlug = (slug: string): WorkTagDefinitionSummary | undefined => {
    const exact = tagsBySlug.get(slug);
    if (exact) return exact;
    const lowered = slug.trim().toLowerCase();
    return lowered !== slug ? tagsBySlug.get(lowered) : undefined;
  };

  const tagAllIds: number[] = [];
  const nameParts: string[] = [];
  const unresolvedIncludeSlugs: string[] = [];

  for (const slug of filters.tags ?? []) {
    const def = resolveBySlug(slug);
    if (def) {
      tagAllIds.push(def.id);
      if (nameParts.length < 2) nameParts.push(def.displayName);
    } else {
      unresolvedIncludeSlugs.push(slug);
    }
  }

  const tagExcludeIds: number[] = [];
  const unresolvedExcludeSlugs: string[] = [];
  for (const slug of filters.tagExclude ?? []) {
    const def = resolveBySlug(slug);
    if (def) {
      tagExcludeIds.push(def.id);
    } else {
      unresolvedExcludeSlugs.push(slug);
    }
  }

  const filter = cleanSmartCollectionFilter({
    ...(tagAllIds.length > 0 ? { tagAll: tagAllIds } : {}),
    ...(tagExcludeIds.length > 0 ? { tagExclude: tagExcludeIds } : {}),
    ...(filters.label?.length ? { creatorGalleryLabels: [...filters.label] } : {}),
    ...(filters.rating ? { contentRating: filters.rating } : {}),
    ...(filters.hasVideo === true ? { hasVideo: true } : {}),
    ...(isAdmin && filters.preference ? { creatorPreference: filters.preference } : {}),
    ...(filters.sort && filters.sort !== 'newest' ? { sortBy: filters.sort } : {})
  });

  if (nameParts.length === 0 && filters.rating) {
    nameParts.push(filters.rating);
  }
  if (nameParts.length === 0 && filters.label?.length) {
    nameParts.push(filters.label[0]!);
  }
  if (filters.hasVideo && nameParts.length < 2) {
    nameParts.push('Video');
  }

  return {
    filter,
    suggestedName: nameParts.join(' · ').slice(0, 80),
    unresolvedIncludeSlugs,
    unresolvedExcludeSlugs
  };
}

export function buildExploreQueryFromSmartCollection(
  collection: SmartCollectionSummary
): Record<string, string> | null {
  const { filter, resolvedTags } = collection;
  if (
    collection.emptyRule ||
    (filter.tagAny && filter.tagAny.length > 0) ||
    (filter.creatorIds && filter.creatorIds.length > 0) ||
    filter.hasVideo === false
  ) {
    return null;
  }

  const tagById = new Map(resolvedTags.map((tag) => [tag.id, tag]));
  const query: Record<string, string> = {};

  if (filter.tagAll?.length) {
    const slugs = filter.tagAll.map((id) => tagById.get(id)?.slug).filter((slug): slug is string => Boolean(slug));
    if (slugs.length !== filter.tagAll.length) {
      return null;
    }
    query.tags = slugs.join(',');
  }

  if (filter.tagExclude?.length) {
    const slugs = filter.tagExclude.map((id) => tagById.get(id)?.slug).filter((slug): slug is string => Boolean(slug));
    if (slugs.length !== filter.tagExclude.length) {
      return null;
    }
    query.tagExclude = slugs.join(',');
  }

  if (filter.creatorGalleryLabels?.length) {
    query.label = filter.creatorGalleryLabels.join(',');
  }
  if (filter.contentRating) {
    query.rating = filter.contentRating;
  }
  if (filter.hasVideo === true) {
    query.hasVideo = '1';
  }
  if (filter.creatorPreference) {
    query.preference = filter.creatorPreference;
  }
  if (filter.sortBy && filter.sortBy !== 'newest') {
    query.sort = filter.sortBy;
  }

  return Object.keys(query).length > 0 ? query : null;
}
