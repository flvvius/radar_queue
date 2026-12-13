/**
 * Verdict copy and primary action for the "Nu rata setul" planner (pure, no React).
 *
 * The wording depends on where the fan stands now: "Rămâi" and "te întorci" only make
 * sense for someone already at the next set's stage. Anyone else "ajunge" there, and when
 * the detour does not fit they are sent straight to the stage, with a warning when even
 * the direct walk misses the safety margin or the start.
 */
import { displayMinutes, type DirectStagePlan, type VenueTripPlan } from '@/engine/trip-planner';
import { placeLabel } from '@/engine/place-label';

export interface TripVerdictInput {
  activePlan: VenueTripPlan | null;
  /** Best feasible venue in the fan's chosen category. */
  bestFeasible: VenueTripPlan | null;
  direct: DirectStagePlan;
  stageId: string;
  stageName: string;
  safetyBufferMin: number;
  songDurationMin: number;
  /** Copy language; Romanian by default. */
  locale?: 'ro' | 'en';
}

type Pick2 = (ro: string, en: string) => string;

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
  L: Pick2,
): TripVerdictKey {
  const lateByMin = lateRawMin > 1e-9 ? Math.ceil(lateRawMin - 1e-9) : 0;
  const marginMin = Math.floor(slackMin + 1e-9);
  const tone: TripVerdictTone = lateByMin > 0 ? 'late' : slackMin < 1 - 1e-9 ? 'tight' : 'ok';
  const status =
    tone === 'late'
      ? L('Ratezi începutul', 'You miss the start')
      : slackMin < -1e-9
        ? L('Prinzi începutul la limită', 'You just make the start')
        : L('Prinzi începutul', 'You make the start');
  const marginLabel =
    tone === 'late'
      ? L(`~${lateByMin} min întârziere`, `~${lateByMin} min late`)
      : slackMin < -1e-9
        ? L(`fără marja de ${safetyBufferMin} min`, `no ${safetyBufferMin} min buffer`)
        : tone === 'tight'
          ? L('la limită', 'just in time')
          : L(`+${marginMin} min rezervă`, `+${marginMin} min to spare`);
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
  locale = 'ro',
}: TripVerdictInput): TripVerdict {
  const L: Pick2 = (ro, en) => (locale === 'en' ? en : ro);
  if (!activePlan) {
    return {
      title: L('Niciun punct în categoria aleasă', 'No place in this category'),
      sub: L('Alege „Toate” pentru a verifica unde încapi înainte de set.', 'Pick “All” to see where you fit in before the set.'),
      cta: null,
      key: null,
    };
  }

  const vName = placeLabel(activePlan.venue.shortName, locale);
  const altName = (alt: VenueTripPlan): string => placeLabel(alt.venue.shortName, locale);
  // "înapoi" only for someone who left the stage; everyone else arrives there.
  const arrive = direct.atStage ? L('Te întorci la', 'Back at') : L('Ajungi la', 'At');
  const arriveLower = direct.atStage ? L('te întorci la', 'you are back at') : L('ajungi la', 'you reach');

  const altCta = (alt: VenueTripPlan): TripVerdictCta => ({
    venueId: alt.venue.id,
    label: L(`Mergi la ${altName(alt)}`, `Go to ${altName(alt)}`),
    primary: true,
  });
  const directCta: TripVerdictCta = {
    venueId: stageId,
    label: L(`Traseu spre ${stageName}`, `Route to ${stageName}`),
    primary: true,
  };
  const deadline = activePlan.nextSetInMin;
  const venueKey = (plan: VenueTripPlan, opt: VenueTripPlan['now']): TripVerdictKey =>
    buildKey(
      plan.venue.id,
      placeLabel(plan.venue.shortName, locale),
      `${arrive} ${stageName}`,
      opt.backMin,
      opt.slackMin,
      opt.backMin - deadline,
      safetyBufferMin,
      L,
    );
  const directKey = (): TripVerdictKey =>
    buildKey(
      stageId,
      stageName,
      direct.atStage ? L(`Ești deja la ${stageName}`, `Already at ${stageName}`) : L(`Ajungi la ${stageName}`, `At ${stageName}`),
      direct.walkMin,
      direct.slackMin,
      direct.lateByMin,
      safetyBufferMin,
      L,
    );

  if (activePlan.recommendation === 'stay') {
    const saved = Math.max(1, Math.round(activePlan.queueSavedMin));
    const backDisp = displayMinutes(activePlan.delayed.backMin);
    const key = venueKey(activePlan, activePlan.delayed);
    return {
      title: L(`Mai stai o piesă, apoi ${vName}`, `Stay one more song, then ${vName}`),
      sub: L(
        `Coada la ${vName} scade cu ~${saved} min. ${arrive} ${stageName} în ${backDisp} min (${key.marginLabel}).`,
        `The queue at ${vName} drops by ~${saved} min. ${arrive} ${stageName} in ${backDisp} min (${key.marginLabel}).`,
      ),
      cta: { venueId: activePlan.venue.id, label: L(`Vezi ${vName}`, `See ${vName}`), primary: true },
      key,
    };
  }

  if (activePlan.recommendation === 'leave_now') {
    const backDisp = displayMinutes(activePlan.now.backMin);
    const whyNotStay = !activePlan.delayed.feasible
      ? L(`dacă mai stai ${songDurationMin} min, ratezi setul`, `if you stay ${songDurationMin} more min, you miss the set`)
      : activePlan.queueSavedMin < -0.25
        ? L(
            `coada crește (+${Math.max(1, Math.round(-activePlan.queueSavedMin))} min după val)`,
            `the queue grows (+${Math.max(1, Math.round(-activePlan.queueSavedMin))} min after the rush)`,
          )
        : L('coada nu scade dacă aștepți', 'the queue won’t drop if you wait');
    return {
      title: L(`Pleacă acum spre ${vName}`, `Leave now for ${vName}`),
      sub: L(`${arrive} ${stageName} în ${backDisp} min — ${whyNotStay}.`, `${arrive} ${stageName} in ${backDisp} min — ${whyNotStay}.`),
      cta: { venueId: activePlan.venue.id, label: L(`Mergi acum la ${vName}`, `Go to ${vName} now`), primary: true },
      key: venueKey(activePlan, activePlan.now),
    };
  }

  // The chosen venue does not fit (closed, or the detour misses the deadline).
  const alt = bestFeasible && bestFeasible.venue.id !== activePlan.venue.id ? bestFeasible : null;
  const altBack = alt ? displayMinutes(alt.recommendedOption.backMin) : 0;

  const directLine = (): string => {
    const walk = walkDisp(direct.walkMin);
    if (direct.feasible) return L(`Direct faci ${walk} min și prinzi începutul.`, `Straight there is ${walk} min and you make the start.`);
    if (direct.lateByMin <= 1e-9) {
      return L(
        `Direct faci ${walk} min: ajungi la limită, fără marja de ${safetyBufferMin} min.`,
        `Straight there is ${walk} min: just in time, without the ${safetyBufferMin} min buffer.`,
      );
    }
    return L(
      `Chiar și direct (${walk} min) ajungi cu ~${Math.ceil(direct.lateByMin)} min după început.`,
      `Even straight there (${walk} min) you arrive ~${Math.ceil(direct.lateByMin)} min after the start.`,
    );
  };

  if (!activePlan.available) {
    const title =
      activePlan.unavailableReason === 'outage'
        ? L(`${vName} · casa nu merge acum`, `${vName} · till is down`)
        : L(`${vName} · Pauză temporară`, `${vName} · Short pause`);
    if (alt) {
      return {
        title,
        sub: L(
          `Încearcă ${altName(alt)} — ${arriveLower} ${stageName} în ${altBack} min.`,
          `Try ${altName(alt)} — ${arriveLower} ${stageName} in ${altBack} min.`,
        ),
        cta: altCta(alt),
        key: venueKey(alt, alt.recommendedOption),
      };
    }
    if (!direct.atStage) {
      return { title, sub: `${L('Niciun alt punct nu încape.', 'No other place fits.')} ${directLine()}`, cta: directCta, key: directKey() };
    }
    return {
      title,
      sub: L('Alege alt punct deschis din listă.', 'Pick another open place from the list.'),
      cta: { venueId: activePlan.venue.id, label: L(`Deschide ${vName}`, `Open ${vName}`), primary: false },
      key: directKey(),
    };
  }

  const needed = Math.ceil(activePlan.now.requiredMin);
  const shortBy = Math.max(1, Math.ceil(-activePlan.now.slackMin));

  if (alt) {
    return {
      title: L(`Mergi la ${altName(alt)} în loc`, `Go to ${altName(alt)} instead`),
      sub: L(
        `La ${vName} lipsesc ${shortBy} min (necesar ${needed} min). Prin ${altName(alt)} ${arriveLower} ${stageName} în ${altBack} min.`,
        `${vName} is ${shortBy} min short (needs ${needed} min). Via ${altName(alt)} ${arriveLower} ${stageName} in ${altBack} min.`,
      ),
      cta: altCta(alt),
      key: venueKey(alt, alt.recommendedOption),
    };
  }

  if (direct.atStage) {
    return {
      title: L(`Rămâi la ${stageName}`, `Stay at ${stageName}`),
      sub: L(
        `La ${vName} ai nevoie de ${needed} min (cu marja de ${safetyBufferMin} min) — lipsesc ${shortBy} min.`,
        `${vName} needs ${needed} min (with the ${safetyBufferMin} min buffer) — you are ${shortBy} min short.`,
      ),
      cta: { venueId: activePlan.venue.id, label: L(`Deschide ${vName}`, `Open ${vName}`), primary: false },
      key: directKey(),
    };
  }

  return {
    title: L(`Mergi direct la ${stageName}`, `Go straight to ${stageName}`),
    sub: `${L(`La ${vName} lipsesc ${shortBy} min (necesar ${needed} min).`, `${vName} is ${shortBy} min short (needs ${needed} min).`)} ${directLine()}`,
    cta: directCta,
    key: directKey(),
  };
}
