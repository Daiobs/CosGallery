<template>
  <section class="card grid gap-3 p-5" aria-labelledby="media-trash-title">
    <h2 id="media-trash-title">{{ t('mediaRemoval.trashTitle') }}</h2>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="loading" role="status">{{ t('trashPage.loading') }}</p>
    <p v-else-if="!items.length && !error">{{ t('mediaRemoval.empty') }}</p>
    <ul class="grid gap-3">
      <li
        v-for="item in items"
        :key="`${item.postId}:${item.mediaId}`"
        class="flex flex-wrap items-center gap-3"
      >
        <img
          v-if="item.thumbnailUrl"
          :src="item.thumbnailUrl"
          alt=""
          class="h-16 w-16 object-cover"
          loading="lazy"
        />
        <div class="min-w-0 flex-1 break-words">
          <strong>{{ item.filename }}</strong>
          <p class="text-muted text-[0.84rem]">{{ item.postTitle }} · {{ formatTrashedAt(item.trashedAt) }}</p>
          <p
            v-if="isVolumeBlocked(item)"
            class="m-0 mt-1 text-[0.78rem] text-[var(--status-warning-strong)]"
            data-test="media-trash-volume-badge"
          >
            {{ volumeBlockedLabel(item) }}
          </p>
        </div>
        <button
          class="removal-button removal-neutral"
          type="button"
          :disabled="busy || isVolumeBlocked(item)"
          :title="isVolumeBlocked(item) ? t('offlineUx.deleteUnavailable') : undefined"
          @click="restore(item)"
        >
          {{ t('mediaRemoval.restore') }}
        </button>
      </li>
    </ul>
  </section>
</template>
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  fetchTrashedMedia,
  restorePostMedia,
  type TrashedMedia,
} from '../api/media-trash';
import { refreshLibraryAfterRemoval } from '../utils/refresh-library';
const emit = defineEmits<{ changed: []; 'count-change': [count: number] }>();
const { t, locale } = useI18n();
const items = ref<TrashedMedia[]>([]),
  loading = ref(false),
  busy = ref(false),
  error = ref('');
let generation = 0;
function formatTrashedAt(value: string | null | undefined): string {
  if (!value) return t('trashPage.recently');
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString(locale.value, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}
function isVolumeBlocked(item: TrashedMedia): boolean {
  const vol = item.volume;
  return Boolean(vol && (!vol.online || vol.writable === false || vol.state === 'disabled'));
}
function volumeBlockedLabel(item: TrashedMedia): string {
  const vol = item.volume;
  if (!vol) return '';
  if (vol.state === 'disabled') {
    return t('offlineUx.volumeDisabledTooltip', { name: vol.displayName });
  }
  if (!vol.online) {
    return t('offlineUx.volumeOfflineTooltip', { name: vol.displayName });
  }
  return t('offlineUx.volumeReadOnlyTooltip', { name: vol.displayName });
}
async function load() {
  const token = ++generation;
  loading.value = true;
  error.value = '';
  try {
    const next = await fetchTrashedMedia();
    if (token === generation) {
      items.value = next.items;
      emit('count-change', items.value.length);
    }
  } catch (cause) {
    if (token === generation)
      error.value =
        cause instanceof Error ? cause.message : t('mediaRemoval.loadFailed');
  } finally {
    if (token === generation) loading.value = false;
  }
}
async function restore(item: TrashedMedia) {
  if (busy.value || isVolumeBlocked(item)) return;
  busy.value = true;
  error.value = '';
  try {
    await restorePostMedia(item.postId, item.mediaId);
    items.value = items.value.filter(
      (entry) => entry.mediaId !== item.mediaId || entry.postId !== item.postId,
    );
    emit('count-change', items.value.length);
    await refreshLibraryAfterRemoval();
    emit('changed');
  } catch (cause) {
    error.value =
      cause instanceof Error ? cause.message : t('mediaRemoval.failed');
  } finally {
    busy.value = false;
  }
}
defineExpose({ reload: load });
onMounted(load);
onBeforeUnmount(() => {
  ++generation;
});
</script>
