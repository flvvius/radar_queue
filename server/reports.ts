/**
 * Automated sponsor reports projected from committed ledger effects.
 *
 * - A persisted cursor (last processed ledger rowid) lets the live projection
 *   resume after a restart without double counting.
 * - closeCampaign() freezes a provisional version at a ledger cutoff;
 *   finalize() reconciles (releases unsettled challenge holds) and freezes a
 *   new final version. Versions are immutable; JSON, CSV and print all render
 *   from the same stored version.
 * - Simulated, staff-test and observed effects stay in separate buckets.
 *   Basket value is reported as "estimated GMV", never as a sale.
 * - Reports contain aggregates only: no subject, device, pass or QR fields.
 *
 * Effect-key conventions read here (written by core and rewards):
 *   hold:<rally>         held +            reserved for a claim
 *   redeem:<token>       held −, spent +   settled base (one redemption)
 *   bonus:<rally>        held −, spent +   group bonus
 *   release:<x>          held −            released at reconciliation
 *   challenge:<enr>      held +            challenge hold
 *   challenge_settle:<e> held −, spent +   challenge credit
 *   challenge_release:<e> held −           unused challenge hold released
 *   pending:<scan>, conflict:<scan>  0/0   counted only (no money moves)
 *   A `sim:` or `test:` prefix (e.g. `sim:redeem:t1`) marks simulated or
 *   staff-test traffic; deps.isSimulatedRun(runId) marks a whole run.
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DEFAULT_RUN_ID, ensureRewardsSchema, releaseUnsettledChallenges, tx, type Session } from './rewards.js';

/** Assumed average basket per redemption (surge AOV in SponsorRoiPanel). An estimate, not a sale. */
export const ASSUMED_BASKET_CENTS = 1200;
/** Minimum independently observed parties per arm before estimating lift. */
export const MIN_ARM_SAMPLE = 30;

const REPORTS_DDL = `
CREATE TABLE IF NOT EXISTS report_cursor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_rowid INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS report_projection (
  run_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  totals_json TEXT NOT NULL,
  PRIMARY KEY (run_id, campaign_id)
) STRICT;

CREATE TABLE IF NOT EXISTS report_versions (
  run_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  status TEXT NOT NULL CHECK (status IN ('provisional', 'final')),
  ledger_cutoff INTEGER NOT NULL,
  created_ms INTEGER NOT NULL,
  report_json TEXT NOT NULL,
  PRIMARY KEY (run_id, campaign_id, version)
) STRICT;

CREATE TRIGGER IF NOT EXISTS report_versions_immutable_u BEFORE UPDATE ON report_versions
BEGIN SELECT RAISE(ABORT, 'report versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS report_versions_immutable_d BEFORE DELETE ON report_versions
BEGIN SELECT RAISE(ABORT, 'report versions are immutable'); END;

CREATE TABLE IF NOT EXISTS incrementality_units (
  run_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  party_id TEXT NOT NULL,
  converted INTEGER NOT NULL CHECK (converted IN (0, 1)),
  source TEXT NOT NULL CHECK (source IN ('observed', 'simulated')),
  observed_ms INTEGER NOT NULL,
  PRIMARY KEY (run_id, campaign_id, party_id)
) STRICT;
`;

export function ensureReportsSchema(db: DatabaseSync): void {
  ensureRewardsSchema(db);
  db.exec(REPORTS_DDL);
}

export interface SourceTotals {
  effects: number;
  redemptions: number;
  heldPlacedCents: number;
  reservedCents: number; // net held at cutoff
  settledBaseCents: number;
  groupBonusCents: number;
  challengeCreditsCents: number;
  releasedCents: number;
  otherSpentCents: number;
  challengeEnrollments: number;
  challengeCompletions: number;
}

export interface CampaignTotals {
  simulated: SourceTotals;
  observed: SourceTotals;
  staffTestEffects: number;
  pendingScans: number;
  conflicts: number;
}

export interface ArmStats {
  parties: number;
  converted: number;
  conversionRate: number | null;
}

export interface Incrementality {
  status: 'insufficient_evidence' | 'estimated' | 'no_positive_effect';
  unit: 'party';
  arms: { control: ArmStats; treatment: ArmStats };
  incrementalArrivals: number | null;
  costPerAdditionalArrivalCents: number | null;
  note: string;
}

export interface SponsorReport {
  runId: string;
  campaignId: string;
  version: number;
  status: 'provisional' | 'final';
  ledgerCutoff: number;
  createdAt: string;
  simulated: SourceTotals & { estimatedGmvCents: number };
  observed: SourceTotals & { estimatedGmvCents: number };
  staffTestEffects: number;
  pendingScans: number;
  conflicts: number;
  estimatedGmv: { assumedBasketCents: number; label: 'estimate'; basis: string };
  incrementality: Incrementality;
}

const emptySource = (): SourceTotals => ({
  effects: 0,
  redemptions: 0,
  heldPlacedCents: 0,
  reservedCents: 0,
  settledBaseCents: 0,
  groupBonusCents: 0,
  challengeCreditsCents: 0,
  releasedCents: 0,
  otherSpentCents: 0,
  challengeEnrollments: 0,
  challengeCompletions: 0,
});

export const emptyTotals = (): CampaignTotals => ({
  simulated: emptySource(),
  observed: emptySource(),
  staffTestEffects: 0,
  pendingScans: 0,
  conflicts: 0,
});

interface LedgerRow {
  rowid: number;
  run_id: string;
  campaign_id: string;
  effect_key: string;
  held_delta: number;
  spent_delta: number;
}

export type IsSimulatedRun = (runId: string) => boolean;

/** Fold one ledger effect into campaign totals. Pure. */
export function applyEffect(t: CampaignTotals, row: Pick<LedgerRow, 'run_id' | 'effect_key' | 'held_delta' | 'spent_delta'>, isSim?: IsSimulatedRun) {
  let key = row.effect_key;
  let src: 'simulated' | 'observed' | 'test' = isSim?.(row.run_id) ? 'simulated' : 'observed';
  if (key.startsWith('sim:')) {
    src = 'simulated';
    key = key.slice(4);
  } else if (key.startsWith('test:')) {
    src = 'test';
    key = key.slice(5);
  }
  const kind = key.slice(0, key.indexOf(':') + 1 || key.length);
  if (kind === 'pending:') return void t.pendingScans++;
  if (kind === 'conflict:') return void t.conflicts++;
  if (src === 'test') return void t.staffTestEffects++;
  const s = t[src];
  s.effects++;
  s.reservedCents += row.held_delta;
  if (row.held_delta > 0) s.heldPlacedCents += row.held_delta;
  if (row.held_delta < 0 && row.spent_delta === 0) s.releasedCents += -row.held_delta;
  const spent = row.spent_delta;
  switch (kind) {
    case 'redeem:':
      s.redemptions++;
      s.settledBaseCents += spent;
      break;
    case 'bonus:':
      s.groupBonusCents += spent;
      break;
    case 'challenge:':
      s.challengeEnrollments++;
      s.otherSpentCents += spent;
      break;
    case 'challenge_settle:':
      s.challengeCompletions++;
      s.challengeCreditsCents += spent;
      break;
    default:
      s.otherSpentCents += spent;
  }
}

/** Rebuild campaign totals from scratch up to (and including) a ledger rowid cutoff. */
export function projectLedger(
  db: DatabaseSync,
  runId: string,
  campaignId: string,
  cutoff: number,
  isSim?: IsSimulatedRun,
): CampaignTotals {
  const rows = db
    .prepare(
      `SELECT rowid, run_id, campaign_id, effect_key, held_delta, spent_delta FROM ledger
       WHERE run_id = ? AND campaign_id = ? AND rowid <= ? ORDER BY rowid`,
    )
    .all(runId, campaignId, cutoff) as unknown as LedgerRow[];
  const t = emptyTotals();
  for (const r of rows) applyEffect(t, r, isSim);
  return t;
}

export function ledgerHead(db: DatabaseSync): number {
  const r = db.prepare('SELECT COALESCE(MAX(rowid), 0) AS head FROM ledger').get() as { head: number };
  return Number(r.head);
}

export function readCursor(db: DatabaseSync): number {
  const r = db.prepare('SELECT last_rowid FROM report_cursor WHERE id = 1').get() as { last_rowid: number } | undefined;
  return r ? Number(r.last_rowid) : 0;
}

/**
 * Incrementally fold new ledger effects into the live projection and advance
 * the persisted cursor in the same transaction, so a restart resumes exactly.
 */
export function syncProjection(db: DatabaseSync, isSim?: IsSimulatedRun): number {
  ensureReportsSchema(db);
  return tx(db, () => {
    const from = readCursor(db);
    const rows = db
      .prepare(
        `SELECT rowid, run_id, campaign_id, effect_key, held_delta, spent_delta FROM ledger
         WHERE rowid > ? ORDER BY rowid`,
      )
      .all(from) as unknown as LedgerRow[];
    if (!rows.length) return from;
    const cache = new Map<string, CampaignTotals>();
    const getT = (run: string, camp: string) => {
      const k = `${run}\u0000${camp}`;
      let t = cache.get(k);
      if (!t) {
        const r = db
          .prepare('SELECT totals_json FROM report_projection WHERE run_id = ? AND campaign_id = ?')
          .get(run, camp) as { totals_json: string } | undefined;
        t = r ? (JSON.parse(r.totals_json) as CampaignTotals) : emptyTotals();
        cache.set(k, t);
      }
      return t;
    };
    for (const r of rows) applyEffect(getT(r.run_id, r.campaign_id), r, isSim);
    const up = db.prepare(
      `INSERT INTO report_projection (run_id, campaign_id, totals_json) VALUES (?, ?, ?)
       ON CONFLICT (run_id, campaign_id) DO UPDATE SET totals_json = excluded.totals_json`,
    );
    for (const [k, t] of cache) {
      const [run, camp] = k.split('\u0000');
      up.run(run, camp, JSON.stringify(t));
    }
    const head = Number(rows[rows.length - 1].rowid);
    db.prepare(
      `INSERT INTO report_cursor (id, last_rowid) VALUES (1, ?)
       ON CONFLICT (id) DO UPDATE SET last_rowid = excluded.last_rowid`,
    ).run(head);
    return head;
  });
}

export function liveTotals(db: DatabaseSync, runId: string, campaignId: string): CampaignTotals {
  const r = db
    .prepare('SELECT totals_json FROM report_projection WHERE run_id = ? AND campaign_id = ?')
    .get(runId, campaignId) as { totals_json: string } | undefined;
  return r ? (JSON.parse(r.totals_json) as CampaignTotals) : emptyTotals();
}

/** Deterministic arm by party hash: whole parties, stable across restarts. */
export function armFor(campaignId: string, partyId: string): 'control' | 'treatment' {
  const b = createHash('sha256').update(`${campaignId}\u0000${partyId}`).digest()[0];
  return b % 2 === 0 ? 'control' : 'treatment';
}

/** Record one party's independent arrival/purchase signal (common to both arms). */
export function recordIndependentSignal(
  db: DatabaseSync,
  u: { runId: string; campaignId: string; partyId: string; converted: boolean; source: 'observed' | 'simulated'; nowMs: number },
): void {
  ensureReportsSchema(db);
  db.prepare(
    `INSERT INTO incrementality_units (run_id, campaign_id, party_id, converted, source, observed_ms)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (run_id, campaign_id, party_id) DO UPDATE SET converted = MAX(converted, excluded.converted)`,
  ).run(u.runId, u.campaignId, u.partyId, u.converted ? 1 : 0, u.source, u.nowMs);
}

function computeIncrementality(db: DatabaseSync, runId: string, campaignId: string, cutoffMs: number, observed: SourceTotals): Incrementality {
  const rows = db
    .prepare(
      `SELECT party_id, converted FROM incrementality_units
       WHERE run_id = ? AND campaign_id = ? AND source = 'observed' AND observed_ms <= ?`,
    )
    .all(runId, campaignId, cutoffMs) as { party_id: string; converted: number }[];
  const arms = { control: { parties: 0, converted: 0 }, treatment: { parties: 0, converted: 0 } };
  for (const r of rows) {
    const a = arms[armFor(campaignId, r.party_id)];
    a.parties++;
    a.converted += r.converted ? 1 : 0;
  }
  const stat = (a: { parties: number; converted: number }): ArmStats => ({
    ...a,
    conversionRate: a.parties ? a.converted / a.parties : null,
  });
  const out: Incrementality = {
    status: 'insufficient_evidence',
    unit: 'party',
    arms: { control: stat(arms.control), treatment: stat(arms.treatment) },
    incrementalArrivals: null,
    costPerAdditionalArrivalCents: null,
    note: 'Insufficient evidence: needs independent arrival or purchase observations in both arms.',
  };
  const { control: c, treatment: t } = out.arms;
  if (c.parties < MIN_ARM_SAMPLE || t.parties < MIN_ARM_SAMPLE) return out;
  const pc = c.conversionRate!;
  const pt = t.conversionRate!;
  const diff = pt - pc;
  const se = Math.sqrt((pc * (1 - pc)) / c.parties + (pt * (1 - pt)) / t.parties);
  const incremental = diff * t.parties;
  out.incrementalArrivals = Math.round(incremental * 10) / 10;
  if (diff > 0 && diff > 2 * se) {
    const spend = observed.settledBaseCents + observed.groupBonusCents + observed.challengeCreditsCents;
    out.status = 'estimated';
    out.costPerAdditionalArrivalCents = Math.round(spend / incremental);
    out.note = 'Conversion difference × treated parties, from independent observations.';
  } else {
    out.status = 'no_positive_effect';
    out.note = 'No positive, adequately supported difference between arms; cost per additional arrival not reported.';
  }
  return out;
}

function buildReport(
  db: DatabaseSync,
  runId: string,
  campaignId: string,
  version: number,
  status: 'provisional' | 'final',
  cutoff: number,
  nowMs: number,
  isSim?: IsSimulatedRun,
): SponsorReport {
  const t = projectLedger(db, runId, campaignId, cutoff, isSim);
  const gmv = (s: SourceTotals) => s.redemptions * ASSUMED_BASKET_CENTS;
  return {
    runId,
    campaignId,
    version,
    status,
    ledgerCutoff: cutoff,
    createdAt: new Date(nowMs).toISOString(),
    simulated: { ...t.simulated, estimatedGmvCents: gmv(t.simulated) },
    observed: { ...t.observed, estimatedGmvCents: gmv(t.observed) },
    staffTestEffects: t.staffTestEffects,
    pendingScans: t.pendingScans,
    conflicts: t.conflicts,
    estimatedGmv: {
      assumedBasketCents: ASSUMED_BASKET_CENTS,
      label: 'estimate',
      basis: 'redemptions × assumed basket; not measured sales',
    },
    incrementality: computeIncrementality(db, runId, campaignId, nowMs, t.observed),
  };
}

function nextVersion(db: DatabaseSync, runId: string, campaignId: string): number {
  const r = db
    .prepare('SELECT COALESCE(MAX(version), 0) AS v FROM report_versions WHERE run_id = ? AND campaign_id = ?')
    .get(runId, campaignId) as { v: number };
  return Number(r.v) + 1;
}

function insertVersion(db: DatabaseSync, rep: SponsorReport, nowMs: number) {
  db.prepare(
    `INSERT INTO report_versions (run_id, campaign_id, version, status, ledger_cutoff, created_ms, report_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(rep.runId, rep.campaignId, rep.version, rep.status, rep.ledgerCutoff, nowMs, JSON.stringify(rep));
}

/** Freeze a provisional version at the current ledger head. */
export function closeCampaign(db: DatabaseSync, runId: string, campaignId: string, nowMs: number, isSim?: IsSimulatedRun): SponsorReport {
  ensureReportsSchema(db);
  syncProjection(db, isSim);
  return tx(db, () => {
    const rep = buildReport(db, runId, campaignId, nextVersion(db, runId, campaignId), 'provisional', ledgerHead(db), nowMs, isSim);
    insertVersion(db, rep, nowMs);
    return rep;
  });
}

/**
 * After delayed scans reconcile: release unsettled challenge holds and freeze a
 * new final version. Idempotent: returns the existing final version if present.
 */
export function finalize(
  db: DatabaseSync,
  runId: string,
  campaignId: string,
  nowMs: number,
  isSim?: IsSimulatedRun,
): { ok: true; report: SponsorReport } | { ok: false; error: 'not_closed' } {
  ensureReportsSchema(db);
  const existing = db
    .prepare("SELECT report_json FROM report_versions WHERE run_id = ? AND campaign_id = ? AND status = 'final' ORDER BY version DESC LIMIT 1")
    .get(runId, campaignId) as { report_json: string } | undefined;
  if (existing) return { ok: true, report: JSON.parse(existing.report_json) as SponsorReport };
  const prov = db
    .prepare("SELECT 1 FROM report_versions WHERE run_id = ? AND campaign_id = ? AND status = 'provisional'")
    .get(runId, campaignId);
  if (!prov) return { ok: false, error: 'not_closed' };
  releaseUnsettledChallenges(db, runId, campaignId, nowMs);
  syncProjection(db, isSim);
  return {
    ok: true,
    report: tx(db, () => {
      const rep = buildReport(db, runId, campaignId, nextVersion(db, runId, campaignId), 'final', ledgerHead(db), nowMs, isSim);
      insertVersion(db, rep, nowMs);
      return rep;
    }),
  };
}

/** Stored version (latest when version is omitted). */
export function getReportVersion(db: DatabaseSync, runId: string, campaignId: string, version?: number): SponsorReport | null {
  const r = (
    version
      ? db
          .prepare('SELECT report_json FROM report_versions WHERE run_id = ? AND campaign_id = ? AND version = ?')
          .get(runId, campaignId, version)
      : db
          .prepare('SELECT report_json FROM report_versions WHERE run_id = ? AND campaign_id = ? ORDER BY version DESC LIMIT 1')
          .get(runId, campaignId)
  ) as { report_json: string } | undefined;
  return r ? (JSON.parse(r.report_json) as SponsorReport) : null;
}

/** Flatten a report into [section, metric, value] rows. CSV and tests share it. */
export function reportRows(rep: SponsorReport): [string, string, string | number][] {
  const rows: [string, string, string | number][] = [
    ['meta', 'campaignId', rep.campaignId],
    ['meta', 'runId', rep.runId],
    ['meta', 'version', rep.version],
    ['meta', 'status', rep.status],
    ['meta', 'ledgerCutoff', rep.ledgerCutoff],
    ['meta', 'createdAt', rep.createdAt],
  ];
  for (const section of ['observed', 'simulated'] as const) {
    for (const [k, v] of Object.entries(rep[section])) rows.push([section, k, v as number]);
  }
  rows.push(['scans', 'pendingScans', rep.pendingScans]);
  rows.push(['scans', 'conflicts', rep.conflicts]);
  rows.push(['scans', 'staffTestEffects', rep.staffTestEffects]);
  rows.push(['estimate', 'assumedBasketCents', rep.estimatedGmv.assumedBasketCents]);
  rows.push(['estimate', 'basis', rep.estimatedGmv.basis]);
  const inc = rep.incrementality;
  rows.push(['incrementality', 'status', inc.status]);
  for (const arm of ['control', 'treatment'] as const) {
    rows.push(['incrementality', `${arm}.parties`, inc.arms[arm].parties]);
    rows.push(['incrementality', `${arm}.converted`, inc.arms[arm].converted]);
  }
  rows.push(['incrementality', 'incrementalArrivals', inc.incrementalArrivals ?? '']);
  rows.push(['incrementality', 'costPerAdditionalArrivalCents', inc.costPerAdditionalArrivalCents ?? '']);
  return rows;
}

const csvCell = (v: string | number) => {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function reportCsv(rep: SponsorReport): string {
  return ['section,metric,value', ...reportRows(rep).map((r) => r.map(csvCell).join(','))].join('\n') + '\n';
}

export interface ReportsDeps {
  db: DatabaseSync;
  now: () => number;
  getSession: (req: FastifyRequest) => Session | null;
  isSimulatedRun?: IsSimulatedRun;
  /** Sponsor scope. Default: a sponsor session's subjectId is the campaign id. */
  sponsorCanRead?: (session: Session, campaignId: string) => boolean;
}

export function registerReportRoutes(app: FastifyInstance, deps: ReportsDeps): void {
  ensureReportsSchema(deps.db);
  const canRead = (s: Session | null, campaignId: string) =>
    !!s && (s.role === 'operator' || (s.role === 'sponsor' && (deps.sponsorCanRead?.(s, campaignId) ?? s.subjectId === campaignId)));
  const runOf = (q: unknown) => {
    const r = (q as { runId?: unknown } | undefined)?.runId;
    return typeof r === 'string' && r ? r : DEFAULT_RUN_ID;
  };

  app.get('/api/v1/reports/:campaignId', async (req, reply) => {
    const { campaignId } = req.params as { campaignId: string };
    if (!canRead(deps.getSession(req), campaignId)) return reply.code(403).send({ ok: false, error: 'forbidden' });
    const q = req.query as { version?: string; format?: string };
    const version = q.version !== undefined ? Number(q.version) : undefined;
    if (version !== undefined && !(Number.isInteger(version) && version >= 1)) {
      return reply.code(422).send({ ok: false, error: 'version must be a positive integer' });
    }
    const rep = getReportVersion(deps.db, runOf(req.query), campaignId, version);
    if (!rep) return reply.code(404).send({ ok: false, error: 'no_report' });
    const wantsCsv = q.format === 'csv' || String(req.headers.accept ?? '').includes('text/csv');
    reply.header('cache-control', 'private, no-store');
    if (wantsCsv) {
      return reply
        .type('text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="report-${campaignId}-v${rep.version}.csv"`)
        .send(reportCsv(rep));
    }
    return rep;
  });

  app.post('/api/v1/reports/:campaignId/close', async (req, reply) => {
    const s = deps.getSession(req);
    if (s?.role !== 'operator') return reply.code(403).send({ ok: false, error: 'forbidden' });
    const { campaignId } = req.params as { campaignId: string };
    return reply.code(201).send(closeCampaign(deps.db, runOf(req.body), campaignId, deps.now(), deps.isSimulatedRun));
  });

  app.post('/api/v1/reports/:campaignId/finalize', async (req, reply) => {
    const s = deps.getSession(req);
    if (s?.role !== 'operator') return reply.code(403).send({ ok: false, error: 'forbidden' });
    const { campaignId } = req.params as { campaignId: string };
    const r = finalize(deps.db, runOf(req.body), campaignId, deps.now(), deps.isSimulatedRun);
    if (!r.ok) return reply.code(409).send({ ok: false, error: r.error });
    return reply.code(201).send(r.report);
  });
}
