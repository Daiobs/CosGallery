import {
  buildSafeModifiedAfterIso,
  decodeHtmlEntities,
  parseEcyttCollectionHtml,
  parseEcyttCollectionTitle
} from './ecytt-parser.js';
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

interface WpCategoryItem {
  id: number;
  slug: string;
  count?: number;
}

interface WpPostListItem {
  id: number;
  modified_gmt: string;
  categories?: number[];
  title?: { rendered?: string };
  content?: { rendered?: string };
}

const INDEX_PAGE_SIZE = 100;
const MAX_INDEX_PAGES = 10;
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

function normalizeGmtTimestamp(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.endsWith('Z') ? trimmed.slice(0, -1) : trimmed;
}

function compareGmtStrings(a: string, b: string): number {
  const ma = Date.parse(a.endsWith('Z') ? a : `${a}Z`);
  const mb = Date.parse(b.endsWith('Z') ? b : `${b}Z`);
  if (Number.isFinite(ma) && Number.isFinite(mb)) return ma - mb;
  return a.localeCompare(b);
}

function isValidGmtTimestamp(value: string): boolean {
  if (!value) return false;
  return Number.isFinite(Date.parse(value.endsWith('Z') ? value : `${value}Z`));
}

/**
 * WordPress + Zibll collection adapter for `ecytt` (and compatible WP/Zibll sites).
 * Strictly read-only, zero-cookie, bounded HTTPS with mirror failover.
 */
export class EcyttUpstreamAdapter implements UpstreamSourceAdapter {
  readonly source = 'ecytt';
  readonly adapterKind = 'wordpress-zibll';
  readonly defaultDisplayName = 'WordPress 集合上游（ecytt）';
  readonly defaultCategorySlugs = ['cosplay-gallery', 'foreign-photos'] as const;
  readonly defaultExcludedCategoryIds = [10] as const;

  private allowedHostSet(ctx: UpstreamAdapterExecutionContext): Set<string> {
    return new Set(ctx.config.mirrorDomains.map((d) => normalizeMirrorDomain(d)));
  }

  private async fetchWpJson<T>(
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

  private isWpInvalidPageError(error: unknown): boolean {
    return (
      error instanceof UpstreamNetworkError &&
      error.upstreamStatus === 400 &&
      error.upstreamErrorCode === 'rest_post_invalid_page_number'
    );
  }

  async fetchIndex(ctx: UpstreamAdapterExecutionContext): Promise<UpstreamFetchIndexResult> {
    const slugs = ctx.config.categorySlugs.length ? ctx.config.categorySlugs : [...this.defaultCategorySlugs];
    const excludedCatSet = new Set(ctx.config.excludedCategoryIds);

    const { result, domain } = await executeWithMirrorFailover(
      ctx.config.mirrorDomains,
      ctx.config.activeDomain,
      async (candidateDomain) => {
        // Resolve category slugs -> numeric IDs (1 lightweight GET)
        const catRes = await this.fetchWpJson<WpCategoryItem>(
          ctx,
          candidateDomain,
          `/wp-json/wp/v2/categories?per_page=100&_fields=id,slug,count`,
          512 * 1024,
          'categories'
        );
        const matchedCatIds = catRes.items
          .filter((c) => slugs.includes(c.slug) && !excludedCatSet.has(c.id))
          .map((c) => c.id);

        const deduped = new Map<number, UpstreamIndexPost>();
        let pagesFetched = 1; // categories call
        const catQuery = matchedCatIds.length ? `&categories=${matchedCatIds.join(',')}` : '';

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
              modifiedGmt: normalizeGmtTimestamp(raw.modified_gmt ?? ''),
              categories: cats,
              title,
              parsedIdentity: parseEcyttCollectionTitle(title)
            });
          }

          if ((postRes.totalPages !== null && page >= postRes.totalPages) || postRes.items.length < INDEX_PAGE_SIZE) {
            break;
          }
        }

        return {
          items: [...deduped.values()].sort((a, b) => b.wpPostId - a.wpPostId),
          pagesFetched
        };
      }
    );

    return {
      items: result.items,
      resolvedDomain: domain,
      pagesFetched: result.pagesFetched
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
          if (
            isValidGmtTimestamp(modifiedGmt) &&
            (!stageAMaxModifiedGmt || compareGmtStrings(modifiedGmt, stageAMaxModifiedGmt) > 0)
          ) {
            stageAMaxModifiedGmt = modifiedGmt;
          }
        };

        const updateSiteWatermark = (modifiedGmt: string) => {
          if (
            isValidGmtTimestamp(modifiedGmt) &&
            (!siteWatermarkModifiedGmt || compareGmtStrings(modifiedGmt, siteWatermarkModifiedGmt) > 0)
          ) {
            siteWatermarkModifiedGmt = modifiedGmt;
          }
        };

        // Stage B records full post snapshots ONLY; it must NEVER advance the site-level cursor
        // watermark (P2-01), otherwise a post edited after Stage A or pulled via includePostIds
        // could leapfrog other subscribed posts edited in the same window.
        const recordPost = (raw: WpPostListItem) => {
          if (!Number.isSafeInteger(raw.id) || raw.id <= 0) return;
          const cats = Array.isArray(raw.categories) ? raw.categories.filter((n) => Number.isInteger(n)) : [];
          if (cats.some((c) => excludedCatSet.has(c))) return;
          const modifiedGmt = normalizeGmtTimestamp(raw.modified_gmt ?? '');
          postsById.set(raw.id, {
            wpPostId: raw.id,
            sourceCollectionId: formatCanonicalPostCollectionId(raw.id),
            modifiedGmt,
            categories: cats,
            title: decodeHtmlEntities(raw.title?.rendered ?? '').trim(),
            contentHtml: String(raw.content?.rendered ?? '')
          });
        };

        // Collect all wp_post_ids that require full HTML content fetching
        const fullFetchIdSet = new Set<number>(
          (options.includePostIds ?? []).filter((n) => Number.isSafeInteger(n) && n > 0)
        );
        const discoveredPostIdSet = new Set<number>();
        let incrementalTruncated = false;

        // 1. Two-stage incremental modified_after poll (P2-1 + §5.3 completeness guard):
        //    Stage A fetches lightweight metadata ONLY (_fields=id,modified_gmt,categories) so giant
        //    unsubscribed collections never inflate responses past the 5 MB limit;
        //    Stage B merges changed subscribed post IDs into the bounded INCLUDE_BATCH_SIZE=20 content fetch.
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
              // When x-wp-totalpages was stripped by a proxy/CDN on an earlier exact-100 page,
              // WordPress returns HTTP 400 rest_post_invalid_page_number on page+1 to signal EOF.
              if (page > 1 && this.isWpInvalidPageError(error)) {
                break;
              }
              throw error;
            }
            pagesFetched += 1;
            for (const raw of res.items) {
              if (!Number.isSafeInteger(raw.id) || raw.id <= 0) continue;
              const modifiedGmt = normalizeGmtTimestamp(raw.modified_gmt ?? '');
              updateStageAMaxModified(modifiedGmt);
              const cats = Array.isArray(raw.categories) ? raw.categories.filter((n) => Number.isInteger(n)) : [];
              if (cats.some((c) => excludedCatSet.has(c))) continue;

              if (options.subscribedPostModifiedMap) {
                if (!options.subscribedPostModifiedMap.has(raw.id)) {
                  continue;
                }
                const knownModified = options.subscribedPostModifiedMap.get(raw.id);
                if (knownModified && modifiedGmt && knownModified === modifiedGmt) {
                  continue;
                }
              }
              discoveredPostIdSet.add(raw.id);
              fullFetchIdSet.add(raw.id);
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
              // Missing x-wp-totalpages header: partial page proves EOF; a full 100-item page at the
              // MAX_MODIFIED_PAGES cap cannot prove EOF so mark truncated (never silently advance cursor).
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
          // P2-02 + M-02: Non-targeted full/bootstrap sync anchors a single pre-Stage-B site-wide
          // watermark BEFORE batched Stage B content fetches begin. This advances the cursor past
          // >500 newer unsubscribed edits (breaking the incremental truncation loop) while guaranteeing
          // any subscribed post edited DURING Stage B will still be picked up on the next poll.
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
            updateSiteWatermark(normalizeGmtTimestamp(raw.modified_gmt ?? ''));
          }
        }

        // 2. Bounded batched full-content fetch (INCLUDE_BATCH_SIZE = 20) for targeted + changed subscribed posts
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
        const isComplete = !incrementalTruncated && missingFullPostIds.length === 0;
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
      incrementalTruncated: result.incrementalTruncated,
      isComplete: result.isComplete
    };
  }

  parseCollectionContent(post: UpstreamFullPost, creatorNames?: readonly string[]) {
    return parseEcyttCollectionHtml(post.contentHtml, { creatorNames });
  }

  parseIndexCreatorNames(title: string) {
    return parseEcyttCollectionTitle(title);
  }

  buildCollectionUrl(activeDomain: string | null | undefined, sourceCollectionId: string): string | null {
    return buildMirrorPostUrl(activeDomain, sourceCollectionId);
  }

  extractCollectionIdFromPath(pathname: string): string | null {
    const postId = extractPostIdFromHtmlPath(pathname);
    return postId ? formatCanonicalPostCollectionId(postId) : null;
  }
}

const adapterRegistry = new Map<string, UpstreamSourceAdapter>();
const defaultEcyttAdapter = new EcyttUpstreamAdapter();
adapterRegistry.set(defaultEcyttAdapter.source, defaultEcyttAdapter);

export function getUpstreamAdapter(source: string): UpstreamSourceAdapter | undefined {
  return adapterRegistry.get(source.trim().toLowerCase());
}

export function listRegisteredUpstreamAdapters(): UpstreamSourceAdapter[] {
  return [...adapterRegistry.values()];
}
