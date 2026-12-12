/**
 * Flash activation: a short-lived, sponsor-paid thing at a quiet spot near a
 * jam (sampling, DJ pop-up, merch drop, photo booth, water and shade) with a
 * fixed number of slots. A fan Claims a slot and gets a signed pass; staff at
 * the spot Redeem it. Pure logic, shared by the server and the UI.
 *
 * Money is integer cents. A slot costs the sponsor `costPerSlotCents` once,
 * held at Claim, settled at Redeem, released on Expiry. Observed passes are
 * checked against the activation budget; simulated ones use slots only and are
 * reported apart.
 */
import { NIBIRU_VENUES, SPONSOR_SEEDS, VENUE_BY_ID, walkMinBetween } from './nibiru-venues.js';
import type { VenueLiveState } from './types.js';
import { ACTIVE_PASS_RO } from './active-pass.js';
import { redeemExpiresAtSec, type RedeemAllowance } from './redemption-window.js';

export type FlashKind = 'sampling' | 'dj' | 'merch' | 'photo' | 'water';
export type FlashStatus = 'live' | 'ended';
export type FlashSource = 'observed' | 'simulation';

export interface FlashKindSpec {
  labelRo: string;
  /** What the fan gets, shown on the card */
  perkRo: string;
  sponsorName: string;
  costPerSlotCents: number;
  /** Relative pull on the jammed line (simulation only) */
  appeal: number;
}

/** Sponsors come from SPONSOR_SEEDS; no alcohol sponsor (activations reach under-18 fans too) */
export const FLASH_KINDS: Record<FlashKind, FlashKindSpec> = {
  sampling: { labelRo: 'Degustare gratuită', perkRo: 'Doză gratuită Red Bull', sponsorName: 'Red Bull', costPerSlotCents: 90, appeal: 0.9 },
  dj: { labelRo: 'DJ surpriză', perkRo: 'Set DJ de 20 min, intrare în față', sponsorName: 'Red Bull', costPerSlotCents: 40, appeal: 0.8 },
  merch: { labelRo: 'Merch gratuit', perkRo: 'Tricou ediție limitată', sponsorName: 'BT Pay', costPerSlotCents: 250, appeal: 1 },
  photo: { labelRo: 'Cabină foto', perkRo: 'Poză printată gratuit', sponsorName: 'BT Pay', costPerSlotCents: 80, appeal: 0.6 },
  water: { labelRo: 'Apă și umbră', perkRo: 'Apă rece gratuită, la umbră', sponsorName: 'Lidl CSR', costPerSlotCents: 40, appeal: 1 },
};

export const FLASH_KIND_IDS = Object.keys(FLASH_KINDS) as FlashKind[];
export const FLASH_MAX_WALK_MIN = 4;
export const FLASH_MIN_DURATION_MIN = 5;
export const FLASH_MAX_DURATION_MIN = 30;
export const FLASH_MAX_SLOTS = 300;
export const FLASH_MAX_LIVE = 3;
/** A pass lives walk + buffer (passExpiresAtSec), and never more than this after the activation ends */
export const FLASH_PASS_AFTER_END_SEC = 5 * 60;
/** Redeem grace after expiry for a till that scanned in time and synced late */
export const FLASH_REDEEM_GRACE_MS = 30_000;
/** campNum range in the signed token: store Campaigns count up from 1 */
export const FLASH_CAMP_NUM_BASE = 0xf000;

export interface FlashActivation {
  id: string;
  campNum: number;
  kind: FlashKind;
  titleRo: string;
  perkRo: string;
  sponsorName: string;
  /** The jammed venue it pulls fans from */
  jamVenueId: string;
  /** Where it happens (a quiet venue; the pass is bound to it) */
  spotVenueId: string;
  walkMin: number;
  slots: number;
  costPerSlotCents: number;
  /** Observed liability cap (min of requested and sponsor money left at deploy) */
  budgetCapCents: number;
  startedAtMs: number;
  endsAtMs: number;
  status: FlashStatus;
  endedEarly: boolean;
  /** Copilot proposal it came from, if ops approved one */
  fromSuggestion: boolean;
  jamWaitAtStartMin: number;
}

export interface FlashCounts {
  /** Claimed, not yet Redeemed or Expired (holds a slot) */
  claimed: number;
  redeemed: number;
  expired: number;
}

export interface FlashLedger {
  observed: FlashCounts;
  simulated: FlashCounts;
  /** Observed money, cents */
  heldCents: number;
  spentCents: number;
  /** Simulated money (labelled, never charged) */
  simulatedSpentCents: number;
  /** Fans the simulator moved out of the jammed line (Modelled) */
  crowdMovedModelled: number;
}

export function emptyLedger(): FlashLedger {
  const z = (): FlashCounts => ({ claimed: 0, redeemed: 0, expired: 0 });
  return { observed: z(), simulated: z(), heldCents: 0, spentCents: 0, simulatedSpentCents: 0, crowdMovedModelled: 0 };
}

/** Slots in use: Claimed + Redeemed, both sources. Expired gives its slot back. */
export function committedSlots(l: FlashLedger): number {
  return l.observed.claimed + l.observed.redeemed + l.simulated.claimed + l.simulated.redeemed;
}

/** Slots the simulated crowd may never take, so real phones always find one */
export function simReserveSlots(slots: number): number {
  return Math.min(slots, Math.max(2, Math.ceil(slots * 0.25)));
}

export type FlashClaimRefusal = 'ENDED' | 'SOLD_OUT' | 'BUDGET_EXHAUSTED' | 'SIM_RESERVE' | 'WALK_TOO_LONG';

/** One decision for every Claim; the server repeats the slot and budget checks in SQL */
export function claimRefusal(a: FlashActivation, l: FlashLedger, source: FlashSource, nowMs: number): FlashClaimRefusal | null {
  if (a.status !== 'live' || nowMs >= a.endsAtMs) return 'ENDED';
  const used = committedSlots(l);
  if (used + 1 > a.slots) return 'SOLD_OUT';
  if (source === 'simulation') return used + 1 > a.slots - simReserveSlots(a.slots) ? 'SIM_RESERVE' : null;
  if (l.heldCents + l.spentCents + a.costPerSlotCents > a.budgetCapCents) return 'BUDGET_EXHAUSTED';
  return null;
}

/** Observed slots a budget can still pay for */
export function slotsLeft(a: FlashActivation, l: FlashLedger): number {
  const bySlots = a.slots - committedSlots(l);
  const byBudget = Math.floor((a.budgetCapCents - l.heldCents - l.spentCents) / Math.max(1, a.costPerSlotCents));
  return Math.max(0, Math.min(bySlots, byBudget));
}

/**
 * A flash pass lasts the walk to the spot + the redemption buffer (redemption-window.ts),
 * never past the activation's end + FLASH_PASS_AFTER_END_SEC. Null: the fan can't get
 * there with time left at the counter, so no pass is issued.
 */
export function passExpiresAtSec(nowMs: number, endsAtMs: number, allowance: RedeemAllowance): number | null {
  return redeemExpiresAtSec(nowMs, allowance, endsAtMs / 1000 + FLASH_PASS_AFTER_END_SEC);
}

/** Budget for a deploy: the requested cap (default slots × cost), never more than the sponsor has left */
export function budgetCapFor(slots: number, costPerSlotCents: number, sponsorAvailableCents: number, requestedCapCents?: number): number {
  const want = requestedCapCents !== undefined && requestedCapCents > 0 ? requestedCapCents : slots * costPerSlotCents;
  return Math.max(0, Math.min(want, Math.floor(sponsorAvailableCents)));
}

export interface FlashDeployInput {
  kind: FlashKind;
  jamVenueId: string;
  spotVenueId: string;
  durationMin: number;
  slots: number;
  sponsorName?: string;
  /** Optional budget cap in EUR; default slots × cost */
  budgetEur?: number;
  fromSuggestion?: boolean;
}

export type FlashDeployError =
  | 'BAD_KIND'
  | 'BAD_VENUE'
  | 'SAME_VENUE'
  | 'TOO_FAR'
  | 'SPOT_CLOSED'
  | 'BAD_DURATION'
  | 'BAD_SLOTS'
  | 'BAD_SPONSOR'
  | 'SPOT_BUSY'
  | 'TOO_MANY_LIVE'
  | 'NO_BUDGET';

export const FLASH_ERROR_RO: Record<FlashDeployError | FlashClaimRefusal | 'NOT_FOUND' | 'NO_SESSION' | 'STORE_UNAVAILABLE' | 'ACTIVE_PASS', string> = {
  BAD_KIND: 'Tip de activare necunoscut.',
  BAD_VENUE: 'Loc necunoscut.',
  SAME_VENUE: 'Activarea trebuie să fie în alt loc decât coada blocată.',
  TOO_FAR: `Locul e la mai mult de ${FLASH_MAX_WALK_MIN} min de mers de coadă.`,
  SPOT_CLOSED: 'Locul ales e închis sau în pauză.',
  BAD_DURATION: `Durata trebuie să fie între ${FLASH_MIN_DURATION_MIN} și ${FLASH_MAX_DURATION_MIN} min.`,
  BAD_SLOTS: `Locurile trebuie să fie între 1 și ${FLASH_MAX_SLOTS}.`,
  BAD_SPONSOR: 'Sponsor necunoscut.',
  SPOT_BUSY: 'Există deja o activare live în acest loc.',
  TOO_MANY_LIVE: `Cel mult ${FLASH_MAX_LIVE} activări live în același timp.`,
  NO_BUDGET: 'Sponsorul nu mai are buget pentru această activare.',
  ENDED: 'Activarea s-a încheiat.',
  SOLD_OUT: 'Nu mai sunt locuri.',
  SIM_RESERVE: 'Locuri rezervate pentru telefoane reale.',
  WALK_TOO_LONG: 'Activarea se încheie înainte să ajungi acolo. Nu ți-am dat un loc pe care nu-l poți folosi.',
  BUDGET_EXHAUSTED: 'Bugetul activării s-a terminat.',
  NOT_FOUND: 'Activarea nu există.',
  NO_SESSION: 'Deschide aplicația din nou ca să iei un loc.',
  STORE_UNAVAILABLE: 'Serverul nu a putut salva. Încearcă din nou.',
  ACTIVE_PASS: ACTIVE_PASS_RO,
};

type VenueView = Pick<VenueLiveState, 'effectiveWaitMin' | 'severity' | 'opStatus' | 'queueLengthEst'>;

export function validateDeploy(
  input: FlashDeployInput,
  venues: Record<string, VenueView | undefined>,
  live: Pick<FlashActivation, 'spotVenueId' | 'status'>[],
): FlashDeployError | null {
  if (!Object.hasOwn(FLASH_KINDS, input.kind)) return 'BAD_KIND'; // not 'constructor' and friends
  const jam = VENUE_BY_ID[input.jamVenueId];
  const spot = VENUE_BY_ID[input.spotVenueId];
  if (!jam || !spot || spot.kind === 'stage') return 'BAD_VENUE';
  if (jam.id === spot.id) return 'SAME_VENUE';
  if (walkMinBetween(jam.id, spot.id) > FLASH_MAX_WALK_MIN) return 'TOO_FAR';
  if (venues[spot.id]?.opStatus !== 'open') return 'SPOT_CLOSED';
  if (!Number.isInteger(input.durationMin) || input.durationMin < FLASH_MIN_DURATION_MIN || input.durationMin > FLASH_MAX_DURATION_MIN)
    return 'BAD_DURATION';
  if (!Number.isInteger(input.slots) || input.slots < 1 || input.slots > FLASH_MAX_SLOTS) return 'BAD_SLOTS';
  const sponsor = input.sponsorName ?? FLASH_KINDS[input.kind].sponsorName;
  if (!SPONSOR_SEEDS.some((s) => s.sponsorName === sponsor)) return 'BAD_SPONSOR';
  const running = live.filter((a) => a.status === 'live');
  if (running.some((a) => a.spotVenueId === spot.id)) return 'SPOT_BUSY';
  if (running.length >= FLASH_MAX_LIVE) return 'TOO_MANY_LIVE';
  return null;
}

/** The worst queue worth pulling fans from (bar or food, 8+ min or jammed), or null */
export function findJam(venues: Record<string, VenueView | undefined>): string | null {
  let best: string | null = null;
  let worst = 0;
  for (const node of NIBIRU_VENUES) {
    if (node.kind !== 'bar' && node.kind !== 'food') continue;
    const v = venues[node.id];
    if (!v || v.opStatus !== 'open') continue;
    if ((v.severity === 'jam' || v.effectiveWaitMin >= 8) && v.effectiveWaitMin > worst) {
      worst = v.effectiveWaitMin;
      best = node.id;
    }
  }
  return best;
}

export interface FlashSpot {
  venueId: string;
  walkMin: number;
  waitMin: number;
}

/** Quiet, open spots within a short walk of the jam, best first (walk counts double the wait) */
export function suggestSpots(venues: Record<string, VenueView | undefined>, jamVenueId: string, maxWalkMin = FLASH_MAX_WALK_MIN): FlashSpot[] {
  const out: FlashSpot[] = [];
  for (const node of NIBIRU_VENUES) {
    if (node.kind === 'stage' || node.id === jamVenueId) continue;
    const v = venues[node.id];
    if (!v || v.opStatus !== 'open' || v.severity === 'jam' || v.severity === 'outage') continue;
    const walkMin = walkMinBetween(jamVenueId, node.id);
    if (walkMin > maxWalkMin) continue;
    out.push({ venueId: node.id, walkMin, waitMin: v.effectiveWaitMin });
  }
  return out.sort((a, b) => a.walkMin * 2 + a.waitMin - (b.walkMin * 2 + b.waitMin) || (a.venueId < b.venueId ? -1 : 1));
}

export interface FlashSuggestion {
  kind: FlashKind;
  jamVenueId: string;
  spotVenueId: string;
  walkMin: number;
  durationMin: number;
  slots: number;
  sponsorName: string;
  costEur: number;
  reasonRo: string;
}

/** Copilot proposal: the jam, the best spot, a kind that fits (water in a heatwave) and slots sized to a third of the line */
export function suggestFlashActivation(
  input: { venues: Record<string, VenueView | undefined>; heatwaveActive?: boolean },
  live: Pick<FlashActivation, 'spotVenueId' | 'status' | 'jamVenueId'>[] = [],
): FlashSuggestion | null {
  const jamVenueId = findJam(input.venues);
  if (!jamVenueId) return null;
  if (live.some((a) => a.status === 'live' && a.jamVenueId === jamVenueId)) return null;
  const busy = new Set(live.filter((a) => a.status === 'live').map((a) => a.spotVenueId));
  const spot = suggestSpots(input.venues, jamVenueId).find((s) => !busy.has(s.venueId));
  if (!spot) return null;
  const kind: FlashKind = input.heatwaveActive ? 'water' : VENUE_BY_ID[spot.venueId]?.kind === 'bar' ? 'sampling' : 'dj';
  const jam = input.venues[jamVenueId]!;
  const slots = Math.max(10, Math.min(80, Math.round(jam.queueLengthEst * 0.35)));
  const spec = FLASH_KINDS[kind];
  const jamName = VENUE_BY_ID[jamVenueId]?.shortName ?? jamVenueId;
  const spotName = VENUE_BY_ID[spot.venueId]?.shortName ?? spot.venueId;
  return {
    kind,
    jamVenueId,
    spotVenueId: spot.venueId,
    walkMin: spot.walkMin,
    durationMin: 15,
    slots,
    sponsorName: spec.sponsorName,
    costEur: (slots * spec.costPerSlotCents) / 100,
    reasonRo: `${jamName}: ${Math.round(jam.effectiveWaitMin)} min. ${spotName} e la ${spot.walkMin} min de mers, cu ${Math.round(spot.waitMin)} min așteptare.`,
  };
}

/**
 * Simulated Claims per sim-minute (Modelled): a share of the jammed line,
 * scaled by appeal and falling off with the walk. Used only by the demo crowd.
 */
export function simulatedClaimsPerMin(jamQueueLen: number, walkMin: number, appeal: number): number {
  if (jamQueueLen < 3) return 0;
  return jamQueueLen * 0.06 * appeal * Math.max(0.2, 1 - walkMin / 6);
}
