import type { FrictionCode, RadarWorldState } from '@/engine/types';

/** The server's Ed25519 public key arrives in every snapshot; until the first one, there is none. */
const NO_KEY = '';

export interface OutboxAction {
  id: string;
  kind: 'checkin' | 'friction' | 'staff_redeem';
  payload: Record<string, unknown>;
  clientTsMs: number;
  attempts: number;
  /** Last retryable failure (network, 429, 5xx, 401/403 while re-login); the item stays queued. */
  lastError?: string;
}

/**
 * Terminal server verdicts for one queued scan event.
 * accepted: honoured. duplicate: the server already had this exact redemption (identical retry).
 * review: honoured but flagged for reconciliation (OVER_CAP, OVER_BUDGET...), never a clean sync.
 * conflict: the voucher was already used elsewhere / at another time. rejected: refused outright.
 */
export type OutboxResultStatus = 'accepted' | 'duplicate' | 'review' | 'conflict' | 'rejected';
/** What the scanner shows per scan: pending until a terminal server verdict arrives. */
export type ScanSyncStatus = 'pending' | OutboxResultStatus;

export interface LocalRedeemedRecord {
  voucherId: string;
  venueId: string;
  discountPct: number;
  shortCode?: string;
  /** Signed Q1 token kept as evidence for the server's re-verification. */
  qrPayload?: string;
  redeemedAtMs: number;
  /** Delivered and honoured by the server (accepted/duplicate/review). Display uses `status`. */
  synced: boolean;
  /** Absent on legacy rows: treat as pending unless synced. */
  status?: ScanSyncStatus;
  /** Server error code for rejected/conflict rows, or the review flag for review rows. */
  reason?: string;
  /** Scan event ID (= outbox item id) for scans recorded by recordScanAtomically. */
  eventId?: string;
  /** Legacy rows written before the merged scan protocol; read-only. */
  syncStatus?: 'pending' | 'synced' | 'duplicate' | 'conflict' | 'rejected' | 'review';
  syncReason?: string;
  outboxId?: string;
}

/** A conflict/rejected/review scan kept for staff review; never shown as a clean sync. */
export interface OutboxReviewItem extends OutboxAction {
  status: 'conflict' | 'rejected' | 'review';
  reason?: string;
  resolvedAtMs: number;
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

const DB_NAME = 'queue_radar_offline_v1';
// v2: adds `outbox_review` (conflict/rejected scans). Existing stores and rows are kept as-is.
const DB_VERSION = 2;
const SCANNER_SEQ_KEY = 'scanner_seq';

// One cached connection (#82): reopening per call made every scan wait for a fresh open.
let dbPromise: Promise<IDBDatabase> | null = null;
function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = openDbFresh().catch((e) => {
      dbPromise = null;
      throw e;
    });
  }
  return dbPromise;
}

function openDbFresh(): Promise<IDBDatabase> {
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
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

/** The same cached, versioned connection for pass-cache (#79): no unversioned second open. */
export const openOfflineDb = (): Promise<IDBDatabase> => openDb();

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
/**
 * Items queued in the localStorage fallback while IndexedDB failed for a moment: listed next to
 * the IndexedDB ones once it works again, and dropped from there when they settle.
 */
function lsOutboxSafe(): OutboxAction[] {
  try {
    return lsOutbox();
  } catch {
    return [];
  }
}
function updateLsOutbox(fn: (list: OutboxAction[]) => OutboxAction[]): void {
  try {
    const list = lsOutbox();
    if (!list.length) return;
    const next = fn(list);
    if (next.length) localStorage.setItem('qr_outbox_fallback', JSON.stringify(next));
    else localStorage.removeItem('qr_outbox_fallback');
  } catch {
    /* storage blocked or unreadable */
  }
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
      // no saved time on this fallback: never pretend a stale copy is fresh
      const raw = localStorage.getItem('qr_last_snapshot');
      return raw ? { state: JSON.parse(raw) as RadarWorldState, savedAtMs: null } : { state: null, savedAtMs: null };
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

/** Check-ins and friction pulses (no liability). Staff scans go through recordScanAtomically. */
export async function enqueueOutboxAction(
  kind: Exclude<OutboxAction['kind'], 'staff_redeem'>,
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
      req.onsuccess = () => {
        const fromDb = (req.result as OutboxAction[]) ?? [];
        const ids = new Set(fromDb.map((x) => x.id));
        resolve([...fromDb, ...lsOutboxSafe().filter((x) => !ids.has(x.id))]);
      };
      req.onerror = () => resolve(lsOutboxSafe());
    });
  } catch {
    return lsOutboxSafe();
  }
}

export async function removeOutboxAction(id: string): Promise<void> {
  const db = await openDbOrNull();
  if (db) {
    const tx = db.transaction('outbox', 'readwrite');
    const done = txDone(tx);
    tx.objectStore('outbox').delete(id);
    await done;
    updateLsOutbox((list) => list.filter((x) => x.id !== id));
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
    updateLsOutbox((list) => list.map((x) => (x.id === id ? { ...x, attempts: (x.attempts ?? 0) + 1, lastError: error } : x)));
  } else {
    const list = lsOutbox().map((x) => (x.id === id ? { ...x, attempts: (x.attempts ?? 0) + 1, lastError: error } : x));
    localStorage.setItem('qr_outbox_fallback', JSON.stringify(list));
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
    return lsRedeemed()[voucherId] ?? null;
  }
}

/** Records a redemption the server already confirmed online (short-code path); not a pending scan. */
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
    return Object.values(lsRedeemed()).sort((a, b) => b.redeemedAtMs - a.redeemedAtMs);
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
  if (status === 'accepted' || status === 'duplicate') return { review: false, synced: true };
  // review: delivered and honoured, but kept for staff reconciliation.
  return { review: true, synced: status === 'review' };
}

/** Server errors that may succeed on a later attempt; everything else is final. */
const RETRYABLE_ERRORS = new Set(['RATE_LIMITED', 'INTERNAL', 'UNAVAILABLE', 'BUSY', 'STORE_UNAVAILABLE']);

/**
 * Classify a `/api/staff/redeem` reply. `retry` = keep pending (network, 401/403 while
 * re-login, 408, 429, 5xx, unparsable, retryable error codes).
 * Accepts `{status, reason?}`, the server's `{ok, outcome?, review?, duplicate?, error?}` shape and legacy `{ok, duplicate?}`.
 */
export function classifyRedeemResponse(httpStatus: number | null, body: unknown): OutboxResultStatus | 'retry' {
  if (
    httpStatus === null ||
    httpStatus === 401 ||
    httpStatus === 403 ||
    httpStatus === 408 ||
    httpStatus === 429 ||
    httpStatus >= 500 ||
    !body ||
    typeof body !== 'object'
  ) {
    return 'retry';
  }
  const b = body as { status?: unknown; outcome?: unknown; ok?: unknown; duplicate?: unknown; error?: unknown; review?: unknown };
  if (b.status === 'accepted' || b.status === 'duplicate' || b.status === 'review' || b.status === 'conflict' || b.status === 'rejected') {
    return b.status;
  }
  if (b.outcome === 'retry' || RETRYABLE_ERRORS.has(String(b.error))) return 'retry';
  if (b.ok === true) {
    if (b.duplicate || b.outcome === 'duplicate') return 'duplicate';
    if (b.review || b.outcome === 'review') return 'review';
    return 'accepted';
  }
  if (b.ok === false) return 'rejected';
  return httpStatus >= 400 ? 'rejected' : 'retry';
}

const LEGACY_STATUS: Record<NonNullable<LocalRedeemedRecord['syncStatus']>, ScanSyncStatus> = {
  pending: 'pending',
  synced: 'accepted',
  duplicate: 'duplicate',
  conflict: 'conflict',
  rejected: 'rejected',
  review: 'review',
};

/** Scan display state for one local record. Legacy rows (no status) fall back to the synced flag. */
export function scanDisplayStatus(
  rec: Pick<LocalRedeemedRecord, 'status' | 'synced'> & Partial<Pick<LocalRedeemedRecord, 'syncStatus'>>,
): ScanSyncStatus {
  return rec.status ?? (rec.syncStatus ? LEGACY_STATUS[rec.syncStatus] : undefined) ?? (rec.synced ? 'accepted' : 'pending');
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

/**
 * Write the local used mark (with signed evidence) AND the sequential outbox record in ONE
 * IndexedDB transaction. Resolves only after the transaction commits. Rejects with
 * ScanAlreadyUsedError when this device already used the voucher, or with the storage error
 * otherwise. No localStorage fallback: if IndexedDB fails, the scan must not be confirmed.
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
        qrPayload: input.token ?? undefined,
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
  notifyOutboxChanged();
  return result;
}

/**
 * Apply a terminal server verdict to a queued scan event, in one transaction.
 * accepted/duplicate: drop the outbox item, mark the local record synced.
 * review/conflict/rejected: move the item to `outbox_review` (kept); the record keeps the status and reason.
 * Idempotent: a missing outbox item only updates the local record.
 */
export async function markOutboxResult(id: string, status: OutboxResultStatus, reason?: string): Promise<void> {
  const { review: toReview, synced } = outboxTransition(status);
  const patch = (rec: LocalRedeemedRecord): LocalRedeemedRecord => ({ ...rec, synced, status, reason });
  const matches = (rec: LocalRedeemedRecord) => rec.eventId === id || rec.outboxId === id;
  const db = await openDbOrNull();
  if (!db) {
    // Legacy rows queued in the localStorage fallback before the atomic protocol.
    const list = lsOutbox();
    const item = list.find((x) => x.id === id);
    const voucherId = String((item?.payload as { voucherId?: unknown } | undefined)?.voucherId ?? '');
    const map = lsRedeemed();
    const key = voucherId && map[voucherId] ? voucherId : Object.keys(map).find((k) => matches(map[k]));
    if (key) {
      map[key] = patch(map[key]);
      localStorage.setItem('qr_redeemed_vids', JSON.stringify(map));
    }
    localStorage.setItem('qr_outbox_fallback', JSON.stringify(list.filter((x) => x.id !== id)));
    notifyOutboxChanged();
    return;
  }
  const tx = db.transaction(['outbox', 'redeemed_vids', 'outbox_review'], 'readwrite');
  const done = txDone(tx);
  const outboxStore = tx.objectStore('outbox');
  const used = tx.objectStore('redeemed_vids');
  const review = tx.objectStore('outbox_review');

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
      if (rec) used.put(patch(rec));
    };
    if (voucherId) {
      const r = used.get(voucherId);
      r.onsuccess = () => applyTo(r.result as LocalRedeemedRecord | undefined);
    } else {
      // Outbox item already gone: find the record by its event ID.
      const all = used.getAll();
      all.onsuccess = () => applyTo(((all.result as LocalRedeemedRecord[]) ?? []).find(matches));
    }
  };
  await done;
  updateLsOutbox((list) => list.filter((x) => x.id !== id));
  notifyOutboxChanged();
}

/** Scans the server answered with review/conflict/rejected; retained for staff review. */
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
