import type React from 'react';
import { memo, useEffect, useMemo, useRef } from 'react';
import { Navigation, X } from 'lucide-react';
import type { VenueLiveState } from '@/engine/types';
import { severityColor, severityGlyph } from '@/components/WaitBadge';
import { PLACE_ICON } from './MapPlaces2D';
import { PLACE_KIND_LABEL, PLACE_KIND_LABEL_EN, estimatePlaceWait, placeName, type MapPlace } from './place-queues';
import { accessNote, placeRoute } from './map-route';
import { useFanPrefs } from '@/lib/fan-prefs';
import { useFocusIfLost } from '@/lib/use-focus-if-lost';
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

/** Escape closes; one window listener for the card's life, whatever onClose the parent passes. */
function useEscape(onClose: () => void) {
  const ref = useRef(onClose);
  ref.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') ref.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

/** Short card for a tapped place: name, wait, how far, and the route there. */
export const PlaceCard = memo(function PlaceCard({ place, live, from, routed = false, onRoute, onClose, style }: PlaceCardProps) {
  useEscape(onClose);
  const Icon = PLACE_ICON[place.kind];
  const est = estimatePlaceWait(place, live);
  // Same numbers as the route the map draws to this place.
  const walk = placeRoute(place, from);
  const there = walk.status === 'here';
  const t = useFanPrefs();
  const kind = (t.locale === 'en' ? PLACE_KIND_LABEL_EN : PLACE_KIND_LABEL)[place.kind];
  // "~" when the map can only draw a straight guess, as on the route pill (routeLabel).
  const d = `${walk.status === 'straight' ? '~' : ''}${t.dist(walk.meters)}`;
  // Opening the card (or «Arată traseul», which swaps itself for a note) must not drop focus to the page.
  const closeRef = useRef<HTMLButtonElement>(null);
  useFocusIfLost(closeRef, [place.id, routed]);
  return (
    <section className="place-card" role="dialog" aria-label={placeName(place.name, t)} style={style}>
      <div className="place-card-head">
        <span className="place-card-icon" aria-hidden="true">
          <Icon size={15} strokeWidth={2.4} />
        </span>
        <div className="place-card-meta">
          <span className="kicker">
            {kind} ·{' '}
            {there ? t.L('ești aici', 'you are here') : <><span className="num">{d} · {walk.mins} min</span> {t.L('pe jos', 'walk')}</>}
          </span>
          <h2 className="place-card-name">{placeName(place.name, t)}</h2>
        </div>
        <button ref={closeRef} type="button" className="qr-btn qr-btn-quiet place-card-close" onClick={onClose} aria-label={t.L('Închide', 'Close')}>
          <X size={18} strokeWidth={2.4} />
        </button>
      </div>
      {est ? (
        <div className="place-card-wait">
          <span className="figure" style={{ color: severityColor(est.severity), fontSize: 30 }}>
            <span aria-hidden="true" style={{ fontSize: 16, marginRight: 6, verticalAlign: 'middle' }}>
              {severityGlyph(est.severity)}
            </span>
            {/* no sensor here: "~" like the queue list and the map pills */}
            ~{est.waitMin} min
          </span>
          <span className="place-card-est">{t.L('estimat', 'estimated')}</span>
        </div>
      ) : place.kind === 'medical' || place.kind === 'info' || place.kind === 'police' ? null : (
        /* emergency and info points are not tracked: no claim about their queue */
        <p className="place-card-why">{t.L('Nu avem încă date despre coada din zonă.', 'No queue data for this area yet.')}</p>
      )}
      {/* "ești aici" in the kicker already says no route is needed */}
      {onRoute &&
        !there &&
        (routed ? (
          <>
            {/* nothing to clear from here: say it, don't offer a button that does nothing */}
            <p className="place-card-why place-card-routed" role="status">
              <Navigation size={15} strokeWidth={2.2} aria-hidden="true" />
              {t.L('Traseu afișat pe hartă', 'Route shown on the map')}
            </p>
            {accessNote(walk, t) && <p className="place-card-why">{accessNote(walk, t)}</p>}
          </>
        ) : (
          <>
            <button
              type="button"
              className="qr-btn qr-btn-primary place-card-route"
              onClick={onRoute}
              aria-label={t.L(`Arată traseul spre ${place.name} (${d})`, `Show the route to ${placeName(place.name, t)} (${d})`)}
            >
              <Navigation size={17} strokeWidth={2.2} aria-hidden="true" />
              {t.L(`Arată traseul · ${d}`, `Show route · ${d}`)}
            </button>
          </>
        ))}
    </section>
  );
});

export interface ClusterCardProps {
  places: MapPlace[];
  live: Record<string, VenueLiveState>;
  onClose: () => void;
  onPick: (place: MapPlace) => void;
  style?: React.CSSProperties;
}

/** Places that sit on the same spot even at full zoom: one row each, with its wait. */
export const ClusterCard = memo(function ClusterCard({ places, live, onClose, onPick, style }: ClusterCardProps) {
  useEscape(onClose);
  const rows = useMemo(
    () =>
      places
        .map((p) => ({ p, est: estimatePlaceWait(p, live) }))
        .sort((a, b) => (a.est?.waitMin ?? 99) - (b.est?.waitMin ?? 99)),
    [places, live],
  );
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
                <span className="place-card-row-name">{placeName(p.name, t)}</span>
                <span className="num place-card-row-wait" style={{ color: est ? severityColor(est.severity) : 'var(--body)' }}>
                  {est ? `${severityGlyph(est.severity)} ${est.waitMin === 0 ? t.L('liber', 'no queue') : `~${est.waitMin} min`}` : '–'}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
});
