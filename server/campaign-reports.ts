/**
 * Automatic sponsor report archive. Immutable versions per Campaign in SQLite:
 *   v1 `provisional` frozen at Campaign expiry (cutoff = expiresAtMs),
 *   v2 `final` after the latest Voucher still outstanding at expiry has expired + 45 min.
 * Each version is rebuilt only from rows synced up to its cutoff, so a late capture
 * after a restart yields the same figures, and a stored version never changes.
 * Output is aggregate only: no Voucher IDs, codes, devices or Squads.
 */
import type { IssuedVoucher, VoucherCampaign } from '../src/engine/types.js';
import type { RadarDb } from './sqlite.js';
import { holdCents, sourceOfVoucher, type EventSource } from './settlement.js';

export const FINAL_GRACE_MS = 45 * 60_000;

export type ReportStatus = 'provisional' | 'final';

export interface SourceTotals {
  claims: number;
  redeemed: number;
  redeemedOffline: number;
  expired: number;
  outstanding: number;
  /** Reserved, not charged: maximum liability of Vouchers still open at the cutoff */
  heldCents: number;
  /** Charged on redemptions without a review flag (assumed basket, see disclosures) */
  settledCents: number;
  /** Honoured redemptions flagged for review: not paid until reviewed */
  reviewCount: number;
  /** At most this much if the review approves them: each one's discount cap + media fee */
  reviewCents: number;
}

export interface VenueTotals {
  venueId: string;
  venueName: string;
  sponsorName: string;
  claimsObserved: number;
  redeemedObserved: number;
  settledObservedCents: number;
  redeemedSimulated: number;
}

export interface CampaignReport {
  campaignId: string;
  version: number;
  status: ReportStatus;
  cutoffMs: number;
  frozenAtMs: number;
  campaign: {
    mode: string;
    originVenueId: string;
    createdAtMs: number;
    expiresAtMs: number;
    discountPct: number;
    totalCap: number;
    budgetCeilingEur: number;
    sponsors: string[];
  };
  totals: Record<EventSource, SourceTotals>;
  venues: VenueTotals[];
  /** Observed scans synced after the provisional cutoff and included here (final only) */
  lateObservedScans: number;
  modeled: { settledOnAssumedBasket: true; realSalesEur: null; measuredLift: null };
  disclosures: string[];
}

export interface CampaignReportSummary {
  campaignId: string;
  version: number;
  status: ReportStatus;
  cutoffMs: number;
  frozenAtMs: number;
  sponsors: string[];
  observedRedeemed: number;
  observedSettledCents: number;
  observedHeldCents: number;
  /** When the final version is due, while only the provisional one exists */
  finalDueMs: number | null;
}

const SOURCES: EventSource[] = ['observed', 'simulation', 'staff-demo'];

const DISCLOSURES = [
  'Doar „observat” înseamnă scanări reale la casă. Traficul simulat și testele staff-demo sunt raportate separat și nu se facturează.',
  'Sumele decontate sunt calculate pe un coș mediu presupus (modelat), nu pe bonuri reale.',
  'Vânzările reale ale barurilor sunt necunoscute: nu avem date POS.',
  'Efectul incremental (lift) nu este măsurat: lipsește un grup de control.',
  'Rezervat = răspundere maximă pentru vouchere încă deschise la cutoff, neîncasată. Decontat = sumă datorată de sponsor.',
  'Scanările marcate pentru verificare sunt onorate, dar neplătite până la verificare.',
];

function emptyTotals(): SourceTotals {
  return {
    claims: 0,
    redeemed: 0,
    redeemedOffline: 0,
    expired: 0,
    outstanding: 0,
    heldCents: 0,
    settledCents: 0,
    reviewCount: 0,
    reviewCents: 0,
  };
}

interface RedRow {
  offline: number;
  synced_at_ms: number;
  review: string | null;
}
interface LedRow {
  held_cents: number;
  settled_cents: number;
  review: string | null;
}

export class CampaignReports {
  constructor(private readonly db: RadarDb) {
    db.db.exec(`
      CREATE TABLE IF NOT EXISTS campaign_reports (
        campaign_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        status TEXT NOT NULL,
        cutoff_ms INTEGER NOT NULL,
        frozen_at_ms INTEGER NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (campaign_id, version)
      );
    `);
  }

  /** Freeze every version that is due. Cheap enough for the 10 s store tick. */
  captureDue(nowMs: number): void {
    const rows = this.db.db
      .prepare(
        `SELECT json FROM campaigns WHERE campaign_id NOT IN
           (SELECT campaign_id FROM campaign_reports WHERE version = 2)`,
      )
      .all() as Array<{ json: string }>;
    for (const r of rows) {
      let c: VoucherCampaign;
      try {
        c = JSON.parse(r.json) as VoucherCampaign;
      } catch {
        continue;
      }
      if (!(c.expiresAtMs <= nowMs)) continue;
      const have = new Set(
        (
          this.db.db.prepare('SELECT version FROM campaign_reports WHERE campaign_id = ?').all(c.campaignId) as Array<{
            version: number;
          }>
        ).map((x) => Number(x.version)),
      );
      const vouchers = this.vouchersOf(c.campaignId);
      if (!have.has(1)) this.freeze(this.build(c, vouchers, 1, c.expiresAtMs, nowMs));
      const finalDue = this.finalDueMs(c, vouchers);
      if (!have.has(2) && finalDue <= nowMs) this.freeze(this.build(c, vouchers, 2, finalDue, nowMs));
    }
  }

  /** Conductor reset wipes Campaign data, so its reports go too */
  reset(): void {
    this.db.db.exec('DELETE FROM campaign_reports');
  }

  list(): CampaignReportSummary[] {
    const rows = this.db.db
      .prepare('SELECT json FROM campaign_reports ORDER BY cutoff_ms DESC, version DESC')
      .all() as Array<{ json: string }>;
    const reports = rows.map((r) => JSON.parse(r.json) as CampaignReport);
    const hasFinal = new Set(reports.filter((r) => r.version === 2).map((r) => r.campaignId));
    return reports.map((r) => {
      let finalDueMs: number | null = null;
      if (r.version === 1 && !hasFinal.has(r.campaignId)) {
        const c = this.campaignOf(r.campaignId);
        if (c) finalDueMs = this.finalDueMs(c, this.vouchersOf(c.campaignId));
      }
      return {
        campaignId: r.campaignId,
        version: r.version,
        status: r.status,
        cutoffMs: r.cutoffMs,
        frozenAtMs: r.frozenAtMs,
        sponsors: r.campaign.sponsors,
        observedRedeemed: r.totals.observed.redeemed,
        observedSettledCents: r.totals.observed.settledCents,
        observedHeldCents: r.totals.observed.heldCents,
        finalDueMs,
      };
    });
  }

  /** A frozen version; without `version` the latest one */
  get(campaignId: string, version?: number): CampaignReport | null {
    const row = (
      version == null || !Number.isFinite(version)
        ? this.db.db
            .prepare('SELECT json FROM campaign_reports WHERE campaign_id = ? ORDER BY version DESC LIMIT 1')
            .get(campaignId)
        : this.db.db
            .prepare('SELECT json FROM campaign_reports WHERE campaign_id = ? AND version = ?')
            .get(campaignId, Math.trunc(version))
    ) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as CampaignReport) : null;
  }

  // ---------------------------------------------------------------- internals

  private campaignOf(campaignId: string): VoucherCampaign | null {
    const row = this.db.db.prepare('SELECT json FROM campaigns WHERE campaign_id = ?').get(campaignId) as
      | { json: string }
      | undefined;
    return row ? (JSON.parse(row.json) as VoucherCampaign) : null;
  }

  private vouchersOf(campaignId: string): IssuedVoucher[] {
    return (
      this.db.db.prepare('SELECT json FROM vouchers WHERE campaign_id = ?').all(campaignId) as Array<{ json: string }>
    ).map((r) => JSON.parse(r.json) as IssuedVoucher);
  }

  private redemptionOf(voucherId: string): RedRow | undefined {
    return this.db.db
      .prepare('SELECT offline, synced_at_ms, review FROM redemptions WHERE voucher_id = ?')
      .get(voucherId) as RedRow | undefined;
  }

  /** Latest expiry among Vouchers not redeemed by the Campaign's expiry, + 45 min */
  private finalDueMs(c: VoucherCampaign, vouchers: IssuedVoucher[]): number {
    let last = c.expiresAtMs;
    for (const v of vouchers) {
      const red = this.redemptionOf(v.voucherId);
      if (red && Number(red.synced_at_ms) <= c.expiresAtMs) continue;
      last = Math.max(last, v.expiresAtSec * 1000);
    }
    return last + FINAL_GRACE_MS;
  }

  private build(
    c: VoucherCampaign,
    vouchers: IssuedVoucher[],
    version: 1 | 2,
    cutoffMs: number,
    nowMs: number,
  ): CampaignReport {
    const totals = Object.fromEntries(SOURCES.map((s) => [s, emptyTotals()])) as Record<EventSource, SourceTotals>;
    const venues = new Map<string, VenueTotals>();
    const ledger = this.db.db.prepare('SELECT held_cents, settled_cents, review FROM sponsor_ledger WHERE voucher_id = ?');
    let late = 0;
    for (const v of vouchers) {
      if (v.issuedAtMs > cutoffMs) continue;
      const src = sourceOfVoucher(v);
      const t = totals[src] ?? totals.simulation;
      const venue =
        venues.get(v.venueId) ??
        venues
          .set(v.venueId, {
            venueId: v.venueId,
            venueName: v.venueName,
            sponsorName: v.sponsorName,
            claimsObserved: 0,
            redeemedObserved: 0,
            settledObservedCents: 0,
            redeemedSimulated: 0,
          })
          .get(v.venueId)!;
      t.claims++;
      if (src === 'observed') venue.claimsObserved++;
      const red = this.redemptionOf(v.voucherId);
      const led = ledger.get(v.voucherId) as LedRow | undefined;
      if (red && Number(red.synced_at_ms) <= cutoffMs) {
        t.redeemed++;
        if (Number(red.offline) === 1) t.redeemedOffline++;
        if (src === 'observed' && Number(red.synced_at_ms) > c.expiresAtMs) late++;
        const cents = Number(led?.settled_cents ?? 0);
        if (led?.review ?? red.review) {
          t.reviewCount++;
          // a scan in review is written with 0 settled (never charged automatically): show what is at
          // stake, the voucher's most (discount cap + media fee), not €0
          t.reviewCents += cents || holdCents(v.discountCapEur, c.mediaFeePerRedeemEur);
        } else {
          t.settledCents += cents;
          if (src === 'observed') venue.settledObservedCents += cents;
        }
        if (src === 'observed') venue.redeemedObserved++;
        else if (src === 'simulation') venue.redeemedSimulated++;
      } else if (v.expiresAtSec * 1000 <= cutoffMs) {
        t.expired++;
      } else {
        t.outstanding++;
        const ledHeld = led && Number(led.settled_cents) === 0 ? Number(led.held_cents) : 0;
        t.heldCents += ledHeld || holdCents(v.discountCapEur, c.mediaFeePerRedeemEur);
      }
    }
    return {
      campaignId: c.campaignId,
      version,
      status: version === 1 ? 'provisional' : 'final',
      cutoffMs,
      frozenAtMs: nowMs,
      campaign: {
        mode: c.mode,
        originVenueId: c.originVenueId,
        createdAtMs: c.createdAtMs,
        expiresAtMs: c.expiresAtMs,
        discountPct: c.discountPct,
        totalCap: c.totalCap,
        budgetCeilingEur: c.budgetCeilingEur,
        sponsors: [...new Set((c.allocations ?? []).map((a) => a.sponsorName))].sort(),
      },
      totals,
      venues: [...venues.values()].sort((a, b) => a.venueName.localeCompare(b.venueName)),
      lateObservedScans: version === 2 ? late : 0,
      modeled: { settledOnAssumedBasket: true, realSalesEur: null, measuredLift: null },
      disclosures: DISCLOSURES,
    };
  }

  private freeze(r: CampaignReport): void {
    this.db.db
      .prepare(
        `INSERT OR IGNORE INTO campaign_reports (campaign_id, version, status, cutoff_ms, frozen_at_ms, json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(r.campaignId, r.version, r.status, r.cutoffMs, r.frozenAtMs, JSON.stringify(r));
  }
}
