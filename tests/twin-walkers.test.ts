import { describe, expect, it } from 'vitest';
import {
  buildRoutes,
  createWalkers,
  crowdSpeedShare,
  frameSeconds,
  makePolyline,
  placeOnPath,
  simRate,
  stepWalkers,
  type StepOpts,
} from '@/features/ops/twin/walkers';
import type { RadarWorldState } from '@/engine/types';

const straight = makePolyline([{ x: 0, z: 0 }, { x: 1000, z: 0 }]);
const opts = (over: Partial<StepOpts> = {}): StepOpts => ({
  routes: [{ id: 'bar-nord', line: straight }],
  legALength: 1000,
  stoppedRoute: [false],
  pickRoute: () => 0,
  rand: () => 0,
  ...over,
});
const one = () => {
  const w = createWalkers(1, 1000, () => 0.5);
  w.dist[0] = 0;
  w.pace[0] = 1;
  return w;
};
const run = (fps: number, seconds: number, rate: number) => {
  const w = one();
  const gap = 1000 / fps;
  for (let f = 0; f < fps * seconds; f++) stepWalkers(w, frameSeconds(gap) * rate, opts());
  return w.dist[0];
};

describe('twin walkers', () => {
  it('walks 75 m per simulated minute at 1x, the same at 60 and 12 fps', () => {
    expect(run(60, 60, 1)).toBeCloseTo(75, 0);
    expect(run(12, 60, 1)).toBeCloseTo(75, 0);
    expect(run(60, 1, 20)).toBeCloseTo(25, 0);
  });

  it('pause, background gaps and reduced motion advance nothing', () => {
    expect(simRate({ sim: { speed: 20, paused: true } } as RadarWorldState)).toBe(0);
    expect(simRate({ sim: { speed: 5, paused: false } } as RadarWorldState)).toBe(5);
    expect(frameSeconds(30_000)).toBe(0);
    const w = one();
    stepWalkers(w, frameSeconds(30_000) * 60, opts());
    expect(w.dist[0]).toBe(0);
  });

  it('slows in a dense crowd', () => {
    expect(crowdSpeedShare(0)).toBe(1);
    expect(crowdSpeedShare(2)).toBeLessThan(0.6);
    expect(crowdSpeedShare(5)).toBeGreaterThan(0);
  });

  it('turns corners without a jump and keeps side steps on the path', () => {
    const corner = makePolyline([{ x: 0, z: 0 }, { x: 50, z: 0 }, { x: 50, z: 50 }]);
    const a = { x: 0, z: 0 };
    const b = { x: 0, z: 0 };
    placeOnPath(corner, 49.9, 9, a);
    placeOnPath(corner, 50.1, 9, b);
    expect(Math.hypot(a.x - b.x, a.z - b.z)).toBeLessThan(0.5);
    placeOnPath(corner, 25, 9, a);
    expect(Math.abs(a.z)).toBeLessThanOrEqual(1.4);
  });

  it('a walker past BAR 13 whose target stops walks back instead of jumping', () => {
    const { routes, legALength } = buildRoutes(['sunset-bar']);
    const w = one();
    w.route[0] = 1;
    w.dist[0] = legALength + 20;
    stepWalkers(w, 1, { routes, legALength, stoppedRoute: [false, true], pickRoute: () => 0, rand: () => 0 });
    expect(w.dir[0]).toBe(-1);
    expect(w.dist[0]).toBeCloseTo(legALength + 18.75, 1);
  });
});
