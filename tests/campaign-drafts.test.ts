import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RadarStore } from '../server/store';
import { CampaignDrafts } from '../server/campaign-drafts';
import { festivalTimeToMs, fmtFestivalTime, type CampaignDraftInput } from '../src/engine/campaign-drafts';

// controlled festival clock: 22:50 in Bucharest (UTC+3 in July)
const T0 = Date.UTC(2026, 6, 10, 19, 50);
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

function setup(dbPath = ':memory:', start = T0) {
  const clock = { now: start };
  const store = new RadarStore({ dbPath, autoTick: false, now: () => clock.now, crowdUptake: false, sensors: false });
  const drafts = new CampaignDrafts(store, { now: () => clock.now });
  return { store, drafts, clock };
}

function input(over: Partial<CampaignDraftInput> = {}): CampaignDraftInput {
  return {
    originVenueId: 'bar-nord',
    targets: [
      { venueId: 'sunset-bar', quantity: 20 },
      { venueId: 'beer-garden', quantity: 10 },
    ],
    benefitType: 'percent',
    benefitValue: 20,
    discountCapEur: 2,
    funder: 'Festival',
    budgetEur: 100,
    fanCopyRo: 'Bar Nord e plin: la Sunset −20%.',
    startAtMs: null,
    durationMin: 30,
    ...over,
  };
}

describe('manual voucher campaigns', () => {
  it('launches now with the exact terms; approval retry is idempotent; funding reserved once', () => {
    const { store, drafts } = setup();
    const before = store.sponsorAvailableCents('Festival');
    const d = drafts.create(input()).draft!;
    expect(d.status).toBe('draft');
    // max cost = 30 passes x (2 € cap + 0,50 € media fee)
    expect(d.terms.maxCostEur).toBe(75);
    expect(store.liveCampaign()).toBeNull();

    const a = drafts.approve(d.id, d.revision);
    expect(a).toMatchObject({ ok: true, draft: { status: 'active' } });
    expect(drafts.approve(d.id, d.revision)).toMatchObject({ ok: true, draft: { status: 'active' } });
    const c = store.liveCampaign()!;
    expect(c.manualDraftId).toBe(d.id);
    expect(c.allocations.map((x) => [x.venueId, x.cap, x.discountPct, x.discountCapEur])).toEqual([
      ['sunset-bar', 20, 20, 2],
      ['beer-garden', 10, 20, 2],
    ]);
    expect(store.plan.budget(c.campaignId)?.cap_cents).toBe(10_000);
    expect(store.sponsorAvailableCents('Festival')).toBe(before - 7_500);

    const r = store.claim({ deviceId: 'fan-1', venueId: 'beer-garden' });
    expect(r.ok).toBe(true);
    expect(r.voucher).toMatchObject({ campaignId: c.campaignId, discountPct: 20, discountCapEur: 2, venueId: 'beer-garden' });
    // a claim moves money from the reservation into a hold: the funder's total stays the max cost
    expect(store.sponsorAvailableCents('Festival')).toBe(before - 7_500);
  });

  it('a mode switch keeps a live offer\'s reservation at the fee it was approved with', () => {
    const { store, drafts } = setup();
    const before = store.sponsorAvailableCents('Festival');
    const d = drafts.create(input()).draft!;
    drafts.approve(d.id, d.revision);
    expect(store.sponsorAvailableCents('Festival')).toBe(before - 7_500);
    store.conductor('set_mode', { mode: 'promenade' });
    expect(store.sponsorAvailableCents('Festival')).toBe(before - 7_500);
  });

  it('schedules after midnight, refuses early claims, activates once after a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'radar-drafts-'));
    dirs.push(dir);
    const dbPath = join(dir, 'radar.db');
    const startAt = festivalTimeToMs('00:30', T0)!;
    expect(startAt - T0).toBe(100 * 60_000);
    expect(fmtFestivalTime(startAt)).toBe('00:30');

    const one = setup(dbPath);
    const before = one.store.sponsorAvailableCents('Festival');
    const d = one.drafts.create(input({ startAtMs: startAt })).draft!;
    expect(one.drafts.approve(d.id, d.revision)).toMatchObject({ ok: true, draft: { status: 'scheduled' } });
    expect(one.store.sponsorAvailableCents('Festival')).toBe(before - 7_500);
    one.clock.now = startAt - 60_000;
    one.drafts.tick();
    expect(one.store.claim({ deviceId: 'early' })).toMatchObject({ ok: false, reason: 'NO_ACTIVE_CAMPAIGN' });
    one.drafts.close();
    one.store.close();

    // server comes back after the start time
    const two = setup(dbPath, startAt + 2 * 60_000);
    expect(two.drafts.get(d.id)?.status).toBe('scheduled');
    two.drafts.tick();
    two.drafts.tick();
    const c = two.store.liveCampaign()!;
    expect(c.campaignId).toBe(`man-${d.id}`);
    // the planned end holds even after a late start
    expect(c.expiresAtMs).toBe(startAt + 30 * 60_000);
    expect(two.drafts.get(d.id)).toMatchObject({ status: 'active', campaignId: c.campaignId });
    expect(two.store.claim({ deviceId: 'fan-1' }).ok).toBe(true);
    two.drafts.close();
    two.store.close();

    // another restart: same campaign, one budget row, the issued pass kept
    const three = setup(dbPath, startAt + 3 * 60_000);
    three.drafts.tick();
    expect(three.store.liveCampaign()?.campaignId).toBe(c.campaignId);
    expect(three.store.plan.budget(c.campaignId)?.cap_cents).toBe(10_000);
    expect(three.store.vouchersForDevice('fan-1')).toHaveLength(1);
    expect(three.store.sponsorAvailableCents('Festival')).toBe(before - 7_500);
    three.drafts.close();
    three.store.close();
  });

  it('on the night clocks go back, a typed 03:10 is the first 03:10 still ahead', () => {
    // 25 Oct 2026, 02:50 summer time (23:50Z): the first 03:10 is 20 min away, not 80
    const now = Date.UTC(2026, 9, 24, 23, 50);
    expect(festivalTimeToMs('03:10', now)).toBe(Date.UTC(2026, 9, 25, 0, 10));
    // after the first 03:10 has passed (03:30 summer time = 00:30Z), the repeated one is next
    expect(festivalTimeToMs('03:10', Date.UTC(2026, 9, 25, 0, 30))).toBe(Date.UTC(2026, 9, 25, 1, 10));
    // an ordinary night is unchanged
    expect(fmtFestivalTime(festivalTimeToMs('03:10', T0)!)).toBe('03:10');
  });

  it('cancel before opening releases the reservation and never starts', () => {
    const { store, drafts, clock } = setup();
    const before = store.sponsorAvailableCents('Festival');
    const d = drafts.create(input({ startAtMs: T0 + 20 * 60_000 })).draft!;
    const s = drafts.approve(d.id, d.revision).draft!;
    expect(store.sponsorAvailableCents('Festival')).toBe(before - 7_500);
    expect(drafts.cancel(d.id, s.revision)).toMatchObject({ ok: true, draft: { status: 'cancelled' } });
    expect(store.sponsorAvailableCents('Festival')).toBe(before);
    clock.now += 25 * 60_000;
    drafts.tick();
    expect(store.liveCampaign()).toBeNull();
  });

  it('a target closing before activation fails the offer with the reason and frees the money', () => {
    const { store, drafts, clock } = setup();
    const before = store.sponsorAvailableCents('Festival');
    const d = drafts.create(input({ startAtMs: T0 + 20 * 60_000 })).draft!;
    drafts.approve(d.id, d.revision);
    store.setVenueStatus('beer-garden', 'closed');
    clock.now += 20 * 60_000;
    drafts.tick();
    const f = drafts.get(d.id)!;
    expect(f.status).toBe('failed');
    expect(f.issues?.map((i) => i.code)).toEqual(['TARGET_CLOSED']);
    expect(store.liveCampaign()).toBeNull();
    expect(store.sponsorAvailableCents('Festival')).toBe(before);
    expect(store.claim({ deviceId: 'fan-1' }).reason).toBe('NO_ACTIVE_CAMPAIGN');
  });

  it('explains conflicts: overlapping schedules, a live Plan AI campaign, capacity and budget', () => {
    const { store, drafts } = setup();
    const a = drafts.create(input({ startAtMs: T0 + 40 * 60_000 })).draft!;
    expect(drafts.approve(a.id, a.revision).ok).toBe(true);
    const b = drafts.create(input({ startAtMs: T0 + 55 * 60_000 })).draft!;
    const rb = drafts.approve(b.id, b.revision);
    expect(rb).toMatchObject({ ok: false, error: 'INVALID' });
    expect(rb.issues?.map((i) => i.code)).toEqual(['OVERLAP']);
    expect(rb.issues?.[0].messageRo).toContain('23:30');
    expect(drafts.get(b.id)?.status).toBe('draft');

    // a live Plan AI campaign is never replaced
    const ai = store.approveCampaign();
    expect(ai.ok).toBe(true);
    const now = drafts.create(input()).draft!;
    const rn = drafts.approve(now.id, now.revision);
    expect(rn.issues?.map((i) => i.code)).toContain('ACTIVE_CAMPAIGN');
    expect(store.liveCampaign()?.campaignId).toBe(ai.campaign!.campaignId);

    const big = drafts.check(input({ targets: [{ venueId: 'sunset-bar', quantity: 1000 }], budgetEur: 99_999, startAtMs: T0 + 3 * 3_600_000 }));
    expect(big.issues.map((i) => i.code)).toEqual(['OVER_CAPACITY', 'FUNDER_BUDGET']);
  });
});
