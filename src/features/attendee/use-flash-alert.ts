import { useEffect, useRef } from 'react';
import { postToHost } from '@/lib/host-bridge';
import { countRo } from '@/lib/ro-plural';

/*
 * Tells a nearby fan once when a flash activation starts: an in-app notice on any tab, plus a
 * notify request to the festival app (it shows a push when the WebView is in the background).
 * Only activations whose nearVenueIds include the fan's zone; no zone known, no alert.
 */

interface FlashStart {
  id: string;
  perkRo: string;
  sponsorName: string;
  spotVenueId: string;
  spotName: string;
  walkMin: number;
  endsAtMs: number;
  slotsLeft: number;
  nearVenueIds: string[];
}

const SEEN_KEY = 'qr_flash_seen';
const POLL_MS = 10_000;

function readSeen(): Set<string> {
  try {
    const raw = sessionStorage.getItem(SEEN_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

function writeSeen(seen: Set<string>): void {
  try {
    sessionStorage.setItem(SEEN_KEY, JSON.stringify([...seen].slice(-50)));
  } catch {
    // private mode: alerts may repeat after a reload
  }
}

/** Pure pick so it is easy to reason about: new, live, near and not full */
export function newNearbyFlashes(items: FlashStart[], zoneId: string | null, seen: Set<string>, nowMs: number): FlashStart[] {
  if (!zoneId) return [];
  return items.filter((a) => !seen.has(a.id) && a.endsAtMs > nowMs && a.slotsLeft > 0 && a.nearVenueIds.includes(zoneId));
}

export function useFlashAlert(opts: {
  zoneId: string | null;
  isOnline: boolean;
  onAlert: (title: string, body: string, venueId: string) => void;
}): void {
  const { zoneId, isOnline, onAlert } = opts;
  const seenRef = useRef<Set<string>>(readSeen());
  const alertRef = useRef(onAlert);
  alertRef.current = onAlert;

  useEffect(() => {
    if (!isOnline || !zoneId) return;
    let alive = true;
    const check = async () => {
      try {
        const res = await fetch('/api/flash');
        const d = (await res.json()) as { ok: boolean; serverTimeMs?: number; activations?: FlashStart[] };
        if (!alive || !d.ok) return;
        const fresh = newNearbyFlashes(d.activations ?? [], zoneId, seenRef.current, d.serverTimeMs ?? Date.now());
        for (const a of fresh) seenRef.current.add(a.id);
        if (!fresh.length) return;
        writeSeen(seenRef.current);
        const a = fresh[0]!;
        const title = `Activare flash · ${a.sponsorName}`;
        const body = `${a.perkRo} la ${a.spotName} · ${a.walkMin} min pe jos · ${countRo(a.slotsLeft, 'loc liber', 'locuri libere')}`;
        alertRef.current(title, body, a.spotVenueId);
        postToHost({ type: 'qr:notify-request', payload: { kind: 'flash_activation', title, body, targetFeatureId: a.spotVenueId } });
        try {
          navigator.vibrate?.(120);
        } catch {
          // no vibration support
        }
      } catch {
        // offline or server busy: try again next tick
      }
    };
    void check();
    const t = setInterval(() => void check(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [isOnline, zoneId]);
}
