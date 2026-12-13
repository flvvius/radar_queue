/**
 * Proactive campaign suggestions ahead of predicted queue surges (issue #40).
 *
 * Pure: reads no DOM, network, database or wall clock. For every stage set that ends inside the
 * look-ahead window it replays the forecast exit wave with policy-replay (same demand for every
 * candidate) and compares no action, free directions and a funded offer. A suggestion is a read-only
 * proposal: it never issues vouchers, commits spend or touches the live forecast. All figures are
 * Modelled; a venue without live telemetry downgrades the suggestion to a schedule-only estimate.
 *
 * This is deliberately separate from reacting to a current jam (InterventionPanel / proposedCampaign):
 * a set that has already ended, or a queue that is long before the wave arrives, is not a suggestion here.
 */
import { BUDGET_EXCLUSION_PREFIX, DEPARTURE_CURVE, evaluate, type PolicyAssumptions, type PolicyEvaluation, type ReplayVenueInput } from './policy-replay.js';
import { STAGE_SCHEDULE, VENUE_BY_ID } from './nibiru-venues.js';
import type { RadarWorldState } from './types.js';

export interface SurgeVenueInput extends ReplayVenueInput {
  name: string;
  /** False when the wait comes from the schedule/offline estimate instead of live sensors */
  telemetryOk: boolean;
  /** False = never a voucher destination (e.g. BAR 13 next to the Arena exit). Default true. */
  targetEligible?: boolean;
}

export interface SurgeSetInput {
  stageId: string;
  /** "Arena set ends" style label for the trigger line */
  label: string;
  /** Set end, absolute sim minute (same axis as nowMin) */
  endMinute: number;
  exitCrowd: number;
  shares: Record<string, number>;
}

export interface SurgeInput {
  revision: string;
  nowMin: number;
  venues: SurgeVenueInput[];
  sets: SurgeSetInput[];
  /** Sponsor budget left, cents */
  budgetRemainingCents: number;
  /** Already promised by live campaigns (outstanding passes x their cap), cents */
  committedCents: number;
  /** Fans already holding a pass to a bar: they will join that queue (prior commitments) */
  committedArrivals?: Record<string, number>;
  walkMin?: Record<string, Record<string, number>>;
}

export interface SurgeOptions {
  /** Only sets ending within this many minutes are considered */
  lookaheadMin: number;
  /** Start the campaign this many minutes before the set ends, so fans have the offer as they leave */
  leadMin: number;
  /** A spike must add at least this much to the wait the queue would have anyway */
  minSetDrivenMin: number;
  assumptions: Partial<PolicyAssumptions>;
}

export const DEFAULT_SURGE_OPTIONS: SurgeOptions = {
  lookaheadMin: 45,
  leadMin: 5,
  minSetDrivenMin: 2,
  assumptions: {},
};

export type SurgeStatus = 'recommended' | 'free_only' | 'no_destination' | 'budget_exhausted' | 'no_gain';
export type SurgeAction = 'none' | 'free' | 'offer';
export type SurgeConfidence = 'normal' | 'uncertain' | 'schedule_only';

export interface SurgeBranch {
  action: SurgeAction;
  label: string;
  /** Peak wait at the origin bar over the wave */
  originPeakWaitMin: number | null;
  /** Worst peak at any destination bar */
  destinationPeakWaitMin: number | null;
  /** Queue + extra walk fan-minutes */
  costFanMinutes: number;
  savedFanMinutes: number;
  routedPeople: number;
  expectedSpendCents: number;
  maximumLiabilityCents: number;
  /** Why this branch can't be used ([] = usable) */
  excluded: string[];
}

export interface SurgeAllocation {
  venueId: string;
  venueName: string;
  /** People routed there by the recommended branch */
  people: number;
  predictedPeakWaitMin: number | null;
  capWaitMin: number;
}

export interface SurgeSuggestion {
  /** Stable for the same opportunity: stage + set end + origin */
  key: string;
  /** Changes when anything Ops would see changes; dedupe notifications on this */
  fingerprint: string;
  revision: string;
  status: SurgeStatus;
  recommended: SurgeAction;
  trigger: string;
  stageId: string;
  setEndMinute: number;
  startMinute: number;
  stopMinute: number;
  originVenueId: string;
  originName: string;
  /** Wait the origin would have from today's queue alone (no wave) */
  originWaitNowMin: number;
  allocations: SurgeAllocation[];
  branches: { none: SurgeBranch; free: SurgeBranch; offer: SurgeBranch | null };
  /** Fan-minutes saved by the recommended branch vs no action */
  benefitFanMinutes: number;
  /** Max spend of the recommended branch (= maximum liability), cents */
  maxSpendCents: number;
  availableBudgetCents: number;
  uncertainty: {
    /** Origin peak wait of the recommended branch at -30% / +30% service */
    peakRangeMin: [number | null, number | null];
    decisionChanges: boolean;
  };
  bottleneckRisk: { level: 'low' | 'watch' | 'high'; text: string };
  confidence: SurgeConfidence;
  confidenceNote: string;
  reason: string;
  /** Input signatures used by revalidate() */
  inputs: { demand: string; availability: string; budget: string };
}

export interface QuietSet {
  stageId: string;
  label: string;
  setEndMinute: number;
  reason: string;
}

export interface SurgeResult {
  revision: string;
  nowMin: number;
  suggestions: SurgeSuggestion[];
  quiet: QuietSet[];
}

const r1 = (x: number) => Math.round(x * 10) / 10;
const ACTION_LABEL: Record<SurgeAction, string> = { none: 'Nicio acțiune', free: 'Direcții gratuite', offer: 'Ofertă finanțată' };

function branchOf(ev: PolicyEvaluation, action: SurgeAction, originId: string, label?: string): SurgeBranch {
  let dest: number | null = null;
  for (const [id, w] of Object.entries(ev.replay.peakWaitByVenue)) {
    if (id === originId || w == null) continue;
    dest = dest == null ? w : Math.max(dest, w);
  }
  return {
    action,
    label: label ?? ACTION_LABEL[action],
    originPeakWaitMin: ev.replay.peakWaitByVenue[originId] ?? null,
    destinationPeakWaitMin: dest,
    costFanMinutes: ev.costFanMinutes,
    savedFanMinutes: ev.savedVsBaselineMin,
    routedPeople: ev.replay.routedPeople,
    expectedSpendCents: ev.replay.expectedSpendCents,
    maximumLiabilityCents: ev.replay.maximumLiabilityCents,
    excluded: ev.excluded,
  };
}

/** People arriving per venue over every frame */
function arrivalsByVenue(ev: PolicyEvaluation): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of ev.replay.frames) for (const [id, v] of Object.entries(f.venues)) out[id] = (out[id] ?? 0) + v.arriving;
  return out;
}

function demandSig(set: SurgeSetInput): string {
  const shares = Object.keys(set.shares)
    .sort()
    .map((k) => `${k}=${set.shares[k].toFixed(2)}`)
    .join(',');
  return `${set.stageId}@${Math.round(set.endMinute)}x${Math.round(set.exitCrowd / 50) * 50}[${shares}]`;
}

function availabilitySig(venues: SurgeVenueInput[]): string {
  return [...venues]
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((v) => `${v.id}:${v.paymentOutage ? 'pos' : v.status}${v.telemetryOk ? '' : '?'}`)
    .join(',');
}

/**
 * Suggest campaigns for every surge predicted inside the look-ahead window.
 * Never side-effecting: the caller decides whether to hand a suggestion to the draft/schedule editor.
 */
export function suggestSurgeCampaigns(input: SurgeInput, options: Partial<SurgeOptions> = {}): SurgeResult {
  const o: SurgeOptions = { ...DEFAULT_SURGE_OPTIONS, ...options };
  const a = o.assumptions;
  const target = a.targetWaitMin ?? 10;
  const suggestions: SurgeSuggestion[] = [];
  const quiet: QuietSet[] = [];
  const available = Math.max(0, input.budgetRemainingCents - input.committedCents);
  const committed = input.committedArrivals ?? {};
  const venues: ReplayVenueInput[] = input.venues.map((v) => ({
    id: v.id,
    queue: v.queue + Math.max(0, committed[v.id] ?? 0),
    serviceRatePerMin: v.serviceRatePerMin,
    status: v.status,
    paymentOutage: v.paymentOutage,
    // A negative cap means no headroom ever fits: policy-replay routes nobody there.
    receivingCapWaitMin: v.targetEligible === false ? -1 : v.receivingCapWaitMin,
  }));
  const byId = Object.fromEntries(input.venues.map((v) => [v.id, v]));
  const availability = availabilitySig(input.venues);

  for (const set of input.sets) {
    const rel = set.endMinute - input.nowMin;
    if (rel < 0) continue; // already ended: that is a current jam, not a forecast opportunity
    if (rel > o.lookaheadMin) {
      quiet.push({ stageId: set.stageId, label: set.label, setEndMinute: set.endMinute, reason: `se termină peste ${Math.round(rel)} min, în afara ferestrei de ${o.lookaheadMin} min` });
      continue;
    }
    const horizonMin = Math.ceil(rel) + DEPARTURE_CURVE.length + 15;
    const run = (originVenueId: string) =>
      evaluate(
        {
          revision: input.revision,
          originVenueId,
          venues,
          sets: [{ stageId: set.stageId, endMinute: rel, exitCrowd: set.exitCrowd, shares: set.shares }],
          budgetRemainingCents: available,
          reserveCrew: null,
          walkMin: input.walkMin,
        },
        { ...a, horizonMin },
      );

    // Origin = the served bar with the worst forecast peak, among bars this set actually feeds.
    const fed = venues.filter((v) => (set.shares[v.id] ?? 0) > 0 && v.status !== 'closed');
    if (!fed.length) {
      quiet.push({ stageId: set.stageId, label: set.label, setEndMinute: set.endMinute, reason: 'setul nu trimite fani la niciun bar deschis' });
      continue;
    }
    const topShare = [...fed].sort((x, y) => (set.shares[y.id] ?? 0) - (set.shares[x.id] ?? 0) || (x.id < y.id ? -1 : 1))[0];
    let ev = run(topShare.id);
    const peakOf = (id: string) => ev.baseline.peakWaitByVenue[id] ?? -1;
    const worst = [...fed].sort((x, y) => peakOf(y.id) - peakOf(x.id) || (x.id < y.id ? -1 : 1))[0];
    if (worst.id !== topShare.id) ev = run(worst.id);
    const origin = worst;
    const originPeak = ev.baseline.peakWaitByVenue[origin.id] ?? null;
    const waitNow = origin.serviceRatePerMin > 0 ? origin.queue / origin.serviceRatePerMin : 0;

    if (originPeak == null || originPeak <= target) {
      quiet.push({
        stageId: set.stageId,
        label: set.label,
        setEndMinute: set.endMinute,
        reason: originPeak == null ? `fără estimare la ${byId[origin.id]?.name ?? origin.id}` : `vârf prognozat ${Math.round(originPeak)} min la ${byId[origin.id]?.name ?? origin.id}, sub ținta de ${target} min`,
      });
      continue;
    }
    if (originPeak - waitNow < o.minSetDrivenMin) {
      quiet.push({ stageId: set.stageId, label: set.label, setEndMinute: set.endMinute, reason: `coada de la ${byId[origin.id]?.name ?? origin.id} e deja lungă acum; setul nu adaugă un val nou (vezi intervenția live)` });
      continue;
    }

    const evOf = (id: string) => ev.policies.find((p) => p.policyId === id)!;
    const none = branchOf(evOf('no_action'), 'none', origin.id);
    const freeEv = evOf('capped_directions');
    const free = branchOf(freeEv, 'free', origin.id);
    const tiers = ev.policies.filter((p) => p.policyId.startsWith('offer_'));
    const usable = tiers.filter((t) => !t.excluded.length);
    const offerEv =
      (ev.selected.policyId.startsWith('offer_') ? tiers.find((t) => t.policyId === ev.selected.policyId) : undefined) ??
      [...usable].sort((x, y) => y.savedVsBaselineMin - x.savedVsBaselineMin || x.replay.expectedSpendCents - y.replay.expectedSpendCents)[0] ??
      [...tiers].sort((x, y) => y.savedVsBaselineMin - x.savedVsBaselineMin)[0];
    const offer = offerEv ? branchOf(offerEv, 'offer', origin.id, `Ofertă €${Number(offerEv.policyId.slice(6)) / 100}`) : null;

    const anyTarget = venues.some((v) => v.id !== origin.id && v.status === 'open' && !v.paymentOutage && byId[v.id]?.targetEligible !== false);
    const maxRouted = Math.max(free.routedPeople, ...tiers.map((t) => t.replay.routedPeople));
    const budgetBlocked = tiers.length > 0 && tiers.every((t) => t.excluded.some((e) => e.startsWith(BUDGET_EXCLUSION_PREFIX)));

    let status: SurgeStatus;
    let recommended: SurgeAction;
    let reason: string;
    const offerOk = offer && !offer.excluded.length && offer.savedFanMinutes > free.savedFanMinutes;
    const freeOk = !free.excluded.length && free.savedFanMinutes > 0;
    if (!anyTarget || maxRouted === 0) {
      status = 'no_destination';
      recommended = 'none';
      reason = anyTarget ? 'toate barurile alternative ar trece de plafonul lor de așteptare' : 'niciun bar alternativ deschis și fără pană de plată';
    } else if (offerOk && freeOk && free.originPeakWaitMin != null && free.originPeakWaitMin <= target) {
      status = 'free_only';
      recommended = 'free';
      reason = 'direcțiile gratuite țin coada sub țintă; nu e nevoie de bani';
    } else if (offerOk) {
      status = 'recommended';
      recommended = 'offer';
      reason = `${offer!.label} economisește ${Math.round(offer!.savedFanMinutes - free.savedFanMinutes)} min-fan în plus față de direcțiile gratuite`;
    } else if (freeOk) {
      status = available <= 0 || budgetBlocked ? 'budget_exhausted' : 'free_only';
      recommended = 'free';
      reason =
        status === 'budget_exhausted'
          ? 'bugetul sponsorilor e deja alocat; doar direcții gratuite'
          : `oferta plătită nu se justifică (${offer?.excluded[0] ?? 'fără răspuns plătit'})`;
    } else {
      status = available <= 0 || budgetBlocked ? 'budget_exhausted' : 'no_gain';
      recommended = 'none';
      reason = status === 'budget_exhausted' ? 'bugetul sponsorilor e deja alocat și direcțiile gratuite nu ajută' : 'nicio variantă nu scurtează coada fără să mute blocajul';
    }

    const recEv = recommended === 'offer' ? offerEv! : recommended === 'free' ? freeEv : evOf('no_action');
    const recBranch = recommended === 'offer' ? offer! : recommended === 'free' ? free : none;
    const baseArr = arrivalsByVenue(evOf('no_action'));
    const recArr = arrivalsByVenue(recEv);
    const allocations: SurgeAllocation[] = [];
    if (recommended !== 'none') {
      for (const v of venues) {
        if (v.id === origin.id) continue;
        const people = Math.round((recArr[v.id] ?? 0) - (baseArr[v.id] ?? 0));
        if (people <= 0) continue;
        const cap = v.receivingCapWaitMin ?? target;
        allocations.push({
          venueId: v.id,
          venueName: byId[v.id]?.name ?? v.id,
          people,
          predictedPeakWaitMin: recEv.replay.peakWaitByVenue[v.id] ?? null,
          capWaitMin: cap,
        });
      }
      allocations.sort((x, y) => y.people - x.people);
    }

    // Bottleneck: does the plan push any destination close to (or past) its cap?
    let risk: SurgeSuggestion['bottleneckRisk'] = { level: 'low', text: 'barurile de destinație rămân sub plafon' };
    for (const al of allocations) {
      const p = al.predictedPeakWaitMin;
      if (p == null) continue;
      if (p > al.capWaitMin) {
        risk = { level: 'high', text: `${al.venueName} ar ajunge la ${Math.round(p)} min, peste plafonul de ${al.capWaitMin} min` };
        break;
      }
      if (p >= al.capWaitMin * 0.8 && risk.level === 'low') risk = { level: 'watch', text: `${al.venueName} ajunge la ${Math.round(p)} min, aproape de plafonul de ${al.capWaitMin} min` };
    }

    const involved = [origin.id, ...allocations.map((x) => x.venueId)];
    const blind = involved.filter((id) => byId[id] && !byId[id].telemetryOk).map((id) => byId[id].name);
    const confidence: SurgeConfidence = blind.length ? 'schedule_only' : ev.sensitivity.decisionChanges ? 'uncertain' : 'normal';
    const confidenceNote = blind.length
      ? `Estimare doar din program: fără senzori live la ${blind.join(', ')}`
      : ev.sensitivity.decisionChanges
        ? 'Decizia se schimbă la ±30% capacitate de servire sau la răspuns zero'
        : 'Decizia rezistă la ±30% capacitate de servire';

    const startMinute = Math.max(input.nowMin, set.endMinute - o.leadMin);
    const stopMinute = set.endMinute + DEPARTURE_CURVE.length;
    const key = `${set.stageId}@${Math.round(set.endMinute)}:${origin.id}`;
    const budget = recBranch.maximumLiabilityCents <= available ? 'covers' : 'short';
    const inputs = { demand: demandSig(set), availability, budget: `${budget}:${available > 0 ? 'some' : 'none'}` };
    const fingerprint = [
      key,
      status,
      recommended,
      recBranch.label,
      Math.round(originPeak),
      Math.round((recBranch.originPeakWaitMin ?? 0)),
      Math.round(recBranch.routedPeople / 10) * 10,
      recBranch.maximumLiabilityCents,
      inputs.availability,
      inputs.budget,
    ].join('|');

    suggestions.push({
      key,
      fingerprint,
      revision: input.revision,
      status,
      recommended,
      trigger: `${set.label} peste ${Math.round(rel)} min: val prognozat la ${byId[origin.id]?.name ?? origin.id}, vârf ${Math.round(originPeak)} min (acum ${Math.round(waitNow)} min)`,
      stageId: set.stageId,
      setEndMinute: set.endMinute,
      startMinute,
      stopMinute,
      originVenueId: origin.id,
      originName: byId[origin.id]?.name ?? origin.id,
      originWaitNowMin: r1(waitNow),
      allocations,
      branches: { none, free, offer },
      benefitFanMinutes: recBranch.savedFanMinutes,
      maxSpendCents: recBranch.maximumLiabilityCents,
      availableBudgetCents: available,
      uncertainty: {
        peakRangeMin: [ev.sensitivity.serviceMinus30.peakWaitMin, ev.sensitivity.servicePlus30.peakWaitMin],
        decisionChanges: ev.sensitivity.decisionChanges,
      },
      bottleneckRisk: risk,
      confidence,
      confidenceNote,
      reason,
      inputs,
    });
  }
  return { revision: input.revision, nowMin: input.nowMin, suggestions, quiet };
}

export interface Revalidation {
  stale: boolean;
  reasons: string[];
}

/** Compare a suggestion Ops is looking at with the latest run; flag what changed. */
export function revalidateSuggestion(saved: SurgeSuggestion, latest: SurgeResult): Revalidation {
  const cur = latest.suggestions.find((s) => s.key === saved.key);
  if (!cur) return { stale: true, reasons: ['oportunitatea nu mai există în prognoza curentă'] };
  const reasons: string[] = [];
  if (cur.inputs.demand !== saved.inputs.demand) reasons.push('cererea s-a schimbat (ora setului sau mulțimea)');
  if (cur.inputs.availability !== saved.inputs.availability) reasons.push('disponibilitatea barurilor s-a schimbat');
  if (cur.inputs.budget !== saved.inputs.budget) reasons.push('bugetul disponibil s-a schimbat');
  if (!reasons.length && cur.fingerprint !== saved.fingerprint) reasons.push('prognoza s-a schimbat');
  return { stale: reasons.length > 0, reasons };
}

/** Suggestions whose fingerprint has not been announced yet; the caller adds them to `seen`. */
export function unseenSuggestions(result: SurgeResult, seen: ReadonlySet<string>): SurgeSuggestion[] {
  return result.suggestions.filter((s) => s.status !== 'no_gain' && !seen.has(s.fingerprint));
}

// ---------------------------------------------------------------- adapter from the live world (pure)

const STAGE_LABEL: Record<string, string> = { 'nibiru-arena': 'Sfârșit set Arena', 'center-stage': 'Sfârșit set Central' };

/** Build the input from the live world: bars only, set ends shifted by the observed Arena delay. */
export function surgeInputFromWorld(world: RadarWorldState): SurgeInput {
  const nowMin = world.sim?.simMinute ?? (world.simSec ?? 0) / 60;
  const arena = STAGE_SCHEDULE[0];
  const shift = world.setEndSimSec == null ? 0 : world.setEndSimSec / 60 - arena.endOffsetMin;
  const venues: SurgeVenueInput[] = [];
  for (const [id, live] of Object.entries(world.venues)) {
    const node = VENUE_BY_ID[id];
    if (!node || node.kind !== 'bar') continue;
    const health = live.healthStatus ?? (live.opStatus === 'open' ? 'open' : 'paused');
    const sensorsDown = live.telemetry ? live.telemetry.sensorsTotal > 0 && live.telemetry.sensorsOnline === 0 : false;
    venues.push({
      id,
      name: node.shortName || node.name || id,
      queue: Math.max(0, Math.round(live.queueLengthEst)),
      serviceRatePerMin: node.serviceRatePerMin * live.serviceEfficiencyEta,
      status: health,
      paymentOutage: live.opStatus === 'paused_pos',
      targetEligible: node.targetEligible,
      telemetryOk: !world.simulatedOffline && !live.isOfflineEstimate && health !== 'unknown' && !sensorsDown,
    });
  }
  const committedArrivals: Record<string, number> = {};
  let committedCents = 0;
  const camp = world.activeCampaign;
  if (camp && camp.status === 'active') {
    for (const al of camp.allocations) {
      committedArrivals[al.venueId] = (committedArrivals[al.venueId] ?? 0) + al.claimed;
      committedCents += Math.max(0, al.cap - al.redeemed) * Math.round(al.discountCapEur * 100);
    }
  }
  const budgetRemainingCents = Math.round(world.sponsorAuction.reduce((s, b) => s + Math.max(0, b.budgetRemainingEur), 0) * 100);
  return {
    revision: String(world.planRevision ?? world.tick),
    nowMin,
    venues,
    sets: STAGE_SCHEDULE.map((s) => ({
      stageId: s.stageId,
      label: STAGE_LABEL[s.stageId] ?? `Sfârșit set ${s.stageId}`,
      endMinute: s.endOffsetMin + shift,
      exitCrowd: s.expectedExitCrowd,
      shares: s.spilloverWeights,
    })),
    budgetRemainingCents,
    committedCents,
    committedArrivals,
  };
}
