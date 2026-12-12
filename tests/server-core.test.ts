import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp, type BuiltApp } from '../server/app';

const opened: BuiltApp[] = [];
const tmpFiles: string[] = [];

function tmpDb(): string {
  const f = path.join(os.tmpdir(), `radar-core-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
  tmpFiles.push(f);
  return f;
}

async function open(dbPath = ':memory:', clock?: { t: number }): Promise<BuiltApp> {
  const built = await buildApp({
    serveStatic: false,
    store: { dbPath, autoTick: false, crowdUptake: false, now: clock ? () => clock.t : undefined },
  });
  opened.push(built);
  return built;
}

async function session(b: BuiltApp, payload: Record<string, unknown> = {}): Promise<{ token: string; subjectId: string }> {
  const r = await b.app.inject({ method: 'POST', url: '/api/session', payload: { role: 'fan', ...payload } });
  expect(r.statusCode).toBe(200);
  return r.json();
}
const op = (b: BuiltApp) => session(b, { role: 'operator', passcode: 'radar-demo' });
const auth = (t: string) => ({ authorization: `Bearer ${t}` });

afterEach(async () => {
  for (const b of opened.splice(0)) {
    await b.app.close();
    b.store.close();
  }
  for (const f of tmpFiles.splice(0)) for (const x of [f, `${f}-wal`, `${f}-shm`]) fs.rmSync(x, { force: true });
});

describe('state isolation', () => {
  it('two fan sessions never see each other’s passes; fans cannot run ops', async () => {
    const b = await open();
    const o = await op(b);
    expect((await b.app.inject({ method: 'POST', url: '/api/conductor', payload: { action: 'approve_220' } })).statusCode).toBe(403);
    const ok = await b.app.inject({ method: 'POST', url: '/api/conductor', headers: auth(o.token), payload: { action: 'approve_220' } });
    expect(ok.statusCode).toBe(200);

    const f1 = await session(b);
    const f2 = await session(b);
    expect((await b.app.inject({ method: 'POST', url: '/api/conductor', headers: auth(f1.token), payload: { action: 'reset_calm' } })).statusCode).toBe(403);
    const c1 = await b.app.inject({ method: 'POST', url: '/api/vouchers/claim', headers: auth(f1.token), payload: { deviceId: f2.subjectId } });
    const pass = c1.json().voucher;
    expect(pass.claimedByDeviceId).toBe(f1.subjectId);
    await b.app.inject({ method: 'POST', url: '/api/vouchers/claim', headers: auth(f2.token), payload: {} });

    const s2 = (await b.app.inject({ method: 'GET', url: '/api/state', headers: auth(f2.token) })).json();
    const anon = (await b.app.inject({ method: 'GET', url: '/api/state' })).json();
    const sOp = (await b.app.inject({ method: 'GET', url: '/api/state', headers: auth(o.token) })).json();
    for (const st of [s2, anon, sOp]) {
      const text = JSON.stringify(st);
      expect(text).not.toContain(pass.qrPayload);
      expect(text).not.toContain(pass.shortCode);
      expect(text).not.toContain(f1.subjectId);
    }
    expect(s2.vouchers.every((v: { claimedByDeviceId: string }) => v.claimedByDeviceId === f2.subjectId)).toBe(true);
    const me = (await b.app.inject({ method: 'GET', url: '/api/me', headers: auth(f1.token) })).json();
    expect(me.passes.map((v: { voucherId: string }) => v.voucherId)).toEqual([pass.voucherId]);

    // scanner scope: a Sunset scanner cannot act for another bar
    const sc = await session(b, { role: 'scanner', passcode: 'radar-demo', venueId: 'sunset-bar' });
    const other = await b.app.inject({ method: 'POST', url: '/api/staff/status', headers: auth(sc.token), payload: { venueId: 'beer-garden', opStatus: 'paused_manual' } });
    expect(other.statusCode).toBe(403);
    expect((await b.app.inject({ method: 'POST', url: '/api/session', payload: { role: 'operator', passcode: 'nope' } })).statusCode).toBe(403);
  });
});

describe('what-if isolation and approval', () => {
  it('a scenario stays private; stale approvals are rejected', async () => {
    const clock = { t: Date.UTC(2026, 11, 12, 21, 0) };
    const b = await open(':memory:', clock);
    const o = await op(b);
    await b.app.inject({ method: 'POST', url: '/api/conductor', headers: auth(o.token), payload: { action: 'trigger_surge' } });
    const read = async () => (await b.app.inject({ method: 'GET', url: '/api/state', headers: auth(o.token) })).json();
    const before = await read();
    const w = (
      await b.app.inject({ method: 'POST', url: '/api/twin/what-if', headers: auth(o.token), payload: { setDelayMin: 20, ambientTempC: 34, brokenVenueId: 'sunset-bar' } })
    ).json();
    expect(w.scenarioId).toMatch(/^scn-/);
    expect(w.series.NO_ACTION['bar-nord'].length).toBeGreaterThan(10);
    expect(w.inputRevision).toBe(before.planRevision);
    const after = await read();
    expect(after.forecast).toEqual(before.forecast);
    expect(after.whatIfSummary).toEqual(before.whatIfSummary);
    for (const id of Object.keys(before.venues)) expect(after.venues[id].waitForecastT15NoAction).toBe(before.venues[id].waitForecastT15NoAction);

    const cand = before.proposedCampaign.campaignId;
    const stale = await b.app.inject({ method: 'POST', url: '/api/ops/approve', headers: auth(o.token), payload: { candidateId: cand, inputRevision: before.planRevision - 1 } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().reason).toBe('stale_plan');
    const ok = await b.app.inject({ method: 'POST', url: '/api/ops/approve', headers: auth(o.token), payload: { candidateId: cand, inputRevision: before.planRevision } });
    expect(ok.json().ok).toBe(true);
    expect(ok.json().state.activeCampaign.campaignId).toBe(cand);
  });
});

describe('simulation labels', () => {
  it('a simulation-only run reports zero observed redemptions', async () => {
    const { store } = await open();
    store.conductor('approve_220');
    for (let i = 0; i < 5; i++) {
      const v = store.claim({ deviceId: `sim-${i}`, source: 'simulation' }).voucher!;
      expect(store.redeem({ voucherId: v.voucherId, venueId: v.venueId }).status).toBe('accepted');
    }
    const k = store.snapshot().kpis;
    expect(k.verifiedRedemptions).toBe(0);
    expect(k.observedRedemptions).toBe(0);
    expect(k.estimatedGmvEur).toBe(0);
    expect(k.simulatedRedemptions).toBe(5);
    const keys = store.ledger.db.prepare('SELECT effect_key FROM ledger').all() as Array<{ effect_key: string }>;
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((r) => r.effect_key.startsWith('sim:'))).toBe(true);
  });
});

describe('claims and settlement', () => {
  it('contention: 100 claims vs 2 slots; a party of 3 gets none; holds match passes', async () => {
    const b = await open();
    const { store } = b;
    expect(store.approveCampaign(2).ok).toBe(true);
    const c = store.snapshot().activeCampaign!;
    expect(c.totalCap).toBe(2);
    const sq = store.createSquad('p1', 'A').squad!;
    store.joinSquad('p2', sq.joinCode, 'B');
    store.joinSquad('p3', sq.joinCode, 'C');
    const rally = store.claim({ deviceId: 'p1', squadId: sq.squadId });
    expect(rally.ok).toBe(false);
    expect(rally.code).toBe('capacity');
    const wins = [];
    for (let i = 0; i < 100; i++) {
      const r = store.claim({ deviceId: `f${i}`, idempotencyKey: `k${i}` });
      if (r.ok) wins.push({ i, id: r.voucher!.voucherId });
    }
    expect(wins.length).toBe(2);
    for (const w of wins) expect(store.claim({ deviceId: `f${w.i}`, idempotencyKey: `k${w.i}` }).voucher!.voucherId).toBe(w.id);
    const passes = (store.ledger.db.prepare('SELECT COUNT(*) AS n FROM passes').get() as { n: number }).n;
    const budget = store.ledger.budget(c.campaignId)!;
    expect(passes).toBe(wins.length);
    expect(budget.held_cents).toBe(wins.length * 200);
    // HTTP: a full campaign is a 409 with a machine reason
    const f = await session(b);
    const r = await b.app.inject({ method: 'POST', url: '/api/vouchers/claim', headers: auth(f.token), payload: {} });
    expect(r.statusCode).toBe(409);
    expect(r.json().reason).toBe('capacity');
  });

  it('idempotent retry returns the saved result; key reuse with another body is 422', async () => {
    const b = await open();
    b.store.conductor('approve_220');
    const f = await session(b);
    const send = (payload: object) =>
      b.app.inject({ method: 'POST', url: '/api/vouchers/claim', headers: { ...auth(f.token), 'idempotency-key': 'try-1' }, payload });
    const first = await send({ venueId: 'sunset-bar' });
    expect(first.statusCode).toBe(201);
    const again = await send({ venueId: 'sunset-bar' });
    expect(again.json().voucher.voucherId).toBe(first.json().voucher.voucherId);
    expect((await send({ venueId: 'beer-garden' })).statusCode).toBe(422);
    expect((b.store.ledger.db.prepare('SELECT COUNT(*) AS n FROM passes').get() as { n: number }).n).toBe(1);
  });

  it('late redemption: an expired pass keeps its place; its valid earlier scan settles within the cap', async () => {
    const clock = { t: Date.UTC(2026, 11, 12, 21, 0) };
    const b = await open(':memory:', clock);
    const { store } = b;
    expect(store.approveCampaign(3).ok).toBe(true);
    const c = store.snapshot().activeCampaign!;
    const passes = [0, 1, 2].map((i) => store.claim({ deviceId: `u${i}` }).voucher!);
    expect(passes.every(Boolean)).toBe(true);
    const scannedAt = clock.t + 60_000;
    clock.t += 16 * 60_000;
    store.step(1);
    expect(store.claim({ deviceId: 'late-comer' }).ok).toBe(false);
    const sc = await session(b, { role: 'scanner', passcode: 'radar-demo', venueId: passes[0].venueId });
    const r = await b.app.inject({
      method: 'POST',
      url: '/api/staff/redeem',
      headers: auth(sc.token),
      payload: { qrPayload: passes[0].qrPayload, venueId: passes[0].venueId, redeemedAtMs: scannedAt, offline: true, eventId: 'e1', scannerId: 'till-1' },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().status).toBe('accepted');
    const budget = store.ledger.budget(c.campaignId)!;
    expect(budget.held_cents + budget.spent_cents).toBeLessThanOrEqual(budget.cap_cents);
    expect((store.ledger.db.prepare('SELECT COUNT(*) AS n FROM passes').get() as { n: number }).n).toBe(3);
    // exact retry: same verdict; another scanner: conflict; a bad signature: terminal rejection
    const retry = await b.app.inject({ method: 'POST', url: '/api/staff/redeem', headers: auth(sc.token), payload: { qrPayload: passes[0].qrPayload, eventId: 'e1', scannerId: 'till-1' } });
    expect(retry.json().status).toBe('accepted');
    const other = await b.app.inject({ method: 'POST', url: '/api/staff/redeem', headers: auth(sc.token), payload: { qrPayload: passes[0].qrPayload, eventId: 'e9', scannerId: 'till-2' } });
    expect(other.json().status).toBe('conflict');
    const bad = await b.app.inject({ method: 'POST', url: '/api/staff/redeem', headers: auth(sc.token), payload: { qrPayload: 'Q1:garbage', eventId: 'e10' } });
    expect(bad.statusCode).toBe(200);
    expect(bad.json().status).toBe('rejected');
  });

  it('group bonus: 750 held for three, settled once on the last scan; unused released at close', async () => {
    const clock = { t: Date.UTC(2026, 11, 12, 21, 0) };
    const { store } = await open(':memory:', clock);
    store.conductor('approve_220');
    const cid = store.snapshot().activeCampaign!.campaignId;
    const rally = (ids: string[]) => {
      const sq = store.createSquad(ids[0], 'A').squad!;
      for (const id of ids.slice(1)) store.joinSquad(id, sq.joinCode, id);
      return store.claim({ deviceId: ids[0], squadId: sq.squadId });
    };
    const r1 = rally(['a', 'b', 'c']);
    expect(r1.heldCents).toBe(750);
    expect(store.ledger.budget(cid)!.held_cents).toBe(750);
    const scan = (v: { voucherId: string; venueId: string }, at = clock.t) => store.redeem({ voucherId: v.voucherId, venueId: v.venueId, redeemedAtMs: at });
    scan(r1.vouchers![0]);
    scan(r1.vouchers![1]);
    expect(store.ledger.budget(cid)).toMatchObject({ held_cents: 350, spent_cents: 400 });
    const r2 = rally(['d', 'e', 'f']);
    scan(r2.vouchers![0]);
    // last member scanned before expiry, uploaded 16 min later (within the grace)
    const lastScan = clock.t + 60_000;
    clock.t += 16 * 60_000;
    store.step(1);
    expect(scan(r1.vouchers![2], lastScan).status).toBe('accepted');
    expect(store.ledger.budget(cid)).toMatchObject({ spent_cents: 750 + 200, held_cents: 550 });
    // reconciliation closes: r2's two unused bases and its unearned bonus are released
    clock.t += 10 * 60_000;
    store.step(1);
    expect(store.ledger.budget(cid)).toMatchObject({ spent_cents: 950, held_cents: 0 });
    expect(scan(r2.vouchers![1], lastScan).status).toBe('conflict');
    expect(store.ledger.budget(cid)!.spent_cents).toBe(950);
  });
});

describe('recovery', () => {
  it('a restart on the same file keeps balances, pauses and saved claim results', async () => {
    const file = tmpDb();
    const b1 = await open(file);
    b1.store.conductor('approve_220');
    const cid = b1.store.snapshot().activeCampaign!.campaignId;
    const f = await session(b1);
    const claim = (b: BuiltApp) =>
      b.app.inject({ method: 'POST', url: '/api/vouchers/claim', headers: { ...auth(f.token), 'idempotency-key': 'r1' }, payload: { venueId: 'sunset-bar' } });
    const pass = (await claim(b1)).json().voucher;
    const sc = await session(b1, { role: 'scanner', passcode: 'radar-demo', venueId: pass.venueId });
    await b1.app.inject({ method: 'POST', url: '/api/staff/redeem', headers: auth(sc.token), payload: { voucherId: pass.voucherId, eventId: 'x1' } });
    const pauseVenue = pass.venueId === 'beer-garden' ? 'motans-bar' : 'beer-garden';
    const osess = await op(b1);
    await b1.app.inject({ method: 'POST', url: '/api/staff/status', headers: auth(osess.token), payload: { venueId: pauseVenue, opStatus: 'paused_manual' } });
    const budget = b1.store.ledger.budget(cid);
    const auction = b1.store.snapshot().sponsorAuction;
    opened.splice(opened.indexOf(b1), 1);
    await b1.app.close();
    b1.store.close();

    const b2 = await open(file);
    expect(b2.store.ledger.budget(cid)).toEqual(budget);
    expect(budget!.spent_cents).toBe(200);
    const s = b2.store.snapshot();
    expect(s.venues[pauseVenue].opStatus).toBe('paused_manual');
    expect(s.sponsorAuction).toEqual(auction);
    // same session token still verifies; the saved claim result comes back
    expect((await claim(b2)).json().voucher.voucherId).toBe(pass.voucherId);
    const dup = await b2.app.inject({ method: 'POST', url: '/api/staff/redeem', headers: auth(sc.token), payload: { voucherId: pass.voucherId, eventId: 'x2' } });
    expect(dup.json().status).toBe('duplicate');
    expect(b2.store.ledger.budget(cid)!.spent_cents).toBe(200);
  });

  it('feature route groups refuse callers without a session', async () => {
    const b = await open();
    for (const [method, url] of [
      ['GET', '/api/v1/reports/x'],
      ['GET', '/api/v1/social/inbox'],
      ['POST', '/api/v1/challenges/enroll'],
    ] as const) {
      const r = await b.app.inject({ method, url, payload: method === 'POST' ? {} : undefined });
      expect([401, 403]).toContain(r.statusCode);
    }
  });
});
