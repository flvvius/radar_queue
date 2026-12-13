import { describe, expect, it } from 'vitest';
import { RALLY_VOTE_WINDOW_MS, RallyConsent } from '../server/rally-consent';
import type { SquadGroup, VenueLiveState, VoucherCampaign } from '../src/engine/types';
import { rallyDestinations } from '../src/engine/rally-destinations';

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

  it('vote options skip full bars; a winner that fills up no longer locks the squad', () => {
    const rc = new RallyConsent();
    const sq = squad('a', 'b');
    const three = { ...camp, allocations: [{ venueId: 'sunset-bar' }, { venueId: 'beer-garden' }, { venueId: 'wc-est', cap: 2, claimed: 2 }] } as unknown as VoucherCampaign;
    const v0 = rc.confirm(sq, 'a', three, { venueId: 'sunset-bar', vote: true }, T0);
    expect(v0.vote!.options.map((o) => o.venueId)).toEqual(['sunset-bar', 'beer-garden']);
    rc.vote(sq, 'a', three, { quoteId: v0.quoteId!, venueId: 'beer-garden' }, T0 + 1);
    rc.vote(sq, 'b', three, { quoteId: v0.quoteId!, venueId: 'beer-garden' }, T0 + 1);
    const after = T0 + RALLY_VOTE_WINDOW_MS + 1;
    expect(rc.view(sq, 'a', three, after).vote?.outcome).toBe('winner');
    // beer-garden sells out before anyone confirms: a fresh invite elsewhere is accepted
    const full = { ...three, allocations: [{ venueId: 'sunset-bar' }, { venueId: 'beer-garden', cap: 1, claimed: 1 }] } as unknown as VoucherCampaign;
    expect(rc.confirm(sq, 'a', full, { venueId: 'sunset-bar' }, after)).toMatchObject({ ok: true, state: 'pending', venueId: 'sunset-bar' });
  });

  it('a winner first read after the window plus a minute (phones asleep) still shows', () => {
    const rc = new RallyConsent();
    const sq = squad('a', 'b', 'c');
    const v0 = rc.confirm(sq, 'a', camp, { venueId: 'sunset-bar', vote: true }, T0);
    rc.vote(sq, 'a', camp, { quoteId: v0.quoteId!, venueId: 'beer-garden' }, T0 + 1);
    rc.vote(sq, 'b', camp, { quoteId: v0.quoteId!, venueId: 'beer-garden' }, T0 + 1);
    const late = rc.view(sq, 'a', camp, T0 + RALLY_VOTE_WINDOW_MS + 61_000);
    expect(late).toMatchObject({ state: 'pending', venueId: 'beer-garden' });
    expect(late.vote?.outcome).toBe('winner');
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

  it('vote winner: one member can neither swap the bar nor delete it', () => {
    const rc = new RallyConsent();
    const sq = squad('a', 'b');
    const q = rc.confirm(sq, 'a', camp, { venueId: 'sunset-bar', vote: true }, T0).quoteId!;
    rc.vote(sq, 'a', camp, { quoteId: q, venueId: 'beer-garden' }, T0 + 1);
    const won = rc.vote(sq, 'b', camp, { quoteId: q, venueId: 'beer-garden' }, T0 + 2);
    expect(won.vote).toMatchObject({ outcome: 'winner', winnerVenueId: 'beer-garden' });
    expect(rc.confirm(sq, 'b', camp, { venueId: 'sunset-bar', quoteId: won.quoteId! }, T0 + 3).reason).toBe('VENUE_MISMATCH');
    rc.withdraw(sq, 'b', camp, T0 + 4);
    expect(rc.view(sq, 'a', camp, T0 + 5)).toMatchObject({ venueId: 'beer-garden', quoteId: won.quoteId });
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

  it('invitation destinations: non-bars included, stable order, closed or full ones refused (#22)', () => {
    const rc = new RallyConsent();
    const sq = squad('a', 'b');
    const c = {
      ...camp,
      allocations: [
        { venueId: 'sunset-bar', status: 'active', cap: 5, claimed: 5, redeemed: 0 },
        { venueId: 'food-court', status: 'active', cap: 10, claimed: 1, redeemed: 0 },
        { venueId: 'beer-garden', status: 'withdrawn', cap: 10, claimed: 0, redeemed: 0 },
      ],
    } as unknown as VoucherCampaign;
    const live = (w: number) =>
      ({
        'sunset-bar': { opStatus: 'open', severity: 'clear', effectiveWaitMin: w },
        'food-court': { opStatus: 'open', severity: 'clear', effectiveWaitMin: 20 - w },
      }) as unknown as Record<string, VenueLiveState>;
    const d1 = rallyDestinations(c, live(2), T0);
    const d2 = rallyDestinations(c, live(18), T0);
    expect(d1.map((d) => d.venueId)).toEqual(['sunset-bar', 'food-court', 'beer-garden']);
    expect(d2.map((d) => d.venueId)).toEqual(d1.map((d) => d.venueId));
    expect(d1.find((d) => d.venueId === 'food-court')).toMatchObject({ kind: 'food', needs18: false, unavailable: null });
    expect(d1.filter((d) => d.unavailable).map((d) => d.venueId)).toEqual(['sunset-bar', 'beer-garden']);
    // the server applies the same rule as the picker
    expect(rc.confirm(sq, 'a', c, { venueId: 'sunset-bar' }, T0).reason).toBe('UNKNOWN_VENUE');
    expect(rc.confirm(sq, 'a', c, { venueId: 'beer-garden' }, T0).reason).toBe('UNKNOWN_VENUE');
    const sent = rc.confirm(sq, 'a', c, { venueId: 'food-court' }, T0);
    expect(sent).toMatchObject({ ok: true, state: 'pending', venueId: 'food-court' });
    // a duplicate tap re-sends the same invitation, it does not start a second one
    const again = rc.confirm(sq, 'a', c, { venueId: 'food-court' }, T0 + 1);
    expect(again).toMatchObject({ ok: true, quoteId: sent.quoteId, approvals: 1 });
    // the recipient sees the exact destination and accepts as usual
    expect(rc.view(sq, 'b', c, T0 + 2)).toMatchObject({ venueId: 'food-court', youConfirmed: false });
    expect(rc.confirm(sq, 'b', c, { venueId: 'food-court', quoteId: sent.quoteId! }, T0 + 3).state).toBe('ready');
  });
});
