/**
 * Ops header queue figures, defined once for the server snapshot, the offline forecast and the
 * dashboard (#36). Pure: no store, no clock.
 *
 * Eligible venue: a bar or food stand that is open (not paused, closed, in POS outage or marked
 * closed by health). Water, toilets and paused venues never set the longest queue.
 *
 * - Longest queue: max `effectiveWaitMin` over eligible venues, minutes, 1 decimal. The venue id
 *   comes from the same record, so the number and the name always match. null when none is eligible.
 * - Sales at risk (modelled, €/h, whole euros): Σ over eligible venues of
 *   min(current arrivals, service capacity)/h × walk-away probability at the current wait × the
 *   venue's assumed basket. Orders beyond what the counter can serve are not sales at risk.
 *   Basket, service rate and walk-away curve are assumptions.
 */
import { barclaycardWalkAwayProb } from './economics';
import type { VenueKind, VenueLiveState } from './types';

export interface KpiVenue {
  id: string;
  kind: VenueKind;
  avgTicketEur: number;
  serviceRatePerMin: number;
}

export function isKpiEligible(kind: VenueKind, vs: VenueLiveState | undefined): vs is VenueLiveState {
  if (!vs || (kind !== 'bar' && kind !== 'food')) return false;
  if (vs.opStatus !== 'open' || vs.severity === 'paused' || vs.severity === 'outage') return false;
  return vs.healthStatus !== 'closed' && vs.healthStatus !== 'paused';
}

export function longestQueue(
  nodes: readonly KpiVenue[],
  venues: Record<string, VenueLiveState | undefined>,
): { venueId: string; waitMin: number } | null {
  let best: { venueId: string; waitMin: number } | null = null;
  for (const n of nodes) {
    const vs = venues[n.id];
    if (!isKpiEligible(n.kind, vs)) continue;
    if (!best || vs.effectiveWaitMin > best.waitMin) best = { venueId: n.id, waitMin: vs.effectiveWaitMin };
  }
  return best && { venueId: best.venueId, waitMin: Math.round(best.waitMin * 10) / 10 };
}

export function salesAtRiskEurPerHr(nodes: readonly KpiVenue[], venues: Record<string, VenueLiveState | undefined>): number {
  let sum = 0;
  for (const n of nodes) {
    const vs = venues[n.id];
    if (!isKpiEligible(n.kind, vs) || !(n.avgTicketEur > 0)) continue;
    const servable = Math.min(Math.max(0, vs.arrivalRatePerMin), Math.max(0, n.serviceRatePerMin));
    sum += servable * 60 * barclaycardWalkAwayProb(vs.effectiveWaitMin) * n.avgTicketEur;
  }
  return Math.round(sum);
}

/** Spend ratio, or null when there is no settled spend (undefined, not a real zero). */
export function ratioOrNull(numerator: number, denominator: number): number | null {
  return denominator > 0 ? Math.round((numerator / denominator) * 100) / 100 : null;
}
