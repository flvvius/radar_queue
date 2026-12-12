import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw, WifiOff } from 'lucide-react';
import type { VenueKind, VenueLiveState, VenueNode } from '@/engine/types';
import { NIBIRU_VENUES, VENUE_BY_ID, walkMetersBetween, walkMinBetween } from '@/engine/nibiru-venues';
import { severityColor, severityGlyph } from '@/components/WaitBadge';

export interface SquadZoneBadge {
  zoneId: string;
  zoneName: string;
  memberCount: number;
  memberInitials: string[];
  /** seconds since the freshest member check-in in this zone */
  freshestSecAgo: number;
}

export interface UserLocation {
  svgX: number;
  svgY: number;
  zoneId: string | null;
}

export interface NibiruMap2DProps {
  live: Record<string, VenueLiveState>;
  ambientTempC: number;
  heatwaveActive: boolean;
  isOnline: boolean;
  offlineAgeSec: number;
  selectedVenueId: string | null;
  onSelectVenue: (venueId: string) => void;
  pinFilter: 'all' | VenueKind;
  userLocation: UserLocation;
  routeTargetVenueId: string | null;
  activeVoucherVenueIds?: string[];
  squadZoneBadges?: SquadZoneBadge[];
  onSquadZoneBadgeClick?: (zoneId: string) => void;
  /** @deprecated reset control now sits top-right */
  bottomOffsetPx?: number;
}

const VB_W = 344;
const VB_H = 560;
const MIN_SCALE = 1;
const MAX_SCALE = 6;

interface CamState {
  scale: number;
  tx: number; // viewBox min-x in [0, VB_W - VB_W/scale]
  ty: number; // viewBox min-y in [0, VB_H - VB_H/scale]
}

function clampCam(c: CamState): CamState {
  const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, c.scale));
  const vw = VB_W / scale;
  const vh = VB_H / scale;
  const tx = Math.max(0, Math.min(VB_W - vw, c.tx));
  const ty = Math.max(0, Math.min(VB_H - vh, c.ty));
  return { scale, tx, ty };
}

export function NibiruMap2D({
  live,
  ambientTempC,
  heatwaveActive,
  isOnline,
  offlineAgeSec,
  selectedVenueId,
  onSelectVenue,
  pinFilter,
  userLocation,
  routeTargetVenueId,
  activeVoucherVenueIds = [],
  squadZoneBadges = [],
  onSquadZoneBadgeClick,
}: NibiruMap2DProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const camRef = useRef<CamState>({ scale: 1, tx: 0, ty: 0 });
  const gestureRef = useRef<{
    cam: CamState;
    midX: number;
    midY: number;
    dist: number;
  } | null>(null);
  const movedRef = useRef(false);

  const [cam, setCam] = useState<CamState>({ scale: 1, tx: 0, ty: 0 });

  const commitCam = useCallback((next: CamState) => {
    const clamped = clampCam(next);
    camRef.current = clamped;
    setCam(clamped);
  }, []);

  const screenToSvgRatio = useCallback(() => {
    const el = containerRef.current;
    if (!el) return { rx: 1, ry: 1, rect: { left: 0, top: 0, width: VB_W, height: VB_H } };
    const rect = el.getBoundingClientRect();
    // preserveAspectRatio="xMidYMid slice"
    const vw = VB_W / camRef.current.scale;
    const vh = VB_H / camRef.current.scale;
    const sx = rect.width / vw;
    const sy = rect.height / vh;
    const s = Math.max(sx, sy);
    return { rx: 1 / s, ry: 1 / s, rect };
  }, []);

  const captureGestureStart = useCallback(() => {
    const pts = [...pointersRef.current.values()];
    if (pts.length === 0) {
      gestureRef.current = null;
      return;
    }
    const midX = pts.reduce((a, p) => a + p.x, 0) / pts.length;
    const midY = pts.reduce((a, p) => a + p.y, 0) / pts.length;
    const dist =
      pts.length >= 2 ? Math.max(12, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)) : 1;
    gestureRef.current = {
      cam: { ...camRef.current },
      midX,
      midY,
      dist,
    };
  }, []);

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      // Allow clicking buttons inside the HUD without capturing drag
      if ((e.target as HTMLElement).closest('button')) return;
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointersRef.current.size === 1) {
        movedRef.current = false;
      }
      captureGestureStart();
    },
    [captureGestureStart],
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const prev = pointersRef.current.get(e.pointerId);
      if (!prev) return;
      const dxSingle = e.clientX - prev.x;
      const dySingle = e.clientY - prev.y;
      if (Math.hypot(dxSingle, dySingle) > 4 && !movedRef.current) {
        movedRef.current = true;
        // Capture only once it is a drag, so plain taps still reach venue markers.
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // pointer already released
        }
      }
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

      const g = gestureRef.current;
      const el = containerRef.current;
      if (!g || !el) return;

      const pts = [...pointersRef.current.values()];
      const midX = pts.reduce((a, p) => a + p.x, 0) / pts.length;
      const midY = pts.reduce((a, p) => a + p.y, 0) / pts.length;

      const rect = el.getBoundingClientRect();
      const baseVw = VB_W / g.cam.scale;
      const baseVh = VB_H / g.cam.scale;
      const basePxPerSvg = Math.max(rect.width / baseVw, rect.height / baseVh);

      if (pts.length >= 2) {
        const dist = Math.max(12, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y));
        const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, g.cam.scale * (dist / g.dist)));
        const nextVw = VB_W / nextScale;
        const nextVh = VB_H / nextScale;

        // Keep SVG point under start midpoint anchored to current midpoint
        const offsetX = (g.midX - rect.left - rect.width / 2) / basePxPerSvg;
        const offsetY = (g.midY - rect.top - rect.height / 2) / basePxPerSvg;
        const anchorSvgX = g.cam.tx + baseVw / 2 + offsetX;
        const anchorSvgY = g.cam.ty + baseVh / 2 + offsetY;

        const nextPxPerSvg = Math.max(rect.width / nextVw, rect.height / nextVh);
        const curOffsetX = (midX - rect.left - rect.width / 2) / nextPxPerSvg;
        const curOffsetY = (midY - rect.top - rect.height / 2) / nextPxPerSvg;

        commitCam({
          scale: nextScale,
          tx: anchorSvgX - nextVw / 2 - curOffsetX,
          ty: anchorSvgY - nextVh / 2 - curOffsetY,
        });
      } else {
        const deltaSvgX = (midX - g.midX) / basePxPerSvg;
        const deltaSvgY = (midY - g.midY) / basePxPerSvg;
        commitCam({
          scale: g.cam.scale,
          tx: g.cam.tx - deltaSvgX,
          ty: g.cam.ty - deltaSvgY,
        });
      }
    },
    [commitCam],
  );

  const onPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      pointersRef.current.delete(e.pointerId);
      if (pointersRef.current.size > 0) {
        captureGestureStart();
      } else {
        gestureRef.current = null;
      }
    },
    [captureGestureStart],
  );

  const onWheel = useCallback(
    (e: WheelEvent) => {
      e.preventDefault();
      const { rect } = screenToSvgRatio();
      const cur = camRef.current;
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, cur.scale * factor));
      if (Math.abs(nextScale - cur.scale) < 0.001) return;

      const curVw = VB_W / cur.scale;
      const curVh = VB_H / cur.scale;
      const curPxPerSvg = Math.max(rect.width / curVw, rect.height / curVh);
      const cursorSvgX = cur.tx + curVw / 2 + (e.clientX - rect.left - rect.width / 2) / curPxPerSvg;
      const cursorSvgY = cur.ty + curVh / 2 + (e.clientY - rect.top - rect.height / 2) / curPxPerSvg;

      const nextVw = VB_W / nextScale;
      const nextVh = VB_H / nextScale;
      const nextPxPerSvg = Math.max(rect.width / nextVw, rect.height / nextVh);
      const nextTx = cursorSvgX - nextVw / 2 - (e.clientX - rect.left - rect.width / 2) / nextPxPerSvg;
      const nextTy = cursorSvgY - nextVh / 2 - (e.clientY - rect.top - rect.height / 2) / nextPxPerSvg;

      commitCam({ scale: nextScale, tx: nextTx, ty: nextTy });
    },
    [commitCam, screenToSvgRatio],
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [onWheel]);

  const handleResetZoom = useCallback(() => {
    commitCam({ scale: 1, tx: 0, ty: 0 });
  }, [commitCam]);

  const handleVenueTap = useCallback(
    (id: string) => {
      if (movedRef.current) return;
      onSelectVenue(id);
    },
    [onSelectVenue],
  );

  const routeTarget = routeTargetVenueId ? VENUE_BY_ID[routeTargetVenueId] : null;
  const routeMeta = useMemo(() => {
    if (!routeTarget) return null;
    const fromId = userLocation.zoneId ?? 'bar-nord';
    const meters = walkMetersBetween(fromId, routeTarget.id);
    const mins = walkMinBetween(fromId, routeTarget.id);
    const cx = (userLocation.svgX + routeTarget.svgX) / 2 + 12;
    const cy = (userLocation.svgY + routeTarget.svgY) / 2 - 6;
    const path = `M ${userLocation.svgX} ${userLocation.svgY} Q ${cx} ${cy} ${routeTarget.svgX} ${routeTarget.svgY}`;
    const pillX = (userLocation.svgX + 2 * cx + routeTarget.svgX) / 4;
    const pillY = (userLocation.svgY + 2 * cy + routeTarget.svgY) / 4;
    return { path, meters, mins, pillX, pillY };
  }, [routeTarget, userLocation]);

  const isDimmed = useCallback(
    (v: VenueNode) => pinFilter !== 'all' && v.kind !== pinFilter,
    [pinFilter],
  );

  const vw = VB_W / cam.scale;
  const vh = VB_H / cam.scale;
  const viewBox = `${cam.tx.toFixed(2)} ${cam.ty.toFixed(2)} ${vw.toFixed(2)} ${vh.toFixed(2)}`;
  const isZoomed = cam.scale > 1.03 || cam.tx > 1 || cam.ty > 1;

  // Put selected venue last so its marker sits on top cleanly
  const orderedVenues = useMemo(() => {
    return [...NIBIRU_VENUES].sort((a, b) => {
      if (a.id === selectedVenueId) return 1;
      if (b.id === selectedVenueId) return -1;
      if (a.kind === 'stage' && b.kind !== 'stage') return -1;
      if (b.kind === 'stage' && a.kind !== 'stage') return 1;
      return a.idx - b.idx;
    });
  }, [selectedVenueId]);

  const invScale = 1 / Math.sqrt(cam.scale);

  const zoneLabelStyle: React.CSSProperties = {
    fontFamily: 'var(--sans)',
    fontSize: 8.6,
    fontWeight: 600,
    letterSpacing: '-0.01em',
    pointerEvents: 'none',
  };

  return (
    <div
      ref={containerRef}
      style={{
        position: 'absolute',
        inset: 0,
        overflow: 'hidden',
        touchAction: 'none',
        userSelect: 'none',
        backgroundColor: 'var(--bg)',
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      <svg
        ref={svgRef}
        viewBox={viewBox}
        preserveAspectRatio="xMidYMid slice"
        role="img"
        aria-label="Harta live Nibiru Costinești"
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          display: 'block',
        }}
      >
        <defs>
          {/* Soft lift under pins and pills (Apple Maps / Find My) */}
          <filter id="qr-pin-shadow" x="-40%" y="-60%" width="180%" height="240%">
            <feDropShadow dx="0" dy="1.5" stdDeviation="1.8" floodColor="#000" floodOpacity="0.28" />
          </filter>
          <linearGradient id="qr-sea-fade" x1="0" x2="1" y1="0" y2="0">
            <stop offset="0" stopColor="var(--sea)" stopOpacity="0.7" />
            <stop offset="0.35" stopColor="var(--sea)" />
          </linearGradient>
        </defs>

        {/* Ground */}
        <rect width={VB_W} height={VB_H} fill="var(--bg)" />

        {/* Costinești sand strip & Marea Neagră coastline (east) */}
        <path
          d="M254 0 C266 86 244 168 260 258 C274 338 250 418 266 516 L266 560 L344 560 L344 0 Z"
          fill="var(--sand)"
        />
        <path
          d="M294 0 C302 80 286 168 298 258 C308 338 290 418 302 516 L302 560 L344 560 L344 0 Z"
          fill="url(#qr-sea-fade)"
        />
        <g stroke="var(--sea-wave)" strokeWidth="1.2" strokeLinecap="round" fill="none" opacity="0.7">
          <path d="M307 104 q6 -4 12 0 t12 0" />
          <path d="M314 186 q6 -4 12 0 t12 0" />
          <path d="M306 286 q6 -4 12 0 t12 0" />
          <path d="M314 374 q6 -4 12 0 t12 0" />
          <path d="M309 462 q6 -4 12 0 t12 0" />
        </g>
        <text
          x="324"
          y="306"
          transform="rotate(90 324 306)"
          textAnchor="middle"
          fill="var(--sea-label)"
          style={{ fontFamily: 'var(--sans)', fontSize: 9.5, fontWeight: 600, fontStyle: 'italic', letterSpacing: '0.02em' }}
        >
          Marea Neagră
        </text>

        {/* Promenade walkways: road casing + surface, like Apple Maps streets */}
        <g fill="none" strokeLinecap="round" strokeLinejoin="round">
          <g stroke="var(--rule-strong)">
            <path d="M28 456 C90 436 162 410 246 372" strokeWidth="12" />
            <path d="M98 158 L122 456" strokeWidth="10" />
            <path d="M114 282 L248 238" strokeWidth="10" />
            <path d="M120 356 L242 326" strokeWidth="9" />
          </g>
          <g stroke="var(--raised)">
            <path d="M28 456 C90 436 162 410 246 372" strokeWidth="10.5" />
            <path d="M98 158 L122 456" strokeWidth="8.5" />
            <path d="M114 282 L248 238" strokeWidth="8.5" />
            <path d="M120 356 L242 326" strokeWidth="7.5" />
          </g>
        </g>

        {/* Crowd density halos: flat tint, data-encoding only */}
        {NIBIRU_VENUES.map((v) => {
          const st = live[v.id];
          if (!st || v.kind === 'stage' || isDimmed(v)) return null;
          if (st.severity !== 'jam' && st.severity !== 'build') return null;
          const jam = st.severity === 'jam';
          return (
            <ellipse
              key={`heat-${v.id}`}
              cx={v.svgX}
              cy={v.svgY}
              rx={jam ? 58 : 40}
              ry={jam ? 44 : 30}
              fill={jam ? 'var(--jam-bg)' : 'var(--build-bg)'}
              style={{ pointerEvents: 'none' }}
            />
          );
        })}

        {/* Venue areas (stages & food court): tinted rounded footprints */}
        <g strokeWidth="1">
          {/* Nibiru Arena */}
          <path
            d="M34 188 C46 218 118 218 130 188"
            fill="none"
            stroke="color-mix(in srgb, var(--accent) 40%, transparent)"
            strokeDasharray="2 3"
            opacity={isDimmed(VENUE_BY_ID['nibiru-arena']) ? 0.35 : 1}
          />
          <rect
            x="30"
            y="138"
            width="104"
            height="50"
            rx="12"
            fill="color-mix(in srgb, var(--accent) 12%, transparent)"
            stroke="color-mix(in srgb, var(--accent) 32%, transparent)"
            opacity={isDimmed(VENUE_BY_ID['nibiru-arena']) ? 0.35 : 1}
            style={{ cursor: 'pointer' }}
            onClick={() => handleVenueTap('nibiru-arena')}
          />
          {/* Center Stage */}
          <rect
            x="196"
            y="132"
            width="56"
            height="38"
            rx="11"
            fill="color-mix(in srgb, var(--accent) 12%, transparent)"
            stroke="color-mix(in srgb, var(--accent) 32%, transparent)"
            opacity={isDimmed(VENUE_BY_ID['center-stage']) ? 0.35 : 1}
            style={{ cursor: 'pointer' }}
            onClick={() => handleVenueTap('center-stage')}
          />
          {/* Food Court */}
          <rect
            x="41"
            y="324"
            width="62"
            height="38"
            rx="11"
            fill="var(--fill-2)"
            stroke="var(--rule-strong)"
            opacity={isDimmed(VENUE_BY_ID['food-court']) ? 0.35 : 1}
            style={{ cursor: 'pointer' }}
            onClick={() => handleVenueTap('food-court')}
          />
        </g>

        {/* Area labels: sentence case, sans 600 */}
        <g style={zoneLabelStyle}>
          <g fill="var(--accent)">
            <text x="82" y="161" textAnchor="middle">
              Nibiru
            </text>
            <text x="82" y="172" textAnchor="middle">
              Arena
            </text>
            <text x="224" y="149" textAnchor="middle">
              Center
            </text>
            <text x="224" y="160" textAnchor="middle">
              Stage
            </text>
          </g>
          <g fill="var(--muted)">
            <text x="72" y="341" textAnchor="middle">
              Food
            </text>
            <text x="72" y="352" textAnchor="middle">
              Court
            </text>
            <text x="34" y="480">
              Intrare sud · Costinești
            </text>
          </g>
        </g>

        {/* Heatwave hydration highlight rings (>30C) */}
        {heatwaveActive &&
          ambientTempC >= 30 &&
          NIBIRU_VENUES.filter((v) => v.kind === 'water').map((v) => (
            <circle
              key={`hw-${v.id}`}
              cx={v.svgX}
              cy={v.svgY}
              r="24"
              fill="color-mix(in srgb, var(--accent) 10%, transparent)"
              stroke="var(--accent)"
              strokeWidth="1.5"
              strokeDasharray="3 3"
              opacity="0.85"
            />
          ))}

        {/* 16+ Squad zones: Find My-style avatar stack, 4-tier staleness opacity */}
        {squadZoneBadges.map((badge) => {
          const venue = VENUE_BY_ID[badge.zoneId];
          if (!venue) return null;
          // <15m full (1.0), 15-60m faded (0.5), 1-3h drawer-only (hidden on map), >3h hidden
          if (badge.freshestSecAgo >= 3600) return null;
          const tierOpacity = badge.freshestSecAgo < 900 ? 1 : 0.48;
          const bx = venue.svgX + 30;
          const by = venue.svgY - 8;
          const shown = badge.memberInitials.slice(0, 3);
          const extra = badge.memberCount - shown.length;
          const stackW = 18 + (shown.length - 1) * 11 + (extra > 0 ? 16 : 0);
          return (
            <g
              key={`sq-${badge.zoneId}`}
              opacity={tierOpacity}
              style={{ cursor: onSquadZoneBadgeClick ? 'pointer' : 'default' }}
              onClick={() => {
                if (movedRef.current || !onSquadZoneBadgeClick) return;
                onSquadZoneBadgeClick(badge.zoneId);
              }}
            >
              <rect
                x={venue.svgX - 26}
                y={venue.svgY - 16}
                width="54"
                height="32"
                rx="14"
                fill="color-mix(in srgb, var(--accent) 8%, transparent)"
                stroke="var(--accent)"
                strokeWidth="1"
                strokeDasharray="3 3"
                opacity="0.6"
              />
              <g transform={`translate(${bx} ${by}) scale(${invScale})`} filter="url(#qr-pin-shadow)">
                <rect
                  x={-stackW / 2 - 3}
                  y="-12"
                  width={stackW + 6}
                  height="24"
                  rx="12"
                  fill="var(--raised)"
                />
                {shown.map((initial, i) => (
                  <g key={i} transform={`translate(${-stackW / 2 + 9 + i * 11} 0)`}>
                    <circle r="9" fill="var(--accent)" stroke="var(--raised)" strokeWidth="1.5" />
                    <text
                      y="3.3"
                      textAnchor="middle"
                      fill="var(--accent-ink)"
                      style={{ fontFamily: 'var(--sans)', fontSize: 9, fontWeight: 700 }}
                    >
                      {initial}
                    </text>
                  </g>
                ))}
                {extra > 0 && (
                  <text
                    x={stackW / 2 - 7}
                    y="3.3"
                    textAnchor="middle"
                    fill="var(--ink)"
                    style={{ fontFamily: 'var(--sans)', fontSize: 9, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}
                  >
                    +{extra}
                  </text>
                )}
                <title>{`Grup · ${badge.memberCount} în ${badge.zoneName}`}</title>
              </g>
            </g>
          );
        })}

        {/* Walking route: Apple Maps blue dots + distance/time pill */}
        {routeMeta && (
          <g style={{ pointerEvents: 'none' }}>
            <path
              d={routeMeta.path}
              stroke="var(--raised)"
              strokeWidth="7"
              strokeDasharray="0.01 8"
              strokeLinecap="round"
              fill="none"
            />
            <path
              d={routeMeta.path}
              stroke="var(--accent)"
              strokeWidth="4.5"
              strokeDasharray="0.01 8"
              strokeLinecap="round"
              fill="none"
            />
            <g transform={`translate(${routeMeta.pillX} ${routeMeta.pillY}) scale(${invScale})`}>
              <rect
                x="-38"
                y="-11"
                width="76"
                height="22"
                rx="11"
                fill="var(--accent)"
                filter="url(#qr-pin-shadow)"
              />
              <text
                x="0"
                y="3.6"
                textAnchor="middle"
                fill="var(--accent-ink)"
                style={{ fontFamily: 'var(--sans)', fontSize: 10, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}
              >
                {routeMeta.meters} m · {routeMeta.mins} min
              </text>
            </g>
          </g>
        )}

        {/* User location: iOS blue dot with white ring and accuracy halo */}
        <g transform={`translate(${userLocation.svgX} ${userLocation.svgY}) scale(${invScale})`}>
          <circle cx="0" cy="0" r="15" fill="var(--accent)" opacity="0.16" />
          <circle cx="0" cy="0" r="7.5" fill="var(--paper)" filter="url(#qr-pin-shadow)" />
          <circle cx="0" cy="0" r="5.4" fill="var(--accent)" />
        </g>

        {/* Interactive venue wait pins (all 10 Nibiru venues) */}
        {orderedVenues.map((v) => {
          if (v.kind === 'stage') return null;
          const st = live[v.id];
          const dim = isDimmed(v);
          const selected = selectedVenueId === v.id;
          const sev = st?.severity ?? 'clear';
          const sevColor = severityColor(sev);
          const glyph = severityGlyph(sev);
          const isBarOrFood = v.kind === 'bar' || v.kind === 'food';
          const hasVoucher = activeVoucherVenueIds.includes(v.id);
          const waitLabel =
            sev === 'paused'
              ? 'Pauză'
              : sev === 'outage'
                ? 'POS'
                : `${Math.round(st?.effectiveWaitMin ?? 0)} min`;

          const pillW = Math.max(isBarOrFood ? 58 : 50, waitLabel.length * 6.2 + 30);
          const pillH = 22;
          // Bars & food: callout pin whose tail points at the venue. Water & toilets: pill centred on it.
          const pillY = isBarOrFood ? -31 : -pillH / 2;
          const nameY = isBarOrFood ? 11 : 22;

          return (
            <g
              key={v.id}
              transform={`translate(${v.svgX} ${v.svgY}) scale(${invScale})`}
              opacity={dim ? 0.24 : 1}
              style={{ cursor: 'pointer' }}
              onClick={() => handleVenueTap(v.id)}
              role="button"
              tabIndex={0}
              aria-label={`${v.name}, ${waitLabel}`}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelectVenue(v.id);
                }
              }}
            >
              <g
                style={{
                  transform: selected ? 'scale(1.16)' : 'scale(1)',
                  transition: 'transform 320ms var(--ease-spring)',
                }}
              >
                {/* Pin body */}
                <g filter="url(#qr-pin-shadow)">
                  <rect
                    x={-pillW / 2}
                    y={pillY}
                    width={pillW}
                    height={pillH}
                    rx={pillH / 2}
                    fill="var(--raised)"
                  />
                  {isBarOrFood && <path d={`M -5 ${pillY + pillH - 0.5} L 0 -3 L 5 ${pillY + pillH - 0.5} Z`} fill="var(--raised)" />}
                </g>

                {/* Selection: accent ring around the pill */}
                {selected && (
                  <rect
                    x={-pillW / 2 - 2.5}
                    y={pillY - 2.5}
                    width={pillW + 5}
                    height={pillH + 5}
                    rx={(pillH + 5) / 2}
                    fill="none"
                    stroke="var(--accent)"
                    strokeWidth="2"
                  />
                )}

                {/* State dot with glyph + minutes */}
                <circle cx={-pillW / 2 + 11} cy={pillY + pillH / 2} r="7" fill={sevColor} />
                <text
                  x={-pillW / 2 + 11}
                  y={pillY + pillH / 2 + 2.6}
                  textAnchor="middle"
                  fill="var(--raised)"
                  aria-hidden="true"
                  style={{ fontFamily: 'var(--sans)', fontSize: 7, fontWeight: 700 }}
                >
                  {glyph}
                </text>
                <text
                  x={-pillW / 2 + 21 + (pillW - 25) / 2}
                  y={pillY + pillH / 2 + 3.6}
                  textAnchor="middle"
                  fill={sev === 'paused' || sev === 'outage' ? 'var(--muted)' : 'var(--ink)'}
                  style={{
                    fontFamily: 'var(--sans)',
                    fontSize: 10.5,
                    fontWeight: 700,
                    letterSpacing: '-0.02em',
                    fontVariantNumeric: 'tabular-nums',
                  }}
                >
                  {waitLabel}
                </text>

                {hasVoucher && (
                  <circle
                    cx={pillW / 2 - 2}
                    cy={pillY + 1}
                    r="4.5"
                    fill="var(--accent)"
                    stroke="var(--raised)"
                    strokeWidth="1.5"
                  />
                )}

                {/* Venue name under the pin */}
                <text
                  x="0"
                  y={nameY}
                  textAnchor="middle"
                  fill={selected ? 'var(--ink)' : isBarOrFood ? 'var(--ink)' : 'var(--body)'}
                  style={{
                    fontFamily: 'var(--sans)',
                    fontSize: isBarOrFood ? 10 : 9.5,
                    fontWeight: selected ? 700 : 600,
                    letterSpacing: '-0.01em',
                    paintOrder: 'stroke',
                    stroke: 'var(--bg)',
                    strokeWidth: 3,
                    strokeLinejoin: 'round',
                  }}
                >
                  {v.shortName}
                </text>
              </g>
            </g>
          );
        })}
      </svg>

      {/* Offline: honest estimate pill under the legend (HUD clears the floating header) */}
      {!isOnline && (
        <div
          className="map-glass num"
          role="status"
          style={{
            position: 'absolute',
            left: 12,
            top: 'calc(var(--head-h) + 40px)',
            zIndex: 5,
            height: 30,
            padding: '0 12px',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            borderRadius: 'var(--r-pill)',
            fontSize: 12,
            fontWeight: 600,
            color: 'var(--build)',
            pointerEvents: 'none',
          }}
        >
          <WifiOff size={13} strokeWidth={2.4} />
          Estimare din orar · acum{' '}
          {offlineAgeSec < 60 ? `${offlineAgeSec} s` : `${Math.floor(offlineAgeSec / 60)} min`}
        </div>
      )}

      {/* Zoom reset: glass capsule top-right, level with the legend */}
      {isZoomed && (
        <button
          type="button"
          onClick={handleResetZoom}
          className="qr-btn qr-btn-glass"
          aria-label="Resetează zoom-ul hărții"
          style={{
            position: 'absolute',
            right: 12,
            top: 'calc(var(--head-h))',
            height: 36,
            padding: '0 14px 0 12px',
            fontSize: 13,
            fontWeight: 600,
            zIndex: 6,
          }}
        >
          <RotateCcw size={14} strokeWidth={2.4} />
          <span className="num">{cam.scale.toFixed(1)}×</span>
        </button>
      )}
    </div>
  );
}

export default NibiruMap2D;
