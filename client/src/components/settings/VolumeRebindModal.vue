<template>
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
    role="dialog"
    aria-modal="true"
    :aria-label="mode === 'batch' ? t('storageVolumes.rebindModal.batchTitle') : t('storageVolumes.rebindModal.title')"
    data-test="volume-rebind-modal"
    @click.self="emit('close')"
  >
    <div class="card w-full max-w-[42rem] max-h-[88vh] overflow-y-auto grid gap-4 p-6 bg-surface">
      <div class="flex items-start justify-between gap-4">
        <div>
          <h3 class="m-0 text-[1.12rem] font-semibold">
            {{ mode === 'batch' ? t('storageVolumes.rebindModal.batchTitle') : t('storageVolumes.rebindModal.title') }}
          </h3>
          <p class="m-0 mt-1 text-[0.86rem] text-muted">
            {{ t('storageVolumes.rebindModal.description') }}
          </p>
        </div>
        <button
          type="button"
          class="inline-flex h-8 w-8 items-center justify-center rounded-full border border-border bg-transparent text-muted cursor-pointer hover:text-text"
          :disabled="busy"
          :aria-label="t('storageVolumes.rebindModal.cancel')"
          @click="emit('close')"
        >
          ×
        </button>
      </div>

      <p
        v-if="error"
        class="m-0 rounded-[0.85rem] border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] px-3.5 py-2.5 text-[0.85rem] text-[var(--status-danger-text)]"
        role="alert"
        data-test="volume-rebind-error"
      >
        {{ error }}
      </p>

      <!-- Single Volume Mode -->
      <div v-if="mode === 'single' && volume" class="grid gap-3">
        <div class="rounded-[0.85rem] border border-border bg-surface-alt px-3.5 py-2.5 text-[0.84rem]">
          <strong>{{ volume.displayName }}</strong>
          <span class="ml-2 text-muted font-mono">{{ volume.rootLabel }}</span>
        </div>

        <label class="grid gap-1.5 text-[0.84rem]">
          <span class="font-semibold">{{ t('storageVolumes.rebindModal.nextRootPath') }}</span>
          <input
            v-model="singleNextRoot"
            class="h-10 rounded-[0.75rem] border border-border bg-surface-alt px-3 text-[0.9rem] text-text"
            type="text"
            placeholder="H:\LibraryA"
            :disabled="busy"
            data-test="rebind-next-root-input"
            @input="resetSinglePreflight()"
          />
        </label>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label class="grid gap-1.5 text-[0.84rem]">
            <span class="font-semibold">{{ t('storageVolumes.rebindModal.nextWaitingRootPath') }}</span>
            <input
              v-model="singleNextWaiting"
              class="h-10 rounded-[0.75rem] border border-border bg-surface-alt px-3 text-[0.86rem] text-text"
              type="text"
              :disabled="busy"
              data-test="rebind-next-waiting-input"
              @input="resetSinglePreflight()"
            />
          </label>
          <label class="grid gap-1.5 text-[0.84rem]">
            <span class="font-semibold">{{ t('storageVolumes.rebindModal.nextProcessingRootPath') }}</span>
            <input
              v-model="singleNextProcessing"
              class="h-10 rounded-[0.75rem] border border-border bg-surface-alt px-3 text-[0.86rem] text-text"
              type="text"
              :disabled="busy"
              data-test="rebind-next-processing-input"
              @input="resetSinglePreflight()"
            />
          </label>
        </div>

        <div
          v-if="singlePreflight"
          class="rounded-[0.9rem] border p-3.5 grid gap-2 text-[0.84rem]"
          :class="singlePreflight.canCommit ? 'border-[rgba(var(--accent-rgb),0.3)] bg-[rgba(var(--accent-rgb),0.06)]' : 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)]'"
          data-test="volume-rebind-preflight-result"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <strong>{{ singlePreflight.oldRootLabel }} → {{ singlePreflight.newRootLabel }}</strong>
            <span class="rounded-full border border-border bg-surface px-2.5 py-0.5 text-[0.74rem] font-semibold">
              {{ t('storageVolumes.rebindModal.proofLevel') }}: {{ singlePreflight.proofLevel }}
            </span>
          </div>
          <p v-if="singlePreflight.nextWaitingRootLabel" class="m-0 text-[0.8rem] text-muted">
            {{ t('storageVolumes.rebindModal.nextWaitingRootPath') }}: <span class="font-mono">{{ singlePreflight.nextWaitingRootLabel }}</span>
          </p>
          <p v-if="singlePreflight.nextProcessingRootLabel" class="m-0 text-[0.8rem] text-muted">
            {{ t('storageVolumes.rebindModal.nextProcessingRootPath') }}: <span class="font-mono">{{ singlePreflight.nextProcessingRootLabel }}</span>
          </p>
          <p class="m-0 text-muted">{{ t('storageVolumes.rebindModal.zeroImageWrites') }}</p>
          <ul v-if="singlePreflight.blockers.length" class="m-0 pl-5 text-[var(--status-danger-text)] grid gap-1">
            <li v-for="(blocker, idx) in singlePreflight.blockers" :key="idx">{{ blocker.message }}</li>
          </ul>
          <ul v-if="singlePreflight.warnings.length" class="m-0 pl-5 text-[#9f6a00] grid gap-1">
            <li v-for="(warning, idx) in singlePreflight.warnings" :key="idx">{{ warning }}</li>
          </ul>
        </div>

        <label
          v-if="singlePreflight?.canRetryWithPendingDeletionRecovery || allowPendingDeletionRecovery"
          class="flex items-start gap-2 rounded-[0.85rem] border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3.5 py-2.5 text-[0.82rem] font-medium cursor-pointer"
        >
          <input
            v-model="allowPendingDeletionRecovery"
            type="checkbox"
            class="mt-0.5"
            :disabled="busy"
            data-test="rebind-allow-pending-recovery-checkbox"
            @change="singlePreflight = null"
          />
          <span>{{ t('storageVolumes.rebindModal.allowPendingDeletionRecovery') }}</span>
        </label>
      </div>

      <!-- Batch Swap Mode -->
      <div v-else-if="mode === 'batch'" class="grid gap-3">
        <div
          v-for="row in batchEntries"
          :key="row.volumeId"
          class="rounded-[0.85rem] border border-border bg-surface-alt p-3 grid gap-2"
        >
          <div class="flex items-center justify-between gap-2 text-[0.84rem]">
            <strong>{{ row.displayName }}</strong>
            <span class="font-mono text-muted">{{ row.currentLabel }}</span>
          </div>
          <input
            v-model="row.nextRootPath"
            class="h-10 rounded-[0.75rem] border border-border bg-surface px-3 text-[0.88rem] text-text"
            type="text"
            :placeholder="t('storageVolumes.rebindModal.nextRootPath')"
            :disabled="busy"
            :data-test="`batch-rebind-input-${row.volumeId}`"
            @input="batchPreflight = null"
          />
        </div>

        <div
          v-if="batchPreflight"
          class="rounded-[0.9rem] border p-3.5 grid gap-2 text-[0.84rem]"
          :class="batchPreflight.canCommit ? 'border-[rgba(var(--accent-rgb),0.3)] bg-[rgba(var(--accent-rgb),0.06)]' : 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)]'"
          data-test="batch-rebind-preflight-result"
        >
          <p class="m-0 text-muted">{{ t('storageVolumes.rebindModal.zeroImageWrites') }}</p>
          <ul v-if="batchPreflight.blockers.length" class="m-0 pl-5 text-[var(--status-danger-text)] grid gap-1">
            <li v-for="(blocker, idx) in batchPreflight.blockers" :key="idx">{{ blocker.message }}</li>
          </ul>
          <div v-for="entry in batchPreflight.items" :key="entry.volumeId" class="text-[0.82rem]">
            <strong>{{ entry.volumeDisplayName }}</strong>: {{ entry.oldRootLabel }} → {{ entry.newRootLabel }}
            <span class="ml-1 text-muted">({{ t('storageVolumes.rebindModal.proofLevel') }}: {{ entry.proofLevel }})</span>
          </div>
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-end gap-2.5 pt-2 border-t border-border">
        <button
          type="button"
          class="inline-flex min-h-9 items-center justify-center rounded-[0.8rem] border border-border bg-transparent px-4 text-[0.86rem] font-semibold text-text cursor-pointer"
          :disabled="busy"
          @click="emit('close')"
        >
          {{ t('storageVolumes.rebindModal.cancel') }}
        </button>
        <button
          type="button"
          class="inline-flex min-h-9 items-center justify-center rounded-[0.8rem] border border-border bg-surface-alt px-4 text-[0.86rem] font-semibold text-text cursor-pointer disabled:opacity-50"
          :disabled="busy || !canPreflight"
          data-test="volume-rebind-preflight-button"
          @click="runPreflight"
        >
          {{ t('storageVolumes.rebindModal.preflight') }}
        </button>
        <button
          type="button"
          class="btn-primary min-h-9 px-4 text-[0.86rem]"
          :disabled="busy || !canCommit"
          data-test="volume-rebind-commit-button"
          @click="runCommit"
        >
          {{ t('storageVolumes.rebindModal.commit') }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  commitBatchVolumeRebind,
  commitVolumeRebind,
  preflightBatchVolumeRebind,
  preflightVolumeRebind,
  type AdminStorageVolumeItem,
  type BatchVolumeRebindCommitResponse,
  type BatchVolumeRebindPreflightResponse,
  type VolumeRebindCommitResponse,
  type VolumeRebindPreflightResponse
} from '../../api/storage-volumes';

const props = defineProps<{
  mode: 'single' | 'batch';
  volume?: AdminStorageVolumeItem | null;
  volumes?: AdminStorageVolumeItem[];
}>();

const emit = defineEmits<{
  close: [];
  committed: [result: VolumeRebindCommitResponse | BatchVolumeRebindCommitResponse];
}>();

const { t } = useI18n();
const busy = ref(false);
const error = ref('');

const singleNextRoot = ref('');
const singleNextWaiting = ref('');
const singleNextProcessing = ref('');
const allowPendingDeletionRecovery = ref(false);
const singlePreflight = ref<VolumeRebindPreflightResponse | null>(null);

function resetSinglePreflight() {
  singlePreflight.value = null;
  allowPendingDeletionRecovery.value = false;
}

watch(
  () => [props.mode, props.volume?.id] as const,
  () => {
    singleNextRoot.value = '';
    singleNextWaiting.value = '';
    singleNextProcessing.value = '';
    resetSinglePreflight();
    batchPreflight.value = null;
    error.value = '';
  }
);

function buildSingleRebindPathsPayload() {
  const waiting = singleNextWaiting.value.trim();
  const processing = singleNextProcessing.value.trim();
  return {
    newRootPath: singleNextRoot.value.trim(),
    ...(waiting ? { waitingRootPath: waiting } : {}),
    ...(processing ? { processingRootPath: processing } : {}),
    ...(allowPendingDeletionRecovery.value ? { allowPendingDeletionRecovery: true } : {})
  };
}

const batchEntries = reactive(
  (props.volumes ?? []).map((vol) => ({
    volumeId: vol.id,
    displayName: vol.displayName,
    currentLabel: vol.rootLabel,
    nextRootPath: ''
  }))
);
const batchPreflight = ref<BatchVolumeRebindPreflightResponse | null>(null);

const canPreflight = computed(() => {
  if (props.mode === 'single') {
    return Boolean(props.volume && singleNextRoot.value.trim().length > 0);
  }
  return batchEntries.filter((entry) => entry.nextRootPath.trim().length > 0).length >= 2;
});

const canCommit = computed(() => {
  if (props.mode === 'single') {
    return Boolean(singlePreflight.value?.canCommit && singlePreflight.value.planDigest);
  }
  return Boolean(batchPreflight.value?.canCommit && batchPreflight.value.batchPlanDigest);
});

async function runPreflight() {
  if (!canPreflight.value || busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    if (props.mode === 'single' && props.volume) {
      singlePreflight.value = await preflightVolumeRebind(
        props.volume.id,
        buildSingleRebindPathsPayload()
      );
    } else {
      const mappings = batchEntries
        .filter((entry) => entry.nextRootPath.trim().length > 0)
        .map((entry) => ({
          volumeId: entry.volumeId,
          newRootPath: entry.nextRootPath.trim()
        }));
      batchPreflight.value = await preflightBatchVolumeRebind(mappings);
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Preflight failed';
  } finally {
    busy.value = false;
  }
}

async function runCommit() {
  if (!canCommit.value || busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    if (props.mode === 'single' && props.volume && singlePreflight.value?.planDigest) {
      const committed = await commitVolumeRebind(props.volume.id, {
        ...buildSingleRebindPathsPayload(),
        planDigest: singlePreflight.value.planDigest
      });
      emit('committed', committed);
    } else if (batchPreflight.value?.batchPlanDigest) {
      const mappings = batchEntries
        .filter((entry) => entry.nextRootPath.trim().length > 0)
        .map((entry) => ({
          volumeId: entry.volumeId,
          newRootPath: entry.nextRootPath.trim()
        }));
      const committed = await commitBatchVolumeRebind(mappings, batchPreflight.value.batchPlanDigest);
      emit('committed', committed);
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Rebind commit failed';
  } finally {
    busy.value = false;
  }
}
</script>
