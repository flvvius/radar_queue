import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildApp, type BuiltApp } from '../server/app';
import { RadarStore } from '../server/store';
import { sessionFromGrants } from '../server/sessions';

const LAN = { remoteAddress: '192.168.1.50' };
const opened: BuiltApp[] = [];
const stores: RadarStore[] = [];
const files: string[] = [];

afterEach(async () => {
  for (const b of opened.splice(0)) {
    await b.app.close();
    b.store.close();
  }
  for (const s of stores.splice(0)) s.close();
  for (const f of files.splice(0)) for (const x of [f, `${f}-wal`, `${f}-shm`]) fs.rmSync(x, { force: true });
});

async function open(clock?: { t: number }): Promise<BuiltApp> {
  const b = await buildApp({
    serveStatic: false,
    storeOptions: { dbPath: ':memory:', autoTick: false, crowdUptake: false, now: clock ? () => clock.t : undefined },
    env: { RADAR_SESSION_SECRET: 'test-secret', RADAR_OPS_CODE: 'ops-code' },
  });
  opened.push(b);
  return b;
}

function store(dbPath = ':memory:'): RadarStore {
  const s = new RadarStore({ dbPath, autoTick: false, crowdUptake: false });
  stores.push(s);
  return s;
}

const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0];
const count = (s: RadarStore, sql: string) => Number((s.plan.db.prepare(sql).get() as { n: number }).n);

async function operator(app: BuiltApp['app']): Promise<string> {
  const f = await app.inject({ method: 'POST', url: '/api/session', payload: {}, ...LAN });
  const res = await app.inject({ method: 'POST', url: '/api/session/login', headers: { cookie: cookieOf(f) }, payload: { code: 'ops-code' }, ...LAN });
  return cookieOf(res);
}

describe('what-if isolation and approval revision', () => {
  it('a scenario stays private; an approval reviewed on an older revision is stale', async () => {
    const clock = { t: Date.UTC(2026, 11, 12, 21, 0) };
    const { app, store: s } = await open(clock);
    const cookie = await operator(app);
    s.conductor('trigger_surge');
    const read = async () => (await app.inject({ method: 'GET', url: '/api/state', headers: { cookie }, ...LAN })).json();
    const before = await read();
    const w = (
      await app.inject({ method: 'POST', url: '/api/twin/what-if', headers: { cookie }, payload: { setDelayMin: 20, ambientTempC: 34, brokenVenueId: 'sunset-bar' }, ...LAN })
    ).json();
    expect(w.scenarioId).toMatch(/^scn-/);
    expect(w.inputRevision).toBe(before.planRevision);
    expect(w.branches.NO_ACTION.waitSeries['bar-nord'].length).toBeGreaterThan(10);
    const after = await read();
    expect(after.forecast).toEqual(before.forecast);
    expect(after.whatIfSummary).toEqual(before.whatIfSummary);

    const offer = { campaignId: before.proposedCampaign.campaignId, cap: before.proposedCampaign.totalCap };
    const stale = await app.inject({ method: 'POST', url: '/api/ops/approve', headers: { cookie }, payload: { ...offer, inputRevision: before.planRevision - 1 }, ...LAN });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe('stale_plan');
    const ok = await app.inject({ method: 'POST', url: '/api/ops/approve', headers: { cookie }, payload: { ...offer, inputRevision: before.planRevision }, ...LAN });
    expect(ok.json().ok).toBe(true);
  });
});

describe('observation batch', () => {
  it('applies every count and refreshes the twin once, not once per count', async () => {
    const clock = { t: Date.UTC(2026, 11, 12, 21, 0) };
    const { app, store: s } = await open(clock);
    const cookie = await operator(app);
    let runs = 0;
    const orig = s.runTwin.bind(s);
    s.runTwin = (h?: number) => (runs++, orig(h));
    const observations = Array.from({ length: 5 }, (_, i) => ({
      eventId: `batch-${i}`,
      venueId: 'bar-nord',
      kind: 'manual_count',
      value: 10 + i,
      observedAt: clock.t - (5 - i) * 1000,
    }));
    const res = await app.inject({ method: 'POST', url: '/api/v1/observations/batch', headers: { cookie }, payload: { observations }, ...LAN });
    expect(res.json().results.map((r: { status: string }) => r.status)).toEqual(Array(5).fill('accepted'));
    expect(runs).toBe(1);
  });
});

describe('plan ledger', () => {
  it('contention: 100 claims vs 2 places; a party of 3 gets none; holds match passes', () => {
    const s = store();
    expect(s.approveCampaign(2).ok).toBe(true);
    const c = s.snapshot().activeCampaign!;
    expect(c.totalCap).toBe(2);
    const sq = s.createSquad('dev-p1xxxx', 'A').squad!;
    s.joinSquad('dev-p2xxxx', sq.joinCode, 'B');
    s.joinSquad('dev-p3xxxx', sq.joinCode, 'C');
    expect(s.claim({ deviceId: 'dev-p1xxxx', squadId: sq.squadId }).ok).toBe(false);
    let wins = 0;
    for (let i = 0; i < 100; i++) if (s.claim({ deviceId: `dev-f${i}xxxx`, idempotencyKey: `k${i}` }).ok) wins++;
    expect(wins).toBe(2);
    expect(count(s, "SELECT COUNT(*) AS n FROM ledger WHERE effect_key LIKE 'hold:%'")).toBe(2);
    const b = s.plan.budget(c.campaignId)!;
    expect(b.held_cents).toBe(count(s, "SELECT SUM(held_delta) AS n FROM ledger"));
    expect(b.held_cents + b.spent_cents).toBeLessThanOrEqual(b.cap_cents);
    expect(count(s, 'SELECT SUM(allocated) AS n FROM arrival_slots')).toBe(2);
  });

  it('simulated passes write sim: effects; redemption moves held to spent', () => {
    const s = store();
    s.conductor('approve_220');
    const cid = s.snapshot().activeCampaign!.campaignId;
    const v = s.claim({ deviceId: 'dev-real01' }).voucher!;
    const held = s.plan.budget(cid)!.held_cents;
    expect(held).toBeGreaterThan(0);
    expect(s.redeem({ voucherId: v.voucherId, venueId: v.venueId }).ok).toBe(true);
    const b = s.plan.budget(cid)!;
    expect(b.held_cents).toBe(0);
    expect(b.spent_cents).toBeGreaterThan(0);
    expect(b.spent_cents).toBeLessThanOrEqual(held);
    s.conductor('simulate_squad_rally');
    expect(count(s, "SELECT COUNT(*) AS n FROM ledger WHERE effect_key LIKE 'sim:hold:%'")).toBeGreaterThan(0);
  });

  it('a live campaign keeps its own fee when ops switch to promenade', () => {
    const s = store();
    s.conductor('approve_220');
    const c = s.snapshot().activeCampaign!;
    s.conductor('set_mode', { mode: 'promenade' });
    const v = s.claim({ deviceId: 'dev-mode01' }).voucher!;
    // hold = discount cap + the campaign's frozen media fee (not promenade's €0.75)
    const feeCents = Math.round(c.mediaFeePerRedeemEur * 100);
    expect(s.plan.budget(c.campaignId)!.held_cents).toBe(Math.round(v.discountCapEur * 100) + feeCents);
  });

  it('demo passes for new browsers stop before the last quarter of the cap', () => {
    const s = store();
    s.conductor('approve_220');
    const c = s.snapshot().activeCampaign!;
    let seeded = 0;
    for (let i = 0; i < c.totalCap; i++) if (s.claimDemoPass(`fan-demo${i}`)?.result.ok) seeded++;
    expect(seeded).toBeLessThan(c.totalCap);
    expect(s.claim({ deviceId: 'dev-real-after-demo' }).ok).toBe(true);
  });

  it('a restart on the same file rebuilds balances from the ledger', () => {
    const file = path.join(os.tmpdir(), `radar-core-${process.pid}-${Date.now()}.sqlite`);
    files.push(file);
    const s1 = store(file);
    s1.conductor('approve_220');
    const cid = s1.snapshot().activeCampaign!.campaignId;
    const v = s1.claim({ deviceId: 'dev-real02' }).voucher!;
    s1.redeem({ voucherId: v.voucherId, venueId: v.venueId });
    s1.claim({ deviceId: 'dev-real03' });
    const before = s1.plan.budget(cid);
    s1.close();
    stores.splice(stores.indexOf(s1), 1);
    // zero the cached balance: the ledger effects are the source of truth
    const raw = new DatabaseSync(file);
    raw.exec('UPDATE budgets SET held_cents = 0, spent_cents = 0');
    raw.close();
    const s2 = store(file);
    expect(s2.plan.budget(cid)).toEqual(before);
  });
});

describe('sessions adapter and social routes', () => {
  it('maps grants to one role and keeps social behind a session', async () => {
    expect(sessionFromGrants({ fanId: 'f', ops: true, venues: [], demo: false })).toEqual({ role: 'operator', subjectId: 'f' });
    expect(sessionFromGrants({ fanId: 'f', ops: false, venues: ['sunset-bar'], demo: false })).toEqual({ role: 'scanner', subjectId: 'f', venueId: 'sunset-bar' });
    expect(sessionFromGrants({ fanId: 'f', ops: false, venues: [], demo: false })?.role).toBe('fan');
    const { app } = await open();
    const anon = await app.inject({ method: 'GET', url: '/api/v1/social/inbox', ...LAN });
    expect([401, 403]).toContain(anon.statusCode);
    const f = await app.inject({ method: 'POST', url: '/api/session', payload: {}, ...LAN });
    const mine = await app.inject({ method: 'GET', url: '/api/v1/social/squads', headers: { cookie: cookieOf(f) }, ...LAN });
    expect(mine.statusCode).toBe(200);
  });
});

describe('static PWA caching and 404 boundaries', () => {
  it('never caches sw.js/index.html and returns 404 for missing hashed assets', async () => {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (!fs.existsSync(path.join(distDir, 'index.html'))) return;
    const b = await buildApp({
      serveStatic: true,
      storeOptions: { dbPath: ':memory:', autoTick: false, crowdUptake: false },
      env: { RADAR_SESSION_SECRET: 'test-secret' },
    });
    opened.push(b);

    for (const url of ['/sw.js', '/registerSW.js', '/index.html', '/manifest.webmanifest']) {
      const res = await b.app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-cache, no-store, must-revalidate');
    }

    const missingAsset = await b.app.inject({ method: 'GET', url: '/assets/index-STALEHASH.js' });
    expect(missingAsset.statusCode).toBe(404);

    const spaRoute = await b.app.inject({ method: 'GET', url: '/ops' });
    expect(spaRoute.statusCode).toBe(200);
    expect(spaRoute.headers['cache-control']).toBe('no-cache, no-store, must-revalidate');
    expect(spaRoute.body).toContain('qr_sw_recover_at');
  });
});
