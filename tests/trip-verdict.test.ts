import { describe, expect, it } from 'vitest';
import type { VenueLiveState } from '../src/engine/types';
import { NIBIRU_VENUES, walkSecBetween } from '../src/engine/nibiru-venues';
import { planDirectToStage, planVenuesForDeadline } from '../src/engine/trip-planner';
import { buildTripVerdict } from '../src/features/attendee/trip-verdict';

const BARS = NIBIRU_VENUES.filter((v) => v.kind === 'bar');
/** Arena → Central Stage walk; deadlines below sit around it so route changes don't break the cases. */
const ARENA_WALK_MIN = walkSecBetween('nibiru-arena', 'center-stage') / 60;
const TIGHT_DEADLINE = ARENA_WALK_MIN + 1; // on time, but inside the 2 min margin
const LATE_DEADLINE = ARENA_WALK_MIN - 0.5; // ~1 min after the start

function barLive(waitMin: number): Record<string, VenueLiveState> {
  const out: Record<string, VenueLiveState> = {};
  for (const v of BARS) {
    out[v.id] = {
      id: v.id,
      waitMin,
      effectiveWaitMin: waitMin,
      waitVelocityPerMin: 0,
      posTapsPerMin: 10,
      arrivalRatePerMin: 10,
      serviceEfficiencyEta: 1,
      outageProb: 0.01,
      queueLengthEst: 60,
      severity: 'build',
      opStatus: 'open',
      staffOverride: 'none',
      flikSamples: 4,
      checkinCount15m: 10,
      frictionCounts: { queue_surge: 0, stock_out: 0, heat_water: 0, pos_offline: 0 },
      atRiskGmvEurPerHr: 0,
      waitForecastT15NoAction: waitMin,
      waitForecastT15Capped: waitMin,
      incomingPrewarmCount: 0,
      incomingPrewarmUnder3m: 0,
      incomingSquadsCount: 0,
    };
  }
  return out;
}

/** Drinks need, next set at Central Stage: the same inputs QueueListTab passes. */
function verdictFor(fromZoneId: string, nextSetInMin: number, waitMin = 12) {
  const stageId = 'center-stage';
  const plans = planVenuesForDeadline({
    venues: BARS,
    live: barLive(waitMin),
    fromZoneId,
    nextStageId: stageId,
    nextSetInMin,
    safetyBufferMin: 2,
  });
  const direct = planDirectToStage({ fromZoneId, nextStageId: stageId, nextSetInMin, safetyBufferMin: 2 });
  const verdict = buildTripVerdict({
    activePlan: plans.bestFeasible ?? plans.plans[0] ?? null,
    bestFeasible: plans.bestFeasible,
    direct,
    stageId,
    stageName: 'Central Stage',
    safetyBufferMin: 2,
    songDurationMin: 4,
  });
  return { plans, direct, verdict };
}

describe('trip verdict: origin vs next-set stage (issue #14)', () => {
  it('reported trip: Arena → drinks → Central Stage in 10 min sends the fan straight to the stage', () => {
    const { plans, direct, verdict } = verdictFor('nibiru-arena', 10);
    // Computation: every bar misses the unrounded deadline from the Arena.
    for (const p of plans.plans) {
      expect(p.recommendation).toBe('skip');
      expect(p.now.arrivalMin).toBeCloseTo(walkSecBetween('nibiru-arena', p.venue.id) / 60, 9);
      expect(p.now.requiredMin).toBeGreaterThan(10);
    }
    expect(direct.atStage).toBe(false);
    expect(direct.walkMin).toBeCloseTo(walkSecBetween('nibiru-arena', 'center-stage') / 60, 9);
    expect(direct.feasible).toBe(true);
    expect(verdict.title).toBe('Mergi direct la Central Stage');
    expect(verdict.title).not.toMatch(/Rămâi/);
    expect(verdict.sub).toMatch(/prinzi începutul/);
    expect(verdict.cta).toEqual({ venueId: 'center-stage', label: 'Mergi direct la Central Stage', primary: true });
  });

  it('warns when even the direct walk misses the margin or the start', () => {
    const tight = verdictFor('nibiru-arena', TIGHT_DEADLINE).verdict;
    expect(tight.title).toBe('Mergi direct la Central Stage');
    expect(tight.sub).toMatch(/la limită, fără marja de 2 min/);
    const late = verdictFor('nibiru-arena', LATE_DEADLINE).verdict;
    expect(late.title).toBe('Mergi direct la Central Stage');
    expect(late.sub).toMatch(/ajungi cu ~1 min după început/);
  });

  it('keeps "Rămâi" for a fan already at Central Stage', () => {
    const { direct, verdict } = verdictFor('center-stage', 10, 20);
    expect(direct.atStage).toBe(true);
    expect(direct.walkMin).toBe(0);
    expect(verdict.title).toBe('Rămâi la Central Stage');
    expect(verdict.cta?.primary).toBe(false);
  });

  it('a longer deadline allows the drink and words the trip as an arrival, not a return', () => {
    const { plans, verdict } = verdictFor('nibiru-arena', 30);
    expect(plans.bestFeasible).not.toBeNull();
    expect(plans.bestFeasible?.recommendation).not.toBe('skip');
    expect(verdict.sub).toMatch(/Ajungi la Central Stage în \d+ min/);
    expect(verdict.sub).not.toMatch(/întorci|Revii/);
    expect(verdict.cta?.venueId).toBe(plans.bestFeasible?.venue.id);
    expect(verdict.cta?.primary).toBe(true);
  });
});

describe('trip verdict: glance facts (issue #17)', () => {
  it('names the destination, arrival and margin or shortfall for each outcome', () => {
    const ok = verdictFor('nibiru-arena', 30);
    expect(ok.verdict.key?.destinationId).toBe(ok.plans.bestFeasible?.venue.id);
    expect(ok.verdict.key?.arriveLabel).toBe('Ajungi la Central Stage');
    expect(ok.verdict.key?.status).toBe('Prinzi începutul');
    expect(ok.verdict.key?.lateByMin).toBe(0);

    const tight = verdictFor('nibiru-arena', TIGHT_DEADLINE).verdict.key;
    expect(tight).toMatchObject({ destinationId: 'center-stage', tone: 'tight', marginLabel: 'fără marja de 2 min' });

    const late = verdictFor('nibiru-arena', LATE_DEADLINE).verdict.key;
    expect(late).toMatchObject({ tone: 'late', status: 'Ratezi începutul', lateByMin: 1, marginLabel: '~1 min întârziere' });

    const atStage = verdictFor('center-stage', 10, 20).verdict.key;
    expect(atStage).toMatchObject({ destinationId: 'center-stage', arriveLabel: 'Ești deja la Central Stage', arriveInMin: 0 });
  });
});
