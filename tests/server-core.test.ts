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
