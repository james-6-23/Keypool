import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from './App';
import { isTauri } from '@/lib/ipc';
// Side-effect import: initialises i18next before any component renders, so the
// first paint is already in a language rather than flashing keys.
import '@/lib/i18n';
import './index.css';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
      staleTime: 2000,
    },
  },
});

// The native window paints macOS sidebar vibrancy behind a transparent
// webview; only then may the shell drop its opaque backgrounds.
if (isTauri() && /Mac/i.test(navigator.userAgent)) {
  document.documentElement.classList.add('vibrancy');
}

const root = document.getElementById('root');
if (!root) throw new Error('#root is missing from index.html');

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </React.StrictMode>,
);
