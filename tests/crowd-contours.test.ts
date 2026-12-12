import { describe, expect, it } from 'vitest';
import { bandArea, crowdBands } from '../src/features/attendee/crowd-contours';

const COLS = 12;
const ROWS = 8;
const CELL = 10;
function grid(set: (r: number, c: number) => number) {
  const values = Array.from({ length: COLS * ROWS }, (_, i) => set(Math.floor(i / COLS), i % COLS));
  return { cols: COLS, rows: ROWS, cellM: CELL, originX_m: 0, originZ_m: 0, values };
}
function inside(polys: [number, number][][], x: number, z: number): boolean {
  let hit = false;
  for (const p of polys) {
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
      const [xi, zi] = p[i];
      const [xj, zj] = p[j];
      if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) hit = !hit;
    }
  }
  return hit;
}
const centre = (r: number, c: number): [number, number] => [(c + 0.5) * CELL, (r + 0.5) * CELL];

describe('crowd bands from the density grid', () => {
  it('empty or sparse grid paints nothing beyond the busy cell', () => {
    expect(crowdBands(grid(() => 0)).every((b) => b.d === '')).toBe(true);
    const [low, , packed] = crowdBands(grid((r, c) => (r === 3 && c === 4 ? 3 : 0)));
    expect(inside(low.polygons, ...centre(3, 4))).toBe(true);
    expect(inside(low.polygons, ...centre(3, 6))).toBe(false);
    expect(bandArea(low.polygons)).toBeLessThan(CELL * CELL * 2);
    expect(packed.d).not.toBe('');
  });

  it('a one-cell walkway stays a narrow strip', () => {
    const [low] = crowdBands(grid((r, c) => (r === 4 && c >= 1 && c <= 10 ? 1 : 0)));
    expect(inside(low.polygons, ...centre(4, 5))).toBe(true);
    expect(inside(low.polygons, ...centre(3, 5))).toBe(false);
    expect(inside(low.polygons, ...centre(5, 5))).toBe(false);
  });

  it('two peaks with a gap stay two peaks (also on the diagonal)', () => {
    const [low] = crowdBands(grid((r, c) => ((r === 3 && c === 2) || (r === 3 && c === 6) ? 2.5 : 0)));
    expect(inside(low.polygons, ...centre(3, 2))).toBe(true);
    expect(inside(low.polygons, ...centre(3, 6))).toBe(true);
    expect(inside(low.polygons, ...centre(3, 4))).toBe(false);
    const [diag] = crowdBands(grid((r, c) => ((r === 2 && c === 2) || (r === 3 && c === 3) ? 0.5 : 0)));
    expect(inside(diag.polygons, 30, 30)).toBe(false);
  });
});
