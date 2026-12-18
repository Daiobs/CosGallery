import { createWorkTitleParser } from '../../utils/work-title.js';
import type { OccupiedUnpackJobStatus } from './upstream-staging-occupancy.js';
import type { UpstreamStagingTaskStatus } from './upstream-staging-service.js';
import {
  buildNormalizedTitleProfile,
  countHanzi,
  countKanaHangul,
  createCreatorNameMatcher,
  hasDateConflict,
  hasPartVersionConflict,
  hasVolConflict,
  type NormalizedTitleProfile
} from './upstream-title-normalizer.js';

export interface CrossSiteNetMissingCandidate {
  entryId: number;
  subscriptionId: number;
  creatorId: number;
  source: string;
  sourceOrderLabel: string | null;
  cleanTitle: string;
  isUpstreamPlaceholder?: boolean;
  stagingStatus: UpstreamStagingTaskStatus | null;
  stagingBatchId: string | null;
  unpackJobId?: number | null;
  unpackStatus?: OccupiedUnpackJobStatus | null;
}

export interface UpstreamPeerEntryMatch {
  source: string;
  subscriptionId: number;
  entryId: number;
  sourceOrderLabel: string | null;
  cleanTitle: string;
  stagingStatus: UpstreamStagingTaskStatus | null;
  stagingBatchId: string | null;
  unpackJobId?: number | null;
  unpackStatus?: OccupiedUnpackJobStatus | null;
}

export interface CrossSiteCreatorMatchResult {
  /** Direct read-only peer matches on OTHER sources for each net_missing entryId. */
  peerMatchesByEntryId: Map<number, UpstreamPeerEntryMatch[]>;
  /** Equivalence clusters of net_missing entryIds (each cross-site matched set is grouped once). */
  clusters: number[][];
}

const PURE_DIGITS_RE = /^\d+$/u;
const STRIP_SPACE_PUNCT_SYMBOL_RE = /[\s\p{P}\p{S}]/gu;

function isMeaningfulCrossSiteTitleKey(key: string): boolean {
  if (!key) return false;
  const core = key.replace(STRIP_SPACE_PUNCT_SYMBOL_RE, '');
  if (!core || PURE_DIGITS_RE.test(core)) return false;
  const hanzi = countHanzi(core);
  const kanaHangul = countKanaHangul(core);
  if (hanzi + kanaHangul >= 2) return true;
  return core.length >= 4;
}

interface PreparedCandidate {
  raw: CrossSiteNetMissingCandidate;
  exactKey: string;
  profile: NormalizedTitleProfile;
  keys: string[];
}

function areStrictCrossSiteEquivalents(a: PreparedCandidate, b: PreparedCandidate): boolean {
  if (a.raw.source === b.raw.source) return false;
  if (a.raw.isUpstreamPlaceholder || b.raw.isUpstreamPlaceholder) return false;

  // Hard vetoes: year/month mismatch, part/version/season/edition mismatch, VOL mismatch.
  if (hasDateConflict(a.profile.date, b.profile.date)) return false;
  if (hasPartVersionConflict(a.profile.partVersion, b.profile.partVersion, { strictAsymmetric: true })) return false;
  if (hasVolConflict(a.profile.volNumber, b.profile.volNumber, { strictAsymmetricNonFirst: true })) return false;

  // Also veto asymmetric explicit year/month when the remaining normalized key is short/generic.
  const aHasDate = a.profile.date.year !== null || a.profile.date.month !== null;
  const bHasDate = b.profile.date.year !== null || b.profile.date.month !== null;
  if (aHasDate !== bHasDate) {
    const shortestTier1 = Math.min(a.profile.tier1Key.length, b.profile.tier1Key.length);
    if (shortestTier1 < 4) return false;
  }

  // Strict exact normalized key intersection ONLY (never loose substring containment).
  if (a.exactKey && b.exactKey && isMeaningfulCrossSiteTitleKey(a.exactKey) && a.exactKey === b.exactKey) {
    return true;
  }
  if (
    a.profile.tier1Key &&
    b.profile.tier1Key &&
    isMeaningfulCrossSiteTitleKey(a.profile.tier1Key) &&
    a.profile.tier1Key === b.profile.tier1Key
  ) {
    return true;
  }

  return false;
}

/**
 * High-precision, strictly read-only cross-site matcher for a single creator's net_missing entries.
 * - Single-source creators short-circuit with 0 profile/title work.
 * - Never writes DB rows, never merges Works, never shares high-water marks.
 */
export function computeCrossSiteNetMissingMatches(
  candidates: readonly CrossSiteNetMissingCandidate[],
  creatorNames: readonly string[]
): CrossSiteCreatorMatchResult {
  const peerMatchesByEntryId = new Map<number, UpstreamPeerEntryMatch[]>();
  if (candidates.length === 0) {
    return { peerMatchesByEntryId, clusters: [] };
  }

  const distinctSources = new Set(candidates.map((c) => c.source));
  if (distinctSources.size < 2) {
    return {
      peerMatchesByEntryId,
      clusters: candidates.map((c) => [c.entryId])
    };
  }

  const parseTitle = createWorkTitleParser(creatorNames);
  const creatorMatcher = createCreatorNameMatcher(creatorNames);

  const prepared: PreparedCandidate[] = candidates.map((raw) => {
    const exactKey = raw.isUpstreamPlaceholder ? '' : parseTitle(raw.cleanTitle).exactKey;
    const profile = buildNormalizedTitleProfile(raw.cleanTitle, creatorMatcher, {
      sourceOrderLabel: raw.sourceOrderLabel
    });
    const keys: string[] = [];
    if (isMeaningfulCrossSiteTitleKey(exactKey)) keys.push(`e:${exactKey}`);
    if (isMeaningfulCrossSiteTitleKey(profile.tier1Key)) keys.push(`t1:${profile.tier1Key}`);
    return { raw, exactKey, profile, keys };
  });

  // Bucket by exact key to keep matching O(N) instead of O(N^2) on large multi-source creators.
  const bucketByKey = new Map<string, number[]>();
  for (let i = 0; i < prepared.length; i += 1) {
    const item = prepared[i]!;
    if (item.raw.isUpstreamPlaceholder) continue;
    for (const key of item.keys) {
      let bucket = bucketByKey.get(key);
      if (!bucket) {
        bucket = [];
        bucketByKey.set(key, bucket);
      }
      bucket.push(i);
    }
  }

  // Disjoint-set union for cross-site deduplication clusters (strictly at most 1 entry per source per cluster).
  const parent = prepared.map((_, idx) => idx);
  const clusterSources = prepared.map((item) => new Set<string>([item.raw.source]));
  const find = (x: number): number => {
    let root = x;
    while (parent[root] !== root) root = parent[root]!;
    let cur = x;
    while (parent[cur] !== root) {
      const next = parent[cur]!;
      parent[cur] = root;
      cur = next;
    }
    return root;
  };
  const unionIfSourceDisjoint = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    const sa = clusterSources[ra]!;
    const sb = clusterSources[rb]!;
    for (const src of sb) {
      if (sa.has(src)) return;
    }
    parent[rb] = ra;
    for (const src of sb) sa.add(src);
  };

  const seenPairs = new Set<string>();
  for (const indices of bucketByKey.values()) {
    if (indices.length < 2) continue;
    for (let x = 0; x < indices.length; x += 1) {
      const i = indices[x]!;
      for (let y = x + 1; y < indices.length; y += 1) {
        const j = indices[y]!;
        const pairKey = i < j ? `${i}:${j}` : `${j}:${i}`;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);

        const a = prepared[i]!;
        const b = prepared[j]!;
        if (!areStrictCrossSiteEquivalents(a, b)) continue;

        unionIfSourceDisjoint(i, j);

        let listA = peerMatchesByEntryId.get(a.raw.entryId);
        if (!listA) {
          listA = [];
          peerMatchesByEntryId.set(a.raw.entryId, listA);
        }
        listA.push({
          source: b.raw.source,
          subscriptionId: b.raw.subscriptionId,
          entryId: b.raw.entryId,
          sourceOrderLabel: b.raw.sourceOrderLabel,
          cleanTitle: b.raw.cleanTitle,
          stagingStatus: b.raw.stagingStatus,
          stagingBatchId: b.raw.stagingBatchId,
          ...(b.raw.unpackStatus ? { unpackJobId: b.raw.unpackJobId ?? null, unpackStatus: b.raw.unpackStatus } : {})
        });

        let listB = peerMatchesByEntryId.get(b.raw.entryId);
        if (!listB) {
          listB = [];
          peerMatchesByEntryId.set(b.raw.entryId, listB);
        }
        listB.push({
          source: a.raw.source,
          subscriptionId: a.raw.subscriptionId,
          entryId: a.raw.entryId,
          sourceOrderLabel: a.raw.sourceOrderLabel,
          cleanTitle: a.raw.cleanTitle,
          stagingStatus: a.raw.stagingStatus,
          stagingBatchId: a.raw.stagingBatchId,
          ...(a.raw.unpackStatus ? { unpackJobId: a.raw.unpackJobId ?? null, unpackStatus: a.raw.unpackStatus } : {})
        });
      }
    }
  }

  for (const list of peerMatchesByEntryId.values()) {
    list.sort((a, b) => a.source.localeCompare(b.source) || a.entryId - b.entryId);
  }

  const clusterMap = new Map<number, number[]>();
  for (let i = 0; i < prepared.length; i += 1) {
    const root = find(i);
    let members = clusterMap.get(root);
    if (!members) {
      members = [];
      clusterMap.set(root, members);
    }
    members.push(prepared[i]!.raw.entryId);
  }

  return {
    peerMatchesByEntryId,
    clusters: [...clusterMap.values()]
  };
}
