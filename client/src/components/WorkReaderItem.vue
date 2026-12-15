<template>
  <article
    class="work-reader-item"
    :class="{ 'work-reader-item--video': item.mediaType === 'video' }"
    :data-media-id="item.imageId"
    :data-position="item.position"
    :style="slotStyle"
  >
    <span class="work-reader-item__ordinal" aria-hidden="true">{{ ordinal }}</span>
    <a
      :href="lightboxHref"
      class="work-reader-item__lightbox-btn"
      data-test="reader-open-lightbox"
      :aria-label="`${t('workGallery.readerOpenLightbox')} (${ordinal}/${total})`"
      :title="t('workGallery.readerOpenLightbox')"
      @click="openLightbox"
    >
      <span class="i-fluent-full-screen-maximize-16-regular h-4 w-4" aria-hidden="true" />
    </a>

    <template v-if="item.mediaType === 'video'">
      <div v-if="videoActive" class="work-reader-item__video-host" data-test="reader-video-player-host">
        <AsyncVideoMediaPlayer
          :src="item.previewUrl"
          :hls-url="item.hlsUrl ?? null"
          :media-id="item.imageId"
          :duration-ms="item.durationMs"
          :original-url="item.originalUrl || ''"
          :playback-strategy="item.playbackStrategy ?? null"
          :width="item.width"
          :height="item.height"
          :poster="item.thumbnailUrl"
          :alt="item.filename"
          :title="item.filename"
          :muted="appStore.videoMuted"
          :autoplay="true"
          variant="viewer"
          @mute-change="appStore.setVideoMuted($event)"
        />
      </div>
      <button
        v-else
        type="button"
        class="work-reader-item__video-poster"
        data-test="reader-video-play"
        :aria-label="t('workGallery.readerPlayVideo', { index: ordinal, filename: item.filename })"
        @click="emit('activate-video', item.imageId)"
      >
        <img
          v-if="posterSource && !posterFailed"
          :src="posterSource"
          :alt="item.filename"
          :width="item.width || undefined"
          :height="item.height || undefined"
          loading="lazy"
          decoding="async"
          class="work-reader-item__video-poster-img"
          @error="posterFailed = true"
        />
        <span v-else class="work-reader-item__placeholder" aria-hidden="true">
          <span class="i-fluent-video-24-regular h-10 w-10" />
          <span>{{ t('workGallery.videoPosterMissing') }}</span>
        </span>
        <span class="work-reader-item__play-overlay" aria-hidden="true">
          <span class="work-reader-item__play-circle">
            <span class="i-fluent-play-24-filled h-8 w-8" />
          </span>
        </span>
        <span class="work-reader-item__duration" aria-hidden="true">{{ durationLabel }}</span>
      </button>
    </template>

    <template v-else>
      <a
        :href="lightboxHref"
        class="work-reader-item__image-link"
        :aria-label="accessibleName"
        @click="openLightbox"
      >
        <img
          v-if="imageSource && !failed"
          :key="retryCount"
          :src="imageSource"
          :alt="item.filename"
          :width="item.width || undefined"
          :height="item.height || undefined"
          loading="lazy"
          decoding="async"
          class="work-reader-item__image"
          data-test="reader-image"
          @error="onImageError"
        />
        <span v-else class="work-reader-item__placeholder" aria-hidden="true">
          <span class="i-fluent-image-24-regular h-10 w-10" />
          <span>{{ t('workGallery.readerImageUnavailable') }}</span>
        </span>
      </a>
      <p
        v-if="sourceIssueMessage"
        class="work-reader-item__issue"
        role="status"
        data-test="work-reader-source-issue"
      >
        {{ sourceIssueMessage }}
      </p>
      <button
        v-else-if="failed"
        type="button"
        class="work-reader-item__retry"
        data-test="reader-image-retry"
        :aria-label="t('workGallery.retryThumbnail', { index: ordinal })"
        @click="retryImage"
      >
        {{ t('workGallery.retry') }}
      </button>
    </template>
  </article>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';

import { useAppStore } from '../stores/app';
import type { PostMediaItem } from '../types/api';
import { formatMediaDuration } from '../utils/media';
import {
  diagnoseMediaFailure,
  mediaAccessKey,
  reportMediaLoadIssue,
  type MediaLoadCode
} from '../utils/media-load-diagnostics';
import { workMediaRoute } from '../utils/work-gallery';

// Load Vidstack + VideoMediaPlayer lazily only when a reader video item is explicitly clicked.
const AsyncVideoMediaPlayer = defineAsyncComponent(() => import('./VideoMediaPlayer.vue'));

const props = defineProps<{
  item: PostMediaItem;
  ordinal: number;
  total: number;
  postId: number;
  backgroundPath: string;
  creatorId?: number | null;
  slotHeight: number;
  slotWidth?: number;
  originalQuality: boolean;
  volumeOnline: boolean;
  videoActive: boolean;
}>();

const emit = defineEmits<{
  'activate-video': [imageId: number];
  'original-fallback': [imageId: number];
  'open-lightbox': [imageId: number];
}>();

const { t } = useI18n();
const router = useRouter();
const appStore = useAppStore();

const originalFailed = ref(false);
const triedThumbnailFallback = ref(false);
const failed = ref(false);
const retryCount = ref(0);
const sourceIssue = ref<MediaLoadCode | null>(null);
const posterFailed = ref(false);
let errorGeneration = 0;

const slotStyle = computed(() => ({
  height: `${props.slotHeight}px`,
  ...(props.slotWidth && props.slotWidth > 0 ? { width: `${props.slotWidth}px` } : {})
}));

const useOriginalUrl = computed(
  () =>
    props.item.mediaType === 'image' &&
    props.originalQuality &&
    props.volumeOnline &&
    !originalFailed.value &&
    Boolean(props.item.originalUrl)
);

const imageSource = computed<string | null>(() => {
  if (props.item.mediaType !== 'image') return null;
  if (useOriginalUrl.value && props.item.originalUrl) {
    return props.item.originalUrl;
  }
  if (!triedThumbnailFallback.value && props.item.previewUrl) {
    return props.item.previewUrl;
  }
  return props.item.thumbnailUrl || props.item.previewUrl || null;
});

const posterSource = computed(() => props.item.thumbnailUrl || null);

const sourceIssueMessage = computed(() => {
  switch (sourceIssue.value) {
    case 'SOURCE_INDEX_OUTDATED':
      return '源文件变化，等待管理员更新索引';
    case 'VOLUME_OFFLINE':
      return t('offlineUx.mediaOfflineHint');
    case 'VOLUME_DISABLED':
      return t('offlineUx.mediaDisabledHint');
    case 'VOLUME_IDENTITY_BLOCKED':
      return t('offlineUx.mediaBlockedHint');
    case 'DERIVATIVE_VERSION_CHANGED':
      return '媒体地址已过期，请重新打开图集';
    default:
      return null;
  }
});

const routeTarget = computed(() =>
  workMediaRoute(
    props.postId,
    props.item.imageId,
    props.creatorId ?? undefined,
    props.creatorId ? props.backgroundPath : undefined
  )
);
const lightboxHref = computed(() => router.resolve(routeTarget.value).href);
const durationLabel = computed(() => formatMediaDuration(props.item.durationMs) || t('workGallery.unknownDuration'));
const accessibleName = computed(() =>
  t('workGallery.openMedia', {
    index: props.ordinal,
    type: t(props.item.mediaType === 'video' ? 'workGallery.video' : 'workGallery.image'),
    filename: props.item.filename
  })
);

function onImageError() {
  const failedSource = imageSource.value;
  // Hot-unplug / offline original fallback: diagnoseMediaFailure() returns null for
  // /api/images/:id/original, so fall back directly to previewUrl without probing.
  if (useOriginalUrl.value && props.item.originalUrl && failedSource === props.item.originalUrl) {
    originalFailed.value = true;
    emit('original-fallback', props.item.imageId);
    if (!props.item.previewUrl && !props.item.thumbnailUrl) {
      failed.value = true;
    }
    return;
  }

  const generation = errorGeneration;
  const access = mediaAccessKey();
  void diagnoseMediaFailure(failedSource).then((code) => {
    if (!code || generation !== errorGeneration || access !== mediaAccessKey()) return;
    sourceIssue.value = code;
    if (failedSource) {
      reportMediaLoadIssue(failedSource, code);
    }
  });

  if (
    !triedThumbnailFallback.value &&
    props.item.thumbnailUrl &&
    props.item.thumbnailUrl !== failedSource
  ) {
    triedThumbnailFallback.value = true;
    return;
  }

  failed.value = true;
}

function retryImage() {
  errorGeneration += 1;
  sourceIssue.value = null;
  originalFailed.value = false;
  triedThumbnailFallback.value = false;
  failed.value = false;
  retryCount.value += 1;
}

function openLightbox(event: MouseEvent) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return;
  }
  event.preventDefault();
  emit('open-lightbox', props.item.imageId);
  if (!props.creatorId) {
    appStore.setImageModalBackground(props.backgroundPath);
  }
  void router.push(routeTarget.value);
}

watch(
  () => props.item.imageId,
  () => {
    errorGeneration += 1;
    originalFailed.value = false;
    triedThumbnailFallback.value = false;
    failed.value = false;
    sourceIssue.value = null;
    posterFailed.value = false;
    retryCount.value = 0;
  }
);

watch(
  () => [props.originalQuality, props.volumeOnline] as const,
  ([orig, online]) => {
    if (orig && online) {
      originalFailed.value = false;
      failed.value = false;
    }
  }
);

onBeforeUnmount(() => {
  errorGeneration += 1;
});
</script>

<style scoped>
.work-reader-item {
  position: relative;
  width: 100%;
  max-width: 100%;
  overflow: hidden;
  border-radius: 0.5rem;
  background: var(--surface-alt);
}
.work-reader-item--video {
  background: #000;
}
.work-reader-item__ordinal {
  position: absolute;
  top: 0.6rem;
  left: 0.6rem;
  z-index: 4;
  padding: 0.16rem 0.5rem;
  border-radius: 999px;
  background: rgb(0 0 0 / 58%);
  color: #fff;
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
}
.work-reader-item__lightbox-btn {
  position: absolute;
  top: 0.6rem;
  right: 0.6rem;
  z-index: 4;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  border-radius: 999px;
  background: rgb(0 0 0 / 56%);
  color: #fff;
  text-decoration: none;
  opacity: 0.78;
  transition: opacity 0.15s ease, background-color 0.15s ease;
}
.work-reader-item:hover .work-reader-item__lightbox-btn,
.work-reader-item__lightbox-btn:focus-visible {
  opacity: 1;
  background: rgb(0 0 0 / 78%);
}
.work-reader-item__image-link {
  display: block;
  width: 100%;
  height: 100%;
  color: var(--text);
  text-decoration: none;
}
.work-reader-item__image {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: var(--surface-alt);
}
.work-reader-item__video-host {
  width: 100%;
  height: 100%;
  background: #000;
}
.work-reader-item__video-poster {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  padding: 0;
  border: 0;
  background: #000;
  color: #fff;
  cursor: pointer;
}
.work-reader-item__video-poster:focus-visible {
  outline: 3px solid var(--accent);
  outline-offset: -3px;
}
.work-reader-item__video-poster-img {
  width: 100%;
  height: 100%;
  object-fit: contain;
}
.work-reader-item__play-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgb(0 0 0 / 18%);
  transition: background-color 0.15s ease;
}
.work-reader-item__video-poster:hover .work-reader-item__play-overlay {
  background: rgb(0 0 0 / 28%);
}
.work-reader-item__play-circle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 4rem;
  height: 4rem;
  border-radius: 999px;
  background: rgb(0 0 0 / 68%);
  color: #fff;
  box-shadow: 0 6px 20px rgb(0 0 0 / 40%);
}
.work-reader-item__duration {
  position: absolute;
  right: 0.7rem;
  bottom: 0.7rem;
  padding: 0.2rem 0.5rem;
  border-radius: 0.35rem;
  background: rgb(0 0 0 / 70%);
  color: #fff;
  font-size: 0.78rem;
  font-variant-numeric: tabular-nums;
}
.work-reader-item__placeholder {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.65rem;
  padding: 1rem;
  color: var(--muted);
  font-size: 0.85rem;
  text-align: center;
}
.work-reader-item__issue {
  position: absolute;
  left: 0.75rem;
  right: 0.75rem;
  bottom: 0.75rem;
  z-index: 4;
  margin: 0;
  padding: 0.45rem 0.7rem;
  border-radius: 0.45rem;
  background: rgb(0 0 0 / 72%);
  color: #fff;
  font-size: 0.78rem;
}
.work-reader-item__retry {
  position: absolute;
  left: 50%;
  bottom: 1rem;
  z-index: 4;
  transform: translateX(-50%);
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  padding: 0.35rem 0.85rem;
  background: var(--surface);
  color: var(--text);
  font-size: 0.82rem;
  cursor: pointer;
}
</style>
