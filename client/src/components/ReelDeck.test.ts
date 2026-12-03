import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
    expect(wrapper.find('.reel-deck__panel--loading-more .reel-skeleton').exists()).toBe(true);
    expect(wrapper.find('.reel-deck__status').exists()).toBe(false);
  });

  it('renders an initial proportional ReelSkeleton stage when loading with no items yet', () => {
    i18n.global.locale.value = 'en';
    const wrapper = mount(ReelDeck, {
      props: {
        items: [],
        folders: [],
        activeReelId: null,
        loading: true
      },
      global: {
        stubs: {
          ReelPlayerCard: true
        }
      }
    });

    expect(wrapper.find('.reel-deck__panel--skeleton .reel-player-card__stage').exists()).toBe(true);
    expect(wrapper.find('.reel-deck__panel--skeleton .reel-skeleton[role="status"]').exists()).toBe(true);
  });

  it('windows mounted ReelPlayerCard instances to activeIndex ± 2 while keeping all scroll-snap panels in DOM', async () => {
    const items: ReelItem[] = Array.from({ length: 20 }, (_, index) => ({
      ...sampleReel,
      id: index + 1,
      mediaId: index + 1,
      postId: 100 + index + 1,
      filename: `reel-${index + 1}.mp4`
    }));

    const wrapper = mount(ReelDeck, {
      props: {
        items,
        folders: [],
        activeReelId: 1,
        loading: false
      },
      global: {
        stubs: {
          ReelPlayerCard: {
            name: 'ReelPlayerCard',
            props: ['item', 'active'],
            template: '<div class="reel-player-card-stub" :data-reel-id="item.id" :data-active="String(active)" />'
          }
        }
      }
    });

    // All 20 scroll-snap panels remain in DOM
    expect(wrapper.findAll('.reel-deck__panel')).toHaveLength(20);
    // At index 0: only indices 0, 1, 2 mount (3 instances <= 5)
    expect(wrapper.findAll('.reel-player-card-stub').map((el) => el.attributes('data-reel-id'))).toEqual([
      '1',
      '2',
      '3'
    ]);
    expect(wrapper.findAll('.reel-deck__placeholder')).toHaveLength(17);

    // Move to middle (id 11, index 10): mounts indices 8..12 (5 instances <= 5)
    await wrapper.setProps({ activeReelId: 11 });
    expect(wrapper.findAll('.reel-deck__panel')).toHaveLength(20);
    expect(wrapper.findAll('.reel-player-card-stub').map((el) => el.attributes('data-reel-id'))).toEqual([
      '9',
      '10',
      '11',
      '12',
      '13'
    ]);
    expect(wrapper.findAll('.reel-player-card-stub').length).toBeLessThanOrEqual(5);
    expect(wrapper.findAll('.reel-deck__placeholder')).toHaveLength(15);
    expect(wrapper.get('.reel-player-card-stub[data-reel-id="11"]').attributes('data-active')).toBe('true');

    // Move to end (id 20, index 19): mounts indices 17, 18, 19 (3 instances <= 5)
    await wrapper.setProps({ activeReelId: 20 });
    expect(wrapper.findAll('.reel-player-card-stub').map((el) => el.attributes('data-reel-id'))).toEqual([
      '18',
      '19',
      '20'
    ]);
    expect(wrapper.findAll('.reel-deck__panel').map((el) => el.attributes('data-reel-id'))).toHaveLength(20);
    expect(wrapper.get('.reel-deck__panel[data-reel-id="20"]').exists()).toBe(true);
  });

  it('scrolls to activeReelId on mount, exposes scrollToReel honoring scrollPaddingTop, and emits prefetch at tail on Next', async () => {
    const items: ReelItem[] = [1, 2, 3].map((id) => ({
      ...sampleReel,
      id,
      mediaId: id,
      postId: 100 + id,
      filename: `reel-${id}.mp4`
    }));

    const scrollToSpy = vi.fn();
    const wrapper = mount(ReelDeck, {
      props: {
        items,
        folders: [],
        activeReelId: 2,
        loading: false
      },
      global: {
        stubs: {
          ReelPlayerCard: true
        }
      }
    });

    const scroller = wrapper.get('section.reel-deck').element as HTMLElement;
    scroller.scrollTo = scrollToSpy;
    scroller.style.scrollPaddingTop = '16px';
    const panels = wrapper.findAll('.reel-deck__panel');
    panels.forEach((panel, index) => {
      Object.defineProperty(panel.element, 'offsetTop', { configurable: true, value: index * 700 });
    });

    await flushPromises();
    const vm = wrapper.vm as unknown as {
      scrollToReel: (id: number) => void;
      goToNext: () => void;
    };

    vm.scrollToReel(3);
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 1384, behavior: 'instant' });

    await wrapper.setProps({ activeReelId: 3 });
    vm.goToNext();
    expect(wrapper.emitted('prefetch')).toContainEqual([2]);
  });
});
