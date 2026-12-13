import { describe, expect, it } from 'vitest';
import { walkMetersBetween } from '../src/engine/nibiru-venues';
import { SITE_ORIGIN, SITE_ROUTES, SITE_VENUE_GEO } from '../src/engine/site-geo.generated';
import {
  applyNavFix,
  etaMin,
  latLngToSite,
  navSignal,
  retargetNav,
  startNav,
  STALE_MS,
  type NavFix,
  type PathFor,
} from '../src/features/attendee/walk-nav';

// BAR 13 sits at the crowd routes' origin, so they stand in for its walkable paths.
const pathFor: PathFor = (a, b) => (a === 'bar-nord' ? SITE_ROUTES[b] ?? null : null);

/** Inverse of latLngToSite, to record fixes in site metres. */
function gps(x: number, z: number, atMs: number, accuracyM = 8): NavFix {
  const p0 = latLngToSite(SITE_ORIGIN.lat + 0.001, SITE_ORIGIN.lng + 0.001);
  return {
    kind: 'gps',
    lat: SITE_ORIGIN.lat + (z / p0.z) * 0.001,
    lng: SITE_ORIGIN.lng + (x / p0.x) * 0.001,
    accuracyM,
    atMs,
  };
}

const T0 = 1_000_000;
const start = () => startNav({ fromZoneId: 'bar-nord', destId: 'sunset-bar', pathFor, nowMs: T0 })!;

describe('walk-nav (Start drum)', () => {
  it('maps GPS onto the site frame', () => {
    const g = SITE_VENUE_GEO['bar-nord'];
    const p = latLngToSite(g.lat, g.lng);
    expect(Math.abs(p.x - g.x)).toBeLessThan(1.5);
    expect(Math.abs(p.z - g.z)).toBeLessThan(1.5);
  });

  it('progresses along the walkable route only on fixes, not on elapsed time', () => {
    const nav = start();
    expect(nav.remainingM).toBeCloseTo(walkMetersBetween('bar-nord', 'sunset-bar')); // the preview's metres
    expect(navSignal(nav, 'pending', T0 + 60_000)).toBe('waiting');

    // Recorded walk east along the promenade (route vertices at z = 95/91).
    let n = applyNavFix(nav, gps(1.8, 95, T0 + 60_000), pathFor);
    const mid = n.remainingM;
    expect(mid).toBeLessThan(walkMetersBetween('bar-nord', 'sunset-bar'));
    expect(mid).toBeGreaterThan(100);
    n = applyNavFix(n, gps(76.3, 91, T0 + 120_000), pathFor);
    expect(n.remainingM).toBeLessThan(mid);
    expect(etaMin(n.remainingM)).toBeGreaterThan(0);

    // Signal lost: remaining stays where the last fix left it, and is marked stale.
    expect(navSignal(n, 'ok', T0 + 120_000 + STALE_MS + 1)).toBe('stale');
    expect(n.status).toBe('walking');

    // A fix too vague to trust is ignored.
    expect(applyNavFix(n, gps(150, 80, T0 + 130_000, 120), pathFor)).toBe(n);
    // A phone far from the festival (testing at home) is not a position on the walk.
    expect(applyNavFix(n, { kind: 'gps', lat: 44.43, lng: 26.1, accuracyM: 8, atMs: T0 + 140_000 }, pathFor)).toBe(n);
    expect(navSignal(nav, 'offsite', T0 + 60_000)).toBe('offsite');
  });

  it('reroutes after repeated deviation, not after one jumpy fix', () => {
    let n = applyNavFix(start(), gps(1.8, 95, T0 + 10_000), pathFor);
    n = applyNavFix(n, gps(10, 180, T0 + 20_000), pathFor); // ~85 m south of the line
    expect(n.reroutes).toBe(0);
    expect(n.offRouteCount).toBe(1);
    n = applyNavFix(n, gps(12, 185, T0 + 30_000), pathFor);
    expect(n.reroutes).toBe(1);
    expect(n.route[0]).toEqual(n.pos);
    expect(n.remainingM).toBeGreaterThan(0);
    // Back on the new line: no further reroute.
    const back = applyNavFix(n, gps(n.route[1].x, n.route[1].z, T0 + 40_000), pathFor);
    expect(back.reroutes).toBe(1);
    expect(back.remainingM).toBeLessThan(n.remainingM);
  });

  it('arrives at the destination and then ignores further fixes', () => {
    const g = SITE_VENUE_GEO['sunset-bar'];
    const n = applyNavFix(start(), gps(g.x + 5, g.z, T0 + 200_000), pathFor);
    expect(n.status).toBe('arrived');
    expect(n.remainingM).toBe(0);
    expect(applyNavFix(n, gps(0, 0, T0 + 210_000), pathFor)).toBe(n);
  });

  it('never infers position or arrival from the default dot', () => {
    const n = startNav({ fromZoneId: null, destId: 'bar-nord', pathFor, nowMs: T0 })!;
    expect(n.originAssumed).toBe(true);
    expect(n.status).toBe('walking');
    expect(n.pos).toBeNull();
    expect(navSignal(n, 'denied', T0 + 999_999)).toBe('denied');
  });

  it('takes explicit zone updates (host push, manual pick) as fixes', () => {
    const n = applyNavFix(start(), { kind: 'zone', zoneId: 'water-center', atMs: T0 + 5_000 }, pathFor);
    expect(n.originZoneId).toBe('water-center');
    expect(n.remainingM).toBeCloseTo(walkMetersBetween('water-center', 'sunset-bar'));
    // A manual pick with no GPS: later it says GPS is unavailable, not «signal lost».
    expect(navSignal(n, 'unavailable', T0 + 5_000 + STALE_MS + 1)).toBe('unavailable');
    expect(navSignal(n, 'pending', T0 + 5_000 + STALE_MS + 1)).toBe('waiting');
    const done = applyNavFix(n, { kind: 'zone', zoneId: 'sunset-bar', atMs: T0 + 9_000 }, pathFor);
    expect(done.status).toBe('arrived');
  });

  it('switches destination mid-walk from the last real position', () => {
    const n = applyNavFix(start(), gps(76.3, 91, T0 + 60_000), pathFor);
    const r = retargetNav(n, 'water-center', pathFor, T0 + 61_000);
    expect(r.destId).toBe('water-center');
    expect(r.status).toBe('walking');
    expect(r.route[0]).toEqual(n.pos);
    expect(r.remainingM).toBeLessThan(317); // shorter than starting over from BAR 13
    expect(r.remainingM).toBeGreaterThan(0);
  });
});
