import { memo, useMemo } from 'react';
import type { CrowdFeed } from '@/engine/types';
import { SITE_SVG_FRAME } from '@/engine/site-geo.generated';

/**
 * Simulated crowd density for the fan map, drawn in site metres (wrap it in SITE_SVG_TRANSFORM).
 * Cells tint by people/m²; phone pings draw as small ink dots, never the road or "you" colour.
 */
export interface CrowdLayer2DProps {
  crowd: CrowdFeed;
  /** screen px per attendee SVG unit, keeps the dots a fixed size on screen */
  k: number;
}

function CrowdLayer2DImpl({ crowd, k }: CrowdLayer2DProps) {
  const { cellM, originX_m, originZ_m, cols, rows, fused, pings } = crowd;
  const cells = useMemo(() => {
    const out: { x: number; z: number; fill: string; o: number }[] = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const d = fused[r * cols + c] ?? 0;
        if (!(d >= 0.3)) continue;
        out.push({
          x: originX_m + c * cellM,
          z: originZ_m + r * cellM,
          fill: d >= 2 ? 'var(--jam-fill)' : d >= 0.9 ? 'var(--build-fill)' : 'var(--clear-fill)',
          o: Math.min(0.55, 0.22 + d * 0.1),
        });
      }
    }
    return out;
  }, [cellM, originX_m, originZ_m, cols, rows, fused]);

  // px -> site metres: k px per SVG unit, SITE_SVG_FRAME.scale SVG units per metre
  const m = 1 / Math.max(0.01, k * SITE_SVG_FRAME.scale);
  return (
    <g style={{ pointerEvents: 'none' }} aria-hidden="true">
      {cells.map((c) => (
        <rect key={`${c.x},${c.z}`} x={c.x} y={c.z} width={cellM} height={cellM} fill={c.fill} opacity={c.o} shapeRendering="crispEdges" />
      ))}
      <g fill="var(--ink)" stroke="var(--bg)" strokeWidth={0.6 * m} opacity={0.85}>
        {pings.map((p, i) => (
          <circle key={i} cx={p.x_m} cy={p.z_m} r={1.8 * m} />
        ))}
      </g>
    </g>
  );
}

export const CrowdLayer2D = memo(CrowdLayer2DImpl);
