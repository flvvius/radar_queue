import { useCallback, useEffect, useRef, useState } from 'react';
import type { DecisionReviewResponse } from '../../../server/decision-log';
import type { DecisionReview, DecisionStatus, VenueComparison } from '../../engine/decision-review';
import { countRo } from '@/lib/ro-plural';
import { fmt1, fmtEur, fmtInt } from './ops-format';
import './decision-review.css';

/*
 * /ops/review — Ops only. "What did we change, and what happened afterward?" for one
 * festival operating day (opening → closing in the festival time zone, across midnight).
 * Modelled figures (frozen forecast) and observed figures (measured waits, scans) stay apart.
 */

type Response = DecisionReviewResponse & { outOfHours: number };

const STATUS_LABEL: Record<DecisionStatus, string> = {
  approved: 'Aprobată',
  preview: 'Previzualizare',
  abandoned: 'Abandonată',
};
const DAY_STATE = { ended: 'încheiată', 'in-progress': 'în desfășurare', upcoming: 'nu a început' } as const;

function clock(ms: number, tz: string): string {
  return new Date(ms).toLocaleTimeString('ro-RO', { hour: '2-digit', minute: '2-digit', timeZone: tz });
}
function dayLabel(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('ro-RO', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}
const eur = (cents: number) => `€${(cents / 100).toLocaleString('ro-RO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signed = (x: number | null) => (x == null ? '–' : `${x > 0 ? '+' : x < 0 ? '−' : '±'}${fmt1(Math.abs(x))} min`);
const minOr = (x: number | null) => (x == null ? '–' : `${fmt1(x)} min`);

function VenueRow({ v }: { v: VenueComparison }) {
  const delta = v.beforeWaitMin != null && v.afterWaitMin != null ? v.afterWaitMin - v.beforeWaitMin : null;
  return (
    <tr>
      <td>
        {v.venueName}
        <span className="dr-subtle"> · {v.role === 'origin' ? 'origine' : 'țintă'}</span>
      </td>
      <td className="num">{minOr(v.beforeWaitMin)}</td>
      <td className="num">{minOr(v.afterWaitMin)}</td>
      <td className="num">{signed(delta == null ? null : Math.round(delta * 10) / 10)}</td>
      <td className="num">
        {v.beforeQueue == null ? '–' : fmtInt(v.beforeQueue)} → {v.afterQueue == null ? '–' : fmtInt(v.afterQueue)}
      </td>
      <td className="num dr-modelled">{minOr(v.modelledAfterMin)}</td>
      <td className="num dr-subtle">
        {v.samplesBefore}/{v.samplesAfter}
      </td>
    </tr>
  );
}

function DecisionCard({ d, tz }: { d: DecisionReview; tz: string }) {
  const r = d.record;
  return (
    <article className="dr-card" data-status={d.status}>
      <header className="dr-card-head">
        <h2 className="dr-card-h">
          <span className="dr-time figure">{clock(r.atMs, tz)}</span>
          <span className="dr-tag" data-status={d.status}>
            {STATUS_LABEL[d.status]}
          </span>
          {d.state === 'unresolved' && <span className="dr-tag" data-state="unresolved">Rezultat nefinal</span>}
        </h2>
      </header>
      <p className="dr-terms">
        {r.originName} → {r.targets.map((t) => `${t.venueName} (${t.cap})`).join(', ') || 'fără ținte'} · plafon {r.terms.totalCap} · −
        {r.terms.discountPct}% (max {fmtEur(r.terms.discountCapEur, 2)}) · buget {fmtEur(r.terms.budgetCeilingEur)} · expiră {clock(r.terms.expiresAtMs, tz)}
      </p>
      {r.rationale && <p className="dr-rationale">{r.rationale}</p>}
      {d.status !== 'approved' ? (
        <p className="dr-note">
          {d.evidence.notes[0]}
          {r.closedAtMs != null && ` Închisă la ${clock(r.closedAtMs, tz)}.`}
        </p>
      ) : (
        <>
          {d.windows && (
            <p className="dr-subtle">
              Înainte {clock(d.windows.before.startMs, tz)}–{clock(d.windows.before.endMs, tz)} · după {clock(d.windows.after.startMs, tz)}–
              {clock(d.windows.after.endMs, tz)} (în jurul {r.horizonLabel})
            </p>
          )}
          <div className="dr-split">
            <section>
              <h3 className="dr-kicker">Observat</h3>
              <dl>
                <dt>Schimbare la origine</dt>
                <dd className="figure">{d.evidence.attributable ? signed(d.observedOriginChangeMin) : 'dovezi insuficiente'}</dd>
                <dt>Revendicate</dt>
                <dd className="figure">
                  {d.uptake ? `${d.uptake.claims}/${d.uptake.cap} (${d.uptake.pct}%) · ${d.uptake.redeemed} scanate` : '–'}
                </dd>
                <dt>Cheltuit (observat)</dt>
                <dd className="figure">{d.spend ? `${eur(d.spend.observedCents)} din ${eur(d.spend.budgetCeilingCents)}` : '–'}</dd>
                {d.spend && d.spend.simulatedCents > 0 && (
                  <>
                    <dt>Simulat (nefacturat)</dt>
                    <dd className="figure">{eur(d.spend.simulatedCents)}</dd>
                  </>
                )}
              </dl>
            </section>
            <section>
              <h3 className="dr-kicker">Model (înghețat la aprobare)</h3>
              {d.modelled ? (
                <dl>
                  <dt>Fără acțiune la {r.horizonLabel}</dt>
                  <dd className="figure dr-modelled">{minOr(d.modelled.forecastNoActionMin)}</dd>
                  <dt>Cu vouchere</dt>
                  <dd className="figure dr-modelled">{minOr(d.modelled.forecastCappedMin)}</dd>
                  <dt>Eroare prognoză</dt>
                  <dd className="figure">
                    {d.forecastError ? `${signed(d.forecastError.errorMin)} (observat ${minOr(d.forecastError.observedMin)})` : 'dovezi insuficiente'}
                  </dd>
                </dl>
              ) : (
                <p className="dr-note">Fără prognoză înghețată (lipsește linia de bază).</p>
              )}
            </section>
          </div>
          <div className="dr-table-wrap" tabIndex={0} role="region" aria-label={`Locații înainte și după, ${r.originName} la ${clock(r.atMs, tz)}`}>
          <table className="dr-table">
            <thead>
              <tr>
                <th>Locație</th>
                <th className="num">Așteptare înainte</th>
                <th className="num">După</th>
                <th className="num">Δ</th>
                <th className="num">Coadă (pers.)</th>
                <th className="num">Model după</th>
                <th className="num">Măsurători</th>
              </tr>
            </thead>
            <tbody>
              {d.venues.map((v) => (
                <VenueRow key={v.venueId} v={v} />
              ))}
            </tbody>
          </table>
          </div>
          {d.flags.length > 0 && (
            <ul className="dr-flags">
              {d.flags.map((f) => (
                <li key={f.code + f.text}>
                  <strong>De revizuit:</strong> {f.text}
                  <br />
                  <span className="dr-suggest">Sugestie (nu se aplică automat): {f.suggestion}</span>
                </li>
              ))}
            </ul>
          )}
          {d.evidence.notes.length > 0 && (
            <ul className="dr-notes">
              {d.evidence.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          )}
        </>
      )}
    </article>
  );
}

export default function DecisionReviewPage() {
  const [day, setDay] = useState<string | null>(() => new URLSearchParams(window.location.search).get('day'));
  const [data, setData] = useState<Response | null>(null);
  // The day the shown data was asked for (the server may answer an unknown ?day= with another day).
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [error, setError] = useState<'auth' | 'load' | null>(null);

  // Latest request wins: switching days aborts the old one, and a late reply never overwrites a newer day.
  const ctrlRef = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    ctrlRef.current?.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    try {
      const res = await fetch(`/api/ops/decision-review${day ? `?day=${encodeURIComponent(day)}` : ''}`, {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted) return;
      if (res.status === 401 || res.status === 403) return setError('auth');
      const body = (await res.json()) as Response & { ok?: boolean };
      if (ctrl.signal.aborted) return;
      if (!res.ok || body.ok === false) throw new Error(String(res.status));
      setData(body);
      setLoadedFor(day);
      setError(null);
    } catch {
      if (!ctrl.signal.aborted) setError('load');
    }
  }, [day]);

  useEffect(() => {
    void load();
    // No polling while the tab is hidden; refresh once when it comes back.
    const t = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 30_000);
    const onVis = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(t);
      document.removeEventListener('visibilitychange', onVis);
      ctrlRef.current?.abort();
    };
  }, [load]);

  const pick = (d: string) => {
    setDay(d);
    const url = new URL(window.location.href);
    url.searchParams.set('day', d);
    window.history.replaceState(null, '', url);
  };

  const rv = data?.review;
  const tz = data?.config.timeZone ?? 'Europe/Bucharest';
  return (
    <main className="dr">
      <div className="dr-top">
        <a className="qr-btn qr-btn-quiet" href="/ops">
          ← Ops
        </a>
        <h1 className="text-title">Revizuire decizii</h1>
      </div>
      <p className="dr-lede">Ce am schimbat și ce s-a întâmplat după, pe zi de festival.</p>
      {error === 'auth' && (
        <p className="dr-warn" role="alert">
          Doar pentru operatori. <a href="/ops">Autentifică-te în Ops</a>, apoi revino aici.
        </p>
      )}
      {error === 'load' && (
        <p className="dr-warn" role="alert">
          Nu s-a putut încărca. Reîncerc la 30 s.
        </p>
      )}
      {!data && !error && (
        <p className="dr-subtle" role="status">
          Se încarcă deciziile…
        </p>
      )}
      {data && rv && (
        <>
          <div className="dr-bar">
            <label>
              <span className="dr-kicker">Zi de festival</span>
              <select value={day ?? rv.day} onChange={(e) => pick(e.target.value)}>
                {data.days.map((d) => (
                  <option key={d} value={d}>
                    {dayLabel(d)}
                    {d === data.today ? ' (azi)' : ''}
                  </option>
                ))}
              </select>
            </label>
            <span className="dr-subtle">
              {data.config.opening} → {data.config.closing} ({tz === 'Europe/Bucharest' ? 'ora României' : tz}) · {DAY_STATE[rv.state]} · {countRo(rv.counts.approved, 'aprobată', 'aprobate')},{' '}
              {countRo(rv.counts.preview, 'previzualizare', 'previzualizări')}, {countRo(rv.counts.abandoned, 'abandonată', 'abandonate')}
            </span>
            <button type="button" className="qr-btn qr-btn-quiet" onClick={() => void load()}>
              Reîncarcă
            </button>
          </div>
          {data.outOfHours > 0 && (
            <p className="dr-subtle">
              {data.outOfHours === 1
                ? 'O decizie a fost luată în afara programului și nu aparține niciunei zile.'
                : `${countRo(data.outOfHours, 'decizie', 'decizii')} au fost luate în afara programului și nu aparțin niciunei zile.`}
            </p>
          )}
          {day !== loadedFor ? (
            // Another day was picked: never show the old day's decisions under the new day's name.
            <p className="dr-subtle" role="status">
              Se încarcă {day ? dayLabel(day) : 'ziua'}…
            </p>
          ) : rv.decisions.length === 0 ? (
            <p className="dr-empty">
              Nicio intervenție în această zi. Nu există nimic de atribuit; cozile din această zi au evoluat fără campanii.
            </p>
          ) : (
            rv.decisions.map((d) => <DecisionCard key={d.record.id} d={d} tz={tz} />)
          )}
          <p className="dr-subtle dr-foot">
            „Observat” = așteptări măsurate și scanări reale; „Model” = prognoza înghețată la aprobare. Cheltuiala e calculată pe coș
            presupus. Atribuirea lipsește când intervențiile se suprapun, lipsesc măsurători sau scanări offline se mai pot sincroniza.
          </p>
        </>
      )}
    </main>
  );
}
