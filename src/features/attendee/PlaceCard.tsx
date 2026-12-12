import type React from 'react';
import { X } from 'lucide-react';
import type { VenueLiveState } from '@/engine/types';
import { VENUE_BY_ID } from '@/engine/nibiru-venues';
import { severityColor, severityGlyph } from '@/components/WaitBadge';
import { PLACE_ICON } from './MapPlaces2D';
import { PLACE_KIND_LABEL, estimatePlaceWait, walkFromSvg, type MapPlace } from './place-queues';
import './place-card.css';

export interface PlaceCardProps {
  place: MapPlace;
  live: Record<string, VenueLiveState>;
  from: { svgX: number; svgY: number };
  onClose: () => void;
  /** Open the measured venue the estimate leans on. */
  onOpenVenue: (venueId: string) => void;
  style?: React.CSSProperties;
}

/** Short card for a tapped place: name, rough wait, how far, and the measured venue nearby. */
export function PlaceCard({ place, live, from, onClose, onOpenVenue, style }: PlaceCardProps) {
  const Icon = PLACE_ICON[place.kind];
  const est = estimatePlaceWait(place, live);
  const walk = walkFromSvg(place, from);
  const basis = est ? VENUE_BY_ID[est.basis.venueId] : undefined;
  return (
    <section className="place-card" role="dialog" aria-label={place.name} style={style}>
      <div className="place-card-head">
        <span className="place-card-icon" aria-hidden="true">
          <Icon size={15} strokeWidth={2.4} />
        </span>
        <div className="place-card-meta">
          <span className="kicker">
            {PLACE_KIND_LABEL[place.kind]} · <span className="num">{walk.meters} m · {walk.mins} min</span> pe jos
          </span>
          <h2 className="place-card-name">{place.name}</h2>
        </div>
        <button type="button" className="qr-btn qr-btn-quiet place-card-close" onClick={onClose} aria-label="Închide">
          <X size={18} strokeWidth={2.4} />
        </button>
      </div>
      {est ? (
        <>
          <div className="place-card-wait">
            <span className="figure" style={{ color: severityColor(est.severity), fontSize: 30 }}>
              <span aria-hidden="true" style={{ fontSize: 16, marginRight: 6, verticalAlign: 'middle' }}>
                {severityGlyph(est.severity)}
              </span>
              {est.waitMin === 0 ? 'Fără coadă' : `~${est.waitMin} min`}
            </span>
            <span className="place-card-tag">Estimare</span>
          </div>
          <p className="place-card-why">
            Fără senzor aici. Estimat după coada măsurată la {basis?.shortName ?? 'locul cel mai apropiat'} ({est.basis.waitMin} min,
            la {est.basis.distM} m).
          </p>
          {basis && (
            <button type="button" className="qr-btn qr-btn-primary place-card-cta" onClick={() => onOpenVenue(basis.id)}>
              Vezi {basis.shortName} · coadă măsurată
            </button>
          )}
        </>
      ) : (
        <p className="place-card-why">{place.kind === 'medical' || place.kind === 'info' || place.kind === 'police' ? 'Fără coadă.' : 'Nu avem încă date despre coada din zonă.'}</p>
      )}
    </section>
  );
}

export interface ClusterCardProps {
  places: MapPlace[];
  live: Record<string, VenueLiveState>;
  onClose: () => void;
  onPick: (place: MapPlace) => void;
  style?: React.CSSProperties;
}

/** Places that sit on the same spot even at full zoom: one row each, with its wait. */
export function ClusterCard({ places, live, onClose, onPick, style }: ClusterCardProps) {
  const rows = places
    .map((p) => ({ p, est: estimatePlaceWait(p, live) }))
    .sort((a, b) => (a.est?.waitMin ?? 99) - (b.est?.waitMin ?? 99));
  return (
    <section className="place-card" role="dialog" aria-label={`${places.length} locuri`} style={style}>
      <div className="place-card-head">
        <div className="place-card-meta">
          <span className="kicker">Estimare · cea mai scurtă coadă sus</span>
          <h2 className="place-card-name">{places.length} locuri aici</h2>
        </div>
        <button type="button" className="qr-btn qr-btn-quiet place-card-close" onClick={onClose} aria-label="Închide">
          <X size={18} strokeWidth={2.4} />
        </button>
      </div>
      <ul className="place-card-list">
        {rows.map(({ p, est }) => {
          const Icon = PLACE_ICON[p.kind];
          return (
            <li key={p.id}>
              <button type="button" className="place-card-row" onClick={() => onPick(p)}>
                <span className="place-card-icon" aria-hidden="true">
                  <Icon size={14} strokeWidth={2.4} />
                </span>
                <span className="place-card-row-name">{p.name}</span>
                <span className="num place-card-row-wait" style={{ color: est ? severityColor(est.severity) : 'var(--body)' }}>
                  {est ? `${severityGlyph(est.severity)} ${est.waitMin === 0 ? 'liber' : `~${est.waitMin} min`}` : '–'}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
