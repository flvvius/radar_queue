/**
 * Role view over main's cookie grants (server/session.ts) for feature route
 * modules: `getSession(req)` -> { role, subjectId, venueId? }.
 * Priority: operator (ops or demo) > scanner (one venue) > fan.
 */
import type { FastifyRequest } from 'fastify';
import type { IncomingHttpHeaders } from 'node:http';
import type { Grants } from './session.js';

export type Session = { role: 'fan' | 'operator' | 'scanner' | 'sponsor'; subjectId: string; venueId?: string };

declare module 'fastify' {
  interface FastifyInstance {
    radarReadGrants?: (headers: IncomingHttpHeaders) => Grants | null;
  }
}

export function sessionFromGrants(g: Grants | null): Session | null {
  if (!g) return null;
  if (g.ops || g.demo) return { role: 'operator', subjectId: g.fanId };
  const venue = g.venues.find((v) => v !== '*');
  if (venue) return { role: 'scanner', subjectId: g.fanId, venueId: venue };
  return { role: 'fan', subjectId: g.fanId };
}

/** The caller's session, or null without a valid cookie */
export function getSession(req: FastifyRequest): Session | null {
  return sessionFromGrants(req.server.radarReadGrants?.(req.headers) ?? null);
}

/** Every grant carries a fan identity: fan-only modules (social) use this view */
export function getFanSession(req: FastifyRequest): Session | null {
  const g = req.server.radarReadGrants?.(req.headers) ?? null;
  return g ? { role: 'fan', subjectId: g.fanId } : null;
}
