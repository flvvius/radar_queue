import { Component, memo, useEffect, useMemo, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { QueueSeverity, RadarWorldState, VenueLiveState, VenueNode } from '@/engine/types';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import { SITE_ROUTES, SITE_SVG_FRAME, SITE_VENUE_GEO } from '@/engine/site-geo.generated';
import { loadSiteModel, getLoadedSiteModel, type SiteModel } from '@/lib/site-model';
import { SiteBackdrop2D } from '@/components/SiteBackdrop2D';
import { applySceneTheme, buildSiteScene, type HeightFn } from './twin/site-scene';
import type { CrowdFeed } from '@/engine/types';
import {
  CROWD_LAYERS,
  cameraTag,
  DENSITY_BANDS,
  DENSITY_MAX,
  RAMP_CSS,
  crowdFeedFor,
  feedSig,
  fmtDensity,
  headingVec,
  paintHeatmap,
  peakDensity,
  type CrowdLayer,
} from './twin/crowd-feed';
import { createCrowdLayer3D, declutterLabels, placeLabels, type AnchoredLabel } from './twin/crowd-layer-3d';
import { sitePois, type SitePoi } from './twin/site-pois';
import { buildRoutes, createWalkers, type Walkers, crowdSpeedShare, densityAt, frameSeconds, placeOnPath, simRate, stepWalkers } from './twin/walkers';
import { countRo } from '@/lib/ro-plural';

/*
 * Real 3D model of Nibiru, Costinești, for the Ops projector.
 *
 * Geometry: the official nibiru.net/harta map (buildings, ground, trees), OpenStreetMap
 * (coast, town, roads, railway), Copernicus GLO-30 terrain and the EOX Sentinel-2 2017
 * image, built into public/site/nibiru-site.json by scripts/build-site.ts.
 *
 * Safety contract (the projector must never go blank):
 *  - The WebGL scene lives in <TwinScene3D>, mounted only in 3D view, so every
 *    fallback unmounts it and its cleanup disposes the renderer and GPU objects.
 *  - Any WebGL error, context loss, thrown render error, missing site model or
 *    sustained < 20 fps (after first dropping shadows) calls onFallback(); the
 *    parent switches to the 2D SVG view.
 *  - The 2D SVG view has no WebGL and animates at ~12 fps (none with reduced motion).
 */

/* ------------------------------------------------------------------ shared */

export type TwinView = '3d' | '2d';
export type TwinFallbackReason = 'low_fps' | 'webgl_error' | 'map_error' | 'manual';

const TARGET_IDS = ['sunset-bar', 'beer-garden', 'motans-bar'] as const;

/*
 * Scene palette comes from the design tokens (tokens.css + any brand layer), read at
 * runtime so the theme toggle and the brand switch both repaint the twin. Fallbacks are
 * the iOS system values, used only if a token is missing.
 */
interface TwinPalette {
  sig: string;
  dark: boolean;
  bg: string;
  land: string;
  sand: string;
  seaDeep: string;
  seaWave: string;
  foam: string;
  path: string;
  grid: string;
  edge: string;
  canopy: string;
  pad: string;
  crowd: string;
  /** People dots: ink with a background-coloured outline, so they never blend into roads. */
  people: string;
  peopleEdge: string;
  peel: string;
  halo: string;
  rally: string;
  clear: string;
  build: string;
  jam: string;
  paused: string;
  /** Emissive share on the queue pillars (a soft self-glow at night). */
  glow: number;
}

const TOKEN_FALLBACK: Record<'night' | 'paper', Record<string, string>> = {
  night: {
    '--bg': '#050507', '--raised': '#1C1C1E', '--raised-2': '#2C2C2E', '--ink': '#F5F5F7', '--muted': '#98989F',
    '--clear': '#30D158', '--build': '#FF9F0A', '--jam': '#FF453A', '--sea': '#071322', '--sea-wave': '#1B3A5C',
    '--sea-label': '#6A8DB3', '--sand': '#111114', '--brand-2': '#BF5AF2',
  },
  paper: {
    '--bg': '#F2F2F7', '--raised': '#FFFFFF', '--raised-2': '#E5E5EA', '--ink': '#1D1D1F', '--muted': '#6E6E73',
    '--clear': '#1E7F37', '--build': '#B34700', '--jam': '#D70015', '--sea': '#CFE4F7', '--sea-wave': '#9DC4EA',
    '--sea-label': '#3B6790', '--sand': '#F7F7FA', '--brand-2': '#AF52DE',
  },
};

const RGBA_RE = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i;

/** Parse a token value to an opaque colour; translucent values are composited over `under`. */
function tokenColor(raw: string, fallback: string, under?: THREE.Color): THREE.Color {
  const c = new THREE.Color();
  const v = raw.trim();
  const m = RGBA_RE.exec(v);
  if (m) {
    c.setRGB(Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255, THREE.SRGBColorSpace);
    const a = m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    return under && a < 1 ? under.clone().lerp(c, Math.max(0, a)) : c;
  }
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(v)) return c.setStyle(v);
  if (/^#[0-9a-f]{8}$/i.test(v)) {
    c.setStyle(v.slice(0, 7));
    const a = parseInt(v.slice(7), 16) / 255;
    return under && a < 1 ? under.clone().lerp(c, a) : c;
  }
  return c.setStyle(fallback);
}

function readTwinPalette(theme: 'night' | 'paper'): TwinPalette {
  const fb = TOKEN_FALLBACK[theme];
  let cs: CSSStyleDeclaration | null = null;
  try {
    cs = getComputedStyle(document.documentElement);
  } catch {
    cs = null;
  }
  const raw = (name: string) => cs?.getPropertyValue(name) || fb[name];
  const bg = tokenColor(raw('--bg'), fb['--bg']);
  const tok = (name: string) => tokenColor(raw(name), fb[name], bg);
  const raised = tok('--raised');
  const raised2 = tok('--raised-2');
  const ink = tok('--ink');
  const muted = tok('--muted');
  const build = tok('--build');
  const dark = bg.getHSL({ h: 0, s: 0, l: 0 }).l < 0.5;
  const mix = (a: THREE.Color, b: THREE.Color, t: number) => a.clone().lerp(b, t);
  const hex = (c: THREE.Color) => `#${c.getHexString()}`;

  const land = dark ? mix(bg, raised, 0.8) : raised.clone();
  const p: Omit<TwinPalette, 'sig'> = {
    dark,
    bg: hex(bg),
    land: hex(land),
    sand: hex(mix(dark ? raised2 : tok("--sand"), build, dark ? 0.012 : 0.03)),
    seaDeep: hex(tok('--sea')),
    seaWave: hex(tok('--sea-wave')),
    foam: hex(tok('--sea-label')),
    path: hex(mix(raised2, ink, dark ? 0.1 : 0.07)),
    grid: hex(mix(land, ink, dark ? 0.06 : 0.07)),
    edge: hex(ink),
    canopy: hex(mix(raised2, ink, dark ? 0.16 : 0.03)),
    pad: hex(mix(land, ink, dark ? 0.05 : 0.06)),
    crowd: hex(muted),
    people: hex(ink),
    peopleEdge: hex(bg),
    peel: hex(tok('--clear')),
    halo: hex(tok('--jam')),
    rally: hex(tok('--brand-2')),
    clear: hex(tok('--clear')),
    build: hex(build),
    jam: hex(tok('--jam')),
    paused: hex(mix(muted, bg, 0.35)),
    glow: dark ? 0.3 : 0.05,
  };
  return { ...p, sig: Object.values(p).join('|') };
}

/** Re-reads the palette when the theme or brand attribute on <html> changes. */
function useTwinPalette(theme: 'night' | 'paper'): TwinPalette {
  const [pal, setPal] = useState(() => readTwinPalette(theme));
  useEffect(() => {
    const update = () =>
      setPal((prev) => {
        const next = readTwinPalette(theme);
        return next.sig === prev.sig ? prev : next;
      });
    update();
    const mo = new MutationObserver(update);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-brand', 'class', 'style'] });
    return () => mo.disconnect();
  }, [theme]);
  return pal;
}

function isStopped(vs: VenueLiveState | null | undefined): boolean {
  if (!vs) return false;
  return vs.severity === 'paused' || vs.severity === 'outage' || vs.opStatus !== 'open';
}

export function severityGlyph(sev: QueueSeverity | undefined): string {
  if (sev === 'paused' || sev === 'outage') return '✕';
  if (sev === 'jam') return '◆';
  if (sev === 'build') return '▲';
  return '●';
}

export function severityVar(sev: QueueSeverity | undefined): string {
  // no reading yet is not "liber": grey until the server sends one
  if (sev === undefined || sev === 'paused' || sev === 'outage') return 'var(--muted)';
  if (sev === 'jam') return 'var(--jam)';
  if (sev === 'build') return 'var(--build)';
  return 'var(--clear)';
}

function waitText(vs: VenueLiveState | null | undefined): string {
  if (!vs) return '–';
  if (vs.severity === 'paused' || vs.opStatus !== 'open') return 'PAUZĂ';
  if (vs.severity === 'outage') return 'POS CĂZUT';
  return `${Math.round(vs.effectiveWaitMin)} min`;
}

/** Live Campaign shares per Target bar (remaining Cap), skipping stopped bars. */
function peelWeights(state: RadarWorldState | null): { id: string; w: number }[] {
  const camp = state?.activeCampaign;
  if (!camp || camp.status !== 'active') return [];
  const out: { id: string; w: number }[] = [];
  for (const a of camp.allocations) {
    if (!SITE_ROUTES[a.venueId] || !(TARGET_IDS as readonly string[]).includes(a.venueId)) continue;
    if (a.status !== 'active') continue;
    if (isStopped(state?.venues[a.venueId])) continue;
    const left = Math.max(0, a.cap - a.claimed - a.redeemed);
    out.push({ id: a.venueId, w: Math.max(left, a.cap * 0.15) });
  }
  return out;
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

const PRESET_LABELS = ['1 · Ansamblu', '2 · Arena → BAR 13', '3 · Baruri țintă'];

const ATTRIBUTION =
  'Hartă: nibiru.net/harta · © OpenStreetMap (ODbL) · relief Copernicus GLO-30 · imagine EOX Sentinel-2 cloudless 2017 (CC BY 4.0) · Main Stage: harta Beach, Please! 2026';

/* ----------------------------------------------------------- 3D helpers */

const POINT_VERT = /* glsl */ `
  attribute float aSize;
  attribute vec3 aColor;
  varying vec3 vColor;
  uniform float uScale;
  void main() {
    vColor = aColor;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = aSize <= 0.0 ? 0.0 : max(4.0, aSize * uScale / -mv.z);
    gl_Position = projectionMatrix * mv;
  }
`;

/** Solid dot with a 1-2 px outline in the page background colour. */
const POINT_FRAG = /* glsl */ `
  varying vec3 vColor;
  uniform vec3 uEdge;
  void main() {
    vec2 d = gl_PointCoord - vec2(0.5);
    float r = dot(d, d);
    if (r > 0.25) discard;
    gl_FragColor = vec4(r > 0.11 ? uEdge : vColor, 1.0);
  }
`;

interface CamPreset {
  target: [number, number, number];
  dist: number;
  elev: number; // radians above the horizon
  azim: number; // radians, 0 = camera south of target, + = east (towards the sea)
}

function cameraPresets(H: HeightFn): CamPreset[] {
  const at = (x: number, z: number): [number, number, number] => [x, H(x, z), z];
  const arena = VENUE_BY_ID['nibiru-arena'];
  const bar = VENUE_BY_ID['bar-nord'];
  const ts = [bar, ...TARGET_IDS.map((id) => VENUE_BY_ID[id])];
  const tx = ts.reduce((s, v) => s + v.x_m, 0) / ts.length;
  const tz = ts.reduce((s, v) => s + v.z_m, 0) / ts.length;
  return [
    { target: at(-30, 10), dist: 780, elev: 0.74, azim: -0.42 },
    { target: at((arena.x_m + bar.x_m) / 2, (arena.z_m + bar.z_m) / 2), dist: 260, elev: 0.6, azim: -0.3 },
    { target: at(tx, tz), dist: 600, elev: 0.88, azim: -0.35 },
  ];
}

function presetCamera(p: CamPreset): { pos: THREE.Vector3; target: THREE.Vector3 } {
  const target = new THREE.Vector3(...p.target);
  const pos = target
    .clone()
    .add(new THREE.Vector3(Math.sin(p.azim) * Math.cos(p.elev), Math.sin(p.elev), Math.cos(p.azim) * Math.cos(p.elev)).multiplyScalar(p.dist));
  return { pos, target };
}

/* ------------------------------------------------------------- 3D scene */

interface SceneProps {
  site: SiteModel;
  state: RadarWorldState | null;
  /** Lighting set for the real site (night or daylight). */
  theme: 'night' | 'paper';
  /** Overlay colours from the design tokens (theme + brand). */
  palette: TwinPalette;
  preset: number;
  crowd: CrowdFeed;
  layer: CrowdLayer;
  onFallback: (reason: TwinFallbackReason) => void;
}

function TwinScene3D({ site, state, theme, palette, preset, crowd, layer, onFallback }: SceneProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const labelLayerRef = useRef<HTMLDivElement | null>(null);
  const safeRef = useRef<HTMLDivElement | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const paletteRef = useRef(palette);
  paletteRef.current = palette;
  const presetRef = useRef(preset);
  presetRef.current = preset;
  const fallbackRef = useRef(onFallback);
  fallbackRef.current = onFallback;
  const crowdRef = useRef(crowd);
  crowdRef.current = crowd;
  const layerRef = useRef(layer);
  layerRef.current = layer;

  useEffect(() => {
    const host = hostRef.current;
    const labelLayer = labelLayerRef.current;
    const safe = safeRef.current;
    if (!host || !labelLayer) return;

    let failed = false;
    const fail = (reason: TwinFallbackReason) => {
      if (failed) return;
      failed = true;
      // Defer so we never set parent state during this effect's own setup.
      window.setTimeout(() => fallbackRef.current(reason), 0);
    };

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    } catch {
      fail('webgl_error');
      return;
    }

    const reduced = prefersReducedMotion();
    let dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    renderer.setPixelRatio(dpr);
    renderer.setSize(Math.max(1, host.clientWidth), Math.max(1, host.clientHeight));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    let shadows = true;
    renderer.shadowMap.enabled = shadows;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.touchAction = 'none';
    host.appendChild(renderer.domElement);

    // Everything disposable is tracked here and released in cleanup.
    const geometries: THREE.BufferGeometry[] = [];
    const materials: THREE.Material[] = [];
    const textures: THREE.Texture[] = [];
    const geo = <G extends THREE.BufferGeometry>(g: G): G => (geometries.push(g), g);
    const mat = <M extends THREE.Material>(m: M): M => (materials.push(m), m);

    const scene = new THREE.Scene();
    scene.fog = new THREE.Fog('#050507', 900, 2600);
    const BASE_FOV = 34;
    const camera = new THREE.PerspectiveCamera(BASE_FOV, host.clientWidth / Math.max(1, host.clientHeight), 2, 9000);

    const hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 1);
    scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xffffff, 1);
    sun.position.set(-360, 560, 320);
    sun.target.position.set(-20, 15, -20);
    sun.castShadow = shadows;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.left = -460;
    sun.shadow.camera.right = 460;
    sun.shadow.camera.top = 460;
    sun.shadow.camera.bottom = -460;
    sun.shadow.camera.near = 50;
    sun.shadow.camera.far = 1600;
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.8;
    scene.add(sun, sun.target);

    let built: ReturnType<typeof buildSiteScene>;
    try {
      built = buildSiteScene(site, { geo, mat, tex: (t) => textures.push(t) }, { shadows });
    } catch (err) {
      console.error('Site model could not be built; switching to 2D', err);
      renderer.dispose();
      renderer.domElement.remove();
      fail('map_error');
      return;
    }
    scene.add(built.root);
    const H = built.H;

    /* ---------- camera + orbit controls */
    const presets = cameraPresets(H);
    const start = presetCamera(presets[0]);
    camera.position.copy(start.pos);
    camera.lookAt(start.target);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.copy(start.target);
    controls.enableDamping = !reduced;
    controls.dampingFactor = 0.08;
    controls.minDistance = 60;
    controls.maxDistance = 1700;
    controls.maxPolarAngle = Math.PI * 0.46;
    controls.screenSpacePanning = false;
    let userDriving = false;
    const onControlStart = () => {
      userDriving = true;
    };
    controls.addEventListener('start', onControlStart);

    /* ---------- venue pillars */
    const unitBox = geo(new THREE.BoxGeometry(1, 1, 1));
    unitBox.translate(0, 0.5, 0);
    const unitEdges = geo(new THREE.EdgesGeometry(unitBox));
    const haloGeo = geo(new THREE.RingGeometry(0.9, 1, 48));
    const targetRingGeo = geo(new THREE.RingGeometry(1.08, 1.22, 48));
    const hazardMat = mat(new THREE.MeshLambertMaterial({ color: 0x8e8e93, transparent: true, opacity: 0.85 }));

    interface Rig {
      node: VenueNode;
      pillar: THREE.Group;
      body: THREE.Mesh;
      bodyMat: THREE.MeshStandardMaterial;
      edgeMat: THREE.LineBasicMaterial;
      halo: THREE.Mesh;
      haloMat: THREE.MeshBasicMaterial;
      ring: THREE.Mesh;
      ringMat: THREE.MeshBasicMaterial;
      base: number;
      size: number;
      h: number;
      label: HTMLDivElement;
      glyphEl: HTMLSpanElement;
      waitEl: HTMLSpanElement;
      subEl: HTMLDivElement | null;
      lastText: string;
    }
    const rigs: Rig[] = [];
    for (const v of NIBIRU_VENUES.filter((n) => n.kind !== 'stage')) {
      const base = H(v.x_m, v.z_m);
      const fw = Math.max(9, v.footprint_m[0] * 0.9);
      const fd = Math.max(7, v.footprint_m[1] * 0.9);
      const bodyMat = mat(
        new THREE.MeshStandardMaterial({ color: paletteRef.current.clear, roughness: 0.42, metalness: 0.04, transparent: true, opacity: 0.9 }),
      );
      const edgeMat = mat(new THREE.LineBasicMaterial({ transparent: true, opacity: 0.4 }));
      const body = new THREE.Mesh(unitBox, bodyMat);
      body.castShadow = false;
      const edges = new THREE.LineSegments(unitEdges, edgeMat);
      const pillar = new THREE.Group();
      pillar.add(body, edges);
      pillar.position.set(v.x_m, base + 0.2, v.z_m);
      pillar.scale.set(fw, 6, fd);
      pillar.rotation.y = -(SITE_VENUE_GEO[v.id]?.rot ?? 0); // align with the real footprint
      scene.add(pillar);

      const size = Math.max(fw, fd);
      const haloMat = mat(new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false }));
      const halo = new THREE.Mesh(haloGeo, haloMat);
      halo.rotation.x = -Math.PI / 2;
      halo.position.set(v.x_m, base + 0.8, v.z_m);
      scene.add(halo);

      const ringMat = mat(new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false }));
      const ring = new THREE.Mesh(targetRingGeo, ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(v.x_m, base + 0.9, v.z_m);
      ring.scale.setScalar(size * 1.2);
      scene.add(ring);

      // HTML label: glyph + minutes, never colour alone.
      const label = document.createElement('div');
      label.className = v.kind === 'bar' ? 'qrt-label qrt-label-bar' : v.kind === 'food' ? 'qrt-label' : 'qrt-label qrt-label-minor';
      const row = document.createElement('div');
      row.className = 'qrt-row';
      const glyphEl = document.createElement('span');
      glyphEl.className = 'qrt-glyph';
      glyphEl.setAttribute('aria-hidden', 'true');
      const nameEl = document.createElement('span');
      nameEl.className = 'qrt-name';
      nameEl.textContent = v.shortName;
      const waitEl = document.createElement('span');
      waitEl.className = 'qrt-wait';
      row.append(glyphEl, nameEl, waitEl);
      label.append(row);
      let subEl: HTMLDivElement | null = null;
      if (v.kind === 'bar') {
        subEl = document.createElement('div');
        subEl.className = 'qrt-sub';
        label.append(subEl);
      }
      labelLayer.append(label);

      rigs.push({ node: v, pillar, body, bodyMat, edgeMat, halo, haloMat, ring, ringMat, base, size, h: 6, label, glyphEl, waitEl, subEl, lastText: '' });
    }

    const stageLabels = built.stageLabels.map((s) => {
      const el = document.createElement('div');
      el.className = 'qrt-label qrt-stage';
      el.textContent = s.name;
      labelLayer.append(el);
      return { ...s, el };
    });

    /* ---------- key places: gates, first aid, WC, help desk, landmarks */
    const pois: (AnchoredLabel & { poi: SitePoi })[] = sitePois(site).map((poi) => {
      const el = document.createElement('div');
      el.className = `qrt-poi qrt-poi-${poi.kind}`;
      if (poi.mark) {
        const m = document.createElement('span');
        m.className = 'qrt-poi-mark';
        m.textContent = poi.mark;
        el.append(m);
      }
      if (poi.name) el.append(document.createTextNode(poi.name));
      labelLayer.append(el);
      const minor = poi.kind === 'zone' || poi.kind === 'landmark' || poi.kind === 'wc';
      return { poi, el, at: new THREE.Vector3(poi.x, H(poi.x, poi.z) + poi.lift, poi.z), visible: true, maxDist: minor ? 560 : undefined };
    });

    const venueRank = (k: string) => (k === 'bar' ? 0 : k === 'food' ? 1 : 2);
    const rigLabelOrder = [...rigs].sort((a, b) => venueRank(a.node.kind) - venueRank(b.node.kind)).map((r) => r.label);
    const poiRank = (k: string) => (k === 'gate' || k === 'medical' ? 0 : k === 'zone' || k === 'landmark' ? 2 : 1);
    const poiLabelOrder = [...pois].sort((a, b) => poiRank(a.poi.kind) - poiRank(b.poi.kind)).map((p) => p.el);

    /* ---------- crowd heatmap + cameras (simulated feed) */
    const crowdLayer = createCrowdLayer3D(H, { geo, mat, tex: (t) => textures.push(t) }, labelLayer);
    scene.add(crowdLayer.group);
    let appliedCrowd: CrowdFeed | null = null;
    let appliedLayer: CrowdLayer | null = null;

    /* ---------- flow particles along the real paths */
    const { routes, legALength } = buildRoutes(TARGET_IDS);
    // [0, AMBIENT): people from the phone pings; [AMBIENT, N): flow along the real paths.
    const AMBIENT = 600;
    const N = AMBIENT + 580;
    const pingCur = new Float32Array(AMBIENT * 2);
    let pingCount = 0;
    const pos = new Float32Array(N * 3);
    const col = new Float32Array(N * 3);
    const size = new Float32Array(N);
    // Route walkers in simulated time (twin/walkers.ts); walker k draws as point AMBIENT + k.
    const walkers = createWalkers(N - AMBIENT, routes[0].line.length, Math.random);
    const respawned = new Uint8Array(N - AMBIENT);
    const pGeo = geo(new THREE.BufferGeometry());
    pGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    pGeo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
    pGeo.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
    const pUniforms = { uScale: { value: 1 }, uEdge: { value: new THREE.Color() } };
    const pMat = mat(new THREE.ShaderMaterial({ vertexShader: POINT_VERT, fragmentShader: POINT_FRAG, uniforms: pUniforms, transparent: true, depthWrite: false }));
    const points = new THREE.Points(pGeo, pMat);
    points.frustumCulled = false;
    points.renderOrder = 5;
    scene.add(points);

    const pickRoute = (weights: { id: string; w: number }[]): number => {
      // 45 % of the post-set crowd keeps heading to BAR 13 even with a Campaign.
      if (weights.length === 0 || Math.random() < 0.45) return 0;
      const total = weights.reduce((s, x) => s + x.w, 0);
      let r = Math.random() * total;
      for (const x of weights) {
        r -= x.w;
        if (r <= 0) return routes.findIndex((rt) => rt.id === x.id);
      }
      return routes.findIndex((rt) => rt.id === weights[weights.length - 1].id);
    };

    let weightSig = '';
    // Each feed is a fresh sample of phone positions: ping i is not the same person as
    // ping i before, so dots snap to the new sample instead of gliding across the site.
    const setPings = (feed: CrowdFeed) => {
      const n = Math.min(AMBIENT, feed.pings.length);
      for (let i = 0; i < n; i++) {
        const p = feed.pings[i];
        pingCur[i * 2] = p.x_m;
        pingCur[i * 2 + 1] = p.z_m;
      }
      pingCount = n;
    };

    /* ---------- squad rally arcs */
    interface Arc { curve: THREE.QuadraticBezierCurve3; tube: THREE.Mesh; bead: THREE.Mesh; phase: number }
    const rallyMat = mat(new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.85 }));
    const beadGeo = geo(new THREE.SphereGeometry(2.4, 12, 12));
    let arcs: Arc[] = [];
    let rallySig = '__init__';
    const rebuildArcs = (s: RadarWorldState | null) => {
      for (const a of arcs) {
        scene.remove(a.tube, a.bead);
        a.tube.geometry.dispose();
      }
      arcs = [];
      if (!s) return;
      let k = 0;
      for (const sq of Object.values(s.squads ?? {})) {
        const r = sq.activeRally;
        const target = r ? VENUE_BY_ID[r.targetVenueId] : undefined;
        if (!r || !target) continue;
        const fromNode = VENUE_BY_ID[sq.members[0]?.lastZoneId ?? ''] ?? VENUE_BY_ID['nibiru-arena'];
        const startV = new THREE.Vector3(fromNode.x_m, H(fromNode.x_m, fromNode.z_m) + 3, fromNode.z_m);
        const endV = new THREE.Vector3(target.x_m, H(target.x_m, target.z_m) + 3, target.z_m);
        const mid = startV.clone().lerp(endV, 0.5);
        mid.y += 40 + startV.distanceTo(endV) * 0.18;
        const curve = new THREE.QuadraticBezierCurve3(startV, mid, endV);
        const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, 48, 0.7, 6, false), rallyMat);
        const bead = new THREE.Mesh(beadGeo, rallyMat);
        scene.add(tube, bead);
        arcs.push({ curve, tube, bead, phase: k++ * 0.37 });
      }
    };

    /* ---------- theme */
    let appliedTheme = '';
    let appliedPalette: TwinPalette | null = null;
    const ledBase = built.leds.map((m) => {
      const hsl = { h: 0, s: 0, l: 0 };
      m.color.getHSL(hsl);
      return hsl;
    });
    const applyTheme = () => {
      const t = themeRef.current;
      const c = paletteRef.current;
      if (t === appliedTheme && c === appliedPalette) return;
      appliedTheme = t;
      appliedPalette = c;
      applySceneTheme(scene, built, t, { hemi, sun }, c.bg);
      rallyMat.color.set(c.rally);
      pUniforms.uEdge.value.set(c.peopleEdge);
      crowdLayer.setColors(c.edge);
      for (const r of rigs) {
        r.haloMat.color.set(c.halo);
        r.ringMat.color.set(c.peel);
      }
    };
    const tmpColor = new THREE.Color();
    const crowdColor = new THREE.Color();
    const tmpV = new THREE.Vector3();
    const peelColor = new THREE.Color();

    /* ---------- camera tween (starts instantly on key press) */
    let activePreset = -1;
    let tweenFrom = { pos: camera.position.clone(), target: controls.target.clone() };
    let tweenTo = start;
    let tweenStart = 0;
    const TWEEN_MS = reduced ? 0 : 900;

    /* ---------- frame loop */
    let raf = 0;
    let disposed = false;
    let last = performance.now();
    let fpsWinStart = last;
    let fpsFrames = 0;
    let lowWindows = 0;
    const warmupUntil = last + 3000;
    const proj = new THREE.Vector3();
    const tmp = { x: 0, z: 0 };

    const dropShadows = () => {
      shadows = false;
      renderer.shadowMap.enabled = false;
      sun.castShadow = false;
      for (const m of materials) m.needsUpdate = true;
      dpr = 1;
      renderer.setPixelRatio(1);
      resize();
    };

    const frame = (now: number) => {
      if (disposed || failed) return;
      raf = requestAnimationFrame(frame);
      try {
        const gap = now - last;
        const dt = Math.min(0.05, gap / 1000);
        // Walkers use the real gap (any frame rate) but nothing after a pause/background.
        const walkSec = frameSeconds(gap);
        last = now;

        // fps watchdog; ignore pauses (hidden tab) and the warm-up. Drop shadows first.
        if (gap > 250) {
          fpsWinStart = now;
          fpsFrames = 0;
        } else if (now > warmupUntil) {
          fpsFrames++;
          if (now - fpsWinStart >= 1500) {
            const fps = (fpsFrames * 1000) / (now - fpsWinStart);
            fpsFrames = 0;
            fpsWinStart = now;
            lowWindows = fps < 20 ? lowWindows + 1 : 0;
            if (lowWindows >= 1 && shadows) {
              dropShadows();
              lowWindows = 0;
            } else if (lowWindows >= 2) {
              fail('low_fps');
              return;
            }
          }
        }

        applyTheme();
        const s = stateRef.current;
        const t = now / 1000;
        const sev = paletteRef.current;
        built.seaUniforms.uTime.value = reduced ? 0 : t;
        built.seaUniforms.uCam.value.copy(camera.position);

        // camera: presets tween; the user can orbit, pan and zoom in between.
        const want = Math.max(0, Math.min(2, presetRef.current));
        if (want !== activePreset) {
          activePreset = want;
          userDriving = false;
          tweenFrom = { pos: camera.position.clone(), target: controls.target.clone() };
          tweenTo = presetCamera(presets[activePreset]);
          tweenStart = now;
        }
        if (!userDriving) {
          const k = TWEEN_MS === 0 ? 1 : Math.min(1, (now - tweenStart) / TWEEN_MS);
          if (k < 1 || tweenStart === now || TWEEN_MS === 0) {
            const e = 1 - Math.pow(1 - k, 3);
            camera.position.lerpVectors(tweenFrom.pos, tweenTo.pos, e);
            controls.target.lerpVectors(tweenFrom.target, tweenTo.target, e);
          }
        }
        controls.update();

        // festival night: the Beach, Please! Main Stage stands on the west lawn
        const festivalOn = s?.mode === 'surge';
        built.festival.visible = festivalOn;
        for (const o of built.festivalHides) o.visible = !festivalOn;

        if (built.wheel && !reduced) {
          const rotor = built.wheel.userData.rotor as THREE.Group;
          rotor.rotation.z += dt * 0.06;
          for (const cab of built.wheel.userData.cabs as THREE.Mesh[]) cab.rotation.z = -rotor.rotation.z;
        }
        if (!reduced) {
          built.leds.forEach((m, i) => {
            const b = ledBase[i];
            m.color.setHSL(b.h, b.s, b.l * (0.82 + 0.18 * Math.sin(t * 2.1 + i * 1.3)));
          });
        }

        // campaign + rally
        const camp = s?.activeCampaign?.status === 'active' ? s.activeCampaign : null;
        const allocIds = new Set(camp?.allocations.map((a) => a.venueId) ?? []);
        const sig = Object.values(s?.squads ?? {})
          .map((q) => `${q.squadId}:${q.activeRally?.rallyId ?? ''}`)
          .join('|');
        if (sig !== rallySig) {
          rallySig = sig;
          rebuildArcs(s);
        }

        // pillars, halos, labels
        const w = host.clientWidth;
        const h = host.clientHeight;
        for (const r of rigs) {
          const vs = s?.venues[r.node.id];
          const stopped = isStopped(vs);
          const wait = vs ? Math.max(0, vs.effectiveWaitMin) : 0;
          const targetH = stopped ? 8 : 5 + (Math.min(35, wait) / 35) * 55;
          r.h += (targetH - r.h) * (reduced ? 1 : Math.min(1, dt * 4));
          r.pillar.scale.y = r.h;

          if (stopped) {
            if (r.body.material !== hazardMat) r.body.material = hazardMat;
            r.edgeMat.color.set(sev.paused);
            r.edgeMat.opacity = 0.9;
          } else {
            if (r.body.material !== r.bodyMat) r.body.material = r.bodyMat;
            const key = vs?.severity === 'jam' ? 'jam' : vs?.severity === 'build' ? 'build' : 'clear';
            tmpColor.set(sev[key]);
            r.bodyMat.color.lerp(tmpColor, reduced ? 1 : 0.12);
            r.bodyMat.emissive.copy(r.bodyMat.color).multiplyScalar(sev.glow);
            r.edgeMat.color.set(sev.edge);
            r.edgeMat.opacity = key === 'jam' ? 0.75 : 0.35;
          }

          const warn = !!vs && !stopped && vs.waitVelocityPerMin > 0.4;
          if (warn) {
            // Static ring, not a looping pulse (DESIGN: no looping animation on signals).
            const cyc = 0.4;
            const sc = r.size * 1.1 * (1 + cyc * 1.8);
            r.halo.scale.set(sc, sc, 1);
            r.haloMat.opacity = 0.8 * (1 - cyc);
          } else {
            r.haloMat.opacity = 0;
          }
          r.ringMat.opacity = allocIds.has(r.node.id) && !stopped ? 0.95 : 0;

          proj.set(r.pillar.position.x, r.pillar.position.y + r.h + 3, r.pillar.position.z).project(camera);
          const lx = (proj.x * 0.5 + 0.5) * w;
          const ly = (-proj.y * 0.5 + 0.5) * h;
          const visible = proj.z < 1 && lx > -80 && lx < w + 80 && ly > -40 && ly < h + 60;
          r.label.style.transform = `translate(${lx.toFixed(1)}px, ${ly.toFixed(1)}px) translate(-50%, -100%)`;
          r.label.style.opacity = visible ? '1' : '0';

          const alloc = camp?.allocations.find((a) => a.venueId === r.node.id);
          const isOrigin = camp?.originVenueId === r.node.id;
          const sub = alloc
            ? stopped
              ? 'oprit · fără vouchere'
              : `țintă · ${alloc.claimed + alloc.redeemed}/${alloc.cap}`
            : isOrigin
              ? 'origine campanie'
              : '';
          const text = `${vs?.severity}|${waitText(vs)}|${sub}`;
          if (text !== r.lastText) {
            r.lastText = text;
            r.glyphEl.textContent = stopped ? '✕' : severityGlyph(vs?.severity);
            r.waitEl.textContent = waitText(vs);
            const color = stopped ? 'var(--muted)' : severityVar(vs?.severity);
            r.glyphEl.style.color = color;
            r.waitEl.style.color = color;
            if (r.subEl) {
              r.subEl.textContent = sub;
              r.subEl.style.display = sub ? 'block' : 'none';
            }
          }
        }
        // crowd feed: repaint the heatmap only when the data or the layer changed
        if (crowdRef.current !== appliedCrowd || layerRef.current !== appliedLayer) {
          if (crowdRef.current !== appliedCrowd) setPings(crowdRef.current);
          appliedCrowd = crowdRef.current;
          appliedLayer = layerRef.current;
          crowdLayer.update(appliedCrowd, appliedLayer);
        }
        placeLabels(crowdLayer.cameraLabels, camera, w, h, tmpV);
        for (const p of pois) p.visible = !p.poi.festival || festivalOn;
        placeLabels(pois, camera, w, h, tmpV);

        for (const sl of stageLabels) {
          const show = !sl.festival || festivalOn;
          proj.copy(sl.at).project(camera);
          const lx = (proj.x * 0.5 + 0.5) * w;
          const ly = (-proj.y * 0.5 + 0.5) * h;
          sl.el.style.transform = `translate(${lx.toFixed(1)}px, ${ly.toFixed(1)}px) translate(-50%, -100%)`;
          sl.el.style.opacity = show && proj.z < 1 ? '1' : '0';
        }
        // Most important first: bars, then food/minor venues, stages, gates and first aid, other places, cameras.
        declutterLabels([
          ...rigLabelOrder,
          ...stageLabels.map((sl) => sl.el),
          ...poiLabelOrder,
          ...crowdLayer.cameraLabels.map((c) => c.el),
        ], [document.querySelector('.qrt-crowd')]);

        // particles
        const weights = peelWeights(s);
        const wSig = weights.map((x) => x.id).join(',');
        if (wSig !== weightSig) {
          // Campaign changed: fans still on the Arena -> BAR 13 leg choose again now.
          weightSig = wSig;
          for (let k = 0; k < walkers.n; k++) {
            if (walkers.dir[k] > 0 && (walkers.route[k] === 0 || walkers.dist[k] < legALength)) walkers.route[k] = pickRoute(weights);
          }
        }
        const stoppedRoute = routes.map((rt) => rt.id !== 'bar-nord' && (isStopped(s?.venues[rt.id]) || !weights.some((x) => x.id === rt.id)));
        crowdColor.set(sev.people);
        peelColor.set(sev.peel);
        for (let i = 0; i < AMBIENT; i++) {
          if (i >= pingCount) {
            size[i] = 0;
            continue;
          }
          const x = pingCur[i * 2];
          const z = pingCur[i * 2 + 1];
          pos[i * 3] = x;
          pos[i * 3 + 1] = H(x, z) + 1.3;
          pos[i * 3 + 2] = z;
          col[i * 3] = crowdColor.r;
          col[i * 3 + 1] = crowdColor.g;
          col[i * 3 + 2] = crowdColor.b;
          size[i] = 1.9;
        }
        const feedNow = crowdRef.current;
        stepWalkers(walkers, reduced ? 0 : walkSec * simRate(s), {
          routes,
          legALength,
          stoppedRoute,
          pickRoute: () => pickRoute(weights),
          slowAt: (x, z) => crowdSpeedShare(densityAt(feedNow, x, z)),
          rand: Math.random,
        }, respawned);
        for (let k = 0; k < walkers.n; k++) {
          const i = AMBIENT + k;
          const ri = walkers.route[k];
          placeOnPath(routes[ri].line, walkers.dist[k], walkers.lateral[k], tmp);
          const x = tmp.x;
          const z = tmp.z;
          pos[i * 3] = x;
          pos[i * 3 + 1] = H(x, z) + 1.1;
          pos[i * 3 + 2] = z;
          const peeling = ri !== 0 && walkers.dist[k] > legALength * 0.85;
          const c = peeling ? peelColor : crowdColor;
          col[i * 3] = c.r;
          col[i * 3 + 1] = c.g;
          col[i * 3 + 2] = c.b;
          // A walker who just arrived and restarted at the Arena skips one frame (no streak).
          size[i] = respawned[k] ? 0 : peeling ? 2.8 : 2.1;
        }
        pGeo.attributes.position.needsUpdate = true;
        pGeo.attributes.aColor.needsUpdate = true;
        pGeo.attributes.aSize.needsUpdate = true;

        for (const a of arcs) {
          a.bead.position.copy(a.curve.getPoint(reduced ? 0.5 : (t * 0.25 + a.phase) % 1));
        }

        renderer.render(scene, camera);
      } catch (err) {
        console.error('Crowd twin render failed; switching to 2D', err);
        fail('webgl_error');
      }
    };

    const resize = () => {
      const w = Math.max(1, host.clientWidth);
      const h = Math.max(1, host.clientHeight);
      // The canvas is full-bleed under floating controls. Centre and fit the scene in the
      // uncovered safe box (.qrt-safe) with an off-centre view; labels project through
      // the same matrix, so they stay pinned to their pillars.
      const sl = safe ? Math.max(0, safe.offsetLeft) : 0;
      const st = safe ? Math.max(0, safe.offsetTop) : 0;
      const sw = safe ? Math.max(1, Math.min(w - sl, safe.offsetWidth)) : w;
      const sh = safe ? Math.max(1, Math.min(h - st, safe.offsetHeight)) : h;
      const dx = (w - sw - 2 * sl) / 2;
      const dy = (h - sh - 2 * st) / 2;
      const fit = Math.min(1.6, Math.max(1, Math.min(w / sw, h / sh)));
      const fw = w + 2 * Math.abs(dx);
      const fh = h + 2 * Math.abs(dy);
      const tanHalf = Math.tan((BASE_FOV * Math.PI) / 360) * fit;
      camera.fov = (2 * Math.atan((tanHalf * fh) / h) * 180) / Math.PI;
      camera.aspect = fw / fh;
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) camera.setViewOffset(fw, fh, dx > 0 ? 2 * dx : 0, dy > 0 ? 2 * dy : 0, w, h);
      else camera.clearViewOffset();
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      pUniforms.uScale.value = (h * dpr) / (2 * tanHalf);
    };
    resize();
    applyTheme();
    raf = requestAnimationFrame(frame);

    const ro = new ResizeObserver(resize);
    ro.observe(host);
    if (safe) ro.observe(safe);

    const onLost = (ev: Event) => {
      ev.preventDefault();
      fail('webgl_error');
    };
    renderer.domElement.addEventListener('webglcontextlost', onLost);

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      controls.removeEventListener('start', onControlStart);
      controls.dispose();
      renderer.domElement.removeEventListener('webglcontextlost', onLost);
      for (const a of arcs) a.tube.geometry.dispose();
      crowdLayer.dispose();
      for (const g of geometries) g.dispose();
      for (const m of materials) m.dispose();
      for (const tx of textures) tx.dispose();
      scene.traverse((o) => {
        if (o instanceof THREE.InstancedMesh) o.dispose();
      });
      scene.clear();
      // Release the GL context now; otherwise toggling 2D/3D piles up contexts until the browser drops one.
      renderer.forceContextLoss();
      renderer.dispose();
      renderer.domElement.remove();
      labelLayer.replaceChildren();
    };
  }, [site]);

  return (
    <div className="absolute inset-0">
      <div ref={hostRef} className="absolute inset-0" />
      <div ref={labelLayerRef} className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true" />
      <div ref={safeRef} className="qrt-safe pointer-events-none" aria-hidden="true" />
    </div>
  );
}


class SceneBoundary extends Component<{ onError: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Crowd twin crashed; switching to 2D', error, info.componentStack);
    this.props.onError();
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

/* ------------------------------------------------------------- 2D SVG twin */

// Same turn as the official poster and the attendee map: camping up, sea right.
const ROT = SITE_SVG_FRAME.rot;
const ROT_DEG = (ROT * 180) / Math.PI;
const rotPt = (x: number, z: number) => ({ x: x * Math.cos(ROT) - z * Math.sin(ROT), z: x * Math.sin(ROT) + z * Math.cos(ROT) });
const VIEW = { u0: SITE_SVG_FRAME.cu - 330, v0: SITE_SVG_FRAME.cv - 350, w: 660, h: 700 };

/** Heatmap as one image in site metres; repainted only when the layer's data changes. */
const HeatImage2D = memo(function HeatImage2D({ feed, layer, sig }: { feed: CrowdFeed; layer: CrowdLayer; sig: string }) {
  const href = useMemo(() => {
    if (layer === 'off' || typeof document === 'undefined') return '';
    const cv = document.createElement('canvas');
    return paintHeatmap(cv, feed, layer, 3) ? cv.toDataURL('image/png') : '';
    // sig carries the data change; feed identity changes every tick
  }, [sig]);
  if (!href) return null;
  return (
    <image
      href={href}
      x={feed.originX_m}
      y={feed.originZ_m}
      width={feed.cols * feed.cellM}
      height={feed.rows * feed.cellM}
      preserveAspectRatio="none"
      style={{ pointerEvents: 'none' }}
    />
  );
});

const Cameras2D = memo(function Cameras2D({ cameras, ink }: { cameras: CrowdFeed['cameras']; ink: string }) {
  return (
    <g>
      {cameras.map((c) => {
        const a = headingVec(c.headingDeg - c.fovDeg / 2);
        const b = headingVec(c.headingDeg + c.fovDeg / 2);
        const large = c.fovDeg > 180 ? 1 : 0;
        return (
          <g key={c.id}>
            <title>{`${c.label}: ${countRo(c.count, 'persoană', 'persoane')} în cadru (simulat)`}</title>
            <path
              d={`M${c.x_m} ${c.z_m} L${c.x_m + a.x * c.rangeM} ${c.z_m + a.z * c.rangeM} A${c.rangeM} ${c.rangeM} 0 ${large} 1 ${c.x_m + b.x * c.rangeM} ${c.z_m + b.z * c.rangeM} Z`}
              fill={ink}
              fillOpacity={0.1}
              stroke={ink}
              strokeOpacity={0.55}
              strokeWidth={0.8}
            />
            <rect x={c.x_m - 2.6} y={c.z_m - 2.6} width={5.2} height={5.2} rx={1} fill={ink} />
          </g>
        );
      })}
    </g>
  );
});

const Pings2D = memo(function Pings2D({ pings, fill, edge }: { pings: CrowdFeed['pings']; fill: string; edge: string }) {
  return (
    <g>
      {pings.map((p, i) => (
        <circle key={i} cx={p.x_m} cy={p.z_m} r={2.3} fill={fill} stroke={edge} strokeWidth={1} />
      ))}
    </g>
  );
});

/** Upright labels for key places and camera counts, at their turned positions. */
const Labels2D = memo(function Labels2D({ pois, cameras, festival, showCams, ink, land }: { pois: SitePoi[]; cameras: CrowdFeed['cameras']; festival: boolean; showCams: boolean; ink: string; land: string }) {
  const halo = { paintOrder: 'stroke' as const, stroke: land, strokeWidth: 3, strokeLinejoin: 'round' as const };
  return (
    <g>
      {pois.map((p) => {
        if (p.festival && !festival) return null;
        if (p.kind === 'wc' && p.festival) return null;
        const q = rotPt(p.x, p.z);
        const strong = p.kind === 'gate' || p.kind === 'medical';
        return (
          <text key={p.id} x={q.x} y={q.z} textAnchor="middle" fontFamily="var(--sans)" fontSize={strong ? 11 : 10} fontWeight={strong ? 700 : 500} fill={ink} opacity={p.kind === 'zone' ? 0.7 : 0.92} style={halo}>
            {p.mark && <tspan fontWeight={800}>{p.mark}</tspan>}
            {p.mark && p.name ? ' ' : ''}
            {p.name}
          </text>
        );
      })}
      {showCams &&
        cameras.map((c) => {
          const q = rotPt(c.x_m, c.z_m);
          return (
            <text key={c.id} x={q.x} y={q.z - 5} textAnchor="middle" fontFamily="var(--sans)" fontSize={10} fontWeight={700} fill={ink} style={{ ...halo, fontVariantNumeric: 'tabular-nums' }}>
              <title>{`${c.label}: ${countRo(c.count, 'persoană', 'persoane')} în cadru (simulat)`}</title>
              {cameraTag(c)}
            </text>
          );
        })}
    </g>
  );
});

function TwinSvg2D({ state, palette, site, crowd, layer }: { state: RadarWorldState | null; palette: TwinPalette; site: SiteModel | null; crowd: CrowdFeed; layer: CrowdLayer }) {
  const pois = useMemo(() => (site ? sitePois(site) : []), [site]);
  const heatSig = feedSig(crowd, layer);
  const [, setTick] = useState(0);
  const c = palette;
  const sev = palette;
  const { routes, legALength } = useMemo(() => buildRoutes(TARGET_IDS), []);
  const weights = peelWeights(state);
  const camp = state?.activeCampaign?.status === 'active' ? state.activeCampaign : null;
  const festivalOn = state?.mode === 'surge';

  // Same walkers as 3D: simulated time, real path distances, no catch-up after a hidden tab.
  const live = useRef({ state, crowd, weights });
  live.current = { state, crowd, weights };
  const walk = useRef<{ w: Walkers; last: number; respawned: Uint8Array; rand: () => number } | null>(null);
  if (!walk.current) {
    let seed = 0x2d0191;
    const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    walk.current = { w: createWalkers(140, routes[0].line.length, rand), last: 0, respawned: new Uint8Array(140), rand };
  }
  const pick2D = (ws: { id: string; w: number }[], rand: () => number): number => {
    if (ws.length === 0 || rand() < 0.45) return 0;
    const total = ws.reduce((sum, x) => sum + x.w, 0);
    let r = rand() * total;
    for (const x of ws) {
      r -= x.w;
      if (r <= 0) return Math.max(0, routes.findIndex((rt) => rt.id === x.id));
    }
    return Math.max(0, routes.findIndex((rt) => rt.id === ws[ws.length - 1].id));
  };
  const weightSig = useRef('');
  useEffect(() => {
    if (prefersReducedMotion()) return;
    const W = walk.current!;
    W.last = performance.now();
    // ~12 fps while visible; a hidden projector tab neither re-renders nor accumulates time.
    const id = window.setInterval(() => {
      const now = performance.now();
      const gap = now - W.last;
      W.last = now;
      if (document.hidden) return;
      const { state: st, crowd: feed, weights: ws } = live.current;
      const sig = ws.map((x) => x.id).join(',');
      if (sig !== weightSig.current) {
        weightSig.current = sig;
        for (let k = 0; k < W.w.n; k++) {
          if (W.w.dir[k] > 0 && (W.w.route[k] === 0 || W.w.dist[k] < legALength)) W.w.route[k] = pick2D(ws, W.rand);
        }
      }
      const stoppedRoute = routes.map((rt) => rt.id !== 'bar-nord' && (isStopped(st?.venues[rt.id]) || !ws.some((x) => x.id === rt.id)));
      stepWalkers(W.w, frameSeconds(gap) * simRate(st), {
        routes,
        legALength,
        stoppedRoute,
        pickRoute: () => pick2D(ws, W.rand),
        slowAt: (x, z) => crowdSpeedShare(densityAt(feed, x, z)),
        rand: W.rand,
      }, W.respawned);
      setTick((n) => n + 1);
    }, 85);
    return () => window.clearInterval(id);
    // routes/legALength are memoised once; pick2D reads only its arguments and routes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const dots: { x: number; z: number; peel: boolean }[] = [];
  const tmp = { x: 0, z: 0 };
  const W = walk.current;
  for (let k = 0; k < W.w.n; k++) {
    if (W.respawned[k]) continue;
    const ri = W.w.route[k];
    placeOnPath(routes[ri].line, W.w.dist[k], W.w.lateral[k], tmp);
    dots.push({ x: tmp.x, z: tmp.z, peel: ri !== 0 && W.w.dist[k] > legALength * 0.85 });
  }

  const rallies = Object.values(state?.squads ?? {}).filter((q) => q.activeRally);

  return (
    <svg
      viewBox={`${VIEW.u0} ${VIEW.v0} ${VIEW.w} ${VIEW.h}`}
      preserveAspectRatio="xMidYMid meet"
      className="absolute inset-0 h-full w-full"
      role="img"
      aria-label="Harta 2D Nibiru: cozi la baruri și fluxul de fani"
    >
      <rect x={VIEW.u0 - 2000} y={VIEW.v0 - 2000} width={VIEW.w + 4000} height={VIEW.h + 4000} fill="var(--map-land)" />
      <g transform={`rotate(${ROT_DEG})`}>
        {site && <SiteBackdrop2D site={site} festival={festivalOn} />}
        <HeatImage2D feed={crowd} layer={layer} sig={heatSig} />
        {layer !== 'phone' && layer !== 'off' && <Cameras2D cameras={crowd.cameras} ink={c.edge} />}
        <Pings2D pings={crowd.pings} fill={c.people} edge={c.peopleEdge} />
        {dots.map((d, i) => (
          <circle key={i} cx={d.x} cy={d.z} r={d.peel ? 3.2 : 2.5} fill={d.peel ? c.peel : c.people} stroke={c.peopleEdge} strokeWidth={1} />
        ))}
        {NIBIRU_VENUES.map((v) => {
          if (v.kind === 'stage') return null;
          const vs = state?.venues[v.id];
          const stopped = isStopped(vs);
          const key = stopped || !vs ? 'paused' : vs.severity === 'jam' ? 'jam' : vs?.severity === 'build' ? 'build' : 'clear';
          const warn = !!vs && !stopped && vs.waitVelocityPerMin > 0.4;
          const alloc = camp?.allocations.find((a) => a.venueId === v.id);
          const haloR = 22;
          return (
            <g key={v.id}>
              {warn && <circle cx={v.x_m} cy={v.z_m} r={haloR} fill="none" stroke={c.halo} strokeWidth={1.6} opacity={0.8} />}
              {alloc && !stopped && <circle cx={v.x_m} cy={v.z_m} r={18} fill="none" stroke={c.peel} strokeWidth={1.8} />}
              <rect
                x={v.x_m - 7}
                y={v.z_m - 7}
                width={14}
                height={14}
                rx={4}
                fill={sev[key]}
                stroke={c.edge}
                strokeOpacity={0.22}
                strokeDasharray={stopped ? '3 2' : undefined}
              />
            </g>
          );
        })}
        {rallies.map((q) => {
          const r = q.activeRally;
          const target = r ? VENUE_BY_ID[r.targetVenueId] : undefined;
          if (!r || !target) return null;
          const from = VENUE_BY_ID[q.members[0]?.lastZoneId ?? ''] ?? VENUE_BY_ID['nibiru-arena'];
          const mx = (from.x_m + target.x_m) / 2 + 40;
          const mz = (from.z_m + target.z_m) / 2 - 40;
          return <path key={q.squadId} d={`M${from.x_m} ${from.z_m} Q ${mx} ${mz} ${target.x_m} ${target.z_m}`} fill="none" stroke={c.rally} strokeWidth={2.5} strokeDasharray="0.1 7" strokeLinecap="round" />;
        })}
      </g>

      <Labels2D pois={pois} cameras={crowd.cameras} festival={festivalOn} showCams={layer !== 'phone' && layer !== 'off'} ink={c.edge} land="var(--map-land)" />
      {/* upright labels at the turned positions */}
      {NIBIRU_VENUES.map((v) => {
        const p = rotPt(v.x_m, v.z_m);
        if (v.kind === 'stage') {
          return (
            <text key={v.id} x={p.x} y={p.z + 30} textAnchor="middle" fill={c.edge} fontFamily="var(--display)" fontSize={12} fontWeight={700} letterSpacing={-0.2} opacity={0.8}>
              {v.shortName}
            </text>
          );
        }
        const vs = state?.venues[v.id];
        const stopped = isStopped(vs);
        const key = stopped || !vs ? 'paused' : vs.severity === 'jam' ? 'jam' : vs?.severity === 'build' ? 'build' : 'clear';
        const alloc = camp?.allocations.find((a) => a.venueId === v.id);
        return (
          <text key={v.id} x={p.x} y={p.z - 12} textAnchor="middle" fontFamily="var(--sans)" fontSize={v.kind === 'bar' ? 13 : 11} fontWeight={600} fill={c.edge} style={{ paintOrder: 'stroke', stroke: 'var(--map-land)', strokeWidth: 3, strokeLinejoin: 'round', fontVariantNumeric: 'tabular-nums' }}>
            <tspan fill={stopped ? c.crowd : sev[key]}>{stopped ? '✕' : severityGlyph(vs?.severity)}</tspan>
            <tspan dx={5}>{v.shortName}</tspan>
            <tspan dx={6} fontWeight={700}>{waitText(vs)}</tspan>
            {alloc && (
              <tspan dx={8} fontSize={11} fontWeight={500} fill={c.crowd}>
                {stopped ? 'oprit' : `țintă ${alloc.claimed + alloc.redeemed}/${alloc.cap}`}
              </tspan>
            )}
          </text>
        );
      })}
      {festivalOn && site && (() => {
        const p = rotPt(site.festival.mainStage.c[0], site.festival.mainStage.c[1]);
        return (
          <text x={p.x} y={p.z + 40} textAnchor="middle" fill={c.edge} fontFamily="var(--display)" fontSize={12} fontWeight={700} letterSpacing={-0.2} opacity={0.8}>
            Main Stage · Beach, Please!
          </text>
        );
      })()}
    </svg>
  );
}

/* ---------------------------------------------------------------- public */

interface TwinProps {
  state: RadarWorldState | null;
  theme: 'night' | 'paper';
  view: TwinView;
  preset: number;
  onPresetChange?: (n: number) => void;
  onFallback: (reason: TwinFallbackReason) => void;
  fallbackReason?: TwinFallbackReason | null;
}

const LABEL_CSS = `
.qrt-safe{position:absolute;top:var(--twin-safe-top,0px);right:var(--twin-safe-right,0px);bottom:var(--twin-safe-bottom,0px);left:var(--twin-safe-left,0px)}
.qrt-label{position:absolute;left:0;top:0;white-space:nowrap;padding:5px 11px 6px;border-radius:var(--r-sm);
  background:var(--raised);
  box-shadow:inset 0 0 0 1px var(--rule),var(--lift);
  font:600 14px/1.2 var(--sans);color:var(--ink);will-change:transform;transition:opacity 200ms ease}
.qrt-label-bar{font-size:15px;border-radius:var(--r-md);padding:6px 12px 7px}
.qrt-row{display:flex;align-items:center;gap:6px}
.qrt-glyph{font-size:12px}
.qrt-name{font-weight:600;letter-spacing:-0.012em}
.qrt-wait{font-family:var(--num);font-variant-numeric:tabular-nums;font-weight:700;letter-spacing:-0.01em}
.qrt-sub{font:500 12px/1.2 var(--sans);font-variant-numeric:tabular-nums;color:var(--muted);margin-top:2px}
.qrt-stage{background:var(--raised);box-shadow:inset 0 0 0 1px var(--rule);padding:3px 8px 4px;border-radius:var(--r-xs);
  font:700 13px/1.2 var(--display);letter-spacing:-0.01em;color:var(--body)}
.qrt-hide{opacity:0!important}
.qrt-label-minor{font-size:13px;opacity:.94}
.qrt-hud{pointer-events:none;z-index:10}
.qrt-hud-top{position:absolute;left:0;top:10px;display:flex;flex-wrap:wrap;align-items:center;gap:8px;max-width:100%}
.qrt-chip{display:inline-flex;align-items:center;height:30px;padding:0 13px;border-radius:var(--r-pill);font-size:12.5px;white-space:nowrap}
.qrt-chip-warn{color:var(--build);font-weight:600}
.qrt-hud-bottom{position:absolute;left:0;right:0;bottom:0;height:40px;display:flex;align-items:center;gap:8px;min-width:0}
.qrt-presets{pointer-events:auto;flex:none;padding:4px;border-radius:var(--r-pill)}
.qrt-presets .seg{background:transparent;padding:0}
.qrt-hud .qrt-presets .seg>button{font:600 13px/1 var(--sans);height:32px;padding:0 13px;font-variant-numeric:tabular-nums}
.qrt-legend{min-width:0;height:40px;display:flex;align-items:center;padding:0 16px;border-radius:var(--r-pill);
  font-size:12.5px;font-weight:500;color:var(--body);white-space:nowrap}
.qrt-legend-t{overflow:hidden;text-overflow:ellipsis;min-width:0}
.qrt-attrib{position:absolute;right:0;top:14px;max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  font:500 12px/1.2 var(--sans);color:var(--body);text-align:right;pointer-events:auto;
  background:var(--raised);padding:2px 6px;border-radius:var(--r-xs)}
.qrt-poi{position:absolute;left:0;top:0;white-space:nowrap;display:flex;align-items:center;gap:4px;padding:2px 7px 3px;border-radius:var(--r-xs);
  background:var(--raised);box-shadow:inset 0 0 0 1px var(--rule);font:500 12px/1.2 var(--sans);color:var(--body);will-change:transform;transition:opacity 200ms ease}
.qrt-poi-mark{font-weight:800;color:var(--ink)}
.qrt-poi-gate,.qrt-poi-medical{font-weight:700;color:var(--ink);box-shadow:inset 0 0 0 1.5px var(--ink)}
.qrt-poi-zone,.qrt-poi-landmark{box-shadow:none;font-weight:600;color:var(--body)}
.qrt-poi-wc{padding:1px 5px;font-size:12px}
.qrt-cam{position:absolute;left:0;top:0;white-space:nowrap;padding:2px 6px;border-radius:var(--r-xs);background:var(--ink);color:var(--bg);
  font:700 12px/1.2 var(--sans);font-variant-numeric:tabular-nums;will-change:transform;transition:opacity 200ms ease}
.qrt-crowd{pointer-events:auto;position:absolute;right:0;bottom:100px;width:min(300px,46%);padding:10px 12px;border-radius:var(--r-md);display:grid;gap:8px;color:var(--body)}
.qrt-crowd-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.qrt-crowd-title{font:700 13px/1.2 var(--sans);color:var(--ink)}
.qrt-crowd-toggle{display:inline-flex;align-items:center;gap:6px;min-height:28px;padding:0 4px;margin:-2px -4px;border:0;border-radius:var(--r-xs);background:transparent;color:var(--muted);cursor:pointer}
.qrt-crowd-body{display:grid;gap:8px}
.qrt-crowd-body[hidden]{display:none}
.qrt-crowd.is-folded{width:auto}
.qrt-sim{font:700 12px/1 var(--sans);padding:3px 6px;border-radius:var(--r-xs);box-shadow:inset 0 0 0 1px var(--rule-strong);color:var(--body)}
.qrt-hud .qrt-crowd-seg{background:var(--fill);padding:2px;border-radius:var(--r-sm)}
.qrt-hud .qrt-crowd-seg>button{font:600 12.5px/1 var(--sans);height:30px;padding:0 10px}
.qrt-ramp{display:grid;gap:3px}
.qrt-ramp-bar{height:10px;border-radius:3px;box-shadow:inset 0 0 0 1px var(--rule)}
.qrt-ramp-ticks{position:relative;height:13px;font:600 12px/1 var(--sans);font-variant-numeric:tabular-nums;color:var(--body)}
.qrt-ramp-ticks span{position:absolute;top:0;transform:translateX(-50%)}
.qrt-ramp-ticks span:first-child{transform:none}
.qrt-ramp-ticks span:last-child{transform:translateX(-100%);color:var(--muted)}
.qrt-ramp-bands{display:grid;grid-template-columns:minmax(max-content,1fr) minmax(max-content,1fr) 2fr minmax(max-content,1fr);column-gap:6px;font:500 12px/1.2 var(--sans);color:var(--muted)}
.qrt-ramp-bands span:last-child{text-align:right}
.qrt-crowd-stats{font:500 12px/1.35 var(--sans);font-variant-numeric:tabular-nums;color:var(--body)}
/* Laptop-height screens: the card was covering a third of the map. People and pings are
   also in the timeline bar, so keep only the switch and the scale. */
@media (max-height:820px){
  .qrt-crowd{gap:6px;padding:8px 10px}
  .qrt-crowd-stats,.qrt-ramp-bands{display:none}
}
.qrt-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--ink);box-shadow:0 0 0 1.5px var(--bg),0 0 0 2.5px var(--rule-strong);vertical-align:0}
.qrt-loading{position:absolute;inset:0;display:grid;place-items:center;font:600 13px/1 var(--sans);color:var(--muted)}
@media (prefers-reduced-transparency:reduce),(prefers-contrast:more){
  .qrt-label{background:var(--raised);}
}
`;

const FALLBACK_TEXT: Record<Exclude<TwinFallbackReason, 'manual'>, string> = {
  low_fps: 'sub 20 fps',
  webgl_error: 'WebGL indisponibil',
  map_error: 'harta 3D nu s-a încărcat',
};

const LAYER_KEY = 'qr.ops.twin.crowdLayer';

function readLayer(): CrowdLayer {
  try {
    const v = window.localStorage.getItem(LAYER_KEY);
    if (v === 'fused' || v === 'phone' || v === 'camera' || v === 'off') return v;
  } catch {
    /* storage blocked: default */
  }
  return 'fused';
}

const LAYER_NOTE: Record<CrowdLayer, string> = {
  fused: 'telefoane + camere',
  phone: 'doar ping-uri de la telefoane',
  camera: 'doar zonele văzute de camere',
  off: 'hartă de densitate oprită',
};

/** Density layer switch, legend in people/m² and the feed totals. Always marked simulated. */
function CrowdPanel({ feed, layer, onLayer }: { feed: CrowdFeed; layer: CrowdLayer; onLayer: (l: CrowdLayer) => void }) {
  const peak = peakDensity(feed);
  const band = [...DENSITY_BANDS].reverse().find((b) => peak >= b.at) ?? DENSITY_BANDS[0];
  const [open, setOpen] = useState(false);
  return (
    <div className={`qrt-crowd surface-sheet ${open ? '' : 'is-folded'}`}>
      <div className="qrt-crowd-head">
        <button
          type="button"
          className="qrt-crowd-toggle"
          aria-expanded={open}
          aria-controls="qrt-crowd-body"
          onClick={() => setOpen((o) => !o)}
        >
          <span aria-hidden="true">{open ? '▾' : '▸'}</span> <span className="qrt-crowd-title">Densitate mulțime</span>
        </button>
        <span className="qrt-sim">date simulate</span>
      </div>
      <div id="qrt-crowd-body" className="qrt-crowd-body" hidden={!open}>
      <div className="seg qrt-crowd-seg" role="group" aria-label="Strat hartă densitate">
        {CROWD_LAYERS.map((l) => (
          <button key={l.id} type="button" aria-pressed={layer === l.id} onClick={() => onLayer(l.id)}>
            {l.label}
          </button>
        ))}
      </div>
      {layer !== 'off' && (
        <div className="qrt-ramp" aria-hidden="true">
          <div className="qrt-ramp-bar" style={{ background: RAMP_CSS }} />
          <div className="qrt-ramp-ticks">
            {[0, 1, 2, 4].map((v) => (
              <span key={v} style={{ left: `${(v / DENSITY_MAX) * 100}%` }}>
                {v}
              </span>
            ))}
            <span style={{ left: '100%' }}>pers/m²</span>
          </div>
          <div className="qrt-ramp-bands">
            <span>liber</span>
            <span>aglomerat</span>
            <span>dens</span>
            <span>periculos</span>
          </div>
        </div>
      )}
      <div className="qrt-crowd-stats">
        ≈ {feed.peopleTotal.toLocaleString('ro-RO')} pers. · vârf {fmtDensity(peak)} pers/m² ({band.label}) · {feed.cameras.length} camere ·{' '}
        {feed.phonePingsPerMin.toLocaleString('ro-RO')} ping-uri/min · {LAYER_NOTE[layer]}
      </div>
      </div>
    </div>
  );
}

export function NibiruCrowdTwin3D({ state, theme, view, preset, onPresetChange, onFallback, fallbackReason }: TwinProps) {
  const palette = useTwinPalette(theme);
  const [layer, setLayerState] = useState<CrowdLayer>(readLayer);
  const setLayer = (l: CrowdLayer) => {
    setLayerState(l);
    try {
      window.localStorage.setItem(LAYER_KEY, l);
    } catch {
      /* not remembered */
    }
  };
  const lastServerFeed = useRef<CrowdFeed | null>(null);
  const crowd = useMemo(() => {
    const r = crowdFeedFor(state, lastServerFeed.current);
    if (r.fromServer) lastServerFeed.current = r.feed;
    return r.feed;
  }, [state]);
  const [site, setSite] = useState<SiteModel | null>(() => getLoadedSiteModel());
  const fallbackRef = useRef(onFallback);
  fallbackRef.current = onFallback;
  useEffect(() => {
    if (site) return;
    let live = true;
    loadSiteModel()
      .then((m) => live && setSite(m))
      .catch((err) => {
        console.error('Site model failed to load', err);
        if (live) fallbackRef.current('map_error');
      });
    return () => {
      live = false;
    };
  }, [site]);

  return (
    <div
      className="relative h-full w-full overflow-hidden"
      style={{
        background:
          'var(--bg)',
      }}
    >
      <style>{LABEL_CSS}</style>
      {view === '3d' ? (
        site ? (
          <SceneBoundary onError={() => onFallback('webgl_error')}>
            <TwinScene3D site={site} state={state} theme={theme} palette={palette} preset={preset} crowd={crowd} layer={layer} onFallback={onFallback} />
          </SceneBoundary>
        ) : (
          <div className="qrt-safe">
            <div className="qrt-loading">Se încarcă harta 3D Nibiru…</div>
          </div>
        )
      ) : (
        <div className="qrt-safe">
          <TwinSvg2D state={state} palette={palette} site={site} crowd={crowd} layer={layer} />
        </div>
      )}

      <div className="qrt-safe qrt-hud">
        <div className="qrt-hud-top">
          <span className="qrt-chip surface-sheet kicker">Crowd twin · {view === '3d' ? '3D · Nibiru Costinești' : '2D'}</span>
          {view === '2d' && fallbackReason && fallbackReason !== 'manual' && (
            <span className="qrt-chip qrt-chip-warn surface-sheet">▲ {FALLBACK_TEXT[fallbackReason]} · trecut automat pe 2D</span>
          )}
        </div>
        <CrowdPanel feed={crowd} layer={layer} onLayer={setLayer} />
        <div className="qrt-attrib" title={ATTRIBUTION}>
          {ATTRIBUTION}
        </div>

        <div className="qrt-hud-bottom">
          {view === '3d' && (
            <div className="qrt-presets map-chip">
              <div className="seg">
                {PRESET_LABELS.map((label, i) => (
                  <button key={label} type="button" aria-pressed={preset === i} onClick={() => onPresetChange?.(i)}>
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}
          <span className="qrt-legend surface-sheet">
            <span className="qrt-legend-t">
              <span style={{ color: 'var(--clear)' }}>●</span> liber · <span style={{ color: 'var(--build)' }}>▲</span> se umple ·{' '}
              <span style={{ color: 'var(--jam)' }}>◆</span> blocat · ✕ oprit · inel roșu = crește repede · inel verde = țintă ·{' '}
              <span className="qrt-dot" /> persoană (ping telefon) · ⇥ poartă · + prim ajutor
            </span>
          </span>
        </div>
      </div>
    </div>
  );
}

export default NibiruCrowdTwin3D;
