<template>
  <UpstreamModalShell
    :open="open"
    title="网盘分享链接缓存"
    subtitle="不存提取码，仅缓存已核验的分享地址与目录层级；换链时可手动重置，下次转存自动刷新。"
    :error="error"
    :notice="notice"
    :locked="working"
    panel-test-id="staging-panel-deliveries"
    close-test-id="close-delivery-cache-btn"
    @close="$emit('close')"
  >
    <div v-if="deliveries.length === 0" class="rounded-lg border border-border bg-bg/40 p-4 text-center text-xs text-muted">
      尚无已缓存的网盘分享链接。多源转存扩展首次成功解析合集后会自动记录。
    </div>
    <div v-else class="max-h-96 overflow-auto rounded-lg border border-border">
      <table class="w-full border-collapse text-left text-xs">
        <thead class="sticky top-0 bg-surface text-muted">
          <tr class="border-b border-border">
            <th class="px-2.5 py-2">来源 / 博主</th>
            <th class="px-2.5 py-2">根文件夹 / 层级</th>
            <th class="px-2.5 py-2">状态</th>
            <th class="px-2.5 py-2 text-right">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="d in deliveries" :key="d.id" class="border-b border-border/60 last:border-b-0">
            <td class="px-2.5 py-2">
              <span class="rounded bg-surface-hover px-1 py-0.5 font-mono text-[0.68rem]">{{ d.source }}</span>
              <span class="ml-1.5 font-medium">{{ d.creatorName || `#${d.creatorId}` }}</span>
            </td>
            <td class="px-2.5 py-2 text-muted">
              {{ d.rootFolderName || '(根目录平铺)' }} · 层级 {{ d.folderDepth }}
              <span v-if="d.lastFileCount != null"> · {{ d.lastFileCount }} 项</span>
            </td>
            <td class="px-2.5 py-2">
              <span :class="d.status === 'active' ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'">
                {{ d.status === 'active' ? '有效' : '已失效' }}
              </span>
            </td>
            <td class="px-2.5 py-2 text-right">
              <button
                v-if="d.status === 'active'"
                type="button"
                class="btn-ghost px-2 py-0.5 text-xs"
                :disabled="working"
                :data-test="`invalidate-delivery-${d.subscriptionId}`"
                @click="$emit('invalidate', d.subscriptionId)"
              >
                标记失效
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </UpstreamModalShell>
</template>

<script setup lang="ts">
import type { UpstreamDeliveryCacheView } from '../../api/upstream-radar';
import UpstreamModalShell from './UpstreamModalShell.vue';

defineProps<{
  open: boolean;
  deliveries: UpstreamDeliveryCacheView[];
  working: boolean;
  error?: string;
  notice?: string;
}>();

defineEmits<{
  (e: 'close'): void;
  (e: 'invalidate', subscriptionId: number): void;
}>();
</script>
