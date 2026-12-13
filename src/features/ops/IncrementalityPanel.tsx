import { useCallback, useEffect, useRef, useState } from 'react';
import { FlaskConical, RefreshCw, TriangleAlert } from 'lucide-react';
import { fmtEur, fmtInt } from './ops-format';
import { timeoutSignal } from '@/lib/timeout-signal';
import './incrementality.css';

export interface IncrementalityPanelProps {
  campaignId?: string;
  demoMode?: boolean;
  refreshTick?: number;
  /** Told whether the A/B report has a control group with any squads, so the sponsor footer stays truthful. */
  onControlData?: (has: boolean) => void;
}

interface ArmStats {
  arm: 'control' | 'treatment';
  population: number;
  conversions: number;
  conversionRate: number;
}

interface IncrementalityReport {
  campaignId: string;
  control: ArmStats;
  treatment: ArmStats;
  lift: number;
  incrementalArrivals: number;
  sufficientEvidence: boolean;
  status: 'sufficient' | 'insufficient_evidence';
  reason: string;
  costPerAdditionalArrivalCents: number | null;
  settledOfferCostCents: number;
  modeledMinutesSaved: number;
  shiftedPurchases: number;
  measuredFestivalWideSales: number | null;
  minSamplePerArm: number;
  isDemoSimulated?: boolean;
}

const pctFmt = new Intl.NumberFormat('ro-RO', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

function formatRatePct(rate: number): string {
  if (!Number.isFinite(rate)) return '—';
  const pct = Math.abs(rate) <= 1 ? rate * 100 : rate;
  return `${pctFmt.format(pct)}%`;
}

function formatLiftPp(lift: number): string {
  if (!Number.isFinite(lift)) return '—';
  const pp = Math.abs(lift) <= 1 ? lift * 100 : lift;
  const sign = pp > 0 ? '+' : '';
  return `${sign}${pctFmt.format(pp)} pp`;
}

function unwrapReport(payload: unknown): IncrementalityReport | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  const candidate = (obj.report && typeof obj.report === 'object' ? obj.report : obj) as Partial<IncrementalityReport>;
  if (!candidate.control || !candidate.treatment) return null;
  return candidate as IncrementalityReport;
}

export function IncrementalityPanel({
  campaignId,
  demoMode = false,
  refreshTick,
  onControlData,
}: IncrementalityPanelProps) {
  const targetCampaign = campaignId || 'active';
  const [report, setReport] = useState<IncrementalityReport | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [seeding, setSeeding] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  // Only the newest request may write: a slow answer for the previous campaign is dropped.
  // A newer request aborts the older one, so rapid refreshes never queue heavy queries.
  const loadSeq = useRef(0);
  const loadCtrl = useRef<AbortController | null>(null);
  const loadReport = useCallback(async () => {
    const seq = ++loadSeq.current;
    loadCtrl.current?.abort();
    const ctrl = new AbortController();
    loadCtrl.current = ctrl;
    setLoading(true);
    try {
      const res = await fetch(
        `/api/v1/incrementality/${encodeURIComponent(targetCampaign)}`,
        { credentials: 'include', cache: 'no-store', signal: ctrl.signal },
      );
      const data = (await res.json().catch(() => null)) as
        | (Record<string, unknown> & { ok?: boolean; error?: string })
        | null;
      if (!res.ok || data?.ok === false) {
        throw new Error(
          typeof data?.error === 'string' && data.error
            ? data.error
            : `HTTP ${res.status}`,
        );
      }
      if (seq !== loadSeq.current) return;
      const parsed = unwrapReport(data);
      if (!parsed) {
        throw new Error('Răspuns invalid pentru raportul de incrementalitate.');
      }
      setReport(parsed);
      setError(null);
    } catch (err) {
      if (seq !== loadSeq.current) return;
      const code = err instanceof Error && /^[A-Z_]+$|^HTTP \d+$/.test(err.message) ? ` (${err.message})` : '';
      setError(`Nu am putut încărca raportul A/B${code}.`);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [targetCampaign]);

  // A hidden tab skips the parent's refresh ticks and reads once when it is shown again.
  const missedTick = useRef(false);
  useEffect(() => {
    if (document.hidden && report) {
      missedTick.current = true;
      return;
    }
    void loadReport();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadReport, refreshTick]);
  useEffect(() => {
    const onVis = () => {
      if (document.hidden || !missedTick.current) return;
      missedTick.current = false;
      void loadReport();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      loadSeq.current++;
      loadCtrl.current?.abort();
    };
  }, [loadReport]);

  const seedingRef = useRef(false);
  const handleDemoSeed = async () => {
    if (seedingRef.current) return;
    seedingRef.current = true;
    setSeeding(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/v1/incrementality/${encodeURIComponent(targetCampaign)}/demo-seed`,
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          // Fastify answers 400 to a JSON content type with no body at all.
          body: '{}',
          signal: timeoutSignal(15_000),
        },
      );
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || data?.ok === false) {
        throw new Error(
          res.status === 401 || res.status === 403
            ? 'Sesiunea de ops a expirat. Intră din nou.'
            : 'Nu am putut simula eșantionul A/B.',
        );
      }
      await loadReport();
    } catch (err) {
      setError(
        err instanceof Error && err.name === 'Error' && !(err instanceof TypeError)
          ? err.message
          : 'Serverul nu a răspuns. Nu am putut simula eșantionul A/B.',
      );
    } finally {
      seedingRef.current = false;
      setSeeding(false);
    }
  };

  const hasControlData = Boolean(report && report.control.population > 0);
  useEffect(() => {
    onControlData?.(hasControlData);
  }, [onControlData, hasControlData]);

  const isInsufficient =
    !report || report.status === 'insufficient_evidence' || !report.sufficientEvidence;
  // Too few groups or arrivals yet, as opposed to enough data showing no (or too small) effect:
  // only the first says «wait for the minimum».
  const tooSmall = !report || !report.sufficientEvidence;
  const hasPositiveLift = Boolean(report && !isInsufficient && report.lift > 0);
  const costPerArrivalDisplay =
    hasPositiveLift && report && report.costPerAdditionalArrivalCents != null
      ? fmtEur(report.costPerAdditionalArrivalCents / 100, 2)
      : '—';
  const incrementalArrivalsDisplay =
    !report || tooSmall
      ? '—'
      : hasPositiveLift
        ? `+${fmtInt(report.incrementalArrivals)}`
        : fmtInt(report.incrementalArrivals);

  return (
    <section className="inc" aria-label="Incrementalitate A/B">
      <div className="inc-head">
        <div className="inc-head-left">
          <h3 className="ops-h3 text-display">Incrementalitate A/B</h3>
          {report && (
            <span
              className={`inc-badge ${isInsufficient ? 'is-insufficient' : 'is-sufficient'}`}
            >
              {isInsufficient ? '▲ Dovezi insuficiente' : '● Dovezi suficiente'}
            </span>
          )}
          {report?.isDemoSimulated && (
            <span
              className="inc-badge is-sim"
              title="Date generate prin simulare demo A/B, nu trafic real măsurat"
            >
              Eșantion simulat (demo)
            </span>
          )}
        </div>

        <div className="inc-head-actions">
          {demoMode && (
            <button
              type="button"
              className="qr-btn inc-btn inc-btn-demo"
              disabled={seeding || loading}
              onClick={() => void handleDemoSeed()}
            >
              <FlaskConical size="1em" strokeWidth={2.2} aria-hidden="true" />
              {seeding ? 'Se simulează…' : 'Simulează eșantion A/B (demo)'}
            </button>
          )}
          <button
            type="button"
            className="qr-btn qr-btn-quiet inc-btn"
            disabled={loading || seeding}
            onClick={() => void loadReport()}
            aria-label="Reîncarcă raportul de incrementalitate"
          >
            <RefreshCw
              size="1em"
              strokeWidth={2.2}
              className={loading ? 'inc-spin' : undefined}
              aria-hidden="true"
            />
            Reîncarcă
          </button>
        </div>
      </div>

      {report && (
        <p className="inc-meta">
          {/* the server answers 'default' (or echoes 'active') when no campaign is running */}
          {report.campaignId === 'default' || report.campaignId === 'active' ? (
            'Nicio campanie activă'
          ) : (
            <>
              Campanie <span className="inc-code">{report.campaignId}</span>
            </>
          )}{' '}
          · prag minim{' '}
          <span className="num">{fmtInt(report.minSamplePerArm)}</span> per grup
          {report.settledOfferCostCents > 0 && (
            <>
              {' '}
              · cost oferte decontat{' '}
              <span className="num">{fmtEur(report.settledOfferCostCents / 100, 2)}</span>
            </>
          )}
        </p>
      )}

      {error && (
        <div className="inc-banner is-error" role="alert">
          <TriangleAlert size={16} strokeWidth={2.2} className="inc-banner-icon" aria-hidden="true" />
          <div>
            <div className="inc-banner-title">Eroare la încărcare</div>
            <p className="inc-banner-text">{error}</p>
          </div>
        </div>
      )}

      {!report && loading ? (
        <div className="inc-empty">Se încarcă măsurarea A/B…</div>
      ) : !report ? (
        <div className="inc-empty">Niciun raport de incrementalitate disponibil.</div>
      ) : (
        <>
          {isInsufficient && (
            <div className="inc-banner" role="status">
              <TriangleAlert size={16} strokeWidth={2.2} className="inc-banner-icon" aria-hidden="true" />
              <div>
                <div className="inc-banner-title">Dovezi insuficiente</div>
                <p className="inc-banner-text">
                  {/* the engine writes "RO / EN": show the Romanian half, without repeating the title */}
                  {report.reason.split(' / ')[0].replace(/^Dovezi insuficiente:\s*/, '') ||
                    `Sunt necesare cel puțin ${fmtInt(report.minSamplePerArm)} alocări per grup înainte de a calcula costul per sosire incrementală.`}
                </p>
              </div>
            </div>
          )}

          <div className="inc-arms">
            <div className="inc-arm">
              <div className="inc-arm-head">
                <span className="inc-arm-title">Grup control (doar direcții)</span>
                {report.isDemoSimulated && <span className="inc-arm-sub">demo</span>}
              </div>
              <div className="inc-arm-rate">{formatRatePct(report.control.conversionRate)}</div>
              <div className="inc-arm-stats">
                <span>
                  Eșantion n = <b>{fmtInt(report.control.population)}</b>
                </span>
                <span>
                  Conversii: <b>{fmtInt(report.control.conversions)}</b>
                </span>
              </div>
            </div>

            <div className="inc-arm is-treatment">
              <div className="inc-arm-head">
                <span className="inc-arm-title">Grup ofertă (direcții + voucher)</span>
                {report.isDemoSimulated && <span className="inc-arm-sub">demo</span>}
              </div>
              <div className="inc-arm-rate">{formatRatePct(report.treatment.conversionRate)}</div>
              <div className="inc-arm-stats">
                <span>
                  Eșantion n = <b>{fmtInt(report.treatment.population)}</b>
                </span>
                <span>
                  Conversii: <b>{fmtInt(report.treatment.conversions)}</b>
                </span>
              </div>
            </div>
          </div>

          <div className="inc-summary">
            <div className="inc-kpi">
              <div className="inc-kpi-label">Efect observat</div>
              <div
                className={`inc-kpi-val ${
                  tooSmall
                    ? 'is-muted'
                    : hasPositiveLift
                      ? 'is-positive'
                      : ''
                }`}
              >
                {tooSmall ? '—' : formatLiftPp(report.lift)}
              </div>
              <div className="inc-kpi-sub">
                {tooSmall
                  ? 'Așteaptă pragul minim'
                  : hasPositiveLift
                    ? 'Ofertă vs. control'
                    : report.lift > 0
                      ? 'Efect prea mic'
                      : 'Fără efect pozitiv'}
              </div>
            </div>

            <div className="inc-kpi">
              <div className="inc-kpi-label">Sosiri incrementale</div>
              <div
                className={`inc-kpi-val ${
                  tooSmall
                    ? 'is-muted'
                    : hasPositiveLift
                      ? 'is-positive'
                      : ''
                }`}
              >
                {incrementalArrivalsDisplay}
              </div>
              <div className="inc-kpi-sub">
                {hasPositiveLift
                  ? 'Peste rata grupului de control'
                  : tooSmall
                    ? 'Neconcludent'
                    : 'Niciun plus față de control'}
              </div>
            </div>

            <div className="inc-kpi">
              <div className="inc-kpi-label">Cost / sosire suplimentară</div>
              <div
                className={`inc-kpi-val ${
                  costPerArrivalDisplay === '—' ? 'is-muted' : ''
                }`}
              >
                {costPerArrivalDisplay}
              </div>
              <div className="inc-kpi-sub">
                {hasPositiveLift && report.costPerAdditionalArrivalCents != null
                  ? 'Din costul decontat al ofertelor'
                  : tooSmall
                    ? 'Necalculat · dovezi insuficiente'
                    : 'n/d: fără efect pozitiv'}
              </div>
            </div>
          </div>

          <div className="inc-metrics" role="list" aria-label="Metrici separate de impact">
            <div className="inc-metric-row" role="listitem">
              <span className="inc-metric-label">
                Minute economisite
                <span className="inc-metric-tag">modelat</span>
              </span>
              <span className="inc-metric-val">
                {fmtInt(report.modeledMinutesSaved)} min
              </span>
            </div>

            <div className="inc-metric-row" role="listitem">
              <span className="inc-metric-label">
                Achiziții redirecționate
                <span className="inc-metric-tag">atribuire voucher</span>
              </span>
              <span className="inc-metric-val">
                {fmtInt(report.shiftedPurchases)}
              </span>
            </div>

            <div className="inc-metric-row" role="listitem">
              <span className="inc-metric-label">
                Vânzări măsurate la nivel de festival
                <span className="inc-metric-tag">POS integral</span>
              </span>
              <span
                className={`inc-metric-val ${
                  report.measuredFestivalWideSales == null ? 'is-unmeasured' : ''
                }`}
              >
                {report.measuredFestivalWideSales != null
                  ? fmtEur(report.measuredFestivalWideSales, 2)
                  : 'Nemăsurat'}
              </span>
            </div>
          </div>
        </>
      )}
    </section>
  );
}

export default IncrementalityPanel;
