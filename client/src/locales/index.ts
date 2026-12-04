import { createI18n } from 'vue-i18n';

import zh from './zh.json';

export const SUPPORTED_LOCALES = ['en', 'es', 'zh'] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];
export const DEFAULT_LOCALE: SupportedLocale = 'zh';
export type LocaleMessages = typeof zh;

const localeMessagesRegistry: Partial<Record<SupportedLocale, LocaleMessages>> = {
  zh
};
const loadedLocales = new Set<SupportedLocale>([DEFAULT_LOCALE]);
const pendingLocaleLoads = new Map<SupportedLocale, Promise<void>>();

export function resolveSupportedLocale(locale: string | null | undefined): SupportedLocale | null {
  if (!locale) {
    return null;
  }

  const normalizedLocale = locale.trim().replace(/_/g, '-').toLowerCase();
  if (!normalizedLocale) {
    return null;
  }

  if ((SUPPORTED_LOCALES as readonly string[]).includes(normalizedLocale)) {
    return normalizedLocale as SupportedLocale;
  }

  const [baseLocale] = normalizedLocale.split('-');
  if (baseLocale && (SUPPORTED_LOCALES as readonly string[]).includes(baseLocale)) {
    return baseLocale as SupportedLocale;
  }

  return null;
}

export function resolvePreferredLocale(...candidates: Array<string | null | undefined>): SupportedLocale {
  for (const candidate of candidates) {
    const locale = resolveSupportedLocale(candidate);
    if (locale) {
      return locale;
    }
  }

  return DEFAULT_LOCALE;
}

export function syncDocumentLanguage(locale: SupportedLocale) {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : locale;
  }
}

export function createFoldergramI18n(locale: SupportedLocale = DEFAULT_LOCALE) {
  return createI18n({
    legacy: false,
    locale,
    fallbackLocale: DEFAULT_LOCALE,
    messages: { ...localeMessagesRegistry } as Record<string, LocaleMessages>
  });
}

export const i18n = createFoldergramI18n();

export function isLocaleLoaded(locale: SupportedLocale): boolean {
  return loadedLocales.has(locale);
}

export function registerLocaleMessages(locale: SupportedLocale, localeMessages: LocaleMessages) {
  localeMessagesRegistry[locale] = localeMessages;
  i18n.global.setLocaleMessage(locale, localeMessages);
  loadedLocales.add(locale);
}

export async function loadLocaleMessages(locale: SupportedLocale): Promise<void> {
  if (loadedLocales.has(locale)) {
    return;
  }
  let pending = pendingLocaleLoads.get(locale);
  if (!pending) {
    const loader = locale === 'en'
      ? () => import('./en.json')
      : () => import('./es.json');
    pending = loader()
      .then((module) => {
        registerLocaleMessages(locale, module.default as LocaleMessages);
      })
      .finally(() => {
        pendingLocaleLoads.delete(locale);
      });
    pendingLocaleLoads.set(locale, pending);
  }
  await pending;
}
