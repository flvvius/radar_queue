/**
 * Plan-schema reservation ledger (IMPLEMENTATION_PLAN.md "Reservation schema").
 * The store calls these inside its own BEGIN IMMEDIATE transaction
 * (RadarDb.transaction), so slots, budget and effects commit with the claim.
 *
 * Effect keys (read by server/reports.ts): hold:<voucherId>, redeem:<voucherId>,
 * release:<voucherId>, conflict:<voucherId> (0/0). Simulated passes prefix
 * `sim:`, staff tests `test:`. Rally bonuses live in server/reward-fund.ts.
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

export type SlotConflict = 'capacity' | 'paused';

export class LedgerConflict extends Error {
  constructor(readonly reason: SlotConflict | 'budget') {
    super(reason);
  }
}

/** sim: / test: prefix per event source */
export function effectPrefix(source: string): string {
  return source === 'simulation' ? 'sim:' : source === 'staff-demo' ? 'test:' : '';
}

type Row = Record<string, unknown>;

export class PlanLedger {
  readonly runId = DEFAULT_RUN_ID;

  constructor(readonly db: DatabaseSync) {
    // server/rewards.ts creates budgets + ledger with IF NOT EXISTS too
    db.exec(LEDGER_DDL.replace(/CREATE TABLE /g, 'CREATE TABLE IF NOT EXISTS '));
  }

  private run(sql: string, ...args: Array<string | number | null>): number {
    return Number(this.db.prepare(sql).run(...args).changes);
  }

  ensureBudget(campaignId: string, capCents: number): void {
    this.run('INSERT OR IGNORE INTO budgets (run_id, campaign_id, cap_cents) VALUES (?, ?, ?)', this.runId, campaignId, capCents);
  }

  hasBudget(campaignId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM budgets WHERE run_id = ? AND campaign_id = ?').get(this.runId, campaignId);
  }

  /** Capacity never drops below what is allocated; a slot over its new capacity stops accepting */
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

  /** Conditional slot update (plan SQL); exactly one row or a LedgerConflict */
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

  /** Give places back (expiry); never below zero */
  free(venueId: string, minuteUtc: number, n: number): void {
    this.run(
      'UPDATE arrival_slots SET allocated = MAX(0, allocated - ?) WHERE run_id = ? AND venue_id = ? AND minute_utc = ?',
      n,
      this.runId,
      venueId,
      minuteUtc,
    );
  }

  /**
   * One ledger effect + the matching budget change, exactly once per key.
   * A hold that would pass the cap throws LedgerConflict('budget').
   * Campaigns without a budget row (staff demo tokens) are skipped.
   */
  effect(campaignId: string, effectKey: string, heldDelta: number, spentDelta: number, nowMs: number): boolean {
    if (!this.hasBudget(campaignId)) return false;
    const inserted =
      this.run(
        'INSERT OR IGNORE INTO ledger (run_id, campaign_id, effect_key, held_delta, spent_delta, recorded_ms) VALUES (?, ?, ?, ?, ?, ?)',
        this.runId,
        campaignId,
        effectKey,
        heldDelta,
        spentDelta,
        nowMs,
      ) === 1;
    if (!inserted || (heldDelta === 0 && spentDelta === 0)) return inserted;
    const ok = this.run(
      `UPDATE budgets SET held_cents = held_cents + ?, spent_cents = spent_cents + ?
       WHERE run_id = ? AND campaign_id = ? AND held_cents + ? >= 0 AND held_cents + spent_cents + ? + ? <= cap_cents`,
      heldDelta,
      spentDelta,
      this.runId,
      campaignId,
      heldDelta,
      heldDelta,
      spentDelta,
    );
    if (ok !== 1) throw new LedgerConflict('budget');
    return true;
  }

  /** Rebuild cached budget balances from the ledger effects (restart / drift repair) */
  rebuildBalances(): void {
    this.run(
      `UPDATE budgets SET
         held_cents = (SELECT COALESCE(SUM(held_delta), 0) FROM ledger l WHERE l.run_id = budgets.run_id AND l.campaign_id = budgets.campaign_id),
         spent_cents = (SELECT COALESCE(SUM(spent_delta), 0) FROM ledger l WHERE l.run_id = budgets.run_id AND l.campaign_id = budgets.campaign_id)
       WHERE run_id = ? AND EXISTS (SELECT 1 FROM ledger l WHERE l.run_id = budgets.run_id AND l.campaign_id = budgets.campaign_id)`,
      this.runId,
    );
  }

  budget(campaignId: string): { cap_cents: number; held_cents: number; spent_cents: number } | null {
    const r = this.db
      .prepare('SELECT cap_cents, held_cents, spent_cents FROM budgets WHERE run_id = ? AND campaign_id = ?')
      .get(this.runId, campaignId) as Row | undefined;
    return r ? { cap_cents: Number(r.cap_cents), held_cents: Number(r.held_cents), spent_cents: Number(r.spent_cents) } : null;
  }

  /** Demo reset: drop the given campaigns' reservations; other modules' campaigns stay */
  resetCampaigns(campaignIds: string[]): void {
    for (const id of campaignIds) {
      this.run('DELETE FROM ledger WHERE run_id = ? AND campaign_id = ?', this.runId, id);
      this.run('DELETE FROM budgets WHERE run_id = ? AND campaign_id = ?', this.runId, id);
    }
    this.run('DELETE FROM arrival_slots WHERE run_id = ?', this.runId);
  }
}
