/**
 * Queue Radar app: Fastify 5, WebSocket /ws (primary), SSE /api/stream
 * (fallback), REST /api/*, and optionally the built PWA from dist/.
 * Used by server/index.ts; tests can build it without listening.
 */
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FrictionCode, StaffOverrideBand, VenueOperationalStatus } from '../src/engine/types.js';
import { LLM_REFINE_TIMEOUT_MS, runCopilot } from '../src/engine/copilot-engine.js';
import { llmConfigured, rephraseWithClaude } from './copilot-llm.js';
import { RadarStore, type ConductorAction, type RedeemRequest, type ServerMessage, type StoreOptions } from './store.js';
import { VENUE_BY_ID } from '../src/engine/nibiru-venues.js';
import {
  createSessionManager,
  getSession,
  hasInvalidToken,
  newSubjectId,
  requireRole,
  viewFor,
  type Session,
  type SessionRole,
  redactPass,
} from './sessions.js';
import { registerSocialRoutes } from './social.js';
import { registerRewardsRoutes } from './rewards.js';
import { registerReportRoutes } from './reports.js';
import { registerObservationRoutes } from './observations.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(__dirname, '..', 'dist');
const IS_PROD = process.env.NODE_ENV === 'production';

export interface BuiltApp {
  app: FastifyInstance;
  store: RadarStore;
}

/** What a feature route module (social, rewards, observations...) receives */
export interface RouteDeps {
  db: DatabaseSync;
  now: () => number;
  getSession: (req: FastifyRequest) => Session | null;
  store: RadarStore;
}
export type RouteModule = (app: FastifyInstance, deps: RouteDeps) => void | Promise<void>;

/** Feature modules registered on every app. Owners append `registerXRoutes` here on merge. */
const ROUTE_MODULES: RouteModule[] = [
  (app, d) => void registerSocialRoutes(app, d),
  (app, d) => registerRewardsRoutes(app, d),
  (app, d) =>
    registerReportRoutes(app, {
      ...d,
      // a sponsor session's subject is the sponsor name; it reads campaigns it funds
      sponsorCanRead: (s, campaignId) => d.store.campaignSponsors(campaignId).includes(s.subjectId),
    }),
  (app, d) => void registerObservationRoutes(app, d),
];

export async function buildApp(
  opts: { serveStatic?: boolean; store?: StoreOptions; routes?: RouteModule[] } = {},
): Promise<BuiltApp> {
  const store = new RadarStore(opts.store);
  const now = () => store.nowMs();
  const startedAt = now();

  const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'warn' }, bodyLimit: 1_048_576 });

  // sessions: HMAC secret from env, else persisted so tokens survive a restart
  let secret = process.env.SESSION_SECRET || store.db.getSecret('session_hmac');
  if (!secret) {
    secret = randomBytes(32).toString('hex');
    store.db.setSecret('session_hmac', secret);
  }
  app.decorate('radarSessions', createSessionManager(secret, now));

  await app.register(cors, { origin: true });
  await app.register(websocket);

  type Body = Record<string, unknown>;
  const body = (req: { body: unknown }): Body => (req.body && typeof req.body === 'object' ? (req.body as Body) : {});
  const str = (x: unknown): string => (typeof x === 'string' ? x : '');
  const view = (s: Session | null) => viewFor(store.snapshot(), s, (id) => store.passesFor(id));
  const withState = <T extends object>(req: FastifyRequest, r: T) => ({ ...r, state: view(getSession(req)) });
  const filterMsg = (msg: ServerMessage, s: Session | null): ServerMessage =>
    msg.type === 'SNAPSHOT' ? { type: 'SNAPSHOT', state: viewFor(msg.state, s, (id) => store.passesFor(id)) } : msg;
  const fanOnly = (req: FastifyRequest, reply: import('fastify').FastifyReply) => requireRole(req, reply, ['fan']);
  const OPS: SessionRole[] = ['operator'];

  // ---------------- sessions ----------------

  /** Body { role?: 'fan'|'operator'|'scanner'|'sponsor', passcode?, venueId?, sponsorName? } */
  app.post('/api/session', async (req, reply) => {
    const b = body(req);
    const role = (['fan', 'operator', 'scanner', 'sponsor'] as const).find((r) => r === b.role) ?? 'fan';
    let s: Session;
    if (role === 'fan') {
      s = { role, subjectId: newSubjectId('fan') };
    } else {
      if (!app.radarSessions.checkPasscode(str(b.passcode))) return reply.code(403).send({ ok: false, error: 'bad_passcode' });
      if (role === 'scanner') {
        const venueId = str(b.venueId);
        if (VENUE_BY_ID[venueId]?.kind !== 'bar') return reply.code(422).send({ ok: false, error: 'unknown_venue' });
        s = { role, subjectId: newSubjectId('scanner'), venueId };
      } else if (role === 'sponsor') {
        const name = str(b.sponsorName);
        if (!name) return reply.code(422).send({ ok: false, error: 'missing_sponsor' });
        s = { role, subjectId: name };
      } else {
        s = { role, subjectId: newSubjectId('operator') };
      }
    }
    const { token, expiresAtMs } = app.radarSessions.issue(s);
    return { ok: true, token, expiresAtMs, ...s };
  });

  /** The caller's own passes and squads (never anyone else's) */
  app.get('/api/me', async (req, reply) => {
    const s = getSession(req);
    if (!s) return reply.code(hasInvalidToken(req) ? 401 : 403).send({ ok: false, error: 'no_session' });
    const v = view(s);
    return { ok: true, session: s, passes: s.role === 'fan' ? v.vouchers : [], squads: s.role === 'fan' ? v.squads : {}, pings: s.role === 'fan' ? v.pings : [] };
  });

  // ---------------- realtime ----------------

  app.get('/ws', { websocket: true }, (socket, req) => {
    const s = getSession(req);
    const send = (msg: ServerMessage) => {
      if (socket.readyState === 1) socket.send(JSON.stringify(filterMsg(msg, s)));
    };
    send({ type: 'SNAPSHOT', state: store.snapshot() });
    const off = store.subscribe(send);
    socket.on('close', off);
    socket.on('error', off);
    socket.on('message', () => {
      // clients only listen; a ping from the client gets a fresh snapshot
      send({ type: 'SNAPSHOT', state: store.snapshot() });
    });
  });

  app.get('/api/stream', (req, reply) => {
    const s = getSession(req);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'access-control-allow-origin': '*',
    });
    const write = (msg: ServerMessage) => res.write(`data: ${JSON.stringify(filterMsg(msg, s))}\n\n`);
    write({ type: 'SNAPSHOT', state: store.snapshot() });
    const off = store.subscribe(write);
    const hb = setInterval(() => res.write(': hb\n\n'), 15_000);
    req.raw.on('close', () => {
      clearInterval(hb);
      off();
    });
  });

  // ---------------- read ----------------

  app.get('/api/health', async () => ({
    ok: true,
    uptimeSec: Math.round((now() - startedAt) / 1000),
    tick: store.snapshot().tick,
    db: store.db.file,
    llm: llmConfigured() ? 'claude-haiku-5-5 (fallback: deterministic)' : 'deterministic',
  }));

  /** Ed25519 public key for offline Voucher checks (also in every snapshot as ed25519PublicKeyHex) */
  app.get('/api/crypto/public-key', async () => ({ ok: true, ed25519PublicKeyHex: store.publicKeyHex }));

  app.get('/api/state', async (req) => view(getSession(req)));

  // ---------------- ops (operator session) ----------------

  /** Body { candidateId, inputRevision, replayId? }: approves exactly the reviewed candidate, else 409 stale_plan */
  app.post('/api/ops/approve', async (req, reply) => {
    if (!requireRole(req, reply, OPS)) return reply;
    const b = body(req);
    const candidateId = str(b.candidateId);
    const inputRevision = typeof b.inputRevision === 'number' ? b.inputRevision : NaN;
    if (!candidateId || !Number.isFinite(inputRevision)) {
      return reply.code(422).send({ ok: false, reason: 'missing_candidate' });
    }
    const r = store.approveCampaign(undefined, { candidateId, inputRevision });
    if (!r.ok && r.reason === 'stale_plan') reply.code(409);
    return withState(req, { ok: r.ok, reason: r.reason, planRevision: r.planRevision, replayId: str(b.replayId) || undefined });
  });

  app.post('/api/conductor', async (req, reply) => {
    if (!requireRole(req, reply, OPS)) return reply;
    const b = body(req);
    const { action, ...extra } = b;
    const r = store.conductor(str(action) as ConductorAction, extra);
    if (!r.ok && r.error === 'UNKNOWN_ACTION') reply.code(400);
    return withState(req, r);
  });

  app.post('/api/twin/what-if', async (req, reply) => {
    if (!requireRole(req, reply, OPS)) return reply;
    const b = body(req);
    const r = store.whatIf({
      setDelayMin: Number(b.setDelayMin ?? 0),
      ambientTempC: Number(b.ambientTempC ?? 27),
      brokenVenueId: typeof b.brokenVenueId === 'string' && b.brokenVenueId ? b.brokenVenueId : null,
    });
    return withState(req, { ok: true, ...r });
  });

  app.post('/api/copilot/query', async (req, reply) => {
    if (!requireRole(req, reply, ['operator', 'sponsor'])) return reply;
    const b = body(req);
    const locale = b.locale === 'en' ? 'en' : 'ro';
    // no `state` key here: the client reads CopilotResponse directly
    const query = str(b.query).slice(0, 500);
    // mode 'fast': fixed answer only (instant). 'refine': Haiku rewrite with a longer budget,
    // fetched in the background by the drawer. No mode: one call with the 1.75 s budget.
    if (b.mode === 'fast') return runCopilot(store.copilotContext(), query, locale);
    if (b.mode === 'refine') return runCopilot(store.copilotContext(), query, locale, rephraseWithClaude, LLM_REFINE_TIMEOUT_MS);
    return runCopilot(store.copilotContext(), query, locale, rephraseWithClaude);
  });

  // ---------------- fans (fan session; identity = session subject, never the body) ----------------

  app.post('/api/vouchers/claim', async (req, reply) => {
    const s = fanOnly(req, reply);
    if (!s) return reply;
    const b = body(req);
    const r = store.claim({
      deviceId: s.subjectId,
      venueId: str(b.venueId) || undefined,
      partySize: typeof b.partySize === 'number' ? b.partySize : undefined,
      squadId: str(b.squadId) || undefined,
      rosterHash: str(b.rosterHash) || undefined,
      idempotencyKey: str(req.headers['idempotency-key']) || str(b.idempotencyKey) || undefined,
    });
    // 201 after commit; 409 with a machine reason (capacity, budget, paused, roster_changed); 422 key reuse
    if (r.code === 'idempotency_mismatch') reply.code(422);
    else if (r.code) reply.code(409);
    else if (r.ok) reply.code(201);
    // a rally returns only the caller's own pass
    const mine = r.vouchers?.filter((v) => v.claimedByDeviceId === s.subjectId);
    const out = {
      ...r,
      reason: r.code ?? r.reason,
      detail: r.code ? r.reason : undefined,
      vouchers: mine,
      voucher: r.voucher && r.voucher.claimedByDeviceId === s.subjectId ? r.voucher : mine?.[0],
    };
    return withState(req, out);
  });

  app.post('/api/squads', async (req, reply) => {
    const s = fanOnly(req, reply);
    if (!s) return reply;
    const b = body(req);
    return withState(req, store.createSquad(s.subjectId, str(b.displayName), str(b.ageBand) || undefined));
  });

  app.post('/api/squads/join', async (req, reply) => {
    const s = fanOnly(req, reply);
    if (!s) return reply;
    const b = body(req);
    return withState(req, store.joinSquad(s.subjectId, str(b.joinCode), str(b.displayName), str(b.ageBand) || undefined));
  });

  app.post('/api/squads/leave', async (req, reply) => {
    const s = fanOnly(req, reply);
    if (!s) return reply;
    const b = body(req);
    return withState(req, store.leaveSquad(s.subjectId, str(b.squadId)));
  });

  app.post('/api/squads/ping', async (req, reply) => {
    const s = fanOnly(req, reply);
    if (!s) return reply;
    const b = body(req);
    if (!store.isSquadMember(str(b.squadId), s.subjectId)) return reply.code(403).send({ ok: false, error: 'NOT_A_MEMBER' });
    return withState(req, store.pingMember(str(b.squadId), str(b.targetMemberId), str(b.fromName)));
  });

  app.post('/api/checkins', async (req, reply) => {
    const s = fanOnly(req, reply);
    if (!s) return reply;
    const b = body(req);
    const r = store.checkin({
      deviceId: s.subjectId,
      zoneId: str(b.zoneId),
      posterId: str(b.posterId) || undefined,
      sig: str(b.sig) || undefined,
      squadId: str(b.squadId) || undefined,
      source: str(b.source) || undefined,
      clientTsMs: typeof b.clientTsMs === 'number' ? b.clientTsMs : undefined,
    });
    // 429 keeps the item in the client outbox for a later retry; other rejections are final
    if (r.error === 'RATE_LIMITED') reply.code(429);
    return withState(req, r);
  });

  /** Demo "Scanează QR": a server-signed Zone poster link. Body { zoneId, posterId? } */
  app.post('/api/checkins/poster-link', async (req, reply) => {
    const b = body(req);
    const r = store.posterLink(str(b.zoneId), str(b.posterId) || undefined);
    if (!r.ok) reply.code(400);
    return r;
  });

  /** Same, as GET ?zoneId=&posterId= (what the fan app's demo button calls) */
  app.get('/api/demo/poster-link', async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const r = store.posterLink(str(q.zoneId), str(q.posterId) || undefined);
    if (!r.ok) reply.code(400);
    return r;
  });

  /** Is this poster signature genuine? Query ?zoneId=&p=&s= -> { ok, valid } */
  app.get('/api/checkins/verify-poster', async (req) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    return { ok: true, valid: store.verifyPoster(str(q.zoneId), str(q.p), str(q.s)) };
  });

  app.post('/api/friction', async (req, reply) => {
    const s = fanOnly(req, reply);
    if (!s) return reply;
    const b = body(req);
    return withState(req, store.friction({ deviceId: s.subjectId, venueId: str(b.venueId), code: str(b.code) as FrictionCode }));
  });

  // ---------------- staff (scanner bound to one venue, or operator) ----------------

  function toRedeem(b: Body): RedeemRequest {
    return {
      voucherId: str(b.voucherId) || undefined,
      shortCode: str(b.shortCode) || undefined,
      qrPayload: str(b.qrPayload) || undefined,
      venueId: str(b.venueId),
      method: b.method === 'short_code' ? 'short_code' : b.method === 'ed25519_qr' ? 'ed25519_qr' : undefined,
      redeemedAtMs: typeof b.redeemedAtMs === 'number' ? b.redeemedAtMs : undefined,
      offline: b.offline === true,
      clientTsMs: typeof b.clientTsMs === 'number' ? b.clientTsMs : undefined,
      eventId: str(b.eventId) || undefined,
    };
  }

  /** Contract: `{status, reason?, eventId}`; HTTP 200 for every terminal outcome, 429/503 only for retryable ones */
  const redeemBody = (r: ReturnType<RadarStore['redeem']>) => ({
    status: r.status,
    reason: r.reason,
    eventId: r.eventId,
    ok: r.ok,
    duplicate: r.duplicate,
    error: r.error,
    voucher: r.voucher ? redactPass(r.voucher) : undefined,
  });

  /** Scanner scope: the body venue must be the scanner's own (operator may name any) */
  const staffScope = (req: FastifyRequest, reply: import('fastify').FastifyReply, venueId: string) => {
    const s = requireRole(req, reply, ['scanner', 'operator']);
    if (!s) return null;
    if (s.role === 'scanner' && venueId && venueId !== s.venueId) {
      reply.code(403).send({ ok: false, error: 'forbidden' });
      return null;
    }
    return s;
  };

  app.post('/api/staff/redeem', async (req, reply) => {
    const b = body(req);
    const items = Array.isArray(b.batch) ? (b.batch as unknown[]).slice(0, 500).map((x) => toRedeem((x ?? {}) as Body)) : [toRedeem(b)];
    const s = requireRole(req, reply, ['scanner', 'operator']);
    if (!s) return reply;
    if (s.role === 'scanner' && items.some((i) => i.venueId && i.venueId !== s.venueId)) {
      return reply.code(403).send({ ok: false, error: 'forbidden' });
    }
    // dedupe scope: the venue-bound session plus the device's own scanner id
    const scannerId = `${s.venueId ?? 'ops'}:${str(b.scannerId) || s.subjectId}`;
    for (const i of items) {
      if (s.role === 'scanner') i.venueId = s.venueId!;
      i.scannerId = scannerId;
    }
    if (Array.isArray(b.batch)) {
      const results = items.map((i) => {
        try {
          return redeemBody(store.redeem(i));
        } catch {
          return { status: 'rejected' as const, reason: 'server_error', eventId: i.eventId ?? '', ok: false, retryable: true };
        }
      });
      return withState(req, { ok: true, results });
    }
    let r: ReturnType<RadarStore['redeem']>;
    try {
      r = store.redeem(items[0]);
    } catch {
      return reply.code(503).send({ status: 'rejected', reason: 'server_error', eventId: items[0].eventId ?? '', ok: false });
    }
    if (r.retryable) reply.code(r.reason === 'rate_limited' ? 429 : 503);
    return withState(req, redeemBody(r));
  });

  /** /staff demo panel tokens for one bar: ?venueId=sunset-bar -> { valid, tampered, wrongBar } */
  app.get('/api/staff/demo-tokens', async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    if (!staffScope(req, reply, str(q.venueId))) return reply;
    const r = store.demoTokens(str(q.venueId));
    if (!r.ok) reply.code(400);
    return r;
  });

  app.post('/api/staff/status', async (req, reply) => {
    const b = body(req);
    if (!staffScope(req, reply, str(b.venueId))) return reply;
    const allowed: VenueOperationalStatus[] = ['open', 'paused_ice', 'paused_pos', 'paused_manual'];
    const op = allowed.includes(b.opStatus as VenueOperationalStatus) ? (b.opStatus as VenueOperationalStatus) : 'paused_manual';
    const bands: StaffOverrideBand[] = ['none', 'green', 'amber', 'red'];
    const band = bands.includes(b.staffOverride as StaffOverrideBand) ? (b.staffOverride as StaffOverrideBand) : undefined;
    return withState(req, store.setVenueStatus(str(b.venueId), op, band));
  });

  // ---------------- feature modules ----------------

  const deps: RouteDeps = { db: store.db.db, now, getSession, store };
  for (const register of [...ROUTE_MODULES, ...(opts.routes ?? [])]) await register(app, deps);

  // ---------------- static PWA ----------------

  if ((opts.serveStatic ?? true) && fs.existsSync(path.join(DIST, 'index.html'))) {
    await app.register(fastifyStatic, { root: DIST, wildcard: false, maxAge: IS_PROD ? '1h' : 0 });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api') || req.url.startsWith('/ws')) {
        reply.code(404).send({ ok: false, error: 'NOT_FOUND' });
        return;
      }
      reply.header('cache-control', 'no-cache').sendFile('index.html');
    });
  }

  return { app, store };
}
