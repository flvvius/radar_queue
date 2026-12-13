/**
 * Staff venue statistics (#45): customers (or orders) served per minute and in total
 * for one venue over a festival operating day. Own SQLite tables, own route.
 *
 * What the inputs can support:
 * - Exact totals come only from a monotonic till counter (`customersServedTotal` or
 *   `completedOrdersTotal` on /api/ops/terminal-feed). Each sample stores the units since
 *   the previous sample; a repeated counter value adds 0, a repeated packet (same time)
 *   is dropped, a lower value is a till reset (the new value counts from 0).
 * - `completedOrdersPerMin` alone is a rate: per minute we keep the mean of that minute's
 *   samples and the total is labelled an estimate of orders. Rate snapshots are never summed.
 * - Queue length and voucher scans are never counted as customers; voucher redemptions are
 *   reported beside the service numbers, separately.
 * - A minute sampler records each bar's status and the simulator's rate, so paused,
 *   POS-fault and server-down minutes stay visible, and demo numbers are marked demo.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { RadarWorldState } from '../src/engine/types.js';
import { VENUE_BY_ID } from '../src/engine/nibiru-venues.js';
import {
  currentFestivalDay,
  festivalDayState,
  festivalDayWindow,
  isFestivalDayKey,
  type FestivalDayConfig,
  type FestivalDayState,
} from '../src/engine/festival-day.js';
import { canStaffVenue, type Grants } from './session.js';

const MIN = 60_000;
const KEEP_MS = 8 * 24 * 3600_000;
/** A feed older than this is stale: the per-minute figure is withheld */
export const FEED_FRESH_MS = 2 * MIN;
/** Counter samples further apart than this leave a gap; the catch-up still counts in the total */
const GAP_MS = 5 * MIN;
const NOW_WINDOW_MIN = 5;
export const TREND_STEP_MS = 15 * MIN;

export type ServiceMetric = 'customers' | 'orders';
/** counter = exact from a till counter; rate = estimate from completed-order rate; demo = simulator */
export type ServiceBasis = 'counter' | 'rate' | 'demo' | 'none';
export type MinuteState = 'observed' | 'missing' | 'paused' | 'offline' | 'demo';
export type FeedState = 'live' | 'stale' | 'paused' | 'offline' | 'demo' | 'none';

export interface ServiceFeedInput {
  venueId: string;
  atMs: number;
  completedOrdersPerMin?: number;
  completedOrdersTotal?: number;
  customersServedTotal?: number;
}

export interface TrendBucket {
  t: number;
  /** units per minute over the bucket's covered minutes; null = nothing known */
  perMin: number | null;
  units: number | null;
  state: MinuteState | 'future';
  observedMin: number;
  missingMin: number;
}

export interface StaffStatsReport {
  venueId: string;
  venueName: string;
  day: string;
  dayState: FestivalDayState;
  timeZone: string;
  startMs: number;
  endMs: number;
  generatedAtMs: number;
  metric: ServiceMetric | null;
  basis: ServiceBasis;
  /** Exact total (counter basis), else null */
  total: number | null;
  /** Estimate (rate or demo basis), else null */
  estimate: number | null;
  /** Counter units whose previous sample was before the window (not counted) */
  carriedIn: number;
  /** Units that arrived after a feed gap (counted, minute unknown) */
  catchUp: number;
  /** Units per minute now (last 5 min); null when stale, paused, offline or unknown */
  perMinNow: number | null;
  feed: FeedState;
  lastFeedMs: number | null;
  lastUpdateMs: number | null;
  coverage: Record<MinuteState, number>;
  trend: TrendBucket[];
  /** Units/min in the last 15 min vs the 15 before; null when either is unknown */
  trendDelta: { last: number; prev: number } | null;
  vouchers: { observed: number; simulated: number; review: number };
}

const round1 = (x: number) => Math.round(x * 10) / 10;
const finiteNonNeg = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0;

export class StaffStats {
  constructor(
    readonly db: DatabaseSync,
    readonly config: FestivalDayConfig,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS staff_service_samples (
        venue_id TEXT NOT NULL,
        metric TEXT NOT NULL,
        kind TEXT NOT NULL,
        at_ms INTEGER NOT NULL,
        value REAL NOT NULL,
        delta INTEGER,
        prev_at_ms INTEGER,
        PRIMARY KEY (venue_id, metric, kind, at_ms)
      );
      CREATE TABLE IF NOT EXISTS staff_service_minutes (
        venue_id TEXT NOT NULL,
        bucket_ms INTEGER NOT NULL,
        op_status TEXT NOT NULL,
        health TEXT,
        demo_rate REAL,
        PRIMARY KEY (venue_id, bucket_ms)
      );
      CREATE INDEX IF NOT EXISTS staff_service_minutes_bucket ON staff_service_minutes(bucket_ms);
      CREATE INDEX IF NOT EXISTS staff_service_samples_at ON staff_service_samples(at_ms);
      -- report(): one bar's day by time, without scanning and sorting its whole 8 days
      CREATE INDEX IF NOT EXISTS staff_service_samples_venue_at ON staff_service_samples(venue_id, at_ms);
    `);
  }

  /** One terminal-feed packet. Returns how many samples were stored (0 = duplicate or nothing usable). */
  record(input: ServiceFeedInput): number {
    const { venueId, atMs } = input;
    if (!venueId || !Number.isFinite(atMs)) return 0;
    let stored = 0;
    if (finiteNonNeg(input.customersServedTotal)) stored += this.recordCounter(venueId, 'customers', Math.floor(input.customersServedTotal), atMs);
    if (finiteNonNeg(input.completedOrdersTotal)) stored += this.recordCounter(venueId, 'orders', Math.floor(input.completedOrdersTotal), atMs);
    if (finiteNonNeg(input.completedOrdersPerMin)) {
      const r = this.db
        .prepare(`INSERT OR IGNORE INTO staff_service_samples (venue_id, metric, kind, at_ms, value) VALUES (?, 'orders', 'rate', ?, ?)`)
        .run(venueId, atMs, Math.min(60, input.completedOrdersPerMin));
      stored += Number(r.changes);
    }
    return stored;
  }

  private recordCounter(venueId: string, metric: ServiceMetric, value: number, atMs: number): number {
    const prev = this.db
      .prepare(`SELECT at_ms, value FROM staff_service_samples WHERE venue_id = ? AND metric = ? AND kind = 'counter' ORDER BY at_ms DESC LIMIT 1`)
      .get(venueId, metric) as { at_ms: number; value: number } | undefined;
    // a late or replayed packet older than the newest one cannot change the running count
    if (prev && atMs <= Number(prev.at_ms)) return 0;
    // A drop to under half is a till reset (count from zero again). A smaller drop is a glitch or a
    // second till: it adds nothing and the running count keeps the higher value, so 1000 → 999 → 1001
    // counts 1, not 999 + 2.
    const prevValue = prev ? Number(prev.value) : 0;
    const reset = prev !== undefined && value < prevValue && value <= prevValue / 2;
    const glitch = prev !== undefined && value < prevValue && !reset;
    const delta = prev ? (reset ? value : glitch ? 0 : value - prevValue) : null;
    const r = this.db
      .prepare(`INSERT OR IGNORE INTO staff_service_samples (venue_id, metric, kind, at_ms, value, delta, prev_at_ms) VALUES (?, ?, 'counter', ?, ?, ?, ?)`)
      .run(venueId, metric, atMs, glitch ? prevValue : value, delta, prev ? Number(prev.at_ms) : null);
    return Number(r.changes);
  }

  /** Once a minute: each bar's status and the simulator's rate (demo), so gaps and pauses stay visible. */
  sampleStatus(s: Pick<RadarWorldState, 'venues'>, nowMs: number): void {
    const bucket = nowMs - (nowMs % MIN);
    const ins = this.db.prepare(
      `INSERT OR REPLACE INTO staff_service_minutes (venue_id, bucket_ms, op_status, health, demo_rate) VALUES (?, ?, ?, ?, ?)`,
    );
    // one commit for the whole minute, not one autocommit per bar (#83)
    const own = !this.db.isTransaction;
    if (own) this.db.exec('BEGIN');
    try {
      for (const v of Object.values(s.venues)) {
        if (VENUE_BY_ID[v.id]?.kind !== 'bar') continue;
        ins.run(v.id, bucket, v.opStatus, v.healthStatus ?? null, finiteNonNeg(v.posTapsPerMin) ? v.posTapsPerMin : null);
      }
      if (bucket % (60 * MIN) === 0) {
        this.db.prepare('DELETE FROM staff_service_minutes WHERE bucket_ms < ?').run(nowMs - KEEP_MS);
        this.db.prepare('DELETE FROM staff_service_samples WHERE at_ms < ?').run(nowMs - KEEP_MS);
      }
      if (own) this.db.exec('COMMIT');
    } catch (err) {
      if (own && this.db.isTransaction) this.db.exec('ROLLBACK');
      throw err;
    }
  }

  report(venueId: string, nowMs: number, day?: string): StaffStatsReport {
    const pick = day ?? currentFestivalDay(nowMs, this.config);
    const win = festivalDayWindow(pick, this.config);
    const { startMs, endMs } = win;
    const toMs = Math.min(nowMs, endMs);

    const samples = this.db
      .prepare(
        `SELECT metric, kind, at_ms, value, delta, prev_at_ms FROM staff_service_samples
         WHERE venue_id = ? AND at_ms >= ? AND at_ms < ? ORDER BY at_ms`,
      )
      .all(venueId, startMs, endMs) as Array<{ metric: ServiceMetric; kind: 'counter' | 'rate'; at_ms: number; value: number; delta: number | null; prev_at_ms: number | null }>;
    const minutes = this.db
      .prepare(`SELECT bucket_ms, op_status, health, demo_rate FROM staff_service_minutes WHERE venue_id = ? AND bucket_ms >= ? AND bucket_ms < ?`)
      .all(venueId, startMs, endMs) as Array<{ bucket_ms: number; op_status: string; health: string | null; demo_rate: number | null }>;
    const status = new Map(minutes.map((m) => [Number(m.bucket_ms), m]));

    const hasCustomers = samples.some((x) => x.metric === 'customers' && x.kind === 'counter');
    const hasOrderCounter = samples.some((x) => x.metric === 'orders' && x.kind === 'counter');
    const hasRate = samples.some((x) => x.kind === 'rate');
    const basis: ServiceBasis = hasCustomers || hasOrderCounter ? 'counter' : hasRate ? 'rate' : minutes.some((m) => m.demo_rate !== null) ? 'demo' : 'none';
    const metric: ServiceMetric | null = hasCustomers ? 'customers' : basis === 'none' ? null : 'orders';

    // per-minute units (counter deltas or mean rate) and which minutes the feed reached
    const unitsAt = new Map<number, number>();
    const rateAt = new Map<number, { sum: number; n: number }>();
    const fed = new Set<number>();
    let total = 0;
    let carriedIn = 0;
    let catchUp = 0;
    let lastFeedMs: number | null = null;
    for (const x of samples) {
      const b = x.at_ms - (x.at_ms % MIN);
      lastFeedMs = Math.max(lastFeedMs ?? 0, Number(x.at_ms));
      fed.add(b);
      if (basis === 'counter' && x.kind === 'counter' && x.metric === metric && x.delta !== null) {
        const d = Number(x.delta);
        if (x.prev_at_ms === null || Number(x.prev_at_ms) < startMs) {
          carriedIn += d;
          continue;
        }
        total += d;
        // Units that arrive after a gap were served across the gap, not in this one minute:
        // counting them here would show a false spike (a till back after 30 min reporting +300).
        if (Number(x.at_ms) - Number(x.prev_at_ms) > GAP_MS) catchUp += d;
        else unitsAt.set(b, (unitsAt.get(b) ?? 0) + d);
      } else if (basis === 'rate' && x.kind === 'rate') {
        const r = rateAt.get(b) ?? { sum: 0, n: 0 };
        r.sum += Number(x.value);
        r.n += 1;
        rateAt.set(b, r);
      }
    }
    for (const [b, r] of rateAt) unitsAt.set(b, r.sum / r.n);

    // a counter gap leaves its in-between minutes unobserved even if a sample lands after it
    const gapMinutes = new Set<number>();
    if (basis === 'counter') {
      for (const x of samples) {
        if (x.kind !== 'counter' || x.metric !== metric || x.prev_at_ms === null) continue;
        if (Number(x.at_ms) - Number(x.prev_at_ms) <= GAP_MS) continue;
        // only this day's minutes matter: a sample after a bad till clock (1970) must not walk decades
        const from = Math.max(Number(x.prev_at_ms), startMs - MIN);
        for (let t = from - (from % MIN) + MIN; t < Number(x.at_ms) - (Number(x.at_ms) % MIN); t += MIN) gapMinutes.add(t);
      }
    }

    const coverage: Record<MinuteState, number> = { observed: 0, missing: 0, paused: 0, offline: 0, demo: 0 };
    let estimate = 0;
    const stateOf = (b: number): MinuteState => {
      const st = status.get(b);
      if (st && st.op_status !== 'open') return 'paused';
      if (st && st.health === 'suspected_fault') return 'offline';
      if (basis === 'counter' || basis === 'rate') {
        // a counter covers every minute between two close samples; a rate only its own minute
        if (gapMinutes.has(b)) return 'missing';
        if (fed.has(b)) return 'observed';
        if (basis === 'counter' && lastFeedMs !== null && b < lastFeedMs && b >= (samples[0]?.at_ms ?? Infinity)) return 'observed';
        return 'missing';
      }
      if (st && st.demo_rate !== null) return 'demo';
      return 'missing';
    };
    const minuteStates = new Map<number, MinuteState>();
    for (let b = startMs - (startMs % MIN); b < toMs; b += MIN) {
      const s = stateOf(b);
      minuteStates.set(b, s);
      coverage[s] += 1;
      if (basis === 'rate' && s === 'observed') estimate += unitsAt.get(b) ?? 0;
      if (basis === 'demo' && s === 'demo') estimate += status.get(b)?.demo_rate ?? 0;
    }

    const unitsIn = (fromMs: number, untilMs: number) => {
      let units = 0;
      let observed = 0;
      let missing = 0;
      const counts: Partial<Record<MinuteState, number>> = {};
      for (let b = fromMs - (fromMs % MIN); b < untilMs; b += MIN) {
        const s = minuteStates.get(b);
        if (!s) continue;
        counts[s] = (counts[s] ?? 0) + 1;
        if (s === 'observed') {
          observed++;
          units += unitsAt.get(b) ?? 0;
        } else if (s === 'demo') {
          observed++;
          units += status.get(b)?.demo_rate ?? 0;
        } else if (s === 'missing') missing++;
      }
      return { units, observed, missing, counts };
    };

    const trend: TrendBucket[] = [];
    for (let t = startMs; t < endMs; t += TREND_STEP_MS) {
      if (t >= toMs) {
        trend.push({ t, perMin: null, units: null, state: 'future', observedMin: 0, missingMin: 0 });
        continue;
      }
      const u = unitsIn(t, Math.min(t + TREND_STEP_MS, toMs));
      const dominant = (['observed', 'demo', 'offline', 'paused', 'missing'] as MinuteState[]).find((k) => (u.counts[k] ?? 0) > 0) ?? 'missing';
      trend.push({
        t,
        perMin: u.observed > 0 ? round1(u.units / u.observed) : null,
        units: u.observed > 0 ? Math.round(u.units) : null,
        state: dominant,
        observedMin: u.observed,
        missingMin: u.missing,
      });
    }

    const rate15 = (from: number, until: number) => {
      const u = unitsIn(Math.max(startMs, from), Math.min(until, toMs));
      return u.observed >= 5 ? round1(u.units / u.observed) : null;
    };
    const last = rate15(toMs - 15 * MIN, toMs);
    const prev = rate15(toMs - 30 * MIN, toMs - 15 * MIN);

    const latest = status.get(toMs - 1 - ((toMs - 1) % MIN)) ?? status.get(toMs - MIN - ((toMs - MIN) % MIN));
    const live = nowMs < endMs && nowMs >= startMs;
    let feed: FeedState;
    if (live && latest && latest.op_status !== 'open') feed = 'paused';
    else if (live && latest?.health === 'suspected_fault') feed = 'offline';
    else if (basis === 'counter' || basis === 'rate') feed = lastFeedMs !== null && nowMs - lastFeedMs <= FEED_FRESH_MS ? 'live' : 'stale';
    else if (basis === 'demo') feed = 'demo';
    else feed = 'none';

    let perMinNow: number | null = null;
    if (live && (feed === 'live' || feed === 'demo')) {
      const u = unitsIn(toMs - NOW_WINDOW_MIN * MIN, toMs);
      if (basis === 'rate') {
        const lastRate = [...samples].reverse().find((x) => x.kind === 'rate');
        perMinNow = lastRate ? round1(Number(lastRate.value)) : null;
      } else if (u.observed > 0) perMinNow = round1(u.units / u.observed);
      else if (basis === 'demo' && latest?.demo_rate != null) perMinNow = round1(latest.demo_rate);
    }

    const lastStatusMs = minutes.length ? Math.max(...minutes.map((m) => Number(m.bucket_ms))) : null;
    return {
      venueId,
      venueName: VENUE_BY_ID[venueId]?.shortName ?? venueId,
      day: win.day,
      dayState: festivalDayState(win, nowMs),
      timeZone: this.config.timeZone,
      startMs,
      endMs,
      generatedAtMs: nowMs,
      metric,
      basis,
      total: basis === 'counter' ? total : null,
      estimate: basis === 'rate' || basis === 'demo' ? Math.round(estimate) : null,
      carriedIn,
      catchUp,
      perMinNow,
      feed,
      lastFeedMs,
      lastUpdateMs: basis === 'demo' ? lastStatusMs : lastFeedMs,
      coverage,
      trend,
      trendDelta: last !== null && prev !== null ? { last, prev } : null,
      vouchers: this.vouchers(venueId, startMs, toMs),
    };
  }

  /** Voucher redemptions at this venue: a separate count, never added to service totals */
  private vouchers(venueId: string, fromMs: number, toMs: number) {
    const out = { observed: 0, simulated: 0, review: 0 };
    try {
      const rows = this.db
        .prepare(
          `SELECT r.review AS review, v.campaign_id AS campaign, l.source AS source
           FROM redemptions r LEFT JOIN vouchers v ON v.voucher_id = r.voucher_id
           LEFT JOIN sponsor_ledger l ON l.voucher_id = r.voucher_id
           WHERE r.venue_id = ? AND r.redeemed_at_ms >= ? AND r.redeemed_at_ms < ?`,
        )
        .all(venueId, fromMs, toMs) as Array<{ review: string | null; campaign: string | null; source: string | null }>;
      for (const r of rows) {
        if (r.campaign === 'staff-demo' || r.source === 'staff-demo') continue;
        if (r.review) out.review++;
        else if (r.source === 'simulation') out.simulated++;
        else out.observed++;
      }
    } catch {
      // voucher tables absent (bare test db): counts stay 0
    }
    // Flash passes (free water, tastings…) redeemed here are vouchers too; they live in their own table.
    try {
      // Filtered in SQLite: only this venue's passes in the window come back, already unpacked.
      const rows = this.db
        .prepare(
          `SELECT json_extract(data, '$.source') AS source, json_extract(data, '$.redeemReview') AS review
           FROM flash_passes
           WHERE status = 'redeemed' AND json_valid(data)
             AND json_extract(data, '$.venueId') = ?
             AND json_extract(data, '$.redeemedAtMs') >= ? AND json_extract(data, '$.redeemedAtMs') < ?`,
        )
        .all(venueId, fromMs, toMs) as Array<{ source: string | null; review: string | null }>;
      for (const p of rows) {
        if (p.source === 'staff-demo') continue;
        if (p.review) out.review++;
        else if (p.source === 'simulation') out.simulated++;
        else out.observed++;
      }
    } catch {
      // flash table absent: nothing to add
    }
    return out;
  }
}

/** GET /api/staff/stats?venue=<id>&day=YYYY-MM-DD, scoped to the caller's venue grants. */
export function registerStaffStatsRoutes(
  app: FastifyInstance,
  deps: {
    stats: StaffStats;
    grantsOf: (req: FastifyRequest) => Grants | null;
    subscribe?: (fn: (msg: { type: string; state?: Pick<RadarWorldState, 'venues'> }) => void) => () => void;
    now?: () => number;
  },
): void {
  const now = deps.now ?? Date.now;
  if (deps.subscribe) {
    let lastMinute = -1;
    const off = deps.subscribe((msg) => {
      if (msg.type !== 'SNAPSHOT' || !msg.state) return;
      const t = now();
      const m = Math.floor(t / MIN);
      if (m === lastMinute) return;
      lastMinute = m;
      try {
        deps.stats.sampleStatus(msg.state, t);
      } catch {
        // best effort, like the other samplers
      }
    });
    app.addHook('onClose', async () => off());
  }

  app.get('/api/staff/stats', async (req: FastifyRequest, reply: FastifyReply) => {
    const g = deps.grantsOf(req);
    const q = (req.query ?? {}) as Record<string, unknown>;
    const venueId = typeof q.venue === 'string' ? q.venue : '';
    const day = typeof q.day === 'string' && q.day ? q.day : undefined;
    if (!g) return reply.code(401).send({ ok: false, error: 'NO_SESSION' });
    if (!canStaffVenue(g, venueId)) return reply.code(403).send({ ok: false, error: 'VENUE_FORBIDDEN' });
    if (VENUE_BY_ID[venueId]?.kind !== 'bar') return reply.code(400).send({ ok: false, error: 'UNKNOWN_VENUE' });
    if (day !== undefined && !isFestivalDayKey(day)) return reply.code(400).send({ ok: false, error: 'BAD_DAY' });
    return { ok: true, report: deps.stats.report(venueId, now(), day) };
  });
}
