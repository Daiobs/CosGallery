<template>
  <div class="video-progress-footer" :class="`video-progress-footer--${variant}`">
    <div class="video-progress-footer__meta">
      <div class="video-progress-footer__slot video-progress-footer__slot--leading">
        <slot name="leading" />
        <span class="video-progress-footer__time">{{ timeLabel }}</span>
      </div>
      <div class="video-progress-footer__slot video-progress-footer__slot--trailing">
        <slot name="trailing" />
      </div>
    </div>

    <div class="video-progress-footer__timeline-shell">
      <media-time-slider
        class="vds-slider vds-time-slider video-progress-footer__slider"
        aria-label="Seek video"
        @pointerenter="emit('scrub-intent')"
        @pointerdown="emit('scrub-intent')"
        @drag-start="emit('scrub-intent')"
      >
        <div class="vds-slider-track video-progress-footer__track" />
        <div class="vds-slider-track vds-slider-progress video-progress-footer__track-progress" />
        <div class="vds-slider-track vds-slider-track-fill video-progress-footer__track-fill" />
        <div class="vds-slider-thumb video-progress-footer__thumb" />
        <media-slider-preview
          v-if="storyboard"
          class="vds-slider-preview video-progress-footer__preview"
        >
          <media-slider-thumbnail
            class="vds-thumbnail video-progress-footer__thumbnail"
            :src.prop="storyboard"
          />
          <media-slider-value
            class="vds-slider-value video-progress-footer__preview-time"
            type="pointer"
            format="time"
          />
        </media-slider-preview>
      </media-time-slider>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { ThumbnailStoryboard } from 'vidstack';

withDefaults(
  defineProps<{
    timeLabel: string;
    variant?: 'feed' | 'viewer';
    storyboard?: ThumbnailStoryboard | null;
  }>(),
  {
    variant: 'feed',
    storyboard: null
  }
);

const emit = defineEmits<{
  'scrub-intent': [];
}>();
</script>
