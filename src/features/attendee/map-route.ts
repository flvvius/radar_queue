import type { FanText } from '@/lib/fan-prefs';
import type { VenueNode } from '@/engine/types';
import { walkMetersBetween, walkMinBetween } from '@/engine/nibiru-venues';
import { siteToSvg, walkPath, type SiteModel } from '@/lib/site-model';
import { walkFromSvg, type MapPlace } from './place-queues';

/**
 * The walking route the fan map previews: to a measured venue (real alleys when known) or to the
 * exact place the fan tapped (a small stall has no measured path, so the line is straight and the
 * numbers say "~"). Never swaps the target for a nearby measured venue.
 */

/** Closer than this the fan is already there: no line, the card says so. */
export const ALREADY_THERE_M = 15;

/** Target screen-pixel metrics for the dotted walking route at any zoom level (#8). */
export const ROUTE_DOT_PX = 6;
export const ROUTE_OUTLINE_PX = 9.5;
export const ROUTE_SPACING_PX = 11;
export const ROUTE_END_RADIUS_PX = 5;
export const ROUTE_END_STROKE_PX = 2;

export interface RouteDotMetrics {
  outlineWidth: number;
  dotWidth: number;
  dashLength: number;
  gapLength: number;
  dashArray: string;
  endRadius: number;
  endStrokeWidth: number;
}

/**
 * Compensate route dots and their outline for camera scale `k` (screen px per SVG unit),
 * keeping dot diameter, halo thickness and center-to-center spacing constant in screen px.
 */
export function routeDotMetrics(k: number): RouteDotMetrics {
  const safeK = Number.isFinite(k) && k > 0 ? k : 1;
  const u = 1 / safeK;
  const dashLength = 0.01 * u;
  const gapLength = ROUTE_SPACING_PX * u;
  return {
    outlineWidth: ROUTE_OUTLINE_PX * u,
    dotWidth: ROUTE_DOT_PX * u,
    dashLength,
    gapLength,
    dashArray: `${dashLength.toFixed(4)} ${gapLength.toFixed(4)}`,
    endRadius: ROUTE_END_RADIUS_PX * u,
    endStrokeWidth: ROUTE_END_STROKE_PX * u,
  };
}

export interface RouteFrom {
  svgX: number;
  svgY: number;
  zoneId: string | null;
}

export interface RoutePreview {
  /** here: already there; measured: along the surveyed alleys; straight: no surveyed path, a straight estimate. */
  status: 'here' | 'measured' | 'straight';
  /** SVG path, null when already there. */
  path: string | null;
  meters: number;
  mins: number;
  /** Where the distance pill and the end of the route sit (SVG units). */
  pillX: number;
  pillY: number;
  toX: number;
  toY: number;
}

const straight = (from: RouteFrom, toX: number, toY: number, meters: number, mins: number): RoutePreview => ({
  status: 'straight',
  path: `M ${from.svgX.toFixed(1)} ${from.svgY.toFixed(1)} L ${toX.toFixed(1)} ${toY.toFixed(1)}`,
  meters,
  mins,
  pillX: (from.svgX + toX) / 2,
  pillY: (from.svgY + toY) / 2 - 14,
  toX,
  toY,
});

const here = (toX: number, toY: number): RoutePreview => ({ status: 'here', path: null, meters: 0, mins: 0, pillX: toX, pillY: toY - 30, toX, toY });

/** Route to the exact place: same distance and time as its card (walkFromSvg). */
export function placeRoute(place: MapPlace, from: RouteFrom): RoutePreview {
  const w = walkFromSvg(place, from);
  if (w.meters < ALREADY_THERE_M) return here(place.svgX, place.svgY);
  return straight(from, place.svgX, place.svgY, w.meters, w.mins);
}

/** Route to a measured venue: same numbers as its sheet (walkMetersBetween), along the alleys when surveyed. */
export function venueRoute(site: SiteModel | null, venue: VenueNode, from: RouteFrom): RoutePreview {
  const fromId = from.zoneId ?? 'bar-nord';
  const meters = walkMetersBetween(fromId, venue.id);
  if (meters < ALREADY_THERE_M) return here(venue.svgX, venue.svgY);
  const mins = walkMinBetween(fromId, venue.id);
  const real = site ? walkPath(site, fromId, venue.id) : null;
  if (!real || real.length < 4) return straight(from, venue.svgX, venue.svgY, meters, mins);
  const pts: { x: number; y: number }[] = [{ x: from.svgX, y: from.svgY }];
  for (let i = 0; i < real.length; i += 2) pts.push(siteToSvg(real[i], real[i + 1]));
  pts.push({ x: venue.svgX, y: venue.svgY });
  const path = pts.map((p, i) => `${i ? 'L' : 'M'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  const mid = pts[Math.floor(pts.length / 2)];
  return { status: 'measured', path, meters, mins, pillX: mid.x, pillY: mid.y - 14, toX: venue.svgX, toY: venue.svgY };
}

/** Text for the route pill: "~" when the line is a straight estimate. */
export function routeLabel(r: RoutePreview, t?: FanText): string {
  if (r.status === 'here') return t ? t.L('Ești aici', 'You are here') : 'Ești aici';
  return `${r.status === 'straight' ? '~' : ''}${t ? t.dist(r.meters) : `${r.meters} m`} · ${r.mins} min`;
}
