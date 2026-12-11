import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter, RouterLink } from 'vue-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import CostuanWorkspace from './CostuanWorkspace.vue';
import { fetchDownloadCreators, fetchDownloadTaskPage, fetchMetadataCreators } from '../api/creator-sync';
import { fetchSourceReuse } from '../api/source-reuse';
import {
  fetchArchiveBridgeStatus,
  fetchLocalIngestJobs,
  fetchLocalIngestOperation,
  fetchLocalIngestSettings,
  planArchiveDownloadTasks,
  rotateArchiveBridgeToken,
  smokeTestLocalIngestRecycleBin
} from '../api/gallery';
import type { LocalIngestJob, LocalIngestOperation, LocalIngestSettings } from '../types/api';

vi.mock('../components/FirstCollectionSelector.vue', () => ({
  default: { template: '<div data-test="first-collection-stub" />' }
}));
vi.mock('../api/creator-sync', () => ({
  fetchDownloadCreators: vi.fn(),
  fetchDownloadTaskPage: vi.fn(),
  fetchMetadataCreators: vi.fn()
}));
vi.mock('../api/source-reuse', () => ({
  fetchSourceReuse: vi.fn()
}));
vi.mock('../api/gallery', () => ({
  fetchArchiveBridgeStatus: vi.fn(),
  planArchiveDownloadTasks: vi.fn(),
  rotateArchiveBridgeToken: vi.fn(),
  fetchLocalIngestInboxCreators: vi.fn(),
  fetchLocalIngestJobs: vi.fn(),
  fetchLocalIngestOperation: vi.fn(),
  fetchLocalIngestSettings: vi.fn(),
  retryLocalIngestCleanup: vi.fn(),
  runLocalIngestBatch: vi.fn(),
  runLocalIngestJob: vi.fn(),
  saveLocalIngestSettings: vi.fn(),
  saveLocalIngestAllowlist: vi.fn(),
  scanLocalIngestInbox: vi.fn(),
  smokeTestLocalIngestRecycleBin: vi.fn(),
  validateLocalIngestSettings: vi.fn()
}));

const baseSettings: LocalIngestSettings = {
  libraryRoot: 'X:\\gallery',
  inboxRoot: 'X:\\configured-inbox',
  processingRoot: 'X:\\processing',
  sevenZipPath: 'C:\\Tools\\7z.exe',
  fileStableSeconds: 5,
  recycleAfterIngest: true,
  maxExtractionDepth: 2,
  allowlist: ['测试博主'],
  archivePasswordConfigured: true
};

const idleOperation: LocalIngestOperation = {
  state: 'idle',
  kind: null,
  startedAt: null,
  updatedAt: null,
  elapsedMs: 0,
  message: null,
  run: null,
  lastCompleted: null
};

const awaitingReviewJob: LocalIngestJob = {
  id: 77,
  archiveDownloadTaskId: 101,
  sourceWorkId: 202,
  creatorId: 19,
  creatorName: '测试博主',
  sourceArchivePath: 'X:\\configured-inbox\\测试博主\\001.7z',
  sourceArchiveName: '001.7z',
  sourceArchiveSize: 1024,
  sourceArchiveMtime: 1_700_000_000_000,
  sourceArchiveSha256: 'abc123',
  status: 'awaiting_review',
  phase: 'validating',
  validationStatus: 'failed',
  cleanupStatus: 'not_ready',
  processingPath: 'X:\\processing\\job-77',
  targetPath: null,
  errorCode: 'UNKNOWN_FILES',
  errorDetail: 'contains unknown files',
  summary: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z'
};

async function mountWorkspace(workspace: 'source' | 'staging' | 'ingest') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/creator-admission/costuan', name: 'costuan-admission', component: CostuanWorkspace },
      { path: '/creator-admission/review', name: 'local-review', component: { template: '<div data-test="review-page" />' } }
    ]
  });
  await router.push({ name: 'costuan-admission', query: { workspace } });
  await router.isReady();
  const wrapper = mount(CostuanWorkspace, { global: { plugins: [router] } });
  return { wrapper, router };
}

describe('CostuanWorkspace UX quick-wins', () => {
  enableAutoUnmount(afterEach);

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    vi.mocked(fetchMetadataCreators).mockResolvedValue({
      summary: {
        sourceCreators: 0,
        sourceCollections: 0,
        taskTotal: 0,
        tasks: { pending: 0, claimed: 0, completed: 0, not_found: 0, failed: 0, cancelled: 0 }
      },
      items: [],
      page: 1,
      limit: 20,
      total: 0,
      hasMore: false
    });
    vi.mocked(fetchDownloadCreators).mockResolvedValue({
      summary: { creators: 0, total: 0, pending: 0, downloading: 0, downloaded: 0, ingested: 0, failed: 0 },
      items: [],
      page: 1,
      limit: 20,
      total: 0,
      hasMore: false
    });
    vi.mocked(fetchDownloadTaskPage).mockResolvedValue({ items: [], page: 1, limit: 50, total: 0, hasMore: false });
    vi.mocked(fetchArchiveBridgeStatus).mockResolvedValue({ configured: false });
    vi.mocked(fetchLocalIngestSettings).mockResolvedValue(baseSettings);
    vi.mocked(fetchLocalIngestOperation).mockResolvedValue(idleOperation);
    vi.mocked(fetchLocalIngestJobs).mockResolvedValue({
      summary: { total: 1, pending: 0, running: 0, ingested: 0, awaitingReview: 1, failed: 0 },
      creators: [
        {
          creatorId: 19,
          creatorName: '测试博主',
          total: 1,
          pending: 0,
          running: 0,
          ingested: 0,
          awaitingReview: 1,
          failed: 0,
          progressPercent: 0,
          isCurrent: false
        }
      ],
      items: [awaitingReviewJob],
      total: 1,
      page: 1,
      limit: 50,
      hasMore: false
    });
    vi.mocked(smokeTestLocalIngestRecycleBin).mockResolvedValue({
      targetPath: 'X:\\processing\\sentinel',
      recycled: true
    });
    vi.mocked(planArchiveDownloadTasks).mockResolvedValue({
      targetRoot: 'X:\\configured-inbox',
      created: 0,
      existing: 0,
      skippedWithoutDelivery: 0,
      removedOutOfScope: 0,
      reconciledLocal: 0
    });
  });

  it('starts with an empty neutral inboxRoot before settings load and adopts configured settings once loaded', async () => {
    let resolveSettings!: (value: LocalIngestSettings) => void;
    vi.mocked(fetchLocalIngestSettings).mockImplementationOnce(
      () => new Promise(resolve => { resolveSettings = resolve; })
    );

    const { wrapper } = await mountWorkspace('staging');
    await flushPromises();

    const input = wrapper.get('input[autocomplete="off"]');
    expect((input.element as HTMLInputElement).value).toBe('');
    expect(input.attributes('placeholder')).toBeTruthy();
    expect(input.attributes('placeholder')).not.toMatch(/[A-Za-z]:\\/);

    resolveSettings(baseSettings);
    await flushPromises();
    expect((input.element as HTMLInputElement).value).toBe('X:\\configured-inbox');
  });

  it('uses neutral current-volume wording for the recycle bin smoke test notice', async () => {
    const { wrapper } = await mountWorkspace('ingest');
    await flushPromises();

    await wrapper.get('[data-test="open-ingest-settings"]').trigger('click');
    await wrapper.get('[data-test="smoke-local-ingest-recycle"]').trigger('click');
    await flushPromises();

    const notice = wrapper.get('[data-test="local-ingest-notice"]').text();
    expect(notice).toBe('当前入库卷回收站测试通过，哨兵文件已移入 Windows 回收站。');
    expect(notice).not.toContain('G:');
  });

  it('renders the Stage 3 awaiting_review action as a RouterLink to /creator-admission/review', async () => {
    const { wrapper, router } = await mountWorkspace('ingest');
    await flushPromises();

    await wrapper.get('[data-test="local-ingest-creators"] button').trigger('click');
    await flushPromises();

    const reviewLinks = wrapper.findAllComponents(RouterLink);
    expect(reviewLinks).toHaveLength(1);
    const link = wrapper.get('[data-test="review-local-ingest-job"]');
    expect(link.attributes('href')).toBe('/creator-admission/review?kind=stage3&jobId=77&creatorId=19');

    await link.trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/creator-admission/review?kind=stage3&jobId=77&creatorId=19');
  });

  it('mounts read-only SourceReuseReview collapsed by default in Stage 1 with zero requests until expanded', async () => {
    vi.mocked(fetchSourceReuse).mockResolvedValue({
      items: [
        {
          collectionId: 10,
          sourceOrder: '001',
          creatorName: '测试博主',
          rawTitle: '已满足作品',
          status: 'existing',
          reason: '本地已有可靠对应作品'
        }
      ],
      total: 1,
      page: 1,
      limit: 20,
      hasMore: false
    });

    const { wrapper } = await mountWorkspace('source');
    await flushPromises();

    const details = wrapper.findAll('details').find((el) => el.text().includes('本地作品与来源关联说明（只读）'));
    expect(details).toBeDefined();
    expect((details!.element as HTMLDetailsElement).open).toBe(false);
    expect(fetchSourceReuse).not.toHaveBeenCalled();

    (details!.element as HTMLDetailsElement).open = true;
    await details!.trigger('toggle');
    await flushPromises();

    expect(fetchSourceReuse).toHaveBeenCalledExactlyOnceWith(1, { signal: expect.any(AbortSignal) });
    expect(details!.text()).toContain('测试博主 · 已满足作品');
    expect(details!.text()).toContain('本地已有无需获取');
  });

  it('displays neutral shared bridge token notice when rotating the archive bridge token in Stage 2', async () => {
    vi.mocked(rotateArchiveBridgeToken).mockResolvedValue({ token: 'synthetic-shared-bridge-token' });
    const { wrapper } = await mountWorkspace('staging');
    await flushPromises();

    const rotateBtn = wrapper.findAll('button').find((b) => b.text().includes('生成插件连接密钥'));
    expect(rotateBtn).toBeDefined();
    await rotateBtn!.trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('请立即复制到转存插件配置（多源转存助手与 Costuan 助手共用此密钥）；页面刷新后不再显示');
    expect(wrapper.text()).not.toContain('请立即复制到 CostuanArchiveManager');
  });
});
