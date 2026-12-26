<template>
  <section class="admission-page">
    <div class="creator-context"><strong>{{ creatorName || '本地目录' }} · 本地导入</strong><RouterLink :to="{name:'local-admission-workspace'}">返回多博主选择</RouterLink></div>
    <ol class="steps" aria-label="入库步骤"><li :class="{current:!batch}" :aria-current="!batch ? 'step' : undefined">1 选择图集</li><li :class="{current:batch?.state==='draft'}" :aria-current="batch?.state==='draft' ? 'step' : undefined">2 检查并确认</li><li :class="{current:batch&&batch.state!=='draft'}" :aria-current="batch&&batch.state!=='draft' ? 'step' : undefined">3 入库结果</li></ol>
    <AdmissionErrorNotice :error="error" /><p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="pending" class="warning" role="status">执行回执尚未确认。原范围与选择已冻结，请查看并重试原提交，不要另建任务替代。</p>
    <div v-if="!batch&&attentionBatches.length" class="status-strip"><strong>已有批次需要查看</strong><button v-for="entry in attentionBatches" :key="entry.id" :disabled="busy" @click="openBatch(entry.id)">{{ time(entry.createdAt) }} · {{ stateLabel(entry) }}</button></div>
    <details class="recent task-tools"><summary>入库记录</summary><div class="section-heading"><h2>当前 / 最近导入批次</h2><button :disabled="busy||recentLoading" @click="loadRecent">刷新批次</button><button :disabled="busy || active" @click="startNew">选择新一批目录</button></div><p v-if="recentLoading">正在读取入库记录…</p><AdmissionErrorNotice v-else-if="recentError" :error="recentError" /><p v-else-if="recentRead&&!recent.length">还没有导入批次。</p><p v-else-if="!recentRead">入库记录尚未读取。</p><ul><li v-for="record in recent" :key="record.id"><button @click="openBatch(record.id)" :disabled="busy" :aria-pressed="batch?.id === record.id">{{ time(record.createdAt) }} · {{ record.totals.total }} 目录 · {{ stateLabel(record) }}</button></li></ul></details>
    <section v-if="!batch" class="panel" aria-label="选择本地目录">
      <h2>选择这次要入库的图集</h2>
      <div v-if="availableVolumes.length" class="actions" data-test="admission-volume-selector">
        <p v-if="creatorOwningVolumeId != null" class="hint" data-test="admission-locked-volume">
          归属存储卷：<strong>{{ creatorOwnership?.owningVolumeName || effectiveVolume?.displayName || `#${creatorOwningVolumeId}` }}</strong>（已有博主固定入库至原卷）
        </p>
        <label v-else>目标存储卷
          <select v-model.number="selectedVolumeId" :disabled="busy" data-test="admission-target-volume-select" @change="onTargetVolumeChange">
            <option v-for="vol in availableVolumes" :key="vol.id" :value="vol.id">
              {{ vol.displayName }}{{ !vol.online ? ' · 离线' : !(vol.localAdmissionReady ?? vol.canDirectWebIngest) ? ' · 仅扫描/浏览' : vol.isDefaultIngestTarget ? ' · 默认入库卷' : '' }}
            </option>
          </select>
        </label>
      </div>
      <p v-if="volumeDirectIngestDisabledReason" class="warning" role="status" data-test="admission-volume-disabled-hint">{{ volumeDirectIngestDisabledReason }}</p>
      <p class="waiting-location" data-test="admission-waiting-location">等待区：{{ displayedWaitingRoot }} <span v-if="directoryLoading"> · 正在读取…</span><span v-else-if="directoryError"> · 读取失败，保留上次资料</span><span v-else-if="directories"> · 已读取 {{ directories.items.length }} 个目录</span></p>
      <details :open="waitingRootDetailsOpen"><summary>等待区设置与目录规则</summary><p v-if="settings && (!effectiveVolume || effectiveVolume.isPrimary)" class="hint">正式图库：{{ settings.galleryRoot }}</p><form @submit.prevent="saveRoot"><label>已解压等待区根目录<input v-model="waitingRoot" :disabled="busy || !!waitingRootSaveDisabledReason" required placeholder="本机服务允许的等待区" data-test="admission-waiting-root-input" /></label><button :disabled="busy || !!waitingRootSaveDisabledReason" data-test="admission-save-waiting-root">保存等待区</button></form><p v-if="waitingRootSaveDisabledReason" class="warning" role="status" data-test="admission-waiting-save-disabled">{{ waitingRootSaveDisabledReason }}</p><p class="hint">这里只配置等待区，不开放任意磁盘浏览。源与正式图库必须支持既有同卷移动。</p></details>
      <div class="actions"><button v-if="parent" :disabled="busy||directoryLoading" @click="browse()">返回等待区</button><strong>{{ parent || '选择本批博主文件夹' }}</strong><button :disabled="busy||directoryLoading" @click="browse(parent || undefined)">刷新当前目录</button></div>
      <div v-if="directoryLoading" class="loading-banner" role="status" data-test="single-dirs-loading"><span class="spinner" aria-hidden="true" /><span>正在列出当前层级…（校验目录并比对图库状态）</span></div>
      <template v-if="!directoryLoading&&directories&&!parent"><div class="directory-list"><button v-for="dir in directories.items" :key="dir.name" :disabled="busy || !dir.selectable" @click="browse(dir.name)"><strong>{{ dir.name }}</strong><small>{{ dir.matchesSelectedCreator ? '名称 / 已登记别名匹配当前博主' : dir.matchedCreatorIds.length ? '匹配其他规范身份，请核对；不会新建博主' : '名称未自动对应；将以本页规范博主预览' }}</small><small v-if="dir.reason">{{ dir.reason }}</small></button></div></template>
      <template v-else-if="!directoryLoading&&directories&&directories.items.length">
        <div v-if="directories.galleryCounts" class="folder-gallery-summary" data-test="single-gallery-counts">
          <span>共 {{ directories.galleryCounts.total }} 个目录</span>
          <span class="pill-new" :class="{empty:directories.galleryCounts.newCount===0}">未见 {{ directories.galleryCounts.newCount }}</span>
          <span v-if="directories.galleryCounts.inGalleryCount>0" class="pill-existing">图库已有 {{ directories.galleryCounts.inGalleryCount }}</span>
          <span v-if="directories.galleryCounts.titleExactCount>0" class="pill-title">标题精确命中 {{ directories.galleryCounts.titleExactCount }}</span>
          <span v-if="directories.galleryCounts.titleSimilarCount>0" class="pill-similar">标题相近 {{ directories.galleryCounts.titleSimilarCount }}</span>
        </div>
        <div v-if="isSingleAllInGallery&&selectedNames.length===0" class="all-in-gallery-notice" role="status" data-test="single-all-in-gallery-notice">
          <span>可选的 {{ singleSelectableCount }} 个目录均已在正式图库存在同名目录，默认跳过。</span>
          <button type="button" data-test="single-force-select-all" :disabled="busy" @click="selectAll">全选全部强制检查 ({{ singleSelectableCount }})</button>
        </div>
        <div class="actions">
          <button v-if="dirRange.hidden && dirRange.selectable.length>1" data-test="single-select-visible" :disabled="busy" @click="selectVisible">加选可见 {{ dirRange.selectable.length }} 个</button>
          <button v-if="singleSelectableCount && !(isSingleAllInGallery && !selectedNames.length)" data-test="single-select-all" :disabled="busy" @click="selectAll">{{ dirRange.hidden ? `全选 ${singleSelectableCount} 个（含隐藏 ${dirRange.hidden} 个）` : '全选当前可接纳目录' }}</button>
          <button v-if="hasSingleInGallery && nonGalleryAdmissionDirSelection(directories.items).length>1" type="button" data-test="single-select-not-in-gallery" :disabled="busy" @click="selectNotInGallery">仅选未见和标题候选</button>
          <button v-if="hasSingleGalleryMatches" type="button" data-test="single-select-strict-new" title="保留未见与标题相近目录供下一步人工比对" :disabled="busy" @click="selectStrictNew">跳过图库已有与精确命中</button>
          <button v-if="selectedNames.length" :disabled="busy" @click="selectedNames = []">取消选择</button>
          <span>已选 {{ selectedNames.length }} / {{ directories.items.length }} 个目录</span>
          <span v-if="dirRange.hiddenSelected" class="hint">含隐藏已选 {{ dirRange.hiddenSelected }} 个</span>
        </div>
        <p v-if="countSingleDirStatus('title_match')" class="hint">默认仅勾选未见目录。标题命中或相近的目录请核对后手动勾选。</p>
        <div v-if="hasSingleGalleryStatus||directories.items.length>8" class="actions dir-filter-bar">
          <div v-if="hasSingleGalleryStatus" class="dir-status-pills" role="group" aria-label="按图库状态筛选作品目录">
            <button v-if="hasSingleInGallery" type="button" data-test="single-dir-filter-attention" :aria-pressed="dirStatusFilter==='attention'" @click="dirStatusFilter='attention'">待关注 ({{ countSingleDirStatus('attention') }})</button>
            <button type="button" data-test="single-dir-filter-all" :aria-pressed="dirStatusFilter==='all'" @click="dirStatusFilter='all'">全部 ({{ directories.items.length }})</button>
            <button v-if="countSingleDirStatus('new')" type="button" data-test="single-dir-filter-new" :aria-pressed="dirStatusFilter==='new'" @click="dirStatusFilter='new'">未见 ({{ countSingleDirStatus('new') }})</button>
            <button v-if="countSingleDirStatus('title_match') && (!hasSingleInGallery || countSingleDirStatus('new'))" type="button" data-test="single-dir-filter-title_match" :aria-pressed="dirStatusFilter==='title_match'" @click="dirStatusFilter='title_match'">标题命中/相近 ({{ countSingleDirStatus('title_match') }})</button>
            <button v-if="hasSingleInGallery" type="button" data-test="single-dir-filter-in_gallery_disk" :aria-pressed="dirStatusFilter==='in_gallery_disk'" @click="dirStatusFilter='in_gallery_disk'">图库已有 ({{ countSingleDirStatus('in_gallery_disk') }})</button>
          </div>
          <input v-model="dirSearch" type="search" class="dir-search" aria-label="筛选作品目录" placeholder="筛选目录名" />
        </div>
        <div class="directory-list subdir-list" data-test="single-directory-list">
          <label v-for="dir in dirRange.visible" :key="dir.name" class="directory-row" :class="{'dir-item-in-gallery':dir.galleryStatus==='in_gallery_disk'}"><input v-model="selectedNames" type="checkbox" :value="dir.name" :disabled="busy || (!dir.selectable && !selectedNames.includes(dir.name))" /><span>{{ dir.name }}<span v-if="dir.galleryStatus" class="dir-status" :class="`dir-status-${dir.galleryStatus}`" :data-test="`dir-status-${dir.galleryStatus}`" :title="dir.galleryHint">{{ admissionDirectoryStatusLabels[dir.galleryStatus] }}</span><small v-if="dir.reason">{{ dir.reason }}</small></span></label>
          <p v-if="!dirRange.visible.length" class="dir-empty-filter">当前筛选下没有目录。<button type="button" class="link-btn" @click="dirStatusFilter='all';dirSearch=''">查看全部 {{ directories.items.length }} 个目录</button></p>
        </div>
      </template>
      <AdmissionErrorNotice v-if="directoryError" :error="directoryError" message="目录读取失败，当前未能确认目录范围，请重新读取。" /><p v-else-if="!directoryLoading&&directories&&!directories.items.length" class="empty-state">当前层级没有目录。请先在已配置等待区准备已解压的博主与作品目录，再刷新当前目录；只读取这一层，不递归扫描旧图库。</p>
      <details><summary>补充来源（可选）<span v-if="sourceEvidenceId"> · 已带入来源资料</span></summary><label>本批来源资料（可选）<select v-model="sourceEvidenceId" :disabled="busy"><option :value="null">无来源资料，本地先接纳</option><option v-for="source in sources" :key="source.id" :value="source.id">{{ source.pageTitle || source.platform }} · {{ time(source.observedAt) }}</option></select></label><div v-if="sourceHasMore" class="actions"><button :disabled="busy" @click="loadSources(sourcePage + 1)">更多本博主资料</button></div><p class="hint">批次来源只说明文件出处，不代表精确作品对应或下载需求已满足。</p></details>
      <p class="hint">复制 / 解压完成后再检查。下一步盘点所选文件并保存预览草稿，最终确认前不执行入库。</p>
      <div v-if="!directoryLoading && directories?.items.length && (parent || volumeDirectIngestDisabledReason)" class="stage-actions" :class="{'is-modal-open':anyModalOpen}"><div><span>将检查 {{ selectedNames.length }} 个目录</span><p v-if="previewing" class="hint stage-status-loading" role="status" data-test="single-previewing-hint"><span class="spinner" aria-hidden="true" />正在盘点所选图集并生成预览草稿（不执行入库）…</p><p v-if="previewBlockReason" id="single-preview-reason" class="action-reason">{{ previewBlockReason }}</p></div><button class="primary" data-test="admission-preview" aria-describedby="single-preview-reason" :disabled="!!previewBlockReason" @click="preview"><span v-if="previewing" class="spinner spinner-on-primary" aria-hidden="true" />{{ busy ? '正在检查所选图集…' : '下一步：检查所选图集' }}</button></div>
    </section>
    <template v-if="batch">
      <section class="panel" aria-label="批次状态"><div class="section-heading"><h2>{{ stateLabel(batch) }}</h2><button :disabled="busy||refreshing||itemsLoading" @click="refreshBatch()">读取最新状态</button></div><p v-if="batch.state!=='draft'" data-test="admission-execution-totals">{{ admissionExecutionSummary(batch.totals, items) }}</p><p v-else>{{ batch.totals.selected }} 确认接纳 · {{ batch.totals.skipped }} 跳过 · {{ batch.totals.deferred }} 暂缓</p><AdmissionCurrentTotals :totals="batch.currentTotals" /><p v-if="batch.finalizing" role="status" data-test="batch-finalizing">图集已入库，正在核对原包与空目录的处理结果。</p><p v-else-if="active" role="status">服务端正在执行。关闭页面不会取消；稍后通过“最近导入批次”继续查看。{{ pollFailures ? '暂时无法刷新，可手动读取最新状态。' : '' }}</p><p v-if="queueNotice" role="status" data-test="admission-queue-notice">{{ queueNotice }}</p><AdmissionErrorNotice :error="batch.error" :message="batch.errorMessage"><AdmissionBlockingBatchLink :batch="batch" /></AdmissionErrorNotice><details><summary>技术详情</summary><dl><dt>批次</dt><dd>{{ batch.id }}</dd><dt>原计划</dt><dd>{{ batch.planId || '尚未确认' }}</dd><dt>更新时间</dt><dd>{{ batch.updatedAt }}</dd><dt>输入根目录</dt><dd>{{ batch.inputRoot }}</dd></dl></details></section>
      <div v-if="detailsError||progressError" class="status-strip" role="alert" data-test="batch-sync-error">
        <span>{{ detailsError||progressError }}{{ pollFailures>=3?'自动更新已暂停。':active||detailsError?'稍后自动重试。':'' }}</span>
        <button type="button" :disabled="busy||itemsLoading||refreshing" @click="refreshBatch()">重新读取进度</button>
      </div>
      <p v-if="!active&&batch.parentCleanup" :class="batch.parentCleanup.status==='failed'?'error':'hint'" data-test="batch-parent-cleanup">{{ batch.parentCleanup.message }}</p>
      <section v-if="batch.state === 'draft'" ref="peerScope" class="panel" aria-label="预览与确认">
        <h2>先处理需要判断的图集，再查看入库确认</h2><p class="selection-summary">{{ selectedCount }} 个选择入库 · {{ deferredCount }} 个本次暂缓 · {{ skippedCount }} 个本次跳过</p><details class="hint"><summary>如何核对作品边界和对应关系</summary><p>候选不是已批准关系。单博主旧入口默认暂缓，可集中选择未发现候选的作品。复杂目录只按选中目录作为一套，不自动拆合；已有人工选择不会被自动更改。</p></details>
        <p v-if="items.some(item => item.suggestedAction)" class="hint">已保留未变化项目的上次选择，仍需本次确认。发生变化或无法复用的项目暂缓，不会自动执行。</p>
        <div class="actions"><button :disabled="draftLocked || !undecidedSafeItems.length" @click="confirmNewGroup">选择未发现候选的作品</button><span v-if="undecidedSafeItems.length" class="hint" data-test="single-new-scope">本批 {{ undecidedSafeItems.length }} 项，含筛选外 {{ hiddenSafeCount }} 项</span><label>分组<select v-model="group"><option value="all">全部目录</option><option v-for="(label, key) in groups" :key="key" :value="key">{{ key }} · {{ label }}</option></select></label><label>核对原因<select v-model="issueFilter" data-test="single-issue-filter"><option v-for="(label, key) in admissionReviewIssueFilterLabels" :key="key" :value="key">{{ label }}</option></select></label><label>排序<select v-model="sortMode" data-test="single-sort-mode"><option v-for="(label, key) in admissionReviewSortLabels" :key="key" :value="key">{{ label }}</option></select></label></div>
        <div v-if="!draftLocked&&showBatchTriageBar" class="batch-triage-bar" data-test="single-batch-triage-bar" aria-label="人工批量草稿处置">
          <div class="actions">
            <button v-if="skipConflictCount>0" type="button" data-test="single-batch-skip-conflicts" @click="runBatchSkipConflicts">跳过目标路径冲突 ({{ skipConflictCount }})</button>
            <button v-if="skipExactCount>0" type="button" data-test="single-batch-skip-exact" @click="runBatchSkipExact">跳过精确命中候选 ({{ skipExactCount }})</button>
            <button v-if="resolveDuplicateClusterCount>0" type="button" data-test="single-batch-resolve-duplicates" @click="openBatchResolveDuplicatesConfirm">同清单重复保留首项 ({{ resolveDuplicateClusterCount }} 组)</button>
            <button v-if="acceptCleanStructureCount>0" type="button" data-test="single-batch-accept-structure" @click="runBatchAcceptStructure">整套接纳纯结构提示 ({{ acceptCleanStructureCount }})</button>
            <button v-if="undoStack.length>0" type="button" class="undo-btn" data-test="single-undo-batch-op" @click="undoLastBatchOp">撤销：{{ undoStack[undoStack.length-1]?.label }}</button>
          </div>
          <small class="hint">跨页处理本批符合项。共 {{ items.length }} 个目录，含筛选外 {{ items.length-filteredItems.length }} 个。仅更新草稿，可撤销，不删除文件或自动合并作品。</small>
        </div>
        <AdmissionAdsPicker :entries="entries" :locked="draftLocked" :recycle-ads="recycleAds" :batch-id="batch.state==='draft'?batch.id:undefined" @change="changeBatchAds" @rules-changed="handleAdRulesChanged" />
        <p v-if="itemsLoading">正在读取预览摘要…</p>
        <details v-for="item in visibleItems" :key="item.key" class="review-row" :class="{'focused-peer':focusedItemKey===item.key}" :open="needsAttention(item)||focusedItemKey===item.key"><summary><strong>{{ item.sourceRelativePath }}</strong><span>{{ groups[item.group] }} · {{ actionLabels[actionFor(item).action] }}</span></summary><AdmissionItemEditor v-model="actions[item.key]" :item="item" :creator-id="creatorId" :batch-id="batch.id" :peers="entries" :locked="draftLocked" :accept-existing-version="acceptExistingVersion" :recycle-ads="recycleAds" :selected-work="admissionWorkTarget(item,actionFor(item),selectedWorks[item.key])?.work" @select-work="selectedWorks[item.key]=$event" @change="changeReviewItem(item)" @keep-skip-peers="handleKeepSkipPeers(item)" @focus-peer="handleFocusPeer($event)" /></details>
        <div class="actions"><button :disabled="page <= 1" @click="page--">上一页目录</button><span>共 {{ filteredItems.length }} 目录 · 第 {{ page }} / {{ Math.max(1, Math.ceil(filteredItems.length / pageSize)) }} 页</span><button :disabled="page * pageSize >= filteredItems.length" @click="page++">下一页目录</button></div>
        <AdmissionAcquisitionPolicy :retry="!!pending" />

        <div class="stage-actions" :class="{'is-modal-open':anyModalOpen}"><div><span>{{ selectedCount }} 接纳 · {{ skippedCount }} 跳过 · {{ deferredCount }} 暂缓</span><p v-if="confirmationBlockReason" class="action-reason">{{ confirmationBlockReason }}</p></div><button class="primary" :disabled="busy || itemsLoading || !items.length || hasLaterCompletion" @click="showConfirmation = true">{{ pending ? '查看并重试原提交' : '查看入库确认' }}</button></div>
      </section>
      <section v-else-if="!detailsError" class="panel" aria-label="执行结果"><div class="section-heading"><h2>{{ active ? '正在处理本批图集' : '本批入库结果' }}</h2><RouterLink v-if="batch.totals.completed" class="primary gallery-link" :to="{name:'canonical-creator',params:{creatorId}}">查看本博主图库</RouterLink></div><button v-if="items.some(item=>['completed','skipped','skip'].includes(item.state))" @click="showCompletedResults=!showCompletedResults">{{ showCompletedResults ? '收起已完成项目' : '查看已完成与跳过项目' }}</button><p class="hint">优先显示待处理与当前去向；完成项目可按需展开，无需再次核对。</p><table v-if="resultItems.length"><thead><tr><th>目录</th><th>实际阶段</th><th>结果 / 后续</th></tr></thead><tbody><tr v-for="item in resultItems" :key="item.key"><td><label v-if="isUnstarted(item)" class="check"><input v-model="repreviewKeys" type="checkbox" :value="item.key" />{{ item.sourceRelativePath }}</label><span v-else>{{ item.sourceRelativePath }}</span></td><td>{{ isAdmissionCompletedLater(item)?'原状态：':'' }}{{ admissionItemPhase(item) }}</td><td><AdmissionCurrentDisposition :disposition="item.currentDisposition" :creator-id="creatorId" /><AdmissionErrorNotice :error="item.lastError" :message="item.errorMessage" :issue="item.executionIssue" /><RouterLink v-if="!isAdmissionCompletedLater(item)&&!active&&!itemsLoading && batch.planId && item.nextAction==='review_files'" :to="{name:'local-review',query:{kind:'admission',planId:batch.planId,itemKey:item.key,creatorId}}">核对文件处置</RouterLink><p v-if="!isAdmissionCompletedLater(item)&&!active&&item.nextActionReason" class="hint">{{ item.nextActionReason }}</p><RouterLink v-if="!isAdmissionCompletedLater(item)&&item.postId" :to="{name:'canonical-work-gallery',params:{creatorId,postId:item.postId}}">查看已入库图集</RouterLink><span v-if="!isAdmissionCompletedLater(item)&&['skipped','deferred','skip','defer'].includes(item.state)">等待区文件保留</span></td></tr></tbody></table><div class="actions"><button v-if="!hasLaterCompletion&&['interrupted','failed','needs_review'].includes(batch.state)" :disabled="busy||itemsLoading||refreshing" class="primary" @click="showResume = true">核对后重试原计划</button><button v-if="!active" :disabled="busy || itemsLoading || refreshing || !repreviewKeys.length" @click="repreview">对选中的 {{ repreviewKeys.length }} 个未开始目录重新预览</button></div><p class="hint">可勾选未开始的具体目录单独重新预览，其他项保留。已有移动 / 索引检查点的目录只能继续原计划；不能忽略文件差异。仅当当前阶段允许时显示“核对文件处置”入口。</p></section>
    </template>
    <div v-if="duplicateBatchConfirmVisible" class="overlay"><section class="confirmation" role="dialog" v-admission-dialog="{ close: () => showDuplicateBatchConfirm = false, locked: false }" aria-modal="true" aria-label="确认批量处理同清单重复组" data-test="duplicate-batch-confirm-dialog"><h2>确认批量处理同清单重复组</h2><p>以下 {{ duplicateBatchPlans.length }} 组均满足<strong>净图/视频数、净体积与非广告文件清单签名完全一致</strong>、直接精确/强候选匹配，且无分篇/版本/日期差异或路径冲突。确认后仅更新当前未提交草稿，不删除等待区文件，可随时撤销。</p><div class="confirmation-list"><article v-for="plan in duplicateBatchPlans" :key="`${plan.batchId}:${plan.clusterId}`"><strong>保留：{{ plan.keeper.item.sourceRelativePath }}</strong><small>正片 {{ plan.netImages }}P / {{ plan.videos }}V · {{ size(plan.netBytes) }} · 文件清单与净体积完全一致</small><small v-for="peer in plan.toSkip" :key="peer.item.key">跳过：{{ peer.item.sourceRelativePath }}</small></article></div><div class="actions"><button type="button" data-test="duplicate-batch-cancel" @click="showDuplicateBatchConfirm=false">取消</button><button type="button" class="primary" data-test="duplicate-batch-confirm" :disabled="draftLocked" @click="confirmBatchResolveDuplicates">确认更新 {{ duplicateBatchPlans.length }} 组草稿</button></div></section></div>
    <div v-if="showConfirmation && batch" class="overlay"><section class="confirmation" role="dialog" v-admission-dialog="{ close: () => showConfirmation = false, locked: busy }" aria-modal="true" aria-label="确认本批接纳"><h2>确认本批实际操作</h2><AdmissionErrorNotice :error="error" /><p>{{ selectedCount }} 个目录接纳 · {{ skippedCount }} 跳过 · {{ deferredCount }} 暂缓。跳过 / 暂缓不删除文件。</p><div class="confirmation-list"><article v-for="item in items" :key="item.key"><strong>{{ item.sourceRelativePath }}</strong><span>{{ actionLabels[actionFor(item).action] }}{{ admissionWorkTarget(item,actionFor(item),selectedWorks[item.key])?.confirmation }}<template v-if="actionFor(item).action==='same-as'&&actionFor(item).sameAsKey"> → {{ items.find(other => other.key === actionFor(item).sameAsKey)?.sourceRelativePath }}</template></span><small v-if="isSelected(item)">{{ item.targetPath }}</small><small v-if="actionFor(item).primary">将此副本设为主副本</small><small v-for="ad in actionFor(item).approvedAds" :key="ad">{{ recycleAds?'广告送入Windows回收站：':'按原请求移至可恢复附件区：' }}{{ ad }}</small></article></div><AdmissionAcquisitionPolicy :retry="!!pending" /><p>按列出的目标移动接纳目录，原目录名与内部结构保持；具体广告按上方方式处理，其余文件保留。</p><label class="check"><input v-model="confirmChecked" type="checkbox" />确认上述目录范围、作品选择及跳过 / 暂缓项；当前文件没有继续写入</label><label v-if="adsCount" class="check warning"><input v-model="adsChecked" type="checkbox" />另行确认上面列出的 {{ adsCount }} 个附件是广告，{{ recycleAds?'允许送入Windows回收站':'沿用原请求移至可恢复附件区' }}，其余保留</label><p v-if="selectionError" class="error">{{ selectionError }}</p><p v-if="executeBlockReason" class="action-reason">{{ executeBlockReason }}</p><div class="actions"><button :disabled="busy" @click="showConfirmation=false">返回修改</button><button class="primary" data-test="admission-execute" :disabled="busy || refreshing || itemsLoading || !confirmChecked || (adsCount > 0 && !adsChecked) || !!selectionError" @click="execute">{{ busy ? '正在提交…' : pending ? '重试原请求' : `确认入库 ${selectedCount} 个目录` }}</button></div></section></div>
    <div v-if="showResume" class="overlay"><section class="confirmation" role="dialog" v-admission-dialog="{ close: () => showResume = false, locked: busy }" aria-modal="true" aria-label="继续原计划"><h2>重试原计划待审核与未完成项</h2><p>本次会重试原计划中待审核、等待依赖及尚未完成的接纳项，重新验证检查点、实际文件与活动任务。人工暂缓保持，已完成项不再移动；异常未解决时仍保留结果供核对。</p><div class="actions"><button :disabled="busy" @click="showResume=false">取消</button><button :disabled="busy||refreshing||itemsLoading||!!detailsError||hasLaterCompletion" @click="resume">确认重试原计划</button></div></section></div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onActivated, onDeactivated, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { vAdmissionDialog } from '../utils/admission-dialog';
import { admissionScopeQuery, useAdmissionRoute } from '../utils/admission-route';
import AdmissionItemEditor from '../components/AdmissionItemEditor.vue';
import AdmissionAcquisitionPolicy from '../components/AdmissionAcquisitionPolicy.vue';
import AdmissionAdsPicker from '../components/AdmissionAdsPicker.vue';
import AdmissionCurrentDisposition from '../components/AdmissionCurrentDisposition.vue';
import AdmissionCurrentTotals from '../components/AdmissionCurrentTotals.vue';
import AdmissionBlockingBatchLink from '../components/AdmissionBlockingBatchLink.vue';
import AdmissionErrorNotice from '../components/AdmissionErrorNotice.vue';
import { admissionExecutionSummary, admissionItemPhase, admissionQueueNotice } from '../utils/admission-execution-display';

import { admissionAction, admissionPayload, admissionWorkTarget, focusAdmissionPeer, isAdmissionCompletedLater, isAdmissionSafeCandidate, validateAdmissionSelection } from '../utils/admission-ui';
import { carryRefreshedChoices, type DraftEntry } from '../utils/admission-navigation';
import { notifyAdmissionPipelineUpdated } from '../utils/admission-pipeline-events';
import { getAdvertisementRulesMutationStamp, subscribeAdvertisementRulesMutation } from '../utils/advertisement-rules-sync';
import {
  admissionDirectoryStatusLabels,
  admissionReviewIssueFilterLabels,
  admissionReviewSortLabels,
  applyBatchUndo,
  forgetItemUndo,
  batchAcceptCleanStructuralItems,
  batchResolveCleanDuplicateClusters,
  batchSkipExactExistingMatches,
  batchSkipTargetConflicts,
  countAcceptCleanStructuralEligible,
  countSkipExactExistingMatchesEligible,
  countSkipTargetConflictsEligible,
  defaultAdmissionDirSelection,
  nonGalleryAdmissionDirSelection,
  admissionDirectoryRange,
  retainMissingDirectories,
  isUndecidedAdmissionAction,
  defaultAdmissionDirStatusFilter,
  isAttentionAdmissionDirectory,
  isUnseenAdmissionDirectory,
  keepItemAndSkipPeers,
  matchesIssueFilter,
  planCleanDuplicateClusterResolutions,
  sortTriageItems,
  triagePriority,
  type AdmissionDirStatusFilter,
  type AdmissionReviewIssueFilter,
  type AdmissionReviewSortMode,
  type BatchDraftSnapshot,
  type TriageRowRef
} from '../utils/admission-triage';
import * as api from '../api/local-admission';
import { updateStorageVolume } from '../api/storage-volumes';
import { fetchSourceEvidence } from '../api/source-evidence';
import type { SourceEvidenceObservation } from '../api/source-evidence';
import { RequestError } from '../api/http';
import type { AdmissionAction, AdmissionActionKind, AdmissionBatch, AdmissionDirectories, AdmissionExecuteInput, AdmissionItem, AdmissionSettings, AdmissionState, AdmissionWork } from '../types/local-admission';
const { route, current: routeCurrent, router } = useAdmissionRoute('local-admission', route => String(route.params.creatorId));
const creatorId = computed(() => Number(route.params.creatorId));
const creatorName = ref(''), settings = ref<AdmissionSettings | null>(null), directories = ref<AdmissionDirectories | null>(null), waitingRoot = ref(''), selectedVolumeId = ref<number | null>(null), parent = ref(''), selectedNames = ref<string[]>([]);
const MAX_DIRECTORIES_PER_CREATOR = 500;
const availableVolumes = computed(() => settings.value?.volumes ?? []);
const creatorOwnership = computed(() => directories.value?.creator ?? settings.value?.creator ?? null);
const creatorOwningVolumeId = computed(() => creatorOwnership.value?.owningVolumeId ?? null);
const userSelectedVolume = ref(false);
const effectiveVolume = computed(() => {
  const id = creatorOwningVolumeId.value ?? selectedVolumeId.value ?? settings.value?.defaultIngestVolumeId;
  return availableVolumes.value.find(v => v.id === id) ?? availableVolumes.value[0] ?? null;
});
const volumeDirectIngestDisabledReason = computed(() => {
  if (creatorOwnership.value?.owningVolumeCanDirectWebIngest === false) {
    return creatorOwnership.value.owningVolumeDisabledReason || '当前支持扫描/浏览/手工搬盘，暂不支持网页直连入库（配置同盘暂存目录后启用）';
  }
  if (effectiveVolume.value && !(effectiveVolume.value.localAdmissionReady ?? effectiveVolume.value.canDirectWebIngest)) {
    return effectiveVolume.value.webIngestDisabledReason || '当前支持扫描/浏览/手工搬盘，暂不支持网页直连入库（配置同盘暂存目录后启用）';
  }
  return '';
});
const waitingRootSaveDisabledReason = computed(() => {
  const vol = effectiveVolume.value;
  if (!vol || vol.isPrimary) return '';
  if (!vol.isEnabled) return '该存储卷已停用（冻结只读），无法修改等待区路径。';
  if (!vol.online) return '该存储卷当前离线或受阻，上线后方可配置等待区路径。';
  if (vol.accessMode !== 'read_write' || !vol.isWritable || !vol.writable) return '该存储卷为只读归档或不可写，无法配置等待区路径。';
  return '';
});
const displayedWaitingRoot = computed(() => {
  if (!settings.value && !directories.value) return '尚未读取';
  const vol = effectiveVolume.value;
  const dirMatchesVolume = !!directories.value && (vol == null || directories.value.targetVolumeId == null || directories.value.targetVolumeId === vol.id);
  if (dirMatchesVolume && directories.value!.root) {
    return directories.value!.root;
  }
  if (vol && !vol.isPrimary) {
    if (waitingRootSaveDisabledReason.value) return waitingRootSaveDisabledReason.value;
    if (!(vol.localAdmissionReady ?? vol.canDirectWebIngest)) return '未配置，请在下方设置此卷的同盘等待区';
    return '待读取';
  }
  return settings.value?.waitingRoot || '未配置，请打开设置';
});
const waitingRootDetailsOpen = computed(() => {
  if (!settings.value) return false;
  const vol = effectiveVolume.value;
  if (vol && !vol.isPrimary) {
    return !(vol.localAdmissionReady ?? vol.canDirectWebIngest) && !waitingRootSaveDisabledReason.value;
  }
  return !settings.value.waitingRoot;
});
const tooManyDirectoriesReason = computed(() =>
  selectedNames.value.length > MAX_DIRECTORIES_PER_CREATOR
    ? `当前已选 ${selectedNames.value.length} 个作品目录，超过单批上限（${MAX_DIRECTORIES_PER_CREATOR} 个），请分批选择后再检查。`
    : ''
);
const sources = ref<SourceEvidenceObservation[]>([]), sourceEvidenceId = ref<number | null>(null), sourcePage = ref(1), sourceHasMore = ref(false);
const batch = ref<AdmissionBatch | null>(null), items = ref<AdmissionItem[]>([]), recent = ref<AdmissionBatch[]>([]), actions = reactive<Record<string, AdmissionAction>>({}), selectedWorks = reactive<Record<string, AdmissionWork>>({});
const busy = ref(false), previewing = ref(false), directoryLoading = ref(false), itemsLoading = ref(false), error = ref(''), notice = ref(''), group = ref('all'), issueFilter = ref<AdmissionReviewIssueFilter>('all'), sortMode = ref<AdmissionReviewSortMode>('triage'), focusedItemKey = ref(''), dirSearch = ref(''), dirStatusFilter = ref<AdmissionDirStatusFilter>('all'), page = ref(1), pickerKey = ref<string | null>(null), acceptExistingVersion = computed(() => pending.value?.acceptExistingVersion ?? true), showConfirmation = ref(false), confirmChecked = ref(false), adsChecked = ref(false), showResume = ref(false), showDuplicateBatchConfirm = ref(false);
const anyModalOpen = computed(() => showConfirmation.value || showResume.value || duplicateBatchConfirmVisible.value);
const undoStack = ref<Array<{ label: string; snapshots: BatchDraftSnapshot[] }>>([]);
const hasSingleGalleryStatus = computed(() => directories.value?.items.some(dir => !!dir.galleryStatus) ?? false);
const hasSingleInGallery = computed(() => directories.value?.items.some(dir => dir.galleryStatus === 'in_gallery_disk') ?? false);
const hasSingleGalleryMatches = computed(() => directories.value?.items.some(dir => dir.galleryStatus === 'title_exact') &&
  directories.value.items.some(dir => isUnseenAdmissionDirectory(dir) || (dir.selectable && dir.galleryStatus === 'title_similar')));
const singleSelectableCount = computed(() => directories.value?.items.filter(dir => dir.selectable).length ?? 0);
const isSingleAllInGallery = computed(() => {
  if (directoryLoading.value || directoryError.value || !parent.value || !directories.value?.items.length) return false;
  const selectable = directories.value.items.filter(dir => dir.selectable);
  return selectable.length > 0 && selectable.every(dir => dir.galleryStatus === 'in_gallery_disk');
});
function countSingleDirStatus(key: AdmissionDirStatusFilter) {
  const list = directories.value?.items ?? [];
  if (key === 'all') return list.length;
  if (key === 'attention') return list.filter(isAttentionAdmissionDirectory).length;
  if (key === 'new') return list.filter(isUnseenAdmissionDirectory).length;
  if (key === 'in_gallery_disk') return list.filter(d => d.galleryStatus === 'in_gallery_disk').length;
  return list.filter(d => d.galleryStatus === 'title_exact' || d.galleryStatus === 'title_similar').length;
}
const dirRange = computed(() => admissionDirectoryRange(directories.value?.items ?? [], selectedNames.value, dirStatusFilter.value, dirSearch.value));
const invalidSelection = computed(() => directories.value?.items.some(dir => !dir.selectable && selectedNames.value.includes(dir.name)));
const repreviewKeys = ref<string[]>([]), showCompletedResults=ref(false), recentLoading=ref(false),recentRead=ref(false),recentError=ref(''),directoryError=ref('');
let recentRequest=0;
const attentionBatches=computed(()=>recent.value.filter(entry=>entry.finalizing||['queued','running','interrupted'].includes(entry.state)).slice(0,3));
const previewBlockReason=computed(()=>volumeDirectIngestDisabledReason.value||tooManyDirectoriesReason.value||(busy.value?'正在处理当前请求，请稍候。':directoryLoading.value?'正在读取目录，请稍候。':directoryError.value?'目录读取失败，请刷新当前目录后继续。':invalidSelection.value?'已选目录已失效，请取消不可用的目录后继续。':!parent.value?'先选择本博主的等待区文件夹。':!selectedNames.value.length?'尚未选择作品目录。':''));
const confirmationBlockReason=computed(()=>busy.value?'正在处理当前请求。':itemsLoading.value?'正在读取预览摘要。':hasLaterCompletion.value?'旧范围有后续完成项，请查看后续结果。':!items.value.length?'当前没有已读取的预览目录。':'');
const executeBlockReason=computed(()=>busy.value?'正在提交，请勿重复操作。':selectionError.value||(!confirmChecked.value?'请核对并确认目录范围及作品选择。':adsCount.value&&!adsChecked.value?'请另行确认列出的具体广告处置。':''));
const needsAttention=(item:AdmissionItem)=>!!item.currentDisposition||item.group!=='A'||actionFor(item).action==='defer';
const resultItems=computed(()=>items.value.filter(item=>showCompletedResults.value||!!item.currentDisposition||!!item.lastError||!!item.executionIssue||!!(item.nextAction&&item.nextAction!=='none')||!['completed','skipped','skip'].includes(item.state)));
const isUnstarted = (item: AdmissionItem) => !isAdmissionCompletedLater(item)&&item.nextAction==='prepare_preview';
const pending = ref<AdmissionExecuteInput | null>(null), pollFailures = ref(0); let mutationToken = 0, directoryRequest = 0, generation = 0, timer: ReturnType<typeof setTimeout> | undefined, disposed = false, pageActive = true, wasDeactivated = false, adRulesStampAtLoad = getAdvertisementRulesMutationStamp(); const pageSize = 20;
const groups = { A: '新独立作品候选', B: '已有作品候选，待本次确认', C: '已有同套 / 额外副本待选', D: '冲突 / 需要确认' };
const actionLabels: Record<AdmissionActionKind,string> = { new: '新独立作品', existing:'复用已有作品', 'same-as':'与本批另一目录同套', skip:'跳过', defer:'暂缓' };
const stateLabel = ({state, finalizing}: AdmissionBatch) => finalizing ? '已入库 · 正在收尾' : ({draft:'预览草稿 · 未执行',queued:'已提交',running:'运行中',completed:'已完成',needs_review:'待审核',interrupted:'已中断 · 可核对后继续',failed:'执行失败'}[state]);

const size = (bytes: number) => bytes >= 1024**3 ? `${(bytes/1024**3).toFixed(2)} GiB` : bytes >= 1024**2 ? `${(bytes/1024**2).toFixed(1)} MiB` : `${bytes} B`;
const time = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12:false });
const active = computed(() => !!batch.value && (!!batch.value.finalizing || ['queued','running'].includes(batch.value.state)));
const refreshing = ref(false);
const detailsError = ref('');
const progressError = ref('');
function resetProgress() {
  refreshing.value=false;
  itemsLoading.value=false;
  detailsError.value='';
  progressError.value='';
  pollFailures.value=0;
}
const queueNotice = computed(() => !detailsError.value&&!itemsLoading.value&&batch.value?.state!=='draft'&&batch.value ? admissionQueueNotice(active.value, items.value, [{...batch.value,items:items.value}]) : '');
const draftLocked = computed(() => busy.value || itemsLoading.value || !!pending.value || batch.value?.state !== 'draft');
const filteredItems = computed(() => {
  const matched = items.value.filter(item => (group.value === 'all' || item.group === group.value) && matchesIssueFilter(item, issueFilter.value));
  if (sortMode.value !== 'triage') {
    return sortTriageItems(matched, item => item, sortMode.value);
  }
  const indexed = matched.map((item, idx) => ({ item, idx }));
  indexed.sort((a, b) => {
    const attnDiff = Number(needsAttention(b.item)) - Number(needsAttention(a.item));
    if (attnDiff !== 0) return attnDiff;
    const pa = triagePriority(a.item), pb = triagePriority(b.item);
    if (pa !== pb) return pa - pb;
    if (pa === 2) {
      const ca = a.item.peerClusterId ?? '';
      const cb = b.item.peerClusterId ?? '';
      if (ca !== cb) return ca.localeCompare(cb);
    }
    return a.idx - b.idx;
  });
  return indexed.map(x => x.item);
});
const visibleItems = computed(() => filteredItems.value.slice((page.value-1)*pageSize,page.value*pageSize));
function toSingleRowRef(item: AdmissionItem): TriageRowRef {
  return {
    batchId: batch.value?.id ?? 'single',
    item,
    getAction: () => actionFor(item),
    setAction: next => { actions[item.key] = next; },
    getWork: () => selectedWorks[item.key],
    setWork: next => { if (next) selectedWorks[item.key] = next; else delete selectedWorks[item.key]; }
  };
}
const singleTriageRows = computed<TriageRowRef[]>(() => items.value.map(toSingleRowRef));
const skipConflictCount = computed(() => countSkipTargetConflictsEligible(singleTriageRows.value));
const skipExactCount = computed(() => countSkipExactExistingMatchesEligible(singleTriageRows.value));
const duplicateBatchPlans = computed(() => planCleanDuplicateClusterResolutions(singleTriageRows.value));
const duplicateBatchConfirmVisible = computed(() => showDuplicateBatchConfirm.value && duplicateBatchPlans.value.length > 0);
const resolveDuplicateClusterCount = computed(() => duplicateBatchPlans.value.length);
watch([() => duplicateBatchPlans.value.length, draftLocked], ([len, isLocked]) => {
  if (!len || isLocked) showDuplicateBatchConfirm.value = false;
});
const acceptCleanStructureCount = computed(() => countAcceptCleanStructuralEligible(singleTriageRows.value));
const showBatchTriageBar = computed(() => skipConflictCount.value > 0 || skipExactCount.value > 0 || resolveDuplicateClusterCount.value > 0 || acceptCleanStructureCount.value > 0 || undoStack.value.length > 0);
function pushUndo(label: string, snapshots: BatchDraftSnapshot[]) {
  if (!snapshots.length) return;
  undoStack.value = [...undoStack.value.slice(-9), { label, snapshots }];
}
function runBatchSkipConflicts() {
  if (draftLocked.value) return;
  const result = batchSkipTargetConflicts(singleTriageRows.value);
  pushUndo(`跳过冲突 ${result.changed} 项`, result.snapshots);
  if (result.changed) { confirmChecked.value = false; adsChecked.value = false; }
  notice.value = result.message;
}
function runBatchSkipExact() {
  if (draftLocked.value) return;
  const result = batchSkipExactExistingMatches(singleTriageRows.value);
  pushUndo(`跳过精确命中 ${result.changed} 项`, result.snapshots);
  if (result.changed) { confirmChecked.value = false; adsChecked.value = false; }
  notice.value = result.message;
}
function openBatchResolveDuplicatesConfirm() {
  if (draftLocked.value || !duplicateBatchPlans.value.length) return;
  showDuplicateBatchConfirm.value = true;
}
function confirmBatchResolveDuplicates() {
  if (draftLocked.value) return;
  showDuplicateBatchConfirm.value = false;
  const result = batchResolveCleanDuplicateClusters(singleTriageRows.value);
  pushUndo(`处理同清单重复 ${result.changed} 项`, result.snapshots);
  if (result.changed) { confirmChecked.value = false; adsChecked.value = false; }
  notice.value = result.message;
}
function runBatchAcceptStructure() {
  if (draftLocked.value) return;
  const result = batchAcceptCleanStructuralItems(singleTriageRows.value);
  pushUndo(`接纳纯结构 ${result.changed} 项`, result.snapshots);
  if (result.changed) { confirmChecked.value = false; adsChecked.value = false; }
  notice.value = result.message;
}
function handleKeepSkipPeers(item: AdmissionItem) {
  if (draftLocked.value) return;
  const result = keepItemAndSkipPeers(toSingleRowRef(item), singleTriageRows.value);
  pushUndo(`保留单套并跳过同组 ${result.changed} 项`, result.snapshots);
  if (result.changed) { confirmChecked.value = false; adsChecked.value = false; }
  notice.value = result.message;
}
const peerScope = ref<HTMLElement | null>(null);
let suppressNextPageReset = false;
function handleFocusPeer(peerKey: string) {
  let idx = filteredItems.value.findIndex(item => item.key === peerKey);
  if (idx < 0) {
    if (group.value !== 'all' || issueFilter.value !== 'all') suppressNextPageReset = true;
    group.value = 'all';
    issueFilter.value = 'all';
    idx = filteredItems.value.findIndex(item => item.key === peerKey);
  }
  if (idx >= 0) {
    page.value = Math.floor(idx / pageSize) + 1;
    focusedItemKey.value = peerKey;
    void nextTick(() => focusAdmissionPeer(peerScope.value));
  }
}
function changeReviewItem(item: AdmissionItem) {
  if (batch.value) forgetItemUndo(undoStack.value, batch.value.id, item.key);
  confirmChecked.value = adsChecked.value = false;
}
function changeBatchAds(affected: Array<{ batchId?: string; key: string }>) {
  if (batch.value) {
    for (const target of affected) {
      forgetItemUndo(undoStack.value, target.batchId ?? batch.value.id, target.key);
    }
  }
  confirmChecked.value = false;
  adsChecked.value = false;
}
function undoLastBatchOp() {
  if (draftLocked.value || !undoStack.value.length) return;
  const last = undoStack.value[undoStack.value.length - 1]!;
  undoStack.value = undoStack.value.slice(0, -1);
  const restored = applyBatchUndo(last.snapshots, singleTriageRows.value);
  if (restored) { confirmChecked.value = false; adsChecked.value = false; }
  notice.value = `已撤销“${last.label}”，恢复 ${restored} 项草稿选择。`;
}
function actionFor(item: AdmissionItem): AdmissionAction { return actions[item.key] ?? { key:item.key,action:'defer',approvedAds:[],acceptSourceIds:[] }; }
const isSelected = (item: AdmissionItem) => !isAdmissionCompletedLater(item)&&['new','existing','same-as'].includes(actionFor(item).action);
const hasLaterCompletion = computed(()=>!!batch.value?.currentTotals?.completedLater||items.value.some(isAdmissionCompletedLater));
const actionableItems = computed(()=>items.value.filter(item=>!isAdmissionCompletedLater(item)));
const selectedCount = computed(() => items.value.filter(isSelected).length), skippedCount = computed(() => actionableItems.value.filter(item => actionFor(item).action==='skip').length), deferredCount = computed(() => actionableItems.value.filter(item => actionFor(item).action==='defer').length);
const adsCount = computed(() => items.value.reduce((sum,item) => sum+(isSelected(item) ? actionFor(item).approvedAds?.length ?? 0 : 0),0));
const entries = computed(()=>items.value.map(item=>({item,action:actionFor(item),batchId:batch.value?.id})));
const selectionError = computed(()=>hasLaterCompletion.value?'本历史范围已有后续完成项目，不能执行原确认计划；请查看后续结果，其余范围重新核对。':validateAdmissionSelection(entries.value));
const recycleAds = computed(() => pending.value ? pending.value.advertisementDisposition === 'recycle_bin' : true);
const storageKey = (id: string) => `cosgallery:admission:pending:${id}`;
function rememberPending(value: AdmissionExecuteInput | null) { pending.value=value; if(!batch.value) return; try { if(value) localStorage.setItem(storageKey(batch.value.id),JSON.stringify(value)); else localStorage.removeItem(storageKey(batch.value.id)); } catch { notice.value='浏览器不能保存重试凭据，请保留本页直到确认服务端已接收；服务端批次和检查点仍会持久保留。'; } }
function restorePending() { pending.value=null; if(!batch.value) return; try { const raw=localStorage.getItem(storageKey(batch.value.id)); if(!raw) return; const parsed: unknown=JSON.parse(raw); if(!parsed||typeof parsed!=='object'||!('requestKey' in parsed)||typeof parsed.requestKey!=='string'||!('confirmed' in parsed)||parsed.confirmed!==true||!('actions' in parsed)||!Array.isArray(parsed.actions)||!('acceptExistingVersion' in parsed)||typeof parsed.acceptExistingVersion!=='boolean') return; const safeActions: AdmissionAction[]=[]; for(const value of parsed.actions) { if(!value||typeof value!=='object'||typeof value.key!=='string'||!['new','existing','same-as','skip','defer'].includes(value.action)) return; safeActions.push(value as AdmissionAction); } pending.value={requestKey:parsed.requestKey,confirmed:true,actions:safeActions,acceptExistingVersion:parsed.acceptExistingVersion,...('adsConfirmed' in parsed&&parsed.adsConfirmed===true?{adsConfirmed:true}:{}),...('advertisementDisposition' in parsed&&parsed.advertisementDisposition==='recycle_bin'?{advertisementDisposition:'recycle_bin'}:{})}; for(const action of safeActions) actions[action.key]=action; } catch { /* A malformed local retry copy cannot authorize execution. */ } }
const undecidedSafeItems = computed(() => items.value.filter(item =>
  isAdmissionSafeCandidate(item) && !item.scopeReviewRequired && isUndecidedAdmissionAction(actionFor(item))));
const hiddenSafeCount = computed(() => {
  const filtered = new Set(filteredItems.value);
  return undecidedSafeItems.value.filter(item => !filtered.has(item)).length;
});
function confirmNewGroup() {
  if (draftLocked.value) return;
  const targets = undecidedSafeItems.value;
  const snapshots = targets.map(item => ({
    batchId: batch.value!.id, key: item.key, previousAction: actionFor(item), previousWork: selectedWorks[item.key]
  }));
  for (const item of targets) {
    actions[item.key] = { ...admissionAction(item, 'new', actionFor(item)), reason:'用户在确认页选择新独立作品' };
  }
  pushUndo(`选择无候选作品 ${targets.length} 项`, snapshots);
  if (targets.length) { confirmChecked.value=false; adsChecked.value=false; }
}
function stopPoll() { if(timer)clearTimeout(timer); timer=undefined; }
function schedulePoll() {
  stopPoll();
  if((active.value||detailsError.value)&&!disposed&&pageActive&&routeCurrent.value&&pollFailures.value<3&&!document.hidden)
    timer=setTimeout(()=>void refreshBatch(true),2500);
}
async function syncItems(id:string,current:number) {
  try {
    await loadItems(id,current);
    if(current===generation&&!disposed)detailsError.value='';
  } catch(cause) {
    if(current!==generation||disposed)return;
    if(batch.value?.state==='draft')throw cause;
    items.value=[];
    repreviewKeys.value=[];
    detailsError.value='目录明细未同步。';
  }
}
async function loadItems(id: string, current = generation) {
  const scopeCreatorId = batch.value?.creatorId ?? creatorId.value;
  const previousEntries: DraftEntry[] = items.value
    .filter(item => !!actions[item.key])
    .map(item => ({ batchId: id, creatorId: scopeCreatorId, item, action: actions[item.key]!, work: selectedWorks[item.key] }));
  itemsLoading.value=true;
  const stampBeforeFetch=getAdvertisementRulesMutationStamp();
  try {
    const all: AdmissionItem[]=[];let next=1,total=Infinity;
    while(all.length<total) {
      const result=await api.fetchAdmissionItems(id,next++,100);
      if(current!==generation||disposed)return;
      all.push(...result.items);total=result.total;
      if(!result.items.length&&all.length<total)throw new Error('目录明细不完整，请重新读取。');
    }
    if(current!==generation||disposed)return;
    items.value=all;
    adRulesStampAtLoad=stampBeforeFetch;
    const carriedByKey = batch.value?.state==='draft'&&!pending.value&&previousEntries.length
      ? new Map(carryRefreshedChoices(
          previousEntries,
          all.map(item => ({ batchId: id, creatorId: scopeCreatorId, item, action: actionFor(item), work: selectedWorks[item.key] }))
        ).map(entry => [entry.key, entry]))
      : null;
    for(const item of all) {
      const carried=carriedByKey?.get(item.key);
      if(carried) {
        actions[item.key]=carried.action;
        delete selectedWorks[item.key];
        if(carried.work)selectedWorks[item.key]=carried.work;
        continue;
      }
      if(actions[item.key]) continue;
      const suggestion=batch.value?.state==='draft'?item.suggestedAction:undefined;
      const suggestedWork=suggestion?.action==='existing'?item.candidates.find(work=>work.workId===suggestion.workId):undefined;
      if(suggestion&&(suggestion.action!=='existing'||suggestedWork)) {
        actions[item.key]={...suggestion,key:item.key,displayTitle:suggestion.displayTitle??item.displayTitle,
          approvedAds:[...(suggestion.approvedAds??[])],acceptSourceIds:[...(suggestion.acceptSourceIds??[])]};
        if(suggestedWork)selectedWorks[item.key]=suggestedWork;
      } else actions[item.key]={key:item.key,action:'defer',displayTitle:item.displayTitle,approvedAds:[],acceptSourceIds:[],primary:false};
    }
  } finally {if(current===generation)itemsLoading.value=false;}
}
async function loadRecent() { const id=creatorId.value,request=++recentRequest;recentLoading.value=true;recentError.value='';try { const result=await api.fetchAdmissionBatches(id); if(!disposed&&request===recentRequest&&id===creatorId.value){recent.value=result.items;recentRead.value=true;} } catch(cause) { if(request===recentRequest&&!disposed)recentError.value=cause instanceof Error?cause.message:'入库记录读取失败'; } finally {if(request===recentRequest&&!disposed)recentLoading.value=false;} }
async function browse(next?: string, options?: { omitVolumeId?: boolean }) {
  if (busy.value) return;
  const prior = directories.value;
  const rereading = !!next && prior?.parent === next && parent.value === next;
  const current = generation, request = ++directoryRequest;
  directoryLoading.value = true;
  directoryError.value = error.value = '';
  try {
    const targetVolId = options?.omitVolumeId ? null : (creatorOwningVolumeId.value ?? selectedVolumeId.value);
    const result = targetVolId != null
      ? await api.fetchAdmissionDirectories(creatorId.value, next, targetVolId)
      : await api.fetchAdmissionDirectories(creatorId.value, next);
    if (current !== generation || request !== directoryRequest || disposed) return;
    if (rereading && (prior.root !== result.root || prior.creator.id !== result.creator.id ||
      prior.targetVolumeId !== result.targetVolumeId || result.parent !== next)) {
      throw new Error('等待区、卷或博主已变化，请返回等待区重新选择。');
    }
    const preserved = rereading ? selectedNames.value : undefined;
    directories.value = preserved ? { ...result, items: retainMissingDirectories(result.items, preserved) } : result;
    creatorName.value = result.creator.name;
    if (result.targetVolumeId != null) selectedVolumeId.value = result.targetVolumeId;
    if (result.root) waitingRoot.value = result.root;
    parent.value = next ?? '';
    selectedNames.value = preserved ?? (next ? defaultAdmissionDirSelection(result.items) : []);
    dirSearch.value = '';
    dirStatusFilter.value = next ? defaultAdmissionDirStatusFilter(directories.value.items, preserved) : 'all';
  } catch (cause) {
    if (current === generation && request === directoryRequest && !disposed) {
      directoryError.value = cause instanceof Error ? cause.message : '目录读取失败';
      error.value = directoryError.value;
    }
  } finally {
    if (current === generation && request === directoryRequest && !disposed) directoryLoading.value = false;
  }
}
function selectVisible() {
  selectedNames.value = [...new Set([...selectedNames.value, ...dirRange.value.selectable])];
}
async function onTargetVolumeChange() { if(busy.value)return; userSelectedVolume.value=true; ++directoryRequest; directoryLoading.value=false; directories.value=null; directoryError.value=''; error.value=''; parent.value=''; selectedNames.value=[]; dirSearch.value=''; dirStatusFilter.value='all'; waitingRoot.value=effectiveVolume.value&&!effectiveVolume.value.isPrimary?'':(settings.value?.waitingRoot??''); if(effectiveVolume.value&&!(effectiveVolume.value.localAdmissionReady??effectiveVolume.value.canDirectWebIngest))return; await browse(); }
function selectAll() { selectedNames.value=directories.value?.items.filter(dir=>dir.selectable).map(dir=>dir.name)??[]; }
function selectNotInGallery() { selectedNames.value=nonGalleryAdmissionDirSelection(directories.value?.items??[]); }
function selectStrictNew() { selectedNames.value=directories.value?.items.filter(dir=>dir.selectable&&dir.galleryStatus!=='in_gallery_disk'&&dir.galleryStatus!=='title_exact').map(dir=>dir.name)??[]; }
async function saveRoot() {
  const nextRoot=waitingRoot.value.trim();
  if(busy.value||!nextRoot||waitingRootSaveDisabledReason.value)return;
  const current=generation;
  busy.value=true; error.value='';
  const targetVol=effectiveVolume.value;
  try {
    if(targetVol&&!targetVol.isPrimary) {
      await updateStorageVolume(targetVol.id,{waitingRootPath:nextRoot});
      if(current!==generation||disposed)return;
      settings.value=await api.fetchAdmissionSettings(creatorId.value);
      if(current!==generation||disposed)return;
      if(creatorOwningVolumeId.value!=null) selectedVolumeId.value=creatorOwningVolumeId.value;
      else selectedVolumeId.value=targetVol.id;
    } else {
      const keepVolumeId=selectedVolumeId.value;
      const updated=await api.saveAdmissionSettings(nextRoot);
      if(current!==generation||disposed)return;
      settings.value=updated;
      if(keepVolumeId!=null&&updated.volumes?.some(vol=>vol.id===keepVolumeId)) selectedVolumeId.value=keepVolumeId;
    }
  } catch(cause) { if(current===generation&&!disposed)error.value=cause instanceof Error?cause.message:'等待区设置失败'; } finally { if(current===generation)busy.value=false; }
  if(current===generation&&!disposed&&!error.value)await browse();
}
async function loadSources(next=1) { const current=generation,id=creatorId.value;try { const result=await fetchSourceEvidence(id,next);if(current!==generation||disposed)return; const confirmed=result.items.filter(source=>source.identityState==='confirmed'&&source.creatorId===creatorId.value); sources.value=next===1?confirmed:[...sources.value,...confirmed]; sourcePage.value=next; sourceHasMore.value=next*result.limit<result.total; } catch(cause) { if(current!==generation||disposed)return;notice.value=`可选来源资料暂时无法读取，可先本地接纳：${cause instanceof Error?cause.message:'网络错误'}`; } }
async function openBatch(id: string) { resetProgress();showCompletedResults.value=false;showDuplicateBatchConfirm.value=false;previewing.value=false;error.value=''; stopPoll(); const current=++generation;batch.value=null;items.value=[];directories.value=null;pending.value=null;undoStack.value=[];focusedItemKey.value='';page.value=1;group.value='all';issueFilter.value='all';sortMode.value='triage';confirmChecked.value=false;adsChecked.value=false; try { const result=await api.fetchAdmissionBatch(id); if(current!==generation||disposed)return; if(result.creatorId!==creatorId.value)throw new Error('批次不属于当前博主'); if(result.collectionId){await router.replace({name:'local-admission-workspace',query:admissionScopeQuery(route.query,{collection:result.collectionId}),hash:route.hash});return;}batch.value=result;repreviewKeys.value=[]; creatorName.value=result.creatorName; for(const key of Object.keys(actions))delete actions[key]; for(const key of Object.keys(selectedWorks))delete selectedWorks[key]; await syncItems(id,current); if(current!==generation||disposed)return;restorePending(); if(result.state!=='draft')rememberPending(null); await router.replace({query:admissionScopeQuery(route.query,{batch:id}),hash:typeof route.query.batch==='string'&&route.query.batch!==id?'':route.hash}); if(current===generation&&!disposed){pollFailures.value=detailsError.value?1:0;schedulePoll();} } catch(cause) { if(current===generation)error.value=cause instanceof Error?cause.message:'批次读取失败'; } }
function notifyIfBatchCompleted(prevState: AdmissionState, prevCompleted: number, result: AdmissionBatch, finishedFinalizing=false) {
  const newlyCompleted =
    result.totals.completed > prevCompleted
    || (prevState !== 'completed' && result.state === 'completed')
    || (prevState !== result.state && ['needs_review', 'interrupted', 'failed'].includes(result.state) && result.totals.completed > 0);
  if (newlyCompleted || finishedFinalizing) {
    notifyAdmissionPipelineUpdated({ sourceTab: 'local', reason: 'local_batch_completed' });
  }
}
async function refreshBatch(poll=false) {
  if(!batch.value||refreshing.value||itemsLoading.value||busy.value)return;
  const previous=batch.value,current=generation;
  stopPoll();
  refreshing.value=true;
  try {
    const result=await api.fetchAdmissionBatch(previous.id);
    if(current!==generation||disposed)return;
    const changed=previous.updatedAt!==result.updatedAt||previous.state!==result.state
      ||!!previous.finalizing!==!!result.finalizing
      ||JSON.stringify(previous.totals)!==JSON.stringify(result.totals)
      ||JSON.stringify(previous.currentTotals)!==JSON.stringify(result.currentTotals);
    batch.value=result;
    if(result.state!=='draft')rememberPending(null);
    notifyIfBatchCompleted(previous.state,previous.totals.completed,result,!!previous.finalizing&&!result.finalizing);
    if(!poll||changed||detailsError.value)await syncItems(result.id,current);
    if(current!==generation||disposed)return;
    progressError.value='';
    pollFailures.value=detailsError.value?pollFailures.value+1:0;
  } catch(cause) {
    if(current!==generation||disposed)return;
    pollFailures.value++;
    if(!poll||pollFailures.value>=3)progressError.value=cause instanceof Error?cause.message:'状态读取失败';
  } finally {
    if(current===generation&&!disposed){refreshing.value=false;schedulePoll();}
  }
}
async function handleAdRulesChanged(msg:string) { showDuplicateBatchConfirm.value=false; undoStack.value=[]; adsChecked.value=false; confirmChecked.value=false; await refreshBatch(false); notice.value=msg; }
async function preview() {
  if(previewBlockReason.value)return; const token=++mutationToken; busy.value=true;previewing.value=true;error.value='';
  try {
    const targetVolId = creatorOwningVolumeId.value ?? selectedVolumeId.value;
    const result=await api.createAdmissionPreview({creatorId:creatorId.value,parent:parent.value,directories:[...selectedNames.value],acceptExistingVersion:acceptExistingVersion.value,...(sourceEvidenceId.value?{sourceEvidenceId:sourceEvidenceId.value}:{}),...(targetVolId != null && availableVolumes.value.length > 0 ? {targetVolumeId:targetVolId}:{})});
    if(disposed||token!==mutationToken)return;
    await openBatch(result.id);if(!disposed&&token===mutationToken)await loadRecent();
  }catch(cause){if(!disposed&&token===mutationToken)error.value=cause instanceof Error?cause.message:'预览失败';}
  finally{if(!disposed&&token===mutationToken){busy.value=false;previewing.value=false;}}
}
async function execute() {
  if(!batch.value||busy.value||refreshing.value||itemsLoading.value||detailsError.value||hasLaterCompletion.value)return; const token=++mutationToken,id=batch.value.id,prevState=batch.value.state,prevCompleted=batch.value.totals.completed;busy.value=true;error.value='';
  try {
    const input=pending.value??{requestKey:crypto.randomUUID(),confirmed:true as const,advertisementDisposition:'recycle_bin' as const,acceptExistingVersion:acceptExistingVersion.value,actions:admissionPayload(items.value.map(item=>({item,action:actionFor(item)})),acceptExistingVersion.value),...(adsCount.value?{adsConfirmed:true as const}:{})};
    rememberPending(input);const result=await api.executeAdmission(id,input);
    if(disposed||token!==mutationToken)return;
    batch.value=result;rememberPending(null);showConfirmation.value=false;notifyIfBatchCompleted(prevState,prevCompleted,result);await syncItems(id,generation);if(disposed||token!==mutationToken)return;progressError.value='';pollFailures.value=detailsError.value?1:0;schedulePoll();void loadRecent();
  }catch(cause){
    if(disposed||token!==mutationToken)return;
    error.value=cause instanceof RequestError&&cause.status===413?'本批确认内容超过上限，请分小批；服务端未接受本次执行。':cause instanceof Error?cause.message:'执行回执未确认';
    if(cause instanceof RequestError&&[400,403,404,409,413,422].includes(cause.status))rememberPending(null);
  }finally{if(!disposed&&token===mutationToken)busy.value=false;}
}
async function resume() {
  if(!batch.value||busy.value||refreshing.value||itemsLoading.value||detailsError.value||hasLaterCompletion.value)return;const token=++mutationToken,current=generation,id=batch.value.id,prevState=batch.value.state,prevCompleted=batch.value.totals.completed,key=`${storageKey(id)}:resume`;busy.value=true;error.value='';
  let requestKey:string;
  try {requestKey=localStorage.getItem(key)||crypto.randomUUID();localStorage.setItem(key,requestKey);}catch{requestKey=crypto.randomUUID();}
  const clearReceipt=()=>{
    try{if(localStorage.getItem(key)===requestKey)localStorage.removeItem(key);}catch{/* Server receipt persists. */}
  };
  try {
    const result=await api.resumeAdmission(id,{requestKey,confirmed:true});
    clearReceipt();
    if(disposed||token!==mutationToken||current!==generation)return;
    batch.value=result;
    showResume.value=false;
    notifyIfBatchCompleted(prevState,prevCompleted,result);
    if(result.state!=='queued'&&result.state!=='running'){
      await syncItems(id,current);
      if(disposed||token!==mutationToken||current!==generation)return;
      repreviewKeys.value=repreviewKeys.value.filter(key=>items.value.some(item=>item.key===key&&isUnstarted(item)));
    }
    progressError.value='';
    pollFailures.value=detailsError.value?1:0;
    schedulePoll();
  }catch(cause){
    if(cause instanceof RequestError&&[400,403,404,409,413,422].includes(cause.status))clearReceipt();
    if(!disposed&&token===mutationToken&&current===generation)error.value=cause instanceof Error?cause.message:'继续失败';
  }finally{if(!disposed&&token===mutationToken&&current===generation)busy.value=false;}
}
async function repreview() {
  if(!batch.value||busy.value)return;const token=++mutationToken,id=batch.value.id;busy.value=true;error.value='';
  try {
    const keys=repreviewKeys.value.filter(key=>items.value.some(item=>item.key===key&&isUnstarted(item)));
    if(!keys.length)throw new Error('没有待重新预览的目录');
    const result=await api.repreviewAdmission(id,keys);
    if(disposed||token!==mutationToken)return;
    await openBatch(result.id);if(!disposed&&token===mutationToken)await loadRecent();
  }catch(cause){if(!disposed&&token===mutationToken)error.value=cause instanceof Error?cause.message:'重新预览失败';}
  finally{if(!disposed&&token===mutationToken)busy.value=false;}
}
async function startNew() { stopPoll();resetProgress();generation++;busy.value=false;previewing.value=false;batch.value=null;items.value=[];pending.value=null;undoStack.value=[];focusedItemKey.value='';confirmChecked.value=false;adsChecked.value=false;showConfirmation.value=false;showDuplicateBatchConfirm.value=false;await router.replace({query:admissionScopeQuery(route.query),hash:''});await browse(); }
function refreshDraftIfAdRulesMutated() {
  if (disposed || !pageActive || !routeCurrent.value || (typeof document !== 'undefined' && document.hidden)) return;
  if (!batch.value || batch.value.state !== 'draft' || busy.value || itemsLoading.value || pending.value) return;
  if (getAdvertisementRulesMutationStamp() === adRulesStampAtLoad) return;
  showDuplicateBatchConfirm.value = false;
  undoStack.value = [];
  confirmChecked.value = false;
  adsChecked.value = false;
  void refreshBatch(false);
}
function handleVisibilityChange() {
  if (document.hidden)stopPoll();
  else {
    schedulePoll();
    refreshDraftIfAdRulesMutated();
  }
}
const unsubscribeAdRulesSync = subscribeAdvertisementRulesMutation(() => {
  refreshDraftIfAdRulesMutated();
});
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', handleVisibilityChange);
}
watch([group,issueFilter,sortMode],()=>{if(suppressNextPageReset){suppressNextPageReset=false;return;}page.value=1;});
onDeactivated(()=>{showDuplicateBatchConfirm.value=false;pageActive=false;wasDeactivated=true;stopPoll();});
onActivated(()=>{pageActive=true;if(!wasDeactivated||!routeCurrent.value||!batch.value||busy.value)return;if(batch.value.state!=='draft')void refreshBatch(true);else refreshDraftIfAdRulesMutated();});
watch(()=>route.query.batch,id=>{if(typeof id==='string'&&id!==batch.value?.id){mutationToken++;busy.value=false;previewing.value=false;void openBatch(id);}else if(id===undefined&&batch.value){mutationToken++;busy.value=false;previewing.value=false;void startNew();}});
watch(()=>route.params.creatorId,async()=>{
  const current=++generation;mutationToken++;stopPoll();resetProgress();busy.value=false;previewing.value=false;showConfirmation.value=false;showResume.value=false;showDuplicateBatchConfirm.value=false;userSelectedVolume.value=false;
  batch.value=null;items.value=[];creatorName.value='';directories.value=null;parent.value='';selectedNames.value=[];
  recent.value=[];recentRead.value=false;recentError.value='';directoryError.value='';sources.value=[];sourcePage.value=1;sourceHasMore.value=false;pending.value=null;pickerKey.value=null;
  confirmChecked.value=false;adsChecked.value=false;error.value='';notice.value='';
  for(const key of Object.keys(actions))delete actions[key];
  for(const key of Object.keys(selectedWorks))delete selectedWorks[key];
  if(!Number.isSafeInteger(creatorId.value)||creatorId.value<=0){error.value='当前链接缺少有效的博主，请进入“博主入库 → 本地图集”重新选择博主与目录';return;}
  sourceEvidenceId.value=Number(route.query.sourceEvidenceId)>0?Number(route.query.sourceEvidenceId):null;
  try {
    const result=await api.fetchAdmissionSettings(creatorId.value);if(current!==generation||disposed)return;
    settings.value=result;
    if(result.creator?.name) creatorName.value=result.creator.name;
    if(result.creator?.owningVolumeId!=null) {
      selectedVolumeId.value=result.creator.owningVolumeId;
    } else if(result.volumes?.length) {
      selectedVolumeId.value=result.defaultIngestVolumeId??result.volumes[0]!.id;
    } else {
      selectedVolumeId.value=null;
    }
    waitingRoot.value=effectiveVolume.value&&!effectiveVolume.value.isPrimary?'':result.waitingRoot;
    await Promise.all([loadRecent(),loadSources()]);if(current!==generation||disposed)return;
    const id=typeof route.query.batch==='string'?route.query.batch:'';
    if(id) {
      await openBatch(id);
    } else {
      const initialVol = effectiveVolume.value;
      const owningUnready =
        result.creator?.owningVolumeId != null
        && (result.creator.owningVolumeCanDirectWebIngest === false
          || (initialVol != null && !(initialVol.localAdmissionReady ?? initialVol.canDirectWebIngest)));
      if (!owningUnready) {
        await browse(undefined, { omitVolumeId: result.creator?.owningVolumeId == null && !userSelectedVolume.value });
      }
    }
  }catch(cause){if(current===generation&&!disposed)error.value=cause instanceof Error?cause.message:'初始化失败';}
},{immediate:true});
onBeforeUnmount(()=>{disposed=true;mutationToken++;generation++;stopPoll();unsubscribeAdRulesSync();if(typeof document!=='undefined')document.removeEventListener('visibilitychange',handleVisibilityChange);});
</script>

<style scoped>
.status-strip{display:flex;flex-wrap:wrap;gap:.6rem;align-items:center;border-left:3px solid var(--accent,#7764b0);padding:.7rem 1rem;margin:.6rem 0}.waiting-location,.selection-summary,.action-reason{font-size:.84rem;line-height:1.6;overflow-wrap:anywhere}.action-reason{color:var(--muted,#667085);margin:.4rem 0}.empty-state{padding:1rem 0}.review-row{border-top:1px solid #8883;padding:.7rem 0;scroll-margin-bottom:9rem}.review-row>summary{display:flex;justify-content:space-between;gap:.7rem;flex-wrap:wrap}.review-row>summary span{font-size:.8rem;opacity:.76}.gallery-link{display:inline-block;padding:.55rem .8rem;border-radius:.55rem;color:white}.directory-row{scroll-margin-bottom:9rem}.hint{max-width:85ch}form{max-width:55rem}
.batch-ads{border:1px solid #8883;border-radius:.85rem;padding:1rem;margin:1rem 0}.ad-summary-row{display:flex;align-items:center;justify-content:space-between;gap:.8rem;flex-wrap:wrap;border-top:1px solid #8883;padding:.45rem 0;overflow-wrap:anywhere}.ad-summary-row small{display:block}.ad-summary-row .actions{margin:.2rem 0}
.admission-page{width:100%;min-width:0;padding:0 0 2rem;color:var(--text,inherit)}.creator-context{display:flex;justify-content:space-between;gap:1rem;flex-wrap:wrap;font-size:.9rem;margin-bottom:.8rem}header,.section-heading{display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap}header{margin-bottom:1.5rem}h1{font-size:1.8rem;margin:.3rem 0}h2{font-size:1.15rem;margin:0 0 .8rem}h3{font-size:1.03rem;margin:.6rem 0}.eyebrow{font-size:.7rem;letter-spacing:.18em;opacity:.65}.panel{background:var(--surface,#fff);border:1px solid #8883;border-radius:1.1rem;padding:1.35rem;margin-bottom:1.2rem}.actions,form{display:flex;flex-wrap:wrap;align-items:end;gap:.65rem;margin:.8rem 0}button,input,select{font:inherit;border:1px solid #8885;border-radius:.6rem;padding:.6rem .85rem;background:var(--bg,#fafafa);color:inherit}button{cursor:pointer}button:disabled{opacity:.45;cursor:default}.primary{background:var(--accent-fill,var(--accent,#7764b0));color:white;border-color:transparent}.hint,small{font-size:.8rem;line-height:1.6;opacity:.76}.error{color:#bb2938;white-space:pre-wrap}.warning{color:#996211;background:#eeaa1110;padding:.6rem;border-radius:.5rem}label{display:grid;gap:.4rem;margin:.7rem 0}.check{display:flex;align-items:flex-start;gap:.6rem;line-height:1.65}.check input{margin-top:.35rem}.directory-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(20rem,1fr));gap:.55rem;margin:.85rem 0}.directory-list.subdir-list{max-height:min(26rem,50vh);overflow-y:auto;overscroll-behavior:contain;padding:.6rem;border:1px solid #8882;border-radius:.65rem;background:rgba(136,136,136,.025);align-content:start}.directory-list button{text-align:left;display:grid;gap:.35rem}.directory-row{display:flex;align-items:center;border:1px solid #8883;padding:.5rem .65rem;margin:0;border-radius:.55rem;gap:.6rem}.directory-row.dir-item-in-gallery{opacity:.72}.directory-row small{display:block}.dir-empty-filter{grid-column:1/-1;margin:.4rem 0;font-size:.82rem;opacity:.8}.link-btn{border:0;background:transparent;padding:0 .25rem;color:var(--accent,#7764b0);text-decoration:underline;cursor:pointer}.item-card{padding:1rem;border:1px solid #8883;border-radius:.85rem;margin:1rem 0}.badge{font-size:.73rem;opacity:.75}.path,dd{overflow-wrap:anywhere}.path{font-size:.83rem;opacity:.8}fieldset{border:0;padding:0;margin:0}.work-selection{display:flex;gap:.8rem;margin:.8rem 0}.work-selection img{width:3.5rem;aspect-ratio:2/3;object-fit:cover;border-radius:.3rem}.recent ul{display:flex;flex-wrap:wrap;gap:.4rem;list-style:none;padding:0}.recent button[aria-pressed=true]{border-color:#7764b0}dl{display:grid;grid-template-columns:8rem 1fr;gap:.5rem;font-size:.85rem}dd{margin:0}summary{cursor:pointer}details{margin:.8rem 0}table{width:100%;border-collapse:collapse;font-size:.85rem}th,td{text-align:left;padding:.7rem;border-bottom:1px solid #8883}td a{display:block;margin:.4rem 0}.overlay{position:fixed;inset:0;z-index:120;background:rgba(15,23,42,.72);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:1.2rem}.confirmation{background:var(--surface,#fff);padding:1.5rem;border-radius:1rem;border:1px solid var(--border,rgba(136,136,136,.25));box-shadow:0 24px 64px rgba(0,0,0,.32);max-width:60rem;width:100%;max-height:90vh;overflow:auto}.confirmation-list{max-height:40vh;overflow:auto}.confirmation-list article{display:grid;gap:.35rem;padding:.6rem 0;border-bottom:1px solid #8883;overflow-wrap:anywhere}a{color:var(--accent,#7764b0)}@media(max-width:600px){.admission-page{padding:0 0 2rem}.directory-list{grid-template-columns:1fr}dl{grid-template-columns:1fr}.panel{padding:1rem}}
</style>
<style scoped>
.admission-page,.panel,.item-card,fieldset,.directory-list{min-width:0}.directory-row span,td{overflow-wrap:anywhere}table{table-layout:fixed}.work-selection div{min-width:0}.actions label{min-width:0;max-width:100%}input,select,textarea{max-width:100%}header a{white-space:nowrap}
</style>
<style scoped>
.steps{display:flex;list-style:none;padding:0;gap:1.5rem;flex-wrap:wrap;margin:0 0 1rem}.steps li{padding:.45rem 0;border-bottom:2px solid transparent;font-size:.9rem;color:var(--muted,#667085)}.steps .current{border-bottom-color:var(--accent,#7764b0);color:var(--text,inherit);font-weight:650}.stage-actions{position:sticky;bottom:0;z-index:10;display:flex;justify-content:space-between;align-items:center;gap:.7rem;background:var(--surface,#fff);border:0;border-top:1px solid var(--border,rgba(136,136,136,.25));box-shadow:0 -8px 24px rgba(15,23,42,.09);padding:.9rem 1.35rem;border-radius:0 0 1.1rem 1.1rem;margin:1.5rem -1.35rem -1.35rem}.stage-actions.is-modal-open{visibility:hidden;pointer-events:none}.stage-actions span{font-size:.8rem}@media(max-width:600px){.stage-actions{margin:1.25rem -1rem -1rem;padding:.75rem 1rem}}@media(max-width:767.98px){.stage-actions{bottom:var(--mobile-bottom-nav-height,3.55rem)}}.loading-banner{display:flex;align-items:center;gap:.6rem;padding:.65rem .85rem;margin:.6rem 0;border:1px solid #7764b033;border-radius:.65rem;background:rgba(119,100,176,.06);font-size:.84rem}.stage-status-loading{display:inline-flex;align-items:center;gap:.45rem;flex-wrap:wrap}.spinner{display:inline-block;width:.95rem;height:.95rem;flex:none;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;animation:admission-spin .75s linear infinite;opacity:.8}.spinner-on-primary{width:.85rem;height:.85rem;margin-right:.45rem;vertical-align:-.12rem;opacity:.95}@keyframes admission-spin{to{transform:rotate(360deg)}}.all-in-gallery-notice{display:flex;align-items:center;justify-content:space-between;gap:.7rem;flex-wrap:wrap;margin:.55rem 0;padding:.65rem .8rem;border:1px solid #5b7fb844;border-radius:.6rem;background:#5b7fb810;font-size:.82rem}.all-in-gallery-notice button{font-size:.78rem;padding:.32rem .65rem;white-space:nowrap}.recent{font-size:.88rem;margin:.5rem 0 1rem}.recent>summary{font-weight:600;width:fit-content;padding:.35rem 0}.recent[open]{padding:1rem;background:var(--surface,#fff);border:1px solid var(--border,#ddd);border-radius:.85rem}.recent ul{max-height:12rem;overflow:auto}
.folder-gallery-summary{display:flex;flex-wrap:wrap;gap:.45rem;align-items:center;margin:.45rem 0;font-size:.8rem}.folder-gallery-summary span{padding:.18rem .5rem;border-radius:1rem;border:1px solid #8883;background:#8881}.folder-gallery-summary .pill-new{border-color:#2c8a4b55;background:#2c8a4b14;color:#216b3a}.folder-gallery-summary .pill-new.empty{border-color:#8883;background:#8881;color:inherit;opacity:.75}.folder-gallery-summary .pill-existing{opacity:.78}.folder-gallery-summary .pill-title{border-color:#aa773355;background:#eeaa1114;color:#996211}.folder-gallery-summary .pill-similar{border-color:#5b7fb855;background:#5b7fb814;color:#395a8f}
.dir-filter-bar{justify-content:space-between;align-items:center}.dir-status-pills{display:flex;flex-wrap:wrap;gap:.4rem}.dir-status-pills button{font-size:.8rem;padding:.35rem .65rem;border-color:#8883;background:transparent}.dir-status-pills button[aria-pressed=true]{background:#7764b018;border-color:var(--accent,#7764b0);color:var(--accent,#7764b0)}.dir-search{min-width:10rem;flex:1;max-width:18rem;font-size:.82rem;padding:.4rem .65rem}
.dir-status{display:inline-block;margin-left:.45rem;font-size:.72rem;padding:.1rem .4rem;border-radius:.3rem;border:1px solid #8883;vertical-align:middle}.dir-status-new{border-color:#2c8a4b55;background:#2c8a4b14;color:#216b3a}.dir-status-in_gallery_disk{border-color:#8884;background:#8882;opacity:.8}.dir-status-title_exact{border-color:#aa773355;background:#eeaa1116;color:#996211}.dir-status-title_similar{border-color:#5b7fb855;background:#5b7fb814;color:#395a8f}.dir-hint{font-size:.72rem;opacity:.7}
.batch-triage-bar{margin:.65rem 0;padding:.65rem .8rem;border:1px solid #8883;border-radius:.65rem;background:rgba(119,100,176,.05)}.batch-triage-bar .actions{margin:0 0 .3rem}.batch-triage-bar button{font-size:.82rem;padding:.4rem .7rem}.batch-triage-bar .undo-btn{border-color:#aa773355;color:#996211}
.review-row.focused-peer{scroll-margin-top:1rem;border-left:3px solid var(--accent,#7764b0);padding-left:.75rem;background:rgba(119,100,176,.04)}
@media(max-width:460px){.stage-actions{flex-direction:column;align-items:stretch;gap:.4rem}.stage-actions>button{width:100%}}
</style>
