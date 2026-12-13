/**
 * Redemption deadline policy (issue #20): a pass lasts the routed walk from the
 * fan's known start to the actual redemption point, plus a fixed buffer for the
 * queue and the counter. The server decides with it; the fan app shows the same
 * numbers before a claim. One value goes into the persisted expiry, the signed QR
 * and the scanner check, so a retry or refresh never restarts the clock.
 *
 *  - at_venue: the fan is already there, so walk = 0 and only the buffer counts.
 *  - routed: a walking path from the built site model.
 *  - unknown_origin: no fresh verified location (the default map dot does not
 *    count). We assume the farthest on-site start, so nobody gets an
 *    unreachable pass.
 *  - no_route: the start is known but the site model has no path to the
 *    destination. Treated like unknown_origin.
 *
 * Proximity pauses (venue-health) are separate and never change this deadline.
 */
import { NIBIRU_VENUES, VENUE_BY_ID, WALK_SPEED_M_PER_SEC, walkSecBetween } from './nibiru-venues.js';
import { SITE_WALK_M } from './site-geo.generated.js';

/** Time at the redemption point after arriving: the short queue plus paying */
export const REDEEM_BUFFER_SEC = 10 * 60;
/** Less than this at the counter and the offer is not issued (closing flash, slow group) */
export const MIN_COUNTER_SEC = 3 * 60;
/** A check-in older than this is no longer a verified start */
export const VERIFIED_ORIGIN_MAX_AGE_MS = 20 * 60_000;

export type RedeemBasis = 'at_venue' | 'routed' | 'unknown_origin' | 'no_route';

export interface RedeemAllowance {
  basis: RedeemBasis;
  walkSec: number;
  bufferSec: number;
  /** walkSec + bufferSec */
  allowanceSec: number;
}

function routedWalkSec(fromId: string, toId: string): number | null {
  const m = SITE_WALK_M[fromId]?.[toId];
  return m === undefined ? null : Math.round(m / WALK_SPEED_M_PER_SEC);
}

/** Farthest start on site to this destination: routed where possible, else the venue-model estimate */
export function worstCaseWalkSec(toId: string): number {
  let max = 0;
  for (const v of NIBIRU_VENUES) {
    if (v.id === toId) continue;
    max = Math.max(max, routedWalkSec(v.id, toId) ?? walkSecBetween(v.id, toId));
  }
  return max;
}

/** Time allowed from issue to redemption at `toVenueId`; null when the destination is unknown */
export function redeemAllowance(fromZoneId: string | null | undefined, toVenueId: string): RedeemAllowance | null {
  if (!VENUE_BY_ID[toVenueId]) return null;
  const done = (basis: RedeemBasis, walkSec: number): RedeemAllowance => ({
    basis,
    walkSec,
    bufferSec: REDEEM_BUFFER_SEC,
    allowanceSec: walkSec + REDEEM_BUFFER_SEC,
  });
  if (!fromZoneId || !VENUE_BY_ID[fromZoneId]) return done('unknown_origin', worstCaseWalkSec(toVenueId));
  if (fromZoneId === toVenueId) return done('at_venue', 0);
  const routed = routedWalkSec(fromZoneId, toVenueId);
  return routed === null ? done('no_route', worstCaseWalkSec(toVenueId)) : done('routed', routed);
}

/**
 * Expiry for a pass issued at `nowMs`. `hardEndSec` is a window the pass may not
 * outlive (a flash activation's end + grace). Returns null when the remaining
 * window cannot cover the walk plus MIN_COUNTER_SEC: don't issue it.
 */
export function redeemExpiresAtSec(nowMs: number, allowance: RedeemAllowance, hardEndSec?: number): number | null {
  const nowSec = Math.floor(nowMs / 1000);
  const want = nowSec + allowance.allowanceSec;
  if (hardEndSec === undefined) return want;
  if (nowSec + allowance.walkSec + MIN_COUNTER_SEC > hardEndSec) return null;
  return Math.min(want, Math.floor(hardEndSec));
}

/** Fan copy before a claim, e.g. „Ai 14 min: 4 min pe jos + 10 min la bar.” */
export function allowanceCopyRo(a: RedeemAllowance, atPlace = 'la bar'): string {
  const total = Math.ceil(a.allowanceSec / 60);
  const buf = Math.round(a.bufferSec / 60);
  if (a.basis === 'at_venue') return `După rezervare ai ${total} min să-l folosești: ești deja aici.`;
  const walk = Math.max(1, Math.ceil(a.walkSec / 60));
  const why = a.basis === 'routed' ? '' : ' (nu știm de unde pleci, am luat cel mai lung drum)';
  return `După rezervare ai ${total} min: ${walk} min pe jos${why} + ${buf} min ${atPlace}.`;
}
