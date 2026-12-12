import { describe, expect, it } from 'vitest';
import { createSensorRig, stepSensorRig, type VenueTruth } from '../src/engine/sensor-rig.js';
import { mulberry32 } from '../src/engine/digital-twin.js';
import { RadarStore } from '../server/store.js';

describe('simulated sensor rig', () => {
  it('keeps venues out of "unknown" while the sim runs', () => {
    let now = 1_800_000_000_000;
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false, now: () => now, crowdUptake: false });
    for (let i = 0; i < 10 * 60; i++) {
      now += 1000;
      store.step(1);
    }
    const venues = Object.values(store.snapshot().venues);
    expect(venues.every((v) => v.healthStatus === 'open')).toBe(true);
    expect(venues.every((v) => v.telemetry?.simulated && v.telemetry.sensorsTotal > 0)).toBe(true);
    expect(store.snapshot().venues['bar-nord'].lastObservation?.source).toBe('camera');
    store.close();
  });

  it('buffers while a link is down and flushes on reconnect without losing order', () => {
    const rand = mulberry32(3);
    let now = 0;
    const rig = createSensorRig([{ id: 'b', kind: 'bar', serviceRatePerMin: 10 }], now, rand, { lossProb: 0, duplicateProb: 0 });
    const truth = new Map<string, VenueTruth>([['b', { queueLen: 40, servedSinceLastStep: 0.2, posOutage: false, open: true }]]);
    const cam = rig.sensors.find((s) => s.def.type === 'queue_camera')!;
    cam.linkUp = false;
    cam.downUntilMs = 60_000;
    const seen: number[] = [];
    for (; now <= 70_000; now += 1000) {
      for (const p of stepSensorRig(rig, truth, now, 1000, rand)) if (p.sensorId === cam.def.sensorId) seen.push(p.observedAtMs);
    }
    expect(seen.length).toBeGreaterThan(0);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
    expect(seen[0]).toBeLessThan(60_000); // buffered packets arrive after reconnect
  });
});
