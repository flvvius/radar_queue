import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useRadar } from '@/lib/radar-client';
import type { AnalyticsBucket, AnalyticsDaySummary, AnalyticsRange, AnalyticsReport } from '../../../../server/ops-analytics';
import { fmt1, fmtEur, fmtInt } from '../ops-format';
import './analytics.css';

/*
 * /ops/analytics (#37): the long view behind the live map. One server report feeds the
 * charts, the totals and the table, so a filter changes all three together. The URL holds
 * the filters, so a view can be shared or reloaded.
 */

const RANGES: Array<{ id: AnalyticsRange; label: string }> = [
  { id: '1h', label: '1 h' },
  { id: '6h', label: '6 h' },
  { id: '24h', label: '24 h' },
  { id: '7d', label: '7 zile' },
];
const STEP_LABEL: Record<number, string> = { 60_000: '1 min', 300_000: '5 min', 900_000: '15 min', 3_600_000: '1 h' };

/** `day` (YYYY-MM-DD) shows one festival day, opening → closing, instead of the rolling range (#56) */
type Filters = { range: AnalyticsRange; day: string; venue: string; campaign: string };

function readFilters(): Filters {
  const p = new URLSearchParams(window.location.search);
  const r = p.get('range');
  return {
    range: RANGES.some((x) => x.id === r) ? (r as AnalyticsRange) : '1h',
    day: /^\d{4}-\d{2}-\d{2}$/.test(p.get('day') ?? '') ? p.get('day')! : '',
    venue: p.get('venue') ?? '',
    campaign: p.get('campaign') ?? '',
  };
}

function writeFilters(f: Filters) {
  const p = new URLSearchParams();
  if (f.day) p.set('day', f.day);
  else if (f.range !== '1h') p.set('range', f.range);
  if (f.venue) p.set('venue', f.venue);
  if (f.campaign) p.set('campaign', f.campaign);
  const qs = p.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
}

const hhmm = (ms: number, withDay = false) =>
  new Date(ms).toLocaleString('ro-RO', {
    ...(withDay ? { day: '2-digit', month: 'short' } : {}),
    hour: '2-digit',
    minute: '2-digit',
  });

/** "sâm. 12 dec." for festival day "2026-12-12" (the opening's local date) */
const dayLabel = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString('ro-RO', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const DAY_STATE_RO = { 'in-progress': 'în desfășurare', ended: 'încheiată', upcoming: 'urmează' } as const;

const SOURCE_RO = { observed: 'observat', simulated: 'simulat', mixed: 'mixt' } as const;

/* ------------------------------------------------------------- charts */

type Series = {
  key: keyof AnalyticsBucket;
  label: string;
  /** line: solid = observed-capable, dashed = simulated/modeled, dotted = forecast */
  style: 'solid' | 'dashed' | 'dotted' | 'bar' | 'bar-hatch';
  color: string;
};

const W = 640;
const H = 150;
const PAD_L = 40;
const PAD_B = 18;
const PAD_T = 8;

function Chart({
  title,
  unit,
  note,
  buckets,
  series,
  fmt,
  withDay,
  sourceOf,
}: {
  title: string;
  unit: string;
  note: string;
  buckets: AnalyticsBucket[];
  series: Series[];
  fmt: (n: number | null) => string;
  withDay: boolean;
  sourceOf?: (b: AnalyticsBucket) => string | null;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const n = buckets.length;
  const bars = series.filter((s) => s.style.startsWith('bar'));
  const lines = series.filter((s) => !s.style.startsWith('bar'));
  const val = (b: AnalyticsBucket, s: Series) => {
    const v = b[s.key];
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  };
  let max = 0;
  for (const b of buckets) {
    max = Math.max(max, bars.reduce((s, x) => s + (val(b, x) ?? 0), 0));
    for (const l of lines) max = Math.max(max, val(b, l) ?? 0);
  }
  const hasData = max > 0 || buckets.some((b) => series.some((s) => val(b, s) !== null && !s.style.startsWith('bar')));
  const top = niceMax(max);
  const plotW = W - PAD_L;
  const plotH = H - PAD_B - PAD_T;
  const x = (i: number) => PAD_L + ((i + 0.5) / n) * plotW;
  const y = (v: number) => PAD_T + plotH - (v / top) * plotH;
  const bw = Math.max(1, plotW / n - 2);

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = svgRef.current?.getBoundingClientRect();
    if (!r) return;
    const px = ((e.clientX - r.left) / r.width) * W;
    const i = Math.floor(((px - PAD_L) / plotW) * n);
    setHover(i >= 0 && i < n ? i : null);
  };

  const hb = hover !== null ? buckets[hover] : null;
  const ticks = [0, Math.floor(n / 2), n - 1].filter((v, i, a) => n > 0 && a.indexOf(v) === i);

  return (
    <figure className="an-chart">
      <figcaption className="an-chart-head">
        <span className="an-chart-title">{title}</span>
        <span className="an-chart-unit">{unit}</span>
      </figcaption>
      <ul className="an-legend" aria-label={`Legendă ${title}`}>
        {series.map((s) => (
          <li key={String(s.key)}>
            <svg width="22" height="10" aria-hidden="true">
              {s.style.startsWith('bar') ? (
                <rect x="4" y="1" width="14" height="8" rx="2" fill={s.color} fillOpacity={s.style === 'bar-hatch' ? 0.35 : 1} stroke={s.color} />
              ) : (
                <line x1="1" x2="21" y1="5" y2="5" stroke={s.color} strokeWidth="2" strokeDasharray={dash(s.style)} />
              )}
            </svg>
            {s.label}
          </li>
        ))}
      </ul>
      <div className="an-plot">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={`${title}, ${unit}. Valorile exacte sunt în tabelul de mai jos.`}
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
        >
          {[0, 0.5, 1].map((f) => (
            <g key={f}>
              <line x1={PAD_L} x2={W} y1={y(top * f)} y2={y(top * f)} className="an-grid" vectorEffect="non-scaling-stroke" />
              <text x={PAD_L - 6} y={y(top * f) + 4} className="an-axis" textAnchor="end">
                {fmt(top * f)}
              </text>
            </g>
          ))}
          {/* gaps: intervals with no sample are shaded so missing data never reads as zero */}
          {lines.length > 0 &&
            buckets.map((b, i) =>
              lines.every((l) => val(b, l) === null) && b.t < Date.now() ? (
                <rect key={`g${i}`} x={PAD_L + (i / n) * plotW} y={PAD_T} width={plotW / n} height={plotH} className="an-gap" />
              ) : null,
            )}
          {bars.length > 0 &&
            buckets.map((b, i) => {
              let acc = 0;
              return bars.map((s) => {
                const v = val(b, s) ?? 0;
                if (v <= 0) return null;
                const y0 = y(acc);
                acc += v;
                const y1 = y(acc);
                return (
                  <rect
                    key={`${i}-${String(s.key)}`}
                    x={x(i) - bw / 2}
                    y={y1}
                    width={bw}
                    height={Math.max(1, y0 - y1 - 1)}
                    rx={Math.min(2, bw / 2)}
                    fill={s.color}
                    fillOpacity={s.style === 'bar-hatch' ? 0.35 : 1}
                    stroke={s.style === 'bar-hatch' ? s.color : 'none'}
                    vectorEffect="non-scaling-stroke"
                  />
                );
              });
            })}
          {lines.map((s) => (
            <path
              key={String(s.key)}
              d={linePath(buckets.map((b) => val(b, s)), x, y)}
              fill="none"
              stroke={s.color}
              strokeWidth={2}
              strokeDasharray={dash(s.style)}
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={PAD_T} y2={PAD_T + plotH} className="an-cross" vectorEffect="non-scaling-stroke" />}
          {ticks.map((i) => (
            <text key={i} x={x(i)} y={H - 4} className="an-axis" textAnchor={i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}>
              {hhmm(buckets[i].t, withDay)}
            </text>
          ))}
        </svg>
        {!hasData && <p className="an-empty">Fără date în acest interval.</p>}
        {hb && (
          <div className="an-tip" style={{ left: `${(x(hover!) / W) * 100}%` }} role="status">
            <b>{hhmm(hb.t, withDay)}</b>
            {series.map((s) => (
              <span key={String(s.key)}>
                {s.label}: <b className="num">{val(hb, s) === null ? 'lipsă' : fmt(val(hb, s))}</b>
              </span>
            ))}
            {sourceOf?.(hb) && <span>sursă: {sourceOf(hb)}</span>}
          </div>
        )}
      </div>
      <p className="an-note">{note}</p>
    </figure>
  );
}

function dash(style: Series['style']): string | undefined {
  return style === 'dashed' ? '6 4' : style === 'dotted' ? '1 4' : undefined;
}

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const m = v / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}

/** Breaks the line at nulls; a lone point draws as a short dash so it stays visible. */
function linePath(vals: Array<number | null>, x: (i: number) => number, y: (v: number) => number): string {
  let d = '';
  let open = false;
  vals.forEach((v, i) => {
    if (v === null) {
      open = false;
      return;
    }
    const lone = !open && (vals[i + 1] ?? null) === null;
    d += `${open ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`;
    if (lone) d += `h0.1`;
    open = true;
  });
  return d;
}

/* --------------------------------------------------------------- page */

export default function OpsAnalyticsPage() {
  const { connected } = useRadar();
  const [filters, setFilters] = useState<Filters>(readFilters);
  const [report, setReport] = useState<AnalyticsReport | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async (f: Filters) => {
    const my = ++seq.current;
    setLoading(true);
    try {
      const p = new URLSearchParams(f.day ? { day: f.day } : { range: f.range });
      if (f.venue) p.set('venue', f.venue);
      if (f.campaign) p.set('campaign', f.campaign);
      const res = await fetch(`/api/ops/analytics?${p}`, { credentials: 'same-origin', cache: 'no-store' });
      const d = (await res.json().catch(() => null)) as { ok?: boolean; report?: AnalyticsReport; error?: string } | null;
      if (my !== seq.current) return;
      if (!res.ok || !d?.ok || !d.report) throw new Error(res.status === 401 || res.status === 403 ? 'Sesiunea de operator a expirat. Reîncarcă pagina.' : 'Serverul nu a răspuns.');
      setReport(d.report);
      setErr(null);
    } catch (e) {
      if (my === seq.current) setErr(e instanceof Error ? e.message : 'Serverul nu a răspuns.');
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    writeFilters(filters);
    void load(filters);
    const every = filters.range === '1h' && !filters.day ? 15_000 : 60_000;
    const t = window.setInterval(() => void load(filters), every);
    return () => window.clearInterval(t);
  }, [filters, load]);

  // reconnect: reload at once instead of waiting for the next poll
  const wasConnected = useRef(connected);
  useEffect(() => {
    if (connected && !wasConnected.current) void load(filters);
    wasConnected.current = connected;
  }, [connected, filters, load]);

  const set = (patch: Partial<Filters>) => setFilters((f) => ({ ...f, ...patch }));
  const r = report;
  const withDay = r ? !!r.day || r.range === '7d' || r.range === '24h' : false;
  const hours = r ? `${r.dayHours.opening}–${r.dayHours.closing}` : '';
  const dayOptions = r ? (r.day && !r.days.some((d) => d.day === r.day) ? [r.day, ...r.days.map((d) => d.day)] : r.days.map((d) => d.day)) : [];
  const past = useMemo(() => (r ? r.buckets.filter((b) => b.t <= r.generatedAtMs) : []), [r]);
  const venueName = r?.venues.find((v) => v.id === r.venueId)?.name;
  const scope = [venueName ?? 'toate barurile și standurile de mâncare', r?.campaignId ? 'o campanie' : 'toate campaniile'].join(' · ');
  const tot = r?.totals;
  const coverage = r ? Math.round((r.coverage.sampledBuckets / r.coverage.totalBuckets) * 100) : 0;

  return (
    <main className="an-root">
      <header className="an-head">
        <a className="qr-btn qr-btn-quiet an-back" href="/ops">
          <ArrowLeft size={18} aria-hidden="true" /> Înapoi la hartă
        </a>
        <div>
          <p className="kicker">Queue Radar · Ops</p>
          <h1 className="text-title an-h1">Analiză operațională</h1>
        </div>
      </header>

      <section className="an-filters" aria-label="Filtre">
        <div className="seg" role="group" aria-label="Interval">
          {RANGES.map((x) => (
            <button key={x.id} type="button" aria-pressed={!filters.day && filters.range === x.id} onClick={() => set({ range: x.id, day: '' })}>
              {x.label}
            </button>
          ))}
        </div>
        <label className="an-field">
          <span>Zi festival</span>
          <select value={filters.day} onChange={(e) => set({ day: e.target.value })}>
            <option value="">Interval mobil</option>
            {dayOptions.map((d) => (
              <option key={d} value={d}>
                {dayLabel(d)} · {hours}
              </option>
            ))}
          </select>
        </label>
        <label className="an-field">
          <span>Loc</span>
          <select value={filters.venue} onChange={(e) => set({ venue: e.target.value })}>
            <option value="">Toate</option>
            {r?.venues.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
        </label>
        <label className="an-field">
          <span>Campanie</span>
          <select value={filters.campaign} onChange={(e) => set({ campaign: e.target.value })}>
            <option value="">Toate</option>
            {r?.campaigns.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        <p className="an-meta" role="status" aria-live="polite">
          {err ? (
            <span className="an-err">▲ {err}{r ? ' Se arată ultimele date primite.' : ''}</span>
          ) : loading && !r ? (
            'Se încarcă…'
          ) : r ? (
            <>
              Actualizat {hhmm(r.generatedAtMs)} · ultima măsurătoare {r.lastSampleMs ? hhmm(r.lastSampleMs, true) : 'niciuna'} · interval{' '}
              {STEP_LABEL[r.stepMs] ?? ''} · acoperire {coverage}%{!connected && ' · ▲ reconectare'}
            </>
          ) : null}
        </p>
      </section>

      {r && tot && (
        <>
          <section className="an-totals" aria-label="Totaluri pentru filtrele alese">
            <Stat label="Așteptare medie" value={tot.waitAvgMin === null ? '–' : `${fmt1(tot.waitAvgMin)} min`} foot={`maxim ${tot.waitMaxMin === null ? '–' : `${fmt1(tot.waitMaxMin)} min`}`} />
            <Stat label="Vouchere revendicate" value={fmtInt(tot.claimsObserved)} foot={`observate · +${fmtInt(tot.claimsSimulated)} simulate`} />
            <Stat
              label="Răscumpărări verificate"
              value={fmtInt(tot.redeemedObserved)}
              foot={`${fmtInt(tot.redeemedObservedOffline)} offline · +${fmtInt(tot.redeemedSimulated)} simulate · ${fmtInt(tot.redeemedReview)} în verificare`}
            />
            <Stat label="Cost decontat" value={fmtEur(tot.spendObservedEur, 2)} foot={`observat · +${fmtEur(tot.spendSimulatedEur, 2)} simulat`} />
            <Stat
              label="Vânzări în risc"
              value={tot.atRiskAvgEurPerHr === null ? '–' : `${fmtEur(tot.atRiskAvgEurPerHr)}/h`}
              foot="modelat, medie pe interval"
            />
            <Stat label="Densitate maximă" value={tot.densityPeak === null ? '–' : `${fmt1(tot.densityPeak)}`} foot="oameni/m² · simulat, tot situl" />
          </section>
          <p className="an-scope">
            Arată: {r.day ? `ziua de festival ${dayLabel(r.day)}, ${hhmm(r.fromMs, true)} → ${hhmm(r.toMs, true)} · ` : ''}
            {scope}. Totalurile, graficele și tabelul folosesc aceleași intervale.
          </p>

          <div className="an-grid-charts">
            <Chart
              title="Așteptare la coadă"
              unit="minute"
              buckets={r.buckets}
              withDay={withDay}
              fmt={(v) => (v === null ? '–' : fmt1(v))}
              sourceOf={(b) => (b.waitSource ? SOURCE_RO[b.waitSource] : null)}
              series={[
                { key: 'waitAvgMin', label: 'Medie (măsurat/simulat)', style: 'solid', color: 'var(--ink)' },
                { key: 'waitMaxMin', label: 'Maxim', style: 'dashed', color: 'var(--body)' },
                { key: 'waitForecastMin', label: 'Prognoză făcută cu 15 min înainte', style: 'dotted', color: 'var(--accent-text)' },
              ]}
              note="Sursă: estimatorul de coadă pentru barurile și standurile deschise (pauzele, închiderile și căderile POS nu intră, ca în antetul /ops). Observat = senzor real sau numărătoare manuală/cameră din ultimele 2 min; restul e simulat. Zonele gri = fără date."
            />
            <Chart
              title="Densitatea mulțimii"
              unit="oameni/m², maxim"
              buckets={r.buckets}
              withDay={withDay}
              fmt={(v) => (v === null ? '–' : fmt1(v))}
              series={[{ key: 'densityPeak', label: 'Vârf simulat', style: 'dashed', color: 'var(--ink)' }]}
              note="Sursă: fluxul de mulțime simulat (telefoane + camere), tot situl; filtrul de loc nu se aplică."
            />
            <Chart
              title="Vouchere revendicate"
              unit="pe interval"
              buckets={r.buckets}
              withDay={withDay}
              fmt={(v) => (v === null ? '–' : fmtInt(v))}
              series={[
                { key: 'claimsObserved', label: 'Observate', style: 'bar', color: 'var(--accent)' },
                { key: 'claimsSimulated', label: 'Simulate', style: 'bar-hatch', color: 'var(--accent)' },
              ]}
              note="Sursă: voucherele emise, la ora revendicării. Tokenurile staff-demo nu intră."
            />
            <Chart
              title="Răscumpărări"
              unit="pe interval"
              buckets={r.buckets}
              withDay={withDay}
              fmt={(v) => (v === null ? '–' : fmtInt(v))}
              series={[
                { key: 'redeemedObserved', label: 'Verificate', style: 'bar', color: 'var(--accent)' },
                { key: 'redeemedSimulated', label: 'Simulate', style: 'bar-hatch', color: 'var(--accent)' },
              ]}
              note="Sursă: scanările la casă, la ora scanării (o sincronizare offline întârziată intră în minutul scanării). O scanare repetată contează o dată; cele în verificare nu intră."
            />
            <Chart
              title="Cost sponsor decontat"
              unit="€ pe interval"
              buckets={r.buckets}
              withDay={withDay}
              fmt={(v) => (v === null ? '–' : fmtEur(v))}
              series={[
                { key: 'spendObservedEur', label: 'Observat', style: 'bar', color: 'var(--accent)' },
                { key: 'spendSimulatedEur', label: 'Simulat', style: 'bar-hatch', color: 'var(--accent)' },
              ]}
              note="Sursă: registrul sponsorilor (reducere pe coșul presupus + taxa media). Sumele în verificare sunt 0 până la decizie."
            />
            <Chart
              title="Vânzări în risc"
              unit="€/h, modelat"
              buckets={r.buckets}
              withDay={withDay}
              fmt={(v) => (v === null ? '–' : fmtEur(v))}
              series={[{ key: 'atRiskEurPerHr', label: 'Modelat', style: 'dashed', color: 'var(--ink)' }]}
              note="Model (aceeași regulă ca antetul /ops): comenzi pe care casa le-ar servi × probabilitatea de a renunța la coada curentă × coș mediu presupus, la barurile și standurile deschise. Estimare, nu vânzări reale."
            />
          </div>

          <DayTable days={r.days} hours={hours} selected={r.day} onPick={(day) => set({ day })} />

          <section className="an-table-wrap" aria-label="Date exacte" tabIndex={0}>
            <table className="an-table">
              <caption>
                Valori exacte pe interval de {STEP_LABEL[r.stepMs] ?? ''} · {scope}
              </caption>
              <thead>
                <tr>
                  <th scope="col">Ora</th>
                  <th scope="col">Așteptare medie (min)</th>
                  <th scope="col">Maxim (min)</th>
                  <th scope="col">Sursă</th>
                  <th scope="col">Prognoză (min)</th>
                  <th scope="col">Densitate (oameni/m²)</th>
                  <th scope="col">Revendicări obs. / sim.</th>
                  <th scope="col">Răscumpărări obs. / sim.</th>
                  <th scope="col">În verificare</th>
                  <th scope="col">Cost obs. / sim.</th>
                  <th scope="col">În risc (€/h, model)</th>
                </tr>
              </thead>
              <tbody>
                {[...past].reverse().map((b) => (
                  <tr key={b.t} className={b.waitAvgMin === null ? 'is-gap' : undefined}>
                    <th scope="row">{hhmm(b.t, withDay)}</th>
                    <td>{b.waitAvgMin === null ? 'lipsă' : fmt1(b.waitAvgMin)}</td>
                    <td>{b.waitMaxMin === null ? '–' : fmt1(b.waitMaxMin)}</td>
                    <td>{b.waitSource ? SOURCE_RO[b.waitSource] : '–'}</td>
                    <td>{b.waitForecastMin === null ? '–' : fmt1(b.waitForecastMin)}</td>
                    <td>{b.densityPeak === null ? 'lipsă' : fmt1(b.densityPeak)}</td>
                    <td>
                      {fmtInt(b.claimsObserved)} / {fmtInt(b.claimsSimulated)}
                    </td>
                    <td>
                      {fmtInt(b.redeemedObserved)} / {fmtInt(b.redeemedSimulated)}
                    </td>
                    <td>{b.redeemedReview}</td>
                    <td>
                      {fmtEur(b.spendObservedEur, 2)} / {fmtEur(b.spendSimulatedEur, 2)}
                    </td>
                    <td>{b.atRiskEurPerHr === null ? '–' : fmtInt(b.atRiskEurPerHr)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </>
      )}
    </main>
  );
}

/** #56: one row per festival day (opening → closing), same totals as the cards; tap a day to open it */
function DayTable({ days, hours, selected, onPick }: { days: AnalyticsDaySummary[]; hours: string; selected: string | null; onPick: (day: string) => void }) {
  if (days.length === 0) return null;
  return (
    <section className="an-table-wrap" aria-label="Pe zile de festival" tabIndex={0}>
      <table className="an-table">
        <caption>Pe zile de festival · fiecare zi de la deschidere la închidere ({hours}), aceleași filtre</caption>
        <thead>
          <tr>
            <th scope="col">Ziua</th>
            <th scope="col">Stare</th>
            <th scope="col">Așteptare medie (min)</th>
            <th scope="col">Maxim (min)</th>
            <th scope="col">Revendicări obs. / sim.</th>
            <th scope="col">Răscumpărări obs. / sim.</th>
            <th scope="col">În verificare</th>
            <th scope="col">Cost obs. / sim.</th>
            <th scope="col">În risc (€/h, model)</th>
            <th scope="col">Densitate max.</th>
          </tr>
        </thead>
        <tbody>
          {days.map(({ day, state, totals: t }) => (
            <tr key={day} className={day === selected ? 'is-picked' : undefined}>
              <th scope="row">
                <button type="button" className="an-day-btn" aria-pressed={day === selected} onClick={() => onPick(day)}>
                  {dayLabel(day)}
                </button>
              </th>
              <td>{DAY_STATE_RO[state]}</td>
              <td>{t.waitAvgMin === null ? '–' : fmt1(t.waitAvgMin)}</td>
              <td>{t.waitMaxMin === null ? '–' : fmt1(t.waitMaxMin)}</td>
              <td>
                {fmtInt(t.claimsObserved)} / {fmtInt(t.claimsSimulated)}
              </td>
              <td>
                {fmtInt(t.redeemedObserved)} / {fmtInt(t.redeemedSimulated)}
              </td>
              <td>{fmtInt(t.redeemedReview)}</td>
              <td>
                {fmtEur(t.spendObservedEur, 2)} / {fmtEur(t.spendSimulatedEur, 2)}
              </td>
              <td>{t.atRiskAvgEurPerHr === null ? '–' : fmtInt(t.atRiskAvgEurPerHr)}</td>
              <td>{t.densityPeak === null ? '–' : fmt1(t.densityPeak)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Stat({ label, value, foot }: { label: string; value: string; foot: string }) {
  return (
    <div className="an-stat">
      <span className="an-stat-label">{label}</span>
      <span className="an-stat-v text-display num">{value}</span>
      <span className="an-stat-foot">{foot}</span>
    </div>
  );
}
