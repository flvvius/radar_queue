import { useEffect, useMemo, useRef, type CSSProperties } from 'react';
import { useFocusIfLost } from '@/lib/use-focus-if-lost';
import { Check, Navigation, X } from 'lucide-react';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import { useSiteModel } from '@/lib/use-site-model';
import { accessNote, routeLabel, venueRoute } from './map-route';
import { userLocationFor } from './user-location';
import { useWalkNav } from './use-walk-nav';
import { etaMin, MAX_ACCURACY_M, navSignal } from './walk-nav';
import { useSimBadSignal } from './sim-signal';
import { useFanPrefs } from '@/lib/fan-prefs';
import { JunctionGuide } from './JunctionGuide';
import './walk-nav.css';
import { placeLabel } from '@/engine/place-label';

export interface WalkNavCardProps {
  routeTargetVenueId: string | null;
  userZoneId: string | null;
  isOnline: boolean;
  bottomInsetPx: number;
  onSetZone: (zoneId: string) => void;
  /** Dismiss the active venue route preview and its map line without starting GPS tracking. */
  onClearRoute?: () => void;
  /** True while a started walk is tracking (Start drum); false when it stops, arrives or the card unmounts. */
  onWalkingChange?: (walking: boolean) => void;
}

/**
 * "Start drum" on the current route preview, then the active walk: destination, remaining
 * path metres, ETA and Stop. Kept in its own module so the route summary (#8) can move it.
 */
export function WalkNavCard({
  routeTargetVenueId,
  userZoneId,
  isOnline,
  bottomInsetPx,
  onSetZone,
  onClearRoute,
  onWalkingChange,
}: WalkNavCardProps) {
  const t = useFanPrefs();
  const site = useSiteModel();
  const { nav, geo, accuracyM, nowMs, start, stop, zoneFix, landmarkFix } = useWalkNav({ routeTargetVenueId, userZoneId });
  const simBad = useSimBadSignal();
  const walking = nav?.status === 'walking';
  useEffect(() => {
    onWalkingChange?.(walking);
  }, [walking, onWalkingChange]);
  useEffect(() => () => onWalkingChange?.(false), [onWalkingChange]);
  const bottom = `calc(var(--dock-h, 0px) + ${bottomInsetPx + 10}px)`;
  // --wn-inset lets the max-height subtract the sheet below, so the card's top never slides under the hud.
  const cardStyle = { bottom, '--wn-inset': `${bottomInsetPx}px` } as CSSProperties;
  const target = routeTargetVenueId ? VENUE_BY_ID[routeTargetVenueId] : null;
  const preview = useMemo(
    () => (target ? venueRoute(site, target, userLocationFor(userZoneId)) : null),
    [site, target, userZoneId],
  );
  const previewNote = useMemo(() => (preview ? accessNote(preview, t) : null), [preview, t]);
  // Start, Done and Stop each swap the whole card, pressed button included: keep focus on the card.
  const cardRef = useRef<HTMLElement | null>(null);
  useFocusIfLost(cardRef, [nav?.status ?? 'none']);

  if (!nav) {
    if (!target || !preview) return null;
    const canStart = preview.status !== 'here';
    const clearLabel = t.L('Șterge traseul', 'Clear route');
    return (
      <section
        ref={cardRef}
        tabIndex={-1}
        className="wn-card wn-preview"
        style={cardStyle}
        aria-label={t.L(`Traseu spre ${target.name}`, `Route to ${placeLabel(target.name, 'en')}`)}
      >
        <div className="wn-head wn-preview-head" data-has-start={canStart ? '1' : '0'}>
          <div className="wn-main">
            <div className="wn-dest-row" title={target.name}>
              <Navigation size={13} strokeWidth={2.4} aria-hidden="true" className="wn-dest-icon" />
              <span className="wn-dest">
                {t.L('Spre', 'To')} {placeLabel(target.shortName, t.locale)}
              </span>
            </div>
            <div className="wn-preview-meta num">{routeLabel(preview, t)}</div>
          </div>
          {(canStart || onClearRoute) && (
            <div className="wn-preview-actions" data-has-start={canStart ? '1' : '0'}>
              {canStart && (
                <button type="button" className="qr-btn qr-btn-primary wn-start-btn" onClick={start}>
                  <Navigation size={15} strokeWidth={2.3} aria-hidden="true" />
                  {t.L('Start drum', 'Start walk')}
                </button>
              )}
              {onClearRoute && (
                <button
                  type="button"
                  className="qr-btn qr-btn-quiet wn-clear-btn"
                  onClick={onClearRoute}
                  aria-label={clearLabel}
                  title={clearLabel}
                >
                  <X size={17} strokeWidth={2.4} aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </div>
        {previewNote && <p className="wn-preview-note">{previewNote}</p>}
      </section>
    );
  }

  const dest = VENUE_BY_ID[nav.destId];
  if (nav.status === 'arrived') {
    return (
      <section ref={cardRef} tabIndex={-1} className="wn-card" style={cardStyle} aria-label={t.L('Navigare', 'Navigation')}>
        <div className="wn-head" role="status">
          <Check size={22} strokeWidth={2.6} aria-hidden="true" style={{ color: 'var(--clear)' }} />
          <div className="wn-main">
            <div className="wn-big">{t.L('Ai ajuns', 'You have arrived')}</div>
            <div className="wn-dest">{dest ? placeLabel(dest.name, t.locale) : null}</div>
          </div>
          <button type="button" className="qr-btn qr-btn-quiet wn-stop" onClick={stop}>
            {t.L('Gata', 'Done')}
          </button>
        </div>
        <p className="wn-note">{t.L('Urmărirea locației s-a oprit.', 'Location tracking stopped.')}</p>
      </section>
    );
  }

  const signal = navSignal(nav, geo, nowMs);
  const originShort = VENUE_BY_ID[nav.originZoneId]?.shortName;
  const origin = originShort ? placeLabel(originShort, t.locale) : t.L('punctul de pornire', 'the starting point');
  // Remaining metres stay the navigation's own unit; only the text follows the setting.
  const remaining = t.dist(Math.round(nav.remainingM));
  const estimateFrom = nav.originAssumed ? t.L(`${origin} (poziție neconfirmată)`, `${origin} (position not confirmed)`) : origin;
  let note: string;
  let warn = false;
  // The phone reports how sure each GPS fix is (± metres); worse than MAX_ACCURACY_M never moves the fan.
  const vague = accuracyM !== null && accuracyM > MAX_ACCURACY_M;
  if (vague && geo === 'ok' && signal !== 'denied') {
    note = t.L(
      `GPS imprecis (±${t.dist(accuracyM)}): nu mutăm poziția după o ghicire. Estimare de la ${nav.lastFixKind ? 'ultima poziție sigură' : estimateFrom}.`,
      `Weak GPS (±${t.dist(accuracyM)}): we don't move you on a guess. Estimate from ${nav.lastFixKind ? 'the last reliable position' : estimateFrom}.`,
    );
    warn = true;
  } else if (signal === 'live') {
    if (nav.lastFixKind === 'landmark') {
      note = t.L('Poziție confirmată la reper. Rămâne doar pe telefon.', 'Position confirmed at the landmark. It stays on the phone.');
    } else {
      note =
        nav.reroutes > 0
          ? t.L('Traseu recalculat după poziția ta.', 'Route recalculated from your position.')
          : t.L('Pe traseu. Locația rămâne pe telefon.', 'On route. Your location stays on the phone.');
      if (accuracyM !== null) note += ` GPS ±${t.dist(accuracyM)}.`;
    }
  } else if (signal === 'waiting') {
    note = t.L(`Se caută semnalul GPS. Estimare de la ${estimateFrom}.`, `Looking for GPS. Estimate from ${estimateFrom}.`);
  } else if (signal === 'stale') {
    const min = Math.max(1, Math.round((nowMs - (nav.lastFixMs ?? nowMs)) / 60_000));
    note = t.L(
      `Semnal pierdut de ${min} min. Distanța e ultima estimare, nu scade singură.`,
      `Signal lost ${min} min ago. The distance is the last estimate and will not count down on its own.`,
    );
    warn = true;
  } else if (signal === 'offsite') {
    note = t.L(
      `Telefonul arată că nu ești la festival. Estimare de la ${estimateFrom}.`,
      `Your phone says you are not at the festival. Estimate from ${estimateFrom}.`,
    );
    warn = true;
  } else {
    note = t.L(
      `${signal === 'denied' ? 'Fără acces la locație' : 'Locația nu e disponibilă'}. Estimare de la ${
        nav.lastFixKind ? 'ultima poziție știută' : estimateFrom
      }.`,
      `${signal === 'denied' ? 'No location access' : 'Location unavailable'}. Estimate from ${
        nav.lastFixKind ? 'the last known position' : estimateFrom
      }.`,
    );
    warn = true;
  }
  // Manual re-localisation ("Sunt lângă", "Ce vezi?") stays put unless accurate live GPS is tracking:
  // a manual zone / landmark fix is not GPS, so it no longer hides the controls for STALE_MS (#57).
  const gpsTracking = signal === 'live' && geo === 'ok' && nav.lastFixKind === 'gps' && !vague && !simBad;
  if (!isOnline && signal !== 'live') note += t.L(' Fără internet: traseul merge offline.', ' No internet: the route works offline.');
  if (simBad) note = t.L('Simulare semnal slab. ', 'Weak signal simulation. ') + note;

  return (
    <section ref={cardRef} tabIndex={-1} className="wn-card" style={cardStyle} aria-label={t.L(`Navigare spre ${dest?.name ?? ''}`, `Navigating to ${dest ? placeLabel(dest.name, 'en') : ''}`)}>
      <div className="wn-head">
        <Navigation size={20} strokeWidth={2.4} aria-hidden="true" style={{ color: 'var(--accent-text)', flexShrink: 0 }} />
        <div className="wn-main">
          <div className="wn-dest">{t.L('Spre', 'To')} {dest ? placeLabel(dest.name, t.locale) : null}</div>
          <div className="wn-big num">
            {remaining} · ~{etaMin(nav.remainingM)} min
          </div>
        </div>
        <button type="button" className="qr-btn qr-btn-primary wn-stop" onClick={stop}>
          <X size={16} strokeWidth={2.4} aria-hidden="true" />
          {t.L('Oprește', 'Stop')}
        </button>
      </div>
      <p className="wn-note" data-tone={warn ? 'warn' : undefined}>
        {note}
      </p>
      <JunctionGuide nav={nav} weak={!gpsTracking} isOnline={isOnline} onConfirm={landmarkFix} />
      {!gpsTracking && (
        <label className="wn-zone">
          <span>{t.L('Sunt lângă', 'I am near')}</span>
          <select
            value={nav.lastFixKind === 'zone' ? nav.originZoneId : ''}
            onChange={(e) => {
              if (!e.target.value) return;
              zoneFix(e.target.value);
              onSetZone(e.target.value);
            }}
          >
            <option value="">{t.L('alege locul…', 'pick a place…')}</option>
            {NIBIRU_VENUES.map((v) => (
              <option key={v.id} value={v.id}>
                {placeLabel(v.name, t.locale)}
              </option>
            ))}
          </select>
        </label>
      )}
    </section>
  );
}
