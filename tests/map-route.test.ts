import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VENUE_BY_ID } from '../src/engine/nibiru-venues';
import { fanText } from '../src/lib/fan-prefs';
import type { SiteModel } from '../src/lib/site-model';
import {
  ALREADY_THERE_M,
  placeRoute,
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
    const straight = placeRoute(farPlace, fromBar13);
    expect(straight.status).toBe('straight');
    expect(straight.path).toBeTruthy();
    expect(routeLabel(straight, fanText({ locale: 'ro', units: 'metric' }))).toMatch(/^~\d+ m · \d+ min$/);

    const nearPlace: MapPlace = { ...farPlace, id: 'stall-near', svgX: fromBar13.svgX + 1, svgY: fromBar13.svgY + 1 };
    expect(placeRoute(nearPlace, fromBar13).status).toBe('here');
  });
});
