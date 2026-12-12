import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { DatabaseSync } from 'node:sqlite';
import {
  applyObservation,
  applyObservations,
  createObservationState,
  toLastObservation,
  venueView,
  type Observation,
} from '../src/engine/observations';
import { registerObservationRoutes, type ObservationSession } from '../server/observations';

const T0 = 1_800_000_000_000;
const obs = (o: Partial<Observation> & Pick<Observation, 'eventId' | 'kind' | 'observedAt' | 'value'>): Observation => ({
  sourceId: 'cam-1',
  venueId: 'bar-nord',
  quality: 'good',
  ...o,
});

describe('observation reducer', () => {
  it('silent feed -> unknown, staff pause -> paused, late old packet cannot reopen', () => {
    let s = createObservationState();
    s = applyObservation(s, obs({ eventId: 'h1', kind: 'heartbeat', observedAt: T0, value: 1 }), T0).state;
    expect(venueView(s, 'bar-nord', T0 + 10_000).status).toBe('open');
    expect(venueView(s, 'bar-nord', T0 + 5 * 60_000).status).toBe('unknown');

    const pause = obs({ sourceId: 'staff-7', eventId: 'p1', kind: 'staff_status', observedAt: T0 + 5 * 60_000, value: 'paused' });
    s = applyObservation(s, pause, T0 + 5 * 60_000).state;
    expect(venueView(s, 'bar-nord', T0 + 5 * 60_000).status).toBe('paused');

    // an older staff "open" and fresh-looking sensor data arrive late
    const late = applyObservations(
      s,
      [
        obs({ sourceId: 'staff-7', eventId: 'o0', kind: 'staff_status', observedAt: T0 + 60_000, value: 'open' }),
        obs({ eventId: 'h2', kind: 'heartbeat', observedAt: T0 + 2 * 60_000, value: 1 }),
        obs({ eventId: 'h3', kind: 'heartbeat', observedAt: T0 + 6 * 60_000, value: 1 }),
      ],
      T0 + 6 * 60_000,
    ).state;
    expect(venueView(late, 'bar-nord', T0 + 6 * 60_000).status).toBe('paused');
    // only a newer staff clearance reopens
    const cleared = applyObservation(
      late,
      obs({ sourceId: 'staff-7', eventId: 'o1', kind: 'staff_status', observedAt: T0 + 7 * 60_000, value: 'open' }),
      T0 + 7 * 60_000,
    ).state;
    expect(venueView(cleared, 'bar-nord', T0 + 7 * 60_000).status).toBe('open');
  });

  it('dedupes retries, inserts out of order into the original minute, prefers fresh manual over weak camera', () => {
    let s = createObservationState();
    const cam = obs({ eventId: 'c1', kind: 'camera_count', observedAt: T0 + 90_000, value: 30, quality: 'weak' });
    s = applyObservation(s, cam, T0 + 90_000).state;
    const again = applyObservation(s, cam, T0 + 95_000);
    expect(again.outcome.status).toBe('duplicate');
    expect(again.state).toBe(s);
    expect(applyObservation(s, { ...cam, value: 31 }, T0 + 95_000).outcome.status).toBe('conflict');

    const manual = obs({ sourceId: 'staff-7', eventId: 'm1', kind: 'manual_count', observedAt: T0 + 70_000, value: 22 });
    s = applyObservation(s, manual, T0 + 100_000).state;
    expect(s.log['bar-nord'].map((o) => o.eventId)).toEqual(['m1', 'c1']);
    expect(s.minutes['bar-nord'][Math.floor((T0 + 70_000) / 60_000) * 60_000]).toMatchObject({ manualCount: 22, cameraCount: 30 });
    const v = venueView(s, 'bar-nord', T0 + 100_000);
    expect(v).toMatchObject({ queueCount: 22, queueSource: 'manual' });
    expect(toLastObservation(v)).toEqual({ source: 'manual', observedAtMs: T0 + 70_000, count: 22 });
  });
});

describe('POST /api/v1/observations/batch', () => {
  it('duplicate observation has one effect; fans are refused; snapshot after commit', async () => {
    const db = new DatabaseSync(':memory:');
    const app = Fastify();
    let role: ObservationSession['role'] = 'sensor';
    const snaps: number[] = [];
    const routes = registerObservationRoutes(app, {
      db,
      now: () => T0,
      getSession: () => ({ role, subjectId: 'cam-1', venueId: 'bar-nord' }),
      onSnapshot: (s) => snaps.push(s.cursor),
    });
    const item = obs({ eventId: 'e1', kind: 'camera_count', observedAt: T0 - 1000, value: 12 });
    const post = (observations: unknown[]) => app.inject({ method: 'POST', url: '/api/v1/observations/batch', payload: { observations } });

    const first = await post([item, item, { ...item, eventId: 'e2', venueId: 'sunset-bar' }]);
    expect(first.statusCode).toBe(200);
    expect(first.json().results.map((r: { status: string }) => r.status)).toEqual(['accepted', 'duplicate', 'forbidden']);
    const retry = await post([item]);
    expect(retry.json()).toMatchObject({ cursor: 1, results: [{ status: 'duplicate' }] });
    expect((db.prepare('SELECT COUNT(*) AS n FROM observations').get() as { n: number }).n).toBe(1);
    expect(snaps).toEqual([1]);
    expect(routes.snapshot().venues['bar-nord'].queueCount).toBe(12);

    role = 'fan';
    expect((await post([{ ...item, eventId: 'e3' }])).statusCode).toBe(403);

    // restart hydrates the same cursor
    const app2 = Fastify();
    const again = registerObservationRoutes(app2, { db, now: () => T0, getSession: () => null });
    expect(again.getState().cursor).toBe(1);
  });
});
