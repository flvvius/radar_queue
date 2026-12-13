import type { ReactElement } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { MapPin, X } from 'lucide-react';
import type { SquadGroup, SquadMember } from '@/engine/types';
import { zoneOfVenue } from './fan-format';
import { fanText, getFanPrefs, useFanPrefs, type FanText } from '@/lib/fan-prefs';
import { recordNotification } from './notification-history';
import { toast as sonnerToast } from 'sonner';
import './squad-activity.css';
import { zoneText } from '@/engine/place-label';

/** Maximum age (30 min) for a friend check-in before location becomes unknown / expired. */
export const CHECKIN_MAX_AGE_MS = 30 * 60 * 1000;

/** Explicit user-initiated check-in sources only (purchases / vouchers never trigger alerts). */
const EXPLICIT_CHECKIN_SOURCES: ReadonlySet<SquadMember['source']> = new Set([
  'qr_poster',
  'self_confirm',
]);

const MUTE_KEY_PREFIX = 'qr_squad_alerts_muted_v1:';
const TRACKER_KEY_PREFIX = 'qr_squad_activity_seen_v1:';
const TOAST_AUTO_DISMISS_MS = 6500;
const MAX_SEEN_KEYS = 64;
const MAX_QUEUED_TOASTS = 5;

export function isExplicitCheckinSource(source: SquadMember['source'] | string | undefined): boolean {
  return typeof source === 'string' && EXPLICIT_CHECKIN_SOURCES.has(source as SquadMember['source']);
}

/** True iff the member has a valid, non-expired (<= 30 min) shared zone. */
export function isMemberLocationKnown(
  member: Pick<SquadMember, 'checkedInAtMs' | 'lastZoneId'>,
  nowMs: number,
): boolean {
  if (!member.checkedInAtMs || member.checkedInAtMs <= 0) return false;
  if (!member.lastZoneId) return false;
  return nowMs - member.checkedInAtMs <= CHECKIN_MAX_AGE_MS;
}

/* ---------- Shared local alert mute store (syncs SquadTab <-> SquadActivity) ---------- */

const muteFallback = new Map<string, boolean>();
const muteListeners = new Set<() => void>();

function notifyMuteListeners(): void {
  for (const fn of muteListeners) fn();
}

export function getSquadAlertsMuted(squadId: string | null): boolean {
  if (!squadId) return false;
  try {
    const raw = localStorage.getItem(`${MUTE_KEY_PREFIX}${squadId}`);
    if (raw === '1') return true;
    if (raw === '0') return false;
  } catch {
    // fallback to in-memory map
  }
  return muteFallback.get(squadId) ?? false;
}

export function setSquadAlertsMuted(squadId: string, muted: boolean): void {
  if (!squadId) return;
  muteFallback.set(squadId, muted);
  try {
    localStorage.setItem(`${MUTE_KEY_PREFIX}${squadId}`, muted ? '1' : '0');
  } catch {
    // ignore storage quota / private mode
  }
  notifyMuteListeners();
}

/* ---------- Persisted per-squad seen-checkins tracker (handles reconnect & reload) ---------- */

interface PersistedSquadTracker {
  squadId: string;
  expiresAtMs: number;
  initializedAtMs: number;
  seenByMember: Record<string, number>;
  seenKeys: string[];
}

const trackerMemory = new Map<string, PersistedSquadTracker>();

function loadTracker(squadId: string, nowMs: number): PersistedSquadTracker | null {
  const mem = trackerMemory.get(squadId);
  if (mem) {
    if (mem.expiresAtMs <= nowMs) {
      trackerMemory.delete(squadId);
      return null;
    }
    return mem;
  }
  try {
    const raw = localStorage.getItem(`${TRACKER_KEY_PREFIX}${squadId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedSquadTracker>;
    if (
      parsed.squadId !== squadId ||
      typeof parsed.expiresAtMs !== 'number' ||
      parsed.expiresAtMs <= nowMs ||
      typeof parsed.initializedAtMs !== 'number' ||
      !parsed.seenByMember ||
      typeof parsed.seenByMember !== 'object'
    ) {
      localStorage.removeItem(`${TRACKER_KEY_PREFIX}${squadId}`);
      return null;
    }
    const clean: PersistedSquadTracker = {
      squadId,
      expiresAtMs: parsed.expiresAtMs,
      initializedAtMs: parsed.initializedAtMs,
      seenByMember: { ...parsed.seenByMember },
      seenKeys: Array.isArray(parsed.seenKeys) ? parsed.seenKeys.slice(-MAX_SEEN_KEYS) : [],
    };
    trackerMemory.set(squadId, clean);
    return clean;
  } catch {
    return null;
  }
}

function saveTracker(tracker: PersistedSquadTracker): void {
  const trimmed: PersistedSquadTracker = {
    ...tracker,
    seenKeys: tracker.seenKeys.slice(-MAX_SEEN_KEYS),
  };
  trackerMemory.set(tracker.squadId, trimmed);
  try {
    localStorage.setItem(`${TRACKER_KEY_PREFIX}${tracker.squadId}`, JSON.stringify(trimmed));
  } catch {
    // ignore storage errors
  }
}

/** Removes local mute & check-in notification tracking when leaving or expiring a squad. */
export function clearSquadLocalState(squadId: string | null | undefined): void {
  if (!squadId) return;
  trackerMemory.delete(squadId);
  muteFallback.delete(squadId);
  try {
    localStorage.removeItem(`${TRACKER_KEY_PREFIX}${squadId}`);
    localStorage.removeItem(`${MUTE_KEY_PREFIX}${squadId}`);
  } catch {
    // ignore
  }
  notifyMuteListeners();
}

function pruneStaleTrackers(activeSquadId: string | null, nowMs: number): void {
  for (const [id, entry] of trackerMemory.entries()) {
    if ((activeSquadId && id !== activeSquadId) || entry.expiresAtMs <= nowMs) {
      clearSquadLocalState(id);
    }
  }
  try {
    const keysToDelete: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (k.startsWith(TRACKER_KEY_PREFIX)) {
        const id = k.slice(TRACKER_KEY_PREFIX.length);
        if (activeSquadId && id === activeSquadId) continue;
        const raw = localStorage.getItem(k);
        if (!raw) {
          keysToDelete.push(id);
          continue;
        }
        try {
          const parsed = JSON.parse(raw) as { expiresAtMs?: number };
          if (!parsed.expiresAtMs || parsed.expiresAtMs <= nowMs || activeSquadId !== null) {
            keysToDelete.push(id);
          }
        } catch {
          keysToDelete.push(id);
        }
      }
    }
    for (const id of keysToDelete) clearSquadLocalState(id);
  } catch {
    // ignore
  }
}

export function useSquadAlertsMuted(squadId: string | null): [boolean, (muted: boolean) => void] {
  const [muted, setMutedState] = useState<boolean>(() => getSquadAlertsMuted(squadId));

  useEffect(() => {
    setMutedState(getSquadAlertsMuted(squadId));
    const sync = () => setMutedState(getSquadAlertsMuted(squadId));
    muteListeners.add(sync);
    const onStorage = (e: StorageEvent) => {
      if (!e.key || (squadId && e.key === `${MUTE_KEY_PREFIX}${squadId}`)) sync();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      muteListeners.delete(sync);
      window.removeEventListener('storage', onStorage);
    };
  }, [squadId]);

  const update = useCallback(
    (nextMuted: boolean) => {
      if (!squadId) return;
      setSquadAlertsMuted(squadId, nextMuted);
    },
    [squadId],
  );

  return [muted, update];
}

/* ---------- Formatting helpers ---------- */

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function formatCheckinAge(ageMs: number, t: FanText): string {
  const sec = Math.max(0, Math.floor(ageMs / 1000));
  if (sec < 10) return t.L('chiar acum', 'just now');
  if (sec < 60) return t.L(`acum ${sec} s`, `${sec} s ago`);
  const min = Math.floor(sec / 60);
  return t.L(`acum ${min} min`, `${min} min ago`);
}

function sourceLabel(source: SquadMember['source'], t: FanText): string {
  return source === 'qr_poster' ? t.L('Poster QR', 'QR poster') : t.L('Check-in manual', 'Manual check-in');
}

/* ---------- Foreground toast component ---------- */

interface CheckinNotification {
  key: string;
  squadId: string;
  memberId: string;
  displayName: string;
  swatch: string;
  zoneId: string;
  zoneName: string;
  source: SquadMember['source'];
  checkedInAtMs: number;
}

export interface SquadActivityProps {
  squad: SquadGroup | null;
  deviceId: string;
  serverTimeMs: number;
  /** Optional: coordinator may wire tapping the toast to open the zone on the map. */
  onSelectZone?: (zoneId: string) => void;
}

/**
 * Foreground check-in toast for Squad friends, mounted across AttendeeApp tabs.
 * Derives notifications strictly from explicit per-friend changes to checkedInAtMs,
 * deduplicates across snapshots/reconnects, suppresses on first join and when muted,
 * and enforces the 30-minute check-in & squad expiry windows locally.
 */
export function SquadActivity({
  squad,
  deviceId,
  serverTimeMs,
  onSelectZone,
}: SquadActivityProps) {
  const t = useFanPrefs();
  // Anchor server clock so local time advances cleanly offline and matches serverTimeMs online.
  const clockAnchorRef = useRef<{ serverMs: number; clientMs: number } | null>(null);
  if (serverTimeMs > 0) {
    if (!clockAnchorRef.current || clockAnchorRef.current.serverMs !== serverTimeMs) {
      clockAnchorRef.current = { serverMs: serverTimeMs, clientMs: Date.now() };
    }
  }

  const getNowMs = useCallback((): number => {
    const anchor = clockAnchorRef.current;
    if (!anchor) return Date.now();
    return anchor.serverMs + Math.max(0, Date.now() - anchor.clientMs);
  }, []);

  const activeSquadId = squad?.squadId ?? null;
  const [alertsMuted] = useSquadAlertsMuted(activeSquadId);
  const [queue, setQueue] = useState<CheckinNotification[]>([]);
  const [, setAgeTick] = useState(0);
  const [isVisible, setIsVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
  );
  const lastTrackedSquadIdRef = useRef<string | null>(null);
  const lastIdlePruneRef = useRef(0);

  // Track foreground visibility so auto-dismiss pauses while backgrounded.
  useEffect(() => {
    const onVis = () => setIsVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  // Derive notifications whenever squad membership/check-ins or time change.
  useEffect(() => {
    const nowMs = getNowMs();

    // Still bootstrapping before first state snapshot arrives: keep persisted baseline intact.
    if (!squad && serverTimeMs <= 0) return;

    // User left squad, was revoked, or squad expired locally.
    const isMember = Boolean(squad && squad.members.some((m) => m.memberId === deviceId));
    const isExpired = Boolean(squad && squad.expiresAtMs <= nowMs);

    if (!squad || !isMember || isExpired) {
      const prevId = squad?.squadId ?? lastTrackedSquadIdRef.current;
      if (prevId) clearSquadLocalState(prevId);
      // Most fans have no squad: scan storage once a minute, not on every 1 s server tick (#79).
      if (prevId || nowMs - lastIdlePruneRef.current >= 60_000) {
        lastIdlePruneRef.current = nowMs;
        pruneStaleTrackers(null, nowMs);
      }
      lastTrackedSquadIdRef.current = null;
      setQueue((q) => (q.length ? [] : q));
      return;
    }

    // Switched to a different squad: drop old squad's local tracking and toasts.
    if (lastTrackedSquadIdRef.current && lastTrackedSquadIdRef.current !== squad.squadId) {
      clearSquadLocalState(lastTrackedSquadIdRef.current);
      setQueue([]);
    }
    lastTrackedSquadIdRef.current = squad.squadId;

    const existing = loadTracker(squad.squadId, nowMs);

    // First join (no baseline for this squad yet): seed current timestamps without replaying.
    if (!existing) {
      const seenByMember: Record<string, number> = {};
      const seenKeys: string[] = [];
      for (const m of squad.members) {
        if (m.memberId === deviceId) continue;
        const ts = typeof m.checkedInAtMs === 'number' && m.checkedInAtMs > 0 ? m.checkedInAtMs : 0;
        seenByMember[m.memberId] = ts;
        if (ts > 0) seenKeys.push(`${squad.squadId}:${m.memberId}:${ts}`);
      }
      saveTracker({
        squadId: squad.squadId,
        expiresAtMs: squad.expiresAtMs,
        initializedAtMs: nowMs,
        seenByMember,
        seenKeys,
      });
      pruneStaleTrackers(squad.squadId, nowMs);
      return;
    }

    // Compare each friend's checkedInAtMs against the monotonic baseline.
    const seenKeySet = new Set(existing.seenKeys);
    const nextSeenByMember: Record<string, number> = { ...existing.seenByMember };
    const nextSeenKeys = [...existing.seenKeys];
    const incoming: CheckinNotification[] = [];
    const activeMemberMap = new Map<string, SquadMember>();
    let trackerDirty = existing.expiresAtMs !== squad.expiresAtMs;

    for (const m of squad.members) {
      activeMemberMap.set(m.memberId, m);
      if (m.memberId === deviceId) continue;

      const ts = typeof m.checkedInAtMs === 'number' && m.checkedInAtMs > 0 ? m.checkedInAtMs : 0;
      const hadMember = Object.prototype.hasOwnProperty.call(nextSeenByMember, m.memberId);
      const prevTs = hadMember ? nextSeenByMember[m.memberId] : 0;

      if (!hadMember) {
        nextSeenByMember[m.memberId] = ts;
        trackerDirty = true;
      }

      if (ts <= 0) continue;

      const eventKey = `${squad.squadId}:${m.memberId}:${ts}`;
      const isNewerThanBaseline = hadMember ? ts > prevTs : ts > existing.initializedAtMs;

      if (ts > prevTs) {
        nextSeenByMember[m.memberId] = ts;
        trackerDirty = true;
      }

      if (!isNewerThanBaseline || seenKeySet.has(eventKey)) continue;

      seenKeySet.add(eventKey);
      nextSeenKeys.push(eventKey);
      trackerDirty = true;

      if (!isExplicitCheckinSource(m.source)) continue;
      if (!m.lastZoneId) continue;

      const ageMs = nowMs - ts;
      if (ageMs > CHECKIN_MAX_AGE_MS) continue;

      const resolvedZoneName = zoneOfVenue(m.lastZoneId)?.name ?? m.lastZoneName;
      // Muting stops the pop-up only; the history still keeps the check-in, in both languages.
      const prefs = getFanPrefs();
      const ro = fanText({ ...prefs, locale: 'ro' });
      const en = fanText({ ...prefs, locale: 'en' });
      recordNotification({
        id: `checkin-${eventKey}`,
        kind: 'squad',
        title: `${m.displayName} · ${zoneText(resolvedZoneName, 'ro')}`,
        body: `Check-in grup · ${sourceLabel(m.source, ro)}`,
        en: {
          title: `${m.displayName} · ${zoneText(resolvedZoneName, 'en')}`,
          body: `Squad check-in · ${sourceLabel(m.source, en)}`,
        },
        atMs: ts,
      });
      if (alertsMuted) continue;

      incoming.push({
        key: eventKey,
        squadId: squad.squadId,
        memberId: m.memberId,
        displayName: m.displayName,
        swatch: m.swatch,
        zoneId: m.lastZoneId,
        zoneName: resolvedZoneName,
        source: m.source,
        checkedInAtMs: ts,
      });
    }

    if (trackerDirty) {
      saveTracker({
        ...existing,
        expiresAtMs: squad.expiresAtMs,
        seenByMember: nextSeenByMember,
        seenKeys: nextSeenKeys,
      });
    }

    // Reconcile queue: drop revoked/stopped/expired items, supersede per friend, append new.
    setQueue((prev) => {
      if (alertsMuted) return [];
      const filtered = prev.filter((item) => {
        if (item.squadId !== squad.squadId) return false;
        const m = activeMemberMap.get(item.memberId);
        if (!m || !isMemberLocationKnown(m, nowMs)) return false;
        if (nowMs - item.checkedInAtMs > CHECKIN_MAX_AGE_MS) return false;
        return true;
      });
      if (incoming.length === 0) {
        return filtered.length === prev.length ? prev : filtered;
      }
      incoming.sort((a, b) => a.checkedInAtMs - b.checkedInAtMs);
      const next = [...filtered];
      for (const notif of incoming) {
        const idx = next.findIndex((x) => x.memberId === notif.memberId);
        if (idx >= 0) next[idx] = notif;
        else next.push(notif);
      }
      return next.slice(-MAX_QUEUED_TOASTS);
    });
  }, [squad, deviceId, serverTimeMs, alertsMuted, getNowMs]);

  // Immediately clear any visible toast if the user mutes local alerts.
  useEffect(() => {
    if (alertsMuted) setQueue([]);
  }, [alertsMuted]);

  // While a toast is visible, refresh its relative age and enforce 30-min / squad expiry locally.
  const current = queue[0] ?? null;
  useEffect(() => {
    if (!current) return;
    const id = window.setInterval(() => {
      const nowMs = getNowMs();
      if (squad && squad.expiresAtMs <= nowMs) {
        clearSquadLocalState(squad.squadId);
        setQueue([]);
        return;
      }
      setQueue((prev) => prev.filter((item) => nowMs - item.checkedInAtMs <= CHECKIN_MAX_AGE_MS));
      setAgeTick((t) => t + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [current, squad, getNowMs]);

  // Auto-dismiss the visible foreground toast after a short window when in foreground.
  const dismissCurrent = useCallback(() => {
    setQueue((prev) => prev.slice(1));
  }, []);

  useEffect(() => {
    if (!current || !isVisible) return;
    const t = window.setTimeout(dismissCurrent, TOAST_AUTO_DISMISS_MS);
    return () => window.clearTimeout(t);
  }, [current, isVisible, dismissCurrent]);

  // Shown through the shadcn toaster that AttendeeApp mounts. Timing stays ours (auto-dismiss,
  // 30-min / squad expiry); sonner never auto-closes it. One sonner toast per check-in key, so
  // dismissing an old one (a swipe, or the queue moving on) only ever removes that item.
  const shownIdRef = useRef<string | null>(null);
  const nowMs = getNowMs();
  const ageMs = current ? Math.max(0, nowMs - current.checkedInAtMs) : 0;
  const visible = Boolean(current) && !alertsMuted && !(squad && squad.expiresAtMs <= nowMs) && ageMs <= CHECKIN_MAX_AGE_MS;
  const toastId = visible && current ? `squad-${current.key}` : null;
  /** Filled at the end of a render that shows a card; pushed to sonner after the render commits. */
  const pendingRef = useRef<{ id: string; key: string; card: ReactElement } | null>(null);
  pendingRef.current = null;
  useEffect(() => {
    const prev = shownIdRef.current;
    shownIdRef.current = toastId;
    if (prev && prev !== toastId) sonnerToast.dismiss(prev);
    const next = pendingRef.current;
    if (!next) return;
    sonnerToast.custom(() => next.card, {
      id: next.id,
      duration: Infinity,
      onDismiss: () => setQueue((q) => q.filter((item) => item.key !== next.key)),
    });
  });
  useEffect(() => () => {
    if (shownIdRef.current) sonnerToast.dismiss(shownIdRef.current);
  }, []);

  if (!visible || !current || !toastId) return null;

  const extraCount = queue.length - 1;
  const swatch = current.swatch || 'var(--accent)';
  const avatarStyle = {
    background: `color-mix(in srgb, ${swatch} 22%, var(--raised))`,
    boxShadow: `inset 0 0 0 0.5px color-mix(in srgb, ${swatch} 35%, transparent)`,
    color: `color-mix(in srgb, ${swatch} 55%, var(--ink))`,
  };

  const bodyContent = (
    <>
      <span aria-hidden="true" className="sa-toast-avatar" style={avatarStyle}>
        {initialsOf(current.displayName)}
      </span>
      <span className="sa-toast-copy">
        <span className="sa-toast-kicker">
          <MapPin size={12} aria-hidden="true" />
          <span>{t.L('Check-in grup', 'Squad check-in')}</span>
          {extraCount > 0 && <span className="sa-toast-queue-pill num">+{extraCount}</span>}
        </span>
        <span className="sa-toast-title">
          {current.displayName} · {zoneText(current.zoneName, t.locale)}
        </span>
        <span className="sa-toast-meta num">
          {sourceLabel(current.source, t)} ·{' '}
          {/* ticks every second inside sonner's live region: not re-read each time */}
          <span aria-hidden="true">{formatCheckinAge(ageMs, t)}</span>
        </span>
      </span>
    </>
  );

  const key = current.key;
  const card = (
    <div className="sa-toast surface-sheet">
        {onSelectZone ? (
          <button
            type="button"
            className="sa-toast-main"
            onClick={() => {
              onSelectZone(current.zoneId);
              dismissCurrent();
            }}
          >
            {bodyContent}
          </button>
        ) : (
          <div className="sa-toast-main">{bodyContent}</div>
        )}
        <button
          type="button"
          onClick={dismissCurrent}
          aria-label={t.L('Închide notificarea de check-in', 'Close check-in notification')}
          className="qr-btn sa-toast-close"
        >
          <X size={17} />
        </button>
      </div>
  );
  pendingRef.current = { id: toastId, key, card };
  return null;
}

export default SquadActivity;
