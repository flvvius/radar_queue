import type { OperatingMode, QueueSeverity, RadarWorldState, VenueLiveState, VenueNode } from './types.js';
import { NIBIRU_VENUES, STAGE_SCHEDULE, counterMinOf, walkMinBetween } from './nibiru-venues.js';
import { longestQueue, salesAtRiskEurPerHr } from './ops-kpis.js';
import { attendanceDemandMultiplier } from './site-attendance.js';
import type { SiteAttendanceView } from './types.js';

/** Reference festival clock start corresponding to simSec = 0 (22:55). */
const DEMO_CLOCK_START_MIN = 22 * 60 + 55;
/** Exponential decay constant for residuals from the last observed wait (minutes). */
const RESIDUAL_TAU_MIN = 18;
/** Minimum / maximum projected wait bounds (minutes). */
const MAX_WAIT_MIN = 40;

export interface OfflineStageScheduleItem {
  stageId: string;
  artist?: string;
  /** Scheduled set end time in "HH:MM" (24h). */
  endClock?: string;
  /** Scheduled set end offset in minutes from 22:55 (`simSec = 0`). */
  endOffsetMin: number;
  /** Optional per-stage delay (minutes). */
  delayMin?: number;
  expectedExitCrowd: number;
  spilloverWeights: Record<string, number>;
}

export interface OfflineForecastOptions {
  /** Sim seconds since 22:55 at the time the snapshot was captured. */
  simSec?: number;
  /** Exact simSec when the primary stage ended, if already triggered/known. */
  setEndSimSec?: number | null;
  /** Last known festival clock label ("HH:MM"), e.g. `state.simClockLabel`. */
  simClockLabel?: string;
  /** Last known stage timetable (defaults to `STAGE_SCHEDULE`). */
  schedule?: ReadonlyArray<OfflineStageScheduleItem>;
  /** Extra delay applied to scheduled stage end times (minutes, default 0). */
  setDelayMin?: number;
  /** Operating mode at snapshot time (`'promenade'` suppresses stage surges unless `surgeActive`). */
  mode?: OperatingMode;
  /** Whether a stage surge was already active in the last snapshot. */
  surgeActive?: boolean;
  /** Whether heatwave rules were active in the last snapshot. */
  heatwaveActive?: boolean;
  /** Ambient temperature (°C) from the last snapshot. */
  ambientTempC?: number;
  /** Sim seconds elapsed per real offline second (default 1). */
  simSpeed?: number;
  /** Legacy fallback when neither `simSec` nor `simClockLabel` is provided. */
  minutesUntilArenaEnd?: number;
  /** Optional snapshot timestamp (epoch ms) used if `elapsedOfflineSec` is omitted. */
  lastSnapshotMs?: number;
  /** Optional current wall-clock timestamp (epoch ms) paired with `lastSnapshotMs`. */
  nowMs?: number;
  /** Last known gate attendance (issue #84); absent = constants unchanged (1.0x). */
  attendance?: Pick<SiteAttendanceView, 'occupancyRatio' | 'confidence'> & { stageExitCrowd?: Record<string, number> };
}

/**
 * Snapshot shape accepted by `applyOfflineFallbackToSnapshot`.
 * Any `RadarWorldState` satisfies this; optional runtime fields (`simSec`,
 * `setEndSimSec`, `setDelayMin`, `schedule`, `simSpeed`) are honored automatically if present.
 */
export type OfflineWorldSnapshot = RadarWorldState & {
  simSec?: number;
  setEndSimSec?: number | null;
  setDelayMin?: number;
  setDelay?: number;
  simSpeed?: number;
  schedule?: ReadonlyArray<OfflineStageScheduleItem>;
  stageSchedule?: ReadonlyArray<OfflineStageScheduleItem>;
};

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

function parseClockMinutes(clock: string | null | undefined): number | null {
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

/** Signed minutes from `fromClock` to `toClock`, wrapping midnight across ±12 h. */
function minutesBetweenClocks(fromClock: string, toClock: string): number | null {
  const a = parseClockMinutes(fromClock);
  const b = parseClockMinutes(toClock);
  if (a === null || b === null) return null;
  let diff = b - a;
  if (diff < -720) diff += 1440;
  if (diff > 720) diff -= 1440;
  return diff;
}

function formatClockLabel(totalMin: number): string {
  const m = ((Math.floor(totalMin) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/**
 * Matches server severity thresholds (`server/store.ts`):
 * paused (`opStatus !== 'open'`) -> outage (`outageProb >= 0.5`) -> jam (`>= 9`) -> build (`>= 5`) -> clear.
 */
export function classifyOfflineSeverity(
  opStatus: VenueLiveState['opStatus'],
  outageProb: number,
  effectiveWaitMin: number,
  prevSeverity?: QueueSeverity,
): QueueSeverity {
  if (opStatus !== 'open') return 'paused';
  if (outageProb >= 0.5 || prevSeverity === 'outage') return 'outage';
  if (effectiveWaitMin >= 9) return 'jam';
  if (effectiveWaitMin >= 5) return 'build';
  return 'clear';
}

function baselineWaitMin(node: VenueNode, mode: OperatingMode, heatwaveActive: boolean, demandMult = 1): number {
  const counter = counterMinOf(node);
  if (node.kind === 'water') return heatwaveActive ? Math.max(2.5, counter + 2) : Math.max(1, counter + 0.5);
  if (node.kind === 'toilet') return Math.max(2.5, counter + 2);
  if (node.kind === 'food') return counter + 1.5;
  if (mode === 'promenade') return counter + 0.5;
  const load = (node.baselineLoad ?? 0.7) * demandMult;
  const steadyLine = load >= 1 ? 2.0 : load >= 0.8 ? 1.2 : 0.8;
  return counter + steadyLine + (heatwaveActive ? 0.5 : 0);
}

/**
 * Minutes from snapshot time (`t = 0`) until a stage's set ends.
 * Negative values mean the set already ended before the snapshot was taken.
 */
function minutesUntilStageEnd(
  st: OfflineStageScheduleItem,
  primaryEndOffsetMin: number,
  opts: {
    simSec?: number;
    setEndSimSec?: number | null;
    simClockLabel?: string;
    setDelayMin: number;
    legacyMinutesUntilArenaEnd?: number;
  },
): number {
  const delayMin = opts.setDelayMin + (Number.isFinite(st.delayMin) ? (st.delayMin ?? 0) : 0);
  const relOffset = st.endOffsetMin - primaryEndOffsetMin;

  if (typeof opts.simSec === 'number' && Number.isFinite(opts.simSec)) {
    const simMin = opts.simSec / 60;
    if (typeof opts.setEndSimSec === 'number' && Number.isFinite(opts.setEndSimSec)) {
      return opts.setEndSimSec / 60 + relOffset + delayMin - simMin;
    }
    return st.endOffsetMin + delayMin - simMin;
  }

  if (opts.simClockLabel) {
    if (st.endClock) {
      const diff = minutesBetweenClocks(opts.simClockLabel, st.endClock);
      if (diff !== null) return diff + delayMin;
    }
    const clockMin = parseClockMinutes(opts.simClockLabel);
    if (clockMin !== null) {
      let sinceDemoStart = clockMin - DEMO_CLOCK_START_MIN;
      if (sinceDemoStart < -720) sinceDemoStart += 1440;
      if (sinceDemoStart > 720) sinceDemoStart -= 1440;
      return st.endOffsetMin + delayMin - sinceDemoStart;
    }
  }

  const baseArena = Number.isFinite(opts.legacyMinutesUntilArenaEnd) ? (opts.legacyMinutesUntilArenaEnd ?? 5) : 5;
  return baseArena + relOffset + delayMin;
}

/**
 * Causal shifted queue-wave kernel: 0 before crowd reaches the venue, rises smoothly to
 * 1.0 at `u = uPeak`, and decays exponentially afterward.
 */
function causalWaveShape(minutesSinceSetEnd: number, walkMin: number): number {
  const onsetMin = Math.max(0.5, walkMin * 0.6);
  const u = minutesSinceSetEnd - onsetMin;
  if (u <= 0) return 0;
  const uPeak = 8.5 + 0.4 * walkMin;
  const ratio = u / uPeak;
  return ratio * ratio * Math.exp(2 * (1 - ratio));
}

function resolveOptions(
  minutesUntilArenaEndOrOptions: number | OfflineForecastOptions,
  options?: OfflineForecastOptions,
): OfflineForecastOptions {
  if (typeof minutesUntilArenaEndOrOptions === 'object' && minutesUntilArenaEndOrOptions !== null) {
    return { ...minutesUntilArenaEndOrOptions, ...options };
  }
  return {
    ...options,
    minutesUntilArenaEnd: options?.minutesUntilArenaEnd ?? minutesUntilArenaEndOrOptions,
  };
}

/**
 * Client-side deterministic offline stage-timetable fallback forecast.
 * Activates when the device has been offline >180s (or simulated offline)
 * so fans never see dangerously stale green badges right as a headliner finishes,
 * while avoiding phantom surges when sets are delayed, in promenade mode, or already over.
 */
export function applyOfflineTimetableFallback(
  venues: Record<string, VenueLiveState>,
  elapsedOfflineSec: number,
  minutesUntilArenaEndOrOptions: number | OfflineForecastOptions = 5,
  options?: OfflineForecastOptions,
): Record<string, VenueLiveState> {
  const resolved = resolveOptions(minutesUntilArenaEndOrOptions, options);
  const simSpeed =
    typeof resolved.simSpeed === 'number' && Number.isFinite(resolved.simSpeed) && resolved.simSpeed > 0
      ? resolved.simSpeed
      : 1;
  const safeElapsedSec = Number.isFinite(elapsedOfflineSec) ? Math.max(0, elapsedOfflineSec) : 0;
  const dtMin = (safeElapsedSec * simSpeed) / 60;

  const schedule = resolved.schedule ?? STAGE_SCHEDULE;
  const primaryEndOffsetMin = schedule[0]?.endOffsetMin ?? 5;
  const mode: OperatingMode = resolved.mode ?? 'surge';
  const surgeActive = resolved.surgeActive ?? false;
  const heatwaveActive = resolved.heatwaveActive ?? false;
  const setDelayMin =
    typeof resolved.setDelayMin === 'number' && Number.isFinite(resolved.setDelayMin)
      ? resolved.setDelayMin
      : 0;

  const barHeatMult = heatwaveActive
    ? 1.15
    : typeof resolved.ambientTempC === 'number' && Number.isFinite(resolved.ambientTempC)
      ? clamp(1 + 0.025 * (resolved.ambientTempC - 28), 0.85, 1.35)
      : 1;

  const enableStageWaves = mode !== 'promenade' || surgeActive;
  const demandMult = attendanceDemandMultiplier(resolved.attendance);
  const exitCrowdOf = (st: OfflineStageScheduleItem) => resolved.attendance?.stageExitCrowd?.[st.stageId] ?? st.expectedExitCrowd * demandMult;

  // Precompute each stage's minutes until end at snapshot time (t = 0)
  const stageTimings = enableStageWaves
    ? schedule.map((st) => ({
        st,
        minUntilEnd: minutesUntilStageEnd(st, primaryEndOffsetMin, {
          simSec: resolved.simSec,
          setEndSimSec: resolved.setEndSimSec,
          simClockLabel: resolved.simClockLabel,
          setDelayMin,
          legacyMinutesUntilArenaEnd: resolved.minutesUntilArenaEnd,
        }),
      }))
    : [];

  const out: Record<string, VenueLiveState> = {};
  const handled = new Set<string>();

  for (const node of NIBIRU_VENUES) {
    const prev = venues[node.id];
    if (!prev) continue;
    handled.add(node.id);

    if (node.kind === 'stage') {
      out[node.id] = { ...prev, isOfflineEstimate: true };
      continue;
    }

    if (prev.opStatus !== 'open') {
      out[node.id] = {
        ...prev,
        waitVelocityPerMin: 0,
        severity: 'paused',
        isOfflineEstimate: true,
      };
      continue;
    }

    const baseWait = baselineWaitMin(node, mode, heatwaveActive, demandMult);
    const wObs = Number.isFinite(prev.waitMin) ? prev.waitMin : prev.effectiveWaitMin;
    const minFloor = Math.min(Math.max(0.5, wObs), Math.max(0.5, counterMinOf(node)));
    // The server lets a line reach 60 min plus counter time: a longer observed wait is not cut to 40
    // the moment the phone goes offline.
    const maxWait = Math.max(MAX_WAIT_MIN, Number.isFinite(wObs) ? wObs : 0);

    const waveAt = (offsetMin: number): number => {
      if (stageTimings.length === 0) return 0;
      let total = 0;
      const heatMult = node.kind === 'bar' ? barHeatMult : 1;
      for (const { st, minUntilEnd } of stageTimings) {
        const weight = st.spilloverWeights[node.id] ?? 0;
        if (weight <= 0) continue;
        const walkM = walkMinBetween(st.stageId, node.id);
        const shape = causalWaveShape(offsetMin - minUntilEnd, walkM);
        if (shape <= 0) continue;
        // ~9.4% of the exit crowd × spillover still queued at the peak (fit to the live sim: Bar Nord ≈ 30 min)
        const peakWait = ((exitCrowdOf(st) * 0.094 * weight) / Math.max(4, node.serviceRatePerMin)) * heatMult;
        total += peakWait * shape;
      }
      return total;
    };

    const wave0 = waveAt(0);
    const residual0 = wObs - (baseWait + wave0);

    const projectAt = (tMin: number): number => {
      const raw = baseWait + waveAt(tMin) + residual0 * Math.exp(-tMin / RESIDUAL_TAU_MIN);
      return clamp(raw, minFloor, maxWait);
    };

    const estNow = projectAt(dtMin);
    const estT15 = projectAt(dtMin + 15);
    const eps = 0.25;
    const prevT = Math.max(0, dtMin - eps);
    const slope = (projectAt(dtMin + eps) - projectAt(prevT)) / (dtMin + eps - prevT);
    const velocity = round2(clamp(slope, -4, 4));

    const isOutage = prev.outageProb >= 0.5 || prev.severity === 'outage';
    const estWait = round1(isOutage ? Math.max(wObs, estNow) : estNow);
    // Online, the shown wait adds the queue's growth trend (effective − raw); offline that part fades
    // like the residual instead of vanishing at once (a rising jam no longer drops a colour on going offline).
    const trend0 = Number.isFinite(prev.effectiveWaitMin) && Number.isFinite(prev.waitMin) ? prev.effectiveWaitMin - prev.waitMin : 0;
    const estEffective = isOutage
      ? round1(Math.max(prev.effectiveWaitMin, estWait))
      : round1(Math.max(0, estWait + trend0 * Math.exp(-dtMin / RESIDUAL_TAU_MIN)));
    const severity = classifyOfflineSeverity(prev.opStatus, prev.outageProb, estEffective, prev.severity);

    const cappedRatio =
      Number.isFinite(prev.waitForecastT15NoAction) &&
      prev.waitForecastT15NoAction > 0 &&
      Number.isFinite(prev.waitForecastT15Capped)
        ? clamp(prev.waitForecastT15Capped / prev.waitForecastT15NoAction, 0.3, 1)
        : 1;
    const t15NoAction = round1(isOutage ? Math.max(wObs, estT15) : estT15);
    const t15Capped = round1(Math.max(minFloor, t15NoAction * cappedRatio));
    const queueLengthEst = Math.round(Math.max(0, estWait - counterMinOf(node)) * node.serviceRatePerMin);

    out[node.id] = {
      ...prev,
      waitMin: estWait,
      effectiveWaitMin: estEffective,
      waitVelocityPerMin: velocity,
      queueLengthEst,
      waitForecastT15NoAction: t15NoAction,
      waitForecastT15Capped: t15Capped,
      severity,
      isOfflineEstimate: true,
    };
  }

  // Preserve any extra venue keys not in NIBIRU_VENUES
  for (const [id, prev] of Object.entries(venues)) {
    if (!handled.has(id)) {
      out[id] = { ...prev, isOfflineEstimate: true };
    }
  }

  return out;
}

/**
 * Snapshot-level helper for `src/lib/radar-client.tsx`.
 * Uses the last received snapshot's schedule, sim time (`simSec` / `simClockLabel`),
 * optional `setDelayMin`, mode, heatwave state, and elapsed offline seconds to project
 * venues, advance `simClockLabel`, and refresh the queue KPIs (`worstWaitMin`, `worstVenueId`, `atRiskGmvEurPerHr`).
 */
export function applyOfflineFallbackToSnapshot(
  snapshot: OfflineWorldSnapshot,
  elapsedOfflineSec?: number,
  options?: OfflineForecastOptions,
): RadarWorldState {
  const lastSnapshotMs = options?.lastSnapshotMs ?? snapshot.serverTimeMs;
  const nowMs = options?.nowMs ?? Date.now();
  // a paused timeline does not move while the phone is offline
  const resolvedElapsedSec = snapshot.sim?.paused
    ? 0
    : typeof elapsedOfflineSec === 'number' && Number.isFinite(elapsedOfflineSec)
      ? Math.max(0, elapsedOfflineSec)
      : Number.isFinite(lastSnapshotMs)
        ? Math.max(0, (nowMs - lastSnapshotMs) / 1000)
        : 0;

  const simSpeed =
    options?.simSpeed ??
    (typeof snapshot.simSpeed === 'number' && Number.isFinite(snapshot.simSpeed) && snapshot.simSpeed > 0
      ? snapshot.simSpeed
      : 1);

  const simSec = options?.simSec ?? snapshot.simSec;
  const setEndSimSec = options?.setEndSimSec !== undefined ? options.setEndSimSec : snapshot.setEndSimSec;
  const setDelayMin = options?.setDelayMin ?? snapshot.setDelayMin ?? snapshot.setDelay ?? 0;
  const schedule = options?.schedule ?? snapshot.schedule ?? snapshot.stageSchedule ?? STAGE_SCHEDULE;

  const venues = applyOfflineTimetableFallback(snapshot.venues, resolvedElapsedSec, {
    simSec,
    setEndSimSec,
    simClockLabel: options?.simClockLabel ?? snapshot.simClockLabel,
    schedule,
    setDelayMin,
    mode: options?.mode ?? snapshot.mode,
    surgeActive: options?.surgeActive ?? snapshot.surgeActive,
    heatwaveActive: options?.heatwaveActive ?? snapshot.heatwaveActive,
    ambientTempC: options?.ambientTempC ?? snapshot.ambientTempC,
    attendance: options?.attendance ?? snapshot.attendance,
    simSpeed,
    minutesUntilArenaEnd: options?.minutesUntilArenaEnd,
  });

  const elapsedSimMin = (resolvedElapsedSec * simSpeed) / 60;
  let simClockLabel = snapshot.simClockLabel;
  if (typeof simSec === 'number' && Number.isFinite(simSec)) {
    simClockLabel = formatClockLabel(DEMO_CLOCK_START_MIN + simSec / 60 + elapsedSimMin);
  } else {
    const baseClockMin = parseClockMinutes(snapshot.simClockLabel);
    if (baseClockMin !== null) {
      simClockLabel = formatClockLabel(baseClockMin + elapsedSimMin);
    }
  }

  const longest = longestQueue(NIBIRU_VENUES, venues);

  return {
    ...snapshot,
    simClockLabel,
    venues,
    kpis: {
      ...snapshot.kpis,
      worstWaitMin: longest?.waitMin ?? 0,
      worstVenueId: longest?.venueId ?? null,
      atRiskGmvEurPerHr: salesAtRiskEurPerHr(NIBIRU_VENUES, venues),
    },
  };
}
