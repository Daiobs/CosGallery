<template>
  <section class="smart-collections-page" data-test="smart-collections-view">
    <header class="sc-header">
      <div class="sc-header__copy">
        <p class="sc-header__eyebrow">{{ t('smartCollections.eyebrow') }}</p>
        <h1 class="sc-header__title">{{ t('smartCollections.title') }}</h1>
        <p class="sc-header__desc">{{ t('smartCollections.description') }}</p>
      </div>
      <div class="sc-header__actions">
        <RouterLink class="btn-secondary" to="/explore" data-test="sc-go-explore">
          {{ t('smartCollections.goToExplore') }}
        </RouterLink>
        <RouterLink class="btn-secondary" to="/work-tags" data-test="sc-go-work-tags">
          {{ t('nav.workTags') }}
        </RouterLink>
        <button
          type="button"
          class="btn-primary"
          data-test="sc-create-btn"
          @click="openCreateModal"
        >
          {{ t('smartCollections.createBtn') }}
        </button>
      </div>
    </header>

    <p v-if="notice" class="sc-banner sc-banner--notice" role="status" data-test="sc-notice">
      {{ notice }}
    </p>
    <p v-if="actionError" class="sc-banner sc-banner--error" role="alert" data-test="sc-error">
      {{ actionError }}
    </p>

    <EmptyState
      v-if="appStore.isLibraryUnavailable"
      :title="t('collections.list.libraryUnavailableTitle')"
      :description="appStore.libraryUnavailableReason"
    />

    <ErrorState
      v-else-if="smartCollectionsStore.error && smartCollectionsStore.items.length === 0"
      :title="t('smartCollections.loadErrorTitle')"
      :message="smartCollectionsStore.error"
    />

    <div
      v-else-if="smartCollectionsStore.loading && !smartCollectionsStore.loaded"
      class="card p-8 text-center"
    >
      <p class="text-muted">{{ t('common.loading') }}</p>
    </div>

    <div
      v-else-if="smartCollectionsStore.items.length === 0"
      class="sc-empty card"
      data-test="sc-empty-state"
    >
      <h2 class="sc-empty__title">{{ t('smartCollections.emptyTitle') }}</h2>
      <p class="sc-empty__desc">{{ t('smartCollections.emptyDescription') }}</p>
      <div class="sc-empty__actions">
        <button type="button" class="btn-primary" data-test="sc-empty-create-btn" @click="openCreateModal">
          {{ t('smartCollections.createBtn') }}
        </button>
        <RouterLink class="btn-secondary" to="/explore">
          {{ t('smartCollections.goToExplore') }}
        </RouterLink>
      </div>
    </div>

    <div v-else class="sc-grid" data-test="sc-card-grid">
      <article
        v-for="(item, index) in smartCollectionsStore.items"
        :key="item.id"
        class="sc-card"
        :data-test="`sc-card-${item.slug}`"
      >
        <RouterLink
          class="sc-card__cover-link"
          :to="{ name: 'smart-collection-detail', params: { slug: item.slug } }"
          :data-test="`sc-open-${item.slug}`"
        >
          <div v-if="item.previewImages.length >= 2" class="sc-card__mosaic">
            <div
              v-for="slotIndex in 4"
              :key="`${item.id}-slot-${slotIndex}`"
              class="sc-card__mosaic-cell"
            >
              <ResilientImage
                v-if="item.previewImages[slotIndex - 1]"
                :src="item.previewImages[slotIndex - 1]!.thumbnailUrl"
                :alt="item.name"
                loading="lazy"
                class="sc-card__img"
              />
            </div>
          </div>
          <ResilientImage
            v-else-if="item.previewImages[0]"
            :src="item.previewImages[0].thumbnailUrl"
            :alt="item.name"
            loading="lazy"
            class="sc-card__img"
          />
          <div v-else class="sc-card__placeholder" />

          <div class="sc-card__overlay">
            <span v-if="item.isPinned" class="sc-card__pin-badge" data-test="sc-pinned-badge">
              {{ t('smartCollections.pinnedBadge') }}
            </span>
            <span class="sc-card__count-badge" :data-test="`sc-count-${item.slug}`">
              {{ t('smartCollections.itemCountLabel', { count: formatCount(item.itemCount) }) }}
            </span>
          </div>
        </RouterLink>

        <div class="sc-card__body">
          <div class="sc-card__heading">
            <RouterLink
              class="sc-card__title"
              :to="{ name: 'smart-collection-detail', params: { slug: item.slug } }"
            >
              {{ item.name }}
            </RouterLink>
            <p v-if="item.description" class="sc-card__desc">{{ item.description }}</p>
          </div>

          <SmartCollectionRuleChips :collection="item" />

          <div v-if="deletingId === item.id" class="sc-card__confirm" data-test="sc-delete-confirm">
            <p class="sc-card__confirm-text">
              {{ t('smartCollections.deleteConfirmPrompt', { name: item.name }) }}
            </p>
            <div class="sc-card__confirm-actions">
              <button
                type="button"
                class="btn-secondary sc-btn-sm"
                :disabled="busyId === item.id"
                @click="deletingId = null"
              >
                {{ t('common.cancel') }}
              </button>
              <button
                type="button"
                class="sc-btn-danger sc-btn-sm"
                data-test="sc-delete-confirm-btn"
                :disabled="busyId === item.id"
                @click="handleDelete(item)"
              >
                {{ t('smartCollections.deleteConfirmBtn') }}
              </button>
            </div>
          </div>

          <div v-else class="sc-card__actions">
            <button
              type="button"
              class="sc-action-btn"
              :data-test="`sc-pin-${item.slug}`"
              :disabled="busyId !== null"
              @click="handleTogglePin(item)"
            >
              {{ item.isPinned ? t('smartCollections.unpinBtn') : t('smartCollections.pinBtn') }}
            </button>
            <button
              type="button"
              class="sc-action-btn"
              :data-test="`sc-move-up-${item.slug}`"
              :disabled="busyId !== null || !canMove(index, -1)"
              :title="t('smartCollections.moveUp')"
              @click="handleMove(index, -1)"
            >
              ↑
            </button>
            <button
              type="button"
              class="sc-action-btn"
              :data-test="`sc-move-down-${item.slug}`"
              :disabled="busyId !== null || !canMove(index, 1)"
              :title="t('smartCollections.moveDown')"
              @click="handleMove(index, 1)"
            >
              ↓
            </button>
            <button
              type="button"
              class="sc-action-btn"
              :data-test="`sc-edit-${item.slug}`"
              :disabled="busyId !== null"
              @click="openEditModal(item)"
            >
              {{ t('workTagsManage.editBtn') }}
            </button>
            <button
              type="button"
              class="sc-action-btn sc-action-btn--danger"
              :data-test="`sc-delete-${item.slug}`"
              :disabled="busyId !== null"
              @click="deletingId = item.id"
            >
              {{ t('workTagsManage.deleteBtn') }}
            </button>
          </div>
        </div>
      </article>
    </div>

    <SmartCollectionEditorModal
      :open="editorOpen"
      :collection="editingCollection"
      @close="closeEditor"
      @saved="handleSaved"
    />
  </section>
</template>

<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink } from 'vue-router';
import EmptyState from '../components/EmptyState.vue';
import ErrorState from '../components/ErrorState.vue';
import ResilientImage from '../components/ResilientImage.vue';
import SmartCollectionEditorModal from '../components/smart-collections/SmartCollectionEditorModal.vue';
import SmartCollectionRuleChips from '../components/smart-collections/SmartCollectionRuleChips.vue';
import { useAppStore } from '../stores/app';
import { useSmartCollectionsStore } from '../stores/smart-collections';
import { useWorkTagsStore } from '../stores/work-tags';
import type { SmartCollectionSummary } from '../types/api';

const { t, locale } = useI18n();
const appStore = useAppStore();
const smartCollectionsStore = useSmartCollectionsStore();
const workTagsStore = useWorkTagsStore();

const editorOpen = ref(false);
const editingCollection = ref<SmartCollectionSummary | null>(null);
const deletingId = ref<number | null>(null);
const busyId = ref<number | null>(null);
const notice = ref<string | null>(null);
const actionError = ref<string | null>(null);

function formatCount(value: number) {
  return new Intl.NumberFormat(locale.value).format(value);
}

function openCreateModal() {
  notice.value = null;
  actionError.value = null;
  editingCollection.value = null;
  editorOpen.value = true;
}

function openEditModal(item: SmartCollectionSummary) {
  notice.value = null;
  actionError.value = null;
  deletingId.value = null;
  editingCollection.value = item;
  editorOpen.value = true;
}

function closeEditor() {
  editorOpen.value = false;
  editingCollection.value = null;
}

function handleSaved(saved: SmartCollectionSummary) {
  const wasEdit = editingCollection.value !== null;
  closeEditor();
  notice.value = wasEdit
    ? t('smartCollections.updatedNotice', { name: saved.name })
    : t('smartCollections.createdNotice', { name: saved.name });
}

function canMove(index: number, delta: -1 | 1): boolean {
  const items = smartCollectionsStore.items;
  const targetIndex = index + delta;
  if (targetIndex < 0 || targetIndex >= items.length) {
    return false;
  }
  return items[index]!.isPinned === items[targetIndex]!.isPinned;
}

async function handleMove(index: number, delta: -1 | 1) {
  if (!canMove(index, delta) || busyId.value !== null) return;
  const items = smartCollectionsStore.items;
  const nextIds = items.map((item) => item.id);
  const currentId = nextIds[index]!;
  const targetIndex = index + delta;
  nextIds[index] = nextIds[targetIndex]!;
  nextIds[targetIndex] = currentId;

  busyId.value = currentId;
  actionError.value = null;
  try {
    await smartCollectionsStore.reorderCollections(nextIds);
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : t('smartCollections.actionError');
  } finally {
    busyId.value = null;
  }
}

async function handleTogglePin(item: SmartCollectionSummary) {
  if (busyId.value !== null) return;
  busyId.value = item.id;
  actionError.value = null;
  notice.value = null;
  try {
    await smartCollectionsStore.updateCollection(item.id, { isPinned: !item.isPinned });
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : t('smartCollections.actionError');
  } finally {
    busyId.value = null;
  }
}

async function handleDelete(item: SmartCollectionSummary) {
  if (busyId.value !== null) return;
  busyId.value = item.id;
  actionError.value = null;
  try {
    await smartCollectionsStore.deleteCollection(item.id);
    deletingId.value = null;
    notice.value = t('smartCollections.deletedNotice', { name: item.name });
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : t('smartCollections.actionError');
  } finally {
    busyId.value = null;
  }
}

watch(
  () => workTagsStore.generation,
  () => {
    if (!appStore.isLibraryUnavailable) {
      void smartCollectionsStore.ensureLoaded(true);
    }
  }
);

onMounted(() => {
  if (!appStore.isLibraryUnavailable) {
    void smartCollectionsStore.ensureLoaded(true);
  }
});
</script>

<style scoped>
.smart-collections-page {
  display: grid;
  gap: 1.25rem;
  width: min(100%, 68rem);
  margin: 0 auto;
  padding: 1.5rem 1rem 3rem;
}

.sc-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 1rem;
}

.sc-header__eyebrow {
  margin: 0;
  font-size: 0.74rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--muted);
}

.sc-header__title {
  margin: 0.2rem 0 0;
  font-size: 1.65rem;
  font-weight: 800;
  letter-spacing: -0.02em;
}

.sc-header__desc {
  margin: 0.35rem 0 0;
  color: var(--muted);
  font-size: 0.92rem;
}

.sc-header__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.55rem;
}

.sc-banner {
  margin: 0;
  padding: 0.75rem 1rem;
  border-radius: 0.85rem;
  font-size: 0.88rem;
  font-weight: 600;
}

.sc-banner--notice {
  border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border) 55%);
  background: var(--accent-soft);
  color: var(--text);
}

.sc-banner--error {
  border: 1px solid var(--status-danger-border);
  background: var(--status-danger-bg);
  color: var(--status-danger-strong);
}

.sc-empty {
  display: grid;
  justify-items: center;
  gap: 0.65rem;
  padding: 2.5rem 1.5rem;
  text-align: center;
}

.sc-empty__title {
  margin: 0;
  font-size: 1.15rem;
  font-weight: 700;
}

.sc-empty__desc {
  margin: 0;
  max-width: 34rem;
  color: var(--muted);
  font-size: 0.92rem;
}

.sc-empty__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.55rem;
  margin-top: 0.35rem;
}

.sc-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(18.5rem, 1fr));
  gap: 1rem;
}

.sc-card {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: 1rem;
  background: var(--surface);
  overflow: hidden;
}

.sc-card__cover-link {
  position: relative;
  display: block;
  aspect-ratio: 16 / 10;
  overflow: hidden;
  background: var(--surface-alt);
}

.sc-card__mosaic {
  display: grid;
  grid-template-columns: 1fr 1fr;
  grid-template-rows: 1fr 1fr;
  gap: 1px;
  width: 100%;
  height: 100%;
  background: rgba(0, 0, 0, 0.14);
}

.sc-card__mosaic-cell {
  overflow: hidden;
  background: linear-gradient(135deg, #262b31 0%, #111827 100%);
}

.sc-card__img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  transition: transform 0.2s ease;
}

.sc-card__cover-link:hover .sc-card__img {
  transform: scale(1.03);
}

.sc-card__placeholder {
  width: 100%;
  height: 100%;
  background: linear-gradient(135deg, #262b31 0%, #111827 100%);
}

.sc-card__overlay {
  position: absolute;
  inset: auto 0 0 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
  padding: 0.55rem 0.7rem;
  background: linear-gradient(180deg, rgba(10, 14, 24, 0) 0%, rgba(10, 14, 24, 0.8) 100%);
}

.sc-card__pin-badge,
.sc-card__count-badge {
  border-radius: 999px;
  padding: 0.14rem 0.52rem;
  font-size: 0.72rem;
  font-weight: 700;
  color: #fff;
}

.sc-card__pin-badge {
  background: var(--accent);
  color: var(--on-accent);
}

.sc-card__count-badge {
  margin-left: auto;
  background: rgba(15, 23, 42, 0.72);
}

.sc-card__body {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 0.65rem;
  padding: 0.9rem 0.95rem;
}

.sc-card__heading {
  display: grid;
  gap: 0.2rem;
}

.sc-card__title {
  font-size: 1rem;
  font-weight: 700;
  color: var(--text);
  text-decoration: none;
}

.sc-card__title:hover {
  color: var(--accent);
}

.sc-card__desc {
  margin: 0;
  font-size: 0.82rem;
  color: var(--muted);
}

.sc-card__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  margin-top: auto;
  padding-top: 0.55rem;
  border-top: 1px solid var(--border);
}

.sc-action-btn {
  border: 1px solid var(--border);
  border-radius: 0.55rem;
  padding: 0.24rem 0.55rem;
  background: var(--surface-alt);
  color: var(--text);
  font-size: 0.76rem;
  font-weight: 600;
  cursor: pointer;
}

.sc-action-btn:hover:not(:disabled) {
  border-color: var(--accent);
}

.sc-action-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.sc-action-btn--danger {
  margin-left: auto;
  color: var(--status-danger-strong);
}

.sc-card__confirm {
  display: grid;
  gap: 0.45rem;
  margin-top: auto;
  padding: 0.6rem;
  border: 1px solid var(--status-danger-border);
  border-radius: 0.7rem;
  background: var(--status-danger-bg);
}

.sc-card__confirm-text {
  margin: 0;
  font-size: 0.8rem;
  color: var(--status-danger-strong);
}

.sc-card__confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.4rem;
}

.sc-btn-sm {
  padding: 0.26rem 0.62rem;
  font-size: 0.78rem;
}

.sc-btn-danger {
  border: 1px solid var(--status-danger-border);
  border-radius: 0.55rem;
  background: var(--status-danger-strong);
  color: #fff;
  font-weight: 600;
  cursor: pointer;
}
</style>
