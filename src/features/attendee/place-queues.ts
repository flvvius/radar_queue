import type { QueueSeverity, VenueLiveState, VenueNode } from '@/engine/types';
import { NIBIRU_VENUES, WALK_SPEED_M_PER_SEC } from '@/engine/nibiru-venues';
import { SITE_SVG_FRAME } from '@/engine/site-geo.generated';
import { siteToSvg, type Flat, type SiteModel } from '@/lib/site-model';
import { approachPoints, cellCenter, snapOpen, type AccessPoint, type WalkGrid } from './entrance-route';

/**
 * Every public place on the site for the fan map, with a rough wait for the ones without a sensor.
 *
 * Only the monitored venues (NIBIRU_VENUES) have a measured wait. Every other stall, bar, ride or
 * booth gets an estimate: a typical wait for its kind, scaled by how loaded the nearest measured
 * venues are right now. The UI always marks it "~" and says it is an estimate.
 */

export type PlaceKind =
  | 'bar'
  | 'food'
  | 'coffee'
  | 'ride'
  | 'activity'
  | 'shop'
  | 'beauty'
  | 'topup'
  | 'gate'
  | 'wc'
  | 'medical'
  | 'info'
  | 'police';

export interface MapPlace {
  id: string;
  kind: PlaceKind;
  name: string;
  /** site metres */
  x: number;
  z: number;
  /** attendee SVG units */
  svgX: number;
  svgY: number;
  /** lowest zoom tier that shows it: 0 always, 1 mid, 2 close */
  tier: 0 | 1 | 2;
  /** placement priority, higher first */
  rank: number;
}

export const PLACE_KIND_LABEL: Record<PlaceKind, string> = {
  bar: 'Bar',
  food: 'Mâncare',
  coffee: 'Cafea',
  ride: 'Distracție',
  activity: 'Activitate',
  shop: 'Magazin',
  beauty: 'Beauty',
  topup: 'Top-up',
  gate: 'Intrare',
  wc: 'Toalete',
  medical: 'Prim ajutor',
  info: 'Info',
  police: 'Poliție',
};

const GENERIC_NAME_EN: Record<string, string> = {
  'Prim ajutor': 'First aid',
  'Intrare festival': 'Festival entrance',
  Poliție: 'Police',
  'Bar festival': 'Festival bar',
  Poarta: 'Gate',
};

/** Generic place names (first aid, gates, police) in the fan's language; real names stay as they are. */
export function placeName(name: string, t: { locale: 'ro' | 'en' }): string {
  if (t.locale !== 'en') return name;
  // Numbered twins keep their number: «Bar festival 7» → «Festival bar 7», «Poarta 2» → «Gate 2».
  const m = /^(.*?)((?:\s+\d+)?)$/.exec(name);
  const base = m?.[1] ?? name;
  return (GENERIC_NAME_EN[base] ?? base) + (m?.[2] ?? '');
}

export const PLACE_KIND_LABEL_EN: Record<PlaceKind, string> = {
  bar: 'Bar',
  food: 'Food',
  coffee: 'Coffee',
  ride: 'Ride',
  activity: 'Activity',
  shop: 'Shop',
  beauty: 'Beauty',
  topup: 'Top-up',
  gate: 'Entrance',
  wc: 'Toilets',
  medical: 'First aid',
  info: 'Info',
  police: 'Police',
};

/** Typical wait at a normal load, minutes. Null: nobody queues there. */
const BASE_WAIT: Record<PlaceKind, number | null> = {
  bar: 4,
  food: 5,
  coffee: 3,
  ride: 7,
  activity: 5,
  shop: 1,
  beauty: 9,
  topup: 3,
  gate: 4,
  wc: 3,
  medical: null,
  info: null,
  police: null,
};

/** Monitored kinds that say how loaded the area is, with their wait at a normal load. */
const LOAD_REF: Partial<Record<VenueNode['kind'], number>> = { bar: 5, food: 6, toilet: 4 };

const CATEGORY_KIND: Record<string, PlaceKind> = {
  nightlife: 'bar',
  food: 'food',
  coffee: 'coffee',
  entertainment: 'ride',
  activities: 'activity',
  shopping: 'shop',
  beauty: 'beauty',
};

function centroid(r: Flat): [number, number] {
  let x = 0;
  let z = 0;
  const n = r.length / 2;
  for (let i = 0; i < r.length; i += 2) {
    x += r[i];
    z += r[i + 1];
  }
  return [x / n, z / n];
}

function area(r: Flat): number {
  let a = 0;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) a += (r[j] + r[i]) * (r[j + 1] - r[i + 1]);
  return Math.abs(a / 2);
}

function kindOf(c: string, n: string): PlaceKind | null {
  if (c === 'entries') return 'gate';
  if (c === 'toilets') return 'wc';
  if (/medical/i.test(n)) return 'medical';
  if (/help desk/i.test(n)) return 'info';
  if (n === 'MAI') return 'police';
  if (/^top-up/i.test(n)) return 'topup';
  return CATEGORY_KIND[c] ?? null;
}

function nameOf(kind: PlaceKind, n: string): string {
  if (kind === 'gate') return n.replace(/^Poarta Acces\s*/i, 'Poarta ');
  if (kind === 'wc') return 'WC';
  if (kind === 'medical') return 'Prim ajutor';
  if (kind === 'info') return 'Info';
  if (kind === 'police') return 'Poliție';
  if (kind === 'topup') return 'Top-up';
  return n;
}

const SERVICE: ReadonlySet<PlaceKind> = new Set(['gate', 'wc', 'medical']);

/** Places that already carry a live pin: their buildings, or the same kind within 25 m. */
function coveredByVenue(kind: PlaceKind, buildingId: string, x: number, z: number): boolean {
  for (const v of NIBIRU_VENUES) {
    if (v.mapFeatureIds?.includes(buildingId)) return true;
    const same = (kind === 'bar' && v.kind === 'bar') || (kind === 'wc' && v.kind === 'toilet') || (kind === 'food' && v.kind === 'food');
    if (same && Math.hypot(v.x_m - x, v.z_m - z) < 25) return true;
  }
  return false;
}

/** True for every place where fans queue: these always show a wait on the map. */
export function hasQueue(kind: PlaceKind): boolean {
  return BASE_WAIT[kind] !== null;
}

export function buildMapPlaces(site: SiteModel, festival: boolean): MapPlace[] {
  const raw: Omit<MapPlace, 'svgX' | 'svgY' | 'tier'>[] = [];
  for (const b of site.buildings) {
    if (!b.n) continue;
    const kind = kindOf(b.c, b.n);
    if (!kind) continue;
    const [x, z] = centroid(b.r);
    if (coveredByVenue(kind, b.id, x, z)) continue;
    // Gates, WC and first aid first, then by footprint: big stalls win the space.
    raw.push({ id: b.id, kind, name: nameOf(kind, b.n), x, z, rank: (SERVICE.has(kind) ? 1e5 : 0) + area(b.r) });
  }
  if (festival) {
    const add = (pts: [number, number][], kind: PlaceKind, name: string) =>
      pts.forEach(([x, z], i) => raw.push({ id: `fest-${kind}-${i}`, kind, name, x, z, rank: SERVICE.has(kind) ? 1e5 : 40 }));
    add(site.festival.entrances, 'gate', 'Intrare festival');
    add(site.festival.toilets, 'wc', 'WC');
    add(site.festival.topups, 'topup', 'Top-up');
    add(site.festival.bars, 'bar', 'Bar festival');
  }
  raw.sort((a, b) => b.rank - a.rank);
  // One marker per cluster of the same thing (top-up rows, the Ursus bar pieces).
  const kept: typeof raw = [];
  for (const p of raw) {
    const near = p.kind === 'topup' || p.kind === 'wc' || p.kind === 'gate' ? 30 : 18;
    if (kept.some((q) => q.kind === p.kind && q.name === p.name && Math.hypot(p.x - q.x, p.z - q.z) < near)) continue;
    kept.push(p);
  }
  // The 14 biggest stalls show at mid zoom; everything else when the fan zooms closer.
  let big = 0;
  return kept.map((p) => {
    const s = siteToSvg(p.x, p.z);
    let tier: 0 | 1 | 2 = 2;
    if (SERVICE.has(p.kind)) tier = 0;
    else if (p.kind === 'topup' || p.kind === 'info' || p.kind === 'police') tier = 1;
    else if (big < 14) {
      big += 1;
      tier = 1;
    }
    return { ...p, svgX: s.x, svgY: s.y, tier };
  });
}

/** Stable 0..1 per place, so an estimate does not flicker between renders. */
function hash01(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return ((h >>> 0) % 1000) / 1000;
}

export interface PlaceEstimate {
  waitMin: number;
  severity: QueueSeverity;
  /** The nearest measured venue the estimate leans on. */
  basis: { venueId: string; waitMin: number; distM: number };
}

/** Same thresholds as the server: jam ≥ 9, build ≥ 5. */
function severityOf(min: number): QueueSeverity {
  return min >= 9 ? 'jam' : min >= 5 ? 'build' : 'clear';
}

/** Rough wait for a place without a sensor, or null when nobody queues there or nothing is measured. */
export function estimatePlaceWait(place: MapPlace, live: Record<string, VenueLiveState>): PlaceEstimate | null {
  const base = BASE_WAIT[place.kind];
  if (base === null) return null;
  const refs: { v: VenueNode; st: VenueLiveState; d: number; ratio: number }[] = [];
  for (const v of NIBIRU_VENUES) {
    const ref = LOAD_REF[v.kind];
    const st = live[v.id];
    if (!ref || !st || st.opStatus !== 'open' || st.severity === 'outage') continue;
    const d = Math.hypot(v.x_m - place.x, v.z_m - place.z);
    refs.push({ v, st, d, ratio: st.effectiveWaitMin / ref });
  }
  if (!refs.length) return null;
  refs.sort((a, b) => a.d - b.d);
  const near = refs.slice(0, 2);
  let wSum = 0;
  let rSum = 0;
  for (const r of near) {
    const w = 1 / (r.d + 40);
    wSum += w;
    rSum += w * r.ratio;
  }
  const load = Math.min(2.5, Math.max(0.4, rSum / wSum));
  const jitter = 0.75 + hash01(place.id) * 0.5;
  const waitMin = Math.max(1, Math.round(base * load * jitter));
  const b = near[0];
  return {
    waitMin,
    severity: severityOf(waitMin),
    basis: { venueId: b.v.id, waitMin: Math.round(b.st.effectiveWaitMin), distM: Math.round(b.d) },
  };
}

const M_PER_SVG = 1 / SITE_SVG_FRAME.scale;

/** Straight-line distance from an SVG point, with a 1.3 detour for the alleys. */
export function walkFromSvg(place: MapPlace, from: { svgX: number; svgY: number }): { meters: number; mins: number } {
  const meters = Math.round(Math.hypot(place.svgX - from.svgX, place.svgY - from.svgY) * M_PER_SVG * 1.3);
  return { meters, mins: Math.max(1, Math.round(meters / WALK_SPEED_M_PER_SEC / 60)) };
}

/** Official site gates on the Nibiru map: their location is official, the side used is not. */
const OFFICIAL_GATES: ReadonlySet<string> = new Set(['nib-156', 'nib-008']);

/**
 * Where a route to a place may end (#9): a reachable side of its footprint, never its label. The side
 * the official map turns the build to face when it has one, else every side with open ground. A
 * festival-map marker has no footprint, so its nearest open cell, marked estimated.
 */
export function placeAccess(site: SiteModel, grid: WalkGrid, place: MapPlace): AccessPoint[] {
  const b = site.buildings.find((q) => q.id === place.id);
  if (b) {
    const gate = OFFICIAL_GATES.has(b.id);
    if (b.f && !gate) {
      const front = approachPoints(grid, b.id, [b.r], [b.f], 'official-facing');
      if (front.length) return front;
    }
    const all = approachPoints(grid, b.id, [b.r], 'all', gate ? 'official-gate' : 'estimated');
    if (all.length) return all;
  }
  const k = snapOpen(grid, place.x, place.z, 30);
  if (k < 0) return [];
  const [x, z] = cellCenter(grid, k);
  return [{ id: `${place.id}:pt`, side: null, x, z, basis: 'estimated' }];
}
