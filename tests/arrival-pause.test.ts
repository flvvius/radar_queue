import { afterEach, describe, expect, it } from 'vitest';
import { RadarStore } from '../server/store';
import { VENUE_BY_ID } from '../src/engine/nibiru-venues';
import { DWELL_MS, FIX_TTL_MS, MAX_PAUSE_MS, applyFix, distanceToVenueM, isPausedAt } from '../src/engine/arrival-pause';

const T0 = 1_800_000_000_000;
const at = (venueId: string, northM = 0, accuracyM = 8) => {
  const v = VENUE_BY_ID[venueId];
  return { lat: v.lat + northM / 110_574, lng: v.lng, accuracyM };
};
const pass = (expiresInSec = 600) => ({
  status: 'claimed',
  venueId: 'motans-bar',
  expiresAtSec: Math.floor(T0 / 1000) + expiresInSec,
  arrivalPause: undefined as undefined | import('../src/engine/arrival-pause').ArrivalPause,
});

describe('arrival pause (#21)', () => {
  it('pauses only after a dwell at the right counter, holds through jitter, resumes on departure or lost signal', () => {
    const v = pass();
    const base = v.expiresAtSec;
    // walking past: one inside fix, then gone
    expect(applyFix(v, at('motans-bar'), T0)).toMatchObject({ ok: true, paused: false });
    expect(applyFix(v, at('motans-bar', 80), T0 + 10_000)).toMatchObject({ ok: true, paused: false });
    // the neighbouring bar never pauses this pass
    expect(distanceToVenueM('motans-bar', at('bar-nord').lat, at('bar-nord').lng)!).toBeGreaterThan(35);
    applyFix(v, at('bar-nord'), T0 + 20_000);
    applyFix(v, at('bar-nord'), T0 + 20_000 + DWELL_MS);
    expect(isPausedAt(v.arrivalPause, T0 + 20_000 + DWELL_MS)).toBe(false);
    // arrival: two accurate inside fixes DWELL_MS apart
    const t1 = T0 + 100_000;
    applyFix(v, at('motans-bar', 5), t1);
    expect(applyFix(v, at('motans-bar', 5), t1 + DWELL_MS)).toMatchObject({ paused: true });
    // jitter to 25 m and an inaccurate fix keep the pause; remaining time stays still
    const remainingAt = (t: number) => v.expiresAtSec * 1000 - t;
    applyFix(v, at('motans-bar', 25), t1 + DWELL_MS + 10_000);
    const r0 = remainingAt(t1 + DWELL_MS + 10_000);
    applyFix(v, at('motans-bar', 0, 90), t1 + DWELL_MS + 20_000);
    applyFix(v, at('motans-bar'), t1 + DWELL_MS + 30_000);
    expect(remainingAt(t1 + DWELL_MS + 30_000)).toBeGreaterThanOrEqual(r0 - 1000);
    // leaving (60 m) ends it at once; the extra time stays earned
    const left = applyFix(v, at('motans-bar', 60), t1 + DWELL_MS + 40_000);
    expect(left).toMatchObject({ paused: false, pausedSec: 40 });
    expect(v.expiresAtSec).toBe(base + 40);
    // signal loss: no fix after a new pause -> it lapses FIX_TTL_MS after the last one
    const t2 = t1 + 200_000;
    applyFix(v, at('motans-bar'), t2);
    applyFix(v, at('motans-bar'), t2 + DWELL_MS);
    expect(isPausedAt(v.arrivalPause, t2 + DWELL_MS + FIX_TTL_MS - 1)).toBe(true);
    expect(isPausedAt(v.arrivalPause, t2 + DWELL_MS + FIX_TTL_MS)).toBe(false);
  });

  it('never extends an expired or redeemed pass and caps the total pause', () => {
    const expired = pass(10);
    expect(applyFix(expired, at('motans-bar'), T0 + 11_000)).toEqual({ ok: false, error: 'NOT_ACTIVE' });
    expect(applyFix({ ...pass(), status: 'redeemed' }, at('motans-bar'), T0)).toEqual({ ok: false, error: 'NOT_ACTIVE' });

    const v = pass();
    let t = T0;
    applyFix(v, at('motans-bar'), t);
    for (t = T0 + DWELL_MS; t < T0 + MAX_PAUSE_MS + 5 * 60_000; t += 10_000) applyFix(v, at('motans-bar'), t);
    expect(v.expiresAtSec).toBe(Math.floor(T0 / 1000) + 600 + MAX_PAUSE_MS / 1000);
    expect(isPausedAt(v.arrivalPause, t)).toBe(false);
  });

  const open: RadarStore[] = [];
  afterEach(() => open.splice(0).forEach((s) => s.close()));

  it('server: only the owner can pause, the scan honours the paused deadline, no coordinates are stored', () => {
    const clock = { t: T0 };
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false, now: () => clock.t, crowdUptake: false, sensors: false });
    open.push(store);
    store.conductor('approve_220');
    const v = store.claim({ deviceId: 'fan-a', idempotencyKey: 'k1' }).voucher!;
    expect(store.reportArrival('fan-b', v.voucherId, at(v.venueId))).toEqual({ ok: false, error: 'NOT_FOUND' });
    const issued = v.expiresAtSec;
    // arrive near the end of the window and wait at the counter past the issued expiry
    clock.t = issued * 1000 - 60_000;
    store.reportArrival('fan-a', v.voucherId, at(v.venueId));
    for (let i = 1; i <= 12; i++) {
      clock.t += 10_000;
      expect(store.reportArrival('fan-a', v.voucherId, at(v.venueId)).ok).toBe(true);
    }
    expect(clock.t).toBeGreaterThan(issued * 1000);
    const r = store.redeem({ voucherId: v.voucherId, venueId: v.venueId, method: 'ed25519_qr' });
    expect(r.ok).toBe(true);
    const saved = JSON.stringify(store.snapshot().vouchers.find((x) => x.voucherId === v.voucherId));
    expect(saved).not.toMatch(/lat|lng|accuracy/);
  });
});
