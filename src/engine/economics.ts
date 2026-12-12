import type { OperatingMode, SponsorAuctionBid } from './types.js';
import { ORGANIZER_FUNDER, SPONSOR_SEEDS } from './nibiru-venues.js';

export interface WaveEconomicsInput {
  capSlots: number; // e.g. 220
  redeemedCount: number; // live verified or projected (e.g. 176)
  aovEur: number; // 12.00 (surge bar) | 15.00 (Promenade)
  discountRate: number; // 0.15
  discountCapEur: number; // 1.50 (surge) | 2.00 (Promenade)
  mediaFeePerRedeemEur: number; // 0.50 (surge) | 0.75 (Promenade)
  originDemandPerHour: number; // e.g. 680 arrivals/h at BAR 13
  originCapacityPerHour: number; // e.g. 420 orders/h physical bartender cap
  originWaitMin: number;
  destWaitMin: number;
  mode: OperatingMode;
  effectiveDiscountOverrideEur?: number; // reflects closed-loop -10% -> -15% stepping
}

export interface WaveEconomicsOutput {
  windowLabel: string;
  discountPerRedeemEur: number;
  allInCpaEur: number;
  maxDiscountCeilingEur: number;
  maxTotalBudgetCeilingEur: number;
  sponsorDiscountSpendEur: number;
  mediaFeeRevenueEur: number;
  totalSponsorSpendEur: number;
  directVerifiedGmvEur: number;
  incrementalityRate: number;
  netIncrementalDirectGmvEur: number;
  directRoasAllIn: number;
  directRoasDiscountOnly: number;
  netIncrementalRoasAllIn: number;
  modeledTotalWaveGmvWithSquadEur: number;
  incrementalTopUpFeeEur: number;
  atRiskOriginGmvPerHourEur: number;
}

/** Display rate for fan-facing RON amounts (1 EUR ≈ 5 RON; 1,50 € cap = 7,5 RON) */
export const EUR_TO_RON = 5;

export function eurToRon(eur: number): number {
  return Math.round(eur * EUR_TO_RON * 10) / 10;
}

/**
 * Revenue at risk (Modelled): fans who reach the bar and walk away because of the line.
 * lost orders/h = arrivals/h × P(walk away | wait), × AOV. Queued fans are not lost,
 * they are served later, so the over-capacity backlog is not counted here. The store
 * passes the bar's steady background flow, so the figure reads "what this line costs
 * per hour while it lasts", not the one-off set-end pulse.
 */
export function lostGmvPerHourEur(arrivalsPerHour: number, waitMin: number, aovEur: number): number {
  return Math.round(Math.max(0, arrivalsPerHour) * barclaycardWalkAwayProb(waitMin) * aovEur);
}

/** Barclaycard-grounded Hill walk-away probability curve: exact 36.0% at 9 min */
export function barclaycardWalkAwayProb(waitMin: number): number {
  if (waitMin <= 0.1) return 0;
  const k = 2.5;
  const w0 = 8.8;
  const bMax = 0.7;
  const wk = Math.pow(waitMin, k);
  return bMax * (wk / (wk + Math.pow(w0, k)));
}

/** Single source of truth for Ops KPIs, What-If curves, and AI Sponsor ROI PDF */
export function computeWaveEconomics(input: WaveEconomicsInput): WaveEconomicsOutput {
  const baseDiscount = Math.min(input.aovEur * input.discountRate, input.discountCapEur);
  const discountPerRedeemEur =
    input.effectiveDiscountOverrideEur !== undefined
      ? Math.min(input.effectiveDiscountOverrideEur, input.discountCapEur)
      : baseDiscount;

  const allInCpaEur = Number((discountPerRedeemEur + input.mediaFeePerRedeemEur).toFixed(2));
  const maxDiscountCeilingEur = Number((input.capSlots * baseDiscount).toFixed(2));
  const maxTotalBudgetCeilingEur = Number(
    (input.capSlots * (baseDiscount + input.mediaFeePerRedeemEur)).toFixed(2),
  );

  const sponsorDiscountSpendEur = Number((input.redeemedCount * discountPerRedeemEur).toFixed(2));
  const mediaFeeRevenueEur = Number((input.redeemedCount * input.mediaFeePerRedeemEur).toFixed(2));
  const totalSponsorSpendEur = Number((sponsorDiscountSpendEur + mediaFeeRevenueEur).toFixed(2));

  const directVerifiedGmvEur = Number((input.redeemedCount * input.aovEur).toFixed(2));

  // Capacity-grounded incrementality: saturated overflow yields up to 85% net new throughput;
  // unsaturated weekday Promenade routing uses conservative 50% incrementality haircut.
  let incrementalityRate = 0.5;
  if (input.mode === 'surge') {
    const overflow = Math.max(0, input.originDemandPerHour - input.originCapacityPerHour);
    const saturatedShare =
      input.redeemedCount > 0 ? Math.min(1, overflow / input.redeemedCount) : 1;
    const abandonDelta = Math.max(
      0,
      barclaycardWalkAwayProb(input.originWaitMin) - barclaycardWalkAwayProb(input.destWaitMin),
    );
    const rawRate = saturatedShare * 0.85 + (1 - saturatedShare) * abandonDelta;
    incrementalityRate = Number(Math.max(0.35, Math.min(0.85, rawRate)).toFixed(2));
  }

  const netIncrementalDirectGmvEur = Number((directVerifiedGmvEur * incrementalityRate).toFixed(2));

  const directRoasAllIn =
    totalSponsorSpendEur > 0 ? Number((directVerifiedGmvEur / totalSponsorSpendEur).toFixed(2)) : 0;
  const directRoasDiscountOnly =
    sponsorDiscountSpendEur > 0
      ? Number((directVerifiedGmvEur / sponsorDiscountSpendEur).toFixed(2))
      : 0;
  const netIncrementalRoasAllIn =
    totalSponsorSpendEur > 0
      ? Number((netIncrementalDirectGmvEur / totalSponsorSpendEur).toFixed(2))
      : 0;

  const modeledTotalWaveGmvWithSquadEur = Number((directVerifiedGmvEur * 1.35).toFixed(2));
  const incrementalTopUpFeeEur = Number((netIncrementalDirectGmvEur * 0.55 * 0.03).toFixed(2));

  const atRiskOriginGmvPerHourEur = lostGmvPerHourEur(input.originDemandPerHour, input.originWaitMin, input.aovEur);

  return {
    windowLabel: input.mode === 'surge' ? 'per val 1h (22:55–23:55)' : 'per fereastră 2h Promenadă',
    discountPerRedeemEur,
    allInCpaEur,
    maxDiscountCeilingEur,
    maxTotalBudgetCeilingEur,
    sponsorDiscountSpendEur,
    mediaFeeRevenueEur,
    totalSponsorSpendEur,
    directVerifiedGmvEur,
    incrementalityRate,
    netIncrementalDirectGmvEur,
    directRoasAllIn,
    directRoasDiscountOnly,
    netIncrementalRoasAllIn,
    modeledTotalWaveGmvWithSquadEur,
    incrementalTopUpFeeEur,
    atRiskOriginGmvPerHourEur,
  };
}

/** Multi-sponsor real-time auction clearing eScore = BidCPA * Relevance * Pacing */
export function runSponsorAuction(
  targetVenueIds: string[],
  spentBySponsor: Record<string, number> = {},
): { bids: SponsorAuctionBid[]; winnerByVenue: Record<string, string> } {
  const winnerByVenue: Record<string, string> = {};
  const wonBySponsor: Record<string, string[]> = {};

  for (const venueId of targetVenueIds) {
    // nobody bids: the organizer pays (never a hardcoded brand)
    let bestSponsor = ORGANIZER_FUNDER;
    let bestScore = -1;
    for (const s of SPONSOR_SEEDS) {
      // free water (Lidl) funds no bar discount; category, brand and organizer funders all bid
      if (s.discountCapEur <= 0) continue;
      const rel = s.relevanceByVenue[venueId] ?? 0;
      if (rel <= 0) continue;
      const remaining = Math.max(0, s.budgetTotalEur - (spentBySponsor[s.sponsorName] ?? 0));
      const pacing = Math.min(1, remaining / Math.max(1, s.budgetTotalEur * 0.25));
      const score = s.bidCpaEur * rel * pacing;
      if (score > bestScore) {
        bestScore = score;
        bestSponsor = s.sponsorName;
      }
    }
    winnerByVenue[venueId] = bestSponsor;
    wonBySponsor[bestSponsor] = [...(wonBySponsor[bestSponsor] ?? []), venueId];
  }

  const bids: SponsorAuctionBid[] = SPONSOR_SEEDS.map((s) => {
    const spent = spentBySponsor[s.sponsorName] ?? 0;
    const remaining = Math.max(0, Number((s.budgetTotalEur - spent).toFixed(2)));
    const maxRel = Math.max(...Object.values(s.relevanceByVenue), 1);
    const pacing = Math.min(1, remaining / Math.max(1, s.budgetTotalEur * 0.25));
    return {
      sponsorId: s.sponsorId,
      sponsorName: s.sponsorName,
      category: s.category,
      bidCpaEur: s.bidCpaEur,
      discountCapEur: s.discountCapEur,
      mediaFeeEur: s.mediaFeeEur,
      budgetTotalEur: s.budgetTotalEur,
      budgetRemainingEur: remaining,
      relevanceScore: maxRel,
      eScore: Number((s.bidCpaEur * maxRel * pacing).toFixed(2)),
      wonVenueIds: wonBySponsor[s.sponsorName] ?? [],
      guardrailNote: s.guardrailNote,
    };
  });

  return { bids, winnerByVenue };
}

export const SEASONAL_MODELED_SUMMARY = {
  beachPlease5d: {
    label: 'Beach, Please! · 5 zile (€11M cashless)',
    redemptionsBase: 33000,
    netIncrementalGmvBase: 336600,
    withSquadBase: 454410,
    directAdTechCash: 34054,
  },
  nibiru53d: {
    label: 'Nibiru Sezon · 53 zile (2M vizitatori)',
    redemptionsBase: 100000,
    netIncrementalGmvBase: 844500,
    directAdTechCash: 98750,
  },
  combinedAnnual: {
    redemptionsRange: '84K – 205K (133K bază)',
    netIncrementalGmvBase: 1181100,
    directAdTechCashBase: 132804,
    totalPnlImpactRange: '€189K – €503K (~€310K bază)',
  },
};
