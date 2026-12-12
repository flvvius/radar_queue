/**
 * Route walkers for the Ops twin (3D and 2D share this).
 *
 * Walkers move in simulated time along the real site paths: metres per simulated second
 * = WALK_SPEED_M_PER_SEC (1.25 m/s, 75 m/min) x a personal pace (0.8-1.2) x a crowd
 * slow-down from the fused density grid. Simulated seconds = wall seconds x the timeline
 * speed, 0 while paused. A frame gap over MAX_FRAME_GAP_MS (hidden tab, paused rAF,
 * debugger) advances nothing, so nobody leaps to catch up.
 *
 * Presentation only: nothing here feeds counts, demand or the queue model.
 */
import type { CrowdFeed, RadarWorldState } from '@/engine/types';
import { WALK_SPEED_M_PER_SEC } from '@/engine/nibiru-venues';
import { SITE_ROUTES } from '@/engine/site-geo.generated';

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

/** Segment index i (pts[i-1] -> pts[i]) holding distance d. */
function segAt(p: Polyline, d: number): number {
  let i = 1;
  while (i < p.cum.length - 1 && p.cum[i] < d) i++;
  return i;
}

export function samplePolyline(p: Polyline, d: number, out: { x: number; z: number }): void {
  const dd = Math.max(0, Math.min(p.length, d));
  const i = segAt(p, dd);
  const seg = p.cum[i] - p.cum[i - 1] || 1;
  const f = (dd - p.cum[i - 1]) / seg;
  out.x = p.pts[i - 1].x + (p.pts[i].x - p.pts[i - 1].x) * f;
  out.z = p.pts[i - 1].z + (p.pts[i].z - p.pts[i - 1].z) * f;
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

const flatPts = (f: number[]) => {
  const out: { x: number; z: number }[] = [];
  for (let i = 0; i < f.length; i += 2) out.push({ x: f[i], z: f[i + 1] });
  return out;
};

/** Route 0 = Arena -> BAR 13. Routes 1.. = Arena -> BAR 13 -> Target bar, along the real paths. */
export function buildRoutes(targetIds: readonly string[]) {
  const legA = flatPts(SITE_ROUTES.arenaToOrigin ?? []);
  const routes: { id: string; line: Polyline }[] = [{ id: 'bar-nord', line: makePolyline(legA) }];
  for (const id of targetIds) {
    const legB = flatPts(SITE_ROUTES[id] ?? []).slice(1);
    routes.push({ id, line: makePolyline([...legA, ...legB]) });
  }
  return { routes, legALength: routes[0].line.length };
}

/* ------------------------------------------------------------------ time */

/** A longer gap between frames means the view was paused or hidden: advance nothing. */
export const MAX_FRAME_GAP_MS = 250;

/** Wall seconds this frame may advance; 0 after a pause/background gap. */
export function frameSeconds(gapMs: number): number {
  return gapMs > 0 && gapMs <= MAX_FRAME_GAP_MS ? gapMs / 1000 : 0;
}

/** Simulated seconds per wall second: the timeline speed, 0 while paused. */
export function simRate(state: RadarWorldState | null): number {
  if (!state) return 1;
  if (state.sim?.paused) return 0;
  const s = state.sim?.speed ?? state.simSpeed ?? 1;
  return Number.isFinite(s) && s > 0 ? s : 0;
}

/**
 * Walking-speed share at a crowd density (people/m²): Weidmann's fundamental diagram,
 * v/v0 = 1 - exp(-1.913 (1/rho - 1/5.4)), floored so a dense crowd still shuffles.
 */
export function crowdSpeedShare(rho: number): number {
  if (!(rho > 0.05)) return 1;
  const v = 1 - Math.exp(-1.913 * (1 / rho - 1 / 5.4));
  return Math.max(0.12, Math.min(1, v));
}

/** Fused density (people/m²) at a site point; 0 outside the grid. */
export function densityAt(feed: CrowdFeed | null, x: number, z: number): number {
  if (!feed) return 0;
  const c = Math.floor((x - feed.originX_m) / feed.cellM);
  const r = Math.floor((z - feed.originZ_m) / feed.cellM);
  if (c < 0 || r < 0 || c >= feed.cols || r >= feed.rows) return 0;
  const v = feed.fused[r * feed.cols + c];
  return v > 0 ? v : 0;
}

/* --------------------------------------------------------------- walkers */

export interface Walkers {
  n: number;
  route: Uint8Array;
  dist: Float32Array;
  /** Personal pace multiplier around the 1.25 m/s reference */
  pace: Float32Array;
  lateral: Float32Array;
  /** +1 forward; -1 walking back to BAR 13 after their target stopped */
  dir: Int8Array;
}

export function createWalkers(n: number, firstLength: number, rand: () => number): Walkers {
  const w: Walkers = {
    n,
    route: new Uint8Array(n),
    dist: new Float32Array(n),
    pace: new Float32Array(n),
    lateral: new Float32Array(n),
    dir: new Int8Array(n).fill(1),
  };
  for (let i = 0; i < n; i++) {
    w.dist[i] = rand() * firstLength;
    w.pace[i] = 0.8 + rand() * 0.4;
    w.lateral[i] = (rand() * 2 - 1) * MAX_LATERAL_M;
  }
  return w;
}

export interface StepOpts {
  routes: { id: string; line: Polyline }[];
  legALength: number;
  /** Routes whose target bar stopped or left the Campaign (route 0 never is). */
  stoppedRoute: boolean[];
  /** New route for walker i (called on respawn or when a target stops on the shared leg). */
  pickRoute: (i: number) => number;
  /** Speed share 0..1 at a point (crowding); default 1. */
  slowAt?: (x: number, z: number) => number;
  rand: () => number;
}

const at = { x: 0, z: 0 };

/**
 * Advance every walker by `simSec` simulated seconds. Routes 1.. share route 0 as their
 * first leg, so switching route on that leg never moves anyone. A walker past BAR 13 whose
 * target stops turns round to BAR 13 instead of jumping; one who arrives fades out and a
 * new one starts at the Arena (callers hide it for that frame via the returned flags).
 */
export function stepWalkers(w: Walkers, simSec: number, o: StepOpts, respawned?: Uint8Array): void {
  for (let i = 0; i < w.n; i++) {
    if (respawned) respawned[i] = 0;
    let ri = w.route[i];
    if (ri !== 0 && o.stoppedRoute[ri]) {
      if (w.dist[i] <= o.legALength) {
        ri = o.pickRoute(i);
        if (o.stoppedRoute[ri]) ri = 0;
        w.dir[i] = 1;
      } else {
        w.dir[i] = -1;
      }
      w.route[i] = ri;
    }
    if (simSec <= 0) continue;
    const line = o.routes[ri].line;
    let share = 1;
    if (o.slowAt) {
      samplePolyline(line, w.dist[i], at);
      share = o.slowAt(at.x, at.z);
    }
    const step = WALK_SPEED_M_PER_SEC * w.pace[i] * share * simSec;
    if (w.dir[i] < 0) {
      w.dist[i] -= step;
      if (w.dist[i] <= o.legALength) {
        // Back on the shared leg: BAR 13 is where they go now.
        w.dir[i] = 1;
        w.route[i] = 0;
        w.dist[i] = o.legALength;
      }
    } else {
      w.dist[i] += step;
    }
    if (w.dist[i] >= o.routes[w.route[i]].line.length) {
      w.dist[i] = o.rand() * 4;
      w.dir[i] = 1;
      w.route[i] = o.pickRoute(i);
      if (o.stoppedRoute[w.route[i]]) w.route[i] = 0;
      w.lateral[i] = (o.rand() * 2 - 1) * MAX_LATERAL_M;
      if (respawned) respawned[i] = 1;
    }
  }
}
