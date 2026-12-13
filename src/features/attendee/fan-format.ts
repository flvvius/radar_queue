import type { CampaignAllocation, VenueLiveState, VoucherCampaign } from '@/engine/types';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';

/** Display-only EUR→RON rate, used only when the snapshot carries no RON cap. */
const RON_PER_EUR = 5;

/** The one wait figure the fan app shows. */
export function displayWait(st: VenueLiveState | undefined): number {
  if (!st) return 0;
  const ext = st as VenueLiveState & { displayWaitMin?: number };
  const v = typeof ext.displayWaitMin === 'number' ? ext.displayWaitMin : st.effectiveWaitMin;
  return Math.max(0, Math.round(v));
}

export function formatRon(n: number): string {
  const r = Math.round(n * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1).replace('.', ',');
}

/** A RON amount in the fan's language: «7,5» in Romanian, «7.5» in English. */
export function ronFor(amount: string | number, locale: string): string {
  const s = typeof amount === 'number' ? formatRon(amount) : amount;
  return locale === 'en' ? s.replace(',', '.') : s;
}

/** Discount % and RON cap of an Allocation, read from the snapshot. */
export function allocationDiscount(
  alloc: CampaignAllocation | undefined | null,
  campaign?: VoucherCampaign | null,
): { pct: number; capRon: string } | null {
  if (!alloc) return null;
  const a = alloc as CampaignAllocation & { discountCapRon?: number };
  const c = (campaign ?? null) as (VoucherCampaign & { discountPct?: number; discountCapRon?: number }) | null;
  const pct = a.discountPct ?? c?.discountPct;
  const capRon =
    typeof a.discountCapRon === 'number'
      ? a.discountCapRon
      : typeof c?.discountCapRon === 'number'
        ? c.discountCapRon
        : a.discountCapEur * RON_PER_EUR;
  if (typeof pct !== 'number') return null;
  return { pct, capRon: formatRon(capRon) };
}

/** Same for an issued Voucher (it carries its own pct and cap). */
export function voucherDiscount(v: { discountPct: number; discountCapEur: number; discountCapRon?: number }) {
  return {
    pct: v.discountPct,
    capRon: formatRon(typeof v.discountCapRon === 'number' ? v.discountCapRon : v.discountCapEur * RON_PER_EUR),
  };
}

/** Allocations a fan can still Claim: active, open bar, slots left. */
export function claimableAllocations(
  campaign: VoucherCampaign | null,
  live: Record<string, VenueLiveState>,
): CampaignAllocation[] {
  if (!campaign || campaign.status !== 'active') return [];
  return campaign.allocations.filter(
    (a) => a.status === 'active' && a.claimed < a.cap && live[a.venueId]?.opStatus === 'open',
  );
}

// ---- Zones: Squads see friends per Zone, never per exact Venue ----

export interface FanZone {
  id: string;
  name: string;
  venueIds: string[];
}

export const FAN_ZONES: FanZone[] = [
  { id: 'zona-arena', name: 'Zona Arena', venueIds: ['nibiru-arena', 'bar-nord'] },
  { id: 'zona-plaja', name: 'Plaja', venueIds: ['center-stage', 'sunset-bar', 'water-sud', 'water-center'] },
  { id: 'zona-promenada', name: 'Promenada', venueIds: ['beer-garden', 'motans-bar', 'food-court', 'wc-promenada'] },
];

export function zoneOfVenue(venueId: string | null | undefined): FanZone | null {
  if (!venueId) return null;
  return FAN_ZONES.find((z) => z.venueIds.includes(venueId)) ?? null;
}

/** Map anchor for a Zone badge: the centroid of its Venues. */
export function zoneCentroid(zone: FanZone): { svgX: number; svgY: number } {
  const vs = zone.venueIds.map((id) => VENUE_BY_ID[id]).filter(Boolean);
  const n = Math.max(1, vs.length);
  return {
    svgX: vs.reduce((s, v) => s + v.svgX, 0) / n,
    svgY: vs.reduce((s, v) => s + v.svgY, 0) / n,
  };
}

/** Bounding box (SVG units) of every Venue marker, padded for labels. */
export function venueBounds(): { x0: number; y0: number; x1: number; y1: number } {
  const xs = NIBIRU_VENUES.map((v) => v.svgX);
  const ys = NIBIRU_VENUES.map((v) => v.svgY);
  return {
    x0: Math.min(...xs) - 44,
    x1: Math.max(...xs) + 44,
    y0: Math.min(...ys) - 40,
    y1: Math.max(...ys) + 30,
  };
}

// ---- Voucher lifecycle (GLOSSARY): Claimed -> Redeemed | Expired ----

type VoucherLike = {
  status?: 'claimed' | 'redeemed' | 'expired';
  redeemedVia?: 'online' | 'offline';
  state?: string;
  expiresAtSec: number;
};

export function voucherPhase(v: VoucherLike, nowSec = Date.now() / 1000): 'claimed' | 'redeemed' | 'expired' {
  const s =
    v.status ??
    (v.state === 'active' ? 'claimed' : v.state === 'expired' ? 'expired' : v.state ? 'redeemed' : 'claimed');
  if (s === 'claimed' && v.expiresAtSec <= nowSec) return 'expired';
  return s;
}

export function voucherRedeemedVia(v: VoucherLike): 'online' | 'offline' | null {
  if (v.redeemedVia) return v.redeemedVia;
  if (v.state === 'redeemed_offline') return 'offline';
  if (v.state === 'redeemed_online') return 'online';
  return null;
}

/** How old offline data is, short: "45 s", "12 min", "2 h". */
export function formatAge(sec: number): string {
  if (sec < 90) return `${sec} s`;
  // rounded on both sides: 59 min 40 s is «1 h», not «60 min»; 1 h 50 min is «2 h», not «1 h»
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min`;
  return `${Math.round(sec / 3600)} h`;
}
