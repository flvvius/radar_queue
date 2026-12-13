import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Navigation, Ticket, Users } from 'lucide-react';
import type {
  CampaignAllocation,
  QueueSeverity,
  SquadGroup,
  VenueLiveState,
  VenueNode,
  VoucherCampaign,
} from '@/engine/types';
import {
  NIBIRU_VENUES,
  TARGET_BAR_IDS,
  VENUE_BY_ID,
  walkMetersBetween,
  walkMinBetween,
  funderLineRo,
  servesAlcohol,
} from '@/engine/nibiru-venues';
import {
  WaitBadge,
  severityColor as sevColor,
  severityGlyph as sevGlyph,
  waitTrend as trendLabel,
} from '@/components/WaitBadge';
import { allocationDiscount, claimableAllocations, displayWait, ronFor } from './fan-format';
import { estimateRedirect, type RedirectEstimate } from '@/engine/redirect-estimate';
import { useFanPrefs, type FanText } from '@/lib/fan-prefs';
import { ROW_SEP_W, RowSep } from './RowSep';
import { allowanceCopyRo, redeemAllowance } from '@/engine/redemption-window';
import type { HostAgeBand } from '@/lib/host-bridge';
import { useFocusIfLost } from '@/lib/use-focus-if-lost';
import { placeName } from './place-queues';
import { zoneText } from '@/engine/place-label';

export interface VenueBottomSheetProps {
  selectedVenueId: string | null;
  userZoneId: string | null;
  live: Record<string, VenueLiveState>;
  activeCampaign: VoucherCampaign | null;
  heatwaveActive: boolean;
  ambientTempC: number;
  squad: SquadGroup | null;
  ageBand: HostAgeBand;
  isOnline: boolean;
  claiming: boolean;
  onClaimVoucher: (venueId: string) => void;
  onClaimSquadRally: (squadId: string, venueId: string) => void;
  /** Multi-member squads navigate to the Squad consent flow instead of claiming immediately. */
  onOpenSquadRally?: (venueId: string) => void;
  onRouteOnly: (venueId: string) => void;
  onSelectVenue: (venueId: string) => void;
  /** Reports the sheet's visible height so the map can frame Venues above it. */
  onHeightChange?: (px: number) => void;
  /** Changes on every venue tap; reopens the sheet even when the same venue is tapped again. */
  openRequest?: number;
  /** The recommended bar while the expanded sheet shows „Recomandat · mai liber”, else null: the map previews that walk. */
  onPreviewRoute?: (venueId: string | null) => void;
}

/** Tiles and buttons inside the sheet use the control radius. */
const TILE_R = 'var(--r-sm)';

const KIND_KICKER_RO: Record<string, string> = {
  stage: 'Scenă',
  bar: 'Bar',
  food: 'Mâncare',
  water: 'Hidratare gratuită',
  toilet: 'Toalete',
};
const KIND_KICKER_EN: Record<string, string> = {
  stage: 'Stage',
  bar: 'Bar',
  food: 'Food',
  water: 'Free water',
  toilet: 'Toilets',
};

/** A bar counts as busy when it is jammed, or building past 8 min. */
const BUSY_MIN = 8;

function isBusyBar(v: VenueNode, st: VenueLiveState | undefined): boolean {
  if (!st || v.kind !== 'bar' || st.opStatus !== 'open') return false;
  return st.severity === 'jam' || (st.severity === 'build' && displayWait(st) >= BUSY_MIN);
}

type Decision =
  | {
      mode: 'redirect';
      origin: VenueNode;
      target: VenueNode;
      fromWait: number;
      toWait: number;
      fromSeverity: QueueSeverity;
      toSeverity: QueueSeverity;
      walkM: number;
      walkMin: number;
      alloc: CampaignAllocation | undefined;
      /** Net minutes from the fan's position, forecast at arrival (one result for rank, gate and display). */
      estimate: RedirectEstimate;
    }
  | { mode: 'single'; venue: VenueNode; walkM: number; walkMin: number }
  | {
      mode: 'calm';
      nearby: Array<{ venue: VenueNode; wait: number; severity: QueueSeverity; walkM: number }>;
    };

export function VenueBottomSheet({
  selectedVenueId,
  userZoneId,
  live,
  activeCampaign,
  heatwaveActive,
  ambientTempC,
  squad,
  ageBand,
  isOnline,
  claiming,
  onClaimVoucher,
  onClaimSquadRally,
  onOpenSquadRally,
  onRouteOnly: requestRoute,
  onSelectVenue,
  onHeightChange,
  openRequest,
  onPreviewRoute,
}: VenueBottomSheetProps) {
  const t = useFanPrefs();
  const KIND_KICKER = t.locale === 'en' ? KIND_KICKER_EN : KIND_KICKER_RO;
  // Start at the peek so the whole map is visible; a tap on a Venue opens the sheet.
  const [collapsed, setCollapsed] = useState(true);
  const [dragY, setDragY] = useState(0);
  const dragRef = useRef<{ startY: number; id: number } | null>(null);
  const sheetRef = useRef<HTMLElement>(null);

  // A route button drops the sheet to its peek so the map can show the whole walk and Start drum.
  const peekOnOpenRef = useRef(false);
  const onRouteOnly = (venueId: string) => {
    peekOnOpenRef.current = true;
    setCollapsed(true);
    requestRoute(venueId);
  };
  useEffect(() => {
    if (peekOnOpenRef.current) {
      peekOnOpenRef.current = false;
      return;
    }
    if (selectedVenueId) setCollapsed(false);
  }, [selectedVenueId, openRequest]);
  // a venue opened from Cozi / Grup / chat switched tabs under the button: land on the venue name
  const headingRef = useRef<HTMLHeadingElement>(null);
  useFocusIfLost(headingRef, [selectedVenueId, openRequest]);
  // Expand / collapse swaps the whole body, pressed button included: keep keyboard focus in the sheet.
  const grabberRef = useRef<HTMLDivElement>(null);
  const collapseMounted = useRef(false);
  useEffect(() => {
    if (!collapseMounted.current) {
      collapseMounted.current = true;
      return;
    }
    const id = requestAnimationFrame(() => {
      const a = document.activeElement;
      if (a && a !== document.body) return;
      (collapsed ? grabberRef.current : (headingRef.current ?? grabberRef.current))?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(id);
  }, [collapsed]);

  // Report height to the map (ResizeObserver catches content changes too).
  useLayoutEffect(() => {
    const el = sheetRef.current;
    if (!el || !onHeightChange) return;
    const report = () => onHeightChange(el.offsetHeight);
    report();
    const ro = new ResizeObserver(report);
    ro.observe(el);
    return () => ro.disconnect();
  }, [onHeightChange]);

  // Two snap points: expanded and peek. Drag the grabber; release past 40 px flips the snap.
  const onGrabDown = (e: React.PointerEvent<HTMLDivElement>) => {
    dragRef.current = { startY: e.clientY, id: e.pointerId };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onGrabMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.id !== e.pointerId) return;
    const dy = e.clientY - d.startY;
    // Rubber-band against the direction the sheet cannot go
    setDragY(collapsed ? Math.min(0, dy) * 0.5 : Math.max(0, dy));
  };
  const onGrabUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d) return;
    const dy = e.clientY - d.startY;
    if (Math.abs(dy) < 6) setCollapsed((c) => !c);
    else if (!collapsed && dy > 40) setCollapsed(true);
    else if (collapsed && dy < -24) setCollapsed(false);
    setDragY(0);
  };

  const decision: Decision = useMemo(() => {
    const selected = selectedVenueId ? VENUE_BY_ID[selectedVenueId] ?? null : null;
    const here = userZoneId && VENUE_BY_ID[userZoneId] ? userZoneId : 'bar-nord';
    const claimable = claimableAllocations(activeCampaign, live);
    const claimableIds = new Set(claimable.map((a) => a.venueId));

    // Origin bar: a tapped busy bar, else the Campaign's Origin bar, else the busy bar nearest the fan.
    let originId: string | null = null;
    if (selected && isBusyBar(selected, live[selected.id]) && !claimableIds.has(selected.id)) {
      originId = selected.id;
    } else if (activeCampaign?.status === 'active' && claimable.length > 0) {
      originId = activeCampaign.originVenueId;
    } else {
      const busy = NIBIRU_VENUES.filter((v) => isBusyBar(v, live[v.id])).sort(
        (a, b) => walkMetersBetween(here, a.id) - walkMetersBetween(here, b.id),
      );
      originId = busy[0]?.id ?? null;
    }
    const origin = originId ? VENUE_BY_ID[originId] : null;
    // Both options start where the fan actually is; unknown position means standing at the Origin bar.
    const startId = userZoneId && VENUE_BY_ID[userZoneId] ? userZoneId : origin?.id ?? here;
    const estimateFor = (id: string): RedirectEstimate | null => {
      if (!origin) return null;
      const alloc = claimable.find((x) => x.venueId === id);
      // The server's canonical Origin -> Target walk only applies when the fan starts at that Origin bar.
      const useAllocWalk = startId === origin.id && origin.id === activeCampaign?.originVenueId;
      return estimateRedirect({
        startId,
        origin,
        originState: live[origin.id],
        target: VENUE_BY_ID[id],
        targetState: live[id],
        activeCampaign,
        switchWalkMinOverride: useAllocWalk ? alloc?.walkMin : undefined,
      });
    };

    // Target bars: Campaign Allocations first; with no Campaign, any quiet open Target bar.
    const pool: string[] =
      claimable.length > 0
        ? claimable.map((a) => a.venueId)
        : TARGET_BAR_IDS.filter((id) => {
            const st = live[id];
            return st && st.opStatus === 'open' && !isBusyBar(VENUE_BY_ID[id], st);
          });
    const candidates = pool
      .filter((id) => id !== originId)
      .map((id) => {
        const est = estimateFor(id);
        // Rank by time until service from the fan's position; unsupported estimates go last.
        const score = est
          ? est.supported
            ? est.switchMin
            : Number.POSITIVE_INFINITY
          : displayWait(live[id]) + walkMinBetween(here, id);
        return { id, score, est };
      })
      .sort((a, b) => a.score - b.score);

    let targetId: string | null = null;
    if (selected && candidates.some((c) => c.id === selected.id)) targetId = selected.id;
    else if (!selected || selected.id === originId) targetId = candidates[0]?.id ?? null;

    const estimate = candidates.find((c) => c.id === targetId)?.est ?? null;
    if (origin && targetId && estimate) {
      const target = VENUE_BY_ID[targetId];
      const fromWait = displayWait(live[origin.id]);
      const toWait = displayWait(live[target.id]);
      const alloc = claimable.find((x) => x.venueId === target.id);
      // Show the same walk the estimate counts: from the fan's position to the Target bar.
      const useAllocWalk = startId === origin.id && origin.id === activeCampaign?.originVenueId;
      const walkMinOT = (useAllocWalk ? alloc?.walkMin : undefined) ?? walkMinBetween(startId, target.id);
      // Only compare when the switch really pays off: a busy Origin bar and a net benefit at or past
      // the minimum, forecast at arrival from the fan's own position (compared before rounding).
      if (isBusyBar(origin, live[origin.id]) && estimate.eligible) {
        return {
          mode: 'redirect',
          origin,
          target,
          fromWait,
          toWait,
          fromSeverity: live[origin.id]?.severity ?? 'clear',
          toSeverity: live[target.id]?.severity ?? 'clear',
          // The server's canonical Origin -> Target walk when an Allocation exists
          walkM: (useAllocWalk ? alloc?.walkMeters : undefined) ?? walkMetersBetween(startId, target.id),
          walkMin: walkMinOT,
          alloc,
          estimate,
        };
      }
    }

    if (selected) {
      return {
        mode: 'single',
        venue: selected,
        walkM: walkMetersBetween(here, selected.id),
        walkMin: walkMinBetween(here, selected.id),
      };
    }

    // Calm: no jam, no Campaign. Shortest waits among the Venues closest to the fan.
    // a till that is down (outage) is not a short queue
    const nearby = NIBIRU_VENUES.filter(
      (v) => v.kind !== 'stage' && live[v.id]?.opStatus === 'open' && live[v.id]?.severity !== 'outage',
    )
      .map((v) => ({
        venue: v,
        wait: displayWait(live[v.id]),
        severity: live[v.id]?.severity ?? 'clear',
        walkM: walkMetersBetween(here, v.id),
      }))
      .sort((a, b) => a.walkM - b.walkM)
      .slice(0, 5)
      .sort((a, b) => a.wait - b.wait || a.walkM - b.walkM)
      .slice(0, 3);
    return { mode: 'calm', nearby };
  }, [selectedVenueId, userZoneId, live, activeCampaign]);

  const isUnder16 = ageBand === 'under16';

  const redirect = decision.mode === 'redirect' ? decision : null;
  const single = decision.mode === 'single' ? decision : null;
  // 16-17: no voucher where alcohol is served (18+); the route stays free
  const isUnder18AtBar = ageBand === '16-17' && servesAlcohol(redirect?.target.id);
  const singleLive = single ? live[single.venue.id] : undefined;
  const targetLive = redirect ? live[redirect.target.id] : undefined;
  const discount = redirect ? allocationDiscount(redirect.alloc, activeCampaign) : null;
  const slotsLeft = redirect?.alloc ? Math.max(0, redirect.alloc.cap - redirect.alloc.claimed) : null;
  const canClaim = Boolean(redirect?.alloc && discount && !isUnder16 && !isUnder18AtBar && targetLive?.opStatus === 'open');
  const realDiscount = canClaim && discount && discount.pct > 0 ? discount : null;
  const discountLabel = realDiscount ? t.L(`Reducere ${realDiscount.pct}%`, `${realDiscount.pct}% off`) : null;
  const isMultiMemberSquad = squad !== null && squad.members.length > 1;
  const canSquadRally =
    canClaim && squad !== null && (isMultiMemberSquad ? Boolean(onOpenSquadRally) : isOnline);
  // Same net result that made the redirect eligible; null means no savings claim.
  const savedMin = redirect?.estimate.displayMin ?? null;
  const squadSeats = squad ? Math.min(8, squad.members.length) : 0;
  // Expanded recommendation: ask the map to preview the walk to the recommended bar.
  const previewId = !collapsed && redirect ? redirect.target.id : null;
  useEffect(() => {
    onPreviewRoute?.(previewId);
  }, [previewId, onPreviewRoute]);
  useEffect(() => () => onPreviewRoute?.(null), [onPreviewRoute]);
  const redirectWalkLabel = redirect
    ? t.L(
        `Mers: ${t.dist(redirect.walkM)} · ${redirect.walkMin} min`,
        `Walk: ${t.dist(redirect.walkM)} · ${redirect.walkMin} min`,
      )
    : null;

  // ---- Peek line ----
  let peekKicker = t.L('Lângă tine', 'Near you');
  let peekTitle: React.ReactNode = t.L('Cozi scurte în jur', 'Short queues around');
  let peekBadge: React.ReactNode = null;
  if (single) {
    peekKicker = KIND_KICKER[single.venue.kind];
    peekTitle = <PlaceWithDistance name={placeName(single.venue.shortName, t)} walkM={single.walkM} t={t} />;
    if (singleLive && single.venue.kind !== 'stage') {
      peekBadge = (
        <WaitBadge
          waitMin={displayWait(singleLive)}
          severity={singleLive.severity}
          compact
          isOfflineEstimate={singleLive.isOfflineEstimate}
        />
      );
    }
  } else if (decision.mode === 'calm' && decision.nearby[0]) {
    const n = decision.nearby[0];
    peekTitle = <PlaceWithDistance name={placeName(n.venue.shortName, t)} walkM={n.walkM} t={t} />;
    peekBadge = (
      <WaitBadge
        waitMin={n.wait}
        severity={n.severity}
        compact
        isOfflineEstimate={live[n.venue.id]?.isOfflineEstimate}
      />
    );
  }

  // ---- Place card header ----
  const headTitle = redirect
    ? placeName(redirect.target.shortName, t)
    : single
      ? placeName(single.venue.name, t)
      : t.L('Cele mai scurte cozi lângă tine', 'Shortest queues near you');
  const headSub = redirect
    ? redirectWalkLabel
    : single
      ? [
          KIND_KICKER[single.venue.kind],
          // zoneLabel carries a distance from the stage; the fan's own walk is the one that counts.
          zoneText(single.venue.zoneLabel.split(' · ')[0], t.locale),
          // walkM 0 from the default spot only means we don't know where the fan is
          single.walkM > 0
            ? t.L(`${single.walkMin} min pe jos`, `${single.walkMin} min walk`)
            : userZoneId
              ? t.L('ești aici', 'you are here')
              : null,
          single.venue.kind === 'stage'
            ? t.L(`${single.venue.capacityPersons.toLocaleString('ro-RO')} pers.`, `${single.venue.capacityPersons.toLocaleString('en-GB')} people`)
            : single.venue.kind === 'water'
              ? t.L('gratuit', 'free')
              : singleLive?.isOfflineEstimate
                ? t.L('fără conexiune', 'offline')
                : singleLive
                  ? trendLabel(singleLive.severity, singleLive.waitVelocityPerMin, t.locale)
                  : null,
        ]
          .filter(Boolean)
          .join(' · ')
      : t.L('Lângă tine · fără aglomerație', 'Near you · no crowds');

  return (
    <section
      ref={sheetRef}
      aria-label={t.L('Detalii punct selectat', 'Selected place details')}
      className="surface-sheet animate-sheet-in no-scrollbar"
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 'var(--dock-h)',
        zIndex: 7,
        borderRadius: 'var(--r-sheet) var(--r-sheet) 0 0',
        boxShadow: 'inset 0 1px 0 var(--rule-strong)',
        padding: '0 16px 16px',
        // `translate` composes with the entry animation's `transform`, so the drag stays visible.
        translate: dragY ? `0 ${dragY}px` : undefined,
        transition: dragRef.current ? 'none' : 'translate 260ms var(--ease-drawer)',
        // Leave room above the expanded sheet for the map and route preview, even on short screens.
        maxHeight: 'min(56%, calc(100% - var(--head-h) - var(--dock-h) - 120px))',
        overflowY: 'auto',
        overscrollBehavior: 'contain',
      }}
    >
      {/* Grabber: drag or tap to snap between peek and expanded */}
      <div
        ref={grabberRef}
        role="button"
        tabIndex={0}
        aria-expanded={!collapsed}
        onPointerDown={onGrabDown}
        onPointerMove={onGrabMove}
        onPointerUp={onGrabUp}
        onPointerCancel={onGrabUp}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setCollapsed((c) => !c);
          }
        }}
        aria-label={collapsed ? t.L('Extinde panoul', 'Expand panel') : t.L('Restrânge panoul', 'Collapse panel')}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          height: 24,
          margin: '0 -16px',
          cursor: 'grab',
          touchAction: 'none',
        }}
      >
        <span
          style={{
            width: 36,
            height: 4,
            borderRadius: 2,
            backgroundColor: 'var(--rule-strong)',
          }}
        />
      </div>

      {collapsed ? (
        /* Collapsed peek */
        redirect ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              padding: 0,
            }}
          >
            <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 3 }}>
              <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                <span className="kicker">{t.L('Recomandat · mai liber', 'Recommended · less busy')}</span>
                {discountLabel && (
                  <span
                    className="num"
                    style={{
                      fontSize: 12,
                      fontWeight: 700,
                      color: 'var(--accent-ink)',
                      background: 'var(--accent)',
                      padding: '2px 7px',
                      borderRadius: 'var(--r-xs)',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {discountLabel}
                  </span>
                )}
              </div>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'baseline',
                  gap: `2px ${ROW_SEP_W}px`,
                  overflow: 'hidden',
                  fontSize: 15.5,
                  fontWeight: 700,
                  letterSpacing: '-0.015em',
                  color: 'var(--ink)',
                  lineHeight: 1.25,
                }}
              >
                <span style={{ overflowWrap: 'anywhere' }}>{placeName(redirect.target.shortName, t)}</span>
                <span className="num" style={{ color: sevColor(redirect.toSeverity), fontWeight: 750, whiteSpace: 'nowrap' }}>
                  <RowSep weight={500} />
                  <span aria-hidden="true">{sevGlyph(redirect.toSeverity)} </span>
                  {t.L(`${redirect.toWait} min la coadă`, `${redirect.toWait} min queue`)}
                </span>
              </div>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'baseline',
                  gap: `2px ${ROW_SEP_W}px`,
                  overflow: 'hidden',
                  fontSize: 13,
                  fontWeight: 500,
                  color: 'var(--body)',
                  lineHeight: 1.3,
                }}
              >
                <span style={{ overflowWrap: 'anywhere' }}>
                  {t.L('Față de', 'Vs')} {placeName(redirect.origin.shortName, t)}
                </span>
                <span className="num" style={{ color: sevColor(redirect.fromSeverity), fontWeight: 650, whiteSpace: 'nowrap' }}>
                  <RowSep weight={500} />
                  <span aria-hidden="true">{sevGlyph(redirect.fromSeverity)} </span>
                  {t.L(`${redirect.fromWait} min la coadă`, `${redirect.fromWait} min queue`)}
                </span>
              </div>
              <div
                className="num"
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'baseline',
                  gap: `2px ${ROW_SEP_W}px`,
                  overflow: 'hidden',
                  fontSize: 12.5,
                  fontWeight: 550,
                  color: 'var(--muted)',
                  lineHeight: 1.3,
                }}
              >
                <span>{redirectWalkLabel}</span>
                {savedMin !== null && (
                  <>
                    <span style={{ color: 'var(--clear)', fontWeight: 700, whiteSpace: 'nowrap' }}>
                      <RowSep weight={550} />
                      {t.L(`Câștigi ${savedMin} min`, `Save ${savedMin} min`)}
                    </span>
                  </>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setCollapsed(false)}
              aria-expanded={false}
              aria-label={t.L('Deschide detalii', 'Open details')}
              className="qr-btn qr-btn-quiet"
              style={{
                minHeight: 44,
                height: 44,
                padding: '0 10px 0 12px',
                gap: 4,
                fontSize: 13,
                fontWeight: 650,
                flexShrink: 0,
              }}
            >
              <span>{t.L('Detalii', 'Details')}</span>
              <ChevronUp size={16} strokeWidth={2.4} aria-hidden="true" />
            </button>
          </div>
        ) : (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              padding: 0,
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div className="kicker">{peekKicker}</div>
              <div
                style={{
                  marginTop: 2,
                  fontSize: 17,
                  fontWeight: 650,
                  letterSpacing: '-0.02em',
                  color: 'var(--ink)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {peekTitle}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              {peekBadge}
              <RoundIconButton label={t.L('Deschide detalii', 'Open details')} onClick={() => setCollapsed(false)}>
                <ChevronUp size={18} strokeWidth={2.4} />
              </RoundIconButton>
            </div>
          </div>
        )
      ) : (
        <div>
          {/* Header: Apple Maps place card */}
          <div
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              justifyContent: 'space-between',
              gap: 8,
              padding: 0,
            }}
          >
            <div style={{ minWidth: 0, paddingTop: 2 }}>
              {redirect && (
                <div className="kicker" style={{ marginBottom: 4 }}>
                  {t.L('Recomandat · mai liber', 'Recommended · less busy')}
                </div>
              )}
              <h2 ref={headingRef} tabIndex={-1} className="text-title" style={{ margin: 0, fontSize: 26, color: 'var(--ink)', textWrap: 'balance', outline: 'none' }}>
                {headTitle}
              </h2>
              <div className="num" style={{ marginTop: 4, fontSize: 15, fontWeight: 500, color: 'var(--body)' }}>
                {headSub}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              {single && peekBadge}
              <RoundIconButton label={t.L('Restrânge panoul', 'Collapse panel')} onClick={() => setCollapsed(true)}>
                <ChevronDown size={18} strokeWidth={2.4} />
              </RoundIconButton>
            </div>
          </div>

          {/* Structured queue comparison: recommended destination first, units on both waits */}
          {redirect && (
            <div
              style={{
                marginTop: 12,
                borderRadius: TILE_R,
                background: 'var(--bg)',
                boxShadow: 'inset 0 0 0 1px var(--rule)',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'baseline',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '4px 10px',
                  padding: '10px 12px',
                  boxShadow: 'inset 3px 0 0 var(--clear)',
                }}
              >
                <span style={{ fontSize: 15.5, fontWeight: 750, color: 'var(--ink)', overflowWrap: 'anywhere' }}>
                  {placeName(redirect.target.shortName, t)}
                </span>
                <span className="num" style={{ fontSize: 15, fontWeight: 750, color: sevColor(redirect.toSeverity), whiteSpace: 'nowrap' }}>
                  <span aria-hidden="true">{sevGlyph(redirect.toSeverity)} </span>
                  {t.L(`${redirect.toWait} min la coadă`, `${redirect.toWait} min queue`)}
                </span>
              </div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'baseline',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '4px 10px',
                  padding: '9px 12px',
                  borderTop: '1px solid var(--rule)',
                }}
              >
                <span style={{ fontSize: 14, fontWeight: 550, color: 'var(--body)', overflowWrap: 'anywhere' }}>
                  {placeName(redirect.origin.shortName, t)}
                </span>
                <span className="num" style={{ fontSize: 14, fontWeight: 650, color: sevColor(redirect.fromSeverity), whiteSpace: 'nowrap' }}>
                  <span aria-hidden="true">{sevGlyph(redirect.fromSeverity)} </span>
                  {t.L(`${redirect.fromWait} min la coadă`, `${redirect.fromWait} min queue`)}
                </span>
              </div>
            </div>
          )}

          {/* Sponsor discount from the live Allocation */}
          {realDiscount && discountLabel && redirect && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 8,
                marginTop: 10,
                fontSize: 14,
                color: 'var(--body)',
              }}
            >
              <span
                className="num"
                style={{
                  fontWeight: 700,
                  fontSize: 13.5,
                  color: 'var(--accent-ink)',
                  background: 'var(--accent)',
                  height: 26,
                  padding: '0 8px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  borderRadius: 'var(--r-xs)',
                  flexShrink: 0,
                  whiteSpace: 'nowrap',
                }}
              >
                {discountLabel}
              </span>
              <span className="num" style={{ lineHeight: 1.35, minWidth: 0 }}>
                {t.L('plafonat la', 'capped at')} {ronFor(realDiscount.capRon, t.locale)} RON · {funderLineRo(redirect.alloc?.sponsorName, t.locale)}
                {slotsLeft !== null ? ` · ${t.count(slotsLeft, ['loc', 'locuri'], ['spot left', 'spots left'])}` : ''}
              </span>
            </div>
          )}

          {/* Same deadline policy the server applies at claim: walk from the verified zone + buffer */}
          {redirect && canClaim && (() => {
            const allowance = redeemAllowance(userZoneId, redirect.target.id);
            return allowance ? (
              <p className="num" style={{ margin: '8px 0 0', fontSize: 14, color: 'var(--body)', lineHeight: 1.45 }}>
                {t.locale === 'en' ? allowanceCopyEn(allowance) : allowanceCopyRo(allowance)}
              </p>
            ) : null;
          })()}

          {isUnder16 && redirect?.alloc && (
            <p
              style={{
                margin: '10px 0 0',
                fontSize: 14,
                color: 'var(--body)',
                lineHeight: 1.45,
              }}
            >
              {t.L(
                'Profil sub 16 ani: voucherele pentru baruri sunt dezactivate. Poți folosi traseul sau Apă Gratuită.',
                'Under-16 profile: bar vouchers are off. You can still use the route or Free Water.',
              )}
            </p>
          )}
          {isUnder18AtBar && redirect?.alloc && (
            <p style={{ margin: '10px 0 0', fontSize: 14, color: 'var(--body)', lineHeight: 1.45 }}>
              {t.L(
                `Voucherele la bar cer 18+ (se servește alcool). Traseul spre ${placeName(redirect.target.shortName, t)} rămâne gratuit.`,
                `Bar vouchers need 18+ (alcohol is served). The route to ${placeName(redirect.target.shortName, t)} stays free.`,
              )}
            </p>
          )}

          {/* Action tiles: equal width, one accent primary */}
          {(redirect || single) && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 16 }}>
              {redirect && canClaim ? (
                <>
                  <ActionTile
                    primary
                    icon={<Ticket size={20} strokeWidth={2.2} />}
                    label={!isOnline ? t.L('Conectează-te ca să revendici', 'Go online to claim') : claiming ? t.L('Se revendică…', 'Claiming…') : t.L('Vreau voucherul', 'Get the voucher')}
                    disabled={claiming || !isOnline}
                    onClick={() => onClaimVoucher(redirect.target.id)}
                  />
                  <ActionTile
                    icon={<Navigation size={19} strokeWidth={2.2} />}
                    label={t.L(`Traseu spre ${placeName(redirect.target.shortName, t)}`, `Route to ${placeName(redirect.target.shortName, t)}`)}
                    ariaLabel={t.L(
                      `Doar traseul spre ${placeName(redirect.target.shortName, t)}, alternativa sugerată (${t.dist(redirect.walkM)})`,
                      `Just the route to ${placeName(redirect.target.shortName, t)}, the suggested alternative (${t.dist(redirect.walkM)})`,
                    )}
                    onClick={() => onRouteOnly(redirect.target.id)}
                  />
                  {selectedVenueId !== redirect.target.id && (
                    <ActionTile
                      icon={<Navigation size={19} strokeWidth={2.2} />}
                      label={t.L(`Tot la ${placeName(redirect.origin.shortName, t)}`, `Stay at ${placeName(redirect.origin.shortName, t)}`)}
                      ariaLabel={
                        selectedVenueId === redirect.origin.id
                          ? t.L(`Traseu spre ${placeName(redirect.origin.shortName, t)}, locul ales de tine`, `Route to ${placeName(redirect.origin.shortName, t)}, your pick`)
                          : t.L(`Traseu spre ${placeName(redirect.origin.shortName, t)}`, `Route to ${placeName(redirect.origin.shortName, t)}`)
                      }
                      onClick={() => onRouteOnly(redirect.origin.id)}
                    />
                  )}
                  {canSquadRally && squad && (
                    <ActionTile
                      icon={<Users size={20} strokeWidth={2.2} />}
                      label={isMultiMemberSquad ? t.L(`Propune grup · ${squadSeats}`, `Propose to squad · ${squadSeats}`) : t.L(`Voucher de grup · ${squadSeats}`, `Squad voucher · ${squadSeats}`)}
                      ariaLabel={
                        isMultiMemberSquad
                          ? t.L(`Deschide aprobarea de grup · ${placeName(redirect.target.shortName, t)} · ${squadSeats} membri`, `Open squad approval · ${placeName(redirect.target.shortName, t)} · ${squadSeats} members`)
                          : t.L(`Voucher de grup · ${placeName(redirect.target.shortName, t)} · ${squadSeats} vouchere`, `Squad voucher · ${placeName(redirect.target.shortName, t)} · ${squadSeats} vouchers`)
                      }
                      disabled={!isMultiMemberSquad && claiming}
                      onClick={() => {
                        if (isMultiMemberSquad) {
                          onOpenSquadRally?.(redirect.target.id);
                        } else {
                          onClaimSquadRally(squad.squadId, redirect.target.id);
                        }
                      }}
                    />
                  )}
                </>
              ) : redirect ? (
                <>
                  <ActionTile
                    primary
                    ink
                    icon={<Navigation size={19} strokeWidth={2.2} />}
                    label={t.L(`Traseu spre ${placeName(redirect.target.shortName, t)} · ${t.dist(redirect.walkM)}`, `Route to ${placeName(redirect.target.shortName, t)} · ${t.dist(redirect.walkM)}`)}
                    ariaLabel={t.L(
                      `Traseu spre ${placeName(redirect.target.shortName, t)}, alternativa sugerată (${t.dist(redirect.walkM)})`,
                      `Route to ${placeName(redirect.target.shortName, t)}, the suggested alternative (${t.dist(redirect.walkM)})`,
                    )}
                    onClick={() => onRouteOnly(redirect.target.id)}
                  />
                  {selectedVenueId !== redirect.target.id && (
                    <ActionTile
                      icon={<Navigation size={19} strokeWidth={2.2} />}
                      label={t.L(`Tot la ${placeName(redirect.origin.shortName, t)}`, `Stay at ${placeName(redirect.origin.shortName, t)}`)}
                      ariaLabel={
                        selectedVenueId === redirect.origin.id
                          ? t.L(`Traseu spre ${placeName(redirect.origin.shortName, t)}, locul ales de tine`, `Route to ${placeName(redirect.origin.shortName, t)}, your pick`)
                          : t.L(`Traseu spre ${placeName(redirect.origin.shortName, t)}`, `Route to ${placeName(redirect.origin.shortName, t)}`)
                      }
                      onClick={() => onRouteOnly(redirect.origin.id)}
                    />
                  )}
                </>
              ) : single ? (
                <ActionTile
                  primary
                  ink
                  icon={<Navigation size={19} strokeWidth={2.2} />}
                  label={single.walkM > 0 ? t.L(`Arată traseul · ${t.dist(single.walkM)}`, `Show route · ${t.dist(single.walkM)}`) : t.L('Arată pe hartă', 'Show on map')}
                  ariaLabel={single.walkM > 0 ? t.L(`Arată traseul (${t.dist(single.walkM)})`, `Show route (${t.dist(single.walkM)})`) : t.L('Arată pe hartă', 'Show on map')}
                  onClick={() => onRouteOnly(single.venue.id)}
                />
              ) : null}
            </div>
          )}

          {/* Info grid: rounded stat tiles */}
          {redirect ? (
            <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
              <StatTile
                label={t.L('Mers pe jos', 'Walk')}
                value={<Figure n={String(redirect.walkMin)} unit="min" />}
                foot={t.dist(redirect.walkM)}
              />
              <StatTile
                label={t.L('Câștigi', 'You save')}
                value={
                  <Figure
                    n={savedMin !== null ? String(savedMin) : '–'}
                    unit="min"
                    color={savedMin !== null ? 'var(--clear)' : 'var(--ink)'}
                  />
                }
                foot={t.L('economie netă (cu mers)', 'net savings (incl. walk)')}
              />
            </div>
          ) : decision.mode === 'calm' && decision.nearby.length > 0 ? (
            /* Calm: inset grouped list of the shortest queues nearby */
            <ul
              style={{
                listStyle: 'none',
                margin: '14px 0 0',
                padding: 0,
                borderRadius: 'var(--r-md)',
                background: 'var(--bg)',
                overflow: 'hidden',
              }}
            >
              {decision.nearby.map((n, i) => (
                <li key={n.venue.id} style={{ borderTop: i === 0 ? undefined : '1px solid var(--rule)' }} className="qa-row">
                  <button
                    type="button"
                    className="qr-btn"
                    onClick={() => onSelectVenue(n.venue.id)}
                    style={{
                      width: '100%',
                      minHeight: 56,
                      justifyContent: 'space-between',
                      gap: 12,
                      padding: '6px 12px 6px 14px',
                      borderRadius: 0,
                      background: 'transparent',
                      color: 'inherit',
                      textAlign: 'left',
                    }}
                  >
                    <span style={{ minWidth: 0 }}>
                      <span style={{ display: 'block', fontSize: 16, fontWeight: 650, color: 'var(--ink)' }}>
                        {placeName(n.venue.shortName, t)}
                      </span>
                      <span className="num" style={{ fontSize: 13, fontWeight: 500, color: 'var(--body)' }}>
                        {KIND_KICKER[n.venue.kind]} · {t.dist(n.walkM)}
                      </span>
                    </span>
                    <WaitBadge
                      waitMin={n.wait}
                      severity={n.severity}
                      compact
                      isOfflineEstimate={live[n.venue.id]?.isOfflineEstimate}
                    />
                  </button>
                </li>
              ))}
            </ul>
          ) : null}

        </div>
      )}
    </section>
  );
}

/** English twin of allowanceCopyRo (same numbers). */
function allowanceCopyEn(a: NonNullable<ReturnType<typeof redeemAllowance>>): string {
  const total = Math.ceil(a.allowanceSec / 60);
  if (a.basis === 'at_venue') return `After you claim it, you have ${total} min to use it: you are already here.`;
  const walk = Math.max(1, Math.ceil(a.walkSec / 60));
  const why = a.basis === 'routed' ? '' : " (we don't know where you start, so we took the longest walk)";
  return `After you claim it, you have ${total} min: ${walk} min walk${why} + ${Math.round(a.bufferSec / 60)} min at the bar.`;
}

/** Place name with its walking distance in a muted tabular suffix. */
function PlaceWithDistance({ name, walkM, t }: { name: string; walkM: number; t: FanText }) {
  return (
    <>
      {name}
      <span className="num" style={{ color: 'var(--muted)', fontWeight: 500 }}>
        {' '}
        · {t.dist(walkM)}
      </span>
    </>
  );
}

/** 30 px round quiet button (iOS sheet control) inside a 44 px hit target. */
function RoundIconButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className="qr-btn"
      style={{
        width: 44,
        height: 44,
        margin: '0 -4px 0 0',
        padding: 0,
        flexShrink: 0,
        background: 'transparent',
        color: 'var(--muted)',
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 32,
          height: 32,
          borderRadius: 8,
          display: 'grid',
          placeItems: 'center',
          background: 'var(--fill)',
          color: 'var(--ink)',
        }}
      >
        {children}
      </span>
    </button>
  );
}

/** Sheet action. The primary one takes a full row; the rest share the next row. */
function ActionTile({
  icon,
  label,
  ariaLabel,
  primary = false,
  ink = false,
  disabled = false,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  ariaLabel?: string;
  primary?: boolean;
  /** Primary in ink (routes) instead of the accent (vouchers). */
  ink?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`qr-btn ${primary ? (ink ? 'qr-btn-primary' : 'qr-btn-accent') : 'qr-btn-quiet'}`}
      disabled={disabled}
      onClick={onClick}
      aria-label={ariaLabel}
      style={{
        flex: primary ? '1 1 100%' : '1 1 0',
        minWidth: 0,
        minHeight: primary ? 54 : 48,
        gap: 8,
        padding: '0 14px',
        borderRadius: TILE_R,
        fontSize: primary ? 17 : 15,
        fontWeight: 650,
      }}
    >
      {icon}
      <span
        className="num"
        style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
      >
        {label}
      </span>
    </button>
  );
}

/** Rounded stat tile: small label, big tabular figure, quiet footnote. */
function StatTile({ label, value, foot }: { label: string; value: React.ReactNode; foot?: React.ReactNode }) {
  return (
    <div
      style={{
        flex: '1 1 0',
        minWidth: 0,
        padding: '10px 12px',
        borderRadius: TILE_R,
        background: 'var(--bg)',
      }}
    >
      <div className="kicker">{label}</div>
      <div style={{ marginTop: 4 }}>{value}</div>
      {foot && (
        <div
          className="num"
          style={{
            marginTop: 4,
            fontSize: 13,
            fontWeight: 500,
            lineHeight: 1.3,
            color: 'var(--body)',
            overflowWrap: 'anywhere',
          }}
        >
          {foot}
        </div>
      )}
    </div>
  );
}

function Figure({
  n,
  unit,
  color = 'var(--ink)',
}: {
  n: React.ReactNode;
  unit?: string;
  color?: string;
}) {
  return (
    <span
      className="figure"
      style={{
        fontSize: 26,
        lineHeight: 1,
        color,
        whiteSpace: 'nowrap',
      }}
    >
      {n}
      {unit && (
        <small style={{ fontFamily: 'var(--sans)', fontSize: 14, marginLeft: 3, fontWeight: 650, letterSpacing: 0, color: 'var(--body)' }}>
          {unit}
        </small>
      )}
    </span>
  );
}

export default VenueBottomSheet;

