import { memo } from 'react';
import { flatToPoints, type SiteModel } from '@/lib/site-model';

/**
 * Real Nibiru site drawn in site metres (x east, z south). The caller wraps it in a
 * transform. Colours come from the --map-* theme tokens.
 */
export interface SiteBackdrop2DProps {
  site: SiteModel;
  /** Beach, Please! festival night: draw the temporary Main Stage and its audience field. */
  festival?: boolean;
  /** Town, roads and coast outside the venue. */
  context?: boolean;
  onStageTap?: (venueId: string) => void;
}

const SURFACE_FILL: Record<string, string> = {
  grass: 'var(--map-grass)',
  terrace: 'var(--map-deck)',
  path: 'var(--map-paving)',
  plaza: 'var(--map-paving)',
  concrete: 'var(--map-paving)',
  sand: 'var(--sand)',
  rail: 'var(--map-road)',
};
const PAD_FILL: Record<string, string> = {
  enclosure: 'var(--sand)',
  padel: 'var(--map-block)',
  basket: 'var(--map-block)',
  rink: 'var(--map-block)',
  track: 'var(--map-deck)',
  camping: 'var(--map-grass)',
  asphalt: 'var(--map-road)',
  concrete: 'var(--map-paving)',
};

function SiteBackdrop2DImpl({ site, festival = false, context = true, onStageTap }: SiteBackdrop2DProps) {
  const fs = site.festival;
  return (
    <g>
      {context && (
        <g>
          {site.sea.map((r, i) => (
            <polygon key={`sea${i}`} points={flatToPoints(r)} fill="var(--sea)" />
          ))}
          {site.beaches.map((r, i) => (
            <polygon key={`b${i}`} points={flatToPoints(r)} fill="var(--sand)" />
          ))}
          {site.roads.map((r, i) => (
            <polyline
              key={`r${i}`}
              points={flatToPoints(r.l)}
              fill="none"
              stroke="var(--map-road)"
              strokeWidth={r.w}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ))}
          {site.rail.map((l, i) => (
            <polyline key={`rl${i}`} points={flatToPoints(l)} fill="none" stroke="var(--map-block-edge)" strokeWidth={2.2} strokeDasharray="6 4" />
          ))}
          {site.context.map((b, i) => (
            <polygon key={`c${i}`} points={flatToPoints(b.r)} fill={b.wreck ? 'var(--map-block-edge)' : 'var(--map-town)'} />
          ))}
          {site.breakwater.map((r, i) => (
            <polygon key={`bw${i}`} points={flatToPoints(r)} fill="var(--map-block)" />
          ))}
        </g>
      )}

      <polygon points={flatToPoints(site.venue)} fill="var(--map-ground)" />
      <polygon points={flatToPoints(site.camping)} fill="var(--map-ground)" />
      {site.surfaces.map((s, i) => (
        <polygon key={`s${i}`} points={flatToPoints(s.r)} fill={SURFACE_FILL[s.k] ?? 'var(--map-paving)'} />
      ))}
      {site.pads.map((p) => (
        <polygon
          key={p.id}
          points={flatToPoints(p.r)}
          fill={PAD_FILL[p.k] ?? 'var(--map-paving)'}
          stroke={p.k === 'enclosure' ? 'var(--map-block-edge)' : undefined}
          strokeWidth={p.k === 'enclosure' ? 0.8 : undefined}
          style={p.id === 'nib-155' && onStageTap ? { cursor: 'pointer' } : undefined}
          onClick={p.id === 'nib-155' && onStageTap ? () => onStageTap('nibiru-arena') : undefined}
        />
      ))}

      {festival && (
        <g>
          <polygon points={flatToPoints(fs.audience)} fill="var(--map-grass)" stroke="var(--map-block-edge)" strokeWidth={0.8} strokeDasharray="3 2" />
          <polygon points={flatToPoints(fs.vip)} fill="var(--map-block)" />
        </g>
      )}

      {site.buildings.map((b) => (
        <polygon key={b.id} points={flatToPoints(b.r)} fill="var(--map-block)" stroke="var(--map-block-edge)" strokeWidth={0.35} />
      ))}
      {site.stages.map((s) => {
        const venueId = s.id === 'nib-189' ? 'nibiru-arena' : s.id === 'nib-350' ? 'center-stage' : null;
        return (
          <polygon
            key={s.id}
            points={flatToPoints(s.r)}
            fill="var(--map-stage)"
            stroke="var(--map-block-edge)"
            strokeWidth={0.4}
            style={venueId && onStageTap ? { cursor: 'pointer' } : undefined}
            onClick={venueId && onStageTap ? () => onStageTap(venueId) : undefined}
          />
        );
      })}
      {festival && <polygon points={flatToPoints(fs.mainStage.r)} fill="var(--map-stage)" stroke="var(--map-block-edge)" strokeWidth={0.5} />}
    </g>
  );
}

export const SiteBackdrop2D = memo(SiteBackdrop2DImpl);
