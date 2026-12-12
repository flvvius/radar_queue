import { describe, expect, it } from 'vitest';
import { CampaignReports } from '../server/campaign-reports';
import { RadarDb } from '../server/sqlite';
import type { IssuedVoucher, VoucherCampaign } from '../src/engine/types';

describe('campaign reports archive', () => {
  it('freezes provisional at expiry; a late scan only reaches the final version', () => {
    const db = new RadarDb(':memory:');
    try {
      const T = 1_800_000_000_000;
      db.upsertCampaign({
        campaignId: 'c1',
        mode: 'promenade',
        originVenueId: 'sunset-bar',
        createdAtMs: T - 20 * 60_000,
        expiresAtMs: T,
        discountPct: 10,
        totalCap: 10,
        budgetCeilingEur: 100,
        mediaFeePerRedeemEur: 0.5,
        allocations: [{ sponsorName: 'Brand' }],
      } as unknown as VoucherCampaign);
      const voucher = (id: string, device: string) =>
        ({
          voucherId: id,
          campaignId: 'c1',
          venueId: 'v1',
          venueName: 'Bar Unu',
          sponsorName: 'Brand',
          discountPct: 10,
          discountCapEur: 1.5,
          shortCode: `NIB-${id}`,
          issuedAtMs: T - 10 * 60_000,
          expiresAtSec: (T + 10 * 60_000) / 1000,
          status: 'claimed',
          claimedByDeviceId: device,
        }) as unknown as IssuedVoucher;
      const redeem = (id: string, device: string, syncedAtMs: number, offline: boolean) => {
        db.insertRedemption({ voucherId: id, venueId: 'v1', method: 'qr', offline, redeemedAtMs: T - 60_000, syncedAtMs });
        db.upsertLedger({
          voucherId: id,
          sponsorName: 'Brand',
          campaignId: 'c1',
          source: device.startsWith('sim-') ? 'simulation' : 'observed',
          heldCents: 0,
          settledCents: 170,
          review: null,
          updatedAtMs: syncedAtMs,
        });
      };
      for (const [id, dev] of [['a', 'fan-a'], ['b', 'fan-b'], ['s', 'sim-1']]) db.upsertVoucher(voucher(id, dev));
      redeem('a', 'fan-a', T - 30_000, false);
      redeem('s', 'sim-1', T - 30_000, false);

      const reports = new CampaignReports(db);
      reports.captureDue(T - 1);
      expect(reports.list()).toHaveLength(0);
      reports.captureDue(T + 1000);
      const v1 = reports.get('c1', 1)!;
      expect(v1.status).toBe('provisional');
      expect(v1.totals.observed).toMatchObject({ redeemed: 1, outstanding: 1, settledCents: 170, heldCents: 200 });
      expect(v1.totals.simulation.redeemed).toBe(1);

      // offline scan of "b" syncs after the provisional freeze
      redeem('b', 'fan-b', T + 5 * 60_000, true);
      reports.captureDue(T + 6 * 60_000);
      expect(reports.get('c1', 2)).toBeNull();

      // restart, then final is due at voucher expiry + 45 min
      const restarted = new CampaignReports(db);
      restarted.captureDue(T + 56 * 60_000);
      const v2 = restarted.get('c1', 2)!;
      expect(v2.status).toBe('final');
      expect(v2.totals.observed).toMatchObject({ redeemed: 2, redeemedOffline: 1, outstanding: 0, settledCents: 340 });
      expect(v2.lateObservedScans).toBe(1);
      expect(restarted.get('c1', 1)).toEqual(v1);
      expect(restarted.list().map((s) => s.version)).toEqual([2, 1]);
      expect(JSON.stringify(v2)).not.toMatch(/fan-|NIB-|"voucherId"/);
    } finally {
      db.close();
    }
  });
});
