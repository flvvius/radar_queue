/**
 * One active pass per fan: the single eligibility rule shared by the server (regular,
 * flash and Squad Rally claims) and the attendee tabs (offers, prompts and alerts).
 *
 * A pass is active while it is Claimed and not past its expiry. Redemption, expiry or a
 * cancellation ends it, and the fan may take another offer. An offline scan that has not
 * synced yet still counts as active; the late sync reconciles through the normal redeem path.
 * A simulated demo pass never blocks a real (observed) claim; it only blocks other simulated ones.
 */

export type ClaimSource = 'observed' | 'simulation' | 'staff-demo';

export interface PassLike {
  status: string;
  expiresAtSec: number;
  source?: ClaimSource;
}

export function isActivePass(p: PassLike, nowMs: number): boolean {
  return p.status === 'claimed' && p.expiresAtSec * 1000 > nowMs;
}

/** Does `held` stop a new claim made as `claimSource`? */
export function blocksClaim(held: PassLike, claimSource: ClaimSource = 'observed'): boolean {
  return claimSource === 'simulation' || (held.source ?? 'observed') !== 'simulation';
}

/** The pass that stops this fan from claiming another, if any */
export function activePassOf<T extends PassLike>(passes: Iterable<T>, nowMs: number, claimSource: ClaimSource = 'observed'): T | undefined {
  for (const p of passes) if (isActivePass(p, nowMs) && blocksClaim(p, claimSource)) return p;
  return undefined;
}

export const ACTIVE_PASS_RO = 'Ai deja un voucher activ. Folosește-l sau lasă-l să expire, apoi poți lua altul.';
