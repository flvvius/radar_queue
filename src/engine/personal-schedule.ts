/**
 * Client-local personal timetable ("Programul meu") helpers for TripPlanner.
 *
 * Pure scheduling logic (no React, no network/API calls) plus safe localStorage
 * helpers so favorite stage sets persist only on this phone.
 */

import {
  STAGE_SET_SLOTS,
  minutesBetweenClocks,
  parseClockMinutes,
  type StageSetSlot,
  type TripPlannerPrefs,
} from './trip-planner.js';

export const PERSONAL_SCHEDULE_STORAGE_KEY = 'qr_personal_schedule_v1';

export interface PersonalScheduleState {
  /** Selected StageSetSlot IDs (subset of STAGE_SET_SLOTS). */
  favoriteSlotIds: string[];
  /**
   * When true (and at least one favorite is selected), TripPlanner follows
   * the nearest upcoming favorite automatically as `simClockLabel` changes.
   * When false, the fan is in manual mode while keeping saved favorites.
   */
  followSchedule: boolean;
}

export const DEFAULT_PERSONAL_SCHEDULE: PersonalScheduleState = {
  favoriteSlotIds: [],
  followSchedule: false,
};

export interface NextFavoriteMatch {
  slot: StageSetSlot;
  /** Positive minutes until the slot starts, or null when no clock is available. */
  minutesUntil: number | null;
}

export interface SlotClockStatus {
  status: 'upcoming' | 'passed' | 'unknown';
  minutesUntil: number | null;
}

/**
 * Festival-night ordering key for fallback sorting when no live/offline clock is available.
 * Treats early-morning hours (00:00–11:59) as occurring after 23:59 on the same festival night.
 */
function festivalNightOrderKey(clock: string): number {
  const mins = parseClockMinutes(clock);
  if (mins === null) return Number.POSITIVE_INFINITY;
  return mins < 12 * 60 ? mins + 1440 : mins;
}

/** Validates untrusted persisted personal schedule data from localStorage. */
export function sanitizePersonalSchedule(
  raw: unknown,
  slots: readonly StageSetSlot[] = STAGE_SET_SLOTS,
): PersonalScheduleState {
  if (!raw || typeof raw !== 'object') {
    return { favoriteSlotIds: [], followSchedule: false };
  }
  const obj = raw as Record<string, unknown>;
  const validIds = new Set(slots.map((s) => s.id));
  const seen = new Set<string>();
  const favoriteSlotIds: string[] = [];

  if (Array.isArray(obj.favoriteSlotIds)) {
    for (const item of obj.favoriteSlotIds) {
      if (typeof item === 'string' && validIds.has(item) && !seen.has(item)) {
        seen.add(item);
        favoriteSlotIds.push(item);
      }
    }
  }

  const followSchedule = favoriteSlotIds.length > 0 && obj.followSchedule === true;
  return { favoriteSlotIds, followSchedule };
}

/** Reads the personal schedule stored on this device only. */
export function readPersonalSchedule(
  slots: readonly StageSetSlot[] = STAGE_SET_SLOTS,
): PersonalScheduleState {
  try {
    if (typeof globalThis === 'undefined' || !('localStorage' in globalThis)) {
      return { ...DEFAULT_PERSONAL_SCHEDULE, favoriteSlotIds: [] };
    }
    const raw = globalThis.localStorage.getItem(PERSONAL_SCHEDULE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PERSONAL_SCHEDULE, favoriteSlotIds: [] };
    return sanitizePersonalSchedule(JSON.parse(raw), slots);
  } catch {
    return { ...DEFAULT_PERSONAL_SCHEDULE, favoriteSlotIds: [] };
  }
}

/** Persists the personal schedule on this device only (never sent to any API). */
export function writePersonalSchedule(
  state: PersonalScheduleState,
  slots: readonly StageSetSlot[] = STAGE_SET_SLOTS,
): void {
  try {
    if (typeof globalThis === 'undefined' || !('localStorage' in globalThis)) return;
    const clean = sanitizePersonalSchedule(state, slots);
    globalThis.localStorage.setItem(PERSONAL_SCHEDULE_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // Ignore private-mode / quota storage failures.
  }
}

/**
 * Toggles a slot in the fan's favorites.
 * Adding a slot enables automatic following; removing the last slot turns it off.
 */
export function toggleFavoriteSlot(
  state: PersonalScheduleState,
  slotId: string,
  slots: readonly StageSetSlot[] = STAGE_SET_SLOTS,
): PersonalScheduleState {
  const validIds = new Set(slots.map((s) => s.id));
  if (!validIds.has(slotId)) return sanitizePersonalSchedule(state, slots);

  const exists = state.favoriteSlotIds.includes(slotId);
  const nextIds = exists
    ? state.favoriteSlotIds.filter((id) => id !== slotId)
    : [...state.favoriteSlotIds, slotId];

  const followSchedule = nextIds.length === 0 ? false : exists ? state.followSchedule : true;
  return sanitizePersonalSchedule({ favoriteSlotIds: nextIds, followSchedule }, slots);
}

/**
 * Computes whether a single slot is upcoming or passed relative to `simClockLabel`,
 * handling midnight rollover across a ±12 h festival window.
 */
export function getScheduleSlotStatus(
  slot: StageSetSlot,
  simClockLabel: string | null,
): SlotClockStatus {
  if (!simClockLabel) return { status: 'unknown', minutesUntil: null };
  const diff = minutesBetweenClocks(simClockLabel, slot.clock);
  if (diff === null) return { status: 'unknown', minutesUntil: null };
  return {
    status: diff > 0 ? 'upcoming' : 'passed',
    minutesUntil: diff,
  };
}

/**
 * Picks the nearest upcoming favorite slot for `simClockLabel` (live or offline),
 * handling midnight wraparound (e.g. 23:50 -> 00:15 is +25 min; 00:05 -> 23:30 is -35 min).
 *
 * - Slots with `diff <= 0` are treated as started/passed so the planner advances to the next favorite.
 * - Returns `null` when no favorites are selected or all selected favorites have passed.
 * - When `simClockLabel` is null/invalid, returns the earliest favorite in festival-night order
 *   with `minutesUntil: null`.
 */
export function findNextFavoriteSlot(
  favoriteSlotIds: readonly string[],
  simClockLabel: string | null,
  slots: readonly StageSetSlot[] = STAGE_SET_SLOTS,
): NextFavoriteMatch | null {
  if (favoriteSlotIds.length === 0) return null;
  const favSet = new Set(favoriteSlotIds);
  const favorites = slots.filter((s) => favSet.has(s.id));
  if (favorites.length === 0) return null;

  const hasValidClock = parseClockMinutes(simClockLabel) !== null;
  if (!hasValidClock || !simClockLabel) {
    let earliest = favorites[0];
    let earliestKey = festivalNightOrderKey(earliest.clock);
    for (let i = 1; i < favorites.length; i += 1) {
      const key = festivalNightOrderKey(favorites[i].clock);
      if (key < earliestKey) {
        earliest = favorites[i];
        earliestKey = key;
      }
    }
    return { slot: earliest, minutesUntil: null };
  }

  let bestSlot: StageSetSlot | null = null;
  let bestDiff = Number.POSITIVE_INFINITY;

  for (const slot of favorites) {
    const diff = minutesBetweenClocks(simClockLabel, slot.clock);
    if (diff !== null && diff > 0 && diff < bestDiff) {
      bestSlot = slot;
      bestDiff = diff;
    }
  }

  if (!bestSlot) return null;
  return { slot: bestSlot, minutesUntil: bestDiff };
}

/**
 * Builds the minimal TripPlannerPrefs patch needed to follow `nextFavorite`,
 * or returns `null` when `prefs` already matches (preventing redundant state updates / effect loops).
 */
export function buildSchedulePrefsPatch(
  prefs: Pick<TripPlannerPrefs, 'nextStageId' | 'deadlineMode' | 'deadlineClock'>,
  nextFavorite: NextFavoriteMatch | null,
): Partial<TripPlannerPrefs> | null {
  if (!nextFavorite) return null;
  const { slot } = nextFavorite;
  if (
    prefs.nextStageId === slot.stageId &&
    prefs.deadlineMode === 'clock' &&
    prefs.deadlineClock === slot.clock
  ) {
    return null;
  }
  return {
    nextStageId: slot.stageId,
    deadlineMode: 'clock',
    deadlineClock: slot.clock,
  };
}
