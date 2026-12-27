import { createRouter, createWebHistory, type RouteLocationNormalized } from 'vue-router';
import { installRouteLoadRecovery } from '../utils/route-load-recovery';
import { isGalleryReadingRoute, sanitizedGalleryQuery } from '../utils/creator-gallery-labels';

import PostView from '../views/PostView.vue';
import ReelsView from '../views/ReelsView.vue';
import { useAppStore } from '../stores/app';
import { useAuthStore } from '../stores/auth';
import { useExploreStore } from '../stores/explore';
import { pinia } from '../stores/pinia';
import {
  admissionDefaultDestination,
  hasRetiredStage3Kind,
  legacyCatalogDestination
} from '../utils/creator-admission-navigation';
import type { AuthCapabilities } from '../types/api';

type RouteCapability = keyof AuthCapabilities;

// Code-split views per route so initial load parses only the app shell and active
// route chunk. Component identity and KeepAlive keys remain Vue Router's route
// components, not wrapper components.
const HomeView = () => import('../views/HomeView.vue');
const LibraryView = () => import('../views/CosGalleryHomeView.vue');
const LikesView = () => import('../views/LikesView.vue');
const CollectionsView = () => import('../views/CollectionsView.vue');
const CollectionView = () => import('../views/CollectionView.vue');
const ExploreView = () => import('../views/ExploreView.vue');
const FolderView = () => import('../views/FolderView.vue');
const WorkGalleryView = () => import('../views/WorkGalleryView.vue');
const CanonicalCreatorView = () => import('../views/CanonicalCreatorView.vue');
const MomentView = () => import('../views/MomentView.vue');
const PlaceView = () => import('../views/PlaceView.vue');
const PlacesView = () => import('../views/PlacesView.vue');
const SharedFolderView = () => import('../views/SharedFolderView.vue');
const SharedPostView = () => import('../views/SharedPostView.vue');
const TrashView = () => import('../views/TrashView.vue');
const SettingsView = () => import('../views/SettingsView.vue');
const ArchiveCatalogView = () => import('../views/ArchiveCatalogView.vue');
const LocalAdmissionView = () => import('../views/LocalAdmissionView.vue');
const LocalAdmissionWorkspace = () => import('../views/LocalAdmissionWorkspace.vue');
const LocalReviewView = () => import('../views/LocalReviewView.vue');
const CreatorAdmissionView = () => import('../views/CreatorAdmissionView.vue');
const UpstreamRadarView = () => import('../views/UpstreamRadarView.vue');
const UpstreamStagingView = () => import('../views/UpstreamStagingView.vue');
const WorkTagsManageView = () => import('../views/WorkTagsManageView.vue');
const SmartCollectionsView = () => import('../views/SmartCollectionsView.vue');
const SmartCollectionDetailView = () => import('../views/SmartCollectionDetailView.vue');

function shouldPreserveModalScroll(to: RouteLocationNormalized, from: RouteLocationNormalized) {
  const appStore = useAppStore(pinia);
  const reelBackground = appStore.reelModalBackgroundPath;
  if (
    reelBackground &&
    ((to.name === 'reels' && (from.fullPath === reelBackground || from.name === 'reels')) ||
      (from.name === 'reels' && (to.fullPath === reelBackground || to.name === 'reels')))
  ) {
    return true;
  }

  const backgroundPath = appStore.imageModalBackgroundPath;

  if (!backgroundPath) {
    return false;
  }

  const isOpeningModal = to.name === 'image' && from.fullPath === backgroundPath;
  const isClosingModal = from.name === 'image' && to.fullPath === backgroundPath;
  const isNavigatingWithinModal = to.name === 'image' && from.name === 'image';

  return isOpeningModal || isClosingModal || isNavigatingWithinModal;
}

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    {
      path: '/',
      name: 'home',
      component: HomeView
    },
    {
      path: '/post/:id',
      alias: '/image/:id',
      name: 'image',
      component: PostView,
      props: true
    },
    {
      path: '/library',
      name: 'library',
      component: LibraryView
    },
    {
      path: '/explore',
      name: 'explore',
      component: ExploreView,
      meta: {
        shell: 'explore'
      }
    },
    {
      path: '/reels/:id?',
      name: 'reels',
      component: ReelsView,
      meta: {
        shell: 'reels'
      }
    },
    {
      path: '/likes/posts',
      name: 'likes',
      component: LikesView,
      meta: {
        requiresSavedItems: true
      }
    },
    {
      path: '/collections',
      name: 'collections',
      component: CollectionsView,
      meta: {
        requiresSavedItems: true
      }
    },
    {
      path: '/collections/:slug',
      name: 'collection',
      component: CollectionView,
      props: true,
      meta: {
        requiresSavedItems: true
      }
    },
    {
      path: '/trash',
      name: 'trash',
      component: TrashView,
      meta: {
        requiredCapability: 'canDeleteMedia'
      }
    },
    {
      path: '/settings',
      name: 'settings',
      component: SettingsView,
      meta: {
        requiredCapability: 'canAccessSettings'
      }
    },
    {
      path: '/work-tags',
      name: 'work-tags',
      component: WorkTagsManageView,
      meta: {
        requiredCapability: 'canAccessSettings'
      }
    },
    {
      path: '/smart-collections',
      name: 'smart-collections',
      component: SmartCollectionsView,
      meta: {
        requiredCapability: 'canAccessSettings'
      }
    },
    {
      path: '/smart-collections/:slug',
      name: 'smart-collection-detail',
      component: SmartCollectionDetailView,
      props: true,
      meta: {
        requiredCapability: 'canAccessSettings'
      }
    },
    {
      path: '/archive-catalog',
      name: 'archive-catalog',
      component: ArchiveCatalogView,
      meta: {
        requiredCapability: 'canAccessSettings'
      }
    },
    {
      path: '/creator-admission',
      name: 'creator-admission',
      component: CreatorAdmissionView,
      redirect: admissionDefaultDestination,
      meta: { requiredCapability: 'canAccessSettings', admission: true },
      children: [
        { path: 'radar', name: 'upstream-radar', component: UpstreamRadarView },
        { path: 'staging', name: 'upstream-staging', component: UpstreamStagingView },
        { path: 'local', name: 'local-admission-workspace', component: LocalAdmissionWorkspace },
        { path: 'local/:creatorId', name: 'local-admission', component: LocalAdmissionView },
        { path: 'costuan', redirect: { name: 'upstream-radar', query: {}, hash: '' } },
        { path: 'review', name: 'local-review', component: LocalReviewView }
      ]
    },
    {
      path: '/local-admission',
      meta: { requiredCapability: 'canAccessSettings' },
      redirect: to => ({ name: 'local-admission-workspace', query: to.query, hash: to.hash })
    },
    {
      path: '/local-admission/:creatorId',
      meta: { requiredCapability: 'canAccessSettings' },
      redirect: to => ({ name: 'local-admission', params: to.params, query: to.query, hash: to.hash })
    },
    {
      path: '/local-review',
      meta: { requiredCapability: 'canAccessSettings' },
      redirect: to => {
        if (hasRetiredStage3Kind(to.query.kind)) {
          return { name: 'upstream-radar', query: {}, hash: '', replace: true };
        }
        return { name: 'local-review', query: to.query, hash: to.hash };
      }
    },
    {
      path: '/moments/:id',
      name: 'moment',
      component: MomentView,
      props: true
    },
    {
      path: '/places',
      name: 'places',
      component: PlacesView
    },
    {
      path: '/places/:slug',
      name: 'place',
      component: PlaceView,
      props: true
    },
    {
      path: '/library/:creatorId/works/:postId',
      name: 'canonical-work-gallery',
      component: WorkGalleryView,
      props: true
    },
    {
      path: '/library/:creatorId',
      name: 'canonical-creator',
      component: CanonicalCreatorView,
      props: true
    },
    {
      path: '/creators/:creatorId/works/:postId',
      redirect: to => ({ name: 'canonical-work-gallery', params: to.params, query: to.query })
    },
    {
      path: '/creators/:creatorId',
      redirect: to => ({ name: 'canonical-creator', params: to.params, query: to.query })
    },
    {
      path: '/f/:slug/works/:postId',
      name: 'work-gallery',
      component: WorkGalleryView,
      props: true
    },
    {
      path: '/f/:slug',
      alias: '/folders/:slug',
      name: 'folder',
      component: FolderView,
      props: true
    },
    {
      path: '/share/:slug',
      name: 'shared-folder',
      component: SharedFolderView,
      props: true,
      meta: {
        publicShare: true
      }
    },
    {
      path: '/share/:slug/posts/:id',
      name: 'shared-post',
      component: SharedPostView,
      props: true,
      meta: {
        publicShare: true
      }
    },
    {
      path: '/share/:slug/images/:id',
      name: 'shared-image',
      component: SharedPostView,
      props: true,
      meta: {
        publicShare: true
      }
    }
  ],
  scrollBehavior(to, from, savedPosition) {
    if (to.name === 'library' && from.name === 'library') {
      // The library owns filter/page navigation intent and its keyed reading
      // positions, including Back/Forward between filter combinations.
      return false;
    }
    if (to.path === '/archive-catalog' && from.path === to.path) {
      // Changing the selected management panel/tab must not move its list.
      return false;
    }
    if (to.name === 'canonical-work-gallery' && from.name === to.name
      && to.params.creatorId === from.params.creatorId && to.params.postId === from.params.postId) {
      // The same grid stays mounted while its query-driven viewer opens/switches/closes.
      return false;
    }
    if (to.name === 'canonical-creator' && from.name === to.name && to.params.creatorId === from.params.creatorId) {
      // Infinite loading records its range in the URL without jumping to the top.
      return false;
    }
    // Work modals and Home Reel overlays keep their background view mounted.
    // Their exact locked position wins over an older history position
    // (e.g. after Back, re-opening and closing again).
    if (
      (to.query.context === 'work' || from.query.context === 'work' || to.query.from === 'home' || from.query.from === 'home') &&
      shouldPreserveModalScroll(to, from)
    ) {
      return false;
    }

    if (savedPosition) {
      // Repeating a search can reuse a history slot with an older offset.
      // App restores the exact position of the results behind this modal.
      if (
        from.name === 'image' && to.name === 'explore' &&
        shouldPreserveModalScroll(to, from) && useExploreStore(pinia).searchItems.length > 0
      ) {
        return false;
      }
      // Route meta lives for this navigation only. A reload can retain stale history.forward.
      if (to.name === 'archive-catalog' && from.name === 'local-admission') {
        to.meta.rosterReturn = { path: from.path, top: savedPosition.top };
      }
      return savedPosition;
    }

    if (shouldPreserveModalScroll(to, from)) {
      return false;
    }

    return { top: 0 };
  }
});

export function getRouteRequiredCapability(route: Pick<RouteLocationNormalized, 'meta'>): RouteCapability | null {
  const capability = route.meta.requiredCapability;
  return typeof capability === 'string' ? (capability as RouteCapability) : null;
}

export function routeRequiresSavedItems(route: Pick<RouteLocationNormalized, 'meta'>): boolean {
  return route.meta.requiresSavedItems === true;
}

export function routeAllowsPublicShareAccess(route: Pick<RouteLocationNormalized, 'meta'>): boolean {
  return route.meta.publicShare === true;
}

export function canAccessRoute(route: Pick<RouteLocationNormalized, 'meta'>): boolean {
  if (routeAllowsPublicShareAccess(route)) {
    return true;
  }

  const authStore = useAuthStore(pinia);
  const requiredCapability = getRouteRequiredCapability(route);

  if (requiredCapability) {
    return authStore.capabilities[requiredCapability] === true;
  }

  if (routeRequiresSavedItems(route)) {
    return authStore.canUseSavedItems;
  }

  return true;
}

router.beforeEach((to, from) => {
  const appStore = useAppStore(pinia);
  // Opening or refreshing a bookmarked Home-origin Reel starts a new session:
  // without the mounted Home background it is a standalone Reels route.
  if (to.name === 'reels' && to.query.from === 'home' && !appStore.reelModalBackgroundPath) {
    return {
      name: 'reels',
      params: to.params,
      query: { ...to.query, from: undefined },
      hash: to.hash,
      replace: true
    };
  }
  // A fresh visit from the sidebar is a standalone Reels page, not a
  // resurrection of an earlier Home overlay. Back/Forward retains the
  // from=home URL that was created when the Home media surface was opened.
  if (to.name === 'reels' && from.name === 'home' && to.query.from !== 'home') {
    appStore.clearReelModalBackground();
  }
  if (to.name === 'archive-catalog') {
    const destination = legacyCatalogDestination(to);
    if (destination) return destination;
  }
  const authStore = useAuthStore(pinia);
  if (!authStore.ready) {
    return true;
  }

  if (isGalleryReadingRoute(to.name)) {
    const query = sanitizedGalleryQuery(to.query, authStore.isAdmin);
    if (JSON.stringify(query) !== JSON.stringify(to.query)) return { path: to.path, query, hash: to.hash, replace: true };
  }

  return canAccessRoute(to) ? true : { name: 'home' };
});

// Register before app.use(router) starts the initial navigation, including deep links.
export const routeLoadRecovery = installRouteLoadRecovery(router);
