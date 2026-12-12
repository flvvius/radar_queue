import { describe, expect, it } from 'vitest';
import { RadarStore } from '../server/store.js';
import type { CrowdFeed } from '../src/engine/types.js';
import { VENUE_BY_ID } from '../src/engine/nibiru-venues.js';

function cellAt(c: CrowdFeed, x: number, z: number): number {
  const col = Math.floor((x - c.originX_m) / c.cellM);
  const row = Math.floor((z - c.originZ_m) / c.cellM);
  return row * c.cols + col;
}

describe('simulated crowd feed + timeline', () => {
  it('fuses phones and cameras into a grid that follows the exit wave, and skips forward deterministically', () => {
    const now = 1_800_000_000_000;
    const make = () => new RadarStore({ dbPath: ':memory:', autoTick: false, now: () => now, sensors: false, seed: 11 });
    const a = make();
    const c0 = a.snapshot().crowd!;
    expect(c0.simulated).toBe(true);
    const n = c0.cols * c0.rows;
    expect(c0.phone).toHaveLength(n);
    expect(c0.camera).toHaveLength(n);
    expect(c0.fused).toHaveLength(n);
    expect(c0.pings.length).toBeLessThanOrEqual(600);
    expect(c0.cameras.length).toBeGreaterThanOrEqual(5);
    expect(c0.camera.some((v) => v === -1)).toBe(true);
    expect(JSON.stringify(c0).length).toBeLessThan(80_000);

    // marks: Arena set end, then the BAR 13 wave
    const sim = a.snapshot().sim!;
    expect(sim.marks[0].label).toContain('Arena');
    const wave = sim.marks.find((m) => m.label.startsWith('Val la bar'))!;
    expect(wave.atSimMin).toBeGreaterThan(sim.marks[0].atSimMin);

    // skip to the wave: the set end fires, BAR 13 jams and its cell is hot in the fused grid
    expect(a.skipSim(wave.atSimMin + 3).ok).toBe(true);
    const s = a.snapshot();
    expect(s.setEndSimSec).not.toBeNull();
    expect(s.venues['bar-nord'].effectiveWaitMin).toBeGreaterThan(8);
    const c1 = s.crowd!;
    const bar = VENUE_BY_ID['bar-nord'];
    expect(c1.fused[cellAt(c1, bar.x_m, bar.z_m)]).toBeGreaterThan(0.5);
    expect(a.skipSim(1).ok).toBe(false); // forward only

    // same seed + same skip -> same world
    const b = make();
    b.skipSim(wave.atSimMin + 3);
    expect(b.snapshot().venues['bar-nord'].effectiveWaitMin).toBe(s.venues['bar-nord'].effectiveWaitMin);
    expect(b.snapshot().crowd!.fused).toEqual(c1.fused);

    // speed + pause
    expect(a.setSimSpeed(60).ok).toBe(true);
    expect(a.setSimSpeed(500).ok).toBe(false);
    a.setSimSpeed(undefined, true);
    const before = a.snapshot().simSec!;
    a.step(1);
    expect(a.snapshot().simSec).toBe(before);
    a.setSimSpeed(undefined, false);
    a.step(1);
    expect(a.snapshot().simSec).toBe(before + 60);

    // promenade: no stage audiences, no marks
    a.conductor('set_mode', { mode: 'promenade' });
    const p = a.snapshot();
    expect(p.sim!.marks).toEqual([]);
    expect(p.crowd!.peopleTotal).toBeLessThan(c0.peopleTotal / 2);
    a.close();
    b.close();
  });
});
