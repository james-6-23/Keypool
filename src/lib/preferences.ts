import { useSyncExternalStore } from 'react';
import type { ProbeProfile } from '@/lib/ipc/types';
import type { ReportFormat } from '@/lib/tester/report';

export type DefaultScreenPref = 'dashboard' | 'keys' | 'lab' | 'history';
export type KeysTableDensity = 'compact' | 'comfortable';
export type KeyRevealDurationSecs = 5 | 10 | 30 | 60;
export type DefaultLabProfilePref = Exclude<ProbeProfile, 'custom'>;
export type HistoryLayoutMode = 'split' | 'cards' | 'table' | 'stacked';

export interface UiPreferences {
  defaultScreen: DefaultScreenPref;
  keysTableDensity: KeysTableDensity;
  keyRevealDurationSecs: KeyRevealDurationSecs;
  defaultLabProfile: DefaultLabProfilePref;
  defaultLabConcurrency: number;
  defaultLabAutoTestTop3: boolean;
  defaultReportFormat: ReportFormat;
  labClipboardPeek: boolean;
  historyLayout: HistoryLayoutMode;
  historySplitWidth: number;
  historyStackedHeight: number;
}

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  defaultScreen: 'dashboard',
  keysTableDensity: 'compact',
  keyRevealDurationSecs: 10,
  defaultLabProfile: 'identity',
  defaultLabConcurrency: 3,
  defaultLabAutoTestTop3: false,
  defaultReportFormat: 'telegram',
  labClipboardPeek: true,
  historyLayout: 'split',
  historySplitWidth: 300,
  historyStackedHeight: 224,
};

const STORAGE_KEY = 'keypool:ui-preferences:v1';

const VALID_SCREENS = new Set<DefaultScreenPref>([
  'dashboard',
  'keys',
  'lab',
  'history',
]);
const VALID_DENSITIES = new Set<KeysTableDensity>(['compact', 'comfortable']);
const VALID_REVEAL_SECS = new Set<KeyRevealDurationSecs>([5, 10, 30, 60]);
const VALID_LAB_PROFILES = new Set<DefaultLabProfilePref>([
  'identity',
  'ping',
  'deep',
]);
const VALID_REPORT_FORMATS = new Set<ReportFormat>(['telegram', 'markdown']);
const VALID_HISTORY_LAYOUTS = new Set<HistoryLayoutMode>([
  'split',
  'cards',
  'table',
  'stacked',
]);

function normalizePreferences(raw: unknown): UiPreferences {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_UI_PREFERENCES };
  const obj = raw as Record<string, unknown>;
  const concurrency =
    typeof obj.defaultLabConcurrency === 'number' &&
    Number.isFinite(obj.defaultLabConcurrency)
      ? Math.max(1, Math.min(8, Math.round(obj.defaultLabConcurrency)))
      : DEFAULT_UI_PREFERENCES.defaultLabConcurrency;
  const splitWidth =
    typeof obj.historySplitWidth === 'number' &&
    Number.isFinite(obj.historySplitWidth)
      ? Math.max(240, Math.min(440, Math.round(obj.historySplitWidth)))
      : DEFAULT_UI_PREFERENCES.historySplitWidth;
  const stackedHeight =
    typeof obj.historyStackedHeight === 'number' &&
    Number.isFinite(obj.historyStackedHeight)
      ? Math.max(140, Math.min(380, Math.round(obj.historyStackedHeight)))
      : DEFAULT_UI_PREFERENCES.historyStackedHeight;

  return {
    defaultScreen: VALID_SCREENS.has(obj.defaultScreen as DefaultScreenPref)
      ? (obj.defaultScreen as DefaultScreenPref)
      : DEFAULT_UI_PREFERENCES.defaultScreen,
    keysTableDensity: VALID_DENSITIES.has(
      obj.keysTableDensity as KeysTableDensity,
    )
      ? (obj.keysTableDensity as KeysTableDensity)
      : DEFAULT_UI_PREFERENCES.keysTableDensity,
    keyRevealDurationSecs: VALID_REVEAL_SECS.has(
      obj.keyRevealDurationSecs as KeyRevealDurationSecs,
    )
      ? (obj.keyRevealDurationSecs as KeyRevealDurationSecs)
      : DEFAULT_UI_PREFERENCES.keyRevealDurationSecs,
    defaultLabProfile: VALID_LAB_PROFILES.has(
      obj.defaultLabProfile as DefaultLabProfilePref,
    )
      ? (obj.defaultLabProfile as DefaultLabProfilePref)
      : DEFAULT_UI_PREFERENCES.defaultLabProfile,
    defaultLabConcurrency: concurrency,
    defaultLabAutoTestTop3:
      typeof obj.defaultLabAutoTestTop3 === 'boolean'
        ? obj.defaultLabAutoTestTop3
        : DEFAULT_UI_PREFERENCES.defaultLabAutoTestTop3,
    defaultReportFormat: VALID_REPORT_FORMATS.has(
      obj.defaultReportFormat as ReportFormat,
    )
      ? (obj.defaultReportFormat as ReportFormat)
      : DEFAULT_UI_PREFERENCES.defaultReportFormat,
    labClipboardPeek:
      typeof obj.labClipboardPeek === 'boolean'
        ? obj.labClipboardPeek
        : DEFAULT_UI_PREFERENCES.labClipboardPeek,
    historyLayout: VALID_HISTORY_LAYOUTS.has(
      obj.historyLayout as HistoryLayoutMode,
    )
      ? (obj.historyLayout as HistoryLayoutMode)
      : DEFAULT_UI_PREFERENCES.historyLayout,
    historySplitWidth: splitWidth,
    historyStackedHeight: stackedHeight,
  };
}

function readStoredPreferences(): UiPreferences {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_UI_PREFERENCES };
    return normalizePreferences(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_UI_PREFERENCES };
  }
}

let currentPrefs: UiPreferences = readStoredPreferences();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function getUiPreferences(): UiPreferences {
  return currentPrefs;
}

export function updateUiPreferences(patch: Partial<UiPreferences>): void {
  currentPrefs = normalizePreferences({ ...currentPrefs, ...patch });
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(currentPrefs));
  } catch {
    /* ignore private mode */
  }
  notify();
}

export function resetUiPreferences(): void {
  currentPrefs = { ...DEFAULT_UI_PREFERENCES };
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore private mode */
  }
  notify();
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== STORAGE_KEY) return;
    currentPrefs = readStoredPreferences();
    notify();
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useUiPreferences(): UiPreferences {
  return useSyncExternalStore(subscribe, getUiPreferences, getUiPreferences);
}
