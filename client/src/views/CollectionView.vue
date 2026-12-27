<template>
  <section class="w-[min(100%,58rem)] mx-auto">
    <EmptyState
      v-if="appStore.isLibraryUnavailable"
      :title="t('collections.detail.libraryUnavailableTitle')"
      :description="appStore.libraryUnavailableReason"
    />
    <ErrorState
      v-else-if="visibleCollectionError && !showPageRetry"
      :title="t('collections.detail.loadErrorTitle')"
      :message="visibleCollectionError"
    />
    <template v-else>
      <header class="collection-page__header" :aria-label="collectionTitle">
        <RouterLink class="collection-page__back-link" :to="{ name: 'collections' }">
          <span class="i-fluent-chevron-left-20-regular collection-page__back-icon" aria-hidden="true" />
          <span>{{ t('collections.detail.back') }}</span>
        </RouterLink>
        <div class="collection-page__title-row">
          <h1 class="collection-page__title">{{ collectionTitle }}</h1>
          <button
            v-if="showManageMenuButton"
            ref="menuButtonElement"
            class="collection-page__menu-button disabled:opacity-45 disabled:cursor-not-allowed"
            type="button"
            :aria-label="t('collections.detail.options')"
            :title="t('collections.detail.options')"
            :disabled="!canManageCurrentCollection"
            @click="openMenu"
          >
            <span class="i-fluent-more-horizontal-24-filled" aria-hidden="true" />
          </button>
        </div>
      </header>

      <EmptyState
        v-if="!isLoadingCurrentCollection && !isMismatchedCollection && matchedCollection && visibleImages.length === 0"
        :title="t('collections.detail.emptyTitle', { name: collectionTitle })"
        :description="emptyDescription"
      />
      <div
        v-else-if="(isLoadingCurrentCollection || isMismatchedCollection || !matchedCollection) && visibleImages.length === 0"
        class="card p-8 text-center"
      >
        <p class="text-muted">{{ t('collections.detail.loading') }}</p>
      </div>
      <FolderGrid v-else :items="visibleImages" variant="posts" columns="three" />
      <div v-if="showPageRetry" class="flex flex-wrap items-center justify-center gap-3 pt-5" role="alert">
        <span class="text-muted">{{ t('collections.detail.loadMoreError') }}</span>
        <button class="btn-secondary" type="button" @click="handleLoadMore">{{ t('common.retry') }}</button>
      </div>
      <InfiniteLoader
        v-else-if="visibleImages.length > 0"
        :loading="isLoadingCurrentCollection"
        :has-more="collectionsStore.currentHasMore"
        @load-more="handleLoadMore"
      />
    </template>

    <div v-if="menuOpen" class="collection-action-backdrop" @click.self="menuOpen = false">
      <div
        class="collection-action-sheet"
        role="dialog"
        aria-modal="true"
        :aria-label="t('collections.detail.actionsLabel')"
        v-dialog-focus="{ close: () => menuOpen = false, locked: false, returnFocus: menuButtonElement }"
      >
        <button
          class="collection-action-sheet__item collection-action-sheet__item--danger"
          type="button"
          :disabled="!canManageCurrentCollection"
          @click="openDeleteDialog"
        >
          {{ t('collections.detail.menu.delete') }}
        </button>
        <button
          class="collection-action-sheet__item"
          type="button"
          :disabled="!canManageCurrentCollection"
          @click="openEditDialog"
        >
          {{ t('collections.detail.menu.edit') }}
        </button>
        <button class="collection-action-sheet__item" type="button" @click="menuOpen = false">
          {{ t('collections.detail.menu.cancel') }}
        </button>
      </div>
    </div>

    <div v-if="editDialogOpen" class="collection-action-backdrop" @click.self="closeEditDialog">
      <section
        class="collection-edit-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-collection-title"
        :aria-describedby="dialogTargetCollection ? 'edit-collection-target' : undefined"
        v-dialog-focus="{ close: closeEditDialog, locked: editingCollection, returnFocus: menuButtonElement }"
      >
        <header class="collection-edit-dialog__header">
          <h2 id="edit-collection-title">{{ t('collections.detail.edit.title') }}</h2>
          <button
            class="collection-edit-dialog__close"
            type="button"
            :aria-label="t('common.close')"
            :title="t('common.close')"
            :disabled="editingCollection"
            @click="closeEditDialog"
          >
            <span class="i-fluent-dismiss-24-regular" aria-hidden="true" />
          </button>
        </header>
        <form class="collection-edit-dialog__form" @submit.prevent="submitRename">
          <p
            v-if="dialogTargetCollection"
            id="edit-collection-target"
            class="m-0 text-sm text-[#a8b0bb]"
            data-test="edit-collection-target"
          >
            {{ dialogTargetCollection.name }}
          </p>
          <input
            ref="editInputElement"
            v-model="editName"
            class="collection-edit-dialog__input"
            type="text"
            maxlength="80"
            :disabled="editingCollection || !canSubmitEdit"
          />
          <p v-if="actionError" class="collection-management-error" role="alert">{{ actionError }}</p>
          <button class="collection-edit-dialog__done" type="submit" :disabled="editingCollection || !canSubmitEdit">
            {{ editingCollection ? t('collections.detail.edit.saving') : t('collections.detail.edit.done') }}
          </button>
        </form>
      </section>
    </div>

    <div v-if="deleteDialogOpen" class="collection-action-backdrop" @click.self="closeDeleteDialog">
      <section
        class="collection-delete-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-collection-title"
        :aria-describedby="dialogTargetCollection ? 'delete-collection-target delete-collection-message' : 'delete-collection-message'"
        v-dialog-focus="{ close: closeDeleteDialog, locked: deletingCollection, returnFocus: menuButtonElement }"
      >
        <div class="collection-delete-dialog__copy">
          <h2 id="delete-collection-title">{{ t('collections.detail.delete.title') }}</h2>
          <p
            v-if="dialogTargetCollection"
            id="delete-collection-target"
            class="font-semibold text-[#f7f7f7]"
            data-test="delete-collection-target"
          >
            {{ dialogTargetCollection.name }}
          </p>
          <p id="delete-collection-message">{{ t('collections.detail.delete.message') }}</p>
        </div>
        <p v-if="actionError" class="collection-management-error collection-management-error--dialog" role="alert">{{ actionError }}</p>
        <button
          class="collection-delete-dialog__action collection-delete-dialog__action--danger"
          type="button"
          :disabled="deletingCollection || !canConfirmDelete"
          @click="confirmDelete"
        >
          {{ deletingCollection ? t('collections.detail.delete.deleting') : t('collections.detail.delete.confirm') }}
        </button>
        <button
          class="collection-delete-dialog__action"
          type="button"
          :disabled="deletingCollection"
          @click="closeDeleteDialog"
        >
          {{ t('collections.detail.delete.cancel') }}
        </button>
      </section>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink, useRouter } from 'vue-router';

import EmptyState from '../components/EmptyState.vue';
import ErrorState from '../components/ErrorState.vue';
import FolderGrid from '../components/FolderGrid.vue';
import InfiniteLoader from '../components/InfiniteLoader.vue';
import { useAppStore } from '../stores/app';
import { useAuthStore } from '../stores/auth';
import { useCollectionsStore } from '../stores/collections';
import type { CollectionSummary } from '../types/api';
import { vAdmissionDialog as vDialogFocus } from '../utils/admission-dialog';

const props = defineProps<{
  slug: string;
}>();

const appStore = useAppStore();
const authStore = useAuthStore();
const collectionsStore = useCollectionsStore();
const router = useRouter();
const { t } = useI18n();
const menuOpen = ref(false);
const menuButtonElement = ref<HTMLButtonElement | null>(null);
const editDialogOpen = ref(false);
const deleteDialogOpen = ref(false);
const editInputElement = ref<HTMLInputElement | null>(null);
const editName = ref('');
const dialogTargetCollection = ref<{ slug: string; name: string } | null>(null);
const actionError = ref<string | null>(null);
const editingCollection = ref(false);
const deletingCollection = ref(false);
let isUnmounted = false;

const matchedCollection = computed<CollectionSummary | null>(() => {
  const current = collectionsStore.currentCollection;
  if (!current || current.slug !== props.slug) {
    return null;
  }

  if (
    collectionsStore.currentCollectionSlug !== null &&
    collectionsStore.currentCollectionSlug !== props.slug
  ) {
    return null;
  }

  return current;
});

const isMismatchedCollection = computed(
  () =>
    (collectionsStore.currentCollection !== null && collectionsStore.currentCollection.slug !== props.slug) ||
    (collectionsStore.currentCollectionSlug !== null && collectionsStore.currentCollectionSlug !== props.slug)
);

const isLoadingCurrentCollection = computed(
  () =>
    collectionsStore.loadingCollection &&
    (collectionsStore.currentCollectionSlug === null || collectionsStore.currentCollectionSlug === props.slug)
);

const visibleCollectionError = computed(() => {
  if (!collectionsStore.collectionError) {
    return null;
  }

  if (
    collectionsStore.currentCollectionSlug !== null &&
    collectionsStore.currentCollectionSlug !== props.slug
  ) {
    return null;
  }

  return collectionsStore.collectionError;
});

const visibleImages = computed(() =>
  matchedCollection.value ? collectionsStore.currentImages : []
);

const showPageRetry = computed(() =>
  visibleCollectionError.value && collectionsStore.canRetryCollectionPage && visibleImages.value.length > 0
);

const collectionTitle = computed(() => {
  if (!matchedCollection.value) {
    return t('collections.detail.fallbackTitle');
  }

  return matchedCollection.value.isDefault
    ? t('collections.shared.defaultName')
    : matchedCollection.value.name;
});

const emptyDescription = computed(() =>
  matchedCollection.value?.isDefault
    ? t('collections.detail.emptyDescriptionDefault')
    : t('collections.detail.emptyDescriptionCustom')
);

const showManageMenuButton = computed(
  () => matchedCollection.value !== null && matchedCollection.value.isDefault === false
);

const verifiedManageableCollection = computed<CollectionSummary | null>(() => {
  if (appStore.isLibraryUnavailable || collectionsStore.loadingCollection || visibleCollectionError.value) {
    return null;
  }

  const current = matchedCollection.value;
  if (!current || current.isDefault) {
    return null;
  }

  return current;
});

const canManageCurrentCollection = computed(
  () =>
    verifiedManageableCollection.value !== null &&
    !editingCollection.value &&
    !deletingCollection.value
);

const canSubmitEdit = computed(() => {
  const target = verifiedManageableCollection.value;
  return (
    target !== null &&
    dialogTargetCollection.value !== null &&
    target.slug === dialogTargetCollection.value.slug
  );
});

const canConfirmDelete = computed(() => {
  const target = verifiedManageableCollection.value;
  return (
    target !== null &&
    dialogTargetCollection.value !== null &&
    target.slug === dialogTargetCollection.value.slug
  );
});

function resetDialogState() {
  menuOpen.value = false;
  editDialogOpen.value = false;
  deleteDialogOpen.value = false;
  dialogTargetCollection.value = null;
  actionError.value = null;
}

async function loadCollection() {
  if (appStore.isLibraryUnavailable) {
    collectionsStore.clearCurrentCollection();
    return;
  }

  await collectionsStore.loadCollection(props.slug, true);
}

function handleLoadMore() {
  if (!matchedCollection.value || collectionsStore.loadingCollection || appStore.isLibraryUnavailable) {
    return;
  }

  void collectionsStore.loadCollection(matchedCollection.value.slug, false);
}

function openMenu() {
  if (!canManageCurrentCollection.value) {
    return;
  }

  menuOpen.value = true;
}

async function openEditDialog() {
  const target = verifiedManageableCollection.value;
  if (!target) {
    menuOpen.value = false;
    return;
  }

  menuOpen.value = false;
  actionError.value = null;
  dialogTargetCollection.value = { slug: target.slug, name: target.name };
  editName.value = target.name;
  editDialogOpen.value = true;
  await nextTick();
  editInputElement.value?.focus();
  editInputElement.value?.select();
}

function closeEditDialog() {
  if (editingCollection.value) {
    return;
  }

  editDialogOpen.value = false;
  dialogTargetCollection.value = null;
  actionError.value = null;
}

function openDeleteDialog() {
  const target = verifiedManageableCollection.value;
  if (!target) {
    menuOpen.value = false;
    return;
  }

  menuOpen.value = false;
  actionError.value = null;
  dialogTargetCollection.value = { slug: target.slug, name: target.name };
  deleteDialogOpen.value = true;
}

function closeDeleteDialog() {
  if (deletingCollection.value) {
    return;
  }

  deleteDialogOpen.value = false;
  dialogTargetCollection.value = null;
  actionError.value = null;
}

async function submitRename() {
  if (editingCollection.value) {
    return;
  }

  const target = verifiedManageableCollection.value;
  if (!target || !dialogTargetCollection.value || target.slug !== dialogTargetCollection.value.slug) {
    return;
  }

  const name = editName.value.trim();
  if (!name) {
    actionError.value = t('collections.detail.edit.required');
    return;
  }

  const targetSlug = target.slug;
  editingCollection.value = true;
  actionError.value = null;

  try {
    await collectionsStore.updateCollectionName(targetSlug, name);
    if (!isUnmounted && props.slug === targetSlug) {
      editDialogOpen.value = false;
      dialogTargetCollection.value = null;
    }
  } catch (error) {
    if (!isUnmounted && props.slug === targetSlug) {
      actionError.value = error instanceof Error ? error.message : t('collections.detail.edit.updateError');
    }
  } finally {
    editingCollection.value = false;
  }
}

async function confirmDelete() {
  if (deletingCollection.value) {
    return;
  }

  const target = verifiedManageableCollection.value;
  if (!target || !dialogTargetCollection.value || target.slug !== dialogTargetCollection.value.slug) {
    return;
  }

  const targetSlug = target.slug;
  deletingCollection.value = true;
  actionError.value = null;

  try {
    await collectionsStore.deleteCollection(targetSlug);
    if (!isUnmounted && props.slug === targetSlug) {
      deleteDialogOpen.value = false;
      dialogTargetCollection.value = null;
      await router.push({ name: 'collections' });
    }
  } catch (error) {
    if (!isUnmounted && props.slug === targetSlug) {
      actionError.value = error instanceof Error ? error.message : t('collections.detail.delete.error');
    }
  } finally {
    deletingCollection.value = false;
  }
}

onMounted(loadCollection);

onUnmounted(() => {
  isUnmounted = true;
  collectionsStore.clearCurrentCollection(props.slug);
});

watch(
  () => props.slug,
  () => {
    resetDialogState();
    void loadCollection();
  }
);

watch(
  () => [
    authStore.accessGranted,
    authStore.role,
    authStore.authenticated,
    authStore.canUseSharedCollections,
    authStore.canUseLocalCollections
  ] as const,
  ([accessGranted, , , canUseShared, canUseLocal]) => {
    resetDialogState();
    if (!accessGranted || (!canUseShared && !canUseLocal)) {
      collectionsStore.clearCurrentCollection();
      return;
    }

    void loadCollection();
  }
);
</script>
