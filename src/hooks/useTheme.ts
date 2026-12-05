import { useCallback, useEffect, useState } from 'react';
import { isTauri } from '@/lib/ipc';

export type Theme = 'dark' | 'light';

const STORAGE_KEY = 'keypool:theme';

/**
 * Theme lives in localStorage, not in `Settings`. CONTRACT.md §3.1 has no
 * theme field and this is pure presentation, so it does not need to round-trip
 * through the backend.
 */
export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => {
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored === 'light' ? 'light' : 'dark';
  });

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    localStorage.setItem(STORAGE_KEY, theme);
    // The sidebar vibrancy material follows the native window appearance,
    // not CSS, so keep the window in step with the in-app theme.
    if (isTauri()) {
      void import('@tauri-apps/api/window')
        .then(({ getCurrentWindow }) => getCurrentWindow().setTheme(theme))
        .catch(() => {
          // Appearance sync is cosmetic; never surface it as an error.
        });
    }
  }, [theme]);

  const toggle = useCallback(() => {
    setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
  }, []);

  return [theme, toggle];
}
