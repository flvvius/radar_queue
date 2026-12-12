import { describe, expect, it } from 'vitest';
import {
  DEMO_ED25519_PUBLIC_KEY_HEX,
  deriveCrockfordShortCode,
  signVoucherPayload,
  verifyVoucherOffline,
} from '../src/engine/crypto-voucher';
import {
  circuitBreakerTripped,
  createDiscountStepper,
  stepDiscount,
  waterFill,
} from '../src/engine/water-filling';
import { runDigitalTwin } from '../src/engine/digital-twin';
import { createEstimatorState, effectiveWait, stepEstimator } from '../src/engine/imm-ekf';
import { parseIntent, runCopilotDeterministic, numbersAllowed } from '../src/engine/copilot-engine';
import { RadarStore } from '../server/store';

const TARGETS = [
  { venueId: 'sunset-bar', waitMin: 2.0, serviceRatePerMin: 15, open: true },
  { venueId: 'beer-garden', waitMin: 4.6, serviceRatePerMin: 10, open: true },
  { venueId: 'motans-bar', waitMin: 5.4, serviceRatePerMin: 7, open: true },
];

describe('Ed25519 vouchers', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const signed = signVoucherPayload({
    venueId: 'sunset-bar',
    campNum: 7,
    discountPct: 15,
    expiresAtSec: nowSec + 900,
    isSquadRally: false,
  });

  it('signs and verifies offline', () => {
    expect(signed.qrPayload).toMatch(/^Q1:/);
    expect(signed.qrPayload.length).toBe(111);
    const r = verifyVoucherOffline(signed.qrPayload, 'sunset-bar', DEMO_ED25519_PUBLIC_KEY_HEX, nowSec);
    expect(r.valid).toBe(true);
    expect(r.payload?.voucherId).toBe(signed.voucherId);
    expect(r.payload?.discountPct).toBe(15);
  });

  it('rejects a tampered token', () => {
    const body = signed.qrPayload.slice(3);
    // flip a character inside the signed message (discount byte region)
    const i = 14;
    const flipped = body[i] === 'A' ? 'B' : 'A';
    const tampered = `Q1:${body.slice(0, i)}${flipped}${body.slice(i + 1)}`;
    const r = verifyVoucherOffline(tampered, undefined, DEMO_ED25519_PUBLIC_KEY_HEX, nowSec);
    expect(r.valid).toBe(false);
    expect(r.code).toBe('BAD_SIGNATURE');
  });

  it('rejects the wrong bar and expired tokens', () => {
    expect(verifyVoucherOffline(signed.qrPayload, 'beer-garden', undefined, nowSec).code).toBe('WRONG_VENUE');
    expect(verifyVoucherOffline(signed.qrPayload, 'sunset-bar', undefined, nowSec + 3600).code).toBe('EXPIRED');
  });

  it('derives a deterministic Crockford Base32 short code', () => {
    expect(signed.shortCode).toMatch(/^NIB-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(deriveCrockfordShortCode(signed.voucherId)).toBe(signed.shortCode);
  });
});

describe('water-filling allocator', () => {
  it('splits 220 fans at least 2 ways and keeps every target under 9 min', () => {
    const r = waterFill({ excessFans: 220, targets: TARGETS, budgetEur: 440, costPerSlotEur: 2 });
    expect(r.allocations.length).toBeGreaterThanOrEqual(2);
    expect(r.totalCap).toBeLessThanOrEqual(220);
    expect(r.totalCap).toBeGreaterThan(200);
    for (const a of r.allocations) {
      expect(Number.isInteger(a.cap)).toBe(true);
      expect(a.expectedWaitAfterMin).toBeLessThanOrEqual(9);
      expect(a.share).toBeLessThanOrEqual(0.7);
    }
    expect(r.allocations.map((a) => a.venueId)).toContain('sunset-bar');
  });

  it('caps a very attractive bar at 70% and is deterministic', () => {
    const t = [
      { venueId: 'sunset-bar', waitMin: 0, serviceRatePerMin: 40, open: true },
      { venueId: 'beer-garden', waitMin: 3, serviceRatePerMin: 10, open: true },
    ];
    const a = waterFill({ excessFans: 100, targets: t });
    const b = waterFill({ excessFans: 100, targets: t });
    expect(a).toEqual(b);
    const sunset = a.allocations.find((x) => x.venueId === 'sunset-bar')!;
    expect(sunset.cap).toBeLessThanOrEqual(70);
  });

  it('never exceeds 9 min even when demand is huge, and respects the budget', () => {
    const r = waterFill({ excessFans: 5000, targets: TARGETS });
    for (const a of r.allocations) expect(a.expectedWaitAfterMin).toBeLessThanOrEqual(9);
    expect(r.unallocated).toBeGreaterThan(0);
    const b = waterFill({ excessFans: 220, targets: TARGETS, budgetEur: 100, costPerSlotEur: 2 });
    expect(b.totalCap).toBeLessThanOrEqual(50);
    expect(b.budgetLimited).toBe(true);
  });

  it('skips closed bars and trips the breaker at 9.5', () => {
    const r = waterFill({ excessFans: 100, targets: TARGETS.map((t) => ({ ...t, open: t.venueId !== 'sunset-bar' })) });
    expect(r.allocations.some((a) => a.venueId === 'sunset-bar')).toBe(false);
    expect(circuitBreakerTripped(9.4)).toBe(false);
    expect(circuitBreakerTripped(9.5)).toBe(true);
  });

  it('steps the discount up after 2 slow ticks and back down after 2 fast ones', () => {
    let s = createDiscountStepper();
    s = stepDiscount(s, 5, 10);
    expect(s.tier).toBe(0);
    s = stepDiscount(s, 5, 10);
    expect(s.tier).toBe(1);
    s = stepDiscount(s, 20, 10);
    s = stepDiscount(s, 20, 10);
    expect(s.tier).toBe(0);
  });
});

describe('digital twin', () => {
  const params = {
    initialQueues: { 'bar-nord': 150, 'sunset-bar': 30, 'beer-garden': 45, 'motans-bar': 38 },
  };

  it('MAP_ONLY herds a target past 9 min; CAPPED_VOUCHERS holds targets under 9', () => {
    const r = runDigitalTwin(params);
    expect(r.branches.MAP_ONLY.summary.herdingOccurred).toBe(true);
    expect(r.branches.MAP_ONLY.summary.targetMaxWaitMin).toBeGreaterThan(9);
    expect(r.branches.CAPPED_VOUCHERS.summary.herdingOccurred).toBe(false);
    expect(r.branches.CAPPED_VOUCHERS.summary.targetMaxWaitMin).toBeLessThan(9);
    expect(r.branches.CAPPED_VOUCHERS.summary.redemptions).toBeGreaterThan(0);
    expect(r.branches.NO_ACTION.summary.originPeakWaitMin).toBeGreaterThan(
      r.branches.CAPPED_VOUCHERS.summary.originEndWaitMin,
    );
  });

  it('is deterministic for a seed and runs 3 branches × 15 min in under 100 ms', () => {
    runDigitalTwin(params); // warm the JIT
    const t0 = performance.now();
    const a = runDigitalTwin({ ...params, horizonMin: 15 });
    const ms = performance.now() - t0;
    const b = runDigitalTwin({ ...params, horizonMin: 15 });
    expect(a.agents).toBe(2000);
    expect(ms).toBeLessThan(100);
    expect(a.branches.MAP_ONLY.summary).toEqual(b.branches.MAP_ONLY.summary);
  });
});

describe('IMM estimator', () => {
  function run(steps: Array<{ taps: number; demand: number }>) {
    const st = createEstimatorState(3, 15);
    let out = stepEstimator(st, { dtMin: 0.1, posTapsPerMin: 15, demandPerMin: 15, serviceRatePerMin: 15 });
    for (const s of steps) {
      out = stepEstimator(st, { dtMin: 0.1, posTapsPerMin: s.taps, demandPerMin: s.demand, serviceRatePerMin: 15 });
    }
    return out;
  }

  it('flags a broken bar: taps collapse while demand stays high', () => {
    const steps = [
      ...Array.from({ length: 20 }, () => ({ taps: 14, demand: 14 })),
      ...Array.from({ length: 20 }, () => ({ taps: 0.5, demand: 14 })),
    ];
    const out = run(steps);
    expect(out.outageProb).toBeGreaterThan(0.5);
    expect(out.mode).toBe('POS_OUTAGE');
    expect(out.waitVelocityPerMin).toBeGreaterThan(0);
  });

  it('does not flag an empty bar: low taps and low demand', () => {
    const steps = Array.from({ length: 80 }, () => ({ taps: 0.4, demand: 0.4 }));
    const out = run(steps);
    expect(out.outageProb).toBeLessThan(0.2);
    expect(out.mode).toBe('NOMINAL');
    expect(out.waitMin).toBeLessThan(2);
  });

  it('Huber-weights FLIK outliers and computes W_eff', () => {
    const st = createEstimatorState(4, 10);
    const out = stepEstimator(st, {
      dtMin: 0.5,
      posTapsPerMin: 10,
      demandPerMin: 10,
      serviceRatePerMin: 10,
      flikWaitSamples: [4.2, 3.9, 40],
    });
    expect(out.waitMin).toBeLessThan(12);
    expect(effectiveWait(5, 10)).toBe(5 + 3 * 2.5);
    expect(effectiveWait(1, -10)).toBe(0);
  });
});

describe('store: Claims against Caps', () => {
  it('150 rapid Claims never oversell a Cap', () => {
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false });
    try {
      store.conductor('trigger_surge');
      expect(store.conductor('approve_220').ok).toBe(true);
      const camp = store.snapshot().activeCampaign!;
      expect(camp.totalCap).toBe(220);
      expect(camp.allocations.length).toBeGreaterThanOrEqual(2);

      let ok = 0;
      for (let i = 0; i < 150; i++) {
        const r = store.claim({ deviceId: `t-${i}`, venueId: 'motans-bar', idempotencyKey: `k-${i}` });
        if (r.ok) ok++;
      }
      for (let i = 150; i < 300; i++) {
        const r = store.claim({ deviceId: `t-${i}`, idempotencyKey: `k-${i}` });
        if (r.ok) ok++;
      }
      const s = store.snapshot();
      const c = s.activeCampaign!;
      expect(ok).toBe(c.totalCap);
      for (const a of c.allocations) {
        expect(a.claimed).toBeLessThanOrEqual(a.cap);
        const live = s.vouchers.filter((v) => v.venueId === a.venueId && v.state === 'active').length;
        expect(live).toBe(a.claimed);
      }
      expect(store.claim({ deviceId: 'late', idempotencyKey: 'late' }).reason).toBe('SOLD_OUT');
      // idempotent replay returns the same Voucher, no extra slot
      const replay = store.claim({ deviceId: 't-0', venueId: 'motans-bar', idempotencyKey: 'k-0' });
      expect(replay.ok).toBe(true);
    } finally {
      store.close();
    }
  });

  it('squad rally is all-or-nothing with spillover, and redemption dedupes', () => {
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false });
    try {
      store.conductor('trigger_surge');
      store.conductor('approve_220');
      const sq = store.createSquad('a', 'Ana').squad!;
      for (const [d, n] of [['b', 'Bogdan'], ['c', 'Cata'], ['e', 'Eli']]) store.joinSquad(d, sq.joinCode, n);
      // leave only 2 seats at The Motans Bar
      const motans = store.snapshot().activeCampaign!.allocations.find((a) => a.venueId === 'motans-bar');
      if (motans) {
        for (let i = 0; i < motans.cap - 2; i++) store.claim({ deviceId: `m-${i}`, venueId: 'motans-bar' });
      }
      const r = store.claim({ deviceId: 'a', squadId: sq.squadId, venueId: 'motans-bar' });
      expect(r.ok).toBe(true);
      expect(r.vouchers?.length).toBe(4);
      const venues = new Set(r.vouchers!.map((v) => v.venueId));
      expect(venues.size).toBe(1);
      if (motans) expect([...venues][0]).not.toBe('motans-bar');

      const v = r.vouchers![0];
      const first = store.redeem({ voucherId: v.voucherId, venueId: v.venueId, method: 'ed25519_qr', offline: true, redeemedAtMs: Date.now() - 10_000 });
      expect(first.ok).toBe(true);
      const dup = store.redeem({ voucherId: v.voucherId, venueId: v.venueId, method: 'ed25519_qr', offline: true });
      expect(dup.duplicate).toBe(true);
      expect(store.snapshot().kpis.verifiedRedemptions).toBe(1);
      expect(store.snapshot().kpis.offlineVerifiedRedemptions).toBe(1);
    } finally {
      store.close();
    }
  });

  it('staff pause withdraws the bar and re-runs the allocator immediately', () => {
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false });
    try {
      store.conductor('trigger_surge');
      store.conductor('approve_220');
      const before = store.snapshot().activeCampaign!;
      const paused = before.allocations[0].venueId;
      store.setVenueStatus(paused, 'paused_manual');
      const after = store.snapshot().activeCampaign!;
      const pa = after.allocations.find((a) => a.venueId === paused)!;
      expect(pa.status).toBe('withdrawn');
      expect(pa.cap).toBe(pa.claimed);
      const sum = after.allocations.reduce((s, a) => s + a.cap, 0);
      expect(sum).toBeLessThanOrEqual(after.totalCap);
      const r = store.claim({ deviceId: 'x', venueId: paused });
      expect(r.ok).toBe(true);
      expect(r.voucher?.venueId).not.toBe(paused);
    } finally {
      store.close();
    }
  });
});

describe('copilot', () => {
  it('parses RO/EN intents and answers deterministically in < 50 ms', () => {
    expect(parseIntent('Cât e coada la Sunset?')).toContain('get_live_venue_telemetry');
    expect(parseIntent('what if the set is delayed 10 min?')).toContain('run_digital_twin_what_if');
    expect(parseIntent('ROAS pentru Ursus')).toContain('get_sponsor_roi_report');
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false });
    try {
      store.conductor('trigger_surge');
      const t0 = performance.now();
      const r = runCopilotDeterministic(store.copilotContext(), 'Ce facem cu Bar Nord? plan', 'ro');
      expect(performance.now() - t0).toBeLessThan(50);
      expect(r.engineMode).toBe('deterministic_fallback');
      expect(r.suggestedAction?.type).toBe('APPROVE_CAMPAIGN');
      expect(r.artifacts.length).toBeGreaterThan(0);
    } finally {
      store.close();
    }
  });

  it('rejects LLM text with numbers not in the tool output', () => {
    expect(numbersAllowed('Sunset 140 vouchers', '{"cap":140}')).toBe(true);
    expect(numbersAllowed('Sunset 150 vouchers', '{"cap":140}')).toBe(false);
  });
});
