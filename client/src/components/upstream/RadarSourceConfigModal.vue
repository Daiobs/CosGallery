<template>
  <UpstreamModalShell
    :open="open"
    :title="`上游网站与巡检设置（${selectedSource}）`"
    subtitle="镜像域名仅接受纯 HTTPS 主机名（每行一个，按优先级顺序自动容灾切换）；账本按内容编号持久化，换域零断链。"
    :error="error"
    :notice="notice"
    :locked="busy"
    max-width-class="max-w-3xl"
    panel-test-id="source-config-panel"
    close-test-id="close-source-config-btn"
    @close="$emit('close')"
  >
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

    <template #footer>
      <button type="button" class="btn-ghost text-xs" :disabled="busy" @click="$emit('close')">取消</button>
      <button type="button" class="btn-primary text-xs" :disabled="busy" data-test="save-config-btn" @click="submit">
        保存设置
      </button>
    </template>
  </UpstreamModalShell>
</template>

<script setup lang="ts">
import { reactive, watch } from 'vue';
import type { UpstreamSourceSummary } from '../../api/upstream-radar';
import UpstreamModalShell from './UpstreamModalShell.vue';

const props = defineProps<{
  open: boolean;
  selectedSource: string;
  activeSource: UpstreamSourceSummary | null;
  busy: boolean;
  error?: string;
  notice?: string;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (
    e: 'save',
    payload: {
      enabled: boolean;
      mirrorDomains: string[];
      categorySlugs: string[];
      syncIntervalMinutes: number;
    }
  ): void;
}>();

const form = reactive({
  enabled: false,
  mirrorDomainsText: '',
  categorySlugsText: 'cosplay-gallery, foreign-photos',
  syncIntervalMinutes: 720
});

watch(
  () => [props.open, props.activeSource] as const,
  ([isOpen, source]) => {
    if (!source) return;
    if (isOpen || !form.mirrorDomainsText) {
      form.enabled = source.enabled;
      form.mirrorDomainsText = source.mirrorDomains.join('\n');
      form.categorySlugsText = source.categorySlugs.join(', ');
      form.syncIntervalMinutes = source.syncIntervalMinutes;
    }
  },
  { immediate: true }
);

function submit() {
  const mirrorDomains = form.mirrorDomainsText
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const categorySlugs = form.categorySlugsText
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  emit('save', {
    enabled: form.enabled,
    mirrorDomains,
    categorySlugs,
    syncIntervalMinutes: form.syncIntervalMinutes
  });
}
</script>
