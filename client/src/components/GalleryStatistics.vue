<template>
  <section
    class="gallery-statistics"
    :aria-label="t('galleryStatistics.title')"
    :aria-busy="pendingPlaceholder ? 'true' : undefined"
  >
    <h2>{{ t('galleryStatistics.title') }}</h2>
    <dl>
      <div v-for="row in rows" :key="row.key" :data-stat="row.key">
        <dt>{{ row.label }}</dt>
        <dd
          :class="{ 'gallery-statistics__value--pending': pendingPlaceholder }"
          :title="row.exact"
          :aria-label="row.exact"
        >
          {{ row.display }}
        </dd>
      </div>
    </dl>
    <p v-if="unavailable" class="gallery-statistics__status">{{ t('galleryStatistics.unavailable') }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useAppStore } from '../stores/app';
import type { GalleryStatistics } from '../types/api';
import {
  clearCachedGalleryStatistics,
  isValidGalleryStatistics,
  readCachedGalleryStatistics,
  writeCachedGalleryStatistics
} from '../utils/home-feed-cache';

const { t, locale } = useI18n();
const app = useAppStore();
const cachedStatistics = ref<GalleryStatistics | null>(readCachedGalleryStatistics());
const unavailable = computed(() => app.isLibraryUnavailable || Boolean(app.error));

watch(
  () => [
    app.stats === null,
    app.stats?.galleryStatistics?.creators,
    app.stats?.galleryStatistics?.works,
    app.stats?.galleryStatistics?.photos,
    app.isLibraryUnavailable,
    Boolean(app.error),
    app.statsGeneration
  ] as const,
  () => {
    if (unavailable.value) {
      cachedStatistics.value = null;
      clearCachedGalleryStatistics();
      return;
    }

    if (app.stats === null) {
      cachedStatistics.value = readCachedGalleryStatistics();
      return;
    }

    const live = app.stats.galleryStatistics;
    if (isValidGalleryStatistics(live)) {
      const snapshot: GalleryStatistics = {
        creators: live.creators,
        works: live.works,
        photos: live.photos
      };
      cachedStatistics.value = snapshot;
      writeCachedGalleryStatistics(snapshot);
    }
  },
  { immediate: true }
);

const effectiveStatistics = computed<Partial<GalleryStatistics> | undefined>(() => {
  if (unavailable.value) {
    return undefined;
  }

  if (app.stats !== null) {
    return app.stats.galleryStatistics;
  }

  return cachedStatistics.value ?? undefined;
});

const pendingPlaceholder = computed(() => !unavailable.value && app.stats === null && cachedStatistics.value === null);

const rows = computed(() => (['creators', 'works', 'photos'] as const).map(key => {
  const count = effectiveStatistics.value?.[key];
  const valid = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0;
  const label = t(`galleryStatistics.${key}`);
  return {
    key,
    label,
    exact: valid ? `${label}: ${new Intl.NumberFormat(locale.value).format(count)}` : t('galleryStatistics.pending'),
    display: valid ? (count >= 1000 ? `${(count / 1000).toFixed(1)}K` : String(count)) : '—'
  };
}));
</script>

<style scoped>
.gallery-statistics { color: var(--text); }
.gallery-statistics h2 { margin: 0 0 .5rem; font-size: .85rem; font-weight: 650; }
.gallery-statistics dl { margin: 0; display: grid; gap: .35rem; }
.gallery-statistics dl > div {
  display: flex; align-items: center; justify-content: space-between; gap: .75rem;
  border-radius: .6rem; padding: .35rem .65rem;
  background: color-mix(in srgb, var(--surface) 70%, var(--bg) 30%);
}
.gallery-statistics dt { color: var(--muted); font-size: .78rem; white-space: nowrap; }
.gallery-statistics dd { margin: 0; font-size: 1rem; font-weight: 700; font-variant-numeric: tabular-nums; color: var(--accent); }
.gallery-statistics__value--pending {
  opacity: .55;
  animation: gallery-stats-pulse 1.4s ease-in-out infinite;
}
.gallery-statistics__status { margin: .5rem 0 0; color: var(--muted); font-size: .72rem; }
@keyframes gallery-stats-pulse {
  0%, 100% { opacity: .45; }
  50% { opacity: .8; }
}
@media (prefers-reduced-motion: reduce) {
  .gallery-statistics__value--pending { animation: none; }
}
</style>
