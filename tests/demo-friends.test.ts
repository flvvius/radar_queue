import { describe, expect, it } from 'vitest';
import { RadarStore } from '../server/store.js';

describe('demo friends', () => {
  it('turn a solo squad into a working group voucher with no campaign approved', () => {
    const now = 1_800_000_000_000;
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false, now: () => now, crowdUptake: false, sensors: false });
    const sq = store.createSquad('fan-1', 'Rares').squad!;
    expect(store.claim({ deviceId: 'fan-1', squadId: sq.squadId, venueId: 'sunset-bar', requireConsent: true }).reason).toBe('NO_ACTIVE_CAMPAIGN');

    expect(store.addDemoFriends('fan-1', sq.squadId)).toMatchObject({ ok: true, added: 3 });
    expect(store.addDemoFriends('fan-1', sq.squadId).added).toBe(0);
    expect(store.addDemoFriends('stranger', sq.squadId).ok).toBe(false);

    const venueId = 'sunset-bar';
    // the fan seed's simulated solo pass must not block the group voucher
    expect(store.claimDemoPass('fan-1')?.result.ok).toBe(true);
    const v = store.rallyConfirm('fan-1', sq.squadId, { venueId });
    expect(v).toMatchObject({ ok: true, state: 'ready', approvals: 4, needed: 4 });

    const r = store.claim({ deviceId: 'fan-1', squadId: sq.squadId, venueId, requireConsent: true });
    expect(r.ok).toBe(true);
    expect(r.vouchers).toHaveLength(4);
  });
});
