import {
  isGenericNonCreatorToken,
  parseCostuanCollectionHtml,
  parseCostuanCollectionTitle
} from './costuan-parser.js';
import type { UpstreamFullPost } from './upstream-adapter.js';
import { registerUpstreamAdapter } from './upstream-adapter-registry.js';
import { WordPressJsonUpstreamAdapterBase } from './wordpress-json-adapter-base.js';

/**
 * WordPress + B2 collection adapter for `costuan`.
 * Strictly read-only, zero-cookie, bounded HTTPS with mirror failover.
 * Automated staging is enabled (`supportsAutomatedStaging = true`) for CosGalleryUpstreamStager v0.3.0+
 * with Bridge v4 `sources[]` claiming and `pad3_7z` / depth-1 delivery profiles.
 */
export class CostuanUpstreamAdapter extends WordPressJsonUpstreamAdapterBase {
  readonly source = 'costuan';
  readonly adapterKind = 'wordpress-b2';
  readonly defaultDisplayName = 'WordPress 集合上游（costuan）';
  readonly defaultCategorySlugs = ['meituheji', 'qzhj', 'xrhj'] as const;
  readonly defaultExcludedCategoryIds = [] as const;
  override readonly supportsAutomatedStaging = true;

  parseCollectionContent(post: UpstreamFullPost, creatorNames?: readonly string[]) {
    const merged: string[] = [];
    const seen = new Set<string>();
    const addCandidate = (raw: string | undefined) => {
      if (!raw) return;
      const trimmed = raw.trim();
      if (!trimmed) return;
      const key = trimmed.normalize('NFKC').replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
      if (seen.has(key)) return;
      seen.add(key);
      merged.push(trimmed);
    };

    for (const name of creatorNames ?? []) {
      addCandidate(name);
    }

    if (post.title && post.title.trim()) {
      const titleIdentity = parseCostuanCollectionTitle(post.title);
      if (titleIdentity.primaryName && !isGenericNonCreatorToken(titleIdentity.primaryName)) {
        addCandidate(titleIdentity.primaryName);
      }
      for (const alias of titleIdentity.aliases) {
        if (alias && !isGenericNonCreatorToken(alias)) {
          addCandidate(alias);
        }
      }
    }

    return parseCostuanCollectionHtml(post.contentHtml, { creatorNames: merged });
  }

  parseIndexCreatorNames(title: string) {
    return parseCostuanCollectionTitle(title);
  }
}

const defaultCostuanAdapter = new CostuanUpstreamAdapter();
registerUpstreamAdapter(defaultCostuanAdapter);
