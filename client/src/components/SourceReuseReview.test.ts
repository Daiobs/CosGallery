import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SourceReuseReview from './SourceReuseReview.vue';
import { fetchSourceReuse } from '../api/source-reuse';
vi.mock('../api/source-reuse', () => ({ fetchSourceReuse: vi.fn() }));
describe('SourceReuseReview', () => {
  beforeEach(() => vi.clearAllMocks());
  it('reads only when expanded, explains reuse and review, and paginates', async () => {
    vi.mocked(fetchSourceReuse).mockResolvedValue({ items: [
      { creatorId: 1, creatorName: '样本', collectionId: 1, sourceOrder: '001', rawTitle: '女巫', normalizedTitle: '女巫', status: 'reuse', reason: '唯一候选', satisfied: true, ruleVersion: '1' },
      { creatorId: 1, creatorName: '样本', collectionId: 1, sourceOrder: '002', rawTitle: '少女', normalizedTitle: '少女', status: 'review', reason: '多个候选', satisfied: false, ruleVersion: '1' }
    ], total: 101, page: 1, limit: 20, hasMore: true });
    const wrapper = mount(SourceReuseReview);
    expect(fetchSourceReuse).not.toHaveBeenCalled();
    wrapper.get('details').element.open = true;
    await wrapper.get('details').trigger('toggle'); await flushPromises();
    expect(fetchSourceReuse).toHaveBeenCalledWith(1, { signal: expect.any(AbortSignal) });
    expect(wrapper.text()).toContain('本地已有无需获取');
    expect(wrapper.text()).toContain('待确认原因：多个候选');
    expect(wrapper.text()).toContain('共 101 条');
    await wrapper.findAll('button').at(-1)!.trigger('click'); await flushPromises();
    expect(fetchSourceReuse).toHaveBeenLastCalledWith(2, { signal: expect.any(AbortSignal) });
  });
  it('reports read errors without an execution action', async () => {
    vi.mocked(fetchSourceReuse).mockRejectedValue(new Error('offline'));
    const wrapper = mount(SourceReuseReview);
    await wrapper.get('button').trigger('click'); await flushPromises();
    expect(wrapper.get('[role=alert]').text()).toContain('未执行任何关联操作');
    expect(wrapper.findAll('button')).toHaveLength(1);
  });
  it('R28-04: aborts in-flight fetch on deactivate and resumes loading when reactivated while still expanded', async () => {
    let resolveFirst!: (value: Awaited<ReturnType<typeof fetchSourceReuse>>) => void;
    let firstSignal: AbortSignal | undefined;
    vi.mocked(fetchSourceReuse)
      .mockImplementationOnce((_page, options?: { signal?: AbortSignal }) => {
        firstSignal = options?.signal;
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      })
      .mockResolvedValueOnce({
        items: [
          { creatorId: 1, creatorName: '复原博主', collectionId: 2, sourceOrder: '003', rawTitle: '归来', normalizedTitle: '归来', status: 'reuse', reason: '重新读取成功', satisfied: true, ruleVersion: '1' }
        ],
        total: 1,
        page: 1,
        limit: 20,
        hasMore: false
      });

    const wrapper = mount(SourceReuseReview, { props: { active: true } });
    wrapper.get('details').element.open = true;
    await wrapper.get('details').trigger('toggle');
    expect(fetchSourceReuse).toHaveBeenCalledTimes(1);

    // Switch away to another Stage while first request is still in-flight
    await wrapper.setProps({ active: false });
    expect(firstSignal?.aborted).toBe(true);

    // Stale first response arrives after deactivation -> must be ignored
    resolveFirst({
      items: [
        { creatorId: 9, creatorName: '过期结果', collectionId: 9, sourceOrder: '009', rawTitle: '过期', normalizedTitle: '过期', status: 'reuse', reason: '不应展示', satisfied: true, ruleVersion: '1' }
      ],
      total: 1,
      page: 1,
      limit: 20,
      hasMore: false
    });
    await flushPromises();
    expect(wrapper.text()).not.toContain('过期结果');

    // Return to Stage 1 while <details> is still open -> must automatically resume loading!
    await wrapper.setProps({ active: true });
    await flushPromises();
    expect(fetchSourceReuse).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain('复原博主');
    expect(wrapper.text()).toContain('重新读取成功');

    // Toggling inactive -> active again after data is loaded must NOT double-fetch
    await wrapper.setProps({ active: false });
    await wrapper.setProps({ active: true });
    await flushPromises();
    expect(fetchSourceReuse).toHaveBeenCalledTimes(2);
  });

  it('R28-04: ignores AbortError without showing alert and aborts in-flight fetch on unmount', async () => {
    let signalRef: AbortSignal | undefined;
    vi.mocked(fetchSourceReuse).mockImplementationOnce((_page, options?: { signal?: AbortSignal }) => {
      signalRef = options?.signal;
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    const wrapper = mount(SourceReuseReview, { props: { active: true } });
    wrapper.get('details').element.open = true;
    await wrapper.get('details').trigger('toggle');
    await wrapper.setProps({ active: false });
    await flushPromises();
    expect(signalRef?.aborted).toBe(true);
    expect(wrapper.find('[role=alert]').exists()).toBe(false);

    // Unmount aborts any new in-flight request cleanly
    let secondSignal: AbortSignal | undefined;
    vi.mocked(fetchSourceReuse).mockImplementationOnce((_page, options?: { signal?: AbortSignal }) => {
      secondSignal = options?.signal;
      return new Promise(() => {});
    });
    await wrapper.setProps({ active: true });
    expect(secondSignal?.aborted).toBe(false);
    wrapper.unmount();
    expect(secondSignal?.aborted).toBe(true);
  });
});
