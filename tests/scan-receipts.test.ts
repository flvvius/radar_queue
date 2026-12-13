import { describe, expect, it } from 'vitest';
import { RadarDb } from '../server/sqlite';
import { ScanReceipts } from '../server/scan-receipts';

describe('scan receipts', () => {
  it('tells an identical offline retry from a different scanner or event at the same time', () => {
    const db = new RadarDb(':memory:');
    const r = new ScanReceipts(db);
    const first = { principal: 'fan-a', voucherId: 'V1', venueId: 'sunset-bar', eventId: 'scan-a-7-x1', scannerSeq: 7, redeemedAtMs: 1_000 };

    expect(db.transaction(() => r.record(first, 2_000))).toBe(true);
    expect(r.classify(first)).toBe('duplicate');
    // the retry's scan time was shifted by a different network delay: still the same event
    expect(r.classify({ ...first, redeemedAtMs: 1_033 })).toBe('duplicate');
    // same time, different authenticated device (even if it claims the same scanner/event)
    expect(r.classify({ ...first, principal: 'fan-b' })).toBe('conflict');
    // same device, different scan event
    expect(r.classify({ ...first, eventId: 'scan-a-8-x2', scannerSeq: 8 })).toBe('conflict');
    // old client without event evidence, and a voucher redeemed before receipts existed
    expect(r.classify({ principal: 'fan-b', voucherId: 'V1', venueId: 'sunset-bar' })).toBe('legacy');
    expect(r.classify({ ...first, voucherId: 'V2' })).toBe('legacy');
    expect(r.record({ principal: 'fan-a', voucherId: 'V3', venueId: 'sunset-bar' }, 2_000)).toBe(false);

    r.reset();
    expect(r.classify(first)).toBe('legacy');
    db.close();
  });
});
