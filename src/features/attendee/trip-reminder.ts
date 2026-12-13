import { useEffect, useRef } from 'react';

/**
 * The trip planner's «tell me when to leave» timer lives in the planner, which unmounts when
 * the fan collapses it or switches tab. This app-level watcher fires the same reminder while
 * the planner is not on screen; a «fired» marker keeps it from buzzing twice.
 */
export const TRIP_REMINDER_KEY = 'qr_trip_reminder_end';
const FIRED_KEY = 'qr_trip_reminder_fired';
const CHANGE_EVENT = 'qr-trip-reminder-change';

let plannerMounted = 0;

/** The planner calls this while it is mounted: it runs its own countdown then. */
export function usePlannerOwnsReminder(): void {
  useEffect(() => {
    plannerMounted++;
    return () => {
      plannerMounted--;
    };
  }, []);
}

/** The planner set or cleared the reminder: re-arm the app-level watcher. */
export function notifyTripReminderChanged(): void {
  try {
    window.dispatchEvent(new Event(CHANGE_EVENT));
  } catch {
    /* no window (tests) */
  }
}

export function tripReminderFired(endMs: number): boolean {
  try {
    return localStorage.getItem(FIRED_KEY) === String(endMs);
  } catch {
    return false;
  }
}

function markFired(endMs: number): void {
  try {
    localStorage.setItem(FIRED_KEY, String(endMs));
  } catch {
    /* storage blocked */
  }
}

function readEnd(): number | null {
  try {
    const v = Number(localStorage.getItem(TRIP_REMINDER_KEY));
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

/** Buzz once, the same pattern the planner uses. */
export function buzzTripReminder(): void {
  try {
    navigator.vibrate?.([160, 90, 160]);
  } catch {
    /* no vibration support */
  }
}

/**
 * Fires `onFire` when the reminder ends while no planner is mounted. Mount once, app-wide.
 */
export function useTripReminderWatch(onFire: () => void): void {
  const fireRef = useRef(onFire);
  fireRef.current = onFire;
  useEffect(() => {
    let timer: number | undefined;
    const arm = () => {
      window.clearTimeout(timer);
      const end = readEnd();
      if (end === null || tripReminderFired(end)) return;
      // setTimeout caps near 24.8 days; a song is minutes, so no overflow
      timer = window.setTimeout(() => {
        if (readEnd() !== end || tripReminderFired(end)) return;
        if (plannerMounted > 0) return; // the planner on screen shows and buzzes it itself
        markFired(end);
        buzzTripReminder();
        fireRef.current();
      }, Math.max(0, end - Date.now()));
    };
    arm();
    window.addEventListener(CHANGE_EVENT, arm);
    // a phone asleep past the end: timers are late, so check again when the page is shown
    document.addEventListener('visibilitychange', arm);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener(CHANGE_EVENT, arm);
      document.removeEventListener('visibilitychange', arm);
    };
  }, []);
}

/** The planner fired it on screen: remember, so the watcher doesn't repeat it. */
export function markTripReminderFired(endMs: number): void {
  markFired(endMs);
}
