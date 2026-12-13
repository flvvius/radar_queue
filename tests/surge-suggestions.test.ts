import { describe, expect, it } from 'vitest';
import { revalidateSuggestion, suggestSurgeCampaigns, unseenSuggestions, type SurgeInput } from '../src/engine/surge-suggestions';

const WALK = {
  'nibiru-arena': { 'bar-nord': 2, 'sunset-bar': 4, 'beer-garden': 5, 'motans-bar': 3 },
};

function input(over: Partial<SurgeInput> = {}, setEnd = 20): SurgeInput {
  return {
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
        endMinute: setEnd,
        exitCrowd: 3000,
        shares: { 'bar-nord': 0.12, 'sunset-bar': 0.03, 'beer-garden': 0.02, 'motans-bar': 0.02 },
      },
    ],
    budgetRemainingCents: 1_000_000,
    committedCents: 0,
    walkMin: WALK,
    ...over,
  };
}

describe('surge suggestions', () => {
  it('post-set surge: suggests a campaign before the Arena set ends, compared with no action and free directions', () => {
    const r = suggestSurgeCampaigns(input());
    expect(r.suggestions).toHaveLength(1);
    const s = r.suggestions[0];
    expect(s.originVenueId).toBe('bar-nord');
    expect(s.trigger).toContain('Sfârșit set Arena');
    expect(s.startMinute).toBe(15);
    expect(s.stopMinute).toBeGreaterThan(s.setEndMinute);
    expect(['offer', 'free']).toContain(s.recommended);
    expect(s.allocations.length).toBeGreaterThan(0);
    expect(s.allocations.some((a) => a.venueId === 'bar-nord')).toBe(false);
    expect(s.benefitFanMinutes).toBeGreaterThan(0);
    expect(s.branches.none.savedFanMinutes).toBe(0);
    expect(s.branches.offer).not.toBeNull();
    expect(s.maxSpendCents).toBeLessThanOrEqual(s.availableBudgetCents);
    expect(s.confidence).not.toBe('schedule_only');
    // deterministic + dedupe: the same unchanged opportunity is announced once
    const again = suggestSurgeCampaigns(input());
    expect(again.suggestions[0].fingerprint).toBe(s.fingerprint);
    const seen = new Set([s.fingerprint]);
    expect(unseenSuggestions(again, seen)).toHaveLength(0);
    expect(revalidateSuggestion(s, again).stale).toBe(false);
  });

  it('quiet period: a small crowd or a far-off set gives no suggestion; an ended set is left to live intervention', () => {
    const small = input();
    small.sets[0].exitCrowd = 200;
    expect(suggestSurgeCampaigns(small).suggestions).toHaveLength(0);
    expect(suggestSurgeCampaigns(small).quiet[0].reason).toContain('sub ținta');
    const far = suggestSurgeCampaigns(input({}, 90));
    expect(far.suggestions).toHaveLength(0);
    expect(far.quiet[0].reason).toContain('în afara ferestrei');
    expect(suggestSurgeCampaigns(input({ nowMin: 25 })).suggestions).toHaveLength(0);
  });

  it('no viable destination: every other bar closed or in payment outage', () => {
    // set ends in 8 min: too late for two staggered pre-wave nudges (issue #84), so nothing to recommend
    const i = input({}, 8);
    i.venues = i.venues.map((v) => (v.id === 'bar-nord' ? v : v.id === 'sunset-bar' ? { ...v, paymentOutage: true } : { ...v, status: 'closed' as const }));
    const s = suggestSurgeCampaigns(i).suggestions[0];
    expect(s.status).toBe('no_destination');
    expect(s.recommended).toBe('none');
    expect(s.allocations).toHaveLength(0);
    expect(s.maxSpendCents).toBe(0);
  });

  it('fully allocated sponsor budget: no paid offer, free directions only, and the change makes an open suggestion stale', () => {
    const before = suggestSurgeCampaigns(input()).suggestions[0];
    const after = suggestSurgeCampaigns(input({ committedCents: 1_000_000 }));
    const s = after.suggestions[0];
    expect(s.availableBudgetCents).toBe(0);
    expect(s.recommended).not.toBe('offer');
    expect(s.maxSpendCents).toBe(0);
    expect(s.branches.offer?.excluded.join(' ')).toContain('depășește bugetul rămas');
    expect(s.status).toBe('budget_exhausted');
    expect(before.recommended).toBe('offer');
    const v = revalidateSuggestion(before, after);
    expect(v.stale).toBe(true);
    expect(v.reasons.join(' ')).toContain('bugetul');
  });

  it('missing telemetry is labelled schedule-only, never normal confidence', () => {
    const i = input();
    i.venues = i.venues.map((v) => ({ ...v, telemetryOk: v.id !== 'bar-nord' }));
    const s = suggestSurgeCampaigns(i).suggestions[0];
    expect(s.confidence).toBe('schedule_only');
    expect(s.confidenceNote).toContain('BAR 13');
  });
});
