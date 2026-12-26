import { defineComponent } from 'vue';
import { RouterView } from 'vue-router';
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';

import { pinia } from '../stores/pinia';

vi.mock('../views/HomeView.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'HomeView',
      template: '<div data-test="home-view">home-view</div>'
    })
  };
});

vi.mock('../views/PostView.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'PostView',
      template: '<div data-test="post-view">post-view</div>'
    })
  };
});

vi.mock('../views/LikesView.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'LikesView',
      template: '<div data-test="likes-view">likes-view</div>'
    })
  };
});

vi.mock('../views/CollectionsView.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'CollectionsView',
      template: '<div data-test="collections-view">collections-view</div>'
    })
  };
});

vi.mock('../views/CollectionView.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'CollectionView',
      template: '<div data-test="collection-view">collection-view</div>'
    })
  };
});

vi.mock('../views/ExploreView.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'ExploreView',
      template: '<div data-test="explore-view">explore-view</div>'
    })
  };
});

vi.mock('../views/FolderView.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'FolderView',
      template: '<div data-test="folder-view">folder-view</div>'
    })
  };
});

vi.mock('../views/MomentView.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'MomentView',
      template: '<div data-test="moment-view">moment-view</div>'
    })
  };
});

vi.mock('../views/PlaceView.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'PlaceView',
      template: '<div data-test="place-view">place-view</div>'
    })
  };
});

vi.mock('../views/PlacesView.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'PlacesView',
      template: '<div data-test="places-view">places-view</div>'
    })
  };
});

vi.mock('../views/ReelsView.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'ReelsView',
      template: '<div data-test="reels-view-route">reels-view-route</div>'
    })
  };
});

vi.mock('../views/SharedFolderView.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'SharedFolderView',
      template: '<div data-test="shared-folder-view">shared-folder-view</div>'
    })
  };
});

vi.mock('../views/SharedPostView.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'SharedPostView',
      template: '<div data-test="shared-post-view">shared-post-view</div>'
    })
  };
});

vi.mock('../views/TrashView.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'TrashView',
      template: '<div data-test="trash-view">trash-view</div>'
    })
  };
});

vi.mock('../views/SettingsView.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'SettingsView',
      template: '<div data-test="settings-view">settings-view</div>'
    })
  };
});

vi.mock('../views/ArchiveCatalogView.vue', async () => {
  const { defineComponent } = await import('vue');

  return {
    default: defineComponent({
      name: 'ArchiveCatalogView',
      template: '<div data-test="archive-catalog-view">archive-catalog-view</div>'
    })
  };
});

import { router } from './index';
import { canAccessRoute, routeAllowsPublicShareAccess } from './index';
import { useAuthStore } from '../stores/auth';
import { useAppStore } from '../stores/app';

describe('router', () => {
  it('delegates library navigation intent and preserves the roster when management context changes', () => {
    expect(router.options.scrollBehavior!(router.resolve('/library?rating=R18'), router.resolve('/library'), { left: 0, top: 800 })).toBe(false);
    expect(router.options.scrollBehavior!(router.resolve('/archive-catalog?manageCreator=1&manageTab=profile'), router.resolve('/archive-catalog'), null)).toBe(false);
  });
  it('marks only saved returns from local admission, without reviving that focus on reload or a new visit', () => {
    const back = router.resolve('/archive-catalog?rosterPage=2');
    const admission = router.resolve('/creator-admission/local/42?batch=test');
    const saved = { left: 0, top: 1750 };
    expect(router.options.scrollBehavior!(back, admission, saved)).toEqual(saved);
    expect(back.meta.rosterReturn).toEqual({ path: '/creator-admission/local/42', top: 1750 });
    const next = router.resolve(back.fullPath);
    router.options.scrollBehavior!(next, router.resolve('/'), saved);
    expect(next.meta.rosterReturn).toBeUndefined();
    router.options.scrollBehavior!(next, admission, null);
    expect(next.meta.rosterReturn).toBeUndefined();
  });
  it('generates numeric library routes and replaces old canonical URLs without a loop', async () => {
    expect(router.options.scrollBehavior!(router.resolve('/library/166?loaded=2'), router.resolve('/library/166'), null)).toBe(false);
    expect(router.resolve({ name: 'canonical-creator', params: { creatorId: '166' } }).fullPath).toBe('/library/166');
    expect(router.resolve({ name: 'canonical-work-gallery', params: { creatorId: '166', postId: '88555' } }).fullPath).toBe('/library/166/works/88555');
    await router.replace('/creators/166?loaded=2');
    expect(router.currentRoute.value.fullPath).toBe('/library/166?loaded=2');
    await router.replace('/creators/166/works/88555');
    expect(router.currentRoute.value.fullPath).toBe('/library/166/works/88555');
  });
  it('lets work modal scroll restoration win over stale saved history positions', () => {
    const appStore = useAppStore(pinia);
    appStore.setImageModalBackground('/f/creator/works/123');
    const background = router.resolve('/f/creator/works/123');
    const media = router.resolve('/post/123?media=703&context=work');
    expect(router.options.scrollBehavior!(background, media, { left: 0, top: 887 })).toBe(false);
    expect(router.options.scrollBehavior!(media, background, { left: 0, top: 0 })).toBe(false);
    appStore.clearImageModalBackground();
    expect(router.options.scrollBehavior!(background, media, { left: 0, top: 887 })).toEqual({ left: 0, top: 887 });
  });
  it('resolves work gallery routes with distinct Post ID and creator slug', () => {
    const resolved = router.resolve({ name: 'work-gallery', params: { slug: 'creator', postId: '123' } });
    expect(resolved.fullPath).toBe('/f/creator/works/123');
    expect(resolved.matched.at(-1)?.props.default).toBe(true);
    expect(resolved.name).not.toBe('folder');
    expect(routeAllowsPublicShareAccess(resolved)).toBe(false);
    expect(canAccessRoute(resolved)).toBe(true);
  });
  it('uses /post/:id as the canonical post route while keeping /image/:id as a legacy alias', async () => {
    const resolved = router.resolve({
      name: 'image',
      params: {
        id: '214'
      }
    });

    expect(resolved.fullPath).toBe('/post/214');

    await router.replace('/image/214');
    await router.isReady();
    await flushPromises();

    expect(router.currentRoute.value.name).toBe('image');
    expect(router.currentRoute.value.params.id).toBe('214');
    expect(router.currentRoute.value.fullPath).toBe('/image/214');
  });

  it('uses /f/:slug as the canonical folder route while keeping /folders/:slug as a legacy alias', async () => {
    const resolved = router.resolve({
      name: 'folder',
      params: {
        slug: 'animalplanet'
      }
    });

    expect(resolved.fullPath).toBe('/f/animalplanet');

    await router.replace('/folders/animalplanet');
    await router.isReady();
    await flushPromises();

    expect(router.currentRoute.value.name).toBe('folder');
    expect(router.currentRoute.value.params.slug).toBe('animalplanet');
    expect(router.currentRoute.value.fullPath).toBe('/folders/animalplanet');
  });

  it('keeps the places directory distinct from place detail routes', async () => {
    const directory = router.resolve({
      name: 'places'
    });
    const detail = router.resolve({
      name: 'place',
      params: {
        slug: 'lahore'
      }
    });

    expect(directory.fullPath).toBe('/places');
    expect(detail.fullPath).toBe('/places/lahore');

    await router.replace('/places');
    await router.isReady();
    await flushPromises();

    expect(router.currentRoute.value.name).toBe('places');
    expect(router.currentRoute.value.fullPath).toBe('/places');
  });

  it('renders the reels route and preserves the reels shell meta', async () => {
    await router.replace('/reels');
    await router.isReady();

    const wrapper = mount(
      defineComponent({
        name: 'RouterHost',
        components: {
          RouterView
        },
        template: '<RouterView />'
      }),
      {
        global: {
          plugins: [pinia, router]
        }
      }
    );

    await flushPromises();

    expect(router.currentRoute.value.name).toBe('reels');
    expect(router.currentRoute.value.meta.shell).toBe('reels');
    expect(wrapper.get('[data-test="reels-view-route"]').text()).toBe('reels-view-route');

    const appStore = useAppStore(pinia);
    appStore.clearReelModalBackground();

    // Direct /reels/:id?from=home without mounted Home strips from=home into standalone /reels/:id.
    await router.replace('/reels/42?from=home');
    await flushPromises();
    expect(router.currentRoute.value.name).toBe('reels');
    expect(router.currentRoute.value.params.id).toBe('42');
    expect(router.currentRoute.value.query.from).toBeUndefined();
    expect(router.currentRoute.value.fullPath).toBe('/reels/42');

    // Home -> /reels/:id?from=home with reelModalBackgroundPath preserves query and scroll.
    await router.replace('/');
    appStore.setReelModalBackground('/');
    const homeLoc = router.resolve('/');
    const reelLoc = router.resolve('/reels/42?from=home');
    const nextReelLoc = router.resolve('/reels/43?from=home');
    const folderLoc = router.resolve('/f/creator');
    expect(router.options.scrollBehavior!(reelLoc, homeLoc, { left: 0, top: 300 })).toBe(false);
    expect(router.options.scrollBehavior!(homeLoc, reelLoc, { left: 0, top: 300 })).toBe(false);
    expect(router.options.scrollBehavior!(nextReelLoc, reelLoc, { left: 0, top: 0 })).toBe(false);
    expect(router.options.scrollBehavior!(folderLoc, reelLoc, null)).toEqual({ top: 0 });

    await router.push('/reels/42?from=home');
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe('/reels/42?from=home');

    // Returning to Home and clicking sidebar Reels (without from=home) clears reelModalBackgroundPath.
    await router.replace('/');
    expect(appStore.reelModalBackgroundPath).toBe('/');
    await router.push('/reels');
    await flushPromises();
    expect(appStore.reelModalBackgroundPath).toBeNull();
    expect(router.currentRoute.value.name).toBe('reels');
    wrapper.unmount();
  });

  it('requires saved-item access for collections routes', async () => {
    const authStore = useAuthStore(pinia);
    authStore.$patch({
      ready: true,
      capabilities: {
        canManageLibrary: false,
        canDeleteMedia: false,
        canAccessSettings: false,
        canUseSharedLikes: false,
        canUseLocalFavorites: false,
        canUseSharedCollections: false,
        canUseLocalCollections: false
      }
    });

    expect(canAccessRoute(router.resolve('/collections'))).toBe(false);
    expect(canAccessRoute(router.resolve('/collections/saved'))).toBe(false);

    await router.replace('/collections');
    await flushPromises();
    expect(router.currentRoute.value.name).toBe('home');

    authStore.$patch({
      capabilities: {
        canManageLibrary: false,
        canDeleteMedia: false,
        canAccessSettings: false,
        canUseSharedLikes: false,
        canUseLocalFavorites: false,
        canUseSharedCollections: false,
        canUseLocalCollections: true
      }
    });

    expect(canAccessRoute(router.resolve('/collections'))).toBe(true);
    expect(canAccessRoute(router.resolve('/collections/saved'))).toBe(true);

    await router.replace('/collections/saved');
    await flushPromises();
    expect(router.currentRoute.value.name).toBe('collection');
    expect(router.currentRoute.value.params.slug).toBe('saved');
  });

  it('keeps the archive catalog restricted to administrators', () => {
    const authStore = useAuthStore(pinia);
    authStore.$patch({
      ready: true,
      capabilities: {
        canManageLibrary: false,
        canDeleteMedia: false,
        canAccessSettings: false,
        canUseSharedLikes: false,
        canUseLocalFavorites: false,
        canUseSharedCollections: false,
        canUseLocalCollections: false
      }
    });

    expect(canAccessRoute(router.resolve('/archive-catalog'))).toBe(false);
    expect(canAccessRoute(router.resolve('/local-admission'))).toBe(false);
    expect(canAccessRoute(router.resolve('/local-admission/17'))).toBe(false);

    authStore.$patch({
      capabilities: {
        ...authStore.capabilities,
        canAccessSettings: true
      }
    });
    expect(canAccessRoute(router.resolve('/archive-catalog'))).toBe(true);
    expect(canAccessRoute(router.resolve('/local-admission'))).toBe(true);
    expect(canAccessRoute(router.resolve('/local-admission/17'))).toBe(true);
  });

  it('keeps shared folder routes outside normal app capability checks', () => {
    const authStore = useAuthStore(pinia);
    authStore.$patch({
      ready: true,
      capabilities: {
        canManageLibrary: false,
        canDeleteMedia: false,
        canAccessSettings: false,
        canUseSharedLikes: false,
        canUseLocalFavorites: false,
        canUseSharedCollections: false,
        canUseLocalCollections: false
      }
    });

    expect(canAccessRoute(router.resolve('/share/family'))).toBe(true);
    expect(canAccessRoute(router.resolve('/share/family/images/42'))).toBe(true);
    expect(canAccessRoute(router.resolve('/share/family/posts/42'))).toBe(true);
  });
});
