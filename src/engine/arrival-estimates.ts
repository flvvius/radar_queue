/**
 * Estimated arrivals at one bar, from Claimed vouchers (issue #43).
 * A claim does not prove the fan has left: every figure here is an estimate.
 * Pure: the store feeds it vouchers and an origin lookup; the result carries
 * only timing (no names, devices, places, QR payloads or short codes).
 */
import type { IssuedVoucher } from './types.js';

export const SOON_MS = 3 * 60_000;

export type ArrivalBasis = 'rally' | 'trip' | 'unknown';
export type ArrivalBucket = 'overdue' | 'soon' | 'later' | 'unknown';

export interface ArrivalRow {
  /** Opaque per-response key, stable only within one list */
  key: string;
  basis: ArrivalBasis;
  /** Expected window; start === end for a trip estimate; null when unknown */
  etaStartMs: number | null;
  etaEndMs: number | null;
  bucket: ArrivalBucket;
  /** When the claim (the estimate's basis) was made */
  claimedAtMs: number;
  /** Anonymous group label shared by the members of one rally, e.g. "A" */
  group?: { label: string; size: number };
  /** Simulated or staff-demo traffic, not a real fan */
  simulated: boolean;
}

export interface ArrivalSummary {
  total: number;
  soon: number;
  overdue: number;
  unknown: number;
  groups: number;
}

export interface ArrivalList {
  venueId: string;
  computedAtMs: number;
  summary: ArrivalSummary;
  arrivals: ArrivalRow[];
}

/** Still on its way: Claimed and not past expiry. Redeemed, expired and cancelled drop out. */
export function isIncoming(v: IssuedVoucher, nowMs: number): boolean {
  return v.status === 'claimed' && v.expiresAtSec * 1000 > nowMs;
}

/**
 * @param walkMinFor minutes from the fan's known start to the bar, or null when
 *   the start is unknown (no verified place, not simulated)
 */
export function estimateArrival(
  v: IssuedVoucher, nowMs: number, walkMinFor: (v: IssuedVoucher) => number | null,
): Pick<ArrivalRow, 'basis' | 'etaStartMs' | 'etaEndMs' | 'bucket'> {
  let basis: ArrivalBasis = 'unknown';
  let start: number | null = null;
  let end: number | null = null;
  if (v.rallyArrival) {
    basis = 'rally';
    start = v.rallyArrival.startMs;
    end = v.rallyArrival.endMs;
  } else {
    const walk = walkMinFor(v);
    if (walk !== null && Number.isFinite(walk)) {
      basis = 'trip';
      start = end = v.issuedAtMs + walk * 60_000;
    }
  }
  const bucket: ArrivalBucket =
    start === null || end === null ? 'unknown' : end < nowMs ? 'overdue' : start - nowMs < SOON_MS ? 'soon' : 'later';
  return { basis, etaStartMs: start, etaEndMs: end, bucket };
}

const ORDER: Record<ArrivalBucket, number> = { overdue: 0, soon: 1, later: 2, unknown: 3 };

export function buildArrivalList(
  venueId: string, vouchers: Iterable<IssuedVoucher>, nowMs: number,
  walkMinFor: (v: IssuedVoucher) => number | null,
): ArrivalList {
  const mine = [...vouchers].filter((v) => v.venueId === venueId && isIncoming(v, nowMs));
  // One voucher per fan, so a group of N shows as N rows sharing an anonymous label.
  const groupIds = [...new Set(mine.map((v) => v.rallyId ?? v.squadId).filter((x): x is string => !!x))];
  const groupSize = new Map<string, number>();
  for (const v of mine) {
    const id = v.rallyId ?? v.squadId;
    if (id) groupSize.set(id, (groupSize.get(id) ?? 0) + 1);
  }
  const label = (i: number) => (i < 26 ? String.fromCharCode(65 + i) : `G${i + 1}`);
  const rows = mine
    .map((v) => {
      const gid = v.rallyId ?? v.squadId;
      const gi = gid ? groupIds.indexOf(gid) : -1;
      return {
        key: '',
        ...estimateArrival(v, nowMs, walkMinFor),
        claimedAtMs: v.issuedAtMs,
        ...(gid ? { group: { label: label(gi), size: groupSize.get(gid) ?? 1 } } : {}),
        simulated: (v.source ?? 'observed') !== 'observed',
      } satisfies ArrivalRow;
    })
    .sort((a, b) => ORDER[a.bucket] - ORDER[b.bucket] || (a.etaStartMs ?? 0) - (b.etaStartMs ?? 0) || a.claimedAtMs - b.claimedAtMs)
    .map((r, i) => ({ ...r, key: `a${i + 1}` }));
  const count = (b: ArrivalBucket) => rows.filter((r) => r.bucket === b).length;
  return {
    venueId,
    computedAtMs: nowMs,
    summary: { total: rows.length, soon: count('soon'), overdue: count('overdue'), unknown: count('unknown'), groups: groupIds.length },
    arrivals: rows,
  };
}
