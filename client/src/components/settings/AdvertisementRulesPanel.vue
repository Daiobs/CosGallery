<template>
  <section
    v-if="authStore.canAccessSettings"
    class="card grid gap-[1.15rem] p-8"
    data-test="advertisement-rules-panel"
  >
    <div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-3" data-test="ad-rules-header">
      <div class="min-w-[min(100%,18rem)] flex-1">
        <h2 class="m-0 text-[1.18rem]">广告图规则管理</h2>
        <p class="m-0 mt-[0.35rem] text-muted text-[0.9rem]">
          统一服务本地入库与 Stage 3 压缩包入库：本地入库在确认页列出候选广告供核对后移入回收站，Stage 3 压缩包入库按已启用规则自动排除匹配广告图；绝不修改已入库正式图库或永久删除，停用仅做软停用，不影响历史确认计划恢复。
        </p>
      </div>
      <div class="flex shrink-0 flex-wrap items-center gap-2" data-test="ad-rules-header-actions">
        <button
          type="button"
          class="inline-flex min-h-9 shrink-0 items-center justify-center whitespace-nowrap rounded-[0.8rem] border border-border bg-surface-alt px-3.5 text-[0.84rem] font-semibold text-text cursor-pointer disabled:opacity-50"
          :disabled="loading || busy"
          data-test="ad-rules-refresh"
          @click="loadRules"
        >
          刷新列表
        </button>
        <button
          type="button"
          class="btn-primary min-h-9 shrink-0 whitespace-nowrap px-3.5 text-[0.84rem]"
          :disabled="loading || busy"
          data-test="ad-rules-add-toggle"
          @click="toggleAddForm"
        >
          {{ showAddForm ? '收起新增表单' : '新增广告规则' }}
        </button>
      </div>
    </div>

    <p
      v-if="error"
      class="m-0 rounded-[0.85rem] border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] px-3.5 py-2.5 text-[0.86rem] text-[var(--status-danger-text)]"
      role="alert"
      data-test="ad-rules-error"
    >
      {{ error }}
      <button
        v-if="duplicateDisabledRuleId != null"
        type="button"
        class="ml-2 inline-flex items-center rounded-[0.55rem] border border-border bg-surface px-2.5 py-0.5 text-[0.8rem] font-semibold text-text cursor-pointer"
        :disabled="busy"
        data-test="ad-rules-reenable-duplicate"
        @click="reenableById(duplicateDisabledRuleId)"
      >
        直接重新启用 #{{ duplicateDisabledRuleId }}
      </button>
    </p>
    <p
      v-if="notice"
      class="m-0 rounded-[0.85rem] border border-[rgba(var(--accent-rgb),0.25)] bg-[rgba(var(--accent-rgb),0.08)] px-3.5 py-2.5 text-[0.86rem] text-accent-strong"
      role="status"
      data-test="ad-rules-notice"
    >
      {{ notice }}
    </p>

    <form
      v-if="showAddForm"
      class="rounded-[0.95rem] border border-border bg-surface-alt p-5 grid gap-4"
      data-test="ad-rules-add-form"
      @submit.prevent="submitCreateRule"
    >
      <div class="grid gap-1">
        <strong class="text-[0.95rem]">新增精确文件级广告图片规则</strong>
        <small class="text-muted">仅允许精确图片文件名（不支持通配符 * / ?、正则或目录规则）。优先绑定精确字节大小以防误伤同名正片。</small>
      </div>

      <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
        <label class="grid gap-1.5 text-[0.86rem] font-medium">
          <span>精确图片文件名</span>
          <input
            v-model="formFilename"
            type="text"
            required
            maxlength="255"
            placeholder="例如：promo_banner_2026.jpg"
            class="rounded-[0.7rem] border border-border bg-surface px-3 py-2 text-[0.88rem] text-text"
            :disabled="busy"
            data-test="ad-rule-filename-input"
          />
        </label>

        <label class="grid gap-1.5 text-[0.86rem] font-medium">
          <span>匹配模式</span>
          <select
            v-model="formMatchMode"
            class="rounded-[0.7rem] border border-border bg-surface px-3 py-2 text-[0.88rem] text-text"
            :disabled="busy"
            data-test="ad-rule-mode-select"
          >
            <option value="filename_size">文件名 + 精确字节大小（推荐）</option>
            <option value="filename_only">仅按精确文件名匹配</option>
          </select>
        </label>
      </div>

      <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
        <label v-if="formMatchMode === 'filename_size'" class="grid gap-1.5 text-[0.86rem] font-medium">
          <span>精确文件大小（字节 Bytes）</span>
          <input
            v-model="formFileSize"
            type="number"
            min="1"
            step="1"
            required
            placeholder="例如：184320"
            class="rounded-[0.7rem] border border-border bg-surface px-3 py-2 text-[0.88rem] text-text"
            :disabled="busy"
            data-test="ad-rule-size-input"
          />
        </label>

        <label class="grid gap-1.5 text-[0.86rem] font-medium">
          <span>备注（可选）</span>
          <input
            v-model="formNote"
            type="text"
            maxlength="500"
            placeholder="例如：某站 2026 新版宣传尾图"
            class="rounded-[0.7rem] border border-border bg-surface px-3 py-2 text-[0.88rem] text-text"
            :disabled="busy"
            data-test="ad-rule-note-input"
          />
        </label>
      </div>

      <div
        v-if="showNumericRiskGate"
        class="rounded-[0.85rem] border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-3.5 grid gap-2"
        data-test="ad-rule-numeric-risk-warning"
      >
        <strong class="text-[0.86rem] text-[var(--status-warning-strong)]">
          高误伤风险提示：数字或通用图名不建议仅按文件名匹配
        </strong>
        <p class="m-0 text-[0.82rem] text-muted">
          “{{ formFilename.trim() }}” 属于常见序号/通用图名，仅按文件名匹配可能在正片中产生误判。建议切换回“文件名 + 精确字节大小”，或仅在充分确认后勾选下方风险确认项。
        </p>
        <label class="flex items-start gap-2 text-[0.84rem] cursor-pointer">
          <input
            v-model="formAckNumericRisk"
            type="checkbox"
            class="mt-1"
            :disabled="busy"
            data-test="ad-rule-numeric-risk-ack"
          />
          <span>我已了解风险，仍确认仅按该精确文件名匹配广告图（本地入库供核对、压缩包 Stage 3 将自动剔除）</span>
        </label>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          class="btn-primary min-h-9 px-4 text-[0.84rem]"
          :disabled="busy || !canSubmitCreate"
          data-test="ad-rule-submit"
        >
          {{ busy ? '保存中…' : '保存广告规则' }}
        </button>
        <button
          type="button"
          class="inline-flex min-h-9 items-center justify-center rounded-[0.8rem] border border-border bg-surface px-3.5 text-[0.84rem] text-text cursor-pointer"
          :disabled="busy"
          @click="resetForm"
        >
          重置
        </button>
      </div>
    </form>

    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-2" role="group" aria-label="按规则状态筛选">
        <button
          type="button"
          class="inline-flex min-h-8 items-center rounded-full border px-3 text-[0.8rem] font-semibold cursor-pointer"
          :class="statusFilter === 'all' ? 'border-accent bg-[rgba(var(--accent-rgb),0.12)] text-accent-strong' : 'border-border bg-surface-alt text-muted'"
          data-test="ad-rules-filter-all"
          @click="statusFilter = 'all'"
        >
          全部 ({{ rules.length }})
        </button>
        <button
          type="button"
          class="inline-flex min-h-8 items-center rounded-full border px-3 text-[0.8rem] font-semibold cursor-pointer"
          :class="statusFilter === 'enabled' ? 'border-accent bg-[rgba(var(--accent-rgb),0.12)] text-accent-strong' : 'border-border bg-surface-alt text-muted'"
          data-test="ad-rules-filter-enabled"
          @click="statusFilter = 'enabled'"
        >
          启用中 ({{ enabledCount }})
        </button>
        <button
          type="button"
          class="inline-flex min-h-8 items-center rounded-full border px-3 text-[0.8rem] font-semibold cursor-pointer"
          :class="statusFilter === 'disabled' ? 'border-accent bg-[rgba(var(--accent-rgb),0.12)] text-accent-strong' : 'border-border bg-surface-alt text-muted'"
          data-test="ad-rules-filter-disabled"
          @click="statusFilter = 'disabled'"
        >
          已停用 ({{ disabledCount }})
        </button>
      </div>
      <small v-if="rulesVersion" class="text-muted text-[0.76rem]">
        规则签名：{{ rulesVersion.slice(0, 12) }} · 随数据库恢复点自动备份
      </small>
    </div>

    <p v-if="loading" class="m-0 text-muted text-[0.86rem]" role="status">正在读取广告规则…</p>
    <p v-else-if="filteredRules.length === 0" class="m-0 text-muted text-[0.86rem]">
      当前筛选下没有广告规则。
    </p>
    <div v-else class="grid gap-2.5" data-test="ad-rules-list">
      <article
        v-for="rule in filteredRules"
        :key="rule.id"
        class="rounded-[0.85rem] border border-border bg-surface-alt px-4 py-3 flex items-start justify-between gap-4 max-sm:flex-col"
        :class="!rule.isEnabled ? 'opacity-70' : ''"
        :data-test="`ad-rule-row-${rule.id}`"
      >
        <div class="grid gap-1 min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-2">
            <strong class="text-[0.92rem] break-all">{{ rule.filename }}</strong>
            <span
              class="inline-flex items-center rounded-full px-2 py-0.5 text-[0.72rem] font-semibold border"
              :class="rule.isBuiltin ? 'border-border bg-surface text-muted' : 'border-[rgba(var(--accent-rgb),0.35)] bg-[rgba(var(--accent-rgb),0.08)] text-accent-strong'"
            >
              {{ rule.isBuiltin ? '内置基线' : '自定义' }}
            </span>
            <span
              class="inline-flex items-center rounded-full px-2 py-0.5 text-[0.72rem] font-semibold border"
              :class="rule.isEnabled ? 'border-[#2c8a4b55] bg-[#2c8a4b14] text-[#216b3a]' : 'border-border bg-surface text-muted'"
              :data-test="`ad-rule-status-${rule.id}`"
            >
              {{ rule.isEnabled ? '启用中' : '已停用' }}
            </span>
            <span class="inline-flex items-center rounded-full border border-border bg-surface px-2 py-0.5 text-[0.72rem] text-muted">
              {{ rule.matchMode === 'filename_size' ? `文件名 + 大小 (${formatBytes(rule.fileSize)})` : '仅按文件名' }}
            </span>
            <span
              v-if="rule.matchMode === 'filename_only' && rule.isRiskyGenericName"
              class="inline-flex items-center rounded-full border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-2 py-0.5 text-[0.72rem] text-[var(--status-warning-strong)]"
            >
              数字/通用图名
            </span>
          </div>

          <div v-if="editingNoteId === rule.id" class="flex flex-wrap items-center gap-2 mt-1">
            <input
              v-model="editingNoteText"
              type="text"
              maxlength="500"
              class="flex-1 min-w-[12rem] rounded-[0.6rem] border border-border bg-surface px-2.5 py-1 text-[0.82rem] text-text"
              :disabled="busy"
              :data-test="`ad-rule-note-edit-input-${rule.id}`"
            />
            <button
              type="button"
              class="btn-primary min-h-7 px-3 text-[0.78rem]"
              :disabled="busy"
              :data-test="`ad-rule-note-save-${rule.id}`"
              @click="saveRuleNote(rule)"
            >
              保存备注
            </button>
            <button
              type="button"
              class="inline-flex min-h-7 items-center rounded-[0.6rem] border border-border bg-surface px-2.5 text-[0.78rem] text-text cursor-pointer"
              :disabled="busy"
              @click="editingNoteId = null"
            >
              取消
            </button>
          </div>
          <p v-else class="m-0 text-[0.8rem] text-muted">
            {{ rule.note || '无备注' }}
            <span v-if="!rule.isEnabled && rule.disabledAt"> · 停用于 {{ formatTime(rule.disabledAt) }}</span>
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-2 shrink-0">
          <button
            v-if="editingNoteId !== rule.id"
            type="button"
            class="inline-flex min-h-8 shrink-0 items-center whitespace-nowrap rounded-[0.65rem] border border-border bg-surface px-2.5 text-[0.78rem] text-text cursor-pointer disabled:opacity-50"
            :disabled="busy"
            :data-test="`ad-rule-edit-note-${rule.id}`"
            @click="startEditNote(rule)"
          >
            备注
          </button>
          <button
            type="button"
            class="inline-flex min-h-8 shrink-0 items-center whitespace-nowrap rounded-[0.65rem] border px-3 text-[0.78rem] font-semibold cursor-pointer disabled:opacity-50"
            :class="rule.isEnabled ? 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-strong)]' : 'border-[#2c8a4b55] bg-[#2c8a4b14] text-[#216b3a]'"
            :disabled="busy"
            :data-test="`ad-rule-toggle-${rule.id}`"
            @click="toggleRuleEnabled(rule)"
          >
            {{ rule.isEnabled ? '停用' : '重新启用' }}
          </button>
        </div>
      </article>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  createAdvertisementRule,
  fetchAdvertisementRules,
  updateAdvertisementRule
} from '../../api/local-admission';
import { RequestError } from '../../api/http';
import { useAuthStore } from '../../stores/auth';
import { notifyAdvertisementRulesMutated } from '../../utils/advertisement-rules-sync';
import type { AdvertisementRuleMatchMode, LocalAdvertisementRule } from '../../types/local-admission';

const authStore = useAuthStore();
const rules = ref<LocalAdvertisementRule[]>([]);
const rulesVersion = ref('');
const loading = ref(false);
const busy = ref(false);
const error = ref('');
const notice = ref('');
const duplicateDisabledRuleId = ref<number | null>(null);
const statusFilter = ref<'all' | 'enabled' | 'disabled'>('all');

const showAddForm = ref(false);
const formFilename = ref('');
const formMatchMode = ref<AdvertisementRuleMatchMode>('filename_size');
const formFileSize = ref('');
const formNote = ref('');
const formAckNumericRisk = ref(false);

const editingNoteId = ref<number | null>(null);
const editingNoteText = ref('');

function isRiskyGenericFilename(raw: string): boolean {
  const trimmed = raw.trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0) return false;
  const stem = trimmed.slice(0, dot).normalize('NFKC').trim();
  if (!stem) return true;
  if (/^(?:img|dsc|pic|photo|image|screenshot|p|page|no|set)?[\s._-]*\d+(?:[\s._-]+\d+)*$/iu.test(stem)) return true;
  if (/^(?:cover|thumb|thumbnail|preview|index|main|folder|default)$/iu.test(stem)) return true;
  if (stem.length <= 3 && /^[a-z0-9._-]+$/iu.test(stem)) return true;
  return false;
}

const showNumericRiskGate = computed(
  () => formMatchMode.value === 'filename_only' && isRiskyGenericFilename(formFilename.value)
);

const canSubmitCreate = computed(() => {
  const filename = formFilename.value.trim();
  if (!filename) return false;
  if (formMatchMode.value === 'filename_size') {
    const size = Number(formFileSize.value);
    if (!Number.isSafeInteger(size) || size <= 0) return false;
  }
  if (showNumericRiskGate.value && !formAckNumericRisk.value) return false;
  return true;
});

const enabledCount = computed(() => rules.value.filter((r) => r.isEnabled).length);
const disabledCount = computed(() => rules.value.filter((r) => !r.isEnabled).length);
const filteredRules = computed(() => {
  if (statusFilter.value === 'enabled') return rules.value.filter((r) => r.isEnabled);
  if (statusFilter.value === 'disabled') return rules.value.filter((r) => !r.isEnabled);
  return rules.value;
});

function formatBytes(size: number | null): string {
  if (size == null) return '—';
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(2)} MiB / ${size} B`;
  if (size >= 1024) return `${(size / 1024).toFixed(1)} KiB / ${size} B`;
  return `${size} B`;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('zh-CN', { hour12: false });
}

function toggleAddForm() {
  showAddForm.value = !showAddForm.value;
  error.value = '';
  duplicateDisabledRuleId.value = null;
}

function resetForm() {
  formFilename.value = '';
  formMatchMode.value = 'filename_size';
  formFileSize.value = '';
  formNote.value = '';
  formAckNumericRisk.value = false;
  error.value = '';
  duplicateDisabledRuleId.value = null;
}

async function loadRules() {
  if (!authStore.canAccessSettings) return;
  loading.value = true;
  error.value = '';
  try {
    const res = await fetchAdvertisementRules();
    if (res) {
      rules.value = res.items ?? [];
      rulesVersion.value = res.rulesVersion ?? '';
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '广告规则加载失败';
  } finally {
    loading.value = false;
  }
}

async function submitCreateRule() {
  if (busy.value || !canSubmitCreate.value) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  duplicateDisabledRuleId.value = null;
  try {
    const res = await createAdvertisementRule({
      filename: formFilename.value.trim(),
      matchMode: formMatchMode.value,
      ...(formMatchMode.value === 'filename_size' ? { fileSize: Number(formFileSize.value) } : {}),
      note: formNote.value.trim(),
      ...(showNumericRiskGate.value ? { acknowledgeNumericRisk: formAckNumericRisk.value } : {})
    });
    notifyAdvertisementRulesMutated(res.rulesVersion);
    notice.value = `已新增广告规则「${res.rule.filename}」；未确认的入库草稿返回或刷新后将自动生效，无需重扫磁盘。`;
    resetForm();
    showAddForm.value = false;
    await loadRules();
  } catch (cause) {
    if (cause instanceof RequestError && cause.payload && typeof cause.payload === 'object') {
      const payload = cause.payload as { existingRuleId?: number; existingDisabled?: boolean };
      if (payload.existingDisabled && typeof payload.existingRuleId === 'number') {
        duplicateDisabledRuleId.value = payload.existingRuleId;
      }
    }
    error.value = cause instanceof Error ? cause.message : '新增广告规则失败';
  } finally {
    busy.value = false;
  }
}

async function toggleRuleEnabled(rule: LocalAdvertisementRule) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  duplicateDisabledRuleId.value = null;
  try {
    const nextEnabled = !rule.isEnabled;
    const res = await updateAdvertisementRule(rule.id, { isEnabled: nextEnabled });
    notifyAdvertisementRulesMutated(res.rulesVersion);
    notice.value = nextEnabled
      ? `已重新启用广告规则「${rule.filename}」。`
      : `已软停用广告规则「${rule.filename}」（历史已确认计划与恢复链路不受影响）。`;
    await loadRules();
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '更新广告规则状态失败';
  } finally {
    busy.value = false;
  }
}

async function reenableById(ruleId: number) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  duplicateDisabledRuleId.value = null;
  try {
    const res = await updateAdvertisementRule(ruleId, { isEnabled: true });
    notifyAdvertisementRulesMutated(res.rulesVersion);
    notice.value = `已重新启用广告规则「${res.rule.filename}」。`;
    resetForm();
    showAddForm.value = false;
    await loadRules();
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '重新启用广告规则失败';
  } finally {
    busy.value = false;
  }
}

function startEditNote(rule: LocalAdvertisementRule) {
  editingNoteId.value = rule.id;
  editingNoteText.value = rule.note;
}

async function saveRuleNote(rule: LocalAdvertisementRule) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    await updateAdvertisementRule(rule.id, { note: editingNoteText.value.trim() });
    editingNoteId.value = null;
    notice.value = `已更新规则「${rule.filename}」备注。`;
    await loadRules();
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '保存备注失败';
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  void loadRules();
});
</script>
