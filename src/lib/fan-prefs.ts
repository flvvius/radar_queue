/**
 * Fan display preferences (#24): language and distance units for the attendee app.
 *
 * One shared store, persisted in localStorage and restored on launch. Missing or
 * invalid saved values fall back to Romanian + metric. Display only: routing,
 * estimates, server data and host messages stay in metres and their own words.
 * The Setări tab (#25) wires to `useFanPrefs()` / `setFanLocale` / `setDistanceUnit`.
 */
import { useSyncExternalStore } from 'react';
import { countRo } from './ro-plural';

export type FanLocale = 'ro' | 'en';
export type DistanceUnit = 'metric' | 'imperial';
export interface FanPrefs {
  locale: FanLocale;
  units: DistanceUnit;
}

export const FAN_LOCALES: readonly FanLocale[] = ['ro', 'en'];
export const DISTANCE_UNITS: readonly DistanceUnit[] = ['metric', 'imperial'];
export const DEFAULT_FAN_PREFS: FanPrefs = { locale: 'ro', units: 'metric' };

/** Same key the chat used for its own switch, so an earlier choice carries over. */
export const LOCALE_KEY = 'qr_chat_locale';
export const UNITS_KEY = 'qr_distance_units';

export const METERS_PER_MILE = 1609.344;
const FEET_PER_METER = 3.28084;

export function parseLocale(v: unknown): FanLocale {
  return v === 'en' || v === 'ro' ? v : DEFAULT_FAN_PREFS.locale;
}
export function parseUnits(v: unknown): DistanceUnit {
  return v === 'imperial' || v === 'metric' ? v : DEFAULT_FAN_PREFS.units;
}

function read(key: string): string | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(key);
  } catch {
    return null; // private mode or blocked storage
  }
}
function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // not persisted; the choice still holds for this session
  }
}

export function loadFanPrefs(): FanPrefs {
  return { locale: parseLocale(read(LOCALE_KEY)), units: parseUnits(read(UNITS_KEY)) };
}

let current: FanPrefs = loadFanPrefs();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function getFanPrefs(): FanPrefs {
  return current;
}
export function setFanLocale(locale: FanLocale): void {
  const next = parseLocale(locale);
  write(LOCALE_KEY, next);
  if (next === current.locale) return;
  current = { ...current, locale: next };
  emit();
}
export function setDistanceUnit(units: DistanceUnit): void {
  const next = parseUnits(units);
  write(UNITS_KEY, next);
  if (next === current.units) return;
  current = { ...current, units: next };
  emit();
}
export function subscribeFanPrefs(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Another tab changed a preference: follow it.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== LOCALE_KEY && e.key !== UNITS_KEY && e.key !== null) return;
    const next = loadFanPrefs();
    if (next.locale === current.locale && next.units === current.units) return;
    current = next;
    emit();
  });
}

function decimal(n: number, digits: number, locale: FanLocale): string {
  const r = Number(n.toFixed(digits));
  const s = Number.isInteger(r) ? String(r) : r.toFixed(digits).replace(/0+$/, '');
  return locale === 'ro' ? s.replace('.', ',') : s;
}

/**
 * A walking distance for display. Metric: "40 m", "1,2 km". Imperial: feet under
 * 0.1 mi (so a short walk never reads "0 mi"), then miles with one decimal
 * ("0.3 mi", "1 mi" for 1,609.344 m). Zero stays zero.
 */
export function formatDistance(meters: number, units: DistanceUnit, locale: FanLocale = 'ro'): string {
  const m = Number.isFinite(meters) ? Math.max(0, meters) : 0;
  if (units === 'imperial') {
    const mi = m / METERS_PER_MILE;
    if (mi >= 0.1) return `${decimal(mi, mi >= 10 ? 0 : 1, locale)} mi`;
    const ft = m * FEET_PER_METER;
    if (ft === 0) return '0 ft';
    return `${Math.max(10, Math.round(ft / 10) * 10)} ft`;
  }
  // 999.6 m rounds to 1000: say «1 km», not «1000 m».
  if (Math.round(m) >= 1000) return `${decimal(m / 1000, 1, locale)} km`;
  return `${Math.round(m)} m`;
}

/** English count + noun: "1 place", "3 places". */
export function countEn(n: number, one: string, many: string): string {
  return `${n} ${Math.abs(n) === 1 ? one : many}`;
}

export interface FanText extends FanPrefs {
  /** Pick the text for the current language; Romanian when no English text exists. */
  L: (ro: string, en?: string) => string;
  /** Count with the right plural for the language ("20 de locuri" / "20 places"). */
  count: (n: number, ro: [one: string, many: string], en: [one: string, many: string]) => string;
  /** Distance in the chosen unit. */
  dist: (meters: number) => string;
}

export function fanText(p: FanPrefs): FanText {
  const en = p.locale === 'en';
  return {
    ...p,
    L: (ro, enText) => (en && enText ? enText : ro),
    count: (n, ro, e) => (en ? countEn(n, e[0], e[1]) : countRo(n, ro[0], ro[1])),
    dist: (m) => formatDistance(m, p.units, p.locale),
  };
}

const cache = new WeakMap<FanPrefs, FanText>();

/** Current preferences plus text helpers; re-renders on every change. */
export function useFanPrefs(): FanText {
  const p = useSyncExternalStore(subscribeFanPrefs, getFanPrefs, getFanPrefs);
  let t = cache.get(p);
  if (!t) {
    t = fanText(p);
    cache.set(p, t);
  }
  return t;
}
