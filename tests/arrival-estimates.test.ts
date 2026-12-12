import { describe, expect, it } from 'vitest';
import { buildArrivalList } from '../src/engine/arrival-estimates';
import { staffArrivalsView, type Grants } from '../server/session';
import type { IssuedVoucher } from '../src/engine/types';

const NOW = 1_800_000_000_000;
const MIN = 60_000;

function v(id: string, o: Partial<IssuedVoucher> = {}): IssuedVoucher {
  return {
    voucherId: id, campaignId: 'c', campNum: 1, venueId: 'bar-a', venueIdx: 0, venueName: 'A', sponsorName: 'S',
    discountPct: 10, discountCapEur: 2, shortCode: `NIB-${id}`, qrPayload: `Q1:${id}`, issuedAtMs: NOW - 5 * MIN,
    expiresAtSec: (NOW + 20 * MIN) / 1000, partySize: 1, status: 'claimed', state: 'active',
    claimedByDeviceId: `dev-${id}`, source: 'observed', ...o,
  } as IssuedVoucher;
}

describe('estimated arrivals (#43)', () => {
  const walk = (x: IssuedVoucher) => (x.claimedByDeviceId === 'dev-unknown' ? null : Number(x.voucherId.split('-')[1] ?? 0));
  const list = buildArrivalList('bar-a', [
    v('soon-6'), // 5 min ago + 6 min walk -> due in 1 min
    v('late-2'), // due 3 min ago -> overdue, not "soon"
    v('later-15'),
    v('unknown', { claimedByDeviceId: 'dev-unknown' }),
    v('r1', { rallyId: 'R', squadId: 'S', rallySize: 2, rallyArrival: { startMs: NOW + MIN, endMs: NOW + 4 * MIN } }),
    v('r2', { rallyId: 'R', squadId: 'S', rallySize: 2, rallyArrival: { startMs: NOW + MIN, endMs: NOW + 4 * MIN }, source: 'simulation' }),
    v('used-1', { status: 'redeemed' }),
    v('exp-1', { expiresAtSec: (NOW - MIN) / 1000 }),
    v('other-1', { venueId: 'bar-b' }),
  ], NOW, walk);

  it('separates overdue and unknown from the next 3 minutes and keeps totals consistent', () => {
    expect(list.summary).toEqual({ total: 6, soon: 3, overdue: 1, unknown: 1, groups: 1 });
    expect(list.arrivals.map((r) => r.bucket)).toEqual(['overdue', 'soon', 'soon', 'soon', 'later', 'unknown']);
    const rally = list.arrivals.filter((r) => r.group);
    expect(rally).toHaveLength(2);
    expect(rally.every((r) => r.group?.label === 'A' && r.group.size === 2 && r.basis === 'rally')).toBe(true);
    expect(rally.map((r) => r.simulated).sort()).toEqual([false, true]);
  });

  it('carries timing only and only to that bar', () => {
    const staffA: Grants = { fanId: 'f', ops: false, venues: ['bar-a'], demo: false };
    const staffB: Grants = { ...staffA, venues: ['bar-b'] };
    expect(staffArrivalsView(staffB, list)).toBeNull();
    expect(staffArrivalsView(null, list)).toBeNull();
    const json = JSON.stringify(staffArrivalsView(staffA, list));
    for (const leak of ['dev-', 'NIB-', 'Q1:', '"R"', '"S"']) expect(json).not.toContain(leak);
  });
});
