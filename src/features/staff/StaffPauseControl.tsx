// Staff pause with a chosen length (issue #44). Self-contained so the service-status page
// (#42) can mount it. The server keeps the deadline per venue, so every staff phone and Ops
// see the same end time. The deadline is only a reminder: reopening always takes a fresh,
// online tap on "Reia serviciul", guarded so a stale view never reopens a newer pause.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import type { VenueLiveState, VenueOperationalStatus } from '../../engine/types';
import {
  PAUSE_DEFAULT_MIN,
  PAUSE_MAX_MIN,
  PAUSE_MIN_MIN,
  PAUSE_QUICK_MIN,
  choosePause,
  isValidPauseMin,
  pauseLeftMs,
  type ManualPause,
} from '../../engine/staff-pause';
import { postStaffStatus } from './staff-status-api';
import { useFocusIfLost } from '../../lib/use-focus-if-lost';
import { placeNoun, venueKindOf } from './staff-tasks';

interface Pending {
  bar: string;
  paused: boolean;
  durationMin?: number;
  at: number;
}

const CSS = `
.spp-chips { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; padding: 4px; margin-bottom: 8px;
  border-radius: var(--r-sm); background: var(--fill-2); }
.spp-chip { height: 40px; border-radius: var(--r-xs); font-size: 15px; font-weight: 700; color: var(--ink); background: transparent; }
.spp-chip[aria-pressed="true"] { background: var(--raised); box-shadow: 0 1px 2px rgba(0,0,0,.12); }
.spp-chip:disabled { opacity: .5; }
.spp-custom { display: flex; gap: 6px; align-items: center; margin: 0 2px 8px; font-size: 14px; }
.spp-custom input { width: 72px; height: 44px; padding: 0 10px; border-radius: var(--r-xs); border: 1px solid var(--rule-strong);
  background: var(--raised); color: var(--ink); font-size: 16px; }
.spp-custom .sp-btn.qr-btn { height: 44px; padding: 0 14px; font-size: 15px; }
.spp-info { margin: 0 4px 8px; font-size: 14px; font-weight: 600; color: var(--ink); }
.spp-msg { margin: 0 4px 8px; font-size: 13px; font-weight: 600; color: var(--build); }
`;

// Festival time, whatever zone the staff phone is set to.
const HM_FMT = new Intl.DateTimeFormat('ro-RO', { timeZone: 'Europe/Bucharest', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function fmtHm(ms: number): string {
  return HM_FMT.format(ms);
}

function fmtMinSec(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function vibrate(pattern: number[]) {
  try {
    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) navigator.vibrate(pattern);
  } catch {
    // unsupported (iOS)
  }
}

export function StaffPauseControl({
  bar,
  venue,
  now,
  skewMs = 0,
  offline,
}: {
  bar: string;
  venue: VenueLiveState | undefined;
  /** This phone's clock (taps are stamped with it). */
  now: number;
  /** Server clock minus this phone's: the pause end is the server's, so every phone counts down alike. */
  skewMs?: number;
  offline: boolean;
}) {
  const [choice, setChoice] = useState(PAUSE_DEFAULT_MIN);
  const [customOpen, setCustomOpen] = useState(false);
  const [customText, setCustomText] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const kind = venueKindOf(bar);
  const noun = placeNoun(kind);
  // Ice and POS only exist at counters that sell; water points and toilets just pause.
  const pauseHint = kind === 'bar' || kind === 'food' ? ' (fără gheață / POS)' : '';

  // Last confirmed state = what the server shows; `pending` only bridges the wait for it.
  const op: VenueOperationalStatus | undefined = venue?.opStatus;
  const serverPaused = op !== undefined && op !== 'open';
  const serverPause: ManualPause | null = op === 'paused_manual' ? (venue?.manualPause ?? null) : null;
  const pend = pending && pending.bar === bar && now - pending.at < 10_000 ? pending : null;
  const isPaused = pend ? pend.paused : serverPaused;
  const isManual = pend ? pend.paused : op === 'paused_manual';
  const pause: ManualPause | null = pend
    ? pend.paused && pend.durationMin
      ? choosePause(serverPause, pend.durationMin, pend.at + skewMs)
      : pend.paused
        ? serverPause
        : null
    : serverPause;
  const left = pauseLeftMs(pause, now + skewMs);
  const expired = isPaused && !!pause && left === 0;

  // Drop the bridge once the server agrees.
  useEffect(() => {
    if (!pending || pending.bar !== bar || !venue) return;
    const pausedOk = pending.paused === serverPaused;
    const durOk = pending.durationMin === undefined || serverPause?.durationMin === pending.durationMin;
    if (pausedOk && durOk) setPending(null);
  }, [pending, bar, venue, serverPaused, serverPause]);

  // One buzz when the chosen time is up (reminder only; nothing reopens).
  const buzzedFor = useRef<number | null>(null);
  useEffect(() => {
    if (expired && pause && buzzedFor.current !== pause.untilMs) {
      buzzedFor.current = pause.untilMs;
      vibrate([200, 100, 200]);
    }
  }, [expired, pause]);

  // Switching bar resets the local editing state.
  // A reply for the bar the staffer left (or an older tap) is dropped, and the buttons unlock (#82).
  const sendSeqRef = useRef(0);
  useEffect(() => {
    sendSeqRef.current += 1;
    setBusy(false);
    setPending(null);
    setMsg(null);
    setCustomOpen(false);
  }, [bar]);

  const send = useCallback(
    async (next: Pending, body: Record<string, unknown>) => {
      const seq = ++sendSeqRef.current;
      setBusy(true);
      setPending(next);
      vibrate([60]);
      const r = await postStaffStatus({ venueId: bar, ...body });
      if (seq !== sendSeqRef.current) return;
      setBusy(false);
      if (r.ok) {
        setMsg(null);
      } else {
        setPending(null); // back to the last confirmed state
        setMsg(r.message);
        vibrate([120, 60, 120]);
      }
    },
    [bar],
  );

  const startPause = useCallback(
    (minutes: number) => {
      if (!op) return setMsg(`Starea locului nu e încă încărcată. Reîncearcă după sincronizare.`);
      // Mod avion / no signal: a pause must not reach the server from a phone that thinks it's offline.
      if (offline) {
        vibrate([120, 60, 120]);
        return setMsg('Fără semnal: pauza NU a pornit. Reîncearcă când revine semnalul.');
      }
      void send({ bar, paused: true, durationMin: minutes, at: Date.now() }, { opStatus: 'paused_manual', pauseMin: minutes, ifOpStatus: op });
    },
    [bar, op, offline, send],
  );

  const changePause = useCallback(
    (minutes: number) => {
      if (op !== 'paused_manual') return;
      if (offline) return setMsg('Fără semnal: durata NU s-a schimbat. Reîncearcă când revine semnalul.');
      void send(
        { bar, paused: true, durationMin: minutes, at: Date.now() },
        { opStatus: 'paused_manual', pauseMin: minutes, ifOpStatus: op, ifPauseStartedAtMs: serverPause?.startedAtMs ?? null },
      );
    },
    [bar, op, offline, serverPause, send],
  );

  const resume = useCallback(() => {
    // Reopening needs the server to hear it now; never reopen from an offline phone.
    if (offline) {
      setMsg(`Fără semnal: serviciul nu poate fi reluat offline. ${noun.charAt(0).toUpperCase()}${noun.slice(1)} rămâne în pauză până revine semnalul.`);
      vibrate([120, 60, 120]);
      return;
    }
    if (!op) return;
    void send(
      { bar, paused: false, at: Date.now() },
      { opStatus: 'open', ifOpStatus: op, ...(op === 'paused_manual' ? { ifPauseStartedAtMs: serverPause?.startedAtMs ?? null } : {}) },
    );
  }, [bar, op, offline, serverPause, send]);

  const pick = (minutes: number) => {
    actedRef.current = true;
    setCustomOpen(false);
    if (isManual && isPaused) changePause(minutes);
    else setChoice(minutes);
  };

  const customVal = Number(customText);
  const customOk = customText.trim() !== '' && isValidPauseMin(customVal);
  const applyCustom = () => {
    if (!customOk) return setMsg(`Alege o durată între ${PAUSE_MIN_MIN} și ${PAUSE_MAX_MIN} minute.`);
    setMsg(null);
    pick(customVal);
  };

  const selected = isPaused ? pause?.durationMin : choice;
  // Stay mounted (disabled while busy) during a duration change: unmounting them dropped focus to the page.
  const showChips = !isPaused || (isManual && op === 'paused_manual' && !!serverPause);
  // «Schimbă» / «Alege» close the custom row they sit in: keep focus on the pause button.
  const mainRef = useRef<HTMLButtonElement>(null);
  const actedRef = useRef(false);
  useFocusIfLost(mainRef, [customOpen, showChips], () => actedRef.current);

  return (
    <div className="spp">
      <style>{CSS}</style>
      {/* always mounted: a live region added together with its text is often not read */}
      <p role="status" className={msg ? 'spp-msg' : 'sr-only'}>
        {msg}
      </p>
      {isPaused && pause && (
        <p className="spp-info num">
          {/* Only the fixed part is live: «mai sunt m:ss» changes every second. */}
          <span role="status">
            Pauză {pause.durationMin} min · {expired ? `a expirat la ${fmtHm(pause.untilMs)}` : `până la ${fmtHm(pause.untilMs)}`}
          </span>
          {!expired && <span aria-hidden="true"> · mai sunt {fmtMinSec(left)}</span>}
        </p>
      )}
      {showChips && (
        <>
          <div role="group" aria-label={isPaused ? 'Schimbă durata pauzei' : 'Durata pauzei'} className="spp-chips">
            {PAUSE_QUICK_MIN.map((m) => (
              <button
                key={m}
                type="button"
                className="sp-btn spp-chip num"
                aria-pressed={!customOpen && selected === m}
                disabled={busy}
                onClick={() => pick(m)}
              >
                {m} min
              </button>
            ))}
            <button
              type="button"
              className="sp-btn spp-chip"
              aria-pressed={customOpen || (selected !== undefined && !(PAUSE_QUICK_MIN as readonly number[]).includes(selected))}
              disabled={busy}
              onClick={() => {
                setCustomText(String(selected ?? PAUSE_DEFAULT_MIN));
                setCustomOpen((o) => !o);
              }}
            >
              {selected !== undefined && !(PAUSE_QUICK_MIN as readonly number[]).includes(selected) ? `${selected} min` : 'Altă'}
            </button>
          </div>
          {customOpen && (
            <div className="spp-custom">
              <input
                type="number"
                inputMode="numeric"
                min={PAUSE_MIN_MIN}
                max={PAUSE_MAX_MIN}
                step={1}
                aria-label="Minute de pauză"
                value={customText}
                onChange={(e) => setCustomText(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && applyCustom()}
              />
              <span>min ({PAUSE_MIN_MIN}–{PAUSE_MAX_MIN})</span>
              <button type="button" className="sp-btn qr-btn qr-btn-quiet" disabled={!customOk || busy} onClick={applyCustom} style={{ marginLeft: 'auto' }}>
                {isPaused ? 'Schimbă' : 'Alege'}
              </button>
            </div>
          )}
        </>
      )}
      <button
        ref={mainRef}
        type="button"
        className="sp-btn qr-btn sp-pause"
        data-paused={isPaused ? '1' : '0'}
        disabled={busy}
        onClick={() => (isPaused ? resume() : startPause(choice))}
        aria-pressed={isPaused}
      >
        {isPaused ? <Play size={22} fill="currentColor" aria-hidden /> : <Pause size={22} fill="currentColor" aria-hidden />}
        {isPaused ? (
          <span>{expired ? `Cele ${pause?.durationMin} min au trecut · Reia serviciul` : 'Pauză activă · Reia serviciul'}</span>
        ) : (
          <span className="num">Pauză {choice} min{pauseHint}</span>
        )}
      </button>
    </div>
  );
}
