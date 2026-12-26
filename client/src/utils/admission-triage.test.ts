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
  extractVariantDifferentiatorSignature,
  isCleanStructuralItem,
  keepItemAndSkipPeers,
  matchesIssueFilter,
  netAdmissionSummary,
  planCleanDuplicateClusterResolutions,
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
      label: '与登记数量一致'
    });
    expect(compareAdmissionCounts(pending, makeWork({ images: 17, videos: 2 }))).toEqual({
      exactMatch: false,
      imageDelta: 3,
      videoDelta: -1,
      label: '待入库比登记数 +3 图 / -1 视频'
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

  it('compares peer sizes by net bytes in both directions, including legacy attachment-only deductions', () => {
    const pending = makeItem({
      key: 'pending',
      summary: { images: 20, videos: 1, other: 1, bytes: 120_000, netBytes: 100_000, adOther: 1 }
    });
    const legacy = makeItem({
      key: 'legacy',
      summary: { images: 20, videos: 1, other: 1, bytes: 120_000 },
      ads: [{ relativePath: 'readme.txt', size: 10_000 }]
    });
    const clean = makeItem({ key: 'clean' });
    expect(comparePeerCounts(pending, legacy)).toBe('净媒体数一致（体积不同）');
    expect(comparePeerCounts(legacy, pending)).toBe('净媒体数一致（体积不同）');
    expect(comparePeerCounts(pending, clean)).toBe('净媒体数与体积一致');
    expect(comparePeerCounts(clean, pending)).toBe('净媒体数与体积一致');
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

  it('resolves clean identical-manifest duplicate clusters by keeping lowest order and strictly refuses heterogeneous or risky clusters', () => {
    const clean2 = makeItem({
      key: 'dup2',
      sourceRelativePath: '002 Summer Set (Mirror)',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'c-clean',
      mediaManifestSignature: 'manifest-summer-identical-001',
      peerCandidates: [{ sourceRelativePath: '001 Summer Set', reasons: ['核心标题一致'], matchKind: 'exact' }],
      summary: { images: 22, videos: 1, other: 0, bytes: 100_000, netImages: 20, adImages: 2, netBytes: 98_000 }
    });
    const clean1 = makeItem({
      key: 'dup1',
      sourceRelativePath: '001 Summer Set',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'c-clean',
      mediaManifestSignature: 'manifest-summer-identical-001',
      peerCandidates: [{ sourceRelativePath: '002 Summer Set (Mirror)', reasons: ['核心标题一致'], matchKind: 'exact' }],
      summary: { images: 20, videos: 1, other: 0, bytes: 98_000, netImages: 20, adImages: 0, netBytes: 98_000 }
    });

    const diffA = makeItem({
      key: 'diff1',
      sourceRelativePath: '003 Winter Set',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'c-diff',
      mediaManifestSignature: 'manifest-winter-a',
      peerCandidates: [{ sourceRelativePath: '004 Winter Set HD', reasons: ['核心标题一致'], matchKind: 'exact' }],
      summary: { images: 20, videos: 0, other: 0, bytes: 100_000, netImages: 20, adImages: 0, netBytes: 100_000 }
    });
    const diffB = makeItem({
      key: 'diff2',
      sourceRelativePath: '004 Winter Set HD',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'c-diff',
      mediaManifestSignature: 'manifest-winter-b',
      peerCandidates: [{ sourceRelativePath: '003 Winter Set', reasons: ['核心标题一致'], matchKind: 'exact' }],
      summary: { images: 25, videos: 0, other: 0, bytes: 130_000, netImages: 25, adImages: 0, netBytes: 130_000 }
    });

    const riskyA = makeItem({
      key: 'risky1',
      sourceRelativePath: '005 Autumn Set',
      group: 'D',
      conflicts: ['target exists'],
      reviewIssues: ['batch_candidate', 'target_conflict'],
      peerClusterId: 'c-risky',
      mediaManifestSignature: 'manifest-autumn',
      peerCandidates: [{ sourceRelativePath: '006 Autumn Set', reasons: ['核心标题一致'], matchKind: 'exact' }]
    });
    const riskyB = makeItem({
      key: 'risky2',
      sourceRelativePath: '006 Autumn Set',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'c-risky',
      mediaManifestSignature: 'manifest-autumn',
      peerCandidates: [{ sourceRelativePath: '005 Autumn Set', reasons: ['核心标题一致'], matchKind: 'exact' }]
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
    const plans = planCleanDuplicateClusterResolutions(rows);
    expect(plans).toHaveLength(1);
    expect(plans[0]!.keeper.item.key).toBe('dup1');
    expect(plans[0]!.toSkip.map((r) => r.item.key)).toEqual(['dup2']);

    const res = batchResolveCleanDuplicateClusters(rows);
    expect(res.changed).toBe(2);
    expect(res.skippedClusters).toBe(1);
    expect(actions['batch-1:dup1']?.action).toBe('new');
    expect(actions['batch-1:dup1']?.reason).toContain('同清单重复');
    expect(actions['batch-1:dup2']?.action).toBe('skip');
    expect(actions['batch-1:dup2']?.reason).toContain('001 Summer Set');
    expect(actions['batch-1:diff1']?.action).toBe('defer');
    expect(actions['batch-1:diff2']?.action).toBe('defer');
    expect(actions['batch-1:risky1']?.action).toBe('defer');
    expect(actions['batch-1:risky2']?.action).toBe('defer');

    applyBatchUndo(res.snapshots, rows);
    expect(actions['batch-1:dup1']?.action).toBe('defer');
    expect(actions['batch-1:dup2']?.action).toBe('defer');
  });

  it('RSI Clue B: refuses false-positive duplicate batch skip on part/edition/version/date splits, differing bytes/manifest, weak/series/transitive edges, and legacy drafts', () => {
    // 1. Differentiator extraction sanity
    expect(extractVariantDifferentiatorSignature('Set Alpha Part A')).not.toBe(
      extractVariantDifferentiatorSignature('Set Alpha Part B')
    );
    expect(extractVariantDifferentiatorSignature('春日写真 (上)')).not.toBe(
      extractVariantDifferentiatorSignature('春日写真 (下)')
    );
    expect(extractVariantDifferentiatorSignature('Bunny RED.Ver')).not.toBe(
      extractVariantDifferentiatorSignature('Bunny BLUE.Ver')
    );
    expect(extractVariantDifferentiatorSignature('School Set V1')).not.toBe(
      extractVariantDifferentiatorSignature('School Set V2')
    );
    expect(extractVariantDifferentiatorSignature('2024年03月 樱花')).not.toBe(
      extractVariantDifferentiatorSignature('2025年03月 樱花')
    );
    expect(extractVariantDifferentiatorSignature('限定主题 完整版')).not.toBe(
      extractVariantDifferentiatorSignature('限定主题')
    );

    const makePair = (
      id: string,
      pathA: string,
      pathB: string,
      overridesA: Partial<AdmissionItem> = {},
      overridesB: Partial<AdmissionItem> = {},
      matchKind: 'exact' | 'candidate' | 'version' | 'weak' | 'series' | undefined = 'exact'
    ) => {
      const a = makeItem({
        key: `${id}-a`,
        sourceRelativePath: pathA,
        group: 'C',
        reviewIssues: ['batch_candidate'],
        peerClusterId: `cl-${id}`,
        mediaManifestSignature: `sig-${id}`,
        summary: { images: 40, videos: 0, other: 0, bytes: 80_000_000, netImages: 40, adImages: 0, netBytes: 80_000_000 },
        peerCandidates: [{ sourceRelativePath: pathB, reasons: ['候选'], ...(matchKind ? { matchKind } : {}) }],
        ...overridesA
      });
      const b = makeItem({
        key: `${id}-b`,
        sourceRelativePath: pathB,
        group: 'C',
        reviewIssues: ['batch_candidate'],
        peerClusterId: `cl-${id}`,
        mediaManifestSignature: `sig-${id}`,
        summary: { images: 40, videos: 0, other: 0, bytes: 80_000_000, netImages: 40, adImages: 0, netBytes: 80_000_000 },
        peerCandidates: [{ sourceRelativePath: pathA, reasons: ['候选'], ...(matchKind ? { matchKind } : {}) }],
        ...overridesB
      });
      return makeRows([{ item: a }, { item: b }]).rows;
    };

    // Part A vs Part B — refused even if manifest signature somehow collided
    expect(countCleanDuplicateClustersEligible(makePair('part', '010 Maid Part A', '011 Maid Part B'))).toBe(0);
    // (上) vs (下)
    expect(countCleanDuplicateClustersEligible(makePair('split', '020 温泉 (上)', '021 温泉 (下)'))).toBe(0);
    // RED.Ver vs BLUE.Ver
    expect(countCleanDuplicateClustersEligible(makePair('color', 'Bunny RED.Ver', 'Bunny BLUE.Ver'))).toBe(0);
    // V1 vs V2
    expect(countCleanDuplicateClustersEligible(makePair('ver', 'Uniform V1', 'Uniform V2'))).toBe(0);
    // Different release year/month
    expect(countCleanDuplicateClustersEligible(makePair('date', '2024年03月 校园', '2025年03月 校园'))).toBe(0);
    // Same counts (40P) but different bytes (80MB compressed vs 850MB HD)
    expect(
      countCleanDuplicateClustersEligible(
        makePair(
          'bytes',
          '001 LowRes Set',
          '002 HD Set',
          { summary: { images: 40, videos: 0, other: 0, bytes: 80_000_000, netImages: 40, adImages: 0, netBytes: 80_000_000 } },
          { summary: { images: 40, videos: 0, other: 0, bytes: 850_000_000, netImages: 40, adImages: 0, netBytes: 850_000_000 } }
        )
      )
    ).toBe(0);
    // Same counts & same total bytes, but different file manifest signatures
    expect(
      countCleanDuplicateClustersEligible(
        makePair('sig', '001 Set X', '002 Set X Mirror', { mediaManifestSignature: 'sig-1' }, { mediaManifestSignature: 'sig-2' })
      )
    ).toBe(0);
    // Legacy draft lacking mediaManifestSignature -> fail closed
    expect(
      countCleanDuplicateClustersEligible(
        makePair('legacy', '001 Legacy', '002 Legacy Copy', { mediaManifestSignature: undefined }, { mediaManifestSignature: undefined })
      )
    ).toBe(0);
    // Weak / version / series / omitted matchKind -> refused
    expect(countCleanDuplicateClustersEligible(makePair('weak', 'Set A', 'Set A Copy', {}, {}, 'weak'))).toBe(0);
    expect(countCleanDuplicateClustersEligible(makePair('version', 'Set A', 'Set A Copy', {}, {}, 'version'))).toBe(0);
    expect(countCleanDuplicateClustersEligible(makePair('series', 'Set A', 'Set A Copy', {}, {}, 'series'))).toBe(0);
    expect(
      countCleanDuplicateClustersEligible(
        makePair(
          'nokind',
          'Set A',
          'Set A Copy',
          { peerCandidates: [{ sourceRelativePath: 'Set A Copy', reasons: ['候选'] }] },
          { peerCandidates: [{ sourceRelativePath: 'Set A', reasons: ['候选'] }] }
        )
      )
    ).toBe(0);

    // Transitive-only chain A <-> B <-> C (A has NO direct edge to C) -> refused even when bridge B is sorted first as keeper!
    const chainA = makeItem({
      key: 'ch-a',
      sourceRelativePath: '005 02 Cat',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'cl-chain',
      mediaManifestSignature: 'sig-chain',
      summary: { images: 20, videos: 0, other: 0, bytes: 50_000, netImages: 20, adImages: 0, netBytes: 50_000 },
      peerCandidates: [{ sourceRelativePath: '002 Cat', reasons: ['精确'], matchKind: 'exact' }]
    });
    const chainB = makeItem({
      key: 'ch-b',
      sourceRelativePath: '002 Cat',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'cl-chain',
      mediaManifestSignature: 'sig-chain',
      summary: { images: 20, videos: 0, other: 0, bytes: 50_000, netImages: 20, adImages: 0, netBytes: 50_000 },
      peerCandidates: [
        { sourceRelativePath: '005 02 Cat', reasons: ['精确'], matchKind: 'exact' },
        { sourceRelativePath: 'Cat', reasons: ['候选'], matchKind: 'candidate' }
      ]
    });
    const chainC = makeItem({
      key: 'ch-c',
      sourceRelativePath: 'Cat',
      group: 'C',
      reviewIssues: ['batch_candidate'],
      peerClusterId: 'cl-chain',
      mediaManifestSignature: 'sig-chain',
      summary: { images: 20, videos: 0, other: 0, bytes: 50_000, netImages: 20, adImages: 0, netBytes: 50_000 },
      peerCandidates: [{ sourceRelativePath: '002 Cat', reasons: ['候选'], matchKind: 'candidate' }]
    });
    expect(countCleanDuplicateClustersEligible(makeRows([{ item: chainA }, { item: chainB }, { item: chainC }]).rows)).toBe(0);

    // Red-Team P2-2: bare years, CJK-adjacent tokens, hyphenated splits, single-letter/suffix Ver, and cosplay edition markers
    expect(extractVariantDifferentiatorSignature('2024 樱花')).not.toBe(extractVariantDifferentiatorSignature('2025 樱花'));
    expect(extractVariantDifferentiatorSignature('樱花Part1')).not.toBe(extractVariantDifferentiatorSignature('樱花Part2'));
    expect(extractVariantDifferentiatorSignature('女仆V1')).not.toBe(extractVariantDifferentiatorSignature('女仆V2'));
    expect(extractVariantDifferentiatorSignature('温泉-上')).not.toBe(extractVariantDifferentiatorSignature('温泉-下'));
    expect(extractVariantDifferentiatorSignature('Bunny Ver.A')).not.toBe(extractVariantDifferentiatorSignature('Bunny Ver.B'));
    expect(extractVariantDifferentiatorSignature('Bunny A.Ver')).not.toBe(extractVariantDifferentiatorSignature('Bunny B.Ver'));
    expect(extractVariantDifferentiatorSignature('Bunny RED-Ver')).not.toBe(extractVariantDifferentiatorSignature('Bunny BLUE-Ver'));
    expect(extractVariantDifferentiatorSignature('樱花 未修')).not.toBe(extractVariantDifferentiatorSignature('樱花 精修'));
    expect(extractVariantDifferentiatorSignature('樱花 4K')).not.toBe(extractVariantDifferentiatorSignature('樱花 RAW'));
    // Ordinary words ending in 'ver' must NOT falsely match named_ver
    expect(extractVariantDifferentiatorSignature('Silver Cover')).toBe('');
    expect(countCleanDuplicateClustersEligible(makePair('bare-year', '2024 樱花', '2025 樱花', {}, {}, 'candidate'))).toBe(0);
    expect(countCleanDuplicateClustersEligible(makePair('cjk-part', '樱花Part1', '樱花Part2', {}, {}, 'candidate'))).toBe(0);
    expect(countCleanDuplicateClustersEligible(makePair('hyphen-split', '温泉-上', '温泉-下', {}, {}, 'candidate'))).toBe(0);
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
