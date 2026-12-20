<template>
  <section class="mx-auto w-full max-w-[92rem] px-1 pb-12 sm:px-4 lg:px-7">
    <header class="mb-5 flex flex-wrap items-center justify-between gap-4">
      <h1 class="m-0 text-2xl font-semibold tracking-[-0.035em] sm:text-3xl">图库账本</h1>
      <nav aria-label="账本工作区" class="flex flex-wrap gap-2">
        <button v-for="tab in workspaces" :key="tab.id" type="button" :data-test="'workspace-'+tab.id"
          :aria-pressed="workspace === tab.id" class="rounded-xl border px-3 py-2 text-sm font-semibold sm:px-5 sm:py-3"
          :class="workspace === tab.id ? 'bg-accent text-white border-accent' : 'bg-surface border-border'"
          @click="selectWorkspace(tab.id)">{{ tab.label }}</button>
      </nav>
    </header>

    <div v-if="rosterVisited" v-show="workspace === 'roster'">
      <ManagedCreatorRoster ref="managedRoster" @resource-catalog="openResourceCatalog" />
    </div>
    <ResourceCatalog v-if="workspace === 'resources'" :key="permissionContext" :permission-context="permissionContext"
      :creator-id="resourceCreatorId" :global-scope="resourceGlobalScope" :scope-error="resourceScopeError"
      @select="openResourceCatalog" @all="openAllResources" @resolved="rememberResourceScope"
      @unavailable="discardRememberedScope" @changed="managedRoster?.refresh()" />
  </section>
</template>
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import ResourceCatalog from '../components/ResourceCatalog.vue';
import ManagedCreatorRoster from '../components/ManagedCreatorRoster.vue';
import { useAuthStore } from '../stores/auth';
const workspaces = [
  { id: 'roster', label: '博主库' },
  { id: 'resources', label: '资源目录' }
] as const;
type Workspace = typeof workspaces[number]['id'];
const route = useRoute();
const router = useRouter();
const workspace = ref<Workspace>('roster');
const rosterVisited = ref(false);
let rosterScrollY = 0;
let disposed = false;
onBeforeUnmount(() => {
  disposed = true;
});
const resourceCreatorId = ref<number | null>(null);
const resourceGlobalScope = ref(false);
const resourceScopeError = ref('');
const auth = useAuthStore();
const permissionContext = computed(() => JSON.stringify([auth.enabled, auth.authenticated, auth.role, auth.accessMode, auth.canManageLibrary]));
let restoredMemory = false;
let activePermissionContext = permissionContext.value;
const memoryKey = () => `cosgallery-resource-scope:${permissionContext.value}`;
function rememberResourceScope(id: number | null) {
  if (resourceScopeError.value) return;
  restoredMemory = false;
  try { sessionStorage.setItem(memoryKey(), id === null ? 'all' : String(id)); } catch { /* Storage is optional. */ }
}
function discardRememberedScope() {
  if (!restoredMemory) return; // Explicit URLs must never silently widen their scope.
  try { sessionStorage.removeItem(memoryKey()); } catch { /* Storage is optional. */ }
  restoredMemory = false;
  resourceCreatorId.value = null;
  resourceGlobalScope.value = true;
}
watch(
  () => [route?.query, permissionContext.value] as const,
  ([query, permission]) => {
    if (route?.path && route.path !== '/archive-catalog') return;
    const requested = query?.workspace;
    workspace.value = workspaces.some(tab => tab.id === requested)
      ? requested as Workspace
      : 'roster';
    if (workspace.value === 'roster') rosterVisited.value = true;
    resourceScopeError.value = '';
    if (permission !== activePermissionContext) {
      restoredMemory = false;
      resourceCreatorId.value = null; resourceGlobalScope.value = false;
      activePermissionContext = permission;
    }
    if (query?.creatorId !== undefined) {
      restoredMemory = false;
      const value = typeof query.creatorId === 'string' && /^\d+$/.test(query.creatorId) ? Number(query.creatorId) : NaN;
      resourceCreatorId.value = Number.isSafeInteger(value) && value > 0 ? value : null;
      resourceGlobalScope.value = false;
      if (resourceCreatorId.value === null) resourceScopeError.value = '链接中的博主编号无效，请明确选择目录范围。';
    } else if (query?.scope !== undefined) {
      restoredMemory = false;
      resourceCreatorId.value = null;
      resourceGlobalScope.value = query.scope === 'all';
      if (!resourceGlobalScope.value) resourceScopeError.value = '链接中的目录范围无效，请重新选择。';
    } else if (workspace.value === 'resources' && resourceCreatorId.value === null && !resourceGlobalScope.value) {
      let saved: string | null = null;
      try { saved = sessionStorage.getItem(memoryKey()); } catch { /* Storage is optional. */ }
      const value = saved && /^\d+$/.test(saved) ? Number(saved) : NaN;
      resourceCreatorId.value = Number.isSafeInteger(value) && value > 0 ? value : null;
      resourceGlobalScope.value = resourceCreatorId.value === null;
      restoredMemory = resourceCreatorId.value !== null;
    }
  },
  { immediate: true }
);
watch(workspace, async (next, previous) => {
  if (disposed) return;
  if (previous === 'roster' && rosterVisited.value) rosterScrollY = window.scrollY;
  await nextTick();
  if (disposed) return;
  const top = next === 'roster' ? rosterScrollY : 0;
  if (workspace.value === next && window.scrollY !== top) window.scrollTo(0, top);
});
function selectWorkspace(value:Workspace) {
  if (value===workspace.value) return;
  if (router && route) void router.push({query:{...closedManagementQuery(),workspace:value},hash:route.hash});
  else {workspace.value=value;if(value==='roster')rosterVisited.value=true;}
}
function closedManagementQuery() {
  // Close only the new navigation entry. Browser Back can still restore the
  // previous management URL; the roster's existing dirty guard owns leaving it.
  return { ...route.query, manageCreator: undefined, manageTab: undefined };
}
function openResourceCatalog(id: number | null) {
  if (router && route) {
    void router.push({ query: { ...closedManagementQuery(), workspace: 'resources', creatorId: id === null ? undefined : String(id), scope: undefined }, hash: route.hash });
  } else {
    resourceCreatorId.value = id;
    resourceGlobalScope.value = false;
    workspace.value = 'resources';
  }
}
function openAllResources() {
  if (router && route) void router.push({ query: { ...closedManagementQuery(), workspace: 'resources', creatorId: undefined, scope: 'all' }, hash: route.hash });
  else { resourceCreatorId.value = null; resourceGlobalScope.value = true; workspace.value = 'resources'; }
}

const managedRoster = ref<InstanceType<typeof ManagedCreatorRoster> | null>(null);
</script>
