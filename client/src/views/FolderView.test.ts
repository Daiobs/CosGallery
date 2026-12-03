import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { computed, defineComponent, h } from 'vue';
import { createMemoryHistory, createRouter, RouterView, useRoute, useRouter } from 'vue-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { galleryTestRouter, workDetail } from '../../test/work-gallery-fixtures';
import FolderGrid from '../components/FolderGrid.vue';
import { i18n } from '../locales';
import { useAppStore } from '../stores/app';
import { useAuthStore } from '../stores/auth';
import { useFoldersStore } from '../stores/folders';
import { useFolderStoriesStore } from '../stores/folder-stories';
import { useLikesStore } from '../stores/likes';
import type { AppStatus, FeedItem, FolderSummary, LikesMode } from '../types/api';
import FolderView from './FolderView.vue';
import { fetchFolder, fetchLikes, likeImage, unlikeImage } from '../api/gallery';
vi.mock('../api/gallery', () => ({
  fetchFolder: vi.fn().mockResolvedValue({ canonicalCreatorId: null }),
  fetchLikes: vi.fn().mockResolvedValue({ items: [] }),
  likeImage: vi.fn().mockResolvedValue({}),
  unlikeImage: vi.fn().mockResolvedValue({})
}));

describe('FolderView work navigation opt-in', () => {
  enableAutoUnmount(afterEach);
  beforeEach(() => {
    setActivePinia(createPinia());
    i18n.global.locale.value = 'en';
    vi.mocked(fetchFolder).mockReset().mockResolvedValue({ canonicalCreatorId: null } as FolderSummary);
    vi.mocked(fetchLikes).mockReset().mockResolvedValue({ items: [], total: 0, page: 1, limit: 100, hasMore: false } as Awaited<ReturnType<typeof fetchLikes>>);
    vi.mocked(likeImage).mockReset().mockResolvedValue({} as Awaited<ReturnType<typeof likeImage>>);
    vi.mocked(unlikeImage).mockReset().mockResolvedValue({} as Awaited<ReturnType<typeof unlikeImage>>);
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

  it('forwards tab=likes when redirecting a folder to its canonical creator', async () => {
    vi.mocked(fetchFolder).mockResolvedValue({ id: 836, canonicalCreatorId: 2 } as FolderSummary);
    const router = galleryTestRouter();
    await router.push('/f/folder-10?tab=likes');
    mount(FolderView, { props: { slug: 'folder-10' }, global: { plugins: [router] } });
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/library/2?tab=likes');
  });
});

function createLikedFeedItem(id: number, folderSlug = 'animal-planet'): FeedItem {
  return {
    id,
    folderId: folderSlug === 'animal-planet' ? 1 : 2,
    folderSlug,
    folderName: folderSlug,
    folderPath: folderSlug,
    folderBreadcrumb: null,
    filename: `post-${id}.jpg`,
    width: 1200,
    height: 1500,
    mediaType: 'image',
    durationMs: null,
    isAnimated: false,
    thumbnailUrl: `/thumbnails/${id}.webp`,
    previewUrl: `/previews/${id}.webp`,
    sortTimestamp: id,
    takenAt: id
  };
}

const folderFixture: FolderSummary = {
  id: 1,
  slug: 'animal-planet',
  name: 'Animal Planet',
  description: null,
  folderPath: 'animal-planet',
  breadcrumb: null,
  imageCount: 4,
  videoCount: 0,
  latestImageMtimeMs: 123,
  avatarImageId: null,
  avatarUrl: null,
  workNavigationMode: 'work-gallery'
};

const modalBackgroundHarness = defineComponent({
  setup() {
    const route = useRoute();
    const router = useRouter();
    const appStore = useAppStore();
    const displayRoute = computed(() =>
      route.name === 'image' && appStore.imageModalBackgroundPath
        ? router.resolve(appStore.imageModalBackgroundPath)
        : route
    );

    return () => h(RouterView, { route: displayRoute.value });
  }
});

async function mountFolderWithLikes(items: FeedItem[], path = '/f/animal-planet?tab=likes&keep=1', mode: LikesMode = 'shared') {
  const pinia = createPinia();
  setActivePinia(pinia);
  i18n.global.locale.value = 'en';
  useAuthStore().$patch({ likesMode: mode });
  const likesStore = useLikesStore();
  likesStore.syncFromItems(items, mode);
  likesStore.initialized = true;
  const foldersStore = useFoldersStore();
  const loadFolderSpy = vi.spyOn(foldersStore, 'loadFolder').mockImplementation(async () => {
    foldersStore.currentFolder = folderFixture;
    foldersStore.currentImages = [createLikedFeedItem(11), createLikedFeedItem(12), createLikedFeedItem(13), createLikedFeedItem(99)];
    foldersStore.currentHasMore = false;
  });
  vi.spyOn(useFolderStoriesStore(), 'fetchStories').mockResolvedValue();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/f/:slug', name: 'folder', component: FolderView, props: true },
      { path: '/post/:id', name: 'image', component: defineComponent({ render: () => h('div') }) }
    ]
  });
  await router.push(path);
  await router.isReady();
  const wrapper = mount(modalBackgroundHarness, {
    global: {
      plugins: [pinia, router],
      stubs: {
        FolderHeader: true,
        StoriesModal: true,
        Avatar: true,
        InfiniteLoader: true,
        FolderGrid: {
          props: { items: Array, navigationMode: String, albumGrid: Boolean },
          template: '<div data-test="folder-grid" :data-nav="navigationMode" :data-album-grid="String(Boolean(albumGrid))">{{ items.map(item => item.id).join(",") }}</div>'
        }
      }
    }
  });
  await flushPromises();

  return { wrapper, router, likesStore, loadFolderSpy };
}

describe('FolderView Likes tab', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(fetchFolder).mockReset().mockResolvedValue({ canonicalCreatorId: null } as FolderSummary);
    vi.mocked(likeImage).mockReset().mockResolvedValue({} as Awaited<ReturnType<typeof likeImage>>);
    vi.mocked(unlikeImage).mockReset().mockResolvedValue({} as Awaited<ReturnType<typeof unlikeImage>>);
  });

  it('shows only likes for the current folder, uses post navigation mode, and avoids refetching when switching tabs', async () => {
    const { wrapper, router, loadFolderSpy } = await mountFolderWithLikes([
      createLikedFeedItem(11),
      createLikedFeedItem(100, 'other-folder'),
      createLikedFeedItem(13)
    ]);
    expect(wrapper.get('[data-test="folder-grid"]').text()).toBe('11,13');
    expect(wrapper.get('[data-test="folder-grid"]').attributes('data-nav')).toBe('post');
    expect(wrapper.get('[data-test="folder-grid"]').attributes('data-album-grid')).toBe('true');
    expect(loadFolderSpy).toHaveBeenCalledTimes(1);

    await wrapper.get('button[aria-label="Posts"]').trigger('click');
    await flushPromises();
    expect(loadFolderSpy).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-test="folder-grid"]').attributes('data-nav')).toBe('work-gallery');

    await wrapper.get('button[aria-label="Likes"]').trigger('click');
    await flushPromises();
    expect(loadFolderSpy).toHaveBeenCalledTimes(1);
    expect(router.currentRoute.value.query.tab).toBe('likes');
    expect(wrapper.get('[data-test="folder-grid"]').text()).toBe('11,13');
  });

  it.each<LikesMode>(['shared', 'local'])('returns to Posts after the final %s like is removed in the modal', async (mode) => {
    const { wrapper, router, likesStore } = await mountFolderWithLikes(
      [createLikedFeedItem(11), createLikedFeedItem(100, 'other-folder')],
      undefined,
      mode
    );
    const backgroundPath = router.currentRoute.value.fullPath;
    useAppStore().setImageModalBackground(backgroundPath);
    await router.push({ name: 'image', params: { id: '11' }, query: router.currentRoute.value.query });
    await flushPromises();

    await likesStore.toggleLike(createLikedFeedItem(11));
    await flushPromises();

    expect(router.currentRoute.value.name).toBe('image');
    expect(wrapper.find('button[aria-label="Likes"], button[aria-label="Favorites"]').exists()).toBe(false);

    await router.replace(backgroundPath);
    await flushPromises();

    expect(router.currentRoute.value.query).toEqual({ keep: '1' });
    expect(wrapper.get('button[aria-label="Posts"]').attributes('aria-pressed')).toBe('true');
    expect(wrapper.get('[data-test="folder-grid"]').text()).toBe('11,12,13,99');
  });
});
