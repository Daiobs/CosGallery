<template>
  <UpstreamModalShell
    :open="open"
    :title="modalTitle"
    subtitle="镜像域名仅接受纯 HTTPS 主机名（每行一个，按优先级顺序自动容灾切换）；账本按内容编号持久化，换域零断链。「后台定时增量检查」仅控制后台自动巡检，关闭后仍可手动配置、检查与追更。"
    :error="error"
    :notice="notice"
    :locked="busy"
    max-width-class="max-w-3xl"
    panel-test-id="source-config-panel"
    close-test-id="close-source-config-btn"
    @close="$emit('close')"
  >
    <div class="space-y-4">
      <!-- Multi-source registry selector & status strip -->
      <div v-if="sourceList.length > 0" class="space-y-2" data-test="config-source-list">
        <div class="flex flex-wrap gap-2">
          <button
            v-for="src in sourceList"
            :key="src.source"
            type="button"
            class="flex flex-col items-start gap-1 rounded-lg border px-3 py-2 text-left text-xs transition-colors disabled:opacity-60"
            :class="
              editingSourceKey === src.source
                ? 'border-accent bg-accent/10'
                : 'border-border bg-bg/50 hover:bg-surface-hover'
            "
            :disabled="busy"
            :data-test="`config-source-tab-${src.source}`"
            @click="selectSource(src.source)"
          >
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="font-semibold text-foreground">{{ src.displayName || src.source }}</span>
              <span class="rounded bg-surface-hover px-1.5 py-0.5 font-mono text-[0.66rem] text-muted">
                {{ src.source }}
              </span>
              <span
                class="rounded px-1.5 py-0.5 text-[0.66rem] font-medium"
                :class="
                  src.mirrorDomains.length > 0
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : 'bg-surface-hover text-muted'
                "
              >
                {{ src.mirrorDomains.length > 0 ? '已配置' : '待配置' }}
              </span>
              <span
                class="rounded px-1.5 py-0.5 text-[0.66rem]"
                :class="
                  src.enabled
                    ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                    : 'bg-surface-hover text-muted'
                "
              >
                {{ src.enabled ? '自动巡检开' : '手动模式' }}
              </span>
              <span
                v-if="src.supportsAutomatedStaging === false"
                class="rounded bg-amber-500/15 px-1.5 py-0.5 text-[0.66rem] font-medium text-amber-800 dark:text-amber-200"
                :data-test="`config-source-staging-unsupported-${src.source}`"
              >
                仅追更 + 手动解包
              </span>
            </div>
            <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.68rem] text-muted">
              <span>{{ src.activeDomain ? `域名：${src.activeDomain}` : '未配置域名' }}</span>
              <span>· 订阅 {{ src.subscriptionCount }} 条</span>
              <span
                v-if="src.circuitOpenCount > 0 || src.lastSyncStatus === 'circuit_open'"
                :class="{ 'font-semibold text-amber-700 dark:text-amber-300': src.circuitOpenCount > 0 }"
              >
                · 当前熔断 {{ src.circuitOpenCount }} 条
              </span>
            </div>
            <div v-if="src.lastSyncedAt || src.lastSyncStatus" class="text-[0.68rem] text-muted">
              上次站点巡检<span v-if="src.lastSyncedAt"> {{ formatTime(src.lastSyncedAt) }}</span>
              <span
                v-if="src.lastSyncStatus === 'partial' || src.lastSyncStatus === 'circuit_open' || src.lastSyncStatus === 'error'"
                :class="{ 'font-semibold text-amber-700 dark:text-amber-300': src.lastSyncStatus !== 'circuit_open' }"
              >
                · {{ syncStatusLabel(src.lastSyncStatus) }}
              </span>
            </div>
          </button>
        </div>

        <!-- Per-source sync status / manual refresh bar -->
        <div
          v-if="currentEditingSource"
          class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-bg/50 px-3 py-2 text-xs"
          data-test="config-active-source-status"
        >
          <div class="min-w-0 flex-1 space-y-0.5">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-medium">{{ currentEditingSource.displayName }}（{{ currentEditingSource.source }}）</span>
              <span class="text-muted">订阅 {{ currentEditingSource.subscriptionCount }} 条</span>
              <span :class="currentEditingSource.circuitOpenCount > 0 ? 'font-semibold text-amber-700 dark:text-amber-300' : 'text-muted'">
                当前熔断 {{ currentEditingSource.circuitOpenCount }} 条
              </span>
            </div>
            <div v-if="currentEditingSource.lastSyncError" class="text-[0.7rem] text-amber-800 dark:text-amber-200">
              上次站点巡检告警 {{ currentEditingSource.lastSyncError }}
            </div>
            <div
              v-if="currentEditingSource.supportsAutomatedStaging === false"
              class="text-[0.7rem] text-muted"
            >
              该站点当前开放追更雷达与手工解包入库，暂未开放浏览器插件自动转存。
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              class="btn-ghost px-2 py-1 text-xs"
              :disabled="busy || sourceMismatch || currentEditingSource.mirrorDomains.length === 0 || currentEditingSource.subscriptionCount === 0"
              data-test="config-sync-source-btn"
              @click="$emit('sync-source', { source: currentEditingSource.source, force: false })"
            >
              仅检查此站更新
            </button>
            <button
              type="button"
              class="btn-ghost px-2 py-1 text-xs"
              :disabled="busy || sourceMismatch || currentEditingSource.mirrorDomains.length === 0 || currentEditingSource.subscriptionCount === 0"
              data-test="config-full-sync-source-btn"
              @click="$emit('sync-source', { source: currentEditingSource.source, force: true })"
            >
              全量核查此站
            </button>
          </div>
        </div>
      </div>

      <!-- Editable fields for currently selected source -->
      <div class="grid gap-4 sm:grid-cols-2">
        <label class="block text-xs">
          <span class="font-medium">镜像域名池（每行一个，如 upstream-wp.example）</span>
          <textarea
            v-model="form.mirrorDomainsText"
            rows="3"
            placeholder="upstream-wp.example&#10;backup-wp.example"
            class="mt-1.5 w-full rounded-lg border border-border bg-bg px-3 py-2 text-sm"
            data-test="config-mirrors-input"
          />
        </label>
        <div class="space-y-3">
          <label class="block text-xs">
            <span class="font-medium">订阅分类 Slug（逗号分隔，默认聚焦单博主合集）</span>
            <input
              v-model="form.categorySlugsText"
              type="text"
              class="mt-1.5 w-full rounded-lg border border-border bg-bg px-3 py-2 text-sm"
              data-test="config-categories-input"
            />
          </label>
          <div class="grid grid-cols-2 gap-3">
            <label class="block text-xs">
              <span class="font-medium">定时巡检间隔（分钟，≥15）</span>
              <input
                v-model.number="form.syncIntervalMinutes"
                type="number"
                min="15"
                max="10080"
                class="mt-1.5 w-full rounded-lg border border-border bg-bg px-3 py-2 text-sm"
              />
            </label>
            <label class="mt-5 flex items-center gap-2 text-xs font-medium">
              <input v-model="form.enabled" type="checkbox" data-test="config-enabled-checkbox" />
              启用后台定时增量检查
            </label>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <button type="button" class="btn-ghost text-xs" :disabled="busy" @click="$emit('close')">取消</button>
      <button type="button" class="btn-primary text-xs" :disabled="busy || !editingSourceKey" data-test="save-config-btn" @click="submit">
        保存设置
      </button>
    </template>
  </UpstreamModalShell>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import type { UpstreamSourceSummary } from '../../api/upstream-radar';
import { formatTime } from '../../utils/upstream-radar-formatters';
import UpstreamModalShell from './UpstreamModalShell.vue';

const props = withDefaults(
  defineProps<{
    open: boolean;
    sources?: UpstreamSourceSummary[];
    initialSource?: string;
    selectedSource?: string;
    activeSource?: UpstreamSourceSummary | null;
    busy: boolean;
    sourceMismatch?: boolean;
    error?: string;
    notice?: string;
  }>(),
  {
    sources: () => [],
    initialSource: '',
    selectedSource: '',
    activeSource: null,
    sourceMismatch: false
  }
);

const emit = defineEmits<{
  (e: 'close'): void;
  (
    e: 'save',
    payload: {
      source: string;
      enabled: boolean;
      mirrorDomains: string[];
      categorySlugs: string[];
      syncIntervalMinutes: number;
    }
  ): void;
  (e: 'sync-source', payload: { source: string; force: boolean }): void;
}>();

const sourceList = computed<UpstreamSourceSummary[]>(() => {
  if (props.sources.length > 0) return props.sources;
  return props.activeSource ? [props.activeSource] : [];
});

const editingSourceKey = ref('');

const currentEditingSource = computed<UpstreamSourceSummary | null>(() => {
  if (!sourceList.value.length) return props.activeSource ?? null;
  return sourceList.value.find((s) => s.source === editingSourceKey.value) ?? sourceList.value[0] ?? null;
});

const modalTitle = computed(() => {
  const key = currentEditingSource.value?.source || editingSourceKey.value || props.selectedSource;
  if (sourceList.value.length > 1) {
    return key ? `上游网站与巡检设置（当前编辑：${key}）` : '上游网站与巡检设置';
  }
  return key ? `上游网站与巡检设置（${key}）` : '上游网站与巡检设置';
});

const form = reactive({
  enabled: false,
  mirrorDomainsText: '',
  categorySlugsText: '',
  syncIntervalMinutes: 720
});

function hydrateForm(source: UpstreamSourceSummary | null) {
  if (!source) return;
  form.enabled = source.enabled;
  form.mirrorDomainsText = source.mirrorDomains.join('\n');
  form.categorySlugsText = source.categorySlugs.join(', ');
  form.syncIntervalMinutes = source.syncIntervalMinutes;
}

function selectSource(sourceKey: string) {
  editingSourceKey.value = sourceKey;
  const target = sourceList.value.find((s) => s.source === sourceKey) ?? null;
  hydrateForm(target);
}

watch(
  () => [props.open, props.initialSource, props.selectedSource, sourceList.value] as const,
  ([isOpen, initSrc, legacySrc, list], prev) => {
    const wasOpen = prev?.[0] ?? false;
    const prevKey = editingSourceKey.value;
    const preferred = initSrc || legacySrc || prevKey || list[0]?.source || '';
    const keyMissingFromList = list.length > 0 && !list.some((s) => s.source === prevKey);
    const shouldRebindSource = !prevKey || (isOpen && !wasOpen) || keyMissingFromList;
    if (shouldRebindSource) {
      editingSourceKey.value = list.some((s) => s.source === preferred) ? preferred : (list[0]?.source ?? preferred);
    }
    // Only hydrate form on modal open, source switch/rebind, or initial bootstrap before opening.
    // Never overwrite unsaved user edits when `props.sources` refreshes mid-edit (e.g. after single-source sync).
    if ((isOpen && !wasOpen) || shouldRebindSource || (!isOpen && !form.mirrorDomainsText)) {
      hydrateForm(currentEditingSource.value);
    }
  },
  { immediate: true }
);

function syncStatusLabel(status: string | null): string {
  if (status === 'partial') return '部分同步';
  if (status === 'circuit_open') return '曾触发解析熔断';
  if (status === 'error') return '同步失败';
  return status ?? '';
}

function submit() {
  const targetSource = currentEditingSource.value?.source || editingSourceKey.value || props.selectedSource;
  if (!targetSource) return;
  const mirrorDomains = form.mirrorDomainsText
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const categorySlugs = form.categorySlugsText
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  emit('save', {
    source: targetSource,
    enabled: form.enabled,
    mirrorDomains,
    categorySlugs,
    syncIntervalMinutes: form.syncIntervalMinutes
  });
}
</script>
