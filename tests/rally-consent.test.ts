import { describe, expect, it } from 'vitest';
import { RALLY_VOTE_WINDOW_MS, RallyConsent } from '../server/rally-consent';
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

  it('vote invite: ballots never count as consent; one current ballot each; winner goes to confirm', () => {
    const rc = new RallyConsent();
    const sq = squad('a', 'b', 'c');
    const v0 = rc.confirm(sq, 'a', camp, { venueId: 'sunset-bar', vote: true }, T0);
    expect(v0).toMatchObject({ ok: true, state: 'voting', approvals: 0, youConfirmed: false });
    expect(v0.vote!.options.map((o) => o.venueId)).toEqual(['sunset-bar', 'beer-garden']);
    const q = v0.quoteId!;
    // a confirm during the vote is refused and claims nothing
    expect(rc.confirm(sq, 'b', camp, { venueId: 'sunset-bar', quoteId: q }, T0).reason).toBe('VOTE_OPEN');
    // simultaneous + retried + changed ballots: still one per member
    rc.vote(sq, 'a', camp, { quoteId: q, venueId: 'sunset-bar' }, T0 + 1);
    rc.vote(sq, 'b', camp, { quoteId: q, venueId: 'sunset-bar' }, T0 + 1);
    rc.vote(sq, 'b', camp, { quoteId: q, venueId: 'sunset-bar' }, T0 + 2);
    const vb = rc.vote(sq, 'b', camp, { quoteId: q, venueId: 'beer-garden' }, T0 + 3);
    expect(vb.vote).toMatchObject({ voted: 2, needed: 3, yourChoice: 'beer-garden', outcome: 'open' });
    expect(vb.vote!.options.map((o) => o.votes)).toEqual([1, 1]);
    expect(rc.ready(sq, camp, 'sunset-bar', T0 + 3)).toBe(false);
    expect(rc.vote(sq, 'a', camp, { quoteId: q, venueId: 'nope' }, T0 + 3).reason).toBe('UNKNOWN_VENUE');
    // a refresh sees the same tally and the caller's own choice only
    const refreshed = rc.view(sq, 'a', camp, T0 + 4);
    expect(refreshed.vote).toMatchObject({ voted: 2, yourChoice: 'sunset-bar' });
    expect(JSON.stringify(refreshed)).not.toMatch(/"a"|"b"|"c"/);
    // last ballot closes it with a winner and a fresh quote
    const vc = rc.vote(sq, 'c', camp, { quoteId: q, venueId: 'beer-garden' }, T0 + 5);
    expect(vc).toMatchObject({ state: 'pending', venueId: 'beer-garden', approvals: 0 });
    expect(vc.vote).toMatchObject({ outcome: 'winner', winnerVenueId: 'beer-garden' });
    expect(vc.quoteId).not.toBe(q);
    expect(rc.vote(sq, 'a', camp, { quoteId: vc.quoteId!, venueId: 'sunset-bar' }, T0 + 6).reason).toBe('VOTE_CLOSED');
    // everyone still confirms the winner before any claim
    for (const id of ['a', 'b']) rc.confirm(sq, id, camp, { venueId: 'beer-garden', quoteId: vc.quoteId! }, T0 + 7);
    expect(rc.ready(sq, camp, 'beer-garden', T0 + 7)).toBe(false);
    rc.confirm(sq, 'c', camp, { venueId: 'beer-garden', quoteId: vc.quoteId! }, T0 + 8);
    expect(rc.ready(sq, camp, 'beer-garden', T0 + 8)).toBe(true);
  });

  it('vote invite: tie, no votes and roster change never pick a bar', () => {
    const rc = new RallyConsent();
    const sq = squad('a', 'b');
    const q = rc.confirm(sq, 'a', camp, { venueId: 'sunset-bar', vote: true }, T0).quoteId!;
    rc.vote(sq, 'a', camp, { quoteId: q, venueId: 'sunset-bar' }, T0);
    const tie = rc.vote(sq, 'b', camp, { quoteId: q, venueId: 'beer-garden' }, T0);
    expect(tie).toMatchObject({ state: 'no_decision', venueId: 'sunset-bar' });
    expect(tie.vote).toMatchObject({ outcome: 'tie', winnerVenueId: null });
    expect(rc.ready(sq, camp, 'sunset-bar', T0)).toBe(false);
    expect(rc.ready(sq, camp, 'beer-garden', T0)).toBe(false);
    // a new invite (vote off) replaces the finished one
    expect(rc.confirm(sq, 'b', camp, { venueId: 'beer-garden' }, T0 + 1)).toMatchObject({ state: 'pending', vote: null, approvals: 1 });

    const rc2 = new RallyConsent();
    rc2.confirm(sq, 'a', camp, { venueId: 'sunset-bar', vote: true }, T0);
    expect(rc2.view(sq, 'b', camp, T0 + RALLY_VOTE_WINDOW_MS).vote).toMatchObject({ outcome: 'no_votes', winnerVenueId: null });

    const rc3 = new RallyConsent();
    const q3 = rc3.confirm(sq, 'a', camp, { venueId: 'sunset-bar', vote: true }, T0).quoteId!;
    rc3.vote(sq, 'a', camp, { quoteId: q3, venueId: 'sunset-bar' }, T0);
    expect(rc3.view(squad('a', 'b', 'c'), 'a', camp, T0 + 1).state).toBe('none');
  });

  it('two invitations with opposite toggles stay independent', () => {
    const rc = new RallyConsent();
    const s1 = squad('a', 'b');
    const s2 = { squadId: 's2', members: ['c', 'd'].map(member) } as unknown as SquadGroup;
    expect(rc.confirm(s1, 'a', camp, { venueId: 'sunset-bar', vote: true }, T0).state).toBe('voting');
    const plain = rc.confirm(s2, 'c', camp, { venueId: 'sunset-bar' }, T0);
    expect(plain).toMatchObject({ state: 'pending', vote: null, approvals: 1 });
    rc.confirm(s2, 'd', camp, { venueId: 'sunset-bar', quoteId: plain.quoteId! }, T0);
    expect(rc.ready(s2, camp, 'sunset-bar', T0)).toBe(true);
    expect(rc.ready(s1, camp, 'sunset-bar', T0)).toBe(false);
    expect(rc.view(s1, 'b', camp, T0).state).toBe('voting');
  });
});
