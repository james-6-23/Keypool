import { currentLocale } from '@/lib/i18n';

import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatUptime(totalSecs: number): string {
  if (totalSecs <= 0) return '0s';
  const days = Math.floor(totalSecs / 86400);
  const hours = Math.floor((totalSecs % 86400) / 3600);
  const minutes = Math.floor((totalSecs % 3600) / 60);
  const secs = Math.floor(totalSecs % 60);
  const parts: string[] = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (minutes) parts.push(`${minutes}m`);
  if (!days && !hours) parts.push(`${secs}s`);
  return parts.join(' ');
}

/**
 * Compact relative time, e.g. "3m ago" / "3 分钟前".
 *
 * Takes `t` rather than importing i18n, so this file stays a leaf with no
 * dependency on the translation layer — and so the unit tests can pass a stub
 * and assert on shape rather than on whichever locale happens to be loaded.
 */
export function formatRelative(
  t: (key: string, opts?: Record<string, unknown>) => string,
  iso: string | null,
  now = Date.now(),
): string {
  if (iso === null) return t('time.never');
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return t('time.never');
  const deltaSecs = Math.round((now - then) / 1000);
  if (deltaSecs < 0) return t('time.future');
  if (deltaSecs < 5) return t('time.justNow');
  if (deltaSecs < 60) return t('time.secsAgo', { n: deltaSecs });
  const minutes = Math.floor(deltaSecs / 60);
  if (minutes < 60) return t('time.minsAgo', { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('time.hoursAgo', { n: hours });
  const days = Math.floor(hours / 24);
  return t('time.daysAgo', { n: days });
}

/** Seconds remaining until an ISO timestamp; 0 once it has passed. */
export function secondsUntil(iso: string | null, now = Date.now()): number {
  if (iso === null) return 0;
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return 0;
  return Math.max(0, Math.round((then - now) / 1000));
}

export function formatNumber(value: number): string {
  return value.toLocaleString(currentLocale());
}

/** 1234 -> "1.2k", 1234567 -> "1.2M". Used in dense table cells. */
export function formatCompact(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

export function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString('en-GB', { hour12: false });
}

export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.toLocaleDateString('en-CA')} ${date.toLocaleTimeString('en-GB', { hour12: false })}`;
}
