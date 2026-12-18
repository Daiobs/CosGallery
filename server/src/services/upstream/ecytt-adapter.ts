import { parseEcyttCollectionHtml, parseEcyttCollectionTitle } from './ecytt-parser.js';
import type { UpstreamFullPost } from './upstream-adapter.js';
import {
  getUpstreamAdapter,
  listRegisteredUpstreamAdapters,
  registerUpstreamAdapter
} from './upstream-adapter-registry.js';
import { WordPressJsonUpstreamAdapterBase } from './wordpress-json-adapter-base.js';

/**
 * WordPress + Zibll collection adapter for `ecytt`.
 * Strictly read-only, zero-cookie, bounded HTTPS with mirror failover.
 */
export class EcyttUpstreamAdapter extends WordPressJsonUpstreamAdapterBase {
  readonly source = 'ecytt';
  readonly adapterKind = 'wordpress-zibll';
  readonly defaultDisplayName = 'WordPress 集合上游（ecytt）';
  readonly defaultCategorySlugs = ['cosplay-gallery', 'foreign-photos'] as const;
  readonly defaultExcludedCategoryIds = [10] as const;
  override readonly supportsAutomatedStaging = true;

  parseCollectionContent(post: UpstreamFullPost, creatorNames?: readonly string[]) {
    return parseEcyttCollectionHtml(post.contentHtml, { creatorNames });
  }

  parseIndexCreatorNames(title: string) {
    return parseEcyttCollectionTitle(title);
  }
}

const defaultEcyttAdapter = new EcyttUpstreamAdapter();
registerUpstreamAdapter(defaultEcyttAdapter);

// Backward-compatible re-exports from neutral registry.
export { getUpstreamAdapter, listRegisteredUpstreamAdapters };
