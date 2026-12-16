import { computed, nextTick, onBeforeUnmount, ref, watch, type Ref } from 'vue';
import type { MediaPlayerElement } from 'vidstack/elements';
import type { PlayerSrc } from 'vidstack';
import { fetchReelPlayback } from '../api/gallery';
import { RequestError } from '../api/http';
import type { ReelPlayback } from '../types/api';
import { HLS_MIME_TYPE, isHlsUrl, normalizeMimeType } from '../utils/hls-detection';
import { applyVideoMutePreference } from '../utils/video-mute';

export interface VideoPlaybackItem { mediaId: number; previewUrl: string }

type PlaybackState = 'idle' | 'resolving' | 'preparing' | 'buffering' | 'playing' | 'paused' | 'blocked' | 'error';
type VolumePlaybackBlockCode = 'VOLUME_OFFLINE' | 'VOLUME_DISABLED' | 'VOLUME_IDENTITY_BLOCKED';

function extractVolumeBlockCode(error: unknown): VolumePlaybackBlockCode | null {
  if (!(error instanceof RequestError) || !error.payload || typeof error.payload !== 'object') {
    return null;
  }
  const code = (error.payload as { code?: unknown }).code;
  if (code === 'VOLUME_OFFLINE' || code === 'VOLUME_DISABLED' || code === 'VOLUME_IDENTITY_BLOCKED') {
    return code;
  }
  if (code === 'VOLUME_EMPTY_REVIEW_REQUIRED') {
    return 'VOLUME_IDENTITY_BLOCKED';
  }
  return null;
}

// Only the active card resolves/loads media. No cold-preview request is issued
// merely to discover whether it exists, and no background transcode is started.
export function useVideoPlayback(
  item: () => VideoPlaybackItem,
  active: () => boolean,
  player: Ref<MediaPlayerElement | null>,
  muted: () => boolean,
  autoplay: () => boolean = () => true,
  fetchPlayback: typeof fetchReelPlayback = fetchReelPlayback
) {
  const state = ref<PlaybackState>('idle');
  const source = ref('');
  const sourceMime = ref('video/mp4');
  const plan = ref<ReelPlayback | null>(null);
  const volumeBlockCode = ref<VolumePlaybackBlockCode | null>(null);
  // Our scoped native loader supports real MOV/MKV MIME types beyond the
  // built-in PlayerSrc union. Do not relabel those bytes as MP4.
  const videoSource = computed<PlayerSrc>(() => active() && source.value
    ? { src: source.value, type: sourceMime.value } as PlayerSrc : '');
  const statusText = computed(() => {
    if (state.value === 'error' && volumeBlockCode.value) {
      if (volumeBlockCode.value === 'VOLUME_DISABLED') {
        return '该存储卷已暂停同步与写入（冻结只读），且当前视频暂无可用缓存。';
      }
      if (volumeBlockCode.value === 'VOLUME_IDENTITY_BLOCKED') {
        return '该存储卷校验受阻，暂时无法加载原件或生成预览，请先在设置中检查。';
      }
      return '原件所在存储卷当前离线，且当前视频暂无可用缓存，请连接硬盘后再播放。';
    }
    return ({
      idle: '', resolving: '正在选择播放源…', preparing: source.value === plan.value?.remuxUrl && !plan.value?.remuxReady
        ? '正在准备播放（无损换封装，不降低清晰度）…'
        : source.value === plan.value?.previewUrl && !plan.value?.previewReady
          ? '正在准备播放（兼容预览，首次可能需要转换）…' : '正在准备播放…',
      buffering: '正在缓冲…', playing: '', paused: '', blocked: '浏览器阻止了自动播放，请点击播放。',
      error: '视频暂时无法播放，请重试。'
    })[state.value];
  });
  let controller: AbortController | null = null;
  let epoch = 0;
  let pendingPlay: number | null = null;
  const attemptedSources = new Set<string>();
  let userPaused = false;
  let wantsPlay = false;
  let fallbackPending: number | null = null;
  let removeListeners: (() => void) | undefined;

  function canPlayRemux(candidate: ReelPlayback) {
    return Boolean(candidate.remuxUrl && candidate.remuxMimeType);
  }

  const canUsePreview = computed(() => state.value === 'error' && Boolean(plan.value)
    && source.value !== plan.value?.previewUrl);
  const storyboardReady = computed(() => Boolean(plan.value?.storyboardReady));
  const playbackVersion = computed(() => plan.value?.previewUrl ?? item().previewUrl ?? null);

  function selectSource(url: string, mime?: string | null) {
    epoch += 1;
    pendingPlay = null;
    attemptedSources.add(url);
    const resolvedMime = mime ? normalizeMimeType(mime) : (isHlsUrl(url) ? HLS_MIME_TYPE : 'video/mp4');
    sourceMime.value = resolvedMime || 'video/mp4';
    source.value = url;
    state.value = 'preparing';
  }

  async function resolve(startPlaying = autoplay()) {
    controller?.abort();
    const token = ++epoch;
    pendingPlay = null;
    source.value = '';
    plan.value = null;
    volumeBlockCode.value = null;
    attemptedSources.clear();
    userPaused = false;
    wantsPlay = startPlaying;
    if (!active()) { state.value = 'idle'; return; }
    state.value = 'resolving';
    controller = new AbortController();
    try {
      const candidate = await fetchPlayback(item().mediaId, controller.signal);
      if (token !== epoch || !active()) return;
      plan.value = candidate;
      if (candidate.originalUrl && candidate.originalMimeType) {
        selectSource(candidate.originalUrl!, candidate.originalMimeType!);
      } else if (canPlayRemux(candidate)) {
        selectSource(candidate.remuxUrl!, candidate.remuxMimeType!);
      } else if (candidate.hlsUrl) {
        selectSource(candidate.hlsUrl, HLS_MIME_TYPE);
      } else {
        selectSource(candidate.previewUrl);
      }
    } catch (error) {
      if (token !== epoch || !active()) return;
      if (!(error instanceof Error && error.name === 'AbortError')) {
        volumeBlockCode.value = extractVolumeBlockCode(error);
        state.value = 'error';
      }
    }
  }

  async function chooseFallback(checkOriginalResponse = false) {
    const token = epoch;
    if (fallbackPending === token || !plan.value) return;
    fallbackPending = token;
    const previousSource = source.value;
    const current = () => token === epoch && active() && !userPaused;
    try {
      // MEDIA_ERR_SRC_NOT_SUPPORTED also covers HTTP failures. Check only the
      // original (HEAD never generates derivatives), not a remux/preview URL.
      if (checkOriginalResponse) {
        const response = await fetch(previousSource, { method: 'HEAD', signal: controller?.signal });
        if (!current()) return;
        if (!response.ok || !response.headers.get('content-type')?.startsWith('video/')) {
          state.value = 'error';
          return;
        }
      }
      if (previousSource === plan.value.originalUrl) {
        const candidate = await fetchPlayback(item().mediaId, controller?.signal, true);
        if (!current()) return;
        // Never apply a fallback for a different source revision.
        if (candidate.originalUrl !== plan.value.originalUrl || candidate.previewUrl !== plan.value.previewUrl) {
          state.value = 'error';
          return;
        }
        plan.value = candidate;
        if (canPlayRemux(candidate) && !attemptedSources.has(candidate.remuxUrl!)) {
          selectSource(candidate.remuxUrl!, candidate.remuxMimeType!);
          return;
        }
      }
      if (current() && !attemptedSources.has(plan.value.previewUrl)) selectSource(plan.value.previewUrl);
      else if (current()) state.value = 'error';
    } catch (error) {
      if (current()) {
        volumeBlockCode.value = extractVolumeBlockCode(error);
        state.value = 'error';
      }
    } finally {
      if (fallbackPending === token) fallbackPending = null;
    }
  }

  function failed(error: unknown) {
    if (!active()) return;
    const name = error && typeof error === 'object' && 'name' in error ? error.name : '';
    const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
    // Cancellation is normal when changing src/cards. Autoplay policy is not a
    // broken preview and must not switch URLs or retry in a timer loop.
    if (name === 'AbortError' || code === 1) return;
    if (userPaused) return;
    if (name === 'NotAllowedError') { state.value = 'blocked'; return; }
    if (code === 3 && plan.value) {
      void chooseFallback();
      return;
    }
    if ((code === 4 || name === 'NotSupportedError') && source.value === plan.value?.originalUrl) {
      void chooseFallback(true);
      return;
    }
    if ((code === 4 || name === 'NotSupportedError') && plan.value?.hlsUrl && source.value === plan.value.hlsUrl) {
      void chooseFallback(false);
      return;
    }
    state.value = 'error';
  }

  // Explicit opt-in still prefers a verified lossless fallback over transcode.
  function usePreview() {
    if (!active() || !canUsePreview.value || !plan.value) return;
    userPaused = false;
    wantsPlay = true;
    void chooseFallback();
  }

  function matchesSource(target: MediaPlayerElement) {
    const actual = target.state.source.src;
    return active() && Boolean(source.value) && typeof actual === 'string'
      && new URL(actual, window.location.href).href === new URL(source.value, window.location.href).href;
  }

  async function play(gesture = false) {
    const target = player.value;
    if (!target || !active() || !source.value || pendingPlay === epoch) return;
    if (gesture) { userPaused = false; wantsPlay = true; }
    // Vidstack rejects play() with a generic Error before can-play. Readiness is
    // not a resource failure, and an old provider must not start a new source.
    if (!matchesSource(target) || !target.state.canPlay) return;
    if (!gesture && (!wantsPlay || userPaused || state.value === 'blocked' || state.value === 'error')) return;
    if (gesture) { userPaused = false; state.value = 'preparing'; }
    const token = epoch;
    pendingPlay = token;
    applyVideoMutePreference(target, muted());
    try {
      await target.play();
      if (token === epoch && target === player.value && active() && !userPaused && !target.paused) state.value = 'playing';
    } catch (error) {
      if (token === epoch && target === player.value) failed(error);
    } finally {
      if (pendingPlay === token) pendingPlay = null;
    }
  }

  async function toggle() {
    if (!active()) return;
    if (state.value === 'error') { await resolve(true); return; }
    if (state.value === 'resolving') { wantsPlay = true; return; }
    if (!source.value || !player.value) return;
    if (player.value.paused || state.value === 'blocked' || userPaused) {
      await play(true);
    } else {
      pause();
    }
  }

  function pause() {
    if (!active()) return;
    userPaused = true;
    wantsPlay = false;
    state.value = 'paused';
    void player.value?.pause().catch(() => undefined);
  }

  function ready() {
    const target = player.value;
    if (!target || !matchesSource(target) || !target.state.canPlay) return;
    if (!wantsPlay && state.value === 'preparing') state.value = 'paused';
    void play();
  }

  watch(player, target => {
    removeListeners?.();
    if (!target) return;
    const playing = () => {
      if (!matchesSource(target)) return;
      if (active() && !userPaused && wantsPlay) state.value = 'playing';
      else void target.pause().catch(() => undefined);
    };
    const error = (event: Event) => {
      if (matchesSource(target)) failed((event as CustomEvent).detail);
    };
    const buffering = () => {
      if (matchesSource(target) && !userPaused && wantsPlay && state.value === 'playing') state.value = 'buffering';
    };
    const paused = () => {
      // Source replacement can emit pause while preparing. Only synchronize
      // an external pause of the current, already playing provider.
      if (!matchesSource(target) || !target.paused || (state.value !== 'playing' && state.value !== 'buffering')) return;
      userPaused = true;
      wantsPlay = false;
      state.value = 'paused';
    };
    target.addEventListener('can-play', ready);
    target.addEventListener('playing', playing);
    target.addEventListener('error', error);
    target.addEventListener('waiting', buffering);
    target.addEventListener('stalled', buffering);
    target.addEventListener('pause', paused);
    removeListeners = () => {
      target.removeEventListener('can-play', ready);
      target.removeEventListener('playing', playing);
      target.removeEventListener('error', error);
      target.removeEventListener('waiting', buffering);
      target.removeEventListener('stalled', buffering);
      target.removeEventListener('pause', paused);
    };
  }, { flush: 'post' });

  watch([active, () => item().mediaId, () => item().previewUrl], () => {
    if (player.value && source.value) void player.value.pause().catch(() => undefined);
    void resolve();
  }, { immediate: true });
  watch(source, async () => { await nextTick(); ready(); }, { flush: 'post' });
  watch(autoplay, value => {
    if (value && !userPaused) { wantsPlay = true; void play(); }
  });
  watch(muted, value => { if (player.value) player.value.muted = value; });
  onBeforeUnmount(() => {
    epoch += 1;
    controller?.abort();
    removeListeners?.();
    if (active()) void player.value?.pause().catch(() => undefined);
  });
  return { videoSource, state, statusText, toggle, play, pause, matchesSource, canUsePreview, usePreview, storyboardReady, playbackVersion };
}
