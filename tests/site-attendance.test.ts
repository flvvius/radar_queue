import { describe, expect, it } from 'vitest';
import {
  GROUNDS_ZONE_ID,
  attendanceDemandMultiplier,
  buildAttendance,
  estimateZoneCrowds,
  simulatedAttendance,
  solveLogRelativeSizes,
  stageExitCrowds,
} from '../src/engine/site-attendance';
import { STAGE_SCHEDULE } from '../src/engine/nibiru-venues';
import { PRE_WAVE_OFFSETS_MIN, suggestSurgeCampaigns, type SurgeInput } from '../src/engine/surge-suggestions';
import { MAX_TARGET_WAIT_MIN } from '../src/engine/water-filling';

describe('site attendance (issue #84)', () => {
  it('30% occupancy with high confidence scales demand and stage exit crowds down proportionally', () => {
    const a = buildAttendance({ checkedIn: 9000, checkedOut: 0, peakCapacity: 30000, source: 'turnstile', updatedAtMs: 0, confidence: 1 });
    expect(a.insideCount).toBe(9000);
    expect(a.occupancyRatio).toBeCloseTo(0.3);
    expect(attendanceDemandMultiplier(a)).toBeCloseTo(0.3);
    const exits = stageExitCrowds(STAGE_SCHEDULE, a);
    expect(exits['nibiru-arena']).toBeCloseTo(5000 * 0.3);
    expect(exits['center-stage']).toBeCloseTo(2400 * 0.3);
  });

  it('absent attendance or zero confidence keeps exact 1.0x parity', () => {
    expect(attendanceDemandMultiplier(undefined)).toBe(1);
    expect(attendanceDemandMultiplier(null)).toBe(1);
    expect(attendanceDemandMultiplier({ occupancyRatio: 0.2, confidence: 0 })).toBe(1);
    expect(stageExitCrowds(STAGE_SCHEDULE, null)).toEqual({ 'nibiru-arena': 5000, 'center-stage': 2400 });
  });

  it('check-in-only late at night lowers confidence and damps the over-count drift', () => {
    const early = buildAttendance({ checkedIn: 33000, peakCapacity: 30000, source: 'checkin_only', updatedAtMs: 0, clockMin: 21 * 60 });
    const late = buildAttendance({ checkedIn: 33000, peakCapacity: 30000, source: 'checkin_only', updatedAtMs: 0, clockMin: 60 }); // 01:00
    const turnstile = buildAttendance({ checkedIn: 33000, peakCapacity: 30000, source: 'turnstile', updatedAtMs: 0, clockMin: 60 });
    expect(late.confidence).toBeLessThan(early.confidence);
    expect(late.confidence).toBeLessThan(0.5);
    expect(attendanceDemandMultiplier(late)).toBeLessThan(attendanceDemandMultiplier(turnstile));
    expect(attendanceDemandMultiplier(late)).toBeLessThan(1.05);
  });

  it('the demo ramp is labelled simulated and sold out during the headliner (1.0x)', () => {
    const at2255 = simulatedAttendance(22 * 60 + 55, 0);
    expect(at2255.source).toBe('simulated');
    expect(at2255.occupancyRatio).toBe(1);
    expect(attendanceDemandMultiplier(at2255)).toBe(1);
    expect(simulatedAttendance(18 * 60, 0).occupancyRatio).toBeCloseTo(0.3);
    const night = simulatedAttendance(60, 0);
    expect(night.occupancyRatio).toBeLessThan(0.8);
    expect(night.checkedIn - night.checkedOut).toBe(night.insideCount);
  });
});

describe('zone crowd estimator (issue #84)', () => {
  it('pairwise ratios are solved in log space: exact on clean ratios, geometric (not arithmetic) on conflicting ones', () => {
    const clean = solveLogRelativeSizes(['a', 'b', 'c'], {}, [
      { a: 'a', b: 'b', ratio: 2 },
      { a: 'b', b: 'c', ratio: 2 },
      { a: 'a', b: 'c', ratio: 4 },
    ]);
    expect(Math.exp(clean.a! - clean.b!)).toBeCloseTo(2, 6);
    expect(Math.exp(clean.a! - clean.c!)).toBeCloseTo(4, 6);
    // two readings of a/b: 4 and 1 -> geometric mean 2 (arithmetic would give 2.5)
    const noisy = solveLogRelativeSizes(['a', 'b'], {}, [
      { a: 'a', b: 'b', ratio: 4 },
      { a: 'a', b: 'b', ratio: 1 },
    ]);
    expect(Math.exp(noisy.a! - noisy.b!)).toBeCloseTo(2, 6);
    // a/b = 2 and b/a = 0.5 agree: no upward bias
    const sym = solveLogRelativeSizes(['a', 'b'], {}, [
      { a: 'a', b: 'b', ratio: 2 },
      { a: 'b', b: 'a', ratio: 0.5 },
    ]);
    expect(Math.exp(sym.a! - sym.b!)).toBeCloseTo(2, 6);
  });

  it('the grounds_transit residual keeps monitored zones from absorbing unmonitored attendees', () => {
    const est = estimateZoneCrowds({
      total: { value: 20000, sd: 400 },
      zones: [
        { zoneId: 'arena', prior: { mean: 8000, sd: 3000 }, count: { value: 8000, sd: 300 } },
        { zoneId: 'central', prior: { mean: 4000, sd: 1500 }, count: { value: 4000, sd: 200 } },
      ],
      grounds: { mean: 5000, sd: 4000 },
    });
    const by = Object.fromEntries(est.map((z) => [z.zoneId, z.mean]));
    expect(by[GROUNDS_ZONE_ID]).toBeGreaterThan(7000);
    expect(Math.abs(by.arena - 8000)).toBeLessThan(400);
    expect(Math.abs(by.central - 4000)).toBeLessThan(250);
    expect(by.arena + by.central + by[GROUNDS_ZONE_ID]).toBeGreaterThan(19000);
  });

  it('a 5x corrupted signal in one zone does not collapse the healthy zones', () => {
    const truth = { arena: 9000, central: 4000, food: 2000, camp: 3000 };
    const N = 22000; // 4000 on the grounds
    const zones = Object.entries(truth).map(([zoneId, n]) => ({
      zoneId,
      prior: { mean: n * 1.05, sd: n * 0.35 },
      signal: (zoneId === 'food' ? 5 : 1) * n * 0.01,
    }));
    const est = Object.fromEntries(estimateZoneCrowds({ total: { value: N, sd: 400 }, zones }).map((z) => [z.zoneId, z.mean]));
    for (const id of ['arena', 'central', 'camp'] as const) expect(Math.abs(est[id] - truth[id]) / truth[id]).toBeLessThan(0.12);
    // a hard normalization by N would have cut the arena by ~15%, more than the soft estimate's error
    const signals = zones.reduce((s, z) => s + z.signal, 0);
    const hardArena = (zones[0].signal / signals) * N;
    expect(hardArena).toBeLessThan(truth.arena * 0.88);
    expect(Math.abs(est.arena - truth.arena)).toBeLessThan(Math.abs(hardArena - truth.arena));
  });

  it('a live stage estimate drives the exit crowd instead of the constant', () => {
    const exits = stageExitCrowds(STAGE_SCHEDULE, null, [{ zoneId: 'nibiru-arena', mean: 9000, sd: 500 }]);
    expect(exits['nibiru-arena']).toBe(2500); // 9000 x 5000/18000
    expect(exits['center-stage']).toBe(2400);
  });
});

describe('high-saturation pre-wave nudges (issue #84)', () => {
  const base = (over: Partial<SurgeInput> = {}): SurgeInput => ({
    revision: 'r1',
    nowMin: 0,
    venues: [
      { id: 'bar-nord', name: 'BAR 13', queue: 20, serviceRatePerMin: 12, status: 'open', telemetryOk: true, targetEligible: false },
      { id: 'sunset-bar', name: 'Sunset', queue: 5, serviceRatePerMin: 15, status: 'open', telemetryOk: true },
      { id: 'beer-garden', name: 'Beer Garden', queue: 10, serviceRatePerMin: 10, status: 'open', telemetryOk: true },
      { id: 'motans-bar', name: 'Motans', queue: 4, serviceRatePerMin: 7, status: 'open', telemetryOk: true },
    ],
    sets: [
      {
        stageId: 'nibiru-arena',
        label: 'Sfârșit set Arena',
        endMinute: 20,
        exitCrowd: 3000,
        shares: { 'bar-nord': 0.12, 'sunset-bar': 0.03, 'beer-garden': 0.02, 'motans-bar': 0.02 },
      },
    ],
    budgetRemainingCents: 1_000_000,
    committedCents: 0,
    walkMin: { 'nibiru-arena': { 'bar-nord': 2, 'sunset-bar': 4, 'beer-garden': 5, 'motans-bar': 3 } },
    ...over,
  });

  it('spare spatial capacity: spatial redirection stays the recommendation, even at a full site', () => {
    const s = suggestSurgeCampaigns(base({ occupancyRatio: 0.97 })).suggestions[0];
    expect(['offer', 'free']).toContain(s.recommended);
    expect(s.preWave).toBeNull();
  });

  it('every bar saturated: capped, staggered T-15/T-10/T-5 nudges bounded by spare bar capacity', () => {
    // A 9000-fan wave into four bars with no spare destination
    const i = base({ occupancyRatio: 0.95 });
    i.sets[0].exitCrowd = 9000;
    i.sets[0].shares = { 'bar-nord': 0.12, 'sunset-bar': 0.1, 'beer-garden': 0.1, 'motans-bar': 0.08 };
    i.venues = i.venues.map((v) => ({ ...v, targetEligible: false }));
    const s = suggestSurgeCampaigns(i).suggestions[0];
    expect(s.status).toBe('early_nudge');
    expect(s.recommended).toBe('early_departure_nudge');
    expect(s.allocations).toHaveLength(0);
    expect(s.maxSpendCents).toBe(0);
    const p = s.preWave!;
    expect(p.waves.map((w) => w.offsetMin)).toEqual([...PRE_WAVE_OFFSETS_MIN]);
    expect(p.waves.map((w) => w.atMinute)).toEqual([5, 10, 15]);
    const spare = i.venues.reduce((sum, v) => sum + Math.max(0, (MAX_TARGET_WAIT_MIN - v.queue / v.serviceRatePerMin) * v.serviceRatePerMin), 0);
    expect(p.spareCapacityPerWave).toBe(Math.round(spare));
    for (const w of p.waves) expect(w.people).toBeLessThanOrEqual(spare);
    expect(p.totalPeople).toBeLessThan(9000 * 0.4);
    expect(p.savedFanMinutes).toBeGreaterThan(0);
    expect(s.benefitFanMinutes).toBe(p.savedFanMinutes);
    expect(p.preWavePeakWaitMin!).toBeLessThan(p.noActionPeakWaitMin!);
    expect(p.copyRo).toMatch(/min acum vs\. ~\d+ min după set/);
  });
});

describe('store gate feed (issue #84)', () => {
  it('defaults to the simulated ramp, takes an Ops feed with zone counts, and resets', async () => {
    const { RadarStore } = await import('../server/store');
    const s = new RadarStore({ dbPath: ':memory:', autoTick: false, crowdUptake: false });
    try {
      const sim = s.snapshot().attendance!;
      expect(sim.simulated).toBe(true);
      expect(sim.demandMultiplier).toBe(1);
      expect(sim.stageExitCrowd['nibiru-arena']).toBe(5000);
      expect(s.setAttendance({ checkedIn: -1 }).ok).toBe(false);
      const r = s.setAttendance({ checkedIn: 12000, checkedOut: 3000, source: 'turnstile', zones: [{ zoneId: 'nibiru-arena', count: 5400 }] });
      expect(r.ok).toBe(true);
      const a = s.snapshot().attendance!;
      expect(a.simulated).toBe(false);
      expect(a.insideCount).toBe(9000);
      expect(a.demandMultiplier).toBeLessThan(0.5);
      expect(a.zoneEstimated).toBe(true);
      expect(a.stageExitCrowd['nibiru-arena']).toBeLessThan(2000);
      s.setAttendance({ reset: true });
      expect(s.snapshot().attendance!.simulated).toBe(true);
    } finally {
      s.close();
    }
  });
});
