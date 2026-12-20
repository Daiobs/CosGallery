<template>
  <!-- Desktop: fixed sidebar + content with margin-left -->
  <!-- Mobile: no sidebar, fixed bottom nav handles navigation -->
  <div
    class="app-shell flex min-h-screen overflow-x-clip"
    :class="{
      'app-shell--standalone': isStandaloneDisplay,
      'app-shell--sidebar-expanded': sidebarExpanded,
      'app-shell--home': isHomeShell,
      'app-shell--explore': isExploreShell,
      'app-shell--reels': isReelsShell
    }"
  >
    <!-- Sidebar: fixed on desktop, hidden on mobile -->
    <SidebarNav
      :inert="isHomeReelOverlay || undefined"
      :aria-hidden="isHomeReelOverlay ? 'true' : undefined"
      class="hidden md:flex fixed top-0 left-0 h-screen z-30"
      :expanded="sidebarExpanded"
      :panel-open="Boolean(activityAnchor)"
      @expanded-change="sidebarExpanded = $event"
      @open-display-preferences="openDisplayPreferences"
      @open-more="dismissActivity(false)"
    >
      <template #activity>
        <ScanActivityTrigger v-if="showActivity" v-bind="activityTrigger" @activate="toggleActivity" />
      </template>
    </SidebarNav>
    <!-- Content: margin-left matches sidebar width on desktop -->
    <div class="app-shell__content flex flex-1 min-h-screen min-w-0 flex-col">
      <TopNav
        :inert="isHomeReelOverlay || undefined"
        :aria-hidden="isHomeReelOverlay ? 'true' : undefined"
        :has-activity="showActivity"
        :panel-open="Boolean(activityAnchor)"
        @open-display-preferences="openDisplayPreferences"
        @open-more="dismissActivity(false)"
      >
        <template #activity>
          <ScanActivityTrigger v-if="showActivity" v-bind="activityTrigger" mobile @activate="toggleActivity" />
        </template>
      </TopNav>
      <div
        v-if="appStore.hasOfflineVolumes && !isImmersiveShell"
        class="mx-10 mt-3 rounded-lg border border-border bg-surface px-4 py-2 text-xs text-muted md:mx-[0.9rem]"
        role="status"
        data-test="offline-volume-banner"
      >
        {{
          appStore.isReadOnlyOfflineMode
            ? t('settings.storageBanner.allOffline')
            : t('settings.storageBanner.partialOffline', { names: appStore.offlineVolumeNames.join('、') })
        }}
      </div>
      <main
        class="app-shell__main flex-1 min-h-0"
        :class="[
          isImmersiveShell
            ? 'px-0 pt-0 pb-0 md:px-0 md:pt-0 md:pb-0'
            : [
                route.name === 'archive-catalog' || route.meta.admission ? 'px-3' : 'px-10',
                'pt-7 pb-28 md:px-[0.9rem] md:pt-4 md:pb-10'
              ]
        ]"
      >
        <slot />
      </main>
    </div>

    <Teleport to="body">
      <ScanActivityPanel
        v-if="activityAnchor"
        :mobile="mobile"
        :anchor="activityAnchor"
        @dismiss="dismissActivity"
      >
        <div class="flex items-start justify-between gap-3">
          <h2 id="scan-activity-heading" class="m-0 text-base">
            {{ scan?.isScanning ? getScanTitle(scan) : t('scanActivity.title') }}
          </h2>
          <button
            class="btn-ghost shrink-0"
            type="button"
            data-scan-close
            autofocus
            @click="dismissActivity()"
          >{{ t('common.close') }}</button>
        </div>
        <ScanActivityContent :held-result="heldResult" @navigate="dismissActivity(false)" />
        <RouterLink
          class="text-[0.85rem] font-semibold text-accent-strong"
          :to="authStore.canAccessSettings ? { name: 'settings', hash: '#library' } : { name: 'library' }"
          @click="dismissActivity(false)"
        >{{ t(authStore.canAccessSettings ? 'scanActivity.openSettings' : 'scanActivity.openLibrary') }}</RouterLink>
      </ScanActivityPanel>
      <DisplayPreferencesDialog v-if="displayPreferencesAnchor" @close="closeDisplayPreferences()" />
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, provide, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink, useRoute } from 'vue-router';

import DisplayPreferencesDialog from './DisplayPreferencesDialog.vue';
import SidebarNav from './SidebarNav.vue';
import TopNav from './TopNav.vue';
import ScanActivityContent from './ScanActivityContent.vue';
import ScanActivityPanel from './ScanActivityPanel.vue';
import ScanActivityTrigger from './ScanActivityTrigger.vue';
import { openScanActivityKey } from './scan-activity';
import type { ScanRunSummary } from '../types/api';
import { useAppStore } from '../stores/app';
import { useAuthStore } from '../stores/auth';
import { getScanTitle } from '../utils/scan-progress';

const appStore = useAppStore();
const authStore = useAuthStore();
const route = useRoute();
const { t } = useI18n();
const sidebarExpanded = ref(false);
const isStandaloneDisplay = ref(false);
const displayPreferencesAnchor = shallowRef<HTMLButtonElement | null>(null);
const isHomeReelOverlay = computed(
  () => route.name === 'reels' && route.query.from === 'home' && Boolean(appStore.reelModalBackgroundPath)
);
const isHomeShell = computed(() => route.name === 'home' || isHomeReelOverlay.value);
const isExploreShell = computed(() => route.meta.shell === 'explore');
const isReelsShell = computed(() => route.meta.shell === 'reels' && !isHomeReelOverlay.value);
const isImmersiveShell = computed(() => isExploreShell.value || isReelsShell.value);
const scan = computed(() => appStore.stats?.scan ?? null);
const issue = computed(() => authStore.canAccessSettings && appStore.unacknowledgedScanIssues.length > 0);
const awayCompletion = computed(() => authStore.canAccessSettings && appStore.scanCompletion?.surface === null);
const activityAnchor = shallowRef<HTMLElement | null>(null);
const heldResult = shallowRef<ScanRunSummary | null>(null);
const media = window.matchMedia('(max-width: 767.98px)');
const mobile = ref(media.matches);
const showActivity = computed(() =>
  Boolean(
    activityAnchor.value
    || scan.value?.isScanning
    || issue.value
    || awayCompletion.value
    || appStore.scanStatusUnavailable
  )
);
const activityTrigger = computed(() => {
  const state = scan.value?.operation?.state;
  const stopping = state === 'cancelling';
  let status = 'showDetails';
  if (scan.value?.isScanning) status = 'runningDetails';
  if (state === 'cancelling' || state === 'queued') status = `state.${state}`;
  if (issue.value && !scan.value?.isScanning) status = 'attentionDetails';
  if (appStore.scanStatusUnavailable) status = 'unavailableDetails';
  return {
    label: t(`scanActivity.${status}`),
    expanded: Boolean(activityAnchor.value),
    stopping,
    running: !stopping && !appStore.scanStatusUnavailable && Boolean(scan.value?.isScanning),
    attention: issue.value || appStore.scanStatusUnavailable
  };
});

function dismissActivity(restoreFocus = true) {
  const anchor = activityAnchor.value;
  const completion = appStore.scanCompletion;
  const reviewed =
    anchor
    && completion?.surface === null
    && !issue.value
    && (heldResult.value ? heldResult.value.id === completion.result.id : !scan.value?.isScanning);
  if (reviewed) {
    appStore.reviewDeferredScanCompletion();
  }
  activityAnchor.value = null;
  heldResult.value = null;
  if (restoreFocus && !isHomeReelOverlay.value) {
    void nextTick(() => {
      if (anchor?.isConnected) {
        anchor.focus();
      }
    });
  }
}

function toggleActivity(event: MouseEvent) {
  if (activityAnchor.value) {
    dismissActivity();
    return;
  }
  if (isHomeReelOverlay.value || !(event.currentTarget instanceof HTMLElement)) {
    return;
  }
  void closeDisplayPreferences(false);
  activityAnchor.value = event.currentTarget;
  void appStore.refreshScanProgress();
}

function onLayoutChange(event: MediaQueryListEvent) {
  dismissActivity(false);
  mobile.value = event.matches;
}

provide(openScanActivityKey, toggleActivity);
watch(() => authStore.canAccessSettings, () => dismissActivity(false));
watch(
  () => scan.value?.lastCompletedScan,
  (result, previous) => {
    if (activityAnchor.value && result && result.id !== previous?.id) {
      heldResult.value = result;
    }
  }
);
watch(
  () => route.fullPath,
  (_path, previous) => {
    dismissActivity(false);
    if (previous) {
      appStore.leaveScanSurface(previous);
    }
  }
);

function openDisplayPreferences(anchor: HTMLButtonElement) {
  if (isHomeReelOverlay.value) return;
  dismissActivity(false);
  displayPreferencesAnchor.value = anchor;
}

async function closeDisplayPreferences(restoreFocus = true) {
  const anchor = displayPreferencesAnchor.value;
  displayPreferencesAnchor.value = null;
  if (!restoreFocus || !anchor || isHomeReelOverlay.value) return;
  await nextTick();
  const isMobileViewport = window.matchMedia?.('(max-width: 767.98px)').matches ?? false;
  const target = anchor.getClientRects().length
    ? anchor
    : document.querySelector<HTMLButtonElement>(isMobileViewport ? '.mobile-nav__more-button' : '.sidebar__more');
  target?.focus();
}

watch(
  () => route.fullPath,
  () => {
    void closeDisplayPreferences(false);
  }
);

watch(isHomeReelOverlay, (overlayOpen) => {
  if (overlayOpen) {
    dismissActivity(false);
    void closeDisplayPreferences(false);
  }
});

onMounted(() => {
  media.addEventListener?.('change', onLayoutChange);
  const navigatorWithStandalone = navigator as Navigator & { standalone?: boolean };
  isStandaloneDisplay.value =
    window.matchMedia('(display-mode: standalone)').matches ||
    navigatorWithStandalone.standalone === true;
});

onUnmounted(() => {
  media.removeEventListener?.('change', onLayoutChange);
});
</script>

<style scoped>
.app-shell {
  --sidebar-collapsed-width: 4.85rem;
  --sidebar-expanded-width: 15rem;
  --sidebar-width-duration: 180ms;
  --sidebar-motion-easing: cubic-bezier(0.22, 1, 0.36, 1);
  --mobile-safe-area-bottom: 0px;
  --mobile-bottom-nav-height: calc(3.55rem + var(--mobile-safe-area-bottom));
}

.app-shell--standalone {
  --mobile-safe-area-bottom: env(safe-area-inset-bottom, 0px);
}

.app-shell--reels {
  height: 100dvh;
  min-height: 100dvh;
}

.app-shell--reels .app-shell__content {
  height: 100dvh;
  min-height: 100dvh;
}

.app-shell--reels .app-shell__main {
  overflow: hidden;
}

/* The sidebar and content share one explicit expansion state and timing. */
@media (min-width: 48rem) {
  .app-shell__content {
    margin-left: var(--sidebar-collapsed-width);
    transition: margin-left var(--sidebar-width-duration) var(--sidebar-motion-easing);
  }

  .app-shell--sidebar-expanded > .app-shell__content {
    margin-left: var(--sidebar-expanded-width);
  }
}

@media (prefers-reduced-motion: reduce) {
  .app-shell {
    --sidebar-width-duration: 0ms;
  }
}

/* The mobile nav ends at 768px while UnoCSS md starts at 980px.
   Keep desktop navigation visible across the intermediate tablet/portrait range. */
@media (min-width: 768px) and (max-width: 979.98px) {
  .app-shell :deep(> .sidebar) {
    display: flex;
  }

  .app-shell :deep(.mobile-nav) {
    display: none;
  }
}

@media (max-width: 767.98px) {
  .app-shell--reels .app-shell__content {
    height: calc(100dvh - var(--mobile-bottom-nav-height));
    min-height: calc(100dvh - var(--mobile-bottom-nav-height));
  }
}
</style>
