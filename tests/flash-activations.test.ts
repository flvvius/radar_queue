import { describe, expect, it } from 'vitest';
import { RadarStore } from '../server/store';
import { FlashActivations } from '../server/flash-activations';
import { FLASH_KIND_IDS, FLASH_KINDS, simReserveSlots, slotsLeft, suggestFlashActivation } from '../src/engine/flash-activations';
import { NIBIRU_VENUES, VENUE_BY_ID } from '../src/engine/nibiru-venues';

const T0 = 1_800_000_000_000;

function setup() {
  let now = T0;
  const store = new RadarStore({ dbPath: ':memory:', autoTick: false, now: () => now, crowdUptake: false, sensors: false });
  const flash = new FlashActivations(store, { now: () => now, rand: () => 0.5 });
  return { store, flash, advance: (ms: number) => (now += ms) };
}

describe('flash activations', () => {
  it('never oversells slots or budget; expiry gives the slot and hold back; redeem settles once', () => {
    const { store, flash, advance } = setup();
    const cost = FLASH_KINDS.sampling.costPerSlotCents;
    const sponsorBefore = store.sponsorAvailableCents('Red Bull');

    // budget for 3 slots, 5 slots offered: the budget is the binding limit
    const d = flash.deploy({ kind: 'sampling', jamVenueId: 'bar-nord', spotVenueId: 'motans-bar', durationMin: 15, slots: 5, budgetEur: (3 * cost) / 100 });
    expect(d.ok).toBe(true);
    const id = d.activation!.id;
    // the whole budget is reserved against the sponsor while live, so Vouchers cannot spend it too
    expect(store.sponsorAvailableCents('Red Bull')).toBe(sponsorBefore - 3 * cost);

    const results = Array.from({ length: 8 }, (_, i) => flash.claim(`fan-${i}`, id));
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect(results.slice(3).every((r) => r.reason === 'BUDGET_EXHAUSTED')).toBe(true);
    // same fan again: the same pass, no second slot
    expect(flash.claim('fan-0', id)).toMatchObject({ ok: true, reason: 'ALREADY_CLAIMED', pass: { voucherId: results[0].pass!.voucherId } });
    expect(store.plan.budget(`flash-${id}`)).toEqual({ cap_cents: 3 * cost, held_cents: 3 * cost, spent_cents: 0 });

    // staff redeem from the signed QR at the spot; a retry is a duplicate, the wrong bar is refused
    const qr = results[0].pass!.qrPayload;
    expect(flash.redeem({ qrPayload: qr, venueId: 'sunset-bar' })).toMatchObject({ ok: false, error: 'WRONG_VENUE' });
    expect(flash.redeem({ qrPayload: qr, venueId: 'motans-bar' })).toMatchObject({ ok: true, outcome: 'accepted' });
    expect(flash.redeem({ qrPayload: qr, venueId: 'motans-bar' })).toMatchObject({ ok: true, outcome: 'duplicate' });
    expect(store.plan.budget(`flash-${id}`)).toEqual({ cap_cents: 3 * cost, held_cents: 2 * cost, spent_cents: cost });
    // a Voucher QR / unknown code is not ours: the caller falls through to the store
    expect(flash.redeem({ shortCode: 'NIB-0000', venueId: 'motans-bar' })).toBeNull();

    // passes expire: slot and hold come back, and a new fan can claim one
    advance(16 * 60_000);
    flash.tick();
    expect(store.plan.budget(`flash-${id}`)).toEqual({ cap_cents: 3 * cost, held_cents: 0, spent_cents: cost });
    const l = flash.ledgerOf(id);
    expect(l.observed).toEqual({ claimed: 0, redeemed: 1, expired: 2 });
    // the activation itself ended at 15 min
    expect(flash.claim('fan-late', id).reason).toBe('ENDED');
    // after it ends only the settled money stays reserved
    expect(store.sponsorAvailableCents('Red Bull')).toBe(sponsorBefore - cost);
  });

  it('a late scan flagged over cap does not hold a slot the database never took', () => {
    const { flash, advance } = setup();
    const d = flash.deploy({ kind: 'sampling', jamVenueId: 'bar-nord', spotVenueId: 'motans-bar', durationMin: 30, slots: 2 });
    const id = d.activation!.id;
    const [p0] = ['fan-0', 'fan-1'].map((f) => flash.claim(f, id).pass!);
    // both passes expire unused: their slots come back and two new fans take them
    advance(p0.expiresAtSec * 1000 - T0 + 60_000);
    flash.tick();
    const later = ['fan-2', 'fan-3'].map((f) => flash.claim(f, id).pass!);
    expect(later.every(Boolean)).toBe(true);
    // fan-0's till scanned in time but syncs now: honoured, flagged, no slot
    const late = flash.redeem({ qrPayload: p0.qrPayload, venueId: 'motans-bar', redeemedAtMs: p0.expiresAtSec * 1000 - 30_000, offline: true });
    expect(late).toMatchObject({ ok: true, outcome: 'review', review: 'OVER_CAP' });
    // fan-2 and fan-3 let theirs expire too: both slots are free again
    advance(later[1].expiresAtSec * 1000 - (p0.expiresAtSec * 1000 + 60_000) + 60_000);
    flash.tick();
    expect(slotsLeft(flash.list().find((x) => x.id === id)!, flash.ledgerOf(id))).toBe(2);
  });

  it('caps slots in SQL and keeps a reserve the simulated crowd cannot take', () => {
    const { store, flash } = setup();
    const d = flash.deploy({ kind: 'water', jamVenueId: 'bar-nord', spotVenueId: 'water-sud', durationMin: 10, slots: 8 });
    expect(d.ok).toBe(true);
    const id = d.activation!.id;
    const sims = Array.from({ length: 10 }, (_, i) => flash.claim(`sim-${i}`, id, 'simulation'));
    expect(sims.filter((r) => r.ok)).toHaveLength(8 - simReserveSlots(8));
    const fans = Array.from({ length: 5 }, (_, i) => flash.claim(`fan-${i}`, id));
    expect(fans.filter((r) => r.ok)).toHaveLength(simReserveSlots(8));
    expect(fans.at(-1)!.reason).toBe('SOLD_OUT');
    const row = store.db.db.prepare('SELECT committed, slots FROM flash_activations WHERE id = ?').get(id) as { committed: number; slots: number };
    expect(row).toEqual({ committed: 8, slots: 8 });
    // simulated passes never touch the sponsor budget
    expect(store.plan.budget(`flash-${id}`)?.held_cents).toBe(simReserveSlots(8) * FLASH_KINDS.water.costPerSlotCents);
    expect(() => store.db.db.prepare('UPDATE flash_activations SET committed = 9 WHERE id = ?').run(id)).toThrow();
  });

  it('refuses a spot too far from the jam and a second live activation at the same spot', () => {
    const { flash } = setup();
    expect(flash.deploy({ kind: 'merch', jamVenueId: 'bar-nord', spotVenueId: 'center-stage', durationMin: 10, slots: 10 }).error).toBe('BAD_VENUE');
    expect(flash.deploy({ kind: 'merch', jamVenueId: 'bar-nord', spotVenueId: 'motans-bar', durationMin: 10, slots: 10 }).ok).toBe(true);
    expect(flash.deploy({ kind: 'photo', jamVenueId: 'bar-nord', spotVenueId: 'motans-bar', durationMin: 10, slots: 10 }).error).toBe('SPOT_BUSY');
  });

  it('never offers the retired DJ pop-up and pairs each stock with a spot that can hand it out', () => {
    const { flash } = setup();
    expect(flash.deploy({ kind: 'dj', jamVenueId: 'bar-nord', spotVenueId: 'motans-bar', durationMin: 10, slots: 10 }).error).toBe('RETIRED_KIND');
    expect(FLASH_KIND_IDS).not.toContain('dj');
    expect(flash.deploy({ kind: 'sampling', jamVenueId: 'bar-nord', spotVenueId: 'wc-promenada', durationMin: 10, slots: 10 }).error).toBe('BAD_PAIRING');
    // every bar and food stand jammed: the only quiet spots are water points and toilets
    const venues = Object.fromEntries(
      NIBIRU_VENUES.map((v) => {
        const busy = v.kind === 'bar' || v.kind === 'food';
        return [v.id, { effectiveWaitMin: v.id === 'bar-nord' ? 20 : busy ? 12 : 1, severity: busy ? 'jam' : 'clear', opStatus: 'open', queueLengthEst: 60 } as const];
      }),
    );
    const s = suggestFlashActivation({ venues });
    expect(s?.kind).toBe('water');
    expect(VENUE_BY_ID[s!.spotVenueId]!.kind).toBe('water');
  });
});
