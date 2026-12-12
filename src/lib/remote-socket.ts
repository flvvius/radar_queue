/**
 * Opens the realtime WebSocket.
 *
 * Same host: a plain WebSocket; the browser sends the session cookie itself.
 * Remote API host (VITE_WS_URL, e.g. the PWA on queues.live and the socket on
 * wss://api.queues.live/ws): the host-only cookie does not reach that host, so the
 * page first asks its own origin (POST /api/session/socket-ticket, proxied with the
 * cookie) for a single-use ticket that expires in seconds, and offers it as a
 * WebSocket subprotocol. No long-lived secret is visible to JS or put in a URL.
 * The server selects RADAR_WS_PROTOCOL and rejects a missing, used or expired ticket.
 *
 * Rejects (and the caller falls back to SSE) when no ticket can be issued.
 */
import { timeoutSignal } from './timeout-signal';

export const RADAR_WS_PROTOCOL = 'radar.v1';
export const RADAR_TICKET_PREFIX = 'radar.ticket.';
const TICKET_RE = /^[A-Za-z0-9_-]{16,128}$/;

export function isRemoteSocketUrl(wsUrl: string): boolean {
  return new URL(wsUrl, window.location.href).host !== window.location.host;
}

export async function openRadarSocket(wsUrl: string): Promise<WebSocket> {
  if (!isRemoteSocketUrl(wsUrl)) return new WebSocket(wsUrl);
  if (new URL(wsUrl).protocol !== 'wss:') throw new Error('REMOTE_SOCKET_NOT_WSS');

  const r = await fetch('/api/session/socket-ticket', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    signal: timeoutSignal(5_000), // a hung ticket must fall back to SSE, not leave the app offline
  });
  const data = (r.ok ? await r.json().catch(() => null) : null) as { ok?: boolean; ticket?: unknown } | null;
  const ticket = data?.ok === true && typeof data.ticket === 'string' ? data.ticket : '';
  if (!TICKET_RE.test(ticket)) throw new Error(`SOCKET_TICKET_${r.status}`);
  return new WebSocket(wsUrl, [RADAR_WS_PROTOCOL, RADAR_TICKET_PREFIX + ticket]);
}
