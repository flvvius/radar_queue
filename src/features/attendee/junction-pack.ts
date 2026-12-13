/**
 * Offline landmark pack (#53): the junction images live in their own Cache Storage bucket, downloaded
 * only when the fan taps it (never precached for everyone), and read straight from that cache so the
 * cards show them with zero network requests in a dead zone. Without the pack: text cues only.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { manifestUrls, type ConditionChoice, type LandmarkManifest } from './junction-landmarks';

export const PACK_CACHE = 'junction-landmarks-v1';
export const MANIFEST_URL = '/landmarks/manifest.json';
/** The whole pack must stay under this (iOS Safari keeps small caches more reliably). */
export const PACK_BUDGET_BYTES = 2 * 1024 * 1024;

export type PackStatus = 'checking' | 'missing' | 'downloading' | 'ready' | 'error' | 'unsupported';

export interface PackState {
  status: PackStatus;
  done: number;
  total: number;
  bytes: number;
  manifest: LandmarkManifest | null;
}

let state: PackState = { status: 'checking', done: 0, total: 0, bytes: 0, manifest: null };
const listeners = new Set<() => void>();
const set = (next: Partial<PackState>) => {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

const hasCaches = () => typeof caches !== 'undefined';

/** Every file in the manifest is in the cache: ready offline. */
export async function verifyPack(): Promise<PackStatus> {
  if (!hasCaches()) {
    set({ status: 'unsupported' });
    return 'unsupported';
  }
  try {
    const cache = await caches.open(PACK_CACHE);
    const res = await cache.match(MANIFEST_URL);
    if (!res) {
      set({ status: 'missing', manifest: null, done: 0, total: 0, bytes: 0 });
      return 'missing';
    }
    const manifest = (await res.json()) as LandmarkManifest;
    const urls = manifestUrls(manifest);
    let done = 0;
    let bytes = 0;
    for (const u of urls) {
      const r = await cache.match(u);
      if (!r) continue;
      done++;
      bytes += (await r.clone().blob()).size;
    }
    const status: PackStatus = done === urls.length ? 'ready' : 'missing';
    set({ status, manifest: status === 'ready' ? manifest : null, done, total: urls.length, bytes });
    return status;
  } catch {
    set({ status: 'error' });
    return 'error';
  }
}

/** Fetch the manifest and every image into the pack cache, with progress. Online only. */
export async function downloadPack(fetcher: typeof fetch = fetch): Promise<PackStatus> {
  if (!hasCaches()) {
    set({ status: 'unsupported' });
    return 'unsupported';
  }
  if (state.status === 'downloading') return state.status;
  set({ status: 'downloading', done: 0, total: 0, bytes: 0 });
  try {
    const mres = await fetcher(MANIFEST_URL, { cache: 'no-cache' });
    if (!mres.ok) throw new Error(`manifest ${mres.status}`);
    const manifest = (await mres.clone().json()) as LandmarkManifest;
    const urls = manifestUrls(manifest);
    const cache = await caches.open(PACK_CACHE);
    let bytes = 0;
    set({ total: urls.length });
    for (let i = 0; i < urls.length; i++) {
      const r = await fetcher(urls[i], { cache: 'no-cache' });
      if (!r.ok) throw new Error(`${urls[i]} ${r.status}`);
      bytes += (await r.clone().blob()).size;
      if (bytes > PACK_BUDGET_BYTES) throw new Error('pack over budget');
      await cache.put(urls[i], r);
      set({ done: i + 1, bytes });
    }
    // The manifest goes in last: its presence means the set is complete.
    await cache.put(MANIFEST_URL, mres);
    set({ status: 'ready', manifest });
    return 'ready';
  } catch {
    await caches.delete(PACK_CACHE).catch(() => undefined);
    set({ status: 'error', manifest: null });
    return 'error';
  }
}

export async function clearPack(): Promise<void> {
  if (hasCaches()) await caches.delete(PACK_CACHE).catch(() => undefined);
  set({ status: hasCaches() ? 'missing' : 'unsupported', done: 0, total: 0, bytes: 0, manifest: null });
}

let verified = false;
export function useLandmarkPack(): PackState {
  useEffect(() => {
    if (verified) return;
    verified = true;
    void verifyPack();
  }, []);
  return useSyncExternalStore(subscribe, () => state, () => state);
}

/** One image read from the pack cache as a blob URL; null when the pack doesn't have it (no network). */
export function useCachedImage(url: string | null): string | null {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    setSrc(null);
    if (!url || !hasCaches()) return;
    let live = true;
    let made: string | null = null;
    void caches
      .open(PACK_CACHE)
      .then((c) => c.match(url))
      .then((r) => (r ? r.blob() : null))
      .then((b) => {
        if (!b || !live) return;
        made = URL.createObjectURL(b);
        setSrc(made);
      })
      .catch(() => undefined);
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [url]);
  return src;
}

/* ------------------------------------------------- light override (Setări, demos) */

const COND_KEY = 'qr-landmark-light';
const condListeners = new Set<() => void>();
function readChoice(): ConditionChoice {
  try {
    const v = localStorage.getItem(COND_KEY);
    return v === 'day' || v === 'dusk' || v === 'night' ? v : 'auto';
  } catch {
    return 'auto';
  }
}
let choice: ConditionChoice = typeof localStorage === 'undefined' ? 'auto' : readChoice();

export function setLandmarkLight(next: ConditionChoice): void {
  choice = next;
  try {
    if (next === 'auto') localStorage.removeItem(COND_KEY);
    else localStorage.setItem(COND_KEY, next);
  } catch {
    // private mode: works for this session
  }
  condListeners.forEach((l) => l());
}

export function useLandmarkLight(): ConditionChoice {
  return useSyncExternalStore(
    (l) => {
      condListeners.add(l);
      return () => condListeners.delete(l);
    },
    () => choice,
    () => 'auto' as ConditionChoice,
  );
}
