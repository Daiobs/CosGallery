import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { galleryTestRouter, workDetail } from '../../test/work-gallery-fixtures';
import FolderGrid from '../components/FolderGrid.vue';
import { i18n } from '../locales';
import { useAppStore } from '../stores/app';
import { useFoldersStore } from '../stores/folders';
import { useFolderStoriesStore } from '../stores/folder-stories';
import type { AppStatus, FolderSummary } from '../types/api';
import FolderView from './FolderView.vue';
import { fetchFolder } from '../api/gallery';
vi.mock('../api/gallery', () => ({ fetchFolder: vi.fn().mockResolvedValue({ canonicalCreatorId: null }) }));

describe('FolderView work navigation opt-in', () => {
  enableAutoUnmount(afterEach);
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(fetchFolder).mockReset().mockResolvedValue({ canonicalCreatorId: null } as FolderSummary);
  });
  it('maps an old slug using the server canonical ID before fetching physical works or stories', async () => {
    vi.mocked(fetchFolder).mockResolvedValue({ id: 836, canonicalCreatorId: 2 } as FolderSummary);
    const load = vi.spyOn(useFoldersStore(), 'loadFolder').mockResolvedValue();
    const stories = vi.spyOn(useFolderStoriesStore(), 'fetchStories').mockResolvedValue();
    const router = galleryTestRouter();
    await router.push('/f/folder-10');
    mount(FolderView, { props: { slug: 'folder-10' }, global: { plugins: [router] } });
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/library/2');
    expect(load).not.toHaveBeenCalled();
    expect(stories).not.toHaveBeenCalled();
  });
  it('ignores an old slug mapping when a later navigation resolves first', async () => {
    let old!: (folder: FolderSummary) => void;
    vi.mocked(fetchFolder).mockImplementationOnce(() => new Promise(resolve => { old = resolve; }));
    const router = galleryTestRouter();
    await router.push('/f/folder-10');
    const wrapper = mount(FolderView, { props: { slug: 'folder-10' }, global: { plugins: [router] } });
    vi.mocked(fetchFolder).mockResolvedValueOnce({ canonicalCreatorId: 166 } as FolderSummary);
    await wrapper.setProps({ slug: 'lunana' });
    await flushPromises();
    old({ canonicalCreatorId: 2 } as FolderSummary);
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/library/166');
  });
  it.each([undefined, 'post', 'work-gallery'] as const)('passes API mode %s explicitly, without inferring it from carousel items', async (mode) => {
    const folders = useFoldersStore();
    folders.currentFolder = {
      id: 7, slug: 'creator', name: 'Creator', description: null, folderPath: 'Creator', breadcrumb: null,
      contentRating: 'R15', imageCount: 1, videoCount: 0, workNavigationMode: mode
    } as FolderSummary;
    folders.currentImages = [workDetail()];
    folders.currentHasMore = false;
    const load = vi.spyOn(folders, 'loadFolder').mockResolvedValue();
    vi.spyOn(useFolderStoriesStore(), 'fetchStories').mockResolvedValue();
    const router = galleryTestRouter();
    await router.push('/f/creator');
    const wrapper = mount(FolderView, {
      props: { slug: 'creator' },
      global: { plugins: [router], stubs: { FolderGrid: true, FolderHeader: true, InfiniteLoader: true, StoriesModal: true } }
    });
    await flushPromises();
    expect(load).toHaveBeenCalledWith('creator', true, undefined);
    expect(wrapper.getComponent(FolderGrid).props('navigationMode')).toBe(mode ?? 'post');
  });

  it('localizes folder empty, error, rebuilding, and stories retry copy in zh locale', async () => {
    i18n.global.locale.value = 'zh';
    const appStore = useAppStore();
    const folders = useFoldersStore();
    const stories = useFolderStoriesStore();
    vi.spyOn(folders, 'loadFolder').mockResolvedValue();
    vi.spyOn(stories, 'fetchStories').mockResolvedValue();

    const router = galleryTestRouter();
    await router.push('/f/creator');

    // 1. Library unavailable
    appStore.$patch({
      stats: { storage: { available: false, reason: 'Offline disk' }, scan: { isScanning: false, scanReason: null } } as unknown as AppStatus
    });
    const unavailableWrapper = mount(FolderView, { props: { slug: 'creator' }, global: { plugins: [router] } });
    await flushPromises();
    expect(unavailableWrapper.text()).toContain('图库存储不可用');
    expect(unavailableWrapper.text()).not.toContain('Library storage unavailable');
    unavailableWrapper.unmount();

    // 2. Rebuilding index
    appStore.$patch({
      stats: { storage: { available: true, reason: null }, scan: { isScanning: true, scanReason: 'rebuild' } } as unknown as AppStatus
    });
    const rebuildingWrapper = mount(FolderView, { props: { slug: 'creator' }, global: { plugins: [router] } });
    await flushPromises();
    expect(rebuildingWrapper.text()).toContain('正在重建图库索引');
    expect(rebuildingWrapper.text()).not.toContain('Rebuilding the library index');
    rebuildingWrapper.unmount();

    // 3. Load error
    appStore.$patch({
      stats: { storage: { available: true, reason: null }, scan: { isScanning: false, scanReason: null } } as unknown as AppStatus
    });
    folders.folderError = 'Boom';
    const errorWrapper = mount(FolderView, { props: { slug: 'creator' }, global: { plugins: [router] } });
    await flushPromises();
    expect(errorWrapper.text()).toContain('无法加载文件夹');
    expect(errorWrapper.text()).not.toContain('Could not load folder');
    errorWrapper.unmount();

    // 4. Empty posts + stories error retry button
    folders.folderError = null;
    folders.currentFolder = {
      id: 7, slug: 'creator', name: 'Creator', description: null, folderPath: 'Creator', breadcrumb: null,
      contentRating: 'R15', imageCount: 0, videoCount: 1
    } as FolderSummary;
    folders.currentImages = [];
    stories.listError = 'Stories failed';
    const emptyWrapper = mount(FolderView, {
      props: { slug: 'creator' },
      global: { plugins: [router], stubs: { FolderHeader: true, StoriesModal: true } }
    });
    await flushPromises();
    expect(emptyWrapper.text()).toContain('重试故事');
    expect(emptyWrapper.text()).not.toContain('Retry Stories');
    expect(emptyWrapper.text()).toContain('此文件夹暂无帖子');
    expect(emptyWrapper.text()).not.toContain('No posts in this folder');
    emptyWrapper.unmount();

    // 5. Empty direct posts when folder is null
    folders.currentFolder = null;
    stories.listError = null;
    const noDirectWrapper = mount(FolderView, { props: { slug: 'creator' }, global: { plugins: [router] } });
    await flushPromises();
    expect(noDirectWrapper.text()).toContain('此应用文件夹没有直接帖子');
    expect(noDirectWrapper.text()).not.toContain('No direct posts in this app folder');
    noDirectWrapper.unmount();
  });
});
