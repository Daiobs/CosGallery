<template>
  <div
    v-if="open"
    class="sc-modal-backdrop"
    data-test="smart-collection-editor-backdrop"
    @click.self="handleClose"
  >
    <section
      class="sc-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="smart-collection-editor-title"
      data-test="smart-collection-editor-modal"
      v-admission-dialog="{ close: handleClose, locked: saving }"
    >
      <header class="sc-modal__header">
        <div>
          <p class="sc-modal__eyebrow">{{ t('smartCollections.eyebrow') }}</p>
          <h2 id="smart-collection-editor-title" class="sc-modal__title">
            {{ isEdit ? t('smartCollections.editor.editTitle') : t('smartCollections.editor.createTitle') }}
          </h2>
        </div>
        <button
          type="button"
          class="sc-modal__close"
          :aria-label="t('common.close')"
          :disabled="saving"
          @click="handleClose"
        >
          ×
        </button>
      </header>

      <div class="sc-modal__body">
        <p v-if="saveError" class="sc-modal__alert" role="alert" data-test="smart-collection-editor-error">
          {{ saveError }}
        </p>

        <p
          v-if="unresolvedTagIds.length > 0"
          class="sc-modal__alert"
          role="alert"
          data-test="sc-editor-unresolved-tags-error"
        >
          {{
            t('smartCollections.editor.unresolvedTagsError', {
              tags: unresolvedTagIds.map((id) => tagName(id)).join(', ')
            })
          }}
        </p>

        <!-- Basic info -->
        <div class="sc-editor__grid">
          <label class="sc-editor__field">
            <span class="sc-editor__label">{{ t('smartCollections.editor.nameLabel') }} *</span>
            <input
              v-model="formName"
              type="text"
              maxlength="80"
              class="sc-editor__input"
              data-test="sc-editor-name"
              :placeholder="t('smartCollections.editor.namePlaceholder')"
            />
          </label>

          <label class="sc-editor__field">
            <span class="sc-editor__label">{{ t('smartCollections.editor.sortLabel') }}</span>
            <select v-model="formSortBy" class="sc-editor__input" data-test="sc-editor-sort">
              <option value="newest">{{ t('exploreFilters.sortNewest') }}</option>
              <option value="oldest">{{ t('exploreFilters.sortOldest') }}</option>
              <option value="media_count_desc">{{ t('exploreFilters.sortMediaCount') }}</option>
            </select>
          </label>
        </div>

        <label class="sc-editor__field">
          <span class="sc-editor__label">{{ t('smartCollections.editor.descriptionLabel') }}</span>
          <input
            v-model="formDescription"
            type="text"
            maxlength="300"
            class="sc-editor__input"
            data-test="sc-editor-description"
            :placeholder="t('smartCollections.editor.descriptionPlaceholder')"
          />
        </label>

        <label class="sc-editor__checkbox">
          <input v-model="formIsPinned" type="checkbox" data-test="sc-editor-pinned" />
          <span>{{ t('smartCollections.editor.pinLabel') }}</span>
        </label>

        <!-- Live preview bar -->
        <div class="sc-preview" data-test="sc-editor-preview">
          <div class="sc-preview__info">
            <span class="sc-preview__title">{{ t('smartCollections.editor.previewTitle') }}</span>
            <strong v-if="!hasCondition" class="sc-preview__muted">
              {{ t('smartCollections.editor.needConditionHint') }}
            </strong>
            <strong v-else-if="previewLoading" class="sc-preview__muted">
              {{ t('smartCollections.editor.previewLoading') }}
            </strong>
            <strong v-else-if="previewError" class="sc-preview__err">
              {{ previewError }}
            </strong>
            <strong v-else class="sc-preview__count" data-test="sc-editor-preview-count">
              {{ t('smartCollections.editor.previewCount', { count: previewResult?.itemCount ?? 0 }) }}
            </strong>
          </div>
          <div
            v-if="hasCondition && previewResult && previewResult.previewImages.length > 0"
            class="sc-preview__thumbs"
            data-test="sc-editor-preview-thumbs"
          >
            <img
              v-for="img in previewResult.previewImages"
              :key="img.postId"
              :src="img.thumbnailUrl"
              alt=""
              class="sc-preview__thumb"
            />
          </div>
        </div>

        <!-- Structured facets -->
        <div class="sc-section">
          <h3 class="sc-section__title">{{ t('smartCollections.editor.facetsTitle') }}</h3>
          <div class="sc-facets">
            <div class="sc-facet">
              <span class="sc-editor__label">{{ t('exploreFilters.categoryLabel') }}</span>
              <div class="sc-pills">
                <button
                  v-for="option in creatorGalleryLabelOptions"
                  :key="option.value"
                  type="button"
                  class="sc-pill"
                  :class="{ 'sc-pill--active': selectedLabels.has(option.value) }"
                  :data-test="`sc-editor-label-${option.value}`"
                  @click="toggleLabel(option.value)"
                >
                  {{ option.label }}
                </button>
              </div>
            </div>

            <div class="sc-facet">
              <span class="sc-editor__label">{{ t('exploreFilters.ratingLabel') }}</span>
              <div class="sc-pills">
                <button
                  type="button"
                  class="sc-pill"
                  :class="{ 'sc-pill--active': formRating === undefined }"
                  @click="formRating = undefined"
                >
                  {{ t('exploreFilters.anyOption') }}
                </button>
                <button
                  v-for="rating in RATINGS"
                  :key="rating"
                  type="button"
                  class="sc-pill"
                  :class="{ 'sc-pill--active': formRating === rating }"
                  :data-test="`sc-editor-rating-${rating}`"
                  @click="formRating = formRating === rating ? undefined : rating"
                >
                  {{ rating }}
                </button>
              </div>
            </div>

            <div class="sc-facet">
              <span class="sc-editor__label">{{ t('smartCollections.editor.videoLabel') }}</span>
              <div class="sc-pills">
                <button
                  type="button"
                  class="sc-pill"
                  :class="{ 'sc-pill--active': formHasVideo === undefined }"
                  @click="formHasVideo = undefined"
                >
                  {{ t('exploreFilters.anyOption') }}
                </button>
                <button
                  type="button"
                  class="sc-pill"
                  :class="{ 'sc-pill--active': formHasVideo === true }"
                  data-test="sc-editor-video-yes"
                  @click="formHasVideo = formHasVideo === true ? undefined : true"
                >
                  {{ t('exploreFilters.videoOnly') }}
                </button>
                <button
                  type="button"
                  class="sc-pill"
                  :class="{ 'sc-pill--active': formHasVideo === false }"
                  data-test="sc-editor-video-no"
                  @click="formHasVideo = formHasVideo === false ? undefined : false"
                >
                  {{ t('smartCollections.videoExcludedChip') }}
                </button>
              </div>
            </div>

            <div class="sc-facet">
              <span class="sc-editor__label">{{ t('exploreFilters.preferenceLabel') }}</span>
              <div class="sc-pills">
                <button
                  type="button"
                  class="sc-pill"
                  :class="{ 'sc-pill--active': formPreference === undefined }"
                  @click="formPreference = undefined"
                >
                  {{ t('exploreFilters.anyOption') }}
                </button>
                <button
                  type="button"
                  class="sc-pill"
                  :class="{ 'sc-pill--active': formPreference === 'liked' }"
                  data-test="sc-editor-pref-liked"
                  @click="formPreference = formPreference === 'liked' ? undefined : 'liked'"
                >
                  {{ t('exploreFilters.preferenceLiked') }}
                </button>
                <button
                  type="button"
                  class="sc-pill"
                  :class="{ 'sc-pill--active': formPreference === 'kept' }"
                  data-test="sc-editor-pref-kept"
                  @click="formPreference = formPreference === 'kept' ? undefined : 'kept'"
                >
                  {{ t('exploreFilters.preferenceKept') }}
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- Tag rules -->
        <div class="sc-section">
          <div class="sc-section__head">
            <h3 class="sc-section__title">{{ t('smartCollections.editor.tagsTitle') }}</h3>
            <div class="sc-pills" role="radiogroup" :aria-label="t('smartCollections.editor.tagBucketAria')">
              <button
                type="button"
                class="sc-pill"
                :class="{ 'sc-pill--active': activeTagBucket === 'tagAll' }"
                data-test="sc-editor-bucket-all"
                @click="activeTagBucket = 'tagAll'"
              >
                {{ t('smartCollections.editor.bucketAll') }} ({{ formTagAll.length }})
              </button>
              <button
                type="button"
                class="sc-pill"
                :class="{ 'sc-pill--active': activeTagBucket === 'tagAny' }"
                data-test="sc-editor-bucket-any"
                @click="activeTagBucket = 'tagAny'"
              >
                {{ t('smartCollections.editor.bucketAny') }} ({{ formTagAny.length }})
              </button>
              <button
                type="button"
                class="sc-pill"
                :class="{ 'sc-pill--active': activeTagBucket === 'tagExclude' }"
                data-test="sc-editor-bucket-exclude"
                @click="activeTagBucket = 'tagExclude'"
              >
                {{ t('smartCollections.editor.bucketExclude') }} ({{ formTagExclude.length }})
              </button>
            </div>
          </div>

          <!-- Selected tag buckets summary -->
          <div v-if="formTagAll.length || formTagAny.length || formTagExclude.length" class="sc-selected-tags">
            <span v-for="id in formTagAll" :key="`sel-all-${id}`" class="sc-sel-chip sc-sel-chip--all">
              {{ t('smartCollections.editor.bucketAllShort') }}: {{ tagName(id) }}
              <button type="button" class="sc-sel-chip__x" @click="removeTagFromBucket('tagAll', id)">×</button>
            </span>
            <span v-for="id in formTagAny" :key="`sel-any-${id}`" class="sc-sel-chip sc-sel-chip--any">
              {{ t('smartCollections.editor.bucketAnyShort') }}: {{ tagName(id) }}
              <button type="button" class="sc-sel-chip__x" @click="removeTagFromBucket('tagAny', id)">×</button>
            </span>
            <span v-for="id in formTagExclude" :key="`sel-exc-${id}`" class="sc-sel-chip sc-sel-chip--exclude">
              {{ t('smartCollections.editor.bucketExcludeShort') }}: {{ tagName(id) }}
              <button type="button" class="sc-sel-chip__x" @click="removeTagFromBucket('tagExclude', id)">×</button>
            </span>
          </div>

          <div class="sc-tag-controls">
            <div class="sc-pills">
              <button
                type="button"
                class="sc-pill"
                :class="{ 'sc-pill--active': tagNamespace === 'all' }"
                @click="tagNamespace = 'all'"
              >
                {{ t('workTags.namespaces.all') }}
              </button>
              <button
                v-for="ns in WORK_TAG_NAMESPACES"
                :key="ns"
                type="button"
                class="sc-pill"
                :class="{ 'sc-pill--active': tagNamespace === ns }"
                @click="tagNamespace = ns"
              >
                {{ t(`workTags.namespaces.${ns}`) }}
              </button>
            </div>
            <input
              v-model="tagQuery"
              type="search"
              class="sc-editor__input sc-tag-search"
              data-test="sc-editor-tag-search"
              :placeholder="t('exploreFilters.tagSearchPlaceholder')"
            />
          </div>

          <div v-if="filteredTags.length > 0" class="sc-tag-grid">
            <button
              v-for="tag in filteredTags"
              :key="tag.id"
              type="button"
              class="sc-tag-btn"
              :class="{
                'sc-tag-btn--all': formTagAll.includes(tag.id),
                'sc-tag-btn--any': formTagAny.includes(tag.id),
                'sc-tag-btn--exclude': formTagExclude.includes(tag.id)
              }"
              :data-test="`sc-editor-tag-${tag.id}`"
              @click="toggleTagInActiveBucket(tag.id)"
            >
              <span>{{ tag.displayName }}</span>
              <span class="sc-tag-btn__count">{{ tag.workCount }}</span>
            </button>
          </div>
          <p v-else class="sc-muted-text">{{ t('exploreFilters.noTagsYet') }}</p>
        </div>

        <!-- Creator picker -->
        <div class="sc-section">
          <div class="sc-section__head">
            <h3 class="sc-section__title">{{ t('smartCollections.editor.creatorsTitle') }}</h3>
            <input
              v-model="creatorQuery"
              type="search"
              class="sc-editor__input sc-tag-search"
              data-test="sc-editor-creator-search"
              :placeholder="t('smartCollections.editor.creatorSearchPlaceholder')"
            />
          </div>

          <div v-if="formCreatorIds.length > 0" class="sc-selected-tags">
            <span v-for="cid in formCreatorIds" :key="`sel-creator-${cid}`" class="sc-sel-chip">
              {{ creatorDisplayName(cid) }}
              <button type="button" class="sc-sel-chip__x" @click="removeCreator(cid)">×</button>
            </span>
          </div>

          <div v-if="creatorResults.length > 0" class="sc-tag-grid">
            <button
              v-for="creator in creatorResults"
              :key="creator.key"
              type="button"
              class="sc-tag-btn"
              :class="{ 'sc-tag-btn--all': formCreatorIds.includes(creator.canonicalCreatorId) }"
              :data-test="`sc-editor-creator-${creator.canonicalCreatorId}`"
              @click="toggleCreator(creator)"
            >
              <span>{{ creator.canonicalName ?? creator.name }}</span>
              <span class="sc-tag-btn__count">{{ creator.workCount }}</span>
            </button>
          </div>
        </div>
      </div>

      <footer class="sc-modal__footer">
        <button type="button" class="btn-secondary" :disabled="saving" @click="handleClose">
          {{ t('common.cancel') }}
        </button>
        <button
          type="button"
          class="btn-primary"
          data-test="sc-editor-submit"
          :disabled="saving || !canSubmit"
          @click="handleSubmit"
        >
          {{ saving ? t('common.saving') : isEdit ? t('common.saveChanges') : t('smartCollections.editor.createConfirm') }}
        </button>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { fetchCosGalleryCreators } from '../../api/gallery';
import { previewSmartCollectionFilter } from '../../api/smart-collections';
import { useSmartCollectionsStore } from '../../stores/smart-collections';
import { useWorkTagsStore } from '../../stores/work-tags';
import { vAdmissionDialog } from '../../utils/admission-dialog';
import { creatorGalleryLabelOptions } from '../../utils/creator-gallery-labels';
import { cleanSmartCollectionFilter, hasActiveSmartCollectionFilter } from '../../utils/smart-collections';
import type {
  ContentRating,
  CosGalleryCreator,
  CreatorGalleryLabel,
  SmartCollectionFilter,
  SmartCollectionPreviewResult,
  SmartCollectionSortBy,
  SmartCollectionSummary,
  WorkTagNamespace
} from '../../types/api';

const WORK_TAG_NAMESPACES: readonly WorkTagNamespace[] = ['ip', 'character', 'costume', 'theme', 'general'];
const RATINGS: readonly ContentRating[] = ['R15', 'R18'];

const props = withDefaults(
  defineProps<{
    open: boolean;
    collection?: SmartCollectionSummary | null;
    initialFilter?: SmartCollectionFilter | null;
    initialName?: string;
  }>(),
  {
    collection: null,
    initialFilter: null,
    initialName: ''
  }
);

const emit = defineEmits<{
  close: [];
  saved: [collection: SmartCollectionSummary];
}>();

const { t } = useI18n();
const smartCollectionsStore = useSmartCollectionsStore();
const workTagsStore = useWorkTagsStore();

const formName = ref('');
const formDescription = ref('');
const formIsPinned = ref(false);
const formSortBy = ref<SmartCollectionSortBy>('newest');
const formTagAll = ref<number[]>([]);
const formTagAny = ref<number[]>([]);
const formTagExclude = ref<number[]>([]);
const formCreatorIds = ref<number[]>([]);
const formLabels = ref<CreatorGalleryLabel[]>([]);
const formRating = ref<ContentRating | undefined>(undefined);
const formHasVideo = ref<boolean | undefined>(undefined);
const formPreference = ref<'liked' | 'kept' | undefined>(undefined);

type CanonicalCreatorOption = CosGalleryCreator & {
  identityType: 'creator';
  canonicalCreatorId: number;
};

function isCanonicalCreatorOption(item: CosGalleryCreator): item is CanonicalCreatorOption {
  return (
    item.identityType === 'creator' &&
    typeof item.canonicalCreatorId === 'number' &&
    Number.isInteger(item.canonicalCreatorId) &&
    item.canonicalCreatorId > 0
  );
}

const activeTagBucket = ref<'tagAll' | 'tagAny' | 'tagExclude'>('tagAll');
const tagNamespace = ref<WorkTagNamespace | 'all'>('all');
const tagQuery = ref('');
const creatorQuery = ref('');
const creatorResults = ref<CanonicalCreatorOption[]>([]);
const knownCreatorNames = ref<Map<number, string>>(new Map());

const saving = ref(false);
const saveError = ref<string | null>(null);
const previewLoading = ref(false);
const previewError = ref<string | null>(null);
const previewResult = ref<SmartCollectionPreviewResult | null>(null);

let previewTimer: ReturnType<typeof setTimeout> | null = null;
let creatorTimer: ReturnType<typeof setTimeout> | null = null;
let previewSeq = 0;
let creatorSeq = 0;
let saveSeq = 0;
const sessionMode = ref<'create' | 'edit'>('create');
const sessionTargetId = ref<number | null>(null);

const isEdit = computed(() => props.collection !== null);
const selectedLabels = computed(() => new Set(formLabels.value));

const currentFilter = computed<SmartCollectionFilter>(() =>
  cleanSmartCollectionFilter({
    tagAll: formTagAll.value,
    tagAny: formTagAny.value,
    tagExclude: formTagExclude.value,
    creatorIds: formCreatorIds.value,
    creatorGalleryLabels: formLabels.value,
    contentRating: formRating.value,
    hasVideo: formHasVideo.value,
    creatorPreference: formPreference.value,
    sortBy: formSortBy.value
  })
);

const unresolvedTagIds = computed<number[]>(() => {
  if (!workTagsStore.loaded) return [];
  const seen = new Set<number>();
  const missing: number[] = [];
  for (const id of [...formTagAll.value, ...formTagAny.value, ...formTagExclude.value]) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (!workTagsStore.byId.has(id)) {
      missing.push(id);
    }
  }
  return missing;
});

const targetMismatch = computed(
  () =>
    props.open &&
    (sessionMode.value === 'edit'
      ? (props.collection?.id ?? null) !== sessionTargetId.value
      : props.collection !== null)
);

const hasCondition = computed(() => hasActiveSmartCollectionFilter(currentFilter.value));
const canSubmit = computed(
  () =>
    formName.value.trim().length > 0 &&
    hasCondition.value &&
    unresolvedTagIds.value.length === 0 &&
    !targetMismatch.value
);

const filteredTags = computed(() => {
  const q = tagQuery.value.trim().toLowerCase();
  return workTagsStore.items
    .filter((item) => {
      if (tagNamespace.value !== 'all' && item.namespace !== tagNamespace.value) {
        return false;
      }
      if (!q) return true;
      return (
        item.displayName.toLowerCase().includes(q) ||
        item.normalizedName.includes(q) ||
        item.slug.toLowerCase().includes(q) ||
        item.aliases.some(
          (alias) => alias.isEnabled !== false && (alias.alias.toLowerCase().includes(q) || alias.normalizedAlias.includes(q))
        )
      );
    })
    .slice(0, 60);
});

function tagName(id: number): string {
  const fromStore = workTagsStore.byId.get(id)?.displayName;
  if (fromStore) return fromStore;
  const fromCollection = props.collection?.resolvedTags.find((item) => item.id === id)?.displayName;
  return fromCollection ?? `#${id}`;
}

function creatorDisplayName(id: number): string {
  return knownCreatorNames.value.get(id) ?? `#${id}`;
}

function hydrateForm() {
  saveError.value = null;
  previewError.value = null;
  previewResult.value = null;
  tagQuery.value = '';
  creatorQuery.value = '';
  creatorResults.value = [];
  activeTagBucket.value = 'tagAll';
  tagNamespace.value = 'all';

  const names = new Map<number, string>();
  if (props.collection) {
    sessionMode.value = 'edit';
    sessionTargetId.value = props.collection.id;
    formName.value = props.collection.name;
    formDescription.value = props.collection.description ?? '';
    formIsPinned.value = props.collection.isPinned;
    const f = props.collection.filter;
    formSortBy.value = f.sortBy ?? 'newest';
    formTagAll.value = [...(f.tagAll ?? [])];
    formTagAny.value = [...(f.tagAny ?? [])];
    formTagExclude.value = [...(f.tagExclude ?? [])];
    formCreatorIds.value = [...(f.creatorIds ?? [])];
    formLabels.value = [...(f.creatorGalleryLabels ?? [])];
    formRating.value = f.contentRating;
    formHasVideo.value = f.hasVideo;
    formPreference.value = f.creatorPreference;
    for (const c of props.collection.resolvedCreators) {
      names.set(c.id, c.canonicalName);
    }
  } else {
    sessionMode.value = 'create';
    sessionTargetId.value = null;
    const f = props.initialFilter ?? {};
    formName.value = props.initialName ?? '';
    formDescription.value = '';
    formIsPinned.value = false;
    formSortBy.value = f.sortBy ?? 'newest';
    formTagAll.value = [...(f.tagAll ?? [])];
    formTagAny.value = [...(f.tagAny ?? [])];
    formTagExclude.value = [...(f.tagExclude ?? [])];
    formCreatorIds.value = [...(f.creatorIds ?? [])];
    formLabels.value = [...(f.creatorGalleryLabels ?? [])];
    formRating.value = f.contentRating;
    formHasVideo.value = f.hasVideo;
    formPreference.value = f.creatorPreference;
  }
  knownCreatorNames.value = names;
}

function schedulePreview() {
  if (previewTimer) {
    clearTimeout(previewTimer);
    previewTimer = null;
  }
  previewSeq += 1;
  if (!props.open) {
    previewLoading.value = false;
    return;
  }
  if (!hasCondition.value) {
    previewLoading.value = false;
    previewError.value = null;
    previewResult.value = null;
    return;
  }
  const snapshot = currentFilter.value;
  const seq = previewSeq;
  previewLoading.value = true;
  previewError.value = null;
  previewTimer = setTimeout(async () => {
    previewTimer = null;
    try {
      const result = await previewSmartCollectionFilter(snapshot);
      if (seq !== previewSeq || !props.open || !hasCondition.value) return;
      previewResult.value = result;
      previewError.value = null;
    } catch (error) {
      if (seq !== previewSeq || !props.open || !hasCondition.value) return;
      previewResult.value = null;
      previewError.value = error instanceof Error ? error.message : t('smartCollections.actionError');
    } finally {
      if (seq === previewSeq) {
        previewLoading.value = false;
      }
    }
  }, 180);
}

function resetAsyncState() {
  if (previewTimer) {
    clearTimeout(previewTimer);
    previewTimer = null;
  }
  if (creatorTimer) {
    clearTimeout(creatorTimer);
    creatorTimer = null;
  }
  previewSeq += 1;
  creatorSeq += 1;
  saveSeq += 1;
  saving.value = false;
  previewLoading.value = false;
  previewResult.value = null;
  previewError.value = null;
  saveError.value = null;
}

watch(
  [() => props.open, () => props.collection?.id ?? null],
  ([isOpen, nextTargetId], previous) => {
    const prevOpen = previous ? previous[0] : false;
    if (!isOpen) {
      resetAsyncState();
      sessionMode.value = 'create';
      sessionTargetId.value = null;
      return;
    }
    if (!prevOpen) {
      void workTagsStore.ensureLoaded();
      hydrateForm();
      schedulePreview();
      return;
    }
    const expectedId = sessionMode.value === 'edit' ? sessionTargetId.value : null;
    if (nextTargetId !== expectedId) {
      resetAsyncState();
      if (!saving.value) {
        emit('close');
      }
    }
  },
  { immediate: true }
);

watch(
  () => JSON.stringify(currentFilter.value),
  () => {
    if (props.open) {
      schedulePreview();
    }
  }
);

watch(creatorQuery, (value) => {
  if (creatorTimer) {
    clearTimeout(creatorTimer);
    creatorTimer = null;
  }
  creatorSeq += 1;
  const q = value.trim();
  if (!q || !props.open) {
    creatorResults.value = [];
    return;
  }
  const seq = creatorSeq;
  creatorTimer = setTimeout(async () => {
    creatorTimer = null;
    try {
      const res = await fetchCosGalleryCreators(undefined, q, 1, 20);
      if (seq !== creatorSeq || !props.open) return;
      const canonicalItems = res.items.filter(isCanonicalCreatorOption);
      creatorResults.value = canonicalItems;
      const nextMap = new Map(knownCreatorNames.value);
      for (const item of canonicalItems) {
        nextMap.set(item.canonicalCreatorId, item.canonicalName ?? item.name);
      }
      knownCreatorNames.value = nextMap;
    } catch {
      if (seq === creatorSeq) creatorResults.value = [];
    }
  }, 200);
});

onUnmounted(() => {
  if (previewTimer) clearTimeout(previewTimer);
  if (creatorTimer) clearTimeout(creatorTimer);
  previewSeq += 1;
  creatorSeq += 1;
  saveSeq += 1;
});

function toggleLabel(label: CreatorGalleryLabel) {
  if (formLabels.value.includes(label)) {
    formLabels.value = formLabels.value.filter((item) => item !== label);
  } else {
    formLabels.value = [...formLabels.value, label];
  }
}

function toggleTagInActiveBucket(tagId: number) {
  const bucket = activeTagBucket.value;
  if (bucket === 'tagAll') {
    if (formTagAll.value.includes(tagId)) {
      formTagAll.value = formTagAll.value.filter((id) => id !== tagId);
    } else {
      formTagAll.value = [...formTagAll.value, tagId];
      formTagExclude.value = formTagExclude.value.filter((id) => id !== tagId);
    }
    return;
  }
  if (bucket === 'tagAny') {
    if (formTagAny.value.includes(tagId)) {
      formTagAny.value = formTagAny.value.filter((id) => id !== tagId);
    } else {
      formTagAny.value = [...formTagAny.value, tagId];
      formTagExclude.value = formTagExclude.value.filter((id) => id !== tagId);
    }
    return;
  }
  if (formTagExclude.value.includes(tagId)) {
    formTagExclude.value = formTagExclude.value.filter((id) => id !== tagId);
  } else {
    formTagExclude.value = [...formTagExclude.value, tagId];
    formTagAll.value = formTagAll.value.filter((id) => id !== tagId);
    formTagAny.value = formTagAny.value.filter((id) => id !== tagId);
  }
}

function removeTagFromBucket(bucket: 'tagAll' | 'tagAny' | 'tagExclude', tagId: number) {
  if (bucket === 'tagAll') formTagAll.value = formTagAll.value.filter((id) => id !== tagId);
  else if (bucket === 'tagAny') formTagAny.value = formTagAny.value.filter((id) => id !== tagId);
  else formTagExclude.value = formTagExclude.value.filter((id) => id !== tagId);
}

function toggleCreator(creator: CanonicalCreatorOption) {
  const creatorId = creator.canonicalCreatorId;
  const nextMap = new Map(knownCreatorNames.value);
  nextMap.set(creatorId, creator.canonicalName ?? creator.name);
  knownCreatorNames.value = nextMap;
  if (formCreatorIds.value.includes(creatorId)) {
    formCreatorIds.value = formCreatorIds.value.filter((id) => id !== creatorId);
  } else {
    formCreatorIds.value = [...formCreatorIds.value, creatorId];
  }
}

function removeCreator(creatorId: number) {
  formCreatorIds.value = formCreatorIds.value.filter((id) => id !== creatorId);
}

function handleClose() {
  if (saving.value) return;
  emit('close');
}

async function handleSubmit() {
  if (saving.value) return;
  const liveTargetId = props.collection?.id ?? null;
  if (
    (sessionMode.value === 'edit' && (sessionTargetId.value === null || liveTargetId !== sessionTargetId.value)) ||
    (sessionMode.value === 'create' && liveTargetId !== null)
  ) {
    saveError.value = t('smartCollections.editor.targetChangedError');
    return;
  }
  if (!canSubmit.value) return;
  const expectedTargetId = sessionMode.value === 'edit' ? sessionTargetId.value : null;
  const seq = ++saveSeq;
  saving.value = true;
  saveError.value = null;
  try {
    const payload = {
      name: formName.value.trim(),
      description: formDescription.value.trim() || null,
      filter: currentFilter.value,
      isPinned: formIsPinned.value
    };
    const saved =
      expectedTargetId !== null
        ? await smartCollectionsStore.updateCollection(expectedTargetId, payload)
        : await smartCollectionsStore.createCollection(payload);
    if (seq !== saveSeq) return;
    emit('saved', saved);
  } catch (error) {
    if (seq !== saveSeq) return;
    saveError.value = error instanceof Error ? error.message : t('smartCollections.actionError');
  } finally {
    if (seq === saveSeq) {
      saving.value = false;
    }
  }
}
</script>

<style scoped>
.sc-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 120;
  display: grid;
  place-items: center;
  padding: 1rem;
  background: rgba(8, 11, 18, 0.64);
  backdrop-filter: blur(4px);
}

.sc-modal {
  display: flex;
  flex-direction: column;
  width: min(100%, 46rem);
  max-height: min(90dvh, 56rem);
  border: 1px solid var(--border);
  border-radius: 1.15rem;
  background: var(--surface);
  color: var(--text);
  box-shadow: 0 28px 70px rgba(0, 0, 0, 0.34);
  overflow: hidden;
}

.sc-modal__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding: 1rem 1.25rem;
  border-bottom: 1px solid var(--border);
}

.sc-modal__eyebrow {
  margin: 0;
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--muted);
}

.sc-modal__title {
  margin: 0.2rem 0 0;
  font-size: 1.15rem;
  font-weight: 700;
}

.sc-modal__close {
  width: 2rem;
  height: 2rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface-alt);
  color: var(--text);
  font-size: 1.2rem;
  line-height: 1;
  cursor: pointer;
}

.sc-modal__body {
  display: grid;
  gap: 0.95rem;
  padding: 1.1rem 1.25rem;
  overflow-y: auto;
}

.sc-modal__alert {
  margin: 0;
  padding: 0.65rem 0.85rem;
  border: 1px solid var(--status-danger-border);
  border-radius: 0.75rem;
  background: var(--status-danger-bg);
  color: var(--status-danger-strong);
  font-size: 0.86rem;
}

.sc-editor__grid {
  display: grid;
  grid-template-columns: minmax(0, 1.5fr) minmax(0, 1fr);
  gap: 0.75rem;
}

.sc-editor__field {
  display: grid;
  gap: 0.3rem;
}

.sc-editor__label {
  font-size: 0.74rem;
  font-weight: 700;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.sc-editor__input {
  width: 100%;
  border: 1px solid var(--border);
  border-radius: 0.65rem;
  padding: 0.48rem 0.72rem;
  background: var(--surface-alt);
  color: var(--text);
  font-size: 0.9rem;
}

.sc-editor__checkbox {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  font-size: 0.86rem;
  cursor: pointer;
}

.sc-preview {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.75rem 0.9rem;
  border: 1px solid var(--border);
  border-radius: 0.85rem;
  background: var(--surface-alt);
}

.sc-preview__info {
  display: grid;
  gap: 0.15rem;
}

.sc-preview__title {
  font-size: 0.74rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
}

.sc-preview__count {
  font-size: 0.95rem;
  color: var(--text);
}

.sc-preview__muted {
  font-size: 0.84rem;
  font-weight: 500;
  color: var(--muted);
}

.sc-preview__err {
  font-size: 0.84rem;
  color: var(--status-danger-strong);
}

.sc-preview__thumbs {
  display: flex;
  gap: 0.35rem;
}

.sc-preview__thumb {
  width: 2.85rem;
  height: 2.85rem;
  border-radius: 0.5rem;
  object-fit: cover;
  border: 1px solid var(--border);
}

.sc-section {
  display: grid;
  gap: 0.6rem;
  padding-top: 0.75rem;
  border-top: 1px solid var(--border);
}

.sc-section__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.sc-section__title {
  margin: 0;
  font-size: 0.9rem;
  font-weight: 700;
}

.sc-facets {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem 1.25rem;
}

.sc-facet {
  display: grid;
  gap: 0.32rem;
}

.sc-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
}

.sc-pill {
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.22rem 0.62rem;
  background: var(--surface-alt);
  color: var(--text);
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
}

.sc-pill--active {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--on-accent);
}

.sc-selected-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}

.sc-sel-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  border-radius: 999px;
  padding: 0.2rem 0.55rem;
  font-size: 0.76rem;
  font-weight: 600;
  background: var(--surface-hover);
  color: var(--text);
}

.sc-sel-chip--all {
  background: var(--accent-soft);
}

.sc-sel-chip--any {
  background: color-mix(in srgb, var(--accent-soft) 55%, var(--surface-alt) 45%);
  border: 1px dashed var(--accent);
}

.sc-sel-chip--exclude {
  background: var(--status-danger-bg);
  color: var(--status-danger-strong);
}

.sc-sel-chip__x {
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 0;
  line-height: 1;
}

.sc-tag-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

.sc-tag-search {
  width: min(100%, 15rem);
  margin-left: auto;
  border-radius: 999px;
  padding: 0.28rem 0.72rem;
  font-size: 0.82rem;
}

.sc-tag-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  max-height: 9rem;
  overflow-y: auto;
}

.sc-tag-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.22rem 0.58rem;
  background: var(--surface-alt);
  color: var(--text);
  font-size: 0.78rem;
  cursor: pointer;
}

.sc-tag-btn--all {
  border-color: var(--accent);
  background: var(--accent-soft);
  font-weight: 600;
}

.sc-tag-btn--any {
  border-color: var(--accent);
  border-style: dashed;
  background: color-mix(in srgb, var(--accent-soft) 60%, var(--surface-alt) 40%);
  font-weight: 600;
}

.sc-tag-btn--exclude {
  border-color: var(--status-danger-border);
  background: var(--status-danger-bg);
  color: var(--status-danger-strong);
  font-weight: 600;
}

.sc-tag-btn__count {
  color: var(--muted);
  font-size: 0.72rem;
}

.sc-muted-text {
  margin: 0;
  font-size: 0.82rem;
  color: var(--muted);
}

.sc-modal__footer {
  display: flex;
  justify-content: flex-end;
  gap: 0.6rem;
  padding: 0.85rem 1.25rem;
  border-top: 1px solid var(--border);
}

@media (max-width: 640px) {
  .sc-editor__grid {
    grid-template-columns: 1fr;
  }
}
</style>
