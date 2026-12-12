import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VENUE_BY_ID } from '../src/engine/nibiru-venues';
import { fanText } from '../src/lib/fan-prefs';
import type { SiteModel } from '../src/lib/site-model';
import { SITE_VENUE_ACCESS, SITE_WALK_ENDS } from '../src/engine/site-geo.generated';
import { walkMetersBetween } from '../src/engine/nibiru-venues';
import { decodeWalkGrid, toCell } from '../src/features/attendee/entrance-route';
import { buildMapPlaces } from '../src/features/attendee/place-queues';
import {
  accessNote,
  ALREADY_THERE_M,
  placeRoute,
  svgToSite,
  ROUTE_DOT_PX,
  ROUTE_END_RADIUS_PX,
  ROUTE_END_STROKE_PX,
  ROUTE_OUTLINE_PX,
  ROUTE_SPACING_PX,
  routeDotMetrics,
  routeLabel,
  venueRoute,
} from '../src/features/attendee/map-route';
import { userLocationFor } from '../src/features/attendee/user-location';
import type { MapPlace } from '../src/features/attendee/place-queues';

const site = JSON.parse(readFileSync('public/site/nibiru-site.json', 'utf8')) as SiteModel;

describe('map-route (#8)', () => {
  it('keeps route dot diameter, outline and spacing constant in screen px across zoom levels', () => {
    for (const k of [0.6, 1, 1.35, 3, 7, 10, 14]) {
      const m = routeDotMetrics(k);
      expect(m.dotWidth * k).toBeCloseTo(ROUTE_DOT_PX, 4);
      expect(m.outlineWidth * k).toBeCloseTo(ROUTE_OUTLINE_PX, 4);
      expect(m.outlineWidth).toBeGreaterThan(m.dotWidth);
      expect((m.dashLength + m.gapLength) * k).toBeCloseTo(ROUTE_SPACING_PX, 1);
      expect(m.endRadius * k).toBeCloseTo(ROUTE_END_RADIUS_PX, 4);
      expect(m.endStrokeWidth * k).toBeCloseTo(ROUTE_END_STROKE_PX, 4);

      const [dashStr, gapStr] = m.dashArray.split(' ');
      expect(Number(dashStr)).toBeGreaterThan(0);
      expect(Number(gapStr) * k).toBeCloseTo(ROUTE_SPACING_PX, 1);
    }
  });

  it('falls back safely for non-positive or non-finite camera scales', () => {
    for (const bad of [0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
      const m = routeDotMetrics(bad);
      expect(m.dotWidth).toBeCloseTo(ROUTE_DOT_PX, 4);
      expect(m.outlineWidth).toBeCloseTo(ROUTE_OUTLINE_PX, 4);
      expect(m.gapLength).toBeCloseTo(ROUTE_SPACING_PX, 4);
    }
  });

  it('computes short and long surveyed routes from BAR 13 and updates when switching targets', () => {
    const fromBar13 = userLocationFor('bar-nord');
    const shortRoute = venueRoute(site, VENUE_BY_ID['motans-bar'], fromBar13);
    const longRoute = venueRoute(site, VENUE_BY_ID['sunset-bar'], fromBar13);

    expect(shortRoute.status).toBe('measured');
    expect(longRoute.status).toBe('measured');
    expect(shortRoute.path).toBeTruthy();
    expect(longRoute.path).toBeTruthy();
    expect(shortRoute.meters).toBeGreaterThanOrEqual(ALREADY_THERE_M);
    expect(longRoute.meters).toBeGreaterThan(shortRoute.meters);
    expect(longRoute.mins).toBeGreaterThanOrEqual(shortRoute.mins);
    expect(shortRoute.path).not.toBe(longRoute.path);

    const roMetric = fanText({ locale: 'ro', units: 'metric' });
    const enImperial = fanText({ locale: 'en', units: 'imperial' });
    expect(routeLabel(shortRoute, roMetric)).toBe(`${shortRoute.meters} m · ${shortRoute.mins} min`);
    expect(routeLabel(longRoute, enImperial)).toMatch(/(ft|mi) · \d+ min$/);
    expect(routeLabel(longRoute, roMetric)).not.toContain('~');
  });

  it('reports already-there without drawing a path and marks unmeasured place routes with ~', () => {
    const fromBar13 = userLocationFor('bar-nord');
    const here = venueRoute(site, VENUE_BY_ID['bar-nord'], fromBar13);
    expect(here.status).toBe('here');
    expect(here.path).toBeNull();
    expect(routeLabel(here, fanText({ locale: 'ro', units: 'metric' }))).toBe('Ești aici');
    expect(routeLabel(here, fanText({ locale: 'en', units: 'imperial' }))).toBe('You are here');

    const farPlace: MapPlace = {
      id: 'stall-far',
      name: 'Test Stall',
      kind: 'food',
      tier: 2,
      rank: 1,
      svgX: fromBar13.svgX + 120,
      svgY: fromBar13.svgY + 40,
      x: 0,
      z: 0,
    };
    const straight = placeRoute(farPlace, fromBar13, null);
    expect(straight.status).toBe('straight');
    expect(straight.path).toBeTruthy();
    expect(routeLabel(straight, fanText({ locale: 'ro', units: 'metric' }))).toMatch(/^~\d+ m · \d+ min$/);

    const nearPlace: MapPlace = { ...farPlace, id: 'stall-near', svgX: fromBar13.svgX + 1, svgY: fromBar13.svgY + 1 };
    expect(placeRoute(nearPlace, fromBar13, null).status).toBe('here');
  });
});

/** Site-metre points of an SVG route path. */
function sitePoints(d: string): [number, number][] {
  const n = d.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
  const out: [number, number][] = [];
  for (let i = 0; i < n.length; i += 2) out.push(svgToSite(n[i], n[i + 1]));
  return out;
}
const lengthOf = (p: [number, number][]) => p.reduce((s, q, i) => (i ? s + Math.hypot(q[0] - p[i - 1][0], q[1] - p[i - 1][1]) : s), 0);

describe('map-route entrances (#9)', () => {
  const grid = decodeWalkGrid(site.walkGrid!);
  const fromBar13 = userLocationFor('bar-nord');

  it('stops a venue route at the approach its metres were measured to, not at the label', () => {
    for (const id of ['motans-bar', 'sunset-bar', 'food-court', 'nibiru-arena']) {
      const v = VENUE_BY_ID[id];
      const r = venueRoute(site, v, fromBar13);
      const key = id < 'bar-nord' ? `${id}|bar-nord` : `bar-nord|${id}`;
      const endId = id < 'bar-nord' ? SITE_WALK_ENDS[key][0] : SITE_WALK_ENDS[key][1];
      const end = SITE_VENUE_ACCESS[id].points.find((p) => p.id === endId)!;
      const pts = sitePoints(r.path!);
      const last = pts[pts.length - 1];
      expect(Math.hypot(last[0] - end.x, last[1] - end.z), id).toBeLessThan(0.3);
      expect(Math.hypot(r.toX - v.svgX, r.toY - v.svgY), id).toBeGreaterThan(0.5);
      expect(r.meters).toBe(walkMetersBetween('bar-nord', id));
      expect(Math.abs(lengthOf(pts) - r.meters), id).toBeLessThan(1.5);
      expect(r.endBasis).toBe(end.basis);
    }
    expect(venueRoute(site, VENUE_BY_ID['motans-bar'], fromBar13).endBasis).toBe('official-facing');
  });

  it('routes to a smaller named place along the paths to a reachable side, with matching numbers', () => {
    const places = buildMapPlaces(site, false).filter((p) => p.kind === 'food' || p.kind === 'bar' || p.kind === 'wc');
    let checked = 0;
    for (const p of places.slice(0, 12)) {
      const r = placeRoute(p, fromBar13, site);
      if (r.status === 'here') continue;
      expect(r.status, p.name).toBe('measured');
      const pts = sitePoints(r.path!);
      const last = pts[pts.length - 1];
      expect(Number.isFinite(grid.cost[toCell(grid, last[0], last[1])]), p.name).toBe(true);
      expect(Math.abs(lengthOf(pts) - r.meters), p.name).toBeLessThan(1.5);
      expect(r.mins).toBe(Math.max(1, Math.round(r.meters / 1.25 / 60)));
      expect(routeLabel(r, fanText({ locale: 'ro', units: 'metric' }))).not.toContain('~');
      expect(accessNote(r, fanText({ locale: 'en', units: 'metric' }))).toMatch(/estimated|official map/i);
      // The card reads the same result as the line.
      expect(placeRoute(p, fromBar13, site)).toBe(r);
      checked++;
    }
    expect(checked).toBeGreaterThan(5);
  });

  it('routes every map place from several origins with one search per origin, never through a building', () => {
    const all = buildMapPlaces(site, true);
    const origins = [fromBar13, userLocationFor('water-center'), { svgX: 180, svgY: 300, zoneId: null }];
    // 3 origins x every place (~180), the load a queue list renders at once: one search per origin.
    const t0 = performance.now();
    const routed = origins.map((from) => all.map((p) => [p, placeRoute(p, from, site)] as const));
    expect(performance.now() - t0).toBeLessThan(1500);
    for (const [p, r] of routed.flat()) {
      expect(r.status, p.name).not.toBe('straight');
      if (r.status !== 'measured') continue;
      const pts = sitePoints(r.path!);
      let bad = 0;
      for (let i = 1; i < pts.length; i++) {
        const [a, b] = [pts[i - 1], pts[i]];
        const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.1));
        for (let s = 0; s <= n; s++) {
          if (!Number.isFinite(grid.cost[toCell(grid, a[0] + ((b[0] - a[0]) * s) / n, a[1] + ((b[1] - a[1]) * s) / n)])) bad++;
        }
      }
      expect(bad, p.name).toBe(0);
    }
  });

  it('keeps the straight fallback marked as approximate when the site model is missing', () => {
    const p = buildMapPlaces(site, false).find((q) => q.kind === 'food')!;
    const r = placeRoute(p, { ...fromBar13, zoneId: 'water-center' }, null);
    expect(['straight', 'here']).toContain(r.status);
    if (r.status === 'straight') expect(accessNote(r)).toMatch(/linie dreaptă/);
  });
});
