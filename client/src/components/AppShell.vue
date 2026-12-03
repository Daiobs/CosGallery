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
      @expanded-change="sidebarExpanded = $event"
      @open-display-preferences="openDisplayPreferences"
    />
    <!-- Content: margin-left matches sidebar width on desktop -->
    <div class="app-shell__content flex flex-1 min-h-screen min-w-0 flex-col">
      <TopNav
        :inert="isHomeReelOverlay || undefined"
        :aria-hidden="isHomeReelOverlay ? 'true' : undefined"
        @open-display-preferences="openDisplayPreferences"
      />
      <main
        class="app-shell__main flex-1 min-h-0"
        :class="[
          isImmersiveShell
            ? 'px-0 pt-0 pb-0 md:px-0 md:pt-0 md:pb-0'
            : 'px-10 pt-7 pb-28 md:px-[0.9rem] md:pt-4 md:pb-10',
          showStickyScanStatus && !isReelsShell ? 'pb-48 md:pb-40' : ''
        ]"
      >
        <slot />
      </main>
    </div>

    <div
      v-if="showStickyScanStatus"
      class="app-shell__scan-status pointer-events-none fixed inset-x-0 z-30 flex justify-center px-4"
      role="status"
      aria-live="polite"
    >
      <section
        class="pointer-events-auto w-[min(100%,44rem)] rounded-[1.15rem] border border-white/12 px-4 py-[0.95rem] text-white shadow-[0_24px_60px_rgba(15,23,42,0.38)] backdrop-blur-[18px] md:px-5"
        style="background: linear-gradient(135deg, rgba(15,23,42,0.95) 0%, rgba(17,24,39,0.98) 100%);"
      >
        <div class="grid gap-[0.75rem]">
          <div class="flex items-start justify-between gap-4 max-sm:flex-col max-sm:items-start">
            <div class="grid gap-[0.2rem] min-w-0">
              <strong class="text-[0.96rem] leading-tight tracking-[-0.02em]">{{ stickyScanTitle }}</strong>
              <p class="m-0 text-[0.84rem] leading-[1.45] text-white/75">{{ stickyScanSummary }}</p>
              <p v-if="stickyScanActionLine" class="m-0 min-w-0 truncate text-[0.77rem] font-semibold text-[#dbeafe]">
                {{ stickyScanActionLine }}
              </p>
            </div>
            <span
              class="inline-flex items-center justify-center min-h-8 px-[0.72rem] py-[0.34rem] rounded-full text-[0.73rem] font-bold whitespace-nowrap text-[#dbeafe]"
              style="background: rgba(78, 197, 255, 0.16);"
            >
              {{ stickyScanPhaseLabel }}
            </span>
          </div>

          <div
            class="relative h-[0.72rem] overflow-hidden rounded-full"
            style="background: rgba(255, 255, 255, 0.12);"
            aria-hidden="true"
          >
            <div
              v-if="stickyScanBarState.indeterminate"
              class="app-shell__scan-bar app-shell__scan-bar--indeterminate absolute inset-y-0 left-0 w-[38%] rounded-full shadow-[inset_0_0_0_1px_rgba(255,255,255,0.12)]"
            />
            <div
              v-else
              class="absolute inset-y-0 left-0 rounded-full shadow-[inset_0_0_0_1px_rgba(255,255,255,0.12)]"
              style="background: linear-gradient(90deg, #38bdf8 0%, #4ec5ff 48%, #f8fafc 100%);"
              :style="{ width: `${stickyScanBarState.percent}%` }"
            />
          </div>

          <div class="flex flex-wrap items-center gap-x-4 gap-y-2 text-[0.82rem] text-white/72">
            <span>{{ stickyScanMetricLine }}</span>
          </div>
        </div>
      </section>
    </div>

    <Teleport to="body">
      <DisplayPreferencesDialog v-if="displayPreferencesAnchor" @close="closeDisplayPreferences()" />
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute } from 'vue-router';

import DisplayPreferencesDialog from './DisplayPreferencesDialog.vue';
import SidebarNav from './SidebarNav.vue';
import TopNav from './TopNav.vue';

import { useAppStore } from '../stores/app';
import {
  getScanActionLine,
  getScanBarState,
  getScanMetricLine,
  getScanPhaseLabel,
  getScanSummary
} from '../utils/scan-progress';

const appStore = useAppStore();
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
const activeScan = computed(() => appStore.stats?.scan ?? null);
const showStickyScanStatus = computed(() => Boolean(activeScan.value?.isScanning));

const stickyScanTitle = computed(() => {
  if (activeScan.value?.scanReason === 'rebuild') {
    return t('appShell.scanStatus.rebuildingLibrary');
  }

  if (activeScan.value?.scanReason === 'rebuild-thumbnails') {
    return t('appShell.scanStatus.regeneratingThumbnails');
  }

  return t('appShell.scanStatus.scanningLibrary');
});

const stickyScanPhaseLabel = computed(() => getScanPhaseLabel(activeScan.value));
const stickyScanSummary = computed(() => getScanSummary(activeScan.value));
const stickyScanActionLine = computed(() => getScanActionLine(activeScan.value));
const stickyScanMetricLine = computed(() => getScanMetricLine(activeScan.value));
const stickyScanBarState = computed(() => getScanBarState(activeScan.value));

function openDisplayPreferences(anchor: HTMLButtonElement) {
  if (isHomeReelOverlay.value) return;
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
    void closeDisplayPreferences(false);
  }
});

onMounted(() => {
  const navigatorWithStandalone = navigator as Navigator & { standalone?: boolean };
  isStandaloneDisplay.value =
    window.matchMedia('(display-mode: standalone)').matches ||
    navigatorWithStandalone.standalone === true;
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

.app-shell__scan-bar {
  background: linear-gradient(90deg, #38bdf8 0%, #4ec5ff 48%, #f8fafc 100%);
}

.app-shell__scan-bar--indeterminate {
  animation: app-shell-scan-indeterminate 1.15s ease-in-out infinite;
}

.app-shell__scan-status {
  bottom: 1rem;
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

  .app-shell__scan-status {
    bottom: calc(var(--mobile-bottom-nav-height) + 1.65rem);
  }
}

@keyframes app-shell-scan-indeterminate {
  0% {
    transform: translateX(-110%);
  }

  100% {
    transform: translateX(260%);
  }
}
</style>
