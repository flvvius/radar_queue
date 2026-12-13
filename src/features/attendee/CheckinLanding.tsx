import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Check, ChevronLeft, ChevronRight, CloudOff, Loader2, MapPin, ShieldAlert } from 'lucide-react';
import { NIBIRU_VENUES, VENUE_BY_ID, walkMetersBetween, walkMinBetween } from '@/engine/nibiru-venues';
import { WaitBadge } from '@/components/WaitBadge';
import { useRadar } from '@/lib/radar-client';
import { postToHost } from '@/lib/host-bridge';
import { formatAge } from './fan-format';
import { useFanPrefs } from '@/lib/fan-prefs';
import { zoneText } from '@/engine/place-label';
import { placeName } from './place-queues';

/** zoneLabel carries a walk from BAR 13, not from the fan: drop it. */
const dropDistance = (label: string) => label.split(' · ').filter((p) => !/^\d+ m$/.test(p)).join(' · ');

export interface CheckinLandingProps {
  zoneId: string;
  /** Poster id from the printed QR (?p=) */
  posterId: string | null;
  /** Poster signature from the printed QR (?s=) */
  sig: string | null;
  squadId?: string | null;
  onCheckedIn: (zoneId: string) => void;
  /** Where the normal return goes: the Cozi list the scan started from, or the map for an outside link. */
  backTarget: 'queues' | 'map';
  /** Normal return (top back button, and the finish button when the scan started in Cozi). */
  onBack: () => void;
  /** Explicit map action: open the map on this venue. */
  onShowOnMap: (focusVenueId?: string) => void;
}

type RecordState = 'idle' | 'sending' | 'recorded' | 'queued' | 'failed' | 'invalid';

/**
 * Landing for /z/:zoneId poster scans. Verifies the poster signature, records the
 * check-in (or queues it in the offline outbox) once, then shows the zone's wait and
 * the quietest alternative.
 */
export function CheckinLanding({
  zoneId,
  posterId,
  sig,
  squadId,
  onCheckedIn,
  backTarget,
  onBack,
  onShowOnMap,
}: CheckinLandingProps) {
  const t = useFanPrefs();
  const fromQueues = backTarget === 'queues';
  const { state, sendCheckin, isOnline, offlineAgeSec } = useRadar();
  const venue = VENUE_BY_ID[zoneId] ?? null;
  // The poster secret lives on the server: here we only check the link is complete.
  // The server rejects a bad signature (BAD_SIGNATURE) when the Check-in arrives.
  const sigValid = Boolean(venue && posterId && sig && /^[A-Za-z0-9_-]{6,}$/.test(sig));
  const [rec, setRec] = useState<RecordState>(sigValid ? 'idle' : 'invalid');
  const sentRef = useRef<string | null>(null);
  // «Încearcă din nou» after a failure bumps this, so the same poster is sent once more.
  const [attempt, setAttempt] = useState(0);
  // Why a check-in was queued, fixed when it happened: the network coming back later must not
  // turn «no connection» into «server busy».
  const onlineRef = useRef(isOnline);
  onlineRef.current = isOnline;
  const [queuedOnline, setQueuedOnline] = useState(false);

  useEffect(() => {
    if (!sigValid || !posterId || !sig) {
      setRec('invalid');
      return;
    }
    const key = `${zoneId}|${posterId}|${sig}|${attempt}`;
    if (sentRef.current === key) return;
    sentRef.current = key;
    setRec('sending');
    sendCheckin(zoneId, { posterId, sig, squadId: squadId ?? undefined, source: 'qr_poster' })
      .then((res) => {
        if (!res.ok) {
          setRec(res.error === 'BAD_SIGNATURE' ? 'invalid' : 'failed');
          return;
        }
        setQueuedOnline(onlineRef.current);
        setRec(res.queuedOffline ? 'queued' : 'recorded');
        onCheckedIn(zoneId);
        postToHost({ type: 'qr:checkin', payload: { zoneId, source: 'qr_poster', ts: Date.now() } });
      })
      .catch(() => setRec('failed'));
  }, [sigValid, zoneId, posterId, sig, squadId, sendCheckin, onCheckedIn, attempt]);

  const live = state?.venues ?? {};
  const here = venue ? live[venue.id] : undefined;

  // Quietest open alternative of the same kind (bars may swap with any target bar)
  const alternative = useMemo(() => {
    if (!venue) return null;
    const candidates = NIBIRU_VENUES.filter(
      (v) =>
        v.id !== venue.id &&
        v.kind !== 'stage' &&
        (venue.kind === 'stage' ? v.kind === 'bar' : v.kind === venue.kind),
    )
      .map((v) => ({ v, st: live[v.id] }))
      .filter((x) => x.st && x.st.opStatus === 'open' && x.st.severity !== 'paused' && x.st.severity !== 'outage')
      .sort((a, b) => {
        const wa = (a.st?.effectiveWaitMin ?? 99) + walkMinBetween(venue.id, a.v.id);
        const wb = (b.st?.effectiveWaitMin ?? 99) + walkMinBetween(venue.id, b.v.id);
        return wa - wb;
      });
    const best = candidates[0];
    if (!best) return null;
    // A closed or paused bar here is no reason to stay: any open alternative wins.
    const hereServing = !here || (here.opStatus === 'open' && here.severity !== 'paused' && here.severity !== 'outage');
    const hereWait = hereServing ? (here?.effectiveWaitMin ?? 0) : Infinity;
    const walkMin = walkMinBetween(venue.id, best.v.id);
    // Only suggest it when walking there still saves time
    if (venue.kind !== 'stage' && (best.st?.effectiveWaitMin ?? 99) + walkMin >= hereWait) return null;
    return {
      venue: best.v,
      st: best.st!,
      walkM: walkMetersBetween(venue.id, best.v.id),
      walkMin,
    };
  }, [venue, live, here]);

  // Hero state: bold title and a short status line with its icon.
  const statusLine = (() => {
    switch (rec) {
      case 'sending':
        return { Icon: Loader2, spin: true, text: t.L('Se înregistrează…', 'Checking in…'), color: 'var(--accent-text)', tint: 'var(--fill)' };
      case 'recorded':
        return { Icon: Check, spin: false, text: t.L('Check-in înregistrat', 'Checked in'), color: 'var(--clear)', tint: 'var(--clear-bg)' };
      case 'queued':
        return {
          Icon: CloudOff,
          spin: false,
          // Online but the server refused (busy, 5xx) lands in the same outbox: don't blame the signal.
          text: queuedOnline
            ? t.L('Serverul e ocupat · check-in salvat, se trimite singur', 'Server busy · check-in saved, it goes out by itself')
            : t.L('Fără conexiune · check-in salvat, se trimite când revine rețeaua', 'No connection · check-in saved, it goes out when you are back online'),
          color: 'var(--build)',
          tint: 'var(--build-bg)',
        };
      case 'failed':
        return {
          Icon: CloudOff,
          spin: false,
          text: t.L('Nu am putut înregistra check-in-ul', 'We could not record the check-in'),
          color: 'var(--jam)',
          tint: 'var(--jam-bg)',
        };
      case 'invalid':
        return {
          Icon: ShieldAlert,
          spin: false,
          text: t.L('Poster nerecunoscut · check-in-ul nu a fost înregistrat', 'Unknown poster · no check-in recorded'),
          color: 'var(--build)',
          tint: 'var(--build-bg)',
        };
      default:
        return { Icon: MapPin, spin: false, text: '', color: 'var(--accent-text)', tint: 'var(--fill)' };
    }
  })();
  const HeroIcon = statusLine.Icon;

  return (
    <div
      className="no-scrollbar qa-scroll"
      style={{
        position: 'absolute',
        inset: 0,
        overflowY: 'auto',
        background: 'transparent',
        padding: 'calc(var(--head-h) + 12px) 16px calc(var(--dock-h) + 16px)',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <div>
        <button
          type="button"
          onClick={onBack}
          className="qr-btn qr-btn-quiet"
          style={{ height: 44, padding: '0 14px 0 8px', fontSize: 15, color: 'var(--accent-text)' }}
        >
          <ChevronLeft size={20} strokeWidth={2.4} aria-hidden="true" />
          {fromQueues ? t.L('Cozi', 'Queues') : t.L('Hartă', 'Map')}
        </button>
      </div>

      {/* Hero confirmation */}
      <div
        className="animate-fade-up"
        style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', textAlign: 'left', padding: '24px 0 0' }}
      >
        <div className="kicker">
          {venue ? `${t.L('Check-in la poster', 'Poster check-in')} · ${zoneText(dropDistance(venue.zoneLabel), t.locale)}` : t.L('Check-in la poster', 'Poster check-in')}
        </div>
        <h1 className="text-display" style={{ margin: '6px 0 0', fontSize: 40, color: 'var(--ink)', textWrap: 'balance' }}>
          {venue ? placeName(venue.shortName, t) : t.L('Zonă necunoscută', 'Unknown zone')}
        </h1>
        {statusLine.text && (
          <div
            role="status"
            style={{
              marginTop: 10,
              maxWidth: 420,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 16,
              fontWeight: 600,
              lineHeight: 1.4,
              color: statusLine.color,
            }}
          >
            {/* Status icon inline with its text, no tinted tile (DESIGN.md: no AI tells) */}
            <HeroIcon size={18} strokeWidth={2.4} aria-hidden="true" style={{ flexShrink: 0 }} className={statusLine.spin ? 'animate-spin' : undefined} />
            {statusLine.text}
          </div>
        )}
        {rec === 'failed' && (
          <button type="button" className="qr-btn qr-btn-quiet" style={{ marginTop: 10, height: 44 }} onClick={() => setAttempt((n) => n + 1)}>
            {t.L('Încearcă din nou', 'Try again')}
          </button>
        )}
      </div>

      {venue && (venue.kind !== 'stage' || alternative) && (
        <div className="group" style={{ marginTop: 28, flexShrink: 0 }}>
          {/* This zone's wait (a stage has no queue of its own) */}
          {venue.kind !== 'stage' && (
            <div
              style={{
                padding: '14px 16px',
                display: 'grid',
                gridTemplateColumns: '1fr auto',
                alignItems: 'center',
                gap: 12,
              }}
            >
              <div>
                <div style={{ fontSize: 16, fontWeight: 600, color: 'var(--ink)' }}>{t.L('Coada aici acum', 'Queue here now')}</div>
                <div className="num" style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2 }}>
                  {isOnline ? 'Live' : t.L(`Fără conexiune · date de acum ${formatAge(offlineAgeSec)}`, `No connection · data from ${formatAge(offlineAgeSec)} ago`)}
                </div>
              </div>
              {here ? (
                <WaitBadge
                  waitMin={here.effectiveWaitMin}
                  severity={here.severity}
                  velocity={here.waitVelocityPerMin}
                  isOfflineEstimate={here.isOfflineEstimate}
                />
              ) : (
                <span style={{ fontSize: 14, color: 'var(--muted)' }}>
                  {t.L('Fără date', 'No data')}
                </span>
              )}
            </div>
          )}

          {/* Quietest alternative */}
          {alternative ? (
            <button
              type="button"
              onClick={() => onShowOnMap(alternative.venue.id)}
              style={{
                width: '100%',
                textAlign: 'left',
                background: 'transparent',
                border: 0,
                padding: '14px 12px 14px 16px',
                display: 'grid',
                gridTemplateColumns: '1fr auto auto',
                alignItems: 'center',
                gap: 8,
                cursor: 'pointer',
                color: 'inherit',
                font: 'inherit',
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div className="kicker" style={{ marginBottom: 3 }}>
                  {venue.kind === 'stage' ? t.L('Cel mai liber bar din apropiere', 'Least busy bar nearby') : t.L('Cea mai liberă alternativă', 'Least busy alternative')}
                </div>
                <div style={{ fontSize: 16, fontWeight: 600, color: 'var(--ink)' }}>{placeName(alternative.venue.shortName, t)}</div>
                <div className="num" style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2 }}>
                  {t.dist(alternative.walkM)} · {alternative.walkMin} min {t.L('pe jos', 'walk')}
                </div>
              </div>
              <WaitBadge
                waitMin={alternative.st.effectiveWaitMin}
                severity={alternative.st.severity}
                velocity={alternative.st.waitVelocityPerMin}
                isOfflineEstimate={alternative.st.isOfflineEstimate}
              />
              <ChevronRight size={18} strokeWidth={2.4} style={{ color: 'var(--muted)', opacity: 0.6 }} aria-hidden="true" />
            </button>
          ) : (
            here &&
            venue.kind !== 'stage' &&
            here.opStatus === 'open' &&
            here.severity !== 'paused' &&
            here.severity !== 'outage' && (
              <p style={{ margin: 0, padding: '14px 16px', fontSize: 14, lineHeight: 1.45, color: 'var(--body)' }}>
                {t.L(
                  'Rămâi aici: nicio altă coadă din apropiere nu e mai rapidă, nici cu drumul pe jos.',
                  'Stay here: no queue nearby is faster, even counting the walk.',
                )}
              </p>
            )
          )}
        </div>
      )}

      <div style={{ flex: 1, minHeight: 24 }} />

      <button
        type="button"
        className="qr-btn qr-btn-primary"
        onClick={() => (fromQueues ? onBack() : onShowOnMap(alternative?.venue.id ?? venue?.id))}
        style={{ width: '100%', height: 52, fontSize: 17, flexShrink: 0 }}
      >
        <ArrowLeft size={18} strokeWidth={2.4} aria-hidden="true" />
        {fromQueues ? t.L('Înapoi la Cozi', 'Back to Queues') : t.L('Înapoi la hartă', 'Back to the map')}
      </button>
    </div>
  );
}

export default CheckinLanding;
