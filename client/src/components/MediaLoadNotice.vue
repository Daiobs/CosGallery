<template>
  <aside v-if="mediaLoadNotice" class="fixed bottom-5 right-5 z-[100] max-w-[min(30rem,calc(100vw-2.5rem))] rounded-xl border border-border bg-surface p-4 text-sm text-text shadow-xl" role="alert" aria-live="polite" data-test="media-load-notice">
    <strong>{{ noticeTitle }}</strong>
    <p v-if="mediaLoadNotice.code === 'SOURCE_INDEX_OUTDATED'" class="my-2">
      受影响的缩略图或预览尚未修复；即使原图回退可显示，也不表示缓存已修复。
      {{ auth.canManageLibrary ? '请在设置的图库控制中核对路径，手动运行“扫描图库”；索引更新后重新打开图集。' : '请联系管理员更新图库索引，再重新打开图集。' }}
    </p>
    <p v-else-if="mediaLoadNotice.code === 'VOLUME_OFFLINE'" class="my-2">
      部分原件所在硬盘当前未连接，暂无可用本地缓存；已缓存的作品与媒体仍可正常只读浏览。连接对应硬盘后即可加载原图与未缓存内容。
    </p>
    <p v-else-if="mediaLoadNotice.code === 'VOLUME_DISABLED'" class="my-2">
      该存储卷当前处于“暂停同步与写入（冻结只读）”状态，无法实时生成未缓存预览或读取原件；已缓存媒体仍可只读浏览。
    </p>
    <p v-else-if="mediaLoadNotice.code === 'VOLUME_IDENTITY_BLOCKED'" class="my-2">
      该存储卷的身份校验或目录拓扑存在异常，系统已自动阻断未缓存读取与写入；请先核对硬盘与路径配置。
    </p>
    <p v-else class="my-2">索引版本已经更新，请重新打开当前图集取得新媒体地址。本提示不会自动刷新或重复执行任务。</p>
    <div class="flex items-center gap-4">
      <RouterLink v-if="(mediaLoadNotice.code === 'SOURCE_INDEX_OUTDATED' || mediaLoadNotice.code === 'VOLUME_IDENTITY_BLOCKED') && auth.canManageLibrary" to="/settings" class="text-accent" @click="clearMediaDiagnostics">打开图库设置</RouterLink>
      <button type="button" class="ml-auto text-muted" @click="clearMediaDiagnostics">关闭提示</button>
    </div>
  </aside>
</template>
<script setup lang="ts">
import { computed, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { useAuthStore } from '../stores/auth';
import { clearMediaDiagnostics, mediaAccessKey, mediaLoadNotice } from '../utils/media-load-diagnostics';
const auth = useAuthStore();
const noticeTitle = computed(() => {
  switch (mediaLoadNotice.value?.code) {
    case 'SOURCE_INDEX_OUTDATED':
      return '源文件已变化，索引待更新';
    case 'VOLUME_OFFLINE':
      return '原件存储卷当前离线';
    case 'VOLUME_DISABLED':
      return '存储卷已冻结只读';
    case 'VOLUME_IDENTITY_BLOCKED':
      return '存储卷校验受阻';
    default:
      return '媒体地址已过期';
  }
});
watch(mediaAccessKey, clearMediaDiagnostics);
</script>
