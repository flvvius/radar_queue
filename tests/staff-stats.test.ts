import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { RadarDb } from '../server/sqlite';
import { StaffStats } from '../server/staff-stats';
import { buildApp } from '../server/app';
import { DEFAULT_FESTIVAL_DAY, festivalDayWindow, isFestivalDayKey } from '../src/engine/festival-day';
import type { RadarWorldState, VenueLiveState } from '../src/engine/types';

const MIN = 60_000;
const CFG = DEFAULT_FESTIVAL_DAY; // Europe/Bucharest, 12:00 → 06:00
const DAY = '2026-07-10';
const W = festivalDayWindow(DAY, CFG);
const at = (min: number) => W.startMs + min * MIN;
const fresh = () => new StaffStats(new RadarDb(':memory:').db, CFG);
const status = (id: string, extra: Partial<VenueLiveState> = {}) =>
  ({ venues: { [id]: { id, opStatus: 'open', healthStatus: 'open', posTapsPerMin: 3, ...extra } as VenueLiveState } }) as Pick<RadarWorldState, 'venues'>;

describe('staff venue statistics (#45)', () => {
  it('counter sequence: exact total; duplicates, replays and repeated values add nothing; venue switch stays separate', () => {
    const s = fresh();
    s.record({ venueId: 'sunset-bar', atMs: at(60), customersServedTotal: 100 }); // baseline, not counted
    for (let i = 1; i <= 10; i++) s.record({ venueId: 'sunset-bar', atMs: at(60 + i), customersServedTotal: 100 + 3 * i });
    expect(s.record({ venueId: 'sunset-bar', atMs: at(70), customersServedTotal: 130 })).toBe(0); // same packet again
    expect(s.record({ venueId: 'sunset-bar', atMs: at(65), customersServedTotal: 999 })).toBe(0); // late replay
    s.record({ venueId: 'sunset-bar', atMs: at(71), customersServedTotal: 130 }); // a quiet minute: zero, not missing
    s.record({ venueId: 'beer-garden', atMs: at(60), customersServedTotal: 0 });
    s.record({ venueId: 'beer-garden', atMs: at(61), customersServedTotal: 500 });

    const r = s.report('sunset-bar', at(72), DAY);
    expect(r).toMatchObject({ metric: 'customers', basis: 'counter', total: 30, estimate: null, feed: 'live', catchUp: 0 });
    expect(r.perMinNow).toBe(2.4); // 12 customers over the last 5 observed minutes (one of them zero)
    expect(r.coverage.observed).toBe(12);
    expect(r.coverage.missing).toBe(60);
    expect(s.report('beer-garden', at(72), DAY).total).toBe(500);

    // stale feed: the per-minute figure becomes unknown, the total stays
    const later = s.report('sunset-bar', at(90), DAY);
    expect(later).toMatchObject({ feed: 'stale', perMinNow: null, total: 30 });
  });

  it('missing interval and till reset: catch-up counted but flagged, gap minutes stay missing', () => {
    const s = fresh();
    s.record({ venueId: 'sunset-bar', atMs: at(0), completedOrdersTotal: 10 });
    s.record({ venueId: 'sunset-bar', atMs: at(1), completedOrdersTotal: 14 });
    s.record({ venueId: 'sunset-bar', atMs: at(21), completedOrdersTotal: 54 }); // 20 min gap
    s.record({ venueId: 'sunset-bar', atMs: at(22), completedOrdersTotal: 3 }); // till rebooted
    const r = s.report('sunset-bar', at(23), DAY);
    expect(r).toMatchObject({ metric: 'orders', basis: 'counter', total: 4 + 40 + 3, catchUp: 40 });
    expect(r.coverage.missing).toBeGreaterThanOrEqual(19);
  });

  it('a day that is not on the calendar is refused, not rolled over to another day', () => {
    expect(isFestivalDayKey('2026-07-10')).toBe(true);
    expect(isFestivalDayKey('2026-02-30')).toBe(false);
    expect(isFestivalDayKey('2026-13-45')).toBe(false);
    expect(() => festivalDayWindow('2026-02-30', CFG)).toThrow('BAD_DAY');
  });

  it('a counter that dips by one (glitch, second till) adds nothing, not its whole value', () => {
    const s = fresh();
    s.record({ venueId: 'sunset-bar', atMs: at(0), customersServedTotal: 1000 });
    s.record({ venueId: 'sunset-bar', atMs: at(1), customersServedTotal: 1001 });
    s.record({ venueId: 'sunset-bar', atMs: at(2), customersServedTotal: 1000 });
    s.record({ venueId: 'sunset-bar', atMs: at(3), customersServedTotal: 1002 });
    expect(s.report('sunset-bar', at(4), DAY).total).toBe(2);
  });

  it('a till clock stuck at 1970 does not make the report walk decades of minutes', () => {
    const s = fresh();
    s.record({ venueId: 'sunset-bar', atMs: 0, completedOrdersTotal: 10 });
    s.record({ venueId: 'sunset-bar', atMs: at(30), completedOrdersTotal: 14 });
    const t0 = Date.now();
    const r = s.report('sunset-bar', at(31), DAY);
    expect(Date.now() - t0).toBeLessThan(500);
    expect(r.basis).toBe('counter');
  });

  it('rate only: estimate of orders from per-minute means, never a sum of snapshots', () => {
    const s = fresh();
    s.record({ venueId: 'sunset-bar', atMs: at(10) + 5_000, completedOrdersPerMin: 4 });
    s.record({ venueId: 'sunset-bar', atMs: at(10) + 35_000, completedOrdersPerMin: 6 });
    s.record({ venueId: 'sunset-bar', atMs: at(11) + 5_000, completedOrdersPerMin: 2 });
    const r = s.report('sunset-bar', at(11) + 40_000, DAY);
    expect(r).toMatchObject({ metric: 'orders', basis: 'rate', total: null, estimate: 7, perMinNow: 2 });
  });

  it('pause and POS fault minutes are shown, demo minutes are marked demo', () => {
    const s = fresh();
    for (let m = 0; m < 5; m++) s.sampleStatus(status('sunset-bar'), at(m));
    for (let m = 5; m < 8; m++) s.sampleStatus(status('sunset-bar', { opStatus: 'paused_manual' }), at(m));
    s.sampleStatus(status('sunset-bar', { healthStatus: 'suspected_fault' }), at(8));
    const r = s.report('sunset-bar', at(9), DAY);
    expect(r.basis).toBe('demo');
    expect(r.coverage).toMatchObject({ demo: 5, paused: 3, offline: 1 });
    expect(r.estimate).toBe(15);
    expect(r.feed).toBe('offline');
    expect(r.perMinNow).toBeNull();
  });

  it('midnight: 23:50 and 00:10 belong to the day that opened at 12:00', () => {
    const s = fresh();
    const lateEvening = W.startMs + (11 * 60 + 50) * MIN; // 23:50 local
    s.record({ venueId: 'sunset-bar', atMs: lateEvening, customersServedTotal: 0 });
    s.record({ venueId: 'sunset-bar', atMs: lateEvening + 20 * MIN, customersServedTotal: 8 }); // 00:10 next date
    s.record({ venueId: 'sunset-bar', atMs: lateEvening + 21 * MIN, customersServedTotal: 9 });
    const r = s.report('sunset-bar', lateEvening + 22 * MIN);
    expect(r.day).toBe(DAY);
    expect(r.total).toBe(9);
    expect(s.report('sunset-bar', lateEvening + 22 * MIN, '2026-07-11')).toMatchObject({ basis: 'none', total: null });
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'staff-stats-'));
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('history survives a restart; staff only read their own venue', async () => {
    const file = path.join(tmp, 'radar.sqlite');
    const a = new RadarDb(file);
    const s1 = new StaffStats(a.db, CFG);
    s1.record({ venueId: 'sunset-bar', atMs: at(0), customersServedTotal: 0 });
    s1.record({ venueId: 'sunset-bar', atMs: at(1), customersServedTotal: 5 });
    a.db.close();
    expect(new StaffStats(new RadarDb(file).db, CFG).report('sunset-bar', at(2), DAY).total).toBe(5);

    const LAN = { remoteAddress: '192.168.1.50' };
    const { app, store } = await buildApp({
      serveStatic: false,
      storeOptions: { dbPath: ':memory:', autoTick: false, crowdUptake: false },
      env: { RADAR_SESSION_SECRET: 'test-secret', RADAR_STAFF_CODES: 'sunset-bar:1111', FESTIVAL_OPENING: '00:00', FESTIVAL_CLOSING: '00:00' },
    });
    try {
      const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0];
      const f = await app.inject({ method: 'POST', url: '/api/session', payload: {}, ...LAN });
      const login = await app.inject({ method: 'POST', url: '/api/session/login', headers: { cookie: cookieOf(f) }, payload: { code: '1111' }, ...LAN });
      const cookie = cookieOf(login);
      const feed = (body: object) => app.inject({ method: 'POST', url: '/api/ops/terminal-feed', headers: { cookie }, payload: body, ...LAN });
      expect((await feed({ venueId: 'sunset-bar', customersServedTotal: 1, observedAtMs: Date.now() - 2_000 })).statusCode).toBe(200);
      expect((await feed({ venueId: 'sunset-bar', customersServedTotal: 4 })).statusCode).toBe(200);
      expect((await feed({ venueId: 'beer-garden', customersServedTotal: 4 })).statusCode).toBe(403);

      const own = await app.inject({ method: 'GET', url: '/api/staff/stats?venue=sunset-bar', headers: { cookie }, ...LAN });
      expect(own.statusCode).toBe(200);
      expect(own.json().report).toMatchObject({ venueId: 'sunset-bar', metric: 'customers', total: 3 });
      // a till 10 min slow that sends its own clock (sentAtMs) still lands now, not as a late replay
      const slow = Date.now() - 10 * 60_000;
      expect((await feed({ venueId: 'sunset-bar', customersServedTotal: 6, observedAtMs: slow, sentAtMs: slow })).statusCode).toBe(200);
      const after = await app.inject({ method: 'GET', url: '/api/staff/stats?venue=sunset-bar', headers: { cookie }, ...LAN });
      expect(after.json().report).toMatchObject({ total: 5, feed: 'live' });
      const other = await app.inject({ method: 'GET', url: '/api/staff/stats?venue=beer-garden', headers: { cookie }, ...LAN });
      expect(other.statusCode).toBe(403);
      expect(other.json().report).toBeUndefined();
      const anon = await app.inject({ method: 'GET', url: '/api/staff/stats?venue=sunset-bar', ...LAN });
      expect(anon.statusCode).toBe(401);
    } finally {
      await app.close();
      store.close();
    }
  });
});
