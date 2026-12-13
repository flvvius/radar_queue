import { useSyncExternalStore } from 'react';

/**
 * Fan-side notification history (Social → Notificări). Toasts vanish after a few seconds;
 * every one shown (voucher push, notice, squad ping, friend check-in) is kept here on the
 * phone so the fan can read it again. Local only: nothing leaves the device.
 */
export type NotificationKind = 'voucher' | 'squad' | 'info';

export interface NotificationEntry {
  id: string;
  title: string;
  body: string;
  kind: NotificationKind;
  atMs: number;
  venueId?: string;
  /** English text when it was known at record time; title/body are Romanian then. */
  en?: { title: string; body: string };
}

const KEY = 'qr_notification_history_v1';
export const MAX_HISTORY = 50;

let cache: NotificationEntry[] | null = null;
const listeners = new Set<() => void>();

function load(): NotificationEntry[] {
  if (cache) return cache;
  try {
    const raw = localStorage.getItem(KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    cache = Array.isArray(parsed)
      ? (parsed as NotificationEntry[]).filter((e) => e && typeof e.id === 'string' && typeof e.title === 'string')
      : [];
  } catch {
    cache = [];
  }
  return cache;
}

function save(next: NotificationEntry[]) {
  cache = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // private mode or full storage: the history still lives for this session
  }
  for (const l of listeners) l();
}

/** Adds a notification (newest first). The same id is recorded once. */
export function recordNotification(entry: Omit<NotificationEntry, 'atMs'> & { atMs?: number }): void {
  if (!entry.title.trim()) return;
  const list = load();
  if (list.some((e) => e.id === entry.id)) return;
  save([{ ...entry, atMs: entry.atMs ?? Date.now() }, ...list].slice(0, MAX_HISTORY));
}

export function clearNotificationHistory(): void {
  save([]);
}

export function getNotificationHistory(): NotificationEntry[] {
  return load();
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useNotificationHistory(): NotificationEntry[] {
  return useSyncExternalStore(subscribe, load, load);
}

/** Test hook: forget the in-memory copy so the next read comes from storage. */
export function resetNotificationHistoryCache(): void {
  cache = null;
}
