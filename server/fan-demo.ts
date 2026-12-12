import type { RadarStore } from './store.js';

/**
 * Demo data for every fan, so no tab opens empty: a Squad with three demo friends who
 * checked in around the site, a ping from one of them, and a simulated pass whenever a
 * Campaign is live. Never starts a Campaign itself, so the ops demo keeps its own story.
 * Passes are claimed as 'simulation' and stay out of observed sponsor money.
 */
const FRIENDS: { key: string; name: string; zoneId: string; agoMin: number }[] = [
  { key: 'ana', name: 'Ana', zoneId: 'sunset-bar', agoMin: 4 },
  { key: 'radu', name: 'Radu', zoneId: 'food-court', agoMin: 9 },
  { key: 'ioana', name: 'Ioana', zoneId: 'beer-garden', agoMin: 2 },
];

export function createFanDemoSeeder(store: RadarStore, now: () => number = Date.now) {
  const squadDone = new Set<string>();
  const passFor = new Map<string, string>();

  const seedSquad = (fanId: string) => {
    if (store.squadOf(fanId)) return;
    const created = store.createSquad(fanId, 'Tu');
    const squad = created.squad;
    if (!squad) return;
    const tag = fanId.replace(/[^a-z0-9]/gi, '').slice(-8);
    for (const f of FRIENDS) {
      const id = `demo-${tag}-${f.key}`;
      store.joinSquad(id, squad.joinCode, f.name);
      store.checkin({ deviceId: id, zoneId: f.zoneId, squadId: squad.squadId, clientTsMs: now() - f.agoMin * 60_000 });
    }
    store.pingMember(squad.squadId, fanId, FRIENDS[0].name);
  };

  /** Cheap enough to call on every state read: each step runs once per fan (per Campaign for the pass). */
  const seedFan = (fanId: string): void => {
    if (!fanId) return;
    if (!squadDone.has(fanId)) {
      squadDone.add(fanId);
      try {
        seedSquad(fanId);
      } catch {
        // demo data is best effort; the real app keeps working without it
      }
    }
    // one pass per Campaign: a fan who used it does not get another on the next read
    const pass = store.claimDemoPass(fanId, passFor.get(fanId));
    if (pass) passFor.set(fanId, pass.campaignId);
  };
  return seedFan;
}
