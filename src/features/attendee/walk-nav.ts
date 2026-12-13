/**
 * "Start drum": live walking progress along the walkable route (pure logic, no React).
 *
 * Rules (issue #10):
 * - Only a real fix moves the fan: a consented GPS reading or an explicit zone (host push, poster
 *   scan, manual pick). Elapsed time alone never shortens the remaining distance.
 * - The default BAR 13 dot is an assumption, not a position: it never counts as progress or arrival.
 * - Positions stay on the phone. Nothing here is sent to the squad or the server.
 */
import { NIBIRU_VENUES, VENUE_BY_ID, WALK_SPEED_M_PER_SEC, walkMetersBetween } from '@/engine/nibiru-venues';
import { SITE_CORE_BOUNDS, SITE_ORIGIN, SITE_VENUE_ACCESS, SITE_WALK_ENDS } from '@/engine/site-geo.generated';
import { resolveUserZoneId } from './user-location';
import { JUNCTION_BY_ID } from './junction-landmarks';

export interface Pt {
  x: number;
  z: number;
}

/** Walkable line between two venues, flat [x, z, ...] in site metres (site-model walkPath). */
export type PathFor = (fromId: string, toId: string) => number[] | null;

export type NavFix =
  | { kind: 'gps'; lat: number; lng: number; accuracyM: number; atMs: number }
  | { kind: 'zone'; zoneId: string; atMs: number }
  /** The fan confirmed a junction landmark they can see (#53): one explicit fix, on the phone only. */
  | { kind: 'landmark'; junctionId: string; atMs: number };

export type NavStatus = 'walking' | 'arrived';
/** What the phone's location source is doing: drives the honest copy in the card. */
export type GeoState = 'pending' | 'ok' | 'denied' | 'unavailable' | 'offsite';
export type NavSignal = 'waiting' | 'live' | 'stale' | 'denied' | 'unavailable' | 'offsite';

export interface WalkNav {
  destId: string;
  /** Route still to follow; first point is where it was (re)planned from. */
  route: Pt[];
  /** Cumulative walking metres at each route point (same length as route). */
  cumM: number[];
  remainingM: number;
  /** Zone the route was planned from (the default zone when originAssumed). */
  originZoneId: string;
  /** Planned from the default dot: we don't know where the fan is yet. */
  originAssumed: boolean;
  /** Last trusted position; null until the first fix. Never the default dot. */
  pos: Pt | null;
  lastFixMs: number | null;
  lastFixKind: 'gps' | 'zone' | 'landmark' | null;
  /** Consecutive GPS fixes away from the route. */
  offRouteCount: number;
  reroutes: number;
  status: NavStatus;
  startedAtMs: number;
}

/** Within this of the destination counts as arrived. */
export const ARRIVE_M = 20;
/** Off the line by more than this (or the fix accuracy, if worse) counts as off route. */
export const OFF_ROUTE_M = 30;
/** Off-route fixes in a row before rerouting, so one jumpy reading doesn't redraw the route. */
export const OFF_ROUTE_FIXES = 2;
/** GPS fixes worse than this are ignored: they would move the fan by guesswork. */
export const MAX_ACCURACY_M = 50;
/** No fix for this long and the remaining distance is a last-known estimate. */
export const STALE_MS = 30_000;
/** Straight hops are not walkable lines; same detour factor as walkMetersBetween. */
const DETOUR = 1.25;

const M_PER_DEG_LAT = 110_574;
const M_PER_DEG_LNG = 111_320 * Math.cos((SITE_ORIGIN.lat * Math.PI) / 180);

/** WGS84 -> site metres (x east, z south), the frame the walkable paths use. */
export function latLngToSite(lat: number, lng: number): Pt {
  return { x: (lng - SITE_ORIGIN.lng) * M_PER_DEG_LNG, z: -(lat - SITE_ORIGIN.lat) * M_PER_DEG_LAT };
}

export function venuePt(id: string): Pt | null {
  const v = VENUE_BY_ID[id];
  return v ? { x: v.x_m, z: v.z_m } : null;
}

/** Fixes farther than this outside the site are someone off the festival grounds, not a walk. */
const OFF_SITE_MARGIN_M = 250;

export function onSite(p: Pt): boolean {
  const b = SITE_CORE_BOUNDS;
  const m = OFF_SITE_MARGIN_M;
  return p.x >= b.x0 - m && p.x <= b.x1 + m && p.z >= b.z0 - m && p.z <= b.z1 + m;
}

const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.z - b.z);

function polyLen(pts: Pt[]): number {
  let s = 0;
  for (let i = 1; i < pts.length; i++) s += dist(pts[i - 1], pts[i]);
  return s;
}

/** The approach a venue route ends at, the one its metres were measured to (#9); the label point if unknown. */
function routeEndPt(fromId: string, toId: string): Pt {
  const ends = SITE_WALK_ENDS[fromId < toId ? `${fromId}|${toId}` : `${toId}|${fromId}`];
  const id = ends ? (fromId < toId ? ends[1] : ends[0]) : null;
  const p = SITE_VENUE_ACCESS[toId]?.points.find((q) => q.id === id);
  return p ? { x: p.x, z: p.z } : venuePt(toId)!;
}

/** At the destination: near any of its entrance approaches, or inside it at its label point. */
export function atDestination(destId: string, p: Pt): boolean {
  const label = venuePt(destId);
  if (label && dist(p, label) <= ARRIVE_M) return true;
  return (SITE_VENUE_ACCESS[destId]?.points ?? []).some((q) => dist(p, q) <= ARRIVE_M);
}

/** Venue-to-venue route, ending at the approach (never the footprint centre); scaled so its length equals the preview's metres. */
function venueRoute(fromId: string, toId: string, pathFor: PathFor): { route: Pt[]; cumM: number[] } {
  const a = venuePt(fromId)!;
  const b = fromId === toId ? a : routeEndPt(fromId, toId);
  const flat = fromId === toId ? null : pathFor(fromId, toId);
  const pts: Pt[] = [];
  if (flat && flat.length >= 4) for (let i = 0; i + 1 < flat.length; i += 2) pts.push({ x: flat[i], z: flat[i + 1] });
  else pts.push(a, b);
  const len = polyLen(pts);
  const scale = len > 0 ? walkMetersBetween(fromId, toId) / len : 1;
  const cumM = [0];
  for (let i = 1; i < pts.length; i++) cumM.push(cumM[i - 1] + dist(pts[i - 1], pts[i]) * scale);
  return { route: pts, cumM };
}

interface Projection {
  /** Distance from the point to the route line, metres. */
  off: number;
  /** Walking metres from the route start to the projected point. */
  alongM: number;
  seg: number;
  at: Pt;
}

export function projectOnRoute(route: Pt[], cumM: number[], p: Pt): Projection {
  let best: Projection = { off: dist(p, route[0]), alongM: 0, seg: 0, at: route[0] };
  for (let i = 0; i + 1 < route.length; i++) {
    const a = route[i];
    const b = route[i + 1];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const l2 = dx * dx + dz * dz;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / l2)) : 0;
    const at = { x: a.x + t * dx, z: a.z + t * dz };
    const off = dist(p, at);
    if (off < best.off) best = { off, alongM: cumM[i] + t * (cumM[i + 1] - cumM[i]), seg: i, at };
  }
  return best;
}

const totalM = (cumM: number[]) => cumM[cumM.length - 1] ?? 0;

/** Prefix a straight hop from p to a route (counted with the detour factor). */
function withHop(p: Pt, route: Pt[], cumM: number[]): { route: Pt[]; cumM: number[] } {
  const hop = dist(p, route[0]) * DETOUR;
  return { route: [p, ...route], cumM: [0, ...cumM.map((m) => m + hop)] };
}

/** Best way on from a free position: back to the current line, or via any venue's walkable path. */
function rerouteFrom(nav: WalkNav, p: Pt, pathFor: PathFor): { route: Pt[]; cumM: number[] } {
  const proj = projectOnRoute(nav.route, nav.cumM, p);
  const rest = nav.route.slice(proj.seg + 1);
  const restCum = nav.cumM.slice(proj.seg + 1).map((m) => m - proj.alongM);
  let best = withHop(p, [proj.at, ...rest], [0, ...restCum]);
  for (const v of NIBIRU_VENUES) {
    if (v.id === nav.destId) continue;
    const via = venueRoute(v.id, nav.destId, pathFor);
    const cand = withHop(p, via.route, via.cumM);
    if (totalM(cand.cumM) < totalM(best.cumM)) best = cand;
  }
  return best;
}

export function startNav(opts: { fromZoneId: string | null; destId: string; pathFor: PathFor; nowMs: number }): WalkNav | null {
  if (!VENUE_BY_ID[opts.destId]) return null;
  const known = Boolean(opts.fromZoneId && VENUE_BY_ID[opts.fromZoneId]);
  const originZoneId = resolveUserZoneId(opts.fromZoneId);
  const { route, cumM } = venueRoute(originZoneId, opts.destId, opts.pathFor);
  const atDest = known && originZoneId === opts.destId;
  return {
    destId: opts.destId,
    route,
    cumM,
    remainingM: atDest ? 0 : totalM(cumM),
    originZoneId,
    originAssumed: !known,
    pos: null,
    lastFixMs: null,
    lastFixKind: null,
    offRouteCount: 0,
    reroutes: 0,
    status: atDest ? 'arrived' : 'walking',
    startedAtMs: opts.nowMs,
  };
}

function arrive(nav: WalkNav, pos: Pt | null, fix: NavFix): WalkNav {
  return { ...nav, pos, remainingM: 0, status: 'arrived', lastFixMs: fix.atMs, lastFixKind: fix.kind, offRouteCount: 0 };
}

/** One location update. Returns the same object when the fix is ignored. */
export function applyNavFix(nav: WalkNav, fix: NavFix, pathFor: PathFor): WalkNav {
  if (nav.status !== 'walking') return nav;

  if (fix.kind === 'zone') {
    const p = venuePt(fix.zoneId);
    if (!p) return nav;
    if (fix.zoneId === nav.destId) return arrive(nav, p, fix);
    const { route, cumM } = venueRoute(fix.zoneId, nav.destId, pathFor);
    return {
      ...nav,
      route,
      cumM,
      remainingM: totalM(cumM),
      originZoneId: fix.zoneId,
      originAssumed: false,
      pos: p,
      lastFixMs: fix.atMs,
      lastFixKind: 'zone',
      offRouteCount: 0,
      reroutes: nav.reroutes + (fix.zoneId === nav.originZoneId ? 0 : 1),
    };
  }

  if (fix.kind === 'landmark') {
    const q = JUNCTION_BY_ID[fix.junctionId];
    if (!q) return nav;
    const p = { x: q.x, z: q.z };
    if ((q.venue && q.zoneId === nav.destId) || atDestination(nav.destId, p)) return arrive(nav, p, fix);
    const base = { ...nav, pos: p, lastFixMs: fix.atMs, lastFixKind: 'landmark' as const, originAssumed: false, originZoneId: q.zoneId, offRouteCount: 0 };
    const proj = projectOnRoute(nav.route, nav.cumM, p);
    // On the line: the fan is here, once. Elsewhere: plan on from the landmark they see.
    if (proj.off <= OFF_ROUTE_M) return { ...base, remainingM: Math.max(0, totalM(nav.cumM) - proj.alongM) };
    const { route, cumM } = rerouteFrom(nav, p, pathFor);
    return { ...base, route, cumM, remainingM: totalM(cumM), reroutes: nav.reroutes + 1 };
  }

  if (!Number.isFinite(fix.lat) || !Number.isFinite(fix.lng) || !(fix.accuracyM <= MAX_ACCURACY_M)) return nav;
  const p = latLngToSite(fix.lat, fix.lng);
  if (!onSite(p)) return nav;
  if (atDestination(nav.destId, p)) return arrive(nav, p, fix);

  const base = { ...nav, pos: p, lastFixMs: fix.atMs, lastFixKind: 'gps' as const, originAssumed: false };
  const proj = projectOnRoute(nav.route, nav.cumM, p);
  const tolerance = Math.max(OFF_ROUTE_M, fix.accuracyM);
  if (proj.off <= tolerance) {
    const remainingM = Math.max(0, totalM(nav.cumM) - proj.alongM);
    if (remainingM <= ARRIVE_M) return arrive(nav, p, fix);
    return { ...base, remainingM, offRouteCount: 0 };
  }
  const offRouteCount = nav.offRouteCount + 1;
  if (offRouteCount < OFF_ROUTE_FIXES) {
    // One reading off the line: estimate via the way back, keep the route until it repeats.
    return { ...base, offRouteCount, remainingM: totalM(nav.cumM) - proj.alongM + proj.off * DETOUR };
  }
  const { route, cumM } = rerouteFrom(nav, p, pathFor);
  return { ...base, route, cumM, remainingM: totalM(cumM), offRouteCount: 0, reroutes: nav.reroutes + 1 };
}

/** New destination mid-walk: plan from the last GPS or landmark position, else from the last known zone. */
export function retargetNav(nav: WalkNav, destId: string, pathFor: PathFor, nowMs: number): WalkNav {
  const next = startNav({ fromZoneId: nav.originAssumed ? null : nav.originZoneId, destId, pathFor, nowMs });
  if (!next) return nav;
  const carried: WalkNav = { ...next, pos: nav.pos, lastFixMs: nav.lastFixMs, lastFixKind: nav.lastFixKind };
  if (!nav.pos || (nav.lastFixKind !== 'gps' && nav.lastFixKind !== 'landmark')) return carried;
  if (atDestination(destId, nav.pos)) return { ...carried, remainingM: 0, status: 'arrived' };
  const { route, cumM } = rerouteFrom(carried, nav.pos, pathFor);
  return { ...carried, route, cumM, remainingM: totalM(cumM), originAssumed: false, status: 'walking' };
}

export function navSignal(nav: WalkNav, geo: GeoState, nowMs: number): NavSignal {
  if (nav.lastFixMs === null) return geo === 'pending' || geo === 'ok' ? 'waiting' : geo;
  if (nowMs - nav.lastFixMs > STALE_MS) {
    if (geo === 'denied' || geo === 'offsite') return geo;
    // The last position came from a tap and GPS never answered: no signal was "lost".
    if (nav.lastFixKind !== 'gps' && geo !== 'ok') return geo === 'pending' ? 'waiting' : geo;
    return 'stale';
  }
  return 'live';
}

/** Minutes left at walking pace; 0 only when there is nothing left. */
export function etaMin(remainingM: number): number {
  if (remainingM <= 0) return 0;
  return Math.max(1, Math.round(remainingM / WALK_SPEED_M_PER_SEC / 60));
}
