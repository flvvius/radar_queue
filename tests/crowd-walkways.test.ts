import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { RadarStore } from '../server/store.js';
import { createWalkways, polylineOf } from '../src/engine/site-walkways.js';
import { decodeWalkGrid, segmentClear, type XZ } from '../src/features/attendee/entrance-route.js';
import { ParticleField } from '../src/features/ops/twin/particles.js';
import { SITE_ROUTES } from '../src/engine/site-geo.generated.js';
import type { CrowdFeed } from '../src/engine/types.js';

const site = JSON.parse(readFileSync('public/site/nibiru-site.json', 'utf8'));
const open: RadarStore[] = [];
afterEach(() => open.splice(0).forEach((s) => s.close()));

describe('site walkways', () => {
  it('routes gates and venues on the real walkways, never through a building, and falls back without the site file', () => {
    const ways = createWalkways(site);
    expect(ways.real).toBe(true);
    expect(ways.gates('promenade')).toEqual(['gate-1', 'gate-2']);
    expect(ways.gates('surge')).toEqual(['bp-gate-0', 'bp-gate-1', 'bp-gate-2', 'gate-1', 'gate-2']);
    // venue pairs reuse the shipped paths (either direction)
    expect(ways.route('bar-nord', 'sunset-bar')).toBe(site.paths['bar-nord|sunset-bar']);
    expect(ways.route('sunset-bar', 'bar-nord')[0]).toBe(site.paths['bar-nord|sunset-bar'].at(-2));
    const g = decodeWalkGrid(site.walkGrid);
    for (const gate of ways.gates('surge')) {
      for (const venue of ['food-court', 'sunset-bar', 'beer-garden']) {
        const l = ways.route(gate, venue);
        expect(l.length).toBeGreaterThanOrEqual(4);
        for (let i = 2; i < l.length; i += 2) {
          const a: XZ = [l[i - 2], l[i - 1]];
          const b: XZ = [l[i], l[i + 1]];
          expect(segmentClear(g, a, b), `${gate}>${venue} segment ${i / 2}`).toBe(true);
        }
        // the way back is the same line reversed
        expect(ways.route(venue, gate).slice(0, 2)).toEqual(l.slice(-2));
      }
    }
    const bare = createWalkways(null);
    expect(bare.real).toBe(false);
    expect(bare.gates('surge')).toEqual([]);
    // without the site file: via the bar-nord hub routes, else a straight segment
    expect(bare.route('nibiru-arena', 'water-sud').slice(-2)).toEqual(SITE_ROUTES['water-sud'].slice(-2));
  });
});

describe('crowd feed flows', () => {
  const make = (seed = 3) => {
    const s = new RadarStore({ dbPath: ':memory:', autoTick: false, now: () => 1_800_000_000_000, crowdUptake: false, sensors: false, seed });
    open.push(s);
    return s;
  };
  const green = (c: CrowdFeed) => c.pings.filter((p) => p.g === 1);

  it('draws one green dot per Voucher holder on the walkway from the Campaign origin, and clears it on arrival', () => {
    const s = make();
    s.conductor('approve_220');
    s.step(1);
    s.step(1);
    // a live Campaign with no Claims shows no redirected fans
    expect(green(s.snapshot().crowd!)).toHaveLength(0);
    const origin = s.snapshot().activeCampaign!.originVenueId;
    const v = s.claim({ deviceId: 'fan-a' }).voucher!;
    s.step(1);
    s.step(1);
    const c = s.snapshot().crowd!;
    const dots = green(c);
    expect(dots).toHaveLength(1);
    expect(c.routes![dots[0].r!]).toBe(`${origin}>${v.venueId}`);
    expect(dots[0].u).toBeGreaterThan(0);
    expect(dots[0].u).toBeLessThan(1);
    // nothing private rides along
    const raw = JSON.stringify(c);
    expect(raw).not.toContain(v.voucherId);
    expect(raw).not.toContain('fan-a');
    expect(raw).not.toContain(v.shortCode);
    // walk time later the fan is in the Target line and the dot is gone
    s.skipSim((s.snapshot().simSec! + dots[0].t! + 30) / 60);
    expect(green(s.snapshot().crowd!)).toHaveLength(0);
  });

  it('follows demand: calm and promenade flows walk real gate and stroll walkways, the set end adds exit waves', () => {
    const s = make();
    const calm = s.snapshot().crowd!;
    const keys = (c: CrowdFeed) => new Set(c.pings.filter((p) => p.r !== undefined).map((p) => c.routes![p.r!]));
    const calmRoutes = keys(calm);
    expect([...calmRoutes].some((k) => k.startsWith('nibiru-arena>'))).toBe(false);
    expect([...calmRoutes].some((k) => /^(gate|bp-gate)-/.test(k))).toBe(true);
    const wave = s.snapshot().sim!.marks.find((m) => m.label.startsWith('Val la bar'))!;
    s.skipSim(wave.atSimMin);
    const surge = s.snapshot().crowd!;
    expect([...keys(surge)].some((k) => k.startsWith('nibiru-arena>'))).toBe(true);
    expect(surge.pings.filter((p) => p.r !== undefined).length).toBeGreaterThan(calm.pings.filter((p) => p.r !== undefined).length);
    expect(JSON.stringify(surge).length).toBeLessThan(80_000);
    s.conductor('set_mode', { mode: 'promenade' });
    const prom = s.snapshot().crowd!;
    const promRoutes = [...keys(prom)];
    expect(promRoutes.some((k) => k.startsWith('nibiru-arena>') || k.startsWith('bp-gate'))).toBe(false);
    expect(promRoutes.length).toBeGreaterThan(5);
  });
});

describe('twin particle field', () => {
  const ways = createWalkways(site);
  const len = polylineOf(ways.route('nibiru-arena', 'food-court')).length;
  const feed = (u: number, extra: Partial<CrowdFeed['pings'][number]> = {}): CrowdFeed =>
    ({ pings: [{ x_m: 0, z_m: 0, id: 7, r: 0, u, ...extra }, { x_m: 1, z_m: 2 }], routes: ['nibiru-arena>food-court'] }) as unknown as CrowdFeed;

  it('glides along the walkway in sim time, freezes when paused and eases back to the server instead of snapping', () => {
    const f = new ParticleField();
    f.setWalkways(ways);
    f.sync(feed(0.1));
    expect(f.list).toHaveLength(1); // still pings are not particles
    const p = f.list[0];
    const u0 = p.u;
    f.step(0); // paused, reduced motion or a hidden-tab gap
    expect(p.u).toBe(u0);
    f.step(10);
    expect((p.u - u0) * len).toBeCloseTo(12.5, 1);
    const x = p.x;
    f.step(10, () => 0.5); // crowding halves the pace
    expect((p.u - u0) * len).toBeCloseTo(18.75, 1);
    expect(p.x).not.toBe(x);
    // the next feed is a little behind: the same particle eases halfway, not a new dot
    const server = p.u - 4 / len;
    f.sync(feed(server));
    expect(f.list[0]).toBe(p);
    expect(p.u).toBeCloseTo(server + 2 / len, 5);
    // far off: snap
    f.sync(feed(0.9));
    expect(p.u).toBe(0.9);
    // the other view syncing the same feed object changes nothing (2D <-> 3D share the field)
    const same = feed(0.2);
    f.sync(same);
    const q = f.list[0];
    f.step(5);
    const u = q.u;
    expect(f.sync(same)).toBe(false);
    expect(f.list[0]).toBe(q);
    expect(q.u).toBe(u);
  });

  it('a green redirect dot keeps the server arrival time and hides on arrival', () => {
    const f = new ParticleField();
    f.setWalkways(ways);
    f.sync(feed(0.5, { g: 1, t: 200 }));
    const p = f.list[0];
    expect(p.green).toBe(true);
    f.step(50, () => 0.1); // crowding does not delay a timed walker
    expect(p.u).toBeCloseTo(0.75, 5);
    f.step(200);
    expect(p.on).toBe(false);
  });
});
