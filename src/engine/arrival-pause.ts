/**
 * Arrival pause (issue #21): a fan who reached the right counter but still waits for
 * staff should not lose the pass to the clock. The fan opts in; the phone sends GPS
 * fixes; the SERVER decides whether a fix is at the pass's own redemption point and
 * records only pause intervals (never the coordinates). Remaining time stays still
 * while a server-confirmed interval covers "now" and runs again on departure or when
 * fixes stop (signal loss, permission revoked, app in background).
 *
 * Rules
 *  - Enter: fix within ENTER_M of the venue footprint and accuracy <= MAX_ACCURACY_M,
 *    twice, at least DWELL_MS apart (walking past a booth does not pause).
 *  - Stay: fix within EXIT_M (hysteresis, so GPS jitter does not flap the pause).
 *  - Each confirmed fix covers the next FIX_TTL_MS. No fresh fix -> the pause ends at
 *    the last fix + FIX_TTL_MS, predictably, without a further message.
 *  - A clearly outside fix ends the pause at that fix. Inaccurate fixes are ignored.
 *  - Total pause per pass is capped at MAX_PAUSE_MS. A pass that is expired, redeemed or
 *    not yet arrived is never extended; the travel-based deadline (#20) stays the base.
 *
 * Bluetooth is not used: no beacons are installed at Nibiru and the fan app is a web app
 * (Web Bluetooth cannot scan for advertisements in production browsers). See
 * docs/arrival-pause.md for the evidence and the field test protocol.
 */
import { VENUE_BY_ID } from './nibiru-venues.js';

export const ENTER_M = 15;
export const EXIT_M = 35;
export const MAX_ACCURACY_M = 25;
export const DWELL_MS = 20_000;
export const FIX_TTL_MS = 45_000;
export const MAX_PAUSE_MS = 15 * 60_000;

export interface PauseSegment {
  startMs: number;
  endMs: number;
}

/** Stored on the pass. Holds no location, only when the clock stood still. */
export interface ArrivalPause {
  /** Expiry issued with the pass (and signed into the QR) */
  baseExpiresAtSec: number;
  segments: PauseSegment[];
  /** First accurate inside fix of an arrival still waiting for its dwell confirmation */
  candidateSinceMs: number | null;
}

export interface GeoFix {
  lat: number;
  lng: number;
  accuracyM: number;
}

export type FixVerdict = 'inside' | 'near' | 'outside' | 'inaccurate';

const M_PER_DEG_LAT = 110_574;

/** Metres from the venue footprint edge (0 inside). Conservative: uses the short side as the radius. */
export function distanceToVenueM(venueId: string, lat: number, lng: number): number | null {
  const v = VENUE_BY_ID[venueId];
  if (!v) return null;
  const dz = (lat - v.lat) * M_PER_DEG_LAT;
  const dx = (lng - v.lng) * 111_320 * Math.cos((v.lat * Math.PI) / 180);
  return Math.max(0, Math.hypot(dx, dz) - Math.min(...v.footprint_m) / 2);
}

export function classifyFix(venueId: string, fix: GeoFix, paused: boolean): FixVerdict {
  const okNums = [fix.lat, fix.lng, fix.accuracyM].every(Number.isFinite);
  if (!okNums || fix.accuracyM <= 0 || fix.accuracyM > MAX_ACCURACY_M) return 'inaccurate';
  const d = distanceToVenueM(venueId, fix.lat, fix.lng);
  if (d === null) return 'outside';
  if (d <= ENTER_M) return 'inside';
  if (paused && d <= EXIT_M) return 'near';
  return 'outside';
}

/** Paused milliseconds up to nowMs, capped */
export function pausedMs(p: ArrivalPause | undefined, nowMs: number): number {
  if (!p) return 0;
  let sum = 0;
  for (const s of p.segments) sum += Math.max(0, Math.min(s.endMs, nowMs) - s.startMs);
  return Math.min(sum, MAX_PAUSE_MS);
}

export function isPausedAt(p: ArrivalPause | undefined, nowMs: number): boolean {
  const last = p?.segments[p.segments.length - 1];
  return !!last && last.startMs <= nowMs && nowMs < last.endMs && pausedMs(p, nowMs) < MAX_PAUSE_MS;
}

interface PassLike {
  status: string;
  expiresAtSec: number;
  arrivalPause?: ArrivalPause;
}

/** The expiry that counts now: the issued deadline plus server-confirmed pause time. */
export function effectiveExpiresAtSec(v: PassLike, nowMs: number): number {
  const p = v.arrivalPause;
  if (!p || v.status !== 'claimed') return v.expiresAtSec;
  return Math.max(v.expiresAtSec, p.baseExpiresAtSec + Math.floor(pausedMs(p, nowMs) / 1000));
}

export type ArrivalResult =
  | { ok: true; verdict: FixVerdict; paused: boolean; pausedSec: number; pausedUntilMs: number | null; capReached: boolean }
  | { ok: false; error: 'NOT_ACTIVE' };

/**
 * Apply one fix taken at nowMs (server clock) to a claimed pass, in place. The caller
 * persists the pass and must not keep the fix.
 */
export function applyFix(v: PassLike & { venueId: string }, fix: GeoFix, nowMs: number): ArrivalResult {
  if (v.status !== 'claimed' || effectiveExpiresAtSec(v, nowMs) * 1000 <= nowMs) return { ok: false, error: 'NOT_ACTIVE' };
  const p: ArrivalPause = (v.arrivalPause ??= { baseExpiresAtSec: v.expiresAtSec, segments: [], candidateSinceMs: null });
  const paused = isPausedAt(p, nowMs);
  const verdict = classifyFix(v.venueId, fix, paused);
  const last = p.segments[p.segments.length - 1];
  const capReached = pausedMs(p, nowMs) >= MAX_PAUSE_MS;

  if (verdict === 'inside' || verdict === 'near') {
    if (paused) {
      if (!capReached) last.endMs = Math.max(last.endMs, nowMs + FIX_TTL_MS);
    } else if (verdict === 'inside' && !capReached) {
      // A new arrival needs two accurate inside fixes DWELL_MS apart; a stale candidate restarts.
      const since = p.candidateSinceMs;
      if (since === null || nowMs - since > FIX_TTL_MS) p.candidateSinceMs = nowMs;
      else if (nowMs - since >= DWELL_MS) {
        p.segments.push({ startMs: nowMs, endMs: nowMs + FIX_TTL_MS });
        p.candidateSinceMs = null;
      }
    }
  } else if (verdict === 'outside') {
    if (paused) last.endMs = nowMs;
    p.candidateSinceMs = null;
  }
  // 'inaccurate': no change. An open pause lapses on its own at endMs.

  // Never let the open segment outrun the cap
  const total = p.segments.reduce((sum, s) => sum + (s.endMs - s.startMs), 0);
  const tail = p.segments[p.segments.length - 1];
  if (tail && total > MAX_PAUSE_MS) tail.endMs = Math.max(tail.startMs, tail.endMs - (total - MAX_PAUSE_MS));

  v.expiresAtSec = effectiveExpiresAtSec(v, nowMs);
  const nowPaused = isPausedAt(p, nowMs);
  return {
    ok: true,
    verdict,
    paused: nowPaused,
    pausedSec: Math.floor(pausedMs(p, nowMs) / 1000),
    pausedUntilMs: nowPaused ? p.segments[p.segments.length - 1].endMs : null,
    capReached: pausedMs(p, nowMs) >= MAX_PAUSE_MS,
  };
}

/** Bring the stored expiry up to date (server tick, before redeem/expiry checks). */
export function syncPausedExpiry(v: PassLike, nowMs: number): void {
  if (v.arrivalPause && v.status === 'claimed') v.expiresAtSec = effectiveExpiresAtSec(v, nowMs);
}
