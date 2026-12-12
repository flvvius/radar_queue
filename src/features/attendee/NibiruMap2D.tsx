import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Navigation, RotateCcw, Users, WifiOff, X } from 'lucide-react';
import type { CrowdFeed, VenueKind, VenueLiveState, VenueNode } from '@/engine/types';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import { SiteBackdrop2D } from '@/components/SiteBackdrop2D';
import { flatToPoints, SITE_SVG_TRANSFORM, type SiteModel } from '@/lib/site-model';
import { useSiteModel } from '@/lib/use-site-model';
import { severityGlyph } from '@/components/WaitBadge';
import { MapPlaces2D, pinScaleFor } from './MapPlaces2D';
import { CrowdLayer2D } from './CrowdLayer2D';
import { MapQueuePicker } from './MapQueuePicker';
import { useQueueVisibility } from './queue-visibility';
import { ClusterCard, PlaceCard } from './PlaceCard';
import { buildMapPlaces, type MapPlace } from './place-queues';
import { accessNote, placeRoute, routeDotMetrics, routeLabel, venueRoute } from './map-route';
import { useFanPrefs } from '@/lib/fan-prefs';
import './map-summary.css';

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
  /** The fan routed to a small place on the map: the parent drops its venue route so only one path shows. */
  onRoutePlace?: () => void;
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
  /** Beach, Please! festival night: draw the temporary Main Stage. */
  festival?: boolean;
  /** Simulated crowd feed; when present the fan can toggle a density overlay. */
  crowd?: CrowdFeed | null;
  /** A map place another tab asked for (Cozi list): select it and fly close. */
  focusPlaceId?: string | null;
  /** Called once the focus request is applied, so a later remount does not repeat it. */
  onFocusPlaceDone?: () => void;
}

const VB_W = 344;
const VB_H = 560;
/** Every Venue marker and label on the real site: always in view. */
const FIT = (() => {
  const xs = NIBIRU_VENUES.map((v) => v.svgX);
  const ys = NIBIRU_VENUES.map((v) => v.svgY);
  // Pins carry a wait pill and a name: leave room for both on each side.
  return { x0: Math.min(...xs) - 44, x1: Math.max(...xs) + 44, y0: Math.min(...ys) - 40, y1: Math.max(...ys) + 30 };
})();
/** Shoreline (the sea is east, on the right of the poster-turned map): shown with any spare width. */
const SEA_X = FIT.x1 + 50;

/** Close enough that stalls in the same row separate into their own wait pills. */
const ZOOM_MAX = 10;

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

/** The site area (SVG units) the camera may show: every Venue plus a strip of beach and sea. */
const PAN_BOUNDS = { x0: FIT.x0 - 30, x1: SEA_X + 40, y0: FIT.y0 - 50, y1: FIT.y1 + 50 };

/** Keep `start..start+span` inside `lo..hi`; centre it when it is wider. */
function clampSpan(start: number, span: number, lo: number, hi: number): number {
  if (span >= hi - lo) return (lo + hi) / 2 - span / 2;
  return Math.max(lo, Math.min(hi - span, start));
}

interface CamLimits {
  w: number;
  h: number;
  minK: number;
  maxK: number;
  /** screen px hidden by chrome at the top and by the sheet / tab bar at the bottom */
  top: number;
  bottom: number;
}

/**
 * Zoom stays between about the whole-site fit and ZOOM_MAX; pan keeps the visible strip
 * (between the top chrome and the sheet) on the site, so the map can never slide away.
 */
function clampCam(c: CamState, l: CamLimits): CamState {
  const k = Math.min(l.maxK, Math.max(l.minK, c.k));
  const tx = clampSpan(c.tx, l.w / k, PAN_BOUNDS.x0, PAN_BOUNDS.x1);
  const visH = Math.max(80, l.h - l.top - l.bottom);
  const vy = clampSpan(c.ty + l.top / k, visH / k, PAN_BOUNDS.y0, PAN_BOUNDS.y1);
  return { k, tx, ty: vy - l.top / k };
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
  onRoutePlace,
  activeVoucherVenueIds = [],
  squadZoneBadges = [],
  onSquadZoneBadgeClick,
  topInsetPx = 52,
  bottomInsetPx = 0,
  festival = false,
  crowd = null,
  focusPlaceId = null,
  onFocusPlaceDone,
}: NibiruMap2DProps) {
  const t = useFanPrefs();
  const [showCrowd, setShowCrowd] = useState(false);
  const [selectedPlace, setSelectedPlace] = useState<MapPlace | null>(null);
  const [selectedCluster, setSelectedCluster] = useState<MapPlace[] | null>(null);
  /** A small place the fan asked the route to; a new venue route from the parent replaces it. */
  const [routePlace, setRoutePlace] = useState<MapPlace | null>(null);
  useEffect(() => {
    if (routeTargetVenueId) setRoutePlace(null);
  }, [routeTargetVenueId]);
  const queueVis = useQueueVisibility();
  const site = useSiteModel();
  const places = useMemo(() => (site ? buildMapPlaces(site, festival) : []), [site, festival]);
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
  // Whole-site fit with no sheet open: the reference for zoom limits and label levels.
  const kSite = size.w > 0 ? fitCam(size.w, size.h, topPx, chrome.dock).k : 0;
  const fit = useMemo(() => {
    if (size.w <= 0) return null;
    const raw = fitCam(
      size.w,
      size.h,
      topPx,
      bottomPx,
      // Floor: as if only a peek-height sheet were open.
      Math.min(bottomPx, chrome.dock + 110),
      { x: focusX, y: focusY },
    );
    return clampCam(raw, {
      w: size.w,
      h: size.h,
      minK: Math.min(raw.k, kSite * 0.85),
      maxK: kSite * ZOOM_MAX,
      top: topPx,
      bottom: bottomPx,
    });
  }, [size.w, size.h, topPx, bottomPx, chrome.dock, focusX, focusY, kSite]);
  const limitsRef = useRef<CamLimits | null>(null);
  limitsRef.current =
    size.w > 0 && fit
      ? { w: size.w, h: size.h, minK: Math.min(fit.k, kSite * 0.85), maxK: kSite * ZOOM_MAX, top: topPx, bottom: bottomPx }
      : null;

  const commitCam = useCallback((next: CamState) => {
    const l = limitsRef.current;
    const clamped = l ? clampCam(next, l) : next;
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
      // A finger on the map stops any fly-to animation, so the fan keeps control.
      if (userCamRef.current) cancelAnimationFrame(tweenRef.current);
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
      // Trackpad pinch (ctrlKey) sends many small deltas; a wheel notch sends one big one.
      const d = Math.max(-60, Math.min(60, e.deltaY));
      const k = cur.k * Math.exp(-d * (e.ctrlKey ? 0.012 : 0.004));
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
      setSelectedPlace(null);
      setSelectedCluster(null);
      onSelectVenue(id);
    },
    [onSelectVenue],
  );

  const handlePlaceTap = useCallback((p: MapPlace) => {
    if (movedRef.current) return;
    setSelectedCluster(null);
    setSelectedPlace(p);
  }, []);

  /** Animate the camera so SVG point (x, y) sits in the middle of the visible strip at zoom k. */
  const flyTo = useCallback(
    (x: number, y: number, k: number) => {
      const l = limitsRef.current;
      if (!l) return;
      takeCamera();
      cancelAnimationFrame(tweenRef.current);
      const from = camRef.current;
      const midY = l.top + (l.h - l.top - l.bottom) / 2;
      const to = clampCam({ k, tx: x - l.w / 2 / k, ty: y - midY / k }, l);
      const t0 = performance.now();
      const step = (now: number) => {
        const t = Math.min(1, (now - t0) / 280);
        const e = 1 - Math.pow(1 - t, 3);
        commitCam({ k: from.k + (to.k - from.k) * e, tx: from.tx + (to.tx - from.tx) * e, ty: from.ty + (to.ty - from.ty) * e });
        if (t < 1) tweenRef.current = requestAnimationFrame(step);
      };
      tweenRef.current = requestAnimationFrame(step);
    },
    [commitCam, takeCamera],
  );

  // A group of places: zoom in until they separate; at full zoom, list them.
  const handleClusterTap = useCallback(
    (members: MapPlace[]) => {
      if (movedRef.current) return;
      const l = limitsRef.current;
      const cur = camRef.current;
      const cx = members.reduce((a, p) => a + p.svgX, 0) / members.length;
      const cy = members.reduce((a, p) => a + p.svgY, 0) / members.length;
      if (!l || cur.k >= l.maxK * 0.97) {
        setSelectedPlace(null);
        setSelectedCluster(members);
        return;
      }
      flyTo(cx, cy, Math.min(l.maxK, cur.k * 2.2));
    },
    [flyTo],
  );

  // Cozi tab tapped a vendor: select that exact place (never a nearby venue) and zoom to it.
  useEffect(() => {
    if (!focusPlaceId || !places.length || size.w <= 0 || !limitsRef.current) return;
    const p = places.find((x) => x.id === focusPlaceId);
    if (p) {
      setSelectedCluster(null);
      setSelectedPlace(p);
      flyTo(p.svgX, p.svgY, limitsRef.current.maxK * 0.7);
    }
    onFocusPlaceDone?.();
  }, [focusPlaceId, places, size.w, flyTo, onFocusPlaceDone]);

  useEffect(() => {
    if (!selectedPlace && !selectedCluster) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setSelectedPlace(null);
      setSelectedCluster(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedPlace, selectedCluster]);

  // One path at a time: the place the fan routed to last, else the parent's venue route.
  const routeTarget = routeTargetVenueId ? VENUE_BY_ID[routeTargetVenueId] : null;
  const routeMeta = useMemo(() => {
    if (routePlace) return placeRoute(routePlace, userLocation, site);
    if (routeTarget) return venueRoute(site, routeTarget, userLocation);
    return null;
  }, [routePlace, routeTarget, userLocation, site]);
  const routeToPlace = useCallback(
    (p: MapPlace) => {
      setRoutePlace(p);
      onRoutePlace?.();
    },
    [onRoutePlace],
  );

  const isDimmed = useCallback((v: VenueNode) => pinFilter !== 'all' && v.kind !== pinFilter, [pinFilter]);

  const viewBox =
    cam.k > 0 && size.w > 0
      ? `${cam.tx.toFixed(2)} ${cam.ty.toFixed(2)} ${(size.w / cam.k).toFixed(2)} ${(size.h / cam.k).toFixed(2)}`
      : `0 0 ${VB_W} ${VB_H}`;
  const zoomRel = fit ? cam.k / fit.k : 1;
  const zoomLevel = kSite > 0 ? cam.k / kSite : 1;
  const pinPoints = useMemo(() => NIBIRU_VENUES.filter((v) => v.kind !== 'stage').map((v) => ({ x: v.svgX, y: v.svgY })), []);

  // Selected venue last so its marker sits on top; otherwise longer waits draw over shorter ones,
  // so where pins overlap the worst queue is the one a fan can read.
  const orderedVenues = useMemo(() => {
    const wait = (id: string) => live[id]?.effectiveWaitMin ?? 0;
    return [...NIBIRU_VENUES].sort((a, b) => {
      if (a.id === selectedVenueId) return 1;
      if (b.id === selectedVenueId) return -1;
      if (a.kind === 'stage' && b.kind !== 'stage') return -1;
      if (b.kind === 'stage' && a.kind !== 'stage') return 1;
      return wait(a.id) - wait(b.id) || a.idx - b.idx;
    });
  }, [selectedVenueId, live]);

  // Markers keep a readable on-screen size: grow a little when zoomed in, never shrink below ~85 %.
  const invScale = pinScaleFor(cam.k);
  const routeDots = useMemo(() => routeDotMetrics(cam.k), [cam.k]);

  return (
    <div
      ref={containerRef}
      className="qr-map-canvas"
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
        role="group"
        aria-label={t.L('Harta live Nibiru Costinești', 'Live map, Nibiru Costinești')}
        onClick={() => {
          // A tap on empty map closes the place card, like a maps app.
          if (movedRef.current) return;
          setSelectedPlace(null);
          setSelectedCluster(null);
        }}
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
        </defs>

        {/* Real site: official Nibiru map + OpenStreetMap, turned like the official poster */}
        <rect x={-600} y={-600} width={VB_W + 1200} height={VB_H + 1200} fill="var(--map-land)" />
        {site && (
          <g transform={SITE_SVG_TRANSFORM}>
            <SiteBackdrop2D site={site} festival={festival} onStageTap={handleVenueTap} />
            <MapBoundaryOverlay site={site} festival={festival} />
          </g>
        )}
        {showCrowd && crowd && cam.k > 0 && (
          <g transform={SITE_SVG_TRANSFORM}>
            <CrowdLayer2D crowd={crowd} k={cam.k} />
          </g>
        )}

        {/* Every place, Google Maps style: landmarks far out, then stalls, then names and rough waits up close */}
        <MapPlaces2D
          site={site}
          places={places}
          isQueueShown={queueVis.isShown}
          festival={festival}
          live={live}
          k={cam.k}
          level={zoomLevel}
          avoid={pinPoints}
          pinFilter={pinFilter}
          selectedPlaceId={selectedPlace?.id ?? null}
          onSelectPlace={handlePlaceTap}
          onSelectCluster={handleClusterTap}
        />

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
              role={onSquadZoneBadgeClick ? 'button' : undefined}
              tabIndex={onSquadZoneBadgeClick ? 0 : undefined}
              aria-label={t.L(`Grup · ${badge.memberCount} în ${badge.zoneName}`, `Squad · ${badge.memberCount} in ${badge.zoneName}`)}
              onClick={() => {
                if (movedRef.current || !onSquadZoneBadgeClick) return;
                onSquadZoneBadgeClick(badge.zoneId);
              }}
              onKeyDown={(e) => {
                if (!onSquadZoneBadgeClick || (e.key !== 'Enter' && e.key !== ' ')) return;
                e.preventDefault();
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
                  fill="var(--accent)"
                  stroke="var(--paper-ink)"
                  strokeWidth="1"
                />
              </g>
              {shown.map((initial, i) => (
                <g key={i} transform={`translate(${-stackW / 2 + 9 + i * 11} 0)`}>
                  <circle r="9" fill="var(--accent)" stroke="var(--accent-ink)" strokeWidth="1.5" />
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
                  fill="var(--accent-ink)"
                  style={{ fontFamily: 'var(--sans)', fontSize: 9, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}
                >
                  +{extra}
                </text>
              )}
              <title>{t.L(`Grup · ${badge.memberCount} în ${badge.zoneName}`, `Squad · ${badge.memberCount} in ${badge.zoneName}`)}</title>
            </g>
          );
        })}

        {/* Walking route: scale-compensated dots with contrasting outline (#8) */}
        {routeMeta?.path && (
          <g style={{ pointerEvents: 'none' }} data-route-status={routeMeta.status} data-route-access={routeMeta.endBasis ?? undefined}>
            <path
              d={routeMeta.path}
              stroke="var(--bg)"
              strokeWidth={routeDots.outlineWidth}
              strokeDasharray={routeDots.dashArray}
              strokeLinecap="round"
              fill="none"
            />
            <path
              d={routeMeta.path}
              stroke="var(--accent-text)"
              strokeWidth={routeDots.dotWidth}
              strokeDasharray={routeDots.dashArray}
              strokeLinecap="round"
              fill="none"
            />
            <circle
              cx={routeMeta.toX}
              cy={routeMeta.toY}
              r={routeDots.endRadius}
              // Solid only for an entrance checked on site; hollow while it is an estimate (#9).
              fill={routeMeta.endBasis === 'verified' ? 'var(--accent-text)' : 'var(--bg)'}
              stroke={routeMeta.endBasis === 'verified' ? 'var(--bg)' : 'var(--accent-text)'}
              strokeWidth={routeMeta.endBasis === 'verified' ? routeDots.endStrokeWidth : routeDots.endStrokeWidth * 1.4}
            >
              <title>{accessNote(routeMeta, t) ?? t.L('Intrare', 'Entrance')}</title>
            </circle>
          </g>
        )}

        {/* User location: iOS blue dot with white ring and accuracy halo */}
        <g transform={`translate(${userLocation.svgX} ${userLocation.svgY}) scale(${invScale})`}>
          <circle cx="0" cy="0" r="15" fill="var(--accent)" opacity="0.16" />
          {/* White ring with a dark hairline: reads on white paths (paper) and dark paths (night). */}
          <circle cx="0" cy="0" r="7.5" fill="var(--paper)" stroke="var(--paper-ink)" strokeWidth="1" filter="url(#qr-pin-shadow)" />
          <circle cx="0" cy="0" r="5.4" fill="var(--accent)" />
        </g>

        {/* Interactive venue wait pins (all 10 Nibiru venues) */}
        {orderedVenues.map((v) => {
          if (v.kind === 'stage') return null;
          const st = live[v.id];
          const dim = isDimmed(v);
          const selected = selectedVenueId === v.id;
          if (!queueVis.isShown(v.id)) {
            // Fan chose to hide this wait: a grey dot and the name stay, so it is never silently missing.
            return (
              <g
                key={v.id}
                transform={`translate(${v.svgX} ${v.svgY}) scale(${invScale})`}
                opacity={dim ? 0.24 : 0.9}
                style={{ cursor: 'pointer' }}
                onClick={() => handleVenueTap(v.id)}
                role="button"
                tabIndex={0}
                aria-label={t.L(`${v.name}, timp ascuns`, `${v.name}, wait hidden`)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectVenue(v.id);
                  }
                }}
              >
                <circle r={selected ? 6.5 : 5} fill="var(--off-fill)" stroke="var(--bg)" strokeWidth="1.5" />
                {selected && <circle r="9" fill="none" stroke="var(--ink)" strokeWidth="2" />}
                <text
                  x="0"
                  y="17"
                  textAnchor="middle"
                  fill="var(--muted)"
                  style={{
                    fontFamily: 'var(--sans)',
                    fontSize: 9,
                    fontWeight: 600,
                    paintOrder: 'stroke',
                    stroke: 'var(--bg)',
                    strokeWidth: 3,
                    strokeLinejoin: 'round',
                  }}
                >
                  {v.shortName}
                </text>
              </g>
            );
          }
          const sev = st?.severity ?? 'clear';
          const glyph = severityGlyph(sev);
          const isBarOrFood = v.kind === 'bar' || v.kind === 'food';
          const hasVoucher = activeVoucherVenueIds.includes(v.id);
          // no reading (old cache, new venue) is not a green "0 min"
          const waitLabel = !st
            ? '–'
            : sev === 'paused'
              ? t.L('Pauză', 'Paused')
              : sev === 'outage'
                ? 'POS'
                : `${Math.round(st?.effectiveWaitMin ?? 0)} min`;

          const pillW = Math.max(isBarOrFood ? 50 : 44, waitLabel.length * 6.4 + 22);
          const pillH = 22;
          const off = !st || sev === 'paused' || sev === 'outage';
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

      {/* Offline: honest estimate pill, top-left */}
      {!isOnline && (
        <div
          className="map-chip num"
          role="status"
          style={{
            position: 'absolute',
            left: 12,
            top: 'calc(var(--head-h) + 8px)',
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
          Fără conexiune · date de acum{' '}
          {offlineAgeSec < 60 ? `${offlineAgeSec} s` : `${Math.floor(offlineAgeSec / 60)} min`}
        </div>
      )}

      {selectedCluster && !selectedPlace && (
        <ClusterCard
          places={selectedCluster}
          live={live}
          onClose={() => setSelectedCluster(null)}
          onPick={(p) => {
            setSelectedCluster(null);
            setSelectedPlace(p);
          }}
          style={{ bottom: `calc(var(--dock-h, 0px) + ${bottomInsetPx + 10}px)` }}
        />
      )}

      {selectedPlace && (
        <PlaceCard
          place={selectedPlace}
          live={live}
          from={userLocation}
          routed={routePlace?.id === selectedPlace.id}
          onRoute={() => routeToPlace(selectedPlace)}
          onClose={() => setSelectedPlace(null)}
          style={{ bottom: `calc(var(--dock-h, 0px) + ${bottomInsetPx + 10}px)` }}
        />
      )}

      {/* Place-route summary once PlaceCard is closed; venue routes are summarised by WalkNavCard to avoid duplicates. */}
      {routePlace && !routeTargetVenueId && routeMeta && !selectedPlace && !selectedCluster && (
        <section
          className="ms-summary"
          aria-label={t.L(`Traseu spre ${routePlace.name}`, `Route to ${routePlace.name}`)}
          style={{ bottom: `calc(var(--dock-h, 0px) + ${bottomInsetPx + 10}px)` }}
        >
          <Navigation size={18} strokeWidth={2.4} aria-hidden="true" style={{ color: 'var(--accent-text)', flexShrink: 0 }} />
          <div className="ms-summary-main">
            <div className="ms-summary-dest" title={routePlace.name}>
              {t.L('Spre', 'To')} {routePlace.name}
            </div>
            <div className="ms-summary-meta num">{routeLabel(routeMeta, t)}</div>
            {accessNote(routeMeta, t) && <div className="ms-summary-note" style={{ fontSize: 12, lineHeight: 1.3, color: 'var(--body)' }}>{accessNote(routeMeta, t)}</div>}
          </div>
          <button
            type="button"
            className="qr-btn qr-btn-quiet ms-summary-clear"
            onClick={() => setRoutePlace(null)}
            aria-label={t.L('Șterge traseul', 'Clear route')}
          >
            <X size={17} strokeWidth={2.4} aria-hidden="true" />
          </button>
        </section>
      )}

      {/* Which queues show their wait on the map: the fan picks, the count is always visible */}
      <MapQueuePicker visibility={queueVis} places={places} live={live} isOnline={isOnline} style={{ top: 'calc(var(--head-h) + 56px)' }} />

      {/* Crowd density toggle: one switch for all crowd shading and dots, independent of queue pins */}
      {crowd && (
        <button
          type="button"
          onClick={() => setShowCrowd((v) => !v)}
          className="qr-btn qr-btn-float"
          aria-pressed={showCrowd}
          style={{
            position: 'absolute',
            right: 12,
            top: 'calc(var(--head-h) + 108px)',
            height: 44,
            minHeight: 44,
            padding: '0 12px',
            fontSize: 13,
            fontWeight: 600,
            zIndex: 6,
            ...(showCrowd ? { background: 'var(--ink)', color: 'var(--bg)', borderColor: 'var(--ink)' } : null),
          }}
        >
          <Users size={14} strokeWidth={2.4} />
          {t.L('Aglomerație', 'Crowds')}
        </button>
      )}

      {/* Crowd legend: what the shades mean and that the data is a demo simulation, not a live count */}
      {crowd && showCrowd && (
        <div
          className="map-chip"
          role="note"
          aria-label={t.L('Legendă aglomerație', 'Crowd legend')}
          style={{
            position: 'absolute',
            left: 12,
            top: 'calc(var(--head-h) + 46px)',
            zIndex: 5,
            padding: '8px 10px',
            borderRadius: 'var(--r-sm)',
            fontSize: 12,
            lineHeight: 1.35,
            pointerEvents: 'none',
            maxWidth: 190,
          }}
        >
          <div style={{ display: 'flex', gap: 10, fontWeight: 600 }}>
            {[
              ['var(--clear-fill)', t.L('Puțini', 'Few')],
              ['var(--build-fill)', t.L('Mulți', 'Busy')],
              ['var(--jam-fill)', t.L('Înghesuit', 'Packed')],
            ].map(([fill, label]) => (
              <span key={label} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <span aria-hidden="true" style={{ width: 10, height: 10, borderRadius: 2, background: fill, opacity: 0.75 }} />
                {label}
              </span>
            ))}
          </div>
          <div style={{ color: 'var(--body)', marginTop: 4 }}>{t.L('Date demo simulate, nu o măsurătoare live.', 'Simulated demo data, not a live measurement.')}</div>
        </div>
      )}

      {/* Zoom reset: solid chip top-right, under the theme button */}
      {userCam && (
        <button
          type="button"
          onClick={handleResetZoom}
          className="qr-btn qr-btn-float"
          aria-label={t.L('Resetează zoom-ul hărții', 'Reset map zoom')}
          style={{
            position: 'absolute',
            right: 12,
            top: crowd ? 'calc(var(--head-h) + 160px)' : 'calc(var(--head-h) + 108px)',
            height: 44,
            minHeight: 44,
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

const WALKABLE_SURFACES = new Set(['path', 'plaza', 'concrete', 'terrace']);
const OUTLINED_PADS = new Set(['enclosure', 'concrete', 'asphalt', 'padel', 'basket', 'rink', 'track']);

/**
 * Zoom-independent graphic outlines for walkable paths, site/arena enclosures,
 * buildings and stages (#5). Uses non-scaling-stroke so thin edges stay crisp
 * from overview to maximum zoom without interfering with map taps.
 */
const MapBoundaryOverlay = memo(function MapBoundaryOverlay({
  site,
  festival,
}: {
  site: SiteModel;
  festival: boolean;
}) {
  const fs = site.festival;
  return (
    <g style={{ pointerEvents: 'none' }} aria-hidden="true" fill="none" strokeLinejoin="round">
      {/* Walkable paths, plazas and decks */}
      {site.surfaces.map((s, i) =>
        WALKABLE_SURFACES.has(s.k) ? (
          <polygon
            key={`we-${i}`}
            points={flatToPoints(s.r)}
            stroke="var(--map-path-edge)"
            strokeWidth={1}
            opacity={0.9}
            vectorEffect="non-scaling-stroke"
          />
        ) : null,
      )}

      {/* Venue & camping perimeter + key enclosures (Nibiru Arena, Beer Garden, courts) */}
      <polygon
        points={flatToPoints(site.venue)}
        stroke="var(--map-venue-edge)"
        strokeWidth={1.25}
        strokeDasharray="6 4"
        vectorEffect="non-scaling-stroke"
      />
      <polygon
        points={flatToPoints(site.camping)}
        stroke="var(--map-venue-edge)"
        strokeWidth={1.1}
        strokeDasharray="6 4"
        opacity={0.85}
        vectorEffect="non-scaling-stroke"
      />
      {site.pads.map((p) =>
        OUTLINED_PADS.has(p.k) ? (
          <polygon
            key={`pe-${p.id}`}
            points={flatToPoints(p.r)}
            stroke="var(--map-venue-edge)"
            strokeWidth={p.k === 'enclosure' ? 1.5 : 1}
            vectorEffect="non-scaling-stroke"
          />
        ) : null,
      )}

      {/* Building footprints */}
      {site.buildings.map((b) => (
        <polygon
          key={`be-${b.id}`}
          points={flatToPoints(b.r)}
          stroke="var(--map-building-edge)"
          strokeWidth={1.15}
          vectorEffect="non-scaling-stroke"
        />
      ))}

      {/* Stage boundaries & festival audience area */}
      {site.stages.map((s) => (
        <polygon
          key={`se-${s.id}`}
          points={flatToPoints(s.r)}
          stroke="var(--map-stage-edge)"
          strokeWidth={1.6}
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {festival && (
        <>
          <polygon
            points={flatToPoints(fs.audience)}
            stroke="var(--map-stage-edge)"
            strokeWidth={1.25}
            strokeDasharray="5 4"
            opacity={0.9}
            vectorEffect="non-scaling-stroke"
          />
          <polygon
            points={flatToPoints(fs.vip)}
            stroke="var(--map-building-edge)"
            strokeWidth={1.15}
            vectorEffect="non-scaling-stroke"
          />
          <polygon
            points={flatToPoints(fs.mainStage.r)}
            stroke="var(--map-stage-edge)"
            strokeWidth={1.7}
            vectorEffect="non-scaling-stroke"
          />
        </>
      )}
    </g>
  );
});

export default NibiruMap2D;
