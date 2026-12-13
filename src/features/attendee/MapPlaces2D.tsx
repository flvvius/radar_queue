import { memo, useMemo, type ComponentType } from 'react';
import type React from 'react';
import {
  Coffee,
  CreditCard,
  DoorOpen,
  FerrisWheel,
  Gamepad2,
  Info,
  Martini,
  Plus,
  Scissors,
  Shield,
  ShoppingBag,
  Toilet,
  UtensilsCrossed,
  type LucideProps,
} from 'lucide-react';
import type { VenueLiveState } from '@/engine/types';
import { siteToSvg, type Flat, type SiteModel } from '@/lib/site-model';
import { severityColor, severityGlyph } from '@/components/WaitBadge';
import { placeKindsOf, type MapFilter } from './map-filter';
import { estimatePlaceWait, hasQueue, placeName, type MapPlace, type PlaceEstimate, type PlaceKind } from './place-queues';
import { useFanPrefs, type FanText } from '@/lib/fan-prefs';

/**
 * Every place on the fan map, like a maps app: far out only landmarks, gates, WC and first aid;
 * closer in the big stalls; close up every bar, stall, ride and booth with its name and a rough
 * wait ("~6 min", an estimate). Drawn at a constant screen size; nothing overlaps a venue pin or
 * another label. Tapping a place selects it.
 */

interface Place {
  text: string;
  x: number;
  y: number;
  tier: 0 | 1 | 2;
  tone?: 'sea' | 'strong';
}

export const PLACE_ICON: Record<PlaceKind, ComponentType<LucideProps>> = {
  bar: Martini,
  food: UtensilsCrossed,
  coffee: Coffee,
  ride: FerrisWheel,
  activity: Gamepad2,
  shop: ShoppingBag,
  beauty: Scissors,
  topup: CreditCard,
  gate: DoorOpen,
  wc: Toilet,
  medical: Plus,
  info: Info,
  police: Shield,
};

/** Landmarks from the official map, in site metres (x east, z south). */
const LANDMARKS: { text: string; en?: string; x: number; z: number; tone?: 'sea' | 'strong' }[] = [
  { text: 'Nibiru Arena', x: -72, z: 190, tone: 'strong' },
  { text: 'Central Stage', x: 182, z: -62, tone: 'strong' },
  { text: 'Berăria', en: 'Beer Garden', x: -196, z: -186 },
  { text: 'Camping', x: -20, z: -330 },
  { text: 'Marea Neagră', en: 'Black Sea', x: 430, z: 330, tone: 'sea' },
  { text: 'Costinești', x: -40, z: 420 },
];

const PAD_NAME: Record<string, string> = {
  'Parking 1': 'Parcare 1',
  'Parking 2': 'Parcare 2',
  'Bus Stop': 'Stație autobuz',
  'Basketball Court': 'Baschet',
  'Padel Court': 'Padel',
  'Energy Games Roller Rink': 'Patinoar',
};
const SKIP_PADS = new Set(['Nibiru Arena', 'Beer Garden', 'Camping']);

/** Service points stay whatever the fan filters (the Cozi filter decides the rest, see map-filter.ts). */
const ALWAYS: ReadonlySet<PlaceKind> = new Set(['gate', 'wc', 'medical']);

function centroid(r: Flat): [number, number] {
  let x = 0;
  let z = 0;
  const n = r.length / 2;
  for (let i = 0; i < r.length; i += 2) {
    x += r[i];
    z += r[i + 1];
  }
  return [x / n, z / n];
}

function area(r: Flat): number {
  let a = 0;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) a += (r[j] + r[i]) * (r[j + 1] - r[i + 1]);
  return Math.abs(a / 2);
}

function buildAreaNames(site: SiteModel | null, festival: boolean, t: FanText): Place[] {
  const out: Place[] = LANDMARKS.map((l) => ({ text: t.L(l.text, l.en), ...siteToSvg(l.x, l.z), tier: 0 as const, tone: l.tone }));
  if (!site) return out;
  if (festival) {
    const [x, z] = site.festival.mainStage.c;
    out.push({ text: 'Main Stage', ...siteToSvg(x, z), tier: 0, tone: 'strong' });
  }
  const beach = [...site.beaches].sort((a, b) => area(b) - area(a))[0];
  if (beach) out.push({ text: t.L('Plajă', 'Beach'), ...siteToSvg(...centroid(beach)), tier: 1, tone: 'sea' });
  for (const p of site.pads) {
    if (!p.name || SKIP_PADS.has(p.name)) continue;
    out.push({ text: t.L(PAD_NAME[p.name] ?? p.name, p.name), ...siteToSvg(...centroid(p.r)), tier: 1 });
  }
  for (const s of site.stages) {
    if (s.id === 'nib-350') continue; // Central Stage is a landmark already
    out.push({ text: s.name, ...siteToSvg(s.c[0], s.c[1]), tier: 1 });
  }
  return out;
}

/** px per SVG unit the venue pins were drawn for. */
export const PIN_K_REF = 1.35;

/**
 * SVG units per pin design unit at zoom k. Pins keep a readable size: never below ~85 % when
 * zoomed out, and they grow only a little (at most 15 %) when zoomed in, so places fit around them.
 */
export function pinScaleFor(k: number): number {
  if (k <= 0) return 1;
  return Math.max(0.85 * (PIN_K_REF / k), Math.min(1 / Math.sqrt(k / PIN_K_REF), 1.15 * (PIN_K_REF / k)));
}

/** Rough text width in screen px for the system sans at this size. */
const textW = (s: string, px: number) => s.length * px * 0.56;

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
const hit = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

export interface MapPlaces2DProps {
  site: SiteModel | null;
  /** Every place on the site (buildMapPlaces). */
  places: MapPlace[];
  /** False for a vendor the fan hid in the "Cozi" picker: it stays as a plain icon, without a wait. */
  isQueueShown: (id: string) => boolean;
  festival: boolean;
  live: Record<string, VenueLiveState>;
  /** screen px per SVG unit */
  k: number;
  /** k relative to the whole-site fit: 1 = fit, 2 = twice as close */
  level: number;
  /** Points (SVG units) with a venue pin on top; labels stay clear of them. */
  avoid: { x: number; y: number }[];
  pinFilter: MapFilter;
  selectedPlaceId: string | null;
  onSelectPlace: (place: MapPlace) => void;
  /** Tap on a group of places too close to show apart. */
  onSelectCluster: (places: MapPlace[]) => void;
}

const LABEL_PX = 12;
const WAIT_PX = 11;
const ICON_PX = 18;
/** Wait pills: height, and the space each one reserves so no two ever overlap (screen px). */
const PILL_H = 22;
const SLOT_W = 84;
const SLOT_H = 26;
/** Close up, the space one single pill reserves (≤ 77 px wide for "12 min"). */
const CLOSE_W = 80;
const CLOSE_H = 24;
/** Zoom (relative to the whole-site fit) where every queue gets its wait pill, and where names fill in. */
export const TIER1_AT = 1.45;
const TIER2_AT = 2.4;
/** From here every queue has its own pill, nothing is grouped (the map zooms to 10×; two group taps from 1.6× land here). */
export const CLOSE_AT = 7;

/** One wait pill: a single place, or several that sit too close to show apart. */
interface Pill {
  x: number;
  y: number;
  members: MapPlace[];
  showName: boolean;
  /** Close up, when the pill had to move off its place: the real spot, joined by a leader line. */
  anchor?: { x: number; y: number };
}

export interface PlaceGroupWait {
  min: number;
  max: number;
  worst: PlaceEstimate['severity'];
}

const SEV_RANK = { clear: 0, build: 1, jam: 2, outage: 3, paused: 3 } as const;

export function groupWait(members: MapPlace[], estimates: Map<string, PlaceEstimate | null>): PlaceGroupWait | null {
  let out: PlaceGroupWait | null = null;
  for (const m of members) {
    const e = estimates.get(m.id);
    if (!e) continue;
    if (!out) out = { min: e.waitMin, max: e.waitMin, worst: e.severity };
    else {
      out.min = Math.min(out.min, e.waitMin);
      out.max = Math.max(out.max, e.waitMin);
      if (SEV_RANK[e.severity] > SEV_RANK[out.worst]) out.worst = e.severity;
    }
  }
  return out;
}

const waitText = (e: PlaceEstimate | null | undefined, t: FanText) => (!e ? '–' : e.waitMin === 0 ? t.L('liber', 'no queue') : `~${e.waitMin} min`); // no sensor: "~" marks the estimate


export interface PlaceLayoutInput {
  places: MapPlace[];
  areaNames: Place[];
  tier: 0 | 1 | 2;
  /** Close zoom: every queue gets its own pill, none are grouped. */
  close: boolean;
  /** screen px per SVG unit */
  k: number;
  avoid: { x: number; y: number }[];
  pinFilter: MapFilter;
  selectedPlaceId: string | null;
  isQueueShown: (id: string) => boolean;
}

/** Where every pill, icon and name goes at one zoom. Pure: depends on zoom, never on live waits. */
export function layoutMapPlaces({ places, areaNames, tier, close, k, avoid, pinFilter, selectedPlaceId, isQueueShown }: PlaceLayoutInput) {
  const kk = k;
  const u = 1 / kk; // SVG units per screen px
  // Tracked venue pill box in screen px: centered 22px pill + name label below it.
  const pinBoxes: Box[] = avoid.map((p) => ({
    x0: p.x - (SLOT_W / 2) * u,
    x1: p.x + (SLOT_W / 2) * u,
    y0: p.y - (PILL_H / 2 + 2) * u,
    y1: p.y + (PILL_H / 2 + 16) * u,
  }));
  const allowed = placeKindsOf(pinFilter);
  const visible = places.filter((p) => !allowed || allowed.has(p.kind) || ALWAYS.has(p.kind) || p.id === selectedPlaceId);
  const selFirst = (a: MapPlace, b: MapPlace) => Number(b.id === selectedPlaceId) - Number(a.id === selectedPlaceId);

  // 1. Every place with a queue gets a wait pill. A pill that would overlap one already placed
  //    joins it instead, so each queue is always on the map with its wait, alone or in a group.
  //    Places under a live pin join a pill hung just below that pin, so the pin never covers them.
  //    Close up nothing joins: a pill that would overlap moves to the nearest free spot and keeps
  //    a leader line to its real place, so every queue, even two stalls on one point, is tappable.
  const pills: (Pill & { box: Box })[] = [];
  const pinSlots = new Map<number, Pill & { box: Box }>();
  if (tier >= 1) {
    avoid.forEach((pt, i) => {
      const at = (y: number) => ({ x0: pt.x - (SLOT_W / 2) * u, x1: pt.x + (SLOT_W / 2) * u, y0: y - (SLOT_H / 2) * u, y1: y + (SLOT_H / 2) * u });
      // Below the pin, or above it when another pin sits right below.
      let y = pinBoxes[i].y1 + (SLOT_H / 2 + 2) * u;
      const clash = (b: Box) => pinBoxes.some((o, j) => j !== i && hit(o, b));
      if (clash(at(y))) {
        const up = pinBoxes[i].y0 - (SLOT_H / 2 + 2) * u;
        if (!clash(at(up))) y = up;
      }
      const slot: Pill & { box: Box } = { x: pt.x, y, members: [], showName: false, box: at(y) };
      pinSlots.set(i, slot);
      if (!close) pills.push(slot);
    });
  }
  const pilled = (p: MapPlace) => tier >= 1 && hasQueue(p.kind) && isQueueShown(p.id);
  const queues = visible.filter(pilled).sort(selFirst);
  for (const p of queues) {
    const slotAt = (x: number, y: number) => ({ x0: x - (SLOT_W / 2) * u, x1: x + (SLOT_W / 2) * u, y0: y - (SLOT_H / 2) * u, y1: y + (SLOT_H / 2) * u });
    // Right under a pin: join the pill hung below that pin (close up: start from that spot).
    const under = pinBoxes.findIndex((b) => p.svgX > b.x0 && p.svgX < b.x1 && p.svgY > b.y0 && p.svgY < b.y1);
    if (under >= 0 && !close) {
      pinSlots.get(under)!.members.push(p);
      continue;
    }
    // Near a pin: nudge the pill the shortest way clear of it.
    let x = under >= 0 ? pinSlots.get(under)!.x : p.svgX;
    let y = under >= 0 ? pinSlots.get(under)!.y : p.svgY;
    const blocking = pinBoxes.find((b) => hit(b, slotAt(x, y)));
    if (blocking) {
      const moves = [
        [0, blocking.y1 + (SLOT_H / 2) * u - y],
        [0, blocking.y0 - (SLOT_H / 2) * u - y],
        [blocking.x1 + (SLOT_W / 2) * u - x, 0],
        [blocking.x0 - (SLOT_W / 2) * u - x, 0],
      ].sort((m, n) => Math.hypot(m[0], m[1]) - Math.hypot(n[0], n[1]));
      const ok = moves.find(([dx, dy]) => !pinBoxes.some((b) => hit(b, slotAt(x + dx, y + dy))));
      if (ok) {
        x += ok[0];
        y += ok[1];
      }
    }
    if (close) {
      // A single pill is narrower than a group's slot: reserve just its own size.
      const tight = (cx: number, cy: number) => ({ x0: cx - (CLOSE_W / 2) * u, x1: cx + (CLOSE_W / 2) * u, y0: cy - (CLOSE_H / 2) * u, y1: cy + (CLOSE_H / 2) * u });
      const free = (bx: Box) => !pinBoxes.some((b) => hit(b, bx)) && !pills.some((q) => hit(q.box, bx));
      if (!free(tight(x, y))) {
        // Rings around the start, nearest first: the first free spot wins.
        let best: [number, number] | null = null;
        for (let ring = 1; ring <= 24 && !best; ring++) {
          const steps = 6 * ring;
          for (let s = 0; s < steps; s++) {
            const a = Math.PI / 2 + (s / steps) * Math.PI * 2;
            const cx = x + Math.cos(a) * ring * CLOSE_W * 0.4 * u;
            const cy = y + Math.sin(a) * ring * CLOSE_H * 0.5 * u;
            if (free(tight(cx, cy)) && (!best || Math.hypot(cx - p.svgX, cy - p.svgY) < Math.hypot(best[0] - p.svgX, best[1] - p.svgY))) best = [cx, cy];
          }
        }
        if (best) [x, y] = best;
      }
      const moved = Math.hypot(x - p.svgX, y - p.svgY) > 6 * u;
      pills.push({ x, y, members: [p], showName: false, box: tight(x, y), anchor: moved ? { x: p.svgX, y: p.svgY } : undefined });
      continue;
    }
    const box = slotAt(x, y);
    const into = pills.find((q) => hit(q.box, box));
    if (into) into.members.push(p);
    else pills.push({ x, y, members: [p], showName: false, box });
  }
  const taken: Box[] = [...pinBoxes, ...pills.filter((q) => q.members.length).map((q) => q.box)];

  // 2. Plain icons: first aid, info, police always; gates and WC too when zoomed out.
  const icons: MapPlace[] = [];
  for (const p of [...visible].sort(selFirst)) {
    if (pilled(p)) continue;
    if (p.tier > tier && p.id !== selectedPlaceId) continue;
    const half = (ICON_PX / 2) * u;
    const icon = { x0: p.svgX - half, x1: p.svgX + half, y0: p.svgY - half, y1: p.svgY + half };
    // Service points show under the pins; the rest only in free space.
    const blockers = p.tier === 0 ? taken.slice(pinBoxes.length) : taken;
    if (p.id !== selectedPlaceId && blockers.some((b) => hit(b, icon))) continue;
    taken.push(icon);
    icons.push(p);
  }

  // 2b. Icon names to the right of the icon (selected, gates, all when closer), only where free.
  const iconLabels = new Set<string>();
  for (const p of icons) {
    const sel = p.id === selectedPlaceId;
    if (!(sel || p.kind === 'gate' || tier >= 1)) continue;
    const half = (ICON_PX / 2) * u;
    // Width of the longer language, so switching language never makes a label overlap.
    const chars = Math.max(p.name.length, placeName(p.name, { locale: 'en' }).length);
    const box = { x0: p.svgX + half + 2 * u, x1: p.svgX + half + (4 + chars * (LABEL_PX - 1) * 0.56) * u, y0: p.svgY - 8 * u, y1: p.svgY + 7 * u };
    if (!sel && taken.some((b) => hit(b, box))) continue;
    taken.push(box);
    iconLabels.add(p.id);
  }

  // 3. Names under single pills where there is room: the selected one, the big stalls, then all up close.
  for (const q of pills) {
    if (q.members.length !== 1) continue;
    const p = q.members[0];
    if (!(p.id === selectedPlaceId || tier >= 2 || p.tier <= 1)) continue;
    const hw = (textW(p.name, LABEL_PX) / 2 + 3) * u;
    const box = { x0: q.x - hw, x1: q.x + hw, y0: q.box.y1, y1: q.box.y1 + 15 * u };
    if (p.id !== selectedPlaceId && taken.some((b) => hit(b, box))) continue;
    taken.push(box);
    q.showName = true;
  }

  const names: Place[] = [];
  for (const p of areaNames) {
    if (p.tier > tier) continue;
    const hw = (textW(p.text, LABEL_PX) / 2 + 3) * u;
    const box = { x0: p.x - hw, x1: p.x + hw, y0: p.y - 10 * u, y1: p.y + 5 * u };
    if (taken.some((b) => hit(b, box))) continue;
    taken.push(box);
    names.push(p);
  }
  return { pills: pills.filter((q) => q.members.length).map(({ box: _box, ...q }) => q), icons, iconLabels, names };
}

function MapPlaces2DImpl({
  site,
  places,
  isQueueShown,
  festival,
  live,
  k,
  level,
  avoid,
  pinFilter,
  selectedPlaceId,
  onSelectPlace,
  onSelectCluster,
}: MapPlaces2DProps) {
  const t = useFanPrefs();
  const areaNames = useMemo(() => buildAreaNames(site, festival, t), [site, festival, t]);
  const estimates = useMemo(() => {
    const m = new Map<string, PlaceEstimate | null>();
    for (const p of places) m.set(p.id, estimatePlaceWait(p, live));
    return m;
  }, [places, live]);
  const tier = level >= TIER2_AT ? 2 : level >= TIER1_AT ? 1 : 0;
  // Re-run placement only when the zoom changes by a noticeable step.
  const kq = Math.round(Math.log2(Math.max(0.05, k)) * 6) / 6;

  const close = level >= CLOSE_AT;
  // Placement depends on zoom only, never on the live waits, so pills do not jump on each tick.
  const layout = useMemo(
    () => layoutMapPlaces({ places, areaNames, tier, close, k: Math.pow(2, kq), avoid, pinFilter, selectedPlaceId, isQueueShown }),
    [places, areaNames, tier, close, kq, avoid, pinFilter, selectedPlaceId, isQueueShown],
  );

  if (k <= 0) return null;
  const u = 1 / k;
  const haloStyle = { paintOrder: 'stroke', stroke: 'var(--map-land)', strokeWidth: 3 * u, strokeLinejoin: 'round' } as const;
  const tap = (fn: () => void) => ({
    role: 'button',
    tabIndex: 0,
    style: { cursor: 'pointer' },
    onClick: (e: React.MouseEvent) => {
      e.stopPropagation();
      fn();
    },
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        fn();
      }
    },
  });
  return (
    <g style={{ pointerEvents: 'none', fontFamily: 'var(--sans)' }}>
      {layout.names.map((p) => (
        <text
          key={`${p.text}${p.x.toFixed(0)}`}
          x={p.x}
          y={p.y}
          textAnchor="middle"
          aria-hidden="true"
          fill={p.tone === 'sea' ? 'var(--sea-label)' : p.tone === 'strong' ? 'var(--ink)' : 'var(--body)'}
          style={{
            fontSize: LABEL_PX * u,
            fontWeight: p.tone === 'strong' ? 700 : 600,
            fontStyle: p.tone === 'sea' ? 'italic' : undefined,
            letterSpacing: '-0.01em',
            ...haloStyle,
            stroke: p.tone === 'sea' ? 'none' : 'var(--map-land)',
          }}
        >
          {p.text}
        </text>
      ))}

      {layout.icons.map((p) => {
        const Icon = PLACE_ICON[p.kind];
        const s = ICON_PX * u;
        const sel = p.id === selectedPlaceId;
        const showLabel = layout.iconLabels.has(p.id);
        return (
          <g key={p.id} aria-label={placeName(p.name, t)} {...tap(() => onSelectPlace(p))}>
            <rect className="qr-hit" x={p.svgX - 16 * u} y={p.svgY - 16 * u} width={32 * u} height={32 * u} fill="transparent" style={{ pointerEvents: 'all' }} />
            {sel && <rect x={p.svgX - s / 2 - 3 * u} y={p.svgY - s / 2 - 3 * u} width={s + 6 * u} height={s + 6 * u} rx={6 * u} fill="none" stroke="var(--ink)" strokeWidth={2 * u} />}
            <rect x={p.svgX - s / 2} y={p.svgY - s / 2} width={s} height={s} rx={4 * u} fill="var(--ink)" stroke="var(--bg)" strokeWidth={1.2 * u} />
            <Icon x={p.svgX - s * 0.33} y={p.svgY - s * 0.33} width={s * 0.66} height={s * 0.66} color="var(--bg)" strokeWidth={2.6} aria-hidden="true" />
            {showLabel && (
              <text
                x={p.svgX + s / 2 + 3 * u}
                y={p.svgY + 4 * u}
                fill="var(--ink)"
                aria-hidden="true"
                style={{ fontSize: (LABEL_PX - 1) * u, fontWeight: 600, ...haloStyle }}
              >
                {placeName(p.name, t)}
              </text>
            )}
          </g>
        );
      })}

      {layout.pills.map((q) =>
        q.anchor ? (
          <g key={`a-${q.members[0].id}`} aria-hidden="true">
            <line x1={q.x} y1={q.y} x2={q.anchor.x} y2={q.anchor.y} stroke="var(--ink)" strokeWidth={1.2 * u} opacity={0.55} />
            <circle cx={q.anchor.x} cy={q.anchor.y} r={3 * u} fill="var(--ink)" stroke="var(--bg)" strokeWidth={1 * u} />
          </g>
        ) : null,
      )}

      {layout.pills.map((q) => {
        const single = q.members.length === 1 ? q.members[0] : null;
        const sel = single?.id === selectedPlaceId;
        const h = PILL_H * u;
        const iconS = 13 * u;
        let label: string;
        let sev: PlaceEstimate['severity'] = 'clear';
        let lead: React.ReactNode;
        let leadW: number;
        let a11y: string;
        if (single) {
          const est = estimates.get(single.id);
          label = waitText(est, t);
          sev = est?.severity ?? 'clear';
          const Icon = PLACE_ICON[single.kind];
          leadW = 13;
          lead = <Icon width={iconS} height={iconS} x={0} y={0} color="var(--ink)" strokeWidth={2.2} aria-hidden="true" />;
          a11y = `${placeName(single.name, t)}, ${est ? (est.waitMin === 0 ? t.L('fără coadă', 'no queue') : `${t.L('circa', 'about')} ${t.count(est.waitMin, ['minut', 'minute'], ['minute', 'minutes'])}, ${t.L('estimat', 'estimated')}`) : t.L('fără date', 'no data')}`;
        } else {
          const g = groupWait(q.members, estimates);
          label = !g ? '–' : g.min === g.max ? `~${g.max} min` : `~${g.min}–${g.max} min`;
          sev = g?.worst ?? 'clear';
          const n = String(q.members.length);
          leadW = Math.max(15, textW(n, WAIT_PX) + 8);
          lead = (
            <>
              <rect width={leadW * u} height={15 * u} y={-1 * u} rx={3 * u} fill="var(--ink)" />
              <text
                x={(leadW / 2) * u}
                y={10.2 * u}
                textAnchor="middle"
                fill="var(--bg)"
                style={{ fontSize: WAIT_PX * u, fontWeight: 800, fontVariantNumeric: 'tabular-nums' }}
              >
                {n}
              </text>
            </>
          );
          a11y = `${t.count(q.members.length, ['loc', 'locuri'], ['place', 'places'])}, ${g ? label : t.L('fără date', 'no data')}`;
        }
        const glyph = severityGlyph(sev);
        const textPx = 9 + 3 + textW(label, WAIT_PX);
        const w = (5 + leadW + 4 + textPx + 6) * u;
        const x0 = q.x - w / 2;
        const y0 = q.y - h / 2;
        const tx = x0 + (5 + leadW + 4) * u;
        const name = single && q.showName ? placeName(single.name, t) : null;
        return (
          <g
            key={q.members[0].id}
            aria-label={a11y}
            {...tap(() => (single ? onSelectPlace(single) : onSelectCluster(q.members)))}
          >
            <rect className="qr-hit" x={x0 - 4 * u} y={y0 - 6 * u} width={w + 8 * u} height={h + 12 * u} fill="transparent" style={{ pointerEvents: 'all' }} />
            {sel && <rect x={x0 - 3 * u} y={y0 - 3 * u} width={w + 6 * u} height={h + 6 * u} rx={7 * u} fill="none" stroke="var(--ink)" strokeWidth={2 * u} />}
            <rect x={x0} y={y0 + 1 * u} width={w} height={h} rx={5 * u} fill="#000" fillOpacity={0.35} aria-hidden="true" />
            <rect x={x0} y={y0} width={w} height={h} rx={5 * u} fill="var(--raised)" stroke="var(--rule)" strokeWidth={1 * u} />
            <g transform={`translate(${x0 + 5 * u} ${q.y - 6.5 * u})`}>{lead}</g>
            <text x={tx} y={q.y + 3 * u} fill={severityColor(sev)} aria-hidden="true" style={{ fontSize: 8 * u, fontWeight: 700 }}>
              {glyph}
            </text>
            <text
              x={tx + 12 * u}
              y={q.y + 4 * u}
              fill={severityColor(sev)}
              aria-hidden="true"
              style={{ fontSize: WAIT_PX * u, fontWeight: 800, fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.01em' }}
            >
              {label}
            </text>
            {name && (
              <text
                x={q.x}
                y={q.y + h / 2 + 13 * u}
                textAnchor="middle"
                fill="var(--ink)"
                aria-hidden="true"
                style={{ fontSize: LABEL_PX * u, fontWeight: sel ? 700 : 600, letterSpacing: '-0.01em', ...haloStyle }}
              >
                {name}
              </text>
            )}
          </g>
        );
      })}
    </g>
  );
}

export const MapPlaces2D = memo(MapPlaces2DImpl);
