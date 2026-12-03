<template>
  <img
    v-if="poster"
    v-show="!hasFrame"
    class="local-video-feedback__cover"
    :src="poster"
    :style="{ objectFit: coverFit }"
    alt=""
    loading="lazy"
    decoding="async"
  />
  <div
    v-if="showStatusContainer"
    class="local-video-feedback__status"
    :class="statusClass"
    data-swipe-ignore="true"
    @click.stop
  >
    <div v-if="failed" class="local-video-feedback__error">
      <p role="alert">{{ statusMessage || t('streamingVideo.unavailable') }}</p>
      <div class="local-video-feedback__actions">
        <button
          type="button"
          data-test="retry-playback"
          @click.stop="emit('retry')"
          @keydown.enter.stop
          @keydown.space.stop
        >
          {{ t('streamingVideo.retry') }}
        </button>
        <button
          v-if="canUsePreview"
          type="button"
          data-test="use-compatible-preview"
          @click.stop="emit('use-preview')"
          @keydown.enter.stop
          @keydown.space.stop
        >
          {{ t('streamingVideo.useCompatiblePreview') }}
        </button>
      </div>
    </div>
    <div v-else-if="blocked" class="local-video-feedback__error" role="status" aria-live="polite">
      <p>{{ statusMessage || t('streamingVideo.autoplayBlocked') }}</p>
      <div class="local-video-feedback__actions">
        <button
          type="button"
          data-test="play-blocked"
          @click.stop="emit('play')"
          @keydown.enter.stop
          @keydown.space.stop
        >
          {{ t('streamingVideo.play') }}
        </button>
      </div>
    </div>
    <template v-else-if="pending">
      <div v-if="showSpinner" class="local-video-feedback__loading" role="status" aria-live="polite">
        <span
          class="local-video-feedback__spinner"
          :aria-label="statusMessage || t('streamingVideo.loading')"
        />
        <span v-if="statusMessage" class="local-video-feedback__caption">{{ statusMessage }}</span>
      </div>
      <span v-else-if="statusMessage" class="sr-only" role="status" aria-live="polite">{{ statusMessage }}</span>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';

const props = withDefaults(
  defineProps<{
    poster?: string;
    hasFrame: boolean;
    pending: boolean;
    failed: boolean;
    blocked?: boolean;
    statusMessage?: string;
    canUsePreview?: boolean;
    coverFit?: 'cover' | 'contain';
    active?: boolean;
    spinnerDelay?: number;
    statusClass?: string;
  }>(),
  {
    poster: '',
    blocked: false,
    statusMessage: '',
    canUsePreview: false,
    coverFit: 'contain',
    active: true,
    spinnerDelay: 0,
    statusClass: ''
  }
);

const emit = defineEmits<{
  retry: [];
  play: [];
  'use-preview': [];
}>();

const { t } = useI18n();
const showSpinner = ref(false);

const showStatusContainer = computed(
  () => props.active && (props.failed || props.blocked || props.pending)
);

watch(
  () => (props.active && props.pending && !props.failed && !props.blocked ? props.spinnerDelay : null),
  (delay, _previous, onCleanup) => {
    showSpinner.value = delay === 0;
    if (delay === null || delay === 0) return;

    const timer = setTimeout(() => {
      showSpinner.value = true;
    }, delay);
    onCleanup(() => clearTimeout(timer));
  },
  { immediate: true }
);
</script>

<style scoped>
.local-video-feedback__cover {
  position: absolute;
  inset: 0;
  z-index: 1;
  display: block;
  width: 100%;
  height: 100%;
  pointer-events: none;
}

.local-video-feedback__status {
  position: absolute;
  inset: 0 0 3.25rem;
  z-index: 2;
  display: grid;
  place-items: center;
  pointer-events: none;
  color: white;
}

.local-video-feedback__loading {
  display: grid;
  justify-items: center;
  gap: 0.45rem;
  max-width: calc(100% - 1.5rem);
}

.local-video-feedback__spinner {
  display: grid;
  place-items: center;
  width: 2rem;
  height: 2rem;
  border-radius: 50%;
  background: rgb(0 0 0 / 55%);
}

.local-video-feedback__spinner::after {
  content: '';
  width: 1rem;
  height: 1rem;
  border: 2px solid rgb(255 255 255 / 35%);
  border-top-color: white;
  border-radius: 50%;
  animation: local-video-spin 0.85s linear infinite;
}

.local-video-feedback__caption {
  padding: 0.3rem 0.65rem;
  border-radius: 0.45rem;
  font-size: 0.8rem;
  text-align: center;
  background: rgb(0 0 0 / 72%);
}

.local-video-feedback__error {
  pointer-events: auto;
  max-width: calc(100% - 1.5rem);
  padding: 0.55rem 0.8rem;
  border-radius: 0.5rem;
  font-size: 0.875rem;
  text-align: center;
  background: rgb(0 0 0 / 80%);
}

.local-video-feedback__error p {
  margin: 0 0 0.4rem;
}

.local-video-feedback__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.45rem;
}

.local-video-feedback__error button {
  padding: 0.25rem 0.7rem;
  border: 1px solid rgb(255 255 255 / 65%);
  border-radius: 0.3rem;
  color: inherit;
  background: transparent;
  cursor: pointer;
}

.local-video-feedback__error button:hover {
  background: rgb(255 255 255 / 18%);
}

.local-video-feedback__error button:focus-visible {
  outline: 2px solid white;
  outline-offset: 2px;
}

@keyframes local-video-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .local-video-feedback__spinner::after {
    animation: none;
  }
}
</style>
