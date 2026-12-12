/**
 * Sponsored two-stop challenges on the shared budget ledger.
 *
 * Enroll holds the reward (€1) against the campaign budget. Each required
 * station (refill, photo booth) stamps once through its own authorized scanner
 * session. The final distinct stamp settles the hold exactly once. Social
 * check-ins never earn. Every balance change writes its ledger effect in the
 * same transaction (IMPLEMENTATION_PLAN.md "Reservation schema", "Reporting").
 */
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, FastifyRequest } from 'fastify';

export const CHALLENGE_REWARD_CENTS = 100;
/** Station ids a scanner session must be provisioned for (session.venueId). */
export const CHALLENGE_STATIONS = ['refill', 'photo-booth'] as const;
export type ChallengeStation = (typeof CHALLENGE_STATIONS)[number];
export const DEFAULT_RUN_ID = 'live';

export interface Session {
  role: 'fan' | 'operator' | 'scanner' | 'sponsor';
  subjectId: string;
  venueId?: string;
}

export interface RewardsDeps {
  db: DatabaseSync;
  now: () => number;
  getSession: (req: FastifyRequest) => Session | null;
}

// Shared with server/ledger.ts (core): byte-identical apart from IF NOT EXISTS.
const LEDGER_DDL = `
CREATE TABLE IF NOT EXISTS budgets (
  run_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  cap_cents INTEGER NOT NULL CHECK (cap_cents >= 0),
  held_cents INTEGER NOT NULL DEFAULT 0 CHECK (held_cents >= 0),
  spent_cents INTEGER NOT NULL DEFAULT 0 CHECK (spent_cents >= 0),
  PRIMARY KEY (run_id, campaign_id),
  CHECK (held_cents + spent_cents <= cap_cents)
) STRICT;

CREATE TABLE IF NOT EXISTS ledger (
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

const REWARDS_DDL = `
CREATE TABLE IF NOT EXISTS enrollments (
  enrollment_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'settled', 'released')),
  held_cents INTEGER NOT NULL,
  created_ms INTEGER NOT NULL,
  UNIQUE (run_id, campaign_id, subject_id)
) STRICT;

CREATE TABLE IF NOT EXISTS stamps (
  enrollment_id TEXT NOT NULL REFERENCES enrollments(enrollment_id),
  station_id TEXT NOT NULL,
  scanner_id TEXT NOT NULL,
  event_id TEXT,
  stamped_ms INTEGER NOT NULL,
  late INTEGER NOT NULL DEFAULT 0 CHECK (late IN (0, 1)),
  PRIMARY KEY (enrollment_id, station_id)
) STRICT;

CREATE TABLE IF NOT EXISTS reward_entries (
  enrollment_id TEXT PRIMARY KEY REFERENCES enrollments(enrollment_id),
  run_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  effect_key TEXT NOT NULL,
  settled_ms INTEGER NOT NULL
) STRICT;
`;

export function ensureLedgerSchema(db: DatabaseSync): void {
  db.exec(LEDGER_DDL);
}

export function ensureRewardsSchema(db: DatabaseSync): void {
  ensureLedgerSchema(db);
  db.exec(REWARDS_DDL);
}

/** Run fn inside BEGIN IMMEDIATE (or a savepoint when already in a transaction). */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT rewards_tx' : 'BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec(nested ? 'RELEASE rewards_tx' : 'COMMIT');
    return out;
  } catch (e) {
    db.exec(nested ? 'ROLLBACK TO rewards_tx; RELEASE rewards_tx' : 'ROLLBACK');
    throw e;
  }
}

/** Demo/test seeding: create a campaign budget if it does not exist yet. */
export function ensureBudget(db: DatabaseSync, runId: string, campaignId: string, capCents: number): void {
  ensureRewardsSchema(db);
  db.prepare('INSERT OR IGNORE INTO budgets (run_id, campaign_id, cap_cents) VALUES (?, ?, ?)').run(runId, campaignId, capCents);
}

export type RewardsError = 'unknown_campaign' | 'budget' | 'unknown_enrollment' | 'not_station' | 'not_eligible';

export interface Progress {
  enrollmentId: string;
  campaignId: string;
  status: 'active' | 'settled' | 'released';
  heldCents: number;
  creditedCents: number;
  stations: { stationId: string; stamped: boolean }[];
}

export type EnrollResult = { ok: true; created: boolean; progress: Progress } | { ok: false; error: RewardsError };
export type StampOutcome = 'credited' | 'duplicate' | 'settled' | 'late';
export type StampResult = { ok: true; outcome: StampOutcome; progress: Progress } | { ok: false; error: RewardsError };

interface EnrollmentRow {
  enrollment_id: string;
  run_id: string;
  campaign_id: string;
  status: 'active' | 'settled' | 'released';
  held_cents: number;
}

function progressOf(db: DatabaseSync, e: EnrollmentRow): Progress {
  const stamped = new Set(
    (db.prepare('SELECT station_id FROM stamps WHERE enrollment_id = ?').all(e.enrollment_id) as { station_id: string }[]).map(
      (r) => r.station_id,
    ),
  );
  const credit = db.prepare('SELECT amount_cents FROM reward_entries WHERE enrollment_id = ?').get(e.enrollment_id) as
    | { amount_cents: number }
    | undefined;
  return {
    enrollmentId: e.enrollment_id,
    campaignId: e.campaign_id,
    status: e.status,
    heldCents: e.status === 'active' ? e.held_cents : 0,
    creditedCents: credit?.amount_cents ?? 0,
    stations: CHALLENGE_STATIONS.map((stationId) => ({ stationId, stamped: stamped.has(stationId) })),
  };
}

function writeEffect(db: DatabaseSync, runId: string, campaignId: string, key: string, held: number, spent: number, nowMs: number) {
  const r = db
    .prepare(
      'INSERT INTO ledger (run_id, campaign_id, effect_key, held_delta, spent_delta, recorded_ms) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(runId, campaignId, key, held, spent, nowMs);
  if (Number(r.changes) !== 1) throw new Error(`ledger effect not written: ${key}`);
}

/** Enroll a subject (fan party) once per campaign, holding the reward against the budget. */
export function enroll(
  db: DatabaseSync,
  input: { runId: string; campaignId: string; subjectId: string; nowMs: number },
): EnrollResult {
  const { runId, campaignId, subjectId, nowMs } = input;
  return tx(db, () => {
    const existing = db
      .prepare('SELECT * FROM enrollments WHERE run_id = ? AND campaign_id = ? AND subject_id = ?')
      .get(runId, campaignId, subjectId) as EnrollmentRow | undefined;
    if (existing) return { ok: true as const, created: false, progress: progressOf(db, existing) };
    const budget = db.prepare('SELECT 1 FROM budgets WHERE run_id = ? AND campaign_id = ?').get(runId, campaignId);
    if (!budget) return { ok: false as const, error: 'unknown_campaign' as const };
    const held = db
      .prepare(
        `UPDATE budgets SET held_cents = held_cents + :hold
         WHERE run_id = :run AND campaign_id = :campaign
           AND :hold >= 0 AND held_cents + spent_cents + :hold <= cap_cents`,
      )
      .run({ hold: CHALLENGE_REWARD_CENTS, run: runId, campaign: campaignId });
    if (Number(held.changes) !== 1) return { ok: false as const, error: 'budget' as const };
    const enrollmentId = `enr_${randomBytes(9).toString('base64url')}`;
    db.prepare(
      `INSERT INTO enrollments (enrollment_id, run_id, campaign_id, subject_id, status, held_cents, created_ms)
       VALUES (?, ?, ?, ?, 'active', ?, ?)`,
    ).run(enrollmentId, runId, campaignId, subjectId, CHALLENGE_REWARD_CENTS, nowMs);
    writeEffect(db, runId, campaignId, `challenge:${enrollmentId}`, CHALLENGE_REWARD_CENTS, 0, nowMs);
    const row = db.prepare('SELECT * FROM enrollments WHERE enrollment_id = ?').get(enrollmentId) as unknown as EnrollmentRow;
    return { ok: true as const, created: true, progress: progressOf(db, row) };
  });
}

/**
 * Record one station stamp. Only an authorized station-scanner session may call
 * this; the station is the scanner's provisioned venue, never a request field.
 * A repeat from the same station is a no-op. The final distinct stamp settles once.
 */
export function stamp(
  db: DatabaseSync,
  input: { session: Session | null; enrollmentId: string; eventId?: string; source?: string; nowMs: number },
): StampResult {
  const { session, enrollmentId, eventId, source, nowMs } = input;
  // Social check-ins and anything that is not a provisioned station scanner never earn.
  if (source !== undefined && source !== 'scanner') return { ok: false, error: 'not_eligible' };
  if (!session || session.role !== 'scanner') return { ok: false, error: 'not_station' };
  const stationId = session.venueId as ChallengeStation | undefined;
  if (!stationId || !CHALLENGE_STATIONS.includes(stationId)) return { ok: false, error: 'not_station' };

  return tx(db, () => {
    const e = db.prepare('SELECT * FROM enrollments WHERE enrollment_id = ?').get(enrollmentId) as EnrollmentRow | undefined;
    if (!e) return { ok: false as const, error: 'unknown_enrollment' as const };
    const late = e.status === 'released' ? 1 : 0;
    const ins = db
      .prepare(
        `INSERT OR IGNORE INTO stamps (enrollment_id, station_id, scanner_id, event_id, stamped_ms, late)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(enrollmentId, stationId, session.subjectId, eventId ?? null, nowMs, late);
    if (Number(ins.changes) === 0) return { ok: true as const, outcome: 'duplicate' as const, progress: progressOf(db, e) };
    // Hold already released at reconciliation: keep the evidence, pay nothing.
    if (late) return { ok: true as const, outcome: 'late' as const, progress: progressOf(db, e) };

    const { n } = db.prepare('SELECT COUNT(DISTINCT station_id) AS n FROM stamps WHERE enrollment_id = ?').get(enrollmentId) as {
      n: number;
    };
    if (n < CHALLENGE_STATIONS.length || e.status !== 'active') {
      return { ok: true as const, outcome: 'credited' as const, progress: progressOf(db, e) };
    }
    const amount = e.held_cents;
    const moved = db
      .prepare(
        `UPDATE budgets SET held_cents = held_cents - :amt, spent_cents = spent_cents + :amt
         WHERE run_id = :run AND campaign_id = :campaign AND held_cents >= :amt`,
      )
      .run({ amt: amount, run: e.run_id, campaign: e.campaign_id });
    if (Number(moved.changes) !== 1) throw new Error('challenge hold missing from budget');
    const key = `challenge_settle:${enrollmentId}`;
    writeEffect(db, e.run_id, e.campaign_id, key, -amount, amount, nowMs);
    db.prepare(
      `INSERT INTO reward_entries (enrollment_id, run_id, campaign_id, amount_cents, effect_key, settled_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(enrollmentId, e.run_id, e.campaign_id, amount, key, nowMs);
    db.prepare("UPDATE enrollments SET status = 'settled' WHERE enrollment_id = ?").run(enrollmentId);
    const after = { ...e, status: 'settled' as const };
    return { ok: true as const, outcome: 'settled' as const, progress: progressOf(db, after) };
  });
}

/** Reconciliation close: release every unsettled challenge hold (`challenge_release:<id>`). */
export function releaseUnsettledChallenges(db: DatabaseSync, runId: string, campaignId: string, nowMs: number): number {
  ensureRewardsSchema(db);
  return tx(db, () => {
    const open = db
      .prepare("SELECT * FROM enrollments WHERE run_id = ? AND campaign_id = ? AND status = 'active'")
      .all(runId, campaignId) as unknown as EnrollmentRow[];
    for (const e of open) {
      const r = db
        .prepare(
          'UPDATE budgets SET held_cents = held_cents - ? WHERE run_id = ? AND campaign_id = ? AND held_cents >= ?',
        )
        .run(e.held_cents, runId, campaignId, e.held_cents);
      if (Number(r.changes) !== 1) throw new Error('challenge hold missing from budget');
      writeEffect(db, runId, campaignId, `challenge_release:${e.enrollment_id}`, -e.held_cents, 0, nowMs);
      db.prepare("UPDATE enrollments SET status = 'released' WHERE enrollment_id = ?").run(e.enrollment_id);
    }
    return open.length;
  });
}

const STATUS: Record<RewardsError, number> = {
  unknown_campaign: 404,
  unknown_enrollment: 404,
  budget: 409,
  not_station: 403,
  not_eligible: 403,
};

export function registerRewardsRoutes(app: FastifyInstance, deps: RewardsDeps): void {
  ensureRewardsSchema(deps.db);

  app.post('/api/v1/challenges/enroll', async (req, reply) => {
    const session = deps.getSession(req);
    if (!session || session.role !== 'fan') return reply.code(403).send({ ok: false, error: 'forbidden' });
    const body = (req.body ?? {}) as { campaignId?: unknown; runId?: unknown };
    if (typeof body.campaignId !== 'string' || !body.campaignId) {
      return reply.code(422).send({ ok: false, error: 'campaignId required' });
    }
    const runId = typeof body.runId === 'string' && body.runId ? body.runId : DEFAULT_RUN_ID;
    const r = enroll(deps.db, { runId, campaignId: body.campaignId, subjectId: session.subjectId, nowMs: deps.now() });
    if (!r.ok) return reply.code(STATUS[r.error]).send({ ok: false, error: r.error });
    return reply.code(r.created ? 201 : 200).send({ ok: true, ...r.progress });
  });

  app.post('/api/v1/challenges/stamps', async (req, reply) => {
    const body = (req.body ?? {}) as { enrollmentId?: unknown; eventId?: unknown; source?: unknown };
    if (typeof body.enrollmentId !== 'string' || !body.enrollmentId) {
      return reply.code(422).send({ ok: false, error: 'enrollmentId required' });
    }
    const r = stamp(deps.db, {
      session: deps.getSession(req),
      enrollmentId: body.enrollmentId,
      eventId: typeof body.eventId === 'string' ? body.eventId : undefined,
      source: typeof body.source === 'string' ? body.source : undefined,
      nowMs: deps.now(),
    });
    if (!r.ok) return reply.code(STATUS[r.error]).send({ ok: false, error: r.error });
    return { ok: true, outcome: r.outcome, ...r.progress };
  });
}
