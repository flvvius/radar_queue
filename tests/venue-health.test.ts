import { describe, expect, it } from 'vitest';
import {
  TELEMETRY_STALE_MS,
  acceptsNewRoutes,
  applySensorPacket,
  applyStaffStatus,
  createVenueHealth,
  evaluateVenueHealth,
  findAffectedActivePasses,
} from '../src/engine/venue-health';
import { ForecastAccuracyTracker } from '../src/engine/forecast-accuracy';

const T = 1_800_000_000_000;

describe('venue health', () => {
  it('silent feed -> unknown, staff pause sticks against old/new packets, only staff reopens', () => {
    let rec = createVenueHealth('sunset-bar', T);
    expect(rec.status).toBe('open');
    expect(evaluateVenueHealth(rec, T + TELEMETRY_STALE_MS + 1)).toBe('unknown');

    rec = applyStaffStatus(rec, 'paused', T + 200_000, 'POS căzut');
    expect(rec.status).toBe('paused');
    expect(acceptsNewRoutes(rec.status)).toBe(false);

    rec = applySensorPacket(rec, { observedAtMs: T + 10_000, posOk: true }, T + 210_000);
    expect(rec.status).toBe('paused');
    rec = applySensorPacket(rec, { observedAtMs: T + 220_000, posOk: true }, T + 220_000);
    expect(rec.status).toBe('paused');
    expect(rec.manualStatus).toBe('paused');

    rec = applyStaffStatus(rec, 'open', T + 230_000);
    expect(rec.status).toBe('open');
    expect(acceptsNewRoutes(rec.status)).toBe(true);
  });

  it('closed venue blocks routes and sensors cannot reopen it; faults flag suspected_fault', () => {
    let rec = applyStaffStatus(createVenueHealth('b', T), 'closed', T + 1);
    rec = applySensorPacket(rec, { observedAtMs: T + 5_000, posOk: true, suspectedFault: false }, T + 5_000);
    expect(rec.status).toBe('closed');
    expect(acceptsNewRoutes(rec.status)).toBe(false);

    const open = applySensorPacket(createVenueHealth('c', T), { observedAtMs: T + 1, suspectedFault: true }, T + 1);
    expect(open.status).toBe('suspected_fault');
    // an older packet does not clear newer fault state
    expect(applySensorPacket(open, { observedAtMs: T - 1, suspectedFault: false }, T + 2).status).toBe('suspected_fault');
  });

  it('findAffectedActivePasses flags held passes at non-open bars only', () => {
    const mk = (id: string, venue: string, status = 'active', exp = T + 60_000) => ({
      id, shortCode: `NIB-${id}`, targetVenueId: venue, status, deviceId: `d-${id}`, expiresAt: exp,
    });
    const alerts = findAffectedActivePasses(
      [
        mk('1', 'paused'), mk('2', 'closed'), mk('3', 'fault'), mk('4', 'unk', 'claimed'),
        mk('5', 'open'), mk('6', 'paused', 'redeemed'), mk('7', 'paused', 'active', T - 1),
      ],
      { paused: 'paused', closed: 'closed', fault: 'suspected_fault', unk: 'unknown', open: 'open' },
      T,
    );
    expect(alerts.map((a) => [a.voucherId, a.venueStatus])).toEqual([
      ['1', 'paused'], ['2', 'closed'], ['3', 'suspected_fault'], ['4', 'unknown'],
    ]);
    expect(alerts[0].message).toContain('NIB-1');
    expect(alerts[0].holderDeviceId).toBe('d-1');
  });
});

describe('forecast accuracy', () => {
  it('insufficient below 3 samples; MAE and bias at >=3', () => {
    const t = new ForecastAccuracyTracker();
    t.record({ venueId: 'a', predictedWaitMin: 10, observedWaitMin: 8, observedAtMs: T, source: 'camera' });
    t.record({ venueId: 'a', predictedWaitMin: NaN, observedWaitMin: 8, observedAtMs: T, source: 'camera' });
    t.record({ venueId: 'b', predictedWaitMin: 5, observedWaitMin: 9, observedAtMs: T + 1, source: 'scan' });
    expect(t.report().status).toBe('insufficient_data');
    expect(t.report().maeMin).toBeNull();

    t.record({ venueId: 'a', predictedWaitMin: 6, observedWaitMin: 5, observedAtMs: T + 2, source: 'manual' });
    const r = t.report();
    // errors: +2, -4, +1 -> MAE 7/3=2.3, bias -1/3=-0.3
    expect(r).toMatchObject({ status: 'ready', sampleCount: 3, maeMin: 2.3, biasMin: -0.3, lastSampleAtMs: T + 2 });
    expect(r.perVenue).toEqual([
      { venueId: 'a', sampleCount: 2, maeMin: 1.5, biasMin: 1.5 },
      { venueId: 'b', sampleCount: 1, maeMin: 4, biasMin: -4 },
    ]);

    const small = new ForecastAccuracyTracker(2);
    for (let i = 0; i < 5; i++) small.record({ venueId: 'x', predictedWaitMin: i, observedWaitMin: 0, observedAtMs: T + i, source: 'pos' });
    expect(small.report().sampleCount).toBe(2);
  });
});
