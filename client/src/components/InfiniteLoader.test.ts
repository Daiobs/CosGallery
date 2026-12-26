import { mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import InfiniteLoader from './InfiniteLoader.vue';

class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];

  callback: IntersectionObserverCallback;
  observe = vi.fn();
  disconnect = vi.fn();

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    MockIntersectionObserver.instances.push(this);
  }

  trigger(isIntersecting: boolean) {
    this.callback(
      [
        {
          isIntersecting
        } as IntersectionObserverEntry
      ],
      this as unknown as IntersectionObserver
    );
  }
}

describe('InfiniteLoader', () => {
  beforeEach(() => {
    MockIntersectionObserver.instances = [];
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  });

  it('hides the manual button when button fallback is disabled', () => {
    const wrapper = mount(InfiniteLoader, {
      props: {
        loading: false,
        hasMore: true,
        buttonFallback: false
      }
    });

    expect(wrapper.text()).not.toContain('Load more');
    expect(wrapper.find('button').exists()).toBe(false);
  });

  it('does not chain another request after new cards push the sentinel past the preload margin', async () => {
    const wrapper = mount(InfiniteLoader, { props: { loading: true, hasMore: true } });
    const observer = MockIntersectionObserver.instances[0]!;
    observer.trigger(true);
    vi.spyOn(wrapper.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, window.innerHeight + 241, 100, 25));
    await wrapper.setProps({ loading: false });
    expect(wrapper.emitted('load-more')).toBeUndefined();

    observer.trigger(false);
    observer.trigger(true);
    expect(wrapper.emitted('load-more')).toHaveLength(1);
    wrapper.unmount();
  });

  it('uses the last observation in a batch when a visible sentinel has already left the viewport', () => {
    const wrapper = mount(InfiniteLoader, { props: { loading: false, hasMore: true } });
    const observer = MockIntersectionObserver.instances[0]!;
    observer.callback(
      [{ isIntersecting: true }, { isIntersecting: false }] as IntersectionObserverEntry[],
      observer as unknown as IntersectionObserver
    );
    expect(wrapper.emitted('load-more')).toBeUndefined();
    wrapper.unmount();
  });

  it('keeps auto-loading while the sentinel remains visible', async () => {
    const wrapper = mount(InfiniteLoader, {
      props: {
        loading: false,
        hasMore: true,
        buttonFallback: false
      }
    });

    const observer = MockIntersectionObserver.instances[0];
    expect(observer).toBeDefined();

    observer.trigger(true);
    expect(wrapper.emitted('load-more')).toHaveLength(1);

    await wrapper.setProps({
      loading: true
    });
    await wrapper.setProps({
      loading: false
    });

    expect(wrapper.emitted('load-more')).toHaveLength(2);
  });
});
