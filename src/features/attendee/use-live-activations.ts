import { useEffect, useState } from 'react';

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
    let alive = true;
    const refresh = async () => {
      // Screen-only data: a locked phone or a background tab doesn't spend battery or data on it.
      if (!isOnline || document.visibilityState === 'hidden') return;
      try {
        const res = await fetch('/api/flash');
        const d = (await res.json()) as { ok: boolean; serverTimeMs?: number; activations?: LiveActivation[] };
        if (!alive || !d.ok) return;
        setItems(d.activations ?? []);
        if (d.serverTimeMs) setSkew(d.serverTimeMs - Date.now());
      } catch {
        // offline or server down: keep the last list
      }
    };
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      setNow(Date.now());
      void refresh();
    };
    void refresh();
    const t = setInterval(() => void refresh(), 10_000);
    const c = setInterval(() => setNow(Date.now()), 15_000);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      clearInterval(t);
      clearInterval(c);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [isOnline]);

  const nowMs = now + skew;
  return { items: items.filter((a) => a.endsAtMs > nowMs), nowMs };
}
