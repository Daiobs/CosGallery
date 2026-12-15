import type { FeedImage } from '../types/models.js';

export type ReelsOrientation = 'all' | 'portrait' | 'landscape';

export interface ReelRankingOptions {
  targetAspectRatio?: number;
}

export interface ReelQueueSeed {
  id: number;
  folderSlug: string;
  width: number;
  height: number;
  durationMs: number | null;
  sortTimestamp: number;
  takenAt: number | null;
  likedAt: string | null;
}

export interface ReelRecommendationCandidate extends FeedImage {
  likedAt: string | null;
}

export interface ReelAffinitySignals {
  lastOpenedFolderSlug?: string | null;
  recentOpenedFolderSlugs?: string[];
}

export interface RankedReelCandidate<T extends ReelQueueSeed = ReelRecommendationCandidate> {
  candidate: T;
  score: number;
}

export const REEL_RECOMMENDATION_WEIGHTS = {
  freshness: 0.35,
  liked: 0.2,
  folderAffinity: 0.15,
  portraitFit: 0.15,
  durationFit: 0.1,
  seededJitter: 0.05
} as const;

const PRIMARY_REPEAT_FOLDER_PENALTY = 0.5;
const SECONDARY_REPEAT_FOLDER_PENALTY = 0.15;
const FOLDER_REPEAT_COUNT_PENALTY = 0.03;
export const PORTRAIT_REEL_ASPECT_RATIO = 9 / 16;
export const LANDSCAPE_REEL_ASPECT_RATIO = 16 / 9;
const TARGET_REEL_ASPECT_RATIO = PORTRAIT_REEL_ASPECT_RATIO;

interface ReelScoreContext {
  maximumTimestamp: number;
  minimumTimestamp: number;
  folderAffinityLookup: Map<string, number>;
  seed: number;
  targetAspectRatio: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalizeSeed(seed: number): number {
  if (!Number.isFinite(seed)) {
    return 0;
  }

  return Math.abs(Math.trunc(seed)) >>> 0;
}

function createSeededUnit(seed: number, value: number): number {
  let hash = normalizeSeed(seed) ^ (Math.abs(Math.trunc(value)) >>> 0) ^ 0x9e3779b9;
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  hash = (hash ^ (hash >>> 16)) >>> 0;
  return hash / 0xffffffff;
}

function getEffectiveTimestamp(candidate: ReelQueueSeed): number {
  return candidate.takenAt ?? candidate.sortTimestamp;
}

function getFreshnessScore(candidate: ReelQueueSeed, minimumTimestamp: number, maximumTimestamp: number): number {
  if (maximumTimestamp <= minimumTimestamp) {
    return 0.5;
  }

  return (getEffectiveTimestamp(candidate) - minimumTimestamp) / (maximumTimestamp - minimumTimestamp);
}

function getFolderAffinityLookup(signals: ReelAffinitySignals): Map<string, number> {
  const orderedSlugs: string[] = [];
  const seenSlugs = new Set<string>();

  for (const slug of [signals.lastOpenedFolderSlug ?? null, ...(signals.recentOpenedFolderSlugs ?? [])]) {
    if (!slug) {
      continue;
    }

    const normalizedSlug = slug.trim();
    if (normalizedSlug.length === 0 || seenSlugs.has(normalizedSlug)) {
      continue;
    }

    seenSlugs.add(normalizedSlug);
    orderedSlugs.push(normalizedSlug);
  }

  return new Map(
    orderedSlugs.map((slug, index) => [slug, clamp(1 - index * 0.16, 0.24, 1)])
  );
}

function getAspectRatioScore(
  width: number,
  height: number,
  targetAspectRatio = TARGET_REEL_ASPECT_RATIO
): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return 0;
  }

  const aspectRatio = width / height;
  const distanceFromTarget = Math.abs(aspectRatio - targetAspectRatio);
  return clamp(1 - distanceFromTarget / 1.05, 0, 1);
}

function getDurationScore(durationMs: number | null): number {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs <= 0) {
    return 0.35;
  }

  const durationSeconds = durationMs / 1000;

  if (durationSeconds <= 10) {
    return 0.82 + (durationSeconds / 10) * 0.18;
  }

  if (durationSeconds <= 30) {
    return 1;
  }

  if (durationSeconds <= 60) {
    return 1 - ((durationSeconds - 30) / 30) * 0.28;
  }

  if (durationSeconds <= 120) {
    return 0.72 - ((durationSeconds - 60) / 60) * 0.52;
  }

  return 0.2;
}

export function scoreReelCandidate<T extends ReelQueueSeed = ReelRecommendationCandidate>(
  candidate: T,
  seed: number,
  signals: ReelAffinitySignals,
  candidates: T[],
  options: ReelRankingOptions = {}
): number {
  const context = createReelScoreContext(candidates, seed, signals, options);
  return scoreReelCandidateWithContext(candidate, context);
}

function createReelScoreContext<T extends ReelQueueSeed>(
  candidates: T[],
  seed: number,
  signals: ReelAffinitySignals,
  options: ReelRankingOptions = {}
): ReelScoreContext {
  let minimumTimestamp = Number.POSITIVE_INFINITY;
  let maximumTimestamp = Number.NEGATIVE_INFINITY;
  for (const candidate of candidates) {
    const timestamp = getEffectiveTimestamp(candidate);
    if (timestamp < minimumTimestamp) minimumTimestamp = timestamp;
    if (timestamp > maximumTimestamp) maximumTimestamp = timestamp;
  }

  const targetAspectRatio =
    typeof options.targetAspectRatio === 'number' && Number.isFinite(options.targetAspectRatio) && options.targetAspectRatio > 0
      ? options.targetAspectRatio
      : TARGET_REEL_ASPECT_RATIO;

  return {
    minimumTimestamp,
    maximumTimestamp,
    folderAffinityLookup: getFolderAffinityLookup(signals),
    seed,
    targetAspectRatio
  };
}

function scoreReelCandidateWithContext(candidate: ReelQueueSeed, context: ReelScoreContext): number {
  const freshnessScore = getFreshnessScore(candidate, context.minimumTimestamp, context.maximumTimestamp);
  const likedScore = candidate.likedAt ? 1 : 0;
  const folderAffinityScore = context.folderAffinityLookup.get(candidate.folderSlug) ?? 0;
  const portraitFitScore = getAspectRatioScore(candidate.width, candidate.height, context.targetAspectRatio);
  const durationFitScore = getDurationScore(candidate.durationMs);
  const seededJitterScore = createSeededUnit(context.seed, candidate.id);

  return (
    freshnessScore * REEL_RECOMMENDATION_WEIGHTS.freshness +
    likedScore * REEL_RECOMMENDATION_WEIGHTS.liked +
    folderAffinityScore * REEL_RECOMMENDATION_WEIGHTS.folderAffinity +
    portraitFitScore * REEL_RECOMMENDATION_WEIGHTS.portraitFit +
    durationFitScore * REEL_RECOMMENDATION_WEIGHTS.durationFit +
    seededJitterScore * REEL_RECOMMENDATION_WEIGHTS.seededJitter
  );
}

export function rankReelCandidates<T extends ReelQueueSeed = ReelRecommendationCandidate>(
  candidates: T[],
  seed: number,
  signals: ReelAffinitySignals = {},
  options: ReelRankingOptions = {}
): RankedReelCandidate<T>[] {
  const context = createReelScoreContext(candidates, seed, signals, options);

  return candidates
    .map((candidate) => ({
      candidate,
      score: scoreReelCandidateWithContext(candidate, context)
    }))
    .sort((left, right) => {
      if (right.score !== left.score) {
        return right.score - left.score;
      }

      return right.candidate.id - left.candidate.id;
    });
}

export function shuffleReelCandidates<T extends { id: number } = ReelRecommendationCandidate>(
  candidates: T[],
  seed: number
): T[] {
  return candidates
    .map((candidate) => ({ candidate, rank: createSeededUnit(seed, candidate.id) }))
    .sort((left, right) => {
      if (right.rank !== left.rank) {
        return right.rank - left.rank;
      }

      return right.candidate.id - left.candidate.id;
    })
    .map((entry) => entry.candidate);
}

interface FolderHeapNode<T extends ReelQueueSeed> {
  slug: string;
  entries: Array<{ candidate: T; score: number; rank: number }>;
  index: number;
  count: number;
  baseScore: number;
  rank: number;
  heapIndex: number;
}

function isBetterHeapNode<T extends ReelQueueSeed>(a: FolderHeapNode<T>, b: FolderHeapNode<T>): boolean {
  return a.baseScore > b.baseScore || (a.baseScore === b.baseScore && a.rank < b.rank);
}

export function buildReelQueue<T extends ReelQueueSeed = ReelRecommendationCandidate>(
  candidates: T[],
  seed: number,
  signals: ReelAffinitySignals = {},
  options: ReelRankingOptions = {}
): T[] {
  if (candidates.length === 0) {
    return [];
  }

  const rankedCandidates = rankReelCandidates(candidates, seed, signals, options);
  // Every candidate in a folder receives the same penalties. Only its highest
  // ranked remaining video can win; maintaining an indexed max-heap over folder
  // heads reduces queue construction from O(N * F) to O(N log F) with identical
  // ordering and exact IEEE-754 penalty evaluation for the 2 recent folders.
  const activeBySlug = new Map<string, FolderHeapNode<T>>();
  for (let rank = 0; rank < rankedCandidates.length; rank += 1) {
    const entry = rankedCandidates[rank]!;
    const slug = entry.candidate.folderSlug;
    let node = activeBySlug.get(slug);
    if (!node) {
      node = {
        slug,
        entries: [],
        index: 0,
        count: 0,
        baseScore: entry.score,
        rank,
        heapIndex: -1
      };
      activeBySlug.set(slug, node);
    }
    node.entries.push({ candidate: entry.candidate, score: entry.score, rank });
  }

  const heap: FolderHeapNode<T>[] = [];
  const swap = (i: number, j: number) => {
    const a = heap[i]!;
    const b = heap[j]!;
    heap[i] = b;
    heap[j] = a;
    b.heapIndex = i;
    a.heapIndex = j;
  };
  const siftUp = (idx: number) => {
    let i = idx;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (isBetterHeapNode(heap[i]!, heap[parent]!)) {
        swap(i, parent);
        i = parent;
      } else {
        break;
      }
    }
  };
  const siftDown = (idx: number) => {
    let i = idx;
    const len = heap.length;
    while (true) {
      const left = (i << 1) + 1;
      const right = left + 1;
      let best = i;
      if (left < len && isBetterHeapNode(heap[left]!, heap[best]!)) {
        best = left;
      }
      if (right < len && isBetterHeapNode(heap[right]!, heap[best]!)) {
        best = right;
      }
      if (best === i) {
        break;
      }
      swap(i, best);
      i = best;
    }
  };
  const pushHeap = (node: FolderHeapNode<T>) => {
    node.heapIndex = heap.length;
    heap.push(node);
    siftUp(node.heapIndex);
  };
  const popHeap = (): FolderHeapNode<T> | undefined => {
    const len = heap.length;
    if (len === 0) return undefined;
    const top = heap[0]!;
    const last = heap.pop()!;
    top.heapIndex = -1;
    if (len > 1) {
      heap[0] = last;
      last.heapIndex = 0;
      siftDown(0);
    }
    return top;
  };
  const removeAt = (idx: number) => {
    const last = heap.pop()!;
    if (idx < heap.length) {
      heap[idx] = last;
      last.heapIndex = idx;
      siftUp(idx);
      siftDown(last.heapIndex);
    }
  };

  for (const node of activeBySlug.values()) {
    pushHeap(node);
  }

  const queue: T[] = new Array<T>(rankedCandidates.length);
  let queueLength = 0;
  let previousFolderSlug: string | null = null;
  let secondaryPreviousFolderSlug: string | null = null;

  while (heap.length > 0) {
    const hasAlternativeFolder = heap.length > 1;
    let winner: FolderHeapNode<T>;

    if (!hasAlternativeFolder) {
      winner = heap[0]!;
    } else {
      // Find the top-ranked active folder that is neither previousFolderSlug nor secondaryPreviousFolderSlug.
      // At most 2 pops are needed since only 2 slugs can be skipped.
      const skipped: FolderHeapNode<T>[] = [];
      let topOther: FolderHeapNode<T> | undefined;
      while (heap.length > 0) {
        const candidateNode = heap[0]!;
        if (candidateNode.slug !== previousFolderSlug && candidateNode.slug !== secondaryPreviousFolderSlug) {
          topOther = candidateNode;
          break;
        }
        skipped.push(popHeap()!);
      }
      for (const skippedNode of skipped) {
        pushHeap(skippedNode);
      }

      let bestNode: FolderHeapNode<T> | undefined;
      let bestRank = Number.POSITIVE_INFINITY;
      let bestAdjustedScore = Number.NEGATIVE_INFINITY;

      const evaluateCandidate = (node: FolderHeapNode<T> | undefined) => {
        if (!node) return;
        const entry = node.entries[node.index];
        if (!entry) return;
        let adjustedScore = entry.score;
        if (previousFolderSlug && node.slug === previousFolderSlug) {
          adjustedScore -= PRIMARY_REPEAT_FOLDER_PENALTY;
        }
        if (secondaryPreviousFolderSlug && node.slug === secondaryPreviousFolderSlug) {
          adjustedScore -= SECONDARY_REPEAT_FOLDER_PENALTY;
        }
        adjustedScore -= node.count * FOLDER_REPEAT_COUNT_PENALTY;
        if (adjustedScore > bestAdjustedScore || (adjustedScore === bestAdjustedScore && entry.rank < bestRank)) {
          bestAdjustedScore = adjustedScore;
          bestRank = entry.rank;
          bestNode = node;
        }
      };

      evaluateCandidate(topOther);
      if (previousFolderSlug) {
        evaluateCandidate(activeBySlug.get(previousFolderSlug));
      }
      if (secondaryPreviousFolderSlug && secondaryPreviousFolderSlug !== previousFolderSlug) {
        evaluateCandidate(activeBySlug.get(secondaryPreviousFolderSlug));
      }

      winner = bestNode!;
    }

    const nextEntry = winner.entries[winner.index++]!;
    queue[queueLength++] = nextEntry.candidate;
    secondaryPreviousFolderSlug = previousFolderSlug;
    previousFolderSlug = winner.slug;
    winner.count += 1;

    if (winner.index >= winner.entries.length) {
      activeBySlug.delete(winner.slug);
      removeAt(winner.heapIndex);
    } else {
      const head = winner.entries[winner.index]!;
      winner.baseScore = head.score - winner.count * FOLDER_REPEAT_COUNT_PENALTY;
      winner.rank = head.rank;
      siftDown(winner.heapIndex);
    }
  }

  queue.length = queueLength;
  return queue;
}
