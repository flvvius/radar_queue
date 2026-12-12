import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SITE_VENUE_ACCESS, SITE_VENUE_GEO, SITE_WALK_ENDS, SITE_WALK_M } from '../src/engine/site-geo.generated';
import { decodeWalkGrid, isOpen, routeToAccess, snapOpen, toCell, type Flat } from '../src/features/attendee/entrance-route';
import { venueApproaches } from '../scripts/site-entrances';
import { applyNavFix, atDestination, latLngToSite, startNav } from '../src/features/attendee/walk-nav';
import { SITE_ORIGIN } from '../src/engine/site-geo.generated';

const site = JSON.parse(readFileSync('public/site/nibiru-site.json', 'utf8'));
const audit = JSON.parse(readFileSync('site-data/sources/entrances.json', 'utf8'));
const grid = decodeWalkGrid(site.walkGrid);
const ids = Object.keys(SITE_VENUE_GEO);
const point = (id: string) => SITE_VENUE_ACCESS[id.split(':')[0]].points.find((p) => p.id === id)!;
const ringsOf = (venueId: string): Flat[] =>
  SITE_VENUE_GEO[venueId].featureIds.map((f) => (site.buildings.find((b: { id: string }) => b.id === f) ?? site.pads.find((p: { id: string }) => p.id === f)).r);

/**
 * Samples along the line that touch a building cell. Independent of segmentClear: finer steps and a
 * smaller box, so a line slipping diagonally between two buildings at a grid corner is caught too.
 */
function blockedSamples(p: Flat): number {
  let bad = 0;
  for (let i = 2; i < p.length; i += 2) {
    const len = Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
    const n = Math.max(1, Math.ceil(len / 0.05));
    for (let s = 0; s <= n; s++) {
      const x = p[i - 2] + ((p[i] - p[i - 2]) * s) / n;
      const z = p[i - 1] + ((p[i + 1] - p[i - 1]) * s) / n;
      for (const [dx, dz] of [[0, 0], [-0.01, -0.01], [0.01, -0.01], [-0.01, 0.01], [0.01, 0.01]]) {
        if (!Number.isFinite(grid.cost[toCell(grid, x + dx, z + dz)])) {
          bad++;
          break;
        }
      }
    }
  }
  return bad;
}

describe('venue entrances (#9)', () => {
  it('records every venue in the audit and claims no door nobody verified', () => {
    for (const id of ids) {
      const entry = audit.venues[id];
      expect(entry, id).toBeTruthy();
      expect(entry.fieldCheck.length, id).toBeGreaterThan(0);
      const acc = SITE_VENUE_ACCESS[id];
      expect(acc.points.length, id).toBeGreaterThan(0);
      for (const p of acc.points) expect(p.basis).not.toBe('verified');
      if (!acc.fallback) expect(acc.basis).toBe(entry.basis);
    }
  });

  it('ends routes on open ground outside the footprint, apart from the label anchor', () => {
    for (const id of ids) {
      const g = SITE_VENUE_GEO[id];
      for (const p of SITE_VENUE_ACCESS[id].points) {
        expect(isOpen(grid, toCell(grid, p.x, p.z)), p.id).toBe(true);
        expect(Math.hypot(p.x - g.x, p.z - g.z), p.id).toBeGreaterThan(Math.min(g.w, g.d) / 2);
      }
    }
  });

  it('uses the same endpoints for the drawn path, the metres and the ETA', () => {
    for (const [key, [fromId, toId]] of Object.entries(SITE_WALK_ENDS)) {
      const [a, b] = key.split('|');
      const p: Flat = site.paths[key];
      const from = point(fromId);
      const to = point(toId);
      expect(fromId.startsWith(`${a}:`) && toId.startsWith(`${b}:`), key).toBe(true);
      expect(Math.hypot(p[0] - from.x, p[1] - from.z), key).toBeLessThan(0.2);
      expect(Math.hypot(p[p.length - 2] - to.x, p[p.length - 1] - to.z), key).toBeLessThan(0.2);
      let len = 0;
      for (let i = 2; i < p.length; i += 2) len += Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
      expect(SITE_WALK_M[a][b], key).toBe(Math.round(len));
      expect(SITE_WALK_M[b][a], key).toBe(SITE_WALK_M[a][b]);
      expect(len, key).toBeGreaterThanOrEqual(Math.hypot(to.x - from.x, to.z - from.z) - 0.5);
    }
  });

  it('never draws a stored path or crowd route through a building, corners included', () => {
    const lines: [string, Flat][] = [...Object.entries(site.paths as Record<string, Flat>), ...Object.entries(site.routes as Record<string, Flat>)];
    expect(lines.length).toBeGreaterThan(45);
    for (const [key, p] of lines) expect(blockedSamples(p), key).toBe(0);
  });

  it('single-side venue: every route to Red Bull Bar ends at its east (official facing) side', () => {
    expect(SITE_VENUE_ACCESS['motans-bar'].points.map((p) => p.id)).toEqual(['motans-bar:E']);
    for (const [key, ends] of Object.entries(SITE_WALK_ENDS)) {
      if (key.startsWith('motans-bar|')) expect(ends[0]).toBe('motans-bar:E');
      if (key.endsWith('|motans-bar')) expect(ends[1]).toBe('motans-bar:E');
    }
  });

  it('several approaches: fans from opposite sides reach different sides of the same venue', () => {
    const used = (id: string) => new Set(Object.entries(SITE_WALK_ENDS).flatMap(([k, e]) => [k.startsWith(`${id}|`) ? e[0] : null, k.endsWith(`|${id}`) ? e[1] : null]).filter(Boolean));
    const multi = ids.filter((id) => used(id).size >= 2);
    expect(multi.length).toBeGreaterThan(0);
    // From a point just north and just south of the Arena the route ends on different sides.
    const arena = SITE_VENUE_ACCESS['nibiru-arena'].points;
    const fromN = routeToAccess(grid, [snapOpen(grid, -65, 40)], arena)!;
    const fromW = routeToAccess(grid, [snapOpen(grid, -200, 110)], arena)!;
    expect(fromN.end.id).not.toBe(fromW.end.id);
    expect(fromN.meters).toBeLessThan(60);
  });

  it('missing or blocked entrance falls back to an estimate on a reachable side', () => {
    const rings = ringsOf('bar-nord');
    const reachable = (k: number) => isOpen(grid, k);
    const none = venueApproaches(grid, 'bar-nord', rings, undefined, reachable);
    expect(none).toMatchObject({ basis: 'estimated', fallback: true });
    expect(none.points.length).toBeGreaterThan(0);
    // A listed side without open ground does not invent a door: the other reachable sides are used, marked estimated.
    const northOnly = (k: number) => reachable(k) && grid.z0 + (Math.floor(k / grid.w) + 0.5) * grid.cell > SITE_VENUE_GEO['bar-nord'].z;
    const fallback = venueApproaches(grid, 'bar-nord', rings, { sides: ['N'], basis: 'official-facing', evidence: 'x', fieldCheck: 'x' }, northOnly);
    expect(fallback).toMatchObject({ basis: 'estimated', fallback: true });
    expect(fallback.points.every((p) => p.side !== 'N')).toBe(true);
    expect(() => venueApproaches(grid, 'bar-nord', rings, undefined, () => false)).toThrow(/no reachable side/);
  });

  it('Start drum follows the line to the approach and arrives there, even at the 160 m Arena', () => {
    const pathFor = (a: string, b: string) => {
      const p = site.paths[a < b ? `${a}|${b}` : `${b}|${a}`] as Flat | undefined;
      if (!p || a < b) return p ?? null;
      const out: Flat = [];
      for (let i = p.length - 2; i >= 0; i -= 2) out.push(p[i], p[i + 1]);
      return out;
    };
    const nav = startNav({ fromZoneId: 'bar-nord', destId: 'nibiru-arena', pathFor, nowMs: 0 })!;
    const end = nav.route[nav.route.length - 1];
    const [, endId] = SITE_WALK_ENDS['bar-nord|nibiru-arena'];
    expect(Math.hypot(end.x - point(endId).x, end.z - point(endId).z)).toBeLessThan(0.2);
    const g = SITE_VENUE_GEO['nibiru-arena'];
    expect(Math.hypot(end.x - g.x, end.z - g.z)).toBeGreaterThan(30); // no extra leg to the centroid
    expect(atDestination('nibiru-arena', end)).toBe(true);
    // A GPS fix at the approach: inverse of latLngToSite.
    const k = latLngToSite(SITE_ORIGIN.lat + 0.001, SITE_ORIGIN.lng + 0.001);
    const fix = { kind: 'gps' as const, lat: SITE_ORIGIN.lat + (end.z / k.z) * 0.001, lng: SITE_ORIGIN.lng + (end.x / k.x) * 0.001, accuracyM: 8, atMs: 1 };
    expect(applyNavFix(nav, fix, pathFor).status).toBe('arrived');
  });
});
