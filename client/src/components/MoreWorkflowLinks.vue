<template>
  <RouterLink
    class="workflow-main" :to="rosterLocation"
    :title="t('nav.creatorRoster')" :aria-description="t('nav.creatorRoster')"
    :aria-current="catalog ? 'page' : undefined" @click="emit('close')"
  >
    <span class="workflow-icon" :class="catalog ? 'i-fluent-database-20-filled' : 'i-fluent-database-20-regular'" aria-hidden="true" />
    <span>{{ t('nav.archiveCatalog') }}</span>
  </RouterLink>
  <RouterLink
    class="workflow-main" :to="{ name: 'creator-admission' }"
    :title="t('nav.upstreamRadar')" :aria-description="t('nav.upstreamRadar')"
    :aria-current="route.meta.admission ? 'page' : undefined" @click="emit('close')"
  >
    <span class="workflow-icon i-fluent-folder-add-20-regular" aria-hidden="true" />
    <span>{{ t('nav.creatorAdmission') }}</span>
  </RouterLink>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink, useRoute } from 'vue-router';

const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const route = useRoute();
const catalog = computed(() => route.name === 'archive-catalog');
const rosterLocation = computed(() => {
  if (!catalog.value) return { name: 'archive-catalog' };
  return {
    name: 'archive-catalog',
    query: {
      ...route.query, manageCreator: undefined, manageTab: undefined,
      workspace: route.query.workspace ? 'roster' : undefined
    },
    hash: route.hash
  };
});
</script>

<style scoped>
.workflow-main {
  display: flex;
  align-items: center;
  gap: .95rem;
  width: 100%;
  min-height: 3.5rem;
  padding: .5rem 1.2rem;
  font-size: .98rem;
  color: var(--text);
  overflow-wrap: anywhere;
  transition: background-color 150ms ease;
}
.workflow-icon { width: 1.18rem; height: 1.18rem; flex-shrink: 0; }
.workflow-main:hover, .workflow-main[aria-current="page"] { background-color: var(--surface-hover); }
.workflow-main[aria-current="page"] { font-weight: 600; }
.workflow-main:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
@media (max-width: 767.98px) {
  .workflow-main { min-height: 3.35rem; padding-inline: 1.05rem; font-size: .96rem; }
}
</style>
