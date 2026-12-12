import type { FrictionCode, RadarWorldState } from '@/engine/types';

/** The server's Ed25519 public key arrives in every snapshot; until the first one, there is none. */
const NO_KEY = '';

export interface OutboxAction {
  id: string;
  kind: 'checkin' | 'friction' | 'staff_redeem';
  payload: Record<string, unknown>;
  clientTsMs: number;
  attempts: number;
  /** Last retryable failure (network, 429, 5xx); the item stays queued. */
  lastError?: string;
}

/**
 * pending: saved on this phone, not yet accepted by the server.
 * synced: accepted. duplicate: the server already had this exact redemption (identical retry).
 * conflict: the server says the voucher was already used elsewhere / at another time.
 * rejected: the server refused it (bad signature, wrong venue, expired, unknown...).
 * review: the server honoured it but flagged it for reconciliation (OVER_CAP, OVER_BUDGET...).
 */
export type RedeemSyncStatus = 'pending' | 'synced' | 'duplicate' | 'conflict' | 'rejected' | 'review';

export interface LocalRedeemedRecord {
  voucherId: string;
  venueId: string;
  discountPct: number;
  shortCode?: string;
  /** Signed Q1 token kept as evidence for the server's re-verification. */
  qrPayload?: string;
  redeemedAtMs: number;
  synced: boolean;
  syncStatus?: RedeemSyncStatus;
  /** Server error code for rejected/conflict rows, or the review flag for review rows. */
  syncReason?: string;
  outboxId?: string;
}

/** Fired on window after any committed outbox write, so the client can refresh its pending count. */
export const OUTBOX_CHANGED_EVENT = 'qr:outbox-changed';
function notifyOutboxChanged() {
  try {
    window.dispatchEvent(new Event(OUTBOX_CHANGED_EVENT));
  } catch {
    // non-browser
  }
}

/** Resolves only when the transaction has committed (IndexedDB `complete`). */
function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

async function openDbOrNull(): Promise<IDBDatabase | null> {
  try {
    return await openDb();
  } catch {
    return null;
  }
}

function lsOutbox(): OutboxAction[] {
  return JSON.parse(localStorage.getItem('qr_outbox_fallback') || '[]') as OutboxAction[];
}
function lsRedeemed(): Record<string, LocalRedeemedRecord> {
  return JSON.parse(localStorage.getItem('qr_redeemed_vids') || '{}') as Record<string, LocalRedeemedRecord>;
}

function newOutboxItem(kind: OutboxAction['kind'], payload: Record<string, unknown>, clientTsMs = Date.now()): OutboxAction {
  return {
    id: `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind,
    payload,
    clientTsMs,
    attempts: 0,
  };
}

const DB_NAME = 'queue_radar_offline_v1';
const DB_VERSION = 1;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('outbox')) {
        db.createObjectStore('outbox', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('redeemed_vids')) {
        db.createObjectStore('redeemed_vids', { keyPath: 'voucherId' });
      }
      if (!db.objectStoreNames.contains('kv')) {
        db.createObjectStore('kv', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveCachedSnapshot(state: RadarWorldState): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put({ key: 'last_snapshot', value: state, savedAtMs: Date.now() });
    if (state.ed25519PublicKeyHex) {
      tx.objectStore('kv').put({ key: 'ed25519_pubkey', value: state.ed25519PublicKeyHex, savedAtMs: Date.now() });
    }
  } catch {
    try {
      localStorage.setItem('qr_last_snapshot', JSON.stringify(state));
      if (state.ed25519PublicKeyHex) localStorage.setItem('qr_ed25519_pubkey', state.ed25519PublicKeyHex);
    } catch {
      // ignore storage quota
    }
  }
}

export async function loadCachedSnapshot(): Promise<{
  state: RadarWorldState | null;
  savedAtMs: number | null;
}> {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction('kv', 'readonly');
      const req = tx.objectStore('kv').get('last_snapshot');
      req.onsuccess = () => {
        const row = req.result as { value: RadarWorldState; savedAtMs: number } | undefined;
        resolve(row ? { state: row.value, savedAtMs: row.savedAtMs } : { state: null, savedAtMs: null });
      };
      req.onerror = () => resolve({ state: null, savedAtMs: null });
    });
  } catch {
    try {
      const raw = localStorage.getItem('qr_last_snapshot');
      return raw ? { state: JSON.parse(raw) as RadarWorldState, savedAtMs: Date.now() } : { state: null, savedAtMs: null };
    } catch {
      return { state: null, savedAtMs: null };
    }
  }
}

export async function loadCachedPublicKeyHex(): Promise<string> {
  try {
    const db = await openDb();
    const res = await new Promise<string | null>((resolve) => {
      const tx = db.transaction('kv', 'readonly');
      const req = tx.objectStore('kv').get('ed25519_pubkey');
      req.onsuccess = () => resolve((req.result as { value?: string } | undefined)?.value ?? null);
      req.onerror = () => resolve(null);
    });
    return res || NO_KEY;
  } catch {
    return localStorage.getItem('qr_ed25519_pubkey') || NO_KEY;
  }
}

export async function enqueueOutboxAction(
  kind: OutboxAction['kind'],
  payload: Record<string, unknown>,
): Promise<OutboxAction> {
  const item = newOutboxItem(kind, payload);
  const db = await openDbOrNull();
  if (db) {
    const tx = db.transaction('outbox', 'readwrite');
    const done = txDone(tx);
    tx.objectStore('outbox').put(item);
    await done;
  } else {
    const list = lsOutbox();
    list.push(item);
    localStorage.setItem('qr_outbox_fallback', JSON.stringify(list));
  }
  notifyOutboxChanged();
  return item;
}

export async function listOutboxActions(): Promise<OutboxAction[]> {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction('outbox', 'readonly');
      const req = tx.objectStore('outbox').getAll();
      req.onsuccess = () => resolve((req.result as OutboxAction[]) ?? []);
      req.onerror = () => resolve([]);
    });
  } catch {
    return JSON.parse(localStorage.getItem('qr_outbox_fallback') || '[]') as OutboxAction[];
  }
}

export async function removeOutboxAction(id: string): Promise<void> {
  const db = await openDbOrNull();
  if (db) {
    const tx = db.transaction('outbox', 'readwrite');
    const done = txDone(tx);
    tx.objectStore('outbox').delete(id);
    await done;
  } else {
    localStorage.setItem('qr_outbox_fallback', JSON.stringify(lsOutbox().filter((x) => x.id !== id)));
  }
  notifyOutboxChanged();
}

/** Retryable failure: keep the item, count the attempt. */
export async function markOutboxAttempt(id: string, error: string): Promise<void> {
  const db = await openDbOrNull();
  if (db) {
    const tx = db.transaction('outbox', 'readwrite');
    const done = txDone(tx);
    const store = tx.objectStore('outbox');
    const req = store.get(id);
    req.onsuccess = () => {
      const it = req.result as OutboxAction | undefined;
      if (it) store.put({ ...it, attempts: (it.attempts ?? 0) + 1, lastError: error });
    };
    await done;
  } else {
    const list = lsOutbox().map((x) => (x.id === id ? { ...x, attempts: (x.attempts ?? 0) + 1, lastError: error } : x));
    localStorage.setItem('qr_outbox_fallback', JSON.stringify(list));
  }
}

export class AlreadyRedeemedLocallyError extends Error {
  constructor(public readonly existing: LocalRedeemedRecord | null) {
    super('ALREADY_REDEEMED_LOCALLY');
  }
}

/**
 * Atomic local redemption: the single-use mark (with signed evidence) and the outbox
 * event are written in ONE IndexedDB transaction and this resolves only after commit.
 * Throws AlreadyRedeemedLocallyError if the voucher is already in the ledger (the `add`
 * fails and the whole transaction aborts), or the storage error; never partially writes.
 */
export async function commitLocalRedemption(
  rec: Omit<LocalRedeemedRecord, 'synced' | 'syncStatus' | 'outboxId'>,
  payload: Record<string, unknown>,
): Promise<OutboxAction> {
  const item = newOutboxItem('staff_redeem', payload, rec.redeemedAtMs);
  const row: LocalRedeemedRecord = { ...rec, synced: false, syncStatus: 'pending', outboxId: item.id };
  const db = await openDbOrNull();
  if (db) {
    const tx = db.transaction(['redeemed_vids', 'outbox'], 'readwrite');
    const done = txDone(tx);
    const add = tx.objectStore('redeemed_vids').add(row);
    tx.objectStore('outbox').put(item);
    try {
      await done;
    } catch (err) {
      if (add.error?.name === 'ConstraintError') {
        throw new AlreadyRedeemedLocallyError(await checkLocalRedeemed(rec.voucherId).catch(() => null));
      }
      throw err;
    }
  } else {
    // localStorage fallback: both keys or neither.
    const map = lsRedeemed();
    if (map[rec.voucherId]) throw new AlreadyRedeemedLocallyError(map[rec.voucherId]);
    const prevMap = localStorage.getItem('qr_redeemed_vids');
    map[rec.voucherId] = row;
    localStorage.setItem('qr_redeemed_vids', JSON.stringify(map));
    try {
      const list = lsOutbox();
      list.push(item);
      localStorage.setItem('qr_outbox_fallback', JSON.stringify(list));
    } catch (err) {
      if (prevMap === null) localStorage.removeItem('qr_redeemed_vids');
      else localStorage.setItem('qr_redeemed_vids', prevMap);
      throw err;
    }
  }
  notifyOutboxChanged();
  return item;
}

/**
 * Final server outcome for a staff_redeem outbox item: removes the item and records the
 * outcome on the ledger row in one transaction. Rejected/conflict rows stay visible.
 */
export async function settleStaffRedemption(
  outboxId: string,
  voucherId: string | undefined,
  status: Exclude<RedeemSyncStatus, 'pending'>,
  reason?: string,
): Promise<void> {
  const ok = status === 'synced' || status === 'duplicate';
  const patch = (r: LocalRedeemedRecord): LocalRedeemedRecord => ({
    ...r,
    synced: ok,
    syncStatus: status,
    syncReason: ok ? undefined : reason,
  });
  const db = await openDbOrNull();
  if (db) {
    const tx = db.transaction(['redeemed_vids', 'outbox'], 'readwrite');
    const done = txDone(tx);
    tx.objectStore('outbox').delete(outboxId);
    if (voucherId) {
      const store = tx.objectStore('redeemed_vids');
      const req = store.get(voucherId);
      req.onsuccess = () => {
        const r = req.result as LocalRedeemedRecord | undefined;
        if (r) store.put(patch(r));
      };
    }
    await done;
  } else {
    if (voucherId) {
      const map = lsRedeemed();
      if (map[voucherId]) {
        map[voucherId] = patch(map[voucherId]);
        localStorage.setItem('qr_redeemed_vids', JSON.stringify(map));
      }
    }
    localStorage.setItem('qr_outbox_fallback', JSON.stringify(lsOutbox().filter((x) => x.id !== outboxId)));
  }
  notifyOutboxChanged();
}

/** Local IndexedDB single-use replay ledger for /staff Airplane Mode verification */
export async function checkLocalRedeemed(voucherId: string): Promise<LocalRedeemedRecord | null> {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction('redeemed_vids', 'readonly');
      const req = tx.objectStore('redeemed_vids').get(voucherId);
      req.onsuccess = () => resolve((req.result as LocalRedeemedRecord | undefined) ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    const map = JSON.parse(localStorage.getItem('qr_redeemed_vids') || '{}') as Record<
      string,
      LocalRedeemedRecord
    >;
    return map[voucherId] ?? null;
  }
}

export async function recordLocalRedeemed(rec: LocalRedeemedRecord): Promise<void> {
  const db = await openDbOrNull();
  if (db) {
    const tx = db.transaction('redeemed_vids', 'readwrite');
    const done = txDone(tx);
    tx.objectStore('redeemed_vids').put(rec);
    await done;
  } else {
    const map = lsRedeemed();
    map[rec.voucherId] = rec;
    localStorage.setItem('qr_redeemed_vids', JSON.stringify(map));
  }
}

export async function listLocalRedeemed(): Promise<LocalRedeemedRecord[]> {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction('redeemed_vids', 'readonly');
      const req = tx.objectStore('redeemed_vids').getAll();
      req.onsuccess = () =>
        resolve(((req.result as LocalRedeemedRecord[]) ?? []).sort((a, b) => b.redeemedAtMs - a.redeemedAtMs));
      req.onerror = () => resolve([]);
    });
  } catch {
    const map = JSON.parse(localStorage.getItem('qr_redeemed_vids') || '{}') as Record<
      string,
      LocalRedeemedRecord
    >;
    return Object.values(map).sort((a, b) => b.redeemedAtMs - a.redeemedAtMs);
  }
}

export async function markLocalRedeemedSynced(voucherId: string): Promise<void> {
  const existing = await checkLocalRedeemed(voucherId);
  if (existing) {
    await recordLocalRedeemed({ ...existing, synced: true, syncStatus: 'synced', syncReason: undefined });
  }
}

export type FrictionPayload = {
  venueId: string;
  code: FrictionCode;
  deviceId: string;
};
