<template>
  <section class="w-full" :aria-busy="loading">
    <div class="mx-auto grid w-full max-w-[69rem] min-w-0 gap-[0.15rem]">
      <RouterLink class="mb-5 inline-flex font-semibold text-text no-underline hover:text-accent" :to="libraryReturn">返回我的图库</RouterLink>
      <div v-if="appStore.isLibraryUnavailable" class="card p-8 text-center text-muted">{{ appStore.libraryUnavailableReason }}</div>
      <div v-else-if="loading && !creator" class="card p-8 text-center text-muted">正在加载博主图册…</div>
      <template v-else-if="creator">
        <header class="mx-auto grid w-[min(100%,54rem)] grid-cols-[10.75rem_minmax(0,1fr)] items-start gap-x-[2.65rem] pb-[2.4rem] pt-[0.6rem] max-md:grid-cols-[9rem_minmax(0,1fr)] max-md:gap-x-8 max-sm:grid-cols-1 max-sm:gap-y-5 max-sm:text-center">
          <div class="grid place-items-center"><div class="rounded-full bg-surface-alt p-1"><Avatar class="h-[9.35rem] w-[9.35rem] max-md:h-[7.75rem] max-md:w-[7.75rem]" :name="creator.name" :src="creator.avatarUrl ?? creator.coverUrl" /></div></div>
          <div class="grid min-w-0 gap-4 pt-[0.35rem]">
            <div class="flex flex-wrap items-center gap-3 max-sm:justify-center">
              <h1 class="m-0 break-words text-[clamp(1.6rem,2.4vw,2rem)] font-medium leading-tight tracking-[-0.04em]">{{ creator.name }}</h1>
              <span v-if="!activeLabel" class="text-sm text-muted">{{ creator.contentRating ?? '待分类' }}</span>
            </div>
            <div class="flex flex-wrap gap-6 text-[0.95rem] max-sm:justify-center">
              <span>{{ total }} 套作品</span>
              <span v-if="creator.imageCount !== undefined">{{ creator.imageCount }} 张图片</span>
              <span v-if="creator.videoCount !== undefined">{{ creator.videoCount }} 个视频</span>
              <span v-if="updatedDate">更新于 {{ updatedDate }}</span>
            </div>
            <p v-if="creator.description" class="m-0 whitespace-pre-wrap break-words text-[0.95rem]">{{ creator.description }}</p>
            <CreatorFolderActions :key="creator.id" :folders="creator.localFolders ?? []" @updated="updateLocalFolder" />
          </div>
        </header>
        <section class="mx-auto w-[min(100%,66.5625rem)] min-w-0">
          <div v-if="creator.unavailablePrimaryWorks?.length" class="card mb-4 p-4 text-muted" role="status">
            <p class="m-0">以下作品的主副本当前不可用，未自动切换或删除其他副本：</p>
            <ul><li v-for="work in creator.unavailablePrimaryWorks" :key="work.workId">{{ work.title }} · {{ work.reason }}</li></ul>
          </div>
          <div class="mb-3 flex items-center justify-start gap-6 border-b border-border pb-2.5 pt-1" data-test="creator-works-header">
            <button
              v-if="hasLikesTab"
              class="relative inline-flex cursor-pointer items-center border-0 bg-transparent p-0 transition-colors duration-[180ms]"
              :class="activeTab === 'works' ? 'text-text' : 'text-muted hover:text-text'"
              type="button"
              :aria-pressed="activeTab === 'works'"
              @click="setTab('works')"
            >
              <h2 class="m-0 text-[0.88rem] font-semibold tracking-[0.01em]" :class="activeTab === 'works' ? 'text-text' : 'text-muted'">
                {{ t('library.creatorAllWorksCount', { count: worksCount }) }}
              </h2>
              <span
                v-if="activeTab === 'works'"
                class="absolute -bottom-[0.68rem] left-0 right-0 h-[2px] rounded-full bg-current"
                aria-hidden="true"
              />
            </button>
            <h2 v-else class="m-0 text-[0.88rem] font-semibold tracking-[0.01em] text-muted">
              {{ t('library.creatorAllWorksCount', { count: worksCount }) }}
            </h2>
            <button
              v-if="hasLikesTab"
              class="relative inline-flex cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-[0.88rem] font-semibold tracking-[0.01em] transition-colors duration-[180ms]"
              :class="activeTab === 'likes' ? 'text-text' : 'text-muted hover:text-text'"
              type="button"
              :aria-label="likesStore.collectionLabel"
              :title="likesStore.collectionLabel"
              :aria-pressed="activeTab === 'likes'"
              @click="setTab('likes')"
            >
              <span class="i-fluent-heart-20-filled h-[1.05rem] w-[1.05rem]" aria-hidden="true" />
              <span>{{ likesStore.collectionLabel }} · {{ likedItems.length }}</span>
              <span
                v-if="activeTab === 'likes'"
                class="absolute -bottom-[0.68rem] left-0 right-0 h-[2px] rounded-full bg-current"
                aria-hidden="true"
              />
            </button>
          </div>
          <template v-if="activeTab === 'likes'">
            <div v-if="likesStore.loading" class="card mt-5 p-8 text-center">
              <p class="text-muted">{{ likesStore.loadingLabel }}</p>
            </div>
            <EmptyState
              v-else-if="likesReady && likedItems.length === 0"
              class="mt-5"
              :title="likesStore.emptyTitle"
              :description="likesStore.emptyDescription"
            />
            <FolderGrid
              v-else
              :items="likedItems"
              variant="posts"
              navigation-mode="post"
              album-grid
              show-work-labels
            />
          </template>
          <template v-else>
            <FolderGrid v-if="items.length" :items="items" variant="works" navigation-mode="canonical-work-gallery" :canonical-creator-id="creator.id" show-work-labels />
            <div v-else-if="!loading && !error" class="p-8 text-center text-muted">该博主当前没有可浏览作品。</div>
            <InfiniteLoader v-if="!error" :loading="loading" :has-more="hasMore" @load-more="loadMore" />
          </template>
        </section>
      </template>
      <div v-if="error" class="p-8 text-center" role="alert"><h2>无法加载博主图册</h2><p class="text-muted">{{ error }}</p><button class="btn" type="button" @click="loadMore">重试</button></div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, markRaw, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink, useRoute, useRouter, onBeforeRouteLeave } from 'vue-router';
import { fetchCanonicalCreatorWorks } from '../api/gallery';
import Avatar from '../components/Avatar.vue';
import EmptyState from '../components/EmptyState.vue';
import FolderGrid from '../components/FolderGrid.vue';
import InfiniteLoader from '../components/InfiniteLoader.vue';
import CreatorFolderActions from '../components/CreatorFolderActions.vue';
import { useAppStore } from '../stores/app';
import { useAuthStore } from '../stores/auth';
import { useLikesStore } from '../stores/likes';
import { parseCreatorGalleryLabel } from '../utils/creator-gallery-labels';
import { useCreatorReadingStore } from '../stores/creator-reading';
import type { CosGalleryCreator, CanonicalWorkSummary, FolderSummary } from '../types/api';
import { parsePositiveId, libraryReturnRoute } from '../utils/work-gallery';

const props = defineProps<{ creatorId: string }>();
const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const appStore = useAppStore();
const authStore = useAuthStore();
const likesStore = useLikesStore();
const reading = useCreatorReadingStore();
const creator = shallowRef<CosGalleryCreator | null>(null);
const items = ref<CanonicalWorkSummary[]>([]);
const total = ref(0);
const worksCount = computed(() => total.value);
const nextPage = ref(1);
const hasMore = ref(true);
const loading = ref(false);
const error = ref<string | null>(null);
let loadToken = 0;
let activeKey = '';
let generation = reading.generation;
const activeTab = computed<'works' | 'likes'>(() => (route.query.tab === 'likes' ? 'likes' : 'works'));
const likedItems = computed(() => likesStore.itemsForFolders(creator.value?.folderIds ?? []));
const hasLikesTab = computed(() => authStore.canUseSavedItems && likedItems.value.length > 0);
const likesReady = computed(() => !authStore.canUseSavedItems || (likesStore.initialized && !likesStore.loading));
const libraryReturn = computed(() => libraryReturnRoute(route.query, authStore.isAdmin));
const activeLabel = computed(() => parseCreatorGalleryLabel(route.query.label));
const updatedDate = computed(() => {
  const timestamp = creator.value?.latestImageMtimeMs ?? creator.value?.latestWorkAt;
  return timestamp ? new Date(timestamp).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '';
});

async function setTab(tab: 'works' | 'likes') {
  if (activeTab.value === tab) {
    return;
  }

  const nextQuery =
    tab === 'works'
      ? Object.fromEntries(Object.entries(route.query).filter(([key]) => key !== 'tab'))
      : { ...route.query, tab };

  await router.replace({
    name: 'canonical-creator',
    params: { creatorId: props.creatorId },
    query: nextQuery
  });
}

async function redirectInvalidLikesTab() {
  if (
    route.name !== 'canonical-creator' ||
    activeTab.value !== 'likes' ||
    !likesReady.value ||
    !creator.value ||
    hasLikesTab.value
  ) {
    return;
  }

  await router.replace({
    name: 'canonical-creator',
    params: { creatorId: props.creatorId },
    query: Object.fromEntries(Object.entries(route.query).filter(([key]) => key !== 'tab'))
  });
}

function save() {
  if (creator.value && activeKey && generation === reading.generation) reading.save(activeKey, { creator: creator.value, items: [...items.value], total: total.value, nextPage: nextPage.value, hasMore: hasMore.value, scrollY: window.scrollY });
}

function updateLocalFolder(folder: FolderSummary) {
  if (!creator.value) return;
  creator.value = { ...creator.value, localFolders: creator.value.localFolders?.map(item => item.id === folder.id ? { ...item, name: folder.name } : item) };
  save();
}

async function loadMore() {
  if (loading.value || !hasMore.value || appStore.isLibraryUnavailable) return;
  const id = parsePositiveId(props.creatorId);
  if (id === null) { error.value = '博主 ID 无效'; return; }
  const token = loadToken;
  const requestGeneration = reading.generation;
  const page = nextPage.value;
  error.value = null;
  loading.value = true;
  try {
    const payload = await fetchCanonicalCreatorWorks(id, page, 24);
    if (token !== loadToken || requestGeneration !== reading.generation) return;
    creator.value = payload.creator;
    const known = new Set(items.value.map(item => item.id));
    items.value.push(...payload.items.filter(item => !known.has(item.id)).map(item => markRaw(item)));
    total.value = payload.total;
    hasMore.value = payload.hasMore;
    nextPage.value = page + 1;
    if (page > 1 && route.name === 'canonical-creator') {
      await router.replace({ name: 'canonical-creator', params: { creatorId: String(id) }, query: { ...route.query, loaded: String(page), page: undefined } });
    }
  } catch (cause) {
    if (token === loadToken) error.value = cause instanceof Error ? cause.message : '无法加载博主图册';
  } finally {
    if (token === loadToken) loading.value = false;
  }
}

watch(() => [props.creatorId, reading.generation] as const, async ([id]) => {
  save();
  const token = ++loadToken;
  activeKey = id;
  generation = reading.generation;
  error.value = null;
  loading.value = false;
  const cached = reading.pages[id];
  creator.value = cached?.creator ?? null;
  items.value = cached ? [...cached.items] : [];
  total.value = cached?.total ?? 0;
  nextPage.value = cached?.nextPage ?? 1;
  hasMore.value = cached?.hasMore ?? true;
  if (cached) {
    await nextTick();
    requestAnimationFrame(() => { if (token === loadToken) window.scrollTo({ top: cached.scrollY }); });
  } else {
    const requested = parsePositiveId(route.query.loaded ?? route.query.page) ?? 1;
    do { await loadMore(); }
    while (token === loadToken && !error.value && !appStore.isLibraryUnavailable && hasMore.value && nextPage.value <= Math.min(requested, 1000));
  }
}, { immediate: true });
onMounted(() => {
  void likesStore.initialize();
});
watch(
  () => reading.lastCaptionUpdate,
  (update) => {
    if (!update || !items.value.some((item) => item.id === update.id)) return;
    items.value = items.value.map((item) => (item.id === update.id ? markRaw({ ...item, caption: update.caption }) : item));
  }
);
watch([() => route.name, creator, likesReady, hasLikesTab, activeTab], redirectInvalidLikesTab, { immediate: true });
onBeforeRouteLeave(save);
onBeforeUnmount(() => { loadToken += 1; });
</script>
