import { describe, expect, it } from 'vitest';
import { RadarStore } from '../server/store.js';

describe('campaign control', () => {
  it('never proposes a deeper discount once the Origin line has cleared', () => {
    let now = 1_800_000_000_000;
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false, now: () => now, crowdUptake: false, sensors: false });
    // calm evening: Bar Nord is short, yet the operator runs a big campaign that gets no claims
    expect(store.approveCampaign(220).ok).toBe(true);
    for (let i = 0; i < 120; i++) {
      now += 1000;
      store.step(1);
    }
    expect(store.snapshot().venues['bar-nord'].effectiveWaitMin).toBeLessThan(5);
    expect((store as unknown as { stepper: { tier: number } }).stepper.tier).toBe(0);
    store.close();
  });
});
