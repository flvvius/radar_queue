import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type BuiltApp } from '../server/app';

const LAN = { remoteAddress: '192.168.1.50' };
let built: BuiltApp | null = null;
afterEach(async () => {
  if (!built) return;
  await built.app.close();
  built.store.close();
  built = null;
});

describe('per-invite vote over HTTP (#23)', () => {
  it('ballots spend nothing; the winner still needs every confirm before a claim', async () => {
    built = await buildApp({
      serveStatic: false,
      storeOptions: { dbPath: ':memory:', autoTick: false, crowdUptake: false },
      env: { RADAR_SESSION_SECRET: 'test-secret', RADAR_OPS_CODE: 'ops-code' },
    });
    const { app, store } = built;
    store.conductor('approve_220');
    const fan = async (deviceId: string) =>
      String((await app.inject({ method: 'POST', url: '/api/session', payload: { deviceId }, ...LAN })).headers['set-cookie']).split(';')[0];
    const b = await fan('dev-bbbbbbbb');
    const c = await fan('dev-cccccccc');
    const sq = (await app.inject({ method: 'POST', url: '/api/squads', headers: { cookie: b }, payload: { displayName: 'B' }, ...LAN })).json();
    await app.inject({ method: 'POST', url: '/api/squads/join', headers: { cookie: c }, payload: { joinCode: sq.squad.joinCode, displayName: 'C' }, ...LAN });
    const squadId = sq.squad.squadId as string;
    const bars = store.snapshot().activeCampaign!.allocations.filter((x) => x.status === 'active' && x.cap - x.claimed >= 2).map((x) => x.venueId);
    const rally = (cookie: string, payload: object) =>
      app.inject({ method: 'POST', url: '/api/squads/rally', headers: { cookie }, payload: { squadId, ...payload }, ...LAN }).then((r) => r.json());
    const claim = (venueId: string) =>
      app.inject({ method: 'POST', url: '/api/vouchers/claim', headers: { cookie: b }, payload: { squadId, venueId }, ...LAN }).then((r) => r.json());

    const inv = await rally(b, { venueId: bars[0], vote: true });
    expect(inv).toMatchObject({ ok: true, state: 'voting' });
    // simultaneous ballots, one of them retried
    await Promise.all([
      rally(b, { quoteId: inv.quoteId, ballot: bars[1] }),
      rally(c, { quoteId: inv.quoteId, ballot: bars[1] }),
      rally(c, { quoteId: inv.quoteId, ballot: bars[1] }),
    ]);
    const seen = (await app.inject({ url: `/api/squads/rally?squadId=${squadId}`, headers: { cookie: b }, ...LAN })).json();
    expect(seen).toMatchObject({ state: 'pending', venueId: bars[1], approvals: 0 });
    expect(seen.vote).toMatchObject({ outcome: 'winner', voted: 2, yourChoice: bars[1] });
    expect(store.snapshot().vouchers).toHaveLength(0);
    expect((await claim(bars[1])).reason).toBe('CONSENT_REQUIRED');
    await rally(b, { venueId: bars[1], quoteId: seen.quoteId });
    expect((await rally(c, { venueId: bars[1], quoteId: seen.quoteId })).state).toBe('ready');
    const r = await claim(bars[1]);
    expect(r.ok).toBe(true);
    expect(r.vouchers[0].venueId).toBe(bars[1]);
  });
});
