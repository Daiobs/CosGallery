<template>
  <main class="admission-workspace">

    <div class="step-navigation"><ol class="steps" aria-label="入库步骤"><li :class="{current:!collection||editingScope}" :aria-current="!collection||editingScope ? 'step' : undefined"><button data-test="admission-step-select" :disabled="locked||collection?.state!=='draft'||editingScope" @click="editScope">1 选择图集</button></li><li :class="{current:collection?.state==='draft'&&!editingScope}" :aria-current="collection?.state==='draft'&&!editingScope ? 'step' : undefined"><button data-test="admission-step-review" :disabled="busy||!editingScope" title="返回当前预览；目录范围修改需通过下一步重新检查" @click="cancelScopeEdit">2 检查并确认</button></li><li :class="{current:collection&&collection.state!=='draft'}" :aria-current="collection&&collection.state!=='draft' ? 'step' : undefined">3 入库结果</li></ol><div class="toolbar step-tools"><button class="history-toggle" data-test="admission-history-open" aria-haspopup="dialog" aria-controls="admission-history" @click="showHistory=true">入库记录</button><button v-if="collection" data-test="collection-details-open" @click="reviewPanel='details'">批次详情</button><button v-if="collection?.state==='draft'&&!editingScope" data-test="review-help-open" @click="reviewPanel='help'">核对说明</button></div></div>
    <AdmissionErrorNotice :error="error" /><p v-if="notice" role="status">{{ notice }}</p>
    <div v-if="!collection&&attentionCollections.length" class="status-strip" aria-label="待查看的入库批次">
      <strong>已有批次需要查看</strong><button v-for="entry in attentionCollections" :key="entry.id" :disabled="busy" @click="openCollection(entry.id)">{{ entry.batches.map(batch=>batch.creatorName).join('、') }} · {{ stateLabel(entry) }}</button>
    </div>
    <p v-if="pending" class="warning receipt-warning" role="status">执行回执尚未确认。原范围与选择已冻结；请在下方“核对并重试原提交”查看原请求，不能另建任务代替。</p>
    <div v-if="showHistory" class="overlay"><section id="admission-history" class="history dialog" role="dialog" aria-modal="true" aria-label="入库记录" data-test="admission-history-dialog" v-admission-dialog="{ close: () => showHistory = false, locked: false }">
      <div class="heading"><h2>入库记录</h2><button @click="showHistory=false">关闭</button></div><p class="hint">重新打开批次，查看后台进度、结果及中断记录；查看记录不会执行入库。</p><p v-if="recentLoading" role="status">读取入库记录…</p><AdmissionErrorNotice v-else-if="recentError" :error="recentError" /><p v-else-if="recent&&!recent.items.length">尚无多博主批次；单博主历史记录仍在对应博主的本地导入页。</p><p v-else-if="!recent">入库记录尚未读取。</p>
      <ul><li v-for="entry in recent?.items" :key="entry.id"><button :disabled="busy" @click="openCollection(entry.id)"><strong>{{ entry.batches.map(batch=>batch.creatorName).join('、') }}</strong><small>{{ time(entry.createdAt) }} · {{ entry.totals.total }} 目录 · {{ stateLabel(entry) }}</small><small v-if="entry.nextCollectionIds?.length">已有 {{ entry.nextCollectionIds.length }} 份后续预览 · 原记录保留</small><small v-else-if="entry.previousCollectionId">重新检查后的预览</small></button></li></ul>
      <div class="toolbar"><button :disabled="busy||recentLoading" @click="loadRecent(recent?.page??1)">刷新记录</button><button v-if="recent&&recent.page>1" :disabled="recentLoading" @click="loadRecent(recent.page-1)">上一页记录</button><button v-if="recent&&recent.page*recent.pageSize<recent.total" :disabled="recentLoading" @click="loadRecent(recent.page+1)">下一页记录</button></div>
    </section></div>

    <section v-if="!collection||editingScope" class="panel" aria-label="选择博主与目录">
      <div class="heading"><h2>{{ editingScope?'调整本批导入范围':'选择这次要入库的图集' }}</h2><button :disabled="busy||loading||loadingFolderCount>0" @click="refreshScope">重新读取等待区</button></div>
      <p v-if="workspaceOutdated&&workspace&&!loading&&!busy&&!editingScope&&!workspaceReadError" class="hint" role="status" data-test="workspace-outdated">
        入库状态有更新。请先核对当前路径和选择，再点“重新读取等待区”。<span v-if="hasUnsavedWaitingInput()">重新读取会覆盖未保存的路径和未勾选目录的手动博主选择。</span>
      </p>
      <p v-if="editingScope" class="hint">保留原博主和目录选择。整理后新增的目录需手动勾选；下一步生成新预览，原草稿仍在历史记录中。</p>
      <div
        v-if="!editingScope && unpackedReady?.onOtherVolume && unpackedReady.pendingJobCount > 0"
        class="unpacked-ready-banner unpacked-ready-other-volume"
        role="region"
        aria-label="主存储卷刚解包就绪"
        data-test="unpacked-ready-other-volume-banner"
      >
        <div class="unpacked-ready-main">
          <strong>主存储卷上有 {{ unpackedReady.creatorCount }} 位博主 · {{ unpackedReady.pendingJobCount }} 套刚解包完成</strong>
          <span class="hint">解包结果固定输出到主存储卷等待区，切换至主存储卷即可一键核对入库。</span>
        </div>
        <button
          type="button"
          class="primary"
          data-test="unpacked-ready-switch-primary-btn"
          :disabled="busy || loading"
          @click="switchToPrimaryForUnpacked"
        >切换至主卷查看</button>
      </div>
      <div
        v-else-if="!editingScope && unpackedReady && !unpackedReady.onOtherVolume && (unpackedReady.dirCount > 0 || unpackedReady.staleJobCount > 0)"
        class="unpacked-ready-banner"
        role="region"
        aria-label="刚解包就绪的图集"
        data-test="unpacked-ready-banner"
      >
        <div class="unpacked-ready-main">
          <template v-if="unpackedReady.dirCount > 0">
            <strong>发现刚解包完成的 {{ unpackedReady.creatorCount }} 位博主 · {{ unpackedReady.dirCount }} 套新图集</strong>
            <span class="hint">
              {{ unpackedReady.groups.slice(0, 6).map(g => `${g.creatorName}(${g.directories.length})`).join('、') }}{{ unpackedReady.groups.length > 6 ? ' 等' : '' }}
            </span>
          </template>
          <p v-if="unpackedBlockedGroups.length > 0" class="warning unpacked-ready-note" data-test="unpacked-ready-cross-volume-note">
            其中 {{ unpackedBlockedGroups.length }} 位博主已归属其他存储卷（{{ unpackedBlockedGroups.map(g => `${g.creatorName}→${g.owningVolumeName || '其他卷'}`).join('、') }}），一键核对将自动跳过以避免跨卷冲突。
          </p>
          <p v-if="unpackedReadyPlan.skippedDuplicateCreator||unpackedReadyPlan.truncatedCreators||unpackedReadyPlan.truncatedDirs" class="warning unpacked-ready-note" data-test="unpacked-ready-limit">
            本次可核对 {{ unpackedReadyPlan.scopes.length }} 位博主 · {{ unpackedReadyPlan.dirCount }} 套。
            <span v-if="unpackedReadyPlan.skippedDuplicateCreator">同一博主的另 {{ unpackedReadyPlan.skippedDuplicateCreator }} 个父目录需分批核对。</span>
            <span v-if="unpackedReadyPlan.truncatedCreators">另有 {{ unpackedReadyPlan.truncatedCreators }} 位超出单批人数限制。</span>
            <span v-if="unpackedReadyPlan.truncatedDirs">另有 {{ unpackedReadyPlan.truncatedDirs }} 个目录超出单人上限。</span>
          </p>
          <p v-if="chosenFolders.length&&unpackedReadyPlan.dirCount" class="hint unpacked-ready-note">快捷核对仅包含刚解包的目录。如需按手工勾选的范围核对，请使用下方“下一步”。</p>
          <p v-if="unpackedReady.staleJobCount > 0" class="hint unpacked-ready-note" data-test="unpacked-ready-stale-note">
            另有 {{ unpackedReady.staleJobCount }} 条历史解包记录对应目录已不在当前等待区或落盘证明已失效（可能已移动、手工入库或清理），已自动忽略。
            <button
              v-if="unpackedReady.staleJobIds?.length"
              type="button"
              class="link-btn"
              data-test="dismiss-stale-unpacked-btn"
              :disabled="busy || loading || loadingFolderCount > 0"
              @click="dismissStaleUnpackedReadyJobs"
            >一键归档失效记录 ({{ unpackedReady.staleJobIds.length }})</button>
          </p>
        </div>
        <button
          v-if="unpackedReady.dirCount > 0"
          type="button"
          class="primary"
          data-test="unpacked-ready-preview-btn"
          :disabled="busy || loading || !!activeVolumeDisabledReason || !unpackedReadyPlan.scopes.length"
          @click="selectAndPreviewUnpackedReady"
        >
          <span v-if="previewing" class="spinner spinner-on-primary" aria-hidden="true" />
          {{ previewing ? '正在生成核对草稿…' : `一键选中并进入核对 (${unpackedReadyPlan.dirCount} 套) →` }}
        </button>
      </div>
      <section class="settings" aria-label="等待区设置与目录规则">
        <div v-if="availableVolumes.length" class="toolbar" data-test="admission-volume-selector">
          <label>目标存储卷
            <select v-model.number="selectedVolumeId" :disabled="busy" data-test="admission-target-volume-select" @change="onTargetVolumeChange">
              <option v-for="vol in availableVolumes" :key="vol.id" :value="vol.id">
                {{ vol.displayName }}{{ !vol.online ? ' · 离线' : !(vol.localAdmissionReady ?? vol.canDirectWebIngest) ? ' · 仅扫描/浏览' : vol.isDefaultIngestTarget ? ' · 默认入库卷' : '' }}
              </option>
            </select>
          </label>
        </div>
        <p v-if="activeVolumeDisabledReason" class="warning" role="status" data-test="admission-volume-disabled-hint">{{ activeVolumeDisabledReason }}</p>
        <details class="waiting-settings-details" :open="waitingRootDetailsOpen" data-test="waiting-root-details" @toggle="onWaitingRootDetailsToggle">
          <summary class="waiting-settings-summary" data-test="waiting-root-summary">
            <span>等待区路径：<code>{{ waitingRoot || '未配置' }}</code></span>
            <span v-if="workspace&&!loading&&!workspaceReadError" class="hint"> · 已读取 {{ workspace.items.length }} 个博主目录</span>
            <span class="waiting-settings-toggle-hint">修改路径与规则</span>
          </summary>
          <form @submit.prevent="saveSettings"><label>已解压等待区<input v-model="waitingRoot" :disabled="busy||loading||!!waitingRootSaveDisabledReason" required data-test="admission-waiting-root-input" /></label><button :disabled="busy||loading||!!waitingRootSaveDisabledReason" data-test="admission-save-waiting-root">保存等待区</button></form>
          <p v-if="waitingRootSaveDisabledReason" class="warning" role="status" data-test="admission-waiting-save-disabled">{{ waitingRootSaveDisabledReason }}</p>
          <dl v-if="workspace?.galleryRoot"><dt>正式图库</dt><dd>{{ workspace.galleryRoot }}</dd></dl>
          <p class="hint">本页只接纳已解压的分套目录；未解压压缩包请先在「转存与解包」安全解包。保留原目录名与内部结构，复杂合集先整理边界，不自动拆分或合并。</p>
        </details>
      </section>
      <template v-if="workspace && workspace.items.length > 1">
        <input v-model="filter" class="filter" type="search" placeholder="筛选等待区名称或已匹配博主" aria-label="筛选等待区博主" />
        <div v-if="hasWorkspaceGallerySummary||unmatchedCreatorCount>0||chosenFolders.length" class="creator-filter-pills" role="group" aria-label="按图库状态筛选等待区博主">
          <button type="button" data-test="creator-filter-all" :aria-pressed="creatorFilter==='all'" @click="creatorFilter='all'">全部 <span>{{ workspace.items.length }}</span></button>
          <button v-if="chosenFolders.length" type="button" data-test="creator-filter-selected" :aria-pressed="creatorFilter==='selected'" @click="showSelectedFolders">已选 <span>{{ chosenFolders.length }}</span></button>
          <button v-if="hasWorkspaceGallerySummary" type="button" data-test="creator-filter-has_new" :aria-pressed="creatorFilter==='has_new'" @click="creatorFilter='has_new'">有未在图库目录 <span>{{ hasNewCreatorCount }}</span></button>
          <button v-if="unmatchedCreatorCount>0" type="button" data-test="creator-filter-unmatched" :aria-pressed="creatorFilter==='unmatched'" @click="creatorFilter='unmatched'">未匹配身份 <span>{{ unmatchedCreatorCount }}</span></button>
        </div>
        <div class="toolbar"><button data-test="select-matched-creators" :disabled="busy||loading" @click="selectCreators(false)">选择筛选中身份已明确的博主</button><button v-if="hasWorkspaceGallerySummary" type="button" data-test="select-new-only-creators" :disabled="busy||loading" @click="selectCreators(true)">仅选未在图库的新目录</button><span class="hint">筛选保留已选项。默认仅勾选未见目录。标题命中或相近的目录请核对后手动勾选。</span></div>
      </template>
      <div v-if="loading" class="loading-banner" role="status" data-test="workspace-loading"><span class="spinner" aria-hidden="true" /><span>正在读取等待区…（校验目录并匹配博主与图库状态）</span></div>
      <div v-if="loading&&!workspace?.items.length" class="skeleton-list" aria-hidden="true"><div class="skeleton-card" /><div class="skeleton-card" /><div class="skeleton-card" /></div>
      <p v-else-if="!loading&&workspaceReadError" class="error">等待区读取失败，不能按空目录处理。请核对路径设置后重新读取。</p><p v-else-if="!loading&&workspace&&!workspace.items.length" class="empty-state">等待区目前没有可列出的博主目录。请先在上述目录中按“博主 / 每套图集”放好并解压文件，再点击“重新读取等待区”。</p><p v-else-if="!loading&&workspace&&!visibleFolders.length">没有符合当前筛选的目录；清空筛选可查看全部等待区。</p>
      <article v-for="folder in visibleFolders" :key="folder.name" class="folder" :data-folder="folder.name">
        <div class="heading"><label class="check folder-name"><input type="checkbox" :checked="choices[folder.name]?.selected" :disabled="busy||!folder.selectable||!choices[folder.name]?.creator||(!choices[folder.name]?.selected&&!!creatorVolumeMismatchReason(choices[folder.name]?.creator))" @change="toggleFolder(folder.name,($event.target as HTMLInputElement).checked)" /><strong>{{ folder.name }}</strong></label><span class="identity">{{ choices[folder.name]?.creator?.name||'需选择规范博主' }}<template v-if="choices[folder.name]?.creator?.owningVolumeName"> · 归属卷：{{ choices[folder.name].creator!.owningVolumeName }}</template></span></div>
        <div v-if="!choices[folder.name]?.selected && folder.gallerySummary" class="folder-gallery-summary" data-test="folder-gallery-summary">
          <span>共 {{ folder.gallerySummary.totalSubdirs }} 套目录</span>
          <span class="pill-new" :class="{empty:folder.gallerySummary.likelyNewCount===0}">未见约 {{ folder.gallerySummary.likelyNewCount }}</span>
          <span v-if="folder.gallerySummary.existingDirCount>0" class="pill-existing">图库已有 {{ folder.gallerySummary.existingDirCount }}</span>
          <span v-if="folder.gallerySummary.titleMatchCount>0" class="pill-title">标题命中 {{ folder.gallerySummary.titleMatchCount }}</span>
        </div>
        <p v-else-if="!choices[folder.name]?.selected && folder.subdirCount!=null" class="hint" data-test="folder-subdir-count">等待区共 {{ folder.subdirCount }} 个直接子目录（确认博主后可感知图库状态）</p>
        <p v-if="creatorVolumeMismatchReason(choices[folder.name]?.creator)" class="warning" data-test="admission-creator-cross-volume-hint">{{ creatorVolumeMismatchReason(choices[folder.name]?.creator) }}</p>
        <p v-if="choices[folder.name]?.creator?.owningVolumeCanDirectWebIngest===false" class="warning" data-test="admission-creator-volume-disabled">{{ choices[folder.name].creator!.owningVolumeDisabledReason||'当前支持扫描/浏览/手工搬盘，暂不支持网页直连入库（配置同盘暂存目录后启用）' }}</p>
        <p v-if="folder.reason" class="warning">{{ folder.reason }}</p>
        <p class="hint">{{ folder.matches.length===1?(folder.matches[0].matchKind==='alias'?'已登记别名匹配':'规范名称匹配'):folder.matches.length>1?'多个身份候选，需明确选择':'未自动对应，不会创建新博主' }}</p>
        <details :open="!choices[folder.name]?.creator"><summary>{{ choices[folder.name]?.creator?'调整博主身份':'选择博主后才能加入本批' }}</summary><div class="toolbar"><button v-for="match in folder.matches" :key="match.creatorId" type="button" :disabled="busy" @click="selectMatchedCreator(folder.name,match)">{{ match.creatorName }} · {{ match.matchedName }}<template v-if="match.owningVolumeName">（{{ match.owningVolumeName }}）</template></button></div><AdmissionCreatorPicker @select="setCreator(folder.name,$event)" /></details>
        <p v-if="!choices[folder.name]?.selected" class="hint">作品范围尚未读取；勾选本行后按需列出目录。</p>
        <template v-if="choices[folder.name]?.selected">
          <div v-if="choices[folder.name].loading" class="folder-loading-box" role="status" data-test="folder-dirs-loading"><span class="spinner" aria-hidden="true" /><span>正在读取本博主作品目录并比对图库状态…</span></div>
          <template v-else>
            <AdmissionErrorNotice :error="choices[folder.name].error" />
            <div v-if="choices[folder.name].error&&!choices[folder.name].available.length" class="toolbar">
              <button type="button" data-test="folder-retry-dirs" :disabled="busy" @click="retryFolder(folder.name)">重试读取目录</button>
              <button type="button" data-test="folder-uncheck-creator" :disabled="busy" @click="toggleFolder(folder.name,false)">取消勾选此博主</button>
            </div>
            <template v-else>
              <p v-if="choices[folder.name].directories.length>MAX_DIRECTORIES_PER_CREATOR" class="warning" data-test="admission-folder-over-limit">已选 {{ choices[folder.name].directories.length }} 个作品目录，超过单博主单批上限（{{ MAX_DIRECTORIES_PER_CREATOR }} 个），请分批勾选。</p>
              <div v-if="isAllInGalleryFolder(folder.name)&&choices[folder.name].directories.length===0" class="all-in-gallery-notice" role="status" data-test="folder-all-in-gallery-notice">
                <span>可选的 {{ selectableFolderDirectories(folder.name).length }} 个目录均已在正式图库存在同名目录，默认跳过。</span>
                <div class="notice-actions">
                  <button type="button" data-test="folder-force-select-all" :disabled="busy" @click="selectFolderDirectories(folder.name,true)">全选全部强制检查 ({{ selectableFolderDirectories(folder.name).length }})</button>
                  <button type="button" data-test="folder-uncheck-creator" :disabled="busy" @click="toggleFolder(folder.name,false)">取消勾选此博主</button>
                </div>
              </div>
              <div class="scope-bar" data-test="folder-scope-bar">
                <div class="scope-bar-main">
                  <strong>作品范围 · {{ choices[folder.name].directories.length }} / {{ choices[folder.name].available.length }} 个目录已选</strong>
                  <span v-if="hasDirectoryGalleryStatus(folder.name)" class="scope-breakdown">未见 {{ countDirStatus(folder.name,'new') }} · 标题待核对 {{ countDirStatus(folder.name,'title_match') }} · 图库已有 {{ countDirStatus(folder.name,'in_gallery_disk') }}</span>
                </div>
                <div v-if="!choices[folder.name].scopeExpanded && hasInGalleryDirectories(folder.name) && !isAllInGalleryFolder(folder.name)" class="scope-bar-actions">
                  <button v-if="nonGalleryAdmissionDirSelection(choices[folder.name].available).length>1" type="button" class="scope-quick-btn" data-test="quick-select-non-gallery" :aria-pressed="isNonGallerySelected(folder.name)" :disabled="busy" @click="selectFolderNotInGallery(folder.name)">仅选未见和标题候选</button>
                  <button type="button" class="scope-quick-btn" data-test="quick-select-all" :aria-pressed="allSelected(folder.name)" :disabled="busy" @click="selectFolderDirectories(folder.name,true)">选本博主全部 {{ selectableFolderDirectories(folder.name).length }} 个</button>
                </div>
              </div>
              <details class="scope-details" :open="choices[folder.name].scopeExpanded" @toggle="onScopeDetailsToggle(folder.name,$event)"><summary data-test="folder-scope-summary" @click.prevent="toggleScopeDetails(folder.name)">{{ choices[folder.name].scopeExpanded ? '收起作品目录列表' : '展开调整作品目录' }}</summary>
                <template v-if="choices[folder.name].scopeExpanded || choices[folder.name].available.length <= 8">
                <div class="toolbar">
                  <button v-if="dirRanges[folder.name].hidden && dirRanges[folder.name].selectable.length>1" type="button" data-test="folder-select-visible" :disabled="busy" @click="selectVisibleDirectories(folder.name)">加选可见 {{ dirRanges[folder.name].selectable.length }} 个</button>
                  <label v-if="!(isAllInGalleryFolder(folder.name)&&!choices[folder.name].directories.length)" class="check" data-test="folder-select-all"><input type="checkbox" :checked="allSelected(folder.name)" :disabled="busy||choices[folder.name].loading" @change="selectFolderDirectories(folder.name,($event.target as HTMLInputElement).checked)" />全选 {{ selectableFolderDirectories(folder.name).length }} 个<template v-if="dirRanges[folder.name].hidden">（含隐藏 {{ dirRanges[folder.name].hidden }} 个）</template></label>
                  <button v-if="hasInGalleryDirectories(folder.name)&&nonGalleryAdmissionDirSelection(choices[folder.name].available).length>1" type="button" data-test="select-not-in-gallery" :disabled="busy||choices[folder.name].loading" @click="selectFolderNotInGallery(folder.name)">仅选未见和标题候选</button>
                  <button v-if="hasGalleryMatchDirectories(folder.name)" type="button" data-test="select-strict-new" title="跳过正式图库已有目录与标题精确命中项；保留未见与标题相近目录供下一步人工比对，避免漏收新作" :disabled="busy||choices[folder.name].loading" @click="selectFolderStrictNew(folder.name)">跳过图库已有与精确命中</button>
                  <span v-if="dirRanges[folder.name].hiddenSelected">含隐藏已选 {{ dirRanges[folder.name].hiddenSelected }} 个</span>
                </div>
                <div v-if="hasDirectoryGalleryStatus(folder.name)||choices[folder.name].available.length>8" class="toolbar dir-filter-bar">
                  <div v-if="hasDirectoryGalleryStatus(folder.name)" class="dir-status-pills" role="group" aria-label="按图库状态筛选作品目录">
                    <button v-if="hasInGalleryDirectories(folder.name)" type="button" data-test="dir-filter-attention" :aria-pressed="choices[folder.name].dirStatusFilter==='attention'" @click="choices[folder.name].dirStatusFilter='attention'">待关注 ({{ countDirStatus(folder.name,'attention') }})</button>
                    <button type="button" data-test="dir-filter-all" :aria-pressed="choices[folder.name].dirStatusFilter==='all'" @click="choices[folder.name].dirStatusFilter='all'">全部 ({{ choices[folder.name].available.length }})</button>
                    <button v-if="countDirStatus(folder.name,'new') || !countDirStatus(folder.name,'title_match')" type="button" data-test="dir-filter-new" :aria-pressed="choices[folder.name].dirStatusFilter==='new'" @click="choices[folder.name].dirStatusFilter='new'">未见 ({{ countDirStatus(folder.name,'new') }})</button>
                    <button v-if="countDirStatus(folder.name,'title_match') && (!hasInGalleryDirectories(folder.name) || countDirStatus(folder.name,'new'))" type="button" data-test="dir-filter-title_match" :aria-pressed="choices[folder.name].dirStatusFilter==='title_match'" @click="choices[folder.name].dirStatusFilter='title_match'">标题命中/相近 ({{ countDirStatus(folder.name,'title_match') }})</button>
                    <button v-if="hasInGalleryDirectories(folder.name)" type="button" data-test="dir-filter-in_gallery_disk" :aria-pressed="choices[folder.name].dirStatusFilter==='in_gallery_disk'" @click="choices[folder.name].dirStatusFilter='in_gallery_disk'">图库已有 ({{ countDirStatus(folder.name,'in_gallery_disk') }})</button>
                  </div>
                  <input v-model="choices[folder.name].dirSearch" type="search" class="dir-search" aria-label="筛选本博主作品目录" placeholder="筛选本博主目录名" />
                </div>
                <div class="directory-grid" data-test="folder-directory-grid">
                  <label v-for="directory in dirRanges[folder.name].visible" :key="directory.name" class="check" :class="{'dir-item-in-gallery':directory.galleryStatus==='in_gallery_disk'}"><input v-model="choices[folder.name].directories" type="checkbox" :value="directory.name" :disabled="busy||(!directory.selectable&&!choices[folder.name].directories.includes(directory.name))" /><span>{{ directory.name }}<span v-if="directory.galleryStatus" class="dir-status" :class="`dir-status-${directory.galleryStatus}`" :data-test="`dir-status-${directory.galleryStatus}`" :title="directory.galleryHint">{{ admissionDirectoryStatusLabels[directory.galleryStatus] }}</span><small v-if="directory.reason">{{ directory.reason }}</small></span></label>
                  <p v-if="!dirRanges[folder.name].visible.length" class="dir-empty-filter">当前筛选下没有目录。<button type="button" class="link-btn" @click="choices[folder.name].dirStatusFilter='all';choices[folder.name].dirSearch=''">查看全部 {{ choices[folder.name].available.length }} 个目录</button></p>
                </div>
                </template>
              </details>
            </template>
            <AdmissionSourcePicker v-if="choices[folder.name].creator" v-model="choices[folder.name].sourceEvidenceId" :creator-id="choices[folder.name].creator!.id" :disabled="busy||loading" />
          </template>
        </template>
      </article>
      <div v-if="workspace?.items.length||chosenFolders.length" class="stage-actions" :class="{'is-modal-open':anyModalOpen,'no-selection':!chosenFolders.length}">
        <div>
          <strong v-if="selectionProgress" role="status" class="stage-status-loading" data-test="folder-batch-progress"><span class="spinner" aria-hidden="true" />已读取 {{ selectionProgress.done }} / {{ selectionProgress.total }} 位博主 · 已选 {{ directoryCount }} 个目录</strong>
          <strong v-else-if="loadingFolderCount>0" class="stage-status-loading" data-test="stage-loading-folders"><span class="spinner" aria-hidden="true" />正在读取 {{ loadingFolderCount }} 位博主的作品目录…<template v-if="directoryCount>0">（已就绪 {{ directoryCount }} 个目录）</template></strong>
          <strong v-else>将检查 {{ chosenFolders.length }} 位博主 · {{ directoryCount }} 个目录</strong>
          <button v-if="hiddenSelectionCount>0" type="button" class="link-btn" data-test="show-selected-folders" @click="showSelectedFolders">另有 {{ hiddenSelectionCount }} 位已选博主在筛选外，查看全部已选</button>
          <p v-if="previewing" class="hint stage-status-loading" role="status" data-test="stage-previewing-hint"><span class="spinner" aria-hidden="true" />正在盘点所选图集并生成预览草稿（大目录可能需要数秒，不执行入库）…</p>
          <p v-else class="hint">复制或解压完成后继续。此步只保存预览草稿，确认后才入库。</p>
          <p v-if="previewBlockReason" id="collection-preview-reason" class="action-reason" role="status">{{ previewBlockReason }}</p>
        </div>
        <div class="toolbar"><button class="primary" data-test="collection-preview" :disabled="busy||loading||!directoryCount||!!scopeError" aria-describedby="collection-preview-reason" @click="preview"><span v-if="previewing" class="spinner spinner-on-primary" aria-hidden="true" />{{ previewing?'正在检查所选图集…':'下一步：检查所选图集' }}</button></div>
      </div>
    </section>

    <template v-if="collection&&!editingScope">
      <section class="panel overview" :class="{'draft-overview':collection.state==='draft'}"><div class="heading"><h2>{{ stateLabel(collection) }}</h2><span v-if="collection.state==='draft'" class="draft-scope">{{ collection.totals.creators }} 位博主 · {{ collection.totals.total }} 个目录</span><div class="toolbar"><button v-if="collection.state==='draft'" data-test="collection-repreview" :disabled="locked" @click="repreviewFiles">重新读取并核对</button><button v-else :disabled="busy||itemsLoading||refreshing" @click="refreshCollection()">更新进度</button><button v-if="!active&&collection.state!=='draft'" :disabled="busy" @click="startNew">新建批次</button></div></div><p v-if="collection.state!=='draft'" data-test="admission-execution-totals">{{ collection.totals.creators }} 位博主 · {{ collection.totals.total }} 个目录 · {{ admissionExecutionSummary(collection.totals, allEntries.map(entry=>entry.item)) }}</p><AdmissionCurrentTotals v-if="collection.state!=='draft'||collection.currentTotals?.completedLater||collection.currentTotals?.unresolved" :totals="collection.currentTotals" /><button v-if="hasLaterCompletion&&collection.state==='draft'" class="toolbar" data-test="view-later-completed" @click="reviewFilter='completed_later';activeBatchId='all';group='all';issueFilter='all';reviewSearch='';page=1">查看后续已完成项目</button><p v-if="collection.finalizing" role="status" data-test="collection-finalizing">图集已入库，正在核对原包与空目录的处理结果。</p><p v-else-if="active" role="status">后台按博主串行处理。关闭页面不取消；进度自动更新，不会自动运行其他历史任务。</p><p v-if="queueNotice" role="status" data-test="admission-queue-notice">{{ queueNotice }}</p><AdmissionErrorNotice :error="collection.error" :message="collection.errorMessage" /><div v-if="collection.previousCollectionId||collection.nextCollectionIds?.length" class="toolbar lineage"><button v-if="collection.previousCollectionId" :disabled="busy" @click="openCollection(collection.previousCollectionId)">查看上次预览</button><button v-for="id in collection.nextCollectionIds" :key="id" :disabled="busy" @click="openCollection(id)">查看后续预览 · {{ id.slice(0,8) }}</button><span v-if="collection.nextCollectionIds?.length" class="hint">当前为旧预览；后续预览保留在历史中，不会自动执行。</span></div></section>

      <div v-if="detailsError||progressError" class="status-strip" role="alert" data-test="collection-sync-error">
        <span>{{ detailsError || progressError }}{{ pollFailures>=3?'自动更新已暂停。':active||detailsError?'稍后自动重试。':'' }}</span>
        <button type="button" :disabled="busy||itemsLoading||refreshing" @click="refreshCollection(!!detailsError)">重新读取进度</button>
      </div>
      <section v-if="collection.directoryRefresh" class="panel directory-refresh" data-test="directory-refresh">
        <h3>本次目录变化 · 新增 {{ collection.directoryRefresh.added.length }} 个 · 移出 {{ collection.directoryRefresh.removed.length }} 个</h3>
        <p class="hint">重新读取本批已选博主的父目录；“移出”仅表示不再纳入这份新预览，不会删除文件，旧草稿仍保留。新增目录不继承旧合集的作品身份或广告批准，需核对本次选择后确认执行。</p>
        <ul><li v-for="entry in collection.directoryRefresh.added" :key="`add:${entry.creatorId}:${entry.parent}:${entry.name}`">新增：{{ entry.parent }} / {{ entry.name }}</li><li v-for="entry in collection.directoryRefresh.removed" :key="`remove:${entry.creatorId}:${entry.parent}:${entry.name}`">移出：{{ entry.parent }} / {{ entry.name }}</li></ul>
        <p v-for="(warning,index) in collection.directoryRefresh.warnings" :key="index" class="warning">{{ warning }}</p>
      </section>

      <section v-if="collection.state==='draft'&&collection.totals.total===0" class="panel empty-state" data-test="collection-empty" aria-label="已无待入库目录">
        <h2>已无待入库目录</h2>
        <p>本次重新核对的范围内已没有作品目录，无需确认入库。移出目录及原草稿保留在入库记录中，不代表这些目录已执行入库。</p>
        <p class="hint">如需导入其他图集，可通过“1 选择图集”调整范围；在原博主目录放回或新增作品后，可点击“重新读取并核对”。</p>
      </section>
      <section v-else-if="collection.state==='draft'" class="panel review-panel" aria-label="多博主集中核对">
        <div class="heading"><div><h2>核对本批图集</h2><p class="hint">未发现候选且无目录问题的作品已预选，但不证明从未收录；直接在下方查看目录边界并选择处理方式。需要判断的图集可先暂缓，不影响其余作品入库。</p></div><button data-test="review-ads-open" @click="reviewPanel='ads'">广告附件 · 已选 {{ adsCount }} 项</button></div>

        <section v-if="scopeReviewRows.length&&!pending" class="scope-review warning" aria-label="确认本批目录范围" data-test="scope-review">
          <h3>有 {{ scopeReviewRows.length }} 个目录需要确认属于本批</h3>
          <p>这是范围待确认，不代表文件冲突。旧预览没有记录完整父目录范围，请集中确认以下新发现目录是否属于本次入库。</p>
          <p>{{ scopeReviewSafeCount }} 个未发现候选的目录可预选 · {{ scopeReviewRows.length-scopeReviewSafeCount }} 个仍需判断作品身份或目录边界。</p>
          <section v-for="entry in scopeReviewGroups" :key="entry.id"><h4>{{ entry.creatorName }} · {{ entry.rows.length }} 个候选目录</h4><ul><li v-for="row in entry.rows" :key="row.item.key">{{ entry.parent }} / {{ row.item.sourceRelativePath }}</li></ul></section>
          <p>不属于本批的目录请先逐项改为跳过；暂不决定的项目可点“本项保留暂缓”。下方按钮只确认仍待核对的范围并更新未提交选择，不执行入库；已作出的人工决定保持。</p>
          <button data-test="scope-review-confirm" :disabled="locked" @click="confirmScopeReview">确认这些目录属于本批，并预选未发现候选的作品</button>
        </section>
        <div class="review-statuses" role="group" aria-label="按处理状态筛选">
          <button v-for="status in reviewStatuses" :key="status.value" :data-test="`review-status-${status.value}`" :aria-pressed="reviewFilter===status.value" @click="reviewFilter=status.value">{{ status.label }} <span>{{ itemsLoading?'…':status.count }}</span></button>
        </div>
        <div ref="peerScope"><div class="toolbar review-filters"><label>博主<select v-model="activeBatchId" data-test="review-creator"><option value="all">全部博主</option><option v-for="entry in collection.batches" :key="entry.id" :value="entry.id">{{ entry.creatorName }} · {{ pendingFor(entry.id) }} 待处理</option></select></label><label>目录类型<select v-model="group"><option value="all">全部目录</option><option v-for="(name,key) in admissionGroups" :key="key" :value="key">{{ name }}</option></select></label><label>核对原因<select v-model="issueFilter" data-test="review-issue-filter"><option v-for="(label,key) in admissionReviewIssueFilterLabels" :key="key" :value="key">{{ label }}</option></select></label><label>排序<select v-model="sortMode" data-test="review-sort-mode"><option v-for="(label,key) in admissionReviewSortLabels" :key="key" :value="key">{{ label }}</option></select></label><label>每页<select v-model.number="pageSize" data-test="review-page-size"><option :value="20">20 项</option><option :value="50">50 项</option><option :value="100">100 项</option></select></label><input v-model="reviewSearch" type="search" aria-label="搜索本批作品或博主" placeholder="搜索作品、原目录或博主" /></div>
          <div v-if="!locked&&showBatchTriageBar" class="batch-triage-bar" data-test="batch-triage-bar" aria-label="人工批量草稿处置">
            <div class="toolbar">
              <button v-if="skipConflictCount>0" type="button" data-test="batch-skip-conflicts" @click="runBatchSkipConflicts">跳过目标路径冲突 ({{ skipConflictCount }})</button>
              <button v-if="skipExactCount>0" type="button" data-test="batch-skip-exact" @click="runBatchSkipExact">跳过精确命中候选 ({{ skipExactCount }})</button>
              <button v-if="resolveDuplicateClusterCount>0" type="button" data-test="batch-resolve-duplicates" @click="openBatchResolveDuplicatesConfirm">同清单重复保留首项 ({{ resolveDuplicateClusterCount }} 组)</button>
              <button v-if="acceptCleanStructureCount>0" type="button" data-test="batch-accept-structure" @click="runBatchAcceptStructure">整套接纳纯结构提示 ({{ acceptCleanStructureCount }})</button>
              <button v-if="undoStack.length>0" type="button" class="undo-btn" data-test="undo-batch-op" @click="undoLastBatchOp">撤销：{{ undoStack[undoStack.length-1]?.label }}</button>
            </div>
            <small class="hint">跨页处理{{ activeBatchId==='all'?'全部已选博主':'当前博主' }}的符合项。共 {{ creatorScopedTriageRows.length }} 个目录，含筛选外 {{ creatorScopedTriageRows.length-filteredReviewEntries.length }} 个。仅更新草稿，可撤销。</small>
          </div>
          <p v-if="itemsLoading" role="status">读取目录摘要…</p>
          <p v-if="!itemsLoading&&!filteredReviewEntries.length" role="status">{{ reviewFilter==='pending'?(hasLaterCompletion?'当前筛选没有待处理项；后续已完成项目可通过上方入口查看，原历史不会再次执行。':'当前范围没有待处理项，可查看已选入库作品后统一确认。'):'没有符合筛选的目录。' }}</p>
          <article v-for="row in visibleReviewEntries" :key="`${row.context.batch.id}:${row.item.key}`" class="review-row" tabindex="-1" :class="{'focused-peer':focusedItemKey===`${row.context.batch.id}:${row.item.key}`}" :data-item-key="row.item.key">
            <div class="heading"><strong>{{ row.context.batch.creatorName }}</strong><span class="hint">{{ isAdmissionCompletedLater(row.item)?'后续已完成':admissionActionLabels[row.context.actions[row.item.key].action] }}</span></div>
            <AdmissionItemEditor v-model="row.context.actions[row.item.key]" :item="row.item" :creator-id="row.context.batch.creatorId" :batch-id="row.context.batch.id" :peers="entriesFor(row.context)" :selected-work="admissionWorkTarget(row.item,row.context.actions[row.item.key],row.context.works[row.item.key])?.work" :locked="locked" :accept-existing-version="acceptsExistingVersion(row.context.batch.id)" :recycle-ads="recyclesAds(row.context.batch.id)" @select-work="row.context.works[row.item.key]=$event" @change="changeReviewItem(row)" @keep-skip-peers="handleKeepSkipPeers(row)" @focus-peer="handleFocusPeer(row.context.batch.id,$event)" />
          </article>
          <div class="pagination"><button :disabled="page<=1" @click="page--">上一页目录</button><span>第 {{ page }} / {{ Math.max(1,Math.ceil(filteredReviewEntries.length/pageSize)) }} 页 · {{ filteredReviewEntries.length }} 目录</span><button :disabled="page*pageSize>=filteredReviewEntries.length" @click="page++">下一页目录</button></div>
        </div>

        <div class="stage-actions" :class="{'is-modal-open':anyModalOpen}"><div><strong>{{ itemsLoading?'读取中':selectedCount }} 接纳 · {{ itemsLoading?'读取中':skippedCount }} 跳过 · {{ itemsLoading?'读取中':deferredCount }} 暂缓</strong><p v-if="confirmationBlockReason" id="collection-confirm-reason" class="action-reason" role="status">{{ confirmationBlockReason }}</p></div><button class="primary" data-test="collection-confirm" :disabled="busy||itemsLoading||!allEntries.length||hasLaterCompletion" aria-describedby="collection-confirm-reason" @click="showConfirm=true">{{ pending?'核对并重试原提交':'确认入库…' }}</button></div>
      </section>

      <section v-else class="panel" aria-label="多博主后台结果">
        <div class="heading"><h2>{{ active?'本批正在后台入库':'本批入库结果' }}</h2><button v-if="allEntries.some(entry=>['completed','skipped','skip'].includes(entry.item.state))" @click="showCompletedResults=!showCompletedResults">{{ showCompletedResults?'收起已完成项目':'查看已完成与跳过项目' }}</button></div>
        <p v-if="active" class="hint">查看当前博主及实际文件阶段即可；离开页面不会取消任务。</p><p v-else class="hint">需要判断的项目直接列在下面；普通已完成项目可按需展开。原状态与后续完成分别保留。</p>
        <article v-for="entry in collection.batches" :key="entry.id" class="result">
          <div class="heading"><h3>{{ entry.creatorName }}</h3><span>{{ batchStateLabel(entry) }}</span></div>
          <p data-test="admission-batch-execution-totals">{{ admissionExecutionSummary(entry.totals, contexts[entry.id]?.items) }}</p><AdmissionCurrentTotals :totals="entry.currentTotals" />
          <RouterLink v-if="entry.totals.completed" class="primary gallery-link" :to="{name:'canonical-creator',params:{creatorId:entry.creatorId}}">查看本博主图库</RouterLink>
          <AdmissionErrorNotice :error="entry.error" :message="entry.errorMessage"><AdmissionBlockingBatchLink :batch="entry" /></AdmissionErrorNotice>
          <details v-if="contexts[entry.id]" :open="resultItems(entry.id).length>0"><summary>目录明细与处理入口 · {{ resultItems(entry.id).length }} 项当前展开范围</summary>
            <ul><li v-for="item in resultItems(entry.id)" :key="item.key">
              <strong>{{ item.sourceRelativePath }}</strong><span>{{ isAdmissionCompletedLater(item)?'原状态：':'' }}{{ admissionItemPhase(item) }}</span>
              <AdmissionCurrentDisposition :disposition="item.currentDisposition" :creator-id="entry.creatorId" /><AdmissionErrorNotice :error="item.lastError" :message="item.errorMessage" :issue="item.executionIssue" />
              <RouterLink v-if="!isAdmissionCompletedLater(item)&&item.postId" :to="{name:'canonical-work-gallery',params:{creatorId:entry.creatorId,postId:item.postId}}">查看图集</RouterLink>
              <RouterLink v-if="!isAdmissionCompletedLater(item)&&!active&&!itemsLoading&&entry.planId&&item.nextAction==='review_files'" :to="{name:'local-review',query:{kind:'admission',planId:entry.planId,itemKey:item.key,creatorId:entry.creatorId,collection:collection.id}}">核对文件处置</RouterLink>
              <p v-if="!isAdmissionCompletedLater(item)&&!active&&item.nextActionReason" class="hint">{{ item.nextActionReason }}</p>
              <p v-if="!hasLaterCompletion&&item.nextAction==='resume_plan'&&!active" class="hint">处理原因后，使用下方“核对后重试原计划”沿原检查点继续。</p>
            </li></ul>
          </details>
        </article>
        <div v-if="!active&&!resultsPending&&['partial','interrupted'].includes(collection.state)" class="stage-actions" :class="{'is-modal-open':anyModalOpen}"><div><p>{{ hasLaterCompletion?'已有后续完成证据，原集合不能再次继续；其他范围请独立核对。':'先处理上方具体原因，再继续原集合未完成项；已完成的博主不会重跑。' }}</p><p class="hint">尚未移动但源文件已变化的目录，使用“新建批次”按新范围预览，不能修改或重放原确认计划。已经移动的项目按原检查点处理，使用精确审核恢复；两种入口不能互相替代。</p></div><button v-if="!hasLaterCompletion" class="primary" :disabled="busy||refreshing" @click="showResume=true">核对后重试原计划</button></div>
      </section>
      <section v-if="!active&&!resultsPending&&collection.state!=='draft'" class="panel" aria-label="本批剩余项与目录收尾">
        <div v-if="upstreamFulfillmentSummary" class="upstream-fulfillment-receipt" role="status" data-test="upstream-fulfillment-receipt">
          <strong>追更闭环回执</strong>
          <span>
            <template v-if="upstreamFulfillmentSummary.totalCompleted > 0">
              本批已完成 {{ upstreamFulfillmentSummary.totalCompleted }} 套来自「{{ upstreamFulfillmentSummary.sources.join(' / ') }}」的解包图集<template v-if="upstreamFulfillmentSummary.fulfilledEntryCount > 0">，已自动核销 {{ upstreamFulfillmentSummary.fulfilledEntryCount }} 条追更雷达缺口</template><template v-if="upstreamFulfillmentSummary.unfulfilledEntryCount > 0">，{{ upstreamFulfillmentSummary.fulfilledEntryCount > 0 ? '另有' : '其中' }} {{ upstreamFulfillmentSummary.unfulfilledEntryCount }} 套暂未自动核销雷达（可能存在活跃来源下载任务、撤销绑定、跨作品绑定冲突或待人工核对）</template>；{{ upstreamFulfillmentSummary.cleanupSummaryText }}。
            </template>
            <template v-if="upstreamFulfillmentSummary.strippedOriginCount > 0">
              <template v-if="upstreamFulfillmentSummary.totalCompleted > 0"> </template>另有 {{ upstreamFulfillmentSummary.strippedOriginCount }} 套因目录落盘证明不匹配或存在同名解包记录冲突，已按纯本地目录收录并保留原压缩包与上游雷达条目供人工核对。
            </template>
          </span>
        </div>
        <div v-if="step3UnpackedReadyCount > 0" class="unpacked-ready-shortcut" role="status" data-test="step3-unpacked-ready-shortcut">
          <span>等待区还有 <strong>{{ step3UnpackedReadyCount }}</strong> 套刚解包完成的图集待入库</span>
          <button type="button" class="primary" data-test="step3-start-new-unpacked-btn" :disabled="busy||refreshing||loading" @click="previewNextUnpacked">核对下一批刚解包图集</button>
        </div>
        <h2>后续核对与目录收尾</h2><p v-if="collection.currentTotals">当前仍需核对 {{ collection.currentTotals.pending }} 项</p><p v-else-if="collection.remainingCount!==undefined">尚未执行的暂缓目录 {{ collection.remainingCount }} 项；其他异常以逐项结果为准。</p>
        <p v-if="collection.remainingCount" class="hint">只带入尚未执行的暂缓目录，直接进入后续核对；原确认计划与已完成作品不变。已经移动的异常项仍按原检查点恢复。</p>
        <div class="toolbar"><button v-if="collection.remainingCount" class="primary" data-test="collection-remaining" :disabled="busy||itemsLoading" @click="continueRemaining">继续核对剩余 {{ collection.remainingCount }} 项</button><p v-if="collection.remainingCount&&(busy||itemsLoading)" class="action-reason">正在读取或处理本批，请等待当前请求完成。</p></div>
        <details class="task-tools"><summary>空目录收尾与维护</summary><p class="hint">仅回收本批已清空、没有活动任务的博主父目录，非空目录保留；读取或刷新不执行清理。</p><button data-test="collection-cleanup-parents" :disabled="busy" @click="cleanupParents">清理本批空目录</button></details>
        <p v-if="collection.batches.some(batch=>batch.parentCleanup?.status==='failed')" class="warning">图集入库结果与空目录清理分别记录；下列清理失败不表示已入库作品需要重跑。</p>
        <p v-for="entry in collection.batches.filter(batch=>batch.parentCleanup)" :key="entry.id" :class="entry.parentCleanup?.status==='failed'?'error':'hint'">{{ entry.creatorName }}：{{ entry.parentCleanup?.message }}</p>
      </section>
    </template>

    <div v-if="reviewPanel&&collection" class="overlay"><section class="dialog" role="dialog" v-admission-dialog="{ close: closeReviewPanel, locked: busy }" aria-modal="true" :aria-label="reviewPanel==='ads'?'广告附件':reviewPanel==='help'?'核对说明':'批次详情'" :data-test="reviewPanel==='details'?'collection-details-dialog':`review-${reviewPanel}-dialog`">
      <div class="heading"><h2>{{ reviewPanel==='ads'?'广告附件':reviewPanel==='help'?'核对说明':'批次详情' }}</h2><button :disabled="busy" @click="closeReviewPanel">关闭</button></div>
      <AdmissionAdsPicker v-if="reviewPanel==='ads'" expanded :entries="allEntries" :locked="locked" :recycle-ads="!pending" :collection-id="collection.state==='draft'?collection.id:undefined" @change="changeBatchAds" @rules-changed="handleAdRulesChanged" />
      <template v-else-if="reviewPanel==='help'"><h3>文件整理与选择</h3><p>未发现候选且无目录问题的作品已预选，不代表内容已查重；人工暂缓、跳过及广告取消保持。可切到“已选入库”逐项检查。</p><p>在本批已选博主父目录内新增、改名或拆分作品目录后，使用“重新读取并核对”。会盘点并保存新预览；新增范围仍须明确核对。更换博主或父目录时，关闭说明后点击步骤条“1 选择图集”，调整后点击“下一步：检查所选图集”。原草稿和已确认计划保留。</p><p>边界提示不代表文件损坏。确认整组属于一套，可逐项选择整套接纳；确为多套时先在等待区整理。不覆盖已有作品，也不用改名掩盖冲突。</p><p>未提交选择仅保存在当前浏览器标签页；后台确认与执行记录由服务端保存。</p><AdmissionAcquisitionPolicy expanded :retry="!!pending" /></template>
      <template v-else><dl><dt>批次</dt><dd>{{ collection.id }}</dd><dt>更新时间</dt><dd>{{ time(collection.updatedAt) }}</dd><dt>历史状态</dt><dd>{{ stateLabel(collection) }}</dd></dl><p>查看记录不会重新执行入库，原确认计划与历史状态保留。</p><button v-if="collection.state==='draft'" :disabled="busy||itemsLoading||refreshing" @click="refreshCollection()">读取已保存状态</button></template>
    </section></div>
    <div v-if="duplicateBatchConfirmVisible" class="overlay"><section class="dialog" role="dialog" v-admission-dialog="{ close: () => showDuplicateBatchConfirm = false, locked: false }" aria-modal="true" aria-label="确认批量处理同清单重复组" data-test="duplicate-batch-confirm-dialog"><h2>确认批量处理同清单重复组</h2><p>以下 {{ duplicateBatchPlans.length }} 组均满足<strong>净图/视频数、净体积与非广告文件清单签名完全一致</strong>、直接精确/强候选匹配，且无分篇/版本/日期差异或路径冲突。确认后仅更新当前未提交草稿，不删除等待区文件，可随时撤销。</p><div class="confirmation-list"><ul><li v-for="plan in duplicateBatchPlans" :key="`${plan.batchId}:${plan.clusterId}`"><strong><template v-if="contexts[plan.batchId]?.batch.creatorName">{{ contexts[plan.batchId].batch.creatorName }} · </template>保留：{{ plan.keeper.item.sourceRelativePath }}</strong><small>正片 {{ plan.netImages }}P / {{ plan.videos }}V · {{ mediaSize(plan.netBytes) }} · 文件清单与净体积完全一致</small><small v-for="peer in plan.toSkip" :key="peer.item.key">跳过：{{ peer.item.sourceRelativePath }}</small></li></ul></div><div class="dialog-actions"><button type="button" data-test="duplicate-batch-cancel" @click="showDuplicateBatchConfirm=false">取消</button><button type="button" class="primary" data-test="duplicate-batch-confirm" :disabled="locked" @click="confirmBatchResolveDuplicates">确认更新 {{ duplicateBatchPlans.length }} 组草稿</button></div></section></div>
    <div v-if="showConfirm&&collection" class="overlay"><section class="dialog" role="dialog" v-admission-dialog="{ close: () => showConfirm = false, locked: busy }" aria-modal="true" aria-label="确认多博主接纳"><h2>一次确认本批全部范围</h2><p>{{ collection.totals.creators }} 位博主 · {{ selectedCount }} 个接纳目录 · {{ skippedCount }} 跳过 · {{ deferredCount }} 暂缓。</p><div class="confirmation-list"><details v-for="entry in collection.batches" :key="entry.id" @toggle="toggleConfirmation(entry.id,$event)"><summary><strong>{{ entry.creatorName }}</strong> · {{ batchSummary(entry.id) }}<small>{{ entry.parent }} · 展开核对目录、作品对应和具体广告文件</small></summary><ul v-if="allEntries.length<=20 || expandedConfirmation.has(entry.id)"><li v-for="pair in contexts[entry.id]?entriesFor(contexts[entry.id]):[]" :key="pair.item.key"><strong>{{ pair.item.sourceRelativePath }}</strong><span>{{ admissionActionLabels[pair.action.action] }}{{ admissionWorkTarget(pair.item,pair.action,contexts[entry.id].works[pair.item.key])?.confirmation }}<template v-if="pair.action.action==='same-as'&&pair.action.sameAsKey"> → {{ contexts[entry.id].items.find(item=>item.key===pair.action.sameAsKey)?.sourceRelativePath }}</template></span><small v-if="isAdmissionSelected(pair.action)">{{ pair.item.targetPath }}</small><small v-if="pair.action.primary">使用本目录为主副本，其他副本保留</small><small v-for="ad in pair.action.approvedAds" :key="ad">{{ recyclesAds(entry.id)?'广告送入Windows回收站：':'按原请求移至可恢复附件区：' }}{{ ad }}</small></li></ul></details></div><AdmissionAcquisitionPolicy :retry="!!pending" /><p>跳过 / 暂缓不删除，目标已存在不覆盖。入库完成后，本批已清空且无活动任务的博主父目录送入Windows回收站；非空目录保留。</p><p v-if="selectionError" class="error">{{ selectionError }}</p><AdmissionErrorNotice :error="error" /><label class="check"><input v-model="confirmed" type="checkbox" />确认上述所有博主、目录及作品选择；当前文件没有继续写入</label><label v-if="adsCount" class="check warning"><input v-model="adsConfirmed" type="checkbox" />另行批准列出的 {{ adsCount }} 个明确广告文件按上述方式处理，其他附件保留</label><p v-if="executeBlockReason" class="action-reason" role="status">{{ executeBlockReason }}</p><div class="dialog-actions"><button :disabled="busy" @click="showConfirm=false">返回核对</button><button class="primary" data-test="collection-execute" :disabled="busy||refreshing||resultsPending||!confirmed||(adsCount>0&&!adsConfirmed)||!!selectionError" @click="execute">{{ busy?'提交中…':pending?'重试原请求':`确认入库 ${selectedCount} 个目录` }}</button></div></section></div>
    <div v-if="showResume&&collection" class="overlay"><section class="dialog" role="dialog" v-admission-dialog="{ close: () => showResume = false, locked: busy }" aria-modal="true" aria-label="继续多博主原批次"><h2>重试原计划待审核与未完成项</h2><p>本次会重试原计划中待审核、等待依赖及尚未完成的接纳项，复用已确认计划和检查点并核对实际文件。人工暂缓保持，已完成项不再移动；异常未解决时仍保留结果供核对。</p><div class="dialog-actions"><button :disabled="busy" @click="showResume=false">取消</button><button class="primary" :disabled="busy||refreshing||resultsPending||hasLaterCompletion" @click="resume">确认重试原计划</button></div></section></div>
    <div v-if="pendingFromUnpackSwitch&&collection?.state==='draft'" class="overlay"><section class="dialog" role="dialog" v-admission-dialog="{ close: () => pendingFromUnpackSwitch = false, locked: busy }" aria-modal="true" aria-label="当前有未提交的核对草稿" data-test="from-unpack-draft-guard-dialog"><h2>当前有未提交的入库核对草稿</h2><p>检测到你从「转存与解包」跳转而来，但当前本地入库页仍有尚未确认执行的预览草稿（{{ collection.totals.creators }} 位博主 · {{ collection.totals.total }} 个目录）。为避免丢失未提交选择，请选择下一步：</p><div class="dialog-actions"><button type="button" data-test="from-unpack-keep-draft" :disabled="busy" @click="pendingFromUnpackSwitch=false">继续核对当前草稿</button><button type="button" class="primary" data-test="from-unpack-start-new" :disabled="busy" @click="confirmFromUnpackStartNew">暂存草稿并新建批次</button></div></section></div>
  </main>
</template>

<script setup lang="ts">
import { computed,nextTick,onActivated,onDeactivated,onBeforeUnmount,reactive,ref,watch } from 'vue';
import { RouterLink } from 'vue-router';
import { vAdmissionDialog } from '../utils/admission-dialog';
import { admissionScopeQuery, useAdmissionRoute } from '../utils/admission-route';
import AdmissionCreatorPicker from '../components/AdmissionCreatorPicker.vue';
import AdmissionSourcePicker from '../components/AdmissionSourcePicker.vue';
import AdmissionItemEditor from '../components/AdmissionItemEditor.vue';
import AdmissionAcquisitionPolicy from '../components/AdmissionAcquisitionPolicy.vue';
import AdmissionAdsPicker from '../components/AdmissionAdsPicker.vue';
import AdmissionCurrentDisposition from '../components/AdmissionCurrentDisposition.vue';
import AdmissionCurrentTotals from '../components/AdmissionCurrentTotals.vue';
import AdmissionBlockingBatchLink from '../components/AdmissionBlockingBatchLink.vue';
import AdmissionErrorNotice from '../components/AdmissionErrorNotice.vue';
import { admissionExecutionSummary, admissionItemPhase, admissionQueueNotice } from '../utils/admission-execution-display';

import * as api from '../api/local-admission';
import { dismissStaleUpstreamUnpackJob } from '../api/upstream-radar';
import { onlyProcessingCleanupFailed } from '../utils/upstream-radar-formatters';
import { updateStorageVolume } from '../api/storage-volumes';
import { RequestError } from '../api/http';
import { carryRefreshedChoices,clearAdmissionDraft,lastAdmissionCollection,rememberAdmissionCollection,restoreAdmissionDraft,saveAdmissionDraft } from '../utils/admission-navigation';
import { getAdmissionPipelineDirtyVersion,notifyAdmissionPipelineUpdated,sharedAdmissionPipelineState } from '../utils/admission-pipeline-events';
import { getAdvertisementRulesMutationStamp, subscribeAdvertisementRulesMutation } from '../utils/advertisement-rules-sync';
import { carryRepreviewChoices,type RepreviewEntry } from '../utils/admission-repreview';
import { admissionAction,admissionActionLabels,admissionGroups,admissionPayload,admissionWorkTarget,confirmAdmissionScope,focusAdmissionPeer,isAdmissionCompletedLater,isAdmissionSelected,isAdmissionSafeCandidate,mediaSize,normalizeAdmissionScopeAction,validateAdmissionSelection,type AdmissionEntry } from '../utils/admission-ui';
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
  defaultAdmissionDirStatusFilter,
  isAttentionAdmissionDirectory,
  isUnseenAdmissionDirectory,
  keepItemAndSkipPeers,
  matchesIssueFilter,
  planCleanDuplicateClusterResolutions,
  sortTriageItems,
  type AdmissionDirStatusFilter,
  type AdmissionReviewIssueFilter,
  type AdmissionReviewSortMode,
  type BatchDraftSnapshot,
  type TriageRowRef
} from '../utils/admission-triage';
import type { AdmissionAction,AdmissionBatch,AdmissionCollection,AdmissionCollectionExecuteInput,AdmissionCreator,AdmissionDirectory,AdmissionItem,AdmissionPage,AdmissionPreviewInput,AdmissionWork,AdmissionWorkspace } from '../types/local-admission';

interface FolderChoice {selected:boolean;creator:AdmissionCreator|null;available:AdmissionDirectory[];directories:string[];sourceEvidenceId:number|null;loading:boolean;error:string;request:number;dirSearch:string;dirStatusFilter:AdmissionDirStatusFilter;scopeExpanded:boolean;retryPreserve?:boolean}
interface BatchContext {batch:AdmissionCollection['batches'][number];items:AdmissionItem[];actions:Record<string,AdmissionAction>;works:Record<string,AdmissionWork>}
const {route,current:routeCurrent,router}=useAdmissionRoute('local-admission-workspace');
const workspace=ref<AdmissionWorkspace|null>(null),waitingRoot=ref(''),selectedVolumeId=ref<number|null>(null),choices=reactive<Record<string,FolderChoice>>({}),filter=ref(''),creatorFilter=ref<'all'|'has_new'|'unmatched'|'selected'>('all'),loading=ref(false),busy=ref(false),previewing=ref(false),itemsLoading=ref(false),error=ref(''),notice=ref('');
const MAX_DIRECTORIES_PER_CREATOR=500;
const selectionProgress=ref<{done:number;total:number}|null>(null);
const expandedConfirmation=reactive(new Set<string>());
function toggleConfirmation(id:string,event:Event){
  if((event.target as HTMLDetailsElement).open)expandedConfirmation.add(id);
  else expandedConfirmation.delete(id);
}
const availableVolumes=computed(()=>workspace.value?.volumes??[]);
const activeVolume=computed(()=>availableVolumes.value.find(v=>v.id===(selectedVolumeId.value??workspace.value?.activeVolumeId))??availableVolumes.value[0]??null);
const activeVolumeDisabledReason=computed(()=>activeVolume.value&&!(activeVolume.value.localAdmissionReady??activeVolume.value.canDirectWebIngest)?(activeVolume.value.webIngestDisabledReason||'当前支持扫描/浏览/手工搬盘，暂不支持网页直连入库（配置同盘暂存目录后启用）'):'');
const waitingRootSaveDisabledReason=computed(()=>{const vol=activeVolume.value;if(!vol||vol.isPrimary)return '';if(!vol.isEnabled)return '该存储卷已停用（冻结只读），无法修改等待区路径。';if(!vol.online)return '该存储卷当前离线或受阻，上线后方可配置等待区路径。';if(vol.accessMode!=='read_write'||!vol.isWritable||!vol.writable)return '该存储卷为只读归档或不可写，无法配置等待区路径。';return '';});
function creatorVolumeMismatchReason(creator:AdmissionCreator|null|undefined):string{if(selectedVolumeId.value==null||creator?.owningVolumeId==null||creator.owningVolumeId===selectedVolumeId.value)return '';return `该博主已归属「${creator.owningVolumeName||`#${creator.owningVolumeId}`}」，请切换目标存储卷后再入库`;}
const collection=ref<AdmissionCollection|null>(null),contexts=reactive<Record<string,BatchContext>>({}),recent=ref<AdmissionPage<AdmissionCollection>|null>(null),activeBatchId=ref(''),page=ref(1),pageSize=ref(20),group=ref('all'),issueFilter=ref<AdmissionReviewIssueFilter>('all'),sortMode=ref<AdmissionReviewSortMode>('triage'),focusedItemKey=ref(''),showConfirm=ref(false),confirmed=ref(false),adsConfirmed=ref(false),showResume=ref(false),pending=ref<AdmissionCollectionExecuteInput|null>(null);
const undoStack=ref<Array<{label:string;snapshots:BatchDraftSnapshot[]}>>([]);
const editingScope=ref(false);
const showCompletedResults=ref(false);
const showHistory=ref(false);
const reviewPanel=ref<'details'|'ads'|'help'|null>(null);
const showDuplicateBatchConfirm=ref(false);
const pendingFromUnpackSwitch=ref(false);
const waitingRootManualOpen=ref(false);
const workspaceUnpackedStale=ref(false);
const seenPipelineDirtyVersion=ref<number|undefined>(getAdmissionPipelineDirtyVersion('local'));
const workspaceOutdated=computed(()=>seenPipelineDirtyVersion.value!==getAdmissionPipelineDirtyVersion('local'));
const anyModalOpen=computed(()=>showHistory.value||Boolean(reviewPanel.value)||showConfirm.value||showResume.value||duplicateBatchConfirmVisible.value||pendingFromUnpackSwitch.value);
// Native <details> also fires toggle on programmatic opens. Loading and
// configuration errors should not become a user's permanent preference.
const waitingRootNeedsSetup=computed(()=>Boolean(workspaceReadError.value||activeVolumeDisabledReason.value||(workspace.value&&!waitingRoot.value.trim())));
const waitingRootDetailsOpen=computed(()=>waitingRootManualOpen.value||waitingRootNeedsSetup.value);
function onWaitingRootDetailsToggle(event:Event){
  const open=(event.target as HTMLDetailsElement).open;
  if(!open||!waitingRootNeedsSetup.value)waitingRootManualOpen.value=open;
}
const unpackedReady=computed(()=>workspaceReadError.value||workspaceOutdated.value?null:workspace.value?.unpackedReadySummary??null);
const unpackedBlockedGroups=computed(()=>(unpackedReady.value?.groups??[]).filter(group=>group.crossVolumeBlocked&&group.directories.length>0));
const unpackedReadyPlan=computed(()=>{
  const summary=unpackedReady.value;
  if(!summary||summary.onOtherVolume)return {scopes:[] as AdmissionPreviewInput[],dirCount:0,skippedCrossVolume:0,skippedDuplicateCreator:0,truncatedCreators:0,truncatedDirs:0};
  const scopes:AdmissionPreviewInput[]=[];
  const seenCreators=new Set<number>();
  let dirCount=0,skippedCrossVolume=0,skippedDuplicateCreator=0,truncatedCreators=0,truncatedDirs=0;
  for(const group of summary.groups){
    if(!group.directories.length)continue;
    if(group.crossVolumeBlocked){skippedCrossVolume++;continue;}
    if(seenCreators.has(group.creatorId)){skippedDuplicateCreator++;continue;}
    if(scopes.length>=100){truncatedCreators++;continue;}
    seenCreators.add(group.creatorId);
    const dirs=group.directories.slice(0,MAX_DIRECTORIES_PER_CREATOR);
    if(group.directories.length>MAX_DIRECTORIES_PER_CREATOR)truncatedDirs+=group.directories.length-MAX_DIRECTORIES_PER_CREATOR;
    scopes.push({
      creatorId:group.creatorId,
      parent:group.parent,
      directories:dirs,
      acceptExistingVersion:true,
      ...(selectedVolumeId.value!=null?{targetVolumeId:selectedVolumeId.value}:{})
    });
    dirCount+=dirs.length;
  }
  return {scopes,dirCount,skippedCrossVolume,skippedDuplicateCreator,truncatedCreators,truncatedDirs};
});
const step3UnpackedReadyCount=computed(()=>{
  const summary=workspaceUnpackedStale.value?null:unpackedReady.value;
  if(summary&&!summary.onOtherVolume){
    return summary.dirCount;
  }
  if(sharedAdmissionPipelineState.hasSummary)return sharedAdmissionPipelineState.unpackedReadyCount;
  if(!summary)return 0;
  return summary.onOtherVolume?summary.pendingJobCount:summary.dirCount;
});
const upstreamFulfillmentSummary=computed(()=>{
  if(!collection.value||collection.value.state==='draft'||active.value||resultsPending.value)return null;
  const completed=allEntries.value.map(entry=>entry.item).filter(item=>item.state==='completed');
  const originItems=completed.filter(item=>Boolean(item.upstreamOrigin));
  const strippedOriginCount=completed.filter(item=>!item.upstreamOrigin&&Boolean(item.upstreamOriginNotice)).length;
  if(!originItems.length&&strippedOriginCount===0)return null;
  let fulfilledEntryCount=0;
  let unfulfilledEntryCount=0;
  let cleanupFailedCount=0;
  let workingDirFailedCount=0;
  let pendingCleanupCount=0;
  let recycledCount=0;
  let alreadyAbsentCount=0;
  let manualAckCount=0;
  let retainedSourceCount=0;
  let legacyNoOutcomeCount=0;
  for(const item of originItems){
    const hasEntry=item.upstreamOrigin?.entryId!=null;
    if(item.upstreamOutcome){
      if(hasEntry&&item.upstreamOutcome.fulfilled)fulfilledEntryCount+=1;
      else if(hasEntry&&!item.upstreamOutcome.fulfilled)unfulfilledEntryCount+=1;
      const outcome=item.upstreamOutcome.cleanupOutcome;
      if(item.upstreamOutcome.cleanupStatus==='failed'||outcome==='failed'){
        if(onlyProcessingCleanupFailed(item.upstreamOutcome))workingDirFailedCount+=1;
        else cleanupFailedCount+=1;
      }else if(outcome==='already_absent'){
        alreadyAbsentCount+=1;
      }else if(outcome==='manual_acknowledged'){
        manualAckCount+=1;
      }else if(outcome==='recycled'||item.upstreamOutcome.recycled){
        recycledCount+=1;
      }else if(item.upstreamOutcome.jobStatus==='ingested'&&(item.upstreamOutcome.cleanupStatus==='pending'||item.upstreamOutcome.cleanupStatus==='not_ready')){
        pendingCleanupCount+=1;
      }else{
        retainedSourceCount+=1;
      }
    }else{
      if(hasEntry)fulfilledEntryCount+=1;
      legacyNoOutcomeCount+=1;
    }
  }
  const cleanupSegments:string[]=[];
  if(workingDirFailedCount>0){
    cleanupSegments.push(`${workingDirFailedCount} 个原包已处理，解包工作目录清理失败（可前往「转存与解包」重试）`);
  }
  if(cleanupFailedCount>0){
    cleanupSegments.push(`有 ${cleanupFailedCount} 个原压缩包回收失败（请前往「转存与解包」顶部告警条重试或确认已手工处理）`);
  }
  if(pendingCleanupCount>0){
    cleanupSegments.push(`${pendingCleanupCount} 个原压缩包正在等待/执行回收`);
  }
  if(recycledCount>0){
    cleanupSegments.push(`${recycledCount} 个原压缩包已转入回收站`);
  }
  if(alreadyAbsentCount>0){
    cleanupSegments.push(`${alreadyAbsentCount} 个原压缩包清理前已不存在（已归档记录，未触发删除）`);
  }
  if(manualAckCount>0){
    cleanupSegments.push(`${manualAckCount} 个原压缩包已确认手工处理完成`);
  }
  if(retainedSourceCount>0){
    cleanupSegments.push(`${retainedSourceCount} 个原压缩包保留在原始包区供核对（未触发回收）`);
  }
  if(legacyNoOutcomeCount>0&&cleanupSegments.length===0){
    cleanupSegments.push('对应原压缩包已转入回收站（如有个别回收失败可在「转存与解包」顶部告警条重试）');
  }
  const cleanupSummaryText=cleanupSegments.join('；');
  const sources=Array.from(new Set(originItems.map(item=>item.upstreamOrigin!.source).filter(Boolean)));
  return {
    totalCompleted:originItems.length,
    fulfilledEntryCount,
    unfulfilledEntryCount,
    cleanupFailedCount,
    pendingCleanupCount,
    recycledCount,
    alreadyAbsentCount,
    manualAckCount,
    retainedSourceCount,
    cleanupSummaryText,
    strippedOriginCount,
    sources
  };
});
watch(showConfirm,open=>{if(!open)expandedConfirmation.clear();});
function closeReviewPanel(){reviewPanel.value=null;}
function changeReviewItem(row:ReviewRow){
  forgetItemUndo(undoStack.value,row.context.batch.id,row.item.key);
  invalidateConfirmation();
}
function changeBatchAds(affected:Array<{batchId?:string;key:string}>){
  for(const target of affected){
    if(target.batchId)forgetItemUndo(undoStack.value,target.batchId,target.key);
  }
  invalidateConfirmation();
}
const recentLoading=ref(false),recentError=ref(''),workspaceReadError=ref('');let recentRequest=0,workspaceRequest=0;
const attentionCollections=computed(()=>recent.value?.items.filter(entry=>entry.finalizing||['queued','running','interrupted'].includes(entry.state)).slice(0,3)??[]);
const reviewFilter=ref('pending'),reviewSearch=ref('');
let generation=0,disposed=false,startingNew=false,timer:ReturnType<typeof setTimeout>|undefined,pageActive=true,wasDeactivated=false,adRulesStampAtLoad=getAdvertisementRulesMutationStamp();
function isCollectionActive(value:AdmissionCollection){
  return !!value.finalizing||value.state==='queued'||value.state==='running';
}
const active=computed(()=>!!collection.value&&isCollectionActive(collection.value));
const refreshing=ref(false);
const detailsError=ref('');
const progressError=ref('');
const pollFailures=ref(0);
const resultsPending=computed(()=>itemsLoading.value||!!detailsError.value);
function resetProgress(){
  selectionProgress.value=null;
  refreshing.value=false;
  itemsLoading.value=false;
  detailsError.value='';
  progressError.value='';
  pollFailures.value=0;
}
const locked=computed(()=>busy.value||itemsLoading.value||!!pending.value||collection.value?.state!=='draft');
const hasWorkspaceGallerySummary=computed(()=>Boolean(workspace.value?.items.some(folder=>folder.gallerySummary)));
const hasNewCreatorCount=computed(()=>workspace.value?.items.filter(folder=>folder.gallerySummary&&folder.gallerySummary.totalSubdirs>folder.gallerySummary.existingDirCount).length??0);
const unmatchedCreatorCount=computed(()=>workspace.value?.items.filter(folder=>!choices[folder.name]?.creator).length??0);
const visibleFolders=computed(()=>{
  if (workspace.value?.items.length === 1) return workspace.value.items;
  const query=filter.value.trim().toLowerCase();
  return workspace.value?.items.filter(folder=>{
    if(creatorFilter.value==='selected'&&!choices[folder.name]?.selected)return false;
    if(creatorFilter.value==='has_new'&&!(folder.gallerySummary&&folder.gallerySummary.totalSubdirs>folder.gallerySummary.existingDirCount))return false;
    if(creatorFilter.value==='unmatched'&&choices[folder.name]?.creator)return false;
    if(!query)return true;
    const pickedName=choices[folder.name]?.creator?.name??'';
    return `${folder.name} ${pickedName} ${folder.matches.map(match=>match.creatorName).join(' ')}`.toLowerCase().includes(query);
  })??[];
});
const chosenFolders=computed(()=>Object.entries(choices).filter(([,value])=>value.selected));
const dirRanges=computed(()=>Object.fromEntries(chosenFolders.value
  .filter(([,choice])=>choice.scopeExpanded || choice.available.length<=8)
  .map(([name,choice])=>[name,admissionDirectoryRange(choice.available,choice.directories,choice.dirStatusFilter,choice.dirSearch)])));
function selectVisibleDirectories(name:string){
  if (busy.value) return;
  const choice=choices[name];
  choice.directories=[...new Set([...choice.directories,...dirRanges.value[name].selectable])];
}
function showSelectedFolders(){filter.value='';creatorFilter.value='selected';}
watch(()=>chosenFolders.value.length,count=>{if(!count&&creatorFilter.value==='selected')creatorFilter.value='all';});
const hiddenSelectionCount=computed(()=>chosenFolders.value.length-visibleFolders.value.filter(folder=>choices[folder.name]?.selected).length);
const loadingFolderCount=computed(()=>chosenFolders.value.filter(([,value])=>value.loading).length);
const directoryCount=computed(()=>chosenFolders.value.reduce((sum,[,value])=>sum+value.directories.length,0));
const scopeError=computed(()=>{if(workspaceReadError.value)return '等待区读取失败，请重新读取后再检查。';if(activeVolumeDisabledReason.value)return activeVolumeDisabledReason.value;if(chosenFolders.value.length>100)return '每批最多选择100位博主，请分批处理。';const ids=new Set<number>();for(const [name,value] of chosenFolders.value){if(!value.creator)return '请先明确每个目录的规范博主。';const mismatch=creatorVolumeMismatchReason(value.creator);if(mismatch)return `“${value.creator.name}”：${mismatch}`;if(value.creator.owningVolumeId!=null&&value.creator.owningVolumeCanDirectWebIngest===false)return value.creator.owningVolumeDisabledReason||'当前支持扫描/浏览/手工搬盘，暂不支持网页直连入库（配置同盘暂存目录后启用）';if(ids.has(value.creator.id))return `“${value.creator.name}”对应多个等待区父目录，请分批核对；不会自动混合。`;ids.add(value.creator.id);if(value.loading)return '正在读取所选博主的目录。';if(value.error)return '部分目录读取失败，请重新读取或取消该博主。';if(!value.directories.length)return isAllInGalleryFolder(name)?`“${name}”没有选择作品目录（等待区目录均已在图库，可点“全选全部”强制检查或取消勾选）。`:`“${name}”没有选择作品目录，请选择目录或取消勾选该博主。`;if(value.directories.length>MAX_DIRECTORIES_PER_CREATOR)return `“${value.creator.name}”已选 ${value.directories.length} 个作品目录，超过单博主单批上限（${MAX_DIRECTORIES_PER_CREATOR} 个），请分批勾选后再检查。`;const selectable=new Set(value.available.filter(item=>item.selectable).map(item=>item.name));if(value.directories.some(directory=>!selectable.has(directory)))return `“${name}”仍选有不存在或不可用的目录，请取消后选择整理后的目录。`;}return '';});
const previewBlockReason=computed(()=>busy.value?'正在处理当前请求，请等待结果。':loading.value?'等待区正在读取，请稍候。':scopeError.value||(!chosenFolders.value.length?'尚未选择博主目录。':!directoryCount.value?'尚未选择图集目录，请展开作品范围勾选。':''));
const entriesByBatch=computed(()=>{
  const entries=new Map<string,AdmissionEntry[]>();
  for(const context of Object.values(contexts)){
    const batchId=context.batch.id;
    entries.set(batchId,context.items.map(item=>({item,action:context.actions[item.key],batchId})));
  }
  return entries;
});
const entriesFor=(context:BatchContext)=>entriesByBatch.value.get(context.batch.id)??[];
const draftEntries=()=>Object.values(contexts).flatMap(context=>entriesFor(context).map(entry=>({...entry,batchId:context.batch.id,creatorId:context.batch.creatorId,work:context.works[entry.item.key]})));
function saveDraft(){if(collection.value?.state==='draft'&&!pending.value&&!itemsLoading.value)saveAdmissionDraft(collection.value.id,draftEntries());}
const repreviewEntries=():RepreviewEntry[]=>draftEntries().map(entry=>({...entry,parent:contexts[entry.batchId].batch.parent}));
const chosenScopes=():AdmissionPreviewInput[]=>chosenFolders.value.map(([parent,value])=>({creatorId:value.creator!.id,parent,directories:[...value.directories],acceptExistingVersion:true,...(value.sourceEvidenceId?{sourceEvidenceId:value.sourceEvidenceId}:{}),...(selectedVolumeId.value!=null?{targetVolumeId:selectedVolumeId.value}:{})}));
const allEntries=computed(()=>collection.value?.batches.flatMap(batch=>contexts[batch.id]?entriesFor(contexts[batch.id]):[])??[]);
const actionableEntries=computed(()=>allEntries.value.filter(entry=>!isAdmissionCompletedLater(entry.item)));
const queueNotice=computed(()=>!resultsPending.value&&collection.value?.state!=='draft'&&collection.value ? admissionQueueNotice(active.value, allEntries.value.map(entry=>entry.item), collection.value.batches.map(batch=>({...batch,items:contexts[batch.id]?.items}))) : '');
const hasLaterCompletion=computed(()=>!!collection.value?.currentTotals?.completedLater||allEntries.value.some(entry=>isAdmissionCompletedLater(entry.item)));
const selectedCount=computed(()=>actionableEntries.value.filter(entry=>isAdmissionSelected(entry.action)).length),skippedCount=computed(()=>actionableEntries.value.filter(entry=>entry.action.action==='skip').length),deferredCount=computed(()=>actionableEntries.value.filter(entry=>entry.action.action==='defer').length);
const adsCount=computed(()=>actionableEntries.value.reduce((sum,entry)=>sum+(isAdmissionSelected(entry.action)?entry.action.approvedAds?.length??0:0),0));
type ReviewRow={context:BatchContext;item:AdmissionItem};
function needsAttention(row:ReviewRow){if(isAdmissionCompletedLater(row.item))return false;const action=row.context.actions[row.item.key];return row.item.currentDisposition?.status==='unresolved'&&action.selectionOrigin==='automatic'||action.action==='defer'||(action.action==='existing'&&!action.workId)||(action.action==='same-as'&&!entriesFor(row.context).some(peer=>peer.item.key===action.sameAsKey&&['new','existing'].includes(peer.action.action)));}
function batchSummary(id:string){const entries=contexts[id]?entriesFor(contexts[id]).filter(entry=>!isAdmissionCompletedLater(entry.item)):[];return `${entries.filter(entry=>isAdmissionSelected(entry.action)).length} 接纳 · ${entries.filter(entry=>entry.action.action==='skip').length} 跳过 · ${entries.filter(entry=>entry.action.action==='defer').length} 暂缓`;}

function resultItems(id:string){return (contexts[id]?.items??[]).filter(item=>showCompletedResults.value||!!item.currentDisposition||!!item.lastError||!!item.executionIssue||!!(item.nextAction&&item.nextAction!=='none')||!['completed','skipped','skip'].includes(item.state));}
const reviewEntries=computed<ReviewRow[]>(()=>Object.values(contexts).flatMap(context=>context.items.map(item=>({context,item}))));
const scopeReviewRows=computed(()=>reviewEntries.value.filter(row=>!isAdmissionCompletedLater(row.item)&&row.context.actions[row.item.key].selectionOrigin==='scope-review'&&row.context.actions[row.item.key].action==='defer'));
const scopeReviewSafeCount=computed(()=>scopeReviewRows.value.filter(row=>isAdmissionSafeCandidate(row.item)).length);
const scopeReviewGroups=computed(()=>Object.values(contexts).map(context=>({...context.batch,rows:scopeReviewRows.value.filter(row=>row.context.batch.id===context.batch.id)})).filter(entry=>entry.rows.length));
function confirmScopeReview(){
  if(locked.value)return;
  const count=scopeReviewRows.value.length,safe=scopeReviewSafeCount.value;
  for(const row of scopeReviewRows.value)row.context.actions[row.item.key]=confirmAdmissionScope(row.item,row.context.actions[row.item.key]);
  invalidateConfirmation();notice.value=`已确认 ${count} 个目录属于本批，预选 ${safe} 个未发现候选的作品；其余仍需判断。尚未执行入库。`;
}
const reviewStatuses=computed(()=>[{value:'pending',label:'需处理',count:reviewEntries.value.filter(needsAttention).length},{value:'selected',label:'已选入库',count:selectedCount.value},{value:'defer',label:'暂缓',count:deferredCount.value},{value:'skip',label:'跳过',count:skippedCount.value},{value:'all',label:'全部',count:allEntries.value.length},...(hasLaterCompletion.value?[{value:'completed_later',label:'后续已完成',count:allEntries.value.filter(entry=>isAdmissionCompletedLater(entry.item)).length}]:[])]);
const pendingByBatch=computed(()=>{
  const counts=new Map<string,number>();
  for(const row of reviewEntries.value){
    if(!needsAttention(row))continue;
    const id=row.context.batch.id;
    counts.set(id,(counts.get(id)??0)+1);
  }
  return counts;
});
function pendingFor(id:string){return pendingByBatch.value.get(id)??0;}
const filteredReviewEntries=computed(()=>{
  const query=reviewSearch.value.trim().toLocaleLowerCase();
  const filtered=reviewEntries.value.filter(row=>{
    const action=row.context.actions[row.item.key];
    return (activeBatchId.value==='all'||row.context.batch.id===activeBatchId.value)&&(group.value==='all'||row.item.group===group.value)
      &&matchesIssueFilter(row.item,issueFilter.value)
      &&(reviewFilter.value==='all'||reviewFilter.value==='pending'&&needsAttention(row)||reviewFilter.value==='selected'&&!isAdmissionCompletedLater(row.item)&&isAdmissionSelected(action)||reviewFilter.value==='defer'&&!isAdmissionCompletedLater(row.item)&&action.action==='defer'||reviewFilter.value==='skip'&&!isAdmissionCompletedLater(row.item)&&action.action==='skip'||reviewFilter.value==='completed_later'&&isAdmissionCompletedLater(row.item))
      &&(!query||`${row.context.batch.creatorName} ${row.item.displayTitle} ${row.item.sourceRelativePath}`.toLocaleLowerCase().includes(query));
  });
  return sortTriageItems(filtered,row=>row.item,sortMode.value);
});
const visibleReviewEntries=computed(()=>filteredReviewEntries.value.slice((page.value-1)*pageSize.value,page.value*pageSize.value));
function toTriageRowRef(row:ReviewRow):TriageRowRef{
  return {
    batchId:row.context.batch.id,
    item:row.item,
    getAction:()=>row.context.actions[row.item.key],
    setAction:next=>{row.context.actions[row.item.key]=next;},
    getWork:()=>row.context.works[row.item.key],
    setWork:next=>{if(next)row.context.works[row.item.key]=next;else delete row.context.works[row.item.key];}
  };
}
const creatorScopedTriageRows=computed<TriageRowRef[]>(()=>reviewEntries.value.filter(row=>activeBatchId.value==='all'||row.context.batch.id===activeBatchId.value).map(toTriageRowRef));
const allTriageRows=computed<TriageRowRef[]>(()=>reviewEntries.value.map(toTriageRowRef));
const skipConflictCount=computed(()=>countSkipTargetConflictsEligible(creatorScopedTriageRows.value));
const skipExactCount=computed(()=>countSkipExactExistingMatchesEligible(creatorScopedTriageRows.value));
const duplicateBatchPlans=computed(()=>planCleanDuplicateClusterResolutions(creatorScopedTriageRows.value));
const duplicateBatchConfirmVisible=computed(()=>showDuplicateBatchConfirm.value&&duplicateBatchPlans.value.length>0);
const resolveDuplicateClusterCount=computed(()=>duplicateBatchPlans.value.length);
watch([()=>duplicateBatchPlans.value.length,locked],([len,isLocked])=>{if(!len||isLocked)showDuplicateBatchConfirm.value=false;});
const acceptCleanStructureCount=computed(()=>countAcceptCleanStructuralEligible(creatorScopedTriageRows.value));
const showBatchTriageBar=computed(()=>skipConflictCount.value>0||skipExactCount.value>0||resolveDuplicateClusterCount.value>0||acceptCleanStructureCount.value>0||undoStack.value.length>0);
function pushUndo(label:string,snapshots:BatchDraftSnapshot[]){
  if(!snapshots.length)return;
  undoStack.value=[...undoStack.value.slice(-9),{label,snapshots}];
}
function runBatchSkipConflicts(){
  if(locked.value)return;
  const result=batchSkipTargetConflicts(creatorScopedTriageRows.value);
  pushUndo(`跳过冲突 ${result.changed} 项`,result.snapshots);
  if(result.changed)invalidateConfirmation();
  notice.value=result.message;
}
function runBatchSkipExact(){
  if(locked.value)return;
  const result=batchSkipExactExistingMatches(creatorScopedTriageRows.value);
  pushUndo(`跳过精确命中 ${result.changed} 项`,result.snapshots);
  if(result.changed)invalidateConfirmation();
  notice.value=result.message;
}
function openBatchResolveDuplicatesConfirm(){
  if(locked.value||!duplicateBatchPlans.value.length)return;
  showDuplicateBatchConfirm.value=true;
}
function confirmBatchResolveDuplicates(){
  if(locked.value)return;
  showDuplicateBatchConfirm.value=false;
  const result=batchResolveCleanDuplicateClusters(creatorScopedTriageRows.value);
  pushUndo(`处理同清单重复 ${result.changed} 项`,result.snapshots);
  if(result.changed)invalidateConfirmation();
  notice.value=result.message;
}
function runBatchAcceptStructure(){
  if(locked.value)return;
  const result=batchAcceptCleanStructuralItems(creatorScopedTriageRows.value);
  pushUndo(`接纳纯结构 ${result.changed} 项`,result.snapshots);
  if(result.changed)invalidateConfirmation();
  notice.value=result.message;
}
function handleKeepSkipPeers(row:ReviewRow){
  if(locked.value)return;
  const batchRefs=row.context.items.map(item=>toTriageRowRef({context:row.context,item}));
  const result=keepItemAndSkipPeers(toTriageRowRef(row),batchRefs);
  pushUndo(`保留单套并跳过同组 ${result.changed} 项`,result.snapshots);
  if(result.changed)invalidateConfirmation();
  notice.value=result.message;
}
const peerScope = ref<HTMLElement | null>(null);
let suppressNextPageReset=false;
function handleFocusPeer(batchId:string,peerKey:string){
  const findIdx=()=>filteredReviewEntries.value.findIndex(r=>r.context.batch.id===batchId&&r.item.key===peerKey);
  if(findIdx()<0){
    const needBatchChange=activeBatchId.value!=='all'&&activeBatchId.value!==batchId;
    const willMutateFilter=needBatchChange||reviewFilter.value!=='all'||group.value!=='all'||issueFilter.value!=='all'||reviewSearch.value!=='';
    if(willMutateFilter)suppressNextPageReset=true;
    if(needBatchChange)activeBatchId.value=batchId;
    reviewFilter.value='all';
    group.value='all';
    issueFilter.value='all';
    reviewSearch.value='';
  }
  const idx=findIdx();
  if(idx>=0){
    page.value=Math.floor(idx/pageSize.value)+1;
    focusedItemKey.value=`${batchId}:${peerKey}`;
    void nextTick(() => focusAdmissionPeer(peerScope.value));
  }
}
function undoLastBatchOp(){
  if(locked.value||!undoStack.value.length)return;
  const last=undoStack.value[undoStack.value.length-1]!;
  undoStack.value=undoStack.value.slice(0,-1);
  const restored=applyBatchUndo(last.snapshots,allTriageRows.value);
  if(restored)invalidateConfirmation();
  notice.value=`已撤销“${last.label}”，恢复 ${restored} 项草稿选择。`;
}
function invalidateConfirmation(){confirmed.value=false;adsConfirmed.value=false;saveDraft();}
async function handleAdRulesChanged(msg:string){showDuplicateBatchConfirm.value=false;undoStack.value=[];invalidateConfirmation();await refreshCollection(false);notice.value=msg;}
const selectionError=computed(()=>{if(hasLaterCompletion.value)return '本历史范围已有后续完成项目，不能执行原确认计划；请查看后续结果，其余范围重新核对。';for(const entry of collection.value?.batches??[]){const context=contexts[entry.id];if(!context)return '目录摘要尚未读取完成。';const message=validateAdmissionSelection(entriesFor(context));if(message)return `${entry.creatorName}：${message}`;}return '';});
const confirmationBlockReason=computed(()=>busy.value?'正在处理当前请求。':itemsLoading.value?'正在读取目录摘要，请等待。':hasLaterCompletion.value?'历史范围已有后续完成项目，请查看后续结果，不再执行原计划。':!allEntries.value.length?'当前预览还没有可核对的目录。':'');
const executeBlockReason=computed(()=>busy.value?'正在提交原请求，请等待回执。':selectionError.value||(!confirmed.value?'请先确认本批目录范围与作品选择。':adsCount.value&&!adsConfirmed.value?'请确认上述具体广告文件的处理方式。':''));
const stateLabel=({state,finalizing}:AdmissionCollection)=>finalizing?'已入库 · 正在收尾':({draft:'预览草稿 · 未执行',queued:'等待后台执行',running:'后台处理中',completed:'本批执行已结束 · 请查看结果',partial:'部分完成 · 有项目需处理',interrupted:'中断 · 原批次保留'}[state]);
const batchStateLabel=({state,finalizing}:AdmissionBatch)=>finalizing?'已入库 · 正在收尾':({draft:'待确认',queued:'等待处理',running:'处理中',completed:'完成',needs_review:'需要查看',interrupted:'中断',failed:'失败'}[state]);
const time=(value:string)=>new Date(value).toLocaleString();
const storageKey=(id:string)=>`cosgallery:admission:collection:${id}`;
const definitive=(cause:unknown)=>cause instanceof RequestError&&[400,403,404,409,413,422].includes(cause.status);
function recyclesAds(batchId:string){return pending.value?pending.value.batches.find(entry=>entry.batchId===batchId)?.advertisementDisposition==='recycle_bin':true;}
function acceptsExistingVersion(batchId:string){return pending.value?.batches.find(entry=>entry.batchId===batchId)?.acceptExistingVersion??true;}
function setPending(value:AdmissionCollectionExecuteInput|null){pending.value=value;if(!collection.value)return;try{if(value)localStorage.setItem(storageKey(collection.value.id),JSON.stringify(value));else localStorage.removeItem(storageKey(collection.value.id));}catch{notice.value='浏览器无法保存重试凭据，请保留此页直至确认回执；服务端批次仍会保存。';}}
function restorePending(){if(!collection.value)return;try{const value:unknown=JSON.parse(localStorage.getItem(storageKey(collection.value.id))||'null');if(!value||typeof value!=='object'||!('requestKey'in value)||typeof value.requestKey!=='string'||!('confirmed'in value)||value.confirmed!==true||!('batches'in value)||!Array.isArray(value.batches))return;for(const entry of value.batches){if(!entry||typeof entry!=='object'||typeof entry.batchId!=='string'||!contexts[entry.batchId]||typeof entry.acceptExistingVersion!=='boolean'||!Array.isArray(entry.actions))return;for(const action of entry.actions)if(!action||typeof action!=='object'||typeof action.key!=='string'||!contexts[entry.batchId].actions[action.key]||!['new','existing','same-as','skip','defer'].includes(action.action))return;}const restored=value as AdmissionCollectionExecuteInput;pending.value=restored;for(const entry of restored.batches)for(const action of entry.actions){const context=contexts[entry.batchId];context.actions[action.key]=action;const old=context.works[action.key];delete context.works[action.key];if(action.action==='existing'){const match=old?.workId===action.workId?old:context.items.find(item=>item.key===action.key)?.candidates.find(work=>work.workId===action.workId);if(match)context.works[action.key]=match;}}}catch{/* Local retry data does not authorize server writes. */}}
async function loadWorkspace(volumeId?:number){const current=generation,request=++workspaceRequest;seenPipelineDirtyVersion.value=getAdmissionPipelineDirtyVersion('local');loading.value=true;error.value='';workspaceReadError.value='';creatorFilter.value='all';try{const result=volumeId!==undefined?await api.fetchAdmissionWorkspace(volumeId):await api.fetchAdmissionWorkspace();if(current!==generation||request!==workspaceRequest||disposed)return;workspace.value=result;workspaceUnpackedStale.value=false;waitingRoot.value=result.waitingRoot;if(result.volumes&&result.volumes.length>0){selectedVolumeId.value=result.activeVolumeId??result.volumes.find(v=>v.isDefaultIngestTarget)?.id??result.volumes[0]!.id;}else{selectedVolumeId.value=null;}for(const key of Object.keys(choices))delete choices[key];for(const folder of result.items){const match=folder.matches.length===1?folder.matches[0]:null;choices[folder.name]={selected:false,creator:match?{id:match.creatorId,name:match.creatorName,aliases:[],...(match.owningVolumeId!=null?{owningVolumeId:match.owningVolumeId,owningVolumeName:match.owningVolumeName??null,owningVolumeCanDirectWebIngest:match.owningVolumeCanDirectWebIngest??null,owningVolumeDisabledReason:match.owningVolumeDisabledReason??null}:{})}:null,available:[],directories:[],sourceEvidenceId:null,loading:false,error:'',request:0,dirSearch:'',dirStatusFilter:'all',scopeExpanded:false};}}catch(cause){if(current===generation&&request===workspaceRequest&&!disposed){workspaceReadError.value=cause instanceof Error?cause.message:'等待区读取失败';error.value=workspaceReadError.value;}}finally{if(current===generation&&request===workspaceRequest)loading.value=false;}}
async function onTargetVolumeChange(){if(busy.value||selectedVolumeId.value==null)return;const nextVolId=selectedVolumeId.value;if(workspace.value){workspace.value={...workspace.value,activeVolumeId:nextVolId,unpackedReadySummary:undefined,items:[],waitingRoot:''};}for(const key of Object.keys(choices))delete choices[key];waitingRoot.value='';workspaceReadError.value='';error.value='';await loadWorkspace(nextVolId);}
async function switchToPrimaryForUnpacked(){if(busy.value||loading.value||!unpackedReady.value)return;selectedVolumeId.value=unpackedReady.value.targetVolumeId;await onTargetVolumeChange();}
async function dismissStaleUnpackedReadyJobs(){
  const ids=unpackedReady.value?.staleJobIds??[];
  if(busy.value||loading.value||loadingFolderCount.value||!ids.length)return;
  const current=generation;
  busy.value=true;error.value='';notice.value='';
  let dismissed=0,failed=0;
  try{
    for(const jobId of ids){
      if(current!==generation||disposed)return;
      try{await dismissStaleUpstreamUnpackJob(jobId);dismissed+=1;}
      catch{failed+=1;}
    }
    if(current!==generation||disposed)return;
    await restoreScope(chosenScopes(),current);
    if(current!==generation||disposed)return;
    notifyAdmissionPipelineUpdated({sourceTab:'local',reason:'stale-unpack-dismissed'});
    notice.value=failed>0
      ? `已归档 ${dismissed} 条失效解包记录，另有 ${failed} 条未能归档（可能存在关联进行中批次）。`
      : `已归档 ${dismissed} 条失效解包记录，等待区提示与入库角标已同步更新（未删除任何磁盘文件）。`;
  }finally{
    if(current===generation&&!disposed)busy.value=false;
  }
}
async function selectAndPreviewUnpackedReady(){
  if(busy.value||loading.value||activeVolumeDisabledReason.value)return;
  const plan=unpackedReadyPlan.value;
  if(!plan.scopes.length){
    error.value=plan.skippedCrossVolume>0?'刚解包的博主均归属其他存储卷，无法在当前主存储卷直接核对。':'当前没有可一键核对的刚解包目录。';
    return;
  }
  let current=generation;
  busy.value=true;previewing.value=true;error.value='';
  try{
    const result=await api.previewAdmissionCollection(plan.scopes);
    if(current!==generation||disposed)return;
    current++;
    await openCollection(result.id,undefined,result);
    if(current===generation&&!disposed&&collection.value?.id===result.id){
      const notes:string[]=[];
      if(plan.skippedCrossVolume>0)notes.push(`已跳过 ${plan.skippedCrossVolume} 位跨卷博主`);
      if(plan.skippedDuplicateCreator>0)notes.push(`已跳过 ${plan.skippedDuplicateCreator} 个同博主重复父目录`);
      if(plan.truncatedCreators>0)notes.push(`受单批 100 位博主上限限制，另有 ${plan.truncatedCreators} 位博主请分批`);
      if(plan.truncatedDirs>0)notes.push(`受单博主 500 目录上限限制，已截断 ${plan.truncatedDirs} 个超限目录`);
      notice.value=`已为 ${plan.scopes.length} 位博主的 ${plan.dirCount} 套刚解包图集生成核对草稿（尚未执行入库）${notes.length?`；${notes.join('，')}`:''}。`;
      await loadRecent();
    }
  }catch(cause){
    if(current===generation&&!disposed)error.value=cause instanceof Error?cause.message:'一键生成核对草稿失败';
  }finally{
    if(current===generation&&!disposed){busy.value=false;previewing.value=false;}
  }
}
function selectMatchedCreator(folderName:string,match:AdmissionWorkspace['items'][number]['matches'][number]){setCreator(folderName,{id:match.creatorId,name:match.creatorName,aliases:[],...(match.owningVolumeId!=null?{owningVolumeId:match.owningVolumeId,owningVolumeName:match.owningVolumeName??null,owningVolumeCanDirectWebIngest:match.owningVolumeCanDirectWebIngest??null,owningVolumeDisabledReason:match.owningVolumeDisabledReason??null}:{})});}
function setCreator(name:string,creator:AdmissionCreator){if(busy.value)return;const choice=choices[name];if(!choice)return;choice.request++;choice.creator=creator;choice.selected=false;choice.directories=[];choice.available=[];choice.sourceEvidenceId=null;choice.loading=false;choice.error='';choice.dirSearch='';choice.dirStatusFilter='all';choice.scopeExpanded=false;}
// At most two concurrent read-only requests. Writes and confirmation stay serial.
async function readInPairs<T>(rows:readonly T[],current:number,read:(row:T)=>Promise<void>){
  let index=0;
  const worker=async()=>{
    while(current===generation&&!disposed&&index<rows.length)await read(rows[index++]!);
  };
  const results=await Promise.allSettled([worker(),worker()]);
  for(const result of results)if(result.status==='rejected')throw result.reason;
}
async function readFolderBatch<T>(rows:readonly T[],current:number,read:(row:T)=>Promise<void>){
  selectionProgress.value={done:0,total:rows.length};
  try{
    await readInPairs(rows,current,async row=>{
      await read(row);
      if(current===generation&&!disposed&&selectionProgress.value)selectionProgress.value.done++;
    });
  }finally{if(current===generation)selectionProgress.value=null;}
}
async function selectCreators(incremental:boolean){
  if(busy.value||loading.value||workspaceReadError.value)return;
  const current=generation,counts=new Map<number,number>();
  for(const folder of workspace.value?.items??[]){
    const id=choices[folder.name]?.creator?.id;
    if(folder.selectable&&id)counts.set(id,(counts.get(id)??0)+1);
  }
  const selected=new Set(chosenFolders.value.map(([,choice])=>choice.creator!.id));
  const candidates=visibleFolders.value.filter(folder=>{
    const choice=choices[folder.name],summary=folder.gallerySummary;
    if(incremental&&summary&&summary.totalSubdirs<=summary.existingDirCount)return false;
    return folder.selectable&&choice?.creator&&!choice.selected&&!creatorVolumeMismatchReason(choice.creator)
      &&choice.creator.owningVolumeCanDirectWebIngest!==false&&counts.get(choice.creator.id)===1&&!selected.has(choice.creator.id);
  });
  const room=Math.max(0,100-chosenFolders.value.length);
  let picked=0,dirs=0,skipped=0,failed=0;
  busy.value=true;
  notice.value='';
  try{
    await readFolderBatch(candidates.slice(0,room),current,async folder=>{
      await toggleFolder(folder.name,true,true);
      if(current!==generation||disposed)return;
      const choice=choices[folder.name];
      if(choice.error)failed++;
      else if(incremental&&!choice.directories.length){choice.selected=false;skipped++;}
      else{picked++;dirs+=choice.directories.length;}
    });
    if(current!==generation||disposed)return;
    notice.value=`已补选 ${picked} 位博主 · ${dirs} 个目录。保留原有选择，跳过身份不明和跨卷博主。`
      +(skipped?`另有 ${skipped} 位没有可选的新目录。`:'')
      +(failed?`${failed} 位目录读取失败，请重试或取消勾选。`:'')
      +(candidates.length>room?'每批最多 100 位，其余请分批检查。':'');
  }finally{if(current===generation)busy.value=false;}
}
function retryFolder(name:string){
  const choice=choices[name];
  if(choice.retryPreserve)return toggleFolder(name,true,false,'preserve',choice.directories);
  return toggleFolder(name,true);
}
async function toggleFolder(name:string,selected:boolean,restoring=false,selectionMode:'default'|'all'|'preserve'='default',preservedDirectories?:readonly string[]){
  if(busy.value&&!restoring)return;
  const choice=choices[name];
  if(!choice?.creator)return;
  if(selected&&!restoring&&creatorVolumeMismatchReason(choice.creator))return;
  choice.selected=selected;
  const request=++choice.request,current=generation;
  if(!selected||selectionMode!=='preserve'){choice.directories=[];choice.retryPreserve=false;}
  if(!selected){choice.loading=false;choice.scopeExpanded=false;return;}
  choice.loading=true;choice.error='';
  // Preserve even an intentionally empty scope across a failed enumeration.
  if(selectionMode==='preserve'&&preservedDirectories)choice.directories=[...preservedDirectories];
  try{
    const result=selectedVolumeId.value!=null?await api.fetchAdmissionDirectories(choice.creator.id,name,selectedVolumeId.value):await api.fetchAdmissionDirectories(choice.creator.id,name);
    if(current!==generation||request!==choice.request||choices[name]!==choice||disposed)return;
    if(result.root!==workspace.value?.waitingRoot || result.parent!==name || result.creator.id!==choice.creator.id ||
       (result.targetVolumeId??null)!==(workspace.value?.activeVolumeId??selectedVolumeId.value)){
      throw new Error('目录来源与当前等待区或博主不符，请重新读取等待区并核对目标卷。');
    }
    choice.available=[...result.items];
    choice.retryPreserve=false;
    if(selectionMode==='preserve'&&preservedDirectories){
      choice.available=retainMissingDirectories(choice.available,preservedDirectories);
    }else if(selectionMode==='all'){
      choice.directories=result.items.filter(item=>item.selectable).map(item=>item.name);
    }else{
      choice.directories=defaultAdmissionDirSelection(result.items);
    }
    choice.dirStatusFilter=defaultAdmissionDirStatusFilter(choice.available,selectionMode==='preserve'?preservedDirectories:undefined);
    const selectedNames=new Set(choice.directories);
    const shortReview=workspace.value?.items.length===1 && choice.available.some(item=>item.galleryStatus==='title_exact'||item.galleryStatus==='title_similar')
      && (choice.dirStatusFilter==='attention' ? choice.available.filter(isAttentionAdmissionDirectory).length : choice.available.length)<=8;
    choice.scopeExpanded=editingScope.value||shortReview||choice.directories.length>MAX_DIRECTORIES_PER_CREATOR
      ||choice.available.some(item=>!item.selectable&&selectedNames.has(item.name));
  }catch(cause){
    if(current===generation&&request===choice.request&&!disposed){
      choice.available=[];
      choice.retryPreserve=selectionMode==='preserve';
      choice.error=cause instanceof Error?cause.message:'目录读取失败';
      choice.scopeExpanded=true;
    }
  }finally{
    if(current===generation&&request===choice.request)choice.loading=false;
  }
}
function selectableFolderDirectories(name:string){return choices[name]?.available.filter(item=>item.selectable)??[];}
function allSelected(name:string){
  const value=choices[name],available=selectableFolderDirectories(name);
  if(!available.length||value.directories.length<available.length)return false;
  const selected=new Set(value.directories);
  return available.every(item=>selected.has(item.name));
}
function isNonGallerySelected(name:string){const value=choices[name];if(!value)return false;const target=nonGalleryAdmissionDirSelection(value.available),selected=new Set(value.directories);return target.length>0&&selected.size===target.length&&target.every(dir=>selected.has(dir));}
function isAllInGalleryFolder(name:string){const value=choices[name];if(!value||value.loading||value.error)return false;const selectable=selectableFolderDirectories(name);return selectable.length>0&&selectable.every(item=>item.galleryStatus==='in_gallery_disk');}
function toggleScopeDetails(name:string){const choice=choices[name];if(choice)choice.scopeExpanded=!choice.scopeExpanded;}
function onScopeDetailsToggle(name:string,event:Event){const choice=choices[name];if(choice)choice.scopeExpanded=(event.target as HTMLDetailsElement).open;}
function selectFolderDirectories(name:string,selected:boolean){if(busy.value)return;const choice=choices[name];choice.directories=selected?choice.available.filter(item=>item.selectable).map(item=>item.name):[];}
function selectFolderNotInGallery(name:string){if(busy.value)return;const choice=choices[name];choice.directories=nonGalleryAdmissionDirSelection(choice.available);}
function selectFolderStrictNew(name:string){if(busy.value)return;const choice=choices[name];choice.directories=choice.available.filter(item=>item.selectable&&item.galleryStatus!=='in_gallery_disk'&&item.galleryStatus!=='title_exact').map(item=>item.name);}
function hasDirectoryGalleryStatus(name:string){return choices[name]?.available.some(item=>!!item.galleryStatus)??false;}
function hasInGalleryDirectories(name:string){return choices[name]?.available.some(item=>item.galleryStatus==='in_gallery_disk')??false;}
function hasGalleryMatchDirectories(name:string){
  const items=choices[name].available;
  return items.some(item=>item.galleryStatus==='title_exact')&&items.some(item=>isUnseenAdmissionDirectory(item)||(item.selectable&&item.galleryStatus==='title_similar'));
}
function countDirStatus(name:string,filterKey:AdmissionDirStatusFilter){const list=choices[name]?.available??[];if(filterKey==='all')return list.length;if(filterKey==='attention')return list.filter(isAttentionAdmissionDirectory).length;if(filterKey==='new')return list.filter(isUnseenAdmissionDirectory).length;if(filterKey==='in_gallery_disk')return list.filter(d=>d.galleryStatus==='in_gallery_disk').length;return list.filter(d=>d.galleryStatus==='title_exact'||d.galleryStatus==='title_similar').length;}

async function saveSettings(){const nextRoot=waitingRoot.value.trim();if(busy.value||!nextRoot||waitingRootSaveDisabledReason.value)return;const current=generation;const targetVol=activeVolume.value;const reloadVolumeId=targetVol&&!targetVol.isPrimary?targetVol.id:(selectedVolumeId.value??undefined);busy.value=true;error.value='';try{if(targetVol&&!targetVol.isPrimary){await updateStorageVolume(targetVol.id,{waitingRootPath:nextRoot});}else{await api.saveAdmissionSettings(nextRoot);}if(current===generation&&!disposed){waitingRootManualOpen.value=false;await loadWorkspace(reloadVolumeId);}}catch(cause){if(current===generation)error.value=cause instanceof Error?cause.message:'设置保存失败';}finally{if(current===generation)busy.value=false;}}
async function loadRecent(page=1){const request=++recentRequest;recentLoading.value=true;recentError.value='';try{const result=await api.fetchAdmissionCollections(page);if(request===recentRequest&&!disposed)recent.value=result;}catch(cause){if(request===recentRequest&&!disposed)recentError.value=cause instanceof Error?cause.message:'入库记录读取失败';}finally{if(request===recentRequest&&!disposed)recentLoading.value=false;}}
async function readItems(batch:BatchContext['batch'],current:number):Promise<BatchContext|undefined>{
  const items:AdmissionItem[]=[];
  let page=1,total=Infinity;
  while(items.length<total){
    const result=await api.fetchAdmissionItems(batch.id,page++,100);
    if(current!==generation||disposed)return;
    items.push(...result.items);
    total=result.total;
    if(!result.items.length&&items.length<total)throw new Error('目录明细不完整，请重新读取。');
  }
  const previous=contexts[batch.id];
  const context:BatchContext={batch,items,actions:{...previous?.actions},works:{...previous?.works}};
  for(const item of items){
    if(context.actions[item.key])continue;
    const suggested=batch.state==='draft'?item.suggestedAction:undefined;
    const work=suggested?.action==='existing'?item.candidates.find(work=>work.workId===suggested.workId):undefined;
    context.actions[item.key]=normalizeAdmissionScopeAction(item,suggested&&(suggested.action!=='existing'||work)
      ?{...suggested,key:item.key,selectionOrigin:'manual',approvedAds:[...(suggested.approvedAds??[])],acceptSourceIds:[...(suggested.acceptSourceIds??[])]}
      :{...admissionAction(item,'defer'),selectionOrigin:'automatic'});
    if(work)context.works[item.key]=work;
  }
  return context;
}
async function readAllItems(batches:AdmissionCollection['batches'],current:number){
  if(!batches.length)return;
  itemsLoading.value=true;
  const stampBeforeFetch=getAdvertisementRulesMutationStamp();
  const draft=collection.value?.state==='draft';
  const loaded=new Map<string,BatchContext>();
  const failed:string[]=[];
  try{
    await readInPairs(batches,current,async batch=>{
      try{
        const context=await readItems(batch,current);
        if(context)loaded.set(batch.id,context);
      }catch(cause){
        if(draft)throw cause;
        failed.push(batch.creatorName);
      }
    });
    if(current!==generation||disposed)return;
    // Never show stale checkpoint actions beneath a newer summary. A missing child
    // is retried by the next poll even if the aggregate has already completed.
    for(const batch of batches){
      const context=loaded.get(batch.id);
      if(context)contexts[batch.id]=context;
      else delete contexts[batch.id];
    }
    detailsError.value=failed.length?`${failed.slice(0,3).join('、')}${failed.length>3?' 等':''}的目录明细未同步（共 ${failed.length} 位）。`:'';
    if(draft)adRulesStampAtLoad=stampBeforeFetch;
  }finally{if(current===generation)itemsLoading.value=false;}
}
function stopPoll(){if(timer)clearTimeout(timer);timer=undefined;}
function schedulePoll(){
  stopPoll();
  if((active.value||detailsError.value)&&!disposed&&pageActive&&routeCurrent.value&&pollFailures.value<3&&!document.hidden)
    timer=setTimeout(()=>void refreshCollection(true),2500);
}
async function openCollection(id:string,previous?:RepreviewEntry[],prefetched?:AdmissionCollection){
  showCompletedResults.value=false;showHistory.value=false;reviewPanel.value=null;showDuplicateBatchConfirm.value=false;pendingFromUnpackSwitch.value=false;undoStack.value=[];focusedItemKey.value='';
  saveDraft();resetProgress();const current=++generation;busy.value=false;previewing.value=false;stopPoll();collection.value=null;editingScope.value=false;pending.value=null;showConfirm.value=false;showResume.value=false;confirmed.value=false;adsConfirmed.value=false;error.value='';notice.value='';page.value=1;group.value='all';issueFilter.value='all';sortMode.value='triage';reviewFilter.value='pending';reviewSearch.value='';for(const key of Object.keys(contexts))delete contexts[key];for(const key of Object.keys(choices))delete choices[key];
  try {
    const result=prefetched??await api.fetchAdmissionCollection(id);if(current!==generation||disposed)return;
    // A superseded waiting-area read must not keep this batch's next-step shortcut locked.
    loading.value=false;
    collection.value=result;activeBatchId.value='all';
    await readAllItems(result.batches,current);if(current!==generation||disposed)return;
    if(result.state==='draft'){
      const restored=previous?carryRepreviewChoices(previous,repreviewEntries()):restoreAdmissionDraft(id,draftEntries());
      for(const entry of restored){contexts[entry.batchId].actions[entry.key]=entry.action;if(entry.work)contexts[entry.batchId].works[entry.key]=entry.work;}
      restorePending();
      if(!pending.value)selectSafe(new Set(restored.map(entry=>`${entry.batchId}:${entry.key}`)));
      if(reviewEntries.value.length>0&&reviewEntries.value.filter(needsAttention).length===0&&selectedCount.value>0){
        reviewFilter.value='selected';
      }
    }else {setPending(null);clearAdmissionDraft(id);}
    rememberAdmissionCollection(id);saveDraft();
    await router.replace({query:admissionScopeQuery(route.query,{collection:id}),hash:typeof route.query.collection==='string'&&route.query.collection!==id?'':route.hash});
    if(current===generation&&!disposed){pollFailures.value=detailsError.value?1:0;schedulePoll();}
  }catch(cause){
    if(current!==generation||disposed)return;
    collection.value=null;
    if(cause instanceof RequestError&&[403,404].includes(cause.status)){if(lastAdmissionCollection()===id)rememberAdmissionCollection(null);clearAdmissionDraft(id);}
    await loadWorkspace();if(current===generation&&!disposed)error.value=cause instanceof Error?cause.message:'批次读取失败';
  }
}
function notifyIfCollectionCompleted(prevState:AdmissionCollection['state'],prevCompleted:number,result:AdmissionCollection,finishedFinalizing=false){
  const newlyCompleted=(result.totals.completed>prevCompleted)||(prevState!=='completed'&&result.state==='completed')||(prevState!==result.state&&['partial','interrupted'].includes(result.state)&&result.totals.completed>0);
  if(newlyCompleted||finishedFinalizing){
    workspaceUnpackedStale.value=true;
    notifyAdmissionPipelineUpdated({sourceTab:'local',reason:'local_collection_completed'});
  }
}
async function refreshCollection(poll=false){
  if(!collection.value||refreshing.value||itemsLoading.value||busy.value)return;
  stopPoll();
  saveDraft();
  const current=generation,previousCollection=collection.value;
  refreshing.value=true;
  try{
    const result=await api.fetchAdmissionCollection(previousCollection.id);
    if(current!==generation||disposed)return;
    saveDraft();
    const previous=result.state==='draft'?draftEntries():[];
    const finishedFinalizing=!!previousCollection.finalizing&&!result.finalizing;
    const refreshAll=finishedFinalizing&&!previousCollection.batches.some(child=>child.finalizing);
    const changed=result.batches.filter(batch=>{
      const old=contexts[batch.id]?.batch;
      return !poll||refreshAll||!old||old.state!==batch.state||old.updatedAt!==batch.updatedAt||!!old.finalizing!==!!batch.finalizing
        ||JSON.stringify(old.totals)!==JSON.stringify(batch.totals)||JSON.stringify(old.currentTotals)!==JSON.stringify(batch.currentTotals);
    });
    collection.value=result;
    if(result.state!=='draft')setPending(null);
    notifyIfCollectionCompleted(previousCollection.state,previousCollection.totals.completed,result,finishedFinalizing);
    await readAllItems(changed,current);
    if(current!==generation||disposed)return;
    if(result.state==='draft'&&!pending.value){
      for(const entry of carryRefreshedChoices(previous,draftEntries())){
        const context=contexts[entry.batchId];
        context.actions[entry.key]=entry.action;
        delete context.works[entry.key];
        if(entry.work)context.works[entry.key]=entry.work;
      }
      saveDraft();
    }
    progressError.value='';
    pollFailures.value=detailsError.value?pollFailures.value+1:0;
  }catch(cause){
    if(current!==generation||disposed)return;
    pollFailures.value++;
    if(!poll||pollFailures.value>=3)progressError.value=cause instanceof Error?cause.message:'状态读取失败';
  }finally{
    if(current===generation&&!disposed){refreshing.value=false;schedulePoll();}
  }
}
type RestoreScopeOrigin=
  | {mode:'step1'}
  | {mode:'collection';batches:readonly (AdmissionBatch & {parent:string})[]};
function normalizeAdmissionPath(raw:string):{value:string;caseInsensitive:boolean}{
  const trimmed=raw.trim().replace(/\\/g,'/');
  if(!trimmed)return {value:'',caseInsensitive:false};
  const isWindowsPath=/^[a-z]:/i.test(trimmed)||trimmed.startsWith('//');
  const stripped=trimmed==='/'?'/':trimmed.replace(/\/+$/u,'');
  return {value:isWindowsPath?stripped.toLowerCase():stripped,caseInsensitive:isWindowsPath};
}
function matchesBatchWaitingRoot(batchInputRoot:string,batchParent:string,liveWaitingRoot:string):boolean{
  const live=normalizeAdmissionPath(liveWaitingRoot);
  const input=normalizeAdmissionPath(batchInputRoot);
  if(!live.value||!input.value)return false;
  if(input.value===live.value)return true;
  const trimmedParent=batchParent.trim().replace(/\\/g,'/').replace(/^\/+|\/+$/gu,'');
  if(!trimmedParent)return false;
  const normalizedParent=live.caseInsensitive||input.caseInsensitive?trimmedParent.toLowerCase():trimmedParent;
  const expectedChild=live.value==='/'?`/${normalizedParent}`:`${live.value}/${normalizedParent}`;
  return input.value===expectedChild;
}
async function restoreScope(scopes:AdmissionPreviewInput[],current:number,expandScopes=false,origin:RestoreScopeOrigin={mode:'step1'}):Promise<boolean>{
  const scopeVolumeIds=Array.from(new Set(scopes.map(s=>s.targetVolumeId).filter((v):v is number=>v!=null)));
  if(origin.mode==='collection'&&scopeVolumeIds.length>1){
    error.value='原草稿包含多个目标卷范围，无法在单卷编辑视图带入，请新建批次分别核对。';
    return false;
  }
  const targetVolumeId=origin.mode==='collection'?scopeVolumeIds[0]:(scopes[0]?.targetVolumeId??selectedVolumeId.value??undefined);
  const previousChoices=origin.mode==='step1'?new Map(chosenFolders.value):new Map<string,FolderChoice>();
  const previousRoot=origin.mode==='step1'?workspace.value?.waitingRoot:undefined;
  const previousVolume=origin.mode==='step1'?(workspace.value?.activeVolumeId??selectedVolumeId.value):undefined;
  await loadWorkspace(targetVolumeId);if(current!==generation||disposed||workspaceReadError.value)return false;
  const volume=workspace.value?.activeVolumeId??selectedVolumeId.value;
  const liveWaitingRoot=workspace.value?.waitingRoot??'';
  if(origin.mode==='collection'){
    const volumeMismatch=scopes.length>0&&targetVolumeId!=null&&targetVolumeId!==volume;
    const rootMismatch=scopes.length>0&&origin.batches.some(batch=>typeof batch.inputRoot==='string'&&batch.inputRoot.trim().length>0&&!matchesBatchWaitingRoot(batch.inputRoot,batch.parent,liveWaitingRoot));
    if(volumeMismatch||rootMismatch){
      error.value='等待区或目标卷已变化，原草稿范围未带入。当前仍停留在原草稿核对页，请新建批次重新选择博主和目录。';
      return false;
    }
  }else if(scopes.length && ((previousChoices.size && (previousRoot!==liveWaitingRoot || previousVolume!==volume)) ||
     (targetVolumeId!=null && targetVolumeId!==volume))){
    error.value='等待区或目标卷已变化，原选择未带入。请重新选择博主和目录。';
    return false;
  }
  await readFolderBatch(scopes,current,async scope=>{
    const entry=collection.value?.batches.find(row=>row.creatorId===scope.creatorId&&row.parent===scope.parent);
    if(!choices[scope.parent]){
      workspace.value?.items.push({name:scope.parent,selectable:true,reason:'原等待区目录已不存在，可取消后选择其他目录。',matches:[]});
      choices[scope.parent]={selected:false,creator:null,available:[],directories:[],sourceEvidenceId:null,loading:false,error:'',request:0,dirSearch:'',dirStatusFilter:'all',scopeExpanded:false};
    }
    const choice=choices[scope.parent];
    const prior=previousChoices.get(scope.parent);
    const previous=prior?.creator;
    // An initial read failure has no selection yet. A successfully emptied scope must stay empty.
    const unread=previous?.id===scope.creatorId&&prior?.error&&!prior.retryPreserve&&!scope.directories.length;
    const matched=choice.creator?.id===scope.creatorId?choice.creator:previous?.id===scope.creatorId?previous:null;
    choice.creator={...(matched??{aliases:[]}),id:scope.creatorId,name:entry?.creatorName??matched?.name??`博主 #${scope.creatorId}`,aliases:matched?.aliases??[]};
    choice.selected=true;choice.sourceEvidenceId=scope.sourceEvidenceId??null;
    await toggleFolder(scope.parent,true,true,unread?'default':'preserve',scope.directories);
    if(current!==generation||disposed||choice.error)return;
    if(expandScopes)choice.scopeExpanded=true;
  });
  return current===generation&&!disposed;
}
async function editScope(){
  if(locked.value||collection.value?.state!=='draft')return;
  saveDraft();const current=generation,id=collection.value.id,batches=collection.value.batches;busy.value=true;error.value='';
  try{const result=await api.fetchAdmissionCollectionScope(id);if(current!==generation||disposed)return;const restored=await restoreScope(result.scopes,current,true,{mode:'collection',batches});if(current===generation&&!disposed&&restored)editingScope.value=true;}
  catch(cause){if(current===generation)error.value=cause instanceof Error?cause.message:'原导入范围读取失败';}
  finally{if(current===generation)busy.value=false;}
}
function cancelScopeEdit(){if(!busy.value)editingScope.value=false;}
async function refreshScope(){
  if(busy.value||loading.value||loadingFolderCount.value)return;const current=generation,scopes=chosenScopes();busy.value=true;
  try{await restoreScope(scopes,current,editingScope.value,{mode:'step1'});}finally{if(current===generation)busy.value=false;}
}
async function preview(){
  if(busy.value||scopeError.value||!directoryCount.value)return;let current=generation;const prior=editingScope.value&&collection.value?.state==='draft'?{id:collection.value.id,entries:repreviewEntries()}:null;
  busy.value=true;previewing.value=true;error.value='';
  try{const scopes=chosenScopes(),result=prior?await api.repreviewAdmissionCollection(prior.id,scopes):await api.previewAdmissionCollection(scopes);if(current!==generation||disposed)return;
    current++;await openCollection(result.id,prior?.entries,result);if(current===generation&&!disposed){notice.value=prior?'已生成新预览；依据未变的选择保留，变化项请重新核对。原草稿仍保留。':'';await loadRecent();}}
  catch(cause){if(current===generation&&!disposed)error.value=cause instanceof Error?cause.message:'预览失败';}finally{if(current===generation&&!disposed){busy.value=false;previewing.value=false;}}
}
async function repreviewFiles(){
  if(locked.value||collection.value?.state!=='draft')return;saveDraft();const id=collection.value.id,previous=repreviewEntries();let current=generation;busy.value=true;error.value='';
  try{const result=await api.refreshAdmissionCollectionDirectories(id);if(current!==generation||disposed)return;current++;await openCollection(result.id,previous);
    if(current===generation&&!disposed&&collection.value?.id===result.id){const priorSelected=new Set(previous.filter(row=>isAdmissionSelected(row.action)).map(row=>`${row.creatorId}:${row.parent}:${row.item.sourceRelativePath}`));const selected=repreviewEntries().filter(row=>isAdmissionSelected(row.action)&&!priorSelected.has(`${row.creatorId}:${row.parent}:${row.item.sourceRelativePath}`)).length;const changes=collection.value.directoryRefresh;notice.value=`已重新读取并核对：${changes?`新增目录 ${changes.added.length} 个、移出目录 ${changes.removed.length} 个；`:''}`+(collection.value.totals.total===0?'已无待入库目录，原草稿和历史执行记录保持。':`新增选中 ${selected} 个，当前 ${selectedCount.value} 个入库、${deferredCount.value} 个暂缓。依据仍适用的人工决定和已有广告取消保留；新目录请核对后统一确认。`);await loadRecent();}}
  catch(cause){if(current===generation&&!disposed)error.value=cause instanceof Error?cause.message:'重新读取并核对失败';}finally{if(current===generation&&!disposed)busy.value=false;}
}
async function continueRemaining(){
  if(!collection.value||busy.value||active.value||collection.value.state==='draft'||!collection.value.remainingCount)return;
  const id=collection.value.id;let current=generation;busy.value=true;error.value='';
  try{const result=await api.previewRemainingAdmissionCollection(id);if(current!==generation||disposed)return;current++;await openCollection(result.id);
    if(current===generation&&!disposed&&collection.value?.id===result.id){notice.value='已打开剩余项的后续核对草稿。原暂缓选择保留，请核对作品边界后再确认；不会自动执行。';await loadRecent();}}
  catch(cause){if(current===generation&&!disposed)error.value=cause instanceof Error?cause.message:'剩余目录核对暂不可用';}
  finally{if(current===generation&&!disposed)busy.value=false;}
}
async function cleanupParents(){
  if(!collection.value||busy.value||active.value||collection.value.state==='draft')return;
  const current=generation,id=collection.value.id;busy.value=true;error.value='';
  try{const result=await api.cleanupAdmissionCollectionParents(id);if(current!==generation||disposed)return;collection.value=result;notice.value='本批空目录检查完成，请查看各博主的清理结果；非空目录保持。';await loadRecent();}
  catch(cause){if(current===generation&&!disposed)error.value=cause instanceof Error?cause.message:'空目录清理失败';}
  finally{if(current===generation&&!disposed)busy.value=false;}
}
function selectSafe(restored?:Set<string>){
  if(locked.value)return;
  for(const context of Object.values(contexts))for(const item of context.items){
    if(restored&&(restored.has(`${context.batch.id}:${item.key}`)||item.suggestedAction))continue;
    if(isAdmissionSafeCandidate(item)&&context.actions[item.key]?.action==='defer'&&context.actions[item.key]?.selectionOrigin==='automatic')
      context.actions[item.key]={...admissionAction(item,'new',context.actions[item.key]),selectionOrigin:'automatic',reason:'检查后预选未发现候选的作品，待用户最终确认'};
  }
  adsConfirmed.value=false;saveDraft();
}
async function execute(){if(!collection.value||busy.value||refreshing.value||resultsPending.value||selectionError.value)return;saveDraft();const current=generation,id=collection.value.id,prevState=collection.value.state,prevCompleted=collection.value.totals.completed;busy.value=true;error.value='';try{const input:AdmissionCollectionExecuteInput=pending.value??{requestKey:crypto.randomUUID(),confirmed:true,batches:collection.value.batches.map(batch=>{const entries=entriesFor(contexts[batch.id]);return {batchId:batch.id,acceptExistingVersion:true,advertisementDisposition:'recycle_bin' as const,actions:admissionPayload(entries,true),...(entries.some(entry=>isAdmissionSelected(entry.action)&&entry.action.approvedAds?.length)?{adsConfirmed:true as const}:{})};})};setPending(input);const result=await api.executeAdmissionCollection(id,input);if(current!==generation||disposed)return;collection.value=result;workspaceUnpackedStale.value=true;undoStack.value=[];setPending(null);showConfirm.value=false;notifyIfCollectionCompleted(prevState,prevCompleted,result);await readAllItems(result.batches,current);if(current!==generation||disposed)return;progressError.value='';pollFailures.value=detailsError.value?1:0;schedulePoll();void loadRecent();}catch(cause){if(current!==generation||disposed)return;error.value=cause instanceof RequestError&&cause.status===413?'本批确认内容超过上限，请分小批；服务端未接受本次执行。':cause instanceof Error?cause.message:'回执未确认';if(definitive(cause))setPending(null);}finally{if(current===generation&&!disposed)busy.value=false;}}
async function resume(){
  if(!collection.value||busy.value||refreshing.value||resultsPending.value||hasLaterCompletion.value)return;
  const current=generation,id=collection.value.id,prevState=collection.value.state,prevCompleted=collection.value.totals.completed;
  const key=`${storageKey(id)}:resume`;
  busy.value=true;
  error.value='';
  let requestKey:string;
  try{requestKey=localStorage.getItem(key)||crypto.randomUUID();localStorage.setItem(key,requestKey);}
  catch{requestKey=crypto.randomUUID();}
  const clearReceipt=()=>{
    try{if(localStorage.getItem(key)===requestKey)localStorage.removeItem(key);}catch{/* Server receipt persists. */}
  };
  try{
    const result=await api.resumeAdmissionCollection(id,{requestKey,confirmed:true});
    clearReceipt();
    if(current!==generation||disposed)return;
    collection.value=result;
    showResume.value=false;
    notifyIfCollectionCompleted(prevState,prevCompleted,result);
    // A replay of an acknowledged request may already have a terminal summary.
    if(result.state!=='queued'&&result.state!=='running'){
      await readAllItems(result.batches,current);
      if(current!==generation||disposed)return;
    }
    progressError.value='';
    pollFailures.value=detailsError.value?1:0;
    schedulePoll();
  }catch(cause){
    if(definitive(cause))clearReceipt();
    if(current===generation&&!disposed)error.value=cause instanceof Error?cause.message:'继续失败';
  }finally{if(current===generation&&!disposed)busy.value=false;}
}
async function startNew(){
  saveDraft();resetProgress();generation++;stopPoll();busy.value=false;previewing.value=false;rememberAdmissionCollection(null);collection.value=null;editingScope.value=false;pending.value=null;pendingFromUnpackSwitch.value=false;undoStack.value=[];focusedItemKey.value='';showConfirm.value=false;showResume.value=false;showDuplicateBatchConfirm.value=false;confirmed.value=false;adsConfirmed.value=false;error.value='';startingNew=true;
  for(const key of Object.keys(contexts))delete contexts[key];
  // The previous batch's folders cannot be used while a fresh read is pending or failed.
  workspace.value=null;waitingRoot.value='';selectedVolumeId.value=null;workspaceReadError.value='';
  for(const key of Object.keys(choices))delete choices[key];
  try {await router.replace({query:admissionScopeQuery(route.query),hash:''});await loadWorkspace();}finally{startingNew=false;}
}
async function previewNextUnpacked(){
  if(busy.value||refreshing.value||loading.value||active.value||resultsPending.value||!collection.value||collection.value.state==='draft')return;
  const nextGeneration=generation+1;
  await startNew();
  // The badge is a hint only. Always rebuild the scope from a fresh waiting-area read.
  if(nextGeneration!==generation||disposed||!pageActive||!routeCurrent.value||!unpackedReady.value||unpackedReady.value.onOtherVolume)return;
  if(unpackedReadyPlan.value.scopes.length)await selectAndPreviewUnpackedReady();
}
async function confirmFromUnpackStartNew(){pendingFromUnpackSwitch.value=false;await startNew();}
function refreshDraftIfAdRulesMutated(){
  if(disposed||!pageActive||!routeCurrent.value||(typeof document!=='undefined'&&document.hidden))return;
  if(!collection.value||collection.value.state!=='draft'||busy.value||itemsLoading.value||pending.value)return;
  if(getAdvertisementRulesMutationStamp()===adRulesStampAtLoad)return;
  showDuplicateBatchConfirm.value=false;
  undoStack.value=[];
  confirmed.value=false;
  adsConfirmed.value=false;
  void refreshCollection(false);
}
function visible(){if(document.hidden)stopPoll();else{schedulePoll();refreshDraftIfAdRulesMutated();}}
const unsubscribeAdRulesSync=subscribeAdvertisementRulesMutation(()=>{refreshDraftIfAdRulesMutated();});
onDeactivated(()=>{showHistory.value=false;reviewPanel.value=null;showDuplicateBatchConfirm.value=false;pendingFromUnpackSwitch.value=false;pageActive=false;wasDeactivated=true;saveDraft();stopPoll();});
// restoreScope preserves checked directories, but not a typed path or a
// manual creator choice whose folder hasn't been checked yet.
function hasUnsavedWaitingInput(){
  const current=workspace.value;
  return !!current&&(waitingRoot.value!==current.waitingRoot||current.items.some(folder=>{
    const choice=choices[folder.name];
    return choice&&!choice.selected&&choice.creator?.id!==(folder.matches.length===1?folder.matches[0]?.creatorId:undefined);
  }));
}
// A read can finish after reactivation. Only refresh an untouched first step.
function refreshWaitingOnReturn(){
  if(!wasDeactivated||!pageActive||!routeCurrent.value||!workspaceOutdated.value||disposed||busy.value||loading.value)return;
  if(startingNew||collection.value||editingScope.value||anyModalOpen.value||route.query.from==='unpack'||route.query.collection!==undefined)return;
  if(!workspace.value||workspaceReadError.value||chosenFolders.value.length||hasUnsavedWaitingInput())return;
  void refreshScope();
}
watch([loading,busy],refreshWaitingOnReturn);
onActivated(()=>{
  pageActive=true;
  if(!wasDeactivated||!routeCurrent.value||busy.value)return;
  if(collection.value){
    if(collection.value.state!=='draft')void refreshCollection(true);
    else refreshDraftIfAdRulesMutated();
    return;
  }
  refreshWaitingOnReturn();
});
watch([group,issueFilter,sortMode,pageSize,reviewFilter,reviewSearch,activeBatchId],()=>{if(suppressNextPageReset){suppressNextPageReset=false;return;}page.value=1;});
watch([()=>filteredReviewEntries.value.length,pageSize],()=>{page.value=Math.min(page.value,Math.max(1,Math.ceil(filteredReviewEntries.value.length/pageSize.value)));});
watch(()=>[route.query.collection,route.query.from] as const,async ([id,from])=>{
  if(!routeCurrent.value)return;
  // A hand-off or an unscoped return must not replace an in-flight receipt,
  // even when tab storage is unavailable or all selected items already finished.
  if(!startingNew&&collection.value&&collection.value.state!=='draft'&&(active.value||detailsError.value||busy.value||itemsLoading.value)
    &&(id===undefined||(from==='unpack'&&id===collection.value.id))){
    const current=generation;
    await router.replace({query:admissionScopeQuery(route.query,{collection:collection.value.id}),hash:route.hash});
    if(current===generation&&!disposed&&!refreshing.value)schedulePoll();
    return;
  }
  if(from==='unpack'){
    if(startingNew)return;
    if(collection.value?.state==='draft'){
      pendingFromUnpackSwitch.value=true;
      await router.replace({query:admissionScopeQuery(route.query,{collection:collection.value.id}),hash:route.hash});
      return;
    }
    if(!collection.value&&(chosenFolders.value.length||hasUnsavedWaitingInput())&&typeof id!=='string'){
      // Keep the user's exact creator / source / directory choices on a staging hand-off.
      rememberAdmissionCollection(null);
      await router.replace({query:admissionScopeQuery(route.query),hash:route.hash});
      if(disposed||!routeCurrent.value||collection.value)return;
      if(hasUnsavedWaitingInput())seenPipelineDirtyVersion.value=undefined;
      else await refreshScope();
      return;
    }
    const targetId=typeof id==='string'?id:lastAdmissionCollection();
    if(targetId){
      if(targetId===collection.value?.id){
        await startNew();
        return;
      }
      const current=++generation;
      try{
        const inspected=await api.fetchAdmissionCollection(targetId);
        if(current!==generation||disposed||!routeCurrent.value)return;
        if(inspected.state==='draft'||isCollectionActive(inspected)){
          await openCollection(targetId,undefined,inspected);
          const opened:AdmissionCollection|null=collection.value;
          if(!disposed&&routeCurrent.value&&opened?.id===targetId&&opened.state==='draft'){
            pendingFromUnpackSwitch.value=true;
          }
          return;
        }
      }catch(cause){
        if(current!==generation||disposed)return;
        if(cause instanceof RequestError&&[403,404].includes(cause.status)){
          if(lastAdmissionCollection()===targetId)rememberAdmissionCollection(null);
          clearAdmissionDraft(targetId);
        }else{
          error.value=cause instanceof Error?cause.message:'批次状态读取失败';
          await router.replace({query:admissionScopeQuery(route.query,{collection:targetId}),hash:route.hash});
          return;
        }
      }
    }
    await startNew();
    return;
  }
  if(typeof id==='string'){if(id!==collection.value?.id)await openCollection(id);}
  else if(id===undefined){
    if(startingNew)return;
    const remembered=lastAdmissionCollection();
    if(remembered){
      if(remembered!==collection.value?.id){
        if(sharedAdmissionPipelineState.hasSummary&&sharedAdmissionPipelineState.unpackedReadyCount>0){
          const current=++generation;
          try{
            const inspected=await api.fetchAdmissionCollection(remembered);
            if(current!==generation||disposed||!routeCurrent.value)return;
            if(inspected.state==='completed'&&!isCollectionActive(inspected)){
              rememberAdmissionCollection(null);
              await loadWorkspace();
              return;
            }
            await openCollection(remembered,undefined,inspected);
          }catch{
            if(current!==generation||disposed)return;
            await openCollection(remembered);
          }
        }else{
          await openCollection(remembered);
        }
      }else if(collection.value?.state==='completed'&&!active.value&&sharedAdmissionPipelineState.hasSummary&&sharedAdmissionPipelineState.unpackedReadyCount>0){
        rememberAdmissionCollection(null);
        await startNew();
      }else{
        await router.replace({query:admissionScopeQuery(route.query,{collection:remembered}),hash:route.hash});
      }
    }
    else if(collection.value)await startNew();
    else if(!workspace.value&&!loading.value)await loadWorkspace();
  }
},{immediate:true});
void loadRecent();document.addEventListener('visibilitychange',visible);window.addEventListener('pagehide',saveDraft);
onBeforeUnmount(()=>{saveDraft();disposed=true;generation++;stopPoll();unsubscribeAdRulesSync();document.removeEventListener('visibilitychange',visible);window.removeEventListener('pagehide',saveDraft);});
</script>

<style scoped>
.steps button{padding:0;border:0;border-radius:0;background:transparent;font:inherit;color:inherit}.steps .current button:disabled{opacity:1}.steps button:not(:disabled):hover{color:var(--accent,#7764b0)}
.review-statuses{display:flex;flex-wrap:wrap;gap:.45rem;margin:.7rem 0}.review-statuses button{border-color:transparent;background:transparent}.review-statuses button[aria-pressed=true]{background:#008cff12;border-color:var(--accent,#008cff);color:var(--accent,#008cff)}.review-statuses span{font-size:.8rem;margin-left:.35rem}.review-row{display:block;min-width:0;overflow-wrap:anywhere}.review-row :deep(.item-card){margin:.5rem 0;border:0;padding:.5rem 0}.dialog{box-sizing:border-box}.step-tools{margin:0}.scope-review ul{max-height:15rem;overflow:auto}.directory-refresh ul{max-height:12rem;overflow:auto}@media(max-width:600px){.review-statuses button{font-size:.82rem;padding:.45rem}.review-filters>label{min-width:0}.review-filters select{max-width:100%}.review-filters>input{flex-basis:100%}}

.draft-overview{display:flex;align-items:center;gap:.8rem;flex-wrap:wrap;padding:.6rem 1rem;margin:.5rem 0}.draft-overview>.heading{flex:1;justify-content:flex-start;gap:.8rem}.draft-overview .toolbar{margin:0 0 0 auto}.draft-overview h2{font-size:1rem;margin:0}.draft-scope{font-size:.88rem}.draft-overview>details{font-size:.83rem}.draft-overview>.error,.draft-overview>.lineage,.draft-overview>.current-totals{flex-basis:100%}.review-panel{margin-top:.6rem}.review-help{display:flex;align-items:baseline;gap:.5rem 1.5rem;flex-wrap:wrap;margin:.25rem 0}.review-help>.boundary-help{margin:.25rem 0}.review-filters{margin:.4rem 0!important}.review-filters>label{display:flex;align-items:center;gap:.5rem}.review-filters>input{flex:1 1 16rem;min-width:15.5rem;max-width:28rem}.review-panel>.creator-tabs{padding:.35rem 0}.review-panel .heading h2{margin:0}.review-help:has(details[open]){align-items:flex-start}@media(max-width:600px){.draft-overview>.heading{flex-basis:100%}.draft-overview .toolbar{margin-left:0}.review-filters>label{flex:1}.review-filters>input{max-width:none;min-width:0;width:100%}}
.hint,.boundary-help p{max-width:85ch}.settings form{max-width:65rem;align-items:flex-end}.settings form label{flex:1;min-width:min(100%,20rem)}.settings form input,.settings form button{box-sizing:border-box;height:2.65rem}.step-navigation{display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap;margin-bottom:1rem}.step-navigation .steps{margin:0}.history.panel{margin:.5rem 0 1rem}
.status-strip,.waiting-location,.selection-summary{display:flex;flex-wrap:wrap;gap:.65rem;align-items:center;margin:.65rem 0}.status-strip{border-left:3px solid var(--accent,#7764b0);padding:.7rem 1rem;background:var(--surface,#fff)}.waiting-location{font-size:.84rem;overflow-wrap:anywhere}.waiting-location small{flex-basis:100%}.selection-summary{font-size:.88rem;border-bottom:1px solid #8882;padding-bottom:.8rem}.action-reason{font-size:.82rem;line-height:1.5;color:var(--muted,#667085);margin:.5rem 0}.empty-state{padding:1rem 0}.boundary-help,.settings,.maintenance{font-size:.83rem;line-height:1.6}.boundary-help{margin:.6rem 0}.receipt-warning{margin:.7rem 0}.stage-actions{scroll-margin-bottom:8rem}.directory-grid>label,.review-row,.result li{scroll-margin-bottom:9rem}.result .primary{display:inline-block;padding:.55rem .8rem;border-radius:.55rem;color:white}.result .hint{max-width:70rem}
.review-row{border-top:1px solid #8883;padding:.7rem 0}.review-row>summary{display:flex;justify-content:space-between;gap:.8rem;flex-wrap:wrap}.review-row>summary span{font-size:.8rem;opacity:.8}.history button{text-align:left}.confirmation-list>details{padding:.7rem 0;border-top:1px solid #8882}
.admission-workspace{width:100%;min-width:0;padding:0 0 2rem;color:var(--text)}header,.heading{display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap}header{margin-bottom:1.5rem}h1{font-size:1.9rem;margin:.3rem 0}h2{font-size:1.1rem;margin:.3rem 0}h3{font-size:1rem}.eyebrow{font-size:.7rem;letter-spacing:.18em;opacity:.6}header p,.hint{font-size:.83rem;line-height:1.6;opacity:.76}.steps{display:flex;list-style:none;padding:0;gap:1.5rem;flex-wrap:wrap;margin:0 0 1rem}.steps li{padding:.45rem 0;border-bottom:2px solid transparent;font-size:.9rem;color:var(--muted,#667085)}.steps .current{border-bottom-color:var(--accent,#7764b0);color:var(--text,inherit);font-weight:650}.panel{background:var(--surface,#fff);border:1px solid #8883;border-radius:1rem;padding:1.25rem;margin:1rem 0;min-width:0}.history{margin:.5rem 0 1rem;font-size:.88rem}.history>summary{font-weight:600;display:list-item;width:fit-content;padding:.35rem 0}.history[open]{padding:1rem;background:var(--surface,#fff);border:1px solid var(--border,#ddd);border-radius:.85rem}.history ul{max-height:13rem;overflow:auto}.history li{margin:.5rem 0}.settings{margin:1rem 0}.folder,.result{border-top:1px solid #8883;padding:1rem 0}.folder-name{margin:0;font-size:1rem}.identity{font-size:.8rem;border-radius:2rem;background:#8877aa14;padding:.35rem .7rem}.toolbar,.pagination,form{display:flex;gap:.6rem;align-items:center;flex-wrap:wrap;margin:.8rem 0}.filter{width:100%;box-sizing:border-box}button,input,select{font:inherit;padding:.55rem .8rem;border:1px solid #8884;border-radius:.55rem;background:var(--bg,#fafafa);color:inherit;max-width:100%}button{cursor:pointer}button:disabled{opacity:.4;cursor:default}.primary{background:var(--accent-fill,var(--accent,#7764b0));color:white;border-color:transparent}label{display:grid;gap:.4rem}.check{display:flex;gap:.6rem;align-items:flex-start;line-height:1.55}.check input{margin-top:.3rem}.directory-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(15rem,1fr));gap:.45rem .65rem;padding:.6rem;max-height:min(24rem,48vh);overflow-y:auto;overscroll-behavior:contain;border:1px solid #8882;border-radius:.6rem;background:rgba(136,136,136,.025);align-content:start}.directory-grid label{font-size:.82rem;overflow-wrap:anywhere;padding:.2rem .3rem;border-radius:.35rem}.directory-grid label.dir-item-in-gallery{opacity:.72}.dir-empty-filter{grid-column:1/-1;margin:.4rem 0;font-size:.82rem;opacity:.8}.link-btn{border:0;background:transparent;padding:0 .25rem;color:var(--accent,#7764b0);text-decoration:underline;cursor:pointer}small{font-size:.76rem;opacity:.76;display:block}summary{cursor:pointer}.creator-tabs{display:flex;gap:.5rem;overflow-x:auto;padding:.65rem 0}.creator-tabs button{white-space:nowrap}.creator-tabs button[aria-selected=true]{border-color:var(--accent);background:#8877aa14}.stage-actions{position:sticky;bottom:0;z-index:10;display:flex;justify-content:space-between;align-items:center;gap:1rem;background:var(--surface,#fff);border:0;border-top:1px solid var(--border,rgba(136,136,136,.25));box-shadow:0 -8px 24px rgba(15,23,42,.09);padding:.9rem 1.25rem;border-radius:0 0 1rem 1rem;margin:1.5rem -1.25rem -1.25rem}.stage-actions.is-modal-open{visibility:hidden;pointer-events:none}.stage-actions strong{font-size:.88rem}.stage-actions label,.stage-actions p{font-size:.78rem;margin:.35rem 0 0}.error{color:#bb2938;white-space:pre-wrap;overflow-wrap:anywhere}.warning{color:#996211;background:#eeaa1110;padding:.6rem;border-radius:.5rem}.result ul,.confirmation-list ul{list-style:none;padding:0}.result li,.confirmation-list li{display:grid;gap:.4rem;padding:.7rem 0;border-top:1px solid #8882;overflow-wrap:anywhere}.result li span{font-size:.8rem}a{color:var(--accent,#7764b0)}.overlay{position:fixed;inset:0;z-index:120;background:rgba(15,23,42,.72);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:1rem}.dialog{background:var(--surface,#fff);padding:1.5rem;border-radius:1rem;border:1px solid var(--border,rgba(136,136,136,.25));box-shadow:0 24px 64px rgba(0,0,0,.32);max-width:60rem;width:100%;max-height:90vh;overflow:auto}.confirmation-list{max-height:45vh;overflow:auto}.dialog-actions{display:flex;justify-content:flex-end;gap:.7rem;margin-top:1rem}dl{display:grid;grid-template-columns:6rem 1fr;gap:.4rem;font-size:.8rem}dd{margin:0;overflow-wrap:anywhere}@media(max-width:600px){.admission-workspace{padding:0 0 2rem}.panel{padding:1rem}.stage-actions{align-items:stretch;flex-direction:column;margin:1.25rem -1rem -1rem;padding:.75rem 1rem}.directory-grid{grid-template-columns:1fr}.steps{gap:.3rem}.steps li{font-size:.75rem;padding:.5rem}.dialog{padding:1rem}}
@media(max-width:767.98px){.stage-actions{bottom:var(--mobile-bottom-nav-height,3.55rem)}}
@media(max-width:600px){.review-panel>.stage-actions{display:grid;grid-template-columns:1fr;gap:.45rem;padding:.75rem 1rem}.review-panel>.stage-actions>div{font-size:.75rem;text-align:center}.review-panel>.stage-actions>button{padding:.55rem .4rem;font-size:.8rem}}
.loading-banner,.folder-loading-box{display:flex;align-items:center;gap:.6rem;padding:.65rem .85rem;margin:.6rem 0;border:1px solid #7764b033;border-radius:.65rem;background:rgba(119,100,176,.06);font-size:.84rem}.stage-status-loading{display:inline-flex;align-items:center;gap:.45rem;flex-wrap:wrap}.spinner{display:inline-block;width:.95rem;height:.95rem;flex:none;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;animation:admission-spin .75s linear infinite;opacity:.8}.spinner-on-primary{width:.85rem;height:.85rem;margin-right:.45rem;vertical-align:-.12rem;opacity:.95}@keyframes admission-spin{to{transform:rotate(360deg)}}.skeleton-list{display:grid;gap:.7rem;margin:.8rem 0}.skeleton-card{height:4.2rem;border-radius:.75rem;border:1px solid #8882;background:linear-gradient(90deg,rgba(136,136,136,.06) 25%,rgba(136,136,136,.13) 50%,rgba(136,136,136,.06) 75%);background-size:200% 100%;animation:admission-shimmer 1.3s ease-in-out infinite}@keyframes admission-shimmer{0%{background-position:200% 0}100%{background-position:-200% 0}}
.scope-bar{display:flex;align-items:center;justify-content:space-between;gap:.6rem;flex-wrap:wrap;margin:.55rem 0 .25rem;padding:.5rem .7rem;border:1px solid #8882;border-radius:.6rem;background:rgba(136,136,136,.035)}.scope-bar-main{display:flex;align-items:center;gap:.55rem;flex-wrap:wrap;font-size:.84rem}.scope-breakdown{font-size:.76rem;opacity:.75}.scope-bar-actions{display:flex;align-items:center;gap:.4rem;flex-wrap:wrap}.scope-quick-btn{font-size:.76rem;padding:.28rem .58rem;white-space:nowrap}.scope-quick-btn[aria-pressed=true]{background:#7764b018;border-color:var(--accent,#7764b0);color:var(--accent,#7764b0)}.scope-details{margin:.3rem 0 .6rem}.scope-details>summary{font-size:.82rem;font-weight:600;color:var(--accent,#7764b0);width:fit-content;padding:.2rem 0}
.all-in-gallery-notice{display:flex;align-items:center;justify-content:space-between;gap:.7rem;flex-wrap:wrap;margin:.55rem 0;padding:.65rem .8rem;border:1px solid #5b7fb844;border-radius:.6rem;background:#5b7fb810;font-size:.82rem}.all-in-gallery-notice .notice-actions{display:flex;gap:.45rem;flex-wrap:wrap}.all-in-gallery-notice button{font-size:.78rem;padding:.32rem .65rem;white-space:nowrap}
.creator-filter-pills,.dir-status-pills{display:flex;flex-wrap:wrap;gap:.4rem;margin:.55rem 0}.creator-filter-pills button,.dir-status-pills button{font-size:.8rem;padding:.35rem .65rem;border-color:#8883;background:transparent}.creator-filter-pills button[aria-pressed=true],.dir-status-pills button[aria-pressed=true]{background:#7764b018;border-color:var(--accent,#7764b0);color:var(--accent,#7764b0)}.creator-filter-pills span{font-size:.76rem;margin-left:.25rem;opacity:.85}
.folder-gallery-summary{display:flex;flex-wrap:wrap;gap:.45rem;align-items:center;margin:.4rem 0;font-size:.78rem}.folder-gallery-summary span{padding:.18rem .5rem;border-radius:1rem;border:1px solid #8883;background:#8881}.folder-gallery-summary .pill-new{border-color:#2c8a4b55;background:#2c8a4b14;color:#216b3a}.folder-gallery-summary .pill-new.empty{border-color:#8883;background:#8881;color:inherit;opacity:.75}.folder-gallery-summary .pill-existing{opacity:.78}.folder-gallery-summary .pill-title{border-color:#aa773355;background:#eeaa1114;color:#996211}
.dir-filter-bar{justify-content:space-between;margin:.4rem 0}.dir-search{min-width:10rem;flex:1;max-width:18rem;font-size:.82rem;padding:.35rem .65rem}
.dir-status{display:inline-block;margin-left:.45rem;font-size:.72rem;padding:.1rem .4rem;border-radius:.3rem;border:1px solid #8883;vertical-align:middle}.dir-status-new{border-color:#2c8a4b55;background:#2c8a4b14;color:#216b3a}.dir-status-in_gallery_disk{border-color:#8884;background:#8882;opacity:.8}.dir-status-title_exact{border-color:#aa773355;background:#eeaa1116;color:#996211}.dir-status-title_similar{border-color:#5b7fb855;background:#5b7fb814;color:#395a8f}.dir-hint{font-size:.72rem;opacity:.7}
.batch-triage-bar{margin:.65rem 0;padding:.65rem .8rem;border:1px solid #8883;border-radius:.65rem;background:rgba(119,100,176,.05)}.batch-triage-bar .toolbar{margin:0 0 .3rem}.batch-triage-bar button{font-size:.82rem;padding:.4rem .7rem}.batch-triage-bar .undo-btn{border-color:#aa773355;color:#996211}
.review-row.focused-peer{scroll-margin-top:1rem;border-left:3px solid var(--accent,#7764b0);padding-left:.75rem;background:rgba(119,100,176,.04)}
.waiting-settings-details{margin:.55rem 0;padding:.55rem .8rem;border:1px solid #8883;border-radius:.65rem;background:rgba(136,136,136,.03)}.waiting-settings-summary{display:flex;align-items:center;gap:.45rem;flex-wrap:wrap;font-size:.84rem;list-style:none}.waiting-settings-summary::-webkit-details-marker{display:none}.waiting-settings-summary code{font-size:.82rem;background:#8882;padding:.1rem .4rem;border-radius:.35rem;overflow-wrap:anywhere}.waiting-settings-toggle-hint{margin-left:auto;font-size:.78rem;color:var(--accent,#7764b0);font-weight:600}
.unpacked-ready-banner{display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap;margin:.75rem 0;padding:.9rem 1.05rem;border:1px solid #2c8a4b55;border-left:4px solid #2c8a4b;border-radius:.75rem;background:#2c8a4b10}.unpacked-ready-banner.unpacked-ready-other-volume{border-color:#2563eb55;border-left-color:#2563eb;background:#2563eb0d}.unpacked-ready-main{display:grid;gap:.3rem;min-width:0;flex:1 1 20rem}.unpacked-ready-note{margin:.2rem 0 0;font-size:.8rem}
.unpacked-ready-shortcut{display:flex;align-items:center;justify-content:space-between;gap:.8rem;flex-wrap:wrap;margin:0 0 .9rem;padding:.7rem .95rem;border:1px solid #2c8a4b44;border-radius:.65rem;background:#2c8a4b10;font-size:.86rem}
.upstream-fulfillment-receipt{display:grid;gap:.3rem;margin:0 0 .9rem;padding:.75rem .95rem;border:1px solid #2c8a4b44;border-left:4px solid #2c8a4b;border-radius:.65rem;background:#2c8a4b0d;font-size:.85rem;line-height:1.55}
@media (max-width: 640px) {
  .step-navigation { gap: .45rem; margin-bottom: .6rem; }
  .stage-actions { gap: .45rem; }
  .stage-actions.no-selection { position: static; }
  .stage-actions .toolbar { margin: 0; }
  .stage-actions .primary { flex: 1; }
  .waiting-settings-summary code { overflow-wrap: anywhere; }
}
</style>
