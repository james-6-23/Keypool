/**
 * i18n setup. CONTRACT.md §3.2.0.
 *
 * The language comes from `Settings.language`, not from the OS. System locale
 * and "what language do I want to read this tool in" are different questions —
 * plenty of developers run macOS in English while preferring a Chinese
 * technical UI. `navigator.language` is consulted exactly once, to pick a
 * sensible default before any settings exist; after that the setting wins.
 *
 * What is translated and what is not is a contract rule, not a style choice.
 * Labels, buttons, prose and error sentences are translated. Discriminator
 * values — `errorKind`, `origin`, `status` — are *data*, and translating them
 * would force the UI to branch on translated text, which §3.1 forbids. Model
 * names, endpoint paths, key masks and cursors are likewise data.
 */

import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

import en from '@/locales/en.json';
import zhCN from '@/locales/zh-CN.json';
import type { Language } from '@/lib/ipc/types';

export const LANGUAGES: ReadonlyArray<{ value: Language; label: string }> = [
  // Each language is named in itself: someone who has landed in the wrong one
  // needs to recognise their own, not read a translation of its name.
  { value: 'zh-CN', label: '简体中文' },
  { value: 'en', label: 'English' },
];

/**
 * Only ever used before settings load. Anything Chinese-ish gets Chinese;
 * everything else gets English, which is the safer default for a language we
 * have no translation for.
 */
export function guessLanguage(
  nav: string | undefined = globalThis.navigator?.language,
): Language {
  return nav?.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
}

void i18n.use(initReactI18next).init({
  resources: {
    'zh-CN': { translation: zhCN },
    en: { translation: en },
  },
  lng: guessLanguage(),
  // English rather than nothing: a key missing from zh-CN should show the
  // English sentence, not the raw key. A visible untranslated string is a bug
  // report; `keys.table.header.lastUsed` on screen is a puzzle.
  fallbackLng: 'en',
  interpolation: { escapeValue: false },
  // The default would swallow a key containing a dot in its *value*; we only
  // use dots as namespace separators, so this stays on, but returnNull off
  // keeps `t()` typed as string.
  returnNull: false,
});

function syncDocumentLang(lang: string): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = lang === 'zh-CN' ? 'zh-CN' : 'en';
  }
}

syncDocumentLang(i18n.language);
i18n.on('languageChanged', syncDocumentLang);

export function setLanguage(lang: Language): void {
  if (i18n.language !== lang) void i18n.changeLanguage(lang);
  syncDocumentLang(lang);
}

/** For `toLocaleString` — the UI must not show `Jul 29, 2026` in a Chinese UI. */
export function currentLocale(): string {
  return i18n.language === 'zh-CN' ? 'zh-CN' : 'en-US';
}

export { i18n };
export { useTranslation } from 'react-i18next';
