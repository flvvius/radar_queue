import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { OpsAnalytics } from '../server/ops-analytics';
import { salesAtRiskEurPerHr } from '../src/engine/ops-kpis';
import { VENUE_BY_ID } from '../src/engine/nibiru-venues';
import { RadarDb } from '../server/sqlite';
import type { EventSource } from '../server/settlement';
import type { IssuedVoucher, RadarWorldState, VenueLiveState, VoucherCampaign } from '../src/engine/types';

const MIN = 60_000;
const T = 1_800_000_000_000 - (1_800_000_000_000 % (60 * MIN)) + 30 * MIN; // mid-hour, minute-aligned

const venue = (id: string, wait: number, extra: Partial<VenueLiveState> = {}) =>
  ({ id, effectiveWaitMin: wait, opStatus: 'open', severity: 'clear', arrivalRatePerMin: 0, waitForecastT15NoAction: wait + 2, ...extra }) as VenueLiveState;
const snap = (venues: VenueLiveState[]) =>
  ({ venues: Object.fromEntries(venues.map((v) => [v.id, v])) }) as Pick<RadarWorldState, 'venues' | 'crowd'>;

describe('ops analytics', () => {
  it('mixed-source fixture: totals match the buckets; review, staff-demo and duplicate scans are not counted twice', () => {
    const db = new RadarDb(':memory:');
    const a = new OpsAnalytics(db.db);
    db.upsertCampaign({ campaignId: 'c1', createdAtMs: T - 30 * MIN, allocations: [{ sponsorName: 'Brand' }] } as unknown as VoucherCampaign);
    const add = (id: string, device: string, campaign: string, venueId: string, at: number, redeem?: { offline?: boolean; review?: 'OVER_CAP'; source: EventSource }) => {
      db.upsertVoucher({ voucherId: id, campaignId: campaign, venueId, shortCode: id, status: 'claimed', issuedAtMs: at - 5 * MIN, claimedByDeviceId: device } as unknown as IssuedVoucher);
      if (!redeem) return;
      db.insertRedemption({ voucherId: id, venueId, method: 'qr', offline: !!redeem.offline, redeemedAtMs: at, syncedAtMs: at + (redeem.offline ? 20 * MIN : 0), review: redeem.review ?? null });
      db.upsertLedger({ voucherId: id, sponsorName: 'Brand', campaignId: campaign, source: redeem.source, heldCents: 0, settledCents: redeem.review ? 0 : 170, review: redeem.review ?? null, updatedAtMs: at });
    };
    const bar = venue('sunset-bar', 10, { severity: 'jam', arrivalRatePerMin: 5 });
    const risk = salesAtRiskEurPerHr([VENUE_BY_ID['sunset-bar']], { 'sunset-bar': bar });
    expect(risk).toBeGreaterThan(0);
    add('o1', 'fan-a', 'c1', 'sunset-bar', T - 10 * MIN, { source: 'observed' });
    add('o2', 'fan-b', 'c1', 'sunset-bar', T - 10 * MIN, { source: 'observed', offline: true }); // late offline sync
    // the same scan synced again: redemptions are keyed by voucher, so it stays one
    db.insertRedemption({ voucherId: 'o2', venueId: 'sunset-bar', method: 'qr', offline: true, redeemedAtMs: T - 10 * MIN, syncedAtMs: T });
    add('s1', 'sim-1', 'c1', 'sunset-bar', T - 8 * MIN, { source: 'simulation' });
    add('r1', 'fan-c', 'c1', 'sunset-bar', T - 8 * MIN, { source: 'observed', review: 'OVER_CAP' });
    add('d1', 'staff-demo', 'staff-demo', 'sunset-bar', T - 8 * MIN, { source: 'staff-demo' });
    add('x1', 'fan-d', 'c2', 'bar-nord', T - 8 * MIN); // other campaign, claimed only
    a.sample(snap([bar, venue('food-court', 20, { lastObservation: { source: 'camera', observedAtMs: T - 15 * MIN, count: 4 } })]), T - 15 * MIN);

    const r = a.report({ range: '1h' }, T);
    expect(r.totals).toMatchObject({
      claimsObserved: 4, // o1 o2 r1 x1 (staff-demo excluded)
      claimsSimulated: 1,
      redeemedObserved: 2,
      redeemedObservedOffline: 1,
      redeemedSimulated: 1,
      redeemedReview: 1,
      spendObservedEur: 3.4,
      spendSimulatedEur: 1.7,
      waitAvgMin: 15,
      waitMaxMin: 20,
      atRiskAvgEurPerHr: risk, // #36 formula, same as the live header
    });
    const sumB = (k: 'redeemedObserved' | 'claimsObserved') => r.buckets.reduce((s, b) => s + b[k], 0);
    expect(sumB('redeemedObserved')).toBe(r.totals.redeemedObserved);
    expect(sumB('claimsObserved')).toBe(r.totals.claimsObserved);
    // the offline scan sits in the minute it was scanned, not when it synced
    expect(r.buckets.find((b) => b.t === T - 10 * MIN)?.redeemedObserved).toBe(2);
    expect(r.buckets.find((b) => b.t === T - 15 * MIN)?.waitSource).toBe('mixed'); // camera count at food-court + simulated bar
    expect(r.buckets.find((b) => b.t === T)?.waitForecastMin).toBe(17); // forecast made at T-15

    // filters apply to the same numbers
    const c1 = a.report({ range: '1h', campaignId: 'c1' }, T);
    expect(c1.totals.claimsObserved).toBe(3);
    const food = a.report({ range: '1h', venueId: 'food-court' }, T);
    expect(food.buckets.find((b) => b.t === T - 15 * MIN)?.waitSource).toBe('observed');
    expect(food.totals).toMatchObject({ waitAvgMin: 20, redeemedObserved: 0, atRiskAvgEurPerHr: 0 });
    expect(JSON.stringify(r)).not.toMatch(/fan-a|sim-1|o1/); // no device or pass ids
    db.close();
  });

  it('no data: empty buckets are gaps, totals zero or unavailable', () => {
    const db = new RadarDb(':memory:');
    const r = new OpsAnalytics(db.db).report({ range: '6h' }, T);
    expect(r.buckets).toHaveLength(72);
    expect(r.buckets.every((b) => b.waitAvgMin === null && b.densityPeak === null)).toBe(true);
    expect(r.totals).toMatchObject({ claimsObserved: 0, spendObservedEur: 0, waitAvgMin: null, atRiskAvgEurPerHr: null });
    expect(r.coverage.sampledBuckets).toBe(0);
    expect(r.lastSampleMs).toBeNull();
    db.close();
  });

  it('multi-minute intervals average every minute in them, not only the boundary minute', () => {
    const db = new RadarDb(':memory:');
    try {
      const a = new OpsAnalytics(db.db);
      // 30 minutes ending at T, wait cycling 0..4: each 5-minute interval holds one of each.
      for (let i = 0; i < 30; i++) a.sample(snap([venue('sunset-bar', i % 5)]), T - 30 * MIN + i * MIN);
      const r = a.report({ range: '6h' }, T);
      const sampled = r.buckets.filter((b) => b.waitAvgMin !== null);
      expect(sampled.length).toBeGreaterThanOrEqual(6);
      expect(Math.max(...sampled.map((b) => b.waitMaxMin ?? 0))).toBe(4);
    } finally {
      db.close();
    }
  });

  it('keeps more than 120 minutes across a reload, with a gap where sampling stopped', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-analytics-'));
    const file = path.join(dir, 'radar.sqlite');
    try {
      let db = new RadarDb(file);
      let a = new OpsAnalytics(db.db);
      const start = T - 23 * 60 * MIN;
      for (let i = 0; i < 150; i++) {
        if (i >= 105 && i < 120) continue; // server down for 15 minutes
        a.sample(snap([venue('sunset-bar', 5)]), start + i * MIN);
        db.saveSnapshot(i, '{}', start + i * MIN);
      }
      db.close();
      db = new RadarDb(file);
      a = new OpsAnalytics(db.db);
      const r = a.report({ range: '24h' }, T);
      const sampled = r.buckets.filter((b) => b.waitAvgMin !== null);
      expect(sampled.length).toBe(9); // 150 minutes in 15-minute intervals, one fully missing
      expect(r.buckets.find((b) => b.t === start + 105 * MIN)?.waitAvgMin).toBeNull();
      expect(r.buckets.find((b) => b.t === start + 120 * MIN)?.waitAvgMin).toBe(5);
      expect((db.db.prepare('SELECT COUNT(*) AS n FROM snapshots').get() as { n: number }).n).toBeLessThanOrEqual(121);
      expect((db.db.prepare('SELECT COUNT(*) AS n FROM analytics_minutes WHERE n > 0').get() as { n: number }).n).toBe(135);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('festival day: the window runs opening to closing across midnight, and the day list carries the same totals', () => {
    const db = new RadarDb(':memory:');
    const a = new OpsAnalytics(db.db);
    const cfg = { timeZone: 'UTC', opening: '18:00', closing: '06:00' };
    const open = Date.UTC(2027, 0, 10, 18, 0);
    a.sample(snap([venue('sunset-bar', 8)]), open + 6 * 60 * MIN + 15 * MIN); // 00:15 next calendar day
    a.sample(snap([venue('sunset-bar', 30)]), open + 14 * 60 * MIN); // 08:00: outside the day
    const now = open + 20 * 60 * MIN;
    const r = a.report({ day: '2027-01-10' }, now, cfg);
    expect(r).toMatchObject({ day: '2027-01-10', fromMs: open, toMs: open + 12 * 60 * MIN, stepMs: 15 * MIN });
    expect(r.buckets).toHaveLength(48);
    expect(r.totals).toMatchObject({ waitAvgMin: 8, waitMaxMin: 8 });
    expect(r.days[0]).toMatchObject({ day: '2027-01-10', state: 'ended', totals: r.totals });
    // the rolling view lists the same day with the same totals; empty older days are left out
    const rolling = a.report({ range: '1h' }, now, cfg);
    expect(rolling.day).toBeNull();
    expect(rolling.days.map((d) => d.day)).toEqual(['2027-01-10']);
    expect(rolling.days[0].totals).toEqual(r.totals);
    db.close();
  });
});
