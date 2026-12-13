import { useDeferredValue, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useFocusIfLost } from '@/lib/use-focus-if-lost';
import type { RadarWorldState } from '@/engine/types';
import { useRadar } from '@/lib/radar-client';
import {
  DEFAULT_INTERVENTION_ASSUMPTIONS as D,
  INTERVENTION_HORIZON_MIN,
  INTERVENTION_LABEL,
  evaluateInterventions,
  interventionSensitivity,
  type InterventionOutcome,
} from '@/engine/interventions';
import { EstimatNote, fmt1, fmtEur, fmtInt, fmtMin } from './ops-format';
import { VENUE_BY_ID } from '@/engine/nibiru-venues';
import { withFixedEurTier } from '@/engine/offer-review';
import { OfferReviewEditor } from './OfferReviewEditor';
import './interventions.css';

/*
 * Private ops decision support. Reads the LIVE snapshot only (never the what-if preview sliders)
 * and compares interventions on the same queues and arrivals. Recommends; changes nothing.
 */

const TARGETS = [8, 10, 12];

/**
 * Only what evaluateInterventions reads: the origin pick and each venue's queue inputs.
 * The live snapshot is a new object every 1 s tick; the 7 queue simulations rerun only
 * when one of these numbers changes.
 */
function decisionKey(state: RadarWorldState): string {
  const camp = state.activeCampaign ?? state.proposedCampaign;
  let k = camp?.originVenueId ?? '';
  for (const [id, v] of Object.entries(state.venues)) {
    k += `|${id}:${v.effectiveWaitMin},${v.serviceEfficiencyEta},${v.queueLengthEst},${v.arrivalRatePerMin},${v.incomingPrewarmUnder3m},${v.incomingPrewarmCount},${v.opStatus},${v.severity},${v.outageProb}`;
  }
  return k;
}

function costCell(o: InterventionOutcome) {
  if (o.id === 'none' || o.id === 'free') return '€0';
  if (o.id === 'reserve') return fmtEur(o.costEur);
  return `${fmtEur(o.costEur)} / max ${fmtEur(o.maxLiabilityEur)}`;
}

const TIER_EUR_FOR_ID: Partial<Record<InterventionOutcome['id'], 0 | 1 | 2 | 3>> = {
  free: 0,
  eur1: 1,
  eur2: 2,
  eur3: 3,
};

export function InterventionPanel({ state }: { state: RadarWorldState }) {
  const { approveCampaign, isOnline } = useRadar();
  const [uplift, setUplift] = useState(D.responseUplift);
  const [target, setTarget] = useState(D.targetWaitMin);
  const [applying, setApplying] = useState(false);
  const [applyMsg, setApplyMsg] = useState<{ text: string; failed: boolean } | null>(null);
  const [reviewTier, setReviewTier] = useState<0 | 1 | 2 | 3 | null>(null);
  // the approve button unmounts with its block on success: land on the result line
  const msgRef = useRef<HTMLDivElement>(null);
  useFocusIfLost(msgRef, [applyMsg]);
  // Dragging the slider stays smooth; the heavy re-run follows at lower priority.
  const deferredUplift = useDeferredValue(uplift);
  const deferredTarget = useDeferredValue(target);
  const a = useMemo(() => ({ responseUplift: deferredUplift, targetWaitMin: deferredTarget }), [deferredUplift, deferredTarget]);
  const key = decisionKey(state);
  const stateRef = useRef(state);
  stateRef.current = state;
  const { ev, sens } = useMemo(() => {
    const s = stateRef.current;
    const ev = evaluateInterventions(s, a);
    return { ev, sens: interventionSensitivity(s, a, ev) };
    // key stands for every input the model reads from the snapshot
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, a]);

  if (!ev) return <div className="ops-empty">Niciun bar în snapshotul live.</div>;
  const pick = ev.outcomes.find((o) => o.id === ev.selectedId)!;
  const base = ev.outcomes[0];
  const recommendedTier = TIER_EUR_FOR_ID[pick.id];
  const canApplyTier =
    recommendedTier !== undefined &&
    state.proposedCampaign?.status === 'proposed' &&
    isOnline &&
    !applying;
  const accuracy = state.forecastAccuracy;

  const handleApplyTier = async () => {
    if (recommendedTier === undefined) return;
    setApplying(true);
    setApplyMsg(null);
    try {
      await approveCampaign(recommendedTier);
      setApplyMsg({
        text:
          recommendedTier === 0
            ? 'Campanie aprobată cu direcții gratuite (€0).'
            : `Campanie aprobată cu prag fix -€${recommendedTier}.`,
        failed: false,
      });
    } catch (err) {
      setApplyMsg({ text: err instanceof Error ? err.message : 'Aprobarea a eșuat.', failed: true });
    } finally {
      setApplying(false);
    }
  };

  return (
    <section className="iv" aria-label="Recomandare intervenție">
      <div className="ops-sec-head">
        <h3 className="ops-h3 text-display">Ce facem la {ev.originName}, următoarele {INTERVENTION_HORIZON_MIN} min</h3>
        <span className="iv-live">date LIVE</span>
      </div>
      <p className="ops-note iv-lead">
        Folosește cozile și sosirile live de acum, nu cursoarele what-if de mai sus. Toate opțiunile pornesc din aceleași
        cozi. Nu se schimbă nimic până nu apeși „Aprobă”.
      </p>

      <div className={`iv-pick ${ev.goalMet ? '' : 'is-unmet'}`}>
        <div className="iv-pick-k">{ev.goalMet ? 'Recomandat' : '▲ Ținta nu e atinsă de nicio opțiune'}</div>
        <div className="iv-pick-v">
          {INTERVENTION_LABEL[pick.id]}
          {!ev.goalMet && pick.id !== 'none' && <span className="iv-dim"> · cea mai bună disponibilă</span>}
        </div>
        <div className="iv-pick-m">
          {ev.originName} la T+{INTERVENTION_HORIZON_MIN}: <b>{fmtMin(pick.originEndWaitMin)}</b> (fără acțiune{' '}
          {fmtMin(base.originEndWaitMin)}) · {fmtInt(pick.netMinutesSaved)} min-fan salvate nete · cost {costCell(pick)}
        </div>
        {recommendedTier !== undefined && state.proposedCampaign?.status === 'proposed' && (
          <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="qr-btn qr-btn-accent ops-btn-sm"
              disabled={!canApplyTier}
              onClick={() => void handleApplyTier()}
            >
              {applying
                ? 'Se aprobă…'
                : recommendedTier === 0
                  ? 'Aprobă direcții gratuite (€0)'
                  : `Aprobă prag recomandat (-€${recommendedTier})`}
            </button>
            <button
              type="button"
              className="qr-btn ops-btn-sm"
              // not disabled while the editor is open: a disabled button loses focus, and the editor returns focus here on close
              disabled={applying}
              onClick={() => setReviewTier(recommendedTier)}
            >
              Editează înainte
            </button>
          </div>
        )}
        {/* outside the 'proposed' block: after a successful approval that block unmounts */}
        {applyMsg && (
          <div
            ref={msgRef}
            tabIndex={-1}
            className="iv-dim"
            role={applyMsg.failed ? 'alert' : 'status'}
            style={{ marginTop: 8, ...(applyMsg.failed ? { color: 'var(--jam)', fontWeight: 600 } : {}) }}
          >
            {applyMsg.text}
          </div>
        )}
      </div>

      {reviewTier !== null && (
        <OfferReviewEditor
          sourceLabel={`Intervenție · ${reviewTier === 0 ? 'direcții gratuite' : `-€${reviewTier}`}`}
          prefill={(t) => withFixedEurTier(t, reviewTier, state.mode === 'promenade' ? 15 : 12)}
          onClose={() => setReviewTier(null)}
          onApproved={() => setApplyMsg({ text: 'Campanie aprobată în versiunea editată.', failed: false })}
        />
      )}

      <div className="ops-controls iv-controls">
        <label className="ops-ctl">
          <span className="ops-ctl-k">Răspuns la ofertă</span>
          <input type="range" min={0} max={0.6} step={0.05} value={uplift}
            onChange={(e) => setUplift(Number(e.target.value))}
            style={{ '--p': `${(uplift / 0.6) * 100}%` } as CSSProperties}
          />
          <span className="ops-ctl-v">+{Math.round(uplift * 100)}%</span>
        </label>
        <label className="ops-ctl">
          <span className="ops-ctl-k">Țintă așteptare</span>
          <select className="ops-select" value={target} onChange={(e) => setTarget(Number(e.target.value))}>
            {TARGETS.map((t) => (
              <option key={t} value={t}>≤ {t} min</option>
            ))}
          </select>
          <span className="ops-ctl-v" />
        </label>
      </div>

      <div className="iv-scroll">
        <table className="ops-table iv-table">
          <thead>
            <tr>
              <th>Opțiune</th>
              <th className="num">T+{INTERVENTION_HORIZON_MIN} origine</th>
              <th className="num">Max destinații</th>
              <th className="num">Mutați</th>
              <th className="num">Min-fan nete</th>
              <th className="num">Cost estimat</th>
              <th>Verdict</th>
            </tr>
          </thead>
          <tbody>
            {ev.outcomes.map((o) => (
              <tr key={o.id} className={o.id === ev.selectedId ? 'is-pick' : o.excluded ? 'iv-excl' : ''}>
                <td>
                  {INTERVENTION_LABEL[o.id]}
                  {o.uptake > 0 && <span className="iv-dim"> · {Math.round(o.uptake * 100)}%</span>}
                </td>
                <td className="num">{fmtMin(o.originEndWaitMin)}</td>
                <td className="num">{fmtMin(o.receiverPeakWaitMin)}</td>
                <td className="num">{o.moved ? fmtInt(o.moved) : '–'}</td>
                <td className="num">{o.id === 'none' ? '–' : fmtInt(o.netMinutesSaved)}</td>
                <td className="num">{costCell(o)}</td>
                <td className="iv-verdict">
                  {o.excluded ? (
                    <span className="iv-dim">✗ {o.excluded}</span>
                  ) : o.meetsGoal ? (
                    '✓ atinge ținta'
                  ) : (
                    <span className="iv-dim">nu atinge ținta</span>
                  )}
                  {o.unresolvedPeople > 0 && <span className="ops-flag">{fmtInt(o.unresolvedPeople)} blocați</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="iv-sens" aria-label="Sensibilitate">
        <span className="iv-sens-k">Sensibilitate</span>
        {sens.map((s) => (
          <span key={s.label} className={`iv-chip ${s.changed ? 'is-changed' : ''}`} title={s.changed ? 'Decizia se schimbă' : 'Aceeași decizie'}>
            {s.label}: {s.selectedId ? INTERVENTION_LABEL[s.selectedId] : '–'}
            {s.goalMet ? '' : ' ▲'}
          </span>
        ))}
      </div>

      {accuracy && (
        <div className="iv-sens" aria-label="Acuratețe prognoză vs. observat">
          <span className="iv-sens-k">Acuratețe observată</span>
          {accuracy.status === 'ready' && accuracy.maeMin !== null ? (
            <>
              <span className="iv-chip">
                MAE {fmt1(accuracy.maeMin)} min · bias{' '}
                {accuracy.biasMin === null ? '–' : `${accuracy.biasMin >= 0 ? '+' : ''}${fmt1(accuracy.biasMin)} min`} ({accuracy.sampleCount} observații)
              </span>
              {accuracy.perVenue.slice(0, 3).map((pv) => (
                <span key={pv.venueId} className="iv-chip">
                  {VENUE_BY_ID[pv.venueId]?.shortName ?? pv.venueId}: ±{fmt1(pv.maeMin)} min (n={pv.sampleCount})
                </span>
              ))}
            </>
          ) : (
            <span className="iv-chip">
              Date insuficiente ({accuracy.sampleCount}/{accuracy.minSamples} măsurători de coadă)
            </span>
          )}
        </div>
      )}

      <details className="iv-assume">
        <summary>Ipoteze și model</summary>
        <ul>
          <li>Model de coadă determinist, minut cu minut: servit = min(coadă + sosiri, capacitate). Sosirile live rămân constante 15 min (prudent).</li>
          <li>Capacitate = rată nominală × eficiența live; barurile oprite, fără POS sau în pană au capacitate 0. Voucherele deja pe drum ocupă loc la destinație.</li>
          <li>Ținta: origine ≤ {target} min la T+{INTERVENTION_HORIZON_MIN}; nicio destinație împinsă peste {target} min. Mutăm doar dacă drumul + coada nouă &lt; coada actuală.</li>
          <li>Min-fan nete = minute la coadă (+ golirea cozii rămase) + minutele de mers în plus, față de fără acțiune.</li>
          <li>Direcții gratuite: {Math.round(D.baseUptake * 100)}% din sosiri. €1/€2/€3: + 0,5× / 1× / 1,25× răspunsul. La răspuns 0 nu cheltuim nimic.</li>
          <li>Plătim și pe cei care veneau oricum: {Math.round(D.organicRedeemShare * 100)}% din sosirile proprii ale destinației folosesc aceeași ofertă. Plafon buget {fmtEur(D.budgetEur)}; o ofertă trebuie să salveze &gt; {D.minPerEur} min/€ peste gratuit.</li>
          <li>Echipa de rezervă: +{D.reserveRatePerMin} comenzi/min după {D.reserveDelayMin} min, cost presupus {fmtEur(D.reserveCostEur)}. Nu o trimitem la o pană de plată.</li>
          <li>Alegem cea mai ieftină opțiune care atinge ținta; altfel cea cu cele mai multe minute salvate minus {D.minPerEur} min/€, marcată ▲.</li>
        </ul>
      </details>
      <EstimatNote>model de decizie pe date live; cifrele nu sunt observate</EstimatNote>
    </section>
  );
}
