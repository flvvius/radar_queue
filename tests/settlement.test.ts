import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RadarStore } from '../server/store';

describe('settlement: capacity, ledger and restart', () => {
  it('a late offline sync after the slot was reused never overcommits a Cap', () => {
    let now = Date.now();
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false, now: () => now, crowdUptake: false });
    try {
      store.conductor('trigger_surge');
      store.conductor('approve_220');
      const scannedAt = now + 60_000; // shown at the till inside its window
      const late = store.claim({ deviceId: 'late-fan', venueId: 'sunset-bar' }).voucher!;
      now = late.expiresAtSec * 1000 + 60_000; // deadline = walk + buffer (redemption-window.ts)
      store.step(1);
      expect(store.snapshot().vouchers.find((v) => v.voucherId === late.voucherId)?.status).toBe('expired');
      // every slot is taken again
      for (let i = 0; i < 400; i++) if (!store.claim({ deviceId: `fill-${i}` }).ok) break;
      const r = store.redeem({ voucherId: late.voucherId, venueId: 'sunset-bar', redeemedAtMs: scannedAt, offline: true });
      expect(r.ok).toBe(true);
      expect(r.outcome).toBe('review');
      expect(r.review).toBe('OVER_CAP');
      const c = store.snapshot().activeCampaign!;
      for (const a of c.allocations) expect(a.claimed + a.redeemed).toBeLessThanOrEqual(a.cap);
      expect(c.allocations.reduce((s, a) => s + a.cap, 0)).toBeLessThanOrEqual(c.totalCap);
      expect(store.redeem({ voucherId: late.voucherId, venueId: 'sunset-bar' }).outcome).toBe('duplicate');
    } finally {
      store.close();
    }
  });

  it('sponsor balance, pause and Claim idempotency survive a restart; simulation stays out of money', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-settle-'));
    const dbPath = path.join(dir, 'radar.sqlite');
    try {
      const a = new RadarStore({ dbPath, autoTick: false, crowdUptake: false });
      const budget = (s: RadarStore, name: string) =>
        s.snapshot().sponsorAuction.find((b) => b.sponsorName === name)!.budgetRemainingEur;
      a.conductor('trigger_surge');
      a.conductor('approve_220');
      // simulated squad rally + redemption: counted only as simulation
      expect(a.conductor('simulate_squad_rally').ok).toBe(true);
      const simV = a.snapshot().vouchers.find((v) => v.claimedByDeviceId === 'demo-ana')!;
      expect(simV.source).toBe('simulation');
      const simSponsor = simV.sponsorName;
      const fullBudget = budget(a, simSponsor);
      a.redeem({ voucherId: simV.voucherId, venueId: simV.venueId });
      expect(a.snapshot().kpis.verifiedRedemptions).toBe(0);
      expect(a.snapshot().kpis.simulatedRedemptions).toBe(1);
      expect(budget(a, simSponsor)).toBe(fullBudget);

      const pre = Object.fromEntries(a.snapshot().sponsorAuction.map((x) => [x.sponsorName, x.budgetRemainingEur]));
      const v = a.claim({ deviceId: 'fan-1', idempotencyKey: 'k1' }).voucher!;
      expect(v.source).toBe('observed');
      const held = budget(a, v.sponsorName);
      expect(held).toBeLessThan(pre[v.sponsorName]); // the hold reserves the maximum liability
      expect(a.redeem({ voucherId: v.voucherId, venueId: v.venueId }).outcome).toBe('accepted');
      const after = budget(a, v.sponsorName);
      expect(after).toBeLessThan(pre[v.sponsorName]);
      expect(after).toBeGreaterThanOrEqual(held); // settled <= held
      a.setVenueStatus('beer-garden', 'paused_manual');
      a.close();

      const b = new RadarStore({ dbPath, autoTick: false, crowdUptake: false });
      try {
        expect(budget(b, v.sponsorName)).toBe(after);
        expect(b.snapshot().venues['beer-garden'].opStatus).toBe('paused_manual');
        expect(b.claim({ deviceId: 'fan-1', idempotencyKey: 'k1' }).voucher?.voucherId).toBe(v.voucherId);
        expect(b.redeem({ voucherId: v.voucherId, venueId: v.venueId }).duplicate).toBe(true);
        expect(b.snapshot().kpis.verifiedRedemptions).toBe(1);
        expect(b.snapshot().kpis.simulatedRedemptions).toBe(1);
      } finally {
        b.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
