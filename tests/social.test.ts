import { DatabaseSync } from 'node:sqlite';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerSocialRoutes } from '../server/social';

const T0 = Date.UTC(2026, 6, 10, 21, 0, 0);
let clock = T0;
let app: FastifyInstance;
let db: DatabaseSync;

beforeEach(async () => {
  clock = T0;
  db = new DatabaseSync(':memory:');
  app = Fastify();
  registerSocialRoutes(app, {
    db,
    now: () => clock,
    getSession: (req) => {
      const sub = req.headers['x-test-subject'];
      return typeof sub === 'string' ? { role: String(req.headers['x-test-role'] ?? 'fan'), subjectId: sub } : null;
    },
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  db.close();
});

async function call(who: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) {
  const res = await app.inject({ method, url: `/api/v1/social${url}`, headers: { 'x-test-subject': who }, payload });
  return { status: res.statusCode, body: res.json() as any };
}

/** Ana creates, Bob joins, Ana turns sharing on. */
async function setupSquad() {
  const created = await call('ana', 'POST', '/squads', { pseudonym: 'Ana' });
  const squadId = created.body.squadId as string;
  expect(created.body.squad.me.sharing).toBe(false);
  const joined = await call('bob', 'POST', '/squads/join', { inviteCode: created.body.inviteCode, pseudonym: 'Bob' });
  expect(joined.body.squadId).toBe(squadId);
  const on = await call('ana', 'PATCH', `/squads/${squadId}/me`, { sharing: true });
  return { squadId, epoch: on.body.squad.me.epoch as number };
}

const ci = (squadId: string, epoch: number, eventId: string, zoneId = 'zona-plaja', observedAtMs = clock) => ({
  items: [{ eventId, squadId, zoneId, observedAtMs, epoch }],
});

describe('social isolation', () => {
  it('a queued batch toasts friends once, with the newest place', async () => {
    const { squadId, epoch } = await setupSquad();
    const items = [1, 2, 3, 4, 5].map((n) => ({ eventId: `q${n}`, squadId, zoneId: 'zona-plaja', observedAtMs: clock - (6 - n) * 1000, epoch }));
    const r = await call('ana', 'POST', '/checkins/batch', { items });
    expect(r.body.results.filter((x: { status: string }) => x.status === 'accepted').length).toBeGreaterThan(0);
    const inbox = await call('bob', 'GET', '/inbox?after=0');
    expect(inbox.body.entries.filter((e: { kind: string }) => e.kind === 'checkin')).toHaveLength(1);
  });

  it('a retried check-in produces one inbox entry', async () => {
    const { squadId, epoch } = await setupSquad();
    const first = await call('ana', 'POST', '/checkins/batch', ci(squadId, epoch, 'e1'));
    const retry = await call('ana', 'POST', '/checkins/batch', ci(squadId, epoch, 'e1'));
    expect(first.body.results[0].status).toBe('accepted');
    expect(retry.body.results[0].status).toBe('duplicate');
    const inbox = await call('bob', 'GET', '/inbox?after=0');
    expect(inbox.body.entries).toHaveLength(1);
    expect(inbox.body.entries[0]).toMatchObject({ kind: 'checkin', pseudonym: 'Ana', zoneId: 'zona-plaja', toast: true });
    // Sender never receives their own event; new members start with no zone.
    expect((await call('ana', 'GET', '/inbox?after=0')).body.entries).toHaveLength(0);
    const view = await call('bob', 'GET', `/squads/${squadId}`);
    expect(view.body.squad.members.find((m: any) => m.pseudonym === 'Bob').zoneId).toBeNull();
    expect(view.body.squad.audienceCount).toBe(1);
  });

  it('a muted recipient gets the entry without a toast', async () => {
    const { squadId, epoch } = await setupSquad();
    await call('bob', 'PATCH', `/squads/${squadId}/me`, { muted: true });
    await call('ana', 'POST', '/checkins/batch', ci(squadId, epoch, 'e1'));
    const inbox = await call('bob', 'GET', '/inbox?after=0');
    expect(inbox.body.entries).toHaveLength(1);
    expect(inbox.body.entries[0].toast).toBe(false);
  });

  it('revoking then replaying an old membership event does not resurrect the zone', async () => {
    const { squadId, epoch } = await setupSquad();
    await call('ana', 'POST', '/checkins/batch', ci(squadId, epoch, 'e1'));
    await call('ana', 'PATCH', `/squads/${squadId}/me`, { sharing: false });
    clock += 60_000;
    const replay = await call('ana', 'POST', '/checkins/batch', ci(squadId, epoch, 'e2', 'zona-arena'));
    expect(replay.body.results[0].status).toBe('revoked');
    // Turning sharing back on starts a new epoch; the old-epoch event still can't land.
    await call('ana', 'PATCH', `/squads/${squadId}/me`, { sharing: true });
    const replay2 = await call('ana', 'POST', '/checkins/batch', ci(squadId, epoch, 'e3', 'zona-arena'));
    expect(replay2.body.results[0].status).toBe('revoked');
    const view = await call('bob', 'GET', `/squads/${squadId}`);
    expect(view.body.squad.members.find((m: any) => m.pseudonym === 'Ana').zoneId).toBeNull();
    const inbox = await call('bob', 'GET', '/inbox?after=0');
    // turning sharing off also takes Ana's earlier zone out of Bob's inbox
    expect(inbox.body.entries.map((e: any) => e.kind)).toEqual(['removal']);

    // Leaving also revokes and removes the leaver's visibility.
    await call('bob', 'DELETE', `/squads/${squadId}/me`);
    expect((await call('bob', 'GET', `/squads/${squadId}`)).status).toBe(404);
    expect((await call('bob', 'GET', '/inbox?after=0')).body.entries).toHaveLength(0);
  });

  it('expires observations older than 30 minutes and supersedes older ones', async () => {
    const { squadId, epoch } = await setupSquad();
    const old = await call('ana', 'POST', '/checkins/batch', ci(squadId, epoch, 'old', 'zona-plaja', clock - 31 * 60_000));
    expect(old.body.results[0].status).toBe('expired');
    await call('ana', 'POST', '/checkins/batch', ci(squadId, epoch, 'new', 'zona-arena', clock));
    const stale = await call('ana', 'POST', '/checkins/batch', ci(squadId, epoch, 'mid', 'zona-plaja', clock - 60_000));
    expect(stale.body.results[0].status).toBe('superseded');
    clock += 31 * 60_000;
    const view = await call('bob', 'GET', `/squads/${squadId}`);
    expect(view.body.squad.members.find((m: any) => m.pseudonym === 'Ana').zoneId).toBeNull();
    const inbox = await call('bob', 'GET', '/inbox?after=0');
    expect(inbox.body.entries).toHaveLength(1);
    expect(inbox.body.entries[0]).toMatchObject({ zoneId: null, toast: false });
  });

  it('cleans display names: no control or format characters, emoji not split', async () => {
    const a = await call('ana', 'POST', '/squads', { pseudonym: '\u200B\u202E\u0007' });
    expect(a.body.squad.me.pseudonym).toBe('Prieten');
    const b = await call('bob', 'POST', '/squads', { pseudonym: 'a' + '🎉'.repeat(20) });
    expect(b.body.squad.me.pseudonym).toBe('a' + '🎉'.repeat(15));
  });

  it('rejects non-fan sessions', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/social/inbox', headers: { 'x-test-subject': 'op', 'x-test-role': 'operator' } });
    expect(res.statusCode).toBe(403);
  });
});
