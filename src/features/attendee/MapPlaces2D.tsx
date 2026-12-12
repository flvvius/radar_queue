import { memo, useMemo, type ComponentType } from 'react';
import {
  Beer,
  Coffee,
  CreditCard,
  DoorOpen,
  FerrisWheel,
  Gamepad2,
  Info,
  Plus,
  Scissors,
  Shield,
  ShoppingBag,
  Toilet,
  Utensils,
  type LucideProps,
} from 'lucide-react';
import type { VenueKind, VenueLiveState } from '@/engine/types';
import { siteToSvg, type Flat, type SiteModel } from '@/lib/site-model';
import { severityColor, severityGlyph } from '@/components/WaitBadge';
import { buildMapPlaces, estimatePlaceWait, type MapPlace, type PlaceEstimate, type PlaceKind } from './place-queues';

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
  bar: Beer,
  food: Utensils,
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
const LANDMARKS: { text: string; x: number; z: number; tone?: 'sea' | 'strong' }[] = [
  { text: 'Nibiru Arena', x: -72, z: 190, tone: 'strong' },
  { text: 'Central Stage', x: 182, z: -62, tone: 'strong' },
  { text: 'Berăria', x: -196, z: -186 },
  { text: 'Camping', x: -20, z: -330 },
  { text: 'Marea Neagră', x: 430, z: 330, tone: 'sea' },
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

/** Which places stay when the fan filters the pins by kind. Service points always stay. */
const FILTER_KINDS: Partial<Record<VenueKind, ReadonlySet<PlaceKind>>> = {
  bar: new Set(['bar']),
  food: new Set(['food', 'coffee']),
  water: new Set(),
  toilet: new Set(['wc']),
};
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

function buildAreaNames(site: SiteModel | null, festival: boolean): Place[] {
  const out: Place[] = LANDMARKS.map((l) => ({ text: l.text, ...siteToSvg(l.x, l.z), tier: 0 as const, tone: l.tone }));
  if (!site) return out;
  if (festival) {
    const [x, z] = site.festival.mainStage.c;
    out.push({ text: 'Main Stage', ...siteToSvg(x, z), tier: 0, tone: 'strong' });
  }
  const beach = [...site.beaches].sort((a, b) => area(b) - area(a))[0];
  if (beach) out.push({ text: 'Plajă', ...siteToSvg(...centroid(beach)), tier: 1, tone: 'sea' });
  for (const p of site.pads) {
    if (!p.name || SKIP_PADS.has(p.name)) continue;
    out.push({ text: PAD_NAME[p.name] ?? p.name, ...siteToSvg(...centroid(p.r)), tier: 1 });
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
  festival: boolean;
  live: Record<string, VenueLiveState>;
  /** screen px per SVG unit */
  k: number;
  /** k relative to the whole-site fit: 1 = fit, 2 = twice as close */
  level: number;
  /** Points (SVG units) with a venue pin on top; labels stay clear of them. */
  avoid: { x: number; y: number }[];
  pinFilter: 'all' | VenueKind;
  selectedPlaceId: string | null;
  onSelectPlace: (place: MapPlace) => void;
}

const LABEL_PX = 12;
const WAIT_PX = 11;
const ICON_PX = 18;
/** Zoom (relative to the whole-site fit) where each tier appears, and where waits appear. */
const TIER1_AT = 1.45;
const TIER2_AT = 2.4;

interface Shown {
  p: MapPlace;
  label: 'none' | 'right' | 'left';
  /** show the wait line under the name */
  detail: boolean;
}

function MapPlaces2DImpl({ site, festival, live, k, level, avoid, pinFilter, selectedPlaceId, onSelectPlace }: MapPlaces2DProps) {
  const places = useMemo(() => (site ? buildMapPlaces(site, festival) : []), [site, festival]);
  const areaNames = useMemo(() => buildAreaNames(site, festival), [site, festival]);
  const estimates = useMemo(() => {
    const m = new Map<string, PlaceEstimate | null>();
    for (const p of places) m.set(p.id, estimatePlaceWait(p, live));
    return m;
  }, [places, live]);
  const tier = level >= TIER2_AT ? 2 : level >= TIER1_AT ? 1 : 0;
  // Re-run placement only when the zoom changes by a noticeable step.
  const kq = Math.round(Math.log2(Math.max(0.05, k)) * 6) / 6;

  const layout = useMemo(() => {
    const kk = Math.pow(2, kq);
    const u = 1 / kk; // SVG units per screen px
    // Pin box in pin design units: the wait pill above, the venue name below.
    const pu = pinScaleFor(kk);
    const pinBoxes: Box[] = avoid.map((p) => ({ x0: p.x - 44 * pu, x1: p.x + 44 * pu, y0: p.y - 36 * pu, y1: p.y + 16 * pu }));
    const taken: Box[] = [...pinBoxes];
    const allowed = pinFilter === 'all' ? null : FILTER_KINDS[pinFilter];
    const cands = places.filter((p) => (p.tier <= tier || p.id === selectedPlaceId) && (!allowed || allowed.has(p.kind) || ALWAYS.has(p.kind)));
    // The selected place is placed first so it always shows with its label.
    cands.sort((a, b) => Number(b.id === selectedPlaceId) - Number(a.id === selectedPlaceId));
    const shown: Shown[] = [];
    for (const p of cands) {
      const sel = p.id === selectedPlaceId;
      const half = (ICON_PX / 2) * u;
      const icon = { x0: p.svgX - half, x1: p.svgX + half, y0: p.svgY - half, y1: p.svgY + half };
      // Gates, WC and first aid always show (under the pins); the rest only in free space.
      const blockers = sel ? [] : p.tier === 0 ? taken.slice(pinBoxes.length) : taken;
      if (blockers.some((b) => hit(b, icon))) continue;
      taken.push(icon);
      const detail = tier === 2 && estimates.get(p.id) != null;
      const wantLabel = sel || p.kind === 'gate' || tier >= 1;
      let label: Shown['label'] = 'none';
      if (wantLabel) {
        const lw = Math.max(textW(p.name, LABEL_PX), detail ? textW('◆ ~12 min', WAIT_PX) : 0) * u;
        const y0 = p.svgY - (detail ? 13 : 7) * u;
        const y1 = p.svgY + (detail ? 13 : 7) * u;
        const right = { x0: icon.x1 + 2 * u, x1: icon.x1 + 4 * u + lw, y0, y1 };
        const left = { x0: icon.x0 - 4 * u - lw, x1: icon.x0 - 2 * u, y0, y1 };
        if (sel || !taken.some((b) => hit(b, right))) {
          label = 'right';
          taken.push(right);
        } else if (!taken.some((b) => hit(b, left))) {
          label = 'left';
          taken.push(left);
        }
      }
      shown.push({ p, label, detail: detail && label !== 'none' });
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
    return { shown, names };
  }, [places, areaNames, estimates, tier, kq, avoid, pinFilter, selectedPlaceId]);

  if (k <= 0) return null;
  const u = 1 / k;
  const haloStyle = { paintOrder: 'stroke', stroke: 'var(--map-land)', strokeWidth: 3 * u, strokeLinejoin: 'round' } as const;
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
      {layout.shown.map(({ p, label, detail }) => {
        const Icon = PLACE_ICON[p.kind];
        const s = ICON_PX * u;
        const sel = p.id === selectedPlaceId;
        const est = estimates.get(p.id) ?? null;
        const anchor = label === 'left' ? 'end' : 'start';
        const lx = label === 'left' ? p.svgX - s / 2 - 3 * u : p.svgX + s / 2 + 3 * u;
        const lw = Math.max(textW(p.name, LABEL_PX), detail ? textW('◆ ~12 min', WAIT_PX) : 0) * u;
        const hitX0 = label === 'left' ? lx - lw : p.svgX - s / 2;
        const hitX1 = label === 'right' ? lx + lw : p.svgX + s / 2;
        const hitH = Math.max(32 * u, (detail ? 30 : 18) * u);
        const a11y = est ? `${p.name}, estimare ${est.waitMin === 0 ? 'fără coadă' : `${est.waitMin} minute`}` : p.name;
        return (
          <g
            key={p.id}
            role="button"
            tabIndex={0}
            aria-label={a11y}
            style={{ cursor: 'pointer', outline: 'none' }}
            onClick={(e) => {
              e.stopPropagation();
              onSelectPlace(p);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelectPlace(p);
              }
            }}
          >
            <rect
              x={Math.min(hitX0, p.svgX - 16 * u)}
              y={p.svgY - hitH / 2}
              width={Math.max(hitX1, p.svgX + 16 * u) - Math.min(hitX0, p.svgX - 16 * u)}
              height={hitH}
              fill="transparent"
              style={{ pointerEvents: 'all' }}
            />
            {sel && <rect x={p.svgX - s / 2 - 3 * u} y={p.svgY - s / 2 - 3 * u} width={s + 6 * u} height={s + 6 * u} rx={6 * u} fill="none" stroke="var(--ink)" strokeWidth={2 * u} />}
            <rect x={p.svgX - s / 2} y={p.svgY - s / 2} width={s} height={s} rx={4 * u} fill="var(--ink)" stroke="var(--bg)" strokeWidth={1.2 * u} />
            <Icon x={p.svgX - s * 0.33} y={p.svgY - s * 0.33} width={s * 0.66} height={s * 0.66} color="var(--bg)" strokeWidth={2.6} aria-hidden="true" />
            {label !== 'none' && (
              <text
                x={lx}
                y={p.svgY + (detail ? -1.5 : 4) * u}
                textAnchor={anchor}
                fill="var(--ink)"
                aria-hidden="true"
                style={{ fontSize: LABEL_PX * u, fontWeight: sel ? 700 : 600, letterSpacing: '-0.01em', ...haloStyle }}
              >
                {p.name}
              </text>
            )}
            {detail && est && (
              <text
                x={lx}
                y={p.svgY + 11 * u}
                textAnchor={anchor}
                fill={severityColor(est.severity)}
                aria-hidden="true"
                style={{ fontSize: WAIT_PX * u, fontWeight: 700, fontVariantNumeric: 'tabular-nums', ...haloStyle }}
              >
                {est.waitMin === 0 ? '● fără coadă' : `${severityGlyph(est.severity)} ~${est.waitMin} min`}
              </text>
            )}
          </g>
        );
      })}
    </g>
  );
}

export const MapPlaces2D = memo(MapPlaces2DImpl);
