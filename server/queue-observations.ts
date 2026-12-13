/**
 * Queue-count observations (camera aggregate or manual staff count).
 * Pure validation + a small dedupe / ordering tracker; RadarStore applies the
 * accepted count to the venue estimator. A count is occupancy (people in line),
 * never arrivals.
 */

export type ObservationSource = 'camera' | 'manual';

export interface QueueObservation {
  eventId: string;
  venueId: string;
  kind: 'queue_count';
  source: ObservationSource;
  value: number;
  observedAtMs: number;
}

/** Report metadata surfaced as VenueLiveState.lastObservation */
export interface LastObservation {
  source: ObservationSource;
  observedAtMs: number;
  count: number;
}

export const OBSERVATION_MAX_AGE_MS = 2 * 60_000;
/** Small allowance for a sensor clock running ahead of the server */
export const OBSERVATION_MAX_FUTURE_MS = 5_000;
export const QUEUE_COUNT_MAX = 400;
const EVENT_ID_RE = /^[A-Za-z0-9_.:-]{4,96}$/;

export type ParseResult = { ok: true; obs: QueueObservation } | { ok: false; error: string };

/** Validate shape, venue (must be a bar), range and age. `isBar` decides venue eligibility. */
export function parseQueueObservation(input: unknown, nowMs: number, isBar: (venueId: string) => boolean): ParseResult {
  if (!input || typeof input !== 'object') return { ok: false, error: 'BAD_BODY' };
  const b = input as Record<string, unknown>;
  if (b.kind !== 'queue_count') return { ok: false, error: 'BAD_KIND' };
  if (b.source !== 'camera' && b.source !== 'manual') return { ok: false, error: 'BAD_SOURCE' };
  if (typeof b.eventId !== 'string' || !EVENT_ID_RE.test(b.eventId)) return { ok: false, error: 'BAD_EVENT_ID' };
  if (typeof b.venueId !== 'string' || !isBar(b.venueId)) return { ok: false, error: 'UNKNOWN_VENUE' };
  const value = b.value;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > QUEUE_COUNT_MAX) {
    return { ok: false, error: 'BAD_VALUE' };
  }
  const at = b.observedAtMs;
  if (typeof at !== 'number' || !Number.isFinite(at)) return { ok: false, error: 'BAD_TIME' };
  if (at > nowMs + OBSERVATION_MAX_FUTURE_MS) return { ok: false, error: 'FUTURE' };
  if (nowMs - at > OBSERVATION_MAX_AGE_MS) return { ok: false, error: 'STALE' };
  return {
    ok: true,
    obs: { eventId: b.eventId, venueId: b.venueId, kind: 'queue_count', source: b.source, value, observedAtMs: Math.min(at, nowMs) },
  };
}

/**
 * Remembers accepted event IDs (dedupe) and the newest observation time per venue and source
 * (ordering). Per source: the camera feed (the demo's simulated rig included) reports every few
 * seconds, so a staff count stamped a few seconds earlier (an outbox flush, a phone clock slightly
 * behind) was dropped as out of order against it.
 */
export class ObservationTracker {
  private seen = new Map<string, number>();
  private newestByVenue = new Map<string, number>();

  /** 'duplicate' for a retried eventId, 'out_of_order' if older than the venue's newest accepted count */
  check(obs: QueueObservation): 'new' | 'duplicate' | 'out_of_order' {
    if (this.seen.has(obs.eventId)) return 'duplicate';
    const newest = this.newestByVenue.get(`${obs.venueId}|${obs.source}`);
    if (newest !== undefined && obs.observedAtMs < newest) return 'out_of_order';
    return 'new';
  }

  commit(obs: QueueObservation, nowMs: number): void {
    this.seen.set(obs.eventId, nowMs);
    this.newestByVenue.set(`${obs.venueId}|${obs.source}`, obs.observedAtMs);
    // anything older than the age window can no longer be accepted, so its ID can go
    if (this.seen.size > 2000) {
      for (const [id, t] of this.seen) if (nowMs - t > 2 * OBSERVATION_MAX_AGE_MS) this.seen.delete(id);
    }
  }

  clear(): void {
    this.seen.clear();
    this.newestByVenue.clear();
  }
}
