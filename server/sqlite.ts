/**
 * node:sqlite write-through persistence (WAL). The in-memory store stays
 * authoritative; SQLite lets a restart hydrate Vouchers, Campaigns, Squads,
 * check-ins, redemptions, the sponsor ledger (cents), venue pauses and Claim
 * idempotency results. Claim and Redeem write through `transaction()`.
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import type { IssuedVoucher, SquadGroup, VoucherCampaign } from '../src/engine/types.js';
import type { EventSource, LedgerEntry, RedeemReview } from './settlement.js';

export interface CheckinRow {
  id: string;
  deviceId: string;
  zoneId: string;
  squadId: string | null;
  source: string;
  atMs: number;
}

export interface RedemptionRow {
  voucherId: string;
  venueId: string;
  method: string;
  offline: boolean;
  redeemedAtMs: number;
  syncedAtMs: number;
  review?: RedeemReview | null;
}

export interface VenueStatusRow {
  venueId: string;
  opStatus: string;
  staffOverride: string | null;
  updatedAtMs: number;
  pauseStartedAtMs?: number | null;
  pauseUntilMs?: number | null;
}

export interface IdempotencyRow {
  key: string;
  json: string;
  atMs: number;
}

export interface HydratedData {
  campaigns: VoucherCampaign[];
  vouchers: IssuedVoucher[];
  squads: SquadGroup[];
  checkins: CheckinRow[];
  redemptions: RedemptionRow[];
  ledger: LedgerEntry[];
  venueStatuses: VenueStatusRow[];
  idempotency: IdempotencyRow[];
}

/**
 * Every module calls `db.prepare(sql)` on each query; compiling the same SQL again on every
 * tick, claim and scan is wasted work (#83). Reuse one StatementSync per SQL text. node:sqlite
 * resets a statement on each run/get/all, and no caller iterates or changes statement flags.
 * Capped so SQL built at runtime cannot grow the cache without bound.
 */
function cachePreparedStatements(db: DatabaseSync, max = 400): void {
  const raw = db.prepare.bind(db);
  const cache = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  db.prepare = ((sql: string) => {
    let st = cache.get(sql);
    if (!st) {
      st = raw(sql);
      if (cache.size >= max) cache.clear();
      cache.set(sql, st);
    }
    return st;
  }) as DatabaseSync['prepare'];
}

export class RadarDb {
  readonly db: DatabaseSync;
  readonly file: string;
  private txDepth = 0;

  constructor(
    file = process.env.DB_PATH ||
      // Vercel Functions can only write to /tmp (per instance, not durable)
      path.join(process.env.DATA_DIR || (process.env.VERCEL ? '/tmp' : './data'), 'radar.sqlite'),
  ) {
    this.file = file;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.db = new DatabaseSync(file);
    cachePreparedStatements(this.db);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at_ms INTEGER NOT NULL,
        tick INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS campaigns (
        campaign_id TEXT PRIMARY KEY,
        created_at_ms INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS vouchers (
        voucher_id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL,
        venue_id TEXT NOT NULL,
        short_code TEXT NOT NULL,
        state TEXT NOT NULL,
        issued_at_ms INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS vouchers_short_code ON vouchers(short_code);
      CREATE TABLE IF NOT EXISTS squads (
        squad_id TEXT PRIMARY KEY,
        join_code TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS checkins (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        zone_id TEXT NOT NULL,
        squad_id TEXT,
        source TEXT NOT NULL,
        at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS secrets (
        name TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS redemptions (
        voucher_id TEXT PRIMARY KEY,
        venue_id TEXT NOT NULL,
        method TEXT NOT NULL,
        offline INTEGER NOT NULL,
        redeemed_at_ms INTEGER NOT NULL,
        synced_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sponsor_ledger (
        voucher_id TEXT PRIMARY KEY,
        sponsor_name TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        source TEXT NOT NULL,
        held_cents INTEGER NOT NULL,
        settled_cents INTEGER NOT NULL,
        review TEXT,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS venue_status (
        venue_id TEXT PRIMARY KEY,
        op_status TEXT NOT NULL,
        staff_override TEXT,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS claim_idempotency (
        idem_key TEXT PRIMARY KEY,
        json TEXT NOT NULL,
        at_ms INTEGER NOT NULL
      );
    `);
    // Hot-path lookups (#83): analytics windows, decision review, staff stats, check-in purge.
    // Additive only, safe on the existing production file.
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS vouchers_issued_at ON vouchers(issued_at_ms);
      CREATE INDEX IF NOT EXISTS vouchers_campaign ON vouchers(campaign_id);
      CREATE INDEX IF NOT EXISTS redemptions_redeemed_at ON redemptions(redeemed_at_ms);
      CREATE INDEX IF NOT EXISTS redemptions_venue_at ON redemptions(venue_id, redeemed_at_ms);
      CREATE INDEX IF NOT EXISTS sponsor_ledger_campaign ON sponsor_ledger(campaign_id);
      CREATE INDEX IF NOT EXISTS checkins_at ON checkins(at_ms);
      CREATE INDEX IF NOT EXISTS checkins_squad ON checkins(squad_id);
    `);
    // databases written before the review column existed
    const cols = this.db.prepare('PRAGMA table_info(redemptions)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'review')) this.db.exec('ALTER TABLE redemptions ADD COLUMN review TEXT');
    // staff pause deadline (issue #44)
    const vcols = this.db.prepare('PRAGMA table_info(venue_status)').all() as Array<{ name: string }>;
    if (!vcols.some((c) => c.name === 'pause_started_at_ms')) {
      this.db.exec('ALTER TABLE venue_status ADD COLUMN pause_started_at_ms INTEGER');
      this.db.exec('ALTER TABLE venue_status ADD COLUMN pause_until_ms INTEGER');
    }
  }

  /** Run `fn` in one SQLite transaction (nested calls join the outer one). Throws after rollback. */
  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      this.txDepth++;
      try {
        return fn();
      } finally {
        this.txDepth--;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // already rolled back
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  hydrate(nowMs = Date.now()): HydratedData {
    const campaigns = (
      this.db.prepare('SELECT json FROM campaigns ORDER BY created_at_ms DESC LIMIT 5').all() as Array<{ json: string }>
    ).map((r) => JSON.parse(r.json) as VoucherCampaign);
    const vouchers = (
      this.db.prepare('SELECT json FROM vouchers ORDER BY issued_at_ms DESC').all() as Array<{ json: string }>
    ).map((r) => JSON.parse(r.json) as IssuedVoucher);
    const squads = (
      this.db.prepare('SELECT json FROM squads WHERE expires_at_ms > ?').all(nowMs) as Array<{ json: string }>
    ).map((r) => JSON.parse(r.json) as SquadGroup);
    const checkins = (
      this.db
        .prepare('SELECT id, device_id, zone_id, squad_id, source, at_ms FROM checkins WHERE at_ms > ? ORDER BY at_ms')
        .all(nowMs - 6 * 3600_000) as Array<Record<string, unknown>>
    ).map((r) => ({
      id: String(r.id),
      deviceId: String(r.device_id),
      zoneId: String(r.zone_id),
      squadId: r.squad_id == null ? null : String(r.squad_id),
      source: String(r.source),
      atMs: Number(r.at_ms),
    }));
    const redemptions = (
      this.db
        .prepare('SELECT voucher_id, venue_id, method, offline, redeemed_at_ms, synced_at_ms FROM redemptions')
        .all() as Array<Record<string, unknown>>
    ).map((r) => ({
      voucherId: String(r.voucher_id),
      venueId: String(r.venue_id),
      method: String(r.method),
      offline: Number(r.offline) === 1,
      redeemedAtMs: Number(r.redeemed_at_ms),
      syncedAtMs: Number(r.synced_at_ms),
    }));
    const ledger = (
      this.db
        .prepare(
          'SELECT voucher_id, sponsor_name, campaign_id, source, held_cents, settled_cents, review, updated_at_ms FROM sponsor_ledger',
        )
        .all() as Array<Record<string, unknown>>
    ).map((r) => ({
      voucherId: String(r.voucher_id),
      sponsorName: String(r.sponsor_name),
      campaignId: String(r.campaign_id),
      source: String(r.source) as EventSource,
      heldCents: Number(r.held_cents),
      settledCents: Number(r.settled_cents),
      review: r.review == null ? null : (String(r.review) as RedeemReview),
      updatedAtMs: Number(r.updated_at_ms),
    }));
    const venueStatuses = (
      this.db.prepare('SELECT venue_id, op_status, staff_override, updated_at_ms, pause_started_at_ms, pause_until_ms FROM venue_status').all() as Array<
        Record<string, unknown>
      >
    ).map((r) => ({
      venueId: String(r.venue_id),
      opStatus: String(r.op_status),
      staffOverride: r.staff_override == null ? null : String(r.staff_override),
      updatedAtMs: Number(r.updated_at_ms),
      pauseStartedAtMs: r.pause_started_at_ms == null ? null : Number(r.pause_started_at_ms),
      pauseUntilMs: r.pause_until_ms == null ? null : Number(r.pause_until_ms),
    }));
    const idempotency = (
      this.db
        .prepare('SELECT idem_key, json, at_ms FROM claim_idempotency ORDER BY at_ms DESC LIMIT 5000')
        .all() as Array<Record<string, unknown>>
    )
      .map((r) => ({ key: String(r.idem_key), json: String(r.json), atMs: Number(r.at_ms) }))
      .reverse();
    // drop expired squads on disk too
    this.db.prepare('DELETE FROM squads WHERE expires_at_ms <= ?').run(nowMs);
    return { campaigns, vouchers, squads, checkins, redemptions, ledger, venueStatuses, idempotency };
  }

  /** Server-only secrets (signing key, HMAC secrets). Values are never logged. */
  getSecret(name: string): string | null {
    const row = this.db.prepare('SELECT value FROM secrets WHERE name = ?').get(name) as { value?: string } | undefined;
    return row?.value ?? null;
  }

  setSecret(name: string, value: string): void {
    this.db
      .prepare('INSERT INTO secrets (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value')
      .run(name, value);
  }

  upsertCampaign(c: VoucherCampaign): void {
    this.db
      .prepare(
        'INSERT INTO campaigns (campaign_id, created_at_ms, json) VALUES (?, ?, ?) ON CONFLICT(campaign_id) DO UPDATE SET json = excluded.json',
      )
      .run(c.campaignId, c.createdAtMs, JSON.stringify(c));
  }

  upsertVoucher(v: IssuedVoucher): void {
    this.db
      .prepare(
        `INSERT INTO vouchers (voucher_id, campaign_id, venue_id, short_code, state, issued_at_ms, json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(voucher_id) DO UPDATE SET state = excluded.state, json = excluded.json`,
      )
      .run(v.voucherId, v.campaignId, v.venueId, v.shortCode, v.status, v.issuedAtMs, JSON.stringify(v));
  }

  upsertSquad(s: SquadGroup): void {
    this.db
      .prepare(
        'INSERT INTO squads (squad_id, join_code, expires_at_ms, json) VALUES (?, ?, ?, ?) ON CONFLICT(squad_id) DO UPDATE SET json = excluded.json',
      )
      .run(s.squadId, s.joinCode, s.expiresAtMs, JSON.stringify(s));
  }

  deleteSquad(squadId: string): void {
    this.db.prepare('DELETE FROM squads WHERE squad_id = ?').run(squadId);
  }

  /** Check-ins are personal location data: drop rows older than `beforeMs`, or every row of one Squad. */
  purgeCheckins(beforeMs: number, squadId?: string): void {
    if (squadId) this.db.prepare('DELETE FROM checkins WHERE squad_id = ?').run(squadId);
    this.db.prepare('DELETE FROM checkins WHERE at_ms <= ?').run(beforeMs);
  }

  insertCheckin(c: CheckinRow): void {
    this.db
      .prepare('INSERT OR IGNORE INTO checkins (id, device_id, zone_id, squad_id, source, at_ms) VALUES (?, ?, ?, ?, ?, ?)')
      .run(c.id, c.deviceId, c.zoneId, c.squadId, c.source, c.atMs);
  }

  insertRedemption(r: RedemptionRow): void {
    this.db
      .prepare(
        'INSERT OR IGNORE INTO redemptions (voucher_id, venue_id, method, offline, redeemed_at_ms, synced_at_ms, review) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(r.voucherId, r.venueId, r.method, r.offline ? 1 : 0, r.redeemedAtMs, r.syncedAtMs, r.review ?? null);
  }

  upsertLedger(e: LedgerEntry): void {
    this.db
      .prepare(
        `INSERT INTO sponsor_ledger (voucher_id, sponsor_name, campaign_id, source, held_cents, settled_cents, review, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(voucher_id) DO UPDATE SET held_cents = excluded.held_cents, settled_cents = excluded.settled_cents,
           review = excluded.review, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(e.voucherId, e.sponsorName, e.campaignId, e.source, Math.round(e.heldCents), Math.round(e.settledCents), e.review, e.updatedAtMs);
  }

  upsertVenueStatus(r: VenueStatusRow): void {
    this.db
      .prepare(
        `INSERT INTO venue_status (venue_id, op_status, staff_override, updated_at_ms, pause_started_at_ms, pause_until_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(venue_id) DO UPDATE SET op_status = excluded.op_status, staff_override = excluded.staff_override,
           updated_at_ms = excluded.updated_at_ms, pause_started_at_ms = excluded.pause_started_at_ms,
           pause_until_ms = excluded.pause_until_ms`,
      )
      .run(r.venueId, r.opStatus, r.staffOverride, r.updatedAtMs, r.pauseStartedAtMs ?? null, r.pauseUntilMs ?? null);
  }

  clearVenueStatuses(): void {
    this.db.exec('DELETE FROM venue_status');
  }

  putIdempotency(key: string, json: string, atMs: number): void {
    this.db
      .prepare('INSERT INTO claim_idempotency (idem_key, json, at_ms) VALUES (?, ?, ?) ON CONFLICT(idem_key) DO NOTHING')
      .run(key, json, atMs);
  }

  saveSnapshot(tick: number, json: string, nowMs = Date.now()): void {
    this.transaction(() => {
      this.db.prepare('INSERT INTO snapshots (at_ms, tick, json) VALUES (?, ?, ?)').run(nowMs, tick, json);
      // keep the last 120 snapshots
      this.db.prepare('DELETE FROM snapshots WHERE id <= (SELECT MAX(id) - 120 FROM snapshots)').run();
    });
  }

  /** Demo reset: wipe Campaign data, keep Squads and check-ins */
  resetCampaignData(): void {
    this.db.exec(
      'DELETE FROM campaigns; DELETE FROM vouchers; DELETE FROM redemptions; DELETE FROM sponsor_ledger; DELETE FROM claim_idempotency;',
    );
  }

  close(): void {
    this.db.close();
  }
}
