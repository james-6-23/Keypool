/**
 * Keeps i18next pointed at `Settings.language`.
 *
 * `i18n.ts` starts from a guess at `navigator.language` so the first paint is
 * not blank, but that guess is only a guess — the stored setting is the
 * authority (CONTRACT.md §3.1). This runs once settings arrive and on every
 * later change, including one made by the backend, which reaches us as
 * `settings:updated` and lands in the same query cache.
 */

import { useEffect } from 'react';
import { useSettings } from '@/hooks/useIpc';
import { setLanguage } from '@/lib/i18n';

export function useLanguageSync(): void {
  const { data } = useSettings();
  const language = data?.language;

  useEffect(() => {
    if (language) setLanguage(language);
  }, [language]);
}
