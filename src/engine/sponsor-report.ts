import type { RadarWorldState } from './types';
import { funderKindOf, type FunderKind } from './nibiru-venues.js';

/*
 * Sponsor report projection. One pure function turns a server snapshot into the
 * figures used by the ops panel, the printable report and the CSV, so all three agree.
 *
 * Every figure comes from server state: `kpis` for totals, the auction ledger for
 * per-sponsor budgets, listed vouchers for per-sponsor counts. Nothing is recomputed
 * with client-side rates. Each line carries its basis:
 *   observed  - counted from real scans
 *   derived   - observed count × tariff or assumed basket (server economics)
 *   modelled  - simulator / model output, never measured
 *   simulated - synthetic crowd traffic, kept out of observed totals
 */

export type ReportBasis = 'observed' | 'derived' | 'modelled' | 'simulated';
export type ReportUnit = 'count' | 'eur' | 'ratio' | 'eur_per_h';

export interface ReportLine {
  key: string;
  label: string;
  value: number | null;
  unit: ReportUnit;
  basis: ReportBasis;
  note?: string;
}

export interface ReportSection {
  id: 'observed' | 'estimated' | 'simulated';
  title: string;
  lines: ReportLine[];
}

export interface SponsorReportRow {
  sponsorName: string;
  /** category brand, out-of-category brand, or the organizer (festival) */
  funderKind: FunderKind;
  /**
   * The one figure this funder buys: a brand pays per real scan at its counter;
   * the organizer pays per fan moved out of a jam (a real scan at the quieter bar).
   */
  headline: { key: 'eur_per_scan' | 'eur_per_fan_moved'; label: string; valueEur: number | null };
  category: string;
  budgetEur: number;
  /** held + settled in the server ledger, all sources */
  committedEurAllSources: number;
  remainingEur: number;
  claimsObserved: number;
  redeemedObserved: number;
  redeemedSimulated: number;
}

export interface SponsorReportProjection {
  meta: {
    /** server clock of the snapshot */
    generatedAtMs: number;
    /** server tick, used as the snapshot revision */
    revision: number;
    simClockLabel: string;
    mode: RadarWorldState['mode'];
    campaignId: string | null;
    /** no reconciled report version exists yet */
    status: 'provisional';
  };
  sections: ReportSection[];
  sponsors: SponsorReportRow[];
  /** per-sponsor observed redemptions summed over the listed vouchers */
  sponsorObservedSum: number;
  /** false when the voucher list does not add up to kpis.verifiedRedemptions (list is capped) */
  sponsorRowsReconciled: boolean;
  simulatedAvailable: boolean;
}

const num = (n: number | null | undefined): number | null => (typeof n === 'number' && Number.isFinite(n) ? n : null);

export function buildSponsorReport(state: RadarWorldState): SponsorReportProjection {
  const k = state.kpis;
  const observed = num(k.verifiedRedemptions) ?? 0;
  // Ratios on zero observed scans would only echo model defaults.
  const ifScans = (n: number | null | undefined) => (observed > 0 ? num(n) : null);
  const simulatedAvailable = typeof k.simulatedRedemptions === 'number';

  const sections: ReportSection[] = [
    {
      id: 'observed',
      title: 'Scanări reale',
      lines: [
        { key: 'redemptions_observed', label: 'Răscumpărări scanate la casă', value: observed, unit: 'count', basis: 'observed' },
        { key: 'redemptions_observed_offline', label: 'din care scanate offline', value: num(k.offlineVerifiedRedemptions), unit: 'count', basis: 'observed' },
        { key: 'sponsor_discount_eur', label: 'Reduceri suportate de sponsori', value: num(k.sponsorDiscountSpendEur), unit: 'eur', basis: 'derived', note: 'scanări × reducere pe coșul presupus' },
        { key: 'media_fee_eur', label: 'Taxă media Queue Radar', value: num(k.mediaFeeRevenueEur), unit: 'eur', basis: 'derived', note: 'scanări × tarif' },
        { key: 'sponsor_spend_eur', label: 'Cost total sponsori', value: num(k.totalSponsorSpendEur), unit: 'eur', basis: 'derived' },
        { key: 'cpa_all_in_eur', label: 'Cost per răscumpărare', value: ifScans(k.allInCpaEur), unit: 'eur', basis: 'derived' },
      ],
    },
    {
      id: 'estimated',
      title: 'Estimări de model',
      lines: [
        { key: 'gmv_estimated_eur', label: 'GMV estimat la casă', value: num(k.directVerifiedGmvEur), unit: 'eur', basis: 'modelled', note: 'coș mediu presupus × scanări reale' },
        { key: 'gmv_net_incremental_eur', label: 'GMV net incremental', value: ifScans(k.netIncrementalGmvEur), unit: 'eur', basis: 'modelled', note: 'model, fără grup de control' },
        { key: 'roas_direct', label: 'ROAS direct', value: ifScans(k.directRoasAllIn), unit: 'ratio', basis: 'modelled' },
        { key: 'roas_net_incremental', label: 'ROAS incremental (nemăsurat)', value: ifScans(k.netRoasAllIn), unit: 'ratio', basis: 'modelled', note: 'necesită grup de control' },
        { key: 'at_risk_gmv_eur_per_h', label: 'Vânzări în risc (baruri și mâncare deschise)', value: num(k.atRiskGmvEurPerHr), unit: 'eur_per_h', basis: 'modelled' },
      ],
    },
    {
      id: 'simulated',
      title: 'Trafic simulat',
      lines: [
        { key: 'redemptions_simulated', label: 'Răscumpărări simulate', value: num(k.simulatedRedemptions), unit: 'count', basis: 'simulated' },
        { key: 'gmv_simulated_eur', label: 'GMV', value: num(k.simulatedGmvEur), unit: 'eur', basis: 'simulated', note: 'coș mediu presupus × răscumpărări simulate' },
      ],
    },
  ];

  const sponsors: SponsorReportRow[] = state.sponsorAuction.map((b) => {
    let claimsObserved = 0;
    let redeemedObserved = 0;
    let redeemedSimulated = 0;
    for (const v of state.vouchers) {
      if (v.sponsorName !== b.sponsorName) continue;
      const src = v.source ?? 'observed';
      if (src === 'observed') {
        claimsObserved++;
        if (v.status === 'redeemed') redeemedObserved++;
      } else if (src === 'simulation' && v.status === 'redeemed') {
        redeemedSimulated++;
      }
    }
    const funderKind = funderKindOf(b.sponsorName);
    const committed = Math.max(0, b.budgetTotalEur - b.budgetRemainingEur);
    const perScan = redeemedObserved > 0 ? Math.round((committed / redeemedObserved) * 100) / 100 : null;
    return {
      sponsorName: b.sponsorName,
      funderKind,
      headline:
        funderKind === 'organizer'
          ? { key: 'eur_per_fan_moved' as const, label: 'Cost / fan mutat din coadă', valueEur: perScan }
          : { key: 'eur_per_scan' as const, label: 'Cost / scanare reală', valueEur: perScan },
      category: b.category,
      budgetEur: b.budgetTotalEur,
      committedEurAllSources: Math.max(0, b.budgetTotalEur - b.budgetRemainingEur),
      remainingEur: b.budgetRemainingEur,
      claimsObserved,
      redeemedObserved,
      redeemedSimulated,
    };
  });
  const sponsorObservedSum = sponsors.reduce((s, r) => s + r.redeemedObserved, 0);

  return {
    meta: {
      generatedAtMs: state.serverTimeMs,
      revision: state.tick,
      simClockLabel: state.simClockLabel,
      mode: state.mode,
      campaignId: state.activeCampaign?.campaignId ?? null,
      status: 'provisional',
    },
    sections,
    sponsors,
    sponsorObservedSum,
    sponsorRowsReconciled: sponsorObservedSum === observed,
    simulatedAvailable,
  };
}

/* ---------------------------------------------------------------- CSV */

const BASIS_LABEL: Record<ReportBasis, string> = {
  observed: 'observat',
  derived: 'calculat din scanări',
  modelled: 'estimat (model)',
  simulated: 'simulat',
};

export function basisLabel(b: ReportBasis): string {
  return BASIS_LABEL[b];
}

/** RFC 4180 cell; text cells that a spreadsheet would run as a formula get a leading quote. */
function cell(v: string | number | null): string {
  if (v === null) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(Math.round(v * 100) / 100) : '';
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n;]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function sponsorReportCsv(p: SponsorReportProjection): string {
  const rows: (string | number | null)[][] = [['sectiune', 'cheie', 'indicator', 'valoare', 'unitate', 'baza']];
  const m = p.meta;
  rows.push(
    ['meta', 'generated_at', 'Generat (ora serverului)', new Date(m.generatedAtMs).toISOString(), 'iso8601', ''],
    ['meta', 'revision', 'Revizie snapshot (tick server)', m.revision, 'count', ''],
    ['meta', 'festival_clock', 'Ora festivalului', m.simClockLabel, 'text', ''],
    ['meta', 'mode', 'Mod', m.mode, 'text', ''],
    ['meta', 'campaign_id', 'Campanie activă', m.campaignId ?? '', 'text', ''],
    ['meta', 'status', 'Stare raport', 'provizoriu, nereconciliat', 'text', ''],
  );
  for (const s of p.sections) {
    for (const l of s.lines) rows.push([s.id, l.key, l.label, l.value, l.unit, basisLabel(l.basis)]);
  }
  for (const r of p.sponsors) {
    const id = `sponsor:${r.sponsorName}`;
    rows.push(
      [id, 'funder_kind', 'Tip finanțator', r.funderKind, 'text', ''],
      [id, r.headline.key, r.headline.label, r.headline.valueEur, 'eur', 'calculat din scanări'],
      [id, 'budget_eur', 'Buget', r.budgetEur, 'eur', 'registru server'],
      [id, 'committed_eur_all_sources', 'Angajat real (rezervat + decontat, doar fani reali; simularea nu cheltuie)', r.committedEurAllSources, 'eur', 'registru server'],
      [id, 'remaining_eur', 'Rămas', r.remainingEur, 'eur', 'registru server'],
      [id, 'claims_observed', 'Claim-uri reale (vouchere listate)', r.claimsObserved, 'count', 'observat'],
      [id, 'redemptions_observed', 'Răscumpărări reale (vouchere listate)', r.redeemedObserved, 'count', 'observat'],
      [id, 'redemptions_simulated', 'Răscumpărări simulate (vouchere listate)', r.redeemedSimulated, 'count', 'simulat'],
    );
  }
  rows.push(['meta', 'sponsor_rows_reconciled', 'Rânduri sponsor = total server', p.sponsorRowsReconciled ? 'da' : 'nu', 'text', '']);
  // BOM so spreadsheet apps read the Romanian diacritics as UTF-8
  return '﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

export function sponsorReportFilename(p: SponsorReportProjection): string {
  // festival time, like the screen: a laptop on UTC must not name a 00:30 snapshot «…1212-2230»
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Bucharest',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(p.meta.generatedAtMs));
  const get = (t: Intl.DateTimeFormatPartTypes) => parts.find((x) => x.type === t)?.value ?? '00';
  const stamp = `${get('year')}${get('month')}${get('day')}-${get('hour')}${get('minute')}`;
  return `queue-radar-sponsori-${stamp}-rev${p.meta.revision}.csv`;
}
