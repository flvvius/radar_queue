/**
 * The real Nibiru / Costinești site model (public/site/nibiru-site.json, built by scripts/build-site.ts).
 *
 * Frame: metres from the official map origin. x grows east (sea), z grows south (village).
 * Rings and lines are flat [x, z, x, z, ...] arrays.
 */
import { SITE_SVG_FRAME } from '@/engine/site-geo.generated';
import type { WalkGridData } from '@/features/attendee/entrance-route';

export type Flat = number[];

export interface SiteBuilding {
  id: string;
  n: string;
  /** official category: food, nightlife, shopping, activities, entertainment, ... */
  c: string;
  h: number;
  r: Flat;
  f?: 'N' | 'S' | 'E' | 'W';
  up?: { h: number; r: Flat }[];
}

export interface SiteStage {
  id: string;
  name: string;
  r: Flat;
  w: number;
  d: number;
  rot: number;
  c: [number, number];
  facing: 'N' | 'S' | 'E' | 'W' | null;
}

export interface SiteModel {
  v: number;
  origin: { lat: number; lng: number };
  frame: { x0: number; x1: number; z0: number; z1: number };
  attribution: string[];
  dem: { x0: number; z0: number; sx: number; sz: number; w: number; h: number; dm: number[] };
  ortho: { url: string; x0: number; z0: number; x1: number; z1: number };
  sea: Flat[];
  coast: Flat[];
  beaches: Flat[];
  venue: Flat;
  camping: Flat;
  surfaces: { k: 'grass' | 'terrace' | 'path' | 'plaza' | 'concrete' | 'sand' | 'rail'; r: Flat }[];
  pads: { id: string; name?: string; k: 'enclosure' | 'padel' | 'basket' | 'rink' | 'track' | 'camping' | 'asphalt' | 'concrete'; r: Flat }[];
  buildings: SiteBuilding[];
  stages: SiteStage[];
  wheel: { id: string; c: [number, number]; rot: number; h: number } | null;
  boxes: { id: string; n: string; box: [number, number, number]; at: [number, number]; rot: number }[];
  /** [x, z, type] triples; type 0 = broadleaf, 1 = palm */
  trees: number[];
  spheres: [number, number, number, string][];
  domes: [number, number, number, string][];
  context: { h: number; r: Flat; wreck?: 1 }[];
  roads: { k: string; w: number; l: Flat }[];
  rail: Flat[];
  wreck: Flat[];
  breakwater: Flat[];
  water: Flat[];
  festival: {
    source: string;
    mainStage: { r: Flat; c: [number, number]; w: number; d: number; rot: number; face: [number, number]; tip: [number, number] };
    audience: Flat;
    vip: Flat;
    entrances: [number, number][];
    toilets: [number, number][];
    bars: [number, number][];
    topups: [number, number][];
    ziplines: Flat[];
  };
  routes: Record<string, Flat>;
  /** walking line for every venue pair, key "a|b" with a < b; it ends at the approaches in SITE_WALK_ENDS */
  paths: Record<string, Flat>;
  arenaCrowd: [number, number];
  /** the grid those paths were searched on (entrance-route.ts), absent in older builds */
  walkGrid?: WalkGridData;
}

let pending: Promise<SiteModel> | null = null;
let loaded: SiteModel | null = null;

/** Fetches the site model once per page; later calls share the same promise. */
export function loadSiteModel(): Promise<SiteModel> {
  if (loaded) return Promise.resolve(loaded);
  if (!pending) {
    pending = fetch('/site/nibiru-site.json')
      .then((r) => {
        if (!r.ok) throw new Error(`site model ${r.status}`);
        return r.json() as Promise<SiteModel>;
      })
      .then((m) => {
        if (!m || m.v !== 1 || !m.dem?.dm?.length) throw new Error('site model has an unknown shape');
        loaded = m;
        return m;
      })
      .catch((err) => {
        pending = null; // allow a retry on the next mount
        throw err;
      });
  }
  return pending;
}

export function getLoadedSiteModel(): SiteModel | null {
  return loaded;
}

/** Bilinear terrain height (metres) at a site point; clamps to the grid edge. */
export function makeHeightSampler(m: SiteModel): (x: number, z: number) => number {
  const { x0, z0, sx, sz, w, h, dm } = m.dem;
  return (x: number, z: number) => {
    const fi = Math.max(0, Math.min(w - 1.001, (x - x0) / sx));
    const fj = Math.max(0, Math.min(h - 1.001, (z - z0) / sz));
    const i = Math.floor(fi);
    const j = Math.floor(fj);
    const u = fi - i;
    const v = fj - j;
    const a = dm[j * w + i];
    const b = dm[j * w + i + 1];
    const c = dm[(j + 1) * w + i];
    const d = dm[(j + 1) * w + i + 1];
    return (a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + d * u * v) / 10;
  };
}

export function walkPath(m: SiteModel, a: string, b: string): Flat | null {
  if (a === b) return null;
  const fwd = m.paths[`${a}|${b}`];
  if (fwd) return fwd;
  const rev = m.paths[`${b}|${a}`];
  if (!rev) return null;
  const out: Flat = [];
  for (let i = rev.length - 2; i >= 0; i -= 2) out.push(rev[i], rev[i + 1]);
  return out;
}

/* ---------------------------------------------------------------- 2D frame */

export { siteToSvgPoint as siteToSvg } from '@/engine/site-frame';

/** SVG transform that draws site-metre geometry in the attendee map frame. */
export const SITE_SVG_TRANSFORM = (() => {
  const f = SITE_SVG_FRAME;
  const deg = (f.rot * 180) / Math.PI;
  return `translate(${f.ox} ${f.oy}) scale(${f.scale}) translate(${-f.cu} ${-f.cv}) rotate(${deg})`;
})();

export function flatToPoints(r: Flat): string {
  let out = '';
  for (let i = 0; i < r.length; i += 2) out += `${i ? ' ' : ''}${r[i]},${r[i + 1]}`;
  return out;
}
