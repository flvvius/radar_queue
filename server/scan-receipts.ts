/**
 * Scan receipts: exact evidence for the first accepted Redemption of each Voucher.
 *
 * The store's dedupe only knows "this Voucher is already redeemed". A receipt adds
 * WHO redeemed it (the authenticated session principal, hashed, never the claimed
 * scannerId) and WHICH offline scan event (eventId + scannerSeq + scan time + venue).
 * A later scan of the same Voucher is then classified as:
 *
 *  - duplicate: same principal replaying the same scan event (offline retry), nothing changed
 *  - conflict:  a different principal or a different scan event used it first
 *  - legacy:    no exact evidence on one side (pre-receipt data or an old client): the
 *               caller falls back to the old behaviour
 *
 * Nothing read here is ever returned to clients: no principal hashes, event IDs or
 * scanner IDs of other devices. Record it in the SAME transaction as insertRedemption.
 */
import { createHash } from 'node:crypto';
import type { RadarDb } from './sqlite.js';

export type ScanReceiptVerdict = 'duplicate' | 'conflict' | 'legacy';
export type ScanConflictResolution = 'keep_original' | 'void_duplicate';

export interface ScanConflictItem {
  id: string;
  voucherId: string;
  shortCode: string;
  venueId: string;
  originalScannerId: string;
  originalScannedAtMs: number;
  conflictingScannerId: string;
  conflictingScannedAtMs: number;
  eventId: string;
  status: 'pending_review' | 'resolved';
  resolution: ScanConflictResolution | null;
  resolvedAtMs: number | null;
}

export interface ScanReceiptInput {
  /** Authenticated session principal (g.fanId). Never the body's scannerId. */
  principal: string;
  /** Resolved server-side from the signed QR / short code, never from the body. */
  voucherId: string;
  venueId: string;
  /** Client scan event; absent on legacy clients */
  eventId?: unknown;
  scannerSeq?: unknown;
  /** The scan time exactly as the client sent it (before any server clamping) */
  redeemedAtMs?: unknown;
}

interface Evidence {
  voucherId: string;
  principalHash: string;
  eventId: string;
  scannerSeq: number;
  redeemedAtMs: number;
  venueId: string;
}

const EVENT_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/**
 * The caller passes the scan time after moving it onto the server clock with each request's
 * own `sentAtMs`, so a retry of the same event lands a few ms to seconds apart (network delay).
 * The event itself (principal + eventId + scannerSeq + venue) is what identifies it.
 */
const RETRY_TIME_SLACK_MS = 2 * 60_000;

function hashPrincipal(principal: string): string {
  return createHash('sha256').update(`scan-receipt\u0000${principal}`).digest('hex');
}

/** Exact evidence, or null when the request can't prove which scan event it is. */
function evidenceOf(i: ScanReceiptInput): Evidence | null {
  if (!i.principal || !i.voucherId || !i.venueId) return null;
  if (typeof i.eventId !== 'string' || !EVENT_ID.test(i.eventId)) return null;
  if (typeof i.scannerSeq !== 'number' || !Number.isSafeInteger(i.scannerSeq) || i.scannerSeq < 0) return null;
  if (typeof i.redeemedAtMs !== 'number' || !Number.isFinite(i.redeemedAtMs)) return null;
  return {
    voucherId: i.voucherId.toLowerCase(),
    principalHash: hashPrincipal(i.principal),
    eventId: i.eventId,
    scannerSeq: i.scannerSeq,
    redeemedAtMs: Math.round(i.redeemedAtMs),
    venueId: i.venueId,
  };
}

export class ScanReceipts {
  constructor(private readonly radar: RadarDb) {
    radar.db.exec(`
      CREATE TABLE IF NOT EXISTS scan_receipts (
        voucher_id TEXT PRIMARY KEY,
        principal_hash TEXT NOT NULL,
        event_id TEXT NOT NULL,
        scanner_seq INTEGER NOT NULL,
        redeemed_at_ms INTEGER NOT NULL,
        venue_id TEXT NOT NULL,
        recorded_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS scan_conflicts (
        id TEXT PRIMARY KEY,
        voucher_id TEXT NOT NULL,
        short_code TEXT NOT NULL,
        venue_id TEXT NOT NULL,
        original_scanner_id TEXT NOT NULL,
        original_scanned_at_ms INTEGER NOT NULL,
        conflicting_scanner_id TEXT NOT NULL,
        conflicting_scanned_at_ms INTEGER NOT NULL,
        event_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending_review',
        resolution TEXT,
        resolved_at_ms INTEGER,
        created_at_ms INTEGER NOT NULL
      );
    `);
  }

  /**
   * Classify a scan of a Voucher the store already considers redeemed.
   * Call it in the store's dedupe branch, before returning `duplicate`.
   */
  classify(input: ScanReceiptInput): ScanReceiptVerdict {
    const ev = evidenceOf(input);
    if (!ev) return 'legacy';
    const row = this.radar.db
      .prepare('SELECT principal_hash, event_id, scanner_seq, redeemed_at_ms, venue_id FROM scan_receipts WHERE voucher_id = ?')
      .get(ev.voucherId) as
      | { principal_hash: string; event_id: string; scanner_seq: number; redeemed_at_ms: number; venue_id: string }
      | undefined;
    if (!row) return 'legacy'; // redeemed before receipts existed, or by an old client
    const same =
      row.principal_hash === ev.principalHash &&
      row.event_id === ev.eventId &&
      Number(row.scanner_seq) === ev.scannerSeq &&
      Math.abs(Number(row.redeemed_at_ms) - ev.redeemedAtMs) <= RETRY_TIME_SLACK_MS &&
      row.venue_id === ev.venueId;
    return same ? 'duplicate' : 'conflict';
  }

  /**
   * Record the first accepted Redemption. Call INSIDE the store's redemption
   * `db.transaction(...)` so the receipt commits or rolls back with it.
   * Returns false (and writes nothing) for a legacy request without exact evidence.
   */
  record(input: ScanReceiptInput, nowMs: number): boolean {
    const ev = evidenceOf(input);
    if (!ev) return false;
    // Replace: the store only gets here for a Voucher it doesn't consider redeemed,
    // so any existing row is stale (e.g. surviving a partial reset).
    this.radar.db
      .prepare(
        `INSERT INTO scan_receipts (voucher_id, principal_hash, event_id, scanner_seq, redeemed_at_ms, venue_id, recorded_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(voucher_id) DO UPDATE SET principal_hash = excluded.principal_hash, event_id = excluded.event_id,
           scanner_seq = excluded.scanner_seq, redeemed_at_ms = excluded.redeemed_at_ms, venue_id = excluded.venue_id,
           recorded_at_ms = excluded.recorded_at_ms`,
      )
      .run(ev.voucherId, ev.principalHash, ev.eventId, ev.scannerSeq, ev.redeemedAtMs, ev.venueId, nowMs);
    return true;
  }

  /** Record a detected conflict across scanners for ops review before payout. */
  recordConflict(
    input: ScanReceiptInput & { shortCode: string },
    nowMs: number,
  ): ScanConflictItem | null {
    const ev = evidenceOf(input);
    if (!ev) return null;
    const orig = this.radar.db
      .prepare('SELECT principal_hash, redeemed_at_ms FROM scan_receipts WHERE voucher_id = ?')
      .get(ev.voucherId) as { principal_hash: string; redeemed_at_ms: number } | undefined;
    // hash of the full ids: event ids share a long scanner prefix, so a slice would collide
    const id = `cf-${ev.voucherId.slice(0, 8)}-${createHash('sha256').update(`${ev.voucherId}\u001f${ev.eventId}`).digest('hex').slice(0, 16)}`;
    const originalScannerId = orig ? `sc-${orig.principal_hash.slice(0, 8)}` : 'sc-unknown';
    const originalScannedAtMs = orig ? Number(orig.redeemed_at_ms) : nowMs;
    const conflictingScannerId = `sc-${ev.principalHash.slice(0, 8)}`;
    this.radar.db
      .prepare(
        `INSERT OR IGNORE INTO scan_conflicts
         (id, voucher_id, short_code, venue_id, original_scanner_id, original_scanned_at_ms,
          conflicting_scanner_id, conflicting_scanned_at_ms, event_id, status, resolution, resolved_at_ms, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_review', NULL, NULL, ?)`,
      )
      .run(
        id,
        ev.voucherId,
        input.shortCode || ev.voucherId.slice(0, 6).toUpperCase(),
        ev.venueId,
        originalScannerId,
        originalScannedAtMs,
        conflictingScannerId,
        ev.redeemedAtMs,
        ev.eventId,
        nowMs,
      );
    return {
      id,
      voucherId: ev.voucherId,
      shortCode: input.shortCode || ev.voucherId.slice(0, 6).toUpperCase(),
      venueId: ev.venueId,
      originalScannerId,
      originalScannedAtMs,
      conflictingScannerId,
      conflictingScannedAtMs: ev.redeemedAtMs,
      eventId: ev.eventId,
      status: 'pending_review',
      resolution: null,
      resolvedAtMs: null,
    };
  }

  /** List recorded scanner conflicts for ops review (redacted scanner tags only). */
  listConflicts(): ScanConflictItem[] {
    const rows = this.radar.db
      .prepare(
        `SELECT id, voucher_id, short_code, venue_id, original_scanner_id, original_scanned_at_ms,
                conflicting_scanner_id, conflicting_scanned_at_ms, event_id, status, resolution, resolved_at_ms
         FROM scan_conflicts ORDER BY created_at_ms DESC LIMIT 100`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      voucherId: String(r.voucher_id),
      shortCode: String(r.short_code),
      venueId: String(r.venue_id),
      originalScannerId: String(r.original_scanner_id),
      originalScannedAtMs: Number(r.original_scanned_at_ms),
      conflictingScannerId: String(r.conflicting_scanner_id),
      conflictingScannedAtMs: Number(r.conflicting_scanned_at_ms),
      eventId: String(r.event_id),
      status: r.status === 'resolved' ? 'resolved' : 'pending_review',
      resolution:
        r.resolution === 'keep_original' || r.resolution === 'void_duplicate' ? r.resolution : null,
      resolvedAtMs: r.resolved_at_ms == null ? null : Number(r.resolved_at_ms),
    }));
  }

  /** Mark a conflict reviewed/resolved by an operator; a decision already taken (another tab) is never overwritten. */
  resolveConflict(id: string, resolution: ScanConflictResolution, nowMs: number): boolean {
    const info = this.radar.db
      .prepare(`UPDATE scan_conflicts SET status = 'resolved', resolution = ?, resolved_at_ms = ? WHERE id = ? AND status = 'pending_review'`)
      .run(resolution, nowMs, id);
    return Number(info.changes) > 0;
  }

  /** Demo / Campaign reset: call next to RadarDb.resetCampaignData(). */
  reset(): void {
    this.radar.db.exec('DELETE FROM scan_receipts; DELETE FROM scan_conflicts');
  }
}
