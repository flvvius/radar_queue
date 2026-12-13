/**
 * Moving crowd dots for the Ops twin, shared by the 3D and 2D views.
 *
 * Each moving ping in the server feed carries a stable id, a walkway (CrowdFeed.routes)
 * and progress u. This field keeps one particle per id and glides it along the same
 * walkway between feeds (site-walkways.ts builds identical lines in the browser), in
 * simulated time with the Weidmann crowd slow-down. A new feed nudges each particle
 * back toward the server's progress instead of snapping it. Green (g = 1) dots are fans
 * walking a real Voucher redirect; they arrive when the server says they do (t seconds).
 *
 * The field lives in NibiruCrowdTwin3D, above both views, so toggling 2D <-> 3D keeps
 * every dot where it was. Presentation only: nothing here feeds counts or the model.
 */
import type { CrowdFeed } from '@/engine/types';
import { WALK_SPEED_M_PER_SEC } from '@/engine/nibiru-venues';
import { lateralOf, placeOnPath, routeEnds, type Polyline, type Walkways } from '@/engine/site-walkways';

export interface Particle {
  key: string;
  /** Walkway key `a>b` */
  route: string;
  u: number;
  /** Redirect walk length in sim seconds (green dots); 0 = walks at crowd pace */
  t: number;
  lat: number;
  green: boolean;
  x: number;
  z: number;
  /** false once it reached the end of its walkway (hidden until the next feed drops it) */
  on: boolean;
}

/** Further than this from the server's position (m), a particle snaps instead of easing back. */
export const SNAP_M = 30;
/** Share of the gap to the server's progress closed when a feed arrives. */
const NUDGE = 0.5;

export class ParticleField {
  list: Particle[] = [];
  private byKey = new Map<string, Particle>();
  private feed: CrowdFeed | null = null;
  private ways: Walkways | null = null;
  private tmp = { x: 0, z: 0 };
  /** route key -> polyline; routeEnds parses a string, so look each route up once per walkway table. */
  private polys = new Map<string, Polyline | null>();

  /** The browser walkway table (from the loaded site model); null = draw at the server's points. */
  setWalkways(ways: Walkways | null): void {
    if (ways === this.ways) return;
    this.ways = ways;
    this.polys.clear();
    for (const p of this.list) this.place(p);
  }

  private poly(route: string): Polyline | null {
    if (!this.ways) return null;
    let line = this.polys.get(route);
    if (line === undefined) {
      const e = routeEnds(route);
      line = e ? this.ways.poly(e[0], e[1]) : null;
      this.polys.set(route, line);
    }
    return line;
  }

  private place(p: Particle): void {
    const line = this.poly(p.route);
    if (line) this.placeOn(p, line);
  }

  private placeOn(p: Particle, line: Polyline): void {
    placeOnPath(line, p.u * line.length, p.lat, this.tmp);
    p.x = this.tmp.x;
    p.z = this.tmp.z;
  }

  /** Take a new feed (no-op for the same object). Returns true when it changed the set. */
  sync(feed: CrowdFeed | null): boolean {
    if (feed === this.feed) return false;
    this.feed = feed;
    const routes = feed?.routes ?? [];
    const next: Particle[] = [];
    const seen = new Map<string, Particle>();
    for (const ping of feed?.pings ?? []) {
      if (ping.id === undefined || ping.r === undefined || ping.u === undefined) continue;
      const route = routes[ping.r];
      if (!route) continue;
      const green = ping.g === 1;
      const key = `${green ? 'g' : 'f'}${ping.id}`;
      let p = this.byKey.get(key);
      if (p && p.route === route) {
        const line = this.poly(route);
        const gapM = Math.abs(ping.u - p.u) * (line?.length ?? 0);
        p.u = !line || gapM > SNAP_M ? ping.u : p.u + (ping.u - p.u) * NUDGE;
        p.t = ping.t ?? 0;
        p.on = p.u < 1;
      } else {
        p = { key, route, u: ping.u, t: ping.t ?? 0, lat: lateralOf(ping.id), green, x: ping.x_m, z: ping.z_m, on: ping.u < 1 };
      }
      const line = this.poly(route);
      if (!line) {
        p.x = ping.x_m;
        p.z = ping.z_m;
      } else this.placeOn(p, line);
      seen.set(key, p);
      next.push(p);
    }
    this.byKey = seen;
    this.list = next;
    return true;
  }

  /**
   * Advance every dot by `simSec` simulated seconds (0 while paused, under reduced motion
   * or after a hidden-tab gap). `slowAt` is the walking-speed share at a point (crowding).
   */
  step(simSec: number, slowAt?: (x: number, z: number) => number): void {
    if (!(simSec > 0)) return;
    for (const p of this.list) {
      if (!p.on) continue;
      const line = this.poly(p.route);
      if (!line) continue;
      // Voucher walkers keep the server's arrival time; everyone else walks at crowd pace.
      const du = p.green && p.t > 0
        ? simSec / p.t
        : (WALK_SPEED_M_PER_SEC * (slowAt ? slowAt(p.x, p.z) : 1) * simSec) / line.length;
      p.u = Math.min(1, p.u + du);
      if (p.u >= 1) p.on = false;
      this.placeOn(p, line);
    }
  }
}
