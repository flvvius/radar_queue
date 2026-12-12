import type { RadarStore } from './store.js';
import type { FlashActivations } from './flash-activations.js';
import type { IncrementalityService } from './incrementality.js';

/**
 * Demo autopilot: keeps every screen moving on the hosted demo, so the app feels live.
 *
 * - Bar rushes: when every queue has been calm for a while, a new set ends and BAR 13
 *   fills up again, so the map and the forecast keep moving after the scripted night.
 * - Campaigns: a proposal nobody approves in 90 s is approved; with nothing running for
 *   3 min one is started. Simulated fans then claim and redeem a trickle of passes.
 * - Flash offers: when none is live, the copilot's own suggestion is deployed.
 * - Incrementality: each new Campaign gets the tagged demo A/B sample.
 * - Scanner conflicts: now and then two demo tills scan the same simulated pass, so the
 *   ops review has something to resolve.
 * - Demo friends (`demo-` members) check in at a new zone every few minutes and now and
 *   then ping their real friend.
 *
 * Everything it creates is 'simulation' or is_demo and stays out of observed money.
 * A presenter's conductor action or an ops approval holds the autopilot for 15 min.
 * RADAR_DEMO_LIFE=off disables it; tests never start it.
 */

const TICK_MS = 8_000;
const APPROVE_PROPOSAL_AFTER_MS = 90_000;
const START_IDLE_AFTER_MS = 3 * 60_000;
const CLAIMS_PER_TICK = 2;
const FRIEND_MOVE_MS = 4 * 60_000;
const PING_EVERY_MS = 7 * 60_000;
const CONFLICT_EVERY_MS = 12 * 60_000;
const WAVE_CHECK_MS = 8 * 60_000;
const CALM_WAIT_MIN = 6;
const FIRST_WAVE_MS = 20_000;
const MAX_PENDING_CONFLICTS = 3;
export const DEMO_LIFE_HOLD_MS = 15 * 60_000;

/** Places a demo friend can be: bars, food, water, toilets and the stages */
const ZONES = [
  'bar-nord',
  'sunset-bar',
  'beer-garden',
  'motans-bar',
  'food-court',
  'water-sud',
  'water-center',
  'wc-promenada',
  'center-stage',
  'nibiru-arena',
];

export interface DemoLifeDeps {
  store: RadarStore;
  flash: FlashActivations;
  incrementality?: IncrementalityService;
  /** An operator offer is live or starts within `withinMs`: never approve a Plan AI campaign over it */
  manualPlanned?: (withinMs: number) => boolean;
  now?: () => number;
  rand?: () => number;
}

export function createDemoLife(deps: DemoLifeDeps) {
  const { store, flash, incrementality } = deps;
  const now = deps.now ?? Date.now;
  const rand = deps.rand ?? Math.random;
  let heldUntil = 0;
  let idleSince: number | null = null;
  let proposalSeen: { id: string; atMs: number } | null = null;
  const seeded = new Set<string>();
  const nextMove = new Map<string, number>();
  const nextPing = new Map<string, number>();
  let nextConflict = 0;
  // first rush soon after boot, so a fresh deploy is live within ~2 min (rush, then approval after 90 s)
  let nextWave = now() + FIRST_WAVE_MS;

  const campaigns = () => {
    const s = store.snapshot();
    const t = now();
    const c = s.activeCampaign;
    if (c && c.status === 'active' && c.expiresAtMs > t) {
      idleSince = null;
      proposalSeen = null;
      if (incrementality && !seeded.has(c.campaignId)) {
        seeded.add(c.campaignId);
        try {
          incrementality.seedDemoExperiment(c.campaignId);
        } catch {
          // demo sample is optional
        }
      }
      store.conductor('simulate_claims', { count: CLAIMS_PER_TICK, durationMs: TICK_MS - 500 });
      return;
    }
    if (t < heldUntil) return;
    // 25 min = a Plan AI campaign's 20 min + margin, so it ends before the operator's offer starts
    if (deps.manualPlanned?.(25 * 60_000)) return;
    const p = s.proposedCampaign;
    if (p) {
      if (!proposalSeen || proposalSeen.id !== p.campaignId) proposalSeen = { id: p.campaignId, atMs: t };
      if (t - proposalSeen.atMs >= APPROVE_PROPOSAL_AFTER_MS) store.approveCampaign();
      return;
    }
    idleSince ??= t;
    if (t - idleSince >= START_IDLE_AFTER_MS) {
      store.approveCampaign();
      idleSince = null;
    }
  };

  const flashOffers = () => {
    if (now() < heldUntil) return;
    const { activations, suggestion } = flash.opsView();
    if (!suggestion || activations.some((a) => a.status === 'live')) return;
    flash.deploy({
      kind: suggestion.kind,
      jamVenueId: suggestion.jamVenueId,
      spotVenueId: suggestion.spotVenueId,
      durationMin: suggestion.durationMin,
      slots: suggestion.slots,
      sponsorName: suggestion.sponsorName,
      fromSuggestion: true,
    });
  };

  const friends = () => {
    const t = now();
    const squads = store.snapshot().squads;
    // forget squads that expired or were left, so the timers don't grow with every demo session
    for (const key of nextMove.keys()) if (!squads[key.split('\u001f')[0]!]) nextMove.delete(key);
    for (const id of nextPing.keys()) if (!squads[id]) nextPing.delete(id);
    for (const squad of Object.values(squads)) {
      const real = squad.members.find((m) => !m.memberId.startsWith('demo-'));
      for (const m of squad.members) {
        if (!m.memberId.startsWith('demo-')) continue;
        const key = `${squad.squadId}\u001f${m.memberId}`;
        const due = nextMove.get(key) ?? t + rand() * FRIEND_MOVE_MS;
        if (!nextMove.has(key)) nextMove.set(key, due);
        if (t < due) continue;
        nextMove.set(key, t + FRIEND_MOVE_MS * (0.6 + rand() * 0.8));
        const options = ZONES.filter((z) => z !== m.lastZoneId);
        const zoneId = options[Math.floor(rand() * options.length)];
        store.checkin({ deviceId: m.memberId, zoneId, squadId: squad.squadId });
      }
      if (!real) continue;
      const pingDue = nextPing.get(squad.squadId) ?? t + PING_EVERY_MS * rand();
      if (!nextPing.has(squad.squadId)) nextPing.set(squad.squadId, pingDue);
      if (t < pingDue) continue;
      nextPing.set(squad.squadId, t + PING_EVERY_MS * (0.7 + rand() * 0.6));
      const from = squad.members.filter((m) => m.memberId.startsWith('demo-'));
      if (from.length) store.pingMember(squad.squadId, real.memberId, from[Math.floor(rand() * from.length)].displayName);
    }
  };

  const conflicts = () => {
    const t = now();
    if (t < nextConflict || t < heldUntil) return;
    nextConflict = t + CONFLICT_EVERY_MS;
    if (store.listScanConflicts().filter((c) => c.status === 'pending_review').length >= MAX_PENDING_CONFLICTS) return;
    const deviceId = `sim-till-${Math.floor(rand() * 1e9).toString(36)}`;
    const claimed = store.claimDemoPass(deviceId)?.result;
    const v = claimed?.ok ? claimed.voucher : undefined;
    if (!v) return;
    const seq = Math.floor(rand() * 900) + 100;
    store.redeem({ voucherId: v.voucherId, venueId: v.venueId, receipt: { principal: 'demo-till-1', eventId: `demo-ev-${seq}`, scannerSeq: seq, redeemedAtMs: t - 40_000 }, offline: true });
    store.redeem({ voucherId: v.voucherId, venueId: v.venueId, receipt: { principal: 'demo-till-2', eventId: `demo-ev-${seq + 1}`, scannerSeq: seq + 1, redeemedAtMs: t - 5_000 }, offline: true });
  };

  const waves = () => {
    const t = now();
    if (t < nextWave || t < heldUntil) return;
    nextWave = t + WAVE_CHECK_MS;
    if ((store.snapshot().kpis.worstWaitMin ?? 0) < CALM_WAIT_MIN) store.conductor('trigger_surge');
  };

  const tick = () => {
    for (const step of [waves, campaigns, flashOffers, friends, conflicts]) {
      try {
        step();
      } catch {
        // one failing step never stops the others
      }
    }
  };

  let timer: ReturnType<typeof setInterval> | null = null;
  return {
    tick,
    /** A presenter took over: no autopilot Campaigns or flash offers for a while */
    hold(ms = DEMO_LIFE_HOLD_MS) {
      heldUntil = Math.max(heldUntil, now() + ms);
      idleSince = null;
      proposalSeen = null;
    },
    start() {
      if (!timer) {
        timer = setInterval(tick, TICK_MS);
        timer.unref?.();
      }
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
