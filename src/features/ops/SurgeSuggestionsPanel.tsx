import { useEffect, useMemo, useRef, useState } from 'react';
import type { RadarWorldState } from '@/engine/types';
import {
  revalidateSuggestion,
  suggestSurgeCampaigns,
  surgeInputFromWorld,
  unseenSuggestions,
  type SurgeBranch,
  type SurgeResult,
  type SurgeSuggestion,
} from '@/engine/surge-suggestions';
import { fmtEur, fmtInt, fmtMin } from './ops-format';
import './surge-suggestions.css';
import { countRo, nounRo } from '@/lib/ro-plural';
import { blankDraftInput, DRAFT_MAX_DURATION_MIN, DRAFT_MIN_DURATION_MIN, type CampaignDraftInput } from '@/engine/campaign-drafts';

/*
 * Read-only campaign suggestions ahead of predicted surges (issue #40). Recomputes only when the
 * rounded inputs change, never issues vouchers, commits spend or touches the live forecast.
 * Editing and scheduling hand off to the campaign draft editor (Vouchers tab), prefilled from the suggestion.
 */

/** A voucher draft seeded from a suggestion: origin, destinations sized by routed people, budget = max spend. */
export function draftFromSuggestion(s: SurgeSuggestion): CampaignDraftInput {
  const base = blankDraftInput();
  const duration = Math.round(s.stopMinute - s.startMinute);
  return {
    ...base,
    originVenueId: s.originVenueId,
    targets: s.allocations.filter((a) => a.people > 0).map((a) => ({ venueId: a.venueId, quantity: Math.max(1, Math.round(a.people)) })),
    // round up: €22,40 of cost must not prefill a €22 budget (BUDGET_BELOW_COST)
    budgetEur: s.recommended === 'offer' ? Math.ceil(s.maxSpendCents / 100) : base.budgetEur,
    durationMin: Math.min(DRAFT_MAX_DURATION_MIN, Math.max(DRAFT_MIN_DURATION_MIN, Number.isFinite(duration) ? duration : base.durationMin)),
  };
}

/** Fallback clock at sim minute 0 when the state carries no readable clock label */
const DEMO_CLOCK_START_MIN = 22 * 60 + 55;
/** Clock minute at sim minute 0, read from the state's own clock (works in any mode, not just the 22:55 wave). */
function clockAnchor(s: RadarWorldState): number {
  const label = s.sim?.clockLabel ?? s.simClockLabel;
  const m = /^(\d{1,2}):(\d{2})/.exec(label ?? '');
  if (!m) return DEMO_CLOCK_START_MIN;
  const nowMin = s.sim?.simMinute ?? (s.simSec ?? 0) / 60;
  return Number(m[1]) * 60 + Number(m[2]) - Math.floor(nowMin);
}
const clock = (simMin: number, anchorMin: number) => {
  const t = Math.round(anchorMin + simMin);
  if (!Number.isFinite(t)) return '–';
  const h = Math.floor(t / 60) % 24;
  return `${String(h).padStart(2, '0')}:${String(((t % 60) + 60) % 60).padStart(2, '0')}`;
};

const STATUS_TEXT: Record<SurgeSuggestion['status'], string> = {
  recommended: 'Ofertă recomandată',
  free_only: 'Doar direcții gratuite',
  no_destination: 'Fără destinație viabilă',
  budget_exhausted: 'Buget sponsori epuizat',
  no_gain: 'Nicio acțiune nu ajută',
  early_nudge: 'Valuri înainte de final',
};

/** Coarse key: recompute when what matters moves, not on every tick. */
function inputKey(s: RadarWorldState): string {
  const venues = Object.values(s.venues)
    .map((v) => `${v.id}:${Math.round(v.queueLengthEst / 10)}:${v.healthStatus ?? v.opStatus}:${v.isOfflineEstimate ? 1 : 0}:${Math.round(v.serviceEfficiencyEta * 10)}`)
    .join(',');
  const budget = Math.round(s.sponsorAuction.reduce((a, b) => a + b.budgetRemainingEur, 0) / 25);
  const camp = s.activeCampaign ? `${s.activeCampaign.campaignId}:${s.activeCampaign.status}` : '-';
  const att = s.attendance ? `${Math.round(s.attendance.occupancyRatio * 50)}:${Math.round(s.attendance.confidence * 10)}` : '-';
  return [s.planRevision ?? 0, s.setEndSimSec ?? '-', s.simulatedOffline ? 1 : 0, budget, camp, att, venues].join('|');
}

function minuteOf(s: RadarWorldState): number {
  return Math.floor(s.sim?.simMinute ?? (s.simSec ?? 0) / 60);
}

/**
 * Thousands of venue replays per run: a clock-only change (fast-forward ticks a sim minute
 * every second) waits until this long after the previous run; anything else reruns at once.
 */
const CLOCK_ONLY_GAP_MS = 3000;

function BranchRow({ b, picked }: { b: SurgeBranch; picked: boolean }) {
  const off = b.excluded.length > 0;
  return (
    <tr className={off ? 'sg-excl' : picked ? 'sg-picked' : undefined}>
      <th scope="row">
        {b.label}
        {picked && <span className="sg-dim"> · recomandat</span>}
      </th>
      <td className="num">{fmtMin(b.originPeakWaitMin)}</td>
      <td className="num">{fmtMin(b.destinationPeakWaitMin)}</td>
      <td className="num">{b.action === 'none' ? '–' : fmtInt(b.savedFanMinutes)}</td>
      <td className="num">{b.action === 'offer' ? `${fmtEur(b.expectedSpendCents / 100)} / ${fmtEur(b.maximumLiabilityCents / 100)}` : '€0'}</td>
      <td className="sg-why">{off ? b.excluded[0] : ''}</td>
    </tr>
  );
}

function SuggestionCard({
  s,
  latest,
  isNew,
  onDismiss,
  onSchedule,
  anchorMin,
}: {
  s: SurgeSuggestion;
  latest: SurgeResult;
  anchorMin: number;
  isNew: boolean;
  onDismiss: () => void;
  onSchedule?: (draft: CampaignDraftInput) => void;
}) {
  // Inspecting pins the suggestion: later forecast changes flag it stale instead of silently replacing it.
  const [pinned, setPinned] = useState<SurgeSuggestion | null>(null);
  const shown = pinned ?? s;
  const check = pinned ? revalidateSuggestion(pinned, latest) : null;
  const scheduleOnly = shown.confidence === 'schedule_only';
  const approx = scheduleOnly ? '≈ ' : '';
  const [lo, hi] = shown.uncertainty.peakRangeMin;

  return (
    <article className={`sg-card is-${shown.status}`} aria-label={`Sugestie ${shown.originName}`}>
      <div className="sg-top">
        <span className={`sg-chip is-${shown.status}`}>{STATUS_TEXT[shown.status]}</span>
        {isNew && <span className="sg-chip is-new">nou</span>}
        {scheduleOnly && <span className="sg-chip is-warn">doar din program</span>}
        {shown.confidence === 'uncertain' && <span className="sg-chip is-warn">incert</span>}
      </div>
      <p className="sg-trigger">{shown.trigger}</p>
      <dl className="sg-meta">
        <div>
          <dt>Pornire → oprire</dt>
          <dd className="num">
            {clock(shown.startMinute, anchorMin)} → {clock(shown.stopMinute, anchorMin)}
          </dd>
        </div>
        <div>
          <dt>Câștig</dt>
          <dd className="num">
            {approx}
            {fmtInt(shown.benefitFanMinutes)} min-fan
          </dd>
        </div>
        <div>
          <dt>Cheltuială maximă</dt>
          <dd className="num">
            {fmtEur(shown.maxSpendCents / 100)}
            <span className="sg-dim"> din {fmtEur(shown.availableBudgetCents / 100)} liber</span>
          </dd>
        </div>
      </dl>
      {shown.preWave ? (
        <div className="sg-prewave">
          <p className="sg-route">
            <b>{shown.originName}</b>: {shown.reason}
          </p>
          <ol className="sg-waves">
            {shown.preWave.waves.map((w) => (
              <li key={w.offsetMin}>
                <b>T−{w.offsetMin}</b> ({clock(w.atMinute, anchorMin)}): {fmtInt(w.people)} {nounRo(w.people, 'fan', 'fani')} →{' '}
                {w.venues.map((v) => `${v.venueName} ${fmtInt(v.people)}`).join(', ')}
              </li>
            ))}
          </ol>
          <p className="sg-note">
            Fiecare val ≤ {fmtInt(shown.preWave.spareCapacityPerWave)} {nounRo(shown.preWave.spareCapacityPerWave, 'fan', 'fani')} (capacitatea liberă până la {shown.preWave.targetWaitMin} min). Vârf
            după set: {fmtMin(shown.preWave.noActionPeakWaitMin)} fără acțiune vs. {fmtMin(shown.preWave.preWavePeakWaitMin)} cu valuri. Modelat.
          </p>
          <p className="sg-copy">Mesaj pentru fani: „{shown.preWave.copyRo}”</p>
        </div>
      ) : shown.allocations.length > 0 ? (
        <p className="sg-route">
          <b>{shown.originName}</b> →{' '}
          {shown.allocations.map((a, i) => (
            <span key={a.venueId}>
              {i > 0 && ', '}
              <b>{a.venueName}</b> {fmtInt(a.people)} {nounRo(a.people, 'fan', 'fani')} (vârf {fmtMin(a.predictedPeakWaitMin)} / plafon {fmtMin(a.capWaitMin)})
            </span>
          ))}
        </p>
      ) : (
        <p className="sg-route">
          <b>{shown.originName}</b>: {shown.reason}
        </p>
      )}
      <p className={`sg-risk is-${shown.bottleneckRisk.level}`}>Mutarea blocajului: {shown.bottleneckRisk.text}</p>
      <p className="sg-note">{shown.confidenceNote}</p>

      <details
        className="sg-details"
        onToggle={(e) => {
          if ((e.currentTarget as HTMLDetailsElement).open) setPinned((p) => p ?? s);
          else setPinned(null);
        }}
      >
        <summary>Inspectează: aceeași prognoză, trei variante</summary>
        {check?.stale && (
          <div className="sg-stale" role="status">
            ▲ Sugestie veche: {check.reasons.join('; ')}.{' '}
            <button type="button" className="sg-link" onClick={() => setPinned(s)}>
              Recalculează
            </button>
          </div>
        )}
        <div className="sg-scroll">
          <table className="ops-table sg-table">
            <thead>
              <tr>
                <th>Variantă</th>
                <th className="num">Vârf origine</th>
                <th className="num">Vârf destinații</th>
                <th className="num">Min-fan salvate</th>
                <th className="num">Cost așteptat / max</th>
                <th>Exclus</th>
              </tr>
            </thead>
            <tbody>
              <BranchRow b={shown.branches.none} picked={shown.recommended === 'none'} />
              <BranchRow b={shown.branches.free} picked={shown.recommended === 'free'} />
              {shown.branches.offer && <BranchRow b={shown.branches.offer} picked={shown.recommended === 'offer'} />}
            </tbody>
          </table>
        </div>
        <p className="sg-note">
          Incertitudine: dacă barurile servesc cu 30% mai încet sau cu 30% mai repede, vârful de așteptare ar fi {fmtMin(lo)},
          respectiv {fmtMin(hi)}
          {shown.uncertainty.decisionChanges ? '; în acest interval recomandarea s-ar schimba.' : '.'} Include drumul pe jos, cozile
          prognozate la destinații, pasele deja emise și bugetul rămas. Toate cifrele sunt modelate.
        </p>
      </details>

      <div className="sg-actions">
        <button type="button" className="qr-btn qr-btn-quiet" onClick={onDismiss}>
          Ignoră
        </button>
        {onSchedule && !shown.preWave && (
          <button type="button" className="qr-btn qr-btn-quiet" onClick={() => onSchedule(draftFromSuggestion(shown))}>
            Editează / programează
          </button>
        )}
      </div>
    </article>
  );
}

const SOURCE_TEXT: Record<NonNullable<RadarWorldState['attendance']>['source'], string> = {
  turnstile: 'turnicheți',
  checkin_only: 'doar intrări',
  manual: 'manual',
  simulated: 'simulat',
};

/** Live site attendance from the gates (issue #84): inside / peak, occupancy, source and confidence */
function AttendanceLine({ a }: { a: NonNullable<RadarWorldState['attendance']> }) {
  const pct = Math.round(a.occupancyRatio * 100);
  return (
    <p className={`sg-attendance${pct >= 85 ? ' is-full' : ''}`}>
      <b>Prezență: {fmtInt(a.insideCount)}</b> / {fmtInt(a.peakCapacity)} ({pct}%)
      <span className="sg-dim">
        {' '}
        · {SOURCE_TEXT[a.source]} · încredere {Math.round(a.confidence * 100)}% · cerere ×{a.demandMultiplier.toFixed(2).replace('.', ',')}
        {a.zoneEstimated ? ' · scene din estimare live' : ''}
      </span>
    </p>
  );
}

/** «Ignoră» hides the opportunity (wave × bar) while its verdict holds; a few % more crowd keeps it hidden. */
const dismissKey = (s: SurgeSuggestion) => `${s.key}|${s.status}`;

export function SurgeSuggestionsPanel({
  state,
  onSchedule,
}: {
  state: RadarWorldState | null;
  /** Opens the Vouchers editor with a draft seeded from the suggestion. */
  onSchedule?: (draft: CampaignDraftInput) => void;
}) {
  const latestState = useRef(state);
  latestState.current = state;
  const structural = state ? inputKey(state) : '';
  const minute = state ? minuteOf(state) : -1;
  // Runs after render (never inside it), throttled when only the sim clock moved.
  const [result, setResult] = useState(() => (state ? suggestSurgeCampaigns(surgeInputFromWorld(state)) : null));
  const lastRun = useRef({ structural, minute, at: performance.now() });
  useEffect(() => {
    const prev = lastRun.current;
    if (prev.structural === structural && prev.minute === minute) return;
    const wait = prev.structural !== structural ? 0 : Math.max(0, CLOCK_ONLY_GAP_MS - (performance.now() - prev.at));
    const id = window.setTimeout(() => {
      const s = latestState.current;
      lastRun.current = { structural: s ? inputKey(s) : '', minute: s ? minuteOf(s) : -1, at: performance.now() };
      setResult(s ? suggestSurgeCampaigns(surgeInputFromWorld(s)) : null);
    }, wait);
    return () => window.clearTimeout(id);
  }, [structural, minute]);
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  // «Ignoră» / «Arată din nou» remove the pressed button: keep keyboard focus on the section heading.
  const headRef = useRef<HTMLHeadingElement>(null);
  const keepFocus = () =>
    requestAnimationFrame(() => {
      const a = document.activeElement;
      if (!a || a === document.body) headRef.current?.focus({ preventScroll: true });
    });
  // Fingerprints already shown: an unchanged opportunity is announced ("nou") only once, and the
  // chip goes with the next run (a «no_gain» card is never new, as in the engine's unseenSuggestions).
  const seenRef = useRef<Set<string>>(new Set());
  const [fresh, setFresh] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (!result) return;
    const unseen = unseenSuggestions(result, seenRef.current).map((s) => s.fingerprint);
    for (const f of unseen) seenRef.current.add(f);
    setFresh((prev) => (!unseen.length && !prev.size ? prev : new Set(unseen)));
  }, [result]);

  if (!state || !result) return null;
  const anchorMin = clockAnchor(state);
  const visible = result.suggestions.filter((s) => !dismissed.has(dismissKey(s)));
  const hiddenCount = result.suggestions.length - visible.length;

  return (
    <section className="sg" aria-label="Sugestii înainte de val">
      <div className="ops-sec-head">
        <h3 ref={headRef} tabIndex={-1} className="ops-h3 text-display" style={{ outline: 'none' }}>
          Înainte de val
        </h3>
      </div>
      <p className="sg-lede">
        Propuneri din programul scenelor și prognoza de sosiri, revizia {result.revision}. Nu emit vouchere, nu angajează buget și nu
        schimbă prognoza live.
      </p>
      {state.attendance && <AttendanceLine a={state.attendance} />}
      {visible.map((s) => (
        <SuggestionCard
          key={s.key}
          s={s}
          latest={result}
          isNew={fresh.has(s.fingerprint)}
          onDismiss={() => {
            setDismissed((d) => new Set([...d, dismissKey(s)]));
            keepFocus();
          }}
          onSchedule={onSchedule}
          anchorMin={anchorMin}
        />
      ))}
      {!visible.length && <p className="sg-note">Nicio oportunitate în următoarele 45 min.</p>}
      {hiddenCount > 0 && (
        <p className="sg-note">
          {hiddenCount === 1 ? '1 sugestie ignorată' : `${countRo(hiddenCount, 'sugestie', 'sugestii')} ignorate`}.{' '}
          <button
            type="button"
            className="sg-link"
            onClick={() => {
              setDismissed(new Set());
              keepFocus();
            }}
          >
            Arată din nou
          </button>
        </p>
      )}
      {result.quiet.length > 0 && (
        <ul className="sg-quiet">
          {result.quiet.map((q) => (
            <li key={`${q.stageId}@${q.setEndMinute}`}>
              {q.label} ({clock(q.setEndMinute, anchorMin)}): {q.reason}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
