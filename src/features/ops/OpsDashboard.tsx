import { useCallback, useEffect, useMemo, useState } from 'react';
import type { OperatingMode, RadarWorldState, VenueLiveState } from '@/engine/types';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import { QrSvg } from '@/components/QrSvg';
import { useRadar, type RadarContextValue } from '@/lib/radar-client';
import { NibiruCrowdTwin3D, severityGlyph, severityVar, type TwinFallbackReason, type TwinView } from './NibiruCrowdTwin3D';
import { ForecastWhatIfPanel } from './ForecastWhatIfPanel';
import { SponsorRoiPanel } from './SponsorRoiPanel';
import { OpsCopilotDrawer } from './OpsCopilotDrawer';
import { fmtEurK, fmtInt, fmtMin, fmtX } from './ops-format';

/*
 * Ops command center for the 16:9 stage projector (1920×1080 and 1280×720).
 * Keys: 1/2/3 camera · L night/daylight · Shift+G 3D/2D · Shift+D demo conductor.
 */

type Tab = 'plan' | 'whatif' | 'roi' | 'copilot';
type ConductorAction = Parameters<RadarContextValue['runConductor']>[0];

const TABS: { id: Tab; label: string }[] = [
  { id: 'plan', label: 'Plan AI' },
  { id: 'whatif', label: 'What-if' },
  { id: 'roi', label: 'Sponsor ROI' },
  { id: 'copilot', label: 'Copilot' },
];

const CONDUCTOR: { key: string; label: string; action: ConductorAction; extra?: Record<string, unknown> }[] = [
  { key: '1', label: 'Calm 22:45', action: 'reset_calm' },
  { key: '2', label: 'Val 23:00', action: 'trigger_surge' },
  { key: '3', label: 'Aprobă 220', action: 'approve_220' },
  { key: '4', label: 'Simulează 40 Claim-uri', action: 'simulate_claims', extra: { count: 40 } },
  { key: '5', label: 'Caniculă 35°C', action: 'toggle_heatwave' },
  { key: '6', label: 'POS căzut la Sunset', action: 'simulate_broken_sunset' },
  { key: '7', label: 'Squad rally', action: 'simulate_squad_rally' },
  { key: '8', label: 'Simulează offline', action: 'toggle_offline' },
];

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

function stopped(vs: VenueLiveState | undefined): boolean {
  return !!vs && (vs.severity === 'paused' || vs.severity === 'outage' || vs.opStatus !== 'open');
}

/* ------------------------------------------------------------------ alerts */

interface Alert {
  id: string;
  glyph: string;
  tone: 'jam' | 'build' | 'muted';
  text: string;
}

function buildAlerts(state: RadarWorldState | null, isOnline: boolean): Alert[] {
  if (!state) return [];
  const out: Alert[] = [];
  if (state.heatwaveActive) {
    out.push({
      id: 'heat',
      glyph: '◆',
      tone: 'jam',
      text: `Caniculă ${Math.round(state.ambientTempC)}°C · apa gratuită Lidl urcă în aplicație, vouchere pentru alcool doar 18+`,
    });
  }
  for (const v of NIBIRU_VENUES) {
    const vs = state.venues[v.id];
    if (!vs || !stopped(vs)) continue;
    const why =
      vs.severity === 'outage' || vs.opStatus === 'paused_pos'
        ? 'POS căzut'
        : vs.opStatus === 'paused_ice'
          ? 'fără gheață'
          : 'pus pe pauză de Staff';
    out.push({
      id: `out-${v.id}`,
      glyph: '✕',
      tone: 'jam',
      text: `${v.shortName}: ${why} · scos din campanie, fanii sunt trimiși la celelalte baruri`,
    });
  }
  if (state.simulatedOffline || !isOnline) {
    out.push({ id: 'off', glyph: '▲', tone: 'build', text: 'Fără rețea · cozile sunt estimate din program; răscumpărările se sincronizează la revenire' });
  }
  if (state.lastAlertRo && !out.some((a) => a.text === state.lastAlertRo)) {
    out.push({ id: 'last', glyph: '▲', tone: 'build', text: state.lastAlertRo });
  }
  return out;
}

/* ---------------------------------------------------------------- Plan AI */

function PlanPanel() {
  const { state, approveCampaign } = useRadar();
  const [approving, setApproving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const proposed = state?.proposedCampaign ?? null;
  const active = state?.activeCampaign ?? null;
  const camp = proposed ?? active;

  const approve = async () => {
    setApproving(true);
    setErr(null);
    try {
      await approveCampaign();
    } catch {
      setErr('Aprobarea nu a ajuns la server. Mai apasă o dată.');
    } finally {
      setApproving(false);
    }
  };

  if (!camp) {
    return (
      <div className="ops-panel-scroll">
        <h2 className="ops-h2">Nicio campanie propusă.</h2>
        <p className="ops-lede">
          Toate barurile sunt sub prag. AI-ul propune o campanie când prognoza T+15 trece de 15 min la un bar.
        </p>
        <TargetsTable state={state} />
      </div>
    );
  }

  const origin = VENUE_BY_ID[camp.originVenueId];
  const ovs = state?.venues[camp.originVenueId];
  const discount = camp.allocations[0]?.discountPct ?? 15;
  const sponsors = Array.from(new Set(camp.allocations.map((a) => a.sponsorName))).join(' + ');
  const used = camp.allocations.reduce((s, a) => s + a.claimed + a.redeemed, 0);
  const redeemed = camp.allocations.reduce((s, a) => s + a.redeemed, 0);
  const isProposed = camp === proposed && camp.status === 'proposed';
  const minsLeft = Math.max(0, Math.round((camp.expiresAtMs - (state?.serverTimeMs ?? Date.now())) / 60000));

  return (
    <div className="ops-panel-scroll">
      <div className="ops-sec-head">
        <h2 className="ops-h2">
          {isProposed ? 'Propunere AI' : 'Campanie activă'}: {fmtInt(camp.totalCap)} vouchere −{discount}%
        </h2>
        <span className="ops-kicker">{sponsors}</span>
      </div>

      <div className="ops-plan">
        <div className="ops-plan-hd">
          <span>Bar</span>
          <span className="num">acum</span>
          <span />
          <span className="num">după</span>
          <span className="num">plafon</span>
        </div>
        <div className="ops-plan-row is-origin">
          <span>
            {origin?.shortName ?? camp.originVenueId}
            <span className="ops-subtle"> origine</span>
          </span>
          <span className="num" style={{ color: severityVar(ovs?.severity) }}>
            {severityGlyph(ovs?.severity)} {fmtMin(camp.originCurrentWaitMin ?? ovs?.effectiveWaitMin)}
          </span>
          <span className="ops-arrow">→</span>
          <span className="num">{fmtMin(camp.originForecastCappedMin ?? ovs?.waitForecastT15Capped)}</span>
          <span className="num ops-subtle">–</span>
        </div>
        {camp.allocations.map((a) => {
          const vs = state?.venues[a.venueId];
          const off = stopped(vs) || a.status === 'withdrawn';
          const fill = a.cap > 0 ? (a.claimed + a.redeemed) / a.cap : 0;
          return (
            <div key={a.venueId} className={`ops-plan-row ${off ? 'is-off' : ''}`}>
              <span>
                {VENUE_BY_ID[a.venueId]?.shortName ?? a.venueName}
                <span className="ops-subtle"> · {a.walkMin} min pe jos · {a.sponsorName}</span>
                {off && <span className="ops-flag"> ✕ oprit</span>}
              </span>
              <span className="num">{fmtMin(a.currentWaitMin ?? a.expectedWaitBeforeMin)}</span>
              <span className="ops-arrow">→</span>
              <span className="num">{fmtMin(a.expectedWaitAfterMin)}</span>
              <span className="num">
                {fmtInt(a.cap)}
                {!isProposed && (
                  <span className="ops-meter" aria-label={`${a.claimed + a.redeemed} din ${a.cap} folosite`}>
                    <i style={{ transform: `scaleX(${Math.min(1, fill)})` }} />
                  </span>
                )}
              </span>
            </div>
          );
        })}
      </div>

      <p className="ops-note">
        Plafoanele opresc oferta înainte ca un bar țintă să treacă de 10 min, ca să nu mutăm coada. Buget maxim{' '}
        <b className="ops-mono">€{fmtInt(camp.budgetCeilingEur)}</b> · expiră în {minsLeft} min.
      </p>
      {camp.fanCopyRo && <blockquote className="ops-quote">„{camp.fanCopyRo}”</blockquote>}

      {isProposed ? (
        <button type="button" className="qr-btn qr-btn-accent ops-approve" onClick={() => void approve()} disabled={approving}>
          {approving ? 'Se aprobă…' : `Aprobă ${fmtInt(camp.totalCap)} vouchere`}
        </button>
      ) : (
        <div className="ops-live-strip">
          <div>
            <b className="ops-mono">{fmtInt(used)}</b>/{fmtInt(camp.totalCap)} din plafon
          </div>
          <div>
            <b className="ops-mono">{fmtInt(redeemed)}</b> răscumpărate
          </div>
          <div className="ops-subtle">{camp.status === 'active' ? 'live' : camp.status === 'exhausted' ? 'plafon atins' : 'expirată'}</div>
        </div>
      )}
      {err && <p className="ops-note" style={{ color: 'var(--build)' }}>▲ {err}</p>}
    </div>
  );
}

function TargetsTable({ state }: { state: RadarWorldState | null }) {
  const bars = NIBIRU_VENUES.filter((v) => v.kind === 'bar' || v.kind === 'food');
  return (
    <table className="ops-table" style={{ marginTop: 12 }}>
      <thead>
        <tr>
          <th>Bar</th>
          <th className="num">Coadă</th>
          <th className="num">T+15</th>
        </tr>
      </thead>
      <tbody>
        {bars.map((v) => {
          const vs = state?.venues[v.id];
          return (
            <tr key={v.id}>
              <td>{v.shortName}</td>
              <td className="num" style={{ color: stopped(vs) ? 'var(--muted)' : severityVar(vs?.severity) }}>
                {stopped(vs) ? '✕ oprit' : `${severityGlyph(vs?.severity)} ${fmtMin(vs?.effectiveWaitMin)}`}
              </td>
              <td className="num">{fmtMin(vs?.waitForecastT15NoAction)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/* --------------------------------------------------------------- dashboard */

export default function OpsDashboard() {
  const radar = useRadar();
  const { state, theme, toggleTheme, runConductor, connected, isOnline } = radar;
  const [view, setView] = useState<TwinView>('3d');
  const [fallbackReason, setFallbackReason] = useState<TwinFallbackReason | null>(null);
  const [preset, setPreset] = useState(0);
  const [tab, setTab] = useState<Tab>('plan');
  const [conductorOpen, setConductorOpen] = useState(false);
  const [conductorLast, setConductorLast] = useState<string | null>(null);
  const [modeBusy, setModeBusy] = useState(false);

  const qrUrl = typeof window !== 'undefined' ? `${window.location.origin}/` : '/';

  const fireConductor = useCallback(
    (key: string) => {
      const c = CONDUCTOR.find((x) => x.key === key);
      if (!c) return;
      setConductorLast(`${c.key} · ${c.label}`);
      if (c.action === 'approve_220') setTab('plan');
      runConductor(c.action, c.extra).catch(() => setConductorLast(`${c.key} · ${c.label} · eșuat`));
    },
    [runConductor],
  );

  const toggleView = useCallback(() => {
    setView((v) => (v === '3d' ? '2d' : '3d'));
    setFallbackReason('manual');
  }, []);

  const onFallback = useCallback((reason: TwinFallbackReason) => {
    setView('2d');
    setFallbackReason(reason);
  }, []);

  const setMode = useCallback(
    (mode: OperatingMode) => {
      if (state?.mode === mode) return;
      setModeBusy(true);
      runConductor('set_mode', { mode })
        .catch(() => undefined)
        .finally(() => setModeBusy(false));
    },
    [runConductor, state?.mode],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTyping(e.target)) return;
      if (e.shiftKey && e.code === 'KeyG') {
        e.preventDefault();
        toggleView();
        return;
      }
      if (e.shiftKey && e.code === 'KeyD') {
        e.preventDefault();
        setConductorOpen((o) => !o);
        return;
      }
      if (e.key === 'Escape') {
        setConductorOpen(false);
        return;
      }
      if (!e.shiftKey && e.code === 'KeyL') {
        toggleTheme();
        return;
      }
      const digit = /^Digit([1-8])$/.exec(e.code)?.[1];
      if (!digit || e.shiftKey) return;
      if (conductorOpen) {
        fireConductor(digit);
      } else if (Number(digit) <= 3) {
        setPreset(Number(digit) - 1);
        if (view === '2d') setView('3d');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [conductorOpen, fireConductor, toggleTheme, toggleView, view]);

  const alerts = useMemo(() => buildAlerts(state, isOnline), [state, isOnline]);

  const worst = useMemo(() => {
    let best: { name: string; vs: VenueLiveState } | null = null;
    for (const v of NIBIRU_VENUES) {
      if (v.kind !== 'bar' && v.kind !== 'food') continue;
      const vs = state?.venues[v.id];
      if (!vs || stopped(vs)) continue;
      if (!best || vs.effectiveWaitMin > best.vs.effectiveWaitMin) best = { name: v.shortName, vs };
    }
    return best;
  }, [state]);

  const k = state?.kpis;
  const mode = state?.mode ?? 'surge';
  const headline =
    worst && worst.vs.severity === 'jam'
      ? `${worst.name} se umple.`
      : state?.activeCampaign?.status === 'active'
        ? 'Valul se împarte.'
        : 'Festivalul curge.';

  return (
    <div className="ops-root" data-mode={mode}>
      <style>{OPS_CSS}</style>

      {/* ------------------------------------------------------------ header */}
      <header className="ops-header">
        <div className="ops-title">
          <div className="ops-kicker">
            Queue Radar · Ops · {mode === 'promenade' ? 'Nibiru Promenadă' : 'Nibiru / Beach, Please!'}
            <span className={`ops-conn ${connected ? 'is-on' : ''}`}>
              {connected ? '● live' : '▲ reconectare'}
            </span>
          </div>
          <h1 className="ops-h1">
            <span className="ops-clock">{state?.simClockLabel ?? '--:--'}</span> {headline}
          </h1>
        </div>

        <div className="ops-toggles">
          <div className="ops-seg" role="group" aria-label="Mod">
            <button type="button" aria-pressed={mode === 'surge'} disabled={modeBusy} onClick={() => setMode('surge')}>
              Val festival
            </button>
            <button type="button" aria-pressed={mode === 'promenade'} disabled={modeBusy} onClick={() => setMode('promenade')}>
              Nibiru Promenadă
            </button>
          </div>
          <div className="ops-seg" role="group" aria-label="Temă">
            <button type="button" aria-pressed={theme === 'night'} onClick={() => theme !== 'night' && toggleTheme()}>
              Noapte
            </button>
            <button type="button" aria-pressed={theme === 'paper'} onClick={() => theme !== 'paper' && toggleTheme()}>
              Zi <kbd>L</kbd>
            </button>
          </div>
          <div className="ops-seg" role="group" aria-label="Vizualizare">
            <button type="button" aria-pressed={view === '3d'} onClick={() => view !== '3d' && toggleView()}>
              3D
            </button>
            <button type="button" aria-pressed={view === '2d'} onClick={() => view !== '2d' && toggleView()}>
              2D <kbd>⇧G</kbd>
            </button>
          </div>
        </div>

        <a className="ops-qr" href={qrUrl} target="_blank" rel="noreferrer" aria-label="Aplicația pentru fani">
          <QrSvg value={qrUrl} size={96} label="QR către aplicația pentru fani" />
          <span>
            <b>Scanează</b>
            <br />
            aplicația fanilor
          </span>
        </a>
      </header>

      {/* --------------------------------------------------------- KPI strip */}
      <section className="ops-kpis" aria-label="Indicatori">
        <div className="ops-kpi">
          <div className="ops-kpi-v" style={{ color: severityVar(worst?.vs.severity) }}>
            <span className="ops-kpi-glyph" aria-hidden="true">{severityGlyph(worst?.vs.severity)}</span>
            {fmtInt(k?.worstWaitMin ?? worst?.vs.effectiveWaitMin)}
            <small> min</small>
          </div>
          <div className="ops-kpi-k">cea mai lungă coadă{worst ? ` · ${worst.name}` : ''}</div>
        </div>
        <div className="ops-kpi">
          <div className="ops-kpi-v">
            {fmtEurK(k?.atRiskGmvEurPerHr)}
            <small>/h</small>
          </div>
          <div className="ops-kpi-k">
            vânzări în risc
          </div>
        </div>
        <div className="ops-kpi">
          <div className="ops-kpi-v">
            {fmtEurK(k?.directVerifiedGmvEur)}
            <small> · {fmtX(k?.directRoasAllIn)}</small>
          </div>
          <div className="ops-kpi-k">
            GMV verificat · ROAS
          </div>
        </div>
        <div className="ops-kpi">
          <div className="ops-kpi-v">
            {fmtInt(k?.fansShifted)}
            <small> · {fmtInt(k?.verifiedRedemptions)}</small>
          </div>
          <div className="ops-kpi-k">fani mutați · răscumpărați</div>
        </div>
        <p className="ops-kpi-note">
          <span className="ops-est-word">estimat</span> · cozi, vânzări în risc și ROAS vin din simulator. Claim-urile și
          răscumpărările sunt numărate live.
        </p>
      </section>

      {/* -------------------------------------------------------------- main */}
      <main className="ops-main">
        <section className="ops-left" aria-label="Harta live">
          <div className="ops-twin">
            <NibiruCrowdTwin3D
              state={state}
              theme={theme}
              view={view}
              preset={preset}
              onPresetChange={setPreset}
              onFallback={onFallback}
              fallbackReason={fallbackReason}
            />
          </div>
          <div className="ops-ribbon" role="status" aria-live="polite">
            {alerts.length === 0 ? (
              <span className="ops-ribbon-item" style={{ color: 'var(--muted)' }}>
                <span style={{ color: 'var(--clear)' }}>●</span> Fără alerte · caniculă și căderi POS apar aici
              </span>
            ) : (
              alerts.map((a) => (
                <span key={a.id} className="ops-ribbon-item">
                  <span style={{ color: a.tone === 'jam' ? 'var(--jam)' : a.tone === 'build' ? 'var(--build)' : 'var(--muted)' }}>
                    {a.glyph}
                  </span>{' '}
                  {a.text}
                </span>
              ))
            )}
          </div>
        </section>

        <section className="ops-right">
          <nav className="ops-tabs" role="tablist" aria-label="Panouri">
            {TABS.map((t) => (
              <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}>
                {t.label}
                {t.id === 'plan' && state?.proposedCampaign?.status === 'proposed' && <span className="ops-dot" aria-label="propunere nouă" />}
              </button>
            ))}
          </nav>
          <div className="ops-tabpanel" role="tabpanel">
            {tab === 'plan' && <PlanPanel />}
            {tab === 'whatif' && <ForecastWhatIfPanel />}
            {tab === 'roi' && <SponsorRoiPanel />}
            {tab === 'copilot' && <OpsCopilotDrawer />}
          </div>
        </section>
      </main>

      {/* --------------------------------------------------- demo conductor */}
      {conductorOpen && (
        <aside className="ops-conductor" aria-label="Demo conductor">
          <div className="ops-kicker">Demo conductor · Shift+D închide · tasta = acțiune</div>
          <div className="ops-conductor-grid">
            {CONDUCTOR.map((c) => (
              <button key={c.key} type="button" onClick={() => fireConductor(c.key)}>
                <kbd>{c.key}</kbd> {c.label}
              </button>
            ))}
          </div>
          {conductorLast && <div className="ops-subtle">ultima: {conductorLast}</div>}
        </aside>
      )}
    </div>
  );
}

/* --------------------------------------------------------------------- css */

const OPS_CSS = `
.ops-root{height:100dvh;width:100vw;overflow:hidden;display:grid;grid-template-rows:auto auto minmax(0,1fr);
  background:var(--bg);color:var(--ink);font-family:var(--sans);font-size:clamp(13px,0.8vw,17px);line-height:1.4}
.ops-root button{font:inherit}
.ops-root button:not(.qr-btn){color:inherit}
.ops-mono,.ops-root .num{font-family:var(--mono);font-variant-numeric:tabular-nums}
.ops-kicker{font-family:var(--mono);font-size:.78em;font-weight:500;letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}
.ops-subtle{color:var(--muted);font-size:.9em}
.ops-est{display:inline-block;margin-left:.45em;padding:0 .35em;font:500 .72em/1.5 var(--mono);letter-spacing:.04em;
  color:var(--muted);box-shadow:inset 0 0 0 1px var(--rule-strong);border-radius:3px;vertical-align:.12em;text-transform:none}
kbd{font:500 .78em var(--mono);padding:0 .3em;border-radius:3px;box-shadow:inset 0 0 0 1px var(--rule-strong);color:var(--muted)}

.ops-header{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:center;gap:1.4em;
  padding:.8em 1.6em .7em;border-bottom:1px solid var(--rule)}
.ops-h1{font-family:var(--serif);font-weight:400;font-size:clamp(28px,2.6vw,52px);line-height:1;letter-spacing:-.02em;margin:.12em 0 0;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ops-clock{font-family:var(--mono);font-size:.62em;letter-spacing:-.02em;color:var(--muted);vertical-align:.12em;margin-right:.2em}
.ops-conn{margin-left:1em;color:var(--build)}
.ops-conn.is-on{color:var(--clear)}
.ops-toggles{display:flex;gap:.6em;flex-wrap:wrap;justify-content:flex-end}
.ops-seg{display:inline-flex;border-radius:9px;box-shadow:inset 0 0 0 1px var(--rule-strong);padding:2px}
.ops-seg button{border:0;background:transparent;padding:.42em .8em;border-radius:7px;cursor:pointer;color:var(--muted);
  font-size:.92em;font-weight:500;white-space:nowrap;transition:background-color 160ms ease,color 160ms ease}
.ops-seg button[aria-pressed=true]{background:var(--raised-2);color:var(--ink)}
.ops-seg button:disabled{cursor:progress}
.ops-qr{display:flex;align-items:center;gap:.7em;color:var(--muted);text-decoration:none;font-size:.86em;line-height:1.25}
.ops-qr b{color:var(--ink);font-weight:600}
.ops-qr svg{width:clamp(64px,4.8vw,100px)!important;height:auto!important}

.ops-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border-bottom:1px solid var(--rule)}
.ops-kpi{padding:.55em 1.6em .65em;border-left:1px solid var(--rule);min-width:0}
.ops-kpi:first-child{border-left:0}
.ops-kpi-v{font-family:var(--mono);font-variant-numeric:tabular-nums;font-weight:500;letter-spacing:-.03em;
  font-size:clamp(26px,2.4vw,48px);line-height:1.05;white-space:nowrap}
.ops-kpi-v small{font-size:.5em;color:var(--muted);font-weight:400;letter-spacing:0}
.ops-kpi-glyph{font-size:.45em;vertical-align:.35em;margin-right:.25em}
.ops-kpi-k{color:var(--muted);font-size:.95em;margin-top:.15em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

.ops-main{display:grid;grid-template-columns:minmax(0,60fr) minmax(0,40fr);min-height:0}
.ops-left{display:grid;grid-template-rows:minmax(0,1fr) auto;min-height:0;border-right:1px solid var(--rule)}
.ops-twin{position:relative;min-height:0}
.ops-ribbon{display:flex;flex-wrap:wrap;gap:.3em 1.6em;padding:.6em 1.6em;border-top:1px solid var(--rule);font-size:1em;min-height:2.8em}
.ops-ribbon-item{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}

.ops-right{display:grid;grid-template-rows:auto minmax(0,1fr);min-height:0}
.ops-tabs{display:flex;border-bottom:1px solid var(--rule);padding:0 1.2em}
.ops-tabs button{position:relative;border:0;background:transparent;cursor:pointer;padding:.75em .9em .7em;color:var(--muted);
  font-weight:500;font-size:1em;box-shadow:inset 0 -2px 0 transparent;transition:color 160ms ease,box-shadow 160ms ease}
.ops-tabs button[aria-selected=true]{color:var(--ink);box-shadow:inset 0 -2px 0 var(--ink)}
.ops-tabs button:focus-visible,.ops-seg button:focus-visible{outline:2px solid var(--ink);outline-offset:-3px;border-radius:7px}
.ops-dot{display:inline-block;width:.45em;height:.45em;border-radius:50%;background:var(--accent);margin-left:.4em;vertical-align:.15em}
.ops-tabpanel{min-height:0;position:relative}
.ops-panel-scroll{position:absolute;inset:0;overflow:auto;padding:1em 1.6em 1.4em}

.ops-sec-head{display:flex;align-items:baseline;justify-content:space-between;gap:1em;margin-bottom:.5em}
.ops-h2{font-family:var(--serif);font-weight:400;font-size:clamp(22px,1.75vw,34px);line-height:1.05;letter-spacing:-.015em;margin:0}
.ops-h3{font-family:var(--serif);font-weight:400;font-size:clamp(18px,1.3vw,26px);line-height:1.1;margin:0}
.ops-lede{color:var(--body);margin:.4em 0 0;max-width:42em}
.ops-note{color:var(--muted);font-size:.92em;margin:.7em 0 0}
.ops-est-word{color:var(--muted)}
.ops-est-note{margin:.4em 0 .6em}
.ops-kpi-note{grid-column:1/-1;margin:0;padding:6px 20px 8px;border-top:1px solid var(--rule);color:var(--muted);font-size:11.5px;line-height:1.4}
.ops-empty{color:var(--muted);padding:1.2em 0}
.ops-flag{color:var(--jam);font-size:.85em;font-family:var(--mono)}
.ops-btn-sm{height:2.4em;padding:0 1em;border-radius:9px;font-size:.92em}

.ops-table{width:100%;border-collapse:collapse;font-size:.98em}
.ops-table th{font:500 .76em var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--muted);text-align:left;
  padding:.4em .5em .4em 0;border-bottom:1px solid var(--rule-strong);white-space:nowrap}
.ops-table td{padding:.5em .5em .5em 0;border-bottom:1px solid var(--rule);vertical-align:baseline}
.ops-table .num{text-align:right;white-space:nowrap}
.ops-table th:last-child,.ops-table td:last-child{padding-right:0}
.ops-table tr.is-pick td{font-weight:600}

.ops-plan{margin-top:.3em}
.ops-plan-hd,.ops-plan-row{display:grid;grid-template-columns:minmax(0,1fr) 5.2em 1.2em 5.2em 5em;gap:.4em;align-items:baseline}
.ops-plan-hd{font:500 .76em var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--muted);padding-bottom:.35em;border-bottom:1px solid var(--rule-strong)}
.ops-plan-row{padding:.6em 0;border-bottom:1px solid var(--rule);font-size:1.06em}
.ops-plan-row .num{font-size:1.06em}
.ops-plan-row.is-origin{font-weight:600}
.ops-plan-row.is-off{color:var(--muted)}
.ops-plan-row.is-off .num{text-decoration:line-through}
.ops-arrow{color:var(--muted);text-align:center}
.ops-meter{display:block;height:3px;margin-top:.3em;background:var(--rule);border-radius:2px;overflow:hidden}
.ops-meter i{display:block;height:100%;background:var(--ink);transform-origin:left center;transition:transform 400ms var(--ease-out)}
.ops-quote{margin:.8em 0 0;padding:0 0 0 .9em;border-left:2px solid var(--rule-strong);color:var(--body);font-size:.95em}
.ops-approve{width:100%;height:3.4em;margin-top:1em;font-size:clamp(17px,1.25vw,24px);border-radius:12px}
.ops-live-strip{display:flex;gap:1.6em;align-items:baseline;margin-top:1em;padding:.8em 0;border-top:1px solid var(--rule-strong);font-size:1.05em}
.ops-live-strip b{font-size:1.6em;font-weight:500}

.ops-axis{font:500 13px var(--mono);fill:var(--muted)}
.ops-endlabel{font:500 14px var(--sans);fill:var(--ink)}
.ops-endval{font-family:var(--mono);font-weight:600}
.ops-tooltip{position:absolute;pointer-events:none;min-width:200px;padding:.5em .7em;border-radius:8px;background:var(--raised);
  box-shadow:inset 0 0 0 1px var(--rule-strong),var(--panel-shadow);font-size:.92em}
.ops-tooltip-h{font-family:var(--mono);color:var(--muted);margin-bottom:.2em}
.ops-tooltip-row{display:grid;grid-template-columns:18px 1fr auto;gap:.5em;align-items:center}
.ops-tooltip-row b{font-family:var(--mono);font-weight:600}
.ops-controls{display:grid;gap:.45em;margin-top:.6em;padding-top:.7em;border-top:1px solid var(--rule)}
.ops-ctl{display:grid;grid-template-columns:9em minmax(0,1fr) 6em;gap:.8em;align-items:center}
.ops-ctl-k{color:var(--muted)}
.ops-ctl-v{font-family:var(--mono);text-align:right}
.ops-ctl input[type=range]{width:100%;accent-color:var(--ink)}
.ops-select{font:inherit;color:var(--ink);background:var(--raised);border:0;box-shadow:inset 0 0 0 1px var(--rule-strong);border-radius:7px;padding:.3em .5em}

.ops-ask{display:flex;gap:.5em;margin-top:.3em}
.ops-input{flex:1;min-width:0;height:2.6em;padding:0 .8em;border-radius:9px;border:0;background:var(--raised);color:var(--ink);
  font:inherit;box-shadow:inset 0 0 0 1px var(--rule-strong)}
.ops-input:focus{outline:2px solid var(--ink);outline-offset:1px}
.ops-btn-sm.is-live{box-shadow:inset 0 0 0 1px var(--jam);color:var(--jam)}
.ops-quick{display:flex;flex-wrap:wrap;gap:.4em;margin-top:.7em}
.ops-chip-btn{border:0;background:transparent;box-shadow:inset 0 0 0 1px var(--rule-strong);border-radius:999px;padding:.35em .8em;
  cursor:pointer;color:var(--body);font-size:.92em;transition:background-color 160ms ease,transform 140ms var(--ease-out)}
.ops-chip-btn:hover:not(:disabled){background:var(--raised-2)}
.ops-chip-btn:active:not(:disabled){transform:scale(.97)}
.ops-answer{margin-top:1.1em;padding-top:.9em;border-top:1px solid var(--rule-strong);transition:opacity 160ms ease}
.ops-answer-h{font-family:var(--serif);font-weight:400;font-size:clamp(22px,1.6vw,32px);line-height:1.1;margin:.2em 0 .4em}
.ops-bullets{margin:0;padding-left:1.1em;color:var(--body)}
.ops-bullets li{margin:.25em 0}
.ops-chips{display:flex;flex-wrap:wrap;gap:.35em;margin-top:.8em}
.ops-chip{font:500 .8em var(--mono);padding:.2em .55em;border-radius:5px;box-shadow:inset 0 0 0 1px var(--rule-strong);color:var(--body)}
.ops-chip-quiet{color:var(--muted);box-shadow:inset 0 0 0 1px var(--rule)}
.ops-suggest{display:flex;justify-content:space-between;align-items:center;gap:1em;margin-top:1em;padding:.8em 0;border-top:1px solid var(--rule)}
.ops-suggest-label{font-weight:600;margin-top:.15em}

.ops-conductor{position:fixed;left:50%;bottom:1.4em;transform:translateX(-50%);z-index:50;width:min(880px,calc(100vw - 32px));
  padding:.9em 1.1em;border-radius:12px;background:var(--raised);box-shadow:inset 0 0 0 1px var(--rule-strong),var(--panel-shadow);
  animation:opsConductorIn 200ms var(--ease-out) both}
.ops-conductor-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.4em;margin:.6em 0 .4em}
.ops-conductor-grid button{text-align:left;border:0;background:transparent;box-shadow:inset 0 0 0 1px var(--rule);border-radius:8px;
  padding:.5em .6em;cursor:pointer;transition:background-color 140ms ease,transform 140ms var(--ease-out)}
.ops-conductor-grid button:hover{background:var(--raised-2)}
.ops-conductor-grid button:active{transform:scale(.97)}
@keyframes opsConductorIn{from{opacity:0;transform:translate(-50%,8px)}to{opacity:1;transform:translate(-50%,0)}}

@media (max-height:760px){
  .ops-header{padding:.5em 1.2em .45em}
  .ops-kpi{padding:.4em 1.2em .45em}
  .ops-panel-scroll{padding:.8em 1.2em 1em}
  .ops-ribbon{padding:.45em 1.2em}
}
@media (max-width:1100px){
  .ops-toggles .ops-seg button kbd{display:none}
}
`;
