import { describe, expect, it } from 'vitest';
import { RadarStore } from '../server/store';

const mk = (now: () => number) => new RadarStore({ dbPath: ':memory:', autoTick: false, now, crowdUptake: false });

describe('store: what-if, observations, sharing, offer terms', () => {
  it('what-if is private and observations update waits; duplicates and stale/out-of-order are handled', () => {
    let now = Date.now();
    const store = mk(() => now);
    try {
      store.conductor('trigger_surge');
      const before = JSON.stringify(store.snapshot().forecast);
      const p = store.whatIf({ setDelayMin: 10, brokenVenueId: 'sunset-bar', ambientTempC: 99 });
      expect(p.forecast).toHaveLength(16);
      expect(p.summary.CAPPED_VOUCHERS.policy).toBe('CAPPED_VOUCHERS');
      expect(JSON.stringify(store.snapshot().forecast)).toBe(before);

      const obs = { eventId: 'evt-0001', venueId: 'bar-nord', kind: 'queue_count', source: 'manual', value: 0, observedAtMs: now - 1000 };
      expect(store.observeQueue(obs)).toEqual({ ok: true });
      const live = store.snapshot().venues['bar-nord'] as { queueLengthEst: number; effectiveWaitMin: number; lastObservation?: unknown };
      expect(live.queueLengthEst).toBe(0);
      expect(live.effectiveWaitMin).toBeLessThan(9);
      expect(live.lastObservation).toEqual({ source: 'manual', observedAtMs: now - 1000, count: 0 });
      expect(store.observeQueue(obs)).toEqual({ ok: true, duplicate: true });
      expect(store.observeQueue({ ...obs, eventId: 'evt-0002', observedAtMs: now - 5000 }).error).toBe('OUT_OF_ORDER');
      // a camera sample newer than a staff count does not make the staff count «out of order»
      expect(store.observeQueue({ ...obs, eventId: 'cam-0001', source: 'camera', value: 4, observedAtMs: now })).toEqual({ ok: true });
      expect(store.observeQueue({ ...obs, eventId: 'evt-0006', value: 3, observedAtMs: now - 500 })).toEqual({ ok: true });
      expect(store.observeQueue({ ...obs, eventId: 'evt-0003', observedAtMs: now - 3 * 60_000 }).error).toBe('STALE');
      expect(store.observeQueue({ ...obs, eventId: 'evt-0004', venueId: 'food-court' }).error).toBe('UNKNOWN_VENUE');
      expect(store.observeQueue({ ...obs, eventId: 'evt-0005', value: -1 }).error).toBe('BAD_VALUE');
    } finally {
      store.close();
    }
  });

  it('squad sharing is explicit, stoppable, replay-safe and expires', () => {
    // fixed 22:50 Bucharest: with the real clock, 05:29–06:00 runs crossed the festival-day end
    // (06:00), where squads close, and the 31-min step below found no squad at all
    let now = Date.UTC(2026, 6, 10, 19, 50);
    const store = mk(() => now);
    try {
      const sq = store.createSquad('dev-a', 'A').squad!;
      store.joinSquad('dev-b', sq.joinCode, 'B');
      const memberA = () => store.snapshot().squads[sq.squadId].members.find((m) => m.memberId === 'dev-a')!;
      expect(memberA()).toMatchObject({ lastZoneId: '', checkedInAtMs: 0 });

      expect(store.checkin({ deviceId: 'dev-a', zoneId: 'sunset-bar', source: 'voucher_claim' }).ok).toBe(true);
      expect(memberA().lastZoneId).toBe('');
      expect(store.checkin({ deviceId: 'dev-x', zoneId: 'sunset-bar', squadId: sq.squadId }).error).toBe('NOT_A_MEMBER');

      const t1 = now - 1000;
      expect(store.checkin({ deviceId: 'dev-a', squadId: sq.squadId, zoneId: 'sunset-bar', clientTsMs: t1 }).ok).toBe(true);
      expect(memberA()).toMatchObject({ lastZoneId: 'sunset-bar', checkedInAtMs: t1 });
      expect(store.checkin({ deviceId: 'dev-a', zoneId: 'sunset-bar', clientTsMs: t1 }).duplicate).toBe(true);

      expect(store.stopSharing('dev-a', sq.squadId)).toEqual({ ok: true });
      expect(memberA()).toMatchObject({ lastZoneId: '', checkedInAtMs: 0 });
      store.checkin({ deviceId: 'dev-a', squadId: sq.squadId, zoneId: 'sunset-bar', clientTsMs: t1 - 500 }); // outbox replay
      expect(memberA().lastZoneId).toBe('');
      expect(store.checkin({ deviceId: 'dev-a', zoneId: 'sunset-bar', clientTsMs: now - 31 * 60_000 }).error).toBe('STALE');

      now += 10_000;
      store.checkin({ deviceId: 'dev-a', squadId: sq.squadId, zoneId: 'sunset-bar' });
      expect(memberA().lastZoneId).toBe('sunset-bar');
      now += 31 * 60_000;
      store.step(1);
      expect(memberA()).toMatchObject({ lastZoneId: '', checkedInAtMs: 0 });
      expect(store.stopSharing('dev-x', sq.squadId).error).toBe('NOT_A_MEMBER');
    } finally {
      store.close();
    }
  });

  it('approved offer terms never auto-change; per-device vouchers cover all own vouchers', () => {
    let now = Date.now();
    const store = mk(() => now);
    try {
      store.conductor('approve_220');
      const pct = store.snapshot().activeCampaign!.discountPct;
      const v = store.claim({ deviceId: 'fan-1' }).voucher!;
      for (let i = 0; i < 60; i++) {
        now += 1000;
        store.step(1);
      }
      const c = store.snapshot().activeCampaign!;
      expect(c.discountPct).toBe(pct);
      for (const a of c.allocations) expect(a.discountPct).toBe(pct);
      expect(store.vouchersForDevice('fan-1').map((x) => x.voucherId)).toEqual([v.voucherId]);
      expect(store.hasDevice('fan-1')).toBe(true);
      expect(store.hasDevice('nobody')).toBe(false);
    } finally {
      store.close();
    }
  });
});
