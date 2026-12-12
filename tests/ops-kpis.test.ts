import { describe, expect, it } from 'vitest';
import { RadarStore } from '../server/store';
import { barclaycardWalkAwayProb } from '../src/engine/economics';
import { longestQueue, ratioOrNull, salesAtRiskEurPerHr, type KpiVenue } from '../src/engine/ops-kpis';
import { buildSponsorReport } from '../src/engine/sponsor-report';
import type { VenueLiveState } from '../src/engine/types';

const live = (wait: number, extra: Partial<VenueLiveState> = {}) =>
  ({ effectiveWaitMin: wait, arrivalRatePerMin: 2, opStatus: 'open', severity: wait >= 9 ? 'jam' : 'clear', ...extra }) as VenueLiveState;

const NODES: KpiVenue[] = [
  { id: 'bar', kind: 'bar', avgTicketEur: 10, serviceRatePerMin: 3 },
  { id: 'food', kind: 'food', avgTicketEur: 12, serviceRatePerMin: 1.5 },
  { id: 'wc', kind: 'toilet', avgTicketEur: 0, serviceRatePerMin: 5 },
];

describe('ops KPIs (#36)', () => {
  it('longest queue: number and venue from the same eligible record', () => {
    expect(longestQueue(NODES, { bar: live(13), food: live(26.04), wc: live(40) })).toEqual({ venueId: 'food', waitMin: 26 });
    // a paused or POS-down venue never sets the figure
    expect(longestQueue(NODES, { bar: live(13), food: live(26, { opStatus: 'paused_manual', severity: 'paused' }) })).toEqual({ venueId: 'bar', waitMin: 13 });
    expect(longestQueue(NODES, { bar: live(13, { severity: 'outage' }), food: live(4) })).toEqual({ venueId: 'food', waitMin: 4 });
    expect(longestQueue(NODES, {})).toBeNull();
  });

  it('sales at risk: servable current demand × walk-away × basket over eligible venues only', () => {
    const venues = { bar: live(13), food: live(6), wc: live(40) };
    // bar: 2/min arrivals under 3/min service; food: capped at its 1.5/min service
    const want = 120 * barclaycardWalkAwayProb(13) * 10 + 90 * barclaycardWalkAwayProb(6) * 12;
    expect(salesAtRiskEurPerHr(NODES, venues)).toBe(Math.round(want));
    expect(salesAtRiskEurPerHr(NODES, { bar: live(13, { opStatus: 'paused_manual', severity: 'paused' }) })).toBe(0);
  });

  it('zero spend is undefined, not a real zero', () => {
    expect(ratioOrNull(50, 0)).toBeNull();
    expect(ratioOrNull(0, 10)).toBe(0);
  });

  it('store: simulated only, then mixed with a reconciled offline scan; API and report agree at one cutoff', () => {
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false, crowdUptake: false });
    try {
      store.conductor('trigger_surge');
      store.conductor('approve_220');
      store.step(1);
      let k = store.snapshot().kpis;
      expect(k.verifiedRedemptions).toBe(0);
      expect(k.directRoasAllIn).toBeNull();
      expect(k.allInCpaEur).toBeNull();

      // simulated traffic only
      expect(store.conductor('simulate_squad_rally').ok).toBe(true);
      const simV = store.snapshot().vouchers.find((v) => v.claimedByDeviceId === 'demo-ana')!;
      store.redeem({ voucherId: simV.voucherId, venueId: simV.venueId });
      k = store.snapshot().kpis;
      expect([k.verifiedRedemptions, k.simulatedRedemptions, k.fansShifted, k.totalSponsorSpendEur]).toEqual([0, 1, 1, 0]);
      expect(k.directRoasAllIn).toBeNull();

      // mixed: an observed offline scan syncs late, then a duplicate scan
      const v = store.claim({ deviceId: 'fan-x' }).voucher!;
      expect(store.redeem({ voucherId: v.voucherId, venueId: v.venueId, offline: true, redeemedAtMs: Date.now() - 5_000 }).ok).toBe(true);
      expect(store.redeem({ voucherId: v.voucherId, venueId: v.venueId }).duplicate).toBe(true);
      const s = store.snapshot();
      k = s.kpis;
      expect([k.verifiedRedemptions, k.offlineVerifiedRedemptions, k.simulatedRedemptions, k.fansShifted]).toEqual([1, 1, 1, 2]);
      expect(k.totalSponsorSpendEur).toBeGreaterThan(0);
      expect(k.directRoasAllIn).toBe(ratioOrNull(k.directVerifiedGmvEur, k.totalSponsorSpendEur));

      const report = buildSponsorReport(s);
      const line = (key: string) => report.sections.flatMap((x) => x.lines).find((l) => l.key === key)?.value;
      expect(line('redemptions_observed')).toBe(k.verifiedRedemptions);
      expect(line('redemptions_simulated')).toBe(k.simulatedRedemptions);
      expect(line('sponsor_spend_eur')).toBe(k.totalSponsorSpendEur);
      expect(line('at_risk_gmv_eur_per_h')).toBe(k.atRiskGmvEurPerHr);
    } finally {
      store.close();
    }
  });

  it('store: pausing the worst venue moves the figure to the next eligible venue', () => {
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false, crowdUptake: false });
    try {
      store.conductor('trigger_surge');
      for (let t = 0; t < 5; t++) store.step(1);
      const before = store.snapshot().kpis;
      expect(before.worstVenueId).toBeTruthy();
      expect(before.worstWaitMin).toBe(Math.round(store.snapshot().venues[before.worstVenueId!].effectiveWaitMin * 10) / 10);
      store.setVenueStatus(before.worstVenueId!, 'paused_manual');
      store.step(1);
      const s = store.snapshot();
      expect(s.kpis.worstVenueId).not.toBe(before.worstVenueId);
      expect(s.kpis.worstWaitMin).toBe(Math.round(s.venues[s.kpis.worstVenueId!].effectiveWaitMin * 10) / 10);
    } finally {
      store.close();
    }
  });
});
