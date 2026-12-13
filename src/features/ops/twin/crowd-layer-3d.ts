/**
 * 3D crowd overlays for the Ops twin: a density heatmap draped on the terrain, the
 * simulated crowd cameras with their view cones, and HTML labels pinned to 3D points.
 *
 * The heatmap is one mesh with a canvas texture. The texture repaints only when the
 * chosen layer's data changes (feedSig), never per frame.
 */
import * as THREE from 'three';
import type { CrowdCamera, CrowdFeed } from '@/engine/types';
import type { HeightFn } from './site-scene';
import { cameraTag, feedSig, headingVec, paintHeatmap, type CrowdLayer } from './crowd-feed';
import { countRo } from '@/lib/ro-plural';

type Track = { geo: <G extends THREE.BufferGeometry>(g: G) => G; mat: <M extends THREE.Material>(m: M) => M; tex: (t: THREE.Texture) => void };

/* ----------------------------------------------------------- anchored labels */

export interface AnchoredLabel {
  el: HTMLDivElement;
  at: THREE.Vector3;
  visible: boolean;
  /** Hide when the camera is farther than this (metres); keeps the overview readable. */
  maxDist?: number;
  /** Hang the label under its point instead of above it. */
  below?: boolean;
}

const lastTransform = new WeakMap<HTMLElement, string>();

/**
 * Writes a label's position and opacity only when they changed (a still camera writes
 * nothing). Returns true when it wrote, so the caller knows the labels moved.
 */
export function moveLabel(el: HTMLElement, transform: string | null, opacity: '0' | '1'): boolean {
  let wrote = false;
  if (transform !== null && lastTransform.get(el) !== transform) {
    lastTransform.set(el, transform);
    el.style.transform = transform;
    wrote = true;
  }
  if (el.style.opacity !== opacity) {
    el.style.opacity = opacity;
    wrote = true;
  }
  return wrote;
}

/** Positions HTML labels over 3D points; hides those behind the camera or off screen. Returns true if any moved. */
export function placeLabels(labels: AnchoredLabel[], camera: THREE.Camera, w: number, h: number, tmp: THREE.Vector3): boolean {
  let moved = false;
  for (const l of labels) {
    if (!l.visible) {
      if (moveLabel(l.el, null, '0')) moved = true;
      continue;
    }
    const near = l.maxDist === undefined || camera.position.distanceTo(l.at) < l.maxDist;
    tmp.copy(l.at).project(camera);
    const lx = (tmp.x * 0.5 + 0.5) * w;
    const ly = (-tmp.y * 0.5 + 0.5) * h;
    const on = near && tmp.z < 1 && lx > -60 && lx < w + 60 && ly > -30 && ly < h + 40;
    if (moveLabel(l.el, `translate(${lx.toFixed(1)}px, ${ly.toFixed(1)}px) translate(-50%, ${l.below ? '6px' : '-100%'})`, on ? '1' : '0')) moved = true;
  }
  return moved;
}

/**
 * Hides labels that would overlap one placed earlier. Pass them most important
 * first (bars before places before cameras). It reads layout, so call it before any
 * style write in a frame (the previous frame's layout is then still clean) and only
 * at a throttled cadence, never right after moving labels.
 */
export function declutterLabels(els: HTMLElement[], blockers: (Element | null)[] = [], pad = 3) {
  // Opaque HUD cards over the map count as taken space: a label under one would only peek out.
  const shown: DOMRect[] = blockers.filter((b): b is Element => !!b).map((b) => b.getBoundingClientRect());
  const rects = els.map((el) => (el.style.opacity === '0' ? null : el.getBoundingClientRect()));
  els.forEach((el, i) => {
    const r = rects[i];
    if (!r || r.width === 0) return;
    const hit = shown.some(
      (o) => r.left < o.right + pad && r.right > o.left - pad && r.top < o.bottom + pad && r.bottom > o.top - pad,
    );
    // A class, toggled only on change: writing inline opacity here would restart its fade every frame.
    el.classList.toggle('qrt-hide', hit);
    if (!hit) shown.push(r);
  });
}

/* ------------------------------------------------------------------- heatmap */

export interface CrowdLayer3D {
  group: THREE.Group;
  /** Applies a feed + layer; repaints the texture only if the data changed. */
  update(feed: CrowdFeed, layer: CrowdLayer): void;
  setColors(ink: string): void;
  cameraLabels: AnchoredLabel[];
  /** Frees the geometries this layer rebuilt at runtime (tracked ones go with the scene). */
  dispose(): void;
}

export function createCrowdLayer3D(H: HeightFn, track: Track, labelLayer: HTMLElement): CrowdLayer3D {
  const group = new THREE.Group();
  const canvas = document.createElement('canvas');
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  track.tex(texture);
  const heatMat = track.mat(
    new THREE.MeshBasicMaterial({
      map: texture,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -6,
      polygonOffsetUnits: -10,
    }),
  );
  let heatMesh: THREE.Mesh | null = null;
  let gridSig = '';
  let paintedSig = '';

  const buildHeatMesh = (feed: CrowdFeed) => {
    const W = feed.cols * feed.cellM;
    const D = feed.rows * feed.cellM;
    const segX = Math.max(2, Math.min(160, Math.round(W / 8)));
    const segZ = Math.max(2, Math.min(160, Math.round(D / 8)));
    const g = new THREE.PlaneGeometry(W, D, segX, segZ);
    g.rotateX(-Math.PI / 2); // plane now lies in x/z; +v (uv) points to -z (north)
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    const uv = g.getAttribute('uv') as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i) + feed.originX_m + W / 2;
      const z = pos.getZ(i) + feed.originZ_m + D / 2;
      pos.setXYZ(i, x, H(x, z) + 0.75, z);
      uv.setXY(i, (x - feed.originX_m) / W, 1 - (z - feed.originZ_m) / D);
    }
    g.computeBoundingSphere();
    if (heatMesh) {
      group.remove(heatMesh);
      heatMesh.geometry.dispose();
    }
    heatMesh = new THREE.Mesh(g, heatMat);
    heatMesh.renderOrder = 3;
    group.add(heatMesh);
  };

  /* cameras */
  const camGroup = new THREE.Group();
  group.add(camGroup);
  const fanMat = track.mat(new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.14, depthWrite: false, side: THREE.DoubleSide }));
  const edgeMat = track.mat(new THREE.LineBasicMaterial({ transparent: true, opacity: 0.7 }));
  const bodyMat = track.mat(new THREE.MeshLambertMaterial({ color: '#202024' }));
  const poleGeo = track.geo(new THREE.CylinderGeometry(0.25, 0.3, 6, 6));
  poleGeo.translate(0, 3, 0);
  const headGeo = track.geo(new THREE.BoxGeometry(1.4, 1.1, 2.2));
  const cameraLabels: AnchoredLabel[] = [];
  let camSig = '';
  const camGeos: THREE.BufferGeometry[] = [];

  const buildCameras = (cams: CrowdCamera[]) => {
    camGroup.clear();
    for (const g of camGeos) g.dispose();
    camGeos.length = 0;
    for (const l of cameraLabels) l.el.remove();
    cameraLabels.length = 0;
    for (const c of cams) {
      const base = H(c.x_m, c.z_m);
      const fov = (Math.max(5, Math.min(170, c.fovDeg)) * Math.PI) / 180;
      const head = (c.headingDeg * Math.PI) / 180;
      // CircleGeometry angles run from +x towards +y; after rotateX(-90°) +y becomes -z.
      const fan = new THREE.CircleGeometry(c.rangeM, 20, Math.PI / 2 - head - fov / 2, fov);
      fan.rotateX(-Math.PI / 2);
      const p = fan.getAttribute('position') as THREE.BufferAttribute;
      for (let i = 0; i < p.count; i++) {
        const x = p.getX(i) + c.x_m;
        const z = p.getZ(i) + c.z_m;
        p.setXYZ(i, x, H(x, z) + 1.1, z);
      }
      camGeos.push(fan);
      const fanMesh = new THREE.Mesh(fan, fanMat);
      fanMesh.renderOrder = 4;
      camGroup.add(fanMesh);
      // outline: apex -> arc -> apex
      const pts: THREE.Vector3[] = [new THREE.Vector3(c.x_m, base + 1.2, c.z_m)];
      for (let k = 0; k <= 20; k++) {
        const a = head - fov / 2 + (fov * k) / 20;
        const v = headingVec((a * 180) / Math.PI);
        const x = c.x_m + v.x * c.rangeM;
        const z = c.z_m + v.z * c.rangeM;
        pts.push(new THREE.Vector3(x, H(x, z) + 1.2, z));
      }
      pts.push(pts[0].clone());
      const line = new THREE.BufferGeometry().setFromPoints(pts);
      camGeos.push(line);
      const outline = new THREE.Line(line, edgeMat);
      outline.renderOrder = 4;
      camGroup.add(outline);
      const pole = new THREE.Mesh(poleGeo, bodyMat);
      pole.position.set(c.x_m, base, c.z_m);
      const headMesh = new THREE.Mesh(headGeo, bodyMat);
      headMesh.position.set(c.x_m, base + 6.4, c.z_m);
      headMesh.rotation.y = -head;
      camGroup.add(pole, headMesh);

      const el = document.createElement('div');
      el.className = 'qrt-cam';
      el.title = `${c.label}: ${countRo(c.count, 'persoană', 'persoane')} în cadru (simulat)`;
      labelLayer.append(el);
      cameraLabels.push({ el, at: new THREE.Vector3(c.x_m, base + 1, c.z_m), visible: true, below: true });
    }
  };

  return {
    group,
    cameraLabels,
    update(feed, layer) {
      const gs = `${feed.cols}x${feed.rows}|${feed.cellM}|${feed.originX_m},${feed.originZ_m}`;
      if (gs !== gridSig) {
        gridSig = gs;
        buildHeatMesh(feed);
        paintedSig = '';
      }
      if (heatMesh) heatMesh.visible = layer !== 'off';
      const sig = feedSig(feed, layer);
      if (layer !== 'off' && sig !== paintedSig) {
        paintedSig = sig;
        if (paintHeatmap(canvas, feed, layer)) texture.needsUpdate = true;
      }
      const cs = feed.cameras.map((c) => `${c.id}:${c.x_m},${c.z_m},${c.headingDeg},${c.fovDeg},${c.rangeM}`).join('|');
      if (cs !== camSig) {
        camSig = cs;
        buildCameras(feed.cameras);
      }
      const showCams = layer !== 'phone' && layer !== 'off';
      camGroup.visible = showCams;
      feed.cameras.forEach((c, i) => {
        const l = cameraLabels[i];
        if (!l) return;
        l.visible = showCams;
        const text = cameraTag(c);
        if (l.el.textContent !== text) {
          l.el.textContent = text;
          l.el.title = `${c.label}: ${countRo(c.count, 'persoană', 'persoane')} în cadru (simulat)`;
        }
      });
    },
    dispose() {
      heatMesh?.geometry.dispose();
      for (const g of camGeos) g.dispose();
      for (const l of cameraLabels) l.el.remove();
    },
    setColors(ink) {
      fanMat.color.set(ink);
      edgeMat.color.set(ink);
    },
  };
}
