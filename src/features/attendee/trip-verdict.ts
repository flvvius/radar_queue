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

export interface TripVerdict {
  title: string;
  sub: string;
  cta: TripVerdictCta | null;
}

/** Whole minutes for a walk, rounded up so we never under-promise. */
function walkDisp(min: number): number {
  return Math.max(1, Math.ceil(min - 1e-9));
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

  if (activePlan.recommendation === 'stay') {
    const saved = Math.max(1, Math.round(activePlan.queueSavedMin));
    const backDisp = displayMinutes(activePlan.delayed.backMin);
    const slackDisp = Math.max(0, Math.round(activePlan.delayed.slackMin));
    return {
      title: 'Poți sta încă o piesă',
      sub: `Coada la ${vName} scade cu ~${saved} min. ${arrive} ${stageName} în ${backDisp} min (${slackDisp === 0 ? 'la limită' : `+${slackDisp} min rezervă`}).`,
      cta: { venueId: activePlan.venue.id, label: `Vezi ${vName}`, primary: true },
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
      };
    }
    if (!direct.atStage) {
      return { title, sub: `Niciun alt punct nu încape. ${directLine()}`, cta: directCta };
    }
    return {
      title,
      sub: 'Alege alt punct deschis din listă.',
      cta: { venueId: activePlan.venue.id, label: `Deschide ${vName}`, primary: false },
    };
  }

  const needed = Math.ceil(activePlan.now.requiredMin);
  const shortBy = Math.max(1, Math.ceil(-activePlan.now.slackMin));

  if (alt) {
    return {
      title: `Mergi la ${alt.venue.shortName} în loc`,
      sub: `La ${vName} lipsesc ${shortBy} min (necesar ${needed} min). Prin ${alt.venue.shortName} ${arriveLower} ${stageName} în ${altBack} min.`,
      cta: altCta(alt),
    };
  }

  if (direct.atStage) {
    return {
      title: `Rămâi la ${stageName}`,
      sub: `La ${vName} ai nevoie de ${needed} min (cu marja de ${safetyBufferMin} min) — lipsesc ${shortBy} min.`,
      cta: { venueId: activePlan.venue.id, label: `Deschide ${vName}`, primary: false },
    };
  }

  return {
    title: `Mergi direct la ${stageName}`,
    sub: `La ${vName} lipsesc ${shortBy} min (necesar ${needed} min). ${directLine()}`,
    cta: directCta,
  };
}
