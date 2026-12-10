<template>
  <section class="card p-4 sm:p-5 space-y-4" data-test="staging-unpack-drawer">
    <div class="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
      <div>
        <h3 class="m-0 text-base font-semibold">多源转存批次与安全解包台（A-Slim + 人工直放）</h3>
        <p class="mt-1 mb-0 text-xs text-muted">
          管理 <code>&lt;批次&gt;/&lt;source&gt;__&lt;规范博主名&gt;/</code> 云端落盘批次、缓存百度分享档案、双层加密 7-Zip 安全解包与原始包独立回收。
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <RouterLink
          :to="{ name: 'local-admission-workspace' }"
          class="btn-ghost text-xs no-underline"
          data-test="goto-local-admission-link"
        >
          前往本地入库 ↗
        </RouterLink>
        <button type="button" class="btn-ghost text-xs" :disabled="loading" @click="refreshAll">
          {{ loading ? '刷新中...' : '刷新状态' }}
        </button>
        <button type="button" class="btn-ghost text-xs" @click="$emit('close')">收起</button>
      </div>
    </div>

    <p v-if="notice" class="m-0 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300" role="status" data-test="staging-drawer-notice">
      {{ notice }}
    </p>
    <p v-if="error" class="m-0 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300" role="alert" data-test="staging-drawer-error">
      {{ error }}
    </p>

    <!-- Sub-tabs -->
    <div class="flex flex-wrap gap-2" role="tablist">
      <button
        type="button"
        role="tab"
        :aria-selected="activeTab === 'batches'"
        class="rounded-lg px-3 py-1.5 text-xs font-semibold"
        :class="activeTab === 'batches' ? 'bg-accent/15 text-accent' : 'text-muted hover:bg-surface-hover'"
        data-test="staging-tab-batches"
        @click="activeTab = 'batches'"
      >
        转存批次与分享缓存（{{ batches.length }}）
      </button>
      <button
        type="button"
        role="tab"
        :aria-selected="activeTab === 'unpack'"
        class="rounded-lg px-3 py-1.5 text-xs font-semibold"
        :class="activeTab === 'unpack' ? 'bg-accent/15 text-accent' : 'text-muted hover:bg-surface-hover'"
        data-test="staging-tab-unpack"
        @click="activeTab = 'unpack'"
      >
        安全解包台（待解 {{ pendingScanCount }} · 记录 {{ jobs.length }}）
      </button>
      <button
        type="button"
        role="tab"
        :aria-selected="activeTab === 'env'"
        class="rounded-lg px-3 py-1.5 text-xs font-semibold"
        :class="activeTab === 'env' ? 'bg-accent/15 text-accent' : 'text-muted hover:bg-surface-hover'"
        data-test="staging-tab-env"
        @click="activeTab = 'env'"
      >
        解包环境与只写密码本（{{ passwords.length }}）
      </button>
    </div>

    <!-- Tab 1: Staging Batches & Delivery Cache -->
    <div v-if="activeTab === 'batches'" class="space-y-4" data-test="staging-panel-batches">
      <div class="space-y-2">
        <div class="text-xs font-semibold">活跃与近期转存批次（单批软上限 50 位博主）</div>
        <div v-if="batches.length === 0" class="rounded-lg border border-border bg-bg/40 p-4 text-center text-xs text-muted">
          尚未创建多源转存批次。请在下方博主的「真正净缺失」列表勾选条目并加入批次。
        </div>
        <div
          v-for="batch in batches"
          :key="batch.id"
          class="rounded-lg border border-border bg-bg/40 p-3 text-xs space-y-2"
          :data-test="`staging-batch-row-${batch.id}`"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-mono font-semibold">{{ batch.id }}</span>
              <span class="rounded bg-surface-hover px-1.5 py-0.5 text-[0.7rem]">{{ batchStatusLabel(batch.status) }}</span>
              <span class="text-muted">博主 {{ batch.creatorCount }} / {{ batch.maxCreators }}</span>
              <span class="text-muted">云端根：<code>{{ batch.cloudRootPath }}</code></span>
            </div>
            <div class="flex items-center gap-2">
              <button
                v-if="batch.counts.failed > 0 || batch.counts.claimed > 0"
                type="button"
                class="btn-ghost px-2 py-0.5 text-xs"
                :disabled="working"
                :data-test="`retry-batch-${batch.id}`"
                @click="handleRetryBatch(batch.id)"
              >
                重试失败/释放卡住 ({{ batch.counts.failed + batch.counts.claimed }})
              </button>
              <button
                v-if="['open', 'staging', 'staged'].includes(batch.status)"
                type="button"
                class="btn-ghost px-2 py-0.5 text-xs text-red-600 dark:text-red-400"
                :disabled="working"
                :data-test="`cancel-batch-${batch.id}`"
                @click="handleCancelBatch(batch.id)"
              >
                取消批次
              </button>
            </div>
          </div>
          <div class="flex flex-wrap gap-3 text-[0.72rem] text-muted">
            <span>总计 {{ batch.counts.total }}</span>
            <span>待转存 {{ batch.counts.pending }}</span>
            <span>领取中 {{ batch.counts.claimed }}</span>
            <span class="text-emerald-700 dark:text-emerald-300">已暂存 {{ batch.counts.staged }}</span>
            <span>已解包 {{ batch.counts.unpacked }}</span>
            <span class="text-emerald-700 dark:text-emerald-300">已入库 {{ batch.counts.ingested }}</span>
            <span v-if="batch.counts.failed > 0" class="text-red-600 dark:text-red-400">失败 {{ batch.counts.failed }}</span>
          </div>
        </div>
      </div>

      <div class="space-y-2">
        <div class="text-xs font-semibold">已缓存百度分享档案（零提取码入库，换链可手动失效）</div>
        <div v-if="deliveries.length === 0" class="rounded-lg border border-border bg-bg/40 p-3 text-xs text-muted">
          尚无已缓存的百度分享档案。多源转存扩展首次成功解析合集后会自动写入非敏感 URL 与根文件夹名。
        </div>
        <div v-else class="max-h-60 overflow-auto rounded-lg border border-border">
          <table class="w-full border-collapse text-left text-xs">
            <thead class="sticky top-0 bg-surface text-muted">
              <tr class="border-b border-border">
                <th class="px-2.5 py-1.5">来源 / 博主</th>
                <th class="px-2.5 py-1.5">根文件夹 / 层级</th>
                <th class="px-2.5 py-1.5">状态</th>
                <th class="px-2.5 py-1.5 text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="d in deliveries" :key="d.id" class="border-b border-border/60 last:border-b-0">
                <td class="px-2.5 py-1.5">
                  <span class="rounded bg-surface-hover px-1 py-0.5 font-mono text-[0.68rem]">{{ d.source }}</span>
                  <span class="ml-1.5 font-medium">{{ d.creatorName || `#${d.creatorId}` }}</span>
                </td>
                <td class="px-2.5 py-1.5 text-muted">
                  {{ d.rootFolderName || '(根目录平铺)' }} · Depth={{ d.folderDepth }}
                  <span v-if="d.lastFileCount != null"> · {{ d.lastFileCount }} 项</span>
                </td>
                <td class="px-2.5 py-1.5">
                  <span :class="d.status === 'active' ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'">
                    {{ d.status }}
                  </span>
                </td>
                <td class="px-2.5 py-1.5 text-right">
                  <button
                    v-if="d.status === 'active'"
                    type="button"
                    class="btn-ghost px-2 py-0.5 text-xs"
                    :disabled="working"
                    :data-test="`invalidate-delivery-${d.subscriptionId}`"
                    @click="handleInvalidateDelivery(d.subscriptionId)"
                  >
                    标记失效
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- Tab 2: Safe Unpack Console -->
    <div v-else-if="activeTab === 'unpack'" class="space-y-4" data-test="staging-panel-unpack">
      <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-bg/50 px-3 py-2 text-xs">
        <div>
          原始包目录：<code>{{ settings?.unpackInboxRoot || '未配置' }}</code>
          <span v-if="scanResult && !scanResult.exists" class="ml-2 text-amber-700 dark:text-amber-300">（目录尚未创建）</span>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button
            type="button"
            class="btn-primary text-xs"
            :disabled="working"
            data-test="unpack-scan-btn"
            @click="handleScanInbox"
          >
            {{ scanning ? '扫描原始包区中...' : '扫描原始包区' }}
          </button>
          <button
            v-if="unprocessedStagingItems.length > 0"
            type="button"
            class="btn-ghost text-xs font-semibold text-emerald-700 dark:text-emerald-300"
            :disabled="working"
            data-test="unpack-all-staging-btn"
            @click="handleUnpackAllStaging"
          >
            一键解包本批全部（{{ unprocessedStagingItems.length }}）
          </button>
        </div>
      </div>

      <!-- A-Slim Matched Staging Archives -->
      <div v-if="scanResult" class="space-y-3">
        <div class="space-y-1.5">
          <div class="text-xs font-semibold">
            A-Slim 批次自动匹配包（{{ scanResult.stagingItems.length }}）
          </div>
          <div v-if="scanResult.stagingItems.length === 0" class="rounded border border-border bg-bg/30 p-3 text-xs text-muted">
            未扫描到匹配的批次原始包。将百度客户端批次目录下载到原始包区后点击「扫描原始包区」。
          </div>
          <div
            v-for="item in scanResult.stagingItems"
            :key="item.archivePath"
            class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-bg/40 px-3 py-2 text-xs"
            :data-test="`scan-staging-row-${item.stagingTaskId}`"
          >
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="rounded bg-surface-hover px-1.5 py-0.5 font-mono text-[0.68rem]">{{ item.source }}</span>
                <span class="font-medium">{{ item.creatorName }}</span>
                <span class="font-mono text-muted">{{ item.archiveName }} ({{ item.magicFormat }})</span>
                <span class="text-muted">{{ formatBytes(item.size) }}</span>
              </div>
              <div class="text-[0.72rem] text-muted truncate">
                批次 {{ item.batchId }} · {{ item.sourceOrder != null ? `NO.${String(item.sourceOrder).padStart(3, '0')} ` : '' }}{{ item.entryTitle }}
              </div>
            </div>
            <div class="flex items-center gap-2">
              <span v-if="item.alreadyProcessed" class="text-emerald-700 dark:text-emerald-300">
                已处理 ({{ item.existingJobStatus }})
              </span>
              <button
                v-else
                type="button"
                class="btn-primary px-2.5 py-1 text-xs"
                :disabled="working"
                :data-test="`unpack-staging-btn-${item.stagingTaskId}`"
                @click="handleUnpackSingleStaging(item)"
              >
                安全解包
              </button>
            </div>
          </div>
        </div>

        <!-- Manual Drop Archives (Supports immediate real 291 acceptance!) -->
        <div class="space-y-1.5">
          <div class="text-xs font-semibold">
            人工直放原始包（显式绑定来源 / 博主 / 条目，{{ scanResult.manualItems.length }}）
          </div>
          <div v-if="scanResult.manualItems.length === 0" class="rounded border border-border bg-bg/30 p-3 text-xs text-muted">
            暂无待绑定的人工直放压缩包。可将无后缀压缩包放入 <code>{{ scanResult.unpackInboxRoot }}</code> 或 <code>manual/</code> 下后扫描。
          </div>
          <div
            v-for="item in scanResult.manualItems"
            :key="item.archivePath"
            class="space-y-2 rounded-lg border border-border bg-bg/40 p-3 text-xs"
            data-test="scan-manual-row"
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div>
                <span class="font-mono font-semibold">{{ item.relativePath }}</span>
                <span class="ml-2 rounded bg-surface-hover px-1.5 py-0.5 text-[0.68rem]">{{ item.magicFormat }}</span>
                <span class="ml-2 text-muted">{{ formatBytes(item.size) }}</span>
              </div>
              <span v-if="item.alreadyProcessed" class="text-emerald-700 dark:text-emerald-300">
                已处理 ({{ item.existingJobStatus }})
              </span>
            </div>
            <div v-if="!item.alreadyProcessed" class="flex flex-wrap items-center gap-2">
              <select
                v-model="manualBinding(item).source"
                class="rounded border border-border bg-bg px-2 py-1 text-xs"
                aria-label="来源"
                data-test="manual-source-select"
                @change="handleManualTargetChange(item)"
              >
                <option value="ecytt">ecytt</option>
                <option value="costuan">costuan</option>
                <option value="sndiary">sndiary</option>
              </select>
              <select
                v-model.number="manualBinding(item).creatorId"
                class="rounded border border-border bg-bg px-2 py-1 text-xs"
                aria-label="规范博主"
                data-test="manual-creator-select"
                @change="handleManualTargetChange(item)"
              >
                <option :value="0">选择规范博主...</option>
                <option v-for="c in creatorOptions" :key="c.creatorId" :value="c.creatorId">
                  {{ c.creatorName }}
                </option>
              </select>
              <select
                v-model.number="manualBinding(item).entryId"
                class="min-w-[14rem] max-w-md rounded border border-border bg-bg px-2 py-1 text-xs"
                aria-label="关联雷达净缺失条目"
                :disabled="!manualBinding(item).creatorId || manualCandidateState(item).loading"
                data-test="manual-entry-select"
                @change="manualBinding(item).autoMatched = false"
              >
                <option :value="0">
                  {{ manualCandidateState(item).loading ? '加载净缺失条目中...' : '不绑定雷达条目（仅入库）' }}
                </option>
                <option
                  v-for="entry in manualCandidateState(item).entries"
                  :key="entry.entryId"
                  :value="entry.entryId"
                >
                  {{ formatManualEntryOption(entry) }}
                </option>
              </select>
              <button
                type="button"
                class="btn-primary px-2.5 py-1 text-xs"
                :disabled="working || !manualBinding(item).creatorId"
                data-test="unpack-manual-btn"
                @click="handleUnpackManual(item)"
              >
                绑定并安全解包
              </button>
              <span
                v-if="manualBinding(item).autoMatched && manualBinding(item).entryId > 0"
                class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[0.7rem] text-emerald-700 dark:text-emerald-300"
                data-test="manual-entry-auto-match-hint"
              >
                已按文件名编号自动匹配唯一净缺失条目
              </span>
              <span
                v-else-if="manualBinding(item).creatorId > 0 && !manualCandidateState(item).loading && manualCandidateState(item).loaded && manualCandidateState(item).entries.length === 0"
                class="text-[0.7rem] text-muted"
                data-test="manual-entry-empty-hint"
              >
                {{ manualCandidateState(item).error || '该博主在此来源暂无待补净缺失，可直接仅入库' }}
              </span>
            </div>
          </div>
        </div>

        <div v-if="scanResult.ignoredItems.length > 0" class="text-[0.72rem] text-muted">
          已自动忽略 {{ scanResult.ignoredItems.length }} 个临时下载/非归档文件（含 <code>*.baiduyun*</code> 下载中文件）。
        </div>
      </div>

      <!-- Recent Unpack Jobs & Independent Recycle Retry -->
      <div class="space-y-1.5">
        <div class="text-xs font-semibold">近期解包任务与原包回收状态（{{ jobs.length }}）</div>
        <div v-if="jobs.length === 0" class="rounded border border-border bg-bg/30 p-3 text-xs text-muted">
          尚无解包记录。
        </div>
        <div v-else class="max-h-64 overflow-auto rounded-lg border border-border">
          <table class="w-full border-collapse text-left text-xs">
            <thead class="sticky top-0 bg-surface text-muted">
              <tr class="border-b border-border">
                <th class="px-2.5 py-1.5">ID / 来源</th>
                <th class="px-2.5 py-1.5">博主 / 等待区目录</th>
                <th class="px-2.5 py-1.5">解包状态</th>
                <th class="px-2.5 py-1.5">原包回收</th>
                <th class="px-2.5 py-1.5 text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="job in jobs" :key="job.id" class="border-b border-border/60 last:border-b-0" :data-test="`unpack-job-row-${job.id}`">
                <td class="px-2.5 py-1.5 font-mono">
                  #{{ job.id }} · {{ job.source }}
                  <div class="text-[0.68rem] text-muted">{{ job.sourceArchiveName }}</div>
                </td>
                <td class="px-2.5 py-1.5">
                  <div class="font-medium">{{ job.creatorName || `#${job.creatorId}` }}</div>
                  <div v-if="job.waitingWorkDirName" class="text-[0.7rem] text-muted truncate max-w-xs">
                    {{ job.waitingParentName }}/{{ job.waitingWorkDirName }}
                  </div>
                  <div v-if="job.errorDetail" class="text-[0.7rem] text-red-600 dark:text-red-400">
                    {{ job.errorCode }}: {{ job.errorDetail }}
                  </div>
                </td>
                <td class="px-2.5 py-1.5">{{ job.status }}</td>
                <td class="px-2.5 py-1.5">
                  <span :class="job.cleanupStatus === 'failed' ? 'text-red-600 dark:text-red-400 font-semibold' : 'text-muted'">
                    {{ job.cleanupStatus }}
                  </span>
                  <div v-if="job.cleanupError" class="text-[0.68rem] text-red-600 dark:text-red-400">{{ job.cleanupError }}</div>
                </td>
                <td class="px-2.5 py-1.5 text-right">
                  <RouterLink
                    v-if="job.status === 'unpacked'"
                    :to="{ name: 'local-admission', params: { creatorId: job.creatorId } }"
                    class="btn-ghost px-2 py-0.5 text-xs no-underline"
                  >
                    去入库 ↗
                  </RouterLink>
                  <button
                    v-if="job.status === 'ingested' && (job.cleanupStatus === 'failed' || job.cleanupStatus === 'pending')"
                    type="button"
                    class="btn-ghost px-2 py-0.5 text-xs text-amber-700 dark:text-amber-300"
                    :disabled="working"
                    :data-test="`retry-cleanup-job-${job.id}`"
                    @click="handleRetryCleanup(job.id)"
                  >
                    重试回收原包
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- Tab 3: Environment Config & Write-Only Password Vault -->
    <div v-else class="grid gap-4 sm:grid-cols-2" data-test="staging-panel-env">
      <div class="space-y-3 rounded-lg border border-border bg-bg/40 p-3 text-xs">
        <div class="font-semibold">四区隔离配置（原始压缩包区 `unpackInboxRoot`）</div>
        <label class="block">
          <span class="text-muted">原始压缩包区绝对路径（禁止与图库/等待区/处理中/旧待入库重叠）</span>
          <input
            v-model="settingsForm.unpackInboxRoot"
            type="text"
            class="mt-1 w-full rounded border border-border bg-bg px-2.5 py-1.5 text-xs font-mono"
            data-test="unpack-inbox-root-input"
          />
        </label>
        <label class="block">
          <span class="text-muted">下载完成稳定等待秒数（防百度客户端写入未完）</span>
          <input
            v-model.number="settingsForm.fileStableSeconds"
            type="number"
            min="0"
            max="3600"
            class="mt-1 w-32 rounded border border-border bg-bg px-2.5 py-1.5 text-xs"
          />
        </label>
        <div class="flex flex-wrap gap-2">
          <button type="button" class="btn-primary text-xs" :disabled="working" data-test="save-unpack-settings-btn" @click="handleSaveSettings">
            保存目录配置
          </button>
          <button type="button" class="btn-ghost text-xs" :disabled="working" data-test="validate-unpack-env-btn" @click="handleValidateEnv">
            执行环境自检
          </button>
        </div>
        <div v-if="validation" class="rounded border border-border bg-bg/60 p-2.5 space-y-1 text-[0.72rem]" data-test="unpack-validation-result">
          <div :class="validation.valid ? 'text-emerald-700 dark:text-emerald-300 font-semibold' : 'text-red-600 dark:text-red-400 font-semibold'">
            {{ validation.valid ? '环境自检通过（同卷 + 7-Zip + 四区隔离正常）' : '环境自检发现问题：' }}
          </div>
          <div v-if="validation.sevenZip.version" class="text-muted">7-Zip: {{ validation.sevenZip.version }}</div>
          <div v-for="(err, idx) in validation.errors" :key="idx" class="text-red-600 dark:text-red-400">• {{ err }}</div>
        </div>
      </div>

      <div class="space-y-3 rounded-lg border border-border bg-bg/40 p-3 text-xs">
        <div class="font-semibold">多源只写加密密码本（AES-256-GCM，绝不回显明文）</div>
        <div class="grid grid-cols-3 gap-2">
          <select v-model="passwordForm.source" class="rounded border border-border bg-bg px-2 py-1 text-xs" data-test="vault-source-select">
            <option value="ecytt">ecytt</option>
            <option value="costuan">costuan</option>
            <option value="sndiary">sndiary</option>
          </select>
          <input
            v-model="passwordForm.label"
            type="text"
            placeholder="备注（如 默认密码）"
            class="col-span-2 rounded border border-border bg-bg px-2 py-1 text-xs"
            data-test="vault-label-input"
          />
        </div>
        <div class="flex gap-2">
          <input
            v-model="passwordForm.password"
            type="password"
            autocomplete="new-password"
            placeholder="输入解压密码（加密保存，只写不读）"
            class="flex-1 rounded border border-border bg-bg px-2.5 py-1.5 text-xs"
            data-test="vault-password-input"
          />
          <button
            type="button"
            class="btn-primary text-xs"
            :disabled="working || !passwordForm.label.trim() || !passwordForm.password"
            data-test="vault-add-btn"
            @click="handleAddPassword"
          >
            添加密码
          </button>
        </div>
        <ul class="m-0 list-none space-y-1.5 p-0">
          <li v-if="passwords.length === 0" class="text-muted">尚未录入任何解压密码。</li>
          <li
            v-for="entry in passwords"
            :key="entry.id"
            class="flex items-center justify-between rounded border border-border/70 bg-bg/60 px-2.5 py-1.5"
            :data-test="`vault-entry-${entry.id}`"
          >
            <div>
              <span class="rounded bg-surface-hover px-1.5 py-0.5 font-mono text-[0.68rem]">{{ entry.source }}</span>
              <span class="ml-1.5 font-medium">{{ entry.label }}</span>
            </div>
            <button
              type="button"
              class="btn-ghost px-1.5 py-0.5 text-xs text-red-600 dark:text-red-400"
              :disabled="working"
              @click="handleRemovePassword(entry.id)"
            >
              删除
            </button>
          </li>
        </ul>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { RouterLink } from 'vue-router';

import {
  addUpstreamUnpackPassword,
  cancelUpstreamStagingBatch,
  executeUpstreamUnpackBatch,
  executeUpstreamUnpackItem,
  fetchCreatorReconciliation,
  fetchUpstreamDeliveries,
  fetchUpstreamStagingBatches,
  fetchUpstreamUnpackJobs,
  fetchUpstreamUnpackPasswords,
  fetchUpstreamUnpackSettings,
  invalidateUpstreamDelivery,
  removeUpstreamUnpackPassword,
  retryUpstreamStagingTasks,
  retryUpstreamUnpackCleanup,
  saveUpstreamUnpackSettings,
  scanUpstreamUnpackInbox,
  validateUpstreamUnpackEnv,
  type ReconciledUpstreamEntry,
  type ScannedManualArchiveItem,
  type ScannedStagingArchiveItem,
  type UpstreamDeliveryCacheView,
  type UpstreamPasswordEntryView,
  type UpstreamStagingBatchView,
  type UpstreamUnpackJobView,
  type UpstreamUnpackScanResult,
  type UpstreamUnpackSettingsView,
  type UpstreamUnpackValidationView
} from '../api/upstream-radar';

const props = defineProps<{
  creatorOptions: Array<{ creatorId: number; creatorName: string }>;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'changed'): void;
}>();

const activeTab = ref<'batches' | 'unpack' | 'env'>('batches');
const loading = ref(false);
const working = ref(false);
const scanning = ref(false);
const notice = ref('');
const error = ref('');

const batches = ref<UpstreamStagingBatchView[]>([]);
const deliveries = ref<UpstreamDeliveryCacheView[]>([]);
const settings = ref<UpstreamUnpackSettingsView | null>(null);
const validation = ref<UpstreamUnpackValidationView | null>(null);
const passwords = ref<UpstreamPasswordEntryView[]>([]);
const scanResult = ref<UpstreamUnpackScanResult | null>(null);
const jobs = ref<UpstreamUnpackJobView[]>([]);

const settingsForm = reactive({
  unpackInboxRoot: '',
  fileStableSeconds: 5
});

const passwordForm = reactive({
  source: 'ecytt',
  label: '',
  password: ''
});

const manualBindings = reactive<
  Record<string, { source: string; creatorId: number; entryId: number; autoMatched: boolean }>
>({});

interface ManualReconciliationCacheEntry {
  loading: boolean;
  loaded: boolean;
  error: string;
  entries: ReconciledUpstreamEntry[];
}

const manualReconciliations = reactive<Record<string, ManualReconciliationCacheEntry>>({});
const inflightReconciliationRequests = new Map<string, Promise<void>>();

const EMPTY_MANUAL_CANDIDATES: ManualReconciliationCacheEntry = {
  loading: false,
  loaded: false,
  error: '',
  entries: []
};

const unprocessedStagingItems = computed(() =>
  (scanResult.value?.stagingItems ?? []).filter((item) => !item.alreadyProcessed)
);

const pendingScanCount = computed(
  () =>
    unprocessedStagingItems.value.length +
    (scanResult.value?.manualItems ?? []).filter((item) => !item.alreadyProcessed).length
);

function manualBinding(item: ScannedManualArchiveItem) {
  if (!manualBindings[item.archivePath]) {
    manualBindings[item.archivePath] = {
      source: item.inferredSource || 'ecytt',
      creatorId: item.inferredCreatorId ?? 0,
      entryId: 0,
      autoMatched: false
    };
  }
  return manualBindings[item.archivePath]!;
}

function reconciliationCacheKey(source: string, creatorId: number): string {
  return `${source.trim().toLowerCase()}:${creatorId}`;
}

function manualCandidateState(item: ScannedManualArchiveItem): ManualReconciliationCacheEntry {
  const binding = manualBinding(item);
  if (!binding.creatorId || !binding.source) return EMPTY_MANUAL_CANDIDATES;
  return manualReconciliations[reconciliationCacheKey(binding.source, binding.creatorId)] ?? EMPTY_MANUAL_CANDIDATES;
}

function extractArchiveOrderNumber(archiveName: string): number | null {
  const stem = archiveName.trim().replace(/\.(?:7z|zip|rar)$/iu, '').trim();
  if (!stem) return null;
  const pureDigits = /^0*(\d{1,6})$/u.exec(stem);
  if (pureDigits) {
    const parsed = Number(pureDigits[1]);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  const prefixed = /^(?:NO|VOL|EP)\.?\s*0*(\d{1,6})(?:\b|[^0-9]|$)/iu.exec(stem);
  if (prefixed) {
    const parsed = Number(prefixed[1]);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function formatManualEntryOption(entry: ReconciledUpstreamEntry): string {
  const orderText =
    entry.sourceOrderLabel ||
    (entry.sourceOrder != null ? `NO.${String(entry.sourceOrder).padStart(3, '0')}` : '未编号');
  const titleText = entry.cleanTitle || entry.rawTitle;
  const mediaText = entry.mediaSummary ? ` [${entry.mediaSummary}]` : '';
  const statusText = entry.stagingStatus ? `（已在途：${entry.stagingStatus}）` : '';
  return `${orderText} · ${titleText}${mediaText}${statusText}`;
}

async function ensureManualCandidatesLoaded(source: string, creatorId: number): Promise<ReconciledUpstreamEntry[]> {
  if (!creatorId || !source) return [];
  const key = reconciliationCacheKey(source, creatorId);
  const existing = manualReconciliations[key];
  if (existing?.loaded && !existing.loading) {
    return existing.entries;
  }
  const inflight = inflightReconciliationRequests.get(key);
  if (inflight) {
    await inflight;
    return manualReconciliations[key]?.entries ?? [];
  }
  manualReconciliations[key] = {
    loading: true,
    loaded: false,
    error: '',
    entries: []
  };
  const promise = (async () => {
    try {
      const rec = await fetchCreatorReconciliation(creatorId, source);
      manualReconciliations[key] = {
        loading: false,
        loaded: true,
        error: '',
        entries: rec.buckets?.netMissing ?? []
      };
    } catch {
      manualReconciliations[key] = {
        loading: false,
        loaded: true,
        error: '该博主在此来源暂无雷达订阅，可直接仅入库',
        entries: []
      };
    } finally {
      inflightReconciliationRequests.delete(key);
    }
  })();
  inflightReconciliationRequests.set(key, promise);
  await promise;
  return manualReconciliations[key]?.entries ?? [];
}

async function loadManualCandidatesAndAutoSelect(item: ScannedManualArchiveItem): Promise<void> {
  if (item.alreadyProcessed) return;
  const binding = manualBinding(item);
  const targetSource = binding.source;
  const targetCreatorId = binding.creatorId;
  if (!targetCreatorId || !targetSource) return;

  const entries = await ensureManualCandidatesLoaded(targetSource, targetCreatorId);
  // Ensure user has not switched creator/source or already manually chosen an entry while awaiting.
  if (binding.source !== targetSource || binding.creatorId !== targetCreatorId || binding.entryId > 0) {
    return;
  }
  const orderNumber = extractArchiveOrderNumber(item.archiveName);
  if (orderNumber === null) return;
  const uniqueMatches = entries.filter((entry) => entry.sourceOrder === orderNumber && !entry.stagingStatus);
  if (uniqueMatches.length === 1) {
    binding.entryId = uniqueMatches[0]!.entryId;
    binding.autoMatched = true;
  }
}

function handleManualTargetChange(item: ScannedManualArchiveItem): void {
  const binding = manualBinding(item);
  binding.entryId = 0;
  binding.autoMatched = false;
  if (binding.creatorId > 0) {
    void loadManualCandidatesAndAutoSelect(item);
  }
}

function resetManualReconciliationCache(): void {
  for (const key of Object.keys(manualReconciliations)) {
    delete manualReconciliations[key];
  }
  inflightReconciliationRequests.clear();
}

function hydrateInferredManualCandidates(result: UpstreamUnpackScanResult | null): void {
  if (!result) return;
  for (const item of result.manualItems) {
    if (item.alreadyProcessed) continue;
    const binding = manualBinding(item);
    if (binding.creatorId > 0) {
      void loadManualCandidatesAndAutoSelect(item);
    }
  }
}

function batchStatusLabel(status: UpstreamStagingBatchView['status']): string {
  return (
    {
      open: '待转存',
      staging: '转存中',
      staged: '已暂存网盘',
      downloaded: '待解包',
      completed: '已完成',
      cancelled: '已取消'
    }[status] ?? status
  );
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function refreshAll() {
  loading.value = true;
  error.value = '';
  try {
    const [batchRes, deliveryRes, settingsRes, passwordRes, jobsRes] = await Promise.all([
      fetchUpstreamStagingBatches(),
      fetchUpstreamDeliveries(),
      fetchUpstreamUnpackSettings(),
      fetchUpstreamUnpackPasswords(),
      fetchUpstreamUnpackJobs({ limit: 50 })
    ]);
    batches.value = batchRes.batches;
    deliveries.value = deliveryRes.deliveries;
    settings.value = settingsRes;
    settingsForm.unpackInboxRoot = settingsRes.unpackInboxRoot;
    settingsForm.fileStableSeconds = settingsRes.fileStableSeconds;
    passwords.value = passwordRes.items;
    jobs.value = jobsRes.jobs;
  } catch (err) {
    error.value = formatError(err);
  } finally {
    loading.value = false;
  }
}

async function handleRetryBatch(batchId: string) {
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await retryUpstreamStagingTasks({ batchId });
    notice.value = `已重置 ${res.retriedCount} 条任务为待转存。`;
    await refreshAll();
    emit('changed');
  } catch (err) {
    error.value = formatError(err);
  } finally {
    working.value = false;
  }
}

async function handleCancelBatch(batchId: string) {
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await cancelUpstreamStagingBatch(batchId);
    notice.value = `已取消批次 ${batchId}（共取消 ${res.cancelledTaskCount} 条未完成任务）。`;
    await refreshAll();
    emit('changed');
  } catch (err) {
    error.value = formatError(err);
  } finally {
    working.value = false;
  }
}

async function handleInvalidateDelivery(subscriptionId: number) {
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    await invalidateUpstreamDelivery(subscriptionId);
    notice.value = '已将该合集的百度分享缓存标记为失效，下次转存将回源刷新链接。';
    await refreshAll();
  } catch (err) {
    error.value = formatError(err);
  } finally {
    working.value = false;
  }
}

async function handleScanInbox() {
  working.value = true;
  scanning.value = true;
  error.value = '';
  notice.value = '';
  try {
    resetManualReconciliationCache();
    scanResult.value = await scanUpstreamUnpackInbox();
    hydrateInferredManualCandidates(scanResult.value);
    notice.value = `扫描完成：匹配批次包 ${scanResult.value.stagingItems.length} 个，人工直放包 ${scanResult.value.manualItems.length} 个。`;
  } catch (err) {
    error.value = formatError(err);
  } finally {
    scanning.value = false;
    working.value = false;
  }
}

async function handleUnpackSingleStaging(item: ScannedStagingArchiveItem) {
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await executeUpstreamUnpackItem({
      mode: 'staging',
      stagingTaskId: item.stagingTaskId,
      archivePath: item.archivePath
    });
    notice.value = `解包完成：已安全移入等待区 ${res.job.waitingParentName}/${res.job.waitingWorkDirName}`;
    await Promise.all([refreshAll(), handleScanInboxQuiet()]);
    emit('changed');
  } catch (err) {
    error.value = formatError(err);
    await refreshAll();
  } finally {
    working.value = false;
  }
}

async function handleUnpackAllStaging() {
  const targets = unprocessedStagingItems.value.map((item) => ({
    mode: 'staging' as const,
    stagingTaskId: item.stagingTaskId,
    archivePath: item.archivePath
  }));
  if (targets.length === 0) return;
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await executeUpstreamUnpackBatch(targets);
    notice.value = `批量解包结束：成功 ${res.succeededCount} 个，失败 ${res.failedCount} 个。`;
    await Promise.all([refreshAll(), handleScanInboxQuiet()]);
    emit('changed');
  } catch (err) {
    error.value = formatError(err);
  } finally {
    working.value = false;
  }
}

async function handleUnpackManual(item: ScannedManualArchiveItem) {
  const binding = manualBinding(item);
  if (!binding.creatorId) return;
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await executeUpstreamUnpackItem({
      mode: 'manual',
      archivePath: item.archivePath,
      source: binding.source,
      creatorId: binding.creatorId,
      ...(binding.entryId && Number.isFinite(binding.entryId) && binding.entryId > 0 ? { entryId: binding.entryId } : {})
    });
    notice.value = `人工绑定解包完成：已移入等待区 ${res.job.waitingParentName}/${res.job.waitingWorkDirName}`;
    await Promise.all([refreshAll(), handleScanInboxQuiet()]);
    emit('changed');
  } catch (err) {
    error.value = formatError(err);
    await refreshAll();
  } finally {
    working.value = false;
  }
}

async function handleScanInboxQuiet() {
  try {
    resetManualReconciliationCache();
    scanResult.value = await scanUpstreamUnpackInbox();
    hydrateInferredManualCandidates(scanResult.value);
  } catch {
    // Ignore secondary scan failure after unpack.
  }
}

async function handleRetryCleanup(jobId: number) {
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await retryUpstreamUnpackCleanup(jobId);
    notice.value =
      res.job.cleanupStatus === 'recycled'
        ? `解包记录 #${jobId} 原压缩包已送入回收站。`
        : `原压缩包回收仍失败：${res.job.cleanupError ?? '未知错误'}`;
    await refreshAll();
  } catch (err) {
    error.value = formatError(err);
  } finally {
    working.value = false;
  }
}

async function handleSaveSettings() {
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    settings.value = await saveUpstreamUnpackSettings({
      unpackInboxRoot: settingsForm.unpackInboxRoot,
      fileStableSeconds: settingsForm.fileStableSeconds
    });
    notice.value = '原始压缩包区配置已保存并通过四区拓扑校验。';
    validation.value = await validateUpstreamUnpackEnv();
  } catch (err) {
    error.value = formatError(err);
  } finally {
    working.value = false;
  }
}

async function handleValidateEnv() {
  working.value = true;
  error.value = '';
  try {
    validation.value = await validateUpstreamUnpackEnv();
  } catch (err) {
    error.value = formatError(err);
  } finally {
    working.value = false;
  }
}

async function handleAddPassword() {
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    await addUpstreamUnpackPassword({
      source: passwordForm.source,
      label: passwordForm.label,
      password: passwordForm.password
    });
    passwordForm.label = '';
    passwordForm.password = '';
    notice.value = '解压密码已加密写入密码本（页面永不回显明文）。';
    await refreshAll();
  } catch (err) {
    error.value = formatError(err);
  } finally {
    working.value = false;
  }
}

async function handleRemovePassword(id: string) {
  working.value = true;
  error.value = '';
  notice.value = '';
  try {
    await removeUpstreamUnpackPassword(id);
    notice.value = '已移除该密码条目。';
    await refreshAll();
  } catch (err) {
    error.value = formatError(err);
  } finally {
    working.value = false;
  }
}

onMounted(() => {
  void refreshAll();
});

defineExpose({ refreshAll });
</script>
