/**
 * Squad Rally pre-claim consent (in memory, never persisted).
 *
 * One live proposal per Squad: a destination bar + Campaign + frozen roster.
 * Every member confirms for themselves; any membership change, Campaign change
 * or the 3-minute quote expiry voids it. Nothing is reserved here: the
 * coordinator calls ready() right before the real /api/vouchers/claim.
 *
 * Optional per-invite vote (#23): the organizer can send an invite with
 * `vote: true`. Members then pick among the Campaign's bars first; a ballot is a
 * preference only and never spends a voucher. Rule: the most votes wins once
 * every current member voted or after RALLY_VOTE_WINDOW_MS. A tie or no votes
 * picks nothing. A winner becomes a normal proposal and everyone still confirms.
 *
 * Responses carry counts and the caller's own consent only, never member IDs,
 * names or other members' starting zones.
 */
import { randomBytes } from 'node:crypto';
import type { SquadGroup, VoucherCampaign } from '../src/engine/types.js';
import { VENUE_BY_ID, walkSecBetween } from '../src/engine/nibiru-venues.js';
import { destinationOpen } from '../src/engine/rally-destinations.js';

export const RALLY_QUOTE_TTL_MS = 3 * 60_000;
export const RALLY_DEFAULT_START = 'bar-nord';
export const RALLY_VOTE_WINDOW_MS = 90_000;
/** How long a vote with no winner stays on screen before the invite goes */
export const RALLY_VOTE_RESULT_MS = 60_000;

export type RallyState = 'none' | 'voting' | 'no_decision' | 'pending' | 'ready' | 'claimed';
export type RallyVoteOutcome = 'open' | 'winner' | 'tie' | 'no_votes';

/** Tally for one invite (counts only, never who voted for what) */
export interface RallyVoteView {
  outcome: RallyVoteOutcome;
  options: { venueId: string; venueName: string; votes: number; proposed: boolean }[];
  voted: number;
  needed: number;
  /** The caller's own current ballot */
  yourChoice: string | null;
  closesAtMs: number;
  winnerVenueId: string | null;
}
export type RallyReason =
  | 'NOT_A_MEMBER'
  | 'SOLO'
  | 'NO_ACTIVE_CAMPAIGN'
  | 'UNKNOWN_VENUE'
  | 'VENUE_MISMATCH'
  | 'QUOTE_CHANGED'
  | 'ALREADY_CLAIMED'
  | 'VOTE_OPEN'
  | 'VOTE_CLOSED'
  | 'NO_VOTE';

export interface RallyView {
  ok: boolean;
  reason?: RallyReason;
  state: RallyState;
  /** Opaque quote token; send it back on confirm so stale screens can't consent to new terms */
  quoteId: string | null;
  venueId: string | null;
  venueName: string | null;
  approvals: number;
  needed: number;
  /** The caller's own consent only */
  youConfirmed: boolean;
  /** The caller's own private starting point (echoed only to them) */
  yourFromZoneId: string | null;
  expiresAtMs: number | null;
  /** Slowest member's walk to the bar; only once everyone has confirmed */
  slowestWalkMin: number | null;
  /** Set only for an invite sent with a vote */
  vote: RallyVoteView | null;
  serverNowMs: number;
}

interface Vote {
  options: string[];
  proposedVenueId: string;
  closesAtMs: number;
  /** memberId -> venueId; one current ballot per member, a new one replaces it */
  ballots: Map<string, string>;
  outcome: RallyVoteOutcome;
  tally: Record<string, number>;
  winnerVenueId: string | null;
}

interface Consent {
  fromZoneId: string;
  atMs: number;
}

interface Proposal {
  quoteId: string;
  venueId: string;
  campaignId: string;
  rosterKey: string;
  expiresAtMs: number;
  campaignExpiresAtMs: number;
  consents: Map<string, Consent>;
  vote: Vote | null;
}

const rosterKeyOf = (squad: SquadGroup): string =>
  squad.members
    .map((m) => m.memberId)
    .sort()
    .join('\u001f');

const campaignLive = (c: VoucherCampaign | null, nowMs: number): c is VoucherCampaign =>
  !!c && c.status === 'active' && c.expiresAtMs > nowMs;

const isMember = (squad: SquadGroup, fanId: string) => squad.members.some((m) => m.memberId === fanId);

export class RallyConsent {
  private proposals = new Map<string, Proposal>();

  /** The live proposal for this Squad, or null (and dropped) if roster, Campaign or time voided it. */
  private live(squad: SquadGroup, campaign: VoucherCampaign | null, nowMs: number): Proposal | null {
    const p = this.proposals.get(squad.squadId);
    if (!p) return null;
    const valid =
      campaignLive(campaign, nowMs) && campaign.campaignId === p.campaignId && p.rosterKey === rosterKeyOf(squad);
    // close an open vote first: a winner read late (phones asleep) still gets its quote window from the close
    if (valid && p.vote?.outcome === 'open') this.maybeClose(squad, p, nowMs);
    if (!valid || p.expiresAtMs <= nowMs) {
      this.proposals.delete(squad.squadId);
      return null;
    }
    return p;
  }

  /** Closes when every current member voted or the window ended; never picks a bar on a tie or no votes. */
  private maybeClose(squad: SquadGroup, p: Proposal, nowMs: number): void {
    const v = p.vote!;
    const current = squad.members.filter((m) => v.ballots.has(m.memberId));
    if (current.length < squad.members.length && nowMs < v.closesAtMs) return;
    const tally: Record<string, number> = {};
    for (const id of v.options) tally[id] = 0;
    for (const m of current) tally[v.ballots.get(m.memberId)!] += 1;
    const top = Math.max(0, ...Object.values(tally));
    const leaders = v.options.filter((id) => tally[id] === top);
    const closedAt = Math.min(nowMs, v.closesAtMs);
    v.tally = tally;
    v.closesAtMs = closedAt;
    if (top === 0 || leaders.length !== 1) {
      v.outcome = top === 0 ? 'no_votes' : 'tie';
      p.expiresAtMs = Math.min(closedAt + RALLY_VOTE_RESULT_MS, p.campaignExpiresAtMs);
      return;
    }
    v.outcome = 'winner';
    v.winnerVenueId = leaders[0];
    // hand over to the normal consent flow: fresh quote, nobody has consented yet
    p.venueId = leaders[0];
    p.quoteId = randomBytes(9).toString('base64url');
    p.consents.clear();
    p.expiresAtMs = Math.min(closedAt + RALLY_QUOTE_TTL_MS, p.campaignExpiresAtMs);
  }

  private voteView(squad: SquadGroup, fanId: string, p: Proposal | null): RallyVoteView | null {
    const v = p?.vote;
    if (!v) return null;
    const tally: Record<string, number> = { ...v.tally };
    if (v.outcome === 'open') {
      for (const id of v.options) tally[id] = 0;
      for (const m of squad.members) {
        const b = v.ballots.get(m.memberId);
        if (b) tally[b] += 1;
      }
    }
    return {
      outcome: v.outcome,
      options: v.options.map((id) => ({
        venueId: id,
        venueName: VENUE_BY_ID[id]?.name ?? id,
        votes: tally[id] ?? 0,
        proposed: id === v.proposedVenueId,
      })),
      voted: squad.members.filter((m) => v.ballots.has(m.memberId)).length,
      needed: squad.members.length,
      yourChoice: v.ballots.get(fanId) ?? null,
      closesAtMs: v.closesAtMs,
      winnerVenueId: v.winnerVenueId,
    };
  }

  private prune(nowMs: number): void {
    if (this.proposals.size < 256) return;
    for (const [id, p] of this.proposals) if (p.expiresAtMs <= nowMs) this.proposals.delete(id);
  }

  private claimed(squad: SquadGroup, nowMs: number): boolean {
    return !!squad.activeRally && squad.activeRally.expiresAtSec * 1000 > nowMs;
  }

  private render(
    squad: SquadGroup,
    fanId: string,
    p: Proposal | null,
    nowMs: number,
    ok = true,
    reason?: RallyReason,
  ): RallyView {
    const needed = squad.members.length;
    if (this.claimed(squad, nowMs)) {
      const r = squad.activeRally!;
      return {
        ok,
        reason,
        state: 'claimed',
        quoteId: null,
        venueId: r.targetVenueId,
        venueName: r.targetVenueName,
        approvals: needed,
        needed,
        youConfirmed: true,
        yourFromZoneId: null,
        expiresAtMs: r.expiresAtSec * 1000,
        slowestWalkMin: null,
        vote: null,
        serverNowMs: nowMs,
      };
    }
    const voteOutcome = p?.vote?.outcome;
    const consenting = !!p && (!voteOutcome || voteOutcome === 'winner');
    const mine = consenting ? (p!.consents.get(fanId) ?? null) : null;
    const approvals = consenting ? squad.members.filter((m) => p!.consents.has(m.memberId)).length : 0;
    const allIn = consenting && approvals === needed && needed >= 2;
    let slowest: number | null = null;
    if (allIn) {
      slowest = 0;
      for (const c of p!.consents.values()) slowest = Math.max(slowest, Math.ceil(walkSecBetween(c.fromZoneId, p!.venueId) / 60));
    }
    return {
      ok,
      reason,
      state: !p
        ? 'none'
        : voteOutcome === 'open'
          ? 'voting'
          : voteOutcome === 'tie' || voteOutcome === 'no_votes'
            ? 'no_decision'
            : allIn
              ? 'ready'
              : 'pending',
      quoteId: p?.quoteId ?? null,
      venueId: p?.venueId ?? null,
      venueName: p ? (VENUE_BY_ID[p.venueId]?.name ?? p.venueId) : null,
      approvals,
      needed,
      youConfirmed: !!mine,
      yourFromZoneId: mine?.fromZoneId ?? null,
      expiresAtMs: p?.expiresAtMs ?? null,
      slowestWalkMin: slowest,
      vote: this.voteView(squad, fanId, p),
      serverNowMs: nowMs,
    };
  }

  /** A non-member learns nothing about the Squad: no target bar, size or expiry. */
  private denied(nowMs: number): RallyView {
    return {
      ok: false,
      reason: 'NOT_A_MEMBER',
      state: 'none',
      quoteId: null,
      venueId: null,
      venueName: null,
      approvals: 0,
      needed: 0,
      youConfirmed: false,
      yourFromZoneId: null,
      expiresAtMs: null,
      slowestWalkMin: null,
      vote: null,
      serverNowMs: nowMs,
    };
  }

  view(squad: SquadGroup, fanId: string, campaign: VoucherCampaign | null, nowMs: number): RallyView {
    if (!isMember(squad, fanId)) return this.denied(nowMs);
    return this.render(squad, fanId, this.live(squad, campaign, nowMs), nowMs);
  }

  confirm(
    squad: SquadGroup,
    fanId: string,
    campaign: VoucherCampaign | null,
    params: { venueId: string; fromZoneId?: string; quoteId?: string; vote?: boolean },
    nowMs: number,
  ): RallyView {
    this.prune(nowMs);
    if (!isMember(squad, fanId)) return this.denied(nowMs);
    let p = this.live(squad, campaign, nowMs);
    const fail = (reason: RallyReason) => this.render(squad, fanId, p, nowMs, false, reason);
    if (this.claimed(squad, nowMs)) return fail('ALREADY_CLAIMED');
    if (squad.members.length < 2) return fail('SOLO');
    if (!campaignLive(campaign, nowMs)) return fail('NO_ACTIVE_CAMPAIGN');
    const venueId = String(params.venueId || '');
    // same rule as the fan's picker: an active offer with places left (#22)
    if (!campaign.allocations.some((a) => a.venueId === venueId && destinationOpen(a))) return fail('UNKNOWN_VENUE');
    const fromZoneId =
      params.fromZoneId && VENUE_BY_ID[params.fromZoneId] ? params.fromZoneId : RALLY_DEFAULT_START;

    // a finished vote with no winner: a new invite replaces it
    if (p && !params.quoteId && (p.vote?.outcome === 'tie' || p.vote?.outcome === 'no_votes')) p = null;
    // the winner filled up or was withdrawn since the vote: nobody could ever confirm it, so a new
    // invite replaces it instead of locking the squad until the result expires
    const winnerVenueId = p?.vote?.outcome === 'winner' ? p.venueId : null;
    if (winnerVenueId && !campaign.allocations.some((a) => a.venueId === winnerVenueId && destinationOpen(a))) p = null;
    if (p?.vote?.outcome === 'open') return fail('VOTE_OPEN');
    if (p && p.vote && p.vote.outcome !== 'winner') return fail('VOTE_CLOSED');

    if (p) {
      // a stale screen never consents to terms it didn't see
      if (params.quoteId && params.quoteId !== p.quoteId) return fail('QUOTE_CHANGED');
      if (p.venueId !== venueId) {
        const othersIn = [...p.consents.keys()].some((id) => id !== fanId);
        // the group voted for this bar: one member cannot swap it for another
        if (othersIn || p.vote?.outcome === 'winner') return fail('VENUE_MISMATCH');
        p = null; // only the caller had agreed: re-propose
      }
    } else if (params.quoteId) {
      return fail('QUOTE_CHANGED'); // that quote expired or was voided
    }

    if (!p) {
      const withVote = params.vote === true;
      p = {
        quoteId: randomBytes(9).toString('base64url'),
        venueId,
        campaignId: campaign.campaignId,
        rosterKey: rosterKeyOf(squad),
        campaignExpiresAtMs: campaign.expiresAtMs,
        // a vote keeps the invite alive past its window so the result can be read
        expiresAtMs: Math.min(
          nowMs + (withVote ? RALLY_VOTE_WINDOW_MS + RALLY_VOTE_RESULT_MS : RALLY_QUOTE_TTL_MS),
          campaign.expiresAtMs,
        ),
        consents: new Map(),
        vote: withVote
          ? {
              // the proposed bar first, then every other bar this Campaign funds that still has places
              options: [venueId, ...campaign.allocations.filter(destinationOpen).map((a) => a.venueId).filter((id) => id !== venueId)],
              proposedVenueId: venueId,
              closesAtMs: Math.min(nowMs + RALLY_VOTE_WINDOW_MS, campaign.expiresAtMs),
              ballots: new Map(),
              outcome: 'open',
              tally: {},
              winnerVenueId: null,
            }
          : null,
      };
      this.proposals.set(squad.squadId, p);
      // sending a voting invite is not consent: everyone votes, then everyone confirms
      if (withVote) return this.render(squad, fanId, p, nowMs);
    }
    p.consents.set(fanId, { fromZoneId, atMs: nowMs });
    return this.render(squad, fanId, p, nowMs);
  }

  /** One current ballot per member for this invite; repeating it is a no-op, a new choice replaces the old one. */
  vote(
    squad: SquadGroup,
    fanId: string,
    campaign: VoucherCampaign | null,
    params: { quoteId: string; venueId: string },
    nowMs: number,
  ): RallyView {
    if (!isMember(squad, fanId)) return this.denied(nowMs);
    const p = this.live(squad, campaign, nowMs);
    const fail = (reason: RallyReason) => this.render(squad, fanId, p, nowMs, false, reason);
    if (this.claimed(squad, nowMs)) return fail('ALREADY_CLAIMED');
    if (!p) return fail(params.quoteId ? 'QUOTE_CHANGED' : 'NO_VOTE');
    if (!p.vote) return fail('NO_VOTE');
    if (params.quoteId !== p.quoteId) return fail('QUOTE_CHANGED');
    if (p.vote.outcome !== 'open') return fail('VOTE_CLOSED');
    if (!p.vote.options.includes(params.venueId)) return fail('UNKNOWN_VENUE');
    p.vote.ballots.set(fanId, params.venueId);
    this.maybeClose(squad, p, nowMs);
    return this.render(squad, fanId, p, nowMs);
  }

  /** The caller takes back their own consent; the proposal goes when nobody is left in. */
  withdraw(squad: SquadGroup, fanId: string, campaign: VoucherCampaign | null, nowMs: number): RallyView {
    if (!isMember(squad, fanId)) return this.denied(nowMs);
    const p = this.live(squad, campaign, nowMs);
    if (p?.vote && p.vote.outcome !== 'winner') {
      // a voting invite stays for the others; a finished one with no winner goes
      if (p.vote.outcome === 'open') p.vote.ballots.delete(fanId);
      else this.proposals.delete(squad.squadId);
      return this.render(squad, fanId, p.vote.outcome === 'open' ? p : null, nowMs);
    }
    if (p) {
      const had = p.consents.delete(fanId);
      // a vote's winner stays until it expires; only a caller who had agreed can end a plain invite
      if (had && p.consents.size === 0 && !p.vote) this.proposals.delete(squad.squadId);
    }
    return this.render(squad, fanId, p && this.proposals.get(squad.squadId) === p ? p : null, nowMs);
  }

  /** Drop any proposal: call on leave/join, after a successful claim, or on Squad delete. */
  clear(squadId: string): void {
    this.proposals.delete(squadId);
  }

  /** True only when every current member confirmed this exact bar + Campaign + roster within the quote window. */
  ready(squad: SquadGroup, campaign: VoucherCampaign | null, venueId: string, nowMs: number): boolean {
    if (squad.members.length < 2 || this.claimed(squad, nowMs)) return false;
    const p = this.live(squad, campaign, nowMs);
    if (!p || p.venueId !== venueId) return false;
    // a ballot is never consent: a voting invite needs a winner, then everyone confirms it
    if (p.vote && p.vote.outcome !== 'winner') return false;
    return squad.members.every((m) => p.consents.has(m.memberId));
  }
}
