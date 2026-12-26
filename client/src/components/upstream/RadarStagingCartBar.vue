<template>
  <div
    v-if="cartItems.length > 0 && !anyModalOpen"
    class="radar-cart-bar rounded-xl border border-accent/40 bg-surface/95 px-4 py-3 text-xs shadow-xl backdrop-blur-md"
    role="region"
    aria-label="追更购物车"
    data-test="radar-cart-bar"
  >
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="cart-summary min-w-0 space-y-1">
        <div class="flex flex-wrap items-center gap-2">
          <span class="font-semibold text-foreground" data-test="cart-summary-text">
            已选 {{ selectedCreatorCount }} 位博主 · {{ cartItems.length }} 条来源记录
          </span>
          <span
            v-if="sourceBreakdown.length >= 2"
            class="flex flex-wrap items-center gap-1 text-[0.7rem] text-muted"
            data-test="cart-source-breakdown"
          >
            <span
              v-for="item in sourceBreakdown"
              :key="item.source"
              class="rounded border border-border bg-bg/70 px-1.5 py-0.5 font-mono"
            >
              {{ item.source }} {{ item.count }} 条
            </span>
          </span>
          <select
            :value="targetStagingBatchId"
            class="max-w-full rounded border border-border bg-bg px-2 py-1 text-xs"
            aria-label="选择目标转存批次"
            data-test="cart-target-batch-select"
            :disabled="busy"
            @change="$emit('update:targetStagingBatchId', ($event.target as HTMLSelectElement).value)"
          >
            <option value="">今日新批次（最多 50 位博主）</option>
            <option v-for="b in openStagingBatches" :key="b.id" :value="b.id">
              追加到 {{ b.id }}（{{ b.creatorCount }}/{{ b.maxCreators }} 博主）
            </option>
          </select>
        </div>
        <p v-if="needsReview" class="m-0 text-amber-700 dark:text-amber-300" role="status" data-test="cart-review-warning">
          部分勾选项未能核对，请重新读取相关站点或打开对应博主核对后再加入批次。
        </p>
        <p v-if="sourceBreakdown.length >= 2" class="m-0 text-muted" data-test="cart-peer-policy">
          同批跨站重合时，默认按提交顺序防重。实际加入数以回执为准。
        </p>
        <p
          v-if="projection.exceedsLimit"
          class="m-0 font-semibold text-red-600 dark:text-red-400"
          role="alert"
          data-test="cart-creator-limit-warning"
        >
          本批共 {{ projection.projectedCreatorCount }} 位博主，超过上限 {{ projection.limit }} 位。{{ selectedTargetBatch ? '请减少勾选或改选新建批次。' : '请减少勾选，分批提交。' }}
        </p>
        <p
          v-if="exceedsEntryLimit"
          class="m-0 font-semibold text-red-600 dark:text-red-400"
          role="alert"
          data-test="cart-entry-limit-warning"
        >
          超出单次提交条目上限：当前已选 {{ cartItems.length }} 条（上限 {{ MAX_CART_ENTRIES }} 条），请减少勾选或分批提交。
        </p>
        <p
          v-if="unsupportedSourcesInCart.length > 0"
          class="m-0 font-semibold text-amber-800 dark:text-amber-200"
          role="alert"
          data-test="cart-unsupported-source-warning"
        >
          购物车包含暂未开放自动转存的来源（{{ unsupportedSourcesInCart.join(' / ') }}），请先移除后再提交自动转存批次。
        </p>
        <p
          v-if="unnumberedItemsInCart.length > 0"
          class="m-0 font-semibold text-amber-800 dark:text-amber-200"
          role="alert"
          data-test="cart-unnumbered-warning"
        >
          购物车包含 {{ unnumberedItemsInCart.length }} 条无编号条目（暂不支持自动转存匹配），请先移除或清空后再提交。
        </p>
        <div
          v-if="activeAmbiguousTargets.length > 0"
          class="flex flex-wrap items-center gap-2 rounded border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[0.72rem] text-amber-900 dark:text-amber-200"
          role="status"
          data-test="cart-ambiguous-collision-notice"
        >
          <span>
            上次提交已保留 {{ activeAmbiguousTargets.length }} 条同号/同名冲突项（同博主同批仅允许 1 条同名归档）：
            {{ ambiguousSampleText }}。请改选新建批次或分批提交。
          </span>
          <button
            v-if="targetStagingBatchId"
            type="button"
            class="btn-ghost px-1.5 py-0.5 text-[0.7rem] font-semibold underline"
            :disabled="busy"
            data-test="cart-switch-new-batch-btn"
            @click="$emit('switch-to-new-batch')"
          >
            切回自动新建批次
          </button>
        </div>
      </div>

      <div class="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          class="btn-ghost px-2.5 py-1 text-xs"
          :disabled="busy"
          data-test="cart-clear-btn"
          @click="$emit('clear')"
        >
          清空
        </button>
        <button
          type="button"
          class="btn-primary px-3 py-1.5 text-xs font-semibold"
          :disabled="busy || needsReview || cartItems.length === 0 || projection.exceedsLimit || exceedsEntryLimit || unsupportedSourcesInCart.length > 0 || unnumberedItemsInCart.length > 0"
          data-test="cart-submit-btn"
          @click="$emit('submit')"
        >
          加入转存批次（{{ cartItems.length }} 条）→
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import type { SkippedAmbiguousStagingTarget, UpstreamStagingBatchView } from '../../api/upstream-radar';
import {
  computeProjectedBatchCreatorCount,
  MAX_CART_ENTRIES,
  type RadarCartItem
} from '../../utils/upstream-radar-formatters';

const props = withDefaults(
  defineProps<{
    cartItems: readonly RadarCartItem[];
    openStagingBatches: readonly UpstreamStagingBatchView[];
    targetStagingBatchId: string;
    busy: boolean;
    anyModalOpen: boolean;
    ambiguousSkipTargets?: readonly SkippedAmbiguousStagingTarget[];
    unsupportedStagingSources?: ReadonlySet<string>;
  }>(),
  {
    ambiguousSkipTargets: () => [],
    unsupportedStagingSources: () => new Set<string>()
  }
);

defineEmits<{
  (e: 'update:targetStagingBatchId', batchId: string): void;
  (e: 'clear'): void;
  (e: 'submit'): void;
  (e: 'switch-to-new-batch'): void;
}>();

const needsReview = computed(() => props.cartItems.some(item => item.needsReview));
const selectedCreatorCount = computed(() => {
  const ids = new Set<number>();
  for (const item of props.cartItems) {
    ids.add(item.creatorId);
  }
  return ids.size;
});

const sourceBreakdown = computed(() => {
  const counts = new Map<string, number>();
  for (const item of props.cartItems) {
    counts.set(item.source, (counts.get(item.source) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([source, count]) => ({ source, count }));
});

const unsupportedSourcesInCart = computed(() => {
  if (!props.unsupportedStagingSources || props.unsupportedStagingSources.size === 0) return [];
  return [...new Set(props.cartItems.map((i) => i.source).filter((src) => props.unsupportedStagingSources.has(src)))];
});
const unnumberedItemsInCart = computed(() => props.cartItems.filter((item) => item.sourceOrder === null));

const selectedTargetBatch = computed(
  () => props.openStagingBatches.find((b) => b.id === props.targetStagingBatchId) ?? null
);

const projection = computed(() =>
  computeProjectedBatchCreatorCount(selectedTargetBatch.value, props.cartItems, 50)
);
const exceedsEntryLimit = computed(() => props.cartItems.length > MAX_CART_ENTRIES);
const activeAmbiguousTargets = computed(() => {
  if (!props.ambiguousSkipTargets.length) return [];
  const selectedIds = new Set(props.cartItems.map((item) => item.entryId));
  return props.ambiguousSkipTargets.filter((target) => selectedIds.has(target.entryId));
});
const ambiguousSampleText = computed(() =>
  [...new Set(activeAmbiguousTargets.value.map((t) => `${t.creatorName} ${t.expectedRemoteFilename}`))]
    .slice(0, 3)
    .join('、')
);
</script>

<style scoped>
.radar-cart-bar {
  position: sticky;
  bottom: 0.75rem;
  z-index: 40;
}

.cart-summary {
  flex: 1 1 19rem;
}

@media (max-width: 767.98px) {
  .radar-cart-bar {
    bottom: calc(var(--mobile-bottom-nav-height, 0px) + 0.5rem);
  }
}
</style>
