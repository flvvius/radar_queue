/**
 * Pure policy replay + intervention selector (IMPLEMENTATION_PLAN "Replay and intervention selection",
 * "Dynamic voucher pricing", "Learning and uncertainty" sensitivity).
 *
 * evaluate(snapshot, assumptions) reads no DOM, network, database or wall clock. Every candidate
 * policy replays the same demand (same seed, same integer cohorts). Minute 0 + `horizonMin` frames
 * feed both the chart and the 3D twin; the tail drains for up to `drainLimitMin` more minutes so
 * late arrivals stay in transit beyond the chart instead of vanishing. All figures are Modelled.
 */
import { STAGE_SCHEDULE, VENUE_BY_ID, walkMinBetween } from './nibiru-venues.js';
import type { RadarWorldState } from './types.js';

export type ReplayVenueStatus = 'open' | 'unknown' | 'suspected_fault' | 'paused' | 'closed';

export interface ReplayVenueInput {
  id: string;
  /** People already queued at minute 0 */
  queue: number;
  /** Nominal people served per minute when open */
  serviceRatePerMin: number;
  status: ReplayVenueStatus;
  /** Payment terminal down: no service, never a crew destination */
  paymentOutage?: boolean;
  /** Receiving venue wait cap for routed fans (defaults to the target wait) */
  receivingCapWaitMin?: number;
}

export interface ReplayStageSet {
  stageId: string;
  /** Set end relative to minute 0 (a 10-min delay adds 10) */
  endMinute: number;
  exitCrowd: number;
  /** Fraction of the exiting crowd seeking each venue (already includes the fraction seeking service) */
  shares: Record<string, number>;
}

export interface ReserveCrew {
  /** Extra people served per minute once the crew is in place */
  servicePerMin: number;
  /** Moving existing staff: their service is subtracted at this venue from minute 1 */
  fromVenueId?: string;
  /** Opportunity cost of the move, cents (0 = idle reserve) */
  opportunityCostCents?: number;
}

export interface PolicySnapshot {
  /** Input revision; replay IDs are `${revision}:${policyId}` so approval can reject stale candidates */
  revision: string;
  originVenueId: string;
  venues: ReplayVenueInput[];
  sets: ReplayStageSet[];
  budgetRemainingCents: number;
  reserveCrew?: ReserveCrew | null;
  /** Optional walk-minute overrides from -> to (else nibiru-venues walkMinBetween) */
  walkMin?: Record<string, Record<string, number>>;
}

export interface OfferTier {
  cents: number;
  /** Multiplier on the response slider added to the base uptake */
  responseMultiplier: number;
}

export interface PolicyAssumptions {
  seed: number;
  targetWaitMin: number;
  /** Paid response slider (0 = zero paid uplift) */
  responseSlider: number;
  /** Directional uptake with free directions */
  baseUptake: number;
  tiers: OfferTier[];
  /** Paid tier must save more than this many extra fan-minutes per expected euro */
  minMinutesPerEuro: number;
  /** Fallback score penalty, fan-minutes per euro */
  penaltyMinutesPerEuro: number;
  /** Expected group bonus per routed fan, cents */
  groupBonusCentsPerPerson: number;
  horizonMin: number;
  drainLimitMin: number;
  crewTravelMin: number;
  /** Service capacity multiplier (sensitivity uses 0.7 / 1.3) */
  serviceMultiplier: number;
}

export const DEFAULT_POLICY_ASSUMPTIONS: PolicyAssumptions = {
  seed: 7,
  targetWaitMin: 10,
  responseSlider: 0.2,
  baseUptake: 0.15,
  tiers: [
    { cents: 100, responseMultiplier: 0.5 },
    { cents: 200, responseMultiplier: 1 },
    { cents: 300, responseMultiplier: 1.25 },
  ],
  minMinutesPerEuro: 1,
  penaltyMinutesPerEuro: 1,
  groupBonusCentsPerPerson: 0,
  horizonMin: 15,
  drainLimitMin: 60,
  crewTravelMin: 4,
  serviceMultiplier: 1,
};

/** Normalized departure curve by minute after set end; peaks 2 minutes after the set ends. Sums to 1. */
export const DEPARTURE_CURVE = [0.04, 0.1, 0.16, 0.14, 0.12, 0.1, 0.09, 0.07, 0.06, 0.05, 0.04, 0.03] as const;

export type PolicyId = 'no_action' | 'capped_directions' | `offer_${number}` | 'move_crew';

export interface FrameVenue {
  queue: number;
  arriving: number;
  served: number;
  waitMin: number | null;
  status: string;
}
export interface Frame {
  minute: number;
  venues: Record<string, FrameVenue>;
}

/** People ledger at the chart horizon: initial + demand = served + queued + inTransit + diverted */
export interface FlowLedger {
  initial: number;
  demand: number;
  served: number;
  queued: number;
  inTransit: number;
  diverted: number;
}

export interface Replay {
  id: string;
  policyId: PolicyId;
  frames: Frame[];
  queueMinutes: number;
  extraWalkMinutes: number;
  peakWaitMin: number | null;
  expectedSpendCents: number;
  maximumLiabilityCents: number;
  unresolvedPeople: number;
  /** Fans routed away from the origin */
  routedPeople: number;
  /** Arrivals after the chart horizon (still in transit at the last frame) */
  inTransitAfterHorizon: number;
  ledger: FlowLedger;
  /** Peak wait per venue over the whole replay (chart labels) */
  peakWaitByVenue: Record<string, number | null>;
}

export interface PolicyEvaluation {
  policyId: PolicyId;
  replay: Replay;
  /** queueMinutes + extraWalkMinutes */
  costFanMinutes: number;
  savedVsBaselineMin: number;
  meetsTarget: boolean;
  excluded: string[];
  note?: string;
}

export interface SensitivityCase {
  selected: PolicyId;
  peakWaitMin: number | null;
}

export interface EvaluateResult {
  revision: string;
  seed: number;
  horizonMin: number;
  baseline: Replay;
  policies: PolicyEvaluation[];
  selected: { policyId: PolicyId; replayId: string; reason: string; unmetDemand: boolean };
  exclusions: Partial<Record<PolicyId, string[]>>;
  sensitivity: {
    zeroUplift: SensitivityCase;
    serviceMinus30: SensitivityCase;
    servicePlus30: SensitivityCase;
    decisionChanges: boolean;
  };
}

// ---------------------------------------------------------------- helpers

const r1 = (x: number) => Math.round(x * 10) / 10;

/** Seeded 32-bit hash for deterministic tie-breaks */
function hash(seed: number, i: number): number {
  let h = (seed ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/** Largest-remainder rounding: integers summing to round(sum(quotas)); ties broken by seed. */
function apportion(quotas: number[], seed: number): number[] {
  const total = Math.round(quotas.reduce((a, b) => a + b, 0) + 1e-9);
  const base = quotas.map((q) => Math.floor(q + 1e-9));
  let left = total - base.reduce((a, b) => a + b, 0);
  const order = quotas
    .map((q, i) => ({ i, rem: q - Math.floor(q + 1e-9), tie: hash(seed, i) }))
    .sort((a, b) => b.rem - a.rem || a.tie - b.tie || a.i - b.i);
  for (let k = 0; left > 0 && k < order.length; k++, left--) base[order[k].i] += 1;
  return base;
}

interface Cohort {
  venueId: string;
  stageId: string;
  departMinute: number;
  people: number;
}

interface VenueRun {
  queue: number[];
  arriving: number[];
  served: number[];
  diverted: number[];
  wait: (number | null)[];
  peakWait: number | null;
  queueMinutes: number;
}

function serves(v: ReplayVenueInput): boolean {
  return (v.status === 'open' || v.status === 'unknown') && !v.paymentOutage;
}

/** Wait for someone joining at the end of minute t: accumulate future service until everyone ahead is served. */
function waitAt(queue: number, capacity: number[], t: number): number | null {
  if (queue <= 1e-9) return capacity.slice(t + 1).some((c) => c > 0) || capacity[t] > 0 ? 0 : null;
  let need = queue;
  for (let s = t + 1; s < capacity.length; s++) {
    const c = capacity[s];
    if (c >= need) return s - t - 1 + need / c;
    need -= c;
  }
  return null;
}

function simVenue(v: ReplayVenueInput, arrivals: number[], capacity: number[]): VenueRun {
  const T = capacity.length - 1;
  const run: VenueRun = {
    queue: [v.queue],
    arriving: [0],
    served: [0],
    diverted: [0],
    wait: [],
    peakWait: null,
    queueMinutes: 0,
  };
  let q = v.queue;
  for (let t = 1; t <= T; t++) {
    const a = arrivals[t] ?? 0;
    const join = v.status === 'closed' ? 0 : a;
    const served = Math.min(q + join, capacity[t]);
    q = q + join - served;
    run.queue.push(q);
    run.arriving.push(a);
    run.served.push(served);
    run.diverted.push(a - join);
    run.queueMinutes += q;
  }
  for (let t = 0; t <= T; t++) {
    const w = v.status === 'unknown' ? null : waitAt(run.queue[t], capacity, t);
    run.wait.push(w);
    if (w != null && (run.peakWait == null || w > run.peakWait)) run.peakWait = w;
  }
  return run;
}

// ---------------------------------------------------------------- context shared by all candidates

interface Ctx {
  s: PolicySnapshot;
  a: PolicyAssumptions;
  T: number;
  venues: ReplayVenueInput[];
  byId: Record<string, ReplayVenueInput>;
  walk: (from: string, to: string) => number;
  cohorts: Cohort[];
  baseArrivals: Record<string, number[]>;
  baseCapacity: Record<string, number[]>;
  demandTotal: number;
}

function buildCtx(s: PolicySnapshot, a: PolicyAssumptions): Ctx {
  const venues = [...s.venues].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const byId = Object.fromEntries(venues.map((v) => [v.id, v]));
  const walk = (from: string, to: string) => Math.max(1, Math.round(s.walkMin?.[from]?.[to] ?? walkMinBetween(from, to)));

  // Demand: one integer allocation per set, computed once and shared by every candidate.
  const cohorts: Cohort[] = [];
  let maxArrival = 0;
  s.sets.forEach((set, si) => {
    const cells: { venueId: string; k: number; quota: number }[] = [];
    for (const v of venues) {
      const share = set.shares[v.id] ?? 0;
      if (share <= 0) continue;
      DEPARTURE_CURVE.forEach((w, k) => cells.push({ venueId: v.id, k, quota: set.exitCrowd * share * w }));
    }
    const people = apportion(
      cells.map((c) => c.quota),
      a.seed + si * 7919,
    );
    cells.forEach((c, i) => {
      const departMinute = set.endMinute + c.k;
      if (departMinute < 0 || people[i] <= 0) return; // already departed before minute 0: part of the observed queue
      cohorts.push({ venueId: c.venueId, stageId: set.stageId, departMinute, people: people[i] });
      for (const v of venues) maxArrival = Math.max(maxArrival, departMinute + walk(set.stageId, v.id));
    });
  });

  const T = Math.max(a.horizonMin, maxArrival) + a.drainLimitMin;
  const baseArrivals: Record<string, number[]> = {};
  const baseCapacity: Record<string, number[]> = {};
  for (const v of venues) {
    baseArrivals[v.id] = new Array(T + 1).fill(0);
    const c = serves(v) ? Math.max(0, v.serviceRatePerMin * a.serviceMultiplier) : 0;
    baseCapacity[v.id] = new Array(T + 1).fill(c);
    baseCapacity[v.id][0] = 0;
  }
  let demandTotal = 0;
  for (const c of cohorts) {
    const t = c.departMinute + walk(c.stageId, c.venueId);
    baseArrivals[c.venueId][Math.min(T, t)] += c.people;
    demandTotal += c.people;
  }
  return { s, a, T, venues, byId, walk, cohorts, baseArrivals, baseCapacity, demandTotal };
}

interface Plan {
  arrivals: Record<string, number[]>;
  capacity: Record<string, number[]>;
  routedPeople: number;
  extraWalkMinutes: number;
  status?: Record<string, string>;
}

/**
 * Capped routing: divert `uptake` of the origin cohorts to open targets, whole people in arrival order,
 * keeping only the headroom that preserves each target's wait cap (replaying the target after each allocation).
 */
function routePlan(ctx: Ctx, uptake: number): Plan {
  const { s, a, byId, walk } = ctx;
  const arrivals = Object.fromEntries(Object.entries(ctx.baseArrivals).map(([k, v]) => [k, [...v]]));
  const origin = byId[s.originVenueId];
  const plan: Plan = { arrivals, capacity: ctx.baseCapacity, routedPeople: 0, extraWalkMinutes: 0 };
  if (!origin || uptake <= 0) return plan;
  const targets = ctx.venues
    .filter((v) => v.id !== origin.id && v.status === 'open' && !v.paymentOutage)
    .map((v) => ({ v, base: simVenue(v, arrivals[v.id], ctx.baseCapacity[v.id]).peakWait ?? Infinity }))
    .sort((x, y) => x.base - y.base || (x.v.id < y.v.id ? -1 : 1))
    .map((x) => x.v);
  const own = ctx.cohorts
    .filter((c) => c.venueId === origin.id)
    .sort((x, y) => x.departMinute - y.departMinute || (x.stageId < y.stageId ? -1 : 1));
  const want = apportion(
    own.map((c) => c.people * Math.min(1, uptake)),
    a.seed + 104729,
  );
  own.forEach((c, i) => {
    let k = want[i];
    for (const tv of targets) {
      if (k <= 0) break;
      const cap = tv.receivingCapWaitMin ?? a.targetWaitMin;
      const at = Math.min(ctx.T, c.departMinute + walk(c.stageId, tv.id));
      const fits = (x: number) => {
        const arr = [...arrivals[tv.id]];
        arr[at] += x;
        const pw = simVenue(tv, arr, ctx.baseCapacity[tv.id]).peakWait;
        return pw != null && pw <= cap;
      };
      let lo = 0;
      let hi = k;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (fits(mid)) lo = mid;
        else hi = mid - 1;
      }
      if (lo <= 0) continue;
      arrivals[tv.id][at] += lo;
      arrivals[origin.id][Math.min(ctx.T, c.departMinute + walk(c.stageId, origin.id))] -= lo;
      plan.routedPeople += lo;
      plan.extraWalkMinutes += lo * Math.max(0, walk(c.stageId, tv.id) - walk(c.stageId, origin.id));
      k -= lo;
    }
  });
  return plan;
}

function replayOf(ctx: Ctx, policyId: PolicyId, plan: Plan, spendCents: number, liabilityCents: number): Replay {
  const H = ctx.a.horizonMin;
  const runs: Record<string, VenueRun> = {};
  for (const v of ctx.venues) runs[v.id] = simVenue(v, plan.arrivals[v.id], plan.capacity[v.id]);

  const frames: Frame[] = [];
  for (let m = 0; m <= H; m++) {
    const venues: Record<string, FrameVenue> = {};
    for (const v of ctx.venues) {
      const r = runs[v.id];
      const w = r.wait[m];
      venues[v.id] = {
        queue: r1(r.queue[m]),
        arriving: r1(r.arriving[m]),
        served: r1(r.served[m]),
        waitMin: w == null ? null : r1(w),
        status: plan.status?.[v.id] ?? (v.paymentOutage ? 'paused' : v.status),
      };
    }
    frames.push({ minute: m, venues });
  }

  let queueMinutes = 0;
  let unresolved = 0;
  let peak: number | null = null;
  const ledger: FlowLedger = { initial: 0, demand: ctx.demandTotal, served: 0, queued: 0, inTransit: 0, diverted: 0 };
  const peakWaitByVenue: Record<string, number | null> = {};
  for (const v of ctx.venues) {
    const r = runs[v.id];
    queueMinutes += r.queueMinutes;
    unresolved += r.queue[ctx.T];
    if (r.peakWait != null && (peak == null || r.peakWait > peak)) peak = r.peakWait;
    peakWaitByVenue[v.id] = r.peakWait == null ? null : r1(r.peakWait);
    ledger.initial += v.queue;
    ledger.queued += r.queue[H];
    for (let t = 1; t <= H; t++) {
      ledger.served += r.served[t];
      ledger.diverted += r.diverted[t];
    }
    for (let t = H + 1; t <= ctx.T; t++) ledger.inTransit += plan.arrivals[v.id][t];
  }
  return {
    id: `${ctx.s.revision}:${policyId}`,
    policyId,
    frames,
    queueMinutes: r1(queueMinutes),
    extraWalkMinutes: r1(plan.extraWalkMinutes),
    peakWaitMin: peak == null ? null : r1(peak),
    expectedSpendCents: Math.round(spendCents),
    maximumLiabilityCents: Math.round(liabilityCents),
    unresolvedPeople: Math.round(unresolved * 10) / 10,
    routedPeople: plan.routedPeople,
    inTransitAfterHorizon: ledger.inTransit,
    ledger,
    peakWaitByVenue,
  };
}

function crewPlan(ctx: Ctx, baseline: Replay): { plan: Plan | null; excluded: string[]; note?: string } {
  const crew = ctx.s.reserveCrew;
  if (!crew || crew.servicePerMin <= 0) return { plan: null, excluded: ['no reserve crew available'] };
  const peakOf = (id: string) => baseline.peakWaitByVenue[id] ?? -1;
  const worstAny = [...ctx.venues].sort((x, y) => peakOf(y.id) - peakOf(x.id))[0];
  let note: string | undefined;
  if (worstAny?.paymentOutage) note = `${worstAny.id} has a payment outage: restore the terminal; crew is not a substitute`;
  const dest = ctx.venues
    .filter((v) => v.status === 'open' && !v.paymentOutage && v.id !== crew.fromVenueId)
    .sort((x, y) => peakOf(y.id) - peakOf(x.id) || (x.id < y.id ? -1 : 1))[0];
  if (!dest) return { plan: null, excluded: ['no open destination without a payment outage'], note };
  const capacity = { ...ctx.baseCapacity };
  const add = crew.servicePerMin * ctx.a.serviceMultiplier;
  const arrive = Math.max(0, ctx.a.crewTravelMin);
  capacity[dest.id] = ctx.baseCapacity[dest.id].map((c, t) => (t > arrive ? c + add : c));
  if (crew.fromVenueId && capacity[crew.fromVenueId]) {
    capacity[crew.fromVenueId] = ctx.baseCapacity[crew.fromVenueId].map((c, t) => (t >= 1 ? Math.max(0, c - add) : c));
  }
  return {
    plan: { arrivals: ctx.baseArrivals, capacity, routedPeople: 0, extraWalkMinutes: 0 },
    excluded: [],
    note: [`crew to ${dest.id}, serving from minute ${arrive + 1}`, note].filter(Boolean).join('; '),
  };
}

/** Ops-facing (Romanian) labels for exclusion reasons */
const venueLabel = (id: string) => VENUE_BY_ID[id]?.shortName || VENUE_BY_ID[id]?.name || id;
const eurLabel = (cents: number) => `€${(cents / 100).toFixed(2).replace('.', ',')}`;
const numLabel = (x: number) => String(x).replace('.', ',');
/** Prefix of the budget exclusion; callers match on it */
export const BUDGET_EXCLUSION_PREFIX = 'răspunderea maximă';

function receivingCapViolations(ctx: Ctx, r: Replay, base: Replay): string[] {
  const out: string[] = [];
  for (const v of ctx.venues) {
    if (v.id === ctx.s.originVenueId) continue;
    const cap = v.receivingCapWaitMin ?? ctx.a.targetWaitMin;
    const p = r.peakWaitByVenue[v.id];
    const b = base.peakWaitByVenue[v.id];
    if (p != null && p > cap && (b == null || p > b + 0.05)) out.push(`aglomerează ${venueLabel(v.id)} peste plafonul de ${cap} min`);
  }
  return out;
}

function evaluateCore(snapshot: PolicySnapshot, a: PolicyAssumptions): Omit<EvaluateResult, 'sensitivity'> {
  const ctx = buildCtx(snapshot, a);
  const cost = (r: Replay) => r.queueMinutes + r.extraWalkMinutes;
  const meets = (r: Replay) => r.peakWaitMin != null && r.peakWaitMin <= a.targetWaitMin;

  const baseline = replayOf(ctx, 'no_action', { arrivals: ctx.baseArrivals, capacity: ctx.baseCapacity, routedPeople: 0, extraWalkMinutes: 0 }, 0, 0);
  const evalOf = (r: Replay, excluded: string[] = [], note?: string): PolicyEvaluation => {
    if (r.unresolvedPeople > baseline.unresolvedPeople + 0.05) excluded.push('lasă mai mulți fani neserviți decât nicio acțiune');
    return {
      policyId: r.policyId,
      replay: r,
      costFanMinutes: r1(cost(r)),
      savedVsBaselineMin: r1(cost(baseline) - cost(r)),
      meetsTarget: meets(r),
      excluded,
      note,
    };
  };

  const policies: PolicyEvaluation[] = [evalOf(baseline)];
  const free = replayOf(ctx, 'capped_directions', routePlan(ctx, a.baseUptake), 0, 0);
  const freeEval = evalOf(free, receivingCapViolations(ctx, free, baseline));
  policies.push(freeEval);

  // Headroom at 100% uptake = most passes that could be claimed (maximum liability)
  const headroomSlots = routePlan(ctx, 1).routedPeople;
  const tierEvals: { tier: OfferTier; ev: PolicyEvaluation }[] = [];
  for (const tier of a.tiers) {
    const uptake = Math.min(1, a.baseUptake + tier.responseMultiplier * Math.max(0, a.responseSlider));
    const plan = routePlan(ctx, uptake);
    const unit = tier.cents + a.groupBonusCentsPerPerson;
    const r = replayOf(ctx, `offer_${tier.cents}`, plan, plan.routedPeople * unit, headroomSlots * unit);
    const excluded = receivingCapViolations(ctx, r, baseline);
    if (r.maximumLiabilityCents > snapshot.budgetRemainingCents) {
      excluded.push(`${BUDGET_EXCLUSION_PREFIX} ${eurLabel(r.maximumLiabilityCents)} depășește bugetul rămas de ${eurLabel(snapshot.budgetRemainingCents)}`);
    }
    const euros = r.expectedSpendCents / 100;
    const extra = cost(free) - cost(r);
    if (euros <= 0) excluded.push('niciun răspuns plătit așteptat (efect zero)');
    else if (extra / euros <= a.minMinutesPerEuro) {
      excluded.push(`economisește ${numLabel(r1(extra / euros))} min-fan per euro față de direcțiile gratuite (minim ${numLabel(a.minMinutesPerEuro)})`);
    }
    const ev = evalOf(r, excluded);
    tierEvals.push({ tier, ev });
    policies.push(ev);
  }

  const crew = crewPlan(ctx, baseline);
  let crewEval: PolicyEvaluation | null = null;
  if (crew.plan) {
    crewEval = evalOf(replayOf(ctx, 'move_crew', crew.plan, 0, 0), crew.excluded, crew.note);
    policies.push(crewEval);
  }

  const exclusions: Partial<Record<PolicyId, string[]>> = {};
  for (const p of policies) if (p.excluded.length) exclusions[p.policyId] = p.excluded;
  if (!crew.plan) exclusions.move_crew = crew.excluded;

  const pick = (ev: PolicyEvaluation, reason: string, unmetDemand = false) => ({
    policyId: ev.policyId,
    replayId: ev.replay.id,
    reason,
    unmetDemand,
  });
  let selected: EvaluateResult['selected'];
  const qualifyingTiers = tierEvals.filter((t) => !t.ev.excluded.length && t.ev.meetsTarget).sort((x, y) => x.tier.cents - y.tier.cents);
  const crewOk = crewEval && !crewEval.excluded.length && crewEval.meetsTarget ? crewEval : null;
  const crewCents = snapshot.reserveCrew?.opportunityCostCents ?? 0;
  if (meets(baseline)) {
    selected = pick(policies[0], `baseline peak ${baseline.peakWaitMin} min fits the ${a.targetWaitMin}-min target`);
  } else if (!freeEval.excluded.length && freeEval.meetsTarget) {
    selected = pick(freeEval, 'free capped directions meet the target');
  } else if (qualifyingTiers.length || crewOk) {
    const tier = qualifyingTiers[0]?.ev;
    if (crewOk && (!tier || crewCents <= tier.replay.expectedSpendCents)) selected = pick(crewOk, 'reserve crew meets the target at the lowest cost');
    else selected = pick(tier!, `least expensive offer tier meeting the target`);
  } else {
    const scored = [freeEval, ...tierEvals.map((t) => t.ev), ...(crewEval ? [crewEval] : [])]
      .filter((p) => !p.excluded.length)
      .map((p) => {
        const euros = (p.replay.expectedSpendCents + (p.policyId === 'move_crew' ? crewCents : 0)) / 100;
        return { p, score: p.savedVsBaselineMin - a.penaltyMinutesPerEuro * euros };
      })
      .sort((x, y) => y.score - x.score);
    if (scored.length && scored[0].score > 0) {
      selected = pick(scored[0].p, 'no policy meets the target; best fan-minutes saved minus euro penalty', true);
    } else {
      selected = pick(policies[0], 'no feasible action helps; unmet demand flagged', true);
    }
  }
  if (baseline.unresolvedPeople > 0) selected.unmetDemand = true;

  return { revision: snapshot.revision, seed: a.seed, horizonMin: a.horizonMin, baseline, policies, selected, exclusions };
}

/** Evaluate every policy on the same demand, select one, and re-run the decision under sensitivity bounds. */
export function evaluate(snapshot: PolicySnapshot, assumptions: Partial<PolicyAssumptions> = {}): EvaluateResult {
  const a: PolicyAssumptions = { ...DEFAULT_POLICY_ASSUMPTIONS, ...assumptions };
  const core = evaluateCore(snapshot, a);
  const caseOf = (over: Partial<PolicyAssumptions>): SensitivityCase => {
    const r = evaluateCore(snapshot, { ...a, ...over });
    return { selected: r.selected.policyId, peakWaitMin: r.policies.find((p) => p.policyId === r.selected.policyId)!.replay.peakWaitMin };
  };
  const zeroUplift = caseOf({ responseSlider: 0 });
  const serviceMinus30 = caseOf({ serviceMultiplier: a.serviceMultiplier * 0.7 });
  const servicePlus30 = caseOf({ serviceMultiplier: a.serviceMultiplier * 1.3 });
  const decisionChanges = [zeroUplift, serviceMinus30, servicePlus30].some((c) => c.selected !== core.selected.policyId);
  return { ...core, sensitivity: { zeroUplift, serviceMinus30, servicePlus30, decisionChanges } };
}

// ---------------------------------------------------------------- adapter from the live world (pure)

/**
 * Build a PolicySnapshot from the current world state. `nowOffsetMin` is minutes since the demo clock
 * origin used by STAGE_SCHEDULE.endOffsetMin; `setDelayMin` delays every set.
 */
export function snapshotFromWorld(
  world: RadarWorldState,
  opts: {
    revision: string;
    originVenueId: string;
    nowOffsetMin: number;
    setDelayMin?: number;
    budgetRemainingCents: number;
    reserveCrew?: ReserveCrew | null;
  },
): PolicySnapshot {
  const venues: ReplayVenueInput[] = [];
  for (const [id, live] of Object.entries(world.venues)) {
    const node = VENUE_BY_ID[id];
    if (!node || node.kind === 'stage') continue;
    venues.push({
      id,
      queue: Math.max(0, Math.round(live.queueLengthEst)),
      serviceRatePerMin: node.serviceRatePerMin * live.serviceEfficiencyEta,
      status: live.opStatus === 'open' ? 'open' : 'paused',
      paymentOutage: live.opStatus === 'paused_pos',
    });
  }
  const sets: ReplayStageSet[] = STAGE_SCHEDULE.map((s) => ({
    stageId: s.stageId,
    endMinute: s.endOffsetMin + (opts.setDelayMin ?? 0) - opts.nowOffsetMin,
    exitCrowd: s.expectedExitCrowd,
    shares: s.spilloverWeights,
  }));
  return {
    revision: opts.revision,
    originVenueId: opts.originVenueId,
    venues,
    sets,
    budgetRemainingCents: opts.budgetRemainingCents,
    reserveCrew: opts.reserveCrew ?? null,
  };
}
