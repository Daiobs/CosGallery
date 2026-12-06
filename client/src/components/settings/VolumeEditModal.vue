<template>
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
    role="dialog"
    aria-modal="true"
    :aria-label="t('storageVolumes.editModal.title')"
    data-test="volume-edit-modal"
    @click.self="handleClose"
    @keydown.escape.prevent="handleClose"
  >
    <form
      class="card w-full max-w-[38rem] max-h-[88vh] overflow-y-auto grid gap-4 p-6 bg-surface"
      @submit.prevent="submit"
    >
      <div class="flex items-start justify-between gap-4">
        <div>
          <h3 class="m-0 text-[1.12rem] font-semibold">{{ t('storageVolumes.editModal.title') }}</h3>
          <p class="m-0 mt-1 text-[0.86rem] text-muted">{{ t('storageVolumes.editModal.description') }}</p>
        </div>
        <button
          type="button"
          class="inline-flex h-8 w-8 items-center justify-center rounded-full border border-border bg-transparent text-muted cursor-pointer hover:text-text disabled:opacity-45"
          :disabled="busy"
          :aria-label="t('storageVolumes.editModal.cancel')"
          @click="handleClose"
        >
          ×
        </button>
      </div>

      <div class="rounded-[0.85rem] border border-border bg-surface-alt px-3.5 py-2.5 text-[0.84rem]">
        <strong>{{ volume.displayName }}</strong>
        <span class="ml-2 text-muted font-mono">{{ volume.rootLabel }}</span>
      </div>

      <p
        v-if="error"
        class="m-0 rounded-[0.85rem] border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] px-3.5 py-2.5 text-[0.85rem] text-[var(--status-danger-text)]"
        role="alert"
        data-test="volume-edit-error"
      >
        {{ error }}
      </p>

      <div class="grid gap-3.5">
        <label class="grid gap-1.5 text-[0.84rem]">
          <span class="font-semibold">{{ t('storageVolumes.editModal.displayName') }}</span>
          <input
            v-model="form.displayName"
            class="h-10 rounded-[0.75rem] border border-border bg-surface-alt px-3 text-[0.88rem] text-text"
            type="text"
            maxlength="80"
            required
            :disabled="busy"
            data-test="edit-volume-name"
          />
        </label>

        <label class="grid gap-1.5 text-[0.84rem]">
          <span class="font-semibold">{{ t('storageVolumes.editModal.accessMode') }}</span>
          <select
            v-model="form.accessMode"
            class="h-10 rounded-[0.75rem] border border-border bg-surface-alt px-3 text-[0.88rem] text-text"
            :disabled="busy"
            data-test="edit-volume-access-mode"
          >
            <option value="read_write">{{ t('storageVolumes.addForm.readWrite') }}</option>
            <option value="read_only_archive">{{ t('storageVolumes.addForm.readOnlyArchive') }}</option>
          </select>
        </label>

        <div class="grid gap-1.5 rounded-[0.85rem] border border-border bg-surface-alt/65 p-3">
          <label class="grid gap-1.5 text-[0.84rem]">
            <span class="font-semibold">{{ t('storageVolumes.editModal.waitingRootPath') }}</span>
            <span class="text-[0.78rem] text-muted" data-test="edit-volume-waiting-current">
              <template v-if="volume.waitingRootLabel">
                {{ t('storageVolumes.editModal.currentPathLabel', { label: volume.waitingRootLabel }) }}
              </template>
              <template v-else>
                {{ t('storageVolumes.editModal.currentPathUnset') }}
              </template>
            </span>
            <input
              v-model="form.waitingRootPath"
              class="h-10 rounded-[0.75rem] border border-border bg-surface px-3 text-[0.86rem] text-text disabled:opacity-50"
              type="text"
              autocomplete="off"
              :placeholder="t('storageVolumes.editModal.pathPlaceholder')"
              :disabled="busy || form.clearWaitingRoot"
              data-test="edit-volume-waiting-root"
            />
          </label>
          <label class="flex items-center gap-2 text-[0.82rem] text-muted cursor-pointer">
            <input
              v-model="form.clearWaitingRoot"
              type="checkbox"
              :disabled="busy || !volume.waitingRootConfigured"
              data-test="edit-volume-clear-waiting"
              @change="onClearWaitingToggle"
            />
            <span>{{ t('storageVolumes.editModal.clearWaitingRoot') }}</span>
          </label>
        </div>

        <div class="grid gap-1.5 rounded-[0.85rem] border border-border bg-surface-alt/65 p-3">
          <label class="grid gap-1.5 text-[0.84rem]">
            <span class="font-semibold">{{ t('storageVolumes.editModal.processingRootPath') }}</span>
            <span class="text-[0.78rem] text-muted" data-test="edit-volume-processing-current">
              <template v-if="volume.processingRootLabel">
                {{ t('storageVolumes.editModal.currentPathLabel', { label: volume.processingRootLabel }) }}
              </template>
              <template v-else>
                {{ t('storageVolumes.editModal.currentPathUnset') }}
              </template>
            </span>
            <input
              v-model="form.processingRootPath"
              class="h-10 rounded-[0.75rem] border border-border bg-surface px-3 text-[0.86rem] text-text disabled:opacity-50"
              type="text"
              autocomplete="off"
              :placeholder="t('storageVolumes.editModal.pathPlaceholder')"
              :disabled="busy || form.clearProcessingRoot"
              data-test="edit-volume-processing-root"
            />
          </label>
          <label class="flex items-center gap-2 text-[0.82rem] text-muted cursor-pointer">
            <input
              v-model="form.clearProcessingRoot"
              type="checkbox"
              :disabled="busy || !volume.processingRootConfigured"
              data-test="edit-volume-clear-processing"
              @change="onClearProcessingToggle"
            />
            <span>{{ t('storageVolumes.editModal.clearProcessingRoot') }}</span>
          </label>
        </div>

        <p class="m-0 text-[0.78rem] leading-5 text-muted">
          {{ t('storageVolumes.editModal.redactedPathHint') }}
        </p>
      </div>

      <div class="flex flex-wrap items-center justify-end gap-2.5 pt-2 border-t border-border">
        <button
          type="button"
          class="inline-flex min-h-9 items-center justify-center rounded-[0.8rem] border border-border bg-transparent px-4 text-[0.86rem] font-semibold text-text cursor-pointer disabled:opacity-45"
          :disabled="busy"
          data-test="edit-volume-cancel"
          @click="handleClose"
        >
          {{ t('storageVolumes.editModal.cancel') }}
        </button>
        <button
          type="submit"
          class="btn-primary min-h-9 px-4 text-[0.86rem]"
          :disabled="busy || !trimmedDisplayName || !hasChanges"
          data-test="edit-volume-submit"
        >
          {{ busy ? t('storageVolumes.editModal.saving') : t('storageVolumes.editModal.save') }}
        </button>
      </div>
    </form>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  updateStorageVolume,
  type AdminStorageVolumeItem,
  type UpdateStorageVolumeInput
} from '../../api/storage-volumes';

const props = defineProps<{
  volume: AdminStorageVolumeItem;
}>();

const emit = defineEmits<{
  close: [];
  saved: [volume: AdminStorageVolumeItem];
}>();

const { t } = useI18n();
const busy = ref(false);
const error = ref('');

const form = reactive({
  displayName: '',
  accessMode: 'read_write' as 'read_write' | 'read_only_archive',
  waitingRootPath: '',
  processingRootPath: '',
  clearWaitingRoot: false,
  clearProcessingRoot: false
});

function resetForm(vol: AdminStorageVolumeItem) {
  form.displayName = vol.displayName;
  form.accessMode = vol.accessMode;
  // Security: never prefill redacted waitingRootLabel / processingRootLabel into path inputs.
  form.waitingRootPath = '';
  form.processingRootPath = '';
  form.clearWaitingRoot = false;
  form.clearProcessingRoot = false;
  error.value = '';
}

watch(
  () => props.volume.id,
  () => {
    resetForm(props.volume);
  },
  { immediate: true }
);

const trimmedDisplayName = computed(() => form.displayName.trim());

const pendingPatch = computed<UpdateStorageVolumeInput>(() => {
  const patch: UpdateStorageVolumeInput = {};
  if (trimmedDisplayName.value && trimmedDisplayName.value !== props.volume.displayName) {
    patch.displayName = trimmedDisplayName.value;
  }
  if (form.accessMode !== props.volume.accessMode) {
    patch.accessMode = form.accessMode;
  }
  if (form.clearWaitingRoot) {
    patch.waitingRootPath = null;
  } else if (form.waitingRootPath.trim()) {
    patch.waitingRootPath = form.waitingRootPath.trim();
  }
  if (form.clearProcessingRoot) {
    patch.processingRootPath = null;
  } else if (form.processingRootPath.trim()) {
    patch.processingRootPath = form.processingRootPath.trim();
  }
  return patch;
});

const hasChanges = computed(() => Object.keys(pendingPatch.value).length > 0);

function onClearWaitingToggle() {
  if (form.clearWaitingRoot) {
    form.waitingRootPath = '';
  }
}

function onClearProcessingToggle() {
  if (form.clearProcessingRoot) {
    form.processingRootPath = '';
  }
}

function handleClose() {
  if (!busy.value) {
    emit('close');
  }
}

async function submit() {
  if (busy.value || !trimmedDisplayName.value || !hasChanges.value) return;
  busy.value = true;
  error.value = '';
  try {
    const response = await updateStorageVolume(props.volume.id, pendingPatch.value);
    emit('saved', response.volume);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Unable to update storage volume';
  } finally {
    busy.value = false;
  }
}
</script>
