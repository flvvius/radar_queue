/**
 * Festival operating day: from the configured opening to closing in the festival
 * time zone, even across midnight. An 18:00–06:00 day keyed "2026-07-10" runs
 * 10 Jul 18:00 → 11 Jul 06:00 local, so a 23:40 decision and its 00:15 result
 * share one day. Start inclusive, end exclusive. DST-safe (offset read at the target).
 */

export interface FestivalDayConfig {
  /** IANA zone, e.g. Europe/Bucharest */
  timeZone: string;
  /** Local opening, "HH:MM" */
  opening: string;
  /** Local closing, "HH:MM"; at or before opening means the day ends after midnight */
  closing: string;
}

export interface FestivalDayWindow {
  /** YYYY-MM-DD of the opening's local date */
  day: string;
  startMs: number;
  endMs: number;
}

export type FestivalDayState = 'ended' | 'in-progress' | 'upcoming';

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function minutesOf(hhmm: string): number {
  const m = HHMM.exec(hhmm);
  if (!m) throw new Error(`BAD_TIME ${hhmm}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function partsIn(ms: number, timeZone: string) {
  let fmt = fmtCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    fmtCache.set(timeZone, fmt);
  }
  const p: Record<string, number> = {};
  for (const part of fmt.formatToParts(new Date(ms))) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return { y: p.year, m: p.month, d: p.day, h: p.hour, mi: p.minute, s: p.second };
}

/** Epoch ms of a local wall time in `timeZone` (day may overflow, Date.UTC normalises it) */
export function zonedToMs(y: number, m: number, d: number, minuteOfDay: number, timeZone: string): number {
  const wall = Date.UTC(y, m - 1, d, 0, minuteOfDay, 0);
  const offsetAt = (ms: number) => {
    const q = partsIn(ms, timeZone);
    return Date.UTC(q.y, q.m - 1, q.d, q.h, q.mi, q.s) - Math.floor(ms / 1000) * 1000;
  };
  let t = wall - offsetAt(wall);
  t = wall - offsetAt(t);
  return t;
}

function dayKey(y: number, m: number, d: number): string {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toISOString().slice(0, 10);
}

export function isValidConfig(c: FestivalDayConfig): boolean {
  if (!HHMM.test(c.opening) || !HHMM.test(c.closing)) return false;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: c.timeZone });
    return true;
  } catch {
    return false;
  }
}

/** A real calendar day as YYYY-MM-DD: «2026-02-30» or «2026-13-45» are not (Date would roll them over). */
export function isFestivalDayKey(day: string): boolean {
  if (!DAY.test(day)) return false;
  const [y, m, d] = day.split('-').map(Number);
  return dayKey(y, m, d) === day;
}

/** The window of operating day `day` (YYYY-MM-DD) */
export function festivalDayWindow(day: string, c: FestivalDayConfig): FestivalDayWindow {
  if (!isFestivalDayKey(day)) throw new Error(`BAD_DAY ${day}`);
  const [y, m, d] = day.split('-').map(Number);
  const open = minutesOf(c.opening);
  const close = minutesOf(c.closing);
  const startMs = zonedToMs(y, m, d, open, c.timeZone);
  const endMs = zonedToMs(y, m, d + (close <= open ? 1 : 0), close, c.timeZone);
  return { day: dayKey(y, m, d), startMs, endMs };
}

/** Operating day an instant belongs to, or null outside operating hours */
export function festivalDayOf(ms: number, c: FestivalDayConfig): string | null {
  const p = partsIn(ms, c.timeZone);
  for (const back of [0, 1]) {
    const w = festivalDayWindow(dayKey(p.y, p.m, p.d - back), c);
    if (ms >= w.startMs && ms < w.endMs) return w.day;
  }
  return null;
}

/** The day in progress at `nowMs`, else the most recent one that opened */
export function currentFestivalDay(nowMs: number, c: FestivalDayConfig): string {
  const inside = festivalDayOf(nowMs, c);
  if (inside) return inside;
  const p = partsIn(nowMs, c.timeZone);
  for (const back of [0, 1]) {
    const w = festivalDayWindow(dayKey(p.y, p.m, p.d - back), c);
    if (w.startMs <= nowMs) return w.day;
  }
  return dayKey(p.y, p.m, p.d - 1);
}

export function festivalDayState(w: FestivalDayWindow, nowMs: number): FestivalDayState {
  if (nowMs >= w.endMs) return 'ended';
  if (nowMs >= w.startMs) return 'in-progress';
  return 'upcoming';
}

/** Server config: FESTIVAL_TZ, FESTIVAL_OPENING, FESTIVAL_CLOSING; bad values fall back to the defaults */
export const DEFAULT_FESTIVAL_DAY: FestivalDayConfig = { timeZone: 'Europe/Bucharest', opening: '12:00', closing: '06:00' };

export function festivalDayConfigFromEnv(env: Record<string, string | undefined>): FestivalDayConfig {
  const c: FestivalDayConfig = {
    timeZone: env.FESTIVAL_TZ || DEFAULT_FESTIVAL_DAY.timeZone,
    opening: env.FESTIVAL_OPENING || DEFAULT_FESTIVAL_DAY.opening,
    closing: env.FESTIVAL_CLOSING || DEFAULT_FESTIVAL_DAY.closing,
  };
  return isValidConfig(c) ? c : DEFAULT_FESTIVAL_DAY;
}
