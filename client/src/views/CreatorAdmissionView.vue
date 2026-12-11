<template>
  <section class="admission-shell mx-auto w-full max-w-[92rem] px-1 pb-12 sm:px-4 lg:px-6">
    <header class="mb-5">
      <div>
        <h1 class="m-0 text-2xl font-semibold sm:text-3xl">博主入库</h1>
        <p class="mt-2 mb-0 text-sm text-muted">发现新更 → 批量转存解包 → 确认本地入库，按顺序从左到右完成追更。</p>
      </div>
    </header>
    <nav aria-label="入库方式" class="admission-nav mb-5 flex items-center gap-4 overflow-x-auto whitespace-nowrap border-b border-border sm:gap-6">
      <RouterLink
        :to="radarLocation"
        :aria-current="module === 'radar' ? 'page' : undefined"
        class="module-link inline-flex shrink-0 items-center gap-1.5 border-b-2 px-1 py-3 text-sm font-semibold"
        :class="module === 'radar' ? 'border-accent text-accent' : 'border-transparent text-muted'"
        data-test="nav-tab-radar"
      >
        <span>追更雷达</span>
        <span
          v-if="radarNetMissing > 0"
          class="inline-flex min-w-[1.15rem] items-center justify-center rounded-full bg-red-500 px-1.5 py-0.5 text-[0.7rem] font-bold leading-none text-white"
          data-test="radar-net-missing-badge"
          :title="`当前已收录追更博主有 ${radarNetMissing} 套净缺失待补（不含未开坑名单与已忽略项）`"
        >{{ radarNetMissing > 99 ? '99+' : radarNetMissing }}</span>
      </RouterLink>
      <RouterLink
        :to="stagingLocation"
        :aria-current="module === 'staging' ? 'page' : undefined"
        class="module-link inline-flex shrink-0 items-center gap-1.5 border-b-2 px-1 py-3 text-sm font-semibold"
        :class="module === 'staging' ? 'border-accent text-accent' : 'border-transparent text-muted'"
        data-test="nav-tab-staging"
      >
        <span>转存与解包</span>
      </RouterLink>
      <RouterLink
        :to="localLocation"
        :aria-current="module === 'local' ? 'page' : undefined"
        class="module-link inline-flex shrink-0 items-center gap-1.5 border-b-2 px-1 py-3 text-sm font-semibold"
        :class="module === 'local' ? 'border-accent text-accent' : 'border-transparent text-muted'"
        data-test="nav-tab-local"
      >
        <span>本地入库</span>
      </RouterLink>
      <span class="h-4 w-px shrink-0 bg-border sm:ml-auto" aria-hidden="true" />
      <RouterLink
        :to="costuanLocation"
        :aria-current="module === 'costuan' ? 'page' : undefined"
        class="module-link inline-flex shrink-0 items-center gap-1.5 border-b-2 px-1 py-3 text-sm font-medium"
        :class="module === 'costuan' ? 'border-accent text-accent' : 'border-transparent text-muted/80 hover:text-muted'"
        data-test="nav-tab-costuan"
      >
        <span>Costuan</span>{{ ' ' }}<span class="rounded bg-surface-hover px-1.5 py-0.5 text-[0.68rem] font-normal text-muted">(旧版)</span>
      </RouterLink>
    </nav>
    <RouterView v-slot="{ Component, route: childRoute }">
      <KeepAlive :max="8">
        <component :is="Component" :key="childKey(childRoute)" />
      </KeepAlive>
    </RouterView>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, RouterView, useRoute, type RouteLocationNormalizedLoaded } from 'vue-router';
import { fetchUpstreamRadarSummary } from '../api/upstream-radar';
import { admissionModule } from '../utils/creator-admission-navigation';

const UPSTREAM_RADAR_UPDATED_EVENT = 'cosgallery:upstream-radar-updated';
const route = useRoute();
const module = computed(() => admissionModule(route));
const radarLocation = ref('/creator-admission/radar');
const stagingLocation = ref('/creator-admission/staging');
const localLocation = ref('/creator-admission/local');
const costuanLocation = ref('/creator-admission/costuan?workspace=source');
const radarNetMissing = ref(0);

async function refreshRadarBadge() {
  try {
    const summary = await fetchUpstreamRadarSummary();
    radarNetMissing.value = summary.actionableBadgeCount ?? summary.ownedNetMissing ?? summary.totalNetMissing;
  } catch {
    // Non-blocking badge fetch; never interrupts local or Costuan admission flows.
  }
}

const handleRadarUpdated = (event: Event) => {
  const detail = (event as CustomEvent<{ actionableBadgeCount?: unknown; totalNetMissing?: unknown }>).detail;
  if (detail && typeof detail.actionableBadgeCount === 'number' && Number.isFinite(detail.actionableBadgeCount)) {
    radarNetMissing.value = detail.actionableBadgeCount;
    return;
  }
  if (detail && typeof detail.totalNetMissing === 'number' && Number.isFinite(detail.totalNetMissing)) {
    radarNetMissing.value = detail.totalNetMissing;
    return;
  }
  void refreshRadarBadge();
};

onMounted(() => {
  void refreshRadarBadge();
  window.addEventListener(UPSTREAM_RADAR_UPDATED_EVENT, handleRadarUpdated);
});

onUnmounted(() => {
  window.removeEventListener(UPSTREAM_RADAR_UPDATED_EVENT, handleRadarUpdated);
});

// Only this mounted container's tab state; explicit links always take precedence.
watch(() => route.fullPath, () => {
  if (!route.matched.some(record => record.name === 'creator-admission')) return;
  if (module.value === 'local') localLocation.value = route.fullPath;
  else if (module.value === 'radar') radarLocation.value = route.fullPath;
  else if (module.value === 'staging') stagingLocation.value = route.fullPath;
  else costuanLocation.value = route.fullPath;
}, { immediate: true });
function childKey(child: RouteLocationNormalizedLoaded) {
  if (child.name === 'local-admission') return `${String(child.name)}:${String(child.params.creatorId)}`;
  if (child.name === 'local-review') return `${String(child.name)}:${child.query.kind}:${child.query.creatorId}:${child.query.jobId ?? child.query.planId}:${child.query.itemKey ?? ''}`;
  return String(child.name);
}
</script>

<style scoped>
.admission-shell { min-width: 0; }
.admission-nav { max-width: 100%; scrollbar-width: thin; -webkit-overflow-scrolling: touch; }
.module-link:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
</style>
