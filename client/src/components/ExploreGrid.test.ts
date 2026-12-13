import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '../locales';
import type { FeedItem } from '../types/api';
import { resolveMediaSelection } from '../utils/work-gallery';
import ExploreGrid from './ExploreGrid.vue';

const mockRoute = vi.hoisted(() => ({
  fullPath: '/explore?q=animals',
  query: {
    q: 'animals'
  } as Record<string, string>
}));

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router');

  return {
    ...actual,
    useRoute: () => mockRoute
  };
});

function createImageItem(id: number): FeedItem {
  return {
    id,
    folderId: 21,
    folderSlug: 'wildlife',
    folderName: 'Wildlife',
    folderPath: 'wildlife',
    folderBreadcrumb: null,
    filename: `photo-${id}.jpg`,
    width: 1200,
    height: 1500,
    mediaType: 'image',
    durationMs: null,
    isAnimated: false,
    thumbnailUrl: `/thumbs/${id}.webp`,
    previewUrl: `/previews/${id}.webp`,
    sortTimestamp: 1_777_000_000_000 + id,
    takenAt: 1_777_000_000_000 + id
  };
}

describe('ExploreGrid', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    i18n.global.locale.value = 'en';
    mockRoute.fullPath = '/explore?q=animals';
    mockRoute.query = { q: 'animals' };
  });

  const mountGrid = (items: FeedItem[]) =>
    mount(ExploreGrid, {
      props: { items },
      global: {
        stubs: {
          ResilientImage: {
            template: '<img data-test="resilient-image" />'
          },
          RouterLink: {
            props: ['custom', 'to'],
            template: `
              <template v-if="custom">
                <span class="router-link-stub" :data-to="typeof to === 'string' ? to : JSON.stringify(to)">
                  <slot href="#" :navigate="() => {}" />
                </span>
              </template>
              <a v-else :data-to="typeof to === 'string' ? to : JSON.stringify(to)"><slot /></a>
            `
          }
        }
      }
    });

  it('builds named post routes so explore tiles resolve through the canonical viewer path', () => {
    const wrapper = mountGrid([createImageItem(215)]);

    const tileRoute = wrapper.get('a[data-to]');

    expect(tileRoute.attributes('data-to')).toContain('"name":"image"');
    expect(tileRoute.attributes('data-to')).toContain('"id":"215"');
    expect(tileRoute.attributes('data-to')).toContain('"q":"animals"');
    expect(tileRoute.attributes('data-to')).not.toContain('"media"');
    expect(wrapper.find('[data-test="matched-media-badge"]').exists()).toBe(false);
  });

  it('renders a localized matched-member badge and appends ?media=<matchedMediaId> while stripping stale media queries from normal tiles', () => {
    mockRoute.query = { q: 'spotlight', media: '999' };
    const matchedItem: FeedItem = {
      ...createImageItem(301),
      matchedMediaId: 804,
      matchedMediaIndex: 3
    };
    const titleMatchedItem = createImageItem(302);

    const wrapper = mountGrid([matchedItem, titleMatchedItem]);
    const stubs = wrapper.findAll('a[data-to]');
    expect(stubs).toHaveLength(2);

    const matchedRoute = JSON.parse(stubs[0]!.attributes('data-to')!);
    expect(matchedRoute).toEqual({
      name: 'image',
      params: { id: '301' },
      query: { q: 'spotlight', media: '804' }
    });
    expect(wrapper.findAll('[data-test="matched-media-badge"]')).toHaveLength(1);
    expect(wrapper.get('[data-test="matched-media-badge"]').text()).toBe('Match #3');

    const titleRoute = JSON.parse(stubs[1]!.attributes('data-to')!);
    expect(titleRoute).toEqual({
      name: 'image',
      params: { id: '302' },
      query: { q: 'spotlight' }
    });

    i18n.global.locale.value = 'zh';
    const zhWrapper = mountGrid([matchedItem]);
    expect(zhWrapper.get('[data-test="matched-media-badge"]').text()).toBe('命中第 3 张');

    // Verify PostViewer's shared resolveMediaSelection falls back gracefully to cover (index 0) if ?media= is missing
    const fallback = resolveMediaSelection(
      [
        { imageId: 801, position: 1, filename: '01.jpg', mediaType: 'image', width: 100, height: 100, durationMs: null, isAnimated: false, thumbnailUrl: '', previewUrl: '' },
        { imageId: 802, position: 2, filename: '02.jpg', mediaType: 'image', width: 100, height: 100, durationMs: null, isAnimated: false, thumbnailUrl: '', previewUrl: '' }
      ],
      '804'
    );
    expect(fallback).toEqual({ index: 0, invalid: true });
  });

  it('renders carousel count badge and bottom creator/work labels in search label mode', () => {
    const carouselItem: FeedItem = {
      ...createImageItem(401),
      postType: 'carousel',
      itemCount: 42,
      carouselTitle: 'Summer Set',
      folderName: 'Creator Alpha'
    };
    const wrapper = mount(ExploreGrid, {
      props: { items: [carouselItem], showLabels: true },
      global: {
        stubs: {
          ResilientImage: { template: '<img />' },
          RouterLink: {
            props: ['custom', 'to'],
            template: '<template v-if="custom"><slot href="#" :navigate="() => {}" /></template><a v-else><slot /></a>'
          }
        }
      }
    });
    expect(wrapper.get('[data-test="carousel-count-badge"]').text()).toBe('42');
    expect(wrapper.get('[data-test="carousel-count-badge"]').classes()).not.toContain('explore-grid__count-badge--below-video');
    expect(wrapper.get('[data-test="explore-tile-label"]').text()).toContain('Creator Alpha');
    expect(wrapper.get('[data-test="explore-tile-label"]').text()).toContain('Summer Set');

    const videoCarouselWrapper = mount(ExploreGrid, {
      props: {
        items: [{ ...carouselItem, mediaType: 'video', durationMs: 65_000 }],
        showLabels: false
      },
      global: {
        stubs: {
          ResilientImage: { template: '<img />' },
          RouterLink: {
            props: ['custom', 'to'],
            template: '<template v-if="custom"><slot href="#" :navigate="() => {}" /></template><a v-else><slot /></a>'
          }
        }
      }
    });
    expect(videoCarouselWrapper.get('[data-test="carousel-count-badge"]').classes()).toContain('explore-grid__count-badge--below-video');
  });
});
