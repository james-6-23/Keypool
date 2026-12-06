import React, { lazy, Suspense } from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { isTauri } from '@/lib/ipc';
import { bootTheme } from '@/hooks/useTheme';
import { ErrorBoundary, RootErrorFallback } from '@/components/ErrorBoundary';
// Side-effect import: initialises i18next before any component renders, so the
// first paint is already in a language rather than flashing keys.
import '@/lib/i18n';
import './index.css';

// Before anything renders: avoid a dark flash for light-theme users.
bootTheme();

const App = lazy(() => import('./App').then((m) => ({ default: m.App })));
const PopoverApp = lazy(() =>
  import('./popover/PopoverApp').then((m) => ({ default: m.PopoverApp })),
);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
      staleTime: 2000,
    },
  },
});

const isPopoverWindow =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('window') === 'popover';

if (isPopoverWindow) {
  document.documentElement.classList.add('popover-window');
}

// The native window paints macOS sidebar/popover vibrancy behind a transparent
// webview; only then may the shell drop its opaque backgrounds.
if (isTauri() && /Mac/i.test(navigator.userAgent)) {
  document.documentElement.classList.add('vibrancy');
}

const root = document.getElementById('root');
if (!root) throw new Error('#root is missing from index.html');

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <ErrorBoundary
      name="root"
      fallback={(props) => <RootErrorFallback {...props} />}
    >
      <QueryClientProvider client={queryClient}>
        <Suspense fallback={null}>
          {isPopoverWindow ? <PopoverApp /> : <App />}
        </Suspense>
      </QueryClientProvider>
    </ErrorBoundary>
  </React.StrictMode>,
);
