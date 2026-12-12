/**
 * Lightweight agent-based digital twin for Ops what-ifs.
 *
 * ~2,000 fans leave a stage after a set (shifted-Gamma pulse) and head to bars.
 * Three policy branches share one random draw per agent (same seed), so their
 * differences come only from the policy:
 *
 *   NO_ACTION        everyone goes to their preferred bar (most to the Origin bar).
 *   MAP_ONLY         map users see the (1-min stale) shortest displayed wait and all
 *                    pick the same bar -> it spikes ("herding").
 *   CAPPED_VOUCHERS  fans at the Origin bar are offered capped Vouchers split by the
 *                    water-filling allocator; a bar is withdrawn at 9.5 min.
 *
 * Fans balk (walk away) on arrival with the Barclaycard Hill curve: 36% at 9 min.
 * Everything here is a Modelled figure.
 */

import type { WhatIfBranchSummary, WhatIfParams } from './types.js';
import { counterMinOf, VENUE_BY_ID, walkMinBetween } from './nibiru-venues.js';
import { barclaycardWalkAwayProb } from './economics.js';
import {
  CIRCUIT_BREAKER_WAIT_MIN,
  MAX_TARGET_WAIT_MIN,
  waterFill,
  type WaterFillResult,
} from './water-filling.js';

export type TwinPolicy = WhatIfParams['policy'];
export const TWIN_POLICIES: TwinPolicy[] = ['NO_ACTION', 'MAP_ONLY', 'CAPPED_VOUCHERS'];

export const TWIN_ORIGIN_ID = 'bar-nord';
export const TWIN_BAR_IDS = ['bar-nord', 'sunset-bar', 'beer-garden', 'motans-bar'] as const;
const TARGET_IDS = ['sunset-bar', 'beer-garden', 'motans-bar'];

/** Base preference after the Arena headliner (renormalised STAGE_SCHEDULE spillover over bars) */
const BASE_PREF = [0.877, 0.055, 0.041, 0.027];

export interface TwinParams {
  agents?: number; // default 2000
  horizonMin?: number; // default 15
  stepSec?: number; // default 10
  seed?: number;
  setDelayMin?: number;
  ambientTempC?: number;
  brokenVenueId?: string | null;
  /** Minutes since the set ended at t=0 (0 = set ends now). Negative = set ends later. */
  minutesSinceSetEnd?: number;
  /** Starting queue (persons) per bar id */
  initialQueues?: Partial<Record<string, number>>;
  /** Voucher budget for the CAPPED branch (slots); default 220 */
  voucherSlots?: number;
  /** Override allocator caps for CAPPED (venueId -> cap); otherwise water-fill is run */
  capPlan?: Record<string, number>;
  /** Background arrivals per bar per minute (not part of the stage pulse) */
  baselineArrivalsPerMin?: Partial<Record<string, number>>;
  /** Share of crowd heading to a bar at all (default 0.5) */
  barGoerShare?: number;
  aovEur?: number;
  allInCpaEur?: number;
}

export interface TwinBranchResult {
  summary: WhatIfBranchSummary;
  /** Wait per bar per sim-minute (index = minute 0..horizon) */
  waitSeries: Record<string, number[]>;
  /** Queue length (persons) per bar per sim-minute (index = minute 0..horizon) */
  queueSeries: Record<string, number[]>;
  /** Max wait across all 4 bars per minute */
  worstSeries: number[];
}

export interface TwinRunResult {
  branches: Record<TwinPolicy, TwinBranchResult>;
  plan: WaterFillResult | null;
  elapsedMs: number;
  agents: number;
  seed: number;
  modeled: true;
}

/** mulberry32: tiny deterministic PRNG */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Gamma(k=2, θ) sample = sum of two exponentials */
function gamma2(rand: () => number, theta: number): number {
  return -theta * (Math.log(1 - rand()) + Math.log(1 - rand()));
}

interface SharedDraws {
  n: number;
  decideAtSec: Float32Array; // when the agent reaches the bar decision point
  prefBar: Uint8Array; // preferred bar index 0..3
  uMap: Float32Array;
  uVoucher: Float32Array;
  uBalk: Float32Array;
  goesToBar: Uint8Array;
}

function drawShared(p: Required<Pick<TwinParams, 'agents' | 'seed' | 'setDelayMin' | 'minutesSinceSetEnd' | 'barGoerShare' | 'ambientTempC'>>): SharedDraws {
  const rand = mulberry32(p.seed);
  const n = p.agents;
  const decideAtSec = new Float32Array(n);
  const prefBar = new Uint8Array(n);
  const uMap = new Float32Array(n);
  const uVoucher = new Float32Array(n);
  const uBalk = new Float32Array(n);
  const goesToBar = new Uint8Array(n);
  // heat raises bar demand: +2.5% per °C above 28, capped
  const heatMult = Math.min(1.35, Math.max(0.85, 1 + 0.025 * (p.ambientTempC - 28)));
  const share = Math.min(0.95, p.barGoerShare * heatMult);
  const setEndSec = (p.setDelayMin - p.minutesSinceSetEnd) * 60;
  const walkFromArena = walkMinBetween('nibiru-arena', TWIN_ORIGIN_ID) * 60;
  for (let i = 0; i < n; i++) {
    decideAtSec[i] = setEndSec + walkFromArena * (0.7 + 0.6 * rand()) + gamma2(rand, 3) * 60;
    const u = rand();
    let acc = 0;
    let b = 0;
    for (; b < 3; b++) {
      acc += BASE_PREF[b];
      if (u < acc) break;
    }
    prefBar[i] = b;
    uMap[i] = rand();
    uVoucher[i] = rand();
    uBalk[i] = rand();
    goesToBar[i] = rand() < share ? 1 : 0;
    // fans who reached the bars before t=0 are already inside `initialQueues`
    if (decideAtSec[i] < 0) goesToBar[i] = 0;
  }
  return { n, decideAtSec, prefBar, uMap, uVoucher, uBalk, goesToBar };
}

const MAP_USER_SHARE = 0.55;
const VOUCHER_UPTAKE = 0.6;
const VOUCHER_OFFER_WAIT_MIN = 5;
const DISPLAY_REFRESH_SEC = 90; // map tiles + push latency
/** Share of the eligible Origin queue that reacts to each display refresh */
const QUEUE_DEFECT_SHARE = 0.35;
/** A map that says "2 min over there" pulls most map users out of a 13-min line at once */
const MAP_QUEUE_DEFECT_SHARE = 0.9;

function runBranch(
  policy: TwinPolicy,
  d: SharedDraws,
  opts: {
    horizonSec: number;
    stepSec: number;
    mu: Float64Array;
    q0: Float64Array;
    caps: number[]; // per bar idx (0 = origin unused)
    baseline: Float64Array; // arrivals/min per bar
    counter: Float64Array; // minutes at the counter per bar (added to displayed waits)
    aov: number;
    cpa: number;
  },
): TwinBranchResult {
  const B = TWIN_BAR_IDS.length;
  const q = Float64Array.from(opts.q0);
  const carry = new Float64Array(B);
  const shown = new Float64Array(B); // displayed (stale) waits
  const claimed = new Int32Array(B);
  const withdrawn = new Uint8Array(B);
  // agent dynamic state: 0 pending, 1 walking, 2 queued/served/balked (done)
  const stage = new Uint8Array(d.n);
  const arriveAt = new Float32Array(d.n);
  const dest = new Uint8Array(d.n);
  const isVoucher = new Uint8Array(d.n);
  // walking minutes origin -> bar j
  const walkSec = TWIN_BAR_IDS.map((id) => walkMinBetween(TWIN_ORIGIN_ID, id) * 60);
  // per-bar FIFO counters for voucher redemptions: count served voucher agents
  const voucherQueued = new Float64Array(B);
  let redemptions = 0;
  let served = 0;
  let balked = 0;
  const waitSeries: number[][] = TWIN_BAR_IDS.map(() => []);
  const queueSeries: number[][] = TWIN_BAR_IDS.map(() => []);
  const worstSeries: number[] = [];
  let originPeak = 0;
  let targetMax = 0;
  // fans already queued at the Origin who leave for another bar (mass, deterministic)
  const transfers: Array<{ j: number; at: number; n: number; voucher: boolean }> = [];

  // line wait (drives walk-aways) and displayed wait = line + time at the counter
  const waitOf = (j: number) => q[j] / Math.max(0.05, opts.mu[j]);
  const dispOf = (j: number) => waitOf(j) + opts.counter[j];
  for (let j = 0; j < B; j++) shown[j] = dispOf(j);

  const record = () => {
    let worst = 0;
    for (let j = 0; j < B; j++) {
      const w = round1(dispOf(j));
      waitSeries[j].push(w);
      queueSeries[j].push(round1(q[j]));
      if (w > worst) worst = w;
    }
    worstSeries.push(worst);
  };
  record();

  const steps = Math.round(opts.horizonSec / opts.stepSec);
  const dt = opts.stepSec;
  for (let s = 1; s <= steps; s++) {
    const t = s * dt;
    const refresh = t % DISPLAY_REFRESH_SEC < dt;
    if (refresh) {
      for (let j = 0; j < B; j++) shown[j] = dispOf(j);
    }
    // circuit breaker on live (not displayed) waits
    if (policy === 'CAPPED_VOUCHERS') {
      for (let j = 1; j < B; j++) if (dispOf(j) >= CIRCUIT_BREAKER_WAIT_MIN) withdrawn[j] = 1;
    }

    // 0. the Origin queue reacts to what the map / Vouchers show
    if (refresh && q[0] >= 1) {
      if (policy === 'MAP_ONLY') {
        // everyone sees the same "shortest" bar -> they all go there
        let best = 1;
        for (let k = 2; k < B; k++) if (shown[k] < shown[best]) best = k;
        if (shown[best] + 3 < shown[0]) {
          const n = q[0] * MAP_USER_SHARE * MAP_QUEUE_DEFECT_SHARE;
          q[0] -= n;
          transfers.push({ j: best, at: t + walkSec[best], n, voucher: false });
        }
      } else if (policy === 'CAPPED_VOUCHERS' && shown[0] >= VOUCHER_OFFER_WAIT_MIN) {
        const want = q[0] * VOUCHER_UPTAKE * QUEUE_DEFECT_SHARE;
        let totalRem = 0;
        for (let k = 1; k < B; k++) if (!withdrawn[k]) totalRem += Math.max(0, opts.caps[k] - claimed[k]);
        if (totalRem > 0) {
          for (let k = 1; k < B; k++) {
            if (withdrawn[k]) continue;
            const rem = Math.max(0, opts.caps[k] - claimed[k]);
            const n = Math.min(rem, Math.floor((want * rem) / totalRem));
            if (n <= 0) continue;
            claimed[k] += n;
            q[0] -= n;
            transfers.push({ j: k, at: t + walkSec[k], n, voucher: true });
          }
        }
      }
    }

    // 1. decisions
    for (let i = 0; i < d.n; i++) {
      if (stage[i] !== 0 || !d.goesToBar[i] || d.decideAtSec[i] > t) continue;
      let j = d.prefBar[i];
      let voucher = 0;
      if (policy === 'MAP_ONLY' && d.uMap[i] < MAP_USER_SHARE) {
        let best = 0;
        for (let k = 1; k < B; k++) if (shown[k] < shown[best]) best = k;
        j = best;
      } else if (
        policy === 'CAPPED_VOUCHERS' &&
        j === 0 &&
        shown[0] >= VOUCHER_OFFER_WAIT_MIN &&
        d.uVoucher[i] < VOUCHER_UPTAKE
      ) {
        // pick the open target with the most remaining cap share
        let best = -1;
        let bestRem = 0;
        for (let k = 1; k < B; k++) {
          if (withdrawn[k]) continue;
          const rem = opts.caps[k] - claimed[k];
          if (rem <= 0) continue;
          const frac = rem / Math.max(1, opts.caps[k]);
          if (best < 0 || frac > bestRem) {
            best = k;
            bestRem = frac;
          }
        }
        if (best > 0) {
          j = best;
          voucher = 1;
          claimed[best]++;
        }
      }
      dest[i] = j;
      isVoucher[i] = voucher;
      arriveAt[i] = t + (j === 0 ? 0 : walkSec[j]);
      stage[i] = 1;
    }

    // 2. arrivals (balk check on live wait)
    for (let i = 0; i < d.n; i++) {
      if (stage[i] !== 1 || arriveAt[i] > t) continue;
      const j = dest[i];
      const w = waitOf(j);
      // voucher holders tolerate a little more (they hold a discount)
      const pBalk = barclaycardWalkAwayProb(w) * (isVoucher[i] ? 0.6 : 1);
      if (d.uBalk[i] < pBalk) {
        balked++;
        stage[i] = 2;
        continue;
      }
      q[j] += 1;
      if (isVoucher[i]) voucherQueued[j] += 1;
      stage[i] = 2;
    }

    // 2a. Origin-queue movers arriving at their new bar
    for (let x = transfers.length - 1; x >= 0; x--) {
      const tr = transfers[x];
      if (tr.at > t) continue;
      const keep = 1 - barclaycardWalkAwayProb(waitOf(tr.j)) * (tr.voucher ? 0.6 : 1);
      q[tr.j] += tr.n * keep;
      if (tr.voucher) voucherQueued[tr.j] += tr.n * keep;
      balked += tr.n * (1 - keep);
      transfers.splice(x, 1);
    }

    // 2b. background arrivals (fractional, balk-thinned)
    for (let j = 0; j < B; j++) {
      if (opts.baseline[j] <= 0) continue;
      const add = opts.baseline[j] * (dt / 60);
      const keep = 1 - barclaycardWalkAwayProb(waitOf(j));
      q[j] += add * keep;
      balked += add * (1 - keep);
    }

    // 3. service
    for (let j = 0; j < B; j++) {
      const cap = opts.mu[j] * (dt / 60) + carry[j];
      const n = Math.min(q[j], Math.floor(cap));
      carry[j] = cap - Math.floor(cap);
      if (carry[j] > 1) carry[j] = 1;
      if (n > 0 && q[j] > 0) {
        // proportional share of served that were voucher holders
        const vShare = voucherQueued[j] / q[j];
        const vServed = n * vShare;
        voucherQueued[j] = Math.max(0, voucherQueued[j] - vServed);
        redemptions += vServed;
        q[j] -= n;
        served += n;
      }
    }

    if (t % 60 < dt) record();
    const ow = dispOf(0);
    if (ow > originPeak) originPeak = ow;
    for (let j = 1; j < B; j++) if (dispOf(j) > targetMax) targetMax = dispOf(j);
  }

  const redeemed = Math.round(redemptions);
  const directGmv = redeemed * opts.aov;
  // Net incremental: voucher fans would otherwise have queued (and partly balked) at the Origin
  const originEnd = dispOf(0);
  const net = directGmv * Math.min(0.85, Math.max(0.35, barclaycardWalkAwayProb(originPeak) + 0.35));
  const spend = redeemed * opts.cpa;
  const waitsByVenue: Record<string, number> = {};
  TWIN_BAR_IDS.forEach((id, j) => (waitsByVenue[id] = round1(dispOf(j))));

  return {
    summary: {
      policy,
      originPeakWaitMin: round1(originPeak),
      originEndWaitMin: round1(originEnd),
      targetMaxWaitMin: round1(targetMax),
      herdingOccurred: targetMax > MAX_TARGET_WAIT_MIN,
      redemptions: redeemed,
      directVerifiedGmvEur: round2(directGmv),
      netIncrementalGmvEur: round2(policy === 'CAPPED_VOUCHERS' ? net : 0),
      sponsorSpendEur: round2(spend),
      directRoas: spend > 0 ? round2(directGmv / spend) : 0,
      netRoas: spend > 0 ? round2(net / spend) : 0,
      lostGmvEur: round2(Math.round(balked) * opts.aov),
      waitsByVenue,
    },
    waitSeries: Object.fromEntries(TWIN_BAR_IDS.map((id, j) => [id, waitSeries[j]])),
    queueSeries: Object.fromEntries(TWIN_BAR_IDS.map((id, j) => [id, queueSeries[j]])),
    worstSeries,
  };
}

export function runDigitalTwin(params: TwinParams = {}): TwinRunResult {
  const t0 = performance.now();
  const p = {
    agents: params.agents ?? 2000,
    horizonMin: params.horizonMin ?? 15,
    stepSec: params.stepSec ?? 10,
    seed: params.seed ?? 20260712,
    setDelayMin: params.setDelayMin ?? 0,
    ambientTempC: params.ambientTempC ?? 27,
    brokenVenueId: params.brokenVenueId ?? null,
    minutesSinceSetEnd: params.minutesSinceSetEnd ?? 0,
    barGoerShare: params.barGoerShare ?? 0.5,
    voucherSlots: params.voucherSlots ?? 220,
    aovEur: params.aovEur ?? 12,
    allInCpaEur: params.allInCpaEur ?? 2,
  };

  const B = TWIN_BAR_IDS.length;
  const mu = new Float64Array(B);
  const q0 = new Float64Array(B);
  const baseline = new Float64Array(B);
  const counter = new Float64Array(B);
  TWIN_BAR_IDS.forEach((id, j) => {
    counter[j] = counterMinOf(VENUE_BY_ID[id]);
    baseline[j] = Math.max(0, params.baselineArrivalsPerMin?.[id] ?? 0);
    const node = VENUE_BY_ID[id];
    mu[j] = (node?.serviceRatePerMin ?? 10) * (id === p.brokenVenueId ? 0.08 : 1);
    q0[j] = Math.max(0, params.initialQueues?.[id] ?? 0);
  });

  let plan: WaterFillResult | null = null;
  const caps = new Array(B).fill(0) as number[];
  if (params.capPlan) {
    TWIN_BAR_IDS.forEach((id, j) => (caps[j] = j === 0 ? 0 : Math.max(0, params.capPlan?.[id] ?? 0)));
  } else {
    plan = waterFill({
      excessFans: p.voucherSlots,
      targets: TARGET_IDS.map((id) => {
        const j = TWIN_BAR_IDS.indexOf(id as (typeof TWIN_BAR_IDS)[number]);
        return {
          venueId: id,
          waitMin: q0[j] / Math.max(0.05, mu[j]) + counter[j],
          serviceRatePerMin: mu[j],
          open: id !== p.brokenVenueId,
        };
      }),
    });
    for (const a of plan.allocations) {
      const j = TWIN_BAR_IDS.indexOf(a.venueId as (typeof TWIN_BAR_IDS)[number]);
      if (j > 0) caps[j] = a.cap;
    }
  }

  const draws = drawShared(p);
  const opts = {
    horizonSec: p.horizonMin * 60,
    stepSec: p.stepSec,
    mu,
    q0,
    caps,
    baseline,
    counter,
    aov: p.aovEur,
    cpa: p.allInCpaEur,
  };
  const branches = {} as Record<TwinPolicy, TwinBranchResult>;
  for (const pol of TWIN_POLICIES) branches[pol] = runBranch(pol, draws, opts);

  return {
    branches,
    plan,
    elapsedMs: round2(performance.now() - t0),
    agents: p.agents,
    seed: p.seed,
    modeled: true,
  };
}

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}
function round2(x: number): number {
  return Math.round(x * 100) / 100;
}
