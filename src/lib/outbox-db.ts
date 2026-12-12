import type { FrictionCode, RadarWorldState } from '@/engine/types';
import { DEMO_ED25519_PUBLIC_KEY_HEX } from '@/engine/crypto-voucher';

export interface OutboxAction {
  id: string;
  kind: 'checkin' | 'friction' | 'staff_redeem';
  payload: Record<string, unknown>;
  clientTsMs: number;
  attempts: number;
}

export interface LocalRedeemedRecord {
  voucherId: string;
  venueId: string;
  discountPct: number;
  shortCode?: string;
  redeemedAtMs: number;
  synced: boolean;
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
    tx.objectStore('kv').put({
      key: 'ed25519_pubkey',
      value: state.ed25519PublicKeyHex || DEMO_ED25519_PUBLIC_KEY_HEX,
      savedAtMs: Date.now(),
    });
  } catch {
    try {
      localStorage.setItem('qr_last_snapshot', JSON.stringify(state));
      localStorage.setItem(
        'qr_ed25519_pubkey',
        state.ed25519PublicKeyHex || DEMO_ED25519_PUBLIC_KEY_HEX,
      );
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
    return res || DEMO_ED25519_PUBLIC_KEY_HEX;
  } catch {
    return localStorage.getItem('qr_ed25519_pubkey') || DEMO_ED25519_PUBLIC_KEY_HEX;
  }
}

export async function enqueueOutboxAction(
  kind: OutboxAction['kind'],
  payload: Record<string, unknown>,
): Promise<OutboxAction> {
  const item: OutboxAction = {
    id: `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind,
    payload,
    clientTsMs: Date.now(),
    attempts: 0,
  };
  try {
    const db = await openDb();
    const tx = db.transaction('outbox', 'readwrite');
    tx.objectStore('outbox').put(item);
  } catch {
    const list = JSON.parse(localStorage.getItem('qr_outbox_fallback') || '[]') as OutboxAction[];
    list.push(item);
    localStorage.setItem('qr_outbox_fallback', JSON.stringify(list));
  }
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
  try {
    const db = await openDb();
    const tx = db.transaction('outbox', 'readwrite');
    tx.objectStore('outbox').delete(id);
  } catch {
    const list = JSON.parse(localStorage.getItem('qr_outbox_fallback') || '[]') as OutboxAction[];
    localStorage.setItem('qr_outbox_fallback', JSON.stringify(list.filter((x) => x.id !== id)));
  }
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
  try {
    const db = await openDb();
    const tx = db.transaction('redeemed_vids', 'readwrite');
    tx.objectStore('redeemed_vids').put(rec);
  } catch {
    const map = JSON.parse(localStorage.getItem('qr_redeemed_vids') || '{}') as Record<
      string,
      LocalRedeemedRecord
    >;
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
    await recordLocalRedeemed({ ...existing, synced: true });
  }
}

export type FrictionPayload = {
  venueId: string;
  code: FrictionCode;
  deviceId: string;
};
