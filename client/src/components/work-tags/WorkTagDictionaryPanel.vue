<template>
  <section class="tag-dict" data-test="work-tag-dictionary-panel">
    <!-- Top toolbar -->
    <div class="tag-dict__toolbar">
      <div class="tag-dict__pills" role="group" :aria-label="t('workTagsManage.filterNamespaceAria')">
        <button
          type="button"
          class="tag-dict__pill"
          :class="{ 'tag-dict__pill--active': activeNamespace === 'all' }"
          data-test="dict-ns-all"
          @click="activeNamespace = 'all'"
        >
          {{ t('workTags.namespaces.all') }} ({{ workTagsStore.items.length }})
        </button>
        <button
          v-for="ns in WORK_TAG_NAMESPACES"
          :key="ns"
          type="button"
          class="tag-dict__pill"
          :class="{ 'tag-dict__pill--active': activeNamespace === ns }"
          :data-test="`dict-ns-${ns}`"
          @click="activeNamespace = ns"
        >
          {{ t(`workTags.namespaces.${ns}`) }} ({{ workTagsStore.countsByNamespace[ns] ?? 0 }})
        </button>
      </div>

      <div class="tag-dict__actions">
        <input
          v-model="searchQuery"
          type="search"
          class="tag-dict__search"
          data-test="dict-search-input"
          :placeholder="t('workTagsManage.searchPlaceholder')"
        />
        <button
          type="button"
          class="btn-primary tag-dict__btn"
          data-test="dict-create-toggle"
          @click="showCreateForm = !showCreateForm"
        >
          + {{ t('workTagsManage.createTag') }}
        </button>
        <button
          type="button"
          class="btn-secondary tag-dict__btn"
          data-test="work-tags-seed-btn"
          :disabled="busy"
          @click="$emit('seed-builtin')"
        >
          {{ t('workTagsManage.seedBuiltin') }}
        </button>
      </div>
    </div>

    <!-- Auto-tag on ingest setting bar -->
    <div v-if="autoSettings" class="tag-dict__setting-bar">
      <label class="tag-dict__toggle-label">
        <input
          type="checkbox"
          :checked="autoSettings.autoTagOnIngest"
          :disabled="busy"
          data-test="work-tags-auto-ingest-toggle"
          @change="handleToggleAutoIngest"
        />
        <span>{{ t('workTagsManage.autoTagOnIngestLabel') }}</span>
      </label>
      <span class="tag-dict__meta-text">
        {{ t('workTagsManage.dictionaryMeta', { dict: autoSettings.dictionaryVersion, count: autoSettings.builtinSeedCount }) }}
      </span>
    </div>

    <!-- Inline create form -->
    <form
      v-if="showCreateForm"
      class="tag-dict__form-card"
      data-test="dict-create-form"
      @submit.prevent="handleCreate"
    >
      <h3 class="tag-dict__form-title">{{ t('workTagsManage.createTagTitle') }}</h3>
      <div class="tag-dict__form-grid">
        <label class="tag-dict__field">
          <span>{{ t('workTagsManage.namespaceLabel') }}</span>
          <select v-model="createForm.namespace" class="tag-dict__input" data-test="create-tag-namespace">
            <option v-for="ns in WORK_TAG_NAMESPACES" :key="ns" :value="ns">
              {{ t(`workTags.namespaces.${ns}`) }}
            </option>
          </select>
        </label>
        <label class="tag-dict__field">
          <span>{{ t('workTagsManage.displayNameLabel') }}</span>
          <input
            v-model="createForm.displayName"
            type="text"
            required
            maxlength="80"
            class="tag-dict__input"
            data-test="create-tag-name"
            :placeholder="t('workTagsManage.displayNamePlaceholder')"
          />
        </label>
        <label class="tag-dict__field">
          <span>{{ t('workTagsManage.impliedParentLabel') }}</span>
          <select v-model="createForm.impliedTagId" class="tag-dict__input" data-test="create-tag-implied">
            <option :value="null">{{ t('workTagsManage.noImpliedParent') }}</option>
            <option v-for="parent in eligibleParentTags(null)" :key="parent.id" :value="parent.id">
              [{{ t(`workTags.namespaces.${parent.namespace}`) }}] {{ parent.displayName }}
            </option>
          </select>
        </label>
        <label class="tag-dict__field">
          <span>{{ t('workTagsManage.initialAliasesLabel') }}</span>
          <input
            v-model="createForm.aliasesText"
            type="text"
            class="tag-dict__input"
            data-test="create-tag-aliases"
            :placeholder="t('workTagsManage.initialAliasesPlaceholder')"
          />
        </label>
      </div>
      <div class="tag-dict__form-footer">
        <label class="tag-dict__toggle-label">
          <input v-model="createForm.isPinned" type="checkbox" data-test="create-tag-pinned" />
          <span>{{ t('workTagsManage.pinShortcutLabel') }}</span>
        </label>
        <div class="tag-dict__btn-group">
          <button type="button" class="btn-secondary tag-dict__btn" @click="showCreateForm = false">
            {{ t('common.cancel') }}
          </button>
          <button
            type="submit"
            class="btn-primary tag-dict__btn"
            data-test="create-tag-submit"
            :disabled="busy || !createForm.displayName.trim()"
          >
            {{ t('workTagsManage.createConfirm') }}
          </button>
        </div>
      </div>
    </form>

    <!-- Tag list -->
    <div v-if="filteredTags.length === 0" class="tag-dict__empty" data-test="dict-empty">
      <p>{{ t('workTagsManage.emptyList') }}</p>
    </div>

    <div v-else class="tag-dict__list">
      <article
        v-for="tag in filteredTags"
        :key="tag.id"
        class="tag-card"
        :data-test="`tag-card-${tag.id}`"
      >
        <div class="tag-card__header">
          <div class="tag-card__title-group">
            <span class="tag-ns-badge" :class="`tag-ns-badge--${tag.namespace}`">
              {{ t(`workTags.namespaces.${tag.namespace}`) }}
            </span>
            <strong class="tag-card__name">{{ tag.displayName }}</strong>
            <code class="tag-card__slug">{{ tag.slug }}</code>
            <span v-if="tag.impliedTagDisplayName" class="tag-card__implied">
              → {{ tag.impliedTagDisplayName }}
            </span>
            <span v-if="tag.isBuiltin" class="tag-card__builtin">{{ t('workTagsManage.builtinBadge') }}</span>
          </div>

          <div class="tag-card__controls">
            <RouterLink
              class="tag-card__count-link"
              :to="{ path: '/explore', query: { tags: tag.slug } }"
              :title="t('workTagsManage.viewTaggedWorks')"
            >
              {{ t('workTagsManage.workCountLabel', { count: tag.workCount }) }}
            </RouterLink>
            <button
              type="button"
              class="tag-card__icon-btn"
              :class="{ 'tag-card__icon-btn--pinned': tag.isPinned }"
              :title="tag.isPinned ? t('workTags.unpinTag') : t('workTags.pinTag')"
              :disabled="busy"
              data-test="tag-row-pin"
              @click="handleTogglePin(tag)"
            >
              ★
            </button>
            <button
              type="button"
              class="tag-card__action-btn"
              data-test="tag-row-edit"
              @click="toggleEdit(tag)"
            >
              {{ editingTagId === tag.id ? t('common.close') : t('workTagsManage.editBtn') }}
            </button>
            <button
              type="button"
              class="tag-card__action-btn"
              data-test="tag-row-merge"
              @click="toggleMerge(tag)"
            >
              {{ mergingTagId === tag.id ? t('common.close') : t('workTagsManage.mergeBtn') }}
            </button>
            <button
              type="button"
              class="tag-card__action-btn tag-card__action-btn--danger"
              data-test="tag-row-delete"
              :disabled="busy"
              @click="startDelete(tag)"
            >
              {{ t('workTagsManage.deleteBtn') }}
            </button>
          </div>
        </div>

        <!-- Primary displayName rule + Aliases row -->
        <div class="tag-card__aliases">
          <span
            class="alias-pill alias-pill--primary"
            :class="{ 'alias-pill--disabled': isPrimaryRuleDisabled(tag) }"
            data-test="primary-rule-pill"
          >
            <button
              type="button"
              class="alias-pill__toggle"
              data-test="primary-rule-toggle"
              :disabled="busy"
              :title="
                isPrimaryRuleDisabled(tag)
                  ? t('workTagsManage.primaryRuleEnableTitle')
                  : t('workTagsManage.primaryRuleDisableTitle')
              "
              @click="handleTogglePrimaryRuleEnabled(tag)"
            >
              <span class="alias-pill__badge">{{ t('workTagsManage.primaryRuleBadge') }}</span>
              <span>{{ tag.displayName }}</span>
            </button>
            <select
              class="alias-pill__mode"
              data-test="primary-rule-mode"
              :value="primaryRuleMatchMode(tag)"
              :disabled="busy"
              :aria-label="t('workTagsManage.primaryRuleModeAria', { name: tag.displayName })"
              @change="handleChangePrimaryRuleMode(tag, ($event.target as HTMLSelectElement).value as WorkTagMatchMode)"
            >
              <option value="auto">{{ t('workTagsManage.matchModes.auto') }}</option>
              <option value="requires_ip">{{ t('workTagsManage.matchModes.requires_ip') }}</option>
              <option value="search_only">{{ t('workTagsManage.matchModes.search_only') }}</option>
            </select>
          </span>
          <span
            v-for="alias in secondaryAliases(tag)"
            :key="alias.id"
            class="alias-pill"
            :class="{ 'alias-pill--disabled': alias.isEnabled === false }"
            :data-test="`alias-pill-${alias.id}`"
          >
            <button
              type="button"
              class="alias-pill__toggle"
              data-test="alias-toggle-btn"
              :disabled="busy"
              :title="alias.isEnabled === false ? t('workTagsManage.enableAliasTitle') : t('workTagsManage.disableAliasTitle')"
              @click="handleToggleAliasEnabled(tag.id, alias)"
            >
              {{ alias.alias }}
            </button>
            <select
              class="alias-pill__mode"
              data-test="alias-mode-select"
              :value="alias.matchMode ?? 'auto'"
              :disabled="busy"
              :aria-label="t('workTagsManage.aliasMatchModeAria', { alias: alias.alias })"
              @change="handleChangeAliasMode(tag.id, alias.id, ($event.target as HTMLSelectElement).value as WorkTagMatchMode)"
            >
              <option value="auto">{{ t('workTagsManage.matchModes.auto') }}</option>
              <option value="requires_ip">{{ t('workTagsManage.matchModes.requires_ip') }}</option>
              <option value="search_only">{{ t('workTagsManage.matchModes.search_only') }}</option>
            </select>
            <button
              type="button"
              class="alias-pill__remove"
              data-test="alias-remove-btn"
              :disabled="busy"
              :aria-label="t('workTagsManage.removeAliasAria', { alias: alias.alias })"
              @click="handleRemoveAlias(tag.id, alias.id)"
            >
              ×
            </button>
          </span>
          <span v-if="secondaryAliases(tag).length === 0" class="tag-card__no-alias">
            {{ t('workTagsManage.noAliases') }}
          </span>
        </div>

        <!-- Inline Edit panel -->
        <div v-if="editingTagId === tag.id" class="tag-card__subpanel" data-test="tag-edit-panel">
          <div class="tag-dict__form-grid">
            <label class="tag-dict__field">
              <span>{{ t('workTagsManage.namespaceLabel') }}</span>
              <select v-model="editForm.namespace" class="tag-dict__input" data-test="edit-tag-namespace">
                <option v-for="ns in WORK_TAG_NAMESPACES" :key="ns" :value="ns">
                  {{ t(`workTags.namespaces.${ns}`) }}
                </option>
              </select>
            </label>
            <label class="tag-dict__field">
              <span>{{ t('workTagsManage.displayNameLabel') }}</span>
              <input v-model="editForm.displayName" type="text" class="tag-dict__input" data-test="edit-tag-name" />
            </label>
            <label class="tag-dict__field">
              <span>{{ t('workTagsManage.impliedParentLabel') }}</span>
              <select v-model="editForm.impliedTagId" class="tag-dict__input" data-test="edit-tag-implied">
                <option :value="null">{{ t('workTagsManage.noImpliedParent') }}</option>
                <option v-for="parent in eligibleParentTags(tag.id)" :key="parent.id" :value="parent.id">
                  [{{ t(`workTags.namespaces.${parent.namespace}`) }}] {{ parent.displayName }}
                </option>
              </select>
            </label>
            <label class="tag-dict__field">
              <span>{{ t('workTagsManage.addAliasLabel') }}</span>
              <div class="tag-card__inline-add">
                <input
                  v-model="editForm.newAlias"
                  type="text"
                  class="tag-dict__input"
                  data-test="edit-add-alias-input"
                  :placeholder="t('workTagsManage.addAliasPlaceholder')"
                />
                <select v-model="editForm.newAliasMode" class="tag-dict__input tag-card__mode-select" data-test="edit-add-alias-mode">
                  <option value="auto">{{ t('workTagsManage.matchModes.auto') }}</option>
                  <option value="requires_ip">{{ t('workTagsManage.matchModes.requires_ip') }}</option>
                  <option value="search_only">{{ t('workTagsManage.matchModes.search_only') }}</option>
                </select>
              </div>
            </label>
          </div>
          <div class="tag-dict__btn-group">
            <button type="button" class="btn-secondary tag-dict__btn" @click="editingTagId = null">
              {{ t('common.cancel') }}
            </button>
            <button
              type="button"
              class="btn-primary tag-dict__btn"
              data-test="edit-tag-save"
              :disabled="busy || !editForm.displayName.trim()"
              @click="handleSaveEdit(tag.id)"
            >
              {{ t('common.save') }}
            </button>
          </div>
        </div>

        <!-- Inline Merge panel -->
        <div v-if="mergingTagId === tag.id" class="tag-card__subpanel" data-test="tag-merge-panel">
          <p class="tag-card__hint">{{ t('workTagsManage.mergeExplain', { name: tag.displayName }) }}</p>
          <div class="tag-dict__form-grid">
            <label class="tag-dict__field">
              <span>{{ t('workTagsManage.mergeTargetLabel') }}</span>
              <select
                v-model="mergeForm.targetTagId"
                class="tag-dict__input"
                data-test="merge-target-select"
                @change="mergeConflictCollections = []"
              >
                <option :value="null">{{ t('workTagsManage.mergeTargetPlaceholder') }}</option>
                <option
                  v-for="target in workTagsStore.items.filter((item) => item.id !== tag.id)"
                  :key="target.id"
                  :value="target.id"
                >
                  [{{ t(`workTags.namespaces.${target.namespace}`) }}] {{ target.displayName }} ({{ target.workCount }})
                </option>
              </select>
            </label>
            <label class="tag-dict__toggle-label">
              <input v-model="mergeForm.keepSourceNameAsAlias" type="checkbox" data-test="merge-keep-alias" />
              <span>{{ t('workTagsManage.mergeKeepAliasLabel') }}</span>
            </label>
          </div>
          <div
            v-if="mergeConflictCollections.length > 0"
            role="alert"
            class="tag-card__conflict-box"
            data-test="merge-conflict-list"
          >
            <p class="tag-card__hint">
              {{ t('workTagsManage.mergeConflictPrompt', { count: mergeConflictCollections.length }) }}
            </p>
            <ul class="tag-card__conflict-list">
              <li v-for="col in mergeConflictCollections" :key="col.id">{{ col.name }}</li>
            </ul>
          </div>
          <div class="tag-dict__btn-group">
            <button type="button" class="btn-secondary tag-dict__btn" @click="cancelMerge">
              {{ t('common.cancel') }}
            </button>
            <button
              type="button"
              class="btn-primary tag-dict__btn"
              data-test="merge-confirm-btn"
              :disabled="busy || !mergeForm.targetTagId"
              @click="handleConfirmMerge(tag.id)"
            >
              {{ t('workTagsManage.mergeConfirmBtn') }}
            </button>
          </div>
        </div>

        <!-- Inline Delete Confirmation panel -->
        <div v-if="deletingTagId === tag.id" class="tag-card__subpanel tag-card__subpanel--danger" data-test="tag-delete-panel">
          <p class="tag-card__hint">
            {{
              deleteConflictCollections.length > 0
                ? t('workTagsManage.deleteConflictPrompt', { count: deleteConflictCollections.length })
                : t('workTagsManage.deleteConfirmPrompt', { name: tag.displayName, count: tag.workCount })
            }}
          </p>
          <ul v-if="deleteConflictCollections.length > 0" class="tag-card__conflict-list">
            <li v-for="col in deleteConflictCollections" :key="col.id">{{ col.name }}</li>
          </ul>
          <div class="tag-dict__btn-group">
            <button type="button" class="btn-secondary tag-dict__btn" @click="cancelDelete">
              {{ t('common.cancel') }}
            </button>
            <button
              type="button"
              class="btn-danger tag-dict__btn"
              data-test="delete-confirm-btn"
              :disabled="busy"
              @click="handleConfirmDelete(tag.id, deleteConflictCollections.length > 0)"
            >
              {{ deleteConflictCollections.length > 0 ? t('workTagsManage.deleteForceBtn') : t('workTagsManage.deleteConfirmBtn') }}
            </button>
          </div>
        </div>
      </article>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink } from 'vue-router';
import { useWorkTagsStore } from '../../stores/work-tags';
import type {
  WorkTagAliasSummary,
  WorkTagAutoTagSettings,
  WorkTagDefinitionSummary,
  WorkTagMatchMode,
  WorkTagNamespace
} from '../../types/api';

const WORK_TAG_NAMESPACES: readonly WorkTagNamespace[] = ['ip', 'character', 'costume', 'theme', 'general'];

const props = defineProps<{
  autoSettings: WorkTagAutoTagSettings | null;
  busy: boolean;
}>();

const emit = defineEmits<{
  'seed-builtin': [];
  'toggle-auto-ingest': [enabled: boolean];
  notice: [message: string];
  error: [message: string];
}>();

const { t } = useI18n();
const workTagsStore = useWorkTagsStore();

const activeNamespace = ref<WorkTagNamespace | 'all'>('all');
const searchQuery = ref('');
const showCreateForm = ref(false);
const editingTagId = ref<number | null>(null);
const mergingTagId = ref<number | null>(null);
const deletingTagId = ref<number | null>(null);
const deleteConflictCollections = ref<Array<{ id: number; slug: string; name: string }>>([]);
const mergeConflictCollections = ref<Array<{ id: number; slug: string; name: string }>>([]);

const createForm = reactive({
  namespace: 'theme' as WorkTagNamespace,
  displayName: '',
  impliedTagId: null as number | null,
  aliasesText: '',
  isPinned: false
});

const editForm = reactive({
  namespace: 'theme' as WorkTagNamespace,
  displayName: '',
  impliedTagId: null as number | null,
  newAlias: '',
  newAliasMode: 'auto' as WorkTagMatchMode
});

const mergeForm = reactive({
  targetTagId: null as number | null,
  keepSourceNameAsAlias: true
});

const filteredTags = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return workTagsStore.items.filter((item) => {
    if (activeNamespace.value !== 'all' && item.namespace !== activeNamespace.value) {
      return false;
    }
    if (!q) {
      return true;
    }
    return (
      item.displayName.toLowerCase().includes(q) ||
      item.normalizedName.includes(q) ||
      item.slug.toLowerCase().includes(q) ||
      item.aliases.some(
        (alias) => alias.alias.toLowerCase().includes(q) || alias.normalizedAlias.includes(q)
      )
    );
  });
});

function eligibleParentTags(selfId: number | null): WorkTagDefinitionSummary[] {
  return workTagsStore.items.filter((item) => item.id !== selfId && item.impliedTagId === null);
}

function handleToggleAutoIngest(event: Event) {
  const checked = (event.target as HTMLInputElement).checked;
  emit('toggle-auto-ingest', checked);
}

async function handleCreate() {
  const name = createForm.displayName.trim();
  if (!name) return;
  try {
    const aliases = createForm.aliasesText
      .split(/[,，\n]/u)
      .map((s) => s.trim())
      .filter(Boolean);
    await workTagsStore.createTag({
      namespace: createForm.namespace,
      displayName: name,
      impliedTagId: createForm.impliedTagId,
      isPinned: createForm.isPinned,
      aliases
    });
    createForm.displayName = '';
    createForm.aliasesText = '';
    createForm.impliedTagId = null;
    createForm.isPinned = false;
    showCreateForm.value = false;
    emit('notice', t('workTagsManage.createdNotice', { name }));
  } catch (error) {
    emit('error', error instanceof Error ? error.message : t('workTags.actionError'));
  }
}

async function handleTogglePin(tag: WorkTagDefinitionSummary) {
  try {
    await workTagsStore.togglePinned(tag);
  } catch (error) {
    emit('error', error instanceof Error ? error.message : t('workTags.actionError'));
  }
}

function toggleEdit(tag: WorkTagDefinitionSummary) {
  mergingTagId.value = null;
  deletingTagId.value = null;
  if (editingTagId.value === tag.id) {
    editingTagId.value = null;
    return;
  }
  editingTagId.value = tag.id;
  editForm.namespace = tag.namespace;
  editForm.displayName = tag.displayName;
  editForm.impliedTagId = tag.impliedTagId;
  editForm.newAlias = '';
  editForm.newAliasMode = 'auto';
}

async function handleSaveEdit(tagId: number) {
  try {
    const addAliases = editForm.newAlias.trim()
      ? [{ alias: editForm.newAlias.trim(), matchMode: editForm.newAliasMode }]
      : undefined;
    await workTagsStore.updateDefinition(tagId, {
      namespace: editForm.namespace,
      displayName: editForm.displayName.trim(),
      impliedTagId: editForm.impliedTagId,
      ...(addAliases ? { addAliases } : {})
    });
    editingTagId.value = null;
    emit('notice', t('workTagsManage.updatedNotice'));
  } catch (error) {
    emit('error', error instanceof Error ? error.message : t('workTags.actionError'));
  }
}

function primaryOverrideAlias(tag: WorkTagDefinitionSummary): WorkTagAliasSummary | undefined {
  return tag.aliases.find((alias) => alias.normalizedAlias === tag.normalizedName);
}

function secondaryAliases(tag: WorkTagDefinitionSummary): WorkTagAliasSummary[] {
  return tag.aliases.filter((alias) => alias.normalizedAlias !== tag.normalizedName);
}

function isPrimaryRuleDisabled(tag: WorkTagDefinitionSummary): boolean {
  const override = primaryOverrideAlias(tag);
  return override !== undefined && (override.isEnabled === false || override.matchMode === 'search_only');
}

function primaryRuleMatchMode(tag: WorkTagDefinitionSummary): WorkTagMatchMode {
  return primaryOverrideAlias(tag)?.matchMode ?? 'auto';
}

async function handleTogglePrimaryRuleEnabled(tag: WorkTagDefinitionSummary) {
  try {
    const existing = primaryOverrideAlias(tag);
    if (existing) {
      const currentlyDisabled = existing.isEnabled === false || existing.matchMode === 'search_only';
      const nextEnabled = currentlyDisabled;
      const nextMode: WorkTagMatchMode =
        currentlyDisabled && existing.matchMode === 'search_only' ? 'auto' : existing.matchMode ?? 'auto';
      await workTagsStore.updateAlias(tag.id, existing.id, { isEnabled: nextEnabled, matchMode: nextMode });
    } else {
      await workTagsStore.updateDefinition(tag.id, {
        addAliases: [{ alias: tag.displayName, matchMode: 'auto', isEnabled: false }]
      });
    }
  } catch (error) {
    emit('error', error instanceof Error ? error.message : t('workTags.actionError'));
  }
}

async function handleChangePrimaryRuleMode(tag: WorkTagDefinitionSummary, matchMode: WorkTagMatchMode) {
  try {
    const existing = primaryOverrideAlias(tag);
    if (existing) {
      await workTagsStore.updateAlias(tag.id, existing.id, {
        matchMode,
        ...(matchMode !== 'search_only' && existing.isEnabled === false ? { isEnabled: true } : {})
      });
    } else {
      await workTagsStore.updateDefinition(tag.id, {
        addAliases: [{ alias: tag.displayName, matchMode, isEnabled: true }]
      });
    }
  } catch (error) {
    emit('error', error instanceof Error ? error.message : t('workTags.actionError'));
  }
}

async function handleToggleAliasEnabled(tagId: number, alias: WorkTagAliasSummary) {
  try {
    await workTagsStore.updateAlias(tagId, alias.id, { isEnabled: alias.isEnabled === false });
  } catch (error) {
    emit('error', error instanceof Error ? error.message : t('workTags.actionError'));
  }
}

async function handleChangeAliasMode(tagId: number, aliasId: number, matchMode: WorkTagMatchMode) {
  try {
    await workTagsStore.updateAlias(tagId, aliasId, { matchMode });
  } catch (error) {
    emit('error', error instanceof Error ? error.message : t('workTags.actionError'));
  }
}

async function handleRemoveAlias(tagId: number, aliasId: number) {
  try {
    await workTagsStore.updateDefinition(tagId, { removeAliasIds: [aliasId] });
  } catch (error) {
    emit('error', error instanceof Error ? error.message : t('workTags.actionError'));
  }
}

function toggleMerge(tag: WorkTagDefinitionSummary) {
  editingTagId.value = null;
  deletingTagId.value = null;
  mergeConflictCollections.value = [];
  if (mergingTagId.value === tag.id) {
    mergingTagId.value = null;
    return;
  }
  mergingTagId.value = tag.id;
  mergeForm.targetTagId = null;
  mergeForm.keepSourceNameAsAlias = true;
}

function cancelMerge() {
  mergingTagId.value = null;
  mergeConflictCollections.value = [];
}

async function handleConfirmMerge(sourceTagId: number) {
  if (!mergeForm.targetTagId) return;
  mergeConflictCollections.value = [];
  try {
    const result = await workTagsStore.mergeDefinitions(sourceTagId, {
      targetTagId: mergeForm.targetTagId,
      keepSourceNameAsAlias: mergeForm.keepSourceNameAsAlias
    });
    cancelMerge();
    emit(
      'notice',
      t('workTagsManage.mergedNotice', {
        target: result.targetTag.displayName,
        works: result.migratedWorks,
        aliases: result.migratedAliases
      })
    );
  } catch (error) {
    const payload = (error as { payload?: { code?: string; smartCollections?: Array<{ id: number; slug: string; name: string }> } })?.payload;
    if (
      payload?.code === 'WORK_TAG_MERGE_SMART_COLLECTION_CONFLICT' &&
      Array.isArray(payload.smartCollections) &&
      payload.smartCollections.length > 0
    ) {
      mergeConflictCollections.value = payload.smartCollections;
      return;
    }
    emit('error', error instanceof Error ? error.message : t('workTags.actionError'));
  }
}

function startDelete(tag: WorkTagDefinitionSummary) {
  editingTagId.value = null;
  mergingTagId.value = null;
  deleteConflictCollections.value = [];
  deletingTagId.value = deletingTagId.value === tag.id ? null : tag.id;
}

function cancelDelete() {
  deletingTagId.value = null;
  deleteConflictCollections.value = [];
}

async function handleConfirmDelete(tagId: number, force: boolean) {
  try {
    await workTagsStore.removeDefinition(tagId, force);
    cancelDelete();
    emit('notice', t('workTagsManage.deletedNotice'));
  } catch (error) {
    const payload = (error as { payload?: { code?: string; smartCollections?: Array<{ id: number; slug: string; name: string }> } })?.payload;
    if (payload?.code === 'WORK_TAG_IN_USE' && Array.isArray(payload.smartCollections) && payload.smartCollections.length > 0) {
      deleteConflictCollections.value = payload.smartCollections;
      return;
    }
    emit('error', error instanceof Error ? error.message : t('workTags.actionError'));
  }
}
</script>

<style scoped>
.tag-dict {
  display: grid;
  gap: 1rem;
}

.tag-dict__toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}

.tag-dict__pills {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}

.tag-dict__pill {
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.3rem 0.7rem;
  background: var(--surface-alt);
  color: var(--text);
  font-size: 0.8rem;
  font-weight: 600;
  cursor: pointer;
}

.tag-dict__pill--active {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--on-accent);
}

.tag-dict__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

.tag-dict__search,
.tag-dict__input {
  border: 1px solid var(--border);
  border-radius: 0.6rem;
  padding: 0.42rem 0.7rem;
  background: var(--surface);
  color: var(--text);
  font-size: 0.84rem;
}

.tag-dict__search {
  min-width: 14rem;
}

.tag-dict__btn {
  padding: 0.42rem 0.85rem;
  font-size: 0.82rem;
  border-radius: 0.65rem;
}

.tag-dict__setting-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.7rem 0.95rem;
  border: 1px solid var(--border);
  border-radius: 0.85rem;
  background: var(--surface-alt);
}

.tag-dict__toggle-label {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  font-size: 0.86rem;
  font-weight: 600;
  color: var(--text);
  cursor: pointer;
}

.tag-dict__meta-text {
  font-size: 0.78rem;
  color: var(--muted);
}

.tag-dict__form-card {
  display: grid;
  gap: 0.85rem;
  padding: 1rem;
  border: 1px solid var(--border);
  border-radius: 0.95rem;
  background: var(--surface);
}

.tag-dict__form-title {
  margin: 0;
  font-size: 0.95rem;
  font-weight: 600;
}

.tag-dict__form-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr));
  gap: 0.75rem;
}

.tag-dict__field {
  display: grid;
  gap: 0.3rem;
  font-size: 0.78rem;
  font-weight: 600;
  color: var(--muted);
}

.tag-dict__form-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}

.tag-dict__btn-group {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 0.45rem;
}

.tag-dict__empty {
  padding: 2rem 1rem;
  text-align: center;
  border: 1px dashed var(--border);
  border-radius: 0.95rem;
  color: var(--muted);
}

.tag-dict__list {
  display: grid;
  gap: 0.65rem;
}

.tag-card {
  display: grid;
  gap: 0.6rem;
  padding: 0.85rem 1rem;
  border: 1px solid var(--border);
  border-radius: 0.95rem;
  background: var(--surface);
}

.tag-card__header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.65rem;
}

.tag-card__title-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
}

.tag-ns-badge {
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  padding: 0.14rem 0.52rem;
  font-size: 0.72rem;
  font-weight: 700;
  border: 1px solid var(--border);
}

.tag-ns-badge--ip { border-color: rgb(99 102 241 / 40%); background: rgb(99 102 241 / 12%); }
.tag-ns-badge--character { border-color: rgb(236 72 153 / 40%); background: rgb(236 72 153 / 12%); }
.tag-ns-badge--costume { border-color: rgb(245 158 11 / 42%); background: rgb(245 158 11 / 13%); }
.tag-ns-badge--theme { border-color: rgb(20 184 166 / 42%); background: rgb(20 184 166 / 12%); }
.tag-ns-badge--general { border-color: rgb(100 116 139 / 40%); background: rgb(100 116 139 / 12%); }

.tag-card__name {
  font-size: 0.95rem;
}

.tag-card__slug {
  font-size: 0.74rem;
  color: var(--muted);
  background: var(--surface-alt);
  padding: 0.1rem 0.35rem;
  border-radius: 0.35rem;
}

.tag-card__implied {
  font-size: 0.76rem;
  color: var(--accent);
  font-weight: 600;
}

.tag-card__builtin {
  font-size: 0.7rem;
  color: var(--muted);
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.08rem 0.4rem;
}

.tag-card__controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
}

.tag-card__count-link {
  font-size: 0.78rem;
  font-weight: 600;
  color: var(--accent);
  text-decoration: none;
  margin-right: 0.25rem;
}

.tag-card__count-link:hover {
  text-decoration: underline;
}

.tag-card__icon-btn {
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--muted);
  border-radius: 0.45rem;
  padding: 0.2rem 0.45rem;
  cursor: pointer;
}

.tag-card__icon-btn--pinned {
  color: #f59e0b;
  border-color: rgb(245 158 11 / 50%);
}

.tag-card__action-btn {
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--text);
  border-radius: 0.45rem;
  padding: 0.22rem 0.55rem;
  font-size: 0.76rem;
  font-weight: 600;
  cursor: pointer;
}

.tag-card__action-btn--danger {
  color: var(--status-danger-strong);
  border-color: var(--status-danger-border);
}

.tag-card__aliases {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
}

.alias-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.12rem 0.38rem 0.12rem 0.52rem;
  background: var(--surface-alt);
  font-size: 0.76rem;
}

.alias-pill--primary {
  border-color: var(--accent);
}

.alias-pill__badge {
  display: inline-block;
  margin-right: 0.25rem;
  font-size: 0.66rem;
  font-weight: 700;
  color: var(--accent);
}

.alias-pill--disabled {
  opacity: 0.55;
}

.alias-pill--disabled .alias-pill__toggle {
  text-decoration: line-through;
}

.alias-pill__toggle {
  border: 0;
  background: transparent;
  color: var(--text);
  padding: 0;
  font-size: inherit;
  cursor: pointer;
}

.alias-pill__mode {
  border: 0;
  background: transparent;
  color: var(--muted);
  font-size: 0.7rem;
  cursor: pointer;
}

.alias-pill__remove {
  border: 0;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
  padding: 0 0.15rem;
  font-size: 0.85rem;
  line-height: 1;
}

.tag-card__no-alias {
  font-size: 0.76rem;
  color: var(--muted);
}

.tag-card__subpanel {
  display: grid;
  gap: 0.7rem;
  padding: 0.8rem;
  border-top: 1px solid var(--border);
  background: var(--surface-alt);
  border-radius: 0.65rem;
}

.tag-card__subpanel--danger {
  border: 1px solid var(--status-danger-border);
  background: var(--status-danger-bg);
}

.tag-card__hint {
  margin: 0;
  font-size: 0.82rem;
  color: var(--text);
}

.tag-card__inline-add {
  display: flex;
  gap: 0.35rem;
}

.tag-card__mode-select {
  max-width: 8.5rem;
}

.tag-card__conflict-box {
  display: grid;
  gap: 0.35rem;
  padding: 0.6rem 0.75rem;
  border-radius: 0.55rem;
  border: 1px solid var(--status-danger-border);
  background: var(--status-danger-bg);
}

.tag-card__conflict-list {
  margin: 0;
  padding-left: 1.25rem;
  font-size: 0.8rem;
}

.btn-danger {
  border: 1px solid var(--status-danger-border);
  background: var(--status-danger-strong);
  color: #fff;
  font-weight: 600;
  cursor: pointer;
}
</style>
