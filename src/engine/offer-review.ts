/**
 * Ops review of a proposed Voucher offer (issue #41).
 *
 * The operator opens the AI proposal as an editable draft, changes any term,
 * and approves exactly that draft. This module is pure: the client uses it to
 * recompute totals and show errors while editing; the server runs the same
 * checks again, with live venue state and sponsor balances, before it stores
 * the campaign. Nothing here rebuilds a different offer.
 */
import type { VoucherCampaign } from './types.js';
import { ORGANIZER_FUNDER, SPONSOR_SEEDS, TARGET_BAR_IDS, VENUE_BY_ID } from './nibiru-venues.js';
import { ABSORB_FACTOR, CIRCUIT_BREAKER_WAIT_MIN } from './water-filling.js';

export interface OfferTermsTarget {
  venueId: string;
  /** Total Vouchers for this Target bar (0 drops it) */
  cap: number;
  discountPct: number;
  discountCapEur: number;
  /** Funder: a sponsor from SPONSOR_SEEDS or the organizer */
  sponsorName: string;
}

export interface ReviewedOfferTerms {
  /** The proposal the draft started from; approval fails if it is gone or replaced */
  baseCampaignId: string;
  /** Edit counter of the draft (0 = unchanged suggestion) */
  revision: number;
  originVenueId: string;
  targets: OfferTermsTarget[];
  mediaFeePerRedeemEur: number;
  budgetCeilingEur: number;
  /** How long fans can claim the offer once approved, minutes */
  validityMin: number;
  fanCopyRo: string;
}

/** Stored on the approved campaign: what Ops changed against the suggestion */
export interface OfferReviewRecord {
  baseCampaignId: string;
  revision: number;
  changed: string[];
  approvedAtMs: number;
}

export const OFFER_LIMITS = {
  maxDiscountPct: 25,
  maxDiscountCapEur: 5,
  maxMediaFeeEur: 2,
  maxTargetCap: 300,
  maxTotalCap: 600,
  minValidityMin: 5,
  maxValidityMin: 60,
  maxFanCopy: 280,
} as const;

/** Funders Ops may pick */
export const OFFER_FUNDERS: string[] = Array.from(
  new Set([...SPONSOR_SEEDS.filter((s) => s.discountCapEur > 0).map((s) => s.sponsorName), ORGANIZER_FUNDER]),
);

export type OfferTermsErrorCode =
  | 'BAD_ORIGIN'
  | 'BAD_TARGET'
  | 'TARGET_UNAVAILABLE'
  | 'BAD_CAP'
  | 'NO_CAP'
  | 'BAD_DISCOUNT'
  | 'BAD_SPONSOR'
  | 'BAD_FEE'
  | 'BAD_VALIDITY'
  | 'BAD_COPY'
  | 'OVER_BUDGET'
  | 'OVER_SPONSOR_BUDGET';

export interface OfferTermsIssue {
  code: OfferTermsErrorCode;
  field: string;
  messageRo: string;
}

export interface OfferVenueView {
  opStatus?: string;
  severity?: string;
  effectiveWaitMin?: number;
}

export interface OfferTermsContext {
  venues: Record<string, OfferVenueView | undefined>;
  /** In this build every redirect starts at the surge bar: the origin cannot move. */
  fixedOriginVenueId?: string;
  /** Sponsor money still free, EUR (server: live ledger). Omit to skip the check. */
  sponsorAvailableEur?: (sponsorName: string) => number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const isNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

export function termsFromCampaign(c: VoucherCampaign): ReviewedOfferTerms {
  return {
    baseCampaignId: c.campaignId,
    revision: 0,
    originVenueId: c.originVenueId,
    targets: c.allocations.map((a) => ({
      venueId: a.venueId,
      cap: a.cap,
      discountPct: a.discountPct,
      discountCapEur: a.discountCapEur,
      sponsorName: a.sponsorName,
    })),
    mediaFeePerRedeemEur: c.mediaFeePerRedeemEur,
    budgetCeilingEur: c.budgetCeilingEur,
    validityMin: Math.max(1, Math.round((c.expiresAtMs - c.createdAtMs) / 60_000)),
    fanCopyRo: c.fanCopyRo,
  };
}

export const totalCapOf = (t: ReviewedOfferTerms) => t.targets.reduce((s, x) => s + (isNum(x.cap) ? x.cap : 0), 0);

/** Worst case cost if every Voucher is redeemed at its full cap: Σ cap × (discount cap + media fee) */
export function requiredBudgetEur(t: ReviewedOfferTerms): number {
  return round2(t.targets.reduce((s, x) => s + x.cap * (x.discountCapEur + t.mediaFeePerRedeemEur), 0));
}

/** Held per funder at full liability, EUR */
export function liabilityBySponsorEur(t: ReviewedOfferTerms): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of t.targets) out[x.sponsorName] = round2((out[x.sponsorName] ?? 0) + x.cap * (x.discountCapEur + t.mediaFeePerRedeemEur));
  return out;
}

/** Projected Target wait once its cap fills (same model as the allocator; Modelled) */
export function projectedTargetWaitMin(venueId: string, currentWaitMin: number, cap: number): number {
  const mu = VENUE_BY_ID[venueId]?.serviceRatePerMin ?? 0;
  if (mu <= 0) return currentWaitMin;
  return Math.round((currentWaitMin + cap / (mu * ABSORB_FACTOR)) * 10) / 10;
}

export function targetUnavailable(v: OfferVenueView | undefined): boolean {
  return !v || v.opStatus !== 'open' || v.severity === 'outage';
}

/** Hard errors: the server rejects the draft if any is present */
export function offerTermsErrors(t: ReviewedOfferTerms, ctx: OfferTermsContext): OfferTermsIssue[] {
  const out: OfferTermsIssue[] = [];
  const add = (code: OfferTermsErrorCode, field: string, messageRo: string) => out.push({ code, field, messageRo });
  const L = OFFER_LIMITS;
  const origin = VENUE_BY_ID[t.originVenueId];
  if (!origin || origin.kind !== 'bar') add('BAD_ORIGIN', 'originVenueId', 'Originea trebuie să fie un bar din festival.');
  else if (ctx.fixedOriginVenueId && t.originVenueId !== ctx.fixedOriginVenueId) {
    add('BAD_ORIGIN', 'originVenueId', 'Originea e barul cu coada mare; nu se poate muta în această versiune.');
  }
  const seen = new Set<string>();
  for (const [i, x] of t.targets.entries()) {
    const f = `targets.${i}`;
    const name = VENUE_BY_ID[x.venueId]?.shortName ?? x.venueId;
    if (!(TARGET_BAR_IDS as readonly string[]).includes(x.venueId) || seen.has(x.venueId) || x.venueId === t.originVenueId) {
      add('BAD_TARGET', `${f}.venueId`, `${name}: nu poate fi bar țintă (dublat, e originea sau nu e bar țintă).`);
      continue;
    }
    seen.add(x.venueId);
    if (!Number.isInteger(x.cap) || x.cap < 0 || x.cap > L.maxTargetCap) {
      add('BAD_CAP', `${f}.cap`, `${name}: numărul de vouchere trebuie să fie întreg, între 0 și ${L.maxTargetCap}.`);
    }
    if (x.cap > 0 && targetUnavailable(ctx.venues[x.venueId])) {
      add('TARGET_UNAVAILABLE', `${f}.venueId`, `${name} e închis sau în pană acum. Pune 0 vouchere acolo.`);
    }
    if (!isNum(x.discountPct) || x.discountPct < 0 || x.discountPct > L.maxDiscountPct) {
      add('BAD_DISCOUNT', `${f}.discountPct`, `${name}: reducerea e între 0 și ${L.maxDiscountPct}%.`);
    }
    if (!isNum(x.discountCapEur) || x.discountCapEur < 0 || x.discountCapEur > L.maxDiscountCapEur) {
      add('BAD_DISCOUNT', `${f}.discountCapEur`, `${name}: plafonul reducerii e între €0 și €${L.maxDiscountCapEur}.`);
    }
    if (!OFFER_FUNDERS.includes(x.sponsorName)) add('BAD_SPONSOR', `${f}.sponsorName`, `${name}: finanțator necunoscut.`);
  }
  const total = totalCapOf(t);
  if (total <= 0) add('NO_CAP', 'targets', 'Oferta are nevoie de cel puțin un voucher.');
  if (total > L.maxTotalCap) add('BAD_CAP', 'targets', `Cel mult ${L.maxTotalCap} vouchere într-o ofertă.`);
  if (!isNum(t.mediaFeePerRedeemEur) || t.mediaFeePerRedeemEur < 0 || t.mediaFeePerRedeemEur > L.maxMediaFeeEur) {
    add('BAD_FEE', 'mediaFeePerRedeemEur', `Taxa media e între €0 și €${L.maxMediaFeeEur} pe răscumpărare.`);
  }
  if (!Number.isInteger(t.validityMin) || t.validityMin < L.minValidityMin || t.validityMin > L.maxValidityMin) {
    add('BAD_VALIDITY', 'validityMin', `Oferta stă deschisă între ${L.minValidityMin} și ${L.maxValidityMin} min.`);
  }
  const copy = typeof t.fanCopyRo === 'string' ? t.fanCopyRo.trim() : '';
  if (!copy || copy.length > L.maxFanCopy) add('BAD_COPY', 'fanCopyRo', `Textul pentru fani are între 1 și ${L.maxFanCopy} caractere.`);
  if (out.length) return out;
  const need = requiredBudgetEur(t);
  if (!isNum(t.budgetCeilingEur) || t.budgetCeilingEur < need) {
    add('OVER_BUDGET', 'budgetCeilingEur', `Costul maxim e ${eur(need)}, peste bugetul de ${eur(t.budgetCeilingEur ?? 0)}. Crește bugetul sau scade voucherele.`);
  }
  if (ctx.sponsorAvailableEur) {
    for (const [name, need] of Object.entries(liabilityBySponsorEur(t))) {
      if (need <= 0) continue;
      const free = ctx.sponsorAvailableEur(name);
      if (free < need) add('OVER_SPONSOR_BUDGET', 'targets', `${name} mai are ${eur(Math.max(0, free))} liberi, oferta cere ${eur(need)}.`);
    }
  }
  return out;
}

/** Euro with ro-RO decimals (€12,50); a cleared input shows a dash, never NaN. */
function eur(n: number): string {
  return Number.isFinite(n) ? `€${n.toFixed(2).replace('.', ',')}` : '–';
}

/** A number as typed, ro-RO decimals; a cleared input shows a dash. */
function num(n: number): string {
  return Number.isFinite(n) ? String(n).replace('.', ',') : '–';
}

/** Soft warnings: allowed, but Ops should see them before approving */
export function offerTermsWarnings(t: ReviewedOfferTerms, ctx: OfferTermsContext): string[] {
  const out: string[] = [];
  for (const x of t.targets) {
    if (x.cap <= 0) continue;
    const v = ctx.venues[x.venueId];
    const after = projectedTargetWaitMin(x.venueId, v?.effectiveWaitMin ?? 0, x.cap);
    if (after >= CIRCUIT_BREAKER_WAIT_MIN) {
      out.push(`${VENUE_BY_ID[x.venueId]?.shortName ?? x.venueId} ajunge la ~${num(after)} min. Peste ${CIRCUIT_BREAKER_WAIT_MIN} min barul se retrage singur din campanie.`);
    }
  }
  return out;
}

export interface OfferChange {
  field: string;
  labelRo: string;
  before: string;
  after: string;
}


/** What the draft changes against the original suggestion */
export function diffOfferTerms(base: ReviewedOfferTerms, draft: ReviewedOfferTerms): OfferChange[] {
  const out: OfferChange[] = [];
  const push = (field: string, labelRo: string, b: string, a: string) => {
    if (b !== a) out.push({ field, labelRo, before: b, after: a });
  };
  push('originVenueId', 'Origine', VENUE_BY_ID[base.originVenueId]?.shortName ?? base.originVenueId, VENUE_BY_ID[draft.originVenueId]?.shortName ?? draft.originVenueId);
  const ids = Array.from(new Set([...base.targets.map((x) => x.venueId), ...draft.targets.map((x) => x.venueId)]));
  for (const id of ids) {
    const b = base.targets.find((x) => x.venueId === id);
    const a = draft.targets.find((x) => x.venueId === id);
    const n = VENUE_BY_ID[id]?.shortName ?? id;
    push(`cap:${id}`, `${n} · vouchere`, num(b?.cap ?? 0), num(a?.cap ?? 0));
    if (a && b) {
      push(`discountPct:${id}`, `${n} · reducere`, `${num(b.discountPct)}%`, `${num(a.discountPct)}%`);
      push(`discountCapEur:${id}`, `${n} · plafon`, eur(b.discountCapEur), eur(a.discountCapEur));
      push(`sponsorName:${id}`, `${n} · finanțator`, b.sponsorName, a.sponsorName);
    }
  }
  push('mediaFeePerRedeemEur', 'Taxă media', eur(base.mediaFeePerRedeemEur), eur(draft.mediaFeePerRedeemEur));
  push('budgetCeilingEur', 'Buget maxim', eur(base.budgetCeilingEur), eur(draft.budgetCeilingEur));
  push('validityMin', 'Valabilă', `${num(base.validityMin)} min`, `${num(draft.validityMin)} min`);
  push('fanCopyRo', 'Text fani', base.fanCopyRo, draft.fanCopyRo);
  return out;
}

/** Parse an untrusted request body into terms; null when the shape is wrong */
export function parseOfferTerms(raw: unknown): ReviewedOfferTerms | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.baseCampaignId !== 'string' || typeof r.originVenueId !== 'string' || !Array.isArray(r.targets)) return null;
  if (r.targets.length > 10) return null;
  const targets: OfferTermsTarget[] = [];
  for (const x of r.targets) {
    if (!x || typeof x !== 'object') return null;
    const o = x as Record<string, unknown>;
    if (typeof o.venueId !== 'string' || typeof o.sponsorName !== 'string') return null;
    if (!isNum(o.cap) || !isNum(o.discountPct) || !isNum(o.discountCapEur)) return null;
    targets.push({ venueId: o.venueId, cap: o.cap, discountPct: o.discountPct, discountCapEur: o.discountCapEur, sponsorName: o.sponsorName });
  }
  if (!isNum(r.mediaFeePerRedeemEur) || !isNum(r.budgetCeilingEur) || !isNum(r.validityMin) || typeof r.fanCopyRo !== 'string') return null;
  return {
    baseCampaignId: r.baseCampaignId,
    revision: isNum(r.revision) ? Math.max(0, Math.floor(r.revision)) : 0,
    originVenueId: r.originVenueId,
    targets,
    mediaFeePerRedeemEur: r.mediaFeePerRedeemEur,
    budgetCeilingEur: r.budgetCeilingEur,
    validityMin: r.validityMin,
    fanCopyRo: r.fanCopyRo,
  };
}

/** The intervention panel's fixed euro tier as a draft (same terms the old one-tap approval wrote) */
export function withFixedEurTier(t: ReviewedOfferTerms, tierEur: 0 | 1 | 2 | 3, aovEur: number): ReviewedOfferTerms {
  const pct = tierEur === 0 ? 0 : Math.min(OFFER_LIMITS.maxDiscountPct, Math.round((tierEur / Math.max(1, aovEur)) * 100));
  const first = t.targets.find((x) => x.cap > 0) ?? t.targets[0];
  const bar = first ? (VENUE_BY_ID[first.venueId]?.shortName ?? first.venueId) : 'bar';
  const next: ReviewedOfferTerms = {
    ...t,
    revision: t.revision + 1,
    targets: t.targets.map((x) => ({ ...x, discountPct: pct, discountCapEur: tierEur })),
    fanCopyRo: tierEur === 0 ? `Direcții gratuite: coadă mai scurtă la ${bar}.` : `-${tierEur} € la ${bar} · ofertă limitată`,
  };
  // a €2/€3 tier costs more than the plan's ceiling: raise it so the draft can be approved as is
  return { ...next, budgetCeilingEur: Math.max(t.budgetCeilingEur, requiredBudgetEur(next)) };
}
