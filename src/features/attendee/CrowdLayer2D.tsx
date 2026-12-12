import { memo, useMemo } from 'react';
import type { CrowdFeed } from '@/engine/types';
import { SITE_SVG_FRAME } from '@/engine/site-geo.generated';
import { crowdBands } from './crowd-contours';

/**
 * Simulated crowd density for the fan map, drawn in site metres (wrap it in SITE_SVG_TRANSFORM).
 * Smooth iso-bands traced from the density cells (noticeable / busy / packed), so a walkway reads
 * as a strip and a queue as a spot; phone pings draw as small ink dots, never the road or "you" colour.
 */
export interface CrowdLayer2DProps {
  crowd: CrowdFeed;
  /** screen px per attendee SVG unit, keeps the dots a fixed size on screen */
  k: number;
}

const BAND_STYLE = [
  { fill: 'var(--clear-fill)', opacity: 0.2 },
  { fill: 'var(--build-fill)', opacity: 0.3 },
  { fill: 'var(--jam-fill)', opacity: 0.38 },
];

function CrowdLayer2DImpl({ crowd, k }: CrowdLayer2DProps) {
  const { cellM, originX_m, originZ_m, cols, rows, fused, pings } = crowd;
  const bands = useMemo(
    () => crowdBands({ cellM, originX_m, originZ_m, cols, rows, values: fused }),
    [cellM, originX_m, originZ_m, cols, rows, fused],
  );

  // px -> site metres: k px per SVG unit, SITE_SVG_FRAME.scale SVG units per metre
  const m = 1 / Math.max(0.01, k * SITE_SVG_FRAME.scale);
  return (
    <g style={{ pointerEvents: 'none' }} aria-hidden="true">
      {bands.map((b, i) =>
        b.d ? <path key={b.level} d={b.d} fill={BAND_STYLE[i]?.fill} opacity={BAND_STYLE[i]?.opacity} /> : null,
      )}
      <g fill="var(--ink)" stroke="var(--bg)" strokeWidth={0.6 * m} opacity={0.85}>
        {pings.map((p, i) => (
          <circle key={i} cx={p.x_m} cy={p.z_m} r={1.8 * m} />
        ))}
      </g>
    </g>
  );
}

export const CrowdLayer2D = memo(CrowdLayer2DImpl);
