import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { isTauri } from '@/lib/ipc';

export type Theme = 'dark' | 'light';

const STORAGE_KEY = 'keypool:theme';

/**
 * Theme lives in localStorage, not in `Settings`. CONTRACT.md §3.1 has no
 * theme field and this is pure presentation, so it does not need to round-trip
 * through the backend.
 *
 * A single module-level store keeps every `useTheme()` caller (sidebar footer,
 * ⌘K palette, Toaster) in sync — toggling from one place updates them all.
 */
function readStoredTheme(): Theme {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

let currentTheme: Theme = readStoredTheme();
const listeners = new Set<() => void>();

function applyTheme(theme: Theme, persist = true) {
  document.documentElement.classList.toggle('dark', theme === 'dark');
  if (persist) {
    try {
      localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      /* private mode */
    }
  }
  // The sidebar/popover vibrancy material follows the native window appearance,
  // not CSS, so keep every Tauri window in step with the in-app theme.
  if (isTauri()) {
    void import('@tauri-apps/api/window')
      .then(({ getCurrentWindow }) => getCurrentWindow().setTheme(theme))
      .catch(() => {
        // Appearance sync is cosmetic; never surface it as an error.
      });
  }
}

function setTheme(theme: Theme, persist = true) {
  if (theme === currentTheme) return;
  currentTheme = theme;
  applyTheme(theme, persist);
  for (const listener of listeners) listener();
}

// Keep separate Tauri windows (main workbench <-> menu bar popover) in sync
// whenever either window writes `keypool:theme` into shared localStorage.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== STORAGE_KEY) return;
    const next: Theme = event.newValue === 'light' ? 'light' : 'dark';
    setTheme(next, false);
  });
}

/**
 * Apply the stored theme class synchronously, before React's first render.
 * `index.html` hardcodes `class="dark"` and the production CSP forbids an
 * inline boot script, so `main.tsx` calls this on module evaluation —
 * otherwise light-theme users see a dark flash until the lazy App chunk
 * loads and `useTheme`'s effect runs.
 */
export function bootTheme(): void {
  if (typeof document === 'undefined') return;
  document.documentElement.classList.toggle('dark', currentTheme === 'dark');
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getSnapshot = () => currentTheme;

export function useTheme(): [Theme, () => void] {
  const theme = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // Ensure the DOM reflects the stored theme on first mount.
  useEffect(() => {
    applyTheme(currentTheme);
  }, []);

  const toggle = useCallback(() => {
    setTheme(currentTheme === 'dark' ? 'light' : 'dark');
  }, []);

  return [theme, toggle];
}
