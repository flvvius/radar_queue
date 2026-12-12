import { describe, expect, it } from 'vitest';
import {
  applyObservation,
  applyObservations,
  createObservationState,
  toLastObservation,
  venueView,
  type Observation,
} from '../src/engine/observations';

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
