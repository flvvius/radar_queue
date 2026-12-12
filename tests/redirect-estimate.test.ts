import { describe, expect, it } from 'vitest';
import type { VenueLiveState } from '../src/engine/types';
import { VENUE_BY_ID, walkSecBetween } from '../src/engine/nibiru-venues';
import { estimateRedirect, netRedirectMinutes } from '../src/engine/redirect-estimate';

function flat(id: string, wait: number): VenueLiveState {
  return {
    id,
    waitMin: wait,
    effectiveWaitMin: wait,
    waitVelocityPerMin: 0,
    posTapsPerMin: 12,
    arrivalRatePerMin: 12,
    serviceEfficiencyEta: 1,
    outageProb: 0.01,
    queueLengthEst: 70,
    severity: 'build',
    opStatus: 'open',
    staffOverride: 'none',
    flikSamples: 4,
    checkinCount15m: 12,
    frictionCounts: { queue_surge: 0, stock_out: 0, heat_water: 0, pos_offline: 0 },
    atRiskGmvEurPerHr: 0,
    waitForecastT15NoAction: wait,
    waitForecastT15Capped: wait,
    incomingPrewarmCount: 0,
    incomingPrewarmUnder3m: 0,
    incomingSquadsCount: 0,
  };
}

describe('redirect net estimate', () => {
  it('says "Câștigi 8 min" for a 20-min stay vs 4 min walk + 8 min wait, and suppresses it when the target grows to 17', () => {
    const ok = netRedirectMinutes({ stayWalkMin: 0, stayWaitAt: () => 20, switchWalkMin: 4, switchWaitAt: () => 8 });
    expect(ok).toMatchObject({ supported: true, netMin: 8, eligible: true, displayMin: 8 });

    // The forecast at arrival (t = 4) is what counts, not the wait now.
    const grows = netRedirectMinutes({
      stayWalkMin: 0,
      stayWaitAt: () => 20,
      switchWalkMin: 4,
      switchWaitAt: (t) => (t >= 4 ? 17 : 8),
    });
    expect(grows.netMin).toBe(-1);
    expect(grows.eligible).toBe(false);
    expect(grows.displayMin).toBeNull();
  });

  it('compares before rounding at the 3-minute cutoff', () => {
    const below = netRedirectMinutes({ stayWalkMin: 0, stayWaitAt: () => 12, switchWalkMin: 2.6, switchWaitAt: () => 6.5 });
    expect(below.netMin).toBeCloseTo(2.9);
    expect(below.eligible).toBe(false);
    expect(below.displayMin).toBeNull();

    const at = netRedirectMinutes({ stayWalkMin: 0, stayWaitAt: () => 12, switchWalkMin: 2.5, switchWaitAt: () => 6.5 });
    expect(at).toMatchObject({ eligible: true, displayMin: 3 });
  });

  it('makes no claim when a forecast is missing', () => {
    const origin = VENUE_BY_ID['bar-nord'];
    const target = VENUE_BY_ID['sunset-bar'];
    const missing = estimateRedirect({
      startId: origin.id,
      origin,
      originState: flat(origin.id, 20),
      target,
      targetState: undefined,
    });
    expect(missing).toMatchObject({ supported: false, eligible: false, displayMin: null });

    const nan = netRedirectMinutes({ stayWalkMin: 0, stayWaitAt: () => 20, switchWalkMin: 3, switchWaitAt: () => Number.NaN });
    expect(nan).toMatchObject({ supported: false, eligible: false, displayMin: null });
  });

  it('starts both options from where the fan actually is, counting each walk once', () => {
    const origin = VENUE_BY_ID['bar-nord'];
    const target = VENUE_BY_ID['sunset-bar'];
    const startId = 'motans-bar';
    const est = estimateRedirect({
      startId,
      origin,
      originState: flat(origin.id, 20),
      target,
      targetState: flat(target.id, 8),
    });
    const toOrigin = walkSecBetween(startId, origin.id) / 60;
    const toTarget = walkSecBetween(startId, target.id) / 60;
    expect(est.stayMin).toBeCloseTo(toOrigin + 20);
    expect(est.switchMin).toBeCloseTo(toTarget + 8);
    expect(est.netMin).toBeCloseTo(20 + toOrigin - 8 - toTarget);
    // Not the Origin -> Target walk the old code charged a fan who never stood at the Origin bar.
    const oldNet = 20 - 8 - walkSecBetween(origin.id, target.id) / 60;
    expect(est.netMin).not.toBeCloseTo(oldNet);
  });
});
