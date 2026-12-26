<template>
  <section
    v-if="image"
    :class="[
      'viewer relative',
      {
        'viewer--modal': isModal,
        'viewer--work': isWorkContext,
        'viewer--details-docked': isModal && !isModalSidebarCollapsible && isSidebarExpanded,
      },
    ]"
    :style="mediaShellStyle"
    @wheel="handleWheel"
  >
    <button
      v-if="isModal"
      class="viewer__overlay-button viewer__modal-close"
      type="button"
      :aria-label="t('post.viewer.close')"
      :title="t('post.viewer.close')"
      @click="$emit('close')"
    >
      <svg class="viewer__modal-close-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path
          d="m4.5 4.5 15 15M19.5 4.5l-15 15"
          fill="none"
          stroke="currentColor"
          stroke-linecap="round"
          stroke-width="1.8"
        />
      </svg>
    </button>

    <!-- Previous nav -->
    <RouterLink
      v-if="previousNavigationImageId"
      class="viewer__navigation viewer__navigation--previous"
      :class="isModal ? 'viewer__navigation--modal' : 'viewer__navigation--page'"
      :to="{
        name: 'image',
        params: { id: String(previousNavigationImageId) },
        query: navigationQuery,
      }"
      :aria-label="t('post.viewer.previous')"
    >
      <svg class="viewer__navigation-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path
          d="m14.5 5.5-6.5 6.5 6.5 6.5"
          fill="none"
          stroke="currentColor"
          stroke-linecap="round"
          stroke-linejoin="round"
          stroke-width="1.5"
        />
      </svg>
    </RouterLink>

    <div :class="isModal ? 'viewer__right-controls' : 'contents'">
      <!-- Next nav -->
      <RouterLink
        v-if="nextNavigationImageId"
        class="viewer__navigation viewer__navigation--next"
        :class="isModal ? 'viewer__navigation--modal' : 'viewer__navigation--page'"
        :to="{
          name: 'image',
          params: { id: String(nextNavigationImageId) },
          query: navigationQuery,
        }"
        :aria-label="t('post.viewer.next')"
      >
        <svg class="viewer__navigation-icon" viewBox="0 0 24 24" aria-hidden="true">
          <path
            d="m9.5 5.5 6.5 6.5-6.5 6.5"
            fill="none"
            stroke="currentColor"
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="1.5"
          />
        </svg>
      </RouterLink>
      <button
        v-if="isModal"
        ref="sidebarToggleElement"
        class="viewer__overlay-button viewer__sidebar-toggle"
        type="button"
        :aria-expanded="isSidebarExpanded"
        :aria-label="
          isSidebarExpanded ? t('post.viewer.hideDetails') : t('post.viewer.showDetails')
        "
        :title="
          isSidebarExpanded ? t('post.viewer.hideDetails') : t('post.viewer.showDetails')
        "
        @click="toggleSidebar"
      >
        <svg class="viewer__sidebar-toggle-icon" viewBox="0 0 24 24" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="2" fill="none" stroke="currentColor" stroke-width="1.7" />
          <path d="M15 4v16" fill="none" stroke="currentColor" stroke-width="1.7" />
        </svg>
      </button>
    </div>

    <!-- Card -->
    <div
      ref="cardWrapperElement"
      :class="[
        'viewer__card-wrapper',
        {
          card: !isModal,
          'viewer__card-wrapper--modal': isModal,
          'viewer__card-wrapper--carousel': isStandardCarousel,
        },
      ]"
    >
      <!-- Media -->
      <div
        :class="[
          'viewer__media',
          {
            'viewer__media--modal': isModal,
            'viewer__media--page': !isModal,
            'viewer__media--swipe-enabled': isModal || isWorkContext,
            'viewer__media--carousel': isStandardCarousel,
          },
        ]"
        @pointercancel="handleMediaPointercancel"
        @pointerdown="handleMediaPointerdown"
        @pointermove="handleMediaPointermove"
        @pointerup="handleMediaPointerup"
      >
        <CarouselMediaStage
          v-if="usesMediaStage && isWorkContext"
          v-model="carouselIndex"
          class="viewer__media-shell"
          :items="orderedItems"
          :follow-active-aspect-ratio="true"
          :style="{ '--work-media-ratio': Math.max(activeMediaWidth, 1) / Math.max(activeMediaHeight, 1) }"
          prefer-preview
          native-video-playback
          :retry-while="appStore.isScanning"
          loading="eager"
          :muted="appStore.videoMuted"
          autoplay
        />
        <div
          v-else-if="isStandardCarousel"
          class="viewer__media-shell viewer__media-shell--carousel"
        >
          <CarouselMediaStage
            v-model="carouselIndex"
            :items="orderedItems"
            fit-container
            prefer-preview
            native-video-playback
            :retry-while="appStore.isScanning"
            loading="eager"
            :muted="appStore.videoMuted"
            autoplay
          />
        </div>
        <template v-else-if="image.mediaType === 'video'">
          <div
            class="viewer__media-shell viewer__media-shell--video viewer__media-shell--video-interactive"
            :aria-label="t('post.viewer.togglePlayback')"
            role="button"
            tabindex="0"
            @click="handleVideoSurfaceClick"
            @keydown="handleVideoSurfaceKeydown"
          >
            <media-player
              v-if="vidstackReady"
              ref="playerElement"
              class="viewer__player"
              :src.prop="videoSource"
              :title.prop="image.filename"
              :fullscreenOrientation.prop="'none'"
              :playsInline.prop="true"
              :muted.prop="appStore.videoMuted"
              :storage.prop="videoMuteStorage"
              :loop.prop="true"
              load="eager"
              preload="metadata"
              @error="handleViewerVideoError"
              @media-mute-request="appStore.setVideoMuted(true)"
              @media-unmute-request="appStore.setVideoMuted(false)"
              @media-volume-change-request="appStore.setVideoMuted($event.detail === 0)"
              >
                <media-provider :loaders.prop="viewerVideoLoaders" />
              <media-poster
                class="viewer__player-poster"
                :src.prop="image.thumbnailUrl"
                :alt.prop="image.filename"
              />
              <VideoProgressFooter
                variant="viewer"
                :time-label="videoTimeLabel"
                :storyboard="viewerStoryboard"
                data-swipe-ignore="true"
                @scrub-intent="triggerViewerStoryboardNow"
              >
                <template #leading>
                  <div class="viewer__player-controls-group">
                    <media-play-button
                      class="viewer__player-control"
                      :aria-label="t('post.viewer.togglePlayback')"
                    >
                      <span
                        class="viewer__player-control-icon viewer__player-play-icon viewer__player-play-icon--play i-fluent-play-16-filled"
                        aria-hidden="true"
                      />
                      <span
                        class="viewer__player-control-icon viewer__player-play-icon viewer__player-play-icon--pause i-fluent-pause-16-filled"
                        aria-hidden="true"
                      />
                    </media-play-button>
                  </div>
                </template>
                <template #trailing>
                  <div class="viewer__player-controls-group">
                    <media-mute-button
                      class="viewer__player-control"
                      :aria-label="t('post.viewer.toggleSound')"
                    >
                      <span
                        class="viewer__player-control-icon viewer__player-mute-icon viewer__player-mute-icon--on i-fluent-speaker-2-16-regular"
                        aria-hidden="true"
                      />
                      <span
                        class="viewer__player-control-icon viewer__player-mute-icon viewer__player-mute-icon--off i-fluent-speaker-mute-16-regular"
                        aria-hidden="true"
                      />
                    </media-mute-button>
                    <button
                      v-if="showHdButton"
                      class="viewer__player-control"
                      :class="{ 'viewer__player-control--active': isPlayingHd }"
                      type="button"
                      :aria-label="
                        isPlayingHd
                          ? t('post.viewer.switchToPreviewQuality')
                          : t('post.viewer.switchToHdOriginal')
                      "
                      :aria-pressed="isPlayingHd"
                      :title="isPlayingHd ? t('post.viewer.previewQuality') : t('post.viewer.hdOriginal')"
                      @click.stop="toggleHdSource"
                    >
                      <span
                        class="viewer__player-control-icon"
                        :class="
                          isPlayingHd
                            ? 'i-fluent-hd-16-filled'
                            : 'i-fluent-hd-16-regular'
                        "
                        aria-hidden="true"
                      />
                    </button>
                    <media-fullscreen-button
                      class="viewer__player-control"
                      :aria-label="t('post.viewer.toggleFullscreen')"
                      target="media"
                    >
                      <span
                        class="viewer__player-control-icon viewer__player-fullscreen-icon viewer__player-fullscreen-icon--enter i-fluent-full-screen-maximize-16-regular"
                        aria-hidden="true"
                      />
                      <span
                        class="viewer__player-control-icon viewer__player-fullscreen-icon viewer__player-fullscreen-icon--exit i-fluent-full-screen-minimize-16-regular"
                        aria-hidden="true"
                      />
                    </media-fullscreen-button>
                  </div>
                </template>
              </VideoProgressFooter>
            </media-player>
            <ResilientImage
              v-else
              class="viewer__media-image"
              :src="image.thumbnailUrl"
              :alt="image.filename"
              :width="image.width"
              :height="image.height"
              loading="eager"
              :retry-while="appStore.isScanning"
            />
            <LocalVideoFeedback
              v-if="vidstackReady"
              :poster="image.thumbnailUrl"
              :has-frame="hasViewerVideoFrame"
              :pending="false"
              :failed="isViewerVideoFailed"
              cover-fit="contain"
              :spinner-delay="220"
              @retry="retryViewerVideoPlayback"
            />
            <div
              v-if="showVideoPausedIndicator && !isViewerVideoFailed"
              class="viewer__pause-indicator"
              aria-hidden="true"
            >
              <span class="viewer__pause-icon i-fluent-play-20-filled" />
            </div>
          </div>
        </template>
        <div
          v-else
          class="viewer__media-shell viewer__media-shell--image"
        >
          <ResilientImage
            class="viewer__media-image"
            :src="image.previewUrl"
            :fallback-src="image.originalUrl"
            :alt="image.filename"
            :width="image.width"
            :height="image.height"
            loading="eager"
            :retry-while="appStore.isScanning"
          />
        </div>
      </div>

      <button
        v-if="isModalSidebarOverlayVisible"
        class="viewer__drawer-backdrop"
        type="button"
        :aria-label="t('post.viewer.hideDetails')"
        @click="handleSidebarBackdropClick"
      />

      <!-- Sidebar -->
      <aside
        ref="sidebarElement"
        :class="[
          'viewer__sidebar',
          {
            'viewer__sidebar--modal': isModal,
            'viewer__sidebar--drawer': isModalSidebarCollapsible,
            'viewer__sidebar--drawer-open':
              isModalSidebarCollapsible && isSidebarExpanded,
            'viewer__sidebar--hidden': isModal && !isModalSidebarCollapsible && !isSidebarExpanded,
            'viewer__sidebar--dragging': isSidebarSheetDragging,
          },
        ]"
        :style="sidebarSheetStyle"
        :aria-hidden="isModal && !isSidebarExpanded"
        :inert="isModal && !isSidebarExpanded"
        @pointercancel="handleSidebarSheetPointercancel"
        @pointerdown="handleSidebarSheetPointerdown"
        @pointermove="handleSidebarSheetPointermove"
        @pointerup="handleSidebarSheetPointerup"
      >
        <div
          v-if="isModalSidebarCollapsible"
          class="viewer__sidebar-handle"
          aria-hidden="true"
        />

        <!-- Header -->
        <div
          class="viewer__sidebar-header flex items-center justify-between gap-4 border-b border-border px-5 pt-[1.1rem] pb-4"
        >
          <RouterLink
            class="viewer__sidebar-folder-link flex items-center gap-[0.85rem] min-w-0"
            :to="folderReadingRoute(image.folderSlug)"
            :aria-label="t('post.viewer.openFolder')"
          >
            <Avatar
              class="h-[2.65rem] w-[2.65rem]"
              :name="displayFolderTitle"
              :src="folderAvatar"
            />
            <div class="viewer__sidebar-folder-meta min-w-0">
              <h2 class="viewer__sidebar-title m-0 text-[0.9rem] font-semibold truncate">
                {{ displayFolderTitle }}
              </h2>
              <p class="viewer__sidebar-breadcrumb m-0 text-muted truncate">
                {{ folderBreadcrumbLabel }}
              </p>
            </div>
          </RouterLink>
          <span class="viewer__sidebar-date text-muted text-[0.78rem] whitespace-nowrap">{{
            formattedDate
          }}</span>
        </div>

        <!-- Description -->
        <div class="viewer__sidebar-summary grid gap-[0.3rem] px-5 pt-[1.1rem]">
          <div class="flex items-start gap-[0.35rem]">
            <p class="viewer__sidebar-caption m-0 text-text">
              <strong class="mr-[0.35rem]">{{ displayFolderTitle }}</strong>
              {{ caption }}
            </p>
            <button
              v-if="authStore.canManageLibrary"
              class="inline-flex items-center justify-center mt-[0.05rem] w-6 h-6 p-0 border-0 rounded-full bg-transparent text-muted cursor-pointer transition-colors hover:text-text"
              type="button"
              :aria-label="t('post.viewer.editCaption')"
              :title="t('post.viewer.editCaption')"
              @click="openCaptionEditor"
            >
              <span class="i-fluent-edit-16-regular w-4 h-4" aria-hidden="true" />
            </button>
          </div>
          <p class="viewer__sidebar-path mt-3 text-muted">
            <span class="viewer__sidebar-path-label">{{ t('workGallery.filename') }}</span>
            <span class="viewer__sidebar-filename">{{ activeMediaFilename }}</span>
          </p>
          <p class="viewer__sidebar-path mt-3 text-muted">
            <span class="viewer__sidebar-path-label">{{ t('post.viewer.folderPath') }}</span>
            <span class="viewer__sidebar-path-value">{{ activeMediaRelativePath }}</span>
          </p>
          <p
            v-if="volumeNoticeText"
            class="m-0 mt-2 rounded-[0.7rem] border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-2.5 py-1.5 text-[0.78rem] text-[var(--status-warning-strong)]"
            role="status"
            data-test="post-viewer-volume-notice"
          >
            {{ volumeNoticeText }}
          </p>
          <div
            v-if="(image.workTags && image.workTags.length > 0) || (authStore.canManageLibrary && image.resolvedCreatorId && image.resolvedWorkId)"
            class="viewer__work-tags mt-3"
            data-test="post-viewer-work-tags"
          >
            <div v-if="image.workTags && image.workTags.length > 0" class="flex flex-wrap gap-1.5">
              <RouterLink
                v-for="tag in image.workTags"
                :key="tag.id"
                class="viewer__work-tag-chip"
                :class="`viewer__work-tag-chip--${tag.namespace}`"
                :to="{ path: '/explore', query: { tags: tag.slug } }"
                data-test="post-viewer-work-tag"
              >
                <span class="viewer__work-tag-ns">{{ t(`workTags.namespaces.${tag.namespace}`) }}</span>
                <span>{{ tag.displayName }}</span>
              </RouterLink>
            </div>
            <RouterLink
              v-if="authStore.canManageLibrary && image.resolvedCreatorId && image.resolvedWorkId"
              class="viewer__work-tag-manage"
              :to="canonicalWorkGalleryRoute(image.resolvedCreatorId, image.id)"
              data-test="post-viewer-manage-tags"
            >
              {{ t('workTags.manageOnWorkPage') }} ↗
            </RouterLink>
          </div>
        </div>

        <!-- Quick stats -->
        <dl class="viewer__sidebar-stats m-0 px-5 pt-[0.9rem]">
          <div class="viewer__sidebar-stat">
            <dt class="viewer__sidebar-stat-label">
              {{ t('post.viewer.stats.dimensions') }}
            </dt>
            <dd class="viewer__sidebar-stat-value m-0 text-[0.96rem] font-semibold">
              {{ activeMediaWidth }} × {{ activeMediaHeight }}
            </dd>
          </div>
          <div class="viewer__sidebar-stat">
            <dt class="viewer__sidebar-stat-label">
              {{ t('post.viewer.stats.type') }}
            </dt>
            <dd class="viewer__sidebar-stat-value m-0 text-[0.96rem] font-semibold">
              {{ mediaTypeLabel }}
            </dd>
          </div>
          <div
            v-if="activeMediaDurationMs"
            class="viewer__sidebar-stat"
          >
            <dt class="viewer__sidebar-stat-label">
              {{ t('post.viewer.stats.duration') }}
            </dt>
            <dd class="viewer__sidebar-stat-value m-0 text-[0.96rem] font-semibold">
              {{ formattedDuration }}
            </dd>
          </div>
          <div class="viewer__sidebar-stat">
            <dt class="viewer__sidebar-stat-label">
              {{ t('post.viewer.stats.size') }}
            </dt>
            <dd class="viewer__sidebar-stat-value m-0 text-[0.96rem] font-semibold">{{ fileSize }}</dd>
          </div>
          <div
            v-if="image.place"
            class="viewer__sidebar-stat"
          >
            <dt class="viewer__sidebar-stat-label">
              {{ t('post.viewer.stats.place') }}
            </dt>
            <dd class="viewer__sidebar-stat-value m-0 text-[0.96rem] font-semibold">
              <RouterLink
                class="text-inherit no-underline hover:text-muted"
                :to="{ name: 'place', params: { slug: image.place.slug } }"
              >
                {{ image.place.name }}
              </RouterLink>
            </dd>
          </div>
        </dl>

        <!-- Metadata -->
        <dl
          v-if="exifDetails.length > 0"
          class="viewer__sidebar-metadata m-0 px-5 pt-[0.75rem]"
        >
          <div
            v-for="detail in exifDetails"
            :key="detail.label"
            class="viewer__sidebar-metadata-item"
          >
            <dt class="viewer__sidebar-metadata-label">
              {{ detail.label }}
            </dt>
            <dd class="viewer__sidebar-metadata-value m-0 text-[0.96rem] font-semibold break-words">
              {{ detail.value }}
            </dd>
          </div>
        </dl>

        <!-- Actions -->
        <p v-if="likesStore.actionError(image.id)" class="mx-5 mb-2 rounded-lg border border-red-500/40 px-3 py-2 text-sm text-text" role="alert" data-test="like-action-error">{{ likesStore.actionError(image.id) }}</p>
        <p v-if="coverActionError" class="mx-5 mb-2 rounded-lg border border-red-500/40 px-3 py-2 text-sm text-text" role="alert" data-test="cover-action-error">{{ coverActionError }}</p>
        <div
          class="viewer__sidebar-actions flex items-center justify-between gap-3 px-5 pt-[0.7rem] pb-5 mt-auto"
        >
          <div class="viewer__sidebar-actions-group flex items-center gap-[0.55rem]">
            <!-- Like -->
            <button
              v-if="authStore.canUseSavedItems"
              class="viewer__sidebar-action inline-flex items-center justify-center p-0 border-0 bg-transparent cursor-pointer transition-[opacity,transform,color] duration-180 hover:opacity-72 hover:-translate-y-px disabled:opacity-45 disabled:cursor-wait disabled:transform-none"
              :class="{ 'text-[#e5484d]': likesStore.isLiked(image.id) }"
              type="button"
              :aria-label="likesStore.toggleAriaLabel(likesStore.isLiked(image.id))"
              :aria-pressed="likesStore.isLiked(image.id)"
              :disabled="likesStore.isPending(image.id)"
              @click="likesStore.toggleLike(image)"
            >
              <span
                class="w-[1.55rem] h-[1.55rem]"
                :class="
                  likesStore.isLiked(image.id)
                    ? 'i-fluent-heart-20-filled'
                    : 'i-fluent-heart-20-regular'
                "
                aria-hidden="true"
              />
            </button>
            <CollectionBookmark
              v-if="image"
              :item="image"
              placement="viewer"
            />
          </div>

          <div class="viewer__sidebar-actions-group flex items-center gap-[0.55rem]">
            <!-- Set as cover -->
            <button
              v-if="authStore.canManageLibrary"
              class="viewer__sidebar-action inline-flex items-center justify-center p-0 border-0 bg-transparent cursor-pointer text-text transition-[opacity,transform] duration-180 hover:opacity-72 hover:-translate-y-px disabled:opacity-45 disabled:cursor-wait disabled:transform-none"
              type="button"
              :aria-label="t('post.viewer.setAsCover')"
              :title="t('post.viewer.setAsCover')"
              :disabled="settingCover || isCurrentCover"
              @click="handleSetCover"
            >
              <span :class="[isCurrentCover ? 'i-fluent-folder-add-20-filled text-accent' : 'i-fluent-folder-add-20-regular', 'w-[1.5rem] h-[1.5rem]']" aria-hidden="true" />
            </button>
            <!-- Download original -->
            <button
              v-if="isOriginalUnavailable"
              class="viewer__sidebar-action inline-flex items-center justify-center p-0 border-0 bg-transparent text-text opacity-40 cursor-not-allowed"
              type="button"
              disabled
              :aria-label="t('offlineUx.originalUnavailable')"
              :title="t('offlineUx.originalUnavailable')"
              data-test="post-viewer-download-disabled"
            >
              <svg
                class="w-[1.55rem] h-[1.55rem]"
                viewBox="0 0 24 24"
                role="presentation"
              >
                <path
                  d="M12 4.75v9.5m0 0 3.5-3.5M12 14.25l-3.5-3.5M5.75 16.75v1.5A1.75 1.75 0 0 0 7.5 20h9a1.75 1.75 0 0 0 1.75-1.75v-1.5"
                  fill="none"
                  stroke="currentColor"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="1.4"
                />
              </svg>
            </button>
            <a
              v-else
              class="viewer__sidebar-action inline-flex items-center justify-center p-0 border-0 bg-transparent cursor-pointer text-text transition-[opacity,transform] duration-180 hover:opacity-72 hover:-translate-y-px"
              :href="downloadOriginalMediaUrl"
              download
              :aria-label="t('post.viewer.downloadOriginalFile')"
              :title="t('post.viewer.downloadOriginalFile')"
            >
              <svg
                class="w-[1.55rem] h-[1.55rem]"
                viewBox="0 0 24 24"
                role="presentation"
              >
                <path
                  d="M12 4.75v9.5m0 0 3.5-3.5M12 14.25l-3.5-3.5M5.75 16.75v1.5A1.75 1.75 0 0 0 7.5 20h9a1.75 1.75 0 0 0 1.75-1.75v-1.5"
                  fill="none"
                  stroke="currentColor"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="1.4"
                />
              </svg>
            </a>
            <!-- Open original -->
            <button
              v-if="isOriginalUnavailable"
              class="viewer__sidebar-action inline-flex items-center justify-center p-0 border-0 bg-transparent text-text opacity-40 cursor-not-allowed"
              type="button"
              disabled
              :aria-label="t('offlineUx.originalUnavailable')"
              :title="t('offlineUx.originalUnavailable')"
              data-test="post-viewer-open-original-disabled"
            >
              <svg
                class="w-[1.55rem] h-[1.55rem]"
                viewBox="0 0 24 24"
                role="presentation"
              >
                <path
                  d="M11 7H6a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2v-5"
                  fill="none"
                  stroke="currentColor"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="1"
                />
                <path
                  d="M10 14L20 4"
                  fill="none"
                  stroke="currentColor"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="1"
                />
                <path
                  d="M15 4h5v5"
                  fill="none"
                  stroke="currentColor"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="1"
                />
              </svg>
            </button>
            <a
              v-else
              class="viewer__sidebar-action inline-flex items-center justify-center p-0 border-0 bg-transparent cursor-pointer text-text transition-[opacity,transform] duration-180 hover:opacity-72 hover:-translate-y-px"
              :href="originalMediaUrl"
              target="_blank"
              rel="noreferrer"
              :aria-label="t('post.viewer.openOriginalFile')"
              :title="t('post.viewer.openOriginalFile')"
            >
              <svg
                class="w-[1.55rem] h-[1.55rem]"
                viewBox="0 0 24 24"
                role="presentation"
              >
                <path
                  d="M11 7H6a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2v-5"
                  fill="none"
                  stroke="currentColor"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="1"
                />
                <path
                  d="M10 14L20 4"
                  fill="none"
                  stroke="currentColor"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="1"
                />
                <path
                  d="M15 4h5v5"
                  fill="none"
                  stroke="currentColor"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="1"
                />
              </svg>
            </a>
            <!-- Delete -->
            <button
              v-if="authStore.canDeleteMedia"
              class="viewer__sidebar-action inline-flex items-center justify-center p-0 border-0 bg-transparent cursor-pointer text-[#d93025] transition-[opacity,transform] duration-180 hover:opacity-72 hover:-translate-y-px disabled:opacity-45 disabled:cursor-not-allowed disabled:transform-none"
              type="button"
              :aria-label="isDeleteBlockedByVolume ? t('offlineUx.deleteUnavailable') : t('mediaRemoval.action')"
              :title="isDeleteBlockedByVolume ? t('offlineUx.deleteUnavailable') : t('mediaRemoval.action')"
              :disabled="deleting || isDeleteBlockedByVolume"
              data-test="post-viewer-delete-button"
              @click="activeMediaImageId && !isDeleteBlockedByVolume && $emit('delete', activeMediaImageId)"
            >
              <svg
                class="w-[1.38rem] h-[1.38rem]"
                viewBox="0 0 32 32"
                role="presentation"
              >
                <path d="M12 12h2v12h-2z" fill="currentColor" />
                <path d="M18 12h2v12h-2z" fill="currentColor" />
                <path
                  d="M4 6v2h2v20a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8h2V6zm4 22V8h16v20z"
                  fill="currentColor"
                />
                <path d="M12 2h8v2h-8z" fill="currentColor" />
              </svg>
            </button>
          </div>
        </div>
      </aside>
    </div>

    <Teleport to="body">
      <PostCaptionModal
        v-if="isEditingCaption && image"
        :filename="captionFallbackFilename"
        :caption="image.caption"
        :error="captionError"
        :loading="captionSaving"
        @cancel="closeCaptionEditor"
        @save="handleCaptionSave"
      />
    </Teleport>
  </section>
</template>

<script setup lang="ts">
import { canonicalWorkGalleryRoute, folderReadingRoute, parsePositiveId } from '../utils/work-gallery';

  import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue"
  import { useI18n } from "vue-i18n"
  import { RouterLink, useRoute, useRouter } from "vue-router"
  import type { PlayerSrc } from "vidstack"
  import type { MediaPlayerElement } from "vidstack/elements"

  import { ensureVidstackLoaded, isVidstackRegistered } from "../utils/vidstack-loader"
  import { toPlayerSrc } from "../utils/hls-detection"
  import { applyVideoMutePreference, createVideoMuteStorage } from "../utils/video-mute"

  import { useHorizontalSwipe } from "../composables/useHorizontalSwipe"
  import { useImageCaptionEditor } from "../composables/useImageCaptionEditor"
  import { useLazyHlsLoader } from "../composables/useLazyHlsLoader"
  import { useNativeVideoMuteSync } from "../composables/useNativeVideoMuteSync"
  import { usePostMediaSelection } from "../composables/usePostMediaSelection"
  import { useVideoFrameReady } from "../composables/useVideoFrameReady"
  import { useVideoStoryboard } from "../composables/useVideoStoryboard"
  import type { ImageDetail, FolderSummary } from "../types/api"
  import { useAppStore } from "../stores/app"
  import { useAuthStore } from "../stores/auth"
  import { useCreatorReadingStore } from "../stores/creator-reading"
  import { useLikesStore } from "../stores/likes"
  import { useFoldersStore } from "../stores/folders"
  import { resolveDisplayCaption } from "../utils/caption"
  import { formatFolderTitle } from "../utils/folder-titles"
  import { getOriginalMediaDownloadUrl, getOriginalMediaUrl } from "../utils/original-media"
  import Avatar from "./Avatar.vue"
  import CarouselMediaStage from "./CarouselMediaStage.vue"
  import CollectionBookmark from "./CollectionBookmark.vue"
  import LocalVideoFeedback from "./LocalVideoFeedback.vue"
  import PostCaptionModal from "./PostCaptionModal.vue"
  import ResilientImage from "./ResilientImage.vue"
  import VideoProgressFooter from "./VideoProgressFooter.vue"
  import { formatMediaDuration, formatVideoTimestamp, videoPreviewWouldDownscale } from "../utils/media"

  const props = defineProps<{
    image: ImageDetail | null
    folder?: FolderSummary | null
    isModal?: boolean
    deleting?: boolean
  }>()

  defineEmits<{
    close: []
    delete: [mediaId: number]
  }>()

  const likesStore = useLikesStore()
  const appStore = useAppStore()
  const videoMuteStorage = createVideoMuteStorage(() => appStore.videoMuted)
  const authStore = useAuthStore()
  const creatorReadingStore = useCreatorReadingStore()
  const foldersStore = useFoldersStore()
  const route = useRoute()
  const router = useRouter()
  const { locale, t } = useI18n()
  const playerElement = ref<MediaPlayerElement | null>(null)
  useNativeVideoMuteSync(playerElement, () => appStore.videoMuted, (muted) => appStore.setVideoMuted(muted))
  const vidstackReady = ref(isVidstackRegistered())
  let viewerActive = true
  const cardWrapperElement = ref<HTMLElement | null>(null)
  const sidebarElement = ref<HTMLElement | null>(null)
  const sidebarToggleElement = ref<HTMLButtonElement | null>(null)
  const wheelDeltaAccumulator = ref(0)
  const navigationLockedUntil = ref(0)
  const MODAL_SIDEBAR_COLLAPSE_BREAKPOINT = 960
  const isSidebarCollapsible = ref(props.isModal === true && shouldUseSidebarDrawer())
  const isSidebarExpanded = ref(!isSidebarCollapsible.value)
  const isSidebarSheetDragging = ref(false)
  const isPlayingHd = ref(false)
  const isVideoPaused = ref(false)
  const viewerVideoCanPlay = ref(false)
  const viewerVideoFailed = ref(false)
  const viewerVideoRetryNonce = ref(0)
  const videoDurationMs = ref(props.image?.durationMs ?? 0)
  const videoCurrentTimeMs = ref(0)
  const sidebarSheetDragOffset = ref(0)
  const settingCover = ref(false)
  const coverActionError = ref<string | null>(null)
  const isEditingCaption = ref(false)
  const { items: orderedItems, carouselIndex, activeMediaItem, isWorkContext } = usePostMediaSelection(computed(() => props.image))
  const {
    saving: captionSaving,
    error: captionError,
    saveCaption,
    clearError: clearCaptionError,
  } = useImageCaptionEditor()

  const WHEEL_NAVIGATION_THRESHOLD = 72
  const NAVIGATION_COOLDOWN_MS = 320
  const usesMediaStage = computed(() =>
    (props.image?.postType === 'carousel' && orderedItems.value.length > 1) ||
    (isWorkContext.value && orderedItems.value.length === 1 && orderedItems.value[0]?.mediaType === 'video')
  )
  const isStandardCarousel = computed(() =>
    props.image?.postType === 'carousel' && orderedItems.value.length > 1 && !isWorkContext.value
  )
  const shouldLoadViewerVidstack = computed(
    () => !usesMediaStage.value && props.image?.mediaType === 'video'
  )
  const activeMediaImageId = computed(() => activeMediaItem.value?.imageId ?? props.image?.id ?? null)
  const {
    storyboard: viewerStoryboard,
    triggerNow: triggerViewerStoryboardNow
  } = useVideoStoryboard({
    scope: 'gallery',
    mediaId: () => (shouldLoadViewerVidstack.value ? activeMediaImageId.value : null),
    mediaVersion: () => activeMediaItem.value?.previewUrl ?? props.image?.previewUrl ?? null,
    enabled: () => shouldLoadViewerVidstack.value && Boolean(activeMediaImageId.value),
    playbackStable: () =>
      shouldLoadViewerVidstack.value &&
      !viewerVideoFailed.value &&
      viewerVideoCanPlay.value
  })
  const imageVolume = computed(() => props.image?.volume ?? null)
  const isOriginalUnavailable = computed(() => Boolean(imageVolume.value && !imageVolume.value.online))
  const isDeleteBlockedByVolume = computed(() =>
    Boolean(imageVolume.value && (!imageVolume.value.online || imageVolume.value.writable === false || imageVolume.value.state === 'disabled'))
  )
  const volumeNoticeText = computed(() => {
    const vol = imageVolume.value
    if (!vol) {
      return null
    }
    if (vol.state === 'disabled') {
      return t('offlineUx.volumeDisabledTooltip', { name: vol.displayName })
    }
    if (
      vol.state === 'identity_mismatch_blocked' ||
      vol.state === 'empty_review_blocked' ||
      vol.state === 'overlap_blocked'
    ) {
      return t('offlineUx.volumeBlockedTooltip', { name: vol.displayName })
    }
    if (!vol.online) {
      return t('offlineUx.volumeOfflineTooltip', { name: vol.displayName })
    }
    if (vol.writable === false) {
      return t('offlineUx.volumeReadOnlyTooltip', { name: vol.displayName })
    }
    return null
  })
  const activeMediaFilename = computed(() => activeMediaItem.value?.filename ?? props.image?.filename ?? '')
  const activeMediaRelativePath = computed(() => activeMediaItem.value?.relativePath ?? props.image?.relativePath ?? '')
  const activeMediaWidth = computed(() => activeMediaItem.value?.width ?? props.image?.width ?? 0)
  const activeMediaHeight = computed(() => activeMediaItem.value?.height ?? props.image?.height ?? 0)
  const activeMediaDurationMs = computed(() => activeMediaItem.value ? activeMediaItem.value.durationMs : props.image?.durationMs ?? null)
  const captionFallbackFilename = computed(() => {
    if (props.image?.postType === 'carousel' && props.image.carouselTitle) {
      return props.image.carouselTitle
    }
    if (props.image?.postType === 'carousel' && props.image.sourcePath) {
      return props.image.sourcePath.replaceAll('\\', '/').split('/').at(-1) ?? props.image.filename
    }
    return props.image?.filename ?? ''
  })
  const originalMediaUrl = computed(() => activeMediaItem.value?.originalUrl ?? (activeMediaImageId.value ? getOriginalMediaUrl(activeMediaImageId.value) : ""))
  const downloadOriginalMediaUrl = computed(() => activeMediaImageId.value ? getOriginalMediaDownloadUrl(activeMediaImageId.value) : "")
  const SHEET_SWIPE_MIN_DISTANCE = 56
  const SHEET_SWIPE_MAX_HORIZONTAL_DISTANCE = 96
  const SHEET_SWIPE_MIN_VERTICAL_RATIO = 1.15
  const SHEET_MAX_DRAG_OFFSET = 240

  type MetadataDetail = {
    label: string
    value: string
  }

  let pendingVideoRestore: { currentTime: number; wasPaused: boolean } | null = null
  let removePlayerEventListeners: (() => void) | null = null
  let sidebarSheetPointerId: number | null = null
  let sidebarSheetCapturedElement: Element | null = null
  let sidebarSheetStartX = 0
  let sidebarSheetStartY = 0
  let sidebarSheetStartScrollTop = 0
  let mediaSheetRevealPointerId: number | null = null
  let mediaSheetRevealCapturedElement: Element | null = null
  let mediaSheetRevealStartX = 0
  let mediaSheetRevealStartY = 0

  const fileSize = computed(() => {
    if (!props.image) {
      return ""
    }

    const megabytes = (activeMediaItem.value?.fileSize ?? props.image.fileSize) / (1024 * 1024)
    return `${megabytes.toFixed(2)} MB`
  })

  const showHdButton = computed(
    () =>
      props.image?.mediaType === 'video' &&
      props.image?.playbackStrategy === 'original' &&
      videoPreviewWouldDownscale(props.image.width, props.image.height),
  )
  const showVideoPausedIndicator = computed(
    () => props.image?.mediaType === 'video' && isVideoPaused.value,
  )
  const videoTimeLabel = computed(() =>
    formatVideoTimestamp(
      videoDurationMs.value > 0 ? videoDurationMs.value : props.image?.durationMs,
      videoCurrentTimeMs.value,
    ),
  )

  const videoSrc = computed(() => {
    if (!props.image || props.image.mediaType !== 'video') {
      return props.image?.previewUrl ?? ''
    }

    if (isPlayingHd.value && props.image.originalUrl) {
      return props.image.originalUrl
    }

    if (props.image.hlsUrl) {
      return props.image.hlsUrl
    }

    return props.image.previewUrl
  })
  const rawVideoSource = computed<PlayerSrc>(() => {
    if (!props.image || props.image.mediaType !== "video") {
      return { src: props.image?.previewUrl ?? "", type: "video/mp4" }
    }

    return toPlayerSrc(videoSrc.value)
  })
  const {
    loaders: viewerVideoLoaders,
    resolvedSource: videoSource,
    hlsError: viewerVideoHlsError,
    retry: retryViewerVideoHls
  } = useLazyHlsLoader(() => (shouldLoadViewerVidstack.value ? rawVideoSource.value : ''))
  const { hasFrame: hasViewerVideoFrame } = useVideoFrameReady(
    playerElement,
    () => (shouldLoadViewerVidstack.value && props.image ? `${props.image.id}:${videoSrc.value}:${viewerVideoRetryNonce.value}` : null)
  )
  const isViewerVideoFailed = computed(() => viewerVideoFailed.value || viewerVideoHlsError.value)
  const mediaShellStyle = computed(() => {
    if (!props.image) {
      return undefined
    }

    const primaryItem = isStandardCarousel.value ? orderedItems.value[0] : null
    const width = isWorkContext.value
      ? Math.max(activeMediaWidth.value, 1)
      : Math.max(primaryItem?.width ?? props.image.width, 1)
    const height = isWorkContext.value
      ? Math.max(activeMediaHeight.value, 1)
      : Math.max(primaryItem?.height ?? props.image.height, 1)

    return {
      "--viewer-media-aspect-ratio": `${width} / ${height}`,
      "--viewer-media-ratio": width / height || 1,
      "--viewer-media-intrinsic-width": `${width}px`,
    }
  })

  const locallySetCover = ref<{ folderSlug: string; imageId: number } | null>(null)

  const isCurrentCover = computed(() => {
    if (!props.image) return false;
    if (locallySetCover.value?.folderSlug === props.image.folderSlug) {
      return locallySetCover.value.imageId === activeMediaImageId.value;
    }

    if ('folderAvatarImageId' in props.image && typeof props.image.folderAvatarImageId === 'number') {
      return activeMediaImageId.value === props.image.folderAvatarImageId;
    }

    if (foldersStore.currentFolder?.avatarUrl) {
      return Boolean(activeMediaImageId.value && foldersStore.currentFolder.avatarUrl.includes(`/api/images/${activeMediaImageId.value}/`));
    }

    return false;
  })

  const folderAvatar = computed(() => props.folder?.avatarUrl ?? null)
  const caption = computed(() => (props.image ? resolveDisplayCaption(props.image) : ""))
  const displayFolderTitle = computed(() =>
    props.image ? formatFolderTitle(props.folder ?? props.image, appStore.nestedFolderTitleFormat) : "",
  )
  const folderBreadcrumbLabel = computed(() =>
    props.folder?.breadcrumb ?? props.image?.folderBreadcrumb ?? t('folder.shared.topLevelSourceFolder'),
  )
  const mediaTypeLabel = computed(() => {
    if (!props.image) {
      return ""
    }

    const mediaType = activeMediaItem.value?.mediaType ?? props.image.mediaType
    const mimeType = activeMediaItem.value?.mimeType ?? props.image.mimeType
    return mediaType === "video"
      ? t('post.viewer.videoType', { mimeType })
      : mimeType
  })
  const formattedDate = computed(() =>
    props.image
      ? new Date(
          props.image.takenAt ?? props.image.sortTimestamp,
        ).toLocaleDateString(locale.value, {
          month: "short",
          day: "numeric",
          year: "numeric",
        })
      : "",
  )
  const formattedDuration = computed(() =>
    formatMediaDuration(activeMediaDurationMs.value),
  )
  const exifDetails = computed<MetadataDetail[]>(() => {
    const exif = activeMediaItem.value ? activeMediaItem.value.exif : props.image?.exif
    if (!exif) {
      return []
    }

    const details: MetadataDetail[] = []
    const location = formatLocation(
      exif.latitude,
      exif.longitude,
      exif.altitudeMeters,
    )
    const camera = formatCameraLabel(exif.cameraMake, exif.cameraModel)
    const aperture =
      typeof exif.fNumber === "number" && Number.isFinite(exif.fNumber)
        ? `f/${formatExifNumber(exif.fNumber, 2)}`
        : null
    const shutter = formatExposureTime(exif.exposureTimeSeconds)
    const iso =
      typeof exif.iso === "number" && Number.isFinite(exif.iso)
        ? formatExifNumber(exif.iso, 0)
        : null
    const focalLength = formatFocalLength(
      exif.focalLengthMm,
      exif.focalLength35mmMm,
    )

    if (location) {
      details.push({
        label: t('post.viewer.metadata.location'),
        value: location,
      })
    }

    if (camera) {
      details.push({
        label: t('post.viewer.metadata.camera'),
        value: camera,
      })
    }

    if (exif.lensModel) {
      details.push({
        label: t('post.viewer.metadata.lens'),
        value: exif.lensModel,
      })
    }

    if (aperture) {
      details.push({
        label: t('post.viewer.metadata.aperture'),
        value: aperture,
      })
    }

    if (shutter) {
      details.push({
        label: t('post.viewer.metadata.shutter'),
        value: shutter,
      })
    }

    if (iso) {
      details.push({
        label: t('post.viewer.metadata.iso'),
        value: iso,
      })
    }

    if (focalLength) {
      details.push({
        label: t('post.viewer.metadata.focalLength'),
        value: focalLength,
      })
    }

    return details
  })

  function openCaptionEditor() {
    clearCaptionError()
    isEditingCaption.value = true
  }

  function closeCaptionEditor() {
    clearCaptionError()
    isEditingCaption.value = false
  }

  async function handleCaptionSave(nextCaption: string | null) {
    if (!props.image) {
      return
    }

    try {
      await saveCaption(props.image, nextCaption)
      closeCaptionEditor()
    } catch {
      // The modal surfaces the current error state.
    }
  }
  const isModalSidebarCollapsible = computed(
    () => props.isModal === true && isSidebarCollapsible.value,
  )
  const isLikesNavigationContext = computed(() => {
    if (isWorkContext.value || props.isModal !== true || !appStore.imageModalBackgroundPath) {
      return false
    }

    const backgroundRoute = router.resolve(appStore.imageModalBackgroundPath)
    return (
      backgroundRoute.name === "likes" ||
      (backgroundRoute.name === "folder" && backgroundRoute.query?.tab === "likes") ||
      (backgroundRoute.name === "canonical-creator" && backgroundRoute.query?.tab === "likes")
    )
  })
  const likesNavigationIds = computed(() => {
    const backgroundPath = appStore.imageModalBackgroundPath
    if (!props.image || !isLikesNavigationContext.value || !backgroundPath) {
      return null
    }

    const backgroundRoute = router.resolve(backgroundPath)
    let navigationItems = likesStore.items
    if (backgroundRoute.name === "folder") {
      navigationItems = likesStore.itemsForFolder(String(backgroundRoute.params?.slug ?? ""))
    } else if (backgroundRoute.name === "canonical-creator") {
      const creatorKey = String(backgroundRoute.params?.creatorId ?? "")
      const numericCreatorId = parsePositiveId(creatorKey)
      const cachedFolderIds = creatorReadingStore.pages[creatorKey]?.creator.folderIds
      const folderIds =
        cachedFolderIds && cachedFolderIds.length > 0
          ? cachedFolderIds
          : numericCreatorId !== null
            ? foldersStore.items
                .filter((folder) => folder.canonicalCreatorId === numericCreatorId)
                .map((folder) => folder.id)
            : []
      navigationItems = likesStore.itemsForFolders(folderIds)
    }

    const currentIndex = navigationItems.findIndex(
      item => item.id === props.image?.id,
    )
    if (currentIndex === -1) {
      return null
    }

    return {
      previousImageId: navigationItems[currentIndex - 1]?.id ?? null,
      nextImageId: navigationItems[currentIndex + 1]?.id ?? null,
    }
  })
  const navigationQuery = computed(() => {
    const { media: _media, ...rest } = route.query
    return rest
  })
  const previousNavigationImageId = computed(() => {
    if (isWorkContext.value) {
      return null
    }
    if (isLikesNavigationContext.value) {
      return likesNavigationIds.value?.previousImageId ?? null
    }
    return props.image?.previousImageId ?? null
  })
  const nextNavigationImageId = computed(() => {
    if (isWorkContext.value) {
      return null
    }
    if (isLikesNavigationContext.value) {
      return likesNavigationIds.value?.nextImageId ?? null
    }
    return props.image?.nextImageId ?? null
  })
  const isModalSidebarOverlayVisible = computed(
    () => isModalSidebarCollapsible.value && isSidebarExpanded.value,
  )
  const sidebarSheetStyle = computed(() =>
    isModalSidebarCollapsible.value
      ? {
          "--viewer-sidebar-drag-offset": `${sidebarSheetDragOffset.value}px`,
        }
      : undefined,
  )
  const swipeNavigation = useHorizontalSwipe({
    canStart: canStartSwipeNavigation,
    isEnabled: () => (props.isModal === true || isWorkContext.value) && props.image !== null,
    onSwipeLeft: () => {
      wheelDeltaAccumulator.value = 0
      void navigateByDirection("next")
    },
    onSwipeRight: () => {
      wheelDeltaAccumulator.value = 0
      void navigateByDirection("previous")
    },
  })

  function syncVideoMuted(player: MediaPlayerElement, muted: boolean) {
    applyVideoMutePreference(player, muted)
  }

  function isPrimaryPlainClick(event: MouseEvent) {
    return (
      !event.defaultPrevented &&
      event.button === 0 &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey
    )
  }

  function isPlayerInteractiveTarget(target: EventTarget | null) {
    return target instanceof HTMLElement && Boolean(
      target.closest(
        [
          "a",
          "button",
          "input",
          "select",
          "textarea",
          "label",
          "media-play-button",
          "media-mute-button",
          "media-fullscreen-button",
          "media-time-slider",
        ].join(", "),
      ),
    )
  }

  function syncVideoTimelineState(player: MediaPlayerElement | null = playerElement.value) {
    if (!player) {
      return
    }

    if (Number.isFinite(player.duration) && player.duration > 0) {
      videoDurationMs.value = player.duration * 1000
    }

    if (Number.isFinite(player.currentTime) && player.currentTime >= 0) {
      videoCurrentTimeMs.value = player.currentTime * 1000
    }
  }

  function formatExifNumber(
    value: number | null | undefined,
    maximumFractionDigits = 1,
  ) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return null
    }

    return new Intl.NumberFormat(undefined, {
      maximumFractionDigits,
    }).format(value)
  }

  function formatCameraLabel(
    make: string | null | undefined,
    model: string | null | undefined,
  ) {
    if (make && model) {
      return model.toLowerCase().startsWith(make.toLowerCase())
        ? model
        : `${make} ${model}`
    }

    return make ?? model ?? null
  }

  function formatExposureTime(seconds: number | null | undefined) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
      return null
    }

    if (seconds >= 1) {
      return `${formatExifNumber(seconds, seconds >= 10 ? 0 : 1)} s`
    }

    const reciprocal = Math.round(1 / seconds)
    if (
      reciprocal > 1 &&
      Math.abs(1 / reciprocal - seconds) <= Math.max(seconds * 0.08, 0.0005)
    ) {
      return `1/${reciprocal} s`
    }

    return `${formatExifNumber(seconds, 3)} s`
  }

  function formatFocalLength(
    focalLengthMm: number | null | undefined,
    focalLength35mmMm: number | null | undefined,
  ) {
    const focalLength = formatExifNumber(focalLengthMm, 2)
    const focalLength35mm = formatExifNumber(focalLength35mmMm, 0)

    if (focalLength && focalLength35mm) {
      return `${focalLength} mm (${focalLength35mm} mm equiv.)`
    }

    if (focalLength) {
      return `${focalLength} mm`
    }

    if (focalLength35mm) {
      return `${focalLength35mm} mm equiv.`
    }

    return null
  }

  function formatLocation(
    latitude: number | null | undefined,
    longitude: number | null | undefined,
    altitudeMeters: number | null | undefined,
  ) {
    if (
      typeof latitude !== "number" ||
      !Number.isFinite(latitude) ||
      typeof longitude !== "number" ||
      !Number.isFinite(longitude)
    ) {
      return null
    }

    const coordinates = `${formatExifNumber(latitude, 5)}, ${formatExifNumber(
      longitude,
      5,
    )}`
    const altitude = formatExifNumber(altitudeMeters, 1)

    return altitude ? `${coordinates} (alt ${altitude} m)` : coordinates
  }

  function focusSidebarToggle(force = false) {
    if (!force) {
      const activeElement = document.activeElement
      if (
        !sidebarElement.value ||
        !(activeElement instanceof Node) ||
        !sidebarElement.value.contains(activeElement)
      ) {
        return
      }
    }

    void nextTick(() => {
      sidebarToggleElement.value?.focus()
    })
  }

  function releaseCapturedPointer(
    capturedElement: Element | null,
    pointerId: number | null,
  ) {
    if (!capturedElement || pointerId === null || !("releasePointerCapture" in capturedElement)) {
      return
    }

    try {
      capturedElement.releasePointerCapture(pointerId)
    } catch {
      // Ignore failures if the pointer has already been released.
    }
  }

  function isGestureIgnoredTarget(target: EventTarget | null) {
    if (!(target instanceof Element)) {
      return false
    }

    return Boolean(
      target.closest(
        [
          '[data-swipe-ignore="true"]',
          '[data-sheet-swipe-ignore="true"]',
          "button",
          "a",
          "input",
          "select",
          "textarea",
          "label",
          '[role="button"]',
          '[role="link"]',
        ].join(", "),
      ),
    )
  }

  function resetSidebarSheetGesture() {
    releaseCapturedPointer(sidebarSheetCapturedElement, sidebarSheetPointerId)
    sidebarSheetPointerId = null
    sidebarSheetCapturedElement = null
    sidebarSheetStartX = 0
    sidebarSheetStartY = 0
    sidebarSheetStartScrollTop = 0
    sidebarSheetDragOffset.value = 0
    isSidebarSheetDragging.value = false
  }

  function resetMediaSheetRevealGesture() {
    releaseCapturedPointer(
      mediaSheetRevealCapturedElement,
      mediaSheetRevealPointerId,
    )
    mediaSheetRevealPointerId = null
    mediaSheetRevealCapturedElement = null
    mediaSheetRevealStartX = 0
    mediaSheetRevealStartY = 0
  }

  function shouldUseSidebarDrawer() {
    if (typeof window === "undefined") {
      return false
    }
    return window.innerWidth <= MODAL_SIDEBAR_COLLAPSE_BREAKPOINT || window.innerHeight > window.innerWidth
  }

  function updateSidebarLayout() {
    resetSidebarSheetGesture()
    resetMediaSheetRevealGesture()

    if (!props.isModal) {
      isSidebarCollapsible.value = false
      isSidebarExpanded.value = true
      return
    }

    const nextCollapsible = shouldUseSidebarDrawer()
    const wasCollapsible = isSidebarCollapsible.value

    isSidebarCollapsible.value = nextCollapsible

    if (nextCollapsible !== wasCollapsible) {
      focusSidebarToggle()
      isSidebarExpanded.value = !nextCollapsible
    }
  }

  function openSidebar() {
    if (!props.isModal) {
      return
    }

    resetSidebarSheetGesture()
    isSidebarExpanded.value = true
  }

  function toggleSidebar() {
    if (!props.isModal) {
      return
    }

    if (isSidebarExpanded.value) {
      closeSidebar()
      return
    }

    openSidebar()
  }

  function closeSidebar(options: { restoreFocus?: boolean } = {}) {
    if (!props.isModal) {
      return
    }

    resetSidebarSheetGesture()
    isSidebarExpanded.value = false

    if (options.restoreFocus !== false) {
      focusSidebarToggle(true)
    }
  }

  function handleSidebarBackdropClick() {
    closeSidebar()
  }

  function handleMediaPointerdown(event: PointerEvent) {
    if (usesMediaStage.value) return
    swipeNavigation.onPointerdown(event)
    handleMediaSheetRevealPointerdown(event)
  }

  function handleMediaPointermove(event: PointerEvent) {
    if (usesMediaStage.value) return
    swipeNavigation.onPointermove(event)
    handleMediaSheetRevealPointermove(event)
  }

  async function handleMediaPointerup(event: PointerEvent) {
    if (usesMediaStage.value) return
    await swipeNavigation.onPointerup(event)
    await handleMediaSheetRevealPointerup(event)
  }

  function handleMediaPointercancel(event: PointerEvent) {
    if (usesMediaStage.value) return
    swipeNavigation.onPointercancel()
    handleMediaSheetRevealPointercancel(event)
  }

  function handleMediaSheetRevealPointerdown(event: PointerEvent) {
    if (
      !event.isPrimary ||
      event.pointerType === "mouse" ||
      !isModalSidebarCollapsible.value ||
      isSidebarExpanded.value ||
      Date.now() < navigationLockedUntil.value ||
      isGestureIgnoredTarget(event.target)
    ) {
      return
    }

    mediaSheetRevealPointerId = event.pointerId
    mediaSheetRevealStartX = event.clientX
    mediaSheetRevealStartY = event.clientY

    if (event.currentTarget instanceof Element && "setPointerCapture" in event.currentTarget) {
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
        mediaSheetRevealCapturedElement = event.currentTarget
      } catch {
        mediaSheetRevealCapturedElement = null
      }
    }
  }

  function handleMediaSheetRevealPointermove(event: PointerEvent) {
    if (event.pointerId !== mediaSheetRevealPointerId) {
      return
    }

    const deltaX = Math.abs(event.clientX - mediaSheetRevealStartX)
    const deltaY = mediaSheetRevealStartY - event.clientY

    if (deltaY > 10 && deltaY > deltaX) {
      event.preventDefault()
    }
  }

  async function handleMediaSheetRevealPointerup(event: PointerEvent) {
    if (event.pointerId !== mediaSheetRevealPointerId) {
      return
    }

    const deltaX = event.clientX - mediaSheetRevealStartX
    const deltaY = event.clientY - mediaSheetRevealStartY

    resetMediaSheetRevealGesture()

    if (-deltaY < SHEET_SWIPE_MIN_DISTANCE) {
      return
    }

    if (Math.abs(deltaX) > SHEET_SWIPE_MAX_HORIZONTAL_DISTANCE) {
      return
    }

    if (Math.abs(deltaY) <= Math.abs(deltaX) * SHEET_SWIPE_MIN_VERTICAL_RATIO) {
      return
    }

    openSidebar()
  }

  function handleMediaSheetRevealPointercancel(_event: PointerEvent) {
    resetMediaSheetRevealGesture()
  }

  function handleSidebarSheetPointerdown(event: PointerEvent) {
    if (
      !event.isPrimary ||
      event.pointerType === "mouse" ||
      !isModalSidebarCollapsible.value ||
      !isSidebarExpanded.value ||
      isGestureIgnoredTarget(event.target)
    ) {
      return
    }

    sidebarSheetPointerId = event.pointerId
    sidebarSheetStartX = event.clientX
    sidebarSheetStartY = event.clientY
    sidebarSheetStartScrollTop = sidebarElement.value?.scrollTop ?? 0

    if (event.currentTarget instanceof Element && "setPointerCapture" in event.currentTarget) {
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
        sidebarSheetCapturedElement = event.currentTarget
      } catch {
        sidebarSheetCapturedElement = null
      }
    }
  }

  function handleSidebarSheetPointermove(event: PointerEvent) {
    if (event.pointerId !== sidebarSheetPointerId) {
      return
    }

    const sidebar = sidebarElement.value
    if (!sidebar || sidebarSheetStartScrollTop > 0 || sidebar.scrollTop > 0) {
      return
    }

    const deltaX = event.clientX - sidebarSheetStartX
    const deltaY = event.clientY - sidebarSheetStartY

    if (deltaY <= 0) {
      if (isSidebarSheetDragging.value) {
        sidebarSheetDragOffset.value = 0
      }
      return
    }

    if (deltaY > 10 && deltaY > Math.abs(deltaX)) {
      event.preventDefault()
      isSidebarSheetDragging.value = true
      sidebarSheetDragOffset.value = Math.min(deltaY, SHEET_MAX_DRAG_OFFSET)
    }
  }

  function handleSidebarSheetPointerup(event: PointerEvent) {
    if (event.pointerId !== sidebarSheetPointerId) {
      return
    }

    const deltaX = event.clientX - sidebarSheetStartX
    const deltaY = event.clientY - sidebarSheetStartY
    const shouldClose =
      isSidebarSheetDragging.value &&
      deltaY >= SHEET_SWIPE_MIN_DISTANCE &&
      deltaY > Math.abs(deltaX) * SHEET_SWIPE_MIN_VERTICAL_RATIO

    resetSidebarSheetGesture()

    if (shouldClose) {
      closeSidebar({ restoreFocus: false })
    }
  }

  function handleSidebarSheetPointercancel(_event: PointerEvent) {
    resetSidebarSheetGesture()
  }

  function canStartSwipeNavigation(event: PointerEvent) {
    if (Date.now() < navigationLockedUntil.value) {
      return false
    }

    const target = event.target
    return !isGestureIgnoredTarget(target)
  }

  async function attemptVideoPlayback(): Promise<void> {
    if (props.image?.mediaType !== "video") {
      return
    }

    await nextTick()
    const player = playerElement.value
    if (!player) {
      return
    }

    syncVideoMuted(player, appStore.videoMuted)

    try {
      await player.play()
      viewerVideoFailed.value = false
      isVideoPaused.value = false
    } catch {
      // Preserve the shared sound preference when the browser blocks autoplay.
      isVideoPaused.value = true
    }
  }

  async function resumeVideoPlayback() {
    const player = playerElement.value
    if (!player || props.image?.mediaType !== "video") {
      return
    }

    syncVideoMuted(player, appStore.videoMuted)

    try {
      await player.play()
      viewerVideoFailed.value = false
      isVideoPaused.value = false
    } catch {
      // Ignore playback rejections and leave manual controls available.
    }
  }

  function handleViewerVideoError() {
    viewerVideoFailed.value = true
  }

  async function retryViewerVideoPlayback() {
    viewerVideoFailed.value = false
    viewerVideoRetryNonce.value += 1
    const hlsLoaded = await retryViewerVideoHls()
    if (!hlsLoaded) return
    await nextTick()
    await resumeVideoPlayback()
  }

  function toggleHdSource() {
    const player = playerElement.value
    const image = props.image
    if (!player || !image || image.mediaType !== 'video') {
      return
    }

    const savedTime = player.currentTime
    pendingVideoRestore = {
      currentTime: savedTime,
      wasPaused: player.paused
    }
    isPlayingHd.value = !isPlayingHd.value
  }

  async function handlePlayerReadyForPlayback(): Promise<void> {
    const player = playerElement.value
    if (player && pendingVideoRestore) {
      const restoreState = pendingVideoRestore
      pendingVideoRestore = null
      player.currentTime = restoreState.currentTime
      syncVideoTimelineState(player)

      if (!restoreState.wasPaused) {
        void player.play().catch(() => { /* ignore */ })
      } else {
        isVideoPaused.value = true
      }

      return
    }

    await attemptVideoPlayback()
  }

  function bindPlayerEventListeners(player: MediaPlayerElement | null) {
    removePlayerEventListeners?.()
    removePlayerEventListeners = null

    if (!player) {
      return
    }

    const handleReady = () => {
      viewerVideoFailed.value = false
      void handlePlayerReadyForPlayback()
    }
    const handleCanPlay = () => {
      viewerVideoCanPlay.value = true
      handleReady()
    }
    const handlePlaying = () => {
      viewerVideoCanPlay.value = true
    }
    const handlePlay = () => {
      isVideoPaused.value = false
      syncVideoTimelineState(player)
    }
    const handlePause = () => {
      isVideoPaused.value = props.image?.mediaType === "video"
      syncVideoTimelineState(player)
    }
    const handleDuration = (event: Event) => {
      if (event instanceof CustomEvent && typeof event.detail === "number" && event.detail > 0) {
        videoDurationMs.value = event.detail * 1000
      }

      syncVideoTimelineState(player)
    }
    const handleTimeUpdate = (event: Event) => {
      if (
        event instanceof CustomEvent &&
        typeof event.detail === "object" &&
        event.detail !== null &&
        "currentTime" in event.detail &&
        typeof event.detail.currentTime === "number"
      ) {
        videoCurrentTimeMs.value = event.detail.currentTime * 1000
        return
      }

      syncVideoTimelineState(player)
    }
    const handleEnded = () => {
      videoCurrentTimeMs.value = videoDurationMs.value
    }

    player.addEventListener("loaded-metadata", handleReady)
    player.addEventListener("can-play", handleCanPlay)
    player.addEventListener("playing", handlePlaying)
    player.addEventListener("play", handlePlay)
    player.addEventListener("pause", handlePause)
    player.addEventListener("duration-change", handleDuration)
    player.addEventListener("time-update", handleTimeUpdate)
    player.addEventListener("ended", handleEnded)

    removePlayerEventListeners = () => {
      player.removeEventListener("loaded-metadata", handleReady)
      player.removeEventListener("can-play", handleCanPlay)
      player.removeEventListener("playing", handlePlaying)
      player.removeEventListener("play", handlePlay)
      player.removeEventListener("pause", handlePause)
      player.removeEventListener("duration-change", handleDuration)
      player.removeEventListener("time-update", handleTimeUpdate)
      player.removeEventListener("ended", handleEnded)
    }

    if (player.hasAttribute("data-can-play")) {
      viewerVideoCanPlay.value = true
      void handlePlayerReadyForPlayback()
    }
  }

  watch(
    () => props.image?.id ?? null,
    () => {
      wheelDeltaAccumulator.value = 0
      navigationLockedUntil.value = 0
      resetSidebarSheetGesture()
      resetMediaSheetRevealGesture()
      isPlayingHd.value = false
      isVideoPaused.value = false
      viewerVideoCanPlay.value = false
      viewerVideoFailed.value = false
      videoDurationMs.value = props.image?.durationMs ?? 0
      videoCurrentTimeMs.value = 0
      pendingVideoRestore = null
      void attemptVideoPlayback()
    },
  )

  watch(
    () => appStore.videoMuted,
    videoMuted => {
      const player = playerElement.value
      if (!player) {
        return
      }

      syncVideoMuted(player, videoMuted)
    },
  )

  watch(
    shouldLoadViewerVidstack,
    async (needsVidstack) => {
      if (!needsVidstack || vidstackReady.value) {
        return
      }
      try {
        await ensureVidstackLoaded()
        if (!viewerActive) {
          return
        }
        vidstackReady.value = true
        await nextTick()
        if (viewerActive) {
          void attemptVideoPlayback()
        }
      } catch {
        // Keep poster fallback rendered if async player chunk fails to load.
      }
    },
    { immediate: true },
  )

  watch(playerElement, player => {
    videoDurationMs.value = props.image?.durationMs ?? 0
    videoCurrentTimeMs.value = 0
    viewerVideoCanPlay.value = false
    viewerVideoFailed.value = false
    bindPlayerEventListeners(player)
  })

  watch(isPlayingHd, () => {
    viewerVideoCanPlay.value = false
  })

  watch(
    () => props.isModal,
    () => {
      updateSidebarLayout()
    },
  )

  const hasExplicitMediaSelection = computed(() => {
    const raw = Array.isArray(route.query.media) ? route.query.media[0] : route.query.media
    return typeof raw === 'string' && raw.trim().length > 0
  })

  async function navigateByDirection(
    direction: "previous" | "next",
    options?: { preferCarousel?: boolean }
  ) {
    if (isWorkContext.value) {
      const nextIndex = carouselIndex.value + (direction === 'next' ? 1 : -1)
      if (nextIndex < 0 || nextIndex >= orderedItems.value.length) return
      navigationLockedUntil.value = Date.now() + NAVIGATION_COOLDOWN_MS
      carouselIndex.value = nextIndex
      return
    }
    if (options?.preferCarousel && hasExplicitMediaSelection.value && orderedItems.value.length > 1) {
      const nextIndex = carouselIndex.value + (direction === 'next' ? 1 : -1)
      if (nextIndex >= 0 && nextIndex < orderedItems.value.length) {
        navigationLockedUntil.value = Date.now() + NAVIGATION_COOLDOWN_MS
        carouselIndex.value = nextIndex
        return
      }
    }
    const targetId =
      direction === "next"
        ? nextNavigationImageId.value
        : previousNavigationImageId.value
    if (!targetId) {
      return
    }

    navigationLockedUntil.value = Date.now() + NAVIGATION_COOLDOWN_MS
    await router.push({
      name: "image",
      params: { id: String(targetId) },
      query: navigationQuery.value,
    })
  }

  function handleWheel(event: WheelEvent) {
    if (!props.isModal || !props.image) {
      return
    }

    if (
      sidebarElement.value &&
      event.target instanceof Node &&
      sidebarElement.value.contains(event.target)
    ) {
      return
    }

    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
      return
    }

    event.preventDefault()

    if (Date.now() < navigationLockedUntil.value) {
      return
    }

    wheelDeltaAccumulator.value += event.deltaY

    if (Math.abs(wheelDeltaAccumulator.value) < WHEEL_NAVIGATION_THRESHOLD) {
      return
    }

    const direction = wheelDeltaAccumulator.value > 0 ? "next" : "previous"
    wheelDeltaAccumulator.value = 0
    void navigateByDirection(direction)
  }

  function handleKeydown(event: KeyboardEvent) {
    if ((!props.isModal && !isWorkContext.value) || !props.image || event.defaultPrevented) {
      return
    }

    if (isEditingCaption.value || isGestureIgnoredTarget(event.target)) {
      return
    }

    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return
    }

    if (Date.now() < navigationLockedUntil.value) {
      return
    }

    let direction: "previous" | "next" | null = null
    let preferCarousel = false

    if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      direction = "previous"
      preferCarousel = event.key === "ArrowLeft"
    }

    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      direction = "next"
      preferCarousel = event.key === "ArrowRight"
    }

    if (!direction) {
      return
    }

    event.preventDefault()
    wheelDeltaAccumulator.value = 0
    void navigateByDirection(direction, { preferCarousel })
  }

  async function toggleVideoSurfacePlayback() {
    const player = playerElement.value
    if (!player || props.image?.mediaType !== "video") {
      return
    }

    if (player.paused) {
      await resumeVideoPlayback()
      return
    }

    isVideoPaused.value = true
    void player.pause().catch(() => {
      // Ignore pause rejections before the provider is ready.
    })
  }

  async function handleVideoSurfaceClick(event: MouseEvent) {
    if (!isPrimaryPlainClick(event) || isPlayerInteractiveTarget(event.target)) {
      return
    }

    await toggleVideoSurfacePlayback()
  }

  function handleVideoSurfaceKeydown(event: KeyboardEvent) {
    if (isPlayerInteractiveTarget(event.target)) {
      return
    }

    if (event.key !== "Enter" && event.key !== " ") {
      return
    }

    event.preventDefault()
    void toggleVideoSurfacePlayback()
  }

  async function handleSetCover() {
    if (!props.image || settingCover.value) return;
    const target = { folderSlug: props.image.folderSlug, imageId: activeMediaImageId.value ?? props.image.id };
    coverActionError.value = null;
    try {
      settingCover.value = true;
      await foldersStore.setFolderCover(target.folderSlug, target.imageId);
      locallySetCover.value = target;
    } catch (error) {
      if (props.image?.folderSlug === target.folderSlug && activeMediaImageId.value === target.imageId) {
        coverActionError.value = error instanceof Error ? error.message : t('post.viewer.setCoverFailed');
      }
    } finally {
      settingCover.value = false;
    }
  }

  onMounted(() => {
    void nextTick().then(updateSidebarLayout)
    window.addEventListener("resize", updateSidebarLayout)
    window.addEventListener("keydown", handleKeydown)
    void attemptVideoPlayback()
  })

  onUnmounted(() => {
    viewerActive = false
    resetSidebarSheetGesture()
    resetMediaSheetRevealGesture()
    window.removeEventListener("resize", updateSidebarLayout)
    window.removeEventListener("keydown", handleKeydown)
    removePlayerEventListeners?.()
    removePlayerEventListeners = null
    void playerElement.value?.pause().catch(() => { /* ignore */ })
  })

  watch(
    () => [props.image?.id, activeMediaImageId.value] as const,
    () => {
      coverActionError.value = null
    },
  )

  watch(
    () => props.image?.id,
    (nextImageId, previousImageId) => {
      if (!nextImageId || nextImageId === previousImageId) {
        return
      }

      closeCaptionEditor()
    },
  )
</script>

<style scoped>
/* Only standalone work viewers resize their carousel frame from 100% width;
   modal work viewers inherit borderless sizing via --viewer-media-ratio. */
.viewer--work:not(.viewer--modal) { width: 100%; min-width: 0; }
.viewer--work:not(.viewer--modal) .viewer__media-shell[aria-roledescription="carousel"] { height: auto; min-width: 0; }
.viewer__work-tags { display: grid; gap: 0.45rem; }
.viewer__work-tag-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.18rem 0.52rem;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--text);
  font-size: 0.74rem;
  text-decoration: none;
}
.viewer__work-tag-chip:hover { text-decoration: underline; }
.viewer__work-tag-chip--ip { border-color: rgb(99 102 241 / 40%); background: rgb(99 102 241 / 12%); }
.viewer__work-tag-chip--character { border-color: rgb(236 72 153 / 40%); background: rgb(236 72 153 / 12%); }
.viewer__work-tag-chip--costume { border-color: rgb(245 158 11 / 42%); background: rgb(245 158 11 / 13%); }
.viewer__work-tag-chip--theme { border-color: rgb(20 184 166 / 42%); background: rgb(20 184 166 / 12%); }
.viewer__work-tag-chip--general { border-color: rgb(100 116 139 / 40%); background: rgb(100 116 139 / 12%); }
.viewer__work-tag-ns { font-size: 0.66rem; opacity: 0.72; font-weight: 600; }
.viewer__work-tag-manage {
  justify-self: start;
  font-size: 0.76rem;
  font-weight: 600;
  color: var(--accent);
  text-decoration: none;
}
.viewer__work-tag-manage:hover { text-decoration: underline; }
</style>
