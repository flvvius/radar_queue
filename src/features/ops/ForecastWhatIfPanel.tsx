import { InterventionPanel } from './InterventionPanel';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { ForecastPoint, RadarWorldState, WhatIfBranchSummary } from '@/engine/types';
import type { TwinPolicy, TwinRunResult } from '@/engine/digital-twin';
import { NIBIRU_VENUES, TARGET_BAR_IDS } from '@/engine/nibiru-venues';
import { useRadar } from '@/lib/radar-client';
import { EstimatNote, fmtEur, fmtInt, fmtMin, fmtX, smoothPath } from './ops-format';

/*
 * T+15 forecast for the Origin bar + what-if controls.
 * Series are told apart by dash pattern, area fill and end-of-line labels, never colour alone.
 * Look: Apple Stocks / Weather (smooth lines, gradient area under the recommended policy,
 * soft gridlines, lollipop selection with a solid tooltip).
 */

type SeriesKey = 'observedMin' | 'noActionMin' | 'mapOnlyMin' | 'cappedVouchersMin';

const SERIES: { key: SeriesKey; label: string; color: string; dash?: string; width: number; area?: boolean }[] = [
  { key: 'observedMin', label: 'Observat', color: 'var(--ink)', width: 2.5 },
  { key: 'noActionMin', label: 'Fără acțiune', color: 'var(--jam)', dash: '6 6', width: 2 },
  { key: 'mapOnlyMin', label: 'Doar hartă', color: 'var(--build)', dash: '0.1 6', width: 2.75 },
  { key: 'cappedVouchersMin', label: 'Vouchere plafonate', color: 'var(--accent)', width: 3, area: true },
];

const POLICY_ROWS: { key: keyof RadarWorldState['whatIfSummary']; label: string }[] = [
  { key: 'NO_ACTION', label: 'Fără acțiune' },
  { key: 'MAP_ONLY', label: 'Doar hartă' },
  { key: 'CAPPED_VOUCHERS', label: 'Vouchere plafonate' },
];

const WALK_AWAY_MIN = 9;

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

function ForecastChart({
  points,
  originName,
  markMinute = null,
}: {
  points: ForecastPoint[];
  originName: string;
  markMinute?: number | null;
}) {
  const [wrapRef, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const height = Math.round(Math.min(300, Math.max(200, width * 0.42)));
  // Wide: room on the right for the longest end label ("Vouchere plafonate 12"). Compact side panel:
  // the labels move to a legend above the chart so the plot keeps its width.
  const compact = width < 520;
  const pad = { l: 40, r: compact ? 16 : 180, t: 24, b: 32 };
  const iw = Math.max(80, width - pad.l - pad.r);
  const ih = height - pad.t - pad.b;

  const sorted = useMemo(() => [...points].sort((a, b) => a.minuteOffset - b.minuteOffset), [points]);
  const xMin = sorted[0]?.minuteOffset ?? -30;
  const xMax = sorted[sorted.length - 1]?.minuteOffset ?? 20;
  const yMaxRaw = Math.max(
    WALK_AWAY_MIN + 3,
    ...sorted.flatMap((p) => SERIES.map((s) => p[s.key] ?? 0)),
  );
  const yMax = Math.ceil(yMaxRaw / 5) * 5;
  const x = (m: number) => pad.l + ((m - xMin) / Math.max(1, xMax - xMin)) * iw;
  const y = (v: number) => pad.t + ih - (v / yMax) * ih;

  const paths = SERIES.map((s) => {
    const pts = sorted.filter((p) => p[s.key] !== null && p[s.key] !== undefined);
    const xy = pts.map((p) => ({ x: x(p.minuteOffset), y: y(p[s.key] as number) }));
    const d = smoothPath(xy);
    const area = s.area && xy.length > 1 ? `${d} L${xy[xy.length - 1].x.toFixed(1)} ${y(0).toFixed(1)} L${xy[0].x.toFixed(1)} ${y(0).toFixed(1)} Z` : null;
    const lastPt = pts[pts.length - 1];
    return { s, d, area, last: lastPt ? { x: x(lastPt.minuteOffset), y: y(lastPt[s.key] as number), v: lastPt[s.key] as number } : null };
  });

  // End labels: spread vertically so they never collide (min 18 px apart).
  const ends = paths
    .filter((p) => p.last && p.s.key !== 'observedMin')
    .map((p) => ({ ...p, ly: p.last!.y }))
    .sort((a, b) => a.ly - b.ly);
  for (let i = 1; i < ends.length; i++) {
    if (ends[i].ly - ends[i - 1].ly < 18) ends[i].ly = ends[i - 1].ly + 18;
  }
  // Pushed past the plot floor (calm 2–3 min endpoints): walk the stack back up.
  const floor = pad.t + ih;
  for (let i = ends.length - 1; i >= 0; i--) {
    const max = i === ends.length - 1 ? floor : ends[i + 1].ly - 18;
    if (ends[i].ly > max) ends[i].ly = max;
  }

  const ticks: number[] = [];
  for (let v = 0; v <= yMax; v += yMax > 30 ? 10 : 5) ticks.push(v);
  const xStep = xMax - xMin > 30 ? 10 : 5;
  const xTicks = sorted.filter((p) => p.minuteOffset % xStep === 0);
  const nowPoint = sorted.find((p) => p.minuteOffset === 0);
  const hp = hover !== null ? sorted[hover] : null;

  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const m = xMin + ((e.clientX - r.left) / r.width) * (xMax - xMin);
    let best = 0;
    for (let i = 1; i < sorted.length; i++) {
      if (Math.abs(sorted[i].minuteOffset - m) < Math.abs(sorted[best].minuteOffset - m)) best = i;
    }
    setHover(best);
  };

  if (sorted.length < 2) {
    return (
      <div ref={wrapRef} className="relative">
        <div className="ops-empty">Prognoza apare la primul snapshot de la server.</div>
      </div>
    );
  }

  return (
    <div ref={wrapRef} className="relative">
      {compact && (
        <ul style={{ display: 'flex', flexWrap: 'wrap', gap: '.35em 1em', margin: '0 0 .4em', padding: 0, listStyle: 'none' }}>
          {ends.map(({ s, last }) => (
            <li key={s.key} style={{ display: 'inline-flex', alignItems: 'center', gap: '.4em' }}>
              <svg width={18} height={8} aria-hidden="true">
                <line x1={2} x2={16} y1={4} y2={4} stroke={s.color} strokeWidth={2.75} strokeDasharray={s.dash} strokeLinecap="round" />
              </svg>
              <span className="ops-endlabel" style={{ color: 'var(--ink)' }}>
                {s.label} <b className="ops-endval">{Math.round(last!.v)}</b>
              </span>
            </li>
          ))}
        </ul>
      )}
      <svg width={width} height={height} role="img" aria-label={`Coada la ${originName}: observat și prognoză T+15 pentru trei politici`}>

        {/* past: a faint wash, like Weather's elapsed hours */}
        {nowPoint && xMin < 0 && (
          <rect x={pad.l} y={pad.t} width={Math.max(0, x(0) - pad.l)} height={ih} rx={10} fill="var(--fill-2)" opacity={0.6} />
        )}

        {ticks.map((v) => (
          <g key={v}>
            <line x1={pad.l} x2={pad.l + iw} y1={y(v)} y2={y(v)} stroke="var(--rule)" strokeWidth={1} strokeLinecap="round" />
            <text x={pad.l - 10} y={y(v) + 4} textAnchor="end" className="ops-axis">
              {v}
            </text>
          </g>
        ))}
        <text x={pad.l - 10} y={pad.t - 10} textAnchor="end" className="ops-axis">min</text>
        {xTicks.map((p) => (
          <text key={p.minuteOffset} x={x(p.minuteOffset)} y={height - 8} textAnchor="middle" className="ops-axis">
            {p.label}
          </text>
        ))}

        {/* 9-minute walk-away line */}
        <line x1={pad.l} x2={pad.l + iw} y1={y(WALK_AWAY_MIN)} y2={y(WALK_AWAY_MIN)} stroke="var(--muted)" strokeWidth={1.5} strokeDasharray="0.1 5" strokeLinecap="round" />
        <text x={pad.l + iw - 4} y={y(WALK_AWAY_MIN) + 16} textAnchor="end" className="ops-axis">
          {iw < 300 ? '9 min · 36% pleacă' : '9 min · 36% pleacă din coadă'}
        </text>

        {paths.map(({ s, area }) => (area ? <path key={`a-${s.key}`} d={area} fill={s.color} fillOpacity={0.12} /> : null))}

        {nowPoint && (
          <g>
            <line x1={x(0)} x2={x(0)} y1={pad.t} y2={pad.t + ih} stroke="var(--rule-strong)" strokeWidth={1.5} strokeLinecap="round" />
            <rect x={x(0) - 21} y={pad.t - 20} width={42} height={18} rx={9} fill="var(--ink)" />
            <text x={x(0)} y={pad.t - 7} textAnchor="middle" className="ops-now-pill">
              acum
            </text>
          </g>
        )}

        {markMinute !== null && markMinute >= xMin && markMinute <= xMax && (
          <line x1={x(markMinute)} x2={x(markMinute)} y1={pad.t} y2={pad.t + ih} stroke="var(--accent)" strokeWidth={2} strokeDasharray="4 4" strokeLinecap="round" pointerEvents="none" />
        )}

        {paths.map(({ s, d }) => (
          <path key={s.key} d={d} fill="none" stroke={s.color} strokeWidth={s.width} strokeDasharray={s.dash} strokeLinecap="round" strokeLinejoin="round" />
        ))}

        {ends.map(({ s, last, ly }) => (
          <g key={s.key}>
            <circle cx={last!.x} cy={last!.y} r={3.5} fill={s.color} />
            {!compact && (<>
            <line x1={last!.x + 8} x2={last!.x + 24} y1={ly} y2={ly} stroke={s.color} strokeWidth={s.width} strokeDasharray={s.dash} strokeLinecap="round" />
            <text x={last!.x + 30} y={ly + 4.5} className="ops-endlabel">
              {s.label} <tspan className="ops-endval">{Math.round(last!.v)}</tspan>
            </text>
            </>)}
          </g>
        ))}

        {hp && (
          <g pointerEvents="none">
            <line x1={x(hp.minuteOffset)} x2={x(hp.minuteOffset)} y1={pad.t} y2={pad.t + ih} stroke="var(--ink)" strokeOpacity={0.35} strokeWidth={1.5} strokeLinecap="round" />
            {SERIES.map((s) =>
              hp[s.key] !== null && hp[s.key] !== undefined ? (
                <circle key={s.key} cx={x(hp.minuteOffset)} cy={y(hp[s.key] as number)} r={5.5} fill={s.color} stroke="var(--raised)" strokeWidth={2.5} />
              ) : null,
            )}
          </g>
        )}
        <rect
          x={pad.l}
          y={pad.t}
          width={iw}
          height={ih}
          fill="transparent"
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
        />
      </svg>
      {hp && (
        <div
          className="ops-tooltip"
          style={{
            left: Math.min(width - 210, Math.max(0, x(hp.minuteOffset) + 14)),
            top: pad.t + 4,
          }}
        >
          <div className="ops-tooltip-h">{hp.label}</div>
          {SERIES.map((s) =>
            hp[s.key] !== null && hp[s.key] !== undefined ? (
              <div key={s.key} className="ops-tooltip-row">
                <svg width={18} height={8} aria-hidden="true">
                  <line x1={2} x2={16} y1={4} y2={4} stroke={s.color} strokeWidth={2.75} strokeDasharray={s.dash} strokeLinecap="round" />
                </svg>
                <span>{s.label}</span>
                <b>{fmtMin(hp[s.key])}</b>
              </div>
            ) : null,
          )}
        </div>
      )}
    </div>
  );
}

/** Twin origin bar for previews (mirrors TWIN_ORIGIN_ID; kept local so the twin code stays out of the client bundle). */
const PREVIEW_ORIGIN_ID = 'bar-nord';
const TWIN_BAR_IDS: readonly string[] = [PREVIEW_ORIGIN_ID, ...TARGET_BAR_IDS];
const PREVIEW_HORIZON_MIN = 15;
const PREVIEW_POLICIES: TwinPolicy[] = ['NO_ACTION', 'MAP_ONLY', 'CAPPED_VOUCHERS'];

export type ForecastPreviewEvent = {
  branches: TwinRunResult['branches'];
  brokenVenueId: string | null;
  minute: number;
  policy: TwinPolicy;
} | null;

export interface ForecastWhatIfPanelProps {
  /** Private preview for a parent view (e.g. the 3D twin). `null` = back to live. */
  onPreview?: (data: ForecastPreviewEvent) => void;
}

interface PreviewData {
  key: string;
  summary: RadarWorldState['whatIfSummary'];
  forecast: ForecastPoint[];
  branches: TwinRunResult['branches'];
  elapsedMs: number;
}

const ctlKey = (delay: number, temp: number, broken: string) => `${delay}|${temp}|${broken}`;

function parsePreview(data: unknown, key: string): PreviewData {
  const d = data as Partial<PreviewData> & { ok?: boolean; error?: string };
  if (!d || typeof d !== 'object' || d.ok === false) throw new Error(d?.error || 'BAD_RESPONSE');
  const okSummary = d.summary && PREVIEW_POLICIES.every((p) => d.summary?.[p] && typeof d.summary[p] === 'object');
  const okBranches = d.branches && PREVIEW_POLICIES.every((p) => d.branches?.[p]?.waitSeries);
  if (!okSummary || !Array.isArray(d.forecast) || !okBranches) throw new Error('BAD_RESPONSE');
  return {
    key,
    summary: d.summary!,
    forecast: d.forecast,
    branches: d.branches!,
    elapsedMs: typeof d.elapsedMs === 'number' ? d.elapsedMs : 0,
  };
}

export function ForecastWhatIfPanel({ onPreview }: ForecastWhatIfPanelProps = {}) {
  const { state } = useRadar();
  const liveTemp = Math.round(state?.ambientTempC ?? 28);
  const [delay, setDelay] = useState(0);
  // Follows the live temperature until the operator moves the slider (a heatwave toggle must show up here).
  const [tempOverride, setTemp] = useState<number | null>(null);
  const temp = tempOverride ?? liveTemp;
  const [broken, setBroken] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewData | null>(null);
  const [minute, setMinute] = useState(PREVIEW_HORIZON_MIN);
  const [policy, setPolicy] = useState<TwinPolicy>('CAPPED_VOUCHERS');
  const key = ctlKey(delay, temp, broken);
  // Only call the API when the controls change (StrictMode-safe: compare, don't count mounts).
  const lastSent = useRef(key);
  const seq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const onPreviewRef = useRef(onPreview);
  onPreviewRef.current = onPreview;

  const touched = delay !== 0 || tempOverride !== null || broken !== '';
  useEffect(() => {
    if (key === lastSent.current) return;
    // Still on live settings (only the live temperature moved): nothing to preview.
    if (!touched) {
      // back on live settings: drop the old preview and any request still in flight
      lastSent.current = key;
      seq.current++;
      abortRef.current?.abort();
      abortRef.current = null;
      setPreview(null);
      setErr(null);
      setBusy(false);
      return;
    }
    const id = window.setTimeout(() => {
      lastSent.current = key;
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      const my = ++seq.current;
      setBusy(true);
      setErr(null);
      // Private preview: same-origin fetch, the response is NOT applied to the shared live state.
      fetch('/api/twin/what-if', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ setDelayMin: delay, ambientTempC: temp, brokenVenueId: broken || null }),
        signal: ac.signal,
      })
        .then(async (res) => {
          const data: unknown = await res.json().catch(() => null);
          if (!res.ok) throw new Error((data as { error?: string } | null)?.error || `HTTP ${res.status}`);
          return parsePreview(data, key);
        })
        .then((p) => {
          if (my !== seq.current) return; // a newer request or a reset superseded this one
          setPreview(p);
        })
        .catch(() => {
          if (my !== seq.current || ac.signal.aborted) return;
          setErr('Simularea nu a răspuns. Previzualizarea de mai jos (dacă există) arată setările anterioare.');
        })
        .finally(() => {
          if (my === seq.current) setBusy(false);
        });
    }, 280);
    return () => window.clearTimeout(id);
  }, [key, delay, temp, broken, touched]);

  // abort in-flight work and release the parent's preview on unmount
  useEffect(
    () => () => {
      seq.current++;
      abortRef.current?.abort();
      onPreviewRef.current?.(null);
    },
    [],
  );

  // The scrubber is local; the parent (whole dashboard + map) hears a minute change only once
  // the thumb rests ~150 ms. New preview data or a policy switch goes up at once.
  const pushed = useRef<{ preview: PreviewData | null; policy: TwinPolicy } | null>(null);
  useEffect(() => {
    const send = () => {
      pushed.current = { preview, policy };
      onPreviewRef.current?.(preview ? { branches: preview.branches, minute, policy, brokenVenueId: preview.key.split('|')[2] || null } : null);
    };
    const p = pushed.current;
    if (!p || p.preview !== preview || p.policy !== policy) {
      send();
      return;
    }
    const id = window.setTimeout(send, 150);
    return () => window.clearTimeout(id);
  }, [preview, minute, policy]);

  const delayRef = useRef<HTMLInputElement>(null);
  const resetToLive = () => {
    seq.current++;
    abortRef.current?.abort();
    abortRef.current = null;
    const k = ctlKey(0, liveTemp, '');
    lastSent.current = k;
    setDelay(0);
    setTemp(null);
    setBroken('');
    setPreview(null);
    setErr(null);
    setBusy(false);
    setMinute(PREVIEW_HORIZON_MIN);
  };

  const isPreview = preview !== null;
  const previewStale = isPreview && preview.key !== key;
  const liveOriginId = state?.proposedCampaign?.originVenueId ?? state?.activeCampaign?.originVenueId ?? 'bar-nord';
  const originId = isPreview ? PREVIEW_ORIGIN_ID : liveOriginId;
  const venueName = (id: string) => NIBIRU_VENUES.find((v) => v.id === id)?.shortName ?? 'BAR 13';
  const originName = venueName(originId);
  const liveOriginName = venueName(liveOriginId);
  const summary = isPreview ? preview.summary : state?.whatIfSummary;
  const points = isPreview ? preview.forecast : (state?.forecast ?? []);
  // Only the bars the twin simulates: the server turns any other «broken» bar into none (TWIN_BARS in server/store.ts).
  const bars = NIBIRU_VENUES.filter((v) => TWIN_BAR_IDS.includes(v.id));
  const scrubBranch = isPreview ? preview.branches[policy] : null;
  const scrubWait = scrubBranch?.waitSeries[PREVIEW_ORIGIN_ID]?.[minute];
  const scrubQueue = scrubBranch?.queueSeries?.[PREVIEW_ORIGIN_ID]?.[minute];
  const policyLabel = (p: TwinPolicy) => POLICY_ROWS.find((r) => r.key === p)?.label ?? p;

  return (
    <div className="ops-panel-scroll">
      <div className="ops-sec-head">
        <h2 className="ops-h2 text-display">Coada la {originName}, T+15</h2>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, margin: '4px 0 8px' }}>
        <span
          className="ops-chip"
          style={
            isPreview
              ? { background: 'var(--build)', color: 'var(--raised)', fontWeight: 700 }
              : { fontWeight: 700 }
          }
          aria-live="polite"
        >
          {isPreview ? '◇ Previzualizare privată' : '● Live'}
        </span>
        {isPreview && <span className="ops-chip ops-chip-quiet">{preview.elapsedMs < 1 ? '<1' : Math.round(preview.elapsedMs)} ms</span>}
        {(isPreview || touched) && (
          <button
            type="button"
            className="qr-btn qr-btn-quiet ops-btn-sm"
            onClick={() => {
              resetToLive();
              // The button hides once back on live: keep keyboard focus on the first control.
              requestAnimationFrame(() => {
                const a = document.activeElement;
                if (!a || a === document.body) delayRef.current?.focus({ preventScroll: true });
              });
            }}
          >
            Înapoi la live
          </button>
        )}
      </div>
      {isPreview ? (
        <EstimatNote>
          doar pentru tine: nu schimbă starea live, campania sau ce văd fanii.{' '}
          {/* the twin always simulates one fixed origin bar: say so when it differs from the live one */}
          {originId !== liveOriginId
            ? `Simularea rulează mereu pe ${originName}, nu pe ${liveOriginName} din live.`
            : `Liniile arată coada la ${originName}.`}
        </EstimatNote>
      ) : (
        <EstimatNote>prognoza și cele trei politici de mai jos vin din simulator.</EstimatNote>
      )}

      <div
        className="ops-chart"
        style={isPreview ? { outline: '2px dashed var(--build)', outlineOffset: 4, borderRadius: 12, opacity: previewStale ? 0.6 : 1 } : undefined}
      >
        <ForecastChart points={points} originName={originName} markMinute={isPreview ? minute : null} />
      </div>

      <div className="ops-controls" aria-busy={busy}>
        <label className="ops-ctl">
          <span className="ops-ctl-k">Întârziere set</span>
          <input
            ref={delayRef}
            type="range"
            min={0}
            max={30}
            step={5}
            value={delay}
            style={{ '--p': `${(delay / 30) * 100}%` } as CSSProperties}
            onChange={(e) => setDelay(Number(e.target.value))}
          />
          <span className="ops-ctl-v">+{delay} min</span>
        </label>
        <label className="ops-ctl">
          <span className="ops-ctl-k">Temperatură</span>
          <input
            type="range"
            min={24}
            max={38}
            step={1}
            value={temp}
            style={{ '--p': `${((temp - 24) / 14) * 100}%` } as CSSProperties}
            onChange={(e) => setTemp(Number(e.target.value))}
          />
          <span className="ops-ctl-v">{temp}°C</span>
        </label>
        <label className="ops-ctl">
          <span className="ops-ctl-k">Bar căzut</span>
          <select value={broken} onChange={(e) => setBroken(e.target.value)} className="ops-select">
            <option value="">niciunul</option>
            {bars.map((v) => (
              <option key={v.id} value={v.id}>
                {v.shortName}
              </option>
            ))}
          </select>
          <span className="ops-ctl-v">{busy ? 'calculez…' : ''}</span>
        </label>
        {isPreview && (
          <label className="ops-ctl">
            <span className="ops-ctl-k">Minut</span>
            <input
              type="range"
              min={0}
              max={PREVIEW_HORIZON_MIN}
              step={1}
              value={minute}
              style={{ '--p': `${(minute / PREVIEW_HORIZON_MIN) * 100}%` } as CSSProperties}
              onChange={(e) => setMinute(Number(e.target.value))}
            />
            <span className="ops-ctl-v">
              {preview.forecast.find((p) => p.minuteOffset === minute)?.label ?? `T+${minute}`}
            </span>
          </label>
        )}
      </div>
      {isPreview && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, marginTop: 8 }}>
          <div className="seg" role="group" aria-label="Politică previzualizată">
            {PREVIEW_POLICIES.map((p) => (
              <button key={p} type="button" aria-pressed={policy === p} onClick={() => setPolicy(p)}>
                {policyLabel(p)}
              </button>
            ))}
          </div>
          <span className="ops-note" style={{ margin: 0 }}>
            T+{minute}: {originName} {fmtMin(scrubWait ?? null)}
            {scrubQueue !== undefined && <> · {fmtInt(Math.round(scrubQueue))} în coadă</>}
          </span>
        </div>
      )}
      {previewStale && !err && <p className="ops-note">Previzualizarea arată setările anterioare până răspunde simularea.</p>}
      {err && (
        <p className="ops-note" role="alert" style={{ color: 'var(--build)' }}>
          ▲ {err}
        </p>
      )}

      <div className="ops-sec-head" style={{ marginTop: 22 }}>
        <h3 className="ops-h3 text-display">
          Trei politici, aceeași seară
        </h3>
      </div>
      <div style={{ overflowX: 'auto', maxWidth: '100%' }} role="region" aria-label="Trei politici: comparație" tabIndex={0}>
      <table className="ops-table">
        <thead>
          <tr>
            <th>Politică</th>
            <th className="num">Vârf {originName}</th>
            <th className="num">Max la țintă</th>
            <th className="num">Răscump.</th>
            <th className="num">GMV net</th>
            <th className="num">ROAS net</th>
          </tr>
        </thead>
        <tbody>
          {POLICY_ROWS.map(({ key: rowKey, label }) => {
            const b: WhatIfBranchSummary | undefined = summary?.[rowKey];
            return (
              <tr key={rowKey} className={rowKey === 'CAPPED_VOUCHERS' ? 'is-pick' : undefined}>
                <td>{label}</td>
                <td className="num">{fmtMin(b?.originPeakWaitMin)}</td>
                <td className="num">
                  {fmtMin(b?.targetMaxWaitMin)}
                  {b?.herdingOccurred && <span className="ops-flag">◆ turmă</span>}
                </td>
                <td className="num">{fmtInt(b?.redemptions)}</td>
                <td className="num">{fmtEur(b?.netIncrementalGmvEur)}</td>
                <td className="num">{fmtX(b?.netRoas)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>
      <p className="ops-note">
        „Doar hartă” trimite pe toți la același bar, deci coada se mută („turmă”). Plafoanele pe 2+ baruri o împart.
      </p>
      {state && <InterventionPanel state={state} />}
    </div>
  );
}

export default ForecastWhatIfPanel;
