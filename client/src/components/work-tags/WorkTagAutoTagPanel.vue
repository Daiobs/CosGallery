<template>
  <section class="auto-tag" data-test="work-tag-auto-panel">
    <!-- Empty dictionary quick prompt -->
    <div v-if="workTagsStore.items.length === 0" class="auto-tag__callout" data-test="auto-tag-empty-dict">
      <div>
        <strong>{{ t('workTagsManage.autoEmptyDictTitle') }}</strong>
        <p class="auto-tag__subtext">{{ t('workTagsManage.autoEmptyDictDesc') }}</p>
      </div>
      <button
        type="button"
        class="btn-primary auto-tag__btn"
        data-test="auto-tag-seed-shortcut"
        :disabled="busy"
        @click="$emit('seed-builtin')"
      >
        {{ t('workTagsManage.seedBuiltin') }}
      </button>
    </div>

    <!-- Step 1: Scope & Dry-Run / Execute Controls -->
    <div class="auto-tag__card">
      <div class="auto-tag__scope-row">
        <span class="auto-tag__label">{{ t('workTagsManage.scopeNamespacesLabel') }}</span>
        <div class="auto-tag__checks">
          <label v-for="ns in WORK_TAG_NAMESPACES" :key="ns" class="auto-tag__check">
            <input
              type="checkbox"
              :checked="selectedNamespaces.has(ns)"
              :data-test="`auto-scope-ns-${ns}`"
              @change="toggleNamespace(ns)"
            />
            <span>{{ t(`workTags.namespaces.${ns}`) }}</span>
          </label>
        </div>
      </div>

      <p class="auto-tag__subtext">{{ t('workTagsManage.autoSafetyHint') }}</p>

      <div class="auto-tag__actions">
        <button
          type="button"
          class="btn-primary auto-tag__btn"
          data-test="auto-tag-preview-btn"
          :disabled="runningPreview || runningExecute || selectedNamespaces.size === 0"
          @click="handlePreview"
        >
          {{ runningPreview ? t('workTagsManage.previewRunning') : t('workTagsManage.previewBtn') }}
        </button>

        <button
          type="button"
          class="btn-secondary auto-tag__btn"
          data-test="auto-tag-execute-btn"
          :disabled="runningPreview || runningExecute || !preview || previewStale || preview.totalNewAssignments === 0"
          @click="handleExecute"
        >
          {{
            runningExecute
              ? t('workTagsManage.executeRunning')
              : preview
                ? t('workTagsManage.executeBtnWithCount', { count: preview.totalNewAssignments })
                : t('workTagsManage.executeBtn')
          }}
        </button>
      </div>
      <p
        v-if="preview && previewStale"
        role="status"
        class="auto-tag__stale"
        data-test="auto-tag-preview-stale"
      >
        {{ t('workTagsManage.previewStaleWarning') }}
      </p>
    </div>

    <!-- Execution receipt -->
    <div v-if="executeResult" class="auto-tag__receipt" role="status" data-test="auto-tag-execute-result">
      <strong>{{ t('workTagsManage.executeDoneTitle') }}</strong>
      <span>
        {{
          t('workTagsManage.executeDoneSummary', {
            inserted: executeResult.insertedCount,
            works: executeResult.worksUpdated,
            active: executeResult.skippedAlreadyActive,
            rejected: executeResult.skippedRejected,
            ms: executeResult.elapsedMs
          })
        }}
      </span>
    </div>

    <!-- Preview results -->
    <template v-if="preview">
      <div class="auto-tag__kpis" data-test="auto-tag-preview-kpis">
        <div class="kpi-box">
          <span class="kpi-box__label">{{ t('workTagsManage.kpiScanned') }}</span>
          <strong class="kpi-box__value">{{ preview.scannedWorks }}</strong>
        </div>
        <div class="kpi-box kpi-box--accent">
          <span class="kpi-box__label">{{ t('workTagsManage.kpiNewAssignments') }}</span>
          <strong class="kpi-box__value">{{ preview.totalNewAssignments }}</strong>
        </div>
        <div class="kpi-box">
          <span class="kpi-box__label">{{ t('workTagsManage.kpiWorksWithNew') }}</span>
          <strong class="kpi-box__value">{{ preview.worksWithNewTags }}</strong>
        </div>
        <div class="kpi-box">
          <span class="kpi-box__label">{{ t('workTagsManage.kpiSkippedActive') }}</span>
          <strong class="kpi-box__value">{{ preview.skippedAlreadyActive }}</strong>
        </div>
        <div class="kpi-box">
          <span class="kpi-box__label">{{ t('workTagsManage.kpiSkippedRejected') }}</span>
          <strong class="kpi-box__value">{{ preview.skippedRejected }}</strong>
        </div>
        <div class="kpi-box">
          <span class="kpi-box__label">{{ t('workTagsManage.kpiUnmatched') }}</span>
          <strong class="kpi-box__value">{{ preview.unmatchedWorks }}</strong>
        </div>
      </div>

      <!-- Namespace breakdown bar -->
      <div class="auto-tag__ns-summary">
        <span
          v-for="ns in WORK_TAG_NAMESPACES"
          :key="ns"
          class="auto-tag__ns-chip"
        >
          {{ t(`workTags.namespaces.${ns}`) }}: +{{ preview.countsByNamespace[ns] ?? 0 }}
        </span>
        <span class="auto-tag__elapsed">{{ preview.elapsedMs }} ms</span>
      </div>

      <!-- Tag Breakdown with inline alias tuning -->
      <div class="auto-tag__card" data-test="auto-tag-breakdown">
        <h3 class="auto-tag__section-title">
          {{ t('workTagsManage.tagBreakdownTitle', { count: preview.tagBreakdown.length }) }}
        </h3>
        <p v-if="preview.tagBreakdown.length === 0" class="auto-tag__subtext">
          {{ t('workTagsManage.noPreviewMatches') }}
        </p>
        <div v-else class="auto-tag__breakdown-list">
          <div
            v-for="row in preview.tagBreakdown"
            :key="row.tagId"
            class="breakdown-row"
            :data-test="`breakdown-tag-${row.tagId}`"
          >
            <div class="breakdown-row__head">
              <div class="breakdown-row__title">
                <span class="breakdown-ns">{{ t(`workTags.namespaces.${row.namespace}`) }}</span>
                <strong>{{ row.displayName }}</strong>
                <span class="breakdown-count">
                  +{{ row.newWorkCount }} / {{ t('workTagsManage.totalMatchedShort', { count: row.totalMatchedCount }) }}
                </span>
              </div>

              <!-- Quick primary-name & alias controls right inside preview -->
              <div class="breakdown-row__aliases">
                <button
                  v-if="tagDefinition(row.tagId)"
                  type="button"
                  class="quick-alias-chip quick-alias-chip--primary"
                  :class="{ 'quick-alias-chip--disabled': isPrimaryRuleDisabled(row.tagId) }"
                  :data-test="`preview-primary-toggle-${row.tagId}`"
                  :title="
                    isPrimaryRuleDisabled(row.tagId)
                      ? t('workTagsManage.primaryRuleEnableTitle')
                      : t('workTagsManage.primaryRuleDisableTitle')
                  "
                  @click="handleQuickTogglePrimary(row.tagId)"
                >
                  {{ t('workTagsManage.primaryRuleBadge') }}: {{ row.displayName }}
                </button>
                <button
                  v-for="alias in secondaryAliasesForTag(row.tagId)"
                  :key="alias.id"
                  type="button"
                  class="quick-alias-chip"
                  :class="{ 'quick-alias-chip--disabled': alias.isEnabled === false }"
                  :data-test="`preview-alias-toggle-${alias.id}`"
                  :title="alias.isEnabled === false ? t('workTagsManage.enableAliasTitle') : t('workTagsManage.disableAliasTitle')"
                  @click="handleQuickToggleAlias(row.tagId, alias)"
                >
                  {{ alias.alias }}
                  <span v-if="alias.matchMode && alias.matchMode !== 'auto'" class="quick-alias-chip__mode">
                    ({{ t(`workTagsManage.matchModes.${alias.matchMode}`) }})
                  </span>
                </button>
              </div>
            </div>

            <ul v-if="row.sampleWorks.length > 0" class="breakdown-row__samples">
              <li v-for="sample in row.sampleWorks" :key="`${row.tagId}:${sample.workId}`">
                <span class="sample-creator">{{ sample.creatorName }}</span>
                <span>{{ sample.displayTitle }}</span>
                <span class="sample-term">
                  {{
                    sample.derivedFromSlug
                      ? t('workTagsManage.derivedFromBadge', { term: sample.matchedTerm })
                      : t('workTagsManage.matchedTermBadge', { term: sample.matchedTerm })
                  }}
                </span>
              </li>
            </ul>
          </div>
        </div>
      </div>

      <!-- Work samples -->
      <div v-if="preview.workSamples.length > 0" class="auto-tag__card" data-test="auto-tag-samples">
        <h3 class="auto-tag__section-title">
          {{ t('workTagsManage.workSamplesTitle', { count: preview.workSamples.length }) }}
        </h3>
        <div class="work-sample-list">
          <div v-for="work in preview.workSamples" :key="work.workId" class="work-sample-row">
            <div class="work-sample-row__titles">
              <strong>{{ work.displayTitle }}</strong>
              <span class="work-sample-row__meta">{{ work.creatorName }} · {{ work.cleanedTitle }}</span>
            </div>
            <div class="work-sample-row__chips">
              <span v-for="tag in work.newTags" :key="tag.tagId" class="work-sample-chip">
                {{ t(`workTags.namespaces.${tag.namespace}`) }}: {{ tag.displayName }}
              </span>
            </div>
          </div>
        </div>
      </div>
    </template>

    <!-- Reversible maintenance: clear auto-generated tags -->
    <details class="auto-tag__maintenance" data-test="auto-tag-clear-section">
      <summary class="auto-tag__maintenance-summary">{{ t('workTagsManage.clearMaintenanceSummary') }}</summary>
      <div class="auto-tag__maintenance-body">
        <p class="auto-tag__subtext">{{ t('workTagsManage.clearMaintenanceDesc') }}</p>
        <label class="auto-tag__check">
          <input v-model="clearIncludeRejected" type="checkbox" data-test="auto-tag-clear-include-rejected" />
          <span>{{ t('workTagsManage.clearIncludeRejectedLabel') }}</span>
        </label>
        <div class="auto-tag__actions">
          <button
            v-if="!confirmingClear"
            type="button"
            class="btn-secondary auto-tag__btn"
            data-test="auto-tag-clear-btn"
            :disabled="clearing"
            @click="confirmingClear = true"
          >
            {{ t('workTagsManage.clearAutoTagsBtn') }}
          </button>
          <template v-else>
            <button type="button" class="btn-secondary auto-tag__btn" @click="confirmingClear = false">
              {{ t('common.cancel') }}
            </button>
            <button
              type="button"
              class="btn-danger auto-tag__btn"
              data-test="auto-tag-clear-confirm-btn"
              :disabled="clearing"
              @click="handleClearAutoTags"
            >
              {{ clearing ? t('workTagsManage.clearing') : t('workTagsManage.clearAutoTagsConfirm') }}
            </button>
          </template>
        </div>
      </div>
    </details>
  </section>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  clearAutoTaggedWorks,
  executeAutoTagWorks,
  previewAutoTagWorks
} from '../../api/work-tags';
import { useWorkTagsStore } from '../../stores/work-tags';
import type {
  AutoTagExecuteResult,
  AutoTagPreviewResult,
  WorkTagAliasSummary,
  WorkTagNamespace
} from '../../types/api';

const WORK_TAG_NAMESPACES: readonly WorkTagNamespace[] = ['ip', 'character', 'costume', 'theme', 'general'];

defineProps<{
  busy: boolean;
}>();

const emit = defineEmits<{
  'seed-builtin': [];
  notice: [message: string];
  error: [message: string];
}>();

const { t } = useI18n();
const workTagsStore = useWorkTagsStore();

const selectedNamespaces = ref<Set<WorkTagNamespace>>(new Set(WORK_TAG_NAMESPACES));
const runningPreview = ref(false);
const runningExecute = ref(false);
const clearing = ref(false);
const confirmingClear = ref(false);
const clearIncludeRejected = ref(false);
const preview = ref<AutoTagPreviewResult | null>(null);
const previewStale = ref(false);
const executeResult = ref<AutoTagExecuteResult | null>(null);

function toggleNamespace(ns: WorkTagNamespace) {
  const next = new Set(selectedNamespaces.value);
  if (next.has(ns)) {
    next.delete(ns);
  } else {
    next.add(ns);
  }
  selectedNamespaces.value = next;
  if (preview.value) {
    previewStale.value = true;
  }
}

function tagDefinition(tagId: number) {
  return workTagsStore.byId.get(tagId);
}

function primaryOverrideForTag(tagId: number): WorkTagAliasSummary | undefined {
  const def = tagDefinition(tagId);
  if (!def) return undefined;
  return def.aliases.find((alias) => alias.normalizedAlias === def.normalizedName);
}

function isPrimaryRuleDisabled(tagId: number): boolean {
  const override = primaryOverrideForTag(tagId);
  return override !== undefined && (override.isEnabled === false || override.matchMode === 'search_only');
}

function secondaryAliasesForTag(tagId: number): WorkTagAliasSummary[] {
  const def = tagDefinition(tagId);
  if (!def) return [];
  return def.aliases.filter((alias) => alias.normalizedAlias !== def.normalizedName);
}

function currentScopePayload() {
  const nsList = [...selectedNamespaces.value];
  return nsList.length === WORK_TAG_NAMESPACES.length ? {} : { namespaces: nsList };
}

async function handlePreview() {
  runningPreview.value = true;
  executeResult.value = null;
  try {
    preview.value = await previewAutoTagWorks(currentScopePayload());
    previewStale.value = false;
  } catch (error) {
    emit('error', error instanceof Error ? error.message : t('workTags.actionError'));
  } finally {
    runningPreview.value = false;
  }
}

async function handleExecute() {
  if (previewStale.value) return;
  runningExecute.value = true;
  try {
    const result = await executeAutoTagWorks(currentScopePayload());
    executeResult.value = result;
    workTagsStore.generation += 1;
    await workTagsStore.ensureLoaded(true);
    // Refresh preview so remaining counts reflect the completed write
    preview.value = await previewAutoTagWorks(currentScopePayload());
    previewStale.value = false;
    emit(
      'notice',
      t('workTagsManage.executeDoneSummary', {
        inserted: result.insertedCount,
        works: result.worksUpdated,
        active: result.skippedAlreadyActive,
        rejected: result.skippedRejected,
        ms: result.elapsedMs
      })
    );
  } catch (error) {
    emit('error', error instanceof Error ? error.message : t('workTags.actionError'));
  } finally {
    runningExecute.value = false;
  }
}

async function handleQuickTogglePrimary(tagId: number) {
  const def = tagDefinition(tagId);
  if (!def) return;
  try {
    const existing = primaryOverrideForTag(tagId);
    if (existing) {
      const currentlyDisabled = existing.isEnabled === false || existing.matchMode === 'search_only';
      const nextEnabled = currentlyDisabled;
      const nextMode = currentlyDisabled && existing.matchMode === 'search_only' ? 'auto' : existing.matchMode ?? 'auto';
      await workTagsStore.updateAlias(tagId, existing.id, { isEnabled: nextEnabled, matchMode: nextMode });
    } else {
      await workTagsStore.updateDefinition(tagId, {
        addAliases: [{ alias: def.displayName, matchMode: 'auto', isEnabled: false }]
      });
    }
    if (preview.value) {
      previewStale.value = true;
    }
    emit('notice', t('workTagsManage.aliasUpdatedHintRerun'));
  } catch (error) {
    emit('error', error instanceof Error ? error.message : t('workTags.actionError'));
  }
}

async function handleQuickToggleAlias(tagId: number, alias: WorkTagAliasSummary) {
  try {
    await workTagsStore.updateAlias(tagId, alias.id, { isEnabled: alias.isEnabled === false });
    if (preview.value) {
      previewStale.value = true;
    }
    emit('notice', t('workTagsManage.aliasUpdatedHintRerun'));
  } catch (error) {
    emit('error', error instanceof Error ? error.message : t('workTags.actionError'));
  }
}

async function handleClearAutoTags() {
  clearing.value = true;
  try {
    const res = await clearAutoTaggedWorks({ scope: 'all', includeRejected: clearIncludeRejected.value });
    confirmingClear.value = false;
    preview.value = null;
    previewStale.value = false;
    executeResult.value = null;
    workTagsStore.generation += 1;
    await workTagsStore.ensureLoaded(true);
    emit('notice', t('workTagsManage.clearDoneNotice', { count: res.deletedCount }));
  } catch (error) {
    emit('error', error instanceof Error ? error.message : t('workTags.actionError'));
  } finally {
    clearing.value = false;
  }
}
</script>

<style scoped>
.auto-tag {
  display: grid;
  gap: 1rem;
}

.auto-tag__callout {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.95rem 1.1rem;
  border: 1px solid var(--accent);
  border-radius: 0.95rem;
  background: var(--accent-soft);
}

.auto-tag__card {
  display: grid;
  gap: 0.75rem;
  padding: 1rem 1.1rem;
  border: 1px solid var(--border);
  border-radius: 0.95rem;
  background: var(--surface);
}

.auto-tag__scope-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.75rem;
}

.auto-tag__label {
  font-size: 0.82rem;
  font-weight: 700;
  color: var(--muted);
}

.auto-tag__checks {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
}

.auto-tag__check {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  font-size: 0.84rem;
  cursor: pointer;
}

.auto-tag__subtext {
  margin: 0;
  font-size: 0.82rem;
  color: var(--muted);
}

.auto-tag__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.6rem;
}

.auto-tag__btn {
  padding: 0.45rem 0.95rem;
  font-size: 0.84rem;
  border-radius: 0.65rem;
}

.auto-tag__stale {
  margin: 0;
  padding: 0.5rem 0.75rem;
  border-radius: 0.65rem;
  border: 1px solid var(--accent);
  background: var(--accent-soft);
  color: var(--text);
  font-size: 0.8rem;
  font-weight: 600;
}

.quick-alias-chip--primary {
  border-color: var(--accent);
  font-weight: 600;
}

.auto-tag__receipt {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.6rem;
  padding: 0.8rem 1rem;
  border: 1px solid var(--accent);
  border-radius: 0.85rem;
  background: var(--accent-soft);
  font-size: 0.86rem;
}

.auto-tag__kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(8.5rem, 1fr));
  gap: 0.65rem;
}

.kpi-box {
  display: grid;
  gap: 0.2rem;
  padding: 0.75rem 0.9rem;
  border: 1px solid var(--border);
  border-radius: 0.85rem;
  background: var(--surface);
}

.kpi-box--accent {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.kpi-box__label {
  font-size: 0.74rem;
  color: var(--muted);
}

.kpi-box__value {
  font-size: 1.25rem;
  font-weight: 700;
}

.auto-tag__ns-summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  font-size: 0.8rem;
}

.auto-tag__ns-chip {
  padding: 0.2rem 0.6rem;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  font-weight: 600;
}

.auto-tag__elapsed {
  margin-left: auto;
  color: var(--muted);
}

.auto-tag__section-title {
  margin: 0;
  font-size: 0.95rem;
  font-weight: 700;
}

.auto-tag__breakdown-list {
  display: grid;
  gap: 0.6rem;
}

.breakdown-row {
  display: grid;
  gap: 0.45rem;
  padding: 0.7rem 0.85rem;
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  background: var(--surface-alt);
}

.breakdown-row__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.breakdown-row__title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
  font-size: 0.88rem;
}

.breakdown-ns {
  font-size: 0.72rem;
  font-weight: 700;
  padding: 0.1rem 0.45rem;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface);
}

.breakdown-count {
  font-size: 0.78rem;
  color: var(--accent);
  font-weight: 600;
}

.breakdown-row__aliases {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
}

.quick-alias-chip {
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.14rem 0.5rem;
  background: var(--surface);
  color: var(--text);
  font-size: 0.72rem;
  cursor: pointer;
}

.quick-alias-chip--disabled {
  opacity: 0.5;
  text-decoration: line-through;
}

.quick-alias-chip__mode {
  color: var(--muted);
}

.breakdown-row__samples {
  margin: 0;
  padding-left: 1.15rem;
  display: grid;
  gap: 0.2rem;
  font-size: 0.78rem;
  color: var(--muted);
}

.sample-creator {
  font-weight: 600;
  color: var(--text);
  margin-right: 0.4rem;
}

.sample-term {
  margin-left: 0.45rem;
  color: var(--accent);
  font-size: 0.72rem;
}

.work-sample-list {
  display: grid;
  gap: 0.5rem;
}

.work-sample-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.55rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: 0.7rem;
  background: var(--surface-alt);
}

.work-sample-row__titles {
  display: grid;
  gap: 0.15rem;
  font-size: 0.82rem;
}

.work-sample-row__meta {
  font-size: 0.74rem;
  color: var(--muted);
}

.work-sample-row__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
}

.work-sample-chip {
  padding: 0.15rem 0.5rem;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface);
  font-size: 0.74rem;
  font-weight: 600;
}

.auto-tag__maintenance {
  border: 1px solid var(--border);
  border-radius: 0.9rem;
  padding: 0.75rem 1rem;
  background: var(--surface-alt);
}

.auto-tag__maintenance-summary {
  cursor: pointer;
  font-size: 0.84rem;
  font-weight: 600;
  color: var(--muted);
}

.auto-tag__maintenance-body {
  display: grid;
  gap: 0.7rem;
  margin-top: 0.75rem;
}

.btn-danger {
  border: 1px solid var(--status-danger-border);
  background: var(--status-danger-strong);
  color: #fff;
  font-weight: 600;
  cursor: pointer;
}
</style>
