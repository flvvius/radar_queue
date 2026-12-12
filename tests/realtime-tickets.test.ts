import { describe, expect, it } from 'vitest';
import { RADAR_TICKET_PREFIX, RADAR_WS_PROTOCOL, RealtimeTickets } from '../server/realtime-tickets';

const G = { fanId: 'fan-abc', ops: true, venues: ['sunset-bar'], demo: false };
const header = (t: string | null) => `${RADAR_WS_PROTOCOL}, ${RADAR_TICKET_PREFIX}${t}`;

describe('RealtimeTickets', () => {
  it('is single-use, expires and stays bounded', () => {
    let now = 1_000;
    const tickets = new RealtimeTickets({ ttlMs: 30_000, max: 2, now: () => now });
    const a = tickets.issue(G);
    expect(a).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(tickets.consume(header(a))).toEqual(G);
    expect(tickets.consume(header(a))).toBeNull();
    expect(tickets.consume(undefined)).toBeNull();
    expect(tickets.consume(RADAR_WS_PROTOCOL)).toBeNull();
    expect(tickets.consume(header('forged-ticket-value-123'))).toBeNull();

    const late = tickets.issue(G);
    now += 30_001;
    expect(tickets.consume(header(late))).toBeNull();

    const b = tickets.issue(G);
    tickets.issue(G);
    tickets.issue(G);
    expect(tickets.size).toBe(2);
    expect(tickets.consume(header(b))).toBeNull(); // oldest evicted
  });

  it('caps live tickets per fan so one browser cannot evict everyone else', () => {
    const tickets = new RealtimeTickets({ ttlMs: 30_000, max: 100, now: () => 1_000 });
    const other = tickets.issue({ ...G, fanId: 'fan-other' });
    for (let i = 0; i < 8; i++) tickets.issue(G);
    expect(tickets.issue(G)).toBeNull();
    expect(tickets.consume(header(other))).toEqual({ ...G, fanId: 'fan-other' });
  });
});
