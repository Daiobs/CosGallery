<template>
  <section class="w-[min(100%,72rem)] mx-auto grid gap-[1.1rem]">
    <header class="flex items-end justify-between gap-4 max-sm:flex-col max-sm:items-start">
      <div class="flex flex-col items-start gap-[0.25rem]">
        <span class="eyebrow">{{ t('trashPage.eyebrow') }}</span>
        <h1 class="m-0 text-[clamp(1.5rem,2.2vw,1.9rem)] tracking-[-0.03em]">{{ t('trashPage.title') }}</h1>
        <p class="m-0 text-muted">
          {{ t('trashPage.description') }}
        </p>
      </div>
      <button
        v-if="!appStore.isLibraryUnavailable"
        class="removal-button removal-neutral shrink-0"
        type="button"
        data-test="refresh-trash"
        :disabled="processing || trashStore.loading"
        @click="refreshAllTrash"
      >
        {{ t('trashPage.refreshButton') }}
      </button>
    </header>

    <template v-if="!appStore.isLibraryUnavailable">
      <WorkTrashSection ref="workTrash" @changed="trashChanged" @count-change="workTrashCount = $event" />
      <MediaTrashSection ref="mediaTrash" @changed="trashChanged" @count-change="mediaTrashCount = $event" />
    </template>

    <header v-if="trashStore.items.length" class="flex flex-wrap items-center justify-between gap-3">
      <h2>{{ t('mediaRemoval.legacyTitle') }}</h2>
      <div class="flex flex-wrap items-center gap-3">
        <span class="text-[0.82rem] text-muted tabular-nums">{{ selectedCountLabel }}</span>
        <button
          class="removal-button removal-neutral"
          type="button"
          :disabled="selectedCount === 0 || processing"
          @click="restoreConfirmOpen = true"
        >
          {{ t('trashPage.restoreButton') }}
        </button>
        <button
          class="removal-button removal-danger-outline"
          type="button"
          :disabled="selectedCount === 0 || processing"
          @click="openPermanentDeleteConfirm"
        >
          {{ t('trashPage.deleteButton') }}
        </button>
      </div>
    </header>

    <EmptyState
      v-if="appStore.isLibraryUnavailable"
      :title="t('trashPage.libraryUnavailableTitle')"
      :description="libraryUnavailableDescription"
    />
    <ErrorState
      v-else-if="trashStore.error && trashStore.items.length === 0"
      :title="t('trashPage.loadErrorTitle')"
      :message="trashStore.error"
    />
    <template v-else>
      <div
        v-if="actionError"
        role="alert"
        class="m-0 flex flex-wrap items-center justify-between gap-3 px-4 py-[0.75rem] rounded-[0.85rem] border border-[rgba(217,48,37,0.24)] text-[0.88rem] text-[#b42318] bg-[rgba(217,48,37,0.08)]"
      >
        <span>{{ actionError }}</span>
        <div class="flex flex-wrap items-center gap-2">
          <button
            v-if="hasStaleTrashFailure"
            class="removal-button removal-neutral"
            type="button"
            data-test="refresh-stale-trash"
            :disabled="processing || trashStore.loading"
            @click="refreshStaleLegacyTrash"
          >
            {{ t('trashPage.refreshAndRecheck') }}
          </button>
          <RouterLink
            v-if="hasRecoveryPendingFailure"
            class="text-[0.82rem] font-semibold underline text-[#b42318]"
            to="/settings"
            data-test="open-settings-recovery"
          >
            {{ t('trashPage.openSettingsRecovery') }}
          </RouterLink>
        </div>
      </div>

      <section
        v-if="trashStore.loading && !trashStore.initialized && trashStore.items.length === 0"
        class="card p-8 text-center"
      >
        <p class="m-0 text-muted">{{ t('trashPage.loading') }}</p>
      </section>
      <EmptyState
        v-else-if="trashStore.initialized && trashStore.items.length === 0 && !trashStore.hasMore && !hasPrimaryTrashItems"
        :title="t('mediaRemoval.legacyEmpty')"
        :description="t('mediaRemoval.legacyDescription')"
      />
      <template v-else-if="trashStore.items.length > 0 || trashStore.hasMore">
        <section class="grid gap-3 grid-cols-2 md:grid-cols-3 xl:grid-cols-4">
          <article
            v-for="item in trashStore.items"
            :key="item.id"
            :class="[
              'group overflow-hidden rounded-[0.9rem] border bg-surface transition-[border-color,box-shadow,transform,background-color] duration-180',
              isSelected(item.id)
                ? 'border-[color-mix(in_srgb,var(--accent)_40%,var(--border)_60%)] bg-[color-mix(in_srgb,var(--surface)_90%,var(--accent)_10%)] shadow-[0_16px_36px_rgba(var(--accent-rgb),0.14)]'
                : 'border-border'
            ]"
          >
            <label
              class="flex items-center justify-between gap-2 px-3 py-2 select-none border-b border-border"
              :class="isItemVolumeBlocked(item) ? 'cursor-not-allowed opacity-70' : 'cursor-pointer'"
              :title="isItemVolumeBlocked(item) ? t('offlineUx.deleteUnavailable') : undefined"
            >
              <span class="text-[0.8rem] font-semibold text-text truncate">
                {{ formatDisplayFolderTitle(item) }}
              </span>
              <input
                class="cursor-pointer disabled:cursor-not-allowed"
                type="checkbox"
                :checked="isSelected(item.id)"
                :disabled="processing || isItemVolumeBlocked(item)"
                @change="toggleSelected(item.id)"
              />
            </label>

            <button
              class="relative block w-full aspect-square overflow-hidden border-0 p-0 text-left bg-surface-alt"
              :class="isItemVolumeBlocked(item) ? 'cursor-not-allowed opacity-80' : 'cursor-pointer'"
              type="button"
              :disabled="processing || isItemVolumeBlocked(item)"
              :title="isItemVolumeBlocked(item) ? t('offlineUx.deleteUnavailable') : undefined"
              :aria-pressed="isSelected(item.id)"
              :aria-label="itemSelectionAriaLabel(item.id, displayCaption(item))"
              @click="toggleSelected(item.id)"
            >
              <ResilientImage
                :src="item.thumbnailUrl"
                :alt="item.filename"
                loading="lazy"
                :retry-while="appStore.isScanning"
                :class="[
                  'h-full w-full object-cover transition-[transform,filter] duration-180',
                  isSelected(item.id) ? 'scale-[1.02] saturate-[1.05]' : 'group-hover:scale-[1.01]'
                ]"
              />
              <div
                v-if="item.mediaType === 'video'"
                class="absolute inset-x-0 top-0 flex items-center justify-between px-2 py-2 text-white pointer-events-none bg-[linear-gradient(180deg,rgba(10,14,24,0.72)_0%,rgba(10,14,24,0)_100%)]"
              >
                <span class="i-fluent-play-circle-24-filled w-[1.05rem] h-[1.05rem]" aria-hidden="true" />
              </div>
              <div
                :class="[
                  'absolute inset-0 pointer-events-none transition-colors duration-180',
                  isSelected(item.id) ? 'bg-[rgba(var(--accent-rgb),0.16)]' : 'bg-transparent'
                ]"
              />
              <div
                :class="[
                  'absolute right-3 bottom-3 flex h-9 w-9 items-center justify-center rounded-full border shadow-[0_10px_28px_rgba(15,20,25,0.18)] transition-all duration-180',
                  isSelected(item.id)
                    ? 'border-transparent bg-accent text-on-accent'
                    : 'border-[rgba(255,255,255,0.45)] bg-[rgba(10,14,24,0.46)] text-white/92'
                ]"
              >
                <span
                  :class="isSelected(item.id) ? 'i-fluent-checkmark-20-filled h-5 w-5' : 'i-fluent-square-20-regular h-5 w-5'"
                  aria-hidden="true"
                />
              </div>
            </button>

            <div class="grid gap-[0.35rem] px-3 py-3">
              <p class="m-0 text-[0.84rem] truncate">{{ displayCaption(item) }}</p>
              <p v-if="itemErrorKeys[item.id]" role="alert" class="m-0 text-sm text-[#b42318]">
                {{ t(itemErrorKeys[item.id]) }}
                <RouterLink
                  v-if="itemErrorKeys[item.id] === 'mediaRemoval.legacyErrors.recoveryPending'"
                  class="ml-1.5 font-semibold underline text-[#b42318]"
                  to="/settings"
                >
                  {{ t('trashPage.openSettingsRecovery') }}
                </RouterLink>
              </p>
              <p class="m-0 text-[0.74rem] text-muted">{{ t('trashPage.trashedAt', { date: formatTrashedAt(item.trashedAt) }) }}</p>
              <p
                v-if="isItemVolumeBlocked(item)"
                class="m-0 text-[0.72rem] text-[var(--status-warning-strong)]"
                data-test="legacy-trash-volume-badge"
              >
                {{ itemVolumeBlockedLabel(item) }}
              </p>
              <RouterLink class="text-[0.74rem] font-semibold text-accent-strong" :to="{ name: 'folder', params: { slug: item.folderSlug } }">
                {{ t('trashPage.openFolder') }}
              </RouterLink>
            </div>
          </article>
        </section>

        <InfiniteLoader :loading="trashStore.loading" :has-more="trashStore.hasMore" @load-more="trashStore.loadMore" />
      </template>
    </template>

    <ConfirmDialog
      v-if="restoreConfirmOpen"
      :title="t('trashPage.restoreDialog.title')"
      :message="restoreDialogMessage"
      :confirm-label="t('trashPage.restoreDialog.confirm')"
      :cancel-label="t('common.cancel')"
      :loading-label="t('trashPage.restoreDialog.loading')"
      :loading="processing"
      @cancel="restoreConfirmOpen = false"
      @confirm="processSelection('restore')"
    />

    <ConfirmDialog
      v-if="permanentConfirmOpen"
      :title="t('trashPage.deleteDialog.title')"
      :message="permanentDeleteDialogMessage"
      :confirm-label="t('trashPage.deleteDialog.confirm')"
      :cancel-label="t('common.cancel')"
      :loading-label="t('trashPage.deleteDialog.loading')"
      :loading="processing"
      @cancel="closePermanentDeleteConfirm"
      @confirm="processSelection('delete')"
    >
      <template #details>
        <p class="m-0 mt-3 px-3 py-[0.8rem] rounded-[0.9rem] border border-[rgba(217,48,37,0.24)] text-[0.84rem] text-[#b42318] bg-[rgba(217,48,37,0.08)]">
          {{ t('trashPage.deleteDialog.warning') }}
        </p>
      </template>
    </ConfirmDialog>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink } from 'vue-router';

import WorkTrashSection from '../components/WorkTrashSection.vue';
import MediaTrashSection from '../components/MediaTrashSection.vue';
import { deleteImage, restoreImage } from '../api/gallery';
import ConfirmDialog from '../components/ConfirmDialog.vue';
import EmptyState from '../components/EmptyState.vue';
import ErrorState from '../components/ErrorState.vue';
import InfiniteLoader from '../components/InfiniteLoader.vue';
import ResilientImage from '../components/ResilientImage.vue';
import { useAppStore } from '../stores/app';
import { useFeedStore } from '../stores/feed';
import { useFoldersStore } from '../stores/folders';
import { useLikesStore } from '../stores/likes';
import { useMomentsStore } from '../stores/moments';
import { useTrashStore } from '../stores/trash';
import type { DeletePostPrecondition, TrashItem } from '../types/api';
import { resolveDisplayCaption } from '../utils/caption';
import { formatFolderTitle } from '../utils/folder-titles';
import { legacyPostFailureKey } from '../utils/legacy-post-removal';

const { t, locale } = useI18n();
const appStore = useAppStore();
const feedStore = useFeedStore();
const foldersStore = useFoldersStore();
const likesStore = useLikesStore();
const momentsStore = useMomentsStore();
const trashStore = useTrashStore();
const workTrash = ref<InstanceType<typeof WorkTrashSection> | null>(null);
const mediaTrash = ref<InstanceType<typeof MediaTrashSection> | null>(null);
const workTrashCount = ref(0);
const mediaTrashCount = ref(0);
const hasPrimaryTrashItems = computed(() => workTrashCount.value > 0 || mediaTrashCount.value > 0);
function trashChanged() {
  actionError.value = null;
  itemErrorKeys.value = {};
  void trashStore.loadInitial(true);
  void workTrash.value?.reload();
  void mediaTrash.value?.reload();
}
async function refreshAllTrash() {
  if (processing.value || trashStore.loading) return;
  actionError.value = null;
  itemErrorKeys.value = {};
  selectedIds.value = [];
  await Promise.all([
    trashStore.loadInitial(true),
    workTrash.value?.reload(),
    mediaTrash.value?.reload()
  ]);
}
async function refreshStaleLegacyTrash() {
  if (processing.value || trashStore.loading) return;
  actionError.value = null;
  itemErrorKeys.value = {};
  selectedIds.value = [];
  await trashStore.loadInitial(true);
}
const selectedIds = ref<number[]>([]);
const pendingDeletePreconditions = ref<Record<number, DeletePostPrecondition>>({});
const actionError = ref<string | null>(null);
const itemErrorKeys = ref<Record<number, string>>({});
const processing = ref(false);
const restoreConfirmOpen = ref(false);
const permanentConfirmOpen = ref(false);

const selectedCount = computed(() => selectedIds.value.length);
const libraryUnavailableDescription = computed(() => appStore.stats?.storage.reason ?? t('trashPage.libraryUnavailableDescription'));
const selectedCountLabel = computed(() => {
  const count = formatCount(selectedCount.value);
  return selectedCount.value === 1 ? t('trashPage.selectedOne', { count }) : t('trashPage.selectedOther', { count });
});
const restoreDialogMessage = computed(() => {
  const count = formatCount(selectedCount.value);
  return selectedCount.value === 1
    ? t('trashPage.restoreDialog.messageOne', { count })
    : t('trashPage.restoreDialog.messageOther', { count });
});
const permanentDeleteDialogMessage = computed(() => {
  const count = formatCount(selectedCount.value);
  return selectedCount.value === 1
    ? t('trashPage.deleteDialog.messageOne', { count })
    : t('trashPage.deleteDialog.messageOther', { count });
});

function isItemVolumeBlocked(item: TrashItem): boolean {
  const vol = item.volume;
  return Boolean(vol && (!vol.online || vol.writable === false || vol.state === 'disabled'));
}

function itemVolumeBlockedLabel(item: TrashItem): string {
  const vol = item.volume;
  if (!vol) {
    return '';
  }
  if (vol.state === 'disabled') {
    return t('offlineUx.volumeDisabledTooltip', { name: vol.displayName });
  }
  if (!vol.online) {
    return t('offlineUx.volumeOfflineTooltip', { name: vol.displayName });
  }
  return t('offlineUx.volumeReadOnlyTooltip', { name: vol.displayName });
}

function isSelected(id: number): boolean {
  return selectedIds.value.includes(id);
}

function toggleSelected(id: number) {
  const target = trashStore.items.find((entry) => entry.id === id);
  if (processing.value || !target || isItemVolumeBlocked(target)) {
    return;
  }
  if (isSelected(id)) {
    selectedIds.value = selectedIds.value.filter((selectedId) => selectedId !== id);
    return;
  }

  selectedIds.value = [...selectedIds.value, id];
}

function displayCaption(item: { filename: string; caption?: string | null }) {
  return resolveDisplayCaption(item);
}

function formatDisplayFolderTitle(item: { folderName: string; folderBreadcrumb: string | null; folderPath: string }) {
  return formatFolderTitle(item, appStore.nestedFolderTitleFormat);
}

function formatCount(value: number) {
  return new Intl.NumberFormat(locale.value).format(value);
}

function formatTrashedAt(value: string | null) {
  if (!value) {
    return t('trashPage.recently');
  }

  return new Date(value).toLocaleString(locale.value, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  });
}

function itemSelectionAriaLabel(id: number, label: string) {
  return isSelected(id) ? t('trashPage.deselectItem', { label }) : t('trashPage.selectItem', { label });
}

async function refreshVisibleData() {
  await Promise.all([
    foldersStore.fetchFolders(true),
    feedStore.loadInitial(true),
    likesStore.initialize(true),
    momentsStore.fetchMoments(true),
    appStore.fetchStats({ background: true })
  ]);
}

function refreshVisibleDataInBackground() {
  void refreshVisibleData().catch(() => {
    actionError.value ??= t('trashPage.errors.refresh');
  });
}

function buildTrashDeletePrecondition(item: TrashItem | undefined): DeletePostPrecondition {
  const precondition: DeletePostPrecondition = { expectTrashed: true };
  if (typeof item?.trashedAt === 'string' && item.trashedAt.trim().length > 0) {
    precondition.expectedTrashedAt = item.trashedAt;
  }
  if (typeof item?.memberFingerprint === 'string' && item.memberFingerprint.trim().length > 0) {
    precondition.expectedMemberFingerprint = item.memberFingerprint;
  }
  return precondition;
}

function openPermanentDeleteConfirm() {
  if (selectedIds.value.length === 0 || processing.value) {
    return;
  }
  const itemById = new Map(trashStore.items.map((item) => [item.id, item]));
  const snapshot: Record<number, DeletePostPrecondition> = {};
  for (const id of selectedIds.value) {
    snapshot[id] = buildTrashDeletePrecondition(itemById.get(id));
  }
  pendingDeletePreconditions.value = snapshot;
  permanentConfirmOpen.value = true;
}

function closePermanentDeleteConfirm() {
  permanentConfirmOpen.value = false;
  pendingDeletePreconditions.value = {};
}

const hasStaleTrashFailure = computed(() =>
  Object.values(itemErrorKeys.value).some(
    (key) => key === 'mediaRemoval.legacyErrors.trashStateChanged' || key === 'mediaRemoval.legacyErrors.changed'
  )
);
const hasRecoveryPendingFailure = computed(() =>
  Object.values(itemErrorKeys.value).some((key) => key === 'mediaRemoval.legacyErrors.recoveryPending')
);

function resolveTrashFailureKey(error: unknown): string {
  return legacyPostFailureKey(error);
}

async function processSelection(action: 'restore' | 'delete') {
  const ids = [...selectedIds.value];
  if (processing.value || !ids.length) return;

  const itemById = new Map(trashStore.items.map((item) => [item.id, item]));
  const deleteTargets =
    action === 'delete'
      ? ids.map((id) => ({
          id,
          precondition: pendingDeletePreconditions.value[id] ?? buildTrashDeletePrecondition(itemById.get(id))
        }))
      : [];

  processing.value = true;
  actionError.value = null;
  itemErrorKeys.value = {};
  const succeeded: number[] = [];
  let failedCount = 0;

  if (action === 'restore') {
    for (const id of ids) {
      try {
        await restoreImage(id);
        succeeded.push(id);
      } catch (error) {
        itemErrorKeys.value[id] = resolveTrashFailureKey(error);
        failedCount += 1;
      }
    }
  } else {
    for (const target of deleteTargets) {
      try {
        await deleteImage(target.id, target.precondition);
        succeeded.push(target.id);
      } catch (error) {
        itemErrorKeys.value[target.id] = resolveTrashFailureKey(error);
        failedCount += 1;
      }
    }
  }

  if (succeeded.length > 0) {
    trashStore.removeItems(succeeded);
    selectedIds.value = selectedIds.value.filter((id) => !succeeded.includes(id));
  }

  if (failedCount > 0) {
    const count = formatCount(failedCount);
    actionError.value =
      failedCount === 1 ? t('trashPage.errors.processOne', { count }) : t('trashPage.errors.processOther', { count });
  }

  processing.value = false;
  restoreConfirmOpen.value = false;
  permanentConfirmOpen.value = false;
  pendingDeletePreconditions.value = {};

  if (succeeded.length > 0) {
    if (trashStore.hasMore && trashStore.items.length === 0) {
      void trashStore.loadMore();
    }
    refreshVisibleDataInBackground();
  }
}

onMounted(async () => {
  if (appStore.isLibraryUnavailable) {
    return;
  }

  if (trashStore.initialized) {
    void trashStore.loadInitial(true);
    return;
  }

  await trashStore.loadInitial(true);
});

watch(
  () => trashStore.items.map((item) => item.id),
  (itemIds) => {
    const itemIdSet = new Set(itemIds);
    selectedIds.value = selectedIds.value.filter((id) => itemIdSet.has(id));
  },
  { immediate: true }
);
</script>
