import { describe, expect, it } from 'vitest';
import { RadarStore } from '../server/store.js';
import { FlashActivations } from '../server/flash-activations.js';
import { createDemoLife } from '../server/demo-life.js';

describe('demo autopilot', () => {
  it('starts a campaign when idle, waits while held, and moves demo friends', () => {
    let now = 1_800_000_000_000;
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false, now: () => now, crowdUptake: false, sensors: false });
    const flash = new FlashActivations(store);
    const life = createDemoLife({ store, flash, now: () => now, rand: () => 0.5 });
    const sq = store.createSquad('fan-1', 'Tu').squad!;
    store.addDemoFriends('fan-1', sq.squadId);
    store.snapshot().activeCampaign!.status = 'expired'; // the button started one; start from idle

    life.hold(10 * 60_000);
    life.tick();
    now += 4 * 60_000;
    life.tick();
    expect(store.snapshot().activeCampaign?.status).toBe('expired'); // held: presenter has the stage
    expect(store.snapshot().surgeActive).toBe(false);

    now += 7 * 60_000;
    life.tick(); // idle clock starts
    now += 3 * 60_000;
    life.tick();
    expect(store.snapshot().activeCampaign?.status).toBe('active');

    const zonesBefore = store.snapshot().squads[sq.squadId].members.map((m) => m.lastZoneId).join();
    now += 10 * 60_000;
    life.tick();
    const zonesAfter = store.snapshot().squads[sq.squadId].members.map((m) => m.lastZoneId).join();
    expect(zonesAfter).not.toBe(zonesBefore);
    expect(store.listScanConflicts().some((c) => c.status === 'pending_review')).toBe(true);
    // a calm night got a new bar rush once the hold ended
    expect(store.snapshot().surgeActive).toBe(true);
    expect(store.snapshot().venues['bar-nord'].effectiveWaitMin).toBeGreaterThan(10);
    life.stop();
    flash.close();
  });
});
