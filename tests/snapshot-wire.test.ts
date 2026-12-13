import { describe, expect, it } from 'vitest';
import { RadarStore, newestVisibleVouchers } from '../server/store';
import { filterState, type Grants } from '../server/session';
import { createSnapshotWire, crowdFor } from '../server/snapshot-wire';
import type { IssuedVoucher } from '../src/engine/types';

const peerId = (s: string, m: string) => `member-${s}-${m}`;

describe('broadcast wire (#83)', () => {
  it('each SNAPSHOT frame parses to exactly the filtered view, per role', () => {
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false });
    store.conductor('trigger_surge');
    for (let i = 0; i < 6; i++) store.step(1);
    store.conductor('approve_220');
    for (let k = 0; k < 12; k++) store.claim({ deviceId: `fan-wire-${k}` });
    const sq = store.createSquad('fan-wire-0', 'Ana').squad!;
    store.joinSquad('fan-wire-1', sq.joinCode, 'Radu');
    for (let i = 0; i < 12; i++) store.step(1);
    const state = store.snapshot();
    expect(state.vouchers.length).toBeGreaterThan(5);
    expect(state.crowd).toBeTruthy();

    const venue = state.vouchers[0].venueId;
    const roles: Array<Grants | null> = [
      null,
      { fanId: 'fan-wire-0', ops: false, venues: [], demo: false },
      { fanId: 'fan-wire-3', ops: false, venues: [venue], demo: false },
      { fanId: 'fan-ops', ops: true, venues: [], demo: false },
      { fanId: 'fan-wire-1', ops: true, venues: ['*'], demo: true },
    ];
    const wire = createSnapshotWire(peerId);
    for (const g of roles) {
      const own = g ? store.vouchersForDevice(g.fanId) : [];
      const want = filterState(state, g, own, peerId);
      if (state.crowd) want.crowd = crowdFor(state, g);
      const got = JSON.parse(wire(state, g, own));
      expect(got).toEqual(JSON.parse(JSON.stringify({ type: 'SNAPSHOT', state: want })));
    }
    // fans get the slim crowd grid, ops the whole one
    const fan = JSON.parse(wire(state, roles[1], []));
    expect(fan.state.crowd.camera).toEqual([]);
    expect(fan.state.crowd.fused.length).toBe(state.crowd!.fused.length);
    store.close();
  });

  it('newest visible passes match the old full sort, ties included', () => {
    const now = 10_000_000;
    const all: IssuedVoucher[] = Array.from({ length: 900 }, (_, i) => ({
      voucherId: `v${i}`,
      issuedAtMs: now - Math.floor((i * 7919) % 400) * 1000,
      status: i % 9 === 0 ? 'expired' : 'issued',
      expiresAtSec: (now - (i % 3) * 20 * 60_000) / 1000,
    }) as unknown as IssuedVoucher);
    const old = all
      .filter((v) => v.status !== 'expired' || now - v.expiresAtSec * 1000 < 30 * 60_000)
      .sort((a, b) => b.issuedAtMs - a.issuedAtMs)
      .slice(0, 600);
    expect(newestVisibleVouchers(all, now, 600).map((v) => v.voucherId)).toEqual(old.map((v) => v.voucherId));
  });
});
