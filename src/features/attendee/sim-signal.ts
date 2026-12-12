import { useSyncExternalStore } from 'react';

/**
 * "Semnal slab" simulation (Setări): a festival field with a weak GPS and no data, on this phone only.
 * - GPS: about a third of fixes never arrive; the rest report 25–160 m accuracy and drift by up to
 *   most of that radius, so the walk card shows what the fan sees when the phone guesses.
 * - Network: the fan app acts offline from the moment it is turned on (cached waits, offline estimates).
 * Nothing is sent to the server about it; it is a demo of the honest offline / weak-GPS paths.
 */
const KEY = 'qr-sim-bad-signal';
const listeners = new Set<() => void>();

function read(): boolean {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

let on = read();
/** When the simulation was last turned on (ms), for the offline age. */
let sinceMs = on ? Date.now() : 0;

export function isSimBadSignal(): boolean {
  return on;
}

export function simBadSignalSinceMs(): number {
  return sinceMs;
}

export function setSimBadSignal(next: boolean): void {
  if (next === on) return;
  on = next;
  sinceMs = next ? Date.now() : 0;
  try {
    if (next) localStorage.setItem(KEY, '1');
    else localStorage.removeItem(KEY);
  } catch {
    // private mode: the toggle still works for this session
  }
  listeners.forEach((l) => l());
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useSimBadSignal(): boolean {
  return useSyncExternalStore(subscribe, isSimBadSignal, () => false);
}

export interface Fix {
  lat: number;
  lng: number;
  accuracyM: number;
}

const M_PER_DEG_LAT = 110_574;

/** A real fix as the weak-signal phone would report it; null when the fix never arrives. */
export function degradeFix(fix: Fix, rand: () => number = Math.random): Fix | null {
  if (!on) return fix;
  if (rand() < 0.35) return null;
  const accuracyM = Math.round(25 + rand() * 135);
  const driftM = accuracyM * 0.8 * rand();
  const a = rand() * 2 * Math.PI;
  const mPerDegLng = 111_320 * Math.cos((fix.lat * Math.PI) / 180);
  return {
    lat: fix.lat + (driftM * Math.sin(a)) / M_PER_DEG_LAT,
    lng: fix.lng + (driftM * Math.cos(a)) / mPerDegLng,
    accuracyM: Math.max(accuracyM, fix.accuracyM),
  };
}
