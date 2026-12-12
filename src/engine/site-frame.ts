import { SITE_SVG_FRAME } from './site-geo.generated.js';

/** Site metres -> attendee map SVG units (portrait 344 x 560, turned like the official poster). */
export function siteToSvgPoint(x: number, z: number): { x: number; y: number } {
  const f = SITE_SVG_FRAME;
  const c = Math.cos(f.rot);
  const s = Math.sin(f.rot);
  const u = x * c - z * s;
  const v = x * s + z * c;
  return { x: (u - f.cu) * f.scale + f.ox, y: (v - f.cv) * f.scale + f.oy };
}
