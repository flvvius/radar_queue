import React, { useEffect, useMemo, useState } from 'react';
import { Bell, Clock, MapPin, Music, Navigation } from 'lucide-react';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import {
  DEFAULT_SONG_DURATION_MIN,
  STAGE_SET_SLOTS,
  addMinutesToClock,
  displayMinutes,
  minutesBetweenClocks,
  type TripOption,
  type TripPlannerPrefs,
  type VenueTripPlan,
} from '@/engine/trip-planner';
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

      {/* Controls: zone, next stage, deadline countdown, safety buffer, song assumption */}
      <div className="tp-controls">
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
              onChange={(e) =>
                onUpdatePrefs({
                  nextStageId: e.target.value,
                  ...(prefs.deadlineMode === 'clock'
                    ? { deadlineMode: 'minutes', deadlineMin: nextSetInMin, deadlineClock: null }
                    : {}),
                })
              }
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
                onClick={() =>
                  onUpdatePrefs({
                    deadlineMode: 'minutes',
                    deadlineMin: m,
                    deadlineClock: null,
                  })
                }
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
                onClick={() =>
                  onUpdatePrefs({
                    nextStageId: slot.stageId,
                    deadlineMode: 'clock',
                    deadlineClock: slot.clock,
                  })
                }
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
