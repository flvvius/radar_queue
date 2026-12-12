import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw, WifiOff } from 'lucide-react';
import type { VenueKind, VenueLiveState, VenueNode } from '@/engine/types';
import { NIBIRU_VENUES, VENUE_BY_ID, walkMetersBetween, walkMinBetween } from '@/engine/nibiru-venues';
import { severityGlyph } from '@/components/WaitBadge';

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
  /**
   * Screen px covered by overlays at the top (legend) and bottom (sheet); the fit keeps Venues clear of them.
   * Measured from below the floating header and above the tab bar: the map adds var(--head-h) and
   * var(--dock-h) itself (0 when the shell does not set them).
   */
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

/**
 * Fit every Venue into the strip between the top chrome and the sheet.
 * A tall sheet must not shrink the site into an unreadable cluster: the scale never
 * drops below ~80% of the sheet-less fit. When the site no longer fits at that scale,
 * the strip centres on `focus` (the selected Venue), like a maps app does.
 */
function fitCam(
  w: number,
  h: number,
  topPx: number,
  bottomPx: number,
  floorBottomPx = bottomPx,
  focus?: { x: number; y: number },
): CamState {
  const bw = FIT.x1 - FIT.x0;
  const bh = FIT.y1 - FIT.y0;
  const availH = Math.max(140, h - topPx - bottomPx);
  const floorH = Math.max(140, h - topPx - floorBottomPx);
  const kFloor = 0.8 * Math.min(w / bw, floorH / bh);
  const kFit = Math.min(w / bw, availH / bh);
  const k = Math.max(kFit, kFloor);
  // Spare width goes mostly to the sea side, up to the shoreline.
  const spare = Math.max(0, w / k - bw);
  const towardSea = Math.min(spare * 0.75, Math.max(0, SEA_X - FIT.x1));
  const tx = FIT.x0 - (spare - towardSea);
  const fits = k <= kFit + 1e-6;
  const cy = fits || !focus ? (FIT.y0 + FIT.y1) / 2 : focus.y;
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

  // Floating shell chrome (header / tab bar) read from the CSS vars via probes
  const headProbeRef = useRef<HTMLDivElement>(null);
  const dockProbeRef = useRef<HTMLDivElement>(null);
  const [chrome, setChrome] = useState({ head: 0, dock: 0 });
  const topPx = topInsetPx + chrome.head;
  const bottomPx = bottomInsetPx + chrome.dock;

  const focusVenue = selectedVenueId ? VENUE_BY_ID[selectedVenueId] : undefined;
  // Without a selection, keep the fan's own position in view.
  const focusX = focusVenue?.svgX ?? userLocation.svgX;
  const focusY = focusVenue?.svgY ?? userLocation.svgY;
  const fit = useMemo(
    () =>
      size.w > 0
        ? fitCam(
            size.w,
            size.h,
            topPx,
            bottomPx,
            // Floor: as if only a peek-height sheet were open.
            Math.min(bottomPx, chrome.dock + 110),
            { x: focusX, y: focusY },
          )
        : null,
    [size.w, size.h, topPx, bottomPx, chrome.dock, focusX, focusY],
  );
  const minKRef = useRef(1);
  if (size.w > 0) minKRef.current = fitCam(size.w, size.h, topPx, 0).k * 0.6;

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
    const head = headProbeRef.current;
    const dock = dockProbeRef.current;
    const read = () => {
      setSize({ w: el.clientWidth, h: el.clientHeight });
      setChrome((c) => {
        const next = { head: head?.offsetHeight ?? 0, dock: dock?.offsetHeight ?? 0 };
        return next.head === c.head && next.dock === c.dock ? c : next;
      });
    };
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    if (head) ro.observe(head);
    if (dock) ro.observe(dock);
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
      <div
        ref={headProbeRef}
        aria-hidden="true"
        style={{ position: 'absolute', top: 0, left: 0, width: 0, height: 'var(--head-h, 0px)', visibility: 'hidden', pointerEvents: 'none' }}
      />
      <div
        ref={dockProbeRef}
        aria-hidden="true"
        style={{ position: 'absolute', top: 0, left: 0, width: 0, height: 'var(--dock-h, 0px)', visibility: 'hidden', pointerEvents: 'none' }}
      />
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
          {/* A 1px hard edge under pins so they separate from the ground. No soft glow. */}
          <filter id="qr-pin-shadow" x="-20%" y="-20%" width="140%" height="160%">
            <feDropShadow dx="0" dy="1" stdDeviation="0" floodColor="#000" floodOpacity="0.35" />
          </filter>
          {/* Fade only at the shoreline (294–344); the sea past it extends with the last stop */}
          <linearGradient id="qr-sea-fade" gradientUnits="userSpaceOnUse" x1="294" x2="344" y1="0" y2="0">
            <stop offset="0" stopColor="var(--sea)" stopOpacity="0.7" />
            <stop offset="0.35" stopColor="var(--sea)" />
          </linearGradient>
        </defs>

        {/* Ground: oversized so any fitted aspect ratio stays covered */}
        <rect x={-600} y={-600} width={VB_W + 1200} height={VB_H + 1200} fill="var(--bg)" />

        {/* Costinești sand strip & Marea Neagră coastline (east) */}
        <path
          d="M254 -600 L254 0 C266 86 244 168 260 258 C274 338 250 418 266 516 L266 1160 L944 1160 L944 -600 Z"
          fill="var(--sand)"
        />
        <path
          d="M294 -600 L294 0 C302 80 286 168 298 258 C308 338 290 418 302 516 L302 1160 L944 1160 L944 -600 Z"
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
            stroke="var(--rule-strong)"
            strokeDasharray="2 3"
            opacity={isDimmed(VENUE_BY_ID['nibiru-arena']) ? 0.35 : 1}
          />
          <rect
            x="30"
            y="138"
            width="104"
            height="50"
            rx="6"
            fill="var(--raised-2)"
            stroke="var(--rule-strong)"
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
            rx="6"
            fill="var(--raised-2)"
            stroke="var(--rule-strong)"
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
            rx="6"
            fill="var(--fill-2)"
            stroke="var(--rule-strong)"
            opacity={isDimmed(VENUE_BY_ID['food-court']) ? 0.35 : 1}
            style={{ cursor: 'pointer' }}
            onClick={() => handleVenueTap('food-court')}
          />
        </g>

        {/* Area labels: sentence case, sans 600 */}
        <g style={zoneLabelStyle}>
          <g fill="var(--body)">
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
          const x = badge.svgX ?? venue?.svgX;
          const y = badge.svgY ?? venue?.svgY;
          if (x === undefined || y === undefined) return null;
          // <15 min full, 15-60 min faded, older: list only
          if (badge.freshestSecAgo >= 3600) return null;
          const tierOpacity = badge.freshestSecAgo < 900 ? 1 : 0.48;
          const shown = badge.memberInitials.slice(0, 3);
          const extra = badge.memberCount - shown.length;
          const stackW = 18 + (shown.length - 1) * 11 + (extra > 0 ? 16 : 0);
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
              <g filter="url(#qr-pin-shadow)">
                <rect
                  x={-stackW / 2 - 3}
                  y="-12"
                  width={stackW + 6}
                  height="24"
                  rx="12"
                  fill="var(--raised)"
                />
              </g>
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
          const glyph = severityGlyph(sev);
          const isBarOrFood = v.kind === 'bar' || v.kind === 'food';
          const hasVoucher = activeVoucherVenueIds.includes(v.id);
          const waitLabel =
            sev === 'paused'
              ? 'Pauză'
              : sev === 'outage'
                ? 'POS'
                : `${Math.round(st?.effectiveWaitMin ?? 0)} min`;

          const pillW = Math.max(isBarOrFood ? 50 : 44, waitLabel.length * 6.4 + 22);
          const pillH = 22;
          const off = sev === 'paused' || sev === 'outage';
          const pinFill = off
            ? 'var(--off-fill)'
            : sev === 'jam'
              ? 'var(--jam-fill)'
              : sev === 'build'
                ? 'var(--build-fill)'
                : 'var(--clear-fill)';
          const pinInk = off ? '#fff' : 'var(--on-status)';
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
                    rx={5}
                    fill={pinFill}
                  />
                  {isBarOrFood && <path d={`M -5 ${pillY + pillH - 0.5} L 0 -3 L 5 ${pillY + pillH - 0.5} Z`} fill={pinFill} />}
                </g>

                {/* Selection: accent ring around the pill */}
                {selected && (
                  <rect
                    x={-pillW / 2 - 2.5}
                    y={pillY - 2.5}
                    width={pillW + 5}
                    height={pillH + 5}
                    rx={7}
                    fill="none"
                    stroke="var(--ink)"
                    strokeWidth="2"
                  />
                )}

                {/* Shape glyph + minutes, dark on the state colour */}
                <text
                  x={-pillW / 2 + 9}
                  y={pillY + pillH / 2 + 2.4}
                  textAnchor="middle"
                  fill={pinInk}
                  aria-hidden="true"
                  style={{ fontFamily: 'var(--sans)', fontSize: 6.5, fontWeight: 700 }}
                >
                  {glyph}
                </text>
                <text
                  x={-pillW / 2 + 15 + (pillW - 18) / 2}
                  y={pillY + pillH / 2 + 3.8}
                  textAnchor="middle"
                  fill={pinInk}
                  style={{
                    fontFamily: 'var(--sans)',
                    fontSize: 11,
                    fontWeight: 800,
                    letterSpacing: '-0.01em',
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
          className="map-chip num"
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
            borderRadius: 'var(--r-sm)',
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

      {/* Zoom reset: solid chip top-right, level with the legend */}
      {userCam && (
        <button
          type="button"
          onClick={handleResetZoom}
          className="qr-btn qr-btn-float"
          aria-label="Resetează zoom-ul hărții"
          style={{
            position: 'absolute',
            right: 12,
            top: 'calc(var(--head-h) + 8px)',
            height: 36,
            minHeight: 36,
            padding: '0 14px 0 12px',
            fontSize: 13,
            fontWeight: 600,
            zIndex: 6,
          }}
        >
          <RotateCcw size={14} strokeWidth={2.4} />
          <span className="num">{zoomRel.toFixed(1)}×</span>
        </button>
      )}
    </div>
  );
}

export default NibiruMap2D;
