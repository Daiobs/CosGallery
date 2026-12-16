<template>
  <article ref="feedCardElement" class="bg-transparent">
    <div class="flex items-center justify-between gap-4 px-4 py-[0.55rem]">
      <div class="feed-card__folder flex items-center gap-[0.72rem] min-w-0">
        <button
          v-if="showHomeStoryAvatar"
          class="block rounded-full border-0 bg-transparent p-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text/55 focus-visible:ring-offset-2 focus-visible:ring-offset-bg"
          type="button"
          :aria-label="folderStoriesLabel"
          :title="folderStoriesLabel"
          @click="emit('openFolderStory', item.folderSlug)"
        >
          <div class="rounded-full p-[0.1rem] shadow-[0_10px_22px_rgba(246,106,61,0.16)]" style="background: var(--story-ring);">
            <div class="rounded-full bg-bg p-[0.1rem]">
              <Avatar class="w-8 h-8" :name="displayFolderTitle" :src="avatarUrl" />
            </div>
          </div>
        </button>
        <RouterLink
          v-else
          class="block rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text/55 focus-visible:ring-offset-2 focus-visible:ring-offset-bg"
          :to="folderReadingRoute(item.folderSlug)"
          :aria-label="folderAvatarLabel"
          :title="folderAvatarLabel"
        >
          <Avatar class="w-8 h-8" :name="displayFolderTitle" :src="avatarUrl" />
        </RouterLink>
        <div class="min-w-0">
          <RouterLink class="block min-w-0 text-inherit no-underline" :to="folderReadingRoute(item.folderSlug)">
            <h3 class="m-0 text-[0.88rem] font-semibold truncate">
              {{ displayFolderTitle }}
            </h3>
          </RouterLink>
          <RouterLink
            v-if="item.place"
            class="block truncate text-[0.78rem] font-medium text-muted no-underline hover:text-text"
            :to="{ name: 'place', params: { slug: item.place.slug } }"
          >
            {{ item.place.name }}
          </RouterLink>
        </div>
      </div>
      <button
        class="inline-flex items-center justify-center w-8 h-8 p-0 border-0 text-muted bg-transparent cursor-pointer"
        type="button"
        :aria-label="t('post.feedCard.moreOptions')"
        :title="t('post.feedCard.moreOptions')"
        @click="menuOpen = true"
      >
        <svg class="w-[1.15rem] h-[1.15rem]" viewBox="0 0 24 24" role="presentation">
          <circle cx="6.5" cy="12" r="1.5" fill="currentColor" />
          <circle cx="12" cy="12" r="1.5" fill="currentColor" />
          <circle cx="17.5" cy="12" r="1.5" fill="currentColor" />
        </svg>
      </button>
    </div>

    <CarouselMediaStage
      v-if="isCarousel"
      v-model="carouselIndex"
      class="rounded-[0.5rem] border border-border"
      :style="mediaFrameStyle(mediaAspectRatio, true)"
      :items="displayedMediaItems"
      :total-count="carouselTotalCount"
      :loading-more="hydratingMedia"
      :prefer-preview="isHomeContext"
      :retry-while="appStore.isScanning"
      loading="lazy"
      :muted="appStore.videoMuted"
      :native-video-playback="true"
      @request-more="requestMoreCarouselMedia"
    />

    <RouterLink v-else-if="!isHomeContext" custom :to="imageRoute" v-slot="{ href, navigate }">
      <a
        :href="href"
        class="relative block overflow-hidden rounded-[0.5rem] border border-border bg-surface-alt"
        :style="{ aspectRatio: mediaAspectRatio }"
        @click="handleImageNavigation($event, navigate)"
      >
        <ResilientImage
          :src="item.thumbnailUrl"
          :alt="item.filename"
          loading="lazy"
          :retry-while="appStore.isScanning"
          class="h-full w-full object-cover"
        />
        <div
          v-if="item.mediaType === 'video'"
          class="absolute inset-x-0 bottom-0 flex items-center justify-between gap-3 px-4 py-3 text-white pointer-events-none bg-[linear-gradient(180deg,rgba(10,14,24,0)_0%,rgba(10,14,24,0.82)_100%)]"
        >
          <span class="i-fluent-play-circle-24-filled w-[1.15rem] h-[1.15rem] text-white" aria-hidden="true" />
          <span v-if="item.durationMs" class="rounded-full bg-black/55 px-[0.55rem] py-[0.18rem] text-[0.76rem] font-semibold">
            {{ formattedDuration }}
          </span>
        </div>
      </a>
    </RouterLink>

    <div
      v-else-if="item.mediaType === 'image'"
      class="relative block overflow-hidden rounded-[0.5rem] border border-border bg-surface-alt select-none"
      :style="{ ...mediaFrameStyle(mediaAspectRatio), touchAction: 'manipulation' }"
      @click="handleHomeImageClick"
    >
      <ResilientImage
        :src="homeImageSrc"
        :alt="item.filename"
        loading="lazy"
        :retry-while="appStore.isScanning"
        class="h-full w-full object-cover"
      />
      <!-- Instagram-style double-tap heart burst, centered inside card -->
      <div ref="heartBurstEl" class="feed-card__heart-burst" aria-hidden="true">
        <span class="i-fluent-heart-20-filled feed-card__heart-burst-icon" />
      </div>
    </div>

    <div
      v-else
      ref="homeVideoTarget"
      class="feed-card__video-shell relative block overflow-hidden rounded-[0.5rem] border border-border bg-surface-alt"
      :class="{ 'feed-card__video-shell--interactive': showHomeVideoSurfaceControls, 'feed-card__video-shell--fit': fitTallMedia }"
      :style="homeVideoFrameStyle"
      :aria-label="showHomeVideoSurfaceControls ? (isHomeVideoFullscreen ? t('post.viewer.togglePlayback') : openMediaLabel) : undefined"
      :role="showHomeVideoSurfaceControls ? 'button' : undefined"
      :tabindex="showHomeVideoSurfaceControls ? 0 : -1"
      @click="handleHomeVideoSurfaceClick"
      @keydown="handleHomeVideoSurfaceKeydown"
    >
      <media-player
        v-if="vidstackReady"
        ref="homePlayerElement"
        class="feed-card__player"
        :src.prop="homeVideoSource"
        :title.prop="item.filename"
        :fullscreenOrientation.prop="'none'"
        :playsInline.prop="true"
        :muted.prop="appStore.videoMuted"
        :storage.prop="videoMuteStorage"
        :loop.prop="true"
        load="visible"
        preload="metadata"
        @fullscreen-change="handleHomeVideoFullscreenChange"
        @error="handleHomeVideoError"
        @media-mute-request="appStore.setVideoMuted(true)"
        @media-unmute-request="appStore.setVideoMuted(false)"
        @media-volume-change-request="appStore.setVideoMuted($event.detail === 0)"
      >
        <media-provider :loaders.prop="homeVideoLoaders" />
        <media-poster
          :src.prop="item.thumbnailUrl"
          :alt.prop="item.filename"
        />
        <VideoProgressFooter
          variant="feed"
          :time-label="homeVideoTimeLabel"
          :storyboard="showHomeVideoControls ? homeVideoStoryboard : null"
          @scrub-intent="triggerHomeVideoStoryboardNow"
        >
          <template #leading>
            <div v-if="showHomeVideoControls" class="feed-card__player-controls-group">
              <media-play-button
                class="feed-card__player-control"
                aria-label="Toggle playback"
              >
                <span
                  class="feed-card__player-control-icon feed-card__player-play-icon feed-card__player-play-icon--play i-fluent-play-16-filled"
                  aria-hidden="true"
                />
                <span
                  class="feed-card__player-control-icon feed-card__player-play-icon feed-card__player-play-icon--pause i-fluent-pause-16-filled"
                  aria-hidden="true"
                />
              </media-play-button>
            </div>
          </template>
          <template #trailing>
            <div v-if="showHomeVideoControls" class="feed-card__player-controls-group">
              <media-mute-button
                class="feed-card__player-control"
                aria-label="Toggle sound"
              >
                <span
                  class="feed-card__player-control-icon feed-card__player-mute-icon feed-card__player-mute-icon--on i-fluent-speaker-2-16-regular"
                  aria-hidden="true"
                />
                <span
                  class="feed-card__player-control-icon feed-card__player-mute-icon feed-card__player-mute-icon--off i-fluent-speaker-mute-16-regular"
                  aria-hidden="true"
                />
              </media-mute-button>
              <media-fullscreen-button
                class="feed-card__player-control"
                aria-label="Toggle fullscreen"
                target="media"
              >
                <span
                  class="feed-card__player-control-icon feed-card__player-fullscreen-icon feed-card__player-fullscreen-icon--enter i-fluent-full-screen-maximize-16-regular"
                  aria-hidden="true"
                />
                <span
                  class="feed-card__player-control-icon feed-card__player-fullscreen-icon feed-card__player-fullscreen-icon--exit i-fluent-full-screen-minimize-16-regular"
                  aria-hidden="true"
                />
              </media-fullscreen-button>
            </div>
          </template>
        </VideoProgressFooter>
      </media-player>
      <ResilientImage
        v-else
        :src="item.thumbnailUrl"
        :alt="item.filename"
        loading="lazy"
        :retry-while="appStore.isScanning"
        :class="fitTallMedia ? 'h-full w-full object-contain' : 'h-full w-full object-cover'"
      />
      <LocalVideoFeedback
        v-if="vidstackReady"
        :poster="item.thumbnailUrl"
        :has-frame="hasHomeVideoFrame"
        :pending="false"
        :failed="isHomeVideoFailed"
        :cover-fit="fitTallMedia ? 'contain' : 'cover'"
        :active="showHomeVideoControls"
        :spinner-delay="220"
        @retry="retryHomeVideoPlayback"
      />
      <div
        v-if="showHomeVideoPausedIndicator && !isHomeVideoFailed"
        class="feed-card__pause-indicator"
        aria-hidden="true"
      >
        <span class="feed-card__pause-icon i-fluent-play-20-filled" />
      </div>
    </div>

    <div class="grid gap-[0.6rem] px-4 pt-[0.7rem] pb-[0.15rem]">
      <p v-if="likesStore.actionError(item.id)" class="m-0 rounded-lg border border-red-500/40 px-3 py-2 text-sm text-text" role="alert" data-test="like-action-error">{{ likesStore.actionError(item.id) }}</p>
      <div class="flex items-center justify-between gap-[0.65rem]">
        <div class="flex items-center gap-[0.65rem]">
          <button
            v-if="authStore.canUseSavedItems"
            class="inline-flex items-center justify-center w-8 h-8 border-0 bg-transparent cursor-pointer transition-[opacity,transform] duration-180 hover:opacity-72 hover:-translate-y-px disabled:opacity-50 disabled:cursor-wait disabled:transform-none"
            :class="{ 'text-[#e5484d]': likesStore.isLiked(item.id) }"
            type="button"
            :aria-label="likeActionLabel"
            :aria-pressed="likesStore.isLiked(item.id)"
            :title="likeActionLabel"
            :disabled="likesStore.isPending(item.id)"
            @click="handleLike"
          >
            <span
              class="w-[1.45rem] h-[1.45rem]"
              :class="likesStore.isLiked(item.id) ? 'i-fluent-heart-20-filled' : 'i-fluent-heart-20-regular'"
              aria-hidden="true"
            />
          </button>
          <RouterLink custom :to="imageRoute" v-slot="{ href, navigate }">
            <a
              :href="href"
              class="inline-flex items-center justify-center w-8 h-8 border-0 bg-transparent cursor-pointer color-inherit transition-[opacity,transform] duration-180 hover:opacity-72 hover:-translate-y-px"
              :aria-label="openMediaLabel"
              :title="openMediaLabel"
              @click="handleImageNavigation($event, navigate)"
            >
              <svg class="w-[1.45rem] h-[1.45rem]" viewBox="0 0 24 24" role="presentation">
                <path
                  d="M5 6.5A1.5 1.5 0 0 1 6.5 5h11A1.5 1.5 0 0 1 19 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 17.5zm2.5 8 2.5-3 2.5 2.5 2-2 2.5 3"
                  fill="none"
                  stroke="currentColor"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="1.8"
                />
                <circle cx="15.25" cy="8.75" r="1.25" fill="currentColor" />
              </svg>
            </a>
          </RouterLink>
          <RouterLink
            class="inline-flex items-center justify-center w-8 h-8 border-0 bg-transparent cursor-pointer color-inherit transition-[opacity,transform] duration-180 hover:opacity-72 hover:-translate-y-px"
            :to="folderReadingRoute(item.folderSlug)"
            :aria-label="t('post.viewer.openFolder')"
            :title="t('post.viewer.openFolder')"
          >
            <span class="i-fluent-folder-16-regular w-[1.30rem] h-[1.30rem]" aria-hidden="true" />
          </RouterLink>
        </div>
        <div class="flex items-center gap-[0.65rem]">
          <a
            v-if="isHomeContext"
            class="inline-flex items-center justify-center w-8 h-8 border-0 bg-transparent cursor-pointer color-inherit transition-[opacity,transform] duration-180 hover:opacity-72 hover:-translate-y-px"
            :href="downloadOriginalMediaUrl"
            download
            :aria-label="t('post.viewer.downloadOriginalFile')"
            :title="t('post.viewer.downloadOriginalFile')"
          >
            <svg class="w-[1.45rem] h-[1.45rem]" viewBox="0 0 24 24" role="presentation">
              <path
                d="M12 4.75v9.5m0 0 3.5-3.5M12 14.25l-3.5-3.5M5.75 16.75v1.5A1.75 1.75 0 0 0 7.5 20h9a1.75 1.75 0 0 0 1.75-1.75v-1.5"
                fill="none"
                stroke="currentColor"
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="1.8"
              />
            </svg>
          </a>
          <a
            class="inline-flex items-center justify-center w-8 h-8 border-0 bg-transparent cursor-pointer color-inherit transition-[opacity,transform] duration-180 hover:opacity-72 hover:-translate-y-px"
            :href="originalMediaUrl"
            target="_blank"
            rel="noreferrer"
            :aria-label="t('post.viewer.openOriginalFile')"
            :title="t('post.viewer.openOriginalFile')"
          >
            <svg class="w-[1.45rem] h-[1.45rem]" viewBox="0 0 24 24" role="presentation">
              <path
                d="M14 5h5v5m0-5-7.5 7.5M10 7H7.5A2.5 2.5 0 0 0 5 9.5v7A2.5 2.5 0 0 0 7.5 19h7a2.5 2.5 0 0 0 2.5-2.5V14"
                fill="none"
                stroke="currentColor"
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="1.8"
              />
            </svg>
          </a>
          <CollectionBookmark
            :item="item"
            placement="feed"
          />
        </div>
      </div>

      <p class="m-0 text-[0.88rem]">
        <strong class="mr-[0.35rem]">{{ displayFolderTitle }}</strong>
        {{ caption }}
      </p>
      <p class="m-0 text-muted text-[0.72rem] uppercase tracking-[0.05em]">
        {{ formattedDate }}
      </p>
    </div>

    <div v-if="menuOpen" class="fixed inset-0 z-50 flex items-center justify-center p-6 bg-black/48" @click.self="menuOpen = false">
      <div class="w-[min(100%,22rem)] overflow-hidden bg-surface border border-border rounded-[1rem] shadow-[var(--shadow)]">
        <button
          v-if="authStore.canManageLibrary"
          class="flex items-center gap-[0.8rem] w-full px-4 py-[0.95rem] border-0 border-b border-border text-text bg-transparent cursor-pointer text-left"
          type="button"
          @click="openCaptionEditor"
        >
          <span class="i-fluent-edit-16-regular w-[1.15rem] h-[1.15rem] shrink-0" aria-hidden="true" />
          <span>{{ t('post.viewer.editCaption') }}</span>
        </button>
        <button
          class="flex items-center gap-[0.8rem] w-full px-4 py-[0.95rem] border-0 border-b border-border text-text bg-transparent cursor-pointer text-left"
          type="button"
          @click="openOriginal"
        >
          <svg class="w-[1.15rem] h-[1.15rem] shrink-0" viewBox="0 0 24 24" role="presentation">
            <path
              d="M14 5h5v5m0-5-7.5 7.5M10 7H7.5A2.5 2.5 0 0 0 5 9.5v7A2.5 2.5 0 0 0 7.5 19h7a2.5 2.5 0 0 0 2.5-2.5V14"
              fill="none"
              stroke="currentColor"
              stroke-linecap="round"
              stroke-linejoin="round"
              stroke-width="1.8"
            />
          </svg>
          <span>{{ t('post.viewer.openOriginalFile') }}</span>
        </button>
        <button
          v-if="authStore.canDeleteMedia && indexedMediaCount !== null"
          class="flex items-center gap-[0.8rem] w-full px-4 py-[0.95rem] border-0 border-b border-border text-[#d93025] bg-transparent cursor-pointer text-left disabled:opacity-70 disabled:cursor-wait"
          type="button"
          :disabled="deleting"
          @click="handleDelete"
        >
          <svg class="w-[1.15rem] h-[1.15rem] shrink-0" viewBox="0 0 32 32" role="presentation">
            <path d="M12 12h2v12h-2z" fill="currentColor" />
            <path d="M18 12h2v12h-2z" fill="currentColor" />
            <path
              d="M4 6v2h2v20a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8h2V6zm4 22V8h16v20z"
              fill="currentColor"
            />
            <path d="M12 2h8v2h-8z" fill="currentColor" />
          </svg>
          <span>{{ t('post.viewer.deletePost') }}</span>
        </button>
        <p v-else-if="authStore.canDeleteMedia" class="m-0 px-4 py-3 text-sm text-muted">
          {{ t('post.feedCard.delete.countUnavailable') }}
        </p>
        <button
          class="flex items-center gap-[0.8rem] w-full px-4 py-[0.95rem] border-0 text-text bg-transparent cursor-pointer text-left"
          type="button"
          @click="menuOpen = false"
        >
          <svg class="w-[1.15rem] h-[1.15rem] shrink-0" viewBox="0 0 24 24" role="presentation">
            <path
              d="m7 7 10 10M17 7 7 17"
              fill="none"
              stroke="currentColor"
              stroke-linecap="round"
              stroke-linejoin="round"
              stroke-width="1.8"
            />
          </svg>
          <span>{{ t('common.cancel') }}</span>
        </button>
      </div>
    </div>

    <Teleport to="body">
      <PostCaptionModal
        v-if="isEditingCaption"
        :filename="item.filename"
        :caption="item.caption"
        :error="captionError"
        :loading="captionSaving"
        @cancel="closeCaptionEditor"
        @save="handleCaptionSave"
      />
    </Teleport>

    <ConfirmDialog
      v-if="confirmDeleteOpen"
      :title="t('post.feedCard.delete.title')"
      :message="deleteDialogMessage"
      :confirm-label="deleteDialogConfirmLabel"
      :loading="deleting"
      @cancel="confirmDeleteOpen = false"
      @confirm="confirmDelete"
    >
      <template #details>
        <label class="flex items-start gap-3 mt-3 cursor-pointer select-none">
          <input
            v-model="deleteOriginalFromDisk"
            class="mt-[0.2rem]"
            type="checkbox"
            :disabled="deleting"
          />
          <span class="grid gap-[0.18rem]">
            <span class="text-[0.92rem] font-semibold text-text">{{ t('post.feedCard.delete.deleteOriginalLabel') }}</span>
            <span class="text-[0.84rem] text-muted">{{ t('post.feedCard.delete.deleteOriginalDescription') }}</span>
          </span>
        </label>
        <p
          v-if="deleteOriginalFromDisk"
          class="m-0 mt-3 px-3 py-[0.8rem] rounded-[0.9rem] border border-[rgba(217,48,37,0.24)] text-[0.84rem] text-[#b42318] bg-[rgba(217,48,37,0.08)]"
        >
          {{ t('post.feedCard.delete.deleteOriginalWarning') }}
        </p>
        <p
          v-if="deleteError"
          role="alert"
          class="m-0 mt-3 px-3 py-[0.8rem] rounded-[0.9rem] border border-[rgba(217,48,37,0.24)] text-[0.84rem] text-[#b42318] bg-[rgba(217,48,37,0.08)]"
        >
          {{ deleteError }}
        </p>
      </template>
    </ConfirmDialog>
  </article>
</template>

<script setup lang="ts">
import { folderReadingRoute } from '../utils/work-gallery';

import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import type { MediaFullscreenChangeEvent, PlayerSrc } from 'vidstack';
import type { MediaPlayerElement } from 'vidstack/elements';

import { deleteImage, trashImage } from '../api/gallery';
import { useImageCaptionEditor } from '../composables/useImageCaptionEditor';
import { useLazyHlsLoader } from '../composables/useLazyHlsLoader';
import { useNativeVideoMuteSync } from '../composables/useNativeVideoMuteSync';
import { useVideoFrameReady } from '../composables/useVideoFrameReady';
import { useVideoStoryboard } from '../composables/useVideoStoryboard';
import { useAppStore } from '../stores/app';
import { useAuthStore } from '../stores/auth';
import { useCollectionsStore } from '../stores/collections';
import { useExploreStore } from '../stores/explore';
import { useFeedStore } from '../stores/feed';
import { useFoldersStore } from '../stores/folders';
import { useLikesStore } from '../stores/likes';
import { useMomentsStore } from '../stores/moments';
import { useReelsStore } from '../stores/reels';
import type { FeedItem, PostMediaItem } from '../types/api';
import { resolveDisplayCaption } from '../utils/caption';
import { formatFolderTitle } from '../utils/folder-titles';
import { toPlayerSrc } from '../utils/hls-detection';
import { legacyPostFailureKey } from '../utils/legacy-post-removal';
import { formatMediaDuration, formatVideoTimestamp } from '../utils/media';
import { resolveFeedAspectRatio } from '../utils/media-layout';
import { getOriginalMediaDownloadUrl, getOriginalMediaUrl } from '../utils/original-media';
import { applyVideoMutePreference, createVideoMuteStorage } from '../utils/video-mute';
import { ensureVidstackLoaded, isVidstackRegistered } from '../utils/vidstack-loader';
import Avatar from './Avatar.vue';
import CarouselMediaStage from './CarouselMediaStage.vue';
import CollectionBookmark from './CollectionBookmark.vue';
import ConfirmDialog from './ConfirmDialog.vue';
import LocalVideoFeedback from './LocalVideoFeedback.vue';
import PostCaptionModal from './PostCaptionModal.vue';
import ResilientImage from './ResilientImage.vue';
import VideoProgressFooter from './VideoProgressFooter.vue';

interface HomeVideoVisibilityChange {
  id: number;
  ratio: number;
  centerOffset: number;
}

const HOME_IMAGE_DOUBLE_TAP_WINDOW_MS = 320;
const HOME_VIDEO_OBSERVER_THRESHOLDS = [0, 0.2, 0.4, 0.6, 0.8, 1];

function createHomeReelSessionKey(): string {
  // getRandomValues also works when self-hosted over plain HTTP on a LAN.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `home:${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

const props = withDefaults(
  defineProps<{
    item: FeedItem;
    avatarUrl: string | null;
    hasAvatarStory?: boolean;
    context?: 'default' | 'home';
    isActiveVideo?: boolean;
    fitTallMedia?: boolean;
  }>(),
  {
    hasAvatarStory: false,
    context: 'default',
    isActiveVideo: false,
    fitTallMedia: false
  }
);

const emit = defineEmits<{
  openFolderStory: [folderSlug: string];
  videoVisibilityChange: [payload: HomeVideoVisibilityChange];
}>();

const appStore = useAppStore();
const videoMuteStorage = createVideoMuteStorage(() => appStore.videoMuted);
const authStore = useAuthStore();
const feedStore = useFeedStore();
const likesStore = useLikesStore();
const foldersStore = useFoldersStore();
const momentsStore = useMomentsStore();
const route = useRoute();
const router = useRouter();
const { t, locale } = useI18n();
const menuOpen = ref(false);
const deleting = ref(false);
const confirmDeleteOpen = ref(false);
const deleteOriginalFromDisk = ref(false);
const deleteError = ref<string | null>(null);
const isEditingCaption = ref(false);
const feedCardElement = ref<HTMLElement | null>(null);
const availableMediaWidth = ref(0);
const homeVideoTarget = ref<HTMLElement | null>(null);
const homePlayerElement = ref<MediaPlayerElement | null>(null);
useNativeVideoMuteSync(homePlayerElement, () => appStore.videoMuted, (muted) => appStore.setVideoMuted(muted));
const isHomeVideoPaused = ref(false);
const isHomeVideoFullscreen = ref(false);
const homeVideoCanPlay = ref(false);
const homeVideoFailed = ref(false);
const homeOriginalFailed = ref(false);
const homeVideoActivated = ref(Boolean(props.isActiveVideo));
const homeVideoRetryNonce = ref(0);
const homeVideoDurationMs = ref(props.item.durationMs ?? 0);
const homeVideoCurrentTimeMs = ref(0);
const lastHomeImageTapAt = ref(0);
const heartBurstEl = ref<HTMLElement | null>(null);
const carouselIndex = ref(0);
const localHydratedMediaItems = ref<PostMediaItem[] | null>(null);
const hydratingMedia = ref(false);
const vidstackReady = ref(isVidstackRegistered());
let isCardMounted = true;

let homeImageTapResetTimer: ReturnType<typeof setTimeout> | null = null;
let mediaFrameResizeObserver: ResizeObserver | null = null;
let homeVideoObserver: IntersectionObserver | null = null;
let homeVideoResizeObserver: ResizeObserver | null = null;
let homeVideoMaximumRatio = 1;
let removeHomePlayerEventListeners: (() => void) | null = null;
const {
  saving: captionSaving,
  error: captionError,
  saveCaption,
  clearError: clearCaptionError
} = useImageCaptionEditor();

const isHomeContext = computed(() => props.context === 'home');
const displayedMediaItems = computed<PostMediaItem[]>(() => {
  const propItems = props.item.mediaItems ?? [];
  const localItems = localHydratedMediaItems.value ?? [];
  return localItems.length > propItems.length ? localItems : propItems;
});
const carouselTotalCount = computed(() => Math.max(props.item.itemCount ?? 0, displayedMediaItems.value.length));
const isCarousel = computed(() => props.item.postType === 'carousel' && carouselTotalCount.value > 1);
const isSingleVideo = computed(() => !isCarousel.value && props.item.mediaType === 'video');
const reelMediaId = computed(() => props.item.mediaItems?.[0]?.imageId ?? props.item.id);
const imageRoute = computed(() =>
  isSingleVideo.value
    ? {
        name: 'reels',
        params: { id: String(reelMediaId.value) },
        query: isHomeContext.value ? { from: 'home' } : {}
      }
    : {
        name: 'image',
        params: { id: String(props.item.id) },
        query: route.query
      }
);
const shouldLoadHomeVidstack = computed(
  () => isHomeContext.value && isSingleVideo.value
);
const showHomeStoryAvatar = computed(() => isHomeContext.value && props.hasAvatarStory);
const shouldOpenPostInModal = computed(() => props.context !== 'home');
const displayFolderTitle = computed(() => formatFolderTitle(props.item, appStore.nestedFolderTitleFormat));
const folderStoriesLabel = computed(() => t('post.feedCard.openStories', { name: displayFolderTitle.value }));
const folderAvatarLabel = computed(() => t('post.feedCard.openFolderAvatar', { name: displayFolderTitle.value }));
const likeActionLabel = computed(() => likesStore.toggleAriaLabel(likesStore.isLiked(props.item.id)));
const openMediaLabel = computed(() =>
  isSingleVideo.value ? t('post.feedCard.openReel') : t('post.feedCard.openPost')
);
const caption = computed(() => resolveDisplayCaption(props.item));
const formattedDate = computed(() =>
  new Date(props.item.takenAt ?? props.item.sortTimestamp).toLocaleDateString(locale.value, {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  })
);
const formattedDuration = computed(() => formatMediaDuration(props.item.durationMs));
const mediaAspectRatio = computed(() => resolveFeedAspectRatio(props.item.width, props.item.height));
const HOME_VIDEO_MAX_WIDTH = 468;
const HOME_VIDEO_ASPECT_RATIO = 4 / 5;
const viewportHeight = ref(typeof window === 'undefined' ? 800 : window.innerHeight);

function mediaFrameStyle(aspectRatio: string, keepControlsWidth = false) {
  if (!props.fitTallMedia || !isHomeContext.value || availableMediaWidth.value <= 0) {
    return { aspectRatio };
  }

  const [widthRatio, heightRatio] = aspectRatio.split('/').map((value) => Number(value.trim()));
  const ratio = widthRatio > 0 && heightRatio > 0 ? widthRatio / heightRatio : 1;
  const naturalHeight = availableMediaWidth.value / ratio;
  const fitsViewport = naturalHeight <= viewportHeight.value;
  // Fit the media itself. Leave images that already fit alone, regardless of caption height.
  const mediaHeight = fitsViewport ? naturalHeight : Math.max(96, viewportHeight.value - 32);
  if (keepControlsWidth) {
    // Keep the controls full-width and give percentage-height media a definite frame.
    return { aspectRatio, width: '100%', height: `${mediaHeight}px` };
  }
  if (fitsViewport) return { aspectRatio };
  const width = Math.min(availableMediaWidth.value, mediaHeight * ratio);
  return {
    aspectRatio,
    width: `${width}px`,
    maxWidth: '100%',
    marginInline: 'auto'
  };
}

// Keep Home single-video previews in a fixed 4:5 frame (up to 468 x 585),
// matching the Reels preview proportion independently of source dimensions,
// while scaling by viewport height on short screens when fitTallMedia is enabled.
const homeVideoFrameStyle = computed(() => {
  const baseStyle = {
    width: `min(100%, ${HOME_VIDEO_MAX_WIDTH}px)`,
    aspectRatio: '4 / 5',
    marginInline: 'auto'
  };
  if (!props.fitTallMedia || !isHomeContext.value) {
    return baseStyle;
  }

  const effectiveWidth = availableMediaWidth.value > 0
    ? Math.min(availableMediaWidth.value, HOME_VIDEO_MAX_WIDTH)
    : HOME_VIDEO_MAX_WIDTH;
  const naturalHeight = effectiveWidth / HOME_VIDEO_ASPECT_RATIO;
  if (naturalHeight <= viewportHeight.value) {
    return baseStyle;
  }

  const mediaHeight = Math.max(96, viewportHeight.value - 32);
  const fittedWidth = Math.round(Math.min(effectiveWidth, mediaHeight * HOME_VIDEO_ASPECT_RATIO) * 100) / 100;
  return {
    aspectRatio: '4 / 5',
    width: `${fittedWidth}px`,
    maxWidth: `min(100%, ${HOME_VIDEO_MAX_WIDTH}px)`,
    height: `${mediaHeight}px`,
    marginInline: 'auto'
  };
});

function updateViewportHeight() {
  viewportHeight.value = window.innerHeight;
  if (props.fitTallMedia && isHomeContext.value && !mediaFrameResizeObserver) {
    availableMediaWidth.value = feedCardElement.value?.getBoundingClientRect().width ?? 0;
  }
}

function observeMediaFrameWidth() {
  mediaFrameResizeObserver?.disconnect();
  mediaFrameResizeObserver = null;
  window.removeEventListener('resize', updateViewportHeight);
  const card = feedCardElement.value;
  if (!card || !props.fitTallMedia || !isHomeContext.value) return;

  window.addEventListener('resize', updateViewportHeight);
  // Measure the full card, so shrinking a photo never changes the available width.
  availableMediaWidth.value = card.getBoundingClientRect().width;
  if (typeof ResizeObserver !== 'undefined') {
    mediaFrameResizeObserver = new ResizeObserver(([entry]) => {
      if (entry) availableMediaWidth.value = entry.contentRect.width;
    });
    mediaFrameResizeObserver.observe(card);
  }
}

watch([feedCardElement, isHomeContext, () => props.fitTallMedia], observeMediaFrameWidth, { flush: 'post' });
const homeImageSrc = computed(() => (props.item.isAnimated ? props.item.previewUrl : props.item.thumbnailUrl));
const activeMediaImageId = computed(() =>
  isCarousel.value ? displayedMediaItems.value[carouselIndex.value]?.imageId ?? props.item.id : props.item.id
);
const originalMediaUrl = computed(() => getOriginalMediaUrl(activeMediaImageId.value));
const downloadOriginalMediaUrl = computed(() => getOriginalMediaDownloadUrl(activeMediaImageId.value));
const homeOriginalVideoSource = computed(() => {
  if (homeOriginalFailed.value) {
    return null;
  }
  const first = props.item.mediaItems?.[0];
  if (!first || first.playbackStrategy !== 'original') {
    return null;
  }
  if (first.originalUrl) {
    return { url: first.originalUrl, mimeType: first.mimeType };
  }
  if (Number.isSafeInteger(first.imageId) && first.imageId > 0) {
    return { url: getOriginalMediaUrl(first.imageId), mimeType: first.mimeType };
  }
  return null;
});
const shouldBindHomeVideoSource = computed(
  () => shouldLoadHomeVidstack.value && (Boolean(homeOriginalVideoSource.value) || homeVideoActivated.value)
);
const resolvedHomeVideoUrl = computed(() => {
  if (props.item.hlsUrl) return props.item.hlsUrl;
  if (homeOriginalVideoSource.value) {
    return homeOriginalVideoSource.value.url;
  }
  return props.item.previewUrl;
});
const rawHomeVideoSource = computed<PlayerSrc>(() =>
  toPlayerSrc(
    resolvedHomeVideoUrl.value,
    props.item.hlsUrl ? null : homeOriginalVideoSource.value?.mimeType
  )
);
const {
  loaders: homeVideoLoaders,
  resolvedSource: homeVideoSource,
  hlsError: homeVideoHlsError,
  retry: retryHomeVideoHls
} = useLazyHlsLoader(() => (shouldBindHomeVideoSource.value ? rawHomeVideoSource.value : ''));
const { hasFrame: hasHomeVideoFrame } = useVideoFrameReady(
  homePlayerElement,
  () => (shouldBindHomeVideoSource.value ? `${props.item.id}:${resolvedHomeVideoUrl.value}:${homeVideoRetryNonce.value}` : null)
);
const isHomeVideoFailed = computed(() => homeVideoFailed.value || homeVideoHlsError.value);
const homeVideoTimeLabel = computed(() =>
  formatVideoTimestamp(
    homeVideoDurationMs.value > 0 ? homeVideoDurationMs.value : props.item.durationMs,
    homeVideoCurrentTimeMs.value
  )
);
const showHomeVideoControls = computed(() => props.isActiveVideo || isHomeVideoFullscreen.value);
const showHomeVideoSurfaceControls = computed(() => props.isActiveVideo || isHomeVideoFullscreen.value);
const showHomeVideoPausedIndicator = computed(() => showHomeVideoSurfaceControls.value && isHomeVideoPaused.value);
const {
  storyboard: homeVideoStoryboard,
  triggerNow: triggerHomeVideoStoryboardNow
} = useVideoStoryboard({
  scope: 'gallery',
  mediaId: () => (shouldLoadHomeVidstack.value ? reelMediaId.value : null),
  mediaVersion: () => props.item.mediaItems?.[0]?.previewUrl ?? props.item.previewUrl ?? null,
  enabled: () => shouldLoadHomeVidstack.value && showHomeVideoControls.value,
  playbackStable: () =>
    shouldLoadHomeVidstack.value &&
    showHomeVideoControls.value &&
    !isHomeVideoFailed.value &&
    homeVideoCanPlay.value
});
// A preview can have only the first few items. Never use its size as the removal scope.
const indexedMediaCount = computed(() => {
  const count = props.item.itemCount ?? (props.item.postType === 'single' ? 1 : null);
  return count !== null && Number.isSafeInteger(count) && count > 0 && count >= displayedMediaItems.value.length
    ? count
    : null;
});
watch(
  () => props.isActiveVideo || isHomeVideoFullscreen.value,
  (active) => {
    if (active) {
      homeVideoActivated.value = true;
    }
  },
  { immediate: true }
);
watch(
  () => props.item.id,
  () => {
    homeOriginalFailed.value = false;
    homeVideoCanPlay.value = false;
    homeVideoActivated.value = Boolean(props.isActiveVideo || isHomeVideoFullscreen.value);
  }
);
watch([resolvedHomeVideoUrl, shouldBindHomeVideoSource], () => {
  homeVideoCanPlay.value = false;
});
watch([() => props.item.id, indexedMediaCount, () => authStore.canDeleteMedia], () => {
  confirmDeleteOpen.value = false;
});
const deleteDialogMessage = computed(() =>
  deleteOriginalFromDisk.value
    ? t('post.feedCard.delete.messagePermanent', { count: indexedMediaCount.value })
    : t('post.feedCard.delete.messageTrash', { count: indexedMediaCount.value })
);
const deleteDialogConfirmLabel = computed(() =>
  deleteOriginalFromDisk.value ? t('post.feedCard.delete.confirmPermanent') : t('post.feedCard.delete.confirm')
);

function isPrimaryPlainClick(event: MouseEvent) {
  return !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && Boolean(
    target.closest(
      'a, button, input, textarea, select, media-play-button, media-mute-button, media-fullscreen-button, media-time-slider'
    )
  );
}

function clearHomeImageTapResetTimer() {
  if (homeImageTapResetTimer) {
    clearTimeout(homeImageTapResetTimer);
    homeImageTapResetTimer = null;
  }
}

function queueHomeImageTapReset() {
  clearHomeImageTapResetTimer();
  homeImageTapResetTimer = setTimeout(() => {
    lastHomeImageTapAt.value = 0;
    homeImageTapResetTimer = null;
  }, HOME_IMAGE_DOUBLE_TAP_WINDOW_MS);
}

async function likeFromMedia() {
  if (!authStore.canUseSavedItems || likesStore.isLiked(props.item.id) || likesStore.isPending(props.item.id)) {
    return;
  }

  await likesStore.toggleLike(props.item);
}

function triggerHeartBurst() {
  const el = heartBurstEl.value;
  if (!el) return;

  // Restart animation cleanly
  el.classList.remove('feed-card__heart-burst--active');
  void el.offsetWidth; // force reflow
  el.classList.add('feed-card__heart-burst--active');
}

async function openHomeReelOverlay(focusTarget?: HTMLElement | null) {
  if (focusTarget) {
    // Make the clicked Reel surface the return-focus target for its modal.
    // Keyboard activation already focuses the surface before Enter/Space.
    focusTarget.focus({ preventScroll: true });
  }
  appStore.clearImageModalBackground();
  appStore.setReelModalBackground(route.fullPath);
  // The history entry, not the scrolling URL, identifies this opening.
  // Returning Forward to that entry restores its original queue and cursor.
  await router.push({
    ...imageRoute.value,
    state: { reelSessionKey: createHomeReelSessionKey() }
  });
}

function handleImageNavigation(event: MouseEvent, navigate: () => void) {
  if (!isPrimaryPlainClick(event)) {
    return;
  }

  event.preventDefault();

  if (isSingleVideo.value) {
    if (isHomeContext.value) {
      void openHomeReelOverlay(homeVideoTarget.value);
      return;
    }
    // Reel routes are standalone full-page navigation, not image modals.
    appStore.clearImageModalBackground();
  } else if (shouldOpenPostInModal.value) {
    appStore.setImageModalBackground(route.fullPath);
  }

  navigate();
}

function handleHomeImageClick(event: MouseEvent) {
  if (!isHomeContext.value || props.item.mediaType !== 'image' || !isPrimaryPlainClick(event)) {
    return;
  }

  const now = Date.now();
  if (lastHomeImageTapAt.value > 0 && now - lastHomeImageTapAt.value <= HOME_IMAGE_DOUBLE_TAP_WINDOW_MS) {
    lastHomeImageTapAt.value = 0;
    clearHomeImageTapResetTimer();
    triggerHeartBurst();
    void likeFromMedia();
    return;
  }

  lastHomeImageTapAt.value = now;
  queueHomeImageTapReset();
}

function emitHomeVideoVisibility(ratio: number, centerOffset = Number.POSITIVE_INFINITY) {
  if (!isHomeContext.value || props.item.mediaType !== 'video') {
    return;
  }

  emit('videoVisibilityChange', {
    id: props.item.id,
    ratio,
    centerOffset
  });
}

function syncHomeVideoTimelineState(player: MediaPlayerElement | null = homePlayerElement.value) {
  if (!player) {
    return;
  }

  if (Number.isFinite(player.duration) && player.duration > 0) {
    homeVideoDurationMs.value = player.duration * 1000;
  }

  if (Number.isFinite(player.currentTime) && player.currentTime >= 0) {
    homeVideoCurrentTimeMs.value = player.currentTime * 1000;
  }
}

function stopHomeVideoObserver(options: { clearVisibility?: boolean } = {}) {
  homeVideoObserver?.disconnect();
  homeVideoObserver = null;
  homeVideoResizeObserver?.disconnect();
  homeVideoResizeObserver = null;
  window.removeEventListener('resize', updateHomeVideoObserver);

  if (options.clearVisibility ?? true) {
    emitHomeVideoVisibility(0);
  }
}

function updateHomeVideoObserver() {
  const target = homeVideoTarget.value;
  if (!target) {
    return;
  }

  const { width, height } = target.getBoundingClientRect();
  const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
  const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
  // Oversized vertical videos can fill the viewport while showing less than 55% of their total area.
  const maximumRatio = width > 0 && height > 0
    ? (Math.min(width, viewportWidth) / width) * (Math.min(height, viewportHeight) / height)
    : 1;

  if (homeVideoObserver && homeVideoMaximumRatio === maximumRatio) {
    return;
  }

  homeVideoObserver?.disconnect();
  homeVideoMaximumRatio = maximumRatio;
  const observer = new IntersectionObserver(
    (entries) => {
      const entry = entries[0];
      if (!entry || homeVideoObserver !== observer) {
        return;
      }

      const centerOffset = Math.abs(entry.boundingClientRect.top + entry.boundingClientRect.height / 2 - window.innerHeight / 2);
      const visibleRatio = entry.isIntersecting ? Math.min(1, entry.intersectionRatio / maximumRatio) : 0;
      emitHomeVideoVisibility(visibleRatio, centerOffset);
    },
    {
      threshold: HOME_VIDEO_OBSERVER_THRESHOLDS.map((threshold) => threshold * maximumRatio)
    }
  );

  homeVideoObserver = observer;
  observer.observe(target);
}

function startHomeVideoObserver() {
  if (!isHomeContext.value || props.item.mediaType !== 'video' || !homeVideoTarget.value || homeVideoObserver) {
    return;
  }

  updateHomeVideoObserver();
  window.addEventListener('resize', updateHomeVideoObserver);
  if (typeof ResizeObserver !== 'undefined') {
    homeVideoResizeObserver = new ResizeObserver(updateHomeVideoObserver);
    homeVideoResizeObserver.observe(homeVideoTarget.value);
  }
}

function syncHomeVideoMuted(player: MediaPlayerElement, muted: boolean) {
  applyVideoMutePreference(player, muted);
}

async function syncHomeVideoPlayback() {
  if (!isHomeContext.value || props.item.mediaType !== 'video') {
    return;
  }

  const player = homePlayerElement.value;
  if (!player) {
    return;
  }

  if (!props.isActiveVideo && !isHomeVideoFullscreen.value) {
    isHomeVideoPaused.value = false;
    void player.pause().catch(() => {
      // Ignore pause rejections before the provider is ready.
    });
    syncHomeVideoMuted(player, appStore.videoMuted);
    return;
  }

  if (!homeVideoSource.value || !(player as unknown as { src?: unknown }).src) {
    await nextTick();
    if (!homeVideoSource.value || (!props.isActiveVideo && !isHomeVideoFullscreen.value)) {
      return;
    }
  }

  syncHomeVideoMuted(player, appStore.videoMuted);

  try {
    await player.play();
    homeVideoFailed.value = false;
    isHomeVideoPaused.value = false;
  } catch (error) {
    // Preserve the shared sound preference when the browser blocks autoplay.
    // Avoid flashing the centered pause icon while a freshly activated cold preview is still loading before can-play.
    const isAutoplayBlocked =
      error instanceof DOMException
        ? error.name === 'NotAllowedError'
        : Boolean(error && typeof error === 'object' && 'name' in error && (error as { name?: unknown }).name === 'NotAllowedError');
    if (isAutoplayBlocked || player.hasAttribute('data-can-play')) {
      isHomeVideoPaused.value = showHomeVideoSurfaceControls.value;
    }
  }
}

function handleHomeVideoError() {
  const originalSource = homeOriginalVideoSource.value;
  if (
    originalSource &&
    !props.item.hlsUrl &&
    props.item.previewUrl &&
    props.item.previewUrl !== originalSource.url
  ) {
    // Original volume may be offline while a cached preview exists; fall back once.
    // Never force homeVideoActivated=true on inactive cards so passive scrolling does not start cold transcodes.
    homeOriginalFailed.value = true;
    homeVideoFailed.value = false;
    return;
  }
  homeVideoFailed.value = true;
}

async function retryHomeVideoPlayback() {
  homeVideoFailed.value = false;
  homeOriginalFailed.value = false;
  homeVideoActivated.value = true;
  homeVideoRetryNonce.value += 1;
  const hlsLoaded = await retryHomeVideoHls();
  if (!hlsLoaded) return;
  await nextTick();
  await syncHomeVideoPlayback();
}

function handleHomeVideoPlay() {
  isHomeVideoPaused.value = false;
  syncHomeVideoTimelineState();

  if (!props.isActiveVideo && !isHomeVideoFullscreen.value) {
    void homePlayerElement.value?.pause().catch(() => {
      // Ignore pause rejections before the provider is ready.
    });
  }
}

function handleHomeVideoPause() {
  isHomeVideoPaused.value = showHomeVideoSurfaceControls.value;
  syncHomeVideoTimelineState();
}

function handleHomeVideoDurationChange(event: Event) {
  if (event instanceof CustomEvent && typeof event.detail === 'number' && event.detail > 0) {
    homeVideoDurationMs.value = event.detail * 1000;
  }

  syncHomeVideoTimelineState();
}

function handleHomeVideoTimeUpdate(event: Event) {
  if (
    event instanceof CustomEvent &&
    typeof event.detail === 'object' &&
    event.detail !== null &&
    'currentTime' in event.detail &&
    typeof event.detail.currentTime === 'number'
  ) {
    homeVideoCurrentTimeMs.value = event.detail.currentTime * 1000;
    return;
  }

  syncHomeVideoTimelineState();
}

function handleHomeVideoEnded() {
  homeVideoCurrentTimeMs.value = homeVideoDurationMs.value;
}

async function handleHomeVideoSurfaceClick(event: MouseEvent) {
  if (!showHomeVideoSurfaceControls.value || !isPrimaryPlainClick(event) || isInteractiveTarget(event.target)) {
    return;
  }

  if (isHomeContext.value && !isHomeVideoFullscreen.value) {
    const opener = event.currentTarget instanceof HTMLElement ? event.currentTarget : homeVideoTarget.value;
    await openHomeReelOverlay(opener);
    return;
  }

  const player = homePlayerElement.value;
  if (!player) {
    return;
  }

  if (player.paused) {
    await syncHomeVideoPlayback();
    return;
  }

  isHomeVideoPaused.value = true;
  void player.pause().catch(() => {
    // Ignore pause rejections before the provider is ready.
  });
}

function handleHomeVideoSurfaceKeydown(event: KeyboardEvent) {
  if (isInteractiveTarget(event.target)) {
    return;
  }

  if (event.key !== 'Enter' && event.key !== ' ') {
    return;
  }

  event.preventDefault();
  void handleHomeVideoSurfaceClick(new MouseEvent('click', { button: 0 }));
}

function handleHomeVideoFullscreenChange(event: MediaFullscreenChangeEvent) {
  // Vidstack events extend Event (not CustomEvent), and data-fullscreen can still reflect the previous state.
  const nextFullscreen =
    typeof event.detail === 'boolean'
      ? event.detail
      : homePlayerElement.value?.hasAttribute('data-fullscreen') === true;

  isHomeVideoFullscreen.value = nextFullscreen;

  if (nextFullscreen) {
    stopHomeVideoObserver({ clearVisibility: false });
    emitHomeVideoVisibility(1, -1);
    void syncHomeVideoPlayback();
    return;
  }

  startHomeVideoObserver();
  void syncHomeVideoPlayback();
}

function bindHomePlayerEventListeners(player: MediaPlayerElement | null) {
  removeHomePlayerEventListeners?.();
  removeHomePlayerEventListeners = null;

  if (!player) {
    return;
  }

  const handleReady = () => {
    homeVideoFailed.value = false;
    syncHomeVideoTimelineState(player);
    void syncHomeVideoPlayback();
  };
  const handleCanPlay = () => {
    homeVideoCanPlay.value = true;
    handleReady();
  };
  const handlePlaying = () => {
    homeVideoCanPlay.value = true;
  };
  const handlePlay = () => {
    handleHomeVideoPlay();
  };
  const handlePause = () => {
    handleHomeVideoPause();
  };
  const handleDuration = (event: Event) => {
    handleHomeVideoDurationChange(event);
  };
  const handleTimeUpdate = (event: Event) => {
    handleHomeVideoTimeUpdate(event);
  };
  const handleEnded = () => {
    handleHomeVideoEnded();
  };

  player.addEventListener('loaded-metadata', handleReady);
  player.addEventListener('can-play', handleCanPlay);
  player.addEventListener('playing', handlePlaying);
  player.addEventListener('play', handlePlay);
  player.addEventListener('pause', handlePause);
  player.addEventListener('duration-change', handleDuration);
  player.addEventListener('time-update', handleTimeUpdate);
  player.addEventListener('ended', handleEnded);

  removeHomePlayerEventListeners = () => {
    player.removeEventListener('loaded-metadata', handleReady);
    player.removeEventListener('can-play', handleCanPlay);
    player.removeEventListener('playing', handlePlaying);
    player.removeEventListener('play', handlePlay);
    player.removeEventListener('pause', handlePause);
    player.removeEventListener('duration-change', handleDuration);
    player.removeEventListener('time-update', handleTimeUpdate);
    player.removeEventListener('ended', handleEnded);
  };

  if (player.hasAttribute('data-can-play')) {
    homeVideoCanPlay.value = true;
    void syncHomeVideoPlayback();
  }
}

function openOriginal() {
  menuOpen.value = false;
  window.open(getOriginalMediaUrl(props.item.id), '_blank', 'noopener,noreferrer');
}

async function openCaptionEditor() {
  menuOpen.value = false;
  clearCaptionError();
  await nextTick();
  isEditingCaption.value = true;
}

function closeCaptionEditor() {
  clearCaptionError();
  isEditingCaption.value = false;
}

async function handleCaptionSave(nextCaption: string | null) {
  try {
    await saveCaption(props.item, nextCaption);
    closeCaptionEditor();
  } catch {
    // The modal surfaces the current error state.
  }
}

function handleDelete() {
  if (!authStore.canDeleteMedia || indexedMediaCount.value === null || deleting.value) {
    return;
  }

  menuOpen.value = false;
  deleteOriginalFromDisk.value = false;
  deleteError.value = null;
  confirmDeleteOpen.value = true;
}

async function handleLike() {
  if (!authStore.canUseSavedItems) {
    return;
  }

  await likesStore.toggleLike(props.item);
}

async function confirmDelete() {
  if (!confirmDeleteOpen.value || !authStore.canDeleteMedia || indexedMediaCount.value === null || deleting.value) {
    return;
  }

  deleting.value = true;
  deleteError.value = null;

  try {
    const deleted = deleteOriginalFromDisk.value ? await deleteImage(props.item.id) : await trashImage(props.item.id);
    feedStore.removeImage(deleted.id);
    likesStore.removeImage(deleted.id);
    const removedFolder = foldersStore.removeImage(deleted.id, deleted.folderSlug, props.item.mediaType);
    momentsStore.removeImage(deleted.id);
    useExploreStore().invalidate();
    useReelsStore().reset();
    void useCollectionsStore().refreshAfterLibraryMutation({ removedPostIds: [deleted.id] }).catch(() => undefined);
    appStore.removeIndexedImage(removedFolder ? 1 : 0, props.item.mediaType);
    confirmDeleteOpen.value = false;
    deleteOriginalFromDisk.value = false;
  } catch (error) {
    deleteError.value = t(legacyPostFailureKey(error));
  } finally {
    deleting.value = false;
  }
}

async function requestMoreCarouselMedia() {
  if (hydratingMedia.value || displayedMediaItems.value.length >= carouselTotalCount.value) {
    return;
  }

  const targetPostId = props.item.id;
  hydratingMedia.value = true;
  try {
    const items = await feedStore.hydratePostMedia(targetPostId);
    if (isCardMounted && props.item.id === targetPostId && items.length > 0) {
      localHydratedMediaItems.value = items;
    }
  } catch {
    // Keep the card responsive so CarouselMediaStage clears pendingIndex and allows retry.
  } finally {
    if (isCardMounted && props.item.id === targetPostId) {
      hydratingMedia.value = false;
    }
  }
}

watch(
  shouldLoadHomeVidstack,
  async (needsVidstack) => {
    if (!needsVidstack || vidstackReady.value) {
      return;
    }

    try {
      await ensureVidstackLoaded();
      if (!isCardMounted) {
        return;
      }
      vidstackReady.value = true;
      await nextTick();
      if (isCardMounted) {
        void syncHomeVideoPlayback();
      }
    } catch {
      // Keep poster fallback rendered if async player chunk fails to load.
    }
  },
  { immediate: true }
);

watch(
  () => homeVideoTarget.value,
  () => {
    stopHomeVideoObserver();
    startHomeVideoObserver();
  }
);

watch(
  () => props.item.id,
  () => {
    isHomeVideoPaused.value = false;
    homeVideoFailed.value = false;
    homeVideoDurationMs.value = props.item.durationMs ?? 0;
    homeVideoCurrentTimeMs.value = 0;
    carouselIndex.value = 0;
    localHydratedMediaItems.value = null;
    hydratingMedia.value = false;
  }
);

watch(
  () => props.isActiveVideo,
  () => {
    void syncHomeVideoPlayback();
  }
);

watch(isHomeVideoFullscreen, () => {
  void syncHomeVideoPlayback();
});

watch(
  () => appStore.videoMuted,
  (videoMuted) => {
    const player = homePlayerElement.value;
    if (!player) {
      return;
    }

    syncHomeVideoMuted(player, videoMuted);
  }
);

watch(homePlayerElement, (player) => {
  isHomeVideoPaused.value = false;
  homeVideoCanPlay.value = false;
  homeVideoFailed.value = false;
  homeVideoDurationMs.value = props.item.durationMs ?? 0;
  homeVideoCurrentTimeMs.value = 0;
  bindHomePlayerEventListeners(player);
});

watch(
  () => props.context,
  (context) => {
    if (context === 'home' && props.item.mediaType === 'video') {
      if (!isHomeVideoFullscreen.value) {
        startHomeVideoObserver();
      }
      void syncHomeVideoPlayback();
      return;
    }

    stopHomeVideoObserver();
    isHomeVideoPaused.value = false;
    void homePlayerElement.value?.pause().catch(() => {
      // Ignore pause rejections before the provider is ready.
    });
  }
);

onMounted(() => {
  observeMediaFrameWidth();
  if (!isHomeVideoFullscreen.value) {
    startHomeVideoObserver();
  }
  void syncHomeVideoPlayback();
});

onBeforeUnmount(() => {
  isCardMounted = false;
  window.removeEventListener('resize', updateViewportHeight);
  mediaFrameResizeObserver?.disconnect();
  mediaFrameResizeObserver = null;
  clearHomeImageTapResetTimer();
  stopHomeVideoObserver();
  isHomeVideoPaused.value = false;
  removeHomePlayerEventListeners?.();
  removeHomePlayerEventListeners = null;
  void homePlayerElement.value?.pause().catch(() => {
    // Ignore pause rejections before the provider is ready.
  });
});
</script>

<style scoped>
/* ── Double-tap heart burst ─────────────────────────────────────────── */
.feed-card__heart-burst {
  /* Always centered in the image card */
  position: absolute;
  inset: 0;
  margin: auto;
  width: 6.5rem;
  height: 6.5rem;
  opacity: 0;
  color: #e5484d;
  pointer-events: none;
  transform: scale(0);
  filter:
    drop-shadow(0 0 12px rgba(229, 72, 77, 0.65))
    drop-shadow(0 3px 8px rgba(0, 0, 0, 0.28));
  z-index: 10;
}

.feed-card__heart-burst-icon {
  display: block;
  width: 100%;
  height: 100%;
}

.feed-card__heart-burst--active {
  animation: feed-heart-burst 1.1s ease-out forwards;
  will-change: transform, opacity;
}

@keyframes feed-heart-burst {
  /* Phase 1 — spring pop-in */
  0%   { opacity: 0;   transform: translateY(0) scale(0) rotate(0deg); }
  16%  { opacity: 1;   transform: translateY(0) scale(1.4) rotate(0deg); }
  26%  { opacity: 1;   transform: translateY(0) scale(0.88) rotate(0deg); }
  36%  { opacity: 1;   transform: translateY(0) scale(1.1) rotate(0deg); }
  46%  { opacity: 1;   transform: translateY(0) scale(1) rotate(0deg); }

  /* Phase 2 — tilt left while beginning to rise */
  58%  { opacity: 1;   transform: translateY(-60%) scale(1) rotate(-18deg); }

  /* Phase 3 — straighten and continue rising */
  70%  { opacity: 1;   transform: translateY(-150%) scale(0.95) rotate(0deg); }

  /* Phase 4 — rocket upward and fade, clipped by overflow:hidden */
  100% { opacity: 0;   transform: translateY(-350%) scale(0.82) rotate(0deg); }
}
</style>
