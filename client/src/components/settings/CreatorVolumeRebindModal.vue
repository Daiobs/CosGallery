<template>
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
    role="dialog"
    aria-modal="true"
    :aria-label="t('storageVolumes.creatorRebindModal.title')"
    data-test="creator-rebind-modal"
    @click.self="emit('close')"
  >
    <div class="card w-full max-w-[40rem] max-h-[88vh] overflow-y-auto grid gap-4 p-6 bg-surface">
      <div class="flex items-start justify-between gap-4">
        <div>
          <h3 class="m-0 text-[1.12rem] font-semibold">
            {{ t('storageVolumes.creatorRebindModal.title') }}
          </h3>
          <p class="m-0 mt-1 text-[0.86rem] text-muted">
            {{ t('storageVolumes.creatorRebindModal.description') }}
          </p>
        </div>
        <button
          type="button"
          class="inline-flex h-8 w-8 items-center justify-center rounded-full border border-border bg-transparent text-muted cursor-pointer hover:text-text"
          :disabled="busy"
          :aria-label="t('storageVolumes.creatorRebindModal.cancel')"
          @click="emit('close')"
        >
          ×
        </button>
      </div>

      <div class="rounded-[0.85rem] border border-border bg-surface-alt px-3.5 py-2.5 text-[0.86rem] grid gap-1">
        <strong>{{ candidate.ownerFolderPath || candidate.folderName }}</strong>
        <span class="text-muted">
          {{ candidate.ownerVolumeDisplayName }} → {{ candidate.targetVolumeDisplayNames[0] }}
        </span>
      </div>

      <p
        v-if="error"
        class="m-0 rounded-[0.85rem] border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] px-3.5 py-2.5 text-[0.85rem] text-[var(--status-danger-text)]"
        role="alert"
        data-test="creator-rebind-error"
      >
        {{ error }}
      </p>

      <label
        v-if="candidate.kind === 'REBIND_CANDIDATE_SOURCE_OFFLINE' || preflight?.requiresSourceOfflineConfirmation"
        class="flex items-start gap-2.5 rounded-[0.85rem] border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-3 text-[0.84rem] cursor-pointer"
      >
        <input
          v-model="confirmSourceOffline"
          type="checkbox"
          class="mt-0.5"
          :disabled="busy"
          data-test="creator-rebind-offline-confirm"
        />
        <span>{{ t('storageVolumes.creatorRebindModal.sourceOfflineConfirm') }}</span>
      </label>

      <div
        v-if="preflight"
        class="rounded-[0.9rem] border p-3.5 grid gap-2 text-[0.84rem]"
        :class="preflight.canCommit ? 'border-[rgba(var(--accent-rgb),0.3)] bg-[rgba(var(--accent-rgb),0.06)]' : 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)]'"
        data-test="creator-rebind-preflight-result"
      >
        <p class="m-0 font-medium">
          {{
            t('storageVolumes.creatorRebindModal.sampleSummary', {
              matched: preflight.summary.matchedImageCount,
              sampled: preflight.summary.sampledImageCount,
              total: preflight.summary.affectedImageCount,
              drift: preflight.summary.mtimeDriftCount
            })
          }}
        </p>
        <ul v-if="preflight.blockers.length" class="m-0 pl-5 text-[var(--status-danger-text)] grid gap-1">
          <li v-for="(blocker, idx) in preflight.blockers" :key="idx">{{ blocker.message }}</li>
        </ul>
        <ul v-if="preflight.warnings.length" class="m-0 pl-5 text-[#9f6a00] grid gap-1">
          <li v-for="(warning, idx) in preflight.warnings" :key="idx">{{ warning }}</li>
        </ul>
      </div>

      <div class="flex flex-wrap items-center justify-end gap-2.5 pt-2 border-t border-border">
        <button
          type="button"
          class="inline-flex min-h-9 items-center justify-center rounded-[0.8rem] border border-border bg-transparent px-4 text-[0.86rem] font-semibold text-text cursor-pointer"
          :disabled="busy"
          @click="emit('close')"
        >
          {{ t('storageVolumes.creatorRebindModal.cancel') }}
        </button>
        <button
          type="button"
          class="inline-flex min-h-9 items-center justify-center rounded-[0.8rem] border border-border bg-surface-alt px-4 text-[0.86rem] font-semibold text-text cursor-pointer disabled:opacity-50"
          :disabled="busy"
          data-test="creator-rebind-preflight-button"
          @click="runPreflight"
        >
          {{ t('storageVolumes.creatorRebindModal.preflight') }}
        </button>
        <button
          type="button"
          class="btn-primary min-h-9 px-4 text-[0.86rem]"
          :disabled="busy || !preflight?.canCommit || !preflight.planDigest || (preflight.requiresSourceOfflineConfirmation && !confirmSourceOffline)"
          data-test="creator-rebind-commit-button"
          @click="runCommit"
        >
          {{ t('storageVolumes.creatorRebindModal.commit') }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  commitCreatorVolumeRebind,
  preflightCreatorVolumeRebind,
  type CreatorVolumeRebindCommitResponse,
  type CreatorVolumeRebindPreflightResponse,
  type RebindCandidateItem
} from '../../api/storage-volumes';

const props = defineProps<{
  candidate: RebindCandidateItem;
}>();

const emit = defineEmits<{
  close: [];
  committed: [result: CreatorVolumeRebindCommitResponse];
}>();

const { t } = useI18n();
const busy = ref(false);
const error = ref('');
const confirmSourceOffline = ref(false);
const preflight = ref<CreatorVolumeRebindPreflightResponse | null>(null);

async function runPreflight() {
  if (busy.value || props.candidate.ownerFolderId == null || props.candidate.targetVolumeIds.length === 0) return;
  busy.value = true;
  error.value = '';
  try {
    preflight.value = await preflightCreatorVolumeRebind({
      creatorFolderId: props.candidate.ownerFolderId,
      toVolumeId: props.candidate.targetVolumeIds[0]!
    });
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Creator rebind preflight failed';
  } finally {
    busy.value = false;
  }
}

async function runCommit() {
  if (
    busy.value ||
    !preflight.value?.canCommit ||
    !preflight.value.planDigest ||
    (preflight.value.requiresSourceOfflineConfirmation && !confirmSourceOffline.value)
  ) {
    return;
  }
  busy.value = true;
  error.value = '';
  try {
    const result = await commitCreatorVolumeRebind({
      creatorFolderId: preflight.value.creatorFolderId,
      toVolumeId: preflight.value.toVolumeId,
      planDigest: preflight.value.planDigest,
      confirmSourceOffline: confirmSourceOffline.value
    });
    emit('committed', result);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Creator rebind commit failed';
  } finally {
    busy.value = false;
  }
}
</script>
