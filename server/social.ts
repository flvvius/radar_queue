/**
 * Voluntary zone sharing + in-app check-in inbox (IMPLEMENTATION_PLAN "Social features").
 *
 * Separate data path from venue/claim state: own `social_*` tables, own routes under
 * /api/v1/social/*, fan sessions only. Nothing here feeds sponsor reports, claims or
 * forecasts, and purchases never publish a location (only explicit check-ins do).
 *
 * Invariants:
 *  - Sharing defaults OFF. A new member's location is unknown until they check in.
 *  - Each sharing change, leave or rejoin bumps the member's epoch; a check-in carries the
 *    epoch it was made under, so an old queued/replayed event can never resurrect a zone.
 *  - Observations older than 30 min, or older than the latest accepted one, are dropped.
 *  - Accepting a check-in upserts the latest zone and inserts one inbox row per eligible
 *    recipient in the same transaction; (event_id, recipient) is unique, so retries are no-ops.
 */
import { createHash, randomInt } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

export const CHECKIN_MAX_AGE_MS = 30 * 60_000;
export const INVITE_TTL_MS = 2 * 3600_000;
export const SQUAD_TTL_MS = 12 * 3600_000;
export const SQUAD_MAX_MEMBERS = 8;
const INBOX_PAGE = 200;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Named zones a fan can check in at. Mirrors FAN_ZONES in src/features/attendee/fan-format.ts. */
export const SOCIAL_ZONE_IDS = ['zona-arena', 'zona-plaja', 'zona-promenada'] as const;

export type CheckinStatus = 'accepted' | 'duplicate' | 'superseded' | 'expired' | 'revoked' | 'invalid';

export interface SocialSession {
  role: string;
  subjectId: string;
}

export interface SocialDeps {
  db: DatabaseSync;
  now: () => number;
  getSession: (req: FastifyRequest) => SocialSession | null;
  /** Override accepted zone ids (defaults to SOCIAL_ZONE_IDS). */
  zoneIds?: readonly string[];
}

export interface CheckinInput {
  eventId: string;
  squadId: string;
  zoneId: string;
  observedAtMs: number;
  epoch: number;
}

export interface InboxEntry {
  seq: number;
  eventId: string;
  kind: 'checkin' | 'removal';
  squadId: string;
  memberKey: string;
  pseudonym: string;
  zoneId: string | null;
  observedAtMs: number;
  ageMs: number;
  /** Show a toast for this entry (false when muted or already expired). */
  toast: boolean;
}

interface MemberRow {
  squad_id: string;
  subject_id: string;
  member_key: string;
  pseudonym: string;
  sharing: number;
  muted: number;
  epoch: number;
  active: number;
  zone_id: string | null;
  observed_ms: number | null;
}

interface SquadRow {
  squad_id: string;
  invite_hash: string | null;
  invite_expires_ms: number;
  expires_ms: number;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const normCode = (c: string) => c.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');

export function migrateSocial(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS social_squads (
      squad_id TEXT PRIMARY KEY,
      invite_hash TEXT,
      invite_expires_ms INTEGER NOT NULL,
      created_ms INTEGER NOT NULL,
      expires_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS social_squads_invite ON social_squads(invite_hash);
    CREATE TABLE IF NOT EXISTS social_members (
      squad_id TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      member_key TEXT NOT NULL,
      pseudonym TEXT NOT NULL,
      sharing INTEGER NOT NULL DEFAULT 0,
      muted INTEGER NOT NULL DEFAULT 0,
      epoch INTEGER NOT NULL DEFAULT 1,
      active INTEGER NOT NULL DEFAULT 1,
      zone_id TEXT,
      observed_ms INTEGER,
      joined_ms INTEGER NOT NULL,
      PRIMARY KEY (squad_id, subject_id)
    );
    CREATE TABLE IF NOT EXISTS social_checkins (
      subject_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      squad_id TEXT NOT NULL,
      zone_id TEXT NOT NULL,
      observed_ms INTEGER NOT NULL,
      received_ms INTEGER NOT NULL,
      status TEXT NOT NULL,
      PRIMARY KEY (subject_id, event_id)
    );
    CREATE TABLE IF NOT EXISTS social_inbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      squad_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      member_key TEXT NOT NULL,
      pseudonym TEXT NOT NULL,
      zone_id TEXT,
      observed_ms INTEGER NOT NULL,
      toast INTEGER NOT NULL,
      created_ms INTEGER NOT NULL,
      UNIQUE (event_id, recipient)
    );
    CREATE INDEX IF NOT EXISTS social_inbox_recipient ON social_inbox(recipient, seq);
  `);
}

/** Pure intake decision for one check-in (no writes). */
export function classifyCheckin(
  item: CheckinInput,
  member: Pick<MemberRow, 'active' | 'sharing' | 'epoch' | 'observed_ms'> | undefined,
  squadExpiresMs: number | undefined,
  nowMs: number,
  knownZone: boolean,
): Exclude<CheckinStatus, 'duplicate'> {
  if (!knownZone || !Number.isFinite(item.observedAtMs)) return 'invalid';
  if (!member || squadExpiresMs === undefined || !member.active || !member.sharing || member.epoch !== item.epoch) return 'revoked';
  if (squadExpiresMs <= nowMs) return 'expired';
  if (nowMs - item.observedAtMs > CHECKIN_MAX_AGE_MS) return 'expired';
  if (member.observed_ms !== null && member.observed_ms >= item.observedAtMs) return 'superseded';
  return 'accepted';
}

export class SocialService {
  private readonly zones: ReadonlySet<string>;

  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
    zoneIds: readonly string[] = SOCIAL_ZONE_IDS,
  ) {
    this.zones = new Set(zoneIds);
    migrateSocial(db);
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  private squad(squadId: string): SquadRow | undefined {
    return this.db.prepare('SELECT * FROM social_squads WHERE squad_id = ?').get(squadId) as SquadRow | undefined;
  }

  private member(squadId: string, subjectId: string): MemberRow | undefined {
    return this.db
      .prepare('SELECT * FROM social_members WHERE squad_id = ? AND subject_id = ?')
      .get(squadId, subjectId) as MemberRow | undefined;
  }

  private activeMember(squadId: string, subjectId: string): MemberRow | undefined {
    const m = this.member(squadId, subjectId);
    const s = this.squad(squadId);
    return m && m.active && s && s.expires_ms > this.now() ? m : undefined;
  }

  private newInvite(squadId: string): { inviteCode: string; inviteExpiresAtMs: number } {
    let code = '';
    for (let i = 0; i < 6; i++) code += CROCKFORD[randomInt(32)];
    const inviteExpiresAtMs = this.now() + INVITE_TTL_MS;
    this.db
      .prepare('UPDATE social_squads SET invite_hash = ?, invite_expires_ms = ? WHERE squad_id = ?')
      .run(sha(code), inviteExpiresAtMs, squadId);
    return { inviteCode: code, inviteExpiresAtMs };
  }

  private insertMember(squadId: string, subjectId: string, pseudonym: string, epoch: number) {
    this.db
      .prepare(
        `INSERT INTO social_members (squad_id, subject_id, member_key, pseudonym, sharing, muted, epoch, active, zone_id, observed_ms, joined_ms)
         VALUES (?, ?, ?, ?, 0, 0, ?, 1, NULL, NULL, ?)
         ON CONFLICT(squad_id, subject_id) DO UPDATE SET pseudonym = excluded.pseudonym, sharing = 0, muted = 0,
           epoch = excluded.epoch, active = 1, zone_id = NULL, observed_ms = NULL, joined_ms = excluded.joined_ms`,
      )
      .run(squadId, subjectId, sha(`${squadId}:${subjectId}`).slice(0, 12), pseudonym, epoch, this.now());
  }

  /** Expired squads leave no trace: their members, check-ins and inbox rows go with them. */
  private purgeExpired(nowMs: number): void {
    const gone = `SELECT squad_id FROM social_squads WHERE expires_ms <= ?`;
    for (const t of ['social_members', 'social_checkins', 'social_inbox']) {
      this.db.prepare(`DELETE FROM ${t} WHERE squad_id IN (${gone})`).run(nowMs);
    }
    this.db.prepare('DELETE FROM social_squads WHERE expires_ms <= ?').run(nowMs);
  }

  createSquad(subjectId: string, pseudonym: string) {
    const nowMs = this.now();
    this.purgeExpired(nowMs);
    const squadId = `ss-${nowMs.toString(36)}-${randomInt(1e9).toString(36)}`;
    return this.tx(() => {
      this.db
        .prepare('INSERT INTO social_squads (squad_id, invite_hash, invite_expires_ms, created_ms, expires_ms) VALUES (?, NULL, 0, ?, ?)')
        .run(squadId, nowMs, nowMs + SQUAD_TTL_MS);
      this.insertMember(squadId, subjectId, cleanPseudonym(pseudonym), 1);
      return { squadId, ...this.newInvite(squadId) };
    });
  }

  /** Rotate the invite: the old code stops working immediately. */
  rotateInvite(subjectId: string, squadId: string) {
    if (!this.activeMember(squadId, subjectId)) return null;
    return this.newInvite(squadId);
  }

  join(subjectId: string, inviteCode: string, pseudonym: string): { ok: true; squadId: string } | { ok: false; error: string } {
    const s = this.db
      .prepare('SELECT * FROM social_squads WHERE invite_hash = ?')
      .get(sha(normCode(inviteCode))) as SquadRow | undefined;
    const nowMs = this.now();
    if (!s || s.invite_expires_ms <= nowMs || s.expires_ms <= nowMs) return { ok: false, error: 'INVITE_INVALID' };
    const existing = this.member(s.squad_id, subjectId);
    if (existing?.active) return { ok: true, squadId: s.squad_id };
    const { n } = this.db
      .prepare('SELECT COUNT(*) AS n FROM social_members WHERE squad_id = ? AND active = 1')
      .get(s.squad_id) as { n: number };
    if (n >= SQUAD_MAX_MEMBERS) return { ok: false, error: 'SQUAD_FULL' };
    this.insertMember(s.squad_id, subjectId, cleanPseudonym(pseudonym), (existing?.epoch ?? 0) + 1);
    return { ok: true, squadId: s.squad_id };
  }

  /** Insert a removal row for every other active member (caller holds the tx). */
  private publishRemoval(m: MemberRow, nowMs: number) {
    const recipients = this.db
      .prepare('SELECT subject_id FROM social_members WHERE squad_id = ? AND active = 1 AND subject_id != ?')
      .all(m.squad_id, m.subject_id) as Array<{ subject_id: string }>;
    const ins = this.db.prepare(
      `INSERT OR IGNORE INTO social_inbox (event_id, recipient, squad_id, kind, member_key, pseudonym, zone_id, observed_ms, toast, created_ms)
       VALUES (?, ?, ?, 'removal', ?, ?, NULL, ?, 0, ?)`,
    );
    const eventId = `rm:${m.member_key}:${m.epoch}`;
    for (const r of recipients) ins.run(eventId, r.subject_id, m.squad_id, m.member_key, m.pseudonym, nowMs, nowMs);
    // a member who stopped sharing or left: their earlier zones leave the others' inboxes too
    this.db
      .prepare("DELETE FROM social_inbox WHERE squad_id = ? AND member_key = ? AND kind = 'checkin'")
      .run(m.squad_id, m.member_key);
  }

  updateMe(subjectId: string, squadId: string, patch: { sharing?: boolean; muted?: boolean }) {
    const m = this.activeMember(squadId, subjectId);
    if (!m) return null;
    const nowMs = this.now();
    this.tx(() => {
      if (typeof patch.muted === 'boolean') {
        this.db.prepare('UPDATE social_members SET muted = ? WHERE squad_id = ? AND subject_id = ?').run(patch.muted ? 1 : 0, squadId, subjectId);
      }
      if (typeof patch.sharing === 'boolean' && patch.sharing !== Boolean(m.sharing)) {
        // New sharing epoch either way; stopping also clears the zone and tells the squad.
        if (!patch.sharing) this.publishRemoval(m, nowMs);
        this.db
          .prepare('UPDATE social_members SET sharing = ?, epoch = epoch + 1, zone_id = NULL, observed_ms = NULL WHERE squad_id = ? AND subject_id = ?')
          .run(patch.sharing ? 1 : 0, squadId, subjectId);
      }
    });
    return this.view(subjectId, squadId);
  }

  leave(subjectId: string, squadId: string): boolean {
    const m = this.member(squadId, subjectId);
    if (!m || !m.active) return false;
    const nowMs = this.now();
    this.tx(() => {
      this.publishRemoval(m, nowMs);
      this.db
        .prepare('UPDATE social_members SET active = 0, sharing = 0, epoch = epoch + 1, zone_id = NULL, observed_ms = NULL WHERE squad_id = ? AND subject_id = ?')
        .run(squadId, subjectId);
      // The leaver's own pending inbox rows for this squad are no longer theirs to read.
      this.db.prepare('DELETE FROM social_inbox WHERE recipient = ? AND squad_id = ?').run(subjectId, squadId);
    });
    return true;
  }

  checkinBatch(subjectId: string, items: CheckinInput[]): Array<{ eventId: string; status: CheckinStatus }> {
    const nowMs = this.now();
    // Oldest first so a batch of queued offline events settles on the newest one.
    const ordered = items.map((it, i) => ({ it, i })).sort((a, b) => a.it.observedAtMs - b.it.observedAtMs);
    const out: Array<{ eventId: string; status: CheckinStatus }> = new Array(items.length);
    // friends get one toast per squad per batch (the newest place), not one per queued item
    const newest = new Map<string, { m: MemberRow; zoneId: string; eventId: string; observedAtMs: number }>();
    this.tx(() => {
      const seen = this.db.prepare('SELECT 1 FROM social_checkins WHERE subject_id = ? AND event_id = ?');
      for (const { it, i } of ordered) {
        const eventId = String(it.eventId ?? '').slice(0, 80);
        if (!eventId) {
          out[i] = { eventId, status: 'invalid' };
          continue;
        }
        if (seen.get(subjectId, eventId)) {
          out[i] = { eventId, status: 'duplicate' };
          continue;
        }
        // Clamp client clock skew: an observation can't be newer than receipt.
        const observedAtMs = Math.min(Number(it.observedAtMs), nowMs);
        const m = this.member(String(it.squadId), subjectId);
        const s = m ? this.squad(m.squad_id) : undefined;
        const status = classifyCheckin(
          { ...it, eventId, observedAtMs },
          m,
          s?.expires_ms,
          nowMs,
          this.zones.has(String(it.zoneId)),
        );
        out[i] = { eventId, status };
        // only accepted rows are kept: a superseded retry is classed superseded again, and old batches can't grow the table
        if (status !== 'accepted') continue;
        this.db
          .prepare('INSERT INTO social_checkins (subject_id, event_id, squad_id, zone_id, observed_ms, received_ms, status) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(subjectId, eventId, m!.squad_id, it.zoneId, observedAtMs, nowMs, status);
        this.db
          .prepare('UPDATE social_members SET zone_id = ?, observed_ms = ? WHERE squad_id = ? AND subject_id = ?')
          .run(it.zoneId, observedAtMs, m!.squad_id, subjectId);
        m!.observed_ms = observedAtMs;
        newest.set(m!.squad_id, { m: m!, zoneId: String(it.zoneId), eventId, observedAtMs });
      }
      const ins = this.db.prepare(
        `INSERT OR IGNORE INTO social_inbox (event_id, recipient, squad_id, kind, member_key, pseudonym, zone_id, observed_ms, toast, created_ms)
         VALUES (?, ?, ?, 'checkin', ?, ?, ?, ?, ?, ?)`,
      );
      for (const { m, zoneId, eventId, observedAtMs } of newest.values()) {
        const recipients = this.db
          .prepare('SELECT subject_id, muted FROM social_members WHERE squad_id = ? AND active = 1 AND subject_id != ?')
          .all(m.squad_id, subjectId) as Array<{ subject_id: string; muted: number }>;
        for (const r of recipients) {
          ins.run(`ci:${m.member_key}:${eventId}`, r.subject_id, m.squad_id, m.member_key, m.pseudonym, zoneId, observedAtMs, r.muted ? 0 : 1, nowMs);
        }
      }
    });
    return out;
  }

  inbox(subjectId: string, after: number): { cursor: number; entries: InboxEntry[] } {
    const nowMs = this.now();
    const rows = this.db
      .prepare(
        // an expired squad's rows stay until the next purge: never serve them
        `SELECT i.*, m.muted AS my_muted FROM social_inbox i
         JOIN social_members m ON m.squad_id = i.squad_id AND m.subject_id = i.recipient AND m.active = 1
         JOIN social_squads s ON s.squad_id = i.squad_id AND s.expires_ms > ?
         WHERE i.recipient = ? AND i.seq > ? ORDER BY i.seq LIMIT ?`,
      )
      .all(nowMs, subjectId, after, INBOX_PAGE) as Array<{
      seq: number;
      event_id: string;
      kind: 'checkin' | 'removal';
      squad_id: string;
      member_key: string;
      pseudonym: string;
      zone_id: string | null;
      observed_ms: number;
      toast: number;
      my_muted: number;
    }>;
    const entries = rows.map((r): InboxEntry => {
      const ageMs = Math.max(0, nowMs - r.observed_ms);
      return {
        seq: r.seq,
        eventId: r.event_id,
        kind: r.kind,
        squadId: r.squad_id,
        memberKey: r.member_key,
        pseudonym: r.pseudonym,
        zoneId: r.kind === 'checkin' && ageMs <= CHECKIN_MAX_AGE_MS ? r.zone_id : null,
        observedAtMs: r.observed_ms,
        ageMs,
        toast: r.kind === 'checkin' && Boolean(r.toast) && !r.my_muted && ageMs <= CHECKIN_MAX_AGE_MS,
      };
    });
    return { cursor: rows.length ? rows[rows.length - 1].seq : after, entries };
  }

  mySquads(subjectId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT m.squad_id FROM social_members m JOIN social_squads s ON s.squad_id = m.squad_id
         WHERE m.subject_id = ? AND m.active = 1 AND s.expires_ms > ? ORDER BY m.joined_ms DESC`,
      )
      .all(subjectId, this.now()) as Array<{ squad_id: string }>;
    return rows.map((r) => r.squad_id);
  }

  view(subjectId: string, squadId: string) {
    const me = this.activeMember(squadId, subjectId);
    if (!me) return null;
    const s = this.squad(squadId)!;
    const nowMs = this.now();
    const members = this.db
      .prepare('SELECT * FROM social_members WHERE squad_id = ? AND active = 1 ORDER BY joined_ms')
      .all(squadId) as unknown as MemberRow[];
    return {
      squadId,
      expiresAtMs: s.expires_ms,
      inviteExpiresAtMs: s.invite_expires_ms,
      me: { memberKey: me.member_key, pseudonym: me.pseudonym, sharing: Boolean(me.sharing), muted: Boolean(me.muted), epoch: me.epoch },
      /** People who would see my zone while I share. */
      audienceCount: members.length - 1,
      members: members.map((m) => {
        const visible = Boolean(m.sharing) && m.zone_id !== null && m.observed_ms !== null && nowMs - m.observed_ms <= CHECKIN_MAX_AGE_MS;
        return {
          memberKey: m.member_key,
          pseudonym: m.pseudonym,
          isMe: m.subject_id === subjectId,
          zoneId: visible ? m.zone_id : null,
          observedAtMs: visible ? m.observed_ms : null,
        };
      }),
    };
  }
}

function cleanPseudonym(p: unknown): string {
  // drop control and format characters (zero-width, RTL override), cut by code point so an emoji isn't split
  const raw = typeof p === 'string' ? p.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().replace(/\s+/g, ' ') : '';
  const s = [...raw].slice(0, 16).join('').trim();
  return s || 'Prieten';
}

export function registerSocialRoutes(app: FastifyInstance, deps: SocialDeps): SocialService {
  const svc = new SocialService(deps.db, deps.now, deps.zoneIds);
  const P = '/api/v1/social';
  type Req = FastifyRequest<{ Params: { id: string }; Querystring: { after?: string } }>;
  const body = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {});
  const fan = (req: FastifyRequest, reply: FastifyReply): string | null => {
    const s = deps.getSession(req);
    if (!s) {
      void reply.code(401).send({ ok: false, error: 'UNAUTHENTICATED' });
      return null;
    }
    if (s.role !== 'fan') {
      void reply.code(403).send({ ok: false, error: 'FANS_ONLY' });
      return null;
    }
    return s.subjectId;
  };

  app.get(`${P}/squads`, async (req, reply) => {
    const me = fan(req, reply);
    if (!me) return reply;
    return { ok: true, squadIds: svc.mySquads(me) };
  });

  app.post(`${P}/squads`, async (req, reply) => {
    const me = fan(req, reply);
    if (!me) return reply;
    const r = svc.createSquad(me, String(body(req).pseudonym ?? ''));
    return { ok: true, ...r, squad: svc.view(me, r.squadId) };
  });

  // wrong invite codes are capped like /api/squads/join: 10 a minute per fan, 600 for the server
  const joinMisses = new Map<string, number[]>();
  let joinMissesAll: number[] = [];
  app.post(`${P}/squads/join`, async (req, reply) => {
    const me = fan(req, reply);
    if (!me) return reply;
    const t = Date.now();
    const mine = (joinMisses.get(me) ?? []).filter((x) => t - x < 60_000);
    joinMissesAll = joinMissesAll.filter((x) => t - x < 60_000);
    if (mine.length >= 10 || joinMissesAll.length >= 600) return reply.code(429).send({ ok: false, error: 'RATE_LIMITED' });
    const b = body(req);
    const r = svc.join(me, String(b.inviteCode ?? ''), String(b.pseudonym ?? ''));
    if (!r.ok && r.error !== 'SQUAD_FULL') {
      mine.push(t);
      joinMissesAll.push(t);
      if (joinMisses.size > 5000) joinMisses.clear();
      joinMisses.set(me, mine);
    }
    if (!r.ok) return reply.code(r.error === 'SQUAD_FULL' ? 409 : 404).send(r);
    return { ok: true, squadId: r.squadId, squad: svc.view(me, r.squadId) };
  });

  app.post(`${P}/squads/:id/invite`, async (req: Req, reply) => {
    const me = fan(req, reply);
    if (!me) return reply;
    const r = svc.rotateInvite(me, req.params.id);
    if (!r) return reply.code(404).send({ ok: false, error: 'NOT_A_MEMBER' });
    return { ok: true, ...r };
  });

  app.get(`${P}/squads/:id`, async (req: Req, reply) => {
    const me = fan(req, reply);
    if (!me) return reply;
    const v = svc.view(me, req.params.id);
    if (!v) return reply.code(404).send({ ok: false, error: 'NOT_A_MEMBER' });
    return { ok: true, squad: v };
  });

  app.patch(`${P}/squads/:id/me`, async (req: Req, reply) => {
    const me = fan(req, reply);
    if (!me) return reply;
    const b = body(req);
    const v = svc.updateMe(me, req.params.id, {
      sharing: typeof b.sharing === 'boolean' ? b.sharing : undefined,
      muted: typeof b.muted === 'boolean' ? b.muted : undefined,
    });
    if (!v) return reply.code(404).send({ ok: false, error: 'NOT_A_MEMBER' });
    return { ok: true, squad: v };
  });

  app.delete(`${P}/squads/:id/me`, async (req: Req, reply) => {
    const me = fan(req, reply);
    if (!me) return reply;
    svc.leave(me, req.params.id);
    return { ok: true };
  });

  app.post(`${P}/checkins/batch`, async (req, reply) => {
    const me = fan(req, reply);
    if (!me) return reply;
    const items = body(req).items;
    if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
      return reply.code(400).send({ ok: false, error: 'BAD_BATCH' });
    }
    const clean = items.map((x): CheckinInput => {
      const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
      return {
        eventId: String(o.eventId ?? ''),
        squadId: String(o.squadId ?? ''),
        zoneId: String(o.zoneId ?? ''),
        observedAtMs: Number(o.observedAtMs),
        epoch: Number(o.epoch),
      };
    });
    return { ok: true, results: svc.checkinBatch(me, clean) };
  });

  app.get(`${P}/inbox`, async (req: Req, reply) => {
    const me = fan(req, reply);
    if (!me) return reply;
    const after = Math.max(0, Math.floor(Number(req.query.after ?? 0)) || 0);
    return { ok: true, ...svc.inbox(me, after) };
  });

  return svc;
}
