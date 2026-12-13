import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { venueInFilter, type MapFilter } from './map-filter';
import { Droplet, Martini, Navigation, RotateCcw, Toilet, Users, UtensilsCrossed, WifiOff, X, type LucideProps } from 'lucide-react';
import type { CrowdFeed, VenueKind, VenueLiveState, VenueNode } from '@/engine/types';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import { SiteBackdrop2D } from '@/components/SiteBackdrop2D';
import { flatToPoints, SITE_SVG_TRANSFORM, type SiteModel } from '@/lib/site-model';
import { useSiteModel } from '@/lib/use-site-model';
import { severityColor, severityGlyph } from '@/components/WaitBadge';
import { MapPlaces2D, pinScaleFor, TIER1_AT } from './MapPlaces2D';
import { CrowdLayer2D } from './CrowdLayer2D';
import { MapQueuePicker } from './MapQueuePicker';
import { useQueueVisibility } from './queue-visibility';
import { ClusterCard, PlaceCard } from './PlaceCard';
import { buildMapPlaces, placeName, type MapPlace } from './place-queues';
import { accessNote, placeRoute, routeDotMetrics, routeLabel, venueRoute } from './map-route';
import { useFanPrefs } from '@/lib/fan-prefs';
import { resolveUserZoneId } from './user-location';
import './map-summary.css';
import { zoneText } from '@/engine/place-label';

/** Camera glide length; «reduce motion» on the phone makes the map jump instead of fly. */
const tweenMs = (ms: number) =>
  typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 1 : ms;

/** Zones whose walks leave through the Arena exit (BAR 13 is the bar at that exit). */
const ARENA_EXIT_ZONES = new Set(['nibiru-arena', 'bar-nord']);

/** Category icon for each tracked venue kind, matching MapPlaces2D pills. */
const VENUE_ICON: Record<Exclude<VenueKind, 'stage'>, React.ComponentType<LucideProps>> = {
  bar: Martini,
  food: UtensilsCrossed,
  water: Droplet,
  toilet: Toilet,
};

/** Constant screen-px dimensions shared with MapPlaces2D wait pills. */
const VENUE_PILL_H = 22;
const VENUE_WAIT_PX = 11;
const VENUE_LABEL_PX = 12;
const VENUE_ICON_PX = 13;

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
  /** The Cozi filter (empty = everything): other kinds dim, other places hide. */
  pinFilter: MapFilter;
  userLocation: UserLocation;
  routeTargetVenueId: string | null;
  /** The fan routed to a small place on the map: the parent drops its venue route so only one path shows. */
  onRoutePlace?: () => void;
  /** The expanded sheet recommends this bar: close any place card and preview the walk to it. */
  previewVenueId?: string | null;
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
/** Screen px the route card (Start drum / route summary) covers above the sheet. */
const ROUTE_CARD_PX = 120;
/** Screen px kept clear around a framed route. */
const ROUTE_MARGIN_PX = 28;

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
  const fits = k <= kFit + 1e-6;
  // Site wider than the screen at this scale: centre the selected Venue across too, not the west edge.
  const tx = focus && w / k < bw ? focus.x - w / k / 2 : FIT.x0 - (spare - towardSea);
  const cy = fits || !focus ? (FIT.y0 + FIT.y1) / 2 : focus.y;
  return { k, tx, ty: cy - (topPx + availH / 2) / k };
}

/** A 1px hard edge under a pin: a copy of its shape, offset down, drawn first. */
export const PIN_SHADOW = { fill: '#000', fillOpacity: 0.35, 'aria-hidden': true } as const;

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

function NibiruMap2DImpl({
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
  previewVenueId = null,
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
  /** The route still being framed; a drag or wheel by the fan hands the camera back. */
  const routeFrameRef = useRef<string | null>(null);
  /** The tapped Venue still being centred above the sheet; a drag or wheel by the fan hands the camera back. */
  const centerRef = useRef<string | null>(null);
  /** Zoom a Cozi-tab focus asked for; the place-centring effect flies there once the card is measured. */
  const placeZoomRef = useRef<number | null>(null);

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

  /** Camera React last rendered; a live gesture or tween moves the drawn map from it by a GPU transform. */
  const shownCamRef = useRef<CamState>(cam);
  /** Container box, read once per gesture / resize instead of on every frame. */
  const rectRef = useRef<{ left: number; top: number }>({ left: 0, top: 0 });
  const applyLiveTransform = useCallback(() => {
    const svg = svgRef.current;
    const from = shownCamRef.current;
    const to = camRef.current;
    if (!svg) return;
    if (from.k <= 0 || (from.k === to.k && from.tx === to.tx && from.ty === to.ty)) {
      svg.style.transform = '';
      svg.style.willChange = '';
      svg.style.overflow = '';
      return;
    }
    const s = to.k / from.k;
    svg.style.transformOrigin = '0 0';
    svg.style.willChange = 'transform';
    // Show what lies past the old viewBox while dragging; the container clips it.
    svg.style.overflow = 'visible';
    svg.style.transform = `translate(${(from.tx - to.tx) * to.k}px, ${(from.ty - to.ty) * to.k}px) scale(${s})`;
  }, []);
  /** Move the map this frame without a React render (pan, pinch, wheel, fly-to tween). */
  const liveCam = useCallback(
    (next: CamState) => {
      const l = limitsRef.current;
      camRef.current = l ? clampCam(next, l) : next;
      applyLiveTransform();
    },
    [applyLiveTransform],
  );
  /** Hand the settled camera to React: labels, pill sizes and level of detail update once. */
  const settleCam = useCallback(() => {
    setCam((c) => (c === camRef.current ? c : camRef.current));
  }, []);
  const commitCam = useCallback(
    (next: CamState) => {
      liveCam(next);
      settleCam();
    },
    [liveCam, settleCam],
  );
  // Rendered: the drawn viewBox now matches `cam`; keep only what a still-running gesture adds.
  useLayoutEffect(() => {
    shownCamRef.current = cam;
    applyLiveTransform();
  }, [cam, applyLiveTransform]);
  const wheelSettleRef = useRef(0);
  useEffect(() => () => window.clearTimeout(wheelSettleRef.current), []);

  // Track the container size
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const head = headProbeRef.current;
    const dock = dockProbeRef.current;
    const read = () => {
      // Hidden on another tab: keep the last size and camera for when the fan comes back.
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      const r = el.getBoundingClientRect();
      rectRef.current = { left: r.left, top: r.top };
      setSize((cur) => (cur.w === el.clientWidth && cur.h === el.clientHeight ? cur : { w: el.clientWidth, h: el.clientHeight }));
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
      const t = Math.min(1, (now - t0) / tweenMs(240));
      const e = 1 - Math.pow(1 - t, 3);
      camRef.current = {
        k: from.k + (fit.k - from.k) * e,
        tx: from.tx + (fit.tx - from.tx) * e,
        ty: from.ty + (fit.ty - from.ty) * e,
      };
      applyLiveTransform();
      if (t < 1) tweenRef.current = requestAnimationFrame(step);
      else settleCam();
    };
    tweenRef.current = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(tweenRef.current);
      settleCam();
    };
  }, [fit, applyLiveTransform, settleCam]);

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
      const target = e.target as Element;
      // Only the map itself pans: cards, the route summary and buttons over it keep their own taps and scrolls.
      if (!svgRef.current?.contains(target) || target.closest('button')) return;
      // A first finger starts a fresh gesture: drop any pointer the OS cancelled without telling us.
      if (e.isPrimary) pointersRef.current.clear();
      // A finger on the map stops any fly-to animation, so the fan keeps control.
      if (userCamRef.current) {
        cancelAnimationFrame(tweenRef.current);
        settleCam();
      }
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointersRef.current.size === 1) movedRef.current = false;
      const r = containerRef.current?.getBoundingClientRect();
      if (r) rectRef.current = { left: r.left, top: r.top };
      captureGestureStart();
    },
    [captureGestureStart, settleCam],
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const prev = pointersRef.current.get(e.pointerId);
      if (!prev) return;
      // A finger wobbles more than a mouse: a touch tap may drift a few pixels and still be a tap.
      const slop = e.pointerType === 'mouse' ? 4 : 10;
      if (Math.hypot(e.clientX - prev.x, e.clientY - prev.y) > slop && !movedRef.current) {
        movedRef.current = true;
        routeFrameRef.current = null;
        centerRef.current = null;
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
      if (!g) return;
      const rect = rectRef.current;
      const pts = [...pointersRef.current.values()];
      const midX = pts.reduce((a, p) => a + p.x, 0) / pts.length;
      const midY = pts.reduce((a, p) => a + p.y, 0) / pts.length;
      const dist = pts.length >= 2 ? Math.max(12, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)) : g.dist;
      const k = g.cam.k * (pts.length >= 2 ? dist / g.dist : 1);
      // keep the SVG point under the gesture start under the fingers
      const sx = g.cam.tx + (g.midX - rect.left) / g.cam.k;
      const sy = g.cam.ty + (g.midY - rect.top) / g.cam.k;
      liveCam({ k, tx: sx - (midX - rect.left) / k, ty: sy - (midY - rect.top) / k });
    },
    [liveCam, takeCamera],
  );

  const endPointer = useCallback(
    (pointerId: number) => {
      if (!pointersRef.current.delete(pointerId)) return;
      if (pointersRef.current.size > 0) captureGestureStart();
      else {
        gestureRef.current = null;
        settleCam();
      }
    },
    [captureGestureStart, settleCam],
  );
  const onPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => endPointer(e.pointerId), [endPointer]);
  // A finger lifted outside the map (before capture) or a cancelled touch still ends the gesture.
  useEffect(() => {
    const onEnd = (e: PointerEvent) => endPointer(e.pointerId);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    return () => {
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    };
  }, [endPointer]);

  const onWheel = useCallback(
    (e: WheelEvent) => {
      e.preventDefault();
      const el = containerRef.current;
      if (!el) return;
      routeFrameRef.current = null;
      centerRef.current = null;
      takeCamera();
      if (!wheelSettleRef.current) {
        const r = el.getBoundingClientRect();
        rectRef.current = { left: r.left, top: r.top };
      }
      const rect = rectRef.current;
      const cur = camRef.current;
      // Trackpad pinch (ctrlKey) sends many small deltas; a wheel notch sends one big one.
      const d = Math.max(-60, Math.min(60, e.deltaY));
      const k = cur.k * Math.exp(-d * (e.ctrlKey ? 0.012 : 0.004));
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const sx = cur.tx + px / cur.k;
      const sy = cur.ty + py / cur.k;
      liveCam({ k, tx: sx - px / k, ty: sy - py / k });
      window.clearTimeout(wheelSettleRef.current);
      wheelSettleRef.current = window.setTimeout(() => {
        wheelSettleRef.current = 0;
        settleCam();
      }, 140);
    },
    [liveCam, settleCam, takeCamera],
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

  /** Animate the camera so SVG point (x, y) sits at screen height midY (default: middle of the visible strip) at zoom k. */
  const flyTo = useCallback(
    (x: number, y: number, k: number, midYPx?: number) => {
      const l = limitsRef.current;
      if (!l) return;
      takeCamera();
      cancelAnimationFrame(tweenRef.current);
      const from = camRef.current;
      const midY = midYPx ?? l.top + (l.h - l.top - l.bottom) / 2;
      const to = clampCam({ k, tx: x - l.w / 2 / k, ty: y - midY / k }, l);
      const t0 = performance.now();
      const step = (now: number) => {
        const t = Math.min(1, (now - t0) / tweenMs(280));
        const e = 1 - Math.pow(1 - t, 3);
        liveCam({ k: from.k + (to.k - from.k) * e, tx: from.tx + (to.tx - from.tx) * e, ty: from.ty + (to.ty - from.ty) * e });
        if (t < 1) tweenRef.current = requestAnimationFrame(step);
        else settleCam();
      };
      tweenRef.current = requestAnimationFrame(step);
    },
    [liveCam, settleCam, takeCamera],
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
      placeZoomRef.current = limitsRef.current.maxK * 0.7;
    }
    onFocusPlaceDone?.();
  }, [focusPlaceId, places, size.w, onFocusPlaceDone]);

  // A tapped place: fly it to the middle of the strip between the top chrome and its card, so the card never covers it.
  useLayoutEffect(() => {
    const k = placeZoomRef.current;
    placeZoomRef.current = null;
    const l = limitsRef.current;
    if (!selectedPlace || !l) return;
    const el = containerRef.current;
    const card = el?.querySelector('.place-card');
    const cardTop = el && card ? card.getBoundingClientRect().top - el.getBoundingClientRect().top : l.h - l.bottom;
    flyTo(selectedPlace.svgX, selectedPlace.svgY, k ?? camRef.current.k, (l.top + cardTop) / 2);
  }, [selectedPlace, flyTo]);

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

  // The expanded recommendation takes the map: the place card closes and its path gives way to the preview.
  useEffect(() => {
    if (!previewVenueId) return;
    setSelectedPlace(null);
    setSelectedCluster(null);
    setRoutePlace(null);
  }, [previewVenueId]);

  // One path at a time: the place the fan routed to last, else the parent's venue route, else the preview.
  const routeVenueId = routeTargetVenueId ?? previewVenueId;
  const routeTarget = routeVenueId ? VENUE_BY_ID[routeVenueId] : null;
  const isPreview = !routeTargetVenueId && Boolean(previewVenueId);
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

  // Arată traseul: frame the whole route between the top chrome and the route card, so the fan sees
  // the full walk and the Start drum button together. Re-frames while the sheet settles, until the fan pans.
  const routeKey = routeMeta?.path
    ? routePlace
      ? `place:${routePlace.id}`
      : `${isPreview ? 'preview' : 'venue'}:${routeVenueId}`
    : null;
  useEffect(() => {
    routeFrameRef.current = routeKey;
  }, [routeKey]);
  useEffect(() => {
    const l = limitsRef.current;
    if (!routeKey || routeFrameRef.current !== routeKey || !routeMeta?.path || !l) return;
    const nums = (routeMeta.path.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
    const xs = [userLocation.svgX, routeMeta.toX];
    const ys = [userLocation.svgY, routeMeta.toY];
    for (let i = 0; i + 1 < nums.length; i += 2) {
      xs.push(nums[i]);
      ys.push(nums[i + 1]);
    }
    const x0 = Math.min(...xs);
    const x1 = Math.max(...xs);
    const y0 = Math.min(...ys);
    const y1 = Math.max(...ys);
    // A preview has no route card over the map; the expanded sheet is already in l.bottom.
    const visH = Math.max(120, l.h - l.top - l.bottom - (isPreview ? 0 : ROUTE_CARD_PX));
    const k = Math.min(
      l.maxK * 0.6,
      Math.max(l.minK, Math.min((l.w - 2 * ROUTE_MARGIN_PX) / Math.max(1, x1 - x0), (visH - 2 * ROUTE_MARGIN_PX) / Math.max(1, y1 - y0))),
    );
    flyTo((x0 + x1) / 2, (y0 + y1) / 2, k, l.top + visH / 2);
  }, [routeKey, routeMeta, isPreview, userLocation.svgX, userLocation.svgY, topPx, bottomPx, size.w, size.h, flyTo]);

  // A tapped Venue, once the fan has moved the map: fly it to the middle of the strip above the sheet,
  // and again while the sheet settles, until the fan pans. Untouched, the auto-fit already keeps it clear.
  useEffect(() => {
    centerRef.current = selectedVenueId;
  }, [selectedVenueId]);
  useEffect(() => {
    const v = selectedVenueId ? VENUE_BY_ID[selectedVenueId] : null;
    if (!v || routeKey || !userCamRef.current || centerRef.current !== selectedVenueId) return;
    flyTo(v.svgX, v.svgY, camRef.current.k);
  }, [selectedVenueId, routeKey, bottomPx, size.w, size.h, flyTo]);

  // While a route is shown, only the destination keeps its wait; places along the way show no times.
  const routeDestId = routeMeta?.path ? (routePlace ? routePlace.id : routeVenueId) : null;
  const isQueueShown = useCallback(
    (id: string) => (routeDestId ? id === routeDestId : queueVis.isShown(id)),
    [routeDestId, queueVis.isShown],
  );
  // The route leaves from the fan's zone approach; draw the step from the dot to it.
  const routeStart = useMemo(() => {
    const m = routeMeta?.path?.match(/^M\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/);
    if (!m) return null;
    const x = Number(m[1]);
    const y = Number(m[2]);
    return Math.hypot(x - userLocation.svgX, y - userLocation.svgY) > 2 ? { x, y } : null;
  }, [routeMeta?.path, userLocation.svgX, userLocation.svgY]);
  // In the Arena (or at its exit bar) the walk starts at the Arena exit: say so at the start.
  const startsAtArenaExit = ARENA_EXIT_ZONES.has(resolveUserZoneId(userLocation.zoneId));

  const isDimmed = useCallback((v: VenueNode) => !venueInFilter(pinFilter, v.kind), [pinFilter]);

  const viewBox =
    cam.k > 0 && size.w > 0
      ? `${cam.tx.toFixed(2)} ${cam.ty.toFixed(2)} ${(size.w / cam.k).toFixed(2)} ${(size.h / cam.k).toFixed(2)}`
      : `0 0 ${VB_W} ${VB_H}`;
  const zoomRel = fit ? cam.k / fit.k : 1;
  const zoomLevel = kSite > 0 ? cam.k / kSite : 1;
  // Venue pins follow the same zoom rule as every other queue (MapPlaces2D): waits from TIER1_AT,
  // except the selected Venue and a route's destination, which always stay on the map.
  const pinsAtZoom = zoomLevel >= TIER1_AT;
  const isPinShown = useCallback(
    (id: string) => pinsAtZoom || id === selectedVenueId || id === routeDestId,
    [pinsAtZoom, selectedVenueId, routeDestId],
  );
  const pinPoints = useMemo(
    () => NIBIRU_VENUES.filter((v) => v.kind !== 'stage' && isPinShown(v.id)).map((v) => ({ x: v.svgX, y: v.svgY })),
    [isPinShown],
  );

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
  // Venue wait pills match MapPlaces2D's constant screen-pixel size (1 / cam.k).
  const pillScale = cam.k > 0 ? 1 / cam.k : 1;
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
        {/* Pins get a 1px hard edge below (a plain offset shape, PIN_SHADOW): no per-pin SVG filter pass while panning. */}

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
          isQueueShown={isQueueShown}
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
              aria-label={t.L(`Grup · ${badge.memberCount} în ${badge.zoneName}`, `Squad · ${badge.memberCount} in ${zoneText(badge.zoneName, 'en')}`)}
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
              <g>
                <rect x={-stackW / 2 - 3} y="-11" width={stackW + 6} height="24" rx="12" {...PIN_SHADOW} />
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
              <title>{t.L(`Grup · ${badge.memberCount} în ${badge.zoneName}`, `Squad · ${badge.memberCount} in ${zoneText(badge.zoneName, 'en')}`)}</title>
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
            {routeStart && (
              <>
                {/* From the dot to where the walk starts: a thin dashed step, not part of the dotted route */}
                <line
                  x1={userLocation.svgX}
                  y1={userLocation.svgY}
                  x2={routeStart.x}
                  y2={routeStart.y}
                  stroke="var(--accent-text)"
                  strokeWidth={routeDots.dotWidth * 0.4}
                  strokeDasharray={`${(3 * pillScale).toFixed(3)} ${(3 * pillScale).toFixed(3)}`}
                  strokeLinecap="round"
                  opacity={0.85}
                />
                <circle
                  cx={routeStart.x}
                  cy={routeStart.y}
                  r={routeDots.endRadius}
                  fill="var(--accent-text)"
                  stroke="var(--bg)"
                  strokeWidth={routeDots.endStrokeWidth}
                />
                {startsAtArenaExit && (
                  <g transform={`translate(${routeStart.x} ${routeStart.y}) scale(${pillScale})`} data-route-start="arena-exit">
                    <rect x={-38} y={9} width={76} height={18} rx={5} fill="var(--accent-text)" stroke="var(--bg)" strokeWidth={1} />
                    <text
                      x={0}
                      y={21.5}
                      textAnchor="middle"
                      fill="var(--bg)"
                      style={{ fontFamily: 'var(--sans)', fontSize: 11, fontWeight: 700 }}
                    >
                      {t.L('Ieșire Arena', 'Arena exit')}
                    </text>
                  </g>
                )}
              </>
            )}
          </g>
        )}

        {/* User location: iOS blue dot with white ring and accuracy halo */}
        <g transform={`translate(${userLocation.svgX} ${userLocation.svgY}) scale(${invScale})`}>
          <circle cx="0" cy="0" r="15" fill="var(--accent)" opacity="0.16" />
          {/* White ring with a dark hairline: reads on white paths (paper) and dark paths (night). */}
          <circle cx="0" cy="1" r="7.5" {...PIN_SHADOW} />
          <circle cx="0" cy="0" r="7.5" fill="var(--paper)" stroke="var(--paper-ink)" strokeWidth="1" />
          <circle cx="0" cy="0" r="5.4" fill="var(--accent)" />
        </g>

        {/* Interactive venue wait pins (all 10 Nibiru venues) */}
        {orderedVenues.map((v) => {
          if (v.kind === 'stage' || !isPinShown(v.id)) return null;
          const st = live[v.id];
          const dim = isDimmed(v);
          const selected = selectedVenueId === v.id;
          if (!isQueueShown(v.id)) {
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
                aria-label={t.L(`${v.name}, timp ascuns`, `${placeName(v.name, t)}, wait hidden`)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectVenue(v.id);
                  }
                }}
              >
                <rect className="qr-hit" x={-14} y={-10} width={28} height={32} fill="transparent" />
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
                  {placeName(v.shortName, t)}
                </text>
              </g>
            );
          }
          const sev = st?.severity ?? 'clear';
          const glyph = severityGlyph(sev);
          const hasVoucher = activeVoucherVenueIds.includes(v.id);
          // no reading (old cache, new venue) is not a green "0 min"
          const waitLabel = !st
            ? '–'
            : sev === 'paused'
              ? t.L('Pauză', 'Paused')
              : sev === 'outage'
                ? 'POS'
                : `${Math.round(st?.effectiveWaitMin ?? 0)} min`;

          const off = !st || sev === 'paused' || sev === 'outage';
          const statusColor = off ? 'var(--muted)' : severityColor(sev);
          const Icon = VENUE_ICON[v.kind];
          const textPx = 9 + 3 + waitLabel.length * VENUE_WAIT_PX * 0.56;
          const pillW = 5 + VENUE_ICON_PX + 4 + textPx + 6;
          const pillH = VENUE_PILL_H;
          const x0 = -pillW / 2;
          const y0 = -pillH / 2;
          const tx = x0 + 5 + VENUE_ICON_PX + 4;
          const pillFill = off
            ? 'color-mix(in srgb, var(--accent) 10%, var(--raised))'
            : 'color-mix(in srgb, var(--accent) 16%, var(--raised))';

          return (
            <g
              key={v.id}
              transform={`translate(${v.svgX} ${v.svgY}) scale(${pillScale})`}
              opacity={dim ? 0.24 : 1}
              style={{ cursor: 'pointer' }}
              onClick={() => handleVenueTap(v.id)}
              role="button"
              tabIndex={0}
              aria-label={`${placeName(v.name, t)}, ${waitLabel}`}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelectVenue(v.id);
                }
              }}
            >
              <rect className="qr-hit" x={x0 - 4} y={y0 - 6} width={pillW + 8} height={pillH + 12} fill="transparent" />

              {/* Selection ring matching MapPlaces2D */}
              {selected && (
                <rect
                  x={x0 - 3}
                  y={y0 - 3}
                  width={pillW + 6}
                  height={pillH + 6}
                  rx={7}
                  fill="none"
                  stroke="var(--ink)"
                  strokeWidth={2}
                />
              )}

              {/* Pill body: same shape/size as MapPlaces2D, tinted & outlined in accent for live-tracked venues */}
              <rect x={x0} y={y0 + 1} width={pillW} height={pillH} rx={5} {...PIN_SHADOW} />
              <rect x={x0} y={y0} width={pillW} height={pillH} rx={5} fill={pillFill} stroke="var(--accent)" strokeWidth={1.5} />

              {/* Category icon */}
              <g transform={`translate(${x0 + 5} ${-VENUE_ICON_PX / 2})`}>
                <Icon width={VENUE_ICON_PX} height={VENUE_ICON_PX} x={0} y={0} color="var(--accent-text)" strokeWidth={2.2} aria-hidden="true" />
              </g>

              {/* Shape glyph + minutes, in the status colour */}
              <text
                x={tx}
                y={3}
                fill={statusColor}
                aria-hidden="true"
                style={{ fontFamily: 'var(--sans)', fontSize: 8, fontWeight: 700 }}
              >
                {glyph}
              </text>
              <text
                x={tx + 12}
                y={4}
                fill={statusColor}
                aria-hidden="true"
                style={{
                  fontFamily: 'var(--sans)',
                  fontSize: VENUE_WAIT_PX,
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
                  cy={y0 + 1}
                  r="4.5"
                  fill="var(--accent)"
                  stroke="var(--raised)"
                  strokeWidth="1.5"
                />
              )}

              {/* Venue name under the pill */}
              <text
                x="0"
                y={pillH / 2 + 13}
                textAnchor="middle"
                fill="var(--ink)"
                aria-hidden="true"
                style={{
                  fontFamily: 'var(--sans)',
                  fontSize: VENUE_LABEL_PX,
                  fontWeight: selected ? 700 : 600,
                  letterSpacing: '-0.01em',
                  paintOrder: 'stroke',
                  stroke: 'var(--map-land)',
                  strokeWidth: 3,
                  strokeLinejoin: 'round',
                }}
              >
                {placeName(v.shortName, t)}
              </text>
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
            // clears the 44px chat button at the top right (12 + 44 + 8 gap + 12)
            maxWidth: 'calc(100% - 76px)',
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
          <WifiOff size={13} strokeWidth={2.4} style={{ flexShrink: 0 }} />
          <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {t.L('Fără conexiune · date de acum', 'Offline · data from')}{' '}
            {offlineAgeSec < 60 ? `${offlineAgeSec} s` : `${Math.floor(offlineAgeSec / 60)} min`}
            {t.L('', ' ago')}
          </span>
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
          aria-label={t.L(`Traseu spre ${routePlace.name}`, `Route to ${placeName(routePlace.name, t)}`)}
          style={{ bottom: `calc(var(--dock-h, 0px) + ${bottomInsetPx + 10}px)` }}
        >
          <Navigation size={18} strokeWidth={2.4} aria-hidden="true" style={{ color: 'var(--accent-text)', flexShrink: 0 }} />
          <div className="ms-summary-main">
            <div className="ms-summary-dest" title={placeName(routePlace.name, t)}>
              {t.L('Spre', 'To')} {placeName(routePlace.name, t)}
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
          {/* No colour legend over the map (#54); the shading is still marked as simulated. */}
          {showCrowd && (
            <span style={{ fontSize: 12, fontWeight: 700, opacity: 0.75 }}>
              · demo
              <span className="sr-only">{t.L(' — date simulate, nu o măsurătoare live', ' — simulated data, not a live measurement')}</span>
            </span>
          )}
        </button>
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

/** Memoised: the app shell re-renders every second; the map redraws only when its own inputs change. */
export const NibiruMap2D = memo(NibiruMap2DImpl);

export default NibiruMap2D;
