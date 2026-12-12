import React, { useCallback, useMemo, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import type { VenueKind, VenueLiveState, VenueNode } from '@/engine/types';
import { NIBIRU_VENUES, VENUE_BY_ID, walkMetersBetween, walkMinBetween } from '@/engine/nibiru-venues';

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

function getSeverityColor(sev?: VenueLiveState['severity']): string {
  if (!sev || sev === 'paused' || sev === 'outage') return 'var(--muted)';
  if (sev === 'jam') return 'var(--jam)';
  if (sev === 'build') return 'var(--build)';
  return 'var(--clear)';
}

function getSeverityGlyph(sev?: VenueLiveState['severity']): string {
  if (!sev || sev === 'paused' || sev === 'outage') return '✕';
  if (sev === 'jam') return '◆';
  if (sev === 'build') return '▲';
  return '●';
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
  bottomOffsetPx = 248,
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
      e.currentTarget.setPointerCapture(e.pointerId);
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
      if (Math.hypot(dxSingle, dySingle) > 4) {
        movedRef.current = true;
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
    (e: React.WheelEvent<HTMLDivElement>) => {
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
      onWheel={onWheel}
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
          <radialGradient id="qr-heat-jam" r="50%">
            <stop offset="0%" stopColor="var(--jam)" stopOpacity="0.52" />
            <stop offset="100%" stopColor="var(--jam)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="qr-heat-build" r="50%">
            <stop offset="0%" stopColor="var(--build)" stopOpacity="0.34" />
            <stop offset="100%" stopColor="var(--build)" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="qr-heat-clear" r="50%">
            <stop offset="0%" stopColor="var(--clear)" stopOpacity="0.16" />
            <stop offset="100%" stopColor="var(--clear)" stopOpacity="0" />
          </radialGradient>
          <pattern id="qr-topo-dots" width="10" height="10" patternUnits="userSpaceOnUse">
            <circle cx="1" cy="1" r="0.7" fill="var(--ink)" opacity="0.06" />
          </pattern>
        </defs>

        {/* Base ground + editorial dot grid */}
        <rect width={VB_W} height={VB_H} fill="var(--bg)" />
        <rect width={VB_W} height={VB_H} fill="url(#qr-topo-dots)" />

        {/* Costinești sand strip & Marea Neagră coastline (east) */}
        <path
          d="M254 0 C266 86 244 168 260 258 C274 338 250 418 266 516 L266 560 L344 560 L344 0 Z"
          fill="var(--sand)"
        />
        <path
          d="M294 0 C302 80 286 168 298 258 C308 338 290 418 302 516 L302 560 L344 560 L344 0 Z"
          fill="var(--sea)"
        />
        <g stroke="var(--sea-wave)" strokeWidth="1" fill="none" opacity="0.82">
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
          style={{
            fontFamily: 'var(--mono)',
            fontSize: 9,
            letterSpacing: '2.4px',
          }}
        >
          MAREA NEAGRĂ
        </text>

        {/* Promenade walkways */}
        <g stroke="var(--rule)" fill="none" strokeLinecap="round">
          <path d="M28 456 C90 436 162 410 246 372" strokeWidth="10" />
          <path d="M98 158 L122 456" strokeWidth="8" />
          <path d="M114 282 L248 238" strokeWidth="8" />
          <path d="M120 356 L242 326" strokeWidth="7" />
        </g>

        {/* Live crowd density heat glows (strictly data-encoding wait/density) */}
        {NIBIRU_VENUES.map((v) => {
          const st = live[v.id];
          if (!st || v.kind === 'stage' || isDimmed(v)) return null;
          if (st.severity === 'paused' || st.severity === 'outage') return null;
          const gradId =
            st.severity === 'jam'
              ? 'url(#qr-heat-jam)'
              : st.severity === 'build'
                ? 'url(#qr-heat-build)'
                : 'url(#qr-heat-clear)';
          const rx = st.severity === 'jam' ? 76 : st.severity === 'build' ? 54 : 32;
          const ry = st.severity === 'jam' ? 60 : st.severity === 'build' ? 42 : 24;
          return (
            <ellipse
              key={`heat-${v.id}`}
              cx={v.svgX}
              cy={v.svgY}
              rx={rx}
              ry={ry}
              fill={gradId}
              style={{ pointerEvents: 'none' }}
            />
          );
        })}

        {/* Architectural zone outlines (Stages & Food Court) */}
        <g fill="none" stroke="var(--rule-strong)" strokeWidth="1">
          {/* Nibiru Arena */}
          <rect
            x="30"
            y="138"
            width="104"
            height="50"
            rx="3"
            opacity={isDimmed(VENUE_BY_ID['nibiru-arena']) ? 0.35 : 1}
            style={{ cursor: 'pointer' }}
            onClick={() => handleVenueTap('nibiru-arena')}
          />
          <path d="M34 188 C46 218 118 218 130 188" strokeDasharray="2 3" opacity="0.85" />
          {/* Center Stage */}
          <rect
            x="196"
            y="132"
            width="56"
            height="38"
            rx="3"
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
            rx="3"
            opacity={isDimmed(VENUE_BY_ID['food-court']) ? 0.35 : 1}
            style={{ cursor: 'pointer' }}
            onClick={() => handleVenueTap('food-court')}
          />
        </g>

        {/* Architectural monochrome zone labels */}
        <g
          fill="var(--muted)"
          style={{
            fontFamily: 'var(--mono)',
            fontSize: 8.2,
            letterSpacing: '1.3px',
            pointerEvents: 'none',
          }}
        >
          <text x="82" y="160" textAnchor="middle">
            NIBIRU
          </text>
          <text x="82" y="171" textAnchor="middle">
            ARENA
          </text>
          <text x="224" y="149" textAnchor="middle">
            CENTER
          </text>
          <text x="224" y="160" textAnchor="middle">
            STAGE
          </text>
          <text x="72" y="341" textAnchor="middle">
            FOOD
          </text>
          <text x="72" y="352" textAnchor="middle">
            COURT
          </text>
          <text x="34" y="478">
            INTRARE SUD · COSTINEȘTI
          </text>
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
              fill="none"
              stroke="var(--clear)"
              strokeWidth="1.5"
              strokeDasharray="3 3"
              opacity="0.8"
            />
          ))}

        {/* 16+ Squad zone polygon badges with 4-tier staleness opacity */}
        {squadZoneBadges.map((badge) => {
          const venue = VENUE_BY_ID[badge.zoneId];
          if (!venue) return null;
          // <15m full (1.0), 15-60m faded (0.5), 1-3h drawer-only (hidden on map), >3h hidden
          if (badge.freshestSecAgo >= 3600) return null;
          const tierOpacity = badge.freshestSecAgo < 900 ? 1 : 0.48;
          const bx = venue.svgX + 26;
          const by = venue.svgY - 8;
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
              <polygon
                points={`${venue.svgX - 24},${venue.svgY - 14} ${venue.svgX + 24},${venue.svgY - 14} ${venue.svgX + 28},${venue.svgY + 14} ${venue.svgX - 20},${venue.svgY + 14}`}
                fill="none"
                stroke="var(--ink)"
                strokeWidth="1"
                strokeDasharray="3 3"
                opacity="0.45"
              />
              <g transform={`translate(${bx} ${by}) scale(${invScale})`}>
                <rect
                  x="-15"
                  y="-9"
                  width="30"
                  height="18"
                  rx="4"
                  fill="var(--bg)"
                  stroke="var(--ink)"
                  strokeWidth="1"
                />
                <text
                  x="0"
                  y="3.5"
                  textAnchor="middle"
                  fill="var(--ink)"
                  style={{ fontFamily: 'var(--mono)', fontSize: 9, fontWeight: 600 }}
                >
                  G·{badge.memberCount}
                </text>
              </g>
            </g>
          );
        })}

        {/* Dashed walking route + distance/time pill */}
        {routeMeta && (
          <g style={{ pointerEvents: 'none' }}>
            <path
              d={routeMeta.path}
              stroke="var(--ink)"
              strokeWidth="2"
              strokeDasharray="1 5"
              strokeLinecap="round"
              fill="none"
            />
            <g transform={`translate(${routeMeta.pillX} ${routeMeta.pillY}) scale(${invScale})`}>
              <rect
                x="-37"
                y="-10"
                width="74"
                height="20"
                rx="5"
                fill="var(--bg)"
                stroke="var(--rule-strong)"
                strokeWidth="1"
              />
              <text
                x="0"
                y="3.5"
                textAnchor="middle"
                fill="var(--ink)"
                style={{ fontFamily: 'var(--mono)', fontSize: 9.5, fontWeight: 500 }}
              >
                {routeMeta.meters} m · {routeMeta.mins}′
              </text>
            </g>
          </g>
        )}

        {/* User location dot */}
        <g transform={`translate(${userLocation.svgX} ${userLocation.svgY}) scale(${invScale})`}>
          <circle cx="0" cy="0" r="13" fill="var(--ink)" opacity="0.14" />
          <circle cx="0" cy="0" r="5.5" fill="var(--ink)" stroke="var(--bg)" strokeWidth="2" />
        </g>

        {/* Interactive venue wait markers (all 10 Nibiru venues) */}
        {orderedVenues.map((v) => {
          if (v.kind === 'stage') return null;
          const st = live[v.id];
          const dim = isDimmed(v);
          const selected = selectedVenueId === v.id;
          const sev = st?.severity ?? 'clear';
          const bgFill = getSeverityColor(sev);
          const glyph = getSeverityGlyph(sev);
          const isBarOrFood = v.kind === 'bar' || v.kind === 'food';
          const hasVoucher = activeVoucherVenueIds.includes(v.id);
          const waitLabel =
            sev === 'paused'
              ? 'PAUZĂ'
              : sev === 'outage'
                ? 'POS'
                : isBarOrFood
                  ? `${Math.round(st?.effectiveWaitMin ?? 0)} min`
                  : `${Math.round(st?.effectiveWaitMin ?? 0)}m`;

          const pillW = isBarOrFood ? Math.max(54, waitLabel.length * 6.4 + 22) : 44;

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
              {/* Selection outline ring */}
              {selected && (
                <rect
                  x={-pillW / 2 - 3}
                  y={isBarOrFood ? -29 : -13}
                  width={pillW + 6}
                  height={26}
                  rx="7"
                  fill="none"
                  stroke="var(--ink)"
                  strokeWidth="1.5"
                />
              )}

              {isBarOrFood ? (
                <>
                  {/* Pointer callout bubble matching mockup */}
                  <path
                    d={`M ${-pillW / 2 + 5} -26 h ${pillW - 10} a 5 5 0 0 1 5 5 v 10 a 5 5 0 0 1 -5 5 h ${-(pillW / 2 - 9)} l -4 5 l -4 -5 h ${-(pillW / 2 - 9)} a 5 5 0 0 1 -5 -5 v -10 a 5 5 0 0 1 5 -5 z`}
                    fill={bgFill}
                  />
                  <text
                    x="0"
                    y="-12.5"
                    textAnchor="middle"
                    fill="#12100D"
                    style={{
                      fontFamily: 'var(--mono)',
                      fontSize: 10.5,
                      fontWeight: 600,
                      letterSpacing: '-0.02em',
                    }}
                  >
                    {glyph} {waitLabel}
                  </text>
                  {hasVoucher && (
                    <circle
                      cx={pillW / 2 - 1}
                      cy="-25"
                      r="4"
                      fill="var(--paper)"
                      stroke="var(--bg)"
                      strokeWidth="1.5"
                    />
                  )}
                  <text
                    x="0"
                    y="9"
                    textAnchor="middle"
                    fill="var(--ink)"
                    style={{
                      fontFamily: 'var(--sans)',
                      fontSize: 10,
                      fontWeight: selected ? 700 : 600,
                      paintOrder: 'stroke',
                      stroke: 'var(--bg)',
                      strokeWidth: 3,
                      strokeLinejoin: 'round',
                    }}
                  >
                    {v.shortName}
                  </text>
                </>
              ) : (
                <>
                  {/* Compact rectangular badge for water & toilets */}
                  <rect
                    x={-pillW / 2}
                    y="-10"
                    width={pillW}
                    height="20"
                    rx="5"
                    fill={bgFill}
                  />
                  <text
                    x="0"
                    y="3.5"
                    textAnchor="middle"
                    fill="#12100D"
                    style={{
                      fontFamily: 'var(--mono)',
                      fontSize: 10,
                      fontWeight: 600,
                    }}
                  >
                    {glyph} {waitLabel}
                  </text>
                  <text
                    x="0"
                    y="21"
                    textAnchor="middle"
                    fill="var(--body)"
                    style={{
                      fontFamily: 'var(--sans)',
                      fontSize: 9.5,
                      fontWeight: 500,
                      paintOrder: 'stroke',
                      stroke: 'var(--bg)',
                      strokeWidth: 3,
                      strokeLinejoin: 'round',
                    }}
                  >
                    {v.shortName}
                  </text>
                </>
              )}
            </g>
          );
        })}

        {/* Subtle offline watermark inside canvas when offline */}
        {!isOnline && (
          <text
            x="14"
            y={VB_H - 12}
            fill="var(--muted)"
            style={{ fontFamily: 'var(--mono)', fontSize: 8.5, letterSpacing: '1.1px' }}
          >
            ESTIMARE ORAR · ACUM {offlineAgeSec < 60 ? `${offlineAgeSec}s` : `${Math.floor(offlineAgeSec / 60)}m`}
          </text>
        )}
      </svg>

      {/* Subtle zoom reset button */}
      {isZoomed && (
        <button
          type="button"
          onClick={handleResetZoom}
          className="qr-btn map-glass"
          aria-label="Resetează zoom-ul hărții"
          style={{
            position: 'absolute',
            right: 14,
            bottom: bottomOffsetPx,
            height: 36,
            padding: '0 12px',
            borderRadius: 10,
            color: 'var(--ink)',
            fontSize: 12,
            fontWeight: 500,
            zIndex: 6,
          }}
        >
          <RotateCcw size={13} strokeWidth={2} />
          <span className="font-mono-tabular">{cam.scale.toFixed(1)}×</span>
        </button>
      )}
    </div>
  );
}

export default NibiruMap2D;
