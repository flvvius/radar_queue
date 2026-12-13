/**
 * Manual voucher campaigns: an operator drafts an offer, previews its exact terms and
 * worst-case cost, then approves it to launch now or at a set festival-local time.
 *
 * Pure rules shared by the server (server/campaign-drafts.ts) and the Ops editor
 * (src/features/ops/CampaignDraftEditor.tsx). A draft issues nothing: passes exist only
 * after the server activates the campaign, with the terms shown here frozen on it.
 */
import { NIBIRU_VENUES, ORGANIZER_FUNDER, SPONSOR_SEEDS, VENUE_BY_ID, walkMinBetween } from './nibiru-venues.js';

export const FESTIVAL_TZ = 'Europe/Bucharest';

export type BenefitType = 'percent' | 'fixed';
export type DraftStatus = 'draft' | 'scheduled' | 'active' | 'ended' | 'cancelled' | 'failed';

export interface DraftTarget {
  venueId: string;
  /** Most passes this bar may take (Claimed + Redeemed) */
  quantity: number;
}

export interface CampaignDraftInput {
  originVenueId: string;
  targets: DraftTarget[];
  benefitType: BenefitType;
  /** percent: % off one order; fixed: EUR off one order */
  benefitValue: number;
  /** Most one pass can be worth, EUR (fixed: equals the value) */
  discountCapEur: number;
  /** Who pays: a SPONSOR_SEEDS name (ORGANIZER_FUNDER = the festival) */
  funder: string;
  budgetEur: number;
  fanCopyRo: string;
  /** null = start the moment it is approved */
  startAtMs: number | null;
  durationMin: number;
}

export interface DraftIssue {
  code: DraftIssueCode;
  messageRo: string;
  venueId?: string;
}

export interface CampaignDraft extends CampaignDraftInput {
  id: string;
  status: DraftStatus;
  /** Bumps on every edit; approve / edit with an older one is refused (STALE) */
  revision: number;
  createdAtMs: number;
  updatedAtMs: number;
  approvedAtMs?: number;
  activatedAtMs?: number;
  /** Fixed when activated: start + duration */
  endsAtMs?: number;
  campaignId?: string;
  /** Why it failed or was refused at activation */
  issues?: DraftIssue[];
}

export interface DraftTargetTerms {
  venueId: string;
  venueName: string;
  quantity: number;
  walkMin: number;
  /** Most passes this bar can take in the window (capacity rule) */
  capacityMax: number;
  maxCostEur: number;
}

export interface DraftTerms {
  targets: DraftTargetTerms[];
  totalQuantity: number;
  /** Percent the signed pass carries (fixed: the share of an average order) */
  discountPct: number;
  discountCapEur: number;
  mediaFeeEur: number;
  /** discount cap + media fee: the most one redeemed pass costs the funder */
  perPassMaxEur: number;
  maxCostEur: number;
  benefitRo: string;
  /** Pass validity rule (same as every Voucher) */
  validityRo: string;
  admissionRo: string;
  suggestedFanCopyRo: string;
}

export interface DraftEconomics {
  /** Average order at the bar, EUR (turns a fixed amount into the signed percent) */
  aovEur: number;
  mediaFeeEur: number;
}

/** Window and context the server checks at approval and again at activation */
export interface DraftContext {
  nowMs: number;
  isTargetOpen: (venueId: string) => boolean;
  /** The Plan AI (or another) campaign live right now */
  activeCampaign: { campaignId: string; expiresAtMs: number; labelRo: string } | null;
  /** Other approved offers (scheduled or live) */
  others: Array<{ id: string; startAtMs: number; endAtMs: number; labelRo: string; venueIds: string[] }>;
  /** Funder's observed budget left after holds, spend and other reservations, EUR */
  funderAvailableEur: number;
  /** At activation the start has come: check the planned window, not "start in the past" */
  atActivation?: boolean;
}

export const DRAFT_MIN_DURATION_MIN = 10;
export const DRAFT_MAX_DURATION_MIN = 180;
export const DRAFT_MAX_PERCENT = 50;
export const DRAFT_MAX_CAP_EUR = 10;
export const DRAFT_MAX_FAN_COPY = 280;
/** Scheduling horizon: the festival night (and a bit) */
export const DRAFT_MAX_AHEAD_MS = 24 * 3_600_000;
/** A bar may take at most half of what it serves in 30 min */
const CAPACITY_SHARE = 0.5;
const CAPACITY_WINDOW_MIN = 30;

export type DraftIssueCode =
  | 'BAD_ORIGIN'
  | 'NO_TARGETS'
  | 'BAD_TARGET'
  | 'DUPLICATE_TARGET'
  | 'BAD_QUANTITY'
  | 'OVER_CAPACITY'
  | 'BAD_BENEFIT'
  | 'BAD_CAP'
  | 'BAD_FUNDER'
  | 'FUNDER_NOT_ELIGIBLE'
  | 'BUDGET_BELOW_COST'
  | 'BAD_DURATION'
  | 'BAD_FAN_COPY'
  | 'START_IN_PAST'
  | 'START_TOO_FAR'
  | 'TARGET_CLOSED'
  | 'ACTIVE_CAMPAIGN'
  | 'OVERLAP'
  | 'FUNDER_BUDGET'
  | 'MISSED_WINDOW';

const name = (id: string) => VENUE_BY_ID[id]?.shortName ?? id;
const eur = (x: number) => `€${x.toFixed(2).replace('.', ',')}`;

/** Bars fans can be sent away from */
export const DRAFT_ORIGIN_IDS: string[] = NIBIRU_VENUES.filter((v) => v.kind === 'bar').map((v) => v.id);
/** Bars a voucher may point to (target-eligible) */
export const DRAFT_TARGET_IDS: string[] = NIBIRU_VENUES.filter((v) => v.kind === 'bar' && v.targetEligible).map((v) => v.id);
export const DRAFT_FUNDERS: string[] = SPONSOR_SEEDS.filter((s) => Object.keys(s.relevanceByVenue).some((id) => DRAFT_TARGET_IDS.includes(id))).map((s) => s.sponsorName);

export function capacityMax(venueId: string): number {
  const v = VENUE_BY_ID[venueId];
  return v ? Math.floor(v.serviceRatePerMin * CAPACITY_WINDOW_MIN * CAPACITY_SHARE) : 0;
}

export function blankDraftInput(): CampaignDraftInput {
  return {
    originVenueId: 'bar-nord',
    targets: [],
    benefitType: 'percent',
    benefitValue: 15,
    discountCapEur: 1.5,
    funder: ORGANIZER_FUNDER,
    budgetEur: 0,
    fanCopyRo: '',
    startAtMs: null,
    durationMin: 20,
  };
}

export function draftWindow(d: Pick<CampaignDraftInput, 'startAtMs' | 'durationMin'>, nowMs: number): { startAtMs: number; endAtMs: number } {
  const startAtMs = d.startAtMs ?? nowMs;
  return { startAtMs, endAtMs: startAtMs + Math.max(0, d.durationMin) * 60_000 };
}

export function draftTerms(input: CampaignDraftInput, econ: DraftEconomics): DraftTerms {
  const fixed = input.benefitType === 'fixed';
  const value = Number.isFinite(input.benefitValue) ? input.benefitValue : 0;
  const discountCapEur = fixed ? value : Number.isFinite(input.discountCapEur) ? input.discountCapEur : 0;
  const discountPct = fixed ? Math.min(100, Math.round((value / Math.max(1, econ.aovEur)) * 100)) : Math.round(value);
  const perPassMaxEur = Math.round((discountCapEur + econ.mediaFeeEur) * 100) / 100;
  const targets = input.targets.map((t) => {
    const q = Number.isFinite(t.quantity) ? Math.max(0, Math.round(t.quantity)) : 0;
    return {
      venueId: t.venueId,
      venueName: name(t.venueId),
      quantity: q,
      walkMin: VENUE_BY_ID[t.venueId] && VENUE_BY_ID[input.originVenueId] ? walkMinBetween(input.originVenueId, t.venueId) : 0,
      capacityMax: capacityMax(t.venueId),
      maxCostEur: Math.round(q * perPassMaxEur * 100) / 100,
    };
  });
  const totalQuantity = targets.reduce((s, t) => s + t.quantity, 0);
  const benefitRo = fixed ? `−${eur(discountCapEur)} la o comandă` : `−${discountPct}% la o comandă, max ${eur(discountCapEur)}`;
  const first = targets[0];
  const funderLine = input.funder === ORGANIZER_FUNDER ? 'oferit de festival' : `oferit de ${input.funder}`;
  return {
    targets,
    totalQuantity,
    discountPct,
    discountCapEur,
    mediaFeeEur: econ.mediaFeeEur,
    perPassMaxEur,
    maxCostEur: Math.round(totalQuantity * perPassMaxEur * 100) / 100,
    benefitRo,
    validityRo: 'Pasul e valabil cât drumul până la bar + 10 min.',
    admissionRo: 'Doar 18+: barurile servesc alcool. Un fan are un singur pas activ.',
    suggestedFanCopyRo: first
      ? `${name(input.originVenueId)} e plin. La ${first.venueName}, ${first.walkMin} min pe jos: ${benefitRo}, ${funderLine}.`
      : '',
  };
}

/** Rules that need no live state: what the editor shows while typing */
export function validateDraftShape(input: CampaignDraftInput, econ: DraftEconomics): DraftIssue[] {
  const out: DraftIssue[] = [];
  const add = (code: DraftIssueCode, messageRo: string, venueId?: string) => out.push({ code, messageRo, venueId });
  if (!DRAFT_ORIGIN_IDS.includes(input.originVenueId)) add('BAD_ORIGIN', 'Alege barul aglomerat de unde pleacă fanii.');
  if (!input.targets.length) add('NO_TARGETS', 'Alege cel puțin un bar țintă.');
  const seen = new Set<string>();
  const seed = SPONSOR_SEEDS.find((s) => s.sponsorName === input.funder);
  for (const t of input.targets) {
    if (seen.has(t.venueId)) add('DUPLICATE_TARGET', `${name(t.venueId)} apare de două ori.`, t.venueId);
    seen.add(t.venueId);
    if (!DRAFT_TARGET_IDS.includes(t.venueId) || t.venueId === input.originVenueId) {
      add('BAD_TARGET', `${name(t.venueId)} nu poate primi fani din această ofertă.`, t.venueId);
      continue;
    }
    if (!Number.isInteger(t.quantity) || t.quantity < 1) add('BAD_QUANTITY', `${name(t.venueId)}: cantitatea trebuie să fie un număr întreg, cel puțin 1.`, t.venueId);
    else if (t.quantity > capacityMax(t.venueId))
      add('OVER_CAPACITY', `${name(t.venueId)}: maxim ${capacityMax(t.venueId)} pase (jumătate din ce servește barul în 30 min).`, t.venueId);
    if (seed && !(t.venueId in seed.relevanceByVenue)) add('FUNDER_NOT_ELIGIBLE', `${input.funder} nu finanțează oferte la ${name(t.venueId)}.`, t.venueId);
  }
  if (input.benefitType === 'percent') {
    if (!Number.isFinite(input.benefitValue) || input.benefitValue < 1 || input.benefitValue > DRAFT_MAX_PERCENT)
      add('BAD_BENEFIT', `Reducerea trebuie să fie între 1 și ${DRAFT_MAX_PERCENT}%.`);
    if (!Number.isFinite(input.discountCapEur) || input.discountCapEur <= 0 || input.discountCapEur > DRAFT_MAX_CAP_EUR)
      add('BAD_CAP', `Plafonul reducerii trebuie să fie între 0,01 și ${DRAFT_MAX_CAP_EUR} €.`);
  } else if (input.benefitType === 'fixed') {
    if (!Number.isFinite(input.benefitValue) || input.benefitValue <= 0 || input.benefitValue > DRAFT_MAX_CAP_EUR)
      add('BAD_BENEFIT', `Suma fixă trebuie să fie între 0,01 și ${DRAFT_MAX_CAP_EUR} €.`);
  } else add('BAD_BENEFIT', 'Alege tipul reducerii.');
  if (!seed || !DRAFT_FUNDERS.includes(input.funder)) add('BAD_FUNDER', 'Alege cine plătește oferta.');
  if (!Number.isInteger(input.durationMin) || input.durationMin < DRAFT_MIN_DURATION_MIN || input.durationMin > DRAFT_MAX_DURATION_MIN)
    add('BAD_DURATION', `Durata trebuie să fie între ${DRAFT_MIN_DURATION_MIN} și ${DRAFT_MAX_DURATION_MIN} min.`);
  const copy = input.fanCopyRo.trim();
  if (!copy || copy.length > DRAFT_MAX_FAN_COPY) add('BAD_FAN_COPY', `Scrie textul pentru fani (1–${DRAFT_MAX_FAN_COPY} caractere).`);
  const terms = draftTerms(input, econ);
  // No cost yet (no bar or quantity chosen): NO_TARGETS / BAD_QUANTITY already block, so no "€0,00" budget nag
  if (!Number.isFinite(input.budgetEur) || input.budgetEur < 0) add('BUDGET_BELOW_COST', 'Scrie bugetul în €.');
  else if (terms.maxCostEur > 0 && input.budgetEur < terms.maxCostEur)
    add('BUDGET_BELOW_COST', `Bugetul trebuie să acopere costul maxim: ${eur(terms.maxCostEur)}.`);
  return out;
}

/** Rules against live state: run by the server when approving and again at activation */
export function validateDraftContext(input: CampaignDraftInput, ctx: DraftContext, econ: DraftEconomics): DraftIssue[] {
  const out: DraftIssue[] = [];
  const add = (code: DraftIssueCode, messageRo: string, venueId?: string) => out.push({ code, messageRo, venueId });
  const { startAtMs, endAtMs } = draftWindow(input, ctx.nowMs);
  if (!ctx.atActivation && input.startAtMs !== null && input.startAtMs < ctx.nowMs - 60_000) add('START_IN_PAST', `Ora de start (${fmtFestivalTime(input.startAtMs)}) a trecut.`);
  if (startAtMs > ctx.nowMs + DRAFT_MAX_AHEAD_MS) add('START_TOO_FAR', 'Poți programa cel mult 24 de ore înainte.');
  for (const t of input.targets) {
    if (DRAFT_TARGET_IDS.includes(t.venueId) && !ctx.isTargetOpen(t.venueId))
      add('TARGET_CLOSED', `${name(t.venueId)} e închis sau în pană acum. Scoate-l din ofertă sau așteaptă să se redeschidă.`, t.venueId);
  }
  const a = ctx.activeCampaign;
  if (a && a.expiresAtMs > startAtMs)
    add('ACTIVE_CAMPAIGN', `${a.labelRo} rulează până la ${fmtFestivalTime(a.expiresAtMs)}. O singură campanie poate rula odată: alege un start după această oră.`);
  for (const o of ctx.others) {
    if (o.startAtMs < endAtMs && startAtMs < o.endAtMs)
      add('OVERLAP', `Se suprapune cu ${o.labelRo} (${fmtFestivalTime(o.startAtMs)}–${fmtFestivalTime(o.endAtMs)}). Mută una dintre ele.`);
  }
  const cost = draftTerms(input, econ).maxCostEur;
  if (cost > ctx.funderAvailableEur + 1e-9)
    add('FUNDER_BUDGET', `${input.funder} mai are ${eur(Math.max(0, ctx.funderAvailableEur))} disponibil, oferta poate costa ${eur(cost)}.`);
  return out;
}

// ---------------- festival-local time ----------------

function tzParts(ms: number): { y: number; m: number; d: number; h: number; mi: number } {
  const p = new Intl.DateTimeFormat('en-GB', {
    timeZone: FESTIVAL_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const g = (t: string) => Number(p.find((x) => x.type === t)?.value ?? 0);
  return { y: g('year'), m: g('month'), d: g('day'), h: g('hour'), mi: g('minute') };
}

/** UTC instant of a festival-local wall time (DST-safe for whole minutes) */
function zonedMs(y: number, m: number, d: number, h: number, mi: number): number {
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let ms = guess;
  for (let i = 0; i < 2; i++) {
    const p = tzParts(ms);
    ms += guess - Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi);
  }
  return ms;
}

/**
 * Next time the festival clock reads `hhmm` ("00:30"), from `nowMs`. A time already
 * passed today means tomorrow, so 00:30 typed at 22:55 is after midnight.
 */
export function festivalTimeToMs(hhmm: string, nowMs: number): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  const p = tzParts(nowMs);
  let ms = zonedMs(p.y, p.m, p.d, h, mi);
  if (ms < nowMs - 60_000) {
    const next = new Date(Date.UTC(p.y, p.m - 1, p.d + 1));
    ms = zonedMs(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), h, mi);
  }
  // the night clocks go back, 03:00–03:59 happens twice: the earlier one still ahead wins
  const earlier = ms - 3_600_000;
  if (earlier >= nowMs - 60_000 && fmtFestivalTime(earlier) === fmtFestivalTime(ms)) ms = earlier;
  return ms;
}

export function fmtFestivalTime(ms: number): string {
  const p = tzParts(ms);
  return `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`;
}

export const DRAFT_ERROR_RO: Record<string, string> = {
  NOT_FOUND: 'Oferta nu mai există.',
  STALE: 'Oferta a fost modificată între timp. Reîncarcă și verifică din nou.',
  NOT_EDITABLE: 'Oferta a pornit sau s-a încheiat: termenii pașilor emiși nu se mai schimbă.',
  NOT_APPROVABLE: 'Doar o ciornă poate fi aprobată.',
  INVALID: 'Oferta are probleme. Vezi lista de mai jos.',
  STORE_UNAVAILABLE: 'Nu am putut salva. Încearcă din nou.',
};
