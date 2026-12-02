<template>
  <div
    v-if="hasContent"
    class="rounded-[0.95rem] border px-4 py-3.5 text-[0.9rem] leading-relaxed"
    :class="containerClass"
    role="alert"
    :data-test="testId"
  >
    <div class="flex items-start justify-between gap-3">
      <div class="grid gap-1 min-w-0 flex-1">
        <p v-if="title" class="m-0 text-[0.82rem] font-bold tracking-[0.04em] uppercase" :class="titleClass">
          {{ title }}
        </p>
        <p class="m-0 break-words whitespace-pre-wrap" :class="bodyClass" data-test="technical-error-summary">
          {{ resolvedSummary }}
        </p>
        <ul
          v-if="recoverySteps && recoverySteps.length > 0"
          class="m-0 mt-1.5 pl-5 grid gap-1 text-[0.84rem]"
          :class="bodyClass"
          data-test="technical-error-steps"
        >
          <li v-for="(step, idx) in recoverySteps" :key="idx">{{ step }}</li>
        </ul>
      </div>
      <div v-if="$slots.actions" class="shrink-0 flex items-center gap-2">
        <slot name="actions" />
      </div>
    </div>

    <details
      v-if="hasTechnicalDetails"
      class="mt-2.5 text-[0.8rem] leading-[1.55]"
      :class="detailClass"
      data-test="technical-error-details"
    >
      <summary class="cursor-pointer select-none font-semibold">
        {{ t('settings.technicalError.detailsLabel') }}
      </summary>
      <div class="mt-2 grid gap-1 font-mono text-[0.78rem] break-all whitespace-pre-wrap">
        <p v-if="resolvedCode" class="m-0">
          {{ t('settings.technicalError.codeLabel') }}: {{ resolvedCode }}
        </p>
        <p v-if="resolvedStatus !== null" class="m-0">
          {{ t('settings.technicalError.statusLabel') }}: HTTP {{ resolvedStatus }}
        </p>
        <p v-if="resolvedRequestId" class="m-0">
          {{ t('settings.technicalError.requestIdLabel') }}: {{ resolvedRequestId }}
        </p>
        <p v-if="resolvedDetail" class="m-0">
          {{ resolvedDetail }}
        </p>
      </div>
    </details>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';

import type { StructuredErrorInfo } from '../utils/system-health-display';

const props = withDefaults(
  defineProps<{
    error?: StructuredErrorInfo | null;
    summary?: string | null;
    title?: string | null;
    tone?: 'danger' | 'warning';
    recoverySteps?: string[];
    testId?: string;
  }>(),
  {
    error: null,
    summary: null,
    title: null,
    tone: 'danger',
    recoverySteps: () => [],
    testId: 'technical-error-notice'
  }
);

const { t } = useI18n();

const resolvedSummary = computed(() => props.summary?.trim() || props.error?.summary?.trim() || '');
const resolvedCode = computed(() => props.error?.code ?? null);
const resolvedStatus = computed(() => props.error?.status ?? null);
const resolvedRequestId = computed(() => props.error?.requestId ?? null);
const resolvedDetail = computed(() => {
  const detail = props.error?.detail?.trim() ?? null;
  if (!detail) return null;
  return detail;
});

const hasContent = computed(() => resolvedSummary.value.length > 0);
const hasTechnicalDetails = computed(
  () =>
    Boolean(resolvedCode.value) ||
    resolvedStatus.value !== null ||
    Boolean(resolvedRequestId.value) ||
    Boolean(resolvedDetail.value && resolvedDetail.value !== resolvedSummary.value)
);

const containerClass = computed(() =>
  props.tone === 'warning'
    ? 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)]'
    : 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)]'
);
const titleClass = computed(() =>
  props.tone === 'warning' ? 'text-[var(--status-warning-strong)]' : 'text-[var(--status-danger-strong)]'
);
const bodyClass = computed(() =>
  props.tone === 'warning' ? 'text-[var(--status-warning-text)]' : 'text-[var(--status-danger-text)]'
);
const detailClass = computed(() =>
  props.tone === 'warning' ? 'text-[var(--status-warning-strong)]' : 'text-[var(--status-danger-strong)]'
);
</script>
