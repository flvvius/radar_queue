import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { NIBIRU_VENUES } from '@/engine/nibiru-venues';
import { cachedSessionView } from '@/features/session/session-client';
import type { MinuteState, StaffStatsReport, TrendBucket } from '../../../server/staff-stats';
import './staff-stats.css';

/*
 * /staff/stats (#45): served per minute and in total for the staff member's own bar,
 * over the current festival operating day. Exact totals need a till counter; a rate
 * alone gives an estimate of orders; simulator numbers say demo. Voucher scans sit apart.
 */

const BARS = NIBIRU_VENUES.filter((v) => v.kind === 'bar').map((v) => ({ id: v.id, label: v.shortName }));
const LS_BAR = 'qr_staff_bar';
const REFRESH_MS = 30_000;

const STATE_RO: Record<MinuteState | 'future', string> = {
  observed: 'măsurat',
  demo: 'demo',
  missing: 'fără date',
  paused: 'pauză',
  offline: 'casă offline',
  future: '',
};

function initialBar(): string {
  const q = new URLSearchParams(window.location.search).get('venue');
  if (q) return q;
  try {
    const saved = JSON.parse(localStorage.getItem(LS_BAR) ?? 'null');
    if (typeof saved === 'string') return saved;
  } catch {
    /* storage blocked */
  }
  return BARS[0]?.id ?? '';
}

const hhmm = (ms: number, tz: string) => new Date(ms).toLocaleTimeString('ro-RO', { hour: '2-digit', minute: '2-digit', timeZone: tz });
const dayLabel = (ms: number, tz: string) => new Date(ms).toLocaleDateString('ro-RO', { day: 'numeric', month: 'short', timeZone: tz });
const n1 = (x: number) => x.toLocaleString('ro-RO', { maximumFractionDigits: 1 });
const int = (x: number) => x.toLocaleString('ro-RO');
/** 767 → «12 h 47 min»: a long gap reads faster in hours. */
const mins = (m: number) => (m < 60 ? `${m} min` : m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`);
/** Same shown value (one decimal) → steady, not a rising arrow. */
const trendArrow = (last: number, prev: number) => {
  const a = Math.round(last * 10);
  const b = Math.round(prev * 10);
  return a > b ? '↑' : a < b ? '↓' : '→';
};
const TREND_WORD: Record<string, string> = { '↑': 'în creștere,', '↓': 'în scădere,', '→': 'stabil,' };

function unitWord(r: StaffStatsReport): string {
  return r.metric === 'customers' ? 'clienți' : 'comenzi';
}

function basisNote(r: StaffStatsReport): string {
  if (r.basis === 'counter' && r.metric === 'customers') return 'Clienți numărați de contorul casei. Total exact.';
  if (r.basis === 'counter') return 'Comenzi finalizate din contorul casei (nu clienți: un client poate face mai multe comenzi). Total exact.';
  if (r.basis === 'rate') return 'Casa trimite doar ritmul comenzilor pe minut, fără contor. Totalul e o estimare de comenzi, nu de clienți.';
  if (r.basis === 'demo') return 'Date demo din simulator. Nicio casă reală nu a trimis date azi.';
  return 'Nicio casă nu a trimis date în această zi.';
}

function feedLine(r: StaffStatsReport): { text: string; tone: 'ok' | 'warn' | 'bad' } {
  const at = r.lastUpdateMs ? hhmm(r.lastUpdateMs, r.timeZone) : null;
  switch (r.feed) {
    case 'live':
      return { text: `Live · ultima actualizare ${at}`, tone: 'ok' };
    case 'demo':
      return { text: `Demo · ultima actualizare ${at ?? '—'}`, tone: 'warn' };
    case 'stale':
      return { text: `Datele s-au oprit${at ? ` la ${at}` : ''} · ritmul de acum e necunoscut, nu zero`, tone: 'bad' };
    case 'paused':
      return { text: 'Barul e pe pauză acum', tone: 'warn' };
    case 'offline':
      return { text: 'Casa raportează defect · ritmul de acum e necunoscut', tone: 'bad' };
    default:
      return { text: 'Fără date de la casă', tone: 'bad' };
  }
}

function Trend({ buckets, tz, unit }: { buckets: TrendBucket[]; tz: string; unit: string }) {
  const max = Math.max(1, ...buckets.map((b) => b.perMin ?? 0));
  const shown = buckets.filter((b) => b.state !== 'future');
  if (shown.length === 0) return <p className="ss-note">Ziua n-a început încă.</p>;
  // The bars only have hover titles: give screen readers the peak and the latest quarter-hour.
  const withData = shown.filter((b): b is TrendBucket & { perMin: number } => b.perMin !== null);
  const peak = withData.reduce<(typeof withData)[number] | null>((p, b) => (!p || b.perMin > p.perMin ? b : p), null);
  const latest = withData.at(-1);
  const summary = peak && latest
    ? `Vârf ${n1(peak.perMin)} ${unit}/min la ${hhmm(peak.t, tz)}; ultimul sfert de oră cu date (${hhmm(latest.t, tz)}): ${n1(latest.perMin)} ${unit}/min.`
    : 'Niciun sfert de oră cu date încă.';
  return (
    <figure className="ss-trend" aria-label={`${unit} pe minut, la fiecare 15 minute`}>
      <p className="sr-only">{summary}</p>
      <div className="ss-bars" aria-hidden="true">
        {buckets.map((b) => (
          <span
            key={b.t}
            className={`ss-bar is-${b.state}`}
            style={{ height: b.perMin !== null ? `${Math.max(4, (b.perMin / max) * 100)}%` : undefined }}
            title={`${hhmm(b.t, tz)} · ${b.perMin !== null ? `${n1(b.perMin)} ${unit}/min` : STATE_RO[b.state]}${b.missingMin ? ` · ${b.missingMin} min fără date` : ''}`}
          />
        ))}
      </div>
      <figcaption className="ss-axis">
        <span>{hhmm(buckets[0].t, tz)}</span>
        <span>{hhmm(buckets[buckets.length - 1].t + 15 * 60_000, tz)}</span>
      </figcaption>
      <ul className="ss-legend">
        <li><i className="is-observed" /> măsurat</li>
        <li><i className="is-demo" /> demo</li>
        <li><i className="is-missing" /> fără date</li>
        <li><i className="is-paused" /> pauză</li>
        <li><i className="is-offline" /> casă offline</li>
      </ul>
    </figure>
  );
}

export default function StaffStatsPage() {
  const session = cachedSessionView();
  const options = useMemo(() => {
    if (!session || session.demo || session.ops || session.venues.includes('*')) return BARS;
    return BARS.filter((b) => session.venues.includes(b.id));
  }, [session]);
  const [picked, setPicked] = useState(initialBar);
  const venue = options.some((b) => b.id === picked) ? picked : (options[0]?.id ?? '');
  const [report, setReport] = useState<StaffStatsReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  const venueRef = useRef(venue);
  venueRef.current = venue;
  const reportRef = useRef(report);
  reportRef.current = report;
  // One request per bar at a time, capped at one refresh interval: no pile-up on a stalled network (#82).
  const inFlightRef = useRef<string | null>(null);
  const load = useCallback(async () => {
    if (!venue || inFlightRef.current === venue) return;
    inFlightRef.current = venue;
    try {
      const res = await fetch(`/api/staff/stats?venue=${encodeURIComponent(venue)}`, {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: AbortSignal.timeout(REFRESH_MS),
      });
      const body = (await res.json()) as { ok: boolean; report?: StaffStatsReport; error?: string };
      // a reply for the bar the staffer just switched away from must not land on the new one
      if (venueRef.current !== venue) return;
      if (!body.ok || !body.report) {
        setError(body.error === 'VENUE_FORBIDDEN' ? 'Nu ai acces la acest bar.' : body.error === 'NO_SESSION' ? 'Intră în cont ca staff.' : 'Nu am putut citi statisticile.');
        setReport(null);
        return;
      }
      setError(null);
      setReport(body.report);
    } catch {
      if (venueRef.current !== venue) return;
      setError(reportRef.current?.venueId === venue ? 'Fără conexiune. Arăt ultimele date primite.' : 'Fără conexiune. Nu am date pentru acest bar încă.');
    } finally {
      if (inFlightRef.current === venue) inFlightRef.current = null;
    }
  }, [venue]);

  useEffect(() => {
    setReport((r) => (r && r.venueId === venue ? r : null));
    void load();
    const id = window.setInterval(() => void load(), REFRESH_MS);
    const p = new URLSearchParams(window.location.search);
    p.set('venue', venue);
    window.history.replaceState(null, '', `${window.location.pathname}?${p}`);
    // /staff opens on the same bar when the staffer goes back
    try {
      if (venue) localStorage.setItem(LS_BAR, JSON.stringify(venue));
    } catch {
      /* storage blocked */
    }
    return () => window.clearInterval(id);
  }, [load, venue]);

  const r = report;
  const unit = r ? unitWord(r) : 'comenzi';
  const feed = r ? feedLine(r) : null;
  const headline = r ? (r.total ?? r.estimate) : null;

  return (
    <main className="ss-root">
      <header className="ss-head">
        <a className="ss-back" href={venue ? `/staff?loc=${encodeURIComponent(venue)}` : '/staff'}>
          <ArrowLeft size={18} aria-hidden /> Staff
        </a>
        <h1 className="ss-h1">Statistici bar</h1>
      </header>

      {options.length > 1 && (
        <div role="group" aria-label="Barul" className="ss-venues">
          {options.map((b) => (
            <button key={b.id} type="button" aria-pressed={b.id === venue} className="ss-venue" onClick={() => setPicked(b.id)}>
              {b.label}
            </button>
          ))}
        </div>
      )}

      {error && <p className="ss-err" role="alert">{error}</p>}
      {!venue ? (
        <p className="ss-note">Statisticile sunt doar pentru baruri. Contul tău nu are niciun bar.</p>
      ) : (
        !r && !error && <p className="ss-note">Se încarcă…</p>
      )}

      {r && feed && (
        <>
          <p className="ss-scope">
            <strong>{r.venueName}</strong> · ziua festivalului {dayLabel(r.startMs, r.timeZone)}, {hhmm(r.startMs, r.timeZone)}–{hhmm(r.endMs, r.timeZone)}
            {r.dayState === 'in-progress' ? ' (în curs)' : r.dayState === 'ended' ? ' (încheiată)' : ' (urmează)'}
          </p>
          <p className={`ss-feed is-${feed.tone}`} role="status">{feed.text}</p>

          <div className="ss-tiles">
            <div className="ss-tile">
              <span className="ss-label">{unit[0].toUpperCase() + unit.slice(1)} pe minut, acum</span>
              <span className="ss-v num">{r.perMinNow !== null ? n1(r.perMinNow) : '—'}</span>
              <span className="ss-foot">
                {r.perMinNow === null ? 'necunoscut' : r.basis === 'rate' ? 'ritmul trimis de casă' : 'media ultimelor 5 min'}
                {r.basis === 'demo' && r.perMinNow !== null ? ' · demo' : ''}
              </span>
            </div>
            <div className="ss-tile">
              <span className="ss-label">
                {r.basis === 'counter' ? `Total ${unit} servite` : r.basis === 'none' ? 'Total' : `Total ${unit}, estimat`}
              </span>
              <span className="ss-v num">{headline !== null ? `${r.basis === 'counter' ? '' : '≈ '}${headline.toLocaleString('ro-RO')}` : '—'}</span>
              <span className="ss-foot">
                {r.basis === 'counter' ? 'exact, din contor' : r.basis === 'rate' ? 'estimare din ritm × minute măsurate' : r.basis === 'demo' ? 'demo, din simulator' : 'necunoscut'}
              </span>
            </div>
            <div className="ss-tile">
              <span className="ss-label">Tendință (15 min)</span>
              <span className="ss-v num">
                {r.trendDelta ? (
                  <>
                    <span aria-hidden="true">{trendArrow(r.trendDelta.last, r.trendDelta.prev)} </span>
                    <span className="sr-only">{TREND_WORD[trendArrow(r.trendDelta.last, r.trendDelta.prev)]} </span>
                    {n1(r.trendDelta.last)}
                  </>
                ) : (
                  '—'
                )}
              </span>
              <span className="ss-foot">{r.trendDelta ? `față de ${n1(r.trendDelta.prev)}/min înainte` : 'prea puține minute măsurate'}</span>
            </div>
            <div className="ss-tile">
              <span className="ss-label">Vouchere scanate</span>
              <span className="ss-v num">{int(r.vouchers.observed)}</span>
              <span className="ss-foot">
                separat de total{r.vouchers.simulated ? ` · +${int(r.vouchers.simulated)} demo` : ''}
                {r.vouchers.review ? ` · ${int(r.vouchers.review)} în verificare` : ''}
              </span>
            </div>
          </div>

          <p className="ss-note">{basisNote(r)}</p>
          {(r.coverage.missing > 0 || r.coverage.paused > 0 || r.coverage.offline > 0) && (
            <p className="ss-note">
              Fără date: {mins(r.coverage.missing)}
              {r.coverage.paused ? ` · pauză: ${mins(r.coverage.paused)}` : ''}
              {r.coverage.offline ? ` · casă offline: ${mins(r.coverage.offline)}` : ''}. Fără date nu înseamnă zero.
            </p>
          )}
          {r.catchUp > 0 && <p className="ss-note">{r.catchUp} {unit} au venit după o pauză a datelor: sunt în total, dar minutul lor nu se știe.</p>}
          {r.carriedIn > 0 && <p className="ss-note">{r.carriedIn} {unit} din afara zilei nu sunt numărate.</p>}

          <Trend buckets={r.trend} tz={r.timeZone} unit={unit} />
        </>
      )}
    </main>
  );
}
