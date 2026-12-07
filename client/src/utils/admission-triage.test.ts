import { describe, expect, it } from 'vitest';
import {
  applyBatchUndo,
  batchAcceptCleanStructuralItems,
  batchResolveCleanDuplicateClusters,
  batchSkipExactExistingMatches,
  batchSkipTargetConflicts,
  compareAdmissionCounts,
  comparePeerCounts,
  countAcceptCleanStructuralEligible,
  countCleanDuplicateClustersEligible,
  countSkipExactExistingMatchesEligible,
  countSkipTargetConflictsEligible,
  isCleanStructuralItem,
  keepItemAndSkipPeers,
  matchesIssueFilter,
  netAdmissionSummary,
  sortTriageItems,
  triagePriority,
  type TriageRowRef
} from './admission-triage';
import { admissionAction } from './admission-ui';
import type { AdmissionAction, AdmissionItem, AdmissionWork } from '../types/local-admission';

function makeItem(overrides: Partial<AdmissionItem> & { key: string }): AdmissionItem {
  return {
    sourceRelativePath: overrides.sourceRelativePath ?? overrides.key,
    targetPath: `R:/Gallery/CreatorA/${overrides.key}`,
    displayTitle: overrides.displayTitle ?? overrides.key,
    group: 'A',
    summary: { images: 20, videos: 1, other: 0, bytes: 100_000 },
    candidates: [],
    conflicts: [],
    ads: [],
    state: 'planned',
    ...overrides
  };
}

function makeWork(overrides: Partial<AdmissionWork> = {}): AdmissionWork {
  return {
    workId: 101,
    title: 'Sample Work',
    catalogNo: 5,
    images: 20,
    videos: 1,
    bytes: 100_000,
    thumbnailUrl: '/thumbnails/demo.webp?v=abcdef0123456789abcdef01',
    primaryLocalWorkId: 501,
    localState: 'available',
    originalDirectories: ['005 Sample Work'],
    sources: [],
    matchEvidence: { level: 'exact', reasons: ['展示标题精确一致'] },
    ...overrides
  };
}

function makeRows(
  specs: Array<{
    batchId?: string;
    item: AdmissionItem;
    action?: AdmissionAction;
    work?: AdmissionWork;
  }>
) {
  const actions: Record<string, AdmissionAction> = {};
  const works: Record<string, AdmissionWork | undefined> = {};
  const rows: TriageRowRef[] = specs.map((spec) => {
    const batchId = spec.batchId ?? 'batch-1';
    const id = `${batchId}:${spec.item.key}`;
    actions[id] = spec.action ?? { ...admissionAction(spec.item, 'defer'), selectionOrigin: 'automatic' };
    works[id] = spec.work;
    return {
      batchId,
      item: spec.item,
      getAction: () => actions[id]!,
      setAction: (next) => {
        actions[id] = next;
      },
      getWork: () => works[id],
      setWork: (next) => {
        works[id] = next;
      }
    };
  });
  return { rows, actions, works };
}

describe('admission-triage helpers & safety guardrails', () => {
  it('computes net media counts from backend fields and falls back safely for legacy drafts', () => {
    const modern = makeItem({
      key: 'modern',
      summary: { images: 45, videos: 2, other: 1, bytes: 500_000, netImages: 42, adImages: 3, adOther: 1, netBytes: 470_000 },
      ads: [
        { relativePath: 'ad1.jpg', size: 10_000, automatic: true },
        { relativePath: 'ad2.jpg', size: 10_000, automatic: true },
        { relativePath: 'ad3.jpg', size: 10_000, automatic: true },
        { relativePath: 'readme.txt', size: 500 }
      ]
    });
    expect(netAdmissionSummary(modern)).toEqual({
      netImages: 42,
      adImages: 3,
      adOther: 1,
      totalImages: 45,
      videos: 2,
      other: 1,
      bytes: 500_000,
      netBytes: 470_000
    });

    const legacy = makeItem({
      key: 'legacy',
      summary: { images: 32, videos: 0, other: 1, bytes: 200_000 },
      ads: [
        { relativePath: '492.jpg', size: 5_000, automatic: true },
        { relativePath: '009.jpg', size: 5_000, automatic: true },
        { relativePath: 'promo.txt', size: 1_000 }
      ]
    });
    expect(netAdmissionSummary(legacy)).toMatchObject({
      netImages: 30,
      adImages: 2,
      adOther: 1,
      totalImages: 32,
      netBytes: 189_000
    });
  });

  it('compares ad-excluded net media counts against existing work candidates and batch peers', () => {
    const pending = makeItem({
      key: 'set-a',
      summary: { images: 23, videos: 1, other: 0, bytes: 120_000, netImages: 20, adImages: 3, netBytes: 100_000 }
    });
    expect(compareAdmissionCounts(pending, makeWork({ images: 20, videos: 1 }))).toEqual({
      exactMatch: true,
      imageDelta: 0,
      videoDelta: 0,
      label: '正片数量一致'
    });
    expect(compareAdmissionCounts(pending, makeWork({ images: 17, videos: 2 }))).toEqual({
      exactMatch: false,
      imageDelta: 3,
      videoDelta: -1,
      label: '待入库比已有 +3 图 / -1 视频'
    });

    const peerSame = makeItem({
      key: 'set-b',
      summary: { images: 20, videos: 1, other: 0, bytes: 100_000, netImages: 20, adImages: 0, netBytes: 100_000 }
    });
    expect(comparePeerCounts(pending, peerSame)).toBe('净媒体数与体积一致');

    const peerBigger = makeItem({
      key: 'set-c',
      summary: { images: 24, videos: 1, other: 0, bytes: 130_000, netImages: 24, adImages: 0, netBytes: 130_000 }
    });
    expect(comparePeerCounts(pending, peerBigger)).toBe('对方比本项 +4 图');
  });

  it('sinks target_conflict and read_error to the bottom and clusters duplicate peers adjacently in triage mode', () => {
    const items = [
      makeItem({ key: 'err', group: 'D', reviewIssues: ['read_error'], conflicts: ['read failed'], summary: { images: 0, videos: 0, other: 0, bytes: 10 } }),
      makeItem({ key: 'conflict', group: 'D', reviewIssues: ['target_conflict'], conflicts: ['target exists'], summary: { images: 10, videos: 0, other: 0, bytes: 500 } }),
      makeItem({ key: 'struct', group: 'D', reviewIssues: ['structure'], structureWarnings: ['多个子目录'], needsBoundaryReview: true, summary: { images: 10, videos: 0, other: 0, bytes: 900 } }),
      makeItem({ key: 'dup-b1', group: 'C', reviewIssues: ['batch_candidate'], peerCandidates: [{ sourceRelativePath: 'dup-b2', reasons: ['同系列'] }], peerClusterId: 'cluster-b', summary: { images: 10, videos: 0, other: 0, bytes: 300 } }),
      makeItem({ key: 'dup-a1', group: 'C', reviewIssues: ['batch_candidate'], peerCandidates: [{ sourceRelativePath: 'dup-a2', reasons: ['同系列'] }], peerClusterId: 'cluster-a', summary: { images: 10, videos: 0, other: 0, bytes: 200 } }),
      makeItem({ key: 'dup-b2', group: 'C', reviewIssues: ['batch_candidate'], peerCandidates: [{ sourceRelativePath: 'dup-b1', reasons: ['同系列'] }], peerClusterId: 'cluster-b', summary: { images: 10, videos: 0, other: 0, bytes: 100 } }),
      makeItem({ key: 'cand', group: 'B', reviewIssues: ['title_exact'], candidates: [makeWork()], summary: { images: 10, videos: 0, other: 0, bytes: 400 } }),
      makeItem({ key: 'clean-a', group: 'A', summary: { images: 10, videos: 0, other: 0, bytes: 600 } })
    ];

    expect(triagePriority(items[0]!)).toBe(6);
    expect(triagePriority(items[1]!)).toBe(5);
    expect(sortTriageItems(items, (i) => i, 'triage').map((i) => i.key)).toEqual([
      'clean-a',
      'cand',
      'dup-a1',
      'dup-b1',
      'dup-b2',
      'struct',
      'conflict',
      'err'
    ]);
    expect(sortTriageItems(items, (i) => i, 'original').map((i) => i.key)).toEqual(items.map((i) => i.key));
    expect(sortTriageItems(items, (i) => i, 'size_desc').map((i) => i.key)[0]).toBe('struct');
  });

  it('enforces strict negative guardrails on isCleanStructuralItem', () => {
    const pureStruct = makeItem({
      key: 'pure',
      group: 'D',
      reviewIssues: ['structure'],
      structureWarnings: ['包含多个媒体分支'],
      needsBoundaryReview: true
    });
    expect(isCleanStructuralItem(pureStruct)).toBe(true);
    expect(matchesIssueFilter(pureStruct, 'clean_structure')).toBe(true);

    expect(isCleanStructuralItem({ ...pureStruct, conflicts: ['target exists'] })).toBe(false);
    expect(isCleanStructuralItem({ ...pureStruct, candidates: [makeWork()] })).toBe(false);
    expect(isCleanStructuralItem({ ...pureStruct, candidatesTruncated: true })).toBe(false);
    expect(isCleanStructuralItem({ ...pureStruct, peerCandidates: [{ sourceRelativePath: 'other', reasons: ['same'] }] })).toBe(false);
    expect(isCleanStructuralItem({ ...pureStruct, peerCandidatesTruncated: true })).toBe(false);
    expect(isCleanStructuralItem({ ...pureStruct, scopeReviewRequired: true })).toBe(false);
    expect(isCleanStructuralItem({ ...pureStruct, currentDisposition: { status: 'unresolved' } })).toBe(false);
    expect(isCleanStructuralItem({ ...pureStruct, reviewIssues: ['structure', 'title_exact'] })).toBe(false);
    expect(
      isCleanStructuralItem({
        ...pureStruct,
        structureSummary: {
          layout: 'nested_archives',
          root: { images: 0, adImages: 0, videos: 0, other: 0, archives: 1, bytes: 10 },
          branches: [],
          totalBranches: 0,
          maxDepth: 0,
          nestedArchiveCount: 1
        }
      })
    ).toBe(false);
    expect(
      isCleanStructuralItem({
        ...pureStruct,
        structureSummary: {
          layout: 'ads_only',
          root: { images: 0, adImages: 2, videos: 0, other: 0, archives: 0, bytes: 10 },
          branches: [],
          totalBranches: 0,
          maxDepth: 0,
          nestedArchiveCount: 0
        }
      })
    ).toBe(false);
  });

  it('batch-skips only deferred target conflicts and supports exact undo', () => {
    const conflictItem = makeItem({ key: 'c1', group: 'D', conflicts: ['target exists'], reviewIssues: ['target_conflict'] });
    const manualConflict = makeItem({ key: 'c-manual', group: 'D', conflicts: ['target exists'], reviewIssues: ['target_conflict'] });
    const scopeConflict = makeItem({ key: 'c-scope', group: 'D', conflicts: ['target exists'], reviewIssues: ['target_conflict'], scopeReviewRequired: true });
    const alreadyNew = makeItem({ key: 'c2', group: 'D', conflicts: ['target exists'], reviewIssues: ['target_conflict'] });
    const clean = makeItem({ key: 'a1', group: 'A' });
    const { rows, actions } = makeRows([
      { item: conflictItem },
      { item: manualConflict, action: { ...admissionAction(manualConflict, 'defer'), selectionOrigin: 'manual' } },
      { item: scopeConflict, action: { ...admissionAction(scopeConflict, 'defer'), selectionOrigin: 'scope-review' } },
      { item: alreadyNew, action: { ...admissionAction(alreadyNew, 'new'), selectionOrigin: 'manual' } },
      { item: clean }
    ]);

    expect(countSkipTargetConflictsEligible(rows)).toBe(1);
    const res = batchSkipTargetConflicts(rows);
    expect(res.changed).toBe(1);
    expect(actions['batch-1:c1']?.action).toBe('skip');
    expect(actions['batch-1:c-manual']?.action).toBe('defer');
    expect(actions['batch-1:c-scope']?.action).toBe('defer');
    expect(actions['batch-1:c2']?.action).toBe('new');
    expect(actions['batch-1:a1']?.action).toBe('defer');

    expect(applyBatchUndo(res.snapshots, rows)).toBe(1);
    expect(actions['batch-1:c1']?.action).toBe('defer');
    expect(actions['batch-1:c1']?.selectionOrigin).toBe('automatic');
  });

  it('batch-skips only automatic-deferred exact existing matches and refuses similar/truncated/manual/scope-review', () => {
    const exact = makeItem({ key: 'e1', group: 'B', candidates: [makeWork()], reviewIssues: ['title_exact'] });
    const similar = makeItem({ key: 's1', group: 'C', candidates: [makeWork()], reviewIssues: ['title_similar'] });
    const truncated = makeItem({ key: 't1', group: 'D', candidates: [makeWork()], candidatesTruncated: true, reviewIssues: ['title_exact'] });
    const manualDefer = makeItem({ key: 'm1', group: 'B', candidates: [makeWork()], reviewIssues: ['title_exact'] });
    const scopeDefer = makeItem({ key: 'sc1', group: 'B', candidates: [makeWork()], reviewIssues: ['title_exact'], scopeReviewRequired: true });
    const { rows, actions } = makeRows([
      { item: exact },
      { item: similar },
      { item: truncated },
      { item: manualDefer, action: { ...admissionAction(manualDefer, 'defer'), selectionOrigin: 'manual' } },
      { item: scopeDefer, action: { ...admissionAction(scopeDefer, 'defer'), selectionOrigin: 'scope-review' } }
    ]);

    expect(countSkipExactExistingMatchesEligible(rows)).toBe(1);
    const res = batchSkipExactExistingMatches(rows);
    expect(res.changed).toBe(1);
    expect(actions['batch-1:e1']?.action).toBe('skip');
    expect(actions['batch-1:s1']?.action).toBe('defer');
    expect(actions['batch-1:t1']?.action).toBe('defer');
    expect(actions['batch-1:m1']?.action).toBe('defer');
    expect(actions['batch-1:sc1']?.action).toBe('defer');
  });

  it('batch-accepts only clean structural items while preserving cancelled ads and refusing risky items', () => {
    const cleanStruct = makeItem({
      key: 'st1',
      group: 'D',
      reviewIssues: ['structure'],
      structureWarnings: ['包含多个媒体分支'],
      needsBoundaryReview: true,
      ads: [
        { relativePath: 'ad1.jpg', size: 100, automatic: true },
        { relativePath: 'keep.txt', size: 50 }
      ]
    });
    const archiveStruct = makeItem({
      key: 'st2',
      group: 'D',
      reviewIssues: ['structure'],
      structureWarnings: ['包含未解压压缩包'],
      needsBoundaryReview: true,
      structureSummary: {
        layout: 'nested_archives',
        root: { images: 5, adImages: 0, videos: 0, other: 0, archives: 1, bytes: 1000 },
        branches: [],
        totalBranches: 0,
        maxDepth: 0,
        nestedArchiveCount: 1
      }
    });
    const { rows, actions } = makeRows([
      {
        item: cleanStruct,
        action: { ...admissionAction(cleanStruct, 'defer'), selectionOrigin: 'automatic', cancelledAds: ['keep.txt'] }
      },
      { item: archiveStruct }
    ]);

    expect(countAcceptCleanStructuralEligible(rows)).toBe(1);
    const res = batchAcceptCleanStructuralItems(rows);
    expect(res.changed).toBe(1);
    expect(actions['batch-1:st1']?.action).toBe('new');
    expect(actions['batch-1:st1']?.approvedAds).toEqual(['ad1.jpg']);
    expect(actions['batch-1:st1']?.cancelledAds).toEqual(['keep.txt']);
    expect(actions['batch-1:st2']?.action).toBe('defer');

    applyBatchUndo(res.snapshots, rows);
    expect(actions['batch-1:st1']?.action).toBe('defer');
    expect(actions['batch-1:st1']?.cancelledAds).toEqual(['keep.txt']);
  });

  it('resolves clean identical-count duplicate clusters by keeping lowest order and strictly refuses heterogeneous or risky clusters', () => {
    const clean2 = makeItem({
      key: 'dup2',
      sourceRelativePath: '002 Summer Set (Mirror)',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'c-clean',
      peerCandidates: [{ sourceRelativePath: '001 Summer Set', reasons: ['核心标题一致'] }],
      summary: { images: 22, videos: 1, other: 0, bytes: 100_000, netImages: 20, adImages: 2, netBytes: 98_000 }
    });
    const clean1 = makeItem({
      key: 'dup1',
      sourceRelativePath: '001 Summer Set',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'c-clean',
      peerCandidates: [{ sourceRelativePath: '002 Summer Set (Mirror)', reasons: ['核心标题一致'] }],
      summary: { images: 20, videos: 1, other: 0, bytes: 98_000, netImages: 20, adImages: 0, netBytes: 98_000 }
    });

    const diffA = makeItem({
      key: 'diff1',
      sourceRelativePath: '003 Winter Set',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'c-diff',
      peerCandidates: [{ sourceRelativePath: '004 Winter Set HD', reasons: ['核心标题一致'] }],
      summary: { images: 20, videos: 0, other: 0, bytes: 100_000, netImages: 20, adImages: 0 }
    });
    const diffB = makeItem({
      key: 'diff2',
      sourceRelativePath: '004 Winter Set HD',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'c-diff',
      peerCandidates: [{ sourceRelativePath: '003 Winter Set', reasons: ['核心标题一致'] }],
      summary: { images: 25, videos: 0, other: 0, bytes: 130_000, netImages: 25, adImages: 0 }
    });

    const riskyA = makeItem({
      key: 'risky1',
      sourceRelativePath: '005 Autumn Set',
      group: 'D',
      conflicts: ['target exists'],
      reviewIssues: ['batch_candidate', 'target_conflict'],
      peerClusterId: 'c-risky',
      peerCandidates: [{ sourceRelativePath: '006 Autumn Set', reasons: ['核心标题一致'] }]
    });
    const riskyB = makeItem({
      key: 'risky2',
      sourceRelativePath: '006 Autumn Set',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'c-risky',
      peerCandidates: [{ sourceRelativePath: '005 Autumn Set', reasons: ['核心标题一致'] }]
    });

    const { rows, actions } = makeRows([
      { item: clean2 },
      { item: clean1 },
      { item: diffA },
      { item: diffB },
      { item: riskyA },
      { item: riskyB }
    ]);

    expect(countCleanDuplicateClustersEligible(rows)).toBe(1);
    const res = batchResolveCleanDuplicateClusters(rows);
    expect(res.changed).toBe(2);
    expect(res.skippedClusters).toBe(1);
    expect(actions['batch-1:dup1']?.action).toBe('new');
    expect(actions['batch-1:dup2']?.action).toBe('skip');
    expect(actions['batch-1:diff1']?.action).toBe('defer');
    expect(actions['batch-1:diff2']?.action).toBe('defer');
    expect(actions['batch-1:risky1']?.action).toBe('defer');
    expect(actions['batch-1:risky2']?.action).toBe('defer');

    applyBatchUndo(res.snapshots, rows);
    expect(actions['batch-1:dup1']?.action).toBe('defer');
    expect(actions['batch-1:dup2']?.action).toBe('defer');
  });

  it('keepItemAndSkipPeers promotes clean target to new, but never auto-promotes target with conflicts/candidates/structure', () => {
    const cleanTarget = makeItem({
      key: 't-clean',
      sourceRelativePath: 'Set Alpha',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerCandidates: [{ sourceRelativePath: 'Set Alpha Copy', reasons: ['重复'] }]
    });
    const cleanPeer = makeItem({
      key: 'p-clean',
      sourceRelativePath: 'Set Alpha Copy',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerCandidates: [{ sourceRelativePath: 'Set Alpha', reasons: ['重复'] }]
    });

    const { rows: rows1, actions: actions1 } = makeRows([{ item: cleanTarget }, { item: cleanPeer }]);
    const res1 = keepItemAndSkipPeers(rows1[0]!, rows1);
    expect(res1.changed).toBe(2);
    expect(actions1['batch-1:t-clean']?.action).toBe('new');
    expect(actions1['batch-1:p-clean']?.action).toBe('skip');

    const riskyTarget = makeItem({
      key: 't-risky',
      sourceRelativePath: 'Set Beta',
      group: 'D',
      candidates: [makeWork()],
      reviewIssues: ['batch_candidate', 'title_exact'],
      peerCandidates: [{ sourceRelativePath: 'Set Beta Copy', reasons: ['重复'] }]
    });
    const riskyPeer = makeItem({
      key: 'p-risky',
      sourceRelativePath: 'Set Beta Copy',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerCandidates: [{ sourceRelativePath: 'Set Beta', reasons: ['重复'] }]
    });
    const { rows: rows2, actions: actions2 } = makeRows([{ item: riskyTarget }, { item: riskyPeer }]);
    const res2 = keepItemAndSkipPeers(rows2[0]!, rows2);
    expect(res2.changed).toBe(1);
    expect(actions2['batch-1:t-risky']?.action).toBe('defer');
    expect(actions2['batch-1:p-risky']?.action).toBe('skip');

    // Truncated peerCandidates must NOT auto-promote target to new
    const truncatedTarget = makeItem({
      key: 't-trunc',
      sourceRelativePath: 'Set Gamma',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerCandidatesTruncated: true,
      peerCandidates: [{ sourceRelativePath: 'Set Gamma Copy', reasons: ['重复'] }]
    });
    const truncatedPeer = makeItem({
      key: 'p-trunc',
      sourceRelativePath: 'Set Gamma Copy',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerCandidates: [{ sourceRelativePath: 'Set Gamma', reasons: ['重复'] }]
    });
    const { rows: rows3, actions: actions3 } = makeRows([{ item: truncatedTarget }, { item: truncatedPeer }]);
    const res3 = keepItemAndSkipPeers(rows3[0]!, rows3);
    expect(res3.changed).toBe(1);
    expect(actions3['batch-1:t-trunc']?.action).toBe('defer');
    expect(actions3['batch-1:p-trunc']?.action).toBe('skip');
  });
});
