import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '../locales';
import LocalVideoFeedback from './LocalVideoFeedback.vue';

describe('LocalVideoFeedback', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    i18n.global.locale.value = 'en';
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('holds the poster cover until the first video frame is rendered', async () => {
    const wrapper = mount(LocalVideoFeedback, {
      attachTo: document.body,
      props: {
        poster: '/thumbs/10.webp',
        hasFrame: false,
        pending: false,
        failed: false
      }
    });

    const cover = wrapper.get('img.local-video-feedback__cover');
    expect(cover.isVisible()).toBe(true);
    expect(cover.attributes('src')).toBe('/thumbs/10.webp');

    await wrapper.setProps({ hasFrame: true });
    expect((cover.element as HTMLElement).style.display).toBe('none');
    expect(cover.isVisible()).toBe(false);
    wrapper.unmount();
  });

  it('debounces the loading spinner by spinnerDelay to prevent flash on fast local loads', async () => {
    const wrapper = mount(LocalVideoFeedback, {
      props: {
        poster: '/thumbs/10.webp',
        hasFrame: false,
        pending: true,
        failed: false,
        spinnerDelay: 220
      }
    });

    expect(wrapper.find('.local-video-feedback__spinner').exists()).toBe(false);
    vi.advanceTimersByTime(219);
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.local-video-feedback__spinner').exists()).toBe(false);

    vi.advanceTimersByTime(1);
    await wrapper.vm.$nextTick();
    expect(wrapper.find('.local-video-feedback__spinner').exists()).toBe(true);

    // Clearing pending before or after delay hides spinner cleanly
    await wrapper.setProps({ pending: false, hasFrame: true });
    expect(wrapper.find('.local-video-feedback__spinner').exists()).toBe(false);
  });

  it('renders localized alert, retry, and optional compatible preview actions on failure', async () => {
    const wrapper = mount(LocalVideoFeedback, {
      props: {
        poster: '/thumbs/10.webp',
        hasFrame: false,
        pending: false,
        failed: true,
        canUsePreview: true
      }
    });

    expect(wrapper.get('[role="alert"]').text()).toBe('This video could not be played.');

    await wrapper.get('[data-test="retry-playback"]').trigger('click');
    expect(wrapper.emitted('retry')).toHaveLength(1);

    await wrapper.get('[data-test="use-compatible-preview"]').trigger('click');
    expect(wrapper.emitted('use-preview')).toHaveLength(1);
  });

  it('renders play button when autoplay is blocked', async () => {
    const wrapper = mount(LocalVideoFeedback, {
      props: {
        hasFrame: false,
        pending: false,
        failed: false,
        blocked: true
      }
    });

    await wrapper.get('[data-test="play-blocked"]').trigger('click');
    expect(wrapper.emitted('play')).toHaveLength(1);
  });
});
