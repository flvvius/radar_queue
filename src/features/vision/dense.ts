import type { Detection } from './count-core';

// Overlap gives small people near a seam a second chance to appear in full.
const offsets = [0, 0.28, 0.56];
export const tiles = offsets.flatMap(x => offsets.map(y => ({ x, y, size: 0.44 })));

export function projectTile(d: Detection, tile: typeof tiles[number]): Detection[] {
  // A cut-off body at an internal edge has an unreliable foot point.
  if ((tile.x && d.x < 0.015) || (tile.y && d.y < 0.015) ||
      (tile.x + tile.size < 1 && d.x + d.width > 0.985) ||
      (tile.y + tile.size < 1 && d.y + d.height > 0.985)) return [];
  return [{
    ...d, x: tile.x + d.x * tile.size, y: tile.y + d.y * tile.size,
    width: d.width * tile.size, height: d.height * tile.size,
  }];
}

/** Non-maximum suppression across views, before counting by foot point. */
export function mergeViews(boxes: Detection[]): Detection[] {
  const kept: Detection[] = [];
  for (const b of boxes.sort((a, b) => b.score - a.score)) {
    if (kept.some(a => {
      const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      const overlap = Math.max(0, w) * Math.max(0, h);
      return overlap > 0.45 * (a.width * a.height + b.width * b.height - overlap);
    })) continue;
    kept.push(b);
  }
  return kept;
}
