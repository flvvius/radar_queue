/**
 * Ops decision log in SQLite (survives restarts): every Campaign suggestion, its
 * approval with a frozen forecast baseline, or its abandonment; plus venue wait
 * samples for before/after windows. Reviews are built on read (src/engine/decision-review.ts).
 * Aggregate only: no Voucher IDs, devices or Squads.
 */
import type { VoucherCampaign } from '../src/engine/types.js';
import {
  buildDayReview,
  comparisonWindows,
  type CampaignOutcome,
  type DayReview,
  type DecisionRecord,
  type VenueSample,
} from '../src/engine/decision-review.js';
import {
  currentFestivalDay,
  festivalDayConfigFromEnv,
  festivalDayOf,
  festivalDayWindow,
  type FestivalDayConfig,
} from '../src/engine/festival-day.js';
import type { RadarDb } from './sqlite.js';
import { countRo } from '../src/lib/ro-plural.js';

export const SAMPLE_RETENTION_MS = 4 * 24 * 3_600_000;
/** Offline scans may sync up to this long after a Voucher expires (store: SYNC_WINDOW_CLOSED) */
export const SYNC_WINDOW_MS = 45 * 60_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface DecisionReviewResponse {
  config: FestivalDayConfig;
  today: string;
  days: string[];
  review: DayReview;
}

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

export class DecisionLog {
  readonly config: FestivalDayConfig;

  constructor(
    private readonly db: RadarDb,
    private readonly venueName: (id: string) => string = (id) => id,
    config?: FestivalDayConfig,
  ) {
    this.config = config ?? festivalDayConfigFromEnv(process.env);
    db.db.exec(`
      CREATE TABLE IF NOT EXISTS ops_decisions (
        campaign_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        at_ms INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ops_decisions_at ON ops_decisions(at_ms);
      CREATE TABLE IF NOT EXISTS venue_samples (
        at_ms INTEGER NOT NULL,
        venue_id TEXT NOT NULL,
        wait_min REAL NOT NULL,
        queue_len REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS venue_samples_at ON venue_samples(at_ms);
    `);
  }

  private record(c: VoucherCampaign, status: DecisionRecord['status'], nowMs: number, horizonMs: number, proposedAtMs: number): DecisionRecord {
    const baseline =
      finite(c.originCurrentWaitMin) && finite(c.originForecastNoActionMin) && finite(c.originForecastCappedMin)
        ? {
            originWaitMin: c.originCurrentWaitMin,
            forecastNoActionMin: c.originForecastNoActionMin,
            forecastCappedMin: c.originForecastCappedMin,
          }
        : null;
    const originName = this.venueName(c.originVenueId);
    const rationale = baseline
      ? `Propunerea copilotului: ${originName} la ${Math.round(baseline.originWaitMin)} min; fără acțiune ~${Math.round(baseline.forecastNoActionMin)} min la T+15, cu ${countRo(c.totalCap, 'voucher', 'vouchere')} ~${Math.round(baseline.forecastCappedMin)} min (model).`
      : null;
    return {
      id: c.campaignId,
      campaignId: c.campaignId,
      status,
      proposedAtMs,
      atMs: nowMs,
      closedAtMs: null,
      mode: c.mode,
      originVenueId: c.originVenueId,
      originName,
      targets: c.allocations
        .filter((a) => a.cap > 0)
        .map((a) => ({
          venueId: a.venueId,
          venueName: a.venueName,
          cap: a.cap,
          expectedWaitBeforeMin: a.expectedWaitBeforeMin,
          expectedWaitAfterMin: a.expectedWaitAfterMin,
        })),
      terms: {
        totalCap: c.totalCap,
        discountPct: c.discountPct,
        discountCapEur: c.discountCapEur,
        budgetCeilingEur: c.budgetCeilingEur,
        expiresAtMs: c.expiresAtMs,
      },
      rationale,
      baseline,
      horizonMs,
      horizonLabel: 'T+15 min',
    };
  }

  private get(campaignId: string): DecisionRecord | null {
    const row = this.db.db.prepare('SELECT json FROM ops_decisions WHERE campaign_id = ?').get(campaignId) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as DecisionRecord) : null;
  }

  private put(r: DecisionRecord): void {
    this.db.db
      .prepare(
        `INSERT INTO ops_decisions (campaign_id, status, at_ms, json) VALUES (?, ?, ?, ?)
         ON CONFLICT(campaign_id) DO UPDATE SET status = excluded.status, at_ms = excluded.at_ms, json = excluded.json`,
      )
      .run(r.campaignId, r.status, r.atMs, JSON.stringify(r));
  }

  /** A copilot suggestion appeared (preview). Ignored when already logged. */
  suggest(c: VoucherCampaign, nowMs: number, horizonMs: number): void {
    if (this.get(c.campaignId)) return;
    this.put(this.record(c, 'preview', nowMs, horizonMs, nowMs));
  }

  /** Approved: freeze the terms and the forecast baseline as of now */
  approve(c: VoucherCampaign, nowMs: number, horizonMs: number): void {
    const prev = this.get(c.campaignId);
    this.put(this.record(c, 'approved', nowMs, horizonMs, prev?.proposedAtMs ?? nowMs));
  }

  /** A suggestion was dropped or replaced without approval */
  abandon(campaignId: string, nowMs: number): void {
    const prev = this.get(campaignId);
    if (!prev || prev.status !== 'preview') return;
    this.put({ ...prev, status: 'abandoned', closedAtMs: nowMs });
  }

  sample(nowMs: number, venues: Array<{ venueId: string; waitMin: number; queueLen: number }>): void {
    const ins = this.db.db.prepare('INSERT INTO venue_samples (at_ms, venue_id, wait_min, queue_len) VALUES (?, ?, ?, ?)');
    this.db.transaction(() => {
      for (const v of venues) {
        if (finite(v.waitMin) && finite(v.queueLen)) ins.run(nowMs, v.venueId, v.waitMin, v.queueLen);
      }
      this.db.db.prepare('DELETE FROM venue_samples WHERE at_ms < ?').run(nowMs - SAMPLE_RETENTION_MS);
    });
  }

  /** Conductor reset wipes Campaign data, so the decisions about it go too */
  reset(): void {
    this.db.db.exec('DELETE FROM ops_decisions; DELETE FROM venue_samples;');
  }

  private outcomeOf(r: DecisionRecord): CampaignOutcome | null {
    const exists = this.db.db.prepare('SELECT 1 FROM campaigns WHERE campaign_id = ?').get(r.campaignId);
    if (!exists) return null;
    const claims = Number(
      (this.db.db.prepare('SELECT COUNT(*) AS n FROM vouchers WHERE campaign_id = ?').get(r.campaignId) as { n: number }).n,
    );
    const red = this.db.db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN r.synced_at_ms > ? THEN 1 ELSE 0 END), 0) AS late
           FROM redemptions r JOIN vouchers v ON v.voucher_id = r.voucher_id WHERE v.campaign_id = ?`,
      )
      .get(r.terms.expiresAtMs, r.campaignId) as { n: number; late: number };
    const spend = this.db.db
      .prepare(
        `SELECT source, COALESCE(SUM(settled_cents), 0) AS c FROM sponsor_ledger
          WHERE campaign_id = ? AND review IS NULL GROUP BY source`,
      )
      .all(r.campaignId) as Array<{ source: string; c: number }>;
    const lastExpiry = this.db.db
      .prepare(`SELECT MAX(CAST(json_extract(json, '$.expiresAtSec') AS INTEGER)) AS s FROM vouchers WHERE campaign_id = ?`)
      .get(r.campaignId) as { s: number | null };
    const lastVoucherMs = lastExpiry.s ? Number(lastExpiry.s) * 1000 : 0;
    return {
      claims,
      redeemed: Number(red.n),
      lateScans: Number(red.late),
      observedSpendCents: spend.filter((s) => s.source === 'observed').reduce((t, s) => t + Number(s.c), 0),
      simulatedSpendCents: spend.filter((s) => s.source !== 'observed').reduce((t, s) => t + Number(s.c), 0),
      syncClosesAtMs: Math.max(r.terms.expiresAtMs, lastVoucherMs) + SYNC_WINDOW_MS,
    };
  }

  private allRecords(fromMs: number, toMs: number): DecisionRecord[] {
    return (
      this.db.db.prepare('SELECT json FROM ops_decisions WHERE at_ms >= ? AND at_ms < ? ORDER BY at_ms').all(fromMs, toMs) as Array<{
        json: string;
      }>
    ).map((x) => JSON.parse(x.json) as DecisionRecord);
  }

  /** Days that have at least one decision, newest first, plus today */
  days(nowMs: number): string[] {
    const set = new Set<string>([currentFestivalDay(nowMs, this.config)]);
    for (const row of this.db.db.prepare('SELECT at_ms FROM ops_decisions').all() as Array<{ at_ms: number }>) {
      const d = festivalDayOf(Number(row.at_ms), this.config);
      if (d) set.add(d);
    }
    return [...set].sort().reverse();
  }

  /** Decisions logged outside every operating day (shown as a count, never dropped silently) */
  outOfHours(): number {
    let n = 0;
    for (const row of this.db.db.prepare('SELECT at_ms FROM ops_decisions').all() as Array<{ at_ms: number }>) {
      if (!festivalDayOf(Number(row.at_ms), this.config)) n++;
    }
    return n;
  }

  review(day: string | undefined, nowMs: number): DecisionReviewResponse & { outOfHours: number } {
    const today = currentFestivalDay(nowMs, this.config);
    const pick = day && DAY_RE.test(day) ? day : today;
    const win = festivalDayWindow(pick, this.config);
    // neighbours too, so an overlap across the day boundary is still seen
    const pad = 6 * 3_600_000;
    const records = this.allRecords(win.startMs - pad, win.endMs + pad);
    const inDay = records.filter((r) => r.atMs >= win.startMs && r.atMs < win.endMs);
    let fromMs = win.startMs;
    let toMs = win.endMs;
    for (const r of inDay) {
      const w = comparisonWindows(r.atMs, r.horizonMs);
      fromMs = Math.min(fromMs, w.before.startMs);
      toMs = Math.max(toMs, w.after.endMs);
    }
    const samples = (
      this.db.db
        .prepare('SELECT at_ms, venue_id, wait_min, queue_len FROM venue_samples WHERE at_ms >= ? AND at_ms < ? ORDER BY at_ms')
        .all(fromMs, toMs) as Array<{ at_ms: number; venue_id: string; wait_min: number; queue_len: number }>
    ).map<VenueSample>((s) => ({ atMs: Number(s.at_ms), venueId: s.venue_id, waitMin: Number(s.wait_min), queueLen: Number(s.queue_len) }));
    const outcomes = new Map<string, CampaignOutcome>();
    for (const r of inDay) {
      if (r.status !== 'approved') continue;
      const o = this.outcomeOf(r);
      if (o) outcomes.set(r.campaignId, o);
    }
    return {
      config: this.config,
      today,
      days: this.days(nowMs),
      outOfHours: this.outOfHours(),
      review: buildDayReview(pick, this.config, records, samples, outcomes, nowMs),
    };
  }
}
