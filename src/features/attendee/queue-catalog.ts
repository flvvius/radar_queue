import type { VenueKind, VenueNode } from '@/engine/types';
import { QUEUE_VENUES } from './queue-visibility';
import { PLACE_KIND_LABEL, PLACE_KIND_LABEL_EN, hasQueue, type MapPlace, type PlaceKind } from './place-queues';
import { zoneText } from '@/engine/place-label';

/**
 * One catalog of every queue on the site, shared by the map's "Cozi pe hartă" picker and the
 * Cozi tab, so a fan finds the same queue under the same category from either place.
 * Measured venues (NIBIRU_VENUES) and map-only vendors (place-queues.ts) are merged per group.
 */

export type QueueGroupKey =
  | 'bar'
  | 'food'
  | 'water'
  | 'toilet'
  | 'coffee'
  | 'ride'
  | 'activity'
  | 'shop'
  | 'beauty'
  | 'topup'
  | 'gate';

export interface QueueGroup {
  key: QueueGroupKey;
  label: string;
  en: string;
  venueKinds: VenueKind[];
  placeKinds: PlaceKind[];
}

/** Order the fan sees: the everyday four first, then the rest of the map. */
export const QUEUE_GROUPS: QueueGroup[] = [
  { key: 'bar', label: 'Băuturi', en: 'Drinks', venueKinds: ['bar'], placeKinds: ['bar'] },
  { key: 'food', label: 'Mâncare', en: 'Food', venueKinds: ['food'], placeKinds: ['food'] },
  { key: 'water', label: 'Apă', en: 'Water', venueKinds: ['water'], placeKinds: [] },
  { key: 'toilet', label: 'Toalete', en: 'Toilets', venueKinds: ['toilet'], placeKinds: ['wc'] },
  { key: 'coffee', label: 'Cafea', en: 'Coffee', venueKinds: [], placeKinds: ['coffee'] },
  { key: 'ride', label: 'Distracție', en: 'Rides', venueKinds: [], placeKinds: ['ride'] },
  { key: 'activity', label: 'Activități', en: 'Activities', venueKinds: [], placeKinds: ['activity'] },
  { key: 'shop', label: 'Magazine', en: 'Shops', venueKinds: [], placeKinds: ['shop'] },
  { key: 'beauty', label: 'Beauty', en: 'Beauty', venueKinds: [], placeKinds: ['beauty'] },
  { key: 'topup', label: 'Top-up', en: 'Top-up', venueKinds: [], placeKinds: ['topup'] },
  { key: 'gate', label: 'Intrări', en: 'Entrances', venueKinds: [], placeKinds: ['gate'] },
];

interface EntryBase {
  id: string;
  name: string;
  /** Zone (venue) or kind (vendor), Romanian and English. */
  meta: string;
  metaEn: string;
  group: QueueGroupKey;
}
export type QueueEntry =
  | (EntryBase & { source: 'venue'; venue: VenueNode })
  | (EntryBase & { source: 'place'; place: MapPlace });

/** Every queue once, grouped in QUEUE_GROUPS order; venues first, then vendors by name. */
export function buildQueueCatalog(places: MapPlace[]): Array<QueueGroup & { entries: QueueEntry[] }> {
  const seen = new Set<string>();
  const vendors = places.filter((p) => hasQueue(p.kind));
  return QUEUE_GROUPS.map((g) => {
    const entries: QueueEntry[] = [];
    for (const v of QUEUE_VENUES) {
      if (!g.venueKinds.includes(v.kind) || seen.has(v.id)) continue;
      seen.add(v.id);
      entries.push({ id: v.id, name: v.name, meta: v.zoneLabel, metaEn: zoneText(v.zoneLabel, 'en'), group: g.key, source: 'venue', venue: v });
    }
    const own: QueueEntry[] = [];
    for (const p of vendors) {
      if (!g.placeKinds.includes(p.kind) || seen.has(p.id)) continue;
      seen.add(p.id);
      own.push({ id: p.id, name: p.name, meta: PLACE_KIND_LABEL[p.kind], metaEn: PLACE_KIND_LABEL_EN[p.kind], group: g.key, source: 'place', place: p });
    }
    own.sort((a, b) => a.name.localeCompare(b.name, 'ro'));
    // Chains with two stalls: "American Ice Cream 1", "American Ice Cream 2".
    const count = new Map<string, number>();
    for (const e of own) count.set(e.name, (count.get(e.name) ?? 0) + 1);
    const nth = new Map<string, number>();
    for (const e of own) {
      if ((count.get(e.name) ?? 0) < 2) continue;
      const n = (nth.get(e.name) ?? 0) + 1;
      nth.set(e.name, n);
      e.name = `${e.name} ${n}`;
    }
    return { ...g, entries: [...entries, ...own] };
  });
}
