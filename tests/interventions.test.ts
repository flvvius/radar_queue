import { describe, expect, it } from 'vitest';
import { evaluateInterventions } from '../src/engine/interventions';
import type { RadarWorldState, VenueLiveState } from '../src/engine/types';

const venue = (id: string, queue: number, arrivals: number, extra: Partial<VenueLiveState> = {}): VenueLiveState =>
  ({
    id, waitMin: 0, effectiveWaitMin: queue / 10, queueLengthEst: queue, arrivalRatePerMin: arrivals,
    serviceEfficiencyEta: 1, outageProb: 0, severity: 'build', opStatus: 'open',
    incomingPrewarmCount: 0, incomingPrewarmUnder3m: 0, ...extra,
  }) as VenueLiveState;

const state = (origin: Partial<VenueLiveState> = {}) =>
  ({
    activeCampaign: null,
    proposedCampaign: null,
    venues: {
      'bar-nord': venue('bar-nord', 150, 12, origin),
      'sunset-bar': venue('sunset-bar', 10, 8),
      'beer-garden': venue('beer-garden', 5, 5),
      'motans-bar': venue('motans-bar', 5, 4),
    },
  }) as unknown as RadarWorldState;

describe('evaluateInterventions', () => {
  it('spends nothing at zero uplift and never dispatches crew into a payment outage', () => {
    const r = evaluateInterventions(state(), { responseUplift: 0 })!;
    expect(r.originId).toBe('bar-nord');
    const none = r.outcomes.find((o) => o.id === 'none')!;
    expect(none.meetsGoal).toBe(false);
    for (const id of ['eur1', 'eur2', 'eur3']) expect(r.outcomes.find((o) => o.id === id)!.excluded).toMatch(/răspuns zero/);
    expect(['eur1', 'eur2', 'eur3']).not.toContain(r.selectedId);
    expect(r.outcomes.find((o) => o.id === 'free')!.moved).toBeGreaterThan(0);

    const down = evaluateInterventions(state({ opStatus: 'paused_pos' }), {})!;
    expect(down.outcomes.find((o) => o.id === 'reserve')!.excluded).toMatch(/terminalul/);
  });
});
