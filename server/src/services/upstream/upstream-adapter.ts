import type { DnsLookupFn, FetchLike } from './upstream-network.js';
import type { ParsedCollectionTitleIdentity, ParsedUpstreamCollection } from './upstream-parser-shared.js';

export interface UpstreamSourceRuntimeConfig {
  source: string;
  adapterKind: string;
  displayName: string;
  enabled: boolean;
  mirrorDomains: string[];
  activeDomain: string | null;
  categorySlugs: string[];
  excludedCategoryIds: number[];
  syncIntervalMinutes: number;
  cursorModifiedGmt: string | null;
}

export interface UpstreamAdapterExecutionContext {
  config: UpstreamSourceRuntimeConfig;
  fetchImpl?: FetchLike;
  dnsLookupImpl?: DnsLookupFn;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface UpstreamIndexPost {
  wpPostId: number;
  sourceCollectionId: string;
  modifiedGmt: string;
  categories: number[];
  title: string;
  parsedIdentity: ParsedCollectionTitleIdentity;
}

export interface UpstreamFullPost {
  wpPostId: number;
  sourceCollectionId: string;
  modifiedGmt: string;
  categories: number[];
  title: string;
  contentHtml: string;
}

export interface UpstreamFetchIndexResult {
  items: UpstreamIndexPost[];
  resolvedDomain: string;
  pagesFetched: number;
}

export interface UpstreamFetchPostsResult {
  posts: UpstreamFullPost[];
  resolvedDomain: string;
  maxModifiedGmt: string | null;
  pagesFetched: number;
  /** Subscribed post IDs discovered via incremental modified_after headers that required a Stage B full-content fetch. */
  discoveredPostIds?: number[];
  /** Requested Stage B full-fetch post IDs absent from the upstream response (must be reported missing, never unchanged). */
  missingFullPostIds?: number[];
  /** True when incremental modified_after pagination reached MAX_MODIFIED_PAGES without proving EOF. */
  incrementalTruncated?: boolean;
  /** True only when incremental pagination was complete and every requested Stage B post was returned. */
  isComplete?: boolean;
}

/**
 * Thin multi-source adapter contract.
 * Site-specific differences (REST endpoints, HTML parsing, URL construction) live behind this interface;
 * radar orchestration, cold-start binding, cross-source reconciliation, and legacy co-migration are shared.
 */
export interface UpstreamSourceAdapter {
  readonly source: string;
  readonly adapterKind: string;
  readonly defaultDisplayName: string;
  readonly defaultCategorySlugs: readonly string[];
  readonly defaultExcludedCategoryIds: readonly number[];
  /** Whether automated extension staging (batch enqueue + bridge claim) is supported for this source. */
  readonly supportsAutomatedStaging: boolean;

  fetchIndex(ctx: UpstreamAdapterExecutionContext): Promise<UpstreamFetchIndexResult>;

  fetchModifiedPosts(
    ctx: UpstreamAdapterExecutionContext,
    options: {
      cursorModifiedGmt: string | null;
      includePostIds?: readonly number[];
      /** Optional map of subscribed wpPostId -> lastKnownModifiedGmt for two-stage modified_after header filtering. */
      subscribedPostModifiedMap?: ReadonlyMap<number, string | null>;
      /**
       * True on non-targeted full/bootstrap syncs (`cursorModifiedGmt === null`) to probe a single
       * pre-Stage-B site-wide latest modified timestamp so full sync can advance past >500 unsubscribed edits.
       */
      captureSiteWatermark?: boolean;
    }
  ): Promise<UpstreamFetchPostsResult>;

  parseCollectionContent(
    post: UpstreamFullPost,
    creatorNames?: readonly string[]
  ): ParsedUpstreamCollection;

  parseIndexCreatorNames(title: string): ParsedCollectionTitleIdentity;

  buildCollectionUrl(activeDomain: string | null | undefined, sourceCollectionId: string): string | null;

  extractCollectionIdFromPath(pathname: string): string | null;
}
