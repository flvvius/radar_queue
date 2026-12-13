import { Component, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ErrorInfo, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, ChevronUp, ListTree, Maximize, Minus, Plus } from 'lucide-react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { QueueSeverity, RadarWorldState, VenueLiveState, VenueNode } from '@/engine/types';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import { SITE_SVG_FRAME, SITE_VENUE_GEO } from '@/engine/site-geo.generated';
import { loadSiteModel, getLoadedSiteModel, type SiteModel } from '@/lib/site-model';
import { SiteBackdrop2D } from '@/components/SiteBackdrop2D';
import { applySceneTheme, buildSiteScene, type HeightFn } from './twin/site-scene';
import type { CrowdFeed } from '@/engine/types';
import {
  CROWD_LAYERS,
  cameraTag,
  cameraTitle,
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
import { createCrowdLayer3D, declutterLabels, moveLabel, placeLabels, type AnchoredLabel } from './twin/crowd-layer-3d';
import { sitePois, type SitePoi } from './twin/site-pois';
import { crowdSpeedShare, densityAt, frameSeconds, simRate } from './twin/walkers';
import { ParticleField } from './twin/particles';
import { createWalkways } from '@/engine/site-walkways';
import { MAX_ZOOM, MIN_ZOOM, ZOOM_STEP, fitCam, panBy, viewBoxFor, wheelFactor, zoomAt, type Cam2D } from './twin/camera-2d';
import './twin/map-controls.css';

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
  /** Moving dots, owned by the parent so 2D and 3D share them */
  field: ParticleField;
  onFallback: (reason: TwinFallbackReason) => void;
  /** An opaque panel covers the map (full-screen side panel on wide screens): stop rendering. */
  covered?: boolean;
}

/** Same breakpoint as ops-panel-wide.css: below it the wide panel does not cover the map. */
const WIDE_PANEL_QUERY = '(min-width: 901px)';

function TwinScene3D({ site, state, theme, palette, preset, crowd, layer, field, onFallback, covered = false }: SceneProps) {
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
  const fieldRef = useRef(field);
  fieldRef.current = field;
  const coveredRef = useRef(covered);
  coveredRef.current = covered;
  const kickRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!covered) kickRef.current?.();
  }, [covered]);

  useEffect(() => {
    const host = hostRef.current;
    const labelLayer = labelLayerRef.current;
    const safe = safeRef.current;
    if (!host || !labelLayer) return;

    let failed = false;
    let disposed = false;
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
      // The ortho photo loads async: if it lands after cleanup, free it at once.
      built = buildSiteScene(site, { geo, mat, tex: (t) => (disposed ? t.dispose() : textures.push(t)) }, { shadows });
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

    /* ---------- people dots: still pings from the feed + moving flows (ParticleField) */
    // [0, STILL): people standing (lines, audiences, ambient); [STILL, N): people walking a walkway.
    const STILL = 600;
    const N = STILL + 600;
    const pingCur = new Float32Array(STILL * 2);
    let pingCount = 0;
    const pos = new Float32Array(N * 3);
    const col = new Float32Array(N * 3);
    const size = new Float32Array(N);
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

    // Standing people: each feed is a fresh sample, so these snap to it (they barely move).
    const setPings = (feed: CrowdFeed) => {
      let n = 0;
      for (const p of feed.pings) {
        if (n >= STILL) break;
        if (p.r !== undefined) continue;
        pingCur[n * 2] = p.x_m;
        pingCur[n * 2 + 1] = p.z_m;
        n++;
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

    // Labels: positions are written only when they change; the overlap check reads layout,
    // so it runs at the start of a frame (layout still clean from the last paint), throttled.
    let labelsDirty = true;
    let lastDeclutter = 0;
    const wideMql = typeof window.matchMedia === 'function' ? window.matchMedia(WIDE_PANEL_QUERY) : null;
    const isPaused = () => document.hidden || (coveredRef.current && (wideMql?.matches ?? true));
    let particlesDirty = true;
    let lastList: unknown = null;
    let lastPeople = '';

    const frame = (now: number) => {
      raf = 0;
      if (disposed || failed) return;
      // Hidden tab or a full-screen panel over the map: stop until kick() restarts the loop.
      if (isPaused()) return;
      raf = requestAnimationFrame(frame);
      try {
        if ((labelsDirty && now - lastDeclutter > 120) || now - lastDeclutter > 1000) {
          labelsDirty = false;
          lastDeclutter = now;
          // Most important first: bars, then food/minor venues, stages, gates and first aid, other places, cameras.
          declutterLabels([
            ...rigLabelOrder,
            ...stageLabels.map((sl) => sl.el),
            ...poiLabelOrder,
            ...crowdLayer.cameraLabels.map((c) => c.el),
          ], [
            document.querySelector('.qrt-crowd'),
            document.querySelector('.qrt-legend-panel:not([hidden])'),
            document.querySelector('.qrt-legend-btn'),
            ...document.querySelectorAll('.qrt-hud-top > *, .qrt-attrib, .qrt-presets, .ops-ribbon-item, .ops-preview-badge'),
          ]);
        }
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
          if (moveLabel(r.label, `translate(${lx.toFixed(1)}px, ${ly.toFixed(1)}px) translate(-50%, -100%)`, visible ? '1' : '0')) labelsDirty = true;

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
            labelsDirty = true;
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
          if (crowdRef.current !== appliedCrowd) {
            setPings(crowdRef.current);
            particlesDirty = true;
          }
          appliedCrowd = crowdRef.current;
          appliedLayer = layerRef.current;
          crowdLayer.update(appliedCrowd, appliedLayer);
          labelsDirty = true;
        }
        if (placeLabels(crowdLayer.cameraLabels, camera, w, h, tmpV)) labelsDirty = true;
        for (const p of pois) p.visible = !p.poi.festival || festivalOn;
        if (placeLabels(pois, camera, w, h, tmpV)) labelsDirty = true;

        for (const sl of stageLabels) {
          const show = !sl.festival || festivalOn;
          proj.copy(sl.at).project(camera);
          const lx = (proj.x * 0.5 + 0.5) * w;
          const ly = (-proj.y * 0.5 + 0.5) * h;
          if (moveLabel(sl.el, `translate(${lx.toFixed(1)}px, ${ly.toFixed(1)}px) translate(-50%, -100%)`, show && proj.z < 1 ? '1' : '0')) labelsDirty = true;
        }

        // particles: refill and re-upload only when the feed, the walkers or the colours changed
        const fld = fieldRef.current;
        const feedNow = crowdRef.current;
        fld.sync(feedNow);
        const stepSec = reduced ? 0 : walkSec * simRate(s);
        fld.step(stepSec, (x, z) => crowdSpeedShare(densityAt(feedNow, x, z)));
        const people = `${sev.people}|${sev.peel}`;
        if (stepSec > 0 || fld.list !== lastList || people !== lastPeople) particlesDirty = true;
        lastList = fld.list;
        lastPeople = people;
        if (particlesDirty) {
          particlesDirty = false;
          crowdColor.set(sev.people);
          peelColor.set(sev.peel);
          for (let i = 0; i < STILL; i++) {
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
          // Moving people: one dot per simulated walker, gliding in sim time between server feeds.
          for (let k = 0; k < N - STILL; k++) {
            const i = STILL + k;
            const p = fld.list[k];
            if (!p || !p.on) {
              size[i] = 0;
              continue;
            }
            pos[i * 3] = p.x;
            pos[i * 3 + 1] = H(p.x, p.z) + 1.1;
            pos[i * 3 + 2] = p.z;
            const c = p.green ? peelColor : crowdColor;
            col[i * 3] = c.r;
            col[i * 3 + 1] = c.g;
            col[i * 3 + 2] = c.b;
            size[i] = p.green ? 2.8 : 2.1;
          }
          pGeo.attributes.position.needsUpdate = true;
          pGeo.attributes.aColor.needsUpdate = true;
          pGeo.attributes.aSize.needsUpdate = true;
        }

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
    const kick = () => {
      if (raf || disposed || failed || isPaused()) return;
      raf = requestAnimationFrame(frame);
    };
    kickRef.current = kick;
    document.addEventListener('visibilitychange', kick);
    wideMql?.addEventListener?.('change', kick);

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
      kickRef.current = null;
      document.removeEventListener('visibilitychange', kick);
      wideMql?.removeEventListener?.('change', kick);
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

/**
 * Heatmap as one image in site metres; repainted only when the layer's data changes.
 * Encoded off the render path (canvas.toBlob, async) into an object URL, not a sync data URL.
 */
const HeatImage2D = memo(function HeatImage2D({ feed, layer, sig }: { feed: CrowdFeed; layer: CrowdLayer; sig: string }) {
  const [href, setHref] = useState('');
  const feedRef = useRef(feed);
  feedRef.current = feed;
  useEffect(() => {
    if (layer === 'off' || typeof document === 'undefined') {
      setHref('');
      return;
    }
    let live = true;
    let url = '';
    const cv = document.createElement('canvas');
    if (!paintHeatmap(cv, feedRef.current, layer, 3)) return;
    const done = (blob: Blob | null) => {
      if (!live || !blob) return;
      url = URL.createObjectURL(blob);
      setHref(url);
    };
    if (typeof cv.toBlob === 'function') cv.toBlob(done, 'image/png');
    else setHref(cv.toDataURL('image/png'));
    return () => {
      live = false;
      // The next image replaces this one in the same commit; free it after that paint.
      if (url) window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    // sig carries the data change; feed identity changes every tick
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, layer]);
  if (!href || layer === 'off') return null;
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
            <title>{cameraTitle(c)}</title>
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

const Pings2D = memo(function Pings2D({ pings, fill, edge, mk }: { pings: CrowdFeed['pings']; fill: string; edge: string; mk: number }) {
  return (
    <g>
      {pings.map((p, i) => (
        <circle key={i} cx={p.x_m} cy={p.z_m} r={2.3 * mk} fill={fill} stroke={edge} strokeWidth={mk} />
      ))}
    </g>
  );
});

/** Upright labels for key places and camera counts, at their turned positions. */
const Labels2D = memo(function Labels2D({ pois, cameras, festival, showCams, ink, land, ls }: { pois: SitePoi[]; cameras: CrowdFeed['cameras']; festival: boolean; showCams: boolean; ink: string; land: string; ls: number }) {
  // ls: label scale, 1 / zoom, so place names keep their screen size while the site zooms.
  const halo = { paintOrder: 'stroke' as const, stroke: land, strokeWidth: 3 * ls, strokeLinejoin: 'round' as const };
  // Declutter like the 3D view: gates and first aid first, then the other places, then cameras;
  // a label whose rough box overlaps one already placed is skipped (boxes scale with ls, like the text).
  const taken: { x0: number; x1: number; y0: number; y1: number }[] = [];
  const place = (x: number, y: number, text: string, size: number) => {
    const w = text.length * size * 0.56 + 4 * ls;
    const box = { x0: x - w / 2, x1: x + w / 2, y0: y - size, y1: y + size * 0.3 };
    if (taken.some((o) => box.x0 < o.x1 && box.x1 > o.x0 && box.y0 < o.y1 && box.y1 > o.y0)) return false;
    taken.push(box);
    return true;
  };
  const strongOf = (p: SitePoi) => p.kind === 'gate' || p.kind === 'medical';
  const ordered = [...pois].sort((a, b) => Number(strongOf(b)) - Number(strongOf(a)));
  return (
    <g>
      {ordered.map((p) => {
        if (p.festival && !festival) return null;
        if (p.kind === 'wc' && p.festival) return null;
        const q = rotPt(p.x, p.z);
        const strong = strongOf(p);
        const text = `${p.mark ?? ''}${p.mark && p.name ? ' ' : ''}${p.name ?? ''}`;
        if (!place(q.x, q.z, text, (strong ? 11 : 10) * ls)) return null;
        return (
          <text key={p.id} x={q.x} y={q.z} textAnchor="middle" fontFamily="var(--sans)" fontSize={(strong ? 11 : 10) * ls} fontWeight={strong ? 700 : 500} fill={ink} opacity={p.kind === 'zone' ? 0.7 : 0.92} style={halo}>
            {p.mark && <tspan fontWeight={800}>{p.mark}</tspan>}
            {p.mark && p.name ? ' ' : ''}
            {p.name}
          </text>
        );
      })}
      {showCams &&
        cameras.map((c) => {
          const q = rotPt(c.x_m, c.z_m);
          if (!place(q.x, q.z - 5 * ls, cameraTag(c), 10 * ls)) return null;
          return (
            <text key={c.id} x={q.x} y={q.z - 5 * ls} textAnchor="middle" fontFamily="var(--sans)" fontSize={10 * ls} fontWeight={700} fill={ink} style={{ ...halo, fontVariantNumeric: 'tabular-nums' }}>
              <title>{cameraTitle(c)}</title>
              {cameraTag(c)}
            </text>
          );
        })}
    </g>
  );
});

interface Svg2DProps {
  state: RadarWorldState | null;
  palette: TwinPalette;
  site: SiteModel | null;
  crowd: CrowdFeed;
  layer: CrowdLayer;
  /** Moving dots, owned by the parent so 2D and 3D share them */
  field: ParticleField;
  /** Pan/zoom camera (#28), owned by the parent so live data and view switches keep it. */
  cam: Cam2D;
  onCam: (c: Cam2D) => void;
}

const PAN_STEP_PX = 80;

function TwinSvg2D({ state, palette, site, crowd, layer, field, cam, onCam }: Svg2DProps) {
  const pois = useMemo(() => (site ? sitePois(site) : []), [site]);

  /* ---- camera: drag, wheel/trackpad, pinch, double-click and keys; all on this box only */
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const camRef = useRef(cam);
  camRef.current = cam;
  const onCamRef = useRef(onCam);
  onCamRef.current = onCam;
  const sizeRef = useRef(box);
  sizeRef.current = box;
  // Drag, wheel and pinch fire many events per frame: keep the newest camera in a ref and
  // hand it to the parent once per animation frame, so React renders at most at frame rate.
  const camRaf = useRef(0);
  const apply = (next: Cam2D) => {
    camRef.current = next;
    if (camRaf.current) return;
    camRaf.current = requestAnimationFrame(() => {
      camRaf.current = 0;
      onCamRef.current(camRef.current);
    });
  };
  useEffect(() => () => cancelAnimationFrame(camRaf.current), []);
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const measure = () => setBox((b) => (b.w === el.clientWidth && b.h === el.clientHeight ? b : { w: el.clientWidth, h: el.clientHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    // Wheel needs a non-passive listener to keep the page from scrolling.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const { w, h } = { w: r.width, h: r.height };
      if (!e.ctrlKey && e.deltaMode === 0 && Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        apply(panBy(VIEW, camRef.current, -e.deltaX, 0, w, h));
        return;
      }
      apply(zoomAt(VIEW, camRef.current, wheelFactor(e.deltaY, e.deltaMode), e.clientX - r.left, e.clientY - r.top, w, h));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      ro.disconnect();
      el.removeEventListener('wheel', onWheel);
    };
    // apply reads refs only
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const ptrs = useRef(new Map<number, { x: number; y: number }>());
  const [dragging, setDragging] = useState(false);
  const local = (e: { clientX: number; clientY: number }) => {
    const r = boxRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    ptrs.current.set(e.pointerId, local(e));
    setDragging(true);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const prev = ptrs.current.get(e.pointerId);
    if (!prev) return;
    const p = local(e);
    const { w, h } = sizeRef.current;
    if (ptrs.current.size === 1) {
      if (p.x !== prev.x || p.y !== prev.y) apply(panBy(VIEW, camRef.current, p.x - prev.x, p.y - prev.y, w, h));
    } else {
      // Pinch: the two first fingers; zoom around their midpoint and follow it.
      const [a, b] = [...ptrs.current.entries()].slice(0, 2).map(([id, q]) => (id === e.pointerId ? { old: q, now: p } : { old: q, now: q }));
      if (a && b) {
        const om = { x: (a.old.x + b.old.x) / 2, y: (a.old.y + b.old.y) / 2 };
        const nm = { x: (a.now.x + b.now.x) / 2, y: (a.now.y + b.now.y) / 2 };
        const od = Math.hypot(a.old.x - b.old.x, a.old.y - b.old.y);
        const nd = Math.hypot(a.now.x - b.now.x, a.now.y - b.now.y);
        const panned = panBy(VIEW, camRef.current, nm.x - om.x, nm.y - om.y, w, h);
        apply(od > 4 ? zoomAt(VIEW, panned, nd / od, nm.x, nm.y, w, h) : panned);
      }
    }
    ptrs.current.set(e.pointerId, p);
  };
  const onPointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    ptrs.current.delete(e.pointerId);
    if (ptrs.current.size === 0) setDragging(false);
  };
  const onDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const p = local(e);
    apply(zoomAt(VIEW, camRef.current, e.shiftKey ? 1 / ZOOM_STEP : ZOOM_STEP, p.x, p.y, sizeRef.current.w, sizeRef.current.h));
  };
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const { w, h } = sizeRef.current;
    const c = camRef.current;
    let next: Cam2D | null = null;
    if (e.key === 'ArrowLeft') next = panBy(VIEW, c, PAN_STEP_PX, 0, w, h);
    else if (e.key === 'ArrowRight') next = panBy(VIEW, c, -PAN_STEP_PX, 0, w, h);
    else if (e.key === 'ArrowUp') next = panBy(VIEW, c, 0, PAN_STEP_PX, w, h);
    else if (e.key === 'ArrowDown') next = panBy(VIEW, c, 0, -PAN_STEP_PX, w, h);
    else if (e.key === '+' || e.key === '=' || e.code === 'NumpadAdd') next = zoomAt(VIEW, c, ZOOM_STEP, w / 2, h / 2, w, h);
    else if (e.key === '-' || e.key === '_' || e.code === 'NumpadSubtract') next = zoomAt(VIEW, c, 1 / ZOOM_STEP, w / 2, h / 2, w, h);
    else if (e.key === '0' || e.key === 'Home') next = fitCam(VIEW);
    if (!next) return;
    e.preventDefault();
    e.stopPropagation();
    apply(next);
  };
  const vb = box.w > 0 && box.h > 0 ? viewBoxFor(VIEW, cam, box.w, box.h) : [VIEW.u0, VIEW.v0, VIEW.w, VIEW.h];
  // Labels keep their screen size; markers and dots grow gently so a close view stays readable.
  const ls = 1 / cam.k;
  const mk = 1 / Math.sqrt(cam.k);

  const heatSig = feedSig(crowd, layer);
  const [, setTick] = useState(0);
  const c = palette;
  const sev = palette;
  const camp = state?.activeCampaign?.status === 'active' ? state.activeCampaign : null;
  const festivalOn = state?.mode === 'surge';

  // Same moving dots as 3D (ParticleField in the parent): simulated time, no catch-up after a hidden tab.
  const live = useRef({ state, crowd, field });
  live.current = { state, crowd, field };
  useEffect(() => {
    if (prefersReducedMotion()) return;
    let last = performance.now();
    // ~12 fps while visible; a hidden projector tab neither re-renders nor accumulates time.
    const id = window.setInterval(() => {
      const now = performance.now();
      const gap = now - last;
      last = now;
      if (document.hidden) return;
      const { state: st, crowd: feed, field: f } = live.current;
      const sec = frameSeconds(gap) * simRate(st);
      // Paused (0×) or nothing walking: no dot moves, so skip the 600-dot re-render.
      if (!(sec > 0)) return;
      f.sync(feed);
      if (!f.list.some((p) => p.on)) return;
      f.step(sec, (x, z) => crowdSpeedShare(densityAt(feed, x, z)));
      setTick((n) => n + 1);
    }, 85);
    return () => window.clearInterval(id);
  }, []);

  field.sync(crowd);
  const stillPings = useMemo(() => crowd.pings.filter((p) => p.r === undefined), [crowd]);
  const dots = field.list.filter((p) => p.on);

  const rallies = Object.values(state?.squads ?? {}).filter((q) => q.activeRally);

  return (
    <div
      ref={boxRef}
      className={`qrt-map2d absolute inset-0 ${dragging ? 'is-dragging' : ''}`}
      tabIndex={0}
      role="group"
      aria-roledescription="hartă interactivă"
      aria-label={`Harta 2D Nibiru, zoom ${fmtZoom(cam.k)}. Trage pentru deplasare, rotița sau ciupirea pentru zoom. Tastatură: săgeți deplasează, plus și minus fac zoom, 0 încadrează tot situl.`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onLostPointerCapture={onPointerEnd}
      onDoubleClick={onDoubleClick}
      onKeyDown={onKeyDown}
    >
    <svg
      viewBox={vb.map((n) => n.toFixed(2)).join(' ')}
      preserveAspectRatio="xMidYMid meet"
      className="absolute inset-0 h-full w-full"
      role="img"
      aria-label="Harta 2D Nibiru: cozi la baruri și fluxul de fani"
    >
      <rect x={VIEW.u0 - 4000} y={VIEW.v0 - 4000} width={VIEW.w + 8000} height={VIEW.h + 8000} fill="var(--map-land)" />
      <g transform={`rotate(${ROT_DEG})`}>
        {site && <SiteBackdrop2D site={site} festival={festivalOn} />}
        <HeatImage2D feed={crowd} layer={layer} sig={heatSig} />
        {layer !== 'phone' && layer !== 'off' && <Cameras2D cameras={crowd.cameras} ink={c.edge} />}
        <Pings2D pings={stillPings} fill={c.people} edge={c.peopleEdge} mk={mk} />
        {dots.map((d) => (
          <circle key={d.key} cx={d.x} cy={d.z} r={(d.green ? 3.2 : 2.5) * mk} fill={d.green ? c.peel : c.people} stroke={c.peopleEdge} strokeWidth={mk} />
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
              {warn && <circle cx={v.x_m} cy={v.z_m} r={haloR * mk} fill="none" stroke={c.halo} strokeWidth={1.6 * mk} opacity={0.8} />}
              {alloc && !stopped && <circle cx={v.x_m} cy={v.z_m} r={18 * mk} fill="none" stroke={c.peel} strokeWidth={1.8 * mk} />}
              <rect
                x={v.x_m - 7 * mk}
                y={v.z_m - 7 * mk}
                width={14 * mk}
                height={14 * mk}
                rx={4 * mk}
                fill={sev[key]}
                stroke={c.edge}
                strokeOpacity={0.22}
                strokeWidth={mk}
                strokeDasharray={stopped ? `${3 * mk} ${2 * mk}` : undefined}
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

      <Labels2D pois={pois} cameras={crowd.cameras} festival={festivalOn} showCams={layer !== 'phone' && layer !== 'off'} ink={c.edge} land="var(--map-land)" ls={ls} />
      {/* upright labels at the turned positions */}
      {NIBIRU_VENUES.map((v) => {
        const p = rotPt(v.x_m, v.z_m);
        if (v.kind === 'stage') {
          return (
            <text key={v.id} x={p.x} y={p.z + 30 * mk} textAnchor="middle" fill={c.edge} fontFamily="var(--display)" fontSize={12 * ls} fontWeight={700} letterSpacing={-0.2} opacity={0.8}>
              {v.shortName}
            </text>
          );
        }
        const vs = state?.venues[v.id];
        const stopped = isStopped(vs);
        const key = stopped || !vs ? 'paused' : vs.severity === 'jam' ? 'jam' : vs?.severity === 'build' ? 'build' : 'clear';
        const alloc = camp?.allocations.find((a) => a.venueId === v.id);
        return (
          <text key={v.id} x={p.x} y={p.z - 7 * mk - 5 * ls} textAnchor="middle" fontFamily="var(--sans)" fontSize={(v.kind === 'bar' ? 13 : 11) * ls} fontWeight={600} fill={c.edge} style={{ paintOrder: 'stroke', stroke: 'var(--map-land)', strokeWidth: 3 * ls, strokeLinejoin: 'round', fontVariantNumeric: 'tabular-nums' }}>
            <tspan fill={stopped ? c.crowd : sev[key]}>{stopped ? '✕' : severityGlyph(vs?.severity)}</tspan>
            <tspan dx={5 * ls}>{v.shortName}</tspan>
            <tspan dx={6 * ls} fontWeight={700}>{waitText(vs)}</tspan>
            {alloc && (
              <tspan dx={8 * ls} fontSize={11 * ls} fontWeight={500} fill={c.crowd}>
                {stopped ? 'oprit' : `țintă ${alloc.claimed + alloc.redeemed}/${alloc.cap}`}
              </tspan>
            )}
          </text>
        );
      })}
      {festivalOn && site && (() => {
        const p = rotPt(site.festival.mainStage.c[0], site.festival.mainStage.c[1]);
        return (
          <text x={p.x} y={p.z + 40 * mk} textAnchor="middle" fill={c.edge} fontFamily="var(--display)" fontSize={12 * ls} fontWeight={700} letterSpacing={-0.2} opacity={0.8}>
            Main Stage · Beach, Please!
          </text>
        );
      })()}
    </svg>
    </div>
  );
}

function fmtZoom(k: number): string {
  return `${k.toLocaleString('ro-RO', { maximumFractionDigits: 1 })}×`;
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
  /** An opaque full-screen panel covers the map: the 3D view stops rendering meanwhile. */
  covered?: boolean;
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
.qrt-hud-top{position:absolute;left:0;top:10px;display:flex;flex-wrap:wrap;align-items:center;gap:8px;max-width:calc(60% - 8px)}
.qrt-chip{display:inline-flex;align-items:center;height:30px;max-width:100%;padding:0 13px;border-radius:var(--r-pill);font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.qrt-chip-warn{color:var(--build);font-weight:600}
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
const FALLBACK_FEED_MS = 4000;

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

const BAND_RANGE = ['0–1', '1–2', '2–4', '≥ 4'];
const TICKS = [0, 1, 2, 4];

/** Slice of the density ramp that belongs to one band, for its swatch. */
function bandSwatch(i: number): CSSProperties {
  const from = DENSITY_BANDS[i].at / DENSITY_MAX;
  const to = (i + 1 < DENSITY_BANDS.length ? DENSITY_BANDS[i + 1].at : DENSITY_MAX) / DENSITY_MAX;
  const frac = Math.max(0.01, to - from);
  return {
    background: RAMP_CSS,
    backgroundSize: `${100 / frac}% 100%`,
    backgroundPosition: frac >= 1 ? '0 0' : `${(from / (1 - frac)) * 100}% 0`,
  };
}

/**
 * Density layer switch, scale in people/m² and the feed totals (#30). Always marked simulated.
 * Folded by default (#34): the head still names the selected layer and the peak, so the
 * card stays informative while it leaves the map free.
 */
function CrowdPanel({ feed, layer, onLayer }: { feed: CrowdFeed; layer: CrowdLayer; onLayer: (l: CrowdLayer) => void }) {
  const peak = peakDensity(feed, layer);
  const bandIdx = DENSITY_BANDS.reduce((acc, b, i) => (peak >= b.at ? i : acc), 0);
  const band = DENSITY_BANDS[bandIdx];
  const [open, setOpen] = useState(false);
  const people = feed.peopleTotal.toLocaleString('ro-RO');
  const pings = feed.phonePingsPerMin.toLocaleString('ro-RO');
  const cams = feed.cameras.length;
  const measured = feed.cameras.filter(c => c.observedAtMs != null);
  const layerLabel = CROWD_LAYERS.find((l) => l.id === layer)?.label ?? layer;
  return (
    <section className={`qrt-crowd surface-sheet ${open ? '' : 'is-folded'}`} aria-label="Densitate mulțime">
      <div className="qrt-crowd-head">
        <button type="button" className="qrt-crowd-toggle" aria-expanded={open} aria-controls="qrt-crowd-body" onClick={() => setOpen((o) => !o)}>
          {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
          <span className="qrt-crowd-title">Densitate mulțime</span>
        </button>
        <span className="qrt-sim">{measured.length ? 'date mixte' : 'date simulate'}</span>
      </div>
      {!open && (
        <p className="qrt-crowd-key">
          <span className="qrt-crowd-layer">{layerLabel}</span>
          {layer !== 'off' && (
            <>
              {' · '}vârf <span className="num">{fmtDensity(peak)}</span> pers/m² <span className={`qrt-band-tag is-${bandIdx}`}>{band.label}</span>
            </>
          )}
        </p>
      )}
      <div id="qrt-crowd-body" className="qrt-crowd-body" hidden={!open}>
        <div className="seg qrt-crowd-seg" role="group" aria-label="Strat hartă densitate">
          {CROWD_LAYERS.map((l) => (
            <button key={l.id} type="button" aria-pressed={layer === l.id} onClick={() => onLayer(l.id)}>
              {l.label}
            </button>
          ))}
        </div>
        {layer !== 'off' ? (
          <div className="qrt-ramp">
            <div className="qrt-ramp-unit">
              <span>Scală</span>
              <span>pers/m²</span>
            </div>
            <div className="qrt-ramp-bar" style={{ background: RAMP_CSS }} aria-hidden="true">
              {TICKS.slice(1).map((v) => (
                <span key={v} className="qrt-ramp-notch" style={{ left: `${(v / DENSITY_MAX) * 100}%` }} />
              ))}
            </div>
            <div className="qrt-ramp-ticks" aria-hidden="true">
              {TICKS.map((v) => (
                <span key={v} style={{ left: `${(v / DENSITY_MAX) * 100}%` }} className={v === 0 ? 'is-first' : undefined}>
                  {v}
                </span>
              ))}
              <span className="is-last" style={{ left: '100%' }}>
                {DENSITY_MAX}+
              </span>
            </div>
            <ul className="qrt-bands" aria-label="Praguri densitate, pers/m²">
              {DENSITY_BANDS.map((b, i) => (
                <li key={b.label} className={i === bandIdx ? 'is-peak' : undefined}>
                  <span className="qrt-band-sw" style={bandSwatch(i)} aria-hidden="true" />
                  <span className="qrt-band-name">{b.label}</span>
                  <span className="qrt-band-range num">{BAND_RANGE[i]}</span>
                  {i === bandIdx && <span className="qrt-band-peak">vârf</span>}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="qrt-crowd-off">Hartă de densitate oprită · cozile și oamenii rămân pe hartă</p>
        )}
        <dl className="qrt-crowd-stats">
          <div>
            <dt>Oameni pe sit</dt>
            <dd className="num">≈ {people}</dd>
          </div>
          <div>
            <dt>Vârf densitate</dt>
            <dd>
              <span className="num">{fmtDensity(peak)}</span> pers/m² · {band.label}
            </dd>
          </div>
          <div>
            <dt>{cams === 1 ? 'Cameră fixă' : 'Camere fixe'}</dt>
            <dd className="num">{cams}</dd>
          </div>
          <div>
            <dt>Ping-uri telefon</dt>
            <dd>
              <span className="num">{pings}</span>/min
            </dd>
          </div>
        </dl>
        <p className="qrt-crowd-note">Strat: {LAYER_NOTE[layer]}</p>
        {measured.length > 0 && (
          <div className="qrt-crowd-note">
            CAM = măsurat · SIM = simulat. Telefoanele și totalul sunt simulate.
            {measured.map(c => <div key={c.id}>{cameraTitle(c)}</div>)}
          </div>
        )}
      </div>
    </section>
  );
}

/** Icon key (#29): every symbol, grouped, wrapped, never truncated. */
function LegendPanel({ hidden }: { hidden: boolean }) {
  return (
    <section id="qrt-legend-panel" className="qrt-legend-panel surface-sheet" aria-label="Legendă hartă" hidden={hidden}>
      <div className="qrt-lg-group">
        <h3 className="qrt-lg-h">Cozi la baruri</h3>
        <ul>
          <li>
            <span className="qrt-lg-sym" style={{ color: 'var(--clear)' }} aria-hidden="true">●</span> liber
          </li>
          <li>
            <span className="qrt-lg-sym" style={{ color: 'var(--build)' }} aria-hidden="true">▲</span> se umple
          </li>
          <li>
            <span className="qrt-lg-sym" style={{ color: 'var(--jam)' }} aria-hidden="true">◆</span> blocat
          </li>
          <li>
            <span className="qrt-lg-sym" style={{ color: 'var(--muted)' }} aria-hidden="true">✕</span> oprit / pauză
          </li>
        </ul>
      </div>
      <div className="qrt-lg-group">
        <h3 className="qrt-lg-h">Inele</h3>
        <ul>
          <li>
            <span className="qrt-lg-ring" style={{ borderColor: 'var(--jam)' }} aria-hidden="true" /> roșu: crește repede
          </li>
          <li>
            <span className="qrt-lg-ring" style={{ borderColor: 'var(--clear)', borderWidth: 3 }} aria-hidden="true" /> verde: bar țintă
          </li>
        </ul>
      </div>
      <div className="qrt-lg-group">
        <h3 className="qrt-lg-h">Oameni, camere</h3>
        <ul>
          <li>
            <span className="qrt-dot" aria-hidden="true" /> persoană (ping)
          </li>
          <li>
            <span className="qrt-dot" style={{ background: 'var(--clear)' }} aria-hidden="true" /> fan spre țintă
          </li>
          <li>
            <span className="qrt-lg-cam" aria-hidden="true" /> cameră · cifra = în cadru
          </li>
          <li>
            <span className="qrt-lg-arc" aria-hidden="true" /> grup spre întâlnire
          </li>
        </ul>
      </div>
      <div className="qrt-lg-group">
        <h3 className="qrt-lg-h">Locuri</h3>
        <ul>
          <li>
            <span className="qrt-lg-sym" aria-hidden="true">⇥</span> poartă acces
          </li>
          <li>
            <span className="qrt-lg-sym" aria-hidden="true">+</span> prim ajutor
          </li>
          <li>
            <span className="qrt-lg-sym qrt-lg-small" aria-hidden="true">WC</span> toalete
          </li>
          <li>
            <span className="qrt-lg-sym" aria-hidden="true">i</span> Help Desk
          </li>
        </ul>
      </div>
    </section>
  );
}

const LEGEND_KEY = 'qr.ops.twin.legend';

function readLegendOpen(): boolean {
  try {
    // Closed until the operator opens it: on a 720p screen the open key covers the map.
    return window.localStorage.getItem(LEGEND_KEY) === 'open';
  } catch {
    return false;
  }
}

/** Zoom in, zoom out and fit for the 2D view (#28). They never move the 3D camera. */
function MapControls2D({ cam, onCam }: { cam: Cam2D; onCam: (c: Cam2D) => void }) {
  const zoom = (f: number) => onCam(zoomAt(VIEW, cam, f, 0.5, 0.5, 1, 1));
  const fitted = cam.k === 1 && cam.cx === fitCam(VIEW).cx && cam.cy === fitCam(VIEW).cy;
  return (
    <div className="qrt-zoom surface-sheet" role="group" aria-label="Zoom hartă 2D">
      <button type="button" className="qrt-zoom-btn" aria-label="Micșorează harta" title="Micșorează (−)" disabled={cam.k <= MIN_ZOOM} onClick={() => zoom(1 / ZOOM_STEP)}>
        <Minus size={16} aria-hidden="true" />
      </button>
      <span className="qrt-zoom-k num">
        <span className="sr-only">Zoom </span>
        {fmtZoom(cam.k)}
      </span>
      <button type="button" className="qrt-zoom-btn" aria-label="Mărește harta" title="Mărește (+)" disabled={cam.k >= MAX_ZOOM} onClick={() => zoom(ZOOM_STEP)}>
        <Plus size={16} aria-hidden="true" />
      </button>
      <button type="button" className="qrt-zoom-fit" title="Încadrează tot situl (0)" disabled={fitted} onClick={() => onCam(fitCam(VIEW))}>
        <Maximize size={15} aria-hidden="true" />
        Încadrează situl
      </button>
    </div>
  );
}

export function NibiruCrowdTwin3D({ state, theme, view, preset, onPresetChange, onFallback, fallbackReason, covered = false }: TwinProps) {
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
  const [legendOpen, setLegendOpenState] = useState(readLegendOpen);
  const toggleLegend = () => {
    setLegendOpenState((o) => {
      try {
        window.localStorage.setItem(LEGEND_KEY, o ? 'closed' : 'open');
      } catch {
        /* not remembered */
      }
      return !o;
    });
  };
  // Kept here, not in the 2D view: refreshes and a 3D round trip keep the operator's framing.
  const [cam2d, setCam2d] = useState<Cam2D>(() => fitCam(VIEW));
  const lastServerFeed = useRef<CrowdFeed | null>(null);
  // Local stand-in feed (no server crowd): 6k Gaussian cells + 600 samples. Recompute it at most
  // every few seconds, not on every 1 s state tick; venue queues barely move in that time.
  const fallbackFeed = useRef<{ at: number; mode: string | undefined; feed: CrowdFeed } | null>(null);
  const crowd = useMemo(() => {
    const raw = (state as { crowd?: unknown } | null)?.crowd;
    const prev = fallbackFeed.current;
    if (!raw && !lastServerFeed.current && prev && prev.mode === state?.mode && Date.now() - prev.at < FALLBACK_FEED_MS) return prev.feed;
    const r = crowdFeedFor(state, lastServerFeed.current);
    if (r.fromServer) lastServerFeed.current = r.feed;
    else fallbackFeed.current = { at: Date.now(), mode: state?.mode, feed: r.feed };
    return r.feed;
  }, [state]);
  const [site, setSite] = useState<SiteModel | null>(() => getLoadedSiteModel());
  // Moving dots live here, above both views: 2D and 3D draw the same ones and a toggle keeps them.
  const fieldRef = useRef<ParticleField | null>(null);
  if (!fieldRef.current) fieldRef.current = new ParticleField();
  const field = fieldRef.current;
  const ways = useMemo(() => (site ? createWalkways(site) : null), [site]);
  field.setWalkways(ways);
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
            <TwinScene3D site={site} state={state} theme={theme} palette={palette} preset={preset} crowd={crowd} layer={layer} field={field} onFallback={onFallback} covered={covered} />
          </SceneBoundary>
        ) : (
          <div className="qrt-safe">
            <div className="qrt-loading">Se încarcă harta 3D Nibiru…</div>
          </div>
        )
      ) : (
        <div className="qrt-safe">
          <TwinSvg2D state={state} palette={palette} site={site} crowd={crowd} layer={layer} field={field} cam={cam2d} onCam={setCam2d} />
        </div>
      )}

      <div className="qrt-safe qrt-hud">
        <div className="qrt-hud-top">
          <span className="qrt-chip surface-sheet kicker">Crowd twin · {view === '3d' ? '3D · Nibiru Costinești' : '2D'}</span>
          {view === '2d' && fallbackReason && fallbackReason !== 'manual' && (
            <span className="qrt-chip qrt-chip-warn surface-sheet">▲ {FALLBACK_TEXT[fallbackReason]} · trecut automat pe 2D</span>
          )}
        </div>
        <div className="qrt-attrib" title={ATTRIBUTION}>
          {ATTRIBUTION}
        </div>

        <div className="qrt-side">
          <CrowdPanel feed={crowd} layer={layer} onLayer={setLayer} />
          <LegendPanel hidden={!legendOpen} />
        </div>

        <div className="qrt-hud-bottom">
          {view === '3d' ? (
            <div className="qrt-presets map-chip">
              <div className="seg">
                {PRESET_LABELS.map((label, i) => (
                  <button key={label} type="button" aria-pressed={preset === i} onClick={() => onPresetChange?.(i)}>
                    {label}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <MapControls2D cam={cam2d} onCam={setCam2d} />
          )}
          <button
            type="button"
            className="qrt-legend-btn surface-sheet"
            aria-expanded={legendOpen}
            aria-controls="qrt-legend-panel"
            title={legendOpen ? 'Ascunde legenda' : 'Arată legenda'}
            onClick={toggleLegend}
          >
            <ListTree size={15} aria-hidden="true" />
            Legendă
            {legendOpen ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronUp size={14} aria-hidden="true" />}
          </button>
        </div>
      </div>
    </div>
  );
}

export default NibiruCrowdTwin3D;
