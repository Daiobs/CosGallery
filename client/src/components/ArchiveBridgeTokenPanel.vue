<template>
  <section
    v-if="auth.capabilities.canAccessSettings"
    id="archive-bridge-token"
    class="card grid gap-4 p-6 sm:p-8"
    aria-labelledby="archive-bridge-token-title"
    data-test="archive-bridge-token-panel"
  >
    <header class="flex flex-wrap items-start justify-between gap-3">
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-2">
          <h2 id="archive-bridge-token-title" class="m-0 text-[1.18rem]">转存助手桥接密钥（Archive Bridge）</h2>
          <span
            class="inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold"
            :class="statusBadgeClass"
            data-test="archive-bridge-status-badge"
          >
            {{ statusLabel }}
          </span>
        </div>
        <p class="mt-1 mb-0 text-sm text-muted">
          用于连接「多源转存助手（及兼容旧 Costuan 助手）」访问本机任务桥接接口；与上方「Companion 只读连接」完全独立，请勿混用。
        </p>
      </div>
      <button
        type="button"
        class="btn-secondary"
        :disabled="busy"
        data-test="archive-bridge-refresh-btn"
        @click="load"
      >
        {{ loading ? '读取中…' : '刷新状态' }}
      </button>
    </header>

    <div class="grid gap-2 rounded-xl border border-border bg-surface-alt/70 p-4 text-xs leading-5 text-muted">
      <div>
        <strong class="text-text">只读浏览助手（Companion）</strong>：仅用于浏览网站时识别本地已收录状态，请在上方「Companion 只读连接」按 32 位扩展 ID 创建只读授权，不能领取转存任务。
      </div>
      <div>
        <strong class="text-text">多源转存助手（及兼容旧 Costuan 助手）</strong>：使用本卡片生成的桥接密钥（Archive Bridge Token）领取待转存批次并回写网盘暂存进度，两个转存插件共用同一套桥接密钥。
      </div>
    </div>

    <p v-if="error" role="alert" class="m-0 text-sm text-red-600 dark:text-red-400" data-test="archive-bridge-error">
      {{ error }}
    </p>
    <p v-if="notice" role="status" class="m-0 text-sm text-emerald-700 dark:text-emerald-300" data-test="archive-bridge-notice">
      {{ notice }}
    </p>

    <div class="flex flex-wrap items-center gap-3">
      <button
        type="button"
        class="btn-primary"
        :disabled="busy || configured === null"
        data-test="archive-bridge-rotate-btn"
        @click="rotate"
      >
        {{ rotating ? '正在生成…' : configured ? '重新生成并轮换密钥' : '生成桥接密钥' }}
      </button>
      <p class="m-0 text-xs text-muted">
        {{
          configured
            ? '重新生成后旧密钥将立即失效，需同步更新所有使用此桥接密钥的转存插件。'
            : '首次使用多源转存助手或 Costuan 助手前，请先生成桥接密钥并填入插件配置。'
        }}
      </p>
    </div>

    <section
      v-if="issuedToken"
      class="grid gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4"
      aria-label="一次性转存桥接密钥"
      data-test="archive-bridge-issued-box"
    >
      <p class="m-0 text-sm font-medium text-amber-900 dark:text-amber-200">
        请立即复制到转存插件配置（多源转存助手与 Costuan 助手共用此密钥）；页面刷新或关闭后不再显示。
      </p>
      <label class="grid gap-1 text-xs font-semibold text-muted">
        桥接密钥（仅显示一次）
        <input
          :value="issuedToken"
          readonly
          autocomplete="off"
          spellcheck="false"
          class="min-w-0 rounded-lg border border-border bg-surface p-2 font-mono text-xs text-text"
          data-test="archive-bridge-issued-token"
        />
      </label>
      <div class="flex flex-wrap gap-2">
        <button
          type="button"
          class="btn-secondary"
          data-test="archive-bridge-copy-btn"
          @click="copyToken"
        >
          一键复制密钥
        </button>
        <button
          type="button"
          class="btn-secondary"
          data-test="archive-bridge-clear-btn"
          @click="clearToken"
        >
          已保存，关闭密钥
        </button>
      </div>
      <p v-if="copyNotice" role="status" class="m-0 text-xs text-text" data-test="archive-bridge-copy-notice">
        {{ copyNotice }}
      </p>
    </section>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';

import { fetchArchiveBridgeStatus, rotateArchiveBridgeToken } from '../api/gallery';
import { useAuthStore } from '../stores/auth';

const auth = useAuthStore();

const configured = ref<boolean | null>(null);
const issuedToken = ref('');
const copyNotice = ref('');
const notice = ref('');
const error = ref('');
const loading = ref(false);
const rotating = ref(false);

const busy = computed(() => loading.value || rotating.value);

const statusLabel = computed(() => {
  if (loading.value && configured.value === null) return '读取中…';
  if (configured.value === true) return '已配置密钥';
  if (configured.value === false) return '尚未生成密钥';
  return '状态未知';
});

const statusBadgeClass = computed(() => {
  if (configured.value === true) {
    return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300';
  }
  return 'bg-surface-alt text-muted';
});

let generation = 0;
let disposed = false;

const isCurrent = (request: number) => !disposed && auth.capabilities.canAccessSettings && request === generation;

function clearToken() {
  issuedToken.value = '';
  copyNotice.value = '';
}

async function load() {
  if (busy.value || disposed || !auth.capabilities.canAccessSettings) return;
  clearToken();
  const request = ++generation;
  loading.value = true;
  error.value = '';
  notice.value = '';
  try {
    const result = await fetchArchiveBridgeStatus();
    if (isCurrent(request)) {
      configured.value = Boolean(result.configured);
    }
  } catch (err) {
    if (isCurrent(request)) {
      configured.value = null;
      error.value = err instanceof Error ? err.message : '读取桥接密钥状态失败';
    }
  } finally {
    if (isCurrent(request)) {
      loading.value = false;
    }
  }
}

async function rotate() {
  if (busy.value || disposed || !auth.capabilities.canAccessSettings || configured.value === null) return;
  const request = ++generation;
  rotating.value = true;
  error.value = '';
  notice.value = '';
  copyNotice.value = '';
  try {
    const result = await rotateArchiveBridgeToken();
    if (isCurrent(request)) {
      const wasConfigured = configured.value === true;
      configured.value = true;
      issuedToken.value = result.token;
      notice.value = wasConfigured ? '新桥接密钥已生成，旧密钥立即失效。' : '桥接密钥已生成，请立即复制并保存到转存插件配置。';
    }
  } catch (err) {
    if (isCurrent(request)) {
      error.value = err instanceof Error ? err.message : '生成桥接密钥失败，请稍后重试';
    }
  } finally {
    if (isCurrent(request)) {
      rotating.value = false;
    }
  }
}

async function copyToken() {
  const request = generation;
  if (!issuedToken.value || !auth.capabilities.canAccessSettings) return;
  try {
    await navigator.clipboard.writeText(issuedToken.value);
    if (isCurrent(request)) {
      copyNotice.value = '已复制到剪贴板，请直接粘贴到转存插件配置中。';
    }
  } catch {
    if (isCurrent(request)) {
      copyNotice.value = '自动复制失败，请手动选中上方密钥复制。';
    }
  }
}

watch(
  () => [auth.capabilities.canAccessSettings, auth.role, auth.authenticated] as const,
  () => {
    ++generation;
    clearToken();
    configured.value = null;
    error.value = '';
    notice.value = '';
    loading.value = false;
    rotating.value = false;
    if (auth.capabilities.canAccessSettings) {
      void load();
    }
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  disposed = true;
  ++generation;
  clearToken();
});
</script>
