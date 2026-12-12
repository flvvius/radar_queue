import React, { useCallback, useMemo, useState } from 'react';
import { QrCode, WifiOff, RefreshCw } from 'lucide-react';
import type { VenueKind, VenueLiveState, VoucherCampaign } from '@/engine/types';
import {
  NIBIRU_VENUES,
  STAGE_SCHEDULE,
  VENUE_BY_ID,
  walkMetersBetween,
} from '@/engine/nibiru-venues';
import {
  DEFAULT_TRIP_PREFS,
  displayMinutes,
  planVenuesForDeadline,
  resolveDeadlineMinutes,
  sanitizeTripPrefs,
  type TripPlannerPrefs,
  type VenueTripPlan,
} from '@/engine/trip-planner';
import { useRadar } from '@/lib/radar-client';
import { severityColor, severityGlyph, waitTrend } from '@/components/WaitBadge';
import { allocationDiscount, claimableAllocations, displayWait } from './fan-format';
import { TripPlanner } from './TripPlanner';

const TRIP_PREFS_KEY = 'qr_trip_planner_prefs_v1';

function readTripPrefs(): TripPlannerPrefs {
  try {
    const raw = localStorage.getItem(TRIP_PREFS_KEY);
    if (!raw) return { ...DEFAULT_TRIP_PREFS };
    return sanitizeTripPrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_TRIP_PREFS };
  }
}

function writeTripPrefs(prefs: TripPlannerPrefs): void {
  try {
    localStorage.setItem(TRIP_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage failures (private mode / quota)
  }
}

function tripRowBadge(plan: VenueTripPlan | undefined): { rec: VenueTripPlan['recommendation']; text: string } | null {
  if (!plan || !plan.available) return null;
  const back = displayMinutes(plan.recommendedOption.backMin);
  if (plan.recommendation === 'stay') {
    return { rec: 'stay', text: `● stai 1 piesă · ${back}m dus-întors` };
  }
  if (plan.recommendation === 'leave_now') {
    return { rec: 'leave_now', text: `▲ pleacă acum · ${back}m dus-întors` };
  }
  return { rec: 'skip', text: '✕ nu încapi la set' };
}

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
  const [tripPrefs, setTripPrefs] = useState<TripPlannerPrefs>(() => readTripPrefs());
  const simClockLabel = useRadar().state?.simClockLabel ?? null;

  const updateTripPrefs = useCallback((patch: Partial<TripPlannerPrefs>) => {
    setTripPrefs((prev) => {
      const next = sanitizeTripPrefs({ ...prev, ...patch });
      writeTripPrefs(next);
      return next;
    });
  }, []);

  const resolvedFromZoneId =
    tripPrefs.fromZoneId !== 'auto' && VENUE_BY_ID[tripPrefs.fromZoneId]
      ? tripPrefs.fromZoneId
      : userZoneId && VENUE_BY_ID[userZoneId]
        ? userZoneId
        : tripPrefs.nextStageId;

  const fromId =
    tripPrefs.fromZoneId !== 'auto' && VENUE_BY_ID[tripPrefs.fromZoneId]
      ? tripPrefs.fromZoneId
      : (userZoneId ?? 'bar-nord');

  const nextSetInMin = useMemo(
    () => resolveDeadlineMinutes(tripPrefs, simClockLabel),
    [tripPrefs, simClockLabel],
  );

  const serviceVenues = useMemo(() => {
    return NIBIRU_VENUES.filter((v) => v.kind !== 'stage').filter(
      (v) => category === 'all' || v.kind === category,
    );
  }, [category]);

  const allVenueTrips = useMemo(
    () =>
      planVenuesForDeadline({
        venues: NIBIRU_VENUES,
        live,
        fromZoneId: resolvedFromZoneId,
        nextStageId: tripPrefs.nextStageId,
        nextSetInMin,
        safetyBufferMin: tripPrefs.safetyBufferMin,
        songDurationMin: tripPrefs.songDurationMin,
        songDurationAssumed: true,
        activeCampaign,
      }),
    [
      live,
      resolvedFromZoneId,
      tripPrefs.nextStageId,
      nextSetInMin,
      tripPrefs.safetyBufferMin,
      tripPrefs.songDurationMin,
      activeCampaign,
    ],
  );

  const categoryTripPlans = useMemo(() => {
    const allowedIds = new Set(serviceVenues.map((v) => v.id));
    return allVenueTrips.plans.filter((p) => allowedIds.has(p.venue.id));
  }, [allVenueTrips.plans, serviceVenues]);

  const bestCategoryFeasible = useMemo(
    () => categoryTripPlans.find((p) => p.recommendation !== 'skip') ?? null,
    [categoryTripPlans],
  );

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
      className="no-scrollbar"
      style={{
        position: 'absolute',
        inset: 0,
        overflowY: 'auto',
        background: 'transparent',
        padding: 'calc(var(--head-h) + 12px) 16px calc(var(--dock-h) + 16px)',
        WebkitOverflowScrolling: 'touch',
      }}
    >
      {/* Large title + scan action */}
      <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12, padding: '0 4px' }}>
        <div style={{ minWidth: 0 }}>
          <div className="kicker num">
            {serviceVenues.length} puncte
          </div>
          <h1 className="text-title" style={{ margin: '4px 0 0', fontSize: 34, color: 'var(--ink)' }}>
            Cozi acum
          </h1>
        </div>
        {onOpenDemoQrCheckin && (
        <button
          type="button"
          onClick={onOpenDemoQrCheckin}
          className="qr-btn qr-btn-quiet"
          style={{ height: 36, padding: '0 14px 0 12px', fontSize: 14, flexShrink: 0, color: 'var(--accent-text)' }}
        >
          <QrCode size={16} strokeWidth={2.2} />
          Scanează QR
        </button>
        )}
      </div>

      {/* Honest freshness line + offline outbox */}
      <div
        className="num"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          minHeight: 28,
          margin: '8px 0 0',
          padding: '0 4px',
          fontSize: 13,
          fontWeight: 500,
          color: isOnline ? 'var(--muted)' : 'var(--build)',
        }}
      >
        {!isOnline ? (
          <WifiOff size={14} strokeWidth={2.2} style={{ flexShrink: 0 }} />
        ) : (
          <span className="live-dot" aria-hidden="true" style={{ width: 7, height: 7 }} />
        )}
        <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
          {freshnessText}
        </span>
        {pendingOutboxCount > 0 && (
          <button
            type="button"
            onClick={onFlushOutbox}
            className="chip qr-btn num"
            title="Evenimente salvate local în outbox"
            style={{
              height: 28,
              padding: '0 10px',
              fontSize: 12,
              flexShrink: 0,
              background: 'var(--build-bg)',
              color: 'var(--build)',
            }}
          >
            <RefreshCw size={12} strokeWidth={2.4} />
            {pendingOutboxCount} în coadă
          </button>
        )}
      </div>

      {/* Category filter chips */}
      <div
        role="tablist"
        aria-label="Filtrează după categorie"
        className="no-scrollbar"
        style={{
          display: 'flex',
          gap: 8,
          margin: '14px -16px 0',
          padding: '0 16px',
          overflowX: 'auto',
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
              className="chip qr-btn"
              style={{ flex: 'none', height: 36, padding: '0 16px', fontSize: 14 }}
            >
              {cat.label}
            </button>
          );
        })}
      </div>

      {/* One More Song + Don't Miss the Show trip planner */}
      <TripPlanner
        prefs={tripPrefs}
        onUpdatePrefs={updateTripPrefs}
        userZoneId={userZoneId}
        resolvedFromZoneId={resolvedFromZoneId}
        nextSetInMin={nextSetInMin}
        simClockLabel={simClockLabel}
        categoryPlans={categoryTripPlans}
        bestFeasible={bestCategoryFeasible}
        fallbackAnyFeasible={allVenueTrips.bestFeasible}
        onSelectVenueOnMap={onSelectVenueOnMap}
      />

      {/* Section 1: shortest near you */}
      <Section
        title="Cele mai scurte lângă tine"
        trailing={<span className="num">{shortest.length}</span>}
      >
        {shortest.length === 0 ? (
          <div style={{ padding: '16px', fontSize: 14, color: 'var(--muted)' }}>
            Niciun punct liber în categoria selectată acum.
          </div>
        ) : (
          shortest.map(({ v, st, walkM, alloc }) => {
            const badge = tripRowBadge(allVenueTrips.byVenueId[v.id]);
            return (
              <QueueRow
                key={v.id}
                name={v.name}
                st={st}
                onClick={() => onSelectVenueOnMap(v.id)}
                meta={
                  <>
                    <span className="num">{walkM} m</span>
                    {badge && (
                      <span className="tp-row-tag num" data-rec={badge.rec}>
                        · {badge.text}
                      </span>
                    )}
                    {alloc && (
                      <span className="num" style={{ color: 'var(--accent-text)', fontWeight: 600 }}>
                        · −{allocationDiscount(alloc, activeCampaign)?.pct ?? alloc.discountPct}% cu voucher ({alloc.sponsorName})
                      </span>
                    )}
                    {!alloc && v.kind === 'water' && <span>· gratuit Lidl CSR</span>}
                  </>
                }
              />
            );
          })
        )}
      </Section>

      {/* Section 2: avoid in the next 15 min */}
      {avoidNext15.length > 0 && (
        <Section
          title="De evitat în următoarele 15 min"
          trailing={<span className="num">final set {nextStageEnd.endClock}</span>}
        >
          {avoidNext15.map(({ v, st, walkM }) => {
            const badge = tripRowBadge(allVenueTrips.byVenueId[v.id]);
            return (
              <QueueRow
                key={v.id}
                name={v.name}
                st={st}
                onClick={() => onSelectVenueOnMap(v.id)}
                meta={
                  <>
                    <span className="num">
                      {v.id === 'bar-nord'
                        ? `Scena principală · ${walkM} m · val la ${nextStageEnd.endClock}`
                        : st?.opStatus === 'paused_ice'
                          ? `${walkM} m · pauză reîncărcare gheață`
                          : st?.opStatus === 'paused_pos'
                            ? `${walkM} m · POS în revenire`
                            : `${walkM} m · în 15 min ≈ ${Math.round(st?.waitForecastT15NoAction ?? 0)} min`}
                    </span>
                    {badge && (
                      <span className="tp-row-tag num" data-rec={badge.rec}>
                        · {badge.text}
                      </span>
                    )}
                  </>
                }
              />
            );
          })}
        </Section>
      )}
    </div>
  );
}

/** Weather-style rounded tile: a small header inside the card, rows below it. */
function Section({
  title,
  trailing,
  children,
}: {
  title: string;
  trailing?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="card" style={{ marginTop: 16, overflow: 'hidden' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'baseline',
          justifyContent: 'space-between',
          gap: 12,
          padding: '14px 16px 4px',
        }}
      >
        <h2 className="kicker" style={{ margin: 0 }}>
          {title}
        </h2>
        <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--muted)', flexShrink: 0 }}>{trailing}</span>
      </div>
      <div className="group" style={{ background: 'transparent', boxShadow: 'none', borderRadius: 0 }}>
        {children}
      </div>
    </section>
  );
}

/** Flighty-style row: bold name, meta line, load capsule; big tinted minutes on the right. */
function QueueRow({
  name,
  st,
  meta,
  onClick,
}: {
  name: string;
  st: VenueLiveState | undefined;
  meta: React.ReactNode;
  onClick: () => void;
}) {
  const sev = st?.severity ?? 'clear';
  const off = sev === 'paused' || sev === 'outage';
  const wait = displayWait(st);
  // Load capsule: 30 min of queue fills it. Paused / outage shows empty.
  const load = off ? 0 : Math.max(0.04, Math.min(1, wait / 30));
  const color = severityColor(sev);

  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        width: '100%',
        textAlign: 'left',
        background: 'transparent',
        border: 0,
        padding: '13px 16px 14px',
        display: 'grid',
        gridTemplateColumns: '1fr auto',
        alignItems: 'center',
        columnGap: 14,
        cursor: 'pointer',
        color: 'inherit',
        font: 'inherit',
      }}
    >
      <div style={{ minWidth: 0 }}>
        <div
          style={{
            fontSize: 16,
            fontWeight: 650,
            letterSpacing: '-0.015em',
            color: 'var(--ink)',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {name}
        </div>
        <div
          style={{
            fontSize: 13,
            color: 'var(--muted)',
            marginTop: 2,
            display: 'flex',
            flexWrap: 'wrap',
            gap: '0 4px',
            lineHeight: 1.35,
          }}
        >
          {meta}
        </div>
        {st && (
          <div
            aria-hidden="true"
            style={{
              marginTop: 9,
              height: 4,
              borderRadius: 'var(--r-pill)',
              background: 'var(--fill-2)',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                width: `${load * 100}%`,
                height: '100%',
                borderRadius: 'inherit',
                background: color,
                transition: 'width 500ms var(--ease-out)',
              }}
            />
          </div>
        )}
      </div>

      {st ? (
        <div style={{ textAlign: 'right', minWidth: 64 }}>
          <div
            className="num"
            style={{
              fontFamily: 'var(--display)',
              fontSize: off ? 18 : 28,
              fontWeight: 700,
              letterSpacing: '-0.035em',
              lineHeight: 1,
              color,
              whiteSpace: 'nowrap',
              outline: st.isOfflineEstimate ? `1.5px dashed ${color}` : undefined,
              outlineOffset: 3,
              borderRadius: 6,
            }}
          >
            <span aria-hidden="true" style={{ fontSize: 11, marginRight: 4, verticalAlign: off ? 1 : 4 }}>
              {severityGlyph(sev)}
            </span>
            {sev === 'paused' ? 'Pauză' : sev === 'outage' ? 'Defect' : wait}
            {!off && (
              <small style={{ fontSize: 13, fontWeight: 600, marginLeft: 2, letterSpacing: 0, color: 'var(--muted)' }}>
                min
              </small>
            )}
          </div>
          <div style={{ marginTop: 5, fontSize: 12, fontWeight: 500, color: 'var(--muted)' }}>
            {st.isOfflineEstimate ? 'estimat orar' : waitTrend(sev, st.waitVelocityPerMin)}
          </div>
        </div>
      ) : (
        <span />
      )}
    </button>
  );
}

export default QueueListTab;
