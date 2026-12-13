import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NIBIRU_VENUES } from '../src/engine/nibiru-venues';
import { walkPath, type SiteModel } from '../src/lib/site-model';
import {
  conditionAt,
  JUNCTION_BY_ID,
  JUNCTIONS,
  junctionsAlongRoute,
  junctionZoneValid,
  manifestUrls,
  resolveVariant,
  type LandmarkManifest,
} from '../src/features/attendee/junction-landmarks';
import { applyNavFix, startNav, type PathFor } from '../src/features/attendee/walk-nav';
import { facingDirection, facingGuide } from '../src/features/attendee/junction-facing';

const site = JSON.parse(readFileSync('public/site/nibiru-site.json', 'utf8')) as SiteModel;
const manifest = JSON.parse(readFileSync('public/landmarks/manifest.json', 'utf8')) as LandmarkManifest;
const pathFor: PathFor = (a, b) => walkPath(site, a, b);
const T0 = 1_000_000;

describe('junction landmarks (#53)', () => {
  it('finds ordered decision points from the shared catalog on every venue-to-venue route', () => {
    let reused = 0;
    for (const a of NIBIRU_VENUES) {
      for (const b of NIBIRU_VENUES) {
        if (a.id === b.id) continue;
        const nav = startNav({ fromZoneId: a.id, destId: b.id, pathFor, nowMs: T0 })!;
        const js = junctionsAlongRoute(nav.route, nav.cumM, b.id);
        const mids = js.filter((r) => !r.isDestination);
        // The destination's own landmark always comes last.
        expect(js[js.length - 1].junction.zoneId, `${a.id}->${b.id}`).toBe(b.id);
        expect(js[js.length - 1].isDestination).toBe(true);
        expect(mids.length).toBeLessThanOrEqual(4);
        for (let i = 1; i < mids.length; i++) expect(mids[i].alongM).toBeGreaterThan(mids[i - 1].alongM);
        expect(new Set(js.map((r) => r.junction.id)).size).toBe(js.length);
        reused += mids.length;
      }
    }
    // One catalog, many routes: decision points really come up across the walks.
    expect(reused).toBeGreaterThan(90);
  });

  it('drops the junctions the fan has already passed', () => {
    const nav = startNav({ fromZoneId: 'bar-nord', destId: 'center-stage', pathFor, nowMs: T0 })!;
    const all = junctionsAlongRoute(nav.route, nav.cumM, 'center-stage');
    expect(all.length).toBeGreaterThanOrEqual(3);
    const later = junctionsAlongRoute(nav.route, nav.cumM, 'center-stage', all[0].alongM + 1);
    expect(later.map((r) => r.junction.id)).not.toContain(all[0].junction.id);
    expect(later[0].aheadM).toBeLessThan(later[0].alongM);
  });

  it('has a stable catalog on real venues with an image for every junction', () => {
    expect(JUNCTIONS.length).toBeGreaterThanOrEqual(15);
    expect(JUNCTIONS.length).toBeLessThanOrEqual(25);
    for (const q of JUNCTIONS) {
      expect(junctionZoneValid(q), q.id).toBe(true);
      expect(resolveVariant(manifest, q.id, 'night'), q.id).not.toBeNull();
    }
    for (const v of NIBIRU_VENUES) expect(JUNCTIONS.some((q) => q.venue && q.zoneId === v.id), v.id).toBe(true);
    for (const u of manifestUrls(manifest)) expect(u).toMatch(/^\/landmarks\/[a-z0-9-]+\.(svg|webp|avif|jpg)$/);
  });

  it('switches image by light, with a safe fallback when a variant is missing', () => {
    expect(conditionAt(new Date(2026, 6, 4, 14, 0))).toBe('day');
    expect(conditionAt(new Date(2026, 6, 4, 21, 0))).toBe('dusk');
    expect(conditionAt(new Date(2026, 6, 4, 1, 30))).toBe('night');
    expect(conditionAt(new Date(2026, 6, 4, 14, 0), 'night')).toBe('night');

    const m: LandmarkManifest = { v: 1, source: 'test', junctions: { a: { day: '/landmarks/a-day.svg', night: '/landmarks/a-night.svg' }, b: { day: '/landmarks/b-day.svg' } } };
    expect(resolveVariant(m, 'a', 'day')?.url).toBe('/landmarks/a-day.svg');
    expect(resolveVariant(m, 'a', 'night')?.url).toBe('/landmarks/a-night.svg');
    expect(resolveVariant(m, 'a', 'dusk')).toEqual({ url: '/landmarks/a-night.svg', condition: 'night' });
    expect(resolveVariant(m, 'b', 'night')).toEqual({ url: '/landmarks/b-day.svg', condition: 'day' });
    expect(resolveVariant(m, 'missing', 'day')).toBeNull();
    expect(resolveVariant(null, 'a', 'day')).toBeNull();
  });

  it('confirming a route junction re-anchors the walk once; elapsed time does not', () => {
    const nav = startNav({ fromZoneId: 'bar-nord', destId: 'center-stage', pathFor, nowMs: T0 })!;
    const [first] = junctionsAlongRoute(nav.route, nav.cumM, 'center-stage');
    const q = first.junction;
    const n = applyNavFix(nav, { kind: 'landmark', junctionId: q.id, atMs: T0 + 60_000 }, pathFor);
    expect(n.remainingM).toBeLessThan(nav.remainingM);
    expect(Math.abs(n.remainingM - (nav.remainingM - first.alongM))).toBeLessThan(25);
    expect(n.reroutes).toBe(0);
    expect(n.lastFixKind).toBe('landmark');
    expect(n.originAssumed).toBe(false);
    expect(n.pos).not.toBeNull();
    // Nothing moves on its own afterwards.
    expect(n.remainingM).toBe(applyNavFix(n, { kind: 'gps', lat: NaN, lng: NaN, accuracyM: 5, atMs: T0 + 120_000 }, pathFor).remainingM);
  });

  it('picking a landmark off the route reroutes from it ("What do you see?")', () => {
    const nav = startNav({ fromZoneId: 'bar-nord', destId: 'center-stage', pathFor, nowMs: T0 })!;
    const q = JUNCTION_BY_ID['wheel-path'];
    const n = applyNavFix(nav, { kind: 'landmark', junctionId: q.id, atMs: T0 + 1 }, pathFor);
    expect(n.reroutes).toBe(1);
    expect(n.route[0]).toEqual({ x: q.x, z: q.z });
    expect(n.remainingM).toBeGreaterThan(nav.remainingM);
    // The destination's own landmark counts as arrival.
    const d = JUNCTION_BY_ID.central;
    const arrived = applyNavFix(nav, { kind: 'landmark', junctionId: d.id, atMs: T0 + 2 }, pathFor);
    expect(arrived.status).toBe('arrived');
  });

  it('reads the way out relative to facing the landmark (#57)', () => {
    // Site frame: x east, z south. Facing north (landmark at z -10).
    const at = { x: 0, z: 0 };
    const look = { x: 0, z: -10 };
    expect(facingDirection(at, look, { x: 10, z: 0 })).toBe('right');
    expect(facingDirection(at, look, { x: -10, z: 0 })).toBe('left');
    expect(facingDirection(at, look, { x: 3, z: -20 })).toBe('ahead');
    expect(facingDirection(at, look, { x: -2, z: 15 })).toBe('behind');
    expect(facingDirection(at, look, { x: 10, z: -10 })).toBe('right');
    // No usable facing or no way out: no guess.
    expect(facingDirection(at, undefined, { x: 10, z: 0 })).toBeNull();
    expect(facingDirection(at, { x: 1, z: 0 }, { x: 10, z: 0 })).toBeNull();
    expect(facingDirection(at, look, null)).toBeNull();
  });

  it('facing guide: next step after confirming, without moving the walk; arrival at the destination landmark', () => {
    const nav = startNav({ fromZoneId: 'bar-nord', destId: 'center-stage', pathFor, nowMs: T0 })!;
    const [first] = junctionsAlongRoute(nav.route, nav.cumM, 'center-stage');
    const g = facingGuide(nav, first.junction.id, pathFor)!;
    expect(g.arrived).toBe(false);
    if (g.arrived) return;
    expect(['ahead', 'right', 'left', 'behind']).toContain(g.dir);
    expect(g.remainingM).toBe(applyNavFix(nav, { kind: 'landmark', junctionId: first.junction.id, atMs: T0 }, pathFor).remainingM);
    expect(g.next?.junction.id).not.toBe(first.junction.id);
    expect(nav.lastFixKind).toBeNull();
    // Off the line: the guide plans from the landmark, as the confirm would.
    const off = facingGuide(nav, 'wheel-path', pathFor)!;
    expect(!off.arrived && off.remainingM > nav.remainingM).toBe(true);
    expect(facingGuide(nav, 'central', pathFor)).toEqual({ arrived: true });
    expect(facingGuide(nav, 'nope', pathFor)).toBeNull();
  });
});
