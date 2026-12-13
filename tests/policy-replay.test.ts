import { describe, expect, it } from 'vitest';
import { evaluate, type PolicySnapshot } from '../src/engine/policy-replay';

const WALK = { 'nibiru-arena': { 'bar-nord': 2, 'sunset-bar': 4, 'beer-garden': 5, 'motans-bar': 3 } };

function snap(over: Partial<PolicySnapshot> = {}, delay = 0): PolicySnapshot {
  return {
    revision: 'r1',
    originVenueId: 'bar-nord',
    venues: [
      { id: 'bar-nord', queue: 40, serviceRatePerMin: 12, status: 'open' },
      { id: 'sunset-bar', queue: 5, serviceRatePerMin: 15, status: 'open' },
      { id: 'beer-garden', queue: 10, serviceRatePerMin: 10, status: 'open' },
      { id: 'motans-bar', queue: 12, serviceRatePerMin: 7, status: 'closed' },
    ],
    sets: [
      {
        stageId: 'nibiru-arena',
        endMinute: 1 + delay,
        exitCrowd: 3000,
        shares: { 'bar-nord': 0.12, 'sunset-bar': 0.03, 'beer-garden': 0.02, 'motans-bar': 0.02 },
      },
    ],
    budgetRemainingCents: 1_000_000,
    reserveCrew: { servicePerMin: 6 },
    walkMin: WALK,
    ...over,
  };
}

describe('policy replay', () => {
  it('same inputs twice give identical frames; a 10-min set delay shifts the wave 10 min', () => {
    const a = evaluate(snap());
    const b = evaluate(snap());
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a.baseline.frames).toHaveLength(16);
    const late = evaluate(snap({}, 10));
    const arr = (r: typeof a, m: number) => r.baseline.frames[m].venues['bar-nord'].arriving;
    expect(arr(a, 3)).toBeGreaterThan(0);
    for (let m = 1; m + 10 <= 15; m++) expect(arr(late, m + 10)).toBe(arr(a, m));
    for (let m = 1; m <= 10; m++) expect(arr(late, m)).toBe(0);
  });

  it('conserves people with a closed bar and arrivals after minute 15', () => {
    const s = snap();
    s.sets.push({ stageId: 'nibiru-arena', endMinute: 12, exitCrowd: 800, shares: { 'bar-nord': 0.2, 'motans-bar': 0.1 } });
    const r = evaluate(s);
    for (const p of r.policies) {
      const l = p.replay.ledger;
      expect(l.inTransit).toBeGreaterThan(0);
      expect(l.diverted).toBeGreaterThan(0);
      expect(l.initial + l.demand).toBeCloseTo(l.served + l.queued + l.inTransit + l.diverted, 6);
    }
    // queued fans at the closed bar are never dropped: they stay unresolved and flag unmet demand
    expect(r.baseline.frames[15].venues['motans-bar'].queue).toBe(12);
    expect(r.baseline.unresolvedPeople).toBeGreaterThanOrEqual(12);
    expect(r.selected.unmetDemand).toBe(true);
  });

  it('zero paid uplift spends nothing and excludes paid tiers', () => {
    const r = evaluate(snap(), { responseSlider: 0 });
    const sel = r.policies.find((p) => p.policyId === r.selected.policyId)!;
    expect(sel.replay.expectedSpendCents).toBe(0);
    for (const id of ['offer_100', 'offer_200', 'offer_300'] as const) {
      expect(r.exclusions[id]?.join(' ')).toMatch(/per euro|efect zero/);
    }
    expect(r.sensitivity.zeroUplift.selected).toBe(r.selected.policyId);
  });

  it('extra crew changes service only after arrival; never dispatched into a payment outage', () => {
    const r = evaluate(snap(), { crewTravelMin: 4 });
    const crew = r.policies.find((p) => p.policyId === 'move_crew')!;
    expect(crew.note).toMatch(/bar-nord/);
    for (let m = 1; m <= 4; m++) {
      expect(crew.replay.frames[m].venues['bar-nord'].served).toBe(r.baseline.frames[m].venues['bar-nord'].served);
    }
    expect(crew.replay.frames[5].venues['bar-nord'].served).toBeGreaterThan(r.baseline.frames[5].venues['bar-nord'].served);

    const outage = snap();
    outage.venues[0] = { ...outage.venues[0], paymentOutage: true };
    const o = evaluate(outage).policies.find((p) => p.policyId === 'move_crew');
    expect(o?.note ?? '').not.toMatch(/crew to bar-nord/);
  });

  it('selects by the pricing rules and reports sensitivity', () => {
    const r = evaluate(snap());
    expect(r.baseline.peakWaitMin!).toBeGreaterThan(10);
    expect(r.policies.map((p) => p.policyId)).toEqual(['no_action', 'capped_directions', 'offer_100', 'offer_200', 'offer_300', 'move_crew']);
    expect(r.selected.replayId).toBe(`r1:${r.selected.policyId}`);
    expect(typeof r.sensitivity.decisionChanges).toBe('boolean');
    // a tiny budget excludes every paid tier at maximum liability
    const poor = evaluate(snap({ budgetRemainingCents: 50 }));
    expect(poor.exclusions.offer_100?.join(' ')).toMatch(/bugetul rămas/);
  });
});
