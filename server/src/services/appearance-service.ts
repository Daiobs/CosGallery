import { z } from 'zod';

import {
  APP_ACCENT_COLOR_SETTING_KEY,
  APP_DEFAULT_THEME_SETTING_KEY
} from '../constants/app-setting-keys.js';
import { appSettingsRepository } from '../db/repositories.js';
import { ACCENT_COLORS, DEFAULT_ACCENT_COLOR, parseAccentColor, type AccentColor } from '../types/accent-color.js';

export const THEME_MODES = ['system', 'light', 'dark'] as const;
export type ThemeMode = typeof THEME_MODES[number];
export const DEFAULT_THEME_MODE: ThemeMode = 'system';

export const appearanceSchema = z.object({
  theme: z.enum(THEME_MODES),
  accent: z.enum(ACCENT_COLORS)
}).strict();

export interface AppearanceSettings {
  theme: ThemeMode;
  accent: AccentColor;
}

/** A missing/obsolete theme setting uses system without mutating app_settings. */
export function parseThemeMode(value: string | null): ThemeMode {
  return (THEME_MODES as readonly string[]).includes(value ?? '') ? value as ThemeMode : DEFAULT_THEME_MODE;
}

export function getAppearance(): AppearanceSettings {
  const storedTheme = appSettingsRepository.get(APP_DEFAULT_THEME_SETTING_KEY);
  const storedAccent = appSettingsRepository.get(APP_ACCENT_COLOR_SETTING_KEY);

  return {
    theme: parseThemeMode(storedTheme),
    accent: storedAccent === null ? DEFAULT_ACCENT_COLOR : parseAccentColor(storedAccent)
  };
}

export function saveAppearance(value: unknown): AppearanceSettings {
  const appearance = appearanceSchema.parse(value);
  appSettingsRepository.set(APP_DEFAULT_THEME_SETTING_KEY, appearance.theme);
  appSettingsRepository.set(APP_ACCENT_COLOR_SETTING_KEY, appearance.accent);
  return appearance;
}
