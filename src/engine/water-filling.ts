/**
 * Anti-herding allocator ("water-filling") for a Campaign.
 *
 * Each open Target bar i with current wait w_i and service rate μ_i can absorb
 *   n_i(L) = clamp((L − w_i) · μ_i · ABSORB, 0, shareCap)
 * Voucher holders before its projected wait reaches level L. We bisect L in
 * [min w_i, MAX_TARGET_WAIT] until Σ n_i(L) equals the fans we want to move
 * (bounded by the sponsor budget). Nobody is sent to a bar beyond the 9-minute
 * level, no single bar gets > 70% when 2+ are open, Caps are integers
 * (largest-remainder rounding) and the result is fully deterministic.
 *
 * ABSORB = 1.5 encodes the 15-minute Claim window: claims trickle in, so a bar
 * keeps serving while its Allocation fills; 1 extra fan raises its wait by
 * 1 / (1.5·μ) minutes rather than 1/μ. Modelled figure.
 */

export const MAX_TARGET_WAIT_MIN = 9;
export const CIRCUIT_BREAKER_WAIT_MIN = 9.5;
export const MAX_SINGLE_TARGET_SHARE = 0.7;
export const ABSORB_FACTOR = 1.5;

export interface WaterFillTarget {
  venueId: string;
  waitMin: number;
  serviceRatePerMin: number;
  open: boolean;
  /** Venue category (VenueNode.kind); must equal `originCategory` when that is set */
  category?: string;
  /** Optional per-bar hard limit (e.g. physical capacity) */
  maxSlots?: number;
}

export interface WaterFillInput {
  /** Excess fans at the Origin bar we would like to move */
  excessFans: number;
  targets: WaterFillTarget[];
  /** Origin venue category: only same-category targets get fans (food → food, drinks → drinks) */
  originCategory?: string;
  /** Sponsor budget ceiling (EUR) and all-in cost per slot (discount cap + media fee) */
  budgetEur?: number;
  costPerSlotEur?: number;
  maxTargetWaitMin?: number;
  maxShare?: number;
}

export interface WaterFillAllocation {
  venueId: string;
  cap: number;
  expectedWaitBeforeMin: number;
  expectedWaitAfterMin: number;
  share: number;
}

export interface WaterFillResult {
  waterLevelMin: number;
  totalCap: number;
  requested: number;
  budgetLimited: boolean;
  unallocated: number;
  allocations: WaterFillAllocation[];
  iterations: number;
}

function absorbAt(t: WaterFillTarget, L: number, shareCap: number): number {
  const raw = (L - t.waitMin) * t.serviceRatePerMin * ABSORB_FACTOR;
  const lim = Math.min(shareCap, t.maxSlots ?? Infinity);
  return raw <= 0 ? 0 : raw > lim ? lim : raw;
}

export function waterFill(input: WaterFillInput): WaterFillResult {
  const maxWait = input.maxTargetWaitMin ?? MAX_TARGET_WAIT_MIN;
  const maxShare = input.maxShare ?? MAX_SINGLE_TARGET_SHARE;
  const eligible = input.targets
    .filter((t) => t.open && t.serviceRatePerMin > 0 && t.waitMin < maxWait)
    .filter((t) => input.originCategory === undefined || t.category === input.originCategory)
    .slice()
    .sort((a, b) => (a.venueId < b.venueId ? -1 : 1));

  let requested = Math.max(0, Math.floor(input.excessFans));
  let budgetLimited = false;
  if (input.budgetEur !== undefined && input.costPerSlotEur && input.costPerSlotEur > 0) {
    const byBudget = Math.floor(input.budgetEur / input.costPerSlotEur + 1e-9);
    if (byBudget < requested) {
      requested = byBudget;
      budgetLimited = true;
    }
  }

  if (eligible.length === 0 || requested === 0) {
    return {
      waterLevelMin: 0,
      totalCap: 0,
      requested,
      budgetLimited,
      unallocated: requested,
      allocations: [],
      iterations: 0,
    };
  }

  // at least one per bar: floor(0.7 × 1) = 0 would leave a single fan with nowhere to go
  const shareCap = eligible.length >= 2 ? Math.max(1, Math.floor(maxShare * requested)) : Infinity;
  const total = (L: number) => {
    let s = 0;
    for (const t of eligible) s += absorbAt(t, L, shareCap);
    return s;
  };

  let lo = Math.min(...eligible.map((t) => t.waitMin));
  let hi = maxWait;
  let iterations = 0;
  if (total(hi) <= requested) {
    lo = hi;
  } else {
    for (; iterations < 50 && hi - lo > 1e-4; iterations++) {
      const mid = (lo + hi) / 2;
      if (total(mid) < requested) lo = mid;
      else hi = mid;
    }
    lo = hi;
  }
  const L = lo;

  // Fractional -> integer caps via largest remainder, never exceeding each bar's ceiling at L=maxWait
  const fr = eligible.map((t) => absorbAt(t, L, shareCap));
  const ceilings = eligible.map((t) => Math.floor(absorbAt(t, maxWait, shareCap) + 1e-9));
  const caps = fr.map((x, i) => Math.min(Math.floor(x + 1e-9), ceilings[i]));
  const target = Math.min(requested, Math.round(fr.reduce((a, b) => a + b, 0)));
  let assigned = caps.reduce((a, b) => a + b, 0);
  const order = fr
    .map((x, i) => ({ i, rem: x - Math.floor(x + 1e-9) }))
    .sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (let pass = 0; pass < 3 && assigned < target; pass++) {
    for (const { i } of order) {
      if (assigned >= target) break;
      if (caps[i] < ceilings[i]) {
        caps[i]++;
        assigned++;
      }
    }
  }

  const totalCap = assigned;
  const allocations: WaterFillAllocation[] = eligible
    .map((t, i) => ({
      venueId: t.venueId,
      cap: caps[i],
      expectedWaitBeforeMin: round1(t.waitMin),
      expectedWaitAfterMin: round1(t.waitMin + caps[i] / (t.serviceRatePerMin * ABSORB_FACTOR)),
      share: totalCap > 0 ? round2(caps[i] / totalCap) : 0,
    }))
    .filter((a) => a.cap > 0)
    .sort((a, b) => b.cap - a.cap);

  return {
    waterLevelMin: round1(L),
    totalCap,
    requested,
    budgetLimited,
    unallocated: Math.max(0, requested - totalCap),
    allocations,
    iterations,
  };
}

/** True when a Target bar must be withdrawn from the Campaign right now */
export function circuitBreakerTripped(waitMin: number): boolean {
  return waitMin >= CIRCUIT_BREAKER_WAIT_MIN;
}

// ------------------------------------------------------------------
// Closed-loop discount stepper: −10% → −15% (→ −20%) and back
// ------------------------------------------------------------------

export const DISCOUNT_STEPS_PCT = [10, 15, 20] as const;

export interface DiscountStepperState {
  tier: 0 | 1 | 2;
  lowTicks: number;
  highTicks: number;
}

export function createDiscountStepper(): DiscountStepperState {
  return { tier: 0, lowTicks: 0, highTicks: 0 };
}

/**
 * Step once per control tick. `claimPace` and `neededPace` are Claims/min.
 * Up one tier when pace < 65% of needed for 2 consecutive ticks, down one when > 125% for 2.
 * `maxTier` defaults to 1 (−15%), the sponsor-approved ceiling for the demo.
 */
export function stepDiscount(
  st: DiscountStepperState,
  claimPace: number,
  neededPace: number,
  maxTier: 0 | 1 | 2 = 1,
): DiscountStepperState {
  const ratio = neededPace > 0 ? claimPace / neededPace : 1;
  const next: DiscountStepperState = { ...st };
  next.lowTicks = ratio < 0.65 ? st.lowTicks + 1 : 0;
  next.highTicks = ratio > 1.25 ? st.highTicks + 1 : 0;
  if (next.lowTicks >= 2 && next.tier < maxTier) {
    next.tier = (next.tier + 1) as 0 | 1 | 2;
    next.lowTicks = 0;
  } else if (next.highTicks >= 2 && next.tier > 0) {
    next.tier = (next.tier - 1) as 0 | 1 | 2;
    next.highTicks = 0;
  }
  return next;
}

export function discountPctForTier(tier: 0 | 1 | 2): number {
  return DISCOUNT_STEPS_PCT[tier];
}

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}
function round2(x: number): number {
  return Math.round(x * 100) / 100;
}
