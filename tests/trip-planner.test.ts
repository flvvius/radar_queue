import { describe, expect, it } from 'vitest';
import type { VenueLiveState } from '../src/engine/types';
import { VENUE_BY_ID, counterMinOf, walkSecBetween } from '../src/engine/nibiru-venues';
import {
  DEFAULT_TRIP_PREFS,
  minutesBetweenClocks,
  planVenueTrip,
  planVenuesForDeadline,
  resolveDeadlineMinutes,
  sanitizeTripPrefs,
  solveTrip,
} from '../src/engine/trip-planner';

function makeLiveState(overrides: Partial<VenueLiveState> = {}): VenueLiveState {
  return {
    id: 'sunset-bar',
    waitMin: 9,
    effectiveWaitMin: 9,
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
    waitForecastT15NoAction: 9,
    waitForecastT15Capped: 9,
    incomingPrewarmCount: 0,
    incomingPrewarmUnder3m: 0,
    incomingSquadsCount: 0,
    ...overrides,
  };
}

describe('trip-planner: One More Song + Don’t Miss the Show', () => {
  it('passes the 18 / 19 / 20-minute regression boundaries from IMPLEMENTATION_PLAN.md', () => {
    const forecastLineWaitAt = (arrivalMin: number) => (arrivalMin <= 4 ? 7 : 4);
    const base = {
      walkToVenueMin: 4,
      walkToNextStageMin: 4,
      pickupDurationMin: 2,
      safetyBufferMin: 2,
      songDurationMin: 4,
      forecastLineWaitAt,
    };

    const at20 = solveTrip({ ...base, nextSetInMin: 20 });
    expect(at20.now.backMin).toBe(17);
    expect(at20.delayed.backMin).toBe(18);
    expect(at20.queueSavedMin).toBe(3);
    expect(at20.now.feasible).toBe(true);
    expect(at20.delayed.feasible).toBe(true);
    expect(at20.recommendation).toBe('stay');

    const at19 = solveTrip({ ...base, nextSetInMin: 19 });
    expect(at19.now.feasible).toBe(true);
    expect(at19.delayed.feasible).toBe(false);
    expect(at19.recommendation).toBe('leave_now');

    const at18 = solveTrip({ ...base, nextSetInMin: 18 });
    expect(at18.now.feasible).toBe(false);
    expect(at18.delayed.feasible).toBe(false);
    expect(at18.recommendation).toBe('skip');
  });

  it('compares unrounded times rather than rounded display minutes', () => {
    const res = solveTrip({
      walkToVenueMin: 4.2,
      walkToNextStageMin: 4.2,
      pickupDurationMin: 2,
      safetyBufferMin: 2,
      songDurationMin: 4,
      nextSetInMin: 19,
      // 4.2 + 7 + 2 + 4.2 = 17.4; 17.4 + 2 = 19.4 > 19 (must skip, even though 17.4 rounds to 17)
      forecastLineWaitAt: () => 7,
    });
    expect(res.now.backMin).toBeCloseTo(17.4, 6);
    expect(res.now.feasible).toBe(false);
    expect(res.recommendation).toBe('skip');
  });

  it('enforces FIFO so staying longer cannot overtake the earlier arrival', () => {
    const res = solveTrip({
      walkToVenueMin: 4,
      walkToNextStageMin: 4,
      pickupDurationMin: 2,
      safetyBufferMin: 2,
      songDurationMin: 4,
      nextSetInMin: 20,
      // Raw forecast drops from 7 min to 1 min in 4 min (faster than 1:1) -> violates FIFO
      forecastLineWaitAt: (arrival) => (arrival <= 4 ? 7 : 1),
    });

    expect(res.fifoClamped).toBe(true);
    expect(res.delayed.serviceMin).toBe(res.now.serviceMin);
    expect(res.delayed.queueWaitMin).toBe(3); // 7 - 4 = 3, never 1
    expect(res.delayed.backMin).toBe(res.now.backMin);
    expect(res.recommendation).toBe('stay');
  });

  it('recommends leaving now when a growing queue makes waiting worse', () => {
    const res = solveTrip({
      walkToVenueMin: 2,
      walkToNextStageMin: 2,
      pickupDurationMin: 2,
      safetyBufferMin: 2,
      songDurationMin: 4,
      nextSetInMin: 30,
      forecastLineWaitAt: (arrival) => (arrival <= 2 ? 3 : 9),
    });

    expect(res.now.feasible).toBe(true);
    expect(res.delayed.feasible).toBe(true);
    expect(res.queueSavedMin).toBeLessThan(0);
    expect(res.recommendation).toBe('leave_now');
  });

  it('avoids double-counting counter time for live venue states and serviceIncludesPickup', () => {
    const bar = VENUE_BY_ID['sunset-bar'];
    const counter = counterMinOf(bar);
    expect(counter).toBe(2);

    // Steady 9 min total wait (7 min line + 2 min counter)
    const live = makeLiveState({
      id: bar.id,
      waitMin: 9,
      effectiveWaitMin: 9,
      waitVelocityPerMin: 0,
      waitForecastT15NoAction: 9,
      waitForecastT15Capped: 9,
    });

    const plan = planVenueTrip({
      venue: bar,
      liveState: live,
      fromZoneId: 'nibiru-arena',
      nextStageId: 'center-stage',
      nextSetInMin: 25,
      safetyBufferMin: 2,
    });

    // Queue + pickup equals 9 min, NOT 11 min
    expect(plan.now.queueWaitMin).toBeCloseTo(7, 6);
    expect(plan.now.pickupMin).toBeCloseTo(2, 6);
    expect(plan.now.queueWaitMin + plan.now.pickupMin).toBeCloseTo(9, 6);
    expect(plan.walkToVenueMin).toBeCloseTo(walkSecBetween('nibiru-arena', 'sunset-bar') / 60, 6);
    expect(plan.walkToNextStageMin).toBeCloseTo(walkSecBetween('sunset-bar', 'center-stage') / 60, 6);

    // Direct solver flag also prevents double-counting
    const noDouble = solveTrip({
      walkToVenueMin: 3,
      walkToNextStageMin: 3,
      pickupDurationMin: 2,
      serviceIncludesPickup: true,
      safetyBufferMin: 2,
      nextSetInMin: 20,
      forecastLineWaitAt: () => 9,
    });
    expect(noDouble.now.pickupMin).toBe(0);
    expect(noDouble.now.backMin).toBe(15); // 3 + 9 + 0 + 3, not 17
  });

  it('marks paused or outage venues unavailable and ranks feasible alternatives first', () => {
    const barNord = VENUE_BY_ID['bar-nord'];
    const sunset = VENUE_BY_ID['sunset-bar'];
    const result = planVenuesForDeadline({
      venues: [barNord, sunset],
      live: {
        'bar-nord': makeLiveState({ id: 'bar-nord', opStatus: 'paused_pos', severity: 'paused', waitMin: 2 }),
        'sunset-bar': makeLiveState({
          id: 'sunset-bar',
          waitMin: 6,
          effectiveWaitMin: 6,
          waitVelocityPerMin: -0.4,
          waitForecastT15NoAction: 2,
        }),
      },
      fromZoneId: 'nibiru-arena',
      nextStageId: 'nibiru-arena',
      nextSetInMin: 25,
      safetyBufferMin: 2,
    });

    expect(result.byVenueId['bar-nord'].available).toBe(false);
    expect(result.byVenueId['bar-nord'].recommendation).toBe('skip');
    expect(result.bestFeasible?.venue.id).toBe('sunset-bar');
    expect(result.bestFeasible?.recommendation).toBe('stay');
  });

  it('handles midnight clock rollover and sanitizes persisted preferences', () => {
    expect(minutesBetweenClocks('23:50', '00:15')).toBe(25);
    expect(
      resolveDeadlineMinutes(
        { deadlineMode: 'clock', deadlineMin: 20, deadlineClock: '23:30' },
        '23:05',
      ),
    ).toBe(25);

    const cleaned = sanitizeTripPrefs({
      fromZoneId: 'non-existent',
      nextStageId: 'sunset-bar', // not a stage
      deadlineMode: 'clock',
      deadlineMin: 999,
      deadlineClock: 'bad',
      safetyBufferMin: -5,
      songDurationMin: 99,
      selectedVenueId: 'nibiru-arena', // stage not allowed as destination venue
    });
    expect(cleaned.fromZoneId).toBe(DEFAULT_TRIP_PREFS.fromZoneId);
    expect(cleaned.nextStageId).toBe('nibiru-arena');
    expect(cleaned.deadlineMode).toBe('minutes');
    expect(cleaned.deadlineMin).toBe(90);
    expect(cleaned.safetyBufferMin).toBe(0);
    expect(cleaned.songDurationMin).toBe(8);
    expect(cleaned.selectedVenueId).toBe('auto');
  });
});
