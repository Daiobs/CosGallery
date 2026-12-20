<template>
  <div class="workflow-row">
    <RouterLink
      class="workflow-main" :to="catalogLocation('roster')"
      :title="t('nav.creatorRoster')" :aria-description="t('nav.creatorRoster')"
      :aria-current="catalog && !resources ? 'page' : undefined" @click="emit('close')"
    >
      <span class="workflow-icon" :class="catalog ? 'i-fluent-database-20-filled' : 'i-fluent-database-20-regular'" aria-hidden="true" />
      <span>{{ t('nav.archiveCatalog') }}</span>
    </RouterLink>
    <RouterLink
      class="workflow-shortcut" :to="catalogLocation('resources')"
      :aria-current="resources ? 'page' : undefined" @click="emit('close')"
    >{{ t('nav.resourceCatalog') }}</RouterLink>
  </div>
  <div class="workflow-row">
    <RouterLink
      class="workflow-main" :to="{ name: 'creator-admission' }"
      :title="t('nav.upstreamRadar')" :aria-description="t('nav.upstreamRadar')"
      :aria-current="admission === 'radar' ? 'page' : undefined" @click="emit('close')"
    >
      <span class="workflow-icon i-fluent-folder-add-20-regular" aria-hidden="true" />
      <span>{{ t('nav.creatorAdmission') }}</span>
    </RouterLink>
    <div class="workflow-actions">
      <RouterLink class="workflow-shortcut" :to="{ name: 'upstream-staging' }" @click="emit('close')">{{ t('nav.staging') }}</RouterLink>
      <RouterLink
        class="workflow-shortcut" :to="{ name: 'local-admission-workspace' }"
        :aria-current="admission === 'local' ? 'page' : undefined" @click="emit('close')"
      >{{ t('nav.localImport') }}</RouterLink>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink, useRoute } from 'vue-router';
import { admissionModule } from '../utils/creator-admission-navigation';

const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const route = useRoute();
const admission = computed(() => route.meta.admission ? admissionModule(route) : null);
const catalog = computed(() => route.name === 'archive-catalog');
const resources = computed(() => catalog.value && route.query.workspace === 'resources');

function catalogLocation(workspace: 'roster' | 'resources') {
  const current = catalog.value ? route : undefined;
  return {
    name: 'archive-catalog',
    query: {
      ...current?.query, manageCreator: undefined, manageTab: undefined,
      workspace: workspace === 'resources' || current?.query.workspace ? workspace : undefined
    },
    hash: current?.hash
  };
}
</script>

<style scoped>
.workflow-row, .workflow-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
}
.workflow-row { padding-inline-end: .45rem; }
.workflow-main, .workflow-shortcut {
  display: flex;
  align-items: center;
  overflow-wrap: anywhere;
  max-width: 100%;
  transition: background-color 150ms ease;
}
.workflow-main {
  flex: 1 0 auto;
  min-height: 3.5rem;
  gap: .95rem;
  padding: .5rem .5rem .5rem 1.2rem;
  font-size: .98rem;
}
.workflow-icon { width: 1.18rem; height: 1.18rem; flex-shrink: 0; }
.workflow-shortcut {
  min-height: 2.75rem;
  padding: .45rem .3125rem;
  border-radius: .8rem;
  font-size: .8125rem;
  color: var(--muted);
}
.workflow-row a:hover, .workflow-row a[aria-current="page"] {
  background-color: var(--surface-hover);
  color: var(--text);
}
.workflow-row a[aria-current="page"] { font-weight: 600; }
.workflow-row a:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
@media (max-width: 767.98px) {
  .workflow-main { min-height: 3.35rem; padding-inline-start: 1.05rem; font-size: .96rem; }
}
</style>
