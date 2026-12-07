import type { KeyProvider } from '@/lib/ipc/types';

/**
 * A short-lived navigation request from an operational summary to the key
 * table.  These values describe a user-facing view, rather than a backend
 * query, so adding one never changes the IPC contract.
 */
export const KEY_LIST_VIEWS = [
  'all',
  'active',
  'cooling',
  'dead',
  'disabled',
  'claudeAvailable',
  'claudeRoutable',
  'modelAvailable',
  'claudeNeedsCheck',
  'creditsRefreshFailed',
] as const;

export type KeyListView = (typeof KEY_LIST_VIEWS)[number];
export type KeyProviderFilter = 'all' | KeyProvider;

/**
 * `id` distinguishes two clicks on the same dashboard metric.  The Keys view
 * can therefore re-apply the requested filters even when it is already open.
 */
export interface KeyListViewIntent {
  id: number;
  view: KeyListView;
}
