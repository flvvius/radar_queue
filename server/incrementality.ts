/**
 * Incrementality experiment storage + routes (IMPLEMENTATION_PLAN "Incrementality").
 *
 * Own `inc_*` tables. Population and conversions are both counted in parties (subject ids).
 * An arrival event is idempotent by event id and a party converts at most once per campaign.
 * Demo rows are tagged is_demo = 1 and are never mixed with observed rows in a report.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  assignExperimentArm,
  computeIncrementality,
  type ExperimentArm,
  type IncrementalityReport,
} from '../src/engine/incrementality';

export interface IncrementalityExtra {
  settledOfferCostCents?: number;
  modeledMinutesSaved?: number;
  shiftedPurchases?: number;
  measuredFestivalWideSales?: number | null;
}

export type ArrivalStatus = 'recorded' | 'duplicate' | 'already_converted' | 'unassigned';

export const DEMO_SQUADS_PER_ARM = 8;
/** Demo arrivals per arm out of 8: control 2/8 (25%), treatment 6/8 (75%) → +4 incremental arrivals. */
const DEMO_CONTROL_ARRIVALS = 2;
const DEMO_TREATMENT_ARRIVALS = 6;
/** Demo offer cost (simulated) used only when no settled metrics are supplied. */
export const DEMO_OFFER_COST_CENTS = 2000;

export function migrateIncrementality(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS inc_assignments (
      run_id TEXT NOT NULL,
      campaign_id TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      party_size INTEGER NOT NULL,
      arm TEXT NOT NULL,
      is_demo INTEGER NOT NULL,
      assigned_ms INTEGER NOT NULL,
      PRIMARY KEY (run_id, campaign_id, subject_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS inc_arrivals (
      run_id TEXT NOT NULL,
      campaign_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      venue_id TEXT NOT NULL,
      party_size INTEGER NOT NULL,
      is_demo INTEGER NOT NULL,
      observed_ms INTEGER NOT NULL,
      PRIMARY KEY (run_id, campaign_id, event_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS inc_arrivals_subject ON inc_arrivals(run_id, campaign_id, subject_id);
  `);
}

interface AssignmentRow {
  arm: string;
  party_size: number;
  is_demo: number;
}

export class IncrementalityService {
  readonly runId: string;

  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
    runId = 'default',
  ) {
    this.runId = runId;
    migrateIncrementality(db);
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  private assignment(campaignId: string, subjectId: string): AssignmentRow | undefined {
    return this.db
      .prepare('SELECT arm, party_size, is_demo FROM inc_assignments WHERE run_id = ? AND campaign_id = ? AND subject_id = ?')
      .get(this.runId, campaignId, subjectId) as AssignmentRow | undefined;
  }

  /** Deterministic arm for a party; the first assignment wins (idempotent). */
  assign(campaignId: string, subjectId: string, partySize = 1, isDemo = false): { arm: ExperimentArm; subjectId: string; partySize: number } {
    const existing = this.assignment(campaignId, subjectId);
    if (existing) return { arm: existing.arm as ExperimentArm, subjectId, partySize: existing.party_size };
    const arm = assignExperimentArm(this.runId, campaignId, subjectId);
    const size = Math.min(20, Math.max(1, Math.floor(Number(partySize) || 1))); // '1e400' is Infinity: STRICT INTEGER would 500
    this.db
      .prepare(
        'INSERT OR IGNORE INTO inc_assignments (run_id, campaign_id, subject_id, party_size, arm, is_demo, assigned_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(this.runId, campaignId, subjectId, size, arm, isDemo ? 1 : 0, this.now());
    return { arm, subjectId, partySize: size };
  }

  /**
   * Independent venue arrival signal (same for both arms). Idempotent by eventId; a party
   * converts at most once per campaign (later arrivals are logged but never counted twice).
   */
  recordArrival(
    campaignId: string,
    eventId: string,
    subjectId: string,
    venueId: string,
    isDemo = false,
    assignIfMissing = false,
  ): { status: ArrivalStatus; arm: ExperimentArm | null } {
    return this.tx(() => {
      let a = this.assignment(campaignId, subjectId);
      if (!a && assignIfMissing) {
        this.assign(campaignId, subjectId, 1, isDemo);
        a = this.assignment(campaignId, subjectId);
      }
      if (!a) return { status: 'unassigned' as const, arm: null };
      const arm = a.arm as ExperimentArm;
      const dup = this.db
        .prepare('SELECT 1 FROM inc_arrivals WHERE run_id = ? AND campaign_id = ? AND event_id = ?')
        .get(this.runId, campaignId, eventId);
      if (dup) return { status: 'duplicate' as const, arm };
      const prior = this.db
        .prepare('SELECT 1 FROM inc_arrivals WHERE run_id = ? AND campaign_id = ? AND subject_id = ? LIMIT 1')
        .get(this.runId, campaignId, subjectId);
      this.db
        .prepare(
          'INSERT INTO inc_arrivals (run_id, campaign_id, event_id, subject_id, venue_id, party_size, is_demo, observed_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(this.runId, campaignId, eventId, subjectId, venueId, a.party_size, isDemo ? 1 : 0, this.now());
      return { status: prior ? ('already_converted' as const) : ('recorded' as const), arm };
    });
  }

  /**
   * Seed a clearly tagged demo sample: `perArm` squads per arm (default 8 → 16 squads), with
   * independent arrivals at 25% control / 75% treatment. Pass perArm < 5 to demo thin data.
   * Replaces any earlier demo rows for this campaign; observed rows are untouched.
   */
  seedDemoExperiment(campaignId: string, perArm = DEMO_SQUADS_PER_ARM): { control: number; treatment: number; arrivals: number } {
    const n = Math.max(1, Math.min(50, Math.floor(perArm)));
    return this.tx(() => {
      this.db.prepare('DELETE FROM inc_arrivals WHERE run_id = ? AND campaign_id = ? AND is_demo = 1').run(this.runId, campaignId);
      this.db.prepare('DELETE FROM inc_assignments WHERE run_id = ? AND campaign_id = ? AND is_demo = 1').run(this.runId, campaignId);
      const picked: Record<ExperimentArm, string[]> = { control: [], treatment: [] };
      for (let i = 0; (picked.control.length < n || picked.treatment.length < n) && i < 10_000; i++) {
        const id = `demo-squad-${i}`;
        const arm = assignExperimentArm(this.runId, campaignId, id);
        if (picked[arm].length < n) picked[arm].push(id);
      }
      const hits: Record<ExperimentArm, number> = {
        control: Math.round((n * DEMO_CONTROL_ARRIVALS) / DEMO_SQUADS_PER_ARM),
        treatment: Math.round((n * DEMO_TREATMENT_ARRIVALS) / DEMO_SQUADS_PER_ARM),
      };
      let arrivals = 0;
      for (const arm of ['control', 'treatment'] as const) {
        picked[arm].forEach((id, i) => {
          this.assign(campaignId, id, 2 + (i % 3), true);
          if (i < hits[arm]) {
            const venue = i % 2 ? 'demo-venue-b' : 'demo-venue-a';
            this.db
              .prepare(
                'INSERT OR IGNORE INTO inc_arrivals (run_id, campaign_id, event_id, subject_id, venue_id, party_size, is_demo, observed_ms) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
              )
              .run(this.runId, campaignId, `demo-arrival-${id}`, id, venue, 2 + (i % 3), this.now());
            arrivals++;
          }
        });
      }
      return { control: picked.control.length, treatment: picked.treatment.length, arrivals };
    });
  }

  private counts(campaignId: string, isDemo: 0 | 1): Record<ExperimentArm, { population: number; conversions: number }> {
    const rows = this.db
      .prepare(
        `SELECT a.arm AS arm, COUNT(*) AS population,
                SUM(CASE WHEN EXISTS (
                  SELECT 1 FROM inc_arrivals r
                  WHERE r.run_id = a.run_id AND r.campaign_id = a.campaign_id AND r.subject_id = a.subject_id AND r.is_demo = a.is_demo
                ) THEN 1 ELSE 0 END) AS conversions
         FROM inc_assignments a
         WHERE a.run_id = ? AND a.campaign_id = ? AND a.is_demo = ?
         GROUP BY a.arm`,
      )
      .all(this.runId, campaignId, isDemo) as { arm: string; population: number; conversions: number }[];
    const out = { control: { population: 0, conversions: 0 }, treatment: { population: 0, conversions: 0 } };
    for (const r of rows) {
      if (r.arm === 'control' || r.arm === 'treatment') out[r.arm] = { population: Number(r.population), conversions: Number(r.conversions ?? 0) };
    }
    return out;
  }

  /** Observed (non-demo) data wins; demo data is used only when no observed rows exist. */
  report(campaignId: string, extra: IncrementalityExtra = {}): IncrementalityReport {
    let c = this.counts(campaignId, 0);
    let isDemo = false;
    if (c.control.population + c.treatment.population === 0) {
      const d = this.counts(campaignId, 1);
      if (d.control.population + d.treatment.population > 0) {
        c = d;
        isDemo = true;
      }
    }
    return computeIncrementality({
      campaignId,
      controlPopulation: c.control.population,
      controlConversions: c.control.conversions,
      treatmentPopulation: c.treatment.population,
      treatmentConversions: c.treatment.conversions,
      // a simulated A/B sample is never priced with real sponsor spend
      settledOfferCostCents: isDemo ? DEMO_OFFER_COST_CENTS : (extra.settledOfferCostCents ?? 0),
      modeledMinutesSaved: extra.modeledMinutesSaved ?? 0,
      shiftedPurchases: extra.shiftedPurchases ?? 0,
      measuredFestivalWideSales: extra.measuredFestivalWideSales ?? null,
      isDemoSimulated: isDemo,
    });
  }

  reset(runId: string = this.runId): void {
    this.tx(() => {
      this.db.prepare('DELETE FROM inc_arrivals WHERE run_id = ?').run(runId);
      this.db.prepare('DELETE FROM inc_assignments WHERE run_id = ?').run(runId);
    });
  }
}

export interface IncrementalityDeps {
  db: DatabaseSync;
  now: () => number;
  runId?: string;
  canReadOps: (req: FastifyRequest) => boolean;
  canDemo: (req: FastifyRequest) => boolean;
  getSubjectId: (req: FastifyRequest) => string | null;
  getMetrics?: (campaignId: string) => {
    settledOfferCostCents: number;
    modeledMinutesSaved: number;
    shiftedPurchases: number;
    activeCampaignId?: string;
  };
}

const ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;

export function registerIncrementalityRoutes(app: FastifyInstance, deps: IncrementalityDeps): IncrementalityService {
  const svc = new IncrementalityService(deps.db, deps.now, deps.runId);
  const P = '/api/v1/incrementality';
  type Req = FastifyRequest<{ Params: { campaignId: string } }>;
  const body = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {});
  // fans write only to the current Campaign; ops may write to any (no rows for made-up ids)
  const writable = (req: Req, id: string) =>
    deps.canReadOps(req) || id === (deps.getMetrics?.('active')?.activeCampaignId ?? 'default');
  const campaign = (req: Req): string | null => {
    const raw = String(req.params.campaignId ?? '');
    const id = raw === 'active' ? (deps.getMetrics?.('active')?.activeCampaignId ?? 'default') : raw;
    return ID_RE.test(id) ? id : null;
  };
  /** Ops may act for any subject (body.subjectId); a fan acts only as themselves. */
  const subjectFor = (req: FastifyRequest): string | null => {
    const b = body(req);
    if (deps.canReadOps(req) && typeof b.subjectId === 'string' && ID_RE.test(b.subjectId)) return b.subjectId;
    return deps.getSubjectId(req);
  };

  app.get(`${P}/:campaignId`, async (req: Req, reply) => {
    if (!deps.canReadOps(req)) return reply.code(403).send({ ok: false, error: 'FORBIDDEN' });
    const id = campaign(req);
    if (!id) return reply.code(400).send({ ok: false, error: 'INVALID_CAMPAIGN' });
    const m = deps.getMetrics?.(id);
    // live spend and minutes belong to the current Campaign only, not to an older one looked up by id
    return { ok: true, report: svc.report(id, m && (m.activeCampaignId ?? id) === id ? m : {}) };
  });

  app.post(`${P}/:campaignId/assign`, async (req: Req, reply) => {
    const subject = subjectFor(req);
    if (!subject) return reply.code(deps.canReadOps(req) ? 400 : 401).send({ ok: false, error: 'SUBJECT_REQUIRED' });
    const id = campaign(req);
    if (!id || !writable(req, id)) return reply.code(400).send({ ok: false, error: 'INVALID_CAMPAIGN' });
    return { ok: true, ...svc.assign(id, subject, Number(body(req).partySize ?? 1)) };
  });

  app.post(`${P}/:campaignId/arrival`, async (req: Req, reply) => {
    const subject = subjectFor(req);
    if (!subject) return reply.code(deps.canReadOps(req) ? 400 : 401).send({ ok: false, error: 'SUBJECT_REQUIRED' });
    const id = campaign(req);
    if (!id || !writable(req, id)) return reply.code(400).send({ ok: false, error: 'INVALID_CAMPAIGN' });
    const b = body(req);
    const eventId = typeof b.eventId === 'string' ? b.eventId : '';
    const venueId = typeof b.venueId === 'string' ? b.venueId : '';
    if (!ID_RE.test(eventId) || !ID_RE.test(venueId)) return reply.code(400).send({ ok: false, error: 'INVALID_ARRIVAL' });
    return { ok: true, ...svc.recordArrival(id, eventId, subject, venueId, false, b.assignIfMissing === true) };
  });

  app.post(`${P}/:campaignId/demo-seed`, async (req: Req, reply) => {
    if (!deps.canDemo(req)) return reply.code(403).send({ ok: false, error: 'FORBIDDEN' });
    const id = campaign(req);
    if (!id) return reply.code(400).send({ ok: false, error: 'INVALID_CAMPAIGN' });
    const perArm = Number(body(req).perArm ?? DEMO_SQUADS_PER_ARM);
    const seeded = svc.seedDemoExperiment(id, Number.isFinite(perArm) ? perArm : DEMO_SQUADS_PER_ARM);
    return { ok: true, seeded, report: svc.report(id, deps.getMetrics?.(id) ?? {}) };
  });

  return svc;
}
