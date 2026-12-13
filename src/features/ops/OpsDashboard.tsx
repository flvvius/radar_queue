import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowRight, BadgeEuro, Footprints, Maximize2, Minimize2, PanelRightClose, PanelRightOpen, Settings2, Timer, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { OperatingMode, RadarWorldState, VenueLiveState } from '@/engine/types';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import { longestQueue } from '@/engine/ops-kpis';
import { useRadar, type RadarContextValue } from '@/lib/radar-client';
import { NibiruCrowdTwin3D, severityGlyph, severityVar, type TwinFallbackReason, type TwinView } from './NibiruCrowdTwin3D';
import { ForecastWhatIfPanel, type ForecastPreviewEvent } from './ForecastWhatIfPanel';
import { CameraPanel } from '../vision/CameraPanel';
import { DemoTape, DemoTapeLabel } from '@/components/DemoTape';
import { derivePreviewState, PREVIEW_POLICY_LABEL, type ActivePreview } from './preview-view';
import { SponsorRoiPanel } from './SponsorRoiPanel';
import { FlashActivationPanel } from './FlashActivationPanel';
import { SurgeSuggestionsPanel } from './SurgeSuggestionsPanel';
import { CampaignDraftsPanel } from './CampaignDraftsPanel';
import type { CampaignDraftInput } from '@/engine/campaign-drafts';
import { OpsCopilotDrawer } from './OpsCopilotDrawer';
import { OfflineReadinessBanner } from '@/components/OfflineReadinessBanner';
import { TimelineBar } from './TimelineBar';
import { fmtEurK, fmtInt, fmtMin, fmtX, smoothPath } from './ops-format';
import { nounRo } from '@/lib/ro-plural';
import { OfferReviewEditor } from './OfferReviewEditor';
import { OpsEditingContext } from './ops-editing';
import './ops-panel-wide.css';

/*
 * Ops command center for the 16:9 stage projector (1920×1080 and 1280×720).
 * Keys: 1/2/3 camera · L theme (in the settings menu) · Shift+G 3D/2D · Shift+D demo conductor.
 */

type Tab = 'plan' | 'offers' | 'flash' | 'whatif' | 'roi' | 'copilot' | 'camera';
type ConductorAction = Parameters<RadarContextValue['runConductor']>[0];

const TABS: { id: Tab; label: string }[] = [
  { id: 'plan', label: 'Plan AI' },
  { id: 'offers', label: 'Vouchers' },
  { id: 'flash', label: 'Activări' },
  { id: 'whatif', label: 'What-if' },
  { id: 'roi', label: 'Sponsor ROI' },
  { id: 'copilot', label: 'Copilot' },
  { id: 'camera', label: 'Cameră' },
];

/** Operating scenario (server `mode`): what each one changes in the simulator, in one line */
const SCENARIO: Record<OperatingMode, { label: string; kicker: string; note: string }> = {
  surge: {
    label: 'Noapte festival',
    kicker: 'Nibiru / Beach, Please! · noapte de festival',
    note: 'Concerte în Arena și Central Stage · valuri la baruri după fiecare set',
  },
  promenade: {
    label: 'Promenadă de zi',
    kicker: 'Nibiru Promenadă · zi, fără concerte',
    note: 'Fără concerte, fără valuri · barurile mai liniștite, food și apă mai căutate · coș mediu mai mare',
  },
};

const OFFLINE_ACTION_NOTE = 'Fără conexiune la server · acțiunea e oprită până revine rețeaua.';

const CONDUCTOR: { key: string; label: string; action: ConductorAction; extra?: Record<string, unknown> }[] = [
  { key: '1', label: 'Calm 22:45', action: 'reset_calm' },
  { key: '2', label: 'Val 23:00', action: 'trigger_surge' },
  { key: '3', label: 'Aprobă 220', action: 'approve_220' },
  { key: '4', label: 'Simulează 40 de revendicări', action: 'simulate_claims', extra: { count: 40 } },
  { key: '5', label: 'Caniculă 34°C', action: 'toggle_heatwave' },
  { key: '6', label: 'POS căzut la Ursus Remix', action: 'simulate_broken_sunset' },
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

function buildAlerts(state: RadarWorldState | null, isOnline: boolean, offlineShownInPanel = false): Alert[] {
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
  const activeCampaign = state.activeCampaign?.status === 'active' ? state.activeCampaign : null;
  for (const v of NIBIRU_VENUES) {
    const vs = state.venues[v.id];
    if (!vs) continue;
    if (vs.healthStatus === 'unknown' && vs.opStatus === 'open') {
      out.push({
        id: `unk-${v.id}`,
        glyph: '▲',
        tone: 'build',
        text: `${v.shortName}: telemetrie necunoscută (>3 min fără date${vs.telemetry ? ` · ${vs.telemetry.sensorsOnline}/${vs.telemetry.sensorsTotal} senzori${vs.telemetry.simulated ? ' simulați' : ''}` : ''}) · scos din rutele noi până la confirmare`,
      });
      continue;
    }
    if (!stopped(vs) && vs.healthStatus !== 'closed') continue;
    const why =
      vs.opStatus === 'closed' || vs.healthStatus === 'closed'
        ? 'închis'
        : vs.severity === 'outage' || vs.opStatus === 'paused_pos' || vs.healthStatus === 'suspected_fault'
          ? 'POS căzut'
          : vs.opStatus === 'paused_ice'
            ? 'fără gheață'
            : vs.manualPause
              ? `pus pe pauză de Staff ${vs.manualPause.durationMin} min (până la ${new Date(vs.manualPause.untilMs).toLocaleTimeString('ro-RO', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Bucharest' })})`
              : 'pus pe pauză de Staff';
    const others =
      v.kind === 'bar'
        ? 'celelalte baruri'
        : v.kind === 'water'
          ? 'celelalte puncte de apă'
          : v.kind === 'food'
            ? 'celelalte standuri'
            : 'celelalte puncte deschise';
    const effect =
      activeCampaign && activeCampaign.allocations.some((a) => a.venueId === v.id)
        ? activeCampaign.manualDraftId
          ? `fără vouchere noi aici, fanii sunt trimiși la ${others}`
          : `fără vouchere noi aici, locurile rămase trec la ${others}`
        : `fără recomandări noi, fanii sunt trimiși la ${others}`;
    out.push({
      id: `out-${v.id}`,
      glyph: '✕',
      tone: 'jam',
      text: `${v.shortName}: ${why} · ${effect}`,
    });
  }
  const passAlerts = state.affectedPassAlerts ?? [];
  if (passAlerts.length > 0) {
    const byVenue = new Map<string, number>();
    for (const a of passAlerts) byVenue.set(a.venueId, (byVenue.get(a.venueId) ?? 0) + 1);
    const summary = [...byVenue.entries()]
      .map(([vid, n]) => `${n} la ${VENUE_BY_ID[vid]?.shortName ?? vid}`)
      .join(', ');
    out.push({
      id: 'affected-passes',
      glyph: '◆',
      tone: 'jam',
      text: `${passAlerts.length} permise active vizează baruri indisponibile (${summary}) · fondurile rămân rezervate până la reconciliere`,
    });
  }
  if ((state.simulatedOffline || !isOnline) && !offlineShownInPanel) {
    out.push({ id: 'off', glyph: '▲', tone: 'build', text: 'Fără rețea · cozile sunt estimate din program; răscumpărările se sincronizează la revenire' });
  }
  // heat has its own live alert above (the server's copy says the same, or that it ended)
  if (state.lastAlertRo && !state.lastAlertRo.startsWith('Caniculă') && !out.some((a) => a.text === state.lastAlertRo)) {
    out.push({ id: 'last', glyph: '▲', tone: 'build', text: state.lastAlertRo });
  }
  return out;
}


/* ------------------------------------------------------------ KPI tiles */

type KpiKey = 'wait' | 'risk' | 'gmv' | 'fans';
const HISTORY_LEN = 48;
const HISTORY_STEP_MS = 4000;
const EMPTY_HISTORY: Record<KpiKey, number[]> = { wait: [], risk: [], gmv: [], fans: [] };

/** Client-side rolling history (one sample every ~4 s) so each KPI tile can draw a sparkline. */
function useKpiHistory(state: RadarWorldState | null, worstWait: number | undefined): Record<KpiKey, number[]> {
  const [hist, setHist] = useState(EMPTY_HISTORY);
  const lastAt = useRef(0);
  const lastSim = useRef<number | null>(null);
  const t = state?.serverTimeMs;
  useEffect(() => {
    if (!state || t === undefined) return;
    // serverTimeMs is wall clock and never goes back; «Calm 22:45» (and a rewind) moves the sim clock back instead.
    const sim = state.simSec ?? (state.sim ? state.sim.simMinute * 60 : null);
    const reset = t < lastAt.current || (sim !== null && lastSim.current !== null && sim < lastSim.current);
    if (sim !== null) lastSim.current = sim;
    if (!reset && lastAt.current && t - lastAt.current < HISTORY_STEP_MS) return;
    lastAt.current = t;
    const k = state.kpis;
    const sample: Record<KpiKey, number | undefined> = {
      wait: worstWait,
      risk: k?.atRiskGmvEurPerHr,
      gmv: k?.directVerifiedGmvEur,
      fans: k?.fansShifted,
    };
    setHist((h) => {
      const out = { ...EMPTY_HISTORY };
      for (const key of Object.keys(sample) as KpiKey[]) {
        const v = sample[key];
        const prev = reset ? [] : h[key];
        out[key] = typeof v === 'number' && Number.isFinite(v) ? [...prev, v].slice(-HISTORY_LEN) : prev;
      }
      return out;
    });
    // Sample on server ticks only; `state` and `worstWait` are read from the same render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t]);
  return hist;
}

function Sparkline({ values, color }: { values: number[]; color: string }) {
  if (values.length < 2) return <div className="ops-spark" aria-hidden="true" />;
  const W = 120;
  const H = 32;
  const pad = 3;
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (max - min < 1e-6) {
    min -= 1;
    max += 1;
  }
  const pts = values.map((v, i) => ({
    x: (i / (values.length - 1)) * W,
    y: pad + (1 - (v - min) / (max - min)) * (H - pad * 2),
  }));
  const line = smoothPath(pts);
  return (
    <svg className="ops-spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
      <path d={`${line} L${W} ${H} L0 ${H} Z`} fill={color} fillOpacity={0.12} />
      <path d={line} fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function KpiTile({
  icon: Icon,
  tone,
  label,
  values,
  foot,
  footTitle,
  children,
}: {
  icon: LucideIcon;
  tone: string;
  label: ReactNode;
  values: number[];
  foot?: ReactNode;
  /** Plain-text copy of `foot` for the hover title when `foot` is markup. */
  footTitle?: string;
  children: ReactNode;
}) {
  return (
    <div className="ops-kpi surface-sheet">
      <div className="ops-kpi-label">
        <Icon size="1.1em" strokeWidth={2.4} aria-hidden="true" style={{ flex: 'none' }} />
        <span>{label}</span>
      </div>
      <div className="ops-kpi-row">
        <div className="ops-kpi-v text-display num">{children}</div>
        <Sparkline values={values} color={tone} />
      </div>
      <div className="ops-kpi-k" title={footTitle ?? (typeof foot === 'string' ? foot : undefined)}>{foot}</div>
    </div>
  );
}

/** "26 min" as a big figure with a small unit. Same text as fmtMin. */
function BigMin({ v }: { v: number | null | undefined }) {
  const s = fmtMin(v);
  if (s === '–') return <>{s}</>;
  return (
    <>
      {Math.round(v as number)}
      <small> min</small>
    </>
  );
}

/* ---------------------------------------------------------------- Plan AI */

function PlanPanel({
  onSchedule,
}: {
  onSchedule?: (draft: CampaignDraftInput) => void;
}) {
  const { state, approveCampaign, isOnline, connected } = useRadar();
  const offline = !isOnline || !connected;
  const [approving, setApproving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const proposed = state?.proposedCampaign ?? null;
  const active = state?.activeCampaign ?? null;
  const camp = proposed ?? active;

  const approve = async () => {
    if (offline) {
      setErr(OFFLINE_ACTION_NOTE);
      return;
    }
    setApproving(true);
    setErr(null);
    try {
      await approveCampaign();
    } catch (error) {
      setErr(error instanceof Error ? error.message : 'Aprobarea nu a ajuns la server. Încearcă din nou.');
    } finally {
      setApproving(false);
    }
  };

  if (!camp) {
    return (
      <div className="ops-panel-scroll" tabIndex={0}>
        <div className="ops-flight">
          <h2 className="ops-h2 text-display">Nicio campanie propusă.</h2>
          <p className="ops-lede">
            {state
              ? 'Toate barurile sunt sub prag. AI-ul propune o campanie când prognoza T+15 trece de 15 min la un bar.'
              : 'Încă nu am date de la server. Planul apare imediat ce vin.'}
          </p>
        </div>
        <TargetsTable state={state} />
        <SurgeSuggestionsPanel state={state} onSchedule={onSchedule} />
      </div>
    );
  }

  if (reviewing) {
    return (
      <div className="ops-panel-scroll" tabIndex={0}>
        <OfferReviewEditor sourceLabel="Plan AI" onClose={() => setReviewing(false)} />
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
  const statusText = isProposed
    ? 'Propunere AI'
    : camp.status === 'exhausted'
      ? 'Plafon atins'
      : camp.status === 'expired'
        ? 'Campanie expirată'
        : 'Campanie activă';

  return (
    <div className="ops-panel-scroll" tabIndex={0}>
      <article className={`ops-flight ${isProposed ? 'is-proposed' : ''}`}>
        <div className="ops-flight-top">
          <span className={`ops-status ${isProposed ? 'is-proposed' : `is-${camp.status}`}`} aria-hidden="true">
            {statusText}
          </span>
          <span className="ops-flight-sponsors">{sponsors}</span>
        </div>
        <h2 className="ops-h2 text-display">
          <span className="sr-only">{statusText}: </span>
          {fmtInt(camp.totalCap)} {nounRo(camp.totalCap, 'voucher', 'vouchere')} {discount > 0 ? `−${discount}%` : '· direcții gratuite'}
        </h2>

        <div className="ops-route">
          <div className="ops-route-end">
            <div className="ops-route-k">
              {origin?.shortName ?? camp.originVenueId} · origine · acum
            </div>
            <div className="ops-route-v text-display num" style={{ color: severityVar(ovs?.severity) }}>
              <span className="ops-route-glyph" aria-hidden="true">
                {severityGlyph(ovs?.severity)}
              </span>
              <BigMin v={camp.originCurrentWaitMin ?? ovs?.effectiveWaitMin} />
            </div>
          </div>
          <div className="ops-route-line" aria-hidden="true">
            <i />
            <ArrowRight size="1.1em" strokeWidth={2.4} />
            <i />
          </div>
          <div className="ops-route-end is-right">
            <div className="ops-route-k">după</div>
            <div className="ops-route-v text-display num">
              <BigMin v={camp.originForecastCappedMin ?? ovs?.waitForecastT15Capped} />
            </div>
          </div>
        </div>

        <dl className="ops-flight-meta">
          <div>
            <dt>Buget maxim</dt>
            <dd className="num">€{fmtInt(camp.budgetCeilingEur)}</dd>
          </div>
          {(isProposed || camp.status === 'active') && (
            <div>
              <dt>Expiră în</dt>
              <dd className="num">{minsLeft} min</dd>
            </div>
          )}
          {!isProposed && (
            <>
              <div>
                <dt>din plafon</dt>
                <dd className="num">
                  {fmtInt(used)}
                  <span className="ops-subtle">/{fmtInt(camp.totalCap)}</span>
                </dd>
              </div>
              <div>
                <dt>răscumpărate</dt>
                <dd className="num">{fmtInt(redeemed)}</dd>
              </div>
            </>
          )}
        </dl>
      </article>

      <div className="ops-plan">
        <div className="ops-plan-hd">
          <span>Bar</span>
          <span className="num">acum</span>
          <span />
          <span className="num">după</span>
          <span className="num">plafon</span>
        </div>
        {camp.allocations.map((a) => {
          const vs = state?.venues[a.venueId];
          const off = stopped(vs) || a.status === 'withdrawn';
          const fill = a.cap > 0 ? (a.claimed + a.redeemed) / a.cap : 0;
          return (
            <div key={a.venueId} className={`ops-plan-row ${off ? 'is-off' : ''}`}>
              <span className="ops-plan-name">
                <b>{VENUE_BY_ID[a.venueId]?.shortName ?? a.venueName}</b>
                {off && <span className="ops-flag">✕ oprit</span>}
                <span className="ops-subtle">
                  {a.walkMin} min pe jos · {a.sponsorName}
                </span>
              </span>
              <span className="num">{fmtMin(a.currentWaitMin ?? a.expectedWaitBeforeMin)}</span>
              <span className="ops-arrow" aria-hidden="true">→</span>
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
        Plafoanele opresc oferta înainte ca un bar țintă să treacă de 10 min, ca să nu mutăm coada.
      </p>
      {camp.fanCopyRo && <blockquote className="ops-quote">„{camp.fanCopyRo}”</blockquote>}

      {isProposed && (
        <>
          <button
            type="button"
            className="qr-btn qr-btn-accent ops-approve"
            onClick={() => void approve()}
            disabled={approving || offline}
            aria-describedby={offline ? 'ops-approve-offline' : undefined}
          >
            {approving ? 'Se aprobă…' : `Aprobă ${fmtInt(camp.totalCap)} ${nounRo(camp.totalCap, 'voucher', 'vouchere')}`}
          </button>
          <button type="button" className="qr-btn qr-btn-quiet ops-approve" onClick={() => setReviewing(true)} disabled={approving}>
            Editează înainte de aprobare
          </button>
          {offline && (
            <p id="ops-approve-offline" className="ops-note" style={{ color: 'var(--build)' }}>
              ▲ {OFFLINE_ACTION_NOTE}
            </p>
          )}
        </>
      )}
      {err && !(offline && err === OFFLINE_ACTION_NOTE) && (
        <p className="ops-note" role="alert" style={{ color: 'var(--build)' }}>
          ▲ {err}
        </p>
      )}
      <SurgeSuggestionsPanel state={state} onSchedule={onSchedule} />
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
              <td className="num" style={{ color: stopped(vs) ? 'var(--muted)' : severityVar(vs?.severity), fontWeight: 600 }}>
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
  const { state, theme, toggleTheme, runConductor, connected, isOnline, offlineAgeSec } = radar;
  const [view, setView] = useState<TwinView>('3d');
  const [fallbackReason, setFallbackReason] = useState<TwinFallbackReason | null>(null);
  const [preset, setPreset] = useState(0);
  const [tab, setTab] = useState<Tab>('plan');
  const [conductorOpen, setConductorOpen] = useState(false);
  // Collapsing only hides the panel: it stays mounted, so tab, drafts and what-if keep their state.
  const [panelOpen, setPanelOpen] = useState(true);
  // Full screen: the side panel covers map, KPIs and alerts. Voucher editing opens it on its own
  // and closes it again when done, unless the operator had already chosen full screen.
  const [panelWide, setPanelWide] = useState(false);
  const autoWide = useRef(false);
  const onEditingChange = useCallback((editing: boolean) => {
    if (editing) {
      setPanelWide((w) => {
        if (!w) autoWide.current = true;
        return true;
      });
    } else if (autoWide.current) {
      autoWide.current = false;
      setPanelWide(false);
    }
  }, []);
  const toggleWide = useCallback(() => {
    autoWide.current = false;
    setPanelWide((w) => !w);
  }, []);
  const [conductorLast, setConductorLast] = useState<string | null>(null);
  const [modeBusy, setModeBusy] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsRef = useRef<HTMLDivElement | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [preview, setPreview] = useState<ActivePreview | null>(null);
  const [whatIfKey, setWhatIfKey] = useState(0);
  // A surge suggestion's «Editează / programează» opens the Vouchers editor with this draft.
  const [draftSeed, setDraftSeed] = useState<CampaignDraftInput | null>(null);
  const scheduleFromSuggestion = useCallback((draft: CampaignDraftInput) => {
    setDraftSeed(draft);
    setTab('offers');
  }, []);
  const clearDraftSeed = useCallback(() => setDraftSeed(null), []);
  const serverDown = !connected;
  const simOffline = !!state?.simulatedOffline;
  // Real link down: nothing reaches the server. Simulated offline: only the toggle back stays usable.
  const conductorBlocked = useCallback(
    (action: ConductorAction) => serverDown || (simOffline && action !== 'toggle_offline'),
    [serverDown, simOffline],
  );
  const rootRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);
  const kpiRef = useRef<HTMLElement | null>(null);

  // One request per conductor action at a time: a double-tapped hotkey must not fire it twice.
  const conductorInFlight = useRef(new Set<string>());
  const fireConductor = useCallback(
    (key: string) => {
      const c = CONDUCTOR.find((x) => x.key === key);
      if (!c) return;
      if (conductorBlocked(c.action)) {
        setConductorLast(`${c.key} · ${c.label} · oprit offline`);
        return;
      }
      if (conductorInFlight.current.has(c.key)) return;
      conductorInFlight.current.add(c.key);
      setConductorLast(`${c.key} · ${c.label}`);
      setActionErr(null);
      if (c.action === 'approve_220') setTab('plan');
      runConductor(c.action, c.extra)
        .catch(() => {
          setConductorLast(`${c.key} · ${c.label} · eșuat`);
          setActionErr(`„${c.label}” nu a ajuns la server. Verifică conexiunea și încearcă din nou.`);
        })
        .finally(() => conductorInFlight.current.delete(c.key));
    },
    [runConductor, conductorBlocked],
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
      if (state?.mode === mode || conductorBlocked('set_mode')) return;
      setModeBusy(true);
      setActionErr(null);
      runConductor('set_mode', { mode })
        .catch(() => setActionErr('Schimbarea modului nu a ajuns la server. Încearcă din nou.'))
        .finally(() => setModeBusy(false));
    },
    [runConductor, state?.mode, conductorBlocked],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTyping(e.target)) return;
      // A report or other modal is open: its own keys only.
      if (document.querySelector('[aria-modal="true"]')) return;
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
        if (conductorOpen || settingsOpen) {
          setConductorOpen(false);
          setSettingsOpen(false);
          return;
        }
        autoWide.current = false;
        setPanelWide(false);
        setSettingsOpen(false);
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
  }, [conductorOpen, settingsOpen, fireConductor, toggleTheme, toggleView, view]);

  // Settings menu closes on any press outside it
  useEffect(() => {
    if (!settingsOpen) return;
    const onDown = (e: PointerEvent) => {
      if (settingsRef.current && !settingsRef.current.contains(e.target as Node)) setSettingsOpen(false);
    };
    window.addEventListener('pointerdown', onDown);
    return () => window.removeEventListener('pointerdown', onDown);
  }, [settingsOpen]);

  // The twin is full-bleed under the floating chrome. Tell it where the uncovered area
  // starts (below the KPI tiles) so it centres the map there; the right inset is pure CSS.
  useLayoutEffect(() => {
    const root = rootRef.current;
    const kpis = kpiRef.current;
    const header = headerRef.current;
    if (!root || !kpis) return;
    const update = () => {
      const top = Math.round(kpis.getBoundingClientRect().bottom - root.getBoundingClientRect().top);
      root.style.setProperty('--twin-safe-top', `${Math.max(0, top)}px`);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(root);
    ro.observe(kpis);
    if (header) ro.observe(header);
    return () => ro.disconnect();
  }, []);

  const onPreview = useCallback((ev: ForecastPreviewEvent) => setPreview(ev), []);
  // Closing the preview remounts the what-if panel: its unmount sends `null`, the remount starts from live.
  const closePreview = useCallback(() => {
    setPreview(null);
    setWhatIfKey((n) => n + 1);
  }, []);
  // Separate derived state for the twin only; KPIs, headline and alerts keep reading live `state`.
  const twinState = useMemo(() => (preview ? derivePreviewState(state, preview) : state), [preview, state]);

  const alerts = useMemo(() => {
    // Open side panel: its offline banner already says it, so the ribbon doesn't repeat it.
    const base = buildAlerts(state, isOnline, panelOpen && (!isOnline || !connected));
    return actionErr ? [{ id: 'action-err', glyph: '▲', tone: 'jam' as const, text: actionErr }, ...base] : base;
  }, [state, isOnline, connected, panelOpen, actionErr]);

  // Number and name come from one eligible record (#36): the server's, else the same rule locally.
  const worst = useMemo(() => {
    if (!state) return null;
    const id = state.kpis.worstVenueId !== undefined ? state.kpis.worstVenueId : longestQueue(NIBIRU_VENUES, state.venues)?.venueId;
    const vs = id ? state.venues[id] : undefined;
    const node = id ? VENUE_BY_ID[id] : undefined;
    if (!vs || !node) return null;
    const waitMin = state.kpis.worstVenueId !== undefined ? state.kpis.worstWaitMin : vs.effectiveWaitMin;
    return { name: node.shortName, vs, waitMin };
  }, [state]);

  const k = state?.kpis;
  const history = useKpiHistory(state, worst?.waitMin);
  const mode = state?.mode ?? 'surge';
  const scenario = SCENARIO[mode];
  const headline = !state
    ? 'Aștept date live.'
    : worst && worst.vs.severity === 'jam'
      ? `${worst.name} se umple.`
      : state?.activeCampaign?.status === 'active'
        ? 'Valul se împarte.'
        : mode === 'promenade'
          ? 'Promenada curge.'
          : 'Festivalul curge.';
  const toneVar = (tone: Alert['tone']) => (tone === 'jam' ? 'jam' : tone === 'build' ? 'build' : null);

  return (
    <div
      className="ops-root"
      data-mode={mode}
      data-panel={panelOpen ? 'open' : 'closed'}
      data-panel-size={panelOpen && panelWide ? 'wide' : 'compact'}
      ref={rootRef}
    >
      <style>{OPS_CSS}</style>

      {/* ------------------------------------------------- content: the twin */}
      <section
        className={`ops-stage ${preview ? 'is-preview' : ''}`}
        aria-label={preview ? 'Harta · previzualizare what-if, nu e live' : 'Harta live'}
      >
        <NibiruCrowdTwin3D
          state={twinState}
          theme={theme}
          view={view}
          preset={preset}
          onPresetChange={setPreset}
          onFallback={onFallback}
          fallbackReason={fallbackReason}
          covered={panelOpen && panelWide}
        />
      </section>
      {preview && (
        <div className="ops-preview-badge surface-sheet" role="status">
          <span className="ops-preview-tag">◇ Previzualizare</span>
          <span className="ops-preview-text">
            {PREVIEW_POLICY_LABEL[preview.policy]} · T+{preview.minute} min · harta arată simularea, KPI-urile rămân live
          </span>
          <button type="button" className="qr-btn qr-btn-quiet ops-btn-sm" onClick={closePreview}>
            Închide
          </button>
        </div>
      )}

      {/* ------------------------------------------- controls: floating solid */}
      <div className="ops-chrome">
        <header className="ops-header" ref={headerRef}>
          <div className="ops-title surface-sheet">
            <div className="ops-kicker kicker">
              <span className="ops-kicker-text" title={scenario.note}>
                Queue Radar · Ops · {scenario.kicker}
              </span>
              <span className={`ops-conn ${connected ? 'is-on' : ''}`}>{connected ? '● live' : '▲ reconectare'}</span>
            </div>
            <h1 className="ops-h1 text-display">
              <span className="ops-clock num">{state?.simClockLabel ?? '--:--'}</span> {headline}
            </h1>
          </div>

          <div className="ops-toolbar map-chip">
            <DemoTape inline label="scenariu" className="ops-tape-seg">
            <div className="seg" role="group" aria-label="Scenariu simulat">
              {(['surge', 'promenade'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  aria-pressed={mode === m}
                  disabled={modeBusy || conductorBlocked('set_mode')}
                  onClick={() => setMode(m)}
                  title={SCENARIO[m].note}
                >
                  {SCENARIO[m].label}
                </button>
              ))}
            </div>
            </DemoTape>
            <div className="seg" role="group" aria-label="Vizualizare">
              <button type="button" aria-pressed={view === '3d'} onClick={() => view !== '3d' && toggleView()}>
                3D
              </button>
              <button type="button" aria-pressed={view === '2d'} onClick={() => view !== '2d' && toggleView()}>
                2D <kbd>⇧G</kbd>
              </button>
            </div>
            <button
              type="button"
              className="ops-panel-toggle"
              aria-expanded={panelOpen}
              aria-controls="ops-side-panel"
              onClick={() => setPanelOpen((o) => !o)}
              title={panelOpen ? 'Ascunde panoul lateral' : 'Arată panoul lateral'}
            >
              {panelOpen ? <PanelRightClose size={17} aria-hidden="true" /> : <PanelRightOpen size={17} aria-hidden="true" />}
              <span>{panelOpen ? 'Ascunde panoul' : 'Panou'}</span>
              {!panelOpen && state?.proposedCampaign?.status === 'proposed' && <span className="ops-dot" aria-label="propunere nouă" />}
            </button>
            <div className="ops-settings" ref={settingsRef}>
              <button
                type="button"
                className="ops-settings-btn"
                aria-label="Setări afișare"
                aria-haspopup="true"
                aria-expanded={settingsOpen}
                onClick={() => setSettingsOpen((o) => !o)}
              >
                <Settings2 size={17} aria-hidden="true" />
              </button>
              {settingsOpen && (
                <div className="ops-settings-menu surface-sheet" role="group" aria-label="Setări afișare">
                  <div className="ops-settings-row">
                    <span className="kicker">Temă</span>
                    <div className="seg" role="group" aria-label="Temă">
                      <button type="button" aria-pressed={theme === 'night'} onClick={() => theme !== 'night' && toggleTheme()}>
                        Întunecată
                      </button>
                      <button type="button" aria-pressed={theme === 'paper'} onClick={() => theme !== 'paper' && toggleTheme()}>
                        Luminoasă
                      </button>
                    </div>
                    <kbd>L</kbd>
                  </div>
                  <DemoTape>
                    <button
                      type="button"
                      className="ops-settings-link"
                      onClick={() => {
                        setSettingsOpen(false);
                        setConductorOpen((o) => !o);
                      }}
                    >
                      Demo conductor <kbd>⇧D</kbd>
                    </button>
                  </DemoTape>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* ------------------------------------------------------- KPI tiles */}
        <section className="ops-kpis" aria-label="Indicatori" ref={kpiRef}>
          <KpiTile
            icon={Timer}
            tone={severityVar(worst?.vs.severity)}
            label="Cea mai lungă coadă"
            values={history.wait}
            foot={worst ? worst.name : null}
          >
            <span className="ops-kpi-glyph" aria-hidden="true" style={{ color: severityVar(worst?.vs.severity) }}>
              {severityGlyph(worst?.vs.severity)}
            </span>
            {fmtInt(worst?.waitMin)}
            {worst && <small> min</small>}
          </KpiTile>
          <KpiTile
            icon={TriangleAlert}
            tone="var(--accent)"
            label="Vânzări în risc"
            values={history.risk}
            foot="model: cerere × renunțări × coș presupus"
          >
            {fmtEurK(k?.atRiskGmvEurPerHr)}
            <small>/h</small>
          </KpiTile>
          <KpiTile
            icon={BadgeEuro}
            tone="var(--accent)"
            label="Coș modelat"
            values={history.gmv}
            footTitle={`coș presupus × scanări reale · ROAS ${k?.directRoasAllIn === null ? 'nedefinit (cost nedecontat)' : fmtX(k?.directRoasAllIn)}${k?.simulatedGmvEur ? ` · +${fmtEurK(k.simulatedGmvEur)} simulat` : ''}`}
            foot={
              <>
                coș presupus × scanări reale · ROAS {k?.directRoasAllIn === null ? 'nedefinit (cost nedecontat)' : fmtX(k?.directRoasAllIn)}
                {k?.simulatedGmvEur ? <> · +{fmtEurK(k.simulatedGmvEur)} simulat</> : null}
              </>
            }
          >
            {fmtEurK(k?.directVerifiedGmvEur)}
          </KpiTile>
          <KpiTile
            icon={Footprints}
            tone="var(--accent)"
            label="Vouchere folosite"
            values={history.fans}
            foot={
              <>
                {fmtInt(k?.verifiedRedemptions)} scanate · {fmtInt(k?.simulatedRedemptions ?? 0)} simulate
              </>
            }
          >
            {fmtInt(k?.fansShifted)}
            <small> total</small>
          </KpiTile>
        </section>

        {/* ------------------------------------------------------ side panel */}
        <main className="ops-right surface-sheet" id="ops-side-panel" hidden={!panelOpen}>
          <div style={{ padding: '6px 10px 0' }}>
            <OfflineReadinessBanner
              surface="ops"
              offline={!isOnline || !connected}
              lastSyncMs={state ? Date.now() - offlineAgeSec * 1000 : null}
              compact
            />
          </div>
          <div className="ops-panel-bar">
            <button
              type="button"
              className="ops-wide-toggle"
              aria-pressed={panelWide}
              onClick={toggleWide}
              title={panelWide ? 'Înapoi la panoul compact (Esc)' : 'Panoul pe tot ecranul'}
            >
              {panelWide ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />}
              <span>{panelWide ? 'Compact' : 'Ecran complet'}</span>
            </button>
            <a className="ops-analytics-link" href="/ops/analytics">
              Analiză în timp: cozi, vouchere, costuri <ArrowRight size={14} aria-hidden="true" />
            </a>
          </div>
          <nav
            className="seg ops-tabs"
            role="tablist"
            aria-label="Panouri"
            onKeyDown={(e) => {
              // ARIA tabs: arrows / Home / End move between panels; Tab goes into the panel.
              const i = TABS.findIndex((t) => t.id === tab);
              const n = TABS.length;
              const next =
                e.key === 'ArrowRight' ? (i + 1) % n
                : e.key === 'ArrowLeft' ? (i - 1 + n) % n
                : e.key === 'Home' ? 0
                : e.key === 'End' ? n - 1
                : -1;
              if (next < 0) return;
              e.preventDefault();
              setTab(TABS[next].id);
              document.getElementById(`ops-tab-${TABS[next].id}`)?.focus();
            }}
          >
            {TABS.map((t) => (
              <button
                key={t.id}
                id={`ops-tab-${t.id}`}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                aria-controls="ops-tabpanel"
                tabIndex={tab === t.id ? 0 : -1}
                onClick={() => setTab(t.id)}
              >
                {t.label}
                {t.id === 'plan' && state?.proposedCampaign?.status === 'proposed' && <span className="ops-dot" aria-label="propunere nouă" />}
              </button>
            ))}
          </nav>
          <div className="ops-tabpanel" role="tabpanel" id="ops-tabpanel" data-tab={tab} aria-labelledby={`ops-tab-${tab}`}>
            <OpsEditingContext.Provider value={onEditingChange}>
            {tab === 'plan' && <PlanPanel onSchedule={scheduleFromSuggestion} />}
            {tab === 'offers' && <CampaignDraftsPanel onEditingChange={onEditingChange} seed={draftSeed} onSeedUsed={clearDraftSeed} />}
            {tab === 'flash' && <FlashActivationPanel />}
            {tab === 'whatif' && <ForecastWhatIfPanel key={whatIfKey} onPreview={onPreview} />}
            {tab === 'roi' && <SponsorRoiPanel />}
            {tab === 'copilot' && <OpsCopilotDrawer />}
            {tab === 'camera' && <CameraPanel />}
            </OpsEditingContext.Provider>
          </div>
        </main>

        {/* -------------------------------------------- simulated timeline */}
        <div className="ops-timeline">
          <TimelineBar disabled={serverDown || simOffline} />
        </div>

        {/* ------------------------------------------------- alert capsules */}
        <div className="ops-ribbon" role="status" aria-live="polite">
          {!state ? null : alerts.length === 0 ? (
            <span className="ops-ribbon-item surface-sheet is-quiet">
              <span className="ops-ribbon-glyph" style={{ color: 'var(--clear)', background: 'var(--clear-bg)' }}>
                ●
              </span>{' '}
              <span className="ops-ribbon-text">Fără alerte · caniculă și căderi POS apar aici</span>
            </span>
          ) : (
            alerts.map((a) => {
              const tv = toneVar(a.tone);
              return (
                <span key={a.id} className="ops-ribbon-item surface-sheet">
                  <span
                    className="ops-ribbon-glyph"
                    style={{ color: tv ? `var(--${tv})` : 'var(--muted)', background: tv ? `var(--${tv}-bg)` : 'var(--fill)' }}
                  >
                    {a.glyph}
                  </span>{' '}
                  <span className="ops-ribbon-text" title={a.text}>{a.text}</span>
                </span>
              );
            })
          )}
        </div>
      </div>

      {/* --------------------------------------------------- demo conductor */}
      {conductorOpen && (
        <aside className="ops-conductor surface-sheet demo-tape" data-tape="demo" aria-label="Demo conductor">
          <DemoTapeLabel label="conductor" />
          <div className="ops-kicker kicker">Demo conductor · Shift+D închide · tasta = acțiune</div>
          <div className="ops-conductor-grid">
            {CONDUCTOR.map((c) => (
              <button key={c.key} type="button" disabled={conductorBlocked(c.action)} onClick={() => fireConductor(c.key)}>
                <kbd>{c.key}</kbd> {c.label}
              </button>
            ))}
          </div>
          {(serverDown || simOffline) && (
            <div className="ops-subtle" style={{ color: 'var(--build)' }}>
              ▲ {serverDown ? OFFLINE_ACTION_NOTE : 'Offline simulat · doar „Simulează offline” revine la rețea.'}
            </div>
          )}
          {conductorLast && <div className="ops-subtle">ultima: {conductorLast}</div>}
        </aside>
      )}
    </div>
  );
}

/* --------------------------------------------------------------------- css */

const OPS_CSS = `
.ops-root{
  --ops-gutter:clamp(12px,1.05vw,22px);
  --ops-panel-w:clamp(400px,35vw,700px);
  --twin-safe-right:calc(var(--ops-panel-w) + var(--ops-gutter) * 2);
  --ops-tl-h:3.6em;
  --twin-safe-bottom:calc(var(--ops-gutter) * 2 + var(--ops-tl-h));
  --twin-safe-left:var(--ops-gutter);
  --ops-card:var(--fill-2);
  --ops-card-edge:inset 0 0 0 .5px var(--rule);
  --ops-seg-on:color-mix(in srgb,var(--ink) 20%,transparent);
  position:relative;height:100dvh;width:100vw;overflow:hidden;background:var(--bg);color:var(--ink);
  font-family:var(--sans);font-size:clamp(13px,.8vw,17px);line-height:1.4}
:root[data-theme="paper"] .ops-root{
  --ops-card:var(--raised);
  --ops-card-edge:inset 0 0 0 .5px var(--rule),0 1px 2px rgba(0,0,0,.04),0 6px 16px -10px rgba(0,0,0,.12);
  --ops-seg-on:var(--raised)}

.ops-root button{font:inherit}
.ops-root .num,.ops-mono{font-family:var(--num);font-variant-numeric:tabular-nums}
.ops-subtle{color:var(--muted);font-size:.9em}
.ops-est{display:inline-flex;align-items:center;height:1.65em;padding:0 .62em;margin-left:.45em;border-radius:var(--r-pill);
  background:var(--fill);color:var(--muted);font:600 .7em/1 var(--sans);letter-spacing:0;vertical-align:.12em;white-space:nowrap;text-transform:none}
.ops-est.is-flush{margin-left:0}
.ops-root kbd{display:inline-flex;align-items:center;justify-content:center;min-width:1.55em;height:1.5em;padding:0 .4em;
  border-radius:6px;background:var(--fill);color:var(--muted);font:600 .74em/1 var(--sans);letter-spacing:0}

/* ---- layers: twin is content, everything else floats */
.ops-stage{position:absolute;inset:0;z-index:0}
.ops-chrome{position:absolute;inset:0;z-index:1;pointer-events:none;display:grid;
  grid-template-columns:minmax(0,1fr) var(--ops-panel-w);grid-template-rows:auto auto minmax(0,1fr) auto;
  gap:var(--ops-gutter);padding:var(--ops-gutter)}
.ops-chrome>*{pointer-events:auto}

/* ---- header: title card, floating toolbar */
.ops-header{grid-column:1/-1;display:flex;align-items:stretch;gap:var(--ops-gutter);min-width:0}
.ops-title{flex:1;min-width:0;border-radius:var(--r-lg);padding:.45em 1em .5em;display:flex;flex-direction:column;justify-content:center;gap:.15em}
.ops-kicker{display:flex;align-items:center;gap:.6em;min-width:0;font-size:.8em}
.ops-kicker-text{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.ops-conn{flex:none;display:inline-flex;align-items:center;height:1.75em;padding:0 .7em;border-radius:var(--r-pill);
  background:var(--build-bg);color:var(--build);font-weight:600;letter-spacing:0;text-transform:none}
.ops-conn.is-on{background:var(--clear-bg);color:var(--clear)}
.ops-h1{font-family:var(--display);font-weight:700;letter-spacing:-.035em;font-size:clamp(18px,1.45vw,30px);line-height:1.1;margin:0;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ops-clock{color:var(--muted);margin-right:.12em}
.ops-timeline{grid-column:1;grid-row:4;min-width:0}
.ops-settings{position:relative;display:flex}
.ops-tape-seg{padding:2px}
.ops-panel-toggle{display:inline-flex;align-items:center;gap:.45em;height:2.3em;padding:0 .8em;border:0;border-radius:var(--r-sm);
  background:transparent;color:var(--body);font-weight:600;font-size:.9em;white-space:nowrap;cursor:pointer}
.ops-panel-toggle[aria-expanded="false"]{background:var(--ops-seg-on);color:var(--ink)}
.ops-panel-toggle:active{transform:scale(.97)}
/* side panel folded away: the map takes its column back */
.ops-root[data-panel="closed"]{--ops-panel-w:0px;--twin-safe-right:var(--ops-gutter)}
.ops-root .ops-right[hidden]{display:none}
.ops-settings-btn{display:inline-grid;place-items:center;width:2.3em;height:2.3em;border:0;border-radius:var(--r-sm);background:transparent;color:var(--body);cursor:pointer}
.ops-settings-btn[aria-expanded="true"]{background:var(--ops-seg-on);color:var(--ink)}
.ops-settings-btn:active{transform:scale(.97)}
.ops-settings-menu{position:absolute;top:calc(100% + .5em);right:0;z-index:40;display:flex;flex-direction:column;gap:.5em;
  min-width:17em;padding:.7em;border-radius:var(--r-md);box-shadow:var(--lift)}
.ops-settings-row{display:flex;align-items:center;gap:.6em}
.ops-settings-row .kicker{flex:1}
.ops-settings-link{display:flex;align-items:center;justify-content:space-between;gap:.6em;height:2.3em;padding:0 .7em;border:0;
  border-radius:var(--r-sm);background:var(--fill-2);color:var(--ink);font-weight:600;cursor:pointer;width:100%}
.ops-toolbar{align-self:center;display:flex;align-items:center;gap:.3em;padding:.3em;border-radius:var(--r-md)}
.ops-root .seg>button{font-size:.9em;font-weight:600;height:2.3em;padding:0 1em;white-space:nowrap;display:inline-flex;align-items:center;
  justify-content:center;gap:.45em;color:var(--body);transition:background-color 220ms var(--ease-out),color 160ms ease,box-shadow 220ms ease,transform 180ms var(--ease-spring)}
.ops-root .seg>button[aria-pressed="true"],.ops-root .seg>button[aria-selected="true"]{color:var(--ink);background:var(--ops-seg-on);
  box-shadow:0 1px 3px rgba(0,0,0,.16),inset 0 0 0 .5px var(--rule)}
.ops-root .seg>button:active:not(:disabled){transform:scale(.96)}
.ops-root .seg>button:disabled{cursor:progress}

/* ---- KPI tiles (Fitness-style summary) */
.ops-panel-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex:none}
.ops-wide-toggle{display:inline-flex;align-items:center;gap:6px;min-height:32px;padding:0 10px;border:0;border-radius:var(--r-sm);
  background:transparent;color:var(--body);font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap}
.ops-wide-toggle[aria-pressed="true"]{background:var(--ops-seg-on);color:var(--ink)}
.ops-wide-toggle:hover{color:var(--ink)}
.ops-analytics-link{display:flex;align-items:center;justify-content:flex-end;gap:4px;min-height:32px;padding:0 12px;font-size:13px;font-weight:600;color:var(--body);text-decoration:none;min-width:0}
.ops-analytics-link:hover{color:var(--ink)}
.ops-kpis{grid-column:1;grid-row:2;align-self:start;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--ops-gutter);min-width:0}
.ops-kpi{border-radius:var(--r-lg);padding:.45em .85em .45em;min-width:0;display:flex;flex-direction:column}
.ops-kpi-label{display:flex;align-items:center;gap:.42em;font-weight:650;font-size:.84em;white-space:nowrap;min-width:0;color:var(--muted)}
.ops-kpi-row{display:flex;align-items:flex-end;gap:.6em;min-width:0}
.ops-kpi-label>span{overflow:hidden;text-overflow:ellipsis}
.ops-kpi-v{font-family:var(--display);font-weight:700;letter-spacing:-.04em;font-size:clamp(20px,1.6vw,34px);line-height:1;
  margin-top:.15em;white-space:nowrap;font-variant-numeric:tabular-nums;flex:none}
.ops-kpi-v small{font-size:.4em;font-weight:600;color:var(--muted);letter-spacing:-.01em}
.ops-kpi-glyph{font-size:.38em;vertical-align:.6em;margin-right:.22em}
.ops-kpi-k{color:var(--muted);font-size:.8em;margin-top:.15em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-height:1.45em;
  font-variant-numeric:tabular-nums}
.ops-spark{display:block;flex:1;min-width:2em;height:1.3em;overflow:visible}

/* ---- side panel */
.ops-right{grid-column:2;grid-row:2/5;display:flex;flex-direction:column;min-height:0;border-radius:var(--r-xl);padding:.7em}
.ops-tabs{display:flex;flex-wrap:wrap;row-gap:2px;width:100%;flex:none}
.ops-root .ops-tabs>button{flex:1 0 auto;position:relative;height:2.5em;font-size:.98em;padding:0 .6em}
.ops-dot{display:inline-block;width:.5em;height:.5em;border-radius:50%;background:var(--accent)}
.ops-tabpanel{flex:1;min-height:0;position:relative;margin-top:.45em}
.ops-panel-scroll{position:absolute;inset:0;overflow:auto;padding:.7em .55em 1.4em;scrollbar-width:thin}

.ops-sec-head{display:flex;align-items:center;justify-content:space-between;gap:1em;margin:.15em .2em .75em}
.ops-h2{font-family:var(--display);font-weight:700;font-size:clamp(22px,1.7vw,34px);line-height:1.08;letter-spacing:-.03em;margin:0}
.ops-h3{font-family:var(--display);font-weight:700;font-size:clamp(17px,1.25vw,24px);line-height:1.12;letter-spacing:-.025em;margin:0}
.ops-lede{color:var(--body);margin:.5em 0 0;max-width:42em}
.ops-note{color:var(--muted);font-size:.9em;margin:.8em .25em 0}
.ops-empty{color:var(--muted);padding:1.4em 0;text-align:center}
.ops-flag{display:inline-flex;align-items:center;height:1.6em;padding:0 .6em;margin-left:.45em;border-radius:var(--r-pill);
  background:var(--jam-bg);color:var(--jam);font-size:.76em;font-weight:650;white-space:nowrap;vertical-align:.1em}
.ops-btn-sm{height:2.45em;padding:0 1.15em;font-size:.92em;white-space:nowrap;flex:none}

/* ---- tables as inset cards */
.ops-table{width:100%;border-collapse:separate;border-spacing:0;font-size:.98em;background:var(--ops-card);
  border-radius:var(--r-md);box-shadow:var(--ops-card-edge);overflow:hidden}
.ops-table th{font-weight:600;font-size:.8em;color:var(--muted);text-align:left;padding:.9em .6em .5em;white-space:nowrap}
.ops-table td{padding:.66em .6em;box-shadow:inset 0 .5px 0 var(--rule);vertical-align:baseline}
.ops-table th:first-child,.ops-table td:first-child{padding-left:1em}
.ops-table th:last-child,.ops-table td:last-child{padding-right:1em}
.ops-table .num{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.ops-table tr.is-pick td{font-weight:650;background:color-mix(in srgb,var(--accent) 13%,transparent)}
.ops-est-word{color:var(--muted);font-weight:600}
.ops-est-note{margin:.2em .25em .9em;color:var(--muted);font-size:.86em;line-height:1.4}

/* ---- Plan AI: flight-card */
.ops-flight{background:var(--ops-card);box-shadow:var(--ops-card-edge);border-radius:var(--r-lg);padding:1em 1.2em 1.1em}
.ops-flight.is-proposed{box-shadow:var(--ops-card-edge),inset 0 0 0 1.5px color-mix(in srgb,var(--accent) 55%,transparent)}
.ops-flight-top{display:flex;align-items:center;justify-content:space-between;gap:.8em;min-width:0}
.ops-flight-sponsors{color:var(--muted);font-weight:600;font-size:.88em;text-align:right;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ops-flight .ops-h2{margin:.5em 0 0}
.ops-status{display:inline-flex;align-items:center;gap:.45em;height:1.9em;padding:0 .8em;border-radius:var(--r-pill);font-weight:650;
  font-size:.84em;white-space:nowrap;background:var(--fill);color:var(--body);flex:none}
.ops-status::before{content:"";width:.5em;height:.5em;border-radius:50%;background:currentColor}
.ops-status.is-proposed{background:var(--accent);color:var(--accent-ink)}
.ops-status.is-active{background:var(--clear-bg);color:var(--clear)}
.ops-status.is-exhausted{background:var(--build-bg);color:var(--build)}
.ops-status.is-expired{background:var(--fill);color:var(--muted)}
.ops-route{display:grid;grid-template-columns:auto minmax(2.5em,1fr) auto;align-items:end;gap:1em;margin-top:1em}
.ops-route-k{color:var(--muted);font-size:.84em;font-weight:600;white-space:nowrap}
.ops-route-end.is-right{text-align:right}
.ops-route-v{font-family:var(--display);font-weight:700;letter-spacing:-.04em;font-size:clamp(30px,2.6vw,54px);line-height:1;margin-top:.14em;white-space:nowrap}
.ops-route-v small{font-size:.42em;font-weight:600;color:var(--muted);letter-spacing:-.01em}
.ops-route-glyph{font-size:.36em;vertical-align:.62em;margin-right:.22em}
.ops-route-line{display:flex;align-items:center;gap:.5em;color:var(--muted);padding-bottom:1.05em;min-width:0}
.ops-route-line i{flex:1;height:0;border-top:2px dotted var(--rule-strong)}
.ops-flight-meta{display:flex;flex-wrap:wrap;align-items:flex-end;gap:.6em 1.8em;margin:1em 0 0;padding-top:.9em;box-shadow:inset 0 .5px 0 var(--rule)}
.ops-flight-meta dt{color:var(--muted);font-size:.8em;font-weight:600}
.ops-flight-meta dd{margin:.1em 0 0;font-size:1.3em;font-weight:700;letter-spacing:-.02em}
.ops-flight-meta-end{margin-left:auto}
.ops-plan{margin-top:.85em;background:var(--ops-card);box-shadow:var(--ops-card-edge);border-radius:var(--r-md);padding:0 1em .2em}
.ops-plan-hd,.ops-plan-row{display:grid;grid-template-columns:minmax(0,1fr) 4.6em 1.1em 4.6em 4.4em;gap:.45em;align-items:center}
.ops-plan-hd{font-weight:600;font-size:.8em;color:var(--muted);padding:.85em 0 .45em}
.ops-plan-hd .num,.ops-plan-row .num{text-align:right}
.ops-plan-row{padding:.6em 0;box-shadow:inset 0 .5px 0 var(--rule)}
.ops-plan-row .num{font-weight:650;font-variant-numeric:tabular-nums;white-space:nowrap}
.ops-plan-name{min-width:0;display:block}
.ops-plan-name b{font-weight:650}
.ops-plan-name .ops-subtle{display:block;font-size:.84em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ops-plan-row.is-off{color:var(--muted)}
.ops-plan-row.is-off .num{text-decoration:line-through}
.ops-arrow{color:var(--muted);text-align:center}
.ops-meter{display:block;height:4px;margin-top:.35em;margin-left:auto;width:100%;background:var(--fill);border-radius:var(--r-pill);overflow:hidden}
.ops-meter i{display:block;height:100%;background:var(--accent);border-radius:inherit;transform-origin:left center;transition:transform 500ms var(--ease-out)}
.ops-quote{margin:.9em 0 0;padding:.75em 1.05em;max-width:92%;border-radius:var(--r-lg) var(--r-lg) var(--r-lg) 6px;
  background:color-mix(in srgb,var(--accent) 14%,var(--ops-card));color:var(--ink);font-size:.95em}
.ops-approve{width:100%;height:3.3em;margin-top:1.1em;font-size:clamp(16px,1.2vw,22px)}

/* ---- What-if: Stocks-style chart + iOS sliders */
.ops-chart{background:var(--ops-card);box-shadow:var(--ops-card-edge);border-radius:var(--r-lg);padding:.7em .5em .25em}
.ops-axis{font:500 12px var(--num);font-variant-numeric:tabular-nums;fill:var(--muted)}
.ops-endlabel{font:600 13px var(--sans);fill:var(--ink)}
.ops-endval{font-weight:750;font-variant-numeric:tabular-nums}
.ops-now-pill{font:700 11px var(--sans);fill:var(--bg)}
.ops-tooltip{position:absolute;pointer-events:none;min-width:200px;padding:.6em .85em .65em;border-radius:var(--r-md);
  background:var(--raised);
  box-shadow:inset 0 0 0 1px var(--rule),var(--lift);font-size:.9em;
  transition:left 140ms var(--ease-out)}
.ops-tooltip-h{font-weight:700;color:var(--ink);margin-bottom:.3em;font-variant-numeric:tabular-nums}
.ops-tooltip-row{display:grid;grid-template-columns:18px 1fr auto;gap:.55em;align-items:center;line-height:1.6;color:var(--body)}
.ops-tooltip-row b{font-weight:700;color:var(--ink);font-variant-numeric:tabular-nums}
.ops-controls{display:grid;margin-top:.8em;background:var(--ops-card);box-shadow:var(--ops-card-edge);border-radius:var(--r-md);padding:0 1em}
.ops-ctl{display:grid;grid-template-columns:8.5em minmax(0,1fr) 5.5em;gap:.9em;align-items:center;min-height:3em}
.ops-ctl+.ops-ctl{box-shadow:inset 0 .5px 0 var(--rule)}
.ops-ctl-k{color:var(--body);font-weight:500}
.ops-ctl-v{text-align:right;font-weight:650;font-variant-numeric:tabular-nums;white-space:nowrap}
.ops-ctl input[type=range]{-webkit-appearance:none;appearance:none;width:100%;height:26px;margin:0;background:transparent;cursor:pointer}
.ops-ctl input[type=range]::-webkit-slider-runnable-track{height:4px;border-radius:var(--r-pill);
  background:linear-gradient(to right,var(--accent) var(--p,50%),var(--fill) var(--p,50%))}
.ops-ctl input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:24px;height:24px;margin-top:-10px;border-radius:50%;
  background:var(--paper);box-shadow:0 0 0 .5px rgba(0,0,0,.08),0 3px 8px rgba(0,0,0,.28);transition:transform 180ms var(--ease-spring)}
.ops-ctl input[type=range]:active::-webkit-slider-thumb{transform:scale(1.15)}
.ops-ctl input[type=range]::-moz-range-track{height:4px;border-radius:var(--r-pill);background:var(--fill)}
.ops-ctl input[type=range]::-moz-range-progress{height:4px;border-radius:var(--r-pill);background:var(--accent)}
.ops-ctl input[type=range]::-moz-range-thumb{width:24px;height:24px;border:0;border-radius:50%;background:var(--paper);
  box-shadow:0 0 0 .5px rgba(0,0,0,.08),0 3px 8px rgba(0,0,0,.28)}
.ops-select{font:inherit;font-weight:600;color:var(--ink);background:var(--fill);border:0;border-radius:var(--r-pill);height:2.3em;
  padding:0 .9em;cursor:pointer;justify-self:start;max-width:100%}

/* ---- Copilot */
.ops-ask:focus-within{box-shadow:var(--ops-card-edge),inset 0 0 0 1.5px var(--accent-text)}
.ops-ask{display:flex;flex-wrap:wrap;justify-content:flex-end;align-items:center;gap:.4em;margin-top:.1em;padding:.35em;border-radius:1.4em;background:var(--ops-card);
  box-shadow:var(--ops-card-edge);transition:box-shadow 320ms ease}
.ops-input{flex:1 1 12em;min-width:0;height:2.5em;padding:0 .4em 0 .85em;border:0;background:transparent;color:var(--ink);font:inherit;font-size:1.02em;outline:none}
.ops-input::placeholder{color:var(--muted)}
.ops-btn-sm.is-live{background:var(--jam-bg);color:var(--jam)}
.ops-quick{display:flex;flex-wrap:wrap;gap:.45em;margin-top:.8em}
.ops-chip-btn{border:0;background:var(--fill-2);border-radius:var(--r-pill);padding:.5em .95em;cursor:pointer;color:var(--body);
  font-size:.9em;font-weight:500;text-align:left;transition:background-color 160ms ease,transform 180ms var(--ease-spring)}
.ops-chip-btn:hover:not(:disabled){background:var(--fill)}
.ops-chip-btn:active:not(:disabled){transform:scale(.96)}
.ops-chip-btn:disabled{opacity:.5;cursor:default}
.ops-answer{margin-top:1em;padding:1.05em 1.2em 1.15em;border-radius:var(--r-lg);background:var(--ops-card);box-shadow:var(--ops-card-edge);
  transition:opacity 160ms ease;animation:fadeUp 360ms var(--ease-out) both}
.ops-answer-q{display:flex;align-items:center;gap:.45em;color:var(--muted);font-size:.86em;font-weight:600}
.ops-answer-h{font-family:var(--display);font-weight:700;letter-spacing:-.03em;font-size:clamp(20px,1.55vw,30px);line-height:1.12;margin:.35em 0 .5em}
.ops-bullets{margin:0;padding-left:1.15em;color:var(--body)}
.ops-bullets li{margin:.3em 0}
.ops-bullets li::marker{color:var(--muted)}
.ops-chips{display:flex;flex-wrap:wrap;gap:.35em;margin-top:.9em}
.ops-chip{display:inline-flex;align-items:center;height:1.9em;padding:0 .75em;border-radius:var(--r-pill);
  background:color-mix(in srgb,var(--accent) 15%,transparent);color:var(--ink);font-weight:600;font-size:.8em}
.ops-chip-quiet{background:var(--fill-2);color:var(--muted);font-variant-numeric:tabular-nums}
.ops-suggest{display:flex;justify-content:space-between;align-items:center;gap:1em;margin-top:1em;padding:.8em .8em .8em 1.05em;
  border-radius:var(--r-md);background:color-mix(in srgb,var(--accent) 12%,transparent)}
.ops-suggest-label{font-weight:650;margin-top:.15em}

/* ---- alert capsules (float above the twin HUD) */
.ops-ribbon{grid-column:1;grid-row:3;align-self:end;display:flex;flex-direction:column;align-items:flex-start;gap:.45em;
  margin-bottom:calc(40px + .7em);pointer-events:none;min-width:0}
.ops-ribbon-item{pointer-events:auto;display:flex;align-items:center;gap:.6em;max-width:100%;padding:.5em 1.15em .5em .5em;
  border-radius:var(--r-pill);font-weight:550;animation:toastIn 380ms var(--ease-spring) both}
.ops-ribbon-item.is-quiet{color:var(--muted);font-weight:500}
.ops-ribbon-glyph{flex:none;display:inline-grid;place-items:center;width:1.85em;height:1.85em;border-radius:50%;font-size:.78em}
.ops-ribbon-text{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}

/* ---- demo conductor */
.ops-root .ops-conductor{position:fixed;left:50%;bottom:calc(var(--ops-gutter) + 52px);z-index:50;width:min(920px,calc(100vw - 32px));
  padding:1em 1.1em .9em;border-radius:var(--r-xl);transform:translateX(-50%);animation:opsConductorIn 360ms var(--ease-spring) both}
.ops-conductor-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.45em;margin:.7em 0 .5em}
.ops-conductor-grid button{display:flex;align-items:center;gap:.6em;text-align:left;border:0;background:var(--fill-2);border-radius:var(--r-md);
  padding:.65em .75em;cursor:pointer;color:var(--ink);font-weight:550;transition:background-color 140ms ease,transform 180ms var(--ease-spring)}
.ops-conductor-grid button:hover:not(:disabled){background:var(--fill)}
.ops-conductor-grid button:active:not(:disabled){transform:scale(.96)}
.ops-conductor-grid button:disabled,.ops-root .seg>button:disabled[aria-pressed="false"]{opacity:.45;cursor:not-allowed}
.ops-approve:disabled{opacity:.5;cursor:not-allowed}

/* ---- what-if preview on the twin (marked; live KPIs untouched) */
.ops-stage.is-preview{box-shadow:inset 0 0 0 3px var(--build)}
.ops-stage.is-preview::after{content:"";position:absolute;inset:0;pointer-events:none;
  background:repeating-linear-gradient(135deg,color-mix(in srgb,var(--build) 7%,transparent) 0 14px,transparent 14px 28px)}
.ops-preview-badge{position:absolute;z-index:1;left:var(--ops-gutter);top:calc(var(--twin-safe-top,0px) + 52px);
  max-width:calc(100% - var(--twin-safe-right) - var(--ops-gutter));display:flex;align-items:center;gap:.7em;padding:.4em .45em .4em .5em;border-radius:var(--r-pill);
  box-shadow:inset 0 0 0 1.5px var(--build)}
.ops-preview-tag{flex:none;display:inline-flex;align-items:center;height:1.9em;padding:0 .8em;border-radius:var(--r-pill);
  background:var(--build);color:var(--raised);font-weight:700;font-size:.86em;white-space:nowrap}
.ops-preview-text{min-width:0;font-weight:600;font-size:.9em;color:var(--ink)}

@keyframes opsConductorIn{from{opacity:0;transform:translate(-50%,14px) scale(.97)}to{opacity:1;transform:translate(-50%,0) scale(1)}}

/* ---- Beach, Please! brand: poster headings in Anton's single weight */
:root[data-brand="beach-please"] .ops-root :is(.ops-h1,.ops-h2,.ops-h3,.ops-answer-h){font-weight:400;letter-spacing:0;text-transform:uppercase}
:root[data-brand="beach-please"] .ops-root :is(.ops-kpi-v,.ops-route-v){font-weight:400;letter-spacing:0}

@media (max-height:760px){
  .ops-spark{height:1.1em}
  .ops-panel-scroll{padding:.6em .45em 1.1em}
}
@media (max-width:1100px){
  .ops-toolbar kbd{display:none}
  /* four tiles in a narrow column: let labels and notes wrap instead of cutting words */
  .ops-kpi-label{white-space:normal;align-items:flex-start;line-height:1.2}
  .ops-kpi-label>span{overflow:visible}
  .ops-kpi-k{white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;line-height:1.3}
}
/* narrow screens: stack the chrome and let it scroll; the twin stays behind as context */
@media (max-width:900px){
  .ops-root{--ops-panel-w:100%;--twin-safe-right:var(--ops-gutter);height:auto;min-height:100dvh}
  .ops-stage{position:fixed}
  .ops-chrome{position:relative;inset:auto;grid-template-columns:minmax(0,1fr);grid-template-rows:none;min-height:100dvh}
  .ops-header{flex-wrap:wrap}
  .ops-title{flex-basis:100%}
  .ops-toolbar{flex-wrap:wrap;border-radius:var(--r-xl)}
  .ops-kpis{grid-column:1;grid-row:auto;grid-template-columns:repeat(2,minmax(0,1fr))}
  .ops-right{grid-column:1;grid-row:auto;height:min(78dvh,760px)}
  .ops-ribbon{grid-column:1;grid-row:auto;margin-bottom:0}
  .ops-timeline{grid-column:1;grid-row:auto}
  .ops-ribbon-text{white-space:normal}
  .ops-ribbon-item{border-radius:var(--r-lg)}
  .ops-preview-badge{z-index:5;position:fixed;top:auto;bottom:16px;left:16px;right:16px;max-width:none;flex-wrap:wrap;border-radius:var(--r-xl)}
  .ops-conductor-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
  .ops-wide-toggle{display:none}
}
`;
