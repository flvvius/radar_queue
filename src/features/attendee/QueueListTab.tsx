import React, { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ChevronRight,
  Coffee,
  CreditCard,
  Dices,
  DoorOpen,
  Droplet,
  FerrisWheel,
  LayoutGrid,
  Martini,
  QrCode,
  RefreshCw,
  ShoppingBag,
  Sparkles,
  Toilet,
  UtensilsCrossed,
  WifiOff,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import type { VenueKind, VenueLiveState, VoucherCampaign } from '@/engine/types';
import {
  NIBIRU_VENUES,
  STAGE_SCHEDULE,
  VENUE_BY_ID,
  funderKindOf,
  walkMetersBetween,
} from '@/engine/nibiru-venues';
import {
  DEFAULT_TRIP_PREFS,
  displayMinutes,
  minutesBetweenClocks,
  planVenuesForDeadline,
  resolveDeadlineMinutes,
  sanitizeTripPrefs,
  type TripPlannerPrefs,
  type VenueTripPlan,
} from '@/engine/trip-planner';
import { useRadar } from '@/lib/radar-client';
import { severityColor, severityGlyph, waitTrend } from '@/components/WaitBadge';
import { allocationDiscount, claimableAllocations, displayWait, formatAge } from './fan-format';
import { TripPlanner } from './TripPlanner';
import { resolveUserZoneId, userLocationFor } from './user-location';
import { useFanPrefs, type FanText } from '@/lib/fan-prefs';
import { RowSep, rowSepContainer } from './RowSep';
import { useSiteModel } from '@/lib/use-site-model';
import { buildMapPlaces, estimatePlaceWait, placeName, type PlaceEstimate } from './place-queues';
import { placeRoute, placeRouteCached } from './map-route';
import { flashTitle } from './flash-text';
import { QUEUE_GROUPS, buildQueueCatalog, type QueueGroupKey } from './queue-catalog';
import { useLiveActivations } from './use-live-activations';
import './queue-list.css';

const TRIP_PREFS_KEY = 'qr_trip_planner_prefs_v1';

function readTripPrefs(): TripPlannerPrefs {
  try {
    const raw = localStorage.getItem(TRIP_PREFS_KEY);
    if (!raw) return { ...DEFAULT_TRIP_PREFS };
    return sanitizeTripPrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_TRIP_PREFS };
  }
}

function writeTripPrefs(prefs: TripPlannerPrefs): void {
  try {
    localStorage.setItem(TRIP_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage failures (private mode / quota)
  }
}

function tripRowBadge(plan: VenueTripPlan | undefined, t: FanText): { rec: VenueTripPlan['recommendation']; text: string } | null {
  if (!plan || !plan.available) return null;
  const back = displayMinutes(plan.recommendedOption.backMin);
  if (plan.recommendation === 'stay') {
    return { rec: 'stay', text: t.L(`● stai 1 piesă · ${back} min dus-întors`, `● stay 1 song · ${back} min round trip`) };
  }
  if (plan.recommendation === 'leave_now') {
    return { rec: 'leave_now', text: t.L(`▲ pleacă acum · ${back} min dus-întors`, `▲ leave now · ${back} min round trip`) };
  }
  return { rec: 'skip', text: t.L('✕ nu încapi la set', '✕ no time before the set') };
}

/** A stage's map name in the fan's language («Nibiru Arena»). */
const stageName = (stageId: string, t: FanText) => placeName(VENUE_BY_ID[stageId]?.shortName ?? stageId, t);

/** One status word for a queue that isn't serving: closed, paused or broken. */
function offLabel(st: VenueLiveState, t: FanText): string {
  if (st.opStatus === 'closed') return t.L('Închis', 'Closed');
  return st.severity === 'outage' ? t.L('Defect', 'Down') : t.L('Pauză', 'Paused');
}

export interface QueueListTabProps {
  /** Rendered first inside the scroll area (offline status, flash card, alerts) so it never sits under the tab. */
  top?: ReactNode;
  live: Record<string, VenueLiveState>;
  activeCampaign: VoucherCampaign | null;
  category: 'all' | VenueKind;
  onCategoryChange: (cat: 'all' | VenueKind) => void;
  userZoneId: string | null;
  /** Moves the fan's location (map dot, distances) when they say where they are. */
  onSetUserZone?: (zoneId: string) => void;
  isOnline: boolean;
  offlineAgeSec: number;
  pendingOutboxCount: number;
  onSelectVenueOnMap: (venueId: string) => void;
  /** Planner departure: open the walking route preview (with Start drum) from the planner's start zone. */
  onRouteOnMap?: (venueId: string, fromZoneId?: string) => void;
  /** Absent when the server offers no signed demo poster. */
  onOpenDemoQrCheckin?: () => void;
  onFlushOutbox?: () => void | Promise<unknown>;
  /** Festival night: the map also lists the temporary festival bars, gates and top-ups. */
  festival?: boolean;
  /** Tap on a map-only vendor: open the map on that exact place. */
  onSelectPlaceOnMap?: (placeId: string) => void;
  /** Filter and open sections to restore when the fan comes back (e.g. from a QR check-in). */
  view?: CoziView;
  onViewChange?: (view: CoziView) => void;
}

/** What the Cozi screen remembers across a trip to another screen. */
export interface CoziView {
  /** Selected Cozi filters; empty means Toate. */
  filters: string[];
  showTrip: boolean;
  showAllPlaces: boolean;
}

/** Cozi filter: the venue kinds the planner knows, plus every other map category and live activations. */
type CoziFilter = 'all' | 'activation' | QueueGroupKey;

const VENUE_KINDS: ReadonlySet<string> = new Set<VenueKind>(['bar', 'food', 'water', 'toilet']);
const isVenueKind = (f: CoziFilter): f is Exclude<VenueKind, 'stage'> => VENUE_KINDS.has(f);

const ICONS: Record<CoziFilter, LucideIcon> = {
  all: LayoutGrid,
  activation: Zap,
  bar: Martini,
  food: UtensilsCrossed,
  water: Droplet,
  toilet: Toilet,
  coffee: Coffee,
  ride: FerrisWheel,
  activity: Dices,
  shop: ShoppingBag,
  beauty: Sparkles,
  topup: CreditCard,
  gate: DoorOpen,
};

/** The single planner/map category a filter set stands for: one venue kind alone, otherwise all. */
const categoryOf = (fs: readonly CoziFilter[]): 'all' | Exclude<VenueKind, 'stage'> =>
  fs.length === 1 && isVenueKind(fs[0]) ? fs[0] : 'all';

const groupOf = (key: QueueGroupKey) => QUEUE_GROUPS.find((g) => g.key === key)!;
const CHIP = (id: CoziFilter, label: string, en: string) => ({ id, label, en, Icon: ICONS[id] });
/** First row, always in view: Toate, Activări, then the everyday four. */
const PRIMARY_CHIPS = [
  CHIP('all', 'Toate', 'All'),
  CHIP('activation', 'Activări', 'Activations'),
  ...(['bar', 'food', 'water', 'toilet'] as const).map((k) => CHIP(k, groupOf(k).label, groupOf(k).en)),
];
/** The rest of the map's categories, same order as the map picker. */
const MORE_CHIPS = QUEUE_GROUPS.filter((g) => !isVenueKind(g.key)).map((g) => CHIP(g.key, g.label, g.en));

/** Long lists start short; one tap shows the whole category. */
const PLACE_PREVIEW = 12;

export function QueueListTab({
  live,
  activeCampaign,
  category,
  onCategoryChange,
  userZoneId,
  onSetUserZone,
  isOnline,
  offlineAgeSec,
  pendingOutboxCount,
  onSelectVenueOnMap,
  onRouteOnMap,
  onOpenDemoQrCheckin,
  onFlushOutbox,
  top,
  festival = false,
  onSelectPlaceOnMap,
  view,
  onViewChange,
}: QueueListTabProps) {
  const t = useFanPrefs();
  const [tripPrefs, setTripPrefs] = useState<TripPlannerPrefs>(() => readTripPrefs());
  const [showTrip, setShowTrip] = useState(() => view?.showTrip ?? false);
  const simClockLabel = useRadar().state?.simClockLabel ?? null;

  // Any number of filters at once; none selected means Toate. The planner and the map's pin filter
  // keep one `category`: the venue kind when exactly that one is picked, otherwise all.
  const [filters, setFilters] = useState<CoziFilter[]>(() => {
    const saved = view?.filters?.filter(
      (f): f is CoziFilter => f !== 'all' && Object.prototype.hasOwnProperty.call(ICONS, f),
    );
    // Restore the saved set unless the category moved meanwhile (e.g. the map's pin filter).
    if (saved && categoryOf(saved) === (category === 'stage' ? 'all' : category)) return saved;
    return category === 'all' || category === 'stage' ? [] : [category];
  });
  const isAll = filters.length === 0;
  const has = (f: CoziFilter) => (f === 'all' ? isAll : filters.includes(f));
  const onlyActivations = filters.length === 1 && filters[0] === 'activation';
  const applyFilters = (next: CoziFilter[]) => {
    setShowAllPlaces(false);
    setFilters(next);
    const cat = categoryOf(next);
    if (cat !== category) onCategoryChange(cat);
  };
  const pickFilter = (f: CoziFilter) => {
    if (f === 'all') applyFilters([]);
    else applyFilters(filters.includes(f) ? filters.filter((x) => x !== f) : [...filters, f]);
  };
  const plannerCategoryChange = useCallback(
    (cat: 'all' | VenueKind) => {
      setFilters(cat === 'all' || cat === 'stage' ? [] : [cat]);
      onCategoryChange(cat);
    },
    [onCategoryChange],
  );
  const [showAllPlaces, setShowAllPlaces] = useState(() => view?.showAllPlaces ?? false);
  useEffect(() => {
    onViewChange?.({ filters, showTrip, showAllPlaces });
  }, [filters, showTrip, showAllPlaces, onViewChange]);
  const site = useSiteModel();
  const catalog = useMemo(() => buildQueueCatalog(site ? buildMapPlaces(site, festival) : []), [site, festival]);
  const activations = useLiveActivations(isOnline);

  const updateTripPrefs = useCallback((patch: Partial<TripPlannerPrefs>) => {
    // "Unde ești acum?" moves the fan on the map too: one location for every surface.
    if (patch.fromZoneId !== undefined) {
      if (VENUE_BY_ID[patch.fromZoneId]) onSetUserZone?.(patch.fromZoneId);
      patch = { ...patch, fromZoneId: 'auto' };
    }
    setTripPrefs((prev) => {
      const next = sanitizeTripPrefs({ ...prev, ...patch });
      writeTripPrefs(next);
      return next;
    });
  }, [onSetUserZone]);

  // Same zone the map's blue dot uses, so planner, list and map never disagree.
  const resolvedFromZoneId = resolveUserZoneId(userZoneId);
  const fromId = resolvedFromZoneId;
  const plannerPrefs = useMemo<TripPlannerPrefs>(
    () => ({ ...tripPrefs, fromZoneId: userZoneId && VENUE_BY_ID[userZoneId] ? userZoneId : 'auto' }),
    [tripPrefs, userZoneId],
  );

  const nextSetInMin = useMemo(
    () => resolveDeadlineMinutes(tripPrefs, simClockLabel),
    [tripPrefs, simClockLabel],
  );

  // The planner follows `category` only; the list follows the Cozi filter.
  const plannerVenues = useMemo(() => {
    return NIBIRU_VENUES.filter((v) => v.kind !== 'stage').filter(
      (v) => category === 'all' || v.kind === category,
    );
  }, [category]);
  const serviceVenues = useMemo(() => {
    return NIBIRU_VENUES.filter((v) => v.kind !== 'stage').filter(
      (v) => filters.length === 0 || filters.includes(v.kind as CoziFilter),
    );
  }, [filters]);

  const allVenueTrips = useMemo(
    () =>
      planVenuesForDeadline({
        venues: NIBIRU_VENUES,
        live,
        fromZoneId: resolvedFromZoneId,
        nextStageId: tripPrefs.nextStageId,
        nextSetInMin,
        safetyBufferMin: tripPrefs.safetyBufferMin,
        songDurationMin: tripPrefs.songDurationMin,
        songDurationAssumed: true,
        activeCampaign,
      }),
    [
      live,
      resolvedFromZoneId,
      tripPrefs.nextStageId,
      nextSetInMin,
      tripPrefs.safetyBufferMin,
      tripPrefs.songDurationMin,
      activeCampaign,
    ],
  );

  const categoryTripPlans = useMemo(() => {
    const allowedIds = new Set(plannerVenues.map((v) => v.id));
    return allVenueTrips.plans.filter((p) => allowedIds.has(p.venue.id));
  }, [allVenueTrips.plans, plannerVenues]);

  const bestCategoryFeasible = useMemo(
    () => categoryTripPlans.find((p) => p.recommendation !== 'skip') ?? null,
    [categoryTripPlans],
  );

  const { shortest, avoidNext15 } = useMemo(() => {
    const claimable = claimableAllocations(activeCampaign, live);
    const withData = serviceVenues.map((v) => {
      const st = live[v.id];
      const wait = displayWait(st);
      const forecast15 = st?.waitForecastT15NoAction ?? wait;
      const walkM = walkMetersBetween(fromId, v.id);
      const alloc = claimable.find((a) => a.venueId === v.id);
      return { v, st, wait, forecast15, walkM, alloc };
    });

    const avoid = withData
      .filter(
        (x) =>
          x.st &&
          (x.st.severity === 'jam' ||
            x.st.severity === 'paused' ||
            x.st.severity === 'outage' ||
            x.forecast15 >= 14 ||
            x.wait >= 12),
      )
      .sort((a, b) => b.wait - a.wait);

    const avoidIds = new Set(avoid.map((x) => x.v.id));
    // No reading yet sorts last: a missing wait is not a zero wait.
    const short = withData
      .filter((x) => !avoidIds.has(x.v.id))
      .sort((a, b) => Number(!a.st) - Number(!b.st) || a.wait - b.wait || a.walkM - b.walkM);

    return { shortest: short, avoidNext15: avoid };
  }, [serviceVenues, live, fromId, activeCampaign]);

  const age = formatAge(offlineAgeSec);
  const freshnessText = !isOnline
    ? t.L(`Fără conexiune · date de acum ${age}`, `Offline · data from ${age} ago`)
    : t.L(`Live · actualizat acum ${age}`, `Live · updated ${age} ago`);
  // Fresh live data needs no label; offline, stale or unsent state earns a line (the offline banner lives in Settings).
  const showFreshness = !isOnline || offlineAgeSec > 60 || pendingOutboxCount > 0;

  // the next set that has not ended yet (the first entry is 23:00, already past later in the night)
  const nextStageEnd = simClockLabel
    ? STAGE_SCHEDULE.find((s) => (minutesBetweenClocks(simClockLabel, s.endClock) ?? 0) > 0) ?? null
    : STAGE_SCHEDULE[0];

  const best = shortest[0]?.st ? shortest[0] : undefined;
  const rest = best ? shortest.slice(1) : shortest;

  // The outbox button stays pressed while a send runs, so a slow network never queues a second flush.
  const [flushing, setFlushing] = useState(false);
  const flushOutbox = useCallback(() => {
    if (!onFlushOutbox || flushing) return;
    const p = onFlushOutbox();
    if (!p) return;
    setFlushing(true);
    void Promise.resolve(p)
      .catch(() => {})
      .finally(() => setFlushing(false));
  }, [onFlushOutbox, flushing]);

  // Same origin and walking route as the map and the place card, so all three show the same metres.
  const placeFrom = useMemo(() => userLocationFor(userZoneId), [userZoneId]);
  // Routes not computed yet are measured in short slices after the tab paints, never inside a render:
  // the first search over the whole site and ~150 path straightenings would freeze the tab.
  const [placeWalkTick, setPlaceWalkTick] = useState(0);
  useEffect(() => {
    if (onlyActivations) return;
    const todo = catalog.flatMap((g) => g.entries).flatMap((e) => (e.source === 'place' && !placeRouteCached(e.place, placeFrom, site) ? [e.place] : []));
    if (!todo.length) return;
    let i = 0;
    let timer = 0;
    const slice = () => {
      const end = performance.now() + 8;
      while (i < todo.length && performance.now() < end) placeRoute(todo[i++], placeFrom, site);
      if (i < todo.length) timer = window.setTimeout(slice, 0);
      else setPlaceWalkTick((n) => n + 1);
    };
    timer = window.setTimeout(slice, 0);
    return () => window.clearTimeout(timer);
  }, [catalog, onlyActivations, placeFrom, site]);

  // Map-only vendors of the selected category: estimated from the nearest measured queues.
  const placeRows = useMemo(() => {
    if (onlyActivations) return [];
    void placeWalkTick;
    const rows: Array<{ id: string; name: string; meta: string; est: PlaceEstimate | null; walkM: number | null }> = [];
    for (const g of catalog) {
      if (filters.length > 0 && !filters.includes(g.key)) continue;
      for (const e of g.entries) {
        if (e.source !== 'place') continue;
        const walkM = placeRouteCached(e.place, placeFrom, site)?.meters ?? null;
        rows.push({ id: e.id, name: e.name, meta: t.L(e.meta, e.metaEn), est: estimatePlaceWait(e.place, live), walkM });
      }
    }
    return rows.sort(
      (a, b) =>
        Number(!a.est) - Number(!b.est) ||
        (a.est?.waitMin ?? 0) - (b.est?.waitMin ?? 0) ||
        (a.walkM ?? 1e9) - (b.walkM ?? 1e9),
    );
  }, [catalog, filters, onlyActivations, live, placeFrom, site, t, placeWalkTick]);
  const shownPlaces = showAllPlaces ? placeRows : placeRows.slice(0, PLACE_PREVIEW);
  const filterChips = [...PRIMARY_CHIPS, ...MORE_CHIPS].filter((c) => c.id !== 'activation' && filters.includes(c.id));
  const filterLabel = filterChips.map((c) => t.L(c.label, c.en)).join(', ');
  const manyFilters = filterChips.length > 1;
  const showActivations = has('activation') || (isAll && activations.items.length > 0);

  // The flash card in `top` holds the Rezervă button: a tap on its row jumps there. Activations the card
  // doesn't show (too far from the fan) still open their spot on the map.
  const topRef = useRef<HTMLDivElement>(null);
  const openActivation = (spotVenueId: string, id: string) => {
    const card = topRef.current?.querySelector<HTMLElement>(`section.fac[data-flash-id="${CSS.escape(id)}"]`);
    if (!card) return onSelectVenueOnMap(spotVenueId);
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    card.style.scrollMarginTop = 'calc(var(--head-h) + 16px)'; // clear of the fixed header
    card.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    const target = card.querySelector<HTMLElement>('button:not([disabled])') ?? card;
    if (target === card) card.tabIndex = -1;
    target.focus({ preventScroll: true });
  };

  const voucherLine = (alloc: (typeof shortest)[number]['alloc']) =>
    alloc
      ? `−${allocationDiscount(alloc, activeCampaign)?.pct ?? alloc.discountPct}% ${t.L('cu voucher', 'with voucher')} ${funderKindOf(alloc.sponsorName) === 'organizer' ? t.L('de la festival', 'from the festival') : alloc.sponsorName}`
      : null;

  return (
    <div
      className="no-scrollbar qa-scroll"
      style={{
        position: 'absolute',
        inset: 0,
        overflowY: 'auto',
        background: 'var(--bg)',
        padding: 'calc(var(--head-h) + 16px) 16px calc(var(--dock-h) + 24px)',
        WebkitOverflowScrolling: 'touch',
      }}
    >
      {top ? <div ref={topRef} style={{ marginBottom: 12 }}>{top}</div> : null}
      {/* Title + scan action */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <h1 className="text-title" style={{ margin: 0, color: 'var(--ink)' }}>
          {t.L('Cozi acum', 'Queues now')}
        </h1>
        {onOpenDemoQrCheckin && (
          <button
            type="button"
            onClick={onOpenDemoQrCheckin}
            className="qr-btn qr-btn-quiet"
            style={{ height: 44, minHeight: 44, padding: '0 14px 0 12px', fontSize: 14, flexShrink: 0 }}
          >
            <QrCode size={17} strokeWidth={2.2} aria-hidden="true" />
            {t.L('Scanează QR', 'Scan QR')}
          </button>
        )}
      </div>

      {/* Honest freshness line + offline outbox */}
      {showFreshness && (
      <div
        className="num"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          minHeight: 28,
          marginTop: 6,
          fontSize: 14,
          fontWeight: 500,
          color: isOnline ? 'var(--muted)' : 'var(--build)',
        }}
      >
        {!isOnline ? (
          <WifiOff size={14} strokeWidth={2.2} style={{ flexShrink: 0 }} aria-hidden="true" />
        ) : (
          <span className="live-dot" aria-hidden="true" style={{ width: 7, height: 7 }} />
        )}
        <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
          {freshnessText}
        </span>
        {pendingOutboxCount > 0 && (
          <button
            type="button"
            onClick={flushOutbox}
            disabled={flushing}
            aria-busy={flushing || undefined}
            className="chip qr-btn num"
            title={t.L('Acțiuni salvate pe telefon, se trimit când revine conexiunea', 'Actions saved on this phone, sent when you are back online')}
            style={{
              height: 44,
              minHeight: 44,
              padding: '0 12px',
              fontSize: 13,
              flexShrink: 0,
              background: 'var(--build-bg)',
              color: 'var(--build)',
            }}
          >
            <RefreshCw size={13} strokeWidth={2.4} aria-hidden="true" />
            {pendingOutboxCount} {t.L('în coadă', 'queued')}
          </button>
        )}
      </div>
      )}

      {/* Category filter: the six everyday ones in a grid, the rest of the map in one scrolling row */}
      <div role="group" aria-label={t.L('Filtrează după categorie', 'Filter by category')} style={{ marginTop: 14 }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
          {PRIMARY_CHIPS.map((c) => (
            <FilterChip key={c.id} chip={c} active={has(c.id)} onPick={pickFilter} tile />
          ))}
        </div>
        <div
          className="no-scrollbar"
          style={{ display: 'flex', gap: 8, margin: '8px -16px 0', padding: '0 16px', overflowX: 'auto' }}
        >
          {MORE_CHIPS.map((c) => (
            <FilterChip key={c.id} chip={c} active={has(c.id)} onPick={pickFilter} />
          ))}
        </div>
      </div>

      {/* Hero: the fastest option right now, Transit-style (the number is the answer). */}
      {best ? (
        <button
          type="button"
          onClick={() => onSelectVenueOnMap(best.v.id)}
          className="card"
          style={{
            display: 'block',
            width: '100%',
            marginTop: 20,
            padding: '16px 16px 14px',
            border: 0,
            textAlign: 'left',
            color: 'inherit',
            font: 'inherit',
            cursor: 'pointer',
          }}
        >
          <div className="kicker">{t.L('Cel mai rapid acum', 'Fastest now')}</div>
          <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12, marginTop: 6 }}>
            <div style={{ minWidth: 0, paddingBottom: 4 }}>
              <div style={{ fontSize: 22, fontWeight: 700, letterSpacing: '-0.02em', lineHeight: 1.15, color: 'var(--ink)' }}>
                {placeName(best.v.name, t)}
              </div>
              <div className="num" style={{ marginTop: 4, fontSize: 15, color: 'var(--body)' }}>
                {best.walkM > 0
                  ? `${t.dist(best.walkM)} · ${Math.max(1, Math.round(best.walkM / 75))} min ${t.L('pe jos', 'walk')}`
                  : userZoneId
                    ? t.L('ești aici', 'you are here')
                    : t.L('nu știm încă unde ești', 'we don’t know where you are yet')}
              </div>
            </div>
            <BigWait st={best.st} />
          </div>
          {(voucherLine(best.alloc) || best.v.kind === 'water') && (
            <div
              className="num"
              style={{
                marginTop: 14,
                paddingTop: 12,
                boxShadow: 'inset 0 1px 0 var(--rule)',
                fontSize: 14,
                fontWeight: 600,
                color: best.alloc ? 'var(--accent-text)' : 'var(--body)',
              }}
            >
              {voucherLine(best.alloc) ?? t.L('Gratuit · oferit de Lidl', 'Free · offered by Lidl')}
            </div>
          )}
        </button>
      ) : onlyActivations ? null : serviceVenues.length > 0 ? (
        <div className="card" style={{ marginTop: 20, padding: 16, fontSize: 15, color: 'var(--body)' }}>
          {avoidNext15.length > 0
            ? isAll
              ? t.L('Toate cozile sunt mari acum. Le vezi mai jos, la „De evitat”.', 'Every queue is long right now. See them below, under “Avoid”.')
              : t.L(`Toate cozile din ${filterLabel} sunt mari acum. Le vezi mai jos, la „De evitat”.`, `Every queue under ${filterLabel} is long right now. See them below, under “Avoid”.`)
            : isAll
              ? t.L('Nicio coadă măsurată acum.', 'No measured queue right now.')
              : t.L(`Nicio coadă măsurată acum în ${filterLabel}.`, `No measured queue under ${filterLabel} right now.`)}
        </div>
      ) : (
        <p style={{ margin: '20px 2px 0', fontSize: 15, lineHeight: 1.45, color: 'var(--body)' }}>
          {placeRows.length
            ? t.L(
                `${filterLabel} ${manyFilters ? 'nu au' : 'nu are'} senzori: timpii de mai jos sunt estimați după cozile măsurate din jur.`,
                `${filterLabel} ${manyFilters ? 'have' : 'has'} no sensors: the times below are estimated from measured queues nearby.`,
              )
            : t.L(`Nimic în ${filterLabel} pe harta de acum.`, `Nothing in ${filterLabel} on the map right now.`)}
        </p>
      )}

      {/* Activări: time-limited, limited slots (unlike the permanent Activități) */}
      {showActivations && (
        <Section title={t.L('Activări live', 'Live activations')} trailing={<span>{t.L('doar câteva minute', 'a few minutes only')}</span>}>
          {activations.items.length === 0 ? (
            <div style={{ padding: '14px 16px', fontSize: 15, lineHeight: 1.45, color: 'var(--body)' }}>
              {t.L(
                'Nicio activare live acum. Apar aici pentru câteva minute, cu locuri limitate, lângă cozile mari.',
                'No live activation right now. They show here for a few minutes, with limited spots, near long queues.',
              )}
              {!isOnline && t.L(' Fără conexiune: lista se actualizează când revine.', ' Offline: the list updates when you are back online.')}
            </div>
          ) : (
            activations.items.map((a) => {
              const minLeft = Math.max(1, Math.ceil((a.endsAtMs - activations.nowMs) / 60_000));
              return (
                <button
                  key={a.id}
                  type="button"
                  className="qa-row"
                  onClick={() => openActivation(a.spotVenueId, a.id)}
                  style={{
                    width: '100%',
                    minHeight: 72,
                    textAlign: 'left',
                    background: 'transparent',
                    border: 0,
                    padding: '10px 14px 10px 10px',
                    display: 'grid',
                    gridTemplateColumns: '60px minmax(0, 1fr)',
                    alignItems: 'center',
                    columnGap: 14,
                    cursor: 'pointer',
                    color: 'inherit',
                    font: 'inherit',
                  }}
                >
                  <span
                    className="num"
                    style={{
                      width: 60,
                      height: 52,
                      borderRadius: 'var(--r-sm)',
                      background: 'color-mix(in srgb, var(--accent) 12%, var(--raised))',
                      color: 'var(--accent-text)',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 2,
                    }}
                  >
                    <span className="figure" style={{ fontSize: 22, lineHeight: 1 }}>{minLeft}</span>
                    <span style={{ fontSize: 12, fontWeight: 700, lineHeight: 1 }}>{t.L('min rămase', 'min left')}</span>
                  </span>
                  <span style={{ minWidth: 0 }}>
                    <span style={{ display: 'block', fontSize: 17, fontWeight: 650, color: 'var(--ink)' }}>{flashTitle(a.titleRo, t)}</span>
                    <span className="num" style={{ display: 'block', marginTop: 3, fontSize: 14, color: 'var(--body)', lineHeight: 1.35 }}>
                      {/* The title already names the spot («Degustare · BAR 13»). */}
                      {a.slotsLeft > 0 ? t.count(a.slotsLeft, ['loc', 'locuri'], ['spot', 'spots']) : t.L('fără locuri', 'full')} · {a.sponsorName}
                    </span>
                  </span>
                </button>
              );
            })
          )}
        </Section>
      )}

      {/* One More Song + Don't Miss the Show trip planner: one row until the fan opens it */}
      <div style={{ marginTop: 12 }}>
      <button
        type="button"
        className="qr-btn"
        aria-expanded={showTrip}
        onClick={() => setShowTrip((v) => !v)}
        style={{
          width: '100%',
          background: 'var(--raised)',
          borderRadius: 'var(--r-md)',
          minHeight: 48,
          padding: '0 12px 0 16px',
          justifyContent: 'space-between',
          gap: 12,
          color: 'var(--ink)',
          fontSize: 15,
          fontWeight: 600,
        }}
      >
        <span>{t.L('Nu rata setul · planifică o pauză', 'Don’t miss the set · plan a break')}</span>
        <ChevronRight
          size={17}
          strokeWidth={2.4}
          aria-hidden="true"
          style={{ color: 'var(--muted)', transform: showTrip ? 'rotate(90deg)' : undefined, transition: 'transform 160ms ease' }}
        />
      </button>
      {showTrip && (
      <div style={{ marginTop: 8 }}>
      <TripPlanner
        prefs={plannerPrefs}
        onUpdatePrefs={updateTripPrefs}
        userZoneId={userZoneId}
        resolvedFromZoneId={resolvedFromZoneId}
        nextSetInMin={nextSetInMin}
        simClockLabel={simClockLabel}
        categoryPlans={categoryTripPlans}
        bestFeasible={bestCategoryFeasible}
        onSelectVenueOnMap={onSelectVenueOnMap}
        onPreviewRoute={onRouteOnMap}
        category={category}
        onCategoryChange={plannerCategoryChange}
      />
      </div>
      )}
      </div>


      {/* Board: every other open point, shortest first */}
      {rest.length > 0 && (
        <Section title={t.L('Alte cozi', 'Other queues')} trailing={<span className="num">{t.count(rest.length, ['punct', 'puncte'], ['place', 'places'])}</span>}>
          {rest.map(({ v, st, walkM, alloc }) => {
            // Trip tags only while the planner is open; the plain list stays name, distance, wait.
            const badge = showTrip ? tripRowBadge(allVenueTrips.byVenueId[v.id], t) : null;
            return (
            <QueueRow
              key={v.id}
              name={placeName(v.name, t)}
              st={st}
              onClick={() => onSelectVenueOnMap(v.id)}
              meta={
                <>
                  <span className="num">{t.dist(walkM)}</span>
                  {badge && (
                    <span className="tp-row-tag num" data-rec={badge.rec}>
                      <RowSep />
                      {badge.text}
                    </span>
                  )}
                  {alloc ? (
                    <span className="num" style={{ color: 'var(--accent-text)', fontWeight: 600 }}>
                      <RowSep />
                      {voucherLine(alloc)}
                    </span>
                  ) : v.kind === 'water' ? (
                    <span>
                      <RowSep />
                      {t.L('gratuit', 'free')}
                    </span>
                  ) : null}
                </>
              }
            />
            );
          })}
        </Section>
      )}

      {/* Avoid in the next 15 min */}
      {avoidNext15.length > 0 && (
        <Section
          title={t.L('De evitat în următoarele 15 min', 'Avoid in the next 15 min')}
          trailing={nextStageEnd ? <span className="num">{t.L('final set', 'set ends')} {nextStageEnd.endClock}</span> : undefined}
        >
          {avoidNext15.map(({ v, st, walkM }) => {
            // Trip tags only while the planner is open; the plain list stays name, distance, wait.
            const badge = showTrip ? tripRowBadge(allVenueTrips.byVenueId[v.id], t) : null;
            return (
            <QueueRow
              key={v.id}
              name={placeName(v.name, t)}
              st={st}
              onClick={() => onSelectVenueOnMap(v.id)}
              meta={
                <>
                <span className="num">
                  {/* The block already says Închis / Pauză / Defect: here only the distance and, if known, why. */}
                  {st?.opStatus === 'paused_ice'
                    ? `${t.dist(walkM)} · ${t.L('reîncarcă gheața', 'ice restock')}`
                    : st?.opStatus === 'paused_pos'
                      ? `${t.dist(walkM)} · ${t.L('casa repornește', 'till restarting')}`
                      : st?.severity === 'paused' || st?.severity === 'outage' || st?.opStatus === 'closed'
                        ? t.dist(walkM)
                        : v.id === 'bar-nord' && nextStageEnd
                          ? t.L(
                              `${t.dist(walkM)} · val de la ${stageName(nextStageEnd.stageId, t)} la ${nextStageEnd.endClock}`,
                              `${t.dist(walkM)} · rush from ${stageName(nextStageEnd.stageId, t)} at ${nextStageEnd.endClock}`,
                            )
                          : `${t.dist(walkM)} · ${t.L('în 15 min', 'in 15 min')} ≈ ${Math.round(st?.waitForecastT15NoAction ?? 0)} min`}
                </span>
                {badge && (
                  <span className="tp-row-tag num" data-rec={badge.rec}>
                    <RowSep />
                    {badge.text}
                  </span>
                )}
                </>
              }
            />
            );
          })}
        </Section>
      )}
      {/* Map-only vendors: no sensor, so an estimate (~) or an honest "fără date" */}
      {placeRows.length > 0 && (
        <Section
          title={isAll ? t.L('Alte cozi · estimate', 'Other queues · estimated') : t.L('Estimate · fără senzor', 'Estimated · no sensor')}
          trailing={<span className="num">{t.count(placeRows.length, ['punct', 'puncte'], ['place', 'places'])}</span>}
        >
          {shownPlaces.map((r) => (
            <PlaceRow
              key={r.id}
              name={placeName(r.name, t)}
              est={r.est}
              meta={r.walkM === null ? r.meta : `${t.dist(r.walkM)} · ${r.meta}`}
              onClick={() => onSelectPlaceOnMap?.(r.id)}
            />
          ))}
          {placeRows.length > shownPlaces.length && (
            <button
              type="button"
              className="qa-row qr-btn"
              onClick={() => setShowAllPlaces(true)}
              style={{ width: '100%', minHeight: 48, background: 'transparent', color: 'var(--ink)', fontSize: 15, fontWeight: 600 }}
            >
              {t.L('Arată toate', 'Show all')} ({placeRows.length})
            </button>
          )}
        </Section>
      )}
    </div>
  );
}

/** Plain heading above a grouped list. No card-in-card. */
function Section({
  title,
  trailing,
  children,
}: {
  title: string;
  trailing?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section style={{ marginTop: 28 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'baseline',
          justifyContent: 'space-between',
          gap: 12,
          padding: '0 2px 8px',
        }}
      >
        <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700, letterSpacing: '-0.015em', color: 'var(--ink)' }}>
          {title}
        </h2>
        <span style={{ fontSize: 14, fontWeight: 500, color: 'var(--muted)', flexShrink: 0 }}>{trailing}</span>
      </div>
      <div className="group">{children}</div>
    </section>
  );
}

/** The hero number: status colour, big tabular figures, glyph and trend for colour-blind reading. */
function BigWait({ st }: { st: VenueLiveState | undefined }) {
  const t = useFanPrefs();
  if (!st) return null;
  const sev = st.severity;
  const off = sev === 'paused' || sev === 'outage';
  const color = severityColor(sev);
  return (
    <div style={{ textAlign: 'right', flexShrink: 0 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'flex-end', gap: 4, color }}>
        <span className="figure" style={{ fontSize: off ? 30 : 64 }}>
          {off ? offLabel(st, t) : displayWait(st)}
        </span>
        {!off && <span style={{ fontSize: 17, fontWeight: 700 }}>min</span>}
      </div>
      {(st.isOfflineEstimate || !off) && (
        <div style={{ marginTop: 6, fontSize: 14, fontWeight: 600, color }}>
          <span aria-hidden="true" style={{ fontSize: 11, marginRight: 5 }}>
            {severityGlyph(sev)}
          </span>
          {st.isOfflineEstimate ? t.L('fără conexiune', 'offline') : waitTrend(sev, st.waitVelocityPerMin, t.locale)}
        </div>
      )}
    </div>
  );
}

/** Departure-board row: a solid status block with the minutes, then name and details. */
function QueueRow({
  name,
  st,
  meta,
  onClick,
}: {
  name: string;
  st: VenueLiveState | undefined;
  meta: React.ReactNode;
  onClick: () => void;
}) {
  const t = useFanPrefs();
  const sev = st?.severity ?? 'clear';
  const off = sev === 'paused' || sev === 'outage';
  const wait = displayWait(st);

  return (
    <button
      type="button"
      onClick={onClick}
      className="qa-row"
      style={{
        width: '100%',
        minHeight: 72,
        textAlign: 'left',
        background: 'transparent',
        border: 0,
        padding: '10px 14px 10px 10px',
        display: 'grid',
        gridTemplateColumns: '60px minmax(0, 1fr) auto',
        alignItems: 'center',
        columnGap: 14,
        cursor: 'pointer',
        color: 'inherit',
        font: 'inherit',
      }}
    >
      {st ? (
        <span
          className="status-block"
          data-sev={sev}
          style={{
            width: 60,
            height: 52,
            flexDirection: 'column',
            gap: 2,
            outline: st.isOfflineEstimate ? '2px dashed var(--muted)' : undefined,
            outlineOffset: 2,
          }}
        >
          {off ? (
            <span style={{ fontSize: 13, fontWeight: 700 }}>{offLabel(st, t)}</span>
          ) : (
            <>
              <span className="figure" style={{ fontSize: 26, lineHeight: 1 }}>
                {wait}
              </span>
              <span style={{ fontSize: 12, fontWeight: 700, lineHeight: 1 }}>min</span>
            </>
          )}
        </span>
      ) : (
        <NoDataBlock />
      )}
      <div style={{ minWidth: 0 }}>
        <div
          style={{
            fontSize: 17,
            fontWeight: 650,
            letterSpacing: '-0.015em',
            color: 'var(--ink)',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {name}
        </div>
        <div
          style={{
            fontSize: 14,
            color: 'var(--body)',
            marginTop: 3,
            display: 'flex',
            flexWrap: 'wrap',
            rowGap: 0,
            ...rowSepContainer,
            lineHeight: 1.35,
          }}
        >
          {meta}
        </div>
      </div>
      <span style={{ fontSize: 13, fontWeight: 600, color: severityColor(sev), whiteSpace: 'nowrap' }}>
        {/* Offline: one icon (the block's dashed outline says estimate), so the name keeps its room on 360 px. */}
        {st?.isOfflineEstimate ? (
          <span title={t.L('fără conexiune', 'offline')} style={{ color: 'var(--muted)', display: 'inline-flex' }}>
            <WifiOff size={14} strokeWidth={2.2} aria-hidden="true" />
            <span className="sr-only">{t.L('fără conexiune', 'offline')}</span>
          </span>
        ) : st && !off ? (
          (() => {
            const trend = waitTrend(sev, st.waitVelocityPerMin, t.locale);
            // «steady» is the usual case: the dot alone says it, so the name keeps its room on 320 px.
            const quiet = trend === t.L('stabil', 'steady');
            return (
              <>
                <span aria-hidden="true" style={{ fontSize: 10, marginRight: quiet ? 0 : 4 }}>
                  {severityGlyph(sev)}
                </span>
                {quiet ? <span className="sr-only">{trend}</span> : trend}
              </>
            );
          })()
        ) : null}
        {!st && <span style={{ color: 'var(--muted)' }}>{t.L('fără date', 'no data')}</span>}
      </span>
    </button>
  );
}

function FilterChip({
  chip,
  active,
  onPick,
  tile = false,
}: {
  chip: { id: CoziFilter; label: string; en: string; Icon: LucideIcon };
  active: boolean;
  onPick: (f: CoziFilter) => void;
  /** Icon above the label: fits three across on a 320 px phone without cutting the word. */
  tile?: boolean;
}) {
  const { Icon } = chip;
  const t = useFanPrefs();
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={() => onPick(chip.id)}
      className="chip qr-btn"
      style={
        tile
          ? { flexDirection: 'column', gap: 4, height: 58, minHeight: 58, padding: '0 6px', fontSize: 13, justifyContent: 'center', minWidth: 0 }
          : { flex: 'none', minHeight: 44, height: 44, padding: '0 12px', fontSize: 14, justifyContent: 'center', minWidth: 0 }
      }
    >
      <Icon size={tile ? 18 : 16} strokeWidth={2.2} aria-hidden="true" style={{ flexShrink: 0 }} />
      <span style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.L(chip.label, chip.en)}</span>
    </button>
  );
}

/** Neutral block for a queue with no reading: never shown as 0 min. */
function NoDataBlock() {
  return (
    <span
      style={{
        width: 60,
        height: 52,
        borderRadius: 'var(--r-sm)',
        background: 'var(--fill)',
        color: 'var(--muted)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: 22,
        fontWeight: 700,
      }}
      aria-hidden="true"
    >
      –
    </span>
  );
}

/** A vendor without a sensor: dashed block, "~" before the minutes, "estimat" on the right. */
function PlaceRow({
  name,
  est,
  meta,
  onClick,
}: {
  name: string;
  est: PlaceEstimate | null;
  meta: string;
  onClick: () => void;
}) {
  const t = useFanPrefs();
  return (
    <button
      type="button"
      onClick={onClick}
      className="qa-row"
      aria-label={`${name}, ${est ? t.L(`circa ${est.waitMin} minute, estimat`, `about ${est.waitMin} minutes, estimated`) : t.L('fără date', 'no data')}`}
      style={{
        width: '100%',
        minHeight: 64,
        textAlign: 'left',
        background: 'transparent',
        border: 0,
        padding: '8px 14px 8px 10px',
        display: 'grid',
        gridTemplateColumns: '60px minmax(0, 1fr) auto',
        alignItems: 'center',
        columnGap: 14,
        cursor: 'pointer',
        color: 'inherit',
        font: 'inherit',
      }}
    >
      {est ? (
        <span
          className="num"
          style={{
            width: 60,
            height: 48,
            borderRadius: 'var(--r-sm)',
            border: `2px dashed ${severityColor(est.severity)}`,
            color: severityColor(est.severity),
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 2,
          }}
        >
          <span className="figure" style={{ fontSize: 22, lineHeight: 1 }}>~{est.waitMin}</span>
          <span style={{ fontSize: 12, fontWeight: 700, lineHeight: 1 }}>min</span>
        </span>
      ) : (
        <NoDataBlock />
      )}
      <span style={{ minWidth: 0 }}>
        <span
          style={{
            // two lines before an ellipsis: «Secret Fashion Society» fits a 320 px phone
            display: '-webkit-box',
            WebkitBoxOrient: 'vertical',
            WebkitLineClamp: 2,
            fontSize: 16,
            lineHeight: 1.25,
            fontWeight: 650,
            color: 'var(--ink)',
            overflow: 'hidden',
          }}
        >
          {name}
        </span>
        <span className="num" style={{ display: 'block', marginTop: 3, fontSize: 14, color: 'var(--body)' }}>
          {meta}
        </span>
      </span>
      <span className={est ? 'ql-est-word' : undefined} style={{ fontSize: 13, fontWeight: 600, color: 'var(--muted)', whiteSpace: 'nowrap' }}>
        {est ? t.L('estimat', 'estimated') : t.L('fără date', 'no data')}
      </span>
    </button>
  );
}

export default QueueListTab;
