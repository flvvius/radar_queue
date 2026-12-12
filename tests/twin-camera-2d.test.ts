import { describe, expect, it } from 'vitest';
import { MAX_ZOOM, MIN_ZOOM, clampCam, fitCam, panBy, toFrame, viewBoxFor, wheelFactor, zoomAt } from '@/features/ops/twin/camera-2d';

const F = { u0: -330, v0: -350, w: 660, h: 700 };
const W = 900;
const H = 500;

describe('2D twin camera', () => {
  it('fits the whole site frame at zoom 1', () => {
    const [x, y, w, h] = viewBoxFor(F, fitCam(F), W, H);
    expect(w).toBeGreaterThanOrEqual(F.w - 1e-9);
    expect(h).toBeCloseTo(F.h, 6);
    expect(x + w / 2).toBeCloseTo(0, 6);
    expect(y + h / 2).toBeCloseTo(0, 6);
  });

  it('keeps the point under the pointer fixed while zooming', () => {
    const cam = fitCam(F);
    const before = toFrame(F, cam, W, H, 700, 120);
    const z = zoomAt(F, cam, 3, 700, 120, W, H);
    const after = toFrame(F, z, W, H, 700, 120);
    expect(z.k).toBeCloseTo(3, 6);
    expect(after.u).toBeCloseTo(before.u, 6);
    expect(after.v).toBeCloseTo(before.v, 6);
  });

  it('bounds zoom and keeps the site recoverable after a wild pan', () => {
    let cam = zoomAt(F, fitCam(F), 1000, 450, 250, W, H);
    expect(cam.k).toBe(MAX_ZOOM);
    cam = zoomAt(F, cam, 1e-6, 450, 250, W, H);
    expect(cam.k).toBe(MIN_ZOOM);
    cam = panBy(F, cam, 1e6, -1e6, W, H);
    expect(cam.cx).toBe(F.u0);
    expect(cam.cy).toBe(F.v0 + F.h);
    expect(clampCam(F, { cx: NaN, cy: 0, k: NaN })).toEqual({ cx: 0, cy: 0, k: 1 });
  });

  it('turns wheel deltas into a smooth zoom (in for negative deltaY)', () => {
    expect(wheelFactor(-100)).toBeGreaterThan(1);
    expect(wheelFactor(100)).toBeLessThan(1);
    expect(wheelFactor(-3, 1)).toBeCloseTo(wheelFactor(-48), 9);
  });
});
