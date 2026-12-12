import { afterEach, describe, expect, it } from 'vitest';
import { RadarStore } from '../server/store';

// Issue #27: pausing the simulated timeline must not age healthy simulated feeds into 'unknown'.
describe('sim pause keeps simulated venue health still', () => {
  const prevFaults = process.env.SIM_SENSOR_FAULTS;
  afterEach(() => {
    if (prevFaults === undefined) delete process.env.SIM_SENSOR_FAULTS;
    else process.env.SIM_SENSOR_FAULTS = prevFaults;
  });

  it('pause > 180 s, resume, real missed feed, manual close, already-missing venue', () => {
    process.env.SIM_SENSOR_FAULTS = '0';
    let now = 1_800_000_000_000;
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false, now: () => now, crowdUptake: false, sensors: true, seed: 3 });
    const run = (sec: number) => {
      for (let t = 0; t < sec; t += 10) {
        now += 10_000;
        store.step(10);
      }
    };
    const health = () => Object.fromEntries(Object.entries(store.snapshot().venues).map(([id, v]) => [id, v.healthStatus]));
    try {
      // a venue already missing data: its sensors are gone before the pause
      const rig = (store as unknown as { sensorRig: { sensors: { def: { venueId: string } }[] } }).sensorRig;
      rig.sensors = rig.sensors.filter((s) => s.def.venueId !== 'beer-garden');
      expect(store.setVenueStatus('motans-bar', 'closed').ok).toBe(true);
      run(200);
      let h = health();
      expect(h['beer-garden']).toBe('unknown');
      expect(h['motans-bar']).toBe('closed');
      expect(h['bar-nord']).toBe('open');
      expect(h['sunset-bar']).toBe('open');

      // sunset-bar is on a real till feed; it reports once, then goes silent during the pause
      expect(store.ingestTerminalFeed({ venueId: 'sunset-bar', posStatus: 'ok', observedAtMs: now }).ok).toBe(true);
      store.setSimSpeed(undefined, true);
      for (let i = 0; i < 25; i++) {
        now += 10_000; // 250 s of wall time while paused
        store.step(10);
      }
      h = health();
      expect(h['bar-nord']).toBe('open'); // simulated, healthy: not aged by the pause
      expect(h['sunset-bar']).toBe('unknown'); // real feed missed: genuine stale alert
      expect(h['beer-garden']).toBe('unknown');
      expect(h['motans-bar']).toBe('closed');
      // repeated snapshots are stable (one alert per venue, no churn)
      expect(health()).toEqual(h);

      store.setSimSpeed(undefined, false);
      now += 1_000;
      store.step(1);
      const after = store.snapshot().venues;
      expect(after['bar-nord'].healthStatus).toBe('open');
      // no stale burst on resume: the simulated fleet is heard as online again
      expect(after['bar-nord'].telemetry?.sensorsOnline).toBe(after['bar-nord'].telemetry?.sensorsTotal);
      const unknown = Object.values(after).filter((v) => v.healthStatus === 'unknown').map((v) => v.id).sort();
      expect(unknown).toEqual(['beer-garden', 'sunset-bar']); // only the genuinely stale ones, no burst
      run(60);
      h = health();
      expect(h['bar-nord']).toBe('open');
      expect(h['sunset-bar']).toBe('open'); // its simulated sensors report again after resume
      expect(h['beer-garden']).toBe('unknown');
    } finally {
      store.close();
    }
  });
});
