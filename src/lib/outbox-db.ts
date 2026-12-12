import type { FrictionCode, RadarWorldState } from '@/engine/types';

/** The server's Ed25519 public key arrives in every snapshot; until the first one, there is none. */
const NO_KEY = '';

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
  /** Set by recordScanAtomically / markOutboxResult. Absent on rows written before DB v2 (treat as pending unless synced). */
  status?: ScanSyncStatus;
  eventId?: string;
  reason?: string;
}

/** Terminal server verdicts for one queued scan event (HTTP 200 body `{status, reason?, eventId}`). */
export type OutboxResultStatus = 'accepted' | 'duplicate' | 'conflict' | 'rejected';
/** What the scanner shows per scan: pending until a terminal server verdict arrives. */
export type ScanSyncStatus = 'pending' | OutboxResultStatus;

/** A conflict/rejected scan kept for staff review; never shown as synced. */
export interface OutboxReviewItem extends OutboxAction {
  status: 'conflict' | 'rejected';
  reason?: string;
  resolvedAtMs: number;
}

const DB_NAME = 'queue_radar_offline_v1';
// v2: adds `outbox_review` (conflict/rejected scans). Existing stores and rows are kept as-is.
const DB_VERSION = 2;
const SCANNER_SEQ_KEY = 'scanner_seq';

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
      if (!db.objectStoreNames.contains('outbox_review')) {
        db.createObjectStore('outbox_review', { keyPath: 'id' });
      }
    };
    // Another tab still holds v1: let the upgrade fail loudly rather than hang the scan.
    req.onblocked = () => reject(new Error('IndexedDB upgrade blocked by another tab'));
    req.onsuccess = () => {
      const db = req.result;
      // Let a newer tab upgrade the schema instead of blocking it.
      db.onversionchange = () => db.close();
      resolve(db);
    };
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

// ── Atomic scan protocol (IMPLEMENTATION_PLAN "Offline behavior" → Scan protocol) ─────────────

/** Next scanner sequence number from the stored value; starts at 1, survives junk. */
export function nextScannerSeq(prev: unknown): number {
  return typeof prev === 'number' && Number.isInteger(prev) && prev >= 0 ? prev + 1 : 1;
}

/** Globally unique scan event ID; the random tail keeps it unique if local storage is wiped and the sequence restarts. */
export function makeScanEventId(scannerId: string, seq: number, rand: string = Math.random().toString(36).slice(2, 8)): string {
  return `scan-${scannerId || 'dev'}-${seq}-${rand}`;
}

/** What a terminal server verdict does to the outbox item and the local used mark. */
export function outboxTransition(status: OutboxResultStatus): { review: boolean; synced: boolean } {
  return status === 'accepted' || status === 'duplicate' ? { review: false, synced: true } : { review: true, synced: false };
}

/**
 * Classify a `/api/staff/redeem` reply. `retry` = keep pending (network, 429, 5xx, unparsable).
 * Accepts the new `{status, reason?}` shape and the legacy `{ok, duplicate?, error?}` shape.
 */
export function classifyRedeemResponse(httpStatus: number | null, body: unknown): OutboxResultStatus | 'retry' {
  if (httpStatus === null || httpStatus === 429 || httpStatus >= 500 || !body || typeof body !== 'object') return 'retry';
  const b = body as { status?: unknown; ok?: unknown; duplicate?: unknown; error?: unknown };
  if (b.status === 'accepted' || b.status === 'duplicate' || b.status === 'conflict' || b.status === 'rejected') return b.status;
  if (b.error === 'RATE_LIMITED') return 'retry';
  if (b.ok === true) return b.duplicate ? 'duplicate' : 'accepted';
  if (b.ok === false) return 'rejected';
  return httpStatus >= 400 ? 'rejected' : 'retry';
}

/** Scan display state for one local record. Legacy rows (no status) fall back to the synced flag. */
export function scanDisplayStatus(rec: Pick<LocalRedeemedRecord, 'status' | 'synced'>): ScanSyncStatus {
  return rec.status ?? (rec.synced ? 'accepted' : 'pending');
}

export class ScanAlreadyUsedError extends Error {
  constructor(public readonly existing: LocalRedeemedRecord | null) {
    super('ALREADY_USED_ON_DEVICE');
    this.name = 'ScanAlreadyUsedError';
  }
}

export interface AtomicScanInput {
  voucherId: string;
  venueId: string;
  discountPct: number;
  shortCode?: string;
  /** The signed Q1 token as scanned (null for a short-code entry, which has no token on the phone). */
  token: string | null;
  method: 'ed25519_qr' | 'short_code';
  observedAtMs: number;
  scannerId: string;
  timeAnchorId?: string | null;
}

export interface AtomicScanResult {
  eventId: string;
  scannerSeq: number;
  record: LocalRedeemedRecord;
  outbox: OutboxAction;
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction error'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

/**
 * Write the local used mark AND the sequential outbox record in ONE IndexedDB transaction.
 * Resolves only after the transaction commits. Rejects with ScanAlreadyUsedError when this
 * device already used the voucher, or with the storage error otherwise. No localStorage fallback:
 * if IndexedDB fails, the scan must not be confirmed.
 */
export async function recordScanAtomically(input: AtomicScanInput): Promise<AtomicScanResult> {
  const db = await openDb();
  const tx = db.transaction(['redeemed_vids', 'outbox', 'kv'], 'readwrite');
  const done = txDone(tx);
  const used = tx.objectStore('redeemed_vids');
  const outboxStore = tx.objectStore('outbox');
  const kv = tx.objectStore('kv');
  // Assigned inside IDB callbacks; the casts stop TS narrowing them to `null`.
  let existing = null as LocalRedeemedRecord | null;
  let result = null as AtomicScanResult | null;

  const usedReq = used.get(input.voucherId);
  usedReq.onsuccess = () => {
    existing = (usedReq.result as LocalRedeemedRecord | undefined) ?? null;
    if (existing) {
      tx.abort();
      return;
    }
    const seqReq = kv.get(SCANNER_SEQ_KEY);
    seqReq.onsuccess = () => {
      const scannerSeq = nextScannerSeq((seqReq.result as { value?: unknown } | undefined)?.value);
      const eventId = makeScanEventId(input.scannerId, scannerSeq);
      const record: LocalRedeemedRecord = {
        voucherId: input.voucherId,
        venueId: input.venueId,
        discountPct: input.discountPct,
        shortCode: input.shortCode,
        redeemedAtMs: input.observedAtMs,
        synced: false,
        status: 'pending',
        eventId,
      };
      const outbox: OutboxAction = {
        id: eventId,
        kind: 'staff_redeem',
        payload: {
          eventId,
          scannerId: input.scannerId,
          scannerSeq,
          qrPayload: input.token ?? undefined,
          voucherId: input.voucherId,
          shortCode: input.shortCode,
          venueId: input.venueId,
          method: input.method,
          redeemedAtMs: input.observedAtMs,
          observedAtMs: input.observedAtMs,
          timeAnchorId: input.timeAnchorId ?? null,
          offline: true,
        },
        clientTsMs: input.observedAtMs,
        attempts: 0,
      };
      // add(), not put(): a concurrent second scan of the same voucher fails the whole transaction.
      used.add(record);
      outboxStore.add(outbox);
      kv.put({ key: SCANNER_SEQ_KEY, value: scannerSeq, savedAtMs: Date.now() });
      result = { eventId, scannerSeq, record, outbox };
    };
  };

  try {
    await done;
  } catch (err) {
    if (existing || (err as DOMException | null)?.name === 'ConstraintError') {
      throw new ScanAlreadyUsedError(existing);
    }
    throw err;
  }
  if (!result) throw new Error('IndexedDB scan write did not complete');
  return result;
}

/**
 * Apply a terminal server verdict to a queued scan event.
 * accepted/duplicate: drop the outbox item, mark the local record synced.
 * conflict/rejected: move the item to `outbox_review` (kept), record stays unsynced with the status.
 * Idempotent: a missing outbox item only updates the local record.
 */
export async function markOutboxResult(id: string, status: OutboxResultStatus, reason?: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(['outbox', 'redeemed_vids', 'outbox_review'], 'readwrite');
  const done = txDone(tx);
  const outboxStore = tx.objectStore('outbox');
  const used = tx.objectStore('redeemed_vids');
  const review = tx.objectStore('outbox_review');
  const { review: toReview, synced } = outboxTransition(status);

  const itemReq = outboxStore.get(id);
  itemReq.onsuccess = () => {
    const item = itemReq.result as OutboxAction | undefined;
    if (item) {
      if (toReview) {
        const kept: OutboxReviewItem = { ...item, status: status as OutboxReviewItem['status'], reason, resolvedAtMs: Date.now() };
        review.put(kept);
      }
      outboxStore.delete(id);
    }
    const voucherId = String((item?.payload as { voucherId?: unknown } | undefined)?.voucherId ?? '');
    const applyTo = (rec: LocalRedeemedRecord | undefined) => {
      if (rec) used.put({ ...rec, synced, status, reason });
    };
    if (voucherId) {
      const r = used.get(voucherId);
      r.onsuccess = () => applyTo(r.result as LocalRedeemedRecord | undefined);
    } else {
      // Outbox item already gone: find the record by its event ID.
      const all = used.getAll();
      all.onsuccess = () => applyTo(((all.result as LocalRedeemedRecord[]) ?? []).find((x) => x.eventId === id));
    }
  };
  await done;
}

/** Scans the server answered with conflict/rejected; retained for staff review. */
export async function listOutboxReview(): Promise<OutboxReviewItem[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('outbox_review', 'readonly');
    const req = tx.objectStore('outbox_review').getAll();
    req.onsuccess = () =>
      resolve(((req.result as OutboxReviewItem[]) ?? []).sort((a, b) => b.resolvedAtMs - a.resolvedAtMs));
    req.onerror = () => reject(req.error);
  });
}

export type FrictionPayload = {
  venueId: string;
  code: FrictionCode;
  deviceId: string;
};
