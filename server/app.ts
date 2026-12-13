/**
 * Queue Radar app: Fastify 5, WebSocket /ws (primary), SSE /api/stream
 * (fallback), REST /api/*, and optionally the built PWA from dist/.
 * Used by server/index.ts; tests can build it without listening.
 */
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FrictionCode, StaffOverrideBand, VenueOperationalStatus } from '../src/engine/types.js';
import { isValidPauseMin } from '../src/engine/staff-pause.js';
import { LLM_REFINE_TIMEOUT_MS, runCopilot } from '../src/engine/copilot-engine.js';
import { llmConfigured, rephraseWithClaude } from './copilot-llm.js';
import { RadarStore, type ConductorAction, type RedeemRequest, type RedeemResult, type ServerMessage, type StoreOptions } from './store.js';
import { RealtimeTickets } from './realtime-tickets.js';
import { randomBytes } from 'node:crypto';
import { getFanSession } from './sessions.js';
import { registerSocialRoutes } from './social.js';
import { clientIp, registerFanChatRoutes } from './fan-chat.js';
import { registerStageSetRoutes } from './stage-sets.js';
import { registerIncrementalityRoutes } from './incrementality.js';
import { FlashActivations, registerFlashRoutes } from './flash-activations.js';
import { CampaignDrafts, registerCampaignDraftRoutes } from './campaign-drafts.js';
import { createFanDemoSeeder } from './fan-demo.js';
import { createSnapshotWire, crowdFor } from './snapshot-wire.js';
import { createDemoLife } from './demo-life.js';
import { StaffStats, registerStaffStatsRoutes } from './staff-stats.js';
import { festivalDayConfigFromEnv } from '../src/engine/festival-day.js';
import {
  canStaffVenue,
  createSessionManager,
  filterState,
  filterVouchersForFan,
  hasStaff,
  isLoopbackRequest,
  isOps,
  isSquadMember,
  staffArrivalsView,
  staffVoucher,
  type Grants,
} from './session.js';
import { parseOfferTerms } from '../src/engine/offer-review.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(__dirname, '..', 'dist');
const IS_PROD = process.env.NODE_ENV === 'production';

export interface BuiltApp {
  app: FastifyInstance;
  store: RadarStore;
}

export async function buildApp(
  opts: { serveStatic?: boolean; storeOptions?: StoreOptions; env?: NodeJS.ProcessEnv } = {},
): Promise<BuiltApp> {
  const store = new RadarStore(opts.storeOptions);
  const flash = new FlashActivations(store);
  const campaignDrafts = new CampaignDrafts(store);
  const sessions = createSessionManager({ env: opts.env });
  const festivalDay = festivalDayConfigFromEnv(opts.env ?? process.env);
  const staffStats = new StaffStats(store.db.db, festivalDay);
  const tickets = new RealtimeTickets();
  const allowedOrigins = new Set(((opts.env ?? process.env).RADAR_WEB_ORIGINS ?? 'https://queues.live')
    .split(',').map((s) => s.trim()).filter(Boolean));
  const startedAt = Date.now();

  const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'warn' }, bodyLimit: 1_048_576 });

  // The PWA uses a same-origin API proxy. A separately hosted socket needs a one-use ticket.
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/') && !req.url.startsWith('/ws')) return;
    reply.header('cache-control', 'private, no-store');
    const origin = req.headers.origin;
    if (!origin) return;
    try {
      const url = new URL(origin);
      if (url.host === req.headers.host) return;
      if (allowedOrigins.has(url.origin) && (!req.url.startsWith('/ws') || req.headers['sec-websocket-protocol'])) return;
    } catch { /* malformed Origin */ }
    return reply.code(403).send({ ok: false, error: 'ORIGIN_FORBIDDEN' });
  });
  // Clients only send tiny pings: refuse big frames instead of buffering up to ws's 100 MiB default.
  await app.register(websocket, { options: { maxPayload: 4096 } });

  type Body = Record<string, unknown>;
  const body = (req: { body: unknown }): Body => (req.body && typeof req.body === 'object' ? (req.body as Body) : {});
  const str = (x: unknown): string => (typeof x === 'string' ? x : '');
  // ---------------- sessions ----------------
  // Every response that carries world state goes through filterState for the caller's grants.

  const grantsOf = (req: FastifyRequest): Grants | null => sessions.read(req.headers);
  // feature modules read roles through server/sessions.ts getSession(req)
  app.decorate('radarReadGrants', (h: import('node:http').IncomingHttpHeaders) => sessions.read(h));
  // Demo data for every fan identity (squad, friends, a pass while a Campaign runs), also when the same
  // browser opened /ops or /staff first. RADAR_FAN_DEMO=off disables it; tests never get it.
  const envFlags = opts.env ?? process.env;
  const fanDemo = envFlags.RADAR_FAN_DEMO === 'on' || (envFlags.RADAR_FAN_DEMO !== 'off' && !process.env.VITEST);
  const seedFan = fanDemo ? createFanDemoSeeder(store) : null;
  // Squad peer ids are an HMAC of (squad, member): stable, so compute each once, not per client per tick (#83)
  const peerIds = new Map<string, string>();
  const peerId = (squadId: string, memberId: string): string => {
    const k = `${squadId}\u001f${memberId}`;
    let id = peerIds.get(k);
    if (id === undefined) {
      if (peerIds.size > 50_000) peerIds.clear();
      id = sessions.peerId(squadId, memberId);
      peerIds.set(k, id);
    }
    return id;
  };
  // Broadcasts never seed inline (#83): a Campaign going live would sign and commit one demo pass per
  // connected fan inside one tick. Fans seen on a broadcast queue up; a short time slice drains them.
  const seedQueue = new Set<string>();
  let seedScheduled = false;
  const drainSeeds = () => {
    seedScheduled = false;
    const until = performance.now() + 8;
    for (const fanId of seedQueue) {
      seedQueue.delete(fanId);
      seedFan?.(fanId);
      if (performance.now() > until) break;
    }
    if (seedQueue.size && !seedScheduled) {
      seedScheduled = true;
      setTimeout(drainSeeds, 20).unref?.();
    }
  };
  const queueSeed = (g: Grants | null) => {
    if (!seedFan || !g) return;
    seedQueue.add(g.fanId);
    if (!seedScheduled) {
      seedScheduled = true;
      setImmediate(drainSeeds);
    }
  };
  const viewFor = (g: Grants | null, state?: ReturnType<typeof store.snapshot>) => {
    if (seedFan && g) seedFan(g.fanId);
    const s = state ?? store.snapshot();
    const v = filterState(s, g, g ? store.vouchersForDevice(g.fanId) : [], peerId);
    if (s.crowd) v.crowd = crowdFor(s, g);
    return v;
  };
  const wire = createSnapshotWire(peerId);
  let demoLife: ReturnType<typeof createDemoLife> | null = null;
  const knownDevice = (id: string) => store.hasDevice(id);
  // Mutation replies carry the caller's view without the crowd grid: the client keeps its last one (#83)
  const withState = <T extends object>(r: T, g: Grants | null) => {
    const { crowd: _crowd, ...state } = viewFor(g);
    return { ...r, state };
  };
  const deny = (reply: FastifyReply, g: Grants | null, error = 'FORBIDDEN') => {
    reply.code(g ? 403 : 401);
    return { ok: false, error: g ? error : 'NO_SESSION' };
  };
  const isSecure = (req: FastifyRequest) => req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https';
  const loopback = (req: FastifyRequest) => isLoopbackRequest(req.socket.remoteAddress, req.headers);
  const setSession = (req: FastifyRequest, reply: FastifyReply, g: Grants) => {
    reply.header('set-cookie', sessions.cookie(g, isSecure(req)));
    reply.header('cache-control', 'no-store');
    return { ok: true, session: sessions.view(g) };
  };
  /** One frame for one client: SNAPSHOTs share their serialized parts across all clients of a broadcast */
  const frameFor = (msg: ServerMessage, g: Grants | null): string => {
    if (msg.type !== 'SNAPSHOT') return JSON.stringify(msg);
    queueSeed(g);
    return wire(msg.state, g, g ? store.vouchersForDevice(g.fanId) : []);
  };

  app.get('/api/session', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return {
      ok: true,
      session: sessions.view(grantsOf(req)),
      demoAvailable: sessions.demoLoginEnabled,
      loginConfigured: sessions.loginConfigured,
    };
  });

  /** Fan identity for this browser. Body { deviceId? }: the local ID is kept when the server has never seen it. */
  app.post('/api/session', async (req, reply) => {
    const current = grantsOf(req);
    if (current) return setSession(req, reply, current);
    const fanId = sessions.newFanId(str(body(req).deviceId), knownDevice, false);
    return setSession(req, reply, { fanId, ops: false, venues: [], demo: false });
  });

  /**
   * Zero-config demo run (#63): all roles and demo controls, from any host (localhost, LAN phone,
   * deployed demo URL), no access code. RADAR_DEMO_LOGIN=off disables it. Only a loopback caller may
   * adopt an already known device ID; elsewhere an unknown local ID is kept, a known one is not.
   */
  app.post('/api/session/demo', async (req, reply) => {
    if (!sessions.demoLoginEnabled) {
      reply.code(403);
      return { ok: false, error: 'DEMO_OFF' };
    }
    const current = grantsOf(req);
    const fanId = current?.fanId ?? sessions.newFanId(str(body(req).deviceId), knownDevice, loopback(req));
    return setSession(req, reply, { fanId, ops: true, venues: ['*'], demo: true });
  });

  /** Operator or bar staff code (RADAR_OPS_CODE / RADAR_STAFF_CODES). Body { code, venueId? } */
  app.post('/api/session/login', async (req, reply) => {
    const b = body(req);
    const r = sessions.checkCode(str(b.code), str(b.venueId), clientIp(req));
    if (!r.ok) {
      reply.code(r.error === 'RATE_LIMITED' ? 429 : 401);
      return r;
    }
    const current = grantsOf(req) ?? {
      fanId: sessions.newFanId(str(b.deviceId), knownDevice, false),
      ops: false,
      venues: [],
      demo: false,
    };
    const venues = r.venue && !current.venues.includes(r.venue) ? [...current.venues, r.venue] : current.venues;
    return setSession(req, reply, { ...current, ops: current.ops || !!r.ops, venues });
  });

  /** Drops operator, staff and demo grants; the fan identity (and its passes) stays. */
  app.post('/api/session/logout', async (req, reply) => {
    const current = grantsOf(req);
    if (!current) return { ok: true, session: null };
    return setSession(req, reply, { fanId: current.fanId, ops: false, venues: [], demo: false });
  });

  // ---------------- realtime ----------------

  app.post('/api/session/socket-ticket', async (req, reply) => {
    const g = grantsOf(req);
    if (!g) return deny(reply, g);
    const ticket = tickets.issue(g);
    if (!ticket) {
      reply.code(429);
      return { ok: false, error: 'RATE_LIMITED' };
    }
    return { ok: true, ticket };
  });

  const socketGrants = new WeakMap<FastifyRequest, Grants | null>();
  app.get('/ws', {
    websocket: true,
    preValidation: async (req, reply) => {
      const protocol = req.headers['sec-websocket-protocol'];
      const g = protocol ? tickets.consume(protocol) : grantsOf(req);
      if (protocol && !g) return reply.code(401).send({ ok: false, error: 'BAD_TICKET' });
      socketGrants.set(req, g);
    },
  }, (socket, req) => {
    const g = socketGrants.get(req) ?? null;
    const send = (msg: ServerMessage) => {
      if (socket.readyState === 1) socket.send(frameFor(msg, g));
    };
    if (seedFan && g) seedFan(g.fanId);
    send({ type: 'SNAPSHOT', state: store.snapshot() });
    const off = store.subscribe(send);
    socket.on('close', off);
    socket.on('error', off);
    let lastPingSnapshotMs = 0;
    socket.on('message', () => {
      // clients only listen; a ping from the client gets a fresh snapshot, at most once a second
      const t = Date.now();
      if (t - lastPingSnapshotMs < 1000) return;
      lastPingSnapshotMs = t;
      send({ type: 'SNAPSHOT', state: store.snapshot() });
    });
  });

  const streams = new Set<FastifyReply['raw']>();
  app.addHook('preClose', async () => {
    for (const stream of streams) stream.end();
    for (const client of app.websocketServer.clients) client.close(1001, 'Server restarting');
  });
  app.get('/api/stream', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    streams.add(res);
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const g = grantsOf(req);
    const write = (msg: ServerMessage) => res.write(`data: ${frameFor(msg, g)}\n\n`);
    if (seedFan && g) seedFan(g.fanId);
    write({ type: 'SNAPSHOT', state: store.snapshot() });
    const off = store.subscribe(write);
    const hb = setInterval(() => res.write(': hb\n\n'), 15_000);
    res.on('close', () => {
      streams.delete(res);
      clearInterval(hb);
      off();
    });
  });

  // ---------------- read ----------------

  app.get('/api/health', async (req) => ({
    ok: true,
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    tick: store.currentTick,
    db: isOps(grantsOf(req)) ? store.db.file : undefined,
    llm: llmConfigured() ? 'claude-haiku-5-5 (fallback: deterministic)' : 'deterministic',
  }));

  /** Ed25519 public key for offline Voucher checks (also in every snapshot as ed25519PublicKeyHex) */
  app.get('/api/crypto/public-key', async () => ({ ok: true, ed25519PublicKeyHex: store.publicKeyHex }));

  app.get('/api/state', async (req) => viewFor(grantsOf(req)));

  // ---------------- ops ----------------

  app.post('/api/ops/approve', async (req, reply) => {
    const g = grantsOf(req);
    if (!isOps(g)) return deny(reply, g);
    const b = body(req);
    const snapshot = store.snapshot();
    const plan = snapshot.proposedCampaign;
    // candidate + input revision: an approval reviewed on an older plan is stale (plan: stale_plan)
    const staleRevision = typeof b.inputRevision === 'number' && b.inputRevision !== snapshot.planRevision;
    // reviewed draft (#41): the operator's own terms replace the plan's targets in the availability check
    const hasTerms = b.terms !== undefined;
    const terms = hasTerms ? parseOfferTerms(b.terms) : null;
    if (hasTerms && !terms) {
      reply.code(400);
      return withState({ ok: false, reason: 'INVALID_TERMS', code: 'invalid_terms' }, g);
    }
    if (!plan || staleRevision || plan.status !== 'proposed' || b.campaignId !== plan.campaignId ||
        b.cap !== plan.totalCap || plan.expiresAtMs <= snapshot.serverTimeMs ||
        (terms && terms.baseCampaignId !== plan.campaignId) ||
        (!terms && plan.allocations.some((a) => {
          const v = snapshot.venues[a.venueId];
          return a.cap > 0 && (!v || v.opStatus !== 'open' || v.severity === 'outage');
        }))) {
      reply.code(409);
      return withState({ ok: false, reason: 'STALE_PROPOSAL', code: 'stale_plan' }, g);
    }
    if (terms) {
      const r = store.approveReviewedCampaign(terms);
      if (!r.ok) reply.code(r.reason === 'STALE_PROPOSAL' ? 409 : 422);
      else demoLife?.hold();
      return withState({ ok: r.ok, reason: r.reason, errors: r.errors, campaignId: r.campaign?.campaignId }, g);
    }
    const tierRaw = b.fixedEurTier;
    const fixedEurTier =
      tierRaw === 0 || tierRaw === 1 || tierRaw === 2 || tierRaw === 3 ? (tierRaw as 0 | 1 | 2 | 3) : undefined;
    const r = store.approveCampaign(undefined, fixedEurTier);
    demoLife?.hold();
    return withState({ ok: r.ok, reason: r.reason }, g);
  });

  // Estimated arrivals for one bar (#43): staff of that bar only, timing data only.
  app.get('/api/staff/arrivals', async (req, reply) => {
    const g = grantsOf(req);
    const venueId = str((req.query as Record<string, unknown>)?.venueId);
    const view = venueId ? staffArrivalsView(g, store.arrivalsFor(venueId)) : null;
    if (!view) return deny(reply, g);
    reply.header('cache-control', 'no-store');
    return { ok: true, ...view };
  });

  app.get('/api/ops/scan-conflicts', async (req, reply) => {
    const g = grantsOf(req);
    if (!isOps(g)) return deny(reply, g);
    return { ok: true, conflicts: store.listScanConflicts() };
  });

  app.post('/api/ops/scan-conflicts/:id/resolve', async (req, reply) => {
    const g = grantsOf(req);
    if (!isOps(g)) return deny(reply, g);
    const id = str((req.params as Record<string, unknown>)?.id);
    const res = str(body(req).resolution);
    if (res !== 'keep_original' && res !== 'void_duplicate') {
      reply.code(400);
      return { ok: false, error: 'INVALID_RESOLUTION' };
    }
    const ok = store.resolveScanConflict(id, res);
    if (!ok) reply.code(404);
    return { ok, conflicts: store.listScanConflicts() };
  });

  app.post('/api/ops/terminal-feed', async (req, reply) => {
    const g = grantsOf(req);
    // a till that sends sentAtMs gets its clock moved onto server time, like redeem and friction
    const b = onServerClock(body(req));
    const venueId = str(b.venueId);
    if (!isOps(g) && !canStaffVenue(g, venueId)) return deny(reply, g);
    const num = (x: unknown) => (typeof x === 'number' ? x : undefined);
    const r = store.ingestTerminalFeed({
      venueId,
      completedOrdersPerMin: num(b.completedOrdersPerMin),
      posStatus: b.posStatus === 'fault' ? 'fault' : b.posStatus === 'ok' ? 'ok' : undefined,
      observedAtMs: num(b.observedAtMs),
    });
    if (!r.ok) reply.code(400);
    else {
      // #45: served totals need till counters; same clock clamp as the store
      const nowMs = Date.now();
      const at = num(b.observedAtMs);
      staffStats.record({
        venueId,
        // a till clock far in the past (dead RTC, 1970) counts as now, not as a decades-long gap
        atMs: at !== undefined && Number.isFinite(at) && at > nowMs - 18 * 3_600_000 ? Math.min(at, nowMs + 5_000) : nowMs,
        completedOrdersPerMin: num(b.completedOrdersPerMin),
        completedOrdersTotal: num(b.completedOrdersTotal),
        customersServedTotal: num(b.customersServedTotal),
      });
    }
    return withState(r, g);
  });

  app.post('/api/ops/set-end', async (req, reply) => {
    const g = grantsOf(req);
    if (!isOps(g)) return deny(reply, g);
    const b = body(req);
    const r = store.reportSetEnd({
      delayMin: typeof b.delayMin === 'number' ? b.delayMin : undefined,
      actualSetEndSimSec: typeof b.actualSetEndSimSec === 'number' ? b.actualSetEndSimSec : undefined,
    });
    return withState(r, g);
  });

  // Live gate attendance (issue #84): aggregate counts only; without a feed the demo ramp is shown as simulated
  app.get('/api/ops/attendance', async (req, reply) => {
    const g = grantsOf(req);
    if (!isOps(g)) return deny(reply, g);
    return { ok: true, attendance: store.attendanceSnapshot() };
  });

  app.post('/api/ops/attendance', async (req, reply) => {
    const g = grantsOf(req);
    if (!isOps(g)) return deny(reply, g);
    const r = store.setAttendance(req.body);
    if (!r.ok) reply.code(400);
    return r;
  });

  app.post('/api/ops/observations', async (req, reply) => {
    const g = grantsOf(req);
    if (!isOps(g)) return deny(reply, g);
    const result = store.observeQueue(req.body);
    if (!result.ok) reply.code(400);
    return result;
  });

  app.post('/api/v1/observations/batch', async (req, reply) => {
    const g = grantsOf(req);
    if (!g) return deny(reply, g);
    const b = body(req);
    const items = Array.isArray(b.observations) ? b.observations : [];
    if (items.length === 0) {
      reply.code(400);
      return { ok: false, error: 'EMPTY_BATCH', results: [] };
    }
    const results: Array<{ status: string; reason?: string; eventId?: string }> = [];
    let accepted = 0;
    for (const raw of items.slice(0, 50)) {
      if (!raw || typeof raw !== 'object') {
        results.push({ status: 'rejected', reason: 'BAD_BODY' });
        continue;
      }
      const o = raw as Record<string, unknown>;
      const venueId = str(o.venueId);
      const eventId = str(o.eventId);
      if (!isOps(g) && !canStaffVenue(g, venueId)) {
        results.push({ status: 'forbidden', reason: 'VENUE_SCOPE', eventId });
        continue;
      }
      const kind = str(o.kind);
      const fixed = kind === 'fixed_camera_count';
      if (fixed && g.demo) {
        results.push({ status: 'forbidden', reason: 'LOGIN_REQUIRED', eventId });
        continue;
      }
      const source = kind === 'manual_count' ? 'manual' : fixed || kind === 'camera_count' ? 'camera' : str(o.source);
      if (source === 'camera' && (fixed || o.quality !== undefined) && o.quality !== 'good') {
        results.push({ status: 'rejected', reason: 'WEAK_CAMERA', eventId });
        continue;
      }
      const observedAtMs = typeof o.observedAt === 'number' ? o.observedAt : Number(o.observedAtMs);
      const r = store.observeQueue(
        {
          eventId,
          venueId,
          kind: 'queue_count',
          source,
          value: o.value,
          observedAtMs,
        },
        { deferRefresh: true, fixedCameraId: fixed ? str(o.sourceId) : undefined },
      );
      if (r.ok && !r.duplicate) accepted++;
      if (r.ok) {
        results.push({ status: r.duplicate ? 'duplicate' : 'accepted', eventId });
      } else {
        results.push({ status: 'rejected', reason: r.error ?? 'REJECTED', eventId });
      }
    }
    // One twin run for the whole batch, not one per count.
    if (accepted > 0) store.refreshAfterObservations();
    return { ok: true, cursor: store.currentPlanRevision, results };
  });

  /** Demo conductor: loopback demo run, or ops with RADAR_DEMO_CONTROLS=on */
  app.post('/api/conductor', async (req, reply) => {
    const g = grantsOf(req);
    if (!sessions.canDemo(g)) return deny(reply, g, 'DEMO_ONLY');
    const b = body(req);
    const { action, ...extra } = b;
    demoLife?.hold();
    const r = store.conductor(str(action) as ConductorAction, extra);
    if (!r.ok && r.error === 'UNKNOWN_ACTION') reply.code(400);
    return withState(r, g);
  });

  /** Simulated timeline: speed (sim s per real s) and pause. Same gate as the demo conductor. */
  app.post('/api/sim/speed', async (req, reply) => {
    const g = grantsOf(req);
    if (!sessions.canDemo(g)) return deny(reply, g, 'DEMO_ONLY');
    const b = body(req);
    const r = store.setSimSpeed(
      typeof b.speed === 'number' ? b.speed : undefined,
      typeof b.paused === 'boolean' ? b.paused : undefined,
    );
    if (!r.ok) reply.code(400);
    return withState(r, g);
  });

  /** Simulated timeline: jump forward to `toSimMin` (minutes since 22:55). Forward only. */
  app.post('/api/sim/skip', async (req, reply) => {
    const g = grantsOf(req);
    if (!sessions.canDemo(g)) return deny(reply, g, 'DEMO_ONLY');
    const b = body(req);
    const r = store.skipSim(typeof b.toSimMin === 'number' ? b.toSimMin : NaN);
    if (!r.ok) reply.code(400);
    return withState(r, g);
  });

  app.post('/api/twin/what-if', async (req, reply) => {
    const g = grantsOf(req);
    if (!isOps(g)) return deny(reply, g);
    const b = body(req);
    const inputRevision = store.currentPlanRevision;
    const r = store.whatIf({
      setDelayMin: Number(b.setDelayMin ?? 0),
      ambientTempC: Number(b.ambientTempC ?? 27),
      brokenVenueId: typeof b.brokenVenueId === 'string' && b.brokenVenueId ? b.brokenVenueId : null,
    });
    // private scenario: returned to this operator only, never published to the live state
    return { ok: true, scenarioId: `scn-${inputRevision}-${randomBytes(4).toString('hex')}`, inputRevision, ...r };
  });

  app.post('/api/copilot/query', async (req, reply) => {
    const g = grantsOf(req);
    if (!isOps(g)) return deny(reply, g);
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

  // ---------------- fans ----------------

  /** Fan routes act as the session's fan identity; a body deviceId is ignored. */
  const fanOf = (req: FastifyRequest, reply: FastifyReply): Grants | null => {
    const g = grantsOf(req);
    if (!g) reply.code(401);
    return g;
  };
  const noSession = { ok: false, error: 'NO_SESSION', reason: 'NO_SESSION' };

  app.get('/api/rewards', async (req, reply) => {
    const g = fanOf(req, reply);
    if (!g) return noSession;
    return { ok: true, ...store.rewards.view(g.fanId, Date.now()) };
  });

  app.post('/api/challenges/enroll', async (req, reply) => {
    const g = fanOf(req, reply);
    if (!g) return noSession;
    return store.rewards.enroll(g.fanId, Date.now());
  });

  app.post('/api/challenges/stamps', async (req, reply) => {
    const g = grantsOf(req);
    const { station, code } = body(req);
    if (station !== 'refill' && station !== 'photo') {
      return reply.code(400).send({ ok: false, error: 'BAD_STATION' });
    }
    if (!g || !(g.demo || g.venues.includes('*') || g.venues.includes(station))) {
      return deny(reply, g, 'STATION_FORBIDDEN');
    }
    return store.rewards.stamp(station, str(code), Date.now());
  });

  app.get('/api/ops/rewards', async (req, reply) => {
    const g = grantsOf(req);
    if (!isOps(g)) return deny(reply, g);
    return { ok: true, ...store.rewards.totals() };
  });

  // #37: time-series + totals for /ops/analytics; counts and euros only, no fan, device or pass details
  app.get('/api/ops/analytics', async (req, reply) => {
    const g = grantsOf(req);
    if (!isOps(g)) return deny(reply, g);
    const q = (req.query ?? {}) as Record<string, unknown>;
    const report = store.analytics.report({ range: str(q.range), day: str(q.day), venueId: str(q.venue), campaignId: str(q.campaign) }, Date.now(), festivalDay);
    return { ok: true, report };
  });

  app.get('/api/ops/reports', async (req, reply) => {
    const g = grantsOf(req);
    if (!isOps(g)) return deny(reply, g);
    return { ok: true, reports: store.reports.list() };
  });

  /** Ops decision review for one festival operating day (default: today's) */
  app.get('/api/ops/decision-review', async (req, reply) => {
    const g = grantsOf(req);
    if (!isOps(g)) return deny(reply, g);
    const day = (req.query as { day?: string }).day;
    if (day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return reply.code(400).send({ ok: false, error: 'BAD_DAY' });
    return { ok: true, ...store.decisions.review(day, Date.now()) };
  });

  app.get('/api/ops/reports/:campaignId', async (req, reply) => {
    const g = grantsOf(req);
    if (!isOps(g)) return deny(reply, g);
    const { campaignId } = req.params as { campaignId: string };
    const raw = (req.query as { version?: string }).version;
    if (raw !== undefined && raw !== '1' && raw !== '2') return reply.code(400).send({ ok: false, error: 'BAD_VERSION' });
    const report = store.reports.get(campaignId, raw ? Number(raw) : undefined);
    if (!report) return reply.code(404).send({ ok: false, error: 'NOT_FOUND' });
    return { ok: true, report };
  });

  // Arrival pause (#21): the pass owner's opt-in GPS fix. The fix is judged and dropped; nothing is shared.
  const arrivalLastMs = new Map<string, number>();
  app.post('/api/vouchers/arrival', async (req, reply) => {
    const g = fanOf(req, reply);
    if (!g) return noSession;
    const b = body(req);
    const t = Date.now();
    if (t - (arrivalLastMs.get(g.fanId) ?? 0) < 4_000) {
      reply.code(429);
      return { ok: false, error: 'RATE_LIMITED' };
    }
    arrivalLastMs.set(g.fanId, t);
    if (arrivalLastMs.size > 20_000) arrivalLastMs.clear();
    const n = (x: unknown) => (typeof x === 'number' ? x : NaN);
    const r = store.reportArrival(g.fanId, str(b.voucherId), { lat: n(b.lat), lng: n(b.lng), accuracyM: n(b.accuracyM) });
    if (!r.ok) reply.code(r.error === 'NOT_FOUND' ? 404 : 409);
    return r;
  });

  app.post('/api/vouchers/claim', async (req, reply) => {
    const g = fanOf(req, reply);
    if (!g) return noSession;
    const b = body(req);
    const key = str(b.idempotencyKey).slice(0, 160);
    const r = store.claim({
      deviceId: g.fanId,
      venueId: str(b.venueId) || undefined,
      partySize: typeof b.partySize === 'number' ? b.partySize : undefined,
      squadId: str(b.squadId) || undefined,
      // The store binds successful retries to this fan and persists the result.
      idempotencyKey: key || undefined,
      // a real Squad needs every member's consent to this exact bar (see /api/squads/rally)
      requireConsent: true,
      ageBand: str(b.ageBand) || undefined,
    });
    if (r.reason === 'STORE_UNAVAILABLE') reply.code(503);
    return withState(filterVouchersForFan(r, g.fanId), g);
  });

  app.post('/api/squads', async (req, reply) => {
    const g = fanOf(req, reply);
    if (!g) return noSession;
    const b = body(req);
    const r = store.createSquad(g.fanId, str(b.displayName), str(b.ageBand) || undefined);
    const state = viewFor(g);
    return { ...r, squad: r.squad && state.squads[r.squad.squadId], state };
  });

  // Join codes are 6 characters: cap wrong guesses per fan and across the server, so codes can't be swept.
  const joinMisses = new Map<string, number[]>();
  let joinMissesAll: number[] = [];
  app.post('/api/squads/join', async (req, reply) => {
    const g = fanOf(req, reply);
    if (!g) return noSession;
    const t = Date.now();
    const mine = (joinMisses.get(g.fanId) ?? []).filter((x) => t - x < 60_000);
    joinMissesAll = joinMissesAll.filter((x) => t - x < 60_000);
    if (mine.length >= 10 || joinMissesAll.length >= 600) {
      reply.code(429);
      return { ok: false, error: 'RATE_LIMITED' };
    }
    const b = body(req);
    const r = store.joinSquad(g.fanId, str(b.joinCode), str(b.displayName), str(b.ageBand) || undefined);
    if (r.error === 'NOT_FOUND') {
      mine.push(t);
      joinMissesAll.push(t);
      if (joinMisses.size > 5000) joinMisses.clear();
      joinMisses.set(g.fanId, mine);
    }
    const state = viewFor(g);
    return { ...r, squad: r.squad && state.squads[r.squad.squadId], state };
  });

  app.post('/api/squads/stop-sharing', async (req, reply) => {
    const g = fanOf(req, reply);
    if (!g) return noSession;
    const r = store.stopSharing(g.fanId, str(body(req).squadId));
    if (!r.ok) reply.code((r as { error?: string }).error === 'STORE_UNAVAILABLE' ? 503 : 403);
    return withState(r, g);
  });

  app.post('/api/squads/leave', async (req, reply) => {
    const g = fanOf(req, reply);
    if (!g) return noSession;
    const b = body(req);
    return withState(store.leaveSquad(g.fanId, str(b.squadId)), g);
  });

  /** Demo: add mock friends to the caller's Squad and keep a Campaign running for it. Same switch as the fan seed (RADAR_FAN_DEMO), or a demo session. */
  app.post('/api/squads/demo-friends', async (req, reply) => {
    const g = fanOf(req, reply);
    if (!g) return noSession;
    if (!fanDemo && !sessions.canDemo(g)) return deny(reply, g, 'DEMO_ONLY');
    const r = store.addDemoFriends(g.fanId, str(body(req).squadId));
    if (!r.ok) reply.code(403);
    return withState(r, g);
  });

    /** Squad Rally consent: ?squadId= -> RallyView (counts + the caller's own consent only). */
  app.get('/api/squads/rally', async (req, reply) => {
    const g = fanOf(req, reply);
    if (!g) return noSession;
    const v = store.rallyView(g.fanId, str(((req.query ?? {}) as Record<string, unknown>).squadId));
    if (v.reason === 'NOT_A_MEMBER') reply.code(403);
    return v;
  });

  /** Body { squadId, venueId, fromZoneId?, quoteId?, vote? } confirms (vote: true sends a voting invite); { squadId, quoteId, ballot } votes; { squadId, withdraw: true } takes it back. -> RallyView */
  app.post('/api/squads/rally', async (req, reply) => {
    const g = fanOf(req, reply);
    if (!g) return noSession;
    const b = body(req);
    const squadId = str(b.squadId);
    const v = b.withdraw === true
      ? store.rallyWithdraw(g.fanId, squadId)
      : typeof b.ballot === 'string'
        ? store.rallyVote(g.fanId, squadId, { quoteId: str(b.quoteId), venueId: str(b.ballot) })
        : store.rallyConfirm(g.fanId, squadId, {
            venueId: str(b.venueId),
            fromZoneId: str(b.fromZoneId) || undefined,
            quoteId: str(b.quoteId) || undefined,
            vote: b.vote === true,
          });
    if (v.reason === 'NOT_A_MEMBER') reply.code(403);
    return v;
  });

  app.post('/api/squads/ping', async (req, reply) => {
    const g = fanOf(req, reply);
    if (!g) return noSession;
    const b = body(req);
    const squadId = str(b.squadId);
    const state = store.snapshot();
    if (!isSquadMember(state, squadId, g.fanId)) {
      reply.code(403);
      return withState({ ok: false, error: 'NOT_A_MEMBER' }, g);
    }
    const squad = state.squads[squadId];
    const sender = squad.members.find((m) => m.memberId === g.fanId)!;
    const target = squad.members.find((m) =>
      (g.demo ? m.memberId : sessions.peerId(squadId, m.memberId)) === str(b.targetMemberId));
    if (!target) return { ok: false, error: 'NO_TARGET' };
    const result = store.pingMember(squadId, target.memberId, sender.displayName);
    return withState({ ok: result.ok, error: result.error }, g);
  });

  app.post('/api/checkins', async (req, reply) => {
    const g = fanOf(req, reply);
    if (!g) return noSession;
    const b = body(req);
    const r = store.checkin({
      deviceId: g.fanId,
      zoneId: str(b.zoneId),
      posterId: str(b.posterId) || undefined,
      sig: str(b.sig) || undefined,
      squadId: str(b.squadId) || undefined,
      source: str(b.source) || undefined,
      clientTsMs: typeof b.clientTsMs === 'number' ? b.clientTsMs : undefined,
    });
    // 429 keeps the item in the client outbox for a later retry; other rejections are final
    if (r.error === 'RATE_LIMITED') reply.code(429);
    if (r.error === 'STORE_UNAVAILABLE') reply.code(503);
    return withState(r, g);
  });

  /** Demo "Scanează QR": a server-signed Zone poster link. Body { zoneId, posterId? }. Demo sessions only. */
  app.post('/api/checkins/poster-link', async (req, reply) => {
    const g = grantsOf(req);
    if (!sessions.canDemo(g)) return deny(reply, g, 'DEMO_ONLY');
    const b = body(req);
    const r = store.posterLink(str(b.zoneId), str(b.posterId) || undefined);
    if (!r.ok) reply.code(400);
    return r;
  });

  /** Same, as GET ?zoneId=&posterId= (what the fan app's demo button calls). Demo sessions only. */
  app.get('/api/demo/poster-link', async (req, reply) => {
    const g = grantsOf(req);
    if (!sessions.canDemo(g)) return deny(reply, g, 'DEMO_ONLY');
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

  /** Venue problem reports (POS down, stock out...) move outage odds and alerts: staff and ops only, never fans. */
  app.post('/api/friction', async (req, reply) => {
    const g = grantsOf(req);
    const b = onServerClock(body(req));
    const venueId = str(b.venueId);
    if (!g || (!isOps(g) && !canStaffVenue(g, venueId))) return deny(reply, g);
    const clientTsMs = typeof b.clientTsMs === 'number' && Number.isFinite(b.clientTsMs) ? b.clientTsMs : undefined;
    return withState(store.friction({ deviceId: g.fanId, venueId, code: str(b.code) as FrictionCode, clientTsMs }), g);
  });

  // ---------------- staff ----------------

  /** Staff redeem only from a signed QR payload or a rate-limited short code, never a bare voucher ID. */
  /**
   * A till's clock can be off. When it says when it sent the request (sentAtMs), move its own
   * timestamps onto server time: a scan made 2 s before sending happened 2 s before now here.
   */
  function onServerClock(b: Body): Body {
    const sent = b.sentAtMs;
    if (typeof sent !== 'number' || !Number.isFinite(sent)) return b;
    const delta = Date.now() - sent;
    if (Math.abs(delta) > 86_400_000) return b;
    const shift = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x + delta : x);
    return { ...b, redeemedAtMs: shift(b.redeemedAtMs), clientTsMs: shift(b.clientTsMs), observedAtMs: shift(b.observedAtMs) };
  }

  function toRedeem(b: Body): RedeemRequest {
    return {
      voucherId: undefined,
      shortCode: str(b.qrPayload) ? undefined : str(b.shortCode) || undefined,
      qrPayload: str(b.qrPayload) || undefined,
      venueId: str(b.venueId),
      method: b.method === 'short_code' ? 'short_code' : b.method === 'ed25519_qr' ? 'ed25519_qr' : undefined,
      redeemedAtMs: typeof b.redeemedAtMs === 'number' ? b.redeemedAtMs : undefined,
      offline: b.offline === true,
      clientTsMs: typeof b.clientTsMs === 'number' ? b.clientTsMs : undefined,
    };
  }

  /** Venue scope + credential checks, then a staff-shaped (holder-free) result. */
  function redeemAs(g: Grants | null, raw: Body): RedeemResult {
    const b = onServerClock(raw);
    const req = toRedeem(b);
    if (!g || !(g.demo || g.venues.includes('*') || g.venues.includes(req.venueId))) {
      return { ok: false, error: 'VENUE_FORBIDDEN' };
    }
    if (!req.qrPayload && !req.shortCode) return { ok: false, error: 'QR_OR_CODE_REQUIRED' };
    req.receipt = { principal: g.fanId, eventId: b.eventId, scannerSeq: b.scannerSeq, redeemedAtMs: b.redeemedAtMs };
    // Short codes are guessable: count the lookup before any store sees it, flash passes included.
    const codeOnly = !req.qrPayload && !req.voucherId && Boolean(req.shortCode);
    if (codeOnly && !store.shortCodeAllowed(req.venueId)) return { ok: false, error: 'RATE_LIMITED', outcome: 'retry' };
    // flash activation passes share the token format; anything else falls through to Vouchers
    const r = flash.redeem(req) ?? store.redeem(req, { shortCodeCounted: codeOnly });
    if (!r.voucher) return r;
    if (r.error === 'WRONG_VENUE' || !canStaffVenue(g, r.voucher.venueId)) {
      const { voucher: _drop, ...rest } = r;
      return rest;
    }
    return { ...r, voucher: staffVoucher(r.voucher) };
  }

  app.post('/api/staff/redeem', async (req, reply) => {
    const g = grantsOf(req);
    if (!hasStaff(g)) return deny(reply, g);
    const b = body(req);
    if (Array.isArray(b.batch)) {
      const items = (b.batch as unknown[]).slice(0, 500).map((x) => (x ?? {}) as Body);
      return withState({ ok: true, results: items.map((i) => redeemAs(g, i)) }, g);
    }
    const r = redeemAs(g, b);
    if (r.error === 'RATE_LIMITED') reply.code(429);
    else if (r.outcome === 'retry') reply.code(503);
    else if (r.error === 'VENUE_FORBIDDEN') reply.code(403);
    else if (r.error === 'QR_OR_CODE_REQUIRED') reply.code(400);
    return withState(r, g);
  });

  /** /staff demo panel tokens for one bar: ?venueId=sunset-bar -> { valid, tampered, wrongBar }. Demo sessions only. */
  app.get('/api/staff/demo-tokens', async (req, reply) => {
    const g = grantsOf(req);
    const q = (req.query ?? {}) as Record<string, unknown>;
    if (!sessions.canDemo(g) || !canStaffVenue(g, str(q.venueId))) return deny(reply, g, 'DEMO_ONLY');
    const r = store.demoTokens(str(q.venueId));
    if (!r.ok) reply.code(400);
    return r;
  });

  app.post('/api/staff/status', async (req, reply) => {
    const g = grantsOf(req);
    const b = body(req);
    if (!canStaffVenue(g, str(b.venueId))) return deny(reply, g, 'VENUE_FORBIDDEN');
    const allowed: VenueOperationalStatus[] = ['open', 'paused_ice', 'paused_pos', 'paused_manual', 'closed'];
    const op = b.opStatus as VenueOperationalStatus | undefined;
    const bands: StaffOverrideBand[] = ['none', 'green', 'amber', 'red'];
    const band = bands.includes(b.staffOverride as StaffOverrideBand) ? (b.staffOverride as StaffOverrideBand) : undefined;
    // opStatus may be left out only by a wait-band tap (keeps the current status)
    if ((op === undefined ? band === undefined : !allowed.includes(op)) || (b.staffOverride !== undefined && !band)) {
      reply.code(400);
      return { ok: false, error: 'INVALID_VENUE_STATUS' };
    }
    // issue #44: pause length (1–60 min) and stale-view guards
    const ifOp = b.ifOpStatus as VenueOperationalStatus | undefined;
    const ifStart = b.ifPauseStartedAtMs;
    if (
      (b.pauseMin !== undefined && (op !== 'paused_manual' || !isValidPauseMin(b.pauseMin))) ||
      (ifOp !== undefined && !allowed.includes(ifOp)) ||
      (ifStart !== undefined && ifStart !== null && typeof ifStart !== 'number')
    ) {
      reply.code(400);
      return { ok: false, error: b.pauseMin !== undefined ? 'INVALID_PAUSE_DURATION' : 'INVALID_VENUE_STATUS' };
    }
    const r = store.setVenueStatus(str(b.venueId), op, band, {
      minutes: b.pauseMin as number | undefined,
      ifOpStatus: ifOp,
      ifPauseStartedAtMs: ifStart as number | null | undefined,
    });
    if (r.error === 'PAUSE_CHANGED') reply.code(409);
    return withState(r, g);
  });

  // ---------------- feature modules ----------------
  // social: voluntary zone sharing + member inbox (no equivalent elsewhere); fan identity from the cookie
  registerSocialRoutes(app, { db: store.db.db, now: () => Date.now(), getSession: getFanSession });
  registerFanChatRoutes(app, { snapshot: () => store.snapshot() });
  registerStageSetRoutes(app, { db: store.db.db });
  // incrementality: deterministic squad A/B split + independent arrivals + honest "insufficient evidence" guard
  const incrementality = registerIncrementalityRoutes(app, {
    db: store.db.db,
    now: () => Date.now(),
    canReadOps: (req) => isOps(grantsOf(req)),
    canDemo: (req) => sessions.canDemo(grantsOf(req)),
    getSubjectId: (req) => {
      const g = grantsOf(req);
      if (!g) return null;
      const snap = store.snapshot();
      const sq = Object.values(snap.squads).find((s) => s.members.some((m) => m.memberId === g.fanId));
      return sq ? sq.squadId : g.fanId;
    },
    getMetrics: () => {
      const snap = store.snapshot();
      const c = snap.activeCampaign ?? snap.proposedCampaign;
      const noAction = snap.whatIfSummary.NO_ACTION?.originPeakWaitMin ?? 0;
      const capped = snap.whatIfSummary.CAPPED_VOUCHERS?.originPeakWaitMin ?? 0;
      return {
        activeCampaignId: c?.campaignId ?? 'default',
        settledOfferCostCents: Math.round((snap.kpis.sponsorDiscountSpendEur ?? 0) * 100),
        modeledMinutesSaved: Math.max(0, Math.round((noAction - capped) * Math.max(1, snap.kpis.fansShifted || 1))),
        shiftedPurchases: snap.kpis.verifiedRedemptions ?? 0,
      };
    },
  });

  // staff venue statistics (#45): served per minute and totals for one granted venue
  registerStaffStatsRoutes(app, { stats: staffStats, grantsOf, subscribe: (fn) => store.subscribe(fn) });

  // flash activations: short-lived sponsor activations near a jam (own module)
  registerFlashRoutes(app, { flash, store, grantsOf });

  // manual voucher campaigns: drafts, approval, scheduled activation (own module)
  registerCampaignDraftRoutes(app, { drafts: campaignDrafts, grantsOf });

  // demo autopilot: campaigns, claims, flash offers, A/B sample and moving demo friends. RADAR_DEMO_LIFE=off disables it.
  const demoLifeOn = envFlags.RADAR_DEMO_LIFE === 'on' || (envFlags.RADAR_DEMO_LIFE !== 'off' && !process.env.VITEST);
  if (demoLifeOn) {
    demoLife = createDemoLife({ store, flash, incrementality, manualPlanned: (withinMs) => campaignDrafts.plannedSoon(withinMs) });
    demoLife.start();
    app.addHook('onClose', async () => demoLife?.stop());
  }

  // ---------------- static PWA ----------------

  if ((opts.serveStatic ?? true) && fs.existsSync(path.join(DIST, 'index.html'))) {
    const noStoreFiles = new Set(['sw.js', 'registerSW.js', 'index.html', 'manifest.webmanifest']);
    await app.register(fastifyStatic, {
      root: DIST,
      wildcard: false,
      cacheControl: false,
      setHeaders(res, filePath) {
        const rel = path.relative(DIST, filePath).replace(/\\/g, '/');
        if (noStoreFiles.has(rel)) {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        } else if (rel.startsWith('assets/') || /^workbox-[^/]+\.js$/.test(rel)) {
          res.setHeader('Cache-Control', IS_PROD ? 'public, max-age=31536000, immutable' : 'no-cache');
        } else {
          res.setHeader('Cache-Control', IS_PROD ? 'public, max-age=3600' : 'no-cache');
        }
      },
    });
    app.setNotFoundHandler((req, reply) => {
      const pathname = req.url.split('?')[0];
      if (
        pathname.startsWith('/api') ||
        pathname.startsWith('/ws') ||
        pathname.startsWith('/assets/') ||
        pathname.startsWith('/vision/') ||
        /\.[a-z0-9]+$/i.test(pathname)
      ) {
        reply.code(404).send({ ok: false, error: 'NOT_FOUND' });
        return;
      }
      reply.header('cache-control', 'no-cache, no-store, must-revalidate').sendFile('index.html');
    });
  }

  return { app, store };
}
