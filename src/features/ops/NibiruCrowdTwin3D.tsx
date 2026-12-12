import { Component, useEffect, useMemo, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import * as THREE from 'three';
import type { QueueSeverity, RadarWorldState, VenueLiveState, VenueNode } from '@/engine/types';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';

/*
 * Nibiru / Costinești isometric crowd twin for the Ops projector.
 *
 * Safety contract (the projector must never go blank):
 *  - The WebGL scene lives in <TwinScene3D>, mounted only in 3D view, so every
 *    fallback unmounts it and its cleanup disposes the renderer and GPU objects.
 *  - Any WebGL error, context loss, thrown render error or sustained < 20 fps
 *    calls onFallback(); the parent switches to the 2D SVG view.
 *  - The 2D SVG view has no WebGL and animates at ~12 fps (none with reduced motion).
 */

/* ------------------------------------------------------------------ shared */

export type TwinView = '3d' | '2d';
export type TwinFallbackReason = 'low_fps' | 'webgl_error' | 'manual';

const S = 0.05; // metres -> world units
const ORIGIN_X = 205;
const ORIGIN_Z = 280;
const LAND_X0 = 20;
const BEACH_X0 = 262;
const SEA_X0 = 345;
const SEA_X1 = 470;
const SITE_Z0 = 70;
const SITE_Z1 = 485;

const ARENA_EXIT: [number, number] = [100, 152];
const TARGET_IDS = ['sunset-bar', 'beer-garden', 'motans-bar'] as const;

/** Arena -> Bar Nord, then Bar Nord -> each Target bar, along the promenade. */
const LEG_ARENA_NORD: [number, number][] = [ARENA_EXIT, [118, 170], [130, 190], [144, 204]];
const LEG_NORD_TO: Record<string, [number, number][]> = {
  'sunset-bar': [[144, 204], [180, 222], [212, 236], [236, 276], [266, 296], [292, 312]],
  'beer-garden': [[144, 204], [180, 222], [212, 236], [236, 276], [218, 318], [178, 356]],
  'motans-bar': [[144, 204], [180, 222], [212, 236], [236, 276], [218, 318], [228, 362], [234, 392]],
};

const WALKWAYS: [number, number][][] = [
  LEG_ARENA_NORD,
  LEG_NORD_TO['sunset-bar'],
  [[236, 276], [218, 318], [178, 356]],
  [[218, 318], [228, 362], [234, 392]],
  [[268, 152], [278, 216], [282, 228], [280, 276], [292, 312]],
  [[144, 204], [120, 262], [96, 306], [86, 334]],
  [[178, 356], [160, 400], [152, 438]],
  [[212, 236], [244, 208]],
];

const SEVERITY_HEX = {
  night: { clear: '#93C48E', build: '#E9B44C', jam: '#F2543A', paused: '#6B655C' },
  paper: { clear: '#2B6D2E', build: '#9B6400', jam: '#C4321C', paused: '#8A8175' },
} as const;

const SCENE_HEX = {
  night: {
    land: '#211D18', sand: '#2C261C', seaDeep: '#101B1D', seaWave: '#2B4346', foam: '#5E7C7F',
    path: '#3A332A', grid: '#2E2922', edge: '#F6F1E6', canopy: '#2A251F', pad: '#231F1A',
    crowd: '#A1978A', peel: '#93C48E', halo: '#F2543A', rally: '#93C48E',
  },
  paper: {
    land: '#EAE2CE', sand: '#E0D3B2', seaDeep: '#C9DCDE', seaWave: '#99B5B9', foam: '#4C6B70',
    path: '#C9BFA5', grid: '#D5CCB8', edge: '#1A1613', canopy: '#D9CFB9', pad: '#DCD2BC',
    crowd: '#6F6556', peel: '#2B6D2E', halo: '#C4321C', rally: '#2B6D2E',
  },
} as const;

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
  if (sev === 'paused' || sev === 'outage') return 'var(--muted)';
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
    if (!LEG_NORD_TO[a.venueId]) continue;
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

const PRESET_LABELS = ['1 · Ansamblu', '2 · Arena → Bar Nord', '3 · Promenadă'];

/* --------------------------------------------------------------- polyline */

interface Polyline {
  pts: { x: number; z: number }[];
  cum: number[];
  length: number;
}

function makePolyline(pts: { x: number; z: number }[]): Polyline {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
  }
  return { pts, cum, length: cum[cum.length - 1] };
}

function samplePolyline(p: Polyline, d: number, out: { x: number; z: number }): void {
  const dd = Math.max(0, Math.min(p.length, d));
  let i = 1;
  while (i < p.cum.length - 1 && p.cum[i] < dd) i++;
  const seg = p.cum[i] - p.cum[i - 1] || 1;
  const f = (dd - p.cum[i - 1]) / seg;
  out.x = p.pts[i - 1].x + (p.pts[i].x - p.pts[i - 1].x) * f;
  out.z = p.pts[i - 1].z + (p.pts[i].z - p.pts[i - 1].z) * f;
}

/** Route 0 = Arena -> Bar Nord. Routes 1..3 = Arena -> Bar Nord -> Target bar. */
function buildRoutes(map: (x: number, z: number) => { x: number; z: number }) {
  const legA = LEG_ARENA_NORD.map(([x, z]) => map(x, z));
  const routes: { id: string; line: Polyline }[] = [{ id: 'bar-nord', line: makePolyline(legA) }];
  for (const id of TARGET_IDS) {
    const legB = LEG_NORD_TO[id].slice(1).map(([x, z]) => map(x, z));
    routes.push({ id, line: makePolyline([...legA, ...legB]) });
  }
  return { routes, legALength: routes[0].line.length };
}

/* ----------------------------------------------------------- 3D helpers */

function toWorld(xM: number, zM: number): { x: number; z: number } {
  return { x: (xM - ORIGIN_X) * S, z: (zM - ORIGIN_Z) * S };
}

function makeHazardTexture(): THREE.CanvasTexture | null {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#5A554D';
  ctx.fillRect(0, 0, 64, 64);
  ctx.strokeStyle = '#2A2620';
  ctx.lineWidth = 9;
  for (let i = -64; i < 128; i += 18) {
    ctx.beginPath();
    ctx.moveTo(i, 64);
    ctx.lineTo(i + 64, 0);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

const SEA_VERT = /* glsl */ `
  uniform float uTime;
  varying vec2 vUv;
  varying float vWave;
  void main() {
    vUv = uv;
    vec3 p = position;
    float w = sin(p.x * 1.6 + uTime * 1.2) * 0.05 + sin(p.y * 2.1 - uTime * 0.9) * 0.04;
    p.z += w;
    vWave = w;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }
`;

const SEA_FRAG = /* glsl */ `
  uniform vec3 uDeep;
  uniform vec3 uWaveC;
  uniform vec3 uFoam;
  uniform float uTime;
  varying vec2 vUv;
  varying float vWave;
  void main() {
    float foamBand = smoothstep(0.06, 0.0, vUv.x);
    float ripple = sin(vUv.y * 60.0 + uTime * 1.3) * 0.5 + 0.5;
    vec3 col = mix(uDeep, uWaveC, clamp(vWave * 5.0 + 0.25, 0.0, 0.6));
    col = mix(col, uWaveC, ripple * 0.08);
    col = mix(col, uFoam, foamBand * 0.7);
    gl_FragColor = vec4(col, 1.0);
  }
`;

const POINT_VERT = /* glsl */ `
  attribute float aSize;
  attribute vec3 aColor;
  varying vec3 vColor;
  uniform float uPixelRatio;
  void main() {
    vColor = aColor;
    gl_PointSize = aSize * uPixelRatio;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const POINT_FRAG = /* glsl */ `
  varying vec3 vColor;
  void main() {
    vec2 d = gl_PointCoord - vec2(0.5);
    if (dot(d, d) > 0.25) discard;
    gl_FragColor = vec4(vColor, 0.92);
  }
`;

interface CamPreset {
  target: [number, number, number];
  zoom: number;
}

function cameraPresets(): CamPreset[] {
  const arena = toWorld(100, 135);
  const nord = toWorld(144, 204);
  const prom = toWorld(230, 350);
  return [
    { target: [0.9, 0, 0.9], zoom: 1.32 },
    { target: [(arena.x + nord.x) / 2, 0, (arena.z + nord.z) / 2 + 0.6], zoom: 2.3 },
    { target: [prom.x, 0, prom.z], zoom: 2.1 },
  ];
}

const CAM_OFFSET = new THREE.Vector3(26, 30, 34);
const FRUSTUM_H = 12.5;

/* ------------------------------------------------------------- 3D scene */

interface SceneProps {
  state: RadarWorldState | null;
  theme: 'night' | 'paper';
  preset: number;
  onFallback: (reason: TwinFallbackReason) => void;
}

function TwinScene3D({ state, theme, preset, onFallback }: SceneProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const labelLayerRef = useRef<HTMLDivElement | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const presetRef = useRef(preset);
  presetRef.current = preset;
  const fallbackRef = useRef(onFallback);
  fallbackRef.current = onFallback;

  useEffect(() => {
    const host = hostRef.current;
    const labelLayer = labelLayerRef.current;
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
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    } catch {
      fail('webgl_error');
      return;
    }

    const reduced = prefersReducedMotion();
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    renderer.setPixelRatio(dpr);
    renderer.setSize(Math.max(1, host.clientWidth), Math.max(1, host.clientHeight));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.setClearColor(0x000000, 0);
    renderer.domElement.style.display = 'block';
    host.appendChild(renderer.domElement);

    // Everything disposable is tracked here and released in cleanup.
    const geometries: THREE.BufferGeometry[] = [];
    const materials: THREE.Material[] = [];
    const textures: THREE.Texture[] = [];
    const geo = <G extends THREE.BufferGeometry>(g: G): G => (geometries.push(g), g);
    const mat = <M extends THREE.Material>(m: M): M => (materials.push(m), m);

    const scene = new THREE.Scene();
    const aspect0 = host.clientWidth / Math.max(1, host.clientHeight);
    const camera = new THREE.OrthographicCamera(
      -FRUSTUM_H * aspect0, FRUSTUM_H * aspect0, FRUSTUM_H, -FRUSTUM_H, 0.1, 400,
    );
    const presets = cameraPresets();
    const camTarget = new THREE.Vector3(...presets[0].target);
    camera.position.copy(camTarget).add(CAM_OFFSET);
    camera.zoom = presets[0].zoom;
    camera.lookAt(camTarget);
    camera.updateProjectionMatrix();

    scene.add(new THREE.HemisphereLight(0xfdf6e9, 0x2a241c, 1.25));
    const sun = new THREE.DirectionalLight(0xfff4de, 1.35);
    sun.position.set(18, 40, 10);
    scene.add(sun);

    /* ---------- ground: land, beach, sea, grid, walkways */
    const siteDepth = (SITE_Z1 - SITE_Z0) * S;
    const siteCz = ((SITE_Z0 + SITE_Z1) / 2 - ORIGIN_Z) * S;

    const landMat = mat(new THREE.MeshLambertMaterial());
    const land = new THREE.Mesh(geo(new THREE.PlaneGeometry((BEACH_X0 - LAND_X0) * S, siteDepth)), landMat);
    land.rotation.x = -Math.PI / 2;
    land.position.set(((LAND_X0 + BEACH_X0) / 2 - ORIGIN_X) * S, 0, siteCz);
    scene.add(land);

    const sandMat = mat(new THREE.MeshLambertMaterial());
    const sand = new THREE.Mesh(geo(new THREE.PlaneGeometry((SEA_X0 - BEACH_X0) * S, siteDepth)), sandMat);
    sand.rotation.x = -Math.PI / 2;
    sand.position.set(((BEACH_X0 + SEA_X0) / 2 - ORIGIN_X) * S, 0.005, siteCz);
    scene.add(sand);

    const seaUniforms = {
      uTime: { value: 0 },
      uDeep: { value: new THREE.Color() },
      uWaveC: { value: new THREE.Color() },
      uFoam: { value: new THREE.Color() },
    };
    const seaMat = mat(new THREE.ShaderMaterial({ vertexShader: SEA_VERT, fragmentShader: SEA_FRAG, uniforms: seaUniforms }));
    const sea = new THREE.Mesh(geo(new THREE.PlaneGeometry((SEA_X1 - SEA_X0) * S, siteDepth, 24, 48)), seaMat);
    sea.rotation.x = -Math.PI / 2;
    sea.position.set(((SEA_X0 + SEA_X1) / 2 - ORIGIN_X) * S, -0.04, siteCz);
    scene.add(sea);

    const gridPts: number[] = [];
    for (let x = 40; x <= BEACH_X0; x += 40) {
      const a = toWorld(x, SITE_Z0);
      const b = toWorld(x, SITE_Z1);
      gridPts.push(a.x, 0.01, a.z, b.x, 0.01, b.z);
    }
    for (let z = SITE_Z0 + 30; z <= SITE_Z1; z += 40) {
      const a = toWorld(LAND_X0, z);
      const b = toWorld(BEACH_X0, z);
      gridPts.push(a.x, 0.01, a.z, b.x, 0.01, b.z);
    }
    const gridGeo = geo(new THREE.BufferGeometry());
    gridGeo.setAttribute('position', new THREE.Float32BufferAttribute(gridPts, 3));
    const gridMat = mat(new THREE.LineBasicMaterial({ transparent: true, opacity: 0.7 }));
    scene.add(new THREE.LineSegments(gridGeo, gridMat));

    const pathMat = mat(new THREE.MeshBasicMaterial());
    for (const w of WALKWAYS) {
      const curve = new THREE.CatmullRomCurve3(
        w.map(([x, z]) => {
          const p = toWorld(x, z);
          return new THREE.Vector3(p.x, 0.02, p.z);
        }),
      );
      const tube = new THREE.Mesh(geo(new THREE.TubeGeometry(curve, 48, 0.18, 4, false)), pathMat);
      tube.scale.y = 0.15;
      scene.add(tube);
    }

    /* ---------- stage canopies */
    const canopyMat = mat(new THREE.MeshLambertMaterial());
    const canopyEdgeMat = mat(new THREE.LineBasicMaterial({ transparent: true, opacity: 0.45 }));
    const postGeo = geo(new THREE.CylinderGeometry(0.06, 0.06, 1.6, 6));
    for (const v of NIBIRU_VENUES.filter((n) => n.kind === 'stage')) {
      const p = toWorld(v.x_m, v.z_m);
      const w = v.footprint_m[0] * S;
      const d = v.footprint_m[1] * S;
      const deckGeo = geo(new THREE.BoxGeometry(w, 0.16, d));
      const deck = new THREE.Mesh(deckGeo, canopyMat);
      deck.position.set(p.x, 1.6, p.z);
      const deckEdges = new THREE.LineSegments(geo(new THREE.EdgesGeometry(deckGeo)), canopyEdgeMat);
      deckEdges.position.copy(deck.position);
      scene.add(deck, deckEdges);
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const post = new THREE.Mesh(postGeo, canopyMat);
          post.position.set(p.x + sx * w * 0.44, 0.8, p.z + sz * d * 0.44);
          scene.add(post);
        }
      }
    }

    /* ---------- venue pillars */
    const unitBox = geo(new THREE.BoxGeometry(1, 1, 1));
    unitBox.translate(0, 0.5, 0);
    const unitEdges = geo(new THREE.EdgesGeometry(unitBox));
    const padMat = mat(new THREE.MeshLambertMaterial());
    const hazardTex = makeHazardTexture();
    if (hazardTex) textures.push(hazardTex);
    const hazardMat = mat(new THREE.MeshLambertMaterial({ map: hazardTex ?? undefined, color: 0xb0a898 }));
    const haloGeo = geo(new THREE.RingGeometry(0.92, 1, 48));
    const targetRingGeo = geo(new THREE.RingGeometry(1.15, 1.22, 48));

    interface Rig {
      node: VenueNode;
      pillar: THREE.Group;
      body: THREE.Mesh;
      bodyMat: THREE.MeshLambertMaterial;
      edgeMat: THREE.LineBasicMaterial;
      halo: THREE.Mesh;
      haloMat: THREE.MeshBasicMaterial;
      ring: THREE.Mesh;
      ringMat: THREE.MeshBasicMaterial;
      h: number;
      label: HTMLDivElement;
      glyphEl: HTMLSpanElement;
      waitEl: HTMLSpanElement;
      subEl: HTMLDivElement | null;
      lastText: string;
    }
    const rigs: Rig[] = [];
    const pillarVenues = NIBIRU_VENUES.filter((v) => v.kind !== 'stage');
    for (const v of pillarVenues) {
      const p = toWorld(v.x_m, v.z_m);
      const fw = Math.max(0.8, v.footprint_m[0] * S * 0.85);
      const fd = Math.max(0.6, v.footprint_m[1] * S * 0.85);

      const pad = new THREE.Mesh(geo(new THREE.BoxGeometry(fw + 0.35, 0.05, fd + 0.35)), padMat);
      pad.position.set(p.x, 0.025, p.z);
      scene.add(pad);

      const bodyMat = mat(new THREE.MeshLambertMaterial({ color: SEVERITY_HEX.night.clear }));
      const edgeMat = mat(new THREE.LineBasicMaterial({ transparent: true, opacity: 0.4 }));
      const body = new THREE.Mesh(unitBox, bodyMat);
      const edges = new THREE.LineSegments(unitEdges, edgeMat);
      const pillar = new THREE.Group();
      pillar.add(body, edges);
      pillar.position.set(p.x, 0.05, p.z);
      pillar.scale.set(fw, 0.4, fd);
      scene.add(pillar);

      const haloMat = mat(new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false }));
      const halo = new THREE.Mesh(haloGeo, haloMat);
      halo.rotation.x = -Math.PI / 2;
      halo.position.set(p.x, 0.06, p.z);
      scene.add(halo);

      const ringMat = mat(new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false }));
      const ring = new THREE.Mesh(targetRingGeo, ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(p.x, 0.07, p.z);
      ring.scale.setScalar(Math.max(fw, fd));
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

      rigs.push({
        node: v, pillar, body, bodyMat, edgeMat, halo, haloMat, ring, ringMat, h: 0.4,
        label, glyphEl, waitEl, subEl, lastText: '',
      });
    }

    for (const v of NIBIRU_VENUES.filter((n) => n.kind === 'stage')) {
      const label = document.createElement('div');
      label.className = 'qrt-label qrt-stage';
      label.textContent = v.shortName;
      label.dataset.stage = v.id;
      labelLayer.append(label);
    }
    const stageLabels = Array.from(labelLayer.querySelectorAll<HTMLDivElement>('[data-stage]'));

    /* ---------- flow particles */
    const { routes, legALength } = buildRoutes(toWorld);
    const N = 760;
    const AMBIENT = 160;
    const pos = new Float32Array(N * 3);
    const col = new Float32Array(N * 3);
    const size = new Float32Array(N);
    const route = new Uint8Array(N);
    const dist = new Float32Array(N);
    const speed = new Float32Array(N);
    const lateral = new Float32Array(N);
    const pGeo = geo(new THREE.BufferGeometry());
    pGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    pGeo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
    pGeo.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
    const pMat = mat(new THREE.ShaderMaterial({
      vertexShader: POINT_VERT,
      fragmentShader: POINT_FRAG,
      uniforms: { uPixelRatio: { value: dpr } },
      transparent: true,
      depthWrite: false,
    }));
    const points = new THREE.Points(pGeo, pMat);
    points.frustumCulled = false;
    scene.add(points);

    const pickRoute = (weights: { id: string; w: number }[]): number => {
      // 45 % of the post-set crowd keeps heading to Bar Nord even with a Campaign.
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
    for (let i = AMBIENT; i < N; i++) {
      route[i] = 0;
      dist[i] = Math.random() * routes[0].line.length;
      speed[i] = (0.9 + Math.random() * 0.7) * (reduced ? 0 : 1);
      lateral[i] = (Math.random() - 0.5) * 0.5;
    }
    const stageCenters = NIBIRU_VENUES.filter((v) => v.kind === 'stage').map((v) => ({
      c: toWorld(v.x_m, v.z_m),
      r: v.footprint_m[1] * S * 0.4,
    }));

    /* ---------- squad rally arcs */
    interface Arc { curve: THREE.QuadraticBezierCurve3; tube: THREE.Mesh; bead: THREE.Mesh; phase: number }
    const rallyMat = mat(new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.8 }));
    const beadGeo = geo(new THREE.SphereGeometry(0.18, 12, 12));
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
        const a = toWorld(fromNode.x_m, fromNode.z_m);
        const b = toWorld(target.x_m, target.z_m);
        const start = new THREE.Vector3(a.x, 0.2, a.z);
        const end = new THREE.Vector3(b.x, 0.2, b.z);
        const mid = start.clone().lerp(end, 0.5);
        mid.y += 3 + start.distanceTo(end) * 0.15;
        const curve = new THREE.QuadraticBezierCurve3(start, mid, end);
        const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, 40, 0.05, 5, false), rallyMat);
        const bead = new THREE.Mesh(beadGeo, rallyMat);
        scene.add(tube, bead);
        arcs.push({ curve, tube, bead, phase: k++ * 0.37 });
      }
    };

    /* ---------- theme */
    let appliedTheme = '';
    const applyTheme = () => {
      const t = themeRef.current;
      if (t === appliedTheme) return;
      appliedTheme = t;
      const c = SCENE_HEX[t];
      landMat.color.set(c.land);
      sandMat.color.set(c.sand);
      seaUniforms.uDeep.value.set(c.seaDeep);
      seaUniforms.uWaveC.value.set(c.seaWave);
      seaUniforms.uFoam.value.set(c.foam);
      gridMat.color.set(c.grid);
      pathMat.color.set(c.path);
      canopyMat.color.set(c.canopy);
      canopyEdgeMat.color.set(c.edge);
      padMat.color.set(c.pad);
      rallyMat.color.set(c.rally);
      for (const r of rigs) {
        r.haloMat.color.set(c.halo);
        r.ringMat.color.set(c.peel);
      }
    };
    const tmpColor = new THREE.Color();
    const crowdColor = new THREE.Color();
    const peelColor = new THREE.Color();

    /* ---------- camera tween (starts instantly on key press) */
    let activePreset = -1;
    let tweenFrom = { target: camTarget.clone(), zoom: camera.zoom };
    let tweenStart = 0;
    const TWEEN_MS = reduced ? 0 : 520;

    /* ---------- frame loop */
    let raf = 0;
    let disposed = false;
    let last = performance.now();
    let fpsWinStart = last;
    let fpsFrames = 0;
    let lowWindows = 0;
    const warmupUntil = last + 2500;
    const proj = new THREE.Vector3();
    const tmp = { x: 0, z: 0 };

    const frame = (now: number) => {
      if (disposed || failed) return;
      raf = requestAnimationFrame(frame);
      try {
        const gap = now - last;
        const dt = Math.min(0.05, gap / 1000);
        last = now;

        // fps watchdog; ignore pauses (hidden tab) and the warm-up.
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
            if (lowWindows >= 2) {
              fail('low_fps');
              return;
            }
          }
        }

        applyTheme();
        const s = stateRef.current;
        const t = now / 1000;
        const sev = SEVERITY_HEX[themeRef.current];
        seaUniforms.uTime.value = reduced ? 0 : t;

        // camera
        const want = Math.max(0, Math.min(2, presetRef.current));
        if (want !== activePreset) {
          activePreset = want;
          tweenFrom = { target: camTarget.clone(), zoom: camera.zoom };
          tweenStart = now;
        }
        const goal = presets[activePreset];
        const k = TWEEN_MS === 0 ? 1 : Math.min(1, (now - tweenStart) / TWEEN_MS);
        const e = 1 - Math.pow(1 - k, 3);
        camTarget.set(
          tweenFrom.target.x + (goal.target[0] - tweenFrom.target.x) * e,
          0,
          tweenFrom.target.z + (goal.target[2] - tweenFrom.target.z) * e,
        );
        camera.zoom = tweenFrom.zoom + (goal.zoom - tweenFrom.zoom) * e;
        camera.position.copy(camTarget).add(CAM_OFFSET);
        camera.lookAt(camTarget);
        camera.updateProjectionMatrix();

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
          const targetH = stopped ? 0.9 : 0.35 + (Math.min(35, wait) / 35) * 5;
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
            r.edgeMat.color.set(SCENE_HEX[themeRef.current].edge);
            r.edgeMat.opacity = key === 'jam' ? 0.75 : 0.35;
          }

          const warn = !!vs && !stopped && vs.waitVelocityPerMin > 0.4;
          if (warn) {
            const cyc = reduced ? 0.4 : (t * 0.6 + r.node.idx * 0.21) % 1;
            const sc = Math.max(1.2, r.pillar.scale.x) * (1 + cyc * 1.6);
            r.halo.scale.set(sc, sc, 1);
            r.haloMat.opacity = 0.75 * (1 - cyc);
          } else {
            r.haloMat.opacity = 0;
          }
          r.ringMat.opacity = allocIds.has(r.node.id) && !stopped ? 0.9 : 0;

          proj.set(r.pillar.position.x, r.h + 0.25, r.pillar.position.z).project(camera);
          const lx = (proj.x * 0.5 + 0.5) * w;
          const ly = (-proj.y * 0.5 + 0.5) * h;
          const visible = lx > -80 && lx < w + 80 && ly > -40 && ly < h + 60;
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
        for (const el of stageLabels) {
          const v = VENUE_BY_ID[el.dataset.stage ?? ''];
          if (!v) continue;
          const p = toWorld(v.x_m - v.footprint_m[0] * 0.32, v.z_m - v.footprint_m[1] * 0.5);
          proj.set(p.x, 1.75, p.z).project(camera);
          el.style.transform = `translate(${((proj.x * 0.5 + 0.5) * w).toFixed(1)}px, ${((-proj.y * 0.5 + 0.5) * h).toFixed(1)}px) translate(-50%, -100%)`;
        }

        // particles
        const weights = peelWeights(s);
        const wSig = weights.map((x) => x.id).join(',');
        if (wSig !== weightSig) {
          // Campaign changed: fans still on the Arena -> Bar Nord leg choose again now.
          weightSig = wSig;
          for (let i = AMBIENT; i < N; i++) {
            if (route[i] === 0 || dist[i] < legALength) route[i] = pickRoute(weights);
          }
        }
        const stoppedRoute = routes.map((rt) => rt.id !== 'bar-nord' && (isStopped(s?.venues[rt.id]) || (rt.id !== 'bar-nord' && !weights.some((x) => x.id === rt.id))));
        crowdColor.set(SCENE_HEX[themeRef.current].crowd);
        peelColor.set(SCENE_HEX[themeRef.current].peel);
        for (let i = 0; i < AMBIENT; i++) {
          const st = stageCenters[i % stageCenters.length];
          const ang = (reduced ? 0 : t * 0.15) + (i / AMBIENT) * Math.PI * 2 * 3.7;
          const rr = st.r * (0.35 + ((i * 0.618) % 1) * 0.65);
          pos[i * 3] = st.c.x + Math.cos(ang) * rr * 1.8;
          pos[i * 3 + 1] = 0.12;
          pos[i * 3 + 2] = st.c.z + Math.sin(ang) * rr;
          col[i * 3] = crowdColor.r;
          col[i * 3 + 1] = crowdColor.g;
          col[i * 3 + 2] = crowdColor.b;
          size[i] = 4;
        }
        for (let i = AMBIENT; i < N; i++) {
          let ri = route[i];
          // Peel-offs headed for a bar that paused or left the Campaign:
          // still on the shared leg -> switch target; past Bar Nord -> respawn.
          if (ri !== 0 && stoppedRoute[ri]) {
            if (dist[i] < legALength) ri = pickRoute(weights);
            else {
              ri = 0;
              dist[i] = 0;
            }
            route[i] = ri;
          }
          // Particles approaching Bar Nord pick their final destination.
          const line = routes[ri].line;
          dist[i] += speed[i] * dt;
          if (dist[i] >= line.length) {
            dist[i] = Math.random() * 0.4;
            route[i] = pickRoute(weights);
            lateral[i] = (Math.random() - 0.5) * 0.5;
          }
          samplePolyline(routes[route[i]].line, dist[i], tmp);
          pos[i * 3] = tmp.x + lateral[i];
          pos[i * 3 + 1] = 0.14;
          pos[i * 3 + 2] = tmp.z - lateral[i] * 0.6;
          const peeling = route[i] !== 0 && dist[i] > legALength * 0.85;
          const c = peeling ? peelColor : crowdColor;
          col[i * 3] = c.r;
          col[i * 3 + 1] = c.g;
          col[i * 3 + 2] = c.b;
          size[i] = peeling ? 6 : 4.5;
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

    applyTheme();
    raf = requestAnimationFrame(frame);

    const resize = () => {
      const w = Math.max(1, host.clientWidth);
      const h = Math.max(1, host.clientHeight);
      const a = w / h;
      camera.left = -FRUSTUM_H * a;
      camera.right = FRUSTUM_H * a;
      camera.top = FRUSTUM_H;
      camera.bottom = -FRUSTUM_H;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    const ro = new ResizeObserver(resize);
    ro.observe(host);

    const onLost = (ev: Event) => {
      ev.preventDefault();
      fail('webgl_error');
    };
    renderer.domElement.addEventListener('webglcontextlost', onLost);

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      renderer.domElement.removeEventListener('webglcontextlost', onLost);
      for (const a of arcs) a.tube.geometry.dispose();
      for (const g of geometries) g.dispose();
      for (const m of materials) m.dispose();
      for (const tx of textures) tx.dispose();
      scene.clear();
      renderer.dispose();
      renderer.domElement.remove();
      labelLayer.replaceChildren();
    };
  }, []);

  return (
    <div className="absolute inset-0">
      <div ref={hostRef} className="absolute inset-0" />
      <div ref={labelLayerRef} className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true" />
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

const SVG_S = 1.6;
const SVG_W = (SEA_X1 - LAND_X0) * SVG_S;
const SVG_H = (SITE_Z1 - SITE_Z0) * SVG_S;
function toSvg(xM: number, zM: number): { x: number; z: number } {
  return { x: (xM - LAND_X0) * SVG_S, z: (zM - SITE_Z0) * SVG_S };
}

function TwinSvg2D({ state, theme }: { state: RadarWorldState | null; theme: 'night' | 'paper' }) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (prefersReducedMotion()) return;
    const id = window.setInterval(() => setTick((n) => n + 1), 85);
    return () => window.clearInterval(id);
  }, []);
  const c = SCENE_HEX[theme];
  const sev = SEVERITY_HEX[theme];
  const { routes, legALength } = useMemo(() => buildRoutes(toSvg), []);
  const weights = peelWeights(state);
  const camp = state?.activeCampaign?.status === 'active' ? state.activeCampaign : null;
  const t = tick * 0.085;

  const dots: { x: number; z: number; peel: boolean }[] = [];
  const DOTS = 120;
  const tmp = { x: 0, z: 0 };
  for (let i = 0; i < DOTS; i++) {
    // Deterministic share: first ~55 % of dots peel off when a Campaign runs.
    let ri = 0;
    if (weights.length && i % 20 < 11) {
      const total = weights.reduce((s, x) => s + x.w, 0);
      let r = ((i * 0.618) % 1) * total;
      let id = weights[0].id;
      for (const x of weights) {
        r -= x.w;
        if (r <= 0) {
          id = x.id;
          break;
        }
      }
      ri = routes.findIndex((rt) => rt.id === id);
    }
    const line = routes[ri].line;
    const d = (((i * 0.618) % 1) * line.length + t * 32) % line.length;
    samplePolyline(line, d, tmp);
    dots.push({ x: tmp.x, z: tmp.z, peel: ri !== 0 && d > legALength * 0.85 });
  }

  const rallies = Object.values(state?.squads ?? {}).filter((q) => q.activeRally);

  return (
    <svg
      viewBox={`0 0 ${SVG_W} ${SVG_H}`}
      preserveAspectRatio="xMidYMid meet"
      className="absolute inset-0 h-full w-full"
      role="img"
      aria-label="Harta 2D Nibiru: cozi la baruri și fluxul de fani"
    >
      <rect x={0} y={0} width={(BEACH_X0 - LAND_X0) * SVG_S} height={SVG_H} fill={c.land} />
      <rect x={(BEACH_X0 - LAND_X0) * SVG_S} y={0} width={(SEA_X0 - BEACH_X0) * SVG_S} height={SVG_H} fill={c.sand} />
      <rect x={(SEA_X0 - LAND_X0) * SVG_S} y={0} width={(SEA_X1 - SEA_X0) * SVG_S} height={SVG_H} fill={c.seaDeep} />
      <line x1={(SEA_X0 - LAND_X0) * SVG_S} y1={0} x2={(SEA_X0 - LAND_X0) * SVG_S} y2={SVG_H} stroke={c.foam} strokeWidth={1.5} />
      <text x={(SEA_X0 - LAND_X0 + 12) * SVG_S} y={30} fill={c.foam} fontFamily="var(--mono)" fontSize={14} letterSpacing={2}>
        MAREA NEAGRĂ
      </text>
      {Array.from({ length: 6 }, (_, i) => (
        <line key={`g${i}`} x1={(40 + i * 40 - LAND_X0) * SVG_S} y1={0} x2={(40 + i * 40 - LAND_X0) * SVG_S} y2={SVG_H} stroke={c.grid} strokeWidth={0.75} />
      ))}
      {WALKWAYS.map((w, i) => (
        <polyline
          key={`w${i}`}
          points={w.map(([x, z]) => {
            const p = toSvg(x, z);
            return `${p.x},${p.z}`;
          }).join(' ')}
          fill="none"
          stroke={c.path}
          strokeWidth={7}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
      {dots.map((d, i) => (
        <circle key={i} cx={d.x} cy={d.z} r={d.peel ? 5 : 4} fill={d.peel ? c.peel : c.crowd} />
      ))}
      {NIBIRU_VENUES.map((v) => {
        const p = toSvg(v.x_m, v.z_m);
        const fw = v.footprint_m[0] * SVG_S;
        const fd = v.footprint_m[1] * SVG_S;
        if (v.kind === 'stage') {
          return (
            <g key={v.id}>
              <rect x={p.x - fw / 2} y={p.z - fd / 2} width={fw} height={fd} fill={c.canopy} stroke={c.edge} strokeOpacity={0.4} />
              <text x={p.x} y={p.z + 5} textAnchor="middle" fill={c.edge} fontFamily="var(--sans)" fontSize={15} fontWeight={600}>
                {v.shortName}
              </text>
            </g>
          );
        }
        const vs = state?.venues[v.id];
        const stopped = isStopped(vs);
        const key = stopped ? 'paused' : vs?.severity === 'jam' ? 'jam' : vs?.severity === 'build' ? 'build' : 'clear';
        const warn = !!vs && !stopped && vs.waitVelocityPerMin > 0.4;
        const alloc = camp?.allocations.find((a) => a.venueId === v.id);
        const haloR = 26 + (prefersReducedMotion() ? 8 : (t * 18 + v.idx * 7) % 22);
        return (
          <g key={v.id}>
            {warn && <circle cx={p.x} cy={p.z} r={haloR} fill="none" stroke={c.halo} strokeWidth={2} opacity={0.8} />}
            {alloc && !stopped && <circle cx={p.x} cy={p.z} r={30} fill="none" stroke={c.peel} strokeWidth={2} />}
            <rect
              x={p.x - fw / 2}
              y={p.z - fd / 2}
              width={fw}
              height={fd}
              rx={2}
              fill={sev[key]}
              stroke={c.edge}
              strokeOpacity={0.5}
              strokeDasharray={stopped ? '4 3' : undefined}
            />
            <text x={p.x} y={p.z - fd / 2 - 8} textAnchor="middle" fontFamily="var(--sans)" fontSize={v.kind === 'bar' ? 16 : 14} fontWeight={600} fill={c.edge}>
              <tspan fill={stopped ? c.crowd : sev[key]}>{stopped ? '✕' : severityGlyph(vs?.severity)}</tspan>
              <tspan dx={6}>{v.shortName}</tspan>
              <tspan dx={8} fontFamily="var(--mono)">{waitText(vs)}</tspan>
              {alloc && (
                <tspan dx={10} fontFamily="var(--mono)" fontSize={13} fontWeight={500} fill={c.crowd}>
                  {stopped ? 'oprit' : `țintă ${alloc.claimed + alloc.redeemed}/${alloc.cap}`}
                </tspan>
              )}
            </text>
          </g>
        );
      })}
      {rallies.map((q, i) => {
        const r = q.activeRally;
        const target = r ? VENUE_BY_ID[r.targetVenueId] : undefined;
        if (!r || !target) return null;
        const from = VENUE_BY_ID[q.members[0]?.lastZoneId ?? ''] ?? VENUE_BY_ID['nibiru-arena'];
        const a = toSvg(from.x_m, from.z_m);
        const b = toSvg(target.x_m, target.z_m);
        const mx = (a.x + b.x) / 2;
        const mz = (a.z + b.z) / 2 - 70;
        return (
          <g key={q.squadId}>
            <path d={`M${a.x} ${a.z} Q ${mx} ${mz} ${b.x} ${b.z}`} fill="none" stroke={c.rally} strokeWidth={2} strokeDasharray="6 4" />
            <text x={mx + 12} y={(a.z + b.z) / 2 - 35 + i * 16} textAnchor="start" fontFamily="var(--mono)" fontSize={13} fill={c.rally}>
              Squad · {q.members.length} pers → {target.shortName}
            </text>
          </g>
        );
      })}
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
.qrt-label{position:absolute;left:0;top:0;white-space:nowrap;padding:3px 8px 4px;border-radius:6px;
  background:var(--glass-bg);box-shadow:inset 0 0 0 1px var(--glass-border);font:500 14px/1.25 var(--sans);
  color:var(--ink);will-change:transform;}
.qrt-label-bar{font-size:15px}
.qrt-row{display:flex;align-items:baseline;gap:6px}
.qrt-glyph{font-size:11px}
.qrt-name{font-weight:600;letter-spacing:-0.01em}
.qrt-wait{font-family:var(--mono);font-variant-numeric:tabular-nums;font-weight:600}
.qrt-sub{font:500 13px/1.2 var(--mono);color:var(--muted);margin-top:1px}
.qrt-stage{background:transparent;box-shadow:none;font:500 12px/1 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--muted);padding:0}
.qrt-label-minor{font-size:13px;opacity:.92}
`;

export function NibiruCrowdTwin3D({ state, theme, view, preset, onPresetChange, onFallback, fallbackReason }: TwinProps) {
  return (
    <div className="relative h-full w-full overflow-hidden" style={{ background: 'var(--bg)' }}>
      <style>{LABEL_CSS}</style>
      {view === '3d' ? (
        <SceneBoundary onError={() => onFallback('webgl_error')}>
          <TwinScene3D state={state} theme={theme} preset={preset} onFallback={onFallback} />
        </SceneBoundary>
      ) : (
        <TwinSvg2D state={state} theme={theme} />
      )}

      <div className="pointer-events-none absolute left-4 top-3 z-10 flex items-baseline gap-3">
        <span className="kicker" style={{ fontSize: 13 }}>
          Crowd twin · {view === '3d' ? '3D izometric' : '2D'}
        </span>
        {view === '2d' && fallbackReason && fallbackReason !== 'manual' && (
          <span className="kicker" style={{ fontSize: 13, color: 'var(--build)' }}>
            ▲ {fallbackReason === 'low_fps' ? 'sub 20 fps' : 'WebGL indisponibil'} · trecut automat pe 2D
          </span>
        )}
      </div>

      <div className="absolute bottom-3 left-4 right-4 z-10 flex items-center gap-1.5">
        {view === '3d' &&
          PRESET_LABELS.map((label, i) => (
            <button
              key={label}
              type="button"
              onClick={() => onPresetChange?.(i)}
              className="font-mono-tabular cursor-pointer whitespace-nowrap rounded-md px-2.5 py-1.5"
              style={{
                fontSize: 13,
                border: 0,
                boxShadow: `inset 0 0 0 1px ${preset === i ? 'var(--rule-strong)' : 'var(--rule)'}`,
                background: preset === i ? 'var(--raised-2)' : 'var(--glass-bg)',
                color: preset === i ? 'var(--ink)' : 'var(--muted)',
              }}
            >
              {label}
            </button>
          ))}
        <span className="kicker ml-2 truncate" style={{ fontSize: 12, minWidth: 0 }}>
          ● liber · ▲ se umple · ◆ blocat · ✕ oprit · inel roșu = crește repede · inel verde = țintă
        </span>
      </div>
    </div>
  );
}

export default NibiruCrowdTwin3D;
