/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
  // Tauri prints its own output; don't let Vite wipe it.
  clearScreen: false,
  server: {
    port: 1420,
    // tauri.conf devUrl points at 1420 — silently moving ports breaks the app.
    strictPort: true,
    watch: {
      // Rust sources and cargo output churn constantly during `tauri dev`.
      ignored: ['**/src-tauri/**', '**/target/**'],
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    css: false,
  },
});
