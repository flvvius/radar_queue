/**
 * Key places on the real Nibiru map for the Ops twin labels: gates, first aid, WC,
 * help desk and landmarks. Read-only over the site model; no geometry changes.
 */
import type { Flat, SiteModel } from '@/lib/site-model';

export type PoiKind = 'gate' | 'medical' | 'wc' | 'help' | 'landmark' | 'zone';

export interface SitePoi {
  id: string;
  kind: PoiKind;
  /** short mark shown before the name (text, never emoji) */
  mark: string;
  name: string;
  x: number;
  z: number;
  /** label height above the ground, metres */
  lift: number;
  /** only on Beach, Please! festival nights */
  festival?: boolean;
}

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

const LANDMARK_IDS: Record<string, string> = {
  'nib-002': 'Hype Play',
  'nib-009': 'VIP Zone',
  'nib-013': 'Love Beach',
  'nib-405': 'Space Theater',
  'nib-320': 'Enterprise',
  'nib-319': 'Fly Tower',
};

const ZONE_IDS: Record<string, string> = {
  'nib-157': 'Parc de distracții',
  'nib-140': 'Roller Rink',
  'nib-351': 'Camping',
  'nib-402': 'Parcare 1',
  'nib-403': 'Parcare 2',
  'nib-401': 'Autobuz',
};

export function sitePois(site: SiteModel): SitePoi[] {
  const out: SitePoi[] = [];
  for (const b of site.buildings) {
    const [x, z] = centroid(b.r);
    if (b.c === 'entries') out.push({ id: b.id, kind: 'gate', mark: '⇥', name: b.n.replace('Poarta Acces', 'Poarta'), x, z, lift: b.h + 3 });
    else if (b.c === 'medical' && /medical/i.test(b.n)) out.push({ id: b.id, kind: 'medical', mark: '+', name: 'Prim ajutor', x, z, lift: b.h + 3 });
    else if (b.c === 'toilets') out.push({ id: b.id, kind: 'wc', mark: 'WC', name: '', x, z, lift: b.h + 2 });
    else if (b.id === 'nib-301') out.push({ id: b.id, kind: 'help', mark: 'i', name: 'Help Desk', x, z, lift: b.h + 3 });
    else if (LANDMARK_IDS[b.id]) out.push({ id: b.id, kind: 'landmark', mark: '', name: LANDMARK_IDS[b.id], x, z, lift: b.h + 4 });
  }
  for (const p of site.pads) {
    if (!ZONE_IDS[p.id]) continue;
    const [x, z] = centroid(p.r);
    out.push({ id: p.id, kind: 'zone', mark: '', name: ZONE_IDS[p.id], x, z, lift: 2 });
  }
  const pe = site.pads.find((p) => p.id === 'nib-162');
  if (pe) {
    const [x, z] = centroid(pe.r);
    out.push({ id: 'beer-garden-zone', kind: 'zone', mark: '', name: 'Beer Garden', x: x + 18, z: z + 14, lift: 2 });
  }
  if (site.wheel) out.push({ id: 'wheel', kind: 'landmark', mark: '', name: 'Roata 40 m', x: site.wheel.c[0], z: site.wheel.c[1], lift: 44 });
  for (const bx of site.boxes) {
    if (bx.id === 'nib-planet') out.push({ id: bx.id, kind: 'landmark', mark: '', name: 'Muzeul Planetelor', x: bx.at[0], z: bx.at[1], lift: bx.box[2] + 3 });
  }
  site.festival.entrances.forEach(([x, z], i) => out.push({ id: `bp-gate-${i}`, kind: 'gate', mark: '⇥', name: `Intrare BP ${i + 1}`, x, z, lift: 4, festival: true }));
  site.festival.toilets.forEach(([x, z], i) => out.push({ id: `bp-wc-${i}`, kind: 'wc', mark: 'WC', name: '', x, z, lift: 3, festival: true }));
  return out;
}
