/**
 * Ops analytics (#37): durable per-minute aggregates of the live picture plus
 * event totals read from the existing claim / redemption / ledger tables.
 *
 * - `analytics_minutes` keeps one row per (wall-clock minute, venue) for 8 days, so a
 *   reload or a 24 h window survives the 120-row `snapshots` cap.
 * - Claims, redemptions and spend are never sampled: they are counted from the
 *   voucher, redemption and sponsor_ledger rows at their event time. A redemption row
 *   is keyed by voucher, so a duplicate scan counts once; a late offline sync lands in
 *   the minute it was scanned. Rows under review and staff-demo tokens are excluded.
 * - Nothing private is returned: counts and euros per interval only.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { RadarWorldState } from '../src/engine/types.js';
import { NIBIRU_VENUES, VENUE_BY_ID } from '../src/engine/nibiru-venues.js';
import { isKpiEligible, salesAtRiskEurPerHr } from '../src/engine/ops-kpis.js';
import { sourceOfVoucher, type EventSource } from './settlement.js';
import {
  DEFAULT_FESTIVAL_DAY,
  currentFestivalDay,
  festivalDayState,
  festivalDayWindow,
  type FestivalDayConfig,
  type FestivalDayState,
} from '../src/engine/festival-day.js';

const MIN = 60_000;
const SITE = '_site';
const KEEP_MS = 8 * 24 * 3600_000;
const OBSERVED_FRESH_MS = 2 * MIN;
const FORECAST_AHEAD_MS = 15 * MIN;
const STAFF_DEMO = 'staff-demo';
/** Queue venues the wait series covers: bars and food stands; open ones per #36 `isKpiEligible` */
const QUEUE_VENUES = new Set(NIBIRU_VENUES.filter((v) => v.kind === 'bar' || v.kind === 'food').map((v) => v.id));

export const ANALYTICS_RANGES = { '1h': 3600_000, '6h': 6 * 3600_000, '24h': 24 * 3600_000, '7d': 7 * 24 * 3600_000 } as const;
export type AnalyticsRange = keyof typeof ANALYTICS_RANGES;
const STEP_FOR: Record<AnalyticsRange, number> = { '1h': MIN, '6h': 5 * MIN, '24h': 15 * MIN, '7d': 60 * MIN };
/** #56: a festival day (opening → closing, across midnight) is read in 15-min intervals */
const DAY_STEP = 15 * MIN;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export type SeriesSource = 'observed' | 'simulated' | 'mixed';

export interface AnalyticsBucket {
  t: number;
  /** Mean effective wait over open queue venues (min); null = no sample (gap) */
  waitAvgMin: number | null;
  waitMaxMin: number | null;
  waitSource: SeriesSource | null;
  /** Wait the model predicted 15 min earlier for this minute (forecast) */
  waitForecastMin: number | null;
  /** Peak fused crowd density, people/m² (simulated feed) */
  densityPeak: number | null;
  peopleAvg: number | null;
  /** Modeled sales at risk, €/h (#36 formula, mean over the interval) */
  atRiskEurPerHr: number | null;
  claimsObserved: number;
  claimsSimulated: number;
  redeemedObserved: number;
  redeemedSimulated: number;
  /** Scans held for review: honoured, not counted or charged */
  redeemedReview: number;
  spendObservedEur: number;
  spendSimulatedEur: number;
}

export interface AnalyticsTotals {
  claimsObserved: number;
  claimsSimulated: number;
  redeemedObserved: number;
  redeemedObservedOffline: number;
  redeemedSimulated: number;
  redeemedReview: number;
  spendObservedEur: number;
  spendSimulatedEur: number;
  waitAvgMin: number | null;
  waitMaxMin: number | null;
  densityPeak: number | null;
  atRiskAvgEurPerHr: number | null;
}

/** One festival operating day with its totals (#56) */
export interface AnalyticsDaySummary {
  day: string;
  startMs: number;
  endMs: number;
  state: FestivalDayState;
  totals: AnalyticsTotals;
}

export interface AnalyticsReport {
  range: AnalyticsRange;
  /** Festival day shown (YYYY-MM-DD) instead of a rolling range; null = rolling range */
  day: string | null;
  /** Local opening and closing of a festival day, e.g. 12:00 → 06:00 */
  dayHours: { opening: string; closing: string; timeZone: string };
  fromMs: number;
  toMs: number;
  stepMs: number;
  venueId: string | null;
  campaignId: string | null;
  generatedAtMs: number;
  lastSampleMs: number | null;
  lastEventMs: number | null;
  coverage: { sampledBuckets: number; totalBuckets: number };
  buckets: AnalyticsBucket[];
  totals: AnalyticsTotals;
  venues: Array<{ id: string; name: string }>;
  campaigns: Array<{ id: string; label: string }>;
  /** Festival days kept (8 days), newest first, each with the same totals; filters apply */
  days: AnalyticsDaySummary[];
}

export interface AnalyticsQuery {
  range?: string;
  /** YYYY-MM-DD festival day; overrides `range` */
  day?: string;
  venueId?: string;
  campaignId?: string;
}

const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

/** Ended festival days in the day list are re-read at most this often (#83); late offline syncs land within it. */
const PAST_DAY_TTL_MS = 30_000;

export class OpsAnalytics {
  private lastPruneMs = 0;
  private readonly pastDays = new Map<string, { atMs: number; c: Pick<ReturnType<OpsAnalytics['compute']>, 'totals' | 'sampled' | 'lastEventMs'> }>();

  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS analytics_minutes (
        bucket_ms INTEGER NOT NULL,
        venue_id TEXT NOT NULL,
        n INTEGER NOT NULL DEFAULT 0,
        n_observed INTEGER NOT NULL DEFAULT 0,
        wait_sum REAL NOT NULL DEFAULT 0,
        wait_max REAL NOT NULL DEFAULT 0,
        at_risk_sum REAL NOT NULL DEFAULT 0,
        density_max REAL NOT NULL DEFAULT 0,
        people_sum REAL NOT NULL DEFAULT 0,
        forecast_sum REAL NOT NULL DEFAULT 0,
        forecast_n INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (bucket_ms, venue_id)
      );
    `);
  }

  /** Fold one live snapshot into its minute. Paused or closed venues add no wait sample. */
  sample(s: Pick<RadarWorldState, 'venues' | 'crowd'>, nowMs: number): void {
    const bucket = Math.floor(nowMs / MIN) * MIN;
    const add = this.db.prepare(
      `INSERT INTO analytics_minutes (bucket_ms, venue_id, n, n_observed, wait_sum, wait_max, at_risk_sum, density_max, people_sum)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(bucket_ms, venue_id) DO UPDATE SET n = n + 1, n_observed = n_observed + excluded.n_observed,
         wait_sum = wait_sum + excluded.wait_sum, wait_max = MAX(wait_max, excluded.wait_max),
         at_risk_sum = at_risk_sum + excluded.at_risk_sum, density_max = MAX(density_max, excluded.density_max),
         people_sum = people_sum + excluded.people_sum`,
    );
    const forecast = this.db.prepare(
      `INSERT INTO analytics_minutes (bucket_ms, venue_id, forecast_sum, forecast_n) VALUES (?, ?, ?, 1)
       ON CONFLICT(bucket_ms, venue_id) DO UPDATE SET forecast_sum = forecast_sum + excluded.forecast_sum, forecast_n = forecast_n + 1`,
    );
    this.db.exec('BEGIN');
    try {
      for (const v of Object.values(s.venues)) {
        const node = VENUE_BY_ID[v.id];
        if (!node || !QUEUE_VENUES.has(v.id) || !isKpiEligible(node.kind, v)) continue;
        const observed =
          v.telemetry?.simulated === false || (!!v.lastObservation && nowMs - v.lastObservation.observedAtMs < OBSERVED_FRESH_MS);
        const wait = Math.max(0, v.effectiveWaitMin);
        // #36 sales at risk, per venue so a venue filter and the site sum use the same rule
        add.run(bucket, v.id, observed ? 1 : 0, wait, wait, salesAtRiskEurPerHr([node], { [v.id]: v }), 0, 0);
        if (Number.isFinite(v.waitForecastT15NoAction)) forecast.run(bucket + FORECAST_AHEAD_MS, v.id, v.waitForecastT15NoAction);
      }
      if (s.crowd) {
        const peak = s.crowd.fused.reduce((m, x) => (x > m ? x : m), 0);
        add.run(bucket, SITE, 0, 0, 0, 0, peak, s.crowd.peopleTotal);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    if (nowMs - this.lastPruneMs > 3600_000) {
      this.lastPruneMs = nowMs;
      this.db.prepare('DELETE FROM analytics_minutes WHERE bucket_ms < ?').run(nowMs - KEEP_MS);
    }
  }

  report(q: AnalyticsQuery, nowMs: number, dayConfig: FestivalDayConfig = DEFAULT_FESTIVAL_DAY): AnalyticsReport {
    const range: AnalyticsRange = q.range && Object.hasOwn(ANALYTICS_RANGES, q.range) ? (q.range as AnalyticsRange) : '1h';
    const win = q.day && DAY_RE.test(q.day) ? festivalDayWindow(q.day, dayConfig) : null;
    const stepMs = win ? DAY_STEP : STEP_FOR[range];
    const toMs = win ? Math.ceil(win.endMs / stepMs) * stepMs : Math.floor(nowMs / stepMs) * stepMs + stepMs; // end of the current interval
    const fromMs = win ? Math.floor(win.startMs / stepMs) * stepMs : toMs - ANALYTICS_RANGES[range];
    const venueId = q.venueId && QUEUE_VENUES.has(q.venueId) ? q.venueId : null;
    const campaignId = q.campaignId ? q.campaignId.slice(0, 80) : null;
    const { buckets, totals, lastEventMs, sampled } = this.compute(fromMs, toMs, stepMs, venueId, campaignId);
    const idx = (t: number) => Math.floor((t - fromMs) / stepMs);
    const last = this.db.prepare('SELECT MAX(bucket_ms) AS m FROM analytics_minutes WHERE n > 0').get() as { m: number | null } | undefined;
    const lastSampleMs = last?.m != null ? Math.min(nowMs, Number(last.m) + MIN) : null;

    // #56: every festival day still kept, newest first; days with nothing recorded are left out, today stays
    const today = currentFestivalDay(nowMs, dayConfig);
    const days: AnalyticsDaySummary[] = [];
    for (let back = 0; back <= 8; back += 1) {
      const [y, m, d] = today.split('-').map(Number);
      const w = festivalDayWindow(new Date(Date.UTC(y, m - 1, d - back)).toISOString().slice(0, 10), dayConfig);
      if (w.endMs <= nowMs - KEEP_MS) break;
      const c = w.day === win?.day ? { totals, sampled, lastEventMs } : this.dayTotals(w, nowMs, venueId, campaignId);
      if (back > 0 && c.sampled === 0 && c.lastEventMs === null) continue;
      days.push({ day: w.day, startMs: w.startMs, endMs: w.endMs, state: festivalDayState(w, nowMs), totals: c.totals });
    }

    const campaigns = this.campaignList();
    return {
      range,
      day: win?.day ?? null,
      dayHours: { opening: dayConfig.opening, closing: dayConfig.closing, timeZone: dayConfig.timeZone },
      fromMs,
      toMs,
      stepMs,
      venueId,
      campaignId,
      generatedAtMs: nowMs,
      lastSampleMs,
      lastEventMs,
      coverage: { sampledBuckets: sampled, totalBuckets: Math.max(1, idx(Math.min(nowMs, toMs - 1)) + 1) },
      buckets,
      totals,
      venues: NIBIRU_VENUES.filter((v) => QUEUE_VENUES.has(v.id)).map((v) => ({ id: v.id, name: v.shortName })),
      campaigns,
      days,
    };
  }

  /** One day-list row; an ended day is cached briefly so each analytics poll does not rescan up to 8 days. */
  private dayTotals(w: { day: string; startMs: number; endMs: number }, nowMs: number, venueId: string | null, campaignId: string | null) {
    const key = `${w.day}|${venueId ?? ''}|${campaignId ?? ''}`;
    const ended = w.endMs <= nowMs;
    const hit = ended ? this.pastDays.get(key) : undefined;
    if (hit && nowMs - hit.atMs >= 0 && nowMs - hit.atMs < PAST_DAY_TTL_MS) return hit.c;
    const { totals, sampled, lastEventMs } = this.compute(Math.floor(w.startMs / DAY_STEP) * DAY_STEP, Math.ceil(w.endMs / DAY_STEP) * DAY_STEP, DAY_STEP, venueId, campaignId);
    const c = { totals, sampled, lastEventMs };
    if (ended) {
      if (this.pastDays.size > 200) this.pastDays.clear();
      this.pastDays.set(key, { atMs: nowMs, c });
    }
    return c;
  }

  /** Buckets and totals for [fromMs, toMs) in `stepMs` intervals; one rule for the charts, the table and the day list */
  private compute(fromMs: number, toMs: number, stepMs: number, venueId: string | null, campaignId: string | null) {
    const n = Math.round((toMs - fromMs) / stepMs);
    const idx = (t: number) => Math.floor((t - fromMs) / stepMs);
    const buckets: AnalyticsBucket[] = Array.from({ length: n }, (_, i) => ({
      t: fromMs + i * stepMs,
      waitAvgMin: null,
      waitMaxMin: null,
      waitSource: null,
      waitForecastMin: null,
      densityPeak: null,
      peopleAvg: null,
      atRiskEurPerHr: null,
      claimsObserved: 0,
      claimsSimulated: 0,
      redeemedObserved: 0,
      redeemedSimulated: 0,
      redeemedReview: 0,
      spendObservedEur: 0,
      spendSimulatedEur: 0,
    }));

    // ---- sampled series: per (interval, venue), then summed / averaged per interval
    const rows = this.db
      .prepare(
        `SELECT CAST((bucket_ms - ?) / ? AS INTEGER) AS i, venue_id, SUM(n) AS n, SUM(n_observed) AS nobs, SUM(wait_sum) AS ws, MAX(wait_max) AS wm,
                SUM(at_risk_sum) AS ar, MAX(density_max) AS dm, SUM(people_sum) AS ps, SUM(forecast_sum) AS fs, SUM(forecast_n) AS fn
         FROM analytics_minutes WHERE bucket_ms >= ? AND bucket_ms < ? GROUP BY i, venue_id`,
      )
      .all(fromMs, stepMs, fromMs, toMs) as Array<Record<string, number | string>>;
    const acc = buckets.map(() => ({ n: 0, nobs: 0, ws: 0, wm: 0, ar: 0, arSeen: false, fs: 0, fn: 0 }));
    for (const r of rows) {
      const i = Number(r.i);
      const b = buckets[i];
      if (!b) continue;
      const rn = Number(r.n);
      if (r.venue_id === SITE) {
        if (rn > 0) {
          b.densityPeak = round(Number(r.dm), 2);
          b.peopleAvg = Math.round(Number(r.ps) / rn);
        }
        continue;
      }
      if (venueId && r.venue_id !== venueId) continue;
      const a = acc[i];
      a.fs += Number(r.fs);
      a.fn += Number(r.fn);
      if (rn === 0) continue;
      a.n += rn;
      a.nobs += Number(r.nobs);
      a.ws += Number(r.ws);
      a.wm = Math.max(a.wm, Number(r.wm));
      // site €/h = sum over venues of each venue's mean €/h in the interval
      a.ar += Number(r.ar) / rn;
      a.arSeen = true;
    }
    acc.forEach((a, i) => {
      const b = buckets[i];
      if (a.fn > 0) b.waitForecastMin = round(a.fs / a.fn);
      if (a.n === 0) return;
      b.waitAvgMin = round(a.ws / a.n);
      b.waitMaxMin = round(a.wm);
      b.waitSource = a.nobs === 0 ? 'simulated' : a.nobs === a.n ? 'observed' : 'mixed';
      b.atRiskEurPerHr = a.arSeen ? Math.round(a.ar) : null;
    });

    // ---- events: claims at issue time, redemptions at scan time (one per voucher)
    const keep = (campaign: string, venue: string, source: EventSource) =>
      campaign !== STAFF_DEMO && source !== 'staff-demo' && (!campaignId || campaign === campaignId) && (!venueId || venue === venueId);
    const srcOf = (json: string, campaign: string): EventSource => {
      try {
        return sourceOfVoucher(JSON.parse(json));
      } catch {
        return campaign === STAFF_DEMO ? 'staff-demo' : 'observed';
      }
    };
    let lastEventMs: number | null = null;
    const claims = this.db
      .prepare('SELECT campaign_id, venue_id, issued_at_ms, json FROM vouchers WHERE issued_at_ms >= ? AND issued_at_ms < ?')
      .all(fromMs, toMs) as Array<{ campaign_id: string; venue_id: string; issued_at_ms: number; json: string }>;
    for (const c of claims) {
      const source = srcOf(c.json, c.campaign_id);
      if (!keep(c.campaign_id, c.venue_id, source)) continue;
      const b = buckets[idx(Number(c.issued_at_ms))];
      if (!b) continue;
      if (source === 'simulation') b.claimsSimulated += 1;
      else b.claimsObserved += 1;
      lastEventMs = Math.max(lastEventMs ?? 0, Number(c.issued_at_ms));
    }
    const reds = this.db
      .prepare(
        `SELECT r.venue_id, r.redeemed_at_ms, r.offline, r.review AS rreview, v.campaign_id, v.json, l.source, l.settled_cents, l.review AS lreview
         FROM redemptions r JOIN vouchers v ON v.voucher_id = r.voucher_id LEFT JOIN sponsor_ledger l ON l.voucher_id = r.voucher_id
         WHERE r.redeemed_at_ms >= ? AND r.redeemed_at_ms < ?`,
      )
      .all(fromMs, toMs) as Array<Record<string, string | number | null>>;
    let offlineObserved = 0;
    for (const r of reds) {
      const campaign = String(r.campaign_id);
      const source = (r.source as EventSource | null) ?? srcOf(String(r.json), campaign);
      if (!keep(campaign, String(r.venue_id), source)) continue;
      const b = buckets[idx(Number(r.redeemed_at_ms))];
      if (!b) continue;
      lastEventMs = Math.max(lastEventMs ?? 0, Number(r.redeemed_at_ms));
      if (r.rreview != null || r.lreview != null) {
        b.redeemedReview += 1;
        continue;
      }
      const eur = Number(r.settled_cents ?? 0) / 100;
      if (source === 'simulation') {
        b.redeemedSimulated += 1;
        b.spendSimulatedEur = round(b.spendSimulatedEur + eur, 2);
      } else {
        b.redeemedObserved += 1;
        if (Number(r.offline)) offlineObserved += 1;
        b.spendObservedEur = round(b.spendObservedEur + eur, 2);
      }
    }

    // ---- totals use the same buckets as the charts and the table
    const sum = (k: keyof AnalyticsBucket) => buckets.reduce((s, b) => s + ((b[k] as number | null) ?? 0), 0);
    const waits = buckets.filter((b) => b.waitAvgMin !== null);
    const risks = buckets.filter((b) => b.atRiskEurPerHr !== null);
    const dens = buckets.filter((b) => b.densityPeak !== null);
    const totals: AnalyticsTotals = {
      claimsObserved: sum('claimsObserved'),
      claimsSimulated: sum('claimsSimulated'),
      redeemedObserved: sum('redeemedObserved'),
      redeemedObservedOffline: offlineObserved,
      redeemedSimulated: sum('redeemedSimulated'),
      redeemedReview: sum('redeemedReview'),
      spendObservedEur: round(sum('spendObservedEur'), 2),
      spendSimulatedEur: round(sum('spendSimulatedEur'), 2),
      waitAvgMin: waits.length ? round(waits.reduce((s, b) => s + b.waitAvgMin!, 0) / waits.length) : null,
      waitMaxMin: waits.length ? Math.max(...waits.map((b) => b.waitMaxMin!)) : null,
      densityPeak: dens.length ? Math.max(...dens.map((b) => b.densityPeak!)) : null,
      atRiskAvgEurPerHr: risks.length ? Math.round(risks.reduce((s, b) => s + b.atRiskEurPerHr!, 0) / risks.length) : null,
    };
    return { buckets, totals, lastEventMs, sampled: waits.length };
  }

  private campaignList(): Array<{ id: string; label: string }> {
    return (this.db.prepare('SELECT campaign_id, json FROM campaigns ORDER BY created_at_ms DESC LIMIT 50').all() as Array<{
      campaign_id: string;
      json: string;
    }>)
      .filter((c) => c.campaign_id !== STAFF_DEMO)
      .map((c) => {
        let label = c.campaign_id;
        try {
          const j = JSON.parse(c.json) as { allocations?: Array<{ sponsorName?: string }>; createdAtMs?: number };
          const sponsors = [...new Set((j.allocations ?? []).map((a) => a.sponsorName).filter(Boolean))].join(' / ');
          if (sponsors) label = `${sponsors} · ${c.campaign_id.slice(-6)}`;
        } catch {
          /* keep the id */
        }
        return { id: c.campaign_id, label };
      });
  }
}
