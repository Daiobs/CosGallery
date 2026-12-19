import { log } from '../log-service.js';
import type {
  UpstreamAdapterExecutionContext,
  UpstreamFetchIndexResult,
  UpstreamFetchPostsResult,
  UpstreamFullPost,
  UpstreamIndexPost,
  UpstreamSourceAdapter
} from './upstream-adapter.js';
import {
  buildMirrorPostUrl,
  executeWithMirrorFailover,
  extractPostIdFromHtmlPath,
  fetchBoundedUpstreamText,
  formatCanonicalPostCollectionId,
  normalizeMirrorDomain,
  UpstreamNetworkError
} from './upstream-network.js';
import {
  buildSafeModifiedAfterIso,
  compareValidGmtTimestamps,
  decodeHtmlEntities,
  isValidGmtTimestamp,
  normalizeGmtTimestamp,
  parseGmtTimestampMs,
  type ParsedCollectionTitleIdentity,
  type ParsedUpstreamCollection
} from './upstream-parser-shared.js';

export interface WpCategoryItem {
  id: number;
  slug: string;
  count?: number;
}

export interface WpPostListItem {
  id: number;
  modified_gmt: string;
  categories?: number[];
  title?: { rendered?: string };
  content?: { rendered?: string };
}

const INDEX_PAGE_SIZE = 100;
const MAX_INDEX_PAGES = 10;
const MAX_CATEGORY_PAGES = 5;
const INCLUDE_BATCH_SIZE = 20;
const MAX_MODIFIED_PAGES = 5;

function parseJsonArray<T>(text: string, label: string): T[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UpstreamNetworkError(`上游 ${label} 返回非法的 JSON 响应。`, 'HTTP_ERROR', 502);
  }
  if (!Array.isArray(parsed)) {
    throw new UpstreamNetworkError(`上游 ${label} 返回结构非数组。`, 'HTTP_ERROR', 502);
  }
  return parsed as T[];
}

/**
 * Reusable zero-cookie, SSRF-guarded WordPress REST v2 upstream adapter base class.
 * Subclasses declare site metadata, staging automation capability, and site-specific
 * title/content parsing while inheriting bounded mirror failover and two-stage incremental polling.
 */
export abstract class WordPressJsonUpstreamAdapterBase implements UpstreamSourceAdapter {
  abstract readonly source: string;
  abstract readonly adapterKind: string;
  abstract readonly defaultDisplayName: string;
  abstract readonly defaultCategorySlugs: readonly string[];
  abstract readonly defaultExcludedCategoryIds: readonly number[];
  /** Unadapted sources default to false until Phase 4 extension support is verified. */
  readonly supportsAutomatedStaging: boolean = false;

  abstract parseCollectionContent(
    post: UpstreamFullPost,
    creatorNames?: readonly string[]
  ): ParsedUpstreamCollection;

  abstract parseIndexCreatorNames(title: string): ParsedCollectionTitleIdentity;

  protected allowedHostSet(ctx: UpstreamAdapterExecutionContext): Set<string> {
    return new Set(ctx.config.mirrorDomains.map((d) => normalizeMirrorDomain(d)));
  }

  protected async fetchWpJson<T>(
    ctx: UpstreamAdapterExecutionContext,
    domain: string,
    apiPath: string,
    maxBytes: number,
    label: string
  ): Promise<{ items: T[]; totalPages: number | null }> {
    const url = `https://${domain}${apiPath}`;
    const response = await fetchBoundedUpstreamText(url, {
      allowedHostnames: this.allowedHostSet(ctx),
      fetchImpl: ctx.fetchImpl,
      dnsLookupImpl: ctx.dnsLookupImpl,
      signal: ctx.signal,
      timeoutMs: ctx.timeoutMs,
      maxBytes
    });
    const items = parseJsonArray<T>(response.bodyText, label);
    const rawHeader = response.headers.get('x-wp-totalpages');
    const parsedHeader = rawHeader !== null && rawHeader.trim().length > 0 ? Number(rawHeader.trim()) : Number.NaN;
    const totalPages = Number.isInteger(parsedHeader) && parsedHeader >= 1 ? parsedHeader : null;
    return { items, totalPages };
  }

  protected isWpInvalidPageError(error: unknown): boolean {
    return (
      error instanceof UpstreamNetworkError &&
      error.upstreamStatus === 400 &&
      error.upstreamErrorCode === 'rest_post_invalid_page_number'
    );
  }

  async fetchIndex(ctx: UpstreamAdapterExecutionContext): Promise<UpstreamFetchIndexResult> {
    const configuredSlugs = [...new Set(ctx.config.categorySlugs.map((s) => s.trim().toLowerCase()).filter(Boolean))];
    const requestedSlugs =
      configuredSlugs.length > 0
        ? configuredSlugs
        : [...new Set(this.defaultCategorySlugs.map((s) => s.trim().toLowerCase()).filter(Boolean))];
    const requestedSlugSet = new Set(requestedSlugs);
    const excludedCatSet = new Set(ctx.config.excludedCategoryIds);

    const { result, domain } = await executeWithMirrorFailover(
      ctx.config.mirrorDomains,
      ctx.config.activeDomain,
      async (candidateDomain) => {
        const matchedCatIdSet = new Set<number>();
        const matchedSlugSet = new Set<string>();
        let pagesFetched = 0;
        let categoriesTruncated = false;
        let reportedCategoryTotalPages: number | null = null;

        if (requestedSlugs.length > 0) {
          for (let catPage = 1; catPage <= MAX_CATEGORY_PAGES; catPage += 1) {
            const pageSuffix = catPage === 1 ? '' : `&page=${catPage}`;
            let catRes: { items: WpCategoryItem[]; totalPages: number | null };
            try {
              catRes = await this.fetchWpJson<WpCategoryItem>(
                ctx,
                candidateDomain,
                `/wp-json/wp/v2/categories?per_page=100${pageSuffix}&_fields=id,slug,count`,
                512 * 1024,
                catPage === 1 ? 'categories' : `categories-page-${catPage}`
              );
            } catch (error) {
              if (catPage > 1 && this.isWpInvalidPageError(error)) {
                break;
              }
              throw error;
            }
            pagesFetched += 1;
            if (catRes.totalPages !== null) {
              reportedCategoryTotalPages = catRes.totalPages;
            }
            for (const c of catRes.items) {
              if (!Number.isSafeInteger(c.id) || c.id <= 0) continue;
              const slugLower = String(c.slug ?? '').trim().toLowerCase();
              if (slugLower && requestedSlugSet.has(slugLower) && !excludedCatSet.has(c.id)) {
                matchedCatIdSet.add(c.id);
                matchedSlugSet.add(slugLower);
              }
            }
            if (matchedSlugSet.size >= requestedSlugSet.size || catRes.items.length === 0) {
              break;
            }
            if (catRes.totalPages !== null) {
              if (catPage >= catRes.totalPages) {
                break;
              }
              if (catPage === MAX_CATEGORY_PAGES && catRes.totalPages > MAX_CATEGORY_PAGES) {
                categoriesTruncated = true;
                break;
              }
            } else {
              if (catRes.items.length < 100) {
                break;
              }
              if (catPage === MAX_CATEGORY_PAGES) {
                categoriesTruncated = true;
                break;
              }
            }
          }

          // Fail closed when category slugs were configured/required but NONE matched on the remote site:
          // never fall back to fetching unfiltered site-wide posts (e.g. 5,800+ single-set posts).
          if (matchedCatIdSet.size === 0) {
            throw new UpstreamNetworkError(
              `上游站点未匹配到任何已配置分类（${requestedSlugs.join(', ')}），已中止拉取全站文章，请检查分类 Slug 设置。`,
              'CATEGORY_NOT_FOUND',
              422
            );
          }
        }

        const unmatchedCategorySlugs = requestedSlugs.filter((slug) => !matchedSlugSet.has(slug));
        const matchedCatIds = [...matchedCatIdSet].sort((a, b) => a - b);
        const deduped = new Map<number, UpstreamIndexPost>();
        const catQuery = matchedCatIds.length ? `&categories=${matchedCatIds.join(',')}` : '';
        let indexTruncated = false;
        let reportedIndexTotalPages: number | null = null;

        for (let page = 1; page <= MAX_INDEX_PAGES; page += 1) {
          let postRes: { items: WpPostListItem[]; totalPages: number | null };
          try {
            postRes = await this.fetchWpJson<WpPostListItem>(
              ctx,
              candidateDomain,
              `/wp-json/wp/v2/posts?per_page=${INDEX_PAGE_SIZE}&page=${page}${catQuery}&_fields=id,modified_gmt,categories,title`,
              2 * 1024 * 1024,
              `index-page-${page}`
            );
          } catch (error) {
            if (page > 1 && this.isWpInvalidPageError(error)) {
              break;
            }
            throw error;
          }
          pagesFetched += 1;
          if (postRes.totalPages !== null) {
            reportedIndexTotalPages = postRes.totalPages;
          }

          for (const raw of postRes.items) {
            if (!Number.isSafeInteger(raw.id) || raw.id <= 0) continue;
            const cats = Array.isArray(raw.categories) ? raw.categories.filter((n) => Number.isInteger(n)) : [];
            if (cats.some((c) => excludedCatSet.has(c))) continue;
            if (deduped.has(raw.id)) continue;
            const title = decodeHtmlEntities(raw.title?.rendered ?? '').trim();
            if (!title) continue;
            deduped.set(raw.id, {
              wpPostId: raw.id,
              sourceCollectionId: formatCanonicalPostCollectionId(raw.id),
              modifiedGmt: normalizeGmtTimestamp(raw.modified_gmt),
              categories: cats,
              title,
              parsedIdentity: this.parseIndexCreatorNames(title)
            });
          }

          if (postRes.items.length === 0) {
            break;
          }
          if (postRes.totalPages !== null) {
            if (page >= postRes.totalPages) {
              break;
            }
            if (page === MAX_INDEX_PAGES && postRes.totalPages > MAX_INDEX_PAGES) {
              indexTruncated = true;
              break;
            }
          } else {
            if (postRes.items.length < INDEX_PAGE_SIZE) {
              break;
            }
            if (page === MAX_INDEX_PAGES) {
              indexTruncated = true;
              break;
            }
          }
        }

        return {
          items: [...deduped.values()].sort((a, b) => b.wpPostId - a.wpPostId),
          pagesFetched,
          indexTruncated,
          categoriesTruncated,
          unmatchedCategorySlugs,
          reportedIndexTotalPages,
          reportedCategoryTotalPages
        };
      }
    );

    if (result.categoriesTruncated) {
      log.warn(
        `Upstream category discovery truncated at ${MAX_CATEGORY_PAGES} pages`,
        `source=${this.source} domain=${domain} reportedTotalPages=${result.reportedCategoryTotalPages ?? 'unknown'} unmatchedSlugs=${result.unmatchedCategorySlugs.join(',') || 'none'}`
      );
    }
    if (result.indexTruncated) {
      log.warn(
        `Upstream post index truncated at ${MAX_INDEX_PAGES} pages`,
        `source=${this.source} domain=${domain} fetchedPosts=${result.items.length} reportedTotalPages=${result.reportedIndexTotalPages ?? 'unknown'}`
      );
    }

    return {
      items: result.items,
      resolvedDomain: domain,
      pagesFetched: result.pagesFetched,
      indexTruncated: result.indexTruncated,
      categoriesTruncated: result.categoriesTruncated,
      unmatchedCategorySlugs: result.unmatchedCategorySlugs,
      reportedIndexTotalPages: result.reportedIndexTotalPages,
      reportedCategoryTotalPages: result.reportedCategoryTotalPages
    };
  }

  async fetchModifiedPosts(
    ctx: UpstreamAdapterExecutionContext,
    options: {
      cursorModifiedGmt: string | null;
      includePostIds?: readonly number[];
      subscribedPostModifiedMap?: ReadonlyMap<number, string | null>;
      captureSiteWatermark?: boolean;
    }
  ): Promise<UpstreamFetchPostsResult> {
    const excludedCatSet = new Set(ctx.config.excludedCategoryIds);

    const { result, domain } = await executeWithMirrorFailover(
      ctx.config.mirrorDomains,
      ctx.config.activeDomain,
      async (candidateDomain) => {
        const postsById = new Map<number, UpstreamFullPost>();
        let stageAMaxModifiedGmt: string | null = null;
        let siteWatermarkModifiedGmt: string | null = null;
        let pagesFetched = 0;

        const updateStageAMaxModified = (modifiedGmt: string) => {
          if (!isValidGmtTimestamp(modifiedGmt)) return;
          if (!stageAMaxModifiedGmt) {
            stageAMaxModifiedGmt = modifiedGmt;
            return;
          }
          const cmp = compareValidGmtTimestamps(modifiedGmt, stageAMaxModifiedGmt);
          if (cmp !== null && cmp > 0) {
            stageAMaxModifiedGmt = modifiedGmt;
          }
        };

        const updateSiteWatermark = (modifiedGmt: string) => {
          if (!isValidGmtTimestamp(modifiedGmt)) return;
          if (!siteWatermarkModifiedGmt) {
            siteWatermarkModifiedGmt = modifiedGmt;
            return;
          }
          const cmp = compareValidGmtTimestamps(modifiedGmt, siteWatermarkModifiedGmt);
          if (cmp !== null && cmp > 0) {
            siteWatermarkModifiedGmt = modifiedGmt;
          }
        };

        const recordPost = (raw: WpPostListItem) => {
          if (!Number.isSafeInteger(raw.id) || raw.id <= 0) return;
          const cats = Array.isArray(raw.categories) ? raw.categories.filter((n) => Number.isInteger(n)) : [];
          if (cats.some((c) => excludedCatSet.has(c))) return;
          const modifiedGmt = normalizeGmtTimestamp(raw.modified_gmt);
          postsById.set(raw.id, {
            wpPostId: raw.id,
            sourceCollectionId: formatCanonicalPostCollectionId(raw.id),
            modifiedGmt,
            categories: cats,
            title: decodeHtmlEntities(raw.title?.rendered ?? '').trim(),
            contentHtml: String(raw.content?.rendered ?? '')
          });
        };

        const fullFetchIdSet = new Set<number>(
          (options.includePostIds ?? []).filter((n) => Number.isSafeInteger(n) && n > 0)
        );
        const discoveredPostIdSet = new Set<number>();
        const stageAModifiedByPostId = new Map<number, { iso: string; ms: number }>();
        let incrementalTruncated = false;

        if (options.cursorModifiedGmt) {
          const safeAfterIso = buildSafeModifiedAfterIso(options.cursorModifiedGmt, 60);
          for (let page = 1; page <= MAX_MODIFIED_PAGES; page += 1) {
            let res: { items: WpPostListItem[]; totalPages: number | null };
            try {
              res = await this.fetchWpJson<WpPostListItem>(
                ctx,
                candidateDomain,
                `/wp-json/wp/v2/posts?modified_after=${encodeURIComponent(safeAfterIso)}&orderby=modified&order=desc&per_page=100&page=${page}&_fields=id,modified_gmt,categories`,
                2 * 1024 * 1024,
                `modified-headers-page-${page}`
              );
            } catch (error) {
              if (page > 1 && this.isWpInvalidPageError(error)) {
                break;
              }
              throw error;
            }
            pagesFetched += 1;
            for (const raw of res.items) {
              if (!Number.isSafeInteger(raw.id) || raw.id <= 0) continue;
              const modifiedGmt = normalizeGmtTimestamp(raw.modified_gmt);
              const rawMs = parseGmtTimestampMs(modifiedGmt);
              updateStageAMaxModified(modifiedGmt);
              const cats = Array.isArray(raw.categories) ? raw.categories.filter((n) => Number.isInteger(n)) : [];
              if (cats.some((c) => excludedCatSet.has(c))) continue;

              if (options.subscribedPostModifiedMap) {
                if (!options.subscribedPostModifiedMap.has(raw.id)) {
                  continue;
                }
                const knownModified = options.subscribedPostModifiedMap.get(raw.id);
                const knownMs = parseGmtTimestampMs(knownModified);
                if (knownMs !== null && rawMs !== null && knownMs === rawMs) {
                  continue;
                }
              }
              discoveredPostIdSet.add(raw.id);
              fullFetchIdSet.add(raw.id);
              // R78-04: Retain strictly valid Stage A list timestamps in memory for this run only.
              // Empty/malformed timestamps are ignored here so they NEVER trigger false-stale cursor loops.
              if (rawMs !== null) {
                const prev = stageAModifiedByPostId.get(raw.id);
                if (!prev || rawMs > prev.ms) {
                  stageAModifiedByPostId.set(raw.id, { iso: modifiedGmt, ms: rawMs });
                }
              }
            }
            if (res.totalPages !== null) {
              if (page >= res.totalPages) {
                break;
              }
              if (page === MAX_MODIFIED_PAGES && res.totalPages > MAX_MODIFIED_PAGES) {
                incrementalTruncated = true;
                break;
              }
            } else {
              if (res.items.length < 100) {
                break;
              }
              if (page === MAX_MODIFIED_PAGES) {
                incrementalTruncated = true;
                break;
              }
            }
          }
        } else if (options.captureSiteWatermark) {
          const headRes = await this.fetchWpJson<WpPostListItem>(
            ctx,
            candidateDomain,
            '/wp-json/wp/v2/posts?per_page=1&orderby=modified&order=desc&_fields=id,modified_gmt',
            256 * 1024,
            'latest-modified-watermark'
          );
          pagesFetched += 1;
          for (const raw of headRes.items) {
            if (!Number.isSafeInteger(raw.id) || raw.id <= 0) continue;
            updateSiteWatermark(normalizeGmtTimestamp(raw.modified_gmt));
          }
        }

        const fullFetchIds = [...fullFetchIdSet];
        for (let i = 0; i < fullFetchIds.length; i += INCLUDE_BATCH_SIZE) {
          const chunk = fullFetchIds.slice(i, i + INCLUDE_BATCH_SIZE);
          const res = await this.fetchWpJson<WpPostListItem>(
            ctx,
            candidateDomain,
            `/wp-json/wp/v2/posts?include=${chunk.join(',')}&per_page=${chunk.length}&_fields=id,modified_gmt,categories,title,content`,
            5 * 1024 * 1024,
            'targeted-posts'
          );
          pagesFetched += 1;
          for (const raw of res.items) recordPost(raw);
        }

        const missingFullPostIds = fullFetchIds.filter((id) => !postsById.has(id));
        const discoveredPostIds = [...discoveredPostIdSet];
        const staleFullPostIds: number[] = [];
        const stageAObservedModifiedGmtByPostId: Record<number, string> = {};
        for (const [postId, stageAInfo] of stageAModifiedByPostId.entries()) {
          stageAObservedModifiedGmtByPostId[postId] = stageAInfo.iso;
          const detailPost = postsById.get(postId);
          if (!detailPost) continue;
          const detailMs = parseGmtTimestampMs(detailPost.modifiedGmt);
          if (detailMs === null) continue;
          const knownLocalMs = parseGmtTimestampMs(options.subscribedPostModifiedMap?.get(postId));
          if (detailMs < stageAInfo.ms && (knownLocalMs === null || knownLocalMs < stageAInfo.ms)) {
            staleFullPostIds.push(postId);
          }
        }

        const isComplete = !incrementalTruncated && missingFullPostIds.length === 0 && staleFullPostIds.length === 0;
        const maxModifiedGmt = options.cursorModifiedGmt
          ? stageAMaxModifiedGmt
          : options.captureSiteWatermark
            ? siteWatermarkModifiedGmt
            : null;

        return {
          posts: [...postsById.values()],
          maxModifiedGmt,
          pagesFetched,
          discoveredPostIds,
          missingFullPostIds,
          staleFullPostIds,
          stageAObservedModifiedGmtByPostId,
          incrementalTruncated,
          isComplete
        };
      }
    );

    return {
      posts: result.posts,
      resolvedDomain: domain,
      maxModifiedGmt: result.maxModifiedGmt,
      pagesFetched: result.pagesFetched,
      discoveredPostIds: result.discoveredPostIds,
      missingFullPostIds: result.missingFullPostIds,
      staleFullPostIds: result.staleFullPostIds,
      stageAObservedModifiedGmtByPostId: result.stageAObservedModifiedGmtByPostId,
      incrementalTruncated: result.incrementalTruncated,
      isComplete: result.isComplete
    };
  }

  buildCollectionUrl(activeDomain: string | null | undefined, sourceCollectionId: string): string | null {
    return buildMirrorPostUrl(activeDomain, sourceCollectionId);
  }

  extractCollectionIdFromPath(pathname: string): string | null {
    const postId = extractPostIdFromHtmlPath(pathname);
    return postId ? formatCanonicalPostCollectionId(postId) : null;
  }
}
