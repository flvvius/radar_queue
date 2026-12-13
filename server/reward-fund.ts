/**
 * Demo reward fund (simulated money, integer cents, no real payments).
 *
 * A single €100 pot, separate from the sponsor voucher ledger, pays two things:
 * - Squad Rally group bonus: €0.50 per distinct member of an observed rally of
 *   3+, held at issue (frozen roster) and credited once per member when every
 *   member's pass has a valid scan. Held until the latest pass expiry + 45 min
 *   grace for late offline uploads, then released.
 * - Two-stop challenge: €1 held at enrollment, settled once when the opaque
 *   code is stamped at both the refill station and the photo booth within 2 h.
 *
 * available = cap − held − settled; everything is rebuilt from the rows.
 * `reserveRally` and `recordRallyScan` never open a transaction: call them
 * inside the caller's `RadarDb.transaction()` next to the voucher writes.
 * `enroll`, `stamp`, `expire` and `reset` use `RadarDb.transaction()`, which
 * joins an outer one when nested.
 */
import { randomBytes } from 'node:crypto';
import type { IssuedVoucher } from '../src/engine/types.js';
import { MAX_PAUSE_MS } from '../src/engine/arrival-pause.js';
import { sourceOfVoucher } from './settlement.js';
import type { RadarDb } from './sqlite.js';

export const REWARD_CAP_CENTS = 10_000;
export const RALLY_BONUS_CENTS = 50;
export const CHALLENGE_CENTS = 100;
export const RALLY_MIN_MEMBERS = 3;
export const RALLY_GRACE_MS = 45 * 60_000;
export const CHALLENGE_TTL_MS = 2 * 3600_000;

export type Station = 'refill' | 'photo';

type Status = 'held' | 'settled' | 'released';

export interface RewardChallengeView {
  code: string;
  expiresAtMs: number;
  refill: boolean;
  photo: boolean;
  completed: boolean;
}

export interface RewardView {
  challenge: RewardChallengeView | null;
  challengeCents: number;
  bonusCents: number;
  pendingBonusCents: number;
}

export interface RewardTotals {
  capCents: number;
  heldCents: number;
  challengeCents: number;
  bonusCents: number;
  availableCents: number;
}

const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function newCode(): string {
  const bytes = randomBytes(10);
  let s = '';
  for (const b of bytes) s += CODE_ALPHABET[b & 31];
  return `CH-${s}`;
}

interface ChallengeRow {
  enroll_id: string;
  fan_id: string;
  code: string;
  expires_at_ms: number;
  refill_at_ms: number | null;
  photo_at_ms: number | null;
  status: Status;
}

export class Rewards {
  constructor(private readonly radar: RadarDb) {
    radar.db.exec(`
      CREATE TABLE IF NOT EXISTS reward_rallies (
        rally_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        member_count INTEGER NOT NULL,
        held_cents INTEGER NOT NULL,
        settled_cents INTEGER NOT NULL,
        hold_until_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reward_rally_members (
        voucher_id TEXT PRIMARY KEY,
        rally_id TEXT NOT NULL,
        fan_id TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        scanned_at_ms INTEGER,
        credited_cents INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS reward_rally_members_rally ON reward_rally_members(rally_id);
      CREATE INDEX IF NOT EXISTS reward_rally_members_fan ON reward_rally_members(fan_id);
      CREATE TABLE IF NOT EXISTS reward_challenges (
        enroll_id TEXT PRIMARY KEY,
        fan_id TEXT NOT NULL,
        code TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        held_cents INTEGER NOT NULL,
        settled_cents INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        refill_at_ms INTEGER,
        photo_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS reward_challenges_fan ON reward_challenges(fan_id);
    `);
  }

  private get db() {
    return this.radar.db;
  }

  // ── fund ────────────────────────────────────────────────────────────────

  totals(): RewardTotals {
    const r = this.db
      .prepare(
        `SELECT
           (SELECT COALESCE(SUM(held_cents), 0) FROM reward_rallies WHERE status = 'held') AS rh,
           (SELECT COALESCE(SUM(settled_cents), 0) FROM reward_rallies) AS rs,
           (SELECT COALESCE(SUM(held_cents), 0) FROM reward_challenges WHERE status = 'held') AS ch,
           (SELECT COALESCE(SUM(settled_cents), 0) FROM reward_challenges) AS cs`,
      )
      .get() as { rh: number; rs: number; ch: number; cs: number };
    const heldCents = Number(r.rh) + Number(r.ch);
    const bonusCents = Number(r.rs);
    const challengeCents = Number(r.cs);
    return {
      capCents: REWARD_CAP_CENTS,
      heldCents,
      challengeCents,
      bonusCents,
      availableCents: REWARD_CAP_CENTS - heldCents - challengeCents - bonusCents,
    };
  }

  /** Release holds whose rally grace window or challenge has run out */
  expire(nowMs: number): void {
    this.radar.transaction(() => this.expireRows(nowMs));
  }

  private expireRows(nowMs: number): void {
    this.db
      .prepare(
        `UPDATE reward_rallies SET status = 'released', held_cents = 0, updated_at_ms = ?
         WHERE status = 'held' AND hold_until_ms <= ?`,
      )
      .run(nowMs, nowMs);
    this.db
      .prepare(`UPDATE reward_challenges SET status = 'released', held_cents = 0 WHERE status = 'held' AND expires_at_ms <= ?`)
      .run(nowMs);
  }

  /** Demo reset: empty the fund's rows (cap returns to €100) */
  reset(): void {
    this.radar.transaction(() => {
      this.db.exec('DELETE FROM reward_rallies; DELETE FROM reward_rally_members; DELETE FROM reward_challenges;');
    });
  }

  // ── Squad Rally group bonus (runs inside the caller's transaction) ─────

  /**
   * Hold €0.50 per distinct member of one observed Squad Rally of 3+.
   * Blank, duplicate, non-observed, non-active, expired or other-rally
   * vouchers are skipped. Returns true when the rally's bonus is (already) held
   * or settled; false when ineligible or the fund cannot cover it.
   */
  reserveRally(vouchers: IssuedVoucher[], nowMs: number): boolean {
    const rallyId = vouchers.find((v) => v?.rallyId)?.rallyId;
    if (!rallyId) return false;
    const existing = this.db.prepare('SELECT status FROM reward_rallies WHERE rally_id = ?').get(rallyId) as
      | { status: Status }
      | undefined;
    if (existing) return existing.status !== 'released';

    const inUse = this.db.prepare('SELECT 1 FROM reward_rally_members WHERE voucher_id = ?');
    const seenFans = new Set<string>();
    const seenVouchers = new Set<string>();
    const roster: Array<{ voucherId: string; fanId: string; expiresAtMs: number }> = [];
    for (const v of vouchers) {
      if (!v || v.rallyId !== rallyId) continue;
      const voucherId = (v.voucherId ?? '').trim();
      const fanId = (v.claimedByDeviceId ?? '').trim();
      const expiresAtMs = Number(v.expiresAtSec) * 1000;
      if (!voucherId || !fanId || seenFans.has(fanId) || seenVouchers.has(voucherId)) continue;
      if (sourceOfVoucher(v) !== 'observed' || v.status !== 'claimed') continue;
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) continue;
      if (inUse.get(voucherId)) continue;
      seenFans.add(fanId);
      seenVouchers.add(voucherId);
      roster.push({ voucherId, fanId, expiresAtMs });
    }
    if (roster.length < RALLY_MIN_MEMBERS) return false;
    const heldCents = roster.length * RALLY_BONUS_CENTS;
    // Holds past their window still count until the store's periodic expire: free them first,
    // so a nearly-empty fund doesn't refuse a bonus that it can actually pay.
    this.expireRows(nowMs);
    if (this.totals().availableCents < heldCents) return false;

    const holdUntil = Math.max(...roster.map((m) => m.expiresAtMs)) + RALLY_GRACE_MS;
    this.db
      .prepare(
        `INSERT INTO reward_rallies (rally_id, status, member_count, held_cents, settled_cents, hold_until_ms, created_at_ms, updated_at_ms)
         VALUES (?, 'held', ?, ?, 0, ?, ?, ?)`,
      )
      .run(rallyId, roster.length, heldCents, holdUntil, nowMs, nowMs);
    const ins = this.db.prepare(
      'INSERT INTO reward_rally_members (voucher_id, rally_id, fan_id, expires_at_ms) VALUES (?, ?, ?, ?)',
    );
    for (const m of roster) ins.run(m.voucherId, rallyId, m.fanId, m.expiresAtMs);
    return true;
  }

  /**
   * A valid observed ledger settlement of one rally pass. Credits €0.50 to
   * every frozen-roster member exactly once when the last member's scan lands.
   * A scan after the pass expired voids the bonus (hold released); an upload
   * after the grace window is ignored. Repeats are no-ops.
   */
  recordRallyScan(voucherId: string, scannedAtMs: number, nowMs: number): void {
    const m = this.db
      .prepare(
        `SELECT m.rally_id, m.expires_at_ms, m.scanned_at_ms, r.status, r.hold_until_ms, r.member_count
         FROM reward_rally_members m JOIN reward_rallies r ON r.rally_id = m.rally_id WHERE m.voucher_id = ?`,
      )
      .get(voucherId ?? '') as
      | { rally_id: string; expires_at_ms: number; scanned_at_ms: number | null; status: Status; hold_until_ms: number; member_count: number }
      | undefined;
    if (!m || m.status !== 'held' || m.scanned_at_ms != null) return;
    const release = () =>
      this.db
        .prepare(`UPDATE reward_rallies SET status = 'released', held_cents = 0, updated_at_ms = ? WHERE rally_id = ? AND status = 'held'`)
        .run(nowMs, m.rally_id);
    // The till already accepted this scan: it allows 30 s past expiry, and an arrival pause can
    // extend the pass by up to MAX_PAUSE_MS after the roster froze expires_at_ms.
    if (nowMs >= m.hold_until_ms || !Number.isFinite(scannedAtMs) || scannedAtMs > m.expires_at_ms + MAX_PAUSE_MS + 30_000) {
      release();
      return;
    }
    this.db.prepare('UPDATE reward_rally_members SET scanned_at_ms = ? WHERE voucher_id = ?').run(scannedAtMs, voucherId);
    const left = this.db
      .prepare('SELECT COUNT(*) AS n FROM reward_rally_members WHERE rally_id = ? AND scanned_at_ms IS NULL')
      .get(m.rally_id) as { n: number };
    if (Number(left.n) > 0) return;
    this.db
      .prepare('UPDATE reward_rally_members SET credited_cents = ? WHERE rally_id = ? AND credited_cents = 0')
      .run(RALLY_BONUS_CENTS, m.rally_id);
    this.db
      .prepare(
        `UPDATE reward_rallies SET status = 'settled', held_cents = 0, settled_cents = ?, updated_at_ms = ?
         WHERE rally_id = ? AND status = 'held'`,
      )
      .run(Number(m.member_count) * RALLY_BONUS_CENTS, nowMs, m.rally_id);
  }

  // ── Two-stop challenge (atomic on its own) ─────────────────────────────

  /** Hold €1 and issue a challenge code. Retries return the fan's open or completed challenge. */
  enroll(fanId: string, nowMs: number): { ok: boolean; error?: string; code?: string; expiresAtMs?: number } {
    const fan = (fanId ?? '').trim();
    if (!fan) return { ok: false, error: 'MISSING_FAN' };
    return this.radar.transaction(() => {
      this.expireRows(nowMs);
      const cur = this.latestChallenge(fan);
      if (cur && cur.status !== 'released') return { ok: true, code: cur.code, expiresAtMs: Number(cur.expires_at_ms) };
      if (this.totals().availableCents < CHALLENGE_CENTS) return { ok: false, error: 'FUND_DEPLETED' };
      // Open challenge holds may take at most half the fund, so a burst of fresh sessions
      // (free to create) can't lock out rally bonuses for the 2 h a hold lasts.
      const open = this.db
        .prepare(`SELECT COALESCE(SUM(held_cents), 0) AS n FROM reward_challenges WHERE status = 'held'`)
        .get() as { n: number };
      if (Number(open.n) + CHALLENGE_CENTS > REWARD_CAP_CENTS / 2) return { ok: false, error: 'FUND_DEPLETED' };
      const code = newCode();
      const expiresAtMs = nowMs + CHALLENGE_TTL_MS;
      this.db
        .prepare(
          `INSERT INTO reward_challenges (enroll_id, fan_id, code, status, held_cents, settled_cents, created_at_ms, expires_at_ms)
           VALUES (?, ?, ?, 'held', ?, 0, ?, ?)`,
        )
        .run(randomBytes(8).toString('hex'), fan, code, CHALLENGE_CENTS, nowMs, expiresAtMs);
      return { ok: true, code, expiresAtMs };
    });
  }

  /** One stamp per station; the second distinct station settles €1 once. Repeats are no-ops. */
  stamp(
    station: Station,
    code: string,
    nowMs: number,
  ): { ok: boolean; error?: string; station?: Station; duplicate?: boolean; completed?: boolean } {
    if (station !== 'refill' && station !== 'photo') return { ok: false, error: 'BAD_STATION' };
    const c = (code ?? '').trim().toUpperCase();
    if (!c) return { ok: false, error: 'MISSING_CODE' };
    return this.radar.transaction(() => {
      this.expireRows(nowMs);
      const row = this.db.prepare('SELECT * FROM reward_challenges WHERE code = ?').get(c) as ChallengeRow | undefined;
      if (!row) return { ok: false, error: 'UNKNOWN_CODE' };
      if (row.status === 'released') return { ok: false, error: 'EXPIRED' };
      const col = station === 'refill' ? 'refill_at_ms' : 'photo_at_ms';
      if (row[col] != null || row.status === 'settled') {
        return { ok: true, station, duplicate: true, completed: row.status === 'settled' };
      }
      this.db.prepare(`UPDATE reward_challenges SET ${col} = ? WHERE enroll_id = ?`).run(nowMs, row.enroll_id);
      const other = station === 'refill' ? row.photo_at_ms : row.refill_at_ms;
      if (other == null) return { ok: true, station, duplicate: false, completed: false };
      this.db
        .prepare(
          `UPDATE reward_challenges SET status = 'settled', held_cents = 0, settled_cents = ? WHERE enroll_id = ? AND status = 'held'`,
        )
        .run(CHALLENGE_CENTS, row.enroll_id);
      return { ok: true, station, duplicate: false, completed: true };
    });
  }

  private latestChallenge(fanId: string): ChallengeRow | undefined {
    return this.db
      .prepare('SELECT * FROM reward_challenges WHERE fan_id = ? ORDER BY created_at_ms DESC, rowid DESC LIMIT 1')
      .get(fanId) as ChallengeRow | undefined;
  }

  // ── personal view (read-only, this fan's rows only) ────────────────────

  view(fanId: string, nowMs: number): RewardView {
    const fan = (fanId ?? '').trim();
    if (!fan) return { challenge: null, challengeCents: 0, bonusCents: 0, pendingBonusCents: 0 };
    const cur = this.latestChallenge(fan);
    const live = cur && (cur.status === 'settled' || (cur.status === 'held' && Number(cur.expires_at_ms) > nowMs));
    const sums = this.db
      .prepare(
        `SELECT
           (SELECT COALESCE(SUM(settled_cents), 0) FROM reward_challenges WHERE fan_id = ?) AS ch,
           (SELECT COALESCE(SUM(credited_cents), 0) FROM reward_rally_members WHERE fan_id = ?) AS bonus,
           (SELECT COUNT(*) FROM reward_rally_members m JOIN reward_rallies r ON r.rally_id = m.rally_id
              WHERE m.fan_id = ? AND r.status = 'held' AND r.hold_until_ms > ?) AS pending`,
      )
      .get(fan, fan, fan, nowMs) as { ch: number; bonus: number; pending: number };
    return {
      challenge: live && cur
        ? {
            code: cur.code,
            expiresAtMs: Number(cur.expires_at_ms),
            refill: cur.refill_at_ms != null,
            photo: cur.photo_at_ms != null,
            completed: cur.status === 'settled',
          }
        : null,
      challengeCents: Number(sums.ch),
      bonusCents: Number(sums.bonus),
      pendingBonusCents: Number(sums.pending) * RALLY_BONUS_CENTS,
    };
  }
}
