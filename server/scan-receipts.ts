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
      Number(row.redeemed_at_ms) === ev.redeemedAtMs &&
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

  /** Demo / Campaign reset: call next to RadarDb.resetCampaignData(). */
  reset(): void {
    this.radar.db.exec('DELETE FROM scan_receipts');
  }
}
