import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Navigation, Users, Check, Droplets } from 'lucide-react';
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
import { WaitBadge } from '@/components/WaitBadge';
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

const KIND_KICKER: Record<string, string> = {
  stage: 'Scenă',
  bar: 'Bar',
  food: 'Mâncare',
  water: 'Hidratare gratuită',
  toilet: 'Toalete',
};

/** A bar counts as busy when it is jammed, or building past 8 min. */
const BUSY_MIN = 8;

function nearestWaterId(fromZoneId: string | null): string {
  const from = fromZoneId ?? 'bar-nord';
  return ['water-sud', 'water-center'].sort((a, b) => walkMetersBetween(from, a) - walkMetersBetween(from, b))[0];
}

function isBusyBar(v: VenueNode, st: VenueLiveState | undefined): boolean {
  if (!st || v.kind !== 'bar' || st.opStatus !== 'open') return false;
  return st.severity === 'jam' || (st.severity === 'build' && displayWait(st) >= BUSY_MIN);
}

function severityInk(sev: QueueSeverity): string {
  if (sev === 'jam') return 'var(--jam)';
  if (sev === 'build') return 'var(--build)';
  if (sev === 'paused' || sev === 'outage') return 'var(--muted)';
  return 'var(--clear)';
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
  onRouteOnly,
  onSendFriction,
  onSelectVenue,
  onHeightChange,
}: VenueBottomSheetProps) {
  // Start at the peek so the whole map is visible; a tap on a Venue opens the sheet.
  const [collapsed, setCollapsed] = useState(true);
  const [sentFriction, setSentFriction] = useState<Record<string, number>>({});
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

  const heatFirst = heatwaveActive && ambientTempC > 30;
  const isUnder16 = ageBand === 'under16';

  const redirect = decision.mode === 'redirect' ? decision : null;
  const targetLive = redirect ? live[redirect.target.id] : undefined;
  const discount = redirect ? allocationDiscount(redirect.alloc, activeCampaign) : null;
  const slotsLeft = redirect?.alloc ? Math.max(0, redirect.alloc.cap - redirect.alloc.claimed) : null;
  const canClaim = Boolean(redirect?.alloc && discount && !isUnder16 && targetLive?.opStatus === 'open');
  const canSquadRally = canClaim && squad !== null && isOnline;
  const savedMin = redirect ? Math.max(0, redirect.fromWait - redirect.toWait - redirect.walkMin) : 0;

  // ---- Peek line ----
  let peekKicker = 'Lângă tine';
  let peekTitle: React.ReactNode = 'Cozi scurte în jur';
  let peekBadge: React.ReactNode = null;
  if (redirect) {
    peekKicker = discount ? `Mai liber · −${discount.pct}%` : 'Mai liber';
    peekTitle = (
      <>
        {redirect.origin.shortName} <span className="font-mono-tabular">{redirect.fromWait}</span> →{' '}
        {redirect.target.shortName}{' '}
        <span className="font-mono-tabular" style={{ color: severityInk(redirect.toSeverity) }}>
          {redirect.toWait} min
        </span>
      </>
    );
  } else if (decision.mode === 'single') {
    const st = live[decision.venue.id];
    peekKicker = KIND_KICKER[decision.venue.kind];
    peekTitle = `${decision.venue.shortName} · ${decision.walkM} m`;
    if (st && decision.venue.kind !== 'stage') {
      peekBadge = (
        <WaitBadge waitMin={displayWait(st)} severity={st.severity} compact isOfflineEstimate={st.isOfflineEstimate} />
      );
    }
  } else if (decision.mode === 'calm' && decision.nearby[0]) {
    const n = decision.nearby[0];
    peekTitle = `${n.venue.shortName} · ${n.walkM} m`;
    peekBadge = <WaitBadge waitMin={n.wait} severity={n.severity} compact />;
  }

  return (
    <section
      ref={sheetRef}
      aria-label="Detalii punct selectat"
      className="animate-sheet-in"
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 7,
        backgroundColor: 'var(--raised)',
        borderRadius: '20px 20px 0 0',
        boxShadow: '0 -1px 0 var(--glass-border), 0 -20px 44px -20px rgba(0, 0, 0, 0.5)',
        padding: '0 18px 14px',
        transform: dragY ? `translateY(${dragY}px)` : undefined,
        transition: dragRef.current ? 'none' : 'transform 220ms var(--ease-drawer)',
        maxHeight: '78%',
        overflowY: 'auto',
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
          width: '100%',
          height: 24,
          cursor: 'grab',
          touchAction: 'none',
        }}
      >
        <span style={{ width: 36, height: 4, borderRadius: 2, backgroundColor: 'var(--rule-strong)' }} />
      </div>

      {collapsed ? (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <div style={{ minWidth: 0 }}>
            <div className="kicker">{peekKicker}</div>
            <div
              style={{
                fontSize: 16,
                fontWeight: 600,
                letterSpacing: '-0.015em',
                color: 'var(--ink)',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {peekTitle}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {peekBadge}
            <button
              type="button"
              onClick={() => setCollapsed(false)}
              className="qr-btn qr-btn-quiet"
              style={{ height: 44, width: 44, borderRadius: 12, padding: 0 }}
              aria-label="Deschide detalii"
            >
              <ChevronUp size={16} />
            </button>
          </div>
        </div>
      ) : (
        <div>
          {/* Header row */}
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ minWidth: 0 }}>
              <div className="kicker">
                {redirect
                  ? `${redirect.origin.shortName} e ${redirect.fromSeverity === 'jam' ? 'plin' : 'aglomerat'}`
                  : decision.mode === 'single'
                    ? `${KIND_KICKER[decision.venue.kind]} · ${decision.venue.zoneLabel}`
                    : 'Lângă tine · fără aglomerație'}
              </div>
              <h2
                style={{
                  margin: '4px 0 0',
                  fontSize: 19,
                  lineHeight: 1.2,
                  fontWeight: 600,
                  letterSpacing: '-0.02em',
                  color: 'var(--ink)',
                }}
              >
                {redirect
                  ? `${redirect.target.shortName}: ${redirect.toWait} min, la ${redirect.walkMin} min de mers.`
                  : decision.mode === 'single'
                    ? decision.venue.name
                    : 'Cele mai scurte cozi lângă tine'}
              </h2>
            </div>
            <button
              type="button"
              onClick={() => setCollapsed(true)}
              className="qr-btn"
              style={{
                background: 'transparent',
                color: 'var(--muted)',
                width: 44,
                height: 44,
                margin: '-10px -12px 0 0',
                padding: 0,
                flexShrink: 0,
              }}
              aria-label="Restrânge panoul"
            >
              <ChevronDown size={18} />
            </button>
          </div>

          {/* Body */}
          {redirect ? (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr auto 1fr',
                alignItems: 'end',
                margin: '10px 0',
                padding: '9px 0',
                borderTop: '1px solid var(--rule)',
                borderBottom: '1px solid var(--rule)',
              }}
            >
              <div>
                <div style={{ fontSize: 11.5, color: 'var(--muted)', marginBottom: 2 }}>
                  {redirect.origin.shortName} · acum
                </div>
                <div
                  className="font-mono-tabular"
                  style={{
                    fontSize: 25,
                    fontWeight: 500,
                    letterSpacing: '-0.02em',
                    lineHeight: 1,
                    color: severityInk(redirect.fromSeverity),
                  }}
                >
                  {redirect.fromWait}
                  <small style={{ fontSize: 12.5, marginLeft: 3, color: 'var(--muted)', fontWeight: 400 }}>min</small>
                </div>
              </div>
              <div style={{ color: 'var(--muted)', padding: '0 10px 3px', fontSize: 15, textAlign: 'center' }}>
                →
                {savedMin > 0 && (
                  <div className="font-mono-tabular" style={{ fontSize: 10, color: 'var(--clear)', marginTop: 2 }}>
                    −{savedMin} min
                  </div>
                )}
              </div>
              <div>
                <div style={{ fontSize: 11.5, color: 'var(--muted)', marginBottom: 2 }}>
                  {redirect.target.shortName} · {redirect.walkM} m
                </div>
                <div
                  className="font-mono-tabular"
                  style={{
                    fontSize: 25,
                    fontWeight: 500,
                    letterSpacing: '-0.02em',
                    lineHeight: 1,
                    color: severityInk(redirect.toSeverity),
                  }}
                >
                  {redirect.toWait}
                  <small style={{ fontSize: 12.5, marginLeft: 3, color: 'var(--muted)', fontWeight: 400 }}>min</small>
                </div>
              </div>
            </div>
          ) : decision.mode === 'single' ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                margin: '10px 0',
                padding: '9px 0',
                borderTop: '1px solid var(--rule)',
                borderBottom: '1px solid var(--rule)',
              }}
            >
              <div style={{ fontSize: 13, color: 'var(--body)', lineHeight: 1.4 }}>
                {decision.venue.kind === 'water'
                  ? `Apă potabilă gratuită · ${decision.walkM} m (${decision.walkMin} min pe jos)`
                  : decision.venue.kind === 'stage'
                    ? `Capacitate ${decision.venue.capacityPersons.toLocaleString('ro-RO')} pers · ${decision.walkM} m`
                    : `${decision.walkM} m de tine · ${decision.walkMin} min pe jos`}
              </div>
              {live[decision.venue.id] && decision.venue.kind !== 'stage' && (
                <WaitBadge
                  waitMin={displayWait(live[decision.venue.id])}
                  severity={live[decision.venue.id].severity}
                  velocity={live[decision.venue.id].waitVelocityPerMin}
                  isOfflineEstimate={live[decision.venue.id].isOfflineEstimate}
                />
              )}
            </div>
          ) : decision.mode === 'calm' ? (
            <ul style={{ listStyle: 'none', margin: '8px 0 10px', padding: 0, borderTop: '1px solid var(--rule)' }}>
              {decision.nearby.map((n) => (
                <li key={n.venue.id} style={{ borderBottom: '1px solid var(--rule)' }}>
                  <button
                    type="button"
                    onClick={() => onSelectVenue(n.venue.id)}
                    style={{
                      width: '100%',
                      minHeight: 48,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                      padding: '6px 0',
                      background: 'transparent',
                      border: 0,
                      color: 'inherit',
                      textAlign: 'left',
                      cursor: 'pointer',
                    }}
                  >
                    <span style={{ minWidth: 0 }}>
                      <span style={{ display: 'block', fontSize: 14, fontWeight: 600, color: 'var(--ink)' }}>
                        {n.venue.shortName}
                      </span>
                      <span className="font-mono-tabular" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                        {KIND_KICKER[n.venue.kind]} · {n.walkM} m
                      </span>
                    </span>
                    <WaitBadge waitMin={n.wait} severity={n.severity} compact />
                  </button>
                </li>
              ))}
            </ul>
          ) : null}

          {heatFirst && !(decision.mode === 'single' && decision.venue.kind === 'water') && (
            <button
              type="button"
              onClick={() => onSelectVenue(nearestWaterId(userZoneId))}
              className="qr-btn"
              style={{
                width: '100%',
                justifyContent: 'flex-start',
                minHeight: 44,
                padding: 0,
                marginBottom: 6,
                background: 'transparent',
                color: 'var(--body)',
                fontSize: 13,
                fontWeight: 500,
                textAlign: 'left',
              }}
            >
              <Droplets size={15} style={{ color: 'var(--clear)', flexShrink: 0 }} />
              <span>
                {Math.round(ambientTempC)} °C · întâi apă gratuită la {VENUE_BY_ID[nearestWaterId(userZoneId)].shortName}
              </span>
            </button>
          )}

          {/* Sponsor discount from the live Allocation */}
          {canClaim && discount && redirect && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 9,
                fontSize: 12.5,
                color: 'var(--body)',
                marginBottom: 11,
              }}
            >
              <span
                className="font-mono-tabular"
                style={{
                  fontWeight: 600,
                  fontSize: 11.5,
                  color: 'var(--paper-ink)',
                  backgroundColor: 'var(--paper)',
                  padding: '3px 6px',
                  borderRadius: 4,
                  flexShrink: 0,
                }}
              >
                −{discount.pct}%
              </span>
              <span style={{ lineHeight: 1.35 }}>
                plafonat la {discount.capRon} RON · {redirect.alloc?.sponsorName}
                {slotsLeft !== null ? ` · ${slotsLeft} locuri` : ''}
              </span>
            </div>
          )}

          {isUnder16 && redirect?.alloc && (
            <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 10, lineHeight: 1.4 }}>
              Profil sub 16 ani: voucherele pentru baruri sunt dezactivate. Poți folosi traseul sau Apa Gratuită.
            </div>
          )}

          {/* Actions */}
          {redirect && canClaim ? (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8 }}>
              <button
                type="button"
                className="qr-btn qr-btn-primary"
                disabled={claiming || !isOnline}
                onClick={() => onClaimVoucher(redirect.target.id)}
                style={{ height: 46, fontSize: isOnline ? 15 : 13, padding: '0 12px', whiteSpace: 'nowrap' }}
              >
                {!isOnline ? (
                  'Conectează-te ca să revendici'
                ) : claiming ? (
                  'Se revendică…'
                ) : (
                  'Vreau voucherul'
                )}
              </button>
              <button
                type="button"
                className="qr-btn qr-btn-quiet"
                onClick={() => onRouteOnly(redirect.target.id)}
                style={{ height: 46, fontSize: 14, fontWeight: 500, padding: '0 14px' }}
              >
                <Navigation size={14} />
                Doar traseul
              </button>
            </div>
          ) : redirect ? (
            <button
              type="button"
              className="qr-btn qr-btn-primary"
              onClick={() => onRouteOnly(redirect.target.id)}
              style={{ width: '100%', height: 46, fontSize: 14.5, padding: '0 14px' }}
            >
              <Navigation size={15} />
              Traseu spre {redirect.target.shortName} ({redirect.walkM} m)
            </button>
          ) : decision.mode === 'single' ? (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8 }}>
              <button
                type="button"
                className="qr-btn qr-btn-primary"
                onClick={() => onRouteOnly(decision.venue.id)}
                style={{ height: 44, fontSize: 14.5, padding: '0 14px' }}
              >
                <Navigation size={15} />
                Arată traseul ({decision.walkM} m)
              </button>
            </div>
          ) : null}

          {canSquadRally && squad && redirect && (
            <button
              type="button"
              className="qr-btn qr-btn-quiet"
              disabled={claiming}
              onClick={() => onClaimSquadRally(squad.squadId, redirect.target.id)}
              style={{ marginTop: 8, width: '100%', height: 44, fontSize: 13, fontWeight: 500, padding: '0 12px' }}
            >
              <Users size={14} />
              <span>
                Squad Rally · {redirect.target.shortName} · {Math.min(8, squad.members.length)} vouchere
              </span>
            </button>
          )}

          {/* 1-tap friction pulse */}
          {frictionVenue && frictionVenue.kind !== 'stage' && (
            <div style={{ marginTop: 11, paddingTop: 9, borderTop: '1px solid var(--rule)' }}>
              <div style={{ marginBottom: 6 }}>
                <span className="kicker" style={{ fontSize: 9.5 }}>
                  Semnalează rapid · {frictionVenue.shortName}
                </span>
              </div>
              <div
                style={{
                  display: 'flex',
                  gap: 6,
                  overflowX: 'auto',
                  scrollbarWidth: 'none',
                  margin: '0 -18px',
                  padding: '0 18px',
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
                      className="qr-btn"
                      aria-pressed={wasSent}
                      style={{
                        flex: 'none',
                        height: 44,
                        padding: '0 12px',
                        borderRadius: 10,
                        fontSize: 13,
                        fontWeight: 500,
                        backgroundColor: wasSent ? 'var(--raised-2)' : 'transparent',
                        color: wasSent ? 'var(--clear)' : 'var(--body)',
                        boxShadow: `inset 0 0 0 1px ${wasSent ? 'var(--clear)' : 'var(--rule-strong)'}`,
                      }}
                    >
                      {wasSent && <Check size={11} />}
                      {wasSent ? 'Trimis' : chip.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export default VenueBottomSheet;
