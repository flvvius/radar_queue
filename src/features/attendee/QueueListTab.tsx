import { useMemo } from 'react';
import { QrCode, WifiOff, RefreshCw } from 'lucide-react';
import type { VenueKind, VenueLiveState, VoucherCampaign } from '@/engine/types';
import {
  NIBIRU_VENUES,
  STAGE_SCHEDULE,
  walkMetersBetween,
} from '@/engine/nibiru-venues';
import { WaitBadge } from '@/components/WaitBadge';
import { allocationDiscount, claimableAllocations, displayWait } from './fan-format';

export interface QueueListTabProps {
  live: Record<string, VenueLiveState>;
  activeCampaign: VoucherCampaign | null;
  category: 'all' | VenueKind;
  onCategoryChange: (cat: 'all' | VenueKind) => void;
  userZoneId: string | null;
  isOnline: boolean;
  offlineAgeSec: number;
  pendingOutboxCount: number;
  onSelectVenueOnMap: (venueId: string) => void;
  /** Absent when the server offers no signed demo poster. */
  onOpenDemoQrCheckin?: () => void;
  onFlushOutbox?: () => void;
}

function formatAge(sec: number): string {
  if (sec < 90) return `${sec} s`;
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  return `${Math.floor(sec / 3600)} h`;
}

const CATEGORIES: Array<{ id: 'all' | VenueKind; label: string }> = [
  { id: 'all', label: 'Toate' },
  { id: 'bar', label: 'Baruri' },
  { id: 'food', label: 'Mâncare' },
  { id: 'water', label: 'Apă' },
  { id: 'toilet', label: 'Toalete' },
];

export function QueueListTab({
  live,
  activeCampaign,
  category,
  onCategoryChange,
  userZoneId,
  isOnline,
  offlineAgeSec,
  pendingOutboxCount,
  onSelectVenueOnMap,
  onOpenDemoQrCheckin,
  onFlushOutbox,
}: QueueListTabProps) {
  const fromId = userZoneId ?? 'bar-nord';

  const serviceVenues = useMemo(() => {
    return NIBIRU_VENUES.filter((v) => v.kind !== 'stage').filter(
      (v) => category === 'all' || v.kind === category,
    );
  }, [category]);

  const { shortest, avoidNext15 } = useMemo(() => {
    const claimable = claimableAllocations(activeCampaign, live);
    const withData = serviceVenues.map((v) => {
      const st = live[v.id];
      const wait = displayWait(st);
      const forecast15 = st?.waitForecastT15NoAction ?? wait;
      const walkM = walkMetersBetween(fromId, v.id);
      const alloc = claimable.find((a) => a.venueId === v.id);
      return { v, st, wait, forecast15, walkM, alloc };
    });

    const avoid = withData
      .filter(
        (x) =>
          x.st &&
          (x.st.severity === 'jam' ||
            x.st.severity === 'paused' ||
            x.st.severity === 'outage' ||
            x.forecast15 >= 14 ||
            x.wait >= 12),
      )
      .sort((a, b) => b.wait - a.wait);

    const avoidIds = new Set(avoid.map((x) => x.v.id));
    const short = withData
      .filter((x) => !avoidIds.has(x.v.id))
      .sort((a, b) => a.wait - b.wait || a.walkM - b.walkM);

    return { shortest: short, avoidNext15: avoid };
  }, [serviceVenues, live, fromId, activeCampaign]);

  const anyOfflineEstimate = useMemo(
    () => Object.values(live).some((v) => v.isOfflineEstimate),
    [live],
  );

  const age = formatAge(offlineAgeSec);
  const freshnessText = !isOnline
    ? anyOfflineEstimate
      ? `Fără semnal · estimare din orar, date de acum ${age}`
      : `Fără semnal · date de acum ${age}`
    : `Live · actualizat acum ${age}`;

  const nextStageEnd = STAGE_SCHEDULE[0];

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: 'var(--bg)',
      }}
    >
      {/* Scrollable editorial list */}
      <div
        style={{
          flex: 1,
          overflowY: 'auto',
          padding: '18px 20px 16px',
          WebkitOverflowScrolling: 'touch',
        }}
      >
        <div className="kicker">
          {serviceVenues.length} puncte · {isOnline ? `actualizat acum ${age}` : `date de acum ${age}`}
        </div>
        <h1
          style={{
            margin: '4px 0 0',
            fontSize: 30,
            lineHeight: 1.08,
            fontWeight: 600,
            letterSpacing: '-0.025em',
            color: 'var(--ink)',
          }}
        >
          Cozi acum
        </h1>

        {/* Hairline category segment filters */}
        <div
          role="tablist"
          aria-label="Filtrează după categorie"
          style={{
            display: 'flex',
            gap: 6,
            margin: '16px -20px 6px',
            padding: '0 20px',
            overflowX: 'auto',
            scrollbarWidth: 'none',
          }}
        >
          {CATEGORIES.map((cat) => {
            const active = category === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onCategoryChange(cat.id)}
                className="qr-btn"
                style={{
                  flex: 'none',
                  height: 44,
                  padding: '0 14px',
                  borderRadius: 10,
                  fontSize: 13,
                  fontWeight: active ? 600 : 500,
                  backgroundColor: active ? 'var(--ink)' : 'transparent',
                  color: active ? 'var(--bg)' : 'var(--body)',
                  boxShadow: active ? 'none' : 'inset 0 0 0 1px var(--rule-strong)',
                }}
              >
                {cat.label}
              </button>
            );
          })}
        </div>

        {/* Section 1: Cele mai scurte lângă tine */}
        <div
          style={{
            margin: '18px 0 2px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'baseline',
          }}
        >
          <h3
            style={{
              margin: 0,
              fontSize: 15,
              fontWeight: 600,
              letterSpacing: '-0.01em',
              color: 'var(--ink)',
            }}
          >
            Cele mai scurte lângă tine
          </h3>
          <span className="kicker" style={{ fontSize: 10 }}>
            {shortest.length}
          </span>
        </div>

        {shortest.length === 0 ? (
          <div
            style={{
              padding: '14px 0',
              fontSize: 13.5,
              color: 'var(--muted)',
              borderBottom: '1px solid var(--rule)',
            }}
          >
            Niciun punct liber în categoria selectată acum.
          </div>
        ) : (
          <div>
            {shortest.map(({ v, st, walkM, alloc }) => (
              <button
                key={v.id}
                type="button"
                onClick={() => onSelectVenueOnMap(v.id)}
                style={{
                  width: '100%',
                  textAlign: 'left',
                  background: 'transparent',
                  border: 0,
                  borderBottom: '1px solid var(--rule)',
                  padding: '12px 0',
                  display: 'grid',
                  gridTemplateColumns: '1fr auto',
                  alignItems: 'center',
                  gap: 12,
                  cursor: 'pointer',
                  color: 'inherit',
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: 15.5,
                      fontWeight: 500,
                      letterSpacing: '-0.01em',
                      color: 'var(--ink)',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {v.name}
                  </div>
                  <div
                    style={{
                      fontSize: 12.5,
                      color: 'var(--muted)',
                      marginTop: 2,
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: '0 6px',
                    }}
                  >
                    <span>{walkM} m</span>
                    {alloc && (
                      <span style={{ color: 'var(--clear)', fontWeight: 500 }}>
                        · −{allocationDiscount(alloc, activeCampaign)?.pct ?? alloc.discountPct}% cu voucher ({alloc.sponsorName})
                      </span>
                    )}
                    {!alloc && v.kind === 'water' && (
                      <span style={{ color: 'var(--body)' }}>· gratuit Lidl CSR</span>
                    )}
                  </div>
                </div>
                {st && (
                  <WaitBadge
                    waitMin={displayWait(st)}
                    severity={st.severity}
                    velocity={st.waitVelocityPerMin}
                    isOfflineEstimate={st.isOfflineEstimate}
                  />
                )}
              </button>
            ))}
          </div>
        )}

        {/* Section 2: De evitat în următoarele 15 min */}
        {avoidNext15.length > 0 && (
          <>
            <div
              style={{
                margin: '22px 0 2px',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'baseline',
              }}
            >
              <h3
                style={{
                  margin: 0,
                  fontSize: 15,
                  fontWeight: 600,
                  letterSpacing: '-0.01em',
                  color: 'var(--ink)',
                }}
              >
                De evitat în următoarele 15 min
              </h3>
              <span className="kicker" style={{ fontSize: 10 }}>
                final set {nextStageEnd.endClock}
              </span>
            </div>

            <div>
              {avoidNext15.map(({ v, st, walkM }) => (
                <button
                  key={v.id}
                  type="button"
                  onClick={() => onSelectVenueOnMap(v.id)}
                  style={{
                    width: '100%',
                    textAlign: 'left',
                    background: 'transparent',
                    border: 0,
                    borderBottom: '1px solid var(--rule)',
                    padding: '12px 0',
                    display: 'grid',
                    gridTemplateColumns: '1fr auto',
                    alignItems: 'center',
                    gap: 12,
                    cursor: 'pointer',
                    color: 'inherit',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div
                      style={{
                        fontSize: 15.5,
                        fontWeight: 500,
                        letterSpacing: '-0.01em',
                        color: 'var(--ink)',
                      }}
                    >
                      {v.name}
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 2 }}>
                      {v.id === 'bar-nord'
                        ? `Scena principală · ${walkM} m · val la ${nextStageEnd.endClock}`
                        : st?.opStatus === 'paused_ice'
                          ? `${walkM} m · pauză reîncărcare gheață`
                          : st?.opStatus === 'paused_pos'
                            ? `${walkM} m · POS în revenire`
                            : `${walkM} m · în 15 min ≈ ${Math.round(st?.waitForecastT15NoAction ?? 0)} min`}
                    </div>
                  </div>
                  {st && (
                    <WaitBadge
                      waitMin={displayWait(st)}
                      severity={st.severity}
                      velocity={st.waitVelocityPerMin}
                      isOfflineEstimate={st.isOfflineEstimate}
                    />
                  )}
                </button>
              ))}
            </div>
          </>
        )}
      </div>

      {/* Honest offline / freshness footer bar with outbox badge + 1-tap Demo QR check-in */}
      <div
        style={{
          flexShrink: 0,
          padding: '0 20px',
          minHeight: 48,
          borderTop: '1px solid var(--rule)',
          backgroundColor: 'var(--bg)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          fontSize: 12.5,
          color: 'var(--body)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          {!isOnline ? (
            <WifiOff size={15} style={{ color: 'var(--build)', flexShrink: 0 }} />
          ) : (
            <span
              style={{
                width: 7,
                height: 7,
                borderRadius: '50%',
                backgroundColor: 'var(--clear)',
                flexShrink: 0,
              }}
            />
          )}
          <span
            style={{
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {freshnessText}
          </span>
          {pendingOutboxCount > 0 && (
            <button
              type="button"
              onClick={onFlushOutbox}
              className="font-mono-tabular"
              title="Evenimente salvate local în outbox"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                height: 44,
                fontSize: 11.5,
                padding: '0 4px',
                border: 0,
                backgroundColor: 'transparent',
                color: 'var(--build)',
                cursor: 'pointer',
                flexShrink: 0,
              }}
            >
              <RefreshCw size={10} />
              {pendingOutboxCount} în coadă
            </button>
          )}
        </div>

        {onOpenDemoQrCheckin && (
        <button
          type="button"
          onClick={onOpenDemoQrCheckin}
          className="qr-btn"
          style={{
            height: 44,
            padding: '0 2px',
            backgroundColor: 'transparent',
            color: 'var(--ink)',
            fontSize: 13,
            fontWeight: 600,
            flexShrink: 0,
          }}
        >
          <QrCode size={14} />
          Scanează QR
        </button>
        )}
      </div>
    </div>
  );
}

export default QueueListTab;
