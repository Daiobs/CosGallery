<template>
  <ReelStage :width="item.width" :height="item.height">
    <div
      class="reel-player-card__surface"
      :aria-label="active ? 'Toggle playback' : undefined"
      :role="active ? 'button' : undefined"
      :tabindex="active ? 0 : -1"
      @click="handleSurfaceClick"
      @keydown="handleSurfaceKeydown"
    >
      <media-player
        v-if="vidstackReady"
        ref="playerElement"
        class="reel-player-card__player"
        :src.prop="resolvedVideoSource"
        :title.prop="item.filename"
        :fullscreenOrientation.prop="'none'"
        :playsInline.prop="true"
        :muted.prop="appStore.videoMuted"
        :storage.prop="videoMuteStorage"
        :loop.prop="true"
        :load="playerLoadMode"
        preload="metadata"
        @media-mute-request="appStore.setVideoMuted(true)"
        @media-unmute-request="appStore.setVideoMuted(false)"
        @media-volume-change-request="appStore.setVideoMuted($event.detail === 0)"
      >
        <media-provider :loaders.prop="playerLoaders" />
        <media-poster
          :src.prop="item.thumbnailUrl"
          :alt.prop="item.filename"
        />
        <!-- TikTok-style bottom seek bar -->
        <div class="reel-player-card__seekbar-shell">
          <media-time-slider
            class="reel-player-card__seekbar"
            aria-label="Seek video"
            @click.stop
            @pointerenter="triggerStoryboardNow"
            @pointerdown.stop="handleSeekbarPointerDown"
            @pointerup.stop
            @drag-start="triggerStoryboardNow"
          >
            <div class="reel-player-card__seekbar-track" />
            <div class="reel-player-card__seekbar-track reel-player-card__seekbar-progress" />
            <div class="reel-player-card__seekbar-track reel-player-card__seekbar-fill" />
            <div class="reel-player-card__seekbar-thumb" />
            <media-slider-preview
              v-if="storyboard"
              class="vds-slider-preview reel-player-card__preview"
            >
              <media-slider-thumbnail
                class="vds-thumbnail reel-player-card__thumbnail"
                :src.prop="storyboard"
              />
              <media-slider-value
                class="vds-slider-value reel-player-card__preview-time"
                type="pointer"
                format="time"
              />
            </media-slider-preview>
          </media-time-slider>
        </div>
      </media-player>
      <img
        v-else
        class="reel-player-card__poster-fallback"
        :src="item.thumbnailUrl"
        :alt="item.filename"
      />

      <LocalVideoFeedback
        :poster="item.thumbnailUrl"
        :has-frame="hasFrame"
        :pending="isPlaybackPending"
        :failed="isPlaybackFailed"
        :blocked="state === 'blocked'"
        :status-message="statusText"
        :can-use-preview="canUsePreview"
        :active="active"
        :spinner-delay="REEL_LOADING_SPINNER_DELAY_MS"
        status-class="reel-player-card__status"
        @retry="retryPlayback"
        @play="toggle"
        @use-preview="usePreview"
      />

      <ReelSkeleton
        v-if="active && !hasFrame && !item.thumbnailUrl && !isPlaybackFailed && state !== 'blocked'"
      />

      <div
        v-if="showPausedIndicator && !isPlaybackPending && !isPlaybackFailed"
        class="reel-player-card__pause-indicator"
        aria-hidden="true"
      >
        <span class="reel-player-card__pause-icon i-fluent-play-20-filled" />
      </div>

      <div class="reel-player-card__bottom-fade" aria-hidden="true" />

      <div
        class="reel-player-card__overlay"
        :class="{ 'reel-player-card__overlay--visible': active }"
      >
        <div class="reel-player-card__copy">
          <RouterLink
            class="reel-player-card__folder-row reel-player-card__folder-link"
            :to="folderReadingRoute(item.folderSlug, item.creatorId)"
            aria-label="Open folder"
            @click.stop
          >
            <Avatar
              class="reel-player-card__avatar"
              :name="displayFolderTitle"
              :src="folder?.avatarUrl ?? null"
            />
            <div class="reel-player-card__text">
              <strong class="reel-player-card__folder-name">
                {{ displayFolderTitle }}
              </strong>
              <p class="reel-player-card__folder-description">
                {{ folderDescription }}
              </p>
            </div>
          </RouterLink>
        </div>

        <div class="reel-player-card__controls">
          <div
            v-if="$slots['mobile-action-rail']"
            class="reel-player-card__mobile-actions"
          >
            <slot name="mobile-action-rail" />
          </div>

          <button
            class="reel-player-card__sound-button"
            type="button"
            :aria-label="appStore.videoMuted ? 'Enable sound' : 'Mute sound'"
            @click.stop="toggleSound"
          >
            <span
              class="reel-player-card__sound-icon"
              :class="
                appStore.videoMuted
                  ? 'i-fluent-speaker-mute-16-regular'
                  : 'i-fluent-speaker-2-16-regular'
              "
              aria-hidden="true"
            />
          </button>
        </div>
      </div>
    </div>
  </ReelStage>
</template>

<script setup lang="ts">
import { folderReadingRoute } from '../utils/work-gallery';

import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { RouterLink } from 'vue-router';
import type { MediaProviderLoader } from 'vidstack';
import type { MediaPlayerElement } from 'vidstack/elements';

import { useLazyHlsLoader } from '../composables/useLazyHlsLoader';
import { useNativeVideoMuteSync } from '../composables/useNativeVideoMuteSync';
import { useReelPlayback } from '../composables/useReelPlayback';
import { useVideoFrameReady } from '../composables/useVideoFrameReady';
import { useVideoStoryboard } from '../composables/useVideoStoryboard';
import { useAppStore } from '../stores/app';
import type { ReelItem, FolderSummary } from '../types/api';
import { formatFolderTitle } from '../utils/folder-titles';
import { applyVideoMutePreference, createVideoMuteStorage } from '../utils/video-mute';
import {
  ensureVidstackLoaded,
  getLoadedReelOriginalLoader,
  isVidstackRegistered,
  loadReelOriginalLoader
} from '../utils/vidstack-loader';
import Avatar from './Avatar.vue';
import LocalVideoFeedback from './LocalVideoFeedback.vue';
import ReelSkeleton from './ReelSkeleton.vue';
import ReelStage from './ReelStage.vue';

const REEL_LOADING_SPINNER_DELAY_MS = 220;

const props = defineProps<{
  item: ReelItem;
  folder: FolderSummary | null;
  active: boolean;
}>();
const appStore = useAppStore();
const videoMuteStorage = createVideoMuteStorage(() => appStore.videoMuted);
const playerElement = ref<MediaPlayerElement | null>(null);
useNativeVideoMuteSync(playerElement, () => appStore.videoMuted, (muted) => appStore.setVideoMuted(muted));
const vidstackReady = ref(isVidstackRegistered());
const cachedReelOriginalLoader = getLoadedReelOriginalLoader();
const originalLoaders = shallowRef<MediaProviderLoader[]>(cachedReelOriginalLoader ? [new cachedReelOriginalLoader()] : []);
let cardActive = true;
let removeStoryboardPlaybackListeners: (() => void) | null = null;
const playbackCanPlay = ref(false);

async function ensureReelRuntime() {
  try {
    const tasks: Array<Promise<unknown>> = [];
    if (!vidstackReady.value) {
      tasks.push(ensureVidstackLoaded());
    }
    if (originalLoaders.value.length === 0) {
      tasks.push(
        loadReelOriginalLoader().then((Loader) => {
          if (cardActive && originalLoaders.value.length === 0) {
            originalLoaders.value = [new Loader()];
          }
        })
      );
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
    if (cardActive && !vidstackReady.value) {
      vidstackReady.value = true;
    }
  } catch {
    // Keep poster fallback if async player chunk fails to load.
  }
}

void ensureReelRuntime();

onBeforeUnmount(() => {
  cardActive = false;
  removeStoryboardPlaybackListeners?.();
  removeStoryboardPlaybackListeners = null;
});
const { videoSource, state, statusText, toggle, play, matchesSource, canUsePreview, usePreview, storyboardReady, playbackVersion } = useReelPlayback(
  () => props.item, () => props.active, playerElement, () => appStore.videoMuted
);
const {
  loaders: playerLoaders,
  resolvedSource: resolvedVideoSource,
  hlsError,
  retry: retryHlsLoader
} = useLazyHlsLoader(() => videoSource.value, () => originalLoaders.value);
const resolvedSourceKey = computed(() => {
  if (!props.active) return null;
  const src = resolvedVideoSource.value;
  if (typeof src === 'string') return src ? `${props.item.mediaId}:${src}` : null;
  if (src && typeof src === 'object' && 'src' in src && typeof src.src === 'string') {
    return src.src ? `${props.item.mediaId}:${src.src}` : null;
  }
  return null;
});
const { hasFrame } = useVideoFrameReady(playerElement, () => resolvedSourceKey.value);
const isPlaybackFailed = computed(() => state.value === 'error' || hlsError.value);
const isPlaybackPending = computed(
  () => state.value === 'resolving' || state.value === 'preparing' || state.value === 'buffering'
);
const {
  storyboard,
  triggerNow: triggerStoryboardNow
} = useVideoStoryboard({
  scope: 'reels',
  mediaId: () => props.item.mediaId,
  mediaVersion: () => playbackVersion.value,
  enabled: () => props.active,
  storyboardReady: () => storyboardReady.value,
  playbackStable: () =>
    props.active &&
    !isPlaybackFailed.value &&
    (playbackCanPlay.value || state.value === 'playing')
});
const playerLoadMode = computed(() => (props.active ? 'eager' : 'visible'));
const showPausedIndicator = computed(() => props.active && state.value === 'paused');
const displayFolderTitle = computed(() => formatFolderTitle(props.folder ?? props.item, appStore.nestedFolderTitleFormat));
const folderDescription = computed(() => {
  const segments = props.item.folderPath.replace(/\\/g, '/').split('/').filter(Boolean);
  return segments.at(-1) ? `${segments.at(-1)}/${props.item.filename}` : props.item.filename;
});

watch(
  [playerElement, () => appStore.videoMuted],
  ([player, muted]) => {
    if (player) applyVideoMutePreference(player, muted);
  }
);

watch([() => props.item.mediaId, () => props.active, resolvedSourceKey], () => {
  playbackCanPlay.value = false;
});

watch(
  playerElement,
  (player) => {
    removeStoryboardPlaybackListeners?.();
    removeStoryboardPlaybackListeners = null;
    playbackCanPlay.value = false;
    if (!player) return;
    const markPlaybackReady = () => {
      if (props.active && matchesSource(player)) {
        playbackCanPlay.value = true;
      }
    };
    player.addEventListener('can-play', markPlaybackReady);
    player.addEventListener('playing', markPlaybackReady);
    if (player.hasAttribute('data-can-play') && props.active && matchesSource(player)) {
      playbackCanPlay.value = true;
    }
    removeStoryboardPlaybackListeners = () => {
      player.removeEventListener('can-play', markPlaybackReady);
      player.removeEventListener('playing', markPlaybackReady);
    };
  },
  { flush: 'post' }
);

function handleSeekbarPointerDown() {
  triggerStoryboardNow();
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && Boolean(target.closest('a, button, media-time-slider'));
}
function handleSurfaceClick(event?: MouseEvent) {
  if (!event || !isInteractiveTarget(event.target)) void toggle();
}
function handleSurfaceKeydown(event: KeyboardEvent) {
  if (isInteractiveTarget(event.target) || (event.key !== 'Enter' && event.key !== ' ')) return;
  event.preventDefault();
  void toggle();
}
async function retryPlayback() {
  const hlsLoaded = await retryHlsLoader();
  if (!hlsLoaded) return;
  await nextTick();
  await toggle();
}
function toggleSound() {
  const nextMuted = !appStore.videoMuted;
  appStore.setVideoMuted(nextMuted);
  if (playerElement.value) {
    applyVideoMutePreference(playerElement.value, nextMuted);
  }
  if (props.active && playerElement.value?.paused) void play(true);
}
</script>

<style scoped>
.reel-player-card__surface {
  position: relative;
  display: block;
  width: 100%;
  height: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  text-align: left;
  cursor: pointer;
}

.reel-player-card__player {
  display: block;
  width: 100%;
  height: 100%;
  color: #fff;
  background: #000;
}

.reel-player-card__player :deep(media-provider),
.reel-player-card__player :deep(media-poster),
.reel-player-card__player :deep(video),
.reel-player-card__player :deep(img) {
  display: block;
  width: 100%;
  height: 100%;
}

.reel-player-card__player :deep(video),
.reel-player-card__player :deep(img),
.reel-player-card__poster-fallback {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #000;
}

.reel-player-card__player :deep(media-slider-thumbnail img) {
  min-width: 0 !important;
  min-height: 0 !important;
  max-width: none !important;
  max-height: none !important;
  object-fit: fill !important;
  background: transparent !important;
  border-radius: 0 !important;
}

.reel-player-card__status {
  position: absolute;
  inset: 40% 1rem auto;
  z-index: 2;
  padding: 0.75rem;
  border-radius: 0.5rem;
  color: #fff;
  background: rgb(0 0 0 / 70%);
  text-align: center;
}

.reel-player-card__status button {
  display: block;
  margin: 0.5rem auto 0;
  padding: 0.35rem 0.75rem;
  border: 1px solid currentColor;
  border-radius: 0.35rem;
}

.reel-player-card__pause-indicator {
  position: absolute;
  inset: 50% auto auto 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 4.25rem;
  height: 4.25rem;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.48);
  color: #fff;
  pointer-events: none;
  transform: translate(-50%, -50%);
  z-index: 1;
}

.reel-player-card__pause-icon {
  width: 1.45rem;
  height: 1.45rem;
}

.reel-player-card__bottom-fade {
  position: absolute;
  inset-inline: 0;
  bottom: 0;
  height: 38%;
  background: linear-gradient(180deg, rgba(0, 0, 0, 0) 0%, rgba(0, 0, 0, 0.76) 100%);
  pointer-events: none;
}

.reel-player-card__overlay {
  position: absolute;
  inset-inline: 0;
  bottom: 0;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 1rem;
  padding: 0 1rem 1rem;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.18s ease;
}

.reel-player-card__overlay--visible {
  opacity: 1;
  pointer-events: auto;
}

.reel-player-card__copy {
  min-width: 0;
  max-width: calc(100% - 3.3rem);
}

.reel-player-card__controls {
  position: relative;
  z-index: 2;
  display: inline-flex;
  align-items: flex-end;
  justify-content: flex-end;
}

.reel-player-card__mobile-actions {
  display: none;
}

.reel-player-card__folder-row {
  display: flex;
  align-items: center;
  gap: 0.78rem;
  min-width: 0;
  width: 100%;
}

.reel-player-card__folder-link {
  color: inherit;
  text-decoration: none;
}

.reel-player-card__text {
  flex: 1 1 auto;
  min-width: 0;
}

.reel-player-card__folder-link:hover .reel-player-card__folder-name,
.reel-player-card__folder-link:focus-visible .reel-player-card__folder-name {
  text-decoration: underline;
}

.reel-player-card__folder-link:focus-visible {
  outline: 2px solid rgba(255, 255, 255, 0.72);
  outline-offset: 0.25rem;
  border-radius: 0.85rem;
}

.reel-player-card__avatar {
  width: 2.4rem;
  height: 2.4rem;
  border: 1px solid rgba(255, 255, 255, 0.14);
}

.reel-player-card__folder-name {
  display: block;
  overflow: hidden;
  font-size: 0.96rem;
  font-weight: 700;
  color: rgba(255, 255, 255, 0.98);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.reel-player-card__folder-description {
  display: block;
  margin: 0.18rem 0 0;
  overflow: hidden;
  font-size: 0.8rem;
  line-height: 1.35;
  color: rgba(255, 255, 255, 0.72);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.reel-player-card__sound-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: rgba(230, 233, 239, 0.22);
  color: rgba(255, 255, 255, 0.96);
  cursor: pointer;
  transition:
    color 0.18s ease,
    background-color 0.18s ease,
    opacity 0.18s ease,
    transform 0.15s ease;
}

.reel-player-card__sound-button:hover {
  color: #fff;
  background: rgba(230, 233, 239, 0.3);
  opacity: 0.9;
  transform: translateY(-1px);
}

.reel-player-card__sound-icon {
  width: 1rem;
  height: 1rem;
}

@media (max-width: 767.98px) {
  .reel-player-card__overlay {
    display: block;
    padding: 0 4.85rem 1rem 1rem;
  }

  .reel-player-card__pause-indicator {
    width: 3.9rem;
    height: 3.9rem;
  }

  .reel-player-card__copy {
    max-width: 100%;
  }

  .reel-player-card__controls {
    position: absolute;
    right: 1rem;
    bottom: 1rem;
    display: grid;
    gap: 0.78rem;
    align-items: end;
    justify-items: center;
  }

  .reel-player-card__mobile-actions {
    display: block;
  }

  .reel-player-card__avatar {
    width: 2.15rem;
    height: 2.15rem;
  }

  .reel-player-card__sound-button {
    width: 1.9rem;
    height: 1.9rem;
  }
}

/* ── Bottom seek bar ──────────────────────────────────────── */

.reel-player-card__seekbar-shell {
  position: absolute;
  inset-inline: 0;
  bottom: 0;
  z-index: 4;
  pointer-events: none;
}

.reel-player-card__seekbar {
  position: relative;
  display: block;
  width: 100%;
  /* tall hit-target for comfortable scrubbing */
  height: 1.25rem;
  --media-slider-preview-offset: 72px;
  cursor: pointer;
  touch-action: none;
  pointer-events: auto;
  outline: none;
  -webkit-tap-highlight-color: transparent;
}

.reel-player-card__preview {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.25rem;
  z-index: 6;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.18s ease-out;
  will-change: left, opacity;
  contain: layout paint style;
}

.reel-player-card__preview[data-visible] {
  opacity: 1;
  transition: opacity 0.16s ease-in;
}

/* shared track base */
.reel-player-card__seekbar-track {
  position: absolute;
  inset-inline: 0;
  bottom: 0;
  top: auto;
  height: 2.5px;
  border-radius: 0;
  transform: none;
  transition: height 0.2s cubic-bezier(0.25, 0.46, 0.45, 0.94);
}

/* expand on hover/drag */
.reel-player-card__seekbar-shell:hover .reel-player-card__seekbar-track,
.reel-player-card__seekbar[data-active] .reel-player-card__seekbar-track,
.reel-player-card__seekbar[data-dragging] .reel-player-card__seekbar-track {
  height: 6px;
}

/* track layers */
.reel-player-card__seekbar .reel-player-card__seekbar-track:first-child {
  z-index: 0;
  background: rgba(255, 255, 255, 0.22);
}

.reel-player-card__seekbar-progress {
  z-index: 1;
  width: var(--slider-progress, 0%);
  background: rgba(255, 255, 255, 0.40);
  will-change: width;
}

.reel-player-card__seekbar-fill {
  z-index: 2;
  width: var(--slider-fill, 0%);
  background: #fff;
  will-change: width;
}

/* thumb — only visible on hover/drag/focus */
.reel-player-card__seekbar-thumb {
  position: absolute;
  bottom: 0;
  top: auto;
  left: var(--slider-fill, 0%);
  z-index: 3;
  width: 0.78rem;
  height: 0.78rem;
  border-radius: 999px;
  background: #fff;
  box-shadow: 0 10px 22px rgba(0, 0, 0, 0.32);
  opacity: 0;
  pointer-events: none;
  transform: translate(-50%, 50%);
  transition:
    opacity 0.18s ease,
    transform 0.18s ease;
  will-change: left;
}

.reel-player-card__seekbar-shell:hover .reel-player-card__seekbar-thumb,
.reel-player-card__seekbar[data-active] .reel-player-card__seekbar-thumb,
.reel-player-card__seekbar[data-dragging] .reel-player-card__seekbar-thumb,
.reel-player-card__seekbar[data-focus] .reel-player-card__seekbar-thumb,
.reel-player-card__seekbar:focus-visible .reel-player-card__seekbar-thumb {
  opacity: 1;
  transform: translate(-50%, 40%);
}

.reel-player-card__seekbar[data-focus] .reel-player-card__seekbar-track,
.reel-player-card__seekbar:focus-visible .reel-player-card__seekbar-track {
  box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.16);
}
</style>
