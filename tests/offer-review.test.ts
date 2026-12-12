import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type BuiltApp } from '../server/app';
import { requiredBudgetEur, termsFromCampaign, type ReviewedOfferTerms } from '../src/engine/offer-review';
import type { RadarWorldState } from '../src/engine/types';

const LAN = { remoteAddress: '192.168.1.50' };
const opened: BuiltApp[] = [];
afterEach(async () => {
  for (const b of opened.splice(0)) {
    await b.app.close();
    b.store.close();
  }
});

const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0];

async function setup() {
  const clock = { t: Date.UTC(2026, 11, 12, 21, 0) };
  const b = await buildApp({
    serveStatic: false,
    storeOptions: { dbPath: ':memory:', autoTick: false, crowdUptake: false, now: () => clock.t },
    env: { RADAR_SESSION_SECRET: 'test-secret', RADAR_OPS_CODE: 'ops-code' },
  });
  opened.push(b);
  const f = await b.app.inject({ method: 'POST', url: '/api/session', payload: {}, ...LAN });
  const login = await b.app.inject({ method: 'POST', url: '/api/session/login', headers: { cookie: cookieOf(f) }, payload: { code: 'ops-code' }, ...LAN });
  const cookie = cookieOf(login);
  const read = async () => (await b.app.inject({ method: 'GET', url: '/api/state', headers: { cookie }, ...LAN })).json() as RadarWorldState;
  const approve = (offer: RadarWorldState['proposedCampaign'], terms: ReviewedOfferTerms) =>
    b.app.inject({ method: 'POST', url: '/api/ops/approve', headers: { cookie }, payload: { campaignId: offer!.campaignId, cap: offer!.totalCap, terms }, ...LAN });
  b.store.conductor('trigger_surge');
  return { ...b, read, approve };
}

describe('reviewed offer approval (#41)', () => {
  it('stores exactly the edited draft; fans get the edited terms; a second approval of the same draft is stale', async () => {
    const s = await setup();
    const offer = (await s.read()).proposedCampaign!;
    expect(offer.status).toBe('proposed');
    const terms = termsFromCampaign(offer);
    const [t0] = terms.targets;
    Object.assign(t0, { cap: 30, discountPct: 20, discountCapEur: 2, sponsorName: 'Festival' });
    terms.targets = [t0];
    terms.mediaFeePerRedeemEur = 0.6;
    terms.validityMin = 15;
    terms.fanCopyRo = 'Coadă scurtă la bar, −20% cu Festivalul.';
    terms.budgetCeilingEur = requiredBudgetEur(terms) + 10;
    terms.revision = 4;

    const res = await s.approve(offer, terms);
    expect(res.json()).toMatchObject({ ok: true });
    const c = (await s.read()).activeCampaign!;
    expect(c.campaignId).toBe(offer.campaignId);
    expect(c.totalCap).toBe(30);
    expect(c.allocations).toHaveLength(1);
    expect(c.allocations[0]).toMatchObject({ venueId: t0.venueId, cap: 30, discountPct: 20, discountCapEur: 2, sponsorName: 'Festival', status: 'active' });
    expect(c).toMatchObject({ mediaFeePerRedeemEur: 0.6, fanCopyRo: terms.fanCopyRo, budgetCeilingEur: terms.budgetCeilingEur });
    expect(c.expiresAtMs - c.createdAtMs).toBe(15 * 60_000);
    expect(c.review).toMatchObject({ baseCampaignId: offer.campaignId, revision: 4 });
    expect(c.review!.changed).toEqual(expect.arrayContaining([`cap:${t0.venueId}`, 'fanCopyRo', 'validityMin']));
    expect(s.store.plan.budget(c.campaignId)?.cap_cents).toBe(Math.round(terms.budgetCeilingEur * 100));

    const claim = s.store.claim({ deviceId: 'fan-a', idempotencyKey: 'k1' });
    expect(claim.ok).toBe(true);
    expect(claim.voucher).toMatchObject({ venueId: t0.venueId, discountPct: 20, discountCapEur: 2, sponsorName: 'Festival' });

    // a colleague approving the same (or another) draft afterwards: stale, live campaign untouched
    const again = await s.approve(offer, { ...terms, targets: [{ ...t0, cap: 99 }] });
    expect(again.statusCode).toBe(409);
    expect((await s.read()).activeCampaign!.totalCap).toBe(30);
  });

  it('rejects over-budget, unavailable-target and malformed drafts and leaves the proposal open', async () => {
    const s = await setup();
    const offer = (await s.read()).proposedCampaign!;
    const terms = termsFromCampaign(offer);

    const over = await s.approve(offer, { ...terms, budgetCeilingEur: 1 });
    expect(over.statusCode).toBe(422);
    expect(over.json().reason).toBe('OVER_BUDGET');

    const target = terms.targets[0].venueId;
    s.store.setVenueStatus(target, 'closed');
    const closed = await s.approve(offer, terms);
    expect(closed.statusCode).toBe(422);
    expect(closed.json().reason).toBe('TARGET_UNAVAILABLE');

    const bad = await s.approve(offer, { ...terms, targets: 'x' } as unknown as ReviewedOfferTerms);
    expect(bad.statusCode).toBe(400);

    const state = await s.read();
    expect(state.activeCampaign?.status === 'active').toBe(false);
    expect(state.proposedCampaign?.campaignId).toBe(offer.campaignId);
  });
});
