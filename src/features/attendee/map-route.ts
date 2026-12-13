import type { FanText } from '@/lib/fan-prefs';
import type { VenueNode } from '@/engine/types';
import { walkMetersBetween, walkMinBetween } from '@/engine/nibiru-venues';
import { SITE_SVG_FRAME, SITE_VENUE_ACCESS, SITE_WALK_ENDS } from '@/engine/site-geo.generated';
import { getLoadedSiteModel, siteToSvg, walkPath, type SiteModel } from '@/lib/site-model';
import { decodeWalkGrid, routeInTree, search, snapOpen, toCell, type AccessBasis, type AccessPoint, type Search, type WalkGrid } from './entrance-route';
import { placeAccess, walkFromSvg, type MapPlace } from './place-queues';

/**
 * The walking route the fan map previews: to a measured venue or to the exact place the fan tapped.
 * Both follow the walkable paths and stop at a reachable approach outside the building (#9), never at
 * its label, so the line, the metres and the minutes describe the same endpoint. Without the site
 * model the line is straight and the numbers say "~". Never swaps the target for a nearby venue.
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
  /** How much is known about the entrance the route ends at; null when already there. */
  endBasis: AccessBasis | null;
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

const straight = (from: RouteFrom, toX: number, toY: number, meters: number, mins: number, endBasis: AccessBasis): RoutePreview => ({
  status: 'straight',
  endBasis,
  path: `M ${from.svgX.toFixed(1)} ${from.svgY.toFixed(1)} L ${toX.toFixed(1)} ${toY.toFixed(1)}`,
  meters,
  mins,
  pillX: (from.svgX + toX) / 2,
  pillY: (from.svgY + toY) / 2 - 14,
  toX,
  toY,
});

const here = (toX: number, toY: number): RoutePreview => ({ status: 'here', endBasis: null, path: null, meters: 0, mins: 0, pillX: toX, pillY: toY - 30, toX, toY });

/** A route along site-metre points (already ending at the approach), drawn in SVG units. */
function measured(real: number[], meters: number, mins: number, endBasis: AccessBasis): RoutePreview {
  const pts: { x: number; y: number }[] = [];
  for (let i = 0; i < real.length; i += 2) pts.push(siteToSvg(real[i], real[i + 1]));
  const path = pts.map((p, i) => `${i ? 'L' : 'M'} ${p.x.toFixed(2)} ${p.y.toFixed(2)}`).join(' ');
  const mid = pts[Math.floor(pts.length / 2)];
  const end = pts[pts.length - 1];
  return { status: 'measured', endBasis, path, meters, mins, pillX: mid.x, pillY: mid.y - 14, toX: end.x, toY: end.y };
}

/** Attendee SVG units -> site metres (inverse of siteToSvg). */
export function svgToSite(sx: number, sy: number): [number, number] {
  const f = SITE_SVG_FRAME;
  const u = (sx - f.ox) / f.scale + f.cu;
  const v = (sy - f.oy) / f.scale + f.cv;
  const c = Math.cos(f.rot);
  const s = Math.sin(f.rot);
  return [u * c + v * s, -u * s + v * c];
}

const grids = new WeakMap<SiteModel, WalkGrid>();
function gridOf(site: SiteModel | null): WalkGrid | null {
  if (!site?.walkGrid) return null;
  let g = grids.get(site);
  if (!g) {
    g = decodeWalkGrid(site.walkGrid);
    grids.set(site, g);
  }
  return g;
}

/** Where the fan leaves from: their zone venue's approaches (as venue routes do), else the dot. */
function originCells(g: WalkGrid, from: RouteFrom): number[] {
  const acc = from.zoneId ? SITE_VENUE_ACCESS[from.zoneId] : undefined;
  if (acc) return acc.points.map((p) => toCell(g, p.x, p.z));
  const [x, z] = svgToSite(from.svgX, from.svgY);
  return [snapOpen(g, x, z)];
}

/** Full search trees per origin, most recent last; a few, since each holds the whole grid (~1.5 MB). */
const MAX_TREES = 4;
const trees = new WeakMap<WalkGrid, Map<string, Search>>();
function originTree(g: WalkGrid, from: RouteFrom, key: string): Search {
  let m = trees.get(g);
  if (!m) trees.set(g, (m = new Map()));
  let t = m.get(key);
  if (t) m.delete(key);
  else t = search(g, originCells(g, from));
  m.set(key, t);
  if (m.size > MAX_TREES) m.delete(m.keys().next().value!);
  return t;
}

const accessCache = new WeakMap<WalkGrid, Map<string, AccessPoint[]>>();
function accessOf(site: SiteModel, g: WalkGrid, place: MapPlace): AccessPoint[] {
  let m = accessCache.get(g);
  if (!m) accessCache.set(g, (m = new Map()));
  let a = m.get(place.id);
  if (!a) m.set(place.id, (a = placeAccess(site, g, place)));
  return a;
}

const MAX_PLACE_ROUTES = 2000;
const placeCache = new Map<string, RoutePreview>();

/**
 * Route to the exact place: along the walkable paths to the nearest reachable side of its footprint
 * (#9); the map line, its card, its summary and the queue list all read this one result. One search
 * per origin serves every place, so a list of every stall stays cheap. Straight "~" estimate
 * (walkFromSvg) only when the site model has not loaded or nothing is reachable.
 */
function placeKey(place: MapPlace, from: RouteFrom, g: WalkGrid | null): { key: string; originKey: string } {
  const originKey = from.zoneId && SITE_VENUE_ACCESS[from.zoneId] ? `zone:${from.zoneId}` : `pt:${from.svgX.toFixed(1)},${from.svgY.toFixed(1)}`;
  return { key: `${place.id}|${originKey}|${g ? 1 : 0}`, originKey };
}

/** placeRoute's answer only if it is already computed: lists read this first and fill the rest off the main frame. */
export function placeRouteCached(place: MapPlace, from: RouteFrom, site: SiteModel | null = getLoadedSiteModel()): RoutePreview | undefined {
  return placeCache.get(placeKey(place, from, gridOf(site)).key);
}

export function placeRoute(place: MapPlace, from: RouteFrom, site: SiteModel | null = getLoadedSiteModel()): RoutePreview {
  const g = gridOf(site);
  const { key, originKey } = placeKey(place, from, g);
  const hit = placeCache.get(key);
  if (hit) return hit;
  let out: RoutePreview;
  const r = g && site ? routeInTree(g, originTree(g, from, originKey), accessOf(site, g, place)) : null;
  if (r && r.path.length >= 4 && r.meters >= ALREADY_THERE_M) out = measured(r.path, r.meters, r.mins, r.end.basis);
  else if (r) out = here(place.svgX, place.svgY);
  else {
    const w = walkFromSvg(place, from);
    out = w.meters < ALREADY_THERE_M ? here(place.svgX, place.svgY) : straight(from, place.svgX, place.svgY, w.meters, w.mins, 'estimated');
  }
  // Drop the oldest route, not the whole cache: a full list never recomputes everything at once.
  if (placeCache.size >= MAX_PLACE_ROUTES) placeCache.delete(placeCache.keys().next().value!);
  placeCache.set(key, out);
  return out;
}

/** The approach a venue route ends at: the one its metres were measured to (SITE_WALK_ENDS). */
function venueEnd(fromId: string, toId: string): AccessPoint | null {
  const ends = SITE_WALK_ENDS[fromId < toId ? `${fromId}|${toId}` : `${toId}|${fromId}`];
  const id = ends ? (fromId < toId ? ends[1] : ends[0]) : null;
  return SITE_VENUE_ACCESS[toId]?.points.find((p) => p.id === id) ?? null;
}

/**
 * Route to a measured venue: same numbers as its sheet (walkMetersBetween), along the alleys from the
 * fan's zone to the venue approach those metres were measured to. Nothing is drawn into the building.
 */
export function venueRoute(site: SiteModel | null, venue: VenueNode, from: RouteFrom): RoutePreview {
  const fromId = from.zoneId ?? 'bar-nord';
  const meters = walkMetersBetween(fromId, venue.id);
  if (meters < ALREADY_THERE_M) return here(venue.svgX, venue.svgY);
  const mins = walkMinBetween(fromId, venue.id);
  const end = venueEnd(fromId, venue.id);
  const basis: AccessBasis = end?.basis ?? 'estimated';
  const real = site ? walkPath(site, fromId, venue.id) : null;
  if (!real || real.length < 4) {
    const to = end ? siteToSvg(end.x, end.z) : { x: venue.svgX, y: venue.svgY };
    return straight(from, to.x, to.y, meters, mins, basis);
  }
  return measured(real, meters, mins, basis);
}

/** One plain line on how sure the route's endpoint is; null when nothing needs saying. */
export function accessNote(r: RoutePreview, t?: FanText): string | null {
  const L = (ro: string, en: string) => (t ? t.L(ro, en) : ro);
  if (r.status === 'here') return null;
  if (r.status === 'straight') return L('Alei nemăsurate: linie dreaptă, distanță aproximativă.', 'Paths not measured: straight line, approximate distance.');
  if (r.endBasis === 'official-facing') return L('Intrarea din fața clădirii, după harta oficială; neverificată pe teren.', 'Front side per the official map; not checked on site.');
  if (r.endBasis === 'official-gate') return L('Poartă oficială; latura de acces e estimată.', 'Official gate; the approach side is estimated.');
  if (r.endBasis === 'estimated') return L('Intrare estimată: cea mai apropiată latură accesibilă.', 'Estimated entrance: nearest reachable side.');
  return null;
}

/** Text for the route pill: "~" when the line is a straight estimate. */
export function routeLabel(r: RoutePreview, t?: FanText): string {
  if (r.status === 'here') return t ? t.L('Ești aici', 'You are here') : 'Ești aici';
  return `${r.status === 'straight' ? '~' : ''}${t ? t.dist(r.meters) : `${r.meters} m`} · ${r.mins} min`;
}
