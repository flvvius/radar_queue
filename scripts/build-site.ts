/**
 * Builds the real Nibiru / Costinești site model from the sources in site-data/sources.
 *
 *   pnpm site:build
 *
 * Inputs (see site-data/README.md for provenance and licences):
 *   nibiru-official.geojson  official nibiru.net/harta 3D map: buildings, ground surfaces, props
 *   osm-costinesti.geojson   OpenStreetMap: coastline, sea, beaches, town buildings, roads, railway
 *   dem-glo30.json           Copernicus GLO-30 elevation, 10 m grid, north -> south rows
 *   beach-please-2026.geojson  festival-only builds (Main Stage, VIP), georeferenced from the festival map
 *
 * Outputs:
 *   public/site/nibiru-site.json         heavy geometry, fetched lazily by the 3D twin and the maps
 *   src/engine/site-geo.generated.ts     small: venue anchors, real walking distances, crowd routes
 *
 * Frame: metres from the official map origin (43.964672 N, 28.643956 E).
 * x grows east (towards the Black Sea), z grows south (towards Costinești village).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC = path.join(ROOT, 'site-data/sources');

const ORIGIN = { lat: 43.964672, lng: 28.643956 };
const KX = 111320 * Math.cos((ORIGIN.lat * Math.PI) / 180);
const KZ = 111320;

type XZ = [number, number];
type Ring = XZ[];

const proj = ([lng, lat]: number[]): XZ => [(lng - ORIGIN.lng) * KX, -(lat - ORIGIN.lat) * KZ];
const r1 = (n: number) => Math.round(n * 10) / 10;
const flat = (ring: Ring): number[] => ring.flatMap(([x, z]) => [r1(x), r1(z)]);

interface Feature {
  properties: Record<string, any>;
  geometry: { type: string; coordinates: any };
}
const load = (f: string): Feature[] => JSON.parse(readFileSync(path.join(SRC, f), 'utf8')).features;
const official = load('nibiru-official.geojson');
const osm = load('osm-costinesti.geojson');
const demSrc = JSON.parse(readFileSync(path.join(SRC, 'dem-glo30.json'), 'utf8')) as {
  bbox: [number, number, number, number];
  width: number;
  height: number;
  data: number[];
};

/* ------------------------------------------------------------ geometry */

function area(r: Ring): number {
  let a = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] + r[i][0]) * (r[j][1] - r[i][1]);
  return a / 2;
}
function centroid(r: Ring): XZ {
  let x = 0, z = 0;
  const n = r.length;
  for (const p of r) {
    x += p[0];
    z += p[1];
  }
  return [x / n, z / n];
}
function pointInRing(x: number, z: number, r: Ring): boolean {
  let inside = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, zi] = r[i];
    const [xj, zj] = r[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}
function segDist(px: number, pz: number, a: XZ, b: XZ): number {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const l2 = dx * dx + dz * dz || 1;
  const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / l2));
  return Math.hypot(px - (a[0] + t * dx), pz - (a[1] + t * dz));
}
function distToLines(px: number, pz: number, lines: Ring[]): number {
  let d = Infinity;
  for (const l of lines) for (let i = 1; i < l.length; i++) d = Math.min(d, segDist(px, pz, l[i - 1], l[i]));
  return d;
}
/** Douglas–Peucker; keeps closed rings closed (first point repeated is dropped). */
function simplify(pts: Ring, tol: number): Ring {
  if (pts.length <= 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let best = -1, bi = -1;
    for (let i = a + 1; i < b; i++) {
      const d = segDist(pts[i][0], pts[i][1], pts[a], pts[b]);
      if (d > best) {
        best = d;
        bi = i;
      }
    }
    if (best > tol) {
      keep[bi] = 1;
      stack.push([a, bi], [bi, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}
function cleanRing(coords: number[][], tol = 0.35): Ring {
  let r = coords.map(proj);
  if (r.length > 1 && r[0][0] === r[r.length - 1][0] && r[0][1] === r[r.length - 1][1]) r = r.slice(0, -1);
  r = simplify([...r, r[0]], tol).slice(0, -1);
  if (area(r) < 0) r.reverse(); // counter-clockwise in (x, z)
  return r;
}
function cleanLine(coords: number[][], tol = 0.6): Ring {
  return simplify(coords.map(proj), tol);
}
/** Oriented footprint: long side length, short side length, angle of long side (radians, from +x). */
function obb(r: Ring): { w: number; d: number; rot: number; c: XZ } {
  const c = centroid(r);
  let best = { w: 0, d: 0, rot: 0, area: Infinity };
  for (let i = 0; i < r.length; i++) {
    const a = r[i], b = r[(i + 1) % r.length];
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const cs = Math.cos(ang), sn = Math.sin(ang);
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const p of r) {
      const u = (p[0] - c[0]) * cs + (p[1] - c[1]) * sn;
      const v = -(p[0] - c[0]) * sn + (p[1] - c[1]) * cs;
      u0 = Math.min(u0, u); u1 = Math.max(u1, u);
      v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    }
    const w = u1 - u0, d = v1 - v0;
    if (w * d < best.area) best = w >= d ? { w, d, rot: ang, area: w * d } : { w: d, d: w, rot: ang + Math.PI / 2, area: w * d };
  }
  return { w: best.w, d: best.d, rot: best.rot, c };
}

/* ------------------------------------------------------------ terrain */

const [W_LNG, S_LAT, E_LNG, N_LAT] = demSrc.bbox;
const [DX0, DZ0] = proj([W_LNG, N_LAT]);
const [DX1, DZ1] = proj([E_LNG, S_LAT]);
const GW = demSrc.width, GH = demSrc.height;
const SX = (DX1 - DX0) / (GW - 1), SZ = (DZ1 - DZ0) / (GH - 1);
const cellX = (i: number) => DX0 + i * SX;
const cellZ = (j: number) => DZ0 + j * SZ;

const osmBy = (layer: string) => osm.filter((f) => f.properties.layer === layer);
const seaRings: Ring[] = osmBy('sea').map((f) => cleanRing(f.geometry.coordinates[0], 0.8));
const coastLines: Ring[] = osmBy('coastline').map((f) => cleanLine(f.geometry.coordinates, 0.8));
const beachRings: Ring[] = osmBy('beach')
  .filter((f) => f.geometry.type === 'Polygon')
  .map((f) => cleanRing(f.geometry.coordinates[0], 0.8));
const nibiruOsm = osmBy('venue').find((f) => f.properties.name === 'Nibiru')!;
const campingOsm = osmBy('venue').find((f) => /Camping/.test(f.properties.name))!;
const venueRing = cleanRing(nibiruOsm.geometry.coordinates[0], 0.5);
const campingRing = cleanRing(campingOsm.geometry.coordinates[0], 0.5);

const offBy = (layer: string) => official.filter((f) => f.properties.layer === layer || f.properties.type === layer);
const surfaces = offBy('surface').filter((f) => f.geometry.type === 'Polygon');
const offBuildings = offBy('building').filter((f) => f.geometry.type === 'Polygon');

// Graded festival ground: union of the venue, camping and every official polygon (dilated).
const OFF_WEST_OF_RAIL = new Set(['nib-401', 'nib-402', 'nib-403']); // bus stop + parking, across the railway
const gradedRings: Ring[] = [venueRing, campingRing];
for (const f of [...surfaces, ...offBuildings]) {
  if (OFF_WEST_OF_RAIL.has(f.properties.id)) continue;
  gradedRings.push(cleanRing(f.geometry.coordinates[0], 1));
}
const westPads: Ring[] = offBuildings
  .filter((f) => OFF_WEST_OF_RAIL.has(f.properties.id))
  .map((f) => cleanRing(f.geometry.coordinates[0], 1));

const N = GW * GH;
const raw = Float64Array.from(demSrc.data);
const isSea = new Uint8Array(N);
const graded = new Float64Array(N); // 0..1 weight of the heavy smoothing
const padW = new Float64Array(N);
const distCoast = new Float64Array(N);
for (let j = 0; j < GH; j++) {
  for (let i = 0; i < GW; i++) {
    const k = j * GW + i, x = cellX(i), z = cellZ(j);
    isSea[k] = seaRings.some((r) => pointInRing(x, z, r)) ? 1 : 0;
    distCoast[k] = distToLines(x, z, coastLines);
    let g = 0;
    for (const r of gradedRings) {
      if (pointInRing(x, z, r)) {
        g = 1;
        break;
      }
    }
    graded[k] = g;
    padW[k] = westPads.some((r) => pointInRing(x, z, r)) ? 1 : 0;
  }
}
function blurMasked(src: Float64Array, mask: (k: number) => boolean, sigmaCells: number): Float64Array {
  const rad = Math.ceil(sigmaCells * 2.5);
  const ker: number[] = [];
  for (let t = -rad; t <= rad; t++) ker.push(Math.exp(-(t * t) / (2 * sigmaCells * sigmaCells)));
  const tmpV = new Float64Array(N), tmpW = new Float64Array(N);
  for (let j = 0; j < GH; j++) for (let i = 0; i < GW; i++) {
    let s = 0, w = 0;
    for (let t = -rad; t <= rad; t++) {
      const ii = i + t;
      if (ii < 0 || ii >= GW) continue;
      const kk = j * GW + ii;
      if (!mask(kk)) continue;
      s += src[kk] * ker[t + rad];
      w += ker[t + rad];
    }
    tmpV[j * GW + i] = s;
    tmpW[j * GW + i] = w;
  }
  const out = new Float64Array(N);
  for (let j = 0; j < GH; j++) for (let i = 0; i < GW; i++) {
    let s = 0, w = 0;
    for (let t = -rad; t <= rad; t++) {
      const jj = j + t;
      if (jj < 0 || jj >= GH) continue;
      const kk = jj * GW + i;
      s += tmpV[kk] * ker[t + rad];
      w += tmpW[kk] * ker[t + rad];
    }
    out[j * GW + i] = w > 0 ? s / w : src[j * GW + i];
  }
  return out;
}
const land = (k: number) => !isSea[k];
const soft = blurMasked(raw, land, 1.4); // removes the DSM's house/tree bumps, keeps the cliff
const gradedW = blurMasked(graded, () => true, 2.2); // feathered weight
const heavy = blurMasked(raw, (k) => land(k) && graded[k] > 0, 5.5);
const padH = blurMasked(raw, (k) => padW[k] > 0, 6);
const dem = new Float64Array(N);
for (let k = 0; k < N; k++) {
  if (isSea[k]) {
    dem[k] = -1.2 - Math.min(5, distCoast[k] * 0.025);
    continue;
  }
  const g = Math.min(1, gradedW[k] * 1.6);
  let h = soft[k] * (1 - g) + heavy[k] * g;
  if (padW[k]) h = padH[k];
  // Beaches slope gently up from the waterline.
  const j = Math.floor(k / GW), i = k % GW;
  const x = cellX(i), z = cellZ(j);
  if (beachRings.some((r) => pointInRing(x, z, r)) || distCoast[k] < 14) h = Math.min(h, 0.35 + distCoast[k] * 0.045);
  dem[k] = Math.max(0.3, h);
}
function heightAt(x: number, z: number): number {
  const fi = Math.max(0, Math.min(GW - 1.001, (x - DX0) / SX));
  const fj = Math.max(0, Math.min(GH - 1.001, (z - DZ0) / SZ));
  const i = Math.floor(fi), j = Math.floor(fj), u = fi - i, v = fj - j;
  const a = dem[j * GW + i], b = dem[j * GW + i + 1], c = dem[(j + 1) * GW + i], d = dem[(j + 1) * GW + i + 1];
  return a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + d * u * v;
}

/* ------------------------------------------------------------ official layers */

const SURFACE_KIND: Record<string, string> = {
  iarbă: 'grass',
  terasă: 'terrace',
  alee: 'path',
  piațetă: 'plaza',
  beton: 'concrete',
  nisip: 'sand',
  sine: 'rail',
};
const outSurfaces = surfaces.map((f) => ({
  k: SURFACE_KIND[f.properties.surface_type] ?? 'concrete',
  r: flat(cleanRing(f.geometry.coordinates[0])),
}));

const GROUND_MODELS = new Set(['perimeter', 'dedicat', 'court_p', 'court_b', 'track', 'skate']);
const GROUND_IDS = new Set(['nib-351']); // Camping: a field, not a 2.5 m box
const outBuildings: any[] = [];
const outPads: any[] = [];
const outStages: any[] = [];
let wheel: any = null;
const upperByParent = new Map<string, Feature[]>();
for (const f of offBy('upper_floor')) {
  const p = f.properties.parent;
  if (!upperByParent.has(p)) upperByParent.set(p, []);
  upperByParent.get(p)!.push(f);
}
for (const f of offBuildings) {
  const p = f.properties;
  const ring = cleanRing(f.geometry.coordinates[0]);
  const ob = obb(ring);
  const cat = p.official_category ?? (p.kind === 'bar' ? 'nightlife' : p.kind === 'food' ? 'food' : 'other');
  if (p.model === 'stage') {
    outStages.push({ id: p.id, name: p.name, r: flat(ring), w: r1(ob.w), d: r1(ob.d), rot: +ob.rot.toFixed(3), c: ob.c.map(r1), facing: p.facing ?? null });
    continue;
  }
  if (p.model === 'wheel') {
    wheel = { id: p.id, c: ob.c.map(r1), rot: +ob.rot.toFixed(3), h: 32 };
    outPads.push({ id: p.id, k: 'concrete', r: flat(ring) });
    continue;
  }
  if (GROUND_MODELS.has(p.model) || GROUND_IDS.has(p.id)) {
    const k = p.model === 'perimeter' ? 'enclosure'
      : p.model === 'court_p' ? 'padel'
      : p.model === 'court_b' ? 'basket'
      : p.model === 'skate' ? 'rink'
      : p.model === 'track' ? 'track'
      : p.id === 'nib-351' ? 'camping'
      : 'asphalt';
    outPads.push({ id: p.id, name: p.name, k, r: flat(ring) });
    continue;
  }
  const b: any = { id: p.id, n: p.name, c: cat, h: p.height_m ?? 3.6, r: flat(ring) };
  if (p.model === 'vending') b.h = 2.2;
  const ups = upperByParent.get(p.id);
  if (ups) {
    // The base storey is one level; the upper storey polygon carries the full height.
    b.h = Math.min(b.h, 3.6);
    b.up = ups.map((u) => ({ h: u.properties.height_m ?? 6.4, r: flat(cleanRing(u.geometry.coordinates[0])) }));
  }
  if (p.facing) b.f = p.facing;
  outBuildings.push(b);
}

const props = official.filter((f) => f.geometry.type === 'Point' && f.properties.kind === 'prop3d');
const trees: number[] = [];
const spheres: any[] = [];
const domes: any[] = [];
for (const f of props) {
  const [x, z] = proj(f.geometry.coordinates);
  const t = f.properties.type;
  const h = f.properties.height_m ?? 2;
  if (t === 'tree' || t === 'tree2') trees.push(r1(x), r1(z), t === 'tree2' ? 1 : 0);
  else if (t === 'sphere') spheres.push([r1(x), r1(z), h, f.properties.color ?? '#999999']);
  else if (t === 'dome') domes.push([r1(x), r1(z), h, f.properties.color ?? '#999999']);
}
// Two custom models from the official map's code (local x east, y north).
const customBoxes = [
  { id: 'nib-407', n: 'Trenuleț', box: [15.5, 3.4, 3.4], at: [-150.4, -124.4], rot: 0.698 },
  { id: 'nib-planet', n: 'Muzeul Planetelor', box: [16, 16, 12], at: [-253, 45.9], rot: 0 },
];

/* ------------------------------------------------------------ OSM context */

const insideVenue = (c: XZ) => pointInRing(c[0], c[1], venueRing);
const hash = (s: string) => {
  let h = 2166136261;
  for (const ch of s) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return (h >>> 0) / 4294967296;
};
const context: any[] = [];
for (const f of osmBy('building')) {
  if (f.geometry.type !== 'Polygon') continue;
  const ring = cleanRing(f.geometry.coordinates[0], 0.6);
  if (ring.length < 3 || Math.abs(area(ring)) < 12) continue;
  if (insideVenue(centroid(ring))) continue; // the official map is more detailed inside the venue
  const p = f.properties;
  const levels = Number(p['building:levels']) || 0;
  const big = /hotel|apartments|commercial|retail/.test(p.building) || /hotel/.test(p.tourism ?? '');
  const h = p.render_height_m ?? (levels ? levels * 3.1 + 1.2 : big ? 10.5 + hash(p.osm_id) * 4 : 4.2 + hash(p.osm_id) * 3.8);
  context.push({ h: r1(h), r: flat(ring), ...(p.historic === 'wreck' ? { wreck: 1 } : {}) });
}
const ROAD_W: Record<string, number> = {
  tertiary: 7, unclassified: 6, residential: 5.5, living_street: 5, service: 4, track: 3,
  pedestrian: 4, footway: 2.2, path: 1.8, steps: 2, cycleway: 2.5,
};
const roads = osmBy('highway')
  .filter((f) => f.geometry.type === 'LineString')
  .map((f) => ({ k: f.properties.highway, w: ROAD_W[f.properties.highway] ?? 4, l: flat(cleanLine(f.geometry.coordinates, 0.5)) }));
const rail = osmBy('railway')
  .filter((f) => f.geometry.type === 'LineString')
  .map((f) => flat(cleanLine(f.geometry.coordinates, 0.5)));
const wreck = osmBy('wreck').map((f) => flat(cleanRing(f.geometry.coordinates[0], 0.3)));
const breakwater = osmBy('man_made').map((f) => flat(cleanRing(f.geometry.coordinates[0], 0.4)));
const water = osmBy('water').filter((f) => f.geometry.type === 'Polygon').map((f) => flat(cleanRing(f.geometry.coordinates[0], 1)));

/* ------------------------------------------------------------ Beach, Please! 2026 layer */

// Temporary festival builds, georeferenced from the festival's own map (about ±25 m).
const bp = load('beach-please-2026.geojson');
const bpOne = (name: string) => bp.find((f) => f.properties.name.startsWith(name));
const bpPts = (kind: string) => bp.filter((f) => f.properties.kind === kind && f.geometry.type === 'Point').map((f) => proj(f.geometry.coordinates).map(r1));
const mainStageF = bpOne('Main Stage')!;
const mainRing = cleanRing(mainStageF.geometry.coordinates[0]);
const mainObb = obb(mainRing);
const tip = proj(bpOne('Main Stage catwalk tip')!.geometry.coordinates);
const faceLen = Math.hypot(tip[0] - mainObb.c[0], tip[1] - mainObb.c[1]) || 1;
const festival = {
  source: 'Beach, Please! 2026 festival map, georeferenced to the official Nibiru map (RMS ~20 m)',
  mainStage: {
    r: flat(mainRing),
    c: mainObb.c.map(r1),
    w: r1(mainObb.w),
    d: r1(mainObb.d),
    rot: +mainObb.rot.toFixed(3),
    face: [+((tip[0] - mainObb.c[0]) / faceLen).toFixed(3), +((tip[1] - mainObb.c[1]) / faceLen).toFixed(3)],
    tip: tip.map(r1),
  },
  audience: flat(cleanRing(bpOne('Main Stage audience')!.geometry.coordinates[0])),
  vip: flat(cleanRing(bpOne('VIP elevated platform')!.geometry.coordinates[0])),
  entrances: bpPts('entrance'),
  toilets: bpPts('toilet'),
  bars: bpPts('bar'),
  topups: bpPts('topup'),
  ziplines: bp.filter((f) => f.geometry.type === 'LineString').map((f) => flat(cleanLine(f.geometry.coordinates))),
};

/* ------------------------------------------------------------ queue venues -> real features */

interface Anchor {
  venueId: string;
  featureIds: string[];
  name: string;
  shortName: string;
}
// Our ten queue venues, each pinned to a real feature on the official Nibiru map.
const ANCHORS: Anchor[] = [
  { venueId: 'nibiru-arena', featureIds: ['nib-155'], name: 'Nibiru Arena', shortName: 'Nibiru Arena' },
  { venueId: 'center-stage', featureIds: ['nib-350'], name: 'Nibiru Central Stage', shortName: 'Central Stage' },
  { venueId: 'bar-nord', featureIds: ['nib-225'], name: 'BAR 13 · Arena', shortName: 'BAR 13' },
  { venueId: 'sunset-bar', featureIds: ['nib-152'], name: 'Ursus Remix', shortName: 'Ursus Remix' },
  { venueId: 'beer-garden', featureIds: ['nib-162'], name: 'Berăria Nibiru by Ursus', shortName: 'Beer Garden' },
  { venueId: 'motans-bar', featureIds: ['nib-191'], name: 'Red Bull Bar', shortName: 'Red Bull Bar' },
  { venueId: 'food-court', featureIds: ['nib-284', 'nib-285'], name: 'KFC / Taco Bell', shortName: 'KFC / Taco Bell' },
  { venueId: 'water-sud', featureIds: ['nib-298'], name: 'Stație de apă · Poarta 2', shortName: 'Stație de apă · Poarta 2' },
  { venueId: 'water-center', featureIds: ['nib-053'], name: 'Stație de apă · LIDL', shortName: 'Stație de apă · LIDL' },
  { venueId: 'wc-promenada', featureIds: ['nib-129'], name: 'Toalete · WC Est', shortName: 'WC Est' },
];
const featById = new Map(official.filter((f) => f.properties.id).map((f) => [f.properties.id as string, f]));
const venueGeo: Record<string, any> = {};
for (const a of ANCHORS) {
  const rings = a.featureIds.map((id) => {
    const f = featById.get(id);
    if (!f || f.geometry.type !== 'Polygon') throw new Error(`missing official polygon ${id}`);
    return cleanRing(f.geometry.coordinates[0]);
  });
  const all = rings.flat();
  const ob = obb(all);
  const c = centroid(all);
  venueGeo[a.venueId] = {
    featureIds: a.featureIds,
    name: a.name,
    shortName: a.shortName,
    x: r1(c[0]),
    z: r1(c[1]),
    w: r1(ob.w),
    d: r1(ob.d),
    rot: +ob.rot.toFixed(3),
    y: r1(heightAt(c[0], c[1])),
    lat: +(ORIGIN.lat - c[1] / KZ).toFixed(7),
    lng: +(ORIGIN.lng + c[0] / KX).toFixed(7),
  };
}

/* ------------------------------------------------------------ walking graph */

const CELL = 2;
const WX0 = -320, WX1 = 340, WZ0 = -380, WZ1 = 320;
const WW = Math.round((WX1 - WX0) / CELL), WH = Math.round((WZ1 - WZ0) / CELL);
const cost = new Float32Array(WW * WH).fill(7); // outside the fenced site: strongly discouraged
const bboxOf = (r: Ring) => {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const [x, z] of r) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    z0 = Math.min(z0, z); z1 = Math.max(z1, z);
  }
  return { x0, x1, z0, z1 };
};
function paint(r: Ring, v: number | ((old: number) => number)) {
  const b = bboxOf(r);
  const i0 = Math.max(0, Math.floor((b.x0 - WX0) / CELL)), i1 = Math.min(WW - 1, Math.ceil((b.x1 - WX0) / CELL));
  const j0 = Math.max(0, Math.floor((b.z0 - WZ0) / CELL)), j1 = Math.min(WH - 1, Math.ceil((b.z1 - WZ0) / CELL));
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
    const x = WX0 + (i + 0.5) * CELL, z = WZ0 + (j + 0.5) * CELL;
    if (!pointInRing(x, z, r)) continue;
    const k = j * WW + i;
    cost[k] = typeof v === 'number' ? v : v(cost[k]);
  }
}
paint(venueRing, 1.35);
paint(campingRing, 1.5);
const SURF_COST: Record<string, number> = { path: 1, plaza: 1, terrace: 1.05, concrete: 1, sand: 1.4, grass: 1.25, rail: 30 };
for (const f of surfaces) paint(cleanRing(f.geometry.coordinates[0]), SURF_COST[SURFACE_KIND[f.properties.surface_type] ?? 'concrete'] ?? 1.2);
for (const f of offBuildings) {
  const p = f.properties;
  if (OFF_WEST_OF_RAIL.has(p.id) || GROUND_IDS.has(p.id)) continue;
  if (GROUND_MODELS.has(p.model)) continue; // enclosures and courts are walkable
  paint(cleanRing(f.geometry.coordinates[0]), Infinity);
}

class Heap {
  k: number[] = [];
  p: number[] = [];
  push(key: number, pr: number) {
    const k = this.k, p = this.p;
    let i = k.length;
    k.push(key);
    p.push(pr);
    while (i > 0) {
      const u = (i - 1) >> 1;
      if (p[u] <= pr) break;
      k[i] = k[u]; p[i] = p[u];
      i = u;
    }
    k[i] = key; p[i] = pr;
  }
  pop(): number {
    const k = this.k, p = this.p;
    const top = k[0];
    const lk = k.pop()!, lp = p.pop()!;
    if (k.length) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= k.length) break;
        if (c + 1 < k.length && p[c + 1] < p[c]) c++;
        if (p[c] >= lp) break;
        k[i] = k[c]; p[i] = p[c];
        i = c;
      }
      k[i] = lk; p[i] = lp;
    }
    return top;
  }
  get size() {
    return this.k.length;
  }
}
const toCell = (x: number, z: number) => {
  const i = Math.max(0, Math.min(WW - 1, Math.floor((x - WX0) / CELL)));
  const j = Math.max(0, Math.min(WH - 1, Math.floor((z - WZ0) / CELL)));
  return j * WW + i;
};
const cellCenter = (k: number): XZ => [WX0 + ((k % WW) + 0.5) * CELL, WZ0 + (Math.floor(k / WW) + 0.5) * CELL];
/** Nearest walkable cell to a point (spiral search). */
function snap(x: number, z: number): number {
  const k0 = toCell(x, z);
  if (Number.isFinite(cost[k0]) && cost[k0] < 5) return k0;
  for (let rad = 1; rad < 60; rad++) {
    let best = -1, bd = Infinity;
    const ci = k0 % WW, cj = Math.floor(k0 / WW);
    for (let dj = -rad; dj <= rad; dj++) for (let di = -rad; di <= rad; di++) {
      if (Math.max(Math.abs(di), Math.abs(dj)) !== rad) continue;
      const i = ci + di, j = cj + dj;
      if (i < 0 || j < 0 || i >= WW || j >= WH) continue;
      const k = j * WW + i;
      if (!(cost[k] < 5)) continue;
      const d = di * di + dj * dj;
      if (d < bd) {
        bd = d;
        best = k;
      }
    }
    if (best >= 0) return best;
  }
  return k0;
}
const NB = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const;
function dijkstra(start: number): Int32Array {
  const dist = new Float64Array(WW * WH).fill(Infinity);
  const prev = new Int32Array(WW * WH).fill(-1);
  dist[start] = 0;
  const h = new Heap();
  h.push(start, 0);
  while (h.size) {
    const k = h.pop();
    const dk = dist[k];
    const i = k % WW, j = Math.floor(k / WW);
    for (const [di, dj] of NB) {
      const ii = i + di, jj = j + dj;
      if (ii < 0 || jj < 0 || ii >= WW || jj >= WH) continue;
      const kk = jj * WW + ii;
      const c = (cost[k] + cost[kk]) / 2;
      if (!Number.isFinite(c)) continue;
      // no corner cutting through buildings
      if (di && dj && (!Number.isFinite(cost[j * WW + ii]) || !Number.isFinite(cost[jj * WW + i]))) continue;
      const nd = dk + c * (di && dj ? Math.SQRT2 : 1) * CELL;
      if (nd < dist[kk]) {
        dist[kk] = nd;
        prev[kk] = k;
        h.push(kk, nd);
      }
    }
  }
  return prev;
}
function pathTo(prev: Int32Array, start: number, end: number): Ring {
  const out: Ring = [];
  let k = end;
  let guard = 0;
  while (k !== -1 && guard++ < WW * WH) {
    out.push(cellCenter(k));
    if (k === start) break;
    k = prev[k];
  }
  return out.reverse();
}
function smoothPath(p: Ring): Ring {
  // Chaikin twice, then simplify: removes the 8-direction grid stair-steps.
  let q = p;
  for (let it = 0; it < 2; it++) {
    const n: Ring = [q[0]];
    for (let i = 0; i < q.length - 1; i++) {
      const [ax, az] = q[i], [bx, bz] = q[i + 1];
      n.push([ax * 0.75 + bx * 0.25, az * 0.75 + bz * 0.25], [ax * 0.25 + bx * 0.75, az * 0.25 + bz * 0.75]);
    }
    n.push(q[q.length - 1]);
    q = n;
  }
  return simplify(q, 0.8);
}
const lengthOf = (p: Ring) => p.reduce((s, pt, i) => (i ? s + Math.hypot(pt[0] - p[i - 1][0], pt[1] - p[i - 1][1]) : 0), 0);

const ids = ANCHORS.map((a) => a.venueId);
const access: Record<string, number> = {};
for (const id of ids) access[id] = snap(venueGeo[id].x, venueGeo[id].z);
const prevs: Record<string, Int32Array> = {};
for (const id of ids) prevs[id] = dijkstra(access[id]);
const walk: Record<string, Record<string, number>> = {};
for (const a of ids) {
  walk[a] = {};
  for (const b of ids) {
    if (a === b) {
      walk[a][b] = 0;
      continue;
    }
    const p = smoothPath(pathTo(prevs[a], access[a], access[b]));
    walk[a][b] = Math.round(lengthOf(p));
  }
}
// Make the matrix symmetric (grid paths can differ by a metre or two each way).
for (const a of ids) for (const b of ids) {
  const m = Math.round((walk[a][b] + walk[b][a]) / 2);
  walk[a][b] = walk[b][a] = m;
}

// Crowd routes for the twin: Arena audience -> BAR 13, then BAR 13 -> every other bar.
const arenaStage = outStages.find((s) => s.id === 'nib-189');
const arenaCrowd: XZ = arenaStage ? [arenaStage.c[0], arenaStage.c[1] - 34] : [venueGeo['nibiru-arena'].x, venueGeo['nibiru-arena'].z];
const arenaStart = snap(arenaCrowd[0], arenaCrowd[1]);
const fromArena = dijkstra(arenaStart);
const routes: Record<string, number[]> = {
  arenaToOrigin: flat(smoothPath(pathTo(fromArena, arenaStart, access['bar-nord']))),
};
for (const id of ['sunset-bar', 'beer-garden', 'motans-bar', 'food-court', 'center-stage', 'water-center', 'water-sud', 'wc-promenada']) {
  routes[id] = flat(smoothPath(pathTo(prevs['bar-nord'], access['bar-nord'], access[id])));
}
// Every venue pair, for the attendee map's walking line ("a|b" with a < b).
const paths: Record<string, number[]> = {};
for (const a of ids) for (const b of ids) {
  if (a >= b) continue;
  paths[`${a}|${b}`] = flat(smoothPath(pathTo(prevs[a], access[a], access[b])));
}

/* ------------------------------------------------------------ 2D map frame */

// The official poster draws the venue square to the page: camping on top, sea on the right.
// Rotate the site so the venue's long west edge is vertical, then fit the core into 344 x 560.
const venueObb = obb(venueRing);
const rotXZ = ([x, z]: XZ, a: number): XZ => [x * Math.cos(a) - z * Math.sin(a), x * Math.sin(a) + z * Math.cos(a)];
// Of the four turns that square the venue to the page, take the one closest to north-up.
let mapRot = 0;
for (let k = 0; k < 4; k++) {
  let a = -venueObb.rot + (k * Math.PI) / 2;
  a = Math.atan2(Math.sin(a), Math.cos(a));
  if (k === 0 || Math.abs(a) < Math.abs(mapRot)) mapRot = a;
}
{
  const north = rotXZ([0, -100], mapRot), east = rotXZ([100, 0], mapRot);
  if (!(north[1] < -60 && east[0] > 60)) throw new Error(`2D map turn ${mapRot} is not north-up-ish`);
}
// Buildings only: the official ground layer also holds the 1.2 km railway strip.
const coreFeatures = offBuildings.filter((f) => !OFF_WEST_OF_RAIL.has(f.properties.id) && !GROUND_IDS.has(f.properties.id));
let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
for (const f of coreFeatures) for (const c of f.geometry.coordinates[0]) {
  const [u, v] = rotXZ(proj(c), mapRot);
  u0 = Math.min(u0, u); u1 = Math.max(u1, u);
  v0 = Math.min(v0, v); v1 = Math.max(v1, v);
}
const VB_W = 344, VB_H = 560;
const mapScale = (VB_W - 24) / (u1 - u0);
const svgFrame = {
  rot: +mapRot.toFixed(5),
  scale: +mapScale.toFixed(5),
  // svg = (rotate(site) - centre) * scale + [VB_W / 2, VB_H / 2 + shift]
  cu: r1((u0 + u1) / 2),
  cv: r1((v0 + v1) / 2),
  ox: VB_W / 2,
  oy: VB_H / 2 - 40, // sits above the attendee bottom sheet
  vbW: VB_W,
  vbH: VB_H,
};

/* ------------------------------------------------------------ write */

const demOut = Array.from(dem, (h) => Math.round(h * 10));
const site = {
  v: 1,
  origin: ORIGIN,
  frame: { x0: r1(DX0), x1: r1(DX1), z0: r1(DZ0), z1: r1(DZ1) },
  attribution: [
    'Hartă Nibiru: nibiru.net/harta',
    '© OpenStreetMap contributors (ODbL)',
    'Relief: Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018, provided under COPERNICUS by the EU and ESA',
    'Imagine: EOxCloudless 2017 by EOX IT Services GmbH (contains modified Copernicus Sentinel data 2017), CC BY 4.0',
  ],
  dem: { x0: r1(DX0), z0: r1(DZ0), sx: +SX.toFixed(4), sz: +SZ.toFixed(4), w: GW, h: GH, dm: demOut },
  ortho: { url: '/site/ortho-eox2017.jpg', x0: r1(DX0), z0: r1(DZ0), x1: r1(DX1), z1: r1(DZ1) },
  sea: seaRings.map(flat),
  coast: coastLines.map(flat),
  beaches: beachRings.map(flat),
  venue: flat(venueRing),
  camping: flat(campingRing),
  surfaces: outSurfaces,
  pads: outPads,
  buildings: outBuildings,
  stages: outStages,
  wheel,
  boxes: customBoxes,
  trees,
  spheres,
  domes,
  context,
  roads,
  rail,
  wreck,
  breakwater,
  water,
  festival,
  routes,
  paths,
  arenaCrowd: arenaCrowd.map(r1),
};
mkdirSync(path.join(ROOT, 'public/site'), { recursive: true });
const siteJson = JSON.stringify(site);
writeFileSync(path.join(ROOT, 'public/site/nibiru-site.json'), siteJson);

const ts = `// Generated by scripts/build-site.ts from site-data/sources. Do not edit by hand.
// Frame: metres from ${ORIGIN.lat} N, ${ORIGIN.lng} E. x grows east (sea), z grows south (village).

export const SITE_ORIGIN = ${JSON.stringify(ORIGIN)} as const;

/** Each queue venue pinned to its real feature on the official Nibiru map (nibiru.net/harta). */
export const SITE_VENUE_GEO: Record<string, {
  featureIds: string[]; name: string; shortName: string;
  x: number; z: number; y: number; w: number; d: number; rot: number; lat: number; lng: number;
}> = ${JSON.stringify(venueGeo, null, 2)};

/** Walking metres between venues along the real paths (grid search around buildings). */
export const SITE_WALK_M: Record<string, Record<string, number>> = ${JSON.stringify(walk)};

/** Crowd routes for the twin, flat [x, z, x, z, ...] in site metres. */
export const SITE_ROUTES: Record<string, number[]> = ${JSON.stringify(routes)};

export const SITE_ARENA_CROWD: [number, number] = ${JSON.stringify(arenaCrowd.map(r1))};

/** Portrait 2D map frame, turned like the official poster (camping up, sea right). */
export const SITE_SVG_FRAME = ${JSON.stringify(svgFrame)} as const;

/** Area the 3D twin and the 2D fallback frame by default (site metres). */
export const SITE_CORE_BOUNDS = ${JSON.stringify({ x0: -300, x1: 320, z0: -360, z1: 300 })} as const;
`;
writeFileSync(path.join(ROOT, 'src/engine/site-geo.generated.ts'), ts);

console.log(
  `site: ${(siteJson.length / 1024).toFixed(0)} KB · ${outBuildings.length} official buildings · ${outSurfaces.length} surfaces · ` +
    `${context.length} town buildings · ${roads.length} roads · ${trees.length / 3} trees · dem ${GW}x${GH}`,
);
console.log('walk from bar-nord:', walk['bar-nord']);
