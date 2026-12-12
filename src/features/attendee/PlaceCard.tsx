import type React from 'react';
import { useEffect } from 'react';
import { Navigation, X } from 'lucide-react';
import type { VenueLiveState } from '@/engine/types';
import { severityColor, severityGlyph } from '@/components/WaitBadge';
import { PLACE_ICON } from './MapPlaces2D';
import { PLACE_KIND_LABEL, PLACE_KIND_LABEL_EN, estimatePlaceWait, type MapPlace } from './place-queues';
import { placeRoute } from './map-route';
import { useFanPrefs } from '@/lib/fan-prefs';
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
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const Icon = PLACE_ICON[place.kind];
  const est = estimatePlaceWait(place, live);
  // Same numbers as the route the map draws to this place.
  const walk = placeRoute(place, from);
  const there = walk.status === 'here';
  const t = useFanPrefs();
  const kind = (t.locale === 'en' ? PLACE_KIND_LABEL_EN : PLACE_KIND_LABEL)[place.kind];
  const d = t.dist(walk.meters);
  return (
    <section className="place-card" role="dialog" aria-label={place.name} style={style}>
      <div className="place-card-head">
        <span className="place-card-icon" aria-hidden="true">
          <Icon size={15} strokeWidth={2.4} />
        </span>
        <div className="place-card-meta">
          <span className="kicker">
            {kind} ·{' '}
            {there ? t.L('ești aici', 'you are here') : <><span className="num">{d} · {walk.mins} min</span> {t.L('pe jos', 'walk')}</>}
          </span>
          <h2 className="place-card-name">{place.name}</h2>
        </div>
        <button type="button" className="qr-btn qr-btn-quiet place-card-close" onClick={onClose} aria-label={t.L('Închide', 'Close')}>
          <X size={18} strokeWidth={2.4} />
        </button>
      </div>
      {est ? (
        <div className="place-card-wait">
          <span className="figure" style={{ color: severityColor(est.severity), fontSize: 30 }}>
            <span aria-hidden="true" style={{ fontSize: 16, marginRight: 6, verticalAlign: 'middle' }}>
              {severityGlyph(est.severity)}
            </span>
            {est.waitMin === 0 ? t.L('Fără coadă', 'No queue') : `${est.waitMin} min`}
          </span>
        </div>
      ) : (
        <p className="place-card-why">{place.kind === 'medical' || place.kind === 'info' || place.kind === 'police' ? t.L('Fără coadă.', 'No queue.') : t.L('Nu avem încă date despre coada din zonă.', 'No queue data for this area yet.')}</p>
      )}
      {onRoute &&
        (there ? (
          <p className="place-card-why">{t.L('Ești chiar lângă: nu e nevoie de traseu.', 'You are right next to it: no route needed.')}</p>
        ) : (
          <>
            <button
              type="button"
              className={`qr-btn ${routed ? 'qr-btn-quiet' : 'qr-btn-primary'} place-card-route`}
              onClick={onRoute}
              aria-pressed={routed}
              aria-label={t.L(`Arată traseul spre ${place.name} (${d})`, `Show the route to ${place.name} (${d})`)}
            >
              <Navigation size={17} strokeWidth={2.2} aria-hidden="true" />
              {routed ? t.L('Traseu afișat pe hartă', 'Route shown on the map') : t.L(`Arată traseul · ${d}`, `Show route · ${d}`)}
            </button>
            {routed && <p className="place-card-why">{t.L('Aleile spre acest loc nu sunt măsurate: linie dreaptă, distanță aproximativă.', 'Paths to this place are not measured: straight line, approximate distance.')}</p>}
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
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const rows = places
    .map((p) => ({ p, est: estimatePlaceWait(p, live) }))
    .sort((a, b) => (a.est?.waitMin ?? 99) - (b.est?.waitMin ?? 99));
  const t = useFanPrefs();
  const n = t.count(places.length, ['loc', 'locuri'], ['place', 'places']);
  return (
    <section className="place-card" role="dialog" aria-label={n} style={style}>
      <div className="place-card-head">
        <div className="place-card-meta">
          <span className="kicker">{t.L('Cea mai scurtă coadă sus', 'Shortest queue on top')}</span>
          <h2 className="place-card-name">{t.L(`${n} aici`, `${n} here`)}</h2>
        </div>
        <button type="button" className="qr-btn qr-btn-quiet place-card-close" onClick={onClose} aria-label={t.L('Închide', 'Close')}>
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
                  {est ? `${severityGlyph(est.severity)} ${est.waitMin === 0 ? t.L('liber', 'free') : `${est.waitMin} min`}` : '–'}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
