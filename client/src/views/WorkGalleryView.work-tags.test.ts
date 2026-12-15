import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchCanonicalCreator, fetchCanonicalCreatorWork, fetchFolder, fetchGalleryVideoPlayback, fetchImage } from '../api/gallery';
import { attachWorkTags, fetchWorkTags } from '../api/work-tags';
import { galleryTestRouter, workDetail } from '../../test/work-gallery-fixtures';
import WorkGalleryView from './WorkGalleryView.vue';
import { useAuthStore } from '../stores/auth';

vi.mock('../api/gallery', () => ({
  fetchFolder: vi.fn().mockResolvedValue({ canonicalCreatorId: null }),
  fetchImage: vi.fn(),
  fetchCanonicalCreator: vi.fn(),
  fetchCanonicalCreatorWork: vi.fn(),
  fetchGalleryVideoPlayback: vi.fn()
}));

vi.mock('../api/work-tags', () => ({
  fetchWorkTags: vi.fn(),
  attachWorkTags: vi.fn(),
  detachWorkTag: vi.fn(),
  updateWorkTag: vi.fn(),
  createWorkTag: vi.fn(),
  deleteWorkTag: vi.fn()
}));

describe('WorkGalleryView PR-1 work tags & PR #58 removal guard decoupling', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    window.localStorage.clear();
    vi.mocked(fetchCanonicalCreator).mockResolvedValue({
      creator: { id: 166, key: 'creator:166', identityType: 'creator', canonicalCreatorId: 166, canonicalName: 'SynthCreator', name: 'SynthCreator' }
    } as Awaited<ReturnType<typeof fetchCanonicalCreator>>);
    vi.mocked(fetchWorkTags).mockResolvedValue({
      items: [],
      pinnedItems: [],
      countsByNamespace: { ip: 0, character: 0, costume: 0, theme: 0, general: 0 }
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('allows admin tagging on legacy post_id IS NULL works via resolvedWorkId while keeping WorkRemoval menu hidden (PR #58 guard)', async () => {
    const authStore = useAuthStore();
    authStore.$patch({
      enabled: false,
      authenticated: true,
      role: 'admin',
      capabilities: {
        canManageLibrary: true,
        canDeleteMedia: true,
        canAccessSettings: true,
        canUseSharedLikes: true,
        canUseLocalFavorites: false,
        canUseSharedCollections: true,
        canUseLocalCollections: false
      }
    });

    vi.mocked(fetchCanonicalCreatorWork).mockResolvedValue({
      ...workDetail(),
      canonicalWorkId: undefined,
      resolvedWorkId: 9001,
      canonicalWorkRemovable: false,
      workTags: [
        {
          id: 7,
          namespace: 'ip',
          slug: 'ip:stellar',
          displayName: 'Stellar',
          source: 'manual',
          status: 'active',
          confidence: null,
          isPinned: false
        }
      ]
    });
    vi.mocked(attachWorkTags).mockResolvedValue({
      workId: 9001,
      attachedTagIds: [8],
      activeTags: [
        { id: 7, namespace: 'ip', slug: 'ip:stellar', displayName: 'Stellar', source: 'manual', status: 'active', confidence: null, isPinned: false },
        { id: 8, namespace: 'theme', slug: 'theme:night', displayName: 'Night', source: 'manual', status: 'active', confidence: null, isPinned: false }
      ]
    });

    const router = galleryTestRouter();
    await router.push('/library/creators/166/works/123');
    const wrapper = mount(WorkGalleryView, {
      props: { creatorId: '166', postId: '123' },
      global: { plugins: [router] }
    });
    await flushPromises();

    // PR #58 safety: trash menu is NOT rendered for legacy post_id IS NULL work
    expect(wrapper.find('[data-test="work-gallery-more"]').exists()).toBe(false);
    // Tagging IS enabled using resolvedWorkId=9001
    expect(wrapper.find('[data-test="work-tag-bar"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="work-tag-add-toggle"]').exists()).toBe(true);

    await wrapper.get('[data-test="work-tag-add-toggle"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="work-tag-search-input"]').setValue('Night');
    await wrapper.get('[data-test="work-tag-create-attach"]').trigger('click');
    await flushPromises();
    expect(attachWorkTags).toHaveBeenCalledWith(9001, {
      createTag: { namespace: 'theme', displayName: 'Night' }
    });
    expect(wrapper.findAll('[data-test="work-tag-chip"]')).toHaveLength(2);
    wrapper.unmount();
  });

  it('preserves WorkRemoval menu when canonicalWorkRemovable is true on explicit works', async () => {
    const authStore = useAuthStore();
    authStore.$patch({
      enabled: false,
      authenticated: true,
      role: 'admin',
      capabilities: {
        canManageLibrary: true,
        canDeleteMedia: true,
        canAccessSettings: true,
        canUseSharedLikes: true,
        canUseLocalFavorites: false,
        canUseSharedCollections: true,
        canUseLocalCollections: false
      }
    });

    vi.mocked(fetchCanonicalCreatorWork).mockResolvedValue({
      ...workDetail(),
      canonicalWorkId: 9002,
      resolvedWorkId: 9002,
      canonicalWorkRemovable: true,
      workTags: []
    });

    const router = galleryTestRouter();
    await router.push('/library/creators/166/works/123');
    const wrapper = mount(WorkGalleryView, {
      props: { creatorId: '166', postId: '123' },
      global: { plugins: [router] }
    });
    await flushPromises();

    expect(wrapper.find('[data-test="work-gallery-more"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="work-tag-add-toggle"]').exists()).toBe(true);
    wrapper.unmount();
  });
});
