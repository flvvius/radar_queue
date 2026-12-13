import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Camera,
  Check,
  CircleCheck,
  CircleX,
  Droplets,
  Gift,
  RefreshCw,
  TriangleAlert,
  Users,
  WifiOff,
} from 'lucide-react';
import { cachedSessionView, type SessionView } from '@/features/session/session-client';
import { useRadar, type RadarContextValue } from '@/lib/radar-client';
import { useFanPrefs, type FanText } from '@/lib/fan-prefs';
import { outboxHeld } from '@/lib/scanner-sync';
import './rewards.css';

/* =========================================================================
 * Types & pure helpers (exported for focused tests)
 * ========================================================================= */

export type StationId = 'refill' | 'photo';

export interface ChallengeState {
  code: string;
  expiresAtMs: number;
  refill: boolean;
  photo: boolean;
  completed: boolean;
}

export interface FanRewardsData {
  challenge: ChallengeState | null;
  challengeCents: number;
  bonusCents: number;
  pendingBonusCents: number;
}

export interface FanRewardsResponse extends FanRewardsData {
  ok: true;
}

export interface StationStampResponse {
  ok: boolean;
  error?: string;
  duplicate?: boolean;
  completed?: boolean;
}

export interface OpsRewardsData {
  capCents: number;
  heldCents: number;
  challengeCents: number;
  bonusCents: number;
  availableCents: number;
}

export interface OpsRewardsResponse extends OpsRewardsData {
  ok: true;
}

export type StampVerdict =
  | { kind: 'stamped'; station: StationId; code: string; message: string }
  | { kind: 'duplicate'; station: StationId; code: string; message: string }
  | { kind: 'error'; code?: string; message: string };

const POLL_INTERVAL_MS = 10_000;
const REQUEST_TIMEOUT_MS = 8_000;
const eurFmt = new Intl.NumberFormat('ro-RO', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const STATION_META: Record<StationId, { label: string; short: string }> = {
  refill: { label: 'Stație de apă', short: 'Apă' },
  photo: { label: 'Cabină foto', short: 'Foto' },
};

export function formatEurCents(cents: number | null | undefined, locale: 'ro' | 'en' = 'ro'): string {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return '–';
  const s = eurFmt.format(cents / 100);
  return `€${locale === 'en' ? s.replace(',', '.') : s}`;
}

// Festival time, whatever zone the phone is set to.
const expiryClockFmt = new Intl.DateTimeFormat('ro-RO', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Europe/Bucharest' });

export function formatExpiryClock(expiresAtMs: number): string {
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0) return '–';
  return expiryClockFmt.format(expiresAtMs);
}

export function normaliseChallengeCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[^0-9A-Z-]/g, '')
    .slice(0, 32);
}

/**
 * Derive authorized challenge stations strictly from cachedSessionView():
 * - demo or '*' in venues -> both ('refill' and 'photo')
 * - otherwise only 'refill' and/or 'photo' explicitly listed in venues.
 */
export function authorizedStations(session: SessionView | null): StationId[] {
  if (!session) return [];
  const venues = Array.isArray(session.venues) ? session.venues : [];
  if (session.demo || venues.includes('*')) {
    return ['refill', 'photo'];
  }
  const out: StationId[] = [];
  if (venues.includes('refill')) out.push('refill');
  if (venues.includes('photo')) out.push('photo');
  return out;
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

export function parseFanRewards(raw: unknown): FanRewardsData | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (o.ok !== true) return null;
  if (!isFiniteNum(o.challengeCents) || !isFiniteNum(o.bonusCents) || !isFiniteNum(o.pendingBonusCents)) {
    return null;
  }

  let challenge: ChallengeState | null = null;
  if (o.challenge !== null) {
    if (!o.challenge || typeof o.challenge !== 'object') return null;
    const c = o.challenge as Record<string, unknown>;
    if (
      typeof c.code !== 'string' ||
      !c.code.trim() ||
      !isFiniteNum(c.expiresAtMs) ||
      typeof c.refill !== 'boolean' ||
      typeof c.photo !== 'boolean' ||
      typeof c.completed !== 'boolean'
    ) {
      return null;
    }
    challenge = {
      code: c.code.trim(),
      expiresAtMs: c.expiresAtMs,
      refill: c.refill,
      photo: c.photo,
      completed: c.completed,
    };
  }

  return {
    challenge,
    challengeCents: o.challengeCents,
    bonusCents: o.bonusCents,
    pendingBonusCents: o.pendingBonusCents,
  };
}

export function parseOpsRewards(raw: unknown): OpsRewardsData | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (o.ok !== true) return null;
  if (
    !isFiniteNum(o.capCents) ||
    !isFiniteNum(o.heldCents) ||
    !isFiniteNum(o.challengeCents) ||
    !isFiniteNum(o.bonusCents) ||
    !isFiniteNum(o.availableCents)
  ) {
    return null;
  }
  return {
    capCents: o.capCents,
    heldCents: o.heldCents,
    challengeCents: o.challengeCents,
    bonusCents: o.bonusCents,
    availableCents: o.availableCents,
  };
}

export function classifyStampResponse(
  resOk: boolean,
  status: number,
  raw: unknown,
  station: StationId,
  code: string,
): StampVerdict {
  const body = raw && typeof raw === 'object' ? (raw as Partial<StationStampResponse>) : null;
  const stationLabel = STATION_META[station].label;

  if (resOk && body?.ok === true) {
    if (body.duplicate === true) {
      return {
        kind: 'duplicate',
        station,
        code,
        message: `Codul ${code} a fost deja ștampilat la ${stationLabel}. Nu s-a adăugat un nou credit.`,
      };
    }
    return {
      kind: 'stamped',
      station,
      code,
      message:
        body.completed === true
          ? `Ștampilă înregistrată la ${stationLabel} (${code}) · provocare completă (+€1,00 demonstrativ).`
          : `Ștampilă înregistrată la ${stationLabel} pentru codul ${code}.`,
    };
  }

  const errCode = typeof body?.error === 'string' ? body.error.toUpperCase() : '';
  return {
    kind: 'error',
    code: errCode || `HTTP_${status}`,
    message: stampErrorRo(status, errCode),
  };
}

function enrollError(status: number, code: string, t: FanText): string {
  if (status === 401 || code === 'NO_SESSION') return t.L('Sesiunea nu este activă. Reîncarcă pagina.', 'Your session is not active. Reload the page.');
  if (code === 'ALREADY_ENROLLED') return t.L('Ești deja înscris în provocarea activă.', 'You are already in the active challenge.');
  if (
    status === 409 ||
    /BUDGET|CAP|EXHAUSTED|DEPLETED|FUND|SOLD_OUT/.test(code)
  ) {
    return t.L('Fondul de recompense este epuizat momentan.', 'The reward fund is used up for now.');
  }
  if (status === 429 || code === 'RATE_LIMITED') return t.L('Prea multe încercări. Așteaptă câteva secunde.', 'Too many tries. Wait a few seconds.');
  if (status === 503 || code === 'STORE_UNAVAILABLE') return t.L('Server temporar indisponibil. Încearcă din nou.', 'Server briefly unavailable. Try again.');
  if (status >= 500) return t.L(`Eroare de server (HTTP ${status}). Încearcă din nou.`, `Server error (HTTP ${status}). Try again.`);
  return code
    ? t.L(`Nu s-a putut activa provocarea (${code}).`, `Could not start the challenge (${code}).`)
    : t.L('Nu s-a putut activa provocarea.', 'Could not start the challenge.');
}

function stampErrorRo(status: number, code: string): string {
  if (status === 401 || code === 'NO_SESSION') {
    return 'Sesiunea de staff a expirat. Autentifică-te din nou.';
  }
  if (status === 403 || /FORBIDDEN|UNAUTHORIZED/.test(code)) {
    return 'Nu ai autorizare pentru această stație.';
  }
  if (code === 'DUPLICATE' || code === 'ALREADY_STAMPED') {
    return 'Această stație a fost deja ștampilată pentru codul introdus.';
  }
  if (code === 'ALREADY_COMPLETED') {
    return 'Provocarea este deja completată pentru acest cod.';
  }
  if (code === 'EXPIRED' || code === 'CHALLENGE_EXPIRED') {
    return 'Codul provocării a expirat. Nu s-a înregistrat ștampila.';
  }
  if (code === 'BAD_STATION') {
    return 'Stație invalidă. Selectează stația de apă sau cabina foto.';
  }
  if (code === 'MISSING_CODE') {
    return 'Introdu codul afișat pe telefonul fanului.';
  }
  if (
    status === 404 ||
    code === 'NOT_FOUND' ||
    code === 'UNKNOWN_CODE' ||
    code === 'INVALID_CODE' ||
    code === 'CHALLENGE_NOT_FOUND'
  ) {
    return 'Cod necunoscut. Verifică codul afișat pe telefonul fanului.';
  }
  if (status === 429 || code === 'RATE_LIMITED') {
    return 'Prea multe încercări. Așteaptă câteva secunde.';
  }
  if (status === 503 || code === 'STORE_UNAVAILABLE') {
    return 'Server indisponibil. Ștampila nu a fost înregistrată.';
  }
  if (status >= 500) {
    return `Eroare de server (HTTP ${status}). Ștampila nu a fost înregistrată.`;
  }
  return code
    ? `Respins de server (${code}). Ștampila nu a fost înregistrată.`
    : `Respins de server (HTTP ${status}). Ștampila nu a fost înregistrată.`;
}

/* =========================================================================
 * Internal hooks (safe with or without RadarProvider)
 * ========================================================================= */

function useOptionalRadar(): RadarContextValue | null {
  try {
    return useRadar();
  } catch {
    return null;
  }
}

function useBrowserOnline(): boolean {
  const [online, setOnline] = useState<boolean>(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine,
  );
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);
  return online;
}

function usePageVisible(): boolean {
  const [visible, setVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
  );
  useEffect(() => {
    const onVis = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);
  return visible;
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<{ res: Response; json: unknown }> {
  const ctl = new AbortController();
  const externalSignal = init.signal;
  const onExternalAbort = () => ctl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) ctl.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = window.setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: ctl.signal,
    });
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { res, json };
  } finally {
    window.clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

/* =========================================================================
 * 1. FanRewards — rendered inside VoucherPassTab (zero required props)
 * ========================================================================= */

export interface FanRewardsProps {
  /** Opțional: stare online transmisă de părinte; implicit detectată automat. */
  isOnline?: boolean;
}

export function FanRewards({ isOnline: isOnlineProp }: FanRewardsProps = {}) {
  const radar = useOptionalRadar();
  const browserOnline = useBrowserOnline();
  const visible = usePageVisible();
  const online = browserOnline && (radar ? radar.isOnline : true) && (isOnlineProp ?? true);
  const connected = radar ? radar.connected : browserOnline;
  const t = useFanPrefs();
  // Callbacks read the language from a ref so switching it never restarts polling.
  const tRef = useRef(t);
  tRef.current = t;

  const [data, setData] = useState<FanRewardsData | null>(null);
  const [loading, setLoading] = useState(false);
  // Errors render in the language on screen now, not the one active when they happened.
  const [fetchErr, setFetchErr] = useState<((t: FanText) => string) | null>(null);
  const [enrolling, setEnrolling] = useState(false);
  const [enrollErr, setEnrollErr] = useState<((t: FanText) => string) | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const activeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeAbortRef.current?.abort();
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!online) {
      setFetchErr(() => (t: FanText) => t.L('Fără conexiune. Recompensele se actualizează când revine semnalul.', 'No connection. Rewards update when the signal is back.'));
      return;
    }
    const seq = ++reqSeqRef.current;
    activeAbortRef.current?.abort();
    const ctl = new AbortController();
    activeAbortRef.current = ctl;
    setLoading(true);
    try {
      const { res, json } = await fetchJsonWithTimeout('/api/rewards', { method: 'GET', signal: ctl.signal });
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      const parsed = res.ok ? parseFanRewards(json) : null;
      if (parsed) {
        setData(parsed);
        setFetchErr(null);
      } else if (res.status === 401) {
        setFetchErr(() => (t: FanText) => t.L('Sesiune lipsă sau expirată.', 'Session missing or expired.'));
      } else {
        setFetchErr(() => (t: FanText) => t.L('Recompensele nu au putut fi încărcate acum.', 'Could not load rewards right now.'));
      }
    } catch {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setFetchErr(() => (t: FanText) => t.L('Nu s-a putut contacta serverul pentru recompense.', 'Could not reach the server for rewards.'));
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [online]);

  // Poll every 10s while mounted and visible; immediate fetch on mount and when returning to foreground.
  useEffect(() => {
    if (!visible || !online) return;
    void refresh();
    const id = window.setInterval(() => {
      void refresh();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [visible, online, refresh]);

  // Trigger an immediate refresh when the realtime socket / network reconnects.
  const prevConnectedRef = useRef(connected);
  useEffect(() => {
    const wasConnected = prevConnectedRef.current;
    prevConnectedRef.current = connected;
    if (!wasConnected && connected && visible && online) {
      void refresh();
    }
  }, [connected, visible, online, refresh]);

  // Keep expiry status fresh while an active, uncompleted challenge is shown.
  // Keyed on the values, not the object: each 10 s poll builds a new one, which restarted the 30 s timer before it fired.
  const activeChallenge = data?.challenge ?? null;
  const tickExpiry = Boolean(activeChallenge && !activeChallenge.completed);
  const activeExpiresAtMs = activeChallenge?.expiresAtMs;
  useEffect(() => {
    if (!tickExpiry) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [tickExpiry, activeExpiresAtMs]);

  const handleEnroll = async () => {
    if (enrolling) return;
    if (!online) {
      setEnrollErr(() => (t: FanText) => t.L('Conectează-te la internet pentru a activa provocarea.', 'Go online to start the challenge.'));
      return;
    }
    setEnrolling(true);
    setEnrollErr(null);
    try {
      const { res, json } = await fetchJsonWithTimeout('/api/challenges/enroll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (!mountedRef.current) return;
      const body = json && typeof json === 'object' ? (json as { ok?: boolean; error?: string }) : null;
      if (res.ok && body?.ok === true) {
        await refresh();
      } else {
        const errCode = typeof body?.error === 'string' ? body.error.toUpperCase() : '';
        setEnrollErr(() => (t: FanText) => enrollError(res.status, errCode, t));
        if (errCode === 'ALREADY_ENROLLED') {
          await refresh();
        }
      }
    } catch {
      if (!mountedRef.current) return;
      setEnrollErr(() => (t: FanText) => t.L('Fără conexiune la server. Încearcă din nou.', 'No connection to the server. Try again.'));
    } finally {
      if (mountedRef.current) setEnrolling(false);
    }
  };

  const challenge = data?.challenge ?? null;
  const challengeExpired = Boolean(challenge && !challenge.completed && challenge.expiresAtMs <= nowMs);
  const canEnroll = !challenge || challengeExpired;
  const challengeCents = data?.challengeCents ?? 0;
  const bonusCents = data?.bonusCents ?? 0;
  const pendingBonusCents = data?.pendingBonusCents ?? 0;

  return (
    <section className="card rw-card" aria-label={t.L('Recompense sponsor', 'Sponsor rewards')}>
      <div className="rw-head">
        <div className="rw-head-main">
          <span className="rw-badge-icon" aria-hidden="true">
            <Gift size={18} />
          </span>
          <div className="rw-title-wrap">
            <h2 className="rw-title">{t.L('Strânge 2 ștampile', 'Collect 2 stamps')}</h2>
            <div className="rw-sub">{t.L('Opțional · stație de apă + cabină foto', 'Optional · water station + photo booth')}</div>
          </div>
        </div>
        <div className="rw-head-actions">
          {!online && (
            <span className="rw-pill rw-pill--build" title={t.L('Fără conexiune', 'No connection')}>
              <WifiOff size={12} aria-hidden="true" />
              Offline
            </span>
          )}
          <button
            type="button"
            className="qr-btn qr-btn-quiet rw-icon-btn"
            onClick={() => void refresh()}
            // Not disabled while the 10 s poll runs: that would throw keyboard focus off the button.
            disabled={!online}
            aria-busy={loading}
            aria-label={t.L('Actualizează recompensele', 'Refresh rewards')}
            title={t.L('Actualizează', 'Refresh')}
          >
            <RefreshCw size={15} className={loading ? 'rw-spin' : undefined} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Sponsored challenge block */}
      {challenge ? (
        <>
          <div className="rw-code-box">
            <div style={{ minWidth: 0 }}>
              <div className="rw-code-label">{t.L('Codul tău · arată-l personalului', 'Your code · show it to staff')}</div>
              <div className="rw-code-value font-code">
                {challenge.code}
              </div>
            </div>
            <div className="rw-code-meta num">
              {challenge.completed ? (
                <span className="rw-pill rw-pill--clear">
                  <Check size={12} strokeWidth={3} aria-hidden="true" />
                  {t.L('+€1,00', '+€1.00')}
                </span>
              ) : challengeExpired ? (
                <span className="rw-pill rw-pill--jam">{t.L('Expirat', 'Expired')}</span>
              ) : (
                <>
                  <span className="rw-pill rw-pill--muted">{t.L('Activ', 'Active')}</span>
                  <span>{t.L('până la', 'until')} {formatExpiryClock(challenge.expiresAtMs)}</span>
                </>
              )}
            </div>
          </div>

          <div className="rw-stamps" role="list" aria-label={t.L('Ștampile provocare', 'Challenge stamps')}>
            <div className="rw-stamp" role="listitem" data-done={challenge.refill ? '1' : '0'}>
              <span className="rw-stamp-ico" aria-hidden="true">
                {challenge.refill ? <Check size={15} strokeWidth={3} /> : <Droplets size={15} />}
              </span>
              <span className="rw-stamp-copy">
                <span className="rw-stamp-name">{t.L('Stație de apă', 'Water station')}</span>
                <span className="rw-stamp-state">{challenge.refill ? t.L('Ștampilat', 'Stamped') : t.L('În așteptare', 'Waiting')}</span>
              </span>
            </div>
            <div className="rw-stamp" role="listitem" data-done={challenge.photo ? '1' : '0'}>
              <span className="rw-stamp-ico" aria-hidden="true">
                {challenge.photo ? <Check size={15} strokeWidth={3} /> : <Camera size={15} />}
              </span>
              <span className="rw-stamp-copy">
                <span className="rw-stamp-name">{t.L('Cabină foto', 'Photo booth')}</span>
                <span className="rw-stamp-state">{challenge.photo ? t.L('Ștampilat', 'Stamped') : t.L('În așteptare', 'Waiting')}</span>
              </span>
            </div>
          </div>

          {challenge.completed ? (
            <p className="rw-notice rw-notice--ok" role="status">
              <CircleCheck size={16} aria-hidden="true" />
              <span>{t.L('Ambele ștampile sunt verificate · +€1,00.', 'Both stamps checked · +€1.00.')}</span>
            </p>
          ) : (
            <p className="rw-desc">
              {t.L(
                'Mergi la stația de apă și la cabina foto. Cu ambele ștampile primești €1,00.',
                'Go to the water station and the photo booth. Get both stamps for €1.00.',
              )}
            </p>
          )}
        </>
      ) : (
        <p className="rw-desc">
          {t.L(
            'Primești un cod. Îl arăți la stația de apă și la cabina foto, iar personalul îl introduce. Cu ambele ștampile primești €1,00.',
            'You get a code. Show it at the water station and the photo booth and staff type it in. Get both stamps for €1.00.',
          )}
        </p>
      )}

      {canEnroll && (
        <button
          type="button"
          className="qr-btn qr-btn-accent rw-enroll-btn"
          onClick={() => void handleEnroll()}
          disabled={enrolling || !online}
        >
          <Gift size={16} aria-hidden="true" />
          {!online
            ? t.L('Conectează-te ca să te înscrii', 'Go online to join')
            : enrolling
              ? t.L('Se activează…', 'Starting…')
              : challengeExpired
                ? t.L('Activează din nou provocarea · €1,00', 'Restart the challenge · €1.00')
                : t.L('Înscrie-te în provocare · €1,00', 'Join the challenge · €1.00')}
        </button>
      )}

      {/* Only next to the button: once a later refresh shows the code (a timed-out enroll that did go through), it has nothing to retry. */}
      {enrollErr && canEnroll && (
        <p className="rw-notice rw-notice--err" role="alert">
          <CircleX size={16} aria-hidden="true" />
          <span>{enrollErr(t)}</span>
        </p>
      )}

      <hr className="rw-divider" />

      {/* Squad bonus info + live credit totals */}
      <div className="rw-bonus-block">
        <div className="rw-bonus-line">
          <Users size={15} className="rw-bonus-ico" aria-hidden="true" />
          <span>
            <strong>{t.L('Bonus grup:', 'Squad bonus:')}</strong>{' '}
            {t.L(
              'într-un grup de 3+ din tab-ul Social, fiecare primește €0,50 când toți și-au folosit voucherul.',
              'in a squad of 3+ from the Social tab, everyone gets €0.50 once all have used their voucher.',
            )}
          </span>
        </div>

        <div className="rw-credits num" role="group" aria-label={t.L('Credite recompense', 'Reward credits')}>
          <div className="rw-credit-tile" data-tone={challengeCents > 0 ? 'clear' : undefined}>
            <span className="rw-credit-label">{t.L('Ștampile', 'Stamps')}</span>
            <span className="rw-credit-val">{data ? formatEurCents(challengeCents, t.locale) : '–'}</span>
          </div>
          <div className="rw-credit-tile" data-tone={bonusCents > 0 ? 'clear' : undefined}>
            <span className="rw-credit-label">{t.L('Bonus grup', 'Squad bonus')}</span>
            <span className="rw-credit-val">{data ? formatEurCents(bonusCents, t.locale) : '–'}</span>
          </div>
          <div className="rw-credit-tile" data-tone={pendingBonusCents > 0 ? 'build' : undefined}>
            <span className="rw-credit-label">{t.L('Grup, în curs', 'Squad, pending')}</span>
            <span className="rw-credit-val">{data ? formatEurCents(pendingBonusCents, t.locale) : '–'}</span>
          </div>
        </div>
      </div>

      {fetchErr && (
        <p className="rw-notice rw-notice--warn" role="status">
          <TriangleAlert size={15} aria-hidden="true" />
          <span>{fetchErr(t)}</span>
        </p>
      )}

      <p className="rw-foot">
        {t.L('Demo: creditele nu sunt bani reali.', 'Demo: credits are not real money.')}
      </p>
    </section>
  );
}

/* =========================================================================
 * 2. StationRewards — rendered inside StaffPad (zero props)
 * ========================================================================= */

export function StationRewards() {
  const radar = useOptionalRadar();
  const browserOnline = useBrowserOnline();

  const [sessionView, setSessionView] = useState<SessionView | null>(() => cachedSessionView());
  const [airplaneHeld, setAirplaneHeld] = useState<boolean>(() => outboxHeld());

  useEffect(() => {
    const reread = () => {
      setSessionView(cachedSessionView());
      setAirplaneHeld(outboxHeld());
    };
    window.addEventListener('focus', reread);
    window.addEventListener('storage', reread);
    document.addEventListener('visibilitychange', reread);
    // Lightweight sync for StaffPad's local airplane-mode hold toggle.
    const id = window.setInterval(() => setAirplaneHeld(outboxHeld()), 1000);
    return () => {
      window.removeEventListener('focus', reread);
      window.removeEventListener('storage', reread);
      document.removeEventListener('visibilitychange', reread);
      window.clearInterval(id);
    };
  }, []);

  const stations = useMemo(() => authorizedStations(sessionView), [sessionView]);
  const [selectedStation, setSelectedStation] = useState<StationId>(() => stations[0] ?? 'refill');

  useEffect(() => {
    if (stations.length > 0 && !stations.includes(selectedStation)) {
      setSelectedStation(stations[0]);
    }
  }, [stations, selectedStation]);

  const [code, setCode] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const [submitting, setSubmitting] = useState(false);
  const [verdict, setVerdict] = useState<StampVerdict | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Unauthorized staff (e.g. bar-only login without refill/photo/demo/*) see nothing.
  if (stations.length === 0) return null;

  const activeStation: StationId = stations.includes(selectedStation) ? selectedStation : stations[0];
  const online = browserOnline && (radar ? radar.isOnline : true) && !airplaneHeld;
  const trimmedCode = normaliseChallengeCode(code);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;

    // Re-check live session authorization and live online/airplane state synchronously before sending.
    const liveStations = authorizedStations(cachedSessionView());
    if (!liveStations.includes(activeStation)) {
      setVerdict({
        kind: 'error',
        code: 'STATION_FORBIDDEN',
        message: 'Nu ai autorizare pentru această stație.',
      });
      return;
    }

    const liveOnline =
      (typeof navigator === 'undefined' ? true : navigator.onLine) &&
      (radar ? radar.isOnline : true) &&
      !outboxHeld();
    if (!liveOnline) {
      setAirplaneHeld(outboxHeld());
      setVerdict({
        kind: 'error',
        code: 'OFFLINE',
        message: 'Ești offline. Ștampilele de stație necesită conexiune online și nu se salvează local.',
      });
      return;
    }

    if (trimmedCode.length < 2) {
      setVerdict({
        kind: 'error',
        code: 'INVALID_CODE',
        message: 'Introdu codul alfanumeric de pe telefonul fanului.',
      });
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    setVerdict(null);
    try {
      const { res, json } = await fetchJsonWithTimeout('/api/challenges/stamps', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ station: activeStation, code: trimmedCode }),
      });
      if (!mountedRef.current) return;
      const result = classifyStampResponse(res.ok, res.status, json, activeStation, trimmedCode);
      setVerdict(result);
      if (result.kind === 'stamped') {
        setCode('');
      }
    } catch {
      if (!mountedRef.current) return;
      setVerdict({
        kind: 'error',
        code: 'NETWORK',
        // A timeout may land after the server saved it: say so, a retry is safe (repeats are no-ops).
        message: 'Nu am primit răspuns de la server. Ștampila poate fi salvată sau nu: reîncearcă, dublura nu contează.',
      });
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
      // Ready for the next fan: back in the code field (the disabled button dropped focus).
      requestAnimationFrame(() => {
        const a = document.activeElement;
        if (!a || a === document.body) inputRef.current?.focus({ preventScroll: true });
      });
    }
  };

  return (
    <section className="rw-station" aria-labelledby="rw-station-heading">
      <div className="card rw-station-card">
        <div className="rw-head">
          <div className="rw-head-main">
            <span className="rw-badge-icon" aria-hidden="true">
              {activeStation === 'refill' ? <Droplets size={18} /> : <Camera size={18} />}
            </span>
            <div className="rw-title-wrap">
              <h2 id="rw-station-heading" className="rw-title">
                Ștampile provocare
              </h2>
              <div className="rw-sub">
                {stations.length === 1
                  ? `Stație autorizată: ${STATION_META[activeStation].label}`
                  : 'Verificare online · apă și foto'}
              </div>
            </div>
          </div>
          <span className={`rw-pill ${online ? 'rw-pill--clear' : 'rw-pill--jam'}`}>
            {!online && <WifiOff size={12} aria-hidden="true" />}
            {online ? 'Online' : 'Offline'}
          </span>
        </div>

        {stations.length > 1 && (
          <div className="seg rw-station-seg" role="group" aria-label="Alege stația">
            {stations.map((st) => (
              <button
                key={st}
                type="button"
                aria-pressed={activeStation === st}
                aria-label={STATION_META[st].label}
                onClick={() => {
                  setSelectedStation(st);
                  setVerdict(null);
                }}
              >
                {st === 'refill' ? <Droplets size={15} aria-hidden="true" /> : <Camera size={15} aria-hidden="true" />}
                {/* short: the full name wrapped and clipped in the segment on 320 px phones */}
                {STATION_META[st].short}
              </button>
            ))}
          </div>
        )}

        <form className="rw-form" onSubmit={(e) => void handleSubmit(e)} noValidate>
          <input
            ref={inputRef}
            type="text"
            className="field font-code rw-input"
            value={code}
            onChange={(e) => {
              setCode(normaliseChallengeCode(e.target.value));
              if (verdict) setVerdict(null);
            }}
            placeholder="CH-7K4M"
            aria-label={`Cod provocare pentru ${STATION_META[activeStation].label}`}
            autoCapitalize="characters"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="send"
            // readOnly, not disabled, while sending: the field keeps focus and the phone keyboard stays up.
            disabled={!online}
            readOnly={submitting}
          />
          <button
            type="submit"
            className="qr-btn qr-btn-accent rw-submit"
            disabled={!online || submitting || trimmedCode.length < 2}
          >
            {submitting ? 'Se trimite…' : 'Ștampilează'}
          </button>
        </form>

        {!online && (
          <p className="rw-notice rw-notice--warn" role="status">
            <WifiOff size={15} aria-hidden="true" />
            <span>Conexiune online necesară pentru ștampile. Fără semnal nu se poate confirma codul.</span>
          </p>
        )}

        {verdict && (
          <p
            role={verdict.kind === 'error' ? 'alert' : 'status'}
            className={`rw-notice ${
              verdict.kind === 'stamped'
                ? 'rw-notice--ok'
                : verdict.kind === 'duplicate'
                  ? 'rw-notice--warn'
                  : 'rw-notice--err'
            }`}
          >
            {verdict.kind === 'stamped' ? (
              <CircleCheck size={16} aria-hidden="true" />
            ) : verdict.kind === 'duplicate' ? (
              <TriangleAlert size={16} aria-hidden="true" />
            ) : (
              <CircleX size={16} aria-hidden="true" />
            )}
            <span>{verdict.message}</span>
          </p>
        )}
      </div>
    </section>
  );
}

/* =========================================================================
 * 3. RewardsSummary — compact sponsor tab summary (zero required props)
 * ========================================================================= */

export function RewardsSummary() {
  const radar = useOptionalRadar();
  const browserOnline = useBrowserOnline();
  const visible = usePageVisible();
  const online = browserOnline && (radar ? radar.isOnline : true);
  const connected = radar ? radar.connected : browserOnline;

  const [data, setData] = useState<OpsRewardsData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const activeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeAbortRef.current?.abort();
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!online) {
      setError('Fără conexiune la server.');
      return;
    }
    const seq = ++reqSeqRef.current;
    activeAbortRef.current?.abort();
    const ctl = new AbortController();
    activeAbortRef.current = ctl;
    setLoading(true);
    try {
      const { res, json } = await fetchJsonWithTimeout('/api/ops/rewards', { method: 'GET', signal: ctl.signal });
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      const parsed = res.ok ? parseOpsRewards(json) : null;
      if (parsed) {
        setData(parsed);
        setError(null);
      } else if (res.status === 401 || res.status === 403) {
        setError('Necesită sesiune operator pentru sumarul de recompense.');
      } else {
        setError('Sumarul de recompense nu este disponibil acum.');
      }
    } catch {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setError('Nu s-a putut încărca sumarul de recompense.');
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [online]);

  useEffect(() => {
    if (!visible || !online) return;
    void refresh();
    const id = window.setInterval(() => {
      void refresh();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [visible, online, refresh]);

  const prevConnectedRef = useRef(connected);
  useEffect(() => {
    const wasConnected = prevConnectedRef.current;
    prevConnectedRef.current = connected;
    if (!wasConnected && connected && visible && online) {
      void refresh();
    }
  }, [connected, visible, online, refresh]);

  const committedCents = data ? data.heldCents + data.challengeCents + data.bonusCents : 0;
  const usedRatio = data && data.capCents > 0 ? Math.max(0, Math.min(1, committedCents / data.capCents)) : 0;

  return (
    <section className="card rw-summary" aria-label="Buget recompense sponsor">
      <div className="rw-head">
        <div className="rw-title-wrap">
          <h3 className="rw-title">Recompense &amp; bonusuri squad</h3>
          <div className="rw-sub">Credite demonstrative · plafon separat</div>
        </div>
        <button
          type="button"
          className="qr-btn qr-btn-quiet rw-icon-btn"
          onClick={() => void refresh()}
          disabled={!online}
          aria-busy={loading}
          aria-label="Actualizează sumarul de recompense"
          title="Actualizează"
        >
          <RefreshCw size={14} className={loading ? 'rw-spin' : undefined} aria-hidden="true" />
        </button>
      </div>

      {data ? (
        <>
          <div
            className="rw-meter"
            role="progressbar"
            aria-label="Utilizare plafon recompense"
            aria-valuemin={0}
            aria-valuemax={data.capCents}
            aria-valuenow={Math.min(data.capCents, committedCents)}
          >
            <span className="rw-meter-fill" style={{ transform: `scaleX(${usedRatio})` }} />
          </div>

          <div className="rw-summary-grid num">
            <div className="rw-summary-cell">
              <span className="rw-summary-k">Plafon</span>
              <span className="rw-summary-v">{formatEurCents(data.capCents)}</span>
            </div>
            <div className="rw-summary-cell">
              <span className="rw-summary-k">Disponibil</span>
              <span className="rw-summary-v">{formatEurCents(data.availableCents)}</span>
            </div>
            <div className="rw-summary-cell">
              <span className="rw-summary-k">Rezervat</span>
              <span className="rw-summary-v">{formatEurCents(data.heldCents)}</span>
            </div>
            <div className="rw-summary-cell">
              <span className="rw-summary-k">Provocări</span>
              <span className="rw-summary-v">{formatEurCents(data.challengeCents)}</span>
            </div>
            <div className="rw-summary-cell">
              <span className="rw-summary-k">Bonus squad</span>
              <span className="rw-summary-v">{formatEurCents(data.bonusCents)}</span>
            </div>
          </div>
        </>
      ) : !error ? (
        <p className="rw-foot">{online ? 'Se încarcă bugetul de recompense…' : 'Fără semnal: bugetul apare când revine conexiunea.'}</p>
      ) : null}

      {error && (
        <p className="rw-notice rw-notice--warn" role="status">
          <TriangleAlert size={15} aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}
    </section>
  );
}

export default FanRewards;
