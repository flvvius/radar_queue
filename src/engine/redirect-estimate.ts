/**
 * Net minutes a fan saves by going to a Target bar instead of staying with the Origin bar.
 *
 * Both options start from the fan's actual position:
 *   stay   = walk(start, origin) + forecast total wait at the origin on arrival
 *   switch = walk(start, target) + forecast total wait at the target on arrival
 *   net    = stay - switch   (unrounded)
 *
 * Forecasts come from the trip planner's live model, which projects the queue to the arrival
 * minute (velocity + the 15-minute twin, the capped twin when a Campaign covers the bar, so
 * redirected fans count). Each walk is counted once, from the same start.
 *
 * One result drives ranking, redirect eligibility and the displayed savings. Compare before
 * rounding; a nonpositive or unsupported result never claims savings.
 */
import type { VenueLiveState, VenueNode, VoucherCampaign } from './types';
import { walkSecBetween } from './nibiru-venues';
import { buildLiveLineWaitModel } from './trip-planner';

/** The existing rule: a redirect must save at least this many minutes. */
export const MIN_REDIRECT_BENEFIT_MIN = 3;

export interface NetMinutesInput {
  /** Walk from the fan's position to the Origin bar (0 when standing there). */
  stayWalkMin: number;
  /** Forecast total wait (line + counter) at the Origin bar for a fan arriving at `t` minutes. */
  stayWaitAt: (t: number) => number;
  /** Walk from the same position to the Target bar. */
  switchWalkMin: number;
  switchWaitAt: (t: number) => number;
  minBenefitMin?: number;
}

export interface RedirectEstimate {
  /** False when a forecast is missing or not a number: say nothing about savings. */
  supported: boolean;
  /** Minutes until service when staying, unrounded. */
  stayMin: number;
  /** Minutes until service when switching, unrounded. */
  switchMin: number;
  /** stayMin - switchMin, unrounded. Use for ranking. */
  netMin: number;
  /** Forecast wait at the Target bar on arrival, unrounded. */
  targetWaitOnArrivalMin: number;
  /** Supported and netMin >= the minimum benefit (compared before rounding). */
  eligible: boolean;
  /** Whole minutes to show as "Câștigi N min", or null when no claim may be made. */
  displayMin: number | null;
}

const UNSUPPORTED: RedirectEstimate = {
  supported: false,
  stayMin: Number.NaN,
  switchMin: Number.NaN,
  netMin: Number.NaN,
  targetWaitOnArrivalMin: Number.NaN,
  eligible: false,
  displayMin: null,
};

const finiteNonNeg = (n: number) => Number.isFinite(n) && n >= 0;

export function netRedirectMinutes(input: NetMinutesInput): RedirectEstimate {
  const { stayWalkMin, switchWalkMin } = input;
  if (!finiteNonNeg(stayWalkMin) || !finiteNonNeg(switchWalkMin)) return UNSUPPORTED;
  const stayWait = input.stayWaitAt(stayWalkMin);
  const switchWait = input.switchWaitAt(switchWalkMin);
  if (!finiteNonNeg(stayWait) || !finiteNonNeg(switchWait)) return UNSUPPORTED;
  const stayMin = stayWalkMin + stayWait;
  const switchMin = switchWalkMin + switchWait;
  const netMin = stayMin - switchMin;
  const eligible = netMin >= (input.minBenefitMin ?? MIN_REDIRECT_BENEFIT_MIN);
  const shown = Math.round(netMin);
  return {
    supported: true,
    stayMin,
    switchMin,
    netMin,
    targetWaitOnArrivalMin: switchWait,
    eligible,
    displayMin: eligible && shown > 0 ? shown : null,
  };
}

function hasForecast(st: VenueLiveState | undefined): st is VenueLiveState {
  if (!st) return false;
  return (
    (typeof st.waitMin === 'number' && Number.isFinite(st.waitMin) && st.waitMin >= 0) ||
    (typeof st.effectiveWaitMin === 'number' && Number.isFinite(st.effectiveWaitMin))
  );
}

/** Forecast total wait (line + counter) on arrival, from the trip planner's live model. */
export function totalWaitAtFn(
  venue: VenueNode,
  state: VenueLiveState,
  activeCampaign?: VoucherCampaign | null,
): (t: number) => number {
  const model = buildLiveLineWaitModel(venue, state, activeCampaign);
  return (t) => model.pickupMin + model.forecastLineWaitAt(t);
}

export interface EstimateRedirectParams {
  /** Where the fan is now (a venue id). */
  startId: string;
  origin: VenueNode;
  originState: VenueLiveState | undefined;
  target: VenueNode;
  targetState: VenueLiveState | undefined;
  activeCampaign?: VoucherCampaign | null;
  /** Optional canonical walk start -> target (e.g. the server's Allocation walk from the Origin bar). */
  switchWalkMinOverride?: number;
  minBenefitMin?: number;
}

/** Net estimate from live venue states, using routed walks from the fan's actual position. */
export function estimateRedirect(p: EstimateRedirectParams): RedirectEstimate {
  if (!hasForecast(p.originState) || !hasForecast(p.targetState)) return UNSUPPORTED;
  const walk = (to: string) => walkSecBetween(p.startId, to) / 60;
  return netRedirectMinutes({
    stayWalkMin: walk(p.origin.id),
    stayWaitAt: totalWaitAtFn(p.origin, p.originState, p.activeCampaign),
    switchWalkMin: p.switchWalkMinOverride ?? walk(p.target.id),
    switchWaitAt: totalWaitAtFn(p.target, p.targetState, p.activeCampaign),
    minBenefitMin: p.minBenefitMin,
  });
}
