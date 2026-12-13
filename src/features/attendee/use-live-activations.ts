import { useEffect, useState } from 'react';
import { subscribeFlash } from './flash-feed';

/** A live flash activation as /api/flash shows it to fans (time-limited, limited slots). */
export interface LiveActivation {
  id: string;
  titleRo: string;
  perkRo: string;
  sponsorName: string;
  spotVenueId: string;
  spotName: string;
  endsAtMs: number;
  slotsLeft: number;
}

/**
 * Every live activation on the site (not only the ones near the fan), for the Cozi "Activări"
 * filter. Offline it keeps the last list and drops the ones that have ended.
 */
export function useLiveActivations(isOnline: boolean): { items: LiveActivation[]; nowMs: number } {
  const [items, setItems] = useState<LiveActivation[]>([]);
  const [skew, setSkew] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    // Screen-only data: the shared feed skips polls while the phone is locked or the tab hidden.
    if (!isOnline) return;
    const onReply = (reply: unknown) => {
      const d = reply as { ok: boolean; serverTimeMs?: number; activations?: LiveActivation[] };
      if (!d.ok) return;
      setItems(d.activations ?? []);
      if (d.serverTimeMs) setSkew(d.serverTimeMs - Date.now());
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') setNow(Date.now());
    };
    const unsubscribe = subscribeFlash(10_000, onReply);
    const c = setInterval(() => {
      if (document.visibilityState !== 'hidden') setNow(Date.now());
    }, 15_000);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      unsubscribe();
      clearInterval(c);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [isOnline]);

  const nowMs = now + skew;
  return { items: items.filter((a) => a.endsAtMs > nowMs), nowMs };
}
