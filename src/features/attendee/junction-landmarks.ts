/**
 * Visual junction guide (#53): one shared catalog of Nibiru decision points, reused by every route.
 * Pure logic, no React. Positions stay on the phone (same rule as walk-nav.ts).
 *
 * - Each junction sits on the walkable paths at (x, z) in site metres and names a tall, lit
 *   landmark you can see over a crowd (truss, arch, tower, sign), not the ground under people's feet.
 * - Images live in /landmarks/manifest.json (junction id -> condition -> file), not in code, so real
 *   on-site day / night photos replace the schematic renders without a code change.
 */
import { VENUE_BY_ID } from '@/engine/nibiru-venues';
import type { Pt } from './walk-nav';

export type LandmarkShape = 'truss' | 'arch' | 'tower' | 'wheel' | 'dome' | 'sign' | 'tent';
export type VisualCondition = 'day' | 'dusk' | 'night';

export interface Junction {
  id: string;
  /** Decision point on the walkable path, site metres. */
  x: number;
  z: number;
  /** Where the landmark itself stands (for "on your left / right"); defaults to the junction. */
  look?: Pt;
  /** Nearest venue (existing venue id): used as the zone when the fan confirms here. */
  zoneId: string;
  /** This junction is the venue's own arrival landmark. */
  venue?: boolean;
  shape: LandmarkShape;
  title: { ro: string; en: string };
  /** Short elevated-landmark cue. */
  cue: { ro: string; en: string };
}

const j = (
  id: string,
  x: number,
  z: number,
  zoneId: string,
  shape: LandmarkShape,
  title: [string, string],
  cue: [string, string],
  extra: Partial<Junction> = {},
): Junction => ({ id, x, z, zoneId, shape, title: { ro: title[0], en: title[1] }, cue: { ro: cue[0], en: cue[1] }, ...extra });

/** 25 canonical junctions. Ids are stable: the image manifest and the tests key on them. */
export const JUNCTIONS: Junction[] = [
  // Venue arrival landmarks
  j('arena', -71, 131, 'nibiru-arena', 'truss', ['Nibiru Arena', 'Nibiru Arena'], ['Turnurile de lumini ale scenei Arena', 'The Arena stage light towers'], { venue: true, look: { x: -70, z: 166 } }),
  j('bar13', -91, 88, 'bar-nord', 'sign', ['BAR 13', 'BAR 13'], ['Panoul luminos BAR 13, lângă House of Glo', 'The lit BAR 13 sign next to House of Glo'], { venue: true, look: { x: -96, z: 90 } }),
  j('redbull', -67, 37, 'motans-bar', 'tower', ['Red Bull Bar', 'Red Bull Bar'], ['Turnul LIDL #1 chiar în spatele barului', 'LIDL Tower #1 right behind the bar'], { venue: true, look: { x: -69, z: 22 } }),
  j('central', 169, -29, 'center-stage', 'truss', ['Central Stage', 'Central Stage'], ['Structura mare a scenei, cu ecranele aprinse', 'The big stage truss with its lit screens'], { venue: true, look: { x: 179, z: -36 } }),
  j('ursus-remix', 145, 73, 'sunset-bar', 'sign', ['Ursus Remix', 'Ursus Remix'], ['Firma Ursus deasupra barului de pe plajă', 'The Ursus sign above the beach bar'], { venue: true, look: { x: 152, z: 75 } }),
  j('beer-garden', -169, -145, 'beer-garden', 'wheel', ['Beer Garden', 'Beer Garden'], ['Roata de 40 m, luminată noaptea', 'The 40 m wheel, lit at night'], { venue: true, look: { x: -152, z: -97 } }),
  j('food-court', 31, -35, 'food-court', 'sign', ['KFC / Taco Bell', 'KFC / Taco Bell'], ['Firmele roșii KFC și Taco Bell', 'The red KFC and Taco Bell signs'], { venue: true, look: { x: 46, z: -31 } }),
  j('poarta2', 97, 203, 'water-sud', 'arch', ['Poarta 2 · apă', 'Gate 2 · water'], ['Arcada Poarta Acces 2', 'The Gate 2 entrance arch'], { venue: true, look: { x: 77, z: 207 } }),
  j('lidl-water', 191, 15, 'water-center', 'sign', ['Apă · LIDL', 'Water · LIDL'], ['Firma LIDL de pe clădirea joasă', 'The LIDL sign on the low building'], { venue: true, look: { x: 210, z: 22 } }),
  j('wc-est', 105, -69, 'wc-promenada', 'sign', ['WC Est', 'East toilets'], ['Panoul alb WC pe stâlp', 'The white WC sign on a pole'], { venue: true, look: { x: 108, z: -78 } }),
  // Path decision points
  j('arena-fork', -63, 61, 'bar-nord', 'tower', ['Răscrucea Arena', 'Arena fork'], ['Turnurile de lumini ale Arenei în spate', 'The Arena light towers behind you'], { look: { x: -70, z: 131 } }),
  j('domes', -13, 29, 'motans-bar', 'dome', ['Domurile roz', 'Pink domes'], ['Cele două domuri roz luminate', 'The two lit pink domes'], { look: { x: -12, z: 21 } }),
  j('space-theater', 47, 17, 'food-court', 'dome', ['Space Theater', 'Space Theater'], ['Cupola Nibiru Space Theater', 'The Nibiru Space Theater dome'], { look: { x: 52, z: 48 } }),
  j('altos', 85, -19, 'wc-promenada', 'sign', ['Răscrucea Altos', 'Altos crossing'], ['Firma Altos și cafeneaua 5 to Go', 'The Altos sign and the 5 to Go café'], { look: { x: 75, z: -32 } }),
  j('central-alley', 105, -26, 'center-stage', 'truss', ['Aleea Central Stage', 'Central Stage alley'], ['Ecranele scenei Central drept înainte', 'Central Stage screens straight ahead'], { look: { x: 179, z: -36 } }),
  j('mina-square', 33, 69, 'motans-bar', 'tower', ['Mina Square', 'Mina Square'], ['Clădirea înaltă Mina Square', 'The tall Mina Square building'], { look: { x: 41, z: 43 } }),
  j('love-beach', 69, 91, 'sunset-bar', 'sign', ['Love Beach', 'Love Beach'], ['Inscripția luminoasă Love Beach', 'The glowing Love Beach letters'], { look: { x: 73, z: 81 } }),
  j('lidl-alley', 101, 49, 'water-center', 'sign', ['Aleea Kranz', 'Kranz alley'], ['Firmele Kranz și Ruby', 'The Kranz and Ruby signs'], { look: { x: 95, z: 55 } }),
  j('hype-play', 73, 137, 'water-sud', 'tower', ['Hype Play', 'Hype Play'], ['Clădirea înaltă Hype Play', 'The tall Hype Play building'], { look: { x: 48, z: 178 } }),
  j('pizza-mafia', -65, -12, 'motans-bar', 'tower', ['Aleea LIDL Tower', 'LIDL Tower alley'], ['Turnul LIDL #2 în față', 'LIDL Tower #2 ahead'], { look: { x: -115, z: -58 } }),
  j('bp-stage-path', -178, 0, 'motans-bar', 'truss', ['Aleea scenei BP', 'Main stage path'], ['Scena mare Beach, Please! pe stânga', 'The big Beach, Please! stage on your left'], { look: { x: -209, z: 82 } }),
  j('trenta', -5, -107, 'food-court', 'sign', ['Răscrucea Trenta', 'Trenta crossing'], ['Firma Trenta Pizza', 'The Trenta Pizza sign'], { look: { x: -3, z: -83 } }),
  j('gate2-path', 17, 203, 'water-sud', 'arch', ['Aleea Poarta 2', 'Gate 2 path'], ['Arcada Poarta 2 în față', 'The Gate 2 arch ahead'], { look: { x: 77, z: 207 } }),
  j('east-path', 130, 0, 'center-stage', 'truss', ['Aleea de est', 'East path'], ['Ecranele Central Stage spre est', 'Central Stage screens to the east'], { look: { x: 179, z: -36 } }),
  j('wheel-path', -110, -95, 'beer-garden', 'wheel', ['Lângă Roată', 'By the Wheel'], ['Roata de 40 m pe dreapta', 'The 40 m wheel close by'], { look: { x: -152, z: -97 } }),
];

export const JUNCTION_BY_ID: Record<string, Junction> = Object.fromEntries(JUNCTIONS.map((q) => [q.id, q]));

/** A route junction within this of the line counts as on the route. */
export const ON_ROUTE_M = 22;
/** Junctions closer than this to where the fan already is are behind, not ahead. */
const AHEAD_M = 12;
/** At most this many decision points on one walk (plus the destination). */
export const MAX_DECISIONS = 4;
/** Look this far before / after a junction to read the turn. */
const TURN_LOOK_M = 25;

export type Turn = 'left' | 'right' | 'straight';

export interface RouteJunction {
  junction: Junction;
  /** Walking metres from the route start to the junction. */
  alongM: number;
  /** Walking metres from where the fan is now. */
  aheadM: number;
  turn: Turn;
  /** Which side the landmark is on as you arrive; null when it is straight ahead or unknown. */
  side: 'left' | 'right' | null;
  isDestination: boolean;
}

const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.z - b.z);

interface Proj {
  off: number;
  alongM: number;
}

function project(route: Pt[], cumM: number[], p: Pt): Proj {
  let best: Proj = { off: dist(p, route[0]), alongM: 0 };
  for (let i = 0; i + 1 < route.length; i++) {
    const a = route[i];
    const b = route[i + 1];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const l2 = dx * dx + dz * dz;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / l2)) : 0;
    const off = Math.hypot(p.x - (a.x + t * dx), p.z - (a.z + t * dz));
    if (off < best.off) best = { off, alongM: cumM[i] + t * (cumM[i + 1] - cumM[i]) };
  }
  return best;
}

/** Point at a walking distance along the route (clamped to its ends). */
export function pointAlong(route: Pt[], cumM: number[], m: number): Pt {
  if (m <= 0) return route[0];
  for (let i = 0; i + 1 < route.length; i++) {
    if (m <= cumM[i + 1]) {
      const span = cumM[i + 1] - cumM[i];
      const t = span > 0 ? (m - cumM[i]) / span : 0;
      return { x: route[i].x + t * (route[i + 1].x - route[i].x), z: route[i].z + t * (route[i + 1].z - route[i].z) };
    }
  }
  return route[route.length - 1];
}

// Site frame: x east, z south (north up, like a screen), so cross > 0 turns clockwise = right.
const cross = (a: Pt, b: Pt) => a.x * b.z - a.z * b.x;
const sub = (a: Pt, b: Pt): Pt => ({ x: a.x - b.x, z: a.z - b.z });

function turnAt(route: Pt[], cumM: number[], alongM: number): { turn: Turn; dirIn: Pt } {
  const at = pointAlong(route, cumM, alongM);
  const dirIn = sub(at, pointAlong(route, cumM, alongM - TURN_LOOK_M));
  const dirOut = sub(pointAlong(route, cumM, alongM + TURN_LOOK_M), at);
  const li = Math.hypot(dirIn.x, dirIn.z);
  const lo = Math.hypot(dirOut.x, dirOut.z);
  if (li < 1 || lo < 1) return { turn: 'straight', dirIn };
  const sin = cross(dirIn, dirOut) / (li * lo);
  const cos = (dirIn.x * dirOut.x + dirIn.z * dirOut.z) / (li * lo);
  const deg = (Math.atan2(sin, cos) * 180) / Math.PI;
  return { turn: Math.abs(deg) < 35 ? 'straight' : deg > 0 ? 'right' : 'left', dirIn };
}

function sideOf(dirIn: Pt, from: Pt, look: Pt): 'left' | 'right' | null {
  const v = sub(look, from);
  const li = Math.hypot(dirIn.x, dirIn.z);
  const lv = Math.hypot(v.x, v.z);
  if (li < 1 || lv < 8) return null;
  const sin = cross(dirIn, v) / (li * lv);
  if (Math.abs(sin) < 0.35) return null;
  return sin > 0 ? 'right' : 'left';
}

/**
 * Decision points along what is left of a route: 2–4 shared-catalog junctions ordered by distance,
 * plus the destination's landmark. `doneM` is how far along the route the fan already is.
 */
export function junctionsAlongRoute(
  route: Pt[],
  cumM: number[],
  destId: string,
  doneM = 0,
  catalog: Junction[] = JUNCTIONS,
): RouteJunction[] {
  if (route.length < 2) return [];
  const total = cumM[cumM.length - 1] ?? 0;
  const found: RouteJunction[] = [];
  for (const q of catalog) {
    const isDestination = q.venue === true && q.zoneId === destId;
    const pr = project(route, cumM, q);
    if (pr.off > ON_ROUTE_M && !isDestination) continue;
    const alongM = isDestination ? total : pr.alongM;
    if (!isDestination && (alongM <= doneM + AHEAD_M || alongM >= total - AHEAD_M)) continue;
    const { turn, dirIn } = turnAt(route, cumM, alongM);
    const from = pointAlong(route, cumM, alongM);
    found.push({
      junction: q,
      alongM,
      aheadM: Math.max(0, alongM - doneM),
      turn: isDestination ? 'straight' : turn,
      side: sideOf(dirIn, from, q.look ?? q),
      isDestination,
    });
  }
  const dest = found.find((r) => r.isDestination);
  // Same spot twice (two names for one corner): keep the first. Then spread out the busiest walks.
  let mids = found.filter((r) => !r.isDestination).sort((a, b) => a.alongM - b.alongM);
  mids = mids.filter((r, i) => i === 0 || r.alongM - mids[i - 1].alongM >= AHEAD_M);
  if (mids.length > MAX_DECISIONS) {
    const n = mids.length;
    mids = Array.from({ length: MAX_DECISIONS }, (_, i) => mids[Math.round((i * (n - 1)) / (MAX_DECISIONS - 1))]);
  }
  return dest ? [...mids, dest] : mids;
}

/** Junctions nearest a point (or iconic ones first when nothing is known), for "What do you see?". */
export function nearbyJunctions(p: Pt | null, limit = 6, catalog: Junction[] = JUNCTIONS): Junction[] {
  if (!p) return catalog.filter((q) => q.venue).slice(0, limit);
  return [...catalog].sort((a, b) => dist(a, p) - dist(b, p)).slice(0, limit);
}

/* ---------------------------------------------------------------- conditions */

export type ConditionChoice = 'auto' | VisualCondition;

/**
 * Light outside at the festival (Constanța, July nights): day 07–20:30, dusk around sunset and
 * sunrise, night otherwise. Uses the phone's clock; the Setări override wins for demos.
 */
export function conditionAt(date: Date, choice: ConditionChoice = 'auto'): VisualCondition {
  if (choice !== 'auto') return choice;
  const h = date.getHours() + date.getMinutes() / 60;
  if (h >= 7 && h < 20.5) return 'day';
  if ((h >= 20.5 && h < 21.75) || (h >= 5.5 && h < 7)) return 'dusk';
  return 'night';
}

/** Order to try variants in: the asked one, then the nearest light, so a junction always resolves. */
export const CONDITION_FALLBACK: Record<VisualCondition, VisualCondition[]> = {
  day: ['day', 'dusk', 'night'],
  dusk: ['dusk', 'night', 'day'],
  night: ['night', 'dusk', 'day'],
};

/** Image manifest: junction id -> condition -> file under /landmarks/. */
export interface LandmarkManifest {
  v: number;
  /** Where the images come from, for the README and Setări. */
  source: string;
  junctions: Record<string, Partial<Record<VisualCondition, string>>>;
}

export function resolveVariant(
  manifest: LandmarkManifest | null,
  junctionId: string,
  condition: VisualCondition,
): { url: string; condition: VisualCondition } | null {
  const v = manifest?.junctions[junctionId];
  if (!v) return null;
  for (const c of CONDITION_FALLBACK[condition]) if (v[c]) return { url: v[c]!, condition: c };
  return null;
}

export function manifestUrls(manifest: LandmarkManifest): string[] {
  const out = new Set<string>();
  for (const v of Object.values(manifest.junctions)) for (const u of Object.values(v)) if (u) out.add(u);
  return [...out];
}

/** Sanity check used by the tests: every junction is near a real venue id. */
export function junctionZoneValid(q: Junction): boolean {
  return Boolean(VENUE_BY_ID[q.zoneId]);
}
