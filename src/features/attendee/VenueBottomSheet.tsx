import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Navigation, Ticket, Users } from 'lucide-react';
import type {
  CampaignAllocation,
  FrictionCode,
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
} from '@/engine/nibiru-venues';
import {
  WaitBadge,
  severityColor as sevColor,
  severityGlyph as sevGlyph,
  waitTrend as trendLabel,
} from '@/components/WaitBadge';
import { allocationDiscount, claimableAllocations, displayWait } from './fan-format';

export interface VenueBottomSheetProps {
  selectedVenueId: string | null;
  userZoneId: string | null;
  live: Record<string, VenueLiveState>;
  activeCampaign: VoucherCampaign | null;
  heatwaveActive: boolean;
  ambientTempC: number;
  squad: SquadGroup | null;
  ageBand: '16+' | 'under16' | 'unknown';
  isOnline: boolean;
  claiming: boolean;
  onClaimVoucher: (venueId: string) => void;
  onClaimSquadRally: (squadId: string, venueId: string) => void;
  /** Multi-member squads navigate to the Squad consent flow instead of claiming immediately. */
  onOpenSquadRally?: (venueId: string) => void;
  onRouteOnly: (venueId: string) => void;
  onSendFriction: (venueId: string, code: FrictionCode) => void;
  onSelectVenue: (venueId: string) => void;
  /** Reports the sheet's visible height so the map can frame Venues above it. */
  onHeightChange?: (px: number) => void;
}

const FRICTION_CHIPS: Array<{ code: FrictionCode; label: string }> = [
  { code: 'queue_surge', label: 'Coadă lungă' },
  { code: 'stock_out', label: 'Fără gheață' },
  { code: 'heat_water', label: 'Cald / Apă' },
  { code: 'pos_offline', label: 'POS picat' },
];

/** Tiles and buttons inside the sheet use the control radius. */
const TILE_R = 'var(--r-sm)';

const KIND_KICKER: Record<string, string> = {
  stage: 'Scenă',
  bar: 'Bar',
  food: 'Mâncare',
  water: 'Hidratare gratuită',
  toilet: 'Toalete',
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
  onRouteOnly,
  onSendFriction,
  onSelectVenue,
  onHeightChange,
}: VenueBottomSheetProps) {
  // Start at the peek so the whole map is visible; a tap on a Venue opens the sheet.
  const [collapsed, setCollapsed] = useState(true);
  const [sentFriction, setSentFriction] = useState<Record<string, number>>({});
  const [showFriction, setShowFriction] = useState(false);
  const [dragY, setDragY] = useState(0);
  const dragRef = useRef<{ startY: number; id: number } | null>(null);
  const sheetRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (selectedVenueId) setCollapsed(false);
  }, [selectedVenueId]);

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
      .map((id) => ({
        id,
        score: displayWait(live[id]) + (origin ? walkMinBetween(origin.id, id) : walkMinBetween(here, id)),
      }))
      .sort((a, b) => a.score - b.score);

    let targetId: string | null = null;
    if (selected && candidates.some((c) => c.id === selected.id)) targetId = selected.id;
    else if (!selected || selected.id === originId) targetId = candidates[0]?.id ?? null;

    if (origin && targetId) {
      const target = VENUE_BY_ID[targetId];
      const fromWait = displayWait(live[origin.id]);
      const toWait = displayWait(live[target.id]);
      const alloc = claimable.find((x) => x.venueId === target.id);
      const sameOrigin = origin.id === activeCampaign?.originVenueId;
      const walkMinOT = (sameOrigin ? alloc?.walkMin : undefined) ?? walkMinBetween(origin.id, target.id);
      // Only compare when the switch really pays off: a busy Origin bar and at least 3 min saved.
      if (isBusyBar(origin, live[origin.id]) && fromWait - toWait - walkMinOT >= 3) {
        return {
          mode: 'redirect',
          origin,
          target,
          fromWait,
          toWait,
          fromSeverity: live[origin.id]?.severity ?? 'clear',
          toSeverity: live[target.id]?.severity ?? 'clear',
          // The server's canonical Origin -> Target walk when an Allocation exists
          walkM: (sameOrigin ? alloc?.walkMeters : undefined) ?? walkMetersBetween(origin.id, target.id),
          walkMin: walkMinOT,
          alloc,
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
    const nearby = NIBIRU_VENUES.filter((v) => v.kind !== 'stage' && live[v.id]?.opStatus === 'open')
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

  const frictionVenue: VenueNode | null =
    (selectedVenueId ? VENUE_BY_ID[selectedVenueId] : null) ??
    (decision.mode === 'redirect' ? decision.origin : decision.mode === 'single' ? decision.venue : null);

  const handleFriction = (code: FrictionCode) => {
    if (!frictionVenue) return;
    onSendFriction(frictionVenue.id, code);
    setSentFriction((prev) => ({ ...prev, [`${frictionVenue.id}:${code}`]: Date.now() }));
  };

  const isUnder16 = ageBand === 'under16';

  const redirect = decision.mode === 'redirect' ? decision : null;
  const single = decision.mode === 'single' ? decision : null;
  const singleLive = single ? live[single.venue.id] : undefined;
  const targetLive = redirect ? live[redirect.target.id] : undefined;
  const discount = redirect ? allocationDiscount(redirect.alloc, activeCampaign) : null;
  const slotsLeft = redirect?.alloc ? Math.max(0, redirect.alloc.cap - redirect.alloc.claimed) : null;
  const canClaim = Boolean(redirect?.alloc && discount && !isUnder16 && targetLive?.opStatus === 'open');
  const isMultiMemberSquad = squad !== null && squad.members.length > 1;
  const canSquadRally =
    canClaim && squad !== null && (isMultiMemberSquad ? Boolean(onOpenSquadRally) : isOnline);
  const savedMin = redirect ? Math.max(0, redirect.fromWait - redirect.toWait - redirect.walkMin) : 0;
  const squadSeats = squad ? Math.min(8, squad.members.length) : 0;

  // ---- Peek line ----
  let peekKicker = 'Lângă tine';
  let peekTitle: React.ReactNode = 'Cozi scurte în jur';
  let peekBadge: React.ReactNode = null;
  if (redirect) {
    peekKicker = discount ? `Mai liber · −${discount.pct}%` : 'Mai liber';
    peekTitle = (
      <>
        {redirect.origin.shortName}{' '}
        <span className="num" style={{ color: sevColor(redirect.fromSeverity) }}>
          {redirect.fromWait}
        </span>{' '}
        → {redirect.target.shortName}{' '}
        <span className="num" style={{ color: sevColor(redirect.toSeverity) }}>
          {redirect.toWait} min
        </span>
      </>
    );
  } else if (single) {
    peekKicker = KIND_KICKER[single.venue.kind];
    peekTitle = <PlaceWithDistance name={single.venue.shortName} walkM={single.walkM} />;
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
    peekTitle = <PlaceWithDistance name={n.venue.shortName} walkM={n.walkM} />;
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
    ? redirect.target.shortName
    : single
      ? single.venue.name
      : 'Cele mai scurte cozi lângă tine';
  const headSub = redirect
    ? `${redirect.origin.shortName} e ${redirect.fromSeverity === 'jam' ? 'plin' : 'aglomerat'} · ${redirect.walkM} m · ${redirect.walkMin} min de mers`
    : single
      ? [
          KIND_KICKER[single.venue.kind],
          // zoneLabel carries a distance from the stage; the fan's own walk is the one that counts.
          single.venue.zoneLabel.split(' · ')[0],
          single.walkM > 0 ? `${single.walkMin} min pe jos` : 'ești aici',
          single.venue.kind === 'stage'
            ? `${single.venue.capacityPersons.toLocaleString('ro-RO')} pers.`
            : single.venue.kind === 'water'
              ? 'gratuit'
              : singleLive?.isOfflineEstimate
                ? 'estimat orar'
                : singleLive
                  ? trendLabel(singleLive.severity, singleLive.waitVelocityPerMin)
                  : null,
        ]
          .filter(Boolean)
          .join(' · ')
      : 'Lângă tine · fără aglomerație';

  return (
    <section
      ref={sheetRef}
      aria-label="Detalii punct selectat"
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
        // Leave a strip of map visible above the sheet; the rest scrolls inside it.
        maxHeight: 'min(62%, calc(100% - var(--head-h) - var(--dock-h) - 24px))',
        overflowY: 'auto',
        overscrollBehavior: 'contain',
      }}
    >
      {/* Grabber: drag or tap to snap between peek and expanded */}
      <div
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
        aria-label={collapsed ? 'Extinde panoul' : 'Restrânge panoul'}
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
            <RoundIconButton label="Deschide detalii" onClick={() => setCollapsed(false)}>
              <ChevronUp size={18} strokeWidth={2.4} />
            </RoundIconButton>
          </div>
        </div>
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
              <h2 className="text-title" style={{ margin: 0, fontSize: 26, color: 'var(--ink)', textWrap: 'balance' }}>
                {headTitle}
              </h2>
              <div className="num" style={{ marginTop: 4, fontSize: 15, fontWeight: 500, color: 'var(--body)' }}>
                {headSub}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              {single && peekBadge}
              <RoundIconButton label="Restrânge panoul" onClick={() => setCollapsed(true)}>
                <ChevronDown size={18} strokeWidth={2.4} />
              </RoundIconButton>
            </div>
          </div>

          {/* Sponsor discount from the live Allocation */}
          {canClaim && discount && redirect && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                marginTop: 12,
                fontSize: 14,
                color: 'var(--body)',
              }}
            >
              <span
                className="num"
                style={{
                  fontWeight: 700,
                  fontSize: 14,
                  color: 'var(--accent-ink)',
                  background: 'var(--accent)',
                  height: 26,
                  padding: '0 8px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  borderRadius: 'var(--r-xs)',
                  flexShrink: 0,
                }}
              >
                −{discount.pct}%
              </span>
              <span className="num" style={{ lineHeight: 1.35, minWidth: 0 }}>
                plafonat la {discount.capRon} RON · {redirect.alloc?.sponsorName}
                {slotsLeft !== null ? ` · ${slotsLeft} locuri` : ''}
              </span>
            </div>
          )}

          {isUnder16 && redirect?.alloc && (
            <p
              style={{
                margin: '10px 0 0',
                fontSize: 14,
                color: 'var(--body)',
                lineHeight: 1.45,
              }}
            >
              Profil sub 16 ani: voucherele pentru baruri sunt dezactivate. Poți folosi traseul sau Apa Gratuită.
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
                    label={!isOnline ? 'Conectează-te ca să revendici' : claiming ? 'Se revendică…' : 'Vreau voucherul'}
                    disabled={claiming || !isOnline}
                    onClick={() => onClaimVoucher(redirect.target.id)}
                  />
                  <ActionTile
                    icon={<Navigation size={19} strokeWidth={2.2} />}
                    label="Doar traseul"
                    onClick={() => onRouteOnly(redirect.target.id)}
                  />
                  {canSquadRally && squad && (
                    <ActionTile
                      icon={<Users size={20} strokeWidth={2.2} />}
                      label={isMultiMemberSquad ? `Propune grup · ${squadSeats}` : `Squad Rally · ${squadSeats}`}
                      ariaLabel={
                        isMultiMemberSquad
                          ? `Deschide aprobarea de grup · ${redirect.target.shortName} · ${squadSeats} membri`
                          : `Squad Rally · ${redirect.target.shortName} · ${squadSeats} vouchere`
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
                <ActionTile
                  primary
                  ink
                  icon={<Navigation size={19} strokeWidth={2.2} />}
                  label={`Traseu spre ${redirect.target.shortName} · ${redirect.walkM} m`}
                  ariaLabel={`Traseu spre ${redirect.target.shortName} (${redirect.walkM} m)`}
                  onClick={() => onRouteOnly(redirect.target.id)}
                />
              ) : single ? (
                <ActionTile
                  primary
                  ink
                  icon={<Navigation size={19} strokeWidth={2.2} />}
                  label={single.walkM > 0 ? `Arată traseul · ${single.walkM} m` : 'Arată pe hartă'}
                  ariaLabel={single.walkM > 0 ? `Arată traseul (${single.walkM} m)` : 'Arată pe hartă'}
                  onClick={() => onRouteOnly(single.venue.id)}
                />
              ) : null}
            </div>
          )}

          {/* Info grid: rounded stat tiles */}
          {redirect ? (
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <StatTile
                label="Coadă"
                value={<WaitValue sev={redirect.toSeverity} min={redirect.toWait} />}
                foot={redirect.target.shortName}
              />
              <StatTile
                label="Câștigi"
                value={
                  <Figure
                    n={savedMin > 0 ? `−${savedMin}` : '0'}
                    unit="min"
                    color={savedMin > 0 ? 'var(--clear)' : 'var(--ink)'}
                  />
                }
                foot={
                  <>
                    {redirect.origin.shortName} acum{' '}
                    <span style={{ color: sevColor(redirect.fromSeverity), whiteSpace: 'nowrap' }}>
                      {sevGlyph(redirect.fromSeverity)} {redirect.fromWait} min
                    </span>
                  </>
                }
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
                        {n.venue.shortName}
                      </span>
                      <span className="num" style={{ fontSize: 13, fontWeight: 500, color: 'var(--body)' }}>
                        {KIND_KICKER[n.venue.kind]} · {n.walkM} m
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

          {/* 1-tap friction pulse */}
          {frictionVenue && frictionVenue.kind !== 'stage' && (
            <div style={{ marginTop: 12 }}>
              <button
                type="button"
                className="qr-btn"
                aria-expanded={showFriction}
                onClick={() => setShowFriction((v) => !v)}
                style={{
                  height: 36,
                  minHeight: 36,
                  padding: '0 2px',
                  gap: 4,
                  background: 'transparent',
                  color: 'var(--muted)',
                  fontSize: 14,
                  fontWeight: 600,
                }}
              >
                Semnalează o problemă la {frictionVenue.shortName}
                {showFriction ? <ChevronUp size={15} strokeWidth={2.4} /> : <ChevronDown size={15} strokeWidth={2.4} />}
              </button>
              {showFriction && (
              <div
                className="no-scrollbar"
                style={{
                  display: 'flex',
                  gap: 8,
                  overflowX: 'auto',
                  margin: '0 -16px',
                  padding: '0 16px',
                }}
              >
                {FRICTION_CHIPS.map((chip) => {
                  const key = `${frictionVenue.id}:${chip.code}`;
                  const wasSent = Boolean(sentFriction[key] && Date.now() - sentFriction[key] < 12000);
                  return (
                    <button
                      key={chip.code}
                      type="button"
                      onClick={() => handleFriction(chip.code)}
                      className="chip qr-btn"
                      aria-pressed={wasSent}
                      style={{
                        flex: 'none',
                        height: 40,
                        padding: '0 16px',
                        fontSize: 14,
                        background: wasSent ? 'var(--clear-bg)' : 'var(--fill)',
                        color: wasSent ? 'var(--clear)' : 'var(--ink)',
                      }}
                    >
                      {wasSent && <Check size={14} strokeWidth={2.6} />}
                      {wasSent ? 'Trimis' : chip.label}
                    </button>
                  );
                })}
              </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** Place name with its walking distance in a muted tabular suffix. */
function PlaceWithDistance({ name, walkM }: { name: string; walkM: number }) {
  return (
    <>
      {name}
      <span className="num" style={{ color: 'var(--muted)', fontWeight: 500 }}>
        {' '}
        · {walkM} m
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
  small = false,
}: {
  n: React.ReactNode;
  unit?: string;
  color?: string;
  small?: boolean;
}) {
  return (
    <span
      className="figure"
      style={{
        fontSize: small ? 20 : 26,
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

/** Wait figure in its state colour with the shape glyph. */
function WaitValue({ sev, min }: { sev: QueueSeverity; min: number }) {
  const color = sevColor(sev);
  if (sev === 'paused' || sev === 'outage') {
    return <Figure n={`✕ ${sev === 'paused' ? 'Pauză' : 'Defect'}`} color={color} small />;
  }
  return (
    <Figure
      n={
        <>
          <span style={{ fontSize: 12, marginRight: 4, verticalAlign: 3 }} aria-hidden="true">
            {sevGlyph(sev)}
          </span>
          {min}
        </>
      }
      unit="min"
      color={color}
    />
  );
}

export default VenueBottomSheet;
