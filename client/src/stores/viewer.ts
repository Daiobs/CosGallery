import { isReactive, markRaw } from 'vue';
import { defineStore } from 'pinia';

import { deleteImage, fetchCanonicalCreatorWork, fetchImage, trashImage } from '../api/gallery';
import type { DeleteImageResult, ImageDetail } from '../types/api';
import { useAuthStore } from './auth';

function viewerAuthSnapshot(): string {
  const authStore = useAuthStore();
  return `${authStore.accessGranted}:${authStore.authenticated}:${authStore.role}:${authStore.canAccessSettings}`;
}

interface ViewerState {
  image: ImageDetail | null;
  loading: boolean;
  deleting: boolean;
  error: string | null;
}

let viewerLoadToken = 0;

function markMediaItemsRaw(image: ImageDetail): ImageDetail {
  if (image.mediaItems && !isReactive(image.mediaItems)) {
    markRaw(image.mediaItems);
  }
  return image;
}

export const useViewerStore = defineStore('viewer', {
  state: (): ViewerState => ({
    image: null,
    loading: false,
    deleting: false,
    error: null
  }),
  actions: {
    adoptAuthorizedWork(image: ImageDetail) {
      viewerLoadToken += 1;
      this.image = markMediaItemsRaw(image);
      this.loading = false;
      this.error = null;
    },
    reset() {
      viewerLoadToken += 1;
      this.image = null;
      this.loading = false;
      this.deleting = false;
      this.error = null;
    },

    async loadImage(id: number, mediaType?: 'image' | 'video', creatorId?: number) {
      const requestToken = ++viewerLoadToken;
      const authSnapshot = viewerAuthSnapshot();
      this.loading = true;
      this.error = null;
      this.image = null;

      try {
        const image = creatorId === undefined
          ? await fetchImage(id, mediaType)
          : await fetchCanonicalCreatorWork(creatorId, id, mediaType);
        if (requestToken !== viewerLoadToken || viewerAuthSnapshot() !== authSnapshot) {
          return;
        }

        this.image = markMediaItemsRaw(image);
      } catch (error) {
        if (requestToken !== viewerLoadToken || viewerAuthSnapshot() !== authSnapshot) {
          return;
        }

        this.image = null;
        this.error = error instanceof Error ? error.message : 'Unable to load post';
      } finally {
        if (requestToken === viewerLoadToken) {
          this.loading = false;
        }
      }
    },

    updateCaption(id: number, caption: string | null) {
      if (this.image?.id !== id) {
        return;
      }

      this.image = {
        ...this.image,
        caption
      };
    },

    async deleteImage(id: number, options: { permanent?: boolean } = {}): Promise<DeleteImageResult> {
      this.deleting = true;
      this.error = null;

      try {
        const payload = options.permanent ? await deleteImage(id) : await trashImage(id);
        if (this.image?.id === id) {
          this.image = null;
        }

        return payload;
      } catch (error) {
        this.error = error instanceof Error ? error.message : 'Unable to delete post';
        throw error;
      } finally {
        this.deleting = false;
      }
    }
  }
});
