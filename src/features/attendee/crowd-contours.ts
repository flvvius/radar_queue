/**
 * Filled iso-bands for the fan map's crowd layer, built from the density grid itself.
 * Marching squares over cell centres with linear edge interpolation: the shape follows the
 * cells, so a walkway stays a thin strip, two busy spots stay two spots, and empty or unmeasured
 * space is never painted. Saddles split unless the square's centre is also above the level.
 */
export interface DensityGrid {
  cols: number;
  rows: number;
  cellM: number;
  originX_m: number;
  originZ_m: number;
  /** people/m² per cell, row-major */
  values: ArrayLike<number>;
}

/** Thresholds in people/m²: noticeable, busy, packed. Matches the old cell tints. */
export const CROWD_LEVELS = [0.3, 0.9, 2] as const;

type Pt = [number, number];

/** One SVG path `d` per level (site metres), plus each polygon for tests. */
export function crowdBands(grid: DensityGrid, levels: readonly number[] = CROWD_LEVELS): { level: number; d: string; polygons: Pt[][] }[] {
  const { cols, rows, cellM, originX_m, originZ_m, values } = grid;
  // Pad one zero sample on every side so every band closes inside the grid.
  const W = cols + 2;
  const H = rows + 2;
  const at = (r: number, c: number): number => {
    const rr = r - 1;
    const cc = c - 1;
    if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) return 0;
    const v = values[rr * cols + cc];
    return typeof v === 'number' && v > 0 ? v : 0;
  };
  // Sample (r, c) sits at the centre of grid cell (r-1, c-1).
  const px = (c: number) => originX_m + (c - 0.5) * cellM;
  const pz = (r: number) => originZ_m + (r - 0.5) * cellM;

  return levels.map((level) => {
    const polygons: Pt[][] = [];
    for (let r = 0; r < H - 1; r++) {
      // Fully inside cells in a row merge into one rectangle instead of one square each.
      let runStart = -1;
      const flush = (end: number) => {
        if (runStart < 0) return;
        polygons.push([
          [px(runStart), pz(r)],
          [px(end), pz(r)],
          [px(end), pz(r + 1)],
          [px(runStart), pz(r + 1)],
        ]);
        runStart = -1;
      };
      for (let c = 0; c < W - 1; c++) {
        // corners clockwise: tl, tr, br, bl
        const v0 = at(r, c);
        const v1 = at(r, c + 1);
        const v2 = at(r + 1, c + 1);
        const v3 = at(r + 1, c);
        // Empty cells (most of the site) allocate nothing.
        if (v0 < level && v1 < level && v2 < level && v3 < level) {
          flush(c);
          continue;
        }
        if (v0 >= level && v1 >= level && v2 >= level && v3 >= level) {
          if (runStart < 0) runStart = c;
          continue;
        }
        flush(c);
        const v = [v0, v1, v2, v3];
        const ins = v.map((x) => x >= level);
        const n = ins.filter(Boolean).length;
        const cp: Pt[] = [
          [px(c), pz(r)],
          [px(c + 1), pz(r)],
          [px(c + 1), pz(r + 1)],
          [px(c), pz(r + 1)],
        ];
        const edge = (i: number): Pt => {
          const j = (i + 1) % 4;
          const t = (level - v[i]) / (v[j] - v[i]);
          return [cp[i][0] + (cp[j][0] - cp[i][0]) * t, cp[i][1] + (cp[j][1] - cp[i][1]) * t];
        };
        const saddle = n === 2 && ins[0] === ins[2];
        if (saddle && (v[0] + v[1] + v[2] + v[3]) / 4 < level) {
          // Two separate corners: keep the peaks apart.
          for (let i = 0; i < 4; i++) {
            if (!ins[i]) continue;
            const prev = (i + 3) % 4;
            polygons.push([edge(prev), cp[i], edge(i)]);
          }
          continue;
        }
        const poly: Pt[] = [];
        for (let i = 0; i < 4; i++) {
          const j = (i + 1) % 4;
          if (ins[i]) poly.push(cp[i]);
          if (ins[i] !== ins[j]) poly.push(edge(i));
        }
        polygons.push(poly);
      }
      flush(W - 1);
    }
    const d = polygons
      .map((p) => `M${p.map(([x, z]) => `${x.toFixed(1)} ${z.toFixed(1)}`).join('L')}Z`)
      .join('');
    return { level, d, polygons };
  });
}

/** Shoelace area of the band, m²; for tests and sanity checks. */
export function bandArea(polygons: Pt[][]): number {
  let total = 0;
  for (const p of polygons) {
    let a = 0;
    for (let i = 0; i < p.length; i++) {
      const [x1, z1] = p[i];
      const [x2, z2] = p[(i + 1) % p.length];
      a += x1 * z2 - x2 * z1;
    }
    total += Math.abs(a) / 2;
  }
  return total;
}
