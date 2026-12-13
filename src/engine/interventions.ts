/**
 * Private ops decision support: which intervention clears the worst bar in the next 15 minutes
 * at the lowest cost. Pure and deterministic (no DOM, network, clock or randomness).
 *
 * Every candidate starts from the SAME live snapshot: current queues, current arrival rates,
 * vouchers already in transit. Fluid queue per venue and minute:
 *   cap_t    = serviceRatePerMin × η × serviceMult (+ reserve crew after its delay); 0 if paused / POS down
 *   served_t = min(q + arrivals_t, cap_t);   q_{t+1} = q + arrivals_t − served_t
 *   wait_t   = q_t / cap_t + counterMin      (unknown when cap_t = 0)
 * Fan-minutes = Σ queue-minutes over the horizon + drain tail q_end² / (2·cap) + extra walking.
 * Every figure is Modelled. Nothing here edits a real campaign.
 */

import type { RadarWorldState, VenueLiveState } from './types.js';
import { counterMinOf, sameCategory, VENUE_BY_ID, walkMinBetween } from './nibiru-venues.js';

export const INTERVENTION_HORIZON_MIN = 15;

export type InterventionId = 'none' | 'free' | 'eur1' | 'eur2' | 'eur3' | 'reserve';

export interface InterventionAssumptions {
  /** Goal: origin wait at T+15 ≤ this, and no receiving bar pushed above it */
  targetWaitMin: number;
  /** Extra uptake per unit of offer response (operator slider, 0 allowed) */
  responseUplift: number;
  /** Share of origin arrivals who follow free directions */
  baseUptake: number;
  demandMult: number;
  serviceMult: number;
  reserveDelayMin: number;
  reserveRatePerMin: number;
  reserveCostEur: number;
  /** Share of a receiver's own (organic) arrivals who also claim the same offer and cost money */
  organicRedeemShare: number;
  budgetEur: number;
  /** A paid tier must save more than this many fan-minutes per euro over free directions */
  minPerEur: number;
}

export const DEFAULT_INTERVENTION_ASSUMPTIONS: InterventionAssumptions = {
  targetWaitMin: 10,
  responseUplift: 0.2,
  baseUptake: 0.15,
  demandMult: 1,
  serviceMult: 1,
  reserveDelayMin: 4,
  reserveRatePerMin: 4,
  reserveCostEur: 15,
  organicRedeemShare: 0.1,
  budgetEur: 440,
  minPerEur: 1,
};

const PAID_TIERS: { id: InterventionId; eur: number; k: number }[] = [
  { id: 'eur1', eur: 1, k: 0.5 },
  { id: 'eur2', eur: 2, k: 1 },
  { id: 'eur3', eur: 3, k: 1.25 },
];

export const INTERVENTION_LABEL: Record<InterventionId, string> = {
  none: 'Fără acțiune',
  free: 'Direcții gratuite plafonate',
  eur1: 'Ofertă €1',
  eur2: 'Ofertă €2',
  eur3: 'Ofertă €3',
  reserve: 'Echipă de rezervă',
};

export interface InterventionOutcome {
  id: InterventionId;
  uptake: number;
  moved: number;
  movedByTarget: Record<string, number>;
  originEndWaitMin: number | null;
  receiverPeakWaitMin: number | null;
  extraWalkMin: number;
  fanMinutes: number;
  netMinutesSaved: number;
  /** Expected money out: offer × (moved + organic redeemers), or reserve crew cost */
  costEur: number;
  maxLiabilityEur: number;
  unresolvedPeople: number;
  meetsGoal: boolean;
  excluded: string | null;
}

export interface InterventionEvaluation {
  originId: string;
  originName: string;
  targets: { id: string; name: string; walkMin: number }[];
  outcomes: InterventionOutcome[];
  selectedId: InterventionId;
  goalMet: boolean;
}

interface Sim {
  id: string;
  q0: number;
  arrivals: number; // per minute, held flat (conservative: no decay of the current wave)
  cap: number;
  counter: number;
  inbound: number[]; // index = minute 1..H, people already walking here (claimed vouchers)
}

const H = INTERVENTION_HORIZON_MIN;
const zeros = () => new Array<number>(H + 1).fill(0);

function serviceDown(v: VenueLiveState): boolean {
  return v.opStatus !== 'open' || v.severity === 'outage' || v.outageProb >= 0.5;
}

function buildSim(id: string, v: VenueLiveState, a: InterventionAssumptions): Sim {
  const node = VENUE_BY_ID[id];
  const eta = Math.min(1.25, Math.max(0.05, v.serviceEfficiencyEta || 1));
  const cap = serviceDown(v) ? 0 : (node?.serviceRatePerMin ?? 0) * eta * a.serviceMult;
  const inbound = zeros();
  const u3 = Math.min(v.incomingPrewarmUnder3m, v.incomingPrewarmCount);
  for (let t = 1; t <= 3; t++) inbound[t] += u3 / 3;
  for (let t = 4; t <= 6; t++) inbound[t] += (v.incomingPrewarmCount - u3) / 3;
  return {
    id,
    q0: Math.max(0, v.queueLengthEst),
    arrivals: Math.max(0, v.arrivalRatePerMin) * a.demandMult,
    cap,
    counter: counterMinOf(node),
    inbound,
  };
}

interface Run {
  q: number[];
  wait: (number | null)[];
  queueMin: number;
  unresolved: number;
}

function run(s: Sim, deltaArr: number[], extraCap: number[]): Run {
  const q = [s.q0];
  const cap0 = s.cap + extraCap[0];
  const wait: (number | null)[] = [cap0 > 0 ? s.q0 / cap0 + s.counter : null];
  let cur = s.q0;
  let queueMin = 0;
  for (let t = 1; t <= H; t++) {
    const cap = s.cap + extraCap[t];
    const arr = Math.max(0, s.arrivals + s.inbound[t] + deltaArr[t]);
    cur = cur + arr - Math.min(cur + arr, cap);
    q.push(cur);
    wait.push(cap > 0 ? cur / cap + s.counter : null);
    queueMin += cur;
  }
  const capEnd = s.cap + extraCap[H];
  if (capEnd > 0) queueMin += (cur * cur) / (2 * capEnd);
  return { q, wait, queueMin, unresolved: capEnd > 0 ? 0 : cur };
}

const peak = (w: (number | null)[]): number | null => {
  let m = 0;
  for (let t = 1; t <= H; t++) {
    const x = w[t];
    if (x === null) return null;
    m = Math.max(m, x);
  }
  return m;
};

interface Context {
  origin: Sim;
  targets: (Sim & { walk: number; name: string })[];
  a: InterventionAssumptions;
}

/** Route a share of new origin arrivals, whole people, to the receiver with the best door-to-drink time. */
function direct(ctx: Context, uptake: number) {
  const { origin, targets, a } = ctx;
  const oDelta = zeros();
  const tDelta: Record<string, number[]> = Object.fromEntries(targets.map((t) => [t.id, zeros()]));
  const movedBy: Record<string, number> = Object.fromEntries(targets.map((t) => [t.id, 0]));
  let carry = 0;
  let walkMin = 0;
  for (let t = 1; t <= H; t++) {
    carry += uptake * origin.arrivals;
    let n = Math.floor(carry + 1e-9);
    carry -= n;
    while (n-- > 0) {
      const oWait = run(origin, oDelta, zeros()).wait[t];
      let best: { id: string; walk: number; cost: number } | null = null;
      for (const tg of targets) {
        const arrive = t + tg.walk;
        if (arrive > H) continue; // conservative: no credit for arrivals past the horizon
        const d = tDelta[tg.id].slice();
        d[arrive] += 1;
        const r = run(tg, d, zeros());
        const pk = peak(r.wait);
        const w = r.wait[arrive];
        if (pk === null || w === null || pk > a.targetWaitMin) continue; // receiver headroom cap
        const cost = tg.walk + w;
        if (oWait !== null && cost >= oWait) continue; // must be a net gain including the detour
        if (!best || cost < best.cost) best = { id: tg.id, walk: tg.walk, cost };
      }
      if (!best) break; // capped: nobody else this minute
      oDelta[t] -= 1;
      tDelta[best.id][best.walk + t] += 1;
      movedBy[best.id] += 1;
      walkMin += best.walk;
    }
  }
  return { oDelta, tDelta, movedBy, walkMin };
}

function score(
  ctx: Context,
  id: InterventionId,
  uptake: number,
  oDelta: number[],
  oExtraCap: number[],
  tDelta: Record<string, number[]>,
  movedBy: Record<string, number>,
  walkMin: number,
): InterventionOutcome {
  const o = run(ctx.origin, oDelta, oExtraCap);
  let fan = o.queueMin + walkMin;
  let unresolved = o.unresolved;
  let recvPeak: number | null = 0;
  for (const tg of ctx.targets) {
    const r = run(tg, tDelta[tg.id] ?? zeros(), zeros());
    fan += r.queueMin;
    unresolved += r.unresolved;
    if ((movedBy[tg.id] ?? 0) > 0) {
      const pk = peak(r.wait);
      recvPeak = pk === null || recvPeak === null ? null : Math.max(recvPeak, pk);
    }
  }
  const originEnd = o.wait[H];
  const moved = Object.values(movedBy).reduce((s, x) => s + x, 0);
  return {
    id,
    uptake,
    moved,
    movedByTarget: movedBy,
    originEndWaitMin: originEnd,
    receiverPeakWaitMin: moved > 0 ? recvPeak : null,
    extraWalkMin: walkMin,
    fanMinutes: fan,
    netMinutesSaved: 0,
    costEur: 0,
    maxLiabilityEur: 0,
    unresolvedPeople: unresolved,
    meetsGoal: originEnd !== null && originEnd <= ctx.a.targetWaitMin && unresolved < 0.5,
    excluded: null,
  };
}

function pickOrigin(state: RadarWorldState): string | null {
  const camp = state.activeCampaign ?? state.proposedCampaign;
  if (camp && state.venues[camp.originVenueId]) return camp.originVenueId;
  let best: string | null = null;
  for (const [id, v] of Object.entries(state.venues)) {
    if (VENUE_BY_ID[id]?.kind !== 'bar') continue;
    if (!best || v.effectiveWaitMin > state.venues[best].effectiveWaitMin) best = id;
  }
  return best;
}

export function evaluateInterventions(
  state: RadarWorldState,
  assumptions: Partial<InterventionAssumptions> = {},
): InterventionEvaluation | null {
  const a = { ...DEFAULT_INTERVENTION_ASSUMPTIONS, ...assumptions };
  const originId = pickOrigin(state);
  if (!originId) return null;
  const originLive = state.venues[originId];
  const origin = buildSim(originId, originLive, a);
  const targets = Object.entries(state.venues)
    .filter(([id, v]) => id !== originId && sameCategory(originId, id) && !serviceDown(v))
    .map(([id, v]) => ({
      ...buildSim(id, v, a),
      walk: walkMinBetween(originId, id),
      name: VENUE_BY_ID[id]?.shortName ?? id,
    }));
  const ctx: Context = { origin, targets, a };
  const noDelta: Record<string, number[]> = {};
  const outcomes: InterventionOutcome[] = [];

  const base = score(ctx, 'none', 0, zeros(), zeros(), noDelta, {}, 0);
  outcomes.push(base);

  const free = direct(ctx, a.baseUptake);
  const freeOut = score(ctx, 'free', a.baseUptake, free.oDelta, zeros(), free.tDelta, free.movedBy, free.walkMin);
  if (!targets.length) freeOut.excluded = 'nicio destinație deschisă';
  else if (freeOut.moved === 0) freeOut.excluded = 'destinațiile nu au loc sub țintă';
  outcomes.push(freeOut);

  // Slots the receivers could absorb at full response: bounds the worst-case payout.
  const slots = a.responseUplift > 0 ? direct(ctx, 1) : free;
  const slotCount = Object.values(slots.movedBy).reduce((s, x) => s + x, 0);
  for (const tier of PAID_TIERS) {
    const uptake = Math.min(1, a.baseUptake + tier.k * a.responseUplift);
    const d = a.responseUplift > 0 ? direct(ctx, uptake) : free;
    const out = score(ctx, tier.id, uptake, d.oDelta, zeros(), d.tDelta, d.movedBy, d.walkMin);
    // Fans who would have gone anyway get the same offer and cost the same.
    const organic = targets.reduce(
      (s, tg) => s + ((d.movedBy[tg.id] ?? 0) > 0 ? a.organicRedeemShare * tg.arrivals * H : 0),
      0,
    );
    const organicAll = targets.reduce((s, tg) => s + a.organicRedeemShare * tg.arrivals * H, 0);
    out.costEur = tier.eur * (out.moved + Math.round(organic));
    out.maxLiabilityEur = tier.eur * (slotCount + Math.round(organicAll));
    const extraSaved = base.fanMinutes - out.fanMinutes - (base.fanMinutes - freeOut.fanMinutes);
    if (a.responseUplift <= 0) out.excluded = 'răspuns zero: plata nu mută pe nimeni în plus';
    else if (out.moved <= freeOut.moved) out.excluded = 'nimeni în plus față de gratuit';
    else if (out.maxLiabilityEur > a.budgetEur) out.excluded = 'depășește bugetul la plafon';
    else if (extraSaved <= a.minPerEur * out.costEur) out.excluded = `sub ${a.minPerEur} min salvat/€`;
    outcomes.push(out);
  }

  const extraCap = zeros();
  for (let t = Math.ceil(a.reserveDelayMin); t <= H; t++) extraCap[t] = a.reserveRatePerMin * a.serviceMult;
  const res = score(ctx, 'reserve', 0, zeros(), extraCap, noDelta, {}, 0);
  res.costEur = a.reserveCostEur;
  res.maxLiabilityEur = a.reserveCostEur;
  if (serviceDown(originLive)) res.excluded = 'plată/bar oprit: repară terminalul, nu trimite echipă';
  outcomes.push(res);

  for (const o of outcomes) {
    o.netMinutesSaved = base.fanMinutes - o.fanMinutes;
    // A non-free action that does not help is never worth money.
    if (!o.excluded && o.id !== 'none' && o.netMinutesSaved <= 0) o.excluded = 'nu reduce timpul total';
  }

  let selected: InterventionOutcome = base;
  let goalMet = base.meetsGoal;
  if (!base.meetsGoal) {
    const ok = outcomes
      .filter((o) => !o.excluded && o.id !== 'none' && o.meetsGoal)
      .sort((x, y) => x.costEur - y.costEur || y.netMinutesSaved - x.netMinutesSaved);
    if (ok.length) {
      selected = ok[0];
      goalMet = true;
    } else {
      // Nothing clears the goal: least-bad by minutes saved minus the per-euro penalty.
      const value = (o: InterventionOutcome) => o.netMinutesSaved - a.minPerEur * o.costEur;
      for (const o of outcomes) if (!o.excluded && o.id !== 'none' && value(o) > value(selected)) selected = o;
    }
  }

  return {
    originId,
    originName: VENUE_BY_ID[originId]?.shortName ?? originId,
    targets: targets.map((t) => ({ id: t.id, name: t.name, walkMin: t.walk })),
    outcomes,
    selectedId: selected.id,
    goalMet,
  };
}

export interface SensitivityCase {
  label: string;
  selectedId: InterventionId | null;
  goalMet: boolean;
  changed: boolean;
}

/**
 * Re-run the decision at ±30% demand / service and zero response. Flags cases where the pick changes.
 * Pass `base` (evaluateInterventions with the same state and assumptions) to skip re-running it.
 */
export function interventionSensitivity(
  state: RadarWorldState,
  assumptions: Partial<InterventionAssumptions> = {},
  base?: InterventionEvaluation | null,
): SensitivityCase[] {
  const a = { ...DEFAULT_INTERVENTION_ASSUMPTIONS, ...assumptions };
  const pick = (base === undefined ? evaluateInterventions(state, a) : base)?.selectedId ?? null;
  const cases: [string, Partial<InterventionAssumptions>][] = [
    ['Cerere −30%', { demandMult: a.demandMult * 0.7 }],
    ['Cerere +30%', { demandMult: a.demandMult * 1.3 }],
    ['Servire −30%', { serviceMult: a.serviceMult * 0.7 }],
    ['Servire +30%', { serviceMult: a.serviceMult * 1.3 }],
    ['Răspuns 0', { responseUplift: 0 }],
  ];
  return cases.map(([label, over]) => {
    const r = evaluateInterventions(state, { ...a, ...over });
    return { label, selectedId: r?.selectedId ?? null, goalMet: r?.goalMet ?? false, changed: (r?.selectedId ?? null) !== pick };
  });
}
