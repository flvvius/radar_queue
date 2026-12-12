/**
 * Single-use, short-lived tickets that carry a session's grants to a WebSocket on
 * another host (the PWA's host-only cookie is not sent there). In memory and bounded:
 * a restart or overflow only costs a client one reconnect (or its SSE fallback).
 *
 * The client offers ['radar.v1', 'radar.ticket.<ticket>'] as Sec-WebSocket-Protocol;
 * the ws server selects the first, so the ticket is never echoed back.
 */
import crypto from 'node:crypto';
import type { Grants } from './session.js';
import { RADAR_TICKET_PREFIX } from '../src/lib/remote-socket.js';

export { RADAR_WS_PROTOCOL, RADAR_TICKET_PREFIX } from '../src/lib/remote-socket.js';

export interface RealtimeTicketOptions {
  ttlMs?: number;
  max?: number;
  now?: () => number;
}

const PER_FAN_MAX = 8;

export class RealtimeTickets {
  private readonly tickets = new Map<string, { g: Grants; exp: number }>();
  private readonly ttlMs: number;
  private readonly max: number;
  private readonly now: () => number;

  constructor(opts: RealtimeTicketOptions = {}) {
    this.ttlMs = opts.ttlMs ?? 30_000;
    this.max = opts.max ?? 2_000;
    this.now = opts.now ?? Date.now;
  }

  issue(g: Grants): string | null {
    const t = this.now();
    // one browser cannot push everyone else's tickets out: past a few live ones it is refused instead
    let mine = 0;
    for (const v of this.tickets.values()) if (v.g.fanId === g.fanId && v.exp > t && ++mine >= PER_FAN_MAX) return null;
    if (this.tickets.size >= this.max) {
      for (const [k, v] of this.tickets) if (v.exp <= t) this.tickets.delete(k);
      // still full: drop the oldest (Map keeps insertion order)
      while (this.tickets.size >= this.max) this.tickets.delete(this.tickets.keys().next().value!);
    }
    const ticket = crypto.randomBytes(24).toString('base64url');
    this.tickets.set(ticket, { g: { ...g, venues: [...g.venues] }, exp: t + this.ttlMs });
    return ticket;
  }

  /** Sec-WebSocket-Protocol header -> the ticket's grants, once; null if absent, unknown, used or expired. */
  consume(protocolHeader: string | undefined): Grants | null {
    if (!protocolHeader) return null;
    const p = protocolHeader.split(',').map((s) => s.trim()).find((s) => s.startsWith(RADAR_TICKET_PREFIX));
    if (!p) return null;
    const ticket = p.slice(RADAR_TICKET_PREFIX.length);
    const hit = this.tickets.get(ticket);
    if (!hit) return null;
    this.tickets.delete(ticket);
    return hit.exp > this.now() ? hit.g : null;
  }

  get size(): number {
    return this.tickets.size;
  }
}
