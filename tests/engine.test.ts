import { describe, expect, it } from 'vitest';
import { normalizeShortCode, verifyVoucherOffline } from '../src/engine/crypto-voucher';
import { createVoucherCrypto, tamperToken } from '../server/crypto-secrets';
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
import { readFileSync } from 'node:fs';
import { NIBIRU_VENUES, walkMetersBetween } from '../src/engine/nibiru-venues';
import { SITE_VENUE_ACCESS, SITE_WALK_ENDS } from '../src/engine/site-geo.generated';

const VENUE_KIND: Record<string, string> = Object.fromEntries(NIBIRU_VENUES.map((v) => [v.id, v.kind]));

const TARGETS = [
  { venueId: 'sunset-bar', waitMin: 2.0, serviceRatePerMin: 15, open: true },
  { venueId: 'beer-garden', waitMin: 4.6, serviceRatePerMin: 10, open: true },
  { venueId: 'motans-bar', waitMin: 5.4, serviceRatePerMin: 7, open: true },
];

function memSecrets() {
  const m = new Map<string, string>();
  return { getSecret: (k: string) => m.get(k) ?? null, setSecret: (k: string, v: string) => void m.set(k, v), m };
}

describe('Ed25519 vouchers', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const secrets = memSecrets();
  const vc = createVoucherCrypto(secrets, {});
  const DEMO_ED25519_PUBLIC_KEY_HEX = vc.publicKeyHex;
  const signed = vc.signVoucher({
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
    expect(verifyVoucherOffline(signed.qrPayload, 'beer-garden', vc.publicKeyHex, nowSec).code).toBe('WRONG_VENUE');
    expect(verifyVoucherOffline(signed.qrPayload, 'sunset-bar', vc.publicKeyHex, nowSec + 3600).code).toBe('EXPIRED');
  });

  it('derives a deterministic Crockford Base32 short code', () => {
    expect(signed.shortCode).toMatch(/^NIB-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(vc.deriveShortCode(signed.voucherId)).toBe(signed.shortCode);
    expect(normalizeShortCode(' nib ' + signed.shortCode.slice(4).toLowerCase())).toBe(signed.shortCode);
  });

  it('keeps secrets server-side: generated once, persisted, never the leaked key', () => {
    const again = createVoucherCrypto(secrets, {});
    expect(again.publicKeyHex).toBe(vc.publicKeyHex);
    expect(secrets.m.get('VOUCHER_SIGNING_KEY_HEX')).not.toBe('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
    const leaked = createVoucherCrypto(memSecrets(), {
      VOUCHER_SIGNING_KEY_HEX: '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
    });
    expect(leaked.publicKeyHex).not.toBe('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
    const other = createVoucherCrypto(memSecrets(), {});
    expect(verifyVoucherOffline(signed.qrPayload, 'sunset-bar', other.publicKeyHex, nowSec).code).toBe('BAD_SIGNATURE');
    expect(verifyVoucherOffline(tamperToken(signed.qrPayload), 'sunset-bar', vc.publicKeyHex, nowSec).code).toBe('BAD_SIGNATURE');
    const sig = vc.signPoster('bar-nord', 'p1');
    expect(vc.verifyPoster('bar-nord', 'p1', sig)).toBe(true);
    expect(vc.verifyPoster('sunset-bar', 'p1', sig)).toBe(false);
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

  it('one extra fan still gets a place when two bars are free', () => {
    const r = waterFill({ excessFans: 1, targets: TARGETS });
    expect(r.totalCap).toBe(1);
    expect(r.unallocated).toBe(0);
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

  it('only sends fans to a vendor of the same category as the origin', () => {
    const withCategory = TARGETS.map((t) => ({ ...t, category: VENUE_KIND[t.venueId] }));
    // an idle, fast food stand must never absorb a drinks queue (and vice versa)
    const idleFood = { venueId: 'food-court', waitMin: 0, serviceRatePerMin: 40, open: true, category: 'food' };
    const drinks = waterFill({ excessFans: 200, targets: [...withCategory, idleFood], originCategory: 'bar' });
    expect(drinks.totalCap).toBeGreaterThan(0);
    for (const a of drinks.allocations) expect(VENUE_KIND[a.venueId]).toBe('bar');
    const food = waterFill({ excessFans: 50, targets: [...withCategory, idleFood], originCategory: 'food' });
    expect(food.allocations.map((a) => a.venueId)).toEqual(['food-court']);
    // the live store plans the Origin's surplus onto same-category Target venues only
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false });
    try {
      const plan = store.planPreview(120)!;
      expect(plan.allocations.length).toBeGreaterThan(0);
      for (const a of plan.allocations) expect(VENUE_KIND[a.venueId]).toBe(VENUE_KIND[plan.originVenueId]);
    } finally {
      store.close();
    }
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
    // Best of 3: one run can lose a scheduler slice to other test workers.
    let ms = Infinity;
    let a!: ReturnType<typeof runDigitalTwin>;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      a = runDigitalTwin({ ...params, horizonMin: 15 });
      ms = Math.min(ms, performance.now() - t0);
    }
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
      // Best of 3: one run can lose a scheduler slice to other test workers.
      let ms = Infinity;
      let r!: ReturnType<typeof runCopilotDeterministic>;
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        r = runCopilotDeterministic(store.copilotContext(), 'Ce facem cu Bar Nord? plan', 'ro');
        ms = Math.min(ms, performance.now() - t0);
      }
      expect(ms).toBeLessThan(50);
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

describe('demo numbers (scripted surge, SIM_SPEED 6, 1 s ticks)', () => {
  const BARS = ['sunset-bar', 'beer-garden', 'motans-bar'];
  function run(approveAtSec: number | null, seconds = 150) {
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false, simSpeed: 6 });
    let nordPeak = 0;
    let nordAfterPlanMin = Infinity;
    let targetMax = 0;
    try {
      store.conductor('trigger_surge');
      for (let t = 1; t <= seconds; t++) {
        if (t === approveAtSec) expect(store.conductor('approve_220').ok).toBe(true);
        store.step(1);
        const s = store.snapshot();
        nordPeak = Math.max(nordPeak, s.venues['bar-nord'].effectiveWaitMin);
        if (approveAtSec !== null && t > 90) nordAfterPlanMin = Math.min(nordAfterPlanMin, s.venues['bar-nord'].effectiveWaitMin);
        for (const id of BARS) targetMax = Math.max(targetMax, s.venues[id].effectiveWaitMin);
      }
      return { nordPeak, nordAfterPlanMin, targetMax, final: store.snapshot() };
    } finally {
      store.close();
    }
  }

  it('without action Bar Nord passes 22 min within 90 s real time', () => {
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false, simSpeed: 6 });
    try {
      store.conductor('trigger_surge');
      let peak = 0;
      for (let t = 1; t <= 90; t++) {
        store.step(1);
        peak = Math.max(peak, store.snapshot().venues['bar-nord'].effectiveWaitMin);
      }
      expect(peak).toBeGreaterThanOrEqual(22);
      const s = store.snapshot();
      // modelled revenue at risk: a few €k/h, not tens of thousands
      expect(s.kpis.atRiskGmvEurPerHr).toBeGreaterThan(2000);
      expect(s.kpis.atRiskGmvEurPerHr).toBeLessThan(12000);
      expect(s.venues['bar-nord'].atRiskGmvEurPerHr).toBeLessThan(7000);
    } finally {
      store.close();
    }
  });

  it('the capped plan brings Bar Nord down and keeps every Target bar under 9 min', () => {
    const r = run(15);
    expect(r.nordPeak).toBeGreaterThanOrEqual(22);
    expect(r.nordAfterPlanMin).toBeLessThan(15);
    expect(r.targetMax).toBeLessThan(9);
    const c = r.final.activeCampaign!;
    expect(c.allocations.every((a) => a.status !== 'withdrawn')).toBe(true);
    for (const a of c.allocations) {
      expect(a.expectedWaitAfterMin).toBeLessThan(9);
      expect(a.claimed + a.redeemed).toBeLessThanOrEqual(a.cap);
    }
  });

  it('walks between Promenade bars take 1-4 min, and the plan exposes walk time separately', () => {
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false });
    try {
      store.conductor('trigger_surge');
      const c = store.snapshot().proposedCampaign!;
      for (const a of c.allocations) {
        expect(a.walkMin).toBeGreaterThanOrEqual(1);
        expect(a.walkMin).toBeLessThanOrEqual(4);
        expect(a.walkMeters).toBeLessThan(300);
        expect(a.tripWaitMin).toBeCloseTo(a.walkMin + a.expectedWaitAfterMin, 1);
      }
      expect(c.allocations.find((a) => a.venueId === 'sunset-bar')?.walkMeters).toBe(walkMetersBetween('bar-nord', 'sunset-bar'));
    } finally {
      store.close();
    }
  });

  it('one display wait everywhere, and the live discount + cap in RON', () => {
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false });
    try {
      store.conductor('trigger_surge');
      store.conductor('approve_220');
      for (let t = 0; t < 5; t++) store.step(1);
      const s = store.snapshot();
      const c = s.activeCampaign!;
      expect(c.originCurrentWaitMin).toBe(s.venues['bar-nord'].effectiveWaitMin);
      expect(c.originForecastNoActionMin).toBe(s.venues['bar-nord'].waitForecastT15NoAction);
      for (const a of c.allocations) expect(a.currentWaitMin).toBe(s.venues[a.venueId].effectiveWaitMin);
      expect(c.discountPct).toBe(10);
      expect(c.allocations.every((a) => a.discountPct === c.discountPct)).toBe(true);
      expect(c.discountCapRon).toBe(7.5);
      expect(s.kpis.worstWaitMin).toBe(Math.round(Math.max(...Object.entries(s.venues).filter(([id, v]) => (VENUE_KIND[id] === 'bar' || VENUE_KIND[id] === 'food') && v.opStatus === 'open' && v.severity !== 'paused' && v.severity !== 'outage').map(([, v]) => v.effectiveWaitMin)) * 10) / 10);
    } finally {
      store.close();
    }
  });

  it('calm forecast stays near the current wait instead of dropping to 0', () => {
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false });
    try {
      store.conductor('reset_calm');
      for (let t = 0; t < 60; t++) store.step(1);
      const s = store.snapshot();
      for (const id of ['bar-nord', ...BARS]) {
        const v = s.venues[id];
        expect(v.effectiveWaitMin).toBeGreaterThanOrEqual(1);
        expect(v.waitForecastT15NoAction).toBeGreaterThanOrEqual(1);
        expect(Math.abs(v.waitForecastT15NoAction - v.effectiveWaitMin)).toBeLessThanOrEqual(2);
      }
    } finally {
      store.close();
    }
  });
});

describe('Voucher lifecycle, Squad Rally and server-side signing', () => {
  it('Claimed -> Redeemed (via offline) or Expired, and Expired gives the slot back', () => {
    let now = Date.now();
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false, now: () => now, crowdUptake: false });
    try {
      store.conductor('trigger_surge');
      store.conductor('approve_220');
      const a = store.claim({ deviceId: 'd1', venueId: 'sunset-bar' }).voucher!;
      const b = store.claim({ deviceId: 'd2', venueId: 'sunset-bar' }).voucher!;
      expect(a.status).toBe('claimed');
      expect(a.partySize).toBe(1);
      const r = store.redeem({ voucherId: a.voucherId, venueId: 'sunset-bar', offline: true });
      expect(r.voucher?.status).toBe('redeemed');
      expect(r.voucher?.redeemedVia).toBe('offline');
      const alloc = () => store.snapshot().activeCampaign!.allocations.find((x) => x.venueId === 'sunset-bar')!;
      expect(alloc().claimed).toBe(1);
      expect(alloc().redeemed).toBe(1);
      now = b.expiresAtSec * 1000 + 60_000; // deadline = walk + buffer (redemption-window.ts)
      store.step(1);
      expect(store.snapshot().vouchers.find((v) => v.voucherId === b.voucherId)?.status).toBe('expired');
      expect(alloc().claimed).toBe(0);
      expect(alloc().redeemed).toBe(1);
    } finally {
      store.close();
    }
  });

  it('Squad Rally issues exactly one single-fan Voucher per member, all at one bar', () => {
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false, crowdUptake: false });
    try {
      store.conductor('trigger_surge');
      store.conductor('approve_220');
      const sq = store.createSquad('a', 'Ana').squad!;
      for (const [d, n] of [['b', 'Bogdan'], ['c', 'Cata']]) store.joinSquad(d, sq.joinCode, n);
      const r = store.claim({ deviceId: 'a', squadId: sq.squadId, partySize: 8 });
      expect(r.ok).toBe(true);
      expect(r.vouchers?.length).toBe(3);
      expect(new Set(r.vouchers!.map((v) => v.claimedByDeviceId))).toEqual(new Set(['a', 'b', 'c']));
      expect(r.vouchers!.every((v) => v.partySize === 1 && v.rallySize === 3 && v.rallyId === r.vouchers![0].rallyId)).toBe(true);
      expect(store.claim({ deviceId: 'stranger', squadId: sq.squadId }).reason).toBe('NOT_A_MEMBER');
    } finally {
      store.close();
    }
  });

  it('staff demo tokens and poster links are signed on the server', () => {
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false });
    try {
      const pk = store.snapshot().ed25519PublicKeyHex;
      const t = store.demoTokens('sunset-bar');
      expect(t.ok).toBe(true);
      const nowSec = Math.floor(Date.now() / 1000);
      expect(verifyVoucherOffline(t.valid!.qrPayload, 'sunset-bar', pk, nowSec).valid).toBe(true);
      expect(verifyVoucherOffline(t.tampered!.qrPayload, 'sunset-bar', pk, nowSec).code).toBe('BAD_SIGNATURE');
      expect(verifyVoucherOffline(t.wrongBar!.qrPayload, 'sunset-bar', pk, nowSec).code).toBe('WRONG_VENUE');
      expect(store.redeem({ qrPayload: t.valid!.qrPayload, venueId: 'sunset-bar' }).ok).toBe(true);
      expect(store.snapshot().kpis.verifiedRedemptions).toBe(0); // demo tokens stay out of Live figures
      const link = store.posterLink('beer-garden');
      expect(link.path).toMatch(/^\/z\/beer-garden\?p=poster-demo&s=[0-9a-f]{16}$/);
      expect(store.checkin({ deviceId: 'dev', zoneId: 'beer-garden', posterId: link.posterId, sig: link.sig }).ok).toBe(true);
      expect(store.checkin({ deviceId: 'dev2', zoneId: 'beer-garden', posterId: 'x', sig: link.sig }).error).toBe('BAD_SIGNATURE');
    } finally {
      store.close();
    }
  });

  it('the browser module exports no signing function or secret', async () => {
    const mod = (await import('../src/engine/crypto-voucher')) as Record<string, unknown>;
    for (const k of ['signVoucherPayload', 'signPosterSig', 'verifyPosterSig', 'deriveCrockfordShortCode', 'DEMO_ED25519_PUBLIC_KEY_HEX']) {
      expect(mod[k]).toBeUndefined();
    }
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../src/engine/crypto-voucher.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/9d61b19d|hmac-secret|PRIVKEY/i);
  });
});
describe('real site map', () => {
  it('pins every venue to an official Nibiru feature inside the site', () => {
    for (const v of NIBIRU_VENUES) {
      expect(v.mapFeatureIds.length, v.id).toBeGreaterThan(0);
      expect(v.lat, v.id).toBeGreaterThan(43.96);
      expect(v.lat, v.id).toBeLessThan(43.97);
      expect(v.lng, v.id).toBeGreaterThan(28.638);
      expect(v.lng, v.id).toBeLessThan(28.65);
      expect(v.svgX, v.id).toBeGreaterThan(0);
      expect(v.svgX, v.id).toBeLessThan(344);
      expect(v.svgY, v.id).toBeGreaterThan(0);
      expect(v.svgY, v.id).toBeLessThan(560);
    }
  });

  it('walks along real paths: symmetric and never shorter than a straight line', () => {
    const site = JSON.parse(readFileSync('public/site/nibiru-site.json', 'utf8')) as { paths: Record<string, number[]> };
    const end = (id: string) => SITE_VENUE_ACCESS[id.split(':')[0]].points.find((p) => p.id === id)!;
    for (const a of NIBIRU_VENUES) {
      expect(walkMetersBetween(a.id, a.id)).toBe(0);
      for (const b of NIBIRU_VENUES) {
        if (a.id === b.id) continue;
        const m = walkMetersBetween(a.id, b.id);
        expect(m).toBe(walkMetersBetween(b.id, a.id));
        // Routes run approach to approach (#9), not label to label: measure against the endpoints used.
        const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
        const [p, q] = SITE_WALK_ENDS[key].map(end);
        const line = site.paths[key];
        expect(Math.hypot(line[0] - p.x, line[1] - p.z), key).toBeLessThan(0.2);
        expect(Math.hypot(line[line.length - 2] - q.x, line[line.length - 1] - q.z), key).toBeLessThan(0.2);
        const straight = Math.hypot(p.x - q.x, p.z - q.z);
        expect(m, `${a.id} -> ${b.id}`).toBeGreaterThanOrEqual(straight - 1);
        expect(m, `${a.id} -> ${b.id}`).toBeLessThan(straight * 2.2 + 60);
      }
    }
  });
});
