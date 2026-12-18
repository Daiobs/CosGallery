<template>
  <UpstreamModalShell
    :open="open"
    title="原始包目录与解压密码本"
    subtitle="配置下载后原始压缩包目录并管理加密解压密码（密码仅用于自动解压，页面绝不回显明文）。"
    :error="error"
    :notice="notice"
    :locked="working"
    panel-test-id="staging-panel-env"
    close-test-id="close-staging-env-btn"
    @close="$emit('close')"
  >
    <div class="grid gap-4 sm:grid-cols-2">
      <div class="space-y-3 rounded-lg border border-border bg-bg/40 p-3.5 text-xs">
        <div class="font-semibold">原始包目录与环境检查</div>
        <label class="block">
          <span class="text-muted">原始压缩包目录路径（需与正式图库、等待区、处理中目录隔离）</span>
          <input
            v-model="settingsForm.unpackInboxRoot"
            type="text"
            class="mt-1 w-full rounded border border-border bg-bg px-2.5 py-1.5 text-xs font-mono"
            data-test="unpack-inbox-root-input"
          />
        </label>
        <label class="block">
          <span class="text-muted">下载完成稳定等待秒数（防止网盘客户端尚未写完）</span>
          <input
            v-model.number="settingsForm.fileStableSeconds"
            type="number"
            min="0"
            max="3600"
            class="mt-1 w-32 rounded border border-border bg-bg px-2.5 py-1.5 text-xs"
          />
        </label>
        <div class="flex flex-wrap gap-2">
          <button
            type="button"
            class="btn-primary text-xs"
            :disabled="working"
            data-test="save-unpack-settings-btn"
            @click="submitSettings"
          >
            保存目录配置
          </button>
          <button
            type="button"
            class="btn-ghost text-xs"
            :disabled="working"
            data-test="validate-unpack-env-btn"
            @click="$emit('validate-env')"
          >
            执行环境自检
          </button>
        </div>
        <div v-if="validation" class="space-y-1 rounded border border-border bg-bg/60 p-2.5 text-[0.72rem]" data-test="unpack-validation-result">
          <div :class="validation.valid ? 'font-semibold text-emerald-700 dark:text-emerald-300' : 'font-semibold text-red-600 dark:text-red-400'">
            {{ validation.valid ? '环境自检通过（同卷 + 7-Zip + 四区隔离正常）' : '环境自检发现问题：' }}
          </div>
          <div v-if="validation.sevenZip.version" class="text-muted">7-Zip: {{ validation.sevenZip.version }}</div>
          <div v-for="(err, idx) in validation.errors" :key="idx" class="text-red-600 dark:text-red-400">• {{ err }}</div>
        </div>
      </div>

      <div class="space-y-3 rounded-lg border border-border bg-bg/40 p-3.5 text-xs">
        <div class="font-semibold">解压密码本（加密保存，不显示明文）</div>
        <div class="grid grid-cols-3 gap-2">
          <select v-model="passwordForm.source" class="rounded border border-border bg-bg px-2 py-1 text-xs" data-test="vault-source-select">
            <option v-for="src in availableVaultSources" :key="src" :value="src">{{ src }}</option>
          </select>
          <input
            v-model="passwordForm.label"
            type="text"
            placeholder="备注（如 默认密码）"
            class="col-span-2 rounded border border-border bg-bg px-2 py-1 text-xs"
            data-test="vault-label-input"
          />
        </div>
        <div class="flex gap-2">
          <input
            v-model="passwordForm.password"
            type="password"
            autocomplete="new-password"
            placeholder="输入解压密码（加密保存，只写不读）"
            class="flex-1 rounded border border-border bg-bg px-2.5 py-1.5 text-xs"
            data-test="vault-password-input"
          />
          <button
            type="button"
            class="btn-primary text-xs"
            :disabled="working || !passwordForm.label.trim() || !passwordForm.password"
            data-test="vault-add-btn"
            @click="submitPassword"
          >
            添加密码
          </button>
        </div>
        <ul class="m-0 list-none space-y-1.5 p-0">
          <li v-if="passwords.length === 0" class="text-muted">尚未录入任何解压密码。</li>
          <li
            v-for="entry in passwords"
            :key="entry.id"
            class="flex items-center justify-between rounded border border-border/70 bg-bg/60 px-2.5 py-1.5"
            :data-test="`vault-entry-${entry.id}`"
          >
            <div>
              <span class="rounded bg-surface-hover px-1.5 py-0.5 font-mono text-[0.68rem]">{{ entry.source }}</span>
              <span class="ml-1.5 font-medium">{{ entry.label }}</span>
            </div>
            <button
              type="button"
              class="btn-ghost px-1.5 py-0.5 text-xs text-red-600 dark:text-red-400"
              :disabled="working"
              @click="$emit('remove-password', entry.id)"
            >
              删除
            </button>
          </li>
        </ul>
      </div>
    </div>
  </UpstreamModalShell>
</template>

<script setup lang="ts">
import { computed, reactive, watch } from 'vue';
import type {
  UpstreamPasswordEntryView,
  UpstreamUnpackSettingsView,
  UpstreamUnpackValidationView
} from '../../api/upstream-radar';
import UpstreamModalShell from './UpstreamModalShell.vue';

const props = withDefaults(
  defineProps<{
    open: boolean;
    settings: UpstreamUnpackSettingsView | null;
    validation: UpstreamUnpackValidationView | null;
    passwords: UpstreamPasswordEntryView[];
    registeredSources?: string[];
    working: boolean;
    error?: string;
    notice?: string;
  }>(),
  {
    registeredSources: () => []
  }
);

const DEFAULT_VAULT_SOURCES = ['ecytt', 'costuan', 'sndiary'] as const;

const availableVaultSources = computed(() => {
  const ordered = new Set<string>(DEFAULT_VAULT_SOURCES);
  for (const src of props.registeredSources) {
    const trimmed = src.trim().toLowerCase();
    if (trimmed) ordered.add(trimmed);
  }
  for (const entry of props.passwords) {
    if (entry.source && entry.source.trim()) {
      ordered.add(entry.source.trim().toLowerCase());
    }
  }
  return [...ordered];
});

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'save-settings', payload: { unpackInboxRoot: string; fileStableSeconds: number }): void;
  (e: 'validate-env'): void;
  (e: 'add-password', payload: { source: string; label: string; password: string }): void;
  (e: 'remove-password', id: string): void;
}>();

const settingsForm = reactive({
  unpackInboxRoot: '',
  fileStableSeconds: 5
});

const passwordForm = reactive({
  source: 'ecytt',
  label: '',
  password: ''
});

watch(
  () => [props.open, props.settings] as const,
  ([isOpen, nextSettings]) => {
    if (nextSettings && (isOpen || !settingsForm.unpackInboxRoot)) {
      settingsForm.unpackInboxRoot = nextSettings.unpackInboxRoot;
      settingsForm.fileStableSeconds = nextSettings.fileStableSeconds;
    }
  },
  { immediate: true }
);

function submitSettings() {
  emit('save-settings', {
    unpackInboxRoot: settingsForm.unpackInboxRoot,
    fileStableSeconds: settingsForm.fileStableSeconds
  });
}

function submitPassword() {
  if (!passwordForm.label.trim() || !passwordForm.password) return;
  const payload = {
    source: passwordForm.source,
    label: passwordForm.label,
    password: passwordForm.password
  };
  passwordForm.label = '';
  passwordForm.password = '';
  emit('add-password', payload);
}
</script>
