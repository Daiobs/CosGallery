<template>
  <section
    v-if="tags.length > 0 || (canEdit && workId)"
    class="work-tag-bar"
    :aria-label="t('workTags.sectionAria')"
    data-test="work-tag-bar"
  >
    <div class="work-tag-bar__row">
      <div class="work-tag-bar__chips">
        <span
          v-for="tag in tags"
          :key="tag.id"
          class="work-tag-chip"
          :class="`work-tag-chip--${tag.namespace}`"
          data-test="work-tag-chip"
          :data-tag-slug="tag.slug"
        >
          <RouterLink
            class="work-tag-chip__link"
            :to="{ path: '/explore', query: { tags: tag.slug } }"
          >
            <span class="work-tag-chip__ns">{{ t(`workTags.namespaces.${tag.namespace}`) }}</span>
            <span>{{ tag.displayName }}</span>
          </RouterLink>
          <button
            v-if="canEdit && workId"
            type="button"
            class="work-tag-chip__remove"
            data-test="work-tag-remove"
            :aria-label="t('workTags.removeAria', { name: tag.displayName })"
            :title="tag.source && tag.source !== 'manual' ? t('workTags.removeAutoTitle') : t('workTags.removeAria', { name: tag.displayName })"
            :disabled="busyTagId === tag.id || busy"
            @click.stop="handleDetach(tag)"
          >
            ×
          </button>
        </span>

        <span
          v-if="tags.length === 0 && canEdit"
          class="work-tag-bar__empty"
          data-test="work-tag-empty"
        >
          {{ t('workTags.emptyEditable') }}
        </span>
      </div>

      <div v-if="canEdit && workId" ref="pickerRoot" class="work-tag-bar__controls">
        <button
          type="button"
          class="work-tag-bar__btn"
          :class="{ 'work-tag-bar__btn--active': pickerOpen }"
          data-test="work-tag-add-toggle"
          :aria-expanded="pickerOpen"
          @click="togglePicker"
        >
          + {{ t('workTags.addTag') }}
        </button>
        <button
          type="button"
          class="work-tag-bar__btn"
          :class="{ 'work-tag-bar__btn--active': pinnedExpanded }"
          data-test="work-tag-pinned-toggle"
          :aria-expanded="pinnedExpanded"
          @click="togglePinnedBar"
        >
          {{ t('workTags.pinnedToggle') }}
          <span v-if="pinnedItems.length > 0" class="work-tag-bar__count">{{ pinnedItems.length }}</span>
        </button>
        <RouterLink
          class="work-tag-bar__btn work-tag-bar__manage-link"
          to="/work-tags"
          data-test="work-tag-manage-link"
        >
          {{ t('workTags.manageTagsLink') }} ↗
        </RouterLink>

        <div
          v-if="pickerOpen"
          class="work-tag-picker"
          role="dialog"
          :aria-label="t('workTags.addTag')"
          data-test="work-tag-picker"
        >
          <div class="work-tag-picker__namespaces" role="group" :aria-label="t('workTags.sectionAria')">
            <button
              v-for="ns in WORK_TAG_NAMESPACES"
              :key="ns"
              type="button"
              class="work-tag-picker__ns-btn"
              :class="[
                `work-tag-picker__ns-btn--${ns}`,
                { 'work-tag-picker__ns-btn--active': selectedNamespace === ns }
              ]"
              :data-test="`work-tag-ns-${ns}`"
              @click="selectedNamespace = ns"
            >
              {{ t(`workTags.namespaces.${ns}`) }}
            </button>
          </div>

          <input
            ref="searchInputRef"
            v-model="searchText"
            type="search"
            class="work-tag-picker__input"
            data-test="work-tag-search-input"
            :placeholder="t('workTags.searchPlaceholder')"
            @keydown.enter="handleEnter"
          />

          <div class="work-tag-picker__list">
            <p v-if="workTagsStore.error" class="work-tag-picker__empty" role="alert">
              {{ t('workTags.loadError') }}
              <button type="button" class="work-tag-bar__btn" data-test="work-tag-retry" @click.stop="retryDictionary">
                {{ t('common.retry') }}
              </button>
            </p>
            <p v-else-if="!dictionaryReady" class="work-tag-picker__empty" role="status">{{ t('common.loading') }}</p>
            <button
              v-if="canCreateInline"
              type="button"
              class="work-tag-picker__create"
              data-test="work-tag-create-attach"
              :disabled="busy"
              @click="handleCreateAndAttach"
            >
              + {{ t('workTags.createAndAttach', { name: `${t(`workTags.namespaces.${selectedNamespace}`)}: ${trimmedSearch}` }) }}
            </button>

            <div
              v-for="candidate in filteredCandidates"
              :key="candidate.id"
              class="work-tag-picker__option"
              data-test="work-tag-picker-option"
            >
              <button
                type="button"
                class="work-tag-picker__option-main"
                :disabled="busy || attachedIdSet.has(candidate.id)"
                @click="handleAttachExisting(candidate)"
              >
                <span class="work-tag-picker__dot" :class="`work-tag-picker__dot--${candidate.namespace}`" />
                <span class="truncate">{{ candidate.displayName }}</span>
                <span class="work-tag-picker__meta">
                  {{ attachedIdSet.has(candidate.id) ? '✓' : candidate.workCount }}
                </span>
              </button>
              <button
                type="button"
                class="work-tag-picker__pin"
                :class="{ 'work-tag-picker__pin--active': candidate.isPinned }"
                :aria-label="candidate.isPinned ? t('workTags.unpinTag') : t('workTags.pinTag')"
                :title="candidate.isPinned ? t('workTags.unpinTag') : t('workTags.pinTag')"
                data-test="work-tag-pin-toggle"
                :disabled="busy"
                @click.stop="handleTogglePin(candidate)"
              >
                ★
              </button>
            </div>

            <p
              v-if="dictionaryReady && filteredCandidates.length === 0 && !canCreateInline"
              class="work-tag-picker__empty"
            >
              {{ t('workTags.noMatches') }}
            </p>
          </div>
        </div>
      </div>
    </div>

    <div
      v-if="canEdit && workId && pinnedExpanded"
      class="work-tag-bar__pinned"
      data-test="work-tag-pinned-bar"
    >
      <template v-if="pinnedItems.length > 0">
        <button
          v-for="tag in pinnedItems"
          :key="tag.id"
          type="button"
          class="work-tag-pinned-pill"
          :class="[
            `work-tag-pinned-pill--${tag.namespace}`,
            { 'work-tag-pinned-pill--attached': attachedIdSet.has(tag.id) }
          ]"
          :aria-pressed="attachedIdSet.has(tag.id)"
          data-test="work-tag-pinned-item"
          :data-tag-id="tag.id"
          :disabled="busyTagId === tag.id || busy"
          @click="handleTogglePinnedAttachment(tag)"
        >
          <span>{{ attachedIdSet.has(tag.id) ? '✓' : '+' }}</span>
          <span>{{ tag.displayName }}</span>
        </button>
      </template>
      <p v-else class="work-tag-bar__pinned-empty">
        {{ t('workTags.pinnedEmpty') }}
      </p>
    </div>

    <p v-if="actionError" role="alert" class="work-tag-bar__error" data-test="work-tag-error">
      {{ actionError }}
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink } from 'vue-router';
import { useWorkTagsStore } from '../stores/work-tags';
import type { WorkTagChip, WorkTagDefinitionSummary, WorkTagNamespace } from '../types/api';

const WORK_TAG_NAMESPACES: readonly WorkTagNamespace[] = ['ip', 'character', 'costume', 'theme', 'general'];

const props = defineProps<{
  workId: number | null;
  tags: WorkTagChip[];
  canEdit: boolean;
}>();

const emit = defineEmits<{
  updated: [tags: WorkTagChip[]];
}>();

const { t } = useI18n();
const workTagsStore = useWorkTagsStore();

const pickerRoot = ref<HTMLElement | null>(null);
const searchInputRef = ref<HTMLInputElement | null>(null);
const pickerOpen = ref(false);
const pinnedExpanded = ref(false);
const selectedNamespace = ref<WorkTagNamespace>('theme');
const searchText = ref('');
const busy = ref(false);
const busyTagId = ref<number | null>(null);
const actionError = ref<string | null>(null);

const pinnedItems = computed(() => workTagsStore.pinnedItems);
const attachedIdSet = computed(() => new Set(props.tags.map((item) => item.id)));
const trimmedSearch = computed(() => searchText.value.trim());

const dictionaryReady = computed(() => workTagsStore.loaded && !workTagsStore.loading && !workTagsStore.error);
const filteredCandidates = computed(() => {
  if (!dictionaryReady.value) return [];
  const q = trimmedSearch.value.toLowerCase();
  const list = workTagsStore.items.filter((item) => {
    if (!q) {
      return item.namespace === selectedNamespace.value;
    }
    return (
      item.displayName.toLowerCase().includes(q) ||
      item.normalizedName.includes(q) ||
      item.slug.toLowerCase().includes(q) ||
      item.aliases.some((alias) => alias.isEnabled !== false && (alias.alias.toLowerCase().includes(q) || alias.normalizedAlias.includes(q)))
    );
  });
  // Enter and the visible list must agree even when partial matches fill the first 30 rows.
  if (q) {
    const exact = list.find(item => item.namespace === selectedNamespace.value && isExactCandidateMatch(item, q))
      ?? list.find(item => isExactCandidateMatch(item, q));
    if (exact && exact !== list[0]) {
      list.splice(list.indexOf(exact), 1);
      list.unshift(exact);
    }
  }
  return list.slice(0, 30);
});

const canCreateInline = computed(() => {
  const q = trimmedSearch.value;
  if (!q || !dictionaryReady.value) return false;
  const qLc = q.toLowerCase();
  return !workTagsStore.items.some(
    (item) =>
      item.namespace === selectedNamespace.value &&
      (item.displayName.toLowerCase() === qLc || item.normalizedName === qLc)
  );
});

async function togglePicker() {
  pickerOpen.value = !pickerOpen.value;
  actionError.value = null;
  if (pickerOpen.value) {
    void workTagsStore.ensureLoaded();
    await nextTick();
    searchInputRef.value?.focus();
  }
}

function retryDictionary() {
  searchInputRef.value?.focus();
  void workTagsStore.ensureLoaded(true);
}

function togglePinnedBar() {
  pinnedExpanded.value = !pinnedExpanded.value;
  if (pinnedExpanded.value) {
    void workTagsStore.ensureLoaded();
  }
}

async function handleAttachExisting(candidate: WorkTagDefinitionSummary) {
  if (!props.workId || busy.value || attachedIdSet.value.has(candidate.id)) return;
  busy.value = true;
  busyTagId.value = candidate.id;
  actionError.value = null;
  try {
    const nextTags = await workTagsStore.attachTags(props.workId, { tagIds: [candidate.id] });
    emit('updated', nextTags);
    searchText.value = '';
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : t('workTags.actionError');
  } finally {
    busy.value = false;
    busyTagId.value = null;
  }
}

async function handleCreateAndAttach() {
  if (!props.workId || !canCreateInline.value || busy.value) return;
  busy.value = true;
  actionError.value = null;
  try {
    const nextTags = await workTagsStore.attachTags(props.workId, {
      createTag: {
        namespace: selectedNamespace.value,
        displayName: trimmedSearch.value
      }
    });
    emit('updated', nextTags);
    searchText.value = '';
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : t('workTags.actionError');
  } finally {
    busy.value = false;
  }
}

function isExactCandidateMatch(item: WorkTagDefinitionSummary, queryLc: string): boolean {
  if (!queryLc) return false;
  if (
    item.displayName.toLowerCase() === queryLc ||
    item.normalizedName === queryLc ||
    item.slug.toLowerCase() === queryLc
  ) {
    return true;
  }
  return item.aliases.some(
    (alias) =>
      alias.isEnabled !== false &&
      (alias.alias.toLowerCase() === queryLc || alias.normalizedAlias === queryLc)
  );
}

async function handleEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (event.repeat || !trimmedSearch.value || !dictionaryReady.value) return;

  const candidates = filteredCandidates.value;
  const first = candidates[0];
  if (!first) {
    if (canCreateInline.value) await handleCreateAndAttach();
    return;
  }
  // An attached exact match must not silently select an unrelated partial match.
  const target = isExactCandidateMatch(first, trimmedSearch.value.toLowerCase())
    ? first : candidates.find(item => !attachedIdSet.value.has(item.id));
  if (target) await handleAttachExisting(target);
}

async function handleDetach(tag: { id: number }) {
  if (!props.workId || busy.value) return;
  busy.value = true;
  busyTagId.value = tag.id;
  actionError.value = null;
  try {
    const nextTags = await workTagsStore.detachTag(props.workId, tag.id);
    emit('updated', nextTags);
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : t('workTags.actionError');
  } finally {
    busy.value = false;
    busyTagId.value = null;
  }
}

async function handleTogglePinnedAttachment(tag: WorkTagDefinitionSummary) {
  if (attachedIdSet.value.has(tag.id)) {
    await handleDetach(tag);
  } else {
    await handleAttachExisting(tag);
  }
}

async function handleTogglePin(tag: WorkTagDefinitionSummary) {
  if (busy.value) return;
  busy.value = true;
  actionError.value = null;
  try {
    await workTagsStore.togglePinned(tag);
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : t('workTags.actionError');
  } finally {
    busy.value = false;
  }
}

function handleDocumentClick(event: MouseEvent) {
  if (!pickerOpen.value || !pickerRoot.value) return;
  const target = event.target as Node | null;
  if (target && !pickerRoot.value.contains(target)) {
    pickerOpen.value = false;
  }
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && pickerOpen.value) {
    pickerOpen.value = false;
  }
}

onMounted(() => {
  if (props.canEdit && props.workId) {
    void workTagsStore.ensureLoaded();
  }
  document.addEventListener('click', handleDocumentClick);
  document.addEventListener('keydown', handleKeydown);
});

onBeforeUnmount(() => {
  document.removeEventListener('click', handleDocumentClick);
  document.removeEventListener('keydown', handleKeydown);
});
</script>

<style scoped>
.work-tag-bar {
  display: grid;
  gap: 0.5rem;
  margin-top: 0.65rem;
}

.work-tag-bar__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
}

.work-tag-bar__chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
}

.work-tag-bar__empty {
  color: var(--muted);
  font-size: 0.8rem;
}

.work-tag-chip {
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--text);
  font-size: 0.76rem;
  line-height: 1.25;
  overflow: hidden;
}

.work-tag-chip--ip {
  border-color: rgb(99 102 241 / 40%);
  background: rgb(99 102 241 / 12%);
}

.work-tag-chip--character {
  border-color: rgb(236 72 153 / 40%);
  background: rgb(236 72 153 / 12%);
}

.work-tag-chip--costume {
  border-color: rgb(245 158 11 / 42%);
  background: rgb(245 158 11 / 13%);
}

.work-tag-chip--theme {
  border-color: rgb(20 184 166 / 42%);
  background: rgb(20 184 166 / 12%);
}

.work-tag-chip--general {
  border-color: rgb(100 116 139 / 40%);
  background: rgb(100 116 139 / 12%);
}

.work-tag-chip__link {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.22rem 0.55rem;
  color: inherit;
  text-decoration: none;
}

.work-tag-chip__link:hover {
  text-decoration: underline;
}

.work-tag-chip__ns {
  font-size: 0.68rem;
  opacity: 0.72;
  font-weight: 600;
}

.work-tag-chip__remove {
  border: 0;
  background: transparent;
  color: inherit;
  opacity: 0.72;
  padding: 0.16rem 0.45rem 0.16rem 0.12rem;
  cursor: pointer;
  font-size: 0.88rem;
  line-height: 1;
}

.work-tag-chip__remove:hover:not(:disabled) {
  opacity: 1;
}

.work-tag-bar__controls {
  position: relative;
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
}

.work-tag-bar__btn {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  border: 1px dashed var(--border);
  border-radius: 999px;
  padding: 0.22rem 0.62rem;
  background: transparent;
  color: var(--muted);
  font-size: 0.76rem;
  font-weight: 600;
  cursor: pointer;
}

.work-tag-bar__btn:hover,
.work-tag-bar__btn--active {
  border-style: solid;
  border-color: var(--accent);
  color: var(--text);
  background: var(--surface);
}

.work-tag-bar__manage-link {
  text-decoration: none;
}

.work-tag-bar__count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 1.1rem;
  padding: 0 0.28rem;
  border-radius: 999px;
  background: var(--surface-alt);
  font-size: 0.7rem;
}

.work-tag-picker {
  position: absolute;
  top: calc(100% + 0.4rem);
  left: 0;
  z-index: 25;
  width: min(21rem, calc(100vw - 2rem));
  display: grid;
  gap: 0.5rem;
  padding: 0.65rem;
  border: 1px solid var(--border);
  border-radius: 0.85rem;
  background: var(--surface);
  box-shadow: var(--shadow);
}

.work-tag-picker__namespaces {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
}

.work-tag-picker__ns-btn {
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.16rem 0.5rem;
  background: var(--surface-alt);
  color: var(--muted);
  font-size: 0.72rem;
  font-weight: 600;
  cursor: pointer;
}

.work-tag-picker__ns-btn--active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--text);
}

.work-tag-picker__input {
  width: 100%;
  border: 1px solid var(--border);
  border-radius: 0.55rem;
  padding: 0.42rem 0.65rem;
  background: var(--surface-alt);
  color: var(--text);
  font-size: 0.84rem;
}

.work-tag-picker__list {
  display: grid;
  gap: 0.2rem;
  max-height: 14rem;
  overflow-y: auto;
}

.work-tag-picker__create {
  border: 1px dashed var(--accent);
  border-radius: 0.55rem;
  padding: 0.42rem 0.6rem;
  background: var(--accent-soft);
  color: var(--text);
  font-size: 0.8rem;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}

.work-tag-picker__option {
  display: flex;
  align-items: center;
  gap: 0.25rem;
}

.work-tag-picker__option-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 0.45rem;
  border: 0;
  border-radius: 0.5rem;
  padding: 0.36rem 0.5rem;
  background: transparent;
  color: var(--text);
  font-size: 0.82rem;
  text-align: left;
  cursor: pointer;
}

.work-tag-picker__option-main:hover:not(:disabled) {
  background: var(--surface-hover);
}

.work-tag-picker__option-main:disabled {
  opacity: 0.6;
  cursor: default;
}

.work-tag-picker__dot {
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 999px;
  flex-shrink: 0;
  background: var(--muted);
}

.work-tag-picker__dot--ip { background: #6366f1; }
.work-tag-picker__dot--character { background: #ec4899; }
.work-tag-picker__dot--costume { background: #f59e0b; }
.work-tag-picker__dot--theme { background: #14b8a6; }
.work-tag-picker__dot--general { background: #64748b; }

.work-tag-picker__meta {
  margin-left: auto;
  color: var(--muted);
  font-size: 0.74rem;
}

.work-tag-picker__pin {
  border: 0;
  background: transparent;
  color: var(--muted);
  padding: 0.25rem 0.35rem;
  border-radius: 0.4rem;
  cursor: pointer;
  font-size: 0.84rem;
}

.work-tag-picker__pin--active {
  color: #f59e0b;
}

.work-tag-picker__empty {
  margin: 0.25rem 0;
  color: var(--muted);
  font-size: 0.8rem;
}

.work-tag-bar__pinned {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
  padding: 0.5rem 0.65rem;
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  background: var(--surface-alt);
}

.work-tag-pinned-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.2rem 0.58rem;
  background: var(--surface);
  color: var(--text);
  font-size: 0.76rem;
  font-weight: 600;
  cursor: pointer;
}

.work-tag-pinned-pill--attached {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.work-tag-bar__pinned-empty {
  margin: 0;
  color: var(--muted);
  font-size: 0.78rem;
}

.work-tag-bar__error {
  margin: 0;
  color: var(--status-danger-text);
  font-size: 0.8rem;
}
</style>
