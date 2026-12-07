<template>
  <component :is="expanded?'section':'details'" v-if="rows.length" class="batch-ads" aria-label="本批附件集中选择">
    <component :is="expanded?'h3':'summary'">广告附件 · 已勾选 {{ count }} 个具体文件</component>
    <p>新选择接纳的目录，清单内全部广告候选默认勾选（含 TXT / URL 和已识别的广告图片），可按同名或逐项取消。跨本次全部博主、分页和分组；跳过和暂缓目录不处理。</p>
    <p>手动取消及已有批次的选择不因刷新被重新勾选。{{ recycleAds?'本次新确认将在完成索引后送入Windows回收站，不长期保留专用广告附件区':'历史重试保留原确认方式，具体处置见最终清单' }}，清单外文件和已入库历史文件不处理。</p>
    <fieldset :disabled="locked"><div class="actions"><button data-test="ads-select-all" :disabled="!rows.length" @click="choose(true)">勾选全部候选</button><button data-test="ads-clear-all" :disabled="!count" @click="choose(false)">清空本批勾选</button></div>
      <div v-for="ad in rows" :key="ad.filename" class="ad-summary-row" :data-ad-filename="ad.filename"><label><input type="checkbox" :aria-label="`广告候选：${ad.filename}`" :checked="ad.selected===ad.files" :indeterminate="ad.selected>0&&ad.selected<ad.files" @change="choose(($event.target as HTMLInputElement).checked,ad.filename)" /><span><strong>{{ ad.filename }}</strong><small>{{ ad.type }} · {{ ad.directories }} 个接纳目录 / {{ ad.files }} 个文件 · 已选 {{ ad.selected }}<template v-if="ad.automatic"> · 全局已确认广告</template></small></span></label></div>
    </fieldset>
    <section v-if="canScanSuspected&&!expanded" class="suspected-inline-wrap">
      <div class="suspected-header">
        <strong>疑似新宣传广告图发现</strong>
        <button type="button" data-test="scan-suspected-ads" :disabled="locked||suspectedLoading" @click="loadSuspectedAds">
          {{ suspectedLoading ? '分析清单中…' : suspectedLoaded ? '重新检测疑似重复图' : '检测本批疑似新广告图' }}
        </button>
      </div>
      <p v-if="suspectedError" class="suspected-error">{{ suspectedError }}</p>
      <p v-else-if="suspectedNotice" class="suspected-notice" role="status">{{ suspectedNotice }}</p>
      <p v-if="suspectedLoaded&&!suspectedLoading&&!suspectedAds.length" class="suspected-empty">当前草稿未发现跨多套重复出现的未收录同名同大小图片。</p>
      <div v-if="suspectedAds.length" class="suspected-list" data-test="suspected-ads-list">
        <article v-for="item in suspectedAds" :key="`${item.normalizedFilename}:${item.fileSize}`" class="suspected-row" :data-suspected-ad="item.filename">
          <img
            v-if="!failedThumbs.has(thumbKey(item))"
            class="suspected-thumb"
            :src="item.sample.previewUrl"
            :alt="`${item.filename} 预览`"
            loading="lazy"
            decoding="async"
            @error="failedThumbs.add(thumbKey(item))"
          />
          <div v-else class="suspected-thumb suspected-thumb-fallback" aria-hidden="true">无法预览</div>
          <div class="suspected-meta">
            <strong>{{ item.filename }}</strong>
            <small>{{ mediaSize(item.fileSize) }}（{{ item.fileSize }} B）· 出现在 {{ item.directoryCount }} 套作品目录（共 {{ item.fileCount }} 个文件）</small>
            <small>样例：{{ item.sample.sourceRelativePath }} / {{ item.sample.relativePath }} · 将按“文件名 + 精确大小”绑定，不误伤同名正片</small>
          </div>
          <button
            type="button"
            data-test="add-suspected-ad-rule"
            :disabled="locked||addingKey===thumbKey(item)"
            @click="addSuspectedRule(item)"
          >
            {{ addingKey===thumbKey(item) ? '更新规则中…' : item.existingDisabledRuleId!=null ? '重新启用规则并刷新草稿' : '加入规则并刷新草稿' }}
          </button>
        </article>
      </div>
    </section>
  </component>
  <template v-else-if="expanded">
    <p>当前已选入库的目录没有广告候选；跳过和暂缓目录不处理。</p>
  </template>
  <div v-else-if="canScanSuspected&&!locked" class="suspected-standalone" data-test="suspected-ads-standalone">
    <div class="suspected-header">
      <span>当前未命中已知广告规则；如资源站更换了新宣传图，可基于已盘点清单快速检测跨多套重复出现的图片：</span>
      <button type="button" data-test="scan-suspected-ads" :disabled="suspectedLoading" @click="loadSuspectedAds">
        {{ suspectedLoading ? '分析清单中…' : suspectedLoaded ? '重新检测疑似重复图' : '检测疑似新广告图' }}
      </button>
    </div>
    <p v-if="suspectedError" class="suspected-error">{{ suspectedError }}</p>
    <p v-else-if="suspectedNotice" class="suspected-notice" role="status">{{ suspectedNotice }}</p>
    <p v-if="suspectedLoaded&&!suspectedLoading&&!suspectedAds.length" class="suspected-empty">当前草稿未发现跨多套重复出现的未收录同名同大小图片。</p>
    <div v-if="suspectedAds.length" class="suspected-list" data-test="suspected-ads-list">
      <article v-for="item in suspectedAds" :key="`${item.normalizedFilename}:${item.fileSize}`" class="suspected-row" :data-suspected-ad="item.filename">
        <img
          v-if="!failedThumbs.has(thumbKey(item))"
          class="suspected-thumb"
          :src="item.sample.previewUrl"
          :alt="`${item.filename} 预览`"
          loading="lazy"
          decoding="async"
          @error="failedThumbs.add(thumbKey(item))"
        />
        <div v-else class="suspected-thumb suspected-thumb-fallback" aria-hidden="true">无法预览</div>
        <div class="suspected-meta">
          <strong>{{ item.filename }}</strong>
          <small>{{ mediaSize(item.fileSize) }}（{{ item.fileSize }} B）· 出现在 {{ item.directoryCount }} 套作品目录（共 {{ item.fileCount }} 个文件）</small>
          <small>样例：{{ item.sample.sourceRelativePath }} / {{ item.sample.relativePath }} · 将按“文件名 + 精确大小”绑定，不误伤同名正片</small>
        </div>
        <button
          type="button"
          data-test="add-suspected-ad-rule"
          :disabled="locked||addingKey===thumbKey(item)"
          @click="addSuspectedRule(item)"
        >
          {{ addingKey===thumbKey(item) ? '更新规则中…' : item.existingDisabledRuleId!=null ? '重新启用规则并刷新草稿' : '加入规则并刷新草稿' }}
        </button>
      </article>
    </div>
  </div>
  <section v-if="expanded&&canScanSuspected" class="suspected-section" data-test="suspected-ads-section" aria-label="疑似高频重复广告图发现">
    <div class="suspected-header">
      <div>
        <h4>疑似高频重复广告图（基于当前草稿清单，零磁盘重扫）</h4>
        <p>自动找出在 2 套及以上作品目录中以完全相同文件名和字节大小重复出现的未收录图片。肉眼确认缩略图后可一键加入规则，免重扫刷新当前草稿。</p>
      </div>
      <button type="button" data-test="scan-suspected-ads" :disabled="locked||suspectedLoading" @click="loadSuspectedAds">
        {{ suspectedLoading ? '分析中…' : '刷新疑似列表' }}
      </button>
    </div>
    <p v-if="suspectedError" class="suspected-error">{{ suspectedError }}</p>
    <p v-else-if="suspectedNotice" class="suspected-notice" role="status">{{ suspectedNotice }}</p>
    <p v-if="suspectedLoading" role="status">正在从已保存清单筛选疑似高频重复图…</p>
    <p v-else-if="suspectedLoaded&&!suspectedAds.length" class="suspected-empty">当前草稿未发现跨 2 套以上重复出现的未收录同名同大小图片。</p>
    <div v-else-if="suspectedAds.length" class="suspected-list" data-test="suspected-ads-list">
      <article v-for="item in suspectedAds" :key="`${item.normalizedFilename}:${item.fileSize}`" class="suspected-row" :data-suspected-ad="item.filename">
        <img
          v-if="!failedThumbs.has(thumbKey(item))"
          class="suspected-thumb"
          :src="item.sample.previewUrl"
          :alt="`${item.filename} 预览`"
          loading="lazy"
          decoding="async"
          @error="failedThumbs.add(thumbKey(item))"
        />
        <div v-else class="suspected-thumb suspected-thumb-fallback" aria-hidden="true">无法预览</div>
        <div class="suspected-meta">
          <strong>{{ item.filename }}</strong>
          <small>{{ mediaSize(item.fileSize) }}（{{ item.fileSize }} B）· 出现在 {{ item.directoryCount }} 套作品目录（共 {{ item.fileCount }} 个文件）</small>
          <small>样例：{{ item.sample.sourceRelativePath }} / {{ item.sample.relativePath }} · 将按“文件名 + 精确大小”绑定，不误伤同名正片</small>
        </div>
        <button
          type="button"
          data-test="add-suspected-ad-rule"
          :disabled="locked||addingKey===thumbKey(item)"
          @click="addSuspectedRule(item)"
        >
          {{ addingKey===thumbKey(item) ? '更新规则中…' : item.existingDisabledRuleId!=null ? '重新启用规则并刷新草稿' : '加入规则并刷新草稿' }}
        </button>
      </article>
    </div>
  </section>
</template>
<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import * as api from '../api/local-admission';
import { admissionAdSummary, mediaSize, selectAdmissionAds, type AdmissionEntry } from '../utils/admission-ui';
import type { SuspectedAdvertisementCandidate } from '../types/local-admission';

const props = defineProps<{
  entries: AdmissionEntry[];
  locked: boolean;
  recycleAds?: boolean;
  expanded?: boolean;
  collectionId?: string;
  batchId?: string;
}>();
const emit = defineEmits<{ change: []; 'rules-changed': [message: string] }>();

const rows = computed(() => admissionAdSummary(props.entries));
const count = computed(() => rows.value.reduce((n, row) => n + row.selected, 0));
const canScanSuspected = computed(() => Boolean(props.collectionId || props.batchId));

const suspectedAds = ref<SuspectedAdvertisementCandidate[]>([]);
const suspectedLoading = ref(false);
const suspectedLoaded = ref(false);
const suspectedError = ref('');
const suspectedNotice = ref('');
const addingKey = ref<string | null>(null);
const failedThumbs = reactive(new Set<string>());

const thumbKey = (item: SuspectedAdvertisementCandidate) => `${item.normalizedFilename}:${item.fileSize}`;

function choose(selected: boolean, filename?: string) {
  if (props.locked) return;
  selectAdmissionAds(props.entries, selected, filename);
  emit('change');
}

async function loadSuspectedAds() {
  if (!canScanSuspected.value || suspectedLoading.value) return;
  suspectedLoading.value = true;
  suspectedError.value = '';
  try {
    const res = props.collectionId
      ? await api.fetchCollectionSuspectedAds(props.collectionId)
      : props.batchId
        ? await api.fetchBatchSuspectedAds(props.batchId)
        : undefined;
    suspectedAds.value = res?.items ?? [];
    suspectedLoaded.value = true;
  } catch (cause) {
    suspectedError.value = cause instanceof Error ? cause.message : '疑似广告图检测失败';
  } finally {
    suspectedLoading.value = false;
  }
}

async function addSuspectedRule(item: SuspectedAdvertisementCandidate) {
  if (props.locked || addingKey.value) return;
  const key = thumbKey(item);
  addingKey.value = key;
  suspectedError.value = '';
  suspectedNotice.value = '';
  try {
    if (item.existingDisabledRuleId != null) {
      await api.updateAdvertisementRule(item.existingDisabledRuleId, { isEnabled: true });
    } else {
      await api.createAdvertisementRule({
        filename: item.filename,
        matchMode: 'filename_size',
        fileSize: item.fileSize,
        note: '入库核对现场发现（高频重复）'
      });
    }
    const msg = `已将「${item.filename}」（${item.fileSize} B）加入广告规则并免重扫刷新草稿。`;
    suspectedNotice.value = msg;
    await loadSuspectedAds();
    emit('rules-changed', msg);
  } catch (cause) {
    suspectedError.value = cause instanceof Error ? cause.message : '加入广告规则失败';
  } finally {
    addingKey.value = null;
  }
}

onMounted(() => {
  if (props.expanded && canScanSuspected.value) {
    void loadSuspectedAds();
  }
});

watch(
  () => [props.collectionId, props.batchId, props.expanded] as const,
  ([, , expanded]) => {
    suspectedAds.value = [];
    suspectedLoaded.value = false;
    suspectedError.value = '';
    suspectedNotice.value = '';
    failedThumbs.clear();
    if (expanded && canScanSuspected.value) {
      void loadSuspectedAds();
    }
  }
);
</script>
<style scoped>
.batch-ads{border:1px solid #8883;border-radius:.8rem;padding:1rem;margin:1rem 0}summary{cursor:pointer;font-weight:600}p,small{font-size:.8rem;opacity:.8;line-height:1.6}small{display:block}.actions{display:flex;flex-wrap:wrap;gap:.5rem}.ad-summary-row{display:flex;justify-content:space-between;align-items:center;gap:.8rem;flex-wrap:wrap;border-top:1px solid #8883;padding:.6rem 0;overflow-wrap:anywhere}fieldset{border:0;padding:0;min-width:0}button{font:inherit;padding:.5rem .7rem;border:1px solid #8884;border-radius:.5rem;background:var(--bg);color:inherit;cursor:pointer}button:disabled{opacity:.4;cursor:default}
.ad-summary-row label{display:flex;align-items:flex-start;gap:.7rem;cursor:pointer}.ad-summary-row input{margin-top:.4rem}
.suspected-section,.suspected-inline-wrap,.suspected-standalone{border-top:1px solid #8883;margin-top:.9rem;padding-top:.85rem}
.suspected-standalone{border:1px dashed #8884;border-radius:.75rem;padding:.75rem .9rem;margin:.8rem 0}
.suspected-header{display:flex;justify-content:space-between;align-items:flex-start;gap:.75rem;flex-wrap:wrap}
.suspected-header h4{margin:0 0 .25rem;font-size:.9rem}
.suspected-header span{font-size:.8rem;opacity:.82;line-height:1.5;flex:1;min-width:12rem}
.suspected-list{display:grid;gap:.65rem;margin-top:.7rem}
.suspected-row{display:flex;align-items:center;gap:.75rem;flex-wrap:wrap;border:1px solid #8883;border-radius:.65rem;padding:.6rem .75rem;background:rgba(136,136,136,.04)}
.suspected-thumb{width:3.6rem;height:4.8rem;flex:none;object-fit:cover;border-radius:.35rem;border:1px solid #8883;background:#8881}
.suspected-thumb-fallback{display:grid;place-items:center;font-size:.68rem;opacity:.65;text-align:center}
.suspected-meta{flex:1;min-width:12rem;overflow-wrap:anywhere}
.suspected-error{color:#bb2938}
.suspected-notice{color:#216b3a}
.suspected-empty{opacity:.75}
</style>
