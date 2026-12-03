<template>
  <ScanProgressContent v-if="scan?.isScanning" :scan="scan" announce />
  <ScanControls :allow-cancel="allowCancel" />

  <div v-if="appStore.scanStatusUnavailable" class="flex flex-wrap items-center justify-between gap-2" role="status">
    <span class="text-[0.88rem] font-semibold">{{ t('scanActivity.unavailable') }}</span>
    <button class="btn-ghost" type="button" @click="appStore.refreshScanProgress()">{{ t('common.retry') }}</button>
  </div>

  <section v-if="result && showResult && (!showIssues || result.id !== issue?.id)" class="grid min-w-0 gap-2">
    <p class="m-0 text-[0.9rem] font-semibold" role="status">{{ getScanResultLabel(result) }}</p>
    <p v-if="authStore.canAccessSettings && result.finished_at" class="m-0 text-[0.8rem] text-muted">
      {{ d(new Date(result.finished_at), { dateStyle: 'medium', timeStyle: 'short' }) }}
    </p>
    <RouterLink
      v-if="authStore.canAccessSettings"
      class="scan-activity-link"
      :to="{ name: 'settings', hash: '#status' }"
      @click="$emit('navigate')"
    >
      {{ t('scanActivity.openStatus') }}
    </RouterLink>
  </section>

  <section v-if="showIssues && issue" class="grid min-w-0 gap-2">
    <p v-if="scan?.isScanning || (result && result.id !== issue.id)" class="m-0 text-[0.8rem] font-semibold text-muted">
      {{ t('scanActivity.earlierIssue') }}
    </p>
    <p class="m-0 text-[0.9rem] font-semibold" role="status">{{ getScanResultLabel(issue) }}</p>
    <p v-if="issues.length > 1" class="m-0 text-[0.8rem] text-muted">
      {{ t('scanActivity.similarResults', { count: issues.length }) }}
    </p>
    <time class="text-[0.8rem] text-muted" :datetime="issue.started_at">
      {{ d(new Date(issue.started_at), { dateStyle: 'medium', timeStyle: 'short' }) }}
    </time>
    <p
      v-if="appStore.scanAcknowledgementError"
      class="m-0 text-[0.8rem] font-medium text-[#b42318]"
      role="alert"
    >
      {{ t('settings.notices.scanError.acknowledgeError') }}
    </p>
    <div class="flex flex-wrap items-center gap-2">
      <RouterLink class="scan-activity-link" :to="issueLink" @click="$emit('navigate')">
        {{ t('scanActivity.openIssue') }}
      </RouterLink>
      <button
        class="btn-ghost"
        type="button"
        :disabled="appStore.scanAcknowledgementPending"
        :aria-busy="appStore.scanAcknowledgementPending"
        @click="appStore.acknowledgeScanResults(issues)"
      >
        {{ issues.length > 1 ? t('scanActivity.acknowledgeResults', { count: issues.length }) : t('scanActivity.acknowledge') }}
      </button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink } from 'vue-router';
import type { ScanRunSummary } from '../types/api';
import { useAppStore } from '../stores/app';
import { useAuthStore } from '../stores/auth';
import { getScanResultLabel } from '../utils/scan-progress';
import ScanControls from './ScanControls.vue';
import ScanProgressContent from './ScanProgressContent.vue';

function scanIssueGroupKey(result: ScanRunSummary): string {
  return JSON.stringify([result.status, result.error_text, result.warning_text]);
}

const props = withDefaults(
  defineProps<{
    showResult?: boolean;
    showIssues?: boolean;
    allowCancel?: boolean;
    heldResult?: ScanRunSummary | null;
  }>(),
  { showResult: true, showIssues: true, allowCancel: true }
);
defineEmits<{ navigate: [] }>();

const { t, d } = useI18n();
const appStore = useAppStore();
const authStore = useAuthStore();
const scan = computed(() => appStore.stats?.scan ?? null);
const issues = computed<ScanRunSummary[]>(() => {
  if (!authStore.canAccessSettings) {
    return [];
  }
  const all = appStore.unacknowledgedScanIssues;
  if (all.length === 0) {
    return [];
  }
  const firstKey = scanIssueGroupKey(all[0]!);
  return all.filter((entry) => scanIssueGroupKey(entry) === firstKey);
});
const issue = computed(() => issues.value[0] ?? null);
const result = computed(
  () =>
    props.heldResult
    ?? (!scan.value?.isScanning
      ? (authStore.canAccessSettings ? appStore.scanCompletion?.result : null) ?? scan.value?.lastCompletedScan
      : null)
);
const issueLink = computed(() => ({
  name: 'settings',
  hash: '#status',
  ...(issue.value && issue.value.id !== scan.value?.lastCompletedScan?.id ? { query: { scan: String(issue.value.id) } } : {})
}));
</script>

<style scoped>
.scan-activity-link {
  color: var(--accent-strong);
  font-size: 0.85rem;
  font-weight: 600;
}
</style>
