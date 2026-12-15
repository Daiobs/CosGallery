<template>
  <section class="work-tags-page" data-test="work-tags-manage-view">
    <header class="work-tags-page__header">
      <div>
        <span class="eyebrow">{{ t('workTagsManage.eyebrow') }}</span>
        <h1 class="work-tags-page__title">{{ t('workTagsManage.title') }}</h1>
        <p class="work-tags-page__desc">{{ t('workTagsManage.description') }}</p>
      </div>
      <RouterLink class="btn-secondary work-tags-page__explore-link" to="/explore">
        {{ t('workTagsManage.goToExplore') }} →
      </RouterLink>
    </header>

    <p v-if="noticeMessage" role="status" class="work-tags-page__notice" data-test="work-tags-notice">
      {{ noticeMessage }}
    </p>
    <p v-if="errorMessage" role="alert" class="work-tags-page__error" data-test="work-tags-error">
      {{ errorMessage }}
    </p>

    <div class="work-tags-page__tabs" role="tablist">
      <button
        type="button"
        role="tab"
        class="work-tags-page__tab"
        :class="{ 'work-tags-page__tab--active': activeTab === 'dictionary' }"
        :aria-selected="activeTab === 'dictionary'"
        data-test="work-tags-tab-dictionary"
        @click="activeTab = 'dictionary'"
      >
        {{ t('workTagsManage.tabDictionary') }} ({{ workTagsStore.items.length }})
      </button>
      <button
        type="button"
        role="tab"
        class="work-tags-page__tab"
        :class="{ 'work-tags-page__tab--active': activeTab === 'auto' }"
        :aria-selected="activeTab === 'auto'"
        data-test="work-tags-tab-auto"
        @click="activeTab = 'auto'"
      >
        {{ t('workTagsManage.tabAutoTag') }}
      </button>
    </div>

    <WorkTagDictionaryPanel
      v-if="activeTab === 'dictionary'"
      :auto-settings="autoSettings"
      :busy="busy"
      @seed-builtin="handleSeedBuiltin"
      @toggle-auto-ingest="handleToggleAutoIngest"
      @notice="showNotice"
      @error="showError"
    />

    <WorkTagAutoTagPanel
      v-else
      :busy="busy"
      @seed-builtin="handleSeedBuiltin"
      @notice="showNotice"
      @error="showError"
    />
  </section>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink } from 'vue-router';
import { fetchWorkTagAutoSettings, updateWorkTagAutoSettings } from '../api/work-tags';
import WorkTagAutoTagPanel from '../components/work-tags/WorkTagAutoTagPanel.vue';
import WorkTagDictionaryPanel from '../components/work-tags/WorkTagDictionaryPanel.vue';
import { useWorkTagsStore } from '../stores/work-tags';
import type { WorkTagAutoTagSettings } from '../types/api';

const { t } = useI18n();
const workTagsStore = useWorkTagsStore();

const activeTab = ref<'dictionary' | 'auto'>('dictionary');
const autoSettings = ref<WorkTagAutoTagSettings | null>(null);
const busy = ref(false);
const noticeMessage = ref<string | null>(null);
const errorMessage = ref<string | null>(null);

function showNotice(message: string) {
  errorMessage.value = null;
  noticeMessage.value = message;
}

function showError(message: string) {
  noticeMessage.value = null;
  errorMessage.value = message;
}

async function handleSeedBuiltin() {
  busy.value = true;
  errorMessage.value = null;
  try {
    const res = await workTagsStore.seedBuiltin();
    showNotice(
      t('workTagsManage.seedDoneNotice', {
        createdTags: res.createdTags,
        createdAliases: res.createdAliases,
        existingTags: res.existingTags
      })
    );
  } catch (error) {
    showError(error instanceof Error ? error.message : t('workTags.actionError'));
  } finally {
    busy.value = false;
  }
}

async function handleToggleAutoIngest(enabled: boolean) {
  busy.value = true;
  errorMessage.value = null;
  try {
    autoSettings.value = await updateWorkTagAutoSettings({ autoTagOnIngest: enabled });
    showNotice(enabled ? t('workTagsManage.autoIngestEnabledNotice') : t('workTagsManage.autoIngestDisabledNotice'));
  } catch (error) {
    showError(error instanceof Error ? error.message : t('workTags.actionError'));
  } finally {
    busy.value = false;
  }
}

onMounted(async () => {
  await Promise.all([
    workTagsStore.ensureLoaded(true),
    fetchWorkTagAutoSettings()
      .then((settings) => {
        autoSettings.value = settings;
      })
      .catch((error) => {
        showError(error instanceof Error ? error.message : t('workTags.actionError'));
      })
  ]);
});
</script>

<style scoped>
.work-tags-page {
  width: min(100%, 72rem);
  margin: 0 auto;
  display: grid;
  gap: 1rem;
  padding-bottom: 2rem;
}

.work-tags-page__header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 0.9rem;
  padding-bottom: 0.6rem;
}

.work-tags-page__title {
  margin: 0.15rem 0 0;
  font-size: clamp(1.45rem, 2.2vw, 1.9rem);
  font-weight: 600;
  letter-spacing: -0.03em;
}

.work-tags-page__desc {
  margin: 0.25rem 0 0;
  color: var(--muted);
  font-size: 0.88rem;
}

.work-tags-page__explore-link {
  text-decoration: none;
  padding: 0.45rem 0.9rem;
  border-radius: 0.7rem;
  font-size: 0.84rem;
}

.work-tags-page__notice {
  margin: 0;
  padding: 0.65rem 0.95rem;
  border-radius: 0.75rem;
  border: 1px solid var(--accent);
  background: var(--accent-soft);
  color: var(--text);
  font-size: 0.85rem;
}

.work-tags-page__error {
  margin: 0;
  padding: 0.65rem 0.95rem;
  border-radius: 0.75rem;
  border: 1px solid var(--status-danger-border);
  background: var(--status-danger-bg);
  color: var(--status-danger-strong);
  font-size: 0.85rem;
}

.work-tags-page__tabs {
  display: flex;
  gap: 0.45rem;
  border-bottom: 1px solid var(--border);
  padding-bottom: 0.5rem;
}

.work-tags-page__tab {
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.4rem 0.95rem;
  background: var(--surface-alt);
  color: var(--text);
  font-size: 0.85rem;
  font-weight: 600;
  cursor: pointer;
}

.work-tags-page__tab--active {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--on-accent);
}
</style>
