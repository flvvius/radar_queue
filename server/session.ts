/**
 * Server-issued sessions and role-scoped views of the shared world state.
 *
 * One HttpOnly, SameSite=Strict cookie carries an HMAC-signed grant set:
 *   f  fan identity (server-issued or adopted device ID, bound to this cookie)
 *   o  operator (ops console, copilot, what-if, campaign approval)
 *   s  staff venue scope (venue IDs, or '*')
 *   d  demo run (all roles + demo-only controls), open to any host for the hackathon demo
 * Same-origin fetch, WebSocket and EventSource send it automatically.
 *
 * Env:
 *   RADAR_SESSION_SECRET   HMAC key (set in production so sessions survive restarts)
 *   RADAR_OPS_CODE         operator login code
 *   RADAR_STAFF_CODES      "sunset-bar:1234,beer-garden:5678,*:9999" (venue:code pairs, '*' = all bars)
 *   RADAR_DEMO_LOGIN=off   disables the code-free demo entry (then /ops and /staff need a code)
 *   RADAR_DEMO_CONTROLS=on lets an ops login (not only the loopback demo) use the conductor/demo paths
 */
import crypto from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { IssuedVoucher, RadarWorldState, SquadGroup } from '../src/engine/types.js';
import type { ArrivalList } from '../src/engine/arrival-estimates.js';

export const SESSION_COOKIE = 'qr_session';
const MAX_AGE_SEC = 30 * 24 * 3600;
const PRIV_MAX_AGE_SEC = 16 * 3600; // one festival shift
const RESERVED_ID = /^(sim-|crowd-|demo-|staff-demo)/;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;

export interface Grants {
  fanId: string;
  ops: boolean;
  /** venue IDs this session may scan/manage; '*' = all */
  venues: string[];
  demo: boolean;
  /**
   * Internal: the shift end (unix s) and privilege key read from the cookie. Re-issuing the
   * cookie with the same rights keeps this end, so a refresh can't extend a 16 h shift.
   */
  privExpSec?: number;
  privKeyAt?: string;
}

/** What the client may see about its own session (never the token itself). */
export interface SessionView {
  fanId: string;
  ops: boolean;
  venues: string[];
  demo: boolean;
  demoControls: boolean;
}

interface TokenBody {
  v: 1;
  f: string;
  o?: 1;
  s?: string[];
  d?: 1;
  exp: number;
  /** staff/ops grants: fingerprint of the codes that grant them, and their own (shorter) expiry */
  k?: string;
  pe?: number;
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const sha = (s: string) => crypto.createHash('sha256').update(s).digest();
const safeEq = (a: string, b: string) => crypto.timingSafeEqual(sha(a), sha(b));

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k || k in out) continue;
    try {
      out[k] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      out[k] = part.slice(i + 1).trim();
    }
  }
  return out;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost']);
const hostOf = (urlOrHost: string): string => {
  try {
    return new URL(urlOrHost.includes('://') ? urlOrHost : `http://${urlOrHost}`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
};

/**
 * Loopback demo entry: the TCP peer is loopback, nothing in front of us forwarded it,
 * and a browser Origin (when sent) is loopback too (blocks LAN clients reaching a
 * `vite --host` proxy, which would otherwise look local).
 */
export function isLoopbackRequest(remoteAddress: string | undefined, headers: IncomingHttpHeaders): boolean {
  if (!remoteAddress || !LOOPBACK.has(remoteAddress)) return false;
  if (headers['x-forwarded-for'] || headers['forwarded'] || headers['x-real-ip'] || headers['fly-client-ip']) return false;
  const origin = typeof headers.origin === 'string' ? headers.origin : '';
  if (origin && !LOOPBACK.has(hostOf(origin))) return false;
  return true;
}

export interface SessionManagerOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export function createSessionManager(opts: SessionManagerOptions = {}) {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const secret = env.RADAR_SESSION_SECRET ? sha(`radar-session:${env.RADAR_SESSION_SECRET}`) : crypto.randomBytes(32);
  const opsCode = (env.RADAR_OPS_CODE ?? '').trim();
  const staffCodes: Array<{ venue: string; code: string }> = (env.RADAR_STAFF_CODES ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const i = p.lastIndexOf(':');
      return { venue: p.slice(0, i).trim(), code: p.slice(i + 1).trim() };
    })
    .filter((x) => x.venue && x.code);
  const demoLoginEnabled = env.RADAR_DEMO_LOGIN !== 'off';
  const demoControlsForOps = env.RADAR_DEMO_CONTROLS === 'on';
  /** fan IDs adopted from a client in this process (one cookie per adopted ID) */
  const adopted = new Set<string>();
  const loginAttempts = new Map<string, number[]>();

  const mac = (body: string) => crypto.createHmac('sha256', secret).update(body).digest('base64url');

  /**
   * Staff and ops rights live only while the codes behind them are unchanged and for one shift:
   * rotating a code in RADAR_OPS_CODE / RADAR_STAFF_CODES ends those sessions without touching fan IDs.
   */
  const privKey = (ops: boolean, venues: string[]) =>
    mac(
      JSON.stringify([
        'priv',
        ops ? opsCode : '',
        venues.map((v) => staffCodes.filter((c) => c.venue === v || c.venue === '*').map((c) => c.code).sort()),
      ]),
    ).slice(0, 16);

  function encode(g: Grants): string {
    const t: TokenBody = { v: 1, f: g.fanId, exp: Math.floor(now() / 1000) + MAX_AGE_SEC };
    if (g.ops) t.o = 1;
    if (g.venues.length) t.s = g.venues;
    if (g.demo) t.d = 1;
    if ((g.ops || g.venues.length) && !g.demo) {
      t.k = privKey(g.ops, g.venues);
      // same rights as the cookie it came from: same shift end; new rights (a login): a new shift
      const keep = g.privKeyAt === t.k && typeof g.privExpSec === 'number' && g.privExpSec * 1000 > now();
      t.pe = keep ? g.privExpSec! : Math.floor(now() / 1000) + PRIV_MAX_AGE_SEC;
    }
    const body = b64u(JSON.stringify(t));
    return `${body}.${mac(body)}`;
  }

  function decode(token: string | undefined): Grants | null {
    if (!token) return null;
    const [body, sig, extra] = token.split('.');
    if (!body || !sig || extra !== undefined || !/^[a-zA-Z0-9_-]+$/.test(sig)) return null;
    const expected = mac(body);
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    try {
      const t = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TokenBody;
      if (t.v !== 1 || typeof t.f !== 'string' || !t.f || t.exp * 1000 < now()) return null;
      let ops = t.o === 1;
      let venues = Array.isArray(t.s) ? t.s.filter((x) => typeof x === 'string') : [];
      // demo login switched off: demo cookies from before keep the fan, lose every right
      if (t.d === 1 && !demoLoginEnabled) return { fanId: t.f, ops: false, venues: [], demo: false };
      if ((ops || venues.length) && t.d !== 1) {
        const stale = t.k !== privKey(ops, venues) || typeof t.pe !== 'number' || t.pe * 1000 < now();
        if (stale) {
          // the fan identity survives; only the staff/ops rights end
          ops = false;
          venues = [];
        } else {
          return { fanId: t.f, ops, venues, demo: false, privExpSec: t.pe, privKeyAt: t.k };
        }
      }
      return { fanId: t.f, ops, venues, demo: t.d === 1 };
    } catch {
      return null;
    }
  }

  return {
    demoLoginEnabled,
    loginConfigured: !!opsCode || staffCodes.length > 0,

    peerId(squadId: string, memberId: string): string {
      return 'member-' + mac(JSON.stringify(['peer', squadId, memberId])).slice(0, 20);
    },

    read(headers: IncomingHttpHeaders): Grants | null {
      return decode(parseCookies(headers.cookie)[SESSION_COOKIE]);
    },

    cookie(g: Grants, secure: boolean): string {
      return `${SESSION_COOKIE}=${encode(g)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${MAX_AGE_SEC}${secure ? '; Secure' : ''}`;
    },

    /** conductor, poster signing, staff demo tokens */
    canDemo(g: Grants | null): boolean {
      return !!g && canUseDemo(g);
    },

    view(g: Grants | null): SessionView | null {
      if (!g) return null;
      return { fanId: g.fanId, ops: g.ops || g.demo, venues: g.demo ? ['*'] : g.venues, demo: g.demo, demoControls: canUseDemo(g) };
    },

    /**
     * A new fan identity. The client's existing local device ID is kept when the server
     * has never seen it (no passes, no squad, not bound to another cookie), so offline
     * data stays consistent; otherwise a fresh server ID is issued. Demo runs always adopt.
     */
    newFanId(proposed: string, knownDevice: (id: string) => boolean, demo: boolean): string {
      const p = typeof proposed === 'string' ? proposed.trim() : '';
      if (DEVICE_ID_RE.test(p)) {
        if (demo) return p;
        const known = adopted.has(p) || RESERVED_ID.test(p) || knownDevice(p);
        if (!known) {
          adopted.add(p);
          return p;
        }
      }
      return `fan-${crypto.randomBytes(12).toString('base64url')}`;
    },

    /** Operator / venue staff code. Returns the added grants or null. */
    checkCode(code: string, venueId: string, ip: string): { ok: true; ops?: boolean; venue?: string } | { ok: false; error: string } {
      const t = now();
      const tries = (loginAttempts.get(ip) ?? []).filter((x) => t - x < 60_000);
      if (tries.length >= 10) return { ok: false, error: 'RATE_LIMITED' };
      tries.push(t);
      loginAttempts.set(ip, tries);
      const c = (code ?? '').trim();
      if (!c) return { ok: false, error: 'MISSING_CODE' };
      if (opsCode && safeEq(c, opsCode)) return { ok: true, ops: true };
      for (const s of staffCodes) {
        if (!safeEq(c, s.code)) continue;
        if (s.venue === '*') return { ok: true, venue: venueId || '*' };
        if (!venueId || venueId === s.venue) return { ok: true, venue: s.venue };
      }
      return { ok: false, error: 'BAD_CODE' };
    },
  };

  function canUseDemo(g: Grants): boolean {
    return g.demo || (demoControlsForOps && g.ops);
  }
}

export type SessionManager = ReturnType<typeof createSessionManager>;

// ---------------- access checks ----------------

export const isOps = (g: Grants | null): boolean => !!g && (g.ops || g.demo);

export function canStaffVenue(g: Grants | null, venueId: string): boolean {
  if (!g) return false;
  if (g.demo || g.ops) return true;
  return g.venues.includes('*') || (!!venueId && g.venues.includes(venueId));
}

/**
 * Estimated arrivals list (#43): only that bar's staff (or ops / a demo run).
 * The list itself carries timing only; this re-strips it so nothing else leaks.
 */
export function staffArrivalsView(g: Grants | null, list: ArrivalList): ArrivalList | null {
  if (!list.venueId || !canStaffVenue(g, list.venueId)) return null;
  return {
    venueId: list.venueId,
    computedAtMs: list.computedAtMs,
    summary: { ...list.summary },
    arrivals: list.arrivals.map((r) => ({
      key: r.key, basis: r.basis, etaStartMs: r.etaStartMs, etaEndMs: r.etaEndMs, bucket: r.bucket,
      claimedAtMs: r.claimedAtMs, simulated: r.simulated,
      ...(r.group ? { group: { label: r.group.label, size: r.group.size } } : {}),
    })),
  };
}

export const hasStaff = (g: Grants | null): boolean => !!g && (g.demo || g.venues.length > 0);

// ---------------- redaction ----------------

/** A voucher as staff see it: everything needed to verify and redeem, not who holds it. */
export const staffVoucher = (v: IssuedVoucher): IssuedVoucher => ({ ...v, claimedByDeviceId: '' });

/** A voucher as the ops console sees it: counts and sponsor only, no redeemable token. */
export const opsVoucher = (v: IssuedVoucher): IssuedVoucher => ({ ...v, claimedByDeviceId: '', qrPayload: '', shortCode: '' });

/** Non-members get only the size and rally details needed for operations. */
const redactedSquad = (s: SquadGroup): SquadGroup => ({
  ...s,
  joinCode: '',
  activeRally: s.activeRally && { ...s.activeRally, initiatedBy: '' },
  members: s.members.map((m, i) => ({
    ...m, memberId: `${s.squadId}#${i}`, displayName: '', lastZoneId: '', lastZoneName: '',
    checkedInAtMs: 0, source: 'self_confirm',
  })),
});

export function isSquadMember(state: RadarWorldState, squadId: string, fanId: string): boolean {
  const s = state.squads[squadId];
  return !!s && s.members.some((m) => m.memberId === fanId);
}

/**
 * The only shape of world state that leaves the server. Public venue data for
 * everyone; own passes; member-only squads and pings; venue-scoped tokens for
 * staff; redacted aggregates for ops. A loopback demo run sees everything.
 */
export function filterState(
  state: RadarWorldState, g: Grants | null,
  ownPasses: IssuedVoucher[], peerId: (squadId: string, memberId: string) => string,
): RadarWorldState {
  if (g?.demo) {
    const other = state.vouchers.filter((v) => v.claimedByDeviceId !== g.fanId);
    return { ...state, vouchers: [...ownPasses, ...other] };
  }
  const fanId = g?.fanId ?? '';
  const ops = isOps(g);
  const staff = hasStaff(g);
  const vouchers: IssuedVoucher[] = [...ownPasses];
  if (staff || ops) for (const v of state.vouchers) {
    if (v.claimedByDeviceId === fanId) continue;
    if (staff && g && (g.venues.includes('*') || g.venues.includes(v.venueId))) vouchers.push(staffVoucher(v));
    else if (ops) vouchers.push(opsVoucher(v));
  }
  const squads: Record<string, SquadGroup> = {};
  const mySquads = new Set<string>();
  for (const [id, s] of Object.entries(state.squads)) {
    if (fanId && s.members.some((m) => m.memberId === fanId)) {
      squads[id] = {
        ...s,
        members: s.members.map((m) =>
          m.memberId === fanId ? m : { ...m, memberId: peerId(id, m.memberId) }),
      };
      mySquads.add(id);
    } else if (ops || (staff && s.activeRally && canStaffVenue(g, s.activeRally.targetVenueId))) {
      squads[id] = redactedSquad(s);
    }
  }
  const pings = state.pings.filter((p) => mySquads.has(p.squadId) && p.targetMemberId === fanId);
  const rawAlerts = state.affectedPassAlerts ?? [];
  const affectedPassAlerts = rawAlerts
    .filter((a) => {
      if (fanId && a.holderDeviceId === fanId) return true;
      if (staff && g && canStaffVenue(g, a.venueId)) return true;
      return ops;
    })
    .map((a) => {
      if (fanId && a.holderDeviceId === fanId) return a;
      if (staff && g && canStaffVenue(g, a.venueId)) return { ...a, holderDeviceId: '' };
      return { ...a, holderDeviceId: '', shortCode: '' };
    });
  return { ...state, vouchers, squads, pings, affectedPassAlerts };
}

/** Claim result: only the caller's own pass(es), never a squad mate's token. */
export function filterVouchersForFan<T extends { voucher?: IssuedVoucher; vouchers?: IssuedVoucher[] }>(r: T, fanId: string): T {
  const out = { ...r };
  if (out.voucher && out.voucher.claimedByDeviceId !== fanId) delete out.voucher;
  if (out.vouchers) out.vouchers = out.vouchers.filter((v) => v.claimedByDeviceId === fanId);
  return out;
}
