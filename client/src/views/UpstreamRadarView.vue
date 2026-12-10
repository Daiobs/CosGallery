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
            仅在独立快照表记录上游目录变更，不向权威作品库提前写入未下载 Work；区分「已收录追更」与「0套观察名单」，支持本地博主反查与 Costuan 零回退协同签认。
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
            冷启动绑定与反查
          </button>
          <button
            type="button"
            class="btn-ghost text-xs"
            :disabled="busy || ownedOverviewItems.length === 0"
            data-test="open-global-backlog-btn"
            @click="openGlobalBacklogDrawer"
          >
            全库旧账一键收口
          </button>
          <button
            type="button"
            class="btn-ghost text-xs"
            :disabled="busy"
            data-test="open-staging-unpack-btn"
            @click="toggleStagingDrawer"
          >
            {{ showStagingDrawer ? '收起转存与解包台' : '转存批次与解包台' }}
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
          <div class="text-xs text-muted">已收录追更博主</div>
          <div class="mt-1 text-xl font-semibold" data-test="metric-subscribed">
            {{ summary.ownedSubscribedCreators }}
            <span v-if="(summary.rosterOnlySubscribedCreators ?? 0) > 0" class="text-xs font-normal text-muted">
              （另有名单观察 {{ summary.rosterOnlySubscribedCreators }} 位）
            </span>
          </div>
        </div>
        <div class="rounded-lg border border-border bg-bg/60 p-3">
          <div class="text-xs text-muted">追更净缺失（计入红点）</div>
          <div class="mt-1 text-xl font-semibold text-red-600 dark:text-red-400" data-test="metric-net-missing">
            {{ summary.ownedNetMissing }}
            <span class="text-xs font-normal text-muted">（{{ summary.ownedCreatorsWithNetMissing }} 位已收博主）</span>
          </div>
          <div
            v-if="(summary.rosterOnlyNetMissing ?? 0) > 0 || (summary.totalIgnored ?? 0) > 0"
            class="mt-0.5 text-[0.7rem] text-muted"
          >
            <span v-if="(summary.rosterOnlyNetMissing ?? 0) > 0">0套名单 {{ summary.rosterOnlyNetMissing }}</span>
            <span v-if="(summary.rosterOnlyNetMissing ?? 0) > 0 && (summary.totalIgnored ?? 0) > 0"> · </span>
            <span v-if="(summary.totalIgnored ?? 0) > 0">已忽略 {{ summary.totalIgnored }}</span>
          </div>
        </div>
        <div class="rounded-lg border border-border bg-bg/60 p-3">
          <div class="text-xs text-muted">疑似本地已有（待核对）</div>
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
    <UpstreamStagingUnpackDrawer
      v-if="showStagingDrawer"
      :creator-options="stagingCreatorOptions"
      @close="showStagingDrawer = false"
      @changed="onStagingOrUnpackChanged"
    />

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

    <!-- Cold-Start Batch Binding & Local Owned Creator Reverse-Lookup Wizard -->
    <div v-if="showColdStart" class="card p-4 sm:p-5" data-test="cold-start-panel">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 class="m-0 text-base font-semibold">冷启动批量绑定与本地已收博主反查</h3>
          <p class="mt-1 mb-0 text-xs text-muted">
            默认仅自动勾选<strong>本地已收录（&gt;0套）</strong>的 1:1 唯一精确命中；仅在名单（0套）、多候选歧义及反查模糊建议均保持未勾选，须由您手动确认。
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
        <!-- Wizard Mode Tabs & Commit Bar -->
        <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-bg/60 px-3 py-2 text-xs">
          <div class="flex flex-wrap items-center gap-2">
            <button
              type="button"
              class="rounded-md px-2.5 py-1 font-semibold"
              :class="coldStartTab === 'upstream' ? 'bg-accent/15 text-accent' : 'text-muted hover:bg-surface-hover'"
              data-test="cold-start-tab-upstream"
              @click="coldStartTab = 'upstream'"
            >
              上游合集视角（{{ coldStartPreview.totalIndexPosts }}）
            </button>
            <button
              type="button"
              class="rounded-md px-2.5 py-1 font-semibold"
              :class="coldStartTab === 'reverse' ? 'bg-accent/15 text-accent' : 'text-muted hover:bg-surface-hover'"
              data-test="cold-start-tab-reverse"
              @click="coldStartTab = 'reverse'"
            >
              本地已收反查（未绑 {{ coldStartPreview.unboundOwnedCreatorsCount ?? unboundOwnedCreatorsList.length }} / 共 {{ coldStartPreview.totalOwnedCreators ?? 0 }}）
            </button>
          </div>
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

        <!-- Tab 1: Upstream Collection Index View -->
        <template v-if="coldStartTab === 'upstream'">
          <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
            <span>
              共拉取 <strong>{{ coldStartPreview.totalIndexPosts }}</strong> 篇（{{ coldStartPreview.pagesFetched }} 次请求，域：{{ coldStartPreview.resolvedDomain }}）｜
              已收精确 <strong>{{ coldStartPreview.exactUniqueOwnedCount ?? coldStartPreview.exactUniqueCount }}</strong> ｜
              名单0套精确 <strong>{{ coldStartPreview.exactUniqueRosterOnlyCount ?? 0 }}</strong> ｜
              歧义 <strong>{{ coldStartPreview.ambiguousCount }}</strong> ｜
              未命中 <strong>{{ coldStartPreview.unmatchedCount }}</strong> ｜
              已绑定 <strong>{{ coldStartPreview.alreadyBoundCount }}</strong>
            </span>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <input
              v-model="coldStartSearch"
              type="search"
              placeholder="搜索上游标题 / 博主名 / post:id..."
              class="w-56 rounded-lg border border-border bg-bg px-2.5 py-1 text-xs"
              data-test="cold-start-search-input"
            />
            <button
              v-for="pill in coldStartFilterPills"
              :key="pill.key"
              type="button"
              class="rounded-full border px-2.5 py-0.5 text-xs"
              :class="coldStartFilter === pill.key ? 'border-accent bg-accent/10 font-semibold text-accent' : 'border-border text-muted hover:bg-surface-hover'"
              @click="coldStartFilter = pill.key"
            >
              {{ pill.label }}（{{ pill.count }}）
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
                <tr v-if="filteredColdStartItems.length === 0">
                  <td colspan="5" class="px-3 py-6 text-center text-muted">当前筛选条件下没有上游合集。</td>
                </tr>
                <tr
                  v-for="item in pagedColdStartItems"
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
                    <span
                      v-if="item.confidence === 'exact_unique' && !item.isRosterOnly"
                      class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300"
                    >
                      精确 1:1
                    </span>
                    <span
                      v-else-if="item.confidence === 'exact_unique' && item.isRosterOnly"
                      class="rounded bg-slate-500/15 px-1.5 py-0.5 text-muted"
                    >
                      仅在名单(0套)
                    </span>
                    <span v-else-if="item.confidence === 'ambiguous'" class="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">
                      多候选歧义
                    </span>
                    <span v-else-if="item.confidence === 'already_bound'" class="rounded bg-surface-hover px-1.5 py-0.5 text-muted">
                      已绑定
                    </span>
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

          <div
            v-if="filteredColdStartItems.length > coldStartPageSize"
            class="flex items-center justify-between text-xs text-muted"
          >
            <span>共 {{ filteredColdStartItems.length }} 项（当前第 {{ coldStartPage }} / {{ coldStartTotalPages }} 页）</span>
            <div class="flex items-center gap-2">
              <button type="button" class="btn-ghost px-2 py-1 text-xs" :disabled="coldStartPage <= 1" @click="coldStartPage -= 1">上一页</button>
              <button type="button" class="btn-ghost px-2 py-1 text-xs" :disabled="coldStartPage >= coldStartTotalPages" @click="coldStartPage += 1">下一页</button>
            </div>
          </div>
        </template>

        <!-- Tab 2: Local Owned Creators Reverse Lookup + Fuzzy Suggestions -->
        <template v-else>
          <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-muted" data-test="reverse-lookup-summary">
            <span>
              本地已收博主共 <strong>{{ coldStartPreview.totalOwnedCreators ?? 0 }}</strong> 位｜
              已绑定 <strong>{{ coldStartPreview.boundOwnedCreatorsCount ?? 0 }}</strong> 位｜
              尚未绑定 <strong>{{ coldStartPreview.unboundOwnedCreatorsCount ?? unboundOwnedCreatorsList.length }}</strong> 位｜
              模糊建议命中 <strong>{{ coldStartPreview.unboundOwnedWithSuggestionsCount ?? 0 }}</strong> 位（绝不自动勾选，需人工核对后确认）
            </span>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <input
              v-model="reverseSearch"
              type="search"
              placeholder="搜索本地已收博主名 / 别名..."
              class="w-56 rounded-lg border border-border bg-bg px-2.5 py-1 text-xs"
              data-test="reverse-lookup-search-input"
            />
            <button
              type="button"
              class="rounded-full border px-2.5 py-0.5 text-xs"
              :class="reverseFilter === 'with_suggestions' ? 'border-accent bg-accent/10 font-semibold text-accent' : 'border-border text-muted hover:bg-surface-hover'"
              data-test="reverse-filter-suggested"
              @click="reverseFilter = 'with_suggestions'"
            >
              有模糊建议（{{ unboundOwnedWithSuggestionsList.length }}）
            </button>
            <button
              type="button"
              class="rounded-full border px-2.5 py-0.5 text-xs"
              :class="reverseFilter === 'all' ? 'border-accent bg-accent/10 font-semibold text-accent' : 'border-border text-muted hover:bg-surface-hover'"
              data-test="reverse-filter-all"
              @click="reverseFilter = 'all'"
            >
              全部未绑（{{ unboundOwnedCreatorsList.length }}）
            </button>
            <button
              type="button"
              class="rounded-full border px-2.5 py-0.5 text-xs"
              :class="reverseFilter === 'no_suggestions' ? 'border-accent bg-accent/10 font-semibold text-accent' : 'border-border text-muted hover:bg-surface-hover'"
              data-test="reverse-filter-none"
              @click="reverseFilter = 'no_suggestions'"
            >
              暂无候选（{{ unboundOwnedCreatorsList.length - unboundOwnedWithSuggestionsList.length }}）
            </button>
          </div>

          <div class="max-h-96 overflow-auto rounded-lg border border-border" data-test="reverse-lookup-table">
            <table class="w-full border-collapse text-left text-xs">
              <thead class="sticky top-0 bg-surface text-muted">
                <tr class="border-b border-border">
                  <th class="px-3 py-2">选</th>
                  <th class="px-3 py-2">本地已收规范博主</th>
                  <th class="px-3 py-2">最佳模糊建议</th>
                  <th class="px-3 py-2">选择要绑定的上游合集</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="filteredReverseCreators.length === 0">
                  <td colspan="4" class="px-3 py-6 text-center text-muted">当前筛选条件下没有未绑定的本地已收博主。</td>
                </tr>
                <tr
                  v-for="creator in filteredReverseCreators"
                  :key="creator.creatorId"
                  class="border-b border-border/60 last:border-b-0"
                  :data-test="`reverse-creator-row-${creator.creatorId}`"
                >
                  <td class="px-3 py-2">
                    <input
                      type="checkbox"
                      :checked="Boolean(reverseChecked[creator.creatorId])"
                      :disabled="!reversePostSelection[creator.creatorId]"
                      :data-test="`reverse-check-${creator.creatorId}`"
                      @change="toggleReverseRow(creator.creatorId, ($event.target as HTMLInputElement).checked)"
                    />
                  </td>
                  <td class="px-3 py-2">
                    <div class="flex items-center gap-1.5 font-medium">
                      <span>{{ creator.canonicalName }}</span>
                      <span class="rounded bg-surface-hover px-1.5 py-0.5 text-[0.68rem] text-muted">
                        本地 {{ creator.localWorkCount }} 套
                      </span>
                    </div>
                    <div v-if="creator.aliases.length" class="mt-0.5 text-[0.7rem] text-muted">
                      别名：{{ creator.aliases.join(' / ') }}
                    </div>
                  </td>
                  <td class="px-3 py-2">
                    <template v-if="creator.suggestions.length > 0">
                      <span
                        class="rounded px-1.5 py-0.5 text-[0.7rem]"
                        :class="
                          creator.suggestions[0]!.matchKind === 'exact_unique' || creator.suggestions[0]!.matchKind === 'compact_exact'
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                        "
                      >
                        {{ creator.suggestions[0]!.reason }}
                      </span>
                      <div class="mt-0.5 text-[0.7rem] text-muted">
                        {{ creator.suggestions[0]!.primaryName }}（{{ creator.suggestions[0]!.sourceCollectionId }}）
                      </div>
                    </template>
                    <span v-else class="text-muted">上游暂无相近标题</span>
                  </td>
                  <td class="px-3 py-2">
                    <select
                      class="max-w-xs rounded border border-border bg-bg px-2 py-1 text-xs"
                      :value="reversePostSelection[creator.creatorId] ?? ''"
                      :data-test="`reverse-select-${creator.creatorId}`"
                      @change="selectReversePost(creator.creatorId, Number(($event.target as HTMLSelectElement).value) || null)"
                    >
                      <option value="">-- 请选择上游合集 --</option>
                      <optgroup v-if="creator.suggestions.length > 0" label="模糊推荐候选">
                        <option v-for="sug in creator.suggestions" :key="`sug-${sug.wpPostId}`" :value="sug.wpPostId">
                          [{{ Math.round(sug.score * 100) }}%] {{ sug.primaryName }} · {{ sug.title }}（{{ sug.sourceCollectionId }}）
                        </option>
                      </optgroup>
                      <optgroup v-if="unboundUpstreamPostsList.length > 0" label="全部未绑定上游合集">
                        <option
                          v-for="up in unboundUpstreamPostsList"
                          :key="`all-${up.wpPostId}`"
                          :value="up.wpPostId"
                        >
                          {{ up.primaryName }} · {{ up.sourceCollectionId }}
                        </option>
                      </optgroup>
                    </select>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </div>
    </div>

    <!-- Global Backlog Resolution & Reliable High-Water Mark Cleanup Drawer -->
    <div v-if="showGlobalBacklog" class="card p-4 sm:p-5" data-test="global-backlog-panel">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 class="m-0 text-base font-semibold">全库旧账一键收口与高水位线清噪</h3>
          <p class="mt-1 mb-0 text-xs text-muted">
            仅作用于本地已收录（&gt;0套）追更博主：支持高水位线历史清噪（100% 可一键撤销，绝不误伤手工忽略与真新更）、全库 Tier 0 精确签认与 P/V+体积双印证人工核对。
          </p>
        </div>
        <div class="flex items-center gap-2">
          <button
            type="button"
            class="btn-ghost text-xs"
            :disabled="backlogLoading || backlogWorking"
            data-test="refresh-backlog-preview-btn"
            @click="loadGlobalBacklogPreview"
          >
            {{ backlogLoading ? '重新测算中...' : '刷新全库预览' }}
          </button>
          <button
            type="button"
            class="btn-ghost text-xs"
            :disabled="backlogWorking"
            data-test="close-global-backlog-btn"
            @click="showGlobalBacklog = false"
          >
            关闭
          </button>
        </div>
      </div>

      <div
        v-if="backlogProgressText"
        class="mt-3 rounded-lg border border-accent/30 bg-accent/10 px-3 py-2 text-xs font-medium text-accent"
        role="status"
        data-test="backlog-progress-banner"
      >
        {{ backlogProgressText }}
      </div>

      <div v-if="backlogLoading && !backlogPreview" class="py-8 text-center text-xs text-muted">
        正在汇总全库已收博主的高水位线旧账、Tier 0 精确命中与双印证人工核对候选...
      </div>

      <div v-else-if="backlogPreview" class="mt-4 space-y-4">
        <!-- 3-Tab Header -->
        <div class="flex flex-wrap items-center gap-2 border-b border-border pb-3" role="tablist">
          <button
            type="button"
            role="tab"
            :aria-selected="globalBacklogTab === 'hwm'"
            class="rounded-lg px-3 py-1.5 text-xs font-semibold"
            :class="globalBacklogTab === 'hwm' ? 'bg-accent/15 text-accent' : 'text-muted hover:bg-surface-hover'"
            data-test="backlog-tab-hwm"
            @click="globalBacklogTab = 'hwm'"
          >
            高水位线历史清噪（{{ backlogPreview.hwmCleanup.totalHistoricalEntries }}）
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="globalBacklogTab === 'tier0'"
            class="rounded-lg px-3 py-1.5 text-xs font-semibold"
            :class="globalBacklogTab === 'tier0' ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300' : 'text-muted hover:bg-surface-hover'"
            data-test="backlog-tab-tier0"
            @click="globalBacklogTab = 'tier0'"
          >
            全库精确签认 (Tier 0)（{{ backlogPreview.tier0Confirm.totalConfirmableEntries }}）
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="globalBacklogTab === 'manual'"
            class="rounded-lg px-3 py-1.5 text-xs font-semibold"
            :class="globalBacklogTab === 'manual' ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'text-muted hover:bg-surface-hover'"
            data-test="backlog-tab-manual"
            @click="globalBacklogTab = 'manual'"
          >
            全库双印证人工核对（{{ backlogPreview.highConfidenceManual.totalEntries }}）
          </button>
        </div>

        <!-- Tab 1: HWM Historical Cleanup -->
        <div v-if="globalBacklogTab === 'hwm'" class="space-y-3" data-test="backlog-panel-hwm">
          <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-bg/60 px-3 py-2.5 text-xs">
            <div class="space-y-1">
              <div>
                将忽略历史旧账 <strong>{{ selectedHwmHistoricalCount }}</strong> / {{ backlogPreview.hwmCleanup.totalHistoricalEntries }} 条（涉及 {{ selectedHwmCreatorIds.length }} / {{ backlogPreview.hwmCleanup.creatorsCount }} 位博主），
                安全保留 <strong class="text-emerald-700 dark:text-emerald-300">{{ backlogPreview.hwmCleanup.totalPreservedNewEntries }}</strong> 条真新更。
              </div>
              <div v-if="backlogPreview.hwmCleanup.hwmAlreadyIgnoredCount > 0" class="text-muted">
                当前已有 {{ backlogPreview.hwmCleanup.hwmAlreadyIgnoredCount }} 条历史旧账处于高水位线清噪状态，可随时一键撤销（不影响您的手工忽略条目）。
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <button
                v-if="backlogPreview.hwmCleanup.hwmAlreadyIgnoredCount > 0"
                type="button"
                class="btn-ghost text-xs"
                :disabled="backlogWorking"
                data-test="backlog-hwm-restore-btn"
                @click="executeGlobalHwmRestore"
              >
                撤销全部高水位线清噪（{{ backlogPreview.hwmCleanup.hwmAlreadyIgnoredCount }}）
              </button>
              <button
                type="button"
                class="btn-primary text-xs"
                :disabled="backlogWorking || selectedHwmCreatorIds.length === 0"
                data-test="backlog-hwm-execute-btn"
                @click="executeGlobalHwmCleanup"
              >
                一键清噪所选历史旧账（{{ selectedHwmHistoricalCount }}）
              </button>
            </div>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
            <input
              v-model="backlogHwmSearch"
              type="search"
              placeholder="搜索博主名或历史样例标题..."
              class="w-60 rounded-lg border border-border bg-bg px-2.5 py-1 text-xs"
              data-test="backlog-hwm-search"
            />
            <div class="flex items-center gap-2">
              <button
                type="button"
                class="btn-ghost px-2 py-1 text-xs"
                :disabled="backlogWorking"
                @click="setAllHwmSelection(true)"
              >
                全选待清博主
              </button>
              <button
                type="button"
                class="btn-ghost px-2 py-1 text-xs"
                :disabled="backlogWorking"
                @click="setAllHwmSelection(false)"
              >
                全部取消
              </button>
            </div>
          </div>

          <div class="max-h-96 overflow-auto rounded-lg border border-border">
            <table class="w-full border-collapse text-left text-xs">
              <thead class="sticky top-0 bg-surface text-muted">
                <tr class="border-b border-border">
                  <th class="px-3 py-2">选</th>
                  <th class="px-3 py-2">博主</th>
                  <th class="px-3 py-2">可靠高水位线</th>
                  <th class="px-3 py-2">待清历史旧账</th>
                  <th class="px-3 py-2">保留真新更</th>
                  <th class="px-3 py-2">历史样例（最多3条）</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="filteredBacklogHwmCreators.length === 0">
                  <td colspan="6" class="px-3 py-6 text-center text-muted">
                    当前没有可高水位线清噪的历史旧账博主。
                  </td>
                </tr>
                <tr
                  v-for="creator in filteredBacklogHwmCreators"
                  :key="creator.creatorId"
                  class="border-b border-border/60 last:border-b-0"
                  :data-test="`backlog-hwm-row-${creator.creatorId}`"
                >
                  <td class="px-3 py-2">
                    <input
                      type="checkbox"
                      :checked="Boolean(globalHwmChecked[creator.creatorId])"
                      :disabled="backlogWorking || creator.historicalCount === 0"
                      :data-test="`backlog-hwm-check-${creator.creatorId}`"
                      @change="globalHwmChecked[creator.creatorId] = ($event.target as HTMLInputElement).checked"
                    />
                  </td>
                  <td class="px-3 py-2 whitespace-nowrap">
                    <div class="font-medium">{{ creator.creatorName }}</div>
                    <div class="text-[0.68rem] text-muted">本地 {{ creator.localWorkCount }} 套</div>
                  </td>
                  <td class="px-3 py-2 font-mono whitespace-nowrap">
                    {{ creator.reliableHighWaterMark !== null ? `NO.${creator.reliableHighWaterMark}` : '—' }}
                  </td>
                  <td class="px-3 py-2 whitespace-nowrap">
                    <span class="font-semibold text-amber-700 dark:text-amber-300">{{ creator.historicalCount }}</span>
                    <span v-if="(creator.hwmAlreadyIgnoredCount ?? 0) > 0" class="ml-1 text-[0.68rem] text-muted">
                      （已清 {{ creator.hwmAlreadyIgnoredCount }}）
                    </span>
                  </td>
                  <td class="px-3 py-2 font-semibold text-emerald-700 dark:text-emerald-300 whitespace-nowrap">
                    {{ creator.preservedNewCount }}
                  </td>
                  <td class="px-3 py-2 text-[0.7rem] text-muted">
                    <div v-if="creator.sampleHistoricalTitles.length === 0">—</div>
                    <div v-for="(sample, sIdx) in creator.sampleHistoricalTitles" :key="sIdx" class="truncate max-w-md">
                      {{ sample }}
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <!-- Tab 2: Global Tier 0 Exact Confirmation -->
        <div v-else-if="globalBacklogTab === 'tier0'" class="space-y-3" data-test="backlog-panel-tier0">
          <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs">
            <div class="space-y-1">
              <div class="font-semibold text-amber-800 dark:text-amber-200">
                涉及 {{ selectedTier0Creators.length }} / {{ backlogPreview.tier0Confirm.creatorsCount }} 位博主，
                共精确命中 {{ selectedTier0TotalEntries }} / {{ backlogPreview.tier0Confirm.totalConfirmableEntries }} 条本地唯一在线作品
              </div>
              <div class="text-amber-700 dark:text-amber-300">
                透明保护：按博主顺序原子提交（每博主自动按 500 条分批、独立 requestKey），同步协同迁移 {{ selectedTier0CoMigrationCount }} 条既有来源（如 Costuan）旧覆盖，确保零回退。
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                class="btn-ghost px-2 py-1 text-xs"
                :disabled="backlogWorking"
                @click="setAllTier0Selection(true)"
              >
                全选
              </button>
              <button
                type="button"
                class="btn-ghost px-2 py-1 text-xs"
                :disabled="backlogWorking"
                @click="setAllTier0Selection(false)"
              >
                全不选
              </button>
              <button
                type="button"
                class="btn-primary text-xs"
                :disabled="backlogWorking || selectedTier0Creators.length === 0"
                data-test="backlog-tier0-execute-btn"
                @click="executeGlobalTier0Confirm"
              >
                分批精确签认所选（{{ selectedTier0TotalEntries }}）
              </button>
            </div>
          </div>

          <div class="max-h-96 overflow-auto rounded-lg border border-border">
            <table class="w-full border-collapse text-left text-xs">
              <thead class="sticky top-0 bg-surface text-muted">
                <tr class="border-b border-border">
                  <th class="px-3 py-2">选</th>
                  <th class="px-3 py-2">博主</th>
                  <th class="px-3 py-2">精确命中可签认</th>
                  <th class="px-3 py-2">协同迁移既有来源旧覆盖</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="backlogPreview.tier0Confirm.creators.length === 0">
                  <td colspan="4" class="px-3 py-6 text-center text-muted">当前没有待签认的全库 Tier 0 精确命中条目。</td>
                </tr>
                <tr
                  v-for="creator in backlogPreview.tier0Confirm.creators"
                  :key="creator.creatorId"
                  class="border-b border-border/60 last:border-b-0"
                  :data-test="`backlog-tier0-row-${creator.creatorId}`"
                >
                  <td class="px-3 py-2">
                    <input
                      type="checkbox"
                      :checked="Boolean(globalTier0Checked[creator.creatorId])"
                      :disabled="backlogWorking"
                      :data-test="`backlog-tier0-check-${creator.creatorId}`"
                      @change="globalTier0Checked[creator.creatorId] = ($event.target as HTMLInputElement).checked"
                    />
                  </td>
                  <td class="px-3 py-2 font-medium">{{ creator.creatorName }}</td>
                  <td class="px-3 py-2 font-semibold text-emerald-700 dark:text-emerald-300">{{ creator.confirmableCount }} 条</td>
                  <td class="px-3 py-2 text-muted">
                    {{ creator.coMigrationCount > 0 ? `${creator.coMigrationCount} 条` : '0' }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <!-- Tab 3: Global Double-Corroborated High-Confidence Manual Review -->
        <div v-else class="space-y-3" data-test="backlog-panel-manual">
          <div class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-bg/60 px-3 py-2.5 text-xs">
            <div class="space-y-1">
              <div class="font-semibold">
                涉及 {{ backlogPreview.highConfidenceManual.creatorsCount }} 位博主，共 {{ backlogPreview.highConfidenceManual.totalEntries }} 条 P/V+体积双吻合无冲突唯一候选（严格默认全不勾选，已手动勾选 {{ selectedGlobalManualCount }} 条）
              </div>
              <div v-if="selectedGlobalManualCoMigrationCount > 0" class="text-amber-700 dark:text-amber-300">
                透明保护：本次已选归属将同步协同迁移 {{ selectedGlobalManualCoMigrationCount }} 条既有来源旧覆盖（零回退）。
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                class="btn-ghost px-2 py-1 text-xs"
                :disabled="backlogWorking || filteredGlobalManualEntryIds.length === 0"
                data-test="backlog-manual-select-filtered-btn"
                @click="selectFilteredGlobalManual"
              >
                勾选当前筛选全部（{{ filteredGlobalManualEntryIds.length }}）
              </button>
              <button
                type="button"
                class="btn-ghost px-2 py-1 text-xs"
                :disabled="backlogWorking || selectedGlobalManualCount === 0"
                data-test="backlog-manual-clear-btn"
                @click="clearGlobalManualSelection"
              >
                取消勾选
              </button>
              <button
                type="button"
                class="btn-primary text-xs"
                :disabled="backlogWorking || selectedGlobalManualCount === 0"
                data-test="backlog-manual-execute-btn"
                @click="executeGlobalManualConfirm"
              >
                分批确认已选（{{ selectedGlobalManualCount }}）
              </button>
            </div>
          </div>

          <div class="flex items-center gap-2">
            <input
              v-model="backlogManualSearch"
              type="search"
              placeholder="搜索博主名 / 上游标题 / 本地作品标题..."
              class="w-72 rounded-lg border border-border bg-bg px-2.5 py-1 text-xs"
              data-test="backlog-manual-search"
            />
          </div>

          <div class="max-h-96 space-y-3 overflow-auto rounded-lg border border-border p-3">
            <div v-if="filteredGlobalManualCreators.length === 0" class="py-6 text-center text-xs text-muted">
              当前筛选条件下没有 P/V+体积双吻合的唯一人工核对候选。
            </div>
            <div
              v-for="group in filteredGlobalManualCreators"
              :key="group.creatorId"
              class="space-y-1.5 rounded-lg border border-border/80 bg-bg/40 p-2.5"
              :data-test="`backlog-manual-group-${group.creatorId}`"
            >
              <div class="flex items-center justify-between text-xs font-semibold">
                <span>{{ group.creatorName }}</span>
                <span class="text-muted">{{ group.entries.length }} 条</span>
              </div>
              <div
                v-for="entry in group.entries"
                :key="entry.entryId"
                class="flex flex-wrap items-start justify-between gap-2 rounded border border-border/60 bg-bg/60 px-2.5 py-2 text-xs"
                :data-test="`backlog-manual-row-${entry.entryId}`"
              >
                <div class="flex min-w-0 flex-1 items-start gap-2">
                  <input
                    type="checkbox"
                    class="mt-0.5"
                    :checked="Boolean(globalManualChecked[entry.entryId])"
                    :disabled="backlogWorking"
                    :data-test="`backlog-manual-check-${entry.entryId}`"
                    @change="globalManualChecked[entry.entryId] = ($event.target as HTMLInputElement).checked"
                  />
                  <div class="min-w-0 flex-1 space-y-1">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span v-if="entry.sourceOrderLabel" class="rounded bg-surface-hover px-1.5 py-0.5 font-mono font-semibold">
                        {{ entry.sourceOrderLabel }}
                      </span>
                      <span class="font-medium">{{ entry.cleanTitle }}</span>
                      <span v-if="formatUpstreamMediaBadge(entry)" class="text-muted">
                        [{{ formatUpstreamMediaBadge(entry) }}]
                      </span>
                    </div>
                    <div class="flex flex-wrap items-center gap-1.5 text-[0.7rem] text-muted">
                      <span>→ Work #{{ entry.workId }}：{{ entry.workTitle }}</span>
                      <span class="rounded bg-surface-hover px-1.5 py-0.5 font-mono text-foreground/80">
                        本地 {{ formatLocalMediaBadge(entry) }}
                      </span>
                      <span class="rounded bg-emerald-500/15 px-1.5 py-0.5 font-semibold text-emerald-700 dark:text-emerald-300">
                        媒体数+体积双吻合
                      </span>
                      <span
                        v-if="entry.legacyCostuanCoMigrationCount > 0"
                        class="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300"
                      >
                        协同迁移 {{ entry.legacyCostuanCoMigrationCount }} 条旧覆盖
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Main Reconciliation Workspace -->
    <div class="grid gap-5 lg:grid-cols-[22rem_minmax(0,1fr)]">
      <!-- Left: Subscribed Creators Sidebar with Owned vs Roster Grouping, Search & Sort -->
      <aside class="card flex flex-col p-3 sm:p-4">
        <div class="mb-2.5 flex items-center justify-between gap-2">
          <h3 class="m-0 text-sm font-semibold">订阅博主（{{ filteredOverview.length }} / {{ overview.length }}）</h3>
          <button type="button" class="btn-ghost px-2 py-1 text-xs" :disabled="loading" @click="loadAll">刷新</button>
        </div>

        <!-- Owned vs Roster-Only Segmented Switch -->
        <div class="mb-2.5 grid grid-cols-3 gap-1 rounded-lg border border-border bg-bg/60 p-1 text-[0.72rem]">
          <button
            type="button"
            class="rounded-md px-2 py-1 font-semibold transition-colors"
            :class="activeCreatorGroup === 'owned' ? 'bg-accent text-white' : 'text-muted hover:bg-surface-hover'"
            data-test="group-tab-owned"
            @click="activeCreatorGroup = 'owned'"
          >
            已收追更 ({{ ownedOverviewItems.length }})
          </button>
          <button
            type="button"
            class="rounded-md px-2 py-1 font-semibold transition-colors"
            :class="activeCreatorGroup === 'roster_only' ? 'bg-accent text-white' : 'text-muted hover:bg-surface-hover'"
            data-test="group-tab-roster"
            @click="activeCreatorGroup = 'roster_only'"
          >
            0套名单 ({{ rosterOnlyOverviewItems.length }})
          </button>
          <button
            type="button"
            class="rounded-md px-2 py-1 font-semibold transition-colors"
            :class="activeCreatorGroup === 'all' ? 'bg-accent text-white' : 'text-muted hover:bg-surface-hover'"
            data-test="group-tab-all"
            @click="activeCreatorGroup = 'all'"
          >
            全部 ({{ overview.length }})
          </button>
        </div>

        <!-- Batch Cleanup Banner inside Roster-Only Group -->
        <div
          v-if="activeCreatorGroup === 'roster_only' && rosterOnlyOverviewItems.length > 0"
          class="mb-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-[0.72rem]"
          data-test="roster-cleanup-banner"
        >
          <div class="text-amber-800 dark:text-amber-200">
            这 {{ rosterOnlyOverviewItems.length }} 位博主本地为 0 套，仅作观察名单（不计入顶部追更红点）。
          </div>
          <div class="mt-2 flex flex-wrap items-center gap-2">
            <template v-if="confirmingBatchRemoveRoster">
              <button
                type="button"
                class="rounded bg-red-600 px-2 py-1 font-semibold text-white hover:bg-red-700"
                :disabled="busy"
                data-test="confirm-batch-remove-roster-btn"
                @click="batchRemoveRosterSubscriptions"
              >
                确认移出全部 {{ rosterOnlyOverviewItems.length }} 个 0 套订阅
              </button>
              <button
                type="button"
                class="btn-ghost px-2 py-1 text-xs"
                :disabled="busy"
                @click="confirmingBatchRemoveRoster = false"
              >
                取消
              </button>
            </template>
            <button
              v-else
              type="button"
              class="btn-ghost px-2 py-1 text-xs text-red-600 dark:text-red-400"
              :disabled="busy"
              data-test="batch-remove-roster-btn"
              @click="confirmingBatchRemoveRoster = true"
            >
              批量移出全部 0 套名单订阅
            </button>
          </div>
        </div>

        <!-- Search, Sort & Quick Filter Controls -->
        <div class="mb-3 space-y-2">
          <div class="flex gap-1.5">
            <input
              v-model="creatorSearch"
              type="search"
              placeholder="搜博主名..."
              class="min-w-0 flex-1 rounded-lg border border-border bg-bg px-2.5 py-1 text-xs"
              data-test="creator-search-input"
            />
            <select
              v-model="creatorSort"
              class="rounded-lg border border-border bg-bg px-2 py-1 text-xs"
              aria-label="博主排序方式"
              data-test="creator-sort-select"
            >
              <option value="recent_modified">最近上游更新</option>
              <option value="net_missing_desc">净缺失最多</option>
              <option value="confirmable_desc">待签认最多</option>
              <option value="liked_first">喜欢优先</option>
              <option value="name_asc">名称排序</option>
            </select>
          </div>
          <div class="flex flex-wrap gap-1.5 text-[0.7rem]">
            <button
              type="button"
              class="rounded-full border px-2 py-0.5"
              :class="creatorOnlyWithMissing ? 'border-red-500/50 bg-red-500/10 font-semibold text-red-700 dark:text-red-300' : 'border-border text-muted'"
              data-test="creator-filter-missing"
              @click="creatorOnlyWithMissing = !creatorOnlyWithMissing"
            >
              有净缺失
            </button>
            <button
              type="button"
              class="rounded-full border px-2 py-0.5"
              :class="creatorOnlyRecent7d ? 'border-accent bg-accent/10 font-semibold text-accent' : 'border-border text-muted'"
              data-test="creator-filter-7d"
              @click="creatorOnlyRecent7d = !creatorOnlyRecent7d"
            >
              近7天更新
            </button>
            <button
              type="button"
              class="rounded-full border px-2 py-0.5"
              :class="creatorOnlyLiked ? 'border-accent bg-accent/10 font-semibold text-accent' : 'border-border text-muted'"
              data-test="creator-filter-liked"
              @click="creatorOnlyLiked = !creatorOnlyLiked"
            >
              喜欢
            </button>
            <button
              type="button"
              class="rounded-full border px-2 py-0.5"
              :class="creatorOnlyConfirmable ? 'border-amber-500/50 bg-amber-500/10 font-semibold text-amber-700 dark:text-amber-300' : 'border-border text-muted'"
              data-test="creator-filter-confirmable"
              @click="creatorOnlyConfirmable = !creatorOnlyConfirmable"
            >
              有待签认
            </button>
          </div>
        </div>

        <div v-if="overview.length === 0" class="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted">
          尚未绑定任何上游合集。请先配置镜像域名并运行「冷启动绑定与反查」。
        </div>
        <div v-else-if="filteredOverview.length === 0" class="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted">
          当前分组或筛选条件下暂无匹配博主。
        </div>

        <ul
          v-else
          class="m-0 max-h-[68vh] list-none space-y-2 overflow-y-auto p-0 pr-1"
          data-test="subscribed-creator-list"
        >
          <li v-for="item in filteredOverview" :key="item.subscriptionId">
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
                  class="shrink-0 rounded-full px-2 py-0.5 text-[0.7rem] font-semibold"
                  :class="isOwnedItem(item) ? 'bg-red-500 text-white' : 'bg-surface-hover text-muted'"
                >
                  缺 {{ item.counts.netMissing }}
                </span>
                <span v-else class="shrink-0 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[0.7rem] text-emerald-700 dark:text-emerald-300">
                  已齐
                </span>
              </div>
              <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.7rem] text-muted">
                <span>{{ isOwnedItem(item) ? `本地 ${item.localWorkCount ?? '?'} 套` : '0套名单' }}</span>
                <span>· 快照 {{ item.counts.totalActiveEntries }}</span>
                <span v-if="item.counts.likelyOwnedConfirmable > 0" class="text-amber-600 dark:text-amber-400">
                  待签认 {{ item.counts.likelyOwnedConfirmable }}
                </span>
                <span v-if="item.counts.likelyOwnedAmbiguous > 0" class="text-amber-600/80 dark:text-amber-300/80">
                  待核对 {{ item.counts.likelyOwnedAmbiguous }}
                </span>
                <span v-if="(item.counts.ignored ?? 0) > 0">
                  忽略 {{ item.counts.ignored }}
                </span>
                <span v-if="item.circuitBreakerTripped" class="font-semibold text-amber-700 dark:text-amber-300">
                  熔断保护
                </span>
              </div>
              <div v-if="item.lastUpdateNote || item.lastModifiedGmt" class="mt-1 truncate text-[0.68rem] text-muted">
                {{ item.lastUpdateNote || `上游更新：${formatDateShort(item.lastModifiedGmt)}` }}
              </div>
            </button>
          </li>
        </ul>
      </aside>

      <!-- Right: Selected Creator 4-Tab Reconciliation Panel with Search, Sort & Pagination -->
      <div class="card p-4 sm:p-5">
        <div v-if="!reconciliation" class="py-10 text-center text-sm text-muted">
          请选择左侧已订阅博主查看跨源本地对账详情。
        </div>

        <template v-else>
          <div class="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
            <div>
              <div class="flex flex-wrap items-center gap-2">
                <h3 class="m-0 text-base font-semibold">{{ reconciliation.creatorName }}</h3>
                <span class="rounded border border-border px-2 py-0.5 text-xs text-muted">{{ reconciliation.sourceCollectionId }}</span>
                <span
                  class="rounded px-2 py-0.5 text-xs"
                  :class="
                    (reconciliation.trackingGroup ?? ((reconciliation.localWorkCount ?? 1) > 0 ? 'owned' : 'roster_only')) === 'owned'
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : 'bg-surface-hover text-muted'
                  "
                >
                  {{
                    (reconciliation.trackingGroup ?? ((reconciliation.localWorkCount ?? 1) > 0 ? 'owned' : 'roster_only')) === 'owned'
                      ? `已收录追更（本地 ${reconciliation.localWorkCount ?? 0} 套）`
                      : '仅在名单（本地 0 套）'
                  }}
                </span>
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

          <!-- 4-Bucket Tabs -->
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
            <button
              type="button"
              role="tab"
              :aria-selected="activeBucketTab === 'ignored'"
              class="rounded-lg px-3 py-1.5 text-xs font-semibold"
              :class="activeBucketTab === 'ignored' ? 'bg-surface-hover text-foreground' : 'text-muted hover:bg-surface-hover'"
              data-test="tab-ignored"
              @click="activeBucketTab = 'ignored'"
            >
              已忽略（{{ reconciliation.counts.ignored ?? (reconciliation.buckets.ignored?.length ?? 0) }}）
            </button>
          </div>

          <!-- Shared Entry Search, Sort, Filter & Page Size Toolbar -->
          <div class="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-bg/40 px-3 py-2 text-xs">
            <div class="flex flex-wrap items-center gap-2">
              <input
                v-model="entrySearch"
                type="search"
                placeholder="筛选标题 / 编号 NO.xxx..."
                class="w-44 rounded border border-border bg-bg px-2.5 py-1 text-xs"
                data-test="entry-search-input"
              />
              <select
                v-model="entrySort"
                class="rounded border border-border bg-bg px-2 py-1 text-xs"
                aria-label="条目排序"
                data-test="entry-sort-select"
              >
                <option value="order_desc">最新编号优先 (NO.↓)</option>
                <option value="order_asc">最早编号优先 (NO.↑)</option>
                <option value="first_seen_desc">最近新发现优先</option>
              </select>
              <select
                v-if="activeBucketTab === 'likelyOwned'"
                v-model="likelyOwnedSubFilter"
                class="rounded border border-border bg-bg px-2 py-1 text-xs"
                aria-label="疑似已有细分筛选"
                data-test="likely-owned-subfilter"
              >
                <option value="all">全部疑似已有</option>
                <option value="confirmable">仅可一键签认</option>
                <option value="ambiguous">仅需人工核对</option>
                <option value="other_source">仅他源已登记</option>
              </select>
              <label class="inline-flex items-center gap-1 text-muted">
                <input v-model="entryOnlyWithVideo" type="checkbox" />
                含视频
              </label>
              <label v-if="activeBucketTab === 'likelyOwned'" class="inline-flex items-center gap-1 text-muted">
                <input v-model="entryOnlyMediaCorroborated" type="checkbox" data-test="entry-filter-media-corroborated" />
                媒体数吻合
              </label>
            </div>
            <div class="flex items-center gap-2 text-muted">
              <span>显示 {{ pagedBucketEntries.length }} / {{ filteredBucketEntries.length }} 条</span>
              <select
                v-model.number="entryPageSize"
                class="rounded border border-border bg-bg px-1.5 py-1 text-xs"
                aria-label="每页条数"
                data-test="entry-page-size-select"
              >
                <option :value="30">每页 30</option>
                <option :value="60">每页 60</option>
                <option :value="100">每页 100</option>
                <option :value="0">全部展开</option>
              </select>
            </div>
          </div>

          <!-- Bucket 1: Net Missing -->
          <div v-if="activeBucketTab === 'netMissing'" class="mt-4 space-y-2.5" data-test="bucket-net-missing">
            <div
              v-if="reconciliation.buckets.netMissing.length > 0"
              class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-accent/30 bg-accent/5 px-3 py-2 text-xs"
              data-test="net-missing-staging-bar"
            >
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-semibold">
                  多源转存批次（已选 {{ selectedStagingEntryIds.length }} / 可选 {{ eligibleNetMissingEntries.length }} 条）
                </span>
                <select
                  v-model="targetStagingBatchId"
                  class="rounded border border-border bg-bg px-2 py-0.5 text-xs"
                  aria-label="选择目标 A-Slim 批次"
                  data-test="target-staging-batch-select"
                >
                  <option value="">自动新建 A-Slim 批次（≤50 博主）</option>
                  <option v-for="b in openStagingBatches" :key="b.id" :value="b.id">
                    追加到 {{ b.id }}（{{ b.creatorCount }}/{{ b.maxCreators }} 博主）
                  </option>
                </select>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  class="btn-ghost px-2 py-0.5 text-xs"
                  :disabled="busy || eligibleNetMissingEntries.length === 0"
                  data-test="select-all-staging-entries-btn"
                  @click="toggleAllStagingEntries"
                >
                  {{ selectedStagingEntryIds.length === eligibleNetMissingEntries.length && eligibleNetMissingEntries.length > 0 ? '取消全选' : '全选未在途净缺失' }}
                </button>
                <button
                  type="button"
                  class="btn-primary px-2.5 py-1 text-xs"
                  :disabled="busy || selectedStagingEntryIds.length === 0"
                  data-test="enqueue-selected-staging-btn"
                  @click="enqueueSelectedToStaging"
                >
                  加入转存批次（{{ selectedStagingEntryIds.length }}）
                </button>
                <button
                  type="button"
                  class="btn-ghost px-2 py-0.5 text-xs"
                  :disabled="busy || eligibleNetMissingEntries.length === 0"
                  data-test="enqueue-creator-staging-btn"
                  @click="enqueueWholeCreatorToStaging"
                >
                  整位博主加入批次
                </button>
              </div>
            </div>

            <div
              v-if="reconciliation.buckets.netMissing.length > 0"
              class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-bg/60 px-3 py-2 text-xs"
            >
              <span class="text-muted">
                不想补历史旧图？可按高水位线精准清理旧账，或将当前 {{ reconciliation.buckets.netMissing.length }} 条缺口全部设为忽略基线。
              </span>
              <div class="flex flex-wrap items-center gap-2">
                <button
                  v-if="
                    reconciliation.counts.reliableHighWaterMark != null &&
                    reconciliation.counts.reliableHighWaterMark > 0 &&
                    (reconciliation.counts.netMissingHistoricalCount ?? 0) > 0
                  "
                  type="button"
                  class="rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-xs font-semibold text-amber-800 hover:bg-amber-500/20 dark:text-amber-200"
                  :disabled="busy"
                  data-test="ignore-before-hwm-btn"
                  @click="ignoreBeforeOrderCutoff(reconciliation.counts.reliableHighWaterMark!)"
                >
                  仅忽略早于 NO.{{ reconciliation.counts.reliableHighWaterMark }} 的历史旧账 ({{ reconciliation.counts.netMissingHistoricalCount }} 条)，保留 {{ reconciliation.counts.netMissingNewCount ?? 0 }} 条真新更
                </button>
                <template v-if="confirmingIgnoreAllMissing">
                  <button
                    type="button"
                    class="rounded bg-amber-600 px-2.5 py-1 font-semibold text-white hover:bg-amber-700"
                    :disabled="busy"
                    data-test="confirm-ignore-all-missing-btn"
                    @click="ignoreAllCurrentMissing"
                  >
                    确认忽略全部 {{ reconciliation.buckets.netMissing.length }} 条
                  </button>
                  <button type="button" class="btn-ghost px-2 py-1 text-xs" :disabled="busy" @click="confirmingIgnoreAllMissing = false">
                    取消
                  </button>
                </template>
                <button
                  v-else
                  type="button"
                  class="btn-ghost text-xs"
                  :disabled="busy"
                  data-test="ignore-all-missing-btn"
                  @click="confirmingIgnoreAllMissing = true"
                >
                  忽略当前全部历史缺口（设基线）
                </button>
              </div>
            </div>

            <p v-if="filteredBucketEntries.length === 0" class="py-6 text-center text-xs text-muted">
              {{ reconciliation.buckets.netMissing.length === 0 ? '该博主当前没有净缺失作品。' : '当前筛选条件下没有匹配的净缺失条目。' }}
            </p>
            <div
              v-for="entry in pagedBucketEntries"
              :key="entry.entryId"
              class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-bg/40 px-3 py-2.5 text-xs"
              data-test="net-missing-row"
            >
              <div class="flex min-w-0 flex-1 items-start gap-2">
                <input
                  type="checkbox"
                  class="mt-0.5"
                  :checked="Boolean(stagingSelectedIds[entry.entryId])"
                  :disabled="busy || Boolean(entry.stagingStatus)"
                  :data-test="`staging-check-${entry.entryId}`"
                  @change="stagingSelectedIds[entry.entryId] = ($event.target as HTMLInputElement).checked"
                />
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-2">
                    <span v-if="entry.sourceOrderLabel" class="rounded bg-surface-hover px-1.5 py-0.5 font-mono font-semibold">
                      {{ entry.sourceOrderLabel }}
                    </span>
                    <span
                      v-if="entry.stagingStatus"
                      class="rounded bg-sky-500/15 px-1.5 py-0.5 text-[0.68rem] font-semibold text-sky-700 dark:text-sky-300"
                      :data-test="`entry-staging-badge-${entry.entryId}`"
                    >
                      在途：{{ stagingStatusText(entry.stagingStatus) }}<template v-if="entry.stagingBatchId"> ({{ entry.stagingBatchId }})</template>
                    </span>
                    <span
                      v-if="entry.unpackStatus && entry.unpackStatus !== 'ingested'"
                      class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[0.68rem] font-semibold text-emerald-700 dark:text-emerald-300"
                      :data-test="`entry-unpack-badge-${entry.entryId}`"
                    >
                      解包：{{ entry.unpackStatus }}
                    </span>
                    <span
                      v-if="reconciliation.counts.reliableHighWaterMark != null && isHistoricalNetMissingEntry(entry, reconciliation.counts.reliableHighWaterMark)"
                      class="rounded bg-amber-500/15 px-1.5 py-0.5 text-[0.68rem] text-amber-700 dark:text-amber-300"
                      :data-test="`entry-hwm-badge-historical-${entry.entryId}`"
                    >
                      历史旧账 (&lt;= NO.{{ reconciliation.counts.reliableHighWaterMark }})
                    </span>
                    <span
                      v-else-if="reconciliation.counts.reliableHighWaterMark != null"
                      class="rounded bg-red-500/15 px-1.5 py-0.5 text-[0.68rem] font-semibold text-red-700 dark:text-red-300"
                      :data-test="`entry-hwm-badge-new-${entry.entryId}`"
                    >
                      真新更
                    </span>
                    <span class="font-medium">{{ entry.cleanTitle }}</span>
                    <span v-if="formatUpstreamMediaBadge(entry)" class="text-muted">[{{ formatUpstreamMediaBadge(entry) }}]</span>
                    <span v-if="entry.orderCollision" class="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">
                      同号双作碰撞
                    </span>
                  </div>
                </div>
              </div>
              <div class="flex shrink-0 items-center gap-2">
                <span class="font-mono text-[0.7rem] text-muted">{{ entry.entryKey }}</span>
                <button
                  v-if="entry.sourceOrder !== null && entry.sourceOrder > 0"
                  type="button"
                  class="btn-ghost px-2 py-0.5 text-[0.72rem] text-muted hover:text-foreground"
                  :disabled="busy"
                  :data-test="`ignore-before-entry-${entry.entryId}`"
                  @click="ignoreBeforeOrderCutoff(entry.sourceOrder)"
                >
                  忽略此条及更早
                </button>
                <button
                  type="button"
                  class="btn-ghost px-2 py-0.5 text-[0.72rem] text-muted hover:text-foreground"
                  :disabled="busy"
                  :data-test="`ignore-entry-${entry.entryId}`"
                  @click="ignoreSingleEntry(entry.entryId)"
                >
                  忽略
                </button>
              </div>
            </div>
          </div>

          <!-- Bucket 2: Likely Owned Unaccepted (with Subset Selection & Manual Candidate Assign) -->
          <div v-else-if="activeBucketTab === 'likelyOwned'" class="mt-4 space-y-3" data-test="bucket-likely-owned">
            <div
              v-if="reconciliation.counts.likelyOwnedConfirmable > 0"
              class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs"
            >
              <div>
                <div class="font-semibold text-amber-800 dark:text-amber-200">
                  有 {{ reconciliation.counts.likelyOwnedConfirmable }} 条精确命中本地唯一在线作品（已选 {{ selectedConfirmableItems.length }} 条）
                </div>
                <div v-if="reconciliation.counts.totalLegacyCostuanCoMigrations > 0" class="mt-0.5 text-amber-700 dark:text-amber-300" data-test="co-migration-disclosure">
                  透明保护：本次签认将在同一原子事务中同步协同迁移 {{ reconciliation.counts.totalLegacyCostuanCoMigrations }} 条既有来源（如 Costuan）旧覆盖记录，确保原有覆盖计数与下载缺口零回退。
                </div>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <button type="button" class="btn-ghost px-2 py-1 text-xs" :disabled="busy" @click="toggleAllConfirmableSelection">
                  {{ selectedConfirmableItems.length === reconciliation.counts.likelyOwnedConfirmable ? '取消全选' : '全选可签认' }}
                </button>
                <button
                  type="button"
                  class="btn-primary shrink-0 text-xs"
                  :disabled="busy || selectedConfirmableItems.length === 0"
                  data-test="confirm-all-legacy-btn"
                  @click="confirmAllLegacyOwned"
                >
                  确认所选本地已有可满足（{{ selectedConfirmableItems.length }}）
                </button>
              </div>
            </div>

            <div
              v-if="allUniqueManualEntries.length > 0"
              class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-bg/60 px-3 py-2.5 text-xs"
              data-test="manual-batch-bar"
            >
              <div class="space-y-1">
                <div class="font-semibold">
                  人工核对批量归属：当前共 {{ allUniqueManualEntries.length }} 条仅命中 1 个可直接归属本地作品（默认全不勾选，已手动勾选 {{ selectedManualItems.length }} 条）
                </div>
                <div v-if="selectedManualCoMigrationCount > 0" class="text-amber-700 dark:text-amber-300" data-test="manual-co-migration-disclosure">
                  透明保护：已选人工核对归属将在同一原子事务中同步协同迁移 {{ selectedManualCoMigrationCount }} 条既有来源旧覆盖（零回退）。
                </div>
                <div
                  v-if="manualDuplicateLocalWorkConflicts.length > 0"
                  class="font-medium text-red-600 dark:text-red-400"
                  role="alert"
                  data-test="manual-duplicate-conflict-warning"
                >
                  冲突提示：{{ manualDuplicateLocalWorkConflicts.length }} 个本地副本被多条上游条目重复勾选（{{ manualDuplicateLocalWorkConflicts.map((c) => `#${c.localWorkId}`).join('、') }}），请取消重复勾选后再提交。
                </div>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  class="btn-ghost px-2 py-1 text-xs"
                  :disabled="busy || filteredUniqueManualEntries.length === 0"
                  data-test="select-filtered-manual-btn"
                  @click="selectFilteredUniqueManualEntries"
                >
                  勾选当前筛选中的唯一候选 ({{ filteredUniqueManualEntries.length }})
                </button>
                <button
                  type="button"
                  class="btn-ghost px-2 py-1 text-xs"
                  :disabled="busy || selectedManualItems.length === 0"
                  data-test="clear-manual-selection-btn"
                  @click="clearManualSelection"
                >
                  取消勾选
                </button>
                <button
                  type="button"
                  class="btn-primary shrink-0 text-xs"
                  :disabled="busy || selectedManualItems.length === 0"
                  data-test="confirm-manual-batch-btn"
                  @click="confirmManualSelectedBatch"
                >
                  批量确认已选人工核对归属 ({{ selectedManualItems.length }})
                </button>
              </div>
            </div>

            <p v-if="filteredBucketEntries.length === 0" class="py-6 text-center text-xs text-muted">
              {{ reconciliation.buckets.likelyOwnedUnaccepted.length === 0 ? '当前没有待签认的疑似已有条目。' : '当前筛选条件下没有匹配的疑似已有条目。' }}
            </p>

            <div
              v-for="entry in pagedBucketEntries"
              :key="entry.entryId"
              class="rounded-lg border border-border bg-bg/40 px-3 py-2.5 text-xs"
              data-test="likely-owned-row"
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-2">
                  <input
                    v-if="entry.canOneClickConfirm"
                    type="checkbox"
                    :checked="Boolean(confirmSelectedIds[entry.entryId])"
                    :data-test="`confirm-select-${entry.entryId}`"
                    @change="confirmSelectedIds[entry.entryId] = ($event.target as HTMLInputElement).checked"
                  />
                  <input
                    v-else-if="getUniqueManualLocalWorkId(entry) !== null"
                    type="checkbox"
                    :checked="Boolean(manualSelectedIds[entry.entryId])"
                    :data-test="`manual-select-${entry.entryId}`"
                    @change="manualSelectedIds[entry.entryId] = ($event.target as HTMLInputElement).checked"
                  />
                  <span v-if="entry.sourceOrderLabel" class="rounded bg-surface-hover px-1.5 py-0.5 font-mono font-semibold">
                    {{ entry.sourceOrderLabel }}
                  </span>
                  <span class="font-medium">{{ entry.cleanTitle }}</span>
                  <span v-if="formatUpstreamMediaBadge(entry)" class="text-muted" :data-test="`entry-media-${entry.entryId}`">
                    [{{ formatUpstreamMediaBadge(entry) }}]
                  </span>
                </div>
                <div class="flex items-center gap-2">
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
              </div>
              <div class="mt-1 text-[0.72rem] text-muted">{{ entry.reason }}</div>
              <div v-if="entry.candidates.length" class="mt-2 flex flex-wrap gap-2 text-[0.7rem] text-muted">
                <div
                  v-for="cand in entry.candidates"
                  :key="cand.workId"
                  class="inline-flex flex-wrap items-center gap-2 rounded border border-border px-2 py-1"
                >
                  <span>
                    Work #{{ cand.workId }}：{{ cand.workTitle }}
                    <template v-if="cand.folderName && cand.folderName !== cand.workTitle">（目录：{{ cand.folderName }}）</template>
                    <template v-if="cand.legacyCostuanCoMigrationCount > 0"> · 协同迁移 {{ cand.legacyCostuanCoMigrationCount }} 条旧覆盖</template>
                  </span>
                  <span
                    v-if="cand.localImageCount != null || cand.localVideoCount != null || (cand.localTotalBytes ?? 0) > 0"
                    class="rounded bg-surface-hover px-1.5 py-0.5 font-mono text-[0.68rem] text-foreground/80"
                    :data-test="`candidate-local-media-${entry.entryId}-${cand.workId}`"
                  >
                    本地 {{ formatLocalMediaBadge(cand) }}
                  </span>
                  <span
                    v-if="cand.mediaCountCorroborated"
                    class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[0.68rem] font-semibold text-emerald-700 dark:text-emerald-300"
                    :data-test="`candidate-media-corroborated-${entry.entryId}-${cand.workId}`"
                  >
                    媒体数吻合
                  </span>
                  <span
                    v-if="cand.mediaBytesCorroborated"
                    class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[0.68rem] font-semibold text-emerald-700 dark:text-emerald-300"
                    :data-test="`candidate-bytes-corroborated-${entry.entryId}-${cand.workId}`"
                  >
                    体积吻合
                  </span>
                  <button
                    v-if="!entry.canOneClickConfirm && cand.canAssignDirectly && cand.localWorkId !== null"
                    type="button"
                    class="rounded bg-emerald-600/15 px-2 py-0.5 font-semibold text-emerald-700 hover:bg-emerald-600/25 dark:text-emerald-300"
                    :disabled="busy"
                    :data-test="`assign-candidate-${entry.entryId}-${cand.localWorkId}`"
                    @click="assignSingleCandidate(entry.entryId, cand.localWorkId)"
                  >
                    确认归属此本地作品
                  </button>
                </div>
              </div>
            </div>
          </div>

          <!-- Bucket 3: Confirmed Satisfied -->
          <div v-else-if="activeBucketTab === 'confirmed'" class="mt-4 space-y-2" data-test="bucket-confirmed">
            <p v-if="filteredBucketEntries.length === 0" class="py-6 text-center text-xs text-muted">
              暂无已确认满足的条目。
            </p>
            <div
              v-for="entry in pagedBucketEntries"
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

          <!-- Bucket 4: Ignored Entries -->
          <div v-else class="mt-4 space-y-2" data-test="bucket-ignored">
            <div
              v-if="(reconciliation.buckets.ignored?.length ?? 0) > 0"
              class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-bg/60 px-3 py-2 text-xs"
            >
              <span class="text-muted">已忽略的条目不计入净缺失和顶部红点，随时可恢复追踪。</span>
              <button
                type="button"
                class="btn-ghost text-xs"
                :disabled="busy"
                data-test="unignore-all-btn"
                @click="unignoreAllEntries"
              >
                全部恢复追踪（{{ reconciliation.buckets.ignored?.length ?? 0 }}）
              </button>
            </div>
            <p v-if="filteredBucketEntries.length === 0" class="py-6 text-center text-xs text-muted">
              当前没有已忽略的条目。
            </p>
            <div
              v-for="entry in pagedBucketEntries"
              :key="entry.entryId"
              class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-bg/30 px-3 py-2 text-xs text-muted"
              data-test="ignored-entry-row"
            >
              <div>
                <span v-if="entry.sourceOrderLabel" class="mr-2 font-mono">{{ entry.sourceOrderLabel }}</span>
                <span class="font-medium text-foreground">{{ entry.cleanTitle }}</span>
                <span v-if="entry.ignoredReason" class="ml-2 text-[0.7rem]">· {{ entry.ignoredReason }}</span>
              </div>
              <button
                type="button"
                class="btn-ghost px-2 py-0.5 text-xs"
                :disabled="busy"
                :data-test="`unignore-entry-${entry.entryId}`"
                @click="unignoreSingleEntry(entry.entryId)"
              >
                恢复追踪
              </button>
            </div>
          </div>

          <!-- Pagination Footer -->
          <div
            v-if="entryPageSize > 0 && filteredBucketEntries.length > entryPageSize"
            class="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted"
            data-test="entry-pagination"
          >
            <span>第 {{ entryPage }} / {{ entryTotalPages }} 页（共 {{ filteredBucketEntries.length }} 条）</span>
            <div class="flex items-center gap-2">
              <button type="button" class="btn-ghost px-2.5 py-1 text-xs" :disabled="entryPage <= 1" @click="entryPage = 1">首页</button>
              <button type="button" class="btn-ghost px-2.5 py-1 text-xs" :disabled="entryPage <= 1" data-test="entry-prev-page" @click="entryPage -= 1">上一页</button>
              <button type="button" class="btn-ghost px-2.5 py-1 text-xs" :disabled="entryPage >= entryTotalPages" data-test="entry-next-page" @click="entryPage += 1">下一页</button>
              <button type="button" class="btn-ghost px-2.5 py-1 text-xs" :disabled="entryPage >= entryTotalPages" @click="entryPage = entryTotalPages">末页</button>
            </div>
          </div>
        </template>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import UpstreamStagingUnpackDrawer from '../components/UpstreamStagingUnpackDrawer.vue';
import {
  batchDeleteUpstreamSubscriptions,
  commitUpstreamBindings,
  confirmLegacyLocalCoverage,
  createOrAppendUpstreamStagingBatch,
  deleteUpstreamSubscription,
  fetchCreatorReconciliation,
  fetchUpstreamBacklogPreview,
  fetchUpstreamOverview,
  fetchUpstreamSources,
  fetchUpstreamStagingBatches,
  ignoreUpstreamEntries,
  ignoreUpstreamHistoricalBacklog,
  previewUpstreamColdStart,
  restoreUpstreamHistoricalBacklog,
  triggerUpstreamSync,
  unignoreUpstreamEntries,
  updateUpstreamSource,
  type ColdStartBindingCandidate,
  type ColdStartPreviewResult,
  type CreatorReconciliationResult,
  type ReconciledLocalCandidate,
  type ReconciledUpstreamEntry,
  type UnboundOwnedCreatorItem,
  type UpstreamBacklogPreviewResult,
  type UpstreamRadarOverviewItem,
  type UpstreamRadarSummary,
  type UpstreamSourceSummary,
  type UpstreamStagingBatchView
} from '../api/upstream-radar';

const UPSTREAM_RADAR_UPDATED_EVENT = 'cosgallery:upstream-radar-updated';
function emitRadarUpdated(actionableBadgeCount?: number) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(UPSTREAM_RADAR_UPDATED_EVENT, {
        detail: typeof actionableBadgeCount === 'number' ? { totalNetMissing: actionableBadgeCount } : undefined
      })
    );
  }
}

function isOwnedItem(item: Pick<UpstreamRadarOverviewItem, 'trackingGroup' | 'localWorkCount'>): boolean {
  if (item.trackingGroup) return item.trackingGroup === 'owned';
  return (item.localWorkCount ?? 1) > 0;
}

const selectedSource = ref('ecytt');
const sources = ref<UpstreamSourceSummary[]>([]);
const overview = ref<UpstreamRadarOverviewItem[]>([]);
const hasLoadedOnce = ref(false);
const selectedCreatorId = ref<number | null>(null);
const reconciliation = ref<CreatorReconciliationResult | null>(null);
const activeBucketTab = ref<'netMissing' | 'likelyOwned' | 'confirmed' | 'ignored'>('netMissing');
const confirmingRemoveSubId = ref<number | null>(null);
const confirmingBatchRemoveRoster = ref(false);
const confirmingIgnoreAllMissing = ref(false);

// Sidebar grouping, search, sort & quick filters
const activeCreatorGroup = ref<'owned' | 'roster_only' | 'all'>('owned');
const creatorSearch = ref('');
const creatorSort = ref<'recent_modified' | 'net_missing_desc' | 'confirmable_desc' | 'liked_first' | 'name_asc'>('recent_modified');
const creatorOnlyWithMissing = ref(false);
const creatorOnlyRecent7d = ref(false);
const creatorOnlyLiked = ref(false);
const creatorOnlyConfirmable = ref(false);

// Right bucket toolbar & pagination
const entrySearch = ref('');
const entrySort = ref<'order_desc' | 'order_asc' | 'first_seen_desc'>('order_desc');
const entryOnlyWithVideo = ref(false);
const entryOnlyMediaCorroborated = ref(false);
const likelyOwnedSubFilter = ref<'all' | 'confirmable' | 'ambiguous' | 'other_source'>('all');
const entryPageSize = ref(30);
const entryPage = ref(1);

// Subset selection for 1-click legacy confirm
const confirmSelectedIds = reactive<Record<number, boolean>>({});
// Manual review batch selection (ALWAYS empty / unchecked by default!)
const manualSelectedIds = reactive<Record<number, boolean>>({});
// Multi-source staging batch selection & drawer state
const showStagingDrawer = ref(false);
const stagingSelectedIds = reactive<Record<number, boolean>>({});
const stagingBatches = ref<UpstreamStagingBatchView[]>([]);
const targetStagingBatchId = ref('');

const stagingCreatorOptions = computed(() =>
  overview.value.map((item) => ({ creatorId: item.creatorId, creatorName: item.creatorName }))
);
const openStagingBatches = computed(() =>
  stagingBatches.value.filter((b) => ['open', 'staging', 'staged'].includes(b.status))
);
const eligibleNetMissingEntries = computed(() =>
  (reconciliation.value?.buckets.netMissing ?? []).filter((entry) => !entry.stagingStatus)
);
const selectedStagingEntryIds = computed(() =>
  eligibleNetMissingEntries.value.filter((entry) => Boolean(stagingSelectedIds[entry.entryId])).map((e) => e.entryId)
);

function stagingStatusText(status: string): string {
  return (
    {
      pending: '待转存',
      claimed: '领取中',
      staged: '已暂存网盘',
      downloaded: '待解包',
      unpacking: '解包中',
      unpacked: '已解包待入库'
    }[status] ?? status
  );
}

async function loadStagingBatchesQuiet() {
  try {
    const res = await fetchUpstreamStagingBatches();
    stagingBatches.value = res.batches;
  } catch {
    // Best-effort refresh for batch selector.
  }
}

function toggleStagingDrawer() {
  showStagingDrawer.value = !showStagingDrawer.value;
  if (showStagingDrawer.value) {
    void loadStagingBatchesQuiet();
  }
}

function toggleAllStagingEntries() {
  const eligible = eligibleNetMissingEntries.value;
  const allSelected = eligible.length > 0 && selectedStagingEntryIds.value.length === eligible.length;
  for (const entry of eligible) {
    stagingSelectedIds[entry.entryId] = !allSelected;
  }
}

async function enqueueSelectedToStaging() {
  const entryIds = selectedStagingEntryIds.value;
  if (!reconciliation.value || entryIds.length === 0) return;
  loading.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await createOrAppendUpstreamStagingBatch({
      ...(targetStagingBatchId.value ? { batchId: targetStagingBatchId.value } : {}),
      entryIds,
      source: reconciliation.value.source
    });
    for (const id of entryIds) delete stagingSelectedIds[id];
    targetStagingBatchId.value = res.batch.id;
    notice.value = `已将 ${res.createdCount} 条净缺失加入 A-Slim 批次 ${res.batch.id}（当前 ${res.creatorCount}/${res.batch.maxCreators} 位博主${res.skippedActiveCount > 0 ? `，跳过已在途 ${res.skippedActiveCount} 条` : ''}）。`;
    await Promise.all([loadAll(), loadStagingBatchesQuiet()]);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '加入转存批次失败';
  } finally {
    loading.value = false;
  }
}

async function enqueueWholeCreatorToStaging() {
  if (!reconciliation.value) return;
  loading.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await createOrAppendUpstreamStagingBatch({
      ...(targetStagingBatchId.value ? { batchId: targetStagingBatchId.value } : {}),
      subscriptionIds: [reconciliation.value.subscriptionId],
      source: reconciliation.value.source
    });
    targetStagingBatchId.value = res.batch.id;
    notice.value = `已将 ${reconciliation.value.creatorName} 的 ${res.createdCount} 条净缺失加入批次 ${res.batch.id}（当前 ${res.creatorCount}/${res.batch.maxCreators} 位博主）。`;
    await Promise.all([loadAll(), loadStagingBatchesQuiet()]);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '整位博主加入转存批次失败';
  } finally {
    loading.value = false;
  }
}

async function onStagingOrUnpackChanged() {
  await Promise.all([loadAll(), loadStagingBatchesQuiet()]);
  emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
}

const MAX_CONFIRM_BATCH_SIZE = 500;

function formatMediaCounts(images: number | null | undefined, videos: number | null | undefined): string {
  const parts: string[] = [];
  if (typeof images === 'number' && images > 0) parts.push(`${images}P`);
  if (typeof videos === 'number' && videos > 0) parts.push(`${videos}V`);
  if (parts.length === 0 && (images === 0 || videos === 0)) return '0P';
  return parts.join(' ');
}

function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  const GiB = 1024 * 1024 * 1024;
  const MiB = 1024 * 1024;
  const KiB = 1024;
  if (bytes >= GiB) return `${(bytes / GiB).toFixed(2)}GB`;
  if (bytes >= MiB) return `${Math.round(bytes / MiB)}MB`;
  if (bytes >= KiB) return `${Math.round(bytes / KiB)}KB`;
  return `${Math.round(bytes)}B`;
}

function formatLocalMediaBadge(
  cand: Pick<ReconciledLocalCandidate, 'localImageCount' | 'localVideoCount' | 'localTotalBytes'>
): string {
  const counts = formatMediaCounts(cand.localImageCount, cand.localVideoCount);
  const size = formatBytes(cand.localTotalBytes);
  if (counts && size) return `${counts} · ${size}`;
  return counts || size;
}

function formatUpstreamMediaBadge(
  entry: Pick<ReconciledUpstreamEntry, 'mediaSummary' | 'declaredImages' | 'declaredVideos' | 'declaredBytes'>
): string {
  if (entry.mediaSummary && entry.mediaSummary.trim().length > 0) {
    return entry.mediaSummary.trim();
  }
  const counts = formatMediaCounts(entry.declaredImages, entry.declaredVideos);
  const size = formatBytes(entry.declaredBytes);
  if (counts && size) return `${counts} · ${size}`;
  return counts || size;
}

function getUniqueManualLocalWorkId(entry: ReconciledUpstreamEntry): number | null {
  if (entry.canOneClickConfirm || entry.subKind === 'other_source_only_match') return null;
  if (entry.candidates.length !== 1) return null;
  const sole = entry.candidates[0]!;
  if (!sole.canAssignDirectly || sole.localWorkId === null) return null;
  return sole.localWorkId;
}

// Cold-start wizard state (2 tabs: upstream & local reverse-lookup)
const showConfig = ref(false);
const showColdStart = ref(false);
const coldStartTab = ref<'upstream' | 'reverse'>('upstream');
const coldStartFilter = ref<'all' | 'exact_owned' | 'exact_roster' | 'ambiguous' | 'unmatched' | 'already_bound'>('all');
const coldStartSearch = ref('');
const coldStartPage = ref(1);
const coldStartPageSize = 50;
const reverseFilter = ref<'with_suggestions' | 'all' | 'no_suggestions'>('with_suggestions');
const reverseSearch = ref('');
const coldStartPreview = ref<ColdStartPreviewResult | null>(null);
const coldStartChecked = reactive<Record<number, boolean>>({});
const coldStartCreatorSelection = reactive<Record<number, number | null>>({});
const reverseChecked = reactive<Record<number, boolean>>({});
const reversePostSelection = reactive<Record<number, number | null>>({});

// Global backlog resolution drawer state (3 tabs: HWM cleanup / Tier 0 confirm / Double-corroborated manual)
const showGlobalBacklog = ref(false);
const globalBacklogTab = ref<'hwm' | 'tier0' | 'manual'>('hwm');
const backlogLoading = ref(false);
const backlogWorking = ref(false);
const backlogProgressText = ref('');
const backlogPreview = ref<UpstreamBacklogPreviewResult | null>(null);
const backlogHwmSearch = ref('');
const backlogManualSearch = ref('');
const globalHwmChecked = reactive<Record<number, boolean>>({});
const globalTier0Checked = reactive<Record<number, boolean>>({});
// Strictly empty / unchecked by default for all double-corroborated manual candidates!
const globalManualChecked = reactive<Record<number, boolean>>({});

const configForm = reactive({
  enabled: false,
  mirrorDomainsText: '',
  categorySlugsText: 'cosplay-gallery, foreign-photos',
  syncIntervalMinutes: 720
});

const loading = ref(false);
const syncing = ref(false);
const scanningIndex = ref(false);
const confirming = ref(false);
const notice = ref('');
const error = ref('');

const activeSource = computed(() => sources.value.find((s) => s.source === selectedSource.value) ?? sources.value[0] ?? null);
const hasConfiguredDomain = computed(() => Boolean(activeSource.value && activeSource.value.mirrorDomains.length > 0));
const busy = computed(
  () => loading.value || syncing.value || scanningIndex.value || confirming.value || backlogLoading.value || backlogWorking.value
);

function isHistoricalNetMissingEntry(entry: Pick<ReconciledUpstreamEntry, 'sourceOrder'>, hwm: number | null | undefined): boolean {
  return hwm != null && entry.sourceOrder !== null && entry.sourceOrder <= hwm;
}

const ownedOverviewItems = computed(() => overview.value.filter((item) => isOwnedItem(item)));
const rosterOnlyOverviewItems = computed(() => overview.value.filter((item) => !isOwnedItem(item)));

const summary = computed<UpstreamRadarSummary | null>(() => {
  if (!hasLoadedOnce.value) return null;
  let ownedSubscribedCreators = 0;
  let rosterOnlySubscribedCreators = 0;
  let totalNetMissing = 0;
  let creatorsWithNetMissing = 0;
  let ownedNetMissing = 0;
  let ownedCreatorsWithNetMissing = 0;
  let rosterOnlyNetMissing = 0;
  let rosterOnlyCreatorsWithNetMissing = 0;
  let totalLikelyOwned = 0;
  let totalLikelyOwnedConfirmable = 0;
  let ownedLikelyOwnedConfirmable = 0;
  let totalIgnored = 0;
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
    if (isOwnedItem(item)) {
      ownedSubscribedCreators += 1;
      ownedNetMissing += item.counts.netMissing;
      if (item.counts.netMissing > 0) ownedCreatorsWithNetMissing += 1;
      ownedLikelyOwnedConfirmable += item.counts.likelyOwnedConfirmable;
    } else {
      rosterOnlySubscribedCreators += 1;
      rosterOnlyNetMissing += item.counts.netMissing;
      if (item.counts.netMissing > 0) rosterOnlyCreatorsWithNetMissing += 1;
    }
    totalLikelyOwned += item.counts.likelyOwnedUnaccepted;
    totalLikelyOwnedConfirmable += item.counts.likelyOwnedConfirmable;
    totalIgnored += item.counts.ignored ?? 0;
    if (item.circuitBreakerTripped) circuitOpenCount += 1;
  }
  return {
    enabledSources: sources.value.filter((s) => s.enabled).length,
    subscribedCreators: overview.value.length,
    ownedSubscribedCreators,
    rosterOnlySubscribedCreators,
    totalNetMissing,
    creatorsWithNetMissing,
    ownedNetMissing,
    ownedCreatorsWithNetMissing,
    rosterOnlyNetMissing,
    rosterOnlyCreatorsWithNetMissing,
    actionableBadgeCount: ownedNetMissing,
    totalLikelyOwned,
    totalLikelyOwnedConfirmable,
    ownedLikelyOwnedConfirmable,
    totalIgnored,
    circuitOpenCount,
    lastSyncedAt
  };
});

function parseTimestampMs(raw: string | null | undefined): number {
  if (!raw) return 0;
  const iso = raw.endsWith('Z') || raw.includes('+') ? raw : `${raw}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

const filteredOverview = computed(() => {
  const base =
    activeCreatorGroup.value === 'owned'
      ? ownedOverviewItems.value
      : activeCreatorGroup.value === 'roster_only'
        ? rosterOnlyOverviewItems.value
        : overview.value;
  const query = creatorSearch.value.trim().toLowerCase();
  const sevenDaysAgoMs = Date.now() - 7 * 24 * 60 * 60 * 1000;

  const list = base.filter((item) => {
    if (query) {
      const hay = `${item.creatorName} ${item.collectionTitle} ${item.sourceCollectionId}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    if (creatorOnlyWithMissing.value && item.counts.netMissing === 0) return false;
    if (creatorOnlyRecent7d.value && parseTimestampMs(item.lastModifiedGmt) < sevenDaysAgoMs) return false;
    if (creatorOnlyLiked.value && item.preference !== 'liked') return false;
    if (creatorOnlyConfirmable.value && item.counts.likelyOwnedConfirmable === 0) return false;
    return true;
  });

  const sorted = [...list];
  sorted.sort((a, b) => {
    if (creatorSort.value === 'recent_modified') {
      const diff = parseTimestampMs(b.lastModifiedGmt) - parseTimestampMs(a.lastModifiedGmt);
      if (diff !== 0) return diff;
      if (b.counts.netMissing !== a.counts.netMissing) return b.counts.netMissing - a.counts.netMissing;
      return a.creatorName.localeCompare(b.creatorName, 'zh-Hans-CN');
    }
    if (creatorSort.value === 'net_missing_desc') {
      if (b.counts.netMissing !== a.counts.netMissing) return b.counts.netMissing - a.counts.netMissing;
      return parseTimestampMs(b.lastModifiedGmt) - parseTimestampMs(a.lastModifiedGmt);
    }
    if (creatorSort.value === 'confirmable_desc') {
      if (b.counts.likelyOwnedConfirmable !== a.counts.likelyOwnedConfirmable) {
        return b.counts.likelyOwnedConfirmable - a.counts.likelyOwnedConfirmable;
      }
      return b.counts.likelyOwnedUnaccepted - a.counts.likelyOwnedUnaccepted;
    }
    if (creatorSort.value === 'liked_first') {
      const prefRank = (p: string | null) => (p === 'liked' ? 0 : p === 'kept' ? 1 : 2);
      if (prefRank(a.preference) !== prefRank(b.preference)) return prefRank(a.preference) - prefRank(b.preference);
      return parseTimestampMs(b.lastModifiedGmt) - parseTimestampMs(a.lastModifiedGmt);
    }
    return a.creatorName.localeCompare(b.creatorName, 'zh-Hans-CN');
  });
  return sorted;
});

// Active bucket entries -> filtered -> sorted -> paginated
const rawActiveBucketEntries = computed<ReconciledUpstreamEntry[]>(() => {
  if (!reconciliation.value) return [];
  if (activeBucketTab.value === 'netMissing') return reconciliation.value.buckets.netMissing;
  if (activeBucketTab.value === 'likelyOwned') return reconciliation.value.buckets.likelyOwnedUnaccepted;
  if (activeBucketTab.value === 'confirmed') return reconciliation.value.buckets.confirmedSatisfied;
  return reconciliation.value.buckets.ignored ?? [];
});

const filteredBucketEntries = computed<ReconciledUpstreamEntry[]>(() => {
  const query = entrySearch.value.trim().toLowerCase();
  const list = rawActiveBucketEntries.value.filter((entry) => {
    if (query) {
      const hay = `${entry.sourceOrderLabel ?? ''} ${entry.cleanTitle} ${entry.entryKey} ${entry.mediaSummary ?? ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    if (entryOnlyWithVideo.value && !(entry.declaredVideos && entry.declaredVideos > 0)) return false;
    if (activeBucketTab.value === 'likelyOwned') {
      if (likelyOwnedSubFilter.value === 'confirmable' && !entry.canOneClickConfirm) return false;
      if (likelyOwnedSubFilter.value === 'ambiguous' && (entry.canOneClickConfirm || entry.subKind === 'other_source_only_match')) return false;
      if (likelyOwnedSubFilter.value === 'other_source' && entry.subKind !== 'other_source_only_match') return false;
      if (entryOnlyMediaCorroborated.value && !entry.candidates.some((c) => Boolean(c.mediaCountCorroborated))) return false;
    }
    return true;
  });

  const sorted = [...list];
  sorted.sort((a, b) => {
    if (entrySort.value === 'order_asc') {
      const oa = a.sourceOrder ?? Number.MAX_SAFE_INTEGER;
      const ob = b.sourceOrder ?? Number.MAX_SAFE_INTEGER;
      if (oa !== ob) return oa - ob;
      return a.entryId - b.entryId;
    }
    if (entrySort.value === 'first_seen_desc') {
      const diff = parseTimestampMs(b.firstSeenAt) - parseTimestampMs(a.firstSeenAt);
      if (diff !== 0) return diff;
    }
    const oa = a.sourceOrder ?? -1;
    const ob = b.sourceOrder ?? -1;
    if (oa !== ob) return ob - oa;
    return b.entryId - a.entryId;
  });
  return sorted;
});

const entryTotalPages = computed(() => {
  if (entryPageSize.value <= 0) return 1;
  return Math.max(1, Math.ceil(filteredBucketEntries.value.length / entryPageSize.value));
});

const pagedBucketEntries = computed(() => {
  if (entryPageSize.value <= 0) return filteredBucketEntries.value;
  const clampedPage = Math.min(Math.max(1, entryPage.value), entryTotalPages.value);
  const start = (clampedPage - 1) * entryPageSize.value;
  return filteredBucketEntries.value.slice(start, start + entryPageSize.value);
});

const selectedConfirmableItems = computed(() => {
  if (!reconciliation.value) return [];
  return reconciliation.value.buckets.likelyOwnedUnaccepted
    .filter((item) => item.canOneClickConfirm && item.recommendedLocalWorkId !== null && confirmSelectedIds[item.entryId])
    .map((item) => ({ entryId: item.entryId, localWorkId: item.recommendedLocalWorkId! }));
});

const allUniqueManualEntries = computed(() => {
  if (!reconciliation.value) return [];
  return reconciliation.value.buckets.likelyOwnedUnaccepted.filter((item) => getUniqueManualLocalWorkId(item) !== null);
});

const filteredUniqueManualEntries = computed(() =>
  filteredBucketEntries.value.filter((item) => getUniqueManualLocalWorkId(item) !== null)
);

const selectedManualEntries = computed(() =>
  allUniqueManualEntries.value.filter((item) => Boolean(manualSelectedIds[item.entryId]))
);

const selectedManualItems = computed(() =>
  selectedManualEntries.value.map((item) => ({
    entryId: item.entryId,
    localWorkId: getUniqueManualLocalWorkId(item)!
  }))
);

const selectedManualCoMigrationCount = computed(() =>
  selectedManualEntries.value.reduce((acc, item) => acc + (item.candidates[0]?.legacyCostuanCoMigrationCount ?? 0), 0)
);

const manualDuplicateLocalWorkConflicts = computed(() => {
  const byLocalId = new Map<number, ReconciledUpstreamEntry[]>();
  for (const item of selectedManualEntries.value) {
    const localId = getUniqueManualLocalWorkId(item);
    if (localId === null) continue;
    let list = byLocalId.get(localId);
    if (!list) {
      list = [];
      byLocalId.set(localId, list);
    }
    list.push(item);
  }
  const conflicts: Array<{ localWorkId: number; entries: ReconciledUpstreamEntry[] }> = [];
  for (const [localWorkId, entries] of byLocalId.entries()) {
    if (entries.length >= 2) {
      conflicts.push({ localWorkId, entries });
    }
  }
  return conflicts;
});

// Cold-start wizard computed helpers
const coldStartFilterPills = computed(() => {
  const items = coldStartPreview.value?.items ?? [];
  return [
    { key: 'all' as const, label: '全部', count: items.length },
    {
      key: 'exact_owned' as const,
      label: '已收精确 1:1',
      count: items.filter((i) => i.confidence === 'exact_unique' && !i.isRosterOnly).length
    },
    {
      key: 'exact_roster' as const,
      label: '0套名单精确',
      count: items.filter((i) => i.confidence === 'exact_unique' && i.isRosterOnly).length
    },
    { key: 'ambiguous' as const, label: '歧义', count: items.filter((i) => i.confidence === 'ambiguous').length },
    { key: 'unmatched' as const, label: '未命中', count: items.filter((i) => i.confidence === 'unmatched').length },
    { key: 'already_bound' as const, label: '已绑定', count: items.filter((i) => i.alreadyBound).length }
  ];
});

const filteredColdStartItems = computed<ColdStartBindingCandidate[]>(() => {
  const items = coldStartPreview.value?.items ?? [];
  const query = coldStartSearch.value.trim().toLowerCase();
  return items.filter((item) => {
    if (coldStartFilter.value === 'exact_owned' && !(item.confidence === 'exact_unique' && !item.isRosterOnly)) return false;
    if (coldStartFilter.value === 'exact_roster' && !(item.confidence === 'exact_unique' && item.isRosterOnly)) return false;
    if (coldStartFilter.value === 'ambiguous' && item.confidence !== 'ambiguous') return false;
    if (coldStartFilter.value === 'unmatched' && item.confidence !== 'unmatched') return false;
    if (coldStartFilter.value === 'already_bound' && !item.alreadyBound) return false;
    if (query) {
      const hay = `${item.title} ${item.primaryName} ${item.aliases.join(' ')} ${item.sourceCollectionId} ${item.boundCreatorName ?? ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
});

const coldStartTotalPages = computed(() => Math.max(1, Math.ceil(filteredColdStartItems.value.length / coldStartPageSize)));
const pagedColdStartItems = computed(() => {
  const clampedPage = Math.min(Math.max(1, coldStartPage.value), coldStartTotalPages.value);
  const start = (clampedPage - 1) * coldStartPageSize;
  return filteredColdStartItems.value.slice(start, start + coldStartPageSize);
});

const unboundOwnedCreatorsList = computed<UnboundOwnedCreatorItem[]>(() => coldStartPreview.value?.unboundOwnedCreators ?? []);
const unboundOwnedWithSuggestionsList = computed(() => unboundOwnedCreatorsList.value.filter((c) => c.suggestions.length > 0));
const unboundUpstreamPostsList = computed(() => (coldStartPreview.value?.items ?? []).filter((item) => !item.alreadyBound));

const filteredReverseCreators = computed(() => {
  const base =
    reverseFilter.value === 'with_suggestions'
      ? unboundOwnedWithSuggestionsList.value
      : reverseFilter.value === 'no_suggestions'
        ? unboundOwnedCreatorsList.value.filter((c) => c.suggestions.length === 0)
        : unboundOwnedCreatorsList.value;
  const query = reverseSearch.value.trim().toLowerCase();
  if (!query) return base;
  return base.filter((c) => `${c.canonicalName} ${c.aliases.join(' ')}`.toLowerCase().includes(query));
});

const mergedColdStartBindings = computed(() => {
  if (!coldStartPreview.value) return [];
  const itemByPostId = new Map(coldStartPreview.value.items.map((item) => [item.wpPostId, item]));
  const result: Array<{
    wpPostId: number;
    creatorId: number;
    collectionTitle: string;
    declaredWorkCount: number | null;
    categories: number[];
  }> = [];
  const usedPostIds = new Set<number>();

  // 1. Upstream tab selections
  for (const item of coldStartPreview.value.items) {
    if (!item.alreadyBound && coldStartChecked[item.wpPostId] && coldStartCreatorSelection[item.wpPostId]) {
      usedPostIds.add(item.wpPostId);
      result.push({
        wpPostId: item.wpPostId,
        creatorId: coldStartCreatorSelection[item.wpPostId]!,
        collectionTitle: item.title,
        declaredWorkCount: item.declaredWorkCount,
        categories: item.categories
      });
    }
  }
  // 2. Local owned reverse-lookup tab selections (deduplicated by wpPostId)
  for (const creator of unboundOwnedCreatorsList.value) {
    const wpPostId = reversePostSelection[creator.creatorId];
    if (reverseChecked[creator.creatorId] && wpPostId && !usedPostIds.has(wpPostId)) {
      const post = itemByPostId.get(wpPostId);
      if (post && !post.alreadyBound) {
        usedPostIds.add(wpPostId);
        result.push({
          wpPostId: post.wpPostId,
          creatorId: creator.creatorId,
          collectionTitle: post.title,
          declaredWorkCount: post.declaredWorkCount,
          categories: post.categories
        });
      }
    }
  }
  return result;
});

const selectedColdStartCount = computed(() => mergedColdStartBindings.value.length);

// Global backlog drawer computed helpers
const filteredBacklogHwmCreators = computed(() => {
  const list = backlogPreview.value?.hwmCleanup.creators ?? [];
  const query = backlogHwmSearch.value.trim().toLowerCase();
  if (!query) return list;
  return list.filter((c) => {
    const hay = `${c.creatorName} ${c.sampleHistoricalTitles.join(' ')}`.toLowerCase();
    return hay.includes(query);
  });
});

const selectedHwmCreators = computed(() =>
  (backlogPreview.value?.hwmCleanup.creators ?? []).filter(
    (c) => c.historicalCount > 0 && Boolean(globalHwmChecked[c.creatorId])
  )
);

const selectedHwmCreatorIds = computed(() => selectedHwmCreators.value.map((c) => c.creatorId));
const selectedHwmHistoricalCount = computed(() =>
  selectedHwmCreators.value.reduce((acc, c) => acc + c.historicalCount, 0)
);

const selectedTier0Creators = computed(() =>
  (backlogPreview.value?.tier0Confirm.creators ?? []).filter((c) => Boolean(globalTier0Checked[c.creatorId]))
);
const selectedTier0TotalEntries = computed(() =>
  selectedTier0Creators.value.reduce((acc, c) => acc + c.confirmableCount, 0)
);
const selectedTier0CoMigrationCount = computed(() =>
  selectedTier0Creators.value.reduce((acc, c) => acc + c.coMigrationCount, 0)
);

const filteredGlobalManualCreators = computed(() => {
  const groups = backlogPreview.value?.highConfidenceManual.creators ?? [];
  const query = backlogManualSearch.value.trim().toLowerCase();
  if (!query) return groups;
  const matched: typeof groups = [];
  for (const group of groups) {
    if (group.creatorName.toLowerCase().includes(query)) {
      matched.push(group);
      continue;
    }
    const entries = group.entries.filter((e) =>
      `${e.sourceOrderLabel ?? ''} ${e.cleanTitle} ${e.workTitle}`.toLowerCase().includes(query)
    );
    if (entries.length > 0) {
      matched.push({ ...group, entries });
    }
  }
  return matched;
});

const filteredGlobalManualEntryIds = computed(() =>
  filteredGlobalManualCreators.value.flatMap((g) => g.entries.map((e) => e.entryId))
);

const selectedGlobalManualByCreator = computed(() => {
  const groups = backlogPreview.value?.highConfidenceManual.creators ?? [];
  const result: Array<{
    creatorId: number;
    creatorName: string;
    entries: Array<{ entryId: number; localWorkId: number; coMigrationCount: number }>;
  }> = [];
  for (const g of groups) {
    const picked = g.entries
      .filter((e) => Boolean(globalManualChecked[e.entryId]))
      .map((e) => ({
        entryId: e.entryId,
        localWorkId: e.localWorkId,
        coMigrationCount: e.legacyCostuanCoMigrationCount
      }));
    if (picked.length > 0) {
      result.push({ creatorId: g.creatorId, creatorName: g.creatorName, entries: picked });
    }
  }
  return result;
});

const selectedGlobalManualCount = computed(() =>
  selectedGlobalManualByCreator.value.reduce((acc, g) => acc + g.entries.length, 0)
);

const selectedGlobalManualCoMigrationCount = computed(() =>
  selectedGlobalManualByCreator.value.reduce(
    (acc, g) => acc + g.entries.reduce((sum, e) => sum + e.coMigrationCount, 0),
    0
  )
);

watch(
  [selectedCreatorId, activeBucketTab, entrySearch, entrySort, entryOnlyWithVideo, entryOnlyMediaCorroborated, likelyOwnedSubFilter, entryPageSize],
  () => {
    entryPage.value = 1;
  }
);

watch(entryTotalPages, (total) => {
  if (entryPage.value > total) {
    entryPage.value = total;
  }
});

watch([coldStartFilter, coldStartSearch], () => {
  coldStartPage.value = 1;
});

watch(coldStartTotalPages, (total) => {
  if (coldStartPage.value > total) {
    coldStartPage.value = total;
  }
});

watch(activeCreatorGroup, () => {
  confirmingBatchRemoveRoster.value = false;
  if (filteredOverview.value.length > 0 && !filteredOverview.value.some((i) => i.creatorId === selectedCreatorId.value)) {
    void selectCreator(filteredOverview.value[0]!.creatorId);
  }
});

function formatTime(iso: string | null): string {
  if (!iso) return '尚未执行';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function formatDateShort(raw: string | null): string {
  if (!raw) return '未知';
  return raw.slice(0, 10);
}

function hydrateConfigForm() {
  if (!activeSource.value) return;
  configForm.enabled = activeSource.value.enabled;
  configForm.mirrorDomainsText = activeSource.value.mirrorDomains.join('\n');
  configForm.categorySlugsText = activeSource.value.categorySlugs.join(', ');
  configForm.syncIntervalMinutes = activeSource.value.syncIntervalMinutes;
}

function hydrateConfirmSelection(rec: CreatorReconciliationResult | null) {
  for (const k of Object.keys(confirmSelectedIds)) delete confirmSelectedIds[Number(k)];
  for (const k of Object.keys(manualSelectedIds)) delete manualSelectedIds[Number(k)];
  if (!rec) return;
  for (const item of rec.buckets.likelyOwnedUnaccepted) {
    if (item.canOneClickConfirm && item.recommendedLocalWorkId !== null) {
      confirmSelectedIds[item.entryId] = true;
    }
  }
}

function selectFilteredUniqueManualEntries() {
  for (const item of filteredUniqueManualEntries.value) {
    manualSelectedIds[item.entryId] = true;
  }
}

function clearManualSelection() {
  for (const k of Object.keys(manualSelectedIds)) delete manualSelectedIds[Number(k)];
}

function toggleAllConfirmableSelection() {
  if (!reconciliation.value) return;
  const confirmable = reconciliation.value.buckets.likelyOwnedUnaccepted.filter(
    (item) => item.canOneClickConfirm && item.recommendedLocalWorkId !== null
  );
  const selectAll = selectedConfirmableItems.value.length !== confirmable.length;
  for (const item of confirmable) {
    confirmSelectedIds[item.entryId] = selectAll;
  }
}

async function loadAll() {
  loading.value = true;
  error.value = '';
  confirmingRemoveSubId.value = null;
  confirmingBatchRemoveRoster.value = false;
  confirmingIgnoreAllMissing.value = false;
  try {
    const [srcRes, ovRes] = await Promise.all([
      fetchUpstreamSources(),
      fetchUpstreamOverview(selectedSource.value)
    ]);
    sources.value = srcRes.sources;
    overview.value = ovRes.items;
    hasLoadedOnce.value = true;
    hydrateConfigForm();

    if (activeCreatorGroup.value === 'owned' && ownedOverviewItems.value.length === 0 && rosterOnlyOverviewItems.value.length > 0) {
      activeCreatorGroup.value = 'roster_only';
    }

    const candidates = filteredOverview.value.length > 0 ? filteredOverview.value : ovRes.items;
    if (candidates.length > 0) {
      const targetId =
        selectedCreatorId.value && candidates.some((i) => i.creatorId === selectedCreatorId.value)
          ? selectedCreatorId.value
          : candidates[0]!.creatorId;
      await selectCreator(targetId);
    } else {
      selectedCreatorId.value = null;
      reconciliation.value = null;
      hydrateConfirmSelection(null);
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
  confirmingIgnoreAllMissing.value = false;
  error.value = '';
  try {
    const rec = await fetchCreatorReconciliation(creatorId, selectedSource.value);
    reconciliation.value = rec;
    hydrateConfirmSelection(rec);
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
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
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
    for (const key of Object.keys(reverseChecked)) delete reverseChecked[Number(key)];
    for (const key of Object.keys(reversePostSelection)) delete reversePostSelection[Number(key)];

    for (const item of result.items) {
      if (!item.alreadyBound) {
        coldStartCreatorSelection[item.wpPostId] = item.recommendedCreatorId;
        coldStartChecked[item.wpPostId] = item.defaultSelected;
      }
    }
    for (const creator of result.unboundOwnedCreators ?? []) {
      reversePostSelection[creator.creatorId] = creator.suggestions[0]?.wpPostId ?? null;
      // Never auto-check fuzzy reverse-lookup suggestions
      reverseChecked[creator.creatorId] = false;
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

function toggleReverseRow(creatorId: number, checked: boolean) {
  reverseChecked[creatorId] = checked;
}

function selectReversePost(creatorId: number, wpPostId: number | null) {
  reversePostSelection[creatorId] = wpPostId;
  reverseChecked[creatorId] = Boolean(wpPostId);
}

async function commitColdStartSelections() {
  const bindings = mergedColdStartBindings.value;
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
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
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
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '增量检查失败';
  } finally {
    syncing.value = false;
  }
}

function findDuplicateLocalWorkIds(items: ReadonlyArray<{ entryId: number; localWorkId: number }>): number[] {
  const counts = new Map<number, number>();
  for (const item of items) {
    counts.set(item.localWorkId, (counts.get(item.localWorkId) ?? 0) + 1);
  }
  return [...counts.entries()].filter(([, c]) => c >= 2).map(([id]) => id);
}

async function submitCoverageInChunks(
  creatorId: number,
  items: Array<{ entryId: number; localWorkId: number }>,
  options: { prefix: string; reason?: string; skipRefreshOnError?: boolean }
): Promise<{
  confirmedCount: number;
  attachedPostCount: number;
  coMigratedSiblingCount: number;
  skippedAlreadyFulfilled: number;
  batchCount: number;
} | null> {
  const duplicateLocalIds = findDuplicateLocalWorkIds(items);
  if (duplicateLocalIds.length > 0) {
    error.value = `提交已取消：存在 ${duplicateLocalIds.length} 个重复映射的本地副本（localWorkId: ${duplicateLocalIds.map((id) => `#${id}`).join('、')}），请取消重复勾选后再试。`;
    return null;
  }

  let confirmedCount = 0;
  let attachedPostCount = 0;
  let coMigratedSiblingCount = 0;
  let skippedAlreadyFulfilled = 0;
  let completedBatches = 0;

  try {
    for (let offset = 0; offset < items.length; offset += MAX_CONFIRM_BATCH_SIZE) {
      const chunk = items.slice(offset, offset + MAX_CONFIRM_BATCH_SIZE);
      const batchIndex = Math.floor(offset / MAX_CONFIRM_BATCH_SIZE) + 1;
      const requestKey =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${options.prefix}-${Date.now()}-${batchIndex}`;
      const receipt = await confirmLegacyLocalCoverage(creatorId, {
        source: selectedSource.value,
        requestKey,
        ...(options.reason ? { reason: options.reason } : {}),
        items: chunk
      });
      confirmedCount += receipt.confirmedCount;
      attachedPostCount += receipt.attachedPostCount;
      coMigratedSiblingCount += receipt.coMigratedSiblingCount;
      skippedAlreadyFulfilled += receipt.skippedAlreadyFulfilled;
      completedBatches += 1;
    }
    return {
      confirmedCount,
      attachedPostCount,
      coMigratedSiblingCount,
      skippedAlreadyFulfilled,
      batchCount: completedBatches
    };
  } catch (cause) {
    if (completedBatches > 0) {
      if (!options.skipRefreshOnError) {
        await loadAll();
        emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
      }
      const detail = cause instanceof Error ? cause.message : '未知错误';
      throw new Error(`已完成前 ${completedBatches} 批（共签认 ${confirmedCount} 条），后续批次失败：${detail}`);
    }
    throw cause;
  }
}

function hydrateBacklogSelections(preview: UpstreamBacklogPreviewResult | null) {
  for (const k of Object.keys(globalHwmChecked)) delete globalHwmChecked[Number(k)];
  for (const k of Object.keys(globalTier0Checked)) delete globalTier0Checked[Number(k)];
  for (const k of Object.keys(globalManualChecked)) delete globalManualChecked[Number(k)];
  if (!preview) return;
  for (const c of preview.hwmCleanup.creators) {
    if (c.historicalCount > 0) {
      globalHwmChecked[c.creatorId] = true;
    }
  }
  for (const c of preview.tier0Confirm.creators) {
    globalTier0Checked[c.creatorId] = true;
  }
  // Tab 3 (highConfidenceManual): strictly leave ALL checkboxes unchecked by default!
}

async function openGlobalBacklogDrawer() {
  showGlobalBacklog.value = true;
  await loadGlobalBacklogPreview();
}

async function loadGlobalBacklogPreview() {
  backlogLoading.value = true;
  error.value = '';
  try {
    const preview = await fetchUpstreamBacklogPreview(selectedSource.value);
    backlogPreview.value = preview;
    hydrateBacklogSelections(preview);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '加载全库旧账预览失败';
  } finally {
    backlogLoading.value = false;
  }
}

function setAllHwmSelection(checked: boolean) {
  for (const c of backlogPreview.value?.hwmCleanup.creators ?? []) {
    if (c.historicalCount > 0) {
      globalHwmChecked[c.creatorId] = checked;
    }
  }
}

function setAllTier0Selection(checked: boolean) {
  for (const c of backlogPreview.value?.tier0Confirm.creators ?? []) {
    globalTier0Checked[c.creatorId] = checked;
  }
}

function selectFilteredGlobalManual() {
  for (const entryId of filteredGlobalManualEntryIds.value) {
    globalManualChecked[entryId] = true;
  }
}

function clearGlobalManualSelection() {
  for (const k of Object.keys(globalManualChecked)) delete globalManualChecked[Number(k)];
}

async function executeGlobalHwmCleanup() {
  const creators = selectedHwmCreators.value;
  if (!creators.length) return;
  backlogWorking.value = true;
  backlogProgressText.value = '';
  error.value = '';
  notice.value = '';
  try {
    const maxOrderByCreatorId: Record<string, number> = {};
    for (const c of creators) {
      if (c.reliableHighWaterMark !== null) {
        maxOrderByCreatorId[String(c.creatorId)] = c.reliableHighWaterMark;
      }
    }
    const res = await ignoreUpstreamHistoricalBacklog(selectedSource.value, {
      creatorIds: creators.map((c) => c.creatorId),
      maxOrderByCreatorId
    });
    notice.value = `高水位线清噪完成：已忽略 ${res.affectedCreators} 位博主的 ${res.ignoredCount} 条历史旧账，保留 ${res.preservedNewCount} 条真新更（可随时一键撤销）。`;
    await loadAll();
    await loadGlobalBacklogPreview();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '高水位线清噪失败';
  } finally {
    backlogWorking.value = false;
  }
}

async function executeGlobalHwmRestore() {
  backlogWorking.value = true;
  backlogProgressText.value = '';
  error.value = '';
  notice.value = '';
  try {
    const res = await restoreUpstreamHistoricalBacklog(selectedSource.value, {});
    notice.value = `已撤销 ${res.affectedCreators} 位博主的 ${res.restoredCount} 条高水位线历史清噪记录（手工忽略条目保持不变）。`;
    await loadAll();
    await loadGlobalBacklogPreview();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '撤销高水位线清噪失败';
  } finally {
    backlogWorking.value = false;
  }
}

async function executeGlobalTier0Confirm() {
  const creators = selectedTier0Creators.value;
  if (!creators.length) return;
  backlogWorking.value = true;
  error.value = '';
  notice.value = '';

  const totalCreators = creators.length;
  let completedCreators = 0;
  let totalConfirmed = 0;
  let totalCoMigrated = 0;
  backlogProgressText.value = `已完成 0 / ${totalCreators} 位博主，累计签认 0 条`;

  try {
    for (const creator of creators) {
      try {
        const receipt = await submitCoverageInChunks(creator.creatorId, creator.items, {
          prefix: `global-tier0-${creator.creatorId}`,
          skipRefreshOnError: true
        });
        if (!receipt) {
          throw new Error(error.value || '存在重复 localWorkId 冲突');
        }
        completedCreators += 1;
        totalConfirmed += receipt.confirmedCount;
        totalCoMigrated += receipt.coMigratedSiblingCount;
        backlogProgressText.value = `已完成 ${completedCreators} / ${totalCreators} 位博主，累计签认 ${totalConfirmed} 条`;
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : '未知错误';
        const failureMsg = `全库精确签认中途停止：已完成 ${completedCreators} / ${totalCreators} 位博主（累计签认 ${totalConfirmed} 条），在「${creator.creatorName}」失败：${detail}`;
        await loadAll();
        await loadGlobalBacklogPreview();
        emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
        error.value = failureMsg;
        return;
      }
    }

    notice.value =
      `全库 Tier 0 精确签认完成：已完成 ${completedCreators} / ${totalCreators} 位博主，累计签认 ${totalConfirmed} 条` +
      (totalCoMigrated > 0 ? `，并同步协同迁移 ${totalCoMigrated} 条既有来源旧覆盖（零回退）` : '') + '。';
    await loadAll();
    await loadGlobalBacklogPreview();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } finally {
    backlogWorking.value = false;
  }
}

async function executeGlobalManualConfirm() {
  const groups = selectedGlobalManualByCreator.value;
  if (!groups.length) return;
  backlogWorking.value = true;
  error.value = '';
  notice.value = '';

  const totalCreators = groups.length;
  let completedCreators = 0;
  let totalConfirmed = 0;
  let totalCoMigrated = 0;
  backlogProgressText.value = `已完成 0 / ${totalCreators} 位博主，累计签认 0 条`;

  try {
    for (const group of groups) {
      try {
        const items = group.entries.map((e) => ({ entryId: e.entryId, localWorkId: e.localWorkId }));
        const receipt = await submitCoverageInChunks(group.creatorId, items, {
          prefix: `global-manual-${group.creatorId}`,
          reason: '用户在更新雷达全库双印证抽屉人工核对后批量确认本地作品归属',
          skipRefreshOnError: true
        });
        if (!receipt) {
          throw new Error(error.value || '存在重复 localWorkId 冲突');
        }
        completedCreators += 1;
        totalConfirmed += receipt.confirmedCount;
        totalCoMigrated += receipt.coMigratedSiblingCount;
        backlogProgressText.value = `已完成 ${completedCreators} / ${totalCreators} 位博主，累计签认 ${totalConfirmed} 条`;
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : '未知错误';
        const failureMsg = `全库双印证人工确认中途停止：已完成 ${completedCreators} / ${totalCreators} 位博主（累计签认 ${totalConfirmed} 条），在「${group.creatorName}」失败：${detail}`;
        await loadAll();
        await loadGlobalBacklogPreview();
        emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
        error.value = failureMsg;
        return;
      }
    }

    notice.value =
      `全库双印证人工核对确认完成：已完成 ${completedCreators} / ${totalCreators} 位博主，累计签认 ${totalConfirmed} 条` +
      (totalCoMigrated > 0 ? `，并同步协同迁移 ${totalCoMigrated} 条既有来源旧覆盖（零回退）` : '') + '。';
    await loadAll();
    await loadGlobalBacklogPreview();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } finally {
    backlogWorking.value = false;
  }
}

async function confirmAllLegacyOwned() {
  if (!reconciliation.value) return;
  const confirmableItems = selectedConfirmableItems.value;
  if (!confirmableItems.length) return;

  confirming.value = true;
  error.value = '';
  notice.value = '';
  try {
    const receipt = await submitCoverageInChunks(reconciliation.value.creatorId, confirmableItems, {
      prefix: 'legacy'
    });
    if (!receipt) return;
    notice.value =
      `已签认 ${receipt.confirmedCount} 条本地已有作品` +
      (receipt.batchCount > 1 ? `（自动分 ${receipt.batchCount} 批提交）` : '') +
      (receipt.attachedPostCount > 0 ? `（补挂 ${receipt.attachedPostCount} 条在线 Post 索引）` : '') +
      (receipt.coMigratedSiblingCount > 0
        ? `，并同步协同迁移 ${receipt.coMigratedSiblingCount} 条既有来源旧覆盖（零回退）`
        : '') + '。';
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '批量签认失败';
  } finally {
    confirming.value = false;
  }
}

async function confirmManualSelectedBatch() {
  if (!reconciliation.value) return;
  const manualItems = selectedManualItems.value;
  if (!manualItems.length) return;

  confirming.value = true;
  error.value = '';
  notice.value = '';
  try {
    const receipt = await submitCoverageInChunks(reconciliation.value.creatorId, manualItems, {
      prefix: 'manual-batch',
      reason: '用户在更新雷达人工核对后批量确认唯一候选本地作品归属'
    });
    if (!receipt) return;
    notice.value =
      `已批量确认 ${receipt.confirmedCount} 条人工核对归属` +
      (receipt.batchCount > 1 ? `（自动分 ${receipt.batchCount} 批提交）` : '') +
      (receipt.attachedPostCount > 0 ? `（补挂 ${receipt.attachedPostCount} 条在线 Post 索引）` : '') +
      (receipt.coMigratedSiblingCount > 0
        ? `，并同步协同迁移 ${receipt.coMigratedSiblingCount} 条既有来源旧覆盖（零回退）`
        : '') + '。';
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '人工核对批量确认失败';
  } finally {
    confirming.value = false;
  }
}

async function assignSingleCandidate(entryId: number, localWorkId: number) {
  if (!reconciliation.value) return;
  confirming.value = true;
  error.value = '';
  notice.value = '';
  try {
    const receipt = await confirmLegacyLocalCoverage(reconciliation.value.creatorId, {
      source: selectedSource.value,
      requestKey: typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `manual-${entryId}-${localWorkId}-${Date.now()}`,
      reason: '用户在更新雷达人工核对后确认该候选本地作品归属',
      items: [{ entryId, localWorkId }]
    });
    notice.value =
      `已人工确认归属 ${receipt.confirmedCount} 条本地作品` +
      (receipt.coMigratedSiblingCount > 0
        ? `（同步协同迁移 ${receipt.coMigratedSiblingCount} 条既有来源旧覆盖）`
        : '') + '。';
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '单条确认归属失败';
  } finally {
    confirming.value = false;
  }
}

async function ignoreSingleEntry(entryId: number) {
  if (!reconciliation.value) return;
  loading.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await ignoreUpstreamEntries(reconciliation.value.creatorId, {
      source: selectedSource.value,
      entryIds: [entryId]
    });
    notice.value = `已忽略 ${res.ignoredCount} 条条目（可在「已忽略」标签随时恢复）。`;
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '忽略条目失败';
  } finally {
    loading.value = false;
  }
}

async function ignoreBeforeOrderCutoff(cutoffOrder: number) {
  if (!reconciliation.value || cutoffOrder <= 0) return;
  loading.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await ignoreUpstreamEntries(reconciliation.value.creatorId, {
      source: selectedSource.value,
      ignoreBeforeOrder: cutoffOrder
    });
    notice.value = `已忽略 NO.${cutoffOrder} 及更早的 ${res.ignoredCount} 条历史旧缺口，保留更新条目（可在「已忽略」或高水位线清噪中一键撤销）。`;
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '按编号截止忽略历史旧缺口失败';
  } finally {
    loading.value = false;
  }
}

async function ignoreAllCurrentMissing() {
  if (!reconciliation.value) return;
  loading.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await ignoreUpstreamEntries(reconciliation.value.creatorId, {
      source: selectedSource.value,
      ignoreAllCurrentNetMissing: true
    });
    confirmingIgnoreAllMissing.value = false;
    notice.value = `已将当前 ${res.ignoredCount} 条历史缺口设为忽略基线，后续上游新发布将精准提示。`;
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '批量忽略历史缺口失败';
  } finally {
    loading.value = false;
  }
}

async function unignoreSingleEntry(entryId: number) {
  if (!reconciliation.value) return;
  loading.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await unignoreUpstreamEntries(reconciliation.value.creatorId, {
      source: selectedSource.value,
      entryIds: [entryId]
    });
    notice.value = `已恢复追踪 ${res.restoredCount} 条条目。`;
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '恢复追踪失败';
  } finally {
    loading.value = false;
  }
}

async function unignoreAllEntries() {
  if (!reconciliation.value) return;
  loading.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await unignoreUpstreamEntries(reconciliation.value.creatorId, {
      source: selectedSource.value,
      unignoreAll: true
    });
    notice.value = `已全部恢复追踪 ${res.restoredCount} 条条目。`;
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '批量恢复追踪失败';
  } finally {
    loading.value = false;
  }
}

async function batchRemoveRosterSubscriptions() {
  const ids = rosterOnlyOverviewItems.value.map((i) => i.subscriptionId);
  if (!ids.length) return;
  loading.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await batchDeleteUpstreamSubscriptions(ids);
    confirmingBatchRemoveRoster.value = false;
    notice.value = `已批量移出 ${res.deletedCount} 个 0 套观察名单订阅（不触碰任何规范博主或本地作品）。`;
    activeCreatorGroup.value = 'owned';
    selectedCreatorId.value = null;
    reconciliation.value = null;
    await loadAll();
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '批量移出 0 套名单订阅失败';
  } finally {
    loading.value = false;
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
    emitRadarUpdated(summary.value?.actionableBadgeCount ?? summary.value?.totalNetMissing);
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
