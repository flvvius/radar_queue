import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { ensureBudget, enroll, registerRewardsRoutes, stamp, type Session } from '../server/rewards';
import {
  closeCampaign,
  finalize,
  projectLedger,
  ledgerHead,
  readCursor,
  registerReportRoutes,
  reportRows,
  syncProjection,
  liveTotals,
  type SponsorReport,
} from '../server/reports';

const RUN = 'live';
const CAMP = 'camp-water';
const T0 = Date.UTC(2026, 11, 12, 21, 0);
const refill: Session = { role: 'scanner', subjectId: 'scanner-refill', venueId: 'refill' };
const booth: Session = { role: 'scanner', subjectId: 'scanner-booth', venueId: 'photo-booth' };

function fresh() {
  const db = new DatabaseSync(':memory:');
  ensureBudget(db, RUN, CAMP, 44_000);
  return db;
}

function addEffect(db: DatabaseSync, key: string, held: number, spent: number) {
  db.prepare('INSERT INTO ledger VALUES (?, ?, ?, ?, ?, ?)').run(RUN, CAMP, key, held, spent, T0);
  db.prepare('UPDATE budgets SET held_cents = held_cents + ?, spent_cents = spent_cents + ? WHERE run_id = ? AND campaign_id = ?').run(
    held,
    spent,
    RUN,
    CAMP,
  );
}

const budget = (db: DatabaseSync) =>
  db.prepare('SELECT held_cents AS held, spent_cents AS spent FROM budgets WHERE run_id = ? AND campaign_id = ?').get(RUN, CAMP) as {
    held: number;
    spent: number;
  };

describe('sponsored challenges', () => {
  it('a repeated stamp pays one reward; social check-ins never earn', () => {
    const db = fresh();
    const e = enroll(db, { runId: RUN, campaignId: CAMP, subjectId: 'fan-1', nowMs: T0 });
    if (!e.ok) throw new Error(e.error);
    expect(enroll(db, { runId: RUN, campaignId: CAMP, subjectId: 'fan-1', nowMs: T0 })).toMatchObject({ ok: true, created: false });
    expect(budget(db)).toEqual({ held: 100, spent: 0 });
    const id = e.progress.enrollmentId;

    expect(stamp(db, { session: { role: 'fan', subjectId: 'fan-1' }, enrollmentId: id, nowMs: T0 })).toMatchObject({ ok: false });
    expect(stamp(db, { session: refill, enrollmentId: id, source: 'checkin', nowMs: T0 })).toMatchObject({ ok: false, error: 'not_eligible' });

    expect(stamp(db, { session: refill, enrollmentId: id, nowMs: T0 })).toMatchObject({ outcome: 'credited' });
    expect(stamp(db, { session: refill, enrollmentId: id, nowMs: T0 + 1 })).toMatchObject({ outcome: 'duplicate' });
    expect(stamp(db, { session: booth, enrollmentId: id, nowMs: T0 + 2 })).toMatchObject({ outcome: 'settled' });
    expect(stamp(db, { session: booth, enrollmentId: id, nowMs: T0 + 3 })).toMatchObject({ outcome: 'duplicate' });

    expect((db.prepare('SELECT COUNT(*) AS n FROM reward_entries').get() as { n: number }).n).toBe(1);
    expect(budget(db)).toEqual({ held: 0, spent: 100 });
  });
});

describe('sponsor reports', () => {
  it('rebuilds identical totals at the same cutoff and the cursor resumes', () => {
    const db = fresh();
    addEffect(db, 'hold:r1', 750, 0);
    addEffect(db, 'redeem:t1', -200, 200);
    addEffect(db, 'conflict:s9', 0, 0);
    const cutoff = ledgerHead(db);
    expect(syncProjection(db)).toBe(cutoff);
    addEffect(db, 'redeem:t2', -200, 200);
    const a = projectLedger(db, RUN, CAMP, cutoff);
    const b = projectLedger(db, RUN, CAMP, cutoff);
    expect(a).toEqual(b);
    expect(a.observed).toMatchObject({ reservedCents: 550, settledBaseCents: 200, redemptions: 1 });
    expect(a.conflicts).toBe(1);
    // "Restart": a new sync resumes from the persisted cursor without double counting.
    syncProjection(db);
    expect(readCursor(db)).toBe(ledgerHead(db));
    expect(liveTotals(db, RUN, CAMP)).toEqual(projectLedger(db, RUN, CAMP, ledgerHead(db)));
  });

  it('a simulation-only campaign reports zero observed', () => {
    const db = fresh();
    addEffect(db, 'sim:hold:r1', 750, 0);
    addEffect(db, 'sim:redeem:t1', -200, 200);
    addEffect(db, 'test:redeem:t2', 0, 0);
    const rep = closeCampaign(db, RUN, CAMP, T0);
    expect(rep.observed.effects).toBe(0);
    expect(rep.observed.redemptions).toBe(0);
    expect(rep.observed.estimatedGmvCents).toBe(0);
    expect(rep.simulated.redemptions).toBe(1);
    expect(rep.simulated.estimatedGmvCents).toBeGreaterThan(0);
    expect(rep.staffTestEffects).toBe(1);
    expect(rep.incrementality.status).toBe('insufficient_evidence');
  });

  it('CSV and JSON agree for one immutable version, with no private fields', async () => {
    const db = fresh();
    const e = enroll(db, { runId: RUN, campaignId: CAMP, subjectId: 'fan-secret-42', nowMs: T0 });
    if (!e.ok) throw new Error(e.error);
    stamp(db, { session: refill, enrollmentId: e.progress.enrollmentId, nowMs: T0 });
    enroll(db, { runId: RUN, campaignId: CAMP, subjectId: 'fan-secret-43', nowMs: T0 });
    addEffect(db, 'hold:r1', 750, 0);
    addEffect(db, 'redeem:t1', -200, 200);

    let session: Session | null = { role: 'operator', subjectId: 'op' };
    const app = Fastify();
    registerRewardsRoutes(app, { db, now: () => T0, getSession: () => session });
    registerReportRoutes(app, { db, now: () => T0, getSession: () => session });
    expect((await app.inject({ method: 'POST', url: `/api/v1/reports/${CAMP}/close` })).statusCode).toBe(201);
    const fin = await app.inject({ method: 'POST', url: `/api/v1/reports/${CAMP}/finalize` });
    expect(fin.statusCode).toBe(201);
    expect(fin.json()).toMatchObject({ status: 'final', version: 2 });
    expect(budget(db).held).toBe(550); // both unsettled challenge holds released

    session = { role: 'sponsor', subjectId: CAMP };
    const json = await app.inject({ method: 'GET', url: `/api/v1/reports/${CAMP}?version=1` });
    const csv = await app.inject({ method: 'GET', url: `/api/v1/reports/${CAMP}?version=1`, headers: { accept: 'text/csv' } });
    expect(json.statusCode).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    const rep = json.json() as SponsorReport;
    expect(rep.status).toBe('provisional');
    const fromJson = reportRows(rep).map((r) => r.map(String).join(','));
    const fromCsv = csv.body.trim().split('\n').slice(1);
    expect(fromCsv).toEqual(fromJson);

    for (const body of [json.body, csv.body, fin.body]) {
      expect(body).not.toMatch(/fan-secret|enr_|subject|device|qr|pseudonym|token/i);
    }

    session = { role: 'sponsor', subjectId: 'other-sponsor' };
    expect((await app.inject({ method: 'GET', url: `/api/v1/reports/${CAMP}` })).statusCode).toBe(403);
    session = { role: 'fan', subjectId: 'fan-secret-42' };
    expect((await app.inject({ method: 'GET', url: `/api/v1/reports/${CAMP}` })).statusCode).toBe(403);
    await app.close();
  });
});
