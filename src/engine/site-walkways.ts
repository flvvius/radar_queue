/**
 * Site walkway network for crowd flows (server feed and Ops twin share this file).
 *
 * A route is named `a>b`, where a and b are places: a venue id (SITE_VENUE_GEO) or a gate
 * id (`gate-1`, `gate-2` = Poarta Acces 1/2; `bp-gate-<i>` = Beach, Please! entrances).
 * Venue pairs use the precomputed site paths (nibiru-site.json `paths`). Routes from a
 * gate are searched once per gate on the site walk grid (`walkGrid`), end at a venue's
 * exterior approach and never cross a building. Without the site file (unit tests) the
 * lines fall back to the bar-nord hub routes, then to straight segments.
 *
 * Server and browser build the same table from the same file, so a feed can send a route
 * key plus progress and the twin redraws the exact same line.
 */
import { SITE_ROUTES, SITE_VENUE_ACCESS, SITE_VENUE_GEO, SITE_WALK_ENDS } from './site-geo.generated.js';
import {
  decodeWalkGrid,
  flatOf,
  search,
  snapOpen,
  straightenPath,
  trace,
  type Search,
  type WalkGrid,
  type WalkGridData,
} from '../features/attendee/entrance-route.js';
import type { OperatingMode } from './types.js';

export type Flat = number[];
export type XZ = [number, number];

/* ---------------------------------------------------------------- polylines */

export interface Polyline {
  pts: { x: number; z: number }[];
  cum: number[];
  length: number;
}

export function makePolyline(pts: { x: number; z: number }[]): Polyline {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
  }
  return { pts, cum, length: cum[cum.length - 1] || 1 };
}

export function polylineOf(f: Flat): Polyline {
  const pts: { x: number; z: number }[] = [];
  for (let i = 0; i + 1 < f.length; i += 2) pts.push({ x: f[i], z: f[i + 1] });
  if (pts.length === 1) pts.push({ ...pts[0] });
  return makePolyline(pts.length ? pts : [{ x: 0, z: 0 }, { x: 0, z: 0 }]);
}

/** Segment index i (pts[i-1] -> pts[i]) holding distance d. */
function segAt(p: Polyline, d: number): number {
  let i = 1;
  while (i < p.cum.length - 1 && p.cum[i] < d) i++;
  return i;
}

/** Widest side step from the path centre line, metres (site paths are ~3-5 m wide). */
export const MAX_LATERAL_M = 1.4;
/** Side steps shrink to 0 this close to a corner, so nobody cuts across a footprint. */
const CORNER_TAPER_M = 6;

/**
 * Point at distance d, stepped `lateral` metres sideways, perpendicular to the current
 * segment. The step tapers to 0 near every vertex, so turning a corner never jumps and
 * never leaves the path.
 */
export function placeOnPath(p: Polyline, d: number, lateral: number, out: { x: number; z: number }): void {
  const dd = Math.max(0, Math.min(p.length, d));
  const i = segAt(p, dd);
  const a = p.pts[i - 1];
  const b = p.pts[i];
  const seg = p.cum[i] - p.cum[i - 1] || 1;
  const f = (dd - p.cum[i - 1]) / seg;
  out.x = a.x + (b.x - a.x) * f;
  out.z = a.z + (b.z - a.z) * f;
  const lat = Math.max(-MAX_LATERAL_M, Math.min(MAX_LATERAL_M, lateral));
  if (lat === 0) return;
  const toCorner = Math.min(dd - p.cum[i - 1], p.cum[i] - dd);
  const k = Math.min(1, toCorner / CORNER_TAPER_M) * lat;
  out.x += (-(b.z - a.z) / seg) * k;
  out.z += ((b.x - a.x) / seg) * k;
}

/** Stable side step for a moving dot, from its id (both ends compute the same one). */
export function lateralOf(id: number): number {
  const h = Math.imul(id ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
  return ((h / 4294967296) * 2 - 1) * MAX_LATERAL_M;
}

/* ---------------------------------------------------------------- places */

export function reversed(l: Flat): Flat {
  const out: Flat = [];
  for (let i = l.length - 2; i >= 0; i -= 2) out.push(l[i], l[i + 1]);
  return out;
}

const ACCESS_BY_ID = new Map<string, XZ>();
for (const a of Object.values(SITE_VENUE_ACCESS)) for (const p of a.points) ACCESS_BY_ID.set(p.id, [p.x, p.z]);

/**
 * Where a venue's line forms: the exterior approach most site paths end at
 * (SITE_WALK_ENDS), else its first approach, else the label anchor.
 */
export const VENUE_APPROACH: Record<string, XZ> = (() => {
  const counts = new Map<string, Map<string, number>>();
  for (const [key, ends] of Object.entries(SITE_WALK_ENDS)) {
    const [a, b] = key.split('|');
    for (const [venue, end] of [[a, ends[0]], [b, ends[1]]] as const) {
      const m = counts.get(venue) ?? new Map<string, number>();
      m.set(end, (m.get(end) ?? 0) + 1);
      counts.set(venue, m);
    }
  }
  const out: Record<string, XZ> = {};
  for (const [id, g] of Object.entries(SITE_VENUE_GEO)) {
    const best = [...(counts.get(id) ?? new Map()).entries()].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))[0]?.[0];
    out[id] = (best && ACCESS_BY_ID.get(best)) || (SITE_VENUE_ACCESS[id]?.points[0] ? [SITE_VENUE_ACCESS[id].points[0].x, SITE_VENUE_ACCESS[id].points[0].z] : [g.x, g.z]);
  }
  return out;
})();

/** The parts of nibiru-site.json the walkways read. */
export interface WalkwaySite {
  paths?: Record<string, Flat> | null;
  walkGrid?: WalkGridData | null;
  buildings?: { n: string; c: string; r: Flat }[];
  festival?: { entrances?: [number, number][] } | null;
}

function centroid(r: Flat): XZ {
  let x = 0, z = 0;
  const n = r.length / 2;
  for (let i = 0; i < r.length; i += 2) { x += r[i]; z += r[i + 1]; }
  return [x / n, z / n];
}

/** Gate places: site gates always, festival entrances only on festival night (surge). */
export function siteGates(site: WalkwaySite | null | undefined): { id: string; at: XZ; festival: boolean }[] {
  const out: { id: string; at: XZ; festival: boolean }[] = [];
  for (const b of site?.buildings ?? []) {
    const m = b.c === 'entries' ? /Poarta Acces\s*(\d+)/.exec(b.n) : null;
    if (m && b.r.length >= 2) out.push({ id: `gate-${m[1]}`, at: centroid(b.r), festival: false });
  }
  (site?.festival?.entrances ?? []).forEach((at, i) => out.push({ id: `bp-gate-${i}`, at: [at[0], at[1]], festival: true }));
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/* ---------------------------------------------------------------- network */

const HUB = 'bar-nord';

export interface Walkways {
  /** Walking line a -> b (cached). Always at least two points. */
  route(a: string, b: string): Flat;
  /** Same line as a Polyline (cached), for sampling. */
  poly(a: string, b: string): Polyline;
  /** Gate ids open in this mode. */
  gates(mode: OperatingMode): string[];
  /** True when the real site file (paths + grid) is behind these lines. */
  real: boolean;
}

export function createWalkways(site?: WalkwaySite | null): Walkways {
  const paths = site?.paths ?? null;
  const gates = siteGates(site);
  const gateAt = new Map(gates.map((g) => [g.id, g.at]));
  let grid: WalkGrid | null | undefined;
  const gridOf = () => {
    if (grid === undefined) {
      try {
        grid = site?.walkGrid ? decodeWalkGrid(site.walkGrid) : null;
      } catch {
        grid = null;
      }
    }
    return grid;
  };
  const trees = new Map<string, Search | null>();
  const cache = new Map<string, Flat>();
  const polys = new Map<string, Polyline>();

  const hubRoute = (id: string): Flat | null => {
    if (id === HUB) return [];
    if (id === 'nibiru-arena') return reversed(SITE_ROUTES.arenaToOrigin ?? []);
    return SITE_ROUTES[id] ?? null;
  };
  const placeAt = (id: string): XZ | null => {
    const g = gateAt.get(id);
    if (g) return g;
    const v = SITE_VENUE_GEO[id];
    return v ? [v.x, v.z] : null;
  };

  const venuePair = (a: string, b: string): Flat | null => {
    let line: Flat | null = paths?.[`${a}|${b}`] ?? (paths?.[`${b}|${a}`] ? reversed(paths[`${b}|${a}`]) : null);
    if (!line) {
      const ra = hubRoute(a);
      const rb = hubRoute(b);
      if (ra && rb) line = [...reversed(ra), ...rb];
    }
    return line && line.length >= 4 ? line : null;
  };

  /** Gate -> venue on the walk grid: one search tree per gate, ending at the nearest approach. */
  const fromGate = (gate: string, venue: string): Flat | null => {
    const g = gridOf();
    const at = gateAt.get(gate);
    if (!g || !at) return null;
    let tree = trees.get(gate);
    if (tree === undefined) {
      const s = snapOpen(g, at[0], at[1]);
      tree = s >= 0 ? search(g, [s]) : null;
      trees.set(gate, tree);
    }
    if (!tree) return null;
    const ends = SITE_VENUE_ACCESS[venue]?.points.map((p) => snapOpen(g, p.x, p.z, 12)).filter((k) => k >= 0) ?? [];
    if (!ends.length) {
      const v = SITE_VENUE_GEO[venue];
      const k = v ? snapOpen(g, v.x, v.z) : -1;
      if (k >= 0) ends.push(k);
    }
    let best = -1;
    for (const k of ends) if (Number.isFinite(tree.dist[k]) && (best < 0 || tree.dist[k] < tree.dist[best])) best = k;
    if (best < 0) return null;
    const line = flatOf(straightenPath(g, trace(g, tree.prev, best)));
    return line.length >= 4 ? line : null;
  };

  const route = (a: string, b: string): Flat => {
    const key = `${a}>${b}`;
    const hit = cache.get(key);
    if (hit) return hit;
    let line: Flat | null = null;
    if (gateAt.has(a) && !gateAt.has(b)) line = fromGate(a, b);
    else if (gateAt.has(b) && !gateAt.has(a)) {
      const l = fromGate(b, a);
      line = l ? reversed(l) : null;
    } else line = venuePair(a, b);
    if (!line) {
      const pa = placeAt(a);
      const pb = placeAt(b);
      line = pa && pb ? [pa[0], pa[1], pb[0], pb[1]] : [0, 0, 0, 0];
    }
    cache.set(key, line);
    return line;
  };

  return {
    route,
    poly(a, b) {
      const key = `${a}>${b}`;
      let p = polys.get(key);
      if (!p) {
        p = polylineOf(route(a, b));
        polys.set(key, p);
      }
      return p;
    },
    gates(mode) {
      return gates.filter((g) => mode === 'surge' || !g.festival).map((g) => g.id);
    },
    real: !!paths && !!site?.walkGrid,
  };
}

/** Parse a route key `a>b`; null when malformed. */
export function routeEnds(key: string): [string, string] | null {
  const i = key.indexOf('>');
  return i > 0 && i < key.length - 1 ? [key.slice(0, i), key.slice(i + 1)] : null;
}

/** The two nearest other non-stage venues by walking metres (promenade strolling partners). */
export function strollPartners(id: string, ids: readonly string[], walkM: (a: string, b: string) => number, n = 2): string[] {
  return ids
    .filter((o) => o !== id)
    .map((o) => ({ o, d: walkM(id, o) }))
    .sort((x, y) => x.d - y.d || (x.o < y.o ? -1 : 1))
    .slice(0, n)
    .map((x) => x.o);
}
