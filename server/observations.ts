/**
 * POST /api/v1/observations/batch: typed sensor / staff observations.
 * Sensor, operator and scanner sessions only. Each item gets an outcome; the response carries the new cursor.
 * Accepted rows go to their own `observations` table inside one transaction; the in-memory reducer state is
 * swapped and onSnapshot fires only after COMMIT. Restart hydrates the reducer from the table.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import {
  applyObservations,
  createObservationState,
  observedVenues,
  type Observation,
  type ObservationOutcome,
  type ObservationState,
  type VenueObservedView,
} from '../src/engine/observations.js';

export interface ObservationSession {
  role: 'fan' | 'operator' | 'scanner' | 'sponsor' | 'sensor';
  subjectId: string;
  venueId?: string;
}

export interface ObservationSnapshot {
  cursor: number;
  atMs: number;
  venues: Record<string, VenueObservedView>;
}

export interface ObservationRouteDeps {
  db: DatabaseSync;
  now: () => number;
  getSession: (req: FastifyRequest) => ObservationSession | null;
  onSnapshot?: (state: ObservationSnapshot) => void;
}

export interface ObservationRoutes {
  getState(): ObservationState;
  snapshot(nowMs?: number): ObservationSnapshot;
}

const MAX_BATCH = 500;
const WRITER_ROLES = new Set<ObservationSession['role']>(['sensor', 'operator', 'scanner']);

type ItemResult = ({ index: number } & ObservationOutcome) | { index: number; status: 'forbidden'; reason: string };

export function registerObservationRoutes(app: FastifyInstance, deps: ObservationRouteDeps): ObservationRoutes {
  const { db } = deps;
  db.exec(`
    CREATE TABLE IF NOT EXISTS observations (
      seq INTEGER PRIMARY KEY,
      source_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      venue_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      value_json TEXT NOT NULL,
      quality TEXT NOT NULL,
      observed_at_ms INTEGER NOT NULL,
      received_at_ms INTEGER NOT NULL,
      submitted_by TEXT NOT NULL,
      UNIQUE (source_id, event_id)
    );
    CREATE INDEX IF NOT EXISTS observations_venue_time ON observations (venue_id, observed_at_ms);
  `);

  // hydrate in original receipt order so seq / cursor match the table
  let state = createObservationState();
  const rows = db
    .prepare('SELECT source_id, event_id, venue_id, kind, value_json, quality, observed_at_ms FROM observations ORDER BY seq')
    .all() as Array<Record<string, string | number>>;
  const stored: Observation[] = rows.map((r) => ({
    sourceId: String(r.source_id),
    eventId: String(r.event_id),
    venueId: String(r.venue_id),
    kind: String(r.kind) as Observation['kind'],
    value: JSON.parse(String(r.value_json)),
    quality: String(r.quality) as Observation['quality'],
    observedAt: Number(r.observed_at_ms),
  }));
  // rows were validated against their receipt time when written; replay them as one batch
  if (stored.length) state = applyObservations(state, stored, Number.MAX_SAFE_INTEGER).state;

  const insert = db.prepare(
    `INSERT INTO observations (seq, source_id, event_id, venue_id, kind, value_json, quality, observed_at_ms, received_at_ms, submitted_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const snapshot = (nowMs = deps.now()): ObservationSnapshot => ({
    cursor: state.cursor,
    atMs: nowMs,
    venues: observedVenues(state, nowMs),
  });

  /** Scope: venue-bound sessions write only their venue; sensors only as their own source and never staff status. */
  const scopeError = (s: ObservationSession, o: Record<string, unknown>): string | null => {
    if (s.venueId && o.venueId !== s.venueId) return 'venue outside session scope';
    if (s.role === 'sensor') {
      if (o.sourceId !== s.subjectId) return 'sensor may only submit as its own source';
      if (o.kind === 'staff_status') return 'staff status requires a staff session';
    }
    return null;
  };

  app.post('/api/v1/observations/batch', async (req, reply) => {
    const session = deps.getSession(req);
    if (!session) return reply.code(401).send({ error: 'session required' });
    if (!WRITER_ROLES.has(session.role)) return reply.code(403).send({ error: 'sensor, operator or scanner session required' });
    const body = req.body as { observations?: unknown } | null;
    const items = body && Array.isArray(body.observations) ? body.observations : null;
    if (!items) return reply.code(400).send({ error: 'observations array required' });
    if (items.length > MAX_BATCH) return reply.code(413).send({ error: `at most ${MAX_BATCH} observations per batch` });

    const receivedAt = deps.now();
    const results: ItemResult[] = new Array(items.length);
    const allowed: { index: number; o: Observation }[] = [];
    items.forEach((raw, index) => {
      const err = raw && typeof raw === 'object' ? scopeError(session, raw as Record<string, unknown>) : null;
      if (err) results[index] = { index, status: 'forbidden', reason: err };
      else allowed.push({ index, o: raw as Observation });
    });

    const r = applyObservations(
      state,
      allowed.map((x) => x.o),
      receivedAt,
    );
    const accepted: Observation[] = [];
    r.outcomes.forEach((outcome, k) => {
      results[allowed[k].index] = { index: allowed[k].index, ...outcome };
      if (outcome.status === 'accepted') accepted.push(allowed[k].o);
    });

    if (accepted.length) {
      db.exec('BEGIN IMMEDIATE');
      try {
        r.outcomes.forEach((outcome, k) => {
          if (outcome.status !== 'accepted') return;
          const o = allowed[k].o;
          insert.run(outcome.seq, o.sourceId, o.eventId, o.venueId, o.kind, JSON.stringify(o.value), o.quality, o.observedAt, receivedAt, `${session.role}:${session.subjectId}`);
        });
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        req.log.error(e, 'observation batch failed');
        return reply.code(500).send({ error: 'could not store observations; retry the batch' });
      }
      state = r.state;
      deps.onSnapshot?.(snapshot(receivedAt));
    }
    return { cursor: state.cursor, results };
  });

  return { getState: () => state, snapshot };
}
