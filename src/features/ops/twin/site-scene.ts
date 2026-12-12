/**
 * Static 3D model of the real Nibiru site, built from the site model (public/site/nibiru-site.json).
 *
 * World units are metres. x = east (Black Sea), y = up, z = south (Costinești village).
 * Everything that never moves is merged into a handful of meshes so the projector
 * stays well above the 20 fps fallback threshold.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { Flat, SiteModel } from '@/lib/site-model';
import { makeHeightSampler } from '@/lib/site-model';

export type SceneTheme = 'night' | 'paper';
export type HeightFn = (x: number, z: number) => number;

/* ----------------------------------------------------------------- palette */

const KIOSK_WALLS = ['#2F5D8A', '#E3B23C', '#B8432F', '#26282B', '#ECE6DA', '#3E7A5A'];
const CAT_ROOF: Record<string, string> = {
  food: '#E9E2D4',
  coffee: '#E9E2D4',
  nightlife: '#C2407F',
  shopping: '#DCD6CB',
  entertainment: '#5A63B8',
  activities: '#4F8FC0',
  events: '#C2407F',
  toilets: '#9FB7BF',
  medical: '#E7E3DC',
  entries: '#E9A23B',
};
const SURFACE_HEX: Record<string, string> = {
  grass: '#5E8F45',
  terrace: '#A9825A',
  path: '#CFC8BA',
  plaza: '#DAD3C4',
  concrete: '#B9B4AA',
  sand: '#E3D3A6',
  rail: '#6B6259',
};
const PAD_HEX: Record<string, string> = {
  enclosure: '#D9C8A2',
  padel: '#2F6DB5',
  basket: '#B5533C',
  rink: '#6F8696',
  track: '#8A6A4A',
  camping: '#7FA35A',
  asphalt: '#55524E',
  concrete: '#B5B0A6',
};
const ROAD_HEX: Record<string, string> = {
  tertiary: '#4B4945',
  unclassified: '#56534E',
  residential: '#5C5954',
  living_street: '#77736C',
  service: '#6C6862',
  track: '#9C8466',
  pedestrian: '#C9C2B4',
  footway: '#C4BCAD',
  path: '#B8A88C',
  steps: '#BDB6A8',
};

export const THEME = {
  night: {
    bg: '#050507',
    hemiSky: '#3A4866',
    hemiGround: '#111114',
    hemi: 0.75,
    sun: '#B9C6E6',
    sunI: 0.55,
    terrainTint: '#5D6470',
    seaDeep: '#0B1A22',
    seaShallow: '#1F3E4A',
    foam: '#5E7C7F',
    led: 1.0,
    fogNear: 900,
    fogFar: 2600,
  },
  paper: {
    bg: '#F2F2F7',
    hemiSky: '#FFF6E6',
    hemiGround: '#6E6250',
    hemi: 1.05,
    sun: '#FFF1D6',
    sunI: 1.45,
    terrainTint: '#FFFFFF',
    seaDeep: '#2E6C86',
    seaShallow: '#5FA3B3',
    foam: '#F4F1E8',
    led: 0.55,
    fogNear: 1100,
    fogFar: 3200,
  },
} as const;

/* ----------------------------------------------------------------- helpers */

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) / 4294967296;
}
function ringVec2(r: Flat, flipZ = false): THREE.Vector2[] {
  const out: THREE.Vector2[] = [];
  for (let i = 0; i < r.length; i += 2) out.push(new THREE.Vector2(r[i], flipZ ? -r[i + 1] : r[i + 1]));
  return out;
}
function ringCentroid(r: Flat): [number, number] {
  let x = 0, z = 0;
  const n = r.length / 2;
  for (let i = 0; i < r.length; i += 2) {
    x += r[i];
    z += r[i + 1];
  }
  return [x / n, z / n];
}
export function pointInFlat(x: number, z: number, r: Flat): boolean {
  let inside = false;
  const n = r.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = r[i * 2], zi = r[i * 2 + 1], xj = r[j * 2], zj = r[j * 2 + 1];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}
function paint(g: THREE.BufferGeometry, hex: string | THREE.Color): THREE.BufferGeometry {
  const c = typeof hex === 'string' ? new THREE.Color(hex) : hex;
  const n = g.getAttribute('position').count;
  const col = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}
/** Keeps only position/normal/color (+uv) so geometries from different generators merge. */
function normalize(g: THREE.BufferGeometry, keepUv = false): THREE.BufferGeometry {
  const ng = g.index ? g.toNonIndexed() : g;
  for (const name of Object.keys(ng.attributes)) {
    if (name === 'position' || name === 'normal' || name === 'color' || (keepUv && name === 'uv')) continue;
    ng.deleteAttribute(name);
  }
  if (!ng.getAttribute('normal')) ng.computeVertexNormals();
  if (keepUv && !ng.getAttribute('uv')) ng.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(ng.getAttribute('position').count * 2), 2));
  ng.clearGroups();
  return ng;
}
function merge(list: THREE.BufferGeometry[], keepUv = false): THREE.BufferGeometry | null {
  const parts = list.filter(Boolean).map((g) => normalize(g, keepUv));
  if (!parts.length) return null;
  const m = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return m;
}

/** Flat polygon laid on the terrain: each vertex sits at terrain height + lift. World-metre UVs. */
function drape(r: Flat, H: HeightFn, lift: number, uvScale = 8): THREE.BufferGeometry | null {
  if (r.length < 6) return null;
  const g = new THREE.ShapeGeometry(new THREE.Shape(ringVec2(r)));
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const uv = g.getAttribute('uv') as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getY(i);
    pos.setXYZ(i, x, H(x, z) + lift, z);
    uv.setXY(i, x / uvScale, z / uvScale);
  }
  // ShapeGeometry faces +Z; after laying it down the winding must flip to face up.
  const idx = g.getIndex();
  if (idx) {
    const a = idx.array as Uint16Array | Uint32Array;
    for (let i = 0; i < a.length; i += 3) {
      const t = a[i + 1];
      a[i + 1] = a[i + 2];
      a[i + 2] = t;
    }
  }
  const nrm = g.getAttribute('normal') as THREE.BufferAttribute;
  for (let i = 0; i < nrm.count; i++) nrm.setXYZ(i, 0, 1, 0);
  return g;
}

/** Prism from a footprint ring: walls coloured `wall`, roof coloured `roof`. */
function prism(r: Flat, base: number, top: number, wall: string | THREE.Color, roof: string | THREE.Color): THREE.BufferGeometry | null {
  if (r.length < 6 || top <= base) return null;
  const g = new THREE.ExtrudeGeometry(new THREE.Shape(ringVec2(r, true)), { depth: top - base, bevelEnabled: false });
  g.rotateX(-Math.PI / 2);
  g.translate(0, base, 0);
  const n = g.getAttribute('position').count;
  const col = new Float32Array(n * 3);
  const cw = typeof wall === 'string' ? new THREE.Color(wall) : wall;
  const cr = typeof roof === 'string' ? new THREE.Color(roof) : roof;
  // ExtrudeGeometry: group 0 = caps, group 1 = side walls.
  for (const grp of g.groups) {
    const c = grp.materialIndex === 0 ? cr : cw;
    for (let i = grp.start; i < grp.start + grp.count; i++) {
      col[i * 3] = c.r;
      col[i * 3 + 1] = c.g;
      col[i * 3 + 2] = c.b;
    }
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

function footprintHeights(r: Flat, H: HeightFn): { min: number; max: number } {
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < r.length; i += 2) {
    const h = H(r[i], r[i + 1]);
    min = Math.min(min, h);
    max = Math.max(max, h);
  }
  const [cx, cz] = ringCentroid(r);
  const hc = H(cx, cz);
  return { min: Math.min(min, hc), max: Math.max(max, hc) };
}

/** Ribbon along a polyline, draped on the terrain. */
function ribbon(l: Flat, width: number, H: HeightFn, lift: number, minY = -Infinity): THREE.BufferGeometry | null {
  const n = l.length / 2;
  if (n < 2) return null;
  // densify so long segments follow the ground
  const pts: [number, number][] = [];
  for (let i = 0; i < n - 1; i++) {
    const ax = l[i * 2], az = l[i * 2 + 1], bx = l[i * 2 + 2], bz = l[i * 2 + 3];
    const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 12));
    for (let s = 0; s < steps; s++) pts.push([ax + ((bx - ax) * s) / steps, az + ((bz - az) * s) / steps]);
  }
  pts.push([l[(n - 1) * 2], l[(n - 1) * 2 + 1]]);
  const pos: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    let dx = b[0] - a[0], dz = b[1] - a[1];
    const len = Math.hypot(dx, dz) || 1;
    dx /= len;
    dz /= len;
    const nx = -dz * (width / 2), nz = dx * (width / 2);
    const y1 = Math.max(minY, H(p[0] + nx, p[1] + nz)) + lift;
    const y2 = Math.max(minY, H(p[0] - nx, p[1] - nz)) + lift;
    pos.push(p[0] + nx, y1, p[1] + nz, p[0] - nx, y2, p[1] - nz);
    if (i > 0) {
      const k = i * 2;
      idx.push(k - 2, k - 1, k, k - 1, k + 1, k);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  // make every face point up
  const nrm = g.getAttribute('normal') as THREE.BufferAttribute;
  for (let i = 0; i < nrm.count; i++) if (nrm.getY(i) < 0) nrm.setXYZ(i, -nrm.getX(i), -nrm.getY(i), -nrm.getZ(i));
  return g;
}

/** Thin vertical wall along a closed ring (fences, enclosure rails). */
function fence(r: Flat, H: HeightFn, height: number): THREE.BufferGeometry | null {
  const n = r.length / 2;
  if (n < 2) return null;
  const pos: number[] = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ax = r[i * 2], az = r[i * 2 + 1], bx = r[j * 2], bz = r[j * 2 + 1];
    const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 15));
    for (let s = 0; s < steps; s++) {
      const x0 = ax + ((bx - ax) * s) / steps, z0 = az + ((bz - az) * s) / steps;
      const x1 = ax + ((bx - ax) * (s + 1)) / steps, z1 = az + ((bz - az) * (s + 1)) / steps;
      const y0 = H(x0, z0), y1 = H(x1, z1);
      pos.push(x0, y0, z0, x1, y1, z1, x1, y1 + height, z1, x0, y0, z0, x1, y1 + height, z1, x0, y0 + height, z0);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

/* ----------------------------------------------------------------- textures */

function canvasTexture(size: number, draw: (ctx: CanvasRenderingContext2D, s: number) => void): THREE.CanvasTexture | null {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  draw(ctx, size);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}
function speckle(base: string, spots: string[], n: number, r: [number, number]) {
  return (ctx: CanvasRenderingContext2D, s: number) => {
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, s, s);
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < n; i++) {
      ctx.fillStyle = spots[i % spots.length];
      ctx.globalAlpha = 0.18 + rnd() * 0.3;
      ctx.beginPath();
      ctx.arc(rnd() * s, rnd() * s, r[0] + rnd() * (r[1] - r[0]), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  };
}
function makeGroundTextures() {
  const grass = canvasTexture(256, speckle('#FFFFFF', ['#C9D8B8', '#F4F7EE', '#B7C9A3'], 900, [1, 4]));
  const sand = canvasTexture(256, speckle('#FFFFFF', ['#E6DCC6', '#FFF9EC', '#D9CCAE'], 700, [0.6, 2]));
  const paving = canvasTexture(256, (ctx, s) => {
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, s, s);
    ctx.strokeStyle = 'rgba(0,0,0,0.13)';
    ctx.lineWidth = 2;
    const step = s / 8;
    for (let i = 0; i <= 8; i++) {
      ctx.beginPath();
      ctx.moveTo(0, i * step);
      ctx.lineTo(s, i * step);
      ctx.stroke();
      for (let j = 0; j < 8; j++) {
        const off = i % 2 ? step / 2 : 0;
        ctx.beginPath();
        ctx.moveTo(j * step + off, i * step);
        ctx.lineTo(j * step + off, i * step + step);
        ctx.stroke();
      }
    }
  });
  const deck = canvasTexture(256, (ctx, s) => {
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, s, s);
    for (let i = 0; i < 16; i++) {
      ctx.fillStyle = i % 2 ? 'rgba(80,50,20,0.10)' : 'rgba(255,240,220,0.10)';
      ctx.fillRect(0, (i * s) / 16, s, s / 16 - 1);
      ctx.fillStyle = 'rgba(60,35,10,0.22)';
      ctx.fillRect(0, ((i + 1) * s) / 16 - 1, s, 1);
    }
  });
  return { grass, sand, paving, deck };
}

/* ----------------------------------------------------------------- shaders */

const SEA_VERT = /* glsl */ `
  uniform float uTime;
  varying vec3 vWorld;
  varying float vWave;
  void main() {
    vec4 w = modelMatrix * vec4(position, 1.0);
    float wave = sin(w.x * 0.045 + uTime * 0.9) * 0.18 + sin(w.z * 0.06 - uTime * 0.7) * 0.14;
    w.y += wave;
    vWave = wave;
    vWorld = w.xyz;
    gl_Position = projectionMatrix * viewMatrix * w;
  }
`;
const SEA_FRAG = /* glsl */ `
  uniform vec3 uDeep;
  uniform vec3 uShallow;
  uniform vec3 uFog;
  uniform float uFogNear;
  uniform float uFogFar;
  uniform float uTime;
  uniform vec3 uCam;
  varying vec3 vWorld;
  varying float vWave;
  void main() {
    float glint = sin(vWorld.x * 0.21 + vWorld.z * 0.17 + uTime * 1.6) * sin(vWorld.z * 0.13 - uTime * 1.1);
    vec3 col = mix(uDeep, uShallow, clamp(0.35 + vWave * 1.6 + glint * 0.08, 0.0, 1.0));
    float d = distance(vWorld, uCam);
    col = mix(col, uFog, smoothstep(uFogNear, uFogFar, d));
    gl_FragColor = vec4(col, 1.0);
  }
`;

/* ----------------------------------------------------------------- builders */

export interface Built {
  root: THREE.Group;
  terrainMat: THREE.MeshLambertMaterial;
  /** Lawn props hidden while the Beach, Please! main stage stands on the lawn. */
  festivalHides: THREE.Object3D[];
  festival: THREE.Group;
  leds: THREE.MeshBasicMaterial[];
  wheel: THREE.Group | null;
  seaUniforms: Record<string, THREE.IUniform>;
  stageLabels: { id: string; name: string; at: THREE.Vector3; festival?: boolean }[];
  H: HeightFn;
}

function makeStage(opts: {
  w: number;
  d: number;
  h: number;
  ledColor: string;
  big?: boolean;
  catwalk?: number;
  mats: { truss: THREE.Material; deck: THREE.Material; dark: THREE.Material };
  leds: THREE.MeshBasicMaterial[];
  geos: THREE.BufferGeometry[];
}): THREE.Group {
  const { w, d, h, mats, leds, geos } = opts;
  const g = new THREE.Group();
  const box = (sx: number, sy: number, sz: number, m: THREE.Material, x: number, y: number, z: number) => {
    const geo = new THREE.BoxGeometry(sx, sy, sz);
    geos.push(geo);
    const mesh = new THREE.Mesh(geo, m);
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    g.add(mesh);
    return mesh;
  };
  const deckH = opts.big ? 2.2 : 1.4;
  box(w * 0.62, deckH, d, mats.deck, 0, deckH / 2, 0);
  // scaffold towers and wings
  const towerX = w * 0.32;
  for (const sx of [-1, 1]) {
    box(1.4, h, 1.4, mats.truss, sx * towerX, h / 2, d * 0.35);
    box(1.4, h, 1.4, mats.truss, sx * towerX, h / 2, -d * 0.4);
    if (opts.big) {
      // stacked angled scaffold wings with portrait screens
      box(w * 0.18, h * 0.82, d * 0.6, mats.truss, sx * (w * 0.41), (h * 0.82) / 2, -d * 0.1);
      const sideLed = new THREE.MeshBasicMaterial({ color: opts.ledColor });
      leds.push(sideLed);
      const s = box(w * 0.07, h * 0.5, 0.3, sideLed, sx * (w * 0.39), h * 0.5, d * 0.21);
      s.castShadow = false;
      box(w * 0.075, h * 0.52, 0.6, mats.dark, sx * (w * 0.39), h * 0.5, d * 0.21 - 0.5);
    }
    // PA line arrays
    box(1.2, h * 0.28, 1.4, mats.dark, sx * (towerX - 2.2), h * 0.62, d * 0.38);
  }
  // roof
  box(w * 0.68, 1.6, d * 0.95, mats.truss, 0, h, -d * 0.02);
  // back LED wall
  const led = new THREE.MeshBasicMaterial({ color: opts.ledColor });
  leds.push(led);
  const screen = box(w * 0.5, h * 0.55, 0.3, led, 0, deckH + h * 0.33, -d * 0.36);
  screen.castShadow = false;
  // the screen only glows forwards: a dark scaffold wall covers its back
  box(w * 0.54, h * 0.6, 0.8, mats.dark, 0, deckH + h * 0.33, -d * 0.36 - 0.6);
  if (opts.big) {
    // the festival's inverted-triangle logo over the screen
    const triGeo = new THREE.CylinderGeometry(h * 0.16, h * 0.16, 0.6, 3);
    triGeo.rotateX(Math.PI / 2);
    triGeo.rotateZ(Math.PI);
    geos.push(triGeo);
    const tri = new THREE.Mesh(triGeo, new THREE.MeshBasicMaterial({ color: '#C8F03C' }));
    leds.push(tri.material as THREE.MeshBasicMaterial);
    tri.position.set(0, h * 0.9, d * 0.47);
    g.add(tri);
  }
  if (opts.catwalk && opts.catwalk > 0) {
    box(6, deckH * 0.8, opts.catwalk, mats.deck, 0, (deckH * 0.8) / 2, d / 2 + opts.catwalk / 2);
    box(16, deckH * 0.8, 10, mats.deck, 0, (deckH * 0.8) / 2, d / 2 + opts.catwalk);
  }
  return g;
}

function makeWheel(height: number, mats: { truss: THREE.Material; cab: THREE.Material }, geos: THREE.BufferGeometry[]) {
  const R = height / 2 - 2;
  const g = new THREE.Group();
  const rotor = new THREE.Group();
  rotor.position.y = R + 3;
  g.add(rotor);
  const ringGeo = new THREE.TorusGeometry(R, 0.35, 6, 64);
  geos.push(ringGeo);
  for (const off of [-1.1, 1.1]) {
    const ring = new THREE.Mesh(ringGeo, mats.truss);
    ring.position.z = off;
    ring.castShadow = true;
    rotor.add(ring);
  }
  const spokeGeo = new THREE.CylinderGeometry(0.09, 0.09, R * 2, 4);
  geos.push(spokeGeo);
  for (let i = 0; i < 12; i++) {
    const s = new THREE.Mesh(spokeGeo, mats.truss);
    s.rotation.z = (i / 12) * Math.PI;
    rotor.add(s);
  }
  const cabGeo = new THREE.BoxGeometry(1.8, 1.8, 2.2);
  geos.push(cabGeo);
  const cabs: THREE.Mesh[] = [];
  for (let i = 0; i < 20; i++) {
    const a = (i / 20) * Math.PI * 2;
    const c = new THREE.Mesh(cabGeo, mats.cab);
    c.position.set(Math.cos(a) * R, Math.sin(a) * R, 0);
    c.castShadow = true;
    rotor.add(c);
    cabs.push(c);
  }
  const legGeo = new THREE.CylinderGeometry(0.4, 0.55, R + 4.5, 6);
  geos.push(legGeo);
  for (const sz of [-1, 1]) {
    for (const sx of [-1, 1]) {
      const leg = new THREE.Mesh(legGeo, mats.truss);
      leg.position.set(sx * R * 0.28, (R + 3) / 2, sz * 2.6);
      leg.rotation.z = -sx * 0.27;
      leg.castShadow = true;
      g.add(leg);
    }
  }
  g.userData.rotor = rotor;
  g.userData.cabs = cabs;
  return g;
}

/** Builds the whole static site. Returns disposables the caller must release. */
export function buildSiteScene(
  site: SiteModel,
  track: { geo: <G extends THREE.BufferGeometry>(g: G) => G; mat: <M extends THREE.Material>(m: M) => M; tex: (t: THREE.Texture) => void },
  opts: { shadows: boolean },
): Built {
  const H: HeightFn = makeHeightSampler(site);
  const root = new THREE.Group();
  const festival = new THREE.Group();
  const festivalHides: THREE.Object3D[] = [];
  const leds: THREE.MeshBasicMaterial[] = [];
  const stageLabels: Built['stageLabels'] = [];
  const looseGeos: THREE.BufferGeometry[] = [];
  const vc = (extra: THREE.MeshLambertMaterialParameters = {}) => track.mat(new THREE.MeshLambertMaterial({ vertexColors: true, ...extra }));
  const add = (geo: THREE.BufferGeometry | null, mat: THREE.Material, o: { cast?: boolean; receive?: boolean; parent?: THREE.Object3D; order?: number } = {}) => {
    if (!geo) return null;
    track.geo(geo);
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = !!o.cast && opts.shadows;
    m.receiveShadow = o.receive !== false && opts.shadows;
    if (o.order !== undefined) m.renderOrder = o.order;
    (o.parent ?? root).add(m);
    return m;
  };
  const tex = makeGroundTextures();
  for (const t of Object.values(tex)) if (t) track.tex(t);

  /* ---------- terrain with the 2017 Sentinel-2 image */
  // One extra ring of vertices pushed 3 km out carries the edge heights to the fog,
  // so the model never ends in a visible cliff.
  const d = site.dem;
  const GW = d.w + 2, GH = d.h + 2, FAR = 3000;
  const tGeo = new THREE.BufferGeometry();
  const tPos = new Float32Array(GW * GH * 3);
  const tUv = new Float32Array(GW * GH * 2);
  const ow = site.ortho.x1 - site.ortho.x0, oh = site.ortho.z1 - site.ortho.z0;
  for (let J = 0; J < GH; J++) for (let I = 0; I < GW; I++) {
    const k = J * GW + I;
    const i = Math.max(0, Math.min(d.w - 1, I - 1)), j = Math.max(0, Math.min(d.h - 1, J - 1));
    const xi = d.x0 + i * d.sx, zj = d.z0 + j * d.sz;
    const x = xi + (I === 0 ? -FAR : I === GW - 1 ? FAR : 0);
    const z = zj + (J === 0 ? -FAR : J === GH - 1 ? FAR : 0);
    tPos[k * 3] = x;
    tPos[k * 3 + 1] = d.dm[j * d.w + i] / 10;
    tPos[k * 3 + 2] = z;
    tUv[k * 2] = (xi - site.ortho.x0) / ow;
    tUv[k * 2 + 1] = 1 - (zj - site.ortho.z0) / oh;
  }
  const tIdx: number[] = [];
  for (let j = 0; j < GH - 1; j++) for (let i = 0; i < GW - 1; i++) {
    const a = j * GW + i, b = a + 1, c = a + GW, e = c + 1;
    tIdx.push(a, c, b, b, c, e);
  }
  tGeo.setAttribute('position', new THREE.BufferAttribute(tPos, 3));
  tGeo.setAttribute('uv', new THREE.BufferAttribute(tUv, 2));
  tGeo.setIndex(tIdx);
  tGeo.computeVertexNormals();
  const terrainMat = track.mat(new THREE.MeshLambertMaterial({ color: '#B8AE8C' }));
  add(tGeo, terrainMat, { receive: true });
  new THREE.TextureLoader().load(
    site.ortho.url,
    (t) => {
      t.colorSpace = THREE.SRGBColorSpace;
      t.anisotropy = 4;
      track.tex(t);
      terrainMat.map = t;
      terrainMat.color.set(terrainMat.userData.tint ?? '#FFFFFF');
      terrainMat.needsUpdate = true;
    },
    undefined,
    () => {
      /* plain colour terrain is fine */
    },
  );

  /* ---------- sea to the horizon, foam on the real coastline */
  const seaUniforms: Record<string, THREE.IUniform> = {
    uTime: { value: 0 },
    uDeep: { value: new THREE.Color() },
    uShallow: { value: new THREE.Color() },
    uFog: { value: new THREE.Color() },
    uFogNear: { value: 900 },
    uFogFar: { value: 2600 },
    uCam: { value: new THREE.Vector3() },
  };
  const seaGeo = new THREE.PlaneGeometry(9000, 9000, 90, 90);
  seaGeo.rotateX(-Math.PI / 2);
  const seaMat = track.mat(new THREE.ShaderMaterial({ vertexShader: SEA_VERT, fragmentShader: SEA_FRAG, uniforms: seaUniforms }));
  const sea = add(seaGeo, seaMat, { receive: false });
  if (sea) sea.position.set((site.frame.x0 + site.frame.x1) / 2 + 2500, -0.05, (site.frame.z0 + site.frame.z1) / 2 + 2500);
  const foamMat = track.mat(new THREE.MeshBasicMaterial({ color: '#F4F1E8', transparent: true, opacity: 0.55, depthWrite: false }));
  add(merge(site.coast.map((l) => ribbon(l, 4, () => 0, 0.12)).filter((g): g is THREE.BufferGeometry => !!g)), foamMat, { receive: false, order: 2 });

  /* ---------- beaches, venue ground, surfaces */
  const sandMat = track.mat(new THREE.MeshLambertMaterial({ color: '#E4D6AE', map: tex.sand ?? undefined, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }));
  add(merge(site.beaches.map((r) => drape(r, H, 0.12, 6)).filter((g): g is THREE.BufferGeometry => !!g), true), sandMat);

  const groundMat = track.mat(new THREE.MeshLambertMaterial({ color: '#7E9A5C', map: tex.grass ?? undefined, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 }));
  add(merge([drape(site.venue, H, 0.18, 10), drape(site.camping, H, 0.18, 10)].filter((g): g is THREE.BufferGeometry => !!g), true), groundMat);

  const byKind = new Map<string, THREE.BufferGeometry[]>();
  for (const s of site.surfaces) {
    const lift = s.k === 'grass' ? 0.26 : 0.32;
    const g = drape(s.r, H, lift, s.k === 'terrace' ? 4 : 6);
    if (!g) continue;
    if (!byKind.has(s.k)) byKind.set(s.k, []);
    byKind.get(s.k)!.push(g);
  }
  for (const [k, list] of byKind) {
    const map = k === 'grass' ? tex.grass : k === 'terrace' ? tex.deck : k === 'sand' ? tex.sand : tex.paving;
    const m = track.mat(
      new THREE.MeshLambertMaterial({
        color: SURFACE_HEX[k] ?? '#BBBBBB',
        map: map ?? undefined,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: k === 'grass' ? -3 : -4,
      }),
    );
    add(merge(list, true), m);
  }

  // pads: enclosures, courts, parking, camping
  const padGeos: THREE.BufferGeometry[] = [];
  for (const p of site.pads) {
    const g = drape(p.r, H, p.k === 'camping' ? 0.22 : 0.38);
    if (g) padGeos.push(paint(g, PAD_HEX[p.k] ?? '#AAAAAA'));
  }
  add(merge(padGeos), vc({ polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -5 }));
  const enclosureFences = site.pads.filter((p) => p.k === 'enclosure').map((p) => fence(p.r, H, 1.3));
  const fenceMat = track.mat(new THREE.MeshLambertMaterial({ color: '#2C2A27', side: THREE.DoubleSide, transparent: true, opacity: 0.85 }));
  add(merge([...enclosureFences, fence(site.venue, H, 2.2)].filter((g): g is THREE.BufferGeometry => !!g)), fenceMat, { receive: false });

  /* ---------- roads, railway, breakwater, wreck */
  const roadGeos: THREE.BufferGeometry[] = [];
  for (const r of site.roads) {
    const g = ribbon(r.l, r.w, H, r.k === 'pedestrian' || r.k === 'footway' ? 0.3 : 0.22, 0.25);
    if (g) roadGeos.push(paint(g, ROAD_HEX[r.k] ?? '#5C5954'));
  }
  for (const l of site.rail) {
    const ballast = ribbon(l, 3.4, H, 0.24, 0.25);
    if (ballast) roadGeos.push(paint(ballast, '#7A7066'));
    const track1 = ribbon(l, 1.6, H, 0.32, 0.25);
    if (track1) roadGeos.push(paint(track1, '#3B3632'));
  }
  add(merge(roadGeos), vc({ polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 }));

  const hardGeos: THREE.BufferGeometry[] = [];
  for (const r of site.breakwater) {
    const g = prism(r, -2.5, 1.4, '#9C968C', '#B9B3A8');
    if (g) hardGeos.push(g);
  }
  for (const r of site.wreck) {
    const g = prism(r, -1.5, 6.5, '#6B3A26', '#4E2E20');
    if (g) hardGeos.push(g);
  }

  /* ---------- town of Costinești (OSM) */
  for (const b of site.context) {
    const { min, max } = footprintHeights(b.r, H);
    const k = hash(b.r.slice(0, 4).join(','));
    if (b.wreck) {
      const g = prism(b.r, -1.5, 7, '#6B3A26', '#4E2E20');
      if (g) hardGeos.push(g);
      continue;
    }
    const wall = new THREE.Color(k < 0.5 ? '#ECE4D6' : k < 0.8 ? '#E2D6C2' : '#F3EFE7');
    const roof = new THREE.Color(k < 0.62 ? '#B4553C' : k < 0.85 ? '#8E4A38' : '#6E6A64');
    const g = prism(b.r, min - 0.6, max + b.h, wall, roof);
    if (g) hardGeos.push(g);
  }
  add(merge(hardGeos), vc(), { cast: false });

  /* ---------- Nibiru buildings (official map) */
  const bGeos: THREE.BufferGeometry[] = [];
  for (const b of site.buildings) {
    const { min, max } = footprintHeights(b.r, H);
    const k = hash(b.id);
    const isKiosk = b.c === 'food' || b.c === 'coffee' || b.c === 'shopping';
    const wall = isKiosk ? KIOSK_WALLS[Math.floor(k * KIOSK_WALLS.length)] : b.c === 'nightlife' ? '#2B2A2E' : '#E8E3DA';
    const roof = CAT_ROOF[b.c] ?? '#D8D3CA';
    const base = min - 0.4;
    const g = prism(b.r, base, max + b.h, wall, roof);
    if (g) bGeos.push(g);
    for (const u of b.up ?? []) {
      const ug = prism(u.r, max + b.h, max + u.h, wall, roof);
      if (ug) bGeos.push(ug);
    }
  }
  for (const bx of site.boxes) {
    const geo = new THREE.BoxGeometry(bx.box[0], bx.box[2], bx.box[1]);
    geo.rotateY(-bx.rot);
    geo.translate(bx.at[0], H(bx.at[0], bx.at[1]) + bx.box[2] / 2, bx.at[1]);
    bGeos.push(paint(geo, bx.id === 'nib-planet' ? '#20243A' : '#D24B6A'));
  }
  add(merge(bGeos), vc(), { cast: true });

  /* ---------- stages */
  const trussMat = track.mat(new THREE.MeshLambertMaterial({ color: '#3A3B40' }));
  const deckMat = track.mat(new THREE.MeshLambertMaterial({ color: '#1F1F22' }));
  const darkMat = track.mat(new THREE.MeshLambertMaterial({ color: '#111113' }));
  const stageMats = { truss: trussMat, deck: deckMat, dark: darkMat };
  const FACING: Record<string, [number, number]> = { N: [0, -1], S: [0, 1], E: [1, 0], W: [-1, 0] };
  const enclosure = (id: string) => site.pads.find((p) => p.id === id);
  for (const s of site.stages) {
    let face: [number, number] = s.facing ? FACING[s.facing] : [0, -1];
    if (s.id === 'nib-189') face = [site.arenaCrowd[0] - s.c[0], site.arenaCrowd[1] - s.c[1]];
    if (s.id === 'nib-195') {
      const bg = enclosure('nib-162');
      if (bg) {
        const [cx, cz] = ringCentroid(bg.r);
        face = [cx - s.c[0], cz - s.c[1]];
      }
    }
    // front normal: the footprint's short axis, on the audience side
    let nx = -Math.sin(s.rot), nz = Math.cos(s.rot);
    if (nx * face[0] + nz * face[1] < 0) {
      nx = -nx;
      nz = -nz;
    }
    const big = s.w > 40;
    const h = s.id === 'nib-189' ? 18 : big ? 14 : 7;
    const stage = makeStage({
      w: Math.min(s.w, s.id === 'nib-189' ? 60 : s.w),
      d: Math.min(s.d, 22),
      h,
      ledColor: s.id === 'nib-189' ? '#E04BA0' : '#5B8CFF',
      mats: stageMats,
      leds,
      geos: looseGeos,
    });
    stage.position.set(s.c[0], H(s.c[0], s.c[1]), s.c[1]);
    stage.rotation.y = Math.atan2(nx, nz);
    root.add(stage);
    const label = s.id === 'nib-189' ? 'Nibiru Arena' : s.id === 'nib-350' ? 'Central Stage' : s.name;
    stageLabels.push({ id: s.id, name: label, at: new THREE.Vector3(s.c[0], H(s.c[0], s.c[1]) + h + 4, s.c[1]) });
  }

  /* ---------- Ferris wheel (40 m), planets, domes */
  let wheel: THREE.Group | null = null;
  if (site.wheel) {
    const cabMat = track.mat(new THREE.MeshLambertMaterial({ color: '#E14C8A' }));
    wheel = makeWheel(40, { truss: track.mat(new THREE.MeshLambertMaterial({ color: '#E9E6E0' })), cab: cabMat }, looseGeos);
    wheel.position.set(site.wheel.c[0], H(site.wheel.c[0], site.wheel.c[1]), site.wheel.c[1]);
    wheel.rotation.y = -site.wheel.rot; // wheel plane along the footprint's long side
    root.add(wheel);
  }
  const fs = site.festival.mainStage;
  const onFestivalLawn = (x: number, z: number) => Math.hypot(x - fs.c[0], z - fs.c[1]) < 110 || pointInFlat(x, z, site.festival.audience);
  const lawnProps: THREE.BufferGeometry[] = [];
  const otherProps: THREE.BufferGeometry[] = [];
  for (const [x, z, h, color] of site.spheres) {
    const r = Math.max(1.2, h * 0.75);
    const g = new THREE.SphereGeometry(r, 18, 12);
    g.translate(x, H(x, z) + r + 0.6, z);
    (onFestivalLawn(x, z) ? lawnProps : otherProps).push(paint(g, color));
  }
  for (const [x, z, h, color] of site.domes) {
    const g = new THREE.SphereGeometry(h, 20, 10, 0, Math.PI * 2, 0, Math.PI / 2);
    g.translate(x, H(x, z), z);
    otherProps.push(paint(g, color === '#f353e6' ? '#F1EEF4' : color));
  }
  add(merge(otherProps), vc(), { cast: true });
  const lawnMesh = add(merge(lawnProps), vc(), { cast: true });
  if (lawnMesh) festivalHides.push(lawnMesh);

  /* ---------- trees (instanced) */
  const trees = site.trees;
  const nTrees = trees.length / 3;
  const trunkGeo = track.geo(new THREE.CylinderGeometry(0.16, 0.24, 1, 5));
  trunkGeo.translate(0, 0.5, 0);
  const leafGeo = track.geo(new THREE.IcosahedronGeometry(1, 1));
  const palmGeo = track.geo(new THREE.ConeGeometry(1, 0.6, 7));
  const trunkMat = track.mat(new THREE.MeshLambertMaterial({ color: '#6B5440' }));
  const leafMat = track.mat(new THREE.MeshLambertMaterial({ color: '#FFFFFF' }));
  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, nTrees);
  const leaves = new THREE.InstancedMesh(leafGeo, leafMat, nTrees);
  const palmCount = trees.filter((_, i) => i % 3 === 2 && trees[i] === 1).length;
  const palms = new THREE.InstancedMesh(palmGeo, leafMat, Math.max(1, palmCount));
  palms.count = palmCount;
  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const tc = new THREE.Color();
  let li = 0, pi = 0;
  for (let i = 0; i < nTrees; i++) {
    const x = trees[i * 3], z = trees[i * 3 + 1], palm = trees[i * 3 + 2] === 1;
    const k = hash(`${x},${z}`);
    const y = H(x, z) + 0.2;
    const trunkH = palm ? 6 + k * 3 : 2.2 + k * 1.4;
    q.setFromAxisAngle(up, k * 6.28);
    m4.compose(new THREE.Vector3(x, y, z), q, new THREE.Vector3(palm ? 0.9 : 1.2, trunkH, palm ? 0.9 : 1.2));
    trunks.setMatrixAt(i, m4);
    if (palm) {
      m4.compose(new THREE.Vector3(x, y + trunkH + 0.2, z), q, new THREE.Vector3(3 + k, 1.2, 3 + k));
      palms.setMatrixAt(pi, m4);
      palms.setColorAt(pi, tc.set(k < 0.5 ? '#4E7A3A' : '#5F8B3F'));
      pi++;
    } else {
      const r = 2 + k * 1.6;
      m4.compose(new THREE.Vector3(x, y + trunkH + r * 0.6, z), q, new THREE.Vector3(r, r * 0.9, r));
      leaves.setMatrixAt(li, m4);
      leaves.setColorAt(li, tc.set(k < 0.33 ? '#3F6B35' : k < 0.66 ? '#4E7D3C' : '#5D8C46'));
      li++;
    }
  }
  leaves.count = li;
  for (const im of [trunks, leaves, palms]) {
    im.castShadow = opts.shadows;
    im.receiveShadow = false;
    im.instanceMatrix.needsUpdate = true;
    if (im.instanceColor) im.instanceColor.needsUpdate = true;
    root.add(im);
  }

  /* ---------- Beach, Please! 2026: Main Stage (142 m x 31 m), catwalk, VIP deck */
  {
    const [fx, fz] = fs.face;
    const sy = H(fs.c[0], fs.c[1]);
    const tipDist = Math.hypot(fs.tip[0] - fs.c[0], fs.tip[1] - fs.c[1]);
    const main = makeStage({ w: 142, d: 24, h: 31, ledColor: '#F4F4F0', big: true, catwalk: Math.max(10, tipDist - 12), mats: stageMats, leds, geos: looseGeos });
    main.position.set(fs.c[0], sy, fs.c[1]);
    main.rotation.y = Math.atan2(fx, fz);
    festival.add(main);
    const vipGeo = prism(site.festival.vip, H(...ringCentroid(site.festival.vip) as [number, number]) - 0.3, H(...ringCentroid(site.festival.vip) as [number, number]) + 3.2, '#3A3B40', '#26262A');
    const audGeo = drape(site.festival.audience, H, 0.42, 6);
    const festMat = vc({ polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -6 });
    if (audGeo) add(paint(audGeo, '#7DA05A'), festMat, { parent: festival });
    if (vipGeo) add(vipGeo, vc(), { cast: true, parent: festival });
    stageLabels.push({ id: 'bp-main', name: 'Main Stage · Beach, Please!', at: new THREE.Vector3(fs.c[0], sy + 36, fs.c[1]), festival: true });
  }
  root.add(festival);

  for (const g of looseGeos) track.geo(g);
  for (const m of leds) track.mat(m);
  return { root, terrainMat, festival, festivalHides, leds, wheel, seaUniforms, stageLabels, H };
}

/** Applies a theme to the parts of the scene that change colour. */
export function applySceneTheme(
  scene: THREE.Scene,
  built: Built,
  theme: SceneTheme,
  lights: { hemi: THREE.HemisphereLight; sun: THREE.DirectionalLight },
  /** Page background from the design tokens; the horizon fades into it. */
  bgOverride?: string,
) {
  const t = THEME[theme];
  const bg = bgOverride ?? t.bg;
  scene.background = new THREE.Color(bg);
  if (scene.fog instanceof THREE.Fog) {
    scene.fog.color.set(bg);
    scene.fog.near = t.fogNear;
    scene.fog.far = t.fogFar;
  }
  lights.hemi.color.set(t.hemiSky);
  lights.hemi.groundColor.set(t.hemiGround);
  lights.hemi.intensity = t.hemi;
  lights.sun.color.set(t.sun);
  lights.sun.intensity = t.sunI;
  built.terrainMat.userData.tint = t.terrainTint;
  built.terrainMat.color.set(built.terrainMat.map ? t.terrainTint : theme === 'night' ? '#3A3630' : '#B8AE8C');
  built.seaUniforms.uDeep.value.set(t.seaDeep);
  built.seaUniforms.uShallow.value.set(t.seaShallow);
  built.seaUniforms.uFog.value.set(bg);
  built.seaUniforms.uFogNear.value = t.fogNear;
  built.seaUniforms.uFogFar.value = t.fogFar;
}
