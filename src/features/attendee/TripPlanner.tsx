import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, Calendar, Check, ChevronDown, Clock, MapPin, Music, Navigation } from 'lucide-react';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import {
  DEFAULT_SONG_DURATION_MIN,
  STAGE_SET_SLOTS,
  addMinutesToClock,
  displayMinutes,
  minutesBetweenClocks,
  type StageSetSlot,
  type TripOption,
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
}

const DEADLINE_PRESETS = [15, 18, 19, 20, 25, 30] as const;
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

function formatShortMin(min: number): string {
  const rounded = displayMinutes(min);
  return `${rounded}m`;
}

function recGlyph(rec: VenueTripPlan['recommendation']): string {
  if (rec === 'stay') return '●';
  if (rec === 'leave_now') return '▲';
  return '✕';
}

function optionMarginText(opt: TripOption, available: boolean): string {
  if (!available) return 'Indisponibil acum';
  if (opt.feasible) {
    const slackDisp = Math.max(0, Math.round(opt.slackMin));
    return slackDisp === 0 ? 'La limită · 0 min rezervă' : `+${slackDisp} min rezervă`;
  }
  const shortBy = Math.max(1, Math.ceil(-opt.slackMin));
  return `Lipsesc ${shortBy} min`;
}

function shortStageLabel(slot: StageSetSlot): string {
  if (slot.stageId === 'nibiru-arena') return 'Arena';
  if (slot.stageId === 'center-stage') return 'Center';
  return slot.stageName;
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
}: TripPlannerProps) {
  // Local-only reminder timer (consumes no capacity; re-quotes live state automatically).
  const [reminderEndMs, setReminderEndMs] = useState<number | null>(null);
  const [reminderLeftSec, setReminderLeftSec] = useState<number>(0);
  const [reminderDone, setReminderDone] = useState(false);

  // Device-local personal timetable ("Programul meu"), persisted only on this phone.
  const [schedule, setSchedule] = useState<PersonalScheduleState>(() => readPersonalSchedule());
  const [scheduleOpen, setScheduleOpen] = useState(false);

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

  const revertToManual = useCallback(() => {
    const manualMin = nextSetInMin >= 5 ? Math.min(90, nextSetInMin) : prefs.deadlineMin;
    persistSchedule((prev) => ({ ...prev, followSchedule: false }));
    onUpdatePrefsRef.current({
      deadlineMode: 'minutes',
      deadlineMin: manualMin,
      deadlineClock: null,
    });
  }, [nextSetInMin, persistSchedule, prefs.deadlineMin]);

  const resumeAutoFollow = useCallback(() => {
    if (schedule.favoriteSlotIds.length === 0) return;
    syncGenRef.current += 1;
    lastSyncedKeyRef.current = null;
    persistSchedule((prev) =>
      prev.favoriteSlotIds.length > 0 ? { ...prev, followSchedule: true } : prev,
    );
  }, [schedule.favoriteSlotIds.length, persistSchedule]);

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

  const clearSchedule = useCallback(() => {
    const wasFollowing = schedule.followSchedule;
    persistSchedule(() => ({ favoriteSlotIds: [], followSchedule: false }));
    if (wasFollowing && prefs.deadlineMode === 'clock') {
      const manualMin = nextSetInMin >= 5 ? Math.min(90, nextSetInMin) : prefs.deadlineMin;
      onUpdatePrefsRef.current({
        deadlineMode: 'minutes',
        deadlineMin: manualMin,
        deadlineClock: null,
      });
    }
  }, [nextSetInMin, persistSchedule, prefs.deadlineMin, prefs.deadlineMode, schedule.followSchedule]);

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

  const stepDeadline = (delta: number) => {
    pauseScheduleFollow();
    const next = Math.min(90, Math.max(5, nextSetInMin + delta));
    onUpdatePrefs({
      deadlineMode: 'minutes',
      deadlineMin: next,
      deadlineClock: null,
    });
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
            ? `${vName} · POS indisponibil`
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

  return (
    <section className="card tp-card" aria-label="Planificator Încă o piesă și Nu rata setul">
      <div className="tp-head">
        <div className="tp-head-copy">
          <div className="kicker">Încă o piesă · Nu rata setul</div>
          <h2 className="tp-title">
            {nextStage?.shortName ?? 'Nibiru Arena'} · peste <span className="num">{nextSetInMin} min</span>
          </h2>
        </div>
        <div className="tp-clock-pill num" title="Ora țintă pentru următorul set">
          <Clock size={12} strokeWidth={2.3} />
          {targetClock ? `până la ${targetClock}` : `${nextSetInMin} min`}
        </div>
      </div>

      {/* Controls: personal schedule, zone, next stage, deadline countdown, safety buffer, song assumption */}
      <div className="tp-controls">
        {/* Compact collapsible Romanian personal timetable ("Programul meu") */}
        <div className="tp-sched" data-open={scheduleOpen ? 'true' : 'false'}>
          <div className="tp-sched-bar">
            <button
              type="button"
              className="tp-sched-toggle"
              aria-expanded={scheduleOpen}
              aria-controls="tp-personal-schedule-panel"
              onClick={() => setScheduleOpen((open) => !open)}
            >
              <Calendar size={13} strokeWidth={2.2} className="tp-sched-ico" aria-hidden="true" />
              <span className="tp-sched-title">Programul meu</span>
              {schedule.favoriteSlotIds.length > 0 && (
                <span className="tp-sched-count num">{schedule.favoriteSlotIds.length}</span>
              )}
              <span
                className="tp-sched-summary num"
                data-auto={schedule.followSchedule && nextFavorite ? 'true' : 'false'}
              >
                {schedule.favoriteSlotIds.length === 0
                  ? 'Ore demo · alege seturi'
                  : schedule.followSchedule
                    ? nextFavorite
                      ? `Auto · ${shortStageLabel(nextFavorite.slot)} ${nextFavorite.slot.clock}`
                      : 'Seturi trecute'
                    : 'Mod manual'}
              </span>
              <ChevronDown
                size={14}
                strokeWidth={2.3}
                className="tp-sched-chevron"
                data-open={scheduleOpen ? 'true' : 'false'}
                aria-hidden="true"
              />
            </button>
            {schedule.favoriteSlotIds.length > 0 && (
              <button
                type="button"
                className="tp-sched-mode-btn"
                data-active={schedule.followSchedule ? 'true' : 'false'}
                onClick={schedule.followSchedule ? revertToManual : resumeAutoFollow}
                title={
                  schedule.followSchedule
                    ? 'Revino la selecția manuală a setului'
                    : 'Urmărește automat următorul set favorit'
                }
              >
                {schedule.followSchedule ? 'Manual' : 'Auto'}
              </button>
            )}
          </div>

          {scheduleOpen && (
            <div id="tp-personal-schedule-panel" className="tp-sched-body">
              <div className="tp-sched-meta">
                <span className="tp-sched-demo-tag">Ore demo</span>
                <span>Salvat doar pe acest telefon</span>
              </div>

              <div className="tp-sched-list" role="group" aria-label="Programul meu — seturi favorite (ore demo)">
                {STAGE_SET_SLOTS.map((slot) => {
                  const checked = favoriteSet.has(slot.id);
                  const isNext = schedule.followSchedule && nextFavorite?.slot.id === slot.id;
                  const status = getScheduleSlotStatus(slot, simClockLabel);
                  return (
                    <button
                      key={slot.id}
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      className="tp-sched-slot"
                      data-checked={checked ? 'true' : 'false'}
                      data-next={isNext ? 'true' : 'false'}
                      data-passed={status.status === 'passed' ? 'true' : 'false'}
                      onClick={() => handleToggleSlot(slot.id)}
                    >
                      <span className="tp-sched-check" aria-hidden="true">
                        {checked && <Check size={11} strokeWidth={3} />}
                      </span>
                      <span className="tp-sched-clock num">{slot.clock}</span>
                      <span className="tp-sched-name">{slot.label}</span>
                      <span className="tp-sched-tag num" data-next={isNext ? 'true' : 'false'}>
                        {isNext
                          ? status.minutesUntil !== null
                            ? `Următor · ${status.minutesUntil}m`
                            : 'Următor'
                          : status.status === 'upcoming' && status.minutesUntil !== null
                            ? `+${status.minutesUntil}m`
                            : status.status === 'passed'
                              ? 'trecut'
                              : 'demo'}
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className="tp-sched-foot">
                <span className="tp-sched-note">
                  {schedule.favoriteSlotIds.length === 0
                    ? 'Alege unul sau mai multe seturi — termenul trece automat la următorul.'
                    : schedule.followSchedule
                      ? nextFavorite
                        ? 'Avansează automat la următorul set favorit (inclusiv offline).'
                        : 'Toate seturile favorite au trecut · poți trece pe manual.'
                      : 'Mod manual activ · selecția rămâne salvată pe acest telefon.'}
                </span>
                {schedule.favoriteSlotIds.length > 0 && (
                  <div className="tp-sched-foot-actions">
                    <button
                      type="button"
                      className="tp-sched-link"
                      onClick={schedule.followSchedule ? revertToManual : resumeAutoFollow}
                    >
                      {schedule.followSchedule ? 'Revino la manual' : 'Urmărește auto'}
                    </button>
                    <button type="button" className="tp-sched-link" onClick={clearSchedule}>
                      Golește
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="tp-route-grid">
          <label className="tp-field-wrap">
            <span className="tp-label">
              <MapPin size={11} strokeWidth={2.3} />
              De unde pleci
            </span>
            <select
              className="tp-select"
              aria-label="Zona de plecare"
              value={prefs.fromZoneId}
              onChange={(e) => onUpdatePrefs({ fromZoneId: e.target.value })}
            >
              <option value="auto">{autoZoneLabel}</option>
              {START_ZONES.map((z) => (
                <option key={z.id} value={z.id}>
                  {z.shortName}
                </option>
              ))}
            </select>
          </label>

          <label className="tp-field-wrap">
            <span className="tp-label">
              <Music size={11} strokeWidth={2.3} />
              Următorul set
            </span>
            <select
              className="tp-select"
              aria-label="Scena pentru următorul set"
              value={prefs.nextStageId}
              onChange={(e) => {
                pauseScheduleFollow();
                onUpdatePrefs({
                  nextStageId: e.target.value,
                  ...(prefs.deadlineMode === 'clock'
                    ? { deadlineMode: 'minutes', deadlineMin: nextSetInMin, deadlineClock: null }
                    : {}),
                });
              }}
            >
              {STAGES.map((st) => (
                <option key={st.id} value={st.id}>
                  {st.shortName}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="tp-deadline-row">
          <span className="tp-label">Timp până la set</span>
          <div className="tp-stepper num">
            <button
              type="button"
              className="tp-step-btn"
              aria-label="Scade limita cu 1 minut"
              disabled={nextSetInMin <= 5}
              onClick={() => stepDeadline(-1)}
            >
              −
            </button>
            <span className="tp-step-val">{nextSetInMin} min</span>
            <button
              type="button"
              className="tp-step-btn"
              aria-label="Crește limita cu 1 minut"
              disabled={nextSetInMin >= 90}
              onClick={() => stepDeadline(1)}
            >
              +
            </button>
          </div>
        </div>

        {/* Quick minute & stage-schedule deadline chips */}
        <div className="tp-chip-strip no-scrollbar" role="group" aria-label="Termen limită rapid">
          {DEADLINE_PRESETS.map((m) => {
            const active = prefs.deadlineMode === 'minutes' && nextSetInMin === m;
            return (
              <button
                key={m}
                type="button"
                className="chip qr-btn tp-chip-sm num"
                aria-pressed={active}
                onClick={() => {
                  pauseScheduleFollow();
                  onUpdatePrefs({
                    deadlineMode: 'minutes',
                    deadlineMin: m,
                    deadlineClock: null,
                  });
                }}
              >
                {m} min
              </button>
            );
          })}
          {upcomingSlots.map((slot) => {
            const active =
              prefs.deadlineMode === 'clock' &&
              prefs.deadlineClock === slot.clock &&
              prefs.nextStageId === slot.stageId;
            return (
              <button
                key={slot.id}
                type="button"
                className="chip qr-btn tp-chip-sm num"
                aria-pressed={active}
                onClick={() => {
                  if (schedule.followSchedule && nextFavorite?.slot.id !== slot.id) {
                    pauseScheduleFollow();
                  }
                  onUpdatePrefs({
                    nextStageId: slot.stageId,
                    deadlineMode: 'clock',
                    deadlineClock: slot.clock,
                  });
                }}
              >
                {slot.stageName === 'Nibiru Arena' ? 'Arena' : 'Center'} {slot.clock}
              </button>
            );
          })}
        </div>

        {/* Safety buffer & labeled song length assumption */}
        <div className="tp-meta-controls">
          <div className="tp-inline-group">
            <span className="tp-label">Marjă</span>
            <div className="tp-buf-seg num" role="group" aria-label="Marjă de siguranță">
              {BUFFER_OPTIONS.map((b) => (
                <button
                  key={b}
                  type="button"
                  aria-pressed={prefs.safetyBufferMin === b}
                  onClick={() => onUpdatePrefs({ safetyBufferMin: b })}
                >
                  {b}m
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            className="tp-song-pill num"
            onClick={cycleSongDuration}
            title="Durata presupusă a unei piese — apasă pentru a ajusta"
          >
            1 piesă ≈ <strong>{prefs.songDurationMin} min</strong> (estimat)
          </button>
        </div>
      </div>

      {/* Venue picker within current category */}
      {categoryPlans.length > 1 && (
        <div className="tp-venue-strip no-scrollbar" role="group" aria-label="Compară punctul">
          <button
            type="button"
            className="chip qr-btn tp-venue-pill"
            aria-pressed={prefs.selectedVenueId === 'auto'}
            onClick={() => onUpdatePrefs({ selectedVenueId: 'auto' })}
          >
            Recomandat
          </button>
          {categoryPlans.map((p) => {
            const isSelected =
              prefs.selectedVenueId === p.venue.id ||
              (prefs.selectedVenueId === 'auto' && activePlan?.venue.id === p.venue.id);
            return (
              <button
                key={p.venue.id}
                type="button"
                className="chip qr-btn tp-venue-pill num"
                aria-pressed={prefs.selectedVenueId === p.venue.id}
                style={
                  prefs.selectedVenueId === 'auto' && isSelected
                    ? { boxShadow: 'inset 0 0 0 1px var(--accent)' }
                    : undefined
                }
                onClick={() => onUpdatePrefs({ selectedVenueId: p.venue.id })}
              >
                <span aria-hidden="true">{recGlyph(p.recommendation)}</span>
                {p.venue.shortName}
                {p.available ? ` · ${displayMinutes(p.recommendedOption.backMin)}m` : ''}
              </button>
            );
          })}
        </div>
      )}

      {/* Verdict banner */}
      {activePlan && (
        <>
          <div className="tp-verdict" data-rec={activePlan.recommendation} role="status">
            <div className="tp-verdict-head">
              <div className="tp-verdict-title">
                <span className="tp-verdict-glyph" aria-hidden="true">
                  {recGlyph(activePlan.recommendation)}
                </span>
                <span>{verdictCopy.title}</span>
              </div>
              {activePlan.isOfflineEstimate && (
                <span className="num" style={{ fontSize: 11, fontWeight: 600, color: 'var(--muted)' }}>
                  estimat orar
                </span>
              )}
            </div>
            <p className="tp-verdict-sub num">{verdictCopy.sub}</p>
          </div>

          {/* Side-by-side comparison: Leave now vs Stay 1 song */}
          <div className="tp-compare">
            <div
              className="tp-opt"
              data-recommended={activePlan.recommendation === 'leave_now' ? 'true' : 'false'}
            >
              <div className="tp-opt-top">
                <span className="tp-opt-label">Pleci acum</span>
                <span className="tp-opt-state" data-ok={activePlan.now.feasible ? 'true' : 'false'}>
                  {activePlan.now.feasible ? '● Încapi' : '✕ Nu'}
                </span>
              </div>
              <div className="tp-opt-main num">
                {activePlan.available ? (
                  <>
                    <span>{displayMinutes(activePlan.now.backMin)} min</span>
                    {nowReturnClock && <small>~{nowReturnClock}</small>}
                  </>
                ) : (
                  <span>—</span>
                )}
              </div>
              {activePlan.available && (
                <div className="tp-opt-parts num">
                  Mers {formatShortMin(activePlan.walkToVenueMin)}+{formatShortMin(activePlan.walkToNextStageMin)} ·
                  Coadă {formatShortMin(activePlan.now.queueWaitMin)} ·
                  Tejghea {formatShortMin(activePlan.now.pickupMin)}
                </div>
              )}
              <div className="tp-opt-margin num" data-ok={activePlan.now.feasible ? 'true' : 'false'}>
                {optionMarginText(activePlan.now, activePlan.available)}
              </div>
            </div>

            <div
              className="tp-opt"
              data-recommended={activePlan.recommendation === 'stay' ? 'true' : 'false'}
            >
              <div className="tp-opt-top">
                <span className="tp-opt-label num">Stai 1 piesă (+{prefs.songDurationMin}m)</span>
                <span className="tp-opt-state" data-ok={activePlan.delayed.feasible ? 'true' : 'false'}>
                  {activePlan.delayed.feasible ? '● Încapi' : '✕ Nu'}
                </span>
              </div>
              <div className="tp-opt-main num">
                {activePlan.available ? (
                  <>
                    <span>{displayMinutes(activePlan.delayed.backMin)} min</span>
                    {delayedReturnClock && <small>~{delayedReturnClock}</small>}
                  </>
                ) : (
                  <span>—</span>
                )}
              </div>
              {activePlan.available && (
                <div className="tp-opt-parts num">
                  Mers {formatShortMin(activePlan.walkToVenueMin)}+{formatShortMin(activePlan.walkToNextStageMin)} ·
                  Coadă {formatShortMin(activePlan.delayed.queueWaitMin)} ·
                  Tejghea {formatShortMin(activePlan.delayed.pickupMin)}
                </div>
              )}
              <div className="tp-opt-margin num" data-ok={activePlan.delayed.feasible ? 'true' : 'false'}>
                {optionMarginText(activePlan.delayed, activePlan.available)}
              </div>
              {activePlan.fifoClamped && (
                <div className="tp-fifo-note">FIFO: nu depășești sosirea anterioară</div>
              )}
            </div>
          </div>

          {/* CTA selecting an existing venue + optional local reminder for 'stay' */}
          {ctaTarget && ctaLabel && (
            <div className="tp-actions">
              <button
                type="button"
                className="qr-btn qr-btn-accent tp-cta"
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
                  title="Reminder local — nu rezervă locuri și recalculează la plecare"
                >
                  <Bell size={14} strokeWidth={2.2} />
                  {reminderEndMs !== null ? formatCountdownSec(reminderLeftSec) : 'Reminder'}
                </button>
              )}
            </div>
          )}

          {(reminderEndMs !== null || reminderDone) && (
            <div className="tp-remind-banner num">
              <span>
                {reminderEndMs !== null
                  ? `Reminder local: plecare spre ${activePlan.venue.shortName} în ${formatCountdownSec(reminderLeftSec)} (fără rezervare).`
                  : `Piesa s-a încheiat — verifică timpul recalculat live mai sus înainte să pleci.`}
              </span>
              <button
                type="button"
                className="qr-btn qr-btn-quiet"
                style={{ height: 24, padding: '0 8px', fontSize: 11.5 }}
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
      )}
    </section>
  );
}

export default TripPlanner;
