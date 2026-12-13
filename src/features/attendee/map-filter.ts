import type { VenueKind } from '@/engine/types';
import type { PlaceKind } from './place-queues';
import { QUEUE_GROUPS, type QueueGroupKey } from './queue-catalog';

/**
 * The filter the fan set in Cozi, as the map applies it. A set of chips (empty = everything),
 * so one chip or several (multi-select) read the same way.
 */
export type MapFilterKey = QueueGroupKey | 'activation';
export type MapFilter = readonly MapFilterKey[];

const GROUP = new Map(QUEUE_GROUPS.map((g) => [g.key as string, g]));

/**
 * Cozi's planner category plus its extra chip(s) → the map's filter.
 * The extra chips win when set; 'all' or nothing → empty (show everything).
 */
export function mapFilterOf(category: 'all' | VenueKind, extra: string | readonly string[] | null | undefined): MapFilter {
  const picked = (extra == null ? [] : typeof extra === 'string' ? [extra] : [...extra]).filter(
    (k): k is MapFilterKey => k === 'activation' || GROUP.has(k),
  );
  if (picked.length) return picked;
  return category === 'all' || !GROUP.has(category) ? [] : [category as QueueGroupKey];
}

/** Live activations aren't map categories: with only that chip on, the map shows everything. */
const groupsOf = (filter: MapFilter) => filter.filter((k): k is QueueGroupKey => k !== 'activation');

/** A measured venue stays bright when its kind is in one of the picked groups. */
export function venueInFilter(filter: MapFilter, kind: VenueKind): boolean {
  const groups = groupsOf(filter);
  return !groups.length || groups.some((k) => GROUP.get(k)!.venueKinds.includes(kind));
}

/** Place kinds a filter keeps on the map, or null for every place. */
export function placeKindsOf(filter: MapFilter): ReadonlySet<PlaceKind> | null {
  const groups = groupsOf(filter);
  return groups.length ? new Set(groups.flatMap((k) => GROUP.get(k)!.placeKinds)) : null;
}
