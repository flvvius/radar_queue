import React, { useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Navigation, Users, Check, Droplets } from 'lucide-react';
import type {
  FrictionCode,
  SquadGroup,
  VenueLiveState,
  VoucherCampaign,
} from '@/engine/types';
import {
  TARGET_BAR_IDS,
  VENUE_BY_ID,
  walkMetersBetween,
  walkMinBetween,
} from '@/engine/nibiru-venues';
import { WaitBadge } from '@/components/WaitBadge';

export interface VenueBottomSheetProps {
  selectedVenueId: string | null;
  userZoneId: string | null;
  live: Record<string, VenueLiveState>;
  activeCampaign: VoucherCampaign | null;
  heatwaveActive: boolean;
  ambientTempC: number;
  squad: SquadGroup | null;
  ageBand: '16+' | 'under16' | 'unknown';
  claiming: boolean;
  onClaimVoucher: (venueId: string) => void;
  onClaimSquadRally: (squadId: string, venueId: string) => void;
  onRouteOnly: (venueId: string) => void;
  onSendFriction: (venueId: string, code: FrictionCode) => void;
  onSelectVenue: (venueId: string) => void;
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

function nearestWaterId(fromZoneId: string | null): string {
  const from = fromZoneId ?? 'bar-nord';
  const waters = ['water-sud', 'water-center'];
  return waters.sort((a, b) => walkMetersBetween(from, a) - walkMetersBetween(from, b))[0];
}

export function VenueBottomSheet({
  selectedVenueId,
  userZoneId,
  live,
  activeCampaign,
  heatwaveActive,
  ambientTempC,
  squad,
  ageBand,
  claiming,
  onClaimVoucher,
  onClaimSquadRally,
  onRouteOnly,
  onSendFriction,
  onSelectVenue,
}: VenueBottomSheetProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [sentFriction, setSentFriction] = useState<Record<string, number>>({});
  const [dragY, setDragY] = useState(0);
  const dragRef = useRef<{ startY: number; id: number } | null>(null);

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

  // Pick the best quiet bar when comparing from a jammed bar (e.g. Bar Nord -> Sunset Bar)
  const decision = useMemo(() => {
    const selected = selectedVenueId ? VENUE_BY_ID[selectedVenueId] : null;
    const originId = userZoneId ?? 'bar-nord';

    // Determine best active allocation target or quietest open target bar
    const openTargets = TARGET_BAR_IDS.map((id) => ({
      id,
      venue: VENUE_BY_ID[id],
      st: live[id],
      alloc: activeCampaign?.allocations.find(
        (a) => a.venueId === id && a.status === 'active' && a.claimed < a.cap,
      ),
    }))
      .filter((t) => t.st && t.st.opStatus === 'open' && t.st.severity !== 'paused')
      .sort((a, b) => {
        // Prefer bars with active campaign allocation and lowest effective wait
        const aScore = (a.st?.effectiveWaitMin ?? 30) - (a.alloc ? 3 : 0);
        const bScore = (b.st?.effectiveWaitMin ?? 30) - (b.alloc ? 3 : 0);
        return aScore - bScore;
      });

    const bestTarget = openTargets[0]?.venue ?? VENUE_BY_ID['sunset-bar'];

    // If user selected a jammed venue (e.g. Bar Nord) or nothing, show Origin -> Best Quiet Target comparison
    if (!selected || selected.id === 'bar-nord' || (selected.kind === 'bar' && (live[selected.id]?.effectiveWaitMin ?? 0) >= 14)) {
      const fromVenue = selected ?? VENUE_BY_ID[originId] ?? VENUE_BY_ID['bar-nord'];
      const toVenue = bestTarget;
      const fromSt = live[fromVenue.id];
      const toSt = live[toVenue.id];
      const alloc = activeCampaign?.allocations.find((a) => a.venueId === toVenue.id);
      const walkM = walkMetersBetween(fromVenue.id, toVenue.id);
      const walkMin = walkMinBetween(fromVenue.id, toVenue.id);
      return {
        mode: 'redirect' as const,
        focusVenue: toVenue,
        fromVenue,
        toVenue,
        fromWait: Math.round(fromSt?.effectiveWaitMin ?? 26),
        toWait: Math.round(toSt?.effectiveWaitMin ?? 3),
        fromSeverity: fromSt?.severity ?? 'jam',
        toSeverity: toSt?.severity ?? 'clear',
        walkM,
        walkMin,
        alloc,
      };
    }

    // If user tapped a quiet target bar (Sunset Bar, Beer Garden, The Motans Bar)
    if (selected.targetEligible) {
      const fromVenue = VENUE_BY_ID['bar-nord'];
      const fromSt = live[fromVenue.id];
      const toSt = live[selected.id];
      const alloc = activeCampaign?.allocations.find((a) => a.venueId === selected.id);
      const walkM = walkMetersBetween(originId, selected.id);
      const walkMin = walkMinBetween(originId, selected.id);
      return {
        mode: 'redirect' as const,
        focusVenue: selected,
        fromVenue,
        toVenue: selected,
        fromWait: Math.round(fromSt?.effectiveWaitMin ?? 26),
        toWait: Math.round(toSt?.effectiveWaitMin ?? 3),
        fromSeverity: fromSt?.severity ?? 'jam',
        toSeverity: toSt?.severity ?? 'clear',
        walkM,
        walkMin,
        alloc,
      };
    }

    // Any other venue (stage, water, food, toilet)
    const st = live[selected.id];
    const walkM = walkMetersBetween(originId, selected.id);
    const walkMin = walkMinBetween(originId, selected.id);
    return {
      mode: 'single' as const,
      focusVenue: selected,
      fromVenue: selected,
      toVenue: bestTarget,
      fromWait: Math.round(st?.effectiveWaitMin ?? 0),
      toWait: Math.round(live[bestTarget.id]?.effectiveWaitMin ?? 3),
      fromSeverity: st?.severity ?? 'clear',
      toSeverity: live[bestTarget.id]?.severity ?? 'clear',
      walkM,
      walkMin,
      alloc: undefined,
    };
  }, [selectedVenueId, userZoneId, live, activeCampaign]);

  const handleFriction = (code: FrictionCode) => {
    const targetId = selectedVenueId ?? decision.focusVenue.id;
    onSendFriction(targetId, code);
    const key = `${targetId}:${code}`;
    setSentFriction((prev) => ({ ...prev, [key]: Date.now() }));
  };

  const focusVenue = decision.focusVenue;
  const focusLive = live[focusVenue.id];
  const canSponsorDiscount =
    decision.mode === 'redirect' && focusVenue.kind === 'bar' && focusLive?.opStatus === 'open';
  const heatFirst = heatwaveActive && ambientTempC > 30;

  const discountPct = decision.alloc?.discountPct ?? 15;
  const discountCapRon = decision.alloc
    ? (decision.alloc.discountCapEur * 5).toFixed(1).replace('.', ',')
    : '7,5';
  const sponsorName = decision.alloc?.sponsorName ?? focusVenue.sponsorAffinity ?? 'Ursus';
  const slotsLeft = decision.alloc ? Math.max(0, decision.alloc.cap - decision.alloc.claimed) : null;
  const isAlcoholRestricted = ageBand === 'under16' && focusVenue.kind === 'bar';
  const canSquadRally =
    squad !== null &&
    ageBand !== 'under16' &&
    decision.mode === 'redirect' &&
    focusVenue.targetEligible &&
    focusLive?.opStatus === 'open';

  const savedMin = Math.max(0, decision.fromWait - decision.toWait - decision.walkMin);

  return (
    <section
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
        <span
          style={{
            width: 36,
            height: 4,
            borderRadius: 2,
            backgroundColor: 'var(--rule-strong)',
          }}
        />
      </div>

      {/* Collapsed compact peek */}
      {collapsed ? (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div className="kicker">
              {decision.mode === 'redirect'
                ? `Lângă tine · ${KIND_KICKER[focusVenue.kind]}`
                : KIND_KICKER[focusVenue.kind]}
            </div>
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
              {focusVenue.shortName} · {decision.walkM} m
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {focusLive && focusVenue.kind !== 'stage' && (
              <WaitBadge
                waitMin={focusLive.effectiveWaitMin}
                severity={focusLive.severity}
                compact
                isOfflineEstimate={focusLive.isOfflineEstimate}
              />
            )}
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
          {/* Top header row */}
          <div
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              justifyContent: 'space-between',
              gap: 10,
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div className="kicker">
                {decision.mode === 'redirect'
                  ? `Lângă tine · ${KIND_KICKER[focusVenue.kind]}`
                  : `${KIND_KICKER[focusVenue.kind]} · ${focusVenue.zoneLabel}`}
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
                {decision.mode === 'redirect'
                  ? `${decision.toVenue.shortName}: ${decision.toWait} min, la ${decision.walkMin} min de tine.`
                  : focusVenue.name}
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

          {/* Decision comparison block (strict hairline dividers, no nested card) */}
          {decision.mode === 'redirect' ? (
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
                  {decision.fromVenue.shortName}
                </div>
                <div
                  className="font-mono-tabular"
                  style={{
                    fontSize: 25,
                    fontWeight: 500,
                    letterSpacing: '-0.02em',
                    lineHeight: 1,
                    color:
                      decision.fromSeverity === 'jam'
                        ? 'var(--jam)'
                        : decision.fromSeverity === 'build'
                          ? 'var(--build)'
                          : 'var(--ink)',
                  }}
                >
                  {decision.fromWait}
                  <small style={{ fontSize: 12.5, marginLeft: 3, color: 'var(--muted)', fontWeight: 400 }}>
                    min
                  </small>
                </div>
              </div>

              <div
                style={{
                  color: 'var(--muted)',
                  padding: '0 10px 3px',
                  fontSize: 15,
                  textAlign: 'center',
                }}
              >
                →
                {savedMin > 0 && (
                  <div
                    className="font-mono-tabular"
                    style={{ fontSize: 10, color: 'var(--clear)', marginTop: 2 }}
                  >
                    −{savedMin}m
                  </div>
                )}
              </div>

              <div>
                <div style={{ fontSize: 11.5, color: 'var(--muted)', marginBottom: 2 }}>
                  {decision.toVenue.shortName} · {decision.walkM} m
                </div>
                <div
                  className="font-mono-tabular"
                  style={{
                    fontSize: 25,
                    fontWeight: 500,
                    letterSpacing: '-0.02em',
                    lineHeight: 1,
                    color:
                      decision.toSeverity === 'paused' || decision.toSeverity === 'outage'
                        ? 'var(--muted)'
                        : decision.toSeverity === 'clear'
                          ? 'var(--clear)'
                          : 'var(--build)',
                  }}
                >
                  {decision.toSeverity === 'paused' ? (
                    <span>PAUZĂ</span>
                  ) : (
                    <>
                      {decision.toWait}
                      <small style={{ fontSize: 12.5, marginLeft: 3, color: 'var(--muted)', fontWeight: 400 }}>
                        min
                      </small>
                    </>
                  )}
                </div>
              </div>
            </div>
          ) : (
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
                {focusVenue.kind === 'water'
                  ? `Apă potabilă gratuită · ${decision.walkM} m (${decision.walkMin} min pe jos)`
                  : focusVenue.kind === 'stage'
                    ? `Capacitate ${focusVenue.capacityPersons.toLocaleString('ro-RO')} pers · ${decision.walkM} m`
                    : `${focusVenue.zoneLabel} · ${decision.walkM} m (${decision.walkMin} min)`}
              </div>
              {focusLive && focusVenue.kind !== 'stage' && (
                <WaitBadge
                  waitMin={focusLive.effectiveWaitMin}
                  severity={focusLive.severity}
                  velocity={focusLive.waitVelocityPerMin}
                  isOfflineEstimate={focusLive.isOfflineEstimate}
                />
              )}
            </div>
          )}

          {heatFirst && focusVenue.kind !== 'water' && (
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
                {Math.round(ambientTempC)} °C · întâi apă gratuită la{' '}
                {VENUE_BY_ID[nearestWaterId(userZoneId)].shortName}
              </span>
            </button>
          )}

          {/* Active sponsor discount tag (paper micro-stamp matching mockup) */}
          {canSponsorDiscount && !isAlcoholRestricted && (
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
                −{discountPct}%
              </span>
              <span style={{ lineHeight: 1.35 }}>
                plafonat la {discountCapRon} RON · {sponsorName}
                {slotsLeft !== null ? ` · ${slotsLeft} locuri` : ' · 15 min'}
              </span>
            </div>
          )}

          {isAlcoholRestricted && (
            <div
              style={{
                fontSize: 12,
                color: 'var(--muted)',
                marginBottom: 10,
                lineHeight: 1.4,
              }}
            >
              Profil sub 16 ani: promoțiile alcoolice sunt dezactivate. Poți folosi ruta rapidă sau punctele de Apă Gratuită.
            </div>
          )}

          {/* Primary + Quiet action row */}
          {decision.mode === 'redirect' && !isAlcoholRestricted ? (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr auto',
                gap: 8,
              }}
            >
              <button
                type="button"
                className="qr-btn qr-btn-primary"
                disabled={claiming || focusLive?.opStatus !== 'open'}
                onClick={() => onClaimVoucher(focusVenue.id)}
                style={{ height: 46, fontSize: 15, padding: '0 14px' }}
              >
                {claiming ? 'Se emite…' : 'Vreau voucherul'}
              </button>
              <button
                type="button"
                className="qr-btn qr-btn-quiet"
                onClick={() => onRouteOnly(focusVenue.id)}
                style={{ height: 46, fontSize: 14, fontWeight: 500, padding: '0 14px' }}
              >
                <Navigation size={14} />
                Doar traseul
              </button>
            </div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8 }}>
              <button
                type="button"
                className="qr-btn qr-btn-primary"
                onClick={() => onRouteOnly(focusVenue.id)}
                style={{ height: 44, fontSize: 14.5, padding: '0 14px' }}
              >
                <Navigation size={15} />
                Arată traseul ({decision.walkM} m)
              </button>
              {focusVenue.kind !== 'bar' && (
                <button
                  type="button"
                  className="qr-btn qr-btn-quiet"
                  onClick={() => onSelectVenue(decision.toVenue.id)}
                  style={{ height: 44, fontSize: 13.5, fontWeight: 500, padding: '0 12px' }}
                >
                  Cel mai liber bar
                </button>
              )}
            </div>
          )}

          {/* Squad Rally CTA when in a 16+ squad */}
          {canSquadRally && squad && (
            <button
              type="button"
              className="qr-btn qr-btn-quiet"
              disabled={claiming}
              onClick={() => onClaimSquadRally(squad.squadId, focusVenue.id)}
              style={{
                marginTop: 8,
                width: '100%',
                height: 44,
                fontSize: 13,
                fontWeight: 500,
                padding: '0 12px',
              }}
            >
              <Users size={14} />
              <span>
                Strânge grupul · {focusVenue.shortName} · {Math.min(8, squad.members.length)} locuri
              </span>
            </button>
          )}

          {/* Compact 1-tap Zone Friction Pulse chips */}
          <div
            style={{
              marginTop: 11,
              paddingTop: 9,
              borderTop: '1px solid var(--rule)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: 6,
              }}
            >
              <span className="kicker" style={{ fontSize: 9.5 }}>
                Semnalează rapid · {(selectedVenueId ? VENUE_BY_ID[selectedVenueId] : focusVenue)?.shortName}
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
                const targetId = selectedVenueId ?? focusVenue.id;
                const key = `${targetId}:${chip.code}`;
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
        </div>
      )}
    </section>
  );
}

export default VenueBottomSheet;
