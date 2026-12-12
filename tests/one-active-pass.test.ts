import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RadarStore } from '../server/store';
import { FlashActivations } from '../server/flash-activations';

const T0 = 1_800_000_000_000;
const open: Array<{ store: RadarStore; flash: FlashActivations }> = [];
const dirs: string[] = [];

function setup(dbPath = ':memory:', clock = { t: T0 }) {
  const store = new RadarStore({ dbPath, autoTick: false, now: () => clock.t, crowdUptake: false, sensors: false });
  const flash = new FlashActivations(store, { now: () => clock.t, rand: () => 0.5 });
  open.push({ store, flash });
  return { store, flash, clock, advance: (ms: number) => (clock.t += ms) };
}

function live(s: ReturnType<typeof setup>) {
  s.store.conductor('approve_220');
  const d = s.flash.deploy({ kind: 'sampling', jamVenueId: 'bar-nord', spotVenueId: 'motans-bar', durationMin: 15, slots: 5 });
  expect(d.ok).toBe(true);
  return { campaignId: s.store.snapshot().activeCampaign!.campaignId, flashId: d.activation!.id };
}

const flashCommitted = (s: ReturnType<typeof setup>, id: string) =>
  (s.store.db.db.prepare('SELECT committed FROM flash_activations WHERE id = ?').get(id) as { committed: number }).committed;
const holds = (s: ReturnType<typeof setup>) =>
  Number((s.store.plan.db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE effect_key LIKE 'hold:%'").get() as { n: number }).n);

afterEach(() => {
  for (const o of open.splice(0)) {
    o.flash.close();
    o.store.close();
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('one active pass per fan', () => {
  it('regular → flash is refused until the Voucher is redeemed; duplicates and concurrent claims add nothing', () => {
    const s = setup();
    const { flashId } = live(s);
    const first = s.store.claim({ deviceId: 'fan-a', idempotencyKey: 'k1' });
    expect(first.ok).toBe(true);
    const v = first.voucher!;
    // same request again, a fresh key and a burst of concurrent ones: always the original pass
    expect(s.store.claim({ deviceId: 'fan-a', idempotencyKey: 'k1' }).voucher!.voucherId).toBe(v.voucherId);
    const burst = Array.from({ length: 10 }, (_, i) => s.store.claim({ deviceId: 'fan-a', idempotencyKey: `b${i}`, venueId: i % 2 ? 'sunset-bar' : undefined }));
    expect(burst.every((r) => r.voucher?.voucherId === v.voucherId)).toBe(true);
    expect(holds(s)).toBe(1);

    const refused = s.flash.claim('fan-a', flashId);
    expect(refused).toMatchObject({ ok: false, reason: 'ACTIVE_PASS', activePass: { voucherId: v.voucherId } });
    expect(flashCommitted(s, flashId)).toBe(0);
    expect(s.store.plan.budget(`flash-${flashId}`)?.held_cents ?? 0).toBe(0);
    // an unrelated fan is unaffected
    expect(s.flash.claim('fan-b', flashId).ok).toBe(true);

    // an offline scan that synced late still ends the pass, and the fan may take the flash offer
    expect(s.store.redeem({ voucherId: v.voucherId, venueId: v.venueId, offline: true, redeemedAtMs: T0 + 1_000 }).ok).toBe(true);
    expect(s.store.activePassFor('fan-a')).toBeUndefined();
    expect(s.flash.claim('fan-a', flashId).ok).toBe(true);
  });

  it('flash → regular and group are refused until the pass expires; a restart keeps the rule', () => {
    const dir = mkdtempSync(join(tmpdir(), 'one-pass-'));
    dirs.push(dir);
    const dbPath = join(dir, 'radar.db');
    const s = setup(dbPath);
    const { flashId } = live(s);
    const pass = s.flash.claim('fan-a', flashId).pass!;
    expect(s.flash.claim('fan-a', flashId)).toMatchObject({ ok: true, reason: 'ALREADY_CLAIMED', pass: { voucherId: pass.voucherId } });

    // refresh / restart: the pass is reloaded and still blocks a Campaign claim
    open.splice(0).forEach((o) => (o.flash.close(), o.store.close()));
    const r = setup(dbPath, s.clock);
    const before = holds(r);
    expect(r.store.claim({ deviceId: 'fan-a', idempotencyKey: 'x' })).toMatchObject({ ok: false, reason: 'ACTIVE_PASS', activePass: { voucherId: pass.voucherId } });
    expect(holds(r)).toBe(before);

    // a Squad with that fan gets nothing at all (no partial issue, no slots)
    const sq = r.store.createSquad('fan-b', 'B').squad!;
    r.store.joinSquad('fan-a', sq.joinCode, 'A');
    r.store.joinSquad('fan-c', sq.joinCode, 'C');
    const claimedBefore = r.store.snapshot().activeCampaign!.allocations.reduce((n, a) => n + a.claimed, 0);
    expect(r.store.claim({ deviceId: 'fan-b', squadId: sq.squadId }).reason).toBe('MEMBER_HAS_PASS');
    expect(r.store.vouchersForDevice('fan-b')).toHaveLength(0);
    expect(r.store.vouchersForDevice('fan-c')).toHaveLength(0);
    expect(r.store.snapshot().activeCampaign!.allocations.reduce((n, a) => n + a.claimed, 0)).toBe(claimedBefore);
    // an unrelated fan still claims
    expect(r.store.claim({ deviceId: 'fan-d' }).ok).toBe(true);

    // expiry ends it: the fan may claim a Voucher again
    r.advance((pass.expiresAtSec * 1000 - r.clock.t) + 1_000);
    expect(r.store.activePassFor('fan-a')).toBeUndefined();
    expect(r.store.claim({ deviceId: 'fan-a', idempotencyKey: 'y' }).ok).toBe(true);
  });

  it('a simulated demo pass never blocks a real claim', () => {
    const s = setup();
    const { flashId } = live(s);
    expect(s.store.claimDemoPass('fan-a')?.result.ok).toBe(true);
    expect(s.store.activePassFor('fan-a')).toBeUndefined();
    expect(s.flash.claim('fan-a', flashId).ok).toBe(true);
  });
});
