import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type BuiltApp } from '../server/app';
import type { IssuedVoucher, RadarWorldState } from '../src/engine/types';
import { createSessionManager, type Grants } from '../server/session';

const CODES: Record<string, string> = { 'sunset-bar': '1111', 'beer-garden': '2222', 'motans-bar': '3333' };
const LAN = { remoteAddress: '192.168.1.50' };

let built: BuiltApp | null = null;
afterEach(async () => {
  if (!built) return;
  await built.app.close();
  built.store.close();
  built = null;
});

async function setup() {
  built = await buildApp({
    serveStatic: false,
    storeOptions: { dbPath: ':memory:', autoTick: false, crowdUptake: false },
    env: {
      RADAR_SESSION_SECRET: 'test-secret',
      RADAR_OPS_CODE: 'ops-code',
      RADAR_STAFF_CODES: Object.entries(CODES).map(([v, c]) => `${v}:${c}`).join(','),
    },
  });
  return built;
}

const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0];

async function fan(app: BuiltApp['app'], deviceId: string) {
  const res = await app.inject({ method: 'POST', url: '/api/session', payload: { deviceId }, ...LAN });
  return { cookie: cookieOf(res), fanId: res.json().session.fanId as string };
}

describe('sessions and role-scoped access', () => {
  it('isolates passes between fans across REST, claim responses, rallies and WebSocket', async () => {
    const { app, store } = await setup();
    store.conductor('approve_220');
    const a = await fan(app, 'dev-aaaaaaaa');
    const b = await fan(app, 'dev-bbbbbbbb');
    expect(a.fanId).toBe('dev-aaaaaaaa'); // unknown local ID is adopted
    // a body deviceId cannot act as someone else
    const claim = await app.inject({
      method: 'POST', url: '/api/vouchers/claim', headers: { cookie: a.cookie }, payload: { deviceId: b.fanId }, ...LAN,
    });
    const cj = claim.json() as { ok: boolean; voucher: IssuedVoucher; state: RadarWorldState };
    expect(cj.ok).toBe(true);
    expect(cj.voucher.claimedByDeviceId).toBe(a.fanId);
    expect(cj.state.vouchers.every((v) => v.claimedByDeviceId === a.fanId)).toBe(true);
    // B cannot adopt A's now-known ID, and sees none of A's private data
    expect((await fan(app, a.fanId)).fanId).not.toBe(a.fanId);
    const sb = (await app.inject({ url: '/api/state', headers: { cookie: b.cookie }, ...LAN })).json() as RadarWorldState;
    expect(sb.vouchers).toHaveLength(0);
    // a rally returns only the caller's own pass, squad only visible to members
    const sq = (await app.inject({ method: 'POST', url: '/api/squads', headers: { cookie: b.cookie }, payload: { displayName: 'B' }, ...LAN })).json();
    const c = await fan(app, 'dev-cccccccc');
    await app.inject({ method: 'POST', url: '/api/squads/join', headers: { cookie: c.cookie }, payload: { joinCode: sq.squad.joinCode, displayName: 'C' }, ...LAN });
    const squadId = sq.squad.squadId as string;
    const bar = store.snapshot().activeCampaign!.allocations.find((x) => x.status === 'active' && x.cap - x.claimed >= 2)!.venueId;
    const claimRally = (cookie: string) => app.inject({
      method: 'POST', url: '/api/vouchers/claim', headers: { cookie }, payload: { squadId, venueId: bar }, ...LAN,
    });
    const consent = (cookie: string, payload: object) =>
      app.inject({ method: 'POST', url: '/api/squads/rally', headers: { cookie }, payload: { squadId, ...payload }, ...LAN });
    // no pass for anyone until every member agreed to this exact bar
    const early = (await claimRally(b.cookie)).json() as { ok: boolean; reason: string; vouchers?: IssuedVoucher[] };
    expect(early).toMatchObject({ ok: false, reason: 'CONSENT_REQUIRED' });
    expect((await app.inject({ url: `/api/squads/rally?squadId=${squadId}`, headers: { cookie: a.cookie }, ...LAN })).statusCode).toBe(403);
    const q1 = (await consent(b.cookie, { venueId: bar })).json();
    expect(q1).toMatchObject({ ok: true, state: 'pending', approvals: 1, needed: 2 });
    expect(JSON.stringify(q1)).not.toContain(c.fanId);
    expect((await claimRally(b.cookie)).json().reason).toBe('CONSENT_REQUIRED');
    expect((await consent(c.cookie, { venueId: bar, quoteId: q1.quoteId })).json().state).toBe('ready');
    const rally = (await claimRally(b.cookie)).json() as { ok: boolean; vouchers: IssuedVoucher[] };
    expect(rally.ok).toBe(true);
    expect(rally.vouchers.map((v) => v.claimedByDeviceId)).toEqual([b.fanId]);
    expect(rally.vouchers[0].venueId).toBe(bar);
    // the other member's retry gets their own pass; no extra solo hold in the same Campaign
    const again = (await claimRally(c.cookie)).json() as { ok: boolean; reason: string; vouchers: IssuedVoucher[] };
    expect(again).toMatchObject({ ok: true, reason: 'RALLY_ACTIVE' });
    expect(again.vouchers.map((v) => v.claimedByDeviceId)).toEqual([c.fanId]);
    const meeting = rally.vouchers[0].rallyArrival!;
    expect(again.vouchers[0].rallyArrival).toEqual(meeting);
    expect(meeting.startMs).toBeLessThan(meeting.endMs);
    expect(meeting.endMs).toBeLessThanOrEqual(rally.vouchers[0].expiresAtSec * 1000);
    const solo = (await app.inject({ method: 'POST', url: '/api/vouchers/claim', headers: { cookie: c.cookie }, payload: {}, ...LAN })).json();
    expect(solo).toMatchObject({ ok: true, reason: 'ALREADY_CLAIMED' });
    expect(solo.voucher.squadId).toBe(squadId);
    const sa = (await app.inject({ url: '/api/state', headers: { cookie: a.cookie }, ...LAN })).json() as RadarWorldState;
    expect(Object.keys(sa.squads)).toHaveLength(0);
    expect(sa.vouchers.map((v) => v.claimedByDeviceId)).toEqual([a.fanId]);
    // ping requires membership
    const ping = await app.inject({
      method: 'POST', url: '/api/squads/ping', headers: { cookie: a.cookie }, payload: { squadId: sq.squad.squadId, targetMemberId: c.fanId, fromName: 'x' }, ...LAN,
    });
    expect(ping.statusCode).toBe(403);
    // realtime feed is filtered the same way
    await app.ready();
    const ws = await app.injectWS('/ws', { headers: { cookie: a.cookie } });
    // a client message asks for a fresh snapshot (the first one may predate this listener)
    const next = new Promise<{ state: RadarWorldState }>((res) => ws.on('message', (d: unknown) => res(JSON.parse(String(d)))));
    ws.send('ping');
    const msg = await next;
    ws.terminate();
    expect(msg.state.vouchers.map((v) => v.claimedByDeviceId)).toEqual([a.fanId]);
    expect(Object.keys(msg.state.squads)).toHaveLength(0);
  });

  it('gates ops, conductor and demo paths for plain fans; the code-free demo entry works from any host', async () => {
    const { app, store } = await setup();
    expect((await app.inject({ method: 'POST', url: '/api/ops/approve', payload: {}, ...LAN })).statusCode).toBe(401);
    const f = await fan(app, 'dev-dddddddd');
    const h = { cookie: f.cookie };
    expect((await app.inject({ method: 'POST', url: '/api/conductor', headers: h, payload: { action: 'reset_calm' }, ...LAN })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/copilot/query', headers: h, payload: { query: 'x' }, ...LAN })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/demo/poster-link?zoneId=nibiru-arena', headers: h, ...LAN })).statusCode).toBe(403);
    // #63: /ops and /staff need no code: a LAN phone or a deployed URL gets the demo run with demo controls
    const lan = await app.inject({ method: 'POST', url: '/api/session/demo', payload: { deviceId: 'dev-dddddddd' }, ...LAN });
    expect(lan.json().session).toMatchObject({ ops: true, venues: ['*'], demo: true, demoControls: true });
    expect(lan.json().session.fanId).not.toBe(f.fanId); // a known device ID is never adopted off-loopback
    const proxied = await app.inject({ method: 'POST', url: '/api/session/demo', payload: {}, headers: { 'x-forwarded-for': '1.2.3.4' } });
    expect((await app.inject({ method: 'POST', url: '/api/conductor', headers: { cookie: cookieOf(proxied) }, payload: { action: 'reset_calm' }, remoteAddress: '10.0.0.9' })).json().ok).toBe(true);
    expect((await app.inject({ url: '/api/session', ...LAN })).json().demoAvailable).toBe(true);
    // ops code: approve allowed, conductor still demo-only
    const ops = await app.inject({ method: 'POST', url: '/api/session/login', headers: h, payload: { code: 'ops-code' }, ...LAN });
    const oh = { cookie: cookieOf(ops) };
    expect(ops.json().session).toMatchObject({ fanId: f.fanId, ops: true });
    const approve = (payload: object) => app.inject({ method: 'POST', url: '/api/ops/approve', headers: oh, payload, ...LAN });
    expect((await approve({})).statusCode).toBe(409);
    store.conductor('trigger_surge');
    const plan = store.snapshot().proposedCampaign!;
    expect((await approve({ campaignId: plan.campaignId, cap: plan.totalCap - 1 })).statusCode).toBe(409);
    expect((await approve({ campaignId: plan.campaignId, cap: plan.totalCap })).json().ok).toBe(true);
    expect((await app.inject({ method: 'POST', url: '/api/conductor', headers: oh, payload: { action: 'reset_calm' }, ...LAN })).statusCode).toBe(403);
    // loopback demo: zero-config, all roles
    const demo = await app.inject({ method: 'POST', url: '/api/session/demo', payload: { deviceId: 'dev-local01' } });
    expect(demo.json().session).toMatchObject({ fanId: 'dev-local01', demo: true });
    expect((await app.inject({ method: 'POST', url: '/api/conductor', headers: { cookie: cookieOf(demo) }, payload: { action: 'approve_220' } })).json().ok).toBe(true);
  });

  it('venue problem reports: fans cannot mark a bar broken, its staff can', async () => {
    const { app, store } = await setup();
    const report = (cookie: string, venueId: string) =>
      app.inject({ method: 'POST', url: '/api/friction', headers: { cookie }, payload: { venueId, code: 'pos_offline' }, ...LAN });
    for (const id of ['dev-ffffff01', 'dev-ffffff02', 'dev-ffffff03']) {
      expect((await report((await fan(app, id)).cookie, 'sunset-bar')).statusCode).toBe(403);
    }
    expect(store.snapshot().venues['sunset-bar'].frictionCounts.pos_offline).toBe(0);
    const staff = cookieOf(await app.inject({ method: 'POST', url: '/api/session/login', payload: { code: CODES['sunset-bar'], venueId: 'sunset-bar' }, ...LAN }));
    expect((await report(staff, 'beer-garden')).statusCode).toBe(403);
    expect((await report(staff, 'sunset-bar')).json().ok).toBe(true);
    expect(store.snapshot().venues['sunset-bar'].frictionCounts.pos_offline).toBe(1);
  });

  it('staff redeem: venue-scoped, signed QR or short code only, holder redacted', async () => {
    const { app, store } = await setup();
    store.conductor('approve_220');
    const f = await fan(app, 'dev-eeeeeeee');
    const v = (await app.inject({ method: 'POST', url: '/api/vouchers/claim', headers: { cookie: f.cookie }, payload: {}, ...LAN })).json().voucher as IssuedVoucher;
    const other = Object.keys(CODES).find((id) => id !== v.venueId)!;
    expect((await app.inject({ method: 'POST', url: '/api/session/login', payload: { code: CODES[v.venueId], venueId: other }, ...LAN })).statusCode).toBe(401);
    const login = await app.inject({ method: 'POST', url: '/api/session/login', payload: { code: CODES[v.venueId], venueId: v.venueId }, ...LAN });
    const h = { cookie: cookieOf(login) };
    const post = (payload: object) => app.inject({ method: 'POST', url: '/api/staff/redeem', headers: h, payload, ...LAN });
    expect((await post({ voucherId: v.voucherId, venueId: v.venueId })).statusCode).toBe(400);
    expect((await post({ qrPayload: v.qrPayload, venueId: other })).statusCode).toBe(403);
    const scan = { qrPayload: v.qrPayload, venueId: v.venueId, eventId: 'scan-test-1', scannerSeq: 1, redeemedAtMs: v.issuedAtMs, offline: true };
    const ok = (await post(scan)).json() as { ok: boolean; voucher: IssuedVoucher; state: RadarWorldState };
    expect(ok.ok).toBe(true);
    expect(ok.voucher.claimedByDeviceId).toBe('');
    expect(ok.state.vouchers.every((x) => x.venueId === v.venueId && x.claimedByDeviceId === '')).toBe(true);
    expect((await post(scan)).json().status).toBe('duplicate');
    const second = await app.inject({ method: 'POST', url: '/api/session/login', payload: { code: CODES[v.venueId], venueId: v.venueId }, ...LAN });
    const sync = await app.inject({ method: 'POST', url: '/api/staff/redeem', headers: { cookie: cookieOf(second) }, payload: { batch: [scan] }, ...LAN });
    expect(sync.json().results[0]).toMatchObject({ ok: false, status: 'conflict', voucher: { claimedByDeviceId: '' } });
    expect(store.snapshot().kpis.verifiedRedemptions).toBe(1);
    const status = await app.inject({ method: 'POST', url: '/api/staff/status', headers: h, payload: { venueId: other, opStatus: 'paused_manual' }, ...LAN });
    expect(status.statusCode).toBe(403);
  });

  it('staff redeem: a till whose clock is 10 min behind still scans online', async () => {
    const { app, store } = await setup();
    store.conductor('approve_220');
    const f = await fan(app, 'dev-eeeeee99');
    const v = (await app.inject({ method: 'POST', url: '/api/vouchers/claim', headers: { cookie: f.cookie }, payload: {}, ...LAN })).json().voucher as IssuedVoucher;
    const login = await app.inject({ method: 'POST', url: '/api/session/login', payload: { code: CODES[v.venueId], venueId: v.venueId }, ...LAN });
    const tillNow = Date.now() - 10 * 60_000;
    const r = await app.inject({
      method: 'POST',
      url: '/api/staff/redeem',
      headers: { cookie: cookieOf(login) },
      payload: { qrPayload: v.qrPayload, venueId: v.venueId, eventId: 'scan-skew-1', scannerSeq: 1, redeemedAtMs: tillNow, sentAtMs: tillNow },
      ...LAN,
    });
    expect(r.json()).toMatchObject({ ok: true, voucher: { redeemedVia: 'online' } });
  });
});

describe('staff and ops session lifetime', () => {
  it('a rotated code or a finished shift ends staff rights, not the fan identity', () => {
    let t = Date.UTC(2026, 6, 10, 20, 0, 0);
    const env = { RADAR_SESSION_SECRET: 'test-secret', RADAR_STAFF_CODES: 'sunset-bar:1111', RADAR_OPS_CODE: 'ops-1' } as NodeJS.ProcessEnv;
    const a = createSessionManager({ env, now: () => t });
    const cookie = (g: Grants) => a.cookie(g, false).split(';')[0];
    const staff = cookie({ fanId: 'fan-abcdef', ops: false, venues: ['sunset-bar'], demo: false });
    expect(a.read({ cookie: staff })).toMatchObject({ venues: ['sunset-bar'] });
    const rotated = createSessionManager({ env: { ...env, RADAR_STAFF_CODES: 'sunset-bar:2222' }, now: () => t });
    expect(rotated.read({ cookie: staff })).toEqual({ fanId: 'fan-abcdef', ops: false, venues: [], demo: false });
    t += 17 * 3600_000;
    expect(a.read({ cookie: staff })).toMatchObject({ fanId: 'fan-abcdef', venues: [] });
  });

  it('re-issuing a cookie keeps the shift end; demo cookies lose their rights once demo login is off', () => {
    let t = Date.UTC(2026, 6, 10, 20, 0, 0);
    const env = { RADAR_SESSION_SECRET: 'test-secret', RADAR_STAFF_CODES: 'sunset-bar:1111' } as NodeJS.ProcessEnv;
    const a = createSessionManager({ env, now: () => t });
    const cookie = (g: Grants) => a.cookie(g, false).split(';')[0];
    // a boot refresh every 15 h re-sends the decoded grants: the shift still ends 16 h after login
    let c = cookie({ fanId: 'fan-abcdef', ops: false, venues: ['sunset-bar'], demo: false });
    t += 15 * 3600_000;
    c = cookie(a.read({ cookie: c })!);
    t += 2 * 3600_000;
    expect(a.read({ cookie: c })).toMatchObject({ fanId: 'fan-abcdef', venues: [] });
    // demo entry while it was allowed; later RADAR_DEMO_LOGIN=off
    const demo = cookie({ fanId: 'fan-demo01', ops: true, venues: ['*'], demo: true });
    const off = createSessionManager({ env: { ...env, RADAR_DEMO_LOGIN: 'off' }, now: () => t });
    expect(off.read({ cookie: demo })).toEqual({ fanId: 'fan-demo01', ops: false, venues: [], demo: false });
    expect(off.canDemo(off.read({ cookie: demo }))).toBe(false);
  });
});
