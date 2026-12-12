/**
 * Pure observation reducer (IMPLEMENTATION_PLAN "From inputs to one venue state").
 *
 * - Retries (same sourceId + eventId, same payload) are no-ops; a different payload under a used ID is a conflict.
 * - Out-of-order packets are inserted into their original minute and that minute's aggregate is rebuilt.
 * - Status: open | unknown | suspected_fault | paused | closed. A staff pause/close is never overwritten by
 *   sensor data or by an older packet; only a newer staff "open" clears it. A silent feed reads unknown.
 * - Queue occupancy prefers a fresh manual count over a weak (or stale) camera sample.
 * No wall clock: callers pass receivedAt / now in UTC ms.
 */

import type { VenueLiveState } from './types.js';

export type ObservationKind =
  | 'manual_count' // staff counted people in line
  | 'camera_count' // aggregate camera occupancy sample
  | 'served_count' // POS completions in the sample period
  | 'heartbeat' // terminal / sensor alive
  | 'pos_status' // 'ok' | 'fault' from the terminal
  | 'staff_status'; // 'open' | 'paused' | 'closed' from a person

export type VenueObservedStatus = 'open' | 'unknown' | 'suspected_fault' | 'paused' | 'closed';

export interface Observation {
  sourceId: string;
  eventId: string;
  venueId: string;
  kind: ObservationKind;
  observedAt: number;
  value: number | string;
  quality: 'good' | 'weak';
}

export interface StoredObservation extends Observation {
  receivedAt: number;
  seq: number;
}

export interface MinuteAggregate {
  minuteMs: number;
  manualCount: number | null;
  cameraCount: number | null;
  served: number;
  observations: number;
}

export interface ObservationState {
  cursor: number;
  /** `${sourceId}\u0000${eventId}` -> payload fingerprint */
  seen: Record<string, string>;
  /** Per venue, sorted by observedAt then seq */
  log: Record<string, StoredObservation[]>;
  /** Per venue, per UTC minute */
  minutes: Record<string, Record<number, MinuteAggregate>>;
}

export type ObservationOutcome =
  | { status: 'accepted'; seq: number }
  | { status: 'duplicate' }
  | { status: 'conflict'; reason: string }
  | { status: 'rejected'; reason: string };

export interface ObservationConfig {
  /** No sensor signal for this long -> unknown */
  silenceMs: number;
  /** Manual count counts as fresh this long */
  manualFreshMs: number;
  /** Camera sample older than this is weak */
  cameraStaleMs: number;
  /** Packets observed further in the future than this are rejected */
  maxClockSkewMs: number;
  /** Suspected fault: queue at least this long with zero completions over the window */
  faultQueueMin: number;
  faultWindowMs: number;
}

export const DEFAULT_OBSERVATION_CONFIG: ObservationConfig = {
  silenceMs: 120_000,
  manualFreshMs: 120_000,
  cameraStaleMs: 120_000,
  maxClockSkewMs: 60_000,
  faultQueueMin: 10,
  faultWindowMs: 180_000,
};

export interface VenueObservedView {
  venueId: string;
  status: VenueObservedStatus;
  /** Why the status is what it is */
  reason: string;
  queueCount: number | null;
  queueSource: 'manual' | 'camera' | null;
  queueObservedAt: number | null;
  /** now - queueObservedAt */
  sampleAgeMs: number | null;
  lastSignalAt: number | null;
  staffStatus: { status: string; observedAt: number; sourceId: string } | null;
}

const MINUTE = 60_000;
const SENSOR_KINDS: ObservationKind[] = ['manual_count', 'camera_count', 'served_count', 'heartbeat', 'pos_status'];
const KINDS = new Set<ObservationKind>([...SENSOR_KINDS, 'staff_status']);

export function createObservationState(): ObservationState {
  return { cursor: 0, seen: {}, log: {}, minutes: {} };
}

const keyOf = (o: Pick<Observation, 'sourceId' | 'eventId'>) => `${o.sourceId}\u0000${o.eventId}`;
const fingerprint = (o: Observation) => JSON.stringify([o.venueId, o.kind, o.observedAt, o.value, o.quality]);

/** Shape check; returns a reason or null. */
export function validateObservation(o: unknown, receivedAt: number, cfg = DEFAULT_OBSERVATION_CONFIG): string | null {
  if (!o || typeof o !== 'object') return 'not an object';
  const x = o as Record<string, unknown>;
  for (const k of ['sourceId', 'eventId', 'venueId'] as const) {
    if (typeof x[k] !== 'string' || !(x[k] as string).length || (x[k] as string).length > 128) return `${k} must be a non-empty string`;
  }
  if (!KINDS.has(x.kind as ObservationKind)) return 'unknown kind';
  if (typeof x.observedAt !== 'number' || !Number.isFinite(x.observedAt) || x.observedAt <= 0) return 'observedAt must be UTC ms';
  if (x.observedAt > receivedAt + cfg.maxClockSkewMs) return 'observedAt is in the future';
  if (x.quality !== 'good' && x.quality !== 'weak') return "quality must be 'good' or 'weak'";
  const kind = x.kind as ObservationKind;
  if (kind === 'staff_status') {
    if (!['open', 'paused', 'closed'].includes(x.value as string)) return "staff_status value must be 'open', 'paused' or 'closed'";
  } else if (kind === 'pos_status') {
    if (x.value !== 'ok' && x.value !== 'fault') return "pos_status value must be 'ok' or 'fault'";
  } else if (typeof x.value !== 'number' || !Number.isFinite(x.value) || x.value < 0 || x.value > 100_000) {
    return 'value must be a non-negative number';
  }
  return null;
}

/** Rebuild one minute's aggregate from the sorted log; `at` is any index inside that minute. */
function rebuildMinute(log: StoredObservation[], minuteMs: number, at: number): MinuteAggregate {
  const agg: MinuteAggregate = { minuteMs, manualCount: null, cameraCount: null, served: 0, observations: 0 };
  let lo = at;
  while (lo > 0 && log[lo - 1].observedAt >= minuteMs) lo--;
  for (let j = lo; j < log.length && log[j].observedAt < minuteMs + MINUTE; j++) {
    const o = log[j];
    agg.observations++;
    // log is sorted by observedAt: the last sample in the minute wins for occupancy
    if (o.kind === 'manual_count') agg.manualCount = o.value as number;
    else if (o.kind === 'camera_count') agg.cameraCount = o.value as number;
    else if (o.kind === 'served_count') agg.served += o.value as number;
  }
  return agg;
}

/** Batch-local copy-on-write: `seen` is copied once per batch, each touched venue's log/minutes once. */
function draft(state: ObservationState) {
  const d: ObservationState = { cursor: state.cursor, seen: { ...state.seen }, log: { ...state.log }, minutes: { ...state.minutes } };
  const touched = new Set<string>();
  return {
    d,
    touch(venueId: string) {
      if (touched.has(venueId)) return;
      touched.add(venueId);
      d.log[venueId] = [...(state.log[venueId] ?? [])];
      d.minutes[venueId] = { ...(state.minutes[venueId] ?? {}) };
    },
  };
}

function applyInto(
  dr: ReturnType<typeof draft>,
  o: Observation,
  receivedAt: number,
  cfg: ObservationConfig,
): ObservationOutcome {
  const invalid = validateObservation(o, receivedAt, cfg);
  if (invalid) return { status: 'rejected', reason: invalid };
  const s = dr.d;
  const key = keyOf(o);
  const fp = fingerprint(o);
  const prior = s.seen[key];
  if (prior !== undefined) {
    return prior === fp ? { status: 'duplicate' } : { status: 'conflict', reason: 'event ID reused with a different payload' };
  }
  const seq = s.cursor + 1;
  const stored: StoredObservation = {
    sourceId: o.sourceId,
    eventId: o.eventId,
    venueId: o.venueId,
    kind: o.kind,
    observedAt: o.observedAt,
    value: o.value,
    quality: o.quality,
    receivedAt,
    seq,
  };
  dr.touch(o.venueId);
  const log = s.log[o.venueId];
  // insert at its original time (stable: equal observedAt keeps arrival order)
  let i = log.length;
  while (i > 0 && log[i - 1].observedAt > stored.observedAt) i--;
  log.splice(i, 0, stored);
  const minuteMs = Math.floor(o.observedAt / MINUTE) * MINUTE;
  s.minutes[o.venueId][minuteMs] = rebuildMinute(log, minuteMs, i);
  s.cursor = seq;
  s.seen[key] = fp;
  return { status: 'accepted', seq };
}

/** Apply one observation. Returns a new state (inputs are not mutated) and the per-item outcome. */
export function applyObservation(
  state: ObservationState,
  o: Observation,
  receivedAt: number,
  cfg: ObservationConfig = DEFAULT_OBSERVATION_CONFIG,
): { state: ObservationState; outcome: ObservationOutcome } {
  const r = applyObservations(state, [o], receivedAt, cfg);
  return { state: r.state, outcome: r.outcomes[0] };
}

/** Apply a batch in order. Returns a new state (inputs are not mutated) and one outcome per item. */
export function applyObservations(
  state: ObservationState,
  batch: Observation[],
  receivedAt: number,
  cfg: ObservationConfig = DEFAULT_OBSERVATION_CONFIG,
): { state: ObservationState; outcomes: ObservationOutcome[] } {
  const dr = draft(state);
  const outcomes = batch.map((o) => applyInto(dr, o, receivedAt, cfg));
  return { state: outcomes.some((x) => x.status === 'accepted') ? dr.d : state, outcomes };
}

/** Derive one venue's status and queue estimate at `now` from the ordered log. */
export function venueView(
  state: ObservationState,
  venueId: string,
  now: number,
  cfg: ObservationConfig = DEFAULT_OBSERVATION_CONFIG,
): VenueObservedView {
  const log = (state.log[venueId] ?? []).filter((o) => o.observedAt <= now + cfg.maxClockSkewMs);
  let staff: StoredObservation | null = null;
  let manual: StoredObservation | null = null;
  let camera: StoredObservation | null = null;
  let pos: StoredObservation | null = null;
  let lastSignalAt: number | null = null;
  for (const o of log) {
    // log is ordered by observedAt, so each "latest" is the newest by observation time, not by receipt
    if (o.kind === 'staff_status') staff = o;
    else {
      lastSignalAt = o.observedAt;
      if (o.kind === 'manual_count') manual = o;
      else if (o.kind === 'camera_count') camera = o;
      else if (o.kind === 'pos_status') pos = o;
    }
  }

  // queue occupancy: fresh manual beats a weak or stale camera; otherwise the newest sample
  const manualFresh = manual && now - manual.observedAt <= cfg.manualFreshMs;
  const cameraWeak = camera && (camera.quality === 'weak' || now - camera.observedAt > cfg.cameraStaleMs);
  let q: StoredObservation | null;
  if (manualFresh && (!camera || cameraWeak)) q = manual;
  else if (manual && camera) q = camera.observedAt >= manual.observedAt ? camera : manual;
  else q = manual ?? camera;

  const view: VenueObservedView = {
    venueId,
    status: 'open',
    reason: 'fresh sensor data',
    queueCount: q ? (q.value as number) : null,
    queueSource: q ? (q.kind === 'manual_count' ? 'manual' : 'camera') : null,
    queueObservedAt: q?.observedAt ?? null,
    sampleAgeMs: q ? now - q.observedAt : null,
    lastSignalAt,
    staffStatus: staff ? { status: staff.value as string, observedAt: staff.observedAt, sourceId: staff.sourceId } : null,
  };

  if (staff && (staff.value === 'paused' || staff.value === 'closed')) {
    view.status = staff.value;
    view.reason = `staff ${staff.value}; only a newer staff clearance reopens`;
    return view;
  }
  // after a staff clearance, only evidence newer than it counts for fault detection
  const since = staff?.observedAt ?? -Infinity;
  if (lastSignalAt == null || now - lastSignalAt > cfg.silenceMs) {
    view.status = 'unknown';
    view.reason = lastSignalAt == null ? 'no sensor data' : 'feed silent';
    return view;
  }
  if (pos && pos.value === 'fault' && pos.observedAt > since) {
    view.status = 'suspected_fault';
    view.reason = 'terminal reports a fault';
    return view;
  }
  const windowStart = Math.max(since, now - cfg.faultWindowMs);
  const servedSamples = log.filter((o) => o.kind === 'served_count' && o.observedAt > windowStart);
  if (
    servedSamples.length >= 2 &&
    servedSamples.every((o) => o.value === 0) &&
    view.queueCount != null &&
    view.queueCount >= cfg.faultQueueMin &&
    (view.queueObservedAt ?? 0) > windowStart
  ) {
    view.status = 'suspected_fault';
    view.reason = 'people queued but no completions';
  }
  return view;
}

/** Views for every venue that has observations (plus any extra IDs asked for). */
export function observedVenues(
  state: ObservationState,
  now: number,
  venueIds: string[] = [],
  cfg: ObservationConfig = DEFAULT_OBSERVATION_CONFIG,
): Record<string, VenueObservedView> {
  const ids = new Set([...Object.keys(state.log), ...venueIds]);
  return Object.fromEntries([...ids].sort().map((id) => [id, venueView(state, id, now, cfg)]));
}

/** Map a view onto VenueLiveState.lastObservation (null when no queue sample exists). */
export function toLastObservation(
  view: VenueObservedView,
): NonNullable<VenueLiveState['lastObservation']> | null {
  if (view.queueCount == null || view.queueSource == null || view.queueObservedAt == null) return null;
  return { source: view.queueSource, observedAtMs: view.queueObservedAt, count: view.queueCount };
}
