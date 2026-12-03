<template>
  <article
    class="reel-player-card"
    :class="{ 'reel-player-card--portrait': isPortrait }"
    :style="{ '--reel-item-ratio': String(stageRatio) }"
  >
    <div class="reel-player-card__stage">
      <slot />
    </div>
  </article>
</template>

<script setup lang="ts">
import { computed } from 'vue';

const props = withDefaults(
  defineProps<{
    width?: number;
    height?: number;
  }>(),
  {
    width: 9,
    height: 16
  }
);

const isPortrait = computed(() => props.height >= props.width);
const stageRatio = computed(() => {
  if (props.width > 0 && props.height > 0) {
    return props.width / props.height;
  }
  return 9 / 16;
});
</script>

<style scoped>
.reel-player-card {
  --reel-stage-gap: 0.75rem;
  --reel-stage-inline-gap: 1.25rem;
  --reel-stage-max-width: 24.4rem;
  display: grid;
  place-items: center;
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  padding: calc(var(--reel-stage-gap) / 2) 0;
  container-type: size;
}

.reel-player-card__stage {
  position: relative;
  justify-self: center;
  align-self: center;
  width: min(100%, var(--reels-desktop-stage-width, var(--reel-stage-max-width)));
  height: auto;
  max-height: 100%;
  max-width: calc(100% - var(--reel-stage-inline-gap));
  aspect-ratio: var(--reel-item-ratio, 9 / 16);
  overflow: hidden;
  border-radius: 0.6rem;
  background: #000;
  box-shadow: none;
}

@supports (width: 1cqw) {
  .reel-player-card__stage {
    /* Fit the card's actual content box, then derive height from width so
       portrait and landscape stages preserve their natural ratio cleanly. */
    width: min(
      calc(100cqw - var(--reel-stage-inline-gap)),
      calc(100cqh * var(--reel-item-ratio, 9 / 16))
    );
  }
}

@media (max-width: 767.98px) {
  .reel-player-card {
    --reel-stage-gap: 0;
    --reel-stage-inline-gap: 0;
    padding: 0;
  }

  .reel-player-card__stage {
    width: 100%;
    height: 100%;
    max-width: none;
    max-height: none;
    border-radius: 0;
  }
}
</style>
