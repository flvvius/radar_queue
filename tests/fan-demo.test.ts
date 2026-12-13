import { afterEach, expect, it } from 'vitest';
import { buildApp, type BuiltApp } from '../server/app';
import type { RadarWorldState } from '../src/engine/types';

const LAN = { remoteAddress: '192.168.1.50' };
let built: BuiltApp | null = null;
afterEach(async () => {
  if (!built) return;
  await built.app.close();
  built.store.close();
  built = null;
});

it('a new fan sees a demo squad and, once a Campaign runs, one simulated pass', async () => {
  built = await buildApp({
    serveStatic: false,
    storeOptions: { dbPath: ':memory:', autoTick: false, crowdUptake: false },
    env: { RADAR_SESSION_SECRET: 'test-secret', RADAR_FAN_DEMO: 'on' },
  });
  const { app, store } = built;
  const res = await app.inject({ method: 'POST', url: '/api/session', payload: { deviceId: 'fan-demo-1' }, ...LAN });
  const cookie = String(res.headers['set-cookie']).split(';')[0];
  const state = async () => (await app.inject({ url: '/api/state', headers: { cookie }, ...LAN })).json() as RadarWorldState;

  const s1 = await state();
  const squads = Object.values(s1.squads);
  expect(squads).toHaveLength(1);
  expect(squads[0].members.map((m) => m.displayName)).toEqual(['Tu', 'Ana', 'Radu', 'Ioana']);
  expect(squads[0].members.filter((m) => m.lastZoneId).length).toBe(3);
  expect(s1.pings.length).toBe(1);
  expect(s1.activeCampaign).toBeNull(); // the seed never starts a Campaign

  store.conductor('approve_220');
  const s2 = await state();
  const mine = Object.values(s2.vouchers).filter((v) => v.claimedByDeviceId === res.json().session.fanId);
  expect(mine).toHaveLength(1);
  await state();
  expect(Object.values((await state()).vouchers)).toHaveLength(1);
});

it('opening /ops first in the same browser still seeds the fan view (#63)', async () => {
  built = await buildApp({
    serveStatic: false,
    storeOptions: { dbPath: ':memory:', autoTick: false, crowdUptake: false },
    env: { RADAR_SESSION_SECRET: 'test-secret', RADAR_FAN_DEMO: 'on' },
  });
  const { app, store } = built;
  const res = await app.inject({ method: 'POST', url: '/api/session/demo', payload: { deviceId: 'ops-first-1' }, ...LAN });
  const cookie = String(res.headers['set-cookie']).split(';')[0];
  const fanId = res.json().session.fanId as string;
  store.conductor('approve_220');
  const s = (await app.inject({ url: '/api/state', headers: { cookie }, ...LAN })).json() as RadarWorldState;
  expect(Object.values(s.squads).some((q) => q.members.some((m) => m.memberId === fanId))).toBe(true);
  expect(s.vouchers.filter((v) => v.claimedByDeviceId === fanId)).toHaveLength(1);
});
