import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { festivalDayOf, festivalDayState, festivalDayWindow, type FestivalDayConfig } from '../src/engine/festival-day';
import { buildDayReview, type CampaignOutcome, type DecisionRecord, type VenueSample } from '../src/engine/decision-review';
import { DecisionLog } from '../server/decision-log';
import { RadarDb } from '../server/sqlite';
import type { VoucherCampaign } from '../src/engine/types';

const CFG: FestivalDayConfig = { timeZone: 'Europe/Bucharest', opening: '18:00', closing: '06:00' };
// July in Bucharest is UTC+3
const at = (iso: string) => Date.parse(`${iso}+03:00`);
const MIN = 60_000;
const H = 15 * MIN;

function rec(id: string, atMs: number, over: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    id,
    campaignId: id,
    status: 'approved',
    proposedAtMs: atMs,
    atMs,
    closedAtMs: null,
    mode: 'surge',
    originVenueId: 'bar-nord',
    originName: 'BAR 13',
    targets: [{ venueId: 'sunset-bar', venueName: 'Sunset', cap: 100, expectedWaitBeforeMin: 3, expectedWaitAfterMin: 5 }],
    terms: { totalCap: 100, discountPct: 15, discountCapEur: 1.5, budgetCeilingEur: 200, expiresAtMs: atMs + 20 * MIN },
    rationale: 'test',
    baseline: { originWaitMin: 16, forecastNoActionMin: 20, forecastCappedMin: 8 },
    horizonMs: H,
    horizonLabel: 'T+15 min',
    ...over,
  };
}

function series(venueId: string, fromMs: number, toMs: number, wait: number, queue = 20): VenueSample[] {
  const out: VenueSample[] = [];
  for (let t = fromMs; t < toMs; t += MIN) out.push({ atMs: t, venueId, waitMin: wait, queueLen: queue });
  return out;
}

const outcome = (o: Partial<CampaignOutcome> = {}): CampaignOutcome => ({
  claims: 80,
  redeemed: 60,
  lateScans: 0,
  observedSpendCents: 9000,
  simulatedSpendCents: 0,
  syncClosesAtMs: 0,
  ...o,
});

describe('festival operating day', () => {
  it('cuts at exact opening and closing, across midnight and on consecutive days', () => {
    expect(festivalDayOf(at('2026-07-10T17:59:59.999'), CFG)).toBeNull();
    expect(festivalDayOf(at('2026-07-10T18:00:00'), CFG)).toBe('2026-07-10');
    expect(festivalDayOf(at('2026-07-10T23:40:00'), CFG)).toBe('2026-07-10');
    expect(festivalDayOf(at('2026-07-11T00:15:00'), CFG)).toBe('2026-07-10');
    expect(festivalDayOf(at('2026-07-11T05:59:59.999'), CFG)).toBe('2026-07-10');
    expect(festivalDayOf(at('2026-07-11T06:00:00'), CFG)).toBeNull();
    expect(festivalDayOf(at('2026-07-11T18:00:00'), CFG)).toBe('2026-07-11');
    const w = festivalDayWindow('2026-07-10', CFG);
    expect(w.endMs - w.startMs).toBe(12 * 60 * MIN);
    expect(festivalDayState(w, at('2026-07-11T01:00:00'))).toBe('in-progress');
    expect(festivalDayState(w, at('2026-07-11T06:00:00'))).toBe('ended');
  });
});

describe('decision review', () => {
  const t = at('2026-07-10T23:40:00');
  const samples = [
    ...series('bar-nord', t - H, t, 16),
    ...series('bar-nord', t + H / 2, t + 1.5 * H, 14), // forecast said 8: miss of +6
    ...series('sunset-bar', t - H, t, 3),
    ...series('sunset-bar', t + H / 2, t + 1.5 * H, 10), // queue moved here
  ];

  it('keeps a 23:40 decision with its 00:15 result and flags a miss, a displaced queue and poor uptake', () => {
    const now = at('2026-07-11T03:00:00');
    const day = buildDayReview('2026-07-10', CFG, [rec('c1', t)], samples, new Map([['c1', outcome({ claims: 20 })]]), now);
    expect(day.state).toBe('in-progress');
    const d = day.decisions[0];
    expect(d.state).toBe('complete');
    expect(d.windows!.after.endMs).toBeGreaterThan(at('2026-07-11T00:00:00'));
    expect(d.evidence.attributable).toBe(true);
    expect(d.observedOriginChangeMin).toBe(-2);
    expect(d.modelled).toEqual({ forecastNoActionMin: 20, forecastCappedMin: 8, reliefMin: 12 });
    expect(d.forecastError).toEqual({ observedMin: 14, forecastMin: 8, errorMin: 6 });
    expect(d.flags.map((f) => f.code).sort()).toEqual(['displaced-queue', 'forecast-miss', 'poor-uptake']);
    expect(d.flags.find((f) => f.code === 'poor-uptake')!.text).toContain('20 din 100');
  });

  it('shows an empty day without interventions', () => {
    const day = buildDayReview('2026-07-11', CFG, [rec('c1', t)], samples, new Map(), at('2026-07-12T07:00:00'));
    expect(day.decisions).toEqual([]);
    expect(day.state).toBe('ended');
  });

  it('leaves a result unresolved while the after window or the offline sync window is open', () => {
    const inWindow = buildDayReview('2026-07-10', CFG, [rec('c1', t)], samples, new Map([['c1', outcome()]]), t + H);
    expect(inWindow.decisions[0].state).toBe('unresolved');
    expect(inWindow.decisions[0].evidence.attributable).toBe(false);
    expect(inWindow.decisions[0].flags).toEqual([]);
    const lateSync = buildDayReview('2026-07-10', CFG, [rec('c1', t)], samples, new Map([['c1', outcome({ claims: 5, lateScans: 2, syncClosesAtMs: t + 3 * H })]]), t + 2 * H);
    expect(lateSync.decisions[0].state).toBe('unresolved');
    expect(lateSync.decisions[0].flags).toEqual([]);
    expect(lateSync.decisions[0].evidence.notes.join(' ')).toMatch(/sincroniza/);
  });

  it('refuses attribution on overlap and without a baseline; previews and abandoned ones have no outcome', () => {
    const now = at('2026-07-11T05:00:00');
    const records = [
      rec('c1', t),
      rec('c2', t + 10 * MIN, { baseline: null }),
      rec('p1', t + 4 * 60 * MIN, { status: 'preview', terms: { ...rec('x', 0).terms, expiresAtMs: now + MIN } }),
      rec('a1', t + 5 * 60 * MIN, { status: 'abandoned', closedAtMs: t + 5 * 60 * MIN + MIN }),
    ];
    const day = buildDayReview('2026-07-10', CFG, records, samples, new Map([['c1', outcome()]]), now);
    const [c1, c2, p1, a1] = day.decisions;
    expect(c1.overlapsWith).toEqual(['c2']);
    expect(c1.evidence.attributable).toBe(false);
    expect(c1.forecastError).toBeNull();
    expect(c1.flags.some((f) => f.code === 'forecast-miss' || f.code === 'displaced-queue')).toBe(false);
    expect(c2.modelled).toBeNull();
    expect(c2.uptake).toBeNull();
    expect(p1.status).toBe('preview');
    expect(a1.status).toBe('abandoned');
    expect(p1.uptake).toBeNull();
    expect(day.counts).toEqual({ approved: 2, preview: 1, abandoned: 1 });
  });
});

describe('decision log', () => {
  it('keeps suggestions, approvals and abandonments across a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qr-decisions-'));
    const file = join(dir, 'radar.db');
    const t = at('2026-07-10T23:40:00');
    const camp = (id: string) =>
      ({
        campaignId: id,
        originVenueId: 'bar-nord',
        mode: 'surge',
        createdAtMs: t,
        expiresAtMs: t + 20 * MIN,
        totalCap: 100,
        budgetCeilingEur: 200,
        mediaFeePerRedeemEur: 0.5,
        discountPct: 15,
        discountCapEur: 1.5,
        originCurrentWaitMin: 16,
        originForecastNoActionMin: 20,
        originForecastCappedMin: 8,
        allocations: [{ venueId: 'sunset-bar', venueName: 'Sunset', cap: 100, expectedWaitBeforeMin: 3, expectedWaitAfterMin: 5 }],
      }) as unknown as VoucherCampaign;
    try {
      let db = new RadarDb(file);
      let log = new DecisionLog(db, (id) => (id === 'bar-nord' ? 'BAR 13' : id), CFG);
      log.suggest(camp('c-old'), t - 5 * MIN, H);
      log.abandon('c-old', t - 2 * MIN);
      log.suggest(camp('c1'), t - MIN, H);
      db.upsertCampaign(camp('c1'));
      log.approve(camp('c1'), t, H);
      log.sample(t - 5 * MIN, [{ venueId: 'bar-nord', waitMin: 16, queueLen: 40 }]);
      db.db.close();

      db = new RadarDb(file);
      log = new DecisionLog(db, (id) => id, CFG);
      const r = log.review('2026-07-10', at('2026-07-11T07:00:00'));
      expect(r.days).toContain('2026-07-10');
      const byId = Object.fromEntries(r.review.decisions.map((d) => [d.record.campaignId, d]));
      expect(byId['c-old'].status).toBe('abandoned');
      expect(byId.c1.status).toBe('approved');
      expect(byId.c1.record.proposedAtMs).toBe(t - MIN);
      expect(byId.c1.record.baseline).toEqual({ originWaitMin: 16, forecastNoActionMin: 20, forecastCappedMin: 8 });
      expect(byId.c1.record.originName).toBe('BAR 13');
      expect(byId.c1.uptake).toMatchObject({ claims: 0, cap: 100 });
      expect(byId.c1.venues[0].samplesBefore).toBe(1);
      db.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
