import { useEffect, useRef, useState } from 'react';
import type { IssuedVoucher } from '@/engine/types';
import { postToHost } from '@/lib/host-bridge';
import { countRo } from '@/lib/ro-plural';
import { FLASH_KINDS, isRetiredFlashKind, type FlashKind } from '@/engine/flash-activations';
import { countEn, useFanPrefs } from '@/lib/fan-prefs';
import { placeLabel } from '@/engine/place-label';
import { FLASH_KIND_EN, flashPerk } from './flash-text';
import { subscribeFlash } from './flash-feed';

/*
 * Tells a nearby fan once when a flash activation starts: an in-app notice on any tab, plus a
 * notify request to the festival app (it shows a push when the WebView is in the background).
 * Only activations whose nearVenueIds include the fan's zone; no zone known, no alert.
 * A fan who already holds an active pass (any offer) gets no alert; the activation stays unseen,
 * so the alert comes once the pass is used or expires. Returns the server's view of that pass.
 */

interface FlashStart {
  id: string;
  kind?: FlashKind;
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
    const raw = localStorage.getItem(SEEN_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

function writeSeen(seen: Set<string>): void {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify([...seen].slice(-50)));
  } catch {
    // private mode: alerts may repeat after a reload
  }
}

/** Pure pick so it is easy to reason about: new, live, near and not full */
export function newNearbyFlashes(items: FlashStart[], zoneId: string | null, seen: Set<string>, nowMs: number): FlashStart[] {
  if (!zoneId) return [];
  return items.filter((a) => !seen.has(a.id) && !(a.kind && isRetiredFlashKind(a.kind)) && a.endsAtMs > nowMs && a.slotsLeft > 0 && a.nearVenueIds.includes(zoneId));
}

export function useFlashAlert(opts: {
  zoneId: string | null;
  isOnline: boolean;
  /** The fan holds an active pass the phone already knows about (Campaign or Squad Voucher) */
  hasActivePass: boolean;
  onAlert: (title: string, body: string, venueId: string) => void;
}): IssuedVoucher | null {
  const { zoneId, isOnline, onAlert } = opts;
  const seenRef = useRef<Set<string> | null>(null);
  if (!seenRef.current) seenRef.current = readSeen();
  const alertRef = useRef(onAlert);
  alertRef.current = onAlert;
  const heldRef = useRef(opts.hasActivePass);
  heldRef.current = opts.hasActivePass;
  // Read at alert time so a language switch doesn't restart the poll.
  const prefs = useFanPrefs();
  const tRef = useRef(prefs);
  tRef.current = prefs;
  const [activePass, setActivePass] = useState<IssuedVoucher | null>(null);

  useEffect(() => {
    if (!isOnline) return;
    let alive = true;
    const check = (reply: unknown) => {
      try {
        const d = reply as { ok: boolean; serverTimeMs?: number; activations?: FlashStart[]; activePass?: IssuedVoucher | null };
        const seen = seenRef.current!;
        if (!alive || !d.ok) return;
        setActivePass(d.activePass ?? null);
        if (d.activePass || heldRef.current) return;
        const fresh = newNearbyFlashes(d.activations ?? [], zoneId, seen, d.serverTimeMs ?? Date.now());
        for (const a of fresh) seen.add(a.id);
        if (!fresh.length) return;
        writeSeen(seen);
        const a = fresh[0]!;
        const t = tRef.current;
        const en = a.kind ? FLASH_KIND_EN[a.kind] : undefined;
        const title = `${t.L('Activare flash', 'Flash activation')} · ${a.sponsorName}`;
        const body = t.L(
          `${a.perkRo} la ${a.spotName} · ${a.walkMin} min pe jos · ${countRo(a.slotsLeft, (a.kind && FLASH_KINDS[a.kind]?.unitOneRo) || 'bucată', (a.kind && FLASH_KINDS[a.kind]?.unitManyRo) || 'bucăți')} în stoc`,
          `${flashPerk(a.perkRo, t)} at ${placeLabel(a.spotName, 'en')} · ${a.walkMin} min walk · ${countEn(a.slotsLeft, ...(en?.unit ?? ['item', 'items']))} left`,
        );
        alertRef.current(title, body, a.spotVenueId);
        postToHost({ type: 'qr:notify-request', payload: { kind: 'flash_activation', title, body, targetFeatureId: a.spotVenueId } });
        try {
          navigator.vibrate?.(120);
        } catch {
          // no vibration support
        }
      } catch {
        // malformed reply: try again next tick
      }
    };
    // shared /api/flash feed; keeps polling in the background so the festival app can push the alert
    const unsubscribe = subscribeFlash(POLL_MS, check, { background: true });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [isOnline, zoneId]);
  return activePass;
}
