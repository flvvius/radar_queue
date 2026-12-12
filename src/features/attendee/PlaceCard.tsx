import type React from 'react';
import { Navigation, X } from 'lucide-react';
import type { VenueLiveState } from '@/engine/types';
import { severityColor, severityGlyph } from '@/components/WaitBadge';
import { PLACE_ICON } from './MapPlaces2D';
import { PLACE_KIND_LABEL, estimatePlaceWait, type MapPlace } from './place-queues';
import { placeRoute } from './map-route';
import { countRo } from '@/lib/ro-plural';
import './place-card.css';

export interface PlaceCardProps {
  place: MapPlace;
  live: Record<string, VenueLiveState>;
  from: { svgX: number; svgY: number; zoneId: string | null };
  /** True while the map shows the route to this place. */
  routed?: boolean;
  /** Show the walking route to this exact place on the map. */
  onRoute?: () => void;
  onClose: () => void;
  style?: React.CSSProperties;
}

/** Short card for a tapped place: name, wait, how far, and the route there. */
export function PlaceCard({ place, live, from, routed = false, onRoute, onClose, style }: PlaceCardProps) {
  const Icon = PLACE_ICON[place.kind];
  const est = estimatePlaceWait(place, live);
  // Same numbers as the route the map draws to this place.
  const walk = placeRoute(place, from);
  const there = walk.status === 'here';
  return (
    <section className="place-card" role="dialog" aria-label={place.name} style={style}>
      <div className="place-card-head">
        <span className="place-card-icon" aria-hidden="true">
          <Icon size={15} strokeWidth={2.4} />
        </span>
        <div className="place-card-meta">
          <span className="kicker">
            {PLACE_KIND_LABEL[place.kind]} ·{' '}
            {there ? 'ești aici' : <><span className="num">{walk.meters} m · {walk.mins} min</span> pe jos</>}
          </span>
          <h2 className="place-card-name">{place.name}</h2>
        </div>
        <button type="button" className="qr-btn qr-btn-quiet place-card-close" onClick={onClose} aria-label="Închide">
          <X size={18} strokeWidth={2.4} />
        </button>
      </div>
      {est ? (
        <div className="place-card-wait">
          <span className="figure" style={{ color: severityColor(est.severity), fontSize: 30 }}>
            <span aria-hidden="true" style={{ fontSize: 16, marginRight: 6, verticalAlign: 'middle' }}>
              {severityGlyph(est.severity)}
            </span>
            {est.waitMin === 0 ? 'Fără coadă' : `${est.waitMin} min`}
          </span>
        </div>
      ) : (
        <p className="place-card-why">{place.kind === 'medical' || place.kind === 'info' || place.kind === 'police' ? 'Fără coadă.' : 'Nu avem încă date despre coada din zonă.'}</p>
      )}
      {onRoute &&
        (there ? (
          <p className="place-card-why">Ești chiar lângă: nu e nevoie de traseu.</p>
        ) : (
          <>
            <button
              type="button"
              className={`qr-btn ${routed ? 'qr-btn-quiet' : 'qr-btn-primary'} place-card-route`}
              onClick={onRoute}
              aria-pressed={routed}
              aria-label={`Arată traseul spre ${place.name} (${walk.meters} m)`}
            >
              <Navigation size={17} strokeWidth={2.2} aria-hidden="true" />
              {routed ? 'Traseu afișat pe hartă' : `Arată traseul · ${walk.meters} m`}
            </button>
            {routed && <p className="place-card-why">Aleile spre acest loc nu sunt măsurate: linie dreaptă, distanță aproximativă.</p>}
          </>
        ))}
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
    <section className="place-card" role="dialog" aria-label={countRo(places.length, 'loc', 'locuri')} style={style}>
      <div className="place-card-head">
        <div className="place-card-meta">
          <span className="kicker">Cea mai scurtă coadă sus</span>
          <h2 className="place-card-name">{countRo(places.length, 'loc', 'locuri')} aici</h2>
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
                  {est ? `${severityGlyph(est.severity)} ${est.waitMin === 0 ? 'liber' : `${est.waitMin} min`}` : '–'}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
