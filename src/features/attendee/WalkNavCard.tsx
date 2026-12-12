import { Check, Navigation, X } from 'lucide-react';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import { useWalkNav } from './use-walk-nav';
import { etaMin, navSignal } from './walk-nav';
import './walk-nav.css';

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
}: {
  routeTargetVenueId: string | null;
  userZoneId: string | null;
  isOnline: boolean;
  bottomInsetPx: number;
  onSetZone: (zoneId: string) => void;
}) {
  const { nav, geo, nowMs, start, stop, zoneFix } = useWalkNav({ routeTargetVenueId, userZoneId });
  const bottom = `calc(var(--dock-h, 0px) + ${bottomInsetPx + 10}px)`;
  const target = routeTargetVenueId ? VENUE_BY_ID[routeTargetVenueId] : null;

  if (!nav) {
    if (!target) return null;
    return (
      <button type="button" className="qr-btn qr-btn-primary wn-start" style={{ bottom }} onClick={start}>
        <Navigation size={16} strokeWidth={2.3} aria-hidden="true" />
        Start drum
      </button>
    );
  }

  const dest = VENUE_BY_ID[nav.destId];
  if (nav.status === 'arrived') {
    return (
      <section className="wn-card" style={{ bottom }} aria-label="Navigare">
        <div className="wn-head" role="status">
          <Check size={22} strokeWidth={2.6} aria-hidden="true" style={{ color: 'var(--clear)' }} />
          <div className="wn-main">
            <div className="wn-big">Ai ajuns</div>
            <div className="wn-dest">{dest?.name}</div>
          </div>
          <button type="button" className="qr-btn qr-btn-quiet wn-stop" onClick={stop}>
            Gata
          </button>
        </div>
        <p className="wn-note">Urmărirea locației s-a oprit.</p>
      </section>
    );
  }

  const signal = navSignal(nav, geo, nowMs);
  const origin = VENUE_BY_ID[nav.originZoneId]?.shortName ?? 'punctul de pornire';
  const remaining = Math.round(nav.remainingM);
  const estimateFrom = nav.originAssumed ? `${origin} (poziție neconfirmată)` : origin;
  let note: string;
  let warn = false;
  if (signal === 'live') {
    note = nav.reroutes > 0 ? 'Traseu recalculat după poziția ta.' : 'Pe traseu. Locația rămâne pe telefon.';
  } else if (signal === 'waiting') {
    note = `Se caută semnalul GPS. Estimare de la ${estimateFrom}.`;
  } else if (signal === 'stale') {
    const min = Math.max(1, Math.round((nowMs - (nav.lastFixMs ?? nowMs)) / 60_000));
    note = `Semnal pierdut de ${min} min. Distanța e ultima estimare, nu scade singură.`;
    warn = true;
  } else {
    note = `${signal === 'denied' ? 'Fără acces la locație' : 'Locația nu e disponibilă'}. Estimare de la ${
      nav.lastFixKind ? 'ultima poziție știută' : estimateFrom
    }.`;
    warn = true;
  }
  if (!isOnline && signal !== 'live') note += ' Fără internet: traseul merge offline.';

  return (
    <section className="wn-card" style={{ bottom }} aria-label={`Navigare spre ${dest?.name ?? ''}`}>
      <div className="wn-head">
        <Navigation size={20} strokeWidth={2.4} aria-hidden="true" style={{ color: 'var(--accent)' }} />
        <div className="wn-main">
          <div className="wn-dest">Spre {dest?.name}</div>
          <div className="wn-big num">
            {remaining} m · ~{etaMin(nav.remainingM)} min
          </div>
        </div>
        <button type="button" className="qr-btn qr-btn-primary wn-stop" onClick={stop}>
          <X size={16} strokeWidth={2.4} aria-hidden="true" />
          Oprește
        </button>
      </div>
      <p className="wn-note" data-tone={warn ? 'warn' : undefined}>
        {note}
      </p>
      {signal !== 'live' && (
        <label className="wn-zone">
          <span>Sunt lângă</span>
          <select
            value=""
            onChange={(e) => {
              if (!e.target.value) return;
              zoneFix(e.target.value);
              onSetZone(e.target.value);
            }}
          >
            <option value="">alege locul…</option>
            {NIBIRU_VENUES.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
        </label>
      )}
    </section>
  );
}
