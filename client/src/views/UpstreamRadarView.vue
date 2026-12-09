<template>
  <section class="upstream-radar space-y-5" data-test="upstream-radar-view">
    <!-- Top Summary & Toolbar -->
    <div class="card p-4 sm:p-5">
      <div class="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div class="flex flex-wrap items-center gap-2">
            <h2 class="m-0 text-lg font-semibold">上游更新雷达（多源快照对账）</h2>
            <span
              v-if="activeSource"
              class="rounded-full border border-border px-2.5 py-0.5 text-xs text-muted"
              data-test="active-domain-pill"
            >
              {{ activeSource.activeDomain ? `活跃镜像：${activeSource.activeDomain}` : '未配置镜像域名' }}
            </span>
            <span
              v-if="summary && summary.circuitOpenCount > 0"
              class="rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-semibold text-amber-700 dark:text-amber-300"
              data-test="circuit-open-pill"
            >
              熔断告警：{{ summary.circuitOpenCount }} 位博主已保留旧快照
            </span>
          </div>
          <p class="mt-1.5 mb-0 text-xs text-muted">
            仅在独立快照表记录上游目录变更，不向权威作品库提前写入未下载 Work；支持跨源本地去重与既有 Costuan 覆盖零回退协同签认。
          </p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button
            type="button"
            class="btn-ghost text-xs"
            :disabled="busy"
            data-test="toggle-config-btn"
            @click="showConfig = !showConfig"
          >
            {{ showConfig ? '收起源配置' : '配置镜像与分类' }}
          </button>
          <button
            type="button"
            class="btn-ghost text-xs"
            :disabled="busy || !hasConfiguredDomain"
            data-test="open-cold-start-btn"
            @click="openColdStartWizard"
          >
            冷启动批量绑定
          </button>
          <button
            type="button"
            class="btn-primary text-xs"
            :disabled="busy || !hasConfiguredDomain || overview.length === 0"
            data-test="sync-now-btn"
            @click="runSync()"
          >
            {{ syncing ? '增量巡检中...' : '立即增量检查' }}
          </button>
        </div>
      </div>

      <!-- Metric Strip -->
      <div v-if="summary" class="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div class="rounded-lg border border-border bg-bg/60 p-3">
          <div class="text-xs text-muted">已订阅博主</div>
          <div class="mt-1 text-xl font-semibold" data-test="metric-subscribed">{{ summary.subscribedCreators }}</div>
        </div>
        <div class="rounded-lg border border-border bg-bg/60 p-3">
          <div class="text-xs text-muted">真正净缺失</div>
          <div class="mt-1 text-xl font-semibold text-red-600 dark:text-red-400" data-test="metric-net-missing">
            {{ summary.totalNetMissing }}
            <span class="text-xs font-normal text-muted">（{{ summary.creatorsWithNetMissing }} 位博主）</span>
          </div>
        </div>
        <div class="rounded-lg border border-border bg-bg/60 p-3">
          <div class="text-xs text-muted">疑似本地已有（待签认）</div>
          <div class="mt-1 text-xl font-semibold text-amber-600 dark:text-amber-400" data-test="metric-likely-owned">
            {{ summary.totalLikelyOwned }}
            <span class="text-xs font-normal text-muted">（可一键签认 {{ summary.totalLikelyOwnedConfirmable }}）</span>
          </div>
        </div>
        <div class="rounded-lg border border-border bg-bg/60 p-3">
          <div class="text-xs text-muted">最近增量检查</div>
          <div class="mt-1 text-sm font-medium">{{ formatTime(summary.lastSyncedAt) }}</div>
        </div>
      </div>

      <p v-if="notice" class="mt-3 mb-0 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300" role="status" data-test="radar-notice">
        {{ notice }}
      </p>
      <p v-if="error" class="mt-3 mb-0 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300" role="alert" data-test="radar-error">
        {{ error }}
      </p>
    </div>

    <!-- Collapsible Source Config Panel -->
    <div v-if="showConfig" class="card p-4 sm:p-5" data-test="source-config-panel">
      <h3 class="m-0 text-base font-semibold">上游源镜像池与巡检策略（{{ selectedSource }}）</h3>
      <p class="mt-1 mb-4 text-xs text-muted">
        镜像域名仅接受纯 HTTPS 主机名（每行一个，按优先级顺序自动容灾切换）；账本持久化仅记录去域名化编号 <code>post:&lt;id&gt;</code>，换域零断链。
      </p>
      <div class="grid gap-4 sm:grid-cols-2">
        <label class="block text-xs">
          <span class="font-medium">镜像域名池（每行一个，如 upstream-wp.example）</span>
          <textarea
            v-model="configForm.mirrorDomainsText"
            rows="3"
            placeholder="upstream-wp.example&#10;backup-wp.example"
            class="mt-1.5 w-full rounded-lg border border-border bg-bg px-3 py-2 text-sm"
            data-test="config-mirrors-input"
          />
        </label>
        <div class="space-y-3">
          <label class="block text-xs">
            <span class="font-medium">订阅分类 Slug（逗号分隔，默认聚焦单博主合集）</span>
            <input
              v-model="configForm.categorySlugsText"
              type="text"
              class="mt-1.5 w-full rounded-lg border border-border bg-bg px-3 py-2 text-sm"
              data-test="config-categories-input"
            />
          </label>
          <div class="grid grid-cols-2 gap-3">
            <label class="block text-xs">
              <span class="font-medium">定时巡检间隔（分钟，≥15）</span>
              <input
                v-model.number="configForm.syncIntervalMinutes"
                type="number"
                min="15"
                max="10080"
                class="mt-1.5 w-full rounded-lg border border-border bg-bg px-3 py-2 text-sm"
              />
            </label>
            <label class="mt-5 flex items-center gap-2 text-xs font-medium">
              <input v-model="configForm.enabled" type="checkbox" data-test="config-enabled-checkbox" />
              启用后台定时增量巡检
            </label>
          </div>
        </div>
      </div>
      <div class="mt-4 flex justify-end gap-2">
        <button type="button" class="btn-ghost text-xs" @click="showConfig = false">取消</button>
        <button type="button" class="btn-primary text-xs" :disabled="busy" data-test="save-config-btn" @click="saveConfig">
          保存源配置
        </button>
      </div>
    </div>

    <!-- 5-Minute Cold-Start Batch Binding Wizard -->
    <div v-if="showColdStart" class="card p-4 sm:p-5" data-test="cold-start-panel">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 class="m-0 text-base font-semibold">冷启动批量绑定向导</h3>
          <p class="mt-1 mb-0 text-xs text-muted">
            仅默认勾选 1:1 唯一精确命中的规范博主；多候选歧义或未命中项保持未勾选，须由您手动确认。
          </p>
        </div>
        <div class="flex items-center gap-2">
          <button type="button" class="btn-ghost text-xs" :disabled="busy" @click="scanColdStartIndex">
            {{ scanningIndex ? '拉取目录索引中...' : '重新扫描索引' }}
          </button>
          <button type="button" class="btn-ghost text-xs" @click="showColdStart = false">关闭向导</button>
        </div>
      </div>

      <div v-if="coldStartPreview" class="mt-4 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-bg/60 px-3 py-2 text-xs">
          <span>
            共拉取 <strong>{{ coldStartPreview.totalIndexPosts }}</strong> 篇合集（{{ coldStartPreview.pagesFetched }} 次请求，域：{{ coldStartPreview.resolvedDomain }}）｜
            精确 1:1 命中 <strong>{{ coldStartPreview.exactUniqueCount }}</strong> ｜
            歧义 <strong>{{ coldStartPreview.ambiguousCount }}</strong> ｜
            未命中 <strong>{{ coldStartPreview.unmatchedCount }}</strong> ｜
            已绑定 <strong>{{ coldStartPreview.alreadyBoundCount }}</strong>
          </span>
          <button
            type="button"
            class="btn-primary text-xs"
            :disabled="busy || selectedColdStartCount === 0"
            data-test="commit-cold-start-btn"
            @click="commitColdStartSelections"
          >
            确认绑定所选 {{ selectedColdStartCount }} 位博主
          </button>
        </div>

        <div class="max-h-96 overflow-auto rounded-lg border border-border">
          <table class="w-full border-collapse text-left text-xs">
            <thead class="sticky top-0 bg-surface text-muted">
              <tr class="border-b border-border">
                <th class="px-3 py-2">选</th>
                <th class="px-3 py-2">状态</th>
                <th class="px-3 py-2">上游合集标题</th>
                <th class="px-3 py-2">提取名 / 别名</th>
                <th class="px-3 py-2">绑定目标规范博主</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="item in coldStartPreview.items"
                :key="item.wpPostId"
                class="border-b border-border/60 last:border-b-0"
              >
                <td class="px-3 py-2">
                  <input
                    v-if="!item.alreadyBound"
                    type="checkbox"
                    :checked="Boolean(coldStartChecked[item.wpPostId])"
                    :disabled="!coldStartCreatorSelection[item.wpPostId]"
                    @change="toggleColdStartRow(item.wpPostId, ($event.target as HTMLInputElement).checked)"
                  />
                  <span v-else class="text-muted">—</span>
                </td>
                <td class="px-3 py-2 whitespace-nowrap">
                  <span v-if="item.confidence === 'exact_unique'" class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300">精确 1:1</span>
                  <span v-else-if="item.confidence === 'ambiguous'" class="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">多候选歧义</span>
                  <span v-else-if="item.confidence === 'already_bound'" class="rounded bg-surface-hover px-1.5 py-0.5 text-muted">已绑定</span>
                  <span v-else class="rounded bg-surface-hover px-1.5 py-0.5 text-muted">未命中</span>
                </td>
                <td class="px-3 py-2">
                  <div class="font-medium">{{ item.title }}</div>
                  <div class="text-[0.7rem] text-muted">{{ item.sourceCollectionId }}</div>
                </td>
                <td class="px-3 py-2">
                  <div>{{ item.primaryName }}</div>
                  <div v-if="item.aliases.length" class="text-[0.7rem] text-muted">别名：{{ item.aliases.join(' / ') }}</div>
                </td>
                <td class="px-3 py-2">
                  <span v-if="item.alreadyBound" class="text-muted">{{ item.boundCreatorName }}</span>
                  <select
                    v-else-if="item.candidates.length > 0"
                    class="rounded border border-border bg-bg px-2 py-1 text-xs"
                    :value="coldStartCreatorSelection[item.wpPostId] ?? ''"
                    @change="selectColdStartCreator(item.wpPostId, Number(($event.target as HTMLSelectElement).value) || null)"
                  >
                    <option value="">-- 请选择博主 --</option>
                    <option v-for="cand in item.candidates" :key="cand.creatorId" :value="cand.creatorId">
                      {{ cand.canonicalName }}（本地 {{ cand.localWorkCount }} 套 · {{ cand.matchedBy === 'alias' ? '别名命中' : '主名命中' }}）
                    </option>
                  </select>
                  <span v-else class="text-muted">暂无本地匹配</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- Main 3-Tier Cross-Source Reconciliation Workspace -->
    <div class="grid gap-5 lg:grid-cols-[20rem_minmax(0,1fr)]">
      <!-- Left: Subscribed Creators List -->
      <aside class="card p-3 sm:p-4">
        <div class="mb-3 flex items-center justify-between gap-2">
          <h3 class="m-0 text-sm font-semibold">已订阅博主（{{ overview.length }}）</h3>
          <button type="button" class="btn-ghost px-2 py-1 text-xs" :disabled="loading" @click="loadAll">刷新</button>
        </div>

        <div v-if="overview.length === 0" class="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted">
          尚未绑定任何上游合集。请先配置镜像域名并运行「冷启动批量绑定」。
        </div>

        <ul v-else class="m-0 list-none space-y-2 p-0" data-test="subscribed-creator-list">
          <li v-for="item in overview" :key="item.subscriptionId">
            <button
              type="button"
              class="w-full rounded-lg border px-3 py-2.5 text-left transition-colors"
              :class="selectedCreatorId === item.creatorId ? 'border-accent bg-accent/10' : 'border-border bg-bg/40 hover:bg-surface-hover'"
              :data-test="`creator-row-${item.creatorId}`"
              @click="selectCreator(item.creatorId)"
            >
              <div class="flex items-center justify-between gap-2">
                <span class="truncate text-sm font-medium">{{ item.creatorName }}</span>
                <span
                  v-if="item.counts.netMissing > 0"
                  class="shrink-0 rounded-full bg-red-500 px-2 py-0.5 text-[0.7rem] font-semibold text-white"
                >
                  缺 {{ item.counts.netMissing }}
                </span>
                <span v-else class="shrink-0 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[0.7rem] text-emerald-700 dark:text-emerald-300">
                  已齐
                </span>
              </div>
              <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.7rem] text-muted">
                <span>快照 {{ item.counts.totalActiveEntries }} 套</span>
                <span v-if="item.counts.likelyOwnedConfirmable > 0" class="text-amber-600 dark:text-amber-400">
                  待签认 {{ item.counts.likelyOwnedConfirmable }}
                </span>
                <span v-if="item.circuitBreakerTripped" class="font-semibold text-amber-700 dark:text-amber-300">
                  熔断保护
                </span>
              </div>
              <div v-if="item.lastUpdateNote" class="mt-1 truncate text-[0.68rem] text-muted">
                {{ item.lastUpdateNote }}
              </div>
            </button>
          </li>
        </ul>
      </aside>

      <!-- Right: Selected Creator 3-Tier Reconciliation Panel -->
      <div class="card p-4 sm:p-5">
        <div v-if="!reconciliation" class="py-10 text-center text-sm text-muted">
          请选择左侧已订阅博主查看三层跨源本地对账详情。
        </div>

        <template v-else>
          <div class="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
            <div>
              <div class="flex flex-wrap items-center gap-2">
                <h3 class="m-0 text-base font-semibold">{{ reconciliation.creatorName }}</h3>
                <span class="rounded border border-border px-2 py-0.5 text-xs text-muted">{{ reconciliation.sourceCollectionId }}</span>
              </div>
              <p class="mt-1 mb-0 text-xs text-muted">
                {{ reconciliation.collectionTitle }}
                <span v-if="reconciliation.lastUpdateNote"> · {{ reconciliation.lastUpdateNote }}</span>
              </p>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <a
                v-if="reconciliation.collectionUrl"
                :href="reconciliation.collectionUrl"
                target="_blank"
                rel="noopener noreferrer"
                class="btn-primary text-xs no-underline"
                data-test="open-upstream-post-link"
              >
                直达活跃镜像原帖 ↗
              </a>
              <button
                type="button"
                class="btn-ghost text-xs"
                :disabled="busy || !hasConfiguredDomain"
                @click="runSync({ creatorId: reconciliation.creatorId, force: true })"
              >
                仅刷新此博主
              </button>
              <template v-if="confirmingRemoveSubId === reconciliation.subscriptionId">
                <span class="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1 text-xs">
                  <span class="text-red-700 dark:text-red-300">确认移除此订阅与快照？</span>
                  <button
                    type="button"
                    class="rounded bg-red-600 px-2 py-0.5 font-semibold text-white hover:bg-red-700"
                    :disabled="busy"
                    data-test="confirm-remove-subscription-btn"
                    @click="removeCurrentSubscription"
                  >
                    确认移除
                  </button>
                  <button
                    type="button"
                    class="btn-ghost px-1.5 py-0.5 text-xs"
                    :disabled="busy"
                    data-test="cancel-remove-subscription-btn"
                    @click="confirmingRemoveSubId = null"
                  >
                    取消
                  </button>
                </span>
              </template>
              <button
                v-else
                type="button"
                class="btn-ghost text-xs text-red-600 dark:text-red-400"
                :disabled="busy"
                data-test="remove-subscription-btn"
                @click="requestRemoveSubscription"
              >
                移除订阅
              </button>
            </div>
          </div>

          <div
            v-if="reconciliation.circuitBreakerTripped"
            class="mt-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
            role="alert"
            data-test="creator-circuit-warning"
          >
            {{ reconciliation.circuitBreakerReason }}
          </div>

          <!-- 3-Tier Tabs -->
          <div class="mt-4 flex flex-wrap gap-2 border-b border-border pb-3" role="tablist">
            <button
              type="button"
              role="tab"
              :aria-selected="activeBucketTab === 'netMissing'"
              class="rounded-lg px-3 py-1.5 text-xs font-semibold"
              :class="activeBucketTab === 'netMissing' ? 'bg-red-500/15 text-red-700 dark:text-red-300' : 'text-muted hover:bg-surface-hover'"
              data-test="tab-net-missing"
              @click="activeBucketTab = 'netMissing'"
            >
              真正净缺失（{{ reconciliation.counts.netMissing }}）
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="activeBucketTab === 'likelyOwned'"
              class="rounded-lg px-3 py-1.5 text-xs font-semibold"
              :class="activeBucketTab === 'likelyOwned' ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300' : 'text-muted hover:bg-surface-hover'"
              data-test="tab-likely-owned"
              @click="activeBucketTab = 'likelyOwned'"
            >
              本地/Costuan 疑似已有（{{ reconciliation.counts.likelyOwnedUnaccepted }}）
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="activeBucketTab === 'confirmed'"
              class="rounded-lg px-3 py-1.5 text-xs font-semibold"
              :class="activeBucketTab === 'confirmed' ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'text-muted hover:bg-surface-hover'"
              data-test="tab-confirmed"
              @click="activeBucketTab = 'confirmed'"
            >
              已确认满足（{{ reconciliation.counts.confirmedSatisfied }}）
            </button>
          </div>

          <!-- Bucket 1: Net Missing -->
          <div v-if="activeBucketTab === 'netMissing'" class="mt-4 space-y-2" data-test="bucket-net-missing">
            <p v-if="reconciliation.buckets.netMissing.length === 0" class="py-6 text-center text-xs text-muted">
              该博主当前没有净缺失作品。
            </p>
            <div
              v-for="entry in reconciliation.buckets.netMissing"
              :key="entry.entryId"
              class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-bg/40 px-3 py-2.5 text-xs"
            >
              <div>
                <div class="flex flex-wrap items-center gap-2">
                  <span v-if="entry.sourceOrderLabel" class="rounded bg-surface-hover px-1.5 py-0.5 font-mono font-semibold">
                    {{ entry.sourceOrderLabel }}
                  </span>
                  <span class="font-medium">{{ entry.cleanTitle }}</span>
                  <span v-if="entry.mediaSummary" class="text-muted">[{{ entry.mediaSummary }}]</span>
                  <span v-if="entry.orderCollision" class="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">
                    同号双作碰撞
                  </span>
                </div>
              </div>
              <span class="font-mono text-[0.7rem] text-muted">{{ entry.entryKey }}</span>
            </div>
          </div>

          <!-- Bucket 2: Likely Owned Unaccepted (with Atomic Co-Migration Confirmation) -->
          <div v-else-if="activeBucketTab === 'likelyOwned'" class="mt-4 space-y-3" data-test="bucket-likely-owned">
            <div
              v-if="reconciliation.counts.likelyOwnedConfirmable > 0"
              class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs"
            >
              <div>
                <div class="font-semibold text-amber-800 dark:text-amber-200">
                  有 {{ reconciliation.counts.likelyOwnedConfirmable }} 条精确命中本地唯一在线作品，可一键批量签认
                </div>
                <div v-if="reconciliation.counts.totalLegacyCostuanCoMigrations > 0" class="mt-0.5 text-amber-700 dark:text-amber-300" data-test="co-migration-disclosure">
                  透明保护：本次签认将在同一原子事务中同步协同迁移 {{ reconciliation.counts.totalLegacyCostuanCoMigrations }} 条既有来源（如 Costuan）旧覆盖记录，确保原有覆盖计数与下载缺口零回退。
                </div>
              </div>
              <button
                type="button"
                class="btn-primary shrink-0 text-xs"
                :disabled="busy"
                data-test="confirm-all-legacy-btn"
                @click="confirmAllLegacyOwned"
              >
                确认这批本地已有可满足（{{ reconciliation.counts.likelyOwnedConfirmable }}）
              </button>
            </div>

            <p v-if="reconciliation.buckets.likelyOwnedUnaccepted.length === 0" class="py-6 text-center text-xs text-muted">
              当前没有待签认的疑似已有条目。
            </p>

            <div
              v-for="entry in reconciliation.buckets.likelyOwnedUnaccepted"
              :key="entry.entryId"
              class="rounded-lg border border-border bg-bg/40 px-3 py-2.5 text-xs"
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-2">
                  <span v-if="entry.sourceOrderLabel" class="rounded bg-surface-hover px-1.5 py-0.5 font-mono font-semibold">
                    {{ entry.sourceOrderLabel }}
                  </span>
                  <span class="font-medium">{{ entry.cleanTitle }}</span>
                  <span v-if="entry.mediaSummary" class="text-muted">[{{ entry.mediaSummary }}]</span>
                </div>
                <span
                  v-if="entry.canOneClickConfirm"
                  class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300"
                >
                  可一键签认
                </span>
                <span
                  v-else-if="entry.subKind === 'other_source_only_match'"
                  class="rounded bg-blue-500/15 px-1.5 py-0.5 text-blue-700 dark:text-blue-300"
                >
                  其他来源已登记未下载
                </span>
                <span v-else class="rounded bg-surface-hover px-1.5 py-0.5 text-muted">需人工核对</span>
              </div>
              <div class="mt-1 text-[0.72rem] text-muted">{{ entry.reason }}</div>
              <div v-if="entry.candidates.length" class="mt-1.5 flex flex-wrap gap-2 text-[0.7rem] text-muted">
                <span v-for="cand in entry.candidates" :key="cand.workId" class="rounded border border-border px-2 py-0.5">
                  Work #{{ cand.workId }}：{{ cand.workTitle }}
                  <template v-if="cand.folderName">（目录：{{ cand.folderName }}）</template>
                  <template v-if="cand.legacyCostuanCoMigrationCount > 0"> · 协同迁移 {{ cand.legacyCostuanCoMigrationCount }} 条旧覆盖</template>
                </span>
              </div>
            </div>
          </div>

          <!-- Bucket 3: Confirmed Satisfied -->
          <div v-else class="mt-4 space-y-2" data-test="bucket-confirmed">
            <p v-if="reconciliation.buckets.confirmedSatisfied.length === 0" class="py-6 text-center text-xs text-muted">
              暂无已确认满足的条目。
            </p>
            <div
              v-for="entry in reconciliation.buckets.confirmedSatisfied"
              :key="entry.entryId"
              class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-bg/30 px-3 py-2 text-xs text-muted"
            >
              <div>
                <span v-if="entry.sourceOrderLabel" class="mr-2 font-mono">{{ entry.sourceOrderLabel }}</span>
                <span>{{ entry.cleanTitle }}</span>
              </div>
              <span>{{ entry.reason }}</span>
            </div>
          </div>
        </template>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import {
  commitUpstreamBindings,
  confirmLegacyLocalCoverage,
  deleteUpstreamSubscription,
  fetchCreatorReconciliation,
  fetchUpstreamOverview,
  fetchUpstreamSources,
  previewUpstreamColdStart,
  triggerUpstreamSync,
  updateUpstreamSource,
  type ColdStartPreviewResult,
  type CreatorReconciliationResult,
  type UpstreamRadarOverviewItem,
  type UpstreamRadarSummary,
  type UpstreamSourceSummary
} from '../api/upstream-radar';

const UPSTREAM_RADAR_UPDATED_EVENT = 'cosgallery:upstream-radar-updated';
function emitRadarUpdated(totalNetMissing?: number) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(UPSTREAM_RADAR_UPDATED_EVENT, {
        detail: typeof totalNetMissing === 'number' ? { totalNetMissing } : undefined
      })
    );
  }
}

const selectedSource = ref('ecytt');
const sources = ref<UpstreamSourceSummary[]>([]);
const overview = ref<UpstreamRadarOverviewItem[]>([]);
const hasLoadedOnce = ref(false);
const selectedCreatorId = ref<number | null>(null);
const reconciliation = ref<CreatorReconciliationResult | null>(null);
const activeBucketTab = ref<'netMissing' | 'likelyOwned' | 'confirmed'>('netMissing');
const confirmingRemoveSubId = ref<number | null>(null);

const summary = computed<UpstreamRadarSummary | null>(() => {
  if (!hasLoadedOnce.value) return null;
  let totalNetMissing = 0;
  let creatorsWithNetMissing = 0;
  let totalLikelyOwned = 0;
  let totalLikelyOwnedConfirmable = 0;
  let circuitOpenCount = 0;
  let lastSyncedAt: string | null = null;

  for (const s of sources.value) {
    if (s.lastSyncedAt && (!lastSyncedAt || s.lastSyncedAt > lastSyncedAt)) {
      lastSyncedAt = s.lastSyncedAt;
    }
  }
  for (const item of overview.value) {
    totalNetMissing += item.counts.netMissing;
    if (item.counts.netMissing > 0) creatorsWithNetMissing += 1;
    totalLikelyOwned += item.counts.likelyOwnedUnaccepted;
    totalLikelyOwnedConfirmable += item.counts.likelyOwnedConfirmable;
    if (item.circuitBreakerTripped) circuitOpenCount += 1;
  }
  return {
    enabledSources: sources.value.filter((s) => s.enabled).length,
    subscribedCreators: overview.value.length,
    totalNetMissing,
    creatorsWithNetMissing,
    totalLikelyOwned,
    totalLikelyOwnedConfirmable,
    circuitOpenCount,
    lastSyncedAt
  };
});

const loading = ref(false);
const syncing = ref(false);
const scanningIndex = ref(false);
const confirming = ref(false);
const notice = ref('');
const error = ref('');

const showConfig = ref(false);
const showColdStart = ref(false);
const coldStartPreview = ref<ColdStartPreviewResult | null>(null);
const coldStartChecked = reactive<Record<number, boolean>>({});
const coldStartCreatorSelection = reactive<Record<number, number | null>>({});

const configForm = reactive({
  enabled: false,
  mirrorDomainsText: '',
  categorySlugsText: 'cosplay-gallery, foreign-photos',
  syncIntervalMinutes: 720
});

const activeSource = computed(() => sources.value.find((s) => s.source === selectedSource.value) ?? sources.value[0] ?? null);
const hasConfiguredDomain = computed(() => Boolean(activeSource.value && activeSource.value.mirrorDomains.length > 0));
const busy = computed(() => loading.value || syncing.value || scanningIndex.value || confirming.value);
const selectedColdStartCount = computed(() => {
  if (!coldStartPreview.value) return 0;
  return coldStartPreview.value.items.filter(
    (item) => !item.alreadyBound && coldStartChecked[item.wpPostId] && coldStartCreatorSelection[item.wpPostId]
  ).length;
});

function formatTime(iso: string | null): string {
  if (!iso) return '尚未执行';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function hydrateConfigForm() {
  if (!activeSource.value) return;
  configForm.enabled = activeSource.value.enabled;
  configForm.mirrorDomainsText = activeSource.value.mirrorDomains.join('\n');
  configForm.categorySlugsText = activeSource.value.categorySlugs.join(', ');
  configForm.syncIntervalMinutes = activeSource.value.syncIntervalMinutes;
}

async function loadAll() {
  loading.value = true;
  error.value = '';
  confirmingRemoveSubId.value = null;
  try {
    const [srcRes, ovRes] = await Promise.all([
      fetchUpstreamSources(),
      fetchUpstreamOverview(selectedSource.value)
    ]);
    sources.value = srcRes.sources;
    overview.value = ovRes.items;
    hasLoadedOnce.value = true;
    hydrateConfigForm();

    if (ovRes.items.length > 0) {
      const targetId =
        selectedCreatorId.value && ovRes.items.some((i) => i.creatorId === selectedCreatorId.value)
          ? selectedCreatorId.value
          : ovRes.items[0]!.creatorId;
      await selectCreator(targetId);
    } else {
      selectedCreatorId.value = null;
      reconciliation.value = null;
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '加载更新雷达数据失败';
  } finally {
    loading.value = false;
  }
}

async function selectCreator(creatorId: number) {
  selectedCreatorId.value = creatorId;
  confirmingRemoveSubId.value = null;
  error.value = '';
  try {
    reconciliation.value = await fetchCreatorReconciliation(creatorId, selectedSource.value);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '读取博主对账详情失败';
  }
}

async function saveConfig() {
  error.value = '';
  notice.value = '';
  loading.value = true;
  try {
    const mirrorDomains = configForm.mirrorDomainsText
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const categorySlugs = configForm.categorySlugsText
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    await updateUpstreamSource(selectedSource.value, {
      enabled: configForm.enabled,
      mirrorDomains,
      categorySlugs,
      syncIntervalMinutes: configForm.syncIntervalMinutes
    });
    showConfig.value = false;
    notice.value = '上游源镜像池与巡检配置已保存。';
    await loadAll();
    emitRadarUpdated(summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '保存配置失败';
  } finally {
    loading.value = false;
  }
}

async function openColdStartWizard() {
  showColdStart.value = true;
  if (!coldStartPreview.value) {
    await scanColdStartIndex();
  }
}

async function scanColdStartIndex() {
  scanningIndex.value = true;
  error.value = '';
  notice.value = '';
  try {
    const result = await previewUpstreamColdStart(selectedSource.value);
    coldStartPreview.value = result;
    for (const key of Object.keys(coldStartChecked)) delete coldStartChecked[Number(key)];
    for (const key of Object.keys(coldStartCreatorSelection)) delete coldStartCreatorSelection[Number(key)];
    for (const item of result.items) {
      if (!item.alreadyBound) {
        coldStartCreatorSelection[item.wpPostId] = item.recommendedCreatorId;
        coldStartChecked[item.wpPostId] = item.defaultSelected;
      }
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '拉取上游目录索引失败';
  } finally {
    scanningIndex.value = false;
  }
}

function toggleColdStartRow(wpPostId: number, checked: boolean) {
  coldStartChecked[wpPostId] = checked;
}

function selectColdStartCreator(wpPostId: number, creatorId: number | null) {
  coldStartCreatorSelection[wpPostId] = creatorId;
  coldStartChecked[wpPostId] = Boolean(creatorId);
}

async function commitColdStartSelections() {
  if (!coldStartPreview.value) return;
  const bindings = coldStartPreview.value.items
    .filter((item) => !item.alreadyBound && coldStartChecked[item.wpPostId] && coldStartCreatorSelection[item.wpPostId])
    .map((item) => ({
      wpPostId: item.wpPostId,
      creatorId: coldStartCreatorSelection[item.wpPostId]!,
      collectionTitle: item.title,
      declaredWorkCount: item.declaredWorkCount,
      categories: item.categories
    }));
  if (!bindings.length) return;

  loading.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await commitUpstreamBindings(selectedSource.value, bindings);
    notice.value = `已成功绑定 ${res.boundCount} 位博主，可点击「立即增量检查」拉取最新目录快照。`;
    showColdStart.value = false;
    coldStartPreview.value = null;
    await loadAll();
    emitRadarUpdated(summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '批量绑定失败';
  } finally {
    loading.value = false;
  }
}

async function runSync(options: { creatorId?: number; force?: boolean } = {}) {
  syncing.value = true;
  error.value = '';
  notice.value = '';
  try {
    const result = await triggerUpstreamSync(selectedSource.value, options);
    notice.value = `检查完成：更新 ${result.updatedCount} 篇、无变化 ${result.unchangedCount} 篇` +
      (result.circuitOpenCount > 0 ? `、熔断保护 ${result.circuitOpenCount} 篇` : '') +
      (result.errorCount > 0 ? `、失败 ${result.errorCount} 篇` : '') + '。';
    await loadAll();
    emitRadarUpdated(summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '增量检查失败';
  } finally {
    syncing.value = false;
  }
}

async function confirmAllLegacyOwned() {
  if (!reconciliation.value) return;
  const confirmableItems = reconciliation.value.buckets.likelyOwnedUnaccepted
    .filter((item) => item.canOneClickConfirm && item.recommendedLocalWorkId !== null)
    .map((item) => ({
      entryId: item.entryId,
      localWorkId: item.recommendedLocalWorkId!
    }));
  if (!confirmableItems.length) return;

  confirming.value = true;
  error.value = '';
  notice.value = '';
  try {
    const receipt = await confirmLegacyLocalCoverage(reconciliation.value.creatorId, {
      source: selectedSource.value,
      requestKey: typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `legacy-${Date.now()}`,
      items: confirmableItems
    });
    notice.value =
      `已签认 ${receipt.confirmedCount} 条本地已有作品` +
      (receipt.attachedPostCount > 0 ? `（补挂 ${receipt.attachedPostCount} 条在线 Post 索引）` : '') +
      (receipt.coMigratedSiblingCount > 0
        ? `，并同步协同迁移 ${receipt.coMigratedSiblingCount} 条既有来源旧覆盖（零回退）`
        : '') + '。';
    await loadAll();
    emitRadarUpdated(summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '批量签认失败';
  } finally {
    confirming.value = false;
  }
}

function requestRemoveSubscription() {
  if (!reconciliation.value) return;
  confirmingRemoveSubId.value = reconciliation.value.subscriptionId;
}

async function removeCurrentSubscription() {
  if (!reconciliation.value) return;
  if (confirmingRemoveSubId.value !== reconciliation.value.subscriptionId) {
    confirmingRemoveSubId.value = reconciliation.value.subscriptionId;
    return;
  }
  const targetSubId = reconciliation.value.subscriptionId;
  const targetCreatorName = reconciliation.value.creatorName;
  loading.value = true;
  error.value = '';
  notice.value = '';
  try {
    await deleteUpstreamSubscription(targetSubId);
    confirmingRemoveSubId.value = null;
    notice.value = `已移除 ${targetCreatorName} 的上游订阅（不触碰任何已入库权威作品）。`;
    selectedCreatorId.value = null;
    reconciliation.value = null;
    await loadAll();
    emitRadarUpdated(summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '移除订阅失败';
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void loadAll();
});
</script>
