import { defineStore } from 'pinia';

import { fetchAppearance, updateAppearance } from '../api/gallery';
import {
  ACCENT_COLORS,
  type AccentColor,
  type AppearanceSettings,
  type BrowserTheme,
  type InstanceTheme
} from '../types/api';
import { useAppStore } from './app';
import { useAuthStore } from './auth';

export type { AccentColor, AppearanceSettings, BrowserTheme, InstanceTheme };

const THEME_STORAGE_KEY = 'foldergram-theme';
const APPEARANCE_REQUEST_TIMEOUT_MS = 5000;

function normalizeInstanceTheme(value: unknown): InstanceTheme {
  return value === 'system' || value === 'light' || value === 'dark' ? value : 'system';
}

function normalizeAccent(value: unknown): AccentColor {
  return ACCENT_COLORS.includes(value as AccentColor) ? (value as AccentColor) : 'purple';
}

export const useAppearanceStore = defineStore('appearance', {
  state: () => ({
    theme: 'system' as InstanceTheme,
    accent: 'purple' as AccentColor,
    browserTheme: 'instance' as BrowserTheme,
    browserSaveFailed: false,
    ready: false,
    loading: false,
    saving: false,
    error: '',
    revision: 0
  }),
  actions: {
    initialize() {
      try {
        const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
        this.browserTheme = saved === 'system' || saved === 'light' || saved === 'dark' ? saved : 'instance';
      } catch {
        // Use the instance default when browser storage is unavailable.
      }
      this.render();
    },

    setBrowserTheme(theme: BrowserTheme): boolean {
      this.browserTheme = theme;
      try {
        if (theme === 'instance') {
          window.localStorage.removeItem(THEME_STORAGE_KEY);
        } else {
          window.localStorage.setItem(THEME_STORAGE_KEY, theme);
        }
        this.browserSaveFailed = false;
      } catch {
        this.browserSaveFailed = true;
      }
      this.render();
      return !this.browserSaveFailed;
    },

    apply(value: AppearanceSettings) {
      const nextTheme = normalizeInstanceTheme(value.theme);
      const nextAccent = normalizeAccent(value.accent);
      if (this.ready && this.theme === nextTheme && this.accent === nextAccent) {
        return;
      }
      this.revision += 1;
      this.theme = nextTheme;
      this.accent = nextAccent;
      this.ready = true;
      this.render();
    },

    render() {
      const effectiveTheme = this.browserTheme === 'instance' ? this.theme : this.browserTheme;
      const prefersDark =
        typeof window !== 'undefined' && typeof window.matchMedia === 'function'
          ? window.matchMedia('(prefers-color-scheme: dark)').matches
          : false;
      const dark = effectiveTheme === 'dark' || (effectiveTheme === 'system' && prefersDark);
      const appStore = useAppStore();
      document.documentElement.dataset.accent = this.accent;
      appStore.setTheme(dark ? 'dark' : 'light');
      appStore.setAccentColor(this.accent);
    },

    async load() {
      if (this.loading || this.saving) return;
      const revision = this.revision;
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), APPEARANCE_REQUEST_TIMEOUT_MS);
      this.loading = true;
      try {
        const value = await fetchAppearance({ signal: controller.signal });
        if (!this.saving && this.revision === revision) {
          this.apply(value);
        }
      } catch {
        // Preserve the last appearance during connection failures.
      } finally {
        window.clearTimeout(timeout);
        this.loading = false;
      }
    },

    async save(value: AppearanceSettings): Promise<boolean> {
      if (!useAuthStore().canAccessSettings || this.saving || !this.ready) return false;
      this.revision += 1;
      this.saving = true;
      this.error = '';
      try {
        this.apply(await updateAppearance(value));
        return true;
      } catch {
        this.error = 'appearance.saveError';
        return false;
      } finally {
        this.saving = false;
      }
    }
  }
});
