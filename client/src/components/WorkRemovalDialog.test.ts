import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  executeWorkRemoval,
  previewWorkRemoval,
  type WorkRemovalPreview,
} from '../api/work-removal';
import { RequestError } from '../api/http';
import WorkRemovalDialog from './WorkRemovalDialog.vue';
vi.mock('../api/work-removal', () => ({
  executeWorkRemoval: vi.fn(),
  previewWorkRemoval: vi.fn(),
}));
const preview: WorkRemovalPreview = {
  previewToken: 'frozen',
  work: { id: 22, creatorId: 1, title: 'Album' },
  mode: 'trash',
  localCopies: [1, 2].map((id) => ({
    id,
    postId: 30 + id,
    directoryName: `copy${id}`,
    path: `/library/copy${id}`,
    imageCount: 2,
    videoCount: 1,
    fileCount: 3,
    bytes: 100,
  })),
  fileCount: 6,
  totalBytes: 200,
  blockers: [],
  canExecute: true,
};
describe('whole-work removal confirmation', () => {
  enableAutoUnmount(afterEach);
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(previewWorkRemoval).mockResolvedValue(preview);
  });
  it('shows all copies and submits only the bound preview token', async () => {
    vi.mocked(executeWorkRemoval).mockResolvedValue({
      operationId: 1,
      workId: 22,
      mode: 'trash',
      state: 'completed',
      filesRemoved: false,
      cleanupPending: false,
    });
    const wrapper = mount(WorkRemovalDialog, {
      props: {
        workId: 22,
        creatorId: 1,
        mode: 'trash',
        revision: 'r-global',
        revisionScope: 'all',
      },
    });
    await flushPromises();
    expect(previewWorkRemoval).toHaveBeenCalledWith(
      22,
      'trash',
      'r-global',
      'all',
    );
    expect(wrapper.text()).toContain('/library/copy1');
    expect(wrapper.text()).toContain('/library/copy2');
    await wrapper.get('[data-test="confirm-work-removal"]').trigger('click');
    await flushPromises();
    expect(executeWorkRemoval).toHaveBeenCalledExactlyOnceWith(22, 'frozen');
    expect(wrapper.emitted('changed')).toHaveLength(1);
  });
  it('blocks execution for foreign identity or blockers', async () => {
    vi.mocked(previewWorkRemoval).mockResolvedValue({
      ...preview,
      work: { ...preview.work, creatorId: 2 },
    });
    const wrapper = mount(WorkRemovalDialog, {
      props: { workId: 22, creatorId: 1, mode: 'trash' },
    });
    await flushPromises();
    expect(wrapper.get('[data-test="confirm-work-removal"]').attributes('disabled')).toBeDefined();
    expect(executeWorkRemoval).not.toHaveBeenCalled();
  });
  it('invalidates a stale execution token and never repeats the mutation', async () => {
    vi.mocked(executeWorkRemoval).mockRejectedValue(
      new RequestError('scope changed', 409),
    );
    const wrapper = mount(WorkRemovalDialog, {
      props: { workId: 22, creatorId: 1, mode: 'trash' },
    });
    await flushPromises();
    await wrapper.get('[data-test="confirm-work-removal"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="confirm-work-removal"]').attributes('disabled')).toBeDefined();
    expect(wrapper.emitted('stale')).toHaveLength(1);
    expect(executeWorkRemoval).toHaveBeenCalledTimes(1);
  });
  it('keeps focus in the confirmation and does not dismiss an executing request', async () => {
    let finish!: (value: Awaited<ReturnType<typeof executeWorkRemoval>>) => void;
    vi.mocked(executeWorkRemoval).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const wrapper = mount(WorkRemovalDialog, {
      attachTo: document.body,
      props: { workId: 22, creatorId: 1, mode: 'trash' },
    });
    await flushPromises();
    expect(document.activeElement).toBe(wrapper.get('[role=dialog]').element);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(document.activeElement).toBe(wrapper.get('button').element);
    await wrapper.get('[data-test="confirm-work-removal"]').trigger('click');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wrapper.trigger('click');
    expect(wrapper.emitted('close')).toBeUndefined();
    finish({ operationId: 1, workId: 22, mode: 'trash', state: 'completed', filesRemoved: false, cleanupPending: false });
    await flushPromises();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(wrapper.emitted('close')).toHaveLength(1);
    expect(executeWorkRemoval).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('enforces §3.4 Option 3 expanded-scope checkbox only when added/modified files exist and resets on preview refresh', async () => {
    vi.mocked(executeWorkRemoval).mockResolvedValue({
      operationId: 'op-perm-1',
      workId: 22,
      mode: 'permanent',
      state: 'completed',
      filesRemoved: true,
      cleanupPending: false,
    });

    // 1. Missing-only drift -> shows warning, NO expanded-scope gate, immediate confirm without flag.
    vi.mocked(previewWorkRemoval).mockResolvedValueOnce({
      ...preview,
      mode: 'permanent',
      warnings: ['缺失 1 个文件'],
      requiresExpandedScopeConfirmation: false,
      snapshotDrift: {
        hasChanges: true,
        baselineAvailable: true,
        addedFiles: [],
        missingFiles: [{ relativePath: 'Synthetic/copy1/gone.txt', previousSize: 10 }],
        modifiedFiles: [],
      },
    });
    const missingWrapper = mount(WorkRemovalDialog, {
      props: { workId: 22, creatorId: 1, mode: 'permanent' },
    });
    await flushPromises();
    expect(missingWrapper.find('[data-test="work-removal-warnings"]').exists()).toBe(true);
    expect(missingWrapper.find('[data-test="work-removal-expanded-scope"]').exists()).toBe(false);
    expect(missingWrapper.get('[data-test="confirm-work-removal"]').attributes('disabled')).toBeUndefined();
    await missingWrapper.get('[data-test="confirm-work-removal"]').trigger('click');
    await flushPromises();
    expect(executeWorkRemoval).toHaveBeenCalledExactlyOnceWith(22, 'frozen');
    missingWrapper.unmount();

    // 2. Added + modified files -> confirm disabled until explicitly checked, then sends confirmExpandedScope: true.
    vi.mocked(executeWorkRemoval).mockClear();
    const expandedPreview: WorkRemovalPreview = {
      ...preview,
      previewToken: 'tok-expanded-1',
      mode: 'permanent',
      warnings: ['新增 1 个文件，变更 1 个文件'],
      requiresExpandedScopeConfirmation: true,
      snapshotDrift: {
        hasChanges: true,
        baselineAvailable: true,
        addedFiles: [{ relativePath: 'Synthetic/copy1/new-extra.txt', currentSize: 42 }],
        missingFiles: [],
        modifiedFiles: [{ relativePath: 'Synthetic/copy1/01.jpg', previousSize: 10, currentSize: 99 }],
      },
    };
    vi.mocked(previewWorkRemoval).mockResolvedValueOnce(expandedPreview);
    const expandedWrapper = mount(WorkRemovalDialog, {
      props: { workId: 22, creatorId: 1, mode: 'permanent' },
    });
    await flushPromises();
    expect(expandedWrapper.find('[data-test="work-removal-expanded-scope"]').exists()).toBe(true);
    expect(expandedWrapper.get('[data-test="work-removal-expanded-scope-list"]').text()).toContain('Synthetic/copy1/new-extra.txt');
    expect(expandedWrapper.get('[data-test="work-removal-expanded-scope-list"]').text()).toContain('Synthetic/copy1/01.jpg');
    const checkbox = expandedWrapper.get('[data-test="confirm-expanded-scope-checkbox"]');
    expect((checkbox.element as HTMLInputElement).checked).toBe(false);
    expect(expandedWrapper.get('[data-test="confirm-work-removal"]').attributes('disabled')).toBeDefined();

    // Check box -> confirm becomes enabled -> trigger execute -> fails 409 -> checkbox resets immediately!
    await checkbox.setValue(true);
    expect(expandedWrapper.get('[data-test="confirm-work-removal"]').attributes('disabled')).toBeUndefined();
    vi.mocked(executeWorkRemoval).mockRejectedValueOnce(new RequestError('scope changed', 409));
    await expandedWrapper.get('[data-test="confirm-work-removal"]').trigger('click');
    await flushPromises();
    expect(executeWorkRemoval).toHaveBeenCalledWith(22, 'tok-expanded-1', { confirmExpandedScope: true });
    expect((expandedWrapper.get('[data-test="confirm-expanded-scope-checkbox"]').element as HTMLInputElement).checked).toBe(false);

    // Refresh preview -> checkbox stays unchecked and disabled confirm until re-checked.
    vi.mocked(previewWorkRemoval).mockResolvedValueOnce({
      ...expandedPreview,
      previewToken: 'tok-expanded-2',
    });
    const refreshBtn = expandedWrapper
      .findAll('button')
      .find((btn) => btn.text().length > 0 && btn.attributes('data-test') !== 'confirm-work-removal' && btn.text() !== expandedWrapper.findAll('button')[0]!.text());
    expect(refreshBtn).toBeDefined();
    await refreshBtn!.trigger('click');
    await flushPromises();
    expect((expandedWrapper.get('[data-test="confirm-expanded-scope-checkbox"]').element as HTMLInputElement).checked).toBe(false);
    expect(expandedWrapper.get('[data-test="confirm-work-removal"]').attributes('disabled')).toBeDefined();

    // Toggling unavailable=true clears checkbox immediately; toggling back keeps it cleared until refresh.
    await expandedWrapper.get('[data-test="confirm-expanded-scope-checkbox"]').setValue(true);
    await expandedWrapper.setProps({ unavailable: true });
    await flushPromises();
    expect((expandedWrapper.get('[data-test="confirm-expanded-scope-checkbox"]').element as HTMLInputElement).checked).toBe(false);
    await expandedWrapper.setProps({ unavailable: false });
    await flushPromises();
    vi.mocked(previewWorkRemoval).mockResolvedValueOnce({
      ...expandedPreview,
      previewToken: 'tok-expanded-3',
    });
    const refreshAfterUnavailable = expandedWrapper
      .findAll('button')
      .find((btn) => btn.text().length > 0 && btn.attributes('data-test') !== 'confirm-work-removal' && btn.text() !== expandedWrapper.findAll('button')[0]!.text());
    await refreshAfterUnavailable!.trigger('click');
    await flushPromises();

    // Re-check and complete cleanly -> checkbox locks disabled once result is present.
    await expandedWrapper.get('[data-test="confirm-expanded-scope-checkbox"]').setValue(true);
    await expandedWrapper.get('[data-test="confirm-work-removal"]').trigger('click');
    await flushPromises();
    expect(executeWorkRemoval).toHaveBeenLastCalledWith(22, 'tok-expanded-3', { confirmExpandedScope: true });
    expect(expandedWrapper.emitted('changed')).toHaveLength(1);
    expect(expandedWrapper.get('[data-test="confirm-expanded-scope-checkbox"]').attributes('disabled')).toBeDefined();
    expandedWrapper.unmount();
  });

  it('preserves server 409 message when parent marks unavailable and emits refresh when canRefreshUnavailable is enabled', async () => {
    vi.mocked(previewWorkRemoval).mockRejectedValueOnce(new RequestError('Catalog revision drifted on server', 409));
    const wrapper = mount(WorkRemovalDialog, {
      props: {
        workId: 22,
        creatorId: 1,
        mode: 'trash',
        unavailable: false,
        canRefreshUnavailable: true,
      },
    });
    await flushPromises();
    expect(wrapper.emitted('stale')).toHaveLength(1);
    expect(wrapper.get('[role="alert"]').text()).toBe('Catalog revision drifted on server');

    // Parent flips unavailable=true after @stale -> must NOT overwrite the specific 409 message
    await wrapper.setProps({ unavailable: true });
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe('Catalog revision drifted on server');

    // Refresh button stays enabled because canRefreshUnavailable=true and emits 'refresh'
    const refreshBtn = wrapper.get('[data-test="refresh-work-removal-preview"]');
    expect(refreshBtn.attributes('disabled')).toBeUndefined();
    await refreshBtn.trigger('click');
    expect(wrapper.emitted('refresh')).toHaveLength(1);
    wrapper.unmount();
  });

  it('renders #operationId and result.message on non-completed removal results', async () => {
    vi.mocked(previewWorkRemoval).mockResolvedValueOnce({ ...preview, mode: 'permanent' });
    vi.mocked(executeWorkRemoval).mockResolvedValueOnce({
      operationId: 'op-cleanup-42',
      workId: 22,
      mode: 'permanent',
      state: 'cleanup_pending',
      filesRemoved: true,
      cleanupPending: true,
      recoveryPending: false,
      message: 'Quarantine cleanup retry scheduled'
    });
    const wrapper = mount(WorkRemovalDialog, {
      props: { workId: 22, creatorId: 1, mode: 'permanent' }
    });
    await flushPromises();
    await wrapper.get('[data-test="confirm-work-removal"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="work-removal-operation-id"]').text()).toBe('#op-cleanup-42');
    expect(wrapper.get('[data-test="work-removal-result-message"]').text()).toBe('Quarantine cleanup retry scheduled');
    wrapper.unmount();
  });
});
