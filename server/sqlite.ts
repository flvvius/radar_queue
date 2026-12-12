/**
 * node:sqlite write-through persistence (WAL). The in-memory store stays
 * authoritative; SQLite lets a restart hydrate Vouchers, Campaigns, Squads,
 * check-ins and redemptions (dedupe survives a crash mid-demo).
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import type { IssuedVoucher, SquadGroup, VoucherCampaign } from '../src/engine/types.js';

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
  /** simulation | staff-demo | observed (rows written before the tag read as observed) */
  source?: string;
  scannerId?: string;
}

export interface HydratedData {
  campaigns: VoucherCampaign[];
  vouchers: IssuedVoucher[];
  squads: SquadGroup[];
  checkins: CheckinRow[];
  redemptions: RedemptionRow[];
}

export class RadarDb {
  readonly db: DatabaseSync;
  readonly file: string;

  constructor(
    file = process.env.DB_PATH ||
      // Vercel Functions can only write to /tmp (per instance, not durable)
      path.join(process.env.DATA_DIR || (process.env.VERCEL ? '/tmp' : './data'), 'radar.sqlite'),
  ) {
    this.file = file;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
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
    `);
    // columns added after the first release
    for (const col of ["source TEXT NOT NULL DEFAULT 'observed'", 'scanner_id TEXT']) {
      try {
        this.db.exec(`ALTER TABLE redemptions ADD COLUMN ${col}`);
      } catch {
        // already there
      }
    }
  }

  hydrate(nowMs = Date.now()): HydratedData {
    const campaigns = (
      this.db.prepare('SELECT json FROM campaigns ORDER BY created_at_ms DESC LIMIT 5').all() as Array<{ json: string }>
    ).map((r) => JSON.parse(r.json) as VoucherCampaign);
    const vouchers = (
      this.db.prepare('SELECT json FROM vouchers ORDER BY issued_at_ms DESC LIMIT 2000').all() as Array<{ json: string }>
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
        .prepare('SELECT voucher_id, venue_id, method, offline, redeemed_at_ms, synced_at_ms, source, scanner_id FROM redemptions')
        .all() as Array<Record<string, unknown>>
    ).map((r) => ({
      voucherId: String(r.voucher_id),
      venueId: String(r.venue_id),
      method: String(r.method),
      offline: Number(r.offline) === 1,
      redeemedAtMs: Number(r.redeemed_at_ms),
      syncedAtMs: Number(r.synced_at_ms),
      source: r.source == null ? 'observed' : String(r.source),
      scannerId: r.scanner_id == null ? undefined : String(r.scanner_id),
    }));
    // drop expired squads on disk too
    this.db.prepare('DELETE FROM squads WHERE expires_at_ms <= ?').run(nowMs);
    return { campaigns, vouchers, squads, checkins, redemptions };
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

  insertCheckin(c: CheckinRow): void {
    this.db
      .prepare('INSERT OR IGNORE INTO checkins (id, device_id, zone_id, squad_id, source, at_ms) VALUES (?, ?, ?, ?, ?, ?)')
      .run(c.id, c.deviceId, c.zoneId, c.squadId, c.source, c.atMs);
  }

  insertRedemption(r: RedemptionRow): void {
    this.db
      .prepare(
        'INSERT OR IGNORE INTO redemptions (voucher_id, venue_id, method, offline, redeemed_at_ms, synced_at_ms, source, scanner_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(r.voucherId, r.venueId, r.method, r.offline ? 1 : 0, r.redeemedAtMs, r.syncedAtMs, r.source ?? 'observed', r.scannerId ?? null);
  }

  saveSnapshot(tick: number, json: string, nowMs = Date.now()): void {
    this.db.prepare('INSERT INTO snapshots (at_ms, tick, json) VALUES (?, ?, ?)').run(nowMs, tick, json);
    // keep the last 120 snapshots
    this.db.prepare('DELETE FROM snapshots WHERE id <= (SELECT MAX(id) - 120 FROM snapshots)').run();
  }

  /** Demo reset: wipe Campaign data, keep Squads and check-ins */
  resetCampaignData(): void {
    this.db.exec('DELETE FROM campaigns; DELETE FROM vouchers; DELETE FROM redemptions;');
  }

  close(): void {
    this.db.close();
  }
}
