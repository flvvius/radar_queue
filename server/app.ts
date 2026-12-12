/**
 * Queue Radar app: Fastify 5, WebSocket /ws (primary), SSE /api/stream
 * (fallback), REST /api/*, and optionally the built PWA from dist/.
 * Used by server/index.ts (long-running Node) and api/index.ts (Vercel Function).
 */
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FrictionCode, StaffOverrideBand, VenueOperationalStatus } from '../src/engine/types.js';
import { LLM_REFINE_TIMEOUT_MS, runCopilot } from '../src/engine/copilot-engine.js';
import { llmConfigured, rephraseWithClaude } from './copilot-llm.js';
import { RadarStore, type ConductorAction, type RedeemRequest, type ServerMessage } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(__dirname, '..', 'dist');
const IS_PROD = process.env.NODE_ENV === 'production';

export interface BuiltApp {
  app: FastifyInstance;
  store: RadarStore;
}

export async function buildApp(opts: { serveStatic?: boolean } = {}): Promise<BuiltApp> {
  const store = new RadarStore();
  const startedAt = Date.now();

  const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'warn' }, bodyLimit: 1_048_576 });

  await app.register(cors, { origin: true });
  await app.register(websocket);

  type Body = Record<string, unknown>;
  const body = (req: { body: unknown }): Body => (req.body && typeof req.body === 'object' ? (req.body as Body) : {});
  const str = (x: unknown): string => (typeof x === 'string' ? x : '');
  const withState = <T extends object>(r: T) => ({ ...r, state: store.snapshot() });

  // ---------------- realtime ----------------

  app.get('/ws', { websocket: true }, (socket) => {
    const send = (msg: ServerMessage) => {
      if (socket.readyState === 1) socket.send(JSON.stringify(msg));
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
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'access-control-allow-origin': '*',
    });
    const write = (msg: ServerMessage) => res.write(`data: ${JSON.stringify(msg)}\n\n`);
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
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    tick: store.snapshot().tick,
    db: store.db.file,
    llm: llmConfigured() ? 'claude-haiku-5-5 (fallback: deterministic)' : 'deterministic',
  }));

  /** Ed25519 public key for offline Voucher checks (also in every snapshot as ed25519PublicKeyHex) */
  app.get('/api/crypto/public-key', async () => ({ ok: true, ed25519PublicKeyHex: store.publicKeyHex }));

  app.get('/api/state', async () => store.snapshot());

  // ---------------- ops ----------------

  app.post('/api/ops/approve', async (req) => {
    const b = body(req);
    const cap = typeof b.cap === 'number' ? b.cap : undefined;
    const r = store.approveCampaign(cap);
    return withState({ ok: r.ok, reason: r.reason });
  });

  app.post('/api/conductor', async (req, reply) => {
    const b = body(req);
    const { action, ...extra } = b;
    const r = store.conductor(str(action) as ConductorAction, extra);
    if (!r.ok && r.error === 'UNKNOWN_ACTION') reply.code(400);
    return withState(r);
  });

  app.post('/api/twin/what-if', async (req) => {
    const b = body(req);
    const r = store.whatIf({
      setDelayMin: Number(b.setDelayMin ?? 0),
      ambientTempC: Number(b.ambientTempC ?? 27),
      brokenVenueId: typeof b.brokenVenueId === 'string' && b.brokenVenueId ? b.brokenVenueId : null,
    });
    return withState({ ok: true, ...r });
  });

  app.post('/api/copilot/query', async (req) => {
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

  app.post('/api/vouchers/claim', async (req) => {
    const b = body(req);
    const r = store.claim({
      deviceId: str(b.deviceId),
      venueId: str(b.venueId) || undefined,
      partySize: typeof b.partySize === 'number' ? b.partySize : undefined,
      squadId: str(b.squadId) || undefined,
      idempotencyKey: str(b.idempotencyKey) || undefined,
    });
    return withState(r);
  });

  app.post('/api/squads', async (req) => {
    const b = body(req);
    return withState(store.createSquad(str(b.deviceId), str(b.displayName), str(b.ageBand) || undefined));
  });

  app.post('/api/squads/join', async (req) => {
    const b = body(req);
    return withState(store.joinSquad(str(b.deviceId), str(b.joinCode), str(b.displayName), str(b.ageBand) || undefined));
  });

  app.post('/api/squads/leave', async (req) => {
    const b = body(req);
    return withState(store.leaveSquad(str(b.deviceId), str(b.squadId)));
  });

  app.post('/api/squads/ping', async (req) => {
    const b = body(req);
    return withState(store.pingMember(str(b.squadId), str(b.targetMemberId), str(b.fromName)));
  });

  app.post('/api/checkins', async (req, reply) => {
    const b = body(req);
    const r = store.checkin({
      deviceId: str(b.deviceId),
      zoneId: str(b.zoneId),
      posterId: str(b.posterId) || undefined,
      sig: str(b.sig) || undefined,
      squadId: str(b.squadId) || undefined,
      source: str(b.source) || undefined,
      clientTsMs: typeof b.clientTsMs === 'number' ? b.clientTsMs : undefined,
    });
    // 429 keeps the item in the client outbox for a later retry; other rejections are final
    if (r.error === 'RATE_LIMITED') reply.code(429);
    return withState(r);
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

  app.post('/api/friction', async (req) => {
    const b = body(req);
    return withState(
      store.friction({ deviceId: str(b.deviceId), venueId: str(b.venueId), code: str(b.code) as FrictionCode }),
    );
  });

  // ---------------- staff ----------------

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
    };
  }

  app.post('/api/staff/redeem', async (req, reply) => {
    const b = body(req);
    if (Array.isArray(b.batch)) {
      const items = (b.batch as unknown[]).slice(0, 500).map((x) => toRedeem((x ?? {}) as Body));
      return withState(store.redeemBatch(items));
    }
    const r = store.redeem(toRedeem(b));
    if (r.error === 'RATE_LIMITED') reply.code(429);
    return withState(r);
  });

  /** /staff demo panel tokens for one bar: ?venueId=sunset-bar -> { valid, tampered, wrongBar } */
  app.get('/api/staff/demo-tokens', async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const r = store.demoTokens(str(q.venueId));
    if (!r.ok) reply.code(400);
    return r;
  });

  app.post('/api/staff/status', async (req) => {
    const b = body(req);
    const allowed: VenueOperationalStatus[] = ['open', 'paused_ice', 'paused_pos', 'paused_manual'];
    const op = allowed.includes(b.opStatus as VenueOperationalStatus) ? (b.opStatus as VenueOperationalStatus) : 'paused_manual';
    const bands: StaffOverrideBand[] = ['none', 'green', 'amber', 'red'];
    const band = bands.includes(b.staffOverride as StaffOverrideBand) ? (b.staffOverride as StaffOverrideBand) : undefined;
    return withState(store.setVenueStatus(str(b.venueId), op, band));
  });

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
