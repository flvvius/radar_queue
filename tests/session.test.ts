import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type BuiltApp } from '../server/app';
import type { IssuedVoucher, RadarWorldState } from '../src/engine/types';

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
    const rally = (await app.inject({
      method: 'POST', url: '/api/vouchers/claim', headers: { cookie: b.cookie }, payload: { squadId: sq.squad.squadId }, ...LAN,
    })).json() as { ok: boolean; vouchers: IssuedVoucher[] };
    expect(rally.ok).toBe(true);
    expect(rally.vouchers.map((v) => v.claimedByDeviceId)).toEqual([b.fanId]);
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

  it('gates ops, conductor and demo paths; demo entry is loopback-only', async () => {
    const { app, store } = await setup();
    expect((await app.inject({ method: 'POST', url: '/api/ops/approve', payload: {}, ...LAN })).statusCode).toBe(401);
    const f = await fan(app, 'dev-dddddddd');
    const h = { cookie: f.cookie };
    expect((await app.inject({ method: 'POST', url: '/api/conductor', headers: h, payload: { action: 'reset_calm' }, ...LAN })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/copilot/query', headers: h, payload: { query: 'x' }, ...LAN })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/demo/poster-link?zoneId=nibiru-arena', headers: h, ...LAN })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/session/demo', payload: {}, ...LAN })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/session/demo', payload: {}, headers: { 'x-forwarded-for': '1.2.3.4' } })).statusCode).toBe(403);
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
    const ok = (await post({ qrPayload: v.qrPayload, venueId: v.venueId })).json() as { ok: boolean; voucher: IssuedVoucher; state: RadarWorldState };
    expect(ok.ok).toBe(true);
    expect(ok.voucher.claimedByDeviceId).toBe('');
    expect(ok.state.vouchers.every((x) => x.venueId === v.venueId && x.claimedByDeviceId === '')).toBe(true);
    const status = await app.inject({ method: 'POST', url: '/api/staff/status', headers: h, payload: { venueId: other, opStatus: 'paused_manual' }, ...LAN });
    expect(status.statusCode).toBe(403);
  });
});
