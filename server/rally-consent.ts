/**
 * Squad Rally pre-claim consent (in memory, never persisted).
 *
 * One live proposal per Squad: a destination bar + Campaign + frozen roster.
 * Every member confirms for themselves; any membership change, Campaign change
 * or the 3-minute quote expiry voids it. Nothing is reserved here: the
 * coordinator calls ready() right before the real /api/vouchers/claim.
 *
 * Responses carry counts and the caller's own consent only, never member IDs,
 * names or other members' starting zones.
 */
import { randomBytes } from 'node:crypto';
import type { SquadGroup, VoucherCampaign } from '../src/engine/types.js';
import { VENUE_BY_ID, walkSecBetween } from '../src/engine/nibiru-venues.js';

export const RALLY_QUOTE_TTL_MS = 3 * 60_000;
export const RALLY_DEFAULT_START = 'bar-nord';

export type RallyState = 'none' | 'pending' | 'ready' | 'claimed';
export type RallyReason =
  | 'NOT_A_MEMBER'
  | 'SOLO'
  | 'NO_ACTIVE_CAMPAIGN'
  | 'UNKNOWN_VENUE'
  | 'VENUE_MISMATCH'
  | 'QUOTE_CHANGED'
  | 'ALREADY_CLAIMED';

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
  serverNowMs: number;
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
  consents: Map<string, Consent>;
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
      p.expiresAtMs > nowMs &&
      campaignLive(campaign, nowMs) &&
      campaign.campaignId === p.campaignId &&
      p.rosterKey === rosterKeyOf(squad);
    if (!valid) {
      this.proposals.delete(squad.squadId);
      return null;
    }
    return p;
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
        serverNowMs: nowMs,
      };
    }
    const mine = p?.consents.get(fanId) ?? null;
    const approvals = p ? squad.members.filter((m) => p.consents.has(m.memberId)).length : 0;
    const allIn = !!p && approvals === needed && needed >= 2;
    let slowest: number | null = null;
    if (allIn) {
      slowest = 0;
      for (const c of p!.consents.values()) slowest = Math.max(slowest, Math.ceil(walkSecBetween(c.fromZoneId, p!.venueId) / 60));
    }
    return {
      ok,
      reason,
      state: !p ? 'none' : allIn ? 'ready' : 'pending',
      quoteId: p?.quoteId ?? null,
      venueId: p?.venueId ?? null,
      venueName: p ? (VENUE_BY_ID[p.venueId]?.name ?? p.venueId) : null,
      approvals,
      needed,
      youConfirmed: !!mine,
      yourFromZoneId: mine?.fromZoneId ?? null,
      expiresAtMs: p?.expiresAtMs ?? null,
      slowestWalkMin: slowest,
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
    params: { venueId: string; fromZoneId?: string; quoteId?: string },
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
    if (!campaign.allocations.some((a) => a.venueId === venueId)) return fail('UNKNOWN_VENUE');
    const fromZoneId =
      params.fromZoneId && VENUE_BY_ID[params.fromZoneId] ? params.fromZoneId : RALLY_DEFAULT_START;

    if (p) {
      // a stale screen never consents to terms it didn't see
      if (params.quoteId && params.quoteId !== p.quoteId) return fail('QUOTE_CHANGED');
      if (p.venueId !== venueId) {
        const othersIn = [...p.consents.keys()].some((id) => id !== fanId);
        if (othersIn) return fail('VENUE_MISMATCH');
        p = null; // only the caller had agreed: re-propose
      }
    } else if (params.quoteId) {
      return fail('QUOTE_CHANGED'); // that quote expired or was voided
    }

    if (!p) {
      p = {
        quoteId: randomBytes(9).toString('base64url'),
        venueId,
        campaignId: campaign.campaignId,
        rosterKey: rosterKeyOf(squad),
        expiresAtMs: Math.min(nowMs + RALLY_QUOTE_TTL_MS, campaign.expiresAtMs),
        consents: new Map(),
      };
      this.proposals.set(squad.squadId, p);
    }
    p.consents.set(fanId, { fromZoneId, atMs: nowMs });
    return this.render(squad, fanId, p, nowMs);
  }

  /** The caller takes back their own consent; the proposal goes when nobody is left in. */
  withdraw(squad: SquadGroup, fanId: string, campaign: VoucherCampaign | null, nowMs: number): RallyView {
    if (!isMember(squad, fanId)) return this.denied(nowMs);
    const p = this.live(squad, campaign, nowMs);
    if (p) {
      p.consents.delete(fanId);
      if (p.consents.size === 0) this.proposals.delete(squad.squadId);
    }
    return this.render(squad, fanId, p && p.consents.size ? p : null, nowMs);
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
    return squad.members.every((m) => p.consents.has(m.memberId));
  }
}
