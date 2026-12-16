<template>
  <section v-if="authStore.canAccessSettings" class="card grid gap-[1.15rem] p-8" data-test="storage-volumes-panel">
    <div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-3" data-test="storage-volumes-header">
      <div class="min-w-[min(100%,18rem)] flex-1">
        <h2 class="m-0 text-[1.18rem]">{{ t('storageVolumes.title') }}</h2>
        <p class="m-0 mt-[0.35rem] text-muted">{{ t('storageVolumes.description') }}</p>
      </div>
      <div class="flex shrink-0 flex-wrap items-center gap-2" data-test="storage-volumes-header-actions">
        <button
          type="button"
          class="inline-flex min-h-9 shrink-0 items-center justify-center whitespace-nowrap rounded-[0.8rem] border border-border bg-surface-alt px-3.5 text-[0.84rem] font-semibold text-text cursor-pointer disabled:opacity-50"
          :disabled="loading || busy"
          data-test="storage-volumes-refresh"
          @click="loadVolumes"
        >
          {{ t('storageVolumes.refresh') }}
        </button>
        <button
          v-if="volumes.length >= 2"
          type="button"
          class="inline-flex min-h-9 shrink-0 items-center justify-center whitespace-nowrap rounded-[0.8rem] border border-border bg-surface-alt px-3.5 text-[0.84rem] font-semibold text-text cursor-pointer disabled:opacity-50"
          :disabled="loading || busy"
          data-test="storage-volumes-batch-rebind"
          @click="batchRebindOpen = true"
        >
          {{ t('storageVolumes.batchRebind') }}
        </button>
        <button
          type="button"
          class="btn-primary min-h-9 shrink-0 whitespace-nowrap px-3.5 text-[0.84rem]"
          :disabled="loading || busy"
          data-test="storage-volumes-add-toggle"
          @click="showAddForm = !showAddForm"
        >
          {{ t('storageVolumes.addVolume') }}
        </button>
      </div>
    </div>

    <p
      v-if="error"
      class="m-0 rounded-[0.85rem] border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] px-3.5 py-2.5 text-[0.86rem] text-[var(--status-danger-text)]"
      role="alert"
      data-test="storage-volumes-error"
    >
      {{ error }}
    </p>
    <p
      v-if="notice"
      class="m-0 rounded-[0.85rem] border border-[rgba(var(--accent-rgb),0.25)] bg-[rgba(var(--accent-rgb),0.08)] px-3.5 py-2.5 text-[0.86rem] text-accent-strong"
      role="status"
      data-test="storage-volumes-notice"
    >
      {{ notice }}
    </p>

    <!-- Startup .env GALLERY_ROOT drift notice -->
    <div
      v-if="data?.envDrift.hasDrift"
      class="rounded-[0.9rem] border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] p-4 grid gap-1.5"
      role="alert"
      data-test="storage-volumes-env-drift"
    >
      <strong class="text-[0.9rem] text-[var(--status-warning-strong)]">{{ t('storageVolumes.envDriftTitle') }}</strong>
      <p v-if="data.envDrift.notice" class="m-0 text-[0.84rem] text-muted">{{ data.envDrift.notice }}</p>
    </div>

    <!-- Cross-volume duplicate conflicts -->
    <div
      v-if="data && data.crossVolumeConflicts.length > 0"
      class="rounded-[0.9rem] border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] p-4 grid gap-2"
      role="alert"
      data-test="storage-volumes-conflicts"
    >
      <strong class="text-[0.9rem] text-[var(--status-danger-strong)]">
        {{ t('storageVolumes.conflictsTitle', { count: data.crossVolumeConflicts.length }) }}
      </strong>
      <ul class="m-0 pl-5 text-[0.84rem] grid gap-1">
        <li v-for="conflict in data.crossVolumeConflicts" :key="conflict.occupationKey">
          <strong>{{ conflict.ownerFolderPath || conflict.folderName }}</strong>
          <span> — {{ conflict.message }}</span>
        </li>
      </ul>
    </div>

    <!-- Cross-volume creator move candidates -->
    <div
      v-if="data && data.rebindCandidates.length > 0"
      class="rounded-[0.9rem] border border-[rgba(var(--accent-rgb),0.3)] bg-[rgba(var(--accent-rgb),0.06)] p-4 grid gap-2.5"
      data-test="storage-volumes-rebind-candidates"
    >
      <strong class="text-[0.9rem] text-accent-strong">
        {{ t('storageVolumes.rebindCandidatesTitle', { count: data.rebindCandidates.length }) }}
      </strong>
      <div
        v-for="candidate in data.rebindCandidates"
        :key="`${candidate.ownerFolderId ?? candidate.occupationKey}-${candidate.targetVolumeIds[0] ?? 0}`"
        class="flex flex-wrap items-center justify-between gap-3 rounded-[0.8rem] border border-border bg-surface px-3.5 py-2.5"
      >
        <div class="text-[0.85rem]">
          <strong>{{ candidate.ownerFolderPath || candidate.folderName }}</strong>
          <span class="ml-2 text-muted">{{ candidate.ownerVolumeDisplayName }} → {{ candidate.targetVolumeDisplayNames.join(', ') }}</span>
        </div>
        <button
          v-if="candidate.ownerFolderId != null && candidate.targetVolumeIds.length === 1"
          type="button"
          class="btn-primary min-h-8 px-3 text-[0.8rem]"
          :disabled="busy"
          :data-test="`rebind-creator-candidate-${candidate.ownerFolderId}`"
          @click="activeCreatorCandidate = candidate"
        >
          {{ t('storageVolumes.rebindCreatorAction') }}
        </button>
      </div>
    </div>

    <!-- Add Secondary Volume Form -->
    <form
      v-if="showAddForm"
      class="rounded-[1rem] border border-border bg-surface-alt p-5 grid gap-3.5"
      data-test="storage-volume-add-form"
      @submit.prevent="submitCreateVolume"
    >
      <h3 class="m-0 text-[0.98rem] font-semibold">{{ t('storageVolumes.addForm.title') }}</h3>
      <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
        <label class="grid gap-1.5 text-[0.84rem]">
          <span class="font-semibold">{{ t('storageVolumes.addForm.displayName') }}</span>
          <input
            v-model="addForm.displayName"
            class="h-10 rounded-[0.75rem] border border-border bg-surface px-3 text-[0.88rem] text-text"
            type="text"
            required
            placeholder="Archive Disk B"
            :disabled="busy"
            data-test="add-volume-name"
          />
        </label>
        <label class="grid gap-1.5 text-[0.84rem]">
          <span class="font-semibold">{{ t('storageVolumes.addForm.rootPath') }}</span>
          <input
            v-model="addForm.rootPath"
            class="h-10 rounded-[0.75rem] border border-border bg-surface px-3 text-[0.88rem] text-text"
            type="text"
            required
            placeholder="Z:\LibraryB"
            :disabled="busy"
            data-test="add-volume-root"
          />
        </label>
        <label class="grid gap-1.5 text-[0.84rem]">
          <span class="font-semibold">{{ t('storageVolumes.addForm.accessMode') }}</span>
          <select
            v-model="addForm.accessMode"
            class="h-10 rounded-[0.75rem] border border-border bg-surface px-3 text-[0.88rem] text-text"
            :disabled="busy"
            data-test="add-volume-access-mode"
          >
            <option value="read_write">{{ t('storageVolumes.addForm.readWrite') }}</option>
            <option value="read_only_archive">{{ t('storageVolumes.addForm.readOnlyArchive') }}</option>
          </select>
        </label>
        <label class="grid gap-1.5 text-[0.84rem]">
          <span class="font-semibold">{{ t('storageVolumes.addForm.waitingRootPath') }}</span>
          <input
            v-model="addForm.waitingRootPath"
            class="h-10 rounded-[0.75rem] border border-border bg-surface px-3 text-[0.86rem] text-text"
            type="text"
            placeholder="Z:\WaitingB"
            :disabled="busy"
            data-test="add-volume-waiting-root"
          />
        </label>
        <label class="grid gap-1.5 text-[0.84rem] md:col-span-2">
          <span class="font-semibold">{{ t('storageVolumes.addForm.processingRootPath') }}</span>
          <input
            v-model="addForm.processingRootPath"
            class="h-10 rounded-[0.75rem] border border-border bg-surface px-3 text-[0.86rem] text-text"
            type="text"
            placeholder="Z:\ProcessingB"
            :disabled="busy"
            data-test="add-volume-processing-root"
          />
        </label>
      </div>
      <label class="flex items-center gap-2 text-[0.84rem] cursor-pointer">
        <input v-model="addForm.writeIdentityAnchor" type="checkbox" :disabled="busy" />
        <span>{{ t('storageVolumes.addForm.writeIdentityAnchor') }}</span>
      </label>
      <div class="flex flex-wrap justify-end gap-2">
        <button
          type="button"
          class="inline-flex min-h-9 items-center justify-center rounded-[0.8rem] border border-border bg-surface px-4 text-[0.84rem] font-semibold text-text cursor-pointer"
          :disabled="busy"
          @click="showAddForm = false"
        >
          {{ t('storageVolumes.addForm.cancel') }}
        </button>
        <button
          type="submit"
          class="btn-primary min-h-9 px-4 text-[0.84rem]"
          :disabled="busy || !addForm.displayName.trim() || !addForm.rootPath.trim()"
          data-test="add-volume-submit"
        >
          {{ t('storageVolumes.addForm.submit') }}
        </button>
      </div>
    </form>

    <!-- Volume List -->
    <p v-if="loading && volumes.length === 0" class="m-0 text-muted text-[0.88rem]" role="status">
      {{ t('storageVolumes.loading') }}
    </p>
    <p v-else-if="volumes.length === 0" class="m-0 text-muted text-[0.88rem]">
      {{ t('storageVolumes.empty') }}
    </p>

    <div v-else class="grid gap-3.5">
      <article
        v-for="vol in volumes"
        :key="vol.id"
        class="rounded-[1rem] border p-4 grid gap-3 bg-surface-alt/55"
        :class="
          vol.blocked
            ? 'border-[var(--status-danger-border)]'
            : !vol.online
              ? 'border-[var(--status-warning-border)]'
              : 'border-border'
        "
        :data-test="`storage-volume-card-${vol.id}`"
      >
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="grid gap-1 min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              <strong class="text-[0.98rem]">{{ vol.displayName }}</strong>
              <span
                v-if="vol.isPrimary"
                class="inline-flex items-center rounded-full px-2.5 py-0.5 text-[0.72rem] font-bold bg-[rgba(var(--accent-rgb),0.12)] text-accent-strong"
              >
                {{ t('storageVolumes.primaryBadge') }}
              </span>
              <span
                v-if="vol.isDefaultIngestTarget"
                class="inline-flex items-center rounded-full px-2.5 py-0.5 text-[0.72rem] font-bold border border-[rgba(var(--accent-rgb),0.3)] bg-surface text-accent-strong"
                data-test="volume-default-ingest-badge"
              >
                {{ t('storageVolumes.defaultIngestBadge') }}
              </span>
              <span
                v-if="vol.accessMode === 'read_only_archive'"
                class="inline-flex items-center rounded-full px-2.5 py-0.5 text-[0.72rem] font-bold border border-border bg-surface text-muted"
              >
                {{ t('storageVolumes.readOnlyBadge') }}
              </span>
              <span
                class="inline-flex items-center rounded-full px-2.5 py-0.5 text-[0.72rem] font-bold"
                :class="stateBadgeClass(vol)"
                :data-test="`storage-volume-state-${vol.id}`"
              >
                {{ t(`storageVolumes.states.${vol.state}`) }}
              </span>
            </div>
            <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-[0.8rem] text-muted">
              <span>{{ t('storageVolumes.stats.root') }}: <code class="font-mono">{{ vol.rootLabel }}</code></span>
              <span>{{ t('storageVolumes.stats.folders', { count: vol.indexedFolderCount }) }}</span>
              <span>{{ t('storageVolumes.stats.images', { count: vol.indexedImageCount }) }}</span>
              <span class="inline-flex flex-wrap items-center gap-1.5" :data-test="`volume-capacity-${vol.id}`">
                <span>{{ t('storageVolumes.stats.capacity') }}:</span>
                <span>{{ formatVolumeCapacity(vol) }}</span>
                <span
                  v-if="isLowSpaceVolume(vol)"
                  class="inline-flex items-center rounded-full border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-2 py-0.5 text-[0.72rem] font-semibold text-[var(--status-warning-strong)]"
                  :data-test="`volume-low-space-${vol.id}`"
                >
                  {{ t('storageVolumes.stats.lowSpaceWarning') }}
                </span>
              </span>
            </div>
            <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-[0.78rem] text-muted">
              <span :data-test="`volume-local-admission-ready-${vol.id}`">
                {{ t('storageVolumes.stats.localAdmission') }}:
                <strong :class="vol.localAdmissionReady ? 'text-accent-strong' : 'text-muted'">
                  {{ vol.localAdmissionReady ? t('storageVolumes.stats.ready') : t('storageVolumes.stats.notReady') }}
                </strong>
                <template v-if="vol.waitingRootLabel">
                  · {{ t('storageVolumes.stats.waitingRoot') }}: <code class="font-mono">{{ vol.waitingRootLabel }}</code>
                </template>
              </span>
              <span :data-test="`volume-stage3-ready-${vol.id}`">
                {{ t('storageVolumes.stats.stage3Archive') }}:
                <strong :class="vol.stage3ArchiveReady ? 'text-accent-strong' : 'text-muted'">
                  {{ vol.stage3ArchiveReady ? t('storageVolumes.stats.ready') : t('storageVolumes.stats.notReady') }}
                </strong>
                <template v-if="vol.processingRootLabel">
                  · {{ t('storageVolumes.stats.processingRoot') }}: <code class="font-mono">{{ vol.processingRootLabel }}</code>
                </template>
              </span>
            </div>
          </div>
        </div>

        <p v-if="vol.sanitizedReason" class="m-0 text-[0.82rem] text-[var(--status-danger-text)]">
          {{ vol.sanitizedReason }}
        </p>

        <!-- Upfront online writable volume local-admission & Stage 3 readiness hints -->
        <p
          v-if="vol.online && !vol.blocked && vol.isEnabled && vol.accessMode === 'read_write' && !vol.localAdmissionReady && (!vol.sanitizedReason || vol.webIngestDisabledReason !== vol.sanitizedReason)"
          class="m-0 rounded-[0.75rem] border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3 py-2 text-[0.8rem] text-[var(--status-warning-strong)]"
          :data-test="`storage-volume-no-staging-hint-${vol.id}`"
        >
          {{ vol.webIngestDisabledReason || t('storageVolumes.secondaryNoStagingHint') }}
        </p>
        <p
          v-if="vol.online && !vol.blocked && vol.isEnabled && vol.accessMode === 'read_write' && !vol.stage3ArchiveReady && (vol.localAdmissionReady || (vol.stage3DisabledReason && vol.stage3DisabledReason !== vol.webIngestDisabledReason))"
          class="m-0 rounded-[0.75rem] border border-border bg-surface px-3 py-2 text-[0.78rem] text-muted"
          :data-test="`storage-volume-stage3-hint-${vol.id}`"
        >
          {{ vol.stage3DisabledReason || t('storageVolumes.secondaryStage3NotReadyHint') }}
        </p>

        <div class="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            class="inline-flex min-h-8 items-center justify-center rounded-[0.7rem] border border-border bg-surface px-3 text-[0.8rem] font-semibold text-text cursor-pointer disabled:opacity-45"
            :disabled="busy || !vol.online || !vol.isEnabled || appStore.isScanning"
            :data-test="`volume-scan-${vol.id}`"
            @click="scanSingleVolume(vol)"
          >
            {{ t('storageVolumes.actions.scan') }}
          </button>
          <button
            type="button"
            class="inline-flex min-h-8 items-center justify-center rounded-[0.7rem] border border-border bg-surface px-3 text-[0.8rem] font-semibold text-text cursor-pointer disabled:opacity-45"
            :disabled="busy"
            :data-test="`volume-rebind-${vol.id}`"
            @click="activeRebindVolume = vol"
          >
            {{ t('storageVolumes.actions.rebind') }}
          </button>
          <button
            type="button"
            class="inline-flex min-h-8 items-center justify-center rounded-[0.7rem] border border-border bg-surface px-3 text-[0.8rem] font-semibold text-text cursor-pointer disabled:opacity-45"
            :disabled="busy"
            :data-test="`volume-edit-${vol.id}`"
            @click="activeEditVolume = vol"
          >
            {{ t('storageVolumes.actions.edit') }}
          </button>
          <button
            v-if="!vol.isDefaultIngestTarget && vol.isEnabled && vol.accessMode === 'read_write'"
            type="button"
            class="inline-flex min-h-8 items-center justify-center rounded-[0.7rem] border border-border bg-surface px-3 text-[0.8rem] font-semibold text-text cursor-pointer disabled:opacity-45"
            :disabled="busy"
            :data-test="`volume-set-default-${vol.id}`"
            @click="setDefaultIngest(vol)"
          >
            {{ t('storageVolumes.actions.setDefaultIngest') }}
          </button>
          <button
            v-if="!vol.isPrimary"
            type="button"
            class="inline-flex min-h-8 items-center justify-center rounded-[0.7rem] border border-border bg-surface px-3 text-[0.8rem] font-semibold text-text cursor-pointer disabled:opacity-45"
            :disabled="busy"
            :data-test="`volume-toggle-enabled-${vol.id}`"
            @click="toggleEnabled(vol)"
          >
            {{ vol.isEnabled ? t('storageVolumes.actions.pause') : t('storageVolumes.actions.resume') }}
          </button>
          <button
            v-if="vol.online && vol.isEnabled && vol.isWritable && vol.accessMode === 'read_write' && vol.anchorVersion !== 2"
            type="button"
            class="inline-flex min-h-8 items-center justify-center rounded-[0.7rem] border border-border bg-surface px-3 text-[0.8rem] font-semibold text-text cursor-pointer disabled:opacity-45"
            :disabled="busy"
            :data-test="`volume-upgrade-anchor-${vol.id}`"
            @click="upgradeAnchor(vol)"
          >
            {{ t('storageVolumes.actions.upgradeAnchor') }}
          </button>
          <button
            v-if="!vol.isPrimary"
            type="button"
            class="inline-flex min-h-8 items-center justify-center rounded-[0.7rem] border border-[var(--status-danger-border)] bg-transparent px-3 text-[0.8rem] font-semibold text-[var(--status-danger-strong)] cursor-pointer disabled:opacity-45"
            :disabled="busy || vol.indexedFolderCount > 0 || vol.pendingDeletionOpsCount > 0"
            :data-test="`volume-remove-${vol.id}`"
            @click="removeSecondaryVolume(vol)"
          >
            {{ t('storageVolumes.actions.remove') }}
          </button>
        </div>
      </article>
    </div>

    <VolumeEditModal
      v-if="activeEditVolume"
      :volume="activeEditVolume"
      @close="activeEditVolume = null"
      @saved="handleEditSaved"
    />
    <VolumeRebindModal
      v-if="activeRebindVolume"
      mode="single"
      :volume="activeRebindVolume"
      @close="activeRebindVolume = null"
      @committed="handleRebindCommitted"
    />
    <VolumeRebindModal
      v-if="batchRebindOpen"
      mode="batch"
      :volumes="volumes"
      @close="batchRebindOpen = false"
      @committed="handleRebindCommitted"
    />
    <CreatorVolumeRebindModal
      v-if="activeCreatorCandidate"
      :candidate="activeCreatorCandidate"
      @close="activeCreatorCandidate = null"
      @committed="handleCreatorRebindCommitted"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  createStorageVolume,
  deleteStorageVolume,
  fetchAdminStorageVolumes,
  triggerStorageVolumeScan,
  updateStorageVolume,
  upgradeStorageVolumeIdentity,
  type AdminStorageVolumeItem,
  type AdminStorageVolumesResponse,
  type BatchVolumeRebindCommitResponse,
  type CreatorVolumeRebindCommitResponse,
  type RebindCandidateItem,
  type VolumeRebindCommitResponse
} from '../../api/storage-volumes';
import { useAppStore } from '../../stores/app';
import { useAuthStore } from '../../stores/auth';
import VolumeEditModal from './VolumeEditModal.vue';
import VolumeRebindModal from './VolumeRebindModal.vue';
import CreatorVolumeRebindModal from './CreatorVolumeRebindModal.vue';

const LOW_SPACE_FREE_THRESHOLD_BYTES = 50 * 1024 ** 3;
const LOW_SPACE_USED_PERCENT_THRESHOLD = 90;

const emit = defineEmits<{ changed: [] }>();
const { t } = useI18n();
const appStore = useAppStore();
const authStore = useAuthStore();

const data = ref<AdminStorageVolumesResponse | null>(null);
const loading = ref(false);
const busy = ref(false);
const error = ref('');
const notice = ref('');
const showAddForm = ref(false);
const activeEditVolume = ref<AdminStorageVolumeItem | null>(null);
const activeRebindVolume = ref<AdminStorageVolumeItem | null>(null);
const batchRebindOpen = ref(false);
const activeCreatorCandidate = ref<RebindCandidateItem | null>(null);

const addForm = reactive({
  displayName: '',
  rootPath: '',
  accessMode: 'read_write' as 'read_write' | 'read_only_archive',
  waitingRootPath: '',
  processingRootPath: '',
  writeIdentityAnchor: true
});

const volumes = computed(() => data.value?.volumes ?? []);

function formatCapacityBytes(bytes: number): string {
  if (bytes >= 1024 ** 4) {
    return `${(bytes / 1024 ** 4).toFixed(2)} TiB`;
  }
  if (bytes >= 1024 ** 3) {
    return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  }
  if (bytes >= 1024 ** 2) {
    return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${Math.round(bytes)} B`;
}

function resolveVolumeCapacity(vol: AdminStorageVolumeItem): {
  freeBytes: number;
  totalBytes: number;
  usedPercent: number;
} | null {
  if (
    typeof vol.freeBytes !== 'number'
    || typeof vol.totalBytes !== 'number'
    || !Number.isFinite(vol.freeBytes)
    || !Number.isFinite(vol.totalBytes)
    || vol.totalBytes <= 0
    || vol.freeBytes < 0
  ) {
    return null;
  }
  const clampedFree = Math.min(vol.freeBytes, vol.totalBytes);
  const usedBytes = Math.max(0, vol.totalBytes - clampedFree);
  const usedPercent = Math.min(100, Math.max(0, Math.round((usedBytes / vol.totalBytes) * 100)));
  return { freeBytes: clampedFree, totalBytes: vol.totalBytes, usedPercent };
}

function formatVolumeCapacity(vol: AdminStorageVolumeItem): string {
  const cap = resolveVolumeCapacity(vol);
  if (!cap) {
    return t('storageVolumes.stats.capacityUnavailable');
  }
  return t('storageVolumes.stats.capacityValue', {
    free: formatCapacityBytes(cap.freeBytes),
    total: formatCapacityBytes(cap.totalBytes),
    percent: cap.usedPercent
  });
}

function isLowSpaceVolume(vol: AdminStorageVolumeItem): boolean {
  const cap = resolveVolumeCapacity(vol);
  if (!cap) {
    return false;
  }
  return cap.freeBytes < LOW_SPACE_FREE_THRESHOLD_BYTES || cap.usedPercent >= LOW_SPACE_USED_PERCENT_THRESHOLD;
}

function stateBadgeClass(vol: AdminStorageVolumeItem): string {
  if (vol.blocked) {
    return 'bg-[var(--status-danger-bg)] text-[var(--status-danger-strong)] border border-[var(--status-danger-border)]';
  }
  if (!vol.online || vol.state === 'disabled') {
    return 'bg-[var(--status-warning-bg)] text-[var(--status-warning-strong)] border border-[var(--status-warning-border)]';
  }
  return 'bg-[rgba(var(--accent-rgb),0.1)] text-accent-strong border border-[rgba(var(--accent-rgb),0.25)]';
}

async function loadVolumes() {
  if (!authStore.canAccessSettings) {
    return;
  }
  loading.value = true;
  error.value = '';
  try {
    data.value = await fetchAdminStorageVolumes();
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Unable to load storage volumes';
  } finally {
    loading.value = false;
  }
}

async function submitCreateVolume() {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    await createStorageVolume({
      displayName: addForm.displayName.trim(),
      rootPath: addForm.rootPath.trim(),
      accessMode: addForm.accessMode,
      ...(addForm.waitingRootPath.trim() ? { waitingRootPath: addForm.waitingRootPath.trim() } : {}),
      ...(addForm.processingRootPath.trim() ? { processingRootPath: addForm.processingRootPath.trim() } : {}),
      writeIdentityFile: addForm.writeIdentityAnchor
    });
    addForm.displayName = '';
    addForm.rootPath = '';
    addForm.waitingRootPath = '';
    addForm.processingRootPath = '';
    showAddForm.value = false;
    await loadVolumes();
    await appStore.fetchStats({ background: true });
    emit('changed');
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Unable to add storage volume';
  } finally {
    busy.value = false;
  }
}

async function toggleEnabled(vol: AdminStorageVolumeItem) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    await updateStorageVolume(vol.id, { isEnabled: !vol.isEnabled });
    await loadVolumes();
    await appStore.fetchStats({ background: true });
    emit('changed');
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Unable to update storage volume';
  } finally {
    busy.value = false;
  }
}

async function setDefaultIngest(vol: AdminStorageVolumeItem) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    await updateStorageVolume(vol.id, { isDefaultIngestTarget: true });
    await loadVolumes();
    await appStore.fetchStats({ background: true });
    emit('changed');
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Unable to set default ingest volume';
  } finally {
    busy.value = false;
  }
}

async function upgradeAnchor(vol: AdminStorageVolumeItem) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    await upgradeStorageVolumeIdentity(vol.id);
    await loadVolumes();
    emit('changed');
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Unable to write identity anchor';
  } finally {
    busy.value = false;
  }
}

async function scanSingleVolume(vol: AdminStorageVolumeItem) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    await triggerStorageVolumeScan(vol.id, { repairDerivatives: false });
    appStore.startStatsPolling();
    void appStore.refreshScanProgress();
    await loadVolumes();
    emit('changed');
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Unable to start volume scan';
  } finally {
    busy.value = false;
  }
}

async function removeSecondaryVolume(vol: AdminStorageVolumeItem) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    await deleteStorageVolume(vol.id);
    await loadVolumes();
    await appStore.fetchStats({ background: true });
    emit('changed');
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Unable to remove storage volume';
  } finally {
    busy.value = false;
  }
}

async function handleEditSaved(updated: AdminStorageVolumeItem) {
  activeEditVolume.value = null;
  error.value = '';
  await loadVolumes();
  await appStore.fetchStats({ background: true });
  emit('changed');
  notice.value = t('storageVolumes.editModal.savedNotice', { name: updated.displayName });
}

async function handleRebindCommitted(
  result?: VolumeRebindCommitResponse | BatchVolumeRebindCommitResponse
) {
  activeRebindVolume.value = null;
  batchRebindOpen.value = false;
  notice.value = '';
  await loadVolumes();
  await appStore.fetchStats({ background: true });
  emit('changed');

  if (!result) return;
  const recoveryReports =
    'items' in result
      ? (result.deletionRecoveryReports ?? result.items.map((item) => item.deletionRecovery).filter(Boolean))
      : result.deletionRecovery
        ? [result.deletionRecovery]
        : [];
  const failedReports = recoveryReports.filter((report) => report && report.hasUnresolvedFailures);
  if (failedReports.length > 0) {
    const details = failedReports
      .flatMap((report) => report?.failureMessages ?? [])
      .map((msg) => msg.trim())
      .filter(Boolean)
      .join('；');
    const feedback = t('storageVolumes.rebindModal.deletionRecoveryWarning', {
      details: details || t('storageVolumes.rebindModal.deletionRecoveryFallbackDetail')
    });
    error.value = error.value ? `${feedback}；${error.value}` : feedback;
    return;
  }
  const warnings = (result.warnings ?? []).map((item) => item.trim()).filter(Boolean);
  if (warnings.length > 0) {
    notice.value = warnings.join('；');
  }
}

async function handleCreatorRebindCommitted(result: CreatorVolumeRebindCommitResponse) {
  activeCreatorCandidate.value = null;
  notice.value = '';
  await loadVolumes();
  await appStore.fetchStats({ background: true });
  emit('changed');

  const scan = result.verificationScan;
  const hasScanIssue =
    scan != null &&
    (scan.status === 'failed' || scan.status === 'blocked' || scan.status === 'completed_with_errors');
  const warnings = (result.warnings ?? []).map((item) => item.trim()).filter(Boolean);
  const scanMessage = scan?.message?.trim() ?? '';

  if (hasScanIssue) {
    const detailItems = [...warnings];
    if (scanMessage && !detailItems.some((item) => item.includes(scanMessage))) {
      detailItems.push(scanMessage);
    }
    const details = detailItems.join('；') || scan.status;
    const feedback = t('storageVolumes.creatorRebindFeedback.verificationWarning', {
      folder: result.creatorFolderPath,
      status: scan.status,
      details
    });
    error.value = error.value ? `${feedback}；${error.value}` : feedback;
    return;
  }

  if (warnings.length > 0) {
    notice.value = t('storageVolumes.creatorRebindFeedback.committedWithWarnings', {
      folder: result.creatorFolderPath,
      details: warnings.join('；')
    });
    return;
  }

  notice.value =
    scan?.status === 'completed'
      ? t('storageVolumes.creatorRebindFeedback.committedVerified', { folder: result.creatorFolderPath })
      : t('storageVolumes.creatorRebindFeedback.committed', { folder: result.creatorFolderPath });
}

defineExpose({ reload: loadVolumes });
watch(
  () => authStore.canAccessSettings,
  (allowed) => {
    if (allowed) {
      void loadVolumes();
    } else {
      data.value = null;
      error.value = '';
    }
  },
  { immediate: true }
);
</script>
