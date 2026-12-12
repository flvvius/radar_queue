import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
  /** Zone anchor on the map (SVG units); falls back to the Venue with id zoneId */
  svgX?: number;
  svgY?: number;
  focusVenueId?: string;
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
  /** Screen px covered by overlays at the top (legend) and bottom (sheet); the fit keeps Venues clear of them. */
  topInsetPx?: number;
  bottomInsetPx?: number;
}

const VB_W = 344;
const VB_H = 560;
/** Every Venue marker and label plus the south entrance: always in view. */
const FIT = { x0: 28, x1: 300, y0: 124, y1: 484 };
/** Shoreline: shown with any spare width, for orientation. */
const SEA_X = 336;
/** px per SVG unit the marker sizes were drawn for. */
const K_REF = 1.35;
const ZOOM_MAX = 6;

interface CamState {
  k: number; // screen px per SVG unit
  tx: number; // SVG x at the container's left edge
  ty: number; // SVG y at the container's top edge
}

function fitCam(w: number, h: number, topPx: number, bottomPx: number): CamState {
  const bw = FIT.x1 - FIT.x0;
  const bh = FIT.y1 - FIT.y0;
  const availH = Math.max(140, h - topPx - bottomPx);
  const k = Math.min(w / bw, availH / bh);
  // Spare width goes mostly to the sea side, up to the shoreline.
  const spare = w / k - bw;
  const towardSea = Math.min(spare * 0.75, Math.max(0, SEA_X - FIT.x1));
  const tx = FIT.x0 - (spare - towardSea);
  const cy = (FIT.y0 + FIT.y1) / 2;
  return { k, tx, ty: cy - (topPx + availH / 2) / k };
}

function clampCam(c: CamState, w: number, h: number, minK: number): CamState {
  const k = Math.min(minK * ZOOM_MAX, Math.max(minK * 0.8, c.k));
  // keep the view centre on the site
  const halfW = w / 2 / k;
  const halfH = h / 2 / k;
  const cx = Math.max(0, Math.min(VB_W, c.tx + halfW));
  const cy = Math.max(0, Math.min(VB_H, c.ty + halfH));
  return { k, tx: cx - halfW, ty: cy - halfH };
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
  topInsetPx = 52,
  bottomInsetPx = 0,
}: NibiruMap2DProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const [size, setSize] = useState({ w: 0, h: 0 });
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const camRef = useRef<CamState>({ k: 0, tx: 0, ty: 0 });
  const [cam, setCam] = useState<CamState>({ k: 0, tx: 0, ty: 0 });
  const gestureRef = useRef<{ cam: CamState; midX: number; midY: number; dist: number } | null>(null);
  const movedRef = useRef(false);
  const userCamRef = useRef(false); // true once the fan pans or zooms
  const [userCam, setUserCam] = useState(false);
  const tweenRef = useRef(0);

  const fit = useMemo(
    () => (size.w > 0 ? fitCam(size.w, size.h, topInsetPx, bottomInsetPx) : null),
    [size.w, size.h, topInsetPx, bottomInsetPx],
  );
  const minKRef = useRef(1);
  if (size.w > 0) minKRef.current = fitCam(size.w, size.h, topInsetPx, 0).k * 0.6;

  const commitCam = useCallback((next: CamState) => {
    const { w, h } = sizeRef.current;
    const clamped = w > 0 ? clampCam(next, w, h, minKRef.current) : next;
    camRef.current = clamped;
    setCam(clamped);
  }, []);

  // Track the container size
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const read = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Auto-fit every Venue above the sheet until the fan takes over the camera
  useLayoutEffect(() => {
    if (!fit || userCamRef.current) return;
    cancelAnimationFrame(tweenRef.current);
    const from = camRef.current;
    if (from.k === 0) {
      camRef.current = fit;
      setCam(fit);
      return;
    }
    const t0 = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - t0) / 240);
      const e = 1 - Math.pow(1 - t, 3);
      const next = {
        k: from.k + (fit.k - from.k) * e,
        tx: from.tx + (fit.tx - from.tx) * e,
        ty: from.ty + (fit.ty - from.ty) * e,
      };
      camRef.current = next;
      setCam(next);
      if (t < 1) tweenRef.current = requestAnimationFrame(step);
    };
    tweenRef.current = requestAnimationFrame(step);
    return () => cancelAnimationFrame(tweenRef.current);
  }, [fit]);

  const takeCamera = useCallback(() => {
    if (userCamRef.current) return;
    cancelAnimationFrame(tweenRef.current);
    userCamRef.current = true;
    setUserCam(true);
  }, []);

  const captureGestureStart = useCallback(() => {
    const pts = [...pointersRef.current.values()];
    if (pts.length === 0) {
      gestureRef.current = null;
      return;
    }
    const midX = pts.reduce((a, p) => a + p.x, 0) / pts.length;
    const midY = pts.reduce((a, p) => a + p.y, 0) / pts.length;
    const dist = pts.length >= 2 ? Math.max(12, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)) : 1;
    gestureRef.current = { cam: { ...camRef.current }, midX, midY, dist };
  }, []);

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if ((e.target as HTMLElement).closest('button')) return;
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointersRef.current.size === 1) movedRef.current = false;
      captureGestureStart();
    },
    [captureGestureStart],
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const prev = pointersRef.current.get(e.pointerId);
      if (!prev) return;
      if (Math.hypot(e.clientX - prev.x, e.clientY - prev.y) > 4 && !movedRef.current) {
        movedRef.current = true;
        takeCamera();
        // Capture only once it is a drag, so plain taps still reach venue markers.
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // pointer already released
        }
      }
      if (!movedRef.current) return;
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const g = gestureRef.current;
      const el = containerRef.current;
      if (!g || !el) return;
      const rect = el.getBoundingClientRect();
      const pts = [...pointersRef.current.values()];
      const midX = pts.reduce((a, p) => a + p.x, 0) / pts.length;
      const midY = pts.reduce((a, p) => a + p.y, 0) / pts.length;
      const dist = pts.length >= 2 ? Math.max(12, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)) : g.dist;
      const k = g.cam.k * (pts.length >= 2 ? dist / g.dist : 1);
      // keep the SVG point under the gesture start under the fingers
      const sx = g.cam.tx + (g.midX - rect.left) / g.cam.k;
      const sy = g.cam.ty + (g.midY - rect.top) / g.cam.k;
      commitCam({ k, tx: sx - (midX - rect.left) / k, ty: sy - (midY - rect.top) / k });
    },
    [commitCam, takeCamera],
  );

  const onPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      pointersRef.current.delete(e.pointerId);
      if (pointersRef.current.size > 0) captureGestureStart();
      else gestureRef.current = null;
    },
    [captureGestureStart],
  );

  const onWheel = useCallback(
    (e: WheelEvent) => {
      e.preventDefault();
      const el = containerRef.current;
      if (!el) return;
      takeCamera();
      const rect = el.getBoundingClientRect();
      const cur = camRef.current;
      const k = cur.k * (e.deltaY < 0 ? 1.18 : 1 / 1.18);
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const sx = cur.tx + px / cur.k;
      const sy = cur.ty + py / cur.k;
      commitCam({ k, tx: sx - px / k, ty: sy - py / k });
    },
    [commitCam, takeCamera],
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [onWheel]);

  const handleResetZoom = useCallback(() => {
    userCamRef.current = false;
    setUserCam(false);
    if (fit) commitCam(fit);
  }, [commitCam, fit]);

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

  const isDimmed = useCallback((v: VenueNode) => pinFilter !== 'all' && v.kind !== pinFilter, [pinFilter]);

  const viewBox =
    cam.k > 0 && size.w > 0
      ? `${cam.tx.toFixed(2)} ${cam.ty.toFixed(2)} ${(size.w / cam.k).toFixed(2)} ${(size.h / cam.k).toFixed(2)}`
      : `0 0 ${VB_W} ${VB_H}`;
  const zoomRel = fit ? cam.k / fit.k : 1;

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

  // Markers keep a readable on-screen size: grow slowly when zoomed in, never shrink below ~85 %.
  const invScale = cam.k > 0 ? Math.max(0.85 * (K_REF / cam.k), 1 / Math.sqrt(cam.k / K_REF)) : 1;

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
        preserveAspectRatio="xMinYMin meet"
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
          <pattern id="qr-topo-dots" width="10" height="10" patternUnits="userSpaceOnUse">
            <circle cx="1" cy="1" r="0.7" fill="var(--ink)" opacity="0.06" />
          </pattern>
        </defs>

        {/* Base ground + editorial dot grid */}
        <rect x={-600} y={-600} width={VB_W + 1200} height={VB_H + 1200} fill="var(--bg)" />
        <rect x={-600} y={-600} width={VB_W + 1200} height={VB_H + 1200} fill="url(#qr-topo-dots)" />

        {/* Costinești sand strip & Marea Neagră coastline (east) */}
        <path
          d="M254 -600 L254 0 C266 86 244 168 260 258 C274 338 250 418 266 516 L266 1160 L944 1160 L944 -600 Z"
          fill="var(--sand)"
        />
        <path
          d="M294 -600 L294 0 C302 80 286 168 298 258 C308 338 290 418 302 516 L302 1160 L944 1160 L944 -600 Z"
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

        {/* Crowd density halos: flat tint, data-encoding only (no gradient glow) */}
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
          const x = badge.svgX ?? venue?.svgX;
          const y = badge.svgY ?? venue?.svgY;
          if (x === undefined || y === undefined) return null;
          // <15 min full, 15-60 min faded, older: list only
          if (badge.freshestSecAgo >= 3600) return null;
          const tierOpacity = badge.freshestSecAgo < 900 ? 1 : 0.48;
          return (
            <g
              key={`sq-${badge.zoneId}`}
              opacity={tierOpacity}
              transform={`translate(${x} ${y}) scale(${invScale})`}
              style={{ cursor: onSquadZoneBadgeClick ? 'pointer' : 'default' }}
              onClick={() => {
                if (movedRef.current || !onSquadZoneBadgeClick) return;
                onSquadZoneBadgeClick(badge.zoneId);
              }}
            >
              <rect x="-30" y="-10" width="60" height="20" rx="10" fill="var(--bg)" stroke="var(--ink)" strokeWidth="1" strokeDasharray="3 2" />
              <text
                x="0"
                y="3.5"
                textAnchor="middle"
                fill="var(--ink)"
                style={{ fontFamily: 'var(--mono)', fontSize: 9, fontWeight: 600 }}
              >
                Squad · {badge.memberCount}
              </text>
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
                  : `${Math.round(st?.effectiveWaitMin ?? 0)}′`;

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
                    fill="var(--bg)"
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
                    fill="var(--bg)"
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
      {userCam && (
        <button
          type="button"
          onClick={handleResetZoom}
          className="qr-btn map-glass"
          aria-label="Resetează zoom-ul hărții"
          style={{
            position: 'absolute',
            right: 12,
            top: 12,
            height: 44,
            padding: '0 12px',
            borderRadius: 10,
            color: 'var(--ink)',
            fontSize: 12,
            fontWeight: 500,
            zIndex: 6,
          }}
        >
          <RotateCcw size={13} strokeWidth={2} />
          <span className="font-mono-tabular">{zoomRel.toFixed(1)}×</span>
        </button>
      )}
    </div>
  );
}

export default NibiruMap2D;
