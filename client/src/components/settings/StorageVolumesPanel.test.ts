import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as storageVolumesApi from '../../api/storage-volumes';
import * as admissionApi from '../../api/local-admission';
import * as mediaTrashApi from '../../api/media-trash';
import * as workRemovalApi from '../../api/work-removal';
import * as mediaDiagnostics from '../../utils/media-load-diagnostics';
import { useAppStore } from '../../stores/app';
import { useAuthStore } from '../../stores/auth';
import { useTrashStore } from '../../stores/trash';
import type { ImageDetail } from '../../types/api';
import StorageVolumesPanel from './StorageVolumesPanel.vue';
import WorkMediaCard from '../WorkMediaCard.vue';
import PostViewer from '../PostViewer.vue';
import MediaTrashSection from '../MediaTrashSection.vue';
import WorkTrashSection from '../WorkTrashSection.vue';
import TrashView from '../../views/TrashView.vue';
import LocalAdmissionWorkspace from '../../views/LocalAdmissionWorkspace.vue';
import LocalAdmissionView from '../../views/LocalAdmissionView.vue';

vi.mock('../../api/source-evidence', () => ({
  fetchSourceEvidence: vi.fn().mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 })
}));

function makeVolume(
  overrides: Partial<storageVolumesApi.AdminStorageVolumeItem> = {}
): storageVolumesApi.AdminStorageVolumeItem {
  return {
    id: 1,
    volumeUuid: 'vol-uuid-1',
    slug: 'primary',
    displayName: 'Primary Disk A',
    driverKind: 'local',
    rootLabel: 'G:\\…\\LibraryA',
    waitingRootConfigured: true,
    waitingRootLabel: 'G:\\…\\WaitingA',
    processingRootConfigured: true,
    processingRootLabel: 'G:\\…\\ProcessingA',
    hasSuggestedNextRoot: false,
    suggestedNextRootLabel: null,
    isPrimary: true,
    isEnabled: true,
    isWritable: true,
    isDefaultIngestTarget: true,
    accessMode: 'read_write',
    sortOrder: 0,
    state: 'online_verified',
    online: true,
    offlinePreserved: false,
    blocked: false,
    identityState: 'verified',
    identityFileStatus: 'matched',
    anchorVersion: 2,
    indexedFolderCount: 120,
    indexedImageCount: 4500,
    pendingDeletionOpsCount: 0,
    topologyIssueCount: 0,
    topologyIssues: [],
    sanitizedReason: null,
    lastVerifiedAt: '2026-12-05T00:00:00.000Z',
    lastSeenOnlineAt: '2026-12-05T00:00:00.000Z',
    lastOfflineDetectedAt: null,
    freeBytes: 1_500 * 1024 ** 3,
    totalBytes: 4_000 * 1024 ** 3,
    localAdmissionReady: true,
    stage3ArchiveReady: true,
    stagingConfigured: true,
    canDirectWebIngest: true,
    webIngestDisabledReason: null,
    ...overrides
  };
}

function makeVolumesResponse(
  overrides: Partial<storageVolumesApi.AdminStorageVolumesResponse> = {}
): storageVolumesApi.AdminStorageVolumesResponse {
  const vol1 = makeVolume();
  const vol2 = makeVolume({
    id: 2,
    volumeUuid: 'vol-uuid-2',
    slug: 'disk-b',
    displayName: 'Archive Disk B',
    rootLabel: 'Z:\\…\\LibraryB',
    waitingRootConfigured: false,
    waitingRootLabel: null,
    processingRootConfigured: false,
    processingRootLabel: null,
    isPrimary: false,
    isDefaultIngestTarget: false,
    indexedFolderCount: 40,
    indexedImageCount: 1200,
    freeBytes: 800 * 1024 ** 3,
    totalBytes: 2_000 * 1024 ** 3,
    localAdmissionReady: false,
    stage3ArchiveReady: false,
    stagingConfigured: false,
    canDirectWebIngest: false,
    webIngestDisabledReason: '当前支持扫描/浏览/手工搬盘，暂不支持网页直连入库（配置同盘暂存目录后启用）'
  });
  return {
    volumes: [vol1, vol2],
    summary: {
      totalEnabled: 2,
      online: 2,
      offlinePreserved: 0,
      blocked: 0,
      writableOnline: 2,
      disabled: 0
    },
    backupStorage: {
      available: true,
      sanitizedReason: null
    },
    envDrift: {
      hasDrift: false,
      envDiffersFromDb: false,
      rebindRequired: false,
      primaryVolumeId: 1,
      suggestedNextRootLabel: null,
      notice: null
    },
    crossVolumeConflicts: [],
    rebindCandidates: [],
    enumerationFailures: [],
    ...overrides
  };
}

describe('Wave 6 #6C Frontend: StorageVolumesPanel, Multi-Volume Admission & Offline UX Gating', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.restoreAllMocks();
    useAppStore().setLocale('zh', { persist: false });
    const authStore = useAuthStore();
    authStore.$patch({
      role: 'admin',
      authenticated: true,
      enabled: true,
      accessMode: 'private',
      capabilities: {
        canBrowseLibrary: true,
        canAccessSettings: true,
        canManageLibrary: true,
        canDeleteMedia: true,
        canUseSavedItems: true
      }
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders StorageVolumesPanel with exact #3=A & #1=A locked Chinese copy, envDrift, conflicts, and executes single/batch/creator rebind flows', async () => {
    const overview = makeVolumesResponse({
      envDrift: {
        hasDrift: true,
        envDiffersFromDb: true,
        rebindRequired: false,
        primaryVolumeId: 1,
        suggestedNextRootLabel: 'H:\\…\\LibraryA',
        notice: '环境变量 GALLERY_ROOT 与当前已重绑主卷不同。'
      },
      crossVolumeConflicts: [
        {
          kind: 'CROSS_VOLUME_DUPLICATE_CREATOR',
          occupationKey: 'dupcreator',
          folderName: 'DupCreator',
          ownerVolumeId: 1,
          ownerVolumeSlug: 'primary',
          ownerVolumeDisplayName: 'Primary Disk A',
          ownerFolderId: 11,
          ownerFolderPath: 'DupCreator',
          targetVolumeIds: [2],
          targetVolumeSlugs: ['disk-b'],
          targetVolumeDisplayNames: ['Archive Disk B'],
          message: '两块在线存储卷均发现同名目录 DupCreator'
        }
      ],
      rebindCandidates: [
        {
          kind: 'REBIND_CANDIDATE_SOURCE_OFFLINE',
          occupationKey: 'movedcreator',
          folderName: 'MovedCreator',
          ownerVolumeId: 1,
          ownerVolumeSlug: 'primary',
          ownerVolumeDisplayName: 'Primary Disk A',
          ownerFolderId: 22,
          ownerFolderPath: 'MovedCreator',
          targetVolumeIds: [2],
          targetVolumeSlugs: ['disk-b'],
          targetVolumeDisplayNames: ['Archive Disk B'],
          message: '来源卷离线，目标卷存在同名目录'
        }
      ]
    });

    vi.spyOn(storageVolumesApi, 'fetchAdminStorageVolumes').mockResolvedValue(overview);
    const updateSpy = vi.spyOn(storageVolumesApi, 'updateStorageVolume').mockResolvedValue({
      ok: true,
      volume: makeVolume({ id: 2, isEnabled: false, state: 'disabled', online: false })
    });
    const preflightSingleSpy = vi.spyOn(storageVolumesApi, 'preflightVolumeRebind').mockResolvedValue({
      canCommit: true,
      volumeId: 1,
      volumeUuid: 'vol-uuid-1',
      volumeSlug: 'primary',
      volumeDisplayName: 'Primary Disk A',
      isPrimary: true,
      oldRootLabel: 'G:\\…\\LibraryA',
      newRootLabel: 'H:\\…\\LibraryA',
      proofLevel: 'A_ANCHOR_EXACT',
      planDigest: 'digest-single-1',
      blockers: [],
      warnings: [],
      summary: {
        indexedFolders: 120,
        indexedImages: 4500,
        checkedImageCount: 20,
        matchedImageCount: 20,
        mtimeDriftCount: 0,
        sizeMismatchCount: 0,
        missingFileCount: 0,
        anchorFolderTotal: 10,
        anchorFolderMatched: 10,
        affectedLocalCreatorFolders: 5,
        affectedLocalWorks: 20,
        affectedWorkRemovalPaths: 0,
        envGalleryRootDiffers: true
      }
    });
    const commitSingleSpy = vi.spyOn(storageVolumesApi, 'commitVolumeRebind').mockResolvedValue({
      ok: true,
      volumeId: 1,
      volumeUuid: 'vol-uuid-1',
      oldRootLabel: 'G:\\…\\LibraryA',
      newRootLabel: 'H:\\…\\LibraryA',
      planDigest: 'digest-single-1',
      proofLevel: 'A_ANCHOR_EXACT',
      updatedCounts: {
        images: 0,
        localCreatorFolders: 5,
        localWorks: 20,
        workRemovalPaths: 0,
        localFulfillments: 2,
        mediaFulfillmentAdjustments: 1
      },
      warnings: []
    });
    const creatorPreSpy = vi.spyOn(storageVolumesApi, 'preflightCreatorVolumeRebind').mockResolvedValue({
      canCommit: true,
      requiresSourceOfflineConfirmation: true,
      creatorFolderId: 22,
      creatorFolderPath: 'MovedCreator',
      topLevelDirName: 'MovedCreator',
      canonicalCreatorId: 9,
      fromVolumeId: 1,
      fromVolumeDisplayName: 'Primary Disk A',
      fromVolumeOnline: false,
      toVolumeId: 2,
      toVolumeUuid: 'vol-uuid-2',
      toVolumeDisplayName: 'Archive Disk B',
      planDigest: 'digest-creator-22',
      blockers: [],
      warnings: ['存在 2 个文件 mtime 变化'],
      summary: {
        affectedFolderCount: 2,
        affectedImageCount: 30,
        sampledImageCount: 20,
        matchedImageCount: 20,
        missingSampleCount: 0,
        sizeMismatchCount: 0,
        mtimeDriftCount: 2,
        mtimePreserved: false,
        affectedLocalCreatorFolderCount: 1,
        affectedLocalWorkCount: 2,
        activeWorkTrashCount: 0,
        activeMediaTrashCount: 0
      }
    });
    const creatorCommitSpy = vi.spyOn(storageVolumesApi, 'commitCreatorVolumeRebind').mockResolvedValue({
      ok: true,
      eventId: 5,
      creatorFolderId: 22,
      creatorFolderPath: 'MovedCreator',
      fromVolumeId: 1,
      toVolumeId: 2,
      planDigest: 'digest-creator-22',
      mtimePreserved: false,
      updatedCounts: {
        folders: 2,
        folderScanStateCleared: 2,
        imagesAbsolutePathUpdated: 30,
        localCreatorFolders: 1,
        localWorks: 2,
        workRemovalPaths: 0,
        localFulfillments: 0,
        mediaFulfillmentAdjustments: 0
      },
      warnings: []
    });
    vi.spyOn(useAppStore(), 'fetchStats').mockResolvedValue();

    const wrapper = mount(StorageVolumesPanel);
    await flushPromises();

    // Locked RFC Chinese copy assertions (#1=A & #3=A)
    expect(wrapper.get('[data-test="storage-volume-no-staging-hint-2"]').text()).toBe(
      '当前支持扫描/浏览/手工搬盘，暂不支持网页直连入库（配置同盘暂存目录后启用）'
    );
    expect(wrapper.get('[data-test="volume-toggle-enabled-2"]').text()).toBe('暂停同步与写入（冻结只读）');
    expect(wrapper.find('[data-test="storage-volumes-env-drift"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="storage-volumes-conflicts"]').text()).toContain('DupCreator');

    // Trigger pause (#3=A)
    await wrapper.get('[data-test="volume-toggle-enabled-2"]').trigger('click');
    await flushPromises();
    expect(updateSpy).toHaveBeenCalledWith(2, { isEnabled: false });

    // Single volume rebind modal flow
    await wrapper.get('[data-test="volume-rebind-1"]').trigger('click');
    await wrapper.get('[data-test="rebind-next-root-input"]').setValue('H:\\LibraryA');
    await wrapper.get('[data-test="volume-rebind-preflight-button"]').trigger('click');
    await flushPromises();
    expect(preflightSingleSpy).toHaveBeenCalledWith(1, { newRootPath: 'H:\\LibraryA' });
    expect(wrapper.get('[data-test="volume-rebind-preflight-result"]').text()).toContain('A_ANCHOR_EXACT');
    await wrapper.get('[data-test="volume-rebind-commit-button"]').trigger('click');
    await flushPromises();
    expect(commitSingleSpy).toHaveBeenCalledWith(1, { newRootPath: 'H:\\LibraryA', planDigest: 'digest-single-1' });

    // Creator cross-volume rebind modal flow with offline source confirmation gate
    await wrapper.get('[data-test="rebind-creator-candidate-22"]').trigger('click');
    await wrapper.get('[data-test="creator-rebind-preflight-button"]').trigger('click');
    await flushPromises();
    expect(creatorPreSpy).toHaveBeenCalledWith({ creatorFolderId: 22, toVolumeId: 2 });
    // Commit button must stay disabled until offline source confirmation checkbox is ticked!
    expect(wrapper.get('[data-test="creator-rebind-commit-button"]').attributes('disabled')).toBeDefined();
    await wrapper.get('[data-test="creator-rebind-offline-confirm"]').setValue(true);
    expect(wrapper.get('[data-test="creator-rebind-commit-button"]').attributes('disabled')).toBeUndefined();
    await wrapper.get('[data-test="creator-rebind-commit-button"]').trigger('click');
    await flushPromises();
    expect(creatorCommitSpy).toHaveBeenCalledWith({
      creatorFolderId: 22,
      toVolumeId: 2,
      planDigest: 'digest-creator-22',
      confirmSourceOffline: true
    });

    wrapper.unmount();
  });

  it('maps VOLUME_OFFLINE / VOLUME_DISABLED / VOLUME_IDENTITY_BLOCKED in WorkMediaCard', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/image/:id', name: 'image', component: { template: '<div />' } },
        { path: '/:pathMatch(.*)*', component: { template: '<div />' } }
      ]
    });
    await router.push('/');
    vi.spyOn(mediaDiagnostics, 'diagnoseMediaFailure').mockResolvedValueOnce('VOLUME_OFFLINE');

    const wrapper = mount(WorkMediaCard, {
      props: {
        item: {
          imageId: 501,
          position: 1,
          mediaType: 'image',
          filename: '01.jpg',
          relativePath: 'Creator/Set/01.jpg',
          width: 400,
          height: 600,
          fileSize: 1000,
          durationMs: null,
          isAnimated: false,
          thumbnailUrl: '/thumbnails/501.webp',
          previewUrl: '/previews/501.webp',
          originalUrl: '/api/originals/501'
        },
        ordinal: 1,
        postId: 10,
        backgroundPath: '/library'
      },
      global: { plugins: [router] }
    });

    await wrapper.get('img').trigger('error');
    await flushPromises();
    expect(wrapper.get('[data-test="work-media-source-issue"]').text()).toBe('所在存储卷已离线，本地缓存缺失');
    wrapper.unmount();
  });

  it('disables Download Original, Open Original, and Delete in PostViewer when image volume is offline while keeping cached view intact', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/folder/:slug', name: 'folder', component: { template: '<div />' } },
        { path: '/image/:id', name: 'image', component: { template: '<div />' } },
        { path: '/:pathMatch(.*)*', component: { template: '<div />' } }
      ]
    });
    await router.push('/');

    const offlineImage: ImageDetail = {
      id: 901,
      postId: 901,
      folderId: 7,
      folderSlug: 'creator-a',
      folderName: 'Creator A',
      folderPath: 'Creator A',
      folderBreadcrumb: null,
      folderAvatarImageId: null,
      filename: 'offline-01.jpg',
      relativePath: 'Creator A/Set01/offline-01.jpg',
      caption: 'Cached preview caption',
      mediaType: 'image',
      mimeType: 'image/jpeg',
      fileSize: 2048,
      width: 800,
      height: 1200,
      durationMs: null,
      isAnimated: false,
      createdAt: '2026-12-05T00:00:00.000Z',
      exif: null,
      thumbnailUrl: '/thumbnails/901.webp',
      previewUrl: '/previews/901.webp',
      originalUrl: '/api/originals/901',
      postType: 'single',
      nextImageId: null,
      previousImageId: null,
      volume: {
        id: 2,
        displayName: 'Archive Disk B',
        state: 'offline_preserved',
        online: false,
        writable: false
      }
    };

    const wrapper = mount(PostViewer, {
      props: { image: offlineImage, isModal: false },
      global: {
        plugins: [router],
        stubs: { CollectionBookmark: true, Avatar: true }
      }
    });
    await flushPromises();

    expect(wrapper.get('[data-test="post-viewer-volume-notice"]').text()).toContain('Archive Disk B');
    expect(wrapper.get('[data-test="post-viewer-download-disabled"]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-test="post-viewer-open-original-disabled"]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-test="post-viewer-delete-button"]').attributes('disabled')).toBeDefined();
    wrapper.unmount();
  });

  it('gates Trash restore/delete buttons per-item by volume availability while keeping online-volume items operable', async () => {
    vi.spyOn(mediaTrashApi, 'fetchTrashedMedia').mockResolvedValue({
      items: [
        {
          postId: 1,
          mediaId: 11,
          filename: 'offline-media.jpg',
          postTitle: 'Offline Set',
          trashedAt: '2026-12-05T00:00:00Z',
          thumbnailUrl: null,
          volume: { id: 2, displayName: 'Archive Disk B', state: 'offline_preserved', online: false, writable: false }
        },
        {
          postId: 2,
          mediaId: 22,
          filename: 'online-media.jpg',
          postTitle: 'Online Set',
          trashedAt: '2026-12-05T00:00:00Z',
          thumbnailUrl: null,
          volume: { id: 1, displayName: 'Primary Disk A', state: 'online_verified', online: true, writable: true }
        }
      ],
      total: 2,
      page: 1,
      limit: 20,
      hasMore: false
    });

    const mediaWrapper = mount(MediaTrashSection);
    await flushPromises();
    const mediaButtons = mediaWrapper.findAll('button');
    expect(mediaButtons[0]!.attributes('disabled')).toBeDefined();
    expect(mediaButtons[1]!.attributes('disabled')).toBeUndefined();
    expect(mediaWrapper.findAll('[data-test="media-trash-volume-badge"]')).toHaveLength(1);
    mediaWrapper.unmount();

    vi.spyOn(workRemovalApi, 'fetchTrashedWorks').mockResolvedValue({
      items: [
        {
          workId: 101,
          creatorId: 1,
          title: 'Offline Work',
          localCopyCount: 1,
          trashedAt: '2026-12-05T00:00:00Z',
          volume: { id: 2, displayName: 'Archive Disk B', state: 'disabled', online: false, writable: false }
        },
        {
          workId: 102,
          creatorId: 2,
          title: 'Online Work',
          localCopyCount: 1,
          trashedAt: '2026-12-05T00:00:00Z',
          volume: { id: 1, displayName: 'Primary Disk A', state: 'online_verified', online: true, writable: true }
        }
      ],
      pendingOperations: []
    });

    const workWrapper = mount(WorkTrashSection, { global: { stubs: { WorkRemovalDialog: true } } });
    await flushPromises();
    const workLis = workWrapper.findAll('li');
    expect(workLis[0]!.findAll('button').every((b) => b.attributes('disabled') !== undefined)).toBe(true);
    expect(workLis[1]!.findAll('button').every((b) => b.attributes('disabled') === undefined)).toBe(true);
    workWrapper.unmount();

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/folder/:slug', name: 'folder', component: { template: '<div />' } },
        { path: '/:pathMatch(.*)*', component: { template: '<div />' } }
      ]
    });
    await router.push('/trash');
    const trashStore = useTrashStore();
    vi.spyOn(trashStore, 'loadInitial').mockResolvedValue();
    trashStore.$patch({
      initialized: true,
      loading: false,
      items: [
        {
          id: 701,
          postId: 701,
          folderId: 2,
          folderSlug: 'f-offline',
          folderName: 'Offline Folder',
          folderPath: 'Offline Folder',
          folderBreadcrumb: null,
          filename: 'off.jpg',
          caption: null,
          mediaType: 'image',
          width: 100,
          height: 100,
          durationMs: null,
          isAnimated: false,
          createdAt: '2026-12-05T00:00:00Z',
          thumbnailUrl: '/thumbnails/701.webp',
          previewUrl: '/previews/701.webp',
          trashedAt: '2026-12-05T00:00:00Z',
          volume: { id: 2, displayName: 'Archive Disk B', state: 'offline_preserved', online: false, writable: false }
        },
        {
          id: 702,
          postId: 702,
          folderId: 1,
          folderSlug: 'f-online',
          folderName: 'Online Folder',
          folderPath: 'Online Folder',
          folderBreadcrumb: null,
          filename: 'on.jpg',
          caption: null,
          mediaType: 'image',
          width: 100,
          height: 100,
          durationMs: null,
          isAnimated: false,
          createdAt: '2026-12-05T00:00:00Z',
          thumbnailUrl: '/thumbnails/702.webp',
          previewUrl: '/previews/702.webp',
          trashedAt: '2026-12-05T00:00:00Z',
          volume: { id: 1, displayName: 'Primary Disk A', state: 'online_verified', online: true, writable: true }
        }
      ]
    });

    const trashWrapper = mount(TrashView, {
      global: {
        plugins: [router],
        stubs: { WorkTrashSection: true, MediaTrashSection: true, InfiniteLoader: true, ResilientImage: true }
      }
    });
    await flushPromises();
    const checkboxes = trashWrapper.findAll('input[type="checkbox"]');
    expect(checkboxes[0]!.attributes('disabled')).toBeDefined();
    expect(checkboxes[1]!.attributes('disabled')).toBeUndefined();
    expect(trashWrapper.findAll('[data-test="legacy-trash-volume-badge"]')).toHaveLength(1);
    trashWrapper.unmount();
  });

  it('shows #1=A upfront disabled banner in LocalAdmissionWorkspace & locks existing creator volume in LocalAdmissionView', async () => {
    const volumes = [
      {
        id: 1,
        displayName: 'Primary Disk A',
        isPrimary: true,
        isEnabled: true,
        isWritable: true,
        isDefaultIngestTarget: true,
        accessMode: 'read_write' as const,
        state: 'online_verified',
        online: true,
        writable: true,
        stagingConfigured: true,
        canDirectWebIngest: true,
        webIngestDisabledReason: null
      },
      {
        id: 2,
        displayName: 'Archive Disk B',
        isPrimary: false,
        isEnabled: true,
        isWritable: true,
        isDefaultIngestTarget: false,
        accessMode: 'read_write' as const,
        state: 'online_verified',
        online: true,
        writable: true,
        stagingConfigured: false,
        canDirectWebIngest: false,
        webIngestDisabledReason: '当前支持扫描/浏览/手工搬盘，暂不支持网页直连入库（配置同盘暂存目录后启用）'
      }
    ];

    vi.spyOn(admissionApi, 'fetchAdmissionWorkspace').mockImplementation(async (volId?: number) => ({
      waitingRoot: volId === 2 ? '' : 'G:\\WaitingA',
      galleryRoot: volId === 2 ? '' : 'G:\\LibraryA',
      archiveInboxRoot: 'G:\\InboxA',
      defaultIngestVolumeId: 1,
      activeVolumeId: volId ?? 1,
      volumes,
      items: []
    }));
    vi.spyOn(admissionApi, 'fetchAdmissionCollections').mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/local-admission', name: 'local-admission-workspace', component: LocalAdmissionWorkspace },
        { path: '/local-admission/:creatorId', name: 'local-admission', component: LocalAdmissionView }
      ]
    });
    await router.push('/local-admission');
    const wsWrapper = mount(LocalAdmissionWorkspace, { global: { plugins: [router] } });
    await flushPromises();

    expect(wsWrapper.find('[data-test="admission-volume-selector"]').exists()).toBe(true);
    expect(wsWrapper.find('[data-test="admission-volume-disabled-hint"]').exists()).toBe(false);

    // Switch target volume to Vol 2 (no same-disk staging configured) -> exact #1=A hint renders upfront!
    await wsWrapper.get('[data-test="admission-target-volume-select"]').setValue('2');
    await flushPromises();
    expect(wsWrapper.get('[data-test="admission-volume-disabled-hint"]').text()).toBe(
      '当前支持扫描/浏览/手工搬盘，暂不支持网页直连入库（配置同盘暂存目录后启用）'
    );
    wsWrapper.unmount();

    // Single-creator LocalAdmissionView locks existing creator to owning Volume 2 and disables preview upfront
    vi.spyOn(admissionApi, 'fetchAdmissionSettings').mockResolvedValue({
      waitingRoot: 'G:\\WaitingA',
      galleryRoot: 'G:\\LibraryA',
      archiveInboxRoot: 'G:\\InboxA',
      defaultIngestVolumeId: 1,
      volumes
    });
    vi.spyOn(admissionApi, 'fetchAdmissionBatches').mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });
    vi.spyOn(admissionApi, 'fetchAdmissionDirectories').mockResolvedValue({
      root: 'G:\\WaitingA',
      parent: 'CreatorB',
      creator: {
        id: 55,
        name: 'CreatorB',
        owningVolumeId: 2,
        owningVolumeName: 'Archive Disk B',
        owningVolumeCanDirectWebIngest: false,
        owningVolumeDisabledReason: '当前支持扫描/浏览/手工搬盘，暂不支持网页直连入库（配置同盘暂存目录后启用）'
      },
      targetVolumeId: 2,
      items: [{ name: 'Set01', selectable: true, matchedCreatorIds: [], matchesSelectedCreator: false }]
    });

    await router.push('/local-admission/55');
    const viewWrapper = mount(LocalAdmissionView, { global: { plugins: [router] } });
    await flushPromises();
    expect(viewWrapper.get('[data-test="admission-locked-volume"]').text()).toContain('Archive Disk B');
    expect(viewWrapper.get('[data-test="admission-volume-disabled-hint"]').text()).toBe(
      '当前支持扫描/浏览/手工搬盘，暂不支持网页直连入库（配置同盘暂存目录后启用）'
    );
    expect(viewWrapper.get('[data-test="admission-preview"]').attributes('disabled')).toBeDefined();
    viewWrapper.unmount();
  });

  it('displays the real .cosgallery-library-identity.json filename in addForm across zh/en/es and surfaces creator rebind verificationScan & warnings cleanly', async () => {
    const [zhLocale, enLocale, esLocale] = await Promise.all([
      import('../../locales/zh.json'),
      import('../../locales/en.json'),
      import('../../locales/es.json')
    ]);
    for (const locale of [zhLocale.default, enLocale.default, esLocale.default]) {
      expect(locale.storageVolumes.addForm.writeIdentityAnchor).toContain('.cosgallery-library-identity.json');
      expect(locale.storageVolumes.addForm.writeIdentityAnchor).not.toContain('.cosgallery-volume.json');
    }

    const candidate: storageVolumesApi.RebindCandidateItem = {
      kind: 'REBIND_CANDIDATE_CONFIRMED_ABSENT',
      occupationKey: 'movedcreator',
      folderName: 'MovedCreator',
      ownerVolumeId: 1,
      ownerVolumeSlug: 'primary',
      ownerVolumeDisplayName: 'Primary Disk A',
      ownerFolderId: 22,
      ownerFolderPath: 'MovedCreator',
      targetVolumeIds: [2],
      targetVolumeSlugs: ['disk-b'],
      targetVolumeDisplayNames: ['Archive Disk B'],
      message: '已从来源卷移走并出现在目标卷'
    };
    vi.spyOn(storageVolumesApi, 'fetchAdminStorageVolumes').mockResolvedValue(
      makeVolumesResponse({ rebindCandidates: [candidate] })
    );
    vi.spyOn(storageVolumesApi, 'preflightCreatorVolumeRebind').mockResolvedValue({
      canCommit: true,
      requiresSourceOfflineConfirmation: false,
      creatorFolderId: 22,
      creatorFolderPath: 'MovedCreator',
      topLevelDirName: 'MovedCreator',
      canonicalCreatorId: 9,
      fromVolumeId: 1,
      fromVolumeDisplayName: 'Primary Disk A',
      fromVolumeOnline: true,
      toVolumeId: 2,
      toVolumeUuid: 'vol-uuid-2',
      toVolumeDisplayName: 'Archive Disk B',
      planDigest: 'digest-creator-22',
      blockers: [],
      warnings: [],
      summary: {
        affectedFolderCount: 1,
        affectedImageCount: 10,
        sampledImageCount: 10,
        matchedImageCount: 10,
        missingSampleCount: 0,
        sizeMismatchCount: 0,
        mtimeDriftCount: 0,
        mtimePreserved: true,
        affectedLocalCreatorFolderCount: 1,
        affectedLocalWorkCount: 1,
        activeWorkTrashCount: 0,
        activeMediaTrashCount: 0
      }
    });
    vi.spyOn(useAppStore(), 'fetchStats').mockResolvedValue();

    const baseCommitResult: storageVolumesApi.CreatorVolumeRebindCommitResponse = {
      ok: true,
      eventId: 10,
      creatorFolderId: 22,
      creatorFolderPath: 'MovedCreator',
      fromVolumeId: 1,
      toVolumeId: 2,
      planDigest: 'digest-creator-22',
      mtimePreserved: true,
      updatedCounts: {
        folders: 1,
        folderScanStateCleared: 1,
        imagesAbsolutePathUpdated: 10,
        localCreatorFolders: 1,
        localWorks: 1,
        workRemovalPaths: 0,
        localFulfillments: 0,
        mediaFulfillmentAdjustments: 0
      },
      warnings: []
    };

    const commitSpy = vi.spyOn(storageVolumesApi, 'commitCreatorVolumeRebind');
    const wrapper = mount(StorageVolumesPanel);
    await flushPromises();

    // Add form displays the real anchor filename
    await wrapper.get('[data-test="storage-volumes-add-toggle"]').trigger('click');
    expect(wrapper.get('[data-test="storage-volume-add-form"]').text()).toContain('.cosgallery-library-identity.json');
    expect(wrapper.get('[data-test="storage-volume-add-form"]').text()).not.toContain('.cosgallery-volume.json');

    const runRebindWithResponse = async (response: storageVolumesApi.CreatorVolumeRebindCommitResponse) => {
      commitSpy.mockResolvedValueOnce(response);
      await wrapper.get('[data-test="rebind-creator-candidate-22"]').trigger('click');
      await wrapper.get('[data-test="creator-rebind-preflight-button"]').trigger('click');
      await flushPromises();
      await wrapper.get('[data-test="creator-rebind-commit-button"]').trigger('click');
      await flushPromises();
    };

    // Case 1: Clean completed verification scan -> concise success notice, no error
    await runRebindWithResponse({
      ...baseCommitResult,
      verificationScan: {
        triggered: true,
        status: 'completed',
        scanRunId: 88,
        discoveryTrusted: true,
        message: null
      },
      warnings: []
    });
    expect(wrapper.find('[data-test="storage-volumes-error"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="storage-volumes-notice"]').text()).toContain('MovedCreator');
    expect(wrapper.get('[data-test="storage-volumes-notice"]').text()).toContain('后置定向验证扫描已通过');

    // Case 2: Failed / blocked / completed_with_errors verification scan -> prominent error alert, never swallowed
    for (const status of ['failed', 'blocked', 'completed_with_errors'] as const) {
      await runRebindWithResponse({
        ...baseCommitResult,
        verificationScan: {
          triggered: true,
          status,
          scanRunId: 91,
          discoveryTrusted: false,
          message: `扫描诊断细节(${status})`
        },
        warnings: [`重绑事务已提交，但后置定向验证扫描存在状态 ${status}`]
      });
      expect(wrapper.find('[data-test="storage-volumes-notice"]').exists()).toBe(false);
      const alertText = wrapper.get('[data-test="storage-volumes-error"]').text();
      expect(alertText).toContain('MovedCreator');
      expect(alertText).toContain(status);
      expect(alertText).toContain(`扫描诊断细节(${status})`);
    }

    // Case 3: Completed scan with non-empty warnings (e.g. mtime drift) -> surfaced in notice
    await runRebindWithResponse({
      ...baseCommitResult,
      mtimePreserved: false,
      verificationScan: {
        triggered: true,
        status: 'completed',
        scanRunId: 92,
        discoveryTrusted: true,
        message: null
      },
      warnings: ['检测到 3/10 个抽样文件存在跨文件系统时间戳漂移']
    });
    expect(wrapper.find('[data-test="storage-volumes-error"]').exists()).toBe(false);
    const noticeText = wrapper.get('[data-test="storage-volumes-notice"]').text();
    expect(noticeText).toContain('MovedCreator');
    expect(noticeText).toContain('检测到 3/10 个抽样文件存在跨文件系统时间戳漂移');

    wrapper.unmount();
  });

  it('renders formatted capacity, low-space warning, null fallback, and dual readiness split without false yellow warnings', async () => {
    const volHealthy = makeVolume({
      id: 1,
      freeBytes: 1.5 * 1024 ** 4,
      totalBytes: 4 * 1024 ** 4,
      localAdmissionReady: true,
      stage3ArchiveReady: true,
      waitingRootLabel: 'G:\\…\\WaitingA',
      processingRootLabel: 'G:\\…\\ProcessingA'
    });
    const volLocalOnlyLowSpace = makeVolume({
      id: 2,
      volumeUuid: 'vol-uuid-2',
      slug: 'disk-b',
      displayName: 'Secondary Local-Ready Disk',
      rootLabel: 'Z:\\…\\LibraryB',
      isPrimary: false,
      isDefaultIngestTarget: false,
      waitingRootConfigured: true,
      waitingRootLabel: 'Z:\\…\\WaitingB',
      processingRootConfigured: false,
      processingRootLabel: null,
      freeBytes: 40 * 1024 ** 3, // < 50 GiB -> low space warning
      totalBytes: 2 * 1024 ** 4,
      localAdmissionReady: true,
      stage3ArchiveReady: false,
      stagingConfigured: false,
      canDirectWebIngest: true,
      webIngestDisabledReason: null
    });
    const volOffline = makeVolume({
      id: 3,
      volumeUuid: 'vol-uuid-3',
      slug: 'disk-c',
      displayName: 'Offline Cold Disk',
      rootLabel: 'Y:\\…\\LibraryC',
      isPrimary: false,
      isDefaultIngestTarget: false,
      online: false,
      offlinePreserved: true,
      state: 'offline_preserved',
      waitingRootConfigured: false,
      waitingRootLabel: null,
      processingRootConfigured: false,
      processingRootLabel: null,
      freeBytes: null,
      totalBytes: null,
      localAdmissionReady: false,
      stage3ArchiveReady: false,
      stagingConfigured: false,
      canDirectWebIngest: false,
      webIngestDisabledReason: '目标存储卷当前离线，暂不支持入库。'
    });

    vi.spyOn(storageVolumesApi, 'fetchAdminStorageVolumes').mockResolvedValue(
      makeVolumesResponse({ volumes: [volHealthy, volLocalOnlyLowSpace, volOffline] })
    );

    const wrapper = mount(StorageVolumesPanel);
    await flushPromises();

    // Healthy primary volume: formatted TiB capacity, no low-space badge, local-admission ready + redacted processing root label (no retired Stage 3 badge)
    expect(wrapper.get('[data-test="volume-capacity-1"]').text()).toContain('可用 1.50 TiB / 共 4.00 TiB（已用 63%）');
    expect(wrapper.find('[data-test="volume-low-space-1"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="volume-local-admission-ready-1"]').text()).toContain('就绪');
    expect(wrapper.get('[data-test="volume-local-admission-ready-1"]').text()).toContain('G:\\…\\WaitingA');
    expect(wrapper.get('[data-test="volume-processing-root-1"]').text()).toContain('G:\\…\\ProcessingA');
    expect(wrapper.find('[data-test="volume-stage3-ready-1"]').exists()).toBe(false);

    // Secondary volume with waitingRootPath only (localAdmissionReady=true, processingRootConfigured=false):
    // must NOT show yellow no-staging warning or retired Stage 3 badge/hint; shows gentle low-space badge
    expect(wrapper.get('[data-test="volume-capacity-2"]').text()).toContain('可用 40.0 GiB / 共 2.00 TiB（已用 98%）');
    expect(wrapper.find('[data-test="volume-low-space-2"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="volume-local-admission-ready-2"]').text()).toContain('就绪');
    expect(wrapper.get('[data-test="volume-local-admission-ready-2"]').text()).toContain('Z:\\…\\WaitingB');
    expect(wrapper.find('[data-test="volume-processing-root-2"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="volume-stage3-ready-2"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="storage-volume-no-staging-hint-2"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="storage-volume-stage3-hint-2"]').exists()).toBe(false);

    // Offline volume with null capacity degrades safely to "—" and no low-space badge
    expect(wrapper.get('[data-test="volume-capacity-3"]').text()).toContain('—');
    expect(wrapper.find('[data-test="volume-low-space-3"]').exists()).toBe(false);

    wrapper.unmount();
  });

  it('opens VolumeEditModal without prefilling redacted path labels, omits blank paths, and sends explicit null when cleared', async () => {
    const overview = makeVolumesResponse();
    const fetchSpy = vi.spyOn(storageVolumesApi, 'fetchAdminStorageVolumes').mockResolvedValue(overview);
    const updateSpy = vi.spyOn(storageVolumesApi, 'updateStorageVolume').mockImplementation(async (id, patch) => ({
      ok: true,
      volume: makeVolume({ id, displayName: patch.displayName ?? 'Primary Disk A', accessMode: patch.accessMode ?? 'read_write' })
    }));
    const statsSpy = vi.spyOn(useAppStore(), 'fetchStats').mockResolvedValue();

    const wrapper = mount(StorageVolumesPanel);
    await flushPromises();

    // Open Edit modal for Volume 1 (which has redacted waitingRootLabel & processingRootLabel)
    await wrapper.get('[data-test="volume-edit-1"]').trigger('click');
    const modal = wrapper.get('[data-test="volume-edit-modal"]');

    // CRITICAL security invariant: redacted labels shown as read-only text, NEVER prefilled into inputs
    expect(modal.get('[data-test="edit-volume-waiting-current"]').text()).toContain('G:\\…\\WaitingA');
    expect(modal.get('[data-test="edit-volume-processing-current"]').text()).toContain('G:\\…\\ProcessingA');
    expect((modal.get('[data-test="edit-volume-waiting-root"]').element as HTMLInputElement).value).toBe('');
    expect((modal.get('[data-test="edit-volume-processing-root"]').element as HTMLInputElement).value).toBe('');
    expect(modal.get('[data-test="edit-volume-submit"]').attributes('disabled')).toBeDefined();

    // 1) Update only displayName & accessMode while leaving path inputs blank -> PATCH omits waitingRootPath/processingRootPath
    await modal.get('[data-test="edit-volume-name"]').setValue('Renamed Primary');
    await modal.get('[data-test="edit-volume-access-mode"]').setValue('read_only_archive');
    expect(modal.get('[data-test="edit-volume-submit"]').attributes('disabled')).toBeUndefined();
    await modal.get('form').trigger('submit');
    await flushPromises();

    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith(1, {
      displayName: 'Renamed Primary',
      accessMode: 'read_only_archive'
    });
    expect(wrapper.find('[data-test="volume-edit-modal"]').exists()).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(statsSpy).toHaveBeenCalledWith({ background: true });
    expect(wrapper.emitted('changed')).toHaveLength(1);
    expect(wrapper.get('[data-test="storage-volumes-notice"]').text()).toContain('Renamed Primary');

    // 2) Reopen Edit modal -> explicitly clear waitingRootPath & set new processingRootPath
    await wrapper.get('[data-test="volume-edit-1"]').trigger('click');
    const modal2 = wrapper.get('[data-test="volume-edit-modal"]');
    await modal2.get('[data-test="edit-volume-clear-waiting"]').setValue(true);
    expect(modal2.get('[data-test="edit-volume-waiting-root"]').attributes('disabled')).toBeDefined();
    await modal2.get('[data-test="edit-volume-processing-root"]').setValue('G:\\NewProcessingA');
    await modal2.get('form').trigger('submit');
    await flushPromises();

    expect(updateSpy).toHaveBeenLastCalledWith(1, {
      waitingRootPath: null,
      processingRootPath: 'G:\\NewProcessingA'
    });
    expect(wrapper.emitted('changed')).toHaveLength(2);

    wrapper.unmount();
  });

  it('R28-03: shows primary unready local-admission warning, suppresses duplicate warning on offline/blocked volumes, and omits retired Stage 3 hint', async () => {
    const volPrimaryDeletedWaiting = makeVolume({
      id: 1,
      isPrimary: true,
      online: true,
      blocked: false,
      localAdmissionReady: false,
      stage3ArchiveReady: false,
      canDirectWebIngest: false,
      webIngestDisabledReason: '等待区目录不存在或无法访问',
      stage3DisabledReason: '暂存处理区目录不在同一物理磁盘'
    });
    const volOfflineNoDup = makeVolume({
      id: 2,
      volumeUuid: 'vol-uuid-2',
      slug: 'offline-b',
      displayName: 'Offline Disk B',
      isPrimary: false,
      isDefaultIngestTarget: false,
      online: false,
      offlinePreserved: true,
      state: 'offline_preserved',
      sanitizedReason: 'Volume root is offline.',
      localAdmissionReady: false,
      stage3ArchiveReady: false,
      canDirectWebIngest: false,
      webIngestDisabledReason: '目标存储卷当前离线，暂不支持入库。',
      stage3DisabledReason: '目标存储卷当前离线，暂不支持入库。'
    });

    vi.spyOn(storageVolumesApi, 'fetchAdminStorageVolumes').mockResolvedValue(
      makeVolumesResponse({ volumes: [volPrimaryDeletedWaiting, volOfflineNoDup] })
    );

    const wrapper = mount(StorageVolumesPanel);
    await flushPromises();

    // Primary volume unready local-admission hint MUST appear; retired Stage 3 hint must not
    expect(wrapper.get('[data-test="storage-volume-no-staging-hint-1"]').text()).toContain('等待区目录不存在或无法访问');
    expect(wrapper.find('[data-test="storage-volume-stage3-hint-1"]').exists()).toBe(false);

    // Offline secondary volume shows sanitizedReason only, NOT duplicate yellow no-staging banner
    expect(wrapper.find('[data-test="storage-volume-no-staging-hint-2"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="storage-volume-stage3-hint-2"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="storage-volume-card-2"]').text()).toContain('Volume root is offline.');

    wrapper.unmount();
  });

  it('Governance Stage 1 (G02 + G06): sends 3 roots in single-tx preflight+commit without calling updateStorageVolume, supports pending-deletion recovery opt-in, and surfaces unresolved deletionRecovery warnings', async () => {
    const vol1 = makeVolume({ id: 1, isPrimary: true });
    vi.spyOn(storageVolumesApi, 'fetchAdminStorageVolumes').mockResolvedValue(
      makeVolumesResponse({ volumes: [vol1] })
    );
    const updateSpy = vi.spyOn(storageVolumesApi, 'updateStorageVolume');
    const preflightSpy = vi
      .spyOn(storageVolumesApi, 'preflightVolumeRebind')
      .mockResolvedValueOnce({
        canCommit: false,
        volumeId: 1,
        volumeUuid: 'vol-uuid-1',
        volumeSlug: 'primary',
        volumeDisplayName: 'Primary Disk',
        isPrimary: true,
        oldRootLabel: 'G:\\…\\LibraryA',
        newRootLabel: 'H:\\…\\LibraryA',
        nextWaitingRootLabel: 'H:\\…\\WaitingA',
        nextProcessingRootLabel: 'H:\\…\\ProcessingA',
        proofLevel: 'A_ANCHOR_EXACT',
        planDigest: 'digest-blocked',
        blockers: [{ code: 'DELETE_QUARANTINE_JOURNALS_PRESENT', message: '存在未清理的删除恢复日志' }],
        warnings: [],
        canRetryWithPendingDeletionRecovery: true,
        summary: {
          indexedFolders: 5,
          indexedImages: 100,
          checkedImageCount: 100,
          matchedImageCount: 99,
          mtimeDriftCount: 0,
          sizeMismatchCount: 0,
          missingFileCount: 1,
          anchorFolderTotal: 1,
          anchorFolderMatched: 1,
          affectedLocalCreatorFolders: 1,
          affectedLocalWorks: 2,
          affectedWorkRemovalPaths: 0,
          envGalleryRootDiffers: false
        }
      })
      .mockResolvedValueOnce({
        canCommit: true,
        volumeId: 1,
        volumeUuid: 'vol-uuid-1',
        volumeSlug: 'primary',
        volumeDisplayName: 'Primary Disk',
        isPrimary: true,
        oldRootLabel: 'G:\\…\\LibraryA',
        newRootLabel: 'H:\\…\\LibraryA',
        nextWaitingRootLabel: 'H:\\…\\WaitingA',
        nextProcessingRootLabel: 'H:\\…\\ProcessingA',
        proofLevel: 'A_ANCHOR_EXACT',
        planDigest: 'digest-3root-recovery',
        blockers: [],
        warnings: ['已启用离线换盘符删除恢复重绑'],
        summary: {
          indexedFolders: 5,
          indexedImages: 100,
          checkedImageCount: 100,
          matchedImageCount: 99,
          mtimeDriftCount: 0,
          sizeMismatchCount: 0,
          missingFileCount: 1,
          anchorFolderTotal: 1,
          anchorFolderMatched: 1,
          affectedLocalCreatorFolders: 1,
          affectedLocalWorks: 2,
          affectedWorkRemovalPaths: 0,
          envGalleryRootDiffers: false
        }
      });
    const commitSpy = vi.spyOn(storageVolumesApi, 'commitVolumeRebind').mockResolvedValue({
      ok: true,
      volumeId: 1,
      volumeUuid: 'vol-uuid-1',
      oldRootLabel: 'G:\\…\\LibraryA',
      newRootLabel: 'H:\\…\\LibraryA',
      nextWaitingRootLabel: 'H:\\…\\WaitingA',
      nextProcessingRootLabel: 'H:\\…\\ProcessingA',
      planDigest: 'digest-3root-recovery',
      proofLevel: 'A_ANCHOR_EXACT',
      updatedCounts: {
        images: 0,
        localCreatorFolders: 1,
        localWorks: 2,
        workRemovalPaths: 0,
        localFulfillments: 0,
        mediaFulfillmentAdjustments: 0
      },
      deletionRecovery: {
        volumeId: 1,
        hasUnresolvedFailures: true,
        hasIndeterminateFailure: false,
        hasUnresolvedRestoreWithMissingOriginals: true,
        unresolvedOperationIds: ['op-pending-1'],
        failureMessages: ['待人工核对缺失原件']
      },
      warnings: []
    });
    vi.spyOn(useAppStore(), 'fetchStats').mockResolvedValue();

    const wrapper = mount(StorageVolumesPanel);
    await flushPromises();

    await wrapper.get('[data-test="volume-rebind-1"]').trigger('click');
    await wrapper.get('[data-test="rebind-next-root-input"]').setValue('H:\\LibraryA');
    await wrapper.get('[data-test="rebind-next-waiting-input"]').setValue('H:\\WaitingA');
    await wrapper.get('[data-test="rebind-next-processing-input"]').setValue('H:\\ProcessingA');
    await wrapper.get('[data-test="volume-rebind-preflight-button"]').trigger('click');
    await flushPromises();

    expect(preflightSpy).toHaveBeenNthCalledWith(1, 1, {
      newRootPath: 'H:\\LibraryA',
      waitingRootPath: 'H:\\WaitingA',
      processingRootPath: 'H:\\ProcessingA'
    });
    expect(wrapper.get('[data-test="volume-rebind-commit-button"]').attributes('disabled')).toBeDefined();

    // Tick pending-deletion recovery checkbox and re-run preflight!
    await wrapper.get('[data-test="rebind-allow-pending-recovery-checkbox"]').setValue(true);
    await wrapper.get('[data-test="volume-rebind-preflight-button"]').trigger('click');
    await flushPromises();
    expect(preflightSpy).toHaveBeenNthCalledWith(2, 1, {
      newRootPath: 'H:\\LibraryA',
      waitingRootPath: 'H:\\WaitingA',
      processingRootPath: 'H:\\ProcessingA',
      allowPendingDeletionRecovery: true
    });

    await wrapper.get('[data-test="volume-rebind-commit-button"]').trigger('click');
    await flushPromises();

    // G06: Single-transaction commit sends all 3 roots together, ZERO updateStorageVolume calls!
    expect(commitSpy).toHaveBeenCalledWith(1, {
      newRootPath: 'H:\\LibraryA',
      waitingRootPath: 'H:\\WaitingA',
      processingRootPath: 'H:\\ProcessingA',
      allowPendingDeletionRecovery: true,
      planDigest: 'digest-3root-recovery'
    });
    expect(updateSpy).not.toHaveBeenCalled();

    // G02: Unresolved deletionRecovery report is prominently surfaced in StorageVolumesPanel error banner!
    expect(wrapper.get('[data-test="storage-volumes-error"]').text()).toContain('待人工核对缺失原件');
    wrapper.unmount();
  });
});
