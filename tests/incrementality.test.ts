import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { assignExperimentArm, computeIncrementality } from '../src/engine/incrementality';
import { IncrementalityService, registerIncrementalityRoutes } from '../server/incrementality';

const base = { campaignId: 'c1', settledOfferCostCents: 4000, modeledMinutesSaved: 30, shiftedPurchases: 3 };

describe('incrementality', () => {
  it('assigns squads deterministically and roughly 50/50', () => {
    const arms = Array.from({ length: 100 }, (_, i) => assignExperimentArm('run', 'c1', `squad-${i}`));
    const again = Array.from({ length: 100 }, (_, i) => assignExperimentArm('run', 'c1', `squad-${i}`));
    expect(again).toEqual(arms);
    const treated = arms.filter((a) => a === 'treatment').length;
    expect(treated).toBeGreaterThanOrEqual(35);
    expect(treated).toBeLessThanOrEqual(65);

    const svc = new IncrementalityService(new DatabaseSync(':memory:'), () => 0, 'run');
    expect(svc.assign('c1', 'squad-7', 4).arm).toBe(arms[7]);
    expect(svc.assign('c1', 'squad-7', 1)).toEqual({ arm: arms[7], subjectId: 'squad-7', partySize: 4 });
  });

  it('reports insufficient evidence for thin samples', () => {
    const r = computeIncrementality({ ...base, controlPopulation: 3, controlConversions: 0, treatmentPopulation: 4, treatmentConversions: 4 });
    expect(r.status).toBe('insufficient_evidence');
    expect(r.costPerAdditionalArrivalCents).toBeNull();
    expect(r.reason).toContain('Dovezi insuficiente');

    const svc = new IncrementalityService(new DatabaseSync(':memory:'), () => 0);
    svc.seedDemoExperiment('thin', 3);
    const d = svc.report('thin');
    expect(d.isDemoSimulated).toBe(true);
    expect(d.status).toBe('insufficient_evidence');
    expect(d.costPerAdditionalArrivalCents).toBeNull();
  });

  it('computes lift and cost per additional arrival without double-counting duplicate events', async () => {
    const r = computeIncrementality({ ...base, controlPopulation: 8, controlConversions: 2, treatmentPopulation: 8, treatmentConversions: 6 });
    expect(r.status).toBe('sufficient');
    expect(r.lift).toBe(0.5);
    expect(r.incrementalArrivals).toBe(4);
    expect(r.costPerAdditionalArrivalCents).toBe(1000);

    const db = new DatabaseSync(':memory:');
    const app = Fastify();
    const svc = registerIncrementalityRoutes(app, {
      db,
      now: () => 1,
      canReadOps: (req) => req.headers['x-ops'] === '1',
      canDemo: (req) => req.headers['x-ops'] === '1',
      getSubjectId: (req) => (typeof req.headers['x-sub'] === 'string' ? req.headers['x-sub'] : null),
      getMetrics: () => ({ settledOfferCostCents: 4000, modeledMinutesSaved: 12, shiftedPurchases: 2, activeCampaignId: 'c1' }),
    });
    await app.ready();
    // Observed data: pick 8 parties per arm deterministically.
    const ids: Record<string, string[]> = { control: [], treatment: [] };
    for (let i = 0; ids.control.length < 8 || ids.treatment.length < 8; i++) {
      const arm = assignExperimentArm(svc.runId, 'c1', `p${i}`);
      if (ids[arm].length < 8) ids[arm].push(`p${i}`);
    }
    for (const id of [...ids.control, ...ids.treatment]) {
      const res = await app.inject({ method: 'POST', url: '/api/v1/incrementality/c1/assign', headers: { 'x-sub': id } });
      expect(res.statusCode).toBe(200);
    }
    const arrive = (sub: string, eventId: string) =>
      app.inject({ method: 'POST', url: '/api/v1/incrementality/c1/arrival', headers: { 'x-sub': sub }, payload: { eventId, venueId: 'v1' } });
    for (const id of ids.control.slice(0, 2)) await arrive(id, `e-${id}`);
    for (const id of ids.treatment.slice(0, 6)) await arrive(id, `e-${id}`);
    expect((await arrive(ids.treatment[0], `e-${ids.treatment[0]}`)).json().status).toBe('duplicate');
    expect((await arrive(ids.treatment[0], 'e-second')).json().status).toBe('already_converted');
    expect(svc.recordArrival('c1', 'e-x', 'stranger', 'v1').status).toBe('unassigned');
    svc.seedDemoExperiment('c1'); // demo rows must not mix into observed data

    expect((await app.inject({ method: 'GET', url: '/api/v1/incrementality/active' })).statusCode).toBe(403);
    const res = await app.inject({ method: 'GET', url: '/api/v1/incrementality/active', headers: { 'x-ops': '1' } });
    const rep = res.json().report;
    expect(rep.campaignId).toBe('c1');
    expect(rep.isDemoSimulated).toBeUndefined();
    expect(rep.control).toMatchObject({ population: 8, conversions: 2 });
    expect(rep.treatment).toMatchObject({ population: 8, conversions: 6 });
    expect(rep.incrementalArrivals).toBe(4);
    expect(rep.costPerAdditionalArrivalCents).toBe(1000);

    const demo = (await app.inject({ method: 'POST', url: '/api/v1/incrementality/c2/demo-seed', headers: { 'x-ops': '1' } })).json();
    expect(demo.report).toMatchObject({ isDemoSimulated: true, status: 'sufficient', incrementalArrivals: 4 });
    await app.close();
  });

  it('withholds cost for zero or negative lift', () => {
    for (const t of [2, 1]) {
      const r = computeIncrementality({ ...base, controlPopulation: 8, controlConversions: 2, treatmentPopulation: 8, treatmentConversions: t });
      expect(r.sufficientEvidence).toBe(true);
      expect(r.status).toBe('insufficient_evidence');
      expect(r.costPerAdditionalArrivalCents).toBeNull();
    }
  });
});
