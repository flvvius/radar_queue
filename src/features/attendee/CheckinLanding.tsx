import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Check, ChevronLeft, CloudOff, ShieldAlert } from 'lucide-react';
import { NIBIRU_VENUES, VENUE_BY_ID, walkMetersBetween, walkMinBetween } from '@/engine/nibiru-venues';
import { WaitBadge } from '@/components/WaitBadge';
import { useRadar } from '@/lib/radar-client';
import { postToHost } from '@/lib/host-bridge';

export interface CheckinLandingProps {
  zoneId: string;
  /** Poster id from the printed QR (?p=) */
  posterId: string | null;
  /** Poster signature from the printed QR (?s=) */
  sig: string | null;
  squadId?: string | null;
  onCheckedIn: (zoneId: string) => void;
  onBackToMap: (focusVenueId?: string) => void;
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
  onBackToMap,
}: CheckinLandingProps) {
  const { state, sendCheckin, isOnline, offlineAgeSec } = useRadar();
  const venue = VENUE_BY_ID[zoneId] ?? null;
  // The poster secret lives on the server: here we only check the link is complete.
  // The server rejects a bad signature (BAD_SIGNATURE) when the Check-in arrives.
  const sigValid = Boolean(venue && posterId && sig && /^[A-Za-z0-9_-]{6,}$/.test(sig));
  const [rec, setRec] = useState<RecordState>(sigValid ? 'idle' : 'invalid');
  const sentRef = useRef<string | null>(null);

  useEffect(() => {
    if (!sigValid || !posterId || !sig) {
      setRec('invalid');
      return;
    }
    const key = `${zoneId}|${posterId}|${sig}`;
    if (sentRef.current === key) return;
    sentRef.current = key;
    setRec('sending');
    sendCheckin(zoneId, { posterId, sig, squadId: squadId ?? undefined, source: 'qr_poster' })
      .then((res) => {
        if (!res.ok) {
          setRec(res.error === 'BAD_SIGNATURE' ? 'invalid' : 'failed');
          return;
        }
        setRec(res.queuedOffline ? 'queued' : 'recorded');
        onCheckedIn(zoneId);
        postToHost({ type: 'qr:checkin', payload: { zoneId, source: 'qr_poster', ts: Date.now() } });
      })
      .catch(() => setRec('failed'));
  }, [sigValid, zoneId, posterId, sig, squadId, sendCheckin, onCheckedIn]);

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
    const hereWait = here?.effectiveWaitMin ?? 0;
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

  const statusLine = (() => {
    switch (rec) {
      case 'sending':
        return { icon: null, text: 'Se înregistrează…', color: 'var(--muted)' };
      case 'recorded':
        return { icon: <Check size={15} />, text: 'Check-in înregistrat', color: 'var(--clear)' };
      case 'queued':
        return {
          icon: <CloudOff size={15} />,
          text: 'Fără semnal · check-in salvat, se trimite când revine rețeaua',
          color: 'var(--build)',
        };
      case 'failed':
        return { icon: <CloudOff size={15} />, text: 'Nu am putut înregistra check-in-ul', color: 'var(--jam)' };
      case 'invalid':
        return {
          icon: <ShieldAlert size={15} />,
          text: 'Poster nerecunoscut · check-in-ul nu a fost înregistrat',
          color: 'var(--build)',
        };
      default:
        return { icon: null, text: '', color: 'var(--muted)' };
    }
  })();

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        overflowY: 'auto',
        backgroundColor: 'var(--bg)',
        padding: '4px 20px 24px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', height: 44 }}>
        <button
          type="button"
          onClick={() => onBackToMap()}
          className="qr-btn"
          style={{
            height: 44,
            padding: '0 8px 0 0',
            background: 'transparent',
            color: 'var(--body)',
            fontSize: 15,
            fontWeight: 500,
          }}
        >
          <ChevronLeft size={18} />
          Hartă
        </button>
      </div>

      <div className="kicker" style={{ marginTop: 8 }}>
        Check-in poster · {venue?.zoneLabel ?? zoneId}
      </div>
      <h1
        className="font-serif-display"
        style={{ margin: '8px 0 0', fontSize: 46, color: 'var(--ink)' }}
      >
        {venue ? venue.shortName : 'Zonă necunoscută'}
      </h1>

      {statusLine.text && (
        <div
          role="status"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            marginTop: 12,
            fontSize: 13.5,
            lineHeight: 1.4,
            color: statusLine.color,
          }}
        >
          {statusLine.icon}
          <span>{statusLine.text}</span>
        </div>
      )}

      {venue && (
        <>
          {/* This zone's wait */}
          <div
            style={{
              marginTop: 20,
              padding: '14px 0',
              borderTop: '1px solid var(--rule)',
              borderBottom: '1px solid var(--rule)',
              display: 'grid',
              gridTemplateColumns: '1fr auto',
              alignItems: 'center',
              gap: 12,
            }}
          >
            <div>
              <div style={{ fontSize: 15.5, fontWeight: 500, color: 'var(--ink)' }}>Coada aici acum</div>
              <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 2 }}>
                {isOnline ? 'Live' : `Fără semnal · date de acum ${offlineAgeSec} s`}
              </div>
            </div>
            {here && venue.kind !== 'stage' ? (
              <WaitBadge
                waitMin={here.effectiveWaitMin}
                severity={here.severity}
                velocity={here.waitVelocityPerMin}
                isOfflineEstimate={here.isOfflineEstimate}
              />
            ) : (
              <span style={{ fontSize: 13, color: 'var(--muted)' }}>
                {venue.kind === 'stage' ? 'Scenă' : 'Fără date'}
              </span>
            )}
          </div>

          {/* Quietest alternative */}
          {alternative ? (
            <button
              type="button"
              onClick={() => onBackToMap(alternative.venue.id)}
              style={{
                width: '100%',
                textAlign: 'left',
                background: 'transparent',
                border: 0,
                borderBottom: '1px solid var(--rule)',
                padding: '14px 0',
                display: 'grid',
                gridTemplateColumns: '1fr auto',
                alignItems: 'center',
                gap: 12,
                cursor: 'pointer',
                color: 'inherit',
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div className="kicker" style={{ marginBottom: 4 }}>
                  Cea mai liberă alternativă
                </div>
                <div style={{ fontSize: 15.5, fontWeight: 500, color: 'var(--ink)' }}>
                  {alternative.venue.shortName}
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 2 }}>
                  {alternative.walkM} m · {alternative.walkMin} min pe jos
                </div>
              </div>
              <WaitBadge
                waitMin={alternative.st.effectiveWaitMin}
                severity={alternative.st.severity}
                velocity={alternative.st.waitVelocityPerMin}
                isOfflineEstimate={alternative.st.isOfflineEstimate}
              />
            </button>
          ) : (
            here &&
            venue.kind !== 'stage' && (
              <p style={{ margin: '14px 0 0', fontSize: 13.5, lineHeight: 1.5, color: 'var(--body)' }}>
                Rămâi aici: nicio altă coadă din apropiere nu e mai rapidă, nici cu drumul pe jos.
              </p>
            )
          )}
        </>
      )}

      <button
        type="button"
        className="qr-btn qr-btn-primary"
        onClick={() => onBackToMap(alternative?.venue.id ?? venue?.id)}
        style={{ width: '100%', height: 48, fontSize: 15, marginTop: 24 }}
      >
        Înapoi la hartă
        <ArrowRight size={16} />
      </button>
    </div>
  );
}

export default CheckinLanding;
