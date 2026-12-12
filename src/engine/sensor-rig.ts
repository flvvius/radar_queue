/**
 * Simulated sensor fleet ("sensor rig") for the demo world.
 *
 * Each venue gets the hardware a real festival deployment would have, and each
 * device reports on its own cadence from the simulator's ground truth, with the
 * failure modes real field hardware shows:
 *
 * - POS terminals (bars, food): completed orders per report window, discrete and
 *   carried over between windows; `fault` while the simulated tills are down.
 * - Overhead queue cameras (bars): people-in-line counts with occlusion undercount
 *   in dense lines, false positives, and the odd frame dropped for glare.
 * - Gate counters (stages), flow meters (water), door counters (toilets): heartbeats.
 * - Links: each device flaps up/down (Gilbert-Elliott). Outages are mostly seconds,
 *   rarely minutes. While down, packets buffer on the device and flush on reconnect
 *   (store-and-forward, capped). Delivery latency 0.15-2 s, 1% loss, 2% duplicate
 *   retries with the same eventId.
 *
 * Pure: the caller passes truth, `nowMs` (server wall clock) and a seeded RNG.
 * Every packet is simulated; the store marks the resulting telemetry as such.
 */

import type { VenueKind } from './types.js';

export type SensorType = 'pos' | 'queue_camera' | 'gate_counter' | 'flow_meter' | 'door_counter';

export interface SensorDef {
  sensorId: string;
  venueId: string;
  type: SensorType;
  /** Report cadence in wall-clock ms */
  cadenceMs: number;
}

export type SensorPacket =
  | { kind: 'heartbeat'; sensorId: string; venueId: string; eventId: string; observedAtMs: number }
  | {
      kind: 'pos';
      sensorId: string;
      venueId: string;
      eventId: string;
      observedAtMs: number;
      completedOrders: number;
      windowMs: number;
      posStatus: 'ok' | 'fault';
    }
  | { kind: 'queue_count'; sensorId: string; venueId: string; eventId: string; observedAtMs: number; value: number };

interface SensorRuntime {
  def: SensorDef;
  seq: number;
  nextDueMs: number;
  linkUp: boolean;
  /** When a down link comes back */
  downUntilMs: number;
  /** Fractional served carried between POS windows */
  servedCarry: number;
  servedAccum: number;
  lastWindowStartMs: number;
  /** Packets produced while the link was down, flushed on reconnect */
  buffer: SensorPacket[];
  lastDeliveredAtMs: number | null;
}

interface InFlight {
  deliverAtMs: number;
  packet: SensorPacket;
}

export interface SensorRigConfig {
  /** Mean time between link drops per device (ms) */
  mtbfMs: number;
  /** Median link outage (ms); lognormal */
  outageMedianMs: number;
  outageSigma: number;
  lossProb: number;
  duplicateProb: number;
  latencyMinMs: number;
  latencyMaxMs: number;
  /** Max packets a device keeps while offline */
  bufferCap: number;
  /** Turn link faults off (clean feed) */
  faults: boolean;
}

export const DEFAULT_SENSOR_RIG_CONFIG: SensorRigConfig = {
  mtbfMs: 15 * 60_000,
  outageMedianMs: 25_000,
  outageSigma: 1.1,
  lossProb: 0.01,
  duplicateProb: 0.02,
  latencyMinMs: 150,
  latencyMaxMs: 2_000,
  bufferCap: 6,
  faults: true,
};

/** A device counts as online if the server heard from it within this many of its cadences */
const ONLINE_CADENCES = 3;

export interface VenueTruth {
  /** People in line right now */
  queueLen: number;
  /** People served since the last rig step */
  servedSinceLastStep: number;
  posOutage: boolean;
  /** Staff closed/paused: tills idle, devices still powered */
  open: boolean;
}

export interface VenueSensorSummary {
  simulated: true;
  sensorsOnline: number;
  sensorsTotal: number;
  /** Wall-clock ms of the newest packet delivered from any device at the venue */
  lastPacketAtMs: number | null;
}

export interface SensorRigState {
  sensors: SensorRuntime[];
  inFlight: InFlight[];
  config: SensorRigConfig;
}

/** The hardware a venue of this kind and throughput would carry */
export function fleetFor(venue: { id: string; kind: VenueKind; serviceRatePerMin: number }): SensorDef[] {
  const id = venue.id;
  const out: SensorDef[] = [];
  const add = (type: SensorType, n: number, cadenceMs: number) => {
    for (let i = 1; i <= n; i++) out.push({ sensorId: `${type}-${id}-${i}`, venueId: id, type, cadenceMs });
  };
  switch (venue.kind) {
    case 'bar':
      add('pos', Math.max(1, Math.min(3, Math.round(venue.serviceRatePerMin / 5))), 15_000);
      add('queue_camera', 1, 10_000);
      break;
    case 'food':
      add('pos', 2, 15_000);
      add('queue_camera', 1, 10_000);
      break;
    case 'stage':
      add('gate_counter', 2, 20_000);
      break;
    case 'water':
      add('flow_meter', 1, 30_000);
      break;
    case 'toilet':
      add('door_counter', 1, 30_000);
      break;
    default:
      add('gate_counter', 1, 30_000);
  }
  return out;
}

export function createSensorRig(
  venues: ReadonlyArray<{ id: string; kind: VenueKind; serviceRatePerMin: number }>,
  nowMs: number,
  rand: () => number,
  config: Partial<SensorRigConfig> = {},
): SensorRigState {
  const sensors: SensorRuntime[] = [];
  for (const v of venues) {
    for (const def of fleetFor(v)) {
      sensors.push({
        def,
        seq: 0,
        // stagger first reports so devices don't fire in lockstep
        nextDueMs: nowMs + Math.floor(rand() * def.cadenceMs),
        linkUp: true,
        downUntilMs: 0,
        servedCarry: 0,
        servedAccum: 0,
        lastWindowStartMs: nowMs,
        buffer: [],
        lastDeliveredAtMs: nowMs,
      });
    }
  }
  return { sensors, inFlight: [], config: { ...DEFAULT_SENSOR_RIG_CONFIG, ...config } };
}

function gaussian(rand: () => number): number {
  const u = Math.max(1e-9, rand());
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Overhead camera count: occlusion hides people in dense lines, staff/passers add a few */
export function cameraCount(trueQueue: number, rand: () => number): number {
  const q = Math.max(0, trueQueue);
  const detectP = 0.97 - 0.1 * Math.min(1, q / 150);
  const mean = q * detectP;
  const sd = Math.sqrt(Math.max(0.0001, q * detectP * (1 - detectP))) + 0.6;
  const falsePos = rand() < 0.35 ? 1 : 0;
  return Math.max(0, Math.min(400, Math.round(mean + sd * gaussian(rand) + falsePos)));
}

/**
 * Advance the fleet to `nowMs`. Returns the packets the server receives in this step,
 * in delivery order (may include duplicates and late, out-of-order packets).
 */
export function stepSensorRig(
  rig: SensorRigState,
  truth: ReadonlyMap<string, VenueTruth>,
  nowMs: number,
  dtMs: number,
  rand: () => number,
): SensorPacket[] {
  const cfg = rig.config;
  for (const s of rig.sensors) {
    const t = truth.get(s.def.venueId);
    if (!t) continue;
    if (s.def.type === 'pos') {
      // split the venue's served customers across its tills
      const tills = rig.sensors.filter((x) => x.def.venueId === s.def.venueId && x.def.type === 'pos').length;
      s.servedAccum += t.servedSinceLastStep / Math.max(1, tills);
    }

    // link state (Gilbert-Elliott)
    if (cfg.faults) {
      if (s.linkUp && rand() < dtMs / cfg.mtbfMs) {
        s.linkUp = false;
        const dur = cfg.outageMedianMs * Math.exp(cfg.outageSigma * gaussian(rand));
        s.downUntilMs = nowMs + Math.max(2_000, Math.min(10 * 60_000, dur));
      } else if (!s.linkUp && nowMs >= s.downUntilMs) {
        s.linkUp = true;
        // store-and-forward flush over one connection: oldest first, in order
        const flushAt = nowMs + latency(cfg, rand);
        s.buffer.forEach((p, i) => rig.inFlight.push({ deliverAtMs: flushAt + i * 40, packet: p }));
        s.buffer = [];
      }
    }

    while (nowMs >= s.nextDueMs) {
      const at = s.nextDueMs;
      s.nextDueMs += s.def.cadenceMs + Math.round((rand() - 0.5) * 0.2 * s.def.cadenceMs);
      const packet = makePacket(s, t, at, rand);
      if (!packet) continue;
      if (!s.linkUp) {
        s.buffer.push(packet);
        if (s.buffer.length > cfg.bufferCap) s.buffer.shift();
        continue;
      }
      if (cfg.faults && rand() < cfg.lossProb) continue;
      rig.inFlight.push({ deliverAtMs: at + latency(cfg, rand), packet });
      if (cfg.faults && rand() < cfg.duplicateProb) {
        rig.inFlight.push({ deliverAtMs: at + latency(cfg, rand) + 1_500, packet });
      }
    }
  }

  const due: InFlight[] = [];
  const keep: InFlight[] = [];
  for (const f of rig.inFlight) (f.deliverAtMs <= nowMs ? due : keep).push(f);
  rig.inFlight = keep;
  due.sort((a, b) => a.deliverAtMs - b.deliverAtMs);
  const bySensor = new Map(rig.sensors.map((s) => [s.def.sensorId, s]));
  for (const f of due) {
    const s = bySensor.get(f.packet.sensorId);
    if (s) s.lastDeliveredAtMs = Math.max(s.lastDeliveredAtMs ?? 0, f.deliverAtMs);
  }
  return due.map((f) => f.packet);
}

function latency(cfg: SensorRigConfig, rand: () => number): number {
  // skewed toward the low end, like real LTE/Wi-Fi delivery
  const r = rand();
  return Math.round(cfg.latencyMinMs + (cfg.latencyMaxMs - cfg.latencyMinMs) * r * r);
}

function makePacket(s: SensorRuntime, t: VenueTruth, atMs: number, rand: () => number): SensorPacket | null {
  s.seq++;
  const eventId = `${s.def.sensorId}:${s.seq}`;
  const base = { sensorId: s.def.sensorId, venueId: s.def.venueId, eventId, observedAtMs: atMs };
  switch (s.def.type) {
    case 'pos': {
      const total = s.servedAccum + s.servedCarry;
      const completedOrders = Math.max(0, Math.floor(total));
      s.servedCarry = total - completedOrders;
      s.servedAccum = 0;
      const windowMs = Math.max(1, atMs - s.lastWindowStartMs);
      s.lastWindowStartMs = atMs;
      return { kind: 'pos', ...base, completedOrders, windowMs, posStatus: t.posOutage ? 'fault' : 'ok' };
    }
    case 'queue_camera':
      // ~4% of frames unusable (glare, a flag in front of the lens): the camera sends a heartbeat instead
      if (rand() < 0.04) return { kind: 'heartbeat', ...base };
      return { kind: 'queue_count', ...base, value: cameraCount(t.queueLen, rand) };
    default:
      return { kind: 'heartbeat', ...base };
  }
}

/**
 * Move every timer and queued packet `dtMs` later. Called when an intentional sim pause
 * ends, so the simulated fleet resumes where it stood instead of replaying the pause as
 * a burst of late packets.
 */
export function shiftSensorRig(rig: SensorRigState, dtMs: number): void {
  if (!(dtMs > 0)) return;
  for (const s of rig.sensors) {
    s.nextDueMs += dtMs;
    if (s.downUntilMs > 0) s.downUntilMs += dtMs;
    s.lastWindowStartMs += dtMs;
    if (s.lastDeliveredAtMs !== null) s.lastDeliveredAtMs += dtMs;
    s.buffer = s.buffer.map((p) => ({ ...p, observedAtMs: p.observedAtMs + dtMs }));
  }
  rig.inFlight = rig.inFlight.map((f) => ({ deliverAtMs: f.deliverAtMs + dtMs, packet: { ...f.packet, observedAtMs: f.packet.observedAtMs + dtMs } }));
}

/** Per-venue fleet status as the server sees it (last heard), for the ops view */
export function summarizeSensorRig(rig: SensorRigState, nowMs: number): Map<string, VenueSensorSummary> {
  const out = new Map<string, VenueSensorSummary>();
  for (const s of rig.sensors) {
    const cur = out.get(s.def.venueId) ?? { simulated: true as const, sensorsOnline: 0, sensorsTotal: 0, lastPacketAtMs: null };
    cur.sensorsTotal++;
    const heard = s.lastDeliveredAtMs;
    if (heard !== null && nowMs - heard <= ONLINE_CADENCES * s.def.cadenceMs) cur.sensorsOnline++;
    if (heard !== null && (cur.lastPacketAtMs === null || heard > cur.lastPacketAtMs)) cur.lastPacketAtMs = heard;
    out.set(s.def.venueId, cur);
  }
  return out;
}
