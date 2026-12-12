import { memo, useMemo, type ComponentType } from 'react';
import { CreditCard, DoorOpen, Info, Plus, Shield, Toilet, type LucideProps } from 'lucide-react';
import { siteToSvg, type Flat, type SiteModel } from '@/lib/site-model';
import { NIBIRU_VENUES } from '@/engine/nibiru-venues';

/**
 * Place names and service points (gates, WC, first aid, info, top-up, police) for the fan map.
 * Drawn in attendee SVG units at a constant screen size; labels appear by zoom level and
 * never overlap each other or a venue pin.
 */

type PoiKind = 'gate' | 'wc' | 'medical' | 'info' | 'police' | 'topup';

interface Poi {
  kind: PoiKind;
  x: number;
  y: number;
  label: string;
  /** lowest zoom level that shows it: 0 always, 1 mid, 2 close */
  tier: 0 | 1 | 2;
}

interface Place {
  text: string;
  x: number;
  y: number;
  tier: 0 | 1 | 2;
  tone?: 'sea' | 'strong';
}

const POI_ICON: Record<PoiKind, ComponentType<LucideProps>> = {
  gate: DoorOpen,
  wc: Toilet,
  medical: Plus,
  info: Info,
  police: Shield,
  topup: CreditCard,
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
const NAMED_CATEGORIES = new Set(['food', 'nightlife', 'coffee', 'entertainment', 'activities', 'shopping']);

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

function buildPois(site: SiteModel, festival: boolean): Poi[] {
  const raw: { kind: PoiKind; x: number; z: number; label: string; tier: 0 | 1 | 2 }[] = [];
  for (const b of site.buildings) {
    const [x, z] = centroid(b.r);
    if (b.c === 'entries') raw.push({ kind: 'gate', x, z, label: b.n.replace(/^Poarta Acces\s*/i, 'Poarta '), tier: 0 });
    else if (b.c === 'toilets') raw.push({ kind: 'wc', x, z, label: 'WC', tier: 0 });
    else if (/medical/i.test(b.n)) raw.push({ kind: 'medical', x, z, label: 'Prim ajutor', tier: 0 });
    else if (/help desk/i.test(b.n)) raw.push({ kind: 'info', x, z, label: 'Info', tier: 1 });
    else if (b.n === 'MAI') raw.push({ kind: 'police', x, z, label: 'Poliție', tier: 1 });
    else if (/^top-up/i.test(b.n)) raw.push({ kind: 'topup', x, z, label: 'Top-up', tier: 1 });
  }
  if (festival) {
    for (const [x, z] of site.festival.entrances) raw.push({ kind: 'gate', x, z, label: 'Intrare', tier: 0 });
    for (const [x, z] of site.festival.toilets) raw.push({ kind: 'wc', x, z, label: 'WC', tier: 0 });
    for (const [x, z] of site.festival.topups) raw.push({ kind: 'topup', x, z, label: 'Top-up', tier: 1 });
  }
  // Toilets that already carry a live wait pin are not drawn twice.
  const pinned = NIBIRU_VENUES.filter((v) => v.kind === 'toilet').map((v) => [v.x_m, v.z_m]);
  const kept: typeof raw = [];
  for (const p of raw) {
    if (p.kind === 'wc' && pinned.some(([x, z]) => Math.hypot(p.x - x, p.z - z) < 30)) continue;
    // One symbol per cluster (the top-up booths sit in rows of four).
    if (kept.some((q) => q.kind === p.kind && Math.hypot(p.x - q.x, p.z - q.z) < 30)) continue;
    kept.push(p);
  }
  return kept.map((p) => {
    const s = siteToSvg(p.x, p.z);
    return { kind: p.kind, x: s.x, y: s.y, label: p.label, tier: p.tier };
  });
}

function buildPlaces(site: SiteModel | null, festival: boolean): Place[] {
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
  const named = site.buildings
    .filter((b) => NAMED_CATEGORIES.has(b.c) && b.n && !/^BAR \d/i.test(b.n))
    .map((b) => ({ b, a: area(b.r) }))
    .sort((p, q) => q.a - p.a);
  for (const { b } of named) out.push({ text: b.n, ...siteToSvg(...centroid(b.r)), tier: 2 });
  return out;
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
  /** screen px per SVG unit */
  k: number;
  /** k relative to the whole-site fit: 1 = fit, 2 = twice as close */
  level: number;
  /** Points (SVG units) with a venue pin on top; labels stay clear of them. */
  avoid: { x: number; y: number }[];
}

const LABEL_PX = 12;
const ICON_PX = 18;

function MapPlaces2DImpl({ site, festival, k, level, avoid }: MapPlaces2DProps) {
  const pois = useMemo(() => (site ? buildPois(site, festival) : []), [site, festival]);
  const places = useMemo(() => buildPlaces(site, festival), [site, festival]);
  const tier = level >= 2.4 ? 2 : level >= 1.45 ? 1 : 0;
  // Re-run placement only when the zoom changes by a noticeable step.
  const kq = Math.round(Math.log2(Math.max(0.05, k)) * 6) / 6;

  const layout = useMemo(() => {
    const kk = Math.pow(2, kq);
    const u = 1 / kk; // SVG units per screen px
    const taken: Box[] = avoid.map((p) => ({ x0: p.x - 34 * u, x1: p.x + 34 * u, y0: p.y - 36 * u, y1: p.y + 20 * u }));
    const shownPois: (Poi & { showLabel: boolean })[] = [];
    for (const p of pois) {
      if (p.tier > tier) continue;
      const half = (ICON_PX / 2) * u;
      const icon = { x0: p.x - half, x1: p.x + half, y0: p.y - half, y1: p.y + half };
      // Gates, WC and first aid always show (under the pins); the rest only in free space.
      const blockers = p.tier === 0 ? taken.slice(avoid.length) : taken;
      if (blockers.some((b) => hit(b, icon))) continue;
      taken.push(icon);
      const lw = textW(p.label, LABEL_PX - 1) * u;
      const lab = { x0: icon.x1 + 2 * u, x1: icon.x1 + 3 * u + lw, y0: p.y - 7 * u, y1: p.y + 7 * u };
      const showLabel = (p.kind === 'gate' || tier >= 1) && !taken.some((b) => hit(b, lab));
      if (showLabel) taken.push(lab);
      shownPois.push({ ...p, showLabel });
    }
    const shownPlaces: Place[] = [];
    for (const p of places) {
      if (p.tier > tier) continue;
      const hw = (textW(p.text, LABEL_PX) / 2 + 3) * u;
      const box = { x0: p.x - hw, x1: p.x + hw, y0: p.y - 10 * u, y1: p.y + 5 * u };
      if (taken.some((b) => hit(b, box))) continue;
      taken.push(box);
      shownPlaces.push(p);
    }
    return { pois: shownPois, places: shownPlaces };
  }, [pois, places, tier, kq, avoid]);

  if (k <= 0) return null;
  const u = 1 / k;
  const fs = LABEL_PX * u;
  return (
    <g style={{ pointerEvents: 'none', fontFamily: 'var(--sans)' }} aria-hidden="true">
      {layout.places.map((p) => (
        <text
          key={`${p.text}${p.x.toFixed(0)}`}
          x={p.x}
          y={p.y}
          textAnchor="middle"
          fill={p.tone === 'sea' ? 'var(--sea-label)' : p.tone === 'strong' ? 'var(--ink)' : 'var(--body)'}
          style={{
            fontSize: fs,
            fontWeight: p.tone === 'strong' ? 700 : p.tier === 2 ? 500 : 600,
            fontStyle: p.tone === 'sea' ? 'italic' : undefined,
            letterSpacing: '-0.01em',
            paintOrder: 'stroke',
            stroke: p.tone === 'sea' ? 'none' : 'var(--map-land)',
            strokeWidth: 3 * u,
            strokeLinejoin: 'round',
          }}
        >
          {p.text}
        </text>
      ))}
      {layout.pois.map((p) => {
        const Icon = POI_ICON[p.kind];
        const s = ICON_PX * u;
        return (
          <g key={`${p.kind}${p.x.toFixed(0)}${p.y.toFixed(0)}`}>
            <rect x={p.x - s / 2} y={p.y - s / 2} width={s} height={s} rx={4 * u} fill="var(--ink)" stroke="var(--bg)" strokeWidth={1.2 * u} />
            <Icon x={p.x - s * 0.33} y={p.y - s * 0.33} width={s * 0.66} height={s * 0.66} color="var(--bg)" strokeWidth={2.6} />
            {p.showLabel && (
              <text
                x={p.x + s / 2 + 3 * u}
                y={p.y + 4 * u}
                fill="var(--ink)"
                style={{
                  fontSize: (LABEL_PX - 1) * u,
                  fontWeight: 600,
                  paintOrder: 'stroke',
                  stroke: 'var(--map-land)',
                  strokeWidth: 3 * u,
                  strokeLinejoin: 'round',
                }}
              >
                {p.label}
              </text>
            )}
          </g>
        );
      })}
    </g>
  );
}

export const MapPlaces2D = memo(MapPlaces2DImpl);
