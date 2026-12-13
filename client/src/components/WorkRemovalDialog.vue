<template>
  <div
    class="fixed inset-0 z-60 flex items-center justify-center bg-black/55 p-6"
    @click.self="close"
  >
    <section
      role="dialog"
      aria-modal="true"
      aria-labelledby="work-removal-title"
      aria-describedby="work-removal-description"
      v-dialog-focus="{ close, locked: executing }"
      class="max-h-[85vh] w-[min(100%,42rem)] overflow-auto rounded-xl border border-border bg-surface p-6"
    >
      <h2 id="work-removal-title">{{ t(`workRemoval.${mode}.title`) }}</h2>
      <p id="work-removal-description">{{ t(`workRemoval.${mode}.message`) }}</p>
      <p v-if="loading" role="status">{{ t('workRemoval.loading') }}</p>
      <template v-if="preview">
        <h3>{{ preview.work.title }}</h3>
        <p>
          {{
            t('workRemoval.scope', {
              copies: preview.localCopies.length,
              files: preview.fileCount,
            })
          }}
        </p>
        <ul>
          <li
            v-for="copy in preview.localCopies"
            :key="copy.id"
            class="mb-3 break-words"
          >
            <strong>{{ copy.directoryName }}</strong
            ><br />{{ copy.path }}<br />
            {{ copy.imageCount }}P · {{ copy.videoCount }}V ·
            {{ t('workRemoval.files', { count: copy.fileCount }) }}
          </li>
        </ul>
        <p v-for="blocker in preview.blockers" :key="blocker" role="alert">
          {{ blocker }}
        </p>
        <div
          v-if="preview.warnings?.length"
          data-test="work-removal-warnings"
          role="status"
          class="mt-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
        >
          <p v-for="warning in preview.warnings" :key="warning" class="m-0">
            {{ warning }}
          </p>
        </div>
        <div
          v-if="requiresExpandedScope"
          data-test="work-removal-expanded-scope"
          class="mt-3 rounded-lg border border-rose-500/50 bg-rose-500/10 p-3 text-sm"
        >
          <p class="m-0 font-semibold">
            {{ t('workRemoval.expandedScope.title') }}
          </p>
          <p class="mt-1 mb-2">
            {{
              t('workRemoval.expandedScope.summary', {
                added: expandedAddedFiles.length,
                modified: expandedModifiedFiles.length,
              })
            }}
          </p>
          <ul
            v-if="visibleExpandedEntries.length"
            data-test="work-removal-expanded-scope-list"
            class="my-2 max-h-40 list-disc overflow-auto pl-5 text-xs"
          >
            <li
              v-for="entry in visibleExpandedEntries"
              :key="`${entry.kind}:${entry.relativePath}`"
              class="break-all"
            >
              <strong>{{
                t(
                  entry.kind === 'added'
                    ? 'workRemoval.expandedScope.addedLabel'
                    : 'workRemoval.expandedScope.modifiedLabel',
                )
              }}</strong>
              · {{ entry.relativePath }}
            </li>
          </ul>
          <p v-if="hiddenExpandedCount > 0" class="my-1 text-xs opacity-80">
            {{
              t('workRemoval.expandedScope.more', {
                count: hiddenExpandedCount,
              })
            }}
          </p>
          <label class="mt-2 flex cursor-pointer items-start gap-2">
            <input
              v-model="expandedScopeConfirmed"
              data-test="confirm-expanded-scope-checkbox"
              type="checkbox"
              :disabled="
                executing ||
                invalidated ||
                unavailable ||
                Boolean(result) ||
                !preview.canExecute
              "
              class="mt-0.5"
            />
            <span>{{ t('workRemoval.expandedScope.checkbox') }}</span>
          </label>
        </div>
      </template>
      <p v-if="error" role="alert" class="text-[#b42318]">{{ error }}</p>
      <div v-if="result" role="status" class="grid gap-1 text-sm" data-test="work-removal-result-status">
        <p class="m-0">
          {{ t(workRemovalStatusKey(result)) }}
          <span v-if="result.operationId" class="ml-1 font-mono text-xs opacity-75" data-test="work-removal-operation-id">#{{ result.operationId }}</span>
        </p>
        <p v-if="result.message" class="m-0 text-xs opacity-85" data-test="work-removal-result-message">{{ result.message }}</p>
      </div>
      <div class="mt-4 flex flex-wrap justify-end gap-3">
        <button class="removal-button removal-neutral" type="button" :disabled="executing" @click="close">
          {{ t(result ? 'common.close' : 'common.cancel') }}
        </button>
        <button
          v-if="!result && !loading && (!preview || invalidated)"
          class="removal-button removal-neutral"
          type="button"
          data-test="refresh-work-removal-preview"
          :disabled="executing || (unavailable && !canRefreshUnavailable)"
          @click="handleRefreshClick"
        >
          {{ t('workRemoval.refreshPreview') }}
        </button>
        <button
          v-if="!result"
          type="button"
          class="removal-button"
          data-test="confirm-work-removal"
          :class="mode === 'restore' ? 'removal-neutral' : 'removal-danger'"
          :disabled="
            loading ||
            executing ||
            invalidated ||
            unavailable ||
            !preview?.canExecute ||
            (requiresExpandedScope && !expandedScopeConfirmed)
          "
          @click="execute"
        >
          {{
            t(
              executing
                ? 'workRemoval.processing'
                : `workRemoval.${mode}.confirm`,
            )
          }}
        </button>
      </div>
    </section>
  </div>
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { vAdmissionDialog as vDialogFocus } from '../utils/admission-dialog';
import { RequestError } from '../api/http';
import { workRemovalStatusKey } from '../utils/work-removal-status';
import {
  executeWorkRemoval,
  previewWorkRemoval,
  type WorkRemovalMode,
  type WorkRemovalPreview,
  type WorkRemovalResult,
} from '../api/work-removal';
const props = defineProps<{
  workId: number;
  creatorId: number;
  mode: WorkRemovalMode;
  revision?: string;
  revisionScope?: 'all' | 'creator';
  unavailable?: boolean;
  canRefreshUnavailable?: boolean;
  refreshNonce?: number;
}>();
const emit = defineEmits<{
  close: [];
  changed: [result: WorkRemovalResult];
  stale: [];
  refresh: [];
}>();
const { t } = useI18n();
const preview = ref<WorkRemovalPreview | null>(null),
  result = ref<WorkRemovalResult | null>(null);
const loading = ref(false),
  executing = ref(false),
  invalidated = ref(false),
  expandedScopeConfirmed = ref(false),
  error = ref('');
const MAX_VISIBLE_EXPANDED_FILES = 20;
const requiresExpandedScope = computed(
  () =>
    preview.value?.mode === 'permanent' &&
    preview.value?.requiresExpandedScopeConfirmation === true,
);
const expandedAddedFiles = computed(
  () => preview.value?.snapshotDrift?.addedFiles ?? [],
);
const expandedModifiedFiles = computed(
  () => preview.value?.snapshotDrift?.modifiedFiles ?? [],
);
const allExpandedEntries = computed(() => [
  ...expandedAddedFiles.value.map((file) => ({
    kind: 'added' as const,
    relativePath: file.relativePath,
  })),
  ...expandedModifiedFiles.value.map((file) => ({
    kind: 'modified' as const,
    relativePath: file.relativePath,
  })),
]);
const visibleExpandedEntries = computed(() =>
  allExpandedEntries.value.slice(0, MAX_VISIBLE_EXPANDED_FILES),
);
const hiddenExpandedCount = computed(() =>
  Math.max(0, allExpandedEntries.value.length - MAX_VISIBLE_EXPANDED_FILES),
);
let generation = 0;
function close() {
  if (!executing.value) emit('close');
}
function handleRefreshClick() {
  if (executing.value) return;
  if (props.unavailable) {
    if (props.canRefreshUnavailable) {
      emit('refresh');
    }
    return;
  }
  void load();
}
async function load() {
  expandedScopeConfirmed.value = false;
  if (props.unavailable) return;
  const token = ++generation;
  preview.value = null;
  result.value = null;
  invalidated.value = false;
  expandedScopeConfirmed.value = false;
  error.value = '';
  loading.value = true;
  try {
    const next = await previewWorkRemoval(
      props.workId,
      props.mode,
      props.revision,
      props.revisionScope,
    );
    if (token !== generation) return;
    if (
      next.work.id !== props.workId ||
      next.work.creatorId !== props.creatorId ||
      next.mode !== props.mode
    )
      throw new Error(t('workRemoval.scopeChanged'));
    preview.value = next;
  } catch (cause) {
    if (token !== generation) return;
    error.value =
      cause instanceof Error ? cause.message : t('workRemoval.failed');
    if (cause instanceof RequestError && cause.status === 409) emit('stale');
  } finally {
    if (token === generation) loading.value = false;
  }
}
async function execute() {
  const target = preview.value;
  if (
    !target?.canExecute ||
    executing.value ||
    invalidated.value ||
    props.unavailable ||
    (requiresExpandedScope.value && !expandedScopeConfirmed.value)
  )
    return;
  executing.value = true;
  error.value = '';
  try {
    const next = requiresExpandedScope.value
      ? await executeWorkRemoval(target.work.id, target.previewToken, {
          confirmExpandedScope: true,
        })
      : await executeWorkRemoval(target.work.id, target.previewToken);
    result.value = next;
    emit('changed', next);
  } catch (cause) {
    // A failed/uncertain execution is never retried with the old confirmation.
    invalidated.value = true;
    expandedScopeConfirmed.value = false;
    error.value =
      cause instanceof Error ? cause.message : t('workRemoval.failed');
    if (cause instanceof RequestError && cause.status === 409) emit('stale');
  } finally {
    executing.value = false;
  }
}
watch(
  () => [
    props.workId,
    props.creatorId,
    props.mode,
    props.revision,
    props.revisionScope,
    props.refreshNonce,
  ],
  load,
  { immediate: true },
);
watch(
  () => props.unavailable,
  (unavailable) => {
    if (unavailable && !executing.value) {
      ++generation;
      loading.value = false;
      invalidated.value = true;
      expandedScopeConfirmed.value = false;
      if (!error.value) {
        error.value = t('workRemoval.scopeChanged');
      }
    }
  },
);
onBeforeUnmount(() => {
  ++generation;
});
</script>
