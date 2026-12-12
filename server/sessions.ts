/**
 * Server-issued sessions (fan / operator / scanner / sponsor) and the
 * per-session view of the world state.
 *
 * Token: `v1.<base64url(json)>.<base64url(hmac-sha256)>`. The HMAC secret
 * lives on the server (env SESSION_SECRET or the SQLite secrets table), so a
 * client cannot pick its own subjectId, role or venue.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { IssuedVoucher, RadarWorldState, SquadGroup } from '../src/engine/types.js';

export type Session = { role: 'fan' | 'operator' | 'scanner' | 'sponsor'; subjectId: string; venueId?: string };
export type SessionRole = Session['role'];

/** Demo passcode for operator / scanner / sponsor sessions (env DEMO_PASSCODE overrides) */
export const DEMO_PASSCODE_DEFAULT = 'radar-demo';

const TTL_MS: Record<SessionRole, number> = {
  fan: 7 * 86_400_000,
  operator: 12 * 3_600_000,
  scanner: 12 * 3_600_000,
  sponsor: 12 * 3_600_000,
};

export interface SessionManager {
  issue(s: Session): { token: string; expiresAtMs: number };
  verify(token: string): Session | null;
  checkPasscode(passcode: string): boolean;
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export function createSessionManager(
  secret: string,
  now: () => number,
  passcode = process.env.DEMO_PASSCODE || DEMO_PASSCODE_DEFAULT,
): SessionManager {
  const mac = (body: string) => createHmac('sha256', secret).update(body).digest();
  return {
    issue(s) {
      const expiresAtMs = now() + TTL_MS[s.role];
      const body = b64(JSON.stringify({ r: s.role, s: s.subjectId, v: s.venueId, e: expiresAtMs }));
      return { token: `v1.${body}.${b64(mac(body))}`, expiresAtMs };
    },
    verify(token) {
      const [ver, body, sig] = token.split('.');
      if (ver !== 'v1' || !body || !sig) return null;
      const want = mac(body);
      const got = Buffer.from(sig, 'base64url');
      if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
      try {
        const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { r: SessionRole; s: string; v?: string; e: number };
        if (!(p.r in TTL_MS) || typeof p.s !== 'string' || !(p.e > now())) return null;
        return p.v ? { role: p.r, subjectId: p.s, venueId: p.v } : { role: p.r, subjectId: p.s };
      } catch {
        return null;
      }
    },
    checkPasscode(given) {
      const a = Buffer.from(String(given));
      const b = Buffer.from(passcode);
      return a.length === b.length && timingSafeEqual(a, b);
    },
  };
}

export function newSubjectId(prefix: string): string {
  return `${prefix}-${randomBytes(6).toString('hex')}`;
}

declare module 'fastify' {
  interface FastifyInstance {
    radarSessions: SessionManager;
  }
}

function tokenOf(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const h = req.headers['x-radar-session'];
  if (typeof h === 'string' && h) return h;
  const q = (req.query ?? {}) as Record<string, unknown>;
  return typeof q.token === 'string' && q.token ? q.token : null;
}

const cache = new WeakMap<FastifyRequest, Session | null>();

/** The caller's verified session, or null (no token, bad signature, expired) */
export function getSession(req: FastifyRequest): Session | null {
  if (cache.has(req)) return cache.get(req) ?? null;
  const t = tokenOf(req);
  const s = t ? (req.server.radarSessions?.verify(t) ?? null) : null;
  cache.set(req, s);
  return s;
}

/** True when a token was sent but did not verify (client should drop it and re-issue) */
export function hasInvalidToken(req: FastifyRequest): boolean {
  return tokenOf(req) !== null && getSession(req) === null;
}

/**
 * Route guard: returns the session when its role is allowed (and, for a
 * scanner, `venueId` matches its scope), otherwise replies 401/403.
 */
export function requireRole(
  req: FastifyRequest,
  reply: FastifyReply,
  roles: SessionRole[],
  venueId?: string,
): Session | null {
  const s = getSession(req);
  if (!s) {
    if (hasInvalidToken(req)) reply.code(401).send({ ok: false, error: 'invalid_session' });
    else reply.code(403).send({ ok: false, error: 'forbidden' });
    return null;
  }
  if (!roles.includes(s.role) || (s.role === 'scanner' && venueId !== undefined && venueId !== s.venueId)) {
    reply.code(403).send({ ok: false, error: 'forbidden' });
    return null;
  }
  return s;
}

// ---------------- per-session view ----------------

/** Strip the bearer parts of a pass (signed QR, fallback code, device) */
export function redactPass(v: IssuedVoucher): IssuedVoucher {
  return { ...v, qrPayload: '', shortCode: '', claimedByDeviceId: '' };
}

function anonymousSquad(s: SquadGroup): SquadGroup {
  return {
    ...s,
    joinCode: '',
    members: s.members.map((m, i) => ({ ...m, memberId: `${s.squadId}#${i}`, displayName: '' })),
  };
}

/**
 * What one session may see. Public venue data for everyone; passes only for
 * their holder; squads and pings only for members. Operators and sponsors get
 * aggregate-safe redacted passes; a scanner sees its own venue only.
 */
export function viewFor(
  state: RadarWorldState,
  s: Session | null,
  passesFor: (subjectId: string) => IssuedVoucher[],
): RadarWorldState {
  if (!s) return { ...state, vouchers: [], squads: {}, pings: [] };
  if (s.role === 'fan') {
    const squads: Record<string, SquadGroup> = {};
    for (const [id, q] of Object.entries(state.squads)) {
      if (q.members.some((m) => m.memberId === s.subjectId)) squads[id] = q;
    }
    return { ...state, vouchers: passesFor(s.subjectId), squads, pings: state.pings.filter((p) => squads[p.squadId]) };
  }
  if (s.role === 'scanner') {
    const squads: Record<string, SquadGroup> = {};
    for (const [id, q] of Object.entries(state.squads)) {
      if (q.activeRally?.targetVenueId === s.venueId) squads[id] = anonymousSquad(q);
    }
    return { ...state, vouchers: state.vouchers.filter((v) => v.venueId === s.venueId).map(redactPass), squads, pings: [] };
  }
  const vouchers = s.role === 'sponsor' ? state.vouchers.filter((v) => v.sponsorName === s.subjectId) : state.vouchers;
  const squads: Record<string, SquadGroup> = {};
  for (const [id, q] of Object.entries(state.squads)) squads[id] = anonymousSquad(q);
  return { ...state, vouchers: vouchers.map(redactPass), squads, pings: [] };
}
