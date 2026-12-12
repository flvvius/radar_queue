import { describe, expect, it } from 'vitest';
import { RadarStore } from '../server/store';
import { FlashActivations } from '../server/flash-activations';
import { MIN_COUNTER_SEC, REDEEM_BUFFER_SEC, redeemAllowance, redeemExpiresAtSec, worstCaseWalkSec } from '../src/engine/redemption-window';
import { walkSecBetween } from '../src/engine/nibiru-venues';

const T0 = 1_800_000_000_000;
const sec = (ms: number) => Math.floor(ms / 1000);

function setup() {
  let now = T0;
  const store = new RadarStore({ dbPath: ':memory:', autoTick: false, now: () => now, crowdUptake: false, sensors: false });
  const flash = new FlashActivations(store, { now: () => now, rand: () => 0.5 });
  return { store, flash, advance: (ms: number) => (now += ms), now: () => now };
}

describe('redemption window policy', () => {
  it('near, distant, same venue, unknown start and no route', () => {
    const near = redeemAllowance('bar-nord', 'motans-bar')!;
    const far = redeemAllowance('beer-garden', 'sunset-bar')!;
    expect(near.basis).toBe('routed');
    expect(far.allowanceSec - near.allowanceSec).toBe(far.walkSec - near.walkSec);
    expect(far.walkSec).toBeGreaterThan(near.walkSec);
    expect(redeemAllowance('sunset-bar', 'sunset-bar')).toMatchObject({ basis: 'at_venue', walkSec: 0, allowanceSec: REDEEM_BUFFER_SEC });
    const unknown = redeemAllowance(null, 'sunset-bar')!;
    expect(unknown).toMatchObject({ basis: 'unknown_origin', walkSec: worstCaseWalkSec('sunset-bar') });
    expect(unknown.walkSec).toBeGreaterThanOrEqual(far.walkSec);
    expect(redeemAllowance('not-a-zone', 'sunset-bar')!.basis).toBe('unknown_origin');
    expect(redeemAllowance('bar-nord', 'not-a-venue')).toBeNull();
  });

  it('a closing window that cannot cover the walk issues nothing', () => {
    const a = redeemAllowance('beer-garden', 'motans-bar')!;
    const end = sec(T0) + a.walkSec + MIN_COUNTER_SEC;
    expect(redeemExpiresAtSec(T0, a, end)).toBe(end);
    expect(redeemExpiresAtSec(T0, a, end - 1)).toBeNull();
  });
});

describe('redemption deadlines on issued passes', () => {
  it('solo: walk from the verified check-in to the issued bar; retry keeps the clock; scan either side of expiry', () => {
    const { store, advance, now } = setup();
    store.conductor('approve_220');
    const target = store.snapshot().activeCampaign!.allocations[0].venueId;
    // at the bar already
    store.checkin({ deviceId: 'dev-here01', zoneId: target });
    const here = store.claim({ deviceId: 'dev-here01', venueId: target, idempotencyKey: 'k1' }).voucher!;
    expect(here.venueId).toBe(target);
    expect(here.expiresAtSec).toBe(sec(now()) + REDEEM_BUFFER_SEC);
    // far start
    store.checkin({ deviceId: 'dev-far001', zoneId: 'beer-garden' });
    const far = store.claim({ deviceId: 'dev-far001', venueId: target }).voucher!;
    expect(far.expiresAtSec).toBe(sec(now()) + walkSecBetween('beer-garden', far.venueId) + REDEEM_BUFFER_SEC);
    // no verified start: the farthest on-site walk, not the default map dot
    const anon = store.claim({ deviceId: 'dev-anon01', venueId: target }).voucher!;
    expect(anon.expiresAtSec).toBe(sec(now()) + worstCaseWalkSec(anon.venueId) + REDEEM_BUFFER_SEC);

    advance(60_000);
    expect(store.claim({ deviceId: 'dev-here01', venueId: target, idempotencyKey: 'k1' }).voucher!.expiresAtSec).toBe(here.expiresAtSec);
    expect(store.claim({ deviceId: 'dev-here01', venueId: target }).voucher!.expiresAtSec).toBe(here.expiresAtSec);

    advance(here.expiresAtSec * 1000 - now() - 1000);
    expect(store.redeem({ qrPayload: here.qrPayload, venueId: target }).ok).toBe(true);
    advance((far.expiresAtSec - here.expiresAtSec) * 1000 + 60_000);
    expect(store.redeem({ qrPayload: far.qrPayload, venueId: far.venueId }).error).toBe('EXPIRED');
  });

  it('group: one expiry from the slowest member to the bar issued', () => {
    const { store, now } = setup();
    store.conductor('approve_220');
    const target = store.snapshot().activeCampaign!.allocations[0].venueId;
    const sq = store.createSquad('dev-g1xxxx', 'A').squad!;
    store.joinSquad('dev-g2xxxx', sq.joinCode, 'B');
    store.checkin({ deviceId: 'dev-g1xxxx', zoneId: target });
    store.checkin({ deviceId: 'dev-g2xxxx', zoneId: 'beer-garden' });
    const r = store.claim({ deviceId: 'dev-g1xxxx', squadId: sq.squadId, venueId: target });
    expect(r.ok).toBe(true);
    const issued = r.vouchers![0].venueId;
    const want = sec(now()) + walkSecBetween('beer-garden', issued) + REDEEM_BUFFER_SEC;
    expect(r.vouchers!.map((v) => v.expiresAtSec)).toEqual([want, want]);
  });

  it('flash: walk to the spot, capped by the end; a closing activation refuses an unreachable pass', () => {
    const { store, flash, advance, now } = setup();
    const d = flash.deploy({ kind: 'sampling', jamVenueId: 'bar-nord', spotVenueId: 'motans-bar', durationMin: 5, slots: 5 });
    expect(d.ok).toBe(true);
    const id = d.activation!.id;
    store.checkin({ deviceId: 'dev-fl1xxx', zoneId: 'beer-garden' });
    const p = flash.claim('dev-fl1xxx', id);
    expect(p.ok).toBe(true);
    // 5 min activation + 5 min grace = 600 s hard end
    expect(p.pass!.expiresAtSec).toBe(Math.min(sec(now()) + walkSecBetween('beer-garden', 'motans-bar') + REDEEM_BUFFER_SEC, sec(T0) + 600));
    advance(4.5 * 60_000);
    store.checkin({ deviceId: 'dev-fl2xxx', zoneId: 'beer-garden' });
    expect(flash.claim('dev-fl2xxx', id).reason).toBe('WALK_TOO_LONG');
    store.checkin({ deviceId: 'dev-fl3xxx', zoneId: 'motans-bar' });
    expect(flash.claim('dev-fl3xxx', id).pass!.expiresAtSec).toBe(sec(T0) + 600);
    expect(flash.claim('dev-fl1xxx', id).pass!.expiresAtSec).toBe(p.pass!.expiresAtSec);
  });
});
