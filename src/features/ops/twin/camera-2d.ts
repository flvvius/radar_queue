/*
 * 2D twin camera (#28): pan and zoom over the fixed site frame of the SVG view.
 *
 * The camera is the centre of the view (cx, cy, in the SVG frame units) and a zoom k,
 * where k = 1 fits the whole site frame in the box ("meet"). Everything on the map is
 * drawn inside one viewBox, so labels, people, cameras, routes and the heatmap stay
 * aligned at any zoom and size. Pure functions: the same input gives the same view.
 */

export interface Frame2D {
  u0: number;
  v0: number;
  w: number;
  h: number;
}

export interface Cam2D {
  cx: number;
  cy: number;
  k: number;
}

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 8;
/** One click on + / − or one key press. */
export const ZOOM_STEP = 1.5;

export function fitCam(f: Frame2D): Cam2D {
  return { cx: f.u0 + f.w / 2, cy: f.v0 + f.h / 2, k: 1 };
}

/** Screen pixels per frame unit for a box of w × h px. */
export function pxPerUnit(f: Frame2D, cam: Cam2D, w: number, h: number): number {
  const base = Math.min(Math.max(1, w) / f.w, Math.max(1, h) / f.h);
  return base * cam.k;
}

/** Zoom within limits; the centre stays on the site frame so the site is always recoverable. */
export function clampCam(f: Frame2D, cam: Cam2D): Cam2D {
  const k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number.isFinite(cam.k) ? cam.k : 1));
  const cx = Math.min(f.u0 + f.w, Math.max(f.u0, Number.isFinite(cam.cx) ? cam.cx : f.u0 + f.w / 2));
  const cy = Math.min(f.v0 + f.h, Math.max(f.v0, Number.isFinite(cam.cy) ? cam.cy : f.v0 + f.h / 2));
  return { cx, cy, k };
}

/** viewBox for a box of w × h px, with the box's own aspect so nothing is letterboxed off-centre. */
export function viewBoxFor(f: Frame2D, cam: Cam2D, w: number, h: number): [number, number, number, number] {
  const s = pxPerUnit(f, cam, w, h);
  const vw = Math.max(1, w) / s;
  const vh = Math.max(1, h) / s;
  return [cam.cx - vw / 2, cam.cy - vh / 2, vw, vh];
}

/** Box pixel (px, py) to frame units. */
export function toFrame(f: Frame2D, cam: Cam2D, w: number, h: number, px: number, py: number): { u: number; v: number } {
  const s = pxPerUnit(f, cam, w, h);
  return { u: cam.cx + (px - w / 2) / s, v: cam.cy + (py - h / 2) / s };
}

/** Zoom by `factor` keeping the frame point under box pixel (px, py) fixed (pointer or pinch centre). */
export function zoomAt(f: Frame2D, cam: Cam2D, factor: number, px: number, py: number, w: number, h: number): Cam2D {
  const at = toFrame(f, cam, w, h, px, py);
  const k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, cam.k * factor));
  const s = pxPerUnit(f, { ...cam, k }, w, h);
  return clampCam(f, { cx: at.u - (px - w / 2) / s, cy: at.v - (py - h / 2) / s, k });
}

/** Move the map with the pointer by (dx, dy) screen pixels. */
export function panBy(f: Frame2D, cam: Cam2D, dx: number, dy: number, w: number, h: number): Cam2D {
  const s = pxPerUnit(f, cam, w, h);
  return clampCam(f, { cx: cam.cx - dx / s, cy: cam.cy - dy / s, k: cam.k });
}

/** Wheel / trackpad delta to a zoom factor (pixel, line or page deltas). */
export function wheelFactor(deltaY: number, deltaMode = 0): number {
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  return Math.exp(-Math.max(-300, Math.min(300, px)) * 0.0022);
}
