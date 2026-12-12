import { describe, expect, it } from 'vitest';
import { RadarDb } from '../server/sqlite';
import { Rewards } from '../server/reward-fund';
import type { IssuedVoucher } from '../src/engine/types';

const T0 = 1_800_000_000_000;
const pass = (id: string, fan: string, extra: Partial<IssuedVoucher> = {}) =>
  ({
    voucherId: id,
    claimedByDeviceId: fan,
    campaignId: 'c1',
    rallyId: 'r1',
    rallySize: 3,
    status: 'claimed',
    source: 'observed',
    expiresAtSec: (T0 + 15 * 60_000) / 1000,
    ...extra,
  }) as IssuedVoucher;

describe('rewards fund', () => {
  it('rally bonus pays once per member; challenge settles once; fund survives restart', () => {
    const db = new RadarDb(':memory:');
    const r = new Rewards(db);
    const roster = [pass('v1', 'a'), pass('v2', 'b'), pass('v3', 'c'), pass('v1', 'a'), pass('', 'd'), pass('v5', 'e', { source: 'simulation' })];
    expect(db.transaction(() => r.reserveRally(roster, T0))).toBe(true);
    expect(r.totals()).toMatchObject({ capCents: 10_000, heldCents: 150, availableCents: 9_850 });
    expect(r.reserveRally([pass('x1', 'p', { rallyId: 'r2' }), pass('x2', 'q', { rallyId: 'r2' })], T0)).toBe(false);

    db.transaction(() => r.recordRallyScan('v1', T0 + 1000, T0 + 1000));
    db.transaction(() => r.recordRallyScan('v1', T0 + 1000, T0 + 1000));
    db.transaction(() => r.recordRallyScan('v2', T0 + 2000, T0 + 2000));
    expect(r.view('a', T0 + 2000)).toMatchObject({ bonusCents: 0, pendingBonusCents: 50 });
    // offline scan inside validity, uploaded late but inside the 45 min grace
    db.transaction(() => r.recordRallyScan('v3', T0 + 3000, T0 + 40 * 60_000));
    db.transaction(() => r.recordRallyScan('v3', T0 + 3000, T0 + 40 * 60_000));
    expect(r.view('a', T0)).toMatchObject({ bonusCents: 50, pendingBonusCents: 0 });
    expect(r.view('zz', T0).bonusCents).toBe(0);
    expect(r.totals()).toMatchObject({ heldCents: 0, bonusCents: 150, availableCents: 9_850 });

    const e = r.enroll('a', T0);
    expect(e.ok).toBe(true);
    expect(r.enroll('a', T0).code).toBe(e.code);
    expect(r.stamp('refill', e.code!, T0)).toMatchObject({ ok: true, completed: false });
    expect(r.stamp('refill', e.code!, T0)).toMatchObject({ ok: true, duplicate: true, completed: false });
    expect(r.stamp('photo', e.code!.toLowerCase(), T0 + 1)).toMatchObject({ ok: true, completed: true });
    expect(r.stamp('photo', e.code!, T0 + 2)).toMatchObject({ ok: true, duplicate: true });
    expect(r.view('a', T0).challengeCents).toBe(100);

    const late = r.enroll('b', T0);
    r.stamp('refill', late.code!, T0);
    expect(r.stamp('photo', late.code!, T0 + 2 * 3600_000).error).toBe('EXPIRED');
    expect(r.totals()).toMatchObject({ heldCents: 0, challengeCents: 100, bonusCents: 150, availableCents: 9_750 });

    const r2 = new Rewards(db);
    expect(r2.totals().availableCents).toBe(9_750);
    r2.reset();
    expect(r2.totals().availableCents).toBe(10_000);
    db.close();
  });

  it('a late scan voids the bonus and releases the hold', () => {
    const db = new RadarDb(':memory:');
    const r = new Rewards(db);
    r.reserveRally([pass('v1', 'a'), pass('v2', 'b'), pass('v3', 'c')], T0);
    // expiry 15 min + the 15 min arrival-pause allowance + 30 s till grace = 30.5 min
    r.recordRallyScan('v1', T0 + 20 * 60_000, T0 + 20 * 60_000); // paused in line: still counts
    expect(r.totals().heldCents).toBeGreaterThan(0);
    r.recordRallyScan('v2', T0 + 31 * 60_000, T0 + 31 * 60_000);
    expect(r.totals()).toMatchObject({ heldCents: 0, bonusCents: 0, availableCents: 10_000 });
    expect(r.view('a', T0).pendingBonusCents).toBe(0);
    db.close();
  });
});
