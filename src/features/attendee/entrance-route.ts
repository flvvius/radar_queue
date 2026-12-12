/**
 * Walking routes that end at a reachable exterior approach of a building, never at its label.
 *
 * Shared by the site build (scripts/build-site.ts precomputes venue-to-venue paths with it) and the
 * fan map (routes to any named place on the decoded walk grid), so both draw, measure and time the
 * same line to the same endpoint. No imports: the build script loads this file directly.
 *
 * Honesty: the official map marks two site gates (Poarta Acces 1/2) and, for some stalls, the side
 * its 3D model faces. It marks no building doors. So an approach is:
 *   verified        a person checked the door on site (none recorded yet, see site-data/sources/entrances.json)
 *   official-gate   an official site gate; the side used to reach it is still estimated
 *   official-facing the side the official map turns the building to face; the door itself is unverified
 *   estimated       a reachable side of the footprint, picked from geometry only
 */

export type Flat = number[];
export type XZ = [number, number];
export type Side = 'N' | 'E' | 'S' | 'W';
export type AccessBasis = 'verified' | 'official-gate' | 'official-facing' | 'estimated';

export interface AccessPoint {
  /** `${owner}:${side}`, stable across builds while the footprint is unchanged */
  id: string;
  /** null for a point with no footprint (a festival-map marker) */
  side: Side | null;
  /** site metres, a walkable cell centre just outside the footprint */
  x: number;
  z: number;
  basis: AccessBasis;
}

/** Cost per metre on a 2 m grid; Infinity is a building, 7 is outside the fenced site. */
export interface WalkGrid {
  x0: number;
  z0: number;
  cell: number;
  w: number;
  h: number;
  cost: Float32Array;
}

/** Compact JSON form: a cost palette (null = blocked) and run lengths [paletteIndex, count, ...]. */
export interface WalkGridData {
  x0: number;
  z0: number;
  cell: number;
  w: number;
  h: number;
  palette: (number | null)[];
  runs: number[];
}

/** An approach cell must be inside the fence and off the railway. */
const OPEN_MAX = 5;
/** How far beyond a footprint edge the approach sits (m), and how far it may snap to find open ground. */
const STEP_OUT_M = 2.5;
const SNAP_MAX_M = 7;
export const WALK_SPEED_MS = 1.25;

/* ---------------------------------------------------------------- grid */

export function encodeWalkGrid(g: WalkGrid): WalkGridData {
  const palette: (number | null)[] = [];
  const idx = new Map<string, number>();
  const runs: number[] = [];
  let last = -1;
  for (let k = 0; k < g.cost.length; k++) {
    const c = g.cost[k];
    const key = Number.isFinite(c) ? String(Math.round(c * 100) / 100) : 'x';
    let i = idx.get(key);
    if (i === undefined) {
      i = palette.length;
      idx.set(key, i);
      palette.push(Number.isFinite(c) ? Math.round(c * 100) / 100 : null);
    }
    if (i === last) runs[runs.length - 1]++;
    else {
      runs.push(i, 1);
      last = i;
    }
  }
  return { x0: g.x0, z0: g.z0, cell: g.cell, w: g.w, h: g.h, palette, runs };
}

export function decodeWalkGrid(d: WalkGridData): WalkGrid {
  const cost = new Float32Array(d.w * d.h);
  let k = 0;
  for (let r = 0; r < d.runs.length; r += 2) {
    const v = d.palette[d.runs[r]];
    cost.fill(v === null ? Infinity : v, k, k + d.runs[r + 1]);
    k += d.runs[r + 1];
  }
  if (k !== cost.length) throw new Error(`walk grid has ${k} cells, expected ${cost.length}`);
  return { x0: d.x0, z0: d.z0, cell: d.cell, w: d.w, h: d.h, cost };
}

export function toCell(g: WalkGrid, x: number, z: number): number {
  const i = Math.max(0, Math.min(g.w - 1, Math.floor((x - g.x0) / g.cell)));
  const j = Math.max(0, Math.min(g.h - 1, Math.floor((z - g.z0) / g.cell)));
  return j * g.w + i;
}

export function cellCenter(g: WalkGrid, k: number): XZ {
  return [g.x0 + ((k % g.w) + 0.5) * g.cell, g.z0 + (Math.floor(k / g.w) + 0.5) * g.cell];
}

export const isOpen = (g: WalkGrid, k: number) => g.cost[k] < OPEN_MAX;

/** Nearest open cell within maxM of a point (ring search), or -1. */
export function snapOpen(g: WalkGrid, x: number, z: number, maxM = 120): number {
  const k0 = toCell(g, x, z);
  if (isOpen(g, k0)) return k0;
  const ci = k0 % g.w;
  const cj = Math.floor(k0 / g.w);
  const maxR = Math.ceil(maxM / g.cell);
  for (let rad = 1; rad <= maxR; rad++) {
    let best = -1;
    let bd = Infinity;
    for (let dj = -rad; dj <= rad; dj++) {
      for (let di = -rad; di <= rad; di++) {
        if (Math.max(Math.abs(di), Math.abs(dj)) !== rad) continue;
        const i = ci + di;
        const j = cj + dj;
        if (i < 0 || j < 0 || i >= g.w || j >= g.h) continue;
        const k = j * g.w + i;
        if (!isOpen(g, k)) continue;
        const d = di * di + dj * dj;
        if (d < bd) {
          bd = d;
          best = k;
        }
      }
    }
    if (best >= 0) return best;
  }
  return -1;
}

/* ---------------------------------------------------------------- search */

class Heap {
  k: number[] = [];
  p: number[] = [];
  push(key: number, pr: number) {
    const { k, p } = this;
    let i = k.length;
    k.push(key);
    p.push(pr);
    while (i > 0) {
      const u = (i - 1) >> 1;
      if (p[u] <= pr) break;
      k[i] = k[u];
      p[i] = p[u];
      i = u;
    }
    k[i] = key;
    p[i] = pr;
  }
  pop(): number {
    const { k, p } = this;
    const top = k[0];
    const lk = k.pop()!;
    const lp = p.pop()!;
    if (k.length) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= k.length) break;
        if (c + 1 < k.length && p[c + 1] < p[c]) c++;
        if (p[c] >= lp) break;
        k[i] = k[c];
        p[i] = p[c];
        i = c;
      }
      k[i] = lk;
      p[i] = lp;
    }
    return top;
  }
  get size() {
    return this.k.length;
  }
}

const NB = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const;

export interface Search {
  dist: Float64Array;
  prev: Int32Array;
}

/**
 * Cheapest walking cost from any start cell. Never cuts a corner past a building. With `stopAt`,
 * returns as soon as the cheapest of those cells is settled (its cost is final).
 */
export function search(g: WalkGrid, starts: number[], stopAt?: ReadonlySet<number>): Search & { reached: number } {
  const n = g.w * g.h;
  const dist = new Float64Array(n).fill(Infinity);
  const prev = new Int32Array(n).fill(-1);
  const done = new Uint8Array(n);
  const h = new Heap();
  for (const s of starts) {
    if (s < 0 || dist[s] === 0) continue;
    dist[s] = 0;
    h.push(s, 0);
  }
  const { w, cost, cell } = g;
  while (h.size) {
    const k = h.pop();
    if (done[k]) continue;
    done[k] = 1;
    if (stopAt?.has(k)) return { dist, prev, reached: k };
    const dk = dist[k];
    const i = k % w;
    const j = (k - i) / w;
    for (const [di, dj] of NB) {
      const ii = i + di;
      const jj = j + dj;
      if (ii < 0 || jj < 0 || ii >= w || jj >= g.h) continue;
      const kk = jj * w + ii;
      const c = (cost[k] + cost[kk]) / 2;
      if (!Number.isFinite(c)) continue;
      if (di && dj && (!Number.isFinite(cost[j * w + ii]) || !Number.isFinite(cost[jj * w + i]))) continue;
      const nd = dk + c * (di && dj ? Math.SQRT2 : 1) * cell;
      if (nd < dist[kk]) {
        dist[kk] = nd;
        prev[kk] = k;
        h.push(kk, nd);
      }
    }
  }
  return { dist, prev, reached: -1 };
}

/** Cell centres from the search start to `end` (start first). */
export function trace(g: WalkGrid, prev: Int32Array, end: number): XZ[] {
  const out: XZ[] = [];
  let k = end;
  let guard = 0;
  while (k !== -1 && guard++ < prev.length) {
    out.push(cellCenter(g, k));
    k = prev[k];
  }
  return out.reverse();
}

/* ---------------------------------------------------------------- line shape */

/**
 * Sample spacing along a segment and the half-width of the box checked at each sample (m). The box
 * is wider than half the spacing, so every point of the segment, a grid corner included, keeps at
 * least 5 cm from a building cell.
 */
const SAMPLE_M = 0.2;
const EDGE_M = 0.15;

/**
 * True when a straight segment stays clear of every building cell (it cannot slip diagonally between
 * two buildings at a shared corner) and crosses no cell
 * costlier than maxCost (no shortcut over the railway or outside the fence the search avoided).
 */
export function segmentClear(g: WalkGrid, a: XZ, b: XZ, maxCost = Infinity): boolean {
  const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / SAMPLE_M));
  for (let s = 0; s <= n; s++) {
    const x = a[0] + ((b[0] - a[0]) * s) / n;
    const z = a[1] + ((b[1] - a[1]) * s) / n;
    if (!(g.cost[toCell(g, x, z)] <= maxCost)) return false;
    for (const dx of [-EDGE_M, EDGE_M]) {
      for (const dz of [-EDGE_M, EDGE_M]) if (!Number.isFinite(g.cost[toCell(g, x + dx, z + dz)])) return false;
    }
  }
  return true;
}

/**
 * Straightens a traced cell path (cell centres) without leaving it: from each kept point, jump to the
 * farthest later point whose straight segment is still clear, otherwise follow the grid step. Points
 * are cell centres, so rounding to 0.1 m changes nothing; the result never crosses a building.
 */
export function straightenPath(g: WalkGrid, p: XZ[]): XZ[] {
  if (p.length <= 2) return p;
  const costAt = (q: XZ) => g.cost[toCell(g, q[0], q[1])];
  const out: XZ[] = [p[0]];
  let i = 0;
  while (i < p.length - 1) {
    let best = i + 1;
    let maxCost = Math.max(costAt(p[i]), costAt(p[i + 1]));
    for (let j = i + 2; j < p.length; j++) {
      maxCost = Math.max(maxCost, costAt(p[j]));
      if (!segmentClear(g, p[i], p[j], maxCost)) break;
      best = j;
    }
    out.push(p[best]);
    i = best;
  }
  return out;
}

const r1 = (n: number) => Math.round(n * 10) / 10;
export const flatOf = (p: XZ[]): Flat => p.flatMap(([x, z]) => [r1(x), r1(z)]);

/** Length of a flat [x, z, ...] line: metres are always measured on the line as stored and drawn. */
export function flatLength(p: Flat): number {
  let s = 0;
  for (let i = 2; i < p.length; i += 2) s += Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
  return s;
}

/* ---------------------------------------------------------------- footprint approaches */

interface Face {
  side: Side;
  /** outward unit normal */
  nx: number;
  nz: number;
  /** face midpoint */
  mx: number;
  mz: number;
}

const ptsOf = (rings: Flat[]): XZ[] => rings.flatMap((r) => {
  const out: XZ[] = [];
  for (let i = 0; i < r.length; i += 2) out.push([r[i], r[i + 1]]);
  return out;
});

const sideOf = (nx: number, nz: number): Side => (Math.abs(nx) >= Math.abs(nz) ? (nx > 0 ? 'E' : 'W') : nz > 0 ? 'S' : 'N');

/** The four faces of the footprint's minimum-area oriented box, labelled by compass side. */
export function footprintFaces(rings: Flat[]): Face[] {
  const pts = ptsOf(rings);
  let cx = 0;
  let cz = 0;
  for (const p of pts) {
    cx += p[0];
    cz += p[1];
  }
  cx /= pts.length;
  cz /= pts.length;
  let best = { area: Infinity, ang: 0, u0: 0, u1: 0, v0: 0, v1: 0 };
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const cs = Math.cos(ang);
    const sn = Math.sin(ang);
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const p of pts) {
      const u = (p[0] - cx) * cs + (p[1] - cz) * sn;
      const v = -(p[0] - cx) * sn + (p[1] - cz) * cs;
      u0 = Math.min(u0, u); u1 = Math.max(u1, u);
      v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    }
    const area = (u1 - u0) * (v1 - v0);
    if (area < best.area - 1e-6) best = { area, ang, u0, u1, v0, v1 };
  }
  const cs = Math.cos(best.ang);
  const sn = Math.sin(best.ang);
  const uc = (best.u0 + best.u1) / 2;
  const vc = (best.v0 + best.v1) / 2;
  const at = (u: number, v: number): XZ => [cx + u * cs - v * sn, cz + u * sn + v * cs];
  const faces: Face[] = [];
  for (const [u, v, nu, nv] of [[best.u1, vc, 1, 0], [best.u0, vc, -1, 0], [uc, best.v1, 0, 1], [uc, best.v0, 0, -1]] as const) {
    const [mx, mz] = at(u, v);
    const nx = nu * cs - nv * sn;
    const nz = nu * sn + nv * cs;
    faces.push({ side: sideOf(nx, nz), nx, nz, mx, mz });
  }
  return faces;
}

/**
 * One reachable approach per requested side: the open cell nearest to a point just beyond the middle
 * of that face. A side with no open ground within a few metres (a wall against another stall, the
 * fence, the railway) gets none. `reachable` filters cells cut off from the site's paths.
 */
export function approachPoints(
  g: WalkGrid,
  owner: string,
  rings: Flat[],
  sides: readonly Side[] | 'all',
  basis: AccessBasis,
  reachable?: (k: number) => boolean,
): AccessPoint[] {
  const out: AccessPoint[] = [];
  for (const f of footprintFaces(rings)) {
    if (sides !== 'all' && !sides.includes(f.side)) continue;
    if (out.some((p) => p.side === f.side)) continue;
    const k = snapOpen(g, f.mx + f.nx * STEP_OUT_M, f.mz + f.nz * STEP_OUT_M, SNAP_MAX_M);
    if (k < 0 || (reachable && !reachable(k))) continue;
    const [x, z] = cellCenter(g, k);
    // The snapped cell must stay on this side of the footprint, not wrap round to a neighbour face.
    if ((x - f.mx) * f.nx + (z - f.mz) * f.nz < -0.5) continue;
    out.push({ id: `${owner}:${f.side}`, side: f.side, x, z, basis });
  }
  return out;
}

/* ---------------------------------------------------------------- routes */

export interface AccessRoute {
  /** flat [x, z, ...] site metres, from the origin cell to the chosen approach */
  path: Flat;
  meters: number;
  mins: number;
  end: AccessPoint;
}

export const minsFor = (meters: number) => Math.max(1, Math.round(meters / WALK_SPEED_MS / 60));

/**
 * Shortest walk from any origin cell to whichever approach is cheapest to reach from there. Path,
 * metres and minutes all describe the same line to the same endpoint. Null when nothing is reachable.
 */
export function routeToAccess(g: WalkGrid, origins: number[], targets: readonly AccessPoint[]): AccessRoute | null {
  const byCell = new Map<number, AccessPoint>();
  for (const t of targets) {
    const k = toCell(g, t.x, t.z);
    if (!byCell.has(k)) byCell.set(k, t);
  }
  const starts = origins.filter((k) => k >= 0);
  if (!starts.length || !byCell.size) return null;
  const hit = starts.find((k) => byCell.has(k));
  if (hit !== undefined) {
    const [x, z] = cellCenter(g, hit);
    return { path: [r1(x), r1(z)], meters: 0, mins: 0, end: byCell.get(hit)! };
  }
  const s = search(g, starts, new Set(byCell.keys()));
  if (s.reached < 0) return null;
  return routeFromCell(g, s.prev, s.reached, byCell.get(s.reached)!);
}

function routeFromCell(g: WalkGrid, prev: Int32Array, end: number, point: AccessPoint): AccessRoute {
  const path = flatOf(straightenPath(g, trace(g, prev, end)));
  const meters = Math.round(flatLength(path));
  return { path, meters, mins: minsFor(meters), end: point };
}

/**
 * Same result as routeToAccess, read off a full search already run from the origin: one search per
 * origin serves every destination (a list of 180 places costs one search, not 180).
 */
export function routeInTree(g: WalkGrid, tree: Search, targets: readonly AccessPoint[]): AccessRoute | null {
  let best = -1;
  let point: AccessPoint | null = null;
  for (const t of targets) {
    const k = toCell(g, t.x, t.z);
    if (tree.dist[k] < (best < 0 ? Infinity : tree.dist[best])) {
      best = k;
      point = t;
    }
  }
  if (best < 0 || !point) return null;
  if (tree.dist[best] === 0) {
    const [x, z] = cellCenter(g, best);
    return { path: [r1(x), r1(z)], meters: 0, mins: 0, end: point };
  }
  return routeFromCell(g, tree.prev, best, point);
}
