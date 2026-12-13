import { describe, expect, it, vi } from 'vitest';
import { deliverOutboxItem } from '../src/lib/scanner-sync';
import {
  classifyRedeemResponse,
  makeScanEventId,
  nextScannerSeq,
  outboxTransition,
  recordScanAtomically,
  scanDisplayStatus,
} from '../src/lib/outbox-db';

// fake-indexeddb is not installed, so the IndexedDB paths are covered by their pure parts
// plus the "storage unavailable" failure, which must never look like an accepted scan.

describe('scanner outbox', () => {
  it('numbers scans sequentially from 1 and ignores junk stored values', () => {
    expect(nextScannerSeq(undefined)).toBe(1);
    expect(nextScannerSeq(-3)).toBe(1);
    expect(nextScannerSeq(2.5)).toBe(1);
    expect(nextScannerSeq('7')).toBe(1);
    expect(nextScannerSeq(0)).toBe(1);
    expect(nextScannerSeq(41)).toBe(42);
  });

  it('builds unique event IDs that carry scanner and sequence', () => {
    expect(makeScanEventId('dev-ab12', 3, 'xyz')).toBe('scan-dev-ab12-3-xyz');
    expect(makeScanEventId('dev-ab12', 3)).not.toBe(makeScanEventId('dev-ab12', 3));
  });

  it('only accepted/duplicate count as synced; conflict/rejected go to review', () => {
    expect(outboxTransition('accepted')).toEqual({ review: false, synced: true });
    expect(outboxTransition('duplicate')).toEqual({ review: false, synced: true });
    expect(outboxTransition('conflict')).toEqual({ review: true, synced: false });
    expect(outboxTransition('rejected')).toEqual({ review: true, synced: false });
  });

  it('classifies server replies: HTTP 200 with ok:false is a rejection, not a sync', () => {
    expect(classifyRedeemResponse(200, { ok: false, error: 'WRONG_VENUE' })).toBe('rejected');
    expect(classifyRedeemResponse(200, { ok: true })).toBe('accepted');
    expect(classifyRedeemResponse(200, { ok: true, duplicate: true })).toBe('duplicate');
    expect(classifyRedeemResponse(200, { status: 'conflict', eventId: 'e1' })).toBe('conflict');
    expect(classifyRedeemResponse(200, { status: 'rejected', reason: 'EXPIRED' })).toBe('rejected');
  });

  it('keeps retryable failures pending', () => {
    expect(classifyRedeemResponse(null, null)).toBe('retry');
    expect(classifyRedeemResponse(503, { status: 'accepted' })).toBe('retry');
    expect(classifyRedeemResponse(429, { ok: false, error: 'RATE_LIMITED' })).toBe('retry');
    expect(classifyRedeemResponse(200, { ok: false, error: 'RATE_LIMITED' })).toBe('retry');
    expect(classifyRedeemResponse(200, { statusCode: 500, error: 'Internal Server Error' })).toBe('retry');
  });

  it('shows legacy rows by their synced flag and new rows by status', () => {
    expect(scanDisplayStatus({ synced: false })).toBe('pending');
    expect(scanDisplayStatus({ synced: true })).toBe('accepted');
    expect(scanDisplayStatus({ synced: false, status: 'rejected' })).toBe('rejected');
  });

  it('rejects (never resolves) when device storage is unavailable', async () => {
    await expect(
      recordScanAtomically({
        voucherId: 'v1',
        venueId: 'sunset-bar',
        discountPct: 15,
        token: 'Q1.x.y',
        method: 'ed25519_qr',
        observedAtMs: 1,
        scannerId: 'dev-1',
      }),
    ).rejects.toThrow('IndexedDB unavailable');
  });

  it('a 401/403 item is skipped, not a stop: newer items keep flushing (#63)', async () => {
    const item = { id: 'o1', kind: 'staff_redeem', payload: {}, clientTsMs: 1 } as unknown as Parameters<typeof deliverOutboxItem>[0];
    const reply = (status: number) => vi.fn(async () => new Response(JSON.stringify({ ok: false, error: 'VENUE_FORBIDDEN' }), { status }));
    vi.stubGlobal('fetch', reply(403));
    expect(await deliverOutboxItem(item)).toEqual({ kind: 'skip' });
    vi.stubGlobal('fetch', reply(503));
    expect(await deliverOutboxItem(item)).toEqual({ kind: 'stop' });
    vi.unstubAllGlobals();
  });
});
