import React, { useCallback, useMemo, useState, type ReactNode } from 'react';
import { ChevronRight, QrCode, WifiOff, RefreshCw } from 'lucide-react';
import type { VenueKind, VenueLiveState, VoucherCampaign } from '@/engine/types';
import {
  NIBIRU_VENUES,
  STAGE_SCHEDULE,
  VENUE_BY_ID,
  funderKindOf,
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
import { allocationDiscount, claimableAllocations, displayWait, formatAge } from './fan-format';
import { TripPlanner } from './TripPlanner';
import { resolveUserZoneId } from './user-location';
import { useFanPrefs, type FanText } from '@/lib/fan-prefs';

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

function tripRowBadge(plan: VenueTripPlan | undefined, t: FanText): { rec: VenueTripPlan['recommendation']; text: string } | null {
  if (!plan || !plan.available) return null;
  const back = displayMinutes(plan.recommendedOption.backMin);
  if (plan.recommendation === 'stay') {
    return { rec: 'stay', text: t.L(`● stai 1 piesă · ${back} min dus-întors`, `● stay 1 song · ${back} min round trip`) };
  }
  if (plan.recommendation === 'leave_now') {
    return { rec: 'leave_now', text: t.L(`▲ pleacă acum · ${back} min dus-întors`, `▲ leave now · ${back} min round trip`) };
  }
  return { rec: 'skip', text: t.L('✕ nu încapi la set', '✕ no time before the set') };
}

export interface QueueListTabProps {
  /** Rendered first inside the scroll area (offline status, flash card, alerts) so it never sits under the tab. */
  top?: ReactNode;
  live: Record<string, VenueLiveState>;
  activeCampaign: VoucherCampaign | null;
  category: 'all' | VenueKind;
  onCategoryChange: (cat: 'all' | VenueKind) => void;
  userZoneId: string | null;
  /** Moves the fan's location (map dot, distances) when they say where they are. */
  onSetUserZone?: (zoneId: string) => void;
  isOnline: boolean;
  offlineAgeSec: number;
  pendingOutboxCount: number;
  onSelectVenueOnMap: (venueId: string) => void;
  /** Planner CTA: open the walking route preview (with Start drum) instead of just the venue. */
  onRouteOnMap?: (venueId: string) => void;
  /** Absent when the server offers no signed demo poster. */
  onOpenDemoQrCheckin?: () => void;
  onFlushOutbox?: () => void;
}

const CATEGORIES: Array<{ id: 'all' | VenueKind; label: string; en: string }> = [
  { id: 'all', label: 'Toate', en: 'All' },
  { id: 'bar', label: 'Baruri', en: 'Bars' },
  { id: 'food', label: 'Mâncare', en: 'Food' },
  { id: 'water', label: 'Apă', en: 'Water' },
  { id: 'toilet', label: 'Toalete', en: 'Toilets' },
];

export function QueueListTab({
  live,
  activeCampaign,
  category,
  onCategoryChange,
  userZoneId,
  onSetUserZone,
  isOnline,
  offlineAgeSec,
  pendingOutboxCount,
  onSelectVenueOnMap,
  onRouteOnMap,
  onOpenDemoQrCheckin,
  onFlushOutbox,
  top,
}: QueueListTabProps) {
  const t = useFanPrefs();
  const [tripPrefs, setTripPrefs] = useState<TripPlannerPrefs>(() => readTripPrefs());
  const [showTrip, setShowTrip] = useState(false);
  const simClockLabel = useRadar().state?.simClockLabel ?? null;

  const updateTripPrefs = useCallback((patch: Partial<TripPlannerPrefs>) => {
    // "Unde ești acum?" moves the fan on the map too: one location for every surface.
    if (patch.fromZoneId !== undefined) {
      if (VENUE_BY_ID[patch.fromZoneId]) onSetUserZone?.(patch.fromZoneId);
      patch = { ...patch, fromZoneId: 'auto' };
    }
    setTripPrefs((prev) => {
      const next = sanitizeTripPrefs({ ...prev, ...patch });
      writeTripPrefs(next);
      return next;
    });
  }, [onSetUserZone]);

  // Same zone the map's blue dot uses, so planner, list and map never disagree.
  const resolvedFromZoneId = resolveUserZoneId(userZoneId);
  const fromId = resolvedFromZoneId;
  const plannerPrefs = useMemo<TripPlannerPrefs>(
    () => ({ ...tripPrefs, fromZoneId: userZoneId && VENUE_BY_ID[userZoneId] ? userZoneId : 'auto' }),
    [tripPrefs, userZoneId],
  );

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

  const age = formatAge(offlineAgeSec);
  const freshnessText = !isOnline
    ? t.L(`Fără semnal · date de acum ${age}`, `Offline · data from ${age} ago`)
    : t.L(`Live · actualizat acum ${age}`, `Live · updated ${age} ago`);
  // Fresh live data needs no label; only stale, offline or unsent state earns a line.
  const showFreshness = !isOnline || offlineAgeSec > 60 || pendingOutboxCount > 0;

  const nextStageEnd = STAGE_SCHEDULE[0];

  const best = shortest[0];
  const rest = shortest.slice(1);

  const voucherLine = (alloc: (typeof shortest)[number]['alloc']) =>
    alloc
      ? `−${allocationDiscount(alloc, activeCampaign)?.pct ?? alloc.discountPct}% ${t.L('cu voucher', 'with voucher')} ${funderKindOf(alloc.sponsorName) === 'organizer' ? t.L('de la festival', 'from the festival') : alloc.sponsorName}`
      : null;

  return (
    <div
      className="no-scrollbar qa-scroll"
      style={{
        position: 'absolute',
        inset: 0,
        overflowY: 'auto',
        background: 'var(--bg)',
        padding: 'calc(var(--head-h) + 16px) 16px calc(var(--dock-h) + 24px)',
        WebkitOverflowScrolling: 'touch',
      }}
    >
      {top ? <div style={{ marginBottom: 12 }}>{top}</div> : null}
      {/* Title + scan action */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <h1 className="text-title" style={{ margin: 0, color: 'var(--ink)' }}>
          {t.L('Cozi acum', 'Queues now')}
        </h1>
        {onOpenDemoQrCheckin && (
          <button
            type="button"
            onClick={onOpenDemoQrCheckin}
            className="qr-btn qr-btn-quiet"
            style={{ height: 40, minHeight: 40, padding: '0 14px 0 12px', fontSize: 14, flexShrink: 0 }}
          >
            <QrCode size={17} strokeWidth={2.2} aria-hidden="true" />
            {t.L('Scanează QR', 'Scan QR')}
          </button>
        )}
      </div>

      {/* Honest freshness line + offline outbox */}
      {showFreshness && (
      <div
        className="num"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          minHeight: 28,
          marginTop: 6,
          fontSize: 14,
          fontWeight: 500,
          color: isOnline ? 'var(--muted)' : 'var(--build)',
        }}
      >
        {!isOnline ? (
          <WifiOff size={14} strokeWidth={2.2} style={{ flexShrink: 0 }} aria-hidden="true" />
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
            title={t.L('Acțiuni salvate pe telefon, se trimit când revine semnalul', 'Actions saved on this phone, sent when signal returns')}
            style={{
              height: 44,
              minHeight: 44,
              padding: '0 12px',
              fontSize: 13,
              flexShrink: 0,
              background: 'var(--build-bg)',
              color: 'var(--build)',
            }}
          >
            <RefreshCw size={13} strokeWidth={2.4} aria-hidden="true" />
            {pendingOutboxCount} {t.L('în coadă', 'queued')}
          </button>
        )}
      </div>
      )}

      {/* Category filter */}
      <div
        role="group"
        aria-label={t.L('Filtrează după categorie', 'Filter by category')}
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
              aria-pressed={active}
              onClick={() => onCategoryChange(cat.id)}
              className="chip qr-btn"
              style={{ flex: 'none', minHeight: 40, height: 40, padding: '0 16px', fontSize: 15 }}
            >
              {t.L(cat.label, cat.en)}
            </button>
          );
        })}
      </div>

      {/* Hero: the fastest option right now, Transit-style (the number is the answer). */}
      {best ? (
        <button
          type="button"
          onClick={() => onSelectVenueOnMap(best.v.id)}
          className="card"
          style={{
            display: 'block',
            width: '100%',
            marginTop: 20,
            padding: '16px 16px 14px',
            border: 0,
            textAlign: 'left',
            color: 'inherit',
            font: 'inherit',
            cursor: 'pointer',
          }}
        >
          <div className="kicker">{t.L('Cel mai rapid acum', 'Fastest now')}</div>
          <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12, marginTop: 6 }}>
            <div style={{ minWidth: 0, paddingBottom: 4 }}>
              <div style={{ fontSize: 22, fontWeight: 700, letterSpacing: '-0.02em', lineHeight: 1.15, color: 'var(--ink)' }}>
                {best.v.name}
              </div>
              <div className="num" style={{ marginTop: 4, fontSize: 15, color: 'var(--body)' }}>
                {best.walkM > 0
                  ? `${t.dist(best.walkM)} · ${Math.max(1, Math.round(best.walkM / 75))} min ${t.L('pe jos', 'walk')}`
                  : t.L('ești aici', 'you are here')}
              </div>
            </div>
            <BigWait st={best.st} />
          </div>
          {(voucherLine(best.alloc) || best.v.kind === 'water') && (
            <div
              className="num"
              style={{
                marginTop: 14,
                paddingTop: 12,
                boxShadow: 'inset 0 1px 0 var(--rule)',
                fontSize: 14,
                fontWeight: 600,
                color: best.alloc ? 'var(--accent-text)' : 'var(--body)',
              }}
            >
              {voucherLine(best.alloc) ?? t.L('Gratuit · oferit de Lidl', 'Free · offered by Lidl')}
            </div>
          )}
        </button>
      ) : (
        <div className="card" style={{ marginTop: 20, padding: 16, fontSize: 15, color: 'var(--body)' }}>
          {t.L('Niciun punct liber în categoria selectată acum.', 'No open spot in this category right now.')}
        </div>
      )}

      {/* One More Song + Don't Miss the Show trip planner: one row until the fan opens it */}
      <div style={{ marginTop: 12 }}>
      <button
        type="button"
        className="qr-btn"
        aria-expanded={showTrip}
        onClick={() => setShowTrip((v) => !v)}
        style={{
          width: '100%',
          background: 'var(--raised)',
          borderRadius: 'var(--r-md)',
          minHeight: 48,
          padding: '0 12px 0 16px',
          justifyContent: 'space-between',
          gap: 12,
          color: 'var(--ink)',
          fontSize: 15,
          fontWeight: 600,
        }}
      >
        <span>{t.L('Nu rata setul · planifică o pauză', 'Don’t miss the set · plan a break')}</span>
        <ChevronRight
          size={17}
          strokeWidth={2.4}
          aria-hidden="true"
          style={{ color: 'var(--muted)', transform: showTrip ? 'rotate(90deg)' : undefined, transition: 'transform 160ms ease' }}
        />
      </button>
      {showTrip && (
      <div style={{ marginTop: 8 }}>
      <TripPlanner
        prefs={plannerPrefs}
        onUpdatePrefs={updateTripPrefs}
        userZoneId={userZoneId}
        resolvedFromZoneId={resolvedFromZoneId}
        nextSetInMin={nextSetInMin}
        simClockLabel={simClockLabel}
        categoryPlans={categoryTripPlans}
        bestFeasible={bestCategoryFeasible}
        fallbackAnyFeasible={allVenueTrips.bestFeasible}
        onSelectVenueOnMap={onRouteOnMap ?? onSelectVenueOnMap}
        category={category}
        onCategoryChange={onCategoryChange}
      />
      </div>
      )}
      </div>


      {/* Board: every other open point, shortest first */}
      {rest.length > 0 && (
        <Section title={t.L('Mai departe', 'Further away')} trailing={<span className="num">{t.count(rest.length, ['punct', 'puncte'], ['spot', 'spots'])}</span>}>
          {rest.map(({ v, st, walkM, alloc }) => {
            // Trip tags only while the planner is open; the plain list stays name, distance, wait.
            const badge = showTrip ? tripRowBadge(allVenueTrips.byVenueId[v.id], t) : null;
            return (
            <QueueRow
              key={v.id}
              name={v.name}
              st={st}
              onClick={() => onSelectVenueOnMap(v.id)}
              meta={
                <>
                  <span className="num">{t.dist(walkM)}</span>
                  {badge && (
                    <span className="tp-row-tag num" data-rec={badge.rec}>
                      · {badge.text}
                    </span>
                  )}
                  {alloc ? (
                    <span className="num" style={{ color: 'var(--accent-text)', fontWeight: 600 }}>
                      · {voucherLine(alloc)}
                    </span>
                  ) : v.kind === 'water' ? (
                    <span>· {t.L('gratuit', 'free')}</span>
                  ) : null}
                </>
              }
            />
            );
          })}
        </Section>
      )}

      {/* Avoid in the next 15 min */}
      {avoidNext15.length > 0 && (
        <Section
          title={t.L('De evitat în următoarele 15 min', 'Avoid in the next 15 min')}
          trailing={<span className="num">{t.L('final set', 'set ends')} {nextStageEnd.endClock}</span>}
        >
          {avoidNext15.map(({ v, st, walkM }) => {
            // Trip tags only while the planner is open; the plain list stays name, distance, wait.
            const badge = showTrip ? tripRowBadge(allVenueTrips.byVenueId[v.id], t) : null;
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
                    ? t.L(`Scena principală · ${t.dist(walkM)} · val la ${nextStageEnd.endClock}`, `Main stage · ${t.dist(walkM)} · rush at ${nextStageEnd.endClock}`)
                    : st?.opStatus === 'paused_ice'
                      ? `${t.dist(walkM)} · ${t.L('pauză reîncărcare gheață', 'ice restock pause')}`
                      : st?.opStatus === 'paused_pos'
                        ? `${t.dist(walkM)} · ${t.L('casa repornește', 'till restarting')}`
                        : `${t.dist(walkM)} · ${t.L('în 15 min', 'in 15 min')} ≈ ${Math.round(st?.waitForecastT15NoAction ?? 0)} min`}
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

/** Plain heading above a grouped list. No card-in-card. */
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
    <section style={{ marginTop: 28 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'baseline',
          justifyContent: 'space-between',
          gap: 12,
          padding: '0 2px 8px',
        }}
      >
        <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700, letterSpacing: '-0.015em', color: 'var(--ink)' }}>
          {title}
        </h2>
        <span style={{ fontSize: 14, fontWeight: 500, color: 'var(--muted)', flexShrink: 0 }}>{trailing}</span>
      </div>
      <div className="group">{children}</div>
    </section>
  );
}

/** The hero number: status colour, big tabular figures, glyph and trend for colour-blind reading. */
function BigWait({ st }: { st: VenueLiveState | undefined }) {
  const t = useFanPrefs();
  if (!st) return null;
  const sev = st.severity;
  const off = sev === 'paused' || sev === 'outage';
  const color = severityColor(sev);
  return (
    <div style={{ textAlign: 'right', flexShrink: 0 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'flex-end', gap: 4, color }}>
        <span className="figure" style={{ fontSize: off ? 30 : 64 }}>
          {sev === 'paused' ? t.L('Pauză', 'Paused') : sev === 'outage' ? t.L('Defect', 'Down') : displayWait(st)}
        </span>
        {!off && <span style={{ fontSize: 17, fontWeight: 700 }}>min</span>}
      </div>
      <div style={{ marginTop: 6, fontSize: 14, fontWeight: 600, color }}>
        <span aria-hidden="true" style={{ fontSize: 11, marginRight: 5 }}>
          {severityGlyph(sev)}
        </span>
        {st.isOfflineEstimate ? t.L('fără semnal', 'offline') : waitTrend(sev, st.waitVelocityPerMin, t.locale)}
      </div>
    </div>
  );
}

/** Departure-board row: a solid status block with the minutes, then name and details. */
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
  const t = useFanPrefs();
  const sev = st?.severity ?? 'clear';
  const off = sev === 'paused' || sev === 'outage';
  const wait = displayWait(st);

  return (
    <button
      type="button"
      onClick={onClick}
      className="qa-row"
      style={{
        width: '100%',
        minHeight: 72,
        textAlign: 'left',
        background: 'transparent',
        border: 0,
        padding: '10px 14px 10px 10px',
        display: 'grid',
        gridTemplateColumns: '60px 1fr auto',
        alignItems: 'center',
        columnGap: 14,
        cursor: 'pointer',
        color: 'inherit',
        font: 'inherit',
      }}
    >
      {st ? (
        <span
          className="status-block"
          data-sev={sev}
          style={{
            width: 60,
            height: 52,
            flexDirection: 'column',
            gap: 2,
            outline: st.isOfflineEstimate ? '2px dashed var(--muted)' : undefined,
            outlineOffset: 2,
          }}
        >
          {off ? (
            <span style={{ fontSize: 13, fontWeight: 700 }}>{sev === 'paused' ? t.L('Pauză', 'Paused') : t.L('Defect', 'Down')}</span>
          ) : (
            <>
              <span className="figure" style={{ fontSize: 26, lineHeight: 1 }}>
                {wait}
              </span>
              <span style={{ fontSize: 12, fontWeight: 700, lineHeight: 1 }}>min</span>
            </>
          )}
        </span>
      ) : (
        <span />
      )}
      <div style={{ minWidth: 0 }}>
        <div
          style={{
            fontSize: 17,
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
            fontSize: 14,
            color: 'var(--body)',
            marginTop: 3,
            display: 'flex',
            flexWrap: 'wrap',
            gap: '0 4px',
            lineHeight: 1.35,
          }}
        >
          {meta}
        </div>
      </div>
      <span style={{ fontSize: 13, fontWeight: 600, color: severityColor(sev), whiteSpace: 'nowrap' }}>
        {st && (
          <>
            <span aria-hidden="true" style={{ fontSize: 10, marginRight: 4 }}>
              {severityGlyph(sev)}
            </span>
            {st.isOfflineEstimate ? t.L('fără semnal', 'offline') : waitTrend(sev, st.waitVelocityPerMin, t.locale)}
          </>
        )}
      </span>
    </button>
  );
}

export default QueueListTab;
