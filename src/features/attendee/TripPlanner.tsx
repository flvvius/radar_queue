import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Beer,
  Bell,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  GlassWater,
  Navigation,
  Star,
  Toilet,
  Utensils,
} from 'lucide-react';
import type { VenueKind } from '@/engine/types';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import {
  DEFAULT_SONG_DURATION_MIN,
  STAGE_SET_SLOTS,
  addMinutesToClock,
  displayMinutes,
  minutesBetweenClocks,
  type StageSetSlot,
  type TripPlannerPrefs,
  type VenueTripPlan,
} from '@/engine/trip-planner';
import {
  buildSchedulePrefsPatch,
  findNextFavoriteSlot,
  getScheduleSlotStatus,
  readPersonalSchedule,
  sanitizePersonalSchedule,
  toggleFavoriteSlot,
  writePersonalSchedule,
  type PersonalScheduleState,
} from '@/engine/personal-schedule';
import './trip.css';

export interface TripPlannerProps {
  prefs: TripPlannerPrefs;
  onUpdatePrefs: (patch: Partial<TripPlannerPrefs>) => void;
  userZoneId: string | null;
  resolvedFromZoneId: string;
  nextSetInMin: number;
  simClockLabel: string | null;
  categoryPlans: VenueTripPlan[];
  bestFeasible: VenueTripPlan | null;
  /** Fastest feasible venue across all categories when the active filter has none. */
  fallbackAnyFeasible: VenueTripPlan | null;
  onSelectVenueOnMap: (venueId: string) => void;
  /** What the fan wants (same filter as the list). Without a handler the wizard skips that question. */
  category?: TripCategory;
  onCategoryChange?: (cat: TripCategory) => void;
}

type TripCategory = 'all' | VenueKind;
type Question = 'need' | 'set' | 'minutes' | 'from';
type WizardStep = Question | 'result';

const QUESTIONS: Record<Question, string> = {
  need: 'De ce ai nevoie?',
  set: 'Ce set nu vrei să ratezi?',
  minutes: 'Peste cât începe?',
  from: 'Unde ești acum?',
};

const NEEDS: Array<{ id: VenueKind; label: string; short: string; icon: typeof Beer }> = [
  { id: 'bar', label: 'Ceva de băut', short: 'Băutură', icon: Beer },
  { id: 'food', label: 'Ceva de mâncat', short: 'Mâncare', icon: Utensils },
  { id: 'water', label: 'Apă', short: 'Apă', icon: GlassWater },
  { id: 'toilet', label: 'Toaletă', short: 'Toaletă', icon: Toilet },
];

/** Answers stay for this browser session, so reopening goes straight to the answer. */
const WIZARD_DONE_KEY = 'qr.trip.wizardDone';

function readWizardDone(): boolean {
  try {
    return sessionStorage.getItem(WIZARD_DONE_KEY) === '1';
  } catch {
    return false;
  }
}

function markWizardDone(): void {
  try {
    sessionStorage.setItem(WIZARD_DONE_KEY, '1');
  } catch {
    /* private mode: the wizard simply asks again next time */
  }
}

const DEADLINE_PRESETS = [10, 15, 20, 30, 45, 60] as const;
const BUFFER_OPTIONS = [0, 2, 5] as const;
const SONG_OPTIONS = [3, 4, 5] as const;

const STAGES = NIBIRU_VENUES.filter((v) => v.kind === 'stage');
const START_ZONES = NIBIRU_VENUES.filter(
  (v) => v.kind === 'stage' || v.id === 'bar-nord' || v.id === 'sunset-bar' || v.id === 'beer-garden' || v.id === 'food-court',
);

function formatCountdownSec(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function recGlyph(rec: VenueTripPlan['recommendation']): string {
  if (rec === 'stay') return '●';
  if (rec === 'leave_now') return '▲';
  return '✕';
}

const REMINDER_KEY = 'qr_trip_reminder_end';
function readReminderEnd(): number | null {
  try {
    const v = Number(sessionStorage.getItem(REMINDER_KEY));
    // An elapsed reminder still fires once (the tick sees left <= 0 and shows „done”).
    return Number.isFinite(v) && v > Date.now() - 10 * 60_000 ? v : null;
  } catch {
    return null;
  }
}

export function TripPlanner({
  prefs,
  onUpdatePrefs,
  userZoneId,
  resolvedFromZoneId,
  nextSetInMin,
  simClockLabel,
  categoryPlans,
  bestFeasible,
  fallbackAnyFeasible,
  onSelectVenueOnMap,
  category = 'all',
  onCategoryChange,
}: TripPlannerProps) {
  // Local-only reminder timer (consumes no capacity; re-quotes live state automatically).
  // Kept in sessionStorage so switching tabs (which unmounts this view) keeps it running.
  const [reminderEndMs, setReminderEndMs] = useState<number | null>(() => readReminderEnd());
  const [reminderLeftSec, setReminderLeftSec] = useState<number>(0);
  const [reminderDone, setReminderDone] = useState(false);
  useEffect(() => {
    try {
      if (reminderEndMs === null) sessionStorage.removeItem(REMINDER_KEY);
      else sessionStorage.setItem(REMINDER_KEY, String(reminderEndMs));
    } catch {
      /* storage blocked: the reminder simply lives as long as this view */
    }
  }, [reminderEndMs]);

  // Device-local personal timetable ("Programul meu"), persisted only on this phone.
  const [schedule, setSchedule] = useState<PersonalScheduleState>(() => readPersonalSchedule());
  const [step, setStep] = useState<WizardStep>(() =>
    readWizardDone() && nextSetInMin >= 5 ? 'result' : onCategoryChange ? 'need' : 'set',
  );
  const [direction, setDirection] = useState<'fwd' | 'back'>('fwd');
  const [editing, setEditing] = useState(false);
  const [showOthers, setShowOthers] = useState(false);
  const questionRef = useRef<HTMLHeadingElement>(null);
  const firstStepRef = useRef(true);

  // Move focus to the new question so screen readers and keyboards follow the wizard.
  useEffect(() => {
    if (firstStepRef.current) {
      firstStepRef.current = false;
      return;
    }
    questionRef.current?.focus({ preventScroll: true });
  }, [step]);

  const onUpdatePrefsRef = useRef(onUpdatePrefs);
  onUpdatePrefsRef.current = onUpdatePrefs;

  const persistSchedule = useCallback(
    (updater: (prev: PersonalScheduleState) => PersonalScheduleState) => {
      setSchedule((prev) => {
        const next = sanitizePersonalSchedule(updater(prev));
        writePersonalSchedule(next);
        return next;
      });
    },
    [],
  );

  const pauseScheduleFollow = useCallback(() => {
    persistSchedule((prev) => (prev.followSchedule ? { ...prev, followSchedule: false } : prev));
  }, [persistSchedule]);

  const favoriteSet = useMemo(() => new Set(schedule.favoriteSlotIds), [schedule.favoriteSlotIds]);
  const favoriteIdsKey = schedule.favoriteSlotIds.join(',');

  const nextFavorite = useMemo(
    () => findNextFavoriteSlot(schedule.favoriteSlotIds, simClockLabel),
    [schedule.favoriteSlotIds, simClockLabel],
  );

  const nextFavId = nextFavorite?.slot.id ?? null;
  const nextFavStageId = nextFavorite?.slot.stageId ?? null;
  const nextFavClock = nextFavorite?.slot.clock ?? null;
  const hasSimClock = Boolean(simClockLabel);

  const lastSyncedKeyRef = useRef<string | null>(null);
  const syncGenRef = useRef(0);

  // Automatically follow the nearest upcoming favorite slot as simClockLabel advances (online or offline).
  // Depends on primitive target fields and checks buildSchedulePrefsPatch so it cannot loop.
  useEffect(() => {
    if (!schedule.followSchedule || !nextFavId || !nextFavStageId || !nextFavClock) {
      lastSyncedKeyRef.current = null;
      return;
    }

    // While clock is still unavailable on initial mount, keep an already-selected favorite clock intact.
    if (
      !hasSimClock &&
      prefs.deadlineMode === 'clock' &&
      prefs.deadlineClock &&
      STAGE_SET_SLOTS.some(
        (s) =>
          favoriteSet.has(s.id) &&
          s.stageId === prefs.nextStageId &&
          s.clock === prefs.deadlineClock,
      )
    ) {
      return;
    }

    const patch = buildSchedulePrefsPatch(
      {
        nextStageId: prefs.nextStageId,
        deadlineMode: prefs.deadlineMode,
        deadlineClock: prefs.deadlineClock,
      },
      {
        slot: {
          id: nextFavId,
          stageId: nextFavStageId,
          stageName: '',
          label: '',
          clock: nextFavClock,
        },
        minutesUntil: null,
      },
    );

    if (!patch) {
      lastSyncedKeyRef.current = null;
      return;
    }

    const syncKey = `${syncGenRef.current}|${nextFavId}|${nextFavStageId}|${nextFavClock}`;
    if (lastSyncedKeyRef.current === syncKey) return;
    lastSyncedKeyRef.current = syncKey;

    onUpdatePrefsRef.current(patch);
  }, [
    schedule.followSchedule,
    nextFavId,
    nextFavStageId,
    nextFavClock,
    hasSimClock,
    favoriteIdsKey,
    favoriteSet,
    prefs.nextStageId,
    prefs.deadlineMode,
    prefs.deadlineClock,
  ]);

  const handleToggleSlot = useCallback(
    (slotId: string) => {
      const wasFollowing = schedule.followSchedule;
      const next = toggleFavoriteSlot(schedule, slotId);
      if (next.followSchedule) {
        syncGenRef.current += 1;
        lastSyncedKeyRef.current = null;
      }
      persistSchedule(() => next);
      if (wasFollowing && next.favoriteSlotIds.length === 0 && prefs.deadlineMode === 'clock') {
        const manualMin = nextSetInMin >= 5 ? Math.min(90, nextSetInMin) : prefs.deadlineMin;
        onUpdatePrefsRef.current({
          deadlineMode: 'minutes',
          deadlineMin: manualMin,
          deadlineClock: null,
        });
      }
    },
    [nextSetInMin, persistSchedule, prefs.deadlineMin, prefs.deadlineMode, schedule],
  );

  useEffect(() => {
    if (reminderEndMs === null) {
      setReminderLeftSec(0);
      return;
    }
    const tick = () => {
      const left = Math.ceil((reminderEndMs - Date.now()) / 1000);
      if (left <= 0) {
        setReminderEndMs(null);
        setReminderLeftSec(0);
        setReminderDone(true);
      } else {
        setReminderLeftSec(left);
      }
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [reminderEndMs]);

  const activePlan = useMemo(() => {
    if (prefs.selectedVenueId !== 'auto') {
      const found = categoryPlans.find((p) => p.venue.id === prefs.selectedVenueId);
      if (found) return found;
    }
    return bestFeasible ?? categoryPlans[0] ?? null;
  }, [prefs.selectedVenueId, categoryPlans, bestFeasible]);

  const nextStage = VENUE_BY_ID[prefs.nextStageId] ?? STAGES[0];
  const targetClock =
    prefs.deadlineMode === 'clock' && prefs.deadlineClock
      ? prefs.deadlineClock
      : addMinutesToClock(simClockLabel, nextSetInMin);

  // Live schedule slots that are still in the future (or all slots when clock is unavailable).
  const upcomingSlots = useMemo(() => {
    if (!simClockLabel) return STAGE_SET_SLOTS;
    return STAGE_SET_SLOTS.filter((slot) => {
      const diff = minutesBetweenClocks(simClockLabel, slot.clock);
      return diff !== null && diff >= 5 && diff <= 90;
    });
  }, [simClockLabel]);

  const autoZoneLabel = userZoneId && VENUE_BY_ID[userZoneId]
    ? `Zona mea · ${VENUE_BY_ID[userZoneId].shortName}`
    : `Auto · ${VENUE_BY_ID[resolvedFromZoneId]?.shortName ?? 'Nibiru Arena'}`;

  const cycleBuffer = () => {
    const idx = BUFFER_OPTIONS.indexOf(prefs.safetyBufferMin as (typeof BUFFER_OPTIONS)[number]);
    onUpdatePrefs({ safetyBufferMin: BUFFER_OPTIONS[(idx + 1) % BUFFER_OPTIONS.length] });
  };

  const cycleSongDuration = () => {
    const idx = SONG_OPTIONS.indexOf(prefs.songDurationMin as (typeof SONG_OPTIONS)[number]);
    const next = SONG_OPTIONS[(idx + 1) % SONG_OPTIONS.length] ?? DEFAULT_SONG_DURATION_MIN;
    onUpdatePrefs({ songDurationMin: next });
  };

  const toggleReminder = () => {
    if (reminderEndMs !== null) {
      setReminderEndMs(null);
      setReminderDone(false);
      return;
    }
    setReminderDone(false);
    setReminderEndMs(Date.now() + prefs.songDurationMin * 60_000);
  };

  // Pick the most useful existing venue for the primary CTA.
  const ctaTarget: VenueTripPlan | null = useMemo(() => {
    if (!activePlan) return fallbackAnyFeasible;
    if (activePlan.recommendation !== 'skip') return activePlan;
    if (bestFeasible) return bestFeasible;
    if (fallbackAnyFeasible) return fallbackAnyFeasible;
    return activePlan;
  }, [activePlan, bestFeasible, fallbackAnyFeasible]);

  const ctaLabel = useMemo(() => {
    if (!ctaTarget) return null;
    if (activePlan && ctaTarget.venue.id === activePlan.venue.id) {
      if (activePlan.recommendation === 'leave_now') {
        return `Mergi acum la ${activePlan.venue.shortName}`;
      }
      if (activePlan.recommendation === 'stay') {
        return `Vezi ${activePlan.venue.shortName} pe hartă`;
      }
      return `Deschide ${activePlan.venue.shortName} pe hartă`;
    }
    return `Mai rapid: ${ctaTarget.venue.shortName} (${displayMinutes(ctaTarget.recommendedOption.backMin)} min)`;
  }, [activePlan, ctaTarget]);

  const verdictCopy = useMemo(() => {
    if (!activePlan) {
      return {
        title: 'Niciun punct în categoria aleasă',
        sub: 'Alege „Toate” pentru a verifica unde încapi înainte de set.',
      };
    }
    const vName = activePlan.venue.shortName;
    const stageName = nextStage?.shortName ?? 'scenă';

    if (!activePlan.available) {
      return {
        title:
          activePlan.unavailableReason === 'outage'
            ? `${vName} · casa nu merge acum`
            : `${vName} · Pauză temporară`,
        sub: bestFeasible
          ? `Încearcă ${bestFeasible.venue.shortName} — te întorci la ${stageName} în ${displayMinutes(bestFeasible.recommendedOption.backMin)} min.`
          : 'Alege alt punct deschis din listă.',
      };
    }

    if (activePlan.recommendation === 'stay') {
      const saved = Math.max(1, Math.round(activePlan.queueSavedMin));
      const backDisp = displayMinutes(activePlan.delayed.backMin);
      const slackDisp = Math.max(0, Math.round(activePlan.delayed.slackMin));
      return {
        title: 'Poți sta încă o piesă',
        sub: `Coada la ${vName} scade cu ~${saved} min. Revii la ${stageName} în ${backDisp} min (${slackDisp === 0 ? 'la limită' : `+${slackDisp} min rezervă`}).`,
      };
    }

    if (activePlan.recommendation === 'leave_now') {
      const backDisp = displayMinutes(activePlan.now.backMin);
      const whyNotStay = !activePlan.delayed.feasible
        ? `dacă mai stai ${prefs.songDurationMin} min, ratezi setul`
        : activePlan.queueSavedMin < -0.25
          ? `coada crește (+${Math.max(1, Math.round(-activePlan.queueSavedMin))} min după val)`
          : 'coada nu scade dacă aștepți';
      return {
        title: `Pleacă acum spre ${vName}`,
        sub: `Te întorci la ${stageName} în ${backDisp} min — ${whyNotStay}.`,
      };
    }

    // skip
    const needed = Math.ceil(activePlan.now.requiredMin);
    const shortBy = Math.max(1, Math.ceil(-activePlan.now.slackMin));
    return {
      title: `Rămâi la ${stageName}`,
      sub: bestFeasible
        ? `La ${vName} lipsesc ${shortBy} min (necesar ${needed} min). Încapi în schimb la ${bestFeasible.venue.shortName}.`
        : `La ${vName} ai nevoie de ${needed} min (cu marja de ${prefs.safetyBufferMin} min) — lipsesc ${shortBy} min.`,
    };
  }, [activePlan, bestFeasible, nextStage, prefs.safetyBufferMin, prefs.songDurationMin]);

  const nowReturnClock = activePlan ? addMinutesToClock(simClockLabel, activePlan.now.backMin) : null;
  const delayedReturnClock = activePlan ? addMinutesToClock(simClockLabel, activePlan.delayed.backMin) : null;

  const needAsked = Boolean(onCategoryChange);
  const fromAsked = !userZoneId;
  const questionOrder: Question[] = [
    ...(needAsked ? (['need'] as const) : []),
    'set',
    ...(fromAsked ? (['from'] as const) : []),
  ];

  const go = (next: WizardStep, dir: 'fwd' | 'back' = 'fwd') => {
    setDirection(dir);
    setStep(next);
    if (next === 'result') {
      setEditing(false);
      markWizardDone();
    }
  };

  /** After an answer: back to the answer screen when editing one chip, else the next question. */
  const advanceFrom = (current: Question) => {
    if (editing) return go('result');
    const at = questionOrder.indexOf(current === 'minutes' ? 'set' : current);
    go(questionOrder[at + 1] ?? 'result');
  };

  const edit = (q: Question) => {
    setEditing(true);
    go(q, 'back');
  };

  const back = () => {
    if (step === 'result') return;
    if (step === 'minutes') return go('set', 'back');
    const at = questionOrder.indexOf(step);
    if (at > 0) go(questionOrder[at - 1], 'back');
    else if (editing) go('result', 'back');
  };

  const pickNeed = (cat: TripCategory) => {
    onCategoryChange?.(cat);
    onUpdatePrefs({ selectedVenueId: 'auto' });
    advanceFrom('need');
  };

  const pickSlot = (slot: StageSetSlot) => {
    if (!favoriteSet.has(slot.id)) pauseScheduleFollow();
    onUpdatePrefs({ nextStageId: slot.stageId, deadlineMode: 'clock', deadlineClock: slot.clock });
    advanceFrom('set');
  };

  const pickMinutes = (m: number) => {
    pauseScheduleFollow();
    onUpdatePrefs({ deadlineMode: 'minutes', deadlineMin: m, deadlineClock: null });
    advanceFrom('minutes');
  };

  const pickFrom = (zoneId: string) => {
    onUpdatePrefs({ fromZoneId: zoneId });
    advanceFrom('from');
  };

  const needLabel = NEEDS.find((n) => n.id === category)?.short ?? 'Toate';
  const setLabel =
    prefs.deadlineMode === 'clock' && prefs.deadlineClock
      ? `${nextStage?.shortName ?? 'Scena'} ${prefs.deadlineClock}`
      : `${nextStage?.shortName ?? 'Scena'} · ${nextSetInMin} min`;
  const fromLabel =
    prefs.fromZoneId !== 'auto' && VENUE_BY_ID[prefs.fromZoneId]
      ? VENUE_BY_ID[prefs.fromZoneId].shortName
      : (VENUE_BY_ID[resolvedFromZoneId]?.shortName ?? 'Nibiru Arena');

  if (step !== 'result') {
    const q = QUESTIONS[step];
    const at = questionOrder.indexOf(step === 'minutes' ? 'set' : step);
    const canGoBack = step === 'minutes' || at > 0 || editing;
    return (
      <section className="card tp-card" aria-label="Nu rata setul">
        <div className="tp-wz-head">
          {canGoBack ? (
            <button type="button" className="tp-wz-back" onClick={back}>
              <ChevronLeft size={18} strokeWidth={2.4} aria-hidden="true" />
              Înapoi
            </button>
          ) : (
            <span className="tp-wz-kicker num">
              {editing ? 'Schimbă răspunsul' : `Pasul ${at + 1} din ${questionOrder.length}`}
            </span>
          )}
          {!editing && questionOrder.length > 1 && (
            <span className="tp-wz-dots" aria-label={`Întrebarea ${at + 1} din ${questionOrder.length}`}>
              {questionOrder.map((id, i) => (
                <span key={id} data-on={i <= at ? 'true' : 'false'} />
              ))}
            </span>
          )}
        </div>

        <div key={step} className="tp-wz-pane" data-dir={direction}>
          <h2 ref={questionRef} tabIndex={-1} className="tp-wz-q">
            {q}
          </h2>

          {step === 'need' && (
            <div className="tp-wz-grid">
              {NEEDS.map((n) => {
                const Icon = n.icon;
                return (
                  <button
                    key={n.id}
                    type="button"
                    className="tp-wz-tile tp-wz-tile-icon"
                    aria-pressed={category === n.id}
                    onClick={() => pickNeed(n.id)}
                  >
                    <Icon size={22} strokeWidth={2} aria-hidden="true" />
                    <span>{n.label}</span>
                  </button>
                );
              })}
            </div>
          )}

          {step === 'set' && (
            <div className="tp-wz-list">
              {upcomingSlots.length === 0 && (
                <p style={{ margin: '0 0 4px', fontSize: 15, lineHeight: 1.4, color: 'var(--muted)' }}>
                  Niciun set din program nu începe în următoarele 90 de minute. Spune-ne tu cât mai e.
                </p>
              )}
              {upcomingSlots.map((slot) => {
                const st = getScheduleSlotStatus(slot, simClockLabel);
                const fav = favoriteSet.has(slot.id);
                const chosen =
                  prefs.deadlineMode === 'clock' &&
                  prefs.deadlineClock === slot.clock &&
                  prefs.nextStageId === slot.stageId;
                return (
                  <div key={slot.id} className="tp-wz-row">
                    <button
                      type="button"
                      className="tp-wz-opt"
                      aria-pressed={chosen}
                      onClick={() => pickSlot(slot)}
                    >
                      <span className="tp-wz-big figure">{slot.clock}</span>
                      <span className="tp-wz-label">
                        {slot.label}
                        {st.minutesUntil !== null && st.minutesUntil > 0 && (
                          <small className="num">în {st.minutesUntil} min</small>
                        )}
                      </span>
                      <ChevronRight size={16} strokeWidth={2.4} className="tp-wz-chev" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="tp-wz-star"
                      aria-pressed={fav}
                      aria-label={`${fav ? 'Scoate din' : 'Pune în'} programul meu: ${slot.label} ${slot.clock}`}
                      onClick={() => handleToggleSlot(slot.id)}
                    >
                      <Star size={18} strokeWidth={2.2} fill={fav ? 'currentColor' : 'none'} />
                    </button>
                  </div>
                );
              })}
              <button type="button" className="tp-wz-opt" onClick={() => go('minutes')}>
                <span className="tp-wz-label">Alt set · spun eu cât mai e</span>
                <ChevronRight size={16} strokeWidth={2.4} className="tp-wz-chev" aria-hidden="true" />
              </button>
              <p className="tp-wz-note">
                Ore demo. Steaua pune setul în programul tău: planul trece singur la următorul.
              </p>
            </div>
          )}

          {step === 'minutes' && (
            <>
              {STAGES.length > 1 && (
                <div className="tp-wz-seg" role="radiogroup" aria-label="Scena">
                  {STAGES.map((st) => (
                    <button
                      key={st.id}
                      type="button"
                      role="radio"
                      aria-checked={prefs.nextStageId === st.id}
                      onClick={() => {
                        pauseScheduleFollow();
                        onUpdatePrefs({ nextStageId: st.id });
                      }}
                    >
                      {st.shortName}
                    </button>
                  ))}
                </div>
              )}
              <div className="tp-wz-grid">
                {DEADLINE_PRESETS.map((m) => (
                  <button
                    key={m}
                    type="button"
                    className="tp-wz-tile num"
                    aria-pressed={prefs.deadlineMode === 'minutes' && prefs.deadlineMin === m}
                    onClick={() => pickMinutes(m)}
                  >
                    <span className="figure tp-wz-tile-fig">{m}</span> min
                  </button>
                ))}
              </div>
            </>
          )}

          {step === 'from' && (
            <div className="tp-wz-grid">
              {START_ZONES.map((z) => (
                <button
                  key={z.id}
                  type="button"
                  className="tp-wz-tile"
                  aria-pressed={prefs.fromZoneId === z.id}
                  onClick={() => pickFrom(z.id)}
                >
                  {z.shortName}
                </button>
              ))}
              <button
                type="button"
                className="tp-wz-tile tp-wz-tile-quiet"
                data-wide="true"
                aria-pressed={prefs.fromZoneId === 'auto'}
                onClick={() => pickFrom('auto')}
              >
                {userZoneId ? autoZoneLabel : 'Nu știu · scanează un QR pe hartă'}
              </button>
            </div>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="card tp-card" aria-label="Nu rata setul">
      <div key="result" className="tp-wz-pane" data-dir={direction}>
        <div className="tp-wz-answers" role="group" aria-label="Răspunsurile tale · apasă ca să schimbi">
          {needAsked && (
            <button type="button" className="tp-wz-answer" onClick={() => edit('need')}>
              {needLabel}
              <ChevronDown size={14} strokeWidth={2.4} aria-hidden="true" />
            </button>
          )}
          <button type="button" className="tp-wz-answer num" onClick={() => edit('set')}>
            {setLabel}
            <ChevronDown size={14} strokeWidth={2.4} aria-hidden="true" />
          </button>
          <button type="button" className="tp-wz-answer" onClick={() => edit('from')}>
            din {fromLabel}
            <ChevronDown size={14} strokeWidth={2.4} aria-hidden="true" />
          </button>
        </div>

        {activePlan ? (
          <>
            <div className="tp-verdict" data-rec={activePlan.recommendation} role="status">
              <div className="tp-verdict-head">
                <div className="tp-verdict-title">
                  <span className="tp-verdict-glyph" aria-hidden="true">
                    {recGlyph(activePlan.recommendation)}
                  </span>
                  <span>{verdictCopy.title}</span>
                </div>
                {activePlan.isOfflineEstimate && <span className="tp-wz-meta num">fără semnal</span>}
              </div>
              <p className="tp-verdict-sub num">{verdictCopy.sub}</p>
            </div>

            {activePlan.available && (
              <dl className="tp-wz-times num">
                <div data-on={activePlan.recommendation === 'leave_now' ? 'true' : 'false'}>
                  <dt>Pleci acum</dt>
                  <dd>
                    {activePlan.now.feasible ? `înapoi ~${nowReturnClock ?? `${displayMinutes(activePlan.now.backMin)} min`}` : 'ratezi începutul'}
                  </dd>
                </div>
                <div data-on={activePlan.recommendation === 'stay' ? 'true' : 'false'}>
                  <dt>După o piesă</dt>
                  <dd>
                    {activePlan.delayed.feasible ? `înapoi ~${delayedReturnClock ?? `${displayMinutes(activePlan.delayed.backMin)} min`}` : 'ratezi începutul'}
                  </dd>
                </div>
              </dl>
            )}

            {ctaTarget && ctaLabel && (
              <div className="tp-actions">
                <button
                  type="button"
                  className={`qr-btn ${ctaTarget.recommendation === 'skip' ? 'qr-btn-quiet' : 'qr-btn-primary'} tp-cta`}
                  onClick={() => onSelectVenueOnMap(ctaTarget.venue.id)}
                >
                  <Navigation size={15} strokeWidth={2.3} style={{ flexShrink: 0 }} />
                  <span>{ctaLabel}</span>
                </button>
                {activePlan.recommendation === 'stay' && (
                  <button
                    type="button"
                    className="qr-btn qr-btn-quiet tp-remind-btn num"
                    onClick={toggleReminder}
                    aria-label={reminderEndMs !== null ? 'Oprește memento-ul' : `Amintește-mi peste ${prefs.songDurationMin} min`}
                  >
                    <Bell size={14} strokeWidth={2.2} />
                    {reminderEndMs !== null ? formatCountdownSec(reminderLeftSec) : `Peste ${prefs.songDurationMin} min`}
                  </button>
                )}
              </div>
            )}

            {(reminderEndMs !== null || reminderDone) && (
              <div className="tp-remind-banner num" role="status">
                <span>
                  {reminderEndMs !== null
                    ? `Te anunț când să pleci spre ${activePlan.venue.shortName}: ${formatCountdownSec(reminderLeftSec)}. Nu rezervă loc.`
                    : 'Piesa s-a terminat. Verifică ora de mai sus înainte să pleci.'}
                </span>
                <button
                  type="button"
                  className="qr-btn qr-btn-quiet"
                  style={{ height: 44, padding: '0 12px', fontSize: 13 }}
                  onClick={() => {
                    setReminderEndMs(null);
                    setReminderDone(false);
                  }}
                >
                  Închide
                </button>
              </div>
            )}
          </>
        ) : (
          <div className="tp-verdict" data-rec="skip" role="status">
            <div className="tp-verdict-title">{verdictCopy.title}</div>
            <p className="tp-verdict-sub">{verdictCopy.sub}</p>
          </div>
        )}

        {categoryPlans.length > 1 && (
          <>
            <button
              type="button"
              className="tp-wz-more"
              aria-expanded={showOthers}
              onClick={() => setShowOthers((v) => !v)}
            >
              {showOthers ? 'Ascunde' : `Alt loc? Compară ${categoryPlans.length}`}
              <ChevronDown size={15} strokeWidth={2.4} data-open={showOthers ? 'true' : 'false'} aria-hidden="true" />
            </button>
            {showOthers && (
              <div className="group tp-wz-others" role="group" aria-label="Compară locurile">
                {categoryPlans.map((p) => (
                  <button
                    key={p.venue.id}
                    type="button"
                    className="tp-wz-other num"
                    aria-pressed={activePlan?.venue.id === p.venue.id}
                    onClick={() => onUpdatePrefs({ selectedVenueId: p.venue.id })}
                  >
                    <span className="tp-row-tag" data-rec={p.recommendation} aria-hidden="true">
                      {recGlyph(p.recommendation)}
                    </span>
                    <span className="tp-wz-label">{p.venue.shortName}</span>
                    <span className="tp-wz-meta">
                      {!p.available
                        ? 'închis'
                        : p.recommendation === 'skip'
                          ? 'nu încapi'
                          : `${displayMinutes(p.recommendedOption.backMin)} min dus-întors`}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </>
        )}

        <div className="tp-wz-foot num">
          <span>Calculat cu</span>
          <button type="button" onClick={cycleBuffer} aria-label="Schimbă marja de siguranță">
            {prefs.safetyBufferMin} min marjă
          </button>
          <span aria-hidden="true">·</span>
          <button type="button" onClick={cycleSongDuration} aria-label="Schimbă durata estimată a unei piese">
            piesă de ~{prefs.songDurationMin} min
          </button>
        </div>
      </div>
    </section>
  );
}

export default TripPlanner;
