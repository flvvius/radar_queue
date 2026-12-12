/**
 * Sponsor settlement ledger in integer cents.
 *
 * One row per Voucher: `heldCents` is the maximum liability reserved at Claim
 * (discount cap + media fee), released on Expiry or replaced by `settledCents`
 * on Redemption. Available balance = budget − held − settled, rebuilt from the
 * rows on restart. Only `observed` rows touch sponsor balances; simulation and
 * staff-demo rows are kept for separate, clearly labelled totals.
 */
import type { IssuedVoucher } from '../src/engine/types.js';
import { SPONSOR_SEEDS } from '../src/engine/nibiru-venues.js';

export type EventSource = 'observed' | 'simulation' | 'staff-demo';

/** Explicit reconciliation flag on a Redemption that was honoured but needs review */
export type RedeemReview = 'OVER_CAP' | 'OVER_BUDGET';

export interface LedgerEntry {
  voucherId: string;
  sponsorName: string;
  campaignId: string;
  source: EventSource;
  heldCents: number;
  settledCents: number;
  review: RedeemReview | null;
  updatedAtMs: number;
}

export function toCents(eur: number): number {
  return Math.round(eur * 100);
}

/** Device prefixes used by the store's own synthetic crowd, conductor and demo squad */
const SYNTHETIC_DEVICE = /^(sim|crowd|demo)-/;

/** Source of a Voucher. Rows written before `source` existed are classified by their IDs. */
export function sourceOfVoucher(v: Pick<IssuedVoucher, 'campaignId' | 'claimedByDeviceId'> & { source?: EventSource }): EventSource {
  if (v.source) return v.source;
  if (v.campaignId === 'staff-demo' || v.claimedByDeviceId === 'staff-demo') return 'staff-demo';
  if (SYNTHETIC_DEVICE.test(v.claimedByDeviceId ?? '')) return 'simulation';
  return 'observed';
}

/** Maximum liability of one Voucher: full discount cap + media fee */
export function holdCents(discountCapEur: number, mediaFeeEur: number): number {
  return toCents(discountCapEur) + toCents(mediaFeeEur);
}

/** Settled cost of one Redemption on the assumed basket: min(AOV × pct, cap) + media fee */
export function settleCents(aovEur: number, discountPct: number, discountCapEur: number, mediaFeeEur: number): number {
  return Math.min(toCents(aovEur * (discountPct / 100)), toCents(discountCapEur)) + toCents(mediaFeeEur);
}

export function sponsorBudgetCents(sponsorName: string): number {
  const s = SPONSOR_SEEDS.find((x) => x.sponsorName === sponsorName);
  return s ? toCents(s.budgetTotalEur) : Number.POSITIVE_INFINITY;
}

export class SponsorLedger {
  private entries = new Map<string, LedgerEntry>();
  private held = new Map<string, number>();
  private settled = new Map<string, number>();

  load(rows: LedgerEntry[]): void {
    this.clear();
    for (const r of rows) this.set(r);
  }

  clear(): void {
    this.entries.clear();
    this.held.clear();
    this.settled.clear();
  }

  get(voucherId: string): LedgerEntry | undefined {
    return this.entries.get(voucherId);
  }

  values(): IterableIterator<LedgerEntry> {
    return this.entries.values();
  }

  /** Replace a Voucher's row and keep the observed per-sponsor aggregates exact */
  set(e: LedgerEntry): void {
    const prev = this.entries.get(e.voucherId);
    if (prev) this.bump(prev, -1);
    this.entries.set(e.voucherId, e);
    this.bump(e, 1);
  }

  private bump(e: LedgerEntry, sign: 1 | -1): void {
    if (e.source !== 'observed') return;
    this.held.set(e.sponsorName, (this.held.get(e.sponsorName) ?? 0) + sign * e.heldCents);
    this.settled.set(e.sponsorName, (this.settled.get(e.sponsorName) ?? 0) + sign * e.settledCents);
  }

  heldCents(sponsorName: string): number {
    return this.held.get(sponsorName) ?? 0;
  }

  settledCents(sponsorName: string): number {
    return this.settled.get(sponsorName) ?? 0;
  }

  /** Observed budget left after holds and settlements */
  availableCents(sponsorName: string): number {
    return sponsorBudgetCents(sponsorName) - this.heldCents(sponsorName) - this.settledCents(sponsorName);
  }

  /** Observed committed spend (held + settled) per sponsor, in EUR, for the auction's pacing */
  committedEurBySponsor(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const name of new Set([...this.held.keys(), ...this.settled.keys()])) {
      const c = this.heldCents(name) + this.settledCents(name);
      if (c) out[name] = c / 100;
    }
    return out;
  }
}
