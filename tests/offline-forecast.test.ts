import { describe, expect, it } from 'vitest';
import {
  applyOfflineFallbackToSnapshot,
  applyOfflineTimetableFallback,
  classifyOfflineSeverity,
  type OfflineWorldSnapshot,
} from '../src/engine/offline-forecast';
import { NIBIRU_VENUES, counterMinOf } from '../src/engine/nibiru-venues';
import type { RadarWorldState, VenueLiveState } from '../src/engine/types';

function makeVenue(id: string, overrides: Partial<VenueLiveState> = {}): VenueLiveState {
  const node = NIBIRU_VENUES.find((v) => v.id === id);
  const wait = overrides.waitMin ?? (node?.kind === 'stage' ? 0 : Math.max(1, counterMinOf(node) + 1));
  return {
    id,
    waitMin: wait,
    effectiveWaitMin: overrides.effectiveWaitMin ?? wait,
    waitVelocityPerMin: 0,
    posTapsPerMin: 8,
    arrivalRatePerMin: 8,
    serviceEfficiencyEta: 1,
    outageProb: 0.02,
    queueLengthEst: 10,
    severity: 'clear',
    opStatus: 'open',
    staffOverride: 'none',
    flikSamples: 0,
    checkinCount15m: 0,
    frictionCounts: { queue_surge: 0, stock_out: 0, heat_water: 0, pos_offline: 0 },
    atRiskGmvEurPerHr: 0,
    waitForecastT15NoAction: wait,
    waitForecastT15Capped: wait,
    incomingPrewarmCount: 0,
    incomingPrewarmUnder3m: 0,
    incomingSquadsCount: 0,
    ...overrides,
  };
}

function makeVenues(overrides: Record<string, Partial<VenueLiveState>> = {}): Record<string, VenueLiveState> {
  return Object.fromEntries(NIBIRU_VENUES.map((n) => [n.id, makeVenue(n.id, overrides[n.id])]));
}

function makeSnapshot(overrides: Partial<OfflineWorldSnapshot> = {}): OfflineWorldSnapshot {
  const base: RadarWorldState = {
    tick: 10,
    serverTimeMs: 1_700_000_000_000,
    simClockLabel: '22:55',
    mode: 'surge',
    surgeActive: false,
    ambientTempC: 27,
    heatwaveActive: false,
    simulatedOffline: false,
    ed25519PublicKeyHex: '',
    venues: makeVenues(),
    forecast: [],
    proposedCampaign: null,
    activeCampaign: null,
    vouchers: [],
    squads: {},
    pings: [],
    sponsorAuction: [],
    whatIfSummary: {} as RadarWorldState['whatIfSummary'],
    kpis: {
      worstWaitMin: 3,
      atRiskGmvEurPerHr: 0,
      directVerifiedGmvEur: 0,
      netIncrementalGmvEur: 0,
      sponsorDiscountSpendEur: 0,
      mediaFeeRevenueEur: 0,
      totalSponsorSpendEur: 0,
      directRoasAllIn: 0,
      netRoasAllIn: 0,
      allInCpaEur: 0,
      verifiedRedemptions: 0,
      offlineVerifiedRedemptions: 0,
      fansShifted: 0,
      modeled: true,
    },
    lastAlertRo: null,
  };
  return { ...base, ...overrides };
}

describe('offline-forecast', () => {
  it('aligns severity thresholds with server (paused > outage >= 0.5 > jam >= 9 > build >= 5 > clear)', () => {
    expect(classifyOfflineSeverity('open', 0.02, 4.9)).toBe('clear');
    expect(classifyOfflineSeverity('open', 0.02, 5.0)).toBe('build');
    expect(classifyOfflineSeverity('open', 0.02, 8.9)).toBe('build');
    expect(classifyOfflineSeverity('open', 0.02, 9.0)).toBe('jam');
    expect(classifyOfflineSeverity('open', 0.5, 2.0)).toBe('outage');
    expect(classifyOfflineSeverity('paused_pos', 0.9, 25.0)).toBe('paused');

    const snap = makeSnapshot({
      simClockLabel: '23:05',
      venues: makeVenues({
        'sunset-bar': { waitMin: 3, effectiveWaitMin: 3, outageProb: 0.85, severity: 'outage' },
        'beer-garden': { waitMin: 4, effectiveWaitMin: 4, opStatus: 'paused_ice', severity: 'paused' },
      }),
    });
    const out = applyOfflineFallbackToSnapshot(snap, 300);
    expect(out.venues['sunset-bar'].severity).toBe('outage');
    expect(out.venues['beer-garden'].severity).toBe('paused');
    expect(out.venues['sunset-bar'].isOfflineEstimate).toBe(true);
  });

  it('uses actual sim clock and stage schedule instead of assuming 5 min to set end', () => {
    // 22:55 + 3 min -> 22:58 (before 23:00 Arena end): no phantom surge yet
    const preEnd = applyOfflineFallbackToSnapshot(makeSnapshot({ simClockLabel: '22:55' }), 180);
    expect(preEnd.simClockLabel).toBe('22:58');
    expect(preEnd.venues['bar-nord'].severity).toBe('clear');

    // 22:55 + 11 min -> 23:06 (6 min after Arena end): Bar Nord jams
    const postArena = applyOfflineFallbackToSnapshot(makeSnapshot({ simClockLabel: '22:55' }), 660);
    expect(postArena.simClockLabel).toBe('23:06');
    expect(postArena.venues['bar-nord'].effectiveWaitMin).toBeGreaterThanOrEqual(20);
    expect(postArena.venues['bar-nord'].severity).toBe('jam');
    expect(postArena.kpis.worstWaitMin).toBe(postArena.venues['bar-nord'].effectiveWaitMin);

    // 00:15 + 10 min -> 00:25 (long after 23:00 & 23:30 sets): stays calm, no fabricated surge
    const lateNight = applyOfflineFallbackToSnapshot(makeSnapshot({ simClockLabel: '00:15' }), 600);
    expect(lateNight.simClockLabel).toBe('00:25');
    expect(lateNight.venues['bar-nord'].effectiveWaitMin).toBeLessThan(5);
    expect(lateNight.venues['bar-nord'].severity).toBe('clear');

    // 23:25 + 15 min -> 23:40 (10 min after Center Stage 23:30 end): Sunset Bar peaks on its own schedule
    const postCenter = applyOfflineFallbackToSnapshot(makeSnapshot({ simClockLabel: '23:25' }), 900);
    expect(postCenter.simClockLabel).toBe('23:40');
    expect(postCenter.venues['sunset-bar'].effectiveWaitMin).toBeGreaterThanOrEqual(8.5);
  });

  it('honors simSec, setEndSimSec, setDelayMin, promenade mode, and avoids double-counting at dt=0', () => {
    // Continuous at dt=0 right during an active surge (23:02, Arena ended 2 min ago, Bar Nord at 16 min)
    const midSurge = makeSnapshot({
      simClockLabel: '23:02',
      simSec: 420,
      setEndSimSec: 300,
      surgeActive: true,
      venues: makeVenues({ 'bar-nord': { waitMin: 16, effectiveWaitMin: 16, severity: 'jam' } }),
    });
    const atZero = applyOfflineFallbackToSnapshot(midSurge, 0);
    expect(atZero.venues['bar-nord'].waitMin).toBe(16);

    // Going offline keeps what the fan just saw: the growth trend (effective > raw) and a line over 40 min.
    const rising = makeSnapshot({
      simClockLabel: '23:02',
      simSec: 420,
      setEndSimSec: 300,
      surgeActive: true,
      venues: makeVenues({
        'bar-nord': { waitMin: 10, effectiveWaitMin: 17.5, severity: 'jam' },
        'sunset-bar': { waitMin: 55, effectiveWaitMin: 58, severity: 'jam' },
      }),
    });
    const risingAt0 = applyOfflineFallbackToSnapshot(rising, 0);
    expect(risingAt0.venues['bar-nord'].effectiveWaitMin).toBeGreaterThanOrEqual(17);
    expect(risingAt0.venues['sunset-bar'].waitMin).toBeGreaterThanOrEqual(54);

    // Delayed set (+15 min -> Arena ends at 23:15 instead of 23:00): calm at 23:05, jammed at 23:22
    const delayed = makeSnapshot({ simClockLabel: '22:55', simSec: 0, setDelayMin: 15 });
    const at2305 = applyOfflineFallbackToSnapshot(delayed, 600);
    expect(at2305.venues['bar-nord'].severity).toBe('clear');
    const at2322 = applyOfflineFallbackToSnapshot(delayed, 27 * 60);
    expect(at2322.venues['bar-nord'].severity).toBe('jam');

    // Promenade mode suppresses stage surge waves
    const prom = makeSnapshot({ simClockLabel: '22:55', mode: 'promenade', surgeActive: false });
    const promOut = applyOfflineFallbackToSnapshot(prom, 660);
    expect(promOut.venues['bar-nord'].severity).toBe('clear');

    // Omitting elapsedOfflineSec derives it from last snapshot timestamp (serverTimeMs)
    const fromTime = applyOfflineFallbackToSnapshot(
      makeSnapshot({ simClockLabel: '22:55', serverTimeMs: 1_000_000 }),
      undefined,
      { nowMs: 1_000_000 + 660_000 },
    );
    expect(fromTime.simClockLabel).toBe('23:06');
    expect(fromTime.venues['bar-nord'].severity).toBe('jam');
  });

  it('keeps legacy 3-arg applyOfflineTimetableFallback API usable with distinct stage offsets', () => {
    const venues = makeVenues();
    // 10 min offline with 5 min until Arena end -> Arena wave hits Bar Nord, Center Stage (+30m) has not started
    const out = applyOfflineTimetableFallback(venues, 600, 5);
    expect(out['bar-nord'].severity).toBe('jam');
    expect(out['sunset-bar'].effectiveWaitMin).toBeLessThan(6);
    expect(out['bar-nord'].isOfflineEstimate).toBe(true);
  });
});
