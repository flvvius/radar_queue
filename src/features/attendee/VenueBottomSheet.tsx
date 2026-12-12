import React, { useMemo, useRef, useState } from 'react';
import { Beer, Check, ChevronDown, ChevronUp, Droplets, Navigation, Ticket, Users } from 'lucide-react';
import type {
  FrictionCode,
  QueueSeverity,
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
import {
  WaitBadge,
  severityColor as sevColor,
  severityGlyph as sevGlyph,
  waitTrend as trendLabel,
} from '@/components/WaitBadge';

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

/** Tiles sit 14px inside the sheet, so their radius stays concentric with it. */
const TILE_R = 'calc(var(--r-sheet) - 14px)';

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

  const kicker =
    decision.mode === 'redirect'
      ? `Lângă tine · ${KIND_KICKER[focusVenue.kind]}`
      : `${KIND_KICKER[focusVenue.kind]} · ${focusVenue.zoneLabel}`;

  const squadSeats = squad ? Math.min(8, squad.members.length) : 0;
  const frictionVenueName = (selectedVenueId ? VENUE_BY_ID[selectedVenueId] : focusVenue)?.shortName;

  return (
    <section
      aria-label="Detalii punct selectat"
      className="glass-thick animate-sheet-in no-scrollbar"
      style={{
        position: 'absolute',
        left: 8,
        right: 8,
        bottom: 'calc(var(--dock-h) + 4px)',
        zIndex: 7,
        borderRadius: 'var(--r-sheet)',
        padding: '0 14px 14px',
        // `translate` composes with the entry animation's `transform`, so the drag stays visible.
        translate: dragY ? `0 ${dragY}px` : undefined,
        transition: dragRef.current ? 'none' : 'translate 260ms var(--ease-drawer)',
        maxHeight: 'calc(100% - var(--head-h) - var(--dock-h) - 12px)',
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
          height: 22,
          margin: '0 -14px',
          cursor: 'grab',
          touchAction: 'none',
        }}
      >
        <span
          style={{
            width: 36,
            height: 5,
            borderRadius: 'var(--r-pill)',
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
            padding: '0 0 0 6px',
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
              {focusVenue.shortName}
              <span className="num" style={{ color: 'var(--muted)', fontWeight: 500 }}>
                {' '}
                · {decision.walkM} m
              </span>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {focusLive && focusVenue.kind !== 'stage' && (
              <WaitBadge
                waitMin={focusLive.effectiveWaitMin}
                severity={focusLive.severity}
                compact
                isOfflineEstimate={focusLive.isOfflineEstimate}
              />
            )}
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
              padding: '0 0 0 6px',
            }}
          >
            <div style={{ minWidth: 0, paddingTop: 2 }}>
              <h2 className="text-title" style={{ margin: 0, fontSize: 24, color: 'var(--ink)', textWrap: 'balance' }}>
                {decision.mode === 'redirect' ? focusVenue.shortName : focusVenue.name}
              </h2>
              <div className="num" style={{ marginTop: 3, fontSize: 14, fontWeight: 500, color: 'var(--muted)' }}>
                {decision.mode === 'redirect'
                  ? `${kicker} · ${decision.walkM} m · ${decision.walkMin} min pe jos`
                  : kicker}
              </div>
            </div>
            <RoundIconButton label="Restrânge panoul" onClick={() => setCollapsed(true)}>
              <ChevronDown size={18} strokeWidth={2.4} />
            </RoundIconButton>
          </div>

          {/* Active sponsor discount */}
          {canSponsorDiscount && !isAlcoholRestricted && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                marginTop: 10,
                padding: '0 6px',
                fontSize: 13.5,
                color: 'var(--body)',
              }}
            >
              <span
                className="num"
                style={{
                  fontWeight: 700,
                  fontSize: 13,
                  color: 'var(--accent-text)',
                  background: 'color-mix(in srgb, var(--accent) 15%, transparent)',
                  height: 24,
                  padding: '0 9px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  borderRadius: 'var(--r-pill)',
                  flexShrink: 0,
                }}
              >
                −{discountPct}%
              </span>
              <span className="num" style={{ lineHeight: 1.35, minWidth: 0 }}>
                plafonat la {discountCapRon} RON · {sponsorName}
                {slotsLeft !== null ? ` · ${slotsLeft} locuri` : ' · 15 min'}
              </span>
            </div>
          )}

          {isAlcoholRestricted && (
            <p
              style={{
                margin: '10px 0 0',
                padding: '0 6px',
                fontSize: 13,
                color: 'var(--muted)',
                lineHeight: 1.45,
              }}
            >
              Profil sub 16 ani: promoțiile alcoolice sunt dezactivate. Poți folosi ruta rapidă sau punctele de Apă
              Gratuită.
            </p>
          )}

          {/* Action tiles: equal width, one blue primary */}
          <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
            {decision.mode === 'redirect' && !isAlcoholRestricted ? (
              <>
                <ActionTile
                  primary
                  icon={<Ticket size={20} strokeWidth={2.2} />}
                  label={claiming ? 'Se emite…' : 'Vreau voucherul'}
                  disabled={claiming || focusLive?.opStatus !== 'open'}
                  onClick={() => onClaimVoucher(focusVenue.id)}
                />
                <ActionTile
                  icon={<Navigation size={19} strokeWidth={2.2} />}
                  label="Doar traseul"
                  onClick={() => onRouteOnly(focusVenue.id)}
                />
                {/* Squad Rally when in a 16+ squad */}
                {canSquadRally && squad && (
                  <ActionTile
                    icon={<Users size={20} strokeWidth={2.2} />}
                    label={`Grupul · ${squadSeats}`}
                    ariaLabel={`Strânge grupul · ${focusVenue.shortName} · ${squadSeats} locuri`}
                    disabled={claiming}
                    onClick={() => onClaimSquadRally(squad.squadId, focusVenue.id)}
                  />
                )}
              </>
            ) : (
              <>
                <ActionTile
                  primary
                  icon={<Navigation size={19} strokeWidth={2.2} />}
                  label={`Arată traseul · ${decision.walkM} m`}
                  ariaLabel={`Arată traseul (${decision.walkM} m)`}
                  onClick={() => onRouteOnly(focusVenue.id)}
                />
                {focusVenue.kind !== 'bar' && (
                  <ActionTile
                    icon={<Beer size={20} strokeWidth={2.2} />}
                    label="Cel mai liber bar"
                    onClick={() => onSelectVenue(decision.toVenue.id)}
                  />
                )}
              </>
            )}
          </div>

          {/* Info grid: rounded stat tiles */}
          <div
            style={{ display: 'flex', gap: 8, marginTop: 8 }}
          >
            {decision.mode === 'redirect' ? (
              <>
                <StatTile
                  label="Coadă"
                  value={<WaitValue sev={decision.toSeverity} min={decision.toWait} />}
                  foot={decision.toVenue.shortName}
                />
                <StatTile
                  label="Pe jos"
                  value={<Figure n={decision.walkMin} unit="min" />}
                  foot={`${decision.walkM} m`}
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
                      {decision.fromVenue.shortName}{' '}
                      <span style={{ color: sevColor(decision.fromSeverity), whiteSpace: 'nowrap' }}>
                        {sevGlyph(decision.fromSeverity)} {decision.fromWait} min
                      </span>
                    </>
                  }
                />
              </>
            ) : (
              <>
                {focusVenue.kind !== 'stage' && (
                  <StatTile
                    label="Coadă"
                    value={
                      focusLive ? (
                        <WaitValue sev={focusLive.severity} min={Math.round(focusLive.effectiveWaitMin)} />
                      ) : (
                        <Figure n="—" />
                      )
                    }
                    foot={
                      !focusLive
                        ? 'fără date'
                        : focusLive.isOfflineEstimate
                          ? 'estimat orar'
                          : trendLabel(focusLive.severity, focusLive.waitVelocityPerMin)
                    }
                  />
                )}
                <StatTile
                  label="Pe jos"
                  value={<Figure n={decision.walkMin} unit="min" />}
                  foot={`${decision.walkM} m`}
                />
                {focusVenue.kind === 'stage' && (
                  <StatTile
                    label="Capacitate"
                    value={<Figure n={focusVenue.capacityPersons.toLocaleString('ro-RO')} />}
                    foot="persoane"
                  />
                )}
                {focusVenue.kind === 'water' && (
                  <StatTile label="Apă potabilă" value={<Figure n="Gratuit" small />} foot="Lidl CSR" />
                )}
              </>
            )}
          </div>

          {heatFirst && focusVenue.kind !== 'water' && (
            <button
              type="button"
              onClick={() => onSelectVenue(nearestWaterId(userZoneId))}
              className="qr-btn"
              style={{
                width: '100%',
                justifyContent: 'flex-start',
                gap: 10,
                minHeight: 52,
                marginTop: 8,
                padding: '0 14px 0 12px',
                borderRadius: TILE_R,
                background: 'color-mix(in srgb, var(--accent) 12%, transparent)',
                color: 'var(--ink)',
                fontSize: 14,
                fontWeight: 600,
                textAlign: 'left',
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: '50%',
                  display: 'grid',
                  placeItems: 'center',
                  flexShrink: 0,
                  color: 'var(--accent-ink)',
                  background: 'var(--accent)',
                }}
              >
                <Droplets size={16} strokeWidth={2.2} />
              </span>
              <span>
                <span className="num">{Math.round(ambientTempC)} °C</span> · întâi apă gratuită la{' '}
                {VENUE_BY_ID[nearestWaterId(userZoneId)].shortName}
              </span>
            </button>
          )}

          {/* 1-tap Zone Friction Pulse chips */}
          <div style={{ marginTop: 18 }}>
            <div className="kicker" style={{ padding: '0 6px', marginBottom: 8 }}>
              Semnalează rapid · {frictionVenueName}
            </div>
            <div
              className="no-scrollbar"
              style={{
                display: 'flex',
                gap: 8,
                overflowX: 'auto',
                margin: '0 -14px',
                padding: '0 14px',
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
          </div>
        </div>
      )}
    </section>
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
          borderRadius: '50%',
          display: 'grid',
          placeItems: 'center',
          background: 'var(--fill)',
        }}
      >
        {children}
      </span>
    </button>
  );
}

/** Equal-width action tile (Apple Maps place card): icon over label, blue when primary. */
function ActionTile({
  icon,
  label,
  ariaLabel,
  primary = false,
  disabled = false,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  ariaLabel?: string;
  primary?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`qr-btn ${primary ? 'qr-btn-accent' : 'qr-btn-quiet'}`}
      disabled={disabled}
      onClick={onClick}
      aria-label={ariaLabel}
      style={{
        flex: '1 1 0',
        minWidth: 0,
        height: 60,
        flexDirection: 'column',
        gap: 4,
        padding: '0 8px',
        borderRadius: TILE_R,
        fontSize: 13,
        fontWeight: 600,
        color: primary ? undefined : 'var(--accent)',
      }}
    >
      {icon}
      <span
        className="num"
        style={{
          maxWidth: '100%',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          color: primary ? 'var(--accent-ink)' : 'var(--ink)',
        }}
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
        padding: '11px 12px 12px 14px',
        borderRadius: TILE_R,
        background: 'var(--fill-2)',
      }}
    >
      <div className="kicker">{label}</div>
      <div style={{ marginTop: 4 }}>{value}</div>
      {foot && (
        <div
          className="num"
          style={{
            marginTop: 5,
            fontSize: 12,
            fontWeight: 500,
            lineHeight: 1.3,
            color: 'var(--muted)',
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
      className="num"
      style={{
        fontFamily: 'var(--display)',
        fontSize: small ? 19 : 24,
        fontWeight: 700,
        letterSpacing: '-0.03em',
        lineHeight: 1,
        color,
        whiteSpace: 'nowrap',
      }}
    >
      {n}
      {unit && (
        <small style={{ fontSize: 13, marginLeft: 3, fontWeight: 600, letterSpacing: 0, color: 'var(--muted)' }}>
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
