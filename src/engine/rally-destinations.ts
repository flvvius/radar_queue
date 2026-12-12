/**
 * Squad invitation destinations (#22): every venue of the live voucher campaign, bar or not,
 * that can still take a new invitation. The fan's picker and server/rally-consent.ts share this rule.
 */
import type { CampaignAllocation, VenueLiveState, VoucherCampaign } from './types.js';
import { VENUE_BY_ID, servesAlcohol } from './nibiru-venues.js';

/** The allocation is active and still has places (a missing status or cap counts as open). */
export function destinationOpen(a: Partial<CampaignAllocation>): boolean {
  return (
    (a.status ?? 'active') === 'active' &&
    (typeof a.cap !== 'number' || (a.claimed ?? 0) + (a.redeemed ?? 0) < a.cap)
  );
}

export interface RallyDestination {
  venueId: string;
  name: string;
  kind: string;
  sponsorName: string;
  discountPct: number;
  discountCapRon: number;
  placesLeft: number | null;
  waitMin: number | null;
  needs18: boolean;
  /** null when the fan can send an invitation for it now; otherwise why not, in Romanian */
  unavailable: string | null;
}

/**
 * Every destination of the campaign in a stable order (campaign order, never re-sorted by wait),
 * so a live refresh cannot move or replace the fan's choice.
 */
export function rallyDestinations(
  campaign: VoucherCampaign | null | undefined,
  live: Record<string, VenueLiveState>,
  nowMs: number,
): RallyDestination[] {
  if (!campaign || campaign.status !== 'active' || campaign.expiresAtMs <= nowMs) return [];
  return campaign.allocations.map((a) => {
    const st = live[a.venueId];
    const venue = VENUE_BY_ID[a.venueId];
    const placesLeft = typeof a.cap === 'number' ? Math.max(0, a.cap - (a.claimed ?? 0) - (a.redeemed ?? 0)) : null;
    const closed = st && (st.opStatus !== 'open' || st.severity === 'paused');
    return {
      venueId: a.venueId,
      name: venue?.shortName ?? a.venueName,
      kind: venue?.kind ?? 'bar',
      sponsorName: a.sponsorName,
      discountPct: a.discountPct,
      discountCapRon: a.discountCapRon,
      placesLeft,
      waitMin: st ? Math.round(st.effectiveWaitMin) : null,
      needs18: servesAlcohol(a.venueId),
      unavailable: !destinationOpen(a)
        ? placesLeft === 0
          ? 'Nu mai are locuri cu voucher.'
          : 'Oferta s-a oprit aici.'
        : closed
          ? 'E închis sau în pauză acum.'
          : null,
    };
  });
}
