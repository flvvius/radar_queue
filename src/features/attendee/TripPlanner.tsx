import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  GlassWater,
  Martini,
  Navigation,
  Star,
  Toilet,
  UtensilsCrossed,
} from 'lucide-react';
import type { VenueKind } from '@/engine/types';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import {
  DEFAULT_SONG_DURATION_MIN,
  addMinutesToClock,
  displayMinutes,
  minutesBetweenClocks,
  planDirectToStage,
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
import { useFanPrefs, type FanText } from '@/lib/fan-prefs';
import { placeLabel } from '@/engine/place-label';
import { buildTripVerdict } from './trip-verdict';
import { isDepartureAction } from './attendee-navigation';
import { readCachedStageSets, useStageSets } from './use-stage-sets';
import { buzzTripReminder, markTripReminderFired, notifyTripReminderChanged, TRIP_REMINDER_KEY, tripReminderFired, usePlannerOwnsReminder } from './trip-reminder';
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
  onSelectVenueOnMap: (venueId: string) => void;
  /** Departure buttons ("Mergi acum la …", an alternative, the stage): route preview from the planner's start zone. */
  onPreviewRoute?: (venueId: string, fromZoneId: string) => void;
  /** What the fan wants (same filter as the list). Without a handler the wizard skips that question. */
  category?: TripCategory;
  onCategoryChange?: (cat: TripCategory) => void;
}

type TripCategory = 'all' | VenueKind;
type Question = 'need' | 'set' | 'minutes' | 'from';
type WizardStep = Question | 'result';

const QUESTIONS: Record<Question, { ro: string; en: string }> = {
  need: { ro: 'De ce ai nevoie?', en: 'What do you need?' },
  set: { ro: 'Ce set nu vrei să ratezi?', en: 'Which set don’t you want to miss?' },
  minutes: { ro: 'Peste cât începe?', en: 'How soon does it start?' },
  from: { ro: 'Unde ești acum?', en: 'Where are you now?' },
};

const NEEDS: Array<{ id: VenueKind; label: string; labelEn: string; short: string; shortEn: string; icon: typeof Martini }> = [
  { id: 'bar', label: 'Ceva de băut', labelEn: 'A drink', short: 'Băutură', shortEn: 'Drink', icon: Martini },
  { id: 'food', label: 'Ceva de mâncat', labelEn: 'Some food', short: 'Mâncare', shortEn: 'Food', icon: UtensilsCrossed },
  { id: 'water', label: 'Apă', labelEn: 'Water', short: 'Apă', shortEn: 'Water', icon: GlassWater },
  { id: 'toilet', label: 'Toaletă', labelEn: 'Toilet', short: 'Toaletă', shortEn: 'Toilet', icon: Toilet },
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

const REMINDER_KEY = TRIP_REMINDER_KEY;
/** The venue the reminder was set for: switching the compared place must not rename it. */
const REMINDER_VENUE_KEY = 'qr_trip_reminder_venue';
function readReminderVenue(): string | null {
  try {
    return localStorage.getItem(REMINDER_VENUE_KEY);
  } catch {
    return null;
  }
}
function readReminderEnd(): number | null {
  try {
    const v = Number(localStorage.getItem(REMINDER_KEY));
    // An elapsed reminder still fires once (the tick sees left <= 0 and shows „done”).
    return Number.isFinite(v) && v > Date.now() - 10 * 60_000 ? v : null;
  } catch {
    return null;
  }
}

/* The bundled timetable names two sets in Romanian; English fans get them in English. */
function timetableLabel(label: string, t: FanText): string {
  if (t.locale !== 'en') return label;
  return label.replace(/^Set următor(?= ·|$)/, 'Next set').replace(/^Bis \/ Headliner(?= ·|$)/, 'Encore / Headliner');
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
  onSelectVenueOnMap,
  onPreviewRoute,
  category = 'all',
  onCategoryChange,
}: TripPlannerProps) {
  const t = useFanPrefs();
  // Local-only reminder timer (consumes no capacity; re-quotes live state automatically).
  // Kept in localStorage so switching tabs (which unmounts this view) or relaunching keeps it running.
  const [reminderEndMs, setReminderEndMs] = useState<number | null>(() => readReminderEnd());
  const [reminderLeftSec, setReminderLeftSec] = useState<number>(0);
  const [reminderDone, setReminderDone] = useState(false);
  const [reminderVenue, setReminderVenue] = useState<string | null>(() => readReminderVenue());
  useEffect(() => {
    try {
      if (reminderEndMs === null) localStorage.removeItem(REMINDER_KEY);
      else localStorage.setItem(REMINDER_KEY, String(reminderEndMs));
      if (reminderVenue === null) localStorage.removeItem(REMINDER_VENUE_KEY);
      else localStorage.setItem(REMINDER_VENUE_KEY, reminderVenue);
    } catch {
      /* storage blocked: the reminder simply lives as long as this view */
    }
    notifyTripReminderChanged();
  }, [reminderEndMs, reminderVenue]);
  // While this view is mounted it counts down and buzzes; otherwise the app-level watcher does.
  usePlannerOwnsReminder();

  // Device-local personal timetable ("Programul meu"), persisted only on this phone.
  // Stage sets from the server (cached on the phone; bundled demo list offline or when empty).
  const stageSets = useStageSets();
  const stageSetsRef = useRef(stageSets);
  stageSetsRef.current = stageSets;
  const [schedule, setSchedule] = useState<PersonalScheduleState>(() => readPersonalSchedule(readCachedStageSets()));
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
        const next = sanitizePersonalSchedule(updater(prev), stageSetsRef.current);
        writePersonalSchedule(next, stageSetsRef.current);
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
    () => findNextFavoriteSlot(schedule.favoriteSlotIds, simClockLabel, stageSets),
    [schedule.favoriteSlotIds, simClockLabel, stageSets],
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
      stageSets.some(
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
    stageSets,
    prefs.nextStageId,
    prefs.deadlineMode,
    prefs.deadlineClock,
  ]);

  const handleToggleSlot = useCallback(
    (slotId: string) => {
      const wasFollowing = schedule.followSchedule;
      const next = toggleFavoriteSlot(schedule, slotId, stageSets);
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
    [nextSetInMin, persistSchedule, prefs.deadlineMin, prefs.deadlineMode, schedule, stageSets],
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
        // «I'll tell you when to leave»: the banner alone is silent if the phone is in a pocket.
        // Not twice: the app-level watcher may already have buzzed while this view was closed.
        if (!tripReminderFired(reminderEndMs)) {
          markTripReminderFired(reminderEndMs);
          buzzTripReminder();
        }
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

  // "Go here instead" only offers a venue that sells the same thing (no bar for a food queue).
  const sameKindAlt = useMemo(
    () =>
      activePlan
        ? categoryPlans.find(
            (p) => p.venue.id !== activePlan.venue.id && p.venue.kind === activePlan.venue.kind && p.recommendation !== 'skip',
          ) ?? null
        : null,
    [activePlan, categoryPlans],
  );

  const nextStage = VENUE_BY_ID[prefs.nextStageId] ?? STAGES[0];
  const targetClock =
    prefs.deadlineMode === 'clock' && prefs.deadlineClock
      ? prefs.deadlineClock
      : addMinutesToClock(simClockLabel, nextSetInMin);

  // Live schedule slots that are still in the future (or all slots when clock is unavailable).
  const upcomingSlots = useMemo(() => {
    if (!simClockLabel) return stageSets;
    return stageSets.filter((slot) => {
      const diff = minutesBetweenClocks(simClockLabel, slot.clock);
      return diff !== null && diff >= 5 && diff <= 90;
    });
  }, [simClockLabel, stageSets]);

  const autoZoneLabel = userZoneId && VENUE_BY_ID[userZoneId]
    ? `${t.L('Zona mea', 'My zone')} · ${placeLabel(VENUE_BY_ID[userZoneId].shortName, t.locale)}`
    : `Auto · ${placeLabel(VENUE_BY_ID[resolvedFromZoneId]?.shortName ?? 'Nibiru Arena', t.locale)}`;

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
      setReminderVenue(null);
      return;
    }
    setReminderDone(false);
    setReminderVenue(activePlan?.venue.shortName ?? null);
    setReminderEndMs(Date.now() + prefs.songDurationMin * 60_000);
  };

  // Where the fan stands decides the wording: "Rămâi"/"înapoi" only at the stage itself.
  const direct = useMemo(
    () =>
      planDirectToStage({
        fromZoneId: resolvedFromZoneId,
        nextStageId: prefs.nextStageId,
        nextSetInMin,
        safetyBufferMin: prefs.safetyBufferMin,
      }),
    [resolvedFromZoneId, prefs.nextStageId, nextSetInMin, prefs.safetyBufferMin],
  );

  const verdictCopy = useMemo(
    () =>
      buildTripVerdict({
        activePlan,
        bestFeasible: sameKindAlt,
        direct,
        stageId: nextStage?.id ?? prefs.nextStageId,
        stageName: nextStage?.shortName ?? t.L('scenă', 'the stage'),
        safetyBufferMin: prefs.safetyBufferMin,
        songDurationMin: prefs.songDurationMin,
        locale: t.locale,
      }),
    [activePlan, sameKindAlt, direct, nextStage, prefs.nextStageId, prefs.safetyBufferMin, prefs.songDurationMin, t],
  );
  const cta = verdictCopy.cta;
  const backWord = direct.atStage ? t.L('înapoi', 'back') : t.L('la scenă', 'at the stage');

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
    // "in 20 min" becomes a clock time, so it counts down instead of staying 20 min forever
    const clock = addMinutesToClock(simClockLabel, m);
    if (clock) onUpdatePrefs({ deadlineMode: 'clock', deadlineMin: m, deadlineClock: clock });
    else onUpdatePrefs({ deadlineMode: 'minutes', deadlineMin: m, deadlineClock: null });
    advanceFrom('minutes');
  };

  const pickFrom = (zoneId: string) => {
    onUpdatePrefs({ fromZoneId: zoneId });
    advanceFrom('from');
  };

  const need = NEEDS.find((n) => n.id === category);
  const needLabel = need ? t.L(need.short, need.shortEn) : t.L('Toate', 'All');
  const stageLabel = nextStage?.shortName ?? t.L('Scena', 'Stage');
  const setLabel =
    prefs.deadlineMode === 'clock' && prefs.deadlineClock
      ? `${stageLabel} ${prefs.deadlineClock}`
      : `${stageLabel} · ${nextSetInMin} min`;
  const fromLabel =
    prefs.fromZoneId !== 'auto' && VENUE_BY_ID[prefs.fromZoneId]
      ? placeLabel(VENUE_BY_ID[prefs.fromZoneId].shortName, t.locale)
      : placeLabel(VENUE_BY_ID[resolvedFromZoneId]?.shortName ?? 'Nibiru Arena', t.locale);

  if (step !== 'result') {
    const q = t.L(QUESTIONS[step].ro, QUESTIONS[step].en);
    const at = questionOrder.indexOf(step === 'minutes' ? 'set' : step);
    const canGoBack = step === 'minutes' || at > 0 || editing;
    return (
      <section className="card tp-card" aria-label={t.L('Nu rata setul', 'Don’t miss the set')}>
        <div className="tp-wz-head">
          {canGoBack ? (
            <button type="button" className="tp-wz-back" onClick={back}>
              <ChevronLeft size={18} strokeWidth={2.4} aria-hidden="true" />
              {t.L('Înapoi', 'Back')}
            </button>
          ) : (
            <span className="tp-wz-kicker num">
              {editing
                ? t.L('Schimbă răspunsul', 'Change answer')
                : t.L(`Pasul ${at + 1} din ${questionOrder.length}`, `Step ${at + 1} of ${questionOrder.length}`)}
            </span>
          )}
          {!editing && questionOrder.length > 1 && (
            <span className="tp-wz-dots" role="img" aria-label={t.L(`Întrebarea ${at + 1} din ${questionOrder.length}`, `Question ${at + 1} of ${questionOrder.length}`)}>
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
                    <span>{t.L(n.label, n.labelEn)}</span>
                  </button>
                );
              })}
            </div>
          )}

          {step === 'set' && (
            <div className="tp-wz-list">
              {upcomingSlots.length === 0 && (
                <p style={{ margin: '0 0 4px', fontSize: 15, lineHeight: 1.4, color: 'var(--muted)' }}>
                  {t.L(
                    'Niciun set din program nu începe în următoarele 90 de minute. Spune-ne tu cât mai e.',
                    'No set in the schedule starts in the next 90 minutes. Tell us how long is left.',
                  )}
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
                        {timetableLabel(slot.label, t)}
                        {st.minutesUntil !== null && st.minutesUntil > 0 && (
                          <small className="num">
                            {t.L(`în ${st.minutesUntil} min`, `in ${st.minutesUntil} min`)}
                          </small>
                        )}
                      </span>
                      <ChevronRight size={16} strokeWidth={2.4} className="tp-wz-chev" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="tp-wz-star"
                      aria-pressed={fav}
                      aria-label={`${fav ? t.L('Scoate din programul meu', 'Remove from my schedule') : t.L('Pune în programul meu', 'Add to my schedule')}: ${timetableLabel(slot.label, t)} ${slot.clock}`}
                      onClick={() => handleToggleSlot(slot.id)}
                    >
                      <Star size={18} strokeWidth={2.2} fill={fav ? 'currentColor' : 'none'} />
                    </button>
                  </div>
                );
              })}
              <button type="button" className="tp-wz-opt" onClick={() => go('minutes')}>
                <span className="tp-wz-label">{t.L('Alt set · spun eu cât mai e', 'Another set · I’ll say how long is left')}</span>
                <ChevronRight size={16} strokeWidth={2.4} className="tp-wz-chev" aria-hidden="true" />
              </button>
              <p className="tp-wz-note">
                {upcomingSlots.some((sl) => sl.demo !== false) ? t.L('Ore demo. ', 'Demo times. ') : ''}
                {t.L(
                  'Steaua pune setul în programul tău: planul trece singur la următorul.',
                  'The star adds the set to your schedule: the plan moves on to the next one by itself.',
                )}
              </p>
            </div>
          )}

          {step === 'minutes' && (
            <>
              {STAGES.length > 1 && (
                <div className="tp-wz-seg" role="group" aria-label={t.L('Scena', 'Stage')}>
                  {STAGES.map((st) => (
                    <button
                      key={st.id}
                      type="button"
                      aria-pressed={prefs.nextStageId === st.id}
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
                    // «in 20 min» is saved as a clock time; a picked set also saves a clock, so tell them apart.
                    aria-pressed={
                      prefs.deadlineMin === m &&
                      (prefs.deadlineMode === 'minutes' || !upcomingSlots.some((sl) => sl.clock === prefs.deadlineClock))
                    }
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
                  {placeLabel(z.shortName, t.locale)}
                </button>
              ))}
              <button
                type="button"
                className="tp-wz-tile tp-wz-tile-quiet"
                data-wide="true"
                aria-pressed={prefs.fromZoneId === 'auto'}
                onClick={() => pickFrom('auto')}
              >
                {userZoneId ? autoZoneLabel : t.L('Nu știu · alege automat', 'Not sure · pick for me')}
              </button>
            </div>
          )}
        </div>
      </section>
    );
  }

  const key = verdictCopy.key;
  const arriveClock = key ? (key.arriveInMin <= 1e-9 ? t.L('acum', 'now') : addMinutesToClock(simClockLabel, key.arriveInMin)) : null;
  const arriveFigure = arriveClock ?? (key ? t.L(`în ${displayMinutes(key.arriveInMin)} min`, `in ${displayMinutes(key.arriveInMin)} min`) : '');
  // A skipped detour still colours by whether the fan makes the set when sent to the stage instead.
  const verdictRec: VenueTripPlan['recommendation'] =
    activePlan && activePlan.recommendation !== 'skip'
      ? activePlan.recommendation
      : key?.tone === 'ok'
        ? 'stay'
        : key?.tone === 'tight'
          ? 'leave_now'
          : 'skip';

  const summary = (
    <div className="tp-wz-answers" role="group" aria-label={t.L('Planul tău · apasă ca să schimbi', 'Your plan · tap to change')}>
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
        {t.L('din', 'from')} {fromLabel}
        <ChevronDown size={14} strokeWidth={2.4} aria-hidden="true" />
      </button>
    </div>
  );

  return (
    <section className="card tp-card" aria-label={t.L('Nu rata setul', 'Don’t miss the set')}>
      <div key="result" className="tp-wz-pane" data-dir={direction}>
        <div className="tp-verdict" data-rec={verdictRec} role="status">
          <div className="tp-verdict-head">
            <span className="tp-wz-kicker">{t.L('Recomandarea', 'Recommendation')}</span>
            {activePlan?.isOfflineEstimate && <span className="tp-wz-meta num">{t.L('fără conexiune', 'offline')}</span>}
          </div>
          <h2 ref={questionRef} tabIndex={-1} className="tp-verdict-title" style={{ outline: 'none' }}>
            <span className="tp-verdict-glyph" aria-hidden="true">
              {recGlyph(verdictRec)}
            </span>
            <span>{verdictCopy.title}</span>
          </h2>
          {key ? (
            <dl className="tp-key num">
              <div>
                <dt>{key.arriveLabel}</dt>
                <dd className="figure tp-key-fig">{arriveFigure}</dd>
              </div>
              <div data-tone={key.tone}>
                <dt>{key.status}</dt>
                <dd className="tp-key-margin">{key.marginLabel}</dd>
              </div>
            </dl>
          ) : (
            <p className="tp-verdict-sub">{verdictCopy.sub}</p>
          )}
        </div>

        {activePlan && cta && (
          <div className="tp-actions">
            <button
              type="button"
              className={`qr-btn ${cta.primary ? 'qr-btn-primary' : 'qr-btn-quiet'} tp-cta`}
              onClick={() =>
                onPreviewRoute && isDepartureAction(cta.venueId, activePlan.venue.id, activePlan.recommendation)
                  ? onPreviewRoute(cta.venueId, resolvedFromZoneId)
                  : onSelectVenueOnMap(cta.venueId)
              }
            >
              <Navigation size={15} strokeWidth={2.3} style={{ flexShrink: 0 }} />
              <span>{cta.label}</span>
            </button>
            {activePlan.recommendation === 'stay' && (
              <button
                type="button"
                className="qr-btn qr-btn-quiet tp-remind-btn num"
                onClick={toggleReminder}
                aria-label={
                  reminderEndMs !== null
                    ? t.L('Oprește memento-ul', 'Stop the reminder')
                    : t.L(`Amintește-mi peste ${prefs.songDurationMin} min`, `Remind me in ${prefs.songDurationMin} min`)
                }
              >
                <Bell size={14} strokeWidth={2.2} />
                {reminderEndMs !== null
                  ? formatCountdownSec(reminderLeftSec)
                  : t.L(`Peste ${prefs.songDurationMin} min`, `In ${prefs.songDurationMin} min`)}
              </button>
            )}
          </div>
        )}

        {activePlan && (reminderEndMs !== null || reminderDone) && (
          <div className="tp-remind-banner num" role="status">
            {/* the countdown ticks every second: only the fixed text is announced */}
            {reminderEndMs !== null ? (
              <span>
                {t.L('Te anunț când să pleci spre', 'I’ll tell you when to leave for')} {placeLabel(reminderVenue ?? activePlan.venue.shortName, t.locale)}:{' '}
                <span aria-hidden="true">{formatCountdownSec(reminderLeftSec)}</span>. {t.L('Nu rezervă loc.', 'It doesn’t hold a spot.')}
              </span>
            ) : (
              <span>{t.L('Piesa s-a terminat. Verifică ora de mai sus înainte să pleci.', 'The song is over. Check the time above before you leave.')}</span>
            )}
            <button
              type="button"
              className="qr-btn qr-btn-quiet"
              style={{ height: 44, padding: '0 12px', fontSize: 13 }}
              onClick={() => {
                setReminderEndMs(null);
                setReminderDone(false);
                setReminderVenue(null);
                // The banner (and this button) goes away: hand focus to the verdict above.
                requestAnimationFrame(() => {
                  const a = document.activeElement;
                  if (!a || a === document.body) questionRef.current?.focus({ preventScroll: true });
                });
              }}
            >
              {t.L('Închide', 'Close')}
            </button>
          </div>
        )}

        <div className="tp-summary">
          <span className="tp-summary-label">{t.L('Planul tău · apasă ca să schimbi', 'Your plan · tap to change')}</span>
          {summary}
        </div>

        {key && (
          <details className="tp-details">
            <summary className="tp-wz-more">
              {t.L('De ce? Vezi calculul', 'Why? See the math')}
              <ChevronDown size={15} strokeWidth={2.4} aria-hidden="true" />
            </summary>
            <p className="tp-verdict-sub num">{verdictCopy.sub}</p>
            {activePlan?.available && (
              <dl className="tp-wz-times num">
                <div data-on={activePlan.recommendation === 'leave_now' ? 'true' : 'false'}>
                  <dt>{t.L('Pleci acum', 'Leave now')}</dt>
                  <dd>
                    {activePlan.now.feasible ? `${backWord} ~${nowReturnClock ?? `${displayMinutes(activePlan.now.backMin)} min`}` : t.L('ratezi începutul', 'you miss the start')}
                  </dd>
                </div>
                <div data-on={activePlan.recommendation === 'stay' ? 'true' : 'false'}>
                  <dt>{t.L('După o piesă', 'After one song')}</dt>
                  <dd>
                    {activePlan.delayed.feasible ? `${backWord} ~${delayedReturnClock ?? `${displayMinutes(activePlan.delayed.backMin)} min`}` : t.L('ratezi începutul', 'you miss the start')}
                  </dd>
                </div>
              </dl>
            )}
            <div className="tp-wz-foot num">
              <span>{t.L('Calculat cu', 'Based on')}</span>
              <button type="button" onClick={cycleBuffer} aria-label={t.L(`Marjă de siguranță ${prefs.safetyBufferMin} min, schimbă`, `Safety margin ${prefs.safetyBufferMin} min, change`)}
              >
                {prefs.safetyBufferMin} {t.L('min marjă', 'min margin')}
              </button>
              <span aria-hidden="true">·</span>
              <button type="button" onClick={cycleSongDuration} aria-label={t.L(
                  `Piesă de ~${prefs.songDurationMin} min, schimbă durata estimată`,
                  `Song of ~${prefs.songDurationMin} min, change the estimated length`,
                )}
              >
                {t.L(`piesă de ~${prefs.songDurationMin} min`, `~${prefs.songDurationMin} min song`)}
              </button>
            </div>
          </details>
        )}

        {categoryPlans.length > 1 && (
          <>
            <button
              type="button"
              className="tp-wz-more"
              aria-expanded={showOthers}
              onClick={() => setShowOthers((v) => !v)}
            >
              {showOthers
                ? t.L('Ascunde', 'Hide')
                : t.L(`Alt loc? Compară ${categoryPlans.length}`, `Another place? Compare ${categoryPlans.length}`)}
              <ChevronDown size={15} strokeWidth={2.4} data-open={showOthers ? 'true' : 'false'} aria-hidden="true" />
            </button>
            {showOthers && (
              <div className="group tp-wz-others" role="group" aria-label={t.L('Compară locurile', 'Compare places')}>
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
                    <span className="tp-wz-label">{placeLabel(p.venue.shortName, t.locale)}</span>
                    <span className="tp-wz-meta">
                      {!p.available
                        ? p.unavailableReason === 'outage'
                          ? t.L('casa nu merge', 'till down')
                          : p.unavailableReason === 'paused'
                            ? t.L('pauză', 'paused')
                            : t.L('fără date', 'no data')
                        : p.recommendation === 'skip'
                          ? t.L('nu încapi', 'no time')
                          : t.L(
                              `${displayMinutes(p.recommendedOption.backMin)} min dus-întors`,
                              `${displayMinutes(p.recommendedOption.backMin)} min round trip`,
                            )}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}

export default TripPlanner;
