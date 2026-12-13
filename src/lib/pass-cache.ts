/**
 * Identity-scoped offline cache (IndexedDB `queue_radar_offline_v1` / kv, same DB as outbox-db).
 *
 *  - `scoped_snapshot`: the last server view, tagged with the session that received it
 *    (fan ID + ops/staff/demo grants). It is restored only for that exact session, so a
 *    staff or operator view never paints for a plain fan after logout (and vice versa).
 *  - `passes:<fanId>`: the fan's own active signed passes, kept apart from the snapshot so a
 *    cold offline open still shows them when the snapshot was trimmed or is stale. Replaced
 *    whenever an authoritative server view for that fan arrives (so reset/redeemed/expired
 *    passes drop out); entries held by another device ID are never stored or returned.
 */
import type { IssuedVoucher, RadarWorldState } from '@/engine/types';
import { openOfflineDb } from './outbox-db';
import { effectiveExpiresAtSec } from '@/engine/arrival-pause';

const SNAPSHOT_KEY = 'scoped_snapshot';
const LEGACY_SNAPSHOT_KEY = 'last_snapshot';
const LS_SNAPSHOT_KEY = 'qr_scoped_snapshot';
const passesKey = (fanId: string) => `passes:${fanId}`;

interface SessionViewLike {
  fanId?: string;
  ops?: boolean;
  venues?: string[];
  demo?: boolean;
}

/** Fired on window when session-client stores a new session view (same tab; other tabs get `storage`). */
export const SESSION_VIEW_EVENT = 'qr:session-view';

/** Fan ID + grants this browser's cookie was last bound to (written by session-client before any reload). */
export function currentSessionOwner(fallbackDeviceId: string): { fanId: string; ownerKey: string; bound: boolean } {
  let view: SessionViewLike | null = null;
  try {
    const raw = localStorage.getItem('qr_session_view');
    view = raw ? (JSON.parse(raw) as SessionViewLike) : null;
  } catch {
    view = null;
  }
  if (!view || typeof view.fanId !== 'string' || !view.fanId) {
    return { fanId: fallbackDeviceId, ownerKey: `${fallbackDeviceId}|unbound`, bound: false };
  }
  const venues = Array.isArray(view.venues) ? [...view.venues].sort().join(',') : '';
  return {
    fanId: view.fanId,
    ownerKey: `${view.fanId}|o${view.ops ? 1 : 0}|d${view.demo ? 1 : 0}|s${venues}`,
    bound: true,
  };
}

/** Own, still-usable passes: held by this fan ID, claimed (not redeemed), not expired. */
export function activeOwnPasses(vouchers: IssuedVoucher[] | undefined, fanId: string, nowMs = Date.now()): IssuedVoucher[] {
  if (!fanId || !Array.isArray(vouchers)) return [];
  return vouchers.filter(
    // the paused deadline, as the pass tab shows it: a pass waited at the counter is not dropped early
    (v) => v && v.claimedByDeviceId === fanId && v.status === 'claimed' && !!v.qrPayload && effectiveExpiresAtSec(v, nowMs) * 1000 > nowMs,
  );
}

// The same versioned, shared connection outbox-db uses (#79): no unversioned second open.
const db = openOfflineDb;

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

async function getKv<T>(key: string): Promise<T | undefined> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const req = d.transaction('kv', 'readonly').objectStore('kv').get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

// Snapshots arrive about once a second; each full write holds the `kv` store that a staff scan
// (recordScanAtomically) also needs. Write at most every few seconds, always the newest view (#82).
const SNAPSHOT_MIN_GAP_MS = 5_000;
let snapPending: { ownerKey: string; state: RadarWorldState } | null = null;
let snapTimer: ReturnType<typeof setTimeout> | null = null;
let snapLastAt = 0;
let snapLastOwner: string | null = null;
let snapWaiters: Array<() => void> = [];

/** Save the view this session received (coalesced); drops the legacy unscoped copy. Also keeps the verifier key. */
export function saveScopedSnapshot(ownerKey: string, state: RadarWorldState): Promise<void> {
  // A new identity writes at once so a stale view never outlives a session switch.
  const ownerChanged = (snapPending?.ownerKey ?? snapLastOwner) !== ownerKey;
  snapPending = { ownerKey, state };
  const p = new Promise<void>((resolve) => snapWaiters.push(resolve));
  if (ownerChanged && snapTimer) {
    clearTimeout(snapTimer);
    snapTimer = null;
  }
  if (!snapTimer) {
    const wait = ownerChanged ? 0 : Math.max(0, snapLastAt + SNAPSHOT_MIN_GAP_MS - Date.now());
    snapTimer = setTimeout(() => void flushScopedSnapshot(), wait);
  }
  return p;
}

async function flushScopedSnapshot(): Promise<void> {
  snapTimer = null;
  const next = snapPending;
  const waiters = snapWaiters;
  snapPending = null;
  snapWaiters = [];
  snapLastAt = Date.now();
  if (next) snapLastOwner = next.ownerKey;
  if (next) await writeScopedSnapshot(next.ownerKey, next.state);
  waiters.forEach((w) => w());
}

async function writeScopedSnapshot(ownerKey: string, state: RadarWorldState): Promise<void> {
  const savedAtMs = Date.now();
  try {
    const d = await db();
    const tx = d.transaction('kv', 'readwrite');
    const kv = tx.objectStore('kv');
    kv.put({ key: SNAPSHOT_KEY, owner: ownerKey, value: state, savedAtMs });
    kv.delete(LEGACY_SNAPSHOT_KEY);
    if (state.ed25519PublicKeyHex) kv.put({ key: 'ed25519_pubkey', value: state.ed25519PublicKeyHex, savedAtMs });
    await done(tx);
    // The localStorage copy exists only while it is the newest one (see loadScopedSnapshot).
    dropLs(LS_SNAPSHOT_KEY);
  } catch {
    try {
      localStorage.removeItem('qr_last_snapshot');
      localStorage.setItem(LS_SNAPSHOT_KEY, JSON.stringify({ owner: ownerKey, value: state, savedAtMs }));
      if (state.ed25519PublicKeyHex) localStorage.setItem('qr_ed25519_pubkey', state.ed25519PublicKeyHex);
    } catch {
      // quota / private mode
    }
  }
}

function readLs<T>(key: string): T | undefined {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : undefined;
  } catch {
    return undefined;
  }
}

function dropLs(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // private mode
  }
}

/** The cached view, only if it was received by this exact session (fan + grants). */
export async function loadScopedSnapshot(ownerKey: string): Promise<{ state: RadarWorldState | null; savedAtMs: number | null }> {
  type Row = { owner?: string; value?: RadarWorldState; savedAtMs?: number };
  // A save that could not reach IndexedDB lands in localStorage: keep whichever copy is newer.
  const ls = readLs<Row>(LS_SNAPSHOT_KEY);
  let idb: Row | undefined;
  try {
    idb = await getKv<Row>(SNAPSHOT_KEY);
  } catch {
    idb = undefined;
  }
  const row = ls && (!idb || (ls.savedAtMs ?? 0) >= (idb.savedAtMs ?? 0)) ? ls : idb;
  if (!row || row.owner !== ownerKey || !row.value) return { state: null, savedAtMs: null };
  return { state: row.value, savedAtMs: row.savedAtMs ?? null };
}

/** Replace this fan's stored passes with the authoritative set (empty clears them, e.g. after a reset). */
export async function replaceFanPasses(fanId: string, passes: IssuedVoucher[]): Promise<void> {
  if (!fanId) return;
  const own = activeOwnPasses(passes, fanId);
  try {
    const d = await db();
    const tx = d.transaction('kv', 'readwrite');
    if (own.length) tx.objectStore('kv').put({ key: passesKey(fanId), fanId, value: own, savedAtMs: Date.now() });
    else tx.objectStore('kv').delete(passesKey(fanId));
    await done(tx);
    dropLs(`qr_${passesKey(fanId)}`);
  } catch {
    try {
      if (own.length) localStorage.setItem(`qr_${passesKey(fanId)}`, JSON.stringify(own));
      else localStorage.removeItem(`qr_${passesKey(fanId)}`);
    } catch {
      // ignore
    }
  }
}

/** This fan's stored passes that are still active now; never another device's. */
export async function loadFanPasses(fanId: string): Promise<IssuedVoucher[]> {
  if (!fanId) return [];
  // As with the snapshot: a localStorage copy is the newer one when present.
  const fromLs = readLs<IssuedVoucher[]>(`qr_${passesKey(fanId)}`);
  let list: IssuedVoucher[] = Array.isArray(fromLs) ? fromLs : [];
  if (!Array.isArray(fromLs)) {
    try {
      const row = await getKv<{ fanId?: string; value?: IssuedVoucher[] }>(passesKey(fanId));
      if (row && row.fanId === fanId && Array.isArray(row.value)) list = row.value;
    } catch {
      list = [];
    }
  }
  return activeOwnPasses(list, fanId);
}
