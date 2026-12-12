import { describe, expect, it } from 'vitest';
import { RallyConsent } from '../server/rally-consent';
import type { SquadGroup, VoucherCampaign } from '../src/engine/types';

const T0 = 1_000_000;
const camp = { campaignId: 'c1', status: 'active', expiresAtMs: T0 + 3_600_000, allocations: [{ venueId: 'sunset-bar' }, { venueId: 'beer-garden' }] } as unknown as VoucherCampaign;
const member = (id: string) => ({ memberId: id, displayName: id }) as SquadGroup['members'][number];
const squad = (...ids: string[]) => ({ squadId: 's1', members: ids.map(member) }) as unknown as SquadGroup;

describe('RallyConsent', () => {
  it('needs every member, freezes roster and expires; never leaks IDs', () => {
    const rc = new RallyConsent();
    const sq = squad('a', 'b');
    const v1 = rc.confirm(sq, 'a', camp, { venueId: 'sunset-bar' }, T0);
    expect(v1).toMatchObject({ ok: true, state: 'pending', approvals: 1, needed: 2, youConfirmed: true });
    expect(JSON.stringify(v1)).not.toMatch(/"a"|"b"/);
    expect(rc.ready(sq, camp, 'sunset-bar', T0)).toBe(false);
    // other bar refused once someone else agreed
    expect(rc.confirm(sq, 'b', camp, { venueId: 'beer-garden' }, T0).reason).toBe('VENUE_MISMATCH');
    const v2 = rc.confirm(sq, 'b', camp, { venueId: 'sunset-bar', quoteId: v1.quoteId! }, T0 + 1000);
    expect(v2.state).toBe('ready');
    expect(rc.ready(sq, camp, 'sunset-bar', T0 + 1000)).toBe(true);
    expect(rc.ready(sq, camp, 'beer-garden', T0 + 1000)).toBe(false);
    // membership change voids the quote
    expect(rc.ready(squad('a', 'b', 'c'), camp, 'sunset-bar', T0 + 2000)).toBe(false);
    expect(rc.view(sq, 'a', camp, T0 + 2000).state).toBe('none');
    // expiry
    rc.confirm(sq, 'a', camp, { venueId: 'sunset-bar' }, T0);
    rc.confirm(sq, 'b', camp, { venueId: 'sunset-bar' }, T0);
    expect(rc.ready(sq, camp, 'sunset-bar', T0 + 181_000)).toBe(false);
  });

  it('tells a non-member nothing about the squad, even after a claim', () => {
    const rc = new RallyConsent();
    const sq = { ...squad('a', 'b'), activeRally: { targetVenueId: 'sunset-bar', targetVenueName: 'Sunset', expiresAtSec: T0 / 1000 + 900 } } as unknown as SquadGroup;
    const v = rc.view(sq, 'stranger', camp, T0);
    expect(v).toMatchObject({ ok: false, reason: 'NOT_A_MEMBER', state: 'none', venueId: null, needed: 0, expiresAtMs: null });
  });
});
