import { parseCostuanCollectionHtml, parseCostuanCollectionTitle } from './costuan-parser.js';
import type { UpstreamFullPost } from './upstream-adapter.js';
import { registerUpstreamAdapter } from './upstream-adapter-registry.js';
import { WordPressJsonUpstreamAdapterBase } from './wordpress-json-adapter-base.js';

/**
 * WordPress + B2 collection adapter for `costuan`.
 * Strictly read-only, zero-cookie, bounded HTTPS with mirror failover.
 * Automated staging stays explicitly disabled (`supportsAutomatedStaging = false`) until Phase 4.
 */
export class CostuanUpstreamAdapter extends WordPressJsonUpstreamAdapterBase {
  readonly source = 'costuan';
  readonly adapterKind = 'wordpress-b2';
  readonly defaultDisplayName = 'WordPress 集合上游（costuan）';
  readonly defaultCategorySlugs = ['meituheji', 'qzhj', 'xrhj'] as const;
  readonly defaultExcludedCategoryIds = [] as const;
  override readonly supportsAutomatedStaging = false;

  parseCollectionContent(post: UpstreamFullPost, creatorNames?: readonly string[]) {
    return parseCostuanCollectionHtml(post.contentHtml, { creatorNames });
  }

  parseIndexCreatorNames(title: string) {
    return parseCostuanCollectionTitle(title);
  }
}

const defaultCostuanAdapter = new CostuanUpstreamAdapter();
registerUpstreamAdapter(defaultCostuanAdapter);
