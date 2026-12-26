<template>
  <article class="item-card" :data-test="'admission-item-'+item.key">
    <div class="item-heading">
      <div class="item-title-block">
        <button v-if="waitingCover" class="preview-img-frame waiting-cover-frame" :class="{'is-loading':!loadedWaitingPaths.has(waitingCover.relativePath)&&!failedWaitingPaths.has(waitingCover.relativePath)}"
          type="button" aria-haspopup="dialog" :disabled="failedWaitingPaths.has(waitingCover.relativePath)"
          @click="openSampleLightbox(waitingCover.relativePath, waitingCover.url)">
          <span v-if="!loadedWaitingPaths.has(waitingCover.relativePath)&&!failedWaitingPaths.has(waitingCover.relativePath)" class="preview-loading-hint" data-test="preview-loading-hint" aria-hidden="true">加载中</span>
          <img
            v-if="!failedWaitingPaths.has(waitingCover.relativePath)"
            class="waiting-cover"
            data-test="waiting-cover"
            :src="waitingCover.url"
            :alt="`${item.displayTitle} 等待区封面`"
            loading="lazy"
            decoding="async"
            @load="loadedWaitingPaths.add(waitingCover.relativePath)"
            @error="failedWaitingPaths.add(waitingCover.relativePath)"
          />
          <span v-else class="waiting-cover waiting-cover-fallback" data-test="waiting-cover-fallback">无法预览</span>
        </button>
        <div class="item-title-meta">
          <small>{{ item.group }} · {{ admissionGroups[item.group] }}</small>
          <div v-if="item.upstreamOrigin" class="upstream-origin-badge" data-test="admission-upstream-origin-badge">
            来自 {{ item.upstreamOrigin.source }} · {{ item.upstreamOrigin.sourceOrder != null ? `NO.${String(item.upstreamOrigin.sourceOrder).padStart(3, '0')}` : '上游解包' }} · 入库后自动核销雷达
          </div>
          <p v-else-if="item.upstreamOriginNotice" class="warning upstream-origin-notice" data-test="admission-upstream-origin-notice">
            {{ item.upstreamOriginNotice }}
          </p>
          <h3>{{ item.displayTitle }}</h3>
          <p class="path">{{ item.sourceRelativePath }}</p>
        </div>
      </div>
      <span class="item-metrics" data-test="item-media-summary">
        {{ net.netImages }} 图 · {{ net.videos }} 视频
        <small v-if="net.adImages>0" class="ad-count-note" data-test="item-ad-count-note">已扣除 {{ net.adImages }} 张广告图（总 {{ net.totalImages }} 图）</small>
        <small>{{ previewSize(net) }} · {{ net.other }} 附件 / 其他</small>
      </span>
    </div>
    <div v-if="hasWaitingSamples" class="waiting-samples-bar" data-test="waiting-samples-bar">
      <button type="button" class="samples-toggle-btn" data-test="waiting-samples-toggle" @click="showWaitingSamples=!showWaitingSamples">
        {{ showWaitingSamples ? '收起等待区抽样图' : `抽样查看等待区图片 (${item.previewSamples!.totalSampled})` }}
      </button>
      <small class="hint">仅只读内存缩略图，不写入等待区或图库缓存</small>
    </div>
    <section v-if="showWaitingSamples&&hasWaitingSamples" class="waiting-samples-drawer" data-test="waiting-samples-drawer" aria-label="等待区只读抽样图">
      <div v-if="item.previewSamples!.rootSamples.length" class="sample-group">
        <strong>根目录抽样 ({{ item.previewSamples!.rootSamples.length }})</strong>
        <div class="sample-grid">
          <figure v-for="sample in item.previewSamples!.rootSamples" :key="sample.relativePath" class="sample-tile" :data-sample-path="sample.relativePath">
            <button class="preview-img-frame sample-img-frame" :class="{'is-loading':!loadedWaitingPaths.has(sample.relativePath)&&!failedWaitingPaths.has(sample.relativePath)}"
              type="button" aria-haspopup="dialog" :disabled="failedWaitingPaths.has(sample.relativePath)"
              @click="openSampleLightbox(sample.relativePath, sample.url)">
              <span v-if="!loadedWaitingPaths.has(sample.relativePath)&&!failedWaitingPaths.has(sample.relativePath)" class="preview-loading-hint" data-test="preview-loading-hint" aria-hidden="true">加载中…</span>
              <img
                v-if="!failedWaitingPaths.has(sample.relativePath)"
                :src="sample.url"
                :alt="sample.relativePath"
                loading="lazy"
                decoding="async"
                @load="loadedWaitingPaths.add(sample.relativePath)"
                @error="failedWaitingPaths.add(sample.relativePath)"
              />
              <span v-else class="sample-fallback">无法预览</span>
            </button>
            <figcaption>{{ sample.relativePath }}</figcaption>
          </figure>
        </div>
      </div>
      <div v-for="[branchName, branchList] in waitingBranchSampleEntries" :key="branchName" class="sample-group">
        <strong>📁 {{ branchName }} ({{ branchList.length }})</strong>
        <div class="sample-grid">
          <figure v-for="sample in branchList" :key="sample.relativePath" class="sample-tile" :data-sample-path="sample.relativePath">
            <button class="preview-img-frame sample-img-frame" :class="{'is-loading':!loadedWaitingPaths.has(sample.relativePath)&&!failedWaitingPaths.has(sample.relativePath)}"
              type="button" aria-haspopup="dialog" :disabled="failedWaitingPaths.has(sample.relativePath)"
              @click="openSampleLightbox(sample.relativePath, sample.url)">
              <span v-if="!loadedWaitingPaths.has(sample.relativePath)&&!failedWaitingPaths.has(sample.relativePath)" class="preview-loading-hint" data-test="preview-loading-hint" aria-hidden="true">加载中…</span>
              <img
                v-if="!failedWaitingPaths.has(sample.relativePath)"
                :src="sample.url"
                :alt="sample.relativePath"
                loading="lazy"
                decoding="async"
                @load="loadedWaitingPaths.add(sample.relativePath)"
                @error="failedWaitingPaths.add(sample.relativePath)"
              />
              <span v-else class="sample-fallback">无法预览</span>
            </button>
            <figcaption>{{ sample.relativePath }}</figcaption>
          </figure>
        </div>
      </div>
    </section>
    <p v-if="item.group==='A'" class="hint">目前未找到已有作品候选，不等于已证明从未收录。可查找已有作品；确认独立时仍可选择新作品。</p>
    <p v-if="item.ads.length&&!isAdmissionSelected(model)&&!isAdmissionCompletedLater(item)" class="hint ad-readonly-note" data-test="item-ads-readonly">检测到 {{ item.ads.length }} 个广告 / 附件候选{{ net.adImages>0?`（其中 ${net.adImages} 张为自动广告图，已从正片张数扣除）`:'' }}；选择接纳后可逐项核对或取消。</p>
    <ul v-if="item.reviewIssues?.length" class="review-issues" aria-label="本项核对原因"><li v-for="issue in item.reviewIssues" :key="issue">{{ admissionReviewIssueLabels[issue] }}</li></ul>
    <template v-for="warning in item.conflicts" :key="warning"><AdmissionErrorNotice v-if="warning.includes('No supported media found; nothing admitted')" :error="warning" /><p v-else class="warning">{{ warning==='target exists'?'目标路径已占用，不能覆盖；请核对现有目录，不要仅靠改名消除提示。':warning }}</p></template>
    <div v-if="item.structureWarnings?.length" class="warning"><strong>目录边界提示</strong><p v-for="warning in item.structureWarnings" :key="warning">{{ warning }}</p><small>先核对是否属于一套；若确认保留整组，可明确选择新独立作品。本页不自动拆合。</small></div>
    <section v-if="showStructureBreakdown&&item.structureSummary" class="structure-breakdown" :class="`layout-${item.structureSummary.layout}`" data-test="structure-breakdown" aria-label="目录结构分布">
      <div class="structure-header">
        <strong>目录结构：{{ admissionStructureLayoutLabels[item.structureSummary.layout] }}</strong>
        <small v-if="item.structureSummary.nestedArchiveCount>0" class="archive-badge">含 {{ item.structureSummary.nestedArchiveCount }} 个未解压压缩包</small>
      </div>
      <div class="structure-chips">
        <span class="structure-chip structure-root" data-test="structure-root-chip">根目录：{{ item.structureSummary.root.images }} 图 · {{ item.structureSummary.root.videos }} 视频<template v-if="item.structureSummary.root.adImages>0">（+{{ item.structureSummary.root.adImages }} 广告）</template><template v-if="item.structureSummary.root.archives>0"> · {{ item.structureSummary.root.archives }} 压缩包</template></span>
        <span v-for="branch in visibleBranches" :key="branch.name" class="structure-chip" :data-test="`structure-branch-${branch.name}`">📁 {{ branch.name }}：{{ branch.images }} 图 · {{ branch.videos }} 视频<template v-if="branch.adImages>0">（+{{ branch.adImages }} 广告）</template><template v-if="branch.archives>0"> · {{ branch.archives }} 压缩包</template><template v-if="branch.nestedSubdirs>0"> · 含 {{ branch.nestedSubdirs }} 子目录</template><small>{{ mediaSize(branch.bytes) }}</small><button v-if="branchSamplesFor(branch.name).length" type="button" class="branch-preview-btn" :data-test="`preview-branch-${branch.name}`" @click="toggleBranchPreview(branch.name)">{{ expandedBranches.has(branch.name) ? '收起' : '看图' }}</button></span>
      </div>
      <div v-if="expandedBranchPreviewList.length" class="branch-preview-strip" data-test="branch-preview-strip">
        <div v-for="entry in expandedBranchPreviewList" :key="entry.branch" class="sample-group">
          <strong>📁 {{ entry.branch }} 抽样</strong>
          <div class="sample-grid">
            <figure v-for="sample in entry.samples" :key="sample.relativePath" class="sample-tile" :data-branch-sample="sample.relativePath">
              <button class="preview-img-frame sample-img-frame" :class="{'is-loading':!loadedWaitingPaths.has(sample.relativePath)&&!failedWaitingPaths.has(sample.relativePath)}"
                type="button" aria-haspopup="dialog" :disabled="failedWaitingPaths.has(sample.relativePath)"
                @click="openSampleLightbox(sample.relativePath, sample.url)">
                <span v-if="!loadedWaitingPaths.has(sample.relativePath)&&!failedWaitingPaths.has(sample.relativePath)" class="preview-loading-hint" data-test="preview-loading-hint" aria-hidden="true">加载中…</span>
                <img
                  v-if="!failedWaitingPaths.has(sample.relativePath)"
                  :src="sample.url"
                  :alt="sample.relativePath"
                  loading="lazy"
                  decoding="async"
                  @load="loadedWaitingPaths.add(sample.relativePath)"
                  @error="failedWaitingPaths.add(sample.relativePath)"
                />
                <span v-else class="sample-fallback">无法预览</span>
              </button>
              <figcaption>{{ sample.relativePath }}</figcaption>
            </figure>
          </div>
        </div>
      </div>
      <details v-if="overflowBranches.length||item.structureSummary.branchesTruncated" class="structure-more" data-test="structure-more">
        <summary>展开其余 {{ overflowBranches.length }} 个子目录分支{{ item.structureSummary.branchesTruncated?`（共 ${item.structureSummary.totalBranches} 个分支，仅展示前 ${item.structureSummary.branches.length} 个）`:'' }}</summary>
        <ul class="structure-more-list"><li v-for="branch in overflowBranches" :key="branch.name">📁 {{ branch.name }}：{{ branch.images }} 图 · {{ branch.videos }} 视频<template v-if="branch.adImages>0">（+{{ branch.adImages }} 广告）</template><template v-if="branch.archives>0"> · {{ branch.archives }} 压缩包</template><template v-if="branch.nestedSubdirs>0"> · 含 {{ branch.nestedSubdirs }} 子目录</template> · {{ mediaSize(branch.bytes) }}</li></ul>
      </details>
    </section>
    <AdmissionCurrentDisposition :disposition="item.currentDisposition" :creator-id="creatorId" />
    <fieldset v-if="!isAdmissionCompletedLater(item)" :disabled="locked">
      <label>本次处理<select :value="model.action" @change="changeKind"><option value="defer">暂缓，保留等待区文件</option><option value="new">接纳为新独立作品</option><option value="existing">对应已有作品</option><option value="same-as">与本批另一目录同套</option><option value="skip">跳过本次导入，保留等待区文件</option></select></label>
      <button v-if="model.selectionOrigin==='scope-review'&&model.action==='defer'" type="button" data-test="scope-review-keep-deferred" @click="keepDeferred">本项保留暂缓</button>
      <section v-if="item.candidates.length||item.candidatesTruncated" class="candidate-review" aria-label="已有作品候选及依据">
        <strong>已有作品候选 · {{ item.candidates.length }} 项{{ item.candidatesTruncated?'（仅展示部分）':'' }}</strong>
        <div v-if="waitingCover&&showWaitingComparisonStrip" class="waiting-vs-candidate" data-test="waiting-vs-candidate-strip">
          <button class="preview-img-frame candidate-cover-frame" :class="{'is-loading':!loadedWaitingPaths.has(waitingCover.relativePath)&&!failedWaitingPaths.has(waitingCover.relativePath)}"
            type="button" aria-haspopup="dialog" :disabled="failedWaitingPaths.has(waitingCover.relativePath)"
            @click="openSampleLightbox(waitingCover.relativePath, waitingCover.url)">
            <span v-if="!loadedWaitingPaths.has(waitingCover.relativePath)&&!failedWaitingPaths.has(waitingCover.relativePath)" class="preview-loading-hint" aria-hidden="true">加载中</span>
            <img
              v-if="!failedWaitingPaths.has(waitingCover.relativePath)"
              class="candidate-cover"
              :src="waitingCover.url"
              :alt="`${item.displayTitle} 等待区对照图`"
              loading="lazy"
              decoding="async"
              @load="loadedWaitingPaths.add(waitingCover.relativePath)"
              @error="failedWaitingPaths.add(waitingCover.relativePath)"
            />
            <span v-else class="candidate-cover candidate-cover-fallback">无预览</span>
          </button>
          <div class="candidate-body waiting-vs-body">
            <strong>等待区待入库：{{ item.sourceRelativePath }}</strong>{{ ' ' }}<small>{{ net.netImages }} 正片图 · {{ net.videos }} 视频 · {{ previewSize(net) }}（与下方已有库内作品封面并排对照）</small>
          </div>
        </div>
        <p class="hint">候选显示预览时的副本登记数，与图库可见数量可能不同。登记容量可能含附件。未比较媒体内容，标题或数量相同也不能证明是同一套。请核对版本、副标题和内部编号，外站 NO 不作为作品身份。</p>
        <p v-if="item.candidatesTruncated" class="warning">候选超过展示上限，请使用“查找已有作品”缩小范围，不自动确认。</p>
        <ul class="candidate-list"><li v-for="candidate in item.candidates" :key="candidate.workId" :data-work-candidate="candidate.workId" class="candidate-row">
          <img v-if="candidate.thumbnailUrl&&!failedCovers.has(candidate.workId)" class="candidate-cover" :src="candidate.thumbnailUrl" :alt="`${candidate.title} 封面`" loading="lazy" decoding="async" @error="failedCovers.add(candidate.workId)" />
          <div v-else class="candidate-cover candidate-cover-fallback" aria-hidden="true">无封面</div>
          <div class="candidate-body">
            <div class="candidate-title-line">
              <strong>{{ candidate.catalogNo?`NO.${String(candidate.catalogNo).padStart(3,'0')} · `:'' }}{{ candidate.title }}</strong>
              <span class="match-label">{{ candidate.matchEvidence?admissionMatchLabels[candidate.matchEvidence.level]:'历史候选，依据需重新核对' }}</span>
              <span class="count-compare" :class="{exact:candidateComparison(candidate).exactMatch}" data-test="candidate-count-compare">{{ candidateComparison(candidate).label }}</span>
            </div>
            <p v-for="reason in candidate.matchEvidence?.reasons" :key="reason" class="hint">{{ reason }}</p>
            <p v-if="candidate.originalDirectories.length" class="path">原目录：{{ candidate.originalDirectories.join(' / ') }}</p>
            <div class="actions"><small>{{ candidate.images }} 图 · {{ candidate.videos }} 视频<template v-if="candidate.bytes"> · {{ mediaSize(candidate.bytes) }}</template></small><button type="button" @click="selectWork(candidate)">选择此已有作品</button></div>
          </div>
        </li></ul>
      </section>
      <section v-if="item.peerCandidates?.length||item.peerCandidatesTruncated" class="candidate-review peer-review" aria-label="本批相关目录及依据">
        <div class="peer-header">
          <strong>本批相关目录 · {{ item.peerCandidates?.length||0 }} 项{{ item.peerCandidatesTruncated?'（仅展示部分）':'' }}</strong>
          <button v-if="!locked&&actionablePeerCount>0" type="button" class="peer-keep-btn" data-test="keep-this-skip-peers" @click="emit('keep-skip-peers',item.key)">保留本项，跳过其余 {{ actionablePeerCount }} 个同组目录</button>
        </div>
        <p class="hint">仅核对本博主同一父目录下本次选中的图集，不代表内容相同；版本、合集和额外内容仍需人工判断。确认同套且希望保留两份时，先为其中一项选择新作品或已有作品，再将另一项设为“与本批另一目录同套”；不需再次收录可跳过，不能确定则暂缓。</p>
        <p v-if="item.peerCandidatesTruncated" class="warning">本批候选超过展示上限，请缩小导入范围后重新核对，不自动批准。</p>
        <ul class="candidate-list"><li v-for="peer in item.peerCandidates" :key="peer.sourceRelativePath" class="peer-row">
          <div class="peer-title-line">
            <strong class="path">{{ peer.sourceRelativePath }}</strong>
            <span v-if="peerEntryFor(peer.sourceRelativePath)" class="peer-status-badge" data-test="peer-live-status">{{ isAdmissionCompletedLater(peerEntryFor(peer.sourceRelativePath)!.item)?'后续已完成':admissionActionLabels[peerEntryFor(peer.sourceRelativePath)!.action.action] }}</span>
          </div>
          <p v-if="peerEntryFor(peer.sourceRelativePath)" class="hint peer-metrics" data-test="peer-metrics">{{ peerSummaryText(peerEntryFor(peer.sourceRelativePath)!.item) }} · {{ comparePeerCounts(item, peerEntryFor(peer.sourceRelativePath)!.item) }}</p>
          <p v-for="reason in peer.reasons" :key="reason" class="hint">{{ reason }}</p>
          <div v-if="peerEntryFor(peer.sourceRelativePath)" class="actions peer-actions">
            <button type="button" data-test="jump-peer" @click="emit('focus-peer',peerEntryFor(peer.sourceRelativePath)!.item.key)">查看对方</button>
            <button v-if="!locked&&!isAdmissionCompletedLater(peerEntryFor(peer.sourceRelativePath)!.item)&&['new','existing'].includes(peerEntryFor(peer.sourceRelativePath)!.action.action)" type="button" data-test="set-same-as-peer" @click="setSameAsPeer(peerEntryFor(peer.sourceRelativePath)!.item.key)">设为与此目录同套</button>
          </div>
        </li></ul>
      </section>
      <template v-if="model.action==='new'"><label>展示名称<input v-model="model.displayTitle" maxlength="500" @input="markManual" /></label><p class="hint">保留原目录名与内部结构；允许以后可靠来源关联，不自动建立来源对应。</p></template>
      <template v-if="model.action==='existing'">
        <div class="actions"><button type="button" @click="showPicker=!showPicker">{{ selectedWork?'改选已有作品':'查找已有作品' }}</button></div>
        <AdmissionWorkPicker v-if="showPicker" :creator-id="creatorId" @select="selectWork" @close="showPicker=false" />
        <div v-if="selectedWork" class="work-selection">
          <img v-if="selectedWork.thumbnailUrl&&!failedCovers.has(selectedWork.workId)" :src="selectedWork.thumbnailUrl" alt="所选作品封面" loading="lazy" decoding="async" @error="failedCovers.add(selectedWork.workId)" />
          <div v-else class="candidate-cover candidate-cover-fallback" aria-hidden="true">无封面</div>
          <div><strong>对应：{{ selectedWork.title }}</strong><p>副本记录 {{ selectedWork.images }} 图 · {{ selectedWork.videos }} 视频<template v-if="selectedWork.bytes"> · {{ mediaSize(selectedWork.bytes) }}</template> · {{ selectedWork.originalDirectories.join(' / ') }}</p></div>
        </div>
        <p v-else-if="model.workId" class="hint">对应作品 #{{ model.workId }}（展示资料未缓存；原选择不变）{{ admissionSourceSummary(model) }}</p>
        <label class="check"><input v-model="model.primary" type="checkbox" @change="markManual" />本目录作为主副本（不选则保留已有主副本）</label>
        <div v-if="acceptExistingVersion&&selectedWork?.sources.length"><p>本次明确以本地副本满足以下来源的获取需求（仅限勾选项，不证明内容完整或相同）：</p><label v-for="source in selectedWork.sources" :key="source.sourceWorkId" class="check"><input v-model="model.acceptSourceIds" type="checkbox" :value="source.sourceWorkId" @change="markManual" />{{ source.sourceOrder }} {{ source.title }} · {{ source.mediaSummary||'来源数量未声明' }}</label></div>
      </template>
      <template v-if="model.action==='same-as'"><label>同套的本博主目录<select v-model="model.sameAsKey" @change="markManual"><option :value="undefined">选择目录，不以同名自动确认</option><option v-for="peer in selectableSameAsPeers" :key="peer.item.key" :value="peer.item.key">{{ peerCandidatePaths.has(peer.item.sourceRelativePath)?'★ 候选 · ':'' }}{{ peer.item.sourceRelativePath }}</option></select></label><label class="check"><input v-model="model.primary" type="checkbox" @change="markManual" />使用本目录作为这一套的主副本，另一份保留</label></template>
      <details v-if="!['new','defer'].includes(model.action)"><summary>选择依据 / 备注</summary><label>备注<input v-model="model.reason" maxlength="2000" placeholder="记录本次依据，不默认声称逐字节相同" @input="markManual" /></label></details>
      <details class="item-ads" v-if="item.ads.length&&isAdmissionSelected(model)"><summary>附件候选 · {{ item.ads.length }} 项（已选 {{ model.approvedAds?.length||0 }} 项）</summary><p class="hint">首次选择接纳时默认勾选全部候选；需要保留的文件请取消，重新核对后仍保留取消选择。最终确认后，勾选的具体文件{{ recycleAds?'完成索引后送入Windows回收站':'按原确认方式移至可恢复附件区' }}，不永久删除，不打开链接。</p><div v-for="ad in item.ads" :key="ad.relativePath" class="item-ad-entry"><label class="check"><input v-model="model.approvedAds" type="checkbox" :value="ad.relativePath" @change="changeAds" /><span>{{ ad.relativePath }} · {{ mediaSize(ad.size) }}<small v-if="ad.automatic">全局已确认广告（可取消）</small></span></label><button v-if="batchId&&isImagePath(ad.relativePath)" type="button" class="ad-preview-btn" data-test="preview-ad-image" @click="toggleAdPreview(ad.relativePath)">{{ expandedAdPreviews.has(ad.relativePath) ? '收起图' : '看图' }}</button><div v-if="batchId&&expandedAdPreviews.has(ad.relativePath)" class="item-ad-preview-row">
        <button class="preview-img-frame ad-preview-frame" :class="{'is-loading':!loadedWaitingPaths.has(ad.relativePath)&&!failedWaitingPaths.has(ad.relativePath)}"
          type="button" aria-haspopup="dialog" :disabled="failedWaitingPaths.has(ad.relativePath)"
          @click="openSampleLightbox(ad.relativePath, adPreviewUrl(ad.relativePath))">
          <span v-if="!loadedWaitingPaths.has(ad.relativePath)&&!failedWaitingPaths.has(ad.relativePath)" class="preview-loading-hint" data-test="preview-loading-hint" aria-hidden="true">加载中…</span>
          <img v-if="!failedWaitingPaths.has(ad.relativePath)" class="ad-preview-thumb" :src="adPreviewUrl(ad.relativePath)" :alt="ad.relativePath" loading="lazy" decoding="async" @load="loadedWaitingPaths.add(ad.relativePath)" @error="failedWaitingPaths.add(ad.relativePath)" />
          <span v-else class="ad-preview-fallback">无法预览</span>
        </button>
        <small class="hint">点击图片放大查看，仅只读内存缩略图</small></div></div></details>
    </fieldset><p v-if="!isAdmissionCompletedLater(item)&&isAdmissionSelected(model)" class="path">实际目标：{{ item.targetPath }}</p>
    <div v-if="lightbox" class="preview-lightbox-overlay" data-test="item-preview-lightbox" @click.self="closeLightbox">
      <div class="preview-lightbox-card" role="dialog" aria-modal="true" :aria-label="`${lightbox.title} 放大预览`" v-admission-dialog="{ close: closeLightbox, locked: false }">
        <div class="preview-lightbox-head">
          <strong>{{ lightbox.title }}</strong>
          <button type="button" data-test="close-item-preview-lightbox" @click="closeLightbox">关闭</button>
        </div>
        <img :src="lightbox.url" :alt="lightbox.title" class="preview-lightbox-img" decoding="async" />
        <small>{{ item.sourceRelativePath }} / {{ lightbox.title }}</small>
      </div>
    </div>
  </article>
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref } from 'vue';
import AdmissionWorkPicker from './AdmissionWorkPicker.vue';
import AdmissionCurrentDisposition from './AdmissionCurrentDisposition.vue';
import AdmissionErrorNotice from './AdmissionErrorNotice.vue';
import { vAdmissionDialog } from '../utils/admission-dialog';
import { admissionAction,admissionActionLabels,admissionGroups,admissionMatchLabels,admissionReviewIssueLabels,admissionScopeReviewReason,admissionSourceSummary,isAdmissionCompletedLater,isAdmissionSelected,isPreviewableAdmissionImage,mediaSize,rememberAdmissionAdCancellations,type AdmissionEntry } from '../utils/admission-ui';
import { admissionStructureLayoutLabels,compareAdmissionCounts,comparePeerCounts,netAdmissionSummary,type AdmissionNetSummary } from '../utils/admission-triage';
import { waitingPreviewImageUrl } from '../api/local-admission';
import type { AdmissionAction,AdmissionActionKind,AdmissionItem,AdmissionPreviewSample,AdmissionWork } from '../types/local-admission';
const props=defineProps<{item:AdmissionItem;creatorId:number;batchId?:string;peers:AdmissionEntry[];locked:boolean;acceptExistingVersion:boolean;selectedWork?:AdmissionWork;recycleAds?:boolean}>();
const model=defineModel<AdmissionAction>({required:true}),emit=defineEmits<{'select-work':[work:AdmissionWork];change:[];'keep-skip-peers':[key:string];'focus-peer':[key:string]}>(),showPicker=ref(false);
const failedCovers=reactive(new Set<number>());
const failedWaitingPaths=reactive(new Set<string>());
const loadedWaitingPaths=reactive(new Set<string>());
const showWaitingSamples=ref(false);
const expandedBranches=reactive(new Set<string>());
const expandedAdPreviews=reactive(new Set<string>());
const lightbox=ref<{url:string;title:string}|null>(null);
const waitingCover=computed<AdmissionPreviewSample|null>(()=>props.item.previewSamples?.cover??null);
const hasWaitingSamples=computed(()=>Boolean(props.item.previewSamples&&props.item.previewSamples.totalSampled>0));
const waitingBranchSampleEntries=computed(()=>Object.entries(props.item.previewSamples?.branchSamples??{}).filter(([,list])=>list.length>0));
function branchSamplesFor(branchName:string):AdmissionPreviewSample[]{return props.item.previewSamples?.branchSamples?.[branchName]??[];}
function toggleBranchPreview(branchName:string){if(expandedBranches.has(branchName))expandedBranches.delete(branchName);else expandedBranches.add(branchName);}
const expandedBranchPreviewList=computed(()=>[...expandedBranches].map(branch=>({branch,samples:branchSamplesFor(branch)})).filter(entry=>entry.samples.length>0));
function isImagePath(relativePath:string):boolean{return isPreviewableAdmissionImage(relativePath);}
function toggleAdPreview(relativePath:string){if(expandedAdPreviews.has(relativePath))expandedAdPreviews.delete(relativePath);else expandedAdPreviews.add(relativePath);}
function adPreviewUrl(relativePath:string):string{return props.batchId?waitingPreviewImageUrl(props.batchId,props.item.key,relativePath,480):'';}
function openSampleLightbox(relativePath:string,fallbackUrl:string){const largeUrl=props.batchId?waitingPreviewImageUrl(props.batchId,props.item.key,relativePath,480):fallbackUrl;if(!largeUrl)return;lightbox.value={url:largeUrl,title:relativePath};}
function closeLightbox(){lightbox.value=null;}
onBeforeUnmount(()=>{closeLightbox();});
const net=computed(()=>netAdmissionSummary(props.item));
const showStructureBreakdown=computed(()=>{
  const summary=props.item.structureSummary;
  if(!summary)return false;
  return summary.branches.length>0||summary.nestedArchiveCount>0||summary.layout==='ads_only';
});
const hasTallStructureSection=computed(()=>showStructureBreakdown.value&&!['flat','root_images_single_video_dir'].includes(props.item.structureSummary?.layout??'flat'));
const showWaitingComparisonStrip=computed(()=>Boolean(waitingCover.value&&props.item.candidates.length)&&(props.item.candidates.length>=3||showWaitingSamples.value||expandedBranchPreviewList.value.length>0||hasTallStructureSection.value));
const visibleBranches=computed(()=>props.item.structureSummary?.branches.slice(0,4)??[]);
const overflowBranches=computed(()=>props.item.structureSummary?.branches.slice(4)??[]);
const peerByPath=computed(()=>new Map(props.peers.map(entry=>[entry.item.sourceRelativePath,entry])));
const peerCandidatePaths=computed(()=>new Set((props.item.peerCandidates??[]).map(peer=>peer.sourceRelativePath)));
const actionablePeerCount=computed(()=>{
  let count=0;
  for(const peer of props.item.peerCandidates??[]){
    const entry=peerByPath.value.get(peer.sourceRelativePath);
    if(entry&&entry.item.key!==props.item.key&&!isAdmissionCompletedLater(entry.item))count++;
  }
  return count;
});
const selectableSameAsPeers=computed(()=>{
  const candidates=props.peers.filter(peer=>!isAdmissionCompletedLater(peer.item)&&peer.item.key!==props.item.key&&['new','existing'].includes(peer.action.action));
  return [...candidates].sort((a,b)=>Number(peerCandidatePaths.value.has(b.item.sourceRelativePath))-Number(peerCandidatePaths.value.has(a.item.sourceRelativePath)));
});
function peerEntryFor(sourceRelativePath:string):AdmissionEntry|undefined{return peerByPath.value.get(sourceRelativePath);}
function previewSize({netBytes,bytes}:AdmissionNetSummary):string{
  const total = mediaSize(bytes);
  if (netBytes === bytes) return total;
  const preview = mediaSize(netBytes);
  return preview === total && bytes > netBytes
    ? `总 ${total} · 广告及附件候选 ${mediaSize(bytes - netBytes)}`
    : `扣除广告及附件候选后 ${preview}（总 ${total}）`;
}
function peerSummaryText(peerItem:AdmissionItem):string{const s=netAdmissionSummary(peerItem);return `${s.netImages} 图 · ${s.videos} 视频 · ${previewSize(s)}`;}
function candidateComparison(candidate:AdmissionWork){return compareAdmissionCounts(props.item,candidate);}
function setSameAsPeer(peerKey:string){if(props.locked)return;model.value={...admissionAction(props.item,'same-as',model.value),sameAsKey:peerKey,reason:'人工核对本批重复：设为与同组目录同套'};emit('change');}
function markManual(){if(props.locked)return;if(model.value.selectionOrigin==='scope-review'&&model.value.reason===admissionScopeReviewReason)delete model.value.reason;model.value.selectionOrigin='manual';emit('change');}
function changeAds(){if(props.locked)return;rememberAdmissionAdCancellations(props.item,model.value);emit('change');}
function keepDeferred(){if(props.locked)return;model.value={...admissionAction(props.item,'defer',model.value),reason:'用户明确保留本项暂缓，不随范围确认预选'};emit('change');}
function changeKind(event:Event){if(props.locked)return;const value=(event.target as HTMLSelectElement).value;if(!['new','existing','same-as','skip','defer'].includes(value))return;model.value=admissionAction(props.item,value as AdmissionActionKind,model.value);emit('change');}
function selectWork(work:AdmissionWork){if(props.locked)return;model.value={...admissionAction(props.item,'existing',model.value),workId:work.workId,reason:'用户在确认页选择对应已有作品'};showPicker.value=false;emit('select-work',work);emit('change');}
</script>
<style scoped>
button.preview-img-frame{padding:0;cursor:zoom-in}
button.preview-img-frame:focus-visible{outline:2px solid var(--accent,currentColor);outline-offset:2px}
button.preview-img-frame:disabled{cursor:default;opacity:1}
.review-issues{display:flex;flex-wrap:wrap;gap:.4rem;list-style:none;padding:0}.review-issues li,.match-label,.count-compare,.peer-status-badge,.archive-badge,.upstream-origin-badge{font-size:.76rem;border:1px solid #aa773344;padding:.18rem .45rem;border-radius:.3rem;display:inline-block}
.upstream-origin-badge{margin:.2rem 0;border-color:#2c8a4b55;background:#2c8a4b14;color:#216b3a;font-weight:600}
.count-compare{border-color:#5b7fb844;background:#5b7fb810}.count-compare.exact{border-color:#2c8a4b55;background:#2c8a4b14;color:#216b3a}.peer-status-badge{border-color:#7764b044;background:#7764b012}.archive-badge{border-color:#bb443355;background:#bb443314;color:#992e22}
.structure-breakdown{margin:.65rem 0;padding:.7rem .8rem;border:1px solid #8883;border-radius:.55rem;background:rgba(136,136,136,.06)}.structure-breakdown.layout-root_images_single_video_dir{border-color:#2c8a4b44;background:#2c8a4b0a}.structure-header{display:flex;align-items:center;justify-content:space-between;gap:.5rem;flex-wrap:wrap;font-size:.82rem}.structure-chips{display:flex;flex-wrap:wrap;gap:.45rem;margin-top:.5rem}.structure-chip{font-size:.78rem;padding:.25rem .55rem;border:1px solid #8883;border-radius:.4rem;background:var(--bg,#fafafa)}.structure-chip small{display:inline;margin-left:.35rem;opacity:.7}.structure-more{margin:.45rem 0 0;font-size:.8rem}.structure-more-list{list-style:none;padding:.35rem 0 0;margin:0;display:grid;gap:.25rem}
.item-metrics{text-align:right;font-size:.85rem}.ad-count-note{color:#996211;opacity:.92}.ad-readonly-note{margin:.35rem 0}
.candidate-review{margin:.7rem 0;padding:.8rem;background:#8881;border-radius:.5rem}.candidate-list{list-style:none;margin:.6rem 0 0;padding:0;max-height:26rem;overflow:auto}.candidate-list li{padding:.7rem 0;border-top:1px solid #8883;overflow-wrap:anywhere}.candidate-list p{margin:.35rem 0}
.candidate-row{display:flex;gap:.8rem;align-items:flex-start}.candidate-cover{width:3.5rem;flex:none;aspect-ratio:2/3;object-fit:cover;border-radius:.35rem}.candidate-cover-fallback{display:grid;place-items:center;font-size:.7rem;opacity:.65;border:1px dashed #8885;background:#8881;text-align:center}.candidate-body{flex:1;min-width:0}.candidate-title-line,.peer-title-line,.peer-header{display:flex;align-items:center;flex-wrap:wrap;gap:.45rem}.peer-header{justify-content:space-between}.peer-keep-btn,.peer-actions button{font-size:.8rem;padding:.35rem .6rem}.peer-metrics{font-size:.8rem;opacity:.88}
.item-card{padding:1rem;border:1px solid #8883;border-radius:.85rem;margin:1rem 0;min-width:0}.item-heading{display:flex;justify-content:space-between;gap:1rem;flex-wrap:wrap}.item-title-block{display:flex;gap:.75rem;align-items:flex-start;min-width:0;flex:1 1 17rem}.item-title-meta{min-width:0;flex:1}.preview-img-frame{position:relative;display:grid;place-items:center;overflow:hidden;border-radius:.35rem;border:1px solid #8883;background:rgba(136,136,136,.08)}.preview-img-frame.is-loading{background:linear-gradient(90deg,rgba(136,136,136,.08) 25%,rgba(136,136,136,.18) 50%,rgba(136,136,136,.08) 75%);background-size:200% 100%;animation:item-preview-shimmer 1.25s ease-in-out infinite}@keyframes item-preview-shimmer{0%{background-position:200% 0}100%{background-position:-200% 0}}.preview-loading-hint{position:absolute;font-size:.66rem;opacity:.68;pointer-events:none}.waiting-cover-frame{width:3.5rem;flex:none;aspect-ratio:2/3}.candidate-cover-frame{width:3.5rem;flex:none;aspect-ratio:2/3}.waiting-cover{position:relative;z-index:1;width:100%;height:100%;object-fit:cover;cursor:zoom-in;display:block}.waiting-cover-fallback{display:grid;place-items:center;font-size:.68rem;opacity:.65;text-align:center;cursor:default}.waiting-samples-bar{display:flex;align-items:center;gap:.6rem;flex-wrap:wrap;margin:.45rem 0}.samples-toggle-btn,.branch-preview-btn,.ad-preview-btn{font-size:.76rem;padding:.25rem .55rem}.branch-preview-btn{margin-left:.4rem}.waiting-samples-drawer,.branch-preview-strip{margin:.5rem 0;padding:.65rem .75rem;border:1px solid #8883;border-radius:.55rem;background:rgba(136,136,136,.04);display:grid;gap:.65rem}.sample-group strong{display:block;font-size:.78rem;margin-bottom:.35rem}.sample-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(6.5rem,1fr));gap:.5rem}.sample-tile{margin:0;display:grid;gap:.25rem}.sample-img-frame{width:100%;aspect-ratio:3/4}.sample-tile img{position:relative;z-index:1;width:100%;height:100%;object-fit:cover;cursor:zoom-in;display:block}.sample-fallback{width:100%;height:100%;display:grid;place-items:center;font-size:.7rem;opacity:.65}.sample-tile figcaption{font-size:.7rem;opacity:.76;overflow-wrap:anywhere}.waiting-vs-candidate{position:sticky;top:0;z-index:2;display:flex;gap:.75rem;align-items:center;padding:.55rem .65rem;margin:.5rem 0;border:1px dashed #8884;border-radius:.45rem;background:var(--bg,#fafafa)}.waiting-vs-body{display:grid;gap:.2rem}.waiting-vs-candidate .candidate-cover{position:relative;z-index:1;width:100%;height:100%;cursor:zoom-in;display:block}.item-ad-entry{display:flex;align-items:center;gap:.6rem;flex-wrap:wrap;margin:.45rem 0}.item-ad-entry .check{margin:0;flex:1}.item-ad-preview-row{flex-basis:100%;display:grid;gap:.3rem;padding:.45rem 0 .2rem 1.6rem}.ad-preview-frame{min-width:8rem;min-height:5.5rem;max-width:min(100%,22rem);justify-self:start}.ad-preview-thumb{position:relative;z-index:1;display:block;max-width:min(100%,22rem);max-height:14rem;width:auto;height:auto;object-fit:contain;cursor:zoom-in}.ad-preview-fallback{padding:1rem;font-size:.74rem;opacity:.68}.preview-lightbox-overlay{position:fixed;inset:0;z-index:150;background:rgba(15,23,42,.82);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:1.2rem}.preview-lightbox-card{background:var(--surface,#fff);color:var(--text,inherit);border:1px solid var(--border,#8884);border-radius:.9rem;padding:1rem;max-width:min(94vw,36rem);max-height:90vh;overflow:auto;display:grid;gap:.65rem;box-shadow:0 24px 64px rgba(0,0,0,.4)}.preview-lightbox-head{display:flex;align-items:center;justify-content:space-between;gap:.75rem}.preview-lightbox-img{display:block;max-width:100%;max-height:72vh;width:auto;height:auto;margin:0 auto;object-fit:contain;border-radius:.4rem;border:1px solid #8883;background:rgba(136,136,136,.06)}h3{font-size:1rem;margin:.4rem 0}small,.hint{font-size:.78rem;line-height:1.6;opacity:.76}span small{display:block}.path{font-size:.82rem;overflow-wrap:anywhere;opacity:.8}.warning{color:#996211;background:#eeaa1110;padding:.65rem;border-radius:.5rem}.actions{display:flex;gap:.6rem;flex-wrap:wrap;align-items:center}label{display:grid;gap:.4rem;margin:.7rem 0}.check{display:flex;gap:.6rem;align-items:flex-start}fieldset{border:0;padding:0;min-width:0}button,input,select{font:inherit;border:1px solid #8884;border-radius:.5rem;padding:.55rem .75rem;background:var(--bg,#fafafa);color:inherit;max-width:100%}button{cursor:pointer}button:disabled{opacity:.4}summary{cursor:pointer}details{margin:.7rem 0}.work-selection{display:flex;gap:.8rem;margin:.8rem 0;align-items:flex-start}.work-selection div{min-width:0;overflow-wrap:anywhere}.work-selection img{width:3.5rem;aspect-ratio:2/3;object-fit:cover;border-radius:.3rem}
@media(max-width:600px){.item-metrics{text-align:left}.candidate-cover,.candidate-cover-frame{width:3rem}}
</style>
