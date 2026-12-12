// Staff manual pause duration (issue #44): one rule for the Staff pad, the server and Ops.
// The deadline is a reminder only: a bar never reopens on its own when it passes.

/** A staff "Pauză" with the length staff picked; present only while the bar is `paused_manual`. */
export interface ManualPause {
  startedAtMs: number;
  untilMs: number;
  /** Whole pause length from its start, in minutes (the value staff chose). */
  durationMin: number;
}

export const PAUSE_DEFAULT_MIN = 10;
export const PAUSE_MIN_MIN = 1;
export const PAUSE_MAX_MIN = 60;
export const PAUSE_QUICK_MIN = [5, 10, 15] as const;

/** Whole minutes in [1, 60]. */
export function isValidPauseMin(x: unknown): x is number {
  return typeof x === 'number' && Number.isInteger(x) && x >= PAUSE_MIN_MIN && x <= PAUSE_MAX_MIN;
}

/**
 * The pause after a staff choice of `minutes`. Changing an active pause keeps its start and
 * moves the end (extend or shorten); a new pause starts now.
 */
export function choosePause(current: ManualPause | null | undefined, minutes: number, nowMs: number): ManualPause {
  const startedAtMs = current?.startedAtMs ?? nowMs;
  return { startedAtMs, untilMs: startedAtMs + minutes * 60_000, durationMin: minutes };
}

export function pauseLeftMs(p: ManualPause | null | undefined, nowMs: number): number {
  return p ? Math.max(0, p.untilMs - nowMs) : 0;
}
