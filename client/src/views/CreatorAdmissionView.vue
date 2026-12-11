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
          :title="radarBadgeTitle"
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
        <span
          v-if="stagingInFlightCount > 0"
          class="inline-flex min-w-[1.15rem] items-center justify-center rounded-full bg-sky-600 px-1.5 py-0.5 text-[0.7rem] font-bold leading-none text-white"
          data-test="staging-in-flight-badge"
          :title="`当前有 ${stagingInFlightCount} 套正在转存或待解包`"
        >{{ stagingInFlightCount > 99 ? '99+' : stagingInFlightCount }}</span>
        <span
          v-if="hasStagingAlert"
          class="inline-block h-2 w-2 rounded-full bg-amber-500 ring-2 ring-amber-500/30"
          data-test="staging-alert-dot"
          :aria-label="stagingAlertTitle"
          :title="stagingAlertTitle"
        />
      </RouterLink>
      <RouterLink
        :to="localLocation"
        :aria-current="module === 'local' ? 'page' : undefined"
        class="module-link inline-flex shrink-0 items-center gap-1.5 border-b-2 px-1 py-3 text-sm font-semibold"
        :class="module === 'local' ? 'border-accent text-accent' : 'border-transparent text-muted'"
        data-test="nav-tab-local"
      >
        <span>本地入库</span>
        <span
          v-if="unpackedReadyCount > 0"
          class="inline-flex min-w-[1.15rem] items-center justify-center rounded-full bg-emerald-600 px-1.5 py-0.5 text-[0.7rem] font-bold leading-none text-white"
          data-test="local-unpacked-ready-badge"
          :title="`当前有 ${unpackedReadyCount} 套刚解包完成待确认本地入库`"
        >{{ unpackedReadyCount > 99 ? '99+' : unpackedReadyCount }}</span>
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
import {
  ADMISSION_PIPELINE_UPDATED_EVENT,
  isInternalLegacyRadarEcho,
  UPSTREAM_RADAR_UPDATED_EVENT,
  updateSharedAdmissionPipelineState
} from '../utils/admission-pipeline-events';
import { admissionModule } from '../utils/creator-admission-navigation';

const route = useRoute();
const module = computed(() => admissionModule(route));
const radarLocation = ref('/creator-admission/radar');
const stagingLocation = ref('/creator-admission/staging');
const localLocation = ref('/creator-admission/local');
const costuanLocation = ref('/creator-admission/costuan?workspace=source');
const radarNetMissing = ref(0);
const radarOwnedTotalMissing = ref(0);
const stagingInFlightCount = ref(0);
const stagingFailedCount = ref(0);
const recycleFailedCount = ref(0);
const unpackedReadyCount = ref(0);
let badgeRequestSeq = 0;

const hasStagingAlert = computed(() => stagingFailedCount.value > 0 || recycleFailedCount.value > 0);
const radarBadgeTitle = computed(() => {
  const totalMissing = Math.max(radarNetMissing.value, radarOwnedTotalMissing.value);
  const inFlightDelta = Math.max(0, totalMissing - radarNetMissing.value);
  if (inFlightDelta > 0) {
    return `当前已收录追更博主有 ${radarNetMissing.value} 套待安排新图（另有 ${inFlightDelta} 套已在转存/解包中，总未入库 ${totalMissing} 套；不含未开坑名单与已忽略项）`;
  }
  return `当前已收录追更博主有 ${radarNetMissing.value} 套净缺失待补（不含未开坑名单与已忽略项）`;
});
const stagingAlertTitle = computed(() => {
  const parts: string[] = [];
  if (stagingFailedCount.value > 0) parts.push(`转存失败 ${stagingFailedCount.value} 项`);
  if (recycleFailedCount.value > 0) parts.push(`原包回收失败 ${recycleFailedCount.value} 项`);
  return parts.join(' · ') || '转存与解包异常提醒';
});

async function refreshPipelineBadges() {
  const seq = ++badgeRequestSeq;
  try {
    const summary = await fetchUpstreamRadarSummary();
    if (seq !== badgeRequestSeq) return;
    const totalOwned = summary.actionableBadgeCount ?? summary.ownedNetMissing ?? summary.totalNetMissing;
    const unscheduled = summary.pipeline?.unscheduledOwnedNetMissing ?? totalOwned;
    const inFlight = summary.pipeline?.stagingInFlightCount ?? 0;
    const failedStaging = summary.pipeline?.stagingFailedCount ?? 0;
    const failedRecycle = summary.pipeline?.recycleFailedCount ?? 0;
    const unpackedReady = summary.pipeline?.unpackedReadyCount ?? 0;

    radarNetMissing.value = unscheduled;
    radarOwnedTotalMissing.value = totalOwned;
    stagingInFlightCount.value = inFlight;
    stagingFailedCount.value = failedStaging;
    recycleFailedCount.value = failedRecycle;
    unpackedReadyCount.value = unpackedReady;

    updateSharedAdmissionPipelineState({
      unscheduledOwnedNetMissing: unscheduled,
      stagingInFlightCount: inFlight,
      stagingFailedCount: failedStaging,
      recycleFailedCount: failedRecycle,
      unpackedReadyCount: unpackedReady
    });
  } catch {
    // Non-blocking badge fetch; never interrupts local or Costuan admission flows.
  }
}

const handlePipelineUpdated = () => {
  void refreshPipelineBadges();
};

const handleLegacyRadarUpdated = () => {
  if (isInternalLegacyRadarEcho()) return;
  void refreshPipelineBadges();
};

onMounted(() => {
  void refreshPipelineBadges();
  window.addEventListener(ADMISSION_PIPELINE_UPDATED_EVENT, handlePipelineUpdated);
  window.addEventListener(UPSTREAM_RADAR_UPDATED_EVENT, handleLegacyRadarUpdated);
});

onUnmounted(() => {
  badgeRequestSeq += 1;
  window.removeEventListener(ADMISSION_PIPELINE_UPDATED_EVENT, handlePipelineUpdated);
  window.removeEventListener(UPSTREAM_RADAR_UPDATED_EVENT, handleLegacyRadarUpdated);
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
