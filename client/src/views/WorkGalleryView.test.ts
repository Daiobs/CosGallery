import { readFileSync } from 'node:fs';
import path from 'node:path';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchCanonicalCreator, fetchCanonicalCreatorWork, fetchGalleryVideoPlayback, fetchImage, fetchFolder } from '../api/gallery';
import { useAppStore } from '../stores/app';
import { galleryTestRouter, mediaItem, mixedOrientationItems, workDetail } from '../../test/work-gallery-fixtures';
import WorkGalleryView from './WorkGalleryView.vue';
import PostView from './PostView.vue';
import { useAuthStore } from '../stores/auth';
import { useCreatorReadingStore } from '../stores/creator-reading';
import { useJustifiedAlbumGridPreference } from '../composables/useJustifiedAlbumGridPreference';
import type { AppStatus, CanonicalWorkSummary } from '../types/api';
import { RequestError } from '../api/http';

vi.mock('../api/gallery', () => ({
  fetchFolder: vi.fn().mockResolvedValue({ canonicalCreatorId: null }),
  fetchImage: vi.fn(),
  fetchCanonicalCreator: vi.fn(),
  fetchCanonicalCreatorWork: vi.fn(),
  fetchGalleryVideoPlayback: vi.fn()
}));

// Keep the real Viewer and playback state machine mounted. JSDOM does not
// register Vidstack's browser custom elements, so supply its player contract.
class GalleryMediaPlayer extends HTMLElement {
  src: unknown = '';
  paused = true;
  muted = true;
  duration = 0;
  currentTime = 0;
  get state() { return { source: this.src || { src: '' }, canPlay: false }; }
  async play() { this.paused = false; }
  async pause() { this.paused = true; }
}
customElements.define('media-player', GalleryMediaPlayer);
const fetchMock = vi.mocked(fetchImage);
const fetchCanonicalCreatorMock = vi.mocked(fetchCanonicalCreator);
const fetchCanonicalWorkMock = vi.mocked(fetchCanonicalCreatorWork);
const source = readFileSync(path.resolve(process.cwd(), 'src/views/WorkGalleryView.vue'), 'utf8');

describe('WorkGalleryView', () => {
  enableAutoUnmount(afterEach);
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.clear();
    useJustifiedAlbumGridPreference().setEnabled(false);
    fetchMock.mockReset().mockResolvedValue(workDetail());
    vi.mocked(fetchGalleryVideoPlayback).mockReset().mockImplementation(async mediaId => ({
      originalUrl: `/api/gallery/media/${mediaId}/original`, originalMimeType: 'video/mp4',
      previewUrl: `/api/gallery/media/${mediaId}/preview`, previewReady: false
    }));
    vi.mocked(fetchFolder).mockReset().mockResolvedValue({ canonicalCreatorId: null } as Awaited<ReturnType<typeof fetchFolder>>);
    fetchCanonicalCreatorMock.mockReset().mockResolvedValue({
      creator: {
        id: 166,
        key: 'creator:166',
        identityType: 'creator',
        canonicalCreatorId: 166,
        canonicalName: 'lunana',
        name: 'lunana'
      }
    } as Awaited<ReturnType<typeof fetchCanonicalCreator>>);
    fetchCanonicalWorkMock.mockReset().mockResolvedValue(workDetail());
  });

  async function render(postId = '123', slug = 'creator') {
    const router = galleryTestRouter();
    await router.push(`/f/${slug}/works/${postId}`);
    const wrapper = mount(WorkGalleryView, { attachTo: document.body, props: { postId, slug }, global: { plugins: [router] } });
    await flushPromises();
    return { wrapper, router };
  }

  async function renderCanonical(returnTo = '/library/166?loaded=2', media?: string) {
    const router = galleryTestRouter();
    await router.push({
      name: 'canonical-work-gallery',
      params: { creatorId: '166', postId: '123' },
      query: { returnTo, ...(media ? { media } : {}) }
    });
    const wrapper = mount(WorkGalleryView, {
      attachTo: document.body,
      props: { creatorId: '166', postId: '123' },
      global: { plugins: [router] }
    });
    await flushPromises();
    return { wrapper, router };
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }

  it('shows real media and a non-first Viewer before delayed auxiliary creator data', async () => {
    const name = deferred<Awaited<ReturnType<typeof fetchCanonicalCreator>>>();
    fetchCanonicalCreatorMock.mockReturnValueOnce(name.promise);
    const { wrapper } = await renderCanonical('/library/166', '704');
    expect(wrapper.findAll('article')).toHaveLength(5);
    expect(wrapper.attributes('aria-busy')).toBe('false');
    expect(wrapper.getComponent(PostView).props('authorizedWork')?.mediaItems).toHaveLength(5);
    expect(fetchGalleryVideoPlayback).toHaveBeenCalledExactlyOnceWith(704, expect.any(AbortSignal));
    expect((wrapper.get('media-player').element as GalleryMediaPlayer).src).toEqual({
      src: '/api/gallery/media/704/original', type: 'video/mp4'
    });
    const grid = wrapper.get('.work-gallery__grid').element;
    name.resolve({ creator: { id: 166, canonicalCreatorId: 166, identityType: 'creator', name: 'Resolved name' } } as Awaited<ReturnType<typeof fetchCanonicalCreator>>);
    await flushPromises();
    expect(wrapper.get('.work-gallery__creator').text()).toBe('Resolved name');
    expect(wrapper.get('.work-gallery__grid').element).toBe(grid);
    expect(fetchCanonicalWorkMock).toHaveBeenCalledTimes(1);
  });

  it.each([new Error('Offline'), new RequestError('Temporary server failure', 500)])('keeps valid detail after ordinary auxiliary failure: %s', async cause => {
    fetchCanonicalCreatorMock.mockRejectedValueOnce(cause);
    const { wrapper } = await renderCanonical();
    expect(wrapper.findAll('article')).toHaveLength(5);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  it.each([401, 403, 404, 503])('does not downgrade authoritative creator error %i after detail is visible', async status => {
    const name = deferred<Awaited<ReturnType<typeof fetchCanonicalCreator>>>();
    fetchCanonicalCreatorMock.mockReturnValueOnce(name.promise);
    const { wrapper } = await renderCanonical();
    expect(wrapper.findAll('article')).toHaveLength(5);
    name.reject(new RequestError('Authoritative failure', status));
    await flushPromises();
    expect(wrapper.findAll('article')).toHaveLength(0);
    expect(wrapper.text()).toContain('Authoritative failure');
  });

  it('does not let a late detail overwrite an earlier authoritative creator rejection', async () => {
    const detail = deferred<Awaited<ReturnType<typeof fetchCanonicalCreatorWork>>>();
    fetchCanonicalWorkMock.mockReturnValueOnce(detail.promise);
    fetchCanonicalCreatorMock.mockRejectedValueOnce(new RequestError('Creator unavailable', 404));
    const { wrapper } = await renderCanonical();
    detail.resolve(workDetail());
    await flushPromises();
    expect(wrapper.findAll('article')).toHaveLength(0);
    expect(wrapper.text()).toContain('Creator unavailable');
  });

  it.each(['name', 'error', 'detail'])('isolates late A %s when switching to creator B', async late => {
    const name = deferred<Awaited<ReturnType<typeof fetchCanonicalCreator>>>();
    const detail = deferred<Awaited<ReturnType<typeof fetchCanonicalCreatorWork>>>();
    fetchCanonicalCreatorMock.mockReturnValueOnce(name.promise);
    if (late === 'detail') fetchCanonicalWorkMock.mockReturnValueOnce(detail.promise);
    const { wrapper } = await renderCanonical();
    fetchCanonicalCreatorMock.mockResolvedValueOnce({ creator: { id: 167, canonicalCreatorId: 167, identityType: 'creator', name: 'Creator B' } } as Awaited<ReturnType<typeof fetchCanonicalCreator>>);
    fetchCanonicalWorkMock.mockResolvedValueOnce({ ...workDetail(), id: 124, caption: 'Work B' });
    await wrapper.setProps({ creatorId: '167', postId: '124' });
    await flushPromises();
    if (late === 'error') name.reject(new RequestError('Old forbidden', 403));
    else name.resolve({ creator: { id: 166, canonicalCreatorId: 166, identityType: 'creator', name: 'Old A' } } as Awaited<ReturnType<typeof fetchCanonicalCreator>>);
    detail.resolve(workDetail());
    await flushPromises();
    expect(wrapper.get('.work-gallery__creator').text()).toBe('Creator B');
    expect(wrapper.get('h1').text()).toBe('Work B');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  it('invalidates a saved display name without refetching the complete work', async () => {
    const { creator } = await fetchCanonicalCreator(166);
    fetchCanonicalCreatorMock.mockClear();
    useCreatorReadingStore().save('166', { creator, items: [], total: 0, nextPage: 1, hasMore: false, scrollY: 0 });
    const { wrapper } = await renderCanonical();
    expect(fetchCanonicalCreatorMock).not.toHaveBeenCalled();
    const grid = wrapper.get('.work-gallery__grid').element;
    useCreatorReadingStore().invalidate();
    await flushPromises();
    expect(fetchCanonicalCreatorMock).toHaveBeenCalledExactlyOnceWith(166);
    expect(fetchCanonicalWorkMock).toHaveBeenCalledTimes(1);
    expect(wrapper.get('.work-gallery__grid').element).toBe(grid);
  });

  it('discards a name response from the previous reading generation', async () => {
    const old = deferred<Awaited<ReturnType<typeof fetchCanonicalCreator>>>();
    fetchCanonicalCreatorMock.mockReturnValueOnce(old.promise);
    const { wrapper } = await renderCanonical();
    useCreatorReadingStore().invalidate();
    await flushPromises();
    old.reject(new RequestError('Stale denial', 403));
    await flushPromises();
    expect(wrapper.get('.work-gallery__creator').text()).toBe('lunana');
    expect(wrapper.findAll('article')).toHaveLength(5);
    expect(fetchCanonicalWorkMock).toHaveBeenCalledTimes(1);
  });

  it('handles a late auxiliary rejection after unmount without changing another page', async () => {
    const old = deferred<Awaited<ReturnType<typeof fetchCanonicalCreator>>>();
    fetchCanonicalCreatorMock.mockReturnValueOnce(old.promise);
    const { wrapper } = await renderCanonical();
    wrapper.unmount();
    const next = await renderCanonical();
    old.reject(new RequestError('Unmounted denial', 403));
    await flushPromises();
    expect(next.wrapper.findAll('article')).toHaveLength(5);
    expect(next.wrapper.text()).not.toContain('Unmounted denial');
  });

  it('uses the canonical display name while retaining the original directory identity', async () => {
    fetchCanonicalWorkMock.mockResolvedValue({ ...workDetail(), caption: null,
      carouselTitle: 'Blue Theme 2 (Night)', sourcePath: 'Creator/NO.032 Blue Theme 2 (Night) [31P]' });
    const { wrapper } = await renderCanonical();
    expect(wrapper.get('h1').text()).toBe('Blue Theme 2 (Night)');
    expect(wrapper.get('h1').text()).not.toContain('NO.032');
  });

  it('renders all media by position, not API input order, type or aspect ratio', async () => {
    const detail = workDetail();
    detail.mediaItems!.reverse();
    fetchMock.mockResolvedValue(detail);
    const { wrapper } = await render();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(123);
    expect(wrapper.get('h1').text()).toBe('Creator NO.033 Work');
    expect(wrapper.get('.work-gallery__counts').text()).toBe('3 images · 2 videos · 5 items');
    expect(wrapper.findAll('article').map((card) => card.attributes('data-position'))).toEqual(['1', '2', '3', '4', '5']);
    expect(wrapper.findAll('img').every((img) => img.attributes('loading') === 'lazy')).toBe(true);
    expect(wrapper.findAll('a[aria-label]').every((link) => /Open item \d+, (image|video):/.test(link.attributes('aria-label') ?? ''))).toBe(true);
    expect(wrapper.findAll('.work-media-card__video')).toHaveLength(2);
    expect(wrapper.findAll('.work-media-card__link')).toHaveLength(5);
    expect(wrapper.findAll('.work-media-card__duration').map((label) => label.text())).toEqual(['1:02', '1:02']);
    expect(wrapper.find('video, media-player, video-media-player').exists()).toBe(false);
    expect(fetchGalleryVideoPlayback).not.toHaveBeenCalled();
    expect(wrapper.findAll('img').every(img => getComputedStyle(img.element).objectFit === 'cover')).toBe(true);
    expect(wrapper.get('.work-gallery__back').attributes('href')).toBe('/f/creator');
  });

  it('redirects a valid legacy work to its canonical route only after physical owner verification', async () => {
    vi.mocked(fetchFolder).mockResolvedValue({ canonicalCreatorId: 166 } as Awaited<ReturnType<typeof fetchFolder>>);
    const { router } = await render();
    expect(router.currentRoute.value.fullPath).toBe('/library/166/works/123');
  });

  it('does not broaden a legacy wrong-Folder work to another directory of the same creator', async () => {
    fetchMock.mockResolvedValue({ ...workDetail(), folderSlug: 'other-physical-folder' });
    vi.mocked(fetchFolder).mockResolvedValue({ canonicalCreatorId: 166 } as Awaited<ReturnType<typeof fetchFolder>>);
    const { router, wrapper } = await render();
    expect(router.currentRoute.value.fullPath).toBe('/f/creator/works/123');
    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    expect(fetchFolder).not.toHaveBeenCalled();
  });

  it('loads a canonical-owned work and carries its aggregated creator return path into the viewer', async () => {
    const { wrapper, router } = await renderCanonical();
    expect(fetchCanonicalWorkMock).toHaveBeenCalledExactlyOnceWith(166, 123);
    expect(fetchCanonicalCreatorMock).toHaveBeenCalledExactlyOnceWith(166);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(wrapper.get('.work-gallery__creator').text()).toBe('lunana');
    expect(wrapper.get('.work-gallery__back').attributes('href')).toBe('/library/166?loaded=2');

    const grid = wrapper.get('.work-gallery__grid').element;
    await wrapper.get('[data-position="2"] a').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.name).toBe('canonical-work-gallery');
    expect(router.currentRoute.value.params.postId).toBe('123');
    expect(router.currentRoute.value.query).toEqual({ media: '702' });
    expect(useAppStore().imageModalBackgroundPath).toBeNull();
    expect(wrapper.get('.work-gallery__grid').element).toBe(grid);
    expect(fetchCanonicalWorkMock).toHaveBeenCalledTimes(1);
  });

  it('never adopts a cached summary as detail and loads only the selected album once for a media deep link', async () => {
    const { mediaItems, ...cover } = workDetail();
    const summary: CanonicalWorkSummary = { ...cover, representation: 'summary', postType: 'carousel',
      itemCount: 5, imageCount: 3, videoCount: 2 };
    const { creator } = await fetchCanonicalCreator(166);
    fetchCanonicalCreatorMock.mockClear();
    useCreatorReadingStore().save('166', { creator, items: [summary, { ...summary, id: 124 }],
      total: 2, nextPage: 2, hasMore: false, scrollY: 500 });

    const { wrapper, router } = await renderCanonical('/library/166?loaded=2', '704');
    expect(fetchCanonicalWorkMock).toHaveBeenCalledExactlyOnceWith(166, 123);
    expect(wrapper.findAll('article')).toHaveLength(5);
    expect(fetchCanonicalCreatorMock).not.toHaveBeenCalled();
    expect(wrapper.getComponent(PostView).props('authorizedWork')?.mediaItems).toHaveLength(5);
    expect(router.currentRoute.value.query.media).toBe('704');
    const grid = wrapper.get('.work-gallery__grid').element;
    await router.replace({ path: router.currentRoute.value.path, query: { media: '703' } });
    await flushPromises();
    expect(wrapper.getComponent(PostView).props('authorizedWork')?.mediaItems).toHaveLength(5);
    wrapper.getComponent(PostView).vm.$emit('close');
    await flushPromises();
    expect(router.currentRoute.value.query.media).toBeUndefined();
    expect(wrapper.get('.work-gallery__grid').element).toBe(grid);
    expect(fetchCanonicalWorkMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(useCreatorReadingStore().pages['166']?.items).toHaveLength(2);
    expect(useCreatorReadingStore().pages['166']?.items.every(item => !('mediaItems' in item))).toBe(true);
  });

  it('does not accept a canonical return path for a different creator', async () => {
    const { wrapper } = await renderCanonical('/library/999?page=4');
    expect(wrapper.get('.work-gallery__back').attributes('href')).toBe('/library/166');
  });

  it('does not reload for initial stats hydration but does reload for a later completed scan', async () => {
    await renderCanonical();
    const app = useAppStore();
    app.stats = { indexedPosts: 100, storage: { available: true }, scan: { lastCompletedScan: { id: 1 } } } as AppStatus;
    await flushPromises();
    expect(fetchCanonicalWorkMock).toHaveBeenCalledTimes(1);
    app.stats = { ...app.stats, scan: { ...app.stats.scan, lastCompletedScan: { ...app.stats.scan.lastCompletedScan!, id: 2 } } };
    await flushPromises();
    expect(fetchCanonicalWorkMock).toHaveBeenCalledTimes(2);
  });

  it('revalidates retained canonical data after authorization changes and removes unauthorized media', async () => {
    const { wrapper } = await renderCanonical();
    await wrapper.get('[data-position="2"] a').trigger('click');
    await flushPromises();
    expect(wrapper.findComponent(PostView).exists()).toBe(true);
    fetchCanonicalWorkMock.mockRejectedValueOnce(new Error('Access revoked'));
    useAuthStore().authenticated = !useAuthStore().authenticated;
    await flushPromises();
    expect(fetchCanonicalWorkMock).toHaveBeenCalledTimes(2);
    expect(wrapper.findComponent(PostView).exists()).toBe(false);
    expect(wrapper.text()).toContain('Access revoked');
  });

  it('retains caption changes and revalidates deleted work instead of re-adopting a stale detail', async () => {
    const { wrapper } = await renderCanonical();
    await wrapper.get('[data-position="2"] a').trigger('click');
    await flushPromises();
    wrapper.getComponent(PostView).vm.$emit('updatedWork', { ...workDetail(), caption: 'Edited caption' });
    await flushPromises();
    expect(wrapper.get('h1').text()).toBe('Edited caption');
    fetchCanonicalWorkMock.mockRejectedValueOnce(new Error('Post is trashed'));
    wrapper.getComponent(PostView).vm.$emit('removedWork');
    await flushPromises();
    expect(fetchCanonicalWorkMock).toHaveBeenCalledTimes(2);
    expect(wrapper.find('.work-gallery__grid').exists()).toBe(false);
    expect(wrapper.text()).toContain('Post is trashed');
  });

  it('uses the same compact 1px gap as the creator cover grid', () => {
    const gridRule = source.match(/\.work-gallery__grid\s*\{(?<body>[^}]*)\}/)?.groups?.body ?? '';
    expect(gridRule).toMatch(/gap:\s*1px/);
  });

  it('keeps portrait, landscape, square, video, portrait in five identical 2:3 slots', async () => {
    fetchMock.mockResolvedValue(workDetail(mixedOrientationItems().reverse()));
    const { wrapper } = await render();
    expect(wrapper.findAll('article').map(card => card.attributes('data-position'))).toEqual(['1', '2', '3', '4', '5']);
    expect(wrapper.findAll('img').map(img => [img.attributes('width'), img.attributes('height')])).toEqual([
      ['4000', '6000'], ['6000', '4000'], ['4000', '4000'], ['1920', '1080'], ['4000', '6000']
    ]);
    expect(wrapper.findAll('.work-media-card__video')).toHaveLength(1);
    expect(wrapper.find('[data-position="4"] .work-media-card__video').exists()).toBe(true);
    for (const link of wrapper.findAll('.work-media-card__link')) {
      const style = getComputedStyle(link.element);
      expect(style.aspectRatio).toBe('2 / 3');
      expect(['', '0px']).toContain(style.borderTopWidth);
      expect(['', '0px']).toContain(style.borderRadius);
      expect(['', 'none']).toContain(style.boxShadow);
    }
    for (const img of wrapper.findAll('img')) expect(getComputedStyle(img.element).objectFit).toBe('cover');
    const grid = getComputedStyle(wrapper.get('.work-gallery__grid').element);
    expect(grid.display).toBe('grid');
    expect(grid.gap).toBe('1px');
    expect(['', 'auto']).toContain(grid.columnCount);
  });

  it.each([1, 2, 3, 5])('opens media %i with its Image ID and keeps the Post ID and background', async (position) => {
    const { wrapper, router } = await render();
    await wrapper.get(`[data-position="${position}"] a`).trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.params.id).toBe('123');
    expect(router.currentRoute.value.query).toEqual({ media: String(700 + position), context: 'work' });
    expect(useAppStore().imageModalBackgroundPath).toBe('/f/creator/works/123');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(wrapper.findAll('article')).toHaveLength(5);
  });

  it('renders one-media works without skipping the gallery', async () => {
    fetchMock.mockResolvedValue(workDetail([mediaItem(1)]));
    const { wrapper, router } = await render();
    expect(wrapper.findAll('article')).toHaveLength(1);
    expect(router.currentRoute.value.name).toBe('work-gallery');
    expect(wrapper.get('.work-gallery__counts').text()).toBe('1 images · 0 videos · 1 items');
  });

  it('does not show a work belonging to a different creator', async () => {
    const { wrapper, router } = await render('123', 'wrong-creator');
    expect(wrapper.get('[role="alert"]').text()).toContain('does not exist or does not belong');
    expect(wrapper.find('article').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('Creator NO.033 Work');
    expect(router.currentRoute.value.params.slug).toBe('wrong-creator');
  });

  it.each(['0', '-1', '1.5', 'abc', '9007199254740993'])('rejects malformed Post ID %s before fetching', async (id) => {
    const { wrapper } = await render(id);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
  });

  it.each(['Post not found', 'Post is trashed', 'Post is deleted', 'Network unavailable'])('handles %s without repair or scanning', async (message) => {
    fetchMock.mockRejectedValueOnce(new Error(message));
    const { wrapper } = await render();
    expect(wrapper.get('[role="alert"]').text()).toContain(message);
    expect(wrapper.find('article').exists()).toBe(false);
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(wrapper.findAll('article')).toHaveLength(5);
  });

  it('reports an empty work instead of rendering a successful gallery', async () => {
    fetchMock.mockResolvedValue(workDetail([]));
    const { wrapper } = await render();
    expect(wrapper.get('[role="alert"]').text()).toContain('no media to display');
    expect(wrapper.find('.work-gallery__grid').exists()).toBe(false);
  });

  it('does not fetch when storage is unavailable', async () => {
    vi.spyOn(useAppStore(), 'isLibraryUnavailable', 'get').mockReturnValue(true);
    const { wrapper } = await render();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(wrapper.get('[role="alert"]').text()).toContain('storage');
  });

  it('isolates a failed thumbnail, falls back once, and retries without replacing other cards', async () => {
    const { wrapper } = await render();
    const unaffected = wrapper.get('[data-position="3"] img').element;
    await wrapper.get('[data-position="1"] img').trigger('error');
    expect(wrapper.get('[data-position="1"] img').attributes('src')).toBe('/previews/701.webp');
    await wrapper.get('[data-position="1"] img').trigger('error');
    expect(wrapper.find('[data-position="1"] img').exists()).toBe(false);
    await wrapper.get('[data-position="1"] button').trigger('click');
    expect(wrapper.get('[data-position="1"] img').attributes('src')).toBe('/thumbnails/701.webp');
    expect(wrapper.get('[data-position="3"] img').element).toBe(unaffected);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never falls back to video previews or image originals in the grid', async () => {
    const detail = workDetail();
    detail.mediaItems![0]!.previewUrl = detail.mediaItems![0]!.originalUrl!;
    fetchMock.mockResolvedValue(detail);
    const { wrapper } = await render();
    for (const position of [1, 2]) {
      await wrapper.get(`[data-position="${position}"] img`).trigger('error');
      expect(wrapper.find(`[data-position="${position}"] img`).exists()).toBe(false);
      expect(wrapper.find(`[data-position="${position}"] button`).exists()).toBe(true);
    }
    expect(wrapper.findAll('img').every((img) => img.attributes('src')?.startsWith('/thumbnails/'))).toBe(true);
  });

  it('keeps 500 standard/near-2:3, 4:5, 9:16, landscape, square and video items accessible with thumbnails only', async () => {
    fetchMock.mockResolvedValue(workDetail(mixedOrientationItems(500)));
    const { wrapper } = await render();
    expect(wrapper.findAll('article')).toHaveLength(500);
    expect(wrapper.findAll('article').map((node) => Number(node.attributes('data-position')))).toEqual(Array.from({ length: 500 }, (_, i) => i + 1));
    expect(wrapper.findAll('img')).toHaveLength(500);
    expect(wrapper.findAll('img').every((img) => img.attributes('src')?.startsWith('/thumbnails/') && img.attributes('loading') === 'lazy')).toBe(true);
    expect(wrapper.findAll('video, media-player, audio')).toHaveLength(0);
    expect(wrapper.findAll('a[aria-label]')).toHaveLength(500);
    expect(wrapper.findAll('.work-media-card__link').every(link => getComputedStyle(link.element).aspectRatio === '2 / 3')).toBe(true);
    expect(wrapper.findAll('img').every(img => getComputedStyle(img.element).objectFit === 'cover')).toBe(true);
    const dimensions = wrapper.findAll('img').map(img => `${img.attributes('width')}/${img.attributes('height')}`);
    for (const expected of ['4000/6000', '5600/8402', '4000/5000', '1080/1920', '6000/4000', '4000/4000', '1920/1080']) {
      expect(dimensions).toContain(expected);
    }
  });

  it('ignores stale detail responses after changing Post route', async () => {
    let resolveFirst!: (value: ReturnType<typeof workDetail>) => void;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
    const { wrapper } = await render();
    fetchMock.mockResolvedValueOnce({ ...workDetail(), id: 124 });
    await wrapper.setProps({ postId: '124' });
    await flushPromises();
    resolveFirst(workDetail());
    await flushPromises();
    expect(wrapper.get('[data-position="1"] a').attributes('href')).toContain('/post/124?');
  });

  it('renders a justified equal-height work media grid after async load when enabled and shrinks on resize', async () => {
    let width = 1000;
    let resizeCallback: ResizeObserverCallback | undefined;
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width);
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { resizeCallback = callback; }
      observe() {}
      disconnect() {}
    });
    useJustifiedAlbumGridPreference().setEnabled(true);
    fetchMock.mockResolvedValue(workDetail(mixedOrientationItems()));

    const { wrapper } = await render();
    const grid = wrapper.get('.work-gallery__grid');
    expect(grid.classes()).toContain('work-gallery__grid--justified');

    const cards = wrapper.findAll('article.work-media-card');
    expect(cards).toHaveLength(5);
    expect(cards.every((card) => card.classes().includes('work-media-card--justified'))).toBe(true);
    const firstWidth = parseFloat(cards[0]!.element.style.width);
    const firstHeight = parseFloat(cards[0]!.element.style.height);
    const secondWidth = parseFloat(cards[1]!.element.style.width);
    const secondHeight = parseFloat(cards[1]!.element.style.height);
    expect(firstWidth / firstHeight).toBeCloseTo(4000 / 6000, 2);
    expect(secondWidth / secondHeight).toBeCloseTo(6000 / 4000, 2);
    expect(wrapper.find('[data-position="4"] .work-media-card__video').exists()).toBe(true);

    width = 480;
    resizeCallback?.([], {} as ResizeObserver);
    await flushPromises();
    expect(parseFloat(cards[0]!.element.style.width)).toBeLessThan(firstWidth);

    useJustifiedAlbumGridPreference().setEnabled(false);
    await flushPromises();
    expect(grid.classes()).not.toContain('work-gallery__grid--justified');
    vi.unstubAllGlobals();
  });

  it('bounds card creation from the first mount of a measurable large grid', async ({ onTestFinished }) => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1280);
    const created = vi.spyOn(document, 'createElement');
    onTestFinished(() => {
      created.mockRestore();
      width.mockRestore();
    });
    fetchMock.mockResolvedValue(workDetail(mixedOrientationItems(500)));

    const { wrapper } = await render();
    const articles = created.mock.calls.filter(([tag]) => tag === 'article');
    expect(articles.length).toBeGreaterThan(0);
    expect(articles.length).toBeLessThan(100);
    expect(wrapper.get('article.work-media-card').attributes('data-position')).toBe('1');
  });

  it('retains the deep grid window when the Viewer locks body scrolling during a queued frame', async ({ onTestFinished }) => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1280);
    const { position, top } = document.body.style;
    onTestFinished(() => {
      width.mockRestore();
      vi.unstubAllGlobals();
      Object.assign(document.body.style, { position, top });
    });
    vi.stubGlobal('scrollY', 0);
    fetchCanonicalWorkMock.mockResolvedValue(workDetail(mixedOrientationItems(500)));
    const { wrapper } = await renderCanonical();
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const first = () => wrapper.get('article.work-media-card');
    vi.stubGlobal('scrollY', 12000);
    window.dispatchEvent(new Event('scroll'));
    await frame();
    const deep = first().element;
    expect(Number(first().attributes('data-position'))).toBeGreaterThan(50);

    window.dispatchEvent(new Event('scroll'));
    Object.assign(document.body.style, { position: 'fixed', top: '-12000px' });
    vi.stubGlobal('scrollY', 0);
    await frame();
    expect(first().element).toBe(deep);

    Object.assign(document.body.style, { position, top });
    window.dispatchEvent(new Event('scroll'));
    await frame();
    expect(first().attributes('data-position')).toBe('1');
  });

  it('remeasures the physical folder grid after a resize while its separate viewer route is open', async ({ onTestFinished }) => {
    const y = 12000;
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1280);
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -y, 1280, 36000));
    onTestFinished(() => {
      rect.mockRestore();
      width.mockRestore();
      vi.unstubAllGlobals();
    });
    vi.stubGlobal('scrollY', y);
    fetchMock.mockResolvedValue(workDetail(mixedOrientationItems(500)));
    const { wrapper, router } = await render();
    const first = () => wrapper.get('article.work-media-card');
    const original = first().attributes('data-position');
    expect(Number(original)).toBeGreaterThan(50);
    await first().get('a').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.name).toBe('image');

    // The pinned body keeps the same viewport rect even though the window reports zero.
    vi.stubGlobal('scrollY', 0);
    vi.stubGlobal('innerHeight', 700);
    window.dispatchEvent(new Event('resize'));
    await flushPromises();
    vi.stubGlobal('scrollY', y);
    await router.replace('/f/creator/works/123');
    await flushPromises();
    window.dispatchEvent(new Event('scroll'));
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(first().attributes('data-position')).toBe(original);
  });

  it('virtualizes large measured grids in both fixed and justified modes and updates on scroll', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1280);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    Object.defineProperty(window, 'scrollY', { configurable: true, writable: true, value: 0 });
    fetchMock.mockResolvedValue(workDetail(mixedOrientationItems(500)));

    const { wrapper } = await render();
    const initialCards = wrapper.findAll('article.work-media-card');
    expect(initialCards.length).toBeGreaterThan(0);
    expect(initialCards.length).toBeLessThan(100);
    expect(initialCards[0]!.attributes('data-position')).toBe('1');

    const gridEl = wrapper.get('.work-gallery__grid').element as HTMLElement;
    expect(parseFloat(gridEl.style.paddingTop)).toBe(0);
    expect(parseFloat(gridEl.style.paddingBottom)).toBeGreaterThan(10000);

    // Scroll deep into the album and verify the window shifts cleanly.
    window.scrollY = 12000;
    window.dispatchEvent(new Event('scroll'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    await flushPromises();
    const scrolledCards = wrapper.findAll('article.work-media-card');
    expect(scrolledCards.length).toBeGreaterThan(0);
    expect(scrolledCards.length).toBeLessThan(100);
    expect(Number(scrolledCards[0]!.attributes('data-position'))).toBeGreaterThan(50);
    expect(parseFloat(gridEl.style.paddingTop)).toBeGreaterThan(5000);

    // Switch to justified layout and confirm row virtualization remains active.
    useJustifiedAlbumGridPreference().setEnabled(true);
    await flushPromises();
    const justifiedCards = wrapper.findAll('article.work-media-card');
    expect(justifiedCards.length).toBeGreaterThan(0);
    expect(justifiedCards.length).toBeLessThan(150);
    expect(wrapper.get('.work-gallery__grid').classes()).toContain('work-gallery__grid--justified');
  });

  it('re-measures gridTop after canonical creator name resolves so virtualized rows stay aligned', async () => {
    let simulatedGridTop = 100;
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1280);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({
      x: 0,
      y: simulatedGridTop - window.scrollY,
      top: simulatedGridTop - window.scrollY,
      bottom: simulatedGridTop - window.scrollY + 20000,
      left: 0,
      right: 1280,
      width: 1280,
      height: 20000,
      toJSON: () => ({})
    }));
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    Object.defineProperty(window, 'scrollY', { configurable: true, writable: true, value: 3000 });

    const pendingCreator = deferred<Awaited<ReturnType<typeof fetchCanonicalCreator>>>();
    fetchCanonicalCreatorMock.mockReturnValueOnce(pendingCreator.promise);
    fetchCanonicalWorkMock.mockResolvedValueOnce(workDetail(mixedOrientationItems(500)));

    const { wrapper } = await renderCanonical();
    const initialFirstPos = Number(wrapper.findAll('article.work-media-card')[0]!.attributes('data-position'));
    expect(initialFirstPos).toBeGreaterThan(1);

    // Simulate header expansion after creator metadata arrives, shifting the grid further down.
    simulatedGridTop = 2600;
    pendingCreator.resolve({
      creator: {
        id: 166,
        key: 'creator:166',
        identityType: 'creator',
        canonicalCreatorId: 166,
        canonicalName: 'Expanded Header Creator',
        name: 'Expanded Header Creator'
      }
    } as Awaited<ReturnType<typeof fetchCanonicalCreator>>);
    await flushPromises();

    const updatedFirstPos = Number(wrapper.findAll('article.work-media-card')[0]!.attributes('data-position'));
    expect(updatedFirstPos).toBe(1);
    expect(wrapper.get('.work-gallery__creator').text()).toBe('Expanded Header Creator');
  });

  it('exposes header Like, CollectionBookmark, and admin whole-work trash action, survives indexedPosts drop while dialog is open, and hides admin menu for viewers', async () => {
    const authStore = useAuthStore();
    const appStore = useAppStore();
    appStore.stats = {
      indexedPosts: 100,
      storage: { available: true },
      scan: { lastCompletedScan: { id: 1 } }
    } as AppStatus;

    // 1. Viewer cannot see the admin whole-work trash menu
    authStore.$patch({
      enabled: true,
      authenticated: true,
      role: 'viewer',
      capabilities: {
        ...authStore.capabilities,
        canDeleteMedia: false,
        canUseSharedLikes: true,
        canUseSharedCollections: true
      }
    });
    fetchCanonicalWorkMock.mockResolvedValueOnce({
      ...workDetail(),
      canonicalWorkId: 88
    });
    const viewerRouter = galleryTestRouter();
    await viewerRouter.push({ name: 'canonical-work-gallery', params: { creatorId: '166', postId: '123' } });
    const viewerWrapper = mount(WorkGalleryView, {
      props: { creatorId: '166', postId: '123' },
      global: {
        plugins: [viewerRouter],
        stubs: { CollectionBookmark: { template: '<div data-test="bookmark-stub" />' } }
      }
    });
    await flushPromises();
    expect(viewerWrapper.find('[data-test="work-gallery-more"]').exists()).toBe(false);
    viewerWrapper.unmount();

    // 2. Admin sees trash menu; cleanup_pending keeps dialog open even when indexedPosts drops 100 -> 99
    authStore.$patch({
      enabled: true,
      authenticated: true,
      role: 'admin',
      capabilities: {
        ...authStore.capabilities,
        canDeleteMedia: true,
        canUseSharedLikes: true,
        canUseSharedCollections: true
      }
    });
    fetchCanonicalWorkMock.mockResolvedValueOnce({
      ...workDetail(),
      canonicalWorkId: 88
    });

    const router = galleryTestRouter();
    await router.push({
      name: 'canonical-work-gallery',
      params: { creatorId: '166', postId: '123' },
      query: { returnTo: '/library/166' }
    });
    const wrapper = mount(WorkGalleryView, {
      attachTo: document.body,
      props: { creatorId: '166', postId: '123' },
      global: {
        plugins: [router],
        stubs: {
          CollectionBookmark: { template: '<div data-test="bookmark-stub" />' },
          WorkRemovalDialog: {
            props: ['workId', 'creatorId', 'mode'],
            emits: ['close', 'changed'],
            template: `<div data-test="work-removal-dialog-stub" :data-work-id="workId" :data-creator-id="creatorId" :data-mode="mode">
              <button data-test="emit-cleanup-pending" @click="$emit('changed', { state: 'cleanup_pending', operationId: 'op-99' })" />
              <button data-test="emit-completed" @click="$emit('changed', { state: 'completed', operationId: 'op-100' })" />
              <button data-test="emit-close" @click="$emit('close')" />
            </div>`
          }
        }
      }
    });
    await flushPromises();
    const callsBeforeRemoval = fetchCanonicalWorkMock.mock.calls.length;

    expect(wrapper.find('[data-test="work-gallery-like"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="bookmark-stub"]').exists()).toBe(true);
    await wrapper.get('[data-test="work-gallery-more"]').trigger('click');
    await wrapper.get('[data-test="work-gallery-trash-work"]').trigger('click');
    await flushPromises();

    const dialog = wrapper.get('[data-test="work-removal-dialog-stub"]');
    expect(dialog.attributes('data-work-id')).toBe('88');
    expect(dialog.attributes('data-creator-id')).toBe('166');
    expect(dialog.attributes('data-mode')).toBe('trash');

    // Non-completed state (cleanup_pending) + stats indexedPosts drop 100 -> 99 MUST keep dialog open & NOT trigger loadWork() 404!
    await wrapper.get('[data-test="emit-cleanup-pending"]').trigger('click');
    appStore.stats = {
      indexedPosts: 99,
      storage: { available: true },
      scan: { lastCompletedScan: { id: 1 } }
    } as AppStatus;
    await flushPromises();
    expect(wrapper.find('[data-test="work-removal-dialog-stub"]').exists()).toBe(true);
    expect(fetchCanonicalWorkMock.mock.calls.length).toBe(callsBeforeRemoval);
    expect(router.currentRoute.value.name).toBe('canonical-work-gallery');

    // Completed state + stats drop 99 -> 98 navigates back cleanly without flashing loadWork() 404!
    await wrapper.get('[data-test="emit-completed"]').trigger('click');
    appStore.stats = {
      indexedPosts: 98,
      storage: { available: true },
      scan: { lastCompletedScan: { id: 1 } }
    } as AppStatus;
    await flushPromises();
    expect(wrapper.find('[data-test="work-removal-dialog-stub"]').exists()).toBe(false);
    expect(fetchCanonicalWorkMock.mock.calls.length).toBe(callsBeforeRemoval);
    expect(router.currentRoute.value.fullPath).toBe('/library/166');
    wrapper.unmount();
  });
});
