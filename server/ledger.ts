/**
 * Durable reservation ledger (IMPLEMENTATION_PLAN.md "Reservation schema",
 * "Claims and settlement"). Shared budget + arrival capacity in integer cents,
 * one BEGIN IMMEDIATE transaction per claim / settlement, balances rebuilt
 * from ledger effects after a restart.
 *
 * Effect keys (read by server/reports.ts): hold:<tokenId|rallyId>,
 * redeem:<tokenId>, bonus:<rallyId>, release:<tokenId|rallyId>,
 * pending:<tokenId> and conflict:<eventId> (0/0). Simulated passes prefix
 * `sim:`, staff tests `test:`.
 */
import type { DatabaseSync } from 'node:sqlite';

export const DEFAULT_RUN_ID = 'live';

/** Verbatim from the plan's "Reservation schema" */
export const LEDGER_DDL = `
CREATE TABLE budgets (
  run_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  cap_cents INTEGER NOT NULL CHECK (cap_cents >= 0),
  held_cents INTEGER NOT NULL DEFAULT 0 CHECK (held_cents >= 0),
  spent_cents INTEGER NOT NULL DEFAULT 0 CHECK (spent_cents >= 0),
  PRIMARY KEY (run_id, campaign_id),
  CHECK (held_cents + spent_cents <= cap_cents)
) STRICT;

CREATE TABLE arrival_slots (
  run_id TEXT NOT NULL,
  venue_id TEXT NOT NULL,
  minute_utc INTEGER NOT NULL,
  capacity INTEGER NOT NULL CHECK (capacity >= 0),
  allocated INTEGER NOT NULL DEFAULT 0 CHECK (allocated >= 0),
  accepting INTEGER NOT NULL CHECK (accepting IN (0, 1)),
  PRIMARY KEY (run_id, venue_id, minute_utc),
  CHECK (allocated <= capacity)
) STRICT;

CREATE TABLE ledger (
  run_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  effect_key TEXT NOT NULL,
  held_delta INTEGER NOT NULL,
  spent_delta INTEGER NOT NULL,
  recorded_ms INTEGER NOT NULL,
  PRIMARY KEY (run_id, campaign_id, effect_key),
  FOREIGN KEY (run_id, campaign_id)
    REFERENCES budgets(run_id, campaign_id)
) STRICT;
`;

/** Core's own tables next to the shared ledger */
const CORE_DDL = `
CREATE TABLE IF NOT EXISTS requests (
  actor TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  recorded_ms INTEGER NOT NULL,
  PRIMARY KEY (actor, idem_key)
) STRICT;
CREATE TABLE IF NOT EXISTS passes (
  token_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  venue_id TEXT NOT NULL,
  minute_utc INTEGER NOT NULL,
  rally_id TEXT,
  rally_size INTEGER NOT NULL DEFAULT 1,
  subject_id TEXT NOT NULL,
  sponsor TEXT NOT NULL,
  base_cents INTEGER NOT NULL CHECK (base_cents >= 0),
  bonus_cents INTEGER NOT NULL DEFAULT 0 CHECK (bonus_cents >= 0),
  state TEXT NOT NULL CHECK (state IN ('held', 'spent', 'released')),
  source TEXT NOT NULL,
  issued_ms INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS passes_due ON passes(run_id, state, expires_ms);
CREATE INDEX IF NOT EXISTS passes_rally ON passes(rally_id);
CREATE TABLE IF NOT EXISTS venue_pauses (
  venue_id TEXT PRIMARY KEY,
  op_status TEXT NOT NULL,
  staff_override TEXT NOT NULL,
  updated_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS scan_events (
  scanner_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  token_id TEXT,
  status TEXT NOT NULL,
  reason TEXT,
  recorded_ms INTEGER NOT NULL,
  PRIMARY KEY (scanner_id, event_id)
) STRICT;
`;

export type ClaimConflict = 'capacity' | 'budget' | 'paused' | 'roster_changed' | 'stale_plan';

export class LedgerConflict extends Error {
  constructor(readonly reason: ClaimConflict) {
    super(reason);
  }
}

export type PassSource = 'observed' | 'simulation' | 'staff-demo';

export interface PassRow {
  tokenId: string;
  campaignId: string;
  venueId: string;
  minuteUtc: number;
  rallyId: string | null;
  rallySize: number;
  subjectId: string;
  sponsor: string;
  baseCents: number;
  bonusCents: number;
  source: PassSource;
  issuedMs: number;
  expiresMs: number;
}

export interface BudgetRow {
  campaign_id: string;
  cap_cents: number;
  held_cents: number;
  spent_cents: number;
}

/** sim: / test: prefix per pass source */
export function effectPrefix(source: string): string {
  return source === 'simulation' ? 'sim:' : source === 'staff-demo' ? 'test:' : '';
}

type Row = Record<string, unknown>;

export class Ledger {
  readonly runId = DEFAULT_RUN_ID;

  constructor(readonly db: DatabaseSync) {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    // the shared DDL may already exist (server/rewards.ts creates budgets + ledger)
    db.exec(LEDGER_DDL.replace(/CREATE TABLE /g, 'CREATE TABLE IF NOT EXISTS '));
    db.exec(CORE_DDL);
  }

  /** BEGIN IMMEDIATE ... COMMIT; any throw rolls back (nested calls use a savepoint) */
  tx<T>(fn: () => T): T {
    const nested = this.db.isTransaction;
    this.db.exec(nested ? 'SAVEPOINT core_tx' : 'BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec(nested ? 'RELEASE core_tx' : 'COMMIT');
      return out;
    } catch (e) {
      this.db.exec(nested ? 'ROLLBACK TO core_tx; RELEASE core_tx' : 'ROLLBACK');
      throw e;
    }
  }

  private run(sql: string, ...args: Array<string | number | null>): number {
    return Number(this.db.prepare(sql).run(...args).changes);
  }

  ensureBudget(campaignId: string, capCents: number): void {
    this.run('INSERT OR IGNORE INTO budgets (run_id, campaign_id, cap_cents) VALUES (?, ?, ?)', this.runId, campaignId, capCents);
  }

  /** Capacity never drops below what is already allocated; such a slot stops accepting */
  syncSlot(venueId: string, minuteUtc: number, capacity: number, accepting: boolean): void {
    this.run(
      `INSERT INTO arrival_slots (run_id, venue_id, minute_utc, capacity, allocated, accepting) VALUES (?, ?, ?, ?, 0, ?)
       ON CONFLICT (run_id, venue_id, minute_utc) DO UPDATE SET
         accepting = CASE WHEN excluded.capacity < allocated THEN 0 ELSE excluded.accepting END,
         capacity = MAX(excluded.capacity, allocated)`,
      this.runId,
      venueId,
      minuteUtc,
      Math.max(0, capacity),
      accepting ? 1 : 0,
    );
  }

  setVenueAccepting(venueId: string, accepting: boolean): void {
    this.run(
      'UPDATE arrival_slots SET accepting = ? WHERE run_id = ? AND venue_id = ? AND (? = 0 OR allocated < capacity)',
      accepting ? 1 : 0,
      this.runId,
      venueId,
      accepting ? 1 : 0,
    );
  }

  /** Conditional slot update; exactly one row or a conflict */
  allocate(venueId: string, minuteUtc: number, n: number): void {
    const ok = this.run(
      `UPDATE arrival_slots SET allocated = allocated + ?
       WHERE run_id = ? AND venue_id = ? AND minute_utc = ? AND accepting = 1 AND ? > 0 AND allocated + ? <= capacity`,
      n,
      this.runId,
      venueId,
      minuteUtc,
      n,
      n,
    );
    if (ok === 1) return;
    const slot = this.db
      .prepare('SELECT accepting FROM arrival_slots WHERE run_id = ? AND venue_id = ? AND minute_utc = ?')
      .get(this.runId, venueId, minuteUtc) as Row | undefined;
    throw new LedgerConflict(slot && Number(slot.accepting) === 0 ? 'paused' : 'capacity');
  }

  /** Conditional budget hold + its ledger effect */
  hold(campaignId: string, cents: number, effectKey: string, nowMs: number): void {
    const ok = this.run(
      `UPDATE budgets SET held_cents = held_cents + ?
       WHERE run_id = ? AND campaign_id = ? AND ? >= 0 AND held_cents + spent_cents + ? <= cap_cents`,
      cents,
      this.runId,
      campaignId,
      cents,
      cents,
    );
    if (ok !== 1) throw new LedgerConflict('budget');
    this.effect(campaignId, effectKey, cents, 0, nowMs);
  }

  /** Insert one ledger effect; false when the key already exists (exactly-once) */
  effect(campaignId: string, effectKey: string, heldDelta: number, spentDelta: number, nowMs: number): boolean {
    return (
      this.run(
        'INSERT OR IGNORE INTO ledger (run_id, campaign_id, effect_key, held_delta, spent_delta, recorded_ms) VALUES (?, ?, ?, ?, ?, ?)',
        this.runId,
        campaignId,
        effectKey,
        heldDelta,
        spentDelta,
        nowMs,
      ) === 1
    );
  }

  private move(campaignId: string, heldDelta: number, spentDelta: number): void {
    const ok = this.run(
      `UPDATE budgets SET held_cents = held_cents + ?, spent_cents = spent_cents + ?
       WHERE run_id = ? AND campaign_id = ? AND held_cents + ? >= 0`,
      heldDelta,
      spentDelta,
      this.runId,
      campaignId,
      heldDelta,
    );
    if (ok !== 1) throw new Error('LEDGER_DRIFT');
  }

  insertPass(p: PassRow): void {
    this.run(
      `INSERT INTO passes (token_id, run_id, campaign_id, venue_id, minute_utc, rally_id, rally_size, subject_id, sponsor,
         base_cents, bonus_cents, state, source, issued_ms, expires_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'held', ?, ?, ?)`,
      p.tokenId,
      this.runId,
      p.campaignId,
      p.venueId,
      p.minuteUtc,
      p.rallyId,
      p.rallySize,
      p.subjectId,
      p.sponsor,
      p.baseCents,
      p.bonusCents,
      p.source,
      p.issuedMs,
      p.expiresMs,
    );
  }

  passState(tokenId: string): 'held' | 'spent' | 'released' | null {
    const r = this.db.prepare('SELECT state FROM passes WHERE token_id = ?').get(tokenId) as Row | undefined;
    return r ? (String(r.state) as 'held' | 'spent' | 'released') : null;
  }

  /**
   * Valid distinct scan: move the pass base from held to spent exactly once,
   * then settle the group bonus once when the frozen roster (>= 3) is complete.
   * Returns the cents settled (0 when nothing moved).
   */
  settle(tokenId: string, nowMs: number): number {
    const p = this.db
      .prepare('SELECT campaign_id, rally_id, rally_size, base_cents, source FROM passes WHERE token_id = ? AND state = ?')
      .get(tokenId, 'held') as Row | undefined;
    if (!p) return 0;
    const campaignId = String(p.campaign_id);
    const pre = effectPrefix(String(p.source));
    const base = Number(p.base_cents);
    this.run("UPDATE passes SET state = 'spent' WHERE token_id = ? AND state = 'held'", tokenId);
    let moved = 0;
    if (this.effect(campaignId, `${pre}redeem:${tokenId}`, -base, base, nowMs)) {
      this.move(campaignId, -base, base);
      moved += base;
    }
    const rallyId = p.rally_id == null ? null : String(p.rally_id);
    const size = Number(p.rally_size);
    if (rallyId && size >= 3) {
      const r = this.db
        .prepare("SELECT COUNT(*) AS n, SUM(bonus_cents) AS bonus FROM passes WHERE rally_id = ? AND state = 'spent'")
        .get(rallyId) as Row;
      const bonus = Number(r.bonus ?? 0);
      if (Number(r.n) === size && bonus > 0 && this.effect(campaignId, `${pre}bonus:${rallyId}`, -bonus, bonus, nowMs)) {
        this.move(campaignId, -bonus, bonus);
        moved += bonus;
      }
    }
    return moved;
  }

  /**
   * Reconciliation close for passes whose window + grace ended before `cutoffMs`:
   * release unused base and the unearned bonus of any rally that can no longer complete.
   */
  releaseDue(cutoffMs: number, nowMs: number): string[] {
    const due = this.db
      .prepare("SELECT token_id, campaign_id, rally_id, base_cents, source FROM passes WHERE run_id = ? AND state = 'held' AND expires_ms < ?")
      .all(this.runId, cutoffMs) as Row[];
    if (!due.length) return [];
    return this.tx(() => {
      const released: string[] = [];
      for (const p of due) {
        const tokenId = String(p.token_id);
        const campaignId = String(p.campaign_id);
        const pre = effectPrefix(String(p.source));
        const base = Number(p.base_cents);
        this.run("UPDATE passes SET state = 'released' WHERE token_id = ? AND state = 'held'", tokenId);
        if (this.effect(campaignId, `${pre}release:${tokenId}`, -base, 0, nowMs)) this.move(campaignId, -base, 0);
        released.push(tokenId);
        const rallyId = p.rally_id == null ? null : String(p.rally_id);
        if (rallyId) {
          const r = this.db.prepare('SELECT SUM(bonus_cents) AS bonus FROM passes WHERE rally_id = ?').get(rallyId) as Row;
          const bonus = Number(r.bonus ?? 0);
          if (bonus > 0 && this.effect(campaignId, `${pre}release:${rallyId}`, -bonus, 0, nowMs)) this.move(campaignId, -bonus, 0);
        }
      }
      return released;
    });
  }

  /** Rebuild cached budget balances from the ledger effects; returns campaigns that drifted */
  rebuildBalances(): string[] {
    const sums = this.db
      .prepare(
        `SELECT b.campaign_id AS campaign_id, b.held_cents AS held, b.spent_cents AS spent,
           COALESCE(SUM(l.held_delta), 0) AS lh, COALESCE(SUM(l.spent_delta), 0) AS ls
         FROM budgets b LEFT JOIN ledger l ON l.run_id = b.run_id AND l.campaign_id = b.campaign_id
         WHERE b.run_id = ? GROUP BY b.campaign_id`,
      )
      .all(this.runId) as Row[];
    const drift: string[] = [];
    for (const s of sums) {
      if (Number(s.held) === Number(s.lh) && Number(s.spent) === Number(s.ls)) continue;
      drift.push(String(s.campaign_id));
      this.run(
        'UPDATE budgets SET held_cents = ?, spent_cents = ? WHERE run_id = ? AND campaign_id = ?',
        Number(s.lh),
        Number(s.ls),
        this.runId,
        String(s.campaign_id),
      );
    }
    return drift;
  }

  budget(campaignId: string): BudgetRow | null {
    const r = this.db
      .prepare('SELECT campaign_id, cap_cents, held_cents, spent_cents FROM budgets WHERE run_id = ? AND campaign_id = ?')
      .get(this.runId, campaignId) as Row | undefined;
    return r
      ? { campaign_id: String(r.campaign_id), cap_cents: Number(r.cap_cents), held_cents: Number(r.held_cents), spent_cents: Number(r.spent_cents) }
      : null;
  }

  /** Settled cents per sponsor (base + bonus), for the sponsor auction balance */
  spentBySponsor(): Record<string, number> {
    const out: Record<string, number> = {};
    const rows = this.db
      .prepare("SELECT sponsor, SUM(base_cents) AS c FROM passes WHERE run_id = ? AND state = 'spent' AND source != 'staff-demo' GROUP BY sponsor")
      .all(this.runId) as Row[];
    for (const r of rows) out[String(r.sponsor)] = Number(r.c);
    return out;
  }

  /** Per campaign + venue: passes held (claimed or expired pending) and spent */
  passCounts(campaignId: string): Map<string, { held: number; spent: number }> {
    const rows = this.db
      .prepare('SELECT venue_id, state, COUNT(*) AS n FROM passes WHERE run_id = ? AND campaign_id = ? GROUP BY venue_id, state')
      .all(this.runId, campaignId) as Row[];
    const m = new Map<string, { held: number; spent: number }>();
    for (const r of rows) {
      const e = m.get(String(r.venue_id)) ?? { held: 0, spent: 0 };
      if (r.state === 'held') e.held += Number(r.n);
      if (r.state === 'spent') e.spent += Number(r.n);
      m.set(String(r.venue_id), e);
    }
    return m;
  }

  slotAllocated(campaignVenues: Array<{ venueId: string; minuteUtc: number }>): number {
    let n = 0;
    for (const s of campaignVenues) {
      const r = this.db
        .prepare('SELECT allocated FROM arrival_slots WHERE run_id = ? AND venue_id = ? AND minute_utc = ?')
        .get(this.runId, s.venueId, s.minuteUtc) as Row | undefined;
      n += Number(r?.allocated ?? 0);
    }
    return n;
  }

  // ---------------- idempotency ----------------

  findRequest(actor: string, key: string): { hash: string; result: string } | null {
    const r = this.db.prepare('SELECT request_hash, result_json FROM requests WHERE actor = ? AND idem_key = ?').get(actor, key) as Row | undefined;
    return r ? { hash: String(r.request_hash), result: String(r.result_json) } : null;
  }

  saveRequest(actor: string, key: string, hash: string, result: unknown, nowMs: number): void {
    this.run(
      'INSERT INTO requests (actor, idem_key, request_hash, result_json, recorded_ms) VALUES (?, ?, ?, ?, ?)',
      actor,
      key,
      hash,
      JSON.stringify(result),
      nowMs,
    );
  }

  // ---------------- scan events ----------------

  findScan(scannerId: string, eventId: string): { tokenId: string | null; status: string; reason: string | null } | null {
    const r = this.db.prepare('SELECT token_id, status, reason FROM scan_events WHERE scanner_id = ? AND event_id = ?').get(scannerId, eventId) as
      | Row
      | undefined;
    return r ? { tokenId: r.token_id == null ? null : String(r.token_id), status: String(r.status), reason: r.reason == null ? null : String(r.reason) } : null;
  }

  recordScan(scannerId: string, eventId: string, tokenId: string | null, status: string, reason: string | null, nowMs: number): void {
    this.run(
      'INSERT OR IGNORE INTO scan_events (scanner_id, event_id, token_id, status, reason, recorded_ms) VALUES (?, ?, ?, ?, ?, ?)',
      scannerId,
      eventId,
      tokenId,
      status,
      reason,
      nowMs,
    );
  }

  // ---------------- venue pauses ----------------

  savePause(venueId: string, opStatus: string, staffOverride: string, nowMs: number): void {
    if (opStatus === 'open' && staffOverride === 'none') {
      this.run('DELETE FROM venue_pauses WHERE venue_id = ?', venueId);
      return;
    }
    this.run(
      `INSERT INTO venue_pauses (venue_id, op_status, staff_override, updated_ms) VALUES (?, ?, ?, ?)
       ON CONFLICT (venue_id) DO UPDATE SET op_status = excluded.op_status, staff_override = excluded.staff_override, updated_ms = excluded.updated_ms`,
      venueId,
      opStatus,
      staffOverride,
      nowMs,
    );
  }

  pauses(): Array<{ venueId: string; opStatus: string; staffOverride: string }> {
    return (this.db.prepare('SELECT venue_id, op_status, staff_override FROM venue_pauses').all() as Row[]).map((r) => ({
      venueId: String(r.venue_id),
      opStatus: String(r.op_status),
      staffOverride: String(r.staff_override),
    }));
  }

  /** Demo reset: drop this run's pass reservations (the demo conductor's reset_calm); other modules' campaigns stay */
  resetRun(): void {
    this.tx(() => {
      const ids = (this.db.prepare('SELECT DISTINCT campaign_id FROM passes WHERE run_id = ?').all(this.runId) as Row[]).map((r) => String(r.campaign_id));
      for (const id of ids) {
        this.run('DELETE FROM ledger WHERE run_id = ? AND campaign_id = ?', this.runId, id);
        this.run('DELETE FROM budgets WHERE run_id = ? AND campaign_id = ?', this.runId, id);
      }
      this.run('DELETE FROM passes WHERE run_id = ?', this.runId);
      this.run('DELETE FROM arrival_slots WHERE run_id = ?', this.runId);
      this.run('DELETE FROM requests');
      this.run('DELETE FROM scan_events');
      this.run('DELETE FROM venue_pauses');
    });
  }
}
