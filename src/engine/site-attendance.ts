/**
 * Live site attendance and macro zone crowds (issue #84).
 *
 * Pure: no DOM, network, database or wall clock. Two parts:
 *  1. Gate headcount (N = check-ins - check-outs) -> a confidence-weighted demand multiplier that
 *     scales baseline load and stage exit crowds. No attendance or confidence 0 = exactly 1.0x.
 *  2. A soft-constrained zone estimator: per-zone priors, uncalibrated relative signals and pairwise
 *     ratios (solved in log space), direct counts, then a single variance-weighted update toward
 *     sum(zones) + grounds_transit ~= N. Never a hard division by N, so one glitched sensor cannot
 *     collapse every other zone.
 *
 * Bar and food queues are never normalized to N: per-venue queues stay with imm-ekf.ts (POS taps,
 * wait samples, counts). POS tap rates are never used as crowd ratios (throughput saturates at mu).
 */
import type { SiteAttendanceSource, SiteAttendanceState, SiteAttendanceView } from './types.js';

/** Nibiru site capacity at peak (demo figure) */
export const NIBIRU_PEAK_CAPACITY = 30_000;
/** Crowd in front of each stage at nominal peak, matching STAGE_SCHEDULE[*].expectedExitCrowd */
export const NOMINAL_STAGE_CROWD: Record<string, number> = { 'nibiru-arena': 18_000, 'center-stage': 8_000 };
/** The residual bucket: people walking, sitting or outside every monitored zone */
export const GROUNDS_ZONE_ID = 'grounds_transit';

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

const BASE_CONFIDENCE: Record<SiteAttendanceSource, number> = { turnstile: 0.95, manual: 0.7, simulated: 0.9, checkin_only: 0.8 };

/** Festival-clock minute, with the night after midnight continuing past 24:00 (00:30 -> 1470). */
function nightMinute(clockMin: number): number {
  const m = ((clockMin % 1440) + 1440) % 1440;
  return m < 12 * 60 ? m + 1440 : m;
}

/**
 * Confidence of a headcount. Check-in-only feeds (or loose egress scanning) drift high as people leave
 * unmetered, so confidence falls from 0.8 at 22:00 to 0.25 by 02:00. A stale reading loses confidence too.
 */
export function attendanceConfidence(source: SiteAttendanceSource, clockMin?: number, ageMin = 0): number {
  let c = BASE_CONFIDENCE[source];
  if (source === 'checkin_only' && finite(clockMin)) {
    const late = clamp((nightMinute(clockMin) - 22 * 60) / 240, 0, 1);
    c = c - late * (c - 0.25);
  }
  if (ageMin > 10) c *= clamp(1 - (ageMin - 10) / 50, 0, 1);
  return clamp(c, 0, 1);
}

export interface AttendanceReading {
  checkedIn: number;
  checkedOut?: number;
  peakCapacity?: number;
  source: SiteAttendanceSource;
  updatedAtMs: number;
  /** Festival clock minute of the reading (for the late-night check-out drift) */
  clockMin?: number;
  /** Override (0..1); otherwise from the source and clock */
  confidence?: number;
  /** Minutes since the reading, at evaluation time */
  ageMin?: number;
}

export function buildAttendance(r: AttendanceReading): SiteAttendanceState {
  const checkedIn = Math.max(0, Math.round(finite(r.checkedIn) ? r.checkedIn : 0));
  const checkedOut = clamp(Math.round(finite(r.checkedOut) ? r.checkedOut : 0), 0, checkedIn);
  const peakCapacity = Math.max(1, Math.round(finite(r.peakCapacity) ? r.peakCapacity : NIBIRU_PEAK_CAPACITY));
  const insideCount = checkedIn - checkedOut;
  return {
    checkedIn,
    checkedOut,
    insideCount,
    peakCapacity,
    occupancyRatio: clamp(insideCount / peakCapacity, 0, 1.2),
    source: r.source,
    confidence: finite(r.confidence) ? clamp(r.confidence, 0, 1) : attendanceConfidence(r.source, r.clockMin, r.ageMin ?? 0),
    updatedAtMs: r.updatedAtMs,
  };
}

/**
 * Demand scaling vs nominal peak: 1 + confidence x (occupancy - 1).
 * 1.0 when attendance is absent or confidence is 0 (existing behaviour, bit for bit).
 */
export function attendanceDemandMultiplier(attendance: Pick<SiteAttendanceState, 'occupancyRatio' | 'confidence'> | null | undefined): number {
  if (!attendance || !(attendance.confidence > 0) || !finite(attendance.occupancyRatio)) return 1;
  const c = clamp(attendance.confidence, 0, 1);
  return 1 + c * (clamp(attendance.occupancyRatio, 0, 1.2) - 1);
}

/** Demo ramp (share of peak inside) by festival clock: gates 16:00, sold out 22:15-23:45, egress after */
const RAMP: [number, number][] = [
  [16 * 60, 0.05],
  [18 * 60, 0.3],
  [20 * 60, 0.62],
  [21 * 60 + 30, 0.88],
  [22 * 60 + 15, 1],
  [23 * 60 + 45, 1],
  [24 * 60 + 30, 0.8],
  [26 * 60, 0.4],
  [28 * 60, 0.1],
];

/** Simulated gate counts for the demo clock. Labelled source 'simulated'; never a real feed. */
export function simulatedAttendance(clockMin: number, updatedAtMs: number, peakCapacity = NIBIRU_PEAK_CAPACITY): SiteAttendanceState {
  const m = nightMinute(clockMin);
  let share = m <= RAMP[0][0] ? RAMP[0][1] : RAMP[RAMP.length - 1][1];
  for (let i = 1; i < RAMP.length; i++) {
    const [m0, s0] = RAMP[i - 1];
    const [m1, s1] = RAMP[i];
    if (m >= m0 && m <= m1) {
      share = s0 + ((s1 - s0) * (m - m0)) / (m1 - m0);
      break;
    }
  }
  const peakSoFar = Math.max(share, ...RAMP.filter(([pm]) => pm <= m).map(([, s]) => s));
  const inside = Math.round(share * peakCapacity);
  // Re-entries make check-ins exceed the peak inside count a little
  const checkedIn = Math.max(inside, Math.round(peakSoFar * peakCapacity * 1.06));
  return buildAttendance({ checkedIn, checkedOut: checkedIn - inside, peakCapacity, source: 'simulated', updatedAtMs, clockMin });
}

// ---------------------------------------------------------------- zone estimator

export interface ZoneInput {
  zoneId: string;
  /** Expected headcount before any reading (e.g. nominal x occupancy), with its sd */
  prior: { mean: number; sd: number };
  /** Uncalibrated relative density (app pings, Wi-Fi/RF, aerial). Never POS tap rates. */
  signal?: number;
  /** Direct count (camera / manual) as an anchored measurement */
  count?: { value: number; sd: number };
}

export interface ZoneRatio {
  /** n_a / n_b ~= ratio */
  a: string;
  b: string;
  ratio: number;
}

export interface ZoneEstimateInput {
  /** Gate total N with its observation sd */
  total: { value: number; sd: number };
  zones: ZoneInput[];
  ratios?: ZoneRatio[];
  /** grounds_transit prior; default 25% of N, sd 60% of the mean */
  grounds?: { mean: number; sd: number };
  /** Relative sd of a calibrated signal reading (default 0.25) */
  signalRelSd?: number;
}

export interface ZoneEstimate {
  zoneId: string;
  mean: number;
  sd: number;
}

/**
 * Relative log-sizes from signals and pairwise ratios by log-least-squares (Gauss-Seidel).
 * A ratio enters as log n_a - log n_b = log r, so repeated a/b readings average geometrically,
 * never arithmetically (which is biased up: (a/b + b/a)/2 >= 1). Returns null for unconnected zones.
 */
export function solveLogRelativeSizes(zoneIds: string[], signals: Record<string, number | undefined>, ratios: ZoneRatio[] = []): Record<string, number | null> {
  const ids = new Set(zoneIds);
  const eqs: { a: string; b: string | null; v: number }[] = [];
  for (const id of zoneIds) {
    const s = signals[id];
    if (finite(s) && s > 0) eqs.push({ a: id, b: null, v: Math.log(s) });
  }
  for (const r of ratios) if (ids.has(r.a) && ids.has(r.b) && r.a !== r.b && finite(r.ratio) && r.ratio > 0) eqs.push({ a: r.a, b: r.b, v: Math.log(r.ratio) });
  const touched = new Set(eqs.flatMap((e) => (e.b ? [e.a, e.b] : [e.a])));
  const x: Record<string, number> = Object.fromEntries([...touched].map((id) => [id, 0]));
  for (let it = 0; it < 200; it++) {
    for (const id of touched) {
      let sum = 0;
      let n = 0;
      for (const e of eqs) {
        if (e.a === id) {
          sum += e.b ? x[e.b] + e.v : e.v;
          n++;
        } else if (e.b === id) {
          sum += x[e.a] - e.v;
          n++;
        }
      }
      if (n) x[id] = sum / n;
    }
  }
  return Object.fromEntries(zoneIds.map((id) => [id, touched.has(id) ? x[id] : null]));
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Macro zone headcounts plus the explicit grounds_transit residual.
 * 1. Signals/ratios -> relative sizes (log space); scale calibrated by the median prior/relative ratio,
 *    so one 5x spike does not move the scale. Each zone fuses its prior with its own calibrated reading.
 * 2. Direct counts update their zone.
 * 3. One soft update toward sum + grounds = N, spread by each zone's variance (grounds is the loosest).
 */
export function estimateZoneCrowds(input: ZoneEstimateInput): ZoneEstimate[] {
  const relSd = input.signalRelSd ?? 0.25;
  const N = Math.max(0, input.total.value);
  const groundsPrior = input.grounds ?? { mean: 0.25 * N, sd: Math.max(1, 0.6 * 0.25 * N) };
  const state = input.zones.map((z) => ({ id: z.zoneId, m: Math.max(0, z.prior.mean), v: Math.max(1, z.prior.sd) ** 2 }));
  const fuse = (i: number, value: number, sd: number) => {
    const s = state[i];
    const r = Math.max(1, sd) ** 2;
    const k = s.v / (s.v + r);
    s.m += k * (value - s.m);
    s.v *= 1 - k;
  };

  const logRel = solveLogRelativeSizes(
    input.zones.map((z) => z.zoneId),
    Object.fromEntries(input.zones.map((z) => [z.zoneId, z.signal])),
    input.ratios,
  );
  const calib = input.zones.flatMap((z, i) => {
    const lr = logRel[z.zoneId];
    return lr == null || !(state[i].m > 0) ? [] : [Math.log(state[i].m) - lr];
  });
  if (calib.length) {
    const scale = median(calib);
    input.zones.forEach((z, i) => {
      const lr = logRel[z.zoneId];
      if (lr == null) return;
      const value = Math.exp(lr + scale);
      fuse(i, value, value * relSd);
    });
  }
  input.zones.forEach((z, i) => {
    if (z.count && finite(z.count.value)) fuse(i, Math.max(0, z.count.value), z.count.sd);
  });

  const all = [...state, { id: GROUNDS_ZONE_ID, m: Math.max(0, groundsPrior.mean), v: Math.max(1, groundsPrior.sd) ** 2 }];
  const sumV = all.reduce((s, z) => s + z.v, 0);
  const gap = N - all.reduce((s, z) => s + z.m, 0);
  const denom = sumV + Math.max(1, input.total.sd) ** 2;
  for (const z of all) {
    z.m = Math.max(0, z.m + (z.v / denom) * gap);
    z.v = Math.max(0, z.v - (z.v * z.v) / denom);
  }
  return all.map((z) => ({ zoneId: z.id, mean: Math.round(z.m), sd: Math.round(Math.sqrt(z.v)) }));
}

/** Gate total sd by source: turnstiles are tight, check-in-only loose (and looser with low confidence) */
export function gateTotalSd(a: SiteAttendanceState): number {
  const rel = a.source === 'turnstile' ? 0.02 : a.source === 'checkin_only' ? 0.1 : 0.05;
  return Math.max(50, a.insideCount * rel * (1 + 2 * (1 - a.confidence)));
}

export interface StageLike {
  stageId: string;
  expectedExitCrowd: number;
}

/**
 * Exit crowd per stage. A live zone estimate wins (estimated crowd x the stage's exit fraction, from
 * expectedExitCrowd / nominal crowd); otherwise the constant scaled by the attendance multiplier.
 */
export function stageExitCrowds(stages: readonly StageLike[], attendance: SiteAttendanceState | null | undefined, zones?: ZoneEstimate[] | null): Record<string, number> {
  const mult = attendanceDemandMultiplier(attendance);
  const byId = Object.fromEntries((zones ?? []).map((z) => [z.zoneId, z]));
  const out: Record<string, number> = {};
  for (const st of stages) {
    const z = byId[st.stageId];
    const nominal = NOMINAL_STAGE_CROWD[st.stageId];
    out[st.stageId] = z && nominal ? Math.round(z.mean * (st.expectedExitCrowd / nominal)) : st.expectedExitCrowd * mult;
  }
  return out;
}

/** The view the store publishes */
export function attendanceView(stages: readonly StageLike[], a: SiteAttendanceState, zones?: ZoneEstimate[] | null): SiteAttendanceView {
  return {
    ...a,
    demandMultiplier: attendanceDemandMultiplier(a),
    stageExitCrowd: stageExitCrowds(stages, a, zones),
    zoneEstimated: !!zones?.length,
    simulated: a.source === 'simulated',
  };
}

/** Stage zone priors for the estimator: nominal stage crowd x occupancy */
export function stageZonePriors(a: SiteAttendanceState): ZoneInput[] {
  return Object.entries(NOMINAL_STAGE_CROWD).map(([zoneId, nominal]) => {
    const mean = nominal * a.occupancyRatio;
    return { zoneId, prior: { mean, sd: Math.max(100, mean * 0.35) } };
  });
}
