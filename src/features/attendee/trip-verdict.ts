/**
 * Verdict copy and primary action for the "Nu rata setul" planner (pure, no React).
 *
 * The wording depends on where the fan stands now: "Rămâi" and "te întorci" only make
 * sense for someone already at the next set's stage. Anyone else "ajunge" there, and when
 * the detour does not fit they are sent straight to the stage, with a warning when even
 * the direct walk misses the safety margin or the start.
 */
import { displayMinutes, type DirectStagePlan, type VenueTripPlan } from '@/engine/trip-planner';

export interface TripVerdictInput {
  activePlan: VenueTripPlan | null;
  /** Best feasible venue in the fan's chosen category. */
  bestFeasible: VenueTripPlan | null;
  direct: DirectStagePlan;
  stageId: string;
  stageName: string;
  safetyBufferMin: number;
  songDurationMin: number;
}

export interface TripVerdictCta {
  venueId: string;
  label: string;
  primary: boolean;
}

export type TripVerdictTone = 'ok' | 'tight' | 'late';

/** The facts a fan scans first: where to go, when they stand at the stage, and the margin. */
export interface TripVerdictKey {
  /** Where the fan goes first: the recommended venue, or the stage itself. */
  destinationId: string;
  destinationName: string;
  /** "Ajungi la Arena", "Te întorci la Arena" or "Ești deja la Arena". */
  arriveLabel: string;
  /** Unrounded minutes from now until the fan stands at the stage, following the recommendation. */
  arriveInMin: number;
  /** Whole minutes left after the safety buffer (never rounded up). Negative: the buffer is eaten. */
  marginMin: number;
  /** Whole minutes after the set start, rounded up (0 when on time). */
  lateByMin: number;
  tone: TripVerdictTone;
  /** "Prinzi începutul", "Prinzi începutul la limită" or "Ratezi începutul". */
  status: string;
  /** "+3 min rezervă", "la limită", "fără marja de 2 min" or "~4 min întârziere". */
  marginLabel: string;
}

export interface TripVerdict {
  title: string;
  sub: string;
  cta: TripVerdictCta | null;
  /** Null only when there is no plan at all for the chosen category. */
  key: TripVerdictKey | null;
}

/** Whole minutes for a walk, rounded up so we never under-promise. */
function walkDisp(min: number): number {
  return Math.max(1, Math.ceil(min - 1e-9));
}

function buildKey(
  destinationId: string,
  destinationName: string,
  arriveLabel: string,
  arriveInMin: number,
  slackMin: number,
  lateRawMin: number,
  safetyBufferMin: number,
): TripVerdictKey {
  const lateByMin = lateRawMin > 1e-9 ? Math.ceil(lateRawMin - 1e-9) : 0;
  const marginMin = Math.floor(slackMin + 1e-9);
  const tone: TripVerdictTone = lateByMin > 0 ? 'late' : slackMin < 1 - 1e-9 ? 'tight' : 'ok';
  const status =
    tone === 'late' ? 'Ratezi începutul' : slackMin < -1e-9 ? 'Prinzi începutul la limită' : 'Prinzi începutul';
  const marginLabel =
    tone === 'late'
      ? `~${lateByMin} min întârziere`
      : slackMin < -1e-9
        ? `fără marja de ${safetyBufferMin} min`
        : tone === 'tight'
          ? 'la limită'
          : `+${marginMin} min rezervă`;
  return { destinationId, destinationName, arriveLabel, arriveInMin, marginMin, lateByMin, tone, status, marginLabel };
}

export function buildTripVerdict({
  activePlan,
  bestFeasible,
  direct,
  stageId,
  stageName,
  safetyBufferMin,
  songDurationMin,
}: TripVerdictInput): TripVerdict {
  if (!activePlan) {
    return {
      title: 'Niciun punct în categoria aleasă',
      sub: 'Alege „Toate” pentru a verifica unde încapi înainte de set.',
      cta: null,
      key: null,
    };
  }

  const vName = activePlan.venue.shortName;
  // "înapoi" only for someone who left the stage; everyone else arrives there.
  const arrive = direct.atStage ? 'Te întorci la' : 'Ajungi la';
  const arriveLower = direct.atStage ? 'te întorci la' : 'ajungi la';

  const altCta = (alt: VenueTripPlan): TripVerdictCta => ({
    venueId: alt.venue.id,
    label: `Mergi la ${alt.venue.shortName}`,
    primary: true,
  });
  const directCta: TripVerdictCta = {
    venueId: stageId,
    label: `Mergi direct la ${stageName}`,
    primary: true,
  };
  const deadline = activePlan.nextSetInMin;
  const venueKey = (plan: VenueTripPlan, opt: VenueTripPlan['now']): TripVerdictKey =>
    buildKey(
      plan.venue.id,
      plan.venue.shortName,
      `${arrive} ${stageName}`,
      opt.backMin,
      opt.slackMin,
      opt.backMin - deadline,
      safetyBufferMin,
    );
  const directKey = (): TripVerdictKey =>
    buildKey(
      stageId,
      stageName,
      direct.atStage ? `Ești deja la ${stageName}` : `Ajungi la ${stageName}`,
      direct.walkMin,
      direct.slackMin,
      direct.lateByMin,
      safetyBufferMin,
    );

  if (activePlan.recommendation === 'stay') {
    const saved = Math.max(1, Math.round(activePlan.queueSavedMin));
    const backDisp = displayMinutes(activePlan.delayed.backMin);
    const key = venueKey(activePlan, activePlan.delayed);
    return {
      title: `Mai stai o piesă, apoi ${vName}`,
      sub: `Coada la ${vName} scade cu ~${saved} min. ${arrive} ${stageName} în ${backDisp} min (${key.marginLabel}).`,
      cta: { venueId: activePlan.venue.id, label: `Vezi ${vName}`, primary: true },
      key,
    };
  }

  if (activePlan.recommendation === 'leave_now') {
    const backDisp = displayMinutes(activePlan.now.backMin);
    const whyNotStay = !activePlan.delayed.feasible
      ? `dacă mai stai ${songDurationMin} min, ratezi setul`
      : activePlan.queueSavedMin < -0.25
        ? `coada crește (+${Math.max(1, Math.round(-activePlan.queueSavedMin))} min după val)`
        : 'coada nu scade dacă aștepți';
    return {
      title: `Pleacă acum spre ${vName}`,
      sub: `${arrive} ${stageName} în ${backDisp} min — ${whyNotStay}.`,
      cta: { venueId: activePlan.venue.id, label: `Mergi acum la ${vName}`, primary: true },
      key: venueKey(activePlan, activePlan.now),
    };
  }

  // The chosen venue does not fit (closed, or the detour misses the deadline).
  const alt = bestFeasible && bestFeasible.venue.id !== activePlan.venue.id ? bestFeasible : null;
  const altBack = alt ? displayMinutes(alt.recommendedOption.backMin) : 0;

  const directLine = (): string => {
    const walk = walkDisp(direct.walkMin);
    if (direct.feasible) return `Direct faci ${walk} min și prinzi începutul.`;
    if (direct.lateByMin <= 1e-9) {
      return `Direct faci ${walk} min: ajungi la limită, fără marja de ${safetyBufferMin} min.`;
    }
    return `Chiar și direct (${walk} min) ajungi cu ~${Math.ceil(direct.lateByMin)} min după început.`;
  };

  if (!activePlan.available) {
    const title =
      activePlan.unavailableReason === 'outage'
        ? `${vName} · casa nu merge acum`
        : `${vName} · Pauză temporară`;
    if (alt) {
      return {
        title,
        sub: `Încearcă ${alt.venue.shortName} — ${arriveLower} ${stageName} în ${altBack} min.`,
        cta: altCta(alt),
        key: venueKey(alt, alt.recommendedOption),
      };
    }
    if (!direct.atStage) {
      return { title, sub: `Niciun alt punct nu încape. ${directLine()}`, cta: directCta, key: directKey() };
    }
    return {
      title,
      sub: 'Alege alt punct deschis din listă.',
      cta: { venueId: activePlan.venue.id, label: `Deschide ${vName}`, primary: false },
      key: directKey(),
    };
  }

  const needed = Math.ceil(activePlan.now.requiredMin);
  const shortBy = Math.max(1, Math.ceil(-activePlan.now.slackMin));

  if (alt) {
    return {
      title: `Mergi la ${alt.venue.shortName} în loc`,
      sub: `La ${vName} lipsesc ${shortBy} min (necesar ${needed} min). Prin ${alt.venue.shortName} ${arriveLower} ${stageName} în ${altBack} min.`,
      cta: altCta(alt),
      key: venueKey(alt, alt.recommendedOption),
    };
  }

  if (direct.atStage) {
    return {
      title: `Rămâi la ${stageName}`,
      sub: `La ${vName} ai nevoie de ${needed} min (cu marja de ${safetyBufferMin} min) — lipsesc ${shortBy} min.`,
      cta: { venueId: activePlan.venue.id, label: `Deschide ${vName}`, primary: false },
      key: directKey(),
    };
  }

  return {
    title: `Mergi direct la ${stageName}`,
    sub: `La ${vName} lipsesc ${shortBy} min (necesar ${needed} min). ${directLine()}`,
    cta: directCta,
    key: directKey(),
  };
}
