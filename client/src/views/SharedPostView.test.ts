import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../stores/app';
import { useShareStore } from '../stores/share';
import SharedPostView from './SharedPostView.vue';

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');
  return {
    ...actual,
    useRoute: () => ({ name: 'shared-post', params: { slug: 'demo', id: '9' }, query: {} })
  };
});

describe('SharedPostView video mute sync', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    window.localStorage.clear();
  });

  it('syncs the shared native video muted state bidirectionally with appStore.videoMuted', async () => {
    const appStore = useAppStore();
    appStore.setVideoMuted(true);

    const shareStore = useShareStore();
    vi.spyOn(shareStore, 'loadImage').mockResolvedValue(undefined);
    shareStore.$patch({
      image: {
        id: 9,
        folderId: 1,
        folderSlug: 'demo',
        folderName: 'Demo',
        filename: 'clip.mp4',
        caption: null,
        mediaType: 'video',
        mimeType: 'video/mp4',
        width: 1280,
        height: 720,
        durationMs: 12_000,
        thumbnailUrl: '/thumbs/9.webp',
        previewUrl: '/previews/9.mp4',
        sortTimestamp: 1_777_000_000_000,
        nextImageId: null,
        previousImageId: null
      }
    });

    const wrapper = mount(SharedPostView, {
      props: { slug: 'demo', id: '9' },
      global: {
        stubs: {
          RouterLink: { template: '<a><slot /></a>' }
        }
      }
    });

    await flushPromises();

    const video = wrapper.get('video').element as HTMLVideoElement;
    expect(video.muted).toBe(true);

    // User unmutes in native controls -> updates global preference
    video.muted = false;
    video.volume = 1;
    video.dispatchEvent(new Event('volumechange'));
    await flushPromises();
    expect(appStore.videoMuted).toBe(false);

    // Global preference changes back to muted -> applies to video
    appStore.setVideoMuted(true);
    await flushPromises();
    expect(video.muted).toBe(true);

    // Volume 0 also persists as muted, and unmuting restores volume to 1
    video.muted = false;
    video.volume = 0;
    video.dispatchEvent(new Event('volumechange'));
    await flushPromises();
    expect(appStore.videoMuted).toBe(true);

    appStore.setVideoMuted(false);
    await flushPromises();
    expect(video.muted).toBe(false);
    expect(video.volume).toBe(1);

    wrapper.unmount();
  });
});
