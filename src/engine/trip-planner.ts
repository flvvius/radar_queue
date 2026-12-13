/**
 * Shared fan trip solver for "One More Song" and "Don't Miss the Show".
 *
 * Pure TypeScript module (no DOM, React, storage or wall-clock reads).
 *
 * Timing model (IMPLEMENTATION_PLAN.md — Fan decisions):
 *   arrival   = depart + walk(currentZone, venue)
 *   service   = first forecast service time for a fan arriving at `arrival`
 *   back      = service + pickupDuration + walk(venue, nextStage)
 *   feasible  = back + safetyBuffer <= nextSetStart
 *
 * Invariants:
 *  - Compare unrounded times; round only for display.
 *  - Enforce FIFO within the same queue: waiting longer at the stage can replace
 *    time in line, never move the same fan ahead of their earlier arrival
 *    (serviceDelayed >= serviceNow).
 *  - Avoid double-counting counter time: live VenueLiveState waits already include
 *    `counterMinOf(venue)`, so we strip counter time once to recover pure line wait
 *    before adding `pickupDuration`.
 */

import type { VenueLiveState, VenueNode, VoucherCampaign } from './types.js';
import {
  NIBIRU_VENUES,
  STAGE_SCHEDULE,
  VENUE_BY_ID,
  counterMinOf,
  walkMetersBetween,
  walkSecBetween,
} from './nibiru-venues.js';

/** Default labeled assumption when the live song length is unknown (minutes). */
export const DEFAULT_SONG_DURATION_MIN = 4;
export const DEFAULT_SAFETY_BUFFER_MIN = 2;
export const DEFAULT_DEADLINE_MIN = 20;

export type TripRecommendation = 'stay' | 'leave_now' | 'skip';

export interface TripOption {
  /** Minutes from now when the fan leaves their current zone (0 or songDurationMin). */
  departMin: number;
  /** Unrounded arrival time at the venue (minutes from now). */
  arrivalMin: number;
  /** Unrounded pure queue line wait at arrival (FIFO-enforced, excludes counter/pickup). */
  queueWaitMin: number;
  /** Unrounded time when queue service begins (arrivalMin + queueWaitMin, FIFO-enforced). */
  serviceMin: number;
  /** Unrounded counter / collection time after queue service (0 if already included in service). */
  pickupMin: number;
  /** Unrounded time when the fan returns to nextStage (minutes from now). */
  backMin: number;
  /** Elapsed time from departure until back at nextStage (backMin - departMin). */
  activeTripMin: number;
  /** Remaining margin after safetyBuffer: nextSetInMin - (backMin + safetyBufferMin). */
  slackMin: number;
  /** Minimum countdown needed to fit with safetyBuffer (backMin + safetyBufferMin). */
  requiredMin: number;
  /** Exact unrounded feasibility check: backMin + safetyBufferMin <= nextSetInMin. */
  feasible: boolean;
}

export interface TripSolverInput {
  /** Unrounded walk time from current zone to venue (minutes). */
  walkToVenueMin: number;
  /** Unrounded walk time from venue to selected next stage (minutes). */
  walkToNextStageMin: number;
  /** Counter / pickup duration after reaching service (minutes). */
  pickupDurationMin: number;
  /**
   * Set true if `forecastLineWaitAt` already includes counter/collection time,
   * so pickupDurationMin is not counted a second time.
   */
  serviceIncludesPickup?: boolean;
  /** Remaining minutes until the next set / chosen deadline. */
  nextSetInMin: number;
  /** Safety buffer before set start (minutes). */
  safetyBufferMin: number;
  /** Song duration before delayed departure (defaults to 4 min assumption). */
  songDurationMin?: number;
  /** True when songDurationMin is an assumed value rather than a known track duration. */
  songDurationAssumed?: boolean;
  /** Whether the venue is currently open and able to serve. */
  available?: boolean;
  /** Reason if unavailable. */
  unavailableReason?: 'paused' | 'outage' | 'no_data';
  /** Forecast pure line wait (minutes) for a fan arriving at `arrivalMin` minutes from now. */
  forecastLineWaitAt: (arrivalMin: number) => number;
}

export interface TripDecision {
  recommendation: TripRecommendation;
  available: boolean;
  unavailableReason?: 'paused' | 'outage' | 'no_data';
  walkToVenueMin: number;
  walkToNextStageMin: number;
  roundTripWalkMin: number;
  pickupMin: number;
  safetyBufferMin: number;
  nextSetInMin: number;
  songDurationMin: number;
  songDurationAssumed: boolean;
  now: TripOption;
  delayed: TripOption;
  /** Queue wait saved by staying one more song (now.queueWaitMin - delayed.queueWaitMin). */
  queueSavedMin: number;
  /** True when the raw delayed forecast tried to overtake the earlier departure and FIFO clamped it. */
  fifoClamped: boolean;
  /** The recommended option (delayed when recommendation === 'stay', otherwise now). */
  recommendedOption: TripOption;
}

export interface VenueTripPlan extends TripDecision {
  venue: VenueNode;
  liveState: VenueLiveState | undefined;
  fromZoneId: string;
  nextStageId: string;
  walkToVenueMeters: number;
  walkToNextStageMeters: number;
  effectiveServiceRatePerMin: number;
  isOfflineEstimate: boolean;
}

export interface StageSetSlot {
  id: string;
  stageId: string;
  stageName: string;
  label: string;
  clock: string;
  /** True for the demo timetable; false/absent only for a lineup the organiser confirmed. */
  demo?: boolean;
}

const stageShort = (id: string, fallback: string) => VENUE_BY_ID[id]?.shortName ?? fallback;

/**
 * Bundled demo timetable (22:55 festival clock), the same rows the server seeds into
 * `stage_sets`. Used offline, before the first fetch and when the server list is empty.
 * IDs are stable: saved favourites ("Programul meu") refer to them.
 */
export const STAGE_SET_SLOTS: StageSetSlot[] = [
  { id: 'arena-2315', stageId: 'nibiru-arena', stageName: stageShort('nibiru-arena', 'Nibiru Arena'), label: 'Set următor · Arena', clock: '23:15', demo: true },
  { id: 'arena-2320', stageId: 'nibiru-arena', stageName: stageShort('nibiru-arena', 'Nibiru Arena'), label: 'Bis / Headliner · Arena', clock: '23:20', demo: true },
  { id: 'center-2330', stageId: 'center-stage', stageName: stageShort('center-stage', 'Central Stage'), label: STAGE_SCHEDULE[1]?.artist ?? 'DJ Set · Central Stage', clock: STAGE_SCHEDULE[1]?.endClock ?? '23:30', demo: true },
  { id: 'center-0005', stageId: 'center-stage', stageName: stageShort('center-stage', 'Central Stage'), label: 'Live · Central Stage', clock: '00:05', demo: true },
  { id: 'arena-0030', stageId: 'nibiru-arena', stageName: stageShort('nibiru-arena', 'Nibiru Arena'), label: 'Closing set · Arena', clock: '00:30', demo: true },
  { id: 'center-0100', stageId: 'center-stage', stageName: stageShort('center-stage', 'Central Stage'), label: 'Afterparty · Central Stage', clock: '01:00', demo: true },
];

export type DeadlineMode = 'minutes' | 'clock';

export interface TripPlannerPrefs {
  /** 'auto' follows QR userZoneId (falling back to nextStageId / nibiru-arena). */
  fromZoneId: string;
  nextStageId: string;
  deadlineMode: DeadlineMode;
  deadlineMin: number;
  deadlineClock: string | null;
  safetyBufferMin: number;
  songDurationMin: number;
  /** 'auto' selects the best feasible venue in the active category. */
  selectedVenueId: string;
}

export const DEFAULT_TRIP_PREFS: TripPlannerPrefs = {
  fromZoneId: 'auto',
  nextStageId: 'nibiru-arena',
  deadlineMode: 'minutes',
  deadlineMin: DEFAULT_DEADLINE_MIN,
  deadlineClock: null,
  safetyBufferMin: DEFAULT_SAFETY_BUFFER_MIN,
  songDurationMin: DEFAULT_SONG_DURATION_MIN,
  selectedVenueId: 'auto',
};

const EPS = 1e-9;

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function finiteOr(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/**
 * Pure trip solver comparing leaving now (depart = 0) vs staying one more song
 * (depart = songDurationMin), enforcing FIFO and unrounded feasibility comparisons.
 */
export function solveTrip(input: TripSolverInput): TripDecision {
  const walkToVenueMin = Math.max(0, finiteOr(input.walkToVenueMin, 0));
  const walkToNextStageMin = Math.max(0, finiteOr(input.walkToNextStageMin, 0));
  const pickupMin = input.serviceIncludesPickup ? 0 : Math.max(0, finiteOr(input.pickupDurationMin, 0));
  const safetyBufferMin = Math.max(0, finiteOr(input.safetyBufferMin, DEFAULT_SAFETY_BUFFER_MIN));
  const nextSetInMin = finiteOr(input.nextSetInMin, 0);
  const songDurationMin = Math.max(0.5, finiteOr(input.songDurationMin, DEFAULT_SONG_DURATION_MIN));
  const songDurationAssumed = input.songDurationAssumed ?? true;
  const available = input.available ?? true;

  // 1) Immediate departure (depart = 0)
  const arrivalNow = walkToVenueMin;
  const queueNow = Math.max(0, finiteOr(input.forecastLineWaitAt(arrivalNow), 0));
  const serviceNow = arrivalNow + queueNow;
  const backNow = serviceNow + pickupMin + walkToNextStageMin;
  const requiredNow = backNow + safetyBufferMin;
  const slackNow = nextSetInMin - requiredNow;
  const feasibleNow = available && requiredNow <= nextSetInMin + EPS;

  const nowOption: TripOption = {
    departMin: 0,
    arrivalMin: arrivalNow,
    queueWaitMin: queueNow,
    serviceMin: serviceNow,
    pickupMin,
    backMin: backNow,
    activeTripMin: backNow,
    slackMin: slackNow,
    requiredMin: requiredNow,
    feasible: feasibleNow,
  };

  // 2) Delayed departure after one more song (depart = songDurationMin)
  const arrivalDelayed = songDurationMin + walkToVenueMin;
  const rawQueueDelayed = Math.max(0, finiteOr(input.forecastLineWaitAt(arrivalDelayed), 0));
  const rawServiceDelayed = arrivalDelayed + rawQueueDelayed;

  // Enforce FIFO within the same line: waiting at the stage cannot serve the same fan earlier.
  const fifoClamped = rawServiceDelayed + EPS < serviceNow;
  const serviceDelayed = Math.max(serviceNow, rawServiceDelayed);
  const queueDelayed = Math.max(0, serviceDelayed - arrivalDelayed);
  const backDelayed = serviceDelayed + pickupMin + walkToNextStageMin;
  const requiredDelayed = backDelayed + safetyBufferMin;
  const slackDelayed = nextSetInMin - requiredDelayed;
  const feasibleDelayed = available && requiredDelayed <= nextSetInMin + EPS;

  const delayedOption: TripOption = {
    departMin: songDurationMin,
    arrivalMin: arrivalDelayed,
    queueWaitMin: queueDelayed,
    serviceMin: serviceDelayed,
    pickupMin,
    backMin: backDelayed,
    activeTripMin: backDelayed - songDurationMin,
    slackMin: slackDelayed,
    requiredMin: requiredDelayed,
    feasible: feasibleDelayed,
  };

  const queueSavedMin = queueNow - queueDelayed;

  let recommendation: TripRecommendation;
  if (!available || !feasibleNow) {
    recommendation = 'skip';
  } else if (feasibleDelayed && queueSavedMin > EPS) {
    recommendation = 'stay';
  } else {
    recommendation = 'leave_now';
  }

  return {
    recommendation,
    available,
    unavailableReason: available ? undefined : input.unavailableReason,
    walkToVenueMin,
    walkToNextStageMin,
    roundTripWalkMin: walkToVenueMin + walkToNextStageMin,
    pickupMin,
    safetyBufferMin,
    nextSetInMin,
    songDurationMin,
    songDurationAssumed,
    now: nowOption,
    delayed: delayedOption,
    queueSavedMin,
    fifoClamped,
    recommendedOption: recommendation === 'stay' ? delayedOption : nowOption,
  };
}

/**
 * Splits a VenueLiveState displayed wait (which already includes counterMinOf(venue))
 * into pure queue line wait and counter/pickup duration without double-counting.
 */
export function splitCounterTime(
  totalWaitMin: number,
  counterMin: number,
): { lineWaitMin: number; pickupMin: number } {
  const safeTotal = Math.max(0, finiteOr(totalWaitMin, 0));
  const safeCounter = Math.max(0, finiteOr(counterMin, 0));
  const pickupMin = Math.min(safeCounter, safeTotal);
  const lineWaitMin = Math.max(0, safeTotal - pickupMin);
  return { lineWaitMin, pickupMin };
}

/**
 * Estimates effective service rate (orders/min) from nominal venue capacity and live efficiency.
 */
export function effectiveServiceRate(venue: VenueNode, state: VenueLiveState | undefined): number {
  const nominal = Math.max(0, venue.serviceRatePerMin);
  if (!state) return nominal;
  const eta = clamp(finiteOr(state.serviceEfficiencyEta, 1), 0.05, 1.25);
  return nominal * eta;
}

/**
 * Builds a realistic pure line-wait forecast function from live venue telemetry.
 *
 * Uses:
 *  - Instantaneous `waitMin` (falling back to `effectiveWaitMin` or `queueLengthEst / muEff`),
 *    with `counterMinOf(venue)` stripped once so counter time is never double-counted.
 *  - Near-term velocity (`waitVelocityPerMin`, or service-flow drift `(arrival - muEff) / muEff`).
 *  - 15-minute digital-twin anchor (`waitForecastT15Capped` when an active campaign covers this
 *    venue, otherwise `waitForecastT15NoAction`), also stripped of `counterMinOf(venue)`.
 */
export function buildLiveLineWaitModel(
  venue: VenueNode,
  state: VenueLiveState | undefined,
  activeCampaign?: VoucherCampaign | null,
): {
  pickupMin: number;
  lineWaitNowMin: number;
  lineWaitT15Min: number;
  effectiveServiceRatePerMin: number;
  forecastLineWaitAt: (arrivalMin: number) => number;
} {
  const nominalCounter = counterMinOf(venue);
  const muEff = effectiveServiceRate(venue, state);

  if (!state) {
    return {
      pickupMin: nominalCounter,
      lineWaitNowMin: 0,
      lineWaitT15Min: 0,
      effectiveServiceRatePerMin: muEff,
      forecastLineWaitAt: () => 0,
    };
  }

  const queueFallbackLine =
    muEff > 0.1 && Number.isFinite(state.queueLengthEst)
      ? Math.max(0, state.queueLengthEst / muEff)
      : 0;

  const baseTotalNow =
    typeof state.waitMin === 'number' && Number.isFinite(state.waitMin) && state.waitMin >= 0
      ? state.waitMin
      : typeof state.effectiveWaitMin === 'number' && Number.isFinite(state.effectiveWaitMin)
        ? state.effectiveWaitMin
        : queueFallbackLine + nominalCounter;

  const { lineWaitMin: w0, pickupMin } = splitCounterTime(baseTotalNow, nominalCounter);

  const campaignApplies = Boolean(
    activeCampaign &&
      activeCampaign.status === 'active' &&
      (activeCampaign.originVenueId === venue.id ||
        activeCampaign.allocations.some((a) => a.venueId === venue.id && a.status === 'active')),
  );

  const rawT15Total = campaignApplies
    ? state.waitForecastT15Capped
    : state.waitForecastT15NoAction;
  const safeT15Total =
    typeof rawT15Total === 'number' && Number.isFinite(rawT15Total) && rawT15Total >= 0
      ? rawT15Total
      : baseTotalNow;
  const w15 = Math.max(0, safeT15Total - pickupMin);

  const flowSlope =
    muEff > 0.1 && Number.isFinite(state.arrivalRatePerMin)
      ? (state.arrivalRatePerMin - muEff) / muEff
      : 0;
  const rawSlope =
    typeof state.waitVelocityPerMin === 'number' && Number.isFinite(state.waitVelocityPerMin)
      ? state.waitVelocityPerMin
      : flowSlope;
  // A queue with steady capacity drains at most ~1 min of wait per 1 min of clock time.
  const v0 = clamp(rawSlope, -0.95, 2.5);

  const forecastLineWaitAt = (arrivalMin: number): number => {
    const t = Math.max(0, finiteOr(arrivalMin, 0));
    if (t <= EPS) return w0;
    const horizon = 15;
    if (t >= horizon) return w15;
    const u = t / horizon;
    const velProj = Math.max(0, w0 + v0 * t);
    const twinAnchor = w0 + (w15 - w0) * u;
    const twinWeight = u * u * (3 - 2 * u); // smoothstep(0 -> 1)
    return Math.max(0, (1 - twinWeight) * velProj + twinWeight * twinAnchor);
  };

  return {
    pickupMin,
    lineWaitNowMin: w0,
    lineWaitT15Min: w15,
    effectiveServiceRatePerMin: muEff,
    forecastLineWaitAt,
  };
}

export interface PlanVenueTripParams {
  venue: VenueNode;
  liveState: VenueLiveState | undefined;
  fromZoneId: string;
  nextStageId: string;
  nextSetInMin: number;
  safetyBufferMin?: number;
  songDurationMin?: number;
  songDurationAssumed?: boolean;
  activeCampaign?: VoucherCampaign | null;
}

/**
 * Evaluates a real festival venue using unrounded walk times, live queue telemetry,
 * counter/pickup duration (without double-counting) and the selected stage deadline.
 */
export function planVenueTrip({
  venue,
  liveState,
  fromZoneId,
  nextStageId,
  nextSetInMin,
  safetyBufferMin = DEFAULT_SAFETY_BUFFER_MIN,
  songDurationMin = DEFAULT_SONG_DURATION_MIN,
  songDurationAssumed = true,
  activeCampaign = null,
}: PlanVenueTripParams): VenueTripPlan {
  const walkToVenueMeters = walkMetersBetween(fromZoneId, venue.id);
  const walkToNextStageMeters = walkMetersBetween(venue.id, nextStageId);
  const walkToVenueMin = walkSecBetween(fromZoneId, venue.id) / 60;
  const walkToNextStageMin = walkSecBetween(venue.id, nextStageId) / 60;

  let available = true;
  let unavailableReason: 'paused' | 'outage' | 'no_data' | undefined;
  if (!liveState) {
    available = false;
    unavailableReason = 'no_data';
  } else if (liveState.opStatus !== 'open' || liveState.severity === 'paused') {
    available = false;
    unavailableReason = 'paused';
  } else if (liveState.severity === 'outage' || liveState.outageProb >= 0.5) {
    available = false;
    unavailableReason = 'outage';
  }

  const model = buildLiveLineWaitModel(venue, liveState, activeCampaign);

  const decision = solveTrip({
    walkToVenueMin,
    walkToNextStageMin,
    pickupDurationMin: model.pickupMin,
    serviceIncludesPickup: false,
    nextSetInMin,
    safetyBufferMin,
    songDurationMin,
    songDurationAssumed,
    available,
    unavailableReason,
    forecastLineWaitAt: model.forecastLineWaitAt,
  });

  return {
    ...decision,
    venue,
    liveState,
    fromZoneId,
    nextStageId,
    walkToVenueMeters,
    walkToNextStageMeters,
    effectiveServiceRatePerMin: model.effectiveServiceRatePerMin,
    isOfflineEstimate: Boolean(liveState?.isOfflineEstimate),
  };
}

export interface DirectStagePlan {
  /** True when the fan already stands at the stage of the next set. */
  atStage: boolean;
  /** Unrounded walk from the current zone straight to the stage (0 when already there). */
  walkMin: number;
  /** walkMin + safetyBufferMin. */
  requiredMin: number;
  /** nextSetInMin - requiredMin (unrounded). */
  slackMin: number;
  /** Direct walk plus safety buffer fits before the set. */
  feasible: boolean;
  /** Minutes after the set start the fan arrives even walking directly (0 when on time). */
  lateByMin: number;
}

/** What happens if the fan skips the detour and walks straight to the next set's stage. */
export function planDirectToStage(params: {
  fromZoneId: string;
  nextStageId: string;
  nextSetInMin: number;
  safetyBufferMin?: number;
}): DirectStagePlan {
  const atStage = params.fromZoneId === params.nextStageId;
  const walkMin = atStage ? 0 : walkSecBetween(params.fromZoneId, params.nextStageId) / 60;
  const buffer = Math.max(0, finiteOr(params.safetyBufferMin, DEFAULT_SAFETY_BUFFER_MIN));
  const deadline = finiteOr(params.nextSetInMin, 0);
  const requiredMin = walkMin + buffer;
  return {
    atStage,
    walkMin,
    requiredMin,
    slackMin: deadline - requiredMin,
    feasible: requiredMin <= deadline + EPS,
    lateByMin: Math.max(0, walkMin - deadline),
  };
}

export interface PlanVenuesResult {
  plans: VenueTripPlan[];
  byVenueId: Record<string, VenueTripPlan>;
  bestFeasible: VenueTripPlan | null;
  fastestOverall: VenueTripPlan | null;
}

/**
 * Evaluates a set of service venues and ranks the best feasible recommendation.
 */
export function planVenuesForDeadline(params: {
  venues: VenueNode[];
  live: Record<string, VenueLiveState>;
  fromZoneId: string;
  nextStageId: string;
  nextSetInMin: number;
  safetyBufferMin?: number;
  songDurationMin?: number;
  songDurationAssumed?: boolean;
  activeCampaign?: VoucherCampaign | null;
}): PlanVenuesResult {
  const serviceVenues = params.venues.filter((v) => v.kind !== 'stage');
  const plans = serviceVenues.map((venue) =>
    planVenueTrip({
      venue,
      liveState: params.live[venue.id],
      fromZoneId: params.fromZoneId,
      nextStageId: params.nextStageId,
      nextSetInMin: params.nextSetInMin,
      safetyBufferMin: params.safetyBufferMin,
      songDurationMin: params.songDurationMin,
      songDurationAssumed: params.songDurationAssumed,
      activeCampaign: params.activeCampaign,
    }),
  );

  const byVenueId: Record<string, VenueTripPlan> = {};
  for (const p of plans) byVenueId[p.venue.id] = p;

  const ranked = [...plans].sort((a, b) => {
    const aOk = a.recommendation !== 'skip' ? 0 : 1;
    const bOk = b.recommendation !== 'skip' ? 0 : 1;
    if (aOk !== bOk) return aOk - bOk;
    const aAvail = a.available ? 0 : 1;
    const bAvail = b.available ? 0 : 1;
    if (aAvail !== bAvail) return aAvail - bAvail;
    const activeDiff = a.recommendedOption.activeTripMin - b.recommendedOption.activeTripMin;
    if (Math.abs(activeDiff) > 0.25) return activeDiff;
    const backDiff = a.now.backMin - b.now.backMin;
    if (Math.abs(backDiff) > 0.1) return backDiff;
    return a.walkToVenueMeters - b.walkToVenueMeters;
  });

  const bestFeasible = ranked.find((p) => p.recommendation !== 'skip') ?? null;
  const fastestOverall = ranked.find((p) => p.available) ?? ranked[0] ?? null;

  return { plans: ranked, byVenueId, bestFeasible, fastestOverall };
}

// ---------------------------------------------------------------------------
// Clock & preference helpers (pure)
// ---------------------------------------------------------------------------

/** Parses "HH:MM" into minutes since 00:00, or null if invalid. */
export function parseClockMinutes(clock: string | null | undefined): number | null {
  if (!clock) return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(clock.trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return null;
  }
  return hh * 60 + mm;
}

/**
 * Signed minutes from `nowClock` to `targetClock`, wrapping midnight across a ±12 h window.
 */
export function minutesBetweenClocks(nowClock: string, targetClock: string): number | null {
  const a = parseClockMinutes(nowClock);
  const b = parseClockMinutes(targetClock);
  if (a === null || b === null) return null;
  let diff = b - a;
  if (diff < -720) diff += 1440;
  if (diff > 720) diff -= 1440;
  return diff;
}

/** Formats `nowClock + addMin` as "HH:MM", or null when `nowClock` is unavailable. */
export function addMinutesToClock(nowClock: string | null | undefined, addMin: number): string | null {
  const base = parseClockMinutes(nowClock);
  if (base === null || !Number.isFinite(addMin)) return null;
  const total = ((Math.round(base + addMin) % 1440) + 1440) % 1440;
  const hh = Math.floor(total / 60);
  const mm = total % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/** Resolves the effective countdown in minutes from persisted preferences + optional live clock. */
export function resolveDeadlineMinutes(
  prefs: Pick<TripPlannerPrefs, 'deadlineMode' | 'deadlineMin' | 'deadlineClock'>,
  simClockLabel: string | null,
): number {
  if (prefs.deadlineMode === 'clock' && prefs.deadlineClock && simClockLabel) {
    const diff = minutesBetweenClocks(simClockLabel, prefs.deadlineClock);
    if (diff !== null) return Math.max(0, diff);
  }
  return clamp(Math.round(finiteOr(prefs.deadlineMin, DEFAULT_DEADLINE_MIN)), 5, 90);
}

/** Rounds an unrounded minute value for display only (never used inside comparisons). */
export function displayMinutes(min: number): number {
  const m = finiteOr(min, 0);
  // still ahead reads at least «1 min», never «in 0 min»
  return m > 0 ? Math.max(1, Math.round(m)) : 0;
}

/** Validates untrusted persisted preferences (e.g. from localStorage). */
export function sanitizeTripPrefs(raw: unknown): TripPlannerPrefs {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_TRIP_PREFS };
  const obj = raw as Record<string, unknown>;
  const stageIds = new Set(NIBIRU_VENUES.filter((v) => v.kind === 'stage').map((v) => v.id));

  const fromZoneId =
    typeof obj.fromZoneId === 'string' && (obj.fromZoneId === 'auto' || Boolean(VENUE_BY_ID[obj.fromZoneId]))
      ? obj.fromZoneId
      : DEFAULT_TRIP_PREFS.fromZoneId;

  const nextStageId =
    typeof obj.nextStageId === 'string' && stageIds.has(obj.nextStageId)
      ? obj.nextStageId
      : DEFAULT_TRIP_PREFS.nextStageId;

  const deadlineMode: DeadlineMode = obj.deadlineMode === 'clock' ? 'clock' : 'minutes';

  const deadlineMin =
    typeof obj.deadlineMin === 'number' && Number.isFinite(obj.deadlineMin)
      ? clamp(Math.round(obj.deadlineMin), 5, 90)
      : DEFAULT_TRIP_PREFS.deadlineMin;

  const deadlineClock =
    typeof obj.deadlineClock === 'string' && parseClockMinutes(obj.deadlineClock) !== null
      ? obj.deadlineClock
      : null;

  const safetyBufferMin =
    typeof obj.safetyBufferMin === 'number' && Number.isFinite(obj.safetyBufferMin)
      ? clamp(Math.round(obj.safetyBufferMin), 0, 15)
      : DEFAULT_TRIP_PREFS.safetyBufferMin;

  const songDurationMin =
    typeof obj.songDurationMin === 'number' && Number.isFinite(obj.songDurationMin)
      ? clamp(Math.round(obj.songDurationMin), 2, 8)
      : DEFAULT_TRIP_PREFS.songDurationMin;

  const selectedVenueId =
    typeof obj.selectedVenueId === 'string' &&
    (obj.selectedVenueId === 'auto' ||
      (Boolean(VENUE_BY_ID[obj.selectedVenueId]) && VENUE_BY_ID[obj.selectedVenueId].kind !== 'stage'))
      ? obj.selectedVenueId
      : DEFAULT_TRIP_PREFS.selectedVenueId;

  return {
    fromZoneId,
    nextStageId,
    deadlineMode: deadlineMode === 'clock' && !deadlineClock ? 'minutes' : deadlineMode,
    deadlineMin,
    deadlineClock,
    safetyBufferMin,
    songDurationMin,
    selectedVenueId,
  };
}
