/**
 * Opt-in arrival check on a live pass (#21). While on, the phone sends a GPS fix about
 * every 10 s to the server, which judges it against this pass's own counter and keeps only
 * pause intervals. The countdown stands still only for intervals the server confirmed;
 * with no fresh confirmation it runs again on its own. Nothing is shared with the group.
 */
import { useEffect, useRef, useState } from 'react';
import { MapPin } from 'lucide-react';
import type { IssuedVoucher } from '@/engine/types';
import { MAX_PAUSE_MS, isPausedAt, pausedMs, type ArrivalPause } from '@/engine/arrival-pause';
import { useFanPrefs, type FanText } from '@/lib/fan-prefs';
import { degradeFix, isSimBadSignal } from './sim-signal';
import { timeoutSignal } from '@/lib/timeout-signal';
import { useFocusIfLost } from '@/lib/use-focus-if-lost';

const SEND_EVERY_MS = 10_000;

export type ArrivalCheckStatus = 'off' | 'locating' | 'away' | 'paused' | 'weak' | 'denied' | 'unsupported' | 'cap' | 'offline';

interface ServerReply {
  ok: boolean;
  verdict?: 'inside' | 'near' | 'outside' | 'inaccurate';
  paused?: boolean;
  capReached?: boolean;
  arrivalPause?: ArrivalPause;
  error?: string;
}

/** Latest server-confirmed pause for this pass on this phone, plus the check's status */
export function useArrivalCheck(voucherId: string | null, live: boolean): {
  status: ArrivalCheckStatus;
  pause: ArrivalPause | undefined;
  start: () => void;
  stop: () => void;
} {
  const [on, setOn] = useState(false);
  const [status, setStatus] = useState<ArrivalCheckStatus>('off');
  const [pause, setPause] = useState<ArrivalPause | undefined>(undefined);
  const lastSent = useRef(0);

  useEffect(() => {
    setOn(false);
    setPause(undefined);
    setStatus('off');
  }, [voucherId]);

  useEffect(() => {
    if (!on || !live || !voucherId) return;
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setStatus('unsupported');
      return;
    }
    setStatus('locating');
    let cancelled = false;
    let inFlight = false;
    const watch = navigator.geolocation.watchPosition(
      (raw) => {
        // "Semnal slab" (Setări): the server sees the same blurred or missing fix a weak phone would send.
        const fix = degradeFix({ lat: raw.coords.latitude, lng: raw.coords.longitude, accuracyM: raw.coords.accuracy });
        if (!fix) return;
        const pos = { coords: { latitude: fix.lat, longitude: fix.lng, accuracy: fix.accuracyM } };
        const t = Date.now();
        // One report in flight at a time: fixes arriving during a slow request do not pile up fetches.
        if (t - lastSent.current < SEND_EVERY_MS || inFlight) return;
        lastSent.current = t;
        if (isSimBadSignal()) {
          setStatus('offline');
          return;
        }
        fetch('/api/vouchers/arrival', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            voucherId,
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            accuracyM: pos.coords.accuracy,
          }),
          // A stalled request ends as 'offline' instead of leaving 'locating' up forever.
          signal: timeoutSignal(10_000),
        })
          .then((r) => r.json() as Promise<ServerReply>)
          .then((r) => {
            if (cancelled) return;
            if (!r.ok) {
              // The server won't take this pass any more (used, expired): stop the GPS watch too,
              // not just show the start button while it keeps running.
              if (r.error !== 'RATE_LIMITED') {
                setStatus('off');
                setOn(false);
              }
              return;
            }
            if (r.arrivalPause) setPause(r.arrivalPause);
            setStatus(r.paused ? 'paused' : r.capReached ? 'cap' : r.verdict === 'inaccurate' ? 'weak' : 'away');
          })
          .catch(() => !cancelled && setStatus('offline'))
          .finally(() => {
            inFlight = false;
          });
        inFlight = true;
      },
      (err) => {
        if (cancelled) return;
        setStatus(err.code === err.PERMISSION_DENIED ? 'denied' : 'weak');
      },
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 20_000 },
    );
    return () => {
      cancelled = true;
      navigator.geolocation.clearWatch(watch);
    };
  }, [on, live, voucherId]);

  return {
    status: on ? status : 'off',
    pause,
    start: () => {
      lastSent.current = 0;
      setOn(true);
    },
    stop: () => setOn(false),
  };
}

/** The pass as the server last confirmed it, with this phone's newer pause when it has one */
export function withArrivalPause(v: IssuedVoucher, local: ArrivalPause | undefined): IssuedVoucher {
  if (!local) return v;
  const server = v.arrivalPause;
  const newer = !server || local.segments.length > server.segments.length ||
    (local.segments.at(-1)?.endMs ?? 0) >= (server.segments.at(-1)?.endMs ?? 0);
  return newer ? { ...v, arrivalPause: local } : v;
}

const copy = (t: FanText): Record<ArrivalCheckStatus, string> => ({
  off: '',
  locating: t.L('Caut semnal GPS…', 'Looking for GPS…'),
  away: t.L('Încă nu ești la casă. Timpul curge.', 'You’re not at the counter yet. The clock is running.'),
  paused: t.L('Ești la casă: timpul stă pe loc cât aștepți.', 'You’re at the counter: the clock stops while you wait.'),
  weak: t.L('Semnal GPS slab. Timpul curge normal.', 'Weak GPS signal. The clock runs as normal.'),
  denied: t.L('Fără acces la locație. Termenul rămâne cel de pe voucher.', 'No location access. The deadline on the voucher stays.'),
  unsupported: t.L('Telefonul nu oferă locația. Termenul rămâne cel de pe voucher.', 'This phone can’t share its location. The deadline on the voucher stays.'),
  cap: t.L(`Ai folosit toate cele ${MAX_PAUSE_MS / 60_000} minute de pauză.`, `You’ve used all ${MAX_PAUSE_MS / 60_000} pause minutes.`),
  offline: t.L('Fără internet: nu putem confirma sosirea. Timpul curge.', 'No internet: we can’t confirm you’ve arrived. The clock is running.'),
});

export function ArrivalPauseControl({
  check,
  voucher,
  nowMs,
}: {
  check: ReturnType<typeof useArrivalCheck>;
  voucher: IssuedVoucher;
  nowMs: number;
}) {
  const t = useFanPrefs();
  const COPY = copy(t);
  // Start and «Oprește GPS» each replace themselves with the other: keep focus on the one shown.
  const toggleRef = useRef<HTMLButtonElement>(null);
  // only after a press here: on mount the pass title (VoucherPassTab) takes focus, not this button
  const actedRef = useRef(false);
  useFocusIfLost(toggleRef, [check.status === 'off'], () => actedRef.current);
  const paused = isPausedAt(voucher.arrivalPause, nowMs);
  const usedMin = Math.floor(pausedMs(voucher.arrivalPause, nowMs) / 60_000);
  const text = paused
    ? COPY.paused
    : check.status === 'paused'
      ? t.L('Nu mai avem semnal de la casă. Timpul curge din nou.', 'Lost the signal at the counter. The clock is running again.')
      : COPY[check.status];
  return (
    <div style={{ alignSelf: 'stretch', marginTop: 10, fontSize: 13, color: 'var(--paper-body)' }}>
      {check.status === 'off' ? (
        <button
          ref={toggleRef}
          type="button"
          onClick={() => {
            actedRef.current = true;
            check.start();
          }}
          className="qr-btn"
          style={{
            width: '100%',
            minHeight: 44,
            fontSize: 14,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
            // Sits on the always-white pass: paper tokens, not the theme's.
            background: 'var(--paper-raised)',
            color: 'var(--paper-ink)',
            boxShadow: 'inset 0 0 0 1px var(--paper-rule)',
          }}
        >
          <MapPin size={16} />
          {t.L('Oprește timpul când ajung la casă', 'Stop the clock when I reach the counter')}
        </button>
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
          <span>
            <span role="status">{text}</span>
            {/* outside the live region: it moves every minute of a pause */}
            {usedMin > 0 && check.status !== 'cap' && ` ${t.L('Pauză folosită', 'Pause used')}: ${usedMin} min.`}
          </span>
          <button
            ref={toggleRef}
            type="button"
            onClick={() => {
              actedRef.current = true;
              check.stop();
            }}
            style={{ background: 'transparent', border: 0, color: 'inherit', textDecoration: 'underline', cursor: 'pointer', minHeight: 44, flexShrink: 0, whiteSpace: 'nowrap' }}
          >
            {/* No GPS is running when access is denied or missing: nothing to stop. */}
            {check.status === 'denied' || check.status === 'unsupported' ? t.L('Închide', 'Dismiss') : t.L('Oprește GPS', 'Stop GPS')}
          </button>
        </div>
      )}
      {check.status === 'off' && (
        <div style={{ marginTop: 6, fontSize: 12 }}>
          {t.L(
            'Folosește GPS-ul doar pentru acest voucher, la casa lui. Locația nu se păstrează și nu ajunge la grup.',
            'Uses GPS only for this voucher, at its counter. Your location isn’t kept and never reaches your group.',
          )}
        </div>
      )}
    </div>
  );
}
