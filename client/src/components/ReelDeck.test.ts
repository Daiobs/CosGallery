import { enableAutoUnmount, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';

import { i18n } from '../locales';
import type { ReelItem } from '../types/api';
import ReelDeck from './ReelDeck.vue';

const sampleReel: ReelItem = {
  id: 1,
  mediaId: 1,
  postId: 101,
  mediaPosition: 1,
  creatorId: null,
  mimeType: 'video/mp4',
  fileSize: 1024,
  originalDownloadUrl: '/api/reels/media/1/original',
  folderId: 1,
  folderSlug: 'alpha',
  folderName: 'Alpha',
  folderPath: 'alpha',
  folderBreadcrumb: null,
  filename: 'reel-1.mp4',
  width: 1080,
  height: 1920,
  mediaType: 'video',
  durationMs: 12_000,
  thumbnailUrl: '/thumbs/1.webp',
  previewUrl: '/previews/1.mp4',
  sortTimestamp: 1_700_000_000_000,
  takenAt: null
};

describe('ReelDeck localization', () => {
  enableAutoUnmount(afterEach);

  it.each([
    ['en', 'Reels feed', 'Loading more reels...'],
    ['zh', '短片动态流', '正在加载更多短片...'],
    ['es', 'Feed de reels', 'Cargando más reels...']
  ] as const)('renders localized aria-label and loading copy for %s', (locale, expectedAria, expectedLoading) => {
    i18n.global.locale.value = locale;
    const wrapper = mount(ReelDeck, {
      props: {
        items: [sampleReel],
        folders: [],
        activeReelId: 1,
        loading: true
      },
      global: {
        stubs: {
          ReelPlayerCard: true
        }
      }
    });

    expect(wrapper.get('section.reel-deck').attributes('aria-label')).toBe(expectedAria);
    expect(wrapper.get('[role="status"]').text()).toBe(expectedLoading);
  });
});
