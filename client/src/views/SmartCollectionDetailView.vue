<template>
  <section class="sc-detail-page" data-test="smart-collection-detail-view">
    <EmptyState
      v-if="appStore.isLibraryUnavailable"
      :title="t('collections.detail.libraryUnavailableTitle')"
      :description="appStore.libraryUnavailableReason"
    />

    <ErrorState
      v-else-if="loadError && !collection"
      :title="t('smartCollections.loadErrorTitle')"
      :message="loadError"
    />

    <template v-else>
      <header class="sc-detail__header">
        <div class="sc-detail__top-row">
          <RouterLink class="sc-detail__back" to="/smart-collections" data-test="sc-detail-back">
            ← {{ t('smartCollections.backToList') }}
          </RouterLink>
          <div v-if="collection" class="sc-detail__actions">
            <RouterLink
              v-if="exploreRouteQuery"
              class="btn-secondary"
              :to="{ name: 'explore', query: exploreRouteQuery }"
              data-test="sc-detail-open-explore"
            >
              {{ t('smartCollections.openInExplore') }}
            </RouterLink>
            <button
              type="button"
              class="btn-secondary"
              data-test="sc-detail-edit"
              @click="editorOpen = true"
            >
              {{ t('smartCollections.editRuleBtn') }}
            </button>
            <button
              type="button"
              class="sc-detail__delete-btn"
              data-test="sc-detail-delete"
              @click="confirmingDelete = true"
            >
              {{ t('workTagsManage.deleteBtn') }}
            </button>
          </div>
        </div>

        <div v-if="collection" class="sc-detail__meta">
          <div class="sc-detail__title-row">
            <h1 class="sc-detail__title" data-test="sc-detail-title">{{ collection.name }}</h1>
            <span v-if="collection.isPinned" class="sc-detail__badge sc-detail__badge--pin">
              {{ t('smartCollections.pinnedBadge') }}
            </span>
            <span class="sc-detail__badge" data-test="sc-detail-count">
              {{ t('smartCollections.itemCountLabel', { count: formatCount(total) }) }}
            </span>
          </div>
          <p v-if="collection.description" class="sc-detail__desc">{{ collection.description }}</p>
          <SmartCollectionRuleChips :collection="collection" />
        </div>
      </header>

      <div v-if="confirmingDelete && collection" class="sc-detail__confirm" data-test="sc-detail-delete-confirm">
        <p class="sc-detail__confirm-text">
          {{ t('smartCollections.deleteConfirmPrompt', { name: collection.name }) }}
        </p>
        <div class="sc-detail__confirm-actions">
          <button type="button" class="btn-secondary" :disabled="deleting" @click="confirmingDelete = false">
            {{ t('common.cancel') }}
          </button>
          <button
            type="button"
            class="sc-detail__delete-confirm-btn"
            data-test="sc-detail-delete-confirm-btn"
            :disabled="deleting"
            @click="handleDelete"
          >
            {{ t('smartCollections.deleteConfirmBtn') }}
          </button>
        </div>
      </div>

      <p v-if="actionError" class="sc-detail__alert" role="alert">{{ actionError }}</p>

      <div v-if="collection?.emptyRule" class="sc-detail__warn card" data-test="sc-detail-empty-rule-banner">
        <p class="m-0">{{ t('smartCollections.emptyRuleDetailHint') }}</p>
        <button type="button" class="btn-primary" @click="editorOpen = true">
          {{ t('smartCollections.editRuleBtn') }}
        </button>
      </div>

      <div v-if="loading && items.length === 0" class="card p-8 text-center">
        <p class="text-muted">{{ t('common.loading') }}</p>
      </div>

      <EmptyState
        v-else-if="!loading && !loadError && collection && items.length === 0"
        :title="t('smartCollections.detailEmptyTitle')"
        :description="t('smartCollections.detailEmptyDescription')"
      />

      <template v-else-if="items.length > 0">
        <ExploreGrid :items="items" :show-labels="true" />
        <InfiniteLoader
          :loading="loading"
          :has-more="hasMore && !loadError"
          @load-more="loadMore"
        />
      </template>

      <div
        v-if="loadError && collection"
        class="sc-detail__load-error"
        role="alert"
        data-test="sc-detail-load-error"
      >
        <p class="m-0">{{ loadError }}</p>
        <button
          type="button"
          class="btn-secondary"
          data-test="sc-detail-retry-btn"
          :disabled="loading"
          @click="retryFailedLoad"
        >
          {{ t('common.retry') }}
        </button>
      </div>
    </template>

    <SmartCollectionEditorModal
      :open="editorOpen"
      :collection="collection"
      @close="editorOpen = false"
      @saved="handleSaved"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink, useRouter } from 'vue-router';
import { fetchSmartCollectionPosts } from '../api/smart-collections';
import EmptyState from '../components/EmptyState.vue';
import ErrorState from '../components/ErrorState.vue';
import ExploreGrid from '../components/ExploreGrid.vue';
import InfiniteLoader from '../components/InfiniteLoader.vue';
import SmartCollectionEditorModal from '../components/smart-collections/SmartCollectionEditorModal.vue';
import SmartCollectionRuleChips from '../components/smart-collections/SmartCollectionRuleChips.vue';
import { useAppStore } from '../stores/app';
import { useSmartCollectionsStore } from '../stores/smart-collections';
import { useWorkTagsStore } from '../stores/work-tags';
import { buildExploreQueryFromSmartCollection } from '../utils/smart-collections';
import type { FeedItem, SmartCollectionSummary } from '../types/api';

const PAGE_SIZE = 36;

const props = defineProps<{
  slug: string;
}>();

const { t, locale } = useI18n();
const router = useRouter();
const appStore = useAppStore();
const smartCollectionsStore = useSmartCollectionsStore();
const workTagsStore = useWorkTagsStore();

const collection = ref<SmartCollectionSummary | null>(null);
const items = ref<FeedItem[]>([]);
const page = ref(0);
const total = ref(0);
const hasMore = ref(false);
const loading = ref(false);
const loadError = ref<string | null>(null);
const lastFailedLoad = ref<{ targetPage: number; reset: boolean } | null>(null);
const actionError = ref<string | null>(null);
const editorOpen = ref(false);
const confirmingDelete = ref(false);
const deleting = ref(false);

let loadSeq = 0;

const exploreRouteQuery = computed(() =>
  collection.value ? buildExploreQueryFromSmartCollection(collection.value) : null
);

function formatCount(value: number) {
  return new Intl.NumberFormat(locale.value).format(value);
}

async function loadPage(targetPage: number, reset: boolean) {
  if (appStore.isLibraryUnavailable) return;
  const seq = ++loadSeq;
  loading.value = true;
  loadError.value = null;
  lastFailedLoad.value = null;
  if (reset) {
    items.value = [];
    page.value = 0;
    hasMore.value = false;
  }
  try {
    const payload = await fetchSmartCollectionPosts(props.slug, targetPage, PAGE_SIZE);
    if (seq !== loadSeq) return;
    collection.value = payload.collection;
    total.value = payload.total;
    page.value = payload.page;
    hasMore.value = payload.hasMore;
    items.value = reset ? payload.items : [...items.value, ...payload.items];
  } catch (error) {
    if (seq !== loadSeq) return;
    loadError.value = error instanceof Error ? error.message : t('smartCollections.loadErrorTitle');
    lastFailedLoad.value = { targetPage, reset };
  } finally {
    if (seq === loadSeq) {
      loading.value = false;
    }
  }
}

function loadMore() {
  if (loading.value || !hasMore.value || loadError.value) return;
  void loadPage(page.value + 1, false);
}

function retryFailedLoad() {
  if (loading.value) return;
  const failed = lastFailedLoad.value;
  if (failed) {
    void loadPage(failed.targetPage, failed.reset);
    return;
  }
  if (items.value.length > 0) {
    void loadPage(page.value + 1, false);
  } else {
    void loadPage(1, true);
  }
}

async function handleSaved(saved: SmartCollectionSummary) {
  if (saved.slug !== props.slug) {
    return;
  }
  editorOpen.value = false;
  collection.value = saved;
  await loadPage(1, true);
}

async function handleDelete() {
  if (!collection.value || deleting.value) return;
  const targetSlug = props.slug;
  const targetId = collection.value.id;
  deleting.value = true;
  actionError.value = null;
  try {
    await smartCollectionsStore.deleteCollection(targetId);
    if (props.slug !== targetSlug) return;
    await router.push('/smart-collections');
  } catch (error) {
    if (props.slug !== targetSlug) return;
    actionError.value = error instanceof Error ? error.message : t('smartCollections.actionError');
    deleting.value = false;
  }
}

watch(
  () => props.slug,
  () => {
    editorOpen.value = false;
    collection.value = null;
    lastFailedLoad.value = null;
    loadError.value = null;
    confirmingDelete.value = false;
    deleting.value = false;
    actionError.value = null;
    void loadPage(1, true);
  }
);

watch(
  () => workTagsStore.generation,
  () => {
    if (collection.value) {
      void loadPage(1, true);
    }
  }
);

onMounted(() => {
  void loadPage(1, true);
});
</script>

<style scoped>
.sc-detail-page {
  display: grid;
  gap: 1.25rem;
  width: min(100%, 72rem);
  margin: 0 auto;
  padding: 1.25rem 1rem 3rem;
}

.sc-detail__header {
  display: grid;
  gap: 0.8rem;
}

.sc-detail__top-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}

.sc-detail__back {
  color: var(--muted);
  font-size: 0.88rem;
  font-weight: 600;
  text-decoration: none;
}

.sc-detail__back:hover {
  color: var(--text);
}

.sc-detail__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.sc-detail__delete-btn {
  border: 1px solid var(--status-danger-border);
  border-radius: 0.7rem;
  padding: 0.45rem 0.85rem;
  background: var(--status-danger-bg);
  color: var(--status-danger-strong);
  font-size: 0.86rem;
  font-weight: 600;
  cursor: pointer;
}

.sc-detail__meta {
  display: grid;
  gap: 0.45rem;
}

.sc-detail__title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.55rem;
}

.sc-detail__title {
  margin: 0;
  font-size: 1.6rem;
  font-weight: 800;
  letter-spacing: -0.02em;
}

.sc-detail__badge {
  border-radius: 999px;
  padding: 0.16rem 0.6rem;
  background: var(--surface-alt);
  border: 1px solid var(--border);
  font-size: 0.78rem;
  font-weight: 700;
  color: var(--text);
}

.sc-detail__badge--pin {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--on-accent);
}

.sc-detail__desc {
  margin: 0;
  color: var(--muted);
  font-size: 0.92rem;
}

.sc-detail__confirm {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.85rem 1rem;
  border: 1px solid var(--status-danger-border);
  border-radius: 0.85rem;
  background: var(--status-danger-bg);
}

.sc-detail__confirm-text {
  margin: 0;
  font-size: 0.88rem;
  font-weight: 600;
  color: var(--status-danger-strong);
}

.sc-detail__confirm-actions {
  display: flex;
  gap: 0.5rem;
}

.sc-detail__delete-confirm-btn {
  border: 1px solid var(--status-danger-border);
  border-radius: 0.65rem;
  padding: 0.45rem 0.9rem;
  background: var(--status-danger-strong);
  color: #fff;
  font-weight: 600;
  cursor: pointer;
}

.sc-detail__alert {
  margin: 0;
  padding: 0.7rem 0.95rem;
  border: 1px solid var(--status-danger-border);
  border-radius: 0.8rem;
  background: var(--status-danger-bg);
  color: var(--status-danger-strong);
  font-size: 0.88rem;
}

.sc-detail__load-error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.8rem 1rem;
  border: 1px solid var(--status-danger-border);
  border-radius: 0.85rem;
  background: var(--status-danger-bg);
  color: var(--status-danger-strong);
  font-size: 0.88rem;
}

.sc-detail__warn {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.9rem 1.05rem;
}
</style>
